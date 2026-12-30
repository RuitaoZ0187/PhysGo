// Small multi-file transaction helpers shared by P0 apply operations.
// Callers hold the project lock and own rollback.

import { dirname } from "node:path";
import type { ClockPort } from "./contracts/ports.ts";
import { WorkflowOperationError } from "./contracts/ports.ts";
import { existsSync, mkdirSync, readFileSync, unlinkSync } from "./files.ts";

import {
	type BackupRef,
	createFilesBackup,
	resolvePathInsideRoot,
	restoreProjectFile,
	type StoragePaths,
	sha256Hex,
	writeFileAtomic,
} from "./storage/index.ts";

export interface WrittenProjectFile {
	readonly relativePath: string;
	readonly backupRef: BackupRef | null;
}

export function ensureParentDirInsideRoot(paths: StoragePaths, relativePath: string): void {
	const resolved = resolvePathInsideRoot(paths.projectRoot, relativePath, { allowMissing: true, forWrite: true });
	const parent = dirname(resolved.absolutePath);
	if (!existsSync(parent)) mkdirSync(parent, { recursive: true, mode: 0o700 });
}

export function writeProjectTextFile(
	paths: StoragePaths,
	relativePath: string,
	content: string,
	clock?: ClockPort,
): WrittenProjectFile {
	const resolved = resolvePathInsideRoot(paths.projectRoot, relativePath, { allowMissing: true, forWrite: true });
	const existed = existsSync(resolved.absolutePath);
	ensureParentDirInsideRoot(paths, relativePath);
	const backupRef = existed ? createFilesBackup(paths, [relativePath], clock) : null;
	writeFileAtomic(resolved.absolutePath, content, { mode: 0o644 });
	const readBack = resolvePathInsideRoot(paths.projectRoot, relativePath, { allowMissing: false });
	const raw = readFileSync(readBack.absolutePath, "utf8");
	if (sha256Hex(raw) !== sha256Hex(content)) {
		if (backupRef) restoreProjectFile(paths, relativePath, backupRef);
		else if (existsSync(readBack.absolutePath)) {
			try {
				unlinkSync(readBack.absolutePath);
			} catch {
				// best effort
			}
		}
		throw new WorkflowOperationError("IO_FAILED", `file readback mismatch: ${relativePath}`);
	}
	return { relativePath, backupRef };
}

export function restoreWrittenFiles(paths: StoragePaths, written: readonly WrittenProjectFile[]): string[] {
	const failures: string[] = [];
	for (const item of [...written].reverse()) {
		try {
			restoreProjectFile(paths, item.relativePath, item.backupRef);
		} catch (error) {
			failures.push(`${item.relativePath}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	return failures;
}
