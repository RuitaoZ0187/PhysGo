import { withArtifacts } from "../recovery.ts";
// File-artifact transaction primitives shared by derivation and code lanes.
// All writes are project-relative, symlink-checked, under the project lock,
// backed up before atomic replacement, verified by readback and rolled back on
// failure. Preview helpers never call these write primitives.

import { join } from "node:path";
import type { ClockPort, ConfirmBinding, WorkflowResult } from "../contracts/ports.ts";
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
} from "../files.ts";

import { failFromError, okCommitted } from "../result.ts";

import { loadStateOrThrow } from "../state/owner.ts";

import {
	type BackupRef,
	createFilesBackup,
	formatJson,
	restoreProjectFile,
	type StoragePaths,
	sanitizeRelativePath,
	sha256Hex,
	withProjectLock,
	writeFileAtomic,
} from "../storage/index.ts";

export interface ResolvedArtifactPath {
	readonly relativePath: string;
	readonly absolutePath: string;
	readonly exists: boolean;
}

function isWithinRoot(rootReal: string, candidate: string): boolean {
	return candidate === rootReal || candidate.startsWith(`${rootReal}/`);
}

/** Resolve a project-relative path rejecting symlinks at every existing segment. */
export function resolveNoSymlinkProjectPath(
	paths: StoragePaths,
	relativePath: string,
	allowMissing = true,
): ResolvedArtifactPath {
	const relative = sanitizeRelativePath(relativePath);
	if (!existsSync(paths.projectRoot)) {
		throw new WorkflowOperationError("NOT_FOUND", "project root does not exist");
	}
	const rootStat = statSync(paths.projectRoot);
	if (!rootStat.isDirectory()) {
		throw new WorkflowOperationError("NOT_FOUND", "project root is not a directory");
	}
	const rootReal = realpathSync(paths.projectRoot);
	const segments = relative.split("/");
	let cursor = rootReal;
	for (let index = 0; index < segments.length; index += 1) {
		const segment = segments[index];
		const next = join(cursor, segment);
		const isLast = index === segments.length - 1;
		let stats: ReturnType<typeof lstatSync>;
		try {
			stats = lstatSync(next);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | undefined)?.code;
			if (code === "ENOENT" || code === "ENOTDIR") {
				if (!allowMissing) {
					throw new WorkflowOperationError("NOT_FOUND", `path does not exist: ${relative}`);
				}
				return {
					relativePath: relative,
					absolutePath: join(cursor, ...segments.slice(index)),
					exists: false,
				};
			}
			throw new WorkflowOperationError(
				"IO_FAILED",
				`path could not be inspected: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (stats.isSymbolicLink()) {
			throw new WorkflowOperationError("PATH_DENIED", "path must not contain symlinks", { path: relative });
		}
		if (!isLast) {
			if (!stats.isDirectory()) {
				throw new WorkflowOperationError("PATH_DENIED", "path ancestor is not a directory", { path: relative });
			}
			cursor = next;
			continue;
		}
		const real = realpathSync(next);
		if (!isWithinRoot(rootReal, real)) {
			throw new WorkflowOperationError("PATH_DENIED", "path realpath escapes project root", { path: relative });
		}
		return { relativePath: relative, absolutePath: next, exists: true };
	}
	return { relativePath: relative, absolutePath: rootReal, exists: true };
}

export function readArtifactText(paths: StoragePaths, relativePath: string, maxBytes = 512 * 1024): string | null {
	const resolved = resolveNoSymlinkProjectPath(paths, relativePath, true);
	if (!resolved.exists) return null;
	const stats = lstatSync(resolved.absolutePath);
	if (stats.isSymbolicLink()) {
		throw new WorkflowOperationError("PATH_DENIED", "artifact target must not be a symlink", {
			path: relativePath,
		});
	}
	if (!stats.isFile()) {
		throw new WorkflowOperationError("PATH_DENIED", "artifact target must be a regular file", {
			path: relativePath,
		});
	}
	if (stats.size > maxBytes) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "artifact exceeds maximum supported size", {
			path: relativePath,
			maxBytes,
		});
	}
	try {
		return readFileSync(resolved.absolutePath, "utf8");
	} catch (error) {
		throw new WorkflowOperationError(
			"IO_FAILED",
			`artifact could not be read: ${error instanceof Error ? error.message : String(error)}`,
			{ path: relativePath },
		);
	}
}

export interface ExistingArtifact {
	readonly relativePath: string;
	readonly exists: boolean;
	readonly content: string | null;
	readonly contentHash: string | null;
	readonly size: number;
}

export function inspectArtifact(paths: StoragePaths, relativePath: string, maxBytes = 512 * 1024): ExistingArtifact {
	const resolved = resolveNoSymlinkProjectPath(paths, relativePath, true);
	if (!resolved.exists) {
		return { relativePath, exists: false, content: null, contentHash: null, size: 0 };
	}
	const stats = lstatSync(resolved.absolutePath);
	if (stats.isSymbolicLink()) {
		throw new WorkflowOperationError("PATH_DENIED", "artifact target must not be a symlink", {
			path: relativePath,
		});
	}
	if (!stats.isFile()) {
		throw new WorkflowOperationError("PATH_DENIED", "artifact target must be a regular file", {
			path: relativePath,
		});
	}
	if (stats.size > maxBytes) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "artifact exceeds maximum supported size", {
			path: relativePath,
			maxBytes,
		});
	}
	const content = readFileSync(resolved.absolutePath, "utf8");
	return {
		relativePath,
		exists: true,
		content,
		contentHash: hashText(content),
		size: Buffer.byteLength(content, "utf8"),
	};
}

export function hashText(value: string): string {
	return `sha256:${sha256Hex(value)}`;
}

/** Ensure a project-relative directory exists without symlink traversal. */
export function ensureSafeProjectDir(paths: StoragePaths, relativeDir: string): string[] {
	const relative = sanitizeRelativePath(relativeDir);
	const rootReal = realpathSync(paths.projectRoot);
	const created: string[] = [];
	let cursor = rootReal;
	for (const segment of relative.split("/")) {
		const next = join(cursor, segment);
		let stats: ReturnType<typeof lstatSync> | undefined;
		try {
			stats = lstatSync(next);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | undefined)?.code;
			if (code !== "ENOENT") {
				throw new WorkflowOperationError(
					"IO_FAILED",
					`directory could not be inspected: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		if (stats) {
			if (stats.isSymbolicLink()) {
				throw new WorkflowOperationError("PATH_DENIED", "directory path must not contain symlinks", {
					path: relative,
				});
			}
			if (!stats.isDirectory()) {
				throw new WorkflowOperationError("PATH_DENIED", "directory path ancestor is not a directory", {
					path: relative,
				});
			}
			cursor = next;
			continue;
		}
		try {
			mkdirSync(next, { mode: 0o700 });
			created.push(next);
		} catch (error) {
			throw new WorkflowOperationError(
				"IO_FAILED",
				`directory could not be created: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		cursor = next;
	}
	return created;
}

function cleanupCreatedDirs(dirs: readonly string[]): void {
	for (const dir of [...dirs].reverse()) {
		try {
			if (existsSync(dir) && readdirSync(dir).length === 0) {
				rmdirSync(dir);
			}
		} catch {
			// best-effort cleanup
		}
	}
}

export interface PlannedArtifactWrite {
	readonly relativePath: string;
	readonly content: string;
}

export interface ApplyArtifactWritesInput {
	readonly paths: StoragePaths;
	readonly clock: ClockPort;
	readonly op: string;
	readonly baseStateHash: string | null;
	readonly confirm: ConfirmBinding;
	readonly previewDigest: string;
	readonly recheckPreview: () => { readonly previewDigest: string; readonly baseStateHash: string | null };
	readonly writes: readonly PlannedArtifactWrite[];
	readonly createDirs?: readonly string[];
	readonly validateBeforeWrite?: () => void;
}

export interface ApplyArtifactWritesResult {
	readonly written: readonly string[];
	readonly changed: boolean;
	readonly backupRef?: string;
	readonly readbackVerified: true;
}

/**
 * Apply confirmed project-relative artifact writes atomically under the project lock.
 * Existing files are backed up under state/backups/files before replacement; every
 * write is verified by readback and rolled back on failure/state drift.
 */
export async function applyArtifactWrites(
	input: ApplyArtifactWritesInput,
): Promise<WorkflowResult<ApplyArtifactWritesResult>> {
	try {
		if (input.confirm.baseStateHash !== input.baseStateHash) {
			throw new WorkflowOperationError("CONFLICT", "confirmation baseStateHash does not match preview");
		}
		if (input.confirm.previewDigest !== input.previewDigest) {
			throw new WorkflowOperationError("CONFLICT", "confirmation previewDigest does not match preview");
		}
		return await withProjectLock(
			input.paths,
			input.op,
			async () => {
				const fresh = input.recheckPreview();
				if (fresh.previewDigest !== input.previewDigest || fresh.baseStateHash !== input.baseStateHash) {
					throw new WorkflowOperationError(
						"CONFLICT",
						"artifacts/state changed after confirmation; preview digest mismatch (zero writes)",
					);
				}
				input.validateBeforeWrite?.();
				return withArtifacts(input.paths.projectRoot, input.writes, () => {
					const createdDirs: string[] = [];
					for (const dir of input.createDirs ?? []) {
						createdDirs.push(...ensureSafeProjectDir(input.paths, dir));
					}
					const planned: { relativePath: string; content: string }[] = [];
					for (const write of input.writes) {
						const existing = readArtifactText(input.paths, write.relativePath);
						if (existing === write.content) continue;
						planned.push(write);
					}
					if (planned.length === 0) {
						return okCommitted<ApplyArtifactWritesResult>({
							written: [],
							changed: false,
							readbackVerified: true,
						});
					}
					const backupRef: BackupRef = createFilesBackup(
						input.paths,
						planned.map((item) => item.relativePath),
						input.clock,
					);
					const written: string[] = [];
					try {
						for (const write of planned) {
							const resolved = resolveNoSymlinkProjectPath(input.paths, write.relativePath, true);
							if (resolved.exists) {
								const stats = lstatSync(resolved.absolutePath);
								if (stats.isSymbolicLink()) {
									throw new WorkflowOperationError("PATH_DENIED", "artifact target must not be a symlink", {
										path: write.relativePath,
									});
								}
								if (!stats.isFile()) {
									throw new WorkflowOperationError("PATH_DENIED", "artifact target must be a regular file", {
										path: write.relativePath,
									});
								}
							} else {
								const parent = write.relativePath.split("/").slice(0, -1).join("/");
								if (parent.length > 0) {
									createdDirs.push(...ensureSafeProjectDir(input.paths, parent));
								}
							}
							writeFileAtomic(resolved.absolutePath, write.content, { mode: 0o600 });
							written.push(write.relativePath);
							const readback = readArtifactText(input.paths, write.relativePath);
							if (readback !== write.content) {
								throw new WorkflowOperationError("IO_FAILED", "artifact readback verification failed", {
									path: write.relativePath,
								});
							}
						}
						if (input.baseStateHash === null) {
							if (existsSync(input.paths.statePath)) {
								throw new WorkflowOperationError("CONFLICT", "state.json appeared during artifact write");
							}
						} else {
							const loaded = loadStateOrThrow(input.paths);
							if (loaded.stateHash !== input.baseStateHash) {
								throw new WorkflowOperationError("CONFLICT", "state changed during artifact write", {
									baseStateHash: input.baseStateHash,
									currentStateHash: loaded.stateHash,
								});
							}
						}
						return okCommitted<ApplyArtifactWritesResult>({
							written,
							changed: true,
							...(backupRef.files && backupRef.files.length > 0 ? { backupRef: backupRef.relativePath } : {}),
							readbackVerified: true,
						});
					} catch (error) {
						let rollbackComplete = true;
						for (const relativePath of [...written].reverse()) {
							try {
								restoreProjectFile(input.paths, relativePath, backupRef);
							} catch {
								rollbackComplete = false;
							}
						}
						cleanupCreatedDirs(createdDirs);
						if (!rollbackComplete) {
							return {
								ok: false,
								outcome: "unknown",
								error: {
									code: "IO_FAILED",
									message: `artifact write failed and rollback was incomplete: ${
										error instanceof Error ? error.message : String(error)
									}`,
								},
							};
						}
						throw error;
					}
				});
			},
			{ clock: input.clock },
		);
	} catch (error) {
		return failFromError(error);
	}
}

export function formatArtifactJson(value: unknown): string {
	return formatJson(value);
}
