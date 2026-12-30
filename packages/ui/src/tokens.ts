/**
 * physgo-ui design tokens.
 *
 * Pure data and types: no Pi imports, no filesystem, no environment access.
 * All UI layers (shell, transcript, sidebar, dialogs, features) read colors
 * through these semantic roles only; features must not invent raw colors.
 */

export const THEME_TOKEN_NAMES = [
	// Surfaces & borders
	"surface",
	"surfaceRaised",
	"surfaceDim",
	"border",
	"borderMuted",
	// Text
	"text",
	"muted",
	"dim",
	"inverseText",
	"thinkingText",
	// Brand / interaction
	"accent",
	"accentShimmer",
	"activity",
	"promptBorder",
	"selectionBg",
	"userMessageBg",
	"userMessageHover",
	// Semantic
	"success",
	"warning",
	"error",
	"info",
	"permission",
	"planMode",
	"merged",
	// Tool cards / dots
	"toolCardBg",
	"toolCardBgDim",
	"toolTitle",
	"toolOutput",
	"toolDotExec",
	"toolDotRead",
	"toolDotWrite",
	"toolDotWeb",
	"toolDotTask",
	"toolDotOther",
	// Diff
	"diffAddedBg",
	"diffRemovedBg",
	"diffAddedWord",
	"diffRemovedWord",
	"diffContext",
	// Syntax highlighting
	"syntaxKeyword",
	"syntaxString",
	"syntaxNumber",
	"syntaxFunction",
	"syntaxType",
	"syntaxComment",
	"syntaxOperator",
	"syntaxPunctuation",
	"syntaxVariable",
	"syntaxConstant",
] as const;

export type ThemeTokenName = (typeof THEME_TOKEN_NAMES)[number];

export type ThemeTokens = Record<ThemeTokenName, string>;

export type Appearance = "dark" | "light";

export type ThemeFamilyId = "warm-clay" | "mist-blue" | "graphite-lavender" | "sakura";

export type ThemeId = ThemeFamilyId | "system-adaptive";

export interface ThemePalette {
	readonly id: ThemeId;
	readonly family: ThemeFamilyId | "system-adaptive";
	readonly appearance: Appearance;
	readonly displayName: string;
	readonly tokens: ThemeTokens;
}

export interface ThemeFamilyInfo {
	readonly id: ThemeFamilyId;
	readonly displayName: string;
	readonly description: string;
}

/** Candidate families (D-025/D-028: all selectable; final choice deferred to the user). */
export const THEME_FAMILIES: readonly ThemeFamilyInfo[] = [
	{
		id: "warm-clay",
		displayName: "Warm Clay / 暖陶",
		description:
			"Claude Code / DSH claude inspired: warm neutrals + terracotta accent, muted sage/amber/rose states.",
	},
	{
		id: "mist-blue",
		displayName: "Mist Blue / 雾蓝",
		description: "DSH default calm direction: warm off-white text + soft mist blue accent; cool surfaces.",
	},
	{
		id: "graphite-lavender",
		displayName: "Graphite Lavender / 石墨薰衣草",
		description: "Minimal near-neutral grayscale + lavender accent (DSH Codex-inspired).",
	},
	{
		id: "sakura",
		displayName: "Sakura / 樱",
		description: "Soft warm surfaces + sakura pink accent (DSH Sakura-inspired).",
	},
] as const;

/** `system-adaptive` is a mode that follows the terminal palette; it has no fixed hex table. */
export const SYSTEM_ADAPTIVE_THEME_ID = "system-adaptive" as const;

export function isThemeTokenName(value: unknown): value is ThemeTokenName {
	return typeof value === "string" && (THEME_TOKEN_NAMES as readonly string[]).includes(value);
}
