import { withArtifacts } from "../recovery.ts";
// Safe project-relative path, bounded read and atomic content-file transaction
// helpers for the literature capability group.
//
// Boundaries:
// - Never network/process/Pi; only node:fs/path/crypto.
// - Every path is project-relative; absolute paths, traversal, backslashes,
//   control characters and any symlink component fail closed with PATH_DENIED.
// - Content-file writes use the lightweight project lock, a simple backup
//   under state/backups/files, atomic rename, readback and rollback.

import { lstatSync as rawLstatSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import type { ClockPort, WorkflowResult } from "../contracts/ports.ts";
import { WorkflowOperationError } from "../contracts/ports.ts";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmdirSync,
	statSync,
	WorkflowLinkError,
} from "../files.ts";

import { fail, failFromError, okCommitted, okRead } from "../result.ts";

import {
	createFilesBackup,
	restoreProjectFile,
	type StoragePaths,
	sanitizeRelativePath,
	withProjectLock,
	writeFileAtomic,
} from "../storage/index.ts";

export interface SafeResolvedPath {
	readonly relativePath: string;
	readonly absolutePath: string;
	readonly exists: boolean;
}

export interface SafeResolveOptions {
	readonly allowMissing?: boolean;
	readonly allowDirectory?: boolean;
}

function isWithinRoot(rootReal: string, candidate: string): boolean {
	return candidate === rootReal || candidate.startsWith(`${rootReal}${sep}`);
}

function isMissingError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Resolve a project-relative path while rejecting every symlink component. */
export function safeResolveProjectPath(
	paths: StoragePaths,
	relativePath: string,
	options: SafeResolveOptions = {},
): SafeResolvedPath {
	const relative = sanitizeRelativePath(relativePath);
	if (!existsSync(paths.projectRoot)) {
		throw new WorkflowOperationError("NOT_FOUND", "project root does not exist");
	}
	const rootReal = realpathSync(paths.projectRoot);
	let rootStat: ReturnType<typeof statSync>;
	try {
		rootStat = statSync(rootReal);
	} catch (error) {
		throw new WorkflowOperationError("NOT_FOUND", `project root is not accessible: ${errorMessage(error)}`);
	}
	if (!rootStat.isDirectory()) {
		throw new WorkflowOperationError("NOT_FOUND", "project root is not a directory");
	}
	const segments = relative.split("/");
	let cursor = rootReal;
	for (let index = 0; index < segments.length; index += 1) {
		const segment = segments[index];
		const next = join(cursor, segment);
		if (!isWithinRoot(rootReal, next)) {
			throw new WorkflowOperationError("PATH_DENIED", "path escapes project root", { path: relative });
		}
		const isLast = index === segments.length - 1;
		let stats: ReturnType<typeof lstatSync>;
		try {
			stats = lstatSync(next);
		} catch (error) {
			if (error instanceof WorkflowLinkError)
				throw new WorkflowOperationError("PATH_DENIED", error.message, { path: relative });
			if (!isMissingError(error)) {
				throw new WorkflowOperationError("IO_FAILED", `unable to inspect path: ${errorMessage(error)}`, {
					path: relative,
				});
			}
			if (!options.allowMissing) {
				throw new WorkflowOperationError("NOT_FOUND", `path does not exist: ${relative}`, { path: relative });
			}
			return { relativePath: relative, absolutePath: join(rootReal, ...segments), exists: false };
		}
		if (stats.isSymbolicLink()) {
			throw new WorkflowOperationError("PATH_DENIED", "symlink paths are not allowed", { path: relative });
		}
		if (isLast) {
			if (stats.isDirectory()) {
				if (options.allowDirectory === true) {
					return { relativePath: relative, absolutePath: next, exists: true };
				}
				throw new WorkflowOperationError("PATH_DENIED", "target must be a regular file", { path: relative });
			}
			if (!stats.isFile()) {
				throw new WorkflowOperationError("PATH_DENIED", "target must be a regular file", { path: relative });
			}
			return { relativePath: relative, absolutePath: next, exists: true };
		}
		if (!stats.isDirectory()) {
			throw new WorkflowOperationError("PATH_DENIED", "parent path is not a directory", { path: relative });
		}
		cursor = next;
	}
	throw new WorkflowOperationError("PATH_DENIED", "path could not be resolved", { path: relative });
}

export interface ReadSafeTextResult {
	readonly exists: boolean;
	readonly content: string | null;
	readonly absolutePath: string;
}

/** Bounded read of a regular project-relative file; rejects symlinks/escape. */
export function readSafeProjectText(
	paths: StoragePaths,
	relativePath: string,
	options: { readonly maxBytes: number; readonly allowMissing?: boolean },
): ReadSafeTextResult {
	const resolved = safeResolveProjectPath(paths, relativePath, {
		allowMissing: options.allowMissing === true,
	});
	if (!resolved.exists) return { exists: false, content: null, absolutePath: resolved.absolutePath };
	const stats = lstatSync(resolved.absolutePath);
	if (stats.size > options.maxBytes) {
		throw new WorkflowOperationError("INVALID_INPUT", `file exceeds maximum supported size: ${relativePath}`, {
			path: relativePath,
			maxBytes: options.maxBytes,
		});
	}
	let content: string;
	try {
		content = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(resolved.absolutePath));
	} catch (error) {
		if (error instanceof TypeError) {
			throw new WorkflowOperationError("STATE_CORRUPT", `file is not valid UTF-8: ${relativePath}`, {
				path: relativePath,
			});
		}
		throw new WorkflowOperationError("IO_FAILED", `file could not be read: ${errorMessage(error)}`, {
			path: relativePath,
		});
	}
	if (content.includes("\u0000")) {
		throw new WorkflowOperationError("STATE_CORRUPT", `file contains NUL bytes: ${relativePath}`, {
			path: relativePath,
		});
	}
	return { exists: true, content, absolutePath: resolved.absolutePath };
}

export interface SafeDirEntry {
	readonly name: string;
	readonly relativePath: string;
	readonly absolutePath: string;
	readonly kind: "file" | "directory" | "symlink" | "other";
}

/** List a real project directory (missing => empty), never following symlinks. */
export function listSafeProjectDirectory(
	paths: StoragePaths,
	relativeDir: string,
	options: { readonly maxEntries?: number; readonly includeName?: (name: string) => boolean } = {},
): readonly SafeDirEntry[] {
	const resolved = safeResolveProjectPath(paths, relativeDir, { allowMissing: true, allowDirectory: true });
	if (!resolved.exists) return [];
	const entries: SafeDirEntry[] = [];
	const listed = readdirSync(resolved.absolutePath);
	const names = (options.includeName ? listed.filter(options.includeName) : listed).sort();
	const max = options.maxEntries ?? 500;
	for (const name of names.slice(0, max)) {
		const full = join(resolved.absolutePath, name);
		const relativePath = `${resolved.relativePath}/${name}`;
		let kind: SafeDirEntry["kind"] = "other";
		try {
			// Use raw lstat so symlink/hardlink entries are surfaced to callers
			// (and fail closed where required) instead of being silently omitted.
			const stats = rawLstatSync(full);
			if (stats.isSymbolicLink()) kind = "symlink";
			else if (stats.isDirectory()) kind = "directory";
			else if (stats.isFile()) kind = "file";
		} catch {
			// A scoped inventory must distinguish an inaccessible selected name from absence.
			if (!options.includeName) continue;
		}
		entries.push({ name, relativePath, absolutePath: full, kind });
	}
	return entries;
}

function ensureSafeParentDirectories(paths: StoragePaths, relativePath: string): string[] {
	const parentRelative = dirname(relativePath.split("/").join("/"));
	if (parentRelative === "." || parentRelative.length === 0) return [];
	const segments = parentRelative.split("/");
	const created: string[] = [];
	let currentRelative = "";
	for (const segment of segments) {
		currentRelative = currentRelative.length === 0 ? segment : `${currentRelative}/${segment}`;
		const resolved = safeResolveProjectPath(paths, currentRelative, { allowMissing: true, allowDirectory: true });
		if (!resolved.exists) {
			try {
				mkdirSync(resolved.absolutePath, { mode: 0o700 });
				created.push(resolved.absolutePath);
			} catch (error) {
				throw new WorkflowOperationError("IO_FAILED", `directory could not be created: ${errorMessage(error)}`, {
					path: currentRelative,
				});
			}
			const check = lstatSync(resolved.absolutePath);
			if (check.isSymbolicLink() || !check.isDirectory()) {
				throw new WorkflowOperationError("PATH_DENIED", "created path is not a safe directory", {
					path: currentRelative,
				});
			}
		}
	}
	return created;
}

function cleanupCreatedDirectories(createdDirs: readonly string[]): void {
	for (const dir of [...createdDirs].reverse()) {
		try {
			rmdirSync(dir);
		} catch {
			// best effort; non-empty dirs stay
		}
	}
}

export interface ContentWriteResult {
	readonly changed: boolean;
	readonly backupRef?: string;
	readonly readBackOk: true;
}

export interface ContentWriteInput {
	readonly paths: StoragePaths;
	readonly relativePath: string;
	readonly content: string;
	readonly clock: ClockPort;
	readonly op: string;
	readonly validateReadback?: (content: string) => void;
	readonly expected?: {
		readonly previewDigest: string;
		readonly baseStateHash: string | null;
		readonly recheck: () => { readonly previewDigest: string; readonly baseStateHash: string | null };
	};
}

/**
 * Locked, backed-up, atomic content-file write with readback and rollback.
 * Returns okRead(changed=false) when existing content is byte-identical.
 */
export async function writeContentFileTransaction(
	input: ContentWriteInput,
): Promise<WorkflowResult<ContentWriteResult>> {
	try {
		return await withProjectLock(
			input.paths,
			input.op,
			async () => {
				if (input.expected) {
					const fresh = input.expected.recheck();
					if (
						fresh.previewDigest !== input.expected.previewDigest ||
						fresh.baseStateHash !== input.expected.baseStateHash
					) {
						return fail<ContentWriteResult>(
							"CONFLICT",
							"state/files changed before write; preview digest mismatch (zero writes)",
							{ expected: input.expected.previewDigest, actual: fresh.previewDigest },
						);
					}
				}
				const target = safeResolveProjectPath(input.paths, input.relativePath, { allowMissing: true });
				if (target.exists) {
					const existing = readSafeProjectText(input.paths, input.relativePath, {
						maxBytes: Number.MAX_SAFE_INTEGER,
					});
					if (existing.content === input.content) {
						return okRead<ContentWriteResult>({ changed: false, readBackOk: true });
					}
				}
				return withArtifacts(
					input.paths.projectRoot,
					[{ relativePath: input.relativePath, content: input.content }],
					() => {
						let createdDirs: string[] = [];
						let backupRef: ReturnType<typeof createFilesBackup> | undefined;
						let wrote = false;
						try {
							createdDirs = ensureSafeParentDirectories(input.paths, input.relativePath);
							backupRef = createFilesBackup(input.paths, [input.relativePath], input.clock);
							const resolvedForWrite = safeResolveProjectPath(input.paths, input.relativePath, {
								allowMissing: true,
							});
							writeFileAtomic(resolvedForWrite.absolutePath, input.content, { mode: 0o644 });
							wrote = true;
							const readBack = readSafeProjectText(input.paths, input.relativePath, {
								maxBytes: Number.MAX_SAFE_INTEGER,
							});
							if (readBack.content !== input.content) {
								throw new WorkflowOperationError("IO_FAILED", "readback content mismatch", {
									path: input.relativePath,
								});
							}
							input.validateReadback?.(readBack.content);
						} catch (error) {
							let rollbackOk = true;
							if (wrote) {
								try {
									restoreProjectFile(input.paths, input.relativePath, backupRef ?? null);
								} catch {
									rollbackOk = false;
								}
							}
							cleanupCreatedDirectories(createdDirs);
							if (!rollbackOk) {
								return fail<ContentWriteResult>(
									"IO_FAILED",
									`content write failed and rollback was incomplete: ${errorMessage(error)}`,
									{ path: input.relativePath, partialFailure: true },
									"unknown",
								);
							}
							if (error instanceof WorkflowOperationError) {
								return fail<ContentWriteResult>(error.code, error.message, error.details);
							}
							return fail<ContentWriteResult>("IO_FAILED", errorMessage(error));
						}
						return okCommitted<ContentWriteResult>({
							changed: true,
							...(backupRef !== undefined ? { backupRef: backupRef.relativePath } : {}),
							readBackOk: true,
						});
					},
				);
			},
			{ clock: input.clock },
		);
	} catch (error) {
		return failFromError<ContentWriteResult>(error);
	}
}
