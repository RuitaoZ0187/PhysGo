/**
 * Shared pure Diff model and renderer for physgo-ui (M-05 / WP3).
 *
 * One implementation is reused by the main transcript, subagent detail,
 * discuss panel and context preview. It is a pure module: no Pi imports, no
 * filesystem, no environment access, no runtime dependencies.
 *
 * Data honesty (M-05):
 * - `known`            before + after snapshots exist -> real line/word diff + `+N -M`
 * - `confirmed-new`    confirmed new file (no old file) -> added lines only + `+N`
 * - `unknown-before`   writing an existing file without a snapshot -> preview only,
 *                      stats unavailable (never presented as pure additions)
 * - `error`            failed edit/write -> error text, never a fake successful diff
 *
 * Layout uses the actual DiffView content width (not the terminal column count)
 * so sidebars / nested overlays are accounted for.
 */

import { ANSI_RESET, createStyler, type Styler, type TextStyleSpec } from "./style.ts";
import {
	charDisplayWidth,
	escapeDisplay,
	middleTruncate,
	stripAnsi,
	truncateToWidth,
	visibleWidth,
	wrapText,
} from "./text.ts";
import type { ThemeTokenName, ThemeTokens } from "./tokens.ts";

// ---------------------------------------------------------------------------
// Public model
// ---------------------------------------------------------------------------

export type DiffState = "known" | "confirmed-new" | "unknown-before" | "error";

/** Whether real, complete diff statistics are available for the document. */
export type DiffStatsAvailability = "available" | "unavailable";

export interface DiffStats {
	readonly added: number;
	/** Omitted for `confirmed-new` (there is no previous content to remove). */
	readonly removed?: number;
}

export type DiffSegmentKind = "context" | "added" | "removed" | "wordChanged";

export interface DiffSegment {
	readonly kind: DiffSegmentKind;
	readonly text: string;
}

export type DiffLineType = "context" | "added" | "removed" | "preview";

export interface DiffLine {
	readonly type: DiffLineType;
	readonly oldLineNumber?: number;
	readonly newLineNumber?: number;
	/** Plain line content (no ANSI, no UI gutter/prefix). */
	readonly text: string;
	/** Styled runs for this line; concatenating all segment texts equals `text`. */
	readonly segments: readonly DiffSegment[];
}

export interface DiffHunk {
	readonly oldStart: number;
	readonly oldLines: number;
	readonly newStart: number;
	readonly newLines: number;
	readonly header: string;
	readonly lines: readonly DiffLine[];
}

export interface DiffSection {
	readonly index: number;
	readonly kind: "diff" | "preview";
	readonly filePath?: string;
	readonly label?: string;
	readonly hunks: readonly DiffHunk[];
	/** Flattened rendered diff/preview lines (same order as hunks/sections). */
	readonly lines: readonly DiffLine[];
	readonly stats?: DiffStats;
	/** False when an internal computation cap fell back to a non-minimal script. */
	readonly exact: boolean;
}

export interface DiffDocument {
	readonly state: DiffState;
	readonly filePath?: string;
	/** True only when a real before snapshot was supplied (`known`). */
	readonly hasBeforeSnapshot: boolean;
	readonly statsStatus: DiffStatsAvailability;
	/** Present only when stats are real. `confirmed-new` carries `added` only. */
	readonly stats?: DiffStats;
	readonly sections: readonly DiffSection[];
	readonly error?: string;
	readonly totalLines: number;
	/** True if any computation cap/fallback was used. */
	readonly limitsHit: boolean;
	/** True if the line diff fell back to a non-minimal (but honest) edit script. */
	readonly approximate: boolean;
	/** True if input lines were capped and therefore stats cover only the cap. */
	readonly statsPartial: boolean;
	/** True if input lines were capped before building the document. */
	readonly inputTruncated: boolean;
}

export interface DiffEditInput {
	readonly before: string;
	readonly after: string;
	readonly filePath?: string;
	readonly label?: string;
}

export interface DiffKnownSingleInput {
	readonly state: "known";
	readonly filePath?: string;
	readonly before: string;
	readonly after: string;
	readonly edits?: undefined;
}

export interface DiffKnownEditsInput {
	readonly state: "known";
	readonly filePath?: string;
	readonly before?: undefined;
	readonly after?: undefined;
	readonly edits: readonly DiffEditInput[];
}

export interface DiffConfirmedNewInput {
	readonly state: "confirmed-new";
	readonly filePath?: string;
	readonly after: string;
}

export interface DiffUnknownBeforeInput {
	readonly state: "unknown-before";
	readonly filePath?: string;
	readonly after: string;
}

export interface DiffErrorInput {
	readonly state: "error";
	readonly filePath?: string;
	readonly error: string | Error | { readonly message?: string };
}

export type DiffInput =
	| DiffKnownSingleInput
	| DiffKnownEditsInput
	| DiffConfirmedNewInput
	| DiffUnknownBeforeInput
	| DiffErrorInput;

export interface DiffBuildOptions {
	/** Context lines around changed blocks (default 3). */
	readonly contextLines?: number;
	/** Per-side input line cap; exceeding it marks stats partial (default 2000). */
	readonly maxInputLines?: number;
	/** Per-line token cap for word-level diff (default 800). */
	readonly maxWordTokens?: number;
	/** Myers edit-distance cap before an honest non-minimal fallback (default 1000). */
	readonly maxEditDistance?: number;
}

export const DEFAULT_DIFF_CONTEXT_LINES = 3;
export const DEFAULT_DIFF_MAX_INPUT_LINES = 2000;
export const DEFAULT_DIFF_MAX_WORD_TOKENS = 800;
export const DEFAULT_DIFF_MAX_EDIT_DISTANCE = 1000;
const MAX_WORD_DIFF_PAIRS = 500;

export const DIFF_STATS_UNAVAILABLE = "unavailable" as const;

// ---------------------------------------------------------------------------
// Labels (English defaults; callers inject localized strings)
// ---------------------------------------------------------------------------

export interface DiffLabels {
	readonly newFile: string;
	readonly modified: string;
	readonly noBefore: string;
	readonly statsUnavailable: string;
	readonly truncatedLines: string;
	readonly noChanges: string;
	readonly error: string;
	readonly editSegment: string;
	readonly preview: string;
	readonly approximate: string;
	readonly partialStats: string;
	readonly inputTruncated: string;
}

export const DEFAULT_DIFF_LABELS: DiffLabels = {
	newFile: "new file",
	modified: "modified",
	noBefore: "no previous snapshot",
	statsUnavailable: "stats unavailable",
	truncatedLines: "… +{count} lines",
	noChanges: "no changes",
	error: "Error",
	editSegment: "edit {index}/{total}",
	preview: "preview",
	approximate: "approximate diff",
	partialStats: "stats partial (input truncated)",
	inputTruncated: "input truncated",
};

export function resolveDiffLabels(labels?: Partial<DiffLabels>): DiffLabels {
	return { ...DEFAULT_DIFF_LABELS, ...(labels ?? {}) };
}

function formatLabel(template: string, params: Readonly<Record<string, string | number>>): string {
	return template.replace(/\{([A-Za-z0-9_]+)\}/g, (raw, name: string) =>
		name in params ? String(params[name]) : raw,
	);
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

export type DiffLayout = "unified" | "split";
export type DiffLayoutMode = "auto" | "unified" | "split";

export interface DiffLayoutOptions {
	readonly minSideWidth?: number;
	readonly splitTargetWidth?: number;
	readonly mode?: DiffLayoutMode;
}

export const DEFAULT_DIFF_MIN_SIDE_WIDTH = 38;
export const DEFAULT_DIFF_SPLIT_TARGET_WIDTH = 110;
export const DIFF_SPLIT_SEPARATOR = " │ ";
export const DIFF_SPLIT_SEPARATOR_WIDTH = 3;

export interface DiffSplitGeometry {
	/** Width of each equal side column, including its own gutter. */
	readonly columnWidth: number;
	readonly separatorWidth: number;
	readonly totalWidth: number;
}

function normalizeWidth(value: number): number {
	return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function normalizePositiveInt(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.max(1, Math.floor(value)) : fallback;
}

function normalizeNonNegInt(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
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

/**
 * Decide unified vs split from the DiffView content width (not the terminal
 * column count). Split requires both the target width and a readable side
 * column width (each column includes its gutter).
 */
export function chooseDiffLayout(contentWidth: number, options: DiffLayoutOptions = {}): DiffLayout {
	if (options.mode === "unified") return "unified";
	const width = normalizeWidth(contentWidth);
	const minSideWidth = normalizePositiveInt(options.minSideWidth, DEFAULT_DIFF_MIN_SIDE_WIDTH);
	const splitTargetWidth = normalizePositiveInt(options.splitTargetWidth, DEFAULT_DIFF_SPLIT_TARGET_WIDTH);
	if (width < splitTargetWidth) return "unified";
	const { columnWidth } = getSplitGeometry(width);
	if (columnWidth < minSideWidth) return "unified";
	return "split";
}

// ---------------------------------------------------------------------------
// Myers diff (lines + word tokens)
// ---------------------------------------------------------------------------

type DiffOp =
	| { readonly type: "equal"; readonly aIndex: number; readonly bIndex: number }
	| { readonly type: "delete"; readonly aIndex: number }
	| { readonly type: "insert"; readonly bIndex: number };

function myersCore<T>(
	a: readonly T[],
	b: readonly T[],
	equals: (x: T, y: T) => boolean,
	maxEditDistance: number,
): DiffOp[] | null {
	const n = a.length;
	const m = b.length;
	if (n === 0) {
		const ops: DiffOp[] = [];
		for (let j = 0; j < m; j++) ops.push({ type: "insert", bIndex: j });
		return ops;
	}
	if (m === 0) {
		const ops: DiffOp[] = [];
		for (let i = 0; i < n; i++) ops.push({ type: "delete", aIndex: i });
		return ops;
	}

	const max = n + m;
	const limit = Math.min(max, Math.max(0, Math.floor(maxEditDistance)));
	const offset = max;
	const v = new Int32Array(2 * max + 1);
	const trace: Int32Array[] = [];

	for (let d = 0; d <= limit; d++) {
		trace.push(v.slice());
		for (let k = -d; k <= d; k += 2) {
			let x: number;
			if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
				x = v[offset + k + 1]!;
			} else {
				x = v[offset + k - 1]! + 1;
			}
			let y = x - k;
			while (x < n && y < m && equals(a[x]!, b[y]!)) {
				x++;
				y++;
			}
			v[offset + k] = x;
			if (x >= n && y >= m) {
				return backtrackMyers(trace, d, offset, n, m);
			}
		}
	}
	return null;
}

function backtrackMyers(trace: readonly Int32Array[], finalD: number, offset: number, n: number, m: number): DiffOp[] {
	const ops: DiffOp[] = [];
	let x = n;
	let y = m;
	for (let d = finalD; d > 0; d--) {
		const v = trace[d]!;
		const k = x - y;
		let prevK: number;
		if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
			prevK = k + 1;
		} else {
			prevK = k - 1;
		}
		const prevX = v[offset + prevK]!;
		const prevY = prevX - prevK;
		while (x > prevX && y > prevY) {
			ops.push({ type: "equal", aIndex: x - 1, bIndex: y - 1 });
			x--;
			y--;
		}
		if (x === prevX) {
			ops.push({ type: "insert", bIndex: y - 1 });
			y--;
		} else {
			ops.push({ type: "delete", aIndex: x - 1 });
			x--;
		}
	}
	while (x > 0 && y > 0) {
		ops.push({ type: "equal", aIndex: x - 1, bIndex: y - 1 });
		x--;
		y--;
	}
	while (x > 0) {
		x--;
		ops.push({ type: "delete", aIndex: x });
	}
	while (y > 0) {
		y--;
		ops.push({ type: "insert", bIndex: y });
	}
	ops.reverse();
	return ops;
}

interface DiffArraysResult {
	readonly ops: DiffOp[];
	readonly exact: boolean;
}

function diffArrays<T>(
	a: readonly T[],
	b: readonly T[],
	equals: (x: T, y: T) => boolean,
	maxEditDistance: number,
): DiffArraysResult {
	let prefix = 0;
	while (prefix < a.length && prefix < b.length && equals(a[prefix]!, b[prefix]!)) {
		prefix++;
	}
	let suffix = 0;
	while (
		suffix < a.length - prefix &&
		suffix < b.length - prefix &&
		equals(a[a.length - 1 - suffix]!, b[b.length - 1 - suffix]!)
	) {
		suffix++;
	}

	const aMid = a.slice(prefix, a.length - suffix);
	const bMid = b.slice(prefix, b.length - suffix);
	const ops: DiffOp[] = [];
	for (let i = 0; i < prefix; i++) {
		ops.push({ type: "equal", aIndex: i, bIndex: i });
	}

	const mid = myersCore(aMid, bMid, equals, maxEditDistance);
	let exact = true;
	if (mid) {
		for (const op of mid) {
			if (op.type === "equal") {
				ops.push({
					type: "equal",
					aIndex: prefix + op.aIndex,
					bIndex: prefix + op.bIndex,
				});
			} else if (op.type === "delete") {
				ops.push({ type: "delete", aIndex: prefix + op.aIndex });
			} else {
				ops.push({ type: "insert", bIndex: prefix + op.bIndex });
			}
		}
	} else {
		// Honest fallback: keep the trimmed common prefix/suffix and treat the
		// middle as removed then added. Not minimal, but still a valid edit script.
		exact = false;
		for (let i = 0; i < aMid.length; i++) {
			ops.push({ type: "delete", aIndex: prefix + i });
		}
		for (let j = 0; j < bMid.length; j++) {
			ops.push({ type: "insert", bIndex: prefix + j });
		}
	}

	for (let s = 0; s < suffix; s++) {
		ops.push({
			type: "equal",
			aIndex: a.length - suffix + s,
			bIndex: b.length - suffix + s,
		});
	}
	return { ops, exact };
}

// ---------------------------------------------------------------------------
// Word-level diff
// ---------------------------------------------------------------------------

function tokenizeWords(text: string): string[] {
	const tokens: string[] = [];
	let i = 0;
	while (i < text.length) {
		const ch = text[i]!;
		if (/\s/.test(ch)) {
			let j = i + 1;
			while (j < text.length && /\s/.test(text[j]!)) j++;
			tokens.push(text.slice(i, j));
			i = j;
			continue;
		}
		if (/[A-Za-z0-9_$]/.test(ch)) {
			let j = i + 1;
			while (j < text.length && /[A-Za-z0-9_$]/.test(text[j]!)) j++;
			tokens.push(text.slice(i, j));
			i = j;
			continue;
		}
		const cp = text.codePointAt(i)!;
		const chFull = String.fromCodePoint(cp);
		tokens.push(chFull);
		i += chFull.length;
	}
	return tokens;
}

function pushSegment(segments: DiffSegment[], kind: DiffSegmentKind, text: string): void {
	if (!text) return;
	const last = segments[segments.length - 1];
	if (last && last.kind === kind) {
		segments[segments.length - 1] = { kind, text: last.text + text };
	} else {
		segments.push({ kind, text });
	}
}

function mergeSegments(segments: readonly DiffSegment[]): DiffSegment[] {
	const out: DiffSegment[] = [];
	for (const seg of segments) pushSegment(out, seg.kind, seg.text);
	if (out.length === 0 && segments.length > 0) {
		return [{ kind: segments[0]!.kind, text: "" }];
	}
	return out;
}

interface WordDiffResult {
	readonly removed: DiffSegment[];
	readonly added: DiffSegment[];
	readonly exact: boolean;
}

function wordDiffSegments(
	oldText: string,
	newText: string,
	maxWordTokens: number,
	maxEditDistance: number,
): WordDiffResult | null {
	if (oldText.length === 0 || newText.length === 0) return null;
	const oldTokens = tokenizeWords(oldText);
	const newTokens = tokenizeWords(newText);
	if (oldTokens.length > maxWordTokens || newTokens.length > maxWordTokens) {
		return null;
	}
	const { ops, exact } = diffArrays(oldTokens, newTokens, (x, y) => x === y, maxEditDistance);
	const removed: DiffSegment[] = [];
	const added: DiffSegment[] = [];
	let i = 0;
	while (i < ops.length) {
		const op = ops[i]!;
		if (op.type === "equal") {
			pushSegment(removed, "context", oldTokens[op.aIndex]!);
			pushSegment(added, "context", newTokens[op.bIndex]!);
			i++;
			continue;
		}
		const deletedIndices: number[] = [];
		const insertedIndices: number[] = [];
		while (i < ops.length && ops[i]!.type !== "equal") {
			const inner = ops[i]!;
			if (inner.type === "delete") deletedIndices.push(inner.aIndex);
			else if (inner.type === "insert") insertedIndices.push(inner.bIndex);
			i++;
		}
		deletedIndices.sort((x, y) => x - y);
		insertedIndices.sort((x, y) => x - y);
		const oldChunk = deletedIndices.map((idx) => oldTokens[idx]!).join("");
		const newChunk = insertedIndices.map((idx) => newTokens[idx]!).join("");
		if (oldChunk) pushSegment(removed, "wordChanged", oldChunk);
		if (newChunk) pushSegment(added, "wordChanged", newChunk);
	}
	return {
		removed: mergeSegments(removed),
		added: mergeSegments(added),
		exact,
	};
}

// ---------------------------------------------------------------------------
// Line diff -> hunks
// ---------------------------------------------------------------------------

function normalizeNewlines(text: string): string {
	return String(text).replace(/\r\n?/g, "\n");
}

/** Split content into physical lines; a trailing newline does not create an extra line. */
function splitContentLines(text: string): string[] {
	const normalized = normalizeNewlines(text);
	if (normalized === "") return [];
	const parts = normalized.split("\n");
	if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
	return parts;
}

interface RawLineEntry {
	readonly type: "context" | "removed" | "added";
	readonly text: string;
	readonly oldLineNumber?: number;
	readonly newLineNumber?: number;
}

interface LineDiffResult {
	readonly lines: DiffLine[];
	readonly hunks: DiffHunk[];
	readonly added: number;
	readonly removed: number;
	readonly exact: boolean;
	readonly limitsHit: boolean;
}

function computeLineDiff(
	beforeLines: readonly string[],
	afterLines: readonly string[],
	contextLines: number,
	maxWordTokens: number,
	maxEditDistance: number,
): LineDiffResult {
	const { ops, exact: lineExact } = diffArrays(beforeLines, afterLines, (x, y) => x === y, maxEditDistance);

	const raw: RawLineEntry[] = [];
	let oldNo = 1;
	let newNo = 1;
	for (const op of ops) {
		if (op.type === "equal") {
			const text = beforeLines[op.aIndex]!;
			raw.push({ type: "context", text, oldLineNumber: oldNo, newLineNumber: newNo });
			oldNo++;
			newNo++;
		} else if (op.type === "delete") {
			const text = beforeLines[op.aIndex]!;
			raw.push({ type: "removed", text, oldLineNumber: oldNo });
			oldNo++;
		} else {
			const text = afterLines[op.bIndex]!;
			raw.push({ type: "added", text, newLineNumber: newNo });
			newNo++;
		}
	}

	const lines: DiffLine[] = [];
	let limitsHit = !lineExact;
	let i = 0;
	while (i < raw.length) {
		const entry = raw[i]!;
		if (entry.type === "context") {
			lines.push({
				type: "context",
				oldLineNumber: entry.oldLineNumber,
				newLineNumber: entry.newLineNumber,
				text: entry.text,
				segments: mergeSegments([{ kind: "context", text: entry.text }]),
			});
			i++;
			continue;
		}

		const removed: RawLineEntry[] = [];
		const added: RawLineEntry[] = [];
		while (i < raw.length && raw[i]!.type !== "context") {
			const change = raw[i]!;
			if (change.type === "removed") removed.push(change);
			else if (change.type === "added") added.push(change);
			i++;
		}

		const pairCount = Math.min(removed.length, added.length);
		const allowWordDiff = pairCount > 0 && pairCount <= MAX_WORD_DIFF_PAIRS;
		if (pairCount > MAX_WORD_DIFF_PAIRS) limitsHit = true;
		const removedSegments: DiffSegment[][] = [];
		const addedSegments: DiffSegment[][] = [];
		for (let p = 0; p < pairCount; p++) {
			const oldEntry = removed[p]!;
			const newEntry = added[p]!;
			if (!allowWordDiff) {
				removedSegments.push(mergeSegments([{ kind: "removed", text: oldEntry.text }]));
				addedSegments.push(mergeSegments([{ kind: "added", text: newEntry.text }]));
				continue;
			}
			const wordDiff = wordDiffSegments(oldEntry.text, newEntry.text, maxWordTokens, maxEditDistance);
			if (!wordDiff) {
				limitsHit = true;
				removedSegments.push(mergeSegments([{ kind: "removed", text: oldEntry.text }]));
				addedSegments.push(mergeSegments([{ kind: "added", text: newEntry.text }]));
			} else {
				if (!wordDiff.exact) limitsHit = true;
				removedSegments.push(wordDiff.removed);
				addedSegments.push(wordDiff.added);
			}
		}

		for (let p = 0; p < removed.length; p++) {
			const oldEntry = removed[p]!;
			lines.push({
				type: "removed",
				oldLineNumber: oldEntry.oldLineNumber,
				text: oldEntry.text,
				segments: p < pairCount ? removedSegments[p]! : mergeSegments([{ kind: "removed", text: oldEntry.text }]),
			});
		}
		for (let p = 0; p < added.length; p++) {
			const newEntry = added[p]!;
			lines.push({
				type: "added",
				newLineNumber: newEntry.newLineNumber,
				text: newEntry.text,
				segments: p < pairCount ? addedSegments[p]! : mergeSegments([{ kind: "added", text: newEntry.text }]),
			});
		}
	}

	let addedCount = 0;
	let removedCount = 0;
	for (const line of lines) {
		if (line.type === "added") addedCount++;
		else if (line.type === "removed") removedCount++;
	}

	const hunks = buildHunks(lines, contextLines);
	return {
		lines,
		hunks,
		added: addedCount,
		removed: removedCount,
		exact: lineExact,
		limitsHit,
	};
}

function buildHunks(lines: readonly DiffLine[], contextLines: number): DiffHunk[] {
	const changedIndices: number[] = [];
	for (let i = 0; i < lines.length; i++) {
		if (lines[i]!.type !== "context") changedIndices.push(i);
	}
	if (changedIndices.length === 0) return [];

	const ranges: Array<{ start: number; end: number }> = [];
	for (const index of changedIndices) {
		const start = Math.max(0, index - contextLines);
		const end = Math.min(lines.length - 1, index + contextLines);
		const last = ranges[ranges.length - 1];
		if (last && start <= last.end + 1) {
			last.end = Math.max(last.end, end);
		} else {
			ranges.push({ start, end });
		}
	}

	return ranges.map((range) => {
		const slice = lines.slice(range.start, range.end + 1);
		let oldLines = 0;
		let newLines = 0;
		let oldFirst: number | undefined;
		let newFirst: number | undefined;
		for (const line of slice) {
			if (line.oldLineNumber !== undefined) {
				oldLines++;
				if (oldFirst === undefined) oldFirst = line.oldLineNumber;
			}
			if (line.newLineNumber !== undefined) {
				newLines++;
				if (newFirst === undefined) newFirst = line.newLineNumber;
			}
		}
		const oldStart = oldLines > 0 ? oldFirst! : newFirst !== undefined && newFirst > 0 ? newFirst - 1 : 0;
		const newStart = newLines > 0 ? newFirst! : oldFirst !== undefined && oldFirst > 0 ? oldFirst - 1 : 0;
		return {
			oldStart,
			oldLines,
			newStart,
			newLines,
			header: `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`,
			lines: slice,
		};
	});
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

function requireString(value: unknown, field: string): string {
	if (typeof value !== "string") {
		throw new TypeError(`buildDiffDocument: ${field} must be a string`);
	}
	return value;
}

function extractErrorMessage(error: unknown): string {
	if (typeof error === "string") return error.length > 0 ? error : "Error";
	if (error && typeof error === "object") {
		const message = (error as { readonly message?: unknown }).message;
		if (typeof message === "string" && message.length > 0) return message;
	}
	if (error === undefined || error === null) return "Error";
	const text = String(error);
	return text.length > 0 ? text : "Error";
}

function baseSegmentKind(type: DiffLineType): DiffSegmentKind {
	if (type === "added") return "added";
	if (type === "removed") return "removed";
	return "context";
}

export function buildDiffDocument(input: DiffInput, options: DiffBuildOptions = {}): DiffDocument {
	if (!input || typeof input !== "object") {
		throw new TypeError("buildDiffDocument: input must be an object");
	}
	const contextLines = normalizeNonNegInt(options.contextLines, DEFAULT_DIFF_CONTEXT_LINES);
	const maxInputLines = normalizePositiveInt(options.maxInputLines, DEFAULT_DIFF_MAX_INPUT_LINES);
	const maxWordTokens = normalizePositiveInt(options.maxWordTokens, DEFAULT_DIFF_MAX_WORD_TOKENS);
	const maxEditDistance = normalizePositiveInt(options.maxEditDistance, DEFAULT_DIFF_MAX_EDIT_DISTANCE);

	switch (input.state) {
		case "known":
			return buildKnownDocument(input, contextLines, maxInputLines, maxWordTokens, maxEditDistance);
		case "confirmed-new":
		case "unknown-before":
			return buildOneSidedDocument(input.state, input.filePath, requireString(input.after, "after"), maxInputLines);
		case "error":
			return buildErrorDocument(input);
		default: {
			const state = (input as { readonly state?: unknown }).state;
			throw new TypeError(`buildDiffDocument: unknown state ${String(state)}`);
		}
	}
}

function buildKnownDocument(
	input: DiffKnownSingleInput | DiffKnownEditsInput,
	contextLines: number,
	maxInputLines: number,
	maxWordTokens: number,
	maxEditDistance: number,
): DiffDocument {
	let edits: readonly DiffEditInput[];
	if (input.edits !== undefined) {
		if (!Array.isArray(input.edits)) {
			throw new TypeError("buildDiffDocument: edits must be an array");
		}
		edits = input.edits;
	} else {
		edits = [
			{
				before: requireString(input.before, "before"),
				after: requireString(input.after, "after"),
			},
		];
	}

	const sections: DiffSection[] = [];
	let totalAdded = 0;
	let totalRemoved = 0;
	let totalLines = 0;
	let limitsHit = false;
	let approximate = false;
	let statsPartial = false;
	let inputTruncated = false;

	const documentFilePath =
		input.filePath ?? edits.find((edit) => typeof edit.filePath === "string" && edit.filePath.length > 0)?.filePath;

	for (let index = 0; index < edits.length; index++) {
		const edit = edits[index]!;
		if (!edit || typeof edit !== "object") {
			throw new TypeError(`buildDiffDocument: edits[${index}] must be an object`);
		}
		const beforeText = requireString(edit.before, `edits[${index}].before`);
		const afterText = requireString(edit.after, `edits[${index}].after`);
		const beforeAll = splitContentLines(beforeText);
		const afterAll = splitContentLines(afterText);
		const sectionTruncated = beforeAll.length > maxInputLines || afterAll.length > maxInputLines;
		const beforeLines = sectionTruncated ? beforeAll.slice(0, maxInputLines) : beforeAll;
		const afterLines = sectionTruncated ? afterAll.slice(0, maxInputLines) : afterAll;
		if (sectionTruncated) {
			inputTruncated = true;
			statsPartial = true;
			limitsHit = true;
		}

		const diff = computeLineDiff(beforeLines, afterLines, contextLines, maxWordTokens, maxEditDistance);
		if (diff.limitsHit) limitsHit = true;
		if (!diff.exact) approximate = true;
		totalAdded += diff.added;
		totalRemoved += diff.removed;
		const sectionLines = diff.hunks.flatMap((hunk) => hunk.lines);
		totalLines += sectionLines.length;
		sections.push({
			index,
			kind: "diff",
			filePath: edit.filePath ?? documentFilePath,
			label: edit.label,
			hunks: diff.hunks,
			lines: sectionLines,
			stats: { added: diff.added, removed: diff.removed },
			exact: diff.exact && !sectionTruncated,
		});
	}

	return {
		state: "known",
		filePath: documentFilePath,
		hasBeforeSnapshot: true,
		statsStatus: "available",
		stats: { added: totalAdded, removed: totalRemoved },
		sections,
		totalLines,
		limitsHit,
		approximate,
		statsPartial,
		inputTruncated,
	};
}

function buildOneSidedDocument(
	state: "confirmed-new" | "unknown-before",
	filePath: string | undefined,
	afterText: string,
	maxInputLines: number,
): DiffDocument {
	const allLines = splitContentLines(afterText);
	const truncated = allLines.length > maxInputLines;
	const lines = truncated ? allLines.slice(0, maxInputLines) : allLines;
	const isNew = state === "confirmed-new";

	const diffLines: DiffLine[] = lines.map((text, index) => {
		if (isNew) {
			return {
				type: "added",
				newLineNumber: index + 1,
				text,
				segments: [{ kind: "added", text }],
			};
		}
		return {
			type: "preview",
			newLineNumber: index + 1,
			text,
			segments: [{ kind: "context", text }],
		};
	});

	const hunks: DiffHunk[] =
		isNew && diffLines.length > 0
			? [
					{
						oldStart: 0,
						oldLines: 0,
						newStart: 1,
						newLines: diffLines.length,
						header: `@@ -0,0 +1,${diffLines.length} @@`,
						lines: diffLines,
					},
				]
			: [];

	const section: DiffSection = {
		index: 0,
		kind: isNew ? "diff" : "preview",
		filePath,
		hunks,
		lines: diffLines,
		stats: isNew ? { added: diffLines.length } : undefined,
		exact: !truncated,
	};

	return {
		state,
		filePath,
		hasBeforeSnapshot: false,
		statsStatus: isNew ? "available" : "unavailable",
		stats: isNew ? { added: diffLines.length } : undefined,
		sections: [section],
		totalLines: diffLines.length,
		limitsHit: truncated,
		approximate: false,
		statsPartial: isNew && truncated,
		inputTruncated: truncated,
	};
}

function buildErrorDocument(input: DiffErrorInput): DiffDocument {
	const message = extractErrorMessage(input.error);
	return {
		state: "error",
		filePath: input.filePath,
		hasBeforeSnapshot: false,
		statsStatus: "unavailable",
		stats: undefined,
		sections: [],
		error: message,
		totalLines: splitContentLines(message).length,
		limitsHit: false,
		approximate: false,
		statsPartial: false,
		inputTruncated: false,
	};
}

// ---------------------------------------------------------------------------
// Renderer
// ---------------------------------------------------------------------------

export interface DiffRenderOptions {
	/** Actual DiffView content width in terminal cells (not terminal columns). */
	readonly width: number;
	readonly tokens: ThemeTokens;
	readonly labels?: Partial<DiffLabels>;
	readonly maxLines?: number;
	readonly showLineNumbers?: boolean;
	readonly layout?: DiffLayoutMode;
	readonly minSideWidth?: number;
	readonly splitTargetWidth?: number;
	/** Reserved for future simple syntax coloring; no external dependency is ever used. */
	readonly syntaxHighlight?: boolean;
}

interface StyledRun {
	readonly text: string;
	readonly spec: TextStyleSpec;
}

function displayText(text: string): string {
	return escapeDisplay(text.replace(/\t/g, "    "));
}

/**
 * Wrap styled runs by display cells. Every returned line has visible width
 * <= maxWidth. Character-by-character wrapping matches text.ts wrapText and
 * keeps CJK / wide characters intact.
 */
function wrapRuns(runs: readonly StyledRun[], maxWidth: number): StyledRun[][] {
	const width = Number.isFinite(maxWidth) ? Math.max(0, Math.floor(maxWidth)) : 0;
	const lines: StyledRun[][] = [];
	let current: StyledRun[] = [];
	let currentWidth = 0;

	const startNewLine = () => {
		lines.push(current);
		current = [];
		currentWidth = 0;
	};
	const appendChunk = (spec: TextStyleSpec, text: string) => {
		if (!text) return;
		const last = current[current.length - 1];
		if (last && last.spec === spec) {
			current[current.length - 1] = { text: last.text + text, spec };
		} else {
			current.push({ text, spec });
		}
	};

	for (const run of runs) {
		let buffer = "";
		const flush = () => {
			if (!buffer) return;
			appendChunk(run.spec, buffer);
			buffer = "";
		};
		for (const ch of run.text) {
			const w = charDisplayWidth(ch.codePointAt(0) ?? 0);
			if (w > 0 && currentWidth > 0 && currentWidth + w > width) {
				flush();
				startNewLine();
			}
			if (width <= 0) continue;
			if (w > width && currentWidth === 0) {
				// A single wide glyph cannot fit: show an ellipsis cell instead of
				// overflowing the requested width.
				const ellipsisWidth = charDisplayWidth(0x2026);
				if (ellipsisWidth <= width) {
					appendChunk(run.spec, "…");
					currentWidth += ellipsisWidth;
				}
				continue;
			}
			buffer += ch;
			currentWidth += w;
		}
		flush();
	}

	if (current.length > 0 || lines.length === 0) lines.push(current);
	return lines;
}

function renderRuns(runs: readonly StyledRun[], styler: Styler): string {
	let out = "";
	for (const run of runs) out += styler.style(run.text, run.spec);
	return out;
}

function fitStyledLine(line: string, width: number): string {
	if (width <= 0) return "";
	if (visibleWidth(line) <= width) return line;
	const cut = truncateToWidth(line, width);
	return stripAnsi(cut) === cut ? cut : `${cut}${ANSI_RESET}`;
}

function runsVisibleWidth(runs: readonly StyledRun[]): number {
	let total = 0;
	for (const run of runs) total += visibleWidth(run.text);
	return total;
}

function wrapAndRenderRuns(runs: readonly StyledRun[], width: number, styler: Styler): string[] {
	if (runs.length === 0) return [];
	return wrapRuns(runs, width).map((line) => fitStyledLine(renderRuns(line, styler), width));
}

function prefixSpec(lineType: DiffLineType, tokens: ThemeTokens): TextStyleSpec {
	switch (lineType) {
		case "added":
			return { fg: tokens.diffAddedWord, bg: tokens.diffAddedBg };
		case "removed":
			return { fg: tokens.diffRemovedWord, bg: tokens.diffRemovedBg };
		case "context":
			return { fg: tokens.diffContext };
		case "preview":
			return { fg: tokens.muted };
	}
}

function segmentSpec(lineType: DiffLineType, segmentKind: DiffSegmentKind, tokens: ThemeTokens): TextStyleSpec {
	if (lineType === "context") return { fg: tokens.diffContext };
	if (lineType === "preview") return { fg: tokens.text };
	if (lineType === "added") {
		const bg = tokens.diffAddedBg;
		if (segmentKind === "wordChanged") {
			return { fg: tokens.diffAddedWord, bg, bold: true };
		}
		if (segmentKind === "added") return { fg: tokens.diffAddedWord, bg };
		if (segmentKind === "removed") return { fg: tokens.diffRemovedWord, bg };
		return { fg: tokens.text, bg };
	}
	const bg = tokens.diffRemovedBg;
	if (segmentKind === "wordChanged") {
		return { fg: tokens.diffRemovedWord, bg, bold: true };
	}
	if (segmentKind === "removed") return { fg: tokens.diffRemovedWord, bg };
	if (segmentKind === "added") return { fg: tokens.diffAddedWord, bg };
	return { fg: tokens.text, bg };
}

function buildLineRuns(line: DiffLine, tokens: ThemeTokens): StyledRun[] {
	const segments: readonly DiffSegment[] =
		line.segments.length > 0 ? line.segments : [{ kind: baseSegmentKind(line.type), text: line.text }];
	const runs: StyledRun[] = [];
	for (const segment of segments) {
		const text = displayText(segment.text);
		if (!text) continue;
		runs.push({
			text,
			spec: segmentSpec(line.type, segment.kind, tokens),
		});
	}
	return runs;
}

function makePrefix(line: DiffLine, showNumbers: boolean, numberWidth: number): string {
	const sign = line.type === "added" ? "+" : line.type === "removed" ? "-" : " ";
	if (!showNumbers) return `${sign} `;
	const lineNumber = line.type === "removed" ? line.oldLineNumber : (line.newLineNumber ?? line.oldLineNumber);
	const numberText = lineNumber === undefined ? "" : String(lineNumber).padStart(numberWidth, " ");
	return `${numberText} ${sign} `;
}

function computeLineNumberWidth(doc: DiffDocument): number {
	let max = 0;
	for (const section of doc.sections) {
		for (const line of section.lines) {
			if (line.oldLineNumber !== undefined) {
				max = Math.max(max, line.oldLineNumber);
			}
			if (line.newLineNumber !== undefined) {
				max = Math.max(max, line.newLineNumber);
			}
		}
	}
	return Math.max(1, String(max).length);
}

function renderUnifiedLine(
	line: DiffLine,
	width: number,
	showNumbers: boolean,
	numberWidth: number,
	tokens: ThemeTokens,
	styler: Styler,
): string[] {
	const prefixWidth = showNumbers ? numberWidth + 3 : 2;
	const prefixPlain = makePrefix(line, showNumbers, numberWidth);
	const contentWidth = Math.max(0, width - prefixWidth);
	const runs = buildLineRuns(line, tokens);
	const chunks = contentWidth > 0 ? wrapRuns(runs, contentWidth) : [[]];

	return chunks.map((chunk, index) => {
		let prefixStyled: string;
		if (index === 0) {
			prefixStyled = styler.style(prefixPlain, prefixSpec(line.type, tokens));
		} else if (line.type === "added" || line.type === "removed") {
			const bg = line.type === "added" ? tokens.diffAddedBg : tokens.diffRemovedBg;
			prefixStyled = styler.style(" ".repeat(prefixWidth), { bg });
		} else {
			prefixStyled = " ".repeat(prefixWidth);
		}
		const contentStyled = chunk.map((run) => styler.style(run.text, run.spec)).join("");
		return fitStyledLine(prefixStyled + contentStyled, width);
	});
}

function renderSplitCell(
	line: DiffLine | undefined,
	columnWidth: number,
	showNumbers: boolean,
	numberWidth: number,
	tokens: ThemeTokens,
	styler: Styler,
): string[] {
	if (!line) return [];
	const prefixWidth = showNumbers ? numberWidth + 3 : 2;
	const prefixPlain = makePrefix(line, showNumbers, numberWidth);
	const contentWidth = Math.max(0, columnWidth - prefixWidth);
	const runs = buildLineRuns(line, tokens);
	const chunks = contentWidth > 0 ? wrapRuns(runs, contentWidth) : [[]];

	return chunks.map((chunk, index) => {
		let prefixStyled: string;
		if (index === 0) {
			prefixStyled = styler.style(prefixPlain, prefixSpec(line.type, tokens));
		} else if (line.type === "added" || line.type === "removed") {
			const bg = line.type === "added" ? tokens.diffAddedBg : tokens.diffRemovedBg;
			prefixStyled = styler.style(" ".repeat(Math.min(prefixWidth, columnWidth)), { bg });
		} else {
			prefixStyled = " ".repeat(Math.min(prefixWidth, columnWidth));
		}
		const contentStyled = chunk.map((run) => styler.style(run.text, run.spec)).join("");
		const fitted = fitStyledLine(prefixStyled + contentStyled, columnWidth);
		const padding = Math.max(0, columnWidth - visibleWidth(fitted));
		return fitted + " ".repeat(padding);
	});
}

function renderSplitRow(
	left: DiffLine | undefined,
	right: DiffLine | undefined,
	geometry: DiffSplitGeometry,
	width: number,
	showNumbers: boolean,
	numberWidth: number,
	tokens: ThemeTokens,
	styler: Styler,
): string[] {
	const columnWidth = geometry.columnWidth;
	if (columnWidth <= 0) return [];
	const leftCells = renderSplitCell(left, columnWidth, showNumbers, numberWidth, tokens, styler);
	const rightCells = renderSplitCell(right, columnWidth, showNumbers, numberWidth, tokens, styler);
	const height = Math.max(1, leftCells.length, rightCells.length);
	const blank = " ".repeat(columnWidth);
	const separator = styler.fg("borderMuted", DIFF_SPLIT_SEPARATOR);
	const lines: string[] = [];
	for (let i = 0; i < height; i++) {
		const leftCell = leftCells[i] ?? blank;
		const rightCell = rightCells[i] ?? blank;
		lines.push(fitStyledLine(`${leftCell}${separator}${rightCell}`, width));
	}
	return lines;
}

function buildHeaderLines(
	doc: DiffDocument,
	labels: DiffLabels,
	width: number,
	tokens: ThemeTokens,
	styler: Styler,
): string[] {
	const metaRuns: StyledRun[] = [];

	if (doc.statsStatus === "available" && doc.stats) {
		metaRuns.push({ text: `+${doc.stats.added}`, spec: { fg: tokens.success } });
		if (doc.stats.removed !== undefined) {
			metaRuns.push({ text: " ", spec: {} });
			metaRuns.push({
				text: `-${doc.stats.removed}`,
				spec: { fg: tokens.error },
			});
		}
	}

	let dotToken: ThemeTokenName = "success";
	let statusLabel = labels.modified;
	if (doc.state === "confirmed-new") {
		dotToken = "success";
		statusLabel = labels.newFile;
	} else if (doc.state === "unknown-before") {
		dotToken = "warning";
		statusLabel = `${labels.noBefore} · ${labels.statsUnavailable}`;
	} else if (doc.state === "error") {
		dotToken = "error";
		statusLabel = labels.error;
	} else {
		dotToken = "success";
		statusLabel = labels.modified;
	}

	if (metaRuns.length > 0) metaRuns.push({ text: "  ", spec: {} });
	metaRuns.push({ text: "● ", spec: { fg: tokens[dotToken] } });
	metaRuns.push({ text: statusLabel, spec: { fg: tokens.muted } });

	if (doc.statsPartial) {
		metaRuns.push({ text: " · ", spec: { fg: tokens.dim } });
		metaRuns.push({
			text: labels.partialStats,
			spec: { fg: tokens.warning },
		});
	} else if (doc.inputTruncated) {
		metaRuns.push({ text: " · ", spec: { fg: tokens.dim } });
		metaRuns.push({
			text: labels.inputTruncated,
			spec: { fg: tokens.warning },
		});
	}
	if (doc.approximate) {
		metaRuns.push({ text: " · ", spec: { fg: tokens.dim } });
		metaRuns.push({ text: labels.approximate, spec: { fg: tokens.warning } });
	}

	const headerLines: string[] = [];
	const filePath = doc.filePath && doc.filePath.length > 0 ? doc.filePath : undefined;
	if (filePath) {
		const metaWidth = runsVisibleWidth(metaRuns);
		const gap = metaRuns.length > 0 ? 2 : 0;
		const pathBudget = width - metaWidth - gap;
		if (pathBudget >= 4) {
			const shownPath = middleTruncate(filePath, pathBudget);
			const pathStyled = styler.style(shownPath, {
				fg: tokens.text,
				bold: true,
			});
			const metaStyled = renderRuns(metaRuns, styler);
			headerLines.push(fitStyledLine(`${pathStyled}${metaRuns.length > 0 ? "  " : ""}${metaStyled}`, width));
		} else {
			headerLines.push(
				fitStyledLine(
					styler.style(middleTruncate(filePath, width), {
						fg: tokens.text,
						bold: true,
					}),
					width,
				),
			);
			headerLines.push(...wrapAndRenderRuns(metaRuns, width, styler));
		}
	} else {
		headerLines.push(...wrapAndRenderRuns(metaRuns, width, styler));
	}
	if (headerLines.length === 0) headerLines.push("");
	return headerLines;
}

interface StructureItem {
	readonly kind: "structure";
	readonly text: string;
	readonly token: "dim" | "muted";
}

interface UnifiedLineItem {
	readonly kind: "line";
	readonly line: DiffLine;
}

interface SplitLineItem {
	readonly kind: "split";
	readonly left?: DiffLine;
	readonly right?: DiffLine;
}

type RenderItem = StructureItem | UnifiedLineItem | SplitLineItem;

function sectionLabelText(section: DiffSection, index: number, total: number, labels: DiffLabels): string | undefined {
	const hasLabel = typeof section.label === "string" && section.label.length > 0;
	const multi = total > 1;
	if (!hasLabel && !multi) return undefined;
	const editText = formatLabel(labels.editSegment, {
		index: index + 1,
		total,
	});
	if (hasLabel && multi) return `${editText} · ${section.label}`;
	if (hasLabel) return section.label!;
	return editText;
}

function buildItems(doc: DiffDocument, layout: DiffLayout, labels: DiffLabels): RenderItem[] {
	const items: RenderItem[] = [];
	const total = doc.sections.length;

	for (const section of doc.sections) {
		const label = sectionLabelText(section, section.index, total, labels);
		if (label) {
			items.push({ kind: "structure", text: label, token: "muted" });
		}

		if (section.kind === "preview" || section.hunks.length === 0) {
			for (const line of section.lines) {
				if (layout === "split") {
					items.push({ kind: "split", left: undefined, right: line });
				} else {
					items.push({ kind: "line", line });
				}
			}
			continue;
		}

		for (const hunk of section.hunks) {
			items.push({ kind: "structure", text: hunk.header, token: "dim" });
			const hunkLines = hunk.lines;
			if (layout === "split") {
				let i = 0;
				while (i < hunkLines.length) {
					const line = hunkLines[i]!;
					if (line.type === "context") {
						items.push({ kind: "split", left: line, right: line });
						i++;
						continue;
					}
					const removed: DiffLine[] = [];
					const added: DiffLine[] = [];
					while (i < hunkLines.length && hunkLines[i]!.type !== "context") {
						const change = hunkLines[i]!;
						if (change.type === "removed") removed.push(change);
						else if (change.type === "added") added.push(change);
						i++;
					}
					const rowCount = Math.max(removed.length, added.length);
					for (let row = 0; row < rowCount; row++) {
						items.push({
							kind: "split",
							left: removed[row],
							right: added[row],
						});
					}
				}
			} else {
				for (const line of hunkLines) items.push({ kind: "line", line });
			}
		}
	}
	return items;
}

function renderTruncationMarker(
	hidden: number,
	labels: DiffLabels,
	width: number,
	tokens: ThemeTokens,
	styler: Styler,
): string {
	const plain = truncateToWidth(formatLabel(labels.truncatedLines, { count: hidden, lines: hidden }), width);
	return fitStyledLine(styler.style(plain, { fg: tokens.warning }), width);
}

function renderNoChanges(labels: DiffLabels, width: number, tokens: ThemeTokens, styler: Styler): string[] {
	return wrapText(labels.noChanges, width).map((chunk) =>
		fitStyledLine(styler.style(chunk, { fg: tokens.muted }), width),
	);
}

export function renderDiffDocument(doc: DiffDocument, options: DiffRenderOptions): readonly string[] {
	if (!doc || typeof doc !== "object") {
		throw new TypeError("renderDiffDocument: document is required");
	}
	if (!options || typeof options !== "object") {
		throw new TypeError("renderDiffDocument: options are required");
	}
	if (!options.tokens || typeof options.tokens !== "object") {
		throw new TypeError("renderDiffDocument: tokens are required");
	}
	const width = normalizeWidth(options.width);
	if (width <= 0) return [];

	const tokens = options.tokens;
	const labels = resolveDiffLabels(options.labels);
	const styler = createStyler(tokens);
	const output: string[] = [];

	output.push(...buildHeaderLines(doc, labels, width, tokens, styler));

	// Error documents render error text only (never a fake diff).
	if (doc.state === "error") {
		const message = doc.error && doc.error.length > 0 ? doc.error : labels.error;
		const sourceLines = splitContentLines(message);
		const rows = sourceLines.length > 0 ? sourceLines : [message];
		let keepRows = rows.length;
		let hidden = 0;
		let truncated = false;
		if (options.maxLines !== undefined && Number.isFinite(options.maxLines)) {
			const budget = Math.max(0, Math.floor(options.maxLines));
			if (rows.length > budget) {
				truncated = true;
				keepRows = budget > 0 ? budget - 1 : 0;
				hidden = rows.length - keepRows;
			}
		}
		for (let i = 0; i < keepRows; i++) {
			for (const chunk of wrapText(rows[i]!, width)) {
				output.push(fitStyledLine(styler.style(chunk, { fg: tokens.error }), width));
			}
		}
		if (truncated) {
			output.push(renderTruncationMarker(hidden, labels, width, tokens, styler));
		}
		return output.map((line) => fitStyledLine(line, width));
	}

	const layout = chooseDiffLayout(width, {
		mode: options.layout,
		minSideWidth: options.minSideWidth,
		splitTargetWidth: options.splitTargetWidth,
	});
	const numberWidth = computeLineNumberWidth(doc);
	const requestedShowNumbers = options.showLineNumbers !== false;
	const geometry = getSplitGeometry(width);
	const unifiedShowNumbers = requestedShowNumbers && width > numberWidth + 3;
	const splitShowNumbers = requestedShowNumbers && geometry.columnWidth > numberWidth + 3;

	const items = buildItems(doc, layout, labels);
	const totalRows = items.reduce((count, item) => (item.kind === "structure" ? count : count + 1), 0);

	let keepRows = totalRows;
	let hiddenRows = 0;
	let truncated = false;
	if (options.maxLines !== undefined && Number.isFinite(options.maxLines)) {
		const budget = Math.max(0, Math.floor(options.maxLines));
		if (totalRows > budget) {
			truncated = true;
			keepRows = budget > 0 ? budget - 1 : 0;
			hiddenRows = totalRows - keepRows;
		}
	}

	let renderedRows = 0;
	for (const item of items) {
		if (item.kind === "structure") {
			if (!truncated || renderedRows < keepRows) {
				const plain = truncateToWidth(item.text, width);
				const spec: TextStyleSpec = item.token === "dim" ? { fg: tokens.dim } : { fg: tokens.muted };
				output.push(fitStyledLine(styler.style(plain, spec), width));
			}
			continue;
		}
		if (renderedRows >= keepRows) break;
		if (item.kind === "line") {
			output.push(...renderUnifiedLine(item.line, width, unifiedShowNumbers, numberWidth, tokens, styler));
		} else {
			output.push(
				...renderSplitRow(item.left, item.right, geometry, width, splitShowNumbers, numberWidth, tokens, styler),
			);
		}
		renderedRows++;
	}

	if (truncated) {
		output.push(renderTruncationMarker(hiddenRows, labels, width, tokens, styler));
	} else if (totalRows === 0 && doc.state === "known") {
		output.push(...renderNoChanges(labels, width, tokens, styler));
	}

	return output.map((line) => fitStyledLine(line, width));
}

// ---------------------------------------------------------------------------
// Copy
// ---------------------------------------------------------------------------

export interface DiffCopyOptions {
	/** Keep `+`/`-` diff semantic signs (default true). Context lines stay unprefixed. */
	readonly includeSigns?: boolean;
	/** Apply the same visible-row budget as the renderer; hidden lines are not fabricated. */
	readonly maxLines?: number;
	readonly labels?: Partial<DiffLabels>;
}

/**
 * Pure content text for copy: no ANSI, no line numbers, no UI headers/labels.
 * - known/confirmed-new: added `+`, removed `-` (unless includeSigns=false), context plain.
 * - unknown-before: written content preview only, never `+`/`-`.
 * - error: error message only, never a fake diff.
 * - hidden rows (maxLines): omitted and replaced by the honest truncation marker.
 */
export function extractDiffCopyText(doc: DiffDocument, options: DiffCopyOptions = {}): string {
	if (!doc || typeof doc !== "object") {
		throw new TypeError("extractDiffCopyText: document is required");
	}
	const includeSigns = options.includeSigns !== false;
	const labels = resolveDiffLabels(options.labels);
	const rows: string[] = [];

	if (doc.state === "error") {
		const message = doc.error && doc.error.length > 0 ? doc.error : labels.error;
		const lines = splitContentLines(message);
		rows.push(...(lines.length > 0 ? lines : [message]));
	} else {
		for (const section of doc.sections) {
			for (const line of section.lines) {
				if (line.type === "added") {
					rows.push(includeSigns ? `+${line.text}` : line.text);
				} else if (line.type === "removed") {
					rows.push(includeSigns ? `-${line.text}` : line.text);
				} else if (line.type === "context") {
					rows.push(line.text);
				} else {
					// Preview of an existing file without a snapshot: never fake `+`/`-`.
					rows.push(line.text);
				}
			}
		}
	}

	let finalRows = rows;
	if (options.maxLines !== undefined && Number.isFinite(options.maxLines)) {
		const budget = Math.max(0, Math.floor(options.maxLines));
		if (rows.length > budget) {
			const keep = budget > 0 ? budget - 1 : 0;
			const hidden = rows.length - keep;
			const marker = formatLabel(labels.truncatedLines, {
				count: hidden,
				lines: hidden,
			});
			finalRows = [...rows.slice(0, keep), marker];
		}
	}

	return stripAnsi(finalRows.join("\n"));
}
