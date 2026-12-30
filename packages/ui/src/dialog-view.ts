/**
 * Shared dialog view model and layout renderer for all inline PhysGo Pi
 * dialogs. Plugins supply data only; spacing, indentation, wrapping, theme
 * application and option/editor/footer layout live here.
 *
 * Pure rendering module: only the local `scopedTheme` helper is imported
 * from the native theme module; no policy/state imports, no side effects.
 */

import {
	DIALOG_GLYPHS,
	normalizeRenderWidth,
	renderDialogDim,
	renderDialogError,
	renderDialogText,
	renderOptionRow,
} from "./dialog-render.ts";
import { scopedTheme } from "./native-theme.ts";
import { safeBg, safeBold, safeFg, visibleWidthApprox } from "./tui-utils.ts";

export interface DialogOptionView {
	focused: boolean;
	label: string;
	/** Optional leading marker such as "● ", "[x] ", "✎ ". */
	marker?: string;
	description?: string;
	/** Optional suffix (note/custom preview), already user-friendly text. */
	suffix?: string;
}

export interface DialogEditorView {
	label: string;
	value: string;
	error?: string;
	hint: string;
}

export interface DialogView {
	title?: string;
	body?: string;
	options?: readonly DialogOptionView[];
	/** Error shown in choose phase (non-editor). */
	error?: string;
	editor?: DialogEditorView;
	/** Footer hint shown when no editor is active. */
	hint?: string;
}

/**
 * Render one complete inline dialog view. Shared by permission approval,
 * ask-user questions and future choice/confirm dialogs.
 */
const ANSI_SGR_RE = /\x1b\[[0-9;]*m/g;

const BG_SEQUENCE_RE = /\x1b\[(?:4[0-7]|10[0-7]|48;[0-9;]+)m/;
const BG_RESET_RE = /\x1b\[(?:0|49)m/g;

/** Pick the theme's neutral panel background, or a reliable gray fallback when the system theme has no color. */
function dialogBackground(theme?: unknown): string {
	// Neutral panel surface only; never borrow customMessageBg (purple/injection).
	const probe = safeBg(theme, "toolPendingBg", "");
	const match = BG_SEQUENCE_RE.exec(probe);
	if (match) return match[0];
	const appearance = (theme as { appearance?: string } | undefined)?.appearance;
	// 256-color neutral grays: visible gray panel on both dark and light terminals.
	return appearance === "light" ? "\x1b[48;5;253m" : "\x1b[48;5;239m";
}

/** Pad a rendered dialog line to the full modal width and paint its neutral gray panel background. */
function paintDialogLine(line: string, width: number, background: string): string {
	const plainWidth = visibleWidthApprox(line.replace(ANSI_SGR_RE, ""));
	const padded = line + " ".repeat(Math.max(0, width - plainWidth));
	// Re-apply the background after inner SGR resets (e.g. bold title resets to 0m) so the
	// entire popup row keeps its gray panel surface.
	const body = padded.replace(BG_RESET_RE, (reset) => `${reset}${background}`);
	return `${background}${body}\x1b[49m`;
}

export function renderDialogView(view: DialogView, width: number, theme?: unknown): string[] {
	if (theme && typeof theme === "object") theme = scopedTheme(theme as any, "dialog");
	const safeWidth = normalizeRenderWidth(width);
	const lines: string[] = [];
	// Reserve one rail + one space on each side so the rounded frame matches the dialog width.
	const boxed = safeWidth >= 8;
	const contentWidth = boxed ? Math.max(1, safeWidth - 4) : safeWidth;

	if (view.title) {
		renderDialogText(lines, view.title, contentWidth, (line) => safeBold(theme, safeFg(theme, "toolTitle", line)));
	}
	if (view.body !== undefined && view.body !== "") {
		if (view.title) lines.push("");
		renderDialogText(lines, view.body, contentWidth, (line) => safeFg(theme, "text", line));
	}
	if (view.title || (view.body !== undefined && view.body !== "")) {
		lines.push("");
	}

	for (const option of view.options ?? []) {
		renderOptionRow(lines, {
			focused: option.focused,
			marker: option.marker,
			label: option.label,
			description: option.description,
			suffix: option.suffix,
			width: contentWidth,
			theme,
		});
	}

	lines.push("");
	if (view.editor) {
		renderDialogText(lines, view.editor.label, contentWidth, (line) => safeFg(theme, "text", line));
		renderDialogText(lines, `${view.editor.value}${DIALOG_GLYPHS.cursor}`, contentWidth, (line) =>
			safeFg(theme, "text", line),
		);
		if (view.editor.error) {
			renderDialogError(lines, view.editor.error, contentWidth, theme);
		}
		renderDialogDim(lines, view.editor.hint, contentWidth, theme);
	} else {
		if (view.error) {
			renderDialogError(lines, view.error, contentWidth, theme);
		}
		if (view.hint) {
			renderDialogDim(lines, view.hint, contentWidth, theme);
		}
	}

	const background = dialogBackground(theme);
	if (!boxed) return ["", ...lines, ""].map((line) => paintDialogLine(line, safeWidth, background));

	const borderColor = (text: string) => {
		const primary = safeFg(theme, "border", text);
		return primary !== text ? primary : safeFg(theme, "borderMuted", text);
	};
	const paintBorder = (text: string) => borderColor(text);
	const innerWidth = Math.max(0, safeWidth - 4);
	const padInner = (line: string): string => {
		const plainWidth = visibleWidthApprox(line.replace(ANSI_SGR_RE, ""));
		const clipped = plainWidth > innerWidth ? truncatePlainToWidth(line, innerWidth) : line;
		const clippedWidth = visibleWidthApprox(clipped.replace(ANSI_SGR_RE, ""));
		return clipped + " ".repeat(Math.max(0, innerWidth - clippedWidth));
	};
	const top = paintBorder(`╭${"─".repeat(safeWidth - 2)}╮`);
	const bottom = paintBorder(`╰${"─".repeat(safeWidth - 2)}╯`);
	const inner = ["", ...lines, ""].map((line) => `${paintBorder("│")} ${padInner(line)} ${paintBorder("│")}`);
	return [top, ...inner, bottom].map((line) => paintDialogLine(line, safeWidth, background));
}

/** Plain-aware truncation for a single dialog line (keeps the visible width budget, drops overflow). */
function truncatePlainToWidth(line: string, width: number): string {
	const plain = line.replace(ANSI_SGR_RE, "");
	if (visibleWidthApprox(plain) <= width) return line;
	let out = "";
	let visible = 0;
	const regex = /\x1b\[[0-9;]*m|[\s\S]/gu;
	for (const match of line.matchAll(regex)) {
		const token = match[0];
		if (token.startsWith("\x1b[")) {
			out += token;
			continue;
		}
		const w = visibleWidthApprox(token);
		if (visible + w > Math.max(0, width - 1)) break;
		out += token;
		visible += w;
	}
	return `${out}…`;
}
