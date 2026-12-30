import { approvedScope, hasFormalReceipt, materialRoot, type TaskRef } from "../code/task.ts";
// DERIVATION-CHECKPOINT latest-only execution checkpoint.
//
// A checkpoint records the current derivation plan/brief binding (planId,
// planPath, planHash), base state hash, provisional/inconclusive/fail outcome
// and a tamper-evident entry hash. Only the latest checkpoint is retained.
// The product write path requires explicit confirmation, backup, atomic write
// and readback; tampered files are rejected and stale checkpoints are reported.

import type { ClockPort, ConfirmBinding, WorkflowActor, WorkflowResult } from "../contracts/ports.ts";

import { WorkflowOperationError } from "../contracts/ports.ts";

import { ISO_DATE_TIME_PATTERN, PLAN_ID_PATTERN, type WorkflowNode } from "../contracts/state.ts";

import { findNode, findPhaseDirectory, resolveCurrentPlan } from "../phase/index.ts";

import { failFromError, okRead } from "../result.ts";

import { computeDigest, createDefaultClock, loadStateOrThrow } from "../state/owner.ts";

import { resolveStoragePaths, type StoragePaths, sanitizeRelativePath } from "../storage/index.ts";

import { readDerivationBrief } from "./brief.ts";

import { applyArtifactWrites, formatArtifactJson, hashText, inspectArtifact } from "./fs-tx.ts";

import {
	computeDerivationStaleReasons,
	currentDerivationHashes,
	type DerivationFileHashes,
	type DerivationStaleReason,
} from "./staleness.ts";

export const DERIVATION_CHECKPOINT_SCHEMA_VERSION = "pg-derivation-checkpoint-1" as const;

export const DERIVATION_CHECKPOINT_FILENAME = "DERIVATION-CHECKPOINT.json" as const;

export const DERIVATION_EXECUTION_OUTCOMES = ["provisional", "inconclusive", "fail"] as const;

export type DerivationExecutionOutcome = (typeof DERIVATION_EXECUTION_OUTCOMES)[number];

export const DERIVATION_CHECKPOINT_LIMITS = {
	maxBytes: 256 * 1024,
	maxSummaryChars: 2000,
	maxListItems: 64,
	maxListItemChars: 1000,
	maxEvidenceRefs: 32,
	maxEvidenceRefChars: 500,
} as const;

export interface DerivationCheckpointRecord {
	readonly schemaVersion: typeof DERIVATION_CHECKPOINT_SCHEMA_VERSION;
	readonly kind: "derivation-execute";
	readonly nodeId: string;
	readonly phaseId: string;
	readonly planId: string;
	readonly planPath: string;
	readonly planHash: string;
	readonly baseStateHash: string;
	readonly baseHash: string;
	readonly recordedAt: string;
	readonly outcome: DerivationExecutionOutcome;
	readonly summary: string;
	readonly hypotheses: readonly string[];
	readonly limits: readonly string[];
	readonly checkpoint: readonly string[];
	readonly evidenceRefs: readonly string[];
	readonly briefHash?: string | null;
	readonly conventionsHash?: string | null;
	readonly entryHash: string;
	readonly checkpointHash: string;
}

export interface DerivationCheckpointPreview {
	readonly previewDigest: string;
	readonly baseStateHash: string;
	readonly phaseId: string;
	readonly nodeId: string;
	readonly targetPath: string;
	readonly mirrorPath: string;
	readonly planId: string;
	readonly planPath: string;
	readonly planHash: string;
	readonly briefHash: string | null;
	readonly conventionsHash: string | null;
	readonly staleReasons: readonly DerivationStaleReason[];
	readonly outcome: DerivationExecutionOutcome;
	readonly summary: string;
	readonly hypotheses: readonly string[];
	readonly limits: readonly string[];
	readonly checkpoint: readonly string[];
	readonly evidenceRefs: readonly string[];
	readonly entryHash: string;
	readonly checkpointHash: string;
	readonly record: DerivationCheckpointRecord;
	readonly content: string;
	readonly exists: boolean;
	readonly changed: boolean;
	readonly changeSummary: string;
	readonly warnings: readonly string[];
}

export interface DerivationCheckpointReadResult {
	readonly exists: boolean;
	readonly targetPath: string;
	readonly mirrorPath: string;
	readonly phaseId: string;
	readonly nodeId: string;
	readonly checkpoint: DerivationCheckpointRecord | null;
	readonly checkpointHash: string | null;
	readonly entryHash: string | null;
	readonly fileHash: string | null;
	readonly currentStateHash: string;
	readonly stale: boolean;
	readonly staleReasons: readonly DerivationStaleReason[];
	readonly hashes: {
		readonly briefHash: string | null;
		readonly conventionsHash: string | null;
		readonly planPath: string;
		readonly planHash: string;
	};
	readonly currentHashes: DerivationFileHashes;
	readonly warnings: readonly string[];
}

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
	"positive",
	"done",
	"complete",
	"completed",
	"final",
]);

type PlainRecord = Record<string, unknown>;

const RECORD_KEYS = new Set([
	"schemaVersion",
	"kind",
	"nodeId",
	"phaseId",
	"planId",
	"planPath",
	"planHash",
	"baseStateHash",
	"baseHash",
	"recordedAt",
	"outcome",
	"summary",
	"hypotheses",
	"limits",
	"checkpoint",
	"evidenceRefs",
	"briefHash",
	"conventionsHash",
	"entryHash",
	"checkpointHash",
]);

function isPlainRecord(value: unknown): value is PlainRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripBullet(line: string): string {
	return line
		.trim()
		.replace(/^(?:[-*+]|\d+[.)])\s+/, "")
		.trim();
}

function isPlaceholderText(value: string): boolean {
	const cleaned = stripBullet(value)
		.toLowerCase()
		.replace(/[。.!！?？:：]+$/g, "")
		.trim();
	return cleaned.length === 0 || PLACEHOLDER_PATTERN.test(cleaned);
}

function parseOutcome(raw: unknown): DerivationExecutionOutcome {
	if (typeof raw !== "string" || raw.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "derivation checkpoint outcome is required");
	}
	const normalized = raw.trim().toLowerCase();
	if (normalized.includes("accept") || normalized.includes("验收")) {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			"derivation checkpoint cannot declare acceptance; only provisional, inconclusive, or fail",
			{ reason: "acceptance_forbidden", outcome: raw },
		);
	}
	if (FORBIDDEN_OUTCOMES.has(normalized)) {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			`derivation checkpoint outcome ${raw} is forbidden; only provisional, inconclusive, or fail`,
			{ reason: "acceptance_forbidden", outcome: raw },
		);
	}
	if (!(DERIVATION_EXECUTION_OUTCOMES as readonly string[]).includes(normalized)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`unsupported derivation checkpoint outcome: ${raw}; expected ${DERIVATION_EXECUTION_OUTCOMES.join("|")}`,
		);
	}
	return normalized as DerivationExecutionOutcome;
}

function parseTextList(raw: unknown, field: string): string[] {
	if (raw === undefined) return [];
	const rawItems: unknown[] = Array.isArray(raw) ? raw : [raw];
	const values: string[] = [];
	for (const item of rawItems) {
		if (typeof item !== "string") {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`derivation checkpoint field ${field} entries must be strings`,
			);
		}
		if (item.includes("\u0000") || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(item)) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`derivation checkpoint field ${field} contains control characters`,
			);
		}
		for (const line of item.split(/\r?\n/)) {
			const stripped = stripBullet(line);
			if (stripped.length === 0) continue;
			if (isPlaceholderText(stripped)) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					`derivation checkpoint field ${field} is placeholder-only`,
				);
			}
			if (stripped.length > DERIVATION_CHECKPOINT_LIMITS.maxListItemChars) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					`derivation checkpoint field ${field} entry exceeds ${DERIVATION_CHECKPOINT_LIMITS.maxListItemChars} chars`,
				);
			}
			values.push(stripped);
		}
	}
	if (values.length > DERIVATION_CHECKPOINT_LIMITS.maxListItems) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`derivation checkpoint field ${field} exceeds ${DERIVATION_CHECKPOINT_LIMITS.maxListItems} items`,
		);
	}
	return values;
}

function parseEvidenceRefs(raw: unknown): string[] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", "derivation checkpoint evidenceRefs must be an array");
	}
	if (raw.length > DERIVATION_CHECKPOINT_LIMITS.maxEvidenceRefs) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`derivation checkpoint evidenceRefs exceeds ${DERIVATION_CHECKPOINT_LIMITS.maxEvidenceRefs} entries`,
		);
	}
	const out: string[] = [];
	for (const item of raw) {
		if (isPlainRecord(item)) {
			const refRaw = item.ref ?? item.source ?? item.locator;
			if (typeof refRaw !== "string") {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					"derivation checkpoint evidenceRefs object requires ref, source, or locator",
				);
			}
			const parts = [refRaw.trim()];
			if (typeof item.locator === "string" && item.locator.trim().length > 0 && item.locator !== item.ref) {
				parts.push(`locator: ${item.locator.trim()}`);
			}
			if (typeof item.version === "string" && item.version.trim().length > 0) {
				parts.push(`version: ${item.version.trim()}`);
			}
			const combined = parts.join("; ");
			if (
				combined.length === 0 ||
				combined.length > DERIVATION_CHECKPOINT_LIMITS.maxEvidenceRefChars ||
				/[\u0000-\u001f\u007f]/.test(combined)
			) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					"derivation checkpoint evidenceRefs contains an invalid entry",
				);
			}
			out.push(combined);
			continue;
		}
		if (typeof item !== "string") {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"derivation checkpoint evidenceRefs entries must be strings or {ref|locator, locator?, version?} objects",
			);
		}
		const ref = item.trim();
		if (
			ref.length === 0 ||
			ref.length > DERIVATION_CHECKPOINT_LIMITS.maxEvidenceRefChars ||
			/[\u0000-\u001f\u007f]/.test(ref)
		) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"derivation checkpoint evidenceRefs contains an invalid entry",
			);
		}
		out.push(ref);
	}
	return out;
}

function parseSummary(raw: unknown): string {
	if (typeof raw !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", "derivation checkpoint summary must be a string");
	}
	if (raw.includes("\u0000")) {
		throw new WorkflowOperationError("INVALID_INPUT", "derivation checkpoint summary must not contain NUL");
	}
	const summary = raw.trim();
	if (summary.length === 0 || isPlaceholderText(summary)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"derivation checkpoint summary must be non-empty and non-placeholder",
		);
	}
	if (summary.length > DERIVATION_CHECKPOINT_LIMITS.maxSummaryChars) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`derivation checkpoint summary exceeds ${DERIVATION_CHECKPOINT_LIMITS.maxSummaryChars} chars`,
		);
	}
	return summary;
}

function checkpointPaths(phaseDirRelative: string): { targetPath: string; mirrorPath: string } {
	return {
		targetPath: `${phaseDirRelative}/${DERIVATION_CHECKPOINT_FILENAME}`,
		mirrorPath: `${phaseDirRelative}/work/${DERIVATION_CHECKPOINT_FILENAME}`,
	};
}

function computeCheckpointHash(unsigned: Record<string, unknown>): string {
	return computeDigest(unsigned);
}

function validateStoredRecord(
	raw: unknown,
	expectedNodeId: string,
	expectedPhaseId: string,
): DerivationCheckpointRecord {
	if (!isPlainRecord(raw)) {
		throw new WorkflowOperationError("STATE_CORRUPT", "DERIVATION-CHECKPOINT must be a JSON object");
	}
	for (const key of Object.keys(raw)) {
		if (!RECORD_KEYS.has(key)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `DERIVATION-CHECKPOINT contains unsupported field: ${key}`);
		}
	}
	const failRecord = (message: string): never => {
		throw new WorkflowOperationError("STATE_CORRUPT", `DERIVATION-CHECKPOINT failed validation: ${message}`);
	};
	if (raw.schemaVersion !== DERIVATION_CHECKPOINT_SCHEMA_VERSION) failRecord("schemaVersion is invalid");
	if (raw.kind !== "derivation-execute") failRecord("kind is invalid");
	if (typeof raw.nodeId !== "string" || raw.nodeId !== expectedNodeId)
		failRecord("nodeId does not match checkpoint path");
	if (raw.phaseId !== undefined && raw.phaseId !== expectedPhaseId)
		failRecord("phaseId does not match checkpoint path");
	if (typeof raw.planId !== "string" || !PLAN_ID_PATTERN.test(raw.planId)) failRecord("planId is invalid");
	if (
		typeof raw.planPath !== "string" ||
		raw.planPath.length === 0 ||
		raw.planPath.length > 500 ||
		raw.planPath.includes("\u0000")
	) {
		failRecord("planPath is invalid");
	}
	try {
		sanitizeRelativePath(raw.planPath as string);
	} catch {
		failRecord("planPath is not a safe relative path");
	}
	if (typeof raw.planHash !== "string" || !STATE_HASH_PATTERN.test(raw.planHash)) failRecord("planHash is invalid");
	if (typeof raw.baseStateHash !== "string" || !STATE_HASH_PATTERN.test(raw.baseStateHash)) {
		failRecord("baseStateHash is invalid");
	}
	if (raw.baseHash !== undefined && raw.baseHash !== raw.baseStateHash) {
		failRecord("baseHash does not match baseStateHash");
	}
	if (typeof raw.recordedAt !== "string" || !ISO_DATE_TIME_PATTERN.test(raw.recordedAt)) {
		failRecord("recordedAt is not an ISO date-time");
	}
	const outcomeRaw = typeof raw.outcome === "string" ? raw.outcome.trim().toLowerCase() : "";
	if (!(DERIVATION_EXECUTION_OUTCOMES as readonly string[]).includes(outcomeRaw)) failRecord("outcome is invalid");
	if (
		typeof raw.summary !== "string" ||
		raw.summary.length === 0 ||
		raw.summary.length > DERIVATION_CHECKPOINT_LIMITS.maxSummaryChars
	) {
		failRecord("summary is invalid");
	}
	if (typeof raw.summary === "string" && (raw.summary.includes("\u0000") || isPlaceholderText(raw.summary))) {
		failRecord("summary is invalid");
	}
	for (const key of ["hypotheses", "limits", "checkpoint", "evidenceRefs"] as const) {
		const value = raw[key];
		if (!Array.isArray(value)) failRecord(`${key} must be an array`);
		const list = value as unknown[];
		if (list.length > DERIVATION_CHECKPOINT_LIMITS.maxListItems) failRecord(`${key} exceeds item limit`);
		for (const item of list) {
			if (
				typeof item !== "string" ||
				item.length === 0 ||
				item.length > DERIVATION_CHECKPOINT_LIMITS.maxListItemChars ||
				/[\u0000-\u001f\u007f]/.test(item)
			) {
				failRecord(`${key} contains an invalid entry`);
			}
		}
	}
	const entryHash = raw.entryHash;
	const checkpointHash = raw.checkpointHash;
	for (const key of ["briefHash", "conventionsHash"] as const) {
		const value = raw[key];
		if (value !== undefined && value !== null && (typeof value !== "string" || !STATE_HASH_PATTERN.test(value))) {
			failRecord(`${key} is invalid`);
		}
	}
	if (typeof entryHash !== "string" || !STATE_HASH_PATTERN.test(entryHash)) failRecord("entryHash is invalid");
	if (typeof checkpointHash !== "string" || !STATE_HASH_PATTERN.test(checkpointHash)) {
		failRecord("checkpointHash is invalid");
	}
	if (entryHash !== checkpointHash) failRecord("entryHash/checkpointHash mismatch");
	const unsigned: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (key === "entryHash" || key === "checkpointHash") continue;
		unsigned[key] = value;
	}
	const computed = computeCheckpointHash(unsigned);
	if (computed !== entryHash || computed !== checkpointHash) {
		failRecord("checkpoint hash does not match checkpoint content (tampered)");
	}
	return {
		schemaVersion: DERIVATION_CHECKPOINT_SCHEMA_VERSION,
		kind: "derivation-execute",
		nodeId: raw.nodeId as string,
		phaseId: (raw.phaseId as string | undefined) ?? expectedPhaseId,
		planId: raw.planId as string,
		planPath: raw.planPath as string,
		planHash: raw.planHash as string,
		baseStateHash: raw.baseStateHash as string,
		baseHash: raw.baseStateHash as string,
		recordedAt: raw.recordedAt as string,
		outcome: outcomeRaw as DerivationExecutionOutcome,
		summary: raw.summary as string,
		hypotheses: [...(raw.hypotheses as string[])],
		limits: [...(raw.limits as string[])],
		checkpoint: [...(raw.checkpoint as string[])],
		evidenceRefs: [...(raw.evidenceRefs as string[])],
		...(raw.briefHash !== undefined ? { briefHash: raw.briefHash as string | null } : {}),
		...(raw.conventionsHash !== undefined ? { conventionsHash: raw.conventionsHash as string | null } : {}),
		entryHash: entryHash as string,
		checkpointHash: checkpointHash as string,
	};
}

interface ExistingCheckpoint {
	readonly exists: boolean;
	readonly content: string | null;
	readonly fileHash: string | null;
	readonly record: DerivationCheckpointRecord | null;
	readonly targetPath: string;
	readonly mirrorPath: string;
}

function parseStoredCheckpointContent(
	content: string,
	expectedNodeId: string,
	expectedPhaseId: string,
): DerivationCheckpointRecord {
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		throw new WorkflowOperationError("STATE_CORRUPT", "DERIVATION-CHECKPOINT is not valid JSON");
	}
	return validateStoredRecord(parsed, expectedNodeId, expectedPhaseId);
}

function inspectExistingCheckpoint(paths: StoragePaths, phaseId: string, phaseDirRelative: string): ExistingCheckpoint {
	const { targetPath, mirrorPath } = checkpointPaths(phaseDirRelative);
	const rootArtifact = inspectArtifact(paths, targetPath, DERIVATION_CHECKPOINT_LIMITS.maxBytes);
	const mirrorArtifact = inspectArtifact(paths, mirrorPath, DERIVATION_CHECKPOINT_LIMITS.maxBytes);
	if (rootArtifact.exists && mirrorArtifact.exists && rootArtifact.content !== mirrorArtifact.content) {
		throw new WorkflowOperationError(
			"STATE_CORRUPT",
			"DERIVATION-CHECKPOINT copies diverge (tampered/latest-only mismatch)",
		);
	}
	const chosen = rootArtifact.exists ? rootArtifact : mirrorArtifact.exists ? mirrorArtifact : null;
	if (!chosen || chosen.content === null) {
		return { exists: false, content: null, fileHash: null, record: null, targetPath, mirrorPath };
	}
	const record = parseStoredCheckpointContent(chosen.content, phaseId, phaseId);
	return {
		exists: true,
		content: chosen.content,
		fileHash: chosen.contentHash,
		record,
		targetPath,
		mirrorPath,
	};
}

interface ExecutionBaseline {
	readonly planId: string;
	readonly planPath: string;
	readonly planHash: string;
	readonly warnings: readonly string[];
}

function resolveExecutionBaseline(
	paths: StoragePaths,
	_loaded: ReturnType<typeof loadStateOrThrow>,
	node: WorkflowNode,
	payload: TaskRef = {},
): ExecutionBaseline {
	if (node.kind !== "derivation") {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			`derivation execution requires a derivation phase, got ${node.kind}`,
			{
				phaseId: node.id,
				expected: "derivation",
				actual: node.kind,
				reason: "node_kind_mismatch",
			},
		);
	}
	if (node.status === "accepted" || node.status === "archived") {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			`phase ${node.id} status ${node.status} does not allow derivation execution records`,
			{ phaseId: node.id, status: node.status, reason: "node_status_blocked" },
		);
	}
	const phaseDir = findPhaseDirectory(paths, node.id);
	if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${node.id}`);
	const warnings: string[] = [];
	const planApprovedByState = node.keyInfo.planState === "approved" || node.keyInfo.planState === "running";
	let approvedBrief: ReturnType<typeof readDerivationBrief> | null = null;
	try {
		const brief = readDerivationBrief(paths, node.id, payload);
		if (brief.exists && brief.validation?.valid && brief.validation.approvalStatus === "approved") {
			approvedBrief = brief;
		}
	} catch {
		// A corrupt brief does not disappear silently; if the approved state plan is
		// usable we still bind it, otherwise the error below fail-closes.
	}
	const currentPlan = resolveCurrentPlan(paths, node);
	if (planApprovedByState && currentPlan?.exists && hasFormalReceipt(paths, node)) return approvedScope(paths, node);
	if (approvedBrief && approvedBrief.content !== null) {
		const planId =
			approvedBrief.record?.planId ??
			(node.keyInfo.currentPlan !== null ? node.keyInfo.currentPlan : `${node.id}-01`);
		if (!PLAN_ID_PATTERN.test(planId)) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `invalid planId for derivation brief: ${planId}`);
		}
		warnings.push(`execution bound to approved PHYSICS-BRIEF ${approvedBrief.targetPath}`);
		return {
			planId,
			planPath: approvedBrief.targetPath,
			planHash: hashText(approvedBrief.content),
			warnings,
		};
	}
	if (!planApprovedByState) {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			`derivation phase ${node.id} requires an approved PLAN or PHYSICS-BRIEF before checkpoints (planState ${node.keyInfo.planState})`,
			{ phaseId: node.id, planState: node.keyInfo.planState, reason: "plan_not_approved" },
		);
	}
	throw new WorkflowOperationError("SCHEMA_INVALID", `derivation phase ${node.id} approved PLAN file is missing`, {
		phaseId: node.id,
		planState: node.keyInfo.planState,
		reason: "plan_missing",
	});
}

function buildCheckpointPreview(
	paths: StoragePaths,
	payload: PlainRecord,
	clock: ClockPort,
): DerivationCheckpointPreview {
	const phaseId = payload.phaseId;
	if (typeof phaseId !== "string" || phaseId.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "derivation.checkpoint requires phaseId");
	}
	const loaded = loadStateOrThrow(paths);
	const node = findNode(loaded.state, phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
	const phaseDir = findPhaseDirectory(paths, phaseId);
	if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${phaseId}`);
	const root = materialRoot(paths, node, phaseDir.relativePath, payload, true);
	const baseline = resolveExecutionBaseline(paths, loaded, node, payload);
	const existing = inspectExistingCheckpoint(paths, phaseId, root);
	const outcomeRaw =
		payload.outcome !== undefined
			? payload.outcome
			: isPlainRecord(payload.result)
				? payload.result.outcome
				: undefined;
	const outcome = parseOutcome(outcomeRaw);
	const summary = parseSummary(payload.summary);
	const brief = (() => {
		try {
			return readDerivationBrief(paths, phaseId, payload);
		} catch {
			return null;
		}
	})();
	const hypothesesRaw =
		payload.assumptions !== undefined
			? payload.assumptions
			: payload.steps !== undefined
				? payload.steps
				: (brief?.validation?.fields?.assumptions ?? []);
	const hypotheses = parseTextList(hypothesesRaw, "hypotheses");
	const limitsRaw = payload.limits !== undefined ? payload.limits : (brief?.validation?.fields?.conventions ?? []);
	const limits = parseTextList(limitsRaw, "limits");
	let checkpointItems: string[] = [];
	if (payload.checked !== undefined) checkpointItems = parseTextList(payload.checked, "checkpoint");
	else if (payload.steps !== undefined) checkpointItems = parseTextList(payload.steps, "checkpoint");
	else if (payload.next !== undefined) checkpointItems = parseTextList(payload.next, "checkpoint");
	else if (payload.open !== undefined) checkpointItems = parseTextList(payload.open, "checkpoint");
	if (checkpointItems.length === 0) checkpointItems = [summary];
	const evidenceRefs = parseEvidenceRefs(payload.evidenceRefs);
	const { targetPath, mirrorPath } = checkpointPaths(root);
	const now = loaded.state.updatedAt;
	void clock;
	const currentHashes = currentDerivationHashes(paths, node, loaded.stateHash, payload);
	const unsigned: Record<string, unknown> = {
		schemaVersion: DERIVATION_CHECKPOINT_SCHEMA_VERSION,
		kind: "derivation-execute",
		nodeId: node.id,
		phaseId: node.id,
		planId: baseline.planId,
		planPath: baseline.planPath,
		planHash: baseline.planHash,
		briefHash: currentHashes.briefHash,
		conventionsHash: currentHashes.conventionsHash,
		baseStateHash: loaded.stateHash,
		baseHash: loaded.stateHash,
		recordedAt: now,
		outcome,
		summary,
		hypotheses,
		limits,
		checkpoint: checkpointItems,
		evidenceRefs,
	};
	const entryHash = computeCheckpointHash(unsigned);
	const record: DerivationCheckpointRecord = {
		...(unsigned as unknown as Omit<DerivationCheckpointRecord, "entryHash" | "checkpointHash">),
		entryHash,
		checkpointHash: entryHash,
	};
	const content = formatArtifactJson(record);
	const warnings = [...baseline.warnings];
	let existingStaleReasons: DerivationStaleReason[] = [];
	if (existing.exists) {
		warnings.push(
			`overwriting latest-only DERIVATION-CHECKPOINT (${existing.record?.entryHash ?? "unknown"}) with backup`,
		);
		if (existing.record) {
			existingStaleReasons = staleReasonsForCheckpoint(paths, node, loaded.stateHash, existing.record, payload);
			if (existingStaleReasons.length > 0) {
				warnings.push(
					`previous checkpoint is stale (${existingStaleReasons.join(", ")}); replacing after confirmation`,
				);
			}
		}
	} else {
		warnings.push(`${targetPath} does not exist; apply will create it after confirmation`);
	}
	const changed = existing.content !== content;
	const previewDigest = computeDigest({
		targetPath: targetPath,
		op: "derivation.checkpoint.preview-v1",
		phaseId: node.id,
		planId: baseline.planId,
		planPath: baseline.planPath,
		planHash: baseline.planHash,
		baseStateHash: loaded.stateHash,
		entryHash,
		existingHash: existing.fileHash,
	});
	return {
		previewDigest,
		baseStateHash: loaded.stateHash,
		phaseId: node.id,
		nodeId: node.id,
		targetPath,
		mirrorPath,
		planId: baseline.planId,
		planPath: baseline.planPath,
		planHash: baseline.planHash,
		briefHash: currentHashes.briefHash,
		conventionsHash: currentHashes.conventionsHash,
		staleReasons: existingStaleReasons,
		outcome,
		summary,
		hypotheses,
		limits,
		checkpoint: checkpointItems,
		evidenceRefs,
		entryHash,
		checkpointHash: entryHash,
		record,
		content,
		exists: existing.exists,
		changed,
		changeSummary: `${existing.exists ? "Replace latest" : "Create"} DERIVATION-CHECKPOINT (${outcome}) for phase ${node.id} at ${targetPath}`,
		warnings,
	};
}

export function previewDerivationCheckpoint(
	projectRoot: string,
	payload: Record<string, unknown>,
	options: { readonly clock?: ClockPort } = {},
): WorkflowResult<DerivationCheckpointPreview> {
	try {
		const paths = resolveStoragePaths(projectRoot);
		const clock = options.clock ?? createDefaultClock();
		return okRead(buildCheckpointPreview(paths, payload, clock));
	} catch (error) {
		return failFromError(error);
	}
}

export async function applyDerivationCheckpoint(
	projectRoot: string,
	payload: Record<string, unknown>,
	confirm: ConfirmBinding,
	actor: WorkflowActor,
	options: { readonly clock?: ClockPort } = {},
): Promise<WorkflowResult<Record<string, unknown>>> {
	const clock = options.clock ?? createDefaultClock();
	try {
		if (actor.kind === "ai") {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"derivation checkpoint apply requires a user or owner actor; ai is not allowed",
			);
		}
		const paths = resolveStoragePaths(projectRoot);
		const preview = buildCheckpointPreview(paths, payload, clock);
		const phaseDir = findPhaseDirectory(paths, preview.phaseId);
		if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found: ${preview.phaseId}`);
		const writeResult = await applyArtifactWrites({
			paths,
			clock,
			op: "derivation.checkpoint",
			baseStateHash: preview.baseStateHash,
			confirm,
			previewDigest: preview.previewDigest,
			recheckPreview: () => {
				const fresh = buildCheckpointPreview(paths, payload, clock);
				return { previewDigest: fresh.previewDigest, baseStateHash: fresh.baseStateHash };
			},
			writes: [
				{ relativePath: preview.targetPath, content: preview.content },
				{ relativePath: preview.mirrorPath, content: preview.content },
			],
			createDirs: [
				preview.targetPath.slice(0, preview.targetPath.lastIndexOf("/")),
				preview.mirrorPath.slice(0, preview.mirrorPath.lastIndexOf("/")),
			],
		});
		if (!writeResult.ok) return writeResult;
		return {
			ok: true,
			outcome: "committed",
			data: {
				phaseId: preview.phaseId,
				nodeId: preview.nodeId,
				targetPath: preview.targetPath,
				mirrorPath: preview.mirrorPath,
				planId: preview.planId,
				planPath: preview.planPath,
				planHash: preview.planHash,
				briefHash: preview.briefHash,
				conventionsHash: preview.conventionsHash,
				staleReasons: [],
				replacedStaleReasons: preview.staleReasons,
				baseStateHash: preview.baseStateHash,
				outcome: preview.outcome,
				summary: preview.summary,
				entryHash: preview.entryHash,
				checkpointHash: preview.checkpointHash,
				record: preview.record,
				changed: writeResult.data.changed,
				written: writeResult.data.written,
				readbackVerified: writeResult.data.readbackVerified,
				...(writeResult.data.backupRef ? { backupRef: writeResult.data.backupRef } : {}),
				warnings: preview.warnings,
			},
		};
	} catch (error) {
		return failFromError(error);
	}
}

function staleReasonsForCheckpoint(
	paths: StoragePaths,
	node: WorkflowNode,
	stateHash: string,
	record: DerivationCheckpointRecord,
	payload: TaskRef = {},
): DerivationStaleReason[] {
	const recorded: {
		stateHash?: string | null;
		briefHash?: string | null;
		conventionsHash?: string | null;
		planPath?: string | null;
		planHash?: string | null;
	} = {
		stateHash: record.baseStateHash,
		planPath: record.planPath,
		planHash: record.planHash,
	};
	if (record.briefHash !== undefined) recorded.briefHash = record.briefHash;
	if (record.conventionsHash !== undefined) recorded.conventionsHash = record.conventionsHash;
	return computeDerivationStaleReasons(paths, node, stateHash, recorded, payload).staleReasons;
}

export function readDerivationCheckpointState(
	paths: StoragePaths,
	phaseId: string,
	payload: TaskRef = {},
): DerivationCheckpointReadResult {
	const loaded = loadStateOrThrow(paths);
	const node = findNode(loaded.state, phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
	const phaseDir = findPhaseDirectory(paths, phaseId);
	if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${phaseId}`);
	const existing = inspectExistingCheckpoint(
		paths,
		phaseId,
		materialRoot(paths, node, phaseDir.relativePath, payload),
	);
	const warnings: string[] = [];
	const currentHashes = currentDerivationHashes(paths, node, loaded.stateHash, payload);
	if (!existing.exists || existing.record === null) {
		warnings.push(`${existing.targetPath} does not exist`);
		return {
			exists: false,
			targetPath: existing.targetPath,
			mirrorPath: existing.mirrorPath,
			phaseId: node.id,
			nodeId: node.id,
			checkpoint: null,
			checkpointHash: null,
			entryHash: null,
			fileHash: null,
			currentStateHash: loaded.stateHash,
			stale: false,
			staleReasons: [],
			hashes: { briefHash: null, conventionsHash: null, planPath: "", planHash: "" },
			currentHashes,
			warnings,
		};
	}
	const staleReasons = staleReasonsForCheckpoint(paths, node, loaded.stateHash, existing.record, payload);
	const stale = staleReasons.length > 0;
	if (stale) {
		warnings.push(`DERIVATION-CHECKPOINT is stale: ${staleReasons.join(", ")}`);
	}
	return {
		exists: true,
		targetPath: existing.targetPath,
		mirrorPath: existing.mirrorPath,
		phaseId: node.id,
		nodeId: node.id,
		checkpoint: existing.record,
		checkpointHash: existing.record.checkpointHash,
		entryHash: existing.record.entryHash,
		fileHash: existing.fileHash,
		currentStateHash: loaded.stateHash,
		stale,
		staleReasons,
		hashes: {
			briefHash: existing.record.briefHash ?? null,
			conventionsHash: existing.record.conventionsHash ?? null,
			planPath: existing.record.planPath,
			planHash: existing.record.planHash,
		},
		currentHashes,
		warnings,
	};
}
