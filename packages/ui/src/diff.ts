/**
 * Shared tool-diff model and layout helpers for PhysGo (edit/write previews).
 *
 * States are honest about the data we actually have:
 * - known: edit tool result includes the real line diff; +N/-M are exact counts
 * - confirmed-new: write tool confirmed the target did not exist; +N only
 * - unknown-before: write tool cannot prove whether the target existed; preview only, stats unavailable
 * - error: error text only, never a fake diff
 */

import { diffLines } from "diff";

/** Net counts only. A bounded-out comparison must not look like a whole-file addition. */
export function countLineChanges(before: string, after: string): { added: number; removed: number } | undefined {
	if (before.includes("\0") || after.includes("\0")) return;
	const lines = (value: string) => {
		let count = Number(!!value && !value.endsWith("\n"));
		for (let i = value.indexOf("\n"); i !== -1; i = value.indexOf("\n", i + 1)) count++;
		return count;
	};
	if (!before || !after) return { added: lines(after), removed: lines(before) };
	// Bound tokenization as well as edit distance for large generated text.
	if (before.length + after.length > 100_000 && lines(before) + lines(after) > 50_000) return;
	const changes = diffLines(before, after, { timeout: 40, maxEditLength: 2048 });
	if (!changes) return;
	let added = 0;
	let removed = 0;
	for (const part of changes) {
		if (part.added) added += part.count;
		if (part.removed) removed += part.count;
	}
	return { added, removed };
}

export type DiffState = "known" | "confirmed-new" | "unknown-before" | "error";
export type DiffStatsAvailability = "available" | "unavailable";
export type DiffLineType = "context" | "added" | "removed" | "preview" | "gap";

export interface DiffStats {
	added: number;
	removed?: number;
}

export interface DiffLine {
	type: DiffLineType;
	oldLineNumber?: number;
	newLineNumber?: number;
	text: string;
}

export interface DiffDocument {
	state: DiffState;
	filePath?: string;
	hasBeforeSnapshot: boolean;
	statsStatus: DiffStatsAvailability;
	stats?: DiffStats;
	lines: DiffLine[];
	error?: string;
	totalLines: number;
}

export interface WriteDiffLabels {
	modified: string;
	newFile: string;
	noBefore: string;
	statsUnavailable: string;
	noChanges: string;
	preview: string;
	error: string;
	truncatedLines: string;
}

export const DEFAULT_DIFF_LABELS: WriteDiffLabels = {
	modified: "modified",
	newFile: "new file",
	noBefore: "no previous snapshot",
	statsUnavailable: "stats unavailable",
	noChanges: "no changes",
	preview: "preview",
	error: "error",
	truncatedLines: "… +{count} lines",
};

export function resolveDiffLabels(labels?: Partial<WriteDiffLabels>): WriteDiffLabels {
	return { ...DEFAULT_DIFF_LABELS, ...(labels ?? {}) };
}

export type DiffLayout = "unified" | "split";
export type DiffLayoutMode = "auto" | "unified" | "split";

export interface DiffLayoutOptions {
	minSideWidth?: number;
	splitTargetWidth?: number;
	mode?: DiffLayoutMode;
}

export const DEFAULT_DIFF_MIN_SIDE_WIDTH = 38;
export const DEFAULT_DIFF_SPLIT_TARGET_WIDTH = 110;
export const DIFF_SPLIT_SEPARATOR = " │ ";
export const DIFF_SPLIT_SEPARATOR_WIDTH = 3;

export interface DiffSplitGeometry {
	columnWidth: number;
	separatorWidth: number;
	totalWidth: number;
}

function normalizeWidth(value: number): number {
	return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.max(1, Math.floor(value)) : fallback;
}

export function getSplitGeometry(contentWidth: number): DiffSplitGeometry {
	const width = normalizeWidth(contentWidth);
	const columnWidth = Math.max(0, Math.floor((width - DIFF_SPLIT_SEPARATOR_WIDTH) / 2));
	return {
		columnWidth,
		separatorWidth: DIFF_SPLIT_SEPARATOR_WIDTH,
		totalWidth: columnWidth * 2 + DIFF_SPLIT_SEPARATOR_WIDTH,
	};
}

/** Pick split vs unified from the actual preview content width (not the terminal columns). */
export function chooseDiffLayout(contentWidth: number, options: DiffLayoutOptions = {}): DiffLayout {
	if (options.mode === "unified") return "unified";
	const width = normalizeWidth(contentWidth);
	if (options.mode === "split") {
		// Explicit split overrides auto thresholds, but still needs two non-empty columns.
		return getSplitGeometry(width).columnWidth > 0 ? "split" : "unified";
	}
	const minSideWidth = normalizePositiveInt(options.minSideWidth, DEFAULT_DIFF_MIN_SIDE_WIDTH);
	const splitTargetWidth = normalizePositiveInt(options.splitTargetWidth, DEFAULT_DIFF_SPLIT_TARGET_WIDTH);
	if (width < splitTargetWidth) return "unified";
	if (getSplitGeometry(width).columnWidth < minSideWidth) return "unified";
	return "split";
}

function cleanLineText(text: string): string {
	return String(text ?? "")
		.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[@-_])/g, "")
		.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\uFFF9-\uFFFB]/g, "")
		.replace(/\r\n?/g, "\n")
		.replace(/\t/g, "   ");
}

/** Strip ANSI/control characters from a path before it is styled as a preview header. */
export function cleanPath(path: string | undefined): string | undefined {
	if (typeof path !== "string") return path;
	if (!path) return "";
	return path
		.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[@-_])/g, "")
		.replace(/[\x00-\x1F\x7F-\x9F\uFFF9-\uFFFB]/g, " ")
		.replace(/[ \t]+/g, " ")
		.trim();
}

/** Split source text into display lines. `""` is 0 lines; `"\n"` is one empty line. */
export function sourceLines(text: string): string[] {
	const cleaned = cleanLineText(text);
	if (!cleaned) return [];
	return cleaned.replace(/\n$/, "").split("\n");
}

/**
 * Parse the edit tool's display diff (`-12 old`, `+12 new`, ` 12 context`, `...`).
 * Returns null for malformed input so callers never guess a preview.
 */
export function parseEditDisplayDiff(diff: string, filePath?: string): DiffDocument | null {
	const rawLines = cleanLineText(diff).split("\n");
	const lines: DiffLine[] = [];
	let added = 0;
	let removed = 0;
	// Display context lines carry the old-file line number; new = old + (added - removed so far).
	let lineDelta = 0;

	for (const raw of rawLines) {
		if (!raw.length) continue;
		if (/^\s+\.\.\.\s*$/.test(raw)) {
			lines.push({ type: "gap", text: "…" });
			continue;
		}
		const match = /^([ +-]) *(\d+) (.*)$/.exec(raw);
		if (!match) return null;
		const marker = match[1]!;
		const lineNumber = Number.parseInt(match[2]!, 10);
		if (!Number.isFinite(lineNumber)) return null;
		const text = match[3] ?? "";
		if (marker === "+") {
			added++;
			lines.push({ type: "added", newLineNumber: lineNumber, text });
			lineDelta++;
		} else if (marker === "-") {
			removed++;
			lines.push({ type: "removed", oldLineNumber: lineNumber, text });
			lineDelta--;
		} else {
			lines.push({ type: "context", oldLineNumber: lineNumber, newLineNumber: lineNumber + lineDelta, text });
		}
	}

	if (added === 0 && removed === 0) return null;
	const totalLines = lines.filter((line) => line.type !== "gap").length;
	return {
		state: "known",
		filePath: cleanPath(filePath),
		hasBeforeSnapshot: true,
		statsStatus: "available",
		stats: { added, removed },
		lines,
		totalLines,
	};
}

export function buildWriteDiffDocument(
	content: string,
	filePath?: string,
	state: "confirmed-new" | "unknown-before" = "unknown-before",
): DiffDocument {
	const source = sourceLines(content);
	const confirmedNew = state === "confirmed-new";
	const lines: DiffLine[] = source.map((text, index) => ({
		type: confirmedNew ? "added" : "preview",
		newLineNumber: index + 1,
		text,
	}));
	return {
		state,
		filePath: cleanPath(filePath),
		hasBeforeSnapshot: false,
		statsStatus: confirmedNew ? "available" : "unavailable",
		stats: confirmedNew ? { added: lines.length } : undefined,
		lines,
		totalLines: lines.length,
	};
}

export function buildErrorDiffDocument(error: unknown, filePath?: string): DiffDocument {
	const message =
		error instanceof Error
			? error.message
			: typeof error === "string"
				? error
				: error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string"
					? (error as { message: string }).message
					: String(error ?? "");
	const lines = sourceLines(message).map((text) => ({ type: "context" as const, text }));
	return {
		state: "error",
		filePath: cleanPath(filePath),
		hasBeforeSnapshot: false,
		statsStatus: "unavailable",
		lines,
		error: message,
		totalLines: lines.length,
	};
}

export function diffStatsText(doc: DiffDocument, labels?: Partial<WriteDiffLabels>): string {
	const resolved = resolveDiffLabels(labels);
	if (doc.state === "known" && doc.stats) {
		return `${resolved.modified} · +${doc.stats.added} -${doc.stats.removed ?? 0}`;
	}
	if (doc.state === "confirmed-new" && doc.stats) {
		return `${resolved.newFile} · +${doc.stats.added}`;
	}
	if (doc.state === "unknown-before") {
		return `${resolved.noBefore} · ${resolved.statsUnavailable}`;
	}
	if (doc.state === "error") return resolved.error;
	return "";
}

export interface DiffCopyOptions {
	includeSigns?: boolean;
	labels?: Partial<WriteDiffLabels>;
	maxLines?: number;
}

/** Pure copy text: no ANSI, no line numbers, no UI header. Preview/error never invent +/-. */
export function extractDiffCopyText(doc: DiffDocument, options: DiffCopyOptions = {}): string {
	const includeSigns = options.includeSigns !== false;
	const labels = resolveDiffLabels(options.labels);
	const rows: string[] = [];
	if (doc.state === "error") {
		const message = doc.error || labels.error;
		rows.push(...(sourceLines(message).length ? sourceLines(message) : [message]));
	} else {
		for (const line of doc.lines) {
			if (line.type === "added") rows.push(includeSigns ? `+${line.text}` : line.text);
			else if (line.type === "removed") rows.push(includeSigns ? `-${line.text}` : line.text);
			else if (line.type === "preview") rows.push(line.text);
			else if (line.type === "context") rows.push(line.text);
			else if (line.type === "gap") rows.push("...");
		}
	}
	if (options.maxLines !== undefined && Number.isFinite(options.maxLines)) {
		const budget = Math.max(0, Math.floor(options.maxLines));
		if (rows.length > budget) {
			const keep = budget > 0 ? budget - 1 : 0;
			const hidden = rows.length - keep;
			const marker = labels.truncatedLines.replace("{count}", String(hidden));
			return [...rows.slice(0, keep), marker].join("\n");
		}
	}
	return rows.join("\n");
}

/**
 * Pair removed and added runs for split view. Each item is either a paired row or
 * a full-width gap. Context/preview lines appear on both sides in split layout.
 */
export interface SplitPair {
	left?: DiffLine;
	right?: DiffLine;
	gap?: DiffLine;
}

export function pairDiffLinesForSplit(lines: readonly DiffLine[]): SplitPair[] {
	const pairs: SplitPair[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (line.type === "removed") {
			let removedEnd = i;
			while (removedEnd < lines.length && lines[removedEnd]!.type === "removed") removedEnd++;
			let addedEnd = removedEnd;
			while (addedEnd < lines.length && lines[addedEnd]!.type === "added") addedEnd++;
			const removed = lines.slice(i, removedEnd);
			const added = lines.slice(removedEnd, addedEnd);
			const rowCount = Math.max(removed.length, added.length);
			for (let row = 0; row < rowCount; row++) {
				pairs.push({ left: removed[row], right: added[row] });
			}
			i = addedEnd - 1;
			continue;
		}
		if (line.type === "gap") {
			pairs.push({ gap: line });
		} else if (line.type === "added" || line.type === "preview") {
			pairs.push({ right: line });
		} else {
			pairs.push({ left: line, right: line });
		}
	}
	return pairs;
}
