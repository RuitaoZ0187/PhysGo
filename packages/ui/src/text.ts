/**
 * Pure text / display-width utilities for physgo-ui.
 *
 * Consolidates the width/wrap/truncate helpers currently duplicated across
 * sidebar/text.ts, choice-ui/tui-utils.ts and context-view/ui/layout.ts.
 * No Pi imports, no filesystem, no side effects.
 */

export const MAX_INPUT_POINTS = 8000;

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b./g;

export function stripAnsi(text: string): string {
	return String(text).replace(ANSI_RE, "");
}

export function codePointLength(text: string): number {
	let count = 0;
	for (const _ of String(text)) count += 1;
	return count;
}

export function takeCodePoints(text: string, maxPoints: number): string {
	if (maxPoints <= 0) return "";
	let out = "";
	let count = 0;
	for (const ch of String(text)) {
		if (count >= maxPoints) break;
		out += ch;
		count += 1;
	}
	return out;
}

function stripControlExceptNewline(text: string): string {
	return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "");
}

/** Single-line user input: CR/LF/TAB collapse to one space; other controls removed. */
export function sanitizeInputText(text: string): string {
	const normalized = String(text)
		.replace(/\r\n|[\r\n\t]/g, " ")
		.replace(/\u0085|\u2028|\u2029/g, " ");
	return stripControlExceptNewline(normalized);
}

export function flattenPaste(raw: string, maxPoints: number = MAX_INPUT_POINTS): { text: string; tooLong: boolean } {
	const flattened = sanitizeInputText(raw);
	if (codePointLength(flattened) > maxPoints) return { text: "", tooLong: true };
	return { text: flattened, tooLong: false };
}

/** Escape control chars for display while preserving newline. */
export function escapeDisplay(text: string): string {
	return String(text)
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029")
		.replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g, (ch) => {
			const code = ch.charCodeAt(0);
			return `\\x${code.toString(16).padStart(2, "0")}`;
		});
}

export function charDisplayWidth(cp: number): number {
	if (cp === 0) return 0;
	if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
	if (
		(cp >= 0x0300 && cp <= 0x036f) ||
		(cp >= 0x1ab0 && cp <= 0x1aff) ||
		(cp >= 0x1dc0 && cp <= 0x1dff) ||
		(cp >= 0x20d0 && cp <= 0x20ff) ||
		(cp >= 0xfe20 && cp <= 0xfe2f)
	) {
		return 0;
	}
	if (
		(cp >= 0x1100 && cp <= 0x115f) ||
		cp === 0x2329 ||
		cp === 0x232a ||
		(cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe10 && cp <= 0xfe19) ||
		(cp >= 0xfe30 && cp <= 0xfe6f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x1f300 && cp <= 0x1f64f) ||
		(cp >= 0x1f900 && cp <= 0x1f9ff) ||
		(cp >= 0x20000 && cp <= 0x3fffd)
	) {
		return 2;
	}
	return 1;
}

/** Width of unstyled text. Dialogs pass escaped input, so ANSI is not interpreted here. */
export function visibleWidthApprox(text: string): number {
	let width = 0;
	for (const ch of String(text)) {
		const cp = ch.codePointAt(0) ?? 0;
		width += charDisplayWidth(cp);
	}
	return width;
}

/** Visible terminal width, ignoring ANSI escape sequences. */
export function visibleWidth(text: string): number {
	return visibleWidthApprox(stripAnsi(text));
}

function splitAnsiTokens(text: string): { ansi: boolean; value: string }[] {
	const out: { ansi: boolean; value: string }[] = [];
	let last = 0;
	const re = new RegExp(ANSI_RE.source, "g");
	for (;;) {
		const match = re.exec(text);
		if (match === null) break;
		if (match.index > last) out.push({ ansi: false, value: text.slice(last, match.index) });
		out.push({ ansi: true, value: match[0] });
		last = match.index + match[0].length;
	}
	if (last < text.length) out.push({ ansi: false, value: text.slice(last) });
	return out;
}

/** Truncate to visible width, appending `ellipsis` when cut. ANSI safe at token level. */
export function truncateToWidth(text: string, width: number, ellipsis = "…"): string {
	const safeWidth = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
	const input = String(text);
	if (visibleWidth(input) <= safeWidth) return input;
	if (safeWidth === 0) return "";
	const ellipsisWidth = visibleWidth(ellipsis);
	const target = Math.max(0, safeWidth - ellipsisWidth);
	let used = 0;
	let out = "";
	let truncated = false;
	for (const token of splitAnsiTokens(input)) {
		if (token.ansi) {
			out += token.value;
			continue;
		}
		for (const ch of token.value) {
			const w = charDisplayWidth(ch.codePointAt(0) ?? 0);
			if (used + w > target) {
				truncated = true;
				break;
			}
			out += ch;
			used += w;
		}
		if (truncated) break;
	}
	return out + ellipsis;
}

/** Pad with spaces or truncate to exactly `width` visible cells. */
export function fitLine(text: string, width: number): string {
	const safeWidth = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
	const clipped = truncateToWidth(String(text), safeWidth);
	const pad = Math.max(0, safeWidth - visibleWidth(clipped));
	return clipped + " ".repeat(pad);
}

/** Truncate the middle of long paths/ids, preserving both ends. */
export function middleTruncate(text: string, width: number, ellipsis = "…"): string {
	const input = String(text);
	const safeWidth = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 0;
	if (visibleWidth(input) <= safeWidth) return input;
	const chars = [...input];
	const ellipsisWidth = visibleWidth(ellipsis);
	const budget = safeWidth - ellipsisWidth;
	if (budget <= 0) return truncateToWidth(input, safeWidth, ellipsis);
	let left = "";
	let right = "";
	let leftWidth = 0;
	let rightWidth = 0;
	let li = 0;
	let ri = chars.length - 1;
	while (li <= ri) {
		const lw = charDisplayWidth(chars[li]!.codePointAt(0) ?? 0);
		if (leftWidth + lw <= Math.ceil(budget / 2) && li < ri) {
			left += chars[li++]!;
			leftWidth += lw;
			continue;
		}
		const rw = charDisplayWidth(chars[ri]!.codePointAt(0) ?? 0);
		if (rightWidth + rw <= Math.floor(budget / 2) && li < ri) {
			right = chars[ri--]! + right;
			rightWidth += rw;
			continue;
		}
		break;
	}
	// If one side could not fill its half, give leftover space to the other side.
	let remaining = budget - leftWidth - rightWidth;
	while (remaining > 0 && li <= ri) {
		const lw = charDisplayWidth(chars[li]!.codePointAt(0) ?? 0);
		if (lw <= remaining) {
			left += chars[li++]!;
			leftWidth += lw;
			remaining -= lw;
			continue;
		}
		const rw = charDisplayWidth(chars[ri]!.codePointAt(0) ?? 0);
		if (rw <= remaining) {
			right = chars[ri--]! + right;
			rightWidth += rw;
			remaining -= rw;
			continue;
		}
		break;
	}
	return `${left}${ellipsis}${right}`;
}

function wrapPlainLine(line: string, width: number): string[] {
	if (!Number.isFinite(width) || width <= 0) return [line];
	if (visibleWidth(line) <= width) return [line];
	const out: string[] = [];
	let current = "";
	let currentWidth = 0;
	for (const token of splitAnsiTokens(line)) {
		if (token.ansi) {
			current += token.value;
			continue;
		}
		for (const ch of token.value) {
			const w = charDisplayWidth(ch.codePointAt(0) ?? 0);
			if (currentWidth > 0 && currentWidth + w > width) {
				out.push(current);
				current = ch;
				currentWidth = w;
			} else {
				current += ch;
				currentWidth += w;
			}
		}
	}
	if (current.length > 0 || out.length === 0) out.push(current);
	return out;
}

/** Wrap multi-line text; each output line is <= width visible cells. */
export function wrapText(text: string, width: number): string[] {
	const out: string[] = [];
	for (const rawLine of String(text).split("\n")) {
		for (const line of wrapPlainLine(rawLine, width)) out.push(line);
	}
	return out;
}

/** Wrap a plain single-line snippet without breaking lines (returns array). */
export function wrapLine(text: string, width: number): string[] {
	return wrapPlainLine(String(text), width);
}

export function safeFg(theme: unknown, color: string, text: string): string {
	try {
		const t = theme as { fg?: (c: string, s: string) => unknown };
		if (t && typeof t.fg === "function") {
			const result = t.fg(color, text);
			if (typeof result === "string") return result;
		}
	} catch {
		// ignore broken themes
	}
	return text;
}

export function safeBold(theme: unknown, text: string): string {
	try {
		const t = theme as { bold?: (s: string) => unknown };
		if (t && typeof t.bold === "function") {
			const result = t.bold(text);
			if (typeof result === "string") return result;
		}
	} catch {
		// ignore broken themes
	}
	return text;
}
