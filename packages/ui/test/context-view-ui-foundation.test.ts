// Synthetic in-memory fixtures for the migrated context-view UI foundation.
// No file I/O, home paths, credentials, or network access are used.

import assert from "node:assert/strict";
import { test } from "node:test";

import type { Theme } from "@earendil-works/pi-coding-agent";

import {
	BlockNavigator,
	buildInjectionRows,
	buildUsageMap,
	type ContextUsageSnapshot,
	calculateViewport,
	capNoticeLines,
	collectItemsById,
	colorize,
	colorizeCategory,
	descriptionBlockRows,
	descriptionNoteLines,
	diffMarker,
	droppedMarker,
	emptyPreviewNote,
	expandJsonSpan,
	filterInjections,
	findingNotes,
	fitContextLine,
	fitHintRow,
	fitToTerminalHeight,
	forcedMarker,
	formatDiffAdded,
	formatDiffRemoved,
	framePadding,
	groupKey,
	hintRow,
	type InjectionItem,
	type InjectionSnapshot,
	type InjectionSource,
	injectionsNotes,
	ListNavigator,
	layoutPreviewBlocks,
	markerLegendLines,
	markerStatusField,
	movedMarker,
	normalizeTerminalRows,
	noteBulletLines,
	PreviewScroller,
	padFrame,
	partMarkers,
	payloadCheck,
	probingDisabledNote,
	requestOriginLabel,
	SnapshotStore,
	type SnapshotStore as SnapshotStoreType,
	shiftJsonSpan,
	splitSkillPreview,
	spreadLine,
	stateMarkers,
	thinkingNote,
	usageNote,
	wrapDescriptionLines,
} from "../src/context-view/index.ts";

function stripAnsi(text: string): string {
	return text.replaceAll(/\u001b\[[0-9;]*m/g, "");
}

function plainTheme(): Theme {
	return {
		appearance: "dark",
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		underline: (text: string) => text,
	} as unknown as Theme;
}

function coloredTheme(): Theme {
	return {
		appearance: "dark",
		fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
		bg: (color: string, text: string) => `<${color}>${text}</${color}>`,
		bold: (text: string) => text,
		underline: (text: string) => text,
	} as unknown as Theme;
}

const PI_SOURCE: InjectionSource = { id: "pi", label: "pi", native: true };
const EXT_SOURCE: InjectionSource = { id: "tool-source:ext", label: "ext", native: false };

function makeItem(
	overrides: Partial<InjectionItem> & Pick<InjectionItem, "id" | "kind" | "label" | "source" | "tokens">,
): InjectionItem {
	return {
		chars: overrides.tokens * 4,
		text: overrides.label,
		...overrides,
	};
}

function syntheticSnapshot(): InjectionSnapshot {
	const baseItem = makeItem({
		id: "base",
		kind: "base-prompt",
		source: PI_SOURCE,
		label: "Base Prompt",
		tokens: 100,
		diff: { added: 10, removed: 2 },
	});
	const childPrompt = makeItem({
		id: "read-child",
		kind: "tool",
		source: PI_SOURCE,
		label: "read prompt",
		tokens: 5,
	});
	const builtinTool = makeItem({
		id: "read",
		kind: "tool",
		source: PI_SOURCE,
		label: "read",
		tokens: 10,
		children: [childPrompt],
	});
	const forcedItem = makeItem({
		id: "forced-1",
		kind: "base-prompt",
		source: PI_SOURCE,
		label: "forced part",
		tokens: 0,
		change: "forced",
		forcedEdit: { text: "secret", sent: false },
		diffOnly: true,
		requestOnly: true,
	});
	const extTool = makeItem({
		id: "myTool",
		kind: "tool",
		source: EXT_SOURCE,
		label: "myTool",
		tokens: 20,
		diff: { added: 20, removed: 0 },
	});
	const payloadItem = makeItem({
		id: "payload-1",
		kind: "payload-change",
		source: EXT_SOURCE,
		label: "payload",
		tokens: 5,
	});
	const messageItem = makeItem({
		id: "msg-1",
		kind: "message",
		source: EXT_SOURCE,
		label: "messages",
		tokens: 30,
		requestOnly: true,
	});

	return {
		groups: [
			{
				source: PI_SOURCE,
				items: [baseItem, builtinTool, forcedItem],
				totalTokens: 110,
				diff: { added: 10, removed: 2 },
			},
			{ source: EXT_SOURCE, items: [extTool, payloadItem, messageItem], totalTokens: 55 },
		],
		totalTokens: 165,
	};
}

function usageFixture(overrides: Partial<ContextUsageSnapshot> = {}): ContextUsageSnapshot {
	return {
		computedAt: new Date(0),
		categories: [],
		estimatedTokens: 0,
		...overrides,
	};
}

test("SnapshotStore: keeps highest id, notifies every publish, preserves subscriptions on clear", () => {
	const store = new SnapshotStore();
	assert.equal(store.latest(), undefined);

	const seen: number[] = [];
	const unsubscribe = store.subscribe((snapshot) => seen.push(snapshot.id));

	const first = {
		id: 1,
		origin: "synthetic-probe" as const,
		leafId: null,
		changes: { conversation: [], system: [] },
		guard: { status: "pending" as const },
	};
	const third = {
		id: 3,
		origin: "real-turn" as const,
		leafId: "leaf-3",
		changes: { conversation: [], system: [] },
		guard: { status: "pending" as const },
	};
	const second = {
		id: 2,
		origin: "real-turn" as const,
		leafId: "leaf-2",
		changes: { conversation: [], system: [] },
		guard: { status: "pending" as const },
	};

	store.publish(first);
	assert.equal(store.latest(), first);
	store.publish(third);
	assert.equal(store.latest(), third);
	store.publish(second);
	assert.equal(store.latest(), third, "older publication does not replace the kept snapshot");
	assert.deepEqual(seen, [1, 3, 2], "every publication notifies, including older ids");

	const guardUpdate = {
		...third,
		guard: { status: "complete" as const, dispatch: { provider: "p", api: "a", model: "m" }, findings: [] },
	};
	store.publish(guardUpdate);
	assert.equal(store.latest(), guardUpdate, "same-id guard update replaces its own snapshot");
	assert.deepEqual(seen, [1, 3, 2, 3]);

	unsubscribe();
	store.publish({ ...first, id: 4 });
	assert.deepEqual(seen, [1, 3, 2, 3], "unsubscribe stops notifications");

	const afterClear: number[] = [];
	store.subscribe((snapshot) => afterClear.push(snapshot.id));
	store.clear();
	assert.equal(store.latest(), undefined, "clear drops the kept snapshot");
	store.publish({ ...first, id: 5 });
	assert.equal(store.latest()?.id, 5);
	assert.deepEqual(afterClear, [5], "clear keeps existing subscriptions");

	// Listener list is copied, so unsubscribing during notification is safe.
	const store2 = new SnapshotStore();
	let calls = 0;
	let stop: (() => void) | undefined;
	stop = store2.subscribe(() => {
		calls += 1;
		stop?.();
	});
	store2.subscribe(() => {
		calls += 1;
	});
	store2.publish(first);
	assert.equal(calls, 2);
	store2.publish(second);
	assert.equal(calls, 3);
});

test("SnapshotStore: type surface keeps tool declaration null removal semantics", () => {
	const snapshot: Parameters<SnapshotStoreType["publish"]>[0] = {
		id: 9,
		origin: "real-turn",
		leafId: null,
		changes: {
			conversation: [],
			system: [
				{ type: "tool", name: "read", declaration: { name: "read", description: "Read", extra: true } },
				{ type: "tool", name: "read", declaration: null },
			],
		},
		guard: { status: "pending" },
	};
	const store = new SnapshotStore();
	store.publish(snapshot);
	assert.equal(store.latest()?.changes.system[1]?.type, "tool");
});

test("color: palette overrides, placement precedence, theme tokens, and literal hex", () => {
	const overrides = new Map<string, string>([
		["context.category.system-prompt", "#112233"],
		["context.category.skills", "#AABBCC"],
		["context.map.context-files", "#445566"],
		["context.legend.context-files", "#778899"],
	]);
	const fakeTheme = {
		appearance: "dark",
		fg: (_color: string, text: string) => `FG:${text}`,
		style: (text: string, options: { fg?: unknown; bg?: unknown }) =>
			`STYLE:${JSON.stringify(options.fg ?? options.bg)}:${text}`,
		getPhysgoSlotColor: (slot: string) => overrides.get(slot),
	} as unknown as Theme;

	assert.equal(colorize(fakeTheme, "ctx:system-prompt", "S"), 'STYLE:"#112233":S');
	assert.equal(colorize(fakeTheme, "ctx:user-messages", "U"), "U", "no color mode: plain text without ANSI");
	assert.equal(
		colorizeCategory(fakeTheme, "ctx:context-files", "context-files", "C", "context.map"),
		'STYLE:"#445566":C',
	);
	assert.equal(
		colorizeCategory(fakeTheme, "ctx:context-files", "context-files", "C", "context.legend"),
		'STYLE:"#778899":C',
	);
	assert.equal(colorizeCategory(fakeTheme, "ctx:skills", "skills", "K", "context.map"), 'STYLE:"#AABBCC":K');
	assert.equal(colorizeCategory(fakeTheme, "#123456", "skills", "K2", "context.legend"), 'STYLE:"#AABBCC":K2');
	assert.equal(colorizeCategory(fakeTheme, "ctx:user-messages", "user-messages", "U", "context.map"), "U");
	assert.equal(colorizeCategory(fakeTheme, "accent", undefined, "T", "context.map"), "FG:T");
	assert.equal(colorize(fakeTheme, "accent", "A"), "FG:A", "theme token key delegates to theme.fg");

	const modeTheme = {
		appearance: "light",
		fg: (_color: string, text: string) => `FG:${text}`,
		style: (text: string, options: { fg?: unknown; bg?: unknown }) =>
			`STYLE:${JSON.stringify(options.fg ?? options.bg)}:${text}`,
		getPhysgoSlotColor: () => undefined,
		getColorMode: () => "truecolor",
	} as unknown as Theme;

	const paletteLight = colorize(modeTheme, "ctx:free-space", "F");
	assert.notEqual(paletteLight, "F");
	assert.ok(paletteLight.includes("F"));
	assert.match(paletteLight, /\u001b\[/);

	const legacyHex = colorize(modeTheme, "#abc", "H");
	assert.notEqual(legacyHex, "H");
	assert.ok(legacyHex.includes("H"));
	assert.match(legacyHex, /\u001b\[/);

	const longHex = colorize(modeTheme, "#123456", "X");
	assert.notEqual(longHex, "X");
	assert.ok(longHex.includes("X"));
	assert.match(longHex, /\u001b\[/);

	const paletteFallback = colorize(modeTheme, "ctx:user-messages", "U");
	assert.notEqual(paletteFallback, "U");
	assert.ok(paletteFallback.includes("U"));
	assert.match(paletteFallback, /\u001b\[/);
});

test("layout: viewport, height fitting, padding, width helpers, and key matching", () => {
	assert.deepEqual(calculateViewport(20, 24, 5, 2), { visibleCount: 16, showScroll: true });
	assert.deepEqual(calculateViewport(5, 24, 5, 2), { visibleCount: 17, showScroll: false });
	assert.deepEqual(calculateViewport(5, 1, 5, 5), { visibleCount: 1, showScroll: false });
	assert.deepEqual(calculateViewport(2, 1, 0, 0), { visibleCount: 1, showScroll: false });
	assert.deepEqual(calculateViewport(5, 2, 0, 0), { visibleCount: 1, showScroll: true });

	assert.deepEqual(fitToTerminalHeight(["a", "b", "c"], 5, "B"), ["a", "b", "c"]);
	assert.deepEqual(fitToTerminalHeight(["a", "b", "c"], 2, "B"), ["a", "B"]);
	assert.deepEqual(fitToTerminalHeight(["a", "b"], 1, "B"), ["B"]);

	assert.equal(framePadding(44), 2);
	assert.equal(framePadding(43), 0);
	assert.deepEqual(padFrame(["top", "body", "", "bottom"], 2, "TOP", "BOT"), ["TOP", "  body", "", "BOT"]);
	assert.deepEqual(padFrame(["top", "body"], 0, "TOP", "BOT"), ["top", "body"]);
	assert.deepEqual(padFrame(["only"], 2, "TOP", "BOT"), ["BOT"]);

	assert.equal(normalizeTerminalRows(Number.NaN), 24);
	assert.equal(normalizeTerminalRows(10.9), 10);
	assert.equal(normalizeTerminalRows(-3), 1);
	assert.equal(descriptionBlockRows([]), 0);
	assert.equal(descriptionBlockRows(["a", "b"]), 3);
});

test("layout: fitContextLine, spreadLine, wrapDescriptionLines, capNoticeLines, and fitHintRow", () => {
	const theme = plainTheme();

	assert.equal(stripAnsi(fitContextLine("abcdef", 4)), "abc…");
	assert.equal(fitContextLine("abc", 4), "abc");

	assert.equal(spreadLine("L", "R", 5), "L   R");
	assert.equal(stripAnsi(spreadLine("abcdef", "R", 6)), "ab… R");

	const wrapped = wrapDescriptionLines(theme, "alpha beta gamma", "dim", 10);
	assert.ok(wrapped.length > 1);
	assert.ok(wrapped.every((line) => line.length <= 10));
	assert.equal(wrapped.join(" ").replaceAll(/\s+/g, " ").trim(), "alpha beta gamma");

	const indented = wrapDescriptionLines(theme, "one two three", "dim", 10, ">>");
	assert.ok(indented.every((line) => line.length <= 10));
	assert.ok(indented.every((line) => line.startsWith(">>")));
	assert.deepEqual(wrapDescriptionLines(theme, "", "dim", 5), [""]);

	const noticeCalls: string[] = [];
	const capped = capNoticeLines([["a", "b"], ["c", "d"], ["e"]], 4, (notice) => {
		noticeCalls.push(notice);
		return [notice];
	});
	assert.deepEqual(capped, ["a", "b", "c", "… +2 more"]);
	assert.deepEqual(noticeCalls, ["… +2 more"]);
	assert.deepEqual(
		capNoticeLines([["a"], ["b"]], 5, (notice) => [notice]),
		["a", "b"],
	);

	const hints = [
		["a", "alpha"],
		["b", "beta"],
		["o", "optional", true],
	] as const;
	assert.equal(hintRow(theme, hints), "a alpha · b beta · o optional");

	const modeHint = [["k", { modes: ["name", "content"], active: "name", suffix: "unit" }]] as const;
	assert.equal(hintRow(theme, modeHint), "k name/content unit");

	const right = { key: "r", description: "right", detail: "val" };
	const full = hintRow(theme, hints);
	const wide = fitHintRow(theme, hints, 40, right);
	assert.equal(wide, spreadLine(full, "r right", 40), "right detail drops before the whole right hint");
	const medium = fitHintRow(theme, hints, 35, right);
	assert.equal(medium, full, "right hint drops whole when its shortest form does not fit");
	const narrow = fitHintRow(theme, hints, 25);
	assert.equal(narrow, "a alpha · b beta", "optional hint drops before required truncation");
	const tiny = fitHintRow(theme, hints, 12);
	assert.equal(tiny, fitContextLine("a alpha · b beta", 12));
	assert.equal(fitHintRow(theme, hints, 100, right), spreadLine(full, "r right: val", 100));
});

test("markers: diff formatting, markers, state, legends, and status fields", () => {
	const theme = plainTheme();
	const colors = coloredTheme();

	assert.equal(formatDiffAdded(12345), "+12,345");
	assert.equal(formatDiffRemoved(9876), "-9,876");
	assert.equal(diffMarker(theme, undefined), "");
	assert.equal(diffMarker(theme, { added: 0, removed: 0 }), "");
	assert.equal(diffMarker(theme, { added: 1000, removed: 0 }), " · +1,000");
	assert.equal(diffMarker(theme, { added: 1000, removed: 5 }), " · +1,000 -5");
	assert.equal(
		diffMarker(colors, { added: 1000, removed: 5 }),
		"<dim> · </dim><toolDiffAdded>+1,000</toolDiffAdded> <toolDiffRemoved>-5</toolDiffRemoved>",
	);

	assert.equal(droppedMarker(colors), "<dim> · </dim><toolDiffRemoved>Dropped</toolDiffRemoved>");
	assert.equal(movedMarker(colors), "<dim> · </dim><warning>Moved</warning>");
	assert.equal(forcedMarker(colors), "<dim> · </dim><warning>Forced</warning>");
	assert.equal(colors.fg("dim", "x"), "<dim>x</dim>");
	assert.equal(theme.fg("dim", "x"), "x");

	assert.equal(
		partMarkers({
			dropped: true,
			countedInSystemPrompt: true,
			moved: true,
			change: "forced",
			forcedEdit: { sent: true },
			diff: { added: 1, removed: 2 },
			requestOnly: true,
		}).join(","),
		"dropped,counted-in-system-prompt,moved,forced,forced-edit,diff,request-only",
	);
	assert.deepEqual(partMarkers({}), []);
	assert.deepEqual(partMarkers({ diff: { added: 0, removed: 0 } }), []);

	assert.equal(
		stateMarkers(theme, { countedInSystemPrompt: true, forcedEdit: { sent: false }, requestOnly: true }),
		" · Counted in System Prompt · Forced · Request-Only",
	);
	assert.equal(stateMarkers(theme, { dropped: true, moved: true }), " · Dropped");
	assert.equal(stateMarkers(theme, { moved: true }), " · Moved");
	assert.equal(stateMarkers(theme, {}), "");

	const legend = markerLegendLines(theme, ["request-only", "diff", "guess", "diff"], 120, "captured-request");
	assert.equal(legend.length, 3, "duplicate markers collapse and order is fixed");
	assert.ok(legend[0].startsWith("- (guess)"));
	assert.ok(legend[1].includes("Tokens added or removed, compared with the captured request."));
	assert.ok(legend[2].includes("Request-Only"));
	const narrowLegend = markerLegendLines(theme, ["dropped", "diff"], 30);
	assert.ok(narrowLegend.every((line) => line.length <= 30));
	assert.equal(
		markerStatusField(theme, "forced-edit-unsent"),
		"Forced: a forced prompt replaced this part’s request edit; Pi sent nothing",
	);
	assert.equal(
		markerStatusField(colors, "dropped"),
		"<toolDiffRemoved>Dropped</toolDiffRemoved><dim>: a custom system prompt replaced this part; counted nowhere</dim>",
	);

	const bullets = noteBulletLines(theme, "hello world", 8);
	assert.equal(bullets.length, 2);
	assert.equal(bullets[0], "- hello");
	assert.equal(bullets[1], "  world");
});

test("notes: payload check states, injection notes, sanitization, and description wrapping", () => {
	const theme = plainTheme();

	assert.equal(payloadCheck(undefined), undefined);
	assert.equal(
		payloadCheck({ status: "complete", dispatch: { provider: "p", api: "a", model: "m" }, findings: [] }),
		undefined,
	);
	assert.equal(payloadCheck({ status: "pending" }), "pending");
	assert.equal(payloadCheck({ status: "incomplete", reason: "no capture" }), "unchecked");
	assert.equal(payloadCheck({ status: "incomplete", reason: "no capture", findings: [] }), "partial");

	assert.equal(requestOriginLabel(), "[Latest Request]");
	assert.equal(requestOriginLabel(true), "[Request Probe]");

	const basic = injectionsNotes(theme, { items: [] });
	assert.deepEqual(basic, [{ kind: "overview", text: "Injections into the model context, with token estimates." }]);

	const notes = injectionsNotes(theme, {
		requestMissing: true,
		probingDisabled: true,
		probe: true,
		guard: { status: "incomplete", reason: "bad\u0007reason\nline" },
		hiddenTools: ["zeta", "alpha\u0007"],
		items: [makeItem({ id: "p", kind: "payload-change", source: EXT_SOURCE, label: "payload", tokens: 1 })],
	});
	assert.deepEqual(
		notes.map((note) => note.kind),
		["overview", "request-missing", "probing-disabled", "probe", "payload-check", "hidden-tools", "payload-changes"],
	);
	assert.equal(
		notes.find((note) => note.kind === "request-missing")?.text,
		"No request is observed yet. Request-only injections are not visible before the first prompt.",
	);
	assert.equal(
		notes.find((note) => note.kind === "probing-disabled")?.text,
		"Request probing is disabled. Request-only injections may be missing before the first prompt.",
	);
	assert.equal(
		notes.find((note) => note.kind === "probe")?.text,
		"Captured by a request probe with an empty prompt. Prompt-dependent injections may be missing.",
	);
	assert.equal(
		notes.find((note) => note.kind === "payload-check")?.text,
		"Payload changes were not checked: badreason line",
	);
	assert.equal(notes.find((note) => note.kind === "hidden-tools")?.text, "2 tools hidden by pi: alpha, zeta.");
	assert.equal(
		notes.find((note) => note.kind === "payload-changes")?.text,
		"Payload changes appear only in the provider payload. Their sources are unknown.",
	);

	const pending = injectionsNotes(theme, { guard: { status: "pending" }, items: [] });
	assert.equal(
		pending.find((note) => note.kind === "payload-check")?.text,
		"Payload changes are not checked yet: the comparison is pending.",
	);
	const partial = injectionsNotes(theme, {
		guard: { status: "incomplete", reason: "timeout", findings: [] },
		hiddenTools: ["only"],
		items: [],
	});
	assert.equal(
		partial.find((note) => note.kind === "payload-check")?.text,
		"Payload changes were checked only in part: timeout",
	);
	assert.equal(partial.find((note) => note.kind === "hidden-tools")?.text, "1 tool hidden by pi: only.");
	assert.deepEqual(findingNotes([]), []);
	assert.deepEqual(probingDisabledNote(theme).kind, "probing-disabled");
	assert.equal(usageNote().kind, "overview");
	assert.equal(thinkingNote().kind, "thinking");
	assert.equal(emptyPreviewNote().kind, "empty");

	const overviewLines = descriptionNoteLines(theme, usageNote(), 30);
	assert.ok(overviewLines.length > 1);
	assert.ok(overviewLines.every((line) => line.length <= 30));
	assert.ok(overviewLines.every((line) => !line.startsWith("- ")));
	const bulletLines = descriptionNoteLines(
		theme,
		{ kind: "payload-check", text: "a long payload note that wraps" },
		20,
	);
	assert.ok(bulletLines.length > 1);
	assert.ok(bulletLines[0].startsWith("- "));
	assert.ok(bulletLines.every((line) => line.length <= 20));
});

test("json-preview: expand, shift, and truncation fallbacks", () => {
	const text = 'prefix {"a":1} suffix';
	const span = { start: 7, end: 14 };
	assert.equal(expandJsonSpan(text, span), 'prefix {\n  "a": 1\n} suffix');
	assert.equal(expandJsonSpan(text, undefined), text);
	assert.equal(expandJsonSpan("prefix {bad} suffix", { start: 7, end: 12 }), "prefix {bad} suffix");
	assert.equal(expandJsonSpan(text, { start: 100, end: 200 }), text);

	assert.deepEqual(shiftJsonSpan(span, 0), span);
	assert.equal(shiftJsonSpan(undefined, 3), undefined);
	assert.deepEqual(shiftJsonSpan(span, 4), { start: 3, end: 10 });
	assert.deepEqual(shiftJsonSpan(span, 7), { start: 0, end: 7 });
	assert.equal(shiftJsonSpan(span, 8), undefined);
});

test("usage-map: proportional cells, partial fills, buffer, and overflow", () => {
	assert.equal(buildUsageMap(usageFixture(), 10, 1), undefined);
	assert.equal(buildUsageMap(usageFixture({ reported: { contextWindow: 0 } }), 10, 1), undefined);
	assert.equal(buildUsageMap(usageFixture({ reported: { contextWindow: Number.NaN } }), 10, 1), undefined);
	assert.equal(buildUsageMap(usageFixture({ reported: { contextWindow: 100 } }), 0, 1), undefined);
	assert.equal(buildUsageMap(usageFixture({ reported: { contextWindow: 100 } }), 10, 0), undefined);

	const proportional = buildUsageMap(
		usageFixture({
			reported: { contextWindow: 1000 },
			categories: [
				{ id: "system", label: "System", tokens: 300 },
				{ id: "user", label: "User", tokens: 200 },
			],
			estimatedTokens: 500,
			autoCompactReserveTokens: 100,
		}),
		10,
		1,
	);
	assert.ok(proportional);
	assert.equal(proportional.columns, 10);
	assert.equal(proportional.rows, 1);
	assert.equal(proportional.blockTokens, 100);
	assert.deepEqual(
		proportional.cells.map((cell) => `${cell.categoryId ?? cell.fill}${cell.overflow ? "!" : ""}`),
		["system", "system", "system", "user", "user", "free", "free", "free", "free", "buffer"],
	);

	const partial = buildUsageMap(
		usageFixture({
			reported: { contextWindow: 100 },
			categories: [{ id: "half", label: "Half", tokens: 50 }],
			estimatedTokens: 50,
		}),
		3,
		1,
	);
	assert.ok(partial);
	assert.deepEqual(
		partial.cells.map((cell) => `${cell.categoryId ?? "-"}:${cell.fill}`),
		["half:full", "half:partial", "-:free"],
	);

	const overflow = buildUsageMap(
		usageFixture({
			reported: { contextWindow: 100 },
			categories: [{ id: "big", label: "Big", tokens: 200 }],
			estimatedTokens: 200,
			autoCompactReserveTokens: 500,
		}),
		4,
		1,
	);
	assert.ok(overflow);
	assert.equal(overflow.blockTokens, 50);
	assert.deepEqual(
		overflow.cells.map((cell) => `${cell.categoryId ?? cell.fill}:${cell.fill}:${cell.overflow === true}`),
		["big:full:false", "big:full:false", "big:full:true", "big:full:true"],
	);

	const empty = buildUsageMap(usageFixture({ reported: { contextWindow: 100 } }), 2, 2);
	assert.ok(empty);
	assert.equal(empty.cells.length, 4);
	assert.ok(empty.cells.every((cell) => cell.fill === "free"));
});

test("usage-preview: block layout and navigator scrolling", () => {
	const layout = layoutPreviewBlocks([2, 1, 0]);
	assert.deepEqual(layout.extents, [
		{ start: 0, height: 2 },
		{ start: 3, height: 1 },
		{ start: 5, height: 0 },
	]);
	assert.deepEqual(layout.lines, [
		{ blockIndex: 0, lineIndex: 0 },
		{ blockIndex: 0, lineIndex: 1 },
		undefined,
		{ blockIndex: 1, lineIndex: 0 },
		undefined,
	]);

	const navigator = new BlockNavigator();
	navigator.setExtent(layoutPreviewBlocks([2, 5, 2]), 3);
	assert.equal(navigator.blockCount, 3);
	assert.equal(navigator.selected, 0);
	assert.equal(navigator.offset, 0);
	assert.equal(navigator.maxOffset, 8);

	assert.equal(navigator.stepForward(), true);
	assert.equal(navigator.selected, 1);
	assert.equal(navigator.offset, 3, "oversized block exposes its top edge");
	assert.equal(navigator.stepForward(), true);
	assert.equal(navigator.offset, 4, "oversized block scrolls line by line");
	assert.equal(navigator.stepForward(), true);
	assert.equal(navigator.offset, 5);
	assert.equal(navigator.stepForward(), true);
	assert.equal(navigator.selected, 2);
	assert.equal(navigator.offset, 8);
	assert.equal(navigator.stepForward(), false, "cannot step past the last block");

	assert.equal(navigator.stepBack(), true);
	assert.equal(navigator.selected, 1);
	assert.equal(navigator.offset, 5, "stepping back into an oversized block exposes its bottom edge");
	assert.equal(navigator.stepBack(), true);
	assert.equal(navigator.offset, 4);
	assert.equal(navigator.stepBack(), true);
	assert.equal(navigator.offset, 3);
	assert.equal(navigator.stepBack(), true);
	assert.equal(navigator.selected, 0);
	assert.equal(navigator.offset, 0);

	assert.equal(navigator.select(2), true);
	assert.equal(navigator.select(2), false);
	assert.equal(navigator.select(-1), false);
	assert.equal(navigator.select(99), false);
	assert.equal(navigator.selected, 2);
	assert.equal(navigator.moveToFirst(), true);
	assert.equal(navigator.selected, 0);
	assert.equal(navigator.offset, 0);
	assert.equal(navigator.moveToLast(), true);
	assert.equal(navigator.selected, 2);
	assert.equal(navigator.offset, 8);

	navigator.reset();
	assert.equal(navigator.selected, 0);
	assert.equal(navigator.offset, 0);

	const pager = new BlockNavigator();
	pager.setExtent(layoutPreviewBlocks([3, 3, 3]), 4);
	assert.equal(pager.maxOffset, 7);
	assert.equal(pager.page(1), true);
	assert.equal(pager.selected, 1);
	assert.equal(pager.offset, 4);
	assert.equal(pager.page(-1), true);
	assert.equal(pager.selected, 0);
	assert.equal(pager.offset, 0);
	assert.equal(pager.page(-1), false);
	assert.equal(pager.page(1), true);
	assert.equal(pager.selected, 1);
	assert.equal(pager.offset, 4);

	pager.setExtent(layoutPreviewBlocks([1, 1]), 4);
	assert.equal(pager.blockCount, 2);
	assert.equal(pager.selected, 1);
	assert.equal(pager.offset, 0, "shrinking geometry clamps offset and selection");
});

test("skill-preview: recognizes complete wrappers and preserves malformed text", () => {
	assert.deepEqual(splitSkillPreview("plain text"), [{ type: "text", text: "plain text" }]);
	assert.deepEqual(splitSkillPreview(""), []);

	const wrapped = 'before\n<skill name="foo" location="/tmp/foo">\nbody\n</skill>\nafter';
	assert.deepEqual(splitSkillPreview(wrapped), [
		{ type: "text", text: "before\n" },
		{ type: "skill", name: "foo" },
		{ type: "text", text: "\nafter" },
	]);

	const unclosedThenComplete = '<skill name="broken">\nno close\n<skill name="ok">\nbody\n</skill>';
	const segments = splitSkillPreview(unclosedThenComplete);
	assert.ok(segments.some((segment) => segment.type === "skill" && segment.name === "ok"));

	const nested = '<skill name="outer">\n<skill name="inner">\nbody\n</skill>';
	const nestedSegments = splitSkillPreview(nested);
	assert.ok(nestedSegments.some((segment) => segment.type === "skill" && segment.name === "inner"));
	assert.ok(!nestedSegments.some((segment) => segment.type === "skill" && segment.name === "outer"));

	const malformedBoundary = '<skill broken>\n<skill name="ok">\nbody\n</skill>';
	assert.ok(splitSkillPreview(malformedBoundary).some((segment) => segment.type === "skill" && segment.name === "ok"));
});

test("injections-model: item lookup, filtering, rows, scopes, and navigation", () => {
	const snapshot = syntheticSnapshot();

	const byId = collectItemsById(snapshot);
	assert.deepEqual([...byId.keys()], ["base", "read", "read-child", "forced-1", "myTool", "payload-1", "msg-1"]);
	assert.equal(byId.get("read-child")?.label, "read prompt");
	assert.equal(groupKey(snapshot.groups[1]), "source:tool-source:ext");

	const nameFilter = filterInjections(snapshot, {
		mode: "name",
		nameMatches: (label) => label.includes("my"),
		contentMatches: () => false,
	});
	assert.deepEqual([...nameFilter.matched], ["myTool"]);
	assert.deepEqual([...nameFilter.kept].sort(), ["myTool", "source:tool-source:ext"]);

	const groupNameFilter = filterInjections(snapshot, {
		mode: "name",
		nameMatches: (label) => label.includes("pi"),
		contentMatches: () => false,
	});
	assert.deepEqual([...groupNameFilter.matched], ["source:pi"]);
	assert.ok(groupNameFilter.kept.has("read-child"), "matching group keeps its whole subtree");

	const contentFilter = filterInjections(snapshot, {
		mode: "content",
		nameMatches: () => false,
		contentMatches: (item) => item.id === "read-child" || item.id === "payload-1",
	});
	assert.deepEqual([...contentFilter.matched].sort(), ["payload-1", "read-child"]);
	assert.ok(contentFilter.kept.has("read"), "parent of a matching child is kept as context");
	assert.ok(contentFilter.kept.has("read-child"));
	assert.ok(contentFilter.kept.has("payload-1"));
	assert.ok(!contentFilter.kept.has("base"));

	const parentContentFilter = filterInjections(snapshot, {
		mode: "content",
		nameMatches: () => false,
		contentMatches: (item) => item.id === "read",
	});
	assert.deepEqual([...parentContentFilter.kept].sort(), ["read", "source:pi"]);
	assert.deepEqual([...parentContentFilter.matched], ["read"]);

	const rows = buildInjectionRows(snapshot);
	assert.equal(rows.length, 11);
	const [
		piGroup,
		baseRow,
		toolRow,
		childRow,
		forcedRow,
		extGroup,
		extToolRow,
		payloadRow,
		messageRow,
		separator,
		total,
	] = rows;
	assert.equal(piGroup.kind, "group");
	assert.equal(piGroup.label, "pi");
	assert.equal(piGroup.groupKey, "source:pi");
	assert.equal(piGroup.tokens, 110);
	assert.equal(piGroup.scope, "saved");
	assert.deepEqual(piGroup.diff, { added: 10, removed: 2 });

	assert.equal(baseRow.kind, "item");
	assert.equal(baseRow.itemId, "base");
	assert.equal(baseRow.depth, 1);
	assert.equal(baseRow.isLast, false);
	assert.equal(baseRow.scope, "saved");
	assert.deepEqual(baseRow.editors, [{ type: "unknown" }]);

	assert.equal(toolRow.kind, "item");
	assert.equal(toolRow.itemId, "read");
	assert.equal(toolRow.labelPrefix, undefined, "native tool rows have no prefix");
	assert.equal(toolRow.scope, undefined);
	assert.equal(childRow.kind, "item");
	assert.equal(childRow.itemId, "read-child");
	assert.equal(childRow.depth, 2);
	assert.equal(childRow.isLast, true);
	assert.equal(childRow.parentContinues, true);

	assert.equal(forcedRow.kind, "item");
	assert.equal(forcedRow.itemId, "forced-1");
	assert.equal(forcedRow.scope, "request");
	assert.deepEqual(forcedRow.forcedEdit, { sent: false });
	assert.equal(forcedRow.diffOnly, true);

	assert.equal(extGroup.kind, "group");
	assert.equal(extGroup.scope, "partly");
	assert.equal(extToolRow.kind, "item");
	assert.equal(extToolRow.labelPrefix, "tool:");
	assert.equal(extToolRow.scope, "saved");
	assert.equal(payloadRow.kind, "item");
	assert.equal(payloadRow.scope, "payload");
	assert.equal(messageRow.kind, "item");
	assert.equal(messageRow.scope, "request");
	assert.equal(separator.kind, "separator");
	assert.deepEqual(separator, { kind: "separator", label: "", tokens: 0, depth: 0 });
	assert.equal(total.kind, "total");
	assert.equal(total.label, "TOTAL (Prompt, Tools, Injections)");
	assert.equal(total.tokens, 165);

	const filteredRows = buildInjectionRows(snapshot, nameFilter);
	assert.equal(filteredRows.length, 4);
	assert.equal(filteredRows[0].kind, "group");
	assert.equal(filteredRows[0].matched, false);
	assert.equal(filteredRows[1].kind, "item");
	assert.equal(filteredRows[1].itemId, "myTool");
	assert.equal(filteredRows[1].matched, true);
	assert.equal(filteredRows[2].kind, "separator");
	assert.equal(filteredRows[3].kind, "total");

	const navigator = new ListNavigator(5, 3, 4);
	assert.equal(navigator.selected, 0);
	assert.equal(navigator.selectedOrdinal, 0);
	assert.equal(navigator.selectableCount, 4);
	assert.equal(navigator.offset, 0);
	assert.equal(navigator.windowSize, 3);
	assert.equal(navigator.visibleEnd, 3);
	assert.equal(navigator.hasOverflow, true);

	assert.equal(navigator.moveTo(3), true);
	assert.equal(navigator.selected, 3);
	assert.equal(navigator.offset, 2, "last selectable row reveals trailing summary");
	assert.equal(navigator.visibleEnd, 5);
	assert.equal(navigator.moveTo(4), false, "selection is clamped to selectable rows");
	assert.equal(navigator.moveBy(1), false);
	assert.equal(navigator.moveTo(-1), true);
	assert.equal(navigator.selected, 0);
	assert.equal(navigator.offset, 0);
	assert.equal(navigator.page(1), true);
	assert.equal(navigator.selected, 2);
	assert.equal(navigator.offset, 0);
	assert.equal(navigator.page(1), true);
	assert.equal(navigator.selected, 3);
	assert.equal(navigator.offset, 2);
	assert.equal(navigator.page(-1), true);
	assert.equal(navigator.selected, 1);
	assert.equal(navigator.offset, 1);
	navigator.setVisibleCount(1);
	assert.equal(navigator.windowSize, 1);
	assert.equal(navigator.visibleEnd, 2);

	const emptyNavigator = new ListNavigator(0, 3, 0);
	assert.equal(emptyNavigator.selectableCount, 0);
	assert.equal(emptyNavigator.windowSize, 0);
	assert.equal(emptyNavigator.moveTo(0), false);

	const scroller = new PreviewScroller();
	scroller.setExtent(10, 3);
	assert.equal(scroller.offset, 0);
	assert.equal(scroller.windowSize, 3);
	assert.equal(scroller.visibleEnd, 3);
	assert.equal(scroller.hasOverflow, true);
	assert.equal(scroller.maxOffset, 7);
	assert.equal(scroller.scrollBy(2), true);
	assert.equal(scroller.offset, 2);
	assert.equal(scroller.scrollBy(0), false);
	assert.equal(scroller.scrollTo(100), true);
	assert.equal(scroller.offset, 7);
	assert.equal(scroller.scrollTo(7), false);
	assert.equal(scroller.page(-1), true);
	assert.equal(scroller.offset, 5);
	assert.equal(scroller.page(1), true);
	assert.equal(scroller.offset, 7);
	assert.equal(scroller.reveal(4, 1), true);
	assert.equal(scroller.offset, 3);
	assert.equal(scroller.reveal(4, 1), false);
	assert.equal(scroller.reveal(0, 2), true);
	assert.equal(scroller.offset, 0);
	scroller.scrollTo(7);
	scroller.setExtent(5, 3);
	assert.equal(scroller.maxOffset, 2);
	assert.equal(scroller.offset, 2);
	scroller.reset();
	assert.equal(scroller.offset, 0);
});
