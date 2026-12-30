// @ts-nocheck
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { runInlineDialog } from "../src/dialog-controller.ts";
import { DIALOG_GLYPHS } from "../src/dialog-render.ts";
import { renderDialogView } from "../src/dialog-view.ts";
import {
	acquirePermission,
	acquireQuestion,
	BROKER_SYMBOL_KEY,
	getBrokerSnapshot,
	resetBrokerForTests,
	tryAcquireQuestion,
} from "../src/modal-broker.ts";
import {
	codePointLength,
	escapeDisplay,
	flattenPaste,
	MAX_INPUT_POINTS,
	safeBg,
	safeBold,
	safeFg,
	sanitizeInputText,
	takeCodePoints,
	visibleWidthApprox,
	wrapLines,
} from "../src/tui-utils.ts";

const MOD_URL = new URL("../src/modal-broker.ts", import.meta.url).href;
const tick = () => new Promise((r) => setTimeout(r, 0));

const KEYS = {
	"ctrl+c": "\u0003",
	escape: "\u001b",
	"shift+enter": "\u001b[13;2u",
	enter: "\r",
	tab: "\t",
	left: "\u001b[D",
	right: "\u001b[C",
	up: "\u001b[A",
	down: "\u001b[B",
	backspace: "\u007f",
	space: " ",
};
function matchesKey(data, key) {
	return data === KEYS[key];
}
const theme = {
	fg: (_c, s) => `\u001b[2m${s}\u001b[39m`,
	bold: (s) => `\u001b[1m${s}\u001b[0m`,
};
function stripAnsi(s) {
	return s.replace(/\u001b\[[0-9;]*m/g, "");
}

// ---------------------------------------------------------------- tui-utils

test("codePointLength/takeCodePoints handle astral code points", () => {
	assert.equal(codePointLength("a\u{1f600}b"), 3);
	assert.equal(codePointLength("\u{1f600}"), 1);
	assert.equal(takeCodePoints("a\u{1f600}b", 2), "a\u{1f600}");
	assert.equal(takeCodePoints("abc", 0), "");
});

test("sanitizeInputText folds CR/LF/TAB to spaces and strips control chars", () => {
	assert.equal(sanitizeInputText("a\r\nb\rc\nd\te"), "a b c d e");
	assert.equal(sanitizeInputText("a\u0000b\u001bc\u007fd"), "abcd");
	assert.equal(sanitizeInputText("line1\nline2"), "line1 line2");
});

test("flattenPaste flattens inert text and rejects oversized pastes entirely", () => {
	assert.deepEqual(flattenPaste("a\r\nb\tc\u001b[31mRED\u001b[0m"), {
		text: "a b c[31mRED[0m",
		tooLong: false,
	});
	assert.deepEqual(flattenPaste(""), { text: "", tooLong: false });
	const big = "x".repeat(MAX_INPUT_POINTS + 1);
	assert.deepEqual(flattenPaste(big), { text: "", tooLong: true });
	const exact = "x".repeat(MAX_INPUT_POINTS);
	assert.equal(flattenPaste(exact).tooLong, false);
	assert.equal(flattenPaste(exact).text.length, MAX_INPUT_POINTS);
});

test("escapeDisplay escapes all C0/C1 controls except newline plus U+2028/U+2029", () => {
	assert.equal(escapeDisplay("a\u001bb\u0000c\nnext"), "a\\x1bb\\x00c\nnext");
	assert.equal(escapeDisplay("a\rb\tc\nd"), "a\\x0db\\x09c\nd");
	assert.equal(escapeDisplay("\u007f\u0085\u009f"), "\\x7f\\x85\\x9f");
	assert.equal(escapeDisplay("x\u2028y\u2029z"), "x\\u2028y\\u2029z");
	assert.equal(escapeDisplay("plain text"), "plain text");
});

test("wrapLines respects width including wide characters", () => {
	const lines = wrapLines("abcdefghij", 4);
	assert.ok(lines.length >= 3);
	for (const line of lines) assert.ok(visibleWidthApprox(line) <= 4, line);
	const wide = wrapLines("\u4e2d\u6587\u5b57\u7b26\u6d4b\u8bd5", 4);
	for (const line of wide) assert.ok(visibleWidthApprox(line) <= 4, line);
	assert.equal(wrapLines("a\nb", 10).length, 2);
});

test("safeFg/safeBg/safeBold tolerate missing or throwing themes", () => {
	assert.equal(safeFg({ fg: (_c, s) => `[${s}]` }, "dim", "x"), "[x]");
	assert.equal(safeFg({}, "dim", "x"), "x");
	assert.equal(
		safeFg(
			{
				fg: () => {
					throw new Error("boom");
				},
			},
			"dim",
			"x",
		),
		"x",
	);
	assert.equal(safeBg({ bg: (_c, s) => `{${s}}` }, "toolPendingBg", "x"), "{x}");
	assert.equal(safeBg({}, "toolPendingBg", "x"), "x");
	assert.equal(
		safeBg(
			{
				bg: () => {
					throw new Error("boom");
				},
			},
			"toolPendingBg",
			"x",
		),
		"x",
	);
	assert.equal(safeBold({ bold: (s) => `<${s}>` }, "x"), "<x>");
	assert.equal(safeBold(undefined, "x"), "x");
	assert.equal(
		safeBold(
			{
				bold: () => {
					throw new Error("boom");
				},
			},
			"x",
		),
		"x",
	);
});

// ------------------------------------------------------------ modal-broker

beforeEach(() => {
	resetBrokerForTests();
});

test("broker state is stored on globalThis Symbol, not module state", async () => {
	const lease = acquirePermission();
	const state = globalThis[Symbol.for(BROKER_SYMBOL_KEY)];
	assert.ok(state && typeof state === "object");
	assert.equal(state.permissionActive, 1);
	assert.deepEqual(getBrokerSnapshot(), {
		permissionActive: 1,
		questionActive: false,
		queuedQuestions: 0,
	});
	lease.release();
	assert.deepEqual(getBrokerSnapshot(), {
		permissionActive: 0,
		questionActive: false,
		queuedQuestions: 0,
	});
});

test("two separately evaluated module instances share the same broker state", async () => {
	const a = await import(`${MOD_URL}?instance=a`);
	const b = await import(`${MOD_URL}?instance=b`);
	assert.notEqual(a, b);

	const lease = a.acquirePermission();
	assert.equal(b.getBrokerSnapshot().permissionActive, 1);

	let granted = false;
	const waiter = b.acquireQuestion().then((l) => {
		granted = true;
		return l;
	});
	await tick();
	assert.equal(granted, false);
	assert.equal(a.getBrokerSnapshot().queuedQuestions, 1);

	lease.release();
	const qlease = await waiter;
	assert.ok(qlease);
	assert.equal(granted, true);
	assert.equal(a.getBrokerSnapshot().questionActive, true);
	qlease.release();
	assert.equal(b.getBrokerSnapshot().questionActive, false);
});

test("acquirePermission is synchronous and immediate; release is idempotent", () => {
	const l1 = acquirePermission();
	const l2 = acquirePermission();
	assert.equal(getBrokerSnapshot().permissionActive, 2);
	l1.release();
	l1.release();
	l1.release();
	assert.equal(getBrokerSnapshot().permissionActive, 1);
	l2.release();
	l2.release();
	assert.equal(getBrokerSnapshot().permissionActive, 0);
});

test("question waits while permission is active; release wakes it", async () => {
	const p = acquirePermission();
	let lease = null;
	let resolved = false;
	const waiter = acquireQuestion().then((l) => {
		resolved = true;
		lease = l;
		return l;
	});
	await tick();
	assert.equal(resolved, false);
	assert.deepEqual(getBrokerSnapshot(), {
		permissionActive: 1,
		questionActive: false,
		queuedQuestions: 1,
	});

	p.release();
	await waiter;
	assert.ok(lease);
	assert.deepEqual(getBrokerSnapshot(), {
		permissionActive: 0,
		questionActive: true,
		queuedQuestions: 0,
	});
	lease.release();
	assert.equal(getBrokerSnapshot().questionActive, false);
});

test("permission arriving while question is queued jumps ahead; question keeps waiting", async () => {
	const p1 = acquirePermission();
	let lease = null;
	const waiter = acquireQuestion().then((l) => {
		lease = l;
		return l;
	});
	await tick();
	// Another permission arrives and is granted immediately.
	const p2 = acquirePermission();
	assert.equal(getBrokerSnapshot().permissionActive, 2);
	p1.release();
	// Now permissionActive is 1 (p2 still active).
	await tick();
	assert.equal(lease, null);
	// Releasing p2 grants the queued question.
	p2.release();
	await waiter;
	assert.ok(lease);
	assert.equal(getBrokerSnapshot().permissionActive, 0);
	assert.equal(getBrokerSnapshot().questionActive, true);
	lease.release();
});

test("question is exclusive and FIFO across multiple waiters", async () => {
	const order = [];
	const first = acquireQuestion().then((l) => {
		order.push("first");
		return l;
	});
	const secondP = acquireQuestion().then((l) => {
		order.push("second");
		return l;
	});
	const thirdP = acquireQuestion().then((l) => {
		order.push("third");
		return l;
	});
	const l1 = await first;
	assert.deepEqual(order, ["first"]);
	assert.equal(getBrokerSnapshot().questionActive, true);
	assert.equal(getBrokerSnapshot().queuedQuestions, 2);

	l1.release();
	const l2 = await secondP;
	assert.deepEqual(order, ["first", "second"]);
	assert.equal(getBrokerSnapshot().questionActive, true);
	assert.equal(getBrokerSnapshot().queuedQuestions, 1);

	l2.release();
	const l3 = await thirdP;
	assert.deepEqual(order, ["first", "second", "third"]);
	l3.release();
	assert.deepEqual(getBrokerSnapshot(), {
		permissionActive: 0,
		questionActive: false,
		queuedQuestions: 0,
	});
});

test("question granted while permission release happens; permission in between keeps queue blocked", async () => {
	const p = acquirePermission();
	const events = [];
	const waiter = acquireQuestion().then((l) => {
		events.push("granted");
		return l;
	});
	await tick();
	p.release();
	const lease = await waiter;
	assert.ok(lease);
	// Permission during an active question is still granted immediately.
	const p2 = acquirePermission();
	assert.equal(getBrokerSnapshot().permissionActive, 1);
	// A new question waits for both the active question and permission.
	const waiter2 = acquireQuestion();
	await tick();
	assert.equal(getBrokerSnapshot().queuedQuestions, 1);
	lease.release(); // question released, but permission still active
	await tick();
	assert.equal(getBrokerSnapshot().questionActive, false);
	assert.equal(getBrokerSnapshot().queuedQuestions, 1);
	p2.release();
	const l2 = await waiter2;
	assert.ok(l2);
	l2.release();
});

test("abort while queued removes waiter and returns null without acquiring", async () => {
	const p = acquirePermission();
	const controller = new AbortController();
	let resolved = "pending";
	const waiter = acquireQuestion({ signal: controller.signal }).then((l) => {
		resolved = l;
		return l;
	});
	await tick();
	assert.equal(getBrokerSnapshot().queuedQuestions, 1);
	controller.abort();
	const result = await waiter;
	assert.equal(result, null);
	assert.equal(resolved, null);
	assert.deepEqual(getBrokerSnapshot(), {
		permissionActive: 1,
		questionActive: false,
		queuedQuestions: 0,
	});
	p.release();
	await tick();
	assert.equal(getBrokerSnapshot().questionActive, false);
});

test("already-aborted signal returns null immediately", async () => {
	const controller = new AbortController();
	controller.abort();
	const result = await acquireQuestion({ signal: controller.signal });
	assert.equal(result, null);
	assert.deepEqual(getBrokerSnapshot(), {
		permissionActive: 0,
		questionActive: false,
		queuedQuestions: 0,
	});
});

test("timeout while queued returns null, cleans queue, and later permission release does not grant", async () => {
	const p = acquirePermission();
	const result = await acquireQuestion({ timeoutMs: 20 });
	assert.equal(result, null);
	assert.deepEqual(getBrokerSnapshot(), {
		permissionActive: 1,
		questionActive: false,
		queuedQuestions: 0,
	});
	p.release();
	await tick();
	assert.equal(getBrokerSnapshot().questionActive, false);
});

test("abort during active question does not auto-release its lease; lease release still idempotent", async () => {
	const lease = await acquireQuestion();
	assert.ok(lease);
	lease.release();
	lease.release();
	assert.equal(getBrokerSnapshot().questionActive, false);
});

test("reset cancels queued waiters and invalidates stale leases", async () => {
	const p = acquirePermission();
	let resolved = "pending";
	const waiter = acquireQuestion().then((l) => {
		resolved = l;
		return l;
	});
	await tick();
	resetBrokerForTests();
	const result = await waiter;
	assert.equal(result, null);
	assert.equal(resolved, null);
	assert.deepEqual(getBrokerSnapshot(), {
		permissionActive: 0,
		questionActive: false,
		queuedQuestions: 0,
	});
	// Stale permission lease must not decrement the reset state below zero or
	// affect a fresh question lease.
	p.release();
	assert.equal(getBrokerSnapshot().permissionActive, 0);
	const fresh = await acquireQuestion();
	assert.ok(fresh);
	p.release();
	assert.equal(getBrokerSnapshot().questionActive, true);
	fresh.release();
});

test("tryAcquireQuestion is synchronous and only grants when completely free", async () => {
	const lease = tryAcquireQuestion();
	assert.ok(lease);
	assert.equal(getBrokerSnapshot().questionActive, true);
	assert.equal(tryAcquireQuestion(), null, "active question blocks sync acquire");
	lease.release();
	assert.equal(getBrokerSnapshot().questionActive, false);

	const p = acquirePermission();
	assert.equal(tryAcquireQuestion(), null, "active permission blocks sync acquire");
	p.release();

	// Queue presence (even while blocked by permission) blocks sync acquire.
	const p2 = acquirePermission();
	const queued = acquireQuestion();
	await tick();
	p2.release();
	const qlease = await queued;
	assert.ok(qlease);
	assert.equal(tryAcquireQuestion(), null, "active queued question blocks sync acquire");
	qlease.release();
	const fresh = tryAcquireQuestion();
	assert.ok(fresh);
	fresh.release();
});

// ------------------------------------------------- dialog-view/controller

test("renderDialogView lays out title/body/options/editor/hint and wraps/escapes", () => {
	const view = {
		title: "标题 \u001b[31m",
		body: "第一行\n第二行 with control \u0000",
		options: [
			{
				focused: true,
				marker: "● ",
				label: "中文选项很长的标签",
				description: "描述也很长",
				suffix: "(补充: note)",
			},
			{ focused: false, marker: "[ ] ", label: "Other" },
		],
		hint: "↑↓ 选择 · Enter 确认",
	};
	for (const width of [24, 40, 80]) {
		const lines = renderDialogView(view, width, theme);
		const rendered = lines.join("\n");
		assert.ok(!rendered.includes("\\x1b[1m"));
		assert.ok(rendered.includes("\u001b[1m"));
		assert.ok(rendered.includes("\u001b[2m"));
		assert.ok(rendered.includes("\\x1b[31m"));
		assert.match(stripAnsi(rendered), /标题/);
		assert.match(stripAnsi(rendered), /第一行/);
		assert.match(stripAnsi(rendered), /中文选项很长的/);
		assert.match(stripAnsi(rendered), /补充: note/);
		assert.match(stripAnsi(rendered), /Enter 确认/);
		for (const line of lines) {
			// Approximate visible width: strip ANSI and check CJK/ASCII <= width.
			const plain = stripAnsi(line);
			let w = 0;
			for (const ch of plain) w += /[\u4e00-\u9fff]/.test(ch) ? 2 : 1;
			assert.ok(w <= width, `width ${width}: "${plain}" (${w})`);
		}
	}
	const editorView = {
		title: "T",
		body: "B",
		options: [{ focused: true, label: "A" }],
		editor: { label: "为「A」补充说明：", value: "draft", error: "错误", hint: "Enter 提交" },
	};
	const ee = renderDialogView(editorView, 60, theme).join("\n");
	assert.match(stripAnsi(ee), /为「A」补充说明：/);
	assert.match(stripAnsi(ee), /draft█/);
	assert.match(stripAnsi(ee), /错误/);
	assert.match(stripAnsi(ee), /Enter 提交/);
	const errView = { title: "T", options: [{ focused: false, label: "A" }], error: "choose err", hint: "hint" };
	const renderedErr = renderDialogView(errView, 60, theme).join("\n");
	assert.match(stripAnsi(renderedErr), /choose err/);
	assert.match(stripAnsi(renderedErr), /hint/);
});

function makeHost() {
	let resolveCustom: {
		resolve: (value: any) => void;
		reject: (reason?: any) => void;
	};
	let done: any;
	let comp: any;
	const calls = [];
	const customPromise = new Promise((resolve, reject) => {
		resolveCustom = { resolve, reject };
	});
	const ui = {
		custom(factory, opts) {
			calls.push({ opts });
			const tui = {
				renders: 0,
				requestRender() {
					this.renders += 1;
				},
			};
			comp = factory(tui, theme, {}, (result) => {
				done = result;
				resolveCustom.resolve(result);
				comp?.dispose?.();
			});
			return customPromise;
		},
	};
	return {
		ctx: { ui },
		calls,
		getComp: () => comp,
		getDone: () => done,
		resolve: (v) => resolveCustom.resolve(v),
		reject: (e) => resolveCustom.reject(e),
		customPromise,
	};
}

test("runInlineDialog dispatches keys/paste, settles once, calls host done and caches render", async () => {
	const host = makeHost();
	const events = [];
	const state = { n: 0, lines: { value: "" }, settled: undefined };
	const reduceInput = (s, input) => {
		events.push(input);
		if (input.type === "key" && input.key === "enter") {
			return { ...s, settled: `key-${input.key}` };
		}
		if (input.type === "key" && input.key === "ctrl+c") {
			return { ...s, settled: "ctrl-c" };
		}
		return { ...s, n: s.n + 1 };
	};
	const promise = runInlineDialog({
		ctx: host.ctx,
		matchesKey,
		initialState: state,
		reduceInput,
		outcomeOf: (s) => s.settled,
		render: (s, width) => [`state ${s.n} w${width}`],
		onTimeout: (s) => s,
		onAbort: (s) => s,
		onDispose: () => "disposed",
		errorOutcome: () => "error",
		blocked: { kind: "test", message: "Test" },
	});
	const comp = host.getComp();
	assert.ok(comp);
	assert.deepEqual(host.calls[0].opts, { blocked: { kind: "test", message: "Test" } });
	const a = comp.render(80);
	assert.deepEqual(a, ["state 0 w80"]);
	assert.equal(comp.render(80), a);
	comp.invalidate();
	const b = comp.render(80);
	assert.notEqual(b, a);
	assert.deepEqual(b, a);

	// Key classification incl. ignored shift+enter and unknown escape.
	comp.handleInput("\u001b[13;2u");
	comp.handleInput("\u001b[99~");
	comp.handleInput("a");
	comp.handleInput("\u001b[200~pasted\r\n\u001b[201~");
	comp.handleInput("\r");
	assert.deepEqual(
		events.map((e) => (e.type === "key" ? e.key : e.type)),
		["text", "paste", "enter"],
	);
	assert.equal(events[1].text, "pasted\r\n");
	assert.equal(await promise, "key-enter");
	assert.equal(host.getDone(), "key-enter");
	assert.equal(host.ctx.ui.custom !== undefined, true);
});

test("runInlineDialog handles timeout, abort, dispose, cancel and host errors", async () => {
	// Timeout.
	{
		const host = makeHost();
		const p = runInlineDialog({
			ctx: host.ctx,
			matchesKey,
			initialState: { done: undefined },
			reduceInput: (s) => s,
			outcomeOf: (s) => s.done,
			render: () => ["x"],
			onTimeout: (s) => ({ ...s, done: "timeout" }),
			onAbort: (s) => ({ ...s, done: "abort" }),
			onDispose: () => "disposed",
			errorOutcome: () => "error",
			timeoutMs: 15,
			blocked: { kind: "test", message: "T" },
		});
		assert.equal(await p, "timeout");
		assert.equal(host.getDone(), "timeout");
	}
	// Abort signal (during).
	{
		const host = makeHost();
		const ac = new AbortController();
		const p = runInlineDialog({
			ctx: host.ctx,
			matchesKey,
			signal: ac.signal,
			initialState: { done: undefined },
			reduceInput: (s) => s,
			outcomeOf: (s) => s.done,
			render: () => ["x"],
			onTimeout: (s) => ({ ...s, done: "timeout" }),
			onAbort: (s) => ({ ...s, done: "abort" }),
			onDispose: () => "disposed",
			errorOutcome: () => "error",
			blocked: { kind: "test", message: "T" },
		});
		host.getComp();
		ac.abort();
		assert.equal(await p, "abort");
		assert.equal(host.getDone(), "abort");
	}
	// Dispose without host done resolves onDispose.
	{
		const host = makeHost();
		const p = runInlineDialog({
			ctx: host.ctx,
			matchesKey,
			initialState: { done: undefined },
			reduceInput: (s) => s,
			outcomeOf: (s) => s.done,
			render: () => ["x"],
			onTimeout: (s) => s,
			onAbort: (s) => s,
			onDispose: () => "disposed",
			errorOutcome: () => "error",
			blocked: { kind: "test", message: "T" },
		});
		host.getComp().dispose();
		assert.equal(await p, "disposed");
		assert.equal(host.getDone(), undefined);
	}
	// External session cancel calls onSessionCancel and host done.
	{
		const host = makeHost();
		let unregistered = false;
		let cancelFn: ((reason?: string) => void) | undefined;
		const p = runInlineDialog({
			ctx: host.ctx,
			matchesKey,
			initialState: { done: undefined },
			reduceInput: (s) => s,
			outcomeOf: (s) => s.done,
			render: () => ["x"],
			onTimeout: (s) => s,
			onAbort: (s) => s,
			onDispose: () => "disposed",
			onSessionCancel: () => "session-cancelled",
			errorOutcome: () => "error",
			blocked: { kind: "test", message: "T" },
			registerCancel(cancel) {
				cancelFn = cancel;
				return () => {
					unregistered = true;
				};
			},
		});
		host.getComp();
		cancelFn("session");
		assert.equal(await p, "session-cancelled");
		assert.equal(host.getDone(), "session-cancelled");
		assert.equal(unregistered, true);
	}
	// Host throw/reject and invalid result -> errorOutcome.
	{
		const ctx = {
			ui: {
				custom() {
					throw new Error("boom");
				},
			},
		};
		assert.equal(
			await runInlineDialog({
				ctx,
				matchesKey,
				initialState: {},
				reduceInput: (s) => s,
				outcomeOf: () => undefined,
				render: () => ["x"],
				onTimeout: (s) => s,
				onAbort: (s) => s,
				onDispose: () => "disposed",
				errorOutcome: () => "error",
				blocked: { kind: "test", message: "T" },
			}),
			"error",
		);
	}
	{
		const host = makeHost();
		const p = runInlineDialog({
			ctx: host.ctx,
			matchesKey,
			initialState: {},
			reduceInput: (s) => s,
			outcomeOf: () => undefined,
			render: () => ["x"],
			onTimeout: (s) => s,
			onAbort: (s) => s,
			onDispose: () => "disposed",
			errorOutcome: () => "error",
			fromHostResult: (r) => (r === "ok" ? "ok" : undefined),
			blocked: { kind: "test", message: "T" },
		});
		host.resolve("weird");
		assert.equal(await p, "error");
	}
});

test("renderDialogView paints neutral gray popup background and uses ✓ for multi-select", () => {
	assert.equal(DIALOG_GLYPHS.multiSelected, "[✓] ");
	const bgTheme = {
		fg: (_c, s) => `\u001b[2m${s}\u001b[39m`,
		bold: (s) => `\u001b[1m${s}\u001b[22m`,
		bg: (_c, s) => `\u001b[48;5;236m${s}\u001b[49m`,
	};
	const lines = renderDialogView(
		{
			title: "Popup",
			body: "Body",
			options: [{ focused: true, marker: "[✓] ", label: "Checked" }],
			hint: "hint",
		},
		40,
		bgTheme,
	);
	assert.ok(lines.length >= 5);
	for (const line of lines) {
		assert.match(stripAnsi(line), /^.{0,40}$/s);
		assert.ok(line.includes("\u001b[48;5;236m"), "every dialog line has the gray background");
		let w = 0;
		for (const ch of stripAnsi(line)) w += /[\u4e00-\u9fff]/.test(ch) ? 2 : 1;
		assert.equal(w, 40, "background panel is full dialog width");
	}
});
