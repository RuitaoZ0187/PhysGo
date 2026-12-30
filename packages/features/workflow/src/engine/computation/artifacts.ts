// Read-only bounded audit of local computation artifacts (facts only; advisory).
//
// Boundaries:
// - Only reads regular files inside an explicit rootReal (never HOME or whole disk).
// - Rejects absolute paths, "..", backslashes, control chars/NUL, symlink traversal;
//   every scan is bounded by file/directory/entry/byte/depth limits and marks
//   truncated results as partial (never claiming completeness).
// - Reports facts (exists/sha256/bytes, duplicate groups, independent sample counts,
//   merged overlap intervals, undeclared output columns) and warnings. It never
//   judges scientific correctness and never judges acceptance.

import { createHash } from "node:crypto";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { WorkflowOperationError, type WorkflowResult } from "../contracts/ports.ts";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "../files.ts";
import { failFromError, okRead } from "../result.ts";

export const COMPUTATION_AUDIT_SCHEMA_VERSION = "pg-computation-audit-1" as const;

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const SAFE_SLOT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

const SEGMENT_PATTERN = /^[^/\\\u0000-\u001f\u007f]+$/;

const SKIPPED_DIRECTORY_NAMES = new Set([".git", "node_modules", ".logic-memory-backups"]);

export const COMPUTATION_SAMPLE_RELATIONS = [
	"independent",
	"random-repeat",
	"seed-variation",
	"retry",
	"copy",
	"replay",
	"duplicate",
] as const;

export type ComputationSampleRelation = (typeof COMPUTATION_SAMPLE_RELATIONS)[number];

const DUPLICATE_RELATIONS = new Set<string>(["retry", "copy", "replay", "duplicate"]);

export interface ComputationAuditLimits {
	readonly maxFiles?: number;
	readonly maxDirectories?: number;
	readonly maxEntries?: number;
	readonly maxFileBytes?: number;
	readonly maxTotalBytes?: number;
	readonly maxDepth?: number;
	readonly maxPathChars?: number;
	readonly maxExpected?: number;
	readonly maxSamples?: number;
	readonly maxOverlaps?: number;
	readonly maxWarnings?: number;
}

interface ResolvedLimits {
	readonly maxFiles: number;
	readonly maxDirectories: number;
	readonly maxEntries: number;
	readonly maxFileBytes: number;
	readonly maxTotalBytes: number;
	readonly maxDepth: number;
	readonly maxPathChars: number;
	readonly maxExpected: number;
	readonly maxSamples: number;
	readonly maxOverlaps: number;
	readonly maxWarnings: number;
}

const DEFAULT_LIMITS: ResolvedLimits = {
	maxFiles: 256,
	maxDirectories: 128,
	maxEntries: 1024,
	maxFileBytes: 8 * 1024 * 1024,
	maxTotalBytes: 32 * 1024 * 1024,
	maxDepth: 8,
	maxPathChars: 240,
	maxExpected: 128,
	maxSamples: 256,
	maxOverlaps: 256,
	maxWarnings: 64,
};

const LIMIT_ORDER: readonly (readonly [keyof ComputationAuditLimits, keyof ResolvedLimits])[] = [
	["maxFiles", "maxFiles"],
	["maxDirectories", "maxDirectories"],
	["maxEntries", "maxEntries"],
	["maxFileBytes", "maxFileBytes"],
	["maxTotalBytes", "maxTotalBytes"],
	["maxDepth", "maxDepth"],
	["maxPathChars", "maxPathChars"],
	["maxExpected", "maxExpected"],
	["maxSamples", "maxSamples"],
	["maxOverlaps", "maxOverlaps"],
	["maxWarnings", "maxWarnings"],
];

export interface ComputationExpectedSlot {
	readonly slot: string;
	readonly path: string;
	readonly label?: string;
	readonly sha256?: string;
	readonly bytes?: number;
	readonly columns?: readonly string[];
	readonly outputColumns?: readonly string[];
}

export interface ComputationObservedPath {
	readonly path: string;
	readonly slot?: string;
	readonly columns?: readonly string[];
}

export interface ComputationSample {
	readonly sampleId?: string;
	readonly seed?: string | number;
	readonly repeat?: number;
	readonly relation?: string;
	readonly path?: string;
	readonly sha256?: string;
	readonly slot?: string;
	readonly task?: string;
	readonly label?: string;
}

export interface ComputationOverlapSegment {
	readonly task?: string;
	readonly taskId?: string;
	readonly slot?: string;
	readonly path?: string;
	readonly start?: number;
	readonly end?: number;
	readonly interval?: readonly [number, number] | { readonly start: number; readonly end: number };
	readonly columns?: readonly string[];
	readonly outputColumns?: readonly string[];
	readonly sha256?: string;
}

export interface ComputationReportedLog {
	readonly path?: string;
	readonly label?: string;
	readonly reportedCompleted?: number;
	readonly reportedTotal?: number;
	readonly claimed?: string;
}

export interface ComputationAuditInput {
	readonly rootReal: string;
	readonly expected: readonly ComputationExpectedSlot[];
	/** Explicit observed paths; when omitted, rootReal is scanned with hard bounds. */
	readonly observedPaths?: readonly (string | ComputationObservedPath)[];
	readonly samples?: readonly ComputationSample[];
	readonly overlaps?: readonly ComputationOverlapSegment[];
	readonly limits?: ComputationAuditLimits;
	readonly declaredOutputColumns?: readonly string[];
	readonly reportedLogs?: readonly ComputationReportedLog[];
}

export type ComputationSlotStatus =
	| "complete"
	| "missing"
	| "partial"
	| "mismatch"
	| "unreadable"
	| "rejected"
	| "conflict";

export interface ComputationSlotResult {
	readonly slot: string;
	readonly path: string;
	readonly label: string | null;
	readonly exists: boolean;
	readonly readable: boolean;
	readonly status: ComputationSlotStatus;
	readonly sha256: string | null;
	readonly bytes: number | null;
	readonly expectedSha256: string | null;
	readonly expectedBytes: number | null;
	readonly hashMatches: boolean | null;
	readonly bytesMatches: boolean | null;
	readonly reason?: string;
}

export interface ComputationObservedFile {
	readonly path: string;
	readonly sha256: string;
	readonly bytes: number;
	readonly slot: string | null;
	readonly columns: readonly string[];
}

export interface ComputationObservedGroup {
	readonly sha256: string;
	readonly bytes: number;
	readonly count: number;
	readonly paths: readonly string[];
	readonly duplicate: boolean;
}

export interface ComputationRejectedPath {
	readonly path: string | null;
	readonly reason: string;
}

export interface ComputationObservedSummary {
	readonly totalFiles: number;
	readonly uniqueGroups: number;
	readonly uniqueFiles: number;
	readonly duplicateGroups: readonly ComputationObservedGroup[];
	readonly duplicateGroupCount: number;
	readonly groups: readonly ComputationObservedGroup[];
	readonly files: readonly ComputationObservedFile[];
	readonly rejected: readonly ComputationRejectedPath[];
	readonly rejectedCount: number;
	readonly scanned: boolean;
}

export interface ComputationSampleEntryResult {
	readonly identityKey: string;
	readonly sampleId: string | null;
	readonly seed: string | number | null;
	readonly repeat: number | null;
	readonly relation: string | null;
	readonly relationKnown: boolean;
	readonly sha256: string | null;
	readonly path: string | null;
	readonly slot: string | null;
	readonly countedIndependent: boolean;
	readonly duplicate: boolean;
	readonly reason?: string;
}

export interface ComputationSampleGroup {
	readonly key: string;
	readonly sampleId: string | null;
	readonly seed: string | number | null;
	readonly independent: boolean;
	readonly entries: number;
	readonly duplicateEntries: number;
	readonly relations: readonly string[];
	readonly sha256s: readonly string[];
	readonly paths: readonly string[];
}

export interface ComputationSampleOutputGroup {
	readonly sha256: string;
	readonly independentSamples: number;
	readonly entries: number;
	readonly independentKeys: readonly string[];
}

export interface ComputationSamplesSummary {
	readonly totalEntries: number;
	readonly independentSamples: number;
	readonly duplicateEntries: number;
	readonly retryEntries: number;
	readonly unknownRelations: readonly string[];
	readonly groups: readonly ComputationSampleGroup[];
	readonly independentByOutput: readonly ComputationSampleOutputGroup[];
	readonly entries: readonly ComputationSampleEntryResult[];
}

export interface ComputationOverlapInterval {
	readonly start: number;
	readonly end: number;
}

export interface ComputationOverlapTaskResult {
	readonly task: string;
	readonly rawSegments: number;
	readonly validSegments: number;
	readonly unintervaledSegments: number;
	readonly mergedIntervals: readonly ComputationOverlapInterval[];
	readonly mergedSegments: number;
	readonly doubleCountedSegments: number;
	readonly rawUnits: number;
	readonly mergedUnits: number;
	/** mergedUnits plus unique unintervaled units; double counting never increases completion. */
	readonly completedUnits: number;
	readonly doubleCountedUnits: number;
	readonly columnsStatus: "declared" | "partial" | "unknown";
	readonly declaredColumns: readonly string[];
	readonly observedColumns: readonly string[];
	readonly unknownColumns: readonly string[];
}

export interface ComputationOverlapsSummary {
	readonly totalRawSegments: number;
	readonly totalValidSegments: number;
	readonly totalMergedSegments: number;
	readonly totalRawUnits: number;
	readonly totalMergedUnits: number;
	readonly totalCompletedUnits: number;
	readonly totalDoubleCountedUnits: number;
	readonly doubleCounted: boolean;
	readonly tasks: readonly ComputationOverlapTaskResult[];
}

export interface ComputationOutputColumnsSummary {
	readonly declared: readonly string[];
	readonly observed: readonly string[];
	readonly unknown: readonly string[];
	readonly status: "declared" | "partial" | "unknown";
}

export interface ComputationAuditFinding {
	readonly code: string;
	readonly severity: "important" | "reminder";
	readonly message: string;
	readonly locator: string;
	readonly [key: string]: unknown;
}

export interface ComputationReportedLogResult {
	readonly path: string | null;
	readonly label: string | null;
	readonly reportedCompleted: number | null;
	readonly reportedTotal: number | null;
	readonly claimed: string | null;
	readonly matchesActual: boolean | null;
}

export interface ComputationReportedSummary {
	readonly claims: readonly ComputationReportedLogResult[];
	readonly claimsMatchActual: boolean;
	readonly warning: string | null;
}

export interface ComputationAuditReport {
	readonly schemaVersion: typeof COMPUTATION_AUDIT_SCHEMA_VERSION;
	readonly rootReal: string;
	readonly factsOnly: true;
	readonly advisory: true;
	readonly readOnly: true;
	readonly acceptanceJudged: false;
	readonly scientificCorrectnessJudged: false;
	readonly complete: boolean;
	readonly status: "complete" | "incomplete" | "partial";
	readonly partial: boolean;
	readonly unknown: boolean;
	readonly truncated: boolean;
	readonly unreadable: boolean;
	readonly conflict: boolean;
	readonly totalSlots: number;
	readonly completedSlots: number;
	readonly incompleteSlots: number;
	readonly missingSlots: number;
	readonly partialSlots: number;
	readonly mismatchSlots: number;
	readonly unreadableSlots: number;
	readonly rejectedSlots: number;
	readonly conflictSlots: number;
	readonly slots: readonly ComputationSlotResult[];
	readonly observed: ComputationObservedSummary;
	readonly samples: ComputationSamplesSummary;
	readonly overlaps: ComputationOverlapsSummary;
	readonly outputColumns: ComputationOutputColumnsSummary;
	readonly reportedLogs: ComputationReportedSummary;
	readonly findings: readonly ComputationAuditFinding[];
	readonly warnings: readonly string[];
	readonly limits: ResolvedLimits;
}

interface ExpectedNormalized {
	readonly slot: string;
	readonly path: string;
	readonly label: string | null;
	readonly sha256: string | null;
	readonly bytes: number | null;
	readonly columns: readonly string[];
}

interface ObservedRequest {
	readonly path: string;
	readonly slot: string | null;
	readonly columns: readonly string[];
}

interface SampleNormalized {
	readonly sampleId: string | null;
	readonly seed: string | number | null;
	readonly repeat: number | null;
	readonly relation: string | null;
	readonly path: string | null;
	readonly sha256: string | null;
	readonly slot: string | null;
	readonly task: string | null;
	readonly label: string | null;
}

interface OverlapNormalized {
	readonly task: string | null;
	readonly slot: string | null;
	readonly path: string | null;
	readonly start: number | null;
	readonly end: number | null;
	readonly columns: readonly string[];
	readonly sha256: string | null;
}

type FileInspection =
	| { readonly status: "file"; readonly sha256: string; readonly bytes: number }
	| {
			readonly status: "missing" | "partial" | "unreadable" | "rejected";
			readonly reason: string;
	  };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateLimitValue(value: unknown, label: string, fallback: number, hardMax: number): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a non-negative integer`);
	}
	if (value === 0 && label.endsWith(".maxDepth")) return 0;
	if (value <= 0) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be positive`);
	}
	if (value > hardMax) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} exceeds supported ceiling ${hardMax}`);
	}
	return value;
}

function resolveLimits(raw: unknown): ResolvedLimits {
	if (raw === undefined) return DEFAULT_LIMITS;
	if (!isPlainRecord(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", "audit limits must be an object");
	}
	for (const key of Object.keys(raw)) {
		if (!LIMIT_ORDER.some(([inputKey]) => inputKey === key)) {
			throw new WorkflowOperationError("INVALID_INPUT", `unsupported audit limit: ${key}`);
		}
	}
	const pick = (key: keyof ComputationAuditLimits, fallback: number, hardMax: number): number =>
		validateLimitValue(raw[key], `limits.${key}`, fallback, hardMax);
	return {
		maxFiles: pick("maxFiles", DEFAULT_LIMITS.maxFiles, 10_000),
		maxDirectories: pick("maxDirectories", DEFAULT_LIMITS.maxDirectories, 4_096),
		maxEntries: pick("maxEntries", DEFAULT_LIMITS.maxEntries, 200_000),
		maxFileBytes: pick("maxFileBytes", DEFAULT_LIMITS.maxFileBytes, 64 * 1024 * 1024),
		maxTotalBytes: pick("maxTotalBytes", DEFAULT_LIMITS.maxTotalBytes, 256 * 1024 * 1024),
		maxDepth: validateLimitValue(raw.maxDepth, "limits.maxDepth", DEFAULT_LIMITS.maxDepth, 32),
		maxPathChars: pick("maxPathChars", DEFAULT_LIMITS.maxPathChars, 1_024),
		maxExpected: pick("maxExpected", DEFAULT_LIMITS.maxExpected, 512),
		maxSamples: pick("maxSamples", DEFAULT_LIMITS.maxSamples, 2_048),
		maxOverlaps: pick("maxOverlaps", DEFAULT_LIMITS.maxOverlaps, 2_048),
		maxWarnings: pick("maxWarnings", DEFAULT_LIMITS.maxWarnings, 256),
	};
}

function validateRootRootReal(rootReal: unknown): string {
	if (typeof rootReal !== "string" || rootReal.length === 0 || rootReal.includes("\u0000")) {
		throw new WorkflowOperationError("PATH_DENIED", "rootReal must be a non-empty path without NUL");
	}
	if (CONTROL_CHARS.test(rootReal)) {
		throw new WorkflowOperationError("PATH_DENIED", "rootReal must not contain control characters");
	}
	if (!isAbsolute(rootReal)) {
		throw new WorkflowOperationError("PATH_DENIED", "rootReal must be an absolute path");
	}
	const normalized = resolvePath(rootReal);
	let stats: ReturnType<typeof lstatSync>;
	try {
		stats = lstatSync(normalized);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			throw new WorkflowOperationError("NOT_FOUND", "rootReal does not exist", { rootReal });
		}
		throw new WorkflowOperationError(
			"IO_FAILED",
			`failed to inspect rootReal: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (stats.isSymbolicLink()) {
		throw new WorkflowOperationError("PATH_DENIED", "rootReal must not be a symlink", {
			reason: "root_symlink_denied",
		});
	}
	if (!stats.isDirectory()) {
		throw new WorkflowOperationError("PATH_DENIED", "rootReal must be a directory", { reason: "root_not_directory" });
	}
	let real: string;
	try {
		real = realpathSync(normalized);
	} catch (error) {
		throw new WorkflowOperationError(
			"IO_FAILED",
			`failed to resolve rootReal: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (real !== normalized) {
		throw new WorkflowOperationError("PATH_DENIED", "rootReal must not traverse a symlink", {
			reason: "root_symlink_denied",
		});
	}
	return real;
}

function validateSafeRelativePath(raw: unknown, label: string, maxPathChars: number): string {
	if (typeof raw !== "string" || raw.length === 0) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must be a non-empty relative path`);
	}
	if (raw.length > maxPathChars) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} exceeds ${maxPathChars} chars`);
	}
	if (raw.includes("\u0000") || CONTROL_CHARS.test(raw)) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must not contain control characters or NUL`);
	}
	if (raw.includes("\\")) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must use POSIX "/" separators`);
	}
	if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw) || raw.includes("://")) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must be a relative path inside rootReal`);
	}
	const segments = raw.split("/");
	for (const segment of segments) {
		if (segment.length === 0 || segment === "." || segment === "..") {
			throw new WorkflowOperationError("PATH_DENIED", `${label} must not contain empty, "." or ".." segments`);
		}
		if (!SEGMENT_PATTERN.test(segment)) {
			throw new WorkflowOperationError("PATH_DENIED", `${label} contains an unsafe path segment`);
		}
	}
	return segments.join("/");
}

function normalizeSha256(raw: unknown, label: string): string {
	if (typeof raw !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a sha256 string`);
	}
	const value = raw.trim();
	if (/^[0-9a-f]{64}$/.test(value)) return `sha256:${value}`;
	if (!HASH_PATTERN.test(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be sha256:<64 lowercase hex>`);
	}
	return value;
}

function checkAllowedKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
	for (const key of Object.keys(record)) {
		const lower = key.toLowerCase();
		if (lower.includes("accept")) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `${label} must not declare acceptance (${key})`);
		}
		if (!allowed.includes(key)) {
			throw new WorkflowOperationError("INVALID_INPUT", `${label} has unsupported field: ${key}`);
		}
	}
}

function normalizeColumnList(raw: unknown, label: string): string[] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be an array of column names`);
	}
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (typeof item !== "string") {
			throw new WorkflowOperationError("INVALID_INPUT", `${label} entries must be strings`);
		}
		const value = item.trim();
		if (value.length === 0 || value.length > 128 || CONTROL_CHARS.test(value)) {
			throw new WorkflowOperationError("INVALID_INPUT", `${label} contains an invalid column name`);
		}
		if (!seen.has(value)) {
			seen.add(value);
			out.push(value);
		}
	}
	return out;
}

function checkOptionalUnsafeText(raw: unknown, label: string, maxChars: number): string | null {
	if (raw === undefined || raw === null) return null;
	if (typeof raw !== "string" || raw.length > maxChars || raw.includes("\u0000") || CONTROL_CHARS.test(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a bounded string without control characters`);
	}
	return raw;
}

function validateExpectedSlot(raw: unknown, limits: ResolvedLimits, index: number): ExpectedNormalized {
	if (!isPlainRecord(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `expected[${index}] must be an object`);
	}
	checkAllowedKeys(
		raw,
		["slot", "path", "label", "sha256", "bytes", "columns", "outputColumns"],
		`expected[${index}]`,
	);
	if (typeof raw.slot !== "string" || !SAFE_SLOT_PATTERN.test(raw.slot)) {
		throw new WorkflowOperationError("INVALID_INPUT", `expected[${index}].slot is invalid`);
	}
	const path = validateSafeRelativePath(raw.path, `expected[${index}].path`, limits.maxPathChars);
	const label = checkOptionalUnsafeText(raw.label, `expected[${index}].label`, 200);
	let bytes: number | null = null;
	if (raw.bytes !== undefined) {
		if (
			typeof raw.bytes !== "number" ||
			!Number.isInteger(raw.bytes) ||
			raw.bytes < 0 ||
			!Number.isSafeInteger(raw.bytes)
		) {
			throw new WorkflowOperationError("INVALID_INPUT", `expected[${index}].bytes must be a non-negative integer`);
		}
		bytes = raw.bytes;
	}
	const sha256 = raw.sha256 !== undefined ? normalizeSha256(raw.sha256, `expected[${index}].sha256`) : null;
	const columns = [
		...normalizeColumnList(raw.columns, `expected[${index}].columns`),
		...normalizeColumnList(raw.outputColumns, `expected[${index}].outputColumns`),
	];
	return { slot: raw.slot, path, label, sha256, bytes, columns };
}

function normalizeObservedRequest(raw: unknown, limits: ResolvedLimits, index: number): ObservedRequest {
	if (typeof raw === "string") {
		return {
			path: validateSafeRelativePath(raw, `observedPaths[${index}]`, limits.maxPathChars),
			slot: null,
			columns: [],
		};
	}
	if (!isPlainRecord(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `observedPaths[${index}] must be a path or object`);
	}
	checkAllowedKeys(raw, ["path", "slot", "columns", "outputColumns"], `observedPaths[${index}]`);
	const slot =
		raw.slot === undefined
			? null
			: typeof raw.slot === "string" && SAFE_SLOT_PATTERN.test(raw.slot)
				? raw.slot
				: (() => {
						throw new WorkflowOperationError("INVALID_INPUT", `observedPaths[${index}].slot is invalid`);
					})();
	return {
		path: validateSafeRelativePath(raw.path, `observedPaths[${index}].path`, limits.maxPathChars),
		slot,
		columns: [
			...normalizeColumnList(raw.columns, `observedPaths[${index}].columns`),
			...normalizeColumnList(raw.outputColumns, `observedPaths[${index}].outputColumns`),
		],
	};
}

function normalizeSample(raw: unknown, limits: ResolvedLimits, index: number): SampleNormalized {
	if (!isPlainRecord(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `samples[${index}] must be an object`);
	}
	checkAllowedKeys(
		raw,
		["sampleId", "seed", "repeat", "relation", "path", "sha256", "slot", "task", "label"],
		`samples[${index}]`,
	);
	let sampleId: string | null = null;
	if (raw.sampleId !== undefined) {
		if (
			typeof raw.sampleId !== "string" ||
			raw.sampleId.trim().length === 0 ||
			raw.sampleId.length > 128 ||
			raw.sampleId.includes("\u0000") ||
			CONTROL_CHARS.test(raw.sampleId)
		) {
			throw new WorkflowOperationError("INVALID_INPUT", `samples[${index}].sampleId is invalid`);
		}
		sampleId = raw.sampleId.trim();
	}
	let seed: string | number | null = null;
	if (raw.seed !== undefined) {
		if (typeof raw.seed === "number") {
			if (!Number.isFinite(raw.seed)) {
				throw new WorkflowOperationError("INVALID_INPUT", `samples[${index}].seed is invalid`);
			}
			seed = raw.seed;
		} else if (
			typeof raw.seed === "string" &&
			raw.seed.length > 0 &&
			raw.seed.length <= 128 &&
			!raw.seed.includes("\u0000") &&
			!CONTROL_CHARS.test(raw.seed)
		) {
			seed = raw.seed;
		} else {
			throw new WorkflowOperationError("INVALID_INPUT", `samples[${index}].seed is invalid`);
		}
	}
	let repeat: number | null = null;
	if (raw.repeat !== undefined) {
		if (typeof raw.repeat !== "number" || !Number.isInteger(raw.repeat) || raw.repeat < 0 || raw.repeat > 1_000_000) {
			throw new WorkflowOperationError("INVALID_INPUT", `samples[${index}].repeat must be a non-negative integer`);
		}
		repeat = raw.repeat;
	}
	let relation: string | null = null;
	if (raw.relation !== undefined) {
		if (
			typeof raw.relation !== "string" ||
			raw.relation.trim().length === 0 ||
			raw.relation.length > 64 ||
			CONTROL_CHARS.test(raw.relation)
		) {
			throw new WorkflowOperationError("INVALID_INPUT", `samples[${index}].relation is invalid`);
		}
		relation = raw.relation.trim();
	}
	const path =
		raw.path !== undefined ? validateSafeRelativePath(raw.path, `samples[${index}].path`, limits.maxPathChars) : null;
	const sha256 = raw.sha256 !== undefined ? normalizeSha256(raw.sha256, `samples[${index}].sha256`) : null;
	let slot: string | null = null;
	if (raw.slot !== undefined) {
		if (typeof raw.slot !== "string" || !SAFE_SLOT_PATTERN.test(raw.slot)) {
			throw new WorkflowOperationError("INVALID_INPUT", `samples[${index}].slot is invalid`);
		}
		slot = raw.slot;
	}
	const task = checkOptionalUnsafeText(raw.task, `samples[${index}].task`, 128);
	const label = checkOptionalUnsafeText(raw.label, `samples[${index}].label`, 200);
	if (sampleId === null && seed === null && path === null && sha256 === null) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`samples[${index}] requires explicit sampleId, seed, path or sha256`,
		);
	}
	return { sampleId, seed, repeat, relation, path, sha256, slot, task, label };
}

function normalizeOverlap(raw: unknown, limits: ResolvedLimits, index: number): OverlapNormalized {
	if (!isPlainRecord(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `overlaps[${index}] must be an object`);
	}
	checkAllowedKeys(
		raw,
		["task", "taskId", "slot", "path", "start", "end", "interval", "columns", "outputColumns", "sha256"],
		`overlaps[${index}]`,
	);
	const task = checkOptionalUnsafeText(raw.task ?? raw.taskId, `overlaps[${index}].task`, 128);
	const slot =
		raw.slot === undefined
			? null
			: typeof raw.slot === "string" && SAFE_SLOT_PATTERN.test(raw.slot)
				? raw.slot
				: (() => {
						throw new WorkflowOperationError("INVALID_INPUT", `overlaps[${index}].slot is invalid`);
					})();
	const path =
		raw.path !== undefined
			? validateSafeRelativePath(raw.path, `overlaps[${index}].path`, limits.maxPathChars)
			: null;
	const sha256 = raw.sha256 !== undefined ? normalizeSha256(raw.sha256, `overlaps[${index}].sha256`) : null;
	let start: number | null = null;
	let end: number | null = null;
	const intervalRaw: unknown = raw.interval;
	if (intervalRaw !== undefined) {
		if (Array.isArray(intervalRaw)) {
			if (intervalRaw.length !== 2) {
				throw new WorkflowOperationError("INVALID_INPUT", `overlaps[${index}].interval must be [start, end]`);
			}
			start = intervalRaw[0] as number;
			end = intervalRaw[1] as number;
		} else if (isPlainRecord(intervalRaw)) {
			checkAllowedKeys(intervalRaw, ["start", "end"], `overlaps[${index}].interval`);
			start = intervalRaw.start as number;
			end = intervalRaw.end as number;
		} else {
			throw new WorkflowOperationError("INVALID_INPUT", `overlaps[${index}].interval is invalid`);
		}
	} else if (raw.start !== undefined || raw.end !== undefined) {
		start = raw.start as number;
		end = raw.end as number;
	}
	if (start !== null || end !== null) {
		if (
			typeof start !== "number" ||
			typeof end !== "number" ||
			!Number.isFinite(start) ||
			!Number.isFinite(end) ||
			end < start
		) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`overlaps[${index}] interval requires finite start/end with end >= start`,
			);
		}
	}
	return {
		task,
		slot,
		path,
		start,
		end,
		columns: [
			...normalizeColumnList(raw.columns, `overlaps[${index}].columns`),
			...normalizeColumnList(raw.outputColumns, `overlaps[${index}].outputColumns`),
		],
		sha256,
	};
}

function normalizeReportedLog(raw: unknown, limits: ResolvedLimits, index: number): ComputationReportedLog {
	if (!isPlainRecord(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `reportedLogs[${index}] must be an object`);
	}
	checkAllowedKeys(raw, ["path", "label", "reportedCompleted", "reportedTotal", "claimed"], `reportedLogs[${index}]`);
	const path =
		raw.path !== undefined
			? validateSafeRelativePath(raw.path, `reportedLogs[${index}].path`, limits.maxPathChars)
			: undefined;
	const label = checkOptionalUnsafeText(raw.label, `reportedLogs[${index}].label`, 200);
	const claimed = checkOptionalUnsafeText(raw.claimed, `reportedLogs[${index}].claimed`, 500);
	const numberField = (value: unknown, name: string): number | undefined => {
		if (value === undefined) return undefined;
		if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`reportedLogs[${index}].${name} must be a non-negative integer`,
			);
		}
		return value;
	};
	return {
		...(path !== undefined ? { path } : {}),
		...(label !== null ? { label } : {}),
		...(numberField(raw.reportedCompleted, "reportedCompleted") !== undefined
			? { reportedCompleted: raw.reportedCompleted as number }
			: {}),
		...(numberField(raw.reportedTotal, "reportedTotal") !== undefined
			? { reportedTotal: raw.reportedTotal as number }
			: {}),
		...(claimed !== null ? { claimed } : {}),
	};
}

function withinRoot(rootReal: string, candidate: string): boolean {
	return candidate === rootReal || candidate.startsWith(`${rootReal}/`);
}

function inspectFile(
	rootReal: string,
	relativePath: string,
	limits: ResolvedLimits,
	remainingTotalBytes: number,
): FileInspection {
	const segments = relativePath.split("/");
	let cursor = rootReal;
	let stats: ReturnType<typeof lstatSync> | null = null;
	for (let index = 0; index < segments.length; index += 1) {
		cursor = join(cursor, segments[index]);
		try {
			stats = lstatSync(cursor);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | undefined)?.code;
			if (code === "ENOENT" || code === "ENOTDIR") {
				return { status: "missing", reason: "not_found" };
			}
			return { status: "unreadable", reason: "lstat_failed" };
		}
		if (stats.isSymbolicLink()) {
			return { status: "rejected", reason: "symlink_denied" };
		}
		const isLast = index === segments.length - 1;
		if (!isLast && !stats.isDirectory()) {
			return { status: "rejected", reason: "parent_not_directory" };
		}
		if (isLast && !stats.isFile()) {
			return { status: "rejected", reason: "not_regular_file" };
		}
	}
	if (!stats || !stats.isFile()) {
		return { status: "rejected", reason: "not_regular_file" };
	}
	if (stats.size > limits.maxFileBytes) {
		return { status: "partial", reason: "file_exceeds_maxFileBytes" };
	}
	if (stats.size > remainingTotalBytes) {
		return { status: "partial", reason: "total_bytes_limit_reached" };
	}
	let real: string;
	try {
		real = realpathSync(cursor);
	} catch {
		return { status: "unreadable", reason: "realpath_failed" };
	}
	if (!withinRoot(rootReal, real)) {
		return { status: "rejected", reason: "escapes_root" };
	}
	let bytesBuffer: Buffer;
	try {
		bytesBuffer = readFileSync(cursor) as Buffer;
	} catch {
		return { status: "unreadable", reason: "read_failed" };
	}
	if (!Buffer.isBuffer(bytesBuffer)) {
		return { status: "unreadable", reason: "read_failed" };
	}
	return {
		status: "file",
		sha256: `sha256:${createHash("sha256").update(bytesBuffer).digest("hex")}`,
		bytes: bytesBuffer.length,
	};
}

function collectObservedPaths(
	rootReal: string,
	requests: readonly ObservedRequest[],
	limits: ResolvedLimits,
	warnings: string[],
	addWarning: (message: string) => void,
	rejected: ComputationRejectedPath[],
	truncatedRef: { value: boolean },
): ObservedRequest[] {
	const out: ObservedRequest[] = [];
	for (const request of requests) {
		if (out.length >= limits.maxFiles) {
			truncatedRef.value = true;
			addWarning(`observed file limit ${limits.maxFiles} reached; facts are partial`);
			break;
		}
		out.push(request);
	}
	void rootReal;
	void warnings;
	void rejected;
	return out;
}

function dedupeObservedRequests(requests: readonly ObservedRequest[]): ObservedRequest[] {
	const byPath = new Map<string, { path: string; slot: string | null; columns: Set<string> }>();
	for (const request of requests) {
		const existing = byPath.get(request.path);
		if (existing === undefined) {
			byPath.set(request.path, {
				path: request.path,
				slot: request.slot,
				columns: new Set(request.columns),
			});
			continue;
		}
		for (const column of request.columns) existing.columns.add(column);
		if (existing.slot === null && request.slot !== null) existing.slot = request.slot;
	}
	return [...byPath.values()].map((entry) => ({
		path: entry.path,
		slot: entry.slot,
		columns: [...entry.columns],
	}));
}

function scanObservedPaths(
	rootReal: string,
	limits: ResolvedLimits,
	addWarning: (message: string) => void,
	rejected: ComputationRejectedPath[],
	truncatedRef: { value: boolean },
): ObservedRequest[] {
	const out: ObservedRequest[] = [];
	let visitedDirs = 0;
	let visitedEntries = 0;
	const visit = (absoluteDir: string, relativeDir: string, depth: number): void => {
		if (truncatedRef.value) return;
		visitedDirs += 1;
		if (visitedDirs > limits.maxDirectories) {
			truncatedRef.value = true;
			addWarning(`directory limit ${limits.maxDirectories} reached; facts are partial`);
			return;
		}
		let entries: readonly { readonly name: string }[];
		try {
			entries = readdirSync(absoluteDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		} catch {
			addWarning(`unreadable directory skipped: ${relativeDir || "."}`);
			return;
		}
		for (const entry of entries) {
			if (truncatedRef.value) return;
			visitedEntries += 1;
			if (visitedEntries > limits.maxEntries) {
				truncatedRef.value = true;
				addWarning(`entry limit ${limits.maxEntries} reached; facts are partial`);
				return;
			}
			const name = entry.name;
			const childRelative = relativeDir.length > 0 ? `${relativeDir}/${name}` : name;
			if (name.includes("\u0000") || CONTROL_CHARS.test(name) || name.includes("\\")) {
				rejected.push({ path: null, reason: "unsafe_entry_name" });
				addWarning("skipped entry with control characters or backslash in name");
				continue;
			}
			if (childRelative.length > limits.maxPathChars) {
				rejected.push({ path: null, reason: "path_too_long" });
				addWarning("skipped entry exceeding maxPathChars");
				continue;
			}
			const childAbsolute = join(absoluteDir, name);
			let stats: ReturnType<typeof lstatSync>;
			try {
				stats = lstatSync(childAbsolute);
			} catch {
				rejected.push({ path: childRelative, reason: "lstat_failed" });
				addWarning(`unreadable entry skipped: ${childRelative}`);
				continue;
			}
			if (stats.isSymbolicLink()) {
				rejected.push({ path: childRelative, reason: "symlink_denied" });
				addWarning(`symlink skipped (not followed): ${childRelative}`);
				continue;
			}
			if (stats.isDirectory()) {
				if (SKIPPED_DIRECTORY_NAMES.has(name)) continue;
				if (depth + 1 > limits.maxDepth) {
					truncatedRef.value = true;
					addWarning(`depth limit ${limits.maxDepth} reached at ${childRelative}; facts are partial`);
					return;
				}
				visit(childAbsolute, childRelative, depth + 1);
				continue;
			}
			if (!stats.isFile()) {
				rejected.push({ path: childRelative, reason: "not_regular_file" });
				continue;
			}
			if (out.length >= limits.maxFiles) {
				truncatedRef.value = true;
				addWarning(`file limit ${limits.maxFiles} reached; facts are partial`);
				return;
			}
			out.push({ path: childRelative, slot: null, columns: [] });
		}
	};
	visit(rootReal, "", 0);
	return out;
}

function intersectDeclared(
	declared: readonly string[],
	observed: readonly string[],
): {
	readonly declared: string[];
	readonly observed: string[];
	readonly unknown: string[];
	readonly status: "declared" | "partial" | "unknown";
} {
	const declaredList = [...new Set(declared)].sort();
	const observedList = [...new Set(observed)].sort();
	const declaredSet = new Set(declaredList);
	const unknown = observedList.filter((column) => !declaredSet.has(column));
	const status = declaredList.length === 0 ? "unknown" : unknown.length > 0 ? "partial" : "declared";
	return { declared: declaredList, observed: observedList, unknown, status };
}

function summarizeSamples(
	normalized: readonly SampleNormalized[],
	observedByPath: ReadonlyMap<string, string>,
	addWarning: (message: string) => void,
): ComputationSamplesSummary {
	const entries: ComputationSampleEntryResult[] = [];
	const groups = new Map<
		string,
		{
			key: string;
			sampleId: string | null;
			seed: string | number | null;
			independent: boolean;
			entries: number;
			duplicateEntries: number;
			relations: Set<string>;
			sha256s: Set<string>;
			paths: Set<string>;
		}
	>();
	const independentKeys = new Set<string>();
	const unknownRelations = new Set<string>();
	let independentSamples = 0;
	let duplicateEntries = 0;
	let retryEntries = 0;
	const byOutput = new Map<string, Set<string>>();
	const outputEntries = new Map<string, number>();

	for (const sample of normalized) {
		let identityKey: string;
		if (sample.seed !== null) identityKey = "seed:" + String(sample.seed);
		else if (sample.sampleId !== null) identityKey = "sampleId:" + sample.sampleId;
		else if (sample.path !== null) identityKey = `path:${sample.path}`;
		else identityKey = `sha:${sample.sha256 ?? ""}`;
		const relation = sample.relation;
		const relationKnown = relation === null || (COMPUTATION_SAMPLE_RELATIONS as readonly string[]).includes(relation);
		if (relation !== null && !relationKnown) {
			unknownRelations.add(relation);
			addWarning(`unknown sample relation preserved: ${relation}`);
		}
		const duplicateRelation = relation !== null && DUPLICATE_RELATIONS.has(relation);
		if (relation === "retry") retryEntries += 1;
		let group = groups.get(identityKey);
		if (!group) {
			group = {
				key: identityKey,
				sampleId: sample.sampleId,
				seed: sample.seed,
				independent: false,
				entries: 0,
				duplicateEntries: 0,
				relations: new Set<string>(),
				sha256s: new Set<string>(),
				paths: new Set<string>(),
			};
			groups.set(identityKey, group);
		}
		group.entries += 1;
		if (relation !== null) group.relations.add(relation);
		const resolvedSha = sample.sha256 ?? (sample.path !== null ? (observedByPath.get(sample.path) ?? null) : null);
		if (resolvedSha !== null) group.sha256s.add(resolvedSha);
		if (sample.path !== null) group.paths.add(sample.path);

		let countedIndependent = false;
		let duplicate = false;
		let reason: string | undefined;
		if (relation !== null && !relationKnown) {
			duplicate = true;
			reason = "unknown_relation";
		} else if (duplicateRelation) {
			duplicate = true;
			reason = `relation_${relation}`;
		} else if (sample.seed === null && relation !== "independent") {
			reason = "unverified_origin";
			addWarning("Independent origin unverified for " + identityKey);
		} else if (independentKeys.has(identityKey)) {
			duplicate = true;
			reason = "duplicate_identity";
		} else {
			independentKeys.add(identityKey);
			countedIndependent = true;
			group.independent = true;
			independentSamples += 1;
			if (resolvedSha !== null) {
				const keys = byOutput.get(resolvedSha) ?? new Set<string>();
				keys.add(identityKey);
				byOutput.set(resolvedSha, keys);
				outputEntries.set(resolvedSha, (outputEntries.get(resolvedSha) ?? 0) + 1);
			}
		}
		if (duplicate) {
			duplicateEntries += 1;
			group.duplicateEntries += 1;
		}
		entries.push({
			identityKey,
			sampleId: sample.sampleId,
			seed: sample.seed,
			repeat: sample.repeat,
			relation,
			relationKnown,
			sha256: resolvedSha,
			path: sample.path,
			slot: sample.slot,
			countedIndependent,
			duplicate,
			...(reason !== undefined ? { reason } : {}),
		});
	}

	const independentByOutput: ComputationSampleOutputGroup[] = [];
	for (const [sha256, keys] of byOutput.entries()) {
		independentByOutput.push({
			sha256,
			independentSamples: keys.size,
			entries: outputEntries.get(sha256) ?? keys.size,
			independentKeys: [...keys].sort(),
		});
	}
	independentByOutput.sort((a, b) => a.sha256.localeCompare(b.sha256));

	return {
		totalEntries: entries.length,
		independentSamples,
		duplicateEntries,
		retryEntries,
		unknownRelations: [...unknownRelations].sort(),
		groups: [...groups.values()]
			.sort((a, b) => a.key.localeCompare(b.key))
			.map((group) => ({
				key: group.key,
				sampleId: group.sampleId,
				seed: group.seed,
				independent: group.independent,
				entries: group.entries,
				duplicateEntries: group.duplicateEntries,
				relations: [...group.relations].sort(),
				sha256s: [...group.sha256s].sort(),
				paths: [...group.paths].sort(),
			})),
		independentByOutput,
		entries,
	};
}

function summarizeOverlaps(
	normalized: readonly OverlapNormalized[],
	declaredColumns: readonly string[],
	addWarning: (message: string) => void,
): ComputationOverlapsSummary {
	const declaredSet = new Set(declaredColumns);
	const tasks = new Map<
		string,
		{
			task: string;
			rawSegments: number;
			unintervaled: Set<string>;
			intervals: ComputationOverlapInterval[];
			observedColumns: Set<string>;
			rawUnits: number;
		}
	>();
	for (let index = 0; index < normalized.length; index += 1) {
		const segment = normalized[index];
		const taskKey = segment.task ?? segment.slot ?? segment.path ?? "(undeclared)";
		if (segment.task === null) {
			addWarning(`overlap segment ${index} has no explicit task; grouped under ${taskKey}`);
		}
		let task = tasks.get(taskKey);
		if (!task) {
			task = {
				task: taskKey,
				rawSegments: 0,
				unintervaled: new Set<string>(),
				intervals: [],
				observedColumns: new Set<string>(),
				rawUnits: 0,
			};
			tasks.set(taskKey, task);
		}
		task.rawSegments += 1;
		for (const column of segment.columns) task.observedColumns.add(column);
		if (segment.start !== null && segment.end !== null) {
			task.intervals.push({ start: segment.start, end: segment.end });
			task.rawUnits += segment.end - segment.start;
		} else {
			const unitKey = segment.path ?? segment.sha256 ?? segment.slot ?? `index:${index}`;
			task.unintervaled.add(unitKey);
			addWarning(`overlap segment ${index} for task ${taskKey} has no interval; counted as one standalone unit`);
		}
	}
	const results: ComputationOverlapTaskResult[] = [];
	for (const task of [...tasks.values()].sort((a, b) => a.task.localeCompare(b.task))) {
		const sorted = [...task.intervals].sort((a, b) => a.start - b.start || a.end - b.end);
		const merged: ComputationOverlapInterval[] = [];
		for (const interval of sorted) {
			const last = merged[merged.length - 1];
			if (last && interval.start <= last.end) {
				if (interval.end > last.end) merged[merged.length - 1] = { start: last.start, end: interval.end };
			} else {
				merged.push({ start: interval.start, end: interval.end });
			}
		}
		const mergedUnits = merged.reduce((sum, interval) => sum + (interval.end - interval.start), 0);
		const unintervaledUnits = task.unintervaled.size;
		const rawUnits = task.rawUnits + unintervaledUnits;
		const completedUnits = mergedUnits + unintervaledUnits;
		const observedColumns = [...task.observedColumns].sort();
		const unknownColumns = observedColumns.filter((column) => !declaredSet.has(column));
		const columnsStatus = declaredSet.size === 0 ? "unknown" : unknownColumns.length > 0 ? "partial" : "declared";
		results.push({
			task: task.task,
			rawSegments: task.rawSegments,
			validSegments: task.intervals.length,
			unintervaledSegments: unintervaledUnits,
			mergedIntervals: merged,
			mergedSegments: merged.length,
			doubleCountedSegments: Math.max(0, task.intervals.length - merged.length),
			rawUnits,
			mergedUnits,
			completedUnits,
			doubleCountedUnits: Math.max(0, rawUnits - completedUnits),
			columnsStatus,
			declaredColumns: [...declaredSet].sort(),
			observedColumns,
			unknownColumns,
		});
	}
	const totalRawSegments = results.reduce((sum, task) => sum + task.rawSegments, 0);
	const totalValidSegments = results.reduce((sum, task) => sum + task.validSegments, 0);
	const totalMergedSegments = results.reduce((sum, task) => sum + task.mergedSegments, 0);
	const totalRawUnits = results.reduce((sum, task) => sum + task.rawUnits, 0);
	const totalMergedUnits = results.reduce((sum, task) => sum + task.mergedUnits, 0);
	const totalCompletedUnits = results.reduce((sum, task) => sum + task.completedUnits, 0);
	const totalDoubleCountedUnits = results.reduce((sum, task) => sum + task.doubleCountedUnits, 0);
	return {
		totalRawSegments,
		totalValidSegments,
		totalMergedSegments,
		totalRawUnits,
		totalMergedUnits,
		totalCompletedUnits,
		totalDoubleCountedUnits,
		doubleCounted: totalDoubleCountedUnits > 0,
		tasks: results,
	};
}

/**
 * Pure, read-only, bounded fact audit of computation artifacts.
 * Complete is true only when every expected slot is complete, nothing was
 * truncated or unreadable, and no slot conflict exists. Never judges scientific
 * correctness, never judges acceptance.
 */
export function auditComputationArtifacts(input: ComputationAuditInput): WorkflowResult<ComputationAuditReport> {
	try {
		if (!isPlainRecord(input)) {
			throw new WorkflowOperationError("INVALID_INPUT", "computation audit input must be an object");
		}
		const limits = resolveLimits(input.limits);
		const rootReal = validateRootRootReal(input.rootReal);
		const warnings: string[] = [];
		const addWarning = (message: string): void => {
			if (warnings.length < limits.maxWarnings) warnings.push(message);
			else if (warnings.length === limits.maxWarnings) warnings.push("additional audit warnings omitted");
		};
		if (!Array.isArray(input.expected)) {
			throw new WorkflowOperationError("INVALID_INPUT", "computation audit requires an expected slot array");
		}
		if (input.expected.length > limits.maxExpected) {
			throw new WorkflowOperationError("INVALID_INPUT", `expected slots exceed maxExpected ${limits.maxExpected}`);
		}
		const expected = input.expected.map((raw, index) => validateExpectedSlot(raw, limits, index));
		const declaredColumnsInput = normalizeColumnList(input.declaredOutputColumns, "declaredOutputColumns");
		const declaredColumns: string[] = [...declaredColumnsInput];
		for (const slot of expected) {
			for (const column of slot.columns) {
				if (!declaredColumns.includes(column)) declaredColumns.push(column);
			}
		}
		const observedRequestsInput = input.observedPaths ?? [];
		if (!Array.isArray(observedRequestsInput)) {
			throw new WorkflowOperationError("INVALID_INPUT", "observedPaths must be an array");
		}
		const explicitObserved = dedupeObservedRequests(
			observedRequestsInput.map((raw, index) => normalizeObservedRequest(raw, limits, index)),
		);
		const samplesInput = input.samples ?? [];
		if (!Array.isArray(samplesInput)) {
			throw new WorkflowOperationError("INVALID_INPUT", "samples must be an array");
		}
		if (samplesInput.length > limits.maxSamples) {
			throw new WorkflowOperationError("INVALID_INPUT", `samples exceed maxSamples ${limits.maxSamples}`);
		}
		const samples = samplesInput.map((raw, index) => normalizeSample(raw, limits, index));
		const overlapsInput = input.overlaps ?? [];
		if (!Array.isArray(overlapsInput)) {
			throw new WorkflowOperationError("INVALID_INPUT", "overlaps must be an array");
		}
		if (overlapsInput.length > limits.maxOverlaps) {
			throw new WorkflowOperationError("INVALID_INPUT", `overlaps exceed maxOverlaps ${limits.maxOverlaps}`);
		}
		const overlaps = overlapsInput.map((raw, index) => normalizeOverlap(raw, limits, index));
		const reportedInput = input.reportedLogs ?? [];
		if (!Array.isArray(reportedInput)) {
			throw new WorkflowOperationError("INVALID_INPUT", "reportedLogs must match an array");
		}
		const reportedNormalized = reportedInput.map((raw, index) => normalizeReportedLog(raw, limits, index));

		const truncatedRef = { value: false };
		const rejectedObserved: ComputationRejectedPath[] = [];
		const observedRequests = dedupeObservedRequests(
			input.observedPaths !== undefined
				? collectObservedPaths(
						rootReal,
						explicitObserved,
						limits,
						warnings,
						addWarning,
						rejectedObserved,
						truncatedRef,
					)
				: scanObservedPaths(rootReal, limits, addWarning, rejectedObserved, truncatedRef),
		);

		let remainingTotalBytes = limits.maxTotalBytes;
		const inspectionCache = new Map<string, FileInspection>();
		const inspectCached = (relativePath: string): FileInspection => {
			const cached = inspectionCache.get(relativePath);
			if (cached !== undefined) return cached;
			const inspected = inspectFile(rootReal, relativePath, limits, remainingTotalBytes);
			inspectionCache.set(relativePath, inspected);
			if (inspected.status === "file") remainingTotalBytes -= inspected.bytes;
			return inspected;
		};
		let hasUnreadable = false;
		if (input.observedPaths === undefined && rejectedObserved.length > 0) {
			hasUnreadable = true;
		}
		const observedFiles: ComputationObservedFile[] = [];
		const observedByPath = new Map<string, string>();
		const groupMap = new Map<
			string,
			{ sha256: string; bytes: number; paths: string[]; slots: Set<string>; columns: Set<string> }
		>();
		const observedColumns: string[] = [];
		for (const request of observedRequests) {
			const inspection = inspectCached(request.path);
			if (inspection.status !== "file") {
				hasUnreadable = true;
				rejectedObserved.push({ path: request.path, reason: inspection.reason });
				if (inspection.status === "rejected") {
					addWarning(`observed path rejected (${inspection.reason}): ${request.path}`);
				} else if (inspection.status === "missing") {
					addWarning(`observed path missing: ${request.path}`);
				} else {
					addWarning(`observed path ${inspection.status} (${inspection.reason}): ${request.path}`);
				}
				if (inspection.status === "partial") truncatedRef.value = true;
				continue;
			}
			observedByPath.set(request.path, inspection.sha256);
			for (const column of request.columns) observedColumns.push(column);
			observedFiles.push({
				path: request.path,
				sha256: inspection.sha256,
				bytes: inspection.bytes,
				slot: request.slot,
				columns: request.columns,
			});
			const group = groupMap.get(inspection.sha256);
			if (group) {
				group.paths.push(request.path);
				if (request.slot !== null) group.slots.add(request.slot);
				for (const column of request.columns) group.columns.add(column);
			} else {
				groupMap.set(inspection.sha256, {
					sha256: inspection.sha256,
					bytes: inspection.bytes,
					paths: [request.path],
					slots: new Set<string>(request.slot !== null ? [request.slot] : []),
					columns: new Set<string>(request.columns),
				});
			}
		}
		const groups: ComputationObservedGroup[] = [...groupMap.values()]
			.map((group) => ({
				sha256: group.sha256,
				bytes: group.bytes,
				count: group.paths.length,
				paths: [...group.paths].sort(),
				duplicate: group.paths.length > 1,
			}))
			.sort((a, b) => a.sha256.localeCompare(b.sha256));
		const duplicateGroups = groups.filter((group) => group.duplicate);

		const slotCounts = new Map<string, number>();
		for (const slot of expected) slotCounts.set(slot.slot, (slotCounts.get(slot.slot) ?? 0) + 1);
		const slotResults: ComputationSlotResult[] = [];
		let conflict = false;
		for (const slot of expected) {
			const inspection = inspectCached(slot.path);
			const exists = inspection.status !== "missing";
			const readable = inspection.status === "file";
			const actualSha = inspection.status === "file" ? inspection.sha256 : null;
			const actualBytes = inspection.status === "file" ? inspection.bytes : null;
			const hashMatches =
				inspection.status === "file" && slot.sha256 !== null ? inspection.sha256 === slot.sha256 : null;
			const bytesMatches =
				inspection.status === "file" && slot.bytes !== null ? inspection.bytes === slot.bytes : null;
			let status: ComputationSlotStatus;
			let reason: string | undefined;
			if ((slotCounts.get(slot.slot) ?? 0) > 1) {
				status = "conflict";
				reason = "duplicate_slot";
				conflict = true;
			} else if (inspection.status === "missing") {
				status = "missing";
				reason = inspection.reason;
			} else if (inspection.status === "partial") {
				status = "partial";
				reason = inspection.reason;
				truncatedRef.value = true;
				addWarning(`expected slot ${slot.slot} is partial (${inspection.reason}): ${slot.path}`);
			} else if (inspection.status === "unreadable") {
				status = "unreadable";
				reason = inspection.reason;
				hasUnreadable = true;
				addWarning(`expected slot ${slot.slot} is unreadable (${inspection.reason}): ${slot.path}`);
			} else if (inspection.status === "rejected") {
				status = "rejected";
				reason = inspection.reason;
				hasUnreadable = true;
				addWarning(`expected slot ${slot.slot} rejected (${inspection.reason}): ${slot.path}`);
			} else if (hashMatches === false || bytesMatches === false) {
				status = "mismatch";
				reason = hashMatches === false ? "sha256_mismatch" : "bytes_mismatch";
				addWarning(`expected slot ${slot.slot} content mismatch: ${slot.path}`);
			} else {
				status = "complete";
			}
			slotResults.push({
				slot: slot.slot,
				path: slot.path,
				label: slot.label,
				exists,
				readable,
				status,
				sha256: actualSha,
				bytes: actualBytes,
				expectedSha256: slot.sha256,
				expectedBytes: slot.bytes,
				hashMatches,
				bytesMatches,
				...(reason !== undefined ? { reason } : {}),
			});
		}

		const completedSlots = slotResults.filter((slot) => slot.status === "complete").length;
		const totalSlots = slotResults.length;
		const missingSlots = slotResults.filter((slot) => slot.status === "missing").length;
		const partialSlots = slotResults.filter((slot) => slot.status === "partial").length;
		const mismatchSlots = slotResults.filter((slot) => slot.status === "mismatch").length;
		const unreadableSlots = slotResults.filter((slot) => slot.status === "unreadable").length;
		const rejectedSlots = slotResults.filter((slot) => slot.status === "rejected").length;
		const conflictSlots = slotResults.filter((slot) => slot.status === "conflict").length;
		const incompleteSlots = totalSlots - completedSlots;

		const partial = truncatedRef.value;
		const hasConflict = conflict || conflictSlots > 0;
		const reportedClaims: ComputationReportedLogResult[] = [];
		const findings: ComputationAuditFinding[] = [];
		let claimsMatchActual = true;
		let reportedWarning: string | null = null;
		for (const claim of reportedNormalized) {
			const hasNumbers = claim.reportedCompleted !== undefined && claim.reportedTotal !== undefined;
			const matchesActual = hasNumbers
				? claim.reportedCompleted === completedSlots && claim.reportedTotal === totalSlots
				: null;
			if (matchesActual === false) {
				claimsMatchActual = false;
				const baseMessage = `reported progress ${claim.reportedCompleted}/${claim.reportedTotal} does not match verified slots ${completedSlots}/${totalSlots}`;
				reportedWarning = reportedWarning ?? baseMessage;
				const locator = claim.path ?? "reportedLogs";
				const warningMessage = claim.path !== undefined ? `${baseMessage} (${claim.path})` : baseMessage;
				addWarning(warningMessage);
				findings.push({
					code: "COMPUTATION_REPORTED_MISMATCH",
					severity: "important",
					message: warningMessage,
					locator,
					...(claim.label !== undefined ? { label: claim.label } : {}),
					reportedCompleted: claim.reportedCompleted ?? null,
					reportedTotal: claim.reportedTotal ?? null,
					verifiedCompleted: completedSlots,
					verifiedTotal: totalSlots,
					matchesActual: false,
				});
			}
			reportedClaims.push({
				path: claim.path ?? null,
				label: claim.label ?? null,
				reportedCompleted: claim.reportedCompleted ?? null,
				reportedTotal: claim.reportedTotal ?? null,
				claimed: claim.claimed ?? null,
				matchesActual,
			});
		}
		const complete =
			totalSlots > 0 &&
			completedSlots === totalSlots &&
			!partial &&
			!hasUnreadable &&
			!hasConflict &&
			mismatchSlots === 0 &&
			claimsMatchActual;
		if (totalSlots === 0) addWarning("no expected slots declared; completeness is unknown");
		if (partial) addWarning("bounded audit was truncated; facts are partial");

		const samplesSummary = summarizeSamples(samples, observedByPath, addWarning);
		const overlapsSummary = summarizeOverlaps(overlaps, declaredColumns, addWarning);
		for (const task of overlapsSummary.tasks) {
			for (const column of task.observedColumns) observedColumns.push(column);
		}
		const outputColumns = intersectDeclared(declaredColumns, observedColumns);
		if (outputColumns.status === "unknown") {
			addWarning("output columns were not declared; undeclared/unknown columns are reported as unknown");
		} else if (outputColumns.unknown.length > 0) {
			addWarning(`undeclared output columns reported as unknown: ${outputColumns.unknown.join(", ")}`);
		}

		const report: ComputationAuditReport = {
			schemaVersion: COMPUTATION_AUDIT_SCHEMA_VERSION,
			rootReal,
			factsOnly: true,
			advisory: true,
			readOnly: true,
			acceptanceJudged: false,
			scientificCorrectnessJudged: false,
			complete,
			status: partial ? "partial" : complete ? "complete" : "incomplete",
			partial,
			unknown: partial || hasUnreadable,
			truncated: truncatedRef.value,
			unreadable: hasUnreadable,
			conflict: hasConflict,
			totalSlots,
			completedSlots,
			incompleteSlots,
			missingSlots,
			partialSlots,
			mismatchSlots,
			unreadableSlots,
			rejectedSlots,
			conflictSlots,
			slots: slotResults,
			observed: {
				totalFiles: observedFiles.length,
				uniqueGroups: groups.length,
				uniqueFiles: groups.length,
				duplicateGroups,
				duplicateGroupCount: duplicateGroups.length,
				groups,
				files: observedFiles,
				rejected: rejectedObserved,
				rejectedCount: rejectedObserved.length,
				scanned: input.observedPaths === undefined,
			},
			samples: samplesSummary,
			overlaps: overlapsSummary,
			outputColumns,
			reportedLogs: {
				claims: reportedClaims,
				claimsMatchActual,
				warning: reportedWarning,
			},
			findings,
			warnings,
			limits,
		};
		return okRead(report);
	} catch (error) {
		return failFromError(error);
	}
}
