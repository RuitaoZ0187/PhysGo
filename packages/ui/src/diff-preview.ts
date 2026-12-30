import type { Theme } from "./native-theme.ts";

interface Syntax {
	getLanguageFromPath(path: string): string | undefined;
	highlightCode(source: string, language: string): string[];
}

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { diffWordsWithSpace } from "diff";
import {
	buildErrorDiffDocument,
	buildWriteDiffDocument,
	chooseDiffLayout,
	DIFF_SPLIT_SEPARATOR,
	type DiffDocument,
	type DiffLayoutMode,
	type DiffLine,
	diffStatsText,
	extractDiffCopyText,
	getSplitGeometry,
	pairDiffLinesForSplit,
	parseEditDisplayDiff,
	resolveDiffLabels,
	type WriteDiffLabels,
} from "./diff.ts";
import { appKeyLabel } from "./key-hint.ts";

const ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[@-_])/g;
const SGR = /\x1b\[([\d;]*)m/g;
const MAX_PREVIEW_LINES = 16;
const MAX_EXPANDED_LINES = 2000;
const MAX_HIGHLIGHT_CHARS = 16_384;
const MAX_WORD_CHARS = 4_096;
const MAX_DETERMINISTIC_WORD_CHARS = 512;

type Span = { start: number; end: number };

interface RenderLine extends DiffLine {
	highlighted?: string;
	spans?: Span[];
}

export type ToolPreviewState = "known" | "confirmed-new" | "unknown-before" | "error";

export interface ToolPreviewOptions {
	state?: ToolPreviewState;
	error?: string;
	labels?: Partial<WriteDiffLabels>;
	layout?: DiffLayoutMode;
	showLineNumbers?: boolean;
}

export type ToolPreviewRenderer = (width: number, indent: string, expanded?: boolean) => string[];

function stripAnsi(text: string): string {
	return text.replace(ANSI_RE, "");
}

/** Code keeps its indentation and blank lines; raw terminal controls never reach highlighting. */
export function codeLines(source: string): string[] {
	if (!source) return [];
	const clean = stripAnsi(source)
		.replace(/\r\n?/g, "\n")
		.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\uFFF9-\uFFFB]/g, "")
		.replace(/\t/g, "   ");
	return clean.replace(/\n$/, "").split("\n");
}

function changedWords(oldLine: RenderLine, newLine: RenderLine): void {
	const chars = Math.max(oldLine.text.length, newLine.text.length);
	if (chars > MAX_WORD_CHARS) return;
	const options = chars <= MAX_DETERMINISTIC_WORD_CHARS ? { maxEditLength: 256 } : { timeout: 5, maxEditLength: 256 };
	const changes = diffWordsWithSpace(oldLine.text, newLine.text, options);
	if (!changes) return;
	const shared = changes
		.filter((part) => !part.added && !part.removed)
		.reduce((count, part) => count + part.value.replace(/\s/g, "").length, 0);
	if (shared < 0.3 * Math.max(oldLine.text.trim().length, newLine.text.trim().length) || shared === 0) return;
	let oldOffset = 0;
	let newOffset = 0;
	oldLine.spans = [];
	newLine.spans = [];
	for (const part of changes) {
		if (part.removed) oldLine.spans.push({ start: oldOffset, end: oldOffset + part.value.length });
		if (part.added) newLine.spans.push({ start: newOffset, end: newOffset + part.value.length });
		if (!part.added) oldOffset += part.value.length;
		if (!part.removed) newOffset += part.value.length;
	}
}

function highlightSource(
	syntax: Syntax,
	source: string,
	language: string | undefined,
	theme: Theme,
	expected: readonly string[],
): string[] | undefined {
	const colored =
		language && source.length <= MAX_HIGHLIGHT_CHARS ? syntax.highlightCode(source, language) : undefined;
	if (!colored) return undefined;
	const unsupported = colored.every((line, index) => line === theme.fg("mdCodeBlock", expected[index] ?? ""));
	return unsupported ? undefined : colored;
}

function highlightLines(syntax: Syntax, lines: readonly RenderLine[], path: string, theme: Theme): void {
	const language = syntax.getLanguageFromPath(path);
	for (let start = 0; start < lines.length; ) {
		if (lines[start]!.type === "gap") {
			start++;
			continue;
		}
		let end = start;
		while (end < lines.length && lines[end]!.type !== "gap") end++;
		const segment = lines.slice(start, end);
		const oldLines = segment.filter((line) => line.type !== "added" && line.type !== "preview");
		const newLines = segment.filter((line) => line.type !== "removed");
		const oldColored =
			oldLines.length > 0 && segment.some((line) => line.type === "removed")
				? highlightSource(
						syntax,
						oldLines.map((line) => line.text).join("\n"),
						language,
						theme,
						oldLines.map((line) => line.text),
					)
				: undefined;
		const newColored =
			newLines.length > 0
				? highlightSource(
						syntax,
						newLines.map((line) => line.text).join("\n"),
						language,
						theme,
						newLines.map((line) => line.text),
					)
				: undefined;
		for (let i = 0; i < oldLines.length; i++) {
			const line = oldLines[i]!;
			if (line.type === "removed") {
				line.highlighted = oldColored?.[i] ?? theme.fg("toolOutput", line.text);
			}
		}
		for (let i = 0; i < newLines.length; i++) {
			const line = newLines[i]!;
			if (line.type === "context" || line.type === "added" || line.type === "preview") {
				line.highlighted = newColored?.[i] ?? theme.fg("toolOutput", line.text);
			}
		}
		start = end;
	}
}

/** Insert word bands by UTF-16 source offsets, leaving syntax ANSI outside the offset count. */
function withBands(code: string, spans: Span[], base: string, word: string): string {
	if (spans.length === 0)
		return (
			base +
			code.replace(SGR, (sgr, values: string) =>
				values === "" || values.split(";").some((value) => value === "0" || value === "49") ? sgr + base : sgr,
			)
		);
	let output = base;
	let offset = 0;
	let spanIndex = 0;
	let active = base;
	let from = 0;
	const append = (text: string) => {
		for (const char of text) {
			while (spans[spanIndex] && spans[spanIndex]!.end <= offset) spanIndex++;
			const span = spans[spanIndex];
			const next = span && span.start < offset + char.length && span.end > offset ? word : base;
			if (next !== active) output += next;
			active = next;
			output += char;
			offset += char.length;
		}
	};
	for (const match of code.matchAll(SGR)) {
		append(code.slice(from, match.index));
		output += match[0];
		if (match[1] === "" || match[1]!.split(";").some((value) => value === "0" || value === "49")) output += active;
		from = match.index + match[0].length;
	}
	append(code.slice(from));
	return output;
}

function themeBgCode(theme: Theme, token: "toolSuccessBg" | "toolErrorBg"): string {
	try {
		const sample = theme.bg(token, "x");
		const match = /\x1b\[(?:48;[0-9;]+|4[0-7])m/.exec(sample);
		return match?.[0] ?? "";
	} catch {
		return "";
	}
}

function lineNumbersWidth(lines: readonly DiffLine[]): number {
	let max = 0;
	for (const line of lines) {
		if (line.oldLineNumber !== undefined) max = Math.max(max, line.oldLineNumber);
		if (line.newLineNumber !== undefined) max = Math.max(max, line.newLineNumber);
	}
	return Math.max(1, String(max).length);
}

function lineNumber(line: DiffLine, side?: "old" | "new"): number | undefined {
	if (side === "old") return line.oldLineNumber ?? line.newLineNumber;
	if (side === "new") return line.newLineNumber ?? line.oldLineNumber;
	return line.type === "removed" ? line.oldLineNumber : (line.newLineNumber ?? line.oldLineNumber);
}

function unifiedPrefix(line: DiffLine, digits: number, showNumbers: boolean): string {
	if (!showNumbers) {
		const sign = line.type === "added" ? "+" : line.type === "removed" ? "-" : " ";
		return `${sign} `;
	}
	const number = lineNumber(line);
	const sign = line.type === "added" ? "+" : line.type === "removed" ? "-" : " ";
	return `${sign}${number === undefined ? " ".repeat(digits) : String(number).padStart(digits, " ")} `;
}

function splitPrefix(line: DiffLine | undefined, digits: number, showNumbers: boolean, side: "old" | "new"): string {
	if (!line) {
		return showNumbers ? " ".repeat(digits + 2) : "  ";
	}
	const sign = line.type === "added" || line.type === "removed" ? (side === "old" ? "-" : "+") : " ";
	if (!showNumbers) return `${sign} `;
	const number = lineNumber(line, side);
	return `${sign}${number === undefined ? " ".repeat(digits) : String(number).padStart(digits, " ")} `;
}

function stylePrefix(plain: string, line: DiffLine, theme: Theme): string {
	if (line.type === "added") return theme.fg("toolDiffAdded", plain);
	if (line.type === "removed") return theme.fg("toolDiffRemoved", plain);
	if (line.type === "preview") return theme.fg("dim", plain);
	return theme.fg("dim", plain);
}

function styledUnifiedLine(
	line: RenderLine,
	width: number,
	digits: number,
	showNumbers: boolean,
	theme: Theme,
): string {
	if (line.type === "gap") {
		const prefixWidth = showNumbers ? digits + 2 : 2;
		return fitPlain(theme.fg("dim", `${" ".repeat(prefixWidth)}…`), width);
	}
	const prefixPlain = unifiedPrefix(line, digits, showNumbers);
	const prefixStyled = stylePrefix(prefixPlain, line, theme);
	const text = line.highlighted ?? theme.fg("toolOutput", line.text);
	const raw = prefixStyled + text;
	if (line.type !== "added" && line.type !== "removed") return fitPlain(raw, width);
	const bg = themeBgCode(theme, line.type === "added" ? "toolSuccessBg" : "toolErrorBg");
	const base = bg ? `${bg}\x1b[22m` : "";
	const word = bg ? `${bg}\x1b[1m` : "";
	const spans = (line.spans ?? []).map(({ start, end }) => ({
		start: start + prefixPlain.length,
		end: end + prefixPlain.length,
	}));
	const banded = withBands(raw, spans, base, word);
	const clipped = truncateToWidth(banded, width, bg ? `${bg}…` : "…");
	if (!bg) return clipped;
	const pad = Math.max(0, width - visibleWidth(clipped));
	return `${clipped}${bg}\x1b[22m${" ".repeat(pad)}\x1b[22m\x1b[49m`;
}

function fitPlain(styled: string, width: number): string {
	return truncateToWidth(styled, width, "…");
}

function styledSplitSide(
	line: RenderLine | undefined,
	width: number,
	digits: number,
	showNumbers: boolean,
	theme: Theme,
	side: "old" | "new",
): string {
	if (!line) return " ".repeat(width);
	if (line.type === "gap") return fitPlain(theme.fg("dim", `${" ".repeat(digits + 2)}…`), width);
	const prefixPlain = splitPrefix(line, digits, showNumbers, side);
	const prefixStyled = stylePrefix(prefixPlain, line, theme);
	const text = line.highlighted ?? theme.fg("toolOutput", line.text);
	const raw = prefixStyled + text;
	const bandNeeded = (side === "old" && line.type === "removed") || (side === "new" && line.type === "added");
	if (!bandNeeded) {
		const clipped = fitPlain(raw, width);
		return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
	}
	const bg = themeBgCode(theme, line.type === "added" ? "toolSuccessBg" : "toolErrorBg");
	const base = bg ? `${bg}\x1b[22m` : "";
	const word = bg ? `${bg}\x1b[1m` : "";
	const spans = (line.spans ?? []).map(({ start, end }) => ({
		start: start + prefixPlain.length,
		end: end + prefixPlain.length,
	}));
	const banded = withBands(raw, spans, base, word);
	const clipped = truncateToWidth(banded, width, bg ? `${bg}…` : "…");
	if (!bg) return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
	const pad = Math.max(0, width - visibleWidth(clipped));
	return `${clipped}${bg}\x1b[22m${" ".repeat(pad)}\x1b[22m\x1b[49m`;
}

function padPathAndStats(doc: DiffDocument, width: number, theme: Theme, labels: WriteDiffLabels): string {
	const statsPlain = diffStatsText(doc, labels);
	let colored: string;
	if (doc.state === "known" && doc.stats) {
		colored = `${theme.fg("dim", labels.modified)} ${theme.fg("success", `+${doc.stats.added}`)} ${theme.fg("error", `-${doc.stats.removed ?? 0}`)}`;
	} else if (doc.state === "confirmed-new" && doc.stats) {
		colored = `${theme.fg("dim", labels.newFile)} ${theme.fg("success", `+${doc.stats.added}`)}`;
	} else if (doc.state === "unknown-before") {
		colored = `${theme.fg("dim", labels.noBefore)} · ${theme.fg("dim", labels.statsUnavailable)}`;
	} else if (doc.state === "error") {
		colored = theme.fg("error", labels.error);
	} else {
		colored = theme.fg("dim", statsPlain);
	}
	if (!doc.filePath) return fitPlain(colored, width);
	const statsWidth = visibleWidth(statsPlain) + (doc.state === "known" || doc.state === "confirmed-new" ? 1 : 0);
	const pathWidth = Math.max(4, width - statsWidth - 2);
	const pathPlain = doc.filePath.length > pathWidth ? middleTruncate(doc.filePath, pathWidth) : doc.filePath;
	const pathStyled = theme.fg("accent", pathPlain);
	const sep = theme.fg("dim", "  ");
	return fitPlain(`${pathStyled}${sep}${colored}`, width);
}

function middleTruncate(text: string, width: number): string {
	if (width <= 0) return "";
	if (visibleWidth(text) <= width) return text;
	const chars = [...text];
	if (width <= 1) return "…";
	let left = "";
	let right = "";
	let lw = 0;
	let rw = 0;
	let li = 0;
	let ri = chars.length - 1;
	while (li <= ri) {
		const lch = chars[li]!;
		const rch = chars[ri]!;
		const lwCh = visibleWidth(lch);
		const rwCh = visibleWidth(rch);
		if (lw + rw + lwCh + rwCh + 1 <= width) {
			if (li === ri) {
				left += lch;
				li++;
			} else {
				left += lch;
				right = rch + right;
				li++;
				ri--;
			}
			lw += lwCh;
			rw += rwCh;
			continue;
		}
		if (lw <= rw && li <= ri && lw + lwCh <= Math.floor((width - 1) / 2)) {
			left += lch;
			li++;
			lw += lwCh;
		} else if (ri >= li && rw + rwCh <= Math.ceil((width - 1) / 2)) {
			right = rch + right;
			ri--;
			rw += rwCh;
		} else {
			break;
		}
	}
	return `${left}…${right}`;
}

/**
 * Prepare an edit/write diff preview. The returned renderer takes the actual
 * available content width (after sidebar/overlay layout) and picks unified or
 * split layout per call; `expanded` lifts the 16-row collapsed limit.
 */
export function renderToolPreview(
	syntax: Syntax,
	kind: "edit" | "write",
	source: string,
	path: string,
	theme: Theme,
	options: ToolPreviewOptions = {},
): ToolPreviewRenderer {
	const labels = resolveDiffLabels(options.labels);
	let doc: DiffDocument | null;
	if (options.state === "error") {
		doc = buildErrorDiffDocument(options.error ?? source, path);
	} else if (kind === "edit") {
		doc = parseEditDisplayDiff(source, path);
	} else {
		const state = options.state === "confirmed-new" ? "confirmed-new" : "unknown-before";
		doc = buildWriteDiffDocument(source, path, state);
	}
	if (!doc) {
		return () => [];
	}
	const lines = doc.lines as RenderLine[];
	const digits = lineNumbersWidth(doc.lines);
	const showNumbers = options.showLineNumbers !== false;
	const wordPaired = new WeakSet<RenderLine>();
	const renderCache = new Map<string, string[]>();

	const ensureVisible = (visible: ReadonlySet<RenderLine>): void => {
		if (doc!.state === "error") return;
		// Word-level diff only for changed pairs that are actually visible.
		for (let i = 0; i < lines.length; i++) {
			if (lines[i]!.type !== "removed") continue;
			const start = i;
			while (lines[i]?.type === "removed") i++;
			const addedStart = i;
			while (lines[i]?.type === "added") i++;
			const pairCount = Math.min(addedStart - start, i - addedStart);
			for (let n = 0; n < pairCount; n++) {
				const oldLine = lines[start + n]!;
				const newLine = lines[addedStart + n]!;
				if (!visible.has(oldLine) && !visible.has(newLine)) continue;
				if (wordPaired.has(oldLine) && wordPaired.has(newLine)) continue;
				changedWords(oldLine, newLine);
				wordPaired.add(oldLine);
				wordPaired.add(newLine);
			}
			i--;
		}
		// Syntax highlighting only for the visible slice (preserving diff order/segments).
		const orderedVisible = lines.filter((line) => visible.has(line));
		if (orderedVisible.length > 0) highlightLines(syntax, orderedVisible, path, theme);
	};

	const pairLineCount = (pair: ReturnType<typeof pairDiffLinesForSplit>[number]): number => {
		if (pair.gap) return 1;
		if (pair.left && pair.right && pair.left === pair.right) return 1;
		return (pair.left ? 1 : 0) + (pair.right ? 1 : 0);
	};

	const finalize = (output: string[], width: number, cacheKey: string): string[] => {
		const fitted = output.map((line) => truncateToWidth(line, width, "…"));
		if (renderCache.size >= 8) {
			const oldest = renderCache.keys().next().value;
			if (oldest !== undefined) renderCache.delete(oldest);
		}
		renderCache.set(cacheKey, fitted);
		return fitted;
	};

	let indentKey = "";
	let expandedKey = "";
	return (width: number, indent: string, expanded = false): string[] => {
		const pad = truncateToWidth(indent, Math.max(0, width), "");
		const available = Math.max(0, width - visibleWidth(pad));
		if (available <= 0) return [];
		indentKey = indent;
		expandedKey = expanded ? "1" : "0";
		const themeRevision = theme.getCacheRevision?.() ?? "";
		const themeKey = `${themeRevision}\u0000${theme.appearance ?? ""}\u0000${theme.getColorMode?.() ?? ""}`;
		const cacheKey = `${width}\u0000${indentKey}\u0000${expandedKey}\u0000${themeKey}`;
		const cached = renderCache.get(cacheKey);
		if (cached) return cached;
		const header = pad + padPathAndStats(doc!, available, theme, labels);
		const output: string[] = [header];

		if (doc!.state === "error") {
			const errorLines = doc!.lines;
			const limit = expanded ? MAX_EXPANDED_LINES : MAX_PREVIEW_LINES;
			const shown = errorLines.slice(0, limit);
			for (const line of shown) {
				output.push(pad + truncateToWidth(theme.fg("error", line.text), available, "…"));
			}
			if (errorLines.length > shown.length) {
				output.push(pad + truncationLine(errorLines.length - shown.length, available, expanded, theme, labels));
			}
			return finalize(output, width, cacheKey);
		}

		if (doc!.lines.length === 0) {
			if (doc!.state === "known") {
				output.push(pad + theme.fg("dim", truncateToWidth(labels.noChanges, available, "…")));
			}
			return finalize(output, width, cacheKey);
		}

		// Split only for known before/after edits; new/unknown-preview writes stay single-column.
		const canSplit = doc!.state === "known";
		const layout = canSplit ? chooseDiffLayout(available, { mode: options.layout }) : "unified";
		const limit = expanded ? MAX_EXPANDED_LINES : MAX_PREVIEW_LINES;

		if (layout === "split") {
			const geometry = getSplitGeometry(available);
			const allPairs = pairDiffLinesForSplit(lines);
			const totalLines = allPairs.reduce((sum, pair) => sum + pairLineCount(pair), 0);
			const shownPairs: typeof allPairs = [];
			let shownLines = 0;
			for (const pair of allPairs) {
				const count = pairLineCount(pair);
				if (shownPairs.length > 0 && shownLines + count > limit) break;
				shownPairs.push(pair);
				shownLines += count;
				if (shownLines >= limit) break;
			}
			const visible = new Set<RenderLine>();
			for (const pair of shownPairs) {
				if (pair.gap) visible.add(pair.gap as RenderLine);
				if (pair.left) visible.add(pair.left as RenderLine);
				if (pair.right) visible.add(pair.right as RenderLine);
			}
			ensureVisible(visible);
			const separator = theme.fg("dim", DIFF_SPLIT_SEPARATOR);
			for (const pair of shownPairs) {
				if (pair.gap) {
					output.push(pad + fitPlain(theme.fg("dim", `${" ".repeat(digits + 2)}…`), available));
					continue;
				}
				const left = styledSplitSide(
					pair.left as RenderLine | undefined,
					geometry.columnWidth,
					digits,
					showNumbers,
					theme,
					"old",
				);
				const right = styledSplitSide(
					pair.right as RenderLine | undefined,
					geometry.columnWidth,
					digits,
					showNumbers,
					theme,
					"new",
				);
				output.push(pad + truncateToWidth(left + separator + right, available, "…"));
			}
			if (totalLines > shownLines) {
				output.push(pad + truncationLine(totalLines - shownLines, available, expanded, theme, labels));
			}
		} else {
			const shown = lines.slice(0, limit);
			const visible = new Set<RenderLine>(shown);
			ensureVisible(visible);
			for (const line of shown) {
				output.push(pad + styledUnifiedLine(line, available, digits, showNumbers, theme));
			}
			if (lines.length > shown.length) {
				output.push(pad + truncationLine(lines.length - shown.length, available, expanded, theme, labels));
			}
		}
		return finalize(output, width, cacheKey);
	};
}

function truncationLine(
	hidden: number,
	width: number,
	expanded: boolean,
	theme: Theme,
	labels: WriteDiffLabels,
): string {
	const base = labels.truncatedLines.replace("{count}", String(hidden));
	if (expanded) return theme.fg("dim", truncateToWidth(base, width, "…"));
	const key = appKeyLabel("app.tools.expand", "ctrl+o");
	const suffix = key ? ` (${key} to expand)` : "";
	return theme.fg("dim", truncateToWidth(`${base}${suffix}`, width, "…"));
}

/** Pure copy text for an edit/write preview; no ANSI/line numbers/header. */
export function extractToolDiffCopyText(
	kind: "edit" | "write",
	source: string,
	path: string,
	options: ToolPreviewOptions = {},
): string {
	const labels = resolveDiffLabels(options.labels);
	let doc: DiffDocument | null;
	if (options.state === "error") doc = buildErrorDiffDocument(options.error ?? source, path);
	else if (kind === "edit") doc = parseEditDisplayDiff(source, path);
	else
		doc = buildWriteDiffDocument(
			source,
			path,
			options.state === "confirmed-new" ? "confirmed-new" : "unknown-before",
		);
	return doc ? extractDiffCopyText(doc, { labels }) : "";
}
