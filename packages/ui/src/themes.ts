/**
 * Candidate theme palettes for physgo-ui.
 *
 * D-025/D-028: all candidate families are added as selectable themes now; the
 * user picks the final one later. `system-adaptive` is a mode that follows the
 * terminal palette and has no fixed hex table here.
 *
 * Pure data/functions only: no Pi imports, no filesystem, no side effects.
 */
import {
	type Appearance,
	SYSTEM_ADAPTIVE_THEME_ID,
	THEME_FAMILIES,
	THEME_TOKEN_NAMES,
	type ThemeFamilyId,
	type ThemePalette,
	type ThemeTokens,
} from "./tokens.ts";

const warmClayDark: ThemeTokens = {
	surface: "#1E1B18",
	surfaceRaised: "#26221E",
	surfaceDim: "#171512",
	border: "#3B352E",
	borderMuted: "#2B2722",
	text: "#F3EEE5",
	muted: "#B9B1A5",
	dim: "#7E766B",
	inverseText: "#1B1815",
	thinkingText: "#A7A096",
	accent: "#D97757",
	accentShimmer: "#E99172",
	activity: "#D97757",
	promptBorder: "#6A5A4E",
	selectionBg: "#3A2A22",
	userMessageBg: "",
	userMessageHover: "#2E2520",
	success: "#9BC59D",
	warning: "#E3B566",
	error: "#E87A7E",
	info: "#8CB4E0",
	permission: "#A9B4F2",
	planMode: "#65A69C",
	merged: "#B79AE0",
	toolCardBg: "#1E1B18",
	toolCardBgDim: "#171512",
	toolTitle: "#F3EEE5",
	toolOutput: "#B9B1A5",
	toolDotExec: "#8FB7A0",
	toolDotRead: "#86B0D8",
	toolDotWrite: "#D99364",
	toolDotWeb: "#B79AE0",
	toolDotTask: "#D98A9C",
	toolDotOther: "#A39A8D",
	diffAddedBg: "#1F2A21",
	diffRemovedBg: "#2C1E1E",
	diffAddedWord: "#8FC097",
	diffRemovedWord: "#E18A8D",
	diffContext: "#8C8478",
	syntaxKeyword: "#86AEDA",
	syntaxString: "#96BE97",
	syntaxNumber: "#D8A86A",
	syntaxFunction: "#E08F73",
	syntaxType: "#B79AE0",
	syntaxComment: "#7E766B",
	syntaxOperator: "#B9B1A5",
	syntaxPunctuation: "#8C8478",
	syntaxVariable: "#EAE4DA",
	syntaxConstant: "#E58A9B",
};

const warmClayLight: ThemeTokens = {
	surface: "#FFFDF8",
	surfaceRaised: "#F6F1E8",
	surfaceDim: "#F1ECE2",
	border: "#D8D0C2",
	borderMuted: "#E8E1D5",
	text: "#272420",
	muted: "#625C54",
	dim: "#948C80",
	inverseText: "#FFFDF8",
	thinkingText: "#6E675E",
	accent: "#B25538",
	accentShimmer: "#C96B4B",
	activity: "#B25538",
	promptBorder: "#C9BDAD",
	selectionBg: "#F0DED2",
	userMessageBg: "",
	userMessageHover: "#F5E8DF",
	success: "#4D7D55",
	warning: "#956B21",
	error: "#B94E52",
	info: "#3E6FA8",
	permission: "#5866C8",
	planMode: "#3E7F78",
	merged: "#7A63B5",
	toolCardBg: "#FFFDF8",
	toolCardBgDim: "#F7F3EB",
	toolTitle: "#272420",
	toolOutput: "#625C54",
	toolDotExec: "#4F7D63",
	toolDotRead: "#3F6FA8",
	toolDotWrite: "#B25538",
	toolDotWeb: "#7A63B5",
	toolDotTask: "#B65056",
	toolDotOther: "#7C7468",
	diffAddedBg: "#E6F0E3",
	diffRemovedBg: "#F6E3E1",
	diffAddedWord: "#286A48",
	diffRemovedWord: "#9C3B47",
	diffContext: "#8C8478",
	syntaxKeyword: "#3F63A8",
	syntaxString: "#4E7F54",
	syntaxNumber: "#9A6E22",
	syntaxFunction: "#B25538",
	syntaxType: "#7A63B5",
	syntaxComment: "#948C80",
	syntaxOperator: "#625C54",
	syntaxPunctuation: "#8C8478",
	syntaxVariable: "#272420",
	syntaxConstant: "#B65056",
};

const mistBlueDark: ThemeTokens = {
	surface: "#1C2330",
	surfaceRaised: "#242B3A",
	surfaceDim: "#161B26",
	border: "#3A4352",
	borderMuted: "#2C3545",
	text: "#E8E6E0",
	muted: "#8D95A6",
	dim: "#5E6673",
	inverseText: "#22262E",
	thinkingText: "#AAB2C2",
	accent: "#7DA1DE",
	accentShimmer: "#ABC2EC",
	activity: "#7DA1DE",
	promptBorder: "#55606F",
	selectionBg: "#3B4A66",
	userMessageBg: "",
	userMessageHover: "#3B5BDB",
	success: "#82B89D",
	warning: "#D8B270",
	error: "#DA8A93",
	info: "#82B8C7",
	permission: "#ABC2EC",
	planMode: "#7FAE99",
	merged: "#B3A0D4",
	toolCardBg: "#242B3A",
	toolCardBgDim: "#1C2330",
	toolTitle: "#E8E6E0",
	toolOutput: "#8D95A6",
	toolDotExec: "#7FAE99",
	toolDotRead: "#82B8C7",
	toolDotWrite: "#B3A0D4",
	toolDotWeb: "#7DA1DE",
	toolDotTask: "#D194AE",
	toolDotOther: "#8D95A6",
	diffAddedBg: "#27392C",
	diffRemovedBg: "#3E2A2C",
	diffAddedWord: "#67B07E",
	diffRemovedWord: "#DB7D8B",
	diffContext: "#74808D",
	syntaxKeyword: "#78A0D6",
	syntaxString: "#79AD91",
	syntaxNumber: "#C89B70",
	syntaxFunction: "#6FAEB5",
	syntaxType: "#A98FBF",
	syntaxComment: "#74808D",
	syntaxOperator: "#93A1B0",
	syntaxPunctuation: "#7A8694",
	syntaxVariable: "#C9D1D9",
	syntaxConstant: "#C98291",
};

const mistBlueLight: ThemeTokens = {
	surface: "#F6F3ED",
	surfaceRaised: "#FFFFFF",
	surfaceDim: "#EEE8DC",
	border: "#C9D2E2",
	borderMuted: "#DEE5F1",
	text: "#343945",
	muted: "#676D78",
	dim: "#A6ADBA",
	inverseText: "#F6F3ED",
	thinkingText: "#676D78",
	accent: "#3E6AC0",
	accentShimmer: "#5E88CC",
	activity: "#3E6AC0",
	promptBorder: "#ABC2EC",
	selectionBg: "#D5DEF2",
	userMessageBg: "",
	userMessageHover: "#DCE4FB",
	success: "#3E785E",
	warning: "#8C652D",
	error: "#AA505C",
	info: "#3E6AC0",
	permission: "#3E6AC0",
	planMode: "#3E785E",
	merged: "#9B86B8",
	toolCardBg: "#FFFFFF",
	toolCardBgDim: "#F6F3ED",
	toolTitle: "#343945",
	toolOutput: "#676D78",
	toolDotExec: "#4E7A4E",
	toolDotRead: "#3F7E8F",
	toolDotWrite: "#7A5CA8",
	toolDotWeb: "#4A63A8",
	toolDotTask: "#B04A5A",
	toolDotOther: "#676D78",
	diffAddedBg: "#DCEBDD",
	diffRemovedBg: "#F2DEDE",
	diffAddedWord: "#286A48",
	diffRemovedWord: "#9C3B47",
	diffContext: "#7D858F",
	syntaxKeyword: "#3F68B5",
	syntaxString: "#3F805F",
	syntaxNumber: "#A7652B",
	syntaxFunction: "#2E7E8A",
	syntaxType: "#7E55A4",
	syntaxComment: "#7D858F",
	syntaxOperator: "#5B6672",
	syntaxPunctuation: "#9AA0A8",
	syntaxVariable: "#343945",
	syntaxConstant: "#A84472",
};

const graphiteDark: ThemeTokens = {
	surface: "#17171B",
	surfaceRaised: "#202028",
	surfaceDim: "#121216",
	border: "#2E2E38",
	borderMuted: "#24242C",
	text: "#F4F4F7",
	muted: "#B8B8C4",
	dim: "#7D7D8A",
	inverseText: "#17171B",
	thinkingText: "#B8B8C4",
	accent: "#A69BE8",
	accentShimmer: "#C5BFEE",
	activity: "#A69BE8",
	promptBorder: "#7569C7",
	selectionBg: "#282543",
	userMessageBg: "",
	userMessageHover: "#282543",
	success: "#7FB38A",
	warning: "#D8AE62",
	error: "#D9727C",
	info: "#8F9BFF",
	permission: "#C5BFEE",
	planMode: "#8F9BFF",
	merged: "#8F9BFF",
	toolCardBg: "#202028",
	toolCardBgDim: "#17171B",
	toolTitle: "#F4F4F7",
	toolOutput: "#B8B8C4",
	toolDotExec: "#7FB38A",
	toolDotRead: "#9CC9D8",
	toolDotWrite: "#A69BE8",
	toolDotWeb: "#8F9BFF",
	toolDotTask: "#D9727C",
	toolDotOther: "#B8B8C4",
	diffAddedBg: "#212821",
	diffRemovedBg: "#2A2023",
	diffAddedWord: "#7FB38A",
	diffRemovedWord: "#D9727C",
	diffContext: "#7D7D8A",
	syntaxKeyword: "#8F9BFF",
	syntaxString: "#7FB38A",
	syntaxNumber: "#D8AE62",
	syntaxFunction: "#C5BFEE",
	syntaxType: "#A69BE8",
	syntaxComment: "#7D7D8A",
	syntaxOperator: "#B8B8C4",
	syntaxPunctuation: "#7D7D8A",
	syntaxVariable: "#F4F4F7",
	syntaxConstant: "#D9727C",
};

const graphiteLight: ThemeTokens = {
	surface: "#F2F2F7",
	surfaceRaised: "#FFFFFF",
	surfaceDim: "#ECECF3",
	border: "#D4D4E0",
	borderMuted: "#E6E6EE",
	text: "#17171C",
	muted: "#5F5F6C",
	dim: "#8D8D98",
	inverseText: "#FFFFFF",
	thinkingText: "#5F5F6C",
	accent: "#6C62A9",
	accentShimmer: "#6B5CC8",
	activity: "#6C62A9",
	promptBorder: "#6C62A9",
	selectionBg: "#ECE9FB",
	userMessageBg: "",
	userMessageHover: "#ECE9FB",
	success: "#507558",
	warning: "#8E6425",
	error: "#AC4F5A",
	info: "#5965BC",
	permission: "#8A7ED9",
	planMode: "#5965BC",
	merged: "#6F7EEB",
	toolCardBg: "#FFFFFF",
	toolCardBgDim: "#F2F2F7",
	toolTitle: "#17171C",
	toolOutput: "#5F5F6C",
	toolDotExec: "#5F8B69",
	toolDotRead: "#5965BC",
	toolDotWrite: "#6C62A9",
	toolDotWeb: "#6B5CC8",
	toolDotTask: "#C45A66",
	toolDotOther: "#5F5F6C",
	diffAddedBg: "#DFEBDD",
	diffRemovedBg: "#F2DEDE",
	diffAddedWord: "#286A48",
	diffRemovedWord: "#9C3B47",
	diffContext: "#8D8D98",
	syntaxKeyword: "#5965BC",
	syntaxString: "#5F8B69",
	syntaxNumber: "#AF7B2E",
	syntaxFunction: "#8A7ED9",
	syntaxType: "#6B5CC8",
	syntaxComment: "#8D8D98",
	syntaxOperator: "#5F5F6C",
	syntaxPunctuation: "#8D8D98",
	syntaxVariable: "#17171C",
	syntaxConstant: "#C45A66",
};

const sakuraDark: ThemeTokens = {
	surface: "#241A20",
	surfaceRaised: "#2E2229",
	surfaceDim: "#1A1217",
	border: "#4A3340",
	borderMuted: "#362832",
	text: "#F0E4E9",
	muted: "#A8929C",
	dim: "#77646D",
	inverseText: "#2B1E25",
	thinkingText: "#A8929C",
	accent: "#F27BA6",
	accentShimmer: "#F8AFC6",
	activity: "#F27BA6",
	promptBorder: "#6E4A58",
	selectionBg: "#55303E",
	userMessageBg: "",
	userMessageHover: "#7E3A55",
	success: "#8FC9A4",
	warning: "#E3B56C",
	error: "#E66A6A",
	info: "#7FB6C9",
	permission: "#F2A0BF",
	planMode: "#7FB596",
	merged: "#B598D9",
	toolCardBg: "#2E2229",
	toolCardBgDim: "#241A20",
	toolTitle: "#F0E4E9",
	toolOutput: "#A8929C",
	toolDotExec: "#7FB596",
	toolDotRead: "#7FB6C9",
	toolDotWrite: "#C29BDF",
	toolDotWeb: "#F27BA6",
	toolDotTask: "#E0A0AE",
	toolDotOther: "#A8929C",
	diffAddedBg: "#2E3A2F",
	diffRemovedBg: "#402A31",
	diffAddedWord: "#6BB182",
	diffRemovedWord: "#E57A8C",
	diffContext: "#857481",
	syntaxKeyword: "#E08CA8",
	syntaxString: "#8FC9A4",
	syntaxNumber: "#E3B56C",
	syntaxFunction: "#7FC4CE",
	syntaxType: "#C29BDF",
	syntaxComment: "#857481",
	syntaxOperator: "#A8929C",
	syntaxPunctuation: "#8A7680",
	syntaxVariable: "#DDD2D8",
	syntaxConstant: "#E0709A",
};

const sakuraLight: ThemeTokens = {
	surface: "#F9ECF1",
	surfaceRaised: "#FBF3F0",
	surfaceDim: "#F2E0E9",
	border: "#EFC4D4",
	borderMuted: "#F3D7E0",
	text: "#3D2B33",
	muted: "#75676D",
	dim: "#B3A3AC",
	inverseText: "#FBF3F0",
	thinkingText: "#75676D",
	accent: "#A2506E",
	accentShimmer: "#F2A0BF",
	activity: "#A2506E",
	promptBorder: "#EFC4D4",
	selectionBg: "#F3D7E0",
	userMessageBg: "",
	userMessageHover: "#F0DCE6",
	success: "#327653",
	warning: "#8E6223",
	error: "#B24755",
	info: "#397181",
	permission: "#D5517F",
	planMode: "#327653",
	merged: "#8F6BAC",
	toolCardBg: "#F9ECF1",
	toolCardBgDim: "#F2E0E9",
	toolTitle: "#3D2B33",
	toolOutput: "#75676D",
	toolDotExec: "#4E7A5A",
	toolDotRead: "#3F7E8F",
	toolDotWrite: "#7A5CA8",
	toolDotWeb: "#C24D78",
	toolDotTask: "#B04A5A",
	toolDotOther: "#75676D",
	diffAddedBg: "#DFF0E2",
	diffRemovedBg: "#F7E0E4",
	diffAddedWord: "#286A48",
	diffRemovedWord: "#9C3B47",
	diffContext: "#8B7F88",
	syntaxKeyword: "#C24470",
	syntaxString: "#3F805F",
	syntaxNumber: "#A6602B",
	syntaxFunction: "#2E7E8A",
	syntaxType: "#7E55A4",
	syntaxComment: "#8B7F88",
	syntaxOperator: "#5F5260",
	syntaxPunctuation: "#A3959E",
	syntaxVariable: "#3D2B33",
	syntaxConstant: "#A84472",
};

const PALETTE_TABLE: Readonly<Record<ThemeFamilyId, Readonly<Record<Appearance, ThemeTokens>>>> = {
	"warm-clay": { dark: warmClayDark, light: warmClayLight },
	"mist-blue": { dark: mistBlueDark, light: mistBlueLight },
	"graphite-lavender": { dark: graphiteDark, light: graphiteLight },
	sakura: { dark: sakuraDark, light: sakuraLight },
};

const DISPLAY_NAMES: Readonly<Record<ThemeFamilyId, Readonly<Record<Appearance, string>>>> = {
	"warm-clay": { dark: "Warm Clay Dark", light: "Warm Clay Light" },
	"mist-blue": { dark: "Mist Blue Dark", light: "Mist Blue Light" },
	"graphite-lavender": { dark: "Graphite Lavender Dark", light: "Graphite Lavender Light" },
	sakura: { dark: "Sakura Night", light: "Sakura Day" },
};

export const DEFAULT_THEME_FAMILY: ThemeFamilyId = "warm-clay";
export const DEFAULT_THEME_APPEARANCE: Appearance = "dark";

export function isThemeFamilyId(value: unknown): value is ThemeFamilyId {
	return typeof value === "string" && Object.hasOwn(PALETTE_TABLE, value);
}

export function isAppearance(value: unknown): value is Appearance {
	return value === "dark" || value === "light";
}

export function listThemeFamilies(): readonly (typeof THEME_FAMILIES)[number][] {
	return THEME_FAMILIES;
}

/** Selectable fixed-palette theme IDs (A–D). System adaptive is a disabled mode until implemented. */
export function listThemeIds(): readonly ThemeFamilyId[] {
	return THEME_FAMILIES.map((family) => family.id);
}

export interface ThemeModeInfo {
	readonly id: typeof SYSTEM_ADAPTIVE_THEME_ID;
	readonly displayName: string;
	readonly available: boolean;
	readonly note: string;
}

/**
 * Future modes. `system-adaptive` is intentionally unavailable (not selectable)
 * until the runtime terminal-palette resolver lands; do not persist it as an
 * active theme before then.
 */
export const THEME_MODES: readonly ThemeModeInfo[] = [
	{
		id: SYSTEM_ADAPTIVE_THEME_ID,
		displayName: "System Adaptive / 终端自适应",
		available: false,
		note: "terminal palette resolver not implemented yet; kept as meta-only, disabled in pickers",
	},
] as const;

export function listThemeModes(): readonly ThemeModeInfo[] {
	return THEME_MODES;
}

export function isThemeModeAvailable(id: string): boolean {
	const mode = THEME_MODES.find((entry) => entry.id === id);
	return mode?.available === true;
}

export function resolveThemeTokens(family: ThemeFamilyId, appearance: Appearance): ThemeTokens {
	const table = PALETTE_TABLE[family];
	if (!table) throw new Error(`unknown theme family: ${String(family)}`);
	const tokens = table[appearance];
	if (!tokens) throw new Error(`unknown theme appearance: ${String(appearance)}`);
	return { ...tokens };
}

export function getThemePalette(family: ThemeFamilyId, appearance: Appearance): ThemePalette {
	return {
		id: family,
		family,
		appearance,
		displayName: DISPLAY_NAMES[family][appearance],
		tokens: resolveThemeTokens(family, appearance),
	};
}

export function listThemePalettes(): ThemePalette[] {
	const out: ThemePalette[] = [];
	for (const family of THEME_FAMILIES) {
		for (const appearance of ["dark", "light"] as const) {
			out.push(getThemePalette(family.id, appearance));
		}
	}
	return out;
}

export function getDefaultTheme(): ThemePalette {
	return getThemePalette(DEFAULT_THEME_FAMILY, DEFAULT_THEME_APPEARANCE);
}

/** Validate that a token object contains every semantic token with a valid hex value. */
export function validateThemeTokens(tokens: unknown): string[] {
	const errors: string[] = [];
	if (tokens === null || typeof tokens !== "object" || Array.isArray(tokens)) {
		return ["theme tokens must be an object"];
	}
	const record = tokens as Record<string, unknown>;
	for (const name of THEME_TOKEN_NAMES) {
		const value = record[name];
		if (typeof value !== "string") {
			errors.push(`missing token: ${name}`);
			continue;
		}
		if (name === "userMessageBg") {
			if (value !== "") errors.push(`userMessageBg must be transparent (empty)`);
			continue;
		}
		if (!/^#[0-9a-fA-F]{6}$/.test(value)) {
			errors.push(`invalid hex token ${name}: ${String(value)}`);
		}
	}
	return errors;
}
