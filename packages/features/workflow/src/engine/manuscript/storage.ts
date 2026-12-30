import { withArtifacts } from "../recovery.ts";
// Manuscript backup/restore and atomic multi-file write transactions.
//
// Backups live at project/backup/<backupId>/manifest.json with verbatim copies
// under files/<relative path>. Every overwrite is backed up before atomic
// writes + readback; failures roll back written files best-effort and report
// unknown if rollback itself fails. Symlink/escape targets are denied.

import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { WorkflowOperationError } from "../contracts/ports.ts";
import { type Dirent, lstatSync, readdirSync, readFileSync, type Stats, unlinkSync } from "../files.ts";

import { formatJson, sha256Hex } from "../storage/index.ts";

import {
	MANUSCRIPT_BACKUP_DIR,
	MANUSCRIPT_BACKUP_SCHEMA_VERSION,
	MANUSCRIPT_BUILD_DIR,
	MANUSCRIPT_ROOT_DIR,
} from "./constants.ts";

import {
	cleanupEmptyDirs,
	type ManuscriptContext,
	normalizeManuscriptRelativePath,
	prepareWriteTarget,
	readTextSafe,
	resolveContainedPath,
	writeFileAtomicSafe,
} from "./paths.ts";

const BACKUP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const BACKUP_TEXT_EXTENSIONS = new Set([".tex", ".md", ".bib", ".json", ".txt", ".csv", ".yaml", ".yml"]);

const MAX_BACKUP_FILE_BYTES = 8 * 1024 * 1024;

const MAX_BACKUP_TOTAL_BYTES = 32 * 1024 * 1024;

export interface ManuscriptBackupFileEntry {
	readonly path: string;
	readonly sha256: string;
	readonly bytes: number;
}

export interface ManuscriptBackupManifest {
	readonly schemaVersion: typeof MANUSCRIPT_BACKUP_SCHEMA_VERSION;
	readonly backupId: string;
	readonly createdAt: string;
	readonly action: string;
	readonly reason?: string;
	readonly files: readonly ManuscriptBackupFileEntry[];
}

export interface ManuscriptBackupSummary {
	readonly backupId: string;
	readonly createdAt: string;
	readonly action: string;
	readonly reason?: string;
	readonly manifestPath: string;
	readonly fileCount: number;
	readonly files: readonly string[];
}

export interface CreateBackupOptions {
	readonly action: string;
	readonly files?: readonly string[];
	readonly reason?: string;
}

function extensionOf(relativePath: string): string {
	const lower = relativePath.toLowerCase();
	const slash = lower.lastIndexOf("/");
	const dot = lower.lastIndexOf(".");
	if (dot <= slash + 1) return "";
	return lower.slice(dot);
}

function normalizeBackupId(clockNow: string): string {
	const timestamp = Date.parse(clockNow);
	const stamp = (Number.isNaN(timestamp) ? "backup" : new Date(timestamp).toISOString())
		.replace(/[^A-Za-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	return `${stamp || "backup"}-${randomBytes(4).toString("hex")}`;
}

function isRestorableManuscriptPath(relativePath: string): boolean {
	const segments = relativePath.split("/");
	if (segments[0] === "project") {
		if (segments.length < 2) return false;
		if (segments[1] === "backup" || segments[1] === "build") return false;
		return true;
	}
	if (segments[0] === "phases" && segments.length >= 4 && segments[2] === "work") {
		return true;
	}
	return false;
}

export function collectDefaultBackupFiles(ctx: ManuscriptContext): string[] {
	const resolved = resolveContainedPath(ctx, MANUSCRIPT_ROOT_DIR, { allowMissing: true, expect: "dir" });
	if (!resolved.exists) return [];
	const out: string[] = [];
	const walk = (absoluteDir: string, relativeBase: string, depth: number): void => {
		if (depth > 6 || out.length >= 300) return;
		let entries: Dirent[];
		try {
			entries = readdirSync(absoluteDir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
			if (out.length >= 300) break;
			const relative = `${relativeBase}/${entry.name}`;
			if (relative.startsWith(`${MANUSCRIPT_BACKUP_DIR}/`) || relative.startsWith(`${MANUSCRIPT_BUILD_DIR}/`)) {
				continue;
			}
			let stats: Stats;
			try {
				stats = lstatSync(join(absoluteDir, entry.name));
			} catch {
				continue;
			}
			if (stats.isSymbolicLink()) {
				throw new WorkflowOperationError("PATH_DENIED", `symlink is not allowed in project/: ${relative}`, {
					path: relative,
					reason: "symlink_not_allowed",
				});
			}
			if (stats.isDirectory()) {
				walk(join(absoluteDir, entry.name), relative, depth + 1);
			} else if (stats.isFile()) {
				if (!BACKUP_TEXT_EXTENSIONS.has(extensionOf(relative))) continue;
				if (relative.toLowerCase().endsWith(".pdf")) continue;
				out.push(relative);
			}
		}
	};
	walk(resolved.absolutePath, resolved.relativePath, 0);
	return out.sort((a, b) => a.localeCompare(b));
}

export function createManuscriptBackup(
	ctx: ManuscriptContext,
	options: CreateBackupOptions,
): { readonly manifest: ManuscriptBackupManifest; readonly manifestPath: string; readonly backupRef: string } {
	const createdAt = ctx.clock.now();
	if (typeof createdAt !== "string" || Number.isNaN(Date.parse(createdAt))) {
		throw new WorkflowOperationError("INVALID_INPUT", "clock returned an invalid ISO timestamp");
	}
	const backupId = normalizeBackupId(createdAt);
	const backupRef = `${MANUSCRIPT_BACKUP_DIR}/${backupId}`;
	const manifestPath = `${backupRef}/manifest.json`;
	const requestedFiles = options.files !== undefined ? [...new Set(options.files)] : collectDefaultBackupFiles(ctx);
	const files: ManuscriptBackupFileEntry[] = [];
	let totalBytes = 0;
	for (const rawPath of requestedFiles.sort((a, b) => a.localeCompare(b))) {
		const relative = normalizeManuscriptRelativePath(rawPath, "backupPath");
		if (!isRestorableManuscriptPath(relative)) {
			throw new WorkflowOperationError("PATH_DENIED", `path cannot be backed up: ${relative}`, {
				path: relative,
				reason: "protected_path",
			});
		}
		const resolved = resolveContainedPath(ctx, relative, { allowMissing: true, expect: "file" });
		if (!resolved.exists) continue;
		const stats = lstatSync(resolved.absolutePath);
		if (stats.size > MAX_BACKUP_FILE_BYTES) {
			throw new WorkflowOperationError("INVALID_INPUT", `file too large to back up: ${relative}`, {
				path: relative,
				bytes: stats.size,
				maxBytes: MAX_BACKUP_FILE_BYTES,
			});
		}
		totalBytes += stats.size;
		if (totalBytes > MAX_BACKUP_TOTAL_BYTES) {
			throw new WorkflowOperationError("INVALID_INPUT", "backup total size exceeds limit");
		}
		const bytes = readFileSync(resolved.absolutePath);
		const sha256 = sha256Hex(bytes);
		const storedPath = `${backupRef}/files/${relative}`;
		const target = prepareWriteTarget(ctx, storedPath);
		writeFileAtomicSafe(ctx, storedPath, bytes.toString("utf8"), { mode: 0o600 });
		const readBack = readFileSync(target.absolutePath);
		if (sha256Hex(readBack) !== sha256) {
			throw new WorkflowOperationError("IO_FAILED", `backup readback mismatch: ${relative}`, { path: relative });
		}
		files.push({ path: relative, sha256, bytes: stats.size });
	}
	const manifest: ManuscriptBackupManifest = {
		schemaVersion: MANUSCRIPT_BACKUP_SCHEMA_VERSION,
		backupId,
		createdAt,
		action: options.action,
		...(options.reason !== undefined ? { reason: options.reason } : {}),
		files,
	};
	writeFileAtomicSafe(ctx, manifestPath, formatJson(manifest), { mode: 0o600 });
	return { manifest, manifestPath, backupRef };
}

function parseManifest(raw: string, manifestPath: string): ManuscriptBackupManifest {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		throw new WorkflowOperationError(
			"STATE_CORRUPT",
			`backup manifest is not valid JSON: ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `backup manifest is invalid: ${manifestPath}`);
	}
	const obj = parsed as Record<string, unknown>;
	if (obj.schemaVersion !== MANUSCRIPT_BACKUP_SCHEMA_VERSION) {
		throw new WorkflowOperationError("STATE_CORRUPT", `backup manifest schemaVersion invalid: ${manifestPath}`);
	}
	if (typeof obj.backupId !== "string" || !BACKUP_ID_PATTERN.test(obj.backupId)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `backup manifest backupId invalid: ${manifestPath}`);
	}
	if (typeof obj.createdAt !== "string" || typeof obj.action !== "string") {
		throw new WorkflowOperationError("STATE_CORRUPT", `backup manifest metadata invalid: ${manifestPath}`);
	}
	if (!Array.isArray(obj.files)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `backup manifest files invalid: ${manifestPath}`);
	}
	const files: ManuscriptBackupFileEntry[] = [];
	for (const item of obj.files) {
		if (typeof item !== "object" || item === null || Array.isArray(item)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `backup manifest file entry invalid: ${manifestPath}`);
		}
		const entry = item as Record<string, unknown>;
		if (
			typeof entry.path !== "string" ||
			typeof entry.sha256 !== "string" ||
			typeof entry.bytes !== "number" ||
			!Number.isInteger(entry.bytes) ||
			entry.bytes < 0
		) {
			throw new WorkflowOperationError("STATE_CORRUPT", `backup manifest file entry invalid: ${manifestPath}`);
		}
		files.push({ path: entry.path, sha256: entry.sha256, bytes: entry.bytes });
	}
	return {
		schemaVersion: MANUSCRIPT_BACKUP_SCHEMA_VERSION,
		backupId: obj.backupId,
		createdAt: obj.createdAt,
		action: obj.action,
		...(typeof obj.reason === "string" ? { reason: obj.reason } : {}),
		files,
	};
}

export function listManuscriptBackups(ctx: ManuscriptContext, limit = 20): ManuscriptBackupSummary[] {
	const resolved = resolveContainedPath(ctx, MANUSCRIPT_BACKUP_DIR, { allowMissing: true, expect: "dir" });
	if (!resolved.exists) return [];
	let entries: Dirent[];
	try {
		entries = readdirSync(resolved.absolutePath, { withFileTypes: true });
	} catch (error) {
		throw new WorkflowOperationError(
			"IO_FAILED",
			`backup directory could not be listed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const out: ManuscriptBackupSummary[] = [];
	for (const entry of [...entries].sort((a, b) => b.name.localeCompare(a.name))) {
		if (out.length >= limit) break;
		if (!entry.isDirectory() || !BACKUP_ID_PATTERN.test(entry.name)) continue;
		const manifestPath = `${MANUSCRIPT_BACKUP_DIR}/${entry.name}/manifest.json`;
		try {
			const raw = readTextSafe(ctx, manifestPath, { allowMissing: true, maxBytes: 512 * 1024 });
			if (raw === null) continue;
			const manifest = parseManifest(raw, manifestPath);
			out.push({
				backupId: manifest.backupId,
				createdAt: manifest.createdAt,
				action: manifest.action,
				...(manifest.reason !== undefined ? { reason: manifest.reason } : {}),
				manifestPath,
				fileCount: manifest.files.length,
				files: manifest.files.map((item) => item.path),
			});
		} catch {
			// Ignore malformed/orphan backup directories in read-only listings.
		}
	}
	return out;
}

export function readManuscriptBackup(
	ctx: ManuscriptContext,
	backupId: string,
): {
	readonly manifest: ManuscriptBackupManifest;
	readonly manifestPath: string;
	readonly backupRef: string;
	readonly files: readonly { readonly path: string; readonly content: string; readonly sha256: string }[];
} {
	if (typeof backupId !== "string" || !BACKUP_ID_PATTERN.test(backupId)) {
		throw new WorkflowOperationError("PATH_DENIED", "backupId must be a safe identifier", {
			field: "backupId",
			reason: "invalid_backup_id",
		});
	}
	const backupRef = `${MANUSCRIPT_BACKUP_DIR}/${backupId}`;
	const manifestPath = `${backupRef}/manifest.json`;
	const raw = readTextSafe(ctx, manifestPath, { allowMissing: false, maxBytes: 512 * 1024 });
	if (raw === null) throw new WorkflowOperationError("NOT_FOUND", `backup not found: ${backupId}`);
	const manifest = parseManifest(raw, manifestPath);
	if (manifest.backupId !== backupId) {
		throw new WorkflowOperationError("STATE_CORRUPT", "backup manifest id does not match directory", {
			backupId,
			manifestBackupId: manifest.backupId,
		});
	}
	const files: { path: string; content: string; sha256: string }[] = [];
	for (const entry of manifest.files) {
		const relative = normalizeManuscriptRelativePath(entry.path, "backup file path");
		if (!isRestorableManuscriptPath(relative)) {
			throw new WorkflowOperationError("PATH_DENIED", `backup entry path is protected: ${relative}`, {
				path: relative,
			});
		}
		const storedPath = `${backupRef}/files/${relative}`;
		const content = readTextSafe(ctx, storedPath, { allowMissing: false, maxBytes: MAX_BACKUP_FILE_BYTES });
		if (content === null) {
			throw new WorkflowOperationError("STATE_CORRUPT", `backup file missing: ${relative}`, { path: relative });
		}
		const sha256 = sha256Hex(content);
		if (sha256 !== entry.sha256) {
			throw new WorkflowOperationError("CONFLICT", `backup file hash mismatch: ${relative}`, {
				path: relative,
				expected: entry.sha256,
				actual: sha256,
			});
		}
		files.push({ path: relative, content, sha256 });
	}
	return { manifest, manifestPath, backupRef, files };
}

export interface CommitWriteSpec {
	readonly relativePath: string;
	readonly content: string;
	readonly mode?: number;
}

export interface CommitWritesOptions {
	readonly action: string;
	readonly reason?: string;
	readonly extraBackupPaths?: readonly string[];
}

export interface CommitWriteResult {
	readonly changed: boolean;
	readonly backupRef?: string;
	readonly backupId?: string;
	readonly files: readonly {
		readonly path: string;
		readonly sha256: string;
		readonly bytes: number;
		readonly changed: boolean;
	}[];
	readonly readBackOk: true;
}

export function commitManuscriptWrites(
	ctx: ManuscriptContext,
	writes: readonly CommitWriteSpec[],
	options: CommitWritesOptions,
): CommitWriteResult {
	const normalizedWrites = writes.map((write) => ({
		...write,
		relativePath: normalizeManuscriptRelativePath(write.relativePath, "writePath"),
	}));
	const previous = new Map<string, string | null>();
	const changedWrites: typeof normalizedWrites = [];
	for (const write of normalizedWrites) {
		const existing = readTextSafe(ctx, write.relativePath, { allowMissing: true });
		previous.set(write.relativePath, existing);
		if (existing !== write.content) changedWrites.push(write);
	}
	if (changedWrites.length === 0) {
		return {
			changed: false,
			files: normalizedWrites.map((write) => ({
				path: write.relativePath,
				sha256: `sha256:${sha256Hex(write.content)}`,
				bytes: Buffer.byteLength(write.content, "utf8"),
				changed: false,
			})),
			readBackOk: true,
		};
	}
	return withArtifacts(ctx.storage.projectRoot, changedWrites, () => {
		const existingPaths = normalizedWrites
			.filter((write) => (previous.get(write.relativePath) ?? null) !== null)
			.map((write) => write.relativePath);
		const backupInputs = [...new Set([...existingPaths, ...(options.extraBackupPaths ?? [])])];
		const backup =
			backupInputs.length > 0
				? createManuscriptBackup(ctx, {
						action: options.action,
						files: backupInputs,
						...(options.reason !== undefined ? { reason: options.reason } : {}),
					})
				: null;
		const createdDirs: string[] = [];
		const writtenPaths: string[] = [];
		try {
			for (const write of changedWrites) {
				const result = writeFileAtomicSafe(ctx, write.relativePath, write.content, {
					mode: write.mode ?? 0o644,
				});
				createdDirs.push(...result.createdDirs);
				writtenPaths.push(write.relativePath);
			}
			return {
				changed: true,
				...(backup !== null ? { backupRef: backup.backupRef, backupId: backup.manifest.backupId } : {}),
				files: normalizedWrites.map((write) => ({
					path: write.relativePath,
					sha256: `sha256:${sha256Hex(write.content)}`,
					bytes: Buffer.byteLength(write.content, "utf8"),
					changed: changedWrites.some((item) => item.relativePath === write.relativePath),
				})),
				readBackOk: true,
			};
		} catch (error) {
			let rollbackOk = true;
			for (const relative of [...writtenPaths].reverse()) {
				const oldContent = previous.get(relative) ?? null;
				try {
					if (oldContent === null) {
						const resolved = resolveContainedPath(ctx, relative, { allowMissing: true, expect: "file" });
						if (resolved.exists) unlinkSync(resolved.absolutePath);
					} else {
						writeFileAtomicSafe(ctx, relative, oldContent, { mode: 0o644 });
					}
				} catch {
					rollbackOk = false;
				}
			}
			cleanupEmptyDirs(createdDirs);
			if (!rollbackOk) {
				throw new WorkflowOperationError(
					"IO_FAILED",
					`${options.action} write failed and rollback failed: ${error instanceof Error ? error.message : String(error)}`,
					{ partialFailure: true, reason: "rollback_failed" },
				);
			}
			if (error instanceof WorkflowOperationError) throw error;
			throw new WorkflowOperationError(
				"IO_FAILED",
				`${options.action} write failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	});
}
