// P0 close high-gate module (phase acceptance + SUMMARY + CLOSE.json).
//
// Close is the only path to node.status === "accepted". It requires:
// - phase exists and status === "in_review";
// - a current PLAN file (via the unified resolveCurrentPlan);
// - a valid latest REVIEW.json (pg-review-1) whose reviewedStateHash matches the
//   current state hash AND whose contentHash matches the current scientific content hash;
// - a host user actor (AI/owner rejected);
// - explicit confirmation binding (previewDigest + baseStateHash).
// Close never forces verdict === "pass": negative/conditional/inconclusive/fail/
// blocked results can be closed honestly. Writes use finishApplyWithState so any
// failure rolls back files and leaves state untouched.

import {
	type ClockPort,
	type ConfirmBinding,
	isWorkflowActor,
	type WorkflowActor,
	WorkflowOperationError,
	type WorkflowResult,
} from "../contracts/ports.ts";

import {
	EVIDENCE_KINDS,
	NODE_ID_PATTERN,
	PG_STATE_LIMITS,
	type PgStateV1,
	RELATIVE_PATH_PATTERN,
	type SynthesisNote,
	type WorkflowNode,
} from "../contracts/state.ts";

import { type FileWriteSpec, finishApplyWithState, type PreviewBase } from "../op-helpers.ts";

import { findNode, findPhaseDirectory, resolveCurrentPlan } from "../phase/index.ts";

import { listResultRecords, readClaimSourceRecords } from "../records/index.ts";

import { buildActiveResultView, findResultViewsByPointer, type ResultRecordView } from "../records/view.ts";

import { failFromError, okCommitted, okRead } from "../result.ts";

import {
	computeScientificContentHash,
	REVIEW_RECORD_SCHEMA_VERSION,
	readLatestReviewRecord,
	reviewRelativePath,
} from "../review/index.ts";

import {
	appendRecentActivity,
	computeDigest,
	createDefaultClock,
	loadStateOrThrow,
	withUpdatedAt,
} from "../state/owner.ts";

import { validatePgStateV1 } from "../state/validate.ts";

import { readProjectFile, resolveStoragePaths, type StoragePaths, sha256Hex } from "../storage/index.ts";

export const CLOSE_RECORD_SCHEMA_VERSION = "pg-close-1" as const;

export const CLOSE_RECORD_FILE_NAME = "CLOSE.json" as const;

export const CLOSE_VERDICTS = [
	"pass",
	"pass_with_conditions",
	"conditional",
	"negative",
	"inconclusive",
	"fail",
	"blocked",
] as const;

export type CloseVerdict = (typeof CLOSE_VERDICTS)[number];

export const CLOSE_ACCEPTANCE_SCOPES = ["full", "limited", "none"] as const;

export type CloseAcceptanceScope = (typeof CLOSE_ACCEPTANCE_SCOPES)[number];

export const CLOSE_LIMITS = {
	maxSummaryLength: 20_000,
	maxAssessmentSummaryLength: 20_000,
	maxItems: 64,
	maxItemLength: 4_000,
	maxRefs: 64,
	maxRefLength: 500,
} as const;

export interface CloseInput {
	readonly projectRoot: string;
	readonly phaseId: string;
	readonly planId?: string;
	readonly workCompletion?: "done" | "incomplete";
	readonly note?: string;
	readonly summary: string;
	readonly verdict: CloseVerdict;
	readonly acceptanceScope?: CloseAcceptanceScope;
	readonly outcome?: string;
	readonly conditions?: readonly string[];
	readonly limitations?: readonly string[];
	readonly unresolved?: readonly string[];
	readonly negativeResults?: readonly string[];
	readonly evidenceRefs?: readonly (string | { readonly kind: string; readonly ref: string })[];
	readonly assessmentSummary?: string;
}

export interface CloseRecordConfirmation {
	readonly previewDigest: string;
	readonly baseStateHash: string;
}

export interface CloseRecord {
	readonly schemaVersion: typeof CLOSE_RECORD_SCHEMA_VERSION;
	readonly id: string;
	readonly phaseId: string;
	readonly closedAt: string;
	readonly workCompletion: "done" | "incomplete";
	readonly note: string | null;
	readonly planHash: string;
	readonly summaryHash: string;
	readonly reviewHash: string;
	readonly reviewedStateHash: string;
	readonly contentHash: string;
	readonly verdict: CloseVerdict;
	readonly acceptanceScope: CloseAcceptanceScope;
	readonly outcome: string;
	readonly conditions: readonly string[];
	readonly limitations: readonly string[];
	readonly unresolved: readonly string[];
	readonly negativeResults: readonly string[];
	readonly evidenceRefs: readonly unknown[];
	readonly confirm: CloseRecordConfirmation;
}

export interface ClosePreview extends PreviewBase {
	readonly phaseId: string;
	readonly closeId: string;
	readonly planId: string;
	readonly planPath: string;
	readonly planHash: string;
	readonly summaryPath: string;
	readonly closePath: string;
	readonly summaryHash: string;
	readonly reviewPath: string;
	readonly reviewHash: string;
	readonly reviewedStateHash: string;
	readonly contentHash: string;
	readonly verdict: CloseVerdict;
	readonly acceptanceScope: CloseAcceptanceScope;
	readonly outcome: string;
	readonly limitations: readonly string[];
	readonly unresolved: readonly string[];
	readonly summaryContent: string;
	readonly closeRecord: CloseRecord;
	readonly previousStatus: WorkflowNode["status"];
	readonly nextStatus: WorkflowNode["status"];
	readonly changed: boolean;
	readonly upcomingState: PgStateV1;
	readonly fileWrites: readonly FileWriteSpec[];
}

export interface CloseApplyResult {
	readonly phaseId: string;
	readonly closeId: string;
	readonly closeRecordPath: string;
	readonly closePath: string;
	readonly summaryPath: string;
	readonly stateHash: string;
	readonly status: "accepted";
	readonly verdict: CloseVerdict;
	readonly acceptanceScope: CloseAcceptanceScope;
	readonly outcome: string;
	readonly limitations: readonly string[];
	readonly unresolved: readonly string[];
	readonly planId: string;
	readonly planHash: string;
	readonly summaryHash: string;
	readonly reviewHash: string;
	readonly reviewedStateHash: string;
	readonly contentHash: string;
	readonly changed: boolean;
	readonly backupRef?: string;
}

function sha256Ref(value: string | Uint8Array): string {
	return `sha256:${sha256Hex(value)}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validatePhaseId(phaseId: unknown): asserts phaseId is string {
	if (typeof phaseId !== "string" || !NODE_ID_PATTERN.test(phaseId)) {
		throw new WorkflowOperationError("INVALID_INPUT", `invalid phaseId: ${String(phaseId)}`);
	}
}

function requiredText(value: unknown, name: string, max: number): string {
	if (typeof value !== "string") throw new WorkflowOperationError("INVALID_INPUT", `${name} must be a string`);
	if (value.includes("\u0000")) throw new WorkflowOperationError("INVALID_INPUT", `${name} contains NUL`);
	if (value.trim().length === 0) throw new WorkflowOperationError("INVALID_INPUT", `${name} must be non-empty`);
	if (value.length > max) throw new WorkflowOperationError("INVALID_INPUT", `${name} exceeds ${max} chars`);
	return value;
}

function optionalText(value: unknown, name: string, max: number): string | null {
	if (value === undefined || value === null) return null;
	if (typeof value !== "string") throw new WorkflowOperationError("INVALID_INPUT", `${name} must be a string`);
	if (value.includes("\u0000")) throw new WorkflowOperationError("INVALID_INPUT", `${name} contains NUL`);
	if (value.length > max) throw new WorkflowOperationError("INVALID_INPUT", `${name} exceeds ${max} chars`);
	const trimmed = value.trim();
	return trimmed.length === 0 ? null : value;
}

function validateStringList(value: unknown, name: string): readonly string[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) throw new WorkflowOperationError("INVALID_INPUT", `${name} must be an array`);
	if (value.length > CLOSE_LIMITS.maxItems) {
		throw new WorkflowOperationError("INVALID_INPUT", `${name} exceeds ${CLOSE_LIMITS.maxItems} items`);
	}
	const out: string[] = [];
	for (const item of value) {
		if (typeof item !== "string")
			throw new WorkflowOperationError("INVALID_INPUT", `${name} entries must be strings`);
		if (item.includes("\u0000")) throw new WorkflowOperationError("INVALID_INPUT", `${name} entry contains NUL`);
		if (item.length > CLOSE_LIMITS.maxItemLength) {
			throw new WorkflowOperationError("INVALID_INPUT", `${name} entry exceeds ${CLOSE_LIMITS.maxItemLength} chars`);
		}
		if (item.trim().length === 0)
			throw new WorkflowOperationError("INVALID_INPUT", `${name} entries must be non-empty`);
		out.push(item);
	}
	return out;
}

function mergeUniqueStrings(first: readonly string[], second: readonly string[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of [...first, ...second]) {
		if (seen.has(item)) continue;
		seen.add(item);
		out.push(item);
	}
	return out;
}

function validateRefValue(value: unknown, name: string): string {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.length > CLOSE_LIMITS.maxRefLength ||
		value.includes("\u0000") ||
		value.includes("\n")
	) {
		throw new WorkflowOperationError("INVALID_INPUT", `invalid ${name} entry`);
	}
	const isUrl = /^https?:\/\//.test(value);
	const isResultRef = /^[0-9]+(?:\.[0-9]+)*:R[0-9]+$/.test(value);
	if (!isUrl && !isResultRef && !RELATIVE_PATH_PATTERN.test(value)) {
		throw new WorkflowOperationError("PATH_DENIED", `unsafe ${name} entry: ${value}`);
	}
	return value;
}

function validateEvidenceRefs(value: unknown): readonly unknown[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) throw new WorkflowOperationError("INVALID_INPUT", "evidenceRefs must be an array");
	if (value.length > CLOSE_LIMITS.maxRefs) {
		throw new WorkflowOperationError("INVALID_INPUT", `evidenceRefs exceeds ${CLOSE_LIMITS.maxRefs} items`);
	}
	const out: unknown[] = [];
	for (const item of value) {
		if (typeof item === "string") {
			out.push(validateRefValue(item, "evidenceRefs"));
			continue;
		}
		if (!isPlainRecord(item)) {
			throw new WorkflowOperationError("INVALID_INPUT", "evidenceRefs entries must be strings or {kind, ref}");
		}
		const keys = Object.keys(item);
		if (!keys.every((key) => key === "kind" || key === "ref")) {
			throw new WorkflowOperationError("INVALID_INPUT", "evidenceRefs object entries only allow kind/ref");
		}
		if (typeof item.kind !== "string" || !(EVIDENCE_KINDS as readonly string[]).includes(item.kind)) {
			throw new WorkflowOperationError("INVALID_INPUT", `invalid evidenceRefs kind: ${String(item.kind)}`);
		}
		out.push({ kind: item.kind, ref: validateRefValue(item.ref, "evidenceRefs") });
	}
	return out;
}

function validateStateOrThrow(state: PgStateV1, message: string): void {
	const validation = validatePgStateV1(state);
	if (!validation.ok) {
		throw new WorkflowOperationError("SCHEMA_INVALID", message, { errors: validation.errors });
	}
}

function renderList(title: string, items: readonly string[]): string[] {
	const lines = [`## ${title}`, ""];
	if (items.length === 0) {
		lines.push("(none)");
	} else {
		for (const item of items) lines.push(`- ${item}`);
	}
	lines.push("");
	return lines;
}

function renderRefs(title: string, items: readonly unknown[]): string[] {
	const lines = [`## ${title}`, ""];
	if (items.length === 0) {
		lines.push("(none)");
	} else {
		for (const item of items) {
			if (typeof item === "string") lines.push(`- ${item}`);
			else if (isPlainRecord(item)) lines.push(`- ${String(item.kind)}: ${String(item.ref)}`);
		}
	}
	lines.push("");
	return lines;
}

function buildEvidenceBasisLines(paths: StoragePaths, phaseId: string): string[] {
	const lines: string[] = [];
	const incomplete: string[] = [];
	const seenResults = new Set<string>();
	const seenClaims = new Set<string>();
	const addResultLine = (view: ResultRecordView): void => {
		if (seenResults.has(view.qualifiedId)) return;
		seenResults.add(view.qualifiedId);
		const stateTag = view.recordState === "active" ? "" : `; ${view.recordState}`;
		lines.push(
			`- ${view.qualifiedId} [${view.outcome}${stateTag}] ${view.description.replace(/\s+/g, " ").slice(0, 200)} (units=${view.units ?? "-"}; validity=${view.validity ?? "条件待核对"}; evidence=${view.evidenceRefs.join(", ") || "none"}; verified=${view.verified}/${view.evidenceStatus}; record=${view.recordPath})`,
		);
	};
	const addClaimLine = (claim: Record<string, unknown>, sourceLabel: string): void => {
		const claimId = typeof claim.claimId === "string" ? claim.claimId : null;
		const claimPhase = typeof claim.phaseId === "string" ? claim.phaseId : null;
		if (claimId === null || claimPhase !== phaseId) return;
		const key = `${claimPhase}:${claimId}`;
		if (seenClaims.has(key)) return;
		seenClaims.add(key);
		const verdict = typeof claim.verdict === "string" ? claim.verdict : "unknown";
		const source = typeof claim.source === "string" && claim.source.length > 0 ? claim.source : "unspecified";
		const locator = typeof claim.locator === "string" ? claim.locator : "";
		const statementId = typeof claim.statementId === "string" ? `; statement=${claim.statementId}` : "";
		lines.push(`- claim ${key} [${verdict}] source=${source}; locator=${locator}${statementId}${sourceLabel}`);
	};
	let state: PgStateV1 | null = null;
	try {
		state = loadStateOrThrow(paths).state;
	} catch {
		incomplete.push("project state unreadable; archived pointers not checked");
	}
	try {
		const records = listResultRecords(paths);
		if (records.ok) {
			for (const record of records.data) {
				if (record.phase === phaseId) addResultLine(buildActiveResultView(paths, record));
			}
		} else {
			incomplete.push("active result records unreadable");
		}
		// Archived results remain traceable via existing state pointers (no archived/ scan, no restore).
		if (state !== null) {
			const pointer = findResultViewsByPointer(paths, state, { phaseId });
			for (const view of pointer.views) addResultLine(view);
		}
	} catch {
		incomplete.push("result evidence basis unreadable");
	}
	try {
		for (const claim of readClaimSourceRecords(paths)) {
			if (claim.phaseId === phaseId) addClaimLine(claim as unknown as Record<string, unknown>, "");
		}
	} catch {
		incomplete.push("active claim-source records unreadable");
	}
	// Archived claim-sources are not pointer-indexed in state; recover only via archive manifests
	// referenced by recentActivity (bounded, read-only; never scans archived/ or restores).
	if (state !== null) {
		const manifestRefs = [
			...new Set(
				state.recentActivity
					.map((entry) => entry.ref)
					.filter(
						(ref): ref is string =>
							typeof ref === "string" && /^archived\/records\/[^/]+\/MANIFEST\.json$/.test(ref),
					),
			),
		].slice(-10);
		for (const manifestRef of manifestRefs) {
			try {
				const raw = readProjectFile(paths, manifestRef);
				if (raw === null) continue;
				const manifest = JSON.parse(raw) as { files?: unknown };
				const files = Array.isArray(manifest.files) ? manifest.files : [];
				const packageDir = manifestRef.slice(0, -"/MANIFEST.json".length);
				for (const file of files) {
					if (typeof file !== "object" || file === null) continue;
					const entry = file as { path?: unknown; packagePath?: unknown };
					if (typeof entry.path !== "string" || !/^records\/claim-sources\/[^/]+\.json$/.test(entry.path)) {
						continue;
					}
					if (typeof entry.packagePath !== "string") continue;
					const content = readProjectFile(paths, `${packageDir}/${entry.packagePath}`);
					if (content === null) continue;
					const claim = JSON.parse(content) as Record<string, unknown>;
					addClaimLine(claim, `; archived=${manifestRef}`);
				}
			} catch {
				incomplete.push(`archived claim-source manifest unreadable: ${manifestRef}`);
			}
		}
	}
	if (lines.length === 0) {
		lines.push(
			"- (no readable recorded results/claim-sources for this phase; evidence basis is incomplete — check records and audit)",
		);
	}
	for (const gap of incomplete) lines.push(`- (evidence basis incomplete: ${gap})`);
	return lines;
}

function buildSummaryContent(input: {
	readonly phaseId: string;
	readonly title: string;
	readonly verdict: CloseVerdict;
	readonly acceptanceScope: CloseAcceptanceScope;
	readonly outcome: string;
	readonly planId: string;
	readonly planHash: string;
	readonly reviewPath: string;
	readonly reviewHash: string;
	readonly reviewedStateHash: string;
	readonly contentHash: string;
	readonly summary: string;
	readonly assessmentSummary: string | null;
	readonly conditions: readonly string[];
	readonly limitations: readonly string[];
	readonly unresolved: readonly string[];
	readonly negativeResults: readonly string[];
	readonly evidenceRefs: readonly unknown[];
	readonly evidenceBasis?: readonly string[];
}): string {
	const lines: string[] = [
		`# ${input.phaseId} SUMMARY`,
		"",
		`- Phase: ${input.phaseId} — ${input.title}`,
		`- Verdict: ${input.verdict}`,
		`- Outcome: ${input.outcome}`,
		`- Acceptance scope: ${input.acceptanceScope}`,
		`- Plan: ${input.planId} (planHash: ${input.planHash})`,
		`- Review: ${input.reviewPath} (reviewHash: ${input.reviewHash})`,
		`- Reviewed state hash: ${input.reviewedStateHash}`,
		`- Scientific content hash: ${input.contentHash}`,
		"",
		"## Conclusion",
		"",
		input.summary,
		"",
	];
	if (input.acceptanceScope !== "full") {
		lines.push(
			`Acceptance is ${input.acceptanceScope}: the recorded verdict (${input.verdict}), conditions, limitations and unresolved items are preserved; negative, incomplete or uncovered results are not rewritten as positive claims.`,
			"",
		);
	}
	if (input.assessmentSummary !== null) {
		lines.push("## Assessment Summary", "", input.assessmentSummary, "");
	}
	if (input.evidenceBasis !== undefined && input.evidenceBasis.length > 0) {
		lines.push("## Evidence Basis", "", ...input.evidenceBasis, "");
	}
	lines.push(...renderList("Conditions", input.conditions));
	lines.push(...renderList("Limitations", input.limitations));
	lines.push(...renderList("Unresolved", input.unresolved));
	lines.push(...renderList("Negative Results", input.negativeResults));
	lines.push(...renderRefs("Evidence Refs", input.evidenceRefs));
	return `${lines.join("\n").replace(/\n+$/, "")}\n`;
}

function addSynthesisNotes(
	existing: readonly SynthesisNote[],
	newSummaries: readonly string[],
	phaseId: string,
	refPath: string,
	limit: number,
): readonly SynthesisNote[] {
	const notes: SynthesisNote[] = [...existing];
	for (const summary of newSummaries) {
		const text = summary.replace(/\s+/g, " ").trim().slice(0, PG_STATE_LIMITS.synthesisNoteLength);
		if (text.length === 0) continue;
		if (notes.some((note) => note.nodeId === phaseId && note.summary === text)) continue;
		notes.push({ summary: text, nodeId: phaseId, refs: [refPath] });
	}
	return notes.slice(-limit);
}

function buildClosePreview(input: CloseInput, paths: StoragePaths, clock: ClockPort): ClosePreview {
	const loaded = loadStateOrThrow(paths);
	const node = findNode(loaded.state, input.phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${input.phaseId}`);
	if (node.status !== "in_review") {
		throw new WorkflowOperationError(
			"CONFLICT",
			`phase ${node.id} status is ${node.status}; close requires status in_review`,
			{ status: node.status },
		);
	}
	if (node.keyInfo.planState !== "done") {
		throw new WorkflowOperationError(
			"CONFLICT",
			`phase ${node.id} planState is ${node.keyInfo.planState}; close requires planState done`,
			{ planState: node.keyInfo.planState },
		);
	}
	const phaseDir = findPhaseDirectory(paths, node.id);
	if (!phaseDir) throw new WorkflowOperationError("CONFLICT", `phase directory not found for phase ${node.id}`);

	const plan = resolveCurrentPlan(paths, node);
	if (!plan || !plan.exists) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`phase ${node.id} has no current PLAN file; cannot close without plan binding`,
		);
	}
	const planText = readProjectFile(paths, plan.relativePath);
	if (planText === null || planText.trim().length === 0) {
		throw new WorkflowOperationError("CONFLICT", `current PLAN file is missing or empty: ${plan.relativePath}`);
	}
	const planHash = sha256Ref(planText);

	const contentHash = computeScientificContentHash(paths, loaded.state, node);
	const reviewRead = readLatestReviewRecord(paths, node.id);
	if (!reviewRead.exists || reviewRead.raw === null) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`latest review record is required before close: ${reviewRelativePath(phaseDir.relativePath)}`,
			{ reviewPath: reviewRelativePath(phaseDir.relativePath) },
		);
	}
	if (reviewRead.validationErrors.length > 0 || !reviewRead.record) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`latest review record is invalid: ${reviewRead.validationErrors.map((error) => `${error.code} ${error.path}`).join("; ")}`,
			{ validationErrors: reviewRead.validationErrors },
		);
	}
	const reviewRecord = reviewRead.record;
	if (reviewRecord.schemaVersion !== REVIEW_RECORD_SCHEMA_VERSION || reviewRecord.phaseId !== node.id) {
		throw new WorkflowOperationError("CONFLICT", "latest review record is not bound to this phase");
	}
	if (reviewRecord.reviewedStateHash !== loaded.stateHash) {
		throw new WorkflowOperationError(
			"CONFLICT",
			"latest review reviewedStateHash does not match current state hash (re-run review before close)",
			{ expected: loaded.stateHash, actual: reviewRecord.reviewedStateHash },
		);
	}
	if (reviewRecord.contentHash !== contentHash) {
		throw new WorkflowOperationError(
			"CONFLICT",
			"latest review is stale: scientific content changed since review (contentHash mismatch)",
			{ expected: contentHash, actual: reviewRecord.contentHash },
		);
	}
	const reviewHash = sha256Ref(reviewRead.raw);
	if (input.planId !== undefined) {
		if (typeof input.planId !== "string" || input.planId !== plan.planId) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`close.planId ${String(input.planId)} does not match current plan ${plan.planId}`,
				{ expected: plan.planId, actual: input.planId },
			);
		}
	}
	if (input.workCompletion !== undefined && input.workCompletion !== "done" && input.workCompletion !== "incomplete") {
		throw new WorkflowOperationError("INVALID_INPUT", "workCompletion must be done|incomplete");
	}
	const workCompletion = input.workCompletion ?? "done";
	const note = optionalText(input.note, "note", 4000);

	const verdictRaw = input.verdict;
	if (typeof verdictRaw !== "string" || !(CLOSE_VERDICTS as readonly string[]).includes(verdictRaw)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`close verdict must be one of ${CLOSE_VERDICTS.join("|")} (acceptance/accepted are not verdicts)`,
		);
	}
	const verdict = verdictRaw as CloseVerdict;
	const summary = requiredText(input.summary, "summary", CLOSE_LIMITS.maxSummaryLength);
	const assessmentSummary = optionalText(
		input.assessmentSummary,
		"assessmentSummary",
		CLOSE_LIMITS.maxAssessmentSummaryLength,
	);
	const conditions = validateStringList(input.conditions, "conditions");
	const reviewLimitations = Array.isArray(reviewRecord.limitations) ? reviewRecord.limitations : [];
	const reviewUnresolved = Array.isArray(reviewRecord.unresolved) ? reviewRecord.unresolved : [];
	const limitations = mergeUniqueStrings(validateStringList(input.limitations, "limitations"), reviewLimitations);
	const unresolved = mergeUniqueStrings(validateStringList(input.unresolved, "unresolved"), reviewUnresolved);
	const negativeResults = validateStringList(input.negativeResults, "negativeResults");
	const evidenceRefs = validateEvidenceRefs(input.evidenceRefs);
	const reviewOutcomeText = typeof reviewRecord.outcome === "string" ? reviewRecord.outcome.trim() : "";
	const reviewOutcomeLower = reviewOutcomeText.toLowerCase();
	const reviewVerdictNonPositive = ["negative", "inconclusive", "fail", "blocked"].includes(reviewRecord.verdict);
	const reviewVerdictConditional = ["pass_with_conditions", "conditional"].includes(reviewRecord.verdict);
	const reviewOutcomeNonPositive = ["negative", "inconclusive", "fail", "blocked"].includes(reviewOutcomeLower);
	const reviewOutcomeIsPositive = reviewOutcomeLower.length === 0 || reviewOutcomeLower === "positive";
	const reviewHasGaps = reviewLimitations.length > 0 || reviewUnresolved.length > 0;
	const reviewHardNonPositive = reviewVerdictNonPositive || reviewOutcomeNonPositive;
	const reviewConstrained =
		reviewHardNonPositive || reviewVerdictConditional || !reviewOutcomeIsPositive || reviewHasGaps;
	const verdictConditional = ["pass_with_conditions", "conditional"].includes(verdict);
	if (reviewHardNonPositive && (verdict === "pass" || verdictConditional)) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`close verdict ${verdict} cannot upgrade non-positive latest review (verdict ${reviewRecord.verdict}${reviewOutcomeText ? `, outcome ${reviewOutcomeText}` : ""})`,
			{ reviewVerdict: reviewRecord.verdict, reviewOutcome: reviewOutcomeText || null },
		);
	}
	if (reviewConstrained && verdict === "pass") {
		throw new WorkflowOperationError(
			"CONFLICT",
			"close verdict pass cannot override conditional/limited latest review constraints",
			{
				reviewVerdict: reviewRecord.verdict,
				reviewOutcome: reviewOutcomeText || null,
				reviewLimitations: reviewLimitations.length,
				reviewUnresolved: reviewUnresolved.length,
			},
		);
	}
	const closeHasGaps = workCompletion !== "done" || unresolved.length > 0 || limitations.length > 0;
	const scopeConstrained = reviewConstrained || closeHasGaps || verdict !== "pass";
	const positiveForbidden = scopeConstrained;
	const acceptanceScopeInput = (input as unknown as Record<string, unknown>).acceptanceScope;
	let acceptanceScope: CloseAcceptanceScope;
	if (acceptanceScopeInput !== undefined) {
		if (
			typeof acceptanceScopeInput !== "string" ||
			!(CLOSE_ACCEPTANCE_SCOPES as readonly string[]).includes(acceptanceScopeInput)
		) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`acceptanceScope must be one of ${CLOSE_ACCEPTANCE_SCOPES.join("|")}`,
			);
		}
		acceptanceScope = acceptanceScopeInput as CloseAcceptanceScope;
	} else {
		acceptanceScope = scopeConstrained ? "limited" : "full";
	}
	if (acceptanceScope === "full" && scopeConstrained) {
		throw new WorkflowOperationError(
			"CONFLICT",
			"full acceptanceScope conflicts with a constrained/limited result (review constraints, limitations, unresolved items, incomplete work or non-pass verdict)",
			{
				verdict,
				workCompletion,
				reviewVerdict: reviewRecord.verdict,
				reviewOutcome: reviewOutcomeText || null,
				limitations: limitations.length,
				unresolved: unresolved.length,
			},
		);
	}
	const outcomeInput = (input as unknown as Record<string, unknown>).outcome;
	let outcome: string;
	if (outcomeInput !== undefined) {
		if (
			typeof outcomeInput !== "string" ||
			outcomeInput.trim().length === 0 ||
			outcomeInput.length > 64 ||
			/[\p{Cc}\p{Cf}\p{Zs}\p{Zl}\p{Zp}]/u.test(outcomeInput)
		) {
			throw new WorkflowOperationError("INVALID_INPUT", "outcome must be a single-line string within 64 chars");
		}
		outcome = outcomeInput.trim();
		if (outcome.toLowerCase() === "positive" && positiveForbidden) {
			throw new WorkflowOperationError(
				"CONFLICT",
				"positive outcome conflicts with constrained/conditional/limited results",
				{
					verdict,
					workCompletion,
					reviewVerdict: reviewRecord.verdict,
					reviewOutcome: reviewOutcomeText || null,
					limitations: limitations.length,
					unresolved: unresolved.length,
				},
			);
		}
	} else {
		if (verdict === "pass") {
			outcome = positiveForbidden ? "limited" : "positive";
		} else if (verdict === "pass_with_conditions" || verdict === "conditional") {
			outcome = "conditional";
		} else {
			outcome = verdict;
		}
	}

	const summaryRelativePath = `${phaseDir.relativePath}/${node.id}-SUMMARY.md`;
	const closeRelativePath = `${phaseDir.relativePath}/${CLOSE_RECORD_FILE_NAME}`;
	const summaryContent = buildSummaryContent({
		phaseId: node.id,
		title: node.title,
		verdict,
		acceptanceScope,
		outcome,
		planId: plan.planId,
		planHash,
		reviewPath: reviewRelativePath(phaseDir.relativePath),
		reviewHash,
		reviewedStateHash: loaded.stateHash,
		contentHash,
		summary,
		assessmentSummary,
		conditions,
		limitations,
		unresolved,
		negativeResults,
		evidenceRefs,
		evidenceBasis: buildEvidenceBasisLines(paths, node.id),
	});
	const extraSummaryLines: string[] = [];
	if (workCompletion !== "done") extraSummaryLines.push(`- Work completion: ${workCompletion}`);
	if (note) extraSummaryLines.push("", "## Note", "", note);
	const finalSummaryContent =
		extraSummaryLines.length > 0
			? `${summaryContent}${summaryContent.endsWith("\n") ? "" : "\n"}${extraSummaryLines.join("\n")}\n`
			: summaryContent;
	const summaryHash = sha256Ref(finalSummaryContent);
	const closeId = `CL-${node.id}-${sha256Hex(
		[
			node.id,
			plan.planId,
			planHash,
			summaryHash,
			reviewHash,
			loaded.stateHash,
			contentHash,
			verdict,
			acceptanceScope,
			outcome,
		].join("\n"),
	).slice(0, 12)}`;

	const previewDigest = computeDigest({
		op: "close",
		phaseId: node.id,
		closeId,
		planId: plan.planId,
		planHash,
		summaryHash,
		reviewHash,
		reviewedStateHash: loaded.stateHash,
		contentHash,
		verdict,
		acceptanceScope,
		outcome,
		workCompletion,
		note,
		summary,
		assessmentSummary,
		conditions,
		limitations,
		unresolved,
		negativeResults,
		evidenceRefs,
		baseStateHash: loaded.stateHash,
	});

	const now = clock.now();
	const closeRecord: CloseRecord = {
		schemaVersion: CLOSE_RECORD_SCHEMA_VERSION,
		id: closeId,
		phaseId: node.id,
		closedAt: now,
		workCompletion,
		note,
		planHash,
		summaryHash,
		reviewHash,
		reviewedStateHash: loaded.stateHash,
		contentHash,
		verdict,
		acceptanceScope,
		outcome,
		conditions,
		limitations,
		unresolved,
		negativeResults,
		evidenceRefs,
		confirm: { previewDigest, baseStateHash: loaded.stateHash },
	};
	const closeContent = `${JSON.stringify(closeRecord, null, 2)}\n`;

	const negativeForSynthesis = negativeResults.length > 0 ? negativeResults : verdict === "negative" ? [summary] : [];
	const limitForSynthesis = [...conditions, ...limitations, ...unresolved];
	const baseNodeStatus: WorkflowNode = { ...node, status: "accepted" };
	let nextState: PgStateV1 = {
		...loaded.state,
		workflow: {
			...loaded.state.workflow,
			nodes: loaded.state.workflow.nodes.map((item) => (item.id === node.id ? baseNodeStatus : item)),
		},
		currentSynthesis: {
			...loaded.state.currentSynthesis,
			negativeResults: addSynthesisNotes(
				loaded.state.currentSynthesis.negativeResults,
				negativeForSynthesis,
				node.id,
				summaryRelativePath,
				PG_STATE_LIMITS.negativeResults,
			),
			limitsAndOpen: addSynthesisNotes(
				loaded.state.currentSynthesis.limitsAndOpen,
				limitForSynthesis,
				node.id,
				summaryRelativePath,
				PG_STATE_LIMITS.limitsAndOpen,
			),
		},
	};
	nextState = withUpdatedAt(
		appendRecentActivity(
			nextState,
			{
				nodeId: node.id,
				kind: "accept",
				summary: `phase ${node.id} accepted by user (verdict ${verdict})`.slice(
					0,
					PG_STATE_LIMITS.activitySummaryLength,
				),
				ref: closeRelativePath,
			},
			now,
		),
		now,
	);
	validateStateOrThrow(nextState, "close candidate state failed validation");

	return {
		phaseId: node.id,
		closeId,
		planId: plan.planId,
		planPath: plan.relativePath,
		planHash,
		summaryPath: summaryRelativePath,
		closePath: closeRelativePath,
		summaryHash,
		reviewPath: reviewRelativePath(phaseDir.relativePath),
		reviewHash,
		reviewedStateHash: loaded.stateHash,
		contentHash,
		verdict,
		acceptanceScope,
		outcome,
		limitations,
		unresolved,
		summaryContent: finalSummaryContent,
		closeRecord,
		previousStatus: node.status,
		nextStatus: "accepted",
		changed: true,
		previewDigest,
		baseStateHash: loaded.stateHash,
		summary: `close phase ${node.id} (verdict ${verdict}, scope ${acceptanceScope}) -> accepted; write ${summaryRelativePath} and ${closeRelativePath}`,
		upcomingState: nextState,
		fileWrites: [
			{ relativePath: summaryRelativePath, content: finalSummaryContent },
			{ relativePath: closeRelativePath, content: closeContent },
		],
	};
}

export function previewClose(
	input: CloseInput,
	options: { readonly clock?: ClockPort } = {},
): WorkflowResult<ClosePreview> {
	try {
		if (typeof input.projectRoot !== "string" || input.projectRoot.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is required");
		}
		validatePhaseId(input.phaseId);
		const paths = resolveStoragePaths(input.projectRoot);
		const clock = options.clock ?? createDefaultClock();
		return okRead(buildClosePreview(input, paths, clock));
	} catch (error) {
		return failFromError(error);
	}
}

export async function applyClose(
	input: CloseInput & { readonly confirm: ConfirmBinding; readonly actor: WorkflowActor },
	options: { readonly clock?: ClockPort } = {},
): Promise<WorkflowResult<CloseApplyResult>> {
	const baseClock = options.clock ?? createDefaultClock();
	try {
		if (!isWorkflowActor(input.actor)) {
			throw new WorkflowOperationError("INVALID_INPUT", "invalid workflow actor (fail-closed)", { field: "actor" });
		}
		if (input.actor.kind !== "user") {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"close requires a host user actor (AI/owner actors are rejected)",
				{ actorKind: input.actor.kind },
			);
		}
		if (!input.confirm || typeof input.confirm.previewDigest !== "string") {
			throw new WorkflowOperationError("CONFIRM_REQUIRED", "explicit confirmation binding is required");
		}
		if (typeof input.projectRoot !== "string" || input.projectRoot.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is required");
		}
		validatePhaseId(input.phaseId);
		const paths = resolveStoragePaths(input.projectRoot);
		const frozenNow = baseClock.now();
		const clock: ClockPort = { now: () => frozenNow };
		const preview = buildClosePreview(input, paths, clock);
		if (input.confirm.baseStateHash !== preview.baseStateHash) {
			throw new WorkflowOperationError("CONFLICT", "baseStateHash does not match current state");
		}
		if (input.confirm.previewDigest !== preview.previewDigest) {
			throw new WorkflowOperationError("CONFLICT", "previewDigest does not match current close preview");
		}
		const result = await finishApplyWithState({
			paths,
			clock,
			preview,
			actor: input.actor,
			op: "close",
			baseStateHash: preview.baseStateHash,
			recheckPreview: () => {
				const fresh = buildClosePreview(input, paths, clock);
				return { previewDigest: fresh.previewDigest, baseStateHash: fresh.baseStateHash };
			},
			syncDocs: true,
		});
		if (!result.ok) return result;
		return okCommitted<CloseApplyResult>({
			phaseId: preview.phaseId,
			closeId: preview.closeId,
			closeRecordPath: preview.closePath,
			closePath: preview.closePath,
			summaryPath: preview.summaryPath,
			stateHash: result.data.stateHash,
			status: "accepted",
			verdict: preview.verdict,
			acceptanceScope: preview.acceptanceScope,
			outcome: preview.outcome,
			limitations: preview.limitations,
			unresolved: preview.unresolved,
			planId: preview.planId,
			planHash: preview.planHash,
			summaryHash: preview.summaryHash,
			reviewHash: preview.reviewHash,
			reviewedStateHash: preview.reviewedStateHash,
			contentHash: preview.contentHash,
			changed: result.data.changed,
			...(result.data.backupRef ? { backupRef: result.data.backupRef } : {}),
		});
	} catch (error) {
		return failFromError(error);
	}
}
