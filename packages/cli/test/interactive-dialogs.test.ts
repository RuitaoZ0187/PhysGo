import assert from "node:assert/strict";
import test from "node:test";
import type { InteractiveMode, Theme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, KeybindingsManager, setKeybindings, type TUI, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import type { DialogResult, QuestionRequest } from "@physgo/contracts";
import { createDialogs } from "../src/interactive/dialogs.ts";
import { createNativeTuiController } from "../src/native-tui.ts";
import { FakeTerminal, makeHarnessFixture, optionalFeatures } from "./fixtures/workflow-terminal.ts";

type MountedDialog = Parameters<InteractiveMode["mountManagedDialog"]>[0];
type Choice = (choices: string[], signal: AbortSignal) => string | undefined | Promise<string | undefined>;

function surface(...planned: Choice[]) {
	const steps: { title: string; choices: string[]; signal: AbortSignal }[] = [];
	const mounted = Promise.withResolvers<MountedDialog>();
	let removed = 0;
	return {
		steps,
		mounted: mounted.promise,
		get removed() {
			return removed;
		},
		selectChoice(title: string, choices: string[], signal: AbortSignal) {
			steps.push({ title, choices, signal });
			const next = planned.shift();
			assert.ok(next, "unexpected selector");
			return Promise.resolve(next(choices, signal));
		},
		mountManagedDialog(dialog: MountedDialog) {
			mounted.resolve(dialog);
			return () => {
				removed++;
			};
		},
		notify() {},
	};
}

function row(pattern: RegExp): Choice {
	return (choices) => {
		const choice = choices.find((label) => pattern.test(label));
		assert.ok(choice, JSON.stringify(choices));
		return choice;
	};
}

const batch: QuestionRequest = {
	requestId: "q-1",
	timeoutMs: 2_000,
	questions: [
		{
			id: "method",
			header: "Method",
			question: "How should the run proceed?",
			multiSelect: false,
			options: [{ label: "Finite differences", description: "Compare two step sizes" }],
		},
		{
			id: "checks",
			question: "Which checks?",
			multiSelect: true,
			options: [{ label: "Units" }, { label: "Convergence" }],
		},
	],
};

test("ask_user_question handles a batch and submits explicitly selected options in order", async () => {
	const ui = surface(row(/Finite differences/), row(/Units/), row(/Convergence/), row(/Units/), row(/^Done$/));
	const dialogs = createDialogs(() => ui);
	dialogs.activate(7);
	const result = await dialogs.ports(7).questionPort.ask(batch);
	assert.deepEqual(result, {
		requestId: batch.requestId,
		status: "answered",
		answers: [
			{ id: "method", selected: ["Finite differences"] },
			{ id: "checks", selected: ["Convergence"] },
		],
	});
	assert.ok(ui.steps.every((step) => step.choices[0] === "Cancel"));
	assert.equal(
		ui.steps[0]?.choices.some((choice) => choice.includes("Compare two step sizes")),
		true,
	);
	assert.equal(ui.steps[1]?.choices.includes("Done"), false);
	assert.ok(ui.steps.every((step) => step.signal === ui.steps[0]?.signal));
	assert.equal(dialogs.isOpen(), false);
});

test("ask_user_question captures custom Unicode text without selecting a listed option", async () => {
	const ui = surface(row(/custom answer/i));
	const dialogs = createDialogs(() => ui);
	const ask = dialogs.ports(0).questionPort.ask({ ...batch, questions: batch.questions.slice(0, 1) });
	const text = await Promise.race([ui.mounted, ask.then(() => assert.fail("custom text field was not shown"))]);
	assert.equal(dialogs.isOpen(), true);
	for (const key of ["细", " ", "网", "格", "\r"]) text.handleInput?.(key);
	assert.deepEqual(await ask, {
		requestId: batch.requestId,
		status: "answered",
		answers: [{ id: "method", selected: [], custom: "细 网格" }],
	});
	assert.equal(ui.removed, 1);
	assert.equal(dialogs.isOpen(), false);
});

test("one total question deadline releases a selector that ignores cancellation", async () => {
	const late = Promise.withResolvers<string | undefined>();
	const ui = surface(row(/Finite differences/), () => late.promise);
	const dialogs = createDialogs(() => ui);
	const ask = dialogs.ports(0).questionPort.ask({ ...batch, timeoutMs: 100 });
	assert.deepEqual(await ask, { requestId: batch.requestId, status: "timeout" });
	assert.equal(ui.steps.length, 2);
	assert.equal(ui.steps[0]?.signal, ui.steps[1]?.signal);
	late.resolve("untrusted late answer");
	assert.equal(dialogs.isOpen(), false);
});

test("aborting or changing generation discards previous answers and ignores late choices", async () => {
	for (const cancel of ["signal", "generation"] as const) {
		const ready = Promise.withResolvers<void>();
		const late = Promise.withResolvers<string | undefined>();
		const ui = surface(
			row(/Finite differences/),
			() => {
				ready.resolve();
				return late.promise;
			},
			(choices) => choices[0],
		);
		const dialogs = createDialogs(() => ui);
		const controller = new AbortController();
		const ask = dialogs.ports(0).questionPort.ask(batch, { signal: controller.signal });
		await Promise.race([ready.promise, ask.then(() => assert.fail("second question was not shown"))]);
		if (cancel === "signal") controller.abort();
		else dialogs.activate(1);
		assert.deepEqual(await ask, { requestId: batch.requestId, status: "cancelled" });
		late.resolve("stale");
		const request = { ...batch, requestId: "next", questions: batch.questions.slice(0, 1) };
		const next = await dialogs.ports(cancel === "signal" ? 0 : 1).questionPort.ask(request);
		assert.deepEqual(next, { requestId: "next", status: "cancelled" });
	}
});

test("choosing the initial row never approves a tool or answers a question", async () => {
	const ui = surface(
		(choices) => choices[0],
		(choices) => choices[0],
	);
	const dialogs = createDialogs(() => ui);
	const ports = dialogs.ports(0);
	const answer = await ports.questionPort.ask({ ...batch, questions: batch.questions.slice(0, 1) });
	assert.deepEqual(answer, { requestId: batch.requestId, status: "cancelled" });
	assert.deepEqual(
		await ports.approvalPort.requestApproval({
			requestId: "approval",
			toolCallId: "tool",
			toolName: "bash",
			title: "Tool approval",
		}),
		{ requestId: "approval", status: "denied" },
	);
});

test("a confirmed row cannot approve after the dialog generation changes", async () => {
	const ui = surface(row(/^Allow once$/));
	let now = 1_000;
	const dialogs = createDialogs(
		() => ui,
		() => now,
	);
	const approval = dialogs.ports(0).approvalPort.requestApproval({
		requestId: "stale-approval",
		toolCallId: "tool",
		toolName: "bash",
		title: "Approve tool",
	});
	now += 1_000;
	queueMicrotask(() => queueMicrotask(() => dialogs.activate(1)));
	assert.deepEqual(await approval, { requestId: "stale-approval", status: "cancelled" });
});

test("full Workflow preview supports optional paging, redaction and explicit confirmation", async () => {
	const ui = surface();
	const dialogs = createDialogs(() => ui);
	const body = [
		"PLAN START",
		...Array.from({ length: 117 }, (_, i) => `Planning row ${i} ${"x".repeat(245)}`),
		"api_key=SYNTHETIC_PREVIEW_SECRET",
		"\x1b[2Junsafe terminal sequence",
		"PLAN FINAL LINE",
	].join("\n");
	const requestId = "long-plan";
	const confirm = dialogs
		.ports(0)
		.decisionPort.request({ requestId, kind: "workflow_apply", title: "Review plan", body });
	const preview = await Promise.race([
		ui.mounted,
		confirm.then(() => assert.fail("scrollable preview was not shown")),
	]);
	const first = preview.render(64).join("\n");
	assert.match(first, /PLAN START/);
	assert.doesNotMatch(first, /PLAN FINAL LINE/);
	assert.match(first, /↑↓ Select · PgUp\/PgDn Scroll/);
	preview.handleInput?.("\x1b[B");
	assert.match(preview.render(64).join("\n"), /PLAN START[\s\S]*› Confirm these changes/u);
	assert.doesNotMatch(preview.render(64).join("\n"), /locked|Review all lines/);
	preview.handleInput?.("\x1b[A");
	assert.match(preview.render(64).join("\n"), /PLAN START[\s\S]*› Cancel/u);
	const mouse = (type: "press" | "drag" | "release" | "click", x: number, y: number) =>
		preview.handleMouse?.({
			type,
			x,
			y,
			screenX: x,
			screenY: y,
			button: "left",
			width: 64,
			height: 16,
			shift: false,
			alt: false,
			ctrl: false,
		});
	mouse(
		"click",
		5,
		preview.render(64).findIndex((line) => line.includes("Confirm these changes")),
	);
	assert.match(preview.render(64).join("\n"), /› Confirm these changes/u);
	assert.equal(mouse("press", 63, 1)?.capture, true);
	mouse("drag", 5, 23);
	mouse("release", 5, 23);
	assert.match(preview.render(64).join("\n"), /PLAN FINAL LINE/);
	preview.handleInput?.("\t");
	assert.doesNotMatch(preview.render(64).join("\n"), /› Confirm these changes/u);
	preview.handleInput?.("\x1b[H");
	preview.render(64);
	preview.handleInput?.("\x1b[F");
	const end = preview.render(64).join("\n");
	assert.match(end, /PLAN FINAL LINE/);
	assert.doesNotMatch(end, /SYNTHETIC_PREVIEW_SECRET|\x1b\[2J/u);
	preview.handleInput?.("\t");
	assert.match(preview.render(64).join("\n"), /› Confirm these changes/u);
	preview.handleInput?.("\x1b[A");
	preview.handleInput?.("\x1b[H");
	const rendered = [];
	for (let i = 0; i <= body.length; i++) {
		const page = preview.render(64).join("\n");
		assert.notEqual(page, rendered.at(-1), "PageDown must advance through the document");
		rendered.push(page);
		if (page.includes("PLAN FINAL LINE")) break;
		preview.handleInput?.("\x1b[6~");
	}
	assert.match(rendered.join("\n"), /Planning row 116/);
	preview.handleInput?.("\x1b[B");
	assert.match(preview.render(64).join("\n"), /PLAN FINAL LINE[\s\S]*› Confirm these changes/u);
	preview.handleInput?.("\x1b[A");
	assert.match(preview.render(64).join("\n"), /› Cancel/u);
	const choice = preview.render(64).findIndex((line) => line.includes("Confirm these changes"));
	mouse("click", 5, choice);
	assert.match(preview.render(64).join("\n"), /› Confirm these changes/u);
	assert.equal(ui.removed, 0);
	mouse("click", 5, choice - 1);
	assert.match(preview.render(64).join("\n"), /› Confirm these changes/u, "a blank row does not select Cancel");
	mouse(
		"click",
		5,
		preview.render(64).findIndex((line) => line.includes("Cancel")),
	);
	assert.match(preview.render(64).join("\n"), /› Cancel/u);
	preview.handleInput?.("\t");
	preview.render(64);
	preview.handleInput?.("\r");
	assert.deepEqual(await confirm, { requestId, action: "approve" });
	assert.equal(ui.removed, 1);
});

test("long confirmation defaults to cancellation, closes on Escape or generation change and rejects oversize", async () => {
	for (const close of ["enter", "escape", "generation", "approve"] as const) {
		const ui = surface();
		let now = 1000;
		const dialogs = createDialogs(
			() => ui,
			() => now,
		);
		const requestId = `long-plan-${close}`;
		const confirm = dialogs.ports(0).decisionPort.request({
			requestId,
			kind: "workflow_apply",
			title: "Review plan",
			body: "review content\n".repeat(250),
		});
		const preview = await Promise.race([
			ui.mounted,
			confirm.then(() => assert.fail("scrollable preview was not shown")),
		]);
		preview.render(64);
		now += 100;
		if (close === "approve") {
			preview.handleInput?.("\x1b[B");
			preview.handleInput?.("\r");
		} else if (close === "generation") dialogs.activate(1);
		else preview.handleInput?.(close === "enter" ? "\r" : "\x1b");
		assert.deepEqual(await confirm, { requestId, action: close === "approve" ? "approve" : "cancel" });
		assert.equal(ui.removed, 1);
	}
	const ui = surface();
	const dialogs = createDialogs(() => ui);
	assert.deepEqual(
		await dialogs.ports(0).decisionPort.request({
			requestId: "too-large",
			kind: "workflow_apply",
			title: "Review plan",
			body: "x".repeat(1_000_000),
		}),
		{ requestId: "too-large", action: "cancel" },
	);
	assert.equal(ui.steps.length, 0);
	assert.equal(dialogs.isOpen(), false);
});

test("the native TUI shows a paged Workflow preview and keeps short confirmation keys", async (t) => {
	const fx = makeHarnessFixture(t);
	const terminal = new FakeTerminal();
	const long = Promise.withResolvers<DialogResult>();
	const short = Promise.withResolvers<DialogResult>();
	const controller = await createNativeTuiController({ ...fx.hostOptions, terminal, hostOverrides: optionalFeatures });
	t.after(() => controller.stop());
	await controller.start();
	await controller.runtime.registerFeature({
		id: "confirmation-test",
		register(ctx) {
			ctx.commands.register({
				name: "synthetic-confirm",
				description: "Open a synthetic preview",
				async handler(args, command) {
					const paged = args === "long";
					const result = await command.decisions.request({
						requestId: paged ? "long" : "short",
						kind: "workflow_apply",
						title: paged ? "Inspect synthetic long draft" : "Inspect synthetic short draft",
						body: paged
							? `${"Proof steps before terminal marker\n".repeat(970)}LAST REVIEW LINE`
							: "Single update",
					});
					(paged ? long : short).resolve(result);
				},
			});
		},
	});
	const runLong = controller.runtime.session.prompt("/synthetic-confirm long", { origin: "direct-human" });
	await terminal.expect("Inspect synthetic long draft");
	terminal.key("\x1b[F");
	await terminal.expect("LAST REVIEW LINE");
	terminal.key("\x1b");
	assert.deepEqual(await long.promise, { requestId: "long", action: "cancel" });
	await runLong;
	const runShort = controller.runtime.session.prompt("/synthetic-confirm short", { origin: "direct-human" });
	await terminal.expect("Inspect synthetic short draft");
	terminal.key("\x1b[B");
	terminal.key("\r");
	assert.deepEqual(await short.promise, { requestId: "short", action: "approve" });
	await runShort;
});

async function permissionCase(
	timeoutMs?: number,
	overview?: string,
	sessionChoice = true,
	body = "Preview digest: abc",
) {
	const ui = surface();
	const terminal = { columns: 80, rows: 28 };
	let now = 1000;
	const dialogs = createDialogs(
		() => ui,
		() => now,
		() => ({ terminal, renderNow() {} }) as TUI,
		() =>
			({
				bold: (s: string) => s,
				fg: (_: string, s: string) => s,
				bg: (_: string, s: string) => s,
			}) as unknown as Theme,
	);
	const result = dialogs.ports(0).approvalPort.requestApproval({
		requestId: "case",
		toolCallId: "test",
		toolName: "write",
		title: "Review tool",
		sessionChoice,
		...(overview ? { overview, body } : {}),
		timeoutMs,
	});
	const card = await ui.mounted;
	const render = () => card.render(terminal.columns).join("\n");
	const send = (...keys: string[]) => {
		for (const key of keys) card.handleInput?.(key);
	};
	render();
	now += 1000;
	return { ui, terminal, dialogs, result, render, send };
}

test("approval details toggle both ways and are optional for either scope", async () => {
	const f = await permissionCase(undefined, "批准上传计划 · 本次不连接服务器");
	assert.match(f.render(), /批准上传计划[\s\S]*D Details[\s\S]*Allow once/);
	assert.doesNotMatch(f.render(), /Preview digest|locked|Review to allow/);
	f.send("d");
	assert.match(f.render(), /Preview digest: abc/);
	assert.match(f.render(), /D Summary/);
	f.send("d");
	assert.match(f.render(), /批准上传计划/);
	f.send("\x1b[B", "\r");
	assert.deepEqual(await f.result, { requestId: "case", status: "approved" });
	const direct = await permissionCase(undefined, "上传预览", true, "Details\n".repeat(120));
	direct.send("\x1b[B", "\x1b[B", "\r");
	assert.deepEqual(await direct.result, { requestId: "case", status: "approved", scope: "session" });
});

test("Permission arrows select on summary and across pages without granting until Enter", async () => {
	const f = await permissionCase(undefined, "上传预览", true, "Review line\n".repeat(22) + "Last line");
	f.send("\x1b[B");
	assert.match(f.render(), /› ○ Allow once/);
	assert.equal(f.ui.removed, 0);
	f.send("d");
	assert.match(f.render(), /› ○ Deny\s/);
	f.send("\x1b[B", "\x1b[B");
	const first = f.render();
	assert.match(first, /Lines 1–[\s\S]*› ○ Allow for this session/);
	assert.match(first, /↑↓ Select · PgUp\/PgDn Scroll/);
	f.send("\x1b[A");
	assert.equal(f.ui.removed, 0);
	assert.match(f.render(), /› ○ Allow once/);
	let end = f.render();
	for (let i = 0; i < 24 && !end.includes("Last line"); i++) {
		f.send("\x1b[6~");
		const page = f.render();
		assert.notEqual(page, end);
		end = page;
	}
	assert.match(end, /Last line/);
	assert.doesNotMatch(end, /locked/);
	f.send("\x1b[B");
	assert.match(f.render(), /› ○ Allow for this session/);
	f.send("\x1b[A", "\r");
	assert.deepEqual(await f.result, { requestId: "case", status: "approved" });
});

test("Explicitly single-use requests offer details without a session grant", async () => {
	const f = await permissionCase(undefined, "本次上传", false);
	assert.match(f.render(), /Allow once/);
	assert.doesNotMatch(f.render(), /Allow for this session/);
	f.send("d");
	assert.match(f.render(), /Preview digest: abc/);
	f.send("\x1b[B", "\r");
	assert.deepEqual(await f.result, { requestId: "case", status: "approved" });
});

test("Workflow local summary allows confirmation without paging through the PLAN, with details on demand", async () => {
	const ui = surface();
	let now = 1000;
	const dialogs = createDialogs(
		() => ui,
		() => now,
	);
	const result = dialogs.ports(0).decisionPort.request({
		kind: "workflow_apply",
		requestId: "local-plan",
		title: "Phase 08 · 覆盖计划并同步阶段状态",
		reviewSummary: "08-PLAN.md\n新增计划 · 08-06\n原评估将标为过期 · 08-01",
		body: "Replace PLAN\n" + "Long plan text\n".repeat(349) + "sha256:abc",
	});
	const card = await ui.mounted;
	const frame = () => card.render(80).join("\n");
	assert.match(frame(), /08-06[\s\S]*08-01[\s\S]*D Details/);
	assert.doesNotMatch(frame(), /Long plan text|sha256|locked/);
	card.handleInput?.("d");
	assert.match(frame(), /Long plan text[\s\S]*D Summary/);
	card.handleInput?.("d");
	assert.match(frame(), /› Cancel/);
	now += 1000;
	card.handleInput?.("\x1b[B");
	assert.match(frame(), /› Confirm these changes/);
	card.handleInput?.("\r");
	assert.equal((await result).action, "approve");
});

test("Chat and Main show the same concise connector review and keep the original details", async () => {
	for (const origin of ["", "[Chat #1] "]) {
		const ui = surface();
		const dialogs = createDialogs(() => ui);
		const result = dialogs.ports(0).decisionPort.request({
			kind: "workflow_apply",
			requestId: "pull",
			title: origin + "Workflow connector",
			reviewSummary: "Overleaf · Pull\n发现 1 个冲突文件 · ref.bib\n不会覆盖稿件。",
			body: "Target files: paper.tex\nPreview digest: abc",
		});
		const card = await ui.mounted;
		const frame = () => card.render(78).join("\n");
		assert.ok(frame().includes(origin + "Workflow connector"));
		assert.match(frame(), /冲突文件 · ref.bib[\s\S]*D Details/);
		assert.doesNotMatch(frame(), /Preview digest|Target files/);
		card.handleInput?.("d");
		assert.match(frame(), /Target files: paper.tex[\s\S]*Preview digest: abc/);
		card.handleInput?.("\x1b");
		assert.notEqual((await result).action, "approve");
	}
});

test("One-time approvals mark all choices and offer no session grant", async () => {
	const ui = surface();
	let now = 1_000;
	const dialogs = createDialogs(
		() => ui,
		() => now,
	);
	const result = dialogs.ports(0).decisionPort.request({
		requestId: "one-time",
		kind: "workflow_apply",
		sessionChoice: false,
		title: "发送这次修改？",
		body: "Preview digest: abc",
		reviewSummary: "将向远端推送 1 个文件",
	});
	const card = await ui.mounted;
	const frame = card.render(52).join("\n");
	assert.match(frame, /将向远端推送 1 个文件/);
	assert.doesNotMatch(frame, /Preview digest/);
	assert.doesNotMatch(frame, /locked|Review to allow/);
	card.handleInput?.("d");
	assert.match(card.render(52).join("\n"), /Preview digest: abc/);
	assert.match(frame, /› ○ Deny\s/);
	assert.match(frame, /○ Allow once/);
	assert.match(frame, /○ Deny with note:/);
	assert.doesNotMatch(frame, /Allow for this session/);
	now += 1000;
	card.handleInput?.("\x1b[B");
	card.handleInput?.("\r");
	assert.deepEqual(await result, { requestId: "one-time", action: "approve" });
});

test("Permission Other stays inline, accepts pasted text, and never treats typed labels as authorization", async () => {
	const f = await permissionCase();
	f.send("\x1b[B", "\x1b[B", "\x1b[B", "\x1b[200~Approve once\r\n原样\x1b[201~", "j", "\x7f");
	assert.match(f.render(), /› ○ Deny with note: Approve once 原样\x1b_pi:c\x07█/);
	f.send("\x1b[A", "\x1b[D", "\r", "\r");
	assert.deepEqual(await f.result, {
		requestId: "case",
		status: "denied",
		reason: "OTHER",
		note: "Approve once\n原样",
	});
	assert.equal(f.ui.removed, 1);
});

test("Tab edits only the selected permission note; Escape returns and keeps that option's draft", async () => {
	const f = await permissionCase();
	f.send("\t", "仅预览");
	assert.match(f.render(), /Note for Deny/);
	f.send("\x1b");
	assert.match(f.render(), /Deny.*Note.*仅预览/);
	f.send("\t", "。", "\r");
	assert.deepEqual(await f.result, { requestId: "case", status: "denied", note: "仅预览。" });
});

test("Permission edits cannot survive cancellation, deadline or a new session", async () => {
	for (const method of ["empty", "escape", "expired", "session"]) {
		const f = await permissionCase(method === "expired" ? 40 : undefined);
		f.send("\x1b[B", "\x1b[B", "\x1b[B", "\t");
		if (method === "empty") f.send(" ", "\r");
		else f.send("Approve once");
		if (method === "escape") f.send("\x1b");
		if (method === "session") f.dialogs.activate(1);
		assert.deepEqual(await f.result, { requestId: "case", status: method === "expired" ? "timeout" : "cancelled" });
		f.send("\r");
		assert.equal(f.ui.removed, 1);
	}
});

test("Custom select bindings, key repeats, and hidden approval rows never authorize", async () => {
	const previous = getKeybindings();
	setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.confirm": "x" }));
	try {
		const f = await permissionCase();
		f.send("\x1b[B", "x", "\x1b[13;1:2u");
		assert.equal(f.ui.removed, 0);
		f.terminal.columns = 12;
		assert.match(f.render(), /请放大/);
		f.send("\r");
		f.terminal.columns = 80;
		f.send("\r");
		assert.equal(f.ui.removed, 0);
		assert.match(f.render(), /› ○ Deny/);
		f.send("\x1b[B", "\t", "批准此次", "\r");
		assert.deepEqual(await f.result, { requestId: "case", status: "approved", note: "批准此次" });
	} finally {
		setKeybindings(previous);
	}
});

test("Workflow Tab remains navigation only and remapping select.confirm cannot commit", async () => {
	const previous = getKeybindings();
	setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.confirm": "x" }));
	try {
		const ui = surface();
		let now = 1000;
		const dialog = createDialogs(
			() => ui,
			() => now,
		);
		const result = dialog
			.ports(0)
			.decisionPort.request({ kind: "workflow_apply", requestId: "workflow", title: "Review" });
		const card = await ui.mounted;
		card.render(80);
		now += 1000;
		card.handleInput?.("\t");
		const visible = card.render(80).join("\n");
		assert.doesNotMatch(visible, /Deny with note: |补充说明/);
		assert.match(visible, /› Confirm these changes/);
		card.handleInput?.("x");
		assert.equal(ui.removed, 0);
		card.handleInput?.("\r");
		assert.deepEqual(await result, { requestId: "workflow", action: "approve" });
	} finally {
		setKeybindings(previous);
	}
});

test("Oversize notes do not silently remove a condition from a permission decision", async () => {
	const f = await permissionCase();
	f.send("\x1b[B", "\t", "x".repeat(8193), "\r");
	assert.deepEqual(await f.result, { requestId: "case", status: "cancelled" });
});
