import { withArtifacts } from "../recovery.ts";
// Shared safe filesystem/validation helpers for Full v2 Lane E modules
// (project-state, review-ext, runplan). Pure local filesystem only:
// no Pi/process/network/env/HOME access.

import { dirname } from "node:path";
import { type ClockPort, isWorkflowActor, type WorkflowActor, WorkflowOperationError } from "../contracts/ports.ts";
import { existsSync, lstatSync, readFileSync } from "../files.ts";

import { computeDigest, loadStateOrThrow } from "../state/owner.ts";

import {
	createFilesBackup,
	ensurePrivateDir,
	formatJson,
	resolvePathInsideRoot,
	restoreProjectFile,
	type StoragePaths,
	sanitizeRelativePath,
	sha256Hex,
	writeFileAtomic,
} from "../storage/index.ts";

export type PlainRecord = Record<string, unknown>;

export function isPlainRecord(value: unknown): value is PlainRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown, label: string): PlainRecord {
	if (!isPlainRecord(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be an object`);
	}
	return value;
}

export function requireString(
	value: unknown,
	label: string,
	options: { readonly max?: number; readonly allowEmpty?: boolean } = {},
): string {
	if (typeof value !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a string`);
	}
	if (value.includes("\u0000")) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} contains NUL`);
	}
	const max = options.max ?? 4000;
	if (value.length > max) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} exceeds ${max} chars`);
	}
	if (!options.allowEmpty && value.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be non-empty`);
	}
	return value;
}

export function optionalString(
	value: unknown,
	label: string,
	options: { readonly max?: number } = {},
): string | undefined {
	if (value === undefined || value === null) return undefined;
	return requireString(value, label, { max: options.max ?? 4000, allowEmpty: true }).trim().length === 0
		? undefined
		: (value as string);
}

export function stringList(
	value: unknown,
	label: string,
	options: { readonly maxItems?: number; readonly maxLength?: number } = {},
): string[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be an array`);
	}
	const maxItems = options.maxItems ?? 64;
	if (value.length > maxItems) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} exceeds ${maxItems} items`);
	}
	const maxLength = options.maxLength ?? 1000;
	const out: string[] = [];
	for (const item of value) {
		out.push(requireString(item, `${label} entry`, { max: maxLength }));
	}
	return out;
}

export function requireUserOrOwner(
	actor: unknown,
	label: string,
	options: { readonly allowAi?: boolean } = {},
): WorkflowActor {
	if (!isWorkflowActor(actor)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} requires a valid workflow actor`, {
			field: "actor",
		});
	}
	if (actor.kind === "ai" && options.allowAi !== true) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} requires a user or owner actor; ai is not allowed`, {
			field: "actor",
		});
	}
	if (actor.kind === "owner" && actor.operation.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} owner actor requires an operation`, {
			field: "actor",
		});
	}
	return actor;
}

export function digest(payload: unknown): string {
	return computeDigest(payload);
}

export function shaRef(content: string | Uint8Array): string {
	return `sha256:${sha256Hex(content)}`;
}

export function currentStateHash(paths: StoragePaths): string {
	return loadStateOrThrow(paths).stateHash;
}

export function assertSafeRoot(root: string): string {
	if (typeof root !== "string" || root.length === 0 || root.includes("\u0000")) {
		throw new WorkflowOperationError("PATH_DENIED", "root must be a non-empty path");
	}
	if (!existsSync(root)) {
		throw new WorkflowOperationError("NOT_FOUND", "root directory does not exist", { root });
	}
	const stat = lstatSync(root);
	if (stat.isSymbolicLink()) {
		throw new WorkflowOperationError("PATH_DENIED", "root must not be a symlink", { root });
	}
	if (!stat.isDirectory()) {
		throw new WorkflowOperationError("PATH_DENIED", "root must be a directory", { root });
	}
	return root;
}

export function assertNoSymlinkSegments(root: string, relativePath: string): string {
	const relative = sanitizeRelativePath(relativePath);
	const segments = relative.split("/");
	let current = root;
	for (const segment of segments) {
		current = `${current}/${segment}`;
		if (!existsSync(current)) continue;
		const stat = lstatSync(current);
		if (stat.isSymbolicLink()) {
			throw new WorkflowOperationError("PATH_DENIED", `symlink not allowed in managed path: ${relative}`, {
				path: relative,
			});
		}
	}
	return relative;
}

export function resolveSafeProjectPath(
	paths: StoragePaths,
	relativePath: string,
	options: { readonly forWrite?: boolean } = {},
): { readonly absolutePath: string; readonly relativePath: string; readonly exists: boolean } {
	assertSafeRoot(paths.projectRoot);
	const relative = assertNoSymlinkSegments(paths.projectRoot, relativePath);
	const resolved = resolvePathInsideRoot(paths.projectRoot, relative, {
		allowMissing: true,
		forWrite: options.forWrite === true,
	});
	return {
		absolutePath: resolved.absolutePath,
		relativePath: relative,
		exists: existsSync(resolved.absolutePath),
	};
}

export interface ManagedTextRead {
	readonly exists: boolean;
	readonly content: string | null;
	readonly absolutePath: string;
	readonly relativePath: string;
}

export function readManagedText(paths: StoragePaths, relativePath: string): ManagedTextRead {
	const resolved = resolveSafeProjectPath(paths, relativePath);
	if (!resolved.exists) {
		return { exists: false, content: null, absolutePath: resolved.absolutePath, relativePath: resolved.relativePath };
	}
	const stat = lstatSync(resolved.absolutePath);
	if (stat.isSymbolicLink() || !stat.isFile()) {
		throw new WorkflowOperationError("PATH_DENIED", `managed path must be a regular file: ${relativePath}`, {
			path: resolved.relativePath,
		});
	}
	try {
		return {
			exists: true,
			content: readFileSync(resolved.absolutePath, "utf8"),
			absolutePath: resolved.absolutePath,
			relativePath: resolved.relativePath,
		};
	} catch (error) {
		throw new WorkflowOperationError(
			"IO_FAILED",
			`failed to read ${relativePath}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export interface ManagedTextWriteResult {
	readonly backupRef?: string;
	readonly writtenFiles: readonly string[];
}

/** Write multiple managed project files under one lock with backup, atomic replace and readback. */
export function writeManagedTextFiles(
	paths: StoragePaths,
	files: readonly { readonly relativePath: string; readonly content: string }[],
	clock: ClockPort,
): ManagedTextWriteResult {
	const prepared: {
		readonly relativePath: string;
		readonly absolutePath: string;
		readonly content: string;
		readonly existed: boolean;
	}[] = [];
	const seen = new Set<string>();
	for (const file of files) {
		const resolved = resolveSafeProjectPath(paths, file.relativePath, { forWrite: true });
		if (seen.has(resolved.relativePath)) {
			throw new WorkflowOperationError("INVALID_INPUT", `duplicate file write: ${resolved.relativePath}`);
		}
		seen.add(resolved.relativePath);
		let existed = false;
		if (resolved.exists) {
			const stat = lstatSync(resolved.absolutePath);
			if (stat.isSymbolicLink() || !stat.isFile()) {
				throw new WorkflowOperationError(
					"PATH_DENIED",
					`write target must be a regular file: ${file.relativePath}`,
				);
			}
			existed = true;
		}
		prepared.push({
			relativePath: resolved.relativePath,
			absolutePath: resolved.absolutePath,
			content: file.content,
			existed,
		});
	}
	return withArtifacts(paths.projectRoot, prepared, () => {
		const existingPaths = prepared.filter((item) => item.existed).map((item) => item.relativePath);
		let backupRef: ReturnType<typeof createFilesBackup> | null = null;
		if (existingPaths.length > 0) backupRef = createFilesBackup(paths, existingPaths, clock);
		try {
			for (const item of prepared) {
				ensurePrivateDir(dirname(item.absolutePath));
				writeFileAtomic(item.absolutePath, item.content, { mode: 0o644 });
				const readBack = readFileSync(item.absolutePath, "utf8");
				if (readBack !== item.content) {
					throw new WorkflowOperationError("IO_FAILED", `readback mismatch for ${item.relativePath}`, {
						path: item.relativePath,
					});
				}
			}
		} catch (error) {
			const rollbackFailures: string[] = [];
			for (const item of [...prepared].reverse()) {
				try {
					restoreProjectFile(paths, item.relativePath, backupRef);
				} catch (rollbackError) {
					rollbackFailures.push(
						`${item.relativePath}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
					);
				}
			}
			if (rollbackFailures.length > 0) {
				throw new WorkflowOperationError(
					"IO_FAILED",
					`file write failed and rollback was incomplete: ${rollbackFailures.join("; ")}`,
					{ partialFailure: true, rollbackFailures },
				);
			}
			throw error;
		}
		return {
			...(backupRef && (backupRef.files?.length ?? 0) > 0 ? { backupRef: backupRef.relativePath } : {}),
			writtenFiles: prepared.map((item) => item.relativePath),
		};
	});
}

export function formatJsonText(value: unknown): string {
	return formatJson(value);
}

export function parseJsonContent<T = unknown>(
	content: string,
	label: string,
	code: "STATE_CORRUPT" | "INVALID_INPUT" = "STATE_CORRUPT",
): T {
	try {
		return JSON.parse(content) as T;
	} catch (error) {
		throw new WorkflowOperationError(
			code,
			`${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}
