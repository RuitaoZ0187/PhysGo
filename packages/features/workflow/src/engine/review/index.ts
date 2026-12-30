// P0 review module: read-only machine review + advisory latest-only review record
// + scientific-content hash used for review staleness (S13/S14).
//
// Boundaries:
// - previewReview is strictly read-only (no lock, no backup, no writes).
// - Review records live at phases/<phaseDir>/REVIEW.json (schemaVersion pg-review-1),
//   latest-only, advisory: true, acceptance: false. They never write acceptance.
// - Writes go through previewReviewRecord/applyReviewRecord using the shared
//   PreviewBase/finishApplyWithState transaction helper (backup + atomic + readback).
// - Scientific content hash depends only on plan/work/records/assumption content;
//   focus/todos/activity changes never change it.

import { join } from "node:path";
import {
	type ClockPort,
	type ConfirmBinding,
	isWorkflowActor,
	type WorkflowActor,
	WorkflowOperationError,
	type WorkflowResult,
} from "../contracts/ports.ts";
import {
	ISO_DATE_TIME_PATTERN,
	NODE_ID_PATTERN,
	PG_STATE_LIMITS,
	type PgStateV1,
	RELATIVE_PATH_PATTERN,
	RESULT_REF_PATTERN,
	type WorkflowNode,
} from "../contracts/state.ts";
import { listFormalDiscussions } from "../discussions/formal.ts";
import { parseDiscussionEntries } from "../discussions/index.ts";
import { existsSync, lstatSync, readdirSync, readFileSync, type Stats } from "../files.ts";

import { type FileWriteSpec, finishApplyWithState, type PreviewBase } from "../op-helpers.ts";

import { checkCurrentPlanResolution, findNode, findPhaseDirectory, resolveCurrentPlan } from "../phase/index.ts";

import { failFromError, okCommitted, okRead } from "../result.ts";

import {
	appendRecentActivity,
	computeDigest,
	computeStateHash,
	createDefaultClock,
	loadStateOrThrow,
	withUpdatedAt,
} from "../state/owner.ts";

import { validatePgStateV1 } from "../state/validate.ts";

import {
	canonicalJson,
	formatJson,
	readProjectFile,
	resolvePathInsideRoot,
	resolveStoragePaths,
	type StoragePaths,
	sha256Hex,
} from "../storage/index.ts";

export const REVIEW_RECORD_SCHEMA_VERSION = "pg-review-1" as const;

export const REVIEW_RECORD_FILE_NAME = "REVIEW.json" as const;

export const REVIEW_KINDS = [
	"content",
	"code",
	"derivation",
	"peer",
	"computation",
	"manuscript",
	"literature",
	"general",
] as const;

export type ReviewKind = (typeof REVIEW_KINDS)[number];

export const REVIEW_SEVERITIES = ["info", "low", "medium", "high", "critical"] as const;

export type ReviewSeverity = (typeof REVIEW_SEVERITIES)[number];

export const REVIEW_FINDING_CLASSES = ["machine", "semantic"] as const;

export type ReviewFindingClass = (typeof REVIEW_FINDING_CLASSES)[number];

export const VERIFY_VERDICTS = ["pass", "fail", "uncovered", "waived"] as const;

export type VerifyVerdict = (typeof VERIFY_VERDICTS)[number];

export const REVIEW_VERDICTS = [
	"pass",
	"pass_with_conditions",
	"conditional",
	"inconclusive",
	"fail",
	"negative",
	"blocked",
] as const;

export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

export const REVIEW_LIMITS = {
	maxSummaryLength: 20_000,
	maxFindings: 256,
	maxFindingTextLength: 4_000,
	maxUncovered: 128,
	maxUncoveredTextLength: 1_000,
	maxRefs: 64,
	maxRefLength: 500,
	maxPayloadBytes: 256 * 1024,
	maxReviewFileBytes: 512 * 1024,
} as const;

export interface ReviewFinding {
	readonly severity?: ReviewSeverity | string;
	readonly message: string;
	readonly classification?: ReviewFindingClass | string;
	readonly locator?: string;
	readonly evidenceRefs?: readonly string[];
	readonly [key: string]: unknown;
}

export interface ReviewValidationError {
	readonly code: string;
	readonly path: string;
	readonly message: string;
}

export interface ReviewRecord {
	readonly schemaVersion: typeof REVIEW_RECORD_SCHEMA_VERSION;
	readonly phaseId: string;
	readonly kind: ReviewKind;
	readonly verdict: ReviewVerdict;
	readonly advisory: true;
	readonly acceptance: false;
	readonly summary: string;
	readonly findings: readonly ReviewFinding[];
	readonly uncovered: readonly string[];
	readonly reviewedStateHash: string;
	readonly contentHash: string;
	readonly refs: readonly string[];
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly outcome?: string;
	readonly limitations?: readonly string[];
	readonly unresolved?: readonly string[];
	readonly criteria?: readonly Record<string, unknown>[];
	readonly provenance?: Readonly<Record<string, unknown>>;
	readonly staleReasons?: readonly string[];
	readonly planCriteria?: readonly string[];
	readonly provenanceVerified?: boolean;
}

export interface ScientificContentRef {
	readonly kind: "plan" | "work" | "artifact" | "record" | "claim-source" | "discussion" | "state";
	readonly path: string;
	readonly sha256: string | null;
}

export interface ReviewMachineCheck {
	readonly id: string;
	readonly classification: "machine";
	readonly status: VerifyVerdict;
	readonly detail: string;
	readonly path?: string;
	readonly details?: Readonly<Record<string, unknown>>;
}

export interface LatestReviewState {
	readonly exists: boolean;
	readonly path: string | null;
	readonly record: ReviewRecord | null;
	readonly reviewedStateHash: string | null;
	readonly contentHash: string | null;
	readonly stale: boolean;
	readonly staleReasons: readonly string[];
	readonly stateHashMatches: boolean | null;
	readonly validationErrors: readonly ReviewValidationError[];
}

export interface ReviewReadInput {
	readonly projectRoot: string;
	readonly phaseId: string;
	readonly kind?: ReviewKind;
	readonly payload?: unknown;
}

export interface ReviewPreviewReport {
	readonly readOnly: true;
	readonly advisory: true;
	readonly acceptance: false;
	readonly phaseId: string;
	readonly nodeId: string;
	readonly planId: string | null;
	readonly kind: ReviewKind;
	readonly stateHash: string;
	readonly baseStateHash: string;
	readonly contentHash: string;
	readonly scienceHash: string;
	readonly contentRefs: readonly ScientificContentRef[];
	readonly machineChecks: readonly ReviewMachineCheck[];
	readonly machineFindings: readonly ReviewMachineCheck[];
	readonly semanticGuidance: {
		readonly advisory: true;
		readonly acceptance: false;
		readonly uncovered: readonly string[];
		readonly checklist: readonly string[];
	};
	readonly uncovered: readonly string[];
	readonly semanticUncovered: readonly string[];
	readonly latestReview: LatestReviewState;
	readonly latestReviewRecord: ReviewRecord | null;
	readonly latestReviewStale: boolean;
	readonly reviewExists: boolean;
	readonly semanticReview: {
		readonly advisory: true;
		readonly acceptance: false;
		readonly payload: unknown;
	};
}

export interface ReviewRecordInput {
	readonly projectRoot: string;
	readonly phaseId: string;
	readonly kind?: ReviewKind;
	readonly verdict?: ReviewVerdict;
	readonly summary: string;
	readonly findings?: readonly (string | Record<string, unknown>)[];
	readonly uncovered?: readonly string[];
	readonly refs?: readonly string[];
	readonly outcome?: string;
	readonly limitations?: readonly string[];
	readonly unresolved?: readonly string[];
	readonly criteria?: readonly Record<string, unknown>[];
	readonly provenance?: Readonly<Record<string, unknown>>;
	readonly staleReasons?: readonly string[];
	readonly planCriteria?: readonly string[];
	readonly reviewerDispatchId?: string;
	readonly reviewMode?: string;
	readonly independenceClaimed?: boolean;
	readonly sameSource?: boolean;
	readonly provenanceVerified?: boolean;
}

export interface ReviewRecordPreview extends PreviewBase {
	readonly phaseId: string;
	readonly kind: ReviewKind;
	readonly verdict: ReviewVerdict;
	readonly targetPath: string;
	readonly relativePath: string;
	readonly recordPath: string;
	readonly record: ReviewRecord;
	readonly contentHash: string;
	readonly reviewedStateHash: string;
	readonly changed: boolean;
	readonly upcomingState: PgStateV1;
	readonly fileWrites: readonly FileWriteSpec[];
	readonly warnings: readonly string[];
}

export interface ReviewRecordApplyResult {
	readonly phaseId: string;
	readonly kind: ReviewKind;
	readonly verdict: ReviewVerdict;
	readonly targetPath: string;
	readonly relativePath: string;
	readonly recordPath: string;
	readonly record: ReviewRecord;
	readonly contentHash: string;
	readonly reviewedStateHash: string;
	readonly stateHash: string;
	readonly changed: boolean;
	readonly backupRef?: string;
}

export interface ReviewRecordReadResult {
	readonly exists: boolean;
	readonly path: string | null;
	readonly record: ReviewRecord | null;
	readonly raw: string | null;
	readonly validationErrors: readonly ReviewValidationError[];
}

function sha256Ref(value: string | Uint8Array): string {
	return `sha256:${sha256Hex(value)}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isReviewKind(value: unknown): value is ReviewKind {
	return typeof value === "string" && (REVIEW_KINDS as readonly string[]).includes(value);
}

function isReviewVerdict(value: unknown): value is ReviewVerdict {
	return typeof value === "string" && (REVIEW_VERDICTS as readonly string[]).includes(value);
}

function isForbiddenAcceptanceVerdict(value: unknown): boolean {
	return value === "acceptance" || value === "accepted";
}

function requiredText(value: unknown, name: string, max: number): string {
	if (typeof value !== "string") throw new WorkflowOperationError("INVALID_INPUT", `${name} must be a string`);
	if (value.includes("\u0000")) throw new WorkflowOperationError("INVALID_INPUT", `${name} contains NUL`);
	const trimmed = value.trim();
	if (trimmed.length === 0) throw new WorkflowOperationError("INVALID_INPUT", `${name} must be non-empty`);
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

function validateStringList(value: unknown, name: string, maxItems: number, maxLength: number): readonly string[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) throw new WorkflowOperationError("INVALID_INPUT", `${name} must be an array`);
	if (value.length > maxItems) throw new WorkflowOperationError("INVALID_INPUT", `${name} exceeds ${maxItems} items`);
	const out: string[] = [];
	for (const item of value) {
		if (typeof item !== "string")
			throw new WorkflowOperationError("INVALID_INPUT", `${name} entries must be strings`);
		if (item.includes("\u0000")) throw new WorkflowOperationError("INVALID_INPUT", `${name} entry contains NUL`);
		if (item.length > maxLength)
			throw new WorkflowOperationError("INVALID_INPUT", `${name} entry exceeds ${maxLength} chars`);
		const trimmed = item.trim();
		if (trimmed.length === 0) throw new WorkflowOperationError("INVALID_INPUT", `${name} entries must be non-empty`);
		out.push(item);
	}
	return out;
}

function validateRefs(value: unknown, name = "refs"): readonly string[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) throw new WorkflowOperationError("INVALID_INPUT", `${name} must be an array`);
	if (value.length > REVIEW_LIMITS.maxRefs) {
		throw new WorkflowOperationError("INVALID_INPUT", `${name} exceeds ${REVIEW_LIMITS.maxRefs} items`);
	}
	const out: string[] = [];
	for (const item of value) {
		if (
			typeof item !== "string" ||
			item.length === 0 ||
			item.length > REVIEW_LIMITS.maxRefLength ||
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
		out.push(item);
	}
	return out;
}

function validateFindings(value: unknown): readonly ReviewFinding[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) throw new WorkflowOperationError("INVALID_INPUT", "findings must be an array");
	if (value.length > REVIEW_LIMITS.maxFindings) {
		throw new WorkflowOperationError("INVALID_INPUT", `findings exceeds ${REVIEW_LIMITS.maxFindings} items`);
	}
	const out: ReviewFinding[] = [];
	for (const item of value) {
		if (typeof item === "string") {
			const message = requiredText(item, "findings entry", REVIEW_LIMITS.maxFindingTextLength);
			out.push({ message });
			continue;
		}
		if (!isPlainRecord(item)) {
			throw new WorkflowOperationError("INVALID_INPUT", "findings entries must be strings or objects");
		}
		const source =
			item.message !== undefined ? item.message : item.summary !== undefined ? item.summary : item.description;
		const message = requiredText(source, "finding.message", REVIEW_LIMITS.maxFindingTextLength);
		const severity = optionalText(item.severity, "finding.severity", 64) ?? undefined;
		const classification = optionalText(item.classification, "finding.classification", 64) ?? undefined;
		if (classification !== undefined && !(REVIEW_FINDING_CLASSES as readonly string[]).includes(classification)) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`finding.classification must be one of ${REVIEW_FINDING_CLASSES.join("|")}`,
			);
		}
		const locator = optionalText(item.locator, "finding.locator", 1_000) ?? undefined;
		const evidenceRefs =
			item.evidenceRefs !== undefined ? validateRefs(item.evidenceRefs, "finding.evidenceRefs") : undefined;
		const normalized: Record<string, unknown> = { ...item, message };
		if (severity !== undefined) normalized.severity = severity;
		if (classification !== undefined) normalized.classification = classification;
		if (locator !== undefined) normalized.locator = locator;
		if (evidenceRefs !== undefined) normalized.evidenceRefs = evidenceRefs;
		const keys = Object.keys(normalized);
		if (!keys.some((key) => key === "severity")) normalized.severity = "info";
		out.push(normalized as ReviewFinding);
	}
	const serialized = JSON.stringify(out);
	if (serialized.length > REVIEW_LIMITS.maxPayloadBytes) {
		throw new WorkflowOperationError("INVALID_INPUT", "findings payload exceeds size limit");
	}
	return out;
}

function validateUncovered(value: unknown): readonly string[] {
	if (value === undefined || value === null) return [];
	return validateStringList(value, "uncovered", REVIEW_LIMITS.maxUncovered, REVIEW_LIMITS.maxUncoveredTextLength);
}

function validatePayload(value: unknown): unknown {
	if (value === undefined || value === null) return undefined;
	if (!isPlainRecord(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", "review payload must be a plain object");
	}
	if (Object.hasOwn(value, "advisory") && value.advisory !== true) {
		throw new WorkflowOperationError("INVALID_INPUT", "semantic review payload must be advisory: true");
	}
	if (Object.hasOwn(value, "acceptance") && value.acceptance !== false) {
		throw new WorkflowOperationError("INVALID_INPUT", "semantic review payload must never set acceptance");
	}
	if (Object.hasOwn(value, "accepted") && value.accepted !== false) {
		throw new WorkflowOperationError("INVALID_INPUT", "semantic review payload must never set accepted");
	}
	if (isForbiddenAcceptanceVerdict(value.verdict) || isForbiddenAcceptanceVerdict(value.decision)) {
		throw new WorkflowOperationError("INVALID_INPUT", "semantic review verdict cannot be acceptance/accepted");
	}
	let serialized: string;
	try {
		serialized = JSON.stringify(value);
	} catch {
		throw new WorkflowOperationError("INVALID_INPUT", "review payload is not serializable");
	}
	if (serialized.length > REVIEW_LIMITS.maxPayloadBytes) {
		throw new WorkflowOperationError("INVALID_INPUT", "review payload exceeds size limit");
	}
	return value;
}

const REVIEW_PROVENANCE_KEYS = ["reviewerDispatchId", "reviewMode", "independenceClaimed", "sameSource"] as const;

function optionalReviewFields(
	raw: Record<string, unknown>,
): Pick<
	ReviewRecord,
	| "outcome"
	| "limitations"
	| "unresolved"
	| "criteria"
	| "provenance"
	| "staleReasons"
	| "planCriteria"
	| "provenanceVerified"
> {
	const out: Record<string, unknown> = {};
	if (raw.outcome !== undefined) {
		const outcome = optionalText(raw.outcome, "outcome", 64);
		if (outcome === null || /[\p{Cc}\p{Cf}\p{Zs}\p{Zl}\p{Zp}]/u.test(outcome)) {
			throw new WorkflowOperationError("INVALID_INPUT", "outcome must be a single-line string within 64 chars");
		}
		out.outcome = outcome;
	}
	if (raw.limitations !== undefined) {
		out.limitations = validateStringList(raw.limitations, "limitations", 64, 4000);
	}
	if (raw.unresolved !== undefined) {
		out.unresolved = validateStringList(raw.unresolved, "unresolved", 64, 4000);
	}
	if (raw.staleReasons !== undefined) {
		out.staleReasons = validateStringList(raw.staleReasons, "staleReasons", 64, 500);
	}
	if (raw.criteria !== undefined) {
		if (!Array.isArray(raw.criteria) || raw.criteria.length > REVIEW_LIMITS.maxFindings) {
			throw new WorkflowOperationError("INVALID_INPUT", "criteria must be an array within limit");
		}
		const criteria: Record<string, unknown>[] = [];
		const seenIds = new Set<string>();
		for (const item of raw.criteria) {
			if (!isPlainRecord(item)) {
				throw new WorkflowOperationError("INVALID_INPUT", "criteria entries must be objects");
			}
			const rawId = item.criterion_id ?? item.criterionId ?? item.id;
			if (rawId !== undefined && rawId !== null) {
				if (typeof rawId !== "string" || !/^C\d+$/.test(rawId)) {
					throw new WorkflowOperationError(
						"INVALID_INPUT",
						`criteria criterion_id must match ^C\\d+$ (got ${String(rawId).slice(0, 40)})`,
					);
				}
				if (seenIds.has(rawId)) {
					throw new WorkflowOperationError("INVALID_INPUT", `duplicate criteria id: ${rawId}`);
				}
				seenIds.add(rawId);
			}
			criteria.push(structuredClone(item));
		}
		if (JSON.stringify(criteria).length > REVIEW_LIMITS.maxPayloadBytes) {
			throw new WorkflowOperationError("INVALID_INPUT", "criteria payload exceeds size limit");
		}
		out.criteria = criteria;
	}
	if (raw.planCriteria !== undefined) {
		const planned = validateStringList(raw.planCriteria, "planCriteria", 256, 120);
		const seenPlanned = new Set<string>();
		for (const id of planned) {
			if (!/^C\d+$/.test(id)) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					`planCriteria entries must match ^C\\d+$ (got ${id.slice(0, 40)})`,
				);
			}
			if (seenPlanned.has(id)) {
				throw new WorkflowOperationError("INVALID_INPUT", `duplicate planCriteria id: ${id}`);
			}
			seenPlanned.add(id);
		}
		out.planCriteria = planned;
	}
	if (out.planCriteria !== undefined && out.criteria !== undefined) {
		const criteriaIds = (out.criteria as Record<string, unknown>[]).map((item) =>
			String(item.criterion_id ?? item.criterionId ?? item.id ?? ""),
		);
		const idSet = new Set(criteriaIds);
		const planned = out.planCriteria as string[];
		if (
			criteriaIds.some((id) => id.length === 0) ||
			idSet.size !== criteriaIds.length ||
			planned.length !== criteriaIds.length ||
			planned.some((id) => !idSet.has(id))
		) {
			throw new WorkflowOperationError("INVALID_INPUT", "criteria must align with planCriteria C* ids");
		}
	}
	let hasProvenance = false;
	const rawProvenance: Record<string, unknown> = {};
	if (raw.provenance !== undefined && raw.provenance !== null) {
		hasProvenance = true;
		if (!isPlainRecord(raw.provenance)) {
			throw new WorkflowOperationError("INVALID_INPUT", "provenance must be an object");
		}
		for (const key of Object.keys(raw.provenance)) {
			if (!(REVIEW_PROVENANCE_KEYS as readonly string[]).includes(key)) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					`provenance only allows ${REVIEW_PROVENANCE_KEYS.join("|")}`,
				);
			}
		}
		Object.assign(rawProvenance, raw.provenance);
	}
	for (const key of REVIEW_PROVENANCE_KEYS) {
		if (raw[key] !== undefined) {
			hasProvenance = true;
			if (rawProvenance[key] !== undefined && rawProvenance[key] !== raw[key]) {
				throw new WorkflowOperationError("INVALID_INPUT", `conflicting provenance.${key}`);
			}
			rawProvenance[key] = raw[key];
		}
	}
	if (raw.provenanceVerified !== undefined) {
		if (typeof raw.provenanceVerified !== "boolean") {
			throw new WorkflowOperationError("INVALID_INPUT", "provenanceVerified must be boolean");
		}
		if (raw.provenanceVerified === true) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"provenanceVerified cannot be true: dispatch ledger verification is unavailable",
			);
		}
	}
	if (hasProvenance) {
		const provenance: Record<string, unknown> = {};
		for (const key of ["reviewerDispatchId", "reviewMode"] as const) {
			if (rawProvenance[key] !== undefined) {
				const text = requiredText(rawProvenance[key], `provenance.${key}`, key === "reviewerDispatchId" ? 200 : 64);
				if (/[\u0000-\u001f\u007f]/.test(text) || text.trim() !== text) {
					throw new WorkflowOperationError("INVALID_INPUT", `provenance.${key} must be a single-line token`);
				}
				provenance[key] = text;
			}
		}
		for (const key of ["independenceClaimed", "sameSource"] as const) {
			if (rawProvenance[key] !== undefined) {
				if (typeof rawProvenance[key] !== "boolean") {
					throw new WorkflowOperationError("INVALID_INPUT", `provenance.${key} must be boolean`);
				}
				provenance[key] = rawProvenance[key];
			}
		}
		if (provenance.independenceClaimed === true && provenance.sameSource === true) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"provenance cannot claim independenceClaimed=true while sameSource=true",
			);
		}
		out.provenance = provenance;
		out.provenanceVerified = false;
	} else if (raw.provenanceVerified === false) {
		out.provenanceVerified = false;
	}
	return out as Pick<
		ReviewRecord,
		| "outcome"
		| "limitations"
		| "unresolved"
		| "criteria"
		| "provenance"
		| "staleReasons"
		| "planCriteria"
		| "provenanceVerified"
	>;
}

function walkRegularFiles(rootDir: string, relativePrefix: string): { relativePath: string; absolutePath: string }[] {
	const out: { relativePath: string; absolutePath: string }[] = [];
	if (!existsSync(rootDir)) return out;
	let stat: Stats;
	try {
		stat = lstatSync(rootDir);
	} catch {
		return out;
	}
	if (stat.isSymbolicLink() || !stat.isDirectory()) return out;
	const entries = readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		const absolutePath = join(rootDir, entry.name);
		const relativePath = `${relativePrefix}/${entry.name}`;
		let link: Stats;
		try {
			link = lstatSync(absolutePath);
		} catch {
			continue;
		}
		if (link.isSymbolicLink()) continue;
		if (link.isDirectory()) {
			out.push(...walkRegularFiles(absolutePath, relativePath));
		} else if (link.isFile()) {
			out.push({ relativePath, absolutePath });
		}
	}
	return out;
}

function readFileShaRef(absolutePath: string): string {
	return sha256Ref(readFileSync(absolutePath));
}

function safePlanRef(paths: StoragePaths, node: WorkflowNode): { relativePath: string; sha256: string | null } | null {
	if (node.keyInfo.currentPlan === null) return null;
	try {
		const plan = resolveCurrentPlan(paths, node);
		if (!plan) return { relativePath: `${node.keyInfo.currentPlan}`, sha256: null };
		if (!plan.exists) return { relativePath: plan.relativePath, sha256: null };
		const content = readFileSync(plan.absolutePath);
		return { relativePath: plan.relativePath, sha256: sha256Ref(content) };
	} catch {
		return { relativePath: `${node.keyInfo.currentPlan}`, sha256: null };
	}
}

function normalizeStorageRef(value: string): string {
	const archived = /^archived\/(?:phases|records|history)\/[^/]+\/files\/(.+)$/.exec(value);
	return archived ? archived[1] : value;
}

function collectRecordsForPhase(paths: StoragePaths, phaseId: string): ScientificContentRef[] {
	const out: ScientificContentRef[] = [];
	const recordsDir = join(paths.projectRoot, "records");
	if (existsSync(recordsDir)) {
		try {
			const dirStat = lstatSync(recordsDir);
			if (!dirStat.isSymbolicLink() && dirStat.isDirectory()) {
				for (const name of readdirSync(recordsDir).sort()) {
					if (!/^R[1-9][0-9]*\.json$/.test(name)) continue;
					const full = join(recordsDir, name);
					const link = lstatSync(full);
					if (link.isSymbolicLink() || !link.isFile()) continue;
					const raw = readFileSync(full, "utf8");
					let phase: unknown;
					try {
						const parsed = JSON.parse(raw) as { phase?: unknown; phaseId?: unknown };
						phase = parsed.phase ?? parsed.phaseId;
					} catch {
						// Unparseable record files still count as scientific content conservatively.
						out.push({ kind: "record", path: `records/${name}`, sha256: sha256Ref(raw) });
						continue;
					}
					if (phase === phaseId) {
						out.push({ kind: "record", path: `records/${name}`, sha256: sha256Ref(raw) });
					}
				}
			}
		} catch {
			// Best-effort read; read-only review does not fail on malformed record dirs.
		}
	}
	const claimDir = join(paths.projectRoot, "records", "claim-sources");
	if (existsSync(claimDir)) {
		try {
			const dirStat = lstatSync(claimDir);
			if (!dirStat.isSymbolicLink() && dirStat.isDirectory()) {
				for (const name of readdirSync(claimDir).sort()) {
					if (!name.endsWith(".json")) continue;
					const full = join(claimDir, name);
					const link = lstatSync(full);
					if (link.isSymbolicLink() || !link.isFile()) continue;
					const raw = readFileSync(full, "utf8");
					let phase: unknown;
					try {
						const parsed = JSON.parse(raw) as { phaseId?: unknown; phase?: unknown };
						phase = parsed.phaseId ?? parsed.phase;
					} catch {
						out.push({ kind: "claim-source", path: `records/claim-sources/${name}`, sha256: sha256Ref(raw) });
						continue;
					}
					if (phase === phaseId) {
						out.push({ kind: "claim-source", path: `records/claim-sources/${name}`, sha256: sha256Ref(raw) });
					}
				}
			}
		} catch {
			// best effort
		}
	}
	const archivedRecordsRoot = join(paths.projectRoot, "archived", "records");
	if (existsSync(archivedRecordsRoot)) {
		try {
			const rootStat = lstatSync(archivedRecordsRoot);
			if (!rootStat.isSymbolicLink() && rootStat.isDirectory()) {
				const seenPaths = new Set(out.map((item) => item.path));
				for (const pkgName of readdirSync(archivedRecordsRoot).sort()) {
					const filesRoot = join(archivedRecordsRoot, pkgName, "files", "records");
					if (!existsSync(filesRoot)) continue;
					const filesStat = lstatSync(filesRoot);
					if (filesStat.isSymbolicLink() || !filesStat.isDirectory()) continue;
					for (const file of walkRegularFiles(filesRoot, "records")) {
						const normalizedPath = normalizeStorageRef(file.relativePath);
						if (seenPaths.has(normalizedPath)) continue;
						const raw = readFileSync(file.absolutePath, "utf8");
						let phase: unknown;
						try {
							const parsed = JSON.parse(raw) as { phase?: unknown; phaseId?: unknown };
							phase = parsed.phase ?? parsed.phaseId;
						} catch {
							out.push({
								kind: normalizedPath.includes("/claim-sources/") ? "claim-source" : "record",
								path: normalizedPath,
								sha256: sha256Ref(raw),
							});
							seenPaths.add(normalizedPath);
							continue;
						}
						if (phase !== phaseId) continue;
						out.push({
							kind: normalizedPath.includes("/claim-sources/") ? "claim-source" : "record",
							path: normalizedPath,
							sha256: sha256Ref(raw),
						});
						seenPaths.add(normalizedPath);
					}
				}
			}
		} catch {
			// Best-effort archived record scan.
		}
	}
	return out;
}

function collectAssumptionDiscussion(
	paths: StoragePaths,
	phaseDirRelative: string | null,
	phaseId: string,
): ScientificContentRef | null {
	if (!phaseDirRelative) return null;
	const relativePath = `${phaseDirRelative}/${phaseId}-DISCUSSION.md`;
	let content: string | null = null;
	try {
		content = readProjectFile(paths, relativePath);
	} catch {
		return null;
	}
	if (content === null) return null;
	try {
		const entries = parseDiscussionEntries(content).filter(
			(entry) =>
				entry.type === "assumption-change" || entry.type === "assumption" || entry.type === "hypothesis-change",
		);
		if (entries.length === 0) return null;
		return {
			kind: "discussion",
			path: `${relativePath}#assumption-change`,
			sha256: sha256Ref(canonicalJson(entries)),
		};
	} catch {
		return { kind: "discussion", path: `${relativePath}#assumption-change`, sha256: sha256Ref(content) };
	}
}

function scientificStateSlice(node: WorkflowNode): Record<string, unknown> {
	const scientificKeyInfo: Record<string, unknown> = {};
	for (const key of [
		"currentPlan",
		"keyResult",
		"sourceScope",
		"proofTarget",
		"verifyTarget",
		"targetVenue",
	] as const) {
		const value = node.keyInfo[key];
		if (value !== undefined) scientificKeyInfo[key] = value;
	}
	return {
		id: node.id,
		kind: node.kind,
		title: node.title,
		oneLine: node.oneLine,
		keyInfo: scientificKeyInfo,
		artifacts: node.artifacts.map((artifact) => ({ ...artifact, path: normalizeStorageRef(artifact.path) })),
		evidenceRefs: node.evidenceRefs.map((evidence) => ({ ...evidence, ref: normalizeStorageRef(evidence.ref) })),
		results: node.results.map((result) => ({
			...result,
			refs: result.refs.map((ref) => normalizeStorageRef(ref)),
		})),
	};
}

export function collectScientificContentRefs(
	paths: StoragePaths,
	_state: PgStateV1,
	node: WorkflowNode,
): readonly ScientificContentRef[] {
	const refs: ScientificContentRef[] = [];
	const planRef = safePlanRef(paths, node);
	if (planRef) refs.push({ kind: "plan", path: planRef.relativePath, sha256: planRef.sha256 });

	let phaseDir = null;
	try {
		phaseDir = findPhaseDirectory(paths, node.id);
	} catch {
		phaseDir = null;
	}
	if (phaseDir) {
		const workDir = join(phaseDir.absolutePath, "work");
		for (const file of walkRegularFiles(workDir, `${phaseDir.relativePath}/work`)) {
			refs.push({ kind: "work", path: file.relativePath, sha256: readFileShaRef(file.absolutePath) });
		}
		const seen = new Set(refs.map((item) => item.path));
		for (const artifact of node.artifacts) {
			if (artifact.kind === "plan") continue;
			const normalizedPath = normalizeStorageRef(artifact.path);
			if (seen.has(normalizedPath)) continue;
			try {
				const resolved = resolvePathInsideRoot(paths.projectRoot, artifact.path, { allowMissing: true });
				if (existsSync(resolved.absolutePath)) {
					const link = lstatSync(resolved.absolutePath);
					if (!link.isSymbolicLink() && link.isFile()) {
						refs.push({
							kind: "artifact",
							path: normalizedPath,
							sha256: readFileShaRef(resolved.absolutePath),
						});
						seen.add(normalizedPath);
					}
				}
			} catch {
				// ignore unresolvable artifact pointers in content refs
			}
		}
		const assumptionRef = collectAssumptionDiscussion(paths, phaseDir.relativePath, node.id);
		if (assumptionRef) refs.push(assumptionRef);
		try {
			const formal = listFormalDiscussions(paths.projectRoot, node.id, phaseDir.relativePath);
			for (const doc of formal.documents) {
				refs.push({
					kind: "discussion",
					path: doc.path,
					sha256: sha256Ref(
						canonicalJson({
							id: doc.id,
							phaseId: doc.phaseId,
							title: doc.title,
							status: doc.status,
							summary: doc.summary,
							refs: doc.refs,
							entries: doc.entries,
						}),
					),
				});
			}
		} catch {
			// malformed formal discussion files are surfaced by health/inspect
		}
	}
	refs.push(...collectRecordsForPhase(paths, node.id));
	refs.sort((a, b) => `${a.kind}:${a.path}`.localeCompare(`${b.kind}:${b.path}`));
	return refs;
}

export function computeScientificContentHash(paths: StoragePaths, state: PgStateV1, node: WorkflowNode): string {
	const refs = collectScientificContentRefs(paths, state, node);
	const payload = {
		schemaVersion: "pg-science-content-1",
		phaseId: node.id,
		refs,
		state: scientificStateSlice(node),
	};
	return sha256Ref(canonicalJson(payload));
}

export function reviewRelativePath(phaseDirRelative: string): string {
	return `${phaseDirRelative}/${REVIEW_RECORD_FILE_NAME}`;
}

function validatePhaseIdString(phaseId: unknown): asserts phaseId is string {
	if (typeof phaseId !== "string" || !NODE_ID_PATTERN.test(phaseId)) {
		throw new WorkflowOperationError("INVALID_INPUT", `invalid phaseId: ${String(phaseId)}`);
	}
}

function validateReviewRecordObject(
	raw: unknown,
	expectedPhaseId?: string,
): { record: ReviewRecord | null; errors: ReviewValidationError[] } {
	const errors: ReviewValidationError[] = [];
	const fail = (code: string, path: string, message: string): void => {
		errors.push({ code, path, message });
	};
	if (!isPlainRecord(raw)) {
		fail("REVIEW_SCHEMA_INVALID", "$", "REVIEW.json must be an object");
		return { record: null, errors };
	}
	if (raw.schemaVersion !== REVIEW_RECORD_SCHEMA_VERSION) {
		fail("REVIEW_SCHEMA_VERSION_INVALID", "$.schemaVersion", `expected ${REVIEW_RECORD_SCHEMA_VERSION}`);
	}
	const phaseId = raw.phaseId;
	if (typeof phaseId !== "string" || !NODE_ID_PATTERN.test(phaseId)) {
		fail("REVIEW_INVALID_PHASE", "$.phaseId", "phaseId must match phase id pattern");
	} else if (expectedPhaseId !== undefined && phaseId !== expectedPhaseId) {
		fail("REVIEW_PHASE_MISMATCH", "$.phaseId", `record belongs to phase ${phaseId}, expected ${expectedPhaseId}`);
	}
	if (!isReviewKind(raw.kind)) fail("REVIEW_INVALID_KIND", "$.kind", `kind must be one of ${REVIEW_KINDS.join("|")}`);
	if (isForbiddenAcceptanceVerdict(raw.verdict)) {
		fail("REVIEW_ACCEPTANCE_FORBIDDEN", "$.verdict", "review verdict cannot be acceptance/accepted");
	} else if (!isReviewVerdict(raw.verdict)) {
		fail("REVIEW_INVALID_VERDICT", "$.verdict", `verdict must be one of ${REVIEW_VERDICTS.join("|")}`);
	}
	if (Object.hasOwn(raw, "advisory") && raw.advisory !== true) {
		fail("REVIEW_ADVISORY_REQUIRED", "$.advisory", "review record must be advisory: true");
	}
	if (Object.hasOwn(raw, "acceptance") && raw.acceptance !== false) {
		fail("REVIEW_ACCEPTANCE_FORBIDDEN", "$.acceptance", "review record must never set acceptance");
	}
	if (
		typeof raw.summary !== "string" ||
		raw.summary.trim().length === 0 ||
		raw.summary.length > REVIEW_LIMITS.maxSummaryLength
	) {
		fail("REVIEW_INVALID_SUMMARY", "$.summary", "summary must be a non-empty string within limit");
	}
	if (!Array.isArray(raw.findings)) fail("REVIEW_INVALID_FINDINGS", "$.findings", "findings must be an array");
	if (!Array.isArray(raw.uncovered))
		fail("REVIEW_INVALID_UNCOVERED", "$.uncovered", "uncovered must be an explicit array");
	else if (raw.uncovered.some((item) => typeof item !== "string")) {
		fail("REVIEW_INVALID_UNCOVERED", "$.uncovered", "uncovered entries must be strings");
	}
	for (const key of ["reviewedStateHash", "contentHash"] as const) {
		if (typeof raw[key] !== "string" || (raw[key] as string).length === 0 || (raw[key] as string).length > 500) {
			fail("REVIEW_INVALID_HASH", `$.${key}`, `${key} must be a non-empty hash string`);
		}
	}
	if (!Array.isArray(raw.refs)) fail("REVIEW_INVALID_REFS", "$.refs", "refs must be an array");
	for (const key of ["createdAt", "updatedAt"] as const) {
		if (typeof raw[key] !== "string" || raw[key].length === 0) {
			fail("REVIEW_INVALID_TIMESTAMP", `$.${key}`, `${key} must be a non-empty timestamp string`);
		} else if (!ISO_DATE_TIME_PATTERN.test(raw[key] as string)) {
			fail("REVIEW_INVALID_TIMESTAMP", `$.${key}`, `${key} must be an ISO date-time`);
		}
	}
	if (errors.length > 0) return { record: null, errors };
	try {
		const findings = validateFindings(raw.findings);
		const uncovered = validateUncovered(raw.uncovered);
		const refs = validateRefs(raw.refs);
		const extra = optionalReviewFields(raw);
		const record: ReviewRecord = {
			schemaVersion: REVIEW_RECORD_SCHEMA_VERSION,
			phaseId: phaseId as string,
			kind: raw.kind as ReviewKind,
			verdict: raw.verdict as ReviewVerdict,
			advisory: true,
			acceptance: false,
			summary: raw.summary as string,
			findings,
			uncovered,
			reviewedStateHash: raw.reviewedStateHash as string,
			contentHash: raw.contentHash as string,
			refs,
			createdAt: raw.createdAt as string,
			updatedAt: raw.updatedAt as string,
			...extra,
		};
		return { record, errors: [] };
	} catch (error) {
		fail("REVIEW_SCHEMA_INVALID", "$", error instanceof Error ? error.message : String(error));
		return { record: null, errors };
	}
}

export function readLatestReviewRecord(paths: StoragePaths, phaseId: string): ReviewRecordReadResult {
	validatePhaseIdString(phaseId);
	const phaseDir = findPhaseDirectory(paths, phaseId);
	if (!phaseDir) return { exists: false, path: null, record: null, raw: null, validationErrors: [] };
	const relativePath = reviewRelativePath(phaseDir.relativePath);
	const resolved = resolvePathInsideRoot(paths.projectRoot, relativePath, { allowMissing: true });
	if (!existsSync(resolved.absolutePath)) {
		return { exists: false, path: relativePath, record: null, raw: null, validationErrors: [] };
	}
	if (lstatSync(resolved.absolutePath).isSymbolicLink()) {
		return {
			exists: true,
			path: relativePath,
			record: null,
			raw: null,
			validationErrors: [{ code: "PATH_DENIED", path: relativePath, message: "REVIEW.json must not be a symlink" }],
		};
	}
	let raw: string;
	try {
		raw = readFileSync(resolved.absolutePath, "utf8");
	} catch (error) {
		return {
			exists: true,
			path: relativePath,
			record: null,
			raw: null,
			validationErrors: [
				{ code: "IO_FAILED", path: relativePath, message: error instanceof Error ? error.message : String(error) },
			],
		};
	}
	if (raw.length > REVIEW_LIMITS.maxReviewFileBytes) {
		return {
			exists: true,
			path: relativePath,
			record: null,
			raw,
			validationErrors: [
				{ code: "REVIEW_TOO_LARGE", path: relativePath, message: "REVIEW.json exceeds size limit" },
			],
		};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return {
			exists: true,
			path: relativePath,
			record: null,
			raw,
			validationErrors: [
				{
					code: "REVIEW_INVALID_JSON",
					path: relativePath,
					message: error instanceof Error ? error.message : String(error),
				},
			],
		};
	}
	const { record, errors } = validateReviewRecordObject(parsed, phaseId);
	return { exists: true, path: relativePath, record, raw, validationErrors: errors };
}

function checkPointerRefs(paths: StoragePaths, state: PgStateV1, node: WorkflowNode): readonly string[] {
	const issues: string[] = [];
	const checkPathRef = (ref: string, label: string): void => {
		if (/^https?:\/\//.test(ref)) return;
		if (RESULT_REF_PATTERN.test(ref)) return;
		try {
			const resolved = resolvePathInsideRoot(paths.projectRoot, ref, { allowMissing: true });
			if (!existsSync(resolved.absolutePath)) issues.push(`${label}: missing file ${ref}`);
		} catch (error) {
			issues.push(`${label}: invalid path ${ref} (${error instanceof Error ? error.message : String(error)})`);
		}
	};
	for (const evidence of node.evidenceRefs) {
		if (evidence.kind === "file") {
			checkPathRef(evidence.ref, "evidenceRef");
		} else if (evidence.kind === "result") {
			if (!RESULT_REF_PATTERN.test(evidence.ref)) {
				issues.push(`evidenceRef: invalid result ref ${evidence.ref}`);
			} else {
				const sep = evidence.ref.lastIndexOf(":");
				const targetNodeId = evidence.ref.slice(0, sep);
				const resultId = evidence.ref.slice(sep + 1);
				const targetNode = state.workflow.nodes.find((item) => item.id === targetNodeId);
				if (!targetNode?.results.some((result) => result.id === resultId)) {
					issues.push(`evidenceRef: unknown result ${evidence.ref}`);
				}
			}
		}
	}
	for (const result of node.results) {
		for (const ref of result.refs) {
			if (RESULT_REF_PATTERN.test(ref)) continue;
			checkPathRef(ref, `result ${result.id}`);
		}
		if (!result.refs.includes(`records/${result.id}.json`)) {
			const recordPath = resolvePathInsideRoot(paths.projectRoot, `records/${result.id}.json`, {
				allowMissing: true,
			});
			if (!existsSync(recordPath.absolutePath)) {
				issues.push(`result ${result.id}: missing records/${result.id}.json and no ref pointer`);
			}
		}
	}
	const claimDir = join(paths.projectRoot, "records", "claim-sources");
	if (existsSync(claimDir)) {
		try {
			const stat = lstatSync(claimDir);
			if (!stat.isSymbolicLink() && stat.isDirectory()) {
				for (const name of readdirSync(claimDir).sort()) {
					if (!name.endsWith(".json")) continue;
					const full = join(claimDir, name);
					const link = lstatSync(full);
					if (link.isSymbolicLink() || !link.isFile()) continue;
					let parsed: Record<string, unknown>;
					try {
						const raw = JSON.parse(readFileSync(full, "utf8"));
						if (!isPlainRecord(raw)) throw new Error("not an object");
						parsed = raw;
					} catch (error) {
						issues.push(
							`claim-source records/claim-sources/${name}: invalid JSON (${error instanceof Error ? error.message : String(error)})`,
						);
						continue;
					}
					if (parsed.phaseId !== node.id) continue;
					if (parsed.notesAreNotEvidence !== true) {
						issues.push(`claim-source records/claim-sources/${name}: notesAreNotEvidence must be true`);
					}
					if (typeof parsed.locator !== "string" || parsed.locator.trim().length === 0) {
						issues.push(`claim-source records/claim-sources/${name}: locator missing`);
					}
					if (Array.isArray(parsed.refs)) {
						for (const ref of parsed.refs) {
							if (typeof ref === "string") checkPathRef(ref, `claim-source ${name}`);
						}
					}
				}
			}
		} catch {
			issues.push("claim-source directory could not be inspected");
		}
	}
	return issues;
}

const SEMANTIC_UNCOVERED_BASE = [
	"semantic: physical/mathematical validity of derivations and claims requires independent reviewer judgment",
	"semantic: literature claim-source applicability, version alignment and locator accuracy require reviewer judgment",
	"semantic: code-to-physics correspondence, normalization and convergence evidence require reviewer judgment",
	"semantic: conclusion strength, limitations and negative-result interpretation require reviewer judgment",
] as const;

const SEMANTIC_CHECKLIST = [
	"Identify the target proposition(s), assumptions, domain of validity and units/conventions.",
	"Trace each conclusion to concrete evidence (derivation, code/data, literature locator/version).",
	"Look for counterexamples, alternative explanations, extrapolation beyond validity domain and missing convergence/error evidence.",
	"State conclusion strength explicitly (proved / conditional / numerical support / negative / inconclusive) and record limits/unresolved items.",
	"List anything not actually reviewed under uncovered; never present machine checks as scientific proof or user acceptance.",
] as const;

function buildReviewPreview(input: ReviewReadInput, paths: StoragePaths): ReviewPreviewReport {
	const loaded = loadStateOrThrow(paths);
	const node = findNode(loaded.state, input.phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${input.phaseId}`);
	const kindRaw = input.kind ?? "content";
	if (!isReviewKind(kindRaw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `review kind must be one of ${REVIEW_KINDS.join("|")}`);
	}
	const kind = kindRaw;
	const payload = validatePayload(input.payload);
	const phaseDir = findPhaseDirectory(paths, node.id);
	const planCheck = checkCurrentPlanResolution(paths, node);
	const planExists = planCheck.ok && planCheck.plan !== null && planCheck.plan.exists;
	const planId = planCheck.plan?.planId ?? node.keyInfo.currentPlan;
	const contentRefs = collectScientificContentRefs(paths, loaded.state, node);
	const contentHash = computeScientificContentHash(paths, loaded.state, node);
	const checks: ReviewMachineCheck[] = [];

	checks.push({
		id: "state_hash",
		classification: "machine",
		status: "pass",
		detail: `state loaded and validated (${loaded.stateHash})`,
		details: { stateHash: loaded.stateHash },
	});

	checks.push({
		id: "phase_exists",
		classification: "machine",
		status: "pass",
		detail: `phase ${node.id} found (status ${node.status}, planState ${node.keyInfo.planState})`,
		...(phaseDir ? { path: phaseDir.relativePath } : {}),
	});

	checks.push({
		id: "plan_resolution",
		classification: "machine",
		status: planExists ? "pass" : "fail",
		detail: planExists
			? `unified plan resolver found ${planCheck.plan?.relativePath}`
			: (planCheck.reason ?? "current PLAN file is missing"),
		...(planCheck.plan ? { path: planCheck.plan.relativePath } : {}),
	});

	let planStateOk = true;
	let planStateDetail = "planState/currentPlan are internally consistent";
	if (node.keyInfo.planState === "none") {
		if (node.keyInfo.currentPlan !== null) {
			planStateOk = false;
			planStateDetail = "planState is none but currentPlan is not null";
		}
	} else if (node.keyInfo.currentPlan === null) {
		planStateOk = false;
		planStateDetail = `planState is ${node.keyInfo.planState} but currentPlan is null`;
	} else if (!planExists) {
		planStateOk = false;
		planStateDetail = `planState is ${node.keyInfo.planState} but PLAN file is missing`;
	} else if ((node.status === "in_review" || node.status === "accepted") && node.keyInfo.planState !== "done") {
		planStateOk = false;
		planStateDetail = `status ${node.status} requires planState done (current ${node.keyInfo.planState})`;
	}
	checks.push({
		id: "plan_state_consistency",
		classification: "machine",
		status: planStateOk ? "pass" : "fail",
		detail: planStateDetail,
	});

	const readResult = phaseDir
		? readLatestReviewRecord(paths, node.id)
		: { exists: false, path: null, record: null, raw: null, validationErrors: [] as ReviewValidationError[] };
	const staleReasons: string[] = [];
	let stateHashMatches: boolean | null = null;
	if (readResult.exists) {
		if (readResult.validationErrors.length > 0 || !readResult.record) {
			staleReasons.push(
				`review record invalid: ${readResult.validationErrors.map((e) => `${e.code} ${e.path}`).join("; ")}`,
			);
		} else {
			if (readResult.record.contentHash !== contentHash) {
				staleReasons.push("scientific content changed since the review record was written (contentHash mismatch)");
			}
			stateHashMatches = readResult.record.reviewedStateHash === loaded.stateHash;
			// Focus/todo/activity changes do not make the scientific review stale (S13);
			// the state hash binding is reported separately and enforced by close.
		}
	}
	// stale must only reflect scientific content / record validity, not state hash mismatch.
	const scientificStale = readResult.exists
		? readResult.validationErrors.length > 0 || !readResult.record || readResult.record.contentHash !== contentHash
		: false;

	checks.push({
		id: "review_latest",
		classification: "machine",
		status: !readResult.exists ? "uncovered" : scientificStale ? "fail" : "pass",
		detail: !readResult.exists
			? "no latest REVIEW.json record for this phase"
			: scientificStale
				? staleReasons.join("; ") || "latest review record is not bound to current scientific content"
				: `latest review record is valid and bound to current scientific content${stateHashMatches === false ? " (state hash differs; close requires a fresh state binding)" : ""}`,
		...(readResult.path ? { path: readResult.path } : {}),
	});

	const pointerIssues = checkPointerRefs(paths, loaded.state, node);
	checks.push({
		id: "evidence_result_claim_pointers",
		classification: "machine",
		status: pointerIssues.length === 0 ? "pass" : "fail",
		detail:
			pointerIssues.length === 0
				? "evidence/result/claim-source pointers resolved"
				: `pointer issues: ${pointerIssues.join("; ")}`,
		...(pointerIssues.length > 0 ? { details: { issues: pointerIssues } } : {}),
	});

	const payloadUncovered =
		isPlainRecord(payload) && Array.isArray(payload.uncovered) ? validateUncovered(payload.uncovered) : [];
	const uncovered = [...new Set([...SEMANTIC_UNCOVERED_BASE, ...payloadUncovered])];
	checks.push({
		id: "semantic_coverage",
		classification: "machine",
		status: "uncovered",
		detail: `semantic aspects are explicitly uncovered: ${uncovered.join(" | ")}`,
		details: { uncovered },
	});

	const latestReview: LatestReviewState = {
		exists: readResult.exists,
		path: readResult.path,
		record: readResult.record,
		reviewedStateHash: readResult.record?.reviewedStateHash ?? null,
		contentHash: readResult.record?.contentHash ?? null,
		stale: scientificStale,
		staleReasons,
		stateHashMatches,
		validationErrors: readResult.validationErrors,
	};

	return {
		readOnly: true,
		advisory: true,
		acceptance: false,
		phaseId: node.id,
		nodeId: node.id,
		planId,
		kind,
		stateHash: loaded.stateHash,
		baseStateHash: loaded.stateHash,
		contentHash,
		scienceHash: contentHash,
		contentRefs,
		machineChecks: checks,
		machineFindings: checks.filter((check) => check.status === "fail"),
		semanticGuidance: {
			advisory: true,
			acceptance: false,
			uncovered,
			checklist: [...SEMANTIC_CHECKLIST],
		},
		uncovered,
		semanticUncovered: uncovered,
		latestReview,
		latestReviewRecord: readResult.record,
		latestReviewStale: scientificStale,
		reviewExists: readResult.exists,
		semanticReview: { advisory: true, acceptance: false, payload },
	};
}

export function previewReview(
	input: ReviewReadInput,
	_options: { readonly clock?: ClockPort } = {},
): WorkflowResult<ReviewPreviewReport> {
	try {
		if (typeof input.projectRoot !== "string" || input.projectRoot.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is required");
		}
		validatePhaseIdString(input.phaseId);
		const paths = resolveStoragePaths(input.projectRoot);
		return okRead(buildReviewPreview(input, paths));
	} catch (error) {
		return failFromError(error);
	}
}

function buildReviewRecordPreview(
	input: ReviewRecordInput,
	paths: StoragePaths,
	clock: ClockPort,
): ReviewRecordPreview {
	const rawInput = input as unknown as Record<string, unknown>;
	if (rawInput.acceptance !== undefined && rawInput.acceptance !== false) {
		throw new WorkflowOperationError("INVALID_INPUT", "review record must never set acceptance");
	}
	if (rawInput.advisory !== undefined && rawInput.advisory !== true) {
		throw new WorkflowOperationError("INVALID_INPUT", "review record must be advisory: true");
	}
	if (isForbiddenAcceptanceVerdict(rawInput.verdict)) {
		throw new WorkflowOperationError("INVALID_INPUT", "review verdict cannot be acceptance/accepted");
	}
	const loaded = loadStateOrThrow(paths);
	const node = findNode(loaded.state, input.phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${input.phaseId}`);
	const phaseDir = findPhaseDirectory(paths, input.phaseId);
	if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found: ${input.phaseId}`);
	const kindRaw = input.kind ?? "content";
	if (!isReviewKind(kindRaw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `review kind must be one of ${REVIEW_KINDS.join("|")}`);
	}
	const kind = kindRaw;
	const verdictRaw = input.verdict ?? "inconclusive";
	if (!isReviewVerdict(verdictRaw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `review verdict must be one of ${REVIEW_VERDICTS.join("|")}`);
	}
	const verdict = verdictRaw;
	const summary = requiredText(input.summary, "summary", REVIEW_LIMITS.maxSummaryLength);
	const findings = validateFindings(input.findings);
	const uncovered = validateUncovered(input.uncovered);
	const refs = validateRefs(input.refs);
	const extra = optionalReviewFields(input as unknown as Record<string, unknown>);
	const warnings: string[] = [];
	if (extra.provenance !== undefined) {
		warnings.push(
			"provenance not verified: reviewer dispatch ledger binding is unavailable; independenceClaimed/sameSource are advisory claims only",
		);
	}
	const relativePath = reviewRelativePath(phaseDir.relativePath);
	const existingRaw = readProjectFile(paths, relativePath);
	const now = clock.now();
	let createdAt = now;
	if (existingRaw !== null) {
		try {
			const parsed = JSON.parse(existingRaw) as { createdAt?: unknown };
			if (typeof parsed.createdAt === "string" && parsed.createdAt.length > 0) createdAt = parsed.createdAt;
		} catch {
			createdAt = now;
		}
	}
	const contentHash = computeScientificContentHash(paths, loaded.state, node);
	const upcomingState = withUpdatedAt(
		appendRecentActivity(
			loaded.state,
			{
				nodeId: node.id,
				kind: "verify",
				summary: `review recorded (${kind}/${verdict}): ${summary.replace(/\s+/g, " ").trim()}`.slice(
					0,
					PG_STATE_LIMITS.activitySummaryLength,
				),
				ref: relativePath,
			},
			now,
		),
		now,
	);
	validateStateOrThrow(upcomingState, "review record candidate failed validation");
	// Bind to the state hash that will exist after this review record (including its
	// activity update), so an immediate close can verify reviewedStateHash.
	const resultingStateHash = computeStateHash(formatJson(upcomingState));
	const record: ReviewRecord = {
		schemaVersion: REVIEW_RECORD_SCHEMA_VERSION,
		phaseId: node.id,
		kind,
		verdict,
		advisory: true,
		acceptance: false,
		summary,
		findings,
		uncovered,
		reviewedStateHash: resultingStateHash,
		contentHash,
		refs,
		createdAt,
		updatedAt: now,
		...extra,
	};
	const recordText = `${JSON.stringify(record, null, 2)}\n`;
	// previewDigest deliberately excludes timestamps / timestamp-derived state hash so
	// confirmation can be recomputed consistently across the confirmation boundary.
	const previewDigest = computeDigest({
		op: "record.review",
		phaseId: node.id,
		kind,
		verdict,
		summary,
		findings,
		uncovered,
		refs,
		...extra,
		contentHash,
		baseStateHash: loaded.stateHash,
		existingHash: existingRaw !== null ? sha256Ref(existingRaw) : null,
	});
	return {
		phaseId: node.id,
		kind,
		verdict,
		targetPath: relativePath,
		relativePath,
		recordPath: relativePath,
		record,
		contentHash,
		reviewedStateHash: resultingStateHash,
		changed: existingRaw !== recordText,
		previewDigest,
		baseStateHash: loaded.stateHash,
		summary: `record advisory review (${kind}/${verdict}) for phase ${node.id}: ${summary.slice(0, 200)}`,
		upcomingState,
		fileWrites: [{ relativePath, content: recordText }],
		warnings,
	};
}

function validateStateOrThrow(state: PgStateV1, message: string): void {
	const validation = validatePgStateV1(state);
	if (!validation.ok) {
		throw new WorkflowOperationError("SCHEMA_INVALID", message, { errors: validation.errors });
	}
}

export function previewReviewRecord(
	input: ReviewRecordInput,
	options: { readonly clock?: ClockPort } = {},
): WorkflowResult<ReviewRecordPreview> {
	try {
		if (typeof input.projectRoot !== "string" || input.projectRoot.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is required");
		}
		validatePhaseIdString(input.phaseId);
		const paths = resolveStoragePaths(input.projectRoot);
		const clock = options.clock ?? createDefaultClock();
		const preview = buildReviewRecordPreview(input, paths, clock);
		return okRead(preview, preview.warnings);
	} catch (error) {
		return failFromError(error);
	}
}

export async function applyReviewRecord(
	input: ReviewRecordInput & { readonly confirm: ConfirmBinding; readonly actor: WorkflowActor },
	options: { readonly clock?: ClockPort } = {},
): Promise<WorkflowResult<ReviewRecordApplyResult>> {
	const baseClock = options.clock ?? createDefaultClock();
	try {
		if (!isWorkflowActor(input.actor)) {
			throw new WorkflowOperationError("INVALID_INPUT", "invalid workflow actor (fail-closed)", { field: "actor" });
		}
		if (input.actor.kind === "ai") {
			throw new WorkflowOperationError("INVALID_INPUT", "review record writes reject AI actors");
		}
		if (!input.confirm || typeof input.confirm.previewDigest !== "string") {
			throw new WorkflowOperationError("CONFIRM_REQUIRED", "explicit confirmation binding is required");
		}
		if (typeof input.projectRoot !== "string" || input.projectRoot.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is required");
		}
		validatePhaseIdString(input.phaseId);
		const paths = resolveStoragePaths(input.projectRoot);
		const frozenNow = baseClock.now();
		const clock: ClockPort = { now: () => frozenNow };
		const preview = buildReviewRecordPreview(input, paths, clock);
		if (input.confirm.baseStateHash !== preview.baseStateHash) {
			throw new WorkflowOperationError("CONFLICT", "baseStateHash does not match current state");
		}
		if (input.confirm.previewDigest !== preview.previewDigest) {
			throw new WorkflowOperationError("CONFLICT", "previewDigest does not match current review record preview");
		}
		const result = await finishApplyWithState({
			paths,
			clock,
			preview,
			actor: input.actor,
			op: "record.review",
			baseStateHash: preview.baseStateHash,
			recheckPreview: () => {
				const fresh = buildReviewRecordPreview(input, paths, clock);
				return { previewDigest: fresh.previewDigest, baseStateHash: fresh.baseStateHash };
			},
			syncDocs: true,
		});
		if (!result.ok) return result;
		return okCommitted<ReviewRecordApplyResult>(
			{
				phaseId: preview.phaseId,
				kind: preview.kind,
				verdict: preview.verdict,
				targetPath: preview.targetPath,
				relativePath: preview.relativePath,
				recordPath: preview.recordPath,
				record: preview.record,
				contentHash: preview.contentHash,
				reviewedStateHash: preview.reviewedStateHash,
				stateHash: result.data.stateHash,
				changed: result.data.changed,
				...(result.data.backupRef ? { backupRef: result.data.backupRef } : {}),
			},
			preview.warnings,
		);
	} catch (error) {
		return failFromError(error);
	}
}
