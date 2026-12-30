// Synthetic in-memory tests for migrated context-view interaction/preview UI.
// No real clipboard, timers, filesystem, home, or network access.

import assert from "node:assert/strict";
import { test } from "node:test";

import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type OverlayOptions, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import {
	COPY_HINT,
	CopyNotices,
	copiedNotice,
	copyableJoin,
	copyableText,
	copyFailureNotice,
	FULLSCREEN_OVERLAY_OPTIONS,
	findMatches,
	forcedEditDiffLines,
	highlightLine,
	type InjectionRow,
	isSearchNavigationKey,
	labelMatches,
	MATCH_STEP_KEY_HINT,
	matchStatus,
	matchStepDirection,
	messageDiffLines,
	type OverlayView,
	PreviewSearch,
	payloadDiffLines,
	previewBodyLines,
	previewLegendLines,
	renderPadded,
	type ScheduleTimeout,
	SEARCH_CONTEXT_LINES,
	SEARCH_KEY,
	SearchPrompt,
	searchableContent,
	searchHints,
	searchPattern,
	showOverlayView,
	statusBarLines,
	type TextSpan,
	textDiffLines,
} from "../src/context-view/index.ts";

interface ThemeCall {
	readonly method: string;
	readonly color?: string;
	readonly text: string;
}

interface RecordingTheme {
	readonly theme: Theme;
	readonly calls: ThemeCall[];
}

function recordingTheme(): RecordingTheme {
	const calls: ThemeCall[] = [];
	const record = (method: string, color: string | undefined, text: string): string => {
		calls.push(color === undefined ? { method, text } : { method, color, text });
		return text;
	};
	const theme = {
		appearance: "dark",
		fg: (color: string, text: string) => record("fg", color, text),
		bg: (color: string, text: string) => record("bg", color, text),
		bold: (text: string) => record("bold", undefined, text),
		underline: (text: string) => record("underline", undefined, text),
		inverse: (text: string) => record("inverse", undefined, text),
	};

	return { theme: theme as unknown as Theme, calls };
}

function plainTheme(): Theme {
	return recordingTheme().theme;
}

function ansiTheme(): Theme {
	return {
		appearance: "dark",
		fg: (_color: string, text: string) => `\u001b[36m${text}\u001b[39m`,
		bg: (_color: string, text: string) => `\u001b[46m${text}\u001b[49m`,
		bold: (text: string) => `\u001b[1m${text}\u001b[22m`,
		underline: (text: string) => `\u001b[4m${text}\u001b[24m`,
		inverse: (text: string) => `\u001b[7m${text}\u001b[27m`,
	} as unknown as Theme;
}

interface ScheduledNotice {
	readonly callback: () => void;
	readonly milliseconds: number;
	cancelled: boolean;
}

function manualScheduler(): {
	readonly schedule: ScheduleTimeout;
	readonly tasks: ScheduledNotice[];
} {
	const tasks: ScheduledNotice[] = [];
	const schedule: ScheduleTimeout = (callback, milliseconds) => {
		const task: ScheduledNotice = { callback, milliseconds, cancelled: false };
		tasks.push(task);
		return () => {
			task.cancelled = true;
		};
	};

	return { schedule, tasks };
}

async function flushMicrotasks(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

function deferred<T>(): {
	readonly promise: Promise<T>;
	readonly resolve: (value: T) => void;
	readonly reject: (reason: unknown) => void;
} {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});

	return { promise, resolve, reject };
}

test("copy helpers sanitize terminal text, count graphemes, and scrub failures", () => {
	assert.equal(copyableText("\u001b[31mred\u001b[39m\r\n\tindent  \r\nlast   "), "red\n\tindent  \nlast");
	assert.equal(copyableText("\n\n\u001b]8;;https://example.test\u0007link\u001b]8;;\u0007"), "link");
	assert.equal(copyableText("  \n "), "");
	assert.equal(copyableText(""), "");

	assert.equal(copyableJoin(["a\n", "", "\u001b[31mb\u001b[39m", "   "]), "a\n\nb");
	assert.equal(copyableJoin([]), "");

	assert.equal(COPY_HINT[0], "C");
	assert.equal(COPY_HINT[1], "Copy");
	assert.equal(COPY_HINT[2], true);

	assert.deepEqual(copiedNotice("abc"), { text: "Copied: 3 chars", kind: "success" });
	assert.deepEqual(copiedNotice("👨‍👩‍👧‍👦"), { text: "Copied: 1 chars", kind: "success" });
	assert.deepEqual(copiedNotice("e\u0301😀😀"), { text: "Copied: 3 chars", kind: "success" });
	assert.deepEqual(copiedNotice("a".repeat(1000)), { text: "Copied: 1,000 chars", kind: "success" });

	const failure = copyFailureNotice(new Error("disk \u001b[31mfull\u001b[39m\nnow"));
	assert.deepEqual(failure, { text: "Copy failed: disk full now", kind: "error" });
	assert.deepEqual(copyFailureNotice("raw\t\u001b[2mfailure\u001b[22m"), {
		text: "Copy failed: raw failure",
		kind: "error",
	});
});

test("CopyNotices publishes newest copy, expires notices, and renders top borders", async () => {
	const scheduler = manualScheduler();
	const recorder = recordingTheme();
	const writes: string[] = [];
	let refreshes = 0;
	const notices = new CopyNotices({
		copyText: async (text) => {
			writes.push(text);
		},
		refresh: () => {
			refreshes++;
		},
		schedule: scheduler.schedule,
	});

	assert.equal(notices.current, undefined);
	assert.equal(notices.topBorder(recorder.theme, 12), "────────────");

	notices.copy("abc");
	assert.deepEqual(writes, ["abc"]);
	await flushMicrotasks();
	assert.deepEqual(notices.current, { text: "Copied: 3 chars", kind: "success" });
	assert.equal(refreshes, 1);
	assert.equal(scheduler.tasks.length, 1);
	assert.equal(scheduler.tasks[0]?.milliseconds, 3000);

	const border = notices.topBorder(recorder.theme, 40);
	assert.equal(visibleWidth(border), 40);
	assert.ok(border.includes("[ Copied: 3 chars ]"));
	assert.ok(border.startsWith("─"));
	assert.ok(border.endsWith("───"));
	assert.ok(
		recorder.calls.some((call) => call.method === "fg" && call.color === "dim" && call.text === "Copied: 3 chars"),
	);

	assert.equal(notices.topBorder(plainTheme(), 13), "─────────────");
	const truncated = notices.topBorder(plainTheme(), 14);
	assert.equal(visibleWidth(truncated), 14);
	assert.ok(truncated.includes("…"));
	assert.equal(notices.topBorder(plainTheme(), 0), "─");

	scheduler.tasks[0]?.callback();
	assert.equal(notices.current, undefined);
	assert.equal(refreshes, 2);

	// Empty payloads publish an error without touching the clipboard writer.
	notices.copy("");
	assert.equal(writes.length, 1);
	assert.deepEqual(notices.current, { text: "Nothing to copy", kind: "error" });
	assert.equal(scheduler.tasks.at(-1)?.milliseconds, 5000);

	const rejecting = new CopyNotices({
		copyText: async () => {
			throw new Error("async \u001b[31mdenied\u001b[39m");
		},
		schedule: scheduler.schedule,
	});
	rejecting.copy("payload");
	await flushMicrotasks();
	assert.deepEqual(rejecting.current, { text: "Copy failed: async denied", kind: "error" });
	assert.equal(scheduler.tasks.at(-1)?.milliseconds, 5000);
});

test("CopyNotices handles failures, newer notices, concurrency, and disposal", async () => {
	const scheduler = manualScheduler();
	const pending = [deferred<void>(), deferred<void>(), deferred<void>()];
	let writeIndex = 0;
	const writes: string[] = [];
	let refreshes = 0;
	const notices = new CopyNotices({
		copyText: (text) => {
			writes.push(text);
			if (text === "throw") throw new Error("sync \u001b[31mfail\u001b[39m");
			return pending[writeIndex++]?.promise ?? Promise.resolve();
		},
		refresh: () => {
			refreshes++;
		},
		schedule: scheduler.schedule,
	});

	notices.copy("first");
	notices.copy("second");
	assert.deepEqual(writes, ["first", "second"]);
	pending[1]?.resolve();
	await flushMicrotasks();
	assert.deepEqual(notices.current, { text: "Copied: 6 chars", kind: "success" });

	pending[0]?.resolve();
	await flushMicrotasks();
	assert.deepEqual(
		notices.current,
		{ text: "Copied: 6 chars", kind: "success" },
		"older result must not replace the newest",
	);

	notices.copy("throw");
	assert.deepEqual(notices.current, { text: "Copy failed: sync fail", kind: "error" });
	assert.equal(scheduler.tasks.at(-1)?.milliseconds, 5000);
	const previousTask = scheduler.tasks.at(-1);
	notices.copy("");
	assert.equal(previousTask?.cancelled, true);
	const beforeRefresh = refreshes;
	previousTask?.callback();
	assert.deepEqual(notices.current, { text: "Nothing to copy", kind: "error" });
	assert.equal(refreshes, beforeRefresh, "stale expiry callback must not refresh or clear a newer notice");

	// The cancelled callback cleared its timer handle; publish once more before testing disposal.
	notices.copy("");
	notices.copy("empty-pending");
	assert.equal(writes.at(-1), "empty-pending");
	notices.dispose();
	assert.equal(scheduler.tasks.at(-1)?.cancelled, true);
	const writesAfterDispose = writes.length;
	notices.copy("after-dispose");
	assert.equal(writes.length, writesAfterDispose, "disposed notices refuse later copies");
	assert.equal(notices.current?.text, "Nothing to copy");
	pending[2]?.resolve();
	await flushMicrotasks();
	assert.equal(notices.current?.text, "Nothing to copy", "disposed notices ignore pending results");
});

test("diff preview renders text, forced edit, message, and payload diffs", () => {
	const recorder = recordingTheme();
	const textLines = textDiffLines(recorder.theme, { base: "alpha beta", request: "alpha gamma" }, 80);
	assert.deepEqual(textLines, ["  - alpha beta", "  + alpha gamma"]);
	assert.ok(recorder.calls.some((call) => call.method === "fg" && call.color === "toolDiffRemoved"));
	assert.ok(recorder.calls.some((call) => call.method === "fg" && call.color === "toolDiffAdded"));
	assert.deepEqual(
		recorder.calls.filter((call) => call.method === "inverse").map((call) => call.text),
		["beta", "gamma"],
	);

	assert.deepEqual(textDiffLines(plainTheme(), { base: "same", request: "same" }, 80), ["    same"]);
	assert.deepEqual(textDiffLines(plainTheme(), { base: "", request: "" }, 80), []);

	const wrapped = textDiffLines(ansiTheme(), { base: "", request: "one two three four" }, 14);
	assert.ok(wrapped.length >= 2);
	assert.ok(wrapped[0]?.includes("\u001b["));
	assert.ok(wrapped[1]?.startsWith("    \u001b["));
	assert.deepEqual(
		wrapped.map((line) => stripTerminalSequences(line)),
		["  + one two", "    three four"],
	);

	const forced = forcedEditDiffLines(plainTheme(), "sent text", { text: "old text", sent: true }, 80);
	assert.deepEqual(forced, ["  - old text", "  + sent text"]);
	const unsent = forcedEditDiffLines(plainTheme(), "ignored", { text: "old text", sent: false }, 80);
	assert.deepEqual(unsent, ["  - old text"]);

	const section = {
		label: "message",
		text: "\u001b[31mnew\u001b[39m",
		tokens: 1,
		change: "modified" as const,
		message: { original: { text: "old" } },
	};
	assert.deepEqual(messageDiffLines(plainTheme(), section, 80), ["  - old", "  + new"]);

	const added = messageDiffLines(plainTheme(), { label: "m", text: "new", tokens: 1, change: "added" }, 80);
	assert.deepEqual(added, ["    new"], "an added message keeps the context gutter without a sign");

	const recorderDeleted = recordingTheme();
	const deleted = messageDiffLines(
		recorderDeleted.theme,
		{ label: "m", text: "old", tokens: 1, change: "deleted" },
		80,
	);
	assert.deepEqual(deleted, ["  - old"]);
	assert.equal(
		recorderDeleted.calls.some((call) => call.method === "inverse"),
		false,
	);

	const jsonSection = {
		label: "json",
		text: 'prefix {"a":1} suffix',
		jsonSpan: { start: 7, end: 14 },
		tokens: 3,
	};
	const jsonLines = messageDiffLines(plainTheme(), jsonSection, 80);
	assert.ok(jsonLines.some((line) => line.includes('"a": 1')));
	const badJson = messageDiffLines(
		plainTheme(),
		{ label: "bad", text: "prefix {bad} suffix", jsonSpan: { start: 7, end: 12 }, tokens: 1 },
		80,
	);
	assert.deepEqual(badJson, ["    prefix {bad} suffix"]);

	const payloadRecorder = recordingTheme();
	const payload = payloadDiffLines(
		payloadRecorder.theme,
		[
			{ type: "removed", text: "old\nline" },
			{ type: "added", text: "new\tline" },
		],
		80,
	);
	assert.deepEqual(payload, ["  - old line", "  + new    line"]);
	assert.ok(payloadRecorder.calls.some((call) => call.method === "inverse"));

	const addedOnlyRecorder = recordingTheme();
	assert.deepEqual(payloadDiffLines(addedOnlyRecorder.theme, [{ type: "added", text: "only" }], 80), ["  + only"]);
	assert.equal(
		addedOnlyRecorder.calls.some((call) => call.method === "inverse"),
		false,
	);
	assert.deepEqual(payloadDiffLines(plainTheme(), [], 80), []);
	assert.deepEqual(payloadDiffLines(plainTheme(), [{ type: "removed", text: "a\rb" }], 80), ["  - a b"]);
});

function highlightRanges(spans: readonly TextSpan[]): { start: number; end: number; current: boolean }[] {
	return spans.map((span, index) => ({ ...span, current: index === 0 }));
}

test("search matching, segmentation, inline columns, and highlighting", () => {
	assert.equal(searchPattern("   "), undefined);
	const pattern = searchPattern("  Foo.Bar\n  baz  ");
	assert.ok(pattern);
	assert.equal(pattern?.test("foo.bar baz"), true);
	assert.equal(pattern?.test("FxBAR baz"), false);
	assert.equal(searchPattern("a\t b")?.source, "a b");

	assert.equal(searchableContent("\u001b[31mred\t\u001b[39m\n  text"), "red text");
	assert.equal(labelMatches("\u001b[31mRead\u001b[39m  File", /read file/iu), true);

	const emojiLine = "😀 \u001b[36mok\u001b[39m";
	const emojiMatches = findMatches([emojiLine], searchPattern("ok") ?? /ok/);
	assert.deepEqual(emojiMatches, [{ segments: [{ row: 0, start: 3, end: 5 }] }]);
	const emojiQuery = findMatches([emojiLine], searchPattern("😀") ?? /😀/);
	assert.deepEqual(emojiQuery, [{ segments: [{ row: 0, start: 0, end: 2 }] }]);

	const wrapped = findMatches(["alpha beta", "gamma delta"], searchPattern("beta   gamma") ?? /beta gamma/);
	assert.deepEqual(wrapped, [
		{
			segments: [
				{ row: 0, start: 6, end: 10 },
				{ row: 1, start: 0, end: 5 },
			],
		},
	]);
	assert.equal(findMatches(["ab ab"], searchPattern("ab") ?? /ab/).length, 2);
	assert.deepEqual(findMatches(["nothing"], searchPattern("zzz") ?? /zzz/), []);

	const recorder = recordingTheme();
	const line = "hello world";
	const ranges = highlightRanges([
		{ start: 0, end: 5 },
		{ start: 6, end: 11 },
	]);
	assert.equal(highlightLine(recorder.theme, line, ranges), line);
	assert.ok(recorder.calls.some((call) => call.method === "inverse" && call.text === "hello"));
	assert.ok(recorder.calls.some((call) => call.method === "bold" && call.text === "hello"));
	assert.ok(recorder.calls.some((call) => call.method === "underline" && call.text === "world"));
	assert.ok(
		recorder.calls.some((call) => call.method === "fg" && call.color === "searchMatchText" && call.text === "hello"),
	);
	assert.ok(
		recorder.calls.some((call) => call.method === "bg" && call.color === "searchMatchBg" && call.text === "world"),
	);

	const untouched = recordingTheme();
	assert.equal(highlightLine(untouched.theme, line, []), line);
	assert.equal(highlightLine(untouched.theme, line, [{ start: 99, end: 100, current: true }]), line);
	assert.equal(untouched.calls.length, 0);

	const ansiLine = "\u001b[31mhello world\u001b[39m";
	const highlighted = highlightLine(recordingTheme().theme, ansiLine, [{ start: 0, end: 5, current: false }]);
	assert.equal(stripTerminalSequences(highlighted), "hello world");
	assert.ok(highlighted.includes("\u001b[39m"));
	assert.ok(highlighted.includes("\u001b[31m"));

	assert.equal(matchStatus(false, 0, undefined), "");
	assert.equal(matchStatus(true, 0, undefined), "No matches");
	assert.equal(matchStatus(true, 1, undefined), "1 match");
	assert.equal(matchStatus(true, 3, undefined), "3 matches");
	assert.equal(matchStatus(true, 3, 1), "2/3");

	assert.equal(matchStepDirection("n"), 1);
	assert.equal(matchStepDirection("N"), -1);
	assert.equal(matchStepDirection("x"), undefined);
	assert.equal(isSearchNavigationKey("\u001b[A"), true);
	assert.equal(isSearchNavigationKey("\u001b[B"), true);
	assert.equal(isSearchNavigationKey("\u001b[5~"), true);
	assert.equal(isSearchNavigationKey("\u001b[6~"), true);
	assert.equal(isSearchNavigationKey("j"), false);
	assert.equal(SEARCH_CONTEXT_LINES, 2);
	assert.equal(MATCH_STEP_KEY_HINT, "n/N");
	assert.equal(SEARCH_KEY, "/");

	const promptState = (editing: boolean, active: boolean) => ({ editing, active }) as unknown as SearchPrompt;
	assert.deepEqual(searchHints(promptState(true, true)), [["Esc", "Clear"]]);
	assert.deepEqual(searchHints(promptState(false, true)), [
		["n/N", "Next/Prev"],
		["/", "Search", true],
		["Esc", "Back"],
	]);
	assert.deepEqual(searchHints(promptState(false, false), COPY_HINT), [
		["/", "Search", true],
		COPY_HINT,
		["Esc", "Back"],
	]);
});

test("SearchPrompt and PreviewSearch manage query state, matches, and highlighting", () => {
	const recorder = recordingTheme();
	const prompt = new SearchPrompt();
	assert.equal(prompt.active, false);
	assert.equal(prompt.shown, false);
	prompt.set("foo");
	assert.equal(prompt.query, "foo");
	assert.equal(prompt.active, true);
	assert.equal(prompt.shown, true);
	assert.equal(prompt.editing, false);
	assert.equal(prompt.pattern?.test("FOO"), true);

	const rendered = prompt.render(recorder.theme, 30, "Search", "1/2");
	assert.ok(stripTerminalSequences(rendered).includes("Search:"));
	assert.ok(stripTerminalSequences(rendered).includes("foo"));
	assert.ok(stripTerminalSequences(rendered).includes("1/2"));
	assert.ok(visibleWidth(rendered) <= 30);

	prompt.edit();
	assert.equal(prompt.editing, true);
	assert.equal(prompt.type("b"), true);
	assert.equal(prompt.query, "foob");
	assert.equal(prompt.type(""), false);
	assert.ok(stripTerminalSequences(prompt.renderAfter(recorder.theme, 30, "Lead: ", "")).includes("Lead: "));
	prompt.submit();
	assert.equal(prompt.editing, false);
	assert.equal(prompt.query, "foob");
	prompt.clear();
	assert.equal(prompt.query, "");
	assert.equal(prompt.shown, false);

	const search = new PreviewSearch();
	const lines = ["alpha beta", "gamma delta"];
	assert.equal(search.promptRowCount, 0);
	assert.equal(search.step(1), false);
	search.edit(1);
	assert.equal(search.promptRowCount, 2);
	assert.equal(search.type("gamma"), true);
	assert.equal(search.type(""), false);
	assert.equal(search.sync(lines), 1);
	assert.equal(search.matches.length, 1);
	assert.equal(search.current, 0);
	assert.equal(search.status, "1/1");
	const promptLines = search.promptLines(recorder.theme, 40);
	assert.equal(promptLines.length, 2);
	assert.ok(stripTerminalSequences(promptLines[0] ?? "").includes("Search:"));
	assert.equal(promptLines[1], "");

	const calledBefore = recorder.calls.length;
	assert.equal(search.highlight(recorder.theme, lines[1] ?? "", 1), lines[1]);
	assert.ok(recorder.calls.slice(calledBefore).some((call) => call.method === "inverse"));
	assert.ok(recorder.calls.slice(calledBefore).some((call) => call.method === "bold"));
	const untouchedBefore = recorder.calls.length;
	assert.equal(search.highlight(recorder.theme, lines[0] ?? "", 0), lines[0]);
	assert.equal(recorder.calls.length, untouchedBefore);

	assert.equal(search.step(1), true);
	assert.equal(search.sync(lines), 1);
	search.restart(0);
	assert.equal(search.sync(lines), 1);
	search.handlePromptKey("\r");
	assert.equal(search.prompt.editing, false);
	assert.equal(search.prompt.active, true);
	search.clear();
	assert.equal(search.prompt.shown, false);
	assert.equal(search.matches.length, 0);
	assert.equal(search.status, "");
	search.edit(0);
	search.type("alpha");
	search.handlePromptKey("\u001b");
	assert.equal(search.prompt.active, false);
	search.edit(0);
	search.handlePromptKey("\r");
	assert.equal(search.prompt.shown, false);
});

test("status bar renders row fields, editors, markers, and wrapping", () => {
	const recorder = recordingTheme();
	const groupRow: InjectionRow = {
		kind: "group",
		groupKey: "source:pi",
		label: "pi",
		tokens: 100,
		depth: 0,
		diff: { added: 30, removed: 5 },
		scope: "partly",
	};
	assert.deepEqual(statusBarLines(recorder.theme, groupRow, 120), [
		"  Change: +30 -5, some saved in the session, some only in this request",
	]);
	assert.ok(
		recorder.calls.some((call) => call.method === "fg" && call.color === "toolDiffAdded" && call.text === "+30"),
	);
	assert.ok(
		recorder.calls.some((call) => call.method === "fg" && call.color === "toolDiffRemoved" && call.text === "-5"),
	);

	const payloadGroup: InjectionRow = {
		kind: "group",
		groupKey: "source:ext",
		label: "ext",
		tokens: 1,
		depth: 0,
		diff: { added: 0, removed: 0 },
		scope: "payload",
	};
	assert.deepEqual(statusBarLines(plainTheme(), payloadGroup, 120), ["  Change: only in the provider payload"]);

	const itemRow: InjectionRow = {
		kind: "item",
		label: "tool",
		tokens: 10,
		depth: 1,
		isLast: true,
		itemId: "tool",
		scope: "request-new",
		diff: { added: 10, removed: 0 },
		editors: [
			{
				type: "extension",
				source: { id: "ext", label: "ext \u001b[31mX\u001b[39m", native: false },
				attribution: "guess",
			},
			{ type: "unknown" },
		],
		dropped: true,
		moved: true,
		change: "forced",
		forcedEdit: { sent: true },
	};
	const itemLines = statusBarLines(plainTheme(), itemRow, 200);
	assert.deepEqual(itemLines, [
		"  Change: +10 only in this request; not in the session",
		"  Changed By: ext X (guess), Unknown",
		"  Dropped: a custom system prompt replaced this part; counted nowhere",
		"  Forced: an extension’s prompt replaced pi’s system prompt for this request",
		"  Forced: a forced prompt replaced this part’s request edit; Pi sent the forced prompt’s version",
	]);

	const diffOnly: InjectionRow = {
		kind: "item",
		label: "diff",
		tokens: 0,
		depth: 1,
		isLast: true,
		itemId: "diff",
		diffOnly: true,
		scope: "saved",
		editors: [{ type: "unknown" }],
	};
	assert.deepEqual(statusBarLines(plainTheme(), diffOnly, 120), [
		"  Change: saved in the session",
		"  Already counted in System Prompt",
	]);

	const unsent: InjectionRow = {
		kind: "item",
		label: "forced",
		tokens: 0,
		depth: 1,
		isLast: true,
		itemId: "forced",
		forcedEdit: { sent: false },
	};
	assert.deepEqual(statusBarLines(plainTheme(), unsent, 120), [
		"  Forced: a forced prompt replaced this part’s request edit; Pi sent nothing",
	]);

	const separator: InjectionRow = { kind: "separator", label: "", tokens: 0, depth: 0 };
	const total: InjectionRow = { kind: "total", label: "TOTAL (Prompt, Tools, Injections)", tokens: 3, depth: 0 };
	assert.deepEqual(statusBarLines(plainTheme(), separator, 80), []);
	assert.deepEqual(statusBarLines(plainTheme(), total, 80), []);
	assert.deepEqual(statusBarLines(plainTheme(), { ...groupRow, scope: undefined, diff: undefined }, 80), []);

	const wrapped = statusBarLines(plainTheme(), groupRow, 24);
	assert.ok(wrapped.length > 1);
	assert.ok(wrapped.every((line) => visibleWidth(line) <= 24));
	assert.ok(wrapped.some((line) => line.startsWith("    ")));
	assert.ok(wrapped.join("\n").includes("Change:"));
});

test("overlay renders side padding, full-width borders, and forwards view calls", () => {
	const recorder = recordingTheme();
	let renderedWidth = -1;
	let topWidth = -1;
	const view: OverlayView = {
		render: (width) => {
			renderedWidth = width;
			return ["+---+", "hello", "", "world", "+---+"];
		},
		topBorder: (width) => {
			topWidth = width;
			return `<TOP:${width}>`;
		},
		invalidate: () => {},
		dispose: () => {},
		handleInput: () => {},
		handleMouse: () => undefined,
	};

	const wide = renderPadded(view, recorder.theme, 60);
	assert.equal(renderedWidth, 56);
	assert.equal(topWidth, 60);
	assert.deepEqual(wide, ["<TOP:60>", "  hello", "", "  world", "─".repeat(60)]);
	assert.ok(
		recorder.calls.some((call) => call.method === "fg" && call.color === "border" && call.text === "─".repeat(60)),
	);

	renderedWidth = -1;
	topWidth = -1;
	const narrow = renderPadded(view, plainTheme(), 40);
	assert.equal(renderedWidth, 40);
	assert.equal(topWidth, 40);
	assert.deepEqual(narrow, ["+---+", "hello", "", "world", "+---+"]);

	const oneRow: OverlayView = {
		...view,
		render: () => ["only"],
		topBorder: () => "TOP",
	};
	assert.deepEqual(renderPadded(oneRow, plainTheme(), 60), ["─".repeat(60)]);
});

interface OverlayComponent {
	render(width: number): string[];
	invalidate(): void;
	dispose(): void;
	handleInput(data: string): void;
	handleMouse(event: unknown): unknown;
}

test("showOverlayView reports whether the host called the factory and wires host hooks", async () => {
	let capturedOptions: { overlay?: boolean; overlayOptions?: unknown } | undefined;
	const skippedContext = {
		ui: {
			custom: async (_factory: unknown, options: { overlay?: boolean; overlayOptions?: unknown }) => {
				capturedOptions = options;
			},
		},
	} as unknown as ExtensionContext;

	const skipped = await showOverlayView(skippedContext, () => {
		throw new Error("factory must not be called");
	});
	assert.equal(skipped, false);
	assert.deepEqual(capturedOptions, { overlay: true, overlayOptions: FULLSCREEN_OVERLAY_OPTIONS });

	const customOptions: OverlayOptions = { width: "80%", maxHeight: "80%" };
	const skippedWithOptions = await showOverlayView(
		skippedContext,
		() => {
			throw new Error("factory must not be called");
		},
		undefined,
		customOptions,
	);
	assert.equal(skippedWithOptions, false);
	assert.deepEqual(capturedOptions, { overlay: true, overlayOptions: customOptions });

	const recorder = recordingTheme();
	const events: string[] = [];
	let resolveDone: ((result: undefined) => void) | undefined;
	const fakeView: OverlayView = {
		render: (width) => {
			events.push(`view-render:${width}`);
			return ["TOP", "body", "BOT"];
		},
		topBorder: (width) => {
			events.push(`top:${width}`);
			return "TOPB";
		},
		invalidate: () => {
			events.push("invalidate");
		},
		dispose: () => {
			events.push("dispose");
		},
		handleInput: (data) => {
			events.push(`input:${data}`);
		},
		handleMouse: (event) => {
			events.push(`mouse:${String((event as { type?: string }).type)}`);
			return { handled: true };
		},
	};
	let component: OverlayComponent | undefined;
	const tui = {
		terminal: { rows: 30 },
		requestRender: () => {
			events.push("render-request");
		},
	};
	const openedContext = {
		ui: {
			custom: async (
				factory: (
					tuiValue: unknown,
					theme: Theme,
					keybindings: unknown,
					done: (result: undefined) => void,
				) => OverlayComponent,
				options: { overlay?: boolean; overlayOptions?: unknown },
			) => {
				capturedOptions = options;
				component = factory(tui, recorder.theme, {}, (result: undefined) => {
					resolveDone = () => {
						events.push(`done:${String(result)}`);
					};
				});
			},
		},
	} as unknown as ExtensionContext;

	const opened = await showOverlayView(
		openedContext,
		(theme, done, getTerminalRows, actions) => {
			events.push("create");
			assert.equal(theme, recorder.theme);
			assert.equal(getTerminalRows(), 30);
			assert.equal(typeof done, "function");
			done(undefined);
			assert.deepEqual(Object.keys(actions), ["refresh"]);
			actions.refresh?.();
			return fakeView;
		},
		(theme) => {
			events.push("open");
			assert.equal(theme, recorder.theme);
		},
	);

	assert.equal(opened, true);
	assert.deepEqual(capturedOptions, { overlay: true, overlayOptions: FULLSCREEN_OVERLAY_OPTIONS });
	assert.deepEqual(events.slice(0, 3), ["open", "create", "render-request"]);
	assert.ok(component);

	events.length = 0;
	const rendered = component.render(50);
	assert.deepEqual(rendered, ["TOPB", "  body", "─".repeat(50)]);
	assert.deepEqual(events, ["view-render:46", "top:50"]);

	events.length = 0;
	component.invalidate();
	component.dispose();
	assert.deepEqual(events, ["invalidate", "dispose"]);

	events.length = 0;
	component.handleInput("x");
	assert.deepEqual(events, ["input:x", "render-request"]);

	events.length = 0;
	const mouseResult = component.handleMouse({ type: "click" });
	assert.deepEqual(mouseResult, { handled: true });
	assert.deepEqual(events, ["mouse:click"]);
	assert.equal(typeof resolveDone, "function");
	resolveDone?.(undefined);
	assert.deepEqual(events, ["mouse:click", "done:undefined"]);
});

test("section preview renders raw, referenced, diff, and sectioned content", () => {
	const calls: Array<{ readonly text: string; readonly span: unknown }> = [];
	const wrap = (text: string, span: unknown): string[] => {
		calls.push({ text, span });
		return text.split("\n");
	};

	assert.deepEqual(
		previewBodyLines(
			plainTheme(),
			{ text: "\nHeading\nbody", jsonSpan: { start: 10, end: 12 } },
			80,
			wrap,
			"heading:",
		),
		["body"],
	);
	assert.deepEqual(calls[0], { text: "body", span: { start: 1, end: 3 } });
	assert.deepEqual(previewBodyLines(plainTheme(), { text: "first\nsecond" }, 80, wrap, "other"), ["first", "second"]);
	assert.deepEqual(previewBodyLines(plainTheme(), { text: "\n\nalpha" }, 80, wrap), ["alpha"]);
	assert.deepEqual(previewBodyLines(plainTheme(), { text: "" }, 80, wrap), [""]);
	assert.deepEqual(calls.at(-1), { text: "", span: undefined });

	const recorder = recordingTheme();
	const referenced = previewBodyLines(
		recorder.theme,
		{
			text: "before\nEXT line\nafter",
			injectedReferences: [
				{
					start: 6,
					end: 15,
					source: { id: "ext", label: "src", native: false },
					tool: "tool1",
					attribution: "guess",
				},
			],
		},
		120,
		wrap,
	);
	assert.deepEqual(referenced, ["  before", "  EXT line\u00A0<-\u00A0src:tool1 (guess)", "  after"]);
	assert.ok(recorder.calls.some((call) => call.method === "fg" && call.color === "syntaxNumber"));
	assert.ok(recorder.calls.some((call) => call.method === "fg" && call.color === "borderMuted"));
	assert.ok(recorder.calls.some((call) => call.method === "fg" && call.color === "mdLink"));
	assert.ok(recorder.calls.some((call) => call.method === "fg" && call.color === "mdLinkUrl"));

	const leadingReference = previewBodyLines(
		plainTheme(),
		{
			text: "\nEXT line",
			injectedReferences: [{ start: 0, end: 9, source: { id: "ext", label: "src", native: false } }],
		},
		120,
		wrap,
	);
	assert.deepEqual(leadingReference, ["  EXT line\u00A0<-\u00A0src"]);

	assert.deepEqual(
		previewBodyLines(plainTheme(), { text: "sent text", forcedEdit: { text: "old text", sent: true } }, 80, wrap),
		["  - old text", "  + sent text"],
	);
	assert.deepEqual(
		previewBodyLines(
			plainTheme(),
			{ text: "ignored", textDiff: { base: "base text", request: "new text" } },
			80,
			wrap,
		),
		["  - base text", "  + new text"],
	);
	assert.deepEqual(
		previewBodyLines(plainTheme(), { text: "raw", textDiff: { base: "", request: "request" } }, 80, wrap),
		["raw"],
	);

	const sections = previewBodyLines(
		plainTheme(),
		{
			text: "all",
			sections: [
				{
					label: "First",
					text: "one",
					tokens: 1234,
					message: { userPrompt: 2 },
					diff: { added: 3, removed: 1 },
					attribution: "guess",
				},
				{
					label: "Second",
					text: "two\nmore",
					tokens: 0,
					diffOnly: true,
					toolDeclaration: true,
					dropped: true,
				},
			],
		},
		120,
		wrap,
	);
	assert.deepEqual(sections, [
		"  First · user prompt #2 · 1,234 tokens · +3 -1 (guess)",
		"    one",
		"",
		"",
		"  tool:Second · Dropped",
		"two",
		"more",
	]);

	const changed = previewBodyLines(
		plainTheme(),
		{
			text: "",
			sections: [
				{
					label: "payload",
					text: "",
					tokens: 2,
					changedLines: [
						{ type: "removed", text: "old" },
						{ type: "added", text: "new" },
					],
				},
			],
		},
		80,
		wrap,
	);
	assert.deepEqual(changed, ["  payload · 2 tokens", "  - old", "  + new"]);

	const sectionDiffs = previewBodyLines(
		plainTheme(),
		{
			text: "",
			sections: [
				{
					label: "forced",
					text: "sent",
					tokens: 1,
					forcedEdit: { text: "old", sent: true },
				},
				{
					label: "diff",
					text: "x",
					tokens: 1,
					textDiff: { base: "before", request: "after" },
				},
			],
		},
		80,
		wrap,
	);
	assert.ok(sectionDiffs.includes("  - old"));
	assert.ok(sectionDiffs.includes("  + sent"));
	assert.ok(sectionDiffs.includes("  - before"));
	assert.ok(sectionDiffs.includes("  + after"));

	const repeatedHeading = previewBodyLines(
		plainTheme(),
		{ text: "", sections: [{ label: "Available tools", text: "Available tools:\n- read", tokens: 1 }] },
		80,
		wrap,
	);
	assert.deepEqual(repeatedHeading, ["  Available tools · 1 tokens", "- read"]);

	const narrowHeader = previewBodyLines(
		plainTheme(),
		{ text: "", sections: [{ label: "A very long section label that wraps", text: "body", tokens: 7 }] },
		18,
		wrap,
	);
	assert.ok(narrowHeader.length > 2);
	assert.ok(narrowHeader.slice(0, -1).every((line) => line.startsWith("  ")));
	assert.ok(narrowHeader.slice(0, -1).every((line) => visibleWidth(line.trimEnd()) <= 20));
	assert.equal(narrowHeader.at(-1), "body");
});

test("section preview legend includes markers, notes, diff base, and collapse rules", () => {
	const ext = { id: "ext", label: "ext", native: false };
	assert.deepEqual(
		previewLegendLines(plainTheme(), [{ text: "" }], { width: 80, availableRows: 100, contentLineCount: 100 }),
		[],
	);

	const contents = [
		{
			text: "",
			injectedReferences: [{ start: 0, end: 1, source: ext, attribution: "guess" as const }],
		},
		{
			text: "",
			dropped: true,
			moved: true,
			change: "forced" as const,
			forcedEdit: { text: "", sent: false },
			requestOnly: true,
			diff: { added: 1, removed: 0 },
		},
	];
	const legend = previewLegendLines(
		plainTheme(),
		contents,
		{ width: 100, availableRows: 100, contentLineCount: 100 },
		["Facet note"],
		"captured-request",
	);
	const text = legend.join("\n");
	assert.ok(legend.length > 0);
	for (const keyword of ["Highlighted", "(guess)", "Dropped", "Moved", "Forced", "Request-Only", "+N", "-N"]) {
		assert.ok(text.includes(keyword), `legend should include ${keyword}`);
	}
	assert.ok(text.includes("compared with the captured request."));
	assert.ok(text.includes("Facet note"));
	assert.ok(text.indexOf("Highlighted") < text.indexOf("Dropped"));
	assert.ok(text.indexOf("Dropped") < text.indexOf("Request-Only"));

	assert.deepEqual(
		previewLegendLines(
			plainTheme(),
			[{ text: "", dropped: true }],
			{ width: 80, availableRows: 1, contentLineCount: 100 },
			["short"],
		),
		[],
	);

	const floorCollapsed = previewLegendLines(
		plainTheme(),
		[{ text: "" }],
		{ width: 80, availableRows: 24, contentLineCount: 100 },
		["short"],
	);
	assert.deepEqual(floorCollapsed, [], "a shorter preview that no longer fits in full collapses its legend");

	const floorFits = previewLegendLines(
		plainTheme(),
		[{ text: "" }],
		{ width: 80, availableRows: 25, contentLineCount: 100 },
		["short"],
	);
	assert.ok(floorFits.length > 0);

	const narrowLegend = previewLegendLines(plainTheme(), [{ text: "", dropped: true }], {
		width: 24,
		availableRows: 100,
		contentLineCount: 100,
	});
	assert.ok(narrowLegend.length > 1);
	assert.ok(narrowLegend.every((line) => visibleWidth(line) <= 24));
});
