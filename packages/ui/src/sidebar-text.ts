import { visibleWidth } from "@earendil-works/pi-tui";

/** Wrap plain (no ANSI) text to a display width, preserving existing newlines. */
export function wrapPlainText(text: string, width: number): string[] {
	const maxWidth = Math.max(1, Math.floor(width));
	const out: string[] = [];
	for (const rawLine of String(text).split("\n")) {
		if (rawLine.length === 0) {
			out.push("");
			continue;
		}
		let current = "";
		let currentWidth = 0;
		for (const char of rawLine) {
			const charWidth = visibleWidth(char);
			if (currentWidth > 0 && currentWidth + charWidth > maxWidth) {
				out.push(current);
				current = char;
				currentWidth = charWidth;
			} else {
				current += char;
				currentWidth += charWidth;
			}
		}
		if (current.length > 0 || rawLine.length === 0) out.push(current);
	}
	return out.length > 0 ? out : [""];
}
