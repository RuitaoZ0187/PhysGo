import { materialRoot, type TaskRef } from "./task.ts";
// CODE-LOG JSONL execution log (pg-code-log-1).
//
// Each append requires an approved CODE-PLAN binding (planId/planPath/planHash)
// and records nodeId, outcome (provisional|inconclusive|fail), summary, refs,
// baseStateHash and a per-entry hash. The latest entry's baseStateHash must
// match the current state hash before appending (stale logs fail closed) and
// any tampered line fails validation. Actual commands run only through the
// host-injected HostProcessPort (default disabled, fixed argv, no shell); an
// externally observed result can be recorded without fabricating success.

import { createHash } from "node:crypto";
import type { HostProcessPort, ProcessRunResult, ValidatedProcessInvocation } from "../contracts/connectors.ts";

import type { ClockPort, ConfirmBinding, WorkflowActor, WorkflowResult } from "../contracts/ports.ts";

import { WorkflowOperationError } from "../contracts/ports.ts";

import { ISO_DATE_TIME_PATTERN, PLAN_ID_PATTERN } from "../contracts/state.ts";

import { applyArtifactWrites, hashText, inspectArtifact, resolveNoSymlinkProjectPath } from "../derivation/fs-tx.ts";

import { lstatSync, readFileSync } from "../files.ts";

import { findNode, findPhaseDirectory } from "../phase/index.ts";

import { failFromError, okRead } from "../result.ts";

import { computeDigest, createDefaultClock, loadStateOrThrow } from "../state/owner.ts";

import { resolveStoragePaths, type StoragePaths, sanitizeRelativePath } from "../storage/index.ts";

import { resolveApprovedCodePlanForExecution } from "./plan.ts";

export const CODE_LOG_SCHEMA_VERSION = "pg-code-log-1" as const;

export const CODE_LOG_FILENAME = "CODE-LOG.jsonl" as const;

export const CODE_LOG_OUTCOMES = ["provisional", "inconclusive", "fail"] as const;

export type CodeLogOutcome = (typeof CODE_LOG_OUTCOMES)[number];

export const CODE_LOG_LIMITS = {
	maxBytes: 512 * 1024,
	maxEntries: 500,
	maxSummaryChars: 2000,
	maxRefs: 32,
	maxRefChars: 500,
	maxCommandCount: 32,
	maxArgCount: 64,
	maxArgChars: 2000,
	maxOutputChars: 4000,
	maxTimeoutMs: 120_000,
	maxOutputBytes: 1024 * 1024,
	maxArtifacts: 64,
	maxArtifactPathChars: 240,
	maxArtifactBytes: 16 * 1024 * 1024,
	maxSamples: 128,
	maxMetaValueChars: 128,
	maxJobIdChars: 128,
} as const;

const DEFAULT_PROCESS_TIMEOUT_MS = 30_000;

const DEFAULT_PROCESS_OUTPUT_CAP = 256 * 1024;

export interface CodeLogEntry {
	readonly schemaVersion: typeof CODE_LOG_SCHEMA_VERSION;
	readonly kind: "code-execute";
	readonly recordedAt: string;
	readonly nodeId: string;
	readonly phaseId: string;
	readonly planId: string;
	readonly planPath: string;
	readonly planHash: string;
	readonly outcome: CodeLogOutcome;
	readonly summary: string;
	readonly refs: readonly string[];
	readonly evidenceRefs: readonly string[];
	readonly source: string;
	readonly exitCode?: number | null;
	readonly stdout?: string;
	readonly stderr?: string;
	readonly commands?: readonly string[];
	readonly computeDir?: string;
	readonly cwd?: string;
	readonly artifacts?: readonly CodeLogArtifact[];
	readonly samples?: readonly CodeLogSample[];
	readonly jobId?: string;
	readonly baseStateHash: string;
	readonly entryHash: string;
	readonly digest: string;
}

export interface CodeLogArtifact {
	readonly path: string;
	readonly sha256: string;
	readonly bytes: number;
	readonly slot?: string;
	readonly verified?: boolean;
}

export interface CodeLogSample {
	readonly sampleId: string;
	readonly seed?: string | number;
	readonly repeat?: number;
	readonly relation?: string;
}

export interface CodeLogMetadata {
	readonly computeDir?: string;
	readonly cwd?: string;
	readonly artifacts?: readonly CodeLogArtifact[];
	readonly samples?: readonly CodeLogSample[];
	readonly jobId?: string;
}

export interface CodeLogPreview {
	readonly previewDigest: string;
	readonly baseStateHash: string;
	readonly phaseId: string;
	readonly nodeId: string;
	readonly mode: "external" | "process";
	readonly targetPath: string;
	readonly mirrorPath: string;
	readonly planId: string;
	readonly planPath: string;
	readonly planHash: string;
	readonly plannedOutcome?: CodeLogOutcome;
	readonly summary: string;
	readonly refs: readonly string[];
	readonly plannedCommands: readonly string[];
	readonly existingEntryCount: number;
	readonly exists: boolean;
	readonly changed: true;
	readonly changeSummary: string;
	readonly warnings: readonly string[];
	readonly entry?: CodeLogEntry;
	readonly plannedInvocations?: readonly ParsedCommand[];
	readonly existingContent?: string;
	readonly computeDir?: string;
	readonly cwd?: string;
	readonly artifacts?: readonly CodeLogArtifact[];
	readonly samples?: readonly CodeLogSample[];
	readonly jobId?: string;
}

export interface CodeLogReadResult {
	readonly exists: boolean;
	readonly targetPath: string;
	readonly mirrorPath: string;
	readonly phaseId: string;
	readonly nodeId: string;
	readonly entries: readonly CodeLogEntry[];
	readonly lastEntry: CodeLogEntry | null;
	readonly entryCount: number;
	readonly entryHash: string | null;
	readonly logHash: string | null;
	readonly currentStateHash: string;
	readonly stale: boolean;
	readonly warnings: readonly string[];
}

type PlainRecord = Record<string, unknown>;

const STATE_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

const PLACEHOLDER_PATTERN = /^(?:todo|tbd|fixme|placeholder|lorem ipsum|待补|待定|占位|未填写|\.{3,}|…+)$/i;

const FORBIDDEN_OUTCOMES = new Set([
	"accepted",
	"acceptance",
	"accept",
	"approved",
	"approve",
	"approval",
	"supported",
	"pass",
	"passed",
	"success",
	"succeeded",
	"positive",
	"done",
	"complete",
	"completed",
	"final",
	"ok",
]);

const ENTRY_KEYS = new Set([
	"schemaVersion",
	"kind",
	"recordedAt",
	"nodeId",
	"phaseId",
	"planId",
	"planPath",
	"planHash",
	"outcome",
	"summary",
	"refs",
	"evidenceRefs",
	"source",
	"exitCode",
	"stdout",
	"stderr",
	"commands",
	"computeDir",
	"cwd",
	"artifacts",
	"samples",
	"jobId",
	"baseStateHash",
	"entryHash",
	"digest",
]);

const CODE_LOG_SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const CODE_LOG_SLOT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

const DENIED_PROCESS_BINARIES = new Set([
	"ssh",
	"scp",
	"sftp",
	"rsync",
	"nc",
	"netcat",
	"ncat",
	"telnet",
	"ftp",
	"curl",
	"wget",
	"socat",
	"sshpass",
	"ssh-keyscan",
	"ssh-copy-id",
	"ssh-agent",
	"ssh-add",
	"ssh-keygen",
]);

function isPlainRecord(value: unknown): value is PlainRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasDefined(record: PlainRecord, key: string): boolean {
	return Object.hasOwn(record, key) && record[key] !== undefined;
}

function isPlaceholderText(value: string): boolean {
	const cleaned = value
		.trim()
		.replace(/^(?:[-*+]|\d+[.)])\s+/, "")
		.toLowerCase()
		.replace(/[。.!！?？:：]+$/g, "")
		.trim();
	return cleaned.length === 0 || PLACEHOLDER_PATTERN.test(cleaned);
}

function parseOutcome(raw: unknown): CodeLogOutcome {
	if (typeof raw !== "string" || raw.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "CODE-LOG outcome is required");
	}
	const normalized = raw.trim().toLowerCase();
	if (normalized.includes("accept") || normalized.includes("验收")) {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			"CODE-LOG cannot declare acceptance; only provisional, inconclusive, or fail",
			{ reason: "acceptance_forbidden", outcome: raw },
		);
	}
	if (FORBIDDEN_OUTCOMES.has(normalized)) {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			`CODE-LOG outcome ${raw} is forbidden (never fabricate success/pass); use provisional|inconclusive|fail`,
			{ reason: "success_forbidden", outcome: raw },
		);
	}
	if (!(CODE_LOG_OUTCOMES as readonly string[]).includes(normalized)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`unsupported CODE-LOG outcome: ${raw}; expected ${CODE_LOG_OUTCOMES.join("|")}`,
		);
	}
	return normalized as CodeLogOutcome;
}

function parseSummary(raw: unknown): string {
	if (typeof raw !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", "CODE-LOG summary must be a string");
	}
	if (raw.includes("\u0000")) {
		throw new WorkflowOperationError("INVALID_INPUT", "CODE-LOG summary must not contain NUL");
	}
	const summary = raw.trim();
	if (summary.length === 0 || isPlaceholderText(summary)) {
		throw new WorkflowOperationError("INVALID_INPUT", "CODE-LOG summary must be non-empty and non-placeholder");
	}
	if (summary.length > CODE_LOG_LIMITS.maxSummaryChars) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`CODE-LOG summary exceeds ${CODE_LOG_LIMITS.maxSummaryChars} chars`,
		);
	}
	return summary;
}

function parseRefs(raw: unknown): string[] {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw)) throw new WorkflowOperationError("INVALID_INPUT", "CODE-LOG refs must be an array");
	if (raw.length > CODE_LOG_LIMITS.maxRefs) {
		throw new WorkflowOperationError("INVALID_INPUT", `CODE-LOG refs exceeds ${CODE_LOG_LIMITS.maxRefs} entries`);
	}
	const out: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string") {
			throw new WorkflowOperationError("INVALID_INPUT", "CODE-LOG refs entries must be strings");
		}
		const ref = item.trim();
		if (ref.length === 0 || ref.length > CODE_LOG_LIMITS.maxRefChars || /[\u0000-\u001f\u007f]/.test(ref)) {
			throw new WorkflowOperationError("INVALID_INPUT", "CODE-LOG refs contains an invalid entry");
		}
		if (!/^https?:\/\//i.test(ref) && !/^(?:0[0-9]|[1-9][0-9])(?:\.[1-9][0-9]*)?:R[1-9][0-9]*$/.test(ref)) {
			try {
				sanitizeRelativePath(ref);
			} catch {
				throw new WorkflowOperationError(
					"PATH_DENIED",
					`CODE-LOG ref must be a safe relative path, result ref, or URL: ${ref}`,
				);
			}
		}
		out.push(ref);
	}
	return out;
}

function normalizeTextOutput(raw: unknown, label: string): string | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "string") throw new WorkflowOperationError("INVALID_INPUT", `CODE-LOG ${label} must be a string`);
	if (raw.includes("\u0000"))
		throw new WorkflowOperationError("INVALID_INPUT", `CODE-LOG ${label} must not contain NUL`);
	return raw.length > CODE_LOG_LIMITS.maxOutputChars ? raw.slice(0, CODE_LOG_LIMITS.maxOutputChars) : raw;
}

function normalizeCommandsMeta(raw: unknown): string[] | undefined {
	if (raw === undefined) return undefined;
	const items: unknown[] = Array.isArray(raw) ? raw : [raw];
	const out: string[] = [];
	for (const item of items) {
		if (typeof item === "string") {
			const text = item.trim();
			if (text.length > 0 && !/[\u0000-\u001f\u007f]/.test(text)) out.push(text.slice(0, 500));
		} else if (isPlainRecord(item)) {
			const binary = item.binary ?? item.bin ?? item.executable ?? item.program;
			if (typeof binary === "string") {
				const args = item.args ?? item.arguments;
				const argList = Array.isArray(args) ? args.filter((arg): arg is string => typeof arg === "string") : [];
				out.push([binary, ...argList].join(" ").slice(0, 500));
			}
		}
	}
	return out.length > 0 ? out.slice(0, CODE_LOG_LIMITS.maxCommandCount) : undefined;
}

function normalizeMetadataRelativePath(raw: unknown, label: string): string {
	if (typeof raw !== "string" || raw.length === 0 || raw.length > CODE_LOG_LIMITS.maxArtifactPathChars) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a bounded relative path`);
	}
	if (raw.includes("\u0000") || /[\u0000-\u001f\u007f]/.test(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must not contain NUL or control characters`);
	}
	if (/\$|`|[;|&<>]/.test(raw)) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must not contain shell metacharacters`);
	}
	try {
		return sanitizeRelativePath(raw);
	} catch {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must be a safe relative path`);
	}
}

function normalizeArtifactSha(raw: unknown, label: string): string {
	if (typeof raw !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a sha256 string`);
	}
	const value = raw.trim();
	if (/^[0-9a-f]{64}$/.test(value)) return `sha256:${value}`;
	if (!/^sha256:[0-9a-f]{64}$/.test(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be sha256:<64 lowercase hex>`);
	}
	return value;
}

function parseArtifactsField(raw: unknown, label: string): CodeLogArtifact[] | undefined {
	if (raw === undefined) return undefined;
	if (!Array.isArray(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be an array`);
	}
	if (raw.length > CODE_LOG_LIMITS.maxArtifacts) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} exceeds ${CODE_LOG_LIMITS.maxArtifacts} entries`);
	}
	const out: CodeLogArtifact[] = [];
	for (let index = 0; index < raw.length; index += 1) {
		const item = raw[index];
		if (!isPlainRecord(item)) {
			throw new WorkflowOperationError("INVALID_INPUT", `${label}[${index}] must be an object`);
		}
		for (const key of Object.keys(item)) {
			const lower = key.toLowerCase();
			if (lower.includes("accept")) {
				throw new WorkflowOperationError(
					"SCHEMA_INVALID",
					`${label}[${index}] must not declare acceptance (${key})`,
				);
			}
			if (!["path", "sha256", "bytes", "slot", "verified"].includes(key)) {
				throw new WorkflowOperationError("INVALID_INPUT", `${label}[${index}] has unsupported field: ${key}`);
			}
		}
		const path = normalizeMetadataRelativePath(item.path, `${label}[${index}].path`);
		const sha256 = normalizeArtifactSha(item.sha256, `${label}[${index}].sha256`);
		if (
			typeof item.bytes !== "number" ||
			!Number.isInteger(item.bytes) ||
			item.bytes < 0 ||
			item.bytes > Number.MAX_SAFE_INTEGER
		) {
			throw new WorkflowOperationError("INVALID_INPUT", `${label}[${index}].bytes must be a non-negative integer`);
		}
		let slot: string | undefined;
		if (item.slot !== undefined) {
			if (typeof item.slot !== "string" || !CODE_LOG_SLOT_PATTERN.test(item.slot)) {
				throw new WorkflowOperationError("INVALID_INPUT", `${label}[${index}].slot is invalid`);
			}
			slot = item.slot;
		}
		if (item.verified !== undefined && typeof item.verified !== "boolean") {
			throw new WorkflowOperationError("INVALID_INPUT", `${label}[${index}].verified must be a boolean`);
		}
		out.push({
			path,
			sha256,
			bytes: item.bytes,
			...(slot !== undefined ? { slot } : {}),
			...(item.verified !== undefined ? { verified: item.verified } : {}),
		});
	}
	return out;
}

function parseSamplesField(raw: unknown, label: string): CodeLogSample[] | undefined {
	if (raw === undefined) return undefined;
	if (!Array.isArray(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be an array`);
	}
	if (raw.length > CODE_LOG_LIMITS.maxSamples) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} exceeds ${CODE_LOG_LIMITS.maxSamples} entries`);
	}
	const out: CodeLogSample[] = [];
	for (let index = 0; index < raw.length; index += 1) {
		const item = raw[index];
		if (!isPlainRecord(item)) {
			throw new WorkflowOperationError("INVALID_INPUT", `${label}[${index}] must be an object`);
		}
		for (const key of Object.keys(item)) {
			const lower = key.toLowerCase();
			if (lower.includes("accept")) {
				throw new WorkflowOperationError(
					"SCHEMA_INVALID",
					`${label}[${index}] must not declare acceptance (${key})`,
				);
			}
			if (!["sampleId", "seed", "repeat", "relation"].includes(key)) {
				throw new WorkflowOperationError("INVALID_INPUT", `${label}[${index}] has unsupported field: ${key}`);
			}
		}
		if (
			typeof item.sampleId !== "string" ||
			item.sampleId.trim().length === 0 ||
			item.sampleId.length > CODE_LOG_LIMITS.maxMetaValueChars ||
			item.sampleId.includes("\u0000") ||
			/[\u0000-\u001f\u007f]/.test(item.sampleId)
		) {
			throw new WorkflowOperationError("INVALID_INPUT", `${label}[${index}].sampleId is invalid`);
		}
		let seed: string | number | undefined;
		if (item.seed !== undefined) {
			if (typeof item.seed === "number") {
				if (!Number.isFinite(item.seed)) {
					throw new WorkflowOperationError("INVALID_INPUT", `${label}[${index}].seed is invalid`);
				}
				seed = item.seed;
			} else if (
				typeof item.seed === "string" &&
				item.seed.length > 0 &&
				item.seed.length <= CODE_LOG_LIMITS.maxMetaValueChars &&
				!item.seed.includes("\u0000") &&
				!/[\u0000-\u001f\u007f]/.test(item.seed)
			) {
				seed = item.seed;
			} else {
				throw new WorkflowOperationError("INVALID_INPUT", `${label}[${index}].seed is invalid`);
			}
		}
		let repeat: number | undefined;
		if (item.repeat !== undefined) {
			if (
				typeof item.repeat !== "number" ||
				!Number.isInteger(item.repeat) ||
				item.repeat < 0 ||
				item.repeat > 1_000_000
			) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					`${label}[${index}].repeat must be a non-negative integer`,
				);
			}
			repeat = item.repeat;
		}
		let relation: string | undefined;
		if (item.relation !== undefined) {
			if (
				typeof item.relation !== "string" ||
				item.relation.trim().length === 0 ||
				item.relation.length > 64 ||
				/[\u0000-\u001f\u007f]/.test(item.relation)
			) {
				throw new WorkflowOperationError("INVALID_INPUT", `${label}[${index}].relation is invalid`);
			}
			relation = item.relation.trim();
		}
		out.push({
			sampleId: item.sampleId.trim(),
			...(seed !== undefined ? { seed } : {}),
			...(repeat !== undefined ? { repeat } : {}),
			...(relation !== undefined ? { relation } : {}),
		});
	}
	return out;
}

function normalizeJobId(raw: unknown, label: string): string {
	if (typeof raw !== "string" || raw.length > CODE_LOG_LIMITS.maxJobIdChars || !CODE_LOG_SAFE_ID_PATTERN.test(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a safe id without control characters`);
	}
	return raw;
}

function buildMetadataFrom(primary: PlainRecord, fallback: PlainRecord | undefined): CodeLogMetadata {
	const pick = (key: string): unknown =>
		primary[key] !== undefined ? primary[key] : fallback !== undefined ? fallback[key] : undefined;
	const computeDirRaw = pick("computeDir");
	const cwdRaw = pick("cwd");
	const artifactsRaw = pick("artifacts");
	const samplesRaw = pick("samples");
	const jobIdRaw = pick("jobId");
	const metadata: {
		computeDir?: string;
		cwd?: string;
		artifacts?: CodeLogArtifact[];
		samples?: CodeLogSample[];
		jobId?: string;
	} = {};
	if (computeDirRaw !== undefined) {
		metadata.computeDir = normalizeMetadataRelativePath(computeDirRaw, "CODE-LOG computeDir");
	}
	if (cwdRaw !== undefined) {
		metadata.cwd = normalizeMetadataRelativePath(cwdRaw, "CODE-LOG cwd");
	}
	const artifacts = parseArtifactsField(artifactsRaw, "CODE-LOG artifacts");
	if (artifacts !== undefined) metadata.artifacts = artifacts;
	const samples = parseSamplesField(samplesRaw, "CODE-LOG samples");
	if (samples !== undefined) metadata.samples = samples;
	if (jobIdRaw !== undefined) metadata.jobId = normalizeJobId(jobIdRaw, "CODE-LOG jobId");
	return metadata;
}

function hashBoundedProjectFiles(paths: StoragePaths, raw: unknown, label: string, slot: string): CodeLogArtifact[] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be an array of relative paths`);
	}
	if (raw.length > CODE_LOG_LIMITS.maxArtifacts) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} exceeds ${CODE_LOG_LIMITS.maxArtifacts} entries`);
	}
	const out: CodeLogArtifact[] = [];
	for (let index = 0; index < raw.length; index += 1) {
		const item = raw[index];
		if (typeof item !== "string" || item.trim().length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", `${label}[${index}] must be a non-empty relative path`);
		}
		const relative = normalizeMetadataRelativePath(item.trim(), `${label}[${index}]`);
		let resolved: ReturnType<typeof resolveNoSymlinkProjectPath>;
		try {
			resolved = resolveNoSymlinkProjectPath(paths, relative, false);
		} catch (error) {
			if (error instanceof WorkflowOperationError) throw error;
			throw new WorkflowOperationError(
				"IO_FAILED",
				`${label}[${index}] could not be resolved: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (!resolved.exists) {
			throw new WorkflowOperationError("NOT_FOUND", `${label}[${index}] does not exist: ${relative}`);
		}
		const stats = lstatSync(resolved.absolutePath);
		if (stats.isSymbolicLink()) {
			throw new WorkflowOperationError("PATH_DENIED", `${label}[${index}] must not be a symlink`);
		}
		if (!stats.isFile()) {
			throw new WorkflowOperationError("PATH_DENIED", `${label}[${index}] must be a regular file`);
		}
		if (stats.size > CODE_LOG_LIMITS.maxArtifactBytes) {
			throw new WorkflowOperationError(
				"SCHEMA_INVALID",
				`${label}[${index}] exceeds ${CODE_LOG_LIMITS.maxArtifactBytes} bytes`,
			);
		}
		let buffer: Buffer;
		try {
			buffer = readFileSync(resolved.absolutePath) as Buffer;
		} catch (error) {
			throw new WorkflowOperationError(
				"IO_FAILED",
				`${label}[${index}] could not be read: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (!Buffer.isBuffer(buffer)) {
			throw new WorkflowOperationError("IO_FAILED", `${label}[${index}] could not be read as bytes`);
		}
		out.push({
			path: relative,
			sha256: `sha256:${createHash("sha256").update(buffer).digest("hex")}`,
			bytes: buffer.length,
			slot,
			verified: true,
		});
	}
	return out;
}

function computeEntryHash(unsigned: Record<string, unknown>): string {
	return computeDigest(unsigned);
}

function validateStoredEntry(raw: unknown, lineLabel: string, expectedPhaseId?: string): CodeLogEntry {
	if (!isPlainRecord(raw)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `CODE-LOG ${lineLabel} is not a JSON object`);
	}
	for (const key of Object.keys(raw)) {
		if (!ENTRY_KEYS.has(key)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `CODE-LOG ${lineLabel} contains unsupported field: ${key}`);
		}
	}
	const failEntry = (message: string): never => {
		throw new WorkflowOperationError("STATE_CORRUPT", `CODE-LOG ${lineLabel} failed validation: ${message}`);
	};
	if (raw.schemaVersion !== CODE_LOG_SCHEMA_VERSION) failEntry("schemaVersion is invalid");
	if (raw.kind !== "code-execute") failEntry("kind is invalid");
	if (typeof raw.recordedAt !== "string" || !ISO_DATE_TIME_PATTERN.test(raw.recordedAt)) {
		failEntry("recordedAt is not an ISO date-time");
	}
	if (typeof raw.nodeId !== "string" || !PLAN_ID_PATTERN.test(`${raw.nodeId}-01`)) failEntry("nodeId is invalid");
	if (expectedPhaseId !== undefined && raw.nodeId !== expectedPhaseId) failEntry("nodeId does not match log path");
	if (raw.phaseId !== undefined && raw.phaseId !== raw.nodeId) failEntry("phaseId does not match nodeId");
	if (typeof raw.planId !== "string" || !PLAN_ID_PATTERN.test(raw.planId)) failEntry("planId is invalid");
	if (typeof raw.planPath !== "string" || raw.planPath.length === 0 || raw.planPath.includes("\u0000")) {
		failEntry("planPath is invalid");
	}
	try {
		sanitizeRelativePath(raw.planPath as string);
	} catch {
		failEntry("planPath is not a safe relative path");
	}
	if (typeof raw.planHash !== "string" || !STATE_HASH_PATTERN.test(raw.planHash)) failEntry("planHash is invalid");
	const outcomeRaw = typeof raw.outcome === "string" ? raw.outcome.trim().toLowerCase() : "";
	if (!(CODE_LOG_OUTCOMES as readonly string[]).includes(outcomeRaw)) failEntry("outcome is invalid");
	const outcome = outcomeRaw as CodeLogOutcome;
	if (
		typeof raw.summary !== "string" ||
		raw.summary.length === 0 ||
		raw.summary.length > CODE_LOG_LIMITS.maxSummaryChars
	) {
		failEntry("summary is invalid");
	}
	if (typeof raw.summary === "string" && (raw.summary.includes("\u0000") || isPlaceholderText(raw.summary))) {
		failEntry("summary is invalid");
	}
	for (const key of ["refs", "evidenceRefs"] as const) {
		const value = raw[key];
		if (value === undefined && key === "evidenceRefs") continue;
		if (!Array.isArray(value)) failEntry(`${key} are invalid`);
		const list = value as unknown[];
		if (list.length > CODE_LOG_LIMITS.maxRefs) failEntry(`${key} are invalid`);
		for (const item of list) {
			if (
				typeof item !== "string" ||
				item.length === 0 ||
				item.length > CODE_LOG_LIMITS.maxRefChars ||
				/[\u0000-\u001f\u007f]/.test(item)
			) {
				failEntry(`${key} contain invalid entries`);
			}
		}
	}
	if (typeof raw.baseStateHash !== "string" || !STATE_HASH_PATTERN.test(raw.baseStateHash)) {
		failEntry("baseStateHash is invalid");
	}
	if (typeof raw.source !== "string" || raw.source.length === 0 || raw.source.length > 40)
		failEntry("source is invalid");
	if (
		raw.exitCode !== undefined &&
		raw.exitCode !== null &&
		(typeof raw.exitCode !== "number" || !Number.isInteger(raw.exitCode))
	) {
		failEntry("exitCode is invalid");
	}
	for (const key of ["stdout", "stderr"] as const) {
		const value = raw[key];
		if (value !== undefined && (typeof value !== "string" || value.length > CODE_LOG_LIMITS.maxOutputChars)) {
			failEntry(`${key} is invalid`);
		}
	}
	if (raw.commands !== undefined) {
		if (!Array.isArray(raw.commands)) failEntry("commands is invalid");
		const commandsList = raw.commands as unknown[];
		if (commandsList.length > CODE_LOG_LIMITS.maxCommandCount) failEntry("commands is invalid");
		for (const item of commandsList) {
			if (typeof item !== "string" || item.length > 500 || /[\u0000-\u001f\u007f]/.test(item))
				failEntry("commands contains invalid entry");
		}
	}
	let parsedComputeDir: string | undefined;
	let parsedCwd: string | undefined;
	let parsedJobId: string | undefined;
	let parsedArtifacts: CodeLogArtifact[] | undefined;
	let parsedSamples: CodeLogSample[] | undefined;
	if (raw.computeDir !== undefined) {
		try {
			parsedComputeDir = normalizeMetadataRelativePath(raw.computeDir, "CODE-LOG computeDir");
		} catch {
			failEntry("computeDir is invalid");
		}
	}
	if (raw.cwd !== undefined) {
		try {
			parsedCwd = normalizeMetadataRelativePath(raw.cwd, "CODE-LOG cwd");
		} catch {
			failEntry("cwd is invalid");
		}
	}
	if (raw.jobId !== undefined) {
		try {
			parsedJobId = normalizeJobId(raw.jobId, "CODE-LOG jobId");
		} catch {
			failEntry("jobId is invalid");
		}
	}
	if (raw.artifacts !== undefined) {
		try {
			parsedArtifacts = parseArtifactsField(raw.artifacts, "CODE-LOG artifacts");
		} catch {
			failEntry("artifacts are invalid");
		}
	}
	if (raw.samples !== undefined) {
		try {
			parsedSamples = parseSamplesField(raw.samples, "CODE-LOG samples");
		} catch {
			failEntry("samples are invalid");
		}
	}
	const entryHash = raw.entryHash;
	const digest = raw.digest;
	if (typeof entryHash !== "string" || !STATE_HASH_PATTERN.test(entryHash)) failEntry("entryHash is invalid");
	if (digest !== undefined && (typeof digest !== "string" || digest !== entryHash))
		failEntry("digest does not match entryHash");
	const unsigned: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (key === "entryHash" || key === "digest") continue;
		unsigned[key] = value;
	}
	const computed = computeEntryHash(unsigned);
	if (computed !== entryHash) failEntry("entryHash does not match entry content (tampered)");
	return {
		schemaVersion: CODE_LOG_SCHEMA_VERSION,
		kind: "code-execute",
		recordedAt: raw.recordedAt as string,
		nodeId: raw.nodeId as string,
		phaseId: (raw.phaseId as string | undefined) ?? (raw.nodeId as string),
		planId: raw.planId as string,
		planPath: raw.planPath as string,
		planHash: raw.planHash as string,
		outcome,
		summary: raw.summary as string,
		refs: [...((raw.refs as string[] | undefined) ?? [])],
		evidenceRefs: [...((raw.evidenceRefs as string[] | undefined) ?? (raw.refs as string[] | undefined) ?? [])],
		source: raw.source as string,
		...(raw.exitCode !== undefined ? { exitCode: raw.exitCode as number | null } : {}),
		...(raw.stdout !== undefined ? { stdout: raw.stdout as string } : {}),
		...(raw.stderr !== undefined ? { stderr: raw.stderr as string } : {}),
		...(raw.commands !== undefined ? { commands: [...(raw.commands as string[])] } : {}),
		...(parsedComputeDir !== undefined ? { computeDir: parsedComputeDir } : {}),
		...(parsedCwd !== undefined ? { cwd: parsedCwd } : {}),
		...(parsedArtifacts !== undefined ? { artifacts: parsedArtifacts } : {}),
		...(parsedSamples !== undefined ? { samples: parsedSamples } : {}),
		...(parsedJobId !== undefined ? { jobId: parsedJobId } : {}),
		baseStateHash: raw.baseStateHash as string,
		entryHash: entryHash as string,
		digest: entryHash as string,
	};
}

function parseExistingCodeLog(content: string, expectedPhaseId: string): CodeLogEntry[] {
	const entries: CodeLogEntry[] = [];
	const lines = content.split(/\r?\n/);
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index].trim();
		if (line.length === 0) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			throw new WorkflowOperationError("STATE_CORRUPT", `CODE-LOG line ${index + 1} is not valid JSON (tampered)`);
		}
		entries.push(validateStoredEntry(parsed, `line ${index + 1}`, expectedPhaseId));
		if (entries.length > CODE_LOG_LIMITS.maxEntries) {
			throw new WorkflowOperationError("SCHEMA_INVALID", "CODE-LOG exceeds the maximum entry count", {
				maxEntries: CODE_LOG_LIMITS.maxEntries,
			});
		}
	}
	return entries;
}

export function codeLogPaths(phaseDirRelative: string): { targetPath: string; mirrorPath: string } {
	return {
		targetPath: `${phaseDirRelative}/${CODE_LOG_FILENAME}`,
		mirrorPath: `${phaseDirRelative}/work/${CODE_LOG_FILENAME}`,
	};
}

interface ExistingCodeLog {
	readonly exists: boolean;
	readonly content: string;
	readonly entries: readonly CodeLogEntry[];
	readonly contentHash: string | null;
	readonly targetPath: string;
	readonly mirrorPath: string;
}

function inspectExistingCodeLog(paths: StoragePaths, phaseId: string, phaseDirRelative: string): ExistingCodeLog {
	const { targetPath, mirrorPath } = codeLogPaths(phaseDirRelative);
	const rootArtifact = inspectArtifact(paths, targetPath, CODE_LOG_LIMITS.maxBytes);
	const mirrorArtifact = inspectArtifact(paths, mirrorPath, CODE_LOG_LIMITS.maxBytes);
	if (rootArtifact.exists && mirrorArtifact.exists && rootArtifact.content !== mirrorArtifact.content) {
		throw new WorkflowOperationError("STATE_CORRUPT", "CODE-LOG copies diverge (tampered)");
	}
	const chosen = rootArtifact.exists ? rootArtifact : mirrorArtifact.exists ? mirrorArtifact : null;
	if (!chosen || chosen.content === null) {
		return { exists: false, content: "", entries: [], contentHash: null, targetPath, mirrorPath };
	}
	const entries = parseExistingCodeLog(chosen.content, phaseId);
	return {
		exists: true,
		content: chosen.content,
		entries,
		contentHash: chosen.contentHash,
		targetPath,
		mirrorPath,
	};
}

export interface ParsedCommand {
	readonly binary: string;
	readonly argv: readonly string[];
	readonly cwdRelative: string | null;
	readonly timeoutMs: number;
	readonly maxOutputBytes: number;
	readonly display: string;
}

function parseCommandString(raw: string): { binary: string; argv: string[] } {
	const text = raw.trim();
	if (text.length === 0 || /[\u0000-\u001f\u007f]/.test(text)) {
		throw new WorkflowOperationError("INVALID_INPUT", "command string must be non-empty without control characters");
	}
	const tokens: string[] = [];
	let current = "";
	let quote: '"' | "'" | null = null;
	const push = () => {
		if (current.length > 0) {
			tokens.push(current);
			current = "";
		}
	};
	for (const char of text) {
		if (quote) {
			if (char === quote) quote = null;
			else current += char;
			continue;
		}
		if (char === '"' || char === "'") {
			quote = char;
			continue;
		}
		if (/\s/.test(char)) {
			push();
			continue;
		}
		if (";|&$><`()".includes(char)) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`shell operator/expansion character is not allowed in commands: ${char}`,
			);
		}
		current += char;
	}
	if (quote !== null) throw new WorkflowOperationError("INVALID_INPUT", "unterminated quote in command string");
	push();
	if (tokens.length === 0) throw new WorkflowOperationError("INVALID_INPUT", "command string produced no binary");
	return { binary: tokens[0], argv: tokens.slice(1) };
}

function validateBinary(raw: unknown): string {
	if (typeof raw !== "string" || raw.length === 0 || raw.length > 100) {
		throw new WorkflowOperationError("INVALID_INPUT", "process command binary must be a non-empty string");
	}
	if (/[/\\\u0000-\u001f\u007f]/.test(raw) || !/^[A-Za-z0-9._+-]+$/.test(raw)) {
		throw new WorkflowOperationError(
			"PATH_DENIED",
			`process command binary must be a fixed tool name without paths: ${raw}`,
		);
	}
	const lower = raw.toLowerCase().replace(/\.exe$/, "");
	if (DENIED_PROCESS_BINARIES.has(lower)) {
		throw new WorkflowOperationError(
			"PATH_DENIED",
			`process command binary is denied by CODE execution safety policy (remote/network/SSH tools must use the approved SSH connector): ${raw}`,
			{ reason: "process_binary_denied", binary: lower },
		);
	}
	return raw;
}

function normalizeCommandSpec(raw: unknown, displayIndex: number): ParsedCommand {
	if (typeof raw === "string") {
		const parsed = parseCommandString(raw);
		const binary = validateBinary(parsed.binary);
		const argv = parsed.argv.map((arg) => {
			if (arg.length > CODE_LOG_LIMITS.maxArgChars || /[\u0000-\u001f\u007f]/.test(arg)) {
				throw new WorkflowOperationError("INVALID_INPUT", `command arg ${displayIndex} is invalid`);
			}
			return arg;
		});
		return {
			binary,
			argv,
			cwdRelative: null,
			timeoutMs: DEFAULT_PROCESS_TIMEOUT_MS,
			maxOutputBytes: DEFAULT_PROCESS_OUTPUT_CAP,
			display: [binary, ...argv].join(" ").slice(0, 500),
		};
	}
	if (!isPlainRecord(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", "process command entries must be strings or objects");
	}
	for (const key of Object.keys(raw)) {
		if (
			![
				"binary",
				"bin",
				"executable",
				"program",
				"args",
				"argv",
				"arguments",
				"cwd",
				"timeoutMs",
				"maxOutputBytes",
			].includes(key)
		) {
			if (key.toLowerCase().includes("accept") || key.toLowerCase().includes("shell") || key === "env") {
				throw new WorkflowOperationError("INVALID_INPUT", `process command field not allowed: ${key}`);
			}
			throw new WorkflowOperationError("INVALID_INPUT", `unsupported process command field: ${key}`);
		}
	}
	const binaryRaw = raw.binary ?? raw.bin ?? raw.executable ?? raw.program;
	const binary = validateBinary(binaryRaw);
	const argvRaw = raw.args ?? raw.argv ?? raw.arguments;
	let argv: string[] = [];
	if (argvRaw !== undefined) {
		if (!Array.isArray(argvRaw) || argvRaw.length > CODE_LOG_LIMITS.maxArgCount) {
			throw new WorkflowOperationError("INVALID_INPUT", "process command args must be a bounded string array");
		}
		argv = argvRaw.map((arg) => {
			if (typeof arg !== "string" || arg.length > CODE_LOG_LIMITS.maxArgChars || /[\u0000-\u001f\u007f]/.test(arg)) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					"process command args entries must be bounded safe strings",
				);
			}
			return arg;
		});
	}
	let cwdRelative: string | null = null;
	if (raw.cwd !== undefined) {
		if (typeof raw.cwd !== "string" || raw.cwd.length === 0 || raw.cwd.includes("\u0000")) {
			throw new WorkflowOperationError("INVALID_INPUT", "process command cwd must be a relative directory");
		}
		cwdRelative = sanitizeRelativePath(raw.cwd);
	}
	let timeoutMs = DEFAULT_PROCESS_TIMEOUT_MS;
	if (raw.timeoutMs !== undefined) {
		if (
			typeof raw.timeoutMs !== "number" ||
			!Number.isInteger(raw.timeoutMs) ||
			raw.timeoutMs < 1 ||
			raw.timeoutMs > CODE_LOG_LIMITS.maxTimeoutMs
		) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`process timeoutMs must be 1..${CODE_LOG_LIMITS.maxTimeoutMs}`,
			);
		}
		timeoutMs = raw.timeoutMs;
	}
	let maxOutputBytes = DEFAULT_PROCESS_OUTPUT_CAP;
	if (raw.maxOutputBytes !== undefined) {
		if (
			typeof raw.maxOutputBytes !== "number" ||
			!Number.isInteger(raw.maxOutputBytes) ||
			raw.maxOutputBytes < 1 ||
			raw.maxOutputBytes > CODE_LOG_LIMITS.maxOutputBytes
		) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`process maxOutputBytes must be 1..${CODE_LOG_LIMITS.maxOutputBytes}`,
			);
		}
		maxOutputBytes = raw.maxOutputBytes;
	}
	return {
		binary,
		argv,
		cwdRelative,
		timeoutMs,
		maxOutputBytes,
		display: [binary, ...argv].join(" ").slice(0, 500),
	};
}

function parseProcessCommands(payload: PlainRecord): ParsedCommand[] {
	let raw: unknown = payload.commands;
	if (raw === undefined && payload.run !== undefined && payload.run !== true) raw = payload.run;
	if (raw === undefined && payload.params !== undefined) {
		if (isPlainRecord(payload.params) && (payload.params.binary !== undefined || payload.params.bin !== undefined)) {
			raw = payload.params;
		} else if (Array.isArray(payload.params)) raw = payload.params;
	}
	if (raw === undefined) {
		throw new WorkflowOperationError("INVALID_INPUT", "process execution requires commands (fixed argv, no shell)");
	}
	const items: unknown[] = Array.isArray(raw) ? raw : [raw];
	if (items.length === 0) throw new WorkflowOperationError("INVALID_INPUT", "commands must not be empty");
	if (items.length > CODE_LOG_LIMITS.maxCommandCount) {
		throw new WorkflowOperationError("INVALID_INPUT", `commands exceeds ${CODE_LOG_LIMITS.maxCommandCount} entries`);
	}
	return items.map((item, index) => normalizeCommandSpec(item, index + 1));
}

function portAvailable(port: HostProcessPort | undefined): port is HostProcessPort {
	return port !== undefined && port.disabled !== true && typeof port.run === "function";
}

function requireProcessPort(port: HostProcessPort | undefined): HostProcessPort {
	if (!portAvailable(port)) {
		throw new WorkflowOperationError(
			"DISABLED",
			"host process port is unavailable/disabled (default disabled); no commands executed and zero writes",
		);
	}
	return port;
}

function isProcessMode(payload: PlainRecord): boolean {
	if (payload.entry !== undefined) return false;
	if (
		hasDefined(payload, "outcome") ||
		hasDefined(payload, "exitCode") ||
		hasDefined(payload, "stdout") ||
		hasDefined(payload, "stderr")
	) {
		return payload.run === true;
	}
	if (payload.run === true) return true;
	if (payload.commands !== undefined || payload.params !== undefined) return true;
	if (payload.run !== undefined) return true;
	return false;
}

interface ParsedExternalInput {
	readonly outcome: CodeLogOutcome;
	readonly summary: string;
	readonly refs: readonly string[];
	readonly commands?: readonly string[];
	readonly exitCode?: number | null;
	readonly stdout?: string;
	readonly stderr?: string;
	readonly source: string;
	readonly metadata: CodeLogMetadata;
	readonly warnings: readonly string[];
}

function parseExternalInput(paths: StoragePaths, payload: PlainRecord): ParsedExternalInput {
	const entry = isPlainRecord(payload.entry) ? payload.entry : {};
	if (payload.entry !== undefined && !isPlainRecord(payload.entry)) {
		throw new WorkflowOperationError("INVALID_INPUT", "code.execute entry must be an object");
	}
	for (const key of Object.keys(entry)) {
		if (key.toLowerCase().includes("accept") || key.toLowerCase().includes("approv")) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `CODE-LOG entry must not declare ${key}`, {
				reason: "acceptance_forbidden",
			});
		}
		if (
			![
				"outcome",
				"summary",
				"refs",
				"evidenceRefs",
				"commands",
				"exitCode",
				"stdout",
				"stderr",
				"source",
				"notes",
				"inputFiles",
				"outputFiles",
				"artifacts",
				"samples",
				"computeDir",
				"cwd",
				"jobId",
			].includes(key)
		) {
			throw new WorkflowOperationError("INVALID_INPUT", `unsupported CODE-LOG entry field: ${key}`);
		}
	}
	const exitCodeRaw = entry.exitCode !== undefined ? entry.exitCode : payload.exitCode;
	let exitCode: number | null | undefined;
	if (exitCodeRaw !== undefined) {
		if (exitCodeRaw === null) exitCode = null;
		else if (typeof exitCodeRaw === "number" && Number.isInteger(exitCodeRaw)) exitCode = exitCodeRaw;
		else throw new WorkflowOperationError("INVALID_INPUT", "CODE-LOG exitCode must be an integer or null");
	}
	const outcomeRaw = entry.outcome !== undefined ? entry.outcome : payload.outcome;
	let outcome: CodeLogOutcome;
	if (outcomeRaw !== undefined) {
		outcome = parseOutcome(outcomeRaw);
	} else if (exitCode !== undefined && exitCode !== null) {
		outcome = exitCode === 0 ? "provisional" : "fail";
	} else {
		throw new WorkflowOperationError("INVALID_INPUT", "external CODE-LOG record requires outcome or exitCode");
	}
	const summaryRaw = entry.summary !== undefined ? entry.summary : payload.summary;
	const summary =
		summaryRaw !== undefined
			? parseSummary(summaryRaw)
			: exitCode !== undefined && exitCode !== null
				? `external execution observed (exitCode ${exitCode})`
				: `external execution recorded (${outcome})`;
	const refsRaw =
		entry.evidenceRefs !== undefined
			? entry.evidenceRefs
			: entry.refs !== undefined
				? entry.refs
				: payload.evidenceRefs;
	const refs = parseRefs(refsRaw);
	const commands = normalizeCommandsMeta(
		entry.commands !== undefined
			? entry.commands
			: payload.commands !== undefined
				? payload.commands
				: payload.run !== undefined && payload.run !== true
					? payload.run
					: undefined,
	);
	const stdout = normalizeTextOutput(entry.stdout !== undefined ? entry.stdout : payload.stdout, "stdout");
	const stderr = normalizeTextOutput(entry.stderr !== undefined ? entry.stderr : payload.stderr, "stderr");
	const source =
		typeof entry.source === "string" && entry.source.trim().length > 0
			? entry.source.trim().slice(0, 40)
			: "external";
	let metadata = buildMetadataFrom(entry, payload);
	let selfReportedArtifactCount = 0;
	if (metadata.artifacts !== undefined) {
		selfReportedArtifactCount = metadata.artifacts.length;
		metadata = {
			...metadata,
			artifacts: metadata.artifacts.map((artifact) => ({ ...artifact, verified: false })),
		};
	}
	const inputFilesRaw = entry.inputFiles !== undefined ? entry.inputFiles : payload.inputFiles;
	const outputFilesRaw = entry.outputFiles !== undefined ? entry.outputFiles : payload.outputFiles;
	const mappedArtifacts = [
		...hashBoundedProjectFiles(paths, inputFilesRaw, "CODE-LOG inputFiles", "input"),
		...hashBoundedProjectFiles(paths, outputFilesRaw, "CODE-LOG outputFiles", "output"),
	];
	if (mappedArtifacts.length > 0) {
		const combined = [...(metadata.artifacts ?? []), ...mappedArtifacts];
		if (combined.length > CODE_LOG_LIMITS.maxArtifacts) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`CODE-LOG artifacts exceed ${CODE_LOG_LIMITS.maxArtifacts} entries after mapping inputFiles/outputFiles`,
			);
		}
		metadata = { ...metadata, artifacts: combined };
	}
	return {
		outcome,
		summary,
		refs,
		...(commands ? { commands } : {}),
		...(exitCode !== undefined ? { exitCode } : {}),
		...(stdout !== undefined ? { stdout } : {}),
		...(stderr !== undefined ? { stderr } : {}),
		source,
		metadata,
		warnings:
			selfReportedArtifactCount > 0
				? [
						`CODE-LOG entry.artifacts contains ${selfReportedArtifactCount} self-reported artifact(s) marked verified:false (engine did not read/hash these paths); use inputFiles/outputFiles or real artifact audit`,
					]
				: [],
	};
}

function buildEntry(input: {
	readonly recordedAt: string;
	readonly nodeId: string;
	readonly planId: string;
	readonly planPath: string;
	readonly planHash: string;
	readonly outcome: CodeLogOutcome;
	readonly summary: string;
	readonly refs: readonly string[];
	readonly evidenceRefs?: readonly string[];
	readonly source: string;
	readonly exitCode?: number | null;
	readonly stdout?: string;
	readonly stderr?: string;
	readonly commands?: readonly string[];
	readonly computeDir?: string;
	readonly cwd?: string;
	readonly artifacts?: readonly CodeLogArtifact[];
	readonly samples?: readonly CodeLogSample[];
	readonly jobId?: string;
	readonly baseStateHash: string;
}): CodeLogEntry {
	const unsigned: Record<string, unknown> = {
		schemaVersion: CODE_LOG_SCHEMA_VERSION,
		kind: "code-execute",
		recordedAt: input.recordedAt,
		nodeId: input.nodeId,
		phaseId: input.nodeId,
		planId: input.planId,
		planPath: input.planPath,
		planHash: input.planHash,
		outcome: input.outcome,
		summary: input.summary,
		refs: input.refs,
		evidenceRefs: input.evidenceRefs ?? input.refs,
		source: input.source,
		...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
		...(input.stdout !== undefined ? { stdout: input.stdout } : {}),
		...(input.stderr !== undefined ? { stderr: input.stderr } : {}),
		...(input.commands !== undefined ? { commands: input.commands } : {}),
		...(input.computeDir !== undefined ? { computeDir: input.computeDir } : {}),
		...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
		...(input.artifacts !== undefined ? { artifacts: input.artifacts } : {}),
		...(input.samples !== undefined ? { samples: input.samples } : {}),
		...(input.jobId !== undefined ? { jobId: input.jobId } : {}),
		baseStateHash: input.baseStateHash,
	};
	const entryHash = computeEntryHash(unsigned);
	return {
		...unsigned,
		schemaVersion: CODE_LOG_SCHEMA_VERSION,
		kind: "code-execute",
		recordedAt: input.recordedAt,
		nodeId: input.nodeId,
		phaseId: input.nodeId,
		planId: input.planId,
		planPath: input.planPath,
		planHash: input.planHash,
		outcome: input.outcome,
		summary: input.summary,
		refs: [...input.refs],
		evidenceRefs: [...(input.evidenceRefs ?? input.refs)],
		source: input.source,
		...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
		...(input.stdout !== undefined ? { stdout: input.stdout } : {}),
		...(input.stderr !== undefined ? { stderr: input.stderr } : {}),
		...(input.commands !== undefined ? { commands: [...input.commands] } : {}),
		...(input.computeDir !== undefined ? { computeDir: input.computeDir } : {}),
		...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
		...(input.artifacts !== undefined ? { artifacts: input.artifacts.map((artifact) => ({ ...artifact })) } : {}),
		...(input.samples !== undefined ? { samples: input.samples.map((sample) => ({ ...sample })) } : {}),
		...(input.jobId !== undefined ? { jobId: input.jobId } : {}),
		baseStateHash: input.baseStateHash,
		entryHash,
		digest: entryHash,
	} as CodeLogEntry;
}

interface BuiltPreview {
	readonly preview: CodeLogPreview;
	readonly parsedExternal?: ParsedExternalInput;
	readonly parsedCommands?: readonly ParsedCommand[];
	readonly metadata?: CodeLogMetadata;
}

function buildCodeLogPreview(
	paths: StoragePaths,
	payload: PlainRecord,
	clock: ClockPort,
	port: HostProcessPort | undefined,
): BuiltPreview {
	const phaseId = payload.phaseId;
	if (typeof phaseId !== "string" || phaseId.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "code.execute requires phaseId");
	}
	const loaded = loadStateOrThrow(paths);
	const node = findNode(loaded.state, phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
	const phaseDir = findPhaseDirectory(paths, phaseId);
	if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${phaseId}`);
	const root = materialRoot(paths, node, phaseDir.relativePath, payload, true);
	const plan = resolveApprovedCodePlanForExecution(paths, node, payload);
	const existing = inspectExistingCodeLog(paths, phaseId, root);
	const warnings: string[] = [...plan.warnings];
	if (existing.entries.length > 0) {
		const last = existing.entries[existing.entries.length - 1];
		if (last.baseStateHash !== loaded.stateHash) {
			throw new WorkflowOperationError(
				"CONFLICT",
				"CODE-LOG last entry is stale against current state hash; refusing append (zero writes)",
				{ baseStateHash: last.baseStateHash, currentStateHash: loaded.stateHash, reason: "code_log_stale" },
			);
		}
		if (last.planHash !== plan.planHash) {
			throw new WorkflowOperationError(
				"CONFLICT",
				"CODE-PLAN changed since last CODE-LOG entry; stale log append refused (zero writes)",
				{ planHash: last.planHash, currentPlanHash: plan.planHash, reason: "code_plan_stale" },
			);
		}
	}
	if (existing.entries.length >= CODE_LOG_LIMITS.maxEntries) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "CODE-LOG has reached the maximum entry count", {
			maxEntries: CODE_LOG_LIMITS.maxEntries,
		});
	}
	const processMode = isProcessMode(payload);
	const { targetPath, mirrorPath } = codeLogPaths(root);
	const targetRoot = `${phaseDir.relativePath}`;
	void targetRoot;
	let parsedExternal: ParsedExternalInput | undefined;
	let parsedCommands: readonly ParsedCommand[] | undefined;
	let metadata: CodeLogMetadata = {};
	let plannedOutcome: CodeLogOutcome | undefined;
	let summary: string;
	let refs: readonly string[];
	let plannedCommands: string[] = [];
	if (processMode) {
		requireProcessPort(port);
		parsedCommands = parseProcessCommands(payload);
		refs = parseRefs(payload.evidenceRefs);
		plannedCommands = parsedCommands.map((cmd) => cmd.display);
		if (payload.inputFiles !== undefined || payload.outputFiles !== undefined) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"CODE-LOG inputFiles/outputFiles are only accepted for externally observed entries; process entries do not record unverified output files",
			);
		}
		if (payload.artifacts !== undefined) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"CODE-LOG process entries must not self-report artifacts; payload.artifacts is denied (use verified inputFiles/outputFiles mapping or artifact audit)",
				{ reason: "process_artifacts_unverified" },
			);
		}
		metadata = buildMetadataFrom(payload, undefined);
		const summaryRaw = payload.summary;
		summary =
			summaryRaw !== undefined
				? parseSummary(summaryRaw)
				: `execute ${parsedCommands.length} command(s) via host process port (outcome from actual exit)`;
	} else {
		parsedExternal = parseExternalInput(paths, payload);
		metadata = parsedExternal.metadata;
		for (const warning of parsedExternal.warnings) warnings.push(warning);
		plannedOutcome = parsedExternal.outcome;
		summary = parsedExternal.summary;
		refs = parsedExternal.refs;
		plannedCommands = [...(parsedExternal.commands ?? [])];
		if (existing.exists) warnings.push(`${targetPath} exists; append requires confirmation and creates a backup`);
	}
	const recordedAt = loaded.state.updatedAt;
	let entry: CodeLogEntry | undefined;
	if (parsedExternal) {
		entry = buildEntry({
			recordedAt,
			nodeId: node.id,
			planId: plan.planId,
			planPath: plan.planPath,
			planHash: plan.planHash,
			outcome: parsedExternal.outcome,
			summary,
			refs,
			source: parsedExternal.source,
			...(parsedExternal.exitCode !== undefined ? { exitCode: parsedExternal.exitCode } : {}),
			...(parsedExternal.stdout !== undefined ? { stdout: parsedExternal.stdout } : {}),
			...(parsedExternal.stderr !== undefined ? { stderr: parsedExternal.stderr } : {}),
			...(parsedExternal.commands ? { commands: parsedExternal.commands } : {}),
			...(metadata.computeDir !== undefined ? { computeDir: metadata.computeDir } : {}),
			...(metadata.cwd !== undefined ? { cwd: metadata.cwd } : {}),
			...(metadata.artifacts !== undefined ? { artifacts: metadata.artifacts } : {}),
			...(metadata.samples !== undefined ? { samples: metadata.samples } : {}),
			...(metadata.jobId !== undefined ? { jobId: metadata.jobId } : {}),
			baseStateHash: loaded.stateHash,
		});
	}
	const previewDigest = computeDigest({
		targetPath: targetPath,
		op: "code.execute.preview-v1",
		mode: processMode ? "process" : "external",
		phaseId: node.id,
		planId: plan.planId,
		planPath: plan.planPath,
		planHash: plan.planHash,
		baseStateHash: loaded.stateHash,
		existingHash: existing.contentHash,
		existingCount: existing.entries.length,
		...(entry ? { entryHash: entry.entryHash } : {}),
		...(parsedCommands ? { commands: parsedCommands.map((cmd) => cmd.display) } : {}),
		...(metadata.computeDir !== undefined ? { computeDir: metadata.computeDir } : {}),
		...(metadata.cwd !== undefined ? { cwd: metadata.cwd } : {}),
		...(metadata.artifacts !== undefined ? { artifacts: metadata.artifacts } : {}),
		...(metadata.samples !== undefined ? { samples: metadata.samples } : {}),
		...(metadata.jobId !== undefined ? { jobId: metadata.jobId } : {}),
		summary,
		refs,
	});
	const preview: CodeLogPreview = {
		previewDigest,
		baseStateHash: loaded.stateHash,
		phaseId: node.id,
		nodeId: node.id,
		mode: processMode ? "process" : "external",
		targetPath,
		mirrorPath,
		planId: plan.planId,
		planPath: plan.planPath,
		planHash: plan.planHash,
		...(plannedOutcome ? { plannedOutcome } : {}),
		summary,
		refs,
		plannedCommands,
		existingEntryCount: existing.entries.length,
		exists: existing.exists,
		changed: true,
		changeSummary: `${existing.exists ? "Append" : "Create"} CODE-LOG entry ${existing.entries.length + 1} at ${targetPath}${
			plannedOutcome ? ` (${plannedOutcome})` : " (process execution)"
		}`,
		warnings,
		...(entry ? { entry } : {}),
		...(parsedCommands ? { plannedInvocations: parsedCommands } : {}),
		existingContent: existing.content,
		...(metadata.computeDir !== undefined ? { computeDir: metadata.computeDir } : {}),
		...(metadata.cwd !== undefined ? { cwd: metadata.cwd } : {}),
		...(metadata.artifacts !== undefined ? { artifacts: metadata.artifacts } : {}),
		...(metadata.samples !== undefined ? { samples: metadata.samples } : {}),
		...(metadata.jobId !== undefined ? { jobId: metadata.jobId } : {}),
	};
	void clock;
	return {
		preview,
		...(parsedExternal ? { parsedExternal } : {}),
		...(parsedCommands ? { parsedCommands } : {}),
		...(Object.keys(metadata).length > 0 ? { metadata } : {}),
	};
}

export function previewCodeLog(
	projectRoot: string,
	payload: Record<string, unknown>,
	options: { readonly clock?: ClockPort; readonly processPort?: HostProcessPort } = {},
): WorkflowResult<CodeLogPreview> {
	try {
		const paths = resolveStoragePaths(projectRoot);
		const clock = options.clock ?? createDefaultClock();
		return okRead(buildCodeLogPreview(paths, payload, clock, options.processPort).preview);
	} catch (error) {
		return failFromError(error);
	}
}

function appendEntry(existingContent: string, entry: CodeLogEntry): string {
	const line = JSON.stringify(entry);
	const separator = existingContent.length > 0 && !existingContent.endsWith("\n") ? "\n" : "";
	const next = `${existingContent}${separator}${line}\n`;
	if (Buffer.byteLength(next, "utf8") > CODE_LOG_LIMITS.maxBytes) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "CODE-LOG would exceed the maximum supported size", {
			maxBytes: CODE_LOG_LIMITS.maxBytes,
		});
	}
	return next;
}

function combineOutputs(results: readonly ProcessRunResult[], key: "stdout" | "stderr"): string | undefined {
	const parts = results.map((result) => result[key]).filter((value) => value.length > 0);
	if (parts.length === 0) return undefined;
	const joined = parts.join("\n");
	return joined.length > CODE_LOG_LIMITS.maxOutputChars ? joined.slice(0, CODE_LOG_LIMITS.maxOutputChars) : joined;
}

async function executeProcessCommands(
	port: HostProcessPort,
	commands: readonly ParsedCommand[],
	phaseDirAbsolute: string,
): Promise<readonly ProcessRunResult[]> {
	const results: ProcessRunResult[] = [];
	for (const command of commands) {
		const cwd = command.cwdRelative !== null ? `${phaseDirAbsolute}/${command.cwdRelative}` : phaseDirAbsolute;
		const invocation: ValidatedProcessInvocation = {
			binary: command.binary,
			argv: command.argv,
			cwd,
			timeoutMs: command.timeoutMs,
			maxOutputBytes: command.maxOutputBytes,
			env: {},
		};
		let rawResult: unknown;
		try {
			rawResult = await port.run(invocation);
		} catch (error) {
			throw new WorkflowOperationError(
				"IO_FAILED",
				`host process port failed: ${error instanceof Error ? error.message : String(error)}`,
				{ command: command.display, externalEffect: "unknown" },
			);
		}
		let data: PlainRecord;
		if (isPlainRecord(rawResult) && "ok" in rawResult) {
			const result = rawResult as { ok?: unknown; data?: unknown; error?: { message?: unknown } };
			if (result.ok !== true) {
				throw new WorkflowOperationError(
					"IO_FAILED",
					`host process execution failed: ${typeof result.error?.message === "string" ? result.error.message : "unknown"}`,
					{ command: command.display, externalEffect: "unknown" },
				);
			}
			data = isPlainRecord(result.data) ? result.data : {};
		} else if (isPlainRecord(rawResult)) {
			data = rawResult;
		} else {
			throw new WorkflowOperationError("IO_FAILED", "host process port returned malformed result", {
				command: command.display,
				externalEffect: "unknown",
			});
		}
		const normalized: ProcessRunResult = {
			code: typeof data.code === "number" ? data.code : typeof data.exitCode === "number" ? data.exitCode : null,
			signal: typeof data.signal === "string" ? data.signal : null,
			stdout: typeof data.stdout === "string" ? data.stdout : "",
			stderr: typeof data.stderr === "string" ? data.stderr : "",
			truncated: data.truncated === true,
			durationMs: typeof data.durationMs === "number" ? data.durationMs : 0,
		};
		results.push(normalized);
	}
	return results;
}

export async function applyCodeLog(
	projectRoot: string,
	payload: Record<string, unknown>,
	confirm: ConfirmBinding,
	actor: WorkflowActor,
	options: {
		readonly clock?: ClockPort;
		readonly processPort?: HostProcessPort;
	} = {},
): Promise<WorkflowResult<Record<string, unknown>>> {
	const clock = options.clock ?? createDefaultClock();
	try {
		if (actor.kind === "ai") {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"CODE-LOG apply requires a user or owner actor; ai is not allowed",
			);
		}
		const paths = resolveStoragePaths(projectRoot);
		const baseline = buildCodeLogPreview(paths, payload, clock, options.processPort);
		const preview = baseline.preview;
		if (confirm.baseStateHash !== preview.baseStateHash || confirm.previewDigest !== preview.previewDigest) {
			throw new WorkflowOperationError("CONFLICT", "confirmation binding does not match CODE-LOG preview");
		}
		let entry: CodeLogEntry;
		let externalProcessExecuted = false;
		if (preview.mode === "process") {
			const port = requireProcessPort(options.processPort);
			const commands = baseline.parsedCommands ?? [];
			const loaded = loadStateOrThrow(paths);
			if (loaded.stateHash !== preview.baseStateHash) {
				throw new WorkflowOperationError("CONFLICT", "state changed before process execution");
			}
			const phaseDir = findPhaseDirectory(paths, preview.phaseId);
			if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found: ${preview.phaseId}`);
			const results = await executeProcessCommands(port, commands, phaseDir.absolutePath);
			externalProcessExecuted = true;
			const failed = results.some((result) => result.code !== 0 || result.signal !== null);
			const outcome: CodeLogOutcome = failed ? "fail" : "provisional";
			const combinedStdout = combineOutputs(results, "stdout");
			const combinedStderr = combineOutputs(results, "stderr");
			const lastResult = results[results.length - 1];
			const commandsMeta = commands.map((cmd) => cmd.display);
			const after = loadStateOrThrow(paths);
			if (after.stateHash !== preview.baseStateHash) {
				throw new WorkflowOperationError(
					"IO_FAILED",
					"state changed while process ran; CODE-LOG write refused (external effect may have occurred)",
					{ externalEffect: "unknown" },
				);
			}
			entry = buildEntry({
				recordedAt: loaded.state.updatedAt,
				nodeId: preview.nodeId,
				planId: preview.planId,
				planPath: preview.planPath,
				planHash: preview.planHash,
				outcome,
				summary: preview.summary,
				refs: preview.refs,
				source: "process",
				...(lastResult && (lastResult.code !== null || failed) ? { exitCode: lastResult.code } : {}),
				...(combinedStdout !== undefined ? { stdout: combinedStdout } : {}),
				...(combinedStderr !== undefined ? { stderr: combinedStderr } : {}),
				commands: commandsMeta,
				...(baseline.metadata?.computeDir !== undefined ? { computeDir: baseline.metadata.computeDir } : {}),
				...(baseline.metadata?.cwd !== undefined ? { cwd: baseline.metadata.cwd } : {}),
				...(baseline.metadata?.artifacts !== undefined ? { artifacts: baseline.metadata.artifacts } : {}),
				...(baseline.metadata?.samples !== undefined ? { samples: baseline.metadata.samples } : {}),
				...(baseline.metadata?.jobId !== undefined ? { jobId: baseline.metadata.jobId } : {}),
				baseStateHash: preview.baseStateHash,
			});
		} else if (preview.entry) {
			entry = preview.entry;
		} else {
			throw new WorkflowOperationError("INVALID_INPUT", "CODE-LOG preview did not produce an entry");
		}
		const existingContent = preview.existingContent ?? "";
		const nextContent = appendEntry(existingContent, entry);
		const phaseDir = findPhaseDirectory(paths, preview.phaseId);
		if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found: ${preview.phaseId}`);
		const writeResult = await applyArtifactWrites({
			paths,
			clock,
			op: "code.execute",
			baseStateHash: preview.baseStateHash,
			confirm,
			previewDigest: preview.previewDigest,
			recheckPreview: () => {
				const fresh = buildCodeLogPreview(paths, payload, clock, options.processPort).preview;
				return { previewDigest: fresh.previewDigest, baseStateHash: fresh.baseStateHash };
			},
			writes: [
				{ relativePath: preview.targetPath, content: nextContent },
				{ relativePath: preview.mirrorPath, content: nextContent },
			],
			createDirs: [
				preview.targetPath.slice(0, preview.targetPath.lastIndexOf("/")),
				preview.mirrorPath.slice(0, preview.mirrorPath.lastIndexOf("/")),
			],
		});
		if (!writeResult.ok) {
			if (externalProcessExecuted) {
				return {
					ok: false,
					outcome: "unknown",
					error: {
						code: writeResult.error.code,
						message: `${writeResult.error.message}; process commands already executed, CODE-LOG write failed (external effect unknown)`,
						details: { ...(writeResult.error.details ?? {}), externalEffect: "unknown" },
					},
					...(writeResult.warnings ? { warnings: writeResult.warnings } : {}),
				};
			}
			return writeResult;
		}
		const logHash = hashText(nextContent);
		return {
			ok: true,
			outcome: "committed",
			data: {
				phaseId: preview.phaseId,
				nodeId: preview.nodeId,
				mode: preview.mode,
				targetPath: preview.targetPath,
				mirrorPath: preview.mirrorPath,
				planId: preview.planId,
				planPath: preview.planPath,
				planHash: preview.planHash,
				outcome: entry.outcome,
				summary: entry.summary,
				entry,
				entryIndex: preview.existingEntryCount + 1,
				entryHash: entry.entryHash,
				digest: entry.entryHash,
				baseStateHash: preview.baseStateHash,
				logHash,
				changed: writeResult.data.changed,
				written: writeResult.data.written,
				readbackVerified: writeResult.data.readbackVerified,
				...(writeResult.data.backupRef ? { backupRef: writeResult.data.backupRef } : {}),
				warnings: preview.warnings,
			},
		};
	} catch (error) {
		if (error instanceof WorkflowOperationError && error.details?.externalEffect === "unknown") {
			return {
				ok: false,
				outcome: "unknown",
				error: error.details
					? { code: error.code, message: error.message, details: error.details }
					: { code: error.code, message: error.message },
			};
		}
		return failFromError(error);
	}
}

export function readCodeLogState(paths: StoragePaths, phaseId: string, payload: TaskRef = {}): CodeLogReadResult {
	const loaded = loadStateOrThrow(paths);
	const node = findNode(loaded.state, phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
	const phaseDir = findPhaseDirectory(paths, phaseId);
	if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${phaseId}`);
	const existing = inspectExistingCodeLog(paths, phaseId, materialRoot(paths, node, phaseDir.relativePath, payload));
	const warnings: string[] = [];
	if (!existing.exists) {
		warnings.push(`${existing.targetPath} does not exist`);
		return {
			exists: false,
			targetPath: existing.targetPath,
			mirrorPath: existing.mirrorPath,
			phaseId: node.id,
			nodeId: node.id,
			entries: [],
			lastEntry: null,
			entryCount: 0,
			entryHash: null,
			logHash: null,
			currentStateHash: loaded.stateHash,
			stale: false,
			warnings,
		};
	}
	const last = existing.entries[existing.entries.length - 1] ?? null;
	let stale = last !== null && last.baseStateHash !== loaded.stateHash;
	if (stale && last !== null) {
		warnings.push(
			`CODE-LOG last entry recorded against state ${last.baseStateHash}, current state is ${loaded.stateHash} (stale)`,
		);
	}
	if (last !== null) {
		const plan = inspectArtifact(paths, last.planPath);
		if (plan.contentHash !== last.planHash) {
			stale = true;
			warnings.push("CODE-LOG last entry does not match its referenced plan (stale)");
		}
	}
	return {
		exists: true,
		targetPath: existing.targetPath,
		mirrorPath: existing.mirrorPath,
		phaseId: node.id,
		nodeId: node.id,
		entries: existing.entries,
		lastEntry: last,
		entryCount: existing.entries.length,
		entryHash: last?.entryHash ?? null,
		logHash: existing.contentHash,
		currentStateHash: loaded.stateHash,
		stale,
		warnings,
	};
}
