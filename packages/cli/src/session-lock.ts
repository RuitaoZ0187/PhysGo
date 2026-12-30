// Per-session single-writer lease for a persisted session file.
//
// Lock lifecycle:
//  - `${sessionFile}.lock` is created atomically with O_CREAT|O_EXCL|O_NOFOLLOW
//    and mode 0600. Its JSON body is the SessionLockHolder record.
//  - A second acquire for the same lock path in this process is reported as
//    held through a module-level active map (so tests can model two terminals).
//  - Existing locks are inspected fail-closed: symlink/non-regular files,
//    oversized bodies, invalid JSON and invalid fields are all `corrupt` and
//    never reclaimed.
//  - A stale lock (dead pid or mismatched processStartTime) is moved aside with
//    an atomic rename to a unique `.stale-*` name after re-reading and
//    verifying its token, then a fresh lock is created with O_EXCL. A racing
//    fresh lock is never deleted.
//  - release() unlinks only when the current file is still a regular file with
//    the same device/inode, token and sessionId; it is idempotent and never
//    removes a foreign lock.

import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { hostname as osHostname } from "node:os";
import { dirname, resolve } from "node:path";

export interface SessionLockHolder {
	pid: number;
	token: string;
	sessionId: string;
	acquiredAt: number;
	hostname?: string;
	processStartTime?: string;
}

export interface SessionLockLease {
	readonly lockPath: string;
	readonly sessionId: string;
	readonly token: string;
	readonly holder: SessionLockHolder;
	verify(): boolean;
	release(): void;
}

export type SessionLockAcquire =
	| { ok: true; lease: SessionLockLease; reclaimed?: SessionLockHolder }
	| { ok: false; reason: "held"; holder: SessionLockHolder }
	| { ok: false; reason: "error"; message: string };

export interface SessionLockInspectOptions {
	isPidAlive?: (pid: number) => boolean;
	readProcessStartTime?: (pid: number) => string | undefined;
	maxLockBytes?: number;
}

export interface SessionLockInspectResult {
	state: "absent" | "active" | "stale" | "corrupt";
	holder?: SessionLockHolder;
	lockPath: string;
	error?: string;
}

export interface SessionLockAcquireOptions {
	sessionFile: string;
	sessionId: string;
	pid?: number;
	hostname?: string;
	now?: () => number;
	isPidAlive?: (pid: number) => boolean;
	readProcessStartTime?: (pid: number) => string | undefined;
	maxLockBytes?: number;
}

interface ActiveEntry {
	holder: SessionLockHolder;
	token: string;
}

const DEFAULT_MAX_LOCK_BYTES = 64 * 1024;

// Shared across independently loaded copies of this module in the same process.
const ACTIVE_LEASES = (() => {
	const key = Symbol.for("physgo.sessionWriteLock.activeLeases");
	const holder = globalThis as Record<symbol, unknown>;
	if (!(holder[key] instanceof Map)) holder[key] = new Map<string, ActiveEntry>();
	return holder[key] as Map<string, ActiveEntry>;
})();

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function errorCode(error: unknown): string | undefined {
	if (error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string") {
		return (error as { code: string }).code;
	}
	return undefined;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error ?? "unknown error");
}

function isValidPid(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function normalizeMaxLockBytes(value: unknown): number {
	if (value === undefined) return DEFAULT_MAX_LOCK_BYTES;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
		throw new Error("maxLockBytes must be a positive safe integer");
	}
	return value;
}

export function sessionWriteLockPath(sessionFile: string): string {
	if (typeof sessionFile !== "string" || sessionFile.trim().length === 0 || sessionFile.includes("\0")) {
		throw new Error("sessionFile must be a non-empty path string without NUL bytes");
	}
	return `${sessionFile}.lock`;
}

function defaultIsPidAlive(pid: number): boolean {
	if (!isValidPid(pid)) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = errorCode(error);
		if (code === "EPERM") return true;
		if (code === "ESRCH") return false;
		// Fail closed: an unknown probe error is treated as a live process.
		return true;
	}
}

/** Linux `/proc/<pid>/stat` field 22 (starttime); best-effort, undefined elsewhere. */
function defaultReadProcessStartTime(pid: number): string | undefined {
	if (process.platform !== "linux" || !isValidPid(pid)) return undefined;
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const closeParen = stat.lastIndexOf(")");
		if (closeParen < 0) return undefined;
		const fields = stat
			.slice(closeParen + 1)
			.trim()
			.split(/\s+/);
		// fields[0] is field 3 (state), so field 22 is index 19.
		const startTime = fields[19];
		return typeof startTime === "string" && startTime.length > 0 ? startTime : undefined;
	} catch {
		return undefined;
	}
}

function normalizeHolder(parsed: unknown): { holder: SessionLockHolder } | { error: string } {
	if (!isPlainObject(parsed)) return { error: "lock file must contain a JSON object" };
	if (!isValidPid(parsed.pid)) return { error: "lock pid is invalid" };
	if (!isNonEmptyString(parsed.token)) return { error: "lock token is invalid" };
	if (!isNonEmptyString(parsed.sessionId)) return { error: "lock sessionId is invalid" };
	if (typeof parsed.acquiredAt !== "number" || !Number.isFinite(parsed.acquiredAt) || parsed.acquiredAt < 0) {
		return { error: "lock acquiredAt is invalid" };
	}
	if (parsed.hostname !== undefined && !isNonEmptyString(parsed.hostname)) {
		return { error: "lock hostname is invalid" };
	}
	if (parsed.processStartTime !== undefined && !isNonEmptyString(parsed.processStartTime)) {
		return { error: "lock processStartTime is invalid" };
	}
	const holder: SessionLockHolder = {
		pid: parsed.pid,
		token: parsed.token,
		sessionId: parsed.sessionId,
		acquiredAt: parsed.acquiredAt,
	};
	if (parsed.hostname !== undefined) holder.hostname = parsed.hostname;
	if (parsed.processStartTime !== undefined) holder.processStartTime = parsed.processStartTime;
	return { holder };
}

type LockReadResult =
	| { kind: "absent" }
	| { kind: "corrupt"; error: string }
	| { kind: "holder"; holder: SessionLockHolder; dev: number; ino: number };

function readLockFile(lockPath: string, maxLockBytes: number): LockReadResult {
	let fd: number | undefined;
	try {
		const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
		fd = openSync(lockPath, flags);
		const stat = fstatSync(fd);
		if (!stat.isFile()) return { kind: "corrupt", error: "lock path is not a regular file" };
		if (stat.nlink !== 1) return { kind: "corrupt", error: "lock file has unexpected hard links" };
		if (stat.size > maxLockBytes) {
			return { kind: "corrupt", error: `lock file exceeds maxLockBytes (${maxLockBytes})` };
		}
		const chunks: Buffer[] = [];
		let total = 0;
		const buffer = Buffer.allocUnsafe(Math.min(8192, maxLockBytes + 1));
		while (true) {
			const count = readSync(fd, buffer, 0, buffer.length, null);
			if (count === 0) break;
			total += count;
			if (total > maxLockBytes) {
				return { kind: "corrupt", error: `lock file exceeds maxLockBytes (${maxLockBytes})` };
			}
			chunks.push(Buffer.from(buffer.subarray(0, count)));
		}
		const text = Buffer.concat(chunks).toString("utf8");
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			return { kind: "corrupt", error: "lock file is not valid JSON" };
		}
		const normalized = normalizeHolder(parsed);
		if ("error" in normalized) return { kind: "corrupt", error: normalized.error };
		return { kind: "holder", holder: normalized.holder, dev: stat.dev, ino: stat.ino };
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT") return { kind: "absent" };
		if (code === "ELOOP") return { kind: "corrupt", error: "lock path is a symbolic link" };
		if (code === "EISDIR") return { kind: "corrupt", error: "lock path is a directory" };
		if (code === "ENOTDIR") return { kind: "corrupt", error: "lock parent is not a directory" };
		return { kind: "corrupt", error: `cannot read lock file: ${errorMessage(error)}` };
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore close error during read
			}
		}
	}
}

interface InspectDeps {
	isPidAlive: (pid: number) => boolean;
	readProcessStartTime: (pid: number) => string | undefined;
	maxLockBytes: number;
}

function inspectWithDeps(lockPath: string, deps: InspectDeps): SessionLockInspectResult {
	const result = readLockFile(lockPath, deps.maxLockBytes);
	if (result.kind === "absent") return { state: "absent", lockPath };
	if (result.kind === "corrupt") return { state: "corrupt", lockPath, error: result.error };
	const holder = result.holder;
	let alive: boolean;
	try {
		alive = deps.isPidAlive(holder.pid);
	} catch {
		// Fail closed: an injected probe that throws is treated as a live pid.
		alive = true;
	}
	if (!alive) return { state: "stale", lockPath, holder };
	if (holder.processStartTime !== undefined) {
		let current: string | undefined;
		try {
			current = deps.readProcessStartTime(holder.pid);
		} catch {
			current = undefined;
		}
		if (current === undefined || current !== holder.processStartTime) {
			return { state: "stale", lockPath, holder };
		}
	}
	return { state: "active", lockPath, holder };
}

function resolveInspectDeps(options: SessionLockInspectOptions | undefined): InspectDeps {
	if (options !== undefined && (options === null || typeof options !== "object" || Array.isArray(options))) {
		throw new Error("inspect options must be an object");
	}
	const opts = options ?? {};
	const isPidAlive = opts.isPidAlive;
	const readProcessStartTime = opts.readProcessStartTime;
	if (isPidAlive !== undefined && typeof isPidAlive !== "function") {
		throw new Error("isPidAlive must be a function");
	}
	if (readProcessStartTime !== undefined && typeof readProcessStartTime !== "function") {
		throw new Error("readProcessStartTime must be a function");
	}
	return {
		isPidAlive: isPidAlive ?? defaultIsPidAlive,
		readProcessStartTime: readProcessStartTime ?? defaultReadProcessStartTime,
		maxLockBytes: normalizeMaxLockBytes(opts.maxLockBytes),
	};
}

export function inspectSessionWriteLock(
	lockPath: string,
	options?: SessionLockInspectOptions,
): SessionLockInspectResult {
	if (typeof lockPath !== "string" || lockPath.trim().length === 0 || lockPath.includes("\0")) {
		throw new Error("lockPath must be a non-empty path string without NUL bytes");
	}
	return inspectWithDeps(lockPath, resolveInspectDeps(options));
}

function assertSafeLockParent(lockPath: string): string | undefined {
	const parent = dirname(lockPath);
	let stats: ReturnType<typeof lstatSync>;
	try {
		stats = lstatSync(parent);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return `lock parent directory does not exist: ${parent}`;
		return `cannot inspect lock parent directory: ${errorMessage(error)}`;
	}
	if (stats.isSymbolicLink()) return `lock parent directory is a symbolic link: ${parent}`;
	if (!stats.isDirectory()) return `lock parent is not a directory: ${parent}`;
	return undefined;
}

type CreateLockResult =
	| { ok: true; dev: number; ino: number }
	| { ok: false; reason: "exists" }
	| { ok: false; reason: "error"; message: string };

function createLockFile(lockPath: string, holder: SessionLockHolder, maxLockBytes: number): CreateLockResult {
	const serialized = `${JSON.stringify(holder)}\n`;
	if (Buffer.byteLength(serialized, "utf8") > maxLockBytes) {
		return { ok: false, reason: "error", message: `lock record exceeds maxLockBytes (${maxLockBytes})` };
	}
	let fd: number | undefined;
	let created = false;
	try {
		const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
		fd = openSync(lockPath, flags, 0o600);
		created = true;
		fchmodSync(fd, 0o600);
		const data = Buffer.from(serialized, "utf8");
		let written = 0;
		while (written < data.length) {
			written += writeSync(fd, data, written, data.length - written);
		}
		fsyncSync(fd);
		const info = fstatSync(fd);
		closeSync(fd);
		fd = undefined;
		return { ok: true, dev: info.dev, ino: info.ino };
	} catch (error) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore close error during cleanup
			}
		}
		const code = errorCode(error);
		if (code === "EEXIST" || code === "ELOOP") {
			return { ok: false, reason: "exists" };
		}
		if (created) {
			try {
				unlinkSync(lockPath);
			} catch {
				// best-effort cleanup of the file this call created
			}
		}
		return {
			ok: false,
			reason: "error",
			message: `cannot create session write lock: ${errorMessage(error)}`,
		};
	}
}

interface ValidatedAcquireOptions {
	sessionFile: string;
	sessionId: string;
	pid: number;
	hostname: string;
	now: () => number;
	isPidAlive: (pid: number) => boolean;
	readProcessStartTime: (pid: number) => string | undefined;
	maxLockBytes: number;
}

function validateAcquireOptions(
	options: SessionLockAcquireOptions,
): { error: string } | { ok: true; value: ValidatedAcquireOptions } {
	if (!isPlainObject(options)) return { error: "acquire options must be an object" };
	const { sessionFile, sessionId, pid, hostname, now, isPidAlive, readProcessStartTime, maxLockBytes } = options;
	if (typeof sessionFile !== "string" || sessionFile.trim().length === 0 || sessionFile.includes("\0")) {
		return { error: "sessionFile must be a non-empty path string without NUL bytes" };
	}
	if (typeof sessionId !== "string" || sessionId.trim().length === 0 || sessionId.includes("\0")) {
		return { error: "sessionId must be a non-empty string without NUL bytes" };
	}
	const resolvedPid = pid === undefined ? process.pid : pid;
	if (!isValidPid(resolvedPid)) return { error: "pid must be a positive safe integer" };
	const resolvedHostname = hostname === undefined ? osHostname() : hostname;
	if (typeof resolvedHostname !== "string" || resolvedHostname.includes("\0")) {
		return { error: "hostname must be a string without NUL bytes" };
	}
	if (now !== undefined && typeof now !== "function") return { error: "now must be a function" };
	if (isPidAlive !== undefined && typeof isPidAlive !== "function") {
		return { error: "isPidAlive must be a function" };
	}
	if (readProcessStartTime !== undefined && typeof readProcessStartTime !== "function") {
		return { error: "readProcessStartTime must be a function" };
	}
	let resolvedMaxLockBytes: number;
	try {
		resolvedMaxLockBytes = normalizeMaxLockBytes(maxLockBytes);
	} catch (error) {
		return { error: errorMessage(error) };
	}
	return {
		ok: true,
		value: {
			sessionFile,
			sessionId,
			pid: resolvedPid,
			hostname: resolvedHostname,
			now: now ?? (() => Date.now()),
			isPidAlive: isPidAlive ?? defaultIsPidAlive,
			readProcessStartTime: readProcessStartTime ?? defaultReadProcessStartTime,
			maxLockBytes: resolvedMaxLockBytes,
		},
	};
}

function safeReadProcessStartTime(fn: (pid: number) => string | undefined, pid: number): string | undefined {
	try {
		const value = fn(pid);
		return typeof value === "string" && value.length > 0 ? value : undefined;
	} catch {
		return undefined;
	}
}

function buildLease(input: {
	lockPath: string;
	key: string;
	sessionId: string;
	holder: SessionLockHolder;
	dev: number;
	ino: number;
	maxLockBytes: number;
}): SessionLockLease {
	const { lockPath, key, sessionId, holder, dev, ino, maxLockBytes } = input;
	let released = false;

	return {
		lockPath,
		sessionId,
		token: holder.token,
		holder: { ...holder },
		verify(): boolean {
			if (released) return false;
			const read = readLockFile(lockPath, maxLockBytes);
			if (read.kind !== "holder") return false;
			return read.holder.token === holder.token && read.holder.sessionId === sessionId;
		},
		release(): void {
			if (released) return;
			released = true;
			const active = ACTIVE_LEASES.get(key);
			if (active && active.token === holder.token) ACTIVE_LEASES.delete(key);
			const read = readLockFile(lockPath, maxLockBytes);
			if (read.kind !== "holder") return;
			if (read.holder.token !== holder.token || read.holder.sessionId !== sessionId) return;
			if (read.dev !== dev || read.ino !== ino) return;
			try {
				unlinkSync(lockPath);
			} catch (error) {
				if (errorCode(error) === "ENOENT") return;
				// Fail closed: leave the file in place if unlink fails.
			}
		},
	};
}

export function acquireSessionWriteLock(options: SessionLockAcquireOptions): SessionLockAcquire {
	const validated = validateAcquireOptions(options);
	if ("error" in validated) return { ok: false, reason: "error", message: validated.error };
	const opts = validated.value;

	let lockPath: string;
	try {
		lockPath = sessionWriteLockPath(opts.sessionFile);
	} catch (error) {
		return { ok: false, reason: "error", message: errorMessage(error) };
	}
	const key = resolve(lockPath);
	const existingActive = ACTIVE_LEASES.get(key);
	if (existingActive) {
		return { ok: false, reason: "held", holder: { ...existingActive.holder } };
	}
	const parentError = assertSafeLockParent(lockPath);
	if (parentError) return { ok: false, reason: "error", message: parentError };

	const deps: InspectDeps = {
		isPidAlive: opts.isPidAlive,
		readProcessStartTime: opts.readProcessStartTime,
		maxLockBytes: opts.maxLockBytes,
	};

	for (let attempt = 0; attempt < 2; attempt++) {
		const active = ACTIVE_LEASES.get(key);
		if (active) return { ok: false, reason: "held", holder: { ...active.holder } };

		let acquiredAt: number;
		try {
			acquiredAt = opts.now();
		} catch (error) {
			return { ok: false, reason: "error", message: `now() threw: ${errorMessage(error)}` };
		}
		if (typeof acquiredAt !== "number" || !Number.isFinite(acquiredAt) || acquiredAt < 0) {
			return { ok: false, reason: "error", message: "now() must return a finite non-negative timestamp" };
		}
		const token = randomUUID();
		const processStartTime = safeReadProcessStartTime(opts.readProcessStartTime, opts.pid);
		const holder: SessionLockHolder = {
			pid: opts.pid,
			token,
			sessionId: opts.sessionId,
			acquiredAt,
			...(opts.hostname.length > 0 ? { hostname: opts.hostname } : {}),
			...(processStartTime !== undefined ? { processStartTime } : {}),
		};

		const created = createLockFile(lockPath, holder, opts.maxLockBytes);
		if (created.ok) {
			ACTIVE_LEASES.set(key, { holder, token });
			const lease = buildLease({
				lockPath,
				key,
				sessionId: opts.sessionId,
				holder,
				dev: created.dev,
				ino: created.ino,
				maxLockBytes: opts.maxLockBytes,
			});
			return { ok: true, lease };
		}
		if (created.reason === "error") {
			return { ok: false, reason: "error", message: created.message };
		}

		// The lock path already existed (or is a symlink). Inspect fail-closed.
		const inspected = inspectWithDeps(lockPath, deps);
		if (inspected.state === "active" && inspected.holder) {
			return { ok: false, reason: "held", holder: { ...inspected.holder } };
		}
		if (inspected.state === "corrupt") {
			return {
				ok: false,
				reason: "error",
				message: inspected.error ?? "existing session write lock is corrupt",
			};
		}
		if (inspected.state === "absent") continue;
		if (inspected.state !== "stale" || !inspected.holder) {
			return { ok: false, reason: "error", message: "unexpected session write lock state" };
		}

		const staleHolder = { ...inspected.holder };
		// Re-read and confirm the exact stale token before moving it aside.
		const recheck = inspectWithDeps(lockPath, deps);
		if (recheck.state === "active" && recheck.holder) {
			return { ok: false, reason: "held", holder: { ...recheck.holder } };
		}
		if (recheck.state === "corrupt") {
			return { ok: false, reason: "error", message: recheck.error ?? "session write lock became corrupt" };
		}
		if (recheck.state === "absent") continue;
		if (
			recheck.state !== "stale" ||
			!recheck.holder ||
			recheck.holder.token !== staleHolder.token ||
			recheck.holder.sessionId !== staleHolder.sessionId
		) {
			continue;
		}

		const stalePath = `${lockPath}.stale-${process.pid}-${randomUUID()}`;
		try {
			renameSync(lockPath, stalePath);
		} catch (error) {
			if (errorCode(error) === "ENOENT") continue;
			return { ok: false, reason: "error", message: `cannot move stale lock aside: ${errorMessage(error)}` };
		}

		// Verify we moved the expected stale lock, not a fresh lock created by a racer.
		const moved = readLockFile(stalePath, opts.maxLockBytes);
		if (
			moved.kind !== "holder" ||
			moved.holder.token !== staleHolder.token ||
			moved.holder.sessionId !== staleHolder.sessionId
		) {
			// Best-effort restore of the moved file only if the lock path is still free.
			try {
				linkSync(stalePath, lockPath);
				try {
					unlinkSync(stalePath);
				} catch {
					// ignore cleanup error
				}
			} catch (restoreError) {
				if (errorCode(restoreError) !== "EEXIST") {
					// keep the moved file at stalePath; never delete foreign content
				}
			}
			const raced = inspectWithDeps(lockPath, deps);
			if (raced.state === "active" && raced.holder) {
				return { ok: false, reason: "held", holder: { ...raced.holder } };
			}
			return { ok: false, reason: "error", message: "stale lock changed during reclaim; refusing to steal" };
		}

		const replacement = createLockFile(lockPath, holder, opts.maxLockBytes);
		if (replacement.ok) {
			try {
				unlinkSync(stalePath);
			} catch {
				// old stale record cleanup is best-effort
			}
			ACTIVE_LEASES.set(key, { holder, token });
			const lease = buildLease({
				lockPath,
				key,
				sessionId: opts.sessionId,
				holder,
				dev: replacement.dev,
				ino: replacement.ino,
				maxLockBytes: opts.maxLockBytes,
			});
			return { ok: true, lease, reclaimed: staleHolder };
		}
		try {
			unlinkSync(stalePath);
		} catch {
			// ignore stale cleanup error
		}
		if (replacement.reason === "error") {
			return {
				ok: false,
				reason: "error",
				message: replacement.message,
			};
		}
		// A racer created a new lock between rename and O_EXCL; do not touch it.
		// Retry the loop once; the next inspect will report held if it is active.
	}

	const finalInspect = inspectWithDeps(lockPath, deps);
	if (finalInspect.state === "active" && finalInspect.holder) {
		return { ok: false, reason: "held", holder: { ...finalInspect.holder } };
	}
	if (finalInspect.state === "corrupt") {
		return {
			ok: false,
			reason: "error",
			message: finalInspect.error ?? "existing session write lock is corrupt",
		};
	}
	return { ok: false, reason: "error", message: "session write lock contention persisted after retry" };
}
