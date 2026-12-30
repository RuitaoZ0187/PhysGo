import assert from "node:assert/strict";
import { test } from "node:test";
import { formatCompactNumber, formatCostUsd, formatDurationMs, formatElapsed } from "../src/format.ts";
import {
	formatStatus,
	getStatusDefinition,
	getToolRowStatus,
	isAllowedStatusGlyph,
	STATUS_DEFINITIONS,
	STATUS_GLYPHS,
} from "../src/status.ts";
import { ansiCodeForStyle, createStyler, padLineEnd, rgbTo256, rgbToAnsi16, styleText } from "../src/style.ts";
import { isThemeTokenName, THEME_TOKEN_NAMES, type ThemeTokens } from "../src/tokens.ts";

test("status grammar uses only filled/hollow circles and fail-closed tool rows", () => {
	assert.deepEqual([...STATUS_GLYPHS].sort(), ["●", "○"].sort());
	for (const def of Object.values(STATUS_DEFINITIONS)) {
		assert.ok(STATUS_GLYPHS.includes(def.glyph));
		assert.ok(["success", "warning", "error", "dim", "muted"].includes(def.color));
	}
	assert.equal(isAllowedStatusGlyph("●"), true);
	assert.equal(isAllowedStatusGlyph("○"), true);
	assert.equal(isAllowedStatusGlyph("✓"), false);
	assert.equal(isAllowedStatusGlyph("⚠"), false);
	assert.equal(getStatusDefinition("running").glyph, "●");
	assert.equal(getStatusDefinition("idle").glyph, "○");
	assert.deepEqual(getToolRowStatus("running"), { glyph: "●", color: "warning", labelKey: "status.running" });
	assert.deepEqual(getToolRowStatus("success"), { glyph: "●", color: "success", labelKey: "status.success" });
	assert.deepEqual(getToolRowStatus("error"), { glyph: "●", color: "error", labelKey: "status.failed" });
	assert.deepEqual(getToolRowStatus("cancelled"), { glyph: "○", color: "dim", labelKey: "status.cancelled" });
	assert.deepEqual(getToolRowStatus("pending"), { glyph: "○", color: "dim", labelKey: "status.pending" });
});

test("status format uses injected translator and preserves glyph prefix", () => {
	for (const state of Object.keys(STATUS_DEFINITIONS) as Array<keyof typeof STATUS_DEFINITIONS>) {
		const def = getStatusDefinition(state);
		const result = formatStatus(state, (key) => `L:${key}`);
		assert.equal(result.glyph, def.glyph);
		assert.equal(result.color, def.color);
		assert.equal(result.label, `L:${def.labelKey}`);
		assert.equal(result.text, `${def.glyph} L:${def.labelKey}`);
	}
});

test("format helpers return undefined for invalid values instead of fabricating", () => {
	assert.equal(formatDurationMs(-1), undefined);
	assert.equal(formatDurationMs(Number.NaN), undefined);
	assert.equal(formatDurationMs(500), "500ms");
	assert.equal(formatDurationMs(1500), "1.5s");
	assert.equal(formatElapsed(1000, 1000), "0ms");
	assert.equal(formatElapsed(1000, undefined), undefined);
	assert.equal(formatCompactNumber(999), "999");
	assert.equal(formatCompactNumber(1500), "1.5k");
	assert.equal(formatCompactNumber(1_500_000), "1.5m");
	assert.equal(formatCompactNumber(-1), undefined);
	assert.equal(formatCostUsd(0), "$0");
	assert.equal(formatCostUsd(0.1234), "$0.123");
	assert.equal(formatCostUsd(-0.1), undefined);
});

test("style supports truecolor/256/16color and bounded color conversion", () => {
	assert.match(ansiCodeForStyle({ fg: "#D97757", bold: true }, "truecolor"), /38;2;217;119;87/);
	assert.match(ansiCodeForStyle({ fg: "#D97757" }, "256color"), /38;5;\d+/);
	assert.match(ansiCodeForStyle({ fg: "#D97757" }, "16color"), /\x1b\[(?:3[0-7]|9[0-7])m/);
	assert.ok(rgbTo256([217, 119, 87]) >= 16 && rgbTo256([217, 119, 87]) <= 255);
	assert.ok(rgbToAnsi16([217, 119, 87]) >= 0 && rgbToAnsi16([217, 119, 87]) <= 15);
	assert.equal(rgbToAnsi16([0, 0, 0]), 0);
	assert.equal(rgbToAnsi16([255, 255, 255]), 15);
	assert.equal(styleText("x", { fg: "#D97757" }, true, "256color").includes("38;5;"), true);
	assert.match(styleText("x", { bg: "#D97757" }, true, "16color"), /\x1b\[(4[0-7]|10[0-7])m/);
	assert.equal(styleText("x", { fg: "#D97757" }, false, "truecolor").includes("\x1b[0m"), false);
	assert.equal(styleText("x", {}, true), "x");
	assert.equal(ansiCodeForStyle({ fg: "not-a-hex" }, "truecolor"), "");
	assert.equal(
		padLineEnd("ab", 5, (value) => value.length),
		"ab   ",
	);
	assert.equal(
		padLineEnd("abcdef", 3, (value) => value.length),
		"abcdef",
	);
});

test("tokens expose the exact 49-name migration contract and styler resolves every token", () => {
	const expected = [
		"surface",
		"surfaceRaised",
		"surfaceDim",
		"border",
		"borderMuted",
		"text",
		"muted",
		"dim",
		"inverseText",
		"thinkingText",
		"accent",
		"accentShimmer",
		"activity",
		"promptBorder",
		"selectionBg",
		"userMessageBg",
		"userMessageHover",
		"success",
		"warning",
		"error",
		"info",
		"permission",
		"planMode",
		"merged",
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
		"diffAddedBg",
		"diffRemovedBg",
		"diffAddedWord",
		"diffRemovedWord",
		"diffContext",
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
	];
	assert.deepEqual([...THEME_TOKEN_NAMES], expected);
	assert.equal(THEME_TOKEN_NAMES.length, 49);
	assert.equal(new Set(THEME_TOKEN_NAMES).size, 49);
	assert.equal(isThemeTokenName("accent"), true);
	assert.equal(isThemeTokenName("surface"), true);
	assert.equal(isThemeTokenName("not-a-token"), false);
	assert.equal(isThemeTokenName(42), false);
	const tokens = Object.fromEntries(THEME_TOKEN_NAMES.map((name) => [name, "#112233"])) as ThemeTokens;
	const styler = createStyler(tokens, "truecolor");
	for (const token of THEME_TOKEN_NAMES) {
		assert.match(styler.fg(token, "x"), /\x1b\[38;2;17;34;51mx\x1b\[0m/);
		assert.match(styler.bg(token, "x"), /\x1b\[48;2;17;34;51mx\x1b\[0m/);
	}
	assert.equal(styler.rawFg("#D97757", "x"), "\x1b[38;2;217;119;87mx\x1b[0m");
	assert.equal(styler.bold("x"), "\x1b[1mx\x1b[0m");
	assert.equal(styler.dim("x"), "\x1b[2mx\x1b[0m");
	assert.equal(styler.italic("x"), "\x1b[3mx\x1b[0m");
	assert.equal(styler.muted("x"), "\x1b[38;2;17;34;51mx\x1b[0m");
});
