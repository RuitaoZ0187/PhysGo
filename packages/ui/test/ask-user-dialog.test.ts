import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { NormalizedQuestion } from "@physgo/ask-user";
import { askQuestions, cancelActiveAsks } from "../src/ask-user-dialog.ts";
import { acquirePermission, getBrokerSnapshot, resetBrokerForTests } from "../src/modal-broker.ts";

type AskHost = Parameters<typeof askQuestions>[0];

interface FakeComponent {
	render(width: number): string[];
	handleInput(data: string): void;
	invalidate(): void;
	dispose(): void;
}

interface FakeEntry {
	id: number;
	component: FakeComponent | null;
	doneCalls: number;
	disposed: boolean;
}

interface CustomOptions {
	blocked?: { kind: string; message: string };
	overlay?: boolean;
}

interface CustomCall {
	kind: "custom";
	customOpts: CustomOptions | undefined;
	entry: FakeEntry;
}

interface FakeTheme {
	fg(color: string, text: string): string;
	bg(color: string, text: string): string;
	bold(text: string): string;
}

type FakeFactory = (tui: unknown, theme: unknown, keybindings: unknown, done: (result: unknown) => void) => unknown;

interface MakeHostOptions {
	theme?: unknown;
	sessionId?: string;
	signal?: AbortSignal;
	hasUI?: boolean;
	mode?: string;
	customMode?: "normal" | "missing" | "reject" | "throw";
}

const defaultTheme: FakeTheme = {
	fg: (_color, text) => text,
	bg: (_color, text) => text,
	bold: (text) => text,
};

const emptyBroker = { permissionActive: 0, questionActive: false, queuedQuestions: 0 };

const questions: NormalizedQuestion[] = [
	{
		id: "q1",
		question: "Pick one?",
		header: "First",
		options: [
			{ label: "A", description: "alpha" },
			{ label: "B", description: "beta" },
		],
		multiSelect: false,
	},
	{
		id: "q2",
		question: "Pick many?",
		options: [{ label: "X" }, { label: "Y" }],
		multiSelect: true,
	},
];

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function waitFor<T>(fn: () => T | null | undefined, label: string, tries = 100): Promise<T> {
	for (let i = 0; i < tries; i++) {
		const value = fn();
		if (value) return value;
		await new Promise<void>((resolve) => setTimeout(resolve, 2));
	}
	throw new Error(`timed out waiting for ${label}`);
}

const activeHosts: Array<{ reset(): void }> = [];

function makeTuiHost(options: MakeHostOptions = {}) {
	const stack: FakeEntry[] = [];
	const calls: CustomCall[] = [];
	const theme = options.theme ?? defaultTheme;
	let sessionId = options.sessionId ?? "session-1";
	let requestRenderCount = 0;
	const fakeTui = {
		requestRender() {
			requestRenderCount += 1;
		},
	};
	const keybindings = { matches: () => false };

	function removeEntry(entry: FakeEntry) {
		const idx = stack.indexOf(entry);
		if (idx !== -1) stack.splice(idx, 1);
	}

	function attach(entry: FakeEntry, comp: FakeComponent) {
		entry.component = comp;
		stack.push(entry);
	}

	const custom = (factory: unknown, customOpts?: CustomOptions): Promise<unknown> => {
		if (options.customMode === "reject") return Promise.reject(new Error("boom"));
		if (options.customMode === "throw") throw new Error("boom");
		const entry: FakeEntry = { id: calls.length, component: null, doneCalls: 0, disposed: false };
		calls.push({ kind: "custom", customOpts, entry });
		return new Promise<unknown>((resolve, reject) => {
			let doneCalled = false;
			const done = (result: unknown) => {
				if (doneCalled) return;
				doneCalled = true;
				entry.doneCalls += 1;
				removeEntry(entry);
				resolve(result);
				try {
					entry.component?.dispose?.();
				} catch {
					// ignore fake host teardown errors
				}
			};
			try {
				const maybe = (factory as FakeFactory)(fakeTui, theme, keybindings, done);
				if (maybe && typeof (maybe as { then?: unknown }).then === "function") {
					Promise.resolve(maybe).then(
						(comp) => attach(entry, comp as FakeComponent),
						(err) => reject(err),
					);
				} else {
					attach(entry, maybe as FakeComponent);
				}
			} catch (err) {
				reject(err);
			}
		});
	};

	const ui: { custom?: (factory: unknown, customOpts?: CustomOptions) => Promise<unknown> } = { custom };
	if (options.customMode === "missing") delete ui.custom;

	const ctx = {
		hasUI: options.hasUI ?? true,
		mode: options.mode ?? "tui",
		signal: options.signal,
		ui,
		sessionManager: { getSessionId: () => sessionId },
	};

	const host = {
		ctx: ctx as unknown as AskHost,
		calls,
		stack,
		topComponent(): FakeComponent | null {
			const top = stack[stack.length - 1];
			return top?.component ?? null;
		},
		input(data: string) {
			const top = stack[stack.length - 1];
			if (!top?.component) throw new Error("no active dialog");
			top.component.handleInput(data);
		},
		reset() {
			// Mirrors Pi resetExtensionUI: dispose all components, clear the stack,
			// and leave host promises pending (dispose resolves the dialog itself).
			const entries = stack.splice(0, stack.length);
			for (const entry of entries) {
				entry.disposed = true;
				try {
					entry.component?.dispose?.();
				} catch {
					// ignore fake host teardown errors
				}
			}
		},
		setSessionId(id: string) {
			sessionId = id;
		},
		setSignal(signal: AbortSignal | undefined) {
			ctx.signal = signal;
		},
		renderRequests: () => requestRenderCount,
	};
	activeHosts.push(host);
	return host;
}

beforeEach(() => {
	resetBrokerForTests();
});

afterEach(() => {
	for (const host of activeHosts.splice(0)) {
		try {
			host.reset();
		} catch {
			// ignore cleanup failures
		}
	}
	resetBrokerForTests();
});

test("no-UI / non-TUI / missing custom return no-ui without calling custom or broker", async () => {
	for (const mode of ["rpc", "print", "json"]) {
		let customCalls = 0;
		const ctx = {
			hasUI: true,
			mode,
			ui: {
				custom: () => {
					customCalls += 1;
					return Promise.resolve(undefined);
				},
			},
			sessionManager: { getSessionId: () => `${mode}-session` },
		} as unknown as AskHost;
		assert.deepEqual(await askQuestions(ctx, questions), { kind: "no-ui", reason: "no-ui" });
		assert.equal(customCalls, 0);
	}
	const noUi = makeTuiHost({ hasUI: false });
	assert.deepEqual(await askQuestions(noUi.ctx, questions), { kind: "no-ui", reason: "no-ui" });
	assert.equal(noUi.calls.length, 0);

	const missing = makeTuiHost({ customMode: "missing" });
	assert.deepEqual(await askQuestions(missing.ctx, questions), { kind: "no-ui", reason: "no-ui" });
	assert.equal(missing.calls.length, 0);
	assert.deepEqual(getBrokerSnapshot(), emptyBroker);
});

test("TUI: blocked metadata, Tab note submit, and Enter flow across questions", async () => {
	const host = makeTuiHost();
	const promise = askQuestions(host.ctx, questions);
	assert.ok(host.topComponent());
	assert.equal(host.calls.length, 1);
	assert.deepEqual(host.calls[0].customOpts, {
		blocked: { kind: "question", message: "ask_user_question (2 questions)" },
	});
	assert.equal((host.calls[0].customOpts as { overlay?: unknown } | undefined)?.overlay, undefined);

	// Q1: Tab on A enters note editor; Enter submits the note and moves to Q2.
	host.input("\t");
	host.input("note");
	host.input("\r");
	// Q2: multi-select Enter with nothing selected skips and completes.
	host.input("\r");
	assert.deepEqual(await promise, {
		kind: "answers",
		answers: [
			{ id: "q1", selected: ["A"], note: "note" },
			{ id: "q2", selected: [] },
		],
	});
	assert.deepEqual(getBrokerSnapshot(), emptyBroker);
});

test("TUI: Space toggles multi-select, arrows move focus, left/right switch questions, Enter submits", async () => {
	const host = makeTuiHost();
	const promise = askQuestions(host.ctx, questions);
	assert.ok(host.topComponent());

	// Q1 single-select: Space is ignored; right switches to Q2.
	host.input(" ");
	host.input("\u001b[C");
	// Q2 multi-select: toggle X and Y, navigate down/up, then left back to Q1.
	host.input(" ");
	host.input("\u001b[B");
	host.input(" ");
	host.input("\u001b[B");
	host.input("\u001b[A");
	host.input("\u001b[D");
	// Submit Q1 (focus on A) then submit Q2 with both selections preserved.
	host.input("\r");
	host.input("\r");
	assert.deepEqual(await promise, {
		kind: "answers",
		answers: [
			{ id: "q1", selected: ["A"] },
			{ id: "q2", selected: ["X", "Y"] },
		],
	});
});

test("TUI: Tab note editor supports backspace and Escape returns to choose with saved note", async () => {
	const host = makeTuiHost();
	const promise = askQuestions(host.ctx, [questions[0]]);
	assert.ok(host.topComponent());

	host.input("\t");
	host.input("draft");
	host.input("\u007f");
	host.input("\x1b");
	assert.ok(host.topComponent(), "Escape in note returns to choose, not cancels");
	host.input("\r");
	assert.deepEqual(await promise, {
		kind: "answers",
		answers: [{ id: "q1", selected: ["A"], note: "draf" }],
	});
});

test("TUI: Escape layers (note -> choose, Q2 -> Q1, Q1 cancels) and keeps partial answers", async () => {
	const host = makeTuiHost();
	const promise = askQuestions(host.ctx, questions);
	assert.ok(host.topComponent());

	host.input("\t");
	host.input("keep");
	host.input("\x1b");
	host.input("\r"); // submit Q1 -> Q2
	assert.ok(host.topComponent());
	host.input("\x1b"); // Q2 -> Q1 (does not cancel)
	assert.ok(host.topComponent());
	host.input("\x1b"); // Q1 -> cancel with partial answers
	assert.deepEqual(await promise, {
		kind: "cancelled",
		reason: "cancel",
		answers: [{ id: "q1", selected: ["A"], note: "keep" }],
	});
	assert.deepEqual(getBrokerSnapshot(), emptyBroker);
});

test("TUI: Other input submits custom answer; empty Other submits blank; Escape returns with draft", async () => {
	{
		const host = makeTuiHost();
		const promise = askQuestions(host.ctx, [questions[0]]);
		assert.ok(host.topComponent());
		host.input("\u001b[B");
		host.input("\u001b[B"); // focus Other row
		host.input("\r"); // open inline Other editor
		host.input("custom");
		host.input("\r");
		assert.deepEqual(await promise, {
			kind: "answers",
			answers: [{ id: "q1", selected: [], custom: "custom" }],
		});
	}
	{
		const host = makeTuiHost();
		const promise = askQuestions(host.ctx, [questions[0]]);
		assert.ok(host.topComponent());
		host.input("\u001b[B");
		host.input("\u001b[B");
		host.input("\r");
		host.input("\r"); // empty Other submits as skipped
		assert.deepEqual(await promise, {
			kind: "answers",
			answers: [{ id: "q1", selected: [] }],
		});
	}
	{
		const host = makeTuiHost();
		const promise = askQuestions(host.ctx, [questions[0]]);
		assert.ok(host.topComponent());
		host.input("\u001b[B");
		host.input("\u001b[B");
		host.input("\r");
		host.input("x");
		host.input("\x1b"); // back to choose, preserving draft
		await tick();
		assert.ok(host.topComponent(), "Escape in Other returns to choose without cancelling");
		host.input("\r"); // reopen Other with draft "x"
		host.input("\r"); // submit
		assert.deepEqual(await promise, {
			kind: "answers",
			answers: [{ id: "q1", selected: [], custom: "x" }],
		});
	}
});

test("TUI: Escape on first question and Ctrl+C in choose/note cancel; partial answers preserved", async () => {
	{
		const host = makeTuiHost();
		const promise = askQuestions(host.ctx, questions);
		assert.ok(host.topComponent());
		host.input("\x1b");
		assert.deepEqual(await promise, { kind: "cancelled", reason: "cancel", answers: [] });
	}
	{
		const host = makeTuiHost();
		const promise = askQuestions(host.ctx, questions);
		assert.ok(host.topComponent());
		host.input("\t");
		host.input("draft");
		host.input("\x03");
		assert.deepEqual(await promise, { kind: "cancelled", reason: "cancel", answers: [] });
	}
	{
		const host = makeTuiHost();
		const promise = askQuestions(host.ctx, questions);
		assert.ok(host.topComponent());
		host.input("\r"); // submit Q1
		host.input("\x03"); // cancel on Q2
		assert.deepEqual(await promise, {
			kind: "cancelled",
			reason: "cancel",
			answers: [{ id: "q1", selected: ["A"] }],
		});
		assert.deepEqual(getBrokerSnapshot(), emptyBroker);
	}
});

test("TUI: component dispose resolves with dispose outcome and partial answers without host done", async () => {
	const host = makeTuiHost();
	const promise = askQuestions(host.ctx, questions);
	assert.ok(host.topComponent());
	host.input("\r"); // submit Q1 -> Q2
	host.reset(); // dispose without calling host done
	assert.deepEqual(await promise, {
		kind: "cancelled",
		reason: "dispose",
		answers: [{ id: "q1", selected: ["A"] }],
	});
	assert.equal(host.calls[0].entry.doneCalls, 0);
	assert.deepEqual(getBrokerSnapshot(), emptyBroker);
});

test("session id changes during dialog/completion and while queued map to session cancellation", async () => {
	{
		const host = makeTuiHost();
		const promise = askQuestions(host.ctx, questions);
		assert.ok(host.topComponent());
		host.input("\r"); // submit Q1
		host.setSessionId("session-other");
		host.input("\r"); // submit Q2 would complete
		assert.deepEqual(await promise, {
			kind: "cancelled",
			reason: "session",
			answers: [
				{ id: "q1", selected: ["A"] },
				{ id: "q2", selected: [] },
			],
		});
		assert.deepEqual(getBrokerSnapshot(), emptyBroker);
	}
	{
		const permission = acquirePermission();
		const host = makeTuiHost();
		const promise = askQuestions(host.ctx, [questions[0]]);
		await tick();
		assert.equal(host.calls.length, 0);
		host.setSessionId("session-other");
		permission.release();
		assert.deepEqual(await promise, { kind: "cancelled", reason: "session", answers: [] });
		assert.equal(host.calls.length, 0);
		assert.deepEqual(getBrokerSnapshot(), emptyBroker);
	}
});

test("host custom rejection or synchronous throw maps to error outcome and releases broker", async () => {
	for (const customMode of ["reject", "throw"] as const) {
		const host = makeTuiHost({ customMode });
		assert.deepEqual(await askQuestions(host.ctx, [questions[0]]), {
			kind: "cancelled",
			reason: "error",
			answers: [],
		});
		assert.deepEqual(getBrokerSnapshot(), emptyBroker);
	}
});

test("cancelActiveAsks cancels the open dialog with session reason and partial answers", async () => {
	const host = makeTuiHost();
	const promise = askQuestions(host.ctx, questions);
	assert.ok(host.topComponent());
	host.input("\r"); // submit Q1 -> Q2
	cancelActiveAsks("session");
	assert.deepEqual(await promise, {
		kind: "cancelled",
		reason: "session",
		answers: [{ id: "q1", selected: ["A"] }],
	});
	assert.equal(host.calls[0].entry.doneCalls, 1);
	assert.deepEqual(getBrokerSnapshot(), emptyBroker);
	// Unregistered after completion; repeated calls are harmless.
	cancelActiveAsks();
});

test("signal already aborted, aborted during dialog, and timeouts during dialog/queue", async () => {
	{
		const controller = new AbortController();
		controller.abort();
		const host = makeTuiHost({ signal: controller.signal });
		assert.deepEqual(await askQuestions(host.ctx, questions, { signal: controller.signal }), {
			kind: "cancelled",
			reason: "abort",
			answers: [],
		});
		assert.equal(host.calls.length, 0);
	}
	{
		const controller = new AbortController();
		controller.abort();
		const host = makeTuiHost({ signal: controller.signal });
		assert.deepEqual(await askQuestions(host.ctx, questions), {
			kind: "cancelled",
			reason: "abort",
			answers: [],
		});
		assert.equal(host.calls.length, 0);
	}
	{
		const controller = new AbortController();
		const host = makeTuiHost();
		const promise = askQuestions(host.ctx, questions, { signal: controller.signal });
		assert.ok(host.topComponent());
		host.input("\r"); // submit Q1 (partial)
		controller.abort();
		assert.deepEqual(await promise, {
			kind: "cancelled",
			reason: "abort",
			answers: [{ id: "q1", selected: ["A"] }],
		});
		assert.equal(getBrokerSnapshot().questionActive, false);
	}
	{
		const host = makeTuiHost();
		const promise = askQuestions(host.ctx, [questions[0]], { timeoutMs: 25 });
		assert.ok(host.topComponent());
		assert.deepEqual(await promise, { kind: "cancelled", reason: "timeout", answers: [] });
		assert.deepEqual(getBrokerSnapshot(), emptyBroker);
	}
	{
		const permission = acquirePermission();
		const host = makeTuiHost();
		const promise = askQuestions(host.ctx, [questions[0]], { timeoutMs: 20 });
		assert.deepEqual(await promise, { kind: "cancelled", reason: "timeout", answers: [] });
		assert.equal(host.calls.length, 0);
		permission.release();
		assert.deepEqual(getBrokerSnapshot(), emptyBroker);
	}
});

test("broker: permission priority blocks question open; queued abort returns without UI", async () => {
	{
		const permission1 = acquirePermission();
		const host = makeTuiHost();
		const promise = askQuestions(host.ctx, [questions[0]]);
		await tick();
		assert.equal(host.calls.length, 0);
		assert.equal(getBrokerSnapshot().queuedQuestions, 1);
		// A later permission still takes priority.
		const permission2 = acquirePermission();
		permission1.release();
		await tick();
		assert.equal(host.calls.length, 0);
		assert.equal(getBrokerSnapshot().queuedQuestions, 1);
		permission2.release();
		assert.ok(await waitFor(() => host.topComponent(), "dialog open after permission release"));
		assert.equal(host.calls.length, 1);
		assert.equal(getBrokerSnapshot().questionActive, true);
		host.input("\x1b");
		assert.deepEqual(await promise, { kind: "cancelled", reason: "cancel", answers: [] });
		assert.deepEqual(getBrokerSnapshot(), emptyBroker);
	}
	{
		const permission = acquirePermission();
		const controller = new AbortController();
		const host = makeTuiHost();
		const promise = askQuestions(host.ctx, [questions[0]], { signal: controller.signal });
		await tick();
		assert.equal(getBrokerSnapshot().queuedQuestions, 1);
		controller.abort();
		assert.deepEqual(await promise, { kind: "cancelled", reason: "abort", answers: [] });
		assert.equal(host.calls.length, 0);
		permission.release();
		assert.deepEqual(getBrokerSnapshot(), emptyBroker);
	}
});

test("broker: question opens synchronously on fast path and two concurrent questions are FIFO", async () => {
	const host1 = makeTuiHost();
	const host2 = makeTuiHost();
	const p1 = askQuestions(host1.ctx, [questions[0]]);
	// custom() must be called synchronously on the free fast path.
	assert.equal(host1.calls.length, 1);
	assert.equal(getBrokerSnapshot().questionActive, true);

	const p2 = askQuestions(host2.ctx, [questions[1]]);
	await tick();
	assert.equal(host2.calls.length, 0);
	assert.equal(getBrokerSnapshot().queuedQuestions, 1);

	host1.input("\r");
	assert.deepEqual(await p1, { kind: "answers", answers: [{ id: "q1", selected: ["A"] }] });

	assert.ok(await waitFor(() => host2.topComponent(), "second dialog open after first settle"));
	assert.equal(host2.calls.length, 1);
	assert.equal(getBrokerSnapshot().questionActive, true);
	host2.input("\r");
	assert.deepEqual(await p2, { kind: "answers", answers: [{ id: "q2", selected: [] }] });
	assert.deepEqual(getBrokerSnapshot(), emptyBroker);
});

test("render: title/header, hints, note suffix, Other inline cursor, escaped controls and width fit", async () => {
	const host = makeTuiHost();
	const evilQuestions: NormalizedQuestion[] = [
		{
			id: "q1",
			header: "权限审批：宽字符宽度测试\u001b[31m",
			question: "Question line 1\nQuestion line 2 with \u001b[31mcontrol\u001b[0m",
			options: [
				{ label: "中文选项很长的标签测试", description: "中文描述也很长很长" },
				{ label: "B", description: "desc \u0000 nul" },
			],
			multiSelect: true,
		},
	];
	const promise = askQuestions(host.ctx, evilQuestions);
	const comp = host.topComponent();
	assert.ok(comp);
	assert.deepEqual(host.calls[0].customOpts, {
		blocked: { kind: "question", message: "ask_user_question (1 question)" },
	});

	const rendered = comp.render(80).join("\n");
	assert.match(rendered, /第 1\/1 题 · 权限审批：宽字符宽度测试/);
	assert.match(rendered, /Question line 1/);
	assert.match(rendered, /Space 勾选/);
	assert.ok(rendered.includes("\\x1b[31m"), "model control chars must be escaped as text");
	assert.ok(rendered.includes("desc \\x00 nul"), "NUL must be escaped as text");
	assert.equal(rendered.includes("\u001b[31m"), false);
	for (const width of [20, 40, 80]) {
		for (const line of comp.render(width)) {
			assert.ok(visibleWidth(line) <= width, `width ${width}: ${JSON.stringify(line)}`);
		}
	}

	host.input("\t");
	const noteEditor = comp.render(80).join("\n");
	assert.match(noteEditor, /为「中文选项很长的标签测试」补充说明：/);
	assert.match(noteEditor, /Enter 提交 · Esc 返回 · Ctrl\+C 取消/);
	host.input("some note");
	host.input("\x1b");
	assert.match(comp.render(80).join("\n"), /\(补充: some note\)/);

	host.input("\u001b[B");
	host.input("\u001b[B");
	assert.match(comp.render(80).join("\n"), /其他：/);
	host.input("\r");
	assert.match(comp.render(80).join("\n"), /其他：█/);
	assert.match(comp.render(80).join("\n"), /Enter 提交（空=跳过） · Esc 返回 · Ctrl\+C 取消/);
	host.input("x".repeat(10));
	assert.match(comp.render(80).join("\n"), /其他：xxxxxxxxxx█/);
	for (const line of comp.render(20)) {
		assert.ok(visibleWidth(line) <= 20, `width 20: ${JSON.stringify(line)}`);
	}
	assert.ok(host.renderRequests() > 0);

	host.input("\x03");
	assert.deepEqual(await promise, { kind: "cancelled", reason: "cancel", answers: [] });
});
