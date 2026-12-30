/**
 * Override-only user configuration.
 *
 * Defaults live in this module; the global
 * `<agent dir>/context-view.json` carries overrides only. The
 * file is never auto-created and never backfilled automatically, so later
 * default changes still reach users who did not override them. Only the
 * explicit `/context config` writes defaults: it creates the file or adds the
 * missing keys. An absent file or omitted value is silent; unreadable,
 * unparseable, and invalid configuration warns and degrades to defaults
 * instead of failing a view.
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { ThemeColor } from "@earendil-works/pi-coding-agent";

/** Global override file; project-local configuration is intentionally unsupported. */
export const CONFIG_FILE_NAME = "context-view.json";

/** Category id of the legend and map rows tracking the auto-compaction reserve. */
export const AUTO_COMPACT_BUFFER_CATEGORY_ID = "auto-compact-buffer";
/** Category id of the legend and map rows tracking unoccupied context. */
export const FREE_SPACE_CATEGORY_ID = "free-space";

/** Color of a usage category without its own configurable entry, such as a tool-output child. */
const FALLBACK_CATEGORY_COLOR: CategoryColor = "ctx:fallback";

/** Literal color values, accepted as `#rgb` or `#rrggbb` in either case. */
const HEX_COLOR_PATTERN = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** Pi foreground theme color keys a configured category may name. */
export const THEME_COLOR_NAMES = [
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
] as const satisfies readonly ThemeColor[];

/** Resolves to its argument only for `never`, turning a non-empty type into a compile error. */
type AssertNever<T extends never> = T;

/**
 * Compile-time proof that the list above stays complete. `satisfies` alone
 * rejects only removed or renamed keys; this fails the build when pi adds a
 * theme color, which would otherwise be silently rejected as unconfigurable.
 */
type _EveryThemeColorIsListed = AssertNever<Exclude<ThemeColor, (typeof THEME_COLOR_NAMES)[number]>>;

/**
 * Every configurable usage color: the category id the view resolves, the flat
 * config key overriding it, and the built-in default. Listed in legend order,
 * which a created override file reproduces.
 *
 * Every category owns a unique `ctx:<category>` slot (no category shares a
 * palette key with another). Legacy short names below remain accepted for old
 * `context-view.json` files but are never referenced by defaults.
 */
export const CONTEXT_PALETTE_DARK = {
	"system-prompt": "#7FA3E8",
	"context-files": "#6BB5C2",
	skills: "#6FC0AC",
	"built-in-tools": "#B5CCF7",
	"custom-tools": "#AF96E0",
	"mcp-tools": "#A0D8DF",
	"user-messages": "#86C596",
	"assistant-messages": "#B4DFBC",
	"assistant-thinking": "#D0BCF2",
	"tool-calls": "#D99AAE",
	"tool-output": "#929BA9",
	extensions: "#A5DDD2",
	"compacted-data": "#929BA9",
	"auto-compact-buffer": "#929BA9",
	"free-space": "#929BA9",
	fallback: "#929BA9",
	// Legacy palette names kept for backward compatibility with old configs.
	blue1: "#7FA3E8",
	blue2: "#B5CCF7",
	cyan1: "#6BB5C2",
	cyan2: "#A0D8DF",
	teal1: "#6FC0AC",
	teal2: "#A5DDD2",
	violet1: "#AF96E0",
	violet2: "#D0BCF2",
	green1: "#86C596",
	green2: "#B4DFBC",
	rose1: "#D99AAE",
	neutral: "#929BA9",
} as const;
export const CONTEXT_PALETTE_LIGHT = {
	"system-prompt": "#234F9A",
	"context-files": "#195E67",
	skills: "#20655D",
	"built-in-tools": "#3766B5",
	"custom-tools": "#5B4296",
	"mcp-tools": "#24717B",
	"user-messages": "#23683A",
	"assistant-messages": "#357A4C",
	"assistant-thinking": "#6B50A8",
	"tool-calls": "#8A4159",
	"tool-output": "#606872",
	extensions: "#2B756D",
	"compacted-data": "#606872",
	"auto-compact-buffer": "#606872",
	"free-space": "#606872",
	fallback: "#606872",
	// Legacy palette names kept for backward compatibility with old configs.
	blue1: "#234F9A",
	blue2: "#3766B5",
	cyan1: "#195E67",
	cyan2: "#24717B",
	teal1: "#20655D",
	teal2: "#2B756D",
	violet1: "#5B4296",
	violet2: "#6B50A8",
	green1: "#23683A",
	green2: "#357A4C",
	rose1: "#8A4159",
	neutral: "#606872",
} as const;
export type ContextPaletteSlot = keyof typeof CONTEXT_PALETTE_DARK;
export type ContextPaletteColor = `ctx:${ContextPaletteSlot}`;
const CONTEXT_PALETTE_NAMES: readonly string[] = Object.keys(CONTEXT_PALETTE_DARK).map((slot) => `ctx:${slot}`);

const CATEGORY_COLOR_SPECS = {
	"system-prompt": { key: "systemPromptColor", color: "ctx:system-prompt" },
	"context-files": { key: "instructionFilesColor", color: "ctx:context-files" },
	skills: { key: "skillsColor", color: "ctx:skills" },
	"built-in-tools": { key: "builtInToolsColor", color: "ctx:built-in-tools" },
	"custom-tools": { key: "customToolsColor", color: "ctx:custom-tools" },
	"mcp-tools": { key: "mcpToolsColor", color: "ctx:mcp-tools" },
	"user-messages": { key: "userMessagesColor", color: "ctx:user-messages" },
	"assistant-messages": { key: "assistantMessagesColor", color: "ctx:assistant-messages" },
	"assistant-thinking": { key: "assistantThinkingColor", color: "ctx:assistant-thinking" },
	"tool-calls": { key: "toolCallsColor", color: "ctx:tool-calls" },
	"tool-output": { key: "toolOutputColor", color: "ctx:tool-output" },
	extensions: { key: "extensionsColor", color: "ctx:extensions" },
	"compacted-data": { key: "compactedDataColor", color: "ctx:compacted-data" },
	[AUTO_COMPACT_BUFFER_CATEGORY_ID]: { key: "autoCompactBufferColor", color: "ctx:auto-compact-buffer" },
	[FREE_SPACE_CATEGORY_ID]: { key: "freeSpaceColor", color: "ctx:free-space" },
} as const satisfies Record<string, { readonly key: string; readonly color: CategoryColor }>;

/** Flat config key of one configurable category color. */
type ConfigKey = (typeof CATEGORY_COLOR_SPECS)[keyof typeof CATEGORY_COLOR_SPECS]["key"];

/** Config keys mapped to the category they color. */
const CONFIG_KEY_CATEGORIES: ReadonlyMap<string, string> = new Map(
	Object.entries(CATEGORY_COLOR_SPECS).map(([categoryId, spec]) => [spec.key, categoryId]),
);

/** Cell counts a configured map dimension may request; the viewport clamps further at render time. */
const MINIMUM_MAP_CELLS = 4;
const MAXIMUM_MAP_CELLS = 64;

/**
 * Both configurable map dimensions: the geometry field, the flat config key
 * overriding it, and the built-in default a created override file reproduces.
 */
const MAP_SIZE_SPECS = {
	columns: { key: "mapCols", cells: 16 },
	rows: { key: "mapRows", cells: 16 },
} as const satisfies Record<string, { readonly key: string; readonly cells: number }>;

/** Geometry field of one configurable map dimension. */
type MapSizeField = keyof typeof MAP_SIZE_SPECS;

/** Config keys mapped to the map dimension they size. */
const CONFIG_KEY_MAP_FIELDS: ReadonlyMap<string, MapSizeField> = new Map(
	Object.entries(MAP_SIZE_SPECS).map(([field, spec]) => [spec.key, field as MapSizeField]),
);

/** Config key of the switch that lets a view start the silent probe on its own. */
const AUTO_PROBING_KEY = "autoProbing";

/** Built-in probing switch: enabled, so a view opened before any request can still capture one. */
const DEFAULT_AUTO_PROBING = false;

/**
 * Renamed keys still honored, mapped to their current name, so a rename never
 * silently drops an override an existing file already carries. The value type
 * fails the build when a rename points at a key no category declares.
 */
const RENAMED_CONFIG_KEYS: ReadonlyMap<string, ConfigKey> = new Map([
	["memoryColor", "instructionFilesColor"],
	["systemToolsColor", "builtInToolsColor"],
	["agentTextMessagesColor", "assistantMessagesColor"],
	["agentThinkingMessagesColor", "assistantThinkingColor"],
	["agentToolCallMessagesColor", "toolCallsColor"],
	["extensionMessagesColor", "extensionsColor"],
]);

/** Fast runtime membership check for configured Pi foreground color names. */
const THEME_COLORS: ReadonlySet<string> = new Set(THEME_COLOR_NAMES);

/** Theme-independent color, always stored expanded to a lowercase `#rrggbb`. */
export type HexColor = `#${string}`;

/**
 * One configured color: a pi theme color key, which follows theme changes, or
 * a literal hex value, which stays fixed across themes.
 */
export type CategoryColor = ThemeColor | HexColor | ContextPaletteColor;

/** Resolved color of each configurable usage category, keyed by category id. */
export type CategoryColors = ReadonlyMap<string, CategoryColor>;

/** Requested context-map geometry in cells, before the viewport clamps it. */
export interface MapSize {
	readonly columns: number;
	readonly rows: number;
}

/** Fixed map glyphs (the former Square style), each exactly one terminal cell wide. */
export interface IconStyle {
	/** Cell inside the auto-compaction reserve. */
	readonly buffer: string;
	/** Unoccupied cell. */
	readonly free: string;
	/** Cell shared by several categories. */
	readonly partial: string;
	/** Cell holding a single category. */
	readonly full: string;
	/** Cell of compacted data. */
	readonly compacted: string;
}

/** All user-configurable state of one runtime. */
export interface ContextViewConfig {
	readonly categoryColors: CategoryColors;
	readonly mapSize: MapSize;
	/** Whether a view opened before any captured request may start the silent probe. */
	readonly autoProbing: boolean;
}

/** Configuration for one view open, with the problems that degraded it to defaults. */
export interface ConfigLoadResult {
	readonly config: ContextViewConfig;
	/** Empty when the file is absent or fully valid; reported once per file revision. */
	readonly warnings: readonly string[];
}

/**
 * Outcome of explicitly writing the built-in defaults:
 *   created     no file existed, so one holding every default was created
 *   completed   the existing file gained the keys it was missing
 *   unchanged   the existing file already had every key
 *   failed      nothing was written
 */
export type ConfigDefaultsResult =
	| { readonly type: "created"; readonly filePath: string }
	| { readonly type: "completed"; readonly filePath: string }
	| { readonly type: "unchanged"; readonly filePath: string }
	| { readonly type: "failed"; readonly filePath: string; readonly reason: string };

/** Built-in colors, used whenever the file omits or misconfigures a category. */
export const DEFAULT_CATEGORY_COLORS: CategoryColors = new Map(
	Object.entries(CATEGORY_COLOR_SPECS).map(([categoryId, spec]) => [categoryId, spec.color] as const),
);

/** Built-in map geometry, used whenever the file omits or misconfigures a dimension. */
export const DEFAULT_MAP_SIZE: MapSize = {
	columns: MAP_SIZE_SPECS.columns.cells,
	rows: MAP_SIZE_SPECS.rows.cells,
};

/** Fixed map glyphs (the former Square icon style); no runtime style switching. */
export const DEFAULT_ICON_STYLE: IconStyle = {
	buffer: "⛝",
	free: "⛶",
	partial: "◧",
	full: "■",
	compacted: "▦",
};

/** Configuration used when no override file exists. */
export const DEFAULT_CONFIG: ContextViewConfig = {
	categoryColors: DEFAULT_CATEGORY_COLORS,
	mapSize: DEFAULT_MAP_SIZE,
	autoProbing: DEFAULT_AUTO_PROBING,
};

/** Path of the override file under an explicit agent directory. */
export function getConfigFilePath(agentDir: string): string {
	return join(agentDir, CONFIG_FILE_NAME);
}

/**
 * Write every built-in default the global override file lacks. Without a
 * file, a single atomic `O_EXCL` write creates it with every default, so a
 * concurrent creator loses the race instead of the file's content. An existing
 * file only gains its missing keys: present values stay as they are, even
 * invalid ones, and a renamed key's old name counts as present.
 */
export function writeConfigDefaults(filePath: string): ConfigDefaultsResult {
	try {
		// Separate from the write below: mkdir also reports EEXIST, for a parent that is a file
		mkdirSync(dirname(filePath), { recursive: true });
	} catch (error) {
		return { type: "failed", filePath, reason: describeError(error) };
	}
	try {
		writeFileSync(filePath, serializeDefaultConfig(), { encoding: "utf8", flag: "wx" });
		return { type: "created", filePath };
	} catch (error) {
		if (!hasErrorCode(error, "EEXIST")) return { type: "failed", filePath, reason: describeError(error) };
	}

	return addMissingDefaults(filePath);
}

/**
 * Per-runtime configuration cache.
 *
 * The file is read lazily on the first view open, then re-read only after its
 * modification time changes, so edits apply without restarting pi.
 */
export class ConfigStore {
	private readonly filePath: string;
	private cached: ContextViewConfig = DEFAULT_CONFIG;
	private cachedModifiedTime: number | undefined;
	private pendingWarnings: readonly string[] = [];
	private loaded = false;

	/** Create a store over an explicit override file path. */
	public constructor(filePath: string) {
		this.filePath = filePath;
	}

	/**
	 * Configuration for one view open. Warnings are returned once per file
	 * revision, so reopening a view never repeats a report for an unchanged file.
	 */
	public load(): ConfigLoadResult {
		const modifiedTime = readModifiedTime(this.filePath);
		if (!this.loaded || modifiedTime !== this.cachedModifiedTime) {
			const result = loadConfigFile(this.filePath);
			this.cached = result.config;
			this.pendingWarnings = result.warnings;
			this.cachedModifiedTime = modifiedTime;
			this.loaded = true;
		}

		const warnings = this.pendingWarnings;
		this.pendingWarnings = [];

		return { config: this.cached, warnings };
	}
}

/** Read and validate one override file; a missing file yields defaults without warnings. */
export function loadConfigFile(filePath: string): ConfigLoadResult {
	let text: string;
	try {
		text = readFileSync(filePath, "utf8");
	} catch (error) {
		// An absent file is the expected state for users who never configured anything
		if (hasErrorCode(error, "ENOENT")) return { config: DEFAULT_CONFIG, warnings: [] };
		return degraded(`Cannot read ${filePath}: ${describeError(error)}.`);
	}
	try {
		return applyOverrides(JSON.parse(text));
	} catch (error) {
		return degraded(`Cannot parse ${filePath}: ${describeError(error)}.`);
	}
}

/** Color of one usage category, falling back for categories without a configurable entry. */
export function resolveCategoryColor(colors: CategoryColors, categoryId: string | undefined): CategoryColor {
	if (categoryId === undefined) return FALLBACK_CATEGORY_COLOR;

	return colors.get(categoryId) ?? FALLBACK_CATEGORY_COLOR;
}

/** Whether a resolved color is a literal value rather than a theme color key. */
export function isHexColor(color: CategoryColor): color is HexColor {
	return color.startsWith("#");
}

/**
 * Append the built-in defaults an existing file lacks, keeping its layout. An
 * unparseable file is left untouched and reported as a failure.
 */
function addMissingDefaults(filePath: string): ConfigDefaultsResult {
	try {
		const text = readConfigText(filePath);
		if (text === undefined) throw new Error("the file was removed while it was being updated");

		const raw = parseConfigObject(text);
		const missing = listMissingDefaults(raw);
		if (missing.length === 0) return { type: "unchanged", filePath };

		writeFileSync(filePath, appendEntries(text, raw, missing), "utf8");

		return { type: "completed", filePath };
	} catch (error) {
		return { type: "failed", filePath, reason: describeError(error) };
	}
}

/**
 * Default entries whose key the file lacks, in the order a created file lists
 * them. An old name of a renamed key counts as its current name, so the added
 * default never overrides the value the alias already sets.
 */
function listMissingDefaults(raw: object): ConfigEntry[] {
	const present = new Set(Object.keys(raw).map((key) => RENAMED_CONFIG_KEYS.get(key) ?? key));
	return listDefaultEntryGroups()
		.flat()
		.filter(([key]) => !present.has(key));
}

/** Text of the override file, or `undefined` while it does not exist. */
function readConfigText(filePath: string): string | undefined {
	try {
		return readFileSync(filePath, "utf8");
	} catch (error) {
		if (hasErrorCode(error, "ENOENT")) return undefined;
		throw error;
	}
}

/** One key and value of the override file. */
type ConfigEntry = readonly [string, unknown];

/** Parse override file text, throwing for text that is not a JSON object. */
function parseConfigObject(text: string): object {
	const raw: unknown = JSON.parse(text);
	if (typeof raw !== "object" || raw === null || Array.isArray(raw))
		throw new Error(`${CONFIG_FILE_NAME} must contain a JSON object`);

	return raw;
}

/** Add entries after the last one of the root object, keeping the layout before them. */
function appendEntries(text: string, raw: object, entries: readonly ConfigEntry[]): string {
	const end = text.lastIndexOf("}");
	const head = text.slice(0, end).trimEnd();
	const separator = head.endsWith("{") ? "" : ",";
	const body = entries.map(serializeConfigEntry).join(",\n");
	const edited = `${head}${separator}\n${body}\n${text.slice(end)}`;

	return keepEditOrSerialize(edited, { ...raw, ...Object.fromEntries(entries) });
}

/**
 * The in-place edit when it produces exactly the intended content, otherwise
 * the whole object serialized again, which loses the user's layout.
 */
function keepEditOrSerialize(edited: string, expected: object): string {
	if (parsesTo(edited, expected)) return edited;

	return `${JSON.stringify(expected, undefined, 2)}\n`;
}

/** Whether edited text parses to exactly the expected entries, in the same order. */
function parsesTo(text: string, expected: object): boolean {
	try {
		return JSON.stringify(JSON.parse(text)) === JSON.stringify(expected);
	} catch {
		return false;
	}
}

/** Every built-in default as file entries, in related groups and legend order. */
function listDefaultEntryGroups(): ConfigEntry[][] {
	return [
		Object.values(CATEGORY_COLOR_SPECS).map((spec) => [spec.key, spec.color]),
		Object.values(MAP_SIZE_SPECS).map((spec) => [spec.key, spec.cells]),
		[[AUTO_PROBING_KEY, DEFAULT_AUTO_PROBING]],
	];
}

/** Serialize every built-in default as an editable override file. */
function serializeDefaultConfig(): string {
	// Written by hand: JSON.stringify cannot leave the blank lines that separate the groups
	const body = listDefaultEntryGroups()
		.map((entries) => entries.map(serializeConfigEntry).join(",\n"))
		.join(",\n\n");

	return `{\n${body}\n}\n`;
}

/** One indented entry of the override file; an object value spreads over indented lines, one entry each. */
function serializeConfigEntry([key, value]: ConfigEntry): string {
	return `  ${JSON.stringify(key)}: ${JSON.stringify(value, undefined, 2).replaceAll("\n", "\n  ")}`;
}

/** Merge valid overrides onto the built-in defaults, reporting every ignored entry. */
function applyOverrides(raw: unknown): ConfigLoadResult {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return degraded(`${CONFIG_FILE_NAME} must contain a JSON object.`);
	}

	const config: ConfigDraft = {
		categoryColors: new Map(DEFAULT_CATEGORY_COLORS),
		mapSize: { ...DEFAULT_MAP_SIZE },
		autoProbing: DEFAULT_AUTO_PROBING,
	};
	const warnings: string[] = [];
	for (const [key, value] of Object.entries(raw)) {
		// Old per-view icon style keys were removed when the view was slimmed to
		// the fixed Square glyphs; ignore them without warning for compatibility.
		if (key === "iconStyle" || key === "iconStyles") continue;

		const currentKey = RENAMED_CONFIG_KEYS.get(key);
		// The current name always wins, so a file carrying both names loads order-independently
		if (currentKey !== undefined && currentKey in raw) continue;

		const warning = applyOverride(currentKey ?? key, key, value, config);
		if (warning !== undefined) warnings.push(warning);
	}

	return {
		config: {
			categoryColors: config.categoryColors,
			mapSize: config.mapSize,
			autoProbing: config.autoProbing,
		},
		warnings,
	};
}

/** Configuration being assembled from the defaults, before it is returned read-only. */
interface ConfigDraft {
	categoryColors: Map<string, CategoryColor>;
	mapSize: Record<MapSizeField, number>;
	autoProbing: boolean;
}

/**
 * Apply one entry onto the mutable defaults, returning the reason it was
 * ignored. Reports name `configuredKey`, the name the file carries, which an
 * accepted alias makes differ from the `resolvedKey` the entry configures.
 */
function applyOverride(
	resolvedKey: string,
	configuredKey: string,
	value: unknown,
	config: ConfigDraft,
): string | undefined {
	const categoryId = CONFIG_KEY_CATEGORIES.get(resolvedKey);
	if (categoryId !== undefined) {
		const color = parseColor(value);
		if (color === undefined) {
			return `Ignoring invalid color for "${configuredKey}". Expected a theme color name, a hex value, or a ctx:* palette slot.`;
		}
		config.categoryColors.set(categoryId, color);
		return undefined;
	}

	const field = CONFIG_KEY_MAP_FIELDS.get(resolvedKey);
	if (field !== undefined) {
		const cells = parseMapDimension(value);
		if (cells === undefined) {
			return (
				`Ignoring invalid size for "${configuredKey}". ` +
				`Expected an integer between ${MINIMUM_MAP_CELLS} and ${MAXIMUM_MAP_CELLS}.`
			);
		}
		config.mapSize[field] = cells;
		return undefined;
	}
	if (resolvedKey === AUTO_PROBING_KEY) {
		if (typeof value !== "boolean") return `Ignoring invalid value for "${configuredKey}". Expected true or false.`;
		config.autoProbing = value;
		return undefined;
	}

	return `Ignoring unknown ${CONFIG_FILE_NAME} key "${configuredKey}".`;
}

/** Whole-file failure: built-in defaults plus one explanatory warning. */
function degraded(reason: string): ConfigLoadResult {
	return { config: DEFAULT_CONFIG, warnings: [`${reason} Using default configuration.`] };
}

/** Normalize one configured color value, or reject it as unusable. */
function parseColor(value: unknown): CategoryColor | undefined {
	if (typeof value !== "string") return undefined;
	if (isThemeColor(value) || isContextPaletteColor(value)) return value;

	return parseHexColor(value);
}

/** Whether a color names an appearance-adaptive context-category palette slot. */
export function isContextPaletteColor(value: unknown): value is ContextPaletteColor {
	return typeof value === "string" && CONTEXT_PALETTE_NAMES.includes(value);
}

/** Resolve a `ctx:*` slot to a concrete hex value for the active theme appearance. */
export function resolveContextPaletteColor(color: ContextPaletteColor, appearance: string | undefined): HexColor {
	const slot = color.slice(4) as ContextPaletteSlot;
	return (appearance === "light" ? CONTEXT_PALETTE_LIGHT : CONTEXT_PALETTE_DARK)[slot] as HexColor;
}

/** Accept only whole in-range cell counts; the viewport still clamps what it cannot render. */
function parseMapDimension(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isInteger(value)) return undefined;
	if (value < MINIMUM_MAP_CELLS || value > MAXIMUM_MAP_CELLS) return undefined;

	return value;
}

/** Accept only theme color keys the active theme is guaranteed to define. */
function isThemeColor(value: unknown): value is ThemeColor {
	return typeof value === "string" && THEME_COLORS.has(value);
}

/** Expand shorthand and lowercase, so rendering always resolves six hex digits. */
function parseHexColor(value: string): HexColor | undefined {
	if (!HEX_COLOR_PATTERN.test(value)) return undefined;

	const digits = value.slice(1).toLowerCase();
	if (digits.length === 6) return `#${digits}`;

	return `#${[...digits].map((digit) => `${digit}${digit}`).join("")}`;
}

/** Modification time in milliseconds, or undefined while the file is absent or unreadable. */
function readModifiedTime(filePath: string): number | undefined {
	try {
		return statSync(filePath).mtimeMs;
	} catch {
		return undefined;
	}
}

/** Recognize one errno code: an absent file to read, or a create-only write refusing to clobber. */
function hasErrorCode(error: unknown, code: "ENOENT" | "EEXIST"): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

/** Normalize an unknown throw into a short reportable reason. */
function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
