import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export interface EditorFrameOptions {
	focused?: boolean;
	theme?: { fg?: (color: string, text: string) => unknown };
}

function paint(options: EditorFrameOptions, color: string, text: string): string {
	try {
		const result = options.theme?.fg?.(color, text);
		if (typeof result === "string") return result;
	} catch {
		// theme fallback
	}
	return text;
}

/**
 * Rounded editor frame matching the main PhysGo editor: `╭──╮ / │ content │ / ╰──╯`.
 * `innerLines` are rendered at width - 4 so the frame adds one rail column and one inner space per side.
 */
const SGR_RE = /\x1b\[[0-9;]*m/g;
const HORIZONTAL_BORDER_RE = /^[─\s]+$/;
const SCROLL_BORDER_RE = /^─*\s*[↑↓]\s+\d+\s+more\s*─*$/;

function isRawEditorBorder(line: string): boolean {
	const plain = line.replace(SGR_RE, "").trim();
	return HORIZONTAL_BORDER_RE.test(plain) || SCROLL_BORDER_RE.test(plain);
}

/** Strip the base pi-tui Editor's horizontal border rows; the frame replaces them with rounded borders. */
function editorContentLines(innerLines: readonly string[]): string[] {
	const lines = [...innerLines];
	if (lines.length === 0) return [""];
	if (lines.length >= 2 && isRawEditorBorder(lines[0]!) && isRawEditorBorder(lines[lines.length - 1]!)) {
		return lines.slice(1, -1);
	}
	if (lines.length >= 2 && isRawEditorBorder(lines[0]!)) return lines.slice(1);
	if (lines.length >= 2 && isRawEditorBorder(lines[lines.length - 1]!)) return lines.slice(0, -1);
	return lines;
}

export function renderEditorFrame(
	innerLines: readonly string[],
	width: number,
	options: EditorFrameOptions = {},
): string[] {
	const w = Math.max(2, Math.floor(width));
	const borderColor = options.focused ? "accent" : "border";
	const border = (text: string) => paint(options, borderColor, text);
	if (w < 6) {
		const clipped = editorContentLines(innerLines).join(" ").trim();
		return [border(truncateToWidth(` ${clipped} `, w, "…"))];
	}
	const innerWidth = Math.max(0, w - 4);
	const content = editorContentLines(innerLines);
	const body = content.length > 0 ? content : [""];
	const top = border(`╭${"─".repeat(w - 2)}╮`);
	const bottom = border(`╰${"─".repeat(w - 2)}╯`);
	const rows = body.map((line) => {
		const clipped = truncateToWidth(String(line ?? ""), innerWidth, "");
		const padded = clipped + " ".repeat(Math.max(0, innerWidth - visibleWidth(clipped)));
		return `${border("│")} ${padded} ${border("│")}`;
	});
	return [top, ...rows, bottom];
}
