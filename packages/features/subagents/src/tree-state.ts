/**
 * Protected tree state for subagents (P2).
 *
 * Everything lives under `<agentDir>/physgo/subagents/`:
 *   trees/<treeId>/state.json          counters + ownerGeneration (source of truth for aliases)
 *   trees/<treeId>/slots/<machineId>.json  concurrency/owner leases
 *   trees/<treeId>/live/<machineId>.json   read-only UI projection (never a source of truth)
 *
 * All files are written atomically (temp + rename, 0600) with 0700 directories.
 * Cross-process mutation is serialised with an atomic mkdir lock (with stale
 * takeover and injectable timeout). No process spawning, no network, and no
 * implicit access to the real `~/.pi`.
 */
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import path from "node:path";

export const TREE_SCHEMA_VERSION = 1 as const;

export const SUBAGENT_ROLES = ["worker", "thinker", "reviewer", "codex", "discuss"] as const;
export type SubagentRole = (typeof SUBAGENT_ROLES)[number];

export const COUNTED_ROLES = ["worker", "thinker", "reviewer", "codex"] as const;
export type CountedRole = (typeof COUNTED_ROLES)[number];

export class TreeStateError extends Error {
	code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "TreeStateError";
		this.code = code;
	}
}

export class LockTimeoutError extends TreeStateError {
	constructor(message: string) {
		super("lock-timeout", message);
		this.name = "LockTimeoutError";
	}
}

export function isSubagentRole(value: unknown): value is SubagentRole {
	return typeof value === "string" && (SUBAGENT_ROLES as readonly string[]).includes(value);
}

export function assertRole(value: unknown): SubagentRole {
	if (!isSubagentRole(value)) {
		throw new TreeStateError("invalid-role", `invalid subagent role: ${String(value)}`);
	}
	return value;
}

export function isCountedRole(value: unknown): value is CountedRole {
	return typeof value === "string" && (COUNTED_ROLES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Safe paths + secure atomic files
// ---------------------------------------------------------------------------

const SAFE_SEGMENT_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,198}[A-Za-z0-9])?$/;

export function assertSafeSegment(value: unknown, label = "segment"): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new TreeStateError("invalid-path", `${label}: non-empty string required`);
	}
	if (value === "." || value === ".." || value.includes("/") || value.includes("\\") || value.includes("\0")) {
		throw new TreeStateError("path-escape", `${label}: unsafe path segment "${value}"`);
	}
	if (!SAFE_SEGMENT_RE.test(value)) {
		throw new TreeStateError("invalid-path", `${label}: unsafe characters in "${value}"`);
	}
	return value;
}

function resolveAgentDir(agentDir: string): string {
	if (typeof agentDir !== "string" || agentDir.trim().length === 0) {
		throw new TreeStateError("invalid-path", "agentDir: non-empty string required");
	}
	return path.resolve(agentDir);
}

/** Root of all protected subagent data: `<agentDir>/physgo/subagents`. */
export function subagentsDataRoot(agentDir: string): string {
	return path.join(resolveAgentDir(agentDir), "physgo", "subagents");
}

/**
 * Resolve safe path segments under `<agentDir>/physgo/subagents`.
 * Any `..`, absolute path, slash/backslash or control character is rejected.
 */
export function resolveSubagentsPath(agentDir: string, ...segments: Array<string | string[]>): string {
	const flat: string[] = [];
	for (const item of segments) {
		if (Array.isArray(item)) flat.push(...item);
		else flat.push(item);
	}
	if (flat.length === 0) {
		throw new TreeStateError("invalid-path", "at least one path segment is required");
	}
	const root = subagentsDataRoot(agentDir);
	for (const segment of flat) assertSafeSegment(segment, "path segment");
	const target = path.resolve(root, ...flat);
	const rel = path.relative(root, target);
	if (rel.length === 0 || rel.startsWith("..") || path.isAbsolute(rel)) {
		throw new TreeStateError("path-escape", `path escapes protected subagents root: ${target}`);
	}
	return target;
}

/** Verify an already-composed path is strictly inside `<agentDir>/physgo/subagents`. */
export function assertUnderSubagentsRoot(agentDir: string, targetPath: string): string {
	if (typeof targetPath !== "string" || targetPath.trim().length === 0) {
		throw new TreeStateError("invalid-path", "targetPath: non-empty string required");
	}
	const root = subagentsDataRoot(agentDir);
	const resolved = path.resolve(targetPath);
	const rel = path.relative(root, resolved);
	if (rel.length === 0 || rel.startsWith("..") || path.isAbsolute(rel)) {
		throw new TreeStateError("path-escape", `path escapes protected subagents root: ${resolved}`);
	}
	return resolved;
}

export function ensureSecureDir(dirPath: string, baseDir?: string): string {
	const resolved = path.resolve(dirPath);
	try {
		if (baseDir !== undefined) {
			if (typeof baseDir !== "string" || baseDir.trim().length === 0) {
				throw new TreeStateError("invalid-path", "baseDir must be a non-empty string");
			}
			const base = path.resolve(baseDir);
			assertNoSymlinkPath(base, resolved);
			const rel = path.relative(base, resolved);
			if (rel.startsWith("..") || path.isAbsolute(rel)) {
				throw new TreeStateError("path-escape", `protected path escapes base directory: ${resolved}`);
			}
			try {
				mkdirSync(base, { recursive: true });
			} catch (error) {
				throw new TreeStateError(
					"dir-failed",
					`cannot create base directory ${base}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			let current = base;
			for (const segment of rel.length > 0 ? rel.split(path.sep) : []) {
				if (!segment) continue;
				current = path.join(current, segment);
				let existing = true;
				try {
					const st = lstatSync(current);
					if (st.isSymbolicLink()) {
						throw new TreeStateError("invalid-symlink", `symlinked protected directory rejected: ${current}`);
					}
					if (!st.isDirectory()) {
						throw new TreeStateError("dir-failed", `protected directory path is not a directory: ${current}`);
					}
				} catch (error) {
					if (error instanceof TreeStateError) throw error;
					const code = (error as NodeJS.ErrnoException).code;
					if (code !== "ENOENT") throw error;
					existing = false;
				}
				if (!existing) mkdirSync(current, { mode: 0o700 });
				// Enforce owned-only permissions on every protected intermediate directory.
				chmodSync(current, 0o700);
			}
			return resolved;
		}
		assertNoSymlinkFromRoot(resolved);
		const existing = (() => {
			try {
				const st = lstatSync(resolved);
				if (st.isSymbolicLink()) {
					throw new TreeStateError("invalid-symlink", `symlinked protected directory rejected: ${resolved}`);
				}
				if (!st.isDirectory()) {
					throw new TreeStateError("dir-failed", `protected directory path is not a directory: ${resolved}`);
				}
				return true;
			} catch (error) {
				if (error instanceof TreeStateError) throw error;
				const code = (error as NodeJS.ErrnoException).code;
				if (code === "ENOENT") return false;
				throw error;
			}
		})();
		if (!existing) mkdirSync(resolved, { recursive: true, mode: 0o700 });
		// mkdir's mode is subject to umask; enforce owned-only permissions.
		chmodSync(resolved, 0o700);
	} catch (error) {
		if (error instanceof TreeStateError) throw error;
		throw new TreeStateError(
			"dir-failed",
			`cannot create secure directory ${resolved}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	return resolved;
}

/**
 * Reject any existing symlink between the explicit base directory and the
 * protected target. Missing suffixes are safe (they will be created owned-only);
 * existing symlink components could redirect protected writes outside the root.
 */
export function assertNoSymlinkPath(baseDir: string, targetPath: string): void {
	const base = path.resolve(baseDir);
	const target = path.resolve(targetPath);
	const rel = path.relative(base, target);
	if (rel.startsWith("..") || path.isAbsolute(rel)) {
		throw new TreeStateError("path-escape", `protected path escapes base directory: ${target}`);
	}
	if (rel.length === 0) return;
	let current = base;
	for (const segment of rel.split(path.sep)) {
		if (!segment) continue;
		current = path.join(current, segment);
		let st: ReturnType<typeof lstatSync>;
		try {
			st = lstatSync(current);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") break;
			throw new TreeStateError(
				"invalid-path",
				`cannot inspect protected path ${current}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (st.isSymbolicLink()) {
			throw new TreeStateError("invalid-symlink", `symlinked protected path rejected: ${current}`);
		}
	}
}

/** Base-less checks cannot trust any ancestor: reject existing symlinks from the filesystem root. */
function assertNoSymlinkFromRoot(targetPath: string): void {
	const target = path.resolve(targetPath);
	const root = path.parse(target).root;
	const rel = path.relative(root, target);
	let current = root;
	for (const segment of rel.split(path.sep)) {
		if (!segment) continue;
		current = path.join(current, segment);
		try {
			if (lstatSync(current).isSymbolicLink()) {
				throw new TreeStateError("invalid-symlink", `symlinked protected path rejected: ${current}`);
			}
		} catch (error) {
			if (error instanceof TreeStateError) throw error;
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") break;
			throw new TreeStateError(
				"invalid-path",
				`cannot inspect protected path ${current}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
}

export interface AtomicWriteOptions {
	/** Must be owned-only (no group/world bits). Defaults to 0600. */
	mode?: number;
}

/**
 * Atomically write a file inside `<agentDir>/physgo/subagents`.
 * `relativeSegments` may be an array of segments or one slash-free segment.
 */
export function atomicWriteSecure(
	agentDir: string,
	relativeSegments: string | string[],
	data: string | Buffer,
	options: AtomicWriteOptions = {},
): string {
	const segments = typeof relativeSegments === "string" ? [relativeSegments] : relativeSegments;
	if (!Array.isArray(segments) || segments.length === 0) {
		throw new TreeStateError("invalid-path", "relativeSegments: non-empty array required");
	}
	const target = resolveSubagentsPath(agentDir, ...segments);
	const mode = options.mode ?? 0o600;
	if (!Number.isInteger(mode) || mode < 0 || mode > 0o777 || (mode & 0o077) !== 0) {
		throw new TreeStateError("invalid-mode", "atomic write mode must only allow owner permissions");
	}
	const dir = path.dirname(target);
	assertNoSymlinkPath(agentDir, target);
	ensureSecureDir(dir, agentDir);
	const temp = path.join(dir, `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`);
	let fd: number | undefined;
	try {
		fd = openSync(temp, "wx", mode);
		const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
		let offset = 0;
		while (offset < buf.length) {
			const written = writeSync(fd, buf, offset, buf.length - offset, offset);
			if (written <= 0) throw new TreeStateError("write-failed", `short write to ${temp}`);
			offset += written;
		}
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		chmodSync(temp, mode);
		renameSync(temp, target);
		return target;
	} catch (error) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
		try {
			unlinkSync(temp);
		} catch {}
		if (error instanceof TreeStateError) throw error;
		throw new TreeStateError(
			"write-failed",
			`cannot atomically write ${target}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export function atomicWriteJsonSecure(
	agentDir: string,
	relativeSegments: string | string[],
	value: unknown,
	options: AtomicWriteOptions = {},
): string {
	const text = `${JSON.stringify(value, null, 2)}\n`;
	return atomicWriteSecure(agentDir, relativeSegments, text, options);
}

function readFileStrict(filePath: string, what: string, baseDir?: string): string | null {
	if (baseDir !== undefined) assertNoSymlinkPath(baseDir, filePath);
	try {
		return readFileSync(filePath, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return null;
		throw new TreeStateError(
			"read-failed",
			`cannot read ${what} ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

function parseJsonStrict<T = unknown>(text: string, what: string): T {
	try {
		return JSON.parse(text) as T;
	} catch (error) {
		throw new TreeStateError(
			"corrupt-json",
			`invalid JSON in ${what}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

// ---------------------------------------------------------------------------
// File lock (atomic mkdir lock, stale takeover, timeout)
// ---------------------------------------------------------------------------

export interface LockOptions {
	/** Total time to wait before failing with LockTimeoutError. Default 2000ms. */
	timeoutMs?: number;
	/** A lock older than this is considered stale and may be atomically stolen. Default 30000ms. */
	staleMs?: number;
	/** Poll interval while waiting. Default 10ms. */
	pollMs?: number;
	/** Optional explicit trusted base directory for symlink/permission checks of lock path ancestors. */
	rootDir?: string;
}

export interface LockLease {
	lockPath: string;
	nonce: string;
	release(): void;
}

function sleepSync(ms: number): void {
	if (ms <= 0) return;
	const arr = new Int32Array(new SharedArrayBuffer(4));
	Atomics.wait(arr, 0, 0, Math.ceil(ms));
}

function validateLockOptions(options: LockOptions): { timeoutMs: number; staleMs: number; pollMs: number } {
	const timeoutMs = options.timeoutMs ?? 2000;
	const staleMs = options.staleMs ?? 30_000;
	const pollMs = options.pollMs ?? 10;
	if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
		throw new TreeStateError("invalid-lock-option", "lock timeoutMs must be a non-negative number");
	}
	if (typeof staleMs !== "number" || !Number.isFinite(staleMs) || staleMs < 0) {
		throw new TreeStateError("invalid-lock-option", "lock staleMs must be a non-negative number");
	}
	if (typeof pollMs !== "number" || !Number.isFinite(pollMs) || pollMs <= 0) {
		throw new TreeStateError("invalid-lock-option", "lock pollMs must be a positive number");
	}
	return { timeoutMs, staleMs, pollMs };
}

function lockOwnerNonce(lockPath: string): string | null {
	try {
		const raw = readFileSync(path.join(lockPath, "owner.json"), "utf8");
		const parsed = JSON.parse(raw) as { nonce?: unknown };
		return typeof parsed.nonce === "string" ? parsed.nonce : null;
	} catch {
		return null;
	}
}

/**
 * Acquire an atomic mkdir-based lock. `timeoutMs`, `staleMs`, `pollMs` are
 * injectable for tests. Stale locks are stolen with rename (atomic) rather
 * than blind unlink so a fresh lock owned by another process is never removed.
 */
export function acquireLock(lockPath: string, options: LockOptions = {}): LockLease {
	if (typeof lockPath !== "string" || lockPath.length === 0) {
		throw new TreeStateError("invalid-path", "lockPath: non-empty string required");
	}
	const resolved = path.resolve(lockPath);
	const { timeoutMs, staleMs, pollMs } = validateLockOptions(options);
	const rootDir = options.rootDir;
	if (rootDir !== undefined && (typeof rootDir !== "string" || rootDir.trim().length === 0)) {
		throw new TreeStateError("invalid-lock-option", "lock rootDir must be a non-empty string");
	}
	if (rootDir !== undefined) assertNoSymlinkPath(rootDir, resolved);
	ensureSecureDir(path.dirname(resolved), rootDir);
	try {
		if (lstatSync(resolved).isSymbolicLink()) {
			throw new TreeStateError("invalid-symlink", `symlinked lock path rejected: ${resolved}`);
		}
	} catch (error) {
		if (error instanceof TreeStateError) throw error;
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOENT") throw error;
	}
	const nonce = randomUUID();
	const started = Date.now();

	for (;;) {
		try {
			mkdirSync(resolved, { mode: 0o700 });
			try {
				chmodSync(resolved, 0o700);
			} catch {}
			const ownerPath = path.join(resolved, "owner.json");
			const ownerText = `${JSON.stringify({ nonce, pid: process.pid, createdAt: new Date().toISOString() })}\n`;
			const fd = openSync(ownerPath, "wx", 0o600);
			try {
				const buf = Buffer.from(ownerText, "utf8");
				writeSync(fd, buf, 0, buf.length, 0);
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
			try {
				chmodSync(ownerPath, 0o600);
			} catch {}
			let released = false;
			return {
				lockPath: resolved,
				nonce,
				release() {
					if (released) return;
					released = true;
					try {
						const currentNonce = lockOwnerNonce(resolved);
						if (currentNonce !== nonce) return;
						rmSync(resolved, { recursive: true, force: true });
					} catch {
						// best-effort release; a stale lock will be reclaimed by age
					}
				},
			};
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EEXIST") {
				throw new TreeStateError(
					"lock-failed",
					`cannot acquire lock ${resolved}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}

		let age = 0;
		try {
			const st = statSync(resolved);
			age = Date.now() - st.mtimeMs;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw new TreeStateError(
				"lock-failed",
				`cannot stat lock ${resolved}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}

		if (staleMs > 0 && age > staleMs) {
			const staleName = `${resolved}.stale.${process.pid}.${randomUUID()}`;
			try {
				renameSync(resolved, staleName);
				try {
					rmSync(staleName, { recursive: true, force: true });
				} catch {}
				continue;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code === "ENOENT" || code === "EEXIST") continue;
				// fall through to timeout/wait handling
			}
		}

		const elapsed = Date.now() - started;
		if (elapsed >= timeoutMs) {
			throw new LockTimeoutError(
				`timed out after ${timeoutMs}ms acquiring lock ${resolved} (stale threshold ${staleMs}ms)`,
			);
		}
		sleepSync(Math.min(pollMs, Math.max(1, timeoutMs - elapsed)));
	}
}

export function withFileLock<T>(lockPath: string, fn: () => T, options: LockOptions = {}): T {
	const lease = acquireLock(lockPath, options);
	try {
		return fn();
	} finally {
		lease.release();
	}
}

// ---------------------------------------------------------------------------
// Idle suspend helper
// ---------------------------------------------------------------------------

export type TimeLike = number | Date | string;

export function toEpochMs(value: TimeLike): number {
	if (value instanceof Date) return value.getTime();
	if (typeof value === "number") return value;
	if (typeof value === "string") return Date.parse(value);
	return Number.NaN;
}

/**
 * Pure idle-suspend decision. `minutes === 0` disables suspending.
 * Timestamps may be epoch ms, Date, or ISO strings. Invalid inputs fail loudly.
 */
export function determineIdleSuspend(now: TimeLike, lastActivity: TimeLike, minutes: number): boolean {
	if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes < 0) {
		throw new TreeStateError("invalid-minutes", "idle suspend minutes must be a non-negative number");
	}
	if (minutes === 0) return false;
	const nowMs = toEpochMs(now);
	const lastMs = toEpochMs(lastActivity);
	if (!Number.isFinite(nowMs) || !Number.isFinite(lastMs)) {
		throw new TreeStateError("invalid-time", "now and lastActivity must be valid timestamps");
	}
	if (nowMs <= lastMs) return false;
	return nowMs - lastMs >= minutes * 60_000;
}

// ---------------------------------------------------------------------------
// Tree state.json
// ---------------------------------------------------------------------------

export interface TreeCounters {
	worker: number;
	thinker: number;
	reviewer: number;
	codex: number;
	discuss: number;
}

export interface TreeStateData {
	schemaVersion: 1;
	treeId: string;
	counters: TreeCounters;
	ownerGeneration: number;
	createdAt: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPositiveInt(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function isNonNegativeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function rejectUnknownKeys(obj: Record<string, unknown>, allowed: readonly string[], where: string): void {
	for (const key of Object.keys(obj)) {
		if (!allowed.includes(key)) {
			throw new TreeStateError("invalid-record", `${where}: unknown key "${key}"`);
		}
	}
}

function emptyCounters(): TreeCounters {
	return { worker: 0, thinker: 0, reviewer: 0, codex: 0, discuss: 0 };
}

function validateTreeState(raw: unknown, expectedTreeId: string, where: string): TreeStateData {
	if (!isPlainObject(raw)) throw new TreeStateError("invalid-state", `${where}: must be an object`);
	rejectUnknownKeys(raw, ["schemaVersion", "treeId", "counters", "ownerGeneration", "createdAt"], where);
	if (raw.schemaVersion !== TREE_SCHEMA_VERSION) {
		throw new TreeStateError("invalid-state", `${where}: schemaVersion must be ${TREE_SCHEMA_VERSION}`);
	}
	if (!isNonEmptyString(raw.treeId) || raw.treeId !== expectedTreeId) {
		throw new TreeStateError("invalid-state", `${where}: treeId mismatch`);
	}
	if (!isPlainObject(raw.counters)) throw new TreeStateError("invalid-state", `${where}: counters must be an object`);
	rejectUnknownKeys(raw.counters, SUBAGENT_ROLES, `${where}.counters`);
	const counters = emptyCounters();
	for (const role of SUBAGENT_ROLES) {
		const value = raw.counters[role];
		if (!isNonNegativeInt(value)) {
			throw new TreeStateError("invalid-state", `${where}.counters.${role}: non-negative integer required`);
		}
		counters[role] = value;
	}
	if (!isPositiveInt(raw.ownerGeneration)) {
		throw new TreeStateError("invalid-state", `${where}.ownerGeneration: positive integer required`);
	}
	if (!isNonEmptyString(raw.createdAt)) {
		throw new TreeStateError("invalid-state", `${where}.createdAt: non-empty string required`);
	}
	return {
		schemaVersion: TREE_SCHEMA_VERSION,
		treeId: expectedTreeId,
		counters,
		ownerGeneration: raw.ownerGeneration,
		createdAt: raw.createdAt,
	};
}

// ---------------------------------------------------------------------------
// Slots
// ---------------------------------------------------------------------------

export interface SlotLease {
	acquiredAt: string;
	expiresAt: string;
	ms: number;
}

export interface SlotRecord {
	schemaVersion: 1;
	machineId: string;
	role: SubagentRole;
	ownerNonce: string;
	ownerPid: number;
	ownerGeneration: number;
	runGeneration: number;
	admittedAt: string;
	lease: SlotLease;
}

function validateSlot(raw: unknown, where: string): SlotRecord {
	if (!isPlainObject(raw)) throw new TreeStateError("invalid-slot", `${where}: must be an object`);
	rejectUnknownKeys(
		raw,
		[
			"schemaVersion",
			"machineId",
			"role",
			"ownerNonce",
			"ownerPid",
			"ownerGeneration",
			"runGeneration",
			"admittedAt",
			"lease",
		],
		where,
	);
	if (raw.schemaVersion !== TREE_SCHEMA_VERSION) {
		throw new TreeStateError("invalid-slot", `${where}: schemaVersion must be ${TREE_SCHEMA_VERSION}`);
	}
	const machineId = assertSafeSegment(raw.machineId, `${where}.machineId`);
	if (!isSubagentRole(raw.role)) throw new TreeStateError("invalid-slot", `${where}.role: invalid role`);
	if (!isNonEmptyString(raw.ownerNonce)) throw new TreeStateError("invalid-slot", `${where}.ownerNonce: required`);
	if (!isNonNegativeInt(raw.ownerPid)) throw new TreeStateError("invalid-slot", `${where}.ownerPid: integer required`);
	if (!isPositiveInt(raw.ownerGeneration)) {
		throw new TreeStateError("invalid-slot", `${where}.ownerGeneration: positive integer required`);
	}
	if (!isPositiveInt(raw.runGeneration)) {
		throw new TreeStateError("invalid-slot", `${where}.runGeneration: positive integer required`);
	}
	if (!isNonEmptyString(raw.admittedAt)) throw new TreeStateError("invalid-slot", `${where}.admittedAt: required`);
	if (!isPlainObject(raw.lease)) throw new TreeStateError("invalid-slot", `${where}.lease: object required`);
	rejectUnknownKeys(raw.lease, ["acquiredAt", "expiresAt", "ms"], `${where}.lease`);
	if (!isNonEmptyString(raw.lease.acquiredAt)) {
		throw new TreeStateError("invalid-slot", `${where}.lease.acquiredAt: required`);
	}
	if (!isNonEmptyString(raw.lease.expiresAt) || !Number.isFinite(Date.parse(raw.lease.expiresAt))) {
		throw new TreeStateError("invalid-slot", `${where}.lease.expiresAt: valid timestamp required`);
	}
	if (!isPositiveInt(raw.lease.ms))
		throw new TreeStateError("invalid-slot", `${where}.lease.ms: positive integer required`);
	return {
		schemaVersion: TREE_SCHEMA_VERSION,
		machineId,
		role: raw.role,
		ownerNonce: raw.ownerNonce,
		ownerPid: raw.ownerPid,
		ownerGeneration: raw.ownerGeneration,
		runGeneration: raw.runGeneration,
		admittedAt: raw.admittedAt,
		lease: { acquiredAt: raw.lease.acquiredAt, expiresAt: raw.lease.expiresAt, ms: raw.lease.ms },
	};
}

export interface SlotStaleOptions {
	/** If provided, slots from another owner generation are stale. */
	ownerGeneration?: number;
	/** Optional extra grace window in ms after lease expiry. */
	graceMs?: number;
}

export function isSlotStale(slot: SlotRecord, now: TimeLike = Date.now(), options: SlotStaleOptions = {}): boolean {
	if (options.ownerGeneration !== undefined && slot.ownerGeneration !== options.ownerGeneration) {
		return true;
	}
	const nowMs = toEpochMs(now);
	const expiresMs = Date.parse(slot.lease.expiresAt);
	if (!Number.isFinite(nowMs) || !Number.isFinite(expiresMs)) {
		throw new TreeStateError("invalid-time", "slot stale check requires valid timestamps");
	}
	const graceMs = options.graceMs ?? 0;
	return nowMs >= expiresMs + graceMs;
}

// ---------------------------------------------------------------------------
// Live projection
// ---------------------------------------------------------------------------

export const LIVE_STATUSES = ["starting", "running", "idle", "offline", "suspended", "failed"] as const;
export type LiveStatus = (typeof LIVE_STATUSES)[number];

export interface LiveProjectionInput {
	alias: string;
	role: SubagentRole;
	status: LiveStatus;
	phase?: string;
	label?: string;
	route?: Record<string, unknown>;
	contextUsage?: Record<string, unknown> | null;
	outcome?: Record<string, unknown> | null;
	timestamps?: Record<string, string | number>;
}

export interface LiveRecord {
	schemaVersion: 1;
	machineId: string;
	alias: string;
	role: SubagentRole;
	status: LiveStatus;
	phase?: string;
	label?: string;
	route?: Record<string, unknown>;
	contextUsage?: Record<string, unknown> | null;
	outcome?: Record<string, unknown> | null;
	timestamps: { createdAt: string; updatedAt: string; [key: string]: string | number };
	ownerGeneration: number;
	ownerNonce: string;
}

const ALIAS_RE = /^(worker|thinker|reviewer|codex|discuss)-([1-9][0-9]*)$/;

export function isValidAlias(alias: unknown): alias is string {
	return typeof alias === "string" && ALIAS_RE.test(alias);
}

function validateAliasForRole(alias: unknown, role: SubagentRole, where: string): string {
	if (!isValidAlias(alias) || !alias.startsWith(`${role}-`)) {
		throw new TreeStateError("invalid-alias", `${where}: alias must be ${role}-N`);
	}
	return alias;
}

function validateOptionalString(value: unknown, where: string): void {
	if (value !== undefined && typeof value !== "string") {
		throw new TreeStateError("invalid-record", `${where}: string required`);
	}
}

function validateOptionalObjectOrNull(value: unknown, where: string): void {
	if (value !== undefined && value !== null && !isPlainObject(value)) {
		throw new TreeStateError("invalid-record", `${where}: object or null required`);
	}
}

function validateLiveRecord(raw: unknown, where: string): LiveRecord {
	if (!isPlainObject(raw)) throw new TreeStateError("invalid-live", `${where}: must be an object`);
	rejectUnknownKeys(
		raw,
		[
			"schemaVersion",
			"machineId",
			"alias",
			"role",
			"status",
			"phase",
			"label",
			"route",
			"contextUsage",
			"outcome",
			"timestamps",
			"ownerGeneration",
			"ownerNonce",
		],
		where,
	);
	if (raw.schemaVersion !== TREE_SCHEMA_VERSION) {
		throw new TreeStateError("invalid-live", `${where}: schemaVersion must be ${TREE_SCHEMA_VERSION}`);
	}
	const machineId = assertSafeSegment(raw.machineId, `${where}.machineId`);
	if (!isSubagentRole(raw.role)) throw new TreeStateError("invalid-live", `${where}.role: invalid role`);
	const alias = validateAliasForRole(raw.alias, raw.role, `${where}.alias`);
	if (typeof raw.status !== "string" || !(LIVE_STATUSES as readonly string[]).includes(raw.status)) {
		throw new TreeStateError("invalid-live", `${where}.status: invalid status`);
	}
	validateOptionalString(raw.phase, `${where}.phase`);
	validateOptionalString(raw.label, `${where}.label`);
	if (raw.route !== undefined) {
		if (!isPlainObject(raw.route)) throw new TreeStateError("invalid-live", `${where}.route: object required`);
	}
	validateOptionalObjectOrNull(raw.contextUsage, `${where}.contextUsage`);
	validateOptionalObjectOrNull(raw.outcome, `${where}.outcome`);
	if (!isPlainObject(raw.timestamps)) throw new TreeStateError("invalid-live", `${where}.timestamps: object required`);
	if (!isNonEmptyString(raw.timestamps.createdAt) || !isNonEmptyString(raw.timestamps.updatedAt)) {
		throw new TreeStateError("invalid-live", `${where}.timestamps: createdAt/updatedAt required`);
	}
	for (const [key, value] of Object.entries(raw.timestamps)) {
		if (typeof value !== "string" && typeof value !== "number") {
			throw new TreeStateError("invalid-live", `${where}.timestamps.${key}: string or number required`);
		}
	}
	if (!isPositiveInt(raw.ownerGeneration)) {
		throw new TreeStateError("invalid-live", `${where}.ownerGeneration: positive integer required`);
	}
	if (!isNonEmptyString(raw.ownerNonce)) throw new TreeStateError("invalid-live", `${where}.ownerNonce: required`);

	const record: LiveRecord = {
		schemaVersion: TREE_SCHEMA_VERSION,
		machineId,
		alias,
		role: raw.role,
		status: raw.status as LiveStatus,
		timestamps: { ...(raw.timestamps as Record<string, string | number>) } as LiveRecord["timestamps"],
		ownerGeneration: raw.ownerGeneration,
		ownerNonce: raw.ownerNonce,
	};
	if (raw.phase !== undefined) record.phase = raw.phase as string;
	if (raw.label !== undefined) record.label = raw.label as string;
	if (raw.route !== undefined) record.route = { ...(raw.route as Record<string, unknown>) };
	if (raw.contextUsage !== undefined) record.contextUsage = raw.contextUsage as Record<string, unknown> | null;
	if (raw.outcome !== undefined) record.outcome = raw.outcome as Record<string, unknown> | null;
	return record;
}

// ---------------------------------------------------------------------------
// TreeState
// ---------------------------------------------------------------------------

export interface TreeStateOptions {
	agentDir: string;
	treeId: string;
	ownerGeneration: number;
	ownerNonce?: string;
	ownerPid?: number;
	now?: () => number;
	lock?: LockOptions;
	/** Explicitly take over the tree when ownerGeneration is greater than stored. */
	takeover?: boolean;
}

export interface AdmitRunInput {
	role: SubagentRole;
	maxRunning: number;
	machineId: string;
	ownerNonce?: string;
	ownerPid?: number;
	runGeneration?: number;
	leaseMs?: number;
	now?: TimeLike;
}

export interface AdmitRunRejection {
	ok: false;
	running: number;
	limit: number;
	code: "limit" | "machine-busy";
	machineId: string;
	error: string;
}

export interface AdmitRunSuccess {
	ok: true;
	running: number;
	limit: number;
	slot: SlotRecord;
}

export type AdmitRunResult = AdmitRunSuccess | AdmitRunRejection;

export interface ReleaseRunOptions {
	runGeneration?: number;
}

export interface ReleaseRunResult {
	ok: true;
	released: boolean;
	machineId: string;
}

export interface PruneStaleResult {
	removed: string[];
	kept: string[];
	now: string;
}

export interface SlotInspection {
	slot: SlotRecord;
	stale: boolean;
	active: boolean;
	reason: "active" | "lease-expired" | "old-owner";
}

export class TreeState {
	readonly agentDir: string;
	readonly treeId: string;
	readonly ownerGeneration: number;
	readonly ownerNonce: string;
	readonly ownerPid: number;

	private readonly nowFn: () => number;
	private readonly lockOptions: LockOptions;
	private readonly treeDir: string;
	private readonly statePath: string;
	private readonly slotsDir: string;
	private readonly liveDir: string;
	private readonly lockPath: string;

	constructor(options: TreeStateOptions) {
		if (!isPlainObject(options)) throw new TreeStateError("invalid-options", "options object required");
		if (typeof options.agentDir !== "string" || options.agentDir.trim().length === 0) {
			throw new TreeStateError("invalid-path", "agentDir: non-empty string required");
		}
		this.agentDir = path.resolve(options.agentDir);
		this.treeId = assertSafeSegment(options.treeId, "treeId");
		if (!isPositiveInt(options.ownerGeneration)) {
			throw new TreeStateError("invalid-owner", "ownerGeneration: positive integer required");
		}
		this.ownerGeneration = options.ownerGeneration;
		if (options.ownerNonce !== undefined && !isNonEmptyString(options.ownerNonce)) {
			throw new TreeStateError("invalid-owner", "ownerNonce: non-empty string required");
		}
		this.ownerNonce = options.ownerNonce ?? randomUUID();
		if (options.ownerPid !== undefined && !isNonNegativeInt(options.ownerPid)) {
			throw new TreeStateError("invalid-owner", "ownerPid: non-negative integer required");
		}
		this.ownerPid = options.ownerPid ?? process.pid;
		if (options.now !== undefined && typeof options.now !== "function") {
			throw new TreeStateError("invalid-options", "now must be a function");
		}
		this.nowFn = options.now ?? (() => Date.now());
		this.lockOptions = { ...(options.lock ?? {}) };

		this.treeDir = resolveSubagentsPath(this.agentDir, "trees", this.treeId);
		this.statePath = resolveSubagentsPath(this.agentDir, "trees", this.treeId, "state.json");
		this.slotsDir = resolveSubagentsPath(this.agentDir, "trees", this.treeId, "slots");
		this.liveDir = resolveSubagentsPath(this.agentDir, "trees", this.treeId, "live");
		this.lockPath = resolveSubagentsPath(this.agentDir, "trees", this.treeId, "locks", "state.lock");

		for (const dir of [this.treeDir, this.slotsDir, this.liveDir, path.dirname(this.lockPath)]) {
			assertNoSymlinkPath(this.agentDir, dir);
			ensureSecureDir(dir, this.agentDir);
		}
		this._initialize(options.takeover === true);
	}

	private _nowMs(): number {
		const value = this.nowFn();
		if (!Number.isFinite(value)) throw new TreeStateError("invalid-time", "now() returned invalid time");
		return value;
	}

	private _iso(ms: number): string {
		return new Date(ms).toISOString();
	}

	private _withLock<T>(fn: () => T): T {
		return withFileLock(this.lockPath, fn, { ...this.lockOptions, rootDir: this.agentDir });
	}

	private _readStateStrict(): TreeStateData | null {
		const text = readFileStrict(this.statePath, "tree state", this.agentDir);
		if (text === null) return null;
		const parsed = parseJsonStrict(text, this.statePath);
		return validateTreeState(parsed, this.treeId, this.statePath);
	}

	private _writeState(data: TreeStateData): void {
		// state.json is always relative to the protected subagents root.
		atomicWriteJsonSecure(this.agentDir, ["trees", this.treeId, "state.json"], data);
	}

	private _initialize(takeover: boolean): void {
		this._withLock(() => {
			const existing = this._readStateStrict();
			if (existing === null) {
				const fresh: TreeStateData = {
					schemaVersion: TREE_SCHEMA_VERSION,
					treeId: this.treeId,
					counters: emptyCounters(),
					ownerGeneration: this.ownerGeneration,
					createdAt: this._iso(this._nowMs()),
				};
				this._writeState(fresh);
				return;
			}
			if (existing.ownerGeneration !== this.ownerGeneration) {
				if (!takeover) {
					throw new TreeStateError(
						"owner-mismatch",
						`tree ${this.treeId} is owned by generation ${existing.ownerGeneration}, got ${this.ownerGeneration}`,
					);
				}
				if (this.ownerGeneration <= existing.ownerGeneration) {
					throw new TreeStateError(
						"owner-takeover-invalid",
						`takeover generation ${this.ownerGeneration} must be greater than ${existing.ownerGeneration}`,
					);
				}
				existing.ownerGeneration = this.ownerGeneration;
				this._writeState(existing);
			}
		});
	}

	private _assertOwnerLocked(): TreeStateData {
		const state = this._readStateStrict();
		if (state === null) {
			throw new TreeStateError("missing-state", `missing tree state for ${this.treeId}`);
		}
		if (state.ownerGeneration !== this.ownerGeneration) {
			throw new TreeStateError(
				"owner-mismatch",
				`stale owner generation ${this.ownerGeneration}; current is ${state.ownerGeneration}`,
			);
		}
		return state;
	}

	getState(): TreeStateData {
		const state = this._readStateStrict();
		if (state === null) throw new TreeStateError("missing-state", `missing tree state for ${this.treeId}`);
		return {
			...state,
			counters: { ...state.counters },
		};
	}

	/** Increment owner generation; this instance becomes stale for all writes. */
	transferOwnership(nextGeneration: number): TreeStateData {
		if (!isPositiveInt(nextGeneration)) {
			throw new TreeStateError("invalid-owner", "nextGeneration: positive integer required");
		}
		return this._withLock(() => {
			const state = this._assertOwnerLocked();
			if (nextGeneration <= state.ownerGeneration) {
				throw new TreeStateError(
					"owner-takeover-invalid",
					`next generation ${nextGeneration} must be greater than ${state.ownerGeneration}`,
				);
			}
			state.ownerGeneration = nextGeneration;
			this._writeState(state);
			return { ...state, counters: { ...state.counters } };
		});
	}

	// ---- aliases -----------------------------------------------------------

	private _aliasMaxFromLive(role: SubagentRole): number {
		let max = 0;
		let names: string[] = [];
		try {
			assertNoSymlinkPath(this.agentDir, this.liveDir);
			names = readdirSync(this.liveDir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
			throw new TreeStateError(
				"read-failed",
				`cannot list live projections: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		for (const name of names) {
			if (!name.endsWith(".json")) continue;
			const file = path.join(this.liveDir, name);
			const text = readFileStrict(file, "live projection", this.agentDir);
			if (text === null) continue;
			const record = validateLiveRecord(parseJsonStrict(text, file), file);
			if (record.role !== role) continue;
			const match = ALIAS_RE.exec(record.alias);
			if (match && match[1] === role) {
				const n = Number(match[2]);
				if (Number.isSafeInteger(n) && n > max) max = n;
			}
		}
		return max;
	}

	private _aliasMaxFromList(role: SubagentRole, aliases: Iterable<string>): number {
		let max = 0;
		for (const alias of aliases) {
			if (typeof alias !== "string") continue;
			const match = ALIAS_RE.exec(alias);
			if (match && match[1] === role) {
				const n = Number(match[2]);
				if (Number.isSafeInteger(n) && n > max) max = n;
			}
		}
		return max;
	}

	/**
	 * Allocate the next `role-N` alias. Monotonic per role and never reused.
	 * Continuation floor is max(counters, live projections, optional existing aliases).
	 */
	allocateAlias(role: SubagentRole, options: { existingAliases?: Iterable<string> } = {}): string {
		const assertedRole = assertRole(role);
		return this._withLock(() => {
			const state = this._assertOwnerLocked();
			let max = state.counters[assertedRole];
			max = Math.max(max, this._aliasMaxFromLive(assertedRole));
			if (options.existingAliases) {
				max = Math.max(max, this._aliasMaxFromList(assertedRole, options.existingAliases));
			}
			const next = max + 1;
			state.counters[assertedRole] = next;
			this._writeState(state);
			return `${assertedRole}-${next}`;
		});
	}

	// ---- slots -------------------------------------------------------------

	private _slotPath(machineId: string): string {
		return resolveSubagentsPath(this.agentDir, "trees", this.treeId, "slots", `${machineId}.json`);
	}

	private _readSlot(machineId: string): SlotRecord | null {
		const file = this._slotPath(machineId);
		const text = readFileStrict(file, "run slot", this.agentDir);
		if (text === null) return null;
		return validateSlot(parseJsonStrict(text, file), file);
	}

	private _writeSlot(slot: SlotRecord): void {
		atomicWriteJsonSecure(this.agentDir, ["trees", this.treeId, "slots", `${slot.machineId}.json`], slot);
	}

	listSlots(): SlotRecord[] {
		let names: string[];
		try {
			assertNoSymlinkPath(this.agentDir, this.slotsDir);
			names = readdirSync(this.slotsDir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw new TreeStateError(
				"read-failed",
				`cannot list slots: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const slots: SlotRecord[] = [];
		for (const name of names) {
			if (!name.endsWith(".json")) continue;
			const file = path.join(this.slotsDir, name);
			const text = readFileStrict(file, "run slot", this.agentDir);
			if (text === null) continue;
			slots.push(validateSlot(parseJsonStrict(text, file), file));
		}
		slots.sort((a, b) => a.machineId.localeCompare(b.machineId));
		return slots;
	}

	countActiveRuns(options: { now?: TimeLike; ownerGeneration?: number } = {}): number {
		const nowMs = options.now !== undefined ? toEpochMs(options.now) : this._nowMs();
		if (!Number.isFinite(nowMs)) throw new TreeStateError("invalid-time", "invalid now timestamp");
		let generation = options.ownerGeneration;
		if (generation === undefined) {
			const state = this._readStateStrict();
			if (state === null) throw new TreeStateError("missing-state", `missing tree state for ${this.treeId}`);
			generation = state.ownerGeneration;
		}
		let count = 0;
		for (const slot of this.listSlots()) {
			if (!isCountedRole(slot.role)) continue;
			if (isSlotStale(slot, nowMs, { ownerGeneration: generation })) continue;
			count += 1;
		}
		return count;
	}

	inspectSlots(options: { now?: TimeLike; ownerGeneration?: number } = {}): SlotInspection[] {
		const nowMs = options.now !== undefined ? toEpochMs(options.now) : this._nowMs();
		if (!Number.isFinite(nowMs)) throw new TreeStateError("invalid-time", "invalid now timestamp");
		const state = this._readStateStrict();
		if (state === null) throw new TreeStateError("missing-state", `missing tree state for ${this.treeId}`);
		const generation = options.ownerGeneration ?? state.ownerGeneration;
		return this.listSlots().map((slot) => {
			const oldOwner = slot.ownerGeneration !== generation;
			const expired = nowMs >= Date.parse(slot.lease.expiresAt);
			const stale = oldOwner || expired;
			const active = !stale && isCountedRole(slot.role);
			return {
				slot,
				stale,
				active,
				reason: oldOwner ? "old-owner" : expired ? "lease-expired" : "active",
			};
		});
	}

	/**
	 * Admit a run atomically. Only worker/thinker/reviewer/codex count against
	 * maxRunning; discuss always admits (but still gets a slot/lease).
	 * No queueing: over limit returns `{ok:false, running, limit, code:"limit"}`.
	 */
	admitRun(input: AdmitRunInput): AdmitRunResult {
		if (!isPlainObject(input)) throw new TreeStateError("invalid-options", "admitRun input object required");
		const role = assertRole(input.role);
		if (!isPositiveInt(input.maxRunning)) {
			throw new TreeStateError("invalid-limit", "maxRunning: positive integer required");
		}
		const machineId = assertSafeSegment(input.machineId, "machineId");
		if (input.ownerNonce !== undefined && !isNonEmptyString(input.ownerNonce)) {
			throw new TreeStateError("invalid-owner", "ownerNonce: non-empty string required");
		}
		if (input.ownerPid !== undefined && !isNonNegativeInt(input.ownerPid)) {
			throw new TreeStateError("invalid-owner", "ownerPid: non-negative integer required");
		}
		if (input.runGeneration !== undefined && !isPositiveInt(input.runGeneration)) {
			throw new TreeStateError("invalid-options", "runGeneration: positive integer required");
		}
		const leaseMs = input.leaseMs ?? 60_000;
		if (typeof leaseMs !== "number" || !Number.isFinite(leaseMs) || leaseMs <= 0) {
			throw new TreeStateError("invalid-options", "leaseMs: positive number required");
		}
		const nowMs = input.now !== undefined ? toEpochMs(input.now) : this._nowMs();
		if (!Number.isFinite(nowMs)) throw new TreeStateError("invalid-time", "invalid now timestamp");
		const ownerNonce = input.ownerNonce ?? this.ownerNonce;
		const ownerPid = input.ownerPid ?? this.ownerPid;
		const runGeneration = input.runGeneration ?? 1;

		return this._withLock(() => {
			this._assertOwnerLocked();
			const slots = this.listSlots();
			const active = slots.filter((slot) => !isSlotStale(slot, nowMs, { ownerGeneration: this.ownerGeneration }));
			const existing = slots.find((slot) => slot.machineId === machineId);
			const running = active.filter((slot) => isCountedRole(slot.role)).length;

			if (existing && !isSlotStale(existing, nowMs, { ownerGeneration: this.ownerGeneration })) {
				return {
					ok: false,
					running,
					limit: input.maxRunning,
					code: "machine-busy",
					machineId,
					error: `machine ${machineId} already has an active slot`,
				};
			}
			if (isCountedRole(role) && running >= input.maxRunning) {
				return {
					ok: false,
					running,
					limit: input.maxRunning,
					code: "limit",
					machineId,
					error: `concurrency limit reached (${running}/${input.maxRunning})`,
				};
			}
			const acquiredAt = this._iso(nowMs);
			const slot: SlotRecord = {
				schemaVersion: TREE_SCHEMA_VERSION,
				machineId,
				role,
				ownerNonce,
				ownerPid,
				ownerGeneration: this.ownerGeneration,
				runGeneration,
				admittedAt: acquiredAt,
				lease: {
					acquiredAt,
					expiresAt: this._iso(nowMs + leaseMs),
					ms: Math.ceil(leaseMs),
				},
			};
			this._writeSlot(slot);
			return {
				ok: true,
				running: isCountedRole(role) ? running + 1 : running,
				limit: input.maxRunning,
				slot,
			};
		});
	}

	/** Idempotent release. Rejects stale ownerGeneration/ownerNonce. */
	releaseRun(machineId: string, options: ReleaseRunOptions = {}): ReleaseRunResult {
		const safeMachineId = assertSafeSegment(machineId, "machineId");
		return this._withLock(() => {
			this._assertOwnerLocked();
			const slot = this._readSlot(safeMachineId);
			if (slot === null) return { ok: true, released: false, machineId: safeMachineId };
			if (slot.ownerGeneration !== this.ownerGeneration) {
				throw new TreeStateError(
					"owner-mismatch",
					`slot ${safeMachineId} belongs to generation ${slot.ownerGeneration}, not ${this.ownerGeneration}`,
				);
			}
			if (slot.ownerNonce !== this.ownerNonce) {
				throw new TreeStateError("owner-mismatch", `slot ${safeMachineId} belongs to another owner nonce`);
			}
			if (options.runGeneration !== undefined) {
				if (!isPositiveInt(options.runGeneration)) {
					throw new TreeStateError("invalid-options", "runGeneration: positive integer required");
				}
				if (slot.runGeneration !== options.runGeneration) {
					throw new TreeStateError(
						"run-mismatch",
						`slot ${safeMachineId} run generation ${slot.runGeneration} does not match ${options.runGeneration}`,
					);
				}
			}
			const file = this._slotPath(safeMachineId);
			try {
				unlinkSync(file);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
					throw new TreeStateError(
						"unlink-failed",
						`cannot release slot ${safeMachineId}: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
			return { ok: true, released: true, machineId: safeMachineId };
		});
	}

	renewLease(machineId: string, options: { leaseMs?: number; now?: TimeLike } = {}): SlotRecord {
		const safeMachineId = assertSafeSegment(machineId, "machineId");
		const leaseMs = options.leaseMs ?? 60_000;
		if (typeof leaseMs !== "number" || !Number.isFinite(leaseMs) || leaseMs <= 0) {
			throw new TreeStateError("invalid-options", "leaseMs: positive number required");
		}
		const nowMs = options.now !== undefined ? toEpochMs(options.now) : this._nowMs();
		if (!Number.isFinite(nowMs)) throw new TreeStateError("invalid-time", "invalid now timestamp");
		return this._withLock(() => {
			this._assertOwnerLocked();
			const slot = this._readSlot(safeMachineId);
			if (slot === null) throw new TreeStateError("not-found", `no slot for ${safeMachineId}`);
			if (slot.ownerGeneration !== this.ownerGeneration || slot.ownerNonce !== this.ownerNonce) {
				throw new TreeStateError("owner-mismatch", `slot ${safeMachineId} belongs to another owner`);
			}
			slot.lease = {
				acquiredAt: slot.lease.acquiredAt,
				expiresAt: this._iso(nowMs + leaseMs),
				ms: Math.ceil(leaseMs),
			};
			this._writeSlot(slot);
			return slot;
		});
	}

	/** Explicitly remove only stale slots (lease expired or old owner generation). */
	pruneStaleSlots(options: { now?: TimeLike; graceMs?: number } = {}): PruneStaleResult {
		const nowMs = options.now !== undefined ? toEpochMs(options.now) : this._nowMs();
		if (!Number.isFinite(nowMs)) throw new TreeStateError("invalid-time", "invalid now timestamp");
		const graceMs = options.graceMs ?? 0;
		if (typeof graceMs !== "number" || !Number.isFinite(graceMs) || graceMs < 0) {
			throw new TreeStateError("invalid-options", "graceMs: non-negative number required");
		}
		return this._withLock(() => {
			this._assertOwnerLocked();
			const slots = this.listSlots();
			const removed: string[] = [];
			const kept: string[] = [];
			for (const slot of slots) {
				if (isSlotStale(slot, nowMs, { ownerGeneration: this.ownerGeneration, graceMs })) {
					try {
						unlinkSync(this._slotPath(slot.machineId));
						removed.push(slot.machineId);
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
							throw new TreeStateError(
								"unlink-failed",
								`cannot prune slot ${slot.machineId}: ${error instanceof Error ? error.message : String(error)}`,
							);
						}
					}
				} else {
					kept.push(slot.machineId);
				}
			}
			return { removed, kept, now: this._iso(nowMs) };
		});
	}

	// ---- live projection ---------------------------------------------------

	private _livePath(machineId: string): string {
		return resolveSubagentsPath(this.agentDir, "trees", this.treeId, "live", `${machineId}.json`);
	}

	private _readLiveStrict(machineId: string): LiveRecord | null {
		const file = this._livePath(machineId);
		const text = readFileStrict(file, "live projection", this.agentDir);
		if (text === null) return null;
		return validateLiveRecord(parseJsonStrict(text, file), file);
	}

	/**
	 * Write the read-only UI projection. Still enforces ownerGeneration/nonce
	 * binding so a stale process cannot overwrite another owner's active card.
	 */
	writeLive(machineId: string, input: LiveProjectionInput): LiveRecord {
		const safeMachineId = assertSafeSegment(machineId, "machineId");
		if (!isPlainObject(input)) throw new TreeStateError("invalid-live", "live projection object required");
		const role = assertRole(input.role);
		const alias = validateAliasForRole(input.alias, role, "live.alias");
		if (typeof input.status !== "string" || !(LIVE_STATUSES as readonly string[]).includes(input.status)) {
			throw new TreeStateError("invalid-live", "live.status: invalid status");
		}
		validateOptionalString(input.phase, "live.phase");
		validateOptionalString(input.label, "live.label");
		if (input.route !== undefined && !isPlainObject(input.route)) {
			throw new TreeStateError("invalid-live", "live.route: object required");
		}
		validateOptionalObjectOrNull(input.contextUsage, "live.contextUsage");
		validateOptionalObjectOrNull(input.outcome, "live.outcome");
		if (input.timestamps !== undefined) {
			if (!isPlainObject(input.timestamps)) {
				throw new TreeStateError("invalid-live", "live.timestamps: object required");
			}
			for (const [key, value] of Object.entries(input.timestamps)) {
				if (typeof value !== "string" && typeof value !== "number") {
					throw new TreeStateError("invalid-live", `live.timestamps.${key}: string or number required`);
				}
			}
		}

		return this._withLock(() => {
			this._assertOwnerLocked();
			const existing = this._readLiveStrict(safeMachineId);
			if (existing) {
				if (existing.role !== role) {
					throw new TreeStateError("conflict", `live ${safeMachineId} belongs to role ${existing.role}`);
				}
				if (existing.ownerGeneration !== this.ownerGeneration) {
					throw new TreeStateError("owner-mismatch", `live ${safeMachineId} belongs to another owner generation`);
				}
				if (existing.ownerNonce !== this.ownerNonce) {
					const active = existing.status === "starting" || existing.status === "running";
					if (active) {
						throw new TreeStateError(
							"owner-mismatch",
							`live ${safeMachineId} is active under another owner nonce`,
						);
					}
				}
			}
			const nowMs = this._nowMs();
			const nowIso = this._iso(nowMs);
			const createdAt =
				existing?.timestamps.createdAt ??
				(input.timestamps?.createdAt !== undefined ? String(input.timestamps.createdAt) : nowIso);
			const record: LiveRecord = {
				schemaVersion: TREE_SCHEMA_VERSION,
				machineId: safeMachineId,
				alias,
				role,
				status: input.status as LiveStatus,
				timestamps: {
					...(input.timestamps ?? {}),
					createdAt,
					updatedAt: nowIso,
				},
				ownerGeneration: this.ownerGeneration,
				ownerNonce: this.ownerNonce,
			};
			if (input.phase !== undefined) record.phase = input.phase;
			if (input.label !== undefined) record.label = input.label;
			if (input.route !== undefined) record.route = { ...input.route };
			if (input.contextUsage !== undefined) record.contextUsage = input.contextUsage;
			if (input.outcome !== undefined) record.outcome = input.outcome;
			atomicWriteJsonSecure(this.agentDir, ["trees", this.treeId, "live", `${safeMachineId}.json`], record);
			return record;
		});
	}

	readLive(machineId: string): LiveRecord | null {
		const safeMachineId = assertSafeSegment(machineId, "machineId");
		return this._readLiveStrict(safeMachineId);
	}

	listLive(): LiveRecord[] {
		let names: string[];
		try {
			assertNoSymlinkPath(this.agentDir, this.liveDir);
			names = readdirSync(this.liveDir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw new TreeStateError(
				"read-failed",
				`cannot list live projections: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const records: LiveRecord[] = [];
		for (const name of names) {
			if (!name.endsWith(".json")) continue;
			const file = path.join(this.liveDir, name);
			const text = readFileStrict(file, "live projection", this.agentDir);
			if (text === null) continue;
			records.push(validateLiveRecord(parseJsonStrict(text, file), file));
		}
		records.sort((a, b) => a.machineId.localeCompare(b.machineId));
		return records;
	}

	removeLive(machineId: string): boolean {
		const safeMachineId = assertSafeSegment(machineId, "machineId");
		return this._withLock(() => {
			this._assertOwnerLocked();
			const existing = this._readLiveStrict(safeMachineId);
			if (existing === null) return false;
			if (existing.ownerGeneration !== this.ownerGeneration || existing.ownerNonce !== this.ownerNonce) {
				throw new TreeStateError("owner-mismatch", `live ${safeMachineId} belongs to another owner`);
			}
			try {
				unlinkSync(this._livePath(safeMachineId));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
					throw new TreeStateError(
						"unlink-failed",
						`cannot remove live ${safeMachineId}: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
			return true;
		});
	}
}

export function openTreeState(options: TreeStateOptions): TreeState {
	return new TreeState(options);
}

/** Paths used by sibling modules (catalog) without duplicating layout. */
export function treeDirFor(agentDir: string, treeId: string): string {
	assertSafeSegment(treeId, "treeId");
	return resolveSubagentsPath(agentDir, "trees", treeId);
}

export function pendingDirFor(agentDir: string, treeId: string): string {
	assertSafeSegment(treeId, "treeId");
	return resolveSubagentsPath(agentDir, "pending", treeId);
}
