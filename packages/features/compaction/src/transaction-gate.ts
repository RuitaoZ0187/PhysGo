/**
 * Step 2d external single-transaction gate for the compaction product hook.
 *
 * Scope choice: a single global lock per agentDir (`<agentDir>/compaction.lock`)
 * is used, not per-session locks. Compaction can write the same agent/session
 * storage paths and Pi 1.10 manual compaction is not concurrency-safe; refusing
 * any overlapping product compaction across sessions/processes is the
 * conservative fail-closed choice. The adapter's own per-session in-process lock
 * remains as an additional inner guard.
 *
 * Semantics:
 *  - In-process guard (module-level Set keyed by resolved lockPath) plus an
 *    atomic cross-process file lock created with O_EXCL (`flag: "wx"`, mode 0600).
 *  - Lock file holds a JSON record with a fresh random token, pid, acquiredAt
 *    and optional sessionKey (no secrets).
 *  - Acquisition never queues and never retries. If the lock file exists and is
 *    valid/fresh it reports `busy`; if it is corrupt/unreadable/older than
 *    staleMs it still refuses fail-closed (`corrupt-lock`/`lock-unreadable`/
 *    `stale-lock`); if creation fails (missing/unwritable lockDir, etc.) it
 *    reports `lock-error` (`create-failed`). No existing lock file is ever
 *    overwritten/removed by a failed acquisition.
 *  - release() verifies the on-disk token still equals this handle's token and
 *    only unlinks the lock file when it owns it. Token mismatch/corrupt file
 *    leaves the foreign lock in place and reports failure.
 *  - Only the injected lockDir/lockPath is read/written; no other paths are
 *    touched and no directories/files are auto-created except the lock file
 *    itself inside an existing lockDir.
 */
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

export const COMPACTION_LOCK_FILE_NAME = "compaction.lock";
export const COMPACTION_LOCK_SCHEMA_VERSION = 1;
export const DEFAULT_STALE_LOCK_MS = 10 * 60 * 1000;

// Shared across independently loaded copies of this module in the same process
// so inspect/clear and TransactionGate report the same in-process ownership.
const IN_PROCESS_LOCKS = (() => {
	const key = Symbol.for("physgo.compaction.inProcessLocks");
	const holder = globalThis as any;
	if (!(holder[key] instanceof Set)) holder[key] = new Set();
	return holder[key] as Set<string>;
})();

function isPlainObject(value: any): value is Record<string, any> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: any): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function errorCode(error: any): string | null {
	return error && typeof error === "object" && typeof error.code === "string" ? error.code : null;
}

function safeMessage(error: any): string {
	const message = error instanceof Error ? error.message : String(error ?? "unknown error");
	return message.slice(0, 200);
}

function errorDetail(error: any): string {
	const code = errorCode(error);
	if (code === "ENOENT") return "path not found";
	if (code === "EACCES" || code === "EPERM") return "permission denied";
	if (code === "ENOTDIR") return "not a directory";
	if (code === "EISDIR") return "is a directory";
	return safeMessage(error);
}

function failure(reason: any, code: any, message: any, lockPath: any, details?: any): any {
	return {
		ok: false,
		reason,
		code,
		message,
		lockPath,
		...(details !== undefined ? { details } : {}),
	};
}

export function getCompactionLockPath(agentDir?: any): string {
	if (!isNonEmptyString(agentDir) || agentDir.includes("\0")) {
		throw new Error("agentDir must be an explicit non-empty path string");
	}
	return join(agentDir, COMPACTION_LOCK_FILE_NAME);
}

function resolveLockPath(options: any): string | null {
	const opts = isPlainObject(options) ? options : {};
	try {
		if (isNonEmptyString(opts.lockPath)) {
			if (opts.lockPath.includes("\0")) return null;
			return resolve(opts.lockPath);
		}
		if (!isNonEmptyString(opts.lockDir) || opts.lockDir.includes("\0")) return null;
		const lockFileName = opts.lockFileName || COMPACTION_LOCK_FILE_NAME;
		if (!isNonEmptyString(lockFileName) || lockFileName.includes("\0")) return null;
		if (
			isAbsolute(lockFileName) ||
			lockFileName.includes("/") ||
			lockFileName.includes("\\") ||
			lockFileName === "." ||
			lockFileName === ".." ||
			lockFileName.includes("..")
		) {
			return null;
		}
		const lockDir = resolve(opts.lockDir);
		const candidate = resolve(join(lockDir, lockFileName));
		const rel = relative(lockDir, candidate);
		if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) return null;
		return candidate;
	} catch {
		return null;
	}
}

function readLockRecord(lockPath: any): any {
	let text: string;
	try {
		text = readFileSync(lockPath, "utf8");
	} catch (error) {
		if (errorCode(error) === "ENOENT") return { ok: false, code: "missing", detail: "lock file disappeared" };
		return { ok: false, code: "unreadable-lock", detail: errorDetail(error) };
	}
	let parsed: any;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { ok: false, code: "corrupt-lock", detail: "lock file is not valid JSON", rawText: text };
	}
	if (!isPlainObject(parsed)) {
		return { ok: false, code: "corrupt-lock", detail: "lock file must contain a JSON object", rawText: text };
	}
	if (parsed.schemaVersion !== COMPACTION_LOCK_SCHEMA_VERSION) {
		return { ok: false, code: "corrupt-lock", detail: "unsupported lock schemaVersion", rawText: text };
	}
	if (!isNonEmptyString(parsed.token)) {
		return { ok: false, code: "corrupt-lock", detail: "lock token is missing", rawText: text };
	}
	if (!Number.isInteger(parsed.pid) || parsed.pid <= 0) {
		return { ok: false, code: "corrupt-lock", detail: "lock pid is invalid", rawText: text };
	}
	if (typeof parsed.acquiredAt !== "number" || !Number.isFinite(parsed.acquiredAt) || parsed.acquiredAt < 0) {
		return { ok: false, code: "corrupt-lock", detail: "lock acquiredAt is invalid", rawText: text };
	}
	return { ok: true, record: parsed };
}

function shortDigest(value: any): string {
	return createHash("sha256").update(String(value), "utf8").digest("hex").slice(0, 16);
}

function recordFingerprint(record: any): string {
	return shortDigest(
		[record.schemaVersion, record.token, record.pid, record.acquiredAt, record.sessionKey ?? ""]
			.map((item) => String(item))
			.join("\0"),
	);
}

function corruptFingerprint(rawText: any): string {
	return shortDigest(`corrupt\0${typeof rawText === "string" ? rawText : ""}`);
}

function fingerprintOfReadResult(recordResult: any): string | null {
	if (recordResult?.ok) return recordFingerprint(recordResult.record);
	if (recordResult?.code === "corrupt-lock" && typeof recordResult.rawText === "string")
		return corruptFingerprint(recordResult.rawText);
	return null;
}

export class TransactionGate {
	declare lockPath: string | null;
	declare clock: () => any;
	declare staleMs: number;
	declare pid: number;
	declare held: any;

	constructor(options: any = {}) {
		const opts = isPlainObject(options) ? options : {};
		this.lockPath = resolveLockPath(opts);
		this.clock = typeof opts.clock === "function" ? opts.clock : () => Date.now();
		this.staleMs =
			typeof opts.staleMs === "number" && Number.isFinite(opts.staleMs) && opts.staleMs >= 0
				? opts.staleMs
				: DEFAULT_STALE_LOCK_MS;
		this.pid = Number.isInteger(opts.pid) && opts.pid > 0 ? opts.pid : process.pid;
		this.held = null;
	}

	_now(): any {
		return this.clock();
	}

	tryAcquire(sessionKey: any = null): any {
		if (!isNonEmptyString(this.lockPath)) {
			return failure("lock-error", "lock-path-unavailable", "Compaction lock path is unavailable.", null);
		}
		if (this.held) {
			return failure(
				"locked",
				"already-held",
				"This gate instance already holds the compaction lock.",
				this.lockPath,
			);
		}
		if (IN_PROCESS_LOCKS.has(this.lockPath)) {
			return failure("locked", "in-process-busy", "Compaction lock is already held in this process.", this.lockPath);
		}
		let now: any;
		try {
			now = this._now();
		} catch {
			return failure("lock-error", "clock-invalid", "Injected clock threw an exception.", this.lockPath);
		}
		if (typeof now !== "number" || !Number.isFinite(now) || now < 0) {
			return failure("lock-error", "clock-invalid", "Injected clock returned an invalid timestamp.", this.lockPath);
		}
		const token = randomUUID();
		const record = {
			schemaVersion: COMPACTION_LOCK_SCHEMA_VERSION,
			token,
			pid: this.pid,
			acquiredAt: now,
			sessionKey: isNonEmptyString(sessionKey) ? sessionKey : null,
		};
		try {
			writeFileSync(this.lockPath, `${JSON.stringify(record)}\n`, {
				encoding: "utf8",
				flag: "wx",
				mode: 0o600,
			});
		} catch (error) {
			if (errorCode(error) === "EEXIST") {
				const existing = readLockRecord(this.lockPath);
				if (!existing.ok) {
					if (existing.code === "missing") {
						return failure(
							"locked",
							"lock-raced",
							"Compaction lock appeared and disappeared during acquisition; refusing fail-closed.",
							this.lockPath,
						);
					}
					return failure(
						"locked",
						existing.code,
						`Compaction lock is ${existing.code} (${existing.detail}); refusing fail-closed.`,
						this.lockPath,
					);
				}
				const age = now - existing.record.acquiredAt;
				if (age > this.staleMs) {
					return failure(
						"locked",
						"stale-lock",
						"Existing compaction lock is stale; refusing fail-closed without stealing it.",
						this.lockPath,
						{
							ageMs: age,
							staleMs: this.staleMs,
						},
					);
				}
				return failure("locked", "busy", "Compaction lock is held by another transaction.", this.lockPath, {
					ageMs: age,
				});
			}
			return failure(
				"lock-error",
				"create-failed",
				`Cannot create compaction lock (${errorDetail(error)}); refusing fail-closed.`,
				this.lockPath,
			);
		}

		IN_PROCESS_LOCKS.add(this.lockPath);
		const held = { token, lockPath: this.lockPath, pid: this.pid, acquiredAt: now, sessionKey: record.sessionKey };
		this.held = held;
		return {
			ok: true,
			token,
			lockPath: this.lockPath,
			pid: this.pid,
			acquiredAt: now,
			sessionKey: record.sessionKey,
			release: () => this.release(),
		};
	}

	ownsLock(): boolean {
		const held = this.held;
		if (!held || !IN_PROCESS_LOCKS.has(held.lockPath)) return false;
		try {
			const file = lstatSync(held.lockPath);
			if (!file.isFile() || file.nlink !== 1) return false;
			const live = readLockRecord(held.lockPath);
			return (
				live.ok &&
				live.record.token === held.token &&
				live.record.pid === held.pid &&
				live.record.acquiredAt === held.acquiredAt &&
				live.record.sessionKey === held.sessionKey
			);
		} catch {
			return false;
		}
	}
	release(): any {
		const held = this.held;
		const owned = this.ownsLock();
		if (!held) {
			return {
				ok: false,
				code: "not-held",
				message: "This gate instance does not hold a compaction lock.",
				lockPath: this.lockPath,
			};
		}
		this.held = null;
		IN_PROCESS_LOCKS.delete(held.lockPath);

		let text: string;
		try {
			text = readFileSync(held.lockPath, "utf8");
		} catch (error) {
			if (errorCode(error) === "ENOENT") {
				return {
					ok: true,
					code: "already-missing",
					message: "Lock file was already absent; nothing to release.",
					lockPath: held.lockPath,
				};
			}
			return {
				ok: false,
				code: "read-failed",
				message: `Cannot verify lock ownership before release (${errorDetail(error)}); lock left in place.`,
				lockPath: held.lockPath,
			};
		}
		let parsed: any;
		try {
			parsed = JSON.parse(text);
		} catch {
			return {
				ok: false,
				code: "corrupt-lock",
				message: "Lock file is corrupt; refusing to remove a lock not verifiably owned.",
				lockPath: held.lockPath,
			};
		}
		if (!owned || !isPlainObject(parsed) || parsed.token !== held.token) {
			return {
				ok: false,
				code: "token-mismatch",
				message: "Lock ownership no longer matches this handle. Leaving the foreign lock in place.",
				lockPath: held.lockPath,
			};
		}
		try {
			unlinkSync(held.lockPath);
		} catch (error) {
			if (errorCode(error) === "ENOENT") {
				return {
					ok: true,
					code: "already-missing",
					message: "Lock file was already absent; nothing to release.",
					lockPath: held.lockPath,
				};
			}
			return {
				ok: false,
				code: "unlink-failed",
				message: `Cannot remove owned lock (${errorDetail(error)}).`,
				lockPath: held.lockPath,
			};
		}
		return { ok: true, code: "released", message: "Owned compaction lock released.", lockPath: held.lockPath };
	}
}

/**
 * Read-only inspection of the compaction lock. Never acquires, modifies, steals
 * or removes the lock. The random token value is deliberately not returned;
 * only `tokenPresent` and non-sensitive metadata (pid/age/status) are exposed.
 */
export function inspectCompactionLock(input: any = {}): any {
	const opts = isPlainObject(input) ? input : {};
	const lockPath = resolveLockPath(opts);
	if (!isNonEmptyString(lockPath)) {
		return {
			ok: false,
			exists: false,
			status: "unavailable",
			lockPath: null,
			inProcessHeld: false,
			fingerprint: null,
			detail: "lock path unavailable",
		};
	}
	const inProcessHeld = IN_PROCESS_LOCKS.has(lockPath);
	const clock = typeof opts.clock === "function" ? opts.clock : () => Date.now();
	const staleMs =
		typeof opts.staleMs === "number" && Number.isFinite(opts.staleMs) && opts.staleMs >= 0
			? opts.staleMs
			: DEFAULT_STALE_LOCK_MS;
	let now: any = null;
	let clockInvalid = false;
	try {
		now = clock();
	} catch {
		clockInvalid = true;
	}
	if (!(typeof now === "number" && Number.isFinite(now) && now >= 0)) clockInvalid = true;
	const record = readLockRecord(lockPath);
	if (clockInvalid) {
		const exists = record.ok || (record.ok === false && record.code !== "missing");
		return {
			ok: false,
			exists,
			status: "unknown",
			lockPath,
			inProcessHeld,
			fingerprint: record.ok ? recordFingerprint(record.record) : fingerprintOfReadResult(record),
			staleMs,
			ageMs: null,
			stale: null,
			code: "clock-invalid",
			reason: "clock-invalid",
			detail: "Injected clock returned an invalid timestamp; lock age/status unknown.",
		};
	}
	if (!record.ok) {
		if (record.code === "missing") {
			return { ok: true, exists: false, status: "absent", lockPath, inProcessHeld, fingerprint: null, staleMs };
		}
		if (record.code === "unreadable-lock") {
			return {
				ok: true,
				exists: true,
				status: "unreadable",
				lockPath,
				inProcessHeld,
				fingerprint: null,
				detail: record.detail,
				staleMs,
			};
		}
		return {
			ok: true,
			exists: true,
			status: "corrupt",
			lockPath,
			inProcessHeld,
			fingerprint: fingerprintOfReadResult(record),
			detail: record.detail,
			staleMs,
		};
	}
	const rec = record.record;
	const ageMs = typeof now === "number" && Number.isFinite(now) && now >= 0 ? now - rec.acquiredAt : null;
	const stale = ageMs === null ? null : ageMs > staleMs;
	return {
		ok: true,
		exists: true,
		status: stale === true ? "stale" : "fresh",
		lockPath,
		inProcessHeld,
		schemaVersion: rec.schemaVersion,
		pid: rec.pid,
		acquiredAt: rec.acquiredAt,
		ageMs,
		stale,
		staleMs,
		tokenPresent: true,
		sessionKeyPresent: isNonEmptyString(rec.sessionKey),
		fingerprint: recordFingerprint(rec),
	};
}

/**
 * Explicit user-requested lock clear (only called by the /compaction lock clear
 * command after its own ctx.ui.confirm and fingerprint preview). Re-reads the
 * lock immediately before unlink and compares the non-sensitive fingerprint from
 * inspectCompactionLock; changed/missing/unreadable/corrupt/foreign lock states
 * fail closed with no deletion. Only an exact match of the previewed record (or
 * exact same previewed corrupt bytes, preserving explicit preview-of-corrupt
 * clear behavior) is unlinked. Never queued/retried; session content untouched.
 * There is still a tiny read-then-unlink window (not a kernel CAS).
 */
export function clearCompactionLock(input: any = {}): any {
	const opts = isPlainObject(input) ? input : {};
	const lockPath = resolveLockPath(opts);
	if (!isNonEmptyString(lockPath)) {
		return { ok: false, cleared: false, status: "unavailable", reason: "lock-path-unavailable", lockPath: null };
	}
	const expected = isNonEmptyString(opts.expectedFingerprint) ? opts.expectedFingerprint : null;
	if (!expected) {
		return {
			ok: false,
			cleared: false,
			status: "changed-before-clear",
			reason: "changed-before-clear",
			code: "expected-fingerprint-required",
			message: "An expectedFingerprint from lock inspection is required; nothing was deleted.",
			lockPath,
		};
	}
	const current = readLockRecord(lockPath);
	if (!current.ok && current.code === "missing") {
		return {
			ok: false,
			cleared: false,
			status: "changed-before-clear",
			reason: "changed-before-clear",
			code: "changed-before-clear",
			message: "Compaction lock no longer exists; nothing was deleted.",
			lockPath,
		};
	}
	if (!current.ok && current.code === "unreadable-lock") {
		return {
			ok: false,
			cleared: false,
			status: "changed-before-clear",
			reason: "changed-before-clear",
			code: "lock-unreadable",
			message: "Compaction lock is now unreadable; refusing to delete. Nothing was deleted.",
			lockPath,
		};
	}
	const currentFingerprint = fingerprintOfReadResult(current);
	if (!currentFingerprint || currentFingerprint !== expected) {
		return {
			ok: false,
			cleared: false,
			status: "changed-before-clear",
			reason: "changed-before-clear",
			code: "changed-before-clear",
			message:
				"Compaction lock changed since inspection; refusing to delete. Nothing was deleted; re-run /compaction lock status.",
			lockPath,
		};
	}
	try {
		unlinkSync(lockPath);
		return { ok: true, cleared: true, status: "cleared", lockPath, fingerprint: expected };
	} catch (error) {
		if (errorCode(error) === "ENOENT") {
			return {
				ok: false,
				cleared: false,
				status: "changed-before-clear",
				reason: "changed-before-clear",
				code: "changed-before-clear",
				message: "Compaction lock disappeared before deletion; nothing was deleted.",
				lockPath,
			};
		}
		return {
			ok: false,
			cleared: false,
			status: "clear-failed",
			reason: "clear-failed",
			code: "unlink-failed",
			message: `Cannot clear compaction lock (${errorDetail(error)}); nothing was deleted.`,
			lockPath,
		};
	}
}
