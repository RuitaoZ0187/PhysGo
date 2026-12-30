/**
 * Pure ANSI styling helpers for physgo-ui renderers.
 *
 * Colors come from semantic ThemeTokens (hex); no Pi imports. Renderers emit
 * self-contained ANSI segments so styles never leak across lines. Terminal
 * 16-color fallback is intentionally out of scope here (the shell/pi-tui layer
 * can downgrade or the user picks a fixed palette); this module always emits
 * truecolor for hex tokens and supports a no-color mode for tests/snapshots.
 */

import type { ThemeTokenName, ThemeTokens } from "./tokens.ts";

export type ColorMode = "truecolor" | "256color" | "16color";

export interface TextStyleSpec {
	readonly fg?: string;
	readonly bg?: string;
	readonly bold?: boolean;
	readonly dim?: boolean;
	readonly italic?: boolean;
	readonly underline?: boolean;
	readonly inverse?: boolean;
}

export const ANSI_RESET = "\x1b[0m";

function hexToRgb(hex: string): [number, number, number] | null {
	const m = /^#([0-9a-fA-F]{6})$/.exec(hex.trim());
	if (!m) return null;
	const n = Number.parseInt(m[1]!, 16);
	return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

const RGB_CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;
const ANSI16_RGB: readonly [number, number, number][] = [
	[0, 0, 0],
	[170, 0, 0],
	[0, 170, 0],
	[170, 85, 0],
	[0, 0, 170],
	[170, 0, 170],
	[0, 170, 170],
	[170, 170, 170],
	[85, 85, 85],
	[255, 85, 85],
	[85, 255, 85],
	[255, 255, 85],
	[85, 85, 255],
	[255, 85, 255],
	[85, 255, 255],
	[255, 255, 255],
];

function nearestIndex(
	rgb: readonly [number, number, number],
	palette: readonly (readonly [number, number, number])[],
): number {
	let best = 0;
	let bestDist = Infinity;
	for (let i = 0; i < palette.length; i++) {
		const p = palette[i]!;
		const dr = rgb[0] - p[0];
		const dg = rgb[1] - p[1];
		const db = rgb[2] - p[2];
		const dist = dr * dr + dg * dg + db * db;
		if (dist < bestDist) {
			bestDist = dist;
			best = i;
		}
	}
	return best;
}

export function rgbTo256(rgb: readonly [number, number, number]): number {
	let best = 16;
	let bestDist = Infinity;
	for (let r = 0; r < 6; r++) {
		for (let g = 0; g < 6; g++) {
			for (let b = 0; b < 6; b++) {
				const pr = RGB_CUBE_LEVELS[r]!;
				const pg = RGB_CUBE_LEVELS[g]!;
				const pb = RGB_CUBE_LEVELS[b]!;
				const dist = (rgb[0] - pr) ** 2 + (rgb[1] - pg) ** 2 + (rgb[2] - pb) ** 2;
				if (dist < bestDist) {
					bestDist = dist;
					best = 16 + 36 * r + 6 * g + b;
				}
			}
		}
	}
	for (let i = 0; i < 24; i++) {
		const level = 8 + i * 10;
		const dist = (rgb[0] - level) ** 2 + (rgb[1] - level) ** 2 + (rgb[2] - level) ** 2;
		if (dist < bestDist) {
			bestDist = dist;
			best = 232 + i;
		}
	}
	return best;
}

export function rgbToAnsi16(rgb: readonly [number, number, number]): number {
	return nearestIndex(rgb, ANSI16_RGB);
}

function ansi16Code(index: number, bg: boolean): number {
	if (index < 8) return (bg ? 40 : 30) + index;
	return (bg ? 100 : 90) + (index - 8);
}

export function ansiCodeForStyle(spec: TextStyleSpec, mode: ColorMode = "truecolor"): string {
	const codes: string[] = [];
	if (spec.bold) codes.push("1");
	if (spec.dim) codes.push("2");
	if (spec.italic) codes.push("3");
	if (spec.underline) codes.push("4");
	if (spec.inverse) codes.push("7");
	if (spec.fg) {
		const rgb = hexToRgb(spec.fg);
		if (rgb) {
			if (mode === "truecolor") codes.push(`38;2;${rgb[0]};${rgb[1]};${rgb[2]}`);
			else if (mode === "256color") codes.push(`38;5;${rgbTo256(rgb)}`);
			else codes.push(String(ansi16Code(rgbToAnsi16(rgb), false)));
		}
	}
	if (spec.bg) {
		const rgb = hexToRgb(spec.bg);
		if (rgb) {
			if (mode === "truecolor") codes.push(`48;2;${rgb[0]};${rgb[1]};${rgb[2]}`);
			else if (mode === "256color") codes.push(`48;5;${rgbTo256(rgb)}`);
			else codes.push(String(ansi16Code(rgbToAnsi16(rgb), true)));
		}
	}
	return codes.length ? `\x1b[${codes.join(";")}m` : "";
}

/** Wrap `text` in a complete SGR segment; empty style returns text unchanged. */
export function styleText(text: string, spec: TextStyleSpec, resetAfter = true, mode: ColorMode = "truecolor"): string {
	const prefix = ansiCodeForStyle(spec, mode);
	if (!prefix) return text;
	return `${prefix}${text}${resetAfter ? ANSI_RESET : ""}`;
}

export interface Styler {
	readonly tokens: ThemeTokens;
	/** Style with semantic token names. */
	fg(token: ThemeTokenName, text: string, extra?: Omit<TextStyleSpec, "fg">): string;
	/** Style with a raw hex color (for caller-provided palette values). */
	rawFg(hex: string, text: string, extra?: Omit<TextStyleSpec, "fg">): string;
	bg(token: ThemeTokenName, text: string, extra?: Omit<TextStyleSpec, "bg">): string;
	style(text: string, spec: TextStyleSpec): string;
	bold(text: string): string;
	dim(text: string): string;
	italic(text: string): string;
	muted(text: string): string;
}

export function createStyler(tokens: ThemeTokens, mode: ColorMode = "truecolor"): Styler {
	return {
		tokens,
		fg(token, text, extra) {
			return styleText(text, { ...extra, fg: tokens[token] }, true, mode);
		},
		rawFg(hex, text, extra) {
			return styleText(text, { ...extra, fg: hex }, true, mode);
		},
		bg(token, text, extra) {
			return styleText(text, { ...extra, bg: tokens[token] }, true, mode);
		},
		style(text, spec) {
			return styleText(text, spec, true, mode);
		},
		bold(text) {
			return styleText(text, { bold: true });
		},
		dim(text) {
			return styleText(text, { dim: true });
		},
		italic(text) {
			return styleText(text, { italic: true });
		},
		muted(text) {
			return styleText(text, { fg: tokens.muted });
		},
	};
}

export function padLineEnd(line: string, width: number, visibleWidthFn: (s: string) => number): string {
	const w = Math.max(0, Math.floor(width));
	const current = visibleWidthFn(line);
	return current < w ? line + " ".repeat(w - current) : line;
}
