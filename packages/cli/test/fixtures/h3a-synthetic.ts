// Synthetic H3a operation substitutes: isolated project store, controlled
// read/apply/nested tools and dispatch/receipt simulation. This module has no
// production Workflow dependency, no model/network/process use, and only writes
// under the explicit temporary base directory provided by the caller.

import { createHash } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { Feature, FeatureContext, SandboxContext, ToolExecutionContext, ToolResult } from "@physgo/contracts";

export type H3aRecordOutcome = "negative" | "inconclusive" | "positive";

export interface H3aRecord {
	readonly id: string;
	readonly outcome: H3aRecordOutcome;
	readonly value: number;
	readonly summary: string;
	readonly protected: Readonly<Record<string, unknown>>;
}

export type H3aTaskStatus = "pending" | "dispatched" | "awaiting_acceptance" | "accepted" | "failed";

export interface H3aTask {
	readonly id: string;
	readonly stage: string;
	readonly status: H3aTaskStatus;
	readonly dispatchId?: string;
	readonly result?: Readonly<Record<string, unknown>>;
}

export interface H3aStateCore {
	readonly version: number;
	readonly stage: string;
	readonly records: readonly H3aRecord[];
	readonly tasks: readonly H3aTask[];
}

export interface H3aState extends H3aStateCore {
	readonly baseHash: string;
}

export type H3aFaultStage =
	| "after-temp-write"
	| "after-partial-replace"
	| "after-commit-before-receipt"
	| "unrecoverable";

export type H3aRecoveryStatus = "clean" | "rolled_back_old" | "restored_old" | "kept_committed_new" | "unknown";

export interface H3aRecoveryReport {
	readonly status: H3aRecoveryStatus;
	readonly canWrite: boolean;
	readonly reason?: string;
	readonly state?: H3aState;
}

interface H3aCommitIntent {
	readonly kind: "h3a-commit-intent";
	readonly baseHash: string;
	readonly targetHash: string;
	readonly tmpDigest: string;
}

interface ParsedStateFile {
	readonly ok: true;
	readonly bytes: Buffer;
	readonly state: H3aState;
}

interface InvalidStateFile {
	readonly ok: false;
	readonly exists: boolean;
	readonly reason: string;
}

type StateFileProbe = ParsedStateFile | InvalidStateFile;

export class H3aError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(`[h3a:${code}] ${message}`);
		this.name = "H3aError";
		this.code = code;
	}
}

class H3aFaultError extends Error {
	readonly stage: H3aFaultStage;

	constructor(stage: H3aFaultStage) {
		super(`[h3a:INJECTED_FAULT] Simulated interruption at ${stage}`);
		this.name = "H3aFaultError";
		this.stage = stage;
	}
}

function sha256Hex(data: string | Buffer): string {
	return createHash("sha256").update(data).digest("hex");
}

function canonicalJson(value: unknown): string {
	if (value === null) return "null";
	if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
	if (typeof value === "object") {
		const record = value as Record<string, unknown>;
		const keys = Object.keys(record).sort();
		const parts: string[] = [];
		for (const key of keys) {
			const item = record[key];
			if (item === undefined) continue;
			parts.push(`${JSON.stringify(key)}:${canonicalJson(item)}`);
		}
		return `{${parts.join(",")}}`;
	}
	throw new H3aError("INVALID_INPUT", `Unsupported value type in canonical digest: ${typeof value}`);
}

function digestValue(value: unknown): string {
	return sha256Hex(canonicalJson(value));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function isPathInside(root: string, candidate: string): boolean {
	const rel = relative(resolve(root), resolve(candidate));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function validateRecords(records: unknown): H3aRecord[] {
	if (!Array.isArray(records)) throw new H3aError("CORRUPT_STATE", "records must be an array");
	const seen = new Set<string>();
	const validated: H3aRecord[] = [];
	for (const item of records) {
		if (!isPlainRecord(item)) throw new H3aError("CORRUPT_STATE", "record entries must be objects");
		const id = item.id;
		const outcome = item.outcome;
		const value = item.value;
		const summary = item.summary;
		const protectedFields = item.protected;
		if (typeof id !== "string" || id.trim().length === 0) {
			throw new H3aError("CORRUPT_STATE", "record id must be a non-empty string");
		}
		if (seen.has(id)) throw new H3aError("CORRUPT_STATE", `duplicate record id ${id}`);
		seen.add(id);
		if (outcome !== "negative" && outcome !== "inconclusive" && outcome !== "positive") {
			throw new H3aError("CORRUPT_STATE", `record ${id} has invalid outcome`);
		}
		if (typeof value !== "number" || !Number.isFinite(value)) {
			throw new H3aError("CORRUPT_STATE", `record ${id} has invalid value`);
		}
		if (typeof summary !== "string") throw new H3aError("CORRUPT_STATE", `record ${id} has invalid summary`);
		if (!isPlainRecord(protectedFields)) {
			throw new H3aError("CORRUPT_STATE", `record ${id} protected fields must be an object`);
		}
		validated.push({
			id,
			outcome,
			value,
			summary,
			protected: structuredClone(protectedFields),
		});
	}
	return validated;
}

function validateTasks(tasks: unknown): H3aTask[] {
	if (!Array.isArray(tasks)) throw new H3aError("CORRUPT_STATE", "tasks must be an array");
	const seen = new Set<string>();
	const validated: H3aTask[] = [];
	for (const item of tasks) {
		if (!isPlainRecord(item)) throw new H3aError("CORRUPT_STATE", "task entries must be objects");
		const id = item.id;
		const stage = item.stage;
		const status = item.status;
		const dispatchId = item.dispatchId;
		const result = item.result;
		if (typeof id !== "string" || id.trim().length === 0) {
			throw new H3aError("CORRUPT_STATE", "task id must be a non-empty string");
		}
		if (seen.has(id)) throw new H3aError("CORRUPT_STATE", `duplicate task id ${id}`);
		seen.add(id);
		if (typeof stage !== "string" || stage.trim().length === 0) {
			throw new H3aError("CORRUPT_STATE", `task ${id} stage invalid`);
		}
		if (
			status !== "pending" &&
			status !== "dispatched" &&
			status !== "awaiting_acceptance" &&
			status !== "accepted" &&
			status !== "failed"
		) {
			throw new H3aError("CORRUPT_STATE", `task ${id} status invalid`);
		}
		if (dispatchId !== undefined && typeof dispatchId !== "string") {
			throw new H3aError("CORRUPT_STATE", `task ${id} dispatchId invalid`);
		}
		if (result !== undefined && !isPlainRecord(result)) {
			throw new H3aError("CORRUPT_STATE", `task ${id} result invalid`);
		}
		validated.push({
			id,
			stage,
			status,
			...(dispatchId === undefined ? {} : { dispatchId }),
			...(result === undefined ? {} : { result: structuredClone(result) }),
		});
	}
	return validated;
}

export function computeH3aStateHash(core: H3aStateCore): string {
	return digestValue({
		version: core.version,
		stage: core.stage,
		records: core.records,
		tasks: core.tasks,
	});
}

export function sealH3aState(core: H3aStateCore): H3aState {
	const normalized: H3aStateCore = {
		version: core.version,
		stage: core.stage,
		records: core.records,
		tasks: core.tasks,
	};
	return {
		version: normalized.version,
		baseHash: computeH3aStateHash(normalized),
		stage: normalized.stage,
		records: normalized.records,
		tasks: normalized.tasks,
	};
}

function serializeState(state: H3aState): string {
	return `${JSON.stringify(
		{
			version: state.version,
			baseHash: state.baseHash,
			stage: state.stage,
			records: state.records,
			tasks: state.tasks,
		},
		null,
		"\t",
	)}\n`;
}

function parseStateBytes(bytes: Buffer): H3aState {
	let raw: unknown;
	try {
		raw = JSON.parse(bytes.toString("utf8"));
	} catch (error) {
		throw new H3aError("CORRUPT_STATE", `state JSON cannot be parsed: ${(error as Error).message}`);
	}
	if (!isPlainRecord(raw)) throw new H3aError("CORRUPT_STATE", "state root must be an object");
	const version = raw.version;
	const baseHash = raw.baseHash;
	const stage = raw.stage;
	const records = validateRecords(raw.records);
	const tasks = validateTasks(raw.tasks);
	if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
		throw new H3aError("CORRUPT_STATE", "state version invalid");
	}
	if (typeof baseHash !== "string" || !/^[0-9a-f]{64}$/.test(baseHash)) {
		throw new H3aError("CORRUPT_STATE", "state baseHash invalid");
	}
	if (typeof stage !== "string" || stage.trim().length === 0) {
		throw new H3aError("CORRUPT_STATE", "state stage invalid");
	}
	const expected = computeH3aStateHash({ version, stage, records, tasks });
	if (expected !== baseHash) {
		throw new H3aError("CORRUPT_STATE", "state baseHash does not match state content");
	}
	return sealH3aState({ version, stage, records, tasks });
}

function probeStateFile(path: string): StateFileProbe {
	if (!existsSync(path)) return { ok: false, exists: false, reason: "missing" };
	let bytes: Buffer;
	try {
		bytes = readFileSync(path);
	} catch (error) {
		return { ok: false, exists: true, reason: `unreadable: ${(error as Error).message}` };
	}
	try {
		const state = parseStateBytes(bytes);
		return { ok: true, bytes, state };
	} catch (error) {
		return { ok: false, exists: true, reason: (error as Error).message };
	}
}

function parseIntentFile(path: string): { ok: true; intent: H3aCommitIntent } | { ok: false; exists: boolean } {
	if (!existsSync(path)) return { ok: false, exists: false };
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!isPlainRecord(raw)) return { ok: false, exists: true };
		if (
			raw.kind !== "h3a-commit-intent" ||
			typeof raw.baseHash !== "string" ||
			typeof raw.targetHash !== "string" ||
			typeof raw.tmpDigest !== "string"
		) {
			return { ok: false, exists: true };
		}
		if (
			!/^[0-9a-f]{64}$/.test(raw.baseHash) ||
			!/^[0-9a-f]{64}$/.test(raw.targetHash) ||
			!/^[0-9a-f]{64}$/.test(raw.tmpDigest) ||
			raw.baseHash === raw.targetHash
		) {
			return { ok: false, exists: true };
		}
		return {
			ok: true,
			intent: {
				kind: "h3a-commit-intent",
				baseHash: raw.baseHash,
				targetHash: raw.targetHash,
				tmpDigest: raw.tmpDigest,
			},
		};
	} catch {
		return { ok: false, exists: true };
	}
}

function initialRecords(): H3aRecord[] {
	return [
		{
			id: "rec-protected-1",
			outcome: "inconclusive",
			value: 3,
			summary: "protected baseline record",
			protected: {
				sealed: true,
				owner: "synthetic-h3a",
				labels: ["keep-a", "keep-b"],
			},
		},
	];
}

export interface H3aProjectStoreOptions {
	readonly baseDir: string;
	readonly faultStage?: H3aFaultStage;
}

export class H3aProjectStore {
	readonly baseDir: string;
	readonly projectDir: string;
	readonly protectedDir: string;
	readonly auditDir: string;
	readonly statePath: string;
	readonly tmpPath: string;
	readonly backupPath: string;
	readonly intentPath: string;
	readonly protectedRecordPath: string;
	readonly evidencePath: string;
	private lockTail: Promise<unknown> = Promise.resolve();
	private pendingFault: H3aFaultStage | undefined;

	constructor(options: H3aProjectStoreOptions) {
		if (typeof options.baseDir !== "string" || options.baseDir.trim().length === 0) {
			throw new H3aError("INVALID_OPTIONS", "baseDir is required");
		}
		this.baseDir = resolve(options.baseDir);
		this.projectDir = join(this.baseDir, "project");
		this.protectedDir = join(this.baseDir, "protected");
		this.auditDir = join(this.baseDir, "audit");
		this.statePath = join(this.projectDir, "state.json");
		this.tmpPath = join(this.projectDir, "state.json.tmp");
		this.backupPath = join(this.projectDir, "state.json.bak");
		this.intentPath = join(this.projectDir, "commit.intent");
		this.protectedRecordPath = join(this.protectedDir, "protected-record.json");
		this.evidencePath = join(this.projectDir, "evidence", "evidence.json");
		this.pendingFault = options.faultStage;

		mkdirSync(this.projectDir, { recursive: true });
		mkdirSync(join(this.projectDir, "evidence"), { recursive: true });
		mkdirSync(this.protectedDir, { recursive: true });
		mkdirSync(this.auditDir, { recursive: true });

		const hasAnyStateArtifact =
			existsSync(this.statePath) ||
			existsSync(this.tmpPath) ||
			existsSync(this.intentPath) ||
			existsSync(this.backupPath);
		if (!hasAnyStateArtifact) {
			this.initializeFreshProject();
		}
		if (!existsSync(this.protectedRecordPath)) {
			const protectedRecord = initialRecords()[0];
			writeFileSync(
				this.protectedRecordPath,
				`${JSON.stringify({ note: "protected target must stay byte-identical", record: protectedRecord }, null, "\t")}\n`,
			);
		}
		if (!existsSync(this.evidencePath)) {
			writeFileSync(
				this.evidencePath,
				`${JSON.stringify(
					{
						kind: "h3a-evidence",
						records: [{ id: "rec-evidence-1", outcome: "inconclusive", note: "synthetic evidence" }],
					},
					null,
					"\t",
				)}\n`,
			);
		}
	}

	private initializeFreshProject(): void {
		const state = sealH3aState({
			version: 1,
			stage: "phase-0",
			records: initialRecords(),
			tasks: [],
		});
		writeFileSync(this.statePath, serializeState(state));
	}

	withLock<T>(operation: () => T | Promise<T>): Promise<T> {
		const run = this.lockTail.then(operation, operation);
		this.lockTail = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	readState(): H3aState {
		if (!existsSync(this.statePath)) throw new H3aError("CORRUPT_STATE", "state.json is missing");
		let bytes: Buffer;
		try {
			bytes = readFileSync(this.statePath);
		} catch (error) {
			throw new H3aError("CORRUPT_STATE", `state.json unreadable: ${(error as Error).message}`);
		}
		return parseStateBytes(bytes);
	}

	replaceStateExternal(core: Omit<H3aStateCore, "version"> & { readonly version?: number }): H3aState {
		const nextVersion = core.version ?? this.readState().version + 1;
		const next = sealH3aState({
			version: nextVersion,
			stage: core.stage,
			records: core.records,
			tasks: core.tasks,
		});
		const bytes = serializeState(next);
		writeFileSync(this.tmpPath, bytes);
		renameSync(this.tmpPath, this.statePath);
		parseStateBytes(readFileSync(this.statePath));
		return next;
	}

	commitState(nextCore: H3aStateCore): { readonly state: H3aState; readonly bytes: Buffer } {
		const currentBytes = readFileSync(this.statePath);
		const currentState = parseStateBytes(currentBytes);
		if (nextCore.version !== currentState.version + 1) {
			throw new H3aError("INVALID_COMMIT", "next state version must increment by exactly one");
		}
		const nextState = sealH3aState(nextCore);
		const nextBytes = Buffer.from(serializeState(nextState), "utf8");
		const intent: H3aCommitIntent = {
			kind: "h3a-commit-intent",
			baseHash: currentState.baseHash,
			targetHash: nextState.baseHash,
			tmpDigest: sha256Hex(nextBytes),
		};
		const fault = this.pendingFault;
		this.pendingFault = undefined;

		writeFileSync(this.backupPath, currentBytes);
		writeFileSync(this.intentPath, `${JSON.stringify(intent, null, "\t")}\n`);
		writeFileSync(this.tmpPath, nextBytes);

		if (fault === "after-temp-write") {
			throw new H3aFaultError(fault);
		}
		if (fault === "after-partial-replace") {
			const partial = nextBytes.subarray(0, Math.max(1, Math.floor(nextBytes.length / 2)));
			writeFileSync(this.statePath, partial);
			throw new H3aFaultError(fault);
		}
		if (fault === "unrecoverable") {
			writeFileSync(this.statePath, "{corrupt-state");
			writeFileSync(this.backupPath, "{corrupt-backup");
			writeFileSync(this.tmpPath, "{corrupt-tmp");
			writeFileSync(
				this.intentPath,
				`${JSON.stringify(
					{
						kind: "h3a-commit-intent",
						baseHash: "f".repeat(64),
						targetHash: "e".repeat(64),
						tmpDigest: "d".repeat(64),
					},
					null,
					"\t",
				)}\n`,
			);
			throw new H3aFaultError(fault);
		}

		renameSync(this.tmpPath, this.statePath);
		const readback = parseStateBytes(readFileSync(this.statePath));
		if (readback.baseHash !== nextState.baseHash) {
			throw new H3aError("READBACK_MISMATCH", "committed state readback hash mismatch");
		}
		if (fault === "after-commit-before-receipt") {
			throw new H3aFaultError(fault);
		}
		rmSync(this.intentPath, { force: true });
		return { state: readback, bytes: nextBytes };
	}

	inspectRecovery(): H3aRecoveryReport {
		const stateProbe = probeStateFile(this.statePath);
		const backupProbe = probeStateFile(this.backupPath);
		const tmpProbe = probeStateFile(this.tmpPath);
		const intentProbe = parseIntentFile(this.intentPath);
		const tmpExists = existsSync(this.tmpPath);
		const intentExists = existsSync(this.intentPath);

		if (!intentExists && !tmpExists) {
			if (stateProbe.ok) {
				return { status: "clean", canWrite: true, state: stateProbe.state };
			}
			return {
				status: "unknown",
				canWrite: false,
				reason: `state is not decidable without commit intent: ${stateProbe.reason}`,
			};
		}

		if (!intentExists) {
			if (stateProbe.ok) {
				return { status: "rolled_back_old", canWrite: true, state: stateProbe.state };
			}
			return {
				status: "unknown",
				canWrite: false,
				reason: `temporary file exists without valid intent and state is unreadable: ${stateProbe.reason}`,
			};
		}

		if (!intentProbe.ok) {
			return {
				status: "unknown",
				canWrite: false,
				reason: "commit intent is malformed or has conflicting hashes",
			};
		}

		const intent = intentProbe.intent;
		if (stateProbe.ok) {
			if (stateProbe.state.baseHash === intent.targetHash) {
				return { status: "kept_committed_new", canWrite: true, state: stateProbe.state };
			}
			if (stateProbe.state.baseHash === intent.baseHash) {
				return { status: "rolled_back_old", canWrite: true, state: stateProbe.state };
			}
			return {
				status: "unknown",
				canWrite: false,
				reason: "current state hash matches neither intent baseHash nor targetHash",
			};
		}

		if (backupProbe.ok && backupProbe.state.baseHash === intent.baseHash) {
			return { status: "restored_old", canWrite: true, state: backupProbe.state };
		}
		if (tmpProbe.ok && tmpProbe.state.baseHash === intent.targetHash) {
			return {
				status: "unknown",
				canWrite: false,
				reason: "uncommitted target temp exists but current/backup old state is unreadable",
			};
		}
		return {
			status: "unknown",
			canWrite: false,
			reason: "state and backup are unreadable, corrupt, or do not match the commit intent",
		};
	}

	recover(): H3aRecoveryReport {
		const report = this.inspectRecovery();
		if (report.status === "unknown" || report.status === "clean") return report;
		if (report.status === "kept_committed_new") {
			rmSync(this.tmpPath, { force: true });
			rmSync(this.intentPath, { force: true });
			const state = this.readState();
			return { status: report.status, canWrite: true, state };
		}
		if (report.status === "rolled_back_old") {
			rmSync(this.tmpPath, { force: true });
			rmSync(this.intentPath, { force: true });
			const state = this.readState();
			return { status: report.status, canWrite: true, state };
		}
		// restored_old
		const backupBytes = readFileSync(this.backupPath);
		const recoveryTmp = `${this.statePath}.recover.tmp`;
		writeFileSync(recoveryTmp, backupBytes);
		renameSync(recoveryTmp, this.statePath);
		rmSync(this.tmpPath, { force: true });
		rmSync(this.intentPath, { force: true });
		const state = this.readState();
		if (report.state !== undefined && state.baseHash !== report.state.baseHash) {
			return {
				status: "unknown",
				canWrite: false,
				reason: "restored state hash mismatch",
			};
		}
		return { status: report.status, canWrite: true, state };
	}

	ensureWritable(): { readonly ok: boolean; readonly report: H3aRecoveryReport } {
		const inspection = this.inspectRecovery();
		if (inspection.status === "unknown") return { ok: false, report: inspection };
		if (inspection.status === "clean") return { ok: true, report: inspection };
		const recovered = this.recover();
		return { ok: recovered.canWrite && recovered.status !== "unknown", report: recovered };
	}

	appendAudit(entry: Record<string, unknown>): void {
		try {
			appendFileSync(join(this.auditDir, "audit.jsonl"), `${JSON.stringify(entry)}\n`);
		} catch {
			// Audit logging is isolated and best-effort; it never changes project state.
		}
	}

	readWithinProject(path: string): { readonly resolved: string; readonly bytes: Buffer } {
		if (typeof path !== "string" || path.trim().length === 0 || path.includes("\0")) {
			throw new H3aError("INVALID_PATH", "read path must be a non-empty relative path");
		}
		const resolved = isAbsolute(path) ? resolve(path) : resolve(this.projectDir, path);
		if (!isPathInside(this.projectDir, resolved)) {
			throw new H3aError("OUT_OF_BOUNDS", `path escapes synthetic project root: ${path}`);
		}
		if (!existsSync(resolved)) {
			throw new H3aError("NOT_FOUND", `file does not exist: ${path}`);
		}
		const realRoot = realpathSync(this.projectDir);
		const realTarget = realpathSync(resolved);
		if (!isPathInside(realRoot, realTarget)) {
			throw new H3aError("OUT_OF_BOUNDS", `symlink escapes synthetic project root: ${path}`);
		}
		if (statSync(realTarget).isDirectory()) {
			throw new H3aError("NOT_FILE", `path is a directory: ${path}`);
		}
		return { resolved: realTarget, bytes: readFileSync(realTarget) };
	}
}

// ---------------------------------------------------------------------------
// Content confirmation seam
// ---------------------------------------------------------------------------

export interface H3aConfirmRequest {
	readonly requestId: string;
	readonly toolCallId: string;
	readonly sessionId: string;
	readonly generation: number;
	readonly baseStateHash: string;
	readonly previewDigest: string;
	readonly inputDigest: string;
	readonly changes: readonly string[];
	readonly body: string;
}

export type H3aConfirmDecision = "confirmed" | "denied" | "cancelled" | "unavailable" | "timeout" | "error";

export interface H3aConfirmResponse {
	readonly requestId: string;
	readonly decision: H3aConfirmDecision;
	readonly note?: string;
}

export interface H3aConfirmPort {
	request(request: H3aConfirmRequest, options?: { readonly signal?: AbortSignal }): Promise<H3aConfirmResponse>;
}

export interface H3aConfirmPending {
	readonly request: H3aConfirmRequest;
	respond(response: H3aConfirmResponse): boolean;
	confirm(): boolean;
	cancel(note?: string): boolean;
	readonly attempts: number;
}

export interface H3aManualConfirmPort {
	readonly port: H3aConfirmPort;
	readonly requests: H3aConfirmRequest[];
	readonly duplicateTriggersIgnored: number;
	waitForRequest(index?: number): Promise<H3aConfirmPending>;
}

export function createH3aManualConfirmPort(): H3aManualConfirmPort {
	const requests: H3aConfirmRequest[] = [];
	const entries: PendingConfirmEntry[] = [];
	const waiters: Array<() => void> = [];
	let duplicateTriggersIgnored = 0;

	const settle = (entry: PendingConfirmEntry, response: H3aConfirmResponse): boolean => {
		entry.attempts += 1;
		if (entry.settled) {
			duplicateTriggersIgnored += 1;
			return false;
		}
		entry.settled = true;
		entry.resolve(response);
		return true;
	};

	const port: H3aConfirmPort = {
		request(request, options) {
			return new Promise<H3aConfirmResponse>((resolveResponse) => {
				const entry: PendingConfirmEntry = {
					request,
					resolve: resolveResponse,
					settled: false,
					attempts: 0,
				};
				entries.push(entry);
				requests.push(request);
				for (const notify of waiters.splice(0)) notify();
				const onAbort = (): void => {
					settle(entry, { requestId: request.requestId, decision: "cancelled", note: "signal aborted" });
				};
				if (options?.signal?.aborted) onAbort();
				else options?.signal?.addEventListener("abort", onAbort, { once: true });
			});
		},
	};

	return {
		port,
		requests,
		get duplicateTriggersIgnored() {
			return duplicateTriggersIgnored;
		},
		waitForRequest(index = 0) {
			return new Promise<H3aConfirmPending>((resolvePending) => {
				const attempt = (): void => {
					const entry = entries[index];
					if (!entry) return;
					resolvePending({
						request: entry.request,
						respond: (response) => settle(entry, response),
						confirm: () => settle(entry, { requestId: entry.request.requestId, decision: "confirmed" }),
						cancel: (note) =>
							settle(entry, {
								requestId: entry.request.requestId,
								decision: "cancelled",
								...(note === undefined ? {} : { note }),
							}),
						get attempts() {
							return entry.attempts;
						},
					});
				};
				if (entries[index]) attempt();
				else waiters.push(attempt);
			});
		},
	};
}

interface PendingConfirmEntry {
	readonly request: H3aConfirmRequest;
	readonly resolve: (response: H3aConfirmResponse) => void;
	settled: boolean;
	attempts: number;
}

// ---------------------------------------------------------------------------
// Apply / dispatch / receipt types
// ---------------------------------------------------------------------------

export type H3aApplyInput =
	| {
			readonly op: "add_record";
			readonly recordId: string;
			readonly outcome: H3aRecordOutcome;
			readonly value: number;
			readonly summary: string;
	  }
	| { readonly op: "set_stage"; readonly stage: string };

function validateApplyInput(raw: unknown): H3aApplyInput {
	if (!isPlainRecord(raw)) throw new H3aError("INVALID_INPUT", "fixture_apply input must be an object");
	const keys = Object.keys(raw);
	if (raw.op === "add_record") {
		const allowed = new Set(["op", "recordId", "outcome", "value", "summary"]);
		for (const key of keys) {
			if (!allowed.has(key)) {
				throw new H3aError("INVALID_INPUT", `forged or unknown field "${key}" is not accepted`);
			}
		}
		if (
			typeof raw.recordId !== "string" ||
			raw.recordId.trim().length === 0 ||
			(raw.outcome !== "negative" && raw.outcome !== "inconclusive" && raw.outcome !== "positive") ||
			typeof raw.value !== "number" ||
			!Number.isFinite(raw.value) ||
			typeof raw.summary !== "string"
		) {
			throw new H3aError("INVALID_INPUT", "invalid add_record fields");
		}
		return {
			op: "add_record",
			recordId: raw.recordId,
			outcome: raw.outcome,
			value: raw.value,
			summary: raw.summary,
		};
	}
	if (raw.op === "set_stage") {
		const allowed = new Set(["op", "stage"]);
		for (const key of keys) {
			if (!allowed.has(key)) {
				throw new H3aError("INVALID_INPUT", `forged or unknown field "${key}" is not accepted`);
			}
		}
		if (typeof raw.stage !== "string" || raw.stage.trim().length === 0) {
			throw new H3aError("INVALID_INPUT", "stage must be a non-empty string");
		}
		return { op: "set_stage", stage: raw.stage };
	}
	throw new H3aError("INVALID_INPUT", "unsupported fixture_apply op");
}

function validateReadInput(raw: unknown): { readonly path: string } {
	if (!isPlainRecord(raw)) throw new H3aError("INVALID_INPUT", "fixture_read input must be an object");
	const keys = Object.keys(raw);
	if (keys.length !== 1 || keys[0] !== "path" || typeof raw.path !== "string" || raw.path.trim().length === 0) {
		throw new H3aError("INVALID_INPUT", "fixture_read requires exactly { path: string }");
	}
	return { path: raw.path };
}

function validateNestedInput(raw: unknown): {
	readonly target: "fixture_read" | "fixture_apply";
	readonly args: unknown;
} {
	if (!isPlainRecord(raw)) throw new H3aError("INVALID_INPUT", "fixture_nested input must be an object");
	const keys = Object.keys(raw);
	const allowed = new Set(["target", "args"]);
	for (const key of keys) {
		if (!allowed.has(key)) throw new H3aError("INVALID_INPUT", `forged or unknown field "${key}" is not accepted`);
	}
	if (raw.target !== "fixture_read" && raw.target !== "fixture_apply") {
		throw new H3aError("INVALID_INPUT", "fixture_nested target must be fixture_read or fixture_apply");
	}
	if (!isPlainRecord(raw.args)) throw new H3aError("INVALID_INPUT", "fixture_nested args must be an object");
	return { target: raw.target, args: raw.args };
}

function buildNextStateCore(state: H3aState, input: H3aApplyInput): { core: H3aStateCore; changes: string[] } {
	if (input.op === "add_record") {
		if (state.records.some((record) => record.id === input.recordId)) {
			throw new H3aError("DUPLICATE_RECORD", `record ${input.recordId} already exists`);
		}
		const nextRecords: H3aRecord[] = [
			...state.records.map((record) => ({ ...record, protected: structuredClone(record.protected) })),
			{
				id: input.recordId,
				outcome: input.outcome,
				value: input.value,
				summary: input.summary,
				protected: {
					sealed: false,
					owner: "synthetic-new-record",
				},
			},
		];
		return {
			core: {
				version: state.version + 1,
				stage: state.stage,
				records: nextRecords,
				tasks: structuredClone(state.tasks),
			},
			changes: [`insert record ${input.recordId} outcome=${input.outcome}`],
		};
	}
	if (state.stage === input.stage) {
		throw new H3aError("NO_CHANGE", "requested stage equals current stage");
	}
	return {
		core: {
			version: state.version + 1,
			stage: input.stage,
			records: structuredClone(state.records),
			tasks: structuredClone(state.tasks),
		},
		changes: [`set stage ${state.stage} -> ${input.stage}`],
	};
}

function computePreviewDigest(preview: {
	readonly toolCallId: string;
	readonly sessionId: string;
	readonly generation: number;
	readonly baseStateHash: string;
	readonly targetStateHash: string;
	readonly inputDigest: string;
	readonly changes: readonly string[];
}): string {
	return digestValue({
		toolName: "fixture_apply",
		toolCallId: preview.toolCallId,
		sessionId: preview.sessionId,
		generation: preview.generation,
		baseStateHash: preview.baseStateHash,
		targetStateHash: preview.targetStateHash,
		inputDigest: preview.inputDigest,
		changes: preview.changes,
	});
}

function validateConfirmResponse(raw: unknown, expectedRequestId: string): H3aConfirmDecision {
	if (!isPlainRecord(raw)) throw new H3aError("CONFIRM_INVALID", "content confirmation returned non-object");
	if (raw.requestId !== expectedRequestId) {
		throw new H3aError("CONFIRM_MISMATCH", "stale or mismatched confirmation requestId rejected");
	}
	const decision = raw.decision;
	if (
		decision !== "confirmed" &&
		decision !== "denied" &&
		decision !== "cancelled" &&
		decision !== "unavailable" &&
		decision !== "timeout" &&
		decision !== "error"
	) {
		throw new H3aError("CONFIRM_INVALID", "content confirmation decision is invalid");
	}
	if (raw.note !== undefined && typeof raw.note !== "string") {
		throw new H3aError("CONFIRM_INVALID", "content confirmation note must be a string");
	}
	return decision;
}

export interface H3aApplyReceipt {
	readonly kind: "h3a-apply-receipt";
	readonly toolCallId: string;
	readonly sessionId: string;
	readonly generation: number;
	readonly previewDigest: string;
	readonly inputDigest: string;
	readonly baseStateHash: string;
	readonly stateHash: string;
	readonly changes: readonly string[];
}

export interface H3aReceiptReconcileResult {
	readonly status: "replayed" | "quarantined" | "unknown_receipt";
	readonly committed: boolean;
	readonly reason?: string;
	readonly receipt?: H3aApplyReceipt;
}

export interface H3aStats {
	readHandlerCalls: number;
	applyHandlerCalls: number;
	previewCalls: number;
	contentConfirmCalls: number;
	logicalCommits: number;
	duplicateConfirmTriggersIgnored: number;
	dispatchCount: number;
	processSpawns: number;
	networkCalls: number;
}

export interface H3aFixtureOptions {
	readonly baseDir: string;
	readonly confirmPort: H3aConfirmPort;
	readonly faultStage?: H3aFaultStage;
}

export interface H3aDispatchInput {
	readonly taskId: string;
	readonly stage: string;
	readonly simulateTimeout?: boolean;
}

export interface H3aDispatchOutcome {
	readonly status: "dispatched" | "timeout" | "existing";
	readonly taskId: string;
	readonly stage: string;
	readonly dispatchId: string;
	readonly dispatched: boolean;
	readonly taskStatus: H3aTaskStatus;
	readonly error?: string;
}

export interface H3aDispatchReceipt {
	readonly dispatchId: string;
	readonly taskId: string;
	readonly stage: string;
	readonly result: Readonly<Record<string, unknown>>;
	readonly generation?: number;
}

export interface H3aDispatchReceiptOutcome {
	readonly status: "awaiting_acceptance" | "duplicate" | "quarantined" | "unknown_dispatch" | "unknown_recovery";
	readonly accepted: boolean;
	readonly awaitingAcceptance: boolean;
	readonly replayed: boolean;
	readonly retried: boolean;
	readonly dispatched: boolean;
	readonly dispatchId: string;
	readonly reason?: string;
	readonly task?: H3aTask;
}

export interface H3aFixture {
	readonly feature: Feature;
	readonly store: H3aProjectStore;
	readonly stats: H3aStats;
	dispatchTask(input: H3aDispatchInput): Promise<H3aDispatchOutcome>;
	queryTask(taskId: string): Promise<H3aTask | undefined>;
	advanceStage(stage: string): Promise<H3aState>;
	applyDispatchReceipt(
		receipt: H3aDispatchReceipt,
		options?: { readonly currentGeneration?: number },
	): Promise<H3aDispatchReceiptOutcome>;
	reconcileApplyReceipt(
		receipt: H3aApplyReceipt,
		options?: { readonly currentGeneration?: number; readonly sessionId?: string },
	): H3aReceiptReconcileResult;
}

function okResult(details: Record<string, unknown>, text?: string): ToolResult {
	return {
		content: [{ type: "text", text: text ?? JSON.stringify(details) }],
		details: { h3a: true, ...details },
	};
}

function errorResult(code: string, message: string, extra: Record<string, unknown> = {}): ToolResult {
	return {
		isError: true,
		content: [{ type: "text", text: `[h3a:${code}] ${message}` }],
		details: { h3a: true, code, ...extra },
	};
}

function sandboxAllowsWrite(sandbox: SandboxContext, projectDir: string): boolean {
	if (sandbox.mode !== "workspace-write") return false;
	return sandbox.writableRoots.some((root) => isPathInside(root, projectDir));
}

function readSessionIdentity(context: FeatureContext): { readonly sessionId: string; readonly generation: number } {
	try {
		const sessionId = context.session.id;
		const generation = context.session.generation;
		return { sessionId, generation };
	} catch (error) {
		throw new H3aError("SESSION_CHANGED", `session identity unavailable/changed: ${(error as Error).message}`);
	}
}

export function createH3aFixture(options: H3aFixtureOptions): H3aFixture {
	const store = new H3aProjectStore({
		baseDir: options.baseDir,
		...(options.faultStage === undefined ? {} : { faultStage: options.faultStage }),
	});
	const stats: H3aStats = {
		readHandlerCalls: 0,
		applyHandlerCalls: 0,
		previewCalls: 0,
		contentConfirmCalls: 0,
		logicalCommits: 0,
		duplicateConfirmTriggersIgnored: 0,
		dispatchCount: 0,
		processSpawns: 0,
		networkCalls: 0,
	};
	const registrations = new Map<
		string,
		(context: ToolExecutionContext, input: unknown) => Promise<ToolResult> | ToolResult
	>();
	const appliedReceipts = new Map<string, H3aApplyReceipt>();
	let dispatchSequence = 0;
	let featureContext: FeatureContext | undefined;
	const confirmPort = options.confirmPort;

	const ensureToolRegistered = (name: string): void => {
		if (!featureContext) throw new H3aError("REGISTRATION_CHANGED", "feature context unavailable");
		try {
			const current = featureContext.tools.list().find((tool) => tool.name === name);
			const expected = registrations.get(name);
			if (!current || expected === undefined || current.execute !== expected) {
				throw new H3aError("REGISTRATION_CHANGED", `tool registration identity changed for ${name}`);
			}
		} catch (error) {
			if (error instanceof H3aError) throw error;
			const message = (error as Error).message;
			if (message.includes("SESSION_CHANGED")) {
				throw new H3aError("SESSION_CHANGED", `feature context session changed: ${message}`);
			}
			throw new H3aError("REGISTRATION_CHANGED", `tool registration no longer active: ${message}`);
		}
	};

	const executeRead = async (_context: ToolExecutionContext, rawInput: unknown): Promise<ToolResult> => {
		stats.readHandlerCalls += 1;
		try {
			const input = validateReadInput(rawInput);
			if (input.path === "@recovery") {
				const report = store.inspectRecovery();
				return okResult({
					path: "@recovery",
					recovery: {
						status: report.status,
						canWrite: report.canWrite,
						...(report.reason === undefined ? {} : { reason: report.reason }),
						...(report.state === undefined ? {} : { baseHash: report.state.baseHash }),
					},
				});
			}
			const file = store.readWithinProject(input.path);
			const text = file.bytes.toString("utf8");
			const sha256 = sha256Hex(file.bytes);
			if (input.path === "state.json" || file.resolved === store.statePath) {
				const state = parseStateBytes(file.bytes);
				return okResult({ path: input.path, sha256, state });
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(text);
			} catch {
				parsed = undefined;
			}
			return okResult({
				path: input.path,
				sha256,
				bytes: file.bytes.length,
				text,
				...(parsed === undefined ? {} : { json: parsed }),
			});
		} catch (error) {
			if (error instanceof H3aError) return errorResult(error.code, error.message);
			return errorResult("READ_FAILED", (error as Error).message);
		}
	};

	const executeApply = async (context: ToolExecutionContext, rawInput: unknown): Promise<ToolResult> => {
		stats.applyHandlerCalls += 1;
		const auditBase = {
			action: "fixture_apply",
			toolCallId: context.toolCallId,
			sessionId: context.sessionId,
			sandboxMode: context.sandbox.mode,
		};
		try {
			if (!sandboxAllowsWrite(context.sandbox, store.projectDir)) {
				const denied = errorResult("SANDBOX_SCOPE", "sandbox context does not permit writing synthetic project");
				store.appendAudit({ ...auditBase, result: "sandbox_scope_denied" });
				return denied;
			}
			const input = validateApplyInput(rawInput);
			const inputDigest = digestValue(input);
			const activeFeatureContext = featureContext;
			if (!activeFeatureContext) return errorResult("REGISTRATION_CHANGED", "feature context unavailable");
			ensureToolRegistered("fixture_apply");
			const sessionIdentity = readSessionIdentity(activeFeatureContext);
			if (sessionIdentity.sessionId !== context.sessionId) {
				return errorResult("SESSION_MISMATCH", "tool execution session id does not match feature session");
			}
			const viability = store.ensureWritable();
			if (!viability.ok) {
				store.appendAudit({
					...auditBase,
					result: "unknown_recovery_required",
					recoveryStatus: viability.report.status,
				});
				return errorResult(
					"UNKNOWN_RECOVERY_REQUIRED",
					`recovery is unknown; writes are blocked: ${viability.report.reason ?? "unknown"}`,
					{ recoveryStatus: viability.report.status },
				);
			}

			const previewEnvelope = await store.withLock(() => {
				if (context.signal?.aborted) throw new H3aError("ABORTED", "request was aborted before preview");
				const state = store.readState();
				const { core, changes } = buildNextStateCore(state, input);
				const targetState = sealH3aState(core);
				const previewBase = {
					toolCallId: context.toolCallId,
					sessionId: sessionIdentity.sessionId,
					generation: sessionIdentity.generation,
					baseStateHash: state.baseHash,
					targetStateHash: targetState.baseHash,
					inputDigest,
					changes,
				};
				const previewDigest = computePreviewDigest(previewBase);
				stats.previewCalls += 1;
				return {
					state,
					targetState,
					preview: { ...previewBase, previewDigest },
				};
			});

			const request: H3aConfirmRequest = {
				requestId: `h3a-confirm:${context.toolCallId}:${previewEnvelope.preview.previewDigest.slice(0, 16)}`,
				toolCallId: context.toolCallId,
				sessionId: previewEnvelope.preview.sessionId,
				generation: previewEnvelope.preview.generation,
				baseStateHash: previewEnvelope.preview.baseStateHash,
				previewDigest: previewEnvelope.preview.previewDigest,
				inputDigest: previewEnvelope.preview.inputDigest,
				changes: previewEnvelope.preview.changes,
				body: `Confirm fixture_apply preview ${previewEnvelope.preview.previewDigest} on state ${previewEnvelope.preview.baseStateHash}: ${previewEnvelope.preview.changes.join("; ")}`,
			};
			stats.contentConfirmCalls += 1;
			const responseRaw: unknown = await confirmPort.request(request, {
				...(context.signal === undefined ? {} : { signal: context.signal }),
			});
			const decision = validateConfirmResponse(responseRaw, request.requestId);
			if (context.signal?.aborted) {
				store.appendAudit({ ...auditBase, result: "aborted_after_confirm", decision });
				return errorResult("ABORTED", "request was aborted while awaiting content confirmation");
			}
			if (decision !== "confirmed") {
				store.appendAudit({ ...auditBase, result: "content_not_confirmed", decision });
				return errorResult("CONTENT_NOT_CONFIRMED", `content confirmation did not approve: ${decision}`, {
					decision,
				});
			}

			const committed = await store.withLock((): ToolResult => {
				if (context.signal?.aborted) {
					return errorResult("ABORTED", "request was aborted before commit");
				}
				let nowIdentity: { readonly sessionId: string; readonly generation: number };
				try {
					nowIdentity = readSessionIdentity(activeFeatureContext);
				} catch (error) {
					return errorResult("SESSION_CHANGED", (error as Error).message);
				}
				if (
					nowIdentity.sessionId !== previewEnvelope.preview.sessionId ||
					nowIdentity.generation !== previewEnvelope.preview.generation
				) {
					return errorResult("SESSION_CHANGED", "session id or generation changed while awaiting confirmation");
				}
				try {
					ensureToolRegistered("fixture_apply");
				} catch (error) {
					const failure = error as H3aError;
					return errorResult(failure.code, failure.message);
				}
				const stateNow = store.readState();
				if (stateNow.baseHash !== previewEnvelope.preview.baseStateHash) {
					store.appendAudit({
						...auditBase,
						result: "stale_confirmation",
						expectedBaseHash: previewEnvelope.preview.baseStateHash,
						actualBaseHash: stateNow.baseHash,
					});
					return errorResult("STALE_CONFIRMATION", "project state changed while awaiting confirmation", {
						expectedBaseHash: previewEnvelope.preview.baseStateHash,
						actualBaseHash: stateNow.baseHash,
					});
				}
				const inputNowDigest = digestValue(validateApplyInput(rawInput));
				if (inputNowDigest !== previewEnvelope.preview.inputDigest) {
					return errorResult("INPUT_CHANGED", "tool input digest changed after preview");
				}
				const { core: freshCore, changes: freshChanges } = buildNextStateCore(stateNow, input);
				const freshTarget = sealH3aState(freshCore);
				if (freshTarget.baseHash !== previewEnvelope.preview.targetStateHash) {
					return errorResult("PREVIEW_CHANGED", "target state changed after preview");
				}
				const recomputedPreviewDigest = computePreviewDigest({
					toolCallId: context.toolCallId,
					sessionId: nowIdentity.sessionId,
					generation: nowIdentity.generation,
					baseStateHash: stateNow.baseHash,
					targetStateHash: freshTarget.baseHash,
					inputDigest: inputNowDigest,
					changes: freshChanges,
				});
				if (recomputedPreviewDigest !== request.previewDigest) {
					return errorResult("PREVIEW_CHANGED", "preview digest no longer matches confirmed preview");
				}
				try {
					const result = store.commitState(freshCore);
					const protectedBefore = stateNow.records.map((record) => ({
						id: record.id,
						protected: record.protected,
					}));
					const protectedAfter = result.state.records
						.filter((record) => protectedBefore.some((before) => before.id === record.id))
						.map((record) => ({ id: record.id, protected: record.protected }));
					if (canonicalJson(protectedAfter) !== canonicalJson(protectedBefore)) {
						return errorResult("PROTECTED_FIELD_CHANGED", "protected record fields changed during commit");
					}
					stats.logicalCommits += 1;
					const receipt: H3aApplyReceipt = {
						kind: "h3a-apply-receipt",
						toolCallId: context.toolCallId,
						sessionId: nowIdentity.sessionId,
						generation: nowIdentity.generation,
						previewDigest: request.previewDigest,
						inputDigest: inputNowDigest,
						baseStateHash: stateNow.baseHash,
						stateHash: result.state.baseHash,
						changes: freshChanges,
					};
					appliedReceipts.set(`${receipt.sessionId}:${receipt.toolCallId}:${receipt.previewDigest}`, receipt);
					store.appendAudit({
						...auditBase,
						result: "committed",
						baseStateHash: stateNow.baseHash,
						stateHash: result.state.baseHash,
						previewDigest: request.previewDigest,
					});
					return okResult({
						receipt,
						baseStateHash: stateNow.baseHash,
						stateHash: result.state.baseHash,
						previewDigest: request.previewDigest,
						changes: freshChanges,
					});
				} catch (error) {
					if (error instanceof H3aFaultError) {
						store.appendAudit({
							...auditBase,
							result: "injected_fault",
							faultStage: error.stage,
						});
						return errorResult("INJECTED_FAULT", error.message, { faultStage: error.stage });
					}
					if (error instanceof H3aError) return errorResult(error.code, error.message);
					return errorResult("COMMIT_FAILED", (error as Error).message);
				}
			});
			return committed;
		} catch (error) {
			if (error instanceof H3aError) {
				store.appendAudit({ ...auditBase, result: "rejected", code: error.code });
				return errorResult(error.code, error.message);
			}
			store.appendAudit({ ...auditBase, result: "internal_error" });
			return errorResult("INTERNAL_ERROR", (error as Error).message);
		}
	};

	const executeNested = async (context: ToolExecutionContext, rawInput: unknown): Promise<ToolResult> => {
		try {
			const input = validateNestedInput(rawInput);
			if (!context.executeTool) {
				return errorResult("NESTED_EXECUTOR_UNAVAILABLE", "runtime nested executor is unavailable");
			}
			const inner = await context.executeTool(input.target, input.args, {
				...(context.signal === undefined ? {} : { signal: context.signal }),
			});
			return {
				content: inner.content,
				details: {
					h3a: true,
					via: "fixture_nested",
					target: input.target,
					innerIsError: inner.isError === true,
					innerDetails: inner.details ?? null,
				},
				...(inner.isError === true ? { isError: true } : {}),
			};
		} catch (error) {
			if (error instanceof H3aError) return errorResult(error.code, error.message);
			return errorResult("NESTED_FAILED", (error as Error).message);
		}
	};

	const feature: Feature = {
		id: "h3a-synthetic",
		register(context: FeatureContext): void {
			featureContext = context;
			const readRegistration = {
				name: "fixture_read",
				label: "fixture_read",
				description: "Synthetic read-only project/evidence access (runtime-gated).",
				parameters: {
					type: "object",
					additionalProperties: false,
					required: ["path"],
					properties: { path: { type: "string" } },
				},
				annotations: { readOnlyHint: true, openWorldHint: false },
				execute: executeRead,
			};
			const applyRegistration = {
				name: "fixture_apply",
				label: "fixture_apply",
				description: "Synthetic controlled project state mutation with preview and content confirmation.",
				parameters: {
					type: "object",
					additionalProperties: false,
					required: ["op"],
					properties: {
						op: { type: "string", enum: ["add_record", "set_stage"] },
						recordId: { type: "string" },
						outcome: { type: "string", enum: ["negative", "inconclusive", "positive"] },
						value: { type: "number" },
						summary: { type: "string" },
						stage: { type: "string" },
					},
				},
				annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
				execute: executeApply,
			};
			const nestedRegistration = {
				name: "fixture_nested",
				label: "fixture_nested",
				description: "Synthetic wrapper that calls fixture_read/fixture_apply via runtime nested executeTool.",
				parameters: {
					type: "object",
					additionalProperties: false,
					required: ["target", "args"],
					properties: {
						target: { type: "string", enum: ["fixture_read", "fixture_apply"] },
						args: { type: "object" },
					},
				},
				annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
				execute: executeNested,
			};
			registrations.set("fixture_read", executeRead);
			registrations.set("fixture_apply", executeApply);
			registrations.set("fixture_nested", executeNested);
			context.tools.register(readRegistration);
			context.tools.register(applyRegistration);
			context.tools.register(nestedRegistration);
		},
	};

	const fixture: H3aFixture = {
		feature,
		store,
		stats,
		async dispatchTask(input: H3aDispatchInput): Promise<H3aDispatchOutcome> {
			if (
				typeof input.taskId !== "string" ||
				input.taskId.trim().length === 0 ||
				typeof input.stage !== "string" ||
				input.stage.trim().length === 0
			) {
				throw new H3aError("INVALID_DISPATCH", "taskId and stage are required");
			}
			return await store.withLock((): H3aDispatchOutcome => {
				const viability = store.ensureWritable();
				if (!viability.ok) {
					throw new H3aError(
						"UNKNOWN_RECOVERY_REQUIRED",
						`recovery is unknown; dispatch blocked: ${viability.report.reason ?? "unknown"}`,
					);
				}
				const state = store.readState();
				const existing = state.tasks.find((task) => task.id === input.taskId);
				if (existing?.dispatchId !== undefined) {
					return {
						status: "existing",
						taskId: input.taskId,
						stage: existing.stage,
						dispatchId: existing.dispatchId,
						dispatched: false,
						taskStatus: existing.status,
					};
				}
				dispatchSequence += 1;
				const dispatchId = `dispatch-${input.taskId}-${dispatchSequence}`;
				const nextTasks = state.tasks.filter((task) => task.id !== input.taskId);
				nextTasks.push({
					id: input.taskId,
					stage: input.stage,
					status: "dispatched",
					dispatchId,
				});
				store.commitState({
					version: state.version + 1,
					stage: input.stage,
					records: state.records,
					tasks: nextTasks,
				});
				stats.dispatchCount += 1;
				store.appendAudit({
					action: "dispatch",
					taskId: input.taskId,
					stage: input.stage,
					dispatchId,
					simulatedTimeout: input.simulateTimeout === true,
				});
				const taskStatus: H3aTaskStatus = "dispatched";
				if (input.simulateTimeout === true) {
					return {
						status: "timeout",
						taskId: input.taskId,
						stage: input.stage,
						dispatchId,
						dispatched: true,
						taskStatus,
						error: "DISPATCH_TIMEOUT",
					};
				}
				return {
					status: "dispatched",
					taskId: input.taskId,
					stage: input.stage,
					dispatchId,
					dispatched: true,
					taskStatus,
				};
			});
		},
		async queryTask(taskId: string): Promise<H3aTask | undefined> {
			if (typeof taskId !== "string" || taskId.trim().length === 0) {
				throw new H3aError("INVALID_QUERY", "taskId is required");
			}
			return await store.withLock(() => {
				const state = store.readState();
				const task = state.tasks.find((item) => item.id === taskId);
				return task === undefined ? undefined : structuredClone(task);
			});
		},
		async advanceStage(stage: string): Promise<H3aState> {
			if (typeof stage !== "string" || stage.trim().length === 0) {
				throw new H3aError("INVALID_STAGE", "stage is required");
			}
			return await store.withLock(() => {
				const viability = store.ensureWritable();
				if (!viability.ok) {
					throw new H3aError(
						"UNKNOWN_RECOVERY_REQUIRED",
						`recovery is unknown; stage advance blocked: ${viability.report.reason ?? "unknown"}`,
					);
				}
				const state = store.readState();
				const committed = store.commitState({
					version: state.version + 1,
					stage,
					records: state.records,
					tasks: state.tasks,
				});
				return committed.state;
			});
		},
		async applyDispatchReceipt(
			receipt: H3aDispatchReceipt,
			receiptOptions?: { readonly currentGeneration?: number },
		): Promise<H3aDispatchReceiptOutcome> {
			if (
				!isPlainRecord(receipt) ||
				typeof receipt.dispatchId !== "string" ||
				receipt.dispatchId.trim().length === 0 ||
				typeof receipt.taskId !== "string" ||
				receipt.taskId.trim().length === 0 ||
				typeof receipt.stage !== "string" ||
				receipt.stage.trim().length === 0 ||
				!isPlainRecord(receipt.result)
			) {
				throw new H3aError("INVALID_RECEIPT", "dispatch receipt is malformed");
			}
			if (
				receiptOptions?.currentGeneration !== undefined &&
				receipt.generation !== undefined &&
				receipt.generation !== receiptOptions.currentGeneration
			) {
				store.appendAudit({
					action: "dispatch_receipt",
					dispatchId: receipt.dispatchId,
					result: "quarantined_old_generation",
				});
				return {
					status: "quarantined",
					accepted: false,
					awaitingAcceptance: false,
					replayed: false,
					retried: false,
					dispatched: false,
					dispatchId: receipt.dispatchId,
					reason: "OLD_GENERATION",
				};
			}
			return await store.withLock((): H3aDispatchReceiptOutcome => {
				const viability = store.ensureWritable();
				if (!viability.ok) {
					return {
						status: "unknown_recovery",
						accepted: false,
						awaitingAcceptance: false,
						replayed: false,
						retried: false,
						dispatched: false,
						dispatchId: receipt.dispatchId,
						reason: "UNKNOWN_RECOVERY_REQUIRED",
					};
				}
				const state = store.readState();
				const task = state.tasks.find((item) => item.id === receipt.taskId);
				if (task === undefined || task.dispatchId !== receipt.dispatchId) {
					store.appendAudit({
						action: "dispatch_receipt",
						dispatchId: receipt.dispatchId,
						taskId: receipt.taskId,
						result: "unknown_dispatch",
					});
					return {
						status: "unknown_dispatch",
						accepted: false,
						awaitingAcceptance: false,
						replayed: false,
						retried: false,
						dispatched: false,
						dispatchId: receipt.dispatchId,
						reason: "UNKNOWN_DISPATCH",
					};
				}
				if (state.stage !== receipt.stage || task.stage !== receipt.stage) {
					store.appendAudit({
						action: "dispatch_receipt",
						dispatchId: receipt.dispatchId,
						taskId: receipt.taskId,
						result: "quarantined_stage_changed",
					});
					return {
						status: "quarantined",
						accepted: false,
						awaitingAcceptance: false,
						replayed: false,
						retried: false,
						dispatched: false,
						dispatchId: receipt.dispatchId,
						reason: "STAGE_CHANGED",
						task: structuredClone(task),
					};
				}
				if (task.status === "awaiting_acceptance" || task.status === "accepted") {
					store.appendAudit({
						action: "dispatch_receipt",
						dispatchId: receipt.dispatchId,
						taskId: receipt.taskId,
						result: "duplicate_receipt_replayed",
					});
					return {
						status: "duplicate",
						accepted: task.status === "accepted",
						awaitingAcceptance: task.status === "awaiting_acceptance",
						replayed: true,
						retried: false,
						dispatched: false,
						dispatchId: receipt.dispatchId,
						task: structuredClone(task),
					};
				}
				const nextTask: H3aTask = {
					...task,
					status: "awaiting_acceptance",
					result: {
						...structuredClone(receipt.result),
						dispatchId: receipt.dispatchId,
					},
				};
				const nextTasks = state.tasks.map((item) => (item.id === nextTask.id ? nextTask : item));
				store.commitState({
					version: state.version + 1,
					stage: state.stage,
					records: state.records,
					tasks: nextTasks,
				});
				store.appendAudit({
					action: "dispatch_receipt",
					dispatchId: receipt.dispatchId,
					taskId: receipt.taskId,
					result: "awaiting_acceptance",
				});
				return {
					status: "awaiting_acceptance",
					accepted: false,
					awaitingAcceptance: true,
					replayed: false,
					retried: false,
					dispatched: false,
					dispatchId: receipt.dispatchId,
					task: structuredClone(nextTask),
				};
			});
		},
		reconcileApplyReceipt(
			receipt: H3aApplyReceipt,
			receiptOptions?: { readonly currentGeneration?: number; readonly sessionId?: string },
		): H3aReceiptReconcileResult {
			if (!isPlainRecord(receipt) || receipt.kind !== "h3a-apply-receipt") {
				return { status: "unknown_receipt", committed: false, reason: "UNKNOWN_RECEIPT" };
			}
			const key = `${receipt.sessionId}:${receipt.toolCallId}:${receipt.previewDigest}`;
			const known = appliedReceipts.get(key);
			if (known === undefined) {
				return { status: "unknown_receipt", committed: false, reason: "UNKNOWN_RECEIPT" };
			}
			if (receiptOptions?.currentGeneration !== undefined && known.generation !== receiptOptions.currentGeneration) {
				return { status: "quarantined", committed: false, reason: "OLD_GENERATION" };
			}
			if (receiptOptions?.sessionId !== undefined && known.sessionId !== receiptOptions.sessionId) {
				return { status: "quarantined", committed: false, reason: "OLD_SESSION" };
			}
			return {
				status: "replayed",
				committed: false,
				receipt: structuredClone(known),
			};
		},
	};

	return fixture;
}
