/**
 * Shared choice/dialog rendering primitives used by both the permission
 * approval dialog and the ask-user questionnaire dialog.
 *
 * Pure text utilities only (no Pi imports, no policy imports).
 */

import { escapeDisplay, safeBold, safeFg, wrapLines } from "./tui-utils.ts";

/** Shared dialog glyphs: change visual markers in one place. */
export const DIALOG_GLYPHS = {
	focusedPrefix: "› ",
	unfocusedPrefix: "  ",
	selected: "● ",
	unselected: "○ ",
	multiSelected: "[✓] ",
	multiUnselected: "[ ] ",
	other: "✎ ",
	cursor: "█",
} as const;

export interface RenderOptionRowOptions {
	focused: boolean;
	label: string;
	/** Optional leading marker such as "● ", "[✓] ", "✎ ". */
	marker?: string;
	description?: string;
	/** Optional suffix (note/custom preview), already user-friendly text. */
	suffix?: string;
	width: number;
	theme?: unknown;
}

export function normalizeRenderWidth(width: number): number {
	return Number.isFinite(width) && width > 0 ? Math.floor(width) : 80;
}

/**
 * Append escaped+wrapped text lines. Style is applied after wrapping so theme
 * ANSI sequences are never escaped into literal "\\x1b" text.
 */
export function renderDialogText(
	lines: string[],
	text: string,
	width: number,
	style?: (line: string) => string,
	indent = 0,
): void {
	const safeWidth = normalizeRenderWidth(width);
	const pad = " ".repeat(Math.max(0, Math.min(indent, Math.max(0, safeWidth - 1))));
	const avail = Math.max(1, safeWidth - pad.length);
	const escaped = escapeDisplay(String(text));
	for (const rawLine of escaped.split("\n")) {
		const wrapped = wrapLines(rawLine, avail);
		if (wrapped.length === 0) lines.push(pad);
		for (const line of wrapped) lines.push(pad + (style ? style(line) : line));
	}
}

export function renderDialogBold(lines: string[], text: string, width: number, theme?: unknown): void {
	renderDialogText(lines, text, width, (line) => safeBold(theme, line));
}

export function renderDialogDim(lines: string[], text: string, width: number, theme?: unknown, indent = 0): void {
	renderDialogText(lines, text, width, (line) => safeFg(theme, "dim", line), indent);
}

export function renderDialogError(lines: string[], text: string, width: number, theme?: unknown): void {
	renderDialogText(lines, text, width, (line) => safeFg(theme, "error", line));
}

export function renderOptionRow(lines: string[], opts: RenderOptionRowOptions): void {
	const safeWidth = normalizeRenderWidth(opts.width);
	const prefix = opts.focused ? DIALOG_GLYPHS.focusedPrefix : DIALOG_GLYPHS.unfocusedPrefix;
	const marker = opts.marker ?? "";
	const suffix = opts.suffix ? ` ${opts.suffix}` : "";
	const text = `${prefix}${marker}${opts.label}${suffix}`;
	renderDialogText(
		lines,
		text,
		safeWidth,
		opts.focused
			? (line) => safeBold(opts.theme, safeFg(opts.theme, "text", line))
			: (line) => safeFg(opts.theme, "text", line),
	);
	if (opts.description) {
		renderDialogText(lines, opts.description, safeWidth, (line) => safeFg(opts.theme, "dim", line), 4);
	}
}
