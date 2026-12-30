// Synthetic in-memory tests for the migrated context-view Usage UI modules.
// No real clipboard, timers, filesystem, home, or network access is used.

import assert from "node:assert/strict";
import { test } from "node:test";

import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { type OverlayOptions, visibleWidth } from "@earendil-works/pi-tui";

import {
	bufferTokens,
	buildCategoryLegendRows,
	type ContextUsageSnapshot,
	DEFAULT_CATEGORY_COLORS,
	DEFAULT_MAP_SIZE,
	FULLSCREEN_OVERLAY_OPTIONS,
	formatPercent,
	formatTokens,
	freeSpaceTokens,
	overflowTokens,
	renderUsageSidebar,
	showUsageCategoryView,
	showUsageView,
	type UsageCategoryOverlayControls,
	type UsageSidebarCategory,
	UsageView,
	usageEntryHeader,
	usageEntryLines,
	usageSidebarCategories,
	usageSummary,
} from "../src/context-view/index.ts";

const ESC = "\x1b";
const ENTER = "\r";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
const HOME = "\x1b[H";
const END = "\x1b[F";

interface FakeTheme {
	readonly theme: Theme;
}

function plainTheme(): FakeTheme {
	const theme = {
		appearance: "dark",
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		underline: (text: string) => text,
		inverse: (text: string) => text,
		style: (text: string, _options: { fg?: unknown; bg?: unknown }) => text,
		getPhysgoSlotColor: (_slot: string) => undefined,
	};

	return { theme: theme as unknown as Theme };
}

function recordingTheme(slotOverrides: ReadonlyMap<string, string> = new Map()): FakeTheme {
	const theme = {
		appearance: "dark",
		fg: (color: string, text: string) => `FG:${color}:${text}`,
		bg: (color: string, text: string) => `BG:${color}:${text}`,
		bold: (text: string) => `B:${text}`,
		underline: (text: string) => `U:${text}`,
		inverse: (text: string) => `I:${text}`,
		style: (text: string, options: { fg?: unknown; bg?: unknown }) =>
			`ST:${JSON.stringify(options.fg ?? options.bg)}:${text}`,
		getPhysgoSlotColor: (slot: string) => slotOverrides.get(slot),
	};

	return { theme: theme as unknown as Theme };
}

function uniqueEntryText(tag: string): string {
	const middle = Array.from({ length: 14 }, (_, index) => `${tag} body ${index + 1} lorem ipsum dolor`).join("\n");
	return `${tag} NEEDLE start\n${middle}\n${tag} NEEDLE tail`;
}

function dashboardUsage(overrides: Partial<ContextUsageSnapshot> = {}): ContextUsageSnapshot {
	return {
		computedAt: new Date(0),
		modelLabel: "test-model",
		reported: { contextWindow: 128000, tokens: 12000, percent: 9.4 },
		categories: [
			{
				id: "system-prompt",
				label: "System Prompt",
				tokens: 12000,
				entries: [{ breadcrumb: ["system"], tokens: 12000, text: "hello from system prompt" }],
			},
			{
				id: "user-messages",
				label: "User Messages",
				tokens: 5000,
				entries: [
					{ timestamp: 1000, breadcrumb: ["user", "first"], tokens: 1000, text: uniqueEntryText("first") },
					{ timestamp: 2000, breadcrumb: ["assistant", "second"], tokens: 2000, text: uniqueEntryText("second") },
					{ timestamp: 3000, breadcrumb: ["user", "third"], tokens: 2000, text: uniqueEntryText("third") },
				],
			},
			{
				id: "tool-output",
				label: "Tool Output",
				tokens: 12000,
				children: [
					{ id: "read", label: "read", tokens: 10000 },
					{ id: "bash", label: "bash", tokens: 2000 },
				],
			},
		],
		estimatedTokens: 29000,
		autoCompactReserveTokens: 16384,
		...overrides,
	};
}

function sidebarUsageFixture(): ContextUsageSnapshot {
	return {
		computedAt: new Date(0),
		modelLabel: "test-model",
		reported: { contextWindow: 128000, tokens: 12000, percent: 9.4 },
		categories: [
			{ id: "system-prompt", label: "System Prompt", tokens: 8000 },
			{ id: "user-messages", label: "User Messages", tokens: 4000 },
			{ id: "assistant-messages", label: "Assistant Messages", tokens: 60000 },
			{
				id: "tool-output",
				label: "Tool Output",
				tokens: 12000,
				children: [
					{ id: "read", label: "read", tokens: 10000 },
					{ id: "bash", label: "bash", tokens: 2000 },
				],
			},
		],
		estimatedTokens: 84000,
		autoCompactReserveTokens: 16384,
	};
}

function usageInput(usage: ContextUsageSnapshot, probingDisabled = false, notices?: readonly string[]) {
	return {
		usage,
		categoryColors: DEFAULT_CATEGORY_COLORS,
		mapSize: DEFAULT_MAP_SIZE,
		probingDisabled,
		notices,
	};
}

/** Selected dashboard row: the arrow-marked legend row, or an empty string when none exists. */
function selectedRow(lines: readonly string[]): string {
	return lines.find((line) => line.includes("→")) ?? "";
}

test("UsageView renders dashboard content and keeps z/p/i keys inert", () => {
	const { theme } = plainTheme();
	const view = new UsageView(
		theme,
		usageInput(dashboardUsage(), true, ["legacy config warning"]),
		() => {},
		() => 36,
	);

	const lines = view.render(120);
	const text = lines.join("\n");
	assert.match(text, /Context Usage/);
	assert.match(text, /Category:/);
	assert.match(text, /System Prompt/);
	assert.match(text, /User Messages/);
	assert.match(text, /Tool Output/);
	assert.match(text, /read/);
	assert.match(text, /bash/);
	assert.match(text, /[■◧⛝⛶▦]/, "map cells render with fixed Square glyphs");
	assert.match(text, /Estimated context for the next model request/);
	assert.match(text, /Request probing/);
	assert.match(text, /legacy config warning/);
	assert.match(text, /Enter/);
	assert.match(text, /Preview/);

	for (const key of ["z", "p", "i"]) {
		view.handleInput(key);
		assert.deepEqual(view.render(120), lines, `${key} key must be inert`);
	}

	view.dispose();
});

test("UsageView navigates categories, previews content, toggles standalone previews, and closes", () => {
	const { theme } = plainTheme();
	const input = usageInput(dashboardUsage());
	let doneCount = 0;
	const view = new UsageView(
		theme,
		input,
		() => {
			doneCount++;
		},
		() => 36,
	);

	const initial = view.render(120);
	assert.match(selectedRow(initial), /System Prompt/);

	view.handleInput(DOWN);
	assert.match(selectedRow(view.render(120)), /User Messages/);
	view.handleInput(DOWN);
	assert.match(selectedRow(view.render(120)), /Tool Output/);
	view.handleInput(DOWN);
	assert.match(selectedRow(view.render(120)), /\bread\b/);
	view.handleInput(DOWN);
	assert.match(selectedRow(view.render(120)), /\bbash\b/);
	view.handleInput(UP);
	assert.match(selectedRow(view.render(120)), /\bread\b/);
	view.handleInput(HOME);
	assert.match(selectedRow(view.render(120)), /System Prompt/);
	view.handleInput(END);
	assert.match(selectedRow(view.render(120)), /\bbash\b/);
	view.handleInput(PAGE_UP);
	assert.match(selectedRow(view.render(120)), /System Prompt/);
	view.handleInput(PAGE_DOWN);
	assert.match(selectedRow(view.render(120)), /\bbash\b/);
	view.handleInput(HOME);
	assert.match(selectedRow(view.render(120)), /System Prompt/);

	// Enter opens the single-entry category directly in the full-content view.
	view.handleInput(ENTER);
	const preview = view.render(120).join("\n");
	assert.match(preview, /hello from system prompt/);
	assert.match(preview, /System Prompt/);
	assert.doesNotMatch(preview, /Category:/);

	// Esc from a non-standalone preview returns to the dashboard without closing.
	view.handleInput(ESC);
	assert.equal(doneCount, 0);
	assert.match(view.render(120).join("\n"), /Category:/);

	assert.equal(view.openCategory("does-not-exist"), false);
	assert.equal(view.openCategory("user-messages"), true);
	assert.match(view.render(120).join("\n"), /User Messages/);
	view.openCategory("system-prompt");
	view.dispose();

	let standaloneDone = 0;
	const standalone = new UsageView(
		theme,
		input,
		() => {
			standaloneDone++;
		},
		() => 30,
		{},
		{ initialCategoryId: "system-prompt", standalonePreview: true },
	);
	const standaloneText = standalone.render(100).join("\n");
	assert.match(standaloneText, /hello from system prompt/);
	assert.doesNotMatch(standaloneText, /Category:/);
	standalone.handleInput(ESC);
	assert.equal(standaloneDone, 1);
	standalone.dispose();
});

test("UsageView caps multi-block previews, opens uncapped content, and scrolls", () => {
	const { theme } = plainTheme();
	const view = new UsageView(
		theme,
		usageInput(dashboardUsage()),
		() => {},
		() => 24,
	);

	view.handleInput(DOWN);
	view.handleInput(ENTER);
	const preview = view.render(100).join("\n");
	assert.match(preview, /User Messages/);
	assert.match(preview, /… \+11 lines/);
	assert.match(preview, /┃/);
	assert.match(preview, /\(1\/3\)/);

	view.handleInput(DOWN);
	const secondBlock = view.render(100).join("\n");
	assert.match(secondBlock, /\(2\/3\)/);
	assert.notEqual(secondBlock, preview);

	// Enter opens the selected capped block with its full uncapped body.
	view.handleInput(ENTER);
	const content = view.render(100).join("\n");
	assert.match(content, /second NEEDLE start/);
	assert.doesNotMatch(content, /… \+/);
	assert.match(content, /\(13\/16\)/);

	view.handleInput(END);
	const bottom = view.render(100).join("\n");
	assert.match(bottom, /second NEEDLE tail/);
	assert.match(bottom, /\(16\/16\)/);

	view.handleInput(PAGE_UP);
	const top = view.render(100).join("\n");
	assert.match(top, /second NEEDLE start/);
	assert.match(top, /\(13\/16\)/);

	const beforeStep = view.render(100);
	view.handleInput(DOWN);
	const afterStep = view.render(100);
	assert.notDeepEqual(afterStep, beforeStep);
	assert.match(afterStep.join("\n"), /\(14\/16\)/);

	// Esc returns from full content to the block stream, then from stream to dashboard.
	view.handleInput(ESC);
	assert.match(view.render(100).join("\n"), /\(2\/3\)/);
	view.handleInput(ESC);
	assert.match(view.render(100).join("\n"), /Category:/);
	view.dispose();
});

test("UsageView search opens, steps through matches, and closes", () => {
	const { theme } = plainTheme();
	const view = new UsageView(
		theme,
		usageInput(dashboardUsage()),
		() => {},
		() => 24,
	);

	view.handleInput(DOWN);
	view.handleInput(ENTER);
	assert.doesNotMatch(view.render(100).join("\n"), /Search:/);

	view.handleInput("/");
	assert.match(view.render(100).join("\n"), /Search:/);
	for (const character of "NEEDLE") view.handleInput(character);
	const editing = view.render(100).join("\n");
	assert.match(editing, /Search: NEEDLE/);
	assert.match(editing, /1\/6/);

	view.handleInput(ENTER);
	const submitted = view.render(100).join("\n");
	assert.match(submitted, /Search: NEEDLE/);
	assert.match(submitted, /1\/6/);

	view.handleInput("n");
	const nextMatch = view.render(100).join("\n");
	assert.match(nextMatch, /2\/6/);
	assert.notEqual(nextMatch, submitted);

	view.handleInput("N");
	const previousMatch = view.render(100).join("\n");
	assert.match(previousMatch, /1\/6/);
	assert.notEqual(previousMatch, nextMatch);

	// Reopen the prompt and Esc drops the query and search rows.
	view.handleInput("/");
	view.handleInput(ESC);
	const cleared = view.render(100).join("\n");
	assert.doesNotMatch(cleared, /Search:/);
	assert.doesNotMatch(cleared, /1\/6/);

	// The Esc above only closed the search prompt; a second Esc returns to dashboard.
	view.handleInput(ESC);
	assert.match(view.render(100).join("\n"), /Category:/);
	view.dispose();
});

async function flushMicrotasks(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
}

test("UsageView copy uses injected clipboard, scheduler, and refresh hooks", async () => {
	const { theme } = plainTheme();
	const writes: string[] = [];
	let refreshes = 0;
	const tasks: Array<{ callback: () => void; milliseconds: number; cancelled: boolean }> = [];
	const payload = "hello from system prompt";

	const view = new UsageView(
		theme,
		usageInput(dashboardUsage()),
		() => {},
		() => 30,
		{
			copyText: async (text) => {
				writes.push(text);
			},
			refresh: () => {
				refreshes++;
			},
			schedule: (callback, milliseconds) => {
				const task = { callback, milliseconds, cancelled: false };
				tasks.push(task);
				return () => {
					task.cancelled = true;
				};
			},
		},
	);

	view.handleInput("c");
	assert.deepEqual(writes, [payload]);
	await flushMicrotasks();
	assert.equal(refreshes, 1);
	assert.equal(tasks.length, 1);
	assert.equal(tasks[0]?.milliseconds, 3000);
	assert.equal(tasks[0]?.cancelled, false);
	assert.match(view.topBorder(80), /\[ Copied: 24 chars \]/);

	tasks[0]?.callback();
	assert.equal(refreshes, 2);
	assert.doesNotMatch(view.topBorder(80), /Copied:/);

	view.handleInput("c");
	await flushMicrotasks();
	assert.equal(tasks.length, 2);
	assert.match(view.topBorder(80), /Copied:/);
	view.dispose();
	assert.equal(tasks[1]?.cancelled, true);

	const writesBeforeDisposedCopy = writes.length;
	view.handleInput("c");
	assert.equal(writes.length, writesBeforeDisposedCopy, "disposed view does not copy");
});

test("renderUsageSidebar adapts wide and narrow layouts, map rows, hitMap, and children", () => {
	const { theme } = plainTheme();
	const input = usageInput(sidebarUsageFixture(), true, ["legacy config warning"]);

	const wide = renderUsageSidebar({
		input,
		width: 38,
		theme,
		selectedCategoryId: "assistant-messages",
	});
	const categoriesAt = wide.lines.findIndex((line) => line.includes("Categories"));
	assert.ok(categoriesAt > 0);
	const mapRows = wide.lines.slice(0, categoriesAt).filter((line) => /[■◧⛶⛝▦]/.test(line));
	assert.equal(mapRows.length, 16, "default map keeps its 16 rows above the legend");
	assert.ok(wide.lines.slice(0, categoriesAt).every((line) => !line.includes("System Prompt")));
	assert.ok(wide.lines.some((line) => /→.*Assistant Messages/.test(line)));
	assert.ok(wide.lines.some((line) => line.includes("..") && line.includes("System Prompt")));
	assert.ok(wide.lines.every((line) => visibleWidth(line) <= 38));
	assert.ok(wide.categories.some((category) => category.id === "read"));
	assert.ok(wide.hitMap.size >= 6);
	assert.deepEqual(
		wide.categories.map((category) => category.id),
		["system-prompt", "user-messages", "assistant-messages", "tool-output", "read", "bash"],
	);

	const narrow = renderUsageSidebar({
		input,
		width: 28,
		theme,
		selectedCategoryId: "assistant-messages",
	});
	const narrowText = narrow.lines.join("\n");
	assert.ok(narrow.lines.every((line) => visibleWidth(line) <= 28));
	assert.match(narrowText, /→ ■ Assistant Messages/);
	assert.match(narrowText, /60k · 47%/);
	const assistantRow = narrow.lines.findIndex((line) => line.includes("Assistant Messages"));
	assert.ok(assistantRow >= 0);
	assert.equal(narrow.hitMap.get(assistantRow), "assistant-messages");
	assert.equal(narrow.hitMap.get(assistantRow + 1), "assistant-messages");

	const clamped = renderUsageSidebar({
		input: { ...input, mapSize: { columns: 64, rows: 4 } },
		width: 28,
		theme,
		selectedCategoryId: "system-prompt",
	});
	assert.ok(clamped.lines.every((line) => visibleWidth(line) <= 28));
	const clampedHeader = clamped.lines.findIndex((line) => line.includes("Categories"));
	const clampedMapRows = clamped.lines.slice(0, clampedHeader).filter((line) => /[■◧⛶⛝▦]/.test(line));
	assert.equal(clampedMapRows.length, 4);
	assert.ok(Math.max(...clampedMapRows.map((line) => visibleWidth(line))) <= 28);
	assert.ok(Math.max(...clampedMapRows.map((line) => visibleWidth(line.trimStart()))) <= 27);
});

test("renderUsageSidebar caps notices, reports probing-disabled notes, and scopes colors", () => {
	const { theme } = plainTheme();
	const usage = sidebarUsageFixture();
	const longNotices = [
		`first notice ${"word ".repeat(20)}`.trim(),
		`second notice ${"word ".repeat(20)}`.trim(),
		`third notice ${"word ".repeat(20)}`.trim(),
	];

	const notices = renderUsageSidebar({
		input: usageInput(usage, true, longNotices),
		width: 30,
		theme,
		selectedCategoryId: "system-prompt",
	});
	assert.ok(notices.lines.every((line) => visibleWidth(line) <= 30));
	const noticesText = notices.lines.join("\n");
	assert.match(noticesText, /… \+\d+ more/);
	assert.match(noticesText.replace(/\s+/g, " "), /Request probing is disabled/);
	assert.match(noticesText, /Estimated context/);

	const noProbing = renderUsageSidebar({
		input: usageInput(usage, false, []),
		width: 30,
		theme,
		selectedCategoryId: "system-prompt",
	});
	assert.doesNotMatch(noProbing.lines.join("\n"), /Request probing/);

	const scoped = recordingTheme(new Map([["context.sidebar.accent", "#102030"]]));
	const colored = renderUsageSidebar({
		input: usageInput(usage, true),
		width: 38,
		theme: scoped.theme,
		selectedCategoryId: "system-prompt",
	});
	const joined = colored.lines.join("\n");
	assert.match(joined, /FG:text:B:Context Usage/);
	assert.match(joined, /ST:"#102030":/, "selected sidebar rows use the scoped accent override");
	assert.doesNotMatch(joined, /FG:accent:/, "sidebar accent must not fall back to the main accent token");
	assert.match(joined, /FG:dim:/, "non-overridden sidebar tokens still fall back independently");
});

test("Usage pure helpers summarize tokens, percentages, and entries", () => {
	assert.deepEqual(usageSummary({ computedAt: new Date(0), categories: [], estimatedTokens: 0 }), {
		text: "Context usage unavailable.",
		color: "muted",
	});
	assert.deepEqual(
		usageSummary({
			computedAt: new Date(0),
			categories: [],
			estimatedTokens: 12000,
			reported: { contextWindow: 128000 },
		}),
		{ text: "≈12k/128k (9.4%)", color: "text" },
	);
	assert.deepEqual(
		usageSummary({
			computedAt: new Date(0),
			categories: [],
			estimatedTokens: 12000,
			reported: { contextWindow: 128000, tokens: 12000, percent: 85 },
		}),
		{ text: "12k/128k (85%)", color: "warning" },
	);
	assert.deepEqual(
		usageSummary({
			computedAt: new Date(0),
			categories: [],
			estimatedTokens: 12000,
			reported: { contextWindow: 128000, tokens: 12000, percent: 95 },
		}),
		{ text: "12k/128k (95%)", color: "error" },
	);

	const base = { computedAt: new Date(0), categories: [] };
	assert.equal(overflowTokens({ ...base, estimatedTokens: 1000 }), 0);
	assert.equal(overflowTokens({ ...base, estimatedTokens: 140000, reported: { contextWindow: 128000 } }), 12000);
	assert.equal(overflowTokens({ ...base, estimatedTokens: 128000, reported: { contextWindow: 128000 } }), 0);
	assert.equal(bufferTokens({ ...base, estimatedTokens: 12000 }), 0);
	assert.equal(
		bufferTokens({
			...base,
			estimatedTokens: 12000,
			autoCompactReserveTokens: 16384,
			reported: { contextWindow: 128000 },
		}),
		16384,
	);
	assert.equal(
		bufferTokens({
			...base,
			estimatedTokens: 120000,
			autoCompactReserveTokens: 16384,
			reported: { contextWindow: 128000 },
		}),
		8000,
	);
	assert.equal(freeSpaceTokens({ ...base, estimatedTokens: 12000 }), undefined);
	assert.equal(
		freeSpaceTokens({
			...base,
			estimatedTokens: 12000,
			autoCompactReserveTokens: 16384,
			reported: { contextWindow: 128000 },
		}),
		99616,
	);

	assert.equal(formatTokens(951), "951");
	assert.equal(formatTokens(3700), "3.7k");
	assert.equal(formatTokens(43800), "43.8k");
	assert.equal(formatTokens(1_000_000), "1M");
	assert.equal(formatPercent(0.004), "0.4%");
	assert.equal(formatPercent(0.042), "4.2%");
	assert.equal(formatPercent(0.96), "96%");

	const { theme } = plainTheme();
	const timestamp = new Date(2024, 0, 2, 3, 4, 5).getTime();
	const header = usageEntryHeader(theme, {
		timestamp,
		breadcrumb: ["assistant", "tool"],
		tokens: 1000,
		visibleTokens: 900,
		invisibleReasoning: { tokens: 100, basis: "provider-reported", encoded: false },
		text: "ignored",
	});
	assert.equal(header, "[02-01-2024 03:04:05] [assistant] [tool] 900 + Reasoning ≈100 (≈1k)");
	const proxyHeader = usageEntryHeader(theme, {
		breadcrumb: ["assistant"],
		tokens: 1000,
		visibleTokens: 900,
		invisibleReasoning: { tokens: 100, basis: "signature-proxy", encoded: true },
		text: "ignored",
	});
	assert.equal(proxyHeader, "[assistant] 900 + Encoded ~100 (~1k)");

	assert.deepEqual(
		usageEntryLines(
			theme,
			{ breadcrumb: ["system"], tokens: 10, text: "alpha\n\nbeta\tgamma\u001b[31m!" },
			40,
			false,
		),
		["  alpha", "", "  beta    gamma!"],
	);
	const compacted = usageEntryLines(
		theme,
		{ breadcrumb: ["user"], tokens: 10, text: '<skill name="demo">\ninstructions\n</skill>\ncontinue' },
		40,
		true,
	);
	assert.ok(compacted.some((line) => line.includes("[skill] demo")));
	assert.ok(compacted.some((line) => line.includes("continue")));
	assert.ok(compacted.every((line) => !line.includes("instructions")));
	const jsonText = 'prefix {"a":1}';
	const expanded = usageEntryLines(
		theme,
		{ breadcrumb: ["tool"], tokens: 10, text: jsonText, jsonSpan: { start: 7, end: jsonText.length } },
		40,
		false,
	);
	assert.ok(expanded.join("\n").includes('"a": 1'));
});

test("Usage pure helpers classify legend rows and sidebar categories", () => {
	const categories = [
		{ id: "system-prompt", label: "System Prompt", tokens: 8000 },
		{
			id: "tool-output",
			label: "Tool Output",
			tokens: 12000,
			children: [
				{ id: "read", label: "read", tokens: 10000 },
				{ id: "bash", label: "bash", tokens: 2000 },
			],
		},
	];
	assert.deepEqual(
		buildCategoryLegendRows(categories).map((row) => ({
			id: row.category.id,
			depth: row.depth,
			rootId: row.rootId,
			type: row.type,
		})),
		[
			{ id: "system-prompt", depth: 0, rootId: "system-prompt", type: "category" },
			{ id: "tool-output", depth: 0, rootId: "tool-output", type: "category" },
			{ id: "read", depth: 1, rootId: "tool-output", type: "category" },
			{ id: "bash", depth: 1, rootId: "tool-output", type: "category" },
		],
	);

	const sidebarCategories: UsageSidebarCategory[] = usageSidebarCategories(sidebarUsageFixture());
	assert.deepEqual(
		sidebarCategories.map((category) => ({
			id: category.id,
			label: category.label,
			tokens: category.tokens,
			percent: category.percent,
		})),
		[
			{ id: "system-prompt", label: "System Prompt", tokens: 8000, percent: "6.3%" },
			{ id: "user-messages", label: "User Messages", tokens: 4000, percent: "3.1%" },
			{ id: "assistant-messages", label: "Assistant Messages", tokens: 60000, percent: "47%" },
			{ id: "tool-output", label: "Tool Output", tokens: 12000, percent: "9.4%" },
			{ id: "read", label: "read", tokens: 10000, percent: "7.8%" },
			{ id: "bash", label: "bash", tokens: 2000, percent: "1.6%" },
		],
	);
});

interface OverlayComponentLike {
	render(width: number): string[];
	invalidate(): void;
	dispose(): void;
	handleInput(data: string): void;
	handleMouse(event: unknown): unknown;
}

type CustomFactory = (
	tui: { terminal: { rows: number }; requestRender: () => void },
	theme: Theme,
	keybindings: unknown,
	done: (result: undefined) => void,
) => OverlayComponentLike;

interface FakeHost {
	readonly context: ExtensionCommandContext;
	readonly optionsCalls: OverlayOptions[];
	readonly components: OverlayComponentLike[];
	readonly doneCalls: Array<undefined>;
	requestRenders: number;
}

function fakeHost(theme: Theme, skipFactory = false): FakeHost {
	const optionsCalls: OverlayOptions[] = [];
	const components: OverlayComponentLike[] = [];
	const doneCalls: Array<undefined> = [];
	const host: FakeHost = {
		context: undefined as unknown as ExtensionCommandContext,
		optionsCalls,
		components,
		doneCalls,
		requestRenders: 0,
	};
	const context = {
		ui: {
			custom: async (factory: CustomFactory, options: OverlayOptions) => {
				optionsCalls.push(options);
				if (skipFactory) return;
				const tui = {
					terminal: { rows: 30 },
					requestRender: () => {
						host.requestRenders++;
					},
				};
				const component = factory(tui, theme, {}, (result: undefined) => {
					doneCalls.push(result);
				});
				components.push(component);
			},
		},
	} as unknown as ExtensionCommandContext;

	return Object.assign(host, { context });
}

test("showUsageView opens the overlay, calls onOpen, and returns false when never opened", async () => {
	const { theme } = plainTheme();
	const input = usageInput(dashboardUsage());

	const skipped = fakeHost(theme, true);
	let skippedOpen = 0;
	assert.equal(
		await showUsageView(skipped.context, input, () => {
			skippedOpen++;
		}),
		false,
	);
	assert.equal(skippedOpen, 0);
	assert.deepEqual(skipped.optionsCalls, [{ overlay: true, overlayOptions: FULLSCREEN_OVERLAY_OPTIONS }]);

	const host = fakeHost(theme);
	let openedTheme: Theme | undefined;
	const result = await showUsageView(host.context, input, (opened) => {
		openedTheme = opened;
	});
	assert.equal(result, true);
	assert.equal(openedTheme, theme);
	assert.deepEqual(host.optionsCalls, [{ overlay: true, overlayOptions: FULLSCREEN_OVERLAY_OPTIONS }]);
	assert.equal(host.components.length, 1);
	const component = host.components[0];
	assert.ok(component);
	const rendered = component.render(80).join("\n");
	assert.match(rendered, /Context Usage/);
	assert.match(rendered, /Category:/);

	const beforeInput = host.requestRenders;
	component.handleInput("z");
	assert.equal(host.requestRenders, beforeInput + 1);

	component.handleInput(ESC);
	assert.deepEqual(host.doneCalls, [undefined]);
	component.dispose();
});

test("showUsageCategoryView opens category controls and returns false when never opened", async () => {
	const { theme } = plainTheme();
	const input = usageInput(dashboardUsage());

	const skipped = fakeHost(theme, true);
	let skippedControls = 0;
	assert.equal(
		await showUsageCategoryView(skipped.context, input, "system-prompt", undefined, undefined, () => {
			skippedControls++;
		}),
		false,
	);
	assert.equal(skippedControls, 0);

	const host = fakeHost(theme);
	const overlayOptions: OverlayOptions = { width: 60, maxHeight: 20 };
	let openedTheme: Theme | undefined;
	let controls: UsageCategoryOverlayControls | undefined;
	const result = await showUsageCategoryView(
		host.context,
		input,
		"system-prompt",
		overlayOptions,
		(opened) => {
			openedTheme = opened;
		},
		(value) => {
			controls = value;
		},
	);
	assert.equal(result, true);
	assert.equal(openedTheme, theme);
	assert.deepEqual(host.optionsCalls, [{ overlay: true, overlayOptions }]);
	assert.ok(controls);
	assert.equal(host.components.length, 1);
	const component = host.components[0];
	assert.ok(component);
	const rendered = component.render(80).join("\n");
	assert.match(rendered, /System Prompt/);
	assert.match(rendered, /hello from system prompt/);
	assert.doesNotMatch(rendered, /Category:/);

	const beforeSwitch = host.requestRenders;
	assert.equal(controls.openCategory("user-messages"), true);
	assert.equal(host.requestRenders, beforeSwitch + 1);
	assert.match(component.render(80).join("\n"), /User Messages/);
	assert.equal(controls.openCategory("unknown-category"), false);
	assert.equal(host.requestRenders, beforeSwitch + 1);

	controls.close();
	assert.deepEqual(host.doneCalls, [undefined]);
});
