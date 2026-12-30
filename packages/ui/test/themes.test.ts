import assert from "node:assert/strict";
import { test } from "node:test";
import * as themes from "../src/themes.ts";
import type { Appearance, ThemeFamilyId, ThemeTokenName } from "../src/tokens.ts";
import * as tokens from "../src/tokens.ts";

test("all candidate families and dark/light palettes are registered", () => {
	const families = themes.listThemeFamilies();
	assert.deepEqual(
		families.map((f) => f.id),
		["warm-clay", "mist-blue", "graphite-lavender", "sakura"],
	);
	const palettes = themes.listThemePalettes();
	assert.equal(palettes.length, 8);
	for (const family of families) {
		for (const appearance of ["dark", "light"]) {
			assert.ok(
				palettes.some((p) => p.family === family.id && p.appearance === appearance),
				`${family.id}/${appearance}`,
			);
		}
	}
	assert.deepEqual(themes.listThemeIds(), ["warm-clay", "mist-blue", "graphite-lavender", "sakura"]);
	const modes = themes.listThemeModes();
	assert.equal(modes.length, 1);
	assert.equal(modes[0].id, "system-adaptive");
	assert.equal(modes[0].available, false);
	assert.equal(themes.isThemeModeAvailable("system-adaptive"), false);
	assert.equal(themes.getDefaultTheme().family, "warm-clay");
	assert.equal(themes.getDefaultTheme().appearance, "dark");
});

test("every palette defines every semantic token with a valid color", () => {
	for (const palette of themes.listThemePalettes()) {
		const errors = themes.validateThemeTokens(palette.tokens);
		assert.deepEqual(errors, [], `${palette.family}/${palette.appearance}`);
		assert.deepEqual(Object.keys(palette.tokens).sort(), [...tokens.THEME_TOKEN_NAMES].sort());
		assert.equal(palette.tokens.userMessageBg, "");
		for (const key of [
			"success",
			"warning",
			"error",
			"accent",
			"diffAddedBg",
			"diffRemovedBg",
			"syntaxKeyword",
			"toolDotExec",
		] as const) {
			assert.match(palette.tokens[key], /^#[0-9a-fA-F]{6}$/, `${palette.family}/${palette.appearance}/${key}`);
		}
		assert.notEqual(palette.tokens.success, palette.tokens.error);
	}
});

test("theme lookup returns independent copies and rejects unknown families", () => {
	const first = themes.resolveThemeTokens("warm-clay", "dark");
	first.accent = "#000000";
	const second = themes.resolveThemeTokens("warm-clay", "dark");
	assert.notEqual(second.accent, "#000000");
	assert.throws(() => themes.resolveThemeTokens("unknown" as ThemeFamilyId, "dark"), /unknown theme family/);
	assert.throws(() => themes.resolveThemeTokens("warm-clay", "blue" as Appearance), /unknown theme appearance/);
});

test("validateThemeTokens reports missing/empty/invalid values", () => {
	assert.deepEqual(themes.validateThemeTokens(null), ["theme tokens must be an object"]);
	const broken: Partial<Record<ThemeTokenName, string>> = {
		...themes.getDefaultTheme().tokens,
		accent: "red",
		text: "",
	};
	delete broken.surface;
	const errors = themes.validateThemeTokens(broken);
	assert.ok(errors.some((e) => e.includes("missing token: surface")));
	assert.ok(errors.some((e) => e.includes("invalid hex token accent")));
	assert.ok(errors.some((e) => e.includes("invalid hex token text")));
});

function luminance(hex: string): number {
	const n = Number.parseInt(hex.slice(1), 16);
	const channels = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
		const s = v / 255;
		return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}
function contrast(a: string, b: string): number {
	const la = luminance(a);
	const lb = luminance(b);
	return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

test("semantic foregrounds and diff words meet contrast targets on every candidate palette", () => {
	for (const palette of themes.listThemePalettes()) {
		const t = palette.tokens;
		for (const key of ["text", "muted", "accent", "warning", "success", "error", "info"] as const) {
			const ratio = contrast(t[key], t.surface);
			assert.ok(
				ratio >= 4.5,
				`${palette.family}/${palette.appearance} ${key} on surface contrast=${ratio.toFixed(2)}`,
			);
		}
		for (const [key, bg] of [
			["diffAddedWord", "diffAddedBg"],
			["diffRemovedWord", "diffRemovedBg"],
		] as const) {
			const ratio = contrast(t[key], t[bg]);
			assert.ok(
				ratio >= 4.5,
				`${palette.family}/${palette.appearance} ${key} on ${bg} contrast=${ratio.toFixed(2)}`,
			);
		}
		assert.ok(contrast(t.text, t.surface) >= 7, `${palette.family}/${palette.appearance} body text contrast`);
	}
});
