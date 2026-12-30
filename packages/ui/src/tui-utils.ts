/**
 * Pure terminal/text utilities shared by PhysGo local UI plugins.
 * No Pi imports, no policy imports, no side effects.
 */

import { charDisplayWidth, visibleWidthApprox } from "./text.ts";

export {
	codePointLength,
	escapeDisplay,
	flattenPaste,
	MAX_INPUT_POINTS,
	safeBold,
	safeFg,
	sanitizeInputText,
	takeCodePoints,
	visibleWidthApprox,
} from "./text.ts";

function wrapPlainLine(line: string, width: number): string[] {
	if (!Number.isFinite(width) || width <= 0) return [line];
	if (visibleWidthApprox(line) <= width) return [line];
	const out: string[] = [];
	let current = "";
	let currentWidth = 0;
	for (const ch of line) {
		const w = charDisplayWidth(ch.codePointAt(0) ?? 0);
		if (current.length > 0 && currentWidth + w > width) {
			out.push(current);
			current = ch;
			currentWidth = w;
		} else {
			current += ch;
			currentWidth += w;
		}
	}
	if (current.length > 0 || out.length === 0) out.push(current);
	return out;
}

/**
 * Wrap multi-line text to a maximum visible width. Each returned line is
 * <= width display cells (with the approximate width function above).
 */
export function wrapLines(text: string, width: number): string[] {
	const input = String(text);
	const out: string[] = [];
	for (const rawLine of input.split("\n")) {
		for (const line of wrapPlainLine(rawLine, width)) out.push(line);
	}
	return out;
}

export function safeBg(theme: unknown, color: string, text: string): string {
	try {
		const t = theme as { bg?: (c: string, s: string) => unknown };
		if (t && typeof t.bg === "function") {
			const result = t.bg(color, text);
			if (typeof result === "string") return result;
		}
	} catch {
		// ignore theme errors
	}
	return text;
}
