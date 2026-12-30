// Adapted from pi-open-tui 0.4.10. See licenses/pi-open-tui-MIT.txt.
import type { CustomEditor } from "@earendil-works/pi-coding-agent";
import type { EditorComponent, TUI } from "@earendil-works/pi-tui";
import { CURSOR_MARKER, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import type { CursorStyle } from "./open-tui.ts";

import { findBottomBorderIndex, isEditorBorderLine, stripAnsi } from "./utils.ts";

function fillLine(content: string, width: number): string {
	const truncated = truncateToWidth(content, Math.max(0, width), "");
	const pad = " ".repeat(Math.max(0, width - visibleWidth(truncated)));
	return `${truncated}${pad}`;
}

const CURSOR_STYLE_SEQUENCES: Partial<Record<CursorStyle, string>> = {
	bar: "\x1b[6 q",
	underline: "\x1b[4 q",
};
const DEFAULT_CURSOR_STYLE_SEQUENCE = "\x1b[0 q";
const EDITOR_FRAME_LEFT_INSET = 2;
const EDITOR_FRAME_HORIZONTAL_CHROME = EDITOR_FRAME_LEFT_INSET * 2;

interface WorkingStatusIndicator {
	renderInBorder(width: number): string;
	renderSpinnerInBorder(width: number): string;
}

// pi-tui's renderFakeCursor() markers (FAKE_CURSOR_START/END, not exported). Truncation can drop the end marker.
const FAKE_CURSOR = /\x1b_pi:fc\x07([\s\S]*?)(?:\x1b_pi:\/fc\x07|$)/g;

function removeSoftwareCursor(line: string, cursorMarker = ""): string {
	return line.replace(FAKE_CURSOR, (_match, cursor: string) => {
		const replacement = `${cursorMarker}${cursor}`;
		cursorMarker = "";
		return replacement;
	});
}

function configureCursor(tui: TUI, cursorStyle: CursorStyle): void {
	if (cursorStyle === "block") return;
	tui.setShowHardwareCursor(true);
	const sequence = CURSOR_STYLE_SEQUENCES[cursorStyle];
	if (sequence) tui.terminal.write(sequence);
}

interface BorderGap {
	col: number;
	width: number;
}

function roundedBorder(
	width: number,
	kind: "top" | "bottom",
	paint: (s: string) => string,
	sourceLine?: string,
	indicator?: WorkingStatusIndicator,
	gaps?: BorderGap[],
): string {
	if (width < 2) return paint(truncateToWidth(kind === "top" ? "╭╮" : "╰╯", width, ""));
	const corners = kind === "top" ? (["╭", "╮"] as const) : (["╰", "╯"] as const);

	if (kind === "top" && indicator) {
		const plain = sourceLine ? stripAnsi(sourceLine) : "";
		const scrollMatch = plain.match(/([↑↓]\s+\d+\s+more)/);
		const contentWidth = width - 2;
		let status = indicator.renderInBorder(Math.max(1, contentWidth - 5));
		let statusWidth = visibleWidth(status);
		if (statusWidth > 0) {
			const overflowLabel = scrollMatch ? ` ${scrollMatch[1]} ` : undefined;
			const overflowLabelWidth = overflowLabel ? visibleWidth(overflowLabel) : 0;
			const overflowStart = Math.floor((contentWidth - overflowLabelWidth) / 2);
			const canFitOverflow = () =>
				overflowLabel !== undefined &&
				overflowLabelWidth + 2 <= contentWidth &&
				overflowStart - (3 + statusWidth + 1) >= 1;
			if (overflowLabel && !canFitOverflow()) {
				status = indicator.renderSpinnerInBorder(contentWidth);
				statusWidth = visibleWidth(status);
			}
			if (canFitOverflow()) {
				const leftBlockWidth = 3 + statusWidth + 1;
				gaps?.push(
					{ col: 1 + leftBlockWidth, width: overflowStart - leftBlockWidth },
					{
						col: 1 + overflowStart + overflowLabelWidth,
						width: contentWidth - overflowStart - overflowLabelWidth,
					},
				);
				return `${paint(`${corners[0]}── `)}${status}${paint(` ${"─".repeat(overflowStart - leftBlockWidth)}${overflowLabel}${"─".repeat(contentWidth - overflowStart - overflowLabelWidth)}${corners[1]}`)}`;
			}
			if (contentWidth >= statusWidth + 5) {
				gaps?.push({ col: 1 + statusWidth + 4, width: contentWidth - statusWidth - 4 });
				return `${paint(`${corners[0]}── `)}${status}${paint(` ${"─".repeat(contentWidth - statusWidth - 4)}${corners[1]}`)}`;
			}
			status = indicator.renderSpinnerInBorder(contentWidth);
			statusWidth = visibleWidth(status);
			const prefixWidth = Math.min(3, Math.max(0, contentWidth - statusWidth));
			gaps?.push({
				col: 1 + prefixWidth + statusWidth,
				width: Math.max(0, contentWidth - prefixWidth - statusWidth),
			});
			return `${paint(`${corners[0]}${"─".repeat(prefixWidth)}`)}${status}${paint(`${"─".repeat(Math.max(0, contentWidth - prefixWidth - statusWidth))}${corners[1]}`)}`;
		}
	}

	if (sourceLine) {
		const plain = stripAnsi(sourceLine);
		const scrollMatch = plain.match(/([↑↓]\s+\d+\s+more)/);
		if (scrollMatch) {
			const label = `─── ${scrollMatch[1]} `;
			const fill = Math.max(0, width - 2 - visibleWidth(label));
			gaps?.push({ col: 1 + visibleWidth(label), width: fill });
			return paint(`${corners[0]}${label}${"─".repeat(fill)}${corners[1]}`);
		}
	}

	gaps?.push({ col: 1, width: width - 2 });
	return paint(`${corners[0]}${"─".repeat(Math.max(0, width - 2))}${corners[1]}`);
}

interface OpenTuiEditorOptions {
	cursorStyle?: CursorStyle;
}

/** Capabilities this decorator adds to the editor instance it wraps. */
interface OpenTuiEditorDecoration {
	embedWorkingStatus?: boolean;
	setWorkingStatusIndicator(indicator: WorkingStatusIndicator | undefined): void;
	setCursorStyle(cursorStyle: CursorStyle, blockHardwareCursor?: boolean): void;
}

type FrameableEditor = EditorComponent &
	Pick<CustomEditor, "focused" | "borderColor" | "handleMouse" | "getPaddingX" | "setPaddingX">;

interface EditorDecoration {
	tui: TUI;
	editor: FrameableEditor;
	cursorStyle: CursorStyle;
	previewHardwareCursor: boolean;
	indicator: WorkingStatusIndicator | undefined;
	baseRender: (width: number) => readonly string[];
	framedWidth: number | undefined;
	active: boolean;
	cleanup(): void;
}

// One decoration per instance: installing twice must not stack two frames.
const DECORATIONS = new WeakMap<object, EditorDecoration>();

function applyCursorStyle(decoration: EditorDecoration, cursorStyle: CursorStyle, blockHardwareCursor = false): void {
	const styleChanged = cursorStyle !== decoration.cursorStyle;
	decoration.previewHardwareCursor = cursorStyle !== "block";
	decoration.cursorStyle = cursorStyle;
	if (styleChanged) {
		const tui = decoration.tui;
		if (cursorStyle === "block") {
			tui.terminal.write(DEFAULT_CURSOR_STYLE_SEQUENCE);
			tui.setShowHardwareCursor(blockHardwareCursor);
		} else {
			configureCursor(tui, cursorStyle);
		}
	}
	decoration.tui.requestRender();
}

function renderWithCursor(decoration: EditorDecoration, width: number): readonly string[] {
	const renderedLines = decoration.baseRender(width);
	if (decoration.cursorStyle === "block") return renderedLines;

	const tui = decoration.tui;
	// Pi re-applies settings.showHardwareCursor after session_start (/reload,
	// /new, session switches). Non-block styles have no software cursor left to
	// fall back on, so re-assert the hardware cursor instead of losing it.
	if (!tui.getShowHardwareCursor()) configureCursor(tui, decoration.cursorStyle);

	// A focused overlay suppresses the editor's cursor marker. Preserve its
	// position only for the live settings preview, then clear it on refocus.
	const focused = decoration.editor.focused;
	let cursorMarker = decoration.previewHardwareCursor && !focused ? CURSOR_MARKER : "";
	if (focused) decoration.previewHardwareCursor = false;
	return renderedLines.map((line) => {
		const rendered = removeSoftwareCursor(line, cursorMarker);
		if (rendered !== line) cursorMarker = "";
		return rendered;
	});
}

function renderFrame(decoration: EditorDecoration, width: number): readonly string[] {
	decoration.framedWidth = undefined;
	if (width < EDITOR_FRAME_HORIZONTAL_CHROME) return renderWithCursor(decoration, width);

	const innerWidth = Math.max(0, width - EDITOR_FRAME_HORIZONTAL_CHROME);
	const baseLines = renderWithCursor(decoration, innerWidth);
	const bottomIdx = findBottomBorderIndex(baseLines);
	if (bottomIdx <= 1 || !isEditorBorderLine(baseLines[0] ?? "") || !isEditorBorderLine(baseLines[bottomIdx] ?? "")) {
		return renderWithCursor(decoration, width);
	}
	const borderPaint = (text: string) => decoration.editor.borderColor(text);
	const rail = borderPaint("│");

	const result: string[] = [];
	const topGaps: BorderGap[] = [];
	const bottomGaps: BorderGap[] = [];
	result.push(roundedBorder(width, "top", borderPaint, baseLines[0], decoration.indicator, topGaps));

	for (let i = 1; i < bottomIdx; i++) {
		const line = baseLines[i] ?? "";
		result.push(`${rail} ${fillLine(line, innerWidth)} ${rail}`);
	}

	result.push(roundedBorder(width, "bottom", borderPaint, baseLines[bottomIdx], undefined, bottomGaps));

	for (let i = bottomIdx + 1; i < baseLines.length; i++) {
		result.push(baseLines[i]!);
	}

	decoration.framedWidth = width;
	return result.map((line) => truncateToWidth(line, width, ""));
}

/**
 * Adds the open-tui frame to an existing editor **in place** and returns that same
 * instance. Patching (instead of wrapping) keeps `onSubmit` / `onChange` / `handleInput`
 * on one object, so Pi and every extension that wrapped the factory before us keep working.
 */
export function decorateOpenTuiEditor<T extends FrameableEditor>(
	editor: T,
	tui: TUI,
	options: OpenTuiEditorOptions = {},
): T & OpenTuiEditorDecoration {
	const existing = DECORATIONS.get(editor);
	if (existing) return editor as T & OpenTuiEditorDecoration;

	const decorated = editor as FrameableEditor & OpenTuiEditorDecoration;
	const restore: (() => void)[] = [];
	const baseHandleMouse = editor.handleMouse.bind(editor);
	const baseSetPaddingX = editor.setPaddingX.bind(editor);
	const baseSetWorkingStatus = decorated.setWorkingStatusIndicator?.bind(editor);
	const baseSetCursorStyle = decorated.setCursorStyle?.bind(editor);
	let padding = editor.getPaddingX();
	const decoration: EditorDecoration = {
		tui,
		editor,
		cursorStyle: options.cursorStyle ?? "block",
		previewHardwareCursor: false,
		indicator: undefined,
		baseRender: editor.render.bind(editor),
		framedWidth: undefined,
		active: true,
		cleanup() {
			if (!decoration.active) return;
			decoration.active = false;
			for (const undo of restore) undo();
			baseSetPaddingX(padding);
			DECORATIONS.delete(editor);
		},
	};
	// 只撤销仍属于自己的属性；后来包装的方法会通过 active=false 调用原实现。
	const patch = <K extends keyof OpenTuiEditorDecoration | "render" | "handleMouse" | "setPaddingX">(
		key: K,
		value: (FrameableEditor & OpenTuiEditorDecoration)[K],
	): void => {
		const descriptor = Object.getOwnPropertyDescriptor(editor, key);
		decorated[key] = value;
		restore.push(() => {
			if (decorated[key] !== value) return;
			if (descriptor) Object.defineProperty(editor, key, descriptor);
			else Reflect.deleteProperty(editor, key);
		});
	};
	DECORATIONS.set(editor, decoration);
	configureCursor(tui, decoration.cursorStyle);
	patch("embedWorkingStatus", true);
	patch("setWorkingStatusIndicator", (indicator) => {
		if (!decoration.active) return baseSetWorkingStatus?.(indicator);
		decoration.indicator = indicator;
		tui.requestRender();
	});
	patch("setCursorStyle", (style, hardware = false) => {
		if (decoration.active) applyCursorStyle(decoration, style, hardware);
		else baseSetCursorStyle?.(style, hardware);
	});
	patch("render", (width) => {
		if (!decoration.active) return decoration.baseRender(width);
		return renderFrame(decoration, width);
	});
	patch("handleMouse", (event) => {
		return baseHandleMouse(
			decoration.active && event.width === decoration.framedWidth
				? { ...event, x: event.x - EDITOR_FRAME_LEFT_INSET, width: event.width - EDITOR_FRAME_HORIZONTAL_CHROME }
				: event,
		);
	});
	patch("setPaddingX", (nextPadding) => {
		padding = nextPadding;
		baseSetPaddingX(decoration.active ? 0 : nextPadding);
	});
	baseSetPaddingX(0);
	return editor as T & OpenTuiEditorDecoration;
}

export function mountEditor(editor: CustomEditor, tui: TUI, cursorStyle: CursorStyle = "block") {
	const hardware = tui.getShowHardwareCursor();
	const mounted = decorateOpenTuiEditor(editor, tui, { cursorStyle });
	return () => {
		if (cursorStyle !== "block") mounted.setCursorStyle("block", hardware);
		DECORATIONS.get(editor)?.cleanup();
	};
}
