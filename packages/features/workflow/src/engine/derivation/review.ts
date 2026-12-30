import { materialRoot, type TaskRef } from "../code/task.ts";
// Advisory derivation reviews (blind / audit / proof) and proof validation.
//
// Reports are written under phases/<phaseDir>/reviews/ and never touch the P0
// REVIEW.json. Every report is advisory:true, acceptance:false. Proof mode/pass
// requires a structural proof (claim/steps/assumptions/limits/verdict) plus an
// explicit user marker; missing or AI markers fail closed before any write.

import type { ClockPort, ConfirmBinding, WorkflowActor, WorkflowResult } from "../contracts/ports.ts";

import { WorkflowOperationError } from "../contracts/ports.ts";

import { ISO_DATE_TIME_PATTERN, PLAN_ID_PATTERN, type WorkflowNode } from "../contracts/state.ts";

import { findNode, findPhaseDirectory } from "../phase/index.ts";

import { failFromError, okRead } from "../result.ts";

import { computeDigest, createDefaultClock, loadStateOrThrow } from "../state/owner.ts";

import { resolveStoragePaths, type StoragePaths, sanitizeRelativePath } from "../storage/index.ts";

import { readDerivationBrief } from "./brief.ts";

import { readDerivationCheckpointState } from "./checkpoint.ts";

import { applyArtifactWrites, formatArtifactJson, hashText, inspectArtifact } from "./fs-tx.ts";

import { DERIVATION_PROOF_VERDICTS, validateDerivationProof } from "./proof.ts";

import { computeDerivationStaleReasons, currentDerivationHashes, type DerivationStaleReason } from "./staleness.ts";

export const DERIVATION_REVIEW_SCHEMA_VERSION = "pg-derivation-review-1" as const;

export const DERIVATION_REVIEW_MODES = ["blind", "audit", "proof"] as const;

export type DerivationReviewMode = (typeof DERIVATION_REVIEW_MODES)[number];

export const DERIVATION_REVIEW_VERDICTS = DERIVATION_PROOF_VERDICTS;

export type DerivationReviewVerdict = (typeof DERIVATION_REVIEW_VERDICTS)[number];

export const DERIVATION_REVIEW_LIMITS = {
	maxSummaryChars: 4000,
	maxListItems: 128,
	maxListItemChars: 2000,
	maxEvidenceRefs: 64,
	maxRefChars: 500,
	maxReportBytes: 512 * 1024,
} as const;

export interface DerivationReviewFinding {
	readonly message: string;
	readonly classification?: string;
	readonly severity?: string;
	readonly locator?: string;
	readonly version?: string;
	readonly evidenceRefs?: readonly string[];
}

export interface DerivationReviewReport {
	readonly schemaVersion: typeof DERIVATION_REVIEW_SCHEMA_VERSION;
	readonly kind: "derivation";
	readonly phaseId: string;
	readonly nodeId: string;
	readonly mode: DerivationReviewMode;
	readonly advisory: true;
	readonly acceptance: false;
	readonly reviewedStateHash: string;
	readonly verdict: DerivationReviewVerdict;
	readonly assumptions: readonly string[];
	readonly limits: readonly string[];
	readonly checkpoint: readonly string[];
	readonly evidenceRefs: readonly string[];
	readonly findings: readonly DerivationReviewFinding[];
	readonly uncovered: readonly string[];
	readonly exemptions: readonly string[];
	readonly claim?: string;
	readonly steps?: readonly string[];
	readonly proofUserApproved?: boolean;
	readonly summary?: string;
	readonly reviewer?: string;
	readonly planId?: string;
	readonly checkpointEntryHash?: string;
	readonly conventions?: readonly string[];
	readonly briefHash?: string | null;
	readonly conventionsHash?: string | null;
	readonly planPath?: string | null;
	readonly planHash?: string | null;
	readonly sameSource?: boolean;
	readonly blindSpot?: string;
	readonly projectionHash?: string;
	readonly contextFresh?: boolean;
	readonly candidateVisible?: boolean;
	readonly independentBlind?: boolean;
	readonly locator?: string;
	readonly version?: string;
	readonly recordedAt: string;
	readonly reportHash: string;
}

export interface DerivationReviewPreview {
	readonly previewDigest: string;
	readonly baseStateHash: string;
	readonly phaseId: string;
	readonly nodeId: string;
	readonly mode: DerivationReviewMode;
	readonly verdict: DerivationReviewVerdict;
	readonly advisory: true;
	readonly acceptance: false;
	readonly proofUserApproved?: boolean;
	readonly conventions: readonly string[];
	readonly briefHash: string | null;
	readonly conventionsHash: string | null;
	readonly planPath: string | null;
	readonly planHash: string | null;
	readonly staleReasons: readonly DerivationStaleReason[];
	readonly sameSource?: boolean;
	readonly blindSpot?: string;
	readonly projectionHash?: string;
	readonly contextFresh?: boolean;
	readonly candidateVisible?: boolean;
	readonly independentBlind?: boolean;
	readonly targetPath: string;
	readonly mirrorPath: string;
	readonly content: string;
	readonly report: DerivationReviewReport;
	readonly exists: boolean;
	readonly changed: boolean;
	readonly warnings: readonly string[];
	readonly summary: string;
}

const PLACEHOLDER_PATTERN = /^(?:todo|tbd|fixme|placeholder|lorem ipsum|待补|待定|占位|未填写|\.{3,}|…+)$/i;

const STATE_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

type PlainRecord = Record<string, unknown>;

const REPORT_KEYS = new Set([
	"schemaVersion",
	"kind",
	"phaseId",
	"nodeId",
	"mode",
	"advisory",
	"acceptance",
	"reviewedStateHash",
	"verdict",
	"assumptions",
	"limits",
	"checkpoint",
	"evidenceRefs",
	"findings",
	"uncovered",
	"exemptions",
	"claim",
	"steps",
	"proofUserApproved",
	"summary",
	"reviewer",
	"planId",
	"planHash",
	"checkpointEntryHash",
	"conventions",
	"briefHash",
	"conventionsHash",
	"planPath",
	"planHash",
	"sameSource",
	"blindSpot",
	"projectionHash",
	"contextFresh",
	"candidateVisible",
	"independentBlind",
	"locator",
	"version",
	"recordedAt",
	"reportHash",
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

function parseTextList(raw: unknown, field: string, maxItems = DERIVATION_REVIEW_LIMITS.maxListItems): string[] {
	if (raw === undefined || raw === null) return [];
	const rawItems: unknown[] = Array.isArray(raw) ? raw : [raw];
	const values: string[] = [];
	for (const item of rawItems) {
		if (typeof item !== "string") {
			throw new WorkflowOperationError("INVALID_INPUT", `derivation review field ${field} entries must be strings`);
		}
		if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(item)) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`derivation review field ${field} contains control characters`,
			);
		}
		for (const line of item.split(/\r?\n/)) {
			const stripped = stripBullet(line);
			if (stripped.length === 0) continue;
			if (isPlaceholderText(stripped)) {
				throw new WorkflowOperationError("INVALID_INPUT", `derivation review field ${field} is placeholder-only`);
			}
			if (stripped.length > DERIVATION_REVIEW_LIMITS.maxListItemChars) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					`derivation review field ${field} entry exceeds ${DERIVATION_REVIEW_LIMITS.maxListItemChars} chars`,
				);
			}
			values.push(stripped);
		}
	}
	if (values.length > maxItems) {
		throw new WorkflowOperationError("INVALID_INPUT", `derivation review field ${field} exceeds ${maxItems} items`);
	}
	return values;
}

function parseEvidenceRefs(raw: unknown): string[] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", "derivation review evidenceRefs must be an array");
	}
	if (raw.length > DERIVATION_REVIEW_LIMITS.maxEvidenceRefs) {
		throw new WorkflowOperationError("INVALID_INPUT", "derivation review evidenceRefs exceeds limit");
	}
	const out: string[] = [];
	for (const item of raw) {
		if (isPlainRecord(item)) {
			const refRaw = item.ref ?? item.source ?? item.locator;
			if (typeof refRaw !== "string") {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					"derivation review evidenceRefs object requires ref, source, or locator",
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
				combined.length > DERIVATION_REVIEW_LIMITS.maxRefChars ||
				/[\u0000-\u001f\u007f]/.test(combined)
			) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					"derivation review evidenceRefs contains an invalid entry",
				);
			}
			out.push(combined);
			continue;
		}
		if (typeof item !== "string") {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"derivation review evidenceRefs entries must be strings or {ref|locator, locator?, version?} objects",
			);
		}
		const ref = item.trim();
		if (ref.length === 0 || ref.length > DERIVATION_REVIEW_LIMITS.maxRefChars || /[\u0000-\u001f\u007f]/.test(ref)) {
			throw new WorkflowOperationError("INVALID_INPUT", "derivation review evidenceRefs contains an invalid entry");
		}
		if (!/^https?:\/\//i.test(ref)) {
			try {
				sanitizeRelativePath(ref);
			} catch {
				throw new WorkflowOperationError(
					"PATH_DENIED",
					`derivation review evidenceRef must be a safe relative path or http(s) URL: ${ref}`,
				);
			}
		}
		out.push(ref);
	}
	return out;
}

function normalizeFindings(raw: unknown): DerivationReviewFinding[] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", "derivation review findings must be an array");
	}
	if (raw.length > DERIVATION_REVIEW_LIMITS.maxListItems) {
		throw new WorkflowOperationError("INVALID_INPUT", "derivation review findings exceeds limit");
	}
	const out: DerivationReviewFinding[] = [];
	for (const item of raw) {
		if (typeof item === "string") {
			const message = item.trim();
			if (message.length === 0 || /[\u0000-\u001f\u007f]/.test(message)) {
				throw new WorkflowOperationError("INVALID_INPUT", "derivation review finding string is invalid");
			}
			out.push({ message, classification: "semantic" });
			continue;
		}
		if (!isPlainRecord(item)) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"derivation review findings entries must be strings or objects",
			);
		}
		for (const key of Object.keys(item)) {
			if (/accept|approv/i.test(key)) {
				throw new WorkflowOperationError("INVALID_INPUT", `derivation review finding cannot declare ${key}`);
			}
		}
		const messageRaw =
			typeof item.message === "string"
				? item.message
				: typeof item.summary === "string"
					? item.summary
					: typeof item.description === "string"
						? item.description
						: undefined;
		if (messageRaw === undefined || messageRaw.trim().length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "derivation review finding requires message");
		}
		if (
			typeof messageRaw === "string" &&
			(/[\u0000-\u001f\u007f]/.test(messageRaw) || messageRaw.length > DERIVATION_REVIEW_LIMITS.maxListItemChars)
		) {
			throw new WorkflowOperationError("INVALID_INPUT", "derivation review finding message is invalid");
		}
		const finding: Record<string, unknown> = { message: (messageRaw as string).trim() };
		for (const key of ["classification", "severity", "locator", "version"] as const) {
			if (item[key] !== undefined && typeof item[key] !== "string") {
				throw new WorkflowOperationError("INVALID_INPUT", `derivation review finding ${key} must be a string`);
			}
			if (typeof item[key] === "string" && (item[key] as string).trim().length > 0) {
				if ((item[key] as string).length > DERIVATION_REVIEW_LIMITS.maxListItemChars) {
					throw new WorkflowOperationError("INVALID_INPUT", `derivation review finding ${key} is too long`);
				}
				if (/[\u0000-\u001f\u007f]/.test(item[key] as string)) {
					throw new WorkflowOperationError(
						"INVALID_INPUT",
						`derivation review finding ${key} contains control chars`,
					);
				}
				finding[key] = (item[key] as string).trim();
			}
		}
		if (item.evidenceRefs !== undefined) {
			finding.evidenceRefs = parseEvidenceRefs(item.evidenceRefs);
		}
		out.push(finding as unknown as DerivationReviewFinding);
	}
	return out;
}

function normalizeVerdict(raw: unknown): DerivationReviewVerdict {
	if (raw === undefined) return "inconclusive";
	if (typeof raw !== "string" || raw.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "derivation review verdict must be a non-empty string");
	}
	const normalized = raw.trim().toLowerCase();
	if (normalized.includes("accept") || normalized.includes("验收")) {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			"derivation review verdict must not declare acceptance; only inconclusive, fail, or pass",
		);
	}
	if (!(DERIVATION_REVIEW_VERDICTS as readonly string[]).includes(normalized)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`derivation review verdict must be one of ${DERIVATION_REVIEW_VERDICTS.join("|")}`,
		);
	}
	return normalized as DerivationReviewVerdict;
}

function normalizeMode(raw: unknown): DerivationReviewMode {
	if (typeof raw !== "string" || !(DERIVATION_REVIEW_MODES as readonly string[]).includes(raw)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`derivation review mode must be one of ${DERIVATION_REVIEW_MODES.join("|")}`,
		);
	}
	return raw as DerivationReviewMode;
}

function computeReportHash(unsigned: Record<string, unknown>): string {
	return computeDigest(unsigned);
}

export function validateDerivationReviewReport(raw: unknown): {
	readonly valid: boolean;
	readonly errors: readonly string[];
	readonly report?: DerivationReviewReport;
} {
	const errors: string[] = [];
	if (!isPlainRecord(raw)) {
		return { valid: false, errors: ["derivation review report must be an object"] };
	}
	for (const key of Object.keys(raw)) {
		if (!REPORT_KEYS.has(key)) errors.push(`unsupported derivation review report field: ${key}`);
	}
	if (raw.schemaVersion !== DERIVATION_REVIEW_SCHEMA_VERSION) errors.push("invalid schemaVersion");
	if (raw.kind !== "derivation") errors.push("kind must be derivation");
	if (typeof raw.phaseId !== "string" || typeof raw.nodeId !== "string" || raw.phaseId !== raw.nodeId) {
		errors.push("phaseId/nodeId invalid");
	}
	if (typeof raw.mode !== "string" || !(DERIVATION_REVIEW_MODES as readonly string[]).includes(raw.mode)) {
		errors.push("mode invalid");
	}
	if (raw.advisory !== true) errors.push("advisory must be true");
	if (raw.acceptance !== false) errors.push("acceptance must be false");
	if (typeof raw.reviewedStateHash !== "string" || !STATE_HASH_PATTERN.test(raw.reviewedStateHash)) {
		errors.push("reviewedStateHash invalid");
	}
	if (typeof raw.verdict !== "string" || !(DERIVATION_REVIEW_VERDICTS as readonly string[]).includes(raw.verdict)) {
		errors.push("verdict invalid");
	}
	for (const key of [
		"assumptions",
		"limits",
		"checkpoint",
		"evidenceRefs",
		"findings",
		"uncovered",
		"exemptions",
	] as const) {
		if (!Array.isArray(raw[key])) errors.push(`${key} must be an array`);
	}
	if (raw.mode === "proof") {
		if (typeof raw.proofUserApproved !== "boolean") errors.push("proof report requires proofUserApproved boolean");
		if (raw.verdict === "pass" && raw.proofUserApproved !== true) {
			errors.push("proof pass report requires explicit user approval marker");
		}
	} else if (raw.proofUserApproved !== undefined) {
		errors.push("proofUserApproved is only valid in proof mode");
	}
	if (raw.conventions !== undefined) {
		if (!Array.isArray(raw.conventions) || raw.conventions.some((item) => typeof item !== "string")) {
			errors.push("conventions must be an array of strings");
		}
	}
	for (const key of ["briefHash", "conventionsHash", "planHash"] as const) {
		const value = raw[key];
		if (value !== undefined && value !== null && (typeof value !== "string" || !STATE_HASH_PATTERN.test(value))) {
			errors.push(`${key} invalid`);
		}
	}
	if (raw.planPath !== undefined && raw.planPath !== null) {
		if (typeof raw.planPath !== "string" || raw.planPath.length === 0 || raw.planPath.length > 500) {
			errors.push("planPath invalid");
		} else {
			try {
				sanitizeRelativePath(raw.planPath);
			} catch {
				errors.push("planPath is not a safe relative path");
			}
		}
	}
	for (const key of ["sameSource", "contextFresh", "candidateVisible", "independentBlind"] as const) {
		if (raw[key] !== undefined && typeof raw[key] !== "boolean") errors.push(`${key} must be a boolean`);
	}
	for (const key of ["blindSpot", "projectionHash", "locator", "version"] as const) {
		const value = raw[key];
		if (
			value !== undefined &&
			(typeof value !== "string" ||
				value.trim().length === 0 ||
				value.length > DERIVATION_REVIEW_LIMITS.maxListItemChars ||
				/[\u0000-\u001f\u007f]/.test(value))
		) {
			errors.push(`${key} invalid`);
		}
	}
	if (typeof raw.recordedAt !== "string" || !ISO_DATE_TIME_PATTERN.test(raw.recordedAt)) {
		errors.push("recordedAt invalid");
	}
	if (typeof raw.reportHash !== "string" || !STATE_HASH_PATTERN.test(raw.reportHash)) {
		errors.push("reportHash invalid");
	}
	if (errors.length > 0) return { valid: false, errors };
	const unsigned: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (key === "reportHash") continue;
		unsigned[key] = value;
	}
	const computed = computeReportHash(unsigned);
	if (computed !== raw.reportHash) {
		return { valid: false, errors: ["reportHash does not match report content (tampered)"] };
	}
	return { valid: true, errors: [], report: raw as unknown as DerivationReviewReport };
}

interface ReviewPaths {
	readonly targetPath: string;
	readonly mirrorPath: string;
}

function reviewPathsFor(phaseDirRelative: string, mode: DerivationReviewMode, proofAction: boolean): ReviewPaths {
	if (proofAction) {
		return {
			targetPath: `${phaseDirRelative}/reviews/DERIVATION-PROOF.json`,
			mirrorPath: `${phaseDirRelative}/reviews/DERIVATION-REVIEW-proof.json`,
		};
	}
	return {
		targetPath: `${phaseDirRelative}/reviews/DERIVATION-REVIEW-${mode}.json`,
		mirrorPath: `${phaseDirRelative}/reviews/DERIVATION-REVIEW.json`,
	};
}

function buildProofInputFromPayload(payload: PlainRecord): PlainRecord {
	const proofObj = isPlainRecord(payload.proof) ? payload.proof : {};
	const reportObj = isPlainRecord(payload.report) ? payload.report : {};
	const out: PlainRecord = {};
	const keys = [
		"claim",
		"steps",
		"assumptions",
		"limits",
		"verdict",
		"uncovered",
		"exemptions",
		"proofMarker",
		"approvalMarker",
		"approvedBy",
		"approved_by",
		"userApproved",
		"user_approved",
		"approval",
		"summary",
		"nodeKind",
		"node_kind",
	] as const;
	for (const key of keys) {
		if (reportObj[key] !== undefined) out[key] = reportObj[key];
		if (proofObj[key] !== undefined) out[key] = proofObj[key];
		if (out[key] === undefined && payload[key] !== undefined) out[key] = payload[key];
	}
	if (out.verdict === undefined && payload.outcome !== undefined) out.verdict = payload.outcome;
	return out;
}

interface IndependenceFields {
	readonly sameSource?: boolean;
	readonly blindSpot?: string;
	readonly projectionHash?: string;
	readonly contextFresh?: boolean;
	readonly candidateVisible?: boolean;
}

function readIndependenceValue(
	payload: PlainRecord,
	reportObj: PlainRecord,
	proofObj: PlainRecord,
	key: string,
): unknown {
	const values: unknown[] = [];
	for (const source of [payload, reportObj, proofObj]) {
		if (hasDefinedRecord(source, key) && source[key] !== null) values.push(source[key]);
	}
	if (values.length === 0) return undefined;
	for (const value of values.slice(1)) {
		if (value !== values[0]) {
			throw new WorkflowOperationError("INVALID_INPUT", `conflicting derivation review independence field: ${key}`);
		}
	}
	return values[0];
}

function hasDefinedRecord(record: PlainRecord, key: string): boolean {
	return Object.hasOwn(record, key) && record[key] !== undefined;
}

function parseIndependenceFields(
	payload: PlainRecord,
	reportObj: PlainRecord,
	proofObj: PlainRecord,
): IndependenceFields {
	const out: {
		sameSource?: boolean;
		blindSpot?: string;
		projectionHash?: string;
		contextFresh?: boolean;
		candidateVisible?: boolean;
	} = {};
	for (const key of ["sameSource", "contextFresh", "candidateVisible"] as const) {
		const value = readIndependenceValue(payload, reportObj, proofObj, key);
		if (value === undefined) continue;
		if (typeof value !== "boolean") {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`derivation review independence field ${key} must be boolean`,
			);
		}
		out[key] = value;
	}
	for (const key of ["blindSpot", "projectionHash"] as const) {
		const value = readIndependenceValue(payload, reportObj, proofObj, key);
		if (value === undefined) continue;
		if (typeof value !== "string" || value.trim().length === 0) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`derivation review independence field ${key} must be a non-empty string`,
			);
		}
		const trimmed = value.trim();
		if (trimmed.length > DERIVATION_REVIEW_LIMITS.maxListItemChars || /[\u0000-\u001f\u007f]/.test(trimmed)) {
			throw new WorkflowOperationError("INVALID_INPUT", `derivation review independence field ${key} is invalid`);
		}
		out[key] = trimmed;
	}
	return out;
}

function validateExistingReportIfPresent(paths: StoragePaths, relativePath: string): void {
	const existing = inspectArtifact(paths, relativePath, DERIVATION_REVIEW_LIMITS.maxReportBytes);
	if (!existing.exists || existing.content === null) return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(existing.content);
	} catch {
		throw new WorkflowOperationError("STATE_CORRUPT", `${relativePath} is not valid JSON (tampered)`);
	}
	const validation = validateDerivationReviewReport(parsed);
	if (!validation.valid) {
		throw new WorkflowOperationError(
			"STATE_CORRUPT",
			`${relativePath} failed report validation (tampered): ${validation.errors[0] ?? "invalid"}`,
			{ errors: validation.errors },
		);
	}
}

function buildReviewPreview(
	paths: StoragePaths,
	payload: PlainRecord,
	clock: ClockPort,
	options: { readonly proofAction: boolean },
): DerivationReviewPreview {
	const phaseId = payload.phaseId;
	if (typeof phaseId !== "string" || phaseId.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "derivation review requires phaseId");
	}
	const loaded = loadStateOrThrow(paths);
	const node = findNode(loaded.state, phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
	const phaseDir = findPhaseDirectory(paths, phaseId);
	if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${phaseId}`);
	if (node.kind !== "derivation") {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			`derivation review requires a derivation phase, got ${node.kind}`,
			{ phaseId: node.id, expected: "derivation", actual: node.kind, reason: "node_kind_mismatch" },
		);
	}
	if (node.status === "accepted" || node.status === "archived") {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			`phase ${node.id} status ${node.status} does not allow derivation review writes`,
			{ phaseId: node.id, status: node.status, reason: "node_status_blocked" },
		);
	}
	const mode = options.proofAction ? "proof" : normalizeMode(payload.mode);
	const proofObj = isPlainRecord(payload.proof) ? payload.proof : {};
	const reportObj = isPlainRecord(payload.report) ? payload.report : {};
	const verdictInput =
		payload.verdict ??
		reportObj.verdict ??
		proofObj.verdict ??
		(typeof payload.outcome === "string" ? payload.outcome : undefined);
	const declaredVerdict = normalizeVerdict(verdictInput);
	const warnings: string[] = [];
	let assumptions: string[] = [];
	let limits: string[] = [];
	let steps: string[] | undefined;
	let claim: string | undefined;
	let uncovered: string[] = [];
	let exemptions: string[] = [];
	let proofUserApproved: boolean | undefined;
	let verdict: DerivationReviewVerdict = declaredVerdict;

	const markerPresent =
		payload.proofMarker !== undefined ||
		payload.approvalMarker !== undefined ||
		proofObj.proofMarker !== undefined ||
		proofObj.approvalMarker !== undefined ||
		reportObj.proofMarker !== undefined ||
		reportObj.approvalMarker !== undefined ||
		reportObj.approvedBy !== undefined ||
		reportObj.approved_by !== undefined ||
		reportObj.userApproved !== undefined ||
		reportObj.user_approved !== undefined;
	if (mode === "proof") {
		const proofInput = buildProofInputFromPayload(payload);
		proofInput.verdict = verdictInput ?? proofInput.verdict;
		const proof = validateDerivationProof(proofInput);
		if (!proof.valid) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`derivation proof failed validation: ${proof.errors[0] ?? "invalid proof"}`,
				{
					errors: proof.errors,
					valid: false,
					verdict: proof.verdict,
					proofUserApproved: proof.userApproved,
					requirements: proof.requirements,
				},
			);
		}
		assumptions = [...proof.assumptions];
		limits = [...proof.limits];
		steps = [...proof.steps];
		claim = proof.claim ?? undefined;
		uncovered = [...proof.uncovered];
		exemptions = [...proof.exemptions];
		proofUserApproved = proof.userApproved;
		verdict = proof.verdict as DerivationReviewVerdict;
		warnings.push(...proof.warnings);
	} else {
		if (markerPresent) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"proof/approval markers are only valid in proof mode (blind/audit are advisory without user proof marker)",
			);
		}
		if (declaredVerdict === "pass") {
			warnings.push("advisory review pass verdict does not imply acceptance or proof pass");
		}
		assumptions = parseTextList(payload.assumptions ?? reportObj.assumptions, "assumptions");
		limits = parseTextList(payload.limits ?? reportObj.limits, "limits");
		steps =
			payload.steps !== undefined || reportObj.steps !== undefined
				? parseTextList(payload.steps ?? reportObj.steps, "steps")
				: undefined;
		claim =
			typeof payload.claim === "string"
				? payload.claim
				: typeof reportObj.claim === "string"
					? reportObj.claim
					: undefined;
		uncovered = parseTextList(payload.uncovered ?? reportObj.uncovered, "uncovered");
	}

	let checkpointInfo: ReturnType<typeof readDerivationCheckpointState> | null = null;
	try {
		const cp = readDerivationCheckpointState(paths, node.id, payload);
		if (cp.exists) checkpointInfo = cp;
	} catch (error) {
		if (error instanceof WorkflowOperationError && error.code === "STATE_CORRUPT") throw error;
	}
	if (checkpointInfo?.exists && checkpointInfo.checkpoint) {
		const cp = checkpointInfo.checkpoint;
		if (assumptions.length === 0) assumptions = [...cp.hypotheses];
		if (limits.length === 0) limits = [...cp.limits];
		if (checkpointInfo.stale) {
			warnings.push("latest DERIVATION-CHECKPOINT is stale against current state");
		}
	} else {
		warnings.push("no DERIVATION-CHECKPOINT found; review uses supplied context only");
	}
	let briefFields: { conventions: readonly string[]; assumptions: readonly string[] } | null = null;
	try {
		const brief = readDerivationBrief(paths, node.id, payload);
		if (brief.exists && brief.validation?.fields) briefFields = brief.validation.fields;
	} catch {
		briefFields = null;
	}
	if (assumptions.length === 0 && briefFields) assumptions = [...briefFields.assumptions, ...briefFields.conventions];
	if (limits.length === 0 && briefFields) limits = [...briefFields.conventions];

	const summaryRaw =
		payload.summary !== undefined
			? payload.summary
			: typeof reportObj.summary === "string"
				? reportObj.summary
				: typeof proofObj.summary === "string"
					? proofObj.summary
					: undefined;
	let summary: string | undefined;
	if (summaryRaw !== undefined) {
		if (
			typeof summaryRaw !== "string" ||
			summaryRaw.trim().length === 0 ||
			summaryRaw.length > DERIVATION_REVIEW_LIMITS.maxSummaryChars ||
			/[\u0000-\u001f\u007f]/.test(summaryRaw)
		) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"derivation review summary must be a bounded non-empty string",
			);
		}
		summary = summaryRaw.trim();
	}
	const reviewerRaw = payload.reviewer ?? reportObj.reviewer;
	const reviewer = typeof reviewerRaw === "string" && reviewerRaw.trim().length > 0 ? reviewerRaw.trim() : undefined;
	const evidenceRefs = parseEvidenceRefs(
		payload.evidenceRefs !== undefined ? payload.evidenceRefs : reportObj.evidenceRefs,
	);
	const findings = normalizeFindings(payload.findings !== undefined ? payload.findings : reportObj.findings);
	let checkpointItems = parseTextList(
		payload.checked !== undefined
			? payload.checked
			: reportObj.checkpoint !== undefined
				? reportObj.checkpoint
				: payload.steps !== undefined
					? payload.steps
					: checkpointInfo?.checkpoint?.checkpoint,
		"checkpoint",
	);
	if (checkpointItems.length === 0) checkpointItems = [summary ?? `derivation ${mode} review`];

	let conventions = parseTextList(
		payload.conventions !== undefined ? payload.conventions : reportObj.conventions,
		"conventions",
	);
	if (conventions.length === 0 && briefFields) conventions = [...briefFields.conventions];
	const independence = parseIndependenceFields(payload, reportObj, proofObj);
	const topLocatorRaw = payload.locator !== undefined ? payload.locator : reportObj.locator;
	if (topLocatorRaw !== undefined && topLocatorRaw !== null) {
		if (
			typeof topLocatorRaw !== "string" ||
			topLocatorRaw.trim().length === 0 ||
			/[\u0000-\u001f\u007f]/.test(topLocatorRaw)
		) {
			throw new WorkflowOperationError("INVALID_INPUT", "derivation review locator must be a non-empty string");
		}
	}
	const topVersionRaw = payload.version !== undefined ? payload.version : reportObj.version;
	if (topVersionRaw !== undefined && topVersionRaw !== null) {
		if (
			typeof topVersionRaw !== "string" ||
			topVersionRaw.trim().length === 0 ||
			/[\u0000-\u001f\u007f]/.test(topVersionRaw)
		) {
			throw new WorkflowOperationError("INVALID_INPUT", "derivation review version must be a non-empty string");
		}
	}
	const topLocator = typeof topLocatorRaw === "string" ? topLocatorRaw.trim() : undefined;
	const topVersion = typeof topVersionRaw === "string" ? topVersionRaw.trim() : undefined;
	let independentBlind: boolean | undefined;
	if (mode === "blind") {
		const claimed =
			independence.sameSource === false &&
			independence.contextFresh === true &&
			independence.candidateVisible === false;
		// Engine-side payload fields cannot prove a fresh isolated context or a
		// sealed blind projection. Record claimed metadata only; never certify
		// independent blind review without host-verifiable isolation evidence.
		independentBlind = false;
		if (claimed) {
			warnings.push(
				"blind review claims isolation metadata (sameSource:false, contextFresh:true, candidateVisible:false) but the engine cannot independently verify the projection/context; recorded as advisory ordinary review, not an independent blind proof",
			);
		} else {
			warnings.push(
				"blind review lacks isolation evidence (sameSource:false, contextFresh:true, candidateVisible:false); it is advisory and not an independent blind derivation proof",
			);
		}
	}
	const currentHashes = currentDerivationHashes(paths, node, loaded.stateHash, payload);
	const recordedPlanPath = currentHashes.planPath ?? checkpointInfo?.checkpoint?.planPath ?? null;
	const recordedPlanHash = currentHashes.planHash ?? checkpointInfo?.checkpoint?.planHash ?? null;

	const reportId = payload.planId ?? node.keyInfo.currentPlan;
	const planId = typeof reportId === "string" && PLAN_ID_PATTERN.test(reportId) ? reportId : undefined;
	const reportUnsigned: Record<string, unknown> = {
		schemaVersion: DERIVATION_REVIEW_SCHEMA_VERSION,
		kind: "derivation",
		phaseId: node.id,
		nodeId: node.id,
		mode,
		advisory: true,
		acceptance: false,
		reviewedStateHash: loaded.stateHash,
		verdict,
		assumptions,
		limits,
		checkpoint: checkpointItems,
		evidenceRefs,
		findings,
		uncovered,
		exemptions,
		conventions,
		briefHash: currentHashes.briefHash,
		conventionsHash: currentHashes.conventionsHash,
		planPath: recordedPlanPath,
		planHash: recordedPlanHash,
		...(claim !== undefined ? { claim } : {}),
		...(steps !== undefined ? { steps } : {}),
		...(mode === "proof" ? { proofUserApproved: proofUserApproved === true } : {}),
		...(mode === "blind" && independentBlind !== undefined ? { independentBlind } : {}),
		...(independence.sameSource !== undefined ? { sameSource: independence.sameSource } : {}),
		...(independence.blindSpot !== undefined ? { blindSpot: independence.blindSpot } : {}),
		...(independence.projectionHash !== undefined ? { projectionHash: independence.projectionHash } : {}),
		...(independence.contextFresh !== undefined ? { contextFresh: independence.contextFresh } : {}),
		...(independence.candidateVisible !== undefined ? { candidateVisible: independence.candidateVisible } : {}),
		...(topLocator !== undefined ? { locator: topLocator } : {}),
		...(topVersion !== undefined ? { version: topVersion } : {}),
		...(summary !== undefined ? { summary } : {}),
		...(reviewer !== undefined ? { reviewer } : {}),
		...(planId !== undefined ? { planId } : {}),
		...(checkpointInfo?.checkpoint ? { checkpointEntryHash: checkpointInfo.checkpoint.entryHash } : {}),
		recordedAt: loaded.state.updatedAt,
	};
	void clock;
	const reportHash = computeReportHash(reportUnsigned);
	const report = { ...reportUnsigned, reportHash } as unknown as DerivationReviewReport;
	const validation = validateDerivationReviewReport(report);
	if (!validation.valid) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`built derivation review report failed validation: ${validation.errors[0] ?? "invalid"}`,
			{ errors: validation.errors },
		);
	}
	const pathsInfo = reviewPathsFor(
		materialRoot(paths, node, phaseDir.relativePath, payload, true),
		mode,
		options.proofAction,
	);
	const content = formatArtifactJson(report);
	validateExistingReportIfPresent(paths, pathsInfo.targetPath);
	validateExistingReportIfPresent(paths, pathsInfo.mirrorPath);
	const existingTarget = inspectArtifact(paths, pathsInfo.targetPath, DERIVATION_REVIEW_LIMITS.maxReportBytes);
	const existingMirror = inspectArtifact(paths, pathsInfo.mirrorPath, DERIVATION_REVIEW_LIMITS.maxReportBytes);
	const changed = existingTarget.content !== content || existingMirror.content !== content;
	let existingStaleReasons: DerivationStaleReason[] = [];
	if (existingTarget.exists && existingTarget.content !== null) {
		try {
			const parsedExisting = JSON.parse(existingTarget.content);
			const existingValidation = validateDerivationReviewReport(parsedExisting);
			if (existingValidation.valid && existingValidation.report) {
				existingStaleReasons = staleReasonsForReport(
					paths,
					node,
					loaded.stateHash,
					existingValidation.report,
					payload,
				);
			}
		} catch {
			existingStaleReasons = [];
		}
	}
	if (existingStaleReasons.length > 0) {
		warnings.push(`existing review report is stale: ${existingStaleReasons.join(", ")}`);
	}
	const previewDigest = computeDigest({
		targetPath: pathsInfo.targetPath,
		op: options.proofAction ? "derivation.proof.preview-v1" : "derivation.review.preview-v1",
		phaseId: node.id,
		mode,
		verdict,
		advisory: true,
		acceptance: false,
		proofUserApproved: proofUserApproved === true,
		independentBlind: independentBlind === true,
		reportHash,
		contentHash: hashText(content),
		existingTargetHash: existingTarget.contentHash,
		existingMirrorHash: existingMirror.contentHash,
		baseStateHash: loaded.stateHash,
	});
	const label = options.proofAction ? "derivation proof" : `derivation review (${mode})`;
	return {
		previewDigest,
		baseStateHash: loaded.stateHash,
		phaseId: node.id,
		nodeId: node.id,
		mode,
		verdict,
		advisory: true,
		acceptance: false,
		...(mode === "proof" ? { proofUserApproved: proofUserApproved === true } : {}),
		conventions,
		briefHash: currentHashes.briefHash,
		conventionsHash: currentHashes.conventionsHash,
		planPath: recordedPlanPath,
		planHash: recordedPlanHash,
		staleReasons: existingStaleReasons,
		...(independence.sameSource !== undefined ? { sameSource: independence.sameSource } : {}),
		...(independence.blindSpot !== undefined ? { blindSpot: independence.blindSpot } : {}),
		...(independence.projectionHash !== undefined ? { projectionHash: independence.projectionHash } : {}),
		...(independence.contextFresh !== undefined ? { contextFresh: independence.contextFresh } : {}),
		...(independence.candidateVisible !== undefined ? { candidateVisible: independence.candidateVisible } : {}),
		...(mode === "blind" && independentBlind !== undefined ? { independentBlind } : {}),
		targetPath: pathsInfo.targetPath,
		mirrorPath: pathsInfo.mirrorPath,
		content,
		report,
		exists: existingTarget.exists,
		changed,
		warnings,
		summary: `${options.proofAction ? "record" : "write"} advisory ${label} (${verdict}) for phase ${node.id} at ${pathsInfo.targetPath}`,
	};
}

function staleReasonsForReport(
	paths: StoragePaths,
	node: WorkflowNode,
	stateHash: string,
	report: DerivationReviewReport,
	payload: TaskRef = {},
): DerivationStaleReason[] {
	const recorded: {
		stateHash?: string | null;
		briefHash?: string | null;
		conventionsHash?: string | null;
		planPath?: string | null;
		planHash?: string | null;
	} = {};
	if (report.reviewedStateHash !== undefined) recorded.stateHash = report.reviewedStateHash;
	if (report.briefHash !== undefined) recorded.briefHash = report.briefHash;
	if (report.conventionsHash !== undefined) recorded.conventionsHash = report.conventionsHash;
	if (report.planPath !== undefined) recorded.planPath = report.planPath;
	if (report.planHash !== undefined) recorded.planHash = report.planHash;
	return computeDerivationStaleReasons(paths, node, stateHash, recorded, payload).staleReasons;
}

export function computeDerivationReviewStaleReasons(
	paths: StoragePaths,
	phaseId: string,
	report: DerivationReviewReport,
	payload: TaskRef = {},
): readonly DerivationStaleReason[] {
	const loaded = loadStateOrThrow(paths);
	const node = findNode(loaded.state, phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
	return staleReasonsForReport(paths, node, loaded.stateHash, report, payload);
}

export function previewDerivationReview(
	projectRoot: string,
	payload: Record<string, unknown>,
	options: { readonly clock?: ClockPort } = {},
): WorkflowResult<DerivationReviewPreview> {
	try {
		const paths = resolveStoragePaths(projectRoot);
		const clock = options.clock ?? createDefaultClock();
		return okRead(buildReviewPreview(paths, payload, clock, { proofAction: false }));
	} catch (error) {
		return failFromError(error);
	}
}

export function previewDerivationProofAction(
	projectRoot: string,
	payload: Record<string, unknown>,
	options: { readonly clock?: ClockPort } = {},
): WorkflowResult<DerivationReviewPreview> {
	try {
		const paths = resolveStoragePaths(projectRoot);
		const clock = options.clock ?? createDefaultClock();
		return okRead(buildReviewPreview(paths, payload, clock, { proofAction: true }));
	} catch (error) {
		return failFromError(error);
	}
}

async function applyReviewLike(
	projectRoot: string,
	payload: Record<string, unknown>,
	confirm: ConfirmBinding,
	actor: WorkflowActor,
	options: { readonly clock?: ClockPort; readonly proofAction: boolean },
): Promise<WorkflowResult<Record<string, unknown>>> {
	const clock = options.clock ?? createDefaultClock();
	try {
		if (actor.kind === "ai") {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"derivation review/proof apply requires a user or owner actor; ai is not allowed",
			);
		}
		const paths = resolveStoragePaths(projectRoot);
		const preview = buildReviewPreview(paths, payload, clock, { proofAction: options.proofAction });
		if (
			(preview.proofUserApproved === true || (options.proofAction && preview.verdict === "pass")) &&
			actor.kind !== "user"
		) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"derivation proof pass requires a host user actor; owner/ai actors may only write non-pass advisory reports",
			);
		}
		const phaseDir = findPhaseDirectory(paths, preview.phaseId);
		if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found: ${preview.phaseId}`);
		const writeResult = await applyArtifactWrites({
			paths,
			clock,
			op: options.proofAction ? "derivation.proof" : `derivation.review.${preview.mode}`,
			baseStateHash: preview.baseStateHash,
			confirm,
			previewDigest: preview.previewDigest,
			recheckPreview: () => {
				const fresh = buildReviewPreview(paths, payload, clock, { proofAction: options.proofAction });
				return { previewDigest: fresh.previewDigest, baseStateHash: fresh.baseStateHash };
			},
			writes: [
				{ relativePath: preview.targetPath, content: preview.content },
				{ relativePath: preview.mirrorPath, content: preview.content },
			],
			createDirs: [preview.targetPath.slice(0, preview.targetPath.lastIndexOf("/"))],
		});
		if (!writeResult.ok) return writeResult;
		return {
			ok: true,
			outcome: "committed",
			data: {
				phaseId: preview.phaseId,
				nodeId: preview.nodeId,
				mode: preview.mode,
				verdict: preview.verdict,
				advisory: preview.advisory,
				acceptance: preview.acceptance,
				...(preview.proofUserApproved !== undefined ? { proofUserApproved: preview.proofUserApproved } : {}),
				conventions: preview.conventions,
				hashes: {
					briefHash: preview.briefHash,
					conventionsHash: preview.conventionsHash,
					planPath: preview.planPath,
					planHash: preview.planHash,
				},
				staleReasons: [],
				replacedStaleReasons: preview.staleReasons,
				...(preview.sameSource !== undefined ? { sameSource: preview.sameSource } : {}),
				...(preview.blindSpot !== undefined ? { blindSpot: preview.blindSpot } : {}),
				...(preview.projectionHash !== undefined ? { projectionHash: preview.projectionHash } : {}),
				...(preview.contextFresh !== undefined ? { contextFresh: preview.contextFresh } : {}),
				...(preview.candidateVisible !== undefined ? { candidateVisible: preview.candidateVisible } : {}),
				...(preview.independentBlind !== undefined ? { independentBlind: preview.independentBlind } : {}),
				report: preview.report,
				reportHash: preview.report.reportHash,
				targetPath: preview.targetPath,
				mirrorPath: preview.mirrorPath,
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

export async function applyDerivationReview(
	projectRoot: string,
	payload: Record<string, unknown>,
	confirm: ConfirmBinding,
	actor: WorkflowActor,
	options: { readonly clock?: ClockPort } = {},
): Promise<WorkflowResult<Record<string, unknown>>> {
	return applyReviewLike(projectRoot, payload, confirm, actor, { ...options, proofAction: false });
}

export async function applyDerivationProof(
	projectRoot: string,
	payload: Record<string, unknown>,
	confirm: ConfirmBinding,
	actor: WorkflowActor,
	options: { readonly clock?: ClockPort } = {},
): Promise<WorkflowResult<Record<string, unknown>>> {
	return applyReviewLike(projectRoot, payload, confirm, actor, { ...options, proofAction: true });
}

export function readPersistedDerivationReport(
	paths: StoragePaths,
	relativePath: string,
	payload: TaskRef = {},
): {
	readonly exists: boolean;
	readonly report: DerivationReviewReport | null;
	readonly contentHash: string | null;
	readonly staleReasons: readonly DerivationStaleReason[];
	readonly warnings: readonly string[];
} {
	const artifact = inspectArtifact(paths, relativePath, DERIVATION_REVIEW_LIMITS.maxReportBytes);
	if (!artifact.exists || artifact.content === null) {
		return {
			exists: false,
			report: null,
			contentHash: null,
			staleReasons: [],
			warnings: [`${relativePath} does not exist`],
		};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(artifact.content);
	} catch {
		throw new WorkflowOperationError("STATE_CORRUPT", `${relativePath} is not valid JSON (tampered)`);
	}
	const validation = validateDerivationReviewReport(parsed);
	if (!validation.valid || !validation.report) {
		throw new WorkflowOperationError(
			"STATE_CORRUPT",
			`${relativePath} failed report validation (tampered): ${validation.errors[0] ?? "invalid"}`,
			{ errors: validation.errors },
		);
	}
	let staleReasons: readonly DerivationStaleReason[] = [];
	try {
		const loaded = loadStateOrThrow(paths);
		const node = findNode(loaded.state, validation.report.phaseId);
		if (node) staleReasons = staleReasonsForReport(paths, node, loaded.stateHash, validation.report, payload);
	} catch {
		staleReasons = [];
	}
	return {
		exists: true,
		report: validation.report,
		contentHash: artifact.contentHash,
		staleReasons,
		warnings: staleReasons.length > 0 ? [`${relativePath} is stale: ${staleReasons.join(", ")}`] : [],
	};
}
