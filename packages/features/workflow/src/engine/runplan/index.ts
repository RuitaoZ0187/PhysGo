// Full v2 run-plan coordinator (apply op `run-plan`): gate/init/update/
// dispatch/cancel/reconcile/late_result/complete plus inspect target=run-plan.
//
// RUN.json (schema pg-run-1) is a phase run record under
// phases/<phaseDir>/runs/<runId>/; it is NOT a second project state and never
// mutates state/state.json, acceptance, REVIEW.json or CLOSE.json. Completion
// stops at `awaiting_acceptance`. External dispatch/cancel is only possible
// through a host-injected SubagentPort when connectors.subagents.enabled is
// true (disabled by default); unknown outcomes are recorded honestly and never
// auto-retried.

import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import type { SubagentDispatchReceipt, SubagentPort } from "../contracts/connectors.ts";
import {
	type ClockPort,
	type ConfirmBinding,
	type WorkflowActor,
	WorkflowOperationError,
	type WorkflowResult,
} from "../contracts/ports.ts";
import { currentWrite, existsSync, lstatSync, readdirSync, readFileSync } from "../files.ts";
import { checkCurrentPlanResolution, findNode, findPhaseDirectory, validatePhaseId } from "../phase/index.ts";
import { deliveryTerms, parsePlanCriteria, type RunCriterion } from "../plan/criteria.ts";
import { readPlan } from "../plan/index.ts";
import {
	assertNoSymlinkSegments,
	digest,
	isPlainRecord,
	optionalString,
	parseJsonContent,
	readManagedText,
	requireString,
	requireUserOrOwner,
	shaRef,
	stringList,
	writeManagedTextFiles,
} from "../project-state/io.ts";
import { fail, failFromError, failResult, okCommitted, okRead } from "../result.ts";
import { createDefaultClock, loadStateOrThrow } from "../state/owner.ts";
import {
	formatJson,
	resolvePathInsideRoot,
	resolveStoragePaths,
	type StoragePaths,
	sanitizeRelativePath,
	sha256Hex,
	withProjectLock,
	writeFileAtomic,
} from "../storage/index.ts";

export const RUN_PLAN_ACTIONS = [
	"gate",
	"init",
	"update",
	"dispatch",
	"cancel",
	"reconcile",
	"late_result",
	"complete",
	"pause",
	"resume",
	"revise",
] as const;

export type RunPlanAction = (typeof RUN_PLAN_ACTIONS)[number];

export const RUN_SCHEMA_VERSION = "pg-run-1" as const;

export const RUN_ROLES = ["worker", "thinker", "reviewer", "eyes", "codex"] as const;

export type RunRole = (typeof RUN_ROLES)[number];

export const RUN_BOUNDARY = "awaiting_acceptance" as const;

// maxRounds is kept for pg-run-1 budget compatibility: it belongs to A10
// auto-continuation rounds, NOT to the number of run-plan dispatches. Dispatch
// accounting uses maxDispatches (shared across runs with the same budgetId).
export const RUN_BUDGET_DEFAULTS = {
	maxSubagents: 1,
	maxRounds: 1,
	maxDurationMs: 300_000,
	maxDispatches: 1,
} as const;

export const RUN_BUDGET_CAPS = {
	maxSubagents: 2,
	maxRounds: 1,
	maxDurationMs: 3_600_000,
	maxDispatches: 24,
} as const;

/** Roles that may be granted to a run budget (a subset of worker/reviewer). */
export const RUN_BUDGET_ROLES = ["worker", "reviewer"] as const;

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const RUN_STATUSES = ["running", "paused", "cancelled", "awaiting_acceptance", "unknown"] as const;

const DISPATCH_STATUSES = ["running", "completed", "failed", "cancelled", "unknown"] as const;

const RUN_CRITERION_STATUSES = ["pass", "fail", "uncovered", "waived"] as const;
const RUN_CONDITION_OUTCOMES = ["positive", "negative", "inconclusive"] as const;
const RUN_VERDICTS = ["pass", "fail", "uncovered", "waived"] as const;
const RUN_REVIEW_MODES = ["new"] as const;

const REPORT_MAX_CHARS = 20_000;

export interface RunBudget {
	readonly maxSubagents: number;
	readonly maxRounds: number;
	readonly maxDurationMs: number;
	readonly maxDispatches: number;
	readonly roles: readonly RunRole[];
}

export type { RunCriterion } from "../plan/criteria.ts";

export interface RunRevisionRecord {
	readonly revision: number;
	readonly planId: string;
	readonly planPath: string;
	readonly planHash: string;
	readonly approvedReceiptHash: string;
	readonly criteria: readonly RunCriterion[];
	readonly affectedCriteria: readonly string[];
	readonly scopeBounded: boolean;
	readonly reason: string;
	readonly at: string;
}

export interface RunDeliveryCondition {
	readonly id: string;
	readonly status: (typeof RUN_CRITERION_STATUSES)[number];
	readonly outcome?: (typeof RUN_CONDITION_OUTCOMES)[number];
	readonly evidence?: readonly string[];
	readonly reason?: string;
	readonly reviewerDispatchId?: string;
	readonly waivedByReviewer?: string;
}

export interface RunDeliveryReviewRecord {
	readonly criterionId: string;
	readonly reviewerDispatchId: string | null;
	readonly accepted: boolean;
	readonly detail: string;
	readonly verdict?: string;
	readonly evidence?: readonly string[];
	readonly filesWritten?: readonly string[];
}

export interface RunDeliveryRecord {
	readonly status: "awaiting_acceptance" | "partial";
	readonly conditions: readonly RunDeliveryCondition[];
	readonly reviews: readonly RunDeliveryReviewRecord[];
	readonly limitations: readonly string[];
	readonly gaps: readonly string[];
	readonly unresolved: readonly string[];
	readonly acceptanceWritten: false;
	/** Prior RUN-REPORT path/content preserved when moving delivery into deliveryHistory. */
	readonly reportPath?: string;
	readonly reportContent?: string;
}

export interface ManagedBrief {
	readonly objective: string;
	readonly backgroundFiles: readonly string[];
	readonly constraints: readonly string[];
	readonly outputFormat: string;
}

export interface RunCheckpointRecord {
	readonly id: string;
	readonly at: string;
	readonly note: string;
	readonly progress?: string;
}

export interface RunDispatchRecord {
	readonly dispatchId: string;
	readonly role: RunRole;
	readonly taskMode: "artifact" | "evidence";
	readonly budgetId: string;
	readonly brief: ManagedBrief;
	readonly status: (typeof DISPATCH_STATUSES)[number];
	readonly dispatchedAt: string;
	readonly startedAt?: string;
	readonly updatedAt: string;
	readonly revision?: number;
	readonly reviewOf?: string;
	readonly criterionIds?: readonly string[];
	readonly reviewMode?: "new";
	readonly reviewedFiles?: Record<string, string>;
	readonly verdict?: (typeof RUN_VERDICTS)[number];
	readonly stale?: boolean;
	readonly staleReasons?: readonly string[];
	readonly filesWritten?: readonly string[];
	readonly evidence?: readonly string[];
	readonly error?: string;
	readonly cancelledAt?: string;
	readonly reconcileNote?: string;
	readonly reconciledAt?: string;
	readonly externalCancelConfirmed?: boolean;
}

export interface RunLateResultRecord {
	readonly at: string;
	readonly dispatchId: string;
	readonly matched: boolean;
	readonly reason: string;
	readonly dispatchStatusBefore: string | null;
	readonly payloadDigest?: string;
	readonly payload: Record<string, unknown>;
}

export interface RunReconcileRecord {
	readonly at: string;
	readonly dispatchId?: string;
	readonly note: string;
	readonly previousRunStatus: string;
	readonly newRunStatus: string;
	readonly newDispatchStatus?: string;
}

export interface RunProgressState {
	/** Consecutive progress-annotated updates that did not provide verified new evidence. */
	readonly attempts: number;
	readonly stalled: boolean;
	readonly reason?: string;
	readonly lastProgressKey?: string;
	readonly lastProgressAt?: string;
	readonly lastDigests?: readonly string[];
	readonly lastEvidence?: readonly string[];
	readonly stalledAt?: string;
}

export interface RunDocument {
	readonly schemaVersion: typeof RUN_SCHEMA_VERSION;
	readonly runId: string;
	readonly phaseId: string;
	readonly planId: string;
	readonly planPath: string;
	readonly planHash: string;
	readonly objective: string;
	readonly status: (typeof RUN_STATUSES)[number];
	readonly unknown: boolean;
	readonly budgetId: string;
	readonly budget: RunBudget;
	/** Explicit authorization recorded at init for parallel plans sharing one budgetId. */
	readonly multiPlan?: boolean;
	/** Revision counter (0 at init; increments on each approved PLAN revision). */
	readonly revision?: number;
	/** Completion criteria parsed from the approved PLAN (absent in legacy RUN.json). */
	readonly criteria?: readonly RunCriterion[];
	/** Append-only log of approved PLAN revisions accepted by this run. */
	readonly revisions?: readonly RunRevisionRecord[];
	/** Delivery conditions/report result written by complete (criteria runs). */
	readonly delivery?: RunDeliveryRecord;
	/** Earlier deliveries preserved across PLAN revisions after awaiting_acceptance. */
	readonly deliveryHistory?: readonly RunDeliveryRecord[];
	/** No-progress progress tracking (absent in pre-existing RUN.json files). */
	readonly progress?: RunProgressState;
	readonly pauseReason?: string;
	readonly pausedAt?: string;
	readonly checkpoints: readonly RunCheckpointRecord[];
	readonly dispatches: readonly RunDispatchRecord[];
	readonly lateResults: readonly RunLateResultRecord[];
	readonly reconciliations: readonly RunReconcileRecord[];
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly completedAt?: string;
	readonly reportPath?: string;
	readonly checkpointsPath?: string;
	readonly reportSummary?: string;
	readonly reason?: string;
}

export interface GateEvaluation {
	readonly gate: "approved" | "running" | "blocked";
	readonly allowed: boolean;
	readonly phaseId: string;
	readonly planId: string | null;
	readonly planPath: string | null;
	readonly planHash: string | null;
	readonly planState: string;
	readonly blockers: readonly string[];
	readonly reason?: string;
}

export interface RunPlanPreview {
	readonly action: RunPlanAction;
	readonly previewDigest: string;
	readonly baseStateHash: string;
	readonly summary: string;
	readonly changed: boolean;
	readonly warnings?: readonly string[];
	readonly data: Record<string, unknown>;
}

interface RunPlanOptions {
	readonly clock: ClockPort;
	readonly subagentsEnabled?: boolean;
	readonly subagentPort?: SubagentPort;
}

interface PlannedRun {
	readonly action: RunPlanAction;
	readonly previewDigest: string;
	readonly baseStateHash: string;
	readonly summary: string;
	readonly changed: boolean;
	readonly warnings: readonly string[];
	readonly previewData: Record<string, unknown>;
	readonly perform: (ctx: {
		readonly paths: StoragePaths;
		readonly clock: ClockPort;
		readonly actor: WorkflowActor;
		readonly confirm: ConfirmBinding;
	}) => Promise<WorkflowResult<unknown>>;
}

type PlainRecord = Record<string, unknown>;

function actionOf(raw: unknown): RunPlanAction {
	if (typeof raw !== "string" || !(RUN_PLAN_ACTIONS as readonly string[]).includes(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `run-plan.action must be one of ${RUN_PLAN_ACTIONS.join("|")}`);
	}
	return raw as RunPlanAction;
}

function validateRunId(raw: unknown): string {
	if (typeof raw !== "string" || !RUN_ID_PATTERN.test(raw) || raw.includes("..")) {
		throw new WorkflowOperationError("INVALID_INPUT", `invalid runId: ${String(raw).slice(0, 80)}`);
	}
	return raw;
}

function validateBudget(raw: unknown, rolesOverride?: unknown): RunBudget {
	if (raw === undefined || raw === null) raw = {};
	if (!isPlainRecord(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", "run-plan budget must be an object");
	}
	const allowed = new Set(["maxSubagents", "maxRounds", "maxDurationMs", "maxDispatches", "roles"]);
	for (const key of Object.keys(raw)) {
		if (!allowed.has(key)) {
			throw new WorkflowOperationError("INVALID_INPUT", `unsupported budget field: ${key}`);
		}
	}
	const readInt = (key: "maxSubagents" | "maxRounds" | "maxDurationMs" | "maxDispatches"): number => {
		const value = raw[key];
		if (value === undefined) return RUN_BUDGET_DEFAULTS[key];
		if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
			throw new WorkflowOperationError("INVALID_INPUT", `budget.${key} must be a positive integer`);
		}
		if (value > RUN_BUDGET_CAPS[key]) {
			throw new WorkflowOperationError("INVALID_INPUT", `budget.${key} exceeds cap ${RUN_BUDGET_CAPS[key]}`);
		}
		return value;
	};
	const maxSubagents = readInt("maxSubagents");
	const maxRounds = readInt("maxRounds");
	const maxDurationMs = readInt("maxDurationMs");
	const maxDispatches = readInt("maxDispatches");
	if (rolesOverride !== undefined && raw.roles !== undefined) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"roles must be provided either top-level or in budget, not both",
		);
	}
	const rolesRaw = rolesOverride !== undefined ? rolesOverride : raw.roles;
	const roles: RunRole[] = ["worker"];
	if (rolesRaw !== undefined) {
		if (
			!Array.isArray(rolesRaw) ||
			rolesRaw.length === 0 ||
			rolesRaw.length > RUN_BUDGET_ROLES.length ||
			rolesRaw.some((role) => !(RUN_BUDGET_ROLES as readonly string[]).includes(role)) ||
			new Set(rolesRaw).size !== rolesRaw.length
		) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"budget.roles must be a non-empty unique subset of worker|reviewer",
			);
		}
		roles.splice(0, roles.length, ...(rolesRaw as RunRole[]));
	}
	return { maxSubagents, maxRounds, maxDurationMs, maxDispatches, roles };
}

function budgetsEqual(a: RunBudget, b: RunBudget): boolean {
	return (
		a.maxSubagents === b.maxSubagents &&
		a.maxRounds === b.maxRounds &&
		a.maxDurationMs === b.maxDurationMs &&
		a.maxDispatches === b.maxDispatches &&
		a.roles.length === b.roles.length &&
		a.roles.every((role, index) => role === b.roles[index])
	);
}

interface ParsedEvidenceRef {
	readonly raw: string;
	readonly path: string;
	readonly sha256?: string;
}

function parseEvidenceRef(raw: unknown, label: string): ParsedEvidenceRef {
	const value = requireString(raw, label, { max: 500 });
	let pathPart = value;
	let declared: string | undefined;
	const hashIndex = value.indexOf("#");
	if (hashIndex !== -1) {
		pathPart = value.slice(0, hashIndex);
		const suffix = value.slice(hashIndex + 1);
		const match = /^sha256=([a-fA-F0-9]{64})$/.exec(suffix);
		if (!match) {
			throw new WorkflowOperationError("INVALID_INPUT", `${label} has malformed #sha256=<64 hex> suffix`);
		}
		declared = match[1].toLowerCase();
	}
	if (
		pathPart.length === 0 ||
		pathPart.startsWith("/") ||
		/^[A-Za-z]:/.test(pathPart) ||
		pathPart.includes("\\") ||
		pathPart.includes("://") ||
		pathPart.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
	) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`${label} must be a project-relative regular file path (no absolute/../URL segments)`,
		);
	}
	try {
		sanitizeRelativePath(pathPart);
	} catch {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a safe project-relative file path`);
	}
	return { raw: value, path: pathPart, ...(declared !== undefined ? { sha256: declared } : {}) };
}

function parseEvidenceList(raw: unknown, label: string, maxItems = 64): ParsedEvidenceRef[] {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be an array of strings`);
	}
	if (raw.length > maxItems) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} exceeds ${maxItems} items`);
	}
	return raw.map((entry, index) => parseEvidenceRef(entry, `${label}[${index}]`));
}

function evidencePathSafetyError(paths: StoragePaths, ref: ParsedEvidenceRef): string | null {
	try {
		resolvePathInsideRoot(paths.projectRoot, ref.path, { allowMissing: true, forWrite: false });
		let current = paths.projectRoot;
		for (const segment of ref.path.split("/")) {
			current = join(current, segment);
			if (!existsSync(current)) break;
			const stat = lstatSync(current);
			if (stat.isSymbolicLink()) return `symlink not allowed in evidence path: ${ref.path}`;
		}
		return null;
	} catch (error) {
		return `unsafe evidence path ${ref.path}: ${error instanceof Error ? error.message : String(error)}`;
	}
}

interface EvidenceCheck {
	readonly ok: boolean;
	readonly digest?: string;
	readonly reason?: string;
}

function verifyEvidenceRef(paths: StoragePaths, ref: ParsedEvidenceRef, requireContent = false): EvidenceCheck {
	const unsafe = evidencePathSafetyError(paths, ref);
	if (unsafe !== null) return { ok: false, reason: unsafe };
	try {
		const resolved = resolvePathInsideRoot(paths.projectRoot, ref.path, { allowMissing: true, forWrite: false });
		if (!existsSync(resolved.absolutePath)) {
			return { ok: false, reason: `evidence file not found: ${ref.path}` };
		}
		const stat = lstatSync(resolved.absolutePath);
		if (!stat.isFile() || stat.nlink !== 1) {
			return { ok: false, reason: `evidence is not a single-link regular file: ${ref.path}` };
		}
		if (requireContent && !stat.size) return { ok: false, reason: "empty evidence file: " + ref.path };
		const digest = sha256Hex(readFileSync(resolved.absolutePath));
		if (ref.sha256 !== undefined && ref.sha256 !== digest) {
			return { ok: false, reason: `evidence sha256 mismatch: ${ref.path}` };
		}
		return { ok: true, digest };
	} catch (error) {
		return {
			ok: false,
			reason: `evidence unreadable: ${ref.path} (${error instanceof Error ? error.message : String(error)})`,
		};
	}
}

function assertConditionEvidenceSafe(paths: StoragePaths, conditions: readonly RunDeliveryCondition[]): void {
	for (const condition of conditions) {
		for (const raw of condition.evidence ?? []) {
			const ref = parseEvidenceRef(raw, `complete.conditions.${condition.id}.evidence`);
			const unsafe = evidencePathSafetyError(paths, ref);
			if (unsafe !== null) throw new WorkflowOperationError("INVALID_INPUT", unsafe);
		}
	}
}

function reviewedFiles(paths: StoragePaths, files: readonly string[]) {
	const snapshot: Record<string, string> = {};
	for (const file of files) {
		const sibling = file.startsWith("work/") && paths.projectRoot.endsWith("/project");
		try {
			const path = resolvePathInsideRoot(
				sibling ? join(dirname(paths.projectRoot), "work") : paths.projectRoot,
				sibling ? file.slice(5) : file,
				{
					forWrite: false,
				},
			).absolutePath;
			if (lstatSync(path).isFile()) snapshot[file] = sha256Hex(readFileSync(path));
		} catch {
			/* absence is not evidence */
		}
	}
	return snapshot;
}
function receiptEvidenceError(paths: StoragePaths, dispatch: RunDispatchRecord, label: string): string | null {
	if (
		dispatch.reviewedFiles &&
		digest(reviewedFiles(paths, Object.keys(dispatch.reviewedFiles))) !== digest(dispatch.reviewedFiles)
	)
		return label + " reviewed inputs changed, re-review required";
	const entries = [...(dispatch.filesWritten ?? []), ...(dispatch.evidence ?? [])];
	if (entries.length === 0) return null;
	for (const raw of entries) {
		let ref: ParsedEvidenceRef;
		try {
			ref = parseEvidenceRef(raw, label);
		} catch (error) {
			return `${label} has invalid path (${error instanceof Error ? error.message : String(error)})`;
		}
		const check = verifyEvidenceRef(paths, ref);
		if (!check.ok) return `${label} evidence invalid (${check.reason ?? "unverified"})`;
	}
	return null;
}

function singleLine(value: string): string {
	return value
		.replace(/\r\n?/g, "\n")
		.replace(/\n/g, " ")
		.replace(/[\u2028\u2029\u0000]/g, " ")
		.trim();
}

function normalizeTextArray(raw: unknown, label: string, maxItems: number, maxLen: number): string[] {
	if (typeof raw === "string") return [requireString(raw, label, { max: maxLen })];
	if (!Array.isArray(raw) || raw.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", `managed brief ${label} must be a non-empty string or array`);
	}
	if (raw.length > maxItems) {
		throw new WorkflowOperationError("INVALID_INPUT", `managed brief ${label} exceeds ${maxItems} items`);
	}
	return raw.map((item) => requireString(item, `${label} entry`, { max: maxLen }));
}

function parseLabeledBrief(text: string): ManagedBrief | null {
	const section = (labels: string[]): string | null => {
		for (const label of labels) {
			const re = new RegExp(`^\\s*(?:${label})\\s*[:：]\\s*(.+)$`, "im");
			const match = re.exec(text);
			if (match && match[1].trim().length > 0) return match[1].trim();
		}
		return null;
	};
	const objective = section(["goal", "objective", "目标"]);
	const background = section(["backgroundFiles", "background", "background files", "背景文件", "背景"]);
	const constraints = section(["constraints", "约束"]);
	const outputFormat = section(["outputFormat", "output format", "output", "输出格式", "输出"]);
	if (!objective || !background || !constraints || !outputFormat) return null;
	return {
		objective,
		backgroundFiles: background
			.split(/[;,]/)
			.map((item) => item.trim())
			.filter((item) => item.length > 0),
		constraints: constraints
			.split(/;/)
			.map((item) => item.trim())
			.filter((item) => item.length > 0),
		outputFormat,
	};
}

function normalizeManagedBrief(raw: unknown, payload: PlainRecord, workerPlan?: string): ManagedBrief {
	if (raw === undefined || raw === null) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"managed brief is required with four elements: objective, backgroundFiles, constraints, outputFormat",
		);
	}
	let record: PlainRecord;
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (trimmed.length === 0) throw new WorkflowOperationError("INVALID_INPUT", "managed brief must be non-empty");
		try {
			const parsed = JSON.parse(trimmed);
			if (!isPlainRecord(parsed)) throw new Error("not object");
			record = parsed;
		} catch {
			const labeled = parseLabeledBrief(trimmed);
			if (labeled !== null) return labeled;
			if (!workerPlan || /^[{[]/.test(trimmed))
				throw new WorkflowOperationError("INVALID_INPUT", "Supply the task and review materials in the brief.");
			record = { objective: trimmed };
		}
	} else if (isPlainRecord(raw)) {
		record = raw;
	} else {
		throw new WorkflowOperationError("INVALID_INPUT", "managed brief must be an object or string");
	}
	const objectiveRaw = record.objective ?? record.goal ?? record.target ?? payload.objective;
	const objective = requireString(objectiveRaw, "brief.objective", { max: 1000 });
	const backgroundRaw =
		record.backgroundFiles ??
		record.background ??
		record.backgroundPaths ??
		record.contextFiles ??
		record.files ??
		record.paths ??
		workerPlan;
	const backgroundFiles = normalizeTextArray(backgroundRaw, "backgroundFiles", 32, 500);
	const constraintsRaw =
		record.constraints ??
		record.limits ??
		(workerPlan
			? "Stay within the approved plan and its completion criteria."
			: "Independently check the supplied evidence without modifying it.");
	const constraints = normalizeTextArray(constraintsRaw, "constraints", 32, 1000);
	const outputRaw =
		record.outputFormat ??
		record.output ??
		record.format ??
		record.deliverables ??
		(workerPlan
			? "Report artifacts, evidence and unresolved issues."
			: "Report verdict, evidence and discrepancies by criterion.");
	let outputFormat: string;
	if (typeof outputRaw === "string") {
		outputFormat = requireString(outputRaw, "brief.outputFormat", { max: 2000 });
	} else if (isPlainRecord(outputRaw) || Array.isArray(outputRaw)) {
		const text = JSON.stringify(outputRaw);
		outputFormat = requireString(text, "brief.outputFormat", { max: 4000 });
	} else {
		throw new WorkflowOperationError("INVALID_INPUT", "managed brief outputFormat is required");
	}
	return { objective, backgroundFiles, constraints, outputFormat };
}

function briefToText(brief: ManagedBrief): string {
	return [
		`Goal: ${brief.objective}`,
		`Background files: ${brief.backgroundFiles.join(", ")}`,
		`Constraints: ${brief.constraints.join("; ")}`,
		`Output format: ${brief.outputFormat}`,
	].join("\n");
}

function runDirRelative(phaseDirRelative: string, runId: string): string {
	return `${phaseDirRelative}/runs/${runId}`;
}

function runFilePath(phaseDirRelative: string, runId: string): string {
	return `${runDirRelative(phaseDirRelative, runId)}/RUN.json`;
}

function checkpointsFilePath(phaseDirRelative: string, runId: string): string {
	return `${runDirRelative(phaseDirRelative, runId)}/CHECKPOINTS.md`;
}

function reportFilePath(phaseDirRelative: string, runId: string): string {
	return `${runDirRelative(phaseDirRelative, runId)}/RUN-REPORT.md`;
}

function parseRunDocument(raw: string, path: string): RunDocument {
	const parsed = parseJsonContent<unknown>(raw, path, "STATE_CORRUPT");
	if (!isPlainRecord(parsed)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${path} must contain a JSON object`);
	}
	if (parsed.schemaVersion !== RUN_SCHEMA_VERSION) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${path} schemaVersion must be "${RUN_SCHEMA_VERSION}"`);
	}
	if (typeof parsed.runId !== "string" || typeof parsed.phaseId !== "string" || typeof parsed.planId !== "string") {
		throw new WorkflowOperationError("STATE_CORRUPT", `${path} is missing runId/phaseId/planId`);
	}
	if (typeof parsed.status !== "string" || !(RUN_STATUSES as readonly string[]).includes(parsed.status)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${path} has invalid status`);
	}
	for (const key of ["checkpoints", "dispatches", "lateResults", "reconciliations"] as const) {
		if (!Array.isArray(parsed[key])) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${path}.${key} must be an array`);
		}
	}
	if (!isPlainRecord(parsed.budget) || !Array.isArray(parsed.budget.roles)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${path}.budget is malformed`);
	}
	let normalizedBudget: RunBudget;
	try {
		normalizedBudget = validateBudget(parsed.budget);
	} catch (error) {
		throw new WorkflowOperationError(
			"STATE_CORRUPT",
			`${path}.budget is invalid: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (typeof parsed.budgetId !== "string" || parsed.budgetId.length === 0) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${path}.budgetId is invalid`);
	}
	if (parsed.multiPlan !== undefined && typeof parsed.multiPlan !== "boolean") {
		throw new WorkflowOperationError("STATE_CORRUPT", `${path}.multiPlan must be boolean`);
	}
	const progressRaw = parsed.progress;
	if (progressRaw !== undefined) {
		if (
			!isPlainRecord(progressRaw) ||
			typeof progressRaw.attempts !== "number" ||
			!Number.isInteger(progressRaw.attempts) ||
			progressRaw.attempts < 0 ||
			typeof progressRaw.stalled !== "boolean" ||
			(progressRaw.reason !== undefined && typeof progressRaw.reason !== "string") ||
			(progressRaw.lastProgressKey !== undefined && typeof progressRaw.lastProgressKey !== "string") ||
			(progressRaw.lastProgressAt !== undefined && typeof progressRaw.lastProgressAt !== "string") ||
			(progressRaw.stalledAt !== undefined && typeof progressRaw.stalledAt !== "string") ||
			(progressRaw.lastDigests !== undefined &&
				(!Array.isArray(progressRaw.lastDigests) ||
					progressRaw.lastDigests.some((digestValue) => typeof digestValue !== "string"))) ||
			(progressRaw.lastEvidence !== undefined &&
				(!Array.isArray(progressRaw.lastEvidence) ||
					progressRaw.lastEvidence.some((entry) => typeof entry !== "string")))
		) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${path}.progress is malformed`);
		}
	}
	if (
		parsed.revision !== undefined &&
		(typeof parsed.revision !== "number" || !Number.isInteger(parsed.revision) || parsed.revision < 0)
	) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${path}.revision is invalid`);
	}
	if (parsed.pauseReason !== undefined && typeof parsed.pauseReason !== "string") {
		throw new WorkflowOperationError("STATE_CORRUPT", `${path}.pauseReason is invalid`);
	}
	if (parsed.pausedAt !== undefined && typeof parsed.pausedAt !== "string") {
		throw new WorkflowOperationError("STATE_CORRUPT", `${path}.pausedAt is invalid`);
	}
	const validateCriteria = (raw: unknown, label: string): readonly RunCriterion[] => {
		if (raw === undefined) return [];
		if (!Array.isArray(raw)) throw new WorkflowOperationError("STATE_CORRUPT", `${label} must be an array`);
		const seen = new Set<string>();
		return raw.map((item, index) => {
			if (
				!isPlainRecord(item) ||
				typeof item.id !== "string" ||
				!/^C[0-9]+$/.test(item.id) ||
				seen.has(item.id) ||
				typeof item.text !== "string" ||
				item.text.length === 0
			) {
				throw new WorkflowOperationError("STATE_CORRUPT", `${label}[${index}] is malformed or duplicate`);
			}
			seen.add(item.id);
			return { id: item.id, text: item.text };
		});
	};
	const criteria = validateCriteria(parsed.criteria, `${path}.criteria`);
	const revisionsRaw = parsed.revisions;
	if (revisionsRaw !== undefined && !Array.isArray(revisionsRaw)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${path}.revisions must be an array`);
	}
	const revisions = (revisionsRaw ?? []).map((item, index) => {
		if (!isPlainRecord(item) || typeof item.revision !== "number" || !Number.isInteger(item.revision)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${path}.revisions[${index}] is malformed`);
		}
		for (const key of ["planId", "planPath", "planHash", "approvedReceiptHash", "reason", "at"] as const) {
			if (typeof item[key] !== "string") {
				throw new WorkflowOperationError("STATE_CORRUPT", `${path}.revisions[${index}].${key} is invalid`);
			}
		}
		if (
			!Array.isArray(item.affectedCriteria) ||
			item.affectedCriteria.some((id) => typeof id !== "string") ||
			typeof item.scopeBounded !== "boolean"
		) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${path}.revisions[${index}] is malformed`);
		}
		validateCriteria(item.criteria, `${path}.revisions[${index}].criteria`);
		return item;
	});
	const validateStoredDelivery = (deliveryRaw: unknown, label: string): void => {
		if (
			!isPlainRecord(deliveryRaw) ||
			(deliveryRaw.status !== "awaiting_acceptance" && deliveryRaw.status !== "partial") ||
			!Array.isArray(deliveryRaw.conditions) ||
			!Array.isArray(deliveryRaw.limitations ?? []) ||
			!Array.isArray(deliveryRaw.gaps ?? []) ||
			!Array.isArray(deliveryRaw.unresolved ?? [])
		) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${label} is malformed`);
		}
		for (const [index, condition] of (deliveryRaw.conditions as unknown[]).entries()) {
			if (
				!isPlainRecord(condition) ||
				typeof condition.id !== "string" ||
				!RUN_CRITERION_STATUSES.includes(condition.status as (typeof RUN_CRITERION_STATUSES)[number])
			) {
				throw new WorkflowOperationError("STATE_CORRUPT", `${label}.conditions[${index}] is malformed`);
			}
		}
	};
	const deliveryRaw = parsed.delivery;
	if (deliveryRaw !== undefined) validateStoredDelivery(deliveryRaw, `${path}.delivery`);
	const deliveryHistoryRaw = parsed.deliveryHistory;
	if (deliveryHistoryRaw !== undefined) {
		if (!Array.isArray(deliveryHistoryRaw)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${path}.deliveryHistory must be an array`);
		}
		for (const [index, item] of deliveryHistoryRaw.entries()) {
			validateStoredDelivery(item, `${path}.deliveryHistory[${index}]`);
		}
	}
	const seenDispatchIds = new Set<string>();
	for (const [index, dispatch] of (parsed.dispatches as unknown[]).entries()) {
		if (!isPlainRecord(dispatch)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${path}.dispatches[${index}] is malformed`);
		}
		const dispatchId = dispatch.dispatchId;
		if (
			typeof dispatchId !== "string" ||
			!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(dispatchId) ||
			seenDispatchIds.has(dispatchId)
		) {
			throw new WorkflowOperationError(
				"STATE_CORRUPT",
				`${path}.dispatches[${index}].dispatchId is invalid/duplicate`,
			);
		}
		seenDispatchIds.add(dispatchId);
		if (typeof dispatch.role !== "string" || !(RUN_ROLES as readonly string[]).includes(dispatch.role)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${path}.dispatches[${index}].role is invalid`);
		}
		if (dispatch.taskMode !== "artifact" && dispatch.taskMode !== "evidence") {
			throw new WorkflowOperationError("STATE_CORRUPT", `${path}.dispatches[${index}].taskMode is invalid`);
		}
		if (typeof dispatch.status !== "string" || !(DISPATCH_STATUSES as readonly string[]).includes(dispatch.status)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${path}.dispatches[${index}].status is invalid`);
		}
		const brief = dispatch.brief;
		if (
			!isPlainRecord(brief) ||
			typeof brief.objective !== "string" ||
			!Array.isArray(brief.backgroundFiles) ||
			!Array.isArray(brief.constraints) ||
			typeof brief.outputFormat !== "string"
		) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${path}.dispatches[${index}].brief is malformed`);
		}
		if (
			(dispatch.revision !== undefined &&
				(typeof dispatch.revision !== "number" || !Number.isInteger(dispatch.revision))) ||
			(dispatch.reviewOf !== undefined && typeof dispatch.reviewOf !== "string") ||
			(dispatch.criterionIds !== undefined &&
				(!Array.isArray(dispatch.criterionIds) || dispatch.criterionIds.some((id) => typeof id !== "string"))) ||
			(dispatch.reviewMode !== undefined &&
				!(RUN_REVIEW_MODES as readonly string[]).includes(dispatch.reviewMode as string)) ||
			(dispatch.verdict !== undefined &&
				!(RUN_VERDICTS as readonly string[]).includes(dispatch.verdict as string)) ||
			(dispatch.stale !== undefined && typeof dispatch.stale !== "boolean") ||
			(dispatch.staleReasons !== undefined &&
				(!Array.isArray(dispatch.staleReasons) ||
					dispatch.staleReasons.some((reason) => typeof reason !== "string")))
		) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${path}.dispatches[${index}] new fields are invalid`);
		}
	}
	const normalized: PlainRecord = {
		...parsed,
		budget: normalizedBudget,
		revision: parsed.revision ?? 0,
		criteria,
		revisions,
	};
	return normalized as unknown as RunDocument;
}

function readRunDocument(
	paths: StoragePaths,
	phaseDirRelative: string,
	runId: string,
): { readonly doc: RunDocument; readonly raw: string; readonly path: string } {
	const path = runFilePath(phaseDirRelative, runId);
	const read = readManagedText(paths, path);
	if (!read.exists || read.content === null) {
		throw new WorkflowOperationError("NOT_FOUND", `RUN.json not found: ${path}`, { path });
	}
	return { doc: parseRunDocument(read.content, path), raw: read.content, path };
}

function listRunIds(paths: StoragePaths, phaseDirRelative: string): string[] {
	const runsRel = `${phaseDirRelative}/runs`;
	const runsAbs = join(paths.projectRoot, ...runsRel.split("/"));
	if (!existsSync(runsAbs)) return [];
	assertNoSymlinkSegments(paths.projectRoot, runsRel);
	const resolved = resolvePathInsideRoot(paths.projectRoot, runsRel, { allowMissing: true, forWrite: true });
	if (!existsSync(resolved.absolutePath)) return [];
	const stat = lstatSync(resolved.absolutePath);
	if (stat.isSymbolicLink() || !stat.isDirectory()) return [];
	const out: string[] = [];
	for (const entry of readdirSync(resolved.absolutePath, { withFileTypes: true }).sort((a, b) =>
		a.name.localeCompare(b.name),
	)) {
		if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
		if (!RUN_ID_PATTERN.test(entry.name)) continue;
		out.push(entry.name);
	}
	return out;
}

interface StoredRun {
	readonly phaseDirRelative: string;
	readonly runId: string;
	readonly runPath: string;
	readonly raw: string;
	readonly doc: RunDocument;
}

export function currentRunReceipt(paths: StoragePaths, phaseId: string, planId: string | null | undefined) {
	if (!planId) return;
	const runs = listAllStoredRuns(paths).filter((item) => item.doc.phaseId === phaseId && item.doc.planId === planId);
	const item = runs.sort((a, b) => Date.parse(b.doc.updatedAt) - Date.parse(a.doc.updatedAt))[0];
	if (!item) return;
	const doc = item.doc;
	const pending = doc.dispatches
		.filter((d) => d.status === "unknown" || d.status === "running")
		.map((d) => d.dispatchId + " " + d.status);
	const file = resolvePathInsideRoot(paths.projectRoot, doc.planPath, { forWrite: false }).absolutePath;
	const stale = sha256Hex(readFileSync(file)) !== doc.planHash.replace(/^sha256:/, "");
	const status = doc.delivery?.status ?? doc.status;
	const issues = [...pending, ...(doc.delivery?.gaps ?? []), ...(doc.delivery?.unresolved ?? [])];
	if (stale) issues.push("PLAN version changed");
	const ready = !doc.unknown && status === "awaiting_acceptance" && !issues.length;
	return { status, ready, issues, path: item.runPath, updatedAt: doc.updatedAt, runId: doc.runId, planId };
}
function listAllStoredRuns(paths: StoragePaths): StoredRun[] {
	const phasesDir = join(paths.projectRoot, "phases");
	if (!existsSync(phasesDir)) return [];
	const stat = lstatSync(phasesDir);
	if (stat.isSymbolicLink() || !stat.isDirectory()) {
		throw new WorkflowOperationError("PATH_DENIED", "phases root must be a real directory");
	}
	const out: StoredRun[] = [];
	for (const entry of readdirSync(phasesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
		if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
		const phaseDirRelative = `phases/${entry.name}`;
		const ids = listRunIds(paths, phaseDirRelative);
		for (const runId of ids) {
			// Fail closed: a corrupt RUN.json must not be silently skipped by shared
			// budget / multiPlan accounting or init checks.
			const read = readRunDocument(paths, phaseDirRelative, runId);
			out.push({
				phaseDirRelative,
				runId,
				runPath: read.path,
				raw: read.raw,
				doc: read.doc,
			});
		}
	}
	return out;
}

function sharedBudgetRuns(paths: StoragePaths, budgetId: string): StoredRun[] {
	return listAllStoredRuns(paths).filter((run) => run.doc.budgetId === budgetId);
}

function sharedBudgetUsage(
	paths: StoragePaths,
	budgetId: string,
): {
	readonly dispatchCount: number;
	readonly runningCount: number;
	readonly unknownCount: number;
	readonly earliestCreatedMs: number;
	readonly runCount: number;
} {
	const runs = sharedBudgetRuns(paths, budgetId);
	let dispatchCount = 0;
	let runningCount = 0;
	let unknownCount = 0;
	let earliestCreatedMs = Number.POSITIVE_INFINITY;
	for (const run of runs) {
		dispatchCount += run.doc.dispatches.length;
		// Unknown outcomes still occupy an in-flight slot until reconciled.
		runningCount += run.doc.dispatches.filter(
			(dispatch) => dispatch.status === "running" || dispatch.status === "unknown",
		).length;
		unknownCount += run.doc.dispatches.filter((dispatch) => dispatch.status === "unknown").length;
		const created = Date.parse(run.doc.createdAt);
		if (!Number.isNaN(created)) earliestCreatedMs = Math.min(earliestCreatedMs, created);
	}
	return {
		dispatchCount,
		runningCount,
		unknownCount,
		earliestCreatedMs: Number.isFinite(earliestCreatedMs) ? earliestCreatedMs : Number.NaN,
		runCount: runs.length,
	};
}

function isActiveRun(doc: RunDocument): boolean {
	return (
		doc.unknown ||
		doc.status === "running" ||
		doc.status === "paused" ||
		doc.status === "unknown" ||
		doc.dispatches.some((dispatch) => dispatch.status === "running" || dispatch.status === "unknown")
	);
}

function nowIso(clock: ClockPort): string {
	return clock.now();
}

function checkpointId(index: number): string {
	return `C-${String(index).padStart(3, "0")}`;
}

function checkpointsMarkdown(doc: RunDocument): string {
	const lines = [
		`# CHECKPOINTS — ${singleLine(doc.runId)}`,
		"",
		`Phase: ${singleLine(doc.phaseId)}`,
		`Plan: ${singleLine(doc.planId)} (${singleLine(doc.planPath)})`,
		`Run status: ${singleLine(doc.status)}`,
		"",
		"## Checkpoints",
		"",
	];
	if (doc.checkpoints.length === 0) {
		lines.push("- (no checkpoints recorded yet)");
	} else {
		for (const checkpoint of doc.checkpoints) {
			lines.push(
				`- ${singleLine(checkpoint.id)} ${singleLine(checkpoint.at)} — ${singleLine(checkpoint.note)}${checkpoint.progress ? ` [progress: ${singleLine(checkpoint.progress)}]` : ""}`,
			);
		}
	}
	lines.push("");
	return `${lines.join("\n")}\n`;
}

function reportMarkdown(doc: RunDocument, summary: string, body?: string): string {
	const delivery = doc.delivery;
	const criteria = doc.criteria ?? [];
	const lines = [
		`# RUN-REPORT — ${singleLine(doc.runId)}`,
		"",
		`Phase: ${singleLine(doc.phaseId)}`,
		`Plan: ${singleLine(doc.planId)} (${singleLine(doc.planPath)})`,
		`Revision: ${doc.revision ?? 0}`,
		`Objective: ${singleLine(doc.objective)}`,
		`Status: ${RUN_BOUNDARY}`,
		`Delivery status: ${singleLine(delivery?.status ?? RUN_BOUNDARY)}`,
		`Boundary: ${RUN_BOUNDARY}; acceptance is not written by run-plan (use close with explicit user confirmation).`,
		`Acceptance written: ${delivery ? String(delivery.acceptanceWritten) : "false"}`,
		`Summary: ${singleLine(summary)}`,
		"",
		"## Dispatches",
		"",
	];
	if (doc.dispatches.length === 0) {
		lines.push("- (none)");
	} else {
		for (const dispatch of doc.dispatches) {
			lines.push(
				`- ${singleLine(dispatch.dispatchId)} role=${singleLine(dispatch.role)} taskMode=${singleLine(dispatch.taskMode)} status=${singleLine(dispatch.status)} revision=${dispatch.revision ?? 0}${dispatch.reviewOf ? ` reviewOf=${singleLine(dispatch.reviewOf)}` : ""}${dispatch.criterionIds ? ` criterionIds=${dispatch.criterionIds.map(singleLine).join(",")}` : ""}${dispatch.reviewMode ? ` reviewMode=${singleLine(dispatch.reviewMode)}` : ""}${dispatch.verdict ? ` verdict=${singleLine(dispatch.verdict)}` : ""}${dispatch.stale === true ? ` stale=true staleReasons=${(dispatch.staleReasons ?? []).map(singleLine).join(",")}` : ""}`,
			);
		}
	}
	lines.push("", "## Criteria", "");
	if (criteria.length === 0) {
		lines.push("- (none; legacy PLAN without completion criteria)");
	} else {
		for (const criterion of criteria) lines.push(`- ${singleLine(criterion.id)}: ${singleLine(criterion.text)}`);
	}
	lines.push("", "## Conditions", "");
	if (delivery === undefined || delivery.conditions.length === 0) {
		lines.push("- (none)");
	} else {
		for (const condition of delivery.conditions) {
			const parts = [`status=${singleLine(condition.status)}`];
			if (condition.outcome !== undefined) parts.push(`outcome=${singleLine(condition.outcome)}`);
			if (condition.evidence !== undefined) {
				parts.push(`evidence=${condition.evidence.map(singleLine).join(",") || "(empty)"}`);
			}
			if (condition.reviewerDispatchId !== undefined) {
				parts.push(`reviewer=${singleLine(condition.reviewerDispatchId)}`);
			}
			if (condition.waivedByReviewer !== undefined) {
				parts.push(`waivedByReviewer=${singleLine(condition.waivedByReviewer)}`);
			}
			if (condition.reason !== undefined) parts.push(`reason=${singleLine(condition.reason)}`);
			lines.push(`- ${singleLine(condition.id)} ${parts.join(" ")}`);
		}
	}
	lines.push("", "## Reviews", "");
	const reviews = delivery?.reviews ?? [];
	if (reviews.length === 0) {
		lines.push("- (none)");
	} else {
		for (const review of reviews) {
			lines.push(
				`- criterion=${singleLine(review.criterionId)} reviewer=${singleLine(review.reviewerDispatchId ?? "(none)")} accepted=${String(review.accepted)}${review.verdict ? ` verdict=${singleLine(review.verdict)}` : ""} detail=${singleLine(review.detail)}`,
			);
		}
	}
	lines.push("", "## Gaps", "");
	const gaps = delivery?.gaps ?? [];
	if (gaps.length === 0) {
		lines.push("- (none)");
	} else {
		for (const gap of gaps) lines.push(`- ${singleLine(gap)}`);
	}
	lines.push("", "## Limitations", "");
	const limitations = delivery?.limitations ?? [];
	if (limitations.length === 0) {
		lines.push("- (none)");
	} else {
		for (const limitation of limitations) lines.push(`- ${singleLine(limitation)}`);
	}
	lines.push("", "## Unresolved", "");
	const unresolved = delivery?.unresolved ?? [];
	if (unresolved.length === 0) {
		lines.push("- (none)");
	} else {
		for (const item of unresolved) lines.push(`- ${singleLine(item)}`);
	}
	lines.push("", "## Checkpoints", "");
	if (doc.checkpoints.length === 0) {
		lines.push("- (none)");
	} else {
		for (const checkpoint of doc.checkpoints) {
			lines.push(`- ${singleLine(checkpoint.id)} ${singleLine(checkpoint.at)} — ${singleLine(checkpoint.note)}`);
		}
	}
	if (body !== undefined && body.trim().length > 0) {
		lines.push("", "## Report", "", body.trim());
	}
	lines.push("");
	return `${lines.join("\n")}\n`;
}

function evaluateGateInternal(
	paths: StoragePaths,
	payload: PlainRecord,
	options: { readonly skipRunDrift?: boolean } = {},
): { readonly stateHash: string; readonly evaluation: GateEvaluation; readonly planContent?: string } {
	const loaded = loadStateOrThrow(paths);
	const phaseIdRaw = payload.phaseId;
	if (typeof phaseIdRaw !== "string" || phaseIdRaw.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "run-plan requires phaseId");
	}
	validatePhaseId(phaseIdRaw);
	const phaseId = phaseIdRaw;
	const node = findNode(loaded.state, phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseIdRaw}`);
	const blockers: string[] = [];
	let reason: string | undefined;
	const planIdRequested = optionalString(payload.planId, "planId", { max: 64 });
	const currentPlan = node.keyInfo.currentPlan;
	const planState = node.keyInfo.planState;
	let planPath: string | null = null;
	let planHash: string | null = null;
	let planContent: string | undefined;
	if (node.status === "archived") {
		return {
			stateHash: loaded.stateHash,
			evaluation: {
				gate: "blocked",
				allowed: false,
				phaseId,
				planId: currentPlan,
				planPath: null,
				planHash: null,
				planState,
				blockers: ["phase_archived"],
				reason: `phase ${phaseId} is archived`,
			},
		};
	}
	if (node.status === "accepted") {
		return {
			stateHash: loaded.stateHash,
			evaluation: {
				gate: "blocked",
				allowed: false,
				phaseId,
				planId: currentPlan,
				planPath: null,
				planHash: null,
				planState,
				blockers: ["phase_accepted"],
				reason: `phase ${phaseId} is accepted`,
			},
		};
	}
	if (planState !== "approved" && planState !== "running") {
		blockers.push("plan_not_approved");
		reason = `planState is ${planState}; an approved PLAN is required`;
	}
	if (planIdRequested !== undefined && currentPlan !== null && planIdRequested !== currentPlan) {
		blockers.push("plan_id_mismatch");
		reason = `planId ${planIdRequested} does not match currentPlan ${currentPlan}`;
	}
	const planCheck = checkCurrentPlanResolution(paths, node);
	if (!planCheck.ok || planCheck.plan === null || !planCheck.plan.exists) {
		blockers.push("plan_missing");
		reason = planCheck.reason ?? "current PLAN file is missing";
	} else {
		const planInfo = readPlan(paths, node);
		const content = planInfo.content;
		if (content === null || content.trim().length === 0) {
			blockers.push("plan_empty");
			reason = `PLAN file is empty or unreadable: ${planInfo.relativePath}`;
		} else {
			planPath = planInfo.relativePath;
			planContent = content;
			planHash = shaRef(content);
		}
	}
	// Approval receipt binds the approved PLAN bytes even before the first run
	// exists; an edited PLAN after approval fails closed.
	if (blockers.length === 0 && planHash !== null && planPath !== null) {
		const receiptPath = `state/.workflow/plan-approvals/${phaseId}.json`;
		try {
			const receiptText = readManagedText(paths, receiptPath);
			if (!receiptText.exists || receiptText.content === null) {
				blockers.push("plan_approval_receipt_missing");
				reason = `PLAN approval receipt is missing: ${receiptPath}`;
			} else {
				const receipt = parseJsonContent<Record<string, unknown>>(receiptText.content, receiptPath);
				const expectedPlanId = planIdRequested ?? currentPlan;
				if (
					!isPlainRecord(receipt) ||
					receipt.schemaVersion !== "pg-plan-approval-1" ||
					receipt.phaseId !== phaseId ||
					receipt.planId !== expectedPlanId ||
					receipt.planPath !== planPath ||
					receipt.planHash !== planHash
				) {
					blockers.push("plan_approval_drifted");
					blockers.push("plan_bytes_drifted");
					reason = `PLAN bytes or identity drifted from approval receipt (${receiptPath})`;
				}
			}
		} catch (error) {
			blockers.push("plan_approval_receipt_corrupt");
			reason = error instanceof Error ? error.message : String(error);
		}
	}
	// Byte drift check for this phase/plan against existing run records.
	if (blockers.length === 0 && planHash !== null && planPath !== null && options.skipRunDrift !== true) {
		const phaseDir = findPhaseDirectory(paths, phaseId);
		if (phaseDir) {
			for (const runId of listRunIds(paths, phaseDir.relativePath)) {
				try {
					const existing = readRunDocument(paths, phaseDir.relativePath, runId);
					// Terminal delivered (awaiting_acceptance) and cancelled runs do not
					// block a re-approved PLAN from driving revise or a new init.
					if (existing.doc.status === "cancelled" || existing.doc.status === "awaiting_acceptance") {
						continue;
					}
					if (
						existing.doc.phaseId === phaseId &&
						existing.doc.planId === (planIdRequested ?? currentPlan) &&
						existing.doc.planHash !== planHash
					) {
						blockers.push("plan_bytes_drifted");
						reason = `PLAN bytes changed since run ${runId} was initialized (${existing.doc.planPath})`;
						break;
					}
				} catch (error) {
					if (error instanceof WorkflowOperationError && error.code === "STATE_CORRUPT") {
						blockers.push("run_record_corrupt");
						reason = error.message;
						break;
					}
					throw error;
				}
			}
			if (typeof payload.runId === "string" && RUN_ID_PATTERN.test(payload.runId)) {
				try {
					const requested = readRunDocument(paths, phaseDir.relativePath, payload.runId);
					if (requested.doc.planHash !== planHash) {
						if (!blockers.includes("plan_bytes_drifted")) blockers.push("plan_bytes_drifted");
						reason = `PLAN bytes changed since run ${payload.runId} was initialized`;
					}
				} catch (error) {
					if (error instanceof WorkflowOperationError && error.code === "STATE_CORRUPT") {
						blockers.push("run_record_corrupt");
						reason = error.message;
					}
				}
			}
		}
	}
	if (blockers.length > 0 || planHash === null || planPath === null) {
		return {
			stateHash: loaded.stateHash,
			evaluation: {
				gate: "blocked",
				allowed: false,
				phaseId,
				planId: currentPlan,
				planPath,
				planHash,
				planState,
				blockers: blockers.length > 0 ? [...new Set(blockers)] : ["plan_missing"],
				...(reason !== undefined ? { reason } : {}),
			},
		};
	}
	return {
		stateHash: loaded.stateHash,
		planContent,
		evaluation: {
			gate: planState === "running" ? "running" : "approved",
			allowed: true,
			phaseId,
			planId: currentPlan,
			planPath,
			planHash,
			planState,
			blockers: [],
		},
	};
}

function planGate(paths: StoragePaths, payload: PlainRecord): PlannedRun {
	const { stateHash, evaluation } = evaluateGateInternal(paths, payload);
	if (!evaluation.allowed) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`run-plan gate blocked: ${evaluation.blockers.join(", ")}${evaluation.reason ? ` — ${evaluation.reason}` : ""}`,
			{ gate: evaluation },
		);
	}
	const previewDigest = digest({
		action: "run-plan.gate",
		baseStateHash: stateHash,
		phaseId: evaluation.phaseId,
		planId: evaluation.planId,
		planHash: evaluation.planHash,
		planState: evaluation.planState,
	});
	const previewData = {
		action: "gate",
		gate: "open",
		allowed: true,
		approved: true,
		phaseId: evaluation.phaseId,
		planId: evaluation.planId,
		planPath: evaluation.planPath,
		planHash: evaluation.planHash,
		planState: evaluation.planState,
		blockers: [],
		readOnly: true,
		stateHash,
	};
	return {
		action: "gate",
		previewDigest,
		baseStateHash: stateHash,
		summary: `run-plan gate open for phase ${evaluation.phaseId} plan ${evaluation.planId} (${evaluation.planPath})`,
		changed: false,
		warnings: [],
		previewData,
		perform: async () => okRead(previewData),
	};
}

function nextRunId(paths: StoragePaths, phaseDirRelative: string): string {
	const existing = new Set(listRunIds(paths, phaseDirRelative));
	let max = 0;
	for (const id of existing) {
		const match = /^run-([0-9]+)$/.exec(id);
		if (match) max = Math.max(max, Number(match[1]));
	}
	for (let next = max + 1; next < max + 1000; next += 1) {
		const candidate = `run-${String(next).padStart(3, "0")}`;
		if (!existing.has(candidate)) return candidate;
	}
	return `run-${randomBytes(4).toString("hex")}`;
}

function planInit(paths: StoragePaths, payload: PlainRecord, _clock: ClockPort): PlannedRun {
	const { stateHash, evaluation } = evaluateGateInternal(paths, payload);
	if (
		!evaluation.allowed ||
		evaluation.planId === null ||
		evaluation.planPath === null ||
		evaluation.planHash === null
	) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`run-plan init requires open gate (approved PLAN); blockers: ${evaluation.blockers.join(", ")}`,
			{ gate: evaluation },
		);
	}
	const phaseId = evaluation.phaseId;
	const phaseDir = findPhaseDirectory(paths, phaseId);
	if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${phaseId}`);
	const runId = payload.runId === undefined ? nextRunId(paths, phaseDir.relativePath) : validateRunId(payload.runId);
	const runPath = runFilePath(phaseDir.relativePath, runId);
	if (readManagedText(paths, runPath).exists) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`RUN.json already exists for ${runId}; use update/dispatch or inspect`,
			{
				runId,
				path: runPath,
			},
		);
	}
	for (const otherId of listRunIds(paths, phaseDir.relativePath)) {
		const prior = readRunDocument(paths, phaseDir.relativePath, otherId).doc;
		if (
			prior.unknown ||
			prior.status === "running" ||
			prior.status === "paused" ||
			prior.dispatches.some((item) => item.status === "running" || item.status === "unknown")
		)
			throw new WorkflowOperationError("CONFLICT", "Resolve the outstanding run before starting another");
	}
	const budget = validateBudget(payload.budget, payload.roles);
	const budgetId = optionalString(payload.budgetId, "budgetId", { max: 128 }) ?? `budget-${phaseId}-${runId}`;
	if (payload.multiPlan !== undefined && typeof payload.multiPlan !== "boolean") {
		throw new WorkflowOperationError("INVALID_INPUT", "init.multiPlan must be boolean");
	}
	const multiPlan = payload.multiPlan === true;
	if (!multiPlan && budget.maxSubagents > 1)
		throw new WorkflowOperationError("INVALID_INPUT", "Parallel dispatch requires explicit multiPlan approval");
	const allRuns = listAllStoredRuns(paths);
	const sameBudgetRuns = allRuns.filter((run) => run.doc.budgetId === budgetId);
	const activeOtherRuns = allRuns.filter((run) => run.doc.phaseId !== phaseId && isActiveRun(run.doc));
	if (sameBudgetRuns.length > 0 && !multiPlan) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`budgetId ${budgetId} is already used by another run; parallel plans require multiPlan:true with the same shared budget`,
			{ budgetId, multiPlanRequired: true },
		);
	}
	if (activeOtherRuns.length > 0 && !multiPlan) {
		throw new WorkflowOperationError(
			"CONFLICT",
			"another active plan/run exists; parallel plans require multiPlan:true with the same shared budget",
			{ multiPlanRequired: true },
		);
	}
	if (multiPlan) {
		if (activeOtherRuns.some((run) => run.doc.budgetId !== budgetId)) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`multiPlan requires the same budgetId ${budgetId} as active runs`,
				{ budgetId },
			);
		}
		for (const other of sameBudgetRuns) {
			if (!budgetsEqual(other.doc.budget, budget)) {
				throw new WorkflowOperationError(
					"CONFLICT",
					`shared budgetId ${budgetId} requires an identical budget; budgets cannot be changed after init`,
					{ budgetId, existingBudget: other.doc.budget, requestedBudget: budget },
				);
			}
		}
	}
	const node = findNode(loadStateOrThrow(paths).state, phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
	const planInfo = readPlan(paths, node);
	const planContent = planInfo.content;
	if (planContent === null || shaRef(planContent) !== evaluation.planHash) {
		throw new WorkflowOperationError("CONFLICT", "Current PLAN bytes changed while initializing the run");
	}
	const criteria = parsePlanCriteria(planContent);
	const objective =
		optionalString(payload.objective, "objective", { max: 1000 }) ??
		node.title ??
		`Managed run ${runId} for phase ${phaseId}`;
	const checkpointsPath = checkpointsFilePath(phaseDir.relativePath, runId);
	const previewDigest = digest({
		action: "run-plan.init",
		baseStateHash: stateHash,
		runId,
		phaseId,
		planId: evaluation.planId,
		planPath: evaluation.planPath,
		planHash: evaluation.planHash,
		objective,
		budgetId,
		budget,
		criteria,
		multiPlan,
	});
	const previewData = {
		action: "init",
		runId,
		phaseId,
		planId: evaluation.planId,
		planPath: evaluation.planPath,
		planHash: evaluation.planHash,
		objective,
		budgetId,
		budget,
		criteria,
		revision: 0,
		multiPlan,
		status: "running",
		runPath,
		checkpointsPath,
		stateHash,
		changed: true,
	};
	return {
		action: "init",
		previewDigest,
		baseStateHash: stateHash,
		summary: `initialize run ${runId} for phase ${phaseId} (${runPath}, schema pg-run-1)\nBudget · ${budget.roles.join(", ")} · ${budget.maxDispatches} dispatch(es) · ${budget.maxSubagents} concurrent · ${budget.maxDurationMs} ms`,
		changed: true,
		warnings: ["RUN.json is a phase run record, not a second project state; project state is unchanged."],
		previewData,
		perform: async ({ paths: p, clock: c }) => {
			const now = nowIso(c);
			const doc: RunDocument = {
				schemaVersion: RUN_SCHEMA_VERSION,
				runId,
				phaseId,
				planId: evaluation.planId as string,
				planPath: evaluation.planPath as string,
				planHash: evaluation.planHash as string,
				objective,
				status: "running",
				unknown: false,
				budgetId,
				budget,
				multiPlan,
				revision: 0,
				criteria,
				revisions: [],
				checkpoints: [],
				dispatches: [],
				lateResults: [],
				reconciliations: [],
				createdAt: now,
				updatedAt: now,
				checkpointsPath,
			};
			const write = writeManagedTextFiles(
				p,
				[
					{ relativePath: runPath, content: formatJson(doc) },
					{ relativePath: checkpointsPath, content: checkpointsMarkdown(doc) },
				],
				c,
			);
			const readBack = readRunDocument(p, phaseDir.relativePath, runId);
			if (
				readBack.doc.status !== "running" ||
				readBack.doc.planHash !== evaluation.planHash ||
				(readBack.doc.criteria ?? []).length !== criteria.length
			) {
				throw new WorkflowOperationError("IO_FAILED", "RUN.json readback validation failed");
			}
			return okCommitted(
				{
					action: "init",
					runId,
					phaseId,
					planId: evaluation.planId,
					planPath: evaluation.planPath,
					planHash: evaluation.planHash,
					runPath,
					checkpointsPath,
					status: "running",
					budget,
					budgetId,
					multiPlan,
					criteria,
					revision: 0,
					stateHash,
					changed: true,
					...(write.backupRef !== undefined ? { backupRef: write.backupRef } : {}),
				},
				["RUN.json is a phase run record, not a second project state; project state is unchanged."],
			);
		},
	};
}

function locateRun(
	paths: StoragePaths,
	payload: PlainRecord,
): {
	readonly phaseId: string;
	readonly phaseDirRelative: string;
	readonly runId: string;
	readonly doc: RunDocument;
	readonly raw: string;
	readonly runPath: string;
} {
	const phaseIdRaw = optionalString(payload.phaseId, "phaseId", { max: 32 });
	const runIdRaw = optionalString(payload.runId, "runId", { max: 128 });
	const phaseId = phaseIdRaw;
	let phaseDirRelative: string | undefined;
	if (phaseId !== undefined) {
		validatePhaseId(phaseId);
		const dir = findPhaseDirectory(paths, phaseId);
		if (!dir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${phaseId}`);
		phaseDirRelative = dir.relativePath;
	}
	if (phaseId !== undefined && phaseDirRelative !== undefined) {
		let runId: string;
		if (runIdRaw !== undefined) {
			runId = validateRunId(runIdRaw);
		} else {
			const ids = listRunIds(paths, phaseDirRelative);
			if (ids.length === 0) throw new WorkflowOperationError("NOT_FOUND", `no runs found for phase ${phaseId}`);
			runId =
				ids
					.filter((id) => id.startsWith("run-"))
					.sort()
					.pop() ?? ids[ids.length - 1];
		}
		const read = readRunDocument(paths, phaseDirRelative, runId);
		return {
			phaseId,
			phaseDirRelative,
			runId,
			doc: read.doc,
			raw: read.raw,
			runPath: read.path,
		};
	}
	if (runIdRaw === undefined) {
		throw new WorkflowOperationError("INVALID_INPUT", "runId or phaseId is required to locate a run");
	}
	const runId = validateRunId(runIdRaw);
	const matches: {
		phaseId: string;
		phaseDirRelative: string;
		runId: string;
		doc: RunDocument;
		raw: string;
		runPath: string;
	}[] = [];
	const phasesDir = join(paths.projectRoot, "phases");
	if (!existsSync(phasesDir)) throw new WorkflowOperationError("NOT_FOUND", `run not found: ${runId}`);
	const phasesStat = lstatSync(phasesDir);
	if (phasesStat.isSymbolicLink() || !phasesStat.isDirectory()) {
		throw new WorkflowOperationError("PATH_DENIED", "phases root must be a real directory");
	}
	for (const entry of readdirSync(phasesDir, { withFileTypes: true })) {
		if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
		const relative = `phases/${entry.name}`;
		const candidateRunDir = `${relative}/runs/${runId}`;
		const runPath = `${candidateRunDir}/RUN.json`;
		let read: ReturnType<typeof readManagedText>;
		try {
			read = readManagedText(paths, runPath);
		} catch {
			continue;
		}
		if (!read.exists || read.content === null) continue;
		const doc = parseRunDocument(read.content, runPath);
		matches.push({
			phaseId: doc.phaseId,
			phaseDirRelative: relative,
			runId,
			doc,
			raw: read.content,
			runPath,
		});
	}
	if (matches.length === 0) throw new WorkflowOperationError("NOT_FOUND", `run not found: ${runId}`);
	if (matches.length > 1) {
		throw new WorkflowOperationError("CONFLICT", `runId ${runId} exists in multiple phases; provide phaseId`);
	}
	return matches[0];
}

function progressOf(doc: RunDocument): RunProgressState {
	return doc.progress ?? { attempts: 0, stalled: false };
}

function progressStalled(doc: RunDocument): boolean {
	return doc.progress?.stalled === true || (doc.status === "paused" && doc.pauseReason === "no_progress");
}

function assertRunNotStalled(doc: RunDocument, action: string): void {
	if (!progressStalled(doc)) return;
	throw new WorkflowOperationError(
		"CONFLICT",
		`run ${doc.runId} is stalled (no_progress); provide verified new evidence or resume before ${action}`,
		{ reason: "NO_PROGRESS_STALL", progress: progressOf(doc) },
	);
}

interface ProgressAttemptInput {
	readonly progressKey?: string;
	readonly advanced?: boolean;
	readonly evidence: readonly ParsedEvidenceRef[];
}

interface ProgressEvaluation {
	readonly next: RunProgressState;
	readonly advancedVerified: boolean;
	readonly verifiedDigests: readonly string[];
	readonly verifiedEvidence: readonly string[];
	readonly transition: "none" | "advanced" | "attempt" | "stall";
}

function evaluateProgress(
	paths: StoragePaths,
	doc: RunDocument,
	input: ProgressAttemptInput,
	now: string,
): ProgressEvaluation {
	const prev = progressOf(doc);
	let advancedVerified = false;
	let verifiedDigests: string[] = [];
	const verifiedEvidence: string[] = [];
	if (input.advanced === true && input.evidence.length > 0) {
		let allOk = true;
		for (const ref of input.evidence) {
			const check = verifyEvidenceRef(paths, ref);
			if (!check.ok || check.digest === undefined) {
				allOk = false;
				break;
			}
			verifiedDigests.push(check.digest);
			verifiedEvidence.push(ref.raw);
		}
		if (allOk) {
			verifiedDigests = [...new Set(verifiedDigests)];
			const previousDigests = new Set(prev.lastDigests ?? []);
			advancedVerified = verifiedDigests.some((digestValue) => !previousDigests.has(digestValue));
		} else {
			verifiedDigests = [];
			verifiedEvidence.length = 0;
		}
	}
	if (advancedVerified) {
		const next: RunProgressState = {
			attempts: 0,
			stalled: false,
			...(input.progressKey !== undefined
				? { lastProgressKey: input.progressKey }
				: prev.lastProgressKey !== undefined
					? { lastProgressKey: prev.lastProgressKey }
					: {}),
			lastProgressAt: now,
			lastDigests: verifiedDigests,
			lastEvidence: verifiedEvidence,
		};
		return { next, advancedVerified, verifiedDigests, verifiedEvidence, transition: "advanced" };
	}
	const annotated = input.progressKey !== undefined || input.advanced === true;
	if (!annotated) {
		return { next: prev, advancedVerified, verifiedDigests, verifiedEvidence, transition: "none" };
	}
	const { reason: _reason, stalledAt: _stalledAt, ...base } = prev;
	const attempts = prev.attempts + 1;
	const stalled = attempts >= 3;
	const next: RunProgressState = {
		...base,
		attempts,
		stalled,
		...(input.progressKey !== undefined ? { lastProgressKey: input.progressKey } : {}),
		...(stalled ? { reason: "no_progress", stalledAt: now } : {}),
	};
	return {
		next,
		advancedVerified,
		verifiedDigests,
		verifiedEvidence,
		transition: stalled ? "stall" : "attempt",
	};
}

function progressOutcomeKey(evaluation: ProgressEvaluation): string {
	return JSON.stringify({
		transition: evaluation.transition,
		advancedVerified: evaluation.advancedVerified,
		attempts: evaluation.next.attempts,
		stalled: evaluation.next.stalled,
		reason: evaluation.next.reason ?? null,
		lastProgressKey: evaluation.next.lastProgressKey ?? null,
		lastDigests: evaluation.next.lastDigests ?? [],
		lastEvidence: evaluation.next.lastEvidence ?? [],
	});
}

function planUpdate(paths: StoragePaths, payload: PlainRecord, clock: ClockPort): PlannedRun {
	const located = locateRun(paths, payload);
	const stateHash = loadStateOrThrow(paths).stateHash;
	const { doc, raw } = located;
	requireCurrentRun(paths, doc);
	const pausedForNoProgress = doc.status === "paused" && doc.pauseReason === "no_progress";
	if (doc.status !== "running" && !pausedForNoProgress) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`run ${doc.runId} status is ${doc.status}; update requires a running run`,
			{ status: doc.status },
		);
	}
	const checkpointRaw = payload.checkpoint ?? payload.summary ?? payload.notes;
	let note: string;
	let progress: string | undefined;
	let nested: PlainRecord | undefined;
	if (isPlainRecord(checkpointRaw)) {
		nested = checkpointRaw;
		note = requireString(
			checkpointRaw.note ?? checkpointRaw.summary ?? checkpointRaw.text ?? checkpointRaw.message,
			"checkpoint",
			{ max: 1000 },
		);
		const rawProgress = checkpointRaw.progress;
		if (rawProgress !== undefined) {
			progress =
				typeof rawProgress === "number"
					? String(rawProgress)
					: requireString(rawProgress, "checkpoint.progress", { max: 500 });
		}
	} else {
		note = requireString(checkpointRaw, "checkpoint", { max: 1000 });
	}
	const rawKey = nested?.progressKey !== undefined ? nested.progressKey : payload.progressKey;
	const progressKey = rawKey === undefined ? undefined : requireString(rawKey, "update.progressKey", { max: 200 });
	const rawAdvanced = nested?.advanced !== undefined ? nested.advanced : payload.advanced;
	if (rawAdvanced !== undefined && typeof rawAdvanced !== "boolean") {
		throw new WorkflowOperationError("INVALID_INPUT", "update.advanced must be boolean");
	}
	const advanced = rawAdvanced === undefined ? undefined : rawAdvanced;
	const rawEvidence = nested?.evidence !== undefined ? nested.evidence : payload.evidence;
	const evidenceRefs = parseEvidenceList(rawEvidence, "update.evidence", 64);
	for (const ref of evidenceRefs) {
		const unsafe = evidencePathSafetyError(paths, ref);
		if (unsafe !== null) throw new WorkflowOperationError("INVALID_INPUT", unsafe);
	}
	const progressInput: ProgressAttemptInput = {
		...(progressKey !== undefined ? { progressKey } : {}),
		...(advanced !== undefined ? { advanced } : {}),
		evidence: evidenceRefs,
	};
	const previewNow = nowIso(clock);
	const evaluation = evaluateProgress(paths, doc, progressInput, previewNow);
	if (pausedForNoProgress && !evaluation.advancedVerified) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`run ${doc.runId} is stalled (no_progress); provide verified new evidence or resume`,
			{ reason: "NO_PROGRESS_STALL", progress: progressOf(doc) },
		);
	}
	const statusAfter =
		evaluation.transition === "stall"
			? "paused"
			: pausedForNoProgress && evaluation.advancedVerified
				? "running"
				: doc.status;
	const id = checkpointId(doc.checkpoints.length + 1);
	const logicalCheckpoint = { id, note, ...(progress !== undefined ? { progress } : {}) };
	const logicalProgress = {
		progressKey: progressKey ?? null,
		advanced: advanced ?? null,
		evidence: evidenceRefs.map((ref) => ref.raw),
		outcome: progressOutcomeKey(evaluation),
		statusAfter,
	};
	const previewDigest = digest({
		action: "run-plan.update",
		baseStateHash: stateHash,
		runId: located.runId,
		phaseId: located.phaseId,
		existingRunHash: sha256Hex(raw),
		checkpoint: logicalCheckpoint,
		progress: logicalProgress,
	});
	const warnings =
		evaluation.transition === "stall"
			? ["Three consecutive non-advancing progress-annotated updates; run paused with pauseReason no_progress."]
			: [];
	const previewData = {
		action: "update",
		runId: located.runId,
		phaseId: located.phaseId,
		checkpoint: logicalCheckpoint,
		progress: evaluation.next,
		advancedVerified: evaluation.advancedVerified,
		stalled: evaluation.next.stalled,
		...(evaluation.next.reason !== undefined ? { progressReason: evaluation.next.reason } : {}),
		status: statusAfter,
		runPath: located.runPath,
		checkpointsPath: checkpointsFilePath(located.phaseDirRelative, located.runId),
		stateHash,
		changed: true,
	};
	return {
		action: "update",
		previewDigest,
		baseStateHash: stateHash,
		summary: `record checkpoint ${id} for run ${located.runId}`,
		changed: true,
		warnings,
		previewData,
		perform: async ({ paths: p, clock: c }) => {
			const fresh = readRunDocument(p, located.phaseDirRelative, located.runId);
			if (fresh.raw !== raw) {
				throw new WorkflowOperationError("CONFLICT", "Run changed during update");
			}
			const freshPausedForNoProgress = fresh.doc.status === "paused" && fresh.doc.pauseReason === "no_progress";
			if (fresh.doc.status !== "running" && !freshPausedForNoProgress) {
				throw new WorkflowOperationError("CONFLICT", `run ${located.runId} is no longer running`);
			}
			const now = nowIso(c);
			const freshEvaluation = evaluateProgress(p, fresh.doc, progressInput, now);
			if (freshPausedForNoProgress && !freshEvaluation.advancedVerified) {
				throw new WorkflowOperationError(
					"CONFLICT",
					`run ${located.runId} is stalled (no_progress); provide verified new evidence or resume`,
					{ reason: "NO_PROGRESS_STALL", progress: progressOf(fresh.doc) },
				);
			}
			if (progressOutcomeKey(freshEvaluation) !== progressOutcomeKey(evaluation)) {
				throw new WorkflowOperationError("CONFLICT", "Run progress state changed during update");
			}
			const checkpoint: RunCheckpointRecord = { id, at: now, note, ...(progress !== undefined ? { progress } : {}) };
			let next: RunDocument = {
				...fresh.doc,
				checkpoints: [...fresh.doc.checkpoints, checkpoint],
				updatedAt: now,
				...(freshEvaluation.transition === "none" && fresh.doc.progress === undefined
					? {}
					: { progress: freshEvaluation.next }),
			};
			if (freshPausedForNoProgress && freshEvaluation.advancedVerified) {
				const { pauseReason: _pauseReason, pausedAt: _pausedAt, reason: _reason, ...base } = next;
				next = { ...base, status: "running" };
			} else if (freshEvaluation.transition === "stall") {
				next = {
					...next,
					status: "paused",
					pauseReason: "no_progress",
					pausedAt: now,
					reason: "no_progress",
				};
			}
			const runPath = runFilePath(located.phaseDirRelative, located.runId);
			const cpPath = checkpointsFilePath(located.phaseDirRelative, located.runId);
			const write = writeManagedTextFiles(
				p,
				[
					{ relativePath: runPath, content: formatJson(next) },
					{ relativePath: cpPath, content: checkpointsMarkdown(next) },
				],
				c,
			);
			const readBack = readRunDocument(p, located.phaseDirRelative, located.runId);
			if (readBack.doc.checkpoints.length !== next.checkpoints.length || readBack.doc.status !== next.status) {
				throw new WorkflowOperationError("IO_FAILED", "RUN.json readback validation failed after update");
			}
			return okCommitted(
				{
					action: "update",
					runId: located.runId,
					phaseId: located.phaseId,
					checkpoint,
					progress: freshEvaluation.next,
					advancedVerified: freshEvaluation.advancedVerified,
					stalled: freshEvaluation.next.stalled,
					...(freshEvaluation.next.reason !== undefined ? { progressReason: freshEvaluation.next.reason } : {}),
					status: readBack.doc.status,
					runPath,
					checkpointsPath: cpPath,
					stateHash,
					changed: true,
					...(write.backupRef !== undefined ? { backupRef: write.backupRef } : {}),
				},
				warnings,
			);
		},
	};
}

function ensureDispatchAvailability(options: RunPlanOptions): SubagentPort {
	if (options.subagentsEnabled !== true) {
		throw new WorkflowOperationError(
			"DISABLED",
			"subagents connector is disabled (connectors.subagents.enabled must be true); no dispatch performed",
			{ reason: "SUBAGENTS_DISABLED" },
		);
	}
	const port = options.subagentPort;
	if (!port || port.disabled === true) {
		throw new WorkflowOperationError("DISABLED", "SubagentPort is unavailable/disabled; no dispatch performed", {
			reason: "SUBAGENT_PORT_UNAVAILABLE",
		});
	}
	return port;
}

function requireCurrentRun(paths: StoragePaths, doc: RunDocument) {
	const { evaluation, planContent } = evaluateGateInternal(paths, {
		phaseId: doc.phaseId,
		planId: doc.planId,
		runId: doc.runId,
	});
	if (
		!evaluation.allowed ||
		evaluation.planHash !== doc.planHash ||
		evaluation.planId !== doc.planId ||
		evaluation.planPath !== doc.planPath ||
		!planContent ||
		JSON.stringify(parsePlanCriteria(planContent)) !== JSON.stringify(doc.criteria ?? [])
	)
		throw new WorkflowOperationError("CONFLICT", "Run approval or plan changed; inspect the original run");
	return planContent;
}
function planDispatch(paths: StoragePaths, payload: PlainRecord, options: RunPlanOptions): PlannedRun {
	ensureDispatchAvailability(options);
	const located = locateRun(paths, payload);
	const stateHash = loadStateOrThrow(paths).stateHash;
	const { doc, raw } = located;
	requireCurrentRun(paths, doc);
	if (payload.dispatch !== undefined) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"dispatch payload field is unsupported; use role/taskMode/brief",
		);
	}
	if (payload.verdict !== undefined) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"dispatch.verdict is not accepted; reviewer verdict must come from the host SubagentPort receipt",
		);
	}
	if (doc.status === "unknown" || doc.unknown) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`run ${doc.runId} has unknown dispatch outcome; reconcile before dispatching`,
			{ reason: "RUN_UNKNOWN_RECONCILE_REQUIRED" },
		);
	}
	assertRunNotStalled(doc, "dispatch");
	if (doc.status !== "running") {
		throw new WorkflowOperationError(
			"CONFLICT",
			`run ${doc.runId} status is ${doc.status}; dispatch requires a running run`,
			{ status: doc.status },
		);
	}
	const roleRaw =
		payload.role === undefined
			? payload.reviewOf !== undefined
				? "reviewer"
				: doc.budget.roles.length === 1
					? doc.budget.roles[0]
					: undefined
			: payload.role;
	if (roleRaw !== "worker" && roleRaw !== "reviewer") {
		throw new WorkflowOperationError("INVALID_INPUT", "dispatch.role must be worker or reviewer");
	}
	const role = roleRaw as "worker" | "reviewer";
	if (!doc.budget.roles.includes(role)) throw new WorkflowOperationError("INVALID_INPUT", "Role denied by run budget");
	const taskModeRaw = payload.taskMode;
	const taskMode = taskModeRaw === undefined ? (role === "reviewer" ? "evidence" : "artifact") : taskModeRaw;
	if (role === "worker" && taskMode !== "artifact") {
		throw new WorkflowOperationError("INVALID_INPUT", "worker dispatch requires taskMode artifact");
	}
	if (role === "reviewer" && taskMode !== "evidence") {
		throw new WorkflowOperationError("INVALID_INPUT", "reviewer dispatch requires taskMode evidence");
	}
	const resolvedTaskMode = taskMode as "artifact" | "evidence";
	const brief = normalizeManagedBrief(payload.brief, payload, role === "worker" ? doc.planPath : undefined);
	const nowMs = Date.parse(nowIso(options.clock));
	const usage = sharedBudgetUsage(paths, doc.budgetId);
	const createdMs = usage.earliestCreatedMs;
	const elapsedMs = Number.isNaN(nowMs) || Number.isNaN(createdMs) ? 0 : Math.max(0, nowMs - createdMs);
	if (
		usage.unknownCount > 0 &&
		!(doc.multiPlan && doc.budget.maxSubagents > 1 && payload.independent === true && !doc.unknown)
	) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`shared budget ${doc.budgetId} has unknown dispatch outcome(s); reconcile before dispatching`,
			{ reason: "SHARED_UNKNOWN_RECONCILE_REQUIRED", unknownCount: usage.unknownCount },
		);
	}
	if (usage.dispatchCount >= doc.budget.maxDispatches) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`dispatch budget exhausted: maxDispatches ${doc.budget.maxDispatches}`,
			{ budget: doc.budget, used: usage.dispatchCount },
		);
	}
	if (usage.runningCount >= doc.budget.maxSubagents) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`dispatch concurrency exhausted: maxSubagents ${doc.budget.maxSubagents}`,
			{ budget: doc.budget, running: usage.runningCount },
		);
	}
	if (elapsedMs >= doc.budget.maxDurationMs) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`dispatch budget exhausted: maxDurationMs ${doc.budget.maxDurationMs}`,
			{ budget: doc.budget, elapsedMs },
		);
	}
	const requestedDispatchId = optionalString(payload.dispatchId, "dispatchId", { max: 200 });
	if (requestedDispatchId !== undefined) {
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(requestedDispatchId)) {
			throw new WorkflowOperationError("INVALID_INPUT", "dispatchId must be a safe identifier");
		}
		if (doc.dispatches.some((d) => d.dispatchId === requestedDispatchId)) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`dispatchId already exists in run ${doc.runId}: ${requestedDispatchId}`,
			);
		}
	}
	let reviewOf: string | undefined;
	let criterionIds: string[] | undefined;
	let reviewMode: "new" | undefined;
	const parseCriterionIds = (raw: unknown, required: boolean, label: string): string[] | undefined => {
		if (raw === undefined) {
			if (required) throw new WorkflowOperationError("INVALID_INPUT", `${label} is required`);
			return undefined;
		}
		if (!Array.isArray(raw) || raw.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a non-empty string array`);
		}
		const ids = raw.map((item) => requireString(item, `${label} entry`, { max: 64 }));
		if (new Set(ids).size !== ids.length) {
			throw new WorkflowOperationError("INVALID_INPUT", `${label} must not contain duplicates`);
		}
		const available = new Set((doc.criteria ?? []).map((criterion) => criterion.id));
		for (const id of ids) {
			if (!available.has(id)) {
				throw new WorkflowOperationError("INVALID_INPUT", `${label} references unknown criterion ${id}`);
			}
		}
		return ids;
	};
	if (role === "worker") {
		if (payload.reviewOf !== undefined || payload.reviewMode !== undefined) {
			throw new WorkflowOperationError("INVALID_INPUT", "worker dispatch does not accept reviewOf/reviewMode");
		}
		criterionIds = parseCriterionIds(payload.criterionIds, false, "dispatch.criterionIds");
	} else {
		reviewOf = requireString(payload.reviewOf, "dispatch.reviewOf", { max: 200 });
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(reviewOf)) {
			throw new WorkflowOperationError("INVALID_INPUT", "dispatch.reviewOf must be a safe dispatch identifier");
		}
		if (requestedDispatchId !== undefined && reviewOf === requestedDispatchId) {
			throw new WorkflowOperationError("CONFLICT", "reviewOf must reference a different worker dispatch");
		}
		if (reviewOf !== "user" && reviewOf !== "main") {
			const reviewed = doc.dispatches.find((dispatch) => dispatch.dispatchId === reviewOf);
			if (!reviewed || reviewed.role !== "worker") {
				throw new WorkflowOperationError(
					"CONFLICT",
					`reviewOf must reference an existing completed worker dispatch: ${reviewOf}`,
				);
			}
			if (reviewed.status !== "completed") {
				throw new WorkflowOperationError(
					"CONFLICT",
					`reviewed worker dispatch ${reviewOf} is ${reviewed.status}; reviewer requires completed`,
				);
			}
			if (reviewed.stale === true) {
				throw new WorkflowOperationError(
					"CONFLICT",
					`reviewed worker dispatch ${reviewOf} is stale; rerun the worker before a new review`,
				);
			}
		} else if (
			!brief.backgroundFiles.length ||
			Object.keys(reviewedFiles(paths, brief.backgroundFiles)).length !== brief.backgroundFiles.length
		)
			throw new WorkflowOperationError("INVALID_INPUT", "User or main review requires readable original files");
		criterionIds = parseCriterionIds(payload.criterionIds, true, "dispatch.criterionIds");
		if (payload.reviewMode !== undefined && payload.reviewMode !== "new") {
			throw new WorkflowOperationError("INVALID_INPUT", "reviewer dispatch requires reviewMode new");
		}
		reviewMode = "new";
	}
	const originals = role === "reviewer" ? reviewedFiles(paths, brief.backgroundFiles) : undefined;
	const logical = {
		...(originals ? { reviewedFiles: originals } : {}),
		role,
		taskMode: resolvedTaskMode,
		brief,
		budgetId: doc.budgetId,
		requestedDispatchId: requestedDispatchId ?? null,
		...(reviewOf !== undefined ? { reviewOf } : {}),
		...(criterionIds !== undefined ? { criterionIds } : {}),
		...(reviewMode !== undefined ? { reviewMode } : {}),
	};
	const previewDigest = digest({
		action: "run-plan.dispatch",
		baseStateHash: stateHash,
		runId: located.runId,
		phaseId: located.phaseId,
		existingRunHash: sha256Hex(raw),
		dispatch: logical,
	});
	const previewData = {
		action: "dispatch",
		runId: located.runId,
		phaseId: located.phaseId,
		...logical,
		remaining: {
			dispatches: Math.max(0, doc.budget.maxDispatches - usage.dispatchCount - 1),
			subagents: Math.max(0, doc.budget.maxSubagents - usage.runningCount - 1),
			durationMs: Math.max(0, doc.budget.maxDurationMs - elapsedMs),
		},
		runPath: located.runPath,
		stateHash,
		changed: true,
		dispatching: true,
	};
	return {
		action: "dispatch",
		previewDigest,
		baseStateHash: stateHash,
		summary: `dispatch ${role} (${resolvedTaskMode}) via host SubagentPort for run ${located.runId}\n${briefToText(brief)}`,
		changed: true,
		warnings: ["Dispatch uses the host-injected SubagentPort; unknown outcomes are recorded and never auto-retried."],
		previewData,
		perform: async ({ paths: p, clock: c }) => {
			const port = ensureDispatchAvailability(options);
			const fresh = readRunDocument(p, located.phaseDirRelative, located.runId);
			if (progressStalled(fresh.doc)) {
				throw new WorkflowOperationError(
					"CONFLICT",
					`run ${located.runId} is stalled (no_progress); provide verified new evidence or resume before dispatch`,
					{ reason: "NO_PROGRESS_STALL", progress: progressOf(fresh.doc) },
				);
			}
			if (fresh.doc.status !== "running" || fresh.doc.unknown) {
				throw new WorkflowOperationError("CONFLICT", `run ${located.runId} is not runnable (${fresh.doc.status})`);
			}
			const freshUsage = sharedBudgetUsage(p, fresh.doc.budgetId);
			if (
				freshUsage.unknownCount > 0 &&
				!(
					fresh.doc.multiPlan &&
					fresh.doc.budget.maxSubagents > 1 &&
					payload.independent === true &&
					!fresh.doc.unknown
				)
			) {
				throw new WorkflowOperationError(
					"CONFLICT",
					`shared budget ${fresh.doc.budgetId} has unknown dispatch outcome(s); reconcile before dispatching`,
					{ reason: "SHARED_UNKNOWN_RECONCILE_REQUIRED", unknownCount: freshUsage.unknownCount },
				);
			}
			if (freshUsage.dispatchCount >= fresh.doc.budget.maxDispatches) {
				throw new WorkflowOperationError("CONFLICT", "dispatch budget exhausted before external dispatch");
			}
			if (freshUsage.runningCount >= fresh.doc.budget.maxSubagents) {
				throw new WorkflowOperationError("CONFLICT", "dispatch concurrency exhausted before external dispatch");
			}
			let portCalled = false;
			let dispatchId = requestedDispatchId ?? `dispatch-${randomBytes(6).toString("hex")}`;
			while (fresh.doc.dispatches.some((d) => d.dispatchId === dispatchId)) {
				dispatchId = `dispatch-${randomBytes(6).toString("hex")}`;
			}
			let status: (typeof DISPATCH_STATUSES)[number] = "unknown";
			let errorText: string | undefined;
			let receipt: SubagentDispatchReceipt | undefined;
			let startedAt: string | undefined;
			let receiptVerdict: (typeof RUN_VERDICTS)[number] | undefined;
			// Persist a consumed dispatch ID before starting a process. A crash anywhere
			// after this point leaves a queryable unknown, never a second launch.
			const budgetCreatedMs = Number.isFinite(freshUsage.earliestCreatedMs)
				? freshUsage.earliestCreatedMs
				: Date.parse(fresh.doc.createdAt);
			const timeoutMs = Math.floor(budgetCreatedMs + fresh.doc.budget.maxDurationMs - Date.now());
			if (!Number.isFinite(timeoutMs) || timeoutMs < 1)
				throw new WorkflowOperationError("CONFLICT", "Dispatch budget expired");
			const reservedAt = nowIso(c);
			const dispatchRevision = fresh.doc.revision ?? 0;
			const reservation: RunDocument = {
				...fresh.doc,
				status: "unknown",
				unknown: true,
				updatedAt: reservedAt,
				dispatches: [
					...fresh.doc.dispatches,
					{
						dispatchId,
						role,
						taskMode: resolvedTaskMode,
						budgetId: fresh.doc.budgetId,
						brief,
						status: "unknown",
						dispatchedAt: reservedAt,
						updatedAt: reservedAt,
						revision: dispatchRevision,
						...(reviewOf !== undefined ? { reviewOf } : {}),
						...(criterionIds !== undefined ? { criterionIds } : {}),
						...(reviewMode !== undefined ? { reviewMode } : {}),
					},
				],
			};
			const reservedBytes = formatJson(reservation);
			writeManagedTextFiles(
				p,
				[{ relativePath: runFilePath(located.phaseDirRelative, located.runId), content: reservedBytes }],
				c,
			);
			currentWrite().assertActive();
			let reportFile: { relativePath: string; content: string } | undefined;
			try {
				portCalled = true;
				const result = await port.dispatch({
					...(fresh.doc.multiPlan && fresh.doc.budget.maxSubagents > 1
						? { parallelPlan: fresh.doc.phaseId + "/" + fresh.doc.planId }
						: {}),
					dispatchId,
					timeoutMs,
					runId: fresh.doc.runId,
					phaseId: fresh.doc.phaseId,
					role,
					brief: briefToText(brief),
					taskMode: resolvedTaskMode,
					budgetId: fresh.doc.budgetId,
				});
				if (result.ok) {
					const data = result.data as unknown;
					if (isPlainRecord(data)) {
						const rid = optionalString(data.dispatchId, "receipt.dispatchId", { max: 200 });
						const duplicateRid = rid !== undefined && fresh.doc.dispatches.some((d) => d.dispatchId === rid);
						if (rid !== undefined) {
							if (duplicateRid) {
								status = "unknown";
								errorText = `SubagentPort returned duplicate dispatchId ${rid}; result isolated as unknown`;
							} else {
								dispatchId = rid;
							}
						}
						const receiptStatus = data.status;
						if (duplicateRid) {
							status = "unknown";
						} else if (
							typeof receiptStatus === "string" &&
							(DISPATCH_STATUSES as readonly string[]).includes(receiptStatus)
						) {
							status = receiptStatus as (typeof DISPATCH_STATUSES)[number];
						} else {
							status = "unknown";
						}
						if (typeof data.startedAt === "string") startedAt = data.startedAt.slice(0, 80);
						if (isPlainRecord(data)) {
							const rawRole = typeof data.role === "string" ? data.role : undefined;
							const receiptRole =
								rawRole === undefined
									? role
									: (RUN_ROLES as readonly string[]).includes(rawRole)
										? (rawRole as RunRole)
										: undefined;
							if (receiptRole === undefined || receiptRole !== role) {
								status = "unknown";
								errorText = `SubagentPort receipt role mismatch: requested ${role}, got ${rawRole ?? "(missing)"}; result isolated as unknown`;
							}
							const filesWritten =
								data.filesWritten !== undefined
									? stringList(data.filesWritten, "receipt.filesWritten", {
											maxItems: 64,
											maxLength: 500,
										})
									: undefined;
							let evidence =
								data.evidence !== undefined
									? stringList(data.evidence, "receipt.evidence", {
											maxItems: 64,
											maxLength: 500,
										})
									: undefined;
							if (
								role === "reviewer" &&
								receiptRole === role &&
								typeof data.reviewVerdict === "string" &&
								(RUN_VERDICTS as readonly string[]).includes(data.reviewVerdict)
							) {
								receiptVerdict = data.reviewVerdict as (typeof RUN_VERDICTS)[number];
								if (
									status === "completed" &&
									typeof data.reviewReport === "string" &&
									data.reviewReport.trim()
								) {
									const content = data.reviewReport;
									const relativePath =
										runDirRelative(located.phaseDirRelative, located.runId) +
										"/review-" +
										sha256Hex(dispatchId) +
										".md";
									reportFile = { relativePath, content };
									evidence = [relativePath + "#sha256=" + sha256Hex(content)];
								}
							}
							receipt = {
								dispatchId,
								role: rawRole ?? role,
								status:
									status === "running" ||
									status === "completed" ||
									status === "failed" ||
									status === "cancelled"
										? status
										: "unknown",
								startedAt: startedAt ?? nowIso(c),
								...(filesWritten !== undefined ? { filesWritten } : {}),
								...(evidence !== undefined ? { evidence } : {}),
								...(role === "reviewer" && receiptVerdict !== undefined
									? { reviewVerdict: receiptVerdict }
									: {}),
								...(typeof data.error === "string" ? { error: data.error.slice(0, 1000) } : {}),
							};
						}
					} else {
						status = "unknown";
						errorText = "subagent port returned malformed receipt";
					}
				} else {
					status = result.outcome === "unknown" ? "unknown" : "failed";
					errorText = `port error (${result.error.code})`;
				}
			} catch {
				status = "unknown";
				errorText = "dispatch port threw";
			}
			const now = nowIso(c);
			const record: RunDispatchRecord = {
				...(originals ? { reviewedFiles: originals } : {}),
				dispatchId,
				role,
				taskMode: resolvedTaskMode,
				budgetId: fresh.doc.budgetId,
				brief,
				status,
				dispatchedAt: now,
				...(startedAt !== undefined ? { startedAt } : {}),
				updatedAt: now,
				revision: dispatchRevision,
				...(reviewOf !== undefined ? { reviewOf } : {}),
				...(criterionIds !== undefined ? { criterionIds } : {}),
				...(reviewMode !== undefined ? { reviewMode } : {}),
				...(role === "reviewer" && receiptVerdict !== undefined ? { verdict: receiptVerdict } : {}),
				...(receipt?.filesWritten !== undefined ? { filesWritten: receipt.filesWritten } : {}),
				...(receipt?.evidence !== undefined ? { evidence: receipt.evidence } : {}),
				...(errorText !== undefined ? { error: errorText } : {}),
			};
			const unknownNow = status === "unknown";
			const nextStatus = unknownNow ? "unknown" : fresh.doc.status;
			const next: RunDocument = {
				...fresh.doc,
				status: nextStatus,
				unknown: fresh.doc.unknown || unknownNow,
				dispatches: [...fresh.doc.dispatches, record],
				updatedAt: now,
			};
			const runPath = runFilePath(located.phaseDirRelative, located.runId);
			try {
				const action = currentWrite();
				requireCurrentRun(p, fresh.doc);
				if (
					!action.unchanged() ||
					loadStateOrThrow(p).stateHash !== stateHash ||
					readRunDocument(p, located.phaseDirRelative, located.runId).raw !== reservedBytes
				)
					throw new WorkflowOperationError("CONFLICT", "Run changed during dispatch");
				if (reportFile) {
					const file = resolvePathInsideRoot(p.projectRoot, reportFile.relativePath, {
						forWrite: true,
						allowMissing: true,
					}).absolutePath;
					if (existsSync(file)) throw new WorkflowOperationError("CONFLICT", "Review report exists");
					writeFileAtomic(file, reportFile.content, { mode: 0o600 });
				}
				// The reservation is already durable. Replacing its single receipt is atomic.
				writeFileAtomic(
					resolvePathInsideRoot(p.projectRoot, runPath, { forWrite: true }).absolutePath,
					formatJson(next),
					{ mode: 0o600 },
				);
			} catch (error) {
				if (portCalled) {
					return failResult(
						{
							code: "IO_FAILED",
							message: `dispatch occurred but RUN.json recording failed; outcome unknown: ${error instanceof Error ? error.message : String(error)}`,
						},
						"unknown",
					);
				}
				throw error;
			}
			const readBack = readRunDocument(p, located.phaseDirRelative, located.runId);
			const recorded = readBack.doc.dispatches.find((item) => item.dispatchId === dispatchId);
			if (!recorded || recorded.status !== status) {
				return failResult(
					{ code: "IO_FAILED", message: "dispatch receipt readback mismatch; reconcile required" },
					"unknown",
				);
			}
			const warnings = [
				"Dispatch uses the host-injected SubagentPort; unknown outcomes are recorded and never auto-retried.",
				...(unknownNow
					? ["Unknown dispatch outcome recorded; run stopped pending explicit reconcile (no automatic retry)."]
					: []),
			];
			return okCommitted(
				{
					action: "dispatch",
					runId: located.runId,
					phaseId: located.phaseId,
					dispatchId,
					role,
					taskMode: resolvedTaskMode,
					brief,
					budgetId: fresh.doc.budgetId,
					revision: dispatchRevision,
					...(reviewOf !== undefined ? { reviewOf } : {}),
					...(criterionIds !== undefined ? { criterionIds } : {}),
					...(reviewMode !== undefined ? { reviewMode } : {}),
					...(role === "reviewer" && receiptVerdict !== undefined ? { verdict: receiptVerdict } : {}),
					status,
					recorded: true,
					runStatus: nextStatus,
					unknown: next.unknown,
					...(errorText !== undefined ? { error: errorText } : {}),
					...(receipt !== undefined ? { receipt } : {}),
					runPath,
					stateHash,
					changed: true,
				},
				warnings,
			);
		},
	};
}

function findDispatchRun(paths: StoragePaths, payload: PlainRecord): ReturnType<typeof locateRun> {
	try {
		const located = locateRun(paths, payload);
		return located;
	} catch (error) {
		if (payload.runId !== undefined || payload.phaseId !== undefined) throw error;
		const dispatchId = optionalString(payload.dispatchId, "dispatchId", { max: 200 });
		if (dispatchId === undefined) throw error;
		const phasesDir = join(paths.projectRoot, "phases");
		if (!existsSync(phasesDir)) throw new WorkflowOperationError("NOT_FOUND", `dispatch not found: ${dispatchId}`);
		for (const entry of readdirSync(phasesDir, { withFileTypes: true })) {
			if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
			const phaseRel = `phases/${entry.name}`;
			for (const runId of listRunIds(paths, phaseRel)) {
				try {
					const read = readRunDocument(paths, phaseRel, runId);
					if (read.doc.dispatches.some((d) => d.dispatchId === dispatchId)) {
						return {
							phaseId: read.doc.phaseId,
							phaseDirRelative: phaseRel,
							runId,
							doc: read.doc,
							raw: read.raw,
							runPath: read.path,
						};
					}
				} catch (error) {
					if (error instanceof WorkflowOperationError && error.code === "STATE_CORRUPT") throw error;
				}
			}
		}
		throw new WorkflowOperationError("NOT_FOUND", `dispatch not found in any run: ${dispatchId}`);
	}
}

function planCancel(paths: StoragePaths, payload: PlainRecord, options: RunPlanOptions): PlannedRun {
	const stateHash = loadStateOrThrow(paths).stateHash;
	const dispatchIdRaw = optionalString(payload.dispatchId, "dispatchId", { max: 200 });
	const located = findDispatchRun(paths, payload);
	const { doc, raw } = located;
	let targetDispatch: RunDispatchRecord | undefined;
	if (dispatchIdRaw !== undefined) {
		targetDispatch = doc.dispatches.find((d) => d.dispatchId === dispatchIdRaw);
		if (!targetDispatch) {
			throw new WorkflowOperationError("NOT_FOUND", `dispatch not found in run ${doc.runId}: ${dispatchIdRaw}`);
		}
		if (targetDispatch.status === "completed" || targetDispatch.status === "failed") {
			throw new WorkflowOperationError(
				"CONFLICT",
				`dispatch ${dispatchIdRaw} is already ${targetDispatch.status}; cannot cancel`,
			);
		}
	} else {
		if (doc.status === "awaiting_acceptance") {
			throw new WorkflowOperationError("CONFLICT", `run ${doc.runId} is awaiting_acceptance; cannot cancel`);
		}
	}
	const alreadyCancelled =
		dispatchIdRaw !== undefined
			? targetDispatch?.status === "cancelled"
			: doc.status === "cancelled" && !doc.dispatches.some((d) => d.status === "running" || d.status === "unknown");
	const reason = optionalString(payload.reason, "reason", { max: 500 });
	const previewDigest = digest({
		action: "run-plan.cancel",
		baseStateHash: stateHash,
		runId: doc.runId,
		phaseId: located.phaseId,
		existingRunHash: sha256Hex(raw),
		dispatchId: dispatchIdRaw ?? null,
		reason: reason ?? null,
	});
	const previewData = {
		action: "cancel",
		runId: doc.runId,
		phaseId: located.phaseId,
		...(dispatchIdRaw !== undefined ? { dispatchId: dispatchIdRaw } : {}),
		alreadyCancelled,
		changed: !alreadyCancelled,
		runStatus: doc.status,
		stateHash,
	};
	return {
		action: "cancel",
		previewDigest,
		baseStateHash: stateHash,
		summary: dispatchIdRaw ? `cancel dispatch ${dispatchIdRaw} in run ${doc.runId}` : `cancel run ${doc.runId}`,
		changed: !alreadyCancelled,
		warnings: ["Cancel records local intent and uses SubagentPort.cancel when available; no automatic retry."],
		previewData,
		perform: async ({ paths: p, clock: c }) => {
			if (alreadyCancelled) {
				return okRead({ ...previewData, changed: false, status: "cancelled" });
			}
			const fresh = readRunDocument(p, located.phaseDirRelative, located.runId);
			const port =
				options.subagentsEnabled === true && options.subagentPort && options.subagentPort.disabled !== true
					? options.subagentPort
					: undefined;
			const now = nowIso(c);
			let externalConfirmed = false;
			let externalWarning: string | undefined;
			const targetIds =
				dispatchIdRaw !== undefined
					? new Set([dispatchIdRaw])
					: new Set(fresh.doc.dispatches.map((d) => d.dispatchId));
			const needsExternal = fresh.doc.dispatches.filter(
				(d) => targetIds.has(d.dispatchId) && (d.status === "running" || d.status === "unknown"),
			);
			if (needsExternal.length > 0 && !port) {
				return fail(
					"DISABLED",
					"SubagentPort unavailable/disabled; cannot cancel running/unknown dispatch without external confirmation (zero writes)",
					{ reason: "subagent_port_unavailable", pendingDispatches: needsExternal.map((d) => d.dispatchId) },
				);
			}
			const cancelOne = async (record: RunDispatchRecord): Promise<RunDispatchRecord> => {
				if (record.status === "completed" || record.status === "failed" || record.status === "cancelled") {
					return record;
				}
				if (port && (record.status === "running" || record.status === "unknown")) {
					try {
						const res = await port.cancel(record.dispatchId);
						if (res.ok) {
							const receiptStatus = (res.data as unknown as PlainRecord)?.status;
							const fallbackStatus = "unknown";
							const status =
								typeof receiptStatus === "string" &&
								(DISPATCH_STATUSES as readonly string[]).includes(receiptStatus)
									? (receiptStatus as (typeof DISPATCH_STATUSES)[number])
									: (fallbackStatus as (typeof DISPATCH_STATUSES)[number]);
							externalConfirmed = status === "cancelled";
							if (status !== "cancelled") {
								externalWarning = `SubagentPort.cancel returned status ${status}`;
							}
							return {
								...record,
								status,
								updatedAt: now,
								...(status === "cancelled" ? { cancelledAt: now } : {}),
								externalCancelConfirmed: status === "cancelled",
							};
						}
						externalWarning =
							res.outcome === "unknown"
								? "SubagentPort.cancel outcome unknown; dispatch marked unknown"
								: `SubagentPort.cancel failed (${res.error.code}); dispatch marked unknown`;
						return {
							...record,
							status: "unknown",
							updatedAt: now,
							error: `cancel port error (${res.error.code})`,
						};
					} catch {
						externalWarning = "SubagentPort.cancel threw; dispatch marked unknown";
						return { ...record, status: "unknown", updatedAt: now, error: "cancel port threw" };
					}
				}
				if (!port) {
					externalWarning = "SubagentPort unavailable/disabled; dispatch status left unchanged";
					return record;
				}
				return {
					...record,
					status: "cancelled",
					updatedAt: now,
					cancelledAt: now,
					externalCancelConfirmed: false,
				};
			};
			let dispatches = fresh.doc.dispatches;
			const cancelledDispatchId = dispatchIdRaw;
			if (dispatchIdRaw !== undefined) {
				const nextDispatches: RunDispatchRecord[] = [];
				for (const d of dispatches) {
					if (d.dispatchId === dispatchIdRaw) nextDispatches.push(await cancelOne(d));
					else nextDispatches.push(d);
				}
				dispatches = nextDispatches;
			} else {
				const nextDispatches: RunDispatchRecord[] = [];
				for (const d of dispatches) nextDispatches.push(await cancelOne(d));
				dispatches = nextDispatches;
			}
			const unknownNow = dispatches.some((d) => d.status === "unknown");
			const nextStatus =
				dispatchIdRaw !== undefined
					? unknownNow
						? "unknown"
						: fresh.doc.status === "cancelled"
							? "cancelled"
							: fresh.doc.status
					: unknownNow
						? "unknown"
						: "cancelled";
			const next: RunDocument = {
				...fresh.doc,
				status: nextStatus,
				unknown: fresh.doc.unknown || unknownNow,
				dispatches,
				...(reason !== undefined ? { reason } : {}),
				updatedAt: now,
			};
			const runPath = runFilePath(located.phaseDirRelative, located.runId);
			let write: ReturnType<typeof writeManagedTextFiles>;
			let readBack: ReturnType<typeof readRunDocument>;
			try {
				write = writeManagedTextFiles(p, [{ relativePath: runPath, content: formatJson(next) }], c);
				readBack = readRunDocument(p, located.phaseDirRelative, located.runId);
			} catch (error) {
				if (externalConfirmed) {
					return fail(
						"IO_FAILED",
						`external cancel confirmed but RUN.json update failed: ${error instanceof Error ? error.message : String(error)}`,
						{ runId: located.runId, partialFailure: true },
						"unknown",
					);
				}
				throw error;
			}
			const warnings = [
				"Cancel records local intent and uses SubagentPort.cancel when available; no automatic retry.",
			];
			if (externalWarning !== undefined) warnings.push(externalWarning);
			const dispatchResultStatus =
				dispatchIdRaw !== undefined
					? (dispatches.find((d) => d.dispatchId === dispatchIdRaw)?.status ?? "cancelled")
					: nextStatus;
			return okCommitted(
				{
					action: "cancel",
					runId: located.runId,
					phaseId: located.phaseId,
					...(cancelledDispatchId !== undefined ? { dispatchId: cancelledDispatchId } : {}),
					status: dispatchResultStatus,
					cancelled: dispatchResultStatus === "cancelled",
					changed: true,
					externalCancelConfirmed: externalConfirmed,
					runStatus: readBack.doc.status,
					runPath,
					stateHash,
					...(write.backupRef !== undefined ? { backupRef: write.backupRef } : {}),
				},
				warnings,
			);
		},
	};
}

function planReconcile(paths: StoragePaths, payload: PlainRecord): PlannedRun {
	const stateHash = loadStateOrThrow(paths).stateHash;
	const located = findDispatchRun(paths, payload);
	const { doc, raw } = located;
	requireCurrentRun(paths, doc);
	if (doc.status !== "running" && doc.status !== "unknown" && doc.status !== "paused")
		throw new WorkflowOperationError("CONFLICT", "Run is final");
	const explicitDispatchId = optionalString(payload.dispatchId, "dispatchId", { max: 200 });
	const reconcileObj = isPlainRecord(payload.reconcile) ? payload.reconcile : {};
	const statusRaw = payload.status ?? payload.outcome ?? reconcileObj.status ?? reconcileObj.outcome;
	const note =
		optionalString(payload.reason ?? payload.notes ?? payload.summary ?? reconcileObj.note, "note", { max: 1000 }) ??
		"manual reconciliation";
	let effectiveDispatchId = explicitDispatchId;
	let targetDispatch: RunDispatchRecord | undefined;
	let desiredRunStatus: (typeof RUN_STATUSES)[number] | undefined;
	let dispatchStatusToSet: (typeof DISPATCH_STATUSES)[number] | undefined;
	if (effectiveDispatchId !== undefined) {
		targetDispatch = doc.dispatches.find((d) => d.dispatchId === effectiveDispatchId);
		if (!targetDispatch) {
			throw new WorkflowOperationError(
				"NOT_FOUND",
				`dispatch not found in run ${doc.runId}: ${effectiveDispatchId}`,
			);
		}
		if (
			statusRaw === undefined ||
			typeof statusRaw !== "string" ||
			!(DISPATCH_STATUSES as readonly string[]).includes(statusRaw)
		) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`reconcile dispatch requires outcome/status one of ${DISPATCH_STATUSES.join("|")}`,
			);
		}
		if (targetDispatch && targetDispatch.status !== "running" && targetDispatch.status !== "unknown")
			throw new WorkflowOperationError("CONFLICT", "Dispatch already settled");
		dispatchStatusToSet = statusRaw as (typeof DISPATCH_STATUSES)[number];
	} else if (statusRaw !== undefined) {
		if (typeof statusRaw !== "string") {
			throw new WorkflowOperationError("INVALID_INPUT", "reconcile status/outcome must be a string");
		}
		if (statusRaw === "awaiting_acceptance") {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"reconcile cannot set awaiting_acceptance; run-plan complete writes RUN-REPORT/CHECKPOINTS and sets it",
			);
		}
		if (statusRaw === "cancelled") {
			throw new WorkflowOperationError("INVALID_INPUT", "reconcile cannot cancel a run; use run-plan action=cancel");
		}
		if ((RUN_STATUSES as readonly string[]).includes(statusRaw)) {
			desiredRunStatus = statusRaw as (typeof RUN_STATUSES)[number];
		} else if ((DISPATCH_STATUSES as readonly string[]).includes(statusRaw)) {
			const unknownDispatches = doc.dispatches.filter((d) => d.status === "unknown");
			if (unknownDispatches.length !== 1) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					unknownDispatches.length === 0
						? `no unknown dispatch to reconcile with dispatch status ${statusRaw}; provide dispatchId or run status`
						: "multiple unknown dispatches; provide dispatchId to reconcile one dispatch",
				);
			}
			effectiveDispatchId = unknownDispatches[0].dispatchId;
			targetDispatch = unknownDispatches[0];
			dispatchStatusToSet = statusRaw as (typeof DISPATCH_STATUSES)[number];
		} else {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`reconcile outcome/status must be one of ${RUN_STATUSES.join("|")} or ${DISPATCH_STATUSES.join("|")} (acceptance is never a status)`,
			);
		}
	} else if (doc.status === "unknown" || doc.unknown) {
		desiredRunStatus = "running";
	} else if (note === "manual reconciliation") {
		throw new WorkflowOperationError("INVALID_INPUT", "reconcile requires status/outcome or a note/reason");
	}
	const logical = {
		dispatchId: effectiveDispatchId ?? null,
		dispatchStatus: dispatchStatusToSet ?? null,
		runStatus: desiredRunStatus ?? doc.status,
		note,
	};
	const previewDigest = digest({
		action: "run-plan.reconcile",
		baseStateHash: stateHash,
		runId: doc.runId,
		phaseId: located.phaseId,
		existingRunHash: sha256Hex(raw),
		logical,
	});
	const previewData = {
		action: "reconcile",
		runId: doc.runId,
		phaseId: located.phaseId,
		...(effectiveDispatchId !== undefined ? { dispatchId: effectiveDispatchId } : {}),
		...logical,
		changed: true,
		stateHash,
	};
	return {
		action: "reconcile",
		previewDigest,
		baseStateHash: stateHash,
		summary: effectiveDispatchId
			? `reconcile dispatch ${effectiveDispatchId} to ${String(dispatchStatusToSet)} (manual, no replay)`
			: `reconcile run ${doc.runId} to ${desiredRunStatus ?? doc.status} (manual, no replay)`,
		changed: true,
		warnings: ["Reconcile records a host receipt only; never dispatches or retries external effects."],
		previewData,
		perform: async ({ paths: p, clock: c }) => {
			const fresh = readRunDocument(p, located.phaseDirRelative, located.runId);
			const now = nowIso(c);
			let dispatches = fresh.doc.dispatches;
			if (effectiveDispatchId !== undefined && dispatchStatusToSet !== undefined) {
				dispatches = dispatches.map((d) =>
					d.dispatchId === effectiveDispatchId
						? {
								...d,
								status: dispatchStatusToSet,
								updatedAt: now,
								reconciledAt: now,
								reconcileNote: note,
							}
						: d,
				);
			}
			const unknownNow = dispatches.some((d) => d.status === "unknown");
			let nextStatus: (typeof RUN_STATUSES)[number];
			let nextUnknown: boolean;
			if (desiredRunStatus !== undefined) {
				nextStatus = desiredRunStatus;
				nextUnknown = desiredRunStatus === "unknown" || unknownNow;
				if (nextUnknown && nextStatus !== "unknown" && nextStatus !== "paused") nextStatus = "unknown";
			} else if (effectiveDispatchId !== undefined) {
				if (unknownNow) {
					nextStatus = fresh.doc.status === "paused" ? "paused" : "unknown";
					nextUnknown = true;
				} else {
					nextStatus = fresh.doc.status === "unknown" ? "running" : fresh.doc.status;
					nextUnknown = false;
				}
			} else {
				nextStatus = fresh.doc.status;
				nextUnknown = fresh.doc.unknown || unknownNow;
				if (nextUnknown && nextStatus !== "unknown" && nextStatus !== "paused") nextStatus = "unknown";
			}
			const reconciliation: RunReconcileRecord = {
				at: now,
				...(effectiveDispatchId !== undefined ? { dispatchId: effectiveDispatchId } : {}),
				note,
				previousRunStatus: fresh.doc.status,
				newRunStatus: nextStatus,
				...(dispatchStatusToSet !== undefined ? { newDispatchStatus: dispatchStatusToSet } : {}),
			};
			const next: RunDocument = {
				...fresh.doc,
				status: nextStatus,
				unknown: nextUnknown,
				dispatches,
				reconciliations: [...fresh.doc.reconciliations, reconciliation],
				updatedAt: now,
			};
			const runPath = runFilePath(located.phaseDirRelative, located.runId);
			const write = writeManagedTextFiles(p, [{ relativePath: runPath, content: formatJson(next) }], c);
			const readBack = readRunDocument(p, located.phaseDirRelative, located.runId);
			return okCommitted(
				{
					action: "reconcile",
					runId: located.runId,
					phaseId: located.phaseId,
					...(effectiveDispatchId !== undefined ? { dispatchId: effectiveDispatchId } : {}),
					...(dispatchStatusToSet !== undefined ? { dispatchStatus: dispatchStatusToSet } : {}),
					runStatus: readBack.doc.status,
					unknown: readBack.doc.unknown,
					note,
					runPath,
					stateHash,
					changed: true,
					...(write.backupRef !== undefined ? { backupRef: write.backupRef } : {}),
				},
				["Reconcile records a host receipt only; never dispatches or retries external effects."],
			);
		},
	};
}

function sanitizeLatePayload(
	payload: PlainRecord,
	dispatchId: string,
	matched: boolean,
): {
	readonly record: Record<string, unknown>;
	readonly logical: Record<string, unknown>;
} {
	const resultRaw = payload.result ?? payload.report ?? payload.summary ?? payload.outcome ?? payload.status;
	if (isPlainRecord(resultRaw) && Object.hasOwn(resultRaw, "acceptance") && resultRaw.acceptance !== false) {
		throw new WorkflowOperationError("INVALID_INPUT", "late_result must never carry acceptance");
	}
	if (payload.acceptance !== undefined && payload.acceptance !== false) {
		throw new WorkflowOperationError("INVALID_INPUT", "late_result must never carry acceptance");
	}
	const status = optionalString(payload.status ?? payload.outcome, "late_result.status", { max: 100 });
	if (status === "accepted" || status === "acceptance") {
		throw new WorkflowOperationError("INVALID_INPUT", "late_result status cannot be acceptance/accepted");
	}
	const summary = optionalString(payload.summary ?? payload.notes ?? payload.reason, "late_result.summary", {
		max: 2000,
	});
	const error = optionalString(payload.error, "late_result.error", { max: 1000 });
	const filesWritten =
		payload.filesWritten === undefined
			? undefined
			: stringList(payload.filesWritten, "late_result.filesWritten", { maxItems: 64, maxLength: 500 });
	const evidence =
		payload.evidence === undefined
			? undefined
			: stringList(payload.evidence, "late_result.evidence", { maxItems: 64, maxLength: 500 });
	let resultText: string | undefined;
	if (payload.result !== undefined) {
		if (typeof payload.result === "string") resultText = payload.result.slice(0, 4000);
		else {
			try {
				const text = JSON.stringify(payload.result);
				resultText = text.length > 8000 ? `${text.slice(0, 8000)}…` : text;
			} catch {
				throw new WorkflowOperationError("INVALID_INPUT", "late_result.result is not serializable");
			}
		}
		if (resultText.includes("\u0000")) {
			throw new WorkflowOperationError("INVALID_INPUT", "late_result.result contains NUL");
		}
	}
	const report = optionalString(payload.report, "late_result.report", { max: 8000 });
	if (
		status === undefined &&
		summary === undefined &&
		error === undefined &&
		filesWritten === undefined &&
		evidence === undefined &&
		resultText === undefined &&
		report === undefined
	) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"late_result requires result/report/summary/status/evidence/filesWritten/error",
		);
	}
	const logical = {
		dispatchId,
		matched,
		status: status ?? null,
		summary: summary ?? null,
		error: error ?? null,
		filesWritten: filesWritten ?? null,
		evidence: evidence ?? null,
		result: resultText ?? null,
		report: report ?? null,
	};
	return {
		logical,
		record: {
			...logical,
			advisory: true,
			acceptance: false,
		},
	};
}

function planLateResult(paths: StoragePaths, payload: PlainRecord): PlannedRun {
	const stateHash = loadStateOrThrow(paths).stateHash;
	const dispatchId = requireString(payload.dispatchId, "dispatchId", { max: 200 });
	const located = findDispatchRun(paths, payload);
	const { doc, raw } = located;
	const targetDispatch = doc.dispatches.find((d) => d.dispatchId === dispatchId);
	const matched = targetDispatch !== undefined;
	const normalized = sanitizeLatePayload(payload, dispatchId, matched);
	const { dispatchId: _logicalDispatchId, matched: _logicalMatched, ...normalizedPayload } = normalized.logical;
	const payloadDigest = digest(normalizedPayload);
	const lateRecordDigest = (record: RunLateResultRecord): string => {
		if (typeof record.payloadDigest === "string") return record.payloadDigest;
		const {
			advisory: _advisory,
			acceptance: _acceptance,
			dispatchId: _recordDispatchId,
			matched: _recordMatched,
			...payload
		} = record.payload;
		return digest(payload);
	};
	const duplicate = doc.lateResults.find(
		(record) => record.dispatchId === dispatchId && lateRecordDigest(record) === payloadDigest,
	);
	const logical = {
		dispatchId,
		matched,
		dispatchStatusBefore: targetDispatch?.status ?? null,
		payload: normalized.logical,
	};
	const previewDigest = digest({
		action: "run-plan.late_result",
		baseStateHash: stateHash,
		runId: doc.runId,
		phaseId: located.phaseId,
		existingRunHash: sha256Hex(raw),
		logical,
		duplicate: duplicate !== undefined,
	});
	const previewData = {
		action: "late_result",
		runId: doc.runId,
		phaseId: located.phaseId,
		dispatchId,
		matched,
		isolated: true,
		duplicate: duplicate !== undefined,
		...(duplicate !== undefined ? { lateResult: duplicate } : {}),
		dispatchStatusBefore: targetDispatch?.status ?? null,
		lateResultCount: doc.lateResults.length,
		runStatus: doc.status,
		changed: duplicate === undefined,
		stateHash,
	};
	return {
		action: "late_result",
		previewDigest,
		baseStateHash: stateHash,
		summary: `isolate late_result for dispatch ${dispatchId}${matched ? "" : " (unknown dispatch)"} without changing dispatch/run status`,
		changed: duplicate === undefined,
		warnings: [
			"Late results are isolated in RUN.json; dispatch/run status is unchanged and never auto-retried or accepted.",
		],
		previewData,
		perform: async ({ paths: p, clock: c }) => {
			const fresh = readRunDocument(p, located.phaseDirRelative, located.runId);
			const now = nowIso(c);
			const currentDispatch = fresh.doc.dispatches.find((d) => d.dispatchId === dispatchId);
			const existingDuplicate = fresh.doc.lateResults.find(
				(record) => record.dispatchId === dispatchId && lateRecordDigest(record) === payloadDigest,
			);
			if (duplicate !== undefined) {
				if (existingDuplicate === undefined) {
					throw new WorkflowOperationError("CONFLICT", "late_result duplicate state changed; re-preview");
				}
				const statusAfterDuplicate = currentDispatch?.status ?? null;
				return okRead({
					action: "late_result",
					runId: located.runId,
					phaseId: located.phaseId,
					dispatchId,
					matched: currentDispatch !== undefined,
					isolated: true,
					duplicate: true,
					recorded: false,
					dispatchStatusBefore: existingDuplicate.dispatchStatusBefore,
					dispatchStatusAfter: statusAfterDuplicate,
					runStatus: fresh.doc.status,
					unknown: fresh.doc.unknown,
					lateResultCount: fresh.doc.lateResults.length,
					lateResult: existingDuplicate,
					runPath: located.runPath,
					stateHash,
					changed: false,
				});
			}
			if (existingDuplicate !== undefined) {
				throw new WorkflowOperationError("CONFLICT", "late_result changed during write; re-preview");
			}
			const lateRecord: RunLateResultRecord = {
				at: now,
				dispatchId,
				matched: currentDispatch !== undefined,
				reason: currentDispatch !== undefined ? "late_result_isolated" : "unknown_dispatch_isolated",
				dispatchStatusBefore: currentDispatch?.status ?? null,
				payloadDigest,
				payload: normalized.record,
			};
			const next: RunDocument = {
				...fresh.doc,
				lateResults: [...fresh.doc.lateResults, lateRecord],
				updatedAt: now,
			};
			const runPath = runFilePath(located.phaseDirRelative, located.runId);
			const write = writeManagedTextFiles(p, [{ relativePath: runPath, content: formatJson(next) }], c);
			const readBack = readRunDocument(p, located.phaseDirRelative, located.runId);
			// Statuses must remain unchanged by late_result isolation.
			const statusAfter = readBack.doc.dispatches.find((d) => d.dispatchId === dispatchId)?.status ?? null;
			const before = currentDispatch?.status ?? null;
			if (statusAfter !== before || readBack.doc.status !== fresh.doc.status) {
				throw new WorkflowOperationError("IO_FAILED", "late_result isolation violated status invariance");
			}
			const warnings = [
				"Late results are isolated in RUN.json; dispatch/run status is unchanged and never auto-retried or accepted.",
			];
			if (!lateRecord.matched)
				warnings.push("Late result referenced an unknown dispatch id; recorded as isolated only.");
			return okCommitted(
				{
					action: "late_result",
					runId: located.runId,
					phaseId: located.phaseId,
					dispatchId,
					matched: lateRecord.matched,
					isolated: true,
					duplicate: false,
					recorded: true,
					dispatchStatusBefore: lateRecord.dispatchStatusBefore,
					dispatchStatusAfter: statusAfter,
					runStatus: readBack.doc.status,
					unknown: readBack.doc.unknown,
					lateResultCount: readBack.doc.lateResults.length,
					lateResult: lateRecord,
					runPath,
					stateHash,
					changed: true,
					...(write.backupRef !== undefined ? { backupRef: write.backupRef } : {}),
				},
				warnings,
			);
		},
	};
}

const RUN_CONDITION_KEYS = new Set(["id", "status", "outcome", "evidence", "reason", "reviewerDispatchId"]);

function normalizeCompleteConditions(raw: unknown, criteria: readonly RunCriterion[]): RunDeliveryCondition[] {
	if (!Array.isArray(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", "complete.conditions must be an array");
	}
	if (raw.length > 100) {
		throw new WorkflowOperationError("INVALID_INPUT", "complete.conditions exceeds 100 items");
	}
	const criterionIds = new Set(criteria.map((criterion) => criterion.id));
	const seen = new Set<string>();
	const out: RunDeliveryCondition[] = [];
	for (const [index, item] of raw.entries()) {
		if (!isPlainRecord(item)) {
			throw new WorkflowOperationError("INVALID_INPUT", `complete.conditions[${index}] must be an object`);
		}
		for (const key of Object.keys(item)) {
			if (!RUN_CONDITION_KEYS.has(key)) {
				throw new WorkflowOperationError("INVALID_INPUT", `complete.conditions[${index}].${key} is unsupported`);
			}
		}
		const id = requireString(item.id, `complete.conditions[${index}].id`, { max: 64 });
		if (seen.has(id)) {
			throw new WorkflowOperationError("INVALID_INPUT", `duplicate condition id: ${id}`);
		}
		seen.add(id);
		if (!criterionIds.has(id)) {
			throw new WorkflowOperationError("INVALID_INPUT", `condition id is not a current criterion: ${id}`);
		}
		if (typeof item.status !== "string" || !(RUN_CRITERION_STATUSES as readonly string[]).includes(item.status)) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`complete.conditions[${index}].status must be one of ${RUN_CRITERION_STATUSES.join("|")}`,
			);
		}
		const status = item.status as (typeof RUN_CRITERION_STATUSES)[number];
		let outcome: (typeof RUN_CONDITION_OUTCOMES)[number] | undefined;
		if (item.outcome !== undefined) {
			if (
				typeof item.outcome !== "string" ||
				!(RUN_CONDITION_OUTCOMES as readonly string[]).includes(item.outcome)
			) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					`complete.conditions[${index}].outcome must be one of ${RUN_CONDITION_OUTCOMES.join("|")}`,
				);
			}
			outcome = item.outcome as (typeof RUN_CONDITION_OUTCOMES)[number];
		}
		let evidence: string[] | undefined;
		if (item.evidence !== undefined) {
			evidence = parseEvidenceList(item.evidence, `complete.conditions[${index}].evidence`, 64).map(
				(ref) => ref.raw,
			);
		}
		const reason =
			item.reason === undefined
				? undefined
				: requireString(item.reason, `complete.conditions[${index}].reason`, { max: 1000 });
		const reviewerDispatchId =
			item.reviewerDispatchId === undefined
				? undefined
				: requireString(item.reviewerDispatchId, `complete.conditions[${index}].reviewerDispatchId`, {
						max: 200,
					});
		out.push({
			id,
			status,
			...(outcome !== undefined ? { outcome } : {}),
			...(evidence !== undefined ? { evidence } : {}),
			...(reason !== undefined ? { reason } : {}),
			...(reviewerDispatchId !== undefined ? { reviewerDispatchId } : {}),
		});
	}
	const missing = criteria.map((criterion) => criterion.id).filter((id) => !seen.has(id));
	if (missing.length > 0) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`complete.conditions is missing criteria: ${missing.join(",")}`,
		);
	}
	return out;
}

function optionalStringListPayload(raw: unknown, label: string): string[] {
	if (raw === undefined) return [];
	return stringList(raw, label, { maxItems: 100, maxLength: 1000 });
}

function reviewerDispatchError(
	paths: StoragePaths,
	doc: RunDocument,
	dispatch: RunDispatchRecord,
	criterionId: string,
	expectedVerdicts: readonly ("pass" | "waived")[],
): string | null {
	if (dispatch.role !== "reviewer") return "not a reviewer dispatch";
	if (dispatch.status !== "completed") return `status is ${dispatch.status}`;
	if (dispatch.reviewMode !== "new") return "reviewMode is not new";
	if (!(dispatch.criterionIds ?? []).includes(criterionId)) return `criterionIds does not include ${criterionId}`;
	if (!expectedVerdicts.some((allowed) => allowed === dispatch.verdict)) {
		return `verdict is ${dispatch.verdict ?? "(none)"}; expected ${expectedVerdicts.join("|")}`;
	}
	if (dispatch.stale === true) {
		return `reviewer dispatch is stale (${(dispatch.staleReasons ?? []).join(",") || "stale"})`;
	}
	if (dispatch.reviewOf === undefined) return "reviewOf is missing";
	if (dispatch.reviewOf === dispatch.dispatchId) return "self review";
	if (dispatch.reviewOf === "main" || dispatch.reviewOf === "user") {
		if (!dispatch.reviewedFiles || !Object.keys(dispatch.reviewedFiles).length || !dispatch.evidence?.length)
			return "Missing original or reviewer evidence";
		return receiptEvidenceError(paths, dispatch, "reviewer " + dispatch.dispatchId);
	}
	const reviewed = doc.dispatches.find((item) => item.dispatchId === dispatch.reviewOf);
	if (!reviewed) return `reviewOf ${dispatch.reviewOf} not found`;
	if (reviewed.role !== "worker") return `reviewOf ${dispatch.reviewOf} is not a worker dispatch`;
	if (reviewed.status !== "completed") return `reviewOf ${dispatch.reviewOf} status is ${reviewed.status}`;
	if (reviewed.stale === true) return `reviewOf ${dispatch.reviewOf} worker dispatch is stale`;
	const reviewedCriteria = reviewed.criterionIds ?? [];
	if (reviewedCriteria.length > 0 && !reviewedCriteria.includes(criterionId)) {
		return `reviewOf ${dispatch.reviewOf} worker criteria do not cover ${criterionId}`;
	}
	if ((dispatch.evidence?.length ?? 0) === 0 && (dispatch.filesWritten?.length ?? 0) === 0) {
		return `reviewer ${dispatch.dispatchId} receipt has no filesWritten/evidence`;
	}
	const reviewerEvidence = receiptEvidenceError(paths, dispatch, `reviewer ${dispatch.dispatchId}`);
	if (reviewerEvidence !== null) return reviewerEvidence;
	const workerEvidence = receiptEvidenceError(paths, reviewed, `worker ${reviewed.dispatchId}`);
	if (workerEvidence !== null) return workerEvidence;
	return null;
}

interface ConditionReviewResult {
	readonly ok: boolean;
	readonly reviewerId: string | null;
	readonly detail: string;
	readonly verdict?: string;
	readonly evidence?: readonly string[];
	readonly filesWritten?: readonly string[];
}

function evaluateConditionReview(
	paths: StoragePaths,
	doc: RunDocument,
	condition: RunDeliveryCondition,
): ConditionReviewResult {
	const expectedVerdicts: readonly ("pass" | "waived")[] =
		condition.status === "waived" ? ["pass", "waived"] : ["pass"];
	const objections = doc.dispatches.filter(
		(d) =>
			d.role === "reviewer" &&
			d.status === "completed" &&
			!d.stale &&
			d.criterionIds?.includes(condition.id) &&
			d.verdict === "fail",
	);
	if (objections.length)
		return {
			ok: false,
			reviewerId: null,
			detail:
				"expected " +
				expectedVerdicts.join("|") +
				"; unresolved review objections: " +
				objections.map((d) => d.dispatchId + " " + (d.evidence ?? []).join(", ")).join(" | "),
			evidence: objections.flatMap((d) => d.evidence ?? []),
		};
	const accepted = (dispatch: RunDispatchRecord): ConditionReviewResult => ({
		ok: true,
		reviewerId: dispatch.dispatchId,
		detail: `independent reviewer ${dispatch.verdict ?? "pass"}`,
		verdict: dispatch.verdict,
		evidence: dispatch.evidence ?? [],
		filesWritten: dispatch.filesWritten ?? [],
	});
	if (condition.reviewerDispatchId !== undefined) {
		const explicit = doc.dispatches.find((dispatch) => dispatch.dispatchId === condition.reviewerDispatchId);
		if (!explicit) {
			return {
				ok: false,
				reviewerId: null,
				detail: `reviewerDispatchId ${condition.reviewerDispatchId} not found`,
			};
		}
		const error = reviewerDispatchError(paths, doc, explicit, condition.id, expectedVerdicts);
		return error === null
			? accepted(explicit)
			: {
					ok: false,
					reviewerId: explicit.dispatchId,
					detail: `reviewerDispatchId ${explicit.dispatchId} invalid: ${error}`,
				};
	}
	const candidates = doc.dispatches.filter(
		(dispatch) => dispatch.role === "reviewer" && (dispatch.criterionIds ?? []).includes(condition.id),
	);
	for (let index = candidates.length - 1; index >= 0; index -= 1) {
		const candidate = candidates[index];
		if (reviewerDispatchError(paths, doc, candidate, condition.id, expectedVerdicts) === null) {
			return accepted(candidate);
		}
	}
	const detail =
		candidates.length === 0
			? `no reviewer dispatch covers ${condition.id}`
			: `no eligible reviewer dispatch covers ${condition.id}: ${candidates
					.map(
						(candidate) =>
							`${candidate.dispatchId} (${reviewerDispatchError(paths, doc, candidate, condition.id, expectedVerdicts)})`,
					)
					.join("; ")}`;
	return { ok: false, reviewerId: null, detail };
}

function evaluateRunDelivery(
	paths: StoragePaths,
	planContent: string,
	doc: RunDocument,
	conditions: readonly RunDeliveryCondition[],
	extra: {
		readonly limitations: readonly string[];
		readonly gaps: readonly string[];
		readonly unresolved: readonly string[];
	},
): RunDeliveryRecord {
	const limitations = [...extra.limitations];
	const gaps = [...extra.gaps];
	const unresolved = [...extra.unresolved];
	const reviews: RunDeliveryReviewRecord[] = [];
	const finalConditions: RunDeliveryCondition[] = [];
	const terms = new Map(doc.criteria?.map((c) => [c.id, deliveryTerms(c.text)]));
	// Legacy PLAN prose may signal a required review, never proof of delivery.
	let legacy = planContent;
	for (const c of doc.criteria ?? []) if (terms.get(c.id)) legacy = legacy.replace(c.text, "");
	const reviewHint = /(?:independent review required|requires? independent review|须独立复核|必须独立复审)/i.test(
		legacy,
	);
	if ([...terms.values()].some((t) => !t))
		limitations.push("未标注交付类型的旧条件请复核。不确定结果不作为满足条件的依据。");
	const solo =
		doc.dispatches.length === 0 &&
		!doc.budget.roles.includes("reviewer") &&
		conditions.every((condition) => condition.status === "pass" && !condition.reviewerDispatchId) &&
		!reviewHint;
	if (!solo && (doc.criteria ?? []).length > 0 && doc.dispatches.length === 0) {
		gaps.push("no dispatch records exist for criteria");
	}
	for (const condition of conditions) {
		const approved = terms.get(condition.id);
		const reasonSuffix = condition.reason !== undefined ? `: ${condition.reason}` : "";
		const evidence = condition.evidence ?? [];
		const evidenceProblems: string[] = [];
		const versions: string[] = [];
		for (const raw of evidence) {
			const ref = parseEvidenceRef(raw, `condition ${condition.id} evidence`);
			const check = verifyEvidenceRef(paths, ref, !!approved);
			versions.push(check.ok ? ref.path + "#sha256=" + check.digest : raw);
			if (!check.ok) evidenceProblems.push(check.reason ?? "unverified");
		}
		if (evidenceProblems.length > 0) {
			gaps.push(`evidence unverified: ${condition.id} (${evidenceProblems.join("; ")})`);
		}
		let finalCondition = condition;
		if (condition.status === "fail") {
			gaps.push(`criterion failed: ${condition.id}${reasonSuffix}`);
			if (condition.reason !== undefined) unresolved.push(`${condition.id}: ${condition.reason}`);
		} else if (condition.status === "uncovered") {
			gaps.push(`criterion uncovered: ${condition.id}${reasonSuffix}`);
			if (condition.reason !== undefined) unresolved.push(`${condition.id}: ${condition.reason}`);
		} else {
			if (evidence.length === 0) gaps.push(`missing evidence: ${condition.id}`);
			if (!solo || approved?.independent) {
				const review = evaluateConditionReview(paths, doc, condition);
				reviews.push({
					criterionId: condition.id,
					reviewerDispatchId: review.reviewerId,
					accepted: review.ok,
					detail: review.detail,
					...(review.verdict !== undefined ? { verdict: review.verdict } : {}),
					...(review.evidence !== undefined ? { evidence: review.evidence } : {}),
					...(review.filesWritten !== undefined ? { filesWritten: review.filesWritten } : {}),
				});
				if (!review.ok) gaps.push(`missing independent review: ${condition.id} (${review.detail})`);
				else if (condition.status === "waived" && review.reviewerId !== null) {
					finalCondition = { ...condition, waivedByReviewer: review.reviewerId };
				}
			}
		}
		finalConditions.push(approved && versions.length ? { ...finalCondition, evidence: versions } : finalCondition);
		if (approved && (condition.status === "pass" || condition.status === "waived")) {
			if (!condition.outcome || !condition.reason)
				gaps.push("Missing outcome or supporting reason: " + condition.id);
			if (approved.mode === "threshold" && (condition.outcome !== "positive" || condition.status !== "pass"))
				gaps.push("Approved threshold not met: " + condition.id);
		}
		if (condition.outcome === "inconclusive") {
			if (
				condition.status === "pass" &&
				condition.reason &&
				approved?.mode === "assessment" &&
				evidence.length &&
				!evidenceProblems.length
			) {
				limitations.push(condition.id + ": inconclusive — " + condition.reason);
				continue;
			}
			if (condition.status === "pass" || condition.status === "waived") {
				gaps.push(`inconclusive outcome cannot be accepted as ${condition.status}: ${condition.id}`);
			} else {
				gaps.push(`insufficient evidence (outcome=inconclusive): ${condition.id}`);
			}
		}
	}
	return {
		status: gaps.length === 0 ? "awaiting_acceptance" : "partial",
		conditions: finalConditions,
		reviews,
		limitations,
		gaps,
		unresolved,
		acceptanceWritten: false,
	};
}

function planComplete(paths: StoragePaths, payload: PlainRecord): PlannedRun {
	const located = locateRun(paths, payload);
	const stateHash = loadStateOrThrow(paths).stateHash;
	const { doc, raw } = located;
	const planContent = requireCurrentRun(paths, doc);
	const criteria = doc.criteria ?? [];
	const conditionsProvided = payload.conditions !== undefined;
	const criteriaMode = criteria.length > 0;
	assertRunNotStalled(doc, "complete");
	if (doc.status !== "running") {
		throw new WorkflowOperationError(
			"CONFLICT",
			`run ${doc.runId} status is ${doc.status}; complete requires a running run`,
			{ status: doc.status },
		);
	}
	if (!criteriaMode && conditionsProvided) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"complete.conditions is not accepted for a legacy run whose PLAN has no completion criteria",
		);
	}
	if (!criteriaMode) {
		if (
			doc.unknown ||
			doc.dispatches.some(
				(item) =>
					item.status !== "completed" ||
					item.stale ||
					item.verdict === "fail" ||
					item.verdict === "uncovered" ||
					receiptEvidenceError(paths, item, item.dispatchId),
			)
		)
			throw new WorkflowOperationError(
				"CONFLICT",
				"Unresolved or stale receipt. Check the approved deliverables before completion",
			);
		if (doc.dispatches.length !== 1) {
			const refs = parseEvidenceList(payload.evidence ?? [], "complete.evidence", 64);
			if (
				!refs.length ||
				!payload.summary ||
				refs.some((ref) => !verifyEvidenceRef(paths, ref).ok) ||
				(doc.budget.roles.includes("reviewer") &&
					!doc.dispatches.some((d) => d.role === "reviewer" && d.verdict === "pass"))
			)
				throw new WorkflowOperationError(
					"CONFLICT",
					"Provide the original delivery requirements, summary and verifiable evidence or independent review",
				);
		}
	}
	if (criteriaMode) {
		if (doc.unknown || doc.dispatches.some((dispatch) => dispatch.status === "unknown")) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`run ${doc.runId} has unknown dispatch outcome; reconcile before completing`,
				{ reason: "RUN_UNKNOWN_RECONCILE_REQUIRED" },
			);
		}
		if (doc.dispatches.some((dispatch) => dispatch.status === "running")) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`run ${doc.runId} has running dispatch; settle before completing`,
			);
		}
		if (!conditionsProvided) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"complete.conditions is required to cover current completion criteria",
			);
		}
	}
	const normalizedConditions = criteriaMode ? normalizeCompleteConditions(payload.conditions, criteria) : undefined;
	if (normalizedConditions !== undefined) assertConditionEvidenceSafe(paths, normalizedConditions);
	const extra = {
		limitations: optionalStringListPayload(payload.limitations, "complete.limitations"),
		gaps: optionalStringListPayload(payload.gaps, "complete.gaps"),
		unresolved: optionalStringListPayload(payload.unresolved, "complete.unresolved"),
	};
	const summary =
		optionalString(payload.summary, "summary", { max: 2000 }) ?? "run completed; awaiting user acceptance";
	const bodyRaw = payload.report ?? (!criteriaMode && payload.evidence ? { evidence: payload.evidence } : undefined);
	let body: string | undefined;
	if (bodyRaw !== undefined) {
		if (typeof bodyRaw === "string") {
			body = requireString(bodyRaw, "report", { max: REPORT_MAX_CHARS });
		} else if (isPlainRecord(bodyRaw)) {
			const serialized = JSON.stringify(bodyRaw, null, 2);
			if (serialized.length > REPORT_MAX_CHARS) {
				const marker = "\n[truncated]";
				body = `${serialized.slice(0, REPORT_MAX_CHARS - marker.length)}${marker}`;
			} else {
				body = serialized;
			}
		} else {
			throw new WorkflowOperationError("INVALID_INPUT", "complete.report must be a string or object");
		}
	}
	const previewDelivery =
		criteriaMode && normalizedConditions !== undefined
			? evaluateRunDelivery(paths, planContent, doc, normalizedConditions, extra)
			: undefined;
	const previewDigest = digest({
		action: "run-plan.complete",
		baseStateHash: stateHash,
		runId: doc.runId,
		phaseId: located.phaseId,
		existingRunHash: sha256Hex(raw),
		summary,
		body: body ?? null,
		criteriaMode,
		conditions: previewDelivery?.conditions ?? null,
		limitations: extra.limitations,
		gaps: extra.gaps,
		unresolved: extra.unresolved,
	});
	const reportPath = reportFilePath(located.phaseDirRelative, located.runId);
	const checkpointsPath = checkpointsFilePath(located.phaseDirRelative, located.runId);
	const previewData = {
		action: "complete",
		runId: doc.runId,
		phaseId: located.phaseId,
		planId: doc.planId,
		status: "running",
		nextBoundary: RUN_BOUNDARY,
		deliveryStatus: previewDelivery?.status ?? RUN_BOUNDARY,
		...(previewDelivery !== undefined ? { delivery: previewDelivery } : {}),
		summary,
		reportPath,
		checkpointsPath,
		runPath: located.runPath,
		stateHash,
		changed: true,
	};
	return {
		action: "complete",
		previewDigest,
		baseStateHash: stateHash,
		summary: `complete run ${doc.runId} -> ${RUN_BOUNDARY}; write RUN-REPORT.md and CHECKPOINTS.md (never acceptance)`,
		changed: true,
		warnings: ["Run completion stops at awaiting_acceptance; acceptance/REVIEW/CLOSE/state are not written."],
		previewData,
		perform: async ({ paths: p, clock: c }) => {
			const fresh = readRunDocument(p, located.phaseDirRelative, located.runId);
			if (progressStalled(fresh.doc)) {
				throw new WorkflowOperationError(
					"CONFLICT",
					`run ${located.runId} is stalled (no_progress); provide verified new evidence or resume before complete`,
					{ reason: "NO_PROGRESS_STALL", progress: progressOf(fresh.doc) },
				);
			}
			if (fresh.doc.status !== "running") {
				throw new WorkflowOperationError(
					"CONFLICT",
					`run ${located.runId} is no longer running (${fresh.doc.status})`,
				);
			}
			const freshConditions = criteriaMode
				? normalizeCompleteConditions(payload.conditions, fresh.doc.criteria ?? [])
				: undefined;
			if (freshConditions !== undefined) assertConditionEvidenceSafe(p, freshConditions);
			const delivery =
				criteriaMode && freshConditions !== undefined
					? evaluateRunDelivery(p, requireCurrentRun(p, fresh.doc), fresh.doc, freshConditions, extra)
					: undefined;
			if (digest(delivery ?? null) !== digest(previewDelivery ?? null))
				throw new WorkflowOperationError("CONFLICT", "Delivery or evidence changed since preview");
			const now = nowIso(c);
			const next: RunDocument = {
				...fresh.doc,
				status: RUN_BOUNDARY,
				completedAt: now,
				updatedAt: now,
				reportPath,
				checkpointsPath,
				reportSummary: summary,
				...(delivery !== undefined ? { delivery } : {}),
			};
			const cpMarkdown = checkpointsMarkdown(next);
			const reportBody = reportMarkdown(next, summary, body);
			const write = writeManagedTextFiles(
				p,
				[
					{ relativePath: runFilePath(located.phaseDirRelative, located.runId), content: formatJson(next) },
					{ relativePath: reportPath, content: reportBody },
					{ relativePath: checkpointsPath, content: cpMarkdown },
				],
				c,
			);
			const readBack = readRunDocument(p, located.phaseDirRelative, located.runId);
			if (readBack.doc.status !== RUN_BOUNDARY) {
				throw new WorkflowOperationError("IO_FAILED", "RUN.json readback status mismatch after complete");
			}
			if (
				criteriaMode &&
				(readBack.doc.delivery === undefined || readBack.doc.delivery.status !== delivery?.status)
			) {
				throw new WorkflowOperationError("IO_FAILED", "RUN.json readback delivery mismatch after complete");
			}
			const reportRead = readManagedText(p, reportPath);
			if (!reportRead.exists || reportRead.content === null || !reportRead.content.includes(RUN_BOUNDARY)) {
				throw new WorkflowOperationError("IO_FAILED", "RUN-REPORT.md readback validation failed");
			}
			return okCommitted(
				{
					action: "complete",
					runId: located.runId,
					phaseId: located.phaseId,
					planId: fresh.doc.planId,
					status: RUN_BOUNDARY,
					nextBoundary: RUN_BOUNDARY,
					runStatus: readBack.doc.status,
					deliveryStatus: readBack.doc.delivery?.status ?? RUN_BOUNDARY,
					...(readBack.doc.delivery !== undefined ? { delivery: readBack.doc.delivery } : {}),
					summary,
					reportPath,
					checkpointsPath,
					runPath: runFilePath(located.phaseDirRelative, located.runId),
					stateHash,
					changed: true,
					acceptanceWritten: false,
					...(write.backupRef !== undefined ? { backupRef: write.backupRef } : {}),
				},
				["Run completion stops at awaiting_acceptance; acceptance/REVIEW/CLOSE/state are not written."],
			);
		},
	};
}

function planPause(paths: StoragePaths, payload: PlainRecord, _clock: ClockPort): PlannedRun {
	const stateHash = loadStateOrThrow(paths).stateHash;
	const located = locateRun(paths, payload);
	const { doc, raw } = located;
	if (doc.status !== "running" && doc.status !== "unknown") {
		throw new WorkflowOperationError(
			"CONFLICT",
			`run ${doc.runId} status is ${doc.status}; pause requires a running or unknown run`,
			{ status: doc.status },
		);
	}
	const reason =
		optionalString(payload.reason ?? payload.pauseReason, "pause.reason", { max: 500 }) ?? "paused by user";
	const inFlight = doc.dispatches
		.filter((dispatch) => dispatch.status === "running" || dispatch.status === "unknown")
		.map((dispatch) => dispatch.dispatchId);
	const previewDigest = digest({
		action: "run-plan.pause",
		baseStateHash: stateHash,
		runId: doc.runId,
		phaseId: located.phaseId,
		existingRunHash: sha256Hex(raw),
		reason,
	});
	const previewData = {
		action: "pause",
		runId: doc.runId,
		phaseId: located.phaseId,
		previousStatus: doc.status,
		status: "paused",
		pauseReason: reason,
		inFlightDispatches: inFlight,
		dispatchCount: doc.dispatches.length,
		unknown: doc.unknown,
		runPath: located.runPath,
		stateHash,
		changed: true,
	};
	return {
		action: "pause",
		previewDigest,
		baseStateHash: stateHash,
		summary: `pause run ${doc.runId} (record intent; preserve in-flight/unknown dispatches without cancel)`,
		changed: true,
		warnings: [
			"Pause only records local intent; in-flight/unknown dispatches are preserved and SubagentPort.cancel is not called.",
		],
		previewData,
		perform: async ({ paths: p, clock: c }) => {
			const fresh = readRunDocument(p, located.phaseDirRelative, located.runId);
			if (fresh.doc.status !== "running" && fresh.doc.status !== "unknown") {
				throw new WorkflowOperationError(
					"CONFLICT",
					`run ${located.runId} status is ${fresh.doc.status}; pause requires a running or unknown run`,
				);
			}
			const now = nowIso(c);
			const next: RunDocument = {
				...fresh.doc,
				status: "paused",
				pauseReason: reason,
				pausedAt: now,
				reason,
				updatedAt: now,
			};
			const runPath = runFilePath(located.phaseDirRelative, located.runId);
			const write = writeManagedTextFiles(p, [{ relativePath: runPath, content: formatJson(next) }], c);
			const readBack = readRunDocument(p, located.phaseDirRelative, located.runId);
			if (
				readBack.doc.status !== "paused" ||
				readBack.doc.pauseReason !== reason ||
				readBack.doc.dispatches.length !== fresh.doc.dispatches.length
			) {
				throw new WorkflowOperationError("IO_FAILED", "RUN.json readback validation failed after pause");
			}
			return okCommitted(
				{
					action: "pause",
					runId: located.runId,
					phaseId: located.phaseId,
					previousStatus: fresh.doc.status,
					status: "paused",
					runStatus: readBack.doc.status,
					pauseReason: reason,
					pausedAt: readBack.doc.pausedAt,
					inFlightDispatches: inFlight,
					dispatchCount: readBack.doc.dispatches.length,
					unknown: readBack.doc.unknown,
					cancelled: false,
					runPath,
					stateHash,
					changed: true,
					...(write.backupRef !== undefined ? { backupRef: write.backupRef } : {}),
				},
				[
					"Pause only records local intent; in-flight/unknown dispatches are preserved and SubagentPort.cancel is not called.",
				],
			);
		},
	};
}

function planResume(paths: StoragePaths, payload: PlainRecord): PlannedRun {
	const stateHash = loadStateOrThrow(paths).stateHash;
	const located = locateRun(paths, payload);
	const { doc, raw } = located;
	if (doc.status !== "paused") {
		throw new WorkflowOperationError(
			"CONFLICT",
			`run ${doc.runId} status is ${doc.status}; resume requires a paused run`,
			{ status: doc.status },
		);
	}
	const unreconciled = doc.dispatches
		.filter((dispatch) => dispatch.status === "unknown")
		.map((dispatch) => dispatch.dispatchId);
	if (doc.unknown || unreconciled.length > 0) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`run ${doc.runId} has unreconciled unknown dispatch outcome; reconcile before resuming`,
			{ reason: "RUN_UNKNOWN_RECONCILE_REQUIRED", dispatchIds: unreconciled },
		);
	}
	requireCurrentRun(paths, doc);
	const progressReset =
		doc.progress !== undefined &&
		(doc.progress.stalled || doc.progress.attempts > 0 || doc.progress.reason !== undefined);
	const previewDigest = digest({
		action: "run-plan.resume",
		baseStateHash: stateHash,
		runId: doc.runId,
		phaseId: located.phaseId,
		existingRunHash: sha256Hex(raw),
		progressReset,
	});
	const previewData = {
		action: "resume",
		runId: doc.runId,
		phaseId: located.phaseId,
		previousStatus: "paused",
		status: "running",
		dispatchCount: doc.dispatches.length,
		budgetId: doc.budgetId,
		progressReset,
		runningDispatches: doc.dispatches
			.filter((dispatch) => dispatch.status === "running")
			.map((dispatch) => dispatch.dispatchId),
		runPath: located.runPath,
		stateHash,
		changed: true,
	};
	return {
		action: "resume",
		previewDigest,
		baseStateHash: stateHash,
		summary: `resume run ${doc.runId} -> running (budget, criteria and evidence preserved)`,
		changed: true,
		warnings: [
			"Resume only restores running status; dispatch budget, counters and historical evidence are preserved.",
		],
		previewData,
		perform: async ({ paths: p, clock: c }) => {
			const fresh = readRunDocument(p, located.phaseDirRelative, located.runId);
			if (fresh.doc.status !== "paused") {
				throw new WorkflowOperationError(
					"CONFLICT",
					`run ${located.runId} status is ${fresh.doc.status}; resume requires a paused run`,
				);
			}
			const stillUnknown = fresh.doc.dispatches.filter((dispatch) => dispatch.status === "unknown");
			if (fresh.doc.unknown || stillUnknown.length > 0) {
				throw new WorkflowOperationError(
					"CONFLICT",
					`run ${located.runId} has unreconciled unknown dispatch outcome; reconcile before resuming`,
					{ reason: "RUN_UNKNOWN_RECONCILE_REQUIRED" },
				);
			}
			const { pauseReason: _pauseReason, pausedAt: _pausedAt, reason: _reason, ...base } = fresh.doc;
			const now = nowIso(c);
			const resetProgress =
				fresh.doc.progress !== undefined
					? (() => {
							const { reason: _progressReason, stalledAt: _stalledAt, ...rest } = fresh.doc.progress;
							return { ...rest, attempts: 0, stalled: false };
						})()
					: undefined;
			const next: RunDocument = {
				...base,
				status: "running",
				unknown: false,
				...(resetProgress !== undefined ? { progress: resetProgress } : {}),
				updatedAt: now,
			};
			const runPath = runFilePath(located.phaseDirRelative, located.runId);
			const write = writeManagedTextFiles(p, [{ relativePath: runPath, content: formatJson(next) }], c);
			const readBack = readRunDocument(p, located.phaseDirRelative, located.runId);
			if (
				readBack.doc.status !== "running" ||
				readBack.doc.unknown ||
				readBack.doc.dispatches.length !== fresh.doc.dispatches.length
			) {
				throw new WorkflowOperationError("IO_FAILED", "RUN.json readback validation failed after resume");
			}
			return okCommitted(
				{
					action: "resume",
					runId: located.runId,
					phaseId: located.phaseId,
					previousStatus: "paused",
					status: "running",
					runStatus: readBack.doc.status,
					unknown: readBack.doc.unknown,
					dispatchCount: readBack.doc.dispatches.length,
					budgetId: readBack.doc.budgetId,
					budget: readBack.doc.budget,
					...(readBack.doc.progress !== undefined ? { progress: readBack.doc.progress } : {}),
					stalled: readBack.doc.progress?.stalled === true,
					revision: readBack.doc.revision ?? 0,
					criteriaCount: (readBack.doc.criteria ?? []).length,
					runPath,
					stateHash,
					changed: true,
					...(write.backupRef !== undefined ? { backupRef: write.backupRef } : {}),
				},
				["Resume only restores running status; dispatch budget, counters and historical evidence are preserved."],
			);
		},
	};
}

function parseOptionalScopeIds(raw: unknown, label: string, maxLen: number): string[] | undefined {
	if (raw === undefined) return undefined;
	if (!Array.isArray(raw) || raw.length === 0 || raw.length > 100) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a non-empty array of strings`);
	}
	const ids = raw.map((item, index) => requireString(item, `${label}[${index}]`, { max: maxLen }));
	if (new Set(ids).size !== ids.length) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must not contain duplicates`);
	}
	return ids;
}

function planRevise(paths: StoragePaths, payload: PlainRecord): PlannedRun {
	const located = locateRun(paths, payload);
	const stateHash = loadStateOrThrow(paths).stateHash;
	const { doc, raw } = located;
	if (doc.status === "cancelled") {
		throw new WorkflowOperationError(
			"CONFLICT",
			`run ${doc.runId} status is ${doc.status}; revise requires an active or delivered run`,
			{ status: doc.status },
		);
	}
	const { evaluation } = evaluateGateInternal(
		paths,
		{ phaseId: doc.phaseId, runId: doc.runId },
		{ skipRunDrift: true },
	);
	if (
		!evaluation.allowed ||
		evaluation.planId === null ||
		evaluation.planPath === null ||
		evaluation.planHash === null
	) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`run-plan revise requires an open gate with a freshly approved PLAN; blockers: ${evaluation.blockers.join(", ")}${evaluation.reason ? ` — ${evaluation.reason}` : ""}`,
			{ gate: evaluation },
		);
	}
	if (evaluation.planHash === doc.planHash) {
		throw new WorkflowOperationError(
			"CONFLICT",
			"approved PLAN is unchanged since this run was initialized or last revised",
		);
	}
	const reason = requireString(payload.reason, "revise.reason", { max: 1000 });
	const node = findNode(loadStateOrThrow(paths).state, doc.phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${doc.phaseId}`);
	const planInfo = readPlan(paths, node);
	if (planInfo.content === null || shaRef(planInfo.content) !== evaluation.planHash) {
		throw new WorkflowOperationError("CONFLICT", "approved PLAN bytes changed while revising the run");
	}
	const newCriteria = parsePlanCriteria(planInfo.content);
	const receiptPath = `state/.workflow/plan-approvals/${doc.phaseId}.json`;
	const receiptRead = readManagedText(paths, receiptPath);
	if (!receiptRead.exists || receiptRead.content === null) {
		throw new WorkflowOperationError("CONFLICT", `PLAN approval receipt is missing: ${receiptPath}`);
	}
	const approvedReceiptHash = shaRef(receiptRead.content);
	const explicitCriteria = parseOptionalScopeIds(payload.affectedCriteria, "revise.affectedCriteria", 64);
	const explicitDispatchIds = parseOptionalScopeIds(payload.affectedDispatchIds, "revise.affectedDispatchIds", 200);
	for (const dispatchId of explicitDispatchIds ?? []) {
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(dispatchId)) {
			throw new WorkflowOperationError("INVALID_INPUT", `revise.affectedDispatchIds has invalid id: ${dispatchId}`);
		}
	}
	const oldCriteria = doc.criteria ?? [];
	const oldById = new Map(oldCriteria.map((criterion) => [criterion.id, criterion.text]));
	const newById = new Map(newCriteria.map((criterion) => [criterion.id, criterion.text]));
	for (const criterionId of explicitCriteria ?? []) {
		if (!oldById.has(criterionId) && !newById.has(criterionId)) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`revise.affectedCriteria references unknown criterion ${criterionId}`,
			);
		}
	}
	for (const dispatchId of explicitDispatchIds ?? []) {
		if (!doc.dispatches.some((dispatch) => dispatch.dispatchId === dispatchId)) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`revise.affectedDispatchIds references unknown dispatch ${dispatchId}`,
			);
		}
	}
	const changedIds = oldCriteria
		.filter((criterion) => newById.has(criterion.id) && newById.get(criterion.id) !== criterion.text)
		.map((criterion) => criterion.id);
	const removedIds = oldCriteria.filter((criterion) => !newById.has(criterion.id)).map((criterion) => criterion.id);
	const addedIds = newCriteria.filter((criterion) => !oldById.has(criterion.id)).map((criterion) => criterion.id);
	const criteriaDiffer = JSON.stringify(oldCriteria) !== JSON.stringify(newCriteria);
	const affected = new Set<string>([...changedIds, ...removedIds]);
	if (explicitCriteria !== undefined) for (const id of explicitCriteria) affected.add(id);
	const hasExplicitScope = explicitCriteria !== undefined || explicitDispatchIds !== undefined;
	const unscopedAll = !criteriaDiffer && !hasExplicitScope;
	const scopeBounded = !unscopedAll;
	const affectedCriteriaList = unscopedAll ? oldCriteria.map((criterion) => criterion.id) : [...affected];
	const affectedDispatchIds = explicitDispatchIds ?? [];
	const reasonByCriterion = new Map<string, string>();
	for (const id of changedIds) reasonByCriterion.set(id, `criterion_changed:${id}`);
	for (const id of removedIds) reasonByCriterion.set(id, `criterion_changed:${id}`);
	for (const id of explicitCriteria ?? []) {
		if (!reasonByCriterion.has(id)) reasonByCriterion.set(id, `criterion_affected:${id}`);
	}
	const staleById = new Map<string, string[]>();
	if (unscopedAll) {
		for (const dispatch of doc.dispatches) staleById.set(dispatch.dispatchId, ["plan_changed_unscoped"]);
	} else {
		for (const dispatch of doc.dispatches) {
			const reasons: string[] = [];
			for (const criterionId of dispatch.criterionIds ?? []) {
				if (!affected.has(criterionId)) continue;
				reasons.push(reasonByCriterion.get(criterionId) ?? `criterion_affected:${criterionId}`);
			}
			if (affectedDispatchIds.includes(dispatch.dispatchId)) {
				reasons.push(`dispatch_affected:${dispatch.dispatchId}`);
			}
			if (reasons.length > 0) staleById.set(dispatch.dispatchId, [...new Set(reasons)]);
		}
		for (const dispatch of doc.dispatches) {
			const reasons = staleById.get(dispatch.dispatchId);
			if (!reasons || dispatch.role !== "reviewer" || dispatch.reviewOf === undefined) continue;
			const reviewed = doc.dispatches.find((item) => item.dispatchId === dispatch.reviewOf);
			if (
				reviewed &&
				reviewed.role === "worker" &&
				(reviewed.criterionIds ?? []).length === 0 &&
				!staleById.has(reviewed.dispatchId)
			) {
				staleById.set(reviewed.dispatchId, reasons);
			}
		}
	}
	const nextRevision = (doc.revision ?? 0) + 1;
	const staleDispatchIds = [...staleById.keys()];
	const previousStatus = doc.status;
	const resumingFromDelivery = doc.status === "awaiting_acceptance";
	const previousReport =
		resumingFromDelivery && doc.reportPath !== undefined
			? (() => {
					const report = readManagedText(paths, doc.reportPath);
					return report.exists && report.content !== null
						? { path: doc.reportPath, content: report.content, hash: sha256Hex(report.content) }
						: undefined;
				})()
			: undefined;
	const previewDigest = digest({
		action: "run-plan.revise",
		baseStateHash: stateHash,
		runId: doc.runId,
		phaseId: located.phaseId,
		existingRunHash: sha256Hex(raw),
		planId: evaluation.planId,
		planPath: evaluation.planPath,
		planHash: evaluation.planHash,
		approvedReceiptHash,
		reason,
		revision: nextRevision,
		criteria: newCriteria,
		affectedCriteria: affectedCriteriaList,
		affectedDispatchIds,
		scopeBounded,
		staleDispatchIds,
		previousStatus,
		previousReportPath: previousReport?.path ?? null,
		previousReportHash: previousReport?.hash ?? null,
	});
	const previewData = {
		action: "revise",
		runId: doc.runId,
		phaseId: located.phaseId,
		revision: nextRevision,
		previousRevision: doc.revision ?? 0,
		planId: evaluation.planId,
		planPath: evaluation.planPath,
		planHash: evaluation.planHash,
		previousPlanHash: doc.planHash,
		approvedReceiptHash,
		criteria: newCriteria,
		changedCriteria: changedIds,
		removedCriteria: removedIds,
		addedCriteria: addedIds,
		affectedCriteria: affectedCriteriaList,
		affectedDispatchIds,
		scopeBounded,
		staleDispatchIds,
		previousStatus,
		resumingFromDelivery,
		...(previousReport !== undefined ? { previousReportPath: previousReport.path } : {}),
		reason,
		runPath: located.runPath,
		stateHash,
		changed: true,
	};
	return {
		action: "revise",
		previewDigest,
		baseStateHash: stateHash,
		summary: `revise run ${doc.runId} to approved PLAN ${evaluation.planId} (${evaluation.planHash}); stale ${staleDispatchIds.length} affected dispatch(es)`,
		changed: true,
		warnings: [
			"Revision keeps all old dispatch records; only affected evidence is marked stale and budget/counters are preserved.",
		],
		previewData,
		perform: async ({ paths: p, clock: c }) => {
			const fresh = readRunDocument(p, located.phaseDirRelative, located.runId);
			const freshGate = evaluateGateInternal(
				p,
				{ phaseId: fresh.doc.phaseId, runId: fresh.doc.runId },
				{ skipRunDrift: true },
			).evaluation;
			if (
				!freshGate.allowed ||
				freshGate.planHash !== evaluation.planHash ||
				freshGate.planId !== evaluation.planId ||
				freshGate.planPath !== evaluation.planPath
			) {
				throw new WorkflowOperationError("CONFLICT", "approved PLAN changed during revise");
			}
			const now = nowIso(c);
			const freshPreviousReport =
				fresh.doc.status === "awaiting_acceptance" && fresh.doc.reportPath !== undefined
					? (() => {
							const report = readManagedText(p, fresh.doc.reportPath);
							return report.exists && report.content !== null
								? {
										path: fresh.doc.reportPath,
										content: report.content,
										hash: sha256Hex(report.content),
									}
								: undefined;
						})()
					: undefined;
			if (
				(freshPreviousReport?.path ?? null) !== (previousReport?.path ?? null) ||
				(freshPreviousReport?.hash ?? null) !== (previousReport?.hash ?? null)
			) {
				throw new WorkflowOperationError("CONFLICT", "run delivery report changed during revise");
			}
			const revisionRecord: RunRevisionRecord = {
				revision: nextRevision,
				planId: evaluation.planId as string,
				planPath: evaluation.planPath as string,
				planHash: evaluation.planHash as string,
				approvedReceiptHash,
				criteria: newCriteria,
				affectedCriteria: affectedCriteriaList,
				scopeBounded,
				reason,
				at: now,
			};
			const dispatches = fresh.doc.dispatches.map((dispatch) => {
				const reasons = staleById.get(dispatch.dispatchId);
				if (!reasons || reasons.length === 0) return dispatch;
				return {
					...dispatch,
					stale: true,
					staleReasons: [...new Set([...(dispatch.staleReasons ?? []), ...reasons])],
				};
			});
			let next: RunDocument = {
				...fresh.doc,
				planId: evaluation.planId as string,
				planPath: evaluation.planPath as string,
				planHash: evaluation.planHash as string,
				revision: nextRevision,
				criteria: newCriteria,
				revisions: [...(fresh.doc.revisions ?? []), revisionRecord],
				dispatches,
				updatedAt: now,
			};
			if (fresh.doc.status === "awaiting_acceptance") {
				const {
					delivery: oldDelivery,
					deliveryHistory: oldHistory,
					completedAt: _completedAt,
					reportSummary: _reportSummary,
					reportPath: _reportPath,
					...rest
				} = next;
				const historyEntry =
					oldDelivery !== undefined
						? {
								...oldDelivery,
								...(freshPreviousReport !== undefined
									? { reportPath: freshPreviousReport.path, reportContent: freshPreviousReport.content }
									: {}),
							}
						: undefined;
				next = {
					...rest,
					status: "running",
					...(historyEntry !== undefined || oldHistory !== undefined
						? { deliveryHistory: [...(oldHistory ?? []), ...(historyEntry !== undefined ? [historyEntry] : [])] }
						: {}),
				};
			}
			const runPath = runFilePath(located.phaseDirRelative, located.runId);
			const write = writeManagedTextFiles(p, [{ relativePath: runPath, content: formatJson(next) }], c);
			const readBack = readRunDocument(p, located.phaseDirRelative, located.runId);
			if (
				readBack.doc.planHash !== evaluation.planHash ||
				(readBack.doc.revision ?? 0) !== nextRevision ||
				(readBack.doc.criteria ?? []).length !== newCriteria.length ||
				readBack.doc.dispatches.length !== fresh.doc.dispatches.length ||
				(fresh.doc.status === "awaiting_acceptance" && readBack.doc.status !== "running")
			) {
				throw new WorkflowOperationError("IO_FAILED", "RUN.json readback validation failed after revise");
			}
			return okCommitted(
				{
					action: "revise",
					runId: located.runId,
					phaseId: located.phaseId,
					revision: nextRevision,
					previousRevision: fresh.doc.revision ?? 0,
					planId: evaluation.planId,
					planPath: evaluation.planPath,
					planHash: evaluation.planHash,
					previousPlanHash: fresh.doc.planHash,
					approvedReceiptHash,
					criteria: newCriteria,
					changedCriteria: changedIds,
					removedCriteria: removedIds,
					addedCriteria: addedIds,
					affectedCriteria: affectedCriteriaList,
					affectedDispatchIds,
					scopeBounded,
					staleDispatchIds,
					previousStatus: fresh.doc.status,
					...(freshPreviousReport !== undefined ? { previousReportPath: freshPreviousReport.path } : {}),
					dispatchCount: readBack.doc.dispatches.length,
					reason,
					revisionRecord,
					runPath,
					stateHash,
					changed: true,
					...(write.backupRef !== undefined ? { backupRef: write.backupRef } : {}),
				},
				[
					"Revision keeps all old dispatch records; only affected evidence is marked stale and budget/counters are preserved.",
				],
			);
		},
	};
}

function planFor(
	paths: StoragePaths,
	action: RunPlanAction,
	payload: PlainRecord,
	options: RunPlanOptions,
): PlannedRun {
	switch (action) {
		case "gate":
			return planGate(paths, payload);
		case "init":
			return planInit(paths, payload, options.clock);
		case "update":
			return planUpdate(paths, payload, options.clock);
		case "dispatch":
			return planDispatch(paths, payload, options);
		case "cancel":
			return planCancel(paths, payload, options);
		case "reconcile":
			return planReconcile(paths, payload);
		case "late_result":
			return planLateResult(paths, payload);
		case "complete":
			return planComplete(paths, payload);
		case "pause":
			return planPause(paths, payload, options.clock);
		case "resume":
			return planResume(paths, payload);
		case "revise":
			return planRevise(paths, payload);
	}
}

function validateConfirm(raw: unknown): ConfirmBinding {
	if (!isPlainRecord(raw)) {
		throw new WorkflowOperationError("CONFIRM_REQUIRED", "explicit confirmation binding is required");
	}
	if (typeof raw.previewDigest !== "string" || raw.previewDigest.length === 0) {
		throw new WorkflowOperationError("CONFIRM_REQUIRED", "confirmation previewDigest is required");
	}
	if (typeof raw.baseStateHash !== "string" || raw.baseStateHash.length === 0) {
		throw new WorkflowOperationError("CONFIRM_REQUIRED", "confirmation baseStateHash is required");
	}
	return { previewDigest: raw.previewDigest, baseStateHash: raw.baseStateHash };
}

export function previewRunPlan(input: {
	readonly projectRoot: string;
	readonly action: string;
	readonly payload: Record<string, unknown>;
	readonly clock?: ClockPort;
	readonly subagentsEnabled?: boolean;
	readonly subagentPort?: SubagentPort;
}): WorkflowResult<RunPlanPreview> {
	try {
		if (typeof input.projectRoot !== "string" || input.projectRoot.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is required");
		}
		const action = actionOf(input.action);
		const clock = input.clock ?? createDefaultClock();
		const paths = resolveStoragePaths(input.projectRoot);
		const planned = planFor(paths, action, input.payload, {
			clock,
			subagentsEnabled: input.subagentsEnabled,
			subagentPort: input.subagentPort,
		});
		const preview: RunPlanPreview = {
			action,
			previewDigest: planned.previewDigest,
			baseStateHash: planned.baseStateHash,
			summary: planned.summary,
			changed: planned.changed,
			...(planned.warnings.length > 0 ? { warnings: planned.warnings } : {}),
			data: planned.previewData,
		};
		return okRead(preview, planned.warnings);
	} catch (error) {
		return failFromError(error);
	}
}

export async function applyRunPlan(input: {
	readonly projectRoot: string;
	readonly action: string;
	readonly payload: Record<string, unknown>;
	readonly confirm: ConfirmBinding;
	readonly actor: WorkflowActor;
	readonly clock?: ClockPort;
	readonly subagentsEnabled?: boolean;
	readonly subagentPort?: SubagentPort;
}): Promise<WorkflowResult<unknown>> {
	try {
		if (typeof input.projectRoot !== "string" || input.projectRoot.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is required");
		}
		const action = actionOf(input.action);
		const actor = requireUserOrOwner(input.actor, `run-plan.${action}`);
		const confirm = validateConfirm(input.confirm);
		const clock = input.clock ?? createDefaultClock();
		const paths = resolveStoragePaths(input.projectRoot);
		const options: RunPlanOptions = {
			clock,
			subagentsEnabled: input.subagentsEnabled,
			subagentPort: input.subagentPort,
		};
		const pre = planFor(paths, action, input.payload, options);
		if (confirm.baseStateHash !== pre.baseStateHash) {
			throw new WorkflowOperationError("CONFLICT", "confirmation baseStateHash does not match current state", {
				currentStateHash: pre.baseStateHash,
			});
		}
		if (confirm.previewDigest !== pre.previewDigest) {
			throw new WorkflowOperationError("CONFLICT", "confirmation previewDigest does not match run-plan preview");
		}
		if (!pre.changed) {
			return pre.perform({ paths, clock, actor, confirm });
		}
		return await withProjectLock(
			paths,
			`run-plan.${action}`,
			async () => {
				const fresh = planFor(paths, action, input.payload, options);
				if (fresh.baseStateHash !== confirm.baseStateHash) {
					throw new WorkflowOperationError("CONFLICT", "state changed after confirmation; baseStateHash mismatch");
				}
				if (fresh.previewDigest !== confirm.previewDigest) {
					throw new WorkflowOperationError(
						"CONFLICT",
						"run files/state changed after confirmation; previewDigest mismatch",
					);
				}
				return await fresh.perform({ paths, clock, actor, confirm });
			},
			{ clock },
		);
	} catch (error) {
		return failFromError(error);
	}
}

export function inspectRunPlan(input: {
	readonly projectRoot: string;
	readonly payload: Record<string, unknown>;
}): WorkflowResult<unknown> {
	try {
		if (typeof input.projectRoot !== "string" || input.projectRoot.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is required");
		}
		const paths = resolveStoragePaths(input.projectRoot);
		const payload = input.payload;
		const runIdFilter = optionalString(payload.runId, "runId", { max: 128 });
		const phaseIdRaw = optionalString(payload.phaseId, "phaseId", { max: 32 });
		const loadRunSummary = (phaseDirRel: string, runId: string): Record<string, unknown> => {
			const read = readRunDocument(paths, phaseDirRel, runId);
			const doc = read.doc;
			return {
				runId,
				phaseId: doc.phaseId,
				planId: doc.planId,
				planPath: doc.planPath,
				planHash: doc.planHash,
				status: doc.status,
				unknown: doc.unknown,
				objective: doc.objective,
				budget: doc.budget,
				budgetId: doc.budgetId,
				multiPlan: doc.multiPlan === true,
				revision: doc.revision ?? 0,
				criteria: doc.criteria ?? [],
				revisions: doc.revisions ?? [],
				progress: doc.progress ?? { attempts: 0, stalled: false },
				stalled: doc.progress?.stalled === true || (doc.status === "paused" && doc.pauseReason === "no_progress"),
				reason: doc.progress?.reason ?? doc.pauseReason ?? null,
				...(doc.delivery !== undefined
					? { delivery: doc.delivery, deliveryStatus: doc.delivery.status, conditions: doc.delivery.conditions }
					: { delivery: null, conditions: [] }),
				...(doc.deliveryHistory !== undefined
					? { deliveryHistory: doc.deliveryHistory, deliveryHistoryCount: doc.deliveryHistory.length }
					: {}),
				...(doc.pauseReason !== undefined ? { pauseReason: doc.pauseReason } : {}),
				...(doc.pausedAt !== undefined ? { pausedAt: doc.pausedAt } : {}),
				dispatchCount: doc.dispatches.length,
				checkpointCount: doc.checkpoints.length,
				lateResultCount: doc.lateResults.length,
				dispatches: doc.dispatches.map((d) => ({
					dispatchId: d.dispatchId,
					role: d.role,
					taskMode: d.taskMode,
					status: d.status,
					...(d.revision !== undefined ? { revision: d.revision } : {}),
					...(d.reviewOf !== undefined ? { reviewOf: d.reviewOf } : {}),
					...(d.criterionIds !== undefined ? { criterionIds: d.criterionIds } : {}),
					...(d.reviewMode !== undefined ? { reviewMode: d.reviewMode } : {}),
					...(d.verdict !== undefined ? { verdict: d.verdict } : {}),
					...(d.stale !== undefined ? { stale: d.stale } : {}),
					...(d.staleReasons !== undefined ? { staleReasons: d.staleReasons } : {}),
				})),
				checkpoints: doc.checkpoints,
				createdAt: doc.createdAt,
				updatedAt: doc.updatedAt,
				...(doc.completedAt !== undefined ? { completedAt: doc.completedAt } : {}),
				...(doc.reportPath !== undefined ? { reportPath: doc.reportPath } : {}),
				runPath: read.path,
			};
		};
		if (phaseIdRaw !== undefined) {
			validatePhaseId(phaseIdRaw);
			const node = findNode(loadStateOrThrow(paths).state, phaseIdRaw);
			if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseIdRaw}`);
			const phaseDir = findPhaseDirectory(paths, phaseIdRaw);
			if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found: ${phaseIdRaw}`);
			let gate: GateEvaluation;
			try {
				gate = evaluateGateInternal(paths, { ...payload, phaseId: phaseIdRaw }).evaluation;
			} catch {
				gate = {
					gate: "blocked",
					allowed: false,
					phaseId: phaseIdRaw,
					planId: node.keyInfo.currentPlan,
					planPath: null,
					planHash: null,
					planState: node.keyInfo.planState,
					blockers: ["plan_missing"],
				};
			}
			let runIds = listRunIds(paths, phaseDir.relativePath);
			if (runIdFilter !== undefined) runIds = runIds.filter((id) => id === runIdFilter);
			const runs = runIds.map((id) => loadRunSummary(phaseDir.relativePath, id));
			return okRead({
				target: "run-plan",
				phaseId: phaseIdRaw,
				planId: node.keyInfo.currentPlan,
				planState: node.keyInfo.planState,
				gate,
				gateStatus: gate.gate,
				allowed: gate.allowed,
				runs,
				latestRun: runs.length > 0 ? runs[runs.length - 1] : null,
				...(runIdFilter !== undefined ? { run: runs[0] ?? null } : {}),
				total: runs.length,
				readOnly: true,
			});
		}
		const phasesRoot = join(paths.projectRoot, "phases");
		const runs: Record<string, unknown>[] = [];
		if (existsSync(phasesRoot)) {
			const stat = lstatSync(phasesRoot);
			if (stat.isSymbolicLink() || !stat.isDirectory()) {
				throw new WorkflowOperationError("PATH_DENIED", "phases root must be a real directory");
			}
			for (const entry of readdirSync(phasesRoot, { withFileTypes: true }).sort((a, b) =>
				a.name.localeCompare(b.name),
			)) {
				if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
				const phaseRel = `phases/${entry.name}`;
				let ids = listRunIds(paths, phaseRel);
				if (runIdFilter !== undefined) ids = ids.filter((id) => id === runIdFilter);
				for (const id of ids) runs.push(loadRunSummary(phaseRel, id));
			}
		}
		return okRead({
			target: "run-plan",
			runs,
			total: runs.length,
			readOnly: true,
		});
	} catch (error) {
		return failFromError(error);
	}
}
