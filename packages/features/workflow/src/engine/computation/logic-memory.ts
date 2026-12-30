// Free-format LOGIC-MEMORY helper for computation trees (workflow-next P0.4).
//
// Boundaries:
// - Explicit absolute computeDir only; projectless / outside project state is supported.
// - Never touches state/state.json, PhysGo/, registries, simulation executables or user code/data.
// - Reads any non-NUL, bounded Markdown text as valid; no fixed headings/sections/parser.
// - Updates are preview + explicit confirm + backup inside computeDir + atomic write + readback.
// - Optional scan facts are advisory only (missing/stale paths, knowledge gaps); scanner failure
//   or disablement never blocks read/preview/apply and never rewrites a manual.

import { createHash, randomBytes } from "node:crypto";
import { isAbsolute, join, resolve as resolvePath, sep } from "node:path";
import {
	type ClockPort,
	type ConfirmBinding,
	isWorkflowActor,
	type WorkflowActor,
	WorkflowOperationError,
} from "../contracts/ports.ts";
import {
	closeSync,
	existsSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmdirSync,
	type Stats,
	statSync,
	unlinkSync,
	writeSync,
} from "../files.ts";

type PlainRecord = Record<string, unknown>;

export const LOGIC_MEMORY_FILENAME = "LOGIC-MEMORY.md" as const;

export const LOGIC_MEMORY_BACKUP_DIR = ".logic-memory-backups" as const;

export const LOGIC_MEMORY_MAX_BYTES = 64 * 1024;

export const LOGIC_MEMORY_SCAN_DEFAULTS = {
	maxFiles: 200,
	maxDirectories: 200,
	maxVisitedEntries: 2000,
	maxDepth: 6,
	maxPathChars: 240,
	maxEntryCandidates: 20,
	maxWarnings: 32,
	maxHashBytes: 8 * 1024 * 1024,
} as const;

const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

const MISSING_CODES = new Set(["ENOENT", "ENOTDIR"]);

export interface LogicMemoryKnowledgeGap {
	readonly code: "LOGIC_MEMORY_MISSING" | "LOGIC_MEMORY_KNOWLEDGE_GAP" | "LOGIC_MEMORY_STALE_PATH";
	readonly message: string;
	readonly path?: string;
}

export interface LogicMemoryFacts {
	readonly available: boolean;
	readonly disabled: boolean;
	readonly computeDir: string;
	readonly manualExists: boolean;
	readonly referencedPaths: readonly string[];
	readonly existingPaths: readonly string[];
	readonly missingPaths: readonly string[];
	readonly stalePaths: readonly string[];
	readonly pathStatus: readonly LogicMemoryPathStatus[];
	readonly observedEntryCandidates: readonly string[];
	readonly warnings: readonly string[];
	readonly knowledgeGaps: readonly LogicMemoryKnowledgeGap[];
	readonly truncated: boolean;
	readonly partial: boolean;
}

export interface LogicMemoryPathStatus {
	readonly path: string;
	readonly status: "exists" | "missing" | "stale" | "unreadable";
	readonly reason?: string;
	readonly sha256?: string;
	readonly expectedSha256?: string;
	readonly mtimeMs?: number;
	readonly manualMtimeMs?: number;
	readonly reasonDetail?: string;
}

export interface LogicMemoryScanOptions {
	readonly disabled?: boolean;
	readonly maxFiles?: number;
	readonly maxDepth?: number;
}

export interface LogicMemoryReadOptions {
	/** Set false to skip optional advisory scan facts entirely. */
	readonly scan?: boolean;
	/** Simulate an unavailable/disabled optional scanner; free-format read still succeeds. */
	readonly scannerDisabled?: boolean;
}

export interface LogicMemoryReadResult {
	readonly computeDir: string;
	readonly path: string;
	readonly targetPath: string;
	readonly exists: boolean;
	readonly content: string | null;
	readonly chars: number;
	readonly hash: string | null;
	readonly guidance: readonly string[];
	readonly warnings: readonly string[];
	readonly facts?: LogicMemoryFacts;
	readonly knowledgeGaps?: readonly LogicMemoryKnowledgeGap[];
}

export interface LogicMemoryReplaceObject {
	readonly find?: string;
	readonly replace?: string;
	readonly from?: string;
	readonly to?: string;
	readonly oldText?: string;
	readonly newText?: string;
	readonly all?: boolean;
}

export interface LogicMemoryUpdateInput {
	readonly appendText?: string;
	readonly replaceText?: string | LogicMemoryReplaceObject;
	readonly content?: string;
	readonly expectedBaseHash?: string | null;
}

export interface LogicMemoryPreviewOptions {
	/** Set false to skip optional advisory scan facts. */
	readonly scan?: boolean;
	/** Simulate unavailable scanner; preview still works without facts. */
	readonly scannerDisabled?: boolean;
}

export interface LogicMemoryPreview {
	readonly previewDigest: string;
	/** Hash of the existing manual before update (null when missing); bound by confirm. */
	readonly baseStateHash: string | null;
	readonly beforeHash: string | null;
	readonly afterHash: string;
	readonly computeDir: string;
	readonly targetPath: string;
	readonly content: string;
	readonly chars: number;
	readonly exists: boolean;
	readonly changed: boolean;
	readonly changeSummary: string;
	readonly warnings: readonly string[];
	readonly knowledgeGaps: readonly LogicMemoryKnowledgeGap[];
	readonly facts?: LogicMemoryFacts;
}

export type LogicMemoryApplyFault = "afterBackup" | "afterTempWrite" | "afterRename";

export interface LogicMemoryApplyOptions {
	readonly clock?: ClockPort;
	/** Deterministic failure-injection hook for atomic-write/rollback tests. */
	readonly fault?: LogicMemoryApplyFault;
}

export interface LogicMemoryApplyResult {
	readonly applied: boolean;
	readonly changed: boolean;
	readonly computeDir: string;
	readonly targetPath: string;
	readonly beforeHash: string | null;
	readonly afterHash: string;
	readonly hash: string;
	readonly chars: number;
	readonly backupPath: string | null;
	readonly backupRelativePath: string | null;
	readonly appliedAt: string;
	readonly actor?: WorkflowActor;
	readonly warnings: readonly string[];
}

interface ExistingManual {
	readonly exists: boolean;
	readonly content: string | null;
	readonly hash: string | null;
	readonly targetPath: string;
}

function isPlainRecord(value: unknown): value is PlainRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingError(error: unknown): boolean {
	return MISSING_CODES.has((error as NodeJS.ErrnoException | undefined)?.code ?? "");
}

function isWithinRoot(rootReal: string, candidate: string): boolean {
	return candidate === rootReal || candidate.startsWith(`${rootReal}${sep}`);
}

function sha256Hex(value: string | Uint8Array): string {
	return createHash("sha256").update(value).digest("hex");
}

export function hashLogicMemoryContent(content: string): string {
	if (typeof content !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", "logic-memory content must be a string");
	}
	return `sha256:${sha256Hex(content)}`;
}

function stableStringify(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
	if (isPlainRecord(value)) {
		const keys = Object.keys(value).sort();
		return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

function validateText(content: unknown, label: string): string {
	if (typeof content !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a string`);
	}
	if (content.includes("\u0000")) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must not contain NUL`);
	}
	const bytes = Buffer.byteLength(content, "utf8");
	if (bytes > LOGIC_MEMORY_MAX_BYTES) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} exceeds the maximum supported size`, {
			bytes,
			maxBytes: LOGIC_MEMORY_MAX_BYTES,
		});
	}
	return content;
}

function validateManualContent(content: unknown, label: string): string {
	return validateText(content, label);
}

function ensureWritableContent(content: string, label: string): string {
	const checked = validateText(content, label);
	if (checked.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be non-empty`);
	}
	return checked;
}

function resolveExistingDir(value: unknown, label: string): string {
	if (typeof value !== "string" || value.length === 0 || value.includes("\u0000")) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must be a non-empty absolute path without NUL`);
	}
	if (!isAbsolute(value)) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must be an explicit absolute path`);
	}
	const normalized = resolvePath(value);
	let stats: ReturnType<typeof statSync>;
	try {
		stats = statSync(normalized);
	} catch (error) {
		if (isMissingError(error)) {
			throw new WorkflowOperationError("NOT_FOUND", `${label} does not exist`, { path: normalized });
		}
		throw new WorkflowOperationError(
			"IO_FAILED",
			`${label} could not be inspected: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!stats.isDirectory()) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} is not a directory`, { path: normalized });
	}
	const real = realpathSync(normalized);
	if (!statSync(real).isDirectory()) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} is not a directory`, { path: normalized });
	}
	return real;
}

function inspectManual(computeDir: string): ExistingManual {
	const targetPath = join(computeDir, LOGIC_MEMORY_FILENAME);
	let lst: Stats;
	try {
		lst = lstatSync(targetPath);
	} catch (error) {
		if (isMissingError(error)) {
			return { exists: false, content: null, hash: null, targetPath };
		}
		throw new WorkflowOperationError(
			"IO_FAILED",
			`LOGIC-MEMORY.md could not be inspected: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (lst.isSymbolicLink()) {
		throw new WorkflowOperationError("PATH_DENIED", "LOGIC-MEMORY.md must not be a symlink", { path: targetPath });
	}
	if (!lst.isFile()) {
		throw new WorkflowOperationError("PATH_DENIED", "LOGIC-MEMORY.md must be a regular file", { path: targetPath });
	}
	if (lst.size > LOGIC_MEMORY_MAX_BYTES) {
		throw new WorkflowOperationError("INVALID_INPUT", "existing LOGIC-MEMORY.md exceeds the maximum supported size", {
			bytes: lst.size,
			maxBytes: LOGIC_MEMORY_MAX_BYTES,
		});
	}
	const real = realpathSync(targetPath);
	if (!isWithinRoot(computeDir, real)) {
		throw new WorkflowOperationError("PATH_DENIED", "LOGIC-MEMORY.md realpath escapes computeDir", {
			path: targetPath,
		});
	}
	let raw: string;
	try {
		raw = readFileSync(real, "utf8");
	} catch (error) {
		throw new WorkflowOperationError(
			"IO_FAILED",
			`LOGIC-MEMORY.md could not be read: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const content = validateManualContent(raw, "existing LOGIC-MEMORY.md");
	return { exists: true, content, hash: hashLogicMemoryContent(content), targetPath };
}

function addBoundedWarning(warnings: string[], message: string): void {
	const max = LOGIC_MEMORY_SCAN_DEFAULTS.maxWarnings;
	if (warnings.length < max) warnings.push(message);
	else if (warnings.length === max) warnings.push("additional scan warnings omitted");
}

const SINGLE_FILE_REFERENCE_PATTERN =
	/^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\.(?:py|sh|bash|ipynb|f|f90|f95|f03|f08|for|ftn|c|cc|cpp|cxx|h|hpp|hh|jl|r|m|toml|yaml|yml|ini|cfg|conf|param|params|tpl|txt)|Makefile|makefile|GNUmakefile|CMakeLists\.txt)$/i;

export function isRecognizedSingleFileReference(value: string): boolean {
	return SINGLE_FILE_REFERENCE_PATTERN.test(value);
}

function normalizeReferencedPath(raw: string): string | null {
	let value = raw.trim();
	while (value.endsWith(".") || value.endsWith(",") || value.endsWith(";") || value.endsWith(":")) {
		value = value.slice(0, -1);
	}
	if (value.startsWith("./")) value = value.slice(2);
	value = value.replace(/\/+$/g, "");
	if (value.length === 0 || value.length > LOGIC_MEMORY_SCAN_DEFAULTS.maxPathChars) return null;
	if (value.startsWith("/") || value.includes("\\") || /[\u0000-\u001f\u007f]/.test(value)) return null;
	const segments = value.split("/");
	if (segments.length === 1 && !isRecognizedSingleFileReference(segments[0])) return null;
	if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) return null;
	if (segments[0] === ".logic-memory-backups") return null;
	return segments.join("/");
}

function extractReferencedPaths(content: string): string[] {
	const found = new Set<string>();
	const pattern =
		/(^|[^A-Za-z0-9_./-])((?:\.{0,2}\/)?(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]*\/?)(?=$|[^A-Za-z0-9_./-])/g;
	for (const match of content.matchAll(pattern)) {
		const normalized = normalizeReferencedPath(match[2] ?? "");
		if (normalized) found.add(normalized);
	}
	const singlePattern =
		/(^|[^A-Za-z0-9_./-])((?:\.{0,2}\/)?(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\.(?:py|sh|bash|ipynb|f|f90|f95|f03|f08|for|ftn|c|cc|cpp|cxx|h|hpp|hh|jl|r|m|toml|yaml|yml|ini|cfg|conf|param|params|tpl|txt)|Makefile|makefile|GNUmakefile|CMakeLists\.txt))(?=$|[^A-Za-z0-9_./-])/gi;
	for (const match of content.matchAll(singlePattern)) {
		const normalized = normalizeReferencedPath(match[2] ?? "");
		if (normalized) found.add(normalized);
	}
	return [...found].sort();
}

function extractReferencedHashes(content: string): Map<string, string> {
	const expected = new Map<string, string>();
	for (const line of content.split(/\r?\n/)) {
		const hashes = [...line.matchAll(/sha256[:=]([0-9a-fA-F]{64})/g)].map(
			(match) => `sha256:${match[1].toLowerCase()}`,
		);
		if (hashes.length === 0) continue;
		const paths = extractReferencedPaths(line);
		for (const path of paths) {
			if (expected.has(path)) continue;
			const hash = hashes.length === paths.length ? hashes[paths.indexOf(path)] : hashes[0];
			if (hash) expected.set(path, hash);
		}
	}
	return expected;
}

function inspectReferencedPath(
	computeDir: string,
	relative: string,
	manualMtimeMs: number | null,
	expectedSha256: string | undefined,
): {
	readonly status: "exists" | "missing" | "stale" | "unreadable";
	readonly reason?: string;
	readonly sha256?: string;
	readonly mtimeMs?: number;
} {
	try {
		const segments = relative.split("/");
		let cursor = computeDir;
		let stats: Stats | null = null;
		for (let index = 0; index < segments.length; index += 1) {
			cursor = join(cursor, segments[index]);
			try {
				stats = lstatSync(cursor);
			} catch (error) {
				if (isMissingError(error)) return { status: "missing", reason: "not_found" };
				return { status: "unreadable", reason: "lstat_failed" };
			}
			if (stats.isSymbolicLink()) return { status: "unreadable", reason: "symlink_denied" };
			const isLast = index === segments.length - 1;
			if (!isLast && !stats.isDirectory()) return { status: "unreadable", reason: "parent_not_directory" };
			if (isLast && !stats.isFile()) return { status: "unreadable", reason: "not_regular_file" };
		}
		if (!stats || !stats.isFile()) return { status: "unreadable", reason: "not_regular_file" };
		if (stats.size > LOGIC_MEMORY_SCAN_DEFAULTS.maxHashBytes) {
			return { status: "unreadable", reason: "file_too_large_for_hash" };
		}
		const buffer = readFileSync(cursor) as Buffer;
		if (!Buffer.isBuffer(buffer)) return { status: "unreadable", reason: "read_failed" };
		const sha256 = `sha256:${sha256Hex(buffer)}`;
		const mtimeMs = stats.mtimeMs;
		if (expectedSha256 !== undefined && expectedSha256 !== sha256) {
			return { status: "stale", reason: "hash_mismatch", sha256, mtimeMs };
		}
		if (manualMtimeMs !== null && mtimeMs > manualMtimeMs) {
			return { status: "stale", reason: "mtime_newer_than_manual", sha256, mtimeMs };
		}
		return { status: "exists", sha256, mtimeMs };
	} catch {
		return { status: "unreadable", reason: "read_failed" };
	}
}

function classifyEntryCandidate(relativePath: string): boolean {
	const lower = relativePath.toLowerCase();
	if (/\.(?:sh|bash|py|js|ts|pl|ipynb|jl|r|f|f90|f95|f03|f08|for|ftn|c|cc|cpp|cxx|h|hpp|hh)$/.test(lower)) return true;
	if (/(^|\/)(?:makefile|gnumakefile|cmakelists\.txt)$/.test(lower)) return true;
	if (/\.(?:ya?ml|toml|ini|cfg|conf|param|params|tpl)$/.test(lower)) return true;
	if (/(^|\/)templates?\/[^/]+$/.test(lower)) return true;
	if (/(^|\/)(?:params?|configs?)(?:\/|\.|$)/.test(lower)) return true;
	return false;
}

function disabledFacts(computeDir: string, warnings: string[]): LogicMemoryFacts {
	return {
		available: false,
		disabled: true,
		computeDir,
		manualExists: false,
		referencedPaths: [],
		existingPaths: [],
		missingPaths: [],
		stalePaths: [],
		pathStatus: [],
		observedEntryCandidates: [],
		warnings,
		knowledgeGaps: [],
		truncated: false,
		partial: false,
	};
}

/**
 * Optional bounded helper: report advisory facts about an explicit compute directory
 * (referenced paths exist/stale, observed entry candidates, knowledge gaps). It never
 * validates/rewrites a manual and never rejects free-form content.
 */
export function scanLogicMemoryFacts(computeDir: unknown, options: LogicMemoryScanOptions = {}): LogicMemoryFacts {
	const resolved = resolveExistingDir(computeDir, "computeDir");
	if (options.disabled === true) {
		return disabledFacts(resolved, [
			"optional scanner disabled; LOGIC-MEMORY.md remains readable/updatable without scan facts",
		]);
	}
	const limits = {
		maxFiles:
			typeof options.maxFiles === "number" && options.maxFiles > 0
				? Math.floor(options.maxFiles)
				: LOGIC_MEMORY_SCAN_DEFAULTS.maxFiles,
		maxDepth:
			typeof options.maxDepth === "number" && options.maxDepth >= 0
				? Math.floor(options.maxDepth)
				: LOGIC_MEMORY_SCAN_DEFAULTS.maxDepth,
	};
	const warnings: string[] = [];
	const knowledgeGaps: LogicMemoryKnowledgeGap[] = [];
	let manualExists = false;
	let referencedPaths: string[] = [];
	const existingPaths: string[] = [];
	const missingPaths: string[] = [];
	const stalePaths: string[] = [];
	const pathStatus: LogicMemoryPathStatus[] = [];
	let observedEntryCandidates: string[] = [];
	let truncated = false;
	let manualMtimeMs: number | null = null;

	try {
		const manual = inspectManual(resolved);
		manualExists = manual.exists;
		if (manual.exists && manual.content !== null) {
			try {
				manualMtimeMs = lstatSync(manual.targetPath).mtimeMs;
			} catch {
				manualMtimeMs = null;
			}
			referencedPaths = extractReferencedPaths(manual.content);
			const expectedHashes = extractReferencedHashes(manual.content);
			for (const relative of referencedPaths) {
				const expectedSha = expectedHashes.get(relative);
				const inspected = inspectReferencedPath(resolved, relative, manualMtimeMs, expectedSha);
				if (inspected.status === "exists") {
					existingPaths.push(relative);
					pathStatus.push({
						path: relative,
						status: "exists",
						...(inspected.sha256 !== undefined ? { sha256: inspected.sha256 } : {}),
						...(inspected.mtimeMs !== undefined ? { mtimeMs: inspected.mtimeMs } : {}),
						...(manualMtimeMs !== null ? { manualMtimeMs } : {}),
						...(expectedSha !== undefined ? { expectedSha256: expectedSha } : {}),
					});
				} else if (inspected.status === "missing") {
					missingPaths.push(relative);
					pathStatus.push({
						path: relative,
						status: "missing",
						...(inspected.reason !== undefined ? { reason: inspected.reason } : {}),
					});
				} else if (inspected.status === "stale") {
					existingPaths.push(relative);
					stalePaths.push(relative);
					pathStatus.push({
						path: relative,
						status: "stale",
						...(inspected.reason !== undefined ? { reason: inspected.reason } : {}),
						...(inspected.sha256 !== undefined ? { sha256: inspected.sha256 } : {}),
						...(inspected.mtimeMs !== undefined ? { mtimeMs: inspected.mtimeMs } : {}),
						...(manualMtimeMs !== null ? { manualMtimeMs } : {}),
						...(expectedSha !== undefined ? { expectedSha256: expectedSha } : {}),
					});
					addBoundedWarning(
						warnings,
						`referenced path looks stale (${inspected.reason ?? "changed"}): ${relative} (manual may be stale; propose a local update, do not auto-rewrite)`,
					);
					knowledgeGaps.push({
						code: "LOGIC_MEMORY_STALE_PATH",
						message: `manual may be stale for referenced path (${inspected.reason ?? "changed"}): ${relative}`,
						path: relative,
					});
				} else {
					pathStatus.push({
						path: relative,
						status: "unreadable",
						...(inspected.reason !== undefined ? { reason: inspected.reason } : {}),
					});
					existingPaths.push(relative);
					addBoundedWarning(
						warnings,
						`referenced path could not be inspected (${inspected.reason ?? "unreadable"}): ${relative}`,
					);
					knowledgeGaps.push({
						code: "LOGIC_MEMORY_STALE_PATH",
						message: `manual references an uninspectable path (${inspected.reason ?? "unreadable"}): ${relative}`,
						path: relative,
					});
				}
			}
			for (const missing of missingPaths) {
				addBoundedWarning(
					warnings,
					`referenced path not found: ${missing} (manual may be stale; propose a local update, do not auto-rewrite)`,
				);
				knowledgeGaps.push({
					code: "LOGIC_MEMORY_STALE_PATH",
					message: `manual references a path that is missing in the current compute tree: ${missing}`,
					path: missing,
				});
			}
		} else {
			addBoundedWarning(
				warnings,
				"LOGIC-MEMORY.md is missing; identify real entry/danger points and propose a short draft only after user confirmation",
			);
			knowledgeGaps.push({
				code: "LOGIC_MEMORY_MISSING",
				message: "LOGIC-MEMORY.md is missing for this compute tree; propose a draft after user confirmation",
			});
		}
	} catch (error) {
		addBoundedWarning(
			warnings,
			`optional scan could not read LOGIC-MEMORY.md: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	const visitedDirs = { value: 0 };
	const visitedEntries = { value: 0 };
	const files: string[] = [];
	const walk = (absoluteDir: string, relativeDir: string, depth: number): void => {
		if (truncated) return;
		if (depth > limits.maxDepth) {
			truncated = true;
			addBoundedWarning(warnings, `scan depth limit ${limits.maxDepth} reached`);
			return;
		}
		visitedDirs.value += 1;
		if (visitedDirs.value > LOGIC_MEMORY_SCAN_DEFAULTS.maxDirectories) {
			truncated = true;
			addBoundedWarning(warnings, "scan directory limit reached");
			return;
		}
		let entries: readonly { readonly name: string }[];
		try {
			entries = readdirSync(absoluteDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		} catch {
			addBoundedWarning(warnings, `unreadable directory skipped: ${relativeDir || "."}`);
			return;
		}
		for (const entry of entries) {
			if (truncated) return;
			visitedEntries.value += 1;
			if (visitedEntries.value > LOGIC_MEMORY_SCAN_DEFAULTS.maxVisitedEntries) {
				truncated = true;
				addBoundedWarning(warnings, "scan entry limit reached");
				return;
			}
			const name = entry.name;
			if (name === LOGIC_MEMORY_BACKUP_DIR || name === ".git" || name === "node_modules") continue;
			const childRelative = relativeDir.length > 0 ? `${relativeDir}/${name}` : name;
			if (childRelative.length > LOGIC_MEMORY_SCAN_DEFAULTS.maxPathChars) continue;
			if (/[\u0000-\u001f\u007f\\]/.test(childRelative)) continue;
			const childAbsolute = join(absoluteDir, name);
			let stats: Stats;
			try {
				stats = lstatSync(childAbsolute);
			} catch {
				addBoundedWarning(warnings, `unreadable entry skipped: ${childRelative}`);
				continue;
			}
			if (stats.isSymbolicLink()) continue;
			if (stats.isDirectory()) {
				walk(childAbsolute, childRelative, depth + 1);
				continue;
			}
			if (!stats.isFile()) continue;
			if (files.length >= limits.maxFiles) {
				truncated = true;
				addBoundedWarning(warnings, `scan file limit ${limits.maxFiles} reached`);
				return;
			}
			if (name === LOGIC_MEMORY_FILENAME && relativeDir.length === 0) continue;
			files.push(childRelative);
		}
	};
	walk(resolved, "", 0);
	files.sort();
	observedEntryCandidates = files
		.filter(classifyEntryCandidate)
		.slice(0, LOGIC_MEMORY_SCAN_DEFAULTS.maxEntryCandidates);

	if (manualExists && referencedPaths.length === 0) {
		const hint =
			observedEntryCandidates.length > 0
				? `; observed entry candidates: ${observedEntryCandidates.slice(0, 5).join(", ")}`
				: "";
		knowledgeGaps.push({
			code: "LOGIC_MEMORY_KNOWLEDGE_GAP",
			message: `manual names no concrete entry path/command; format completeness is not knowledge completeness; verify the real entry${hint} and propose a local update after user confirmation`,
		});
		addBoundedWarning(
			warnings,
			`manual has no concrete entry path/command; inspect the real compute tree and report the gap${hint}`,
		);
	}
	if (truncated) addBoundedWarning(warnings, "bounded scan was truncated; facts are partial");

	return {
		available: true,
		disabled: false,
		computeDir: resolved,
		manualExists,
		referencedPaths,
		existingPaths,
		missingPaths,
		stalePaths,
		pathStatus,
		observedEntryCandidates,
		warnings,
		knowledgeGaps,
		truncated,
		partial: truncated,
	};
}

/** Read LOGIC-MEMORY.md from an explicit absolute computeDir; missing is not an error. */
export function readLogicMemory(computeDir: unknown, options: LogicMemoryReadOptions = {}): LogicMemoryReadResult {
	const resolved = resolveExistingDir(computeDir, "computeDir");
	const manual = inspectManual(resolved);
	const warnings: string[] = [];
	let facts: LogicMemoryFacts | undefined;
	let knowledgeGaps: readonly LogicMemoryKnowledgeGap[] | undefined;
	if (options.scan !== false && options.scannerDisabled !== true) {
		try {
			facts = scanLogicMemoryFacts(resolved);
			warnings.push(...facts.warnings);
			knowledgeGaps = facts.knowledgeGaps;
		} catch (error) {
			warnings.push(
				`optional logic-memory scan unavailable: ${error instanceof Error ? error.message : String(error)}; read remains available`,
			);
		}
	}
	const guidance = manual.exists
		? []
		: [
				`LOGIC-MEMORY.md is missing in ${resolved}; report the memory gap, inspect the real entry points and propose a short draft only after user confirmation (never auto-generate).`,
			];
	return {
		computeDir: resolved,
		path: manual.targetPath,
		targetPath: manual.targetPath,
		exists: manual.exists,
		content: manual.content,
		chars: manual.content?.length ?? 0,
		hash: manual.hash,
		guidance,
		warnings,
		...(facts ? { facts, knowledgeGaps: knowledgeGaps ?? [] } : {}),
	};
}

function normalizeReplaceObject(raw: unknown): { find: string; replace: string; all: boolean } | null {
	if (!isPlainRecord(raw)) return null;
	const find =
		typeof raw.find === "string"
			? raw.find
			: typeof raw.from === "string"
				? raw.from
				: typeof raw.oldText === "string"
					? raw.oldText
					: undefined;
	const replace =
		typeof raw.replace === "string"
			? raw.replace
			: typeof raw.to === "string"
				? raw.to
				: typeof raw.newText === "string"
					? raw.newText
					: undefined;
	if (find === undefined || replace === undefined) return null;
	return { find, replace, all: raw.all === true };
}

function normalizeUpdateInput(input: unknown): {
	mode: "append" | "content" | "replace";
	appendText?: string;
	content?: string;
	replace?: { find: string; replace: string; all: boolean };
	hasExpectedBaseHash: boolean;
	expectedBaseHash?: string | null;
} {
	if (!isPlainRecord(input)) {
		throw new WorkflowOperationError("INVALID_INPUT", "logic-memory update input must be an object");
	}
	const hasAppend = input.appendText !== undefined;
	const hasContent = input.content !== undefined;
	const hasReplace = input.replaceText !== undefined;
	const modes = [hasAppend, hasContent, hasReplace].filter(Boolean).length;
	if (modes !== 1) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"logic-memory update requires exactly one of appendText, replaceText or content",
		);
	}
	let hasExpectedBaseHash = false;
	let expectedBaseHash: string | null | undefined;
	if ("expectedBaseHash" in input && input.expectedBaseHash !== undefined) {
		if (input.expectedBaseHash !== null && typeof input.expectedBaseHash !== "string") {
			throw new WorkflowOperationError("INVALID_INPUT", "expectedBaseHash must be a hash string or null");
		}
		hasExpectedBaseHash = true;
		expectedBaseHash = input.expectedBaseHash;
	}
	if (hasAppend) {
		if (typeof input.appendText !== "string") {
			throw new WorkflowOperationError("INVALID_INPUT", "appendText must be a string");
		}
		return {
			mode: "append",
			appendText: input.appendText,
			hasExpectedBaseHash,
			...(hasExpectedBaseHash ? { expectedBaseHash } : {}),
		};
	}
	if (hasContent) {
		if (typeof input.content !== "string") {
			throw new WorkflowOperationError("INVALID_INPUT", "content must be a string");
		}
		return {
			mode: "content",
			content: input.content,
			hasExpectedBaseHash,
			...(hasExpectedBaseHash ? { expectedBaseHash } : {}),
		};
	}
	if (typeof input.replaceText === "string") {
		return {
			mode: "content",
			content: input.replaceText,
			hasExpectedBaseHash,
			...(hasExpectedBaseHash ? { expectedBaseHash } : {}),
		};
	}
	const replace = normalizeReplaceObject(input.replaceText);
	if (!replace) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"replaceText must be a string or object with find/replace (or from/to / oldText/newText)",
		);
	}
	if (replace.find.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "replaceText.find must be non-empty");
	}
	validateText(replace.find, "replaceText.find");
	validateText(replace.replace, "replaceText.replace");
	return {
		mode: "replace",
		replace,
		hasExpectedBaseHash,
		...(hasExpectedBaseHash ? { expectedBaseHash } : {}),
	};
}

function appendBlock(existing: string | null, blockInput: string): string {
	const block = ensureWritableContent(blockInput, "appendText");
	if (existing === null) {
		return block.endsWith("\n") ? block : `${block}\n`;
	}
	let separator = "";
	if (existing.length > 0) {
		if (!existing.endsWith("\n")) separator = "\n\n";
		else if (!existing.endsWith("\n\n")) separator = "\n";
	}
	return `${existing}${separator}${block}${block.endsWith("\n") ? "" : "\n"}`;
}

function applyReplace(existing: string | null, replace: { find: string; replace: string; all: boolean }): string {
	if (existing === null) {
		throw new WorkflowOperationError("INVALID_INPUT", "replaceText requires an existing LOGIC-MEMORY.md");
	}
	const occurrences = existing.split(replace.find).length - 1;
	if (occurrences === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "replaceText target not found in LOGIC-MEMORY.md");
	}
	if (occurrences > 1 && !replace.all) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"replaceText target is not unique; include more context or set all=true",
			{ occurrences },
		);
	}
	const next = replace.all
		? existing.split(replace.find).join(replace.replace)
		: (() => {
				const index = existing.indexOf(replace.find);
				return `${existing.slice(0, index)}${replace.replace}${existing.slice(index + replace.find.length)}`;
			})();
	return ensureWritableContent(next, "updated LOGIC-MEMORY.md");
}

function previewDigestFor(input: {
	readonly computeDir: string;
	readonly targetPath: string;
	readonly baseStateHash: string | null;
	readonly beforeHash: string | null;
	readonly afterHash: string;
	readonly changed: boolean;
}): string {
	return `sha256:${sha256Hex(
		stableStringify({
			kind: "logic-memory.update.preview-v1",
			computeDir: input.computeDir,
			targetPath: input.targetPath,
			baseStateHash: input.baseStateHash,
			beforeHash: input.beforeHash,
			afterHash: input.afterHash,
			changed: input.changed,
		}),
	)}`;
}

/** Build a non-writing preview of a local/explicit LOGIC-MEMORY.md update. */
export function previewLogicMemoryUpdate(
	computeDir: unknown,
	input: LogicMemoryUpdateInput,
	options: LogicMemoryPreviewOptions = {},
): LogicMemoryPreview {
	const resolved = resolveExistingDir(computeDir, "computeDir");
	const normalized = normalizeUpdateInput(input);
	const manual = inspectManual(resolved);
	const currentHash = manual.exists ? manual.hash : null;
	if (normalized.hasExpectedBaseHash && (normalized.expectedBaseHash ?? null) !== (currentHash ?? null)) {
		throw new WorkflowOperationError(
			"CONFLICT",
			"LOGIC-MEMORY.md base hash does not match expectedBaseHash; refusing update",
			{ expectedBaseHash: normalized.expectedBaseHash ?? null, currentHash },
		);
	}
	let nextContent: string;
	if (normalized.mode === "append") {
		nextContent = appendBlock(manual.content, normalized.appendText ?? "");
	} else if (normalized.mode === "content") {
		nextContent = ensureWritableContent(normalized.content ?? "", "content");
	} else {
		if (!normalized.replace) {
			throw new WorkflowOperationError("INVALID_INPUT", "replaceText input is malformed");
		}
		nextContent = applyReplace(manual.content, normalized.replace);
	}
	nextContent = ensureWritableContent(nextContent, "updated LOGIC-MEMORY.md");
	const afterHash = hashLogicMemoryContent(nextContent);
	const beforeHash = currentHash;
	const changed = manual.content !== nextContent;
	const baseStateHash = beforeHash;
	const targetPath = manual.targetPath;
	const warnings: string[] = [];
	let facts: LogicMemoryFacts | undefined;
	let knowledgeGaps: readonly LogicMemoryKnowledgeGap[] = [];
	if (options.scan !== false && options.scannerDisabled !== true) {
		try {
			facts = scanLogicMemoryFacts(resolved);
			warnings.push(...facts.warnings);
			knowledgeGaps = facts.knowledgeGaps;
		} catch (error) {
			warnings.push(
				`optional logic-memory scan unavailable: ${error instanceof Error ? error.message : String(error)}; preview remains available`,
			);
		}
	}
	if (!manual.exists) {
		warnings.push(`${targetPath} does not exist; apply will create it only after explicit confirmation`);
	} else if (!changed) {
		warnings.push(`${targetPath} content is unchanged`);
	}
	const changeSummary = !changed
		? `No changes to ${targetPath}`
		: manual.exists
			? `Update ${targetPath}: ${manual.content?.length ?? 0} -> ${nextContent.length} chars (${normalized.mode})`
			: `Create ${targetPath}: ${nextContent.length} chars (${normalized.mode})`;
	return {
		previewDigest: previewDigestFor({
			computeDir: resolved,
			targetPath,
			baseStateHash,
			beforeHash,
			afterHash,
			changed,
		}),
		baseStateHash,
		beforeHash,
		afterHash,
		computeDir: resolved,
		targetPath,
		content: nextContent,
		chars: nextContent.length,
		exists: manual.exists,
		changed,
		changeSummary,
		warnings,
		knowledgeGaps,
		...(facts ? { facts } : {}),
	};
}

function assertConfirmBinding(confirm: unknown): ConfirmBinding {
	if (!isPlainRecord(confirm)) {
		throw new WorkflowOperationError("CONFIRM_REQUIRED", "explicit confirmation binding is required");
	}
	if (
		typeof confirm.previewDigest !== "string" ||
		confirm.previewDigest.length === 0 ||
		!("baseStateHash" in confirm) ||
		(confirm.baseStateHash !== null && typeof confirm.baseStateHash !== "string")
	) {
		throw new WorkflowOperationError("CONFIRM_REQUIRED", "confirmation binding is malformed");
	}
	return {
		previewDigest: confirm.previewDigest,
		baseStateHash: confirm.baseStateHash as string | null,
	};
}

function assertApplyActor(actor: unknown): WorkflowActor | undefined {
	if (actor === undefined) return undefined;
	if (!isWorkflowActor(actor)) {
		throw new WorkflowOperationError("INVALID_INPUT", "invalid workflow actor (fail-closed)", { field: "actor" });
	}
	if (actor.kind === "ai") {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"logic-memory apply requires a user or owner actor; ai is not allowed",
		);
	}
	return actor;
}

function resolveClockNow(clock: unknown): string {
	if (clock === undefined) return new Date().toISOString();
	if (!isPlainRecord(clock) || typeof clock.now !== "function") {
		throw new WorkflowOperationError("INVALID_INPUT", "clock must provide now()");
	}
	const now = (clock as unknown as ClockPort).now();
	if (typeof now !== "string" || Number.isNaN(Date.parse(now))) {
		throw new WorkflowOperationError("INVALID_INPUT", "clock returned invalid ISO timestamp");
	}
	return now;
}

function safeTimestamp(value: string): string {
	return (
		value
			.replace(/[^0-9A-Za-z_-]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 48) || "unknown-time"
	);
}

function fsyncDirectoryBestEffort(dirPath: string): void {
	try {
		const fd = openSync(dirPath, "r");
		try {
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	} catch {
		// best-effort only
	}
}

function writeTempFile(computeDir: string, content: string): string {
	const tempPath = join(computeDir, `.${LOGIC_MEMORY_FILENAME}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
	const fd = openSync(tempPath, "wx", 0o600);
	try {
		writeSync(fd, Buffer.from(content, "utf8"));
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	return tempPath;
}

function unlinkIfExists(path: string): void {
	try {
		if (existsSync(path)) unlinkSync(path);
	} catch {
		// best-effort cleanup
	}
}

function removeEmptyDirIfCreated(dirPath: string, created: boolean): void {
	if (!created) return;
	try {
		if (readdirSync(dirPath).length === 0) rmdirSync(dirPath);
	} catch {
		// best-effort cleanup
	}
}

function ensureBackupDir(computeDir: string): { dir: string; created: boolean } {
	const dir = join(computeDir, LOGIC_MEMORY_BACKUP_DIR);
	let lst: Stats | undefined;
	try {
		lst = lstatSync(dir);
	} catch (error) {
		if (!isMissingError(error)) {
			throw new WorkflowOperationError(
				"IO_FAILED",
				`backup directory could not be inspected: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	if (!lst) {
		mkdirSync(dir, { mode: 0o700 });
		return { dir, created: true };
	}
	if (lst.isSymbolicLink()) {
		throw new WorkflowOperationError("PATH_DENIED", "backup directory must not be a symlink", { path: dir });
	}
	if (!lst.isDirectory()) {
		throw new WorkflowOperationError("PATH_DENIED", "backup path must be a directory", { path: dir });
	}
	const real = realpathSync(dir);
	if (!isWithinRoot(computeDir, real)) {
		throw new WorkflowOperationError("PATH_DENIED", "backup directory escapes computeDir", { path: dir });
	}
	return { dir, created: false };
}

function writeBackupFile(
	backupDir: string,
	computeDir: string,
	content: string,
	nowIso: string,
	beforeHash: string,
): string {
	const stamp = safeTimestamp(nowIso);
	const hashPart = beforeHash.startsWith("sha256:") ? beforeHash.slice(7, 15) : "missing";
	let attempt = 0;
	while (attempt < 5) {
		const suffix = randomBytes(4).toString("hex");
		const name = `${LOGIC_MEMORY_FILENAME}.${stamp}.${hashPart}.${suffix}.bak`;
		const full = join(backupDir, name);
		if (!isWithinRoot(computeDir, full)) {
			throw new WorkflowOperationError("PATH_DENIED", "backup target escapes computeDir");
		}
		try {
			const fd = openSync(full, "wx", 0o600);
			try {
				writeSync(fd, Buffer.from(content, "utf8"));
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
			return full;
		} catch (error) {
			if ((error as NodeJS.ErrnoException | undefined)?.code === "EEXIST") {
				attempt += 1;
				continue;
			}
			throw new WorkflowOperationError(
				"IO_FAILED",
				`backup write failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	throw new WorkflowOperationError("IO_FAILED", "backup write failed after repeated name collisions");
}

function restoreOriginalContent(computeDir: string, targetPath: string, original: string | null): void {
	if (original === null) {
		unlinkIfExists(targetPath);
		return;
	}
	const tempPath = writeTempFile(computeDir, original);
	try {
		renameSync(tempPath, targetPath);
		fsyncDirectoryBestEffort(computeDir);
	} catch (error) {
		unlinkIfExists(tempPath);
		throw error;
	}
	const readback = readFileSync(targetPath, "utf8");
	if (readback !== original) {
		throw new WorkflowOperationError("IO_FAILED", "rollback readback mismatch while restoring LOGIC-MEMORY.md");
	}
}

/**
 * Apply a previously confirmed LOGIC-MEMORY.md preview. Writes are atomic, backed up inside
 * computeDir, read back, and rolled back/cleaned on failure. Confirm binding and current file
 * hash are both checked (stale preview / external modification -> CONFLICT, zero write).
 */
export function applyLogicMemoryUpdate(
	preview: LogicMemoryPreview,
	confirm: ConfirmBinding,
	actor?: WorkflowActor,
	options: LogicMemoryApplyOptions = {},
): LogicMemoryApplyResult {
	if (!isPlainRecord(preview)) {
		throw new WorkflowOperationError("INVALID_INPUT", "preview must be an object");
	}
	const checkedActor = assertApplyActor(actor);
	const nowIso = resolveClockNow(options.clock);
	const binding = assertConfirmBinding(confirm);
	if (typeof preview.computeDir !== "string" || typeof preview.targetPath !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", "preview is missing computeDir/targetPath");
	}
	const resolved = resolveExistingDir(preview.computeDir, "preview.computeDir");
	const expectedTarget = join(resolved, LOGIC_MEMORY_FILENAME);
	if (preview.targetPath !== expectedTarget) {
		throw new WorkflowOperationError("INVALID_INPUT", "preview.targetPath does not match computeDir");
	}
	const content = ensureWritableContent(preview.content, "preview.content");
	if (typeof preview.afterHash !== "string" || !HASH_PATTERN.test(preview.afterHash)) {
		throw new WorkflowOperationError("INVALID_INPUT", "preview.afterHash is malformed");
	}
	if (hashLogicMemoryContent(content) !== preview.afterHash) {
		throw new WorkflowOperationError("CONFLICT", "preview content does not match afterHash", {
			expectedAfterHash: preview.afterHash,
		});
	}
	const beforeHash = preview.beforeHash ?? null;
	if ((preview.baseStateHash ?? null) !== beforeHash) {
		throw new WorkflowOperationError("INVALID_INPUT", "preview baseStateHash/beforeHash mismatch");
	}
	const recomputedDigest = previewDigestFor({
		computeDir: resolved,
		targetPath: expectedTarget,
		baseStateHash: preview.baseStateHash ?? null,
		beforeHash,
		afterHash: preview.afterHash,
		changed: preview.changed === true,
	});
	if (preview.previewDigest !== recomputedDigest) {
		throw new WorkflowOperationError("CONFLICT", "previewDigest does not match preview content");
	}
	if (binding.previewDigest !== preview.previewDigest) {
		throw new WorkflowOperationError("CONFLICT", "confirmation previewDigest does not match preview");
	}
	if ((binding.baseStateHash ?? null) !== (preview.baseStateHash ?? null)) {
		throw new WorkflowOperationError("CONFLICT", "confirmation baseStateHash does not match preview");
	}
	const manual = inspectManual(resolved);
	const currentHash = manual.exists ? manual.hash : null;
	if ((currentHash ?? null) !== (preview.baseStateHash ?? null)) {
		throw new WorkflowOperationError("CONFLICT", "LOGIC-MEMORY.md changed since preview; refusing to overwrite", {
			baseStateHash: preview.baseStateHash ?? null,
			currentHash,
		});
	}
	const changed = manual.content !== content;
	if (!changed) {
		return {
			applied: false,
			changed: false,
			computeDir: resolved,
			targetPath: expectedTarget,
			beforeHash: currentHash,
			afterHash: preview.afterHash,
			hash: preview.afterHash,
			chars: content.length,
			backupPath: null,
			backupRelativePath: null,
			appliedAt: nowIso,
			...(checkedActor ? { actor: checkedActor } : {}),
			warnings: ["LOGIC-MEMORY.md already matches the confirmed content; no write performed"],
		};
	}

	let backupPath: string | null = null;
	let backupDir: { dir: string; created: boolean } | null = null;
	let tempPath: string | null = null;
	let renamed = false;
	const originalContent = manual.exists ? manual.content : null;
	try {
		if (manual.exists) {
			backupDir = ensureBackupDir(resolved);
			backupPath = writeBackupFile(
				backupDir.dir,
				resolved,
				originalContent ?? "",
				nowIso,
				preview.baseStateHash ?? hashLogicMemoryContent(originalContent ?? ""),
			);
		}
		if (options.fault === "afterBackup") {
			throw new WorkflowOperationError("IO_FAILED", "injected fault afterBackup");
		}
		tempPath = writeTempFile(resolved, content);
		if (options.fault === "afterTempWrite") {
			throw new WorkflowOperationError("IO_FAILED", "injected fault afterTempWrite");
		}
		const recheck = inspectManual(resolved);
		const recheckHash = recheck.exists ? recheck.hash : null;
		if (recheckHash !== (preview.baseStateHash ?? null)) {
			throw new WorkflowOperationError("CONFLICT", "LOGIC-MEMORY.md changed during apply; refusing write");
		}
		renameSync(tempPath, expectedTarget);
		tempPath = null;
		renamed = true;
		fsyncDirectoryBestEffort(resolved);
		if (options.fault === "afterRename") {
			throw new WorkflowOperationError("IO_FAILED", "injected fault afterRename");
		}
		const readback = readFileSync(expectedTarget, "utf8");
		if (readback !== content || hashLogicMemoryContent(readback) !== preview.afterHash) {
			throw new WorkflowOperationError("IO_FAILED", "LOGIC-MEMORY.md readback verification failed");
		}
	} catch (error) {
		if (tempPath !== null) unlinkIfExists(tempPath);
		let restored = false;
		if (renamed) {
			try {
				restoreOriginalContent(resolved, expectedTarget, originalContent);
				restored = true;
			} catch (restoreError) {
				const detail = restoreError instanceof Error ? restoreError.message : String(restoreError);
				throw new WorkflowOperationError(
					"IO_FAILED",
					`LOGIC-MEMORY.md update failed and rollback also failed: ${detail}`,
					{ originalError: error instanceof Error ? error.message : String(error) },
				);
			}
		}
		if (backupPath !== null) unlinkIfExists(backupPath);
		if (backupDir !== null) removeEmptyDirIfCreated(backupDir.dir, backupDir.created);
		if (
			error instanceof WorkflowOperationError &&
			error.code === "CONFLICT" &&
			!renamed &&
			error.message.includes("during apply")
		) {
			throw error;
		}
		throw new WorkflowOperationError(
			"IO_FAILED",
			`LOGIC-MEMORY.md update failed; original preserved: ${error instanceof Error ? error.message : String(error)}`,
			{ restored, originalPresent: originalContent !== null },
		);
	}

	const backupRelativePath =
		backupPath !== null && isWithinRoot(resolved, backupPath)
			? backupPath.slice(resolved.length).replace(/^[/\\]+/, "")
			: null;
	return {
		applied: true,
		changed: true,
		computeDir: resolved,
		targetPath: expectedTarget,
		beforeHash: preview.baseStateHash ?? null,
		afterHash: preview.afterHash,
		hash: preview.afterHash,
		chars: content.length,
		backupPath,
		backupRelativePath,
		appliedAt: nowIso,
		...(checkedActor ? { actor: checkedActor } : {}),
		warnings: [],
	};
}
