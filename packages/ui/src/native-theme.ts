/**
 * PhysGo position color slots (native UI theme helper).
 *
 * Pi's 56-token theme remains the base/fallback palette. PhysGo components can
 * resolve a position-specific slot (`<scope>.<token>` or an explicit slot in
 * SPECIAL_SLOT_FALLBACKS). A theme may override any slot independently in:
 *
 *   "physgo": { "colors": { "input.border": "#4A5568", ... } }
 *
 * Missing slots fall back to their historical Pi token, so existing themes and
 * test fakes keep rendering unchanged. A slot override never touches its
 * fallback token or any other slot.
 *
 * This module is self-contained and has no dependency on the legacy Pi
 * extension host or `@earendil-works/pi-coding-agent`.
 */

export interface PhysgoThemeLike {
	fg?(color: string, text: string): string;
	bg?(color: string, text: string): string;
	style?(text: string, options: { fg?: unknown; bg?: unknown }): string;
	getPhysgoSlotColor?(slot: string): unknown;
	getColorMode?(): string;
	appearance?: string;
	physgoSlots?: unknown;
}

const THEME_FOREGROUND_TOKENS = [
	"accent",
	"border",
	"borderAccent",
	"borderMuted",
	"success",
	"error",
	"warning",
	"muted",
	"dim",
	"text",
	"thinkingText",
	"scrollbarTrack",
	"scrollbarThumb",
	"searchMatchText",
	"userMessageText",
	"customMessageText",
	"customMessageLabel",
	"toolTitle",
	"toolOutput",
	"mdHeading",
	"mdLink",
	"mdLinkUrl",
	"mdCode",
	"mdCodeBlock",
	"mdCodeBlockBorder",
	"mdQuote",
	"mdQuoteBorder",
	"mdHr",
	"mdListBullet",
	"toolDiffAdded",
	"toolDiffRemoved",
	"toolDiffContext",
	"syntaxComment",
	"syntaxKeyword",
	"syntaxFunction",
	"syntaxVariable",
	"syntaxString",
	"syntaxNumber",
	"syntaxType",
	"syntaxOperator",
	"syntaxPunctuation",
	"thinkingOff",
	"thinkingMinimal",
	"thinkingLow",
	"thinkingMedium",
	"thinkingHigh",
	"thinkingXhigh",
	"thinkingMax",
	"bashMode",
] as const;

const THEME_BACKGROUND_TOKENS = [
	"selectedBg",
	"searchMatchBg",
	"userMessageBg",
	"customMessageBg",
	"toolPendingBg",
	"toolSuccessBg",
	"toolErrorBg",
] as const;

/** Pi foreground theme token names. */
export type ThemeColor = (typeof THEME_FOREGROUND_TOKENS)[number];

/** Pi background theme token names. */
export type ThemeBg = (typeof THEME_BACKGROUND_TOKENS)[number];

/** Any Pi theme token (foreground or background). */
export type ThemeToken = ThemeColor | ThemeBg;

/**
 * Structural theme surface used by native UI components. This mirrors the
 * public members of the legacy Pi Theme class without depending on it.
 */
export interface Theme extends PhysgoThemeLike {
	fg(color: ThemeColor, text: string): string;
	bg(color: ThemeBg, text: string): string;
	bold(text: string): string;
	getPhysgoSlotColor?(slot: string): unknown;
	getColorMode?(): string;
	getCacheRevision?(): number;
}

/** Theme tokens whose names can be used as the implicit fallback of a scoped slot. */
const PI_THEME_TOKENS = new Set<string>([...THEME_FOREGROUND_TOKENS, ...THEME_BACKGROUND_TOKENS]);

/**
 * Explicit slot fallbacks whose name is not a Pi theme token. `null` means
 * "leave the text unstyled unless the theme overrides this slot".
 */
export const SPECIAL_SLOT_FALLBACKS: Readonly<Record<string, string | null>> = {
	// Header positions (independent from accent/dim used elsewhere).
	"header.border": "accent",
	"header.wordmark": "accent",
	"header.wordmarkGo": "accent",
	"header.icon": "accent",
	"header.brand": "accent",
	"header.title": "accent",
	"header.model": "dim",
	"header.workspace": "dim",
	// Main editor / inline input surface.
	"input.text": null,
	"input.border": "borderMuted",
	"input.border.thinking.off": "thinkingOff",
	"input.border.thinking.minimal": "thinkingMinimal",
	"input.border.thinking.low": "thinkingLow",
	"input.border.thinking.medium": "thinkingMedium",
	"input.border.thinking.high": "thinkingHigh",
	"input.border.thinking.xhigh": "thinkingXhigh",
	"input.border.thinking.max": "thinkingMax",
	"input.border.bash": "bashMode",
	"input.autocomplete.selectedPrefix": "accent",
	"input.autocomplete.selectedText": "accent",
	"input.autocomplete.description": "muted",
	"input.autocomplete.scrollInfo": "muted",
	"input.autocomplete.noMatch": "muted",
	// Embedded editor working spinner + label (independent from the fixed border).
	"input.status.working": "error",
	// Tool error text positions (white overrides by theme; keep error status dot/border independent).
	"tools.errorTitle": "text",
	"tools.errorDetail": "text",
	"tools.errorOutput": "text",
	// Discuss composer (independent from main editor and transcript).
	"discuss.composer.text": null,
	"discuss.composer.autocomplete.selectedPrefix": "accent",
	"discuss.composer.autocomplete.selectedText": "accent",
	"discuss.composer.autocomplete.description": "dim",
	"discuss.composer.autocomplete.scrollInfo": "dim",
	"discuss.composer.autocomplete.noMatch": "dim",
};

/** Return the historical Pi token fallback for a slot, or null for unstyled. */
export function fallbackTokenForSlot(slot: string): string | null {
	if (Object.hasOwn(SPECIAL_SLOT_FALLBACKS, slot)) {
		return SPECIAL_SLOT_FALLBACKS[slot] ?? null;
	}
	const dot = slot.lastIndexOf(".");
	const suffix = dot >= 0 ? slot.slice(dot + 1) : slot;
	return PI_THEME_TOKENS.has(suffix) ? suffix : null;
}

function slotOverride(theme: PhysgoThemeLike, slot: string): unknown {
	try {
		if (typeof theme?.getPhysgoSlotColor === "function") {
			return theme.getPhysgoSlotColor(slot);
		}
		const extra = theme?.physgoSlots;
		if (extra instanceof Map) return extra.get(slot);
		if (extra && typeof extra === "object") return (extra as Record<string, unknown>)[slot];
	} catch {
		// Old/fake themes may expose partial methods; fall back to tokens below.
	}
	return undefined;
}

function paintOverride(theme: PhysgoThemeLike, slot: string, text: string, mode: "fg" | "bg"): string | undefined {
	const color = slotOverride(theme, slot);
	if (color === undefined) return undefined;
	try {
		if (typeof theme.style === "function") {
			return theme.style(text, mode === "fg" ? { fg: color } : { bg: color });
		}
	} catch {
		// Fall back to the token below when a legacy theme cannot paint literals.
	}
	return undefined;
}

/** Paint a foreground slot, returning undefined when the slot has no theme override. */
export function paintSlotFgOverride(theme: PhysgoThemeLike, slot: string, text: string): string | undefined {
	return paintOverride(theme, slot, text, "fg");
}

/** Paint a background slot, returning undefined when the slot has no theme override. */
export function paintSlotBgOverride(theme: PhysgoThemeLike, slot: string, text: string): string | undefined {
	return paintOverride(theme, slot, text, "bg");
}

/** Paint text through an independent position slot, with a Pi token fallback. */
export function slotFg(theme: PhysgoThemeLike, slot: string, text: string): string {
	const overridden = paintSlotFgOverride(theme, slot, text);
	if (overridden !== undefined) return overridden;
	const fallback = fallbackTokenForSlot(slot);
	if (fallback === null) return text;
	return typeof theme?.fg === "function" ? theme.fg(fallback, text) : text;
}

/** Paint a background through an independent position slot, with a Pi token fallback. */
export function slotBg(theme: PhysgoThemeLike, slot: string, text: string): string {
	const overridden = paintSlotBgOverride(theme, slot, text);
	if (overridden !== undefined) return overridden;
	const fallback = fallbackTokenForSlot(slot);
	if (fallback === null) return text;
	return typeof theme?.bg === "function" ? theme.bg(fallback, text) : text;
}

const scopedCache = new WeakMap<object, Map<string, PhysgoThemeLike>>();
const THEME_SCOPE = Symbol.for("@physgo/ui/theme-scope");

/**
 * Return a theme proxy whose `fg(token, text)` / `bg(token, text)` calls resolve
 * slots `<scope>.<token>` / `<scope>.bg.<token>`. Nested scopes compose: the
 * current (outermost wrapper) scope's slot wins, then the wrapped scope's slot,
 * and finally the original Pi token fallback.
 */
export function scopedTheme<T extends PhysgoThemeLike>(theme: T, scope: string): T {
	if (!theme || typeof theme.fg !== "function" || !scope) return theme;
	// Re-wrapping an already scoped proxy with the same scope adds a layer with identical semantics.
	if ((theme as any)[THEME_SCOPE] === scope) return theme;
	let byScope = scopedCache.get(theme as object);
	if (!byScope) {
		byScope = new Map();
		scopedCache.set(theme as object, byScope);
	}
	const cached = byScope.get(scope);
	if (cached) return cached as T;

	// Cache derived/bound functions per proxy so hot rendering paths don't allocate a
	// new closure on every `theme.fg()/bg()/getPhysgoSlotColor()` access.
	const methodCache = new Map<PropertyKey, unknown>();
	const proxy = new Proxy(theme, {
		get(target, property) {
			if (property === THEME_SCOPE) return scope;
			const cached = methodCache.get(property);
			if (cached !== undefined) return cached;
			if (property === "fg") {
				const fn = (color: string, text: string) =>
					slotFg(target as PhysgoThemeLike, `${scope}.${String(color)}`, text);
				methodCache.set(property, fn);
				return fn;
			}
			if (property === "bg") {
				const fn = (color: string, text: string) =>
					slotBg(target as PhysgoThemeLike, `${scope}.bg.${String(color)}`, text);
				methodCache.set(property, fn);
				return fn;
			}
			const value = Reflect.get(target, property, target);
			if (typeof value === "function") {
				const bound = value.bind(target);
				methodCache.set(property, bound);
				return bound;
			}
			return value;
		},
	});
	byScope.set(scope, proxy);
	return proxy as T;
}
