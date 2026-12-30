import { currentWrite } from "./files.ts";
import { RecoveryError, withRecovery } from "./recovery.ts";
import { withUpdatedAt } from "./state/owner.ts";
import { formatJson } from "./storage/index.ts";

// Shared apply transaction helper for P0 operations: writes files with backups,
// syncs managed living docs, commits state under lock and restores files on failure.

import type { ClockPort, WorkflowActor, WorkflowResult } from "./contracts/ports.ts";
import { WorkflowOperationError } from "./contracts/ports.ts";
import type { PgStateV1, StateHash } from "./contracts/state.ts";
import { existsSync, mkdirSync, readdirSync, rmSync, unlinkSync } from "./files.ts";

import { planManagedDocSync } from "./living-docs/index.ts";

import { commitStateUnderLock, loadStateOrThrow } from "./state/owner.ts";

import { validatePgStateV1 } from "./state/validate.ts";

import {
	createFilesBackup,
	isExistingRegularFile,
	resolvePathInsideRoot,
	type StoragePaths,
	withProjectLock,
} from "./storage/index.ts";

import { restoreWrittenFiles, type WrittenProjectFile, writeProjectTextFile } from "./transaction.ts";

export interface FileWriteSpec {
	readonly relativePath: string;
	readonly content: string;
}

export interface PreviewBase {
	readonly previewDigest: string;
	readonly baseStateHash: StateHash | null;
	readonly summary: string;
	readonly upcomingState?: PgStateV1;
	readonly fileWrites?: readonly FileWriteSpec[];
	readonly fileRemovals?: readonly string[];
	readonly createDirs?: readonly string[];
}

export interface FinishApplyInput {
	readonly paths: StoragePaths;
	readonly clock: ClockPort;
	readonly preview: PreviewBase;
	readonly actor: WorkflowActor;
	readonly op: string;
	readonly baseStateHash: StateHash | null;
	readonly validateState?: (state: PgStateV1) => void;
	readonly recheckPreview?: () => { readonly previewDigest: string; readonly baseStateHash: StateHash | null };
	readonly syncDocs?:
		| boolean
		| {
				readonly createDocs?: boolean;
				readonly includeHandoff?: Record<string, unknown> | null;
		  };
}

export interface FinishApplyData {
	readonly stateHash: StateHash;
	readonly changed: boolean;
	readonly backupRef?: string;
	readonly writtenPaths?: readonly string[];
}

export async function finishApplyWithState(input: FinishApplyInput): Promise<WorkflowResult<FinishApplyData>> {
	const { paths, clock, preview, actor, op, baseStateHash } = input;
	try {
		return await withProjectLock(
			paths,
			op,
			async () => {
				const loaded = loadStateOrThrow(paths);
				if (baseStateHash === null || loaded.stateHash !== baseStateHash) {
					throw new WorkflowOperationError("CONFLICT", "baseStateHash does not match current state", {
						currentStateHash: loaded.stateHash,
					});
				}
				if (input.recheckPreview) {
					const fresh = input.recheckPreview();
					if (fresh.previewDigest !== preview.previewDigest || fresh.baseStateHash !== baseStateHash) {
						throw new WorkflowOperationError(
							"CONFLICT",
							"state/files changed before apply; preview digest mismatch (zero writes)",
							{ expected: preview.previewDigest, actual: fresh.previewDigest },
						);
					}
				}
				const nextState = preview.upcomingState;
				if (!nextState) {
					throw new WorkflowOperationError("INVALID_INPUT", "apply preview has no upcoming state");
				}
				if (input.validateState) input.validateState(nextState);
				else {
					const validation = validatePgStateV1(nextState);
					if (!validation.ok) {
						throw new WorkflowOperationError("SCHEMA_INVALID", "candidate state failed validation", {
							errors: validation.errors,
						});
					}
				}
				const action = currentWrite();
				if (!action.unchanged() || action.projectRoot !== paths.projectRoot)
					throw new WorkflowOperationError("CONFLICT", "Project scope changed");
				const targets: Record<string, string | null> = Object.create(null);
				for (const path of preview.fileRemovals ?? []) targets[path] = null;
				for (const write of preview.fileWrites ?? []) targets[write.relativePath] = write.content;
				if (input.syncDocs) {
					const docOptions = typeof input.syncDocs === "object" ? input.syncDocs : {};
					const plans = planManagedDocSync(paths, loaded.state, {
						createDocs: docOptions.createDocs ?? true,
						upcomingState: nextState,
						includeHandoff: docOptions.includeHandoff,
						overrides: targets,
					});
					if (!plans.ok) throw new WorkflowOperationError(plans.error.code, plans.error.message);
					for (const plan of plans.data)
						if (plan.preview.changed || plan.relativePath in targets)
							targets[plan.relativePath] = plan.preview.nextContent;
				}
				targets["state/state.json"] = formatJson(withUpdatedAt(nextState, clock.now()));
				return withRecovery<WorkflowResult<FinishApplyData>>(
					{ ...action, baseStateHash, targets, createDirs: preview.createDirs },
					async () => {
						const written: WrittenProjectFile[] = [];
						const createdDirs: string[] = [];
						try {
							for (const relativeDir of preview.createDirs ?? []) {
								const resolved = resolvePathInsideRoot(paths.projectRoot, relativeDir, {
									allowMissing: true,
									forWrite: true,
								});
								if (!existsSync(resolved.absolutePath)) {
									mkdirSync(resolved.absolutePath, { recursive: true, mode: 0o700 });
									createdDirs.push(resolved.absolutePath);
								}
							}
							for (const relativePath of preview.fileRemovals ?? []) {
								const removed = removeProjectFileWithBackup(paths, relativePath, clock);
								if (removed) written.push(removed);
							}
							for (const [name, content] of Object.entries(targets)) {
								if (name !== "state/state.json" && content !== null)
									written.push(writeProjectTextFile(paths, name, content, clock));
							}
							const commit = await commitStateUnderLock({
								paths,
								candidate: nextState,
								baseStateHash,
								actor,
								clock,
								op,
							});
							if (!commit.ok) {
								const failures = restoreWrittenFiles(paths, written);
								cleanupCreatedDirs(createdDirs);
								if (failures.length > 0) {
									return {
										ok: false,
										outcome: "unknown",
										error: {
											code: "IO_FAILED",
											message: `state write failed and file rollback was incomplete: ${commit.error.message}; dirty files: ${failures.join("; ")}`,
											details: { dirtyFiles: failures, originalError: commit.error },
										},
									};
								}
								return commit;
							}
							return {
								...commit,
								data: {
									...commit.data,
									writtenPaths: Object.keys(targets).filter((name) => targets[name] !== null),
								},
							};
						} catch (error) {
							const failures = restoreWrittenFiles(paths, written);
							cleanupCreatedDirs(createdDirs);
							if (failures.length > 0) {
								return {
									ok: false,
									outcome: "unknown",
									error: {
										code: "IO_FAILED",
										message: `${error instanceof Error ? error.message : String(error)}; file rollback was incomplete; dirty files: ${failures.join("; ")}`,
										details: {
											dirtyFiles: failures,
											originalError: error instanceof Error ? error.message : String(error),
										},
									},
								};
							}
							throw error;
						}
					},
				);
			},
			{},
		);
	} catch (error) {
		if (error instanceof RecoveryError) {
			return {
				ok: false,
				outcome: error.code === "CONFLICT" ? "not_committed" : "unknown",
				error: { code: error.code === "CONFLICT" ? "CONFLICT" : "IO_FAILED", message: error.message },
			};
		}
		if (error instanceof WorkflowOperationError) {
			return {
				ok: false,
				outcome: "not_committed",
				error: error.details
					? { code: error.code, message: error.message, details: error.details }
					: { code: error.code, message: error.message },
			};
		}
		return {
			ok: false,
			outcome: "not_committed",
			error: { code: "IO_FAILED", message: error instanceof Error ? error.message : String(error) },
		};
	}
}

function cleanupCreatedDirs(dirs: readonly string[]): void {
	for (const dir of [...dirs].reverse()) {
		try {
			if (existsSync(dir) && readdirSync(dir).length === 0) {
				rmSync(dir, { recursive: true, force: true });
			}
		} catch {
			// best effort
		}
	}
}

function removeProjectFileWithBackup(
	paths: StoragePaths,
	relativePath: string,
	clock?: ClockPort,
): WrittenProjectFile | null {
	const resolved = resolvePathInsideRoot(paths.projectRoot, relativePath, { allowMissing: true, forWrite: true });
	if (!isExistingRegularFile(resolved.absolutePath)) return null;
	const backupRef = createFilesBackup(paths, [relativePath], clock);
	unlinkSync(resolved.absolutePath);
	return { relativePath, backupRef };
}
