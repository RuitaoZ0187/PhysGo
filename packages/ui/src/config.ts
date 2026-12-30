/**
 * physgo-ui persisted configuration model (theme + language).
 *
 * Pure module: no Pi imports, no filesystem, no environment access.
 * Persistence lives in `./config-store.ts`; this module validates, normalizes,
 * serializes, and produces value updates without side effects.
 *
 * D-025/D-028/L-01: the four candidate families A–D are selectable; the
 * `system-adaptive` mode is meta-only (`available: false`) and is neither
 * accepted from disk nor written back to disk.
 */

import type { LocaleSetting } from "./i18n.ts";
import {
	DEFAULT_THEME_APPEARANCE,
	DEFAULT_THEME_FAMILY,
	isAppearance,
	isThemeFamilyId,
	listThemeIds,
} from "./themes.ts";
import { type Appearance, SYSTEM_ADAPTIVE_THEME_ID, type ThemeFamilyId } from "./tokens.ts";

export const PHYSGO_UI_CONFIG_VERSION = 1 as const;

export interface PhysgoUiThemeConfig {
	readonly family: ThemeFamilyId;
	readonly appearance: Appearance;
}

export interface PhysgoUiConfig {
	readonly version: typeof PHYSGO_UI_CONFIG_VERSION;
	readonly theme: PhysgoUiThemeConfig;
	readonly language: LocaleSetting;
}

export interface ParsePhysgoUiConfigResult {
	readonly config: PhysgoUiConfig;
	readonly errors: readonly string[];
	readonly recovered: boolean;
}

export interface PhysgoUiThemeUpdate {
	readonly family: ThemeFamilyId;
	readonly appearance?: Appearance;
}

export function createDefaultPhysgoUiConfig(): PhysgoUiConfig {
	return {
		version: PHYSGO_UI_CONFIG_VERSION,
		theme: { family: DEFAULT_THEME_FAMILY, appearance: DEFAULT_THEME_APPEARANCE },
		language: "auto",
	};
}

export const DEFAULT_PHYSGO_UI_CONFIG: PhysgoUiConfig = Object.freeze({
	version: PHYSGO_UI_CONFIG_VERSION,
	theme: Object.freeze({ family: DEFAULT_THEME_FAMILY, appearance: DEFAULT_THEME_APPEARANCE }),
	language: "auto",
});

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeValue(value: unknown): string {
	if (value === null) return "null";
	if (value === undefined) return "undefined";
	switch (typeof value) {
		case "string": {
			const clipped = value.length > 60 ? `${value.slice(0, 57)}...` : value;
			return JSON.stringify(clipped);
		}
		case "number":
		case "boolean":
			return String(value);
		case "bigint":
			return `${String(value)}n`;
		case "symbol":
			return String(value);
		case "function":
			return "function";
		default:
			return Array.isArray(value) ? "array" : "object";
	}
}

/**
 * Strictly validate and sanitize a persisted config value.
 * Unknown fields are ignored; invalid fields fall back to defaults with
 * explicit diagnostics. Never throws, always returns a fresh config object.
 */
export function parsePhysgoUiConfig(raw: unknown): ParsePhysgoUiConfigResult {
	if (!isRecord(raw)) {
		return {
			config: createDefaultPhysgoUiConfig(),
			errors: [`config: expected a JSON object, got ${describeValue(raw)}`],
			recovered: true,
		};
	}

	const errors: string[] = [];
	let family: ThemeFamilyId = DEFAULT_THEME_FAMILY;
	let appearance: Appearance = DEFAULT_THEME_APPEARANCE;
	let language: LocaleSetting = "auto";

	try {
		const rawVersion = raw.version;
		if (rawVersion !== PHYSGO_UI_CONFIG_VERSION) {
			errors.push(`version: expected ${PHYSGO_UI_CONFIG_VERSION}, got ${describeValue(rawVersion)}`);
		}

		const rawTheme = raw.theme;
		if (!isRecord(rawTheme)) {
			errors.push(`theme: expected an object, got ${describeValue(rawTheme)}`);
		} else {
			const rawFamily = rawTheme.family;
			if (rawFamily === SYSTEM_ADAPTIVE_THEME_ID) {
				errors.push(`theme.family: "${SYSTEM_ADAPTIVE_THEME_ID}" is not selectable and cannot be persisted`);
			} else if (!isThemeFamilyId(rawFamily)) {
				errors.push(`theme.family: expected one of ${listThemeIds().join(", ")}, got ${describeValue(rawFamily)}`);
			} else {
				family = rawFamily;
			}

			const rawAppearance = rawTheme.appearance;
			if (!isAppearance(rawAppearance)) {
				errors.push(`theme.appearance: expected "dark" or "light", got ${describeValue(rawAppearance)}`);
			} else {
				appearance = rawAppearance;
			}
		}

		const rawLanguage = raw.language;
		if (rawLanguage !== "zh" && rawLanguage !== "en" && rawLanguage !== "auto") {
			errors.push(`language: expected "zh", "en", or "auto", got ${describeValue(rawLanguage)}`);
		} else {
			language = rawLanguage;
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		errors.push(`config: failed to inspect value: ${message}`);
		return {
			config: createDefaultPhysgoUiConfig(),
			errors,
			recovered: true,
		};
	}

	return {
		config: {
			version: PHYSGO_UI_CONFIG_VERSION,
			theme: { family, appearance },
			language,
		},
		errors,
		recovered: errors.length > 0,
	};
}

/** Return validation diagnostics for a candidate config; empty means valid. */
export function validatePhysgoUiConfig(value: unknown): readonly string[] {
	return parsePhysgoUiConfig(value).errors;
}

/**
 * Serialize a validated config as stable 2-space JSON with a trailing newline.
 * Throws on any invalid value; never silently writes unknown themes/fields.
 */
export function serializePhysgoUiConfig(config: PhysgoUiConfig): string {
	const parsed = parsePhysgoUiConfig(config);
	if (parsed.errors.length > 0) {
		throw new Error(`invalid physgo-ui config: ${parsed.errors.join("; ")}`);
	}
	const { version, theme, language } = parsed.config;
	return `${JSON.stringify(
		{
			version,
			theme: { family: theme.family, appearance: theme.appearance },
			language,
		},
		null,
		2,
	)}\n`;
}

/** Return a new config with the requested theme; throws on any invalid value. */
export function withTheme(config: PhysgoUiConfig, update: PhysgoUiThemeUpdate): PhysgoUiConfig {
	const base = parsePhysgoUiConfig(config);
	if (base.errors.length > 0) {
		throw new Error(`invalid physgo-ui config: ${base.errors.join("; ")}`);
	}
	if (!isRecord(update)) {
		throw new Error(`invalid theme update: expected an object, got ${describeValue(update)}`);
	}
	const family = update.family;
	if ((family as string) === SYSTEM_ADAPTIVE_THEME_ID) {
		throw new Error(`invalid theme family: "${SYSTEM_ADAPTIVE_THEME_ID}" is not selectable and cannot be persisted`);
	}
	if (!isThemeFamilyId(family)) {
		throw new Error(`invalid theme family: ${describeValue(family)} (expected one of ${listThemeIds().join(", ")})`);
	}
	const appearance = update.appearance === undefined ? base.config.theme.appearance : update.appearance;
	if (!isAppearance(appearance)) {
		throw new Error(`invalid theme appearance: ${describeValue(appearance)} (expected "dark" or "light")`);
	}
	return {
		version: base.config.version,
		theme: { family, appearance },
		language: base.config.language,
	};
}

/** Return a new config with the requested language setting; throws if invalid. */
export function withLanguage(config: PhysgoUiConfig, language: LocaleSetting): PhysgoUiConfig {
	const base = parsePhysgoUiConfig(config);
	if (base.errors.length > 0) {
		throw new Error(`invalid physgo-ui config: ${base.errors.join("; ")}`);
	}
	if (language !== "zh" && language !== "en" && language !== "auto") {
		throw new Error(`invalid language setting: ${describeValue(language)} (expected "zh", "en", or "auto")`);
	}
	return {
		version: base.config.version,
		theme: { family: base.config.theme.family, appearance: base.config.theme.appearance },
		language,
	};
}

/** Compare two configs by their meaningful persisted fields. */
export function configsEqual(a: PhysgoUiConfig, b: PhysgoUiConfig): boolean {
	if (!isRecord(a) || !isRecord(b)) return false;
	if (a === b) return true;
	const aTheme = a.theme;
	const bTheme = b.theme;
	if (!isRecord(aTheme) || !isRecord(bTheme)) return false;
	return (
		a.version === b.version &&
		aTheme.family === bTheme.family &&
		aTheme.appearance === bTheme.appearance &&
		a.language === b.language
	);
}
