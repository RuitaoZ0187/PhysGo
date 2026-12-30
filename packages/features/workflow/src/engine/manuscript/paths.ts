// Manuscript/TeX path containment and read/write primitives.
//
// All manuscript paths are project-root-relative POSIX paths. Writes are limited
// to `project/...` or the current phase `work/...` directory; protected paths
// (state/references/records/guides/control files/dot directories) are denied.
// Any symlink component is rejected fail-closed.

import { join, sep } from "node:path";
import type { ClockPort } from "../contracts/ports.ts";
import { WorkflowOperationError } from "../contracts/ports.ts";
import {
	type Dirent,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmdirSync,
	type Stats,
	statSync,
} from "../files.ts";

import { findPhaseDirectory, validatePhaseId } from "../phase/index.ts";

import {
	canonicalJson,
	resolveStoragePaths,
	type StoragePaths,
	sanitizeRelativePath,
	sha256Hex,
	writeFileAtomic,
} from "../storage/index.ts";

import { PROJECT_BIB_PATH } from "./constants.ts";

export const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

export interface ManuscriptContext {
	/** Explicit workflow project root (contains state/, references/, project/). */
	readonly projectRoot: string;
	readonly storage: StoragePaths;
	readonly clock: ClockPort;
}

export interface FileFingerprint {
	readonly path: string;
	readonly exists: boolean;
	readonly sha256: string | null;
	readonly bytes: number;
}

export interface ResolvedContainedPath {
	readonly relativePath: string;
	readonly absolutePath: string;
	readonly rootReal: string;
	readonly exists: boolean;
}

export interface TargetPathOptions {
	readonly phaseId?: string;
	readonly allowedExtensions?: readonly string[];
	readonly allowRefBib?: boolean;
	readonly allowBackup?: boolean;
	readonly allowBuild?: boolean;
	readonly allowFigures?: boolean;
	readonly allowTranslation?: boolean;
	readonly allowMainPdf?: boolean;
}

export function createManuscriptContext(projectRoot: string, clock: ClockPort): ManuscriptContext {
	if (typeof projectRoot !== "string" || projectRoot.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is required for manuscript operations");
	}
	const storage = resolveStoragePaths(projectRoot);
	if (!existsSync(storage.projectRoot)) {
		throw new WorkflowOperationError("NOT_FOUND", "workflow project root does not exist");
	}
	let stat: ReturnType<typeof statSync>;
	try {
		stat = statSync(storage.projectRoot);
	} catch (error) {
		throw new WorkflowOperationError(
			"NOT_FOUND",
			`workflow project root is not accessible: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!stat.isDirectory()) {
		throw new WorkflowOperationError("NOT_FOUND", "workflow project root is not a directory");
	}
	return { projectRoot: storage.projectRoot, storage, clock };
}

export function isWithinRoot(rootReal: string, candidate: string): boolean {
	return candidate === rootReal || candidate.startsWith(`${rootReal}${sep}`);
}

export function normalizeManuscriptRelativePath(raw: unknown, field = "path"): string {
	if (typeof raw !== "string" || raw.length === 0) {
		throw new WorkflowOperationError("PATH_DENIED", `${field} must be a non-empty project-relative path`, {
			field,
			reason: "invalid_path",
		});
	}
	if (raw.length > 500) {
		throw new WorkflowOperationError("PATH_DENIED", `${field} exceeds 500 characters`, {
			field,
			reason: "path_too_long",
		});
	}
	if (raw.includes("\u0000") || CONTROL_CHAR_PATTERN.test(raw)) {
		throw new WorkflowOperationError("PATH_DENIED", `${field} contains forbidden control characters`, {
			field,
			reason: "control_char_in_path",
		});
	}
	if (raw.startsWith("~")) {
		throw new WorkflowOperationError("PATH_DENIED", `${field} must be project-relative, not home-relative`, {
			field,
			reason: "home_path_not_allowed",
		});
	}
	if (raw.includes("\\")) {
		throw new WorkflowOperationError("PATH_DENIED", `${field} must use POSIX separators`, {
			field,
			reason: "backslash_in_path",
		});
	}
	if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw) || raw.includes("://")) {
		throw new WorkflowOperationError("PATH_DENIED", `${field} must be a relative path inside the project`, {
			field,
			reason: "absolute_or_url_path",
		});
	}
	let normalized: string;
	try {
		normalized = sanitizeRelativePath(raw);
	} catch (error) {
		if (error instanceof WorkflowOperationError) throw error;
		throw new WorkflowOperationError("PATH_DENIED", `${field} is not a safe relative path`, { field });
	}
	const segments = normalized.split("/");
	if (segments.some((segment) => segment.startsWith("."))) {
		throw new WorkflowOperationError("PATH_DENIED", `${field} must not contain hidden/dot path segments`, {
			field,
			path: normalized,
			reason: "dot_segment_not_allowed",
		});
	}
	return normalized;
}

function rootReal(ctx: ManuscriptContext): string {
	try {
		const real = realpathSync(ctx.storage.projectRoot);
		const stat = lstatSync(real);
		if (!stat.isDirectory()) {
			throw new WorkflowOperationError("NOT_FOUND", "workflow project root is not a directory");
		}
		return real;
	} catch (error) {
		if (error instanceof WorkflowOperationError) throw error;
		throw new WorkflowOperationError("NOT_FOUND", "workflow project root is not readable");
	}
}

function lstatOrNull(absolutePath: string): Stats | null {
	try {
		return lstatSync(absolutePath);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") return null;
		throw new WorkflowOperationError(
			"IO_FAILED",
			`failed to inspect path: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/**
 * Walk every existing path component with lstat; reject symlinks anywhere.
 * When `allowMissing` is set, missing components are resolved syntactically
 * under the verified real root (no symlink may exist in the missing tail).
 */
export function resolveContainedPath(
	ctx: ManuscriptContext,
	relativePath: string,
	options: {
		readonly allowMissing?: boolean;
		readonly expect?: "file" | "dir" | "any";
		readonly field?: string;
	} = {},
): ResolvedContainedPath {
	const relative = normalizeManuscriptRelativePath(relativePath, options.field ?? "path");
	const root = rootReal(ctx);
	let cursor = root;
	const segments = relative.split("/");
	for (let index = 0; index < segments.length; index += 1) {
		const segment = segments[index];
		const next = join(cursor, segment);
		if (!isWithinRoot(root, next)) {
			throw new WorkflowOperationError("PATH_DENIED", "path escapes the workflow project root", {
				path: relative,
				reason: "outside_root",
			});
		}
		const stats = lstatOrNull(next);
		const isLast = index === segments.length - 1;
		if (stats === null) {
			if (!options.allowMissing) {
				throw new WorkflowOperationError("NOT_FOUND", `path does not exist: ${relative}`, { path: relative });
			}
			const synthetic = join(root, ...segments);
			if (!isWithinRoot(root, synthetic)) {
				throw new WorkflowOperationError("PATH_DENIED", "resolved path escapes root", { path: relative });
			}
			return { relativePath: relative, absolutePath: synthetic, rootReal: root, exists: false };
		}
		if (stats.isSymbolicLink()) {
			throw new WorkflowOperationError("PATH_DENIED", `symlink is not allowed: ${relative}`, {
				path: relative,
				component: segment,
				reason: "symlink_not_allowed",
			});
		}
		if (!isLast) {
			if (!stats.isDirectory()) {
				throw new WorkflowOperationError("PATH_DENIED", `parent path is not a directory: ${relative}`, {
					path: relative,
					component: segment,
					reason: "parent_not_directory",
				});
			}
			cursor = next;
			continue;
		}
		const expect = options.expect ?? "any";
		if (expect === "file" && !stats.isFile()) {
			throw new WorkflowOperationError("PATH_DENIED", `target must be a regular file: ${relative}`, {
				path: relative,
				reason: "not_regular_file",
			});
		}
		if (expect === "dir" && !stats.isDirectory()) {
			throw new WorkflowOperationError("PATH_DENIED", `target must be a directory: ${relative}`, {
				path: relative,
				reason: "not_directory",
			});
		}
		const real = realpathSync(next);
		if (!isWithinRoot(root, real)) {
			throw new WorkflowOperationError("PATH_DENIED", `resolved path escapes root: ${relative}`, {
				path: relative,
				reason: "realpath_outside_root",
			});
		}
		return { relativePath: relative, absolutePath: next, rootReal: root, exists: true };
	}
	throw new WorkflowOperationError("PATH_DENIED", `path could not be resolved: ${relative}`);
}

function extensionOf(relativePath: string): string {
	const lower = relativePath.toLowerCase();
	const slash = lower.lastIndexOf("/");
	const dot = lower.lastIndexOf(".");
	if (dot <= slash + 1) return "";
	return lower.slice(dot);
}

export function validateManuscriptTargetPath(
	ctx: ManuscriptContext,
	rawPath: unknown,
	options: TargetPathOptions = {},
): string {
	let relative = normalizeManuscriptRelativePath(rawPath, "path");
	let segments = relative.split("/");
	if (
		segments[0] !== "project" &&
		segments[0] !== "phases" &&
		typeof options.phaseId === "string" &&
		options.phaseId.length > 0 &&
		relative.startsWith("work/")
	) {
		validatePhaseId(options.phaseId);
		const mappedPhaseDir = findPhaseDirectory(ctx.storage, options.phaseId);
		if (mappedPhaseDir === null) {
			throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${options.phaseId}`);
		}
		relative = `${mappedPhaseDir.relativePath}/${relative}`;
		segments = relative.split("/");
	}
	if (segments[0] === "project") {
		if (segments.length < 2) {
			throw new WorkflowOperationError("PATH_DENIED", "path must point to a file inside project/");
		}
		const sub = segments[1];
		if (sub === "backup" && options.allowBackup !== true) {
			throw new WorkflowOperationError("PATH_DENIED", "protected path cannot be written: project/backup/", {
				path: relative,
				reason: "protected_path",
			});
		}
		if (sub === "build" && options.allowBuild !== true) {
			throw new WorkflowOperationError("PATH_DENIED", "protected path cannot be written: project/build/", {
				path: relative,
				reason: "protected_path",
			});
		}
		if (sub === "figures" && options.allowFigures !== true) {
			throw new WorkflowOperationError("PATH_DENIED", "protected path cannot be written: project/figures/", {
				path: relative,
				reason: "protected_path",
			});
		}
		if (sub === "translation" && options.allowTranslation !== true) {
			throw new WorkflowOperationError(
				"PATH_DENIED",
				"project/translation/ is managed by translation ledgers only",
				{ path: relative, reason: "protected_path" },
			);
		}
		if (relative === PROJECT_BIB_PATH && options.allowRefBib !== true) {
			throw new WorkflowOperationError(
				"PATH_DENIED",
				"project/ref.bib is a reproducible export; use action=export_bib",
				{ path: relative, reason: "protected_path" },
			);
		}
		if (sub === "review" || sub === "main.brief.md" || relative.endsWith("/main.brief.md")) {
			// Review reports and brief files are regular manuscript files.
		}
		if (relative.toLowerCase().endsWith(".pdf") && options.allowMainPdf !== true) {
			throw new WorkflowOperationError("PATH_DENIED", "PDF files are compile outputs; direct writes are denied", {
				path: relative,
				reason: "protected_path",
			});
		}
	} else if (segments[0] === "phases") {
		if (typeof options.phaseId !== "string" || options.phaseId.length === 0) {
			throw new WorkflowOperationError("PATH_DENIED", "phase-scoped writes require phaseId", {
				path: relative,
				reason: "phase_id_required",
			});
		}
		validatePhaseId(options.phaseId);
		const phaseDir = findPhaseDirectory(ctx.storage, options.phaseId);
		if (phaseDir === null) {
			throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${options.phaseId}`);
		}
		const allowedPrefix = `${phaseDir.relativePath}/work/`;
		if (!relative.startsWith(allowedPrefix) || relative === allowedPrefix) {
			throw new WorkflowOperationError(
				"PATH_DENIED",
				"phase writes are restricted to the current phase work/ directory (cross-phase/control paths denied)",
				{ path: relative, reason: "phase_path_denied", phaseId: options.phaseId },
			);
		}
	} else {
		throw new WorkflowOperationError(
			"PATH_DENIED",
			"manuscript writes must stay under project/ or the current phase work/ directory",
			{ path: relative, reason: "protected_path" },
		);
	}
	if (Array.isArray(options.allowedExtensions) && options.allowedExtensions.length > 0) {
		const ext = extensionOf(relative);
		if (!options.allowedExtensions.includes(ext)) {
			throw new WorkflowOperationError(
				"PATH_DENIED",
				`path extension is not allowed (expected ${options.allowedExtensions.join("|")}): ${relative}`,
				{ path: relative, reason: "extension_not_allowed", extension: ext },
			);
		}
	}
	return relative;
}

export function defaultPhaseWorkPath(ctx: ManuscriptContext, phaseId: string, fileName: string): string {
	validatePhaseId(phaseId);
	const phaseDir = findPhaseDirectory(ctx.storage, phaseId);
	if (phaseDir === null) {
		throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${phaseId}`);
	}
	if (fileName.length === 0 || fileName.includes("/") || CONTROL_CHAR_PATTERN.test(fileName)) {
		throw new WorkflowOperationError("INVALID_INPUT", "phase work file name is invalid");
	}
	return `${phaseDir.relativePath}/work/${fileName}`;
}

export function readTextSafe(
	ctx: ManuscriptContext,
	relativePath: string,
	options: {
		readonly allowMissing?: boolean;
		readonly maxBytes?: number;
		readonly field?: string;
		readonly allowNul?: boolean;
	} = {},
): string | null {
	const resolved = resolveContainedPath(ctx, relativePath, {
		allowMissing: options.allowMissing ?? false,
		expect: "file",
		...(options.field !== undefined ? { field: options.field } : {}),
	});
	if (!resolved.exists) return null;
	const stats = lstatSync(resolved.absolutePath);
	const maxBytes = options.maxBytes ?? 2_097_152;
	if (stats.size > maxBytes) {
		throw new WorkflowOperationError("INVALID_INPUT", `file exceeds maximum supported size (${maxBytes} bytes)`, {
			path: resolved.relativePath,
			bytes: stats.size,
			maxBytes,
		});
	}
	let raw: string;
	try {
		raw = readFileSync(resolved.absolutePath, "utf8");
	} catch (error) {
		throw new WorkflowOperationError(
			"IO_FAILED",
			`file could not be read: ${error instanceof Error ? error.message : String(error)}`,
			{ path: resolved.relativePath },
		);
	}
	if (!options.allowNul && raw.includes("\u0000")) {
		throw new WorkflowOperationError("STATE_CORRUPT", `file contains NUL bytes: ${resolved.relativePath}`, {
			path: resolved.relativePath,
		});
	}
	return raw;
}

export function fileFingerprint(ctx: ManuscriptContext, relativePath: string): FileFingerprint {
	const resolved = resolveContainedPath(ctx, relativePath, { allowMissing: true, expect: "file" });
	if (!resolved.exists) {
		return { path: resolved.relativePath, exists: false, sha256: null, bytes: 0 };
	}
	const stats = lstatSync(resolved.absolutePath);
	const bytes = readFileSync(resolved.absolutePath);
	return {
		path: resolved.relativePath,
		exists: true,
		sha256: `sha256:${sha256Hex(bytes)}`,
		bytes: stats.size,
	};
}

export function snapshotFingerprints(
	ctx: ManuscriptContext,
	relativePaths: readonly string[],
): Record<string, FileFingerprint> {
	const out: Record<string, FileFingerprint> = {};
	for (const relative of [...new Set(relativePaths)].sort((a, b) => a.localeCompare(b))) {
		const normalized = normalizeManuscriptRelativePath(relative, "path");
		out[normalized] = fileFingerprint(ctx, normalized);
	}
	return out;
}

export function computeDigestOf(value: unknown): string {
	return `sha256:${sha256Hex(canonicalJson(value))}`;
}

export function computeBaseStateHash(ctx: ManuscriptContext, relativePaths: readonly string[]): string {
	return computeDigestOf({
		kind: "manuscript-base-state-v1",
		projectRoot: ctx.projectRoot,
		files: snapshotFingerprints(ctx, relativePaths),
	});
}

export function listFilesBounded(
	ctx: ManuscriptContext,
	relativeDir: string,
	options: { readonly limit?: number; readonly maxDepth?: number; readonly recursive?: boolean } = {},
): string[] {
	const limit = options.limit ?? 200;
	const maxDepth = options.maxDepth ?? 4;
	const recursive = options.recursive !== false;
	const resolved = resolveContainedPath(ctx, relativeDir, { allowMissing: true, expect: "dir" });
	if (!resolved.exists) return [];
	const out: string[] = [];
	const walk = (absoluteDir: string, relativeBase: string, depth: number): void => {
		if (out.length >= limit) return;
		let entries: Dirent[];
		try {
			entries = readdirSync(absoluteDir, { withFileTypes: true });
		} catch (error) {
			throw new WorkflowOperationError(
				"IO_FAILED",
				`directory could not be listed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of sorted) {
			if (out.length >= limit) break;
			const full = join(absoluteDir, entry.name);
			let stats: Stats;
			try {
				stats = lstatSync(full);
			} catch {
				continue;
			}
			if (stats.isSymbolicLink()) continue;
			const relative = `${relativeBase}/${entry.name}`;
			if (stats.isDirectory()) {
				if (recursive && depth < maxDepth) walk(full, relative, depth + 1);
			} else if (stats.isFile()) {
				out.push(relative);
			}
		}
	};
	walk(resolved.absolutePath, resolved.relativePath, 0);
	return out.sort((a, b) => a.localeCompare(b));
}

export interface PreparedWriteTarget {
	readonly relativePath: string;
	readonly absolutePath: string;
	readonly createdDirs: readonly string[];
}

export function prepareWriteTarget(ctx: ManuscriptContext, relativePath: string): PreparedWriteTarget {
	const relative = normalizeManuscriptRelativePath(relativePath, "path");
	const root = rootReal(ctx);
	const segments = relative.split("/");
	let cursor = root;
	const createdDirs: string[] = [];
	for (let index = 0; index < segments.length; index += 1) {
		const segment = segments[index];
		const next = join(cursor, segment);
		if (!isWithinRoot(root, next)) {
			throw new WorkflowOperationError("PATH_DENIED", "write path escapes root", { path: relative });
		}
		const isLast = index === segments.length - 1;
		const stats = lstatOrNull(next);
		if (stats === null) {
			if (isLast) {
				return { relativePath: relative, absolutePath: next, createdDirs };
			}
			try {
				mkdirSync(next, { mode: 0o700 });
				createdDirs.push(next);
			} catch (error) {
				if ((error as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") {
					throw new WorkflowOperationError(
						"IO_FAILED",
						`failed to create directory for ${relative}: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
			const after = lstatOrNull(next);
			if (after === null || after.isSymbolicLink() || !after.isDirectory()) {
				throw new WorkflowOperationError("PATH_DENIED", `parent path is not a safe directory: ${relative}`, {
					path: relative,
					component: segment,
				});
			}
			cursor = next;
			continue;
		}
		if (stats.isSymbolicLink()) {
			throw new WorkflowOperationError("PATH_DENIED", `symlink is not allowed: ${relative}`, {
				path: relative,
				component: segment,
				reason: "symlink_not_allowed",
			});
		}
		if (isLast) {
			if (!stats.isFile()) {
				throw new WorkflowOperationError("PATH_DENIED", `target must be a regular file: ${relative}`, {
					path: relative,
				});
			}
			return { relativePath: relative, absolutePath: next, createdDirs };
		}
		if (!stats.isDirectory()) {
			throw new WorkflowOperationError("PATH_DENIED", `parent path is not a directory: ${relative}`, {
				path: relative,
				component: segment,
			});
		}
		cursor = next;
	}
	throw new WorkflowOperationError("PATH_DENIED", `write path could not be resolved: ${relative}`);
}

export function ensureDirSafe(
	ctx: ManuscriptContext,
	relativeDir: string,
): { absolutePath: string; createdDirs: string[] } {
	const createdDirs: string[] = [];
	const relative = normalizeManuscriptRelativePath(relativeDir, "dir");
	const root = rootReal(ctx);
	const segments = relative.split("/");
	let cursor = root;
	for (const segment of segments) {
		const next = join(cursor, segment);
		const stats = lstatOrNull(next);
		if (stats === null) {
			try {
				mkdirSync(next, { mode: 0o700 });
				createdDirs.push(next);
			} catch (error) {
				if ((error as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") {
					throw new WorkflowOperationError(
						"IO_FAILED",
						`failed to create directory ${relative}: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
			const after = lstatOrNull(next);
			if (after === null || after.isSymbolicLink() || !after.isDirectory()) {
				throw new WorkflowOperationError("PATH_DENIED", `path is not a safe directory: ${relative}`, {
					path: relative,
				});
			}
		} else if (stats.isSymbolicLink()) {
			throw new WorkflowOperationError("PATH_DENIED", `symlink is not allowed: ${relative}`, {
				path: relative,
				component: segment,
				reason: "symlink_not_allowed",
			});
		} else if (!stats.isDirectory()) {
			throw new WorkflowOperationError("PATH_DENIED", `path is not a directory: ${relative}`, { path: relative });
		}
		cursor = next;
	}
	return { absolutePath: join(root, ...segments), createdDirs };
}

export function writeFileAtomicSafe(
	ctx: ManuscriptContext,
	relativePath: string,
	content: string,
	options: { readonly mode?: number; readonly readBack?: boolean } = {},
): { relativePath: string; absolutePath: string; sha256: string; bytes: number; createdDirs: string[] } {
	const target = prepareWriteTarget(ctx, relativePath);
	const bytes = Buffer.byteLength(content, "utf8");
	writeFileAtomic(target.absolutePath, content, { mode: options.mode ?? 0o644 });
	if (options.readBack !== false) {
		const readBack = readTextSafe(ctx, target.relativePath, { allowMissing: false });
		if (readBack === null || sha256Hex(readBack) !== sha256Hex(content)) {
			throw new WorkflowOperationError("IO_FAILED", `file readback mismatch: ${target.relativePath}`, {
				path: target.relativePath,
			});
		}
	}
	return {
		relativePath: target.relativePath,
		absolutePath: target.absolutePath,
		sha256: `sha256:${sha256Hex(content)}`,
		bytes,
		createdDirs: [...target.createdDirs],
	};
}

export function cleanupEmptyDirs(dirs: readonly string[]): void {
	for (const dir of [...dirs].reverse()) {
		try {
			if (existsSync(dir) && statSync(dir).isDirectory() && readdirSync(dir).length === 0) {
				rmdirSync(dir);
			}
		} catch {
			// best effort cleanup of newly created empty directories
		}
	}
}
