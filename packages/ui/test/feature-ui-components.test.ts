import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { BackgroundJob, BackgroundManager } from "@physgo/background";
import type { TodoItem } from "@physgo/contracts";
import {
	createRunningWidgetComponent,
	formatRunningWidgetLine,
	RUNNING_SPINNER_FRAMES,
	RUNNING_SPINNER_INTERVAL_MS,
	RUNNING_WIDGET_KEY,
} from "../src/background-widget.ts";
import {
	acquirePermission,
	acquireQuestion,
	getBrokerSnapshot,
	type ModalLease,
	resetBrokerForTests,
} from "../src/modal-broker.ts";
import { askChoice } from "../src/permission-choice-dialog.ts";
import {
	type ChoiceEvent,
	type ChoiceOption,
	type ChoiceRequest,
	type ChoiceState,
	createChoiceState,
	initialChoiceState,
	reduceChoice,
} from "../src/permission-choice-model.ts";
import { TodoListComponent } from "../src/todo-component.ts";

type AskChoiceContext = Parameters<typeof askChoice>[0];

interface RecordingTheme {
	calls: Array<{ color: string; text: string }>;
	fg(color: string, text: string): string;
	bg(color: string, text: string): string;
	bold(text: string): string;
	appearance: string;
}

function makeTheme(): RecordingTheme {
	const calls: Array<{ color: string; text: string }> = [];
	return {
		calls,
		fg(color, text) {
			calls.push({ color, text });
			return text;
		},
		bg(_color, text) {
			return text;
		},
		bold(text) {
			return text;
		},
		appearance: "dark",
	};
}

function asTheme(theme: RecordingTheme): Theme {
	return theme as unknown as Theme;
}

function stripAnsi(text: string): string {
	return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
}

// ------------------------------------------------------------------- todo

test("TodoListComponent: empty list renders guidance and close hint", () => {
	const theme = makeTheme();
	const comp = new TodoListComponent([], asTheme(theme), () => {});
	const lines = comp.render(80);
	const rendered = lines.join("\n");
	assert.equal(lines[0], "");
	assert.match(rendered, /Todos/);
	assert.match(rendered, /No todos yet\. Ask the agent to use todo_write\./);
	assert.match(rendered, /Press Escape to close/);
	assert.equal(rendered.includes("completed ·"), false);
	assert.ok(theme.calls.some((call) => call.color === "dim" && call.text.startsWith("No todos yet.")));
});

test("TodoListComponent: multiple statuses, counts and marker colors", () => {
	const todos: TodoItem[] = [
		{ content: "pending item", status: "pending" },
		{ content: "active item", status: "in_progress" },
		{ content: "done item", status: "completed" },
		{ content: "other pending", status: "pending" },
	];
	const theme = makeTheme();
	const comp = new TodoListComponent(todos, asTheme(theme), () => {});
	const lines = comp.render(80);
	const rendered = lines.join("\n");
	assert.match(rendered, /1\/4 completed · 1 in progress/);
	assert.match(rendered, /○ pending item/);
	assert.match(rendered, /◐ active item/);
	assert.match(rendered, /✓ done item/);
	assert.match(rendered, /○ other pending/);
	assert.match(rendered, /Press Escape to close/);
	assert.ok(theme.calls.some((call) => call.color === "success" && call.text === "✓"));
	assert.ok(theme.calls.some((call) => call.color === "accent" && call.text === "◐"));
	assert.ok(theme.calls.some((call) => call.color === "dim" && call.text === "○"));
	assert.ok(theme.calls.some((call) => call.color === "muted" && call.text === "pending item"));
	assert.ok(theme.calls.some((call) => call.color === "text" && call.text === "active item"));
	assert.ok(theme.calls.some((call) => call.color === "dim" && call.text === "done item"));
	assert.ok(theme.calls.some((call) => call.color === "muted" && call.text.includes("1/4 completed")));
	assert.ok(theme.calls.some((call) => call.color === "accent" && call.text === " Todos "));
});

test("TodoListComponent: render truncates to width and caches by width until invalidated", () => {
	const todos: TodoItem[] = [{ content: "x".repeat(80), status: "pending" }];
	const theme = makeTheme();
	const comp = new TodoListComponent(todos, asTheme(theme), () => {});
	const first = comp.render(24);
	for (const line of first) assert.ok(visibleWidth(line) <= 24, line);
	assert.ok(first.join("\n").includes("..."));

	const cached = comp.render(24);
	assert.strictEqual(cached, first);
	const callsAfterFirst = theme.calls.length;
	assert.strictEqual(comp.render(24), first);
	assert.equal(theme.calls.length, callsAfterFirst, "cached render must not repaint");

	const wider = comp.render(40);
	assert.notStrictEqual(wider, first);
	for (const line of wider) assert.ok(visibleWidth(line) <= 40, line);

	comp.invalidate();
	const refreshed = comp.render(24);
	assert.notStrictEqual(refreshed, first);
	assert.deepEqual(refreshed, first);
});

test("TodoListComponent: Escape and Ctrl+C close; other keys do not", () => {
	let closes = 0;
	const comp = new TodoListComponent([], asTheme(makeTheme()), () => {
		closes += 1;
	});
	for (const key of ["a", "\r", "\t", "\x1b[A", " "]) comp.handleInput(key);
	assert.equal(closes, 0);
	comp.handleInput("\x1b");
	assert.equal(closes, 1);
	comp.handleInput("\x03");
	assert.equal(closes, 2);
});

// ------------------------------------------------------------- background

function job(overrides: Partial<BackgroundJob> = {}): BackgroundJob {
	return {
		id: "job1",
		name: "demo",
		command: "x",
		status: "running",
		startedAt: 0,
		output: "",
		lastOutputAt: 0,
		reminders: 0,
		...overrides,
	};
}

test("background widget formatter: empty, labels, +N more, frame wrap and negative frames", () => {
	assert.equal(RUNNING_WIDGET_KEY, "background-running");
	assert.equal(RUNNING_SPINNER_INTERVAL_MS, 80);
	assert.equal(RUNNING_SPINNER_FRAMES.length, 10);
	assert.equal(formatRunningWidgetLine([], 0), "");
	assert.equal(formatRunningWidgetLine([job()], 0), "⠋ running job1 (demo)");
	assert.equal(formatRunningWidgetLine([job()], 1), "⠙ running job1 (demo)");

	const three = [
		job({ id: "job2", name: undefined }),
		job({ id: "job3", name: undefined }),
		job({ id: "job4", name: undefined }),
	];
	assert.equal(formatRunningWidgetLine(three, 0), "⠋ running job2, job3, job4");

	const many = [
		job(),
		job({ id: "job2", name: undefined }),
		job({ id: "job3", name: undefined }),
		job({ id: "job4", name: undefined }),
		job({ id: "job5", name: undefined }),
	];
	assert.equal(formatRunningWidgetLine(many, 0), "⠋ running job1 (demo), job2, job3 +2 more");
	assert.equal(formatRunningWidgetLine(many, 10), formatRunningWidgetLine(many, 0));
	assert.equal(formatRunningWidgetLine([job()], -1), "⠏ running job1 (demo)");
	assert.equal(formatRunningWidgetLine([job()], RUNNING_SPINNER_FRAMES.length + 1), "⠙ running job1 (demo)");
});

test("createRunningWidgetComponent: empty returns [], running is dim and width-truncated, invalidate is safe", () => {
	let jobs: BackgroundJob[] = [];
	let frame = 0;
	const manager = { runningJobs: () => jobs } as unknown as BackgroundManager;
	const theme = makeTheme();
	const widget = createRunningWidgetComponent(manager, asTheme(theme), () => frame);

	assert.deepEqual(widget.render(80), []);
	assert.equal(theme.calls.length, 0);
	assert.doesNotThrow(() => widget.invalidate());

	jobs = [job(), job({ id: "job2", name: undefined })];
	assert.deepEqual(widget.render(80), ["⠋ running job1 (demo), job2"]);
	assert.deepEqual(theme.calls.at(-1), { color: "dim", text: "⠋ running job1 (demo), job2" });

	frame = 1;
	assert.deepEqual(widget.render(80), ["⠙ running job1 (demo), job2"]);

	const narrow = widget.render(12);
	assert.equal(narrow.length, 1);
	assert.ok(visibleWidth(narrow[0]) <= 12, narrow[0]);
	assert.ok(stripAnsi(narrow[0]).endsWith("..."));

	assert.doesNotThrow(() => widget.invalidate());
	assert.equal(widget.invalidate(), undefined);
	jobs = [];
	assert.deepEqual(widget.render(80), []);
});

// ----------------------------------------------------- permission model

const options: ChoiceOption[] = [
	{ id: "allow", label: "Allow", kind: "approve" },
	{ id: "deny", label: "Deny", kind: "deny" },
	{ id: "other", label: "Other", kind: "other", opensCustomInput: true },
];

const request: ChoiceRequest = {
	title: "PhysGo permission: one-time approval",
	message: "Target: /outside/file.txt",
	options,
	allowNotes: true,
	timeoutMs: 50,
	blockedKind: "permission",
};

function dispatch(state: ChoiceState, events: ChoiceEvent[]): ChoiceState {
	let current = state;
	for (const event of events) current = reduceChoice(current, event);
	return current;
}

test("choice model: initial state clones options and focus moves/wraps", () => {
	assert.strictEqual(initialChoiceState, createChoiceState);
	const state = createChoiceState(request);
	assert.deepEqual(state, {
		phase: "choose",
		focusIndex: 0,
		draft: "",
		notes: {},
		options: request.options,
		allowNotes: true,
	});
	assert.notStrictEqual(state.options, request.options);
	assert.notStrictEqual(state.options[0], request.options[0]);
	assert.equal(state.settled, undefined);

	const moved = reduceChoice(state, { type: "move", delta: 1 });
	assert.equal(moved.focusIndex, 1);
	assert.equal(state.focusIndex, 0);
	assert.equal(reduceChoice(moved, { type: "move", delta: 1 }).focusIndex, 2);
	assert.equal(reduceChoice(moved, { type: "move", delta: 2 }).focusIndex, 0);
	assert.equal(reduceChoice(state, { type: "move", delta: -1 }).focusIndex, 2);
	assert.equal(reduceChoice(state, { type: "move", delta: -5 }).focusIndex, 1);

	const empty = createChoiceState({ options: [], allowNotes: true });
	assert.strictEqual(reduceChoice(empty, { type: "move", delta: 1 }), empty);
	assert.strictEqual(reduceChoice(empty, { type: "tab" }), empty);
	assert.strictEqual(reduceChoice(empty, { type: "input", text: "x" }), empty);
	assert.deepEqual(reduceChoice(empty, { type: "enter" }).settled, { type: "cancelled", reason: "cancel" });
});

test("choice model: Enter/submit selects ordinary options; Tab opens note or Other editor", () => {
	const initial = createChoiceState(request);
	assert.deepEqual(reduceChoice(initial, { type: "enter" }).settled, { type: "option", optionId: "allow" });
	assert.deepEqual(reduceChoice(initial, { type: "submit" }).settled, { type: "option", optionId: "allow" });

	const denied = reduceChoice(reduceChoice(initial, { type: "move", delta: 1 }), { type: "submit" });
	assert.deepEqual(denied.settled, { type: "option", optionId: "deny" });

	const noted = reduceChoice(initial, { type: "tab" });
	assert.equal(noted.phase, "note");
	assert.equal(noted.noteOptionId, "allow");
	assert.equal(noted.draft, "");
	assert.equal(noted.settled, undefined);
	assert.equal(initial.phase, "choose");

	const otherTab = reduceChoice(reduceChoice(initial, { type: "move", delta: -1 }), { type: "tab" });
	assert.equal(otherTab.phase, "other");
	assert.equal(otherTab.noteOptionId, "other");
	assert.equal(otherTab.draft, "");

	const otherEnter = reduceChoice(reduceChoice(initial, { type: "move", delta: 2 }), { type: "enter" });
	assert.equal(otherEnter.phase, "other");
	assert.equal(otherEnter.settled, undefined);

	const noNotes = createChoiceState({ options: request.options, allowNotes: false });
	assert.strictEqual(reduceChoice(noNotes, { type: "tab" }), noNotes);
	assert.equal(reduceChoice(reduceChoice(noNotes, { type: "move", delta: -1 }), { type: "tab" }).phase, "other");

	assert.deepEqual(reduceChoice(initial, { type: "escape" }).settled, { type: "cancelled", reason: "cancel" });
	assert.strictEqual(reduceChoice(initial, { type: "backspace" }), initial);
	assert.strictEqual(reduceChoice(initial, { type: "input", text: "Allow" }), initial);
});

test("choice model: note draft survives Escape and restores on Tab; submit keeps raw note", () => {
	const initial = createChoiceState(request);
	const editing = dispatch(initial, [{ type: "tab" }, { type: "input", text: "  please keep  " }]);
	assert.equal(editing.phase, "note");
	assert.equal(editing.draft, "  please keep  ");
	assert.deepEqual(editing.notes, {});

	const escaped = reduceChoice(editing, { type: "escape" });
	assert.equal(escaped.phase, "choose");
	assert.equal(escaped.noteOptionId, undefined);
	assert.equal(escaped.draft, "");
	assert.equal(escaped.settled, undefined);
	assert.equal(escaped.notes.allow, "  please keep  ");
	assert.deepEqual(editing.notes, {});

	const restored = reduceChoice(escaped, { type: "tab" });
	assert.equal(restored.phase, "note");
	assert.equal(restored.draft, "  please keep  ");

	const emoji = reduceChoice(restored, { type: "input", text: "😀" });
	assert.equal(emoji.draft, "  please keep  😀");
	const afterBackspace = reduceChoice(emoji, { type: "backspace" });
	assert.equal(afterBackspace.draft, "  please keep  ");

	const submitted = reduceChoice(restored, { type: "submit" });
	assert.deepEqual(submitted.settled, { type: "option", optionId: "allow", note: "  please keep  " });
	assert.equal(submitted.notes.allow, "  please keep  ");

	const emptyNote = dispatch(initial, [{ type: "tab" }, { type: "enter" }]);
	assert.deepEqual(emptyNote.settled, { type: "option", optionId: "allow" });
	assert.equal(emptyNote.notes.allow, "");

	assert.strictEqual(reduceChoice(restored, { type: "tab" }), restored);
});

test("choice model: note phase handles missing option id and fallback focus", () => {
	const empty = createChoiceState({ options: [], allowNotes: true });
	const orphan: ChoiceState = { ...empty, phase: "note", draft: "orphan" };
	assert.deepEqual(reduceChoice(orphan, { type: "enter" }).settled, { type: "cancelled", reason: "cancel" });
	const back = reduceChoice(orphan, { type: "escape" });
	assert.equal(back.phase, "choose");
	assert.equal(back.settled, undefined);
	assert.deepEqual(back.notes, {});

	const fallback: ChoiceState = {
		...createChoiceState(request),
		phase: "note",
		noteOptionId: undefined,
		draft: "ok",
	};
	assert.deepEqual(reduceChoice(fallback, { type: "enter" }).settled, {
		type: "option",
		optionId: "allow",
		note: "ok",
	});
});

test("choice model: Other returns raw text; blank/escape cancel; typing opens editor without approving", () => {
	const initial = createChoiceState(request);
	const focusedOther = reduceChoice(initial, { type: "move", delta: 2 });
	const typed = dispatch(focusedOther, [
		{ type: "input", text: "A" },
		{ type: "input", text: "llow" },
	]);
	assert.equal(typed.phase, "other");
	assert.equal(typed.draft, "Allow");
	assert.equal(typed.settled, undefined);
	assert.equal(focusedOther.phase, "choose");
	assert.deepEqual(reduceChoice(typed, { type: "enter" }).settled, { type: "other", text: "Allow" });

	const raw = dispatch(focusedOther, [{ type: "enter" }, { type: "input", text: "  yes  " }]);
	assert.deepEqual(reduceChoice(raw, { type: "submit" }).settled, { type: "other", text: "  yes  " });

	const blank = dispatch(focusedOther, [{ type: "enter" }, { type: "input", text: "   " }]);
	assert.deepEqual(reduceChoice(blank, { type: "enter" }).settled, { type: "cancelled", reason: "cancel" });
	const empty = dispatch(focusedOther, [{ type: "enter" }]);
	assert.deepEqual(reduceChoice(empty, { type: "enter" }).settled, { type: "cancelled", reason: "cancel" });

	const escaped = dispatch(focusedOther, [{ type: "enter" }, { type: "input", text: "x" }]);
	assert.deepEqual(reduceChoice(escaped, { type: "escape" }).settled, { type: "cancelled", reason: "cancel" });

	const editing = dispatch(focusedOther, [{ type: "enter" }]);
	const ed = dispatch(editing, [{ type: "input", text: "abc" }, { type: "backspace" }]);
	assert.equal(ed.draft, "ab");
	assert.equal(ed.settled, undefined);
	assert.strictEqual(reduceChoice(ed, { type: "tab" }), ed);

	const withNote: ChoiceState = { ...createChoiceState(request), notes: { other: "saved" } };
	const restored = reduceChoice(reduceChoice(withNote, { type: "move", delta: -1 }), { type: "enter" });
	assert.equal(restored.phase, "other");
	assert.equal(restored.draft, "saved");
});

test("choice model: timeout/abort cancel every phase; settled and unknown-event states are immutable", () => {
	const initial = createChoiceState(request);
	const note = reduceChoice(initial, { type: "tab" });
	const other = reduceChoice(reduceChoice(initial, { type: "move", delta: 2 }), { type: "enter" });
	for (const state of [initial, note, other]) {
		assert.deepEqual(reduceChoice(state, { type: "timeout" }).settled, { type: "cancelled", reason: "timeout" });
		assert.deepEqual(reduceChoice(state, { type: "abort" }).settled, { type: "cancelled", reason: "abort" });
		assert.strictEqual(reduceChoice(state, { type: "bogus" } as unknown as ChoiceEvent), state);
	}

	const settled = dispatch(initial, [{ type: "tab" }, { type: "input", text: "n" }, { type: "enter" }]);
	assert.ok(settled.settled);
	assert.strictEqual(reduceChoice(settled, { type: "enter" }), settled);
	assert.strictEqual(reduceChoice(settled, { type: "timeout" }), settled);
	assert.strictEqual(reduceChoice(settled, { type: "abort" }), settled);
	assert.strictEqual(reduceChoice(settled, { type: "move", delta: 1 }), settled);
});

// ---------------------------------------------------- permission dialog

interface RpcDialogOpts {
	signal?: AbortSignal;
	timeout?: number;
	blockedKind?: string;
}

type RpcAnswer = string | undefined | (() => string | undefined | Promise<string | undefined>);

interface RpcCall {
	kind: "select" | "input";
	title: string;
	options?: string[];
	placeholder?: string;
	dialogOpts?: RpcDialogOpts;
}

function makeRpcUi(input: {
	selects?: RpcAnswer[];
	inputs?: RpcAnswer[];
	mode?: string;
	hasUI?: boolean;
	signal?: AbortSignal;
	withInput?: boolean;
}) {
	const selects = [...(input.selects ?? [])];
	const inputs = [...(input.inputs ?? [])];
	const calls: RpcCall[] = [];
	const ui: {
		select: (title: string, labels: string[], opts?: RpcDialogOpts) => Promise<string | undefined>;
		input?: (title: string, placeholder?: string, opts?: RpcDialogOpts) => Promise<string | undefined>;
	} = {
		select(title, labels, opts) {
			calls.push({ kind: "select", title, options: labels, dialogOpts: opts });
			const next = selects.shift();
			if (typeof next === "function") return Promise.resolve(next());
			return Promise.resolve(next);
		},
	};
	if (input.withInput !== false) {
		ui.input = (title, placeholder, opts) => {
			calls.push({ kind: "input", title, placeholder, dialogOpts: opts });
			const next = inputs.shift();
			if (typeof next === "function") return Promise.resolve(next());
			return Promise.resolve(next);
		};
	}
	const ctx = {
		hasUI: input.hasUI !== false,
		mode: input.mode ?? "rpc",
		signal: input.signal,
		ui,
	} as unknown as AskChoiceContext;
	return { ctx, calls };
}

test("askChoice no-UI and RPC fallback: select/note/Other and fail-closed cancellation", async () => {
	assert.deepEqual(await askChoice(undefined, request), { type: "cancelled", reason: "no-ui" });
	assert.deepEqual(await askChoice({ hasUI: false, ui: {} }, request), { type: "cancelled", reason: "no-ui" });
	assert.deepEqual(await askChoice({ hasUI: true, ui: {} }, request), { type: "cancelled", reason: "no-ui" });
	assert.deepEqual(await askChoice({ hasUI: true, mode: "rpc", ui: {} }, request), {
		type: "cancelled",
		reason: "no-ui",
	});

	const allow = makeRpcUi({ selects: ["Allow"], inputs: ["my note"] });
	assert.deepEqual(await askChoice(allow.ctx, request), { type: "option", optionId: "allow", note: "my note" });
	assert.equal(allow.calls.length, 2);
	assert.equal(allow.calls[0].kind, "select");
	assert.equal(allow.calls[0].title, `${request.title}\n${request.message}`);
	assert.deepEqual(allow.calls[0].options, ["Allow", "Deny", "Other"]);
	assert.equal(allow.calls[0].dialogOpts?.blockedKind, "permission");
	assert.ok(allow.calls[0].dialogOpts?.signal instanceof AbortSignal);
	assert.equal(allow.calls[1].kind, "input");
	assert.match(allow.calls[1].title, /为「Allow」补充说明/);
	assert.equal(allow.calls[1].dialogOpts?.blockedKind, "permission");

	const allowNoNote = makeRpcUi({ selects: ["Allow"], inputs: [""] });
	assert.deepEqual(await askChoice(allowNoNote.ctx, request), { type: "option", optionId: "allow" });

	const other = makeRpcUi({ selects: ["Other"], inputs: ["  raw \n answer  "] });
	assert.deepEqual(await askChoice(other.ctx, request), { type: "other", text: "  raw \n answer  " });
	assert.match(other.calls[1].title, /请回复模型/);

	const blankOther = makeRpcUi({ selects: ["Other"], inputs: ["   "] });
	assert.deepEqual(await askChoice(blankOther.ctx, request), { type: "cancelled", reason: "cancel" });

	const otherNoInput = makeRpcUi({ selects: ["Other"], withInput: false });
	assert.deepEqual(await askChoice(otherNoInput.ctx, request), { type: "cancelled", reason: "cancel" });

	const cancelNote = makeRpcUi({ selects: ["Allow"], inputs: [undefined] });
	assert.deepEqual(await askChoice(cancelNote.ctx, request), { type: "cancelled", reason: "cancel" });

	const cancelSelect = makeRpcUi({ selects: [undefined] });
	assert.deepEqual(await askChoice(cancelSelect.ctx, request), { type: "cancelled", reason: "cancel" });

	const unknownSelect = makeRpcUi({ selects: ["Nope"] });
	assert.deepEqual(await askChoice(unknownSelect.ctx, request), { type: "cancelled", reason: "cancel" });

	const noNotes = makeRpcUi({ selects: ["Allow"], inputs: ["ignored"] });
	assert.deepEqual(await askChoice(noNotes.ctx, { ...request, allowNotes: false }), {
		type: "option",
		optionId: "allow",
	});
	assert.equal(noNotes.calls.length, 1);

	const question = makeRpcUi({ selects: ["Allow"] });
	assert.deepEqual(await askChoice(question.ctx, { ...request, allowNotes: false, blockedKind: "question" }), {
		type: "option",
		optionId: "allow",
	});
	assert.equal(question.calls[0].dialogOpts?.blockedKind, "question");

	const noMessage = makeRpcUi({ selects: ["Allow"] });
	await askChoice(noMessage.ctx, { ...request, message: "", allowNotes: false });
	assert.equal(noMessage.calls[0].title, request.title);
});

test("askChoice RPC fallback: errors, timeouts, aborts and single deadline fail closed", async () => {
	const throwing = makeRpcUi({
		selects: [
			() => {
				throw new Error("boom");
			},
		],
	});
	assert.deepEqual(await askChoice(throwing.ctx, request), { type: "cancelled", reason: "error" });

	const rejecting = makeRpcUi({ selects: [() => Promise.reject(new Error("boom"))] });
	assert.deepEqual(await askChoice(rejecting.ctx, request), { type: "cancelled", reason: "error" });

	const hanging = makeRpcUi({ selects: [() => new Promise<string | undefined>(() => {})] });
	const started = Date.now();
	assert.deepEqual(await askChoice(hanging.ctx, { ...request, timeoutMs: 25, allowNotes: false }), {
		type: "cancelled",
		reason: "timeout",
	});
	assert.ok(Date.now() - started < 500);

	const slowNote = makeRpcUi({
		selects: ["Allow"],
		inputs: [() => new Promise<string | undefined>(() => {})],
	});
	const startNote = Date.now();
	assert.deepEqual(await askChoice(slowNote.ctx, { ...request, timeoutMs: 30 }), {
		type: "cancelled",
		reason: "timeout",
	});
	assert.ok(Date.now() - startNote < 500, "fallback timeout must be a single deadline");

	const controller = new AbortController();
	const aborting = makeRpcUi({
		selects: [() => new Promise<string | undefined>(() => {})],
		signal: controller.signal,
	});
	setTimeout(() => controller.abort(), 10);
	assert.deepEqual(await askChoice(aborting.ctx, { ...request, timeoutMs: 500 }), {
		type: "cancelled",
		reason: "abort",
	});

	const preAborted = new AbortController();
	preAborted.abort();
	const preAbortedUi = makeRpcUi({ selects: ["Allow"], signal: preAborted.signal });
	assert.deepEqual(await askChoice(preAbortedUi.ctx, { ...request, timeoutMs: 500, allowNotes: false }), {
		type: "cancelled",
		reason: "abort",
	});
});

interface FakeComponent {
	render(width: number): string[];
	handleInput(data: string): void;
	invalidate(): void;
	dispose?(): void;
}

interface CustomCall {
	kind: "custom";
	customOpts?: { blocked?: { kind: string; message: string }; overlay?: boolean };
}

interface SimpleCall {
	kind: "select" | "input";
}

function makeTuiUi(input: { theme?: unknown; signal?: AbortSignal } = {}) {
	const calls: Array<CustomCall | SimpleCall> = [];
	let component: FakeComponent | undefined;
	let renderRequests = 0;
	let resolveHost: ((result: unknown) => void) | undefined;
	const hostResult = new Promise<unknown>((resolve) => {
		resolveHost = resolve;
	});
	const theme = input.theme ?? makeTheme();
	const ui = {
		custom<T>(
			factory: (
				tui: { requestRender(): void },
				theme: unknown,
				keybindings: unknown,
				done: (result: T) => void,
			) => FakeComponent | Promise<FakeComponent>,
			customOpts?: { blocked?: { kind: string; message: string }; overlay?: boolean },
		): Promise<T> {
			calls.push({ kind: "custom", customOpts });
			const tui = {
				requestRender() {
					renderRequests += 1;
				},
			};
			const keybindings = { matches: () => false };
			const done = (result: T) => {
				resolveHost?.(result);
			};
			const created = factory(tui, theme, keybindings, done);
			if (created instanceof Promise) {
				return created.then((comp) => {
					component = comp;
					return hostResult.then((result) => result as T);
				});
			}
			component = created;
			return hostResult.then((result) => result as T);
		},
		async select(): Promise<string | undefined> {
			calls.push({ kind: "select" });
			return undefined;
		},
		async input(): Promise<string | undefined> {
			calls.push({ kind: "input" });
			return undefined;
		},
	};
	const ctx = {
		hasUI: true,
		mode: "tui",
		signal: input.signal,
		ui,
	} as unknown as AskChoiceContext;
	return {
		ctx,
		calls,
		component: () => {
			if (!component) throw new Error("component not created");
			return component;
		},
		renderRequests: () => renderRequests,
	};
}

beforeEach(() => {
	resetBrokerForTests();
});

afterEach(() => {
	resetBrokerForTests();
});

test("askChoice TUI: note input, rendering, blocked metadata and lease cleanup", async () => {
	const tui = makeTuiUi();
	const promise = askChoice(tui.ctx, request);
	const comp = tui.component();

	assert.deepEqual(tui.calls[0], {
		kind: "custom",
		customOpts: { blocked: { kind: "permission", message: request.title } },
	});
	assert.equal(getBrokerSnapshot().permissionActive, 1);

	const plain = stripAnsi(comp.render(100).join("\n"));
	assert.match(plain, /› ○ Allow/);
	assert.match(plain, /○ Deny/);
	assert.match(plain, /○ Other/);
	assert.match(plain, /Tab Note/);
	assert.match(plain, /Target: \/outside\/file\.txt/);

	const beforeInput = tui.renderRequests();
	comp.handleInput("\t");
	const note = stripAnsi(comp.render(100).join("\n"));
	assert.match(note, /为「Allow」补充说明：/);
	assert.match(note, /Enter Submit · Esc Back/);

	comp.handleInput("h");
	comp.handleInput("i");
	assert.ok(tui.renderRequests() > beforeInput);
	comp.handleInput("\r");

	assert.deepEqual(await promise, { type: "option", optionId: "allow", note: "hi" });
	assert.deepEqual(getBrokerSnapshot(), { permissionActive: 0, questionActive: false, queuedQuestions: 0 });
});

test("askChoice TUI: Other stays inline and returns raw text, never approves", async () => {
	const tui = makeTuiUi();
	const promise = askChoice(tui.ctx, request);
	const comp = tui.component();

	comp.handleInput("\x1b[B");
	comp.handleInput("\x1b[B");
	const before = stripAnsi(comp.render(100).join("\n"));
	assert.match(before, /Other: /);

	comp.handleInput("\r");
	const editing = stripAnsi(comp.render(100).join("\n"));
	assert.match(editing, /Other: █/);
	assert.match(editing, /Enter Send · Esc Cancel · 只回复，不批准或执行/);

	for (const ch of "Allow") comp.handleInput(ch);
	const inline = stripAnsi(comp.render(100).join("\n"));
	assert.match(inline, /Other: Allow█/);
	assert.equal(inline.includes("回复模型（不会批准或执行）："), false);

	comp.handleInput("\r");
	assert.deepEqual(await promise, { type: "other", text: "Allow" });
});

test("askChoice TUI: Escape in note returns to choose with stored draft, then cancels", async () => {
	const tui = makeTuiUi();
	const promise = askChoice(tui.ctx, request);
	const comp = tui.component();

	comp.handleInput("\t");
	comp.handleInput("draft");
	comp.handleInput("\x1b");
	const back = stripAnsi(comp.render(100).join("\n"));
	assert.match(back, /Allow/);
	assert.match(back, /\(Note: draft\)/);

	comp.handleInput("\x1b");
	assert.deepEqual(await promise, { type: "cancelled", reason: "cancel" });
});

test("askChoice TUI: timeout, abort, Ctrl+C, dispose and blank Other fail closed", async () => {
	{
		const tui = makeTuiUi();
		const promise = askChoice(tui.ctx, { ...request, timeoutMs: 25 });
		tui.component();
		assert.deepEqual(await promise, { type: "cancelled", reason: "timeout" });
		assert.equal(getBrokerSnapshot().permissionActive, 0);
	}
	{
		const controller = new AbortController();
		const tui = makeTuiUi({ signal: controller.signal });
		const promise = askChoice(tui.ctx, request);
		tui.component();
		controller.abort();
		assert.deepEqual(await promise, { type: "cancelled", reason: "abort" });
	}
	for (const keys of [["\x03"], ["\t", "draft", "\x03"], ["\x1b[B", "\x1b[B", "\r", "draft", "\x03"]]) {
		const tui = makeTuiUi();
		const promise = askChoice(tui.ctx, request);
		const comp = tui.component();
		for (const key of keys) comp.handleInput(key);
		assert.deepEqual(await promise, { type: "cancelled", reason: "abort" });
	}
	{
		const tui = makeTuiUi();
		const promise = askChoice(tui.ctx, request);
		const comp = tui.component();
		comp.dispose?.();
		assert.deepEqual(await promise, { type: "cancelled", reason: "abort" });
	}
	for (const text of ["", "   "]) {
		const tui = makeTuiUi();
		const promise = askChoice(tui.ctx, request);
		const comp = tui.component();
		comp.handleInput("\x1b[B");
		comp.handleInput("\x1b[B");
		comp.handleInput("\r");
		if (text) comp.handleInput(text);
		comp.handleInput("\r");
		assert.deepEqual(await promise, { type: "cancelled", reason: "cancel" });
	}
});

test("askChoice TUI: blockedKind question passes through and numeric keys move focus", async () => {
	const tui = makeTuiUi();
	const promise = askChoice(tui.ctx, { ...request, blockedKind: "question" });
	const comp = tui.component();
	assert.deepEqual(tui.calls[0], {
		kind: "custom",
		customOpts: { blocked: { kind: "question", message: request.title } },
	});
	comp.handleInput("2");
	comp.handleInput("\r");
	assert.deepEqual(await promise, { type: "option", optionId: "deny" });
});

test("askChoice TUI: bracketed paste, first-letter movement, space/backspace editor keys", async () => {
	{
		const tui = makeTuiUi();
		const promise = askChoice(tui.ctx, request);
		const comp = tui.component();
		comp.handleInput("\t");
		comp.handleInput("\x1b[200~line1\nline2\tTAB\r\n\x1b[31mRED\x1b[0m\t\x1b[201~");
		comp.handleInput("\x1b[A");
		comp.handleInput("\t");
		comp.handleInput("!");
		comp.handleInput("\r");
		assert.deepEqual(await promise, {
			type: "option",
			optionId: "allow",
			note: "line1\nline2  TAB\n[31mRED[0m  !",
		});
	}
	{
		const tui = makeTuiUi();
		const promise = askChoice(tui.ctx, request);
		const comp = tui.component();
		comp.handleInput("d");
		comp.handleInput(" ");
		comp.handleInput("\x1b[B");
		comp.handleInput(" ");
		comp.handleInput("x");
		comp.handleInput("\u007f");
		comp.handleInput("\r");
		assert.deepEqual(await promise, { type: "cancelled", reason: "cancel" });
	}
});

test("askChoice TUI: host error maps to error and releases its permission lease", async () => {
	const host = {
		hasUI: true,
		mode: "tui",
		ui: {
			custom: () => Promise.reject(new Error("boom")),
		},
	} as unknown as AskChoiceContext;
	assert.deepEqual(await askChoice(host, request), { type: "cancelled", reason: "error" });
	assert.equal(getBrokerSnapshot().permissionActive, 0);
});

test("askChoice releases its permission lease and unblocks queued question access", async () => {
	const permission = acquirePermission();
	let granted: ModalLease | null = null;
	let resolved = false;
	const waiting = acquireQuestion().then((lease) => {
		granted = lease;
		resolved = true;
		return lease;
	});
	await Promise.resolve();
	assert.equal(resolved, false);
	assert.deepEqual(getBrokerSnapshot(), { permissionActive: 1, questionActive: false, queuedQuestions: 1 });

	const tui = makeTuiUi();
	const promise = askChoice(tui.ctx, request);
	assert.equal(getBrokerSnapshot().permissionActive, 2);
	const comp = tui.component();
	comp.handleInput("\x1b");
	assert.deepEqual(await promise, { type: "cancelled", reason: "cancel" });
	assert.equal(getBrokerSnapshot().permissionActive, 1);
	assert.equal(resolved, false);

	permission.release();
	const lease = await waiting;
	assert.ok(lease);
	assert.equal(resolved, true);
	assert.equal(granted, lease);
	assert.deepEqual(getBrokerSnapshot(), { permissionActive: 0, questionActive: true, queuedQuestions: 0 });
	lease.release();
	assert.equal(getBrokerSnapshot().questionActive, false);
});
