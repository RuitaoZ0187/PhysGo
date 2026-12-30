import assert from "node:assert/strict";
import test from "node:test";
import type { InteractiveMode, Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, type TUI } from "@earendil-works/pi-tui";
import { type AskUserRecord, restoreQuestionState } from "@physgo/ask-user";
import type { QuestionPrompt, QuestionRequest } from "@physgo/contracts";
import { createDialogs, type QuestionRecordHooks } from "../src/interactive/dialogs.ts";
import { askQuestionsInTerminal } from "../src/interactive/question-dialog.ts";

type MountedDialog = Parameters<InteractiveMode["mountManagedDialog"]>[0];
interface Mounted {
	dialog: MountedDialog;
	removed: boolean;
}

const theme = {
	bold: (text: string) => text,
	fg: (_: string, text: string) => text,
	bg: (_: string, text: string) => text,
} as unknown as Theme;

function mockTui(rows = 40, columns = 100) {
	const stats = { renders: 0 };
	return {
		terminal: { rows, columns },
		requestRender() {
			stats.renders += 1;
		},
		renderNow() {},
		stats,
	} as unknown as TUI & { stats: { renders: number } };
}

function nativeUi() {
	const mounts: Mounted[] = [];
	const notifications: { message: string; level?: string }[] = [];
	return {
		mounts,
		notifications,
		get removed() {
			return mounts.filter((entry) => entry.removed).length;
		},
		selectChoice() {
			throw new Error("unexpected selector in native question test");
		},
		mountManagedDialog(dialog: MountedDialog) {
			const entry: Mounted = { dialog, removed: false };
			mounts.push(entry);
			return () => {
				entry.removed = true;
			};
		},
		notify(message: string, level?: string) {
			notifications.push({ message, level });
		},
	};
}

function activeDialog(ui: ReturnType<typeof nativeUi>): MountedDialog {
	const entry = [...ui.mounts].reverse().find((candidate) => !candidate.removed);
	assert.ok(entry, "expected a mounted dialog");
	return entry.dialog;
}

function renderActive(ui: ReturnType<typeof nativeUi>, width = 80): string {
	return activeDialog(ui).render(width).join("\n");
}

function press(ui: ReturnType<typeof nativeUi>, key: string, width = 80): void {
	const dialog = activeDialog(ui);
	dialog.render(width);
	dialog.handleInput?.(key);
}

function nativeSetup(manualWait = false, hooks?: QuestionRecordHooks) {
	const clock = { now: 1_000 };
	const ui = nativeUi();
	const tui = mockTui();
	const dialogs = createDialogs(
		() => ui as unknown as InteractiveMode,
		() => clock.now,
		() => tui,
		() => theme,
		undefined,
		manualWait,
		hooks,
	);
	const ports = dialogs.ports(0);
	return { clock, ui, tui, dialogs, ports };
}

function req(
	requestId: string,
	question: string,
	options: { label: string; description?: string }[] = [{ label: "A" }],
	extra: Partial<QuestionRequest> = {},
): QuestionRequest {
	return {
		requestId,
		questions: [{ id: "q", question, options, multiSelect: false }],
		...extra,
	};
}

function question(requestId: string, text: string): QuestionPrompt[] {
	return [{ id: requestId, question: text, options: [{ label: "A" }], multiSelect: false }];
}

test("A05 broker queues concurrent questions FIFO with one panel at a time", async () => {
	const { ui, clock, ports } = nativeSetup();
	const p1 = ports.questionPort.ask(req("q-1", "First question"));
	const p2 = ports.questionPort.ask(req("q-2", "Second question", [{ label: "B" }]));
	const p3 = ports.questionPort.ask(req("q-3", "Third question", [{ label: "C" }]));
	assert.equal(ui.mounts.length, 1);
	assert.match(renderActive(ui), /First question/);
	assert.doesNotMatch(renderActive(ui), /Second question|Third question/);
	clock.now += 1;
	press(ui, "\r");
	assert.deepEqual(await p1, {
		requestId: "q-1",
		status: "answered",
		answers: [{ id: "q", selected: ["A"] }],
	});
	assert.equal(ui.mounts.length, 2);
	assert.equal(ui.mounts[0]!.removed, true);
	assert.equal(ui.mounts.filter((entry) => !entry.removed).length, 1);
	assert.match(renderActive(ui), /Second question/);
	assert.doesNotMatch(renderActive(ui), /Third question/);
	clock.now += 1;
	press(ui, "\r");
	assert.deepEqual(await p2, {
		requestId: "q-2",
		status: "answered",
		answers: [{ id: "q", selected: ["B"] }],
	});
	assert.equal(ui.mounts.length, 3);
	assert.match(renderActive(ui), /Third question/);
	clock.now += 1;
	press(ui, "\r");
	assert.deepEqual(await p3, {
		requestId: "q-3",
		status: "answered",
		answers: [{ id: "q", selected: ["C"] }],
	});
	assert.equal(ui.mounts.filter((entry) => !entry.removed).length, 0);
});

test("A05 broker merges same-content requests into one panel and dedupes sources", async () => {
	const { ui, clock, dialogs, ports } = nativeSetup();
	const questions = [
		{
			id: "q",
			header: "Method",
			question: "Pick a convention",
			options: [{ label: "A", description: "first" }, { label: "B" }],
			multiSelect: false,
		},
	];
	const a = ports.questionPort.ask({ requestId: "ask:a", questions, source: "main" });
	const b = ports.questionPort.ask({ requestId: "ask:b", questions, source: "worker-a" });
	const c = ports.questionPort.ask({ requestId: "ask:c", questions, source: "worker-b" });
	const duplicate = ports.questionPort.ask({ requestId: "ask:b", questions, source: "worker-a" });
	assert.equal(ui.mounts.length, 1);
	const text = renderActive(ui);
	assert.match(text, /Source: main, worker-a, worker-b/);
	clock.now += 1;
	press(ui, "\r");
	const [ra, rb, rc, rdup] = await Promise.all([a, b, c, duplicate]);
	for (const [requestId, response] of [
		["ask:a", ra],
		["ask:b", rb],
		["ask:c", rc],
		["ask:b", rdup],
	] as const) {
		assert.equal(response.requestId, requestId);
		assert.equal(response.status, "answered");
		assert.deepEqual(response.answers, [{ id: "q", selected: ["A"] }]);
	}
	assert.equal(ui.mounts.length, 1);
	assert.equal(ui.mounts[0]!.removed, true);
	assert.equal(dialogs.isOpen(), false);
});

test("A05 broker drains queued questions after an approval closes (FIFO)", async () => {
	const pending: {
		title: string;
		choices: string[];
		signal: AbortSignal;
		resolve: (choice: string | undefined) => void;
	}[] = [];
	const ui = {
		selectChoice(title: string, choices: string[], signal: AbortSignal) {
			return new Promise<string | undefined>((resolve) => {
				pending.push({ title, choices, signal, resolve });
			});
		},
		mountManagedDialog() {
			throw new Error("unexpected native dialog");
		},
		notify() {},
	};
	const dialogs = createDialogs(() => ui as unknown as InteractiveMode);
	const ports = dialogs.ports(0);
	const approval = ports.approvalPort.requestApproval({
		requestId: "ap-1",
		toolCallId: "t1",
		toolName: "bash",
		title: "Approve command",
	});
	assert.equal(pending.length, 1);
	const q1 = ports.questionPort.ask(req("q1", "First question"));
	const q2 = ports.questionPort.ask(req("q2", "Second question", [{ label: "B" }]));
	assert.equal(pending.length, 1, "questions must wait while approval owns the slot");
	const approvalStep = pending.shift()!;
	approvalStep.resolve(approvalStep.choices[0]);
	assert.deepEqual(await approval, { requestId: "ap-1", status: "denied" });
	assert.equal(pending.length, 1);
	assert.match(pending[0]!.title, /First question/);
	const firstQuestion = pending.shift()!;
	firstQuestion.resolve(firstQuestion.choices.find((choice) => /1\. A/.test(choice))!);
	assert.deepEqual(await q1, {
		requestId: "q1",
		status: "answered",
		answers: [{ id: "q", selected: ["A"] }],
	});
	assert.equal(pending.length, 1);
	assert.match(pending[0]!.title, /Second question/);
	const secondQuestion = pending.shift()!;
	secondQuestion.resolve(secondQuestion.choices.find((choice) => /1\. B/.test(choice))!);
	assert.deepEqual(await q2, {
		requestId: "q2",
		status: "answered",
		answers: [{ id: "q", selected: ["B"] }],
	});
	assert.equal(pending.length, 0);
});

test("A05 parkQuestions leaves an active approval untouched and defers queued questions", async () => {
	const pending: { choices: string[]; resolve: (choice: string | undefined) => void }[] = [];
	const ui = {
		selectChoice(_title: string, choices: string[], _signal: AbortSignal) {
			return new Promise<string | undefined>((resolve) => {
				pending.push({ choices, resolve });
			});
		},
		mountManagedDialog() {
			throw new Error("unexpected native dialog");
		},
		notify() {},
	};
	const dialogs = createDialogs(() => ui as unknown as InteractiveMode);
	const ports = dialogs.ports(0);
	const approval = ports.approvalPort.requestApproval({
		requestId: "ap-park",
		toolCallId: "t1",
		toolName: "bash",
		title: "Approve after park",
	});
	assert.equal(pending.length, 1);
	const queued = ports.questionPort.ask(req("q-park", "Queued behind approval"));
	await dialogs.parkQuestions("session-switch");
	assert.deepEqual(await queued, {
		requestId: "q-park",
		status: "deferred",
		reason: "session-switch",
	});
	assert.equal(pending.length, 1, "park must not touch the approval dialog");
	const step = pending.shift()!;
	step.resolve(step.choices[0]);
	assert.deepEqual(await approval, { requestId: "ap-park", status: "denied" });
	assert.equal(pending.length, 0, "parked questions must not reopen after approval closes");
});

test("A05 queued waiter abort/timeout settles only that waiter while active panel continues", async () => {
	const { ui, clock, ports } = nativeSetup();
	const active = ports.questionPort.ask(req("active", "Active question"));
	const controller = new AbortController();
	const aborted = ports.questionPort.ask(req("queued-abort", "Queued abort"), { signal: controller.signal });
	const timedOut = ports.questionPort.ask(
		req("queued-timeout", "Queued timeout", [{ label: "C" }], { timeoutMs: 25 }),
	);
	assert.equal(ui.mounts.length, 1);
	controller.abort();
	assert.deepEqual(await aborted, { requestId: "queued-abort", status: "cancelled" });
	assert.deepEqual(await timedOut, { requestId: "queued-timeout", status: "timeout" });
	assert.equal(ui.mounts.length, 1);
	assert.equal(ui.mounts[0]!.removed, false);
	assert.match(renderActive(ui), /Active question/);
	clock.now += 1;
	press(ui, "\r");
	assert.deepEqual(await active, {
		requestId: "active",
		status: "answered",
		answers: [{ id: "q", selected: ["A"] }],
	});
	assert.equal(ui.mounts[0]!.removed, true);
});

test("A05 active question request times out and closes its panel", async () => {
	const { ui, ports } = nativeSetup();
	const ask = ports.questionPort.ask(req("timeout-active", "Slow question", undefined, { timeoutMs: 15 }));
	assert.equal(ui.mounts.length, 1);
	assert.deepEqual(await ask, { requestId: "timeout-active", status: "timeout" });
	assert.equal(ui.mounts[0]!.removed, true);
});

test("A05 active merged panel survives partial waiter abort and closes when all abort", async () => {
	const { ui, clock, dialogs, ports } = nativeSetup();
	const questions = question("q", "Shared question");
	const ca = new AbortController();
	const cb = new AbortController();
	const wa = ports.questionPort.ask({ requestId: "wa", questions, source: "worker-a" }, { signal: ca.signal });
	const wb = ports.questionPort.ask({ requestId: "wb", questions, source: "worker-b" }, { signal: cb.signal });
	assert.equal(ui.mounts.length, 1);
	ca.abort();
	assert.deepEqual(await wa, { requestId: "wa", status: "cancelled" });
	assert.equal(ui.mounts[0]!.removed, false);
	assert.match(renderActive(ui), /Shared question/);
	clock.now += 1;
	press(ui, "\r");
	assert.deepEqual(await wb, {
		requestId: "wb",
		status: "answered",
		answers: [{ id: "q", selected: ["A"] }],
	});
	assert.equal(ui.mounts[0]!.removed, true);
	assert.equal(dialogs.isOpen(), false);
	const cc = new AbortController();
	const cd = new AbortController();
	const wc = ports.questionPort.ask({ requestId: "wc", questions, source: "worker-a" }, { signal: cc.signal });
	const wd = ports.questionPort.ask({ requestId: "wd", questions, source: "worker-b" }, { signal: cd.signal });
	assert.equal(ui.mounts.length, 2);
	cc.abort();
	cd.abort();
	assert.deepEqual(await wc, { requestId: "wc", status: "cancelled" });
	assert.deepEqual(await wd, { requestId: "wd", status: "cancelled" });
	assert.equal(ui.mounts[1]!.removed, true);
	assert.equal(dialogs.isOpen(), false);
});

test("A05 manualWait ignores request timeout until explicit answer", async () => {
	const { ui, clock, dialogs, ports } = nativeSetup(true);
	assert.equal(ports.questionPort.manualWait, true);
	const ask = ports.questionPort.ask(req("manual", "Manual wait", undefined, { timeoutMs: 15 }));
	await new Promise((resolve) => setTimeout(resolve, 45));
	assert.equal(ui.mounts.length, 1);
	assert.equal(ui.mounts[0]!.removed, false);
	assert.equal(dialogs.isOpen(), true);
	clock.now += 1;
	press(ui, "\r");
	assert.deepEqual(await ask, {
		requestId: "manual",
		status: "answered",
		answers: [{ id: "q", selected: ["A"] }],
	});
});

test("A05 parkQuestions defers active and queued requests with drafts, records, and closes panels", async () => {
	const appends: AskUserRecord[] = [];
	const draftEvents: { requestId: string; source: string; draft: unknown; status: string }[] = [];
	const hooks: QuestionRecordHooks = {
		append: (record) => appends.push(record),
		list: () => appends,
		onDraft: (request, source, draft, status) => {
			draftEvents.push({ requestId: request.requestId, source, draft, status });
		},
		sessionId: () => "session-1",
	};
	const { ui, clock, dialogs, ports } = nativeSetup(false, hooks);
	const questions = [
		{ id: "q", question: "Draft question", options: [{ label: "A" }, { label: "B" }], multiSelect: true },
	];
	const active = ports.questionPort.ask({ requestId: "ask:active", questions, source: "worker-a" });
	const queued = ports.questionPort.ask({
		requestId: "ask:queued",
		questions: [{ id: "q2", question: "Queued question", options: [{ label: "C" }], multiSelect: false }],
		source: "worker-b",
	});
	assert.equal(ui.mounts.length, 1);
	renderActive(ui);
	clock.now += 1;
	press(ui, " ");
	await dialogs.parkQuestions("session-switch");
	assert.equal(dialogs.isOpen(), false);
	assert.equal(ui.mounts.length, 1);
	assert.equal(ui.mounts[0]!.removed, true);
	const activeResponse = await active;
	const queuedResponse = await queued;
	assert.equal(activeResponse.requestId, "ask:active");
	assert.equal(activeResponse.status, "deferred");
	assert.equal(activeResponse.reason, "session-switch");
	const snapshot = activeResponse.draft as { drafts: { selected: string[] }[]; phase: string };
	assert.deepEqual(snapshot.drafts[0]?.selected, ["A"]);
	assert.equal(queuedResponse.requestId, "ask:queued");
	assert.equal(queuedResponse.status, "deferred");
	assert.equal(queuedResponse.reason, "session-switch");
	assert.ok(
		draftEvents.some(
			(event) =>
				event.requestId === "ask:active" &&
				event.source === "worker-a" &&
				event.status === "deferred" &&
				event.draft,
		),
	);
	const activeRecords = appends.filter((record) => record.requestId === "ask:active");
	assert.deepEqual(
		activeRecords.map((record) => record.status),
		["pending", "deferred"],
	);
	assert.equal(activeRecords[0]!.recordId, "ui:worker-a:ask:active");
	assert.equal(activeRecords[0]!.sessionId, "session-1");
	assert.equal(activeRecords[0]!.toolCallId, "ask:active");
	assert.ok(activeRecords[1]!.draft);
	assert.equal(activeRecords[1]!.reason, "session-switch");
	const queuedRecords = appends.filter((record) => record.requestId === "ask:queued");
	assert.deepEqual(
		queuedRecords.map((record) => record.status),
		["pending", "deferred"],
	);
	assert.equal(queuedRecords[0]!.recordId, "ui:worker-b:ask:queued");
	// The same generation accepts new questions after parking.
	const next = ports.questionPort.ask(req("after-park", "After park"));
	assert.equal(ui.mounts.length, 2);
	clock.now += 1;
	press(ui, "\r");
	assert.deepEqual(await next, {
		requestId: "after-park",
		status: "answered",
		answers: [{ id: "q", selected: ["A"] }],
	});
});

test("A05 generation switch cancels old active and queued questions without showing them in the new generation", async () => {
	const { ui, clock, dialogs } = nativeSetup();
	dialogs.activate(1);
	const oldPorts = dialogs.ports(1);
	const active = oldPorts.questionPort.ask(req("gen-old-active", "Old active"));
	const queued = oldPorts.questionPort.ask(req("gen-old-queued", "Old queued"));
	assert.equal(ui.mounts.length, 1);
	dialogs.activate(2);
	assert.deepEqual(await active, { requestId: "gen-old-active", status: "cancelled" });
	assert.deepEqual(await queued, { requestId: "gen-old-queued", status: "cancelled" });
	assert.equal(ui.mounts.length, 1);
	assert.equal(ui.mounts[0]!.removed, true);
	assert.equal(dialogs.isOpen(), false);
	const next = dialogs.ports(2).questionPort.ask(req("gen-new", "New question"));
	assert.equal(ui.mounts.length, 2);
	assert.match(renderActive(ui), /New question/);
	assert.doesNotMatch(renderActive(ui), /Old queued|Old active/);
	clock.now += 1;
	press(ui, "\r");
	assert.deepEqual(await next, {
		requestId: "gen-new",
		status: "answered",
		answers: [{ id: "q", selected: ["A"] }],
	});
});

test("A05 Ctrl+L defers any phase with draft and Ctrl+K skips current question", async () => {
	const { ui, clock, dialogs, ports } = nativeSetup();
	const deferOther = ports.questionPort.ask(req("defer-other", "Defer in other"));
	renderActive(ui);
	clock.now += 1;
	press(ui, "\x1b[B"); // focus Other row
	press(ui, "\t"); // open Other editor
	press(ui, "d");
	press(ui, "r");
	assert.ok(renderActive(ui).includes("dr" + CURSOR_MARKER));
	press(ui, "\x0c"); // Ctrl+L
	const deferredOther = await deferOther;
	assert.equal(deferredOther.requestId, "defer-other");
	assert.equal(deferredOther.status, "deferred");
	assert.equal(deferredOther.reason, "deferred");
	const otherSnapshot = deferredOther.draft as { phase: string; editorDraft: string; index: number };
	assert.equal(otherSnapshot.phase, "other");
	assert.equal(otherSnapshot.editorDraft, "dr");
	assert.equal(ui.mounts[0]!.removed, true);
	assert.equal(dialogs.isOpen(), false);

	const deferChoose = ports.questionPort.ask(req("defer-choose", "Defer in choose"));
	renderActive(ui);
	clock.now += 1;
	press(ui, "\x0c");
	const deferredChoose = await deferChoose;
	assert.equal(deferredChoose.status, "deferred");
	assert.equal((deferredChoose.draft as { phase: string }).phase, "choose");

	const skip = ports.questionPort.ask({
		requestId: "skip-1",
		questions: [
			{ id: "q1", question: "Skip first", options: [{ label: "A" }], multiSelect: false },
			{ id: "q2", question: "Answer second", options: [{ label: "B" }], multiSelect: false },
		],
	});
	renderActive(ui);
	clock.now += 1;
	press(ui, "\x0b"); // Ctrl+K skips q1
	let skipSettled = false;
	void skip.then(() => {
		skipSettled = true;
	});
	await Promise.resolve();
	assert.equal(skipSettled, false);
	assert.match(renderActive(ui), /Question 2\/2/);
	press(ui, "\r");
	assert.deepEqual(await skip, {
		requestId: "skip-1",
		status: "answered",
		answers: [
			{ id: "q1", selected: [] },
			{ id: "q2", selected: ["B"] },
		],
	});

	const skipOther = ports.questionPort.ask({
		requestId: "skip-other",
		questions: [{ id: "qo", question: "Skip other", options: [], multiSelect: false }],
	});
	renderActive(ui);
	clock.now += 1;
	press(ui, "x");
	press(ui, "\x0b");
	assert.deepEqual(await skipOther, {
		requestId: "skip-other",
		status: "answered",
		answers: [{ id: "qo", selected: [] }],
	});
});

test("A05 opening Enter/Space guard rejects stale or not-ready keydowns and then recovers", async () => {
	const { ui, clock, ports } = nativeSetup();
	const ask = ports.questionPort.ask(req("guard", "Guard question", [{ label: "A" }, { label: "B" }]));
	renderActive(ui);
	let settled = false;
	void ask.then(() => {
		settled = true;
	});
	activeDialog(ui).handleInput?.("\r");
	await Promise.resolve();
	assert.equal(settled, false);
	assert.equal(ui.mounts[0]!.removed, false);
	assert.match(renderActive(ui), /问题刚出现。请再按 Enter 确认。/);
	clock.now += 1;
	activeDialog(ui).handleInput?.("\x1b[13;1:2u"); // repeat Enter
	await Promise.resolve();
	assert.equal(settled, false);
	assert.match(renderActive(ui), /问题刚出现。请再按 Enter 确认。/);
	activeDialog(ui).handleInput?.("\r");
	assert.deepEqual(await ask, {
		requestId: "guard",
		status: "answered",
		answers: [{ id: "q", selected: ["A"] }],
	});
	assert.equal(ui.mounts[0]!.removed, true);

	const spaceAsk = ports.questionPort.ask({
		requestId: "guard-space",
		questions: [{ id: "q", question: "Multi guard", options: [{ label: "A" }, { label: "B" }], multiSelect: true }],
	});
	renderActive(ui);
	activeDialog(ui).handleInput?.(" ");
	await Promise.resolve();
	assert.match(renderActive(ui), /问题刚出现。请再按 Space 切换选中状态。/);
	clock.now += 1;
	activeDialog(ui).handleInput?.(" ");
	activeDialog(ui).handleInput?.("\r");
	assert.deepEqual(await spaceAsk, {
		requestId: "guard-space",
		status: "answered",
		answers: [{ id: "q", selected: ["A"] }],
	});

	const notReady = ports.questionPort.ask(req("guard-ready", "Not ready question"));
	clock.now += 1;
	activeDialog(ui).handleInput?.("\r");
	await Promise.resolve();
	let notReadySettled = false;
	void notReady.then(() => {
		notReadySettled = true;
	});
	await Promise.resolve();
	assert.equal(notReadySettled, false);
	assert.equal(ui.mounts.at(-1)!.removed, false);
	renderActive(ui);
	activeDialog(ui).handleInput?.("\r");
	assert.deepEqual(await notReady, {
		requestId: "guard-ready",
		status: "answered",
		answers: [{ id: "q", selected: ["A"] }],
	});

	// Direct use without requestId keeps the legacy unguarded behavior.
	const directUi = nativeUi();
	const direct = askQuestionsInTerminal(
		directUi as unknown as Pick<InteractiveMode, "mountManagedDialog">,
		question("q", "Direct"),
		new AbortController().signal,
		theme,
		mockTui(),
		{ sources: [] },
	);
	const directCard = directUi.mounts[0]!.dialog;
	const directText = directCard.render(80).join("\n");
	assert.doesNotMatch(directText, /Source: /);
	assert.match(directText, /Ctrl\+L Later · Ctrl\+K Skip/);
	directCard.handleInput?.("\r");
	assert.deepEqual(await direct, { status: "answered", answers: [{ id: "q", selected: ["A"] }] });
});

test("A05 initialDraft/initialState restore drafts and noMerge keeps restored requests independent", async () => {
	const ui = nativeUi();
	const tui = mockTui();
	const controller = new AbortController();
	const direct = askQuestionsInTerminal(
		ui as unknown as Pick<InteractiveMode, "mountManagedDialog">,
		question("q", "Restore other"),
		controller.signal,
		theme,
		tui,
		{
			initialDraft: {
				index: 0,
				drafts: [{ selected: [], notes: {}, custom: "", focusIndex: 1 }],
				phase: "other",
				editorDraft: "restored text",
				answers: [],
			},
			sources: ["worker-x"],
		},
	);
	const card = ui.mounts[0]!.dialog;
	const rendered = card.render(80).join("\n");
	assert.match(rendered, /restored text/);
	assert.match(rendered, /Source: worker-x/);
	card.handleInput?.("\r");
	assert.deepEqual(await direct, {
		status: "answered",
		answers: [{ id: "q", selected: [], custom: "restored text" }],
	});

	const stateQuestions = [
		{ id: "q", question: "Restore state", options: [{ label: "A" }, { label: "B" }], multiSelect: false },
	];
	const initialState = restoreQuestionState(stateQuestions, {
		index: 0,
		drafts: [{ selected: ["B"], notes: {}, custom: "", focusIndex: 1 }],
		phase: "choose",
		editorDraft: "",
	});
	const stateUi = nativeUi();
	const stateAsk = askQuestionsInTerminal(
		stateUi as unknown as Pick<InteractiveMode, "mountManagedDialog">,
		stateQuestions,
		new AbortController().signal,
		theme,
		tui,
		{ initialState },
	);
	stateUi.mounts[0]!.dialog.render(80);
	stateUi.mounts[0]!.dialog.handleInput?.("\r");
	assert.deepEqual(await stateAsk, {
		status: "answered",
		answers: [{ id: "q", selected: ["B"] }],
	});

	const { ui: brokerUi, clock, ports } = nativeSetup();
	const questions = question("q", "Same question");
	const active = ports.questionPort.ask({ requestId: "ask:active", questions });
	assert.equal(brokerUi.mounts.length, 1);
	const restored = ports.questionPort.ask(
		{ requestId: "ask:restored", questions },
		{
			noMerge: true,
			initialDraft: {
				index: 0,
				drafts: [{ selected: [], notes: {}, custom: "", focusIndex: 1 }],
				phase: "other",
				editorDraft: "restored",
				answers: [],
			},
		},
	);
	assert.equal(brokerUi.mounts.length, 1, "restored request must queue independently, not merge");
	clock.now += 1;
	press(brokerUi, "\r");
	assert.deepEqual(await active, {
		requestId: "ask:active",
		status: "answered",
		answers: [{ id: "q", selected: ["A"] }],
	});
	assert.equal(brokerUi.mounts.length, 2);
	assert.match(renderActive(brokerUi), /restored/);
	clock.now += 1;
	press(brokerUi, "\r");
	assert.deepEqual(await restored, {
		requestId: "ask:restored",
		status: "answered",
		answers: [{ id: "q", selected: [], custom: "restored" }],
	});
});

test("A05 record hooks write non-main records, honor shouldRecord/list, and onDraft covers main", async () => {
	const appends: AskUserRecord[] = [];
	const draftEvents: { requestId: string; source: string; draft: unknown; status: string }[] = [];
	const hooks: QuestionRecordHooks = {
		append: (record) => appends.push(record),
		list: () => appends,
		sessionId: () => "session-1",
		onDraft: (request, source, draft, status) => {
			draftEvents.push({ requestId: request.requestId, source, draft, status });
		},
	};
	const { ui, clock, ports } = nativeSetup(false, hooks);
	const workerAsk = ports.questionPort.ask({
		requestId: "ask:worker",
		questions: question("q", "Worker question"),
		source: "worker-alpha",
	});
	assert.equal(appends.length, 1);
	assert.equal(appends[0]!.recordId, "ui:worker-alpha:ask:worker");
	assert.equal(appends[0]!.toolCallId, "ask:worker");
	assert.equal(appends[0]!.requestId, "ask:worker");
	assert.equal(appends[0]!.source, "worker-alpha");
	assert.equal(appends[0]!.sessionId, "session-1");
	assert.equal(appends[0]!.status, "pending");
	assert.equal(typeof appends[0]!.createdAt, "string");
	assert.equal(typeof appends[0]!.updatedAt, "string");
	renderActive(ui);
	clock.now += 1;
	press(ui, "\r");
	assert.deepEqual(await workerAsk, {
		requestId: "ask:worker",
		status: "answered",
		answers: [{ id: "q", selected: ["A"] }],
	});
	assert.equal(appends.length, 2);
	assert.equal(appends[1]!.recordId, "ui:worker-alpha:ask:worker");
	assert.equal(appends[1]!.status, "answered");
	assert.deepEqual(appends[1]!.answers, [{ id: "q", selected: ["A"] }]);
	assert.equal(draftEvents.length, 0);

	const mainAsk = ports.questionPort.ask({
		requestId: "ask:main",
		questions: question("q", "Main question"),
		source: "main",
	});
	assert.equal(appends.length, 2, "main source is recorded by ask-user feature, not by broker");
	renderActive(ui);
	clock.now += 1;
	activeDialog(ui).handleInput?.("\x0c");
	const mainResponse = await mainAsk;
	assert.equal(mainResponse.status, "deferred");
	assert.equal(mainResponse.reason, "deferred");
	assert.ok(mainResponse.draft);
	assert.equal(appends.length, 2);
	assert.equal(draftEvents.length, 1);
	assert.equal(draftEvents[0]!.requestId, "ask:main");
	assert.equal(draftEvents[0]!.source, "main");
	assert.equal(draftEvents[0]!.status, "deferred");
	assert.ok(draftEvents[0]!.draft);

	const overrideRecords: AskUserRecord[] = [];
	const overrideHooks: QuestionRecordHooks = {
		append: (record) => overrideRecords.push(record),
		list: () => overrideRecords,
		shouldRecord: (request) => request.source === "main" && request.requestId === "ask:main-record",
	};
	const override = nativeSetup(false, overrideHooks);
	const overrideAsk = override.ports.questionPort.ask({
		requestId: "ask:main-record",
		questions: question("q", "Override record"),
		source: "main",
	});
	assert.equal(overrideRecords.length, 1);
	assert.equal(overrideRecords[0]!.recordId, "ui:main:ask:main-record");
	renderActive(override.ui);
	override.clock.now += 1;
	press(override.ui, "\r");
	await overrideAsk;
	assert.deepEqual(
		overrideRecords.map((record) => record.status),
		["pending", "answered"],
	);

	// Existing record from list() suppresses a duplicate pending append.
	const existing: AskUserRecord = {
		recordId: "ui:worker-beta:ask:dup",
		requestId: "ask:dup",
		toolCallId: "ask:dup",
		source: "worker-beta",
		questions: [{ id: "q", question: "Duplicated record", options: [{ label: "A" }], multiSelect: false }],
		status: "pending",
		createdAt: "2020-01-01T00:00:00.000Z",
		updatedAt: "2020-01-01T00:00:00.000Z",
	};
	const listedRecords: AskUserRecord[] = [existing];
	const dup = nativeSetup(false, {
		append: (record) => listedRecords.push(record),
		list: () => listedRecords,
	});
	const dupAsk = dup.ports.questionPort.ask({
		requestId: "ask:dup",
		questions: question("q", "Duplicated record"),
		source: "worker-beta",
	});
	assert.equal(listedRecords.length, 1, "existing pending record must not be appended twice");
	renderActive(dup.ui);
	dup.clock.now += 1;
	press(dup.ui, "\r");
	await dupAsk;
	assert.deepEqual(
		listedRecords.slice(1).map((record) => record.status),
		["answered"],
	);
});

test("A05 direct question dialog returns cancelled result with draft on abort/escape and initial abort", async () => {
	const clock = { now: 500 };
	const ui = nativeUi();
	const tui = mockTui();
	const controller = new AbortController();
	const direct = askQuestionsInTerminal(
		ui as unknown as Pick<InteractiveMode, "mountManagedDialog">,
		[{ id: "q", question: "Abort me", options: [{ label: "A" }], multiSelect: false }],
		controller.signal,
		theme,
		tui,
		{ requestId: "abort-direct", now: () => clock.now },
	);
	const card = ui.mounts[0]!.dialog;
	const initialText = card.render(80).join("\n");
	assert.doesNotMatch(initialText, /Source: /);
	clock.now += 1;
	card.handleInput?.("\x1b[B");
	card.handleInput?.("\t");
	card.handleInput?.("a");
	card.handleInput?.("b");
	controller.abort();
	const cancelled = await direct;
	assert.equal(cancelled.status, "cancelled");
	assert.deepEqual(cancelled.answers, []);
	const snapshot = cancelled.draft as { phase: string; editorDraft: string };
	assert.equal(snapshot.phase, "other");
	assert.equal(snapshot.editorDraft, "ab");
	assert.equal(ui.mounts[0]!.removed, true);

	const escapeUi = nativeUi();
	const escapeAsk = askQuestionsInTerminal(
		escapeUi as unknown as Pick<InteractiveMode, "mountManagedDialog">,
		question("q", "Escape me"),
		new AbortController().signal,
		theme,
		mockTui(),
	);
	escapeUi.mounts[0]!.dialog.render(80);
	escapeUi.mounts[0]!.dialog.handleInput?.("\x1b");
	const escaped = await escapeAsk;
	assert.equal(escaped.status, "cancelled");
	assert.deepEqual(escaped.answers, []);
	assert.ok(escaped.draft && typeof escaped.draft === "object");

	const preAbortedUi = nativeUi();
	const preAborted = new AbortController();
	preAborted.abort();
	const initial = await askQuestionsInTerminal(
		preAbortedUi as unknown as Pick<InteractiveMode, "mountManagedDialog">,
		question("q", "Pre-aborted"),
		preAborted.signal,
		theme,
		mockTui(),
		{
			initialDraft: {
				index: 0,
				drafts: [{ selected: ["A"], notes: {}, custom: "", focusIndex: 0 }],
				phase: "choose",
				editorDraft: "",
				answers: [],
			},
		},
	);
	assert.equal(preAbortedUi.mounts.length, 0);
	assert.equal(initial.status, "cancelled");
	assert.deepEqual(initial.answers, []);
	assert.deepEqual((initial.draft as { drafts: { selected: string[] }[] }).drafts[0]?.selected, ["A"]);
});

test("A05 onDraft captures cancelled drafts on waiter abort and generation switch", async () => {
	const draftEvents: { requestId: string; source: string; draft: unknown; status: string }[] = [];
	const appends: AskUserRecord[] = [];
	const hooks: QuestionRecordHooks = {
		append: (record) => appends.push(record),
		list: () => appends,
		onDraft: (request, source, draft, status) => {
			draftEvents.push({ requestId: request.requestId, source, draft, status });
		},
	};
	const { ui, clock, dialogs, ports } = nativeSetup(false, hooks);
	const controller = new AbortController();
	const aborted = ports.questionPort.ask(
		{ requestId: "ask:abort-draft", questions: question("q", "Abort draft"), source: "main" },
		{ signal: controller.signal },
	);
	renderActive(ui);
	clock.now += 1;
	press(ui, "\x1b[B");
	press(ui, "\t");
	press(ui, "a");
	controller.abort();
	assert.deepEqual(await aborted, { requestId: "ask:abort-draft", status: "cancelled" });
	assert.equal(draftEvents.length, 1);
	assert.equal(draftEvents[0]!.requestId, "ask:abort-draft");
	assert.equal(draftEvents[0]!.source, "main");
	assert.equal(draftEvents[0]!.status, "cancelled");
	const abortSnapshot = draftEvents[0]!.draft as { phase: string; editorDraft: string };
	assert.equal(abortSnapshot.phase, "other");
	assert.equal(abortSnapshot.editorDraft, "a");
	assert.equal(appends.length, 0, "main source broker records stay suppressed");

	const generationAsk = ports.questionPort.ask({
		requestId: "ask:gen-draft",
		questions: question("q", "Gen draft"),
		source: "worker-gen",
	});
	renderActive(ui);
	clock.now += 1;
	press(ui, "\x1b[B");
	press(ui, "\t");
	press(ui, "z");
	dialogs.activate(2);
	assert.deepEqual(await generationAsk, { requestId: "ask:gen-draft", status: "cancelled" });
	assert.ok(
		draftEvents.some(
			(event) =>
				event.requestId === "ask:gen-draft" &&
				event.status === "cancelled" &&
				(event.draft as { editorDraft?: string }).editorDraft === "z",
		),
	);
	const generationRecords = appends.filter((record) => record.requestId === "ask:gen-draft");
	assert.deepEqual(
		generationRecords.map((record) => record.status),
		["pending", "cancelled"],
	);
	assert.equal(generationRecords[1]!.reason, "session");
	assert.ok(generationRecords[1]!.draft);
});
