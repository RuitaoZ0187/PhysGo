// Synthetic in-memory tests for the migrated context-view Injections view and
// Pi Web card modules. No real clipboard, timers, filesystem, home, or network.

import assert from "node:assert/strict";
import { test } from "node:test";

import { type ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { type OverlayOptions, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

import {
	BODY_INDENT,
	type CategoryColor,
	CONTEXT_PALETTE_DARK,
	CONTEXT_PALETTE_LIGHT,
	type ContextUsageSnapshot,
	type CopyActions,
	DIFF_ONLY_NOTE,
	FULLSCREEN_OVERLAY_OPTIONS,
	type InjectionItem,
	type InjectionSnapshot,
	type InjectionSource,
	InjectionsView,
	type InjectionsViewInput,
	injectionPreviewLines,
	previewDiffBase,
	showInjectionsView,
	THEME_COLOR_NAMES,
	type UsageViewInput,
} from "../src/context-view/index.ts";
import {
	concreteColor,
	InjectionsWebCard,
	MAX_PROPS_CHARS,
	PI_WEB_CLAIM_UI_EVENT,
	type StyleProps,
	styleProps,
	UsageWebCard,
	WEB_CARD_ENTRY,
	WEB_CARD_PLACEMENT,
	type WebCardClaim,
	webCardStyleTheme,
} from "../src/context-view/ui/web-card.ts";

const ESC = "\x1b";
const ENTER = "\r";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
const HOME = "\x1b[H";
const END = "\x1b[F";

interface ThemeColors {
	readonly [token: string]:
		| { readonly kind: "rgb"; readonly r: number; readonly g: number; readonly b: number }
		| {
				readonly kind: "indexed";
				readonly index: number;
		  };
}

interface FakeColorTheme {
	readonly theme: Theme;
}

/** Plain recording-free theme: every colored string is returned unchanged. */
function plainTheme(): Theme {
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

	return theme as unknown as Theme;
}

/** Theme with concrete token colors, as `web-card`'s `concreteColor` reads them. */
function colorTheme(colors: ThemeColors = {}, appearance = "dark"): FakeColorTheme {
	const theme = {
		appearance,
		colors,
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

interface ScheduledTask {
	readonly callback: () => void;
	readonly milliseconds: number;
	cancelled: boolean;
}

interface ManualScheduler {
	readonly schedule: (callback: () => void, milliseconds: number) => () => void;
	readonly tasks: ScheduledTask[];
}

function manualScheduler(): ManualScheduler {
	const tasks: ScheduledTask[] = [];
	return {
		tasks,
		schedule: (callback, milliseconds) => {
			const task: ScheduledTask = { callback, milliseconds, cancelled: false };
			tasks.push(task);
			return () => {
				task.cancelled = true;
			};
		},
	};
}

async function flushMicrotasks(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
	await new Promise<void>((resolve) => setImmediate(resolve));
}

const NATIVE_SOURCE: InjectionSource = { id: "native:system", label: "System Prompt", native: true };
const EXT_SOURCE: InjectionSource = { id: "ext:demo", label: "Extension demo", native: false };

function makeItem(overrides: Partial<InjectionItem> & Pick<InjectionItem, "id" | "label" | "text">): InjectionItem {
	return {
		kind: "base-prompt",
		source: NATIVE_SOURCE,
		chars: overrides.text.length,
		tokens: 100,
		...overrides,
	};
}

const JSON_TEXT = '{"name":"read","description":"tool schema"}';

function injectionsSnapshot(): InjectionSnapshot {
	const sp = makeItem({
		id: "sp",
		label: "system prompt",
		kind: "base-prompt",
		tokens: 1200,
		text: "base prompt alpha",
		diffOnly: true,
		diff: { added: 12, removed: 3 },
	});
	const read = makeItem({
		id: "read",
		label: "read",
		kind: "tool",
		tokens: 300,
		text: JSON_TEXT,
		jsonSpan: { start: 0, end: JSON_TEXT.length },
		diff: { added: 5, removed: 0 },
		editors: [{ type: "extension", source: EXT_SOURCE }],
	});
	const ext = makeItem({
		id: "ext-item",
		label: "mcp-server",
		kind: "append-prompt",
		source: EXT_SOURCE,
		tokens: 200,
		text: "extension content beta NEEDLE one NEEDLE two",
	});
	const big = makeItem({
		id: "big",
		label: "notes.md",
		kind: "context-file",
		source: EXT_SOURCE,
		tokens: 500,
		text: "long context file body",
		children: [
			makeItem({
				id: "child-a",
				label: "child tool A",
				kind: "tool",
				source: EXT_SOURCE,
				tokens: 100,
				text: "child alpha",
			}),
			makeItem({
				id: "child-b",
				label: "child tool B",
				kind: "tool",
				source: EXT_SOURCE,
				tokens: 50,
				text: "child beta",
			}),
		],
	});

	return {
		groups: [
			{ source: NATIVE_SOURCE, items: [sp, read], totalTokens: 1500 },
			{ source: EXT_SOURCE, items: [ext, big], totalTokens: 700 },
		],
		totalTokens: 2200,
		hiddenTools: ["secret"],
	};
}

function injectionsInput(overrides: Partial<InjectionsViewInput> = {}): InjectionsViewInput {
	return { snapshot: injectionsSnapshot(), notices: ["cfg warning"], ...overrides };
}

/** Plain-text rendered rows for assertions. */
function rendered(view: { render(width: number): string[] }, width = 100): string {
	return stripTerminalSequences(view.render(width).join("\n"));
}

function usageSnapshot(overrides: Partial<ContextUsageSnapshot> = {}): ContextUsageSnapshot {
	return {
		computedAt: new Date(0),
		modelLabel: "test-model",
		reported: { contextWindow: 128000, tokens: 12000, percent: 9.4 },
		categories: [
			{
				id: "system-prompt",
				label: "System Prompt",
				tokens: 12000,
				entries: [{ breadcrumb: ["system"], tokens: 12000, text: "system prompt body" }],
			},
			{
				id: "user-messages",
				label: "User Messages",
				tokens: 5000,
				entries: [
					{ timestamp: 1000, breadcrumb: ["user", "first"], tokens: 2000, text: "first message content alpha" },
					{
						timestamp: 2000,
						breadcrumb: ["assistant", "second"],
						tokens: 3000,
						text: "second message content beta",
					},
				],
			},
			{
				id: "compacted-data",
				label: "Compacted Data",
				tokens: 1000,
				entries: [{ breadcrumb: ["summary"], tokens: 1000, text: "compacted summary" }],
			},
		],
		estimatedTokens: 18000,
		autoCompactReserveTokens: 16384,
		...overrides,
	};
}

function usageInput(overrides: Partial<UsageViewInput> = {}): UsageViewInput {
	const categoryColors = new Map<string, CategoryColor>([
		["system-prompt", "ctx:system-prompt"],
		["user-messages", "accent"],
		["compacted-data", "#ff0000"],
	]);
	const bufferAndFree = new Map<string, CategoryColor>([
		["auto-compact-buffer", "ctx:auto-compact-buffer"],
		["free-space", "ctx:free-space"],
	]);
	return {
		usage: usageSnapshot(),
		categoryColors: new Map([...categoryColors, ...bufferAndFree]),
		mapSize: { columns: 6, rows: 2 },
		notices: ["config\nwarning"],
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// Injections preview helpers

test("injectionPreviewLines expands marked JSON and previewDiffBase selects the base", () => {
	const snapshot = injectionsSnapshot();
	const sp = snapshot.groups[0]?.items[0];
	const read = snapshot.groups[0]?.items[1];
	const ext = snapshot.groups[1]?.items[0];
	assert.ok(sp && read && ext);

	assert.equal(previewDiffBase(sp), "default-prompt");
	assert.equal(previewDiffBase(read), "default-prompt");
	assert.equal(previewDiffBase(ext), "session");
	assert.equal(
		previewDiffBase(makeItem({ id: "payload", label: "payload", text: "x", kind: "payload-change" })),
		"captured-request",
	);
	assert.equal(
		previewDiffBase(makeItem({ id: "d", label: "d", text: "x", source: EXT_SOURCE, diffOnly: true })),
		"default-prompt",
	);

	const expanded = injectionPreviewLines(plainTheme(), read, 80);
	assert.ok(expanded.length > 1);
	assert.ok(expanded.some((line) => line.includes('"name": "read"')));
	assert.ok(expanded.every((line) => line.startsWith(BODY_INDENT)));
	assert.equal(expanded.join("\n").includes('"name":"read"'), false);

	const wrapped = injectionPreviewLines(
		plainTheme(),
		makeItem({ id: "long", label: "long", text: "alpha beta gamma delta epsilon zeta" }),
		15,
	);
	assert.ok(wrapped.length > 1);
	assert.ok(wrapped.every((line) => line.startsWith(BODY_INDENT)));
	assert.ok(wrapped.every((line) => visibleWidth(line) <= 15 + BODY_INDENT.length));
});

// ---------------------------------------------------------------------------
// InjectionsView

test("InjectionsView renders hierarchy rows, header, notes, figures, and selection status", () => {
	const view = new InjectionsView(
		plainTheme(),
		injectionsInput(),
		() => {},
		() => 40,
	);
	const frame = rendered(view, 100);
	assert.ok(frame.includes("Context Injections"));
	assert.ok(frame.includes("[Latest Request]"));
	assert.ok(frame.includes("System Prompt"));
	assert.ok(frame.includes("Extension demo"));
	assert.ok(frame.includes("system prompt"));
	assert.ok(frame.includes("mcp-server"));
	assert.ok(frame.includes("child tool A"));
	assert.ok(frame.includes("child tool B"));
	assert.ok(frame.includes("Injections into the model context, with token estimates."));
	assert.ok(frame.includes("1 tool hidden by pi: secret."));
	assert.ok(frame.includes("cfg warning"));
	assert.ok(frame.includes("1,500"));
	assert.ok(frame.includes("300"));
	assert.ok(frame.includes("2,200"));
	assert.ok(frame.includes("TOTAL (Prompt, Tools, Injections)"));
	assert.ok(frame.includes("→ "));

	const lines = view.render(100);
	assert.ok(lines.some((line) => line.includes("────")));
	assert.equal(view.topBorder(100), lines[0]);

	// Move to the diff-only system prompt row and check its change status.
	view.handleInput(DOWN);
	const afterDown = rendered(view, 100);
	assert.ok(afterDown.includes("system prompt"));
	assert.ok(afterDown.includes("Change"));
	assert.ok(afterDown.includes("Already counted in System Prompt"));

	// Wheel notches move the list selection; non-wheel events fall through.
	const wheel = view.handleMouse({ type: "wheel", wheelDelta: 1 } as never);
	assert.deepEqual(wheel, { handled: true, render: true });
	assert.equal(view.handleMouse({ type: "mousemove" } as never), undefined);

	// Navigation keys cover arrows, j/k, page keys, Home and End.
	view.handleInput(DOWN);
	view.handleInput("k");
	view.handleInput(UP);
	view.handleInput("j");
	view.handleInput(PAGE_DOWN);
	view.handleInput(PAGE_UP);
	view.handleInput(END);
	const atEnd = rendered(view, 100);
	assert.ok(atEnd.includes("child tool B") || atEnd.includes("→ "));
	view.handleInput(HOME);
	assert.ok(rendered(view, 100).includes("System Prompt"));

	// Enter on a group row does not open a preview.
	view.handleInput(ENTER);
	assert.ok(rendered(view, 100).includes("system prompt"));

	// Enter on an item opens the preview; Esc closes it back to the list.
	view.handleInput(DOWN); // system prompt item
	view.handleInput(ENTER);
	const preview = rendered(view, 100);
	assert.ok(preview.includes(DIFF_ONLY_NOTE));
	assert.ok(preview.includes("base prompt alpha"));
	assert.ok(preview.includes("system prompt"));
	// Preview navigation keys are accepted without changing the item.
	view.handleInput(PAGE_DOWN);
	view.handleInput(PAGE_UP);
	view.handleInput(HOME);
	view.handleInput(END);
	view.handleInput(DOWN);
	view.handleInput(UP);
	view.handleInput(ESC);
	const back = rendered(view, 100);
	assert.equal(back.includes("base prompt alpha"), false);
	assert.ok(back.includes("Context Injections"));

	// q closes the view through the done callback.
	let doneCount = 0;
	const closed = new InjectionsView(
		plainTheme(),
		injectionsInput(),
		() => {
			doneCount++;
		},
		() => 40,
	);
	closed.handleInput("q");
	assert.equal(doneCount, 1);
	closed.dispose();
});

test("InjectionsView filters by name/content, opens filtered previews, and clears filters", () => {
	const view = new InjectionsView(
		plainTheme(),
		injectionsInput(),
		() => {},
		() => 40,
	);

	view.handleInput("/");
	assert.ok(rendered(view, 100).includes("Name"));
	assert.ok(rendered(view, 100).includes("Content"));

	for (const key of "beta") view.handleInput(key);
	const noNameMatch = rendered(view, 100);
	assert.ok(noNameMatch.includes("No injections match the filter."));
	assert.ok(noNameMatch.includes("No matches"));

	// Tab switches the active filter from name to content.
	view.handleInput("\t");
	const contentMatch = rendered(view, 100);
	assert.ok(contentMatch.includes("mcp-server"));
	assert.ok(contentMatch.includes("Extension demo"));
	assert.equal(contentMatch.includes("System Prompt"), false);

	// Enter keeps the filter and opens the matched item's preview with the query carried in.
	view.handleInput(ENTER);
	const preview = rendered(view, 100);
	assert.ok(preview.includes("extension content beta"));
	assert.ok(preview.includes("1/1") || preview.includes("1 match"));

	// Esc in the preview returns to the filtered list, keeping the filter.
	view.handleInput(ESC);
	assert.ok(rendered(view, 100).includes("mcp-server"));

	// Esc on the list clears the active filter and restores every row.
	view.handleInput(ESC);
	const cleared = rendered(view, 100);
	assert.ok(cleared.includes("System Prompt"));
	assert.ok(cleared.includes("system prompt"));
	assert.equal(cleared.includes("No injections match the filter."), false);

	// Cancel a filter being typed with Esc to restore the previous selection/scroll state.
	view.handleInput("/");
	for (const key of "zzz") view.handleInput(key);
	assert.ok(rendered(view, 100).includes("No injections match the filter."));
	view.handleInput(ESC);
	const canceled = rendered(view, 100);
	assert.ok(canceled.includes("System Prompt"));
	assert.equal(canceled.includes("No matches"), false);

	view.dispose();
});

test("InjectionsView preview search supports '/', n/N stepping, and JSON expansion", () => {
	const view = new InjectionsView(
		plainTheme(),
		injectionsInput(),
		() => {},
		() => 40,
	);

	// Select the extension item via a name filter and open it without carrying a content query.
	view.handleInput("/");
	for (const key of "mcp") view.handleInput(key);
	view.handleInput(ENTER);
	const opened = rendered(view, 100);
	assert.ok(opened.includes("extension content beta"));
	assert.ok(opened.includes("200 tokens"));

	view.handleInput("/");
	for (const key of "NEEDLE") view.handleInput(key);
	view.handleInput(ENTER);
	const first = rendered(view, 100);
	assert.ok(first.includes("1/2"));
	view.handleInput("n");
	const second = rendered(view, 100);
	assert.ok(second.includes("2/2"));
	view.handleInput("N");
	const wrapped = rendered(view, 100);
	assert.ok(wrapped.includes("1/2"));
	view.handleInput(ESC); // closes preview search? first Esc closes preview
	// Esc in the preview returns to the list; clear the kept filter.
	view.handleInput(ESC);
	assert.ok(rendered(view, 100).includes("System Prompt"));

	// Open the JSON-bearing item (now the second selectable row after returning home).
	view.handleInput(HOME);
	view.handleInput(DOWN);
	view.handleInput(DOWN);
	view.handleInput(ENTER);
	const expanded = rendered(view, 100);
	assert.ok(expanded.includes('"name": "read"'));
	assert.ok(expanded.includes('"description": "tool schema"'));
	assert.equal(expanded.includes('"name":"read"'), false);
	view.handleInput(ESC);
	view.dispose();
});

test("InjectionsView copies rows and previews with notices, expiry, failure, and disposal", async () => {
	const scheduler = manualScheduler();
	const clipboard: string[] = [];
	let refreshCount = 0;
	let failCopy = false;
	const actions: CopyActions = {
		copyText: async (text) => {
			if (failCopy) throw new Error("boom");
			clipboard.push(text);
		},
		schedule: scheduler.schedule,
		refresh: () => {
			refreshCount++;
		},
	};
	const view = new InjectionsView(
		plainTheme(),
		injectionsInput(),
		() => {},
		() => 40,
		actions,
	);

	// Copying the group row joins its visible items.
	view.handleInput("c");
	await flushMicrotasks();
	assert.equal(clipboard[0], `base prompt alpha\n\n${JSON_TEXT}`);
	assert.equal(scheduler.tasks.length, 1);
	assert.equal(scheduler.tasks[0]?.milliseconds, 3000);
	assert.ok(refreshCount > 0);
	const withNotice = rendered(view, 100);
	assert.ok(withNotice.includes("Copied:"));
	assert.ok(withNotice.includes("chars"));
	assert.equal(view.topBorder(100), view.render(100)[0]);

	scheduler.tasks[0]?.callback();
	const expired = rendered(view, 100);
	assert.equal(expired.includes("Copied:"), false);
	const refreshAfterExpiry = refreshCount;
	assert.ok(refreshAfterExpiry > 0);

	// Copying a preview item uses the preview item's own text.
	view.handleInput(DOWN); // system prompt row
	view.handleInput(ENTER);
	view.handleInput("c");
	await flushMicrotasks();
	assert.equal(clipboard[1], "base prompt alpha");
	assert.equal(scheduler.tasks.at(-1)?.milliseconds, 3000);
	view.handleInput(ESC);

	// A failing clipboard write publishes an error notice for longer.
	failCopy = true;
	view.handleInput("c");
	await flushMicrotasks();
	assert.equal(clipboard.length, 2);
	assert.equal(scheduler.tasks.at(-1)?.milliseconds, 5000);
	const failure = rendered(view, 100);
	assert.ok(failure.includes("Copy failed: boom"));

	// Dispose cancels the active expiry timer and refuses later copies.
	view.dispose();
	assert.equal(scheduler.tasks.at(-1)?.cancelled, true);
	const copiesBefore = clipboard.length;
	view.handleInput("c");
	await flushMicrotasks();
	assert.equal(clipboard.length, copiesBefore);
});

type CustomFactory = (
	tui: { terminal: { rows: number }; requestRender: () => void },
	theme: Theme,
	keybindings: unknown,
	done: (result: undefined) => void,
) => {
	render: (width: number) => string[];
	topBorder: (width: number) => string;
	invalidate: () => void;
	dispose: () => void;
	handleInput: (data: string) => void;
	handleMouse: (event: never) => unknown;
};

interface FakeHost {
	readonly context: ExtensionCommandContext;
	readonly optionsCalls: OverlayOptions[];
	readonly components: ReturnType<CustomFactory>[];
	readonly doneCalls: Array<undefined>;
	requestRenders: number;
}

function fakeHost(theme: Theme, skipFactory = false): FakeHost {
	const optionsCalls: OverlayOptions[] = [];
	const components: ReturnType<CustomFactory>[] = [];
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

test("showInjectionsView builds the overlay, calls onOpen, and reports hosts that never open", async () => {
	const theme = plainTheme();
	const input = injectionsInput();

	const skipped = fakeHost(theme, true);
	let skippedOpens = 0;
	assert.equal(
		await showInjectionsView(skipped.context, input, () => {
			skippedOpens++;
		}),
		false,
	);
	assert.equal(skippedOpens, 0);
	assert.deepEqual(skipped.optionsCalls, [{ overlay: true, overlayOptions: FULLSCREEN_OVERLAY_OPTIONS }]);

	const host = fakeHost(theme);
	let openedTheme: Theme | undefined;
	const result = await showInjectionsView(host.context, input, (opened) => {
		openedTheme = opened;
	});
	assert.equal(result, true);
	assert.equal(openedTheme, theme);
	assert.deepEqual(host.optionsCalls, [{ overlay: true, overlayOptions: FULLSCREEN_OVERLAY_OPTIONS }]);
	assert.equal(host.components.length, 1);
	const component = host.components[0];
	assert.ok(component);
	const frame = stripTerminalSequences(component.render(80).join("\n"));
	assert.ok(frame.includes("Context Injections"));
	assert.ok(frame.includes("System Prompt"));

	const beforeInput = host.requestRenders;
	component.handleInput("x");
	assert.equal(host.requestRenders, beforeInput + 1);
	component.handleInput(ESC);
	assert.deepEqual(host.doneCalls, [undefined]);
	component.dispose();
});

// ---------------------------------------------------------------------------
// Web card style mapping and constants

test("web-card constants and styleProps preserve channel, placement, and token mapping", () => {
	assert.equal(PI_WEB_CLAIM_UI_EVENT, "pi-web/v1/claim-ui");
	assert.equal(WEB_CARD_ENTRY, "./web/context-card.js");
	assert.equal(WEB_CARD_PLACEMENT, "float");
	assert.equal(MAX_PROPS_CHARS, 60_000);

	const { theme } = colorTheme(
		{
			accent: { kind: "rgb", r: 17, g: 34, b: 51 },
			border: { kind: "indexed", index: 9 },
			text: { kind: "indexed", index: 200 },
		},
		"dark",
	);
	const props: StyleProps = styleProps(theme);
	assert.deepEqual([...props.fg], [...THEME_COLOR_NAMES]);
	assert.ok(props.fg.includes("accent"));
	assert.deepEqual(
		[...props.bg],
		["selectedBg", "userMessageBg", "customMessageBg", "toolPendingBg", "toolSuccessBg", "toolErrorBg"],
	);
	assert.deepEqual(props.hex, {
		accent: "#112233",
		border: "ansi:9",
		text: concreteColor(theme, "text"),
	});
	assert.equal(props.hex.text?.startsWith("#"), true);

	// Palette colors resolve by appearance; hex values pass through; unknown colors are undefined.
	const dark = colorTheme({}, "dark").theme;
	const light = colorTheme({}, "light").theme;
	assert.equal(concreteColor(dark, "ctx:system-prompt"), CONTEXT_PALETTE_DARK["system-prompt"]);
	assert.equal(concreteColor(light, "ctx:system-prompt"), CONTEXT_PALETTE_LIGHT["system-prompt"]);
	assert.equal(concreteColor(dark, "#AbCdEf"), "#AbCdEf");
	assert.equal(concreteColor(dark, "unknown-color" as CategoryColor), undefined);
	assert.equal(concreteColor(plainTheme(), "accent"), undefined);
});

test("webCardStyleTheme encodes each token as a distinct marker theme", () => {
	const style = webCardStyleTheme();
	assert.ok(style instanceof Theme);
	assert.equal(webCardStyleTheme(), style);
	assert.deepEqual(style.colors.accent, { kind: "rgb", r: 0, g: 1, b: 0 });
	assert.deepEqual(style.colors.text, { kind: "rgb", r: 0, g: 1, b: 9 });
	assert.deepEqual(style.colors.selectedBg, { kind: "rgb", r: 0, g: 2, b: 0 });
	assert.notEqual(style.colors.accent, style.colors.border);
	const painted = style.fg("accent", "X");
	assert.ok(painted.includes("X"));
	assert.ok(painted.includes("\x1b"));
});

// ---------------------------------------------------------------------------
// UsageWebCard

test("UsageWebCard exposes claim props and navigates overview, categories, entries, and pages", () => {
	const { theme } = colorTheme({ accent: { kind: "rgb", r: 17, g: 34, b: 51 } });
	const input = usageInput();
	const card = new UsageWebCard(input, theme);
	const cardClaim: WebCardClaim = card.claim();
	assert.equal(cardClaim.entry, WEB_CARD_ENTRY);
	assert.equal(cardClaim.placement, WEB_CARD_PLACEMENT);
	assert.deepEqual(cardClaim.props(), card.props());

	const overview = cardClaim.props() as {
		view: string;
		style: StyleProps;
		title: string;
		model?: string;
		summary: { text: string; color: string };
		notices: string[];
		level: string;
		legend: Array<{ kind: string; label: string; tokens: string; window?: string; color?: string; compacted?: true }>;
		map: { columns: number; rows: number; scales: Array<{ name: string; block: string; cells: number[] }> };
		notes: string[];
		selected: number;
		estimated: string;
	};
	assert.equal(overview.view, "usage");
	assert.equal(overview.title, "Context Usage");
	assert.equal(overview.model, "test-model");
	assert.equal(overview.level, "overview");
	assert.deepEqual(overview.style, styleProps(theme));
	assert.equal(overview.style.hex.accent, "#112233");
	assert.equal(overview.summary.text, "12k/128k (9.4%)");
	assert.deepEqual(overview.notices, ["config warning"]);
	assert.equal(overview.selected, 0);
	assert.equal(overview.estimated, "18k");
	assert.ok(overview.notes.some((note) => note.includes("Estimated context for the next model request.")));
	assert.ok(
		overview.legend.some(
			(row) => row.label === "System Prompt" && row.color === CONTEXT_PALETTE_DARK["system-prompt"],
		),
	);
	assert.ok(overview.legend.some((row) => row.label === "User Messages" && row.color === "#112233"));
	assert.ok(
		overview.legend.some(
			(row) => row.label === "Compacted Data" && row.compacted === true && row.color === "#ff0000",
		),
	);
	assert.ok(overview.legend.some((row) => row.kind === "buffer" && row.label === "Auto-Compact Buffer"));
	assert.ok(overview.legend.some((row) => row.kind === "free" && row.label === "Free Space"));
	assert.equal(overview.map.columns, 6);
	assert.equal(overview.map.rows, 2);
	assert.equal(overview.map.scales[0]?.name, "Window");
	assert.equal(overview.map.scales[0]?.cells.length, 12);
	assert.ok(JSON.stringify(overview).length <= MAX_PROPS_CHARS);

	// Opening a single-entry category goes straight to the entry level.
	cardClaim.onMessage({ type: "open", row: 0 });
	const entry = cardClaim.props() as {
		level: string;
		category: { label: string; tokens: string; count: number };
		back: string;
		entry: { header: string; lines: string[]; start: number; end: number; total: number };
	};
	assert.equal(entry.level, "entry");
	assert.equal(entry.category.label, "System Prompt");
	assert.equal(entry.category.tokens, "12k");
	assert.equal(entry.category.count, 1);
	assert.equal(entry.back, "overview");
	assert.ok(entry.entry.header.includes("system"));
	assert.ok(entry.entry.lines.some((line) => line.includes("system prompt body")));
	assert.equal(entry.entry.start, 0);
	assert.ok(entry.entry.end <= entry.entry.total);

	// Back from a single-entry category returns to the overview.
	cardClaim.onMessage({ type: "back" });
	assert.equal((cardClaim.props() as { level: string }).level, "overview");

	// Opening a multi-entry category shows a paged block stream.
	cardClaim.onMessage({ type: "open", row: 1 });
	const category = cardClaim.props() as {
		level: string;
		category: { label: string; count: number };
		blocks: Array<{ index: number; header: string; lines: string[]; hidden: number }>;
		start: number;
		end: number;
		total: number;
		selected?: number;
	};
	assert.equal(category.level, "category");
	assert.equal(category.category.label, "User Messages");
	assert.equal(category.category.count, 2);
	assert.equal(category.blocks.length, 2);
	assert.ok(category.blocks[0]?.header.includes("user"));
	assert.ok(JSON.stringify(category).length <= MAX_PROPS_CHARS);

	// Open one entry, page it, then go back to the category with that entry focused.
	cardClaim.onMessage({ type: "entry", index: 1 });
	const second = cardClaim.props() as {
		level: string;
		back: string;
		entry: { header: string; lines: string[]; start: number; end: number; total: number };
	};
	assert.equal(second.level, "entry");
	assert.equal(second.back, "category");
	assert.ok(second.entry.header.includes("assistant"));
	assert.ok(second.entry.lines.some((line) => line.includes("second message content beta")));
	cardClaim.onMessage({ type: "page", start: 999 });
	assert.equal((cardClaim.props() as { entry: { start: number } }).entry.start, 0);
	cardClaim.onMessage({ type: "back" });
	const backToCategory = cardClaim.props() as { level: string; selected?: number; start: number };
	assert.equal(backToCategory.level, "category");
	assert.equal(backToCategory.selected, 1);
	assert.ok(backToCategory.start >= 0);
	cardClaim.onMessage({ type: "back" });
	const backToOverview = cardClaim.props() as { level: string; selected: number };
	assert.equal(backToOverview.level, "overview");
	assert.equal(backToOverview.selected, 1);

	// Invalid messages and out-of-range indices are ignored.
	const beforeInvalid = card.props();
	for (const message of [
		null,
		"open",
		[],
		{ type: "unknown" },
		{ type: "entry", index: 0 },
		{ type: "page", start: 2 },
		{ type: "open", row: 99 },
		{ type: "open", row: -1 },
	]) {
		card.onMessage(message);
		assert.deepEqual(card.props(), beforeInvalid);
	}
});

test("UsageWebCard keeps large content under MAX_PROPS_CHARS and pages entries", () => {
	const longText = "Long entry content segment. ".repeat(10_000);
	const usage = usageSnapshot({
		categories: [
			{
				id: "user-messages",
				label: "User Messages",
				tokens: 50000,
				entries: [
					{ timestamp: 1, breadcrumb: ["user", "big"], tokens: 25000, text: longText },
					{ timestamp: 2, breadcrumb: ["user", "small"], tokens: 100, text: "small second entry" },
				],
			},
		],
		estimatedTokens: 50100,
		autoCompactReserveTokens: undefined,
	});
	const card = new UsageWebCard(usageInput({ usage }), plainTheme());
	const claim = card.claim();
	assert.ok(JSON.stringify(claim.props()).length <= MAX_PROPS_CHARS);

	claim.onMessage({ type: "open", row: 0 });
	const stream = claim.props() as { level: string; blocks: Array<{ lines: string[]; hidden: number }> };
	assert.equal(stream.level, "category");
	assert.ok(JSON.stringify(stream).length <= MAX_PROPS_CHARS);
	assert.ok(stream.blocks.length > 0);

	claim.onMessage({ type: "entry", index: 0 });
	const firstPage = claim.props() as {
		level: string;
		entry: { lines: string[]; start: number; end: number; total: number };
	};
	assert.equal(firstPage.level, "entry");
	assert.ok(JSON.stringify(firstPage).length <= MAX_PROPS_CHARS);
	assert.ok(firstPage.entry.lines.length > 0);
	assert.ok(firstPage.entry.total > firstPage.entry.end);
	const firstEnd = firstPage.entry.end;

	claim.onMessage({ type: "page", start: firstPage.entry.end });
	const secondPage = claim.props() as { entry: { start: number; end: number } };
	assert.equal(secondPage.entry.start, firstEnd);
	assert.ok(secondPage.entry.end > secondPage.entry.start);
	assert.ok(JSON.stringify(secondPage).length <= MAX_PROPS_CHARS);
});

// ---------------------------------------------------------------------------
// InjectionsWebCard

test("InjectionsWebCard emits a claim, renders overview/item props, pages, and goes back", () => {
	const { theme } = colorTheme({ accent: { kind: "rgb", r: 17, g: 34, b: 51 } });
	const input = injectionsInput({ probe: true, notices: ["bad\nconfig"] });
	const card = new InjectionsWebCard(input, theme);

	// Fake Pi Web bus: bind the claim to PI_WEB_CLAIM_UI_EVENT.
	const events: Array<{ event: string; claim: WebCardClaim }> = [];
	const claimWebCard = (claim: WebCardClaim) => {
		events.push({ event: PI_WEB_CLAIM_UI_EVENT, claim });
	};
	claimWebCard(card.claim());
	const claimed = events[0];
	assert.ok(claimed);
	assert.equal(claimed.event, "pi-web/v1/claim-ui");
	assert.equal(claimed.claim.entry, WEB_CARD_ENTRY);
	assert.equal(claimed.claim.placement, WEB_CARD_PLACEMENT);

	const overview = claimed.claim.props() as {
		view: string;
		style: StyleProps;
		title: string;
		origin: string;
		notices: string[];
		level: string;
		notes: string[];
		total?: { label: string; tokens: string };
		rows: Array<{
			index: number;
			kind: string;
			label: string;
			tokens: string;
			diff: string;
			markers: string;
			status?: string[];
			prefix?: string;
			last?: boolean;
			continues?: boolean;
		}>;
		omitted: number;
		selected?: number;
	};
	assert.equal(overview.view, "injections");
	assert.equal(overview.title, "Context Injections");
	assert.equal(overview.origin, "[Request Probe]");
	assert.equal(overview.level, "overview");
	assert.deepEqual(overview.style, styleProps(theme));
	assert.deepEqual(overview.notices, ["bad config"]);
	assert.ok(overview.notes.some((note) => note.includes("Injections into the model context")));
	assert.ok(overview.notes.some((note) => note.includes("request probe")));
	assert.deepEqual(overview.total, { label: "TOTAL (Prompt, Tools, Injections)", tokens: "2,200" });
	assert.equal(overview.omitted, 0);
	assert.equal(overview.selected, undefined);
	assert.ok(JSON.stringify(overview).length <= MAX_PROPS_CHARS);

	const spRow = overview.rows.find((row) => row.label === "system prompt");
	assert.ok(spRow);
	assert.equal(spRow.kind, "item");
	assert.equal(spRow.tokens, "");
	assert.ok(spRow.diff.length > 0);
	assert.ok(spRow.status?.some((line) => line.includes("Already counted in System Prompt")));
	assert.equal(
		overview.rows.some((row) => row.label === "child tool A" && row.last === false),
		true,
	);
	assert.equal(
		overview.rows.some((row) => row.label === "child tool B" && row.last === true),
		true,
	);

	// Opening the diff-only item shows its header, notes, and preview body.
	claimed.claim.onMessage({ type: "open", row: spRow.index });
	const item = claimed.claim.props() as {
		level: string;
		header: { title: string; source: string; tokens?: string; note?: string; diff: string; markers: string };
		notes: string[];
		lines: string[];
		start: number;
		end: number;
		total: number;
	};
	assert.equal(item.level, "item");
	assert.equal(item.header.title, "system prompt");
	assert.equal(item.header.source, "System Prompt");
	assert.equal(item.header.tokens, undefined);
	assert.equal(item.header.note, DIFF_ONLY_NOTE);
	assert.ok(item.lines.some((line) => line.includes("base prompt alpha")));
	assert.equal(
		item.lines.some((line) => line.startsWith(BODY_INDENT)),
		false,
	);
	assert.equal(item.start, 0);
	assert.equal(item.end, item.total);
	assert.ok(JSON.stringify(item).length <= MAX_PROPS_CHARS);

	// Paging clamps within the item, and back returns to the overview with the row selected.
	claimed.claim.onMessage({ type: "page", start: 999 });
	assert.equal((claimed.claim.props() as { start: number }).start, 0);
	claimed.claim.onMessage({ type: "back" });
	const backOverview = claimed.claim.props() as { level: string; selected?: number };
	assert.equal(backOverview.level, "overview");
	assert.equal(backOverview.selected, spRow.index);

	// Group rows and invalid indices are ignored.
	claimed.claim.onMessage({ type: "open", row: 0 });
	assert.equal((claimed.claim.props() as { level: string }).level, "overview");
	const before = claimed.claim.props();
	for (const message of [null, "x", [], { type: "unknown" }, { type: "open", row: 99 }, { type: "page", start: 1 }]) {
		claimed.claim.onMessage(message);
		assert.deepEqual(claimed.claim.props(), before);
	}
});

test("InjectionsWebCard keeps large overviews and item pages under MAX_PROPS_CHARS", () => {
	const hugeText = "Huge injected content sentence. ".repeat(10_000);
	const manyItems: InjectionItem[] = Array.from({ length: 180 }, (_, index) =>
		makeItem({
			id: `item-${index}`,
			label: `very long injected item label ${index} ${"L".repeat(300)}`,
			kind: "tool",
			tokens: index,
			text: `body ${index}`,
		}),
	);
	const huge = makeItem({
		id: "huge",
		label: "huge item",
		kind: "context-file",
		source: EXT_SOURCE,
		tokens: 5000,
		text: hugeText,
	});
	const snapshot: InjectionSnapshot = {
		groups: [{ source: NATIVE_SOURCE, items: [...manyItems, huge], totalTokens: 6000 }],
		totalTokens: 6000,
	};
	const card = new InjectionsWebCard({ snapshot }, plainTheme());
	const overview = card.props() as { rows: unknown[]; omitted: number };
	assert.ok(overview.omitted > 0);
	assert.ok(JSON.stringify(overview).length <= MAX_PROPS_CHARS);

	// With a tiny snapshot of just the huge item its row is always present.
	const hugeOnly: InjectionSnapshot = {
		groups: [{ source: EXT_SOURCE, items: [huge], totalTokens: 5000 }],
		totalTokens: 5000,
	};
	const hugeCard = new InjectionsWebCard({ snapshot: hugeOnly }, plainTheme());
	assert.ok(JSON.stringify(hugeCard.props()).length <= MAX_PROPS_CHARS);
	hugeCard.onMessage({ type: "open", row: 1 });
	const page = hugeCard.props() as {
		level: string;
		lines: string[];
		start: number;
		end: number;
		total: number;
	};
	assert.equal(page.level, "item");
	assert.ok(page.lines.length > 0);
	assert.ok(page.total > page.end);
	assert.ok(JSON.stringify(page).length <= MAX_PROPS_CHARS);
	hugeCard.onMessage({ type: "page", start: page.end });
	const next = hugeCard.props() as { start: number; end: number; total: number };
	assert.equal(next.start, page.end);
	assert.ok(next.end > next.start);
	assert.ok(JSON.stringify(next).length <= MAX_PROPS_CHARS);
});
