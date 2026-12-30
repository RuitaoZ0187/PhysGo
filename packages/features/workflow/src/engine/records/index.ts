import { archivedResults } from "../archive/memory.ts";
// Structured records (P0): results/negative results, claim-source records,
// checkpoints and phase discussion entries. Content lives in project content
// files; state keeps only bounded summaries/pointers. No second DB/WAL.

import { createHash } from "node:crypto";
import { join } from "node:path";
import {
	type ClockPort,
	type ConfirmBinding,
	type WorkflowActor,
	WorkflowOperationError,
	type WorkflowResult,
} from "../contracts/ports.ts";
import type { ActiveDecision, NodeResult, PgStateV1, WorkflowNode } from "../contracts/state.ts";
import { PG_STATE_LIMITS, RELATIVE_PATH_PATTERN, RESULT_ID_PATTERN, RESULT_REF_PATTERN } from "../contracts/state.ts";
import {
	appendDiscussionContent,
	DISCUSSION_STATUSES,
	type DiscussionStatus,
	discussionRelativePath,
	queryDiscussionContent,
	verifyDiscussionRawPointer,
} from "../discussions/index.ts";
import { existsSync, lstatSync, readdirSync, readFileSync } from "../files.ts";
import {
	CLAIM_ID_PATTERN,
	claimDepthIsInsufficientForVerdict,
	claimVerdictRequiresEvidence,
	normalizeClaimDepthValue,
} from "../helpers/citation.ts";
import { type FileWriteSpec, finishApplyWithState, type PreviewBase } from "../op-helpers.ts";

import { findNode, findPhaseDirectory } from "../phase/index.ts";

import { failFromError, okCommitted, okRead } from "../result.ts";

import {
	appendRecentActivity,
	computeDigest,
	createDefaultClock,
	loadStateOrThrow,
	withUpdatedAt,
} from "../state/owner.ts";

import { validatePgStateV1 } from "../state/validate.ts";

import { readProjectFile, resolveStoragePaths, type StoragePaths } from "../storage/index.ts";

import { normalizeResultDirection, RESULT_OUTCOMES, type ResultOutcome, type ResultRecordKind } from "./rules.ts";

import { assessRecordEvidence, type EvidenceAssessment, requireMachineCheckedEvidence } from "./verification.ts";

export const RESULT_RECORD_SCHEMA_VERSION = "pg-record-1" as const;

export const RECORD_VERIFIED_VALUES = ["unverified", "machine-checked"] as const;

export type RecordVerified = (typeof RECORD_VERIFIED_VALUES)[number];

export const CLAIM_SOURCE_VERDICTS = ["supported", "contradicted", "insufficient", "ambiguous"] as const;

export type ClaimSourceVerdict = (typeof CLAIM_SOURCE_VERDICTS)[number];

export const RECORD_OUTCOMES = RESULT_OUTCOMES;

export type RecordOutcome = ResultOutcome;

export type StoredResultOutcome = ResultOutcome | "unrecorded";

export interface ResultRecord {
	readonly schemaVersion: typeof RESULT_RECORD_SCHEMA_VERSION;
	readonly id: string;
	readonly kind: ResultRecordKind;
	/** "unrecorded" is the read-only legacy display for records missing outcome. */
	readonly outcome: StoredResultOutcome;
	readonly description: string;
	readonly equation: string | null;
	readonly units: string | null;
	readonly validity: string | null;
	readonly phase: string;
	readonly planId: string | null;
	readonly verified: RecordVerified;
	readonly verifiedNote: string | null;
	readonly evidenceRefs: readonly string[];
	readonly createdAt: string;
	readonly updatedAt: string;
}

export interface ClaimSourceRecord {
	readonly schemaVersion: typeof RESULT_RECORD_SCHEMA_VERSION;
	readonly claimId: string;
	/** Optional shared proposition key aggregating independent source judgments (SEM-3). */
	readonly statementId?: string;
	/** Original free-text claim statement (S1: must not be lost when claimId is supplied). */
	readonly claim: string | null;
	readonly phaseId: string;
	readonly verdict: ClaimSourceVerdict;
	readonly locator: string;
	readonly source: string;
	readonly version?: string;
	readonly sourceKind?: string;
	readonly readDepth?: string;
	readonly quote?: string;
	readonly context?: string;
	readonly retrievedAt?: string;
	readonly contentHash?: string;
	readonly supersedes?: string;
	readonly notes: string | null;
	readonly notesAreNotEvidence: true;
	readonly refs: readonly string[];
	readonly createdAt: string;
	readonly updatedAt: string;
}

export interface ResultRecordInput {
	readonly type: "result" | "negative";
	readonly phaseId: string;
	readonly description: string;
	readonly planId?: string;
	readonly outcome?: string;
	readonly equation?: string;
	readonly units?: string;
	readonly validity?: string;
	readonly verified?: string;
	readonly verifiedNote?: string;
	readonly evidenceRefs?: readonly string[];
	readonly select?: boolean;
}

export interface ClaimSourceInput {
	readonly type: "claim-source";
	readonly phaseId: string;
	readonly claimId?: string;
	readonly statementId?: string;
	readonly claim?: string;
	readonly verdict: string;
	readonly locator: string;
	readonly source?: string;
	readonly version?: string;
	readonly sourceKind?: string;
	readonly readDepth?: string;
	readonly quote?: string;
	readonly context?: string;
	readonly retrievedAt?: string;
	readonly contentHash?: string;
	readonly supersedes?: string;
	readonly notes?: string;
	readonly refs?: readonly string[];
	readonly evidenceRefs?: readonly string[];
}

export interface CheckpointInput {
	readonly type: "checkpoint";
	readonly phaseId: string;
	readonly planId?: string;
	readonly summary: string;
	readonly assumptions?: readonly string[];
	readonly open?: readonly string[];
	readonly done?: readonly string[];
	readonly next?: readonly string[];
	readonly evidenceRefs?: readonly string[];
}

export interface DiscussionRecordInput {
	readonly type: "discussion";
	readonly phaseId: string;
	readonly kind: string;
	readonly status: string;
	readonly summary: string;
	readonly refs?: readonly string[];
	readonly supersedes?: string;
	readonly reopens?: string;
	readonly raw?: string;
	readonly reason?: string;
	readonly scope?: string;
	readonly reconsiderIf?: string;
	readonly evidenceRefs?: readonly string[];
}

export type RecordInput = ResultRecordInput | ClaimSourceInput | CheckpointInput | DiscussionRecordInput;

export interface RecordPreview extends PreviewBase {
	readonly recordType: RecordInput["type"];
	readonly phaseId: string;
	readonly targetPath: string | null;
	readonly recordId: string | null;
	readonly changed: boolean;
	readonly upcomingState: PgStateV1;
	readonly fileWrites: readonly FileWriteSpec[];
	readonly createDirs?: readonly string[];
}

export interface RecordApplyResult {
	readonly recordType: RecordInput["type"];
	readonly phaseId: string;
	readonly recordId: string | null;
	readonly targetPath: string | null;
	readonly stateHash: string;
	readonly changed: boolean;
	readonly backupRef?: string;
}

function hashText(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function text(value: unknown, name: string, max: number, required = false): string | null {
	if (value === undefined || value === null) {
		if (required) throw new WorkflowOperationError("INVALID_INPUT", `${name} is required`);
		return null;
	}
	if (typeof value !== "string") throw new WorkflowOperationError("INVALID_INPUT", `${name} must be a string`);
	if (value.includes("\u0000")) throw new WorkflowOperationError("INVALID_INPUT", `${name} contains NUL`);
	const trimmed = value.trim();
	if (required && trimmed.length === 0) throw new WorkflowOperationError("INVALID_INPUT", `${name} must be non-empty`);
	if (value.length > max) throw new WorkflowOperationError("INVALID_INPUT", `${name} exceeds ${max} chars`);
	return trimmed.length === 0 ? null : value;
}

function validateRefs(refs: unknown, name = "evidenceRefs"): readonly string[] {
	if (refs === undefined) return [];
	if (!Array.isArray(refs)) throw new WorkflowOperationError("INVALID_INPUT", `${name} must be an array`);
	if (refs.length > 64) throw new WorkflowOperationError("INVALID_INPUT", `${name} exceeds 64 items`);
	const result: string[] = [];
	for (const item of refs) {
		if (
			typeof item !== "string" ||
			item.length === 0 ||
			item.length > 500 ||
			item.includes("\u0000") ||
			item.includes("\n")
		) {
			throw new WorkflowOperationError("INVALID_INPUT", `invalid ${name} entry`);
		}
		const isUrl = /^https?:\/\//.test(item);
		const isResultRef = /^[0-9]+(?:\.[0-9]+)*:R[0-9]+$/.test(item);
		if (!isUrl && !isResultRef && !RELATIVE_PATH_PATTERN.test(item)) {
			throw new WorkflowOperationError("PATH_DENIED", `unsafe ${name} entry: ${item}`);
		}
		result.push(item);
	}
	return result;
}

function resolvePhase(
	paths: StoragePaths,
	state: PgStateV1,
	phaseId: unknown,
): { node: WorkflowNode; phaseDir: ReturnType<typeof findPhaseDirectory> } {
	if (typeof phaseId !== "string" || phaseId.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "phaseId is required");
	}
	const node = findNode(state, phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
	if (node.status === "archived") {
		throw new WorkflowOperationError(
			"CONFLICT",
			`phase ${phaseId} is archived (read-only); restore the archive package before recording`,
		);
	}
	const phaseDir = findPhaseDirectory(paths, phaseId);
	if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found: ${phaseId}`);
	return { node, phaseDir };
}

function validateStateOrThrow(state: PgStateV1, message: string): void {
	const validation = validatePgStateV1(state);
	if (!validation.ok) {
		throw new WorkflowOperationError("SCHEMA_INVALID", message, { errors: validation.errors });
	}
}

function allocateResultId(paths: StoragePaths, state: PgStateV1): string {
	let max = 0;
	const mirror = join(paths.projectRoot, "STATE.md");
	if (existsSync(mirror))
		for (const id of archivedResults(readFileSync(mirror, "utf8")))
			max = Math.max(max, Number(/:R(\d+)$/.exec(id)?.[1] ?? 0));
	const recordsDir = join(paths.projectRoot, "records");
	if (existsSync(recordsDir) && lstatSync(recordsDir).isDirectory()) {
		for (const name of readdirSync(recordsDir)) {
			const match = /^R([1-9][0-9]*)\.json$/.exec(name);
			if (match) max = Math.max(max, Number(match[1]));
		}
	}
	for (const node of state.workflow.nodes) {
		for (const result of node.results) {
			const match = /^R([1-9][0-9]*)$/.exec(result.id);
			if (match) max = Math.max(max, Number(match[1]));
		}
	}
	for (const selected of state.currentSynthesis.selectedResults) {
		const match = /^R([1-9][0-9]*)$/.exec(selected.resultId);
		if (match) max = Math.max(max, Number(match[1]));
	}
	return `R${max + 1}`;
}

export function resultRecordRelativePath(id: string): string {
	if (!RESULT_ID_PATTERN.test(id)) throw new WorkflowOperationError("INVALID_INPUT", `invalid result id: ${id}`);
	return `records/${id}.json`;
}

export function claimSourceRelativePath(claimId: string): string {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(claimId)) {
		throw new WorkflowOperationError("INVALID_INPUT", "claimId must be safe ascii identifier");
	}
	return `records/claim-sources/${claimId}.json`;
}

/** Parse a stored result record. Missing outcome is a read-only legacy display;
 *  an explicit unknown/corrupt enum is a hard schema error (never positive). */
export function parseResultRecord(
	raw: unknown,
	path: string,
): { readonly record: ResultRecord; readonly warnings: readonly string[] } {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `invalid result record: ${path}`);
	}
	const obj = raw as Record<string, unknown>;
	if (obj.schemaVersion !== RESULT_RECORD_SCHEMA_VERSION) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `result record schemaVersion invalid: ${path}`);
	}
	if (typeof obj.id !== "string" || !RESULT_ID_PATTERN.test(obj.id)) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `result record id invalid: ${path}`);
	}
	if (obj.kind !== "result" && obj.kind !== "negative") {
		throw new WorkflowOperationError("SCHEMA_INVALID", `result record kind invalid: ${path}`);
	}
	if (typeof obj.description !== "string" || obj.description.trim().length === 0) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `result record description invalid: ${path}`);
	}
	if (typeof obj.phase !== "string" || obj.phase.length === 0) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `result record phase invalid: ${path}`);
	}
	if (!(RECORD_VERIFIED_VALUES as readonly string[]).includes(String(obj.verified))) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `result record verified invalid: ${path}`);
	}
	const refs = validateRefs(obj.evidenceRefs);
	const warnings: string[] = [];
	let outcome: StoredResultOutcome;
	if (obj.outcome === undefined || obj.outcome === null) {
		outcome = "unrecorded";
		warnings.push(
			`result record ${obj.id} (${path}) has no outcome field (legacy); shown as unrecorded/uncertain, file not rewritten`,
		);
	} else if (typeof obj.outcome === "string" && (RECORD_OUTCOMES as readonly string[]).includes(obj.outcome)) {
		outcome = obj.outcome as RecordOutcome;
	} else {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			`result record ${path}: outcome field invalid (${JSON.stringify(obj.outcome)}); expected ${RECORD_OUTCOMES.join("|")}`,
		);
	}
	return {
		warnings,
		record: {
			schemaVersion: RESULT_RECORD_SCHEMA_VERSION,
			id: obj.id,
			kind: obj.kind,
			outcome,
			description: obj.description,
			equation: typeof obj.equation === "string" ? obj.equation : null,
			units: typeof obj.units === "string" ? obj.units : null,
			validity: typeof obj.validity === "string" ? obj.validity : null,
			phase: obj.phase,
			planId: typeof obj.planId === "string" ? obj.planId : null,
			verified: obj.verified as RecordVerified,
			verifiedNote: typeof obj.verifiedNote === "string" ? obj.verifiedNote : null,
			evidenceRefs: refs,
			createdAt: typeof obj.createdAt === "string" ? obj.createdAt : "",
			updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : "",
		},
	};
}

export function listResultRecords(paths: StoragePaths): WorkflowResult<readonly ResultRecord[]> {
	try {
		const dir = join(paths.projectRoot, "records");
		if (!existsSync(dir)) return okRead([]);
		const stat = lstatSync(dir);
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			throw new WorkflowOperationError("PATH_DENIED", "records must be a real directory");
		}
		const records: ResultRecord[] = [];
		const warnings: string[] = [];
		for (const name of readdirSync(dir).sort()) {
			if (!/^R[1-9][0-9]*\.json$/.test(name)) continue;
			const full = join(dir, name);
			const link = lstatSync(full);
			if (link.isSymbolicLink() || !link.isFile()) {
				throw new WorkflowOperationError("PATH_DENIED", `record must be a regular file: records/${name}`);
			}
			const parsed = parseResultRecord(JSON.parse(readFileSync(full, "utf8")), `records/${name}`);
			records.push(parsed.record);
			warnings.push(...parsed.warnings);
		}
		records.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
		return okRead(records, warnings);
	} catch (error) {
		return failFromError(error);
	}
}

export function searchResultRecords(records: readonly ResultRecord[], query: string): readonly ResultRecord[] {
	const needle = query.trim().toLowerCase();
	if (needle.length === 0) return records;
	return records.filter((record) =>
		[
			record.id,
			record.description,
			record.equation ?? "",
			record.units ?? "",
			record.validity ?? "",
			record.phase,
			...record.evidenceRefs,
		]
			.join(" ")
			.toLowerCase()
			.includes(needle),
	);
}

function collectProtectedResultIds(state: PgStateV1, nodeId: string): Set<string> {
	const ids = new Set<string>();
	const prefix = `${nodeId}:`;
	const resultPathRe = /^records\/(R[1-9][0-9]*)\.json$/;
	const visitResultRefs = (value: unknown): void => {
		if (typeof value === "string") {
			if (value.startsWith(prefix) && RESULT_REF_PATTERN.test(value)) ids.add(value.slice(prefix.length));
			return;
		}
		if (Array.isArray(value)) {
			for (const item of value) visitResultRefs(item);
			return;
		}
		if (typeof value === "object" && value !== null) {
			for (const nested of Object.values(value as Record<string, unknown>)) visitResultRefs(nested);
		}
	};
	visitResultRefs(state);
	for (const selected of state.currentSynthesis.selectedResults) {
		if (selected.nodeId === nodeId) ids.add(selected.resultId);
	}
	// Also protect result pointers referenced by record-file paths in synthesis notes,
	// method/code/data refs, node evidenceRefs, decisions and activity (never node.results'
	// own self-refs, which would otherwise make every pointer permanently protected).
	const visitPathRefs = (value: unknown): void => {
		if (typeof value === "string") {
			const match = resultPathRe.exec(value);
			if (match) ids.add(match[1]);
			return;
		}
		if (Array.isArray(value)) {
			for (const item of value) visitPathRefs(item);
			return;
		}
		if (typeof value === "object" && value !== null) {
			for (const nested of Object.values(value as Record<string, unknown>)) visitPathRefs(nested);
		}
	};
	const synth = state.currentSynthesis;
	for (const section of [synth.method, synth.code, synth.data]) visitPathRefs(section.refs);
	for (const decision of synth.activeDecisions) visitPathRefs(decision.refs);
	for (const note of [...synth.limitsAndOpen, ...synth.negativeResults]) visitPathRefs(note.refs);
	for (const node of state.workflow.nodes) {
		visitPathRefs(node.evidenceRefs);
		visitPathRefs(node.artifacts.map((artifact) => artifact.path));
		// Cross-result path references in node.results[].refs protect other result pointers;
		// a result's own records/R#.json self-ref must not make itself permanently protected.
		for (const result of node.results) {
			for (const ref of result.refs) {
				const match = resultPathRe.exec(ref);
				if (match && match[1] !== result.id) ids.add(match[1]);
			}
		}
	}
	for (const entry of state.recentActivity) visitPathRefs(entry.ref);
	for (const reminder of state.humanReminders) {
		visitPathRefs(reminder.targetRef);
		visitPathRefs(reminder.aiResponse?.refs);
	}
	return ids;
}

function evidencePreviewBinding(assessment: EvidenceAssessment): Record<string, unknown> {
	return {
		status: assessment.status,
		detail: assessment.detail,
		warnings: [...assessment.warnings],
		checks: assessment.checks.map((check) => ({
			ref: check.ref,
			status: check.status,
			detail: check.detail,
			...(check.scope !== undefined ? { scope: check.scope } : {}),
			...(check.method !== undefined ? { method: check.method } : {}),
			...(check.verdict !== undefined ? { verdict: check.verdict } : {}),
			...(check.objectRef !== undefined ? { objectRef: check.objectRef } : {}),
			...(check.objectVersion !== undefined ? { objectVersion: check.objectVersion } : {}),
			...(check.contentHash !== undefined ? { contentHash: check.contentHash } : {}),
		})),
	};
}

function formatEvidencePreview(assessment: EvidenceAssessment): string {
	const checks = assessment.checks.map((check) => {
		const fields = [`ref=${check.ref}`, `status=${check.status}`];
		if (check.verdict !== undefined) fields.push(`verdict=${check.verdict}`);
		if (check.scope !== undefined) fields.push(`scope=${check.scope}`);
		if (check.method !== undefined) fields.push(`method=${check.method}`);
		if (check.objectRef !== undefined) fields.push(`object=${check.objectRef}`);
		if (check.objectVersion !== undefined) fields.push(`version=${check.objectVersion}`);
		if (check.contentHash !== undefined) fields.push(`contentHash=${check.contentHash}`);
		return fields.join("; ");
	});
	return `\nEvidence basis: ${assessment.status}: ${assessment.detail}${
		checks.length > 0 ? `\nChecks: ${checks.join(" | ")}` : ""
	}`;
}

function buildResultPreview(
	paths: StoragePaths,
	state: PgStateV1,
	baseStateHash: string,
	input: ResultRecordInput,
	clock: ClockPort,
): RecordPreview {
	const { node, phaseDir } = resolvePhase(paths, state, input.phaseId);
	const description = text(input.description, "description", 2000, true) ?? "";
	const equation = text(input.equation, "equation", 2000);
	const units = text(input.units, "units", 500);
	const validity = text(input.validity, "validity", 2000);
	const planId = text(input.planId, "planId", 64);
	const direction = normalizeResultDirection(input.type, input.outcome);
	const { kind, outcome } = direction;
	const verifiedNote = text(input.verifiedNote, "verifiedNote", 1000);
	const verifiedRaw = input.verified ?? "unverified";
	if (!(RECORD_VERIFIED_VALUES as readonly string[]).includes(verifiedRaw)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`verified status must be one of ${RECORD_VERIFIED_VALUES.join("|")} (user acceptance/independent review cannot be self-declared here)`,
		);
	}
	const verified = verifiedRaw as RecordVerified;
	const evidenceRefs = validateRefs(input.evidenceRefs);
	let evidenceBinding: Record<string, unknown> | null = null;
	let evidenceSummary = "";
	if (verified === "machine-checked") {
		const assessment = assessRecordEvidence(paths, { verified, evidenceRefs });
		requireMachineCheckedEvidence(assessment);
		evidenceBinding = evidencePreviewBinding(assessment);
		evidenceSummary = formatEvidencePreview(assessment);
	}
	const id = allocateResultId(paths, state);
	const relativePath = resultRecordRelativePath(id);
	const now = clock.now();
	const record: ResultRecord = {
		schemaVersion: RESULT_RECORD_SCHEMA_VERSION,
		id,
		kind,
		outcome,
		description,
		equation,
		units,
		validity,
		phase: node.id,
		planId,
		verified,
		verifiedNote,
		evidenceRefs,
		createdAt: now,
		updatedAt: now,
	};
	const recordText = `${JSON.stringify(record, null, 2)}\n`;
	const resultRef: NodeResult = {
		id,
		summary: description.slice(0, PG_STATE_LIMITS.resultSummaryLength),
		status: "provisional",
		refs: [relativePath],
	};
	const protectedIds = collectProtectedResultIds(state, node.id);
	const selectedNext = [...state.currentSynthesis.selectedResults];
	if (input.select === true && !selectedNext.some((item) => item.nodeId === node.id && item.resultId === id)) {
		if (selectedNext.length >= PG_STATE_LIMITS.selectedResults) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`cannot select result ${node.id}:${id}: currentSynthesis.selectedResults limit (${PG_STATE_LIMITS.selectedResults}) is full; Full v2 provides no in-place deselect/clear operation. Supported recovery: remove this phase to recoverable trash via maintain phase_remove and continue in a new/restored phase (existing selections were not dropped; zero writes); a dedicated selection-management operation requires explicit contract change/approval.`,
			);
		}
		selectedNext.push({ nodeId: node.id, resultId: id });
		protectedIds.add(id);
	}
	const allResults: readonly NodeResult[] = [...node.results.filter((item) => item.id !== id), resultRef];
	let keptResults: readonly NodeResult[];
	if (allResults.length <= PG_STATE_LIMITS.resultsPerNode) {
		keptResults = allResults;
	} else {
		const mandatoryIds = new Set(protectedIds);
		mandatoryIds.add(id);
		const mandatoryResults = allResults.filter((item) => mandatoryIds.has(item.id));
		if (mandatoryResults.length > PG_STATE_LIMITS.resultsPerNode) {
			const ids = mandatoryResults.map((item) => item.id).join(", ");
			throw new WorkflowOperationError(
				"CONFLICT",
				`cannot add result ${node.id}:${id}: phase ${node.id} results pointer limit (${PG_STATE_LIMITS.resultsPerNode}) is full of referenced/selected results [${ids}]; Full v2 has no in-place clear for selectedResults or append-only synthesis/evidence references. Supported recovery: replace synthesis method/code/data refs via save where only those protect pointers, or remove this phase to recoverable trash via maintain phase_remove and continue in a new/restored phase; no referenced/selected pointer was dropped; zero writes; a dedicated pointer/selection-management operation requires explicit contract change/approval.`,
			);
		}
		const remaining = PG_STATE_LIMITS.resultsPerNode - mandatoryResults.length;
		const mandatorySet = new Set(mandatoryResults.map((item) => item.id));
		const optional = allResults.filter((item) => !mandatorySet.has(item.id));
		const keepUnprotected = remaining > 0 ? optional.slice(-remaining) : [];
		const keepIds = new Set([...mandatoryResults.map((item) => item.id), ...keepUnprotected.map((item) => item.id)]);
		keptResults = allResults.filter((item) => keepIds.has(item.id));
	}
	const updatedNode: WorkflowNode = {
		...node,
		results: keptResults,
	};
	let nextState: PgStateV1 = {
		...state,
		workflow: {
			...state.workflow,
			nodes: state.workflow.nodes.map((item) => (item.id === node.id ? updatedNode : item)),
		},
	};
	nextState = appendRecentActivity(
		nextState,
		{
			nodeId: node.id,
			kind: outcome === "negative" ? "note" : "work",
			summary: `${outcome === "negative" ? "negative result" : `result (${outcome})`} ${id} recorded`,
			ref: relativePath,
		},
		now,
	);
	if (input.select === true) {
		nextState = {
			...nextState,
			currentSynthesis: {
				...nextState.currentSynthesis,
				selectedResults: selectedNext,
			},
		};
	}
	if (outcome === "negative" && input.select === true) {
		const refs = [relativePath];
		const negative = [...nextState.currentSynthesis.negativeResults];
		if (!negative.some((item) => item.nodeId === node.id && item.refs?.includes(relativePath))) {
			negative.push({ summary: description.slice(0, PG_STATE_LIMITS.synthesisNoteLength), nodeId: node.id, refs });
		}
		nextState = {
			...nextState,
			currentSynthesis: {
				...nextState.currentSynthesis,
				negativeResults: negative.slice(-PG_STATE_LIMITS.negativeResults),
			},
		};
	}
	nextState = withUpdatedAt(nextState, now);
	validateStateOrThrow(nextState, "result record candidate failed validation");
	const previewDigest = computeDigest({
		op: `record.${input.type}`,
		phaseId: node.id,
		id,
		description,
		equation,
		units,
		validity,
		planId,
		outcome,
		verified,
		verifiedNote,
		evidenceRefs,
		...(evidenceBinding !== null ? { evidenceBasis: evidenceBinding } : {}),
		select: input.select === true,
		baseStateHash,
	});
	return {
		recordType: input.type,
		phaseId: node.id,
		targetPath: relativePath,
		recordId: id,
		changed: true,
		previewDigest,
		baseStateHash,
		summary: `record ${input.type} ${id} for phase ${node.id} [outcome=${outcome}${direction.defaultedToInconclusive ? " 未判定 (defaulted)" : outcome === "inconclusive" ? " 未判定" : ""}]: ${description.slice(0, 200)}${evidenceSummary}`,
		upcomingState: nextState,
		fileWrites: [{ relativePath, content: recordText }],
		createDirs: [`${phaseDir?.relativePath ?? `phases/${node.id}`}/work`],
	};
}

function buildClaimSourcePreview(
	paths: StoragePaths,
	state: PgStateV1,
	baseStateHash: string,
	input: ClaimSourceInput,
	clock: ClockPort,
): RecordPreview {
	const { node } = resolvePhase(paths, state, input.phaseId);
	const rawClaimId = input.claimId ?? input.claim;
	if (typeof rawClaimId !== "string" || rawClaimId.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "claimId (or claim) is required");
	}
	let claimId = rawClaimId.trim();
	if (input.claimId === undefined && !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(claimId)) {
		// A free-text claim statement is mapped to a deterministic safe content id.
		claimId = `claim-${hashText(claimId).slice(0, 12)}`;
	}
	if (!(CLAIM_SOURCE_VERDICTS as readonly string[]).includes(input.verdict)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`claim-source verdict must be one of ${CLAIM_SOURCE_VERDICTS.join("|")}`,
		);
	}
	const verdict = input.verdict as ClaimSourceVerdict;
	const requiresEvidence = claimVerdictRequiresEvidence(verdict);
	const locator = (text(input.locator, "locator", 1000) ?? "").trim();
	if (requiresEvidence && locator.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "supported/contradicted claim requires a locator");
	}
	const providedSource = text(input.source, "source", 1000);
	const source = providedSource !== null ? providedSource.trim() : "unspecified";
	if (requiresEvidence && (providedSource === null || source.length === 0 || source === "unspecified")) {
		throw new WorkflowOperationError("INVALID_INPUT", "supported/contradicted claim requires a non-empty source");
	}
	const version = input.version !== undefined ? (text(input.version, "version", 80)?.trim() ?? null) : null;
	if (input.version !== undefined && version === null) {
		throw new WorkflowOperationError("INVALID_INPUT", "version must be a non-empty string");
	}
	const sourceKind =
		input.sourceKind !== undefined ? normalizeClaimDepthValue(text(input.sourceKind, "sourceKind", 40)) : null;
	if (input.sourceKind !== undefined && sourceKind === null) {
		throw new WorkflowOperationError("INVALID_INPUT", "sourceKind must be a safe lowercase token");
	}
	const readDepth =
		input.readDepth !== undefined ? normalizeClaimDepthValue(text(input.readDepth, "readDepth", 40)) : null;
	if (input.readDepth !== undefined && readDepth === null) {
		throw new WorkflowOperationError("INVALID_INPUT", "readDepth must be a safe lowercase token");
	}
	if (
		claimDepthIsInsufficientForVerdict(
			{ verdict, ...(readDepth !== null ? { readDepth } : {}), ...(sourceKind !== null ? { sourceKind } : {}) },
			verdict,
		)
	) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"metadata-only/abstract read depth cannot be paired with supported/contradicted",
		);
	}
	const quote = input.quote !== undefined ? (text(input.quote, "quote", 4000)?.trim() ?? null) : null;
	if (input.quote !== undefined && quote === null) {
		throw new WorkflowOperationError("INVALID_INPUT", "quote must be a non-empty string");
	}
	const context = input.context !== undefined ? (text(input.context, "context", 4000)?.trim() ?? null) : null;
	if (input.context !== undefined && context === null) {
		throw new WorkflowOperationError("INVALID_INPUT", "context must be a non-empty string");
	}
	const retrievedAt =
		input.retrievedAt !== undefined ? (text(input.retrievedAt, "retrievedAt", 80)?.trim() ?? null) : null;
	if (input.retrievedAt !== undefined && (retrievedAt === null || Number.isNaN(Date.parse(retrievedAt)))) {
		throw new WorkflowOperationError("INVALID_INPUT", "retrievedAt must be an ISO/parseable timestamp");
	}
	const contentHash =
		input.contentHash !== undefined ? (text(input.contentHash, "contentHash", 200)?.trim() ?? null) : null;
	if (input.contentHash !== undefined && contentHash === null) {
		throw new WorkflowOperationError("INVALID_INPUT", "contentHash must be a non-empty string");
	}
	const supersedes =
		input.supersedes !== undefined ? (text(input.supersedes, "supersedes", 128)?.trim() ?? null) : null;
	if (input.supersedes !== undefined) {
		if (supersedes === null || !CLAIM_ID_PATTERN.test(supersedes)) {
			throw new WorkflowOperationError("INVALID_INPUT", "supersedes must be a safe claimId identifier");
		}
		if (supersedes === claimId) {
			throw new WorkflowOperationError("INVALID_INPUT", "supersedes must differ from claimId");
		}
		if (readProjectFile(paths, claimSourceRelativePath(supersedes)) === null) {
			throw new WorkflowOperationError("INVALID_INPUT", `supersedes target claimId not found: ${supersedes}`);
		}
	}
	const notes = text(input.notes, "notes", 4000);
	const statementId = input.statementId !== undefined ? text(input.statementId, "statementId", 128, true) : null;
	if (statementId !== null && !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(statementId)) {
		throw new WorkflowOperationError("INVALID_INPUT", "statementId must be a safe ascii identifier");
	}
	if ((input.verdict === "supported" || input.verdict === "contradicted") && locator.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "supported/contradicted claim requires a locator");
	}
	const refs = validateRefs([...(input.refs ?? []), ...(input.evidenceRefs ?? [])], "refs");
	const relativePath = claimSourceRelativePath(claimId);
	const existingRaw = readProjectFile(paths, relativePath);
	const now = clock.now();
	let createdAt = now;
	let existingClaim: string | null = null;
	let existingStatementId: string | null = null;
	if (existingRaw !== null) {
		try {
			const parsed = JSON.parse(existingRaw) as {
				createdAt?: unknown;
				phaseId?: unknown;
				claim?: unknown;
				source?: unknown;
				version?: unknown;
				statementId?: unknown;
			};
			if (typeof parsed.createdAt === "string" && parsed.createdAt.length > 0) createdAt = parsed.createdAt;
			if (typeof parsed.claim === "string" && parsed.claim.length > 0) existingClaim = parsed.claim;
			if (typeof parsed.statementId === "string" && parsed.statementId.length > 0) {
				existingStatementId = parsed.statementId;
			}
			// Claim ids are global content keys: never silently overwrite a claim owned by another phase.
			if (typeof parsed.phaseId === "string" && parsed.phaseId !== node.id) {
				throw new WorkflowOperationError(
					"CONFLICT",
					`claimId ${claimId} already belongs to phase ${parsed.phaseId}; use a unique claimId for phase ${node.id}`,
					{ claimId, existingPhaseId: parsed.phaseId, phaseId: node.id },
				);
			}
			// SEM-3: one claim-source record expresses one source's judgment. Reusing a
			// claimId for a different source/version must not silently overwrite it.
			// Legacy records missing/empty/non-string source are treated as "unspecified"
			// so a new named source can never silently overwrite them either.
			const existingSource =
				typeof parsed.source === "string" && parsed.source.trim().length > 0 ? parsed.source : "unspecified";
			const existingVersion =
				typeof parsed.version === "string" && parsed.version.trim().length > 0 ? parsed.version.trim() : null;
			if (existingSource !== source || existingVersion !== version) {
				throw new WorkflowOperationError(
					"CONFLICT",
					`claimId ${claimId} already records a judgment for source "${existingSource}"${existingVersion !== null ? ` version "${existingVersion}"` : ""}; one claim-source record holds one source/version judgment — use a new claimId (and supersedes for history)`,
					{
						claimId,
						existingSource,
						source,
						existingVersion,
						version,
						phaseId: node.id,
					},
				);
			}
		} catch (error) {
			if (error instanceof WorkflowOperationError) throw error;
			throw new WorkflowOperationError("SCHEMA_INVALID", `existing claim-source record invalid: ${relativePath}`);
		}
	}
	const effectiveStatementId = statementId ?? existingStatementId;
	const inputClaim = typeof input.claim === "string" ? text(input.claim, "claim", 4000) : null;
	const claimText = inputClaim !== null && inputClaim.length > 0 ? inputClaim : existingClaim;
	const record: ClaimSourceRecord = {
		schemaVersion: RESULT_RECORD_SCHEMA_VERSION,
		claimId,
		...(effectiveStatementId !== null ? { statementId: effectiveStatementId } : {}),
		claim: claimText,
		phaseId: node.id,
		verdict,
		locator,
		source,
		...(version !== null ? { version } : {}),
		...(sourceKind !== null ? { sourceKind } : {}),
		...(readDepth !== null ? { readDepth } : {}),
		...(quote !== null ? { quote } : {}),
		...(context !== null ? { context } : {}),
		...(retrievedAt !== null ? { retrievedAt } : {}),
		...(contentHash !== null ? { contentHash } : {}),
		...(supersedes !== null ? { supersedes } : {}),
		notes,
		notesAreNotEvidence: true,
		refs,
		createdAt,
		updatedAt: now,
	};
	const recordText = `${JSON.stringify(record, null, 2)}\n`;
	let nextState = appendRecentActivity(
		state,
		{
			nodeId: node.id,
			kind: "verify",
			summary: `claim-source ${claimId}: ${record.verdict}`,
			ref: relativePath,
		},
		now,
	);
	nextState = withUpdatedAt(nextState, now);
	validateStateOrThrow(nextState, "claim-source record candidate failed validation");
	const previewDigest = computeDigest({
		op: "record.claim-source",
		phaseId: node.id,
		claimId,
		statementId: effectiveStatementId,
		claim: claimText,
		verdict: record.verdict,
		locator,
		source,
		version,
		sourceKind,
		readDepth,
		quote,
		context,
		retrievedAt,
		contentHash,
		supersedes,
		notes,
		refs,
		existingHash: existingRaw !== null ? hashText(existingRaw) : null,
		baseStateHash,
	});
	return {
		recordType: "claim-source",
		phaseId: node.id,
		targetPath: relativePath,
		recordId: claimId,
		changed: existingRaw !== recordText,
		previewDigest,
		baseStateHash,
		summary: `record claim-source ${claimId} (${record.verdict}) for phase ${node.id}: ${locator.length > 0 ? locator.slice(0, 120) : "no locator"}`,
		upcomingState: nextState,
		fileWrites: [{ relativePath, content: recordText }],
		createDirs: ["records/claim-sources"],
	};
}

function buildCheckpointPreview(
	paths: StoragePaths,
	state: PgStateV1,
	baseStateHash: string,
	input: CheckpointInput,
	clock: ClockPort,
): RecordPreview {
	const { node, phaseDir } = resolvePhase(paths, state, input.phaseId);
	if (node.keyInfo.planState !== "running") {
		throw new WorkflowOperationError(
			"CONFLICT",
			`phase ${node.id} must be running to record a checkpoint (current planState ${node.keyInfo.planState})`,
		);
	}
	const summary = text(input.summary, "summary", 2000, true) ?? "";
	const planId = text(input.planId, "planId", 64);
	const assumptions = (input.assumptions ?? []).map((item) => String(item).slice(0, 500));
	const open = (input.open ?? []).map((item) => String(item).slice(0, 500));
	const done = (input.done ?? []).map((item) => String(item).slice(0, 500));
	const nextItems = (input.next ?? []).map((item) => String(item).slice(0, 500));
	const evidenceRefs = validateRefs(input.evidenceRefs);
	const relativePath = `${phaseDir?.relativePath ?? `phases/${node.id}`}/work/CHECKPOINTS.md`;
	const existing = readProjectFile(paths, relativePath);
	const now = clock.now();
	const lines: string[] = [`## ${now}`, "", summary, ""];
	if (planId) lines.push(`- planId: ${planId}`);
	if (assumptions.length > 0) lines.push(`- assumptions: ${assumptions.join("; ")}`);
	if (open.length > 0) lines.push(`- open: ${open.join("; ")}`);
	if (done.length > 0) lines.push(`- done: ${done.join("; ")}`);
	if (nextItems.length > 0) lines.push(`- next: ${nextItems.join("; ")}`);
	if (evidenceRefs.length > 0) lines.push(`- evidenceRefs: ${evidenceRefs.join(", ")}`);
	lines.push("");
	const base = existing ?? "# CHECKPOINTS\n";
	const nextContent = `${base}${base.endsWith("\n") ? "\n" : "\n\n"}${lines.join("\n")}`;
	if (nextContent.length > 512 * 1024) {
		throw new WorkflowOperationError("INVALID_INPUT", "CHECKPOINTS.md exceeds size limit");
	}
	let nextState = appendRecentActivity(
		state,
		{ nodeId: node.id, kind: "work", summary: `checkpoint recorded: ${summary.slice(0, 160)}`, ref: relativePath },
		now,
	);
	nextState = withUpdatedAt(nextState, now);
	validateStateOrThrow(nextState, "checkpoint record candidate failed validation");
	const previewDigest = computeDigest({
		op: "record.checkpoint",
		phaseId: node.id,
		summary,
		planId,
		assumptions,
		open,
		done,
		next: nextItems,
		evidenceRefs,
		existingHash: existing !== null ? hashText(existing) : null,
		baseStateHash,
	});
	return {
		recordType: "checkpoint",
		phaseId: node.id,
		targetPath: relativePath,
		recordId: null,
		changed: true,
		previewDigest,
		baseStateHash,
		summary: `record checkpoint for phase ${node.id}: ${summary.slice(0, 200)}`,
		upcomingState: nextState,
		fileWrites: [{ relativePath, content: nextContent }],
		createDirs: [`${phaseDir?.relativePath ?? `phases/${node.id}`}/work`],
	};
}

function buildDiscussionRecordPreview(
	paths: StoragePaths,
	state: PgStateV1,
	baseStateHash: string,
	input: DiscussionRecordInput,
	clock: ClockPort,
): RecordPreview {
	const { node, phaseDir } = resolvePhase(paths, state, input.phaseId);
	if (typeof input.status !== "string" || !(DISCUSSION_STATUSES as readonly string[]).includes(input.status)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`discussion status must be one of ${DISCUSSION_STATUSES.join("|")}`,
		);
	}
	const relativeDir = phaseDir?.relativePath ?? `phases/${node.id}`;
	const relativePath = discussionRelativePath(relativeDir, node.id);
	const existing = readProjectFile(paths, relativePath);
	const rawPointer = input.raw ?? null;
	if (rawPointer !== null) verifyDiscussionRawPointer(paths, rawPointer);
	const now = clock.now();
	const appended = appendDiscussionContent(
		existing,
		{
			type: input.kind,
			status: input.status as DiscussionStatus,
			summary: input.summary,
			actor: "user",
			refs: [...(input.refs ?? []), ...(input.evidenceRefs ?? [])],
			supersedes: input.supersedes ?? null,
			reopens: input.reopens ?? null,
			raw: rawPointer,
			reason: input.reason ?? null,
			scope: input.scope ?? null,
			reconsiderIf: input.reconsiderIf ?? null,
			at: now,
		},
		{ at: now },
	);
	const parsed = queryDiscussionContent(appended.content);
	let nextState = appendRecentActivity(
		state,
		{
			nodeId: node.id,
			kind: "note",
			summary: `${appended.entry.id} ${input.kind}/${input.status}: ${input.summary.slice(0, 120)}`,
			ref: relativePath,
		},
		now,
	);
	// A discussion append only updates its own effective entries. Save can
	// withdraw an entry without changing the historical discussion document.
	const prior = nextState.currentSynthesis.activeDecisions.filter(
		(item) => item.nodeId === node.id && item.refs.includes(relativePath),
	);
	const activeDecisions: ActiveDecision[] = nextState.currentSynthesis.activeDecisions.filter(
		(item) => item.nodeId !== node.id || !item.refs.includes(relativePath),
	);
	const limitPerDecision = PG_STATE_LIMITS.synthesisNoteLength;
	for (const entry of parsed.current) {
		if (entry.effectiveStatus !== "decided") continue;
		const previous = prior.find(
			(row) =>
				row.summary.startsWith("[" + entry.id + "]") || row.summary.startsWith("[save-work " + entry.id + "]"),
		);
		if (entry.id !== appended.entry.id && !previous) continue;
		if (previous) {
			activeDecisions.push(previous);
			continue;
		}
		let id = entry.id;
		for (let n = 1; activeDecisions.some((row) => row.nodeId === node.id && row.id === id); n++) id = "D" + n;
		if (activeDecisions.length >= PG_STATE_LIMITS.activeDecisions) break;
		activeDecisions.push({
			id,
			summary: `[${entry.id}] ${entry.summary}`.slice(0, limitPerDecision),
			nodeId: node.id,
			refs: [relativePath],
		});
	}
	nextState = {
		...nextState,
		currentSynthesis: { ...nextState.currentSynthesis, activeDecisions },
	};
	nextState = withUpdatedAt(nextState, now);
	validateStateOrThrow(nextState, "discussion record candidate failed validation");
	const previewDigest = computeDigest({
		op: "record.discussion",
		phaseId: node.id,
		kind: input.kind,
		status: input.status,
		summary: input.summary,
		refs: input.refs ?? [],
		supersedes: input.supersedes ?? null,
		reopens: input.reopens ?? null,
		raw: rawPointer,
		reason: input.reason ?? null,
		scope: input.scope ?? null,
		reconsiderIf: input.reconsiderIf ?? null,
		evidenceRefs: input.evidenceRefs ?? [],
		existingHash: existing !== null ? hashText(existing) : null,
		baseStateHash,
	});
	return {
		recordType: "discussion",
		phaseId: node.id,
		targetPath: relativePath,
		recordId: appended.entry.id,
		changed: true,
		previewDigest,
		baseStateHash,
		summary: `append discussion ${appended.entry.id} (${input.kind}/${input.status}) to phase ${node.id}`,
		upcomingState: nextState,
		fileWrites: [{ relativePath, content: appended.content }],
	};
}

function buildRecordPreview(input: RecordInput, paths: StoragePaths, clock: ClockPort): RecordPreview {
	const loaded = loadStateOrThrow(paths);
	const baseStateHash = loaded.stateHash;
	switch (input.type) {
		case "result":
		case "negative":
			return buildResultPreview(paths, loaded.state, baseStateHash, input, clock);
		case "claim-source":
			return buildClaimSourcePreview(paths, loaded.state, baseStateHash, input, clock);
		case "checkpoint":
			return buildCheckpointPreview(paths, loaded.state, baseStateHash, input, clock);
		case "discussion":
			return buildDiscussionRecordPreview(paths, loaded.state, baseStateHash, input, clock);
		default:
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`unsupported record type: ${String((input as { type?: unknown }).type)}`,
			);
	}
}

export function previewRecord(
	input: RecordInput & { readonly projectRoot: string },
	options: { readonly clock?: ClockPort } = {},
): WorkflowResult<RecordPreview> {
	try {
		const paths = resolveStoragePaths(input.projectRoot);
		const clock = options.clock ?? createDefaultClock();
		return okRead(buildRecordPreview(input, paths, clock));
	} catch (error) {
		return failFromError(error);
	}
}

export async function applyRecord(
	input: RecordInput & {
		readonly projectRoot: string;
		readonly confirm: ConfirmBinding;
		readonly actor: WorkflowActor;
	},
	options: { readonly clock?: ClockPort } = {},
): Promise<WorkflowResult<RecordApplyResult>> {
	const clock = options.clock ?? createDefaultClock();
	try {
		if (input.actor.kind !== "user") {
			throw new WorkflowOperationError("INVALID_INPUT", "record writes require a host user actor");
		}
		const paths = resolveStoragePaths(input.projectRoot);
		let preview: RecordPreview;
		try {
			preview = buildRecordPreview(input, paths, clock);
		} catch (error) {
			if (
				error instanceof WorkflowOperationError &&
				error.code === "INVALID_INPUT" &&
				error.details !== undefined &&
				typeof error.details.evidenceStatus === "string"
			) {
				throw new WorkflowOperationError(
					"CONFLICT",
					`record evidence basis changed before apply; re-preview required (zero writes): ${error.message}`,
					{ evidenceStatus: error.details.evidenceStatus },
				);
			}
			throw error;
		}
		if (input.confirm.baseStateHash !== preview.baseStateHash) {
			throw new WorkflowOperationError("CONFLICT", "baseStateHash does not match current state");
		}
		if (input.confirm.previewDigest !== preview.previewDigest) {
			throw new WorkflowOperationError("CONFLICT", "previewDigest does not match current record preview");
		}
		const result = await finishApplyWithState({
			paths,
			clock,
			preview,
			actor: input.actor,
			op: `record.${preview.recordType}`,
			baseStateHash: preview.baseStateHash,
			recheckPreview: () => {
				try {
					const fresh = buildRecordPreview(input, paths, clock);
					return { previewDigest: fresh.previewDigest, baseStateHash: fresh.baseStateHash };
				} catch (error) {
					if (error instanceof WorkflowOperationError) {
						throw new WorkflowOperationError(
							"CONFLICT",
							`record evidence/input changed before apply; preview digest mismatch (zero writes): ${error.message}`,
						);
					}
					throw error;
				}
			},
			syncDocs: true,
		});
		if (!result.ok) return result;
		return okCommitted<RecordApplyResult>({
			recordType: preview.recordType,
			phaseId: preview.phaseId,
			recordId: preview.recordId,
			targetPath: preview.targetPath,
			stateHash: result.data.stateHash,
			changed: result.data.changed,
			...(result.data.backupRef ? { backupRef: result.data.backupRef } : {}),
		});
	} catch (error) {
		return failFromError(error);
	}
}

/** Read claim-source records for inspect/health. */
export function readClaimSourceRecords(paths: StoragePaths): readonly ClaimSourceRecord[] {
	const dir = join(paths.projectRoot, "records", "claim-sources");
	if (!existsSync(dir)) return [];
	const stat = lstatSync(dir);
	if (stat.isSymbolicLink() || !stat.isDirectory()) {
		throw new WorkflowOperationError("PATH_DENIED", "records/claim-sources must be a real directory");
	}
	const records: ClaimSourceRecord[] = [];
	for (const name of readdirSync(dir).sort()) {
		if (!name.endsWith(".json")) continue;
		const full = join(dir, name);
		const link = lstatSync(full);
		if (link.isSymbolicLink() || !link.isFile()) continue;
		const raw = JSON.parse(readFileSync(full, "utf8")) as ClaimSourceRecord;
		if (raw.schemaVersion !== RESULT_RECORD_SCHEMA_VERSION || raw.notesAreNotEvidence !== true) {
			throw new WorkflowOperationError(
				"SCHEMA_INVALID",
				`invalid claim-source record: records/claim-sources/${name}`,
			);
		}
		if (
			raw.statementId !== undefined &&
			(typeof raw.statementId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(raw.statementId))
		) {
			throw new WorkflowOperationError(
				"SCHEMA_INVALID",
				`claim-source record statementId invalid: records/claim-sources/${name}`,
			);
		}
		records.push(raw);
	}
	return records;
}

export function readCheckpointContent(paths: StoragePaths, phaseDirRelative: string): string | null {
	return readProjectFile(paths, `${phaseDirRelative}/work/CHECKPOINTS.md`);
}
