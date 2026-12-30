import assert from "node:assert/strict";
import { test } from "node:test";
import type { PhysgoThemeLike } from "../src/native-theme.ts";
import {
	fallbackTokenForSlot,
	paintSlotBgOverride,
	paintSlotFgOverride,
	SPECIAL_SLOT_FALLBACKS,
	scopedTheme,
	slotBg,
	slotFg,
} from "../src/native-theme.ts";

function makeTheme(slots?: unknown, extra: Partial<PhysgoThemeLike> = {}): PhysgoThemeLike {
	return {
		fg: (color, text) => `<fg:${color}>${text}</fg>`,
		bg: (color, text) => `<bg:${color}>${text}</bg>`,
		style: (text, options) => {
			const parts: string[] = [];
			if (options.fg !== undefined) parts.push(`fg=${String(options.fg)}`);
			if (options.bg !== undefined) parts.push(`bg=${String(options.bg)}`);
			return `<style:${parts.join(",")}>${text}</style>`;
		},
		getColorMode: () => "truecolor",
		appearance: "dark",
		physgoSlots: slots,
		...extra,
	};
}

test("fallbackTokenForSlot resolves special slots, Pi suffixes, and unstyled slots", () => {
	assert.equal(fallbackTokenForSlot("header.wordmark"), "accent");
	assert.equal(fallbackTokenForSlot("input.border"), "borderMuted");
	assert.equal(fallbackTokenForSlot("input.border.thinking.medium"), "thinkingMedium");
	assert.equal(fallbackTokenForSlot("input.autocomplete.description"), "muted");
	assert.equal(fallbackTokenForSlot("input.status.working"), "error");
	assert.equal(fallbackTokenForSlot("tools.errorTitle"), "text");
	assert.equal(fallbackTokenForSlot("input.text"), null);
	assert.equal(fallbackTokenForSlot("discuss.composer.text"), null);
	assert.equal(fallbackTokenForSlot("footer.dim"), "dim");
	assert.equal(fallbackTokenForSlot("custom.accent"), "accent");
	assert.equal(fallbackTokenForSlot("accent"), "accent");
	assert.equal(fallbackTokenForSlot("unknown.token"), null);
	assert.equal(fallbackTokenForSlot(""), null);
	assert.equal(SPECIAL_SLOT_FALLBACKS["input.text"], null);
	assert.equal(SPECIAL_SLOT_FALLBACKS["header.wordmark"], "accent");
});

test("slot overrides paint fg and bg independently and take precedence over fallback tokens", () => {
	const theme = makeTheme({
		"header.wordmark": "#112233",
		"input.background": "#445566",
		"dialog.bg.toolPendingBg": "#010203",
	});

	assert.equal(paintSlotFgOverride(theme, "header.wordmark", "W"), "<style:fg=#112233>W</style>");
	assert.equal(paintSlotBgOverride(theme, "header.wordmark", "W"), "<style:bg=#112233>W</style>");
	assert.equal(paintSlotBgOverride(theme, "input.background", "I"), "<style:bg=#445566>I</style>");
	assert.equal(paintSlotFgOverride(theme, "input.background", "I"), "<style:fg=#445566>I</style>");
	assert.equal(slotFg(theme, "header.wordmark", "W"), "<style:fg=#112233>W</style>");
	assert.equal(slotBg(theme, "input.background", "I"), "<style:bg=#445566>I</style>");
	assert.equal(paintSlotFgOverride(theme, "header.wordmark.missing", "W"), undefined);

	// An override on one slot never changes the base token or another slot.
	assert.equal(theme.fg?.("accent", "A"), "<fg:accent>A</fg>");
	assert.equal(slotFg(theme, "header.title", "T"), "<fg:accent>T</fg>");

	const dialog = scopedTheme(theme, "dialog");
	assert.equal(dialog.bg?.("toolPendingBg", "P"), "<style:bg=#010203>P</style>");
	assert.equal(theme.bg?.("toolPendingBg", "P"), "<bg:toolPendingBg>P</bg>");
});

test("missing overrides fall back to historical Pi tokens and special null slots stay unstyled", () => {
	const theme = makeTheme({});

	assert.equal(slotFg(theme, "header.wordmark", "W"), "<fg:accent>W</fg>");
	assert.equal(slotFg(theme, "footer.dim", "F"), "<fg:dim>F</fg>");
	assert.equal(slotFg(theme, "custom.border", "B"), "<fg:border>B</fg>");
	assert.equal(slotBg(theme, "dialog.bg.toolPendingBg", "P"), "<bg:toolPendingBg>P</bg>");
	assert.equal(slotBg(theme, "custom.selectedBg", "S"), "<bg:selectedBg>S</bg>");
	assert.equal(slotFg(theme, "input.text", "I"), "I");
	assert.equal(slotBg(theme, "input.text", "I"), "I");
	assert.equal(slotFg(theme, "discuss.composer.text", "D"), "D");
	assert.equal(slotFg(theme, "unknown.whatever", "U"), "U");

	const footer = scopedTheme(theme, "footer");
	assert.equal(footer.fg?.("dim", "F"), theme.fg?.("dim", "F"));
	assert.equal(footer.bg?.("selectedBg", "S"), theme.bg?.("selectedBg", "S"));

	const sidebar = scopedTheme(theme, "sidebar");
	assert.equal(sidebar.fg?.("dim", "S"), "<fg:dim>S</fg>");
	assert.equal(sidebar.bg?.("toolPendingBg", "S"), "<bg:toolPendingBg>S</bg>");

	// scoped `input.text` maps to a special null slot, not the `text` token.
	const input = scopedTheme(theme, "input");
	assert.equal(input.fg?.("text", "T"), "T");
});

test("scopedTheme caches proxies, composes nested scopes, and preserves fallback order", () => {
	const theme = makeTheme({
		"subagents.discuss.accent": "#111111",
		"discuss.composer.accent": "#222222",
		"outer.border": "#445566",
		"inner.border": "#778899",
	});

	const outer = scopedTheme(theme, "outer");
	const inner = scopedTheme(outer, "inner");
	assert.equal(outer.fg?.("border", "X"), "<style:fg=#445566>X</style>");
	assert.equal(inner.fg?.("border", "X"), "<style:fg=#778899>X</style>");
	assert.equal(theme.fg?.("border", "X"), "<fg:border>X</fg>");

	const discuss = scopedTheme(theme, "subagents.discuss");
	const composer = scopedTheme(discuss, "discuss.composer");
	assert.equal(composer.fg?.("accent", "C"), "<style:fg=#222222>C</style>");
	assert.equal(discuss.fg?.("accent", "D"), "<style:fg=#111111>D</style>");

	// Missing inner slot falls through to the wrapped (outer) scope slot.
	const outerOnly = makeTheme({ "subagents.discuss.accent": "#333333" });
	const nestedOuterOnly = scopedTheme(scopedTheme(outerOnly, "subagents.discuss"), "discuss.composer");
	assert.equal(nestedOuterOnly.fg?.("accent", "C"), "<style:fg=#333333>C</style>");

	// Missing both scopes falls through to the original Pi token.
	const noSlots = makeTheme({});
	const nestedFallback = scopedTheme(scopedTheme(noSlots, "subagents.discuss"), "discuss.composer");
	assert.equal(nestedFallback.fg?.("accent", "C"), noSlots.fg?.("accent", "C"));
	assert.equal(nestedFallback.fg?.("accent", "C"), "<fg:accent>C</fg>");

	// Cache identity: same base+scope returns the same proxy, different scope differs.
	const a = scopedTheme(theme, "cached");
	const b = scopedTheme(theme, "cached");
	const other = scopedTheme(theme, "other-scope");
	assert.equal(a, b);
	assert.notEqual(a, other);
	assert.equal(scopedTheme(a, "cached"), a);
	assert.notEqual(scopedTheme(makeTheme({}), "cached"), scopedTheme(makeTheme({}), "cached"));

	// Derived/bound methods are cached per proxy.
	assert.equal(a.fg, a.fg);
	assert.equal(a.bg, a.bg);
	assert.equal(a.getColorMode, a.getColorMode);

	// Wrapped method calls bind to the theme, not to the proxy.
	const withMethod = makeTheme(undefined, {
		getPhysgoSlotColor: (slot) => (slot === "cache.border" ? "#123456" : undefined),
	});
	const cachedMethod = scopedTheme(withMethod, "cache");
	assert.equal(cachedMethod.getPhysgoSlotColor, cachedMethod.getPhysgoSlotColor);
	assert.equal(cachedMethod.fg?.("border", "B"), "<style:fg=#123456>B</style>");
});

test("physgoSlots accepts Map and plain object, with method accessor precedence", () => {
	const mapTheme = makeTheme(
		new Map([
			["header.wordmark", "#AA0000"],
			["input.border", "#00AA00"],
		]),
	);
	assert.equal(slotFg(mapTheme, "header.wordmark", "W"), "<style:fg=#AA0000>W</style>");
	assert.equal(slotFg(mapTheme, "input.border", "I"), "<style:fg=#00AA00>I</style>");
	assert.equal(slotFg(mapTheme, "header.title", "T"), "<fg:accent>T</fg>");
	assert.equal(slotBg(mapTheme, "header.wordmark", "W"), "<style:bg=#AA0000>W</style>");

	const objectTheme = makeTheme({
		"header.wordmark": "#BB0000",
		"input.bg": "#CC0000",
	});
	assert.equal(slotFg(objectTheme, "header.wordmark", "W"), "<style:fg=#BB0000>W</style>");
	assert.equal(slotBg(objectTheme, "input.bg", "I"), "<style:bg=#CC0000>I</style>");
	assert.equal(slotFg(objectTheme, "header.title", "T"), "<fg:accent>T</fg>");

	const methodTheme = makeTheme(
		{ "header.wordmark": "#111111" },
		{ getPhysgoSlotColor: (slot) => (slot === "header.wordmark" ? "#222222" : undefined) },
	);
	assert.equal(slotFg(methodTheme, "header.wordmark", "W"), "<style:fg=#222222>W</style>");

	const missingMapTheme = makeTheme(new Map<string, string>());
	assert.equal(paintSlotFgOverride(missingMapTheme, "header.wordmark", "W"), undefined);
});

test("invalid or empty themes fall back safely without throwing", () => {
	const empty: PhysgoThemeLike = {};
	assert.equal(paintSlotFgOverride(empty, "header.wordmark", "W"), undefined);
	assert.equal(slotFg(empty, "header.wordmark", "W"), "W");
	assert.equal(slotBg(empty, "header.wordmark", "W"), "W");
	assert.equal(slotFg(empty, "input.text", "I"), "I");

	const nullTheme = null as unknown as PhysgoThemeLike;
	assert.equal(slotFg(nullTheme, "header.wordmark", "W"), "W");
	assert.equal(slotBg(nullTheme, "header.wordmark", "W"), "W");

	const undefinedTheme = undefined as unknown as PhysgoThemeLike;
	assert.equal(slotFg(undefinedTheme, "header.wordmark", "W"), "W");

	// Failing style painter falls back to the token.
	const throwingStyle = makeTheme(
		{ "header.wordmark": "#123456" },
		{
			style: () => {
				throw new Error("style broken");
			},
		},
	);
	assert.equal(paintSlotFgOverride(throwingStyle, "header.wordmark", "W"), undefined);
	assert.equal(slotFg(throwingStyle, "header.wordmark", "W"), "<fg:accent>W</fg>");

	// Failing slot accessor falls back to the token.
	const throwingAccessor = makeTheme(
		{ "header.wordmark": "#123456" },
		{
			getPhysgoSlotColor: () => {
				throw new Error("slot accessor broken");
			},
		},
	);
	assert.equal(slotFg(throwingAccessor, "header.wordmark", "W"), "<fg:accent>W</fg>");

	// Throwing physgoSlots getter is also contained.
	const throwingSlots = makeTheme(undefined);
	Object.defineProperty(throwingSlots, "physgoSlots", {
		get() {
			throw new Error("slots getter broken");
		},
	});
	assert.equal(slotFg(throwingSlots, "header.wordmark", "W"), "<fg:accent>W</fg>");

	// Override without a style method cannot paint literals; fall back to token.
	const noStyle = makeTheme({ "header.wordmark": "#123456" }, { style: undefined });
	assert.equal(paintSlotFgOverride(noStyle, "header.wordmark", "W"), undefined);
	assert.equal(slotFg(noStyle, "header.wordmark", "W"), "<fg:accent>W</fg>");

	// Malformed physgoSlots values are ignored.
	const malformed = makeTheme("not-a-map");
	assert.equal(slotFg(malformed, "header.wordmark", "W"), "<fg:accent>W</fg>");
	const malformedMapValue = makeTheme(new Map<string, unknown>([["header.wordmark", undefined]]));
	assert.equal(slotFg(malformedMapValue, "header.wordmark", "W"), "<fg:accent>W</fg>");

	// scopedTheme returns invalid/empty scopes untouched.
	const valid = makeTheme({});
	assert.equal(scopedTheme(valid, ""), valid);
	assert.equal(scopedTheme(empty, "header"), empty);
	assert.equal(scopedTheme(null as unknown as PhysgoThemeLike, "header"), null);
});

test("type structure accepts partial structural themes and preserves generic return type", () => {
	const structural: PhysgoThemeLike = {
		fg: (color, text) => `${color}:${text}`,
		bg: (color, text) => `${color}:${text}`,
		style: (text, options) => `${String(options.fg)}${String(options.bg)}${text}`,
		getPhysgoSlotColor: () => undefined,
		getColorMode: () => "truecolor",
		appearance: "dark",
		physgoSlots: new Map<string, string>(),
	};
	const minimal: PhysgoThemeLike = { fg: (color, text) => `${color}:${text}` };
	const partial: PhysgoThemeLike = {};

	const scoped: PhysgoThemeLike = scopedTheme(structural, "header");
	const scopedMinimal: PhysgoThemeLike = scopedTheme(minimal, "header");
	const scopedPartial: PhysgoThemeLike = scopedTheme(partial, "header");
	const fallbacks: Readonly<Record<string, string | null>> = SPECIAL_SLOT_FALLBACKS;

	assert.equal(typeof structural.fg, "function");
	assert.equal(typeof structural.getPhysgoSlotColor, "function");
	assert.equal(scopedPartial, partial);
	assert.notEqual(scoped, structural);
	assert.equal(slotFg(minimal, "header.wordmark", "W"), "accent:W");
	assert.equal(slotBg(minimal, "header.wordmark", "W"), "W");
	assert.equal(scopedMinimal.fg?.("wordmark", "W"), "accent:W");
	assert.equal(fallbacks["header.wordmark"], "accent");
});
