/**
 * Host-neutral Save-operation receipt ledger.
 *
 * Store lives under the isolated `<agentDir>/workflow-receipts/` only (never
 * inside a PhysGo project; project state remains the sole workflow authority).
 * Ledger writes are atomic (temp + rename) and serialized by a per-project
 * lock file. Corrupt ledgers fail closed and are never overwritten.
 *
 * No Pi imports, no network, no shell.
 */

import { createHash } from "node:crypto";
import { closeSync, openSync, writeSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { isValidOperationId, SAVE_RECEIPT_STATUSES } from "./save.ts";

export const RECEIPT_LEDGER_SCHEMA_VERSION = 1;
export const RECEIPT_DIR_NAME = "workflow-receipts";

export class ReceiptStoreError extends Error {
	code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "ReceiptStoreError";
		this.code = code;
	}
}

function isRecord(value: unknown): value is Record<string, any> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export function projectKeyFor(projectRoot: unknown): string {
	if (typeof projectRoot !== "string" || projectRoot.trim().length === 0) {
		throw new ReceiptStoreError("INVALID_PROJECT_ROOT", "project root is required");
	}
	const normalized = path.resolve(projectRoot).replace(/\/+$/, "") || "/";
	return createHash("sha256").update(normalized, "utf8").digest("hex");
}

function validateLedgerShape(parsed: unknown, key: string): Record<string, any> {
	if (!isRecord(parsed)) throw new ReceiptStoreError("RECEIPT_LEDGER_CORRUPT", "ledger is not an object");
	if (parsed.schemaVersion !== RECEIPT_LEDGER_SCHEMA_VERSION) {
		throw new ReceiptStoreError("RECEIPT_LEDGER_CORRUPT", "ledger schemaVersion is unsupported");
	}
	if (parsed.projectKey !== key) {
		throw new ReceiptStoreError("RECEIPT_LEDGER_CORRUPT", "ledger projectKey mismatch");
	}
	if (!Number.isInteger(parsed.generation) || parsed.generation < 0) {
		throw new ReceiptStoreError("RECEIPT_LEDGER_CORRUPT", "ledger generation is invalid");
	}
	if (parsed.activeOpId !== null && !isValidOperationId(parsed.activeOpId)) {
		throw new ReceiptStoreError("RECEIPT_LEDGER_CORRUPT", "ledger activeOpId is invalid");
	}
	if (!isRecord(parsed.operations)) {
		throw new ReceiptStoreError("RECEIPT_LEDGER_CORRUPT", "ledger operations is invalid");
	}
	for (const [opId, receipt] of Object.entries(parsed.operations)) {
		if (!isValidOperationId(opId) || !isRecord(receipt)) {
			throw new ReceiptStoreError("RECEIPT_LEDGER_CORRUPT", `ledger operation ${opId} is invalid`);
		}
		if (receipt.opId !== opId || !SAVE_RECEIPT_STATUSES.includes(receipt.status)) {
			throw new ReceiptStoreError("RECEIPT_LEDGER_CORRUPT", `ledger receipt ${opId} is invalid`);
		}
	}
	return parsed;
}

export function createReceiptStore(options: any = {}) {
	const agentDir = options.agentDir;
	if (typeof agentDir !== "string" || agentDir.trim().length === 0) {
		throw new ReceiptStoreError("NO_AGENT_DIR", "agentDir is required for receipt storage");
	}
	const rootDir = path.join(path.resolve(agentDir), RECEIPT_DIR_NAME);
	const locksDir = path.join(rootDir, "locks");
	const lockTimeoutMs =
		typeof options.lockTimeoutMs === "number" && Number.isFinite(options.lockTimeoutMs)
			? options.lockTimeoutMs
			: 2000;
	const lockStaleMs =
		typeof options.lockStaleMs === "number" && Number.isFinite(options.lockStaleMs) ? options.lockStaleMs : 30_000;

	function pathsFor(projectRoot: string) {
		const key = projectKeyFor(projectRoot);
		return {
			key,
			ledger: path.join(rootDir, `${key}.json`),
			lock: path.join(locksDir, `${key}.lock`),
		};
	}

	function emptyLedger(projectRoot: string, key: string) {
		return {
			schemaVersion: RECEIPT_LEDGER_SCHEMA_VERSION,
			projectKey: key,
			projectRoot: path.resolve(projectRoot),
			generation: 0,
			activeOpId: null,
			operations: {},
		};
	}

	async function readLedger(projectRoot: string): Promise<Record<string, any>> {
		const p = pathsFor(projectRoot);
		let raw: string;
		try {
			raw = await readFile(p.ledger, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return emptyLedger(projectRoot, p.key);
			throw new ReceiptStoreError(
				"RECEIPT_LEDGER_UNREADABLE",
				`receipt ledger unreadable: ${error instanceof Error ? error.message : "error"}`,
			);
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			throw new ReceiptStoreError("RECEIPT_LEDGER_CORRUPT", "receipt ledger is not valid JSON");
		}
		return validateLedgerShape(parsed, p.key);
	}

	async function writeLedger(projectRoot: string, ledger: unknown) {
		const p = pathsFor(projectRoot);
		await mkdir(rootDir, { recursive: true, mode: 0o700 });
		const temp = `${p.ledger}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
		try {
			await writeFile(temp, `${JSON.stringify(ledger, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
			await rename(temp, p.ledger);
			try {
				await chmod(p.ledger, 0o600);
			} catch {
				// best-effort permissions hardening
			}
		} catch (error) {
			try {
				await rm(temp, { force: true });
			} catch {
				// ignore cleanup failure
			}
			throw new ReceiptStoreError(
				"RECEIPT_LEDGER_WRITE_FAILED",
				`receipt ledger write failed: ${error instanceof Error ? error.message : "error"}`,
			);
		}
	}

	async function acquireLock(lockPath: string): Promise<() => Promise<void>> {
		await mkdir(locksDir, { recursive: true, mode: 0o700 });
		const deadline = Date.now() + lockTimeoutMs;
		while (true) {
			try {
				const fd = openSync(lockPath, "wx", 0o600);
				try {
					writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
				} finally {
					closeSync(fd);
				}
				return async () => {
					try {
						await unlink(lockPath);
					} catch {
						// lock already released/removed
					}
				};
			} catch (error) {
				if ((error as NodeJS.ErrnoException | null)?.code !== "EEXIST") {
					throw new ReceiptStoreError(
						"RECEIPT_LOCK_FAILED",
						`receipt lock failed: ${error instanceof Error ? error.message : "error"}`,
					);
				}
				try {
					const info = await stat(lockPath);
					if (Date.now() - info.mtimeMs > lockStaleMs) {
						await unlink(lockPath);
						continue;
					}
				} catch {
					// lock disappeared; retry acquisition
					continue;
				}
				if (Date.now() >= deadline) {
					throw new ReceiptStoreError("RECEIPT_LOCKED", "receipt ledger is locked by another operation");
				}
				await sleep(20);
			}
		}
	}

	async function withLedger(projectRoot: string, fn: (ledger: Record<string, any>) => any): Promise<any> {
		const p = pathsFor(projectRoot);
		const release = await acquireLock(p.lock);
		try {
			const ledger = await readLedger(projectRoot);
			const outcome = await fn(ledger);
			if (!isRecord(outcome) || outcome.write !== false) {
				await writeLedger(projectRoot, ledger);
			}
			return isRecord(outcome) ? outcome.value : undefined;
		} finally {
			await release();
		}
	}

	return {
		rootDir,
		projectKeyFor,
		async getReceipt(projectRoot: string, opId: unknown) {
			if (!isValidOperationId(opId)) {
				throw new ReceiptStoreError("INVALID_OPERATION_ID", "invalid save operation id");
			}
			const ledger = await readLedger(projectRoot);
			const receipt = ledger.operations[opId];
			return isRecord(receipt) ? receipt : null;
		},
		async listReceipts(projectRoot: string) {
			const ledger = await readLedger(projectRoot);
			return Object.values(ledger.operations as Record<string, any>).sort(
				(a: any, b: any) =>
					String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")) ||
					String(a.opId ?? "").localeCompare(String(b.opId ?? "")),
			);
		},
		async readLedger(projectRoot: string) {
			return readLedger(projectRoot);
		},
		withLedger,
		withProjectLock(projectRoot: string, fn: () => any) {
			const p = pathsFor(projectRoot);
			return acquireLock(p.lock).then(async (release) => {
				try {
					return await fn();
				} finally {
					await release();
				}
			});
		},
	};
}
