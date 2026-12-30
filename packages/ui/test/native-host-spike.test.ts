import assert from "node:assert/strict";
import { test } from "node:test";
import { type Terminal, visibleWidth } from "@earendil-works/pi-tui";
import { createNativeUiHostSpike } from "../test/archive/native-host-spike.ts";

class FakeTerminal implements Terminal {
	columns: number;
	rows: number;
	readonly writes: string[] = [];
	started = false;
	stopped = false;
	onInput?: (data: string) => void;
	onResize?: () => void;
	sendInput(data: string): void {
		this.onInput?.(data);
	}
	title = "";
	throwOnStart = false;

	constructor(columns = 100, rows = 30) {
		this.columns = columns;
		this.rows = rows;
	}
	start(onInput: (data: string) => void, onResize: () => void): void {
		if (this.throwOnStart) throw new Error("terminal start failed");
		this.started = true;
		this.onInput = onInput;
		this.onResize = onResize;
	}
	stop(): void {
		this.stopped = true;
		this.started = false;
	}
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.writes.push(data);
	}
	get kittyProtocolActive(): boolean {
		return false;
	}
	moveBy(): void {}
	hideCursor(): void {
		this.writes.push("\x1b[?25l");
	}
	showCursor(): void {
		this.writes.push("\x1b[?25h");
	}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(title: string): void {
		this.title = title;
	}
	setProgress(): void {}
	setProgramStatus(): void {}
	get output(): string {
		return this.writes.join("");
	}
}

function makeHost(overrides: Partial<Parameters<typeof createNativeUiHostSpike>[0]> = {}) {
	const terminal = new FakeTerminal(100, 30);
	let now = 1000;
	const host = createNativeUiHostSpike({
		terminal,
		cwd: "/tmp/physgo-spike",
		sessionId: "s1",
		now: () => now,
		...overrides,
	});
	return {
		host,
		terminal,
		advance(ms: number) {
			now += ms;
		},
	};
}

function assertFits(lines: readonly string[], width: number): void {
	for (const line of lines) {
		assert.ok(visibleWidth(line) <= width, `line exceeds width ${width}: ${JSON.stringify(line)}`);
	}
}

test("spike: editor/autocomplete/session picker/sidebar/theme/narrow resize", async () => {
	const { host } = makeHost();
	host.editor.setText("hello spike");
	const lines = host.render(80);
	assertFits(lines, 80);
	assert.ok(lines.join("\n").includes("hello spike"));
	assert.ok(lines.join("\n").includes("PhysGo"));
	assert.ok(lines.join("\n").includes("sessions 0"));

	const suggestions = await host.autocomplete.getSuggestions(["/res"], 0, 4, {
		signal: new AbortController().signal,
	});
	assert.deepEqual(
		suggestions?.items.map((item) => item.value),
		["/resume"],
	);
	const applied = host.autocomplete.applyCompletion(["/res"], 0, 4, suggestions!.items[0]!, suggestions!.prefix);
	assert.equal(applied.lines[0], "/resume");
	assert.equal(applied.cursorCol, 7);
	host.editor.setText(applied.lines[0]!);
	assert.ok(host.render(80).join("\n").includes("/resume"));

	host.setSessions([
		{ id: "s1", title: "alpha", updatedAt: "10:00" },
		{ id: "s2", title: "beta", updatedAt: "11:00" },
	]);
	host.openSessionPicker("");
	assert.ok(host.render(80).join("\n").includes("alpha"));
	host.moveSessionSelection(1);
	assert.equal(host.confirmSessionSelection(), "s2");
	assert.equal(host.confirmSessionSelection(), null);

	host.openSessionPicker("al");
	assert.equal(host.confirmSessionSelection(), "s1");
	host.openSessionPicker("");
	host.cancelSessionPicker();

	const narrow = host.render(30);
	assertFits(narrow, 30);
	assert.equal(narrow.join("\n").includes("PhysGo"), false);
	host.resize(30, 8);
	assert.deepEqual(host.viewport, { cols: 30, rows: 8 });
	assert.ok(host.render().length <= 8);

	host.setTheme("dark");
	const dark = host.render(80).join("\n");
	assert.ok(dark.includes("\x1b[36m"));
	host.setTheme("light");
	const light = host.render(80).join("\n");
	assert.ok(light.includes("\x1b[34m"));
	assert.notEqual(dark, light);
	host.setTheme("no-color");
	const plain = host.render(80).join("\n");
	assert.equal(plain.includes("\x1b[36m"), false);
	assert.equal(plain.includes("\x1b[34m"), false);
	assert.ok(plain.includes("/resume"));
	assert.throws(() => host.setTheme("bogus" as never), RangeError);
	assert.throws(() => host.resize(0, 10), RangeError);
});

test("spike: modal priority competition, confirm key guard, pointer policy and cancel", async () => {
	const { host, advance } = makeHost();
	const picker = host.requestDialog({
		kind: "picker",
		title: "Pick a model",
		options: ["A", "B"],
	});
	assert.equal(picker.ok, true);
	if (!picker.ok) return;
	const question = host.requestDialog({
		kind: "question",
		title: "Choose a target",
		options: ["X", "Y"],
	});
	assert.equal(question.ok, true);
	if (!question.ok) return;
	const approval = host.requestDialog({
		kind: "approval",
		title: "Overwrite file",
		options: ["approve", "deny"],
	});
	assert.equal(approval.ok, true);
	if (!approval.ok) return;
	assert.equal(picker.status, "active");
	assert.equal(question.status, "queued");
	assert.equal(approval.status, "queued");
	assert.equal(host.broker.getSnapshot().active?.requestId, picker.requestId);
	assert.deepEqual(
		host.broker.getSnapshot().queued.map((request) => request.requestId),
		[approval.requestId, question.requestId],
	);

	// Question/picker keyboard Enter never submits implicitly; pointer selects only.
	const settledPicker = host.settleActive("choose", "A");
	assert.equal(settledPicker.ok, true);
	assert.equal((await picker.result).action, "choose");
	const activeApproval = host.broker.getSnapshot().active;
	assert.equal(activeApproval?.requestId, approval.requestId);
	assert.equal(host.handlePointer({ type: "click", x: 0, y: 0 }).reason, "pointer-inert");
	assert.equal(host.broker.getSnapshot().active?.requestId, approval.requestId);

	// The opening/repeat Enter is rejected by the confirm key guard; only a fresh keydown confirms.
	const openingKey = host.handleKey({ keyId: "Enter", isRepeat: false, isRelease: false, now: 1000 });
	assert.equal(openingKey.handled, false);
	assert.equal(openingKey.reason, "confirm-key-guard");
	const repeatKey = host.handleKey({ keyId: "Enter", isRepeat: true, isRelease: false, now: 1001 });
	assert.equal(repeatKey.reason, "confirm-key-guard");
	advance(1);
	const freshKey = host.handleKey({ keyId: "Enter", isRepeat: false, isRelease: false, now: 1001 });
	assert.equal(freshKey.handled, true);
	assert.equal(freshKey.settled, true);
	assert.equal((await approval.result).action, "approve");

	assert.equal(host.broker.getSnapshot().active?.requestId, question.requestId);
	const pointer = host.handlePointer({ type: "click", x: 3, y: 1 });
	assert.equal(pointer.handled, true);
	assert.equal(pointer.submitted, false);
	assert.equal(pointer.selection, 1);
	assert.equal(host.broker.getSnapshot().active?.requestId, question.requestId);
	const keyboardQuestion = host.handleKey({ keyId: "Enter", isRepeat: false, isRelease: false });
	assert.equal(keyboardQuestion.handled, false);
	assert.equal(keyboardQuestion.reason, "keyboard-submit-forbidden");

	const cancelled = host.handleKey({ keyId: "Escape", isRepeat: false, isRelease: false });
	assert.equal(cancelled.handled, true);
	const questionResult = await question.result;
	assert.equal(questionResult.action, "cancel");
	assert.equal(host.broker.getSnapshot().active, null);
});

test("spike: mock feature approval, decision/approval/question ports and notification", async () => {
	const { host } = makeHost();
	const mock = host.triggerMockApproval("write demo");
	assert.equal(mock.ok, true);
	if (!mock.ok) return;
	const settled = host.settleActive("approve");
	assert.equal(settled.ok, true);
	assert.equal((await mock.result).action, "approve");
	await Promise.resolve();
	assert.equal(host.mockFeature.runs, 1);
	assert.equal(host.mockFeature.lastTitle, "write demo");
	assert.ok(host.render(80).join("\n").includes("last write demo"));

	const decisionPromise = host.decisionPort.request({ requestId: "d1", kind: "confirm", title: "Proceed?" });
	assert.equal(host.settleActive("confirm").ok, true);
	assert.deepEqual(await decisionPromise, { requestId: "d1", action: "approve" });

	const deniedPromise = host.approvalPort.requestApproval({
		requestId: "a1",
		toolCallId: "t1",
		toolName: "bash",
		title: "Run bash",
	});
	assert.equal(host.settleActive("deny").ok, true);
	assert.deepEqual(await deniedPromise, { requestId: "a1", status: "denied" });

	const questionPromise = host.questionPort.ask({
		requestId: "q1",
		questions: [
			{
				id: "target",
				question: "Pick one",
				options: [{ label: "alpha" }, { label: "beta" }],
				multiSelect: false,
			},
		],
	});
	assert.equal(host.settleActive("choose", "beta").ok, true);
	assert.deepEqual(await questionPromise, {
		requestId: "q1",
		status: "answered",
		answers: [{ id: "target", selected: ["beta"] }],
	});

	const aborted = new AbortController();
	aborted.abort();
	assert.equal(
		(
			await host.questionPort.ask(
				{
					requestId: "q2",
					questions: [{ id: "q", question: "Abort me", options: [], multiSelect: false }],
				},
				{ signal: aborted.signal },
			)
		).status,
		"cancelled",
	);
	assert.equal((await host.questionPort.ask({ requestId: "q3", questions: [] })).status, "error");
	await host.notificationPort.notify({ source: "bg", content: "done" });
});

test("spike: terminal start/stop restores alt screen and dispose cancels pending", async () => {
	const { host, terminal } = makeHost();
	host.start();
	assert.equal(host.isStarted(), true);
	assert.equal(terminal.started, true);
	assert.ok(terminal.output.includes("\x1b[?1049h"));
	assert.ok(terminal.output.includes("\x1b[?25l"));
	assert.throws(() => host.start(), /already started/);
	host.stop();
	assert.equal(host.isStarted(), false);
	assert.equal(terminal.stopped, true);
	assert.ok(terminal.output.includes("\x1b[?1049l"));
	assert.ok(terminal.output.includes("\x1b[?25h"));
	host.stop();
	assert.equal(terminal.stopped, true);

	const pending = host.requestDialog({ kind: "confirm", title: "Dispose me" });
	assert.equal(pending.ok, true);
	if (!pending.ok) return;
	host.dispose();
	const result = await pending.result;
	assert.equal(result.action, "cancel");
	assert.equal(host.requestDialog({ kind: "confirm", title: "late" }).ok, false);
	host.dispose();
});

test("spike: dispose clears active+queued, resolves cancel, no stale render or mock rejection", async () => {
	const { host } = makeHost();
	const active = host.requestDialog({ kind: "approval", title: "Write file" });
	const queued = host.requestDialog({ kind: "question", title: "Pick one", options: ["A"] });
	const mock = host.triggerMockApproval("Queued mock");
	assert.equal(active.ok, true);
	assert.equal(queued.ok, true);
	assert.equal(mock.ok, true);
	if (!active.ok || !queued.ok || !mock.ok) return;
	host.dispose();
	assert.deepEqual(await active.result, { requestId: active.requestId, action: "cancel", settledAt: 1000 });
	assert.deepEqual(await queued.result, { requestId: queued.requestId, action: "cancel", settledAt: 1000 });
	assert.deepEqual(await mock.result, { requestId: mock.requestId, action: "cancel", settledAt: 1000 });
	await Promise.resolve();
	assert.equal(host.mockFeature.runs, 0);
	assert.equal(host.broker.getSnapshot().totalActive, 0);
	assert.equal(host.broker.getSnapshot().active, null);
	const rendered = host.render(60).join("\n");
	assert.equal(rendered.includes("Write file"), false);
	assert.equal(rendered.includes("Pick one"), false);
	assert.equal(rendered.includes("Queued mock"), false);
});

test("spike: invalid dialog input and pointer/key events fail closed without throwing", async () => {
	const { host } = makeHost();
	for (const bad of [
		{ kind: "approval", title: "x", options: 5 },
		{ kind: "approval", title: "x", options: [1] },
		{ kind: "question", title: "Q", body: ["x"] },
		{ kind: "unknown", title: "x" },
		{ kind: "approval", title: "x", expiresAt: Number.NaN },
		{ kind: "approval", title: "" },
	] as never[]) {
		const outcome = host.requestDialog(bad);
		assert.equal(outcome.ok, false);
		assert.equal(outcome.code, "invalid-request");
	}
	assert.equal(host.broker.getSnapshot().totalActive, 0);
	const pending = host.requestDialog({ kind: "question", title: "Q", options: ["A"] });
	assert.equal(pending.ok, true);
	assert.equal(host.handlePointer({ type: "bogus", x: 0, y: 1 } as never).reason, "invalid-pointer-event");
	assert.equal(host.handlePointer({ type: "click", x: 0, y: Number.NaN }).reason, "invalid-pointer-event");
	assert.equal(host.handlePointer({ type: "click", x: -1, y: 0 }).reason, "invalid-pointer-event");
	assert.equal(
		host.handleKey({ keyId: "Enter", isRepeat: "yes", isRelease: false } as never).reason,
		"invalid-key-event",
	);
	const valid = host.handlePointer({ type: "click", x: 0, y: 0 });
	assert.equal(valid.handled, true);
	assert.equal(valid.submitted, false);
	assert.equal(valid.selection, 0);
});

test("spike: port abort handling, decision kind mapping and queued dispose contracts", async () => {
	const { host } = makeHost();
	const preAborted = new AbortController();
	preAborted.abort();
	const pre = await host.approvalPort.requestApproval(
		{ requestId: "pre", toolCallId: "t0", toolName: "bash", title: "Run" },
		{ signal: preAborted.signal },
	);
	assert.deepEqual(pre, { requestId: "pre", status: "cancelled", reason: "aborted" });
	assert.equal(host.broker.getSnapshot().totalActive, 0);

	const approvalAbort = new AbortController();
	const pendingApproval = host.approvalPort.requestApproval(
		{ requestId: "mid", toolCallId: "t1", toolName: "bash", title: "Run" },
		{ signal: approvalAbort.signal },
	);
	assert.equal(host.broker.getSnapshot().active?.kind, "approval");
	approvalAbort.abort();
	assert.deepEqual(await pendingApproval, { requestId: "mid", status: "cancelled" });
	assert.equal(host.broker.getSnapshot().totalActive, 0);

	const questionAbort = new AbortController();
	const pendingQuestion = host.questionPort.ask(
		{
			requestId: "qmid",
			questions: [{ id: "q", question: "Pick", options: [{ label: "A" }], multiSelect: false }],
		},
		{ signal: questionAbort.signal },
	);
	assert.equal(host.broker.getSnapshot().active?.kind, "question");
	questionAbort.abort();
	assert.deepEqual(await pendingQuestion, { requestId: "qmid", status: "cancelled", reason: "cancelled" });
	assert.equal(host.broker.getSnapshot().totalActive, 0);

	const unsupported = host.decisionPort.request({ requestId: "u1", kind: "question", title: "Unsupported" });
	assert.equal(host.broker.getSnapshot().totalActive, 0);
	assert.deepEqual(await unsupported, { requestId: "u1", action: "cancel" });

	const toolDecision = host.decisionPort.request({
		requestId: "d2",
		kind: "tool_approval",
		title: "Approve tool",
	});
	assert.equal(host.broker.getSnapshot().active?.kind, "approval");
	assert.equal(host.settleActive("deny").ok, true);
	assert.deepEqual(await toolDecision, { requestId: "d2", action: "deny" });

	const queuedApproval = host.approvalPort.requestApproval({
		requestId: "queued-approval",
		toolCallId: "t2",
		toolName: "write",
		title: "Queued approval",
	});
	const queuedQuestion = host.questionPort.ask({
		requestId: "queued-question",
		questions: [{ id: "q2", question: "Queued question", options: [], multiSelect: false }],
	});
	assert.equal(host.broker.getSnapshot().active?.kind, "approval");
	assert.equal(host.broker.getSnapshot().totalActive, 2);
	host.dispose();
	assert.deepEqual(await queuedApproval, { requestId: "queued-approval", status: "cancelled" });
	assert.deepEqual(await queuedQuestion, { requestId: "queued-question", status: "cancelled", reason: "cancelled" });
});

test("spike: expiresAt expiry resolves timeout through render, start failure rolls back", async () => {
	const { host, advance, terminal } = makeHost();
	const expiring = host.requestDialog({
		kind: "question",
		title: "Expiring question",
		options: ["A"],
		expiresAt: 1500,
	});
	assert.equal(expiring.ok, true);
	if (!expiring.ok) return;
	advance(500);
	assert.equal(host.broker.getSnapshot().active?.requestId, expiring.requestId);
	assert.equal(host.render(60).join("\n").includes("Expiring question"), false);
	const result = await expiring.result;
	assert.equal(result.action, "timeout");
	assert.equal(host.broker.getSnapshot().totalActive, 0);

	terminal.throwOnStart = true;
	assert.throws(() => host.start(), /terminal start failed/);
	assert.equal(host.isStarted(), false);
	terminal.throwOnStart = false;
	host.start();
	assert.equal(host.isStarted(), true);
	host.stop();
	assert.equal(host.isStarted(), false);
});

test("spike: port timeoutMs, multi-question fail-closed, malformed requests and queued abort", async () => {
	const { host } = makeHost();
	assert.equal(host.requestDialog({ kind: "approval", title: "Past", expiresAt: 500 }).ok, false);
	const malformedApproval = await host.approvalPort.requestApproval(null as never);
	assert.equal(malformedApproval.status, "error");
	const malformedQuestion = await host.questionPort.ask(null as never);
	assert.equal(malformedQuestion.status, "error");
	const invalidTimeout = await host.approvalPort.requestApproval({
		requestId: "bad-timeout",
		toolCallId: "t",
		toolName: "bash",
		title: "Run",
		timeoutMs: -1,
	});
	assert.equal(invalidTimeout.status, "error");

	const multi = await host.questionPort.ask({
		requestId: "multi",
		questions: [
			{ id: "q1", question: "One", options: [{ label: "A" }], multiSelect: false },
			{ id: "q2", question: "Two", options: [{ label: "B" }], multiSelect: false },
		],
	});
	assert.equal(multi.status, "unavailable");
	const multiSelect = await host.questionPort.ask({
		requestId: "ms",
		questions: [{ id: "q1", question: "Pick", options: [{ label: "A" }], multiSelect: true }],
	});
	assert.equal(multiSelect.status, "unavailable");
	assert.equal(host.broker.getSnapshot().totalActive, 0);

	const timedApproval = await host.approvalPort.requestApproval({
		requestId: "to-a",
		toolCallId: "t",
		toolName: "bash",
		title: "Timeout approval",
		timeoutMs: 10,
	});
	assert.deepEqual(timedApproval, { requestId: "to-a", status: "timeout" });
	const timedQuestion = await host.questionPort.ask({
		requestId: "to-q",
		timeoutMs: 10,
		questions: [{ id: "q", question: "Timeout question", options: [{ label: "A" }], multiSelect: false }],
	});
	assert.equal(timedQuestion.status, "timeout");
	assert.equal(host.broker.getSnapshot().totalActive, 0);

	const firstAbort = new AbortController();
	const first = host.approvalPort.requestApproval(
		{ requestId: "first", toolCallId: "t1", toolName: "bash", title: "First" },
		{ signal: firstAbort.signal },
	);
	const queuedAbort = new AbortController();
	const queued = host.questionPort.ask(
		{
			requestId: "queued",
			questions: [{ id: "q", question: "Queued", options: [{ label: "A" }], multiSelect: false }],
		},
		{ signal: queuedAbort.signal },
	);
	assert.equal(host.broker.getSnapshot().totalActive, 2);
	queuedAbort.abort();
	assert.deepEqual(await queued, { requestId: "queued", status: "cancelled", reason: "cancelled" });
	assert.equal(host.broker.getSnapshot().totalActive, 1);
	assert.equal(host.broker.getSnapshot().active?.kind, "approval");
	firstAbort.abort();
	assert.deepEqual(await first, { requestId: "first", status: "cancelled" });
	assert.equal(host.broker.getSnapshot().totalActive, 0);

	host.start();
	host.stop();
	host.start();
	host.stop();
	assert.equal(host.isStarted(), false);
});

test("spike: terminal input routes to active modal, approval guard, question keys and focus restore", async () => {
	const { host, terminal, advance } = makeHost();
	host.editor.setText("draft");
	host.start();
	terminal.sendInput("!");
	assert.equal(host.editor.getText(), "draft!");
	host.editor.setText("draft");

	// Approval via the real port: modal input must not reach the editor, and the
	// opening/repeat/release Enter keydowns are rejected by the confirm key guard.
	const approvalPromise = host.approvalPort.requestApproval({
		requestId: "term-approval",
		toolCallId: "t1",
		toolName: "bash",
		title: "Run tool",
	});
	assert.equal(host.broker.getSnapshot().active?.kind, "approval");
	assert.ok(host.render(80).join("\n").includes("Run tool"));
	terminal.sendInput("x");
	assert.equal(host.editor.getText(), "draft");
	terminal.sendInput("\r");
	assert.equal(host.broker.getSnapshot().active?.kind, "approval");
	terminal.sendInput("\x1b[13;1:2u");
	assert.equal(host.broker.getSnapshot().active?.kind, "approval");
	terminal.sendInput("\x1b[13;1:3u");
	assert.equal(host.broker.getSnapshot().active?.kind, "approval");
	advance(1);
	terminal.sendInput("\r");
	assert.deepEqual(await approvalPromise, { requestId: "term-approval", status: "approved" });
	assert.equal(host.broker.getSnapshot().active, null);
	terminal.sendInput("?");
	assert.equal(host.editor.getText(), "draft?");
	assert.equal(host.render(80).join("\n").includes("Run tool"), false);

	advance(1);
	const deniedPromise = host.approvalPort.requestApproval({
		requestId: "term-deny",
		toolCallId: "t2",
		toolName: "write",
		title: "Write file",
	});
	terminal.sendInput("d");
	assert.deepEqual(await deniedPromise, { requestId: "term-deny", status: "denied" });

	advance(1);
	const cancelledApproval = host.approvalPort.requestApproval({
		requestId: "term-cancel",
		toolCallId: "t3",
		toolName: "bash",
		title: "Cancel me",
	});
	terminal.sendInput("\x1b");
	assert.deepEqual(await cancelledApproval, { requestId: "term-cancel", status: "cancelled" });

	// Question: arrows and numeric selection with Enter submit; Esc cancels.
	const arrowQuestion = host.questionPort.ask({
		requestId: "term-q",
		questions: [
			{
				id: "target",
				question: "Pick a target",
				options: [{ label: "alpha" }, { label: "beta" }],
				multiSelect: false,
			},
		],
	});
	assert.ok(host.render(80).join("\n").includes("Pick a target"));
	terminal.sendInput("\x1b[B");
	assert.ok(host.render(80).join("\n").includes("❯ 2. beta"));
	terminal.sendInput("\r");
	assert.deepEqual(await arrowQuestion, {
		requestId: "term-q",
		status: "answered",
		answers: [{ id: "target", selected: ["beta"] }],
	});

	const numberQuestion = host.questionPort.ask({
		requestId: "term-q-num",
		questions: [
			{
				id: "target",
				question: "Pick a letter",
				options: [{ label: "A" }, { label: "B" }, { label: "C" }],
				multiSelect: false,
			},
		],
	});
	terminal.sendInput("3");
	assert.ok(host.render(80).join("\n").includes("❯ 3. C"));
	terminal.sendInput("\r");
	assert.deepEqual(await numberQuestion, {
		requestId: "term-q-num",
		status: "answered",
		answers: [{ id: "target", selected: ["C"] }],
	});

	const cancelledQuestion = host.questionPort.ask({
		requestId: "term-q-cancel",
		questions: [{ id: "q", question: "Cancel question", options: [{ label: "A" }], multiSelect: false }],
	});
	terminal.sendInput("\x1b");
	assert.deepEqual(await cancelledQuestion, {
		requestId: "term-q-cancel",
		status: "cancelled",
		reason: "cancelled",
	});

	// Confirm keeps the confirm-key guard; picker moves selection then chooses.
	const confirmHandle = host.requestDialog({ kind: "confirm", title: "Proceed?", options: ["confirm", "cancel"] });
	assert.equal(confirmHandle.ok, true);
	if (!confirmHandle.ok) return;
	terminal.sendInput("\r");
	assert.equal(host.broker.getSnapshot().active?.requestId, confirmHandle.requestId);
	advance(1);
	terminal.sendInput("\r");
	assert.equal((await confirmHandle.result).action, "confirm");

	const pickerHandle = host.requestDialog({ kind: "picker", title: "Pick one", options: ["P1", "P2"] });
	assert.equal(pickerHandle.ok, true);
	if (!pickerHandle.ok) return;
	terminal.sendInput("\x1b[B");
	assert.ok(host.render(80).join("\n").includes("❯ 2. P2"));
	terminal.sendInput("\r");
	const pickerResult = await pickerHandle.result;
	assert.equal(pickerResult.action, "choose");
	assert.equal(pickerResult.optionId, "P2");

	// Stopping the host cleans pending modal state and restores editor focus.
	const stoppedPending = host.questionPort.ask({
		requestId: "term-stop",
		questions: [{ id: "q", question: "Stop me", options: [{ label: "A" }], multiSelect: false }],
	});
	host.stop();
	assert.deepEqual(await stoppedPending, { requestId: "term-stop", status: "cancelled", reason: "cancelled" });
	assert.equal(host.broker.getSnapshot().totalActive, 0);
	host.start();
	host.dispose();
});

test("spike: setTranscript renders newline-split lines, clips width/height and preserves empty behavior", () => {
	const { host } = makeHost();
	host.setTranscript(["short", "long line that should truncate", "multi\nline"]);
	const lines = host.render(20);
	assertFits(lines, 20);
	const joined = lines.join("\n");
	assert.ok(joined.includes("short"));
	assert.ok(joined.includes("multi"));
	assert.ok(joined.includes("line"));
	host.resize(60, 8);
	host.setTranscript(Array.from({ length: 20 }, (_, index) => `row-${index}`));
	const clipped = host.render();
	assert.ok(clipped.length <= 8);
	assert.ok(clipped.join("\n").includes("row-19"));
	assert.equal(clipped.join("\n").includes("row-0"), false);
	host.setTranscript([]);
	const empty = host.render(60);
	assert.equal(empty.join("\n").includes("PhysGo"), true);
});

test("spike: queued modal does not settle/cancel on Enter/Escape release or repeat from previous modal", async () => {
	const { host, terminal } = makeHost();
	host.start();
	const q1 = host.questionPort.ask({
		requestId: "release-q1",
		questions: [{ id: "q", question: "First", options: [{ label: "A" }], multiSelect: false }],
	});
	const q2 = host.questionPort.ask({
		requestId: "release-q2",
		questions: [{ id: "q", question: "Second", options: [{ label: "B" }], multiSelect: false }],
	});
	terminal.sendInput("\r");
	assert.deepEqual(await q1, {
		requestId: "release-q1",
		status: "answered",
		answers: [{ id: "q", selected: ["A"] }],
	});
	const activeQ2 = host.broker.getSnapshot().active?.requestId;
	assert.ok(activeQ2, "second question should now be active");
	terminal.sendInput("\x1b[13;1:3u");
	terminal.sendInput("\x1b[13;1:2u");
	assert.equal(host.broker.getSnapshot().active?.requestId, activeQ2);
	terminal.sendInput("\x1b[27;1:2u");
	assert.equal(host.broker.getSnapshot().active?.requestId, activeQ2);
	terminal.sendInput("\x1b");
	assert.deepEqual(await q2, { requestId: "release-q2", status: "cancelled", reason: "cancelled" });
	assert.equal(host.broker.getSnapshot().active, null);
	host.stop();
});
