// Storage primitives: path containment, atomic writes, backups and lightweight project lock.

import { createHash, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { type ClockPort, WorkflowOperationError } from "../contracts/ports.ts";
import {
	bindLockRelease,
	closeSync,
	copyFileSync,
	existsSync,
	fsyncSync,
	ftruncateSync,
	lstatSync,
	mkdirSync,
	openSync,
	publishNewSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmdirSync,
	statSync,
	unlinkSync,
	writeSync,
} from "../files.ts";

export interface StoragePaths {
	readonly projectRoot: string;
	readonly stateDir: string;
	readonly statePath: string;
	readonly workflowDir: string;
	readonly backupsDir: string;
	readonly phasesDir: string;
	readonly recordsDir: string;
	readonly referencesDir: string;
	readonly guidesDir: string;
	readonly archivedDir: string;
	readonly roadmapPath: string;
	readonly contextPath: string;
	readonly projectPath: string;
	/** Formal manuscript engineering root (Full v2): main.tex/main.pdf/ref.bib/build/figures/backup. */
	readonly projectDir: string;
	/** Host connector non-sensitive metadata (bindings/ledgers/audit), under state/.workflow. */
	readonly connectorsDir: string;
}

export interface BackupRef {
	readonly kind: "state" | "files";
	readonly relativePath: string;
	readonly createdAt: string;
	readonly files?: readonly string[];
}

export interface LockOptions {
	readonly clock?: ClockPort;
	readonly leaseMs?: number;
	readonly graceMs?: number;
	readonly runId?: string | null;
	/** Internal option for explicit-root subsystems (defaults to lock.json). */
	readonly lockFileName?: string;
}

interface LockRecord {
	readonly schemaVersion: "pg-lock-1";
	readonly pid: number;
	readonly hostname: string;
	readonly token: string;
	readonly op: string;
	readonly runId: string | null;
	readonly acquiredAt: string;
	readonly expiresAt: string;
}

const DEFAULT_LEASE_MS = 60_000;

const DEFAULT_GRACE_MS = 300_000;

const STATE_BACKUP_KEEP = 10;

const FILE_BACKUP_KEEP = 10;

const RELATIVE_SEGMENT_PATTERN = /^(?!\.{1,2}$)[^/\\\u0000-\u001f\u007f]+$/;

export function resolveStoragePaths(projectRoot: string): StoragePaths {
	if (typeof projectRoot !== "string" || projectRoot.length === 0 || projectRoot.includes("\u0000")) {
		throw new WorkflowOperationError("PATH_DENIED", "projectRoot must be a non-empty path without NUL");
	}
	if (!isAbsolute(projectRoot)) {
		throw new WorkflowOperationError("PATH_DENIED", "projectRoot must be an explicit absolute path");
	}
	const normalized = resolve(projectRoot);
	const stateDir = join(normalized, "state");
	return {
		projectRoot: normalized,
		stateDir,
		statePath: join(stateDir, "state.json"),
		workflowDir: join(stateDir, ".workflow"),
		backupsDir: join(stateDir, "backups"),
		phasesDir: join(normalized, "phases"),
		recordsDir: join(normalized, "records"),
		referencesDir: join(normalized, "references"),
		guidesDir: join(normalized, "guides"),
		archivedDir: join(normalized, "archived"),
		roadmapPath: join(normalized, "ROADMAP.md"),
		contextPath: join(normalized, "CONTEXT.md"),
		projectPath: join(normalized, "PROJECT.md"),
		projectDir: join(normalized, "project"),
		connectorsDir: join(stateDir, ".workflow", "connectors"),
	};
}

export function sha256Hex(data: string | Uint8Array): string {
	return createHash("sha256").update(data).digest("hex");
}

export function canonicalJson(value: unknown): string {
	return JSON.stringify(sortJsonValue(value));
}

function sortJsonValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map((item) => sortJsonValue(item));
	if (value !== null && typeof value === "object") {
		const record = value as Record<string, unknown>;
		const sorted: Record<string, unknown> = {};
		for (const key of Object.keys(record).sort()) {
			sorted[key] = sortJsonValue(record[key]);
		}
		return sorted;
	}
	return value;
}

export function formatJson(value: unknown): string {
	return `${JSON.stringify(value, null, 2)}\n`;
}

export function sanitizeRelativePath(value: string): string {
	if (typeof value !== "string" || value.length === 0 || value.includes("\u0000")) {
		throw new WorkflowOperationError("PATH_DENIED", "relative path must be non-empty without NUL");
	}
	if (value.includes("\\")) {
		throw new WorkflowOperationError("PATH_DENIED", "backslash paths are not allowed");
	}
	if (value.startsWith("/") || /^[A-Za-z]:/.test(value) || value.includes("://")) {
		throw new WorkflowOperationError("PATH_DENIED", "absolute/URL paths are not allowed");
	}
	const segments = value.split("/");
	for (const segment of segments) {
		if (!RELATIVE_SEGMENT_PATTERN.test(segment)) {
			throw new WorkflowOperationError("PATH_DENIED", `invalid path segment: ${segment}`);
		}
	}
	return segments.join("/");
}

function isWithinRoot(rootReal: string, candidate: string): boolean {
	return candidate === rootReal || candidate.startsWith(`${rootReal}${sep}`);
}

export interface ResolvePathOptions {
	readonly allowMissing?: boolean;
	readonly forWrite?: boolean;
}

/** Resolve a project-relative POSIX path inside an explicit root, rejecting symlink escapes. */
export function resolvePathInsideRoot(
	rootDir: string,
	relativePath: string,
	options: ResolvePathOptions = {},
): { readonly absolutePath: string; readonly relativePath: string; readonly rootReal: string } {
	const relative = sanitizeRelativePath(relativePath);
	if (!existsSync(rootDir)) {
		throw new WorkflowOperationError("NOT_FOUND", "root directory does not exist", { rootDir });
	}
	const rootReal = realpathSync(rootDir);
	const lexical = resolve(rootReal, ...relative.split("/"));
	if (!isWithinRoot(rootReal, lexical)) {
		throw new WorkflowOperationError("PATH_DENIED", "path escapes root");
	}
	if (existsSync(lexical)) {
		if (options.forWrite && lstatSync(lexical).isSymbolicLink()) {
			throw new WorkflowOperationError("PATH_DENIED", "write target must not be a symlink");
		}
		const real = realpathSync(lexical);
		if (!isWithinRoot(rootReal, real)) {
			throw new WorkflowOperationError("PATH_DENIED", "symlink target escapes root");
		}
		return { absolutePath: real, relativePath: relative, rootReal };
	}
	if (!options.allowMissing && !options.forWrite) {
		throw new WorkflowOperationError("NOT_FOUND", `path does not exist: ${relative}`);
	}
	let cursor = dirname(lexical);
	const missing: string[] = [basename(lexical)];
	while (!existsSync(cursor)) {
		missing.unshift(basename(cursor));
		const parent = dirname(cursor);
		if (parent === cursor) break;
		cursor = parent;
	}
	if (!existsSync(cursor)) {
		throw new WorkflowOperationError("PATH_DENIED", "no existing ancestor inside root");
	}
	const ancestorReal = realpathSync(cursor);
	if (!isWithinRoot(rootReal, ancestorReal)) {
		throw new WorkflowOperationError("PATH_DENIED", "ancestor symlink escapes root");
	}
	const absolutePath = join(ancestorReal, ...missing);
	if (!isWithinRoot(rootReal, absolutePath)) {
		throw new WorkflowOperationError("PATH_DENIED", "resolved path escapes root");
	}
	return { absolutePath, relativePath: relative, rootReal };
}

export function ensurePrivateDir(dirPath: string): void {
	mkdirSync(dirPath, { recursive: true, mode: 0o700 });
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
		// Directory fsync is best-effort; atomic rename already succeeded.
	}
}

export interface AtomicWriteOptions {
	readonly mode?: number;
	readonly createOnly?: boolean;
}

/** Write bytes to a temporary file in the same directory, fsync, then atomically rename. */
export function writeFileAtomic(
	absolutePath: string,
	content: string | Uint8Array,
	options: AtomicWriteOptions = {},
): void {
	const dir = dirname(absolutePath);
	if (!existsSync(dir)) {
		throw new WorkflowOperationError("IO_FAILED", `parent directory does not exist: ${dir}`);
	}
	const tempPath = join(dir, `.${basename(absolutePath)}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
	const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
	let fd: number | undefined;
	try {
		fd = openSync(tempPath, "wx", options.mode ?? 0o600);
		for (let offset = 0; offset < bytes.length; ) {
			const written = writeSync(fd, bytes, offset, bytes.length - offset);
			if (written <= 0) throw new Error("Failed to write all staged bytes");
			offset += written;
		}
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		if (options.createOnly) publishNewSync(tempPath, absolutePath);
		else renameSync(tempPath, absolutePath);
		fsyncDirectoryBestEffort(dir);
	} catch (error) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore close error while handling the original failure
			}
		}
		try {
			if (existsSync(tempPath)) unlinkSync(tempPath);
		} catch {
			// best-effort temp cleanup
		}
		throw new WorkflowOperationError(
			options.createOnly && (error as NodeJS.ErrnoException)?.code === "EEXIST" ? "CONFLICT" : "IO_FAILED",
			`atomic write failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export function readTextFileIfExists(absolutePath: string): string | null {
	if (!existsSync(absolutePath)) return null;
	try {
		return readFileSync(absolutePath, "utf8");
	} catch (error) {
		throw new WorkflowOperationError(
			"IO_FAILED",
			`failed to read file: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

function defaultNowIso(): string {
	return new Date().toISOString();
}

function lockNow(clock?: ClockPort): string {
	const value = clock ? clock.now() : defaultNowIso();
	const timestamp = Date.parse(value);
	if (Number.isNaN(timestamp)) {
		throw new WorkflowOperationError("INVALID_INPUT", "clock returned invalid ISO timestamp");
	}
	return new Date(timestamp).toISOString();
}

function readLockRecord(lockPath: string): { raw: string; record: LockRecord | null; mtimeMs: number } {
	const raw = readFileSync(lockPath, "utf8");
	const mtimeMs = statSync(lockPath).mtimeMs;
	try {
		const parsed = JSON.parse(raw) as Partial<LockRecord>;
		if (
			parsed.schemaVersion === "pg-lock-1" &&
			typeof parsed.pid === "number" &&
			typeof parsed.hostname === "string" &&
			typeof parsed.token === "string" &&
			typeof parsed.acquiredAt === "string" &&
			typeof parsed.expiresAt === "string" &&
			typeof parsed.op === "string"
		) {
			return { raw, record: parsed as LockRecord, mtimeMs };
		}
	} catch {
		// malformed lock handled by caller
	}
	return { raw, record: null, mtimeMs };
}

function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "EPERM";
	}
}

function isStaleLock(
	info: { readonly record: LockRecord | null; readonly mtimeMs: number },
	nowMs: number,
	graceMs: number,
): boolean {
	if (!info.record) return nowMs - info.mtimeMs > graceMs;
	if (info.record.hostname === hostname()) return !isProcessAlive(info.record.pid);
	if (Date.parse(info.record.expiresAt) <= nowMs) return true;
	return false;
}

/** Acquire the lightweight project lockfile for a write operation; read/preview paths must not call this. */
export async function withProjectLock<T>(
	paths: StoragePaths,
	op: string,
	fn: () => Promise<T> | T,
	options: LockOptions = {},
): Promise<T> {
	const lockFileName = options.lockFileName ?? "lock.json";
	if (
		lockFileName.length === 0 ||
		lockFileName.includes("/") ||
		lockFileName.includes("\\") ||
		lockFileName === "." ||
		lockFileName === ".."
	) {
		throw new WorkflowOperationError("INVALID_INPUT", "lockFileName must be a simple file name");
	}
	const workflowDirExisted = existsSync(paths.workflowDir);
	ensurePrivateDir(paths.workflowDir);
	try {
		const lockPath = join(paths.workflowDir, lockFileName);
		const claimPath = `${lockPath}.reclaim`;
		const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
		const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
		const clock = options.clock;
		const clockNow = lockNow(clock);
		const nowMs = Date.parse(clockNow);
		const token = randomBytes(16).toString("hex");
		const record: LockRecord = {
			schemaVersion: "pg-lock-1",
			pid: process.pid,
			hostname: hostname(),
			token,
			op,
			runId: options.runId ?? null,
			acquiredAt: clockNow,
			expiresAt: new Date(nowMs + leaseMs).toISOString(),
		};

		const writeExclusiveRecord = (targetPath: string, value: LockRecord): void => {
			const fd = openSync(targetPath, "wx", 0o600);
			try {
				writeSync(fd, Buffer.from(formatJson(value), "utf8"));
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
		};

		const reclaimToken = randomBytes(12).toString("hex");
		const acquireReclaimGuard = (): boolean => {
			// Fail-closed: an existing reclaim guard is never auto-deleted (removing a stale
			// guard read-then-unlink would itself be a TOCTOU race); manual cleanup is required.
			const guard: LockRecord = {
				schemaVersion: "pg-lock-1",
				pid: process.pid,
				hostname: hostname(),
				token: reclaimToken,
				op: `${op}.reclaim`,
				runId: options.runId ?? null,
				acquiredAt: lockNow(clock),
				expiresAt: new Date(Date.parse(lockNow(clock)) + Math.min(leaseMs, 10_000)).toISOString(),
			};
			try {
				writeExclusiveRecord(claimPath, guard);
				return true;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
				throw new WorkflowOperationError(
					"IO_FAILED",
					`failed to acquire reclaim guard: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		};
		const releaseReclaimGuard = (): void => {
			try {
				const current = readLockRecord(claimPath);
				if (current.record?.token === reclaimToken) unlinkSync(claimPath);
			} catch {
				// best effort
			}
		};

		let created = false;
		for (let attempt = 0; attempt < 2 && !created; attempt += 1) {
			try {
				writeExclusiveRecord(lockPath, record);
				created = true;
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
					throw new WorkflowOperationError(
						"IO_FAILED",
						`failed to acquire lock: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
				let info: { raw: string; record: LockRecord | null; mtimeMs: number };
				try {
					info = readLockRecord(lockPath);
				} catch {
					throw new WorkflowOperationError("LOCKED", "project lock exists and is not readable");
				}
				if (!isStaleLock(info, nowMs, graceMs)) {
					throw new WorkflowOperationError("LOCKED", "project lock is held by another writer");
				}
				if (!acquireReclaimGuard()) {
					throw new WorkflowOperationError(
						"LOCKED",
						`project lock reclaim guard is present (${lockFileName}.reclaim); if a previous writer crashed, remove the stale guard file manually before retrying`,
						{ reason: "LOCK_RECLAIM_GUARD_PRESENT", lockFileName: `${lockFileName}.reclaim` },
					);
				}
				try {
					const current = readLockRecord(lockPath);
					if (current.raw !== info.raw) {
						throw new WorkflowOperationError("LOCKED", "project lock changed while reclaiming stale lock");
					}
					if (!isStaleLock(current, nowMs, graceMs)) {
						throw new WorkflowOperationError("LOCKED", "project lock is no longer stale");
					}
					const stalePath = `${lockPath}.stale-${randomBytes(4).toString("hex")}`;
					renameSync(lockPath, stalePath);
					unlinkSync(stalePath);
				} catch (error) {
					if (error instanceof WorkflowOperationError) throw error;
					throw new WorkflowOperationError("LOCKED", "failed to reclaim stale project lock");
				} finally {
					releaseReclaimGuard();
				}
				// Retry normal exclusive creation once; another writer may win fairly.
			}
		}

		if (!created) {
			throw new WorkflowOperationError("LOCKED", "project lock acquisition failed");
		}

		const release = bindLockRelease(lockPath, token);
		const renewLock = (): void => {
			let fd: number | null = null;
			try {
				// Conditional in-place renewal through the opened fd: if the path was replaced
				// by another writer after open, we only touch the old inode, never the new lock.
				fd = openSync(lockPath, "r+");
				const raw = readFileSync(fd, "utf8");
				let parsed: Partial<LockRecord>;
				try {
					parsed = JSON.parse(raw) as Partial<LockRecord>;
				} catch {
					return;
				}
				if (parsed.token !== token) return;
				const renewNowMs = Date.parse(lockNow(clock));
				const renewed: LockRecord = {
					...record,
					expiresAt: new Date(renewNowMs + leaseMs).toISOString(),
				};
				const payload = Buffer.from(formatJson(renewed), "utf8");
				ftruncateSync(fd, 0);
				writeSync(fd, payload, 0, payload.length, 0);
				fsyncSync(fd);
			} catch {
				// Renewal is best effort; release still verifies token ownership.
			} finally {
				if (fd !== null) {
					try {
						closeSync(fd);
					} catch {
						// ignore close errors
					}
				}
			}
		};
		let renewTimer: ReturnType<typeof setInterval> | null = null;
		if (leaseMs >= 30) {
			const intervalMs = Math.max(10, Math.min(Math.floor(leaseMs / 3), 20_000));
			renewTimer = setInterval(renewLock, intervalMs);
			renewTimer.unref?.();
		}

		try {
			return await fn();
		} finally {
			if (renewTimer) clearInterval(renewTimer);
			try {
				release();
			} catch {
				// Do not delete a lock we cannot prove we own.
			}
		}
	} finally {
		if (!workflowDirExisted) {
			try {
				if (existsSync(paths.workflowDir) && readdirSync(paths.workflowDir).length === 0) {
					rmdirSync(paths.workflowDir);
				}
			} catch {
				// best effort cleanup for transient workflow directory
			}
		}
	}
}

interface BackupIndexEntry {
	readonly name: string;
	readonly mtimeMs: number;
}

function pruneBackups(dirPath: string, keep: number): void {
	if (!existsSync(dirPath)) return;
	const entries: BackupIndexEntry[] = [];
	for (const name of readdirSync(dirPath)) {
		const full = join(dirPath, name);
		try {
			const stat = statSync(full);
			entries.push({ name, mtimeMs: stat.mtimeMs });
		} catch {
			// ignore transient entries
		}
	}
	entries.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
	for (const entry of entries.slice(keep)) {
		try {
			const full = join(dirPath, entry.name);
			if (statSync(full).isDirectory()) {
				// only managed snapshot directories are removed; keep simple non-recursive for files
				removeDirectoryBestEffort(full);
			} else {
				unlinkSync(full);
			}
		} catch {
			// best effort retention cleanup
		}
	}
}

function removeDirectoryBestEffort(dirPath: string): void {
	if (!existsSync(dirPath)) return;
	for (const name of readdirSync(dirPath)) {
		const full = join(dirPath, name);
		if (statSync(full).isDirectory()) removeDirectoryBestEffort(full);
		else unlinkSync(full);
	}
	try {
		rmdirSync(dirPath);
	} catch {
		// best effort cleanup
	}
}

function timestampForBackup(clock?: ClockPort): string {
	const now = lockNow(clock);
	return now.replace(/[:.]/g, "-");
}

/** Snapshot the current state.json before a write; returns null when state does not exist yet. */
export function createStateBackup(paths: StoragePaths, clock?: ClockPort): BackupRef | null {
	if (!existsSync(paths.statePath)) return null;
	const dir = join(paths.backupsDir, "state");
	ensurePrivateDir(dir);
	const createdAt = lockNow(clock);
	const name = `${timestampForBackup(clock)}-${randomBytes(3).toString("hex")}.json`;
	const target = join(dir, name);
	try {
		const bytes = readFileSync(paths.statePath);
		writeFileAtomic(target, bytes, { mode: 0o600 });
	} catch (error) {
		if (error instanceof WorkflowOperationError) throw error;
		throw new WorkflowOperationError(
			"IO_FAILED",
			`failed to create state backup: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	pruneBackups(dir, STATE_BACKUP_KEEP);
	return {
		kind: "state",
		relativePath: `state/backups/state/${name}`,
		createdAt,
	};
}

/** Snapshot existing project files before an overwrite/delete; missing files are skipped. */
export function createFilesBackup(paths: StoragePaths, relativePaths: readonly string[], clock?: ClockPort): BackupRef {
	const createdAt = lockNow(clock);
	const stamp = `${timestampForBackup(clock)}-${randomBytes(3).toString("hex")}`;
	const backupRoot = join(paths.backupsDir, "files", stamp);
	const copied: string[] = [];
	const rootReal = existsSync(paths.projectRoot) ? realpathSync(paths.projectRoot) : undefined;
	if (!rootReal) throw new WorkflowOperationError("NOT_FOUND", "project root does not exist");
	for (const relative of relativePaths) {
		const resolvedPath = resolvePathInsideRoot(rootReal, relative, { allowMissing: true });
		if (!existsSync(resolvedPath.absolutePath)) continue;
		const destination = join(backupRoot, ...resolvedPath.relativePath.split("/"));
		ensurePrivateDir(dirname(destination));
		copyFileSync(resolvedPath.absolutePath, destination);
		copied.push(resolvedPath.relativePath);
	}
	pruneBackups(join(paths.backupsDir, "files"), FILE_BACKUP_KEEP);
	return {
		kind: "files",
		relativePath: `state/backups/files/${stamp}`,
		createdAt,
		files: copied,
	};
}

export function resolveManagedBackupPath(paths: StoragePaths, relativePath: string): string {
	const relative = sanitizeRelativePath(relativePath);
	const allowedPrefixes = ["state/backups/", "state/.workflow/migrations/"];
	if (!allowedPrefixes.some((prefix) => relative.startsWith(prefix))) {
		throw new WorkflowOperationError("PATH_DENIED", "backup path must stay inside managed backup directories");
	}
	return resolvePathInsideRoot(paths.projectRoot, relative, { allowMissing: false }).absolutePath;
}

export function readProjectFile(paths: StoragePaths, relativePath: string): string | null {
	const resolvedPath = resolvePathInsideRoot(paths.projectRoot, relativePath, { allowMissing: true });
	if (!existsSync(resolvedPath.absolutePath)) return null;
	try {
		return readFileSync(resolvedPath.absolutePath, "utf8");
	} catch (error) {
		throw new WorkflowOperationError(
			"IO_FAILED",
			`failed to read file: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/** Restore a content file from its backup ref, or remove it if it was newly created. */
export function restoreProjectFile(paths: StoragePaths, relativePath: string, backupRef: BackupRef | null): void {
	const resolvedPath = resolvePathInsideRoot(paths.projectRoot, relativePath, { allowMissing: true, forWrite: true });
	if (backupRef?.files?.includes(resolvedPath.relativePath)) {
		const backupFile = resolvePathInsideRoot(
			paths.projectRoot,
			`${backupRef.relativePath}/${resolvedPath.relativePath}`,
			{ allowMissing: false },
		).absolutePath;
		writeFileAtomic(resolvedPath.absolutePath, readFileSync(backupFile), { mode: 0o644 });
		return;
	}
	if (existsSync(resolvedPath.absolutePath)) {
		unlinkSync(resolvedPath.absolutePath);
	}
}

export function isExistingRegularFile(absolutePath: string): boolean {
	try {
		return lstatSync(absolutePath).isFile();
	} catch {
		return false;
	}
}
