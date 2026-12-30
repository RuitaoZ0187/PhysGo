import { LOCAL_ACTIONS, LOCAL_OPS } from "./tool-schema.ts";

// workflow_read / workflow_apply host handlers (Pi-independent, testable).
// Closed ops -> config -> permission once -> replay check -> preview -> UI
// confirm -> re-preview/digest compare -> engine apply -> envelope.

import {
	type ArchiveInput,
	applyArchive,
	applyArchiveRestore,
	previewArchive,
	previewArchiveRestore,
} from "../engine/archive/index.ts";
import { applyClose, type CloseInput, type CloseVerdict, previewClose } from "../engine/close/index.ts";
import type { HostConnectorPorts } from "../engine/contracts/connectors.ts";
import {
	type ClockPort,
	type ConfirmBinding,
	WORKFLOW_CONTRACT_VERSION,
	type WorkflowActor,
	WorkflowOperationError,
	type WorkflowResult,
} from "../engine/contracts/ports.ts";
import type { WorkflowNode } from "../engine/contracts/state.ts";
import {
	appendFormalDiscussionEntry,
	FORMAL_DISCUSSION_STATUSES,
	type FormalDiscussionDocument,
	type FormalDiscussionStatus,
	formalDiscussionSequencePath,
	nextFormalDiscussionId,
	parseFormalDiscussion,
	renderFormalDiscussion,
} from "../engine/discussions/formal.ts";
import { existsSync, lstatSync, readFileSync } from "../engine/files.ts";
import { previewHealth, type WorkspaceStatusSnapshot } from "../engine/health/index.ts";

import { previewInspect } from "../engine/inspect/index.ts";

import { applyAdvance, previewAdvance } from "../engine/lifecycle/index.ts";

import { finishApplyWithState } from "../engine/op-helpers.ts";
import { findPhaseDirectory, validatePhaseId } from "../engine/phase/index.ts";
import { applyPlan, previewPlan } from "../engine/plan/index.ts";

import { applyProjectInit, previewProjectInit } from "../engine/project/index.ts";

import { applyRecord, previewRecord, type RecordInput } from "../engine/records/index.ts";

import {
	applyReferenceImport as applyReference,
	previewReferenceImport as previewReference,
	type ReferenceEntryType,
} from "../engine/references/index.ts";
import { okCommitted } from "../engine/result.ts";
import { previewResume } from "../engine/resume/index.ts";
import {
	applyReviewRecord,
	previewReview,
	previewReviewRecord,
	REVIEW_KINDS,
	type ReviewRecordInput,
} from "../engine/review/index.ts";
import { applySave, previewSave, type SaveInput } from "../engine/save/index.ts";

import {
	appendRecentActivity,
	computeDigest,
	createDefaultClock,
	loadStateOrThrow,
	withUpdatedAt,
} from "../engine/state/owner.ts";
import { validatePgStateV1 } from "../engine/state/validate.ts";

import { resolvePathInsideRoot, resolveStoragePaths } from "../engine/storage/index.ts";

import { type loadWorkflowConfig, type ResolvedWorkflowConfig, resolveConfiguredComputeDir } from "./config.ts";

import {
	decisionExcerpt,
	inputDigest,
	isPlainObject,
	sanitizeText,
	type ValidatedApplyInput,
	validateApplyToolInput,
	validateReadToolInput,
	WORKFLOW_TOOL_CONTRACT_VERSION,
	WORKFLOW_TOOL_SCHEMA_VERSION,
} from "./contract.ts";

import { FLAT_READ_FIELDS, flatRead } from "./flat-read.ts";
import { expandChange, FLAT_APPLY_FIELDS } from "./flat-write.ts";
import { commitLocalGitScope, findGitRepoRoot, initLocalGit, localGitStatus, probeLocalGitInit } from "./git-local.ts";
import { dispatchExtendedRead, executeExtendedApply, isExtendedInspectTarget } from "./ops/index.ts";

import type { HostOpContext, HostOpInput } from "./ops/types.ts";

export interface WorkflowHostContext {
	readonly confirm?: (title: string, message: string, reviewSummary?: string) => Promise<boolean>;
	/** Host write-gate hook invoked only when a prepared operation explicitly skips repeated confirmation. */
	readonly confirmSkipped?: () => boolean;
	readonly active?: () => boolean;
	readonly loaded: ReturnType<typeof loadWorkflowConfig>;
	readonly local?: boolean;
	readonly agentDir: string;
	readonly workspace: string;
	readonly sessionId: string;
	readonly signal?: AbortSignal;
	readonly clock?: ClockPort;
	readonly workspaceStatus?: WorkspaceStatusSnapshot;
	readonly saveWorkSnapshot?: (
		projectRoot: string | null,
		range?: { source: string; offset: number },
	) => unknown | Promise<unknown>;
	readonly connectorPorts?: HostConnectorPorts;
	readonly readSessionEntries?: () => readonly unknown[];
	readonly sessionPushApproved?: () => boolean;
	readonly appendSessionEntry?: (customType: string, data?: unknown) => void;
}

export interface WorkflowHostRuntime {
	readonly usedToolCalls: Set<string>;
	pendingSave?: { digest: string; files: string[]; fingerprint: string };
}

export function createWorkflowHostRuntime(): WorkflowHostRuntime {
	return { usedToolCalls: new Set<string>() };
}

export interface ToolSuccessEnvelope {
	readonly schemaVersion: typeof WORKFLOW_TOOL_SCHEMA_VERSION;
	readonly toolContractVersion: typeof WORKFLOW_TOOL_CONTRACT_VERSION;
	readonly contractVersion: typeof WORKFLOW_CONTRACT_VERSION;
	readonly op: string;
	readonly ok: true;
	readonly readOnly: boolean;
	readonly write?: true;
	readonly outcome: "read_only" | "committed";
	readonly result: unknown;
	readonly warnings?: readonly string[];
}

export interface ToolErrorEnvelope {
	readonly schemaVersion: typeof WORKFLOW_TOOL_SCHEMA_VERSION;
	readonly toolContractVersion: typeof WORKFLOW_TOOL_CONTRACT_VERSION;
	readonly contractVersion: typeof WORKFLOW_CONTRACT_VERSION;
	readonly op: string;
	readonly ok: false;
	readonly readOnly: boolean;
	readonly write?: true;
	readonly outcome: "not_committed" | "unknown";
	readonly error: { readonly code: string; readonly message: string; readonly details?: unknown };
}

type Envelope = ToolSuccessEnvelope | ToolErrorEnvelope;

function okEnvelope(
	op: string,
	result: unknown,
	options: {
		readonly write?: boolean;
		readonly outcome?: "read_only" | "committed";
		readonly warnings?: readonly string[];
	} = {},
): ToolSuccessEnvelope {
	return {
		schemaVersion: WORKFLOW_TOOL_SCHEMA_VERSION,
		toolContractVersion: WORKFLOW_TOOL_CONTRACT_VERSION,
		contractVersion: WORKFLOW_CONTRACT_VERSION,
		op,
		ok: true,
		readOnly: options.write !== true,
		...(options.write === true ? { write: true as const } : {}),
		outcome: options.outcome ?? (options.write === true ? "committed" : "read_only"),
		result,
		...(options.warnings && options.warnings.length > 0 ? { warnings: options.warnings.slice(0, 20) } : {}),
	};
}

function errorEnvelope(
	op: string,
	code: string,
	message: string,
	options: {
		readonly write?: boolean;
		readonly outcome?: "not_committed" | "unknown";
		readonly details?: unknown;
	} = {},
): ToolErrorEnvelope {
	return {
		schemaVersion: WORKFLOW_TOOL_SCHEMA_VERSION,
		toolContractVersion: WORKFLOW_TOOL_CONTRACT_VERSION,
		contractVersion: WORKFLOW_CONTRACT_VERSION,
		op,
		ok: false,
		readOnly: options.write !== true,
		...(options.write === true ? { write: true as const } : {}),
		outcome: options.outcome ?? "not_committed",
		error: {
			code: sanitizeText(code, 80),
			message: sanitizeText(message, 800),
			...(options.details !== undefined ? { details: options.details } : {}),
		},
	};
}

function envelopeFromResult(
	op: string,
	result: WorkflowResult<unknown>,
	write: boolean,
	transform?: (data: unknown) => unknown,
): Envelope {
	if (!result.ok) {
		return errorEnvelope(op, result.error.code, result.error.message, {
			write,
			outcome: result.outcome === "unknown" ? "unknown" : "not_committed",
			...(result.error.details !== undefined ? { details: result.error.details } : {}),
		});
	}
	const data = transform ? transform(result.data) : result.data;
	return okEnvelope(op, data, {
		write,
		outcome: result.outcome === "committed" ? "committed" : "read_only",
		warnings: result.warnings,
	});
}

function requireProjectRoot(config: ResolvedWorkflowConfig): string {
	if (typeof config.projectRoot !== "string" || config.projectRoot.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is not configured in workflow.json");
	}
	return config.projectRoot;
}

function normalizeRefs(value: unknown): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new WorkflowOperationError("INVALID_INPUT", "refs/evidenceRefs must be an array");
	const out: string[] = [];
	for (const item of value) {
		if (typeof item === "string") {
			out.push(item);
			continue;
		}
		if (isPlainObject(item) && typeof item.ref === "string") {
			out.push(item.ref);
			continue;
		}
		throw new WorkflowOperationError("INVALID_INPUT", "refs/evidenceRefs entries must be strings or {kind,ref}");
	}
	return out;
}

function normalizeUncovered(value: unknown): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new WorkflowOperationError("INVALID_INPUT", "uncovered must be an array");
	return value.map((item) => {
		if (typeof item === "string") return item;
		if (isPlainObject(item)) {
			const topic = typeof item.topic === "string" ? item.topic : "uncovered";
			const reason = typeof item.reason === "string" ? item.reason : "";
			return reason.length > 0 ? `${topic}: ${reason}` : topic;
		}
		throw new WorkflowOperationError("INVALID_INPUT", "uncovered entries must be strings or {topic,reason}");
	});
}

function normalizeReviewFindings(value: unknown): unknown[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", "findings must be an array");
	}
	return value.map((item) => {
		if (typeof item === "string") return item;
		if (!isPlainObject(item)) {
			throw new WorkflowOperationError("INVALID_INPUT", "findings entries must be strings or objects");
		}
		const normalized: Record<string, unknown> = { ...item };
		if (normalized.message === undefined && typeof normalized.summary === "string") {
			normalized.message = normalized.summary;
		}
		if (normalized.classification === undefined && typeof normalized.class === "string") {
			normalized.classification = normalized.class;
		}
		if (normalized.locator === undefined && typeof normalized.where === "string") {
			normalized.locator = normalized.where;
		}
		return normalized;
	});
}

function normalizeStringList(value: unknown, name: string): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) throw new WorkflowOperationError("INVALID_INPUT", `${name} must be an array`);
	return value.map((item) => {
		if (typeof item !== "string")
			throw new WorkflowOperationError("INVALID_INPUT", `${name} entries must be strings`);
		return item;
	});
}

function normalizeEvidenceRefsPayload(value: unknown): unknown {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) throw new WorkflowOperationError("INVALID_INPUT", "evidenceRefs must be an array");
	return value.map((item) => {
		if (typeof item === "string") return item;
		if (isPlainObject(item) && typeof item.ref === "string") return item;
		throw new WorkflowOperationError("INVALID_INPUT", "evidenceRefs entries must be strings or {kind,ref}");
	});
}

interface ApplyPreviewShape {
	readonly previewDigest: string;
	readonly baseStateHash: string | null;
	readonly summary: string;
}

interface PreparedApply {
	readonly preview: ApplyPreviewShape;
	readonly confirmExtra?: string;
	readonly confirmOverview?: string;
	readonly skipConfirm?: boolean;
	readonly confirmRequirement?: "required" | "session-grant";
	readonly dirtyBeforeSave?: readonly string[];
	readonly apply: (confirm: ConfirmBinding, actor: WorkflowActor) => Promise<WorkflowResult<unknown>>;
	readonly transform?: (data: unknown) => unknown;
}

/**
 * Repeated confirmation may be skipped only for an explicit session-grant
 * Overleaf push. Any other skipConfirm flag (missing requirement, wrong
 * connector/action) still requires the ordinary confirmation gate.
 */
export function canSkipWorkflowApplyConfirmation(
	prepared: { readonly skipConfirm?: boolean; readonly confirmRequirement?: "required" | "session-grant" },
	op: string,
	payload: Record<string, unknown>,
): boolean {
	return (
		prepared.skipConfirm === true &&
		prepared.confirmRequirement === "session-grant" &&
		op === "connector" &&
		payload.connector === "overleaf" &&
		payload.action === "push"
	);
}

function prepareInit(
	payload: Record<string, unknown>,
	projectRoot: string,
	workspaceRoot: string,
	clock: ClockPort,
): PreparedApply {
	const project = payload.project as { name: string; mode?: "standard" | "free" };
	if (existsLegacyState(projectRoot)) {
		throw new WorkflowOperationError(
			"CONFLICT",
			"legacy PhysGo/state.json is present; run the explicit maintenance migration tool instead of init",
		);
	}
	if (payload.git === false) throw new WorkflowOperationError("INVALID_INPUT", "Formal projects require local Git");
	const input = {
		targetRoot: projectRoot,
		project: { name: project.name, ...(project.mode ? { mode: project.mode } : { mode: "standard" as const }) },
	};
	const preview = previewProjectInit(input, { clock });
	if (!preview.ok) throw new WorkflowOperationError(preview.error.code, preview.error.message);
	{
		const probe = probeLocalGitInit(projectRoot);
		if (!probe.ok) {
			throw new WorkflowOperationError(
				probe.error?.includes("Git executable not found") ? "IO_FAILED" : "CONFLICT",
				`Local Git preflight failed for formal project initialization: ${probe.error ?? "unknown error"}`,
			);
		}
		if (probe.reason === "ancestor" && probe.repoRoot && probe.repoRoot !== workspaceRoot) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`Ancestor Git repository ${probe.repoRoot} is outside the configured workspace root ${workspaceRoot}; resolve repository boundaries before initializing the project`,
			);
		}
	}
	const p = preview.data;
	return {
		preview: {
			previewDigest: p.previewDigest,
			baseStateHash: p.baseStateHash,
			summary: `initialize project "${project.name}" (${project.mode ?? "standard"}) -> state/state.json + local Git`,
		},
		apply: async (confirm, actor) => {
			const res = await applyProjectInit({ ...input, confirm, actor }, { clock });
			if (!res.ok) return res;
			const git = initLocalGit(projectRoot);
			if (!git.ok) {
				return {
					ok: false,
					outcome: "unknown",
					error: {
						code: "IO_FAILED",
						message: `project state was initialized, but local Git initialization failed: ${git.error ?? "unknown error"}`,
					},
				};
			}
			return {
				ok: true,
				outcome: "committed",
				data: { ...res.data, statePath: "state/state.json", created: true, git },
			};
		},
	};
}

function existsLegacyState(projectRoot: string): boolean {
	try {
		const paths = resolveStoragePaths(projectRoot);
		return existsSync(`${paths.projectRoot}/PhysGo/state.json`);
	} catch {
		return false;
	}
}

function preparePlan(payload: Record<string, unknown>, projectRoot: string, clock: ClockPort): PreparedApply {
	const action =
		payload.action ??
		(payload.targetPlanState === "approved" ? "approve" : payload.targetPlanState === "draft" ? "draft" : undefined);
	const input = {
		projectRoot,
		phaseId: String(payload.phaseId),
		...(action === "draft" || action === "approve" ? { action } : {}),
		...(typeof payload.planId === "string" ? { planId: payload.planId } : {}),
		...(typeof payload.content === "string" ? { content: payload.content } : {}),
		...(isPlainObject(payload.phase)
			? {
					phase: {
						slug: String(payload.phase.slug ?? ""),
						title: String(payload.phase.title ?? payload.phaseId),
						...(typeof payload.phase.kind === "string" ? { kind: payload.phase.kind as never } : {}),
					},
				}
			: {}),
	};
	const preview = previewPlan(input as never, { clock });
	if (!preview.ok) throw new WorkflowOperationError(preview.error.code, preview.error.message);
	const p = preview.data;
	const extra =
		p.action === "approve"
			? `High gate: explicit user approval of PLAN ${p.planId} at ${p.relativePath} (plan approval != scientific proof/acceptance).`
			: undefined;
	return {
		preview: { previewDigest: p.previewDigest, baseStateHash: p.baseStateHash, summary: p.summary },
		...(extra ? { confirmExtra: extra } : {}),
		apply: async (confirm, actor) => applyPlan({ ...input, confirm, actor } as never, { clock }),
	};
}

function prepareAdvance(payload: Record<string, unknown>, projectRoot: string, clock: ClockPort): PreparedApply {
	const transition = String(payload.transition ?? payload.action ?? "");
	if (transition === "approve_plan" || transition === "approve-plan") {
		const input = {
			projectRoot,
			phaseId: String(payload.phaseId ?? ""),
			action: "approve" as const,
		};
		const preview = previewPlan(input, { clock });
		if (!preview.ok) throw new WorkflowOperationError(preview.error.code, preview.error.message);
		const p = preview.data;
		return {
			preview: { previewDigest: p.previewDigest, baseStateHash: p.baseStateHash, summary: p.summary },
			confirmExtra: `High gate: explicit user approval of PLAN ${p.planId} at ${p.relativePath}.`,
			apply: async (confirm, actor) => applyPlan({ ...input, confirm, actor }, { clock }),
		};
	}
	const actionMap: Record<string, string> = {
		start: "start",
		complete: "complete",
		enter_review: "enter-review",
		"enter-review": "enter-review",
		block: "block",
		unblock: "unblock",
		reopen: "reopen",
		reset: "reset",
		add_phase: "add-phase",
		"add-phase": "add-phase",
	};
	const action = actionMap[transition];
	if (!action) throw new WorkflowOperationError("INVALID_INPUT", `unsupported advance transition: ${transition}`);
	const phaseObj = isPlainObject(payload.phase) ? payload.phase : {};
	const input = {
		projectRoot,
		action: action as never,
		...(typeof payload.phaseId === "string" ? { phaseId: payload.phaseId } : {}),
		...(typeof payload.reason === "string" ? { reason: payload.reason } : {}),
		...(typeof payload.slug === "string" || typeof phaseObj.slug === "string"
			? { slug: String(payload.slug ?? phaseObj.slug) }
			: {}),
		...(typeof payload.title === "string" || typeof phaseObj.title === "string"
			? { title: String(payload.title ?? phaseObj.title) }
			: {}),
		...(typeof payload.kind === "string" || typeof phaseObj.kind === "string"
			? { kind: String(payload.kind ?? phaseObj.kind) as never }
			: {}),
		...(typeof payload.oneLine === "string" ? { oneLine: payload.oneLine } : {}),
	};
	const preview = previewAdvance(input, { clock });
	if (!preview.ok) throw new WorkflowOperationError(preview.error.code, preview.error.message);
	const p = preview.data;
	return {
		preview: { previewDigest: p.previewDigest, baseStateHash: p.baseStateHash, summary: p.summary },
		apply: async (confirm, actor) => applyAdvance({ ...input, confirm, actor }, { clock }),
		transform: (data) => {
			const base = isPlainObject(data) ? data : {};
			return {
				...base,
				fromStatus: p.previousStatus,
				toStatus: p.nextStatus,
				fromPlanState: p.previousPlanState,
				toPlanState: p.nextPlanState,
			};
		},
	};
}

function prepareSave(payload: Record<string, unknown>, projectRoot: string, clock: ClockPort): PreparedApply {
	const input: SaveInput = {
		projectRoot,
		...(payload.merge === undefined ? {} : { merge: payload.merge }),
		...(typeof payload.phaseId === "string" ? { phaseId: payload.phaseId } : {}),
		...(typeof payload.planId === "string" ? { planId: payload.planId } : {}),
		...(typeof payload.oneLine === "string" ? { oneLine: payload.oneLine } : {}),
		...(typeof payload.keyResult === "string" ? { keyResult: payload.keyResult } : {}),
		...(typeof payload.nextStep === "string" ? { nextStep: payload.nextStep } : {}),
		...(typeof payload.focusPhaseId === "string" ? { focusPhaseId: payload.focusPhaseId } : {}),
		...(payload.focus !== undefined ? { focus: payload.focus as never } : {}),
		...(isPlainObject(payload.contextEntry) ? { contextEntry: payload.contextEntry as never } : {}),
		...(Array.isArray(payload.todos) ? { todos: payload.todos as never } : {}),
		...(isPlainObject(payload.synthesis) ? { synthesis: payload.synthesis as never } : {}),
		...(typeof payload.methodSummary === "string" ? { methodSummary: payload.methodSummary } : {}),
		...(typeof payload.codeSummary === "string" ? { codeSummary: payload.codeSummary } : {}),
		...(typeof payload.dataSummary === "string" ? { dataSummary: payload.dataSummary } : {}),
		...(isPlainObject(payload.addLimit) ? { addLimit: payload.addLimit as never } : {}),
		...(isPlainObject(payload.addNegative) ? { addNegative: payload.addNegative as never } : {}),
		...(isPlainObject(payload.handoff) ? { handoff: payload.handoff as never } : {}),
		...(isPlainObject(payload.livingDoc) ? { livingDoc: payload.livingDoc as never } : {}),
		...(isPlainObject(payload.guide) ? { guide: payload.guide as never } : {}),
		...(Array.isArray(payload.files) ? { files: payload.files as string[] } : {}),
		...(typeof payload.message === "string" ? { message: payload.message } : {}),
		...(payload.referenceNotes !== undefined ? { referenceNotes: payload.referenceNotes as never } : {}),
		...(payload.records === undefined
			? {}
			: Array.isArray(payload.records)
				? { records: payload.records as never }
				: (() => {
						throw new WorkflowOperationError("INVALID_INPUT", "save.records must be an array");
					})()),
	};
	const preview = previewSave(input, { clock });
	if (!preview.ok) throw new WorkflowOperationError(preview.error.code, preview.error.message);
	const p = preview.data;
	const dirtyBeforeSave: string[] = [];
	const untracked: string[] = [];
	if (p.changed && findGitRepoRoot(projectRoot)) {
		const candidates = new Set([
			"state/state.json",
			"STATE.md",
			"CONTEXT.md",
			"ROADMAP.md",
			...p.fileWrites.map((w) => w.relativePath),
		]);
		for (const file of candidates) {
			if (input.files?.includes(file)) continue;
			const status = localGitStatus(projectRoot, [file]);
			if (status.output?.startsWith("?? ")) untracked.push(file);
			else if (!status.ok || status.output) dirtyBeforeSave.push(file);
		}
	}
	const confirmExtra = [
		...(p.reviewSummary ?? []),
		...(untracked.length
			? [
					`Include existing untracked project files in the initial local commit if saved: ${untracked.join(", ")}. Cancel to review them first.`,
				]
			: []),
		...(dirtyBeforeSave.length
			? [
					`Existing changes: ${dirtyBeforeSave.join(", ")}. If these files are touched, automatic Git commit will be withheld. Review and explicitly select files to include them.`,
				]
			: []),
	].join("\n");
	return {
		dirtyBeforeSave,
		confirmExtra,
		...(p.reviewSummary ? { confirmOverview: p.reviewSummary.join("\n") } : {}),
		preview: { previewDigest: p.previewDigest, baseStateHash: p.baseStateHash, summary: p.summary },
		apply: async (confirm, actor) => applySave({ ...input, confirm, actor }, { clock }),
	};
}

const RECORD_TYPE_ALLOWED_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
	result: new Set([
		"type",
		"phaseId",
		"planId",
		"description",
		"summary",
		"equation",
		"units",
		"validity",
		"outcome",
		"verified",
		"verifiedNote",
		"evidenceRefs",
		"refs",
		"select",
	]),
	negative: new Set([
		"type",
		"phaseId",
		"planId",
		"description",
		"summary",
		"equation",
		"units",
		"validity",
		"outcome",
		"verified",
		"verifiedNote",
		"evidenceRefs",
		"refs",
		"select",
	]),
	discussion: new Set([
		"type",
		"phaseId",
		"kind",
		"status",
		"summary",
		"reason",
		"scope",
		"reconsiderIf",
		"supersedes",
		"reopens",
		"raw",
		"rawMarkdown",
		"refs",
		"evidenceRefs",
	]),
	checkpoint: new Set(["type", "phaseId", "planId", "summary", "assumptions", "open", "done", "next", "evidenceRefs"]),
	"claim-source": new Set([
		"type",
		"phaseId",
		"claim",
		"claimId",
		"statementId",
		"verdict",
		"locator",
		"source",
		"notes",
		"refs",
		"evidenceRefs",
		"version",
		"sourceKind",
		"readDepth",
		"quote",
		"context",
		"retrievedAt",
		"contentHash",
		"supersedes",
	]),
	review: new Set([
		"type",
		"phaseId",
		"kind",
		"verdict",
		"summary",
		"findings",
		"uncovered",
		"machineChecks",
		"refs",
		"evidenceRefs",
		"outcome",
		"limitations",
		"unresolved",
		"criteria",
		"provenance",
		"staleReasons",
		"planCriteria",
		"reviewerDispatchId",
		"reviewMode",
		"independenceClaimed",
		"sameSource",
	]),
	reference: new Set([
		"type",
		"key",
		"metadata",
		"notes",
		"sourceRef",
		"content",
		"mainContent",
		"main",
		"title",
		"authors",
		"author",
		"year",
		"venue",
		"journal",
		"doi",
		"arxiv",
		"eprint",
		"url",
		"locator",
		"refs",
		"update",
		"expectedExistingHash",
		"version",
		"entryType",
	]),
	guide: new Set(["type", "topic", "content", "mode", "scope", "phaseId"]),
};

const REFERENCE_METADATA_KEYS = new Set([
	"key",
	"type",
	"entryType",
	"title",
	"authors",
	"author",
	"year",
	"venue",
	"journal",
	"doi",
	"arxiv",
	"eprint",
	"url",
	"locator",
	"refs",
	"notes",
	"mainContent",
	"main",
	"version",
]);

function validateRecordTypeKeys(payload: Record<string, unknown>, recordType: string): void {
	const allowed = RECORD_TYPE_ALLOWED_KEYS[recordType];
	if (!allowed) throw new WorkflowOperationError("INVALID_INPUT", `unsupported record type: ${recordType}`);
	for (const key of Object.keys(payload)) {
		if (!allowed.has(key)) {
			throw new WorkflowOperationError("INVALID_INPUT", `unknown field for record.${recordType}: ${key}`);
		}
	}
}

function prepareRecord(payload: Record<string, unknown>, projectRoot: string, clock: ClockPort): PreparedApply {
	const recordType = String(payload.type);
	validateRecordTypeKeys(payload, recordType);
	if (recordType === "guide") {
		const topic = String(payload.topic ?? "");
		const content = String(payload.content ?? "");
		if (payload.mode !== undefined && payload.mode !== "append") {
			throw new WorkflowOperationError("INVALID_INPUT", "guide record supports mode=append only");
		}
		if (payload.scope !== undefined && payload.scope !== "project") {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"guide.scope must be project (phase guides are not supported; use phase work docs)",
			);
		}
		const input: SaveInput = {
			projectRoot,
			guide: { name: topic, note: content },
			...(typeof payload.phaseId === "string" ? { phaseId: payload.phaseId } : {}),
		};
		const preview = previewSave(input, { clock });
		if (!preview.ok) throw new WorkflowOperationError(preview.error.code, preview.error.message);
		const p = preview.data;
		return {
			preview: { previewDigest: p.previewDigest, baseStateHash: p.baseStateHash, summary: `append guide ${topic}` },
			apply: async (confirm, actor) => applySave({ ...input, confirm, actor }, { clock }),
		};
	}
	if (recordType === "review") {
		if (payload.kind !== undefined) {
			if (typeof payload.kind !== "string" || !(REVIEW_KINDS as readonly string[]).includes(payload.kind)) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					`record.review kind must be one of ${REVIEW_KINDS.join("|")}`,
				);
			}
		}
		const input: ReviewRecordInput & { projectRoot: string } = {
			projectRoot,
			phaseId: String(payload.phaseId),
			...(typeof payload.kind === "string" ? { kind: payload.kind as never } : {}),
			...(typeof payload.verdict === "string" ? { verdict: payload.verdict as never } : {}),
			summary: String(payload.summary ?? ""),
			findings: [
				...normalizeReviewFindings(payload.findings),
				...(Array.isArray(payload.machineChecks)
					? payload.machineChecks.map((item) =>
							isPlainObject(item)
								? {
										message: String(item.detail ?? item.message ?? item.summary ?? "machine check"),
										classification: "machine",
										...(typeof item.severity === "string" ? { severity: item.severity } : {}),
										...(item.id !== undefined ? { id: item.id } : {}),
										...(item.status !== undefined ? { status: item.status } : {}),
									}
								: { message: String(item), classification: "machine" },
						)
					: []),
			] as never,
			uncovered: normalizeUncovered(payload.uncovered),
			refs: normalizeRefs(payload.refs ?? payload.evidenceRefs),
			...(payload.outcome !== undefined ? { outcome: payload.outcome as never } : {}),
			...(payload.limitations !== undefined ? { limitations: payload.limitations as never } : {}),
			...(payload.unresolved !== undefined ? { unresolved: payload.unresolved as never } : {}),
			...(payload.criteria !== undefined ? { criteria: payload.criteria as never } : {}),
			...(payload.provenance !== undefined ? { provenance: payload.provenance as never } : {}),
			...(payload.staleReasons !== undefined ? { staleReasons: payload.staleReasons as never } : {}),
			...(payload.planCriteria !== undefined ? { planCriteria: payload.planCriteria as never } : {}),
			...(payload.reviewerDispatchId !== undefined
				? { reviewerDispatchId: payload.reviewerDispatchId as never }
				: {}),
			...(payload.reviewMode !== undefined ? { reviewMode: payload.reviewMode as never } : {}),
			...(payload.independenceClaimed !== undefined
				? { independenceClaimed: payload.independenceClaimed as never }
				: {}),
			...(payload.sameSource !== undefined ? { sameSource: payload.sameSource as never } : {}),
		};
		const preview = previewReviewRecord(input, { clock });
		if (!preview.ok) throw new WorkflowOperationError(preview.error.code, preview.error.message);
		const p = preview.data;
		return {
			preview: { previewDigest: p.previewDigest, baseStateHash: p.baseStateHash, summary: p.summary },
			apply: async (confirm, actor) => applyReviewRecord({ ...input, confirm, actor }, { clock }),
		};
	}
	if (recordType === "reference") {
		const metadata = isPlainObject(payload.metadata) ? payload.metadata : payload;
		if (isPlainObject(payload.metadata)) {
			for (const key of Object.keys(payload.metadata)) {
				if (!REFERENCE_METADATA_KEYS.has(key)) {
					throw new WorkflowOperationError("INVALID_INPUT", `unknown metadata field: ${key}`);
				}
			}
		}
		const key = String(payload.key ?? metadata.key ?? "");
		const rawAuthors = metadata.authors ?? metadata.author ?? payload.authors ?? payload.author;
		const authors = Array.isArray(rawAuthors)
			? rawAuthors.map((item) => String(item))
			: typeof rawAuthors === "string"
				? rawAuthors
						.split(/[;,]/)
						.map((item) => item.trim())
						.filter((item) => item.length > 0)
				: [];
		const rawArxiv = metadata.arxiv ?? metadata.eprint ?? payload.arxiv ?? payload.eprint;
		const rawVersion = metadata.version ?? payload.version;
		let arxivRaw = rawArxiv;
		if (typeof arxivRaw === "string" && rawVersion !== undefined) {
			const versionText = String(rawVersion).trim();
			const versionSuffix = /^v?\d{1,3}$/.test(versionText) ? `v${versionText.replace(/^v/i, "")}` : versionText;
			if (versionSuffix.length > 0 && !/v\d{1,3}$/i.test(arxivRaw)) {
				arxivRaw = `${arxivRaw}${versionSuffix}`;
			}
		}
		const typeRaw = metadata.type ?? metadata.entryType ?? payload.entryType ?? (arxivRaw ? "preprint" : "article");
		if (!["article", "book", "preprint"].includes(String(typeRaw))) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"reference type/entryType must be one of article|book|preprint",
			);
		}
		const entryType: ReferenceEntryType = String(typeRaw) as ReferenceEntryType;
		const yearRaw = metadata.year ?? payload.year;
		const normalized: Record<string, unknown> = {
			key,
			type: entryType,
			title: metadata.title ?? payload.title ?? "",
			authors,
			year: yearRaw,
			...((metadata.venue ?? metadata.journal ?? payload.venue ?? payload.journal)
				? { venue: metadata.venue ?? metadata.journal ?? payload.venue ?? payload.journal }
				: {}),
			...((metadata.doi ?? payload.doi) ? { doi: metadata.doi ?? payload.doi } : {}),
			...(arxivRaw ? { arxiv: arxivRaw } : {}),
			...((metadata.url ?? payload.url) ? { url: metadata.url ?? payload.url } : {}),
			...((metadata.locator ?? payload.locator ?? payload.sourceRef)
				? { locator: metadata.locator ?? payload.locator ?? payload.sourceRef }
				: {}),
			...(Array.isArray(metadata.refs ?? payload.refs) ? { refs: metadata.refs ?? payload.refs } : {}),
			...(typeof payload.notes === "string" ? { notes: payload.notes } : {}),
			...(typeof payload.mainContent === "string"
				? { mainContent: payload.mainContent }
				: typeof payload.content === "string"
					? { mainContent: payload.content }
					: typeof payload.main === "string"
						? { main: payload.main }
						: {}),
			...(payload.update !== undefined ? { update: payload.update } : {}),
			...(rawVersion !== undefined ? { version: rawVersion } : {}),
			...(typeof payload.expectedExistingHash === "string"
				? { expectedExistingHash: payload.expectedExistingHash }
				: {}),
		};
		const preview = previewReference(projectRoot, normalized, { clock });
		if (!preview.ok) throw new WorkflowOperationError(preview.error.code, preview.error.message);
		const p = preview.data;
		if (!p.canApply) {
			throw new WorkflowOperationError("CONFLICT", p.conflicts[0]?.reason ?? p.summary);
		}
		return {
			preview: { previewDigest: p.previewDigest, baseStateHash: p.baseStateHash, summary: p.summary },
			apply: async (confirm, actor) => applyReference(projectRoot, { ...normalized, confirm, actor }, { clock }),
		};
	}
	// result / negative / discussion / checkpoint / claim-source
	const input: Record<string, unknown> = {
		projectRoot,
		type: recordType === "negative" ? "negative" : recordType,
		phaseId: String(payload.phaseId ?? ""),
	};
	if (recordType === "result" || recordType === "negative") {
		input.type = recordType;
		// Keep null/undefined consistent with the engine rule: both mean "outcome omitted".
		if (payload.outcome !== undefined && payload.outcome !== null) input.outcome = String(payload.outcome);
		input.description = String(payload.description ?? payload.summary ?? "");
		if (typeof payload.planId === "string") input.planId = payload.planId;
		if (typeof payload.equation === "string") input.equation = payload.equation;
		if (typeof payload.units === "string") input.units = payload.units;
		if (typeof payload.validity === "string") input.validity = payload.validity;
		if (payload.verified !== undefined) {
			if (payload.verified === "reviewed") {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					"verified=reviewed cannot be self-declared in a result record; record a review and close separately",
				);
			}
			input.verified = payload.verified === "machine" ? "machine-checked" : payload.verified;
		}
		if (typeof payload.verifiedNote === "string") input.verifiedNote = payload.verifiedNote;
		if (payload.evidenceRefs !== undefined) input.evidenceRefs = normalizeRefs(payload.evidenceRefs);
		if (payload.refs !== undefined) input.evidenceRefs = normalizeRefs(payload.refs);
		if (payload.select !== undefined) input.select = payload.select;
	} else if (recordType === "discussion") {
		input.kind = String(payload.kind ?? "decision");
		input.status =
			payload.status !== undefined ? String(payload.status) : payload.kind === "rejection" ? "rejected" : "decided";
		input.summary = String(payload.summary ?? "");
		if (payload.reason !== undefined) input.reason = String(payload.reason);
		if (payload.scope !== undefined) input.scope = String(payload.scope);
		if (payload.reconsiderIf !== undefined) input.reconsiderIf = String(payload.reconsiderIf);
		if (payload.supersedes !== undefined) input.supersedes = String(payload.supersedes);
		if (payload.reopens !== undefined) input.reopens = String(payload.reopens);
		if (payload.raw !== undefined) input.raw = String(payload.raw);
		if (payload.rawMarkdown !== undefined) input.raw = String(payload.rawMarkdown);
		if (payload.refs !== undefined || payload.evidenceRefs !== undefined) {
			input.refs = normalizeRefs([
				...(Array.isArray(payload.refs) ? payload.refs : []),
				...(Array.isArray(payload.evidenceRefs) ? payload.evidenceRefs : []),
			]);
		}
	} else if (recordType === "checkpoint") {
		input.summary = String(payload.summary ?? "");
		if (typeof payload.planId === "string") input.planId = payload.planId;
		if (payload.assumptions !== undefined)
			input.assumptions = normalizeStringList(payload.assumptions, "assumptions");
		if (payload.open !== undefined) input.open = normalizeStringList(payload.open, "open");
		if (payload.done !== undefined) input.done = normalizeStringList(payload.done, "done");
		if (payload.next !== undefined) input.next = normalizeStringList(payload.next, "next");
		if (payload.evidenceRefs !== undefined) input.evidenceRefs = normalizeRefs(payload.evidenceRefs);
	} else if (recordType === "claim-source") {
		if (typeof payload.claimId === "string") input.claimId = payload.claimId;
		if (typeof payload.claim === "string") input.claim = payload.claim;
		if (typeof payload.statementId === "string") input.statementId = payload.statementId;
		input.verdict = String(payload.verdict ?? "");
		input.locator = String(payload.locator ?? "");
		if (typeof payload.source === "string") input.source = payload.source;
		for (const field of [
			"version",
			"sourceKind",
			"readDepth",
			"quote",
			"context",
			"retrievedAt",
			"contentHash",
			"supersedes",
		] as const) {
			if (payload[field] !== undefined) input[field] = payload[field];
		}
		if (typeof payload.notes === "string") input.notes = payload.notes;
		if (payload.refs !== undefined) input.refs = normalizeRefs(payload.refs);
		if (payload.evidenceRefs !== undefined) input.evidenceRefs = normalizeRefs(payload.evidenceRefs);
	}
	const preview = previewRecord(input as unknown as RecordInput & { projectRoot: string }, { clock });
	if (!preview.ok) throw new WorkflowOperationError(preview.error.code, preview.error.message);
	const p = preview.data;
	return {
		preview: { previewDigest: p.previewDigest, baseStateHash: p.baseStateHash, summary: p.summary },
		apply: async (confirm, actor) => applyRecord({ ...input, confirm, actor } as never, { clock }),
		transform: (data) => data,
	};
}

const CLOSE_VERDICT_MAP: Record<string, CloseVerdict> = {
	supported: "pass",
	pass: "pass",
	pass_with_conditions: "pass_with_conditions",
	conditional: "conditional",
	refuted: "negative",
	negative: "negative",
	inconclusive: "inconclusive",
	fail: "fail",
	blocked: "blocked",
};

function prepareClose(payload: Record<string, unknown>, projectRoot: string, clock: ClockPort): PreparedApply {
	const science = isPlainObject(payload.science) ? payload.science : null;
	const rawVerdict =
		payload.verdict !== undefined
			? String(payload.verdict)
			: science && typeof science.assessment === "string"
				? String(science.assessment)
				: "inconclusive";
	const verdict = CLOSE_VERDICT_MAP[rawVerdict];
	if (!verdict)
		throw new WorkflowOperationError("INVALID_INPUT", `unsupported close verdict/assessment: ${rawVerdict}`);
	const summaryRaw = payload.summary ?? payload.summaryMarkdown ?? (science ? science.summary : undefined);
	if (typeof summaryRaw !== "string" || summaryRaw.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "close requires summary/summaryMarkdown");
	}
	const evidenceRefs = normalizeEvidenceRefsPayload(
		payload.evidenceRefs ?? (science ? science.evidenceRefs : undefined),
	);
	const input: CloseInput = {
		projectRoot,
		phaseId: String(payload.phaseId),
		...(typeof payload.planId === "string" ? { planId: payload.planId } : {}),
		...(payload.workCompletion === "done" || payload.workCompletion === "incomplete"
			? { workCompletion: payload.workCompletion }
			: payload.workCompletion !== undefined
				? (() => {
						throw new WorkflowOperationError("INVALID_INPUT", "workCompletion must be done|incomplete");
					})()
				: {}),
		...(typeof payload.note === "string" ? { note: payload.note } : {}),
		summary: summaryRaw,
		verdict,
		...(payload.acceptanceScope !== undefined ? { acceptanceScope: payload.acceptanceScope as never } : {}),
		...(payload.outcome !== undefined ? { outcome: payload.outcome as never } : {}),
		...(payload.conditions !== undefined
			? { conditions: normalizeStringList(payload.conditions, "conditions") }
			: {}),
		...(payload.limitations !== undefined || (science && science.limits !== undefined)
			? {
					limitations: normalizeStringList(
						payload.limitations ?? (science ? science.limits : undefined),
						"limitations",
					),
				}
			: {}),
		...(payload.unresolved !== undefined || (science && science.open !== undefined)
			? { unresolved: normalizeStringList(payload.unresolved ?? (science ? science.open : undefined), "unresolved") }
			: {}),
		...(payload.negativeResults !== undefined
			? { negativeResults: normalizeStringList(payload.negativeResults, "negativeResults") }
			: {}),
		...(evidenceRefs !== undefined ? { evidenceRefs: evidenceRefs as never } : {}),
		...(typeof payload.assessmentSummary === "string"
			? { assessmentSummary: payload.assessmentSummary }
			: science && typeof science.summary === "string"
				? { assessmentSummary: science.summary }
				: {}),
	};
	const preview = previewClose(input, { clock });
	if (!preview.ok) throw new WorkflowOperationError(preview.error.code, preview.error.message);
	const p = preview.data;
	return {
		preview: { previewDigest: p.previewDigest, baseStateHash: p.baseStateHash, summary: p.summary },
		confirmOverview: [
			"阶段 " + p.phaseId + " · 计划 " + p.planId + " · " + p.verdict + " · 验收范围 " + p.acceptanceScope,
			decisionExcerpt(summaryRaw),
			...(p.limitations.length
				? ["限制 (" + p.limitations.length + ") · " + decisionExcerpt(p.limitations.join(" / "))]
				: []),
			...(p.unresolved.length
				? ["未决 (" + p.unresolved.length + ") · " + decisionExcerpt(p.unresolved.join(" / "))]
				: []),
			"确认将写入阶段总结和验收记录。验收不代表证明科研结论，取消保留已保存的工作。",
		].join("\n"),
		confirmExtra: `High risk acceptance: phase ${p.phaseId} in_review -> accepted (verdict ${p.verdict}). User acceptance is not scientific proof; negative/conditional/inconclusive conclusions are allowed. Review ${p.reviewPath} (${p.reviewHash}), plan ${p.planPath}, SUMMARY ${p.summaryPath}.`,
		apply: async (confirm, actor) => applyClose({ ...input, confirm, actor }, { clock }),
	};
}

function prepareArchive(payload: Record<string, unknown>, projectRoot: string, clock: ClockPort): PreparedApply {
	const rawAction = String(payload.action ?? "");
	if (payload.memory !== undefined && (rawAction !== "records" || Object.keys(payload).length !== 2))
		throw new WorkflowOperationError("INVALID_INPUT", "Use action records with memory only.");
	if (rawAction === "restore") {
		const input = {
			projectRoot,
			packageId: String(payload.packageId ?? ""),
			...(typeof payload.targetPhaseId === "string" ? { targetPhaseId: payload.targetPhaseId } : {}),
			...(typeof payload.reason === "string" ? { reason: payload.reason } : {}),
		};
		const preview = previewArchiveRestore(input as never, { clock });
		if (!preview.ok) throw new WorkflowOperationError(preview.error.code, preview.error.message);
		const p = preview.data;
		return {
			preview: { previewDigest: p.previewDigest, baseStateHash: p.baseStateHash, summary: p.summary },
			apply: async (confirm, actor) => applyArchiveRestore({ ...input, confirm, actor } as never, { clock }),
		};
	}
	const typeRaw = payload.type ?? (["phase", "records", "history"].includes(rawAction) ? rawAction : undefined);
	if (typeRaw !== "phase" && typeRaw !== "records" && typeRaw !== "history") {
		throw new WorkflowOperationError("INVALID_INPUT", "archive.type/action must be phase|records|history|restore");
	}
	const input: ArchiveInput = {
		projectRoot,
		action: typeRaw,
		...(payload.memory !== undefined ? { memory: payload.memory } : {}),
		...(typeof payload.phaseId === "string" ? { phaseId: payload.phaseId } : {}),
		...(typeof payload.scope === "string" ? { scope: payload.scope } : {}),
		...(typeof payload.reason === "string" ? { reason: payload.reason } : {}),
		...(typeof payload.unacceptedReason === "string" ? { unacceptedReason: payload.unacceptedReason } : {}),
		...(payload.allowUnaccepted !== undefined ? { allowUnaccepted: payload.allowUnaccepted === true } : {}),
		...(Array.isArray(payload.recordIds) ? { recordIds: payload.recordIds.map(String) } : {}),
		...(typeof payload.before === "string" ? { before: payload.before } : {}),
		...(typeof payload.keepRecent === "number" ? { keepRecent: payload.keepRecent } : {}),
	};
	const preview = previewArchive(input, { clock });
	if (!preview.ok) throw new WorkflowOperationError(preview.error.code, preview.error.message);
	const p = preview.data;
	return {
		preview: { previewDigest: p.previewDigest, baseStateHash: p.baseStateHash, summary: p.summary },
		...(input.memory ? { confirmOverview: p.summary } : {}),
		confirmExtra: `High risk archive (${p.type}): files moved=${p.files.filter((f) => f.mode !== "external").length}, externalRefs=${p.externalRefs.length}, accepted=${String(p.accepted)}${p.unaccepted ? `, unaccepted reason="${p.reason}"` : ""}.`,
		apply: async (confirm, actor) => applyArchive({ ...input, confirm, actor }, { clock }),
	};
}

function makeHostOpContext(ctx: WorkflowHostContext): HostOpContext {
	return {
		agentDir: ctx.agentDir,
		local: ctx.local,
		workspace: ctx.workspace,
		sessionId: ctx.sessionId,

		...(ctx.signal ? { signal: ctx.signal } : {}),
		...(ctx.connectorPorts ? { connectorPorts: ctx.connectorPorts } : {}),
		...(ctx.readSessionEntries ? { readSessionEntries: ctx.readSessionEntries } : {}),
		sessionPushApproved: ctx.sessionPushApproved,
		...(ctx.appendSessionEntry ? { appendSessionEntry: ctx.appendSessionEntry } : {}),
	};
}

function makeHostOpInput(
	config: ResolvedWorkflowConfig,
	clock: ClockPort,
	ctx: WorkflowHostContext,
	payload: Record<string, unknown>,
): HostOpInput {
	return { config, clock, ctx: makeHostOpContext(ctx), payload };
}

type FormalDiscussAction = "add" | "append" | "update";

interface FormalDiscussBuild {
	readonly previewDigest: string;
	readonly baseStateHash: string;
	readonly summary: string;
	readonly phaseId: string;
	readonly discussionId: string;
	readonly path: string;
	readonly status: FormalDiscussionStatus;
	readonly content: string;
	readonly existingHash: string | null;
	readonly upcomingState: import("../engine/contracts/state.ts").PgStateV1;
	readonly fileWrites: readonly { readonly relativePath: string; readonly content: string }[];
	readonly createDirs?: readonly string[];
}

function readFormalDocumentAt(projectRoot: string, relativePath: string): string {
	try {
		const resolved = resolvePathInsideRoot(projectRoot, relativePath, { allowMissing: false });
		const info = lstatSync(resolved.absolutePath);
		if (info.isSymbolicLink() || !info.isFile()) {
			throw new WorkflowOperationError("PATH_DENIED", `formal discussion must be a regular file: ${relativePath}`);
		}
		return readFileSync(resolved.absolutePath, "utf8");
	} catch (error) {
		if (error instanceof WorkflowOperationError) throw error;
		throw new WorkflowOperationError(
			"PATH_DENIED",
			`formal discussion must be a regular file without symbolic links: ${relativePath}`,
		);
	}
}

function parseDiscussStatus(value: unknown): FormalDiscussionStatus | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !(FORMAL_DISCUSSION_STATUSES as readonly string[]).includes(value)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`discuss.status must be one of ${FORMAL_DISCUSSION_STATUSES.join("|")}`,
		);
	}
	return value as FormalDiscussionStatus;
}

function parseDiscussRefs(value: unknown): readonly string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		throw new WorkflowOperationError("INVALID_INPUT", "discuss.refs must be an array of strings");
	}
	return [...(value as string[])];
}

function buildFormalDiscuss(
	action: FormalDiscussAction,
	payload: Record<string, unknown>,
	projectRoot: string,
	clock: ClockPort,
): FormalDiscussBuild {
	if (action !== "add" && action !== "append" && action !== "update") {
		throw new WorkflowOperationError("INVALID_INPUT", "discuss.action must be add|append|update");
	}
	for (const key of ["phaseId", "discussionId", "title", "summary", "body"] as const) {
		if (payload[key] !== undefined && typeof payload[key] !== "string") {
			throw new WorkflowOperationError("INVALID_INPUT", `discuss.${key} must be a string`);
		}
	}
	const paths = resolveStoragePaths(projectRoot);
	const loaded = loadStateOrThrow(paths);
	const state = loaded.state;
	const now = clock.now();
	const refs = parseDiscussRefs(payload.refs);
	const status = parseDiscussStatus(payload.status);
	let nodes = [...state.workflow.nodes];
	let phaseId: string;
	let node: WorkflowNode | undefined;
	let phaseDirRelative: string;
	let createDirs: readonly string[] | undefined;
	let relativePath: string;
	let document: FormalDiscussionDocument;
	let existingHash: string | null = null;
	let actionPhaseId = typeof payload.phaseId === "string" ? payload.phaseId.trim() : undefined;
	if (actionPhaseId !== undefined) validatePhaseId(actionPhaseId);
	if (action === "add") {
		if (actionPhaseId === undefined) {
			if (nodes.length === 0) actionPhaseId = "01";
			else if (state.focus?.nodeId && nodes.some((item) => item.id === state.focus?.nodeId))
				actionPhaseId = state.focus.nodeId;
			else if (nodes.length === 1) actionPhaseId = nodes[0]!.id;
			else {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					"discuss.phaseId is required when several phases exist and none is focused",
				);
			}
		}
		phaseId = actionPhaseId;
		validatePhaseId(phaseId);
		node = nodes.find((item) => item.id === phaseId);
		const title = typeof payload.title === "string" ? payload.title : "";
		if (title.trim().length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "discuss.title is required for action=add");
		}
		const summary = typeof payload.summary === "string" && payload.summary.trim() ? payload.summary : title;
		const body = typeof payload.body === "string" ? payload.body : summary;
		let sequence: number;
		let id: string;
		if (!node) {
			if (!(phaseId === "01" && nodes.length === 0)) {
				throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
			}
			phaseDirRelative = `phases/${phaseId}-research`;
			if (existsSync(`${paths.projectRoot}/${phaseDirRelative}`)) {
				throw new WorkflowOperationError("CONFLICT", `phase directory already exists: ${phaseDirRelative}`);
			}
			createDirs = [phaseDirRelative];
			sequence = 1;
			id = `${phaseId}-01`;
			node = {
				id: phaseId,
				kind: "general",
				status: "planned",
				title: `Phase ${phaseId}`,
				oneLine: `Phase ${phaseId}`,
				keyInfo: { planState: "none", currentPlan: null },
				artifacts: [],
				evidenceRefs: [],
				results: [],
				aiUnderstanding: { summary: `Phase ${phaseId} created with formal discussion.`, updatedAt: now },
			};
		} else {
			if (node.status === "archived") {
				throw new WorkflowOperationError(
					"CONFLICT",
					`phase ${phaseId} is archived (read-only); restore the archive package before adding discussions`,
				);
			}
			const found = findPhaseDirectory(paths, phaseId);
			if (!found) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${phaseId}`);
			phaseDirRelative = found.relativePath;
			const next = nextFormalDiscussionId(
				projectRoot,
				phaseId,
				phaseDirRelative,
				node.artifacts.map((item) => item.path),
			);
			sequence = next.sequence;
			id = next.id;
		}
		relativePath = formalDiscussionSequencePath(phaseDirRelative, phaseId, sequence);
		let candidateExists = false;
		try {
			const resolved = resolvePathInsideRoot(paths.projectRoot, relativePath, {
				allowMissing: true,
				forWrite: true,
			});
			candidateExists = existsSync(resolved.absolutePath);
		} catch {
			throw new WorkflowOperationError(
				"CONFLICT",
				`formal discussion path is unsafe or already occupied: ${relativePath}`,
			);
		}
		if (candidateExists) {
			throw new WorkflowOperationError("CONFLICT", `formal discussion already exists: ${relativePath}`);
		}
		const nextStatus = status ?? "open";
		const content = renderFormalDiscussion({
			id,
			phaseId,
			sequence,
			title,
			status: nextStatus,
			summary,
			createdAt: now,
			updatedAt: now,
			...(refs === undefined ? {} : { refs }),
			entries: [
				{
					at: now,
					actor: "user",
					status: nextStatus,
					summary,
					body,
					refs: refs ?? [],
				},
			],
		});
		const parsed = parseFormalDiscussion(content, { id, path: relativePath });
		if (!parsed.ok) throw new WorkflowOperationError("INVALID_INPUT", parsed.error);
		document = parsed.document;
	} else {
		const rawId = typeof payload.discussionId === "string" ? payload.discussionId.trim() : "";
		if (rawId.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "discuss.discussionId is required");
		}
		const full = /^(\d{2}(?:\.\d+)?)-(\d{2})$/.exec(rawId);
		const short = /^(\d{2})$/.exec(rawId);
		let sequence: number;
		if (full) {
			phaseId = full[1]!;
			sequence = Number(full[2]);
			if (actionPhaseId !== undefined && actionPhaseId !== phaseId) {
				throw new WorkflowOperationError("INVALID_INPUT", "discuss.phaseId does not match discussionId");
			}
		} else if (short && actionPhaseId !== undefined) {
			phaseId = actionPhaseId;
			sequence = Number(short[1]);
		} else {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"discuss.discussionId must be <phaseId>-<MM> (or <MM> together with phaseId)",
			);
		}
		validatePhaseId(phaseId);
		node = nodes.find((item) => item.id === phaseId);
		if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
		if (node.status === "archived") {
			throw new WorkflowOperationError(
				"CONFLICT",
				`phase ${phaseId} is archived (read-only); restore the archive package before updating discussions`,
			);
		}
		const found = findPhaseDirectory(paths, phaseId);
		if (!found) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${phaseId}`);
		phaseDirRelative = found.relativePath;
		relativePath = formalDiscussionSequencePath(phaseDirRelative, phaseId, sequence);
		const id = `${phaseId}-${String(sequence).padStart(2, "0")}`;
		const content = readFormalDocumentAt(projectRoot, relativePath);
		existingHash = computeDigest(content);
		const parsedExisting = parseFormalDiscussion(content, { id, path: relativePath });
		if (!parsedExisting.ok) {
			throw new WorkflowOperationError("CONFLICT", `existing discussion is malformed: ${parsedExisting.error}`);
		}
		if (payload.title !== undefined) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"discuss append/update does not rename the discussion title",
			);
		}
		const summary = typeof payload.summary === "string" ? payload.summary : undefined;
		const body = typeof payload.body === "string" ? payload.body : undefined;
		if (status === undefined && summary === undefined && body === undefined && refs === undefined) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"discuss append/update requires body, status, summary or refs",
			);
		}
		const entry = {
			at: now,
			actor: "user",
			...(status === undefined ? {} : { status }),
			summary: summary ?? parsedExisting.document.summary,
			body: body ?? `Status: ${status ?? parsedExisting.document.status}`,
			refs: refs ?? [],
		};
		const updated = appendFormalDiscussionEntry(parsedExisting.document, entry, {
			...(status === undefined ? {} : { status }),
			...(summary === undefined ? {} : { summary }),
		});
		const parsedUpdated = parseFormalDiscussion(updated.content, { id, path: relativePath });
		if (!parsedUpdated.ok) throw new WorkflowOperationError("INVALID_INPUT", parsedUpdated.error);
		document = parsedUpdated.document;
	}
	const existingArtifacts = node.artifacts.filter((item) => item.path !== relativePath);
	const artifacts = [
		...existingArtifacts,
		{ kind: "file" as const, path: relativePath, label: `Discuss ${document.id}` },
	];
	if (artifacts.length > 32) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`phase ${phaseId} supports at most 32 artifacts; archive old files before adding another formal discussion`,
		);
	}
	const updatedNode: WorkflowNode = { ...node, artifacts };
	nodes = nodes.some((item) => item.id === phaseId)
		? nodes.map((item) => (item.id === phaseId ? updatedNode : item))
		: [...nodes, updatedNode];
	let nextState: import("../engine/contracts/state.ts").PgStateV1 = {
		...state,
		workflow: { ...state.workflow, nodes },
	};
	nextState = appendRecentActivity(
		nextState,
		{
			nodeId: phaseId,
			kind: "note",
			summary: `Discuss ${document.id} ${action}: ${document.title}`.slice(0, 300),
			ref: relativePath,
		},
		now,
	);
	// Only this original may replace its own decision. D numbers are display IDs.
	const old = nextState.currentSynthesis.activeDecisions;
	const owns = (item: (typeof old)[number]) =>
		item.nodeId === phaseId &&
		(item.refs.includes(document.path) ||
			item.summary.startsWith("[Discuss " + document.id + "]") ||
			item.summary.startsWith("[save-work " + document.id + "]"));
	const prior = old.find(owns);
	const decisions = old.filter((item) => !owns(item));
	if (document.status === "decided" && (prior || action === "add" || status === "decided")) {
		let id = prior?.id ?? "D" + document.sequence;
		for (let n = 1; decisions.some((item) => item.nodeId === phaseId && item.id === id); n++) id = "D" + n;
		const updated = {
			id,
			nodeId: phaseId,
			summary: ("[Discuss " + document.id + "] " + document.summary).slice(0, 800),
			refs: [document.path],
		};
		decisions.splice(
			prior ? old.indexOf(prior) : decisions.length,
			0,
			prior && status === undefined && payload.summary === undefined ? prior : updated,
		);
	}
	nextState = {
		...nextState,
		currentSynthesis: { ...nextState.currentSynthesis, activeDecisions: decisions },
	};
	nextState = withUpdatedAt(nextState, now);
	const validation = validatePgStateV1(nextState);
	if (!validation.ok) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "discuss candidate failed state validation", {
			errors: validation.errors,
		});
	}
	const previewDigest = computeDigest({
		op: action === "add" ? "discuss.add" : "discuss.append",
		baseStateHash: loaded.stateHash,
		phaseId,
		discussionId: document.id,
		title: document.title,
		summary: document.summary,
		status: document.status,
		body: payload.body ?? null,
		refs: payload.refs ?? null,
		existingHash,
	});
	return {
		previewDigest,
		baseStateHash: loaded.stateHash,
		summary:
			action === "add"
				? `create formal discussion ${document.id} for phase ${phaseId}: ${document.title}`
				: `update formal discussion ${document.id} (${document.status}) for phase ${phaseId}`,
		phaseId,
		discussionId: document.id,
		path: relativePath,
		status: document.status,
		content: document.content,
		existingHash,
		upcomingState: nextState,
		fileWrites: [{ relativePath, content: document.content }],
		...(createDirs === undefined ? {} : { createDirs }),
	};
}

function prepareDiscuss(payload: Record<string, unknown>, projectRoot: string, clock: ClockPort): PreparedApply {
	const action = payload.action as FormalDiscussAction;
	const built = buildFormalDiscuss(action, payload, projectRoot, clock);
	const paths = resolveStoragePaths(projectRoot);
	const preview = {
		previewDigest: built.previewDigest,
		baseStateHash: built.baseStateHash,
		summary: built.summary,
		upcomingState: built.upcomingState,
		fileWrites: built.fileWrites,
		...(built.createDirs === undefined ? {} : { createDirs: built.createDirs }),
	};
	return {
		preview: {
			previewDigest: built.previewDigest,
			baseStateHash: built.baseStateHash,
			summary: built.summary,
		},
		apply: async (confirm, actor) => {
			if (confirm.baseStateHash !== built.baseStateHash || confirm.previewDigest !== built.previewDigest) {
				throw new WorkflowOperationError("CONFLICT", "discuss confirmation does not match current preview");
			}
			const result = await finishApplyWithState({
				paths,
				clock,
				preview,
				actor,
				op: action === "add" ? "discuss.add" : "discuss.append",
				baseStateHash: built.baseStateHash,
				recheckPreview: () => {
					const fresh = buildFormalDiscuss(action, payload, projectRoot, clock);
					return { previewDigest: fresh.previewDigest, baseStateHash: fresh.baseStateHash };
				},
				syncDocs: { createDocs: true },
			});
			if (!result.ok) return result;
			return okCommitted({
				stateHash: result.data.stateHash,
				action,
				phaseId: built.phaseId,
				discussionId: built.discussionId,
				path: built.path,
				status: built.status,
				changed: result.data.changed,
				...(result.data.backupRef ? { backupRef: result.data.backupRef } : {}),
			});
		},
	};
}

function prepareApply(validated: ValidatedApplyInput, config: ResolvedWorkflowConfig, clock: ClockPort): PreparedApply {
	const projectRoot = requireProjectRoot(config);
	const { op, payload } = validated;
	switch (op) {
		case "init":
			return prepareInit(payload, projectRoot, config.workspaceRoot, clock);
		case "plan":
			return preparePlan(payload, projectRoot, clock);
		case "advance":
			return prepareAdvance(payload, projectRoot, clock);
		case "save":
			return prepareSave(payload, projectRoot, clock);
		case "record":
			return prepareRecord(payload, projectRoot, clock);
		case "discuss":
			return prepareDiscuss(payload, projectRoot, clock);
		case "close":
			return prepareClose(payload, projectRoot, clock);
		case "archive":
			return prepareArchive(payload, projectRoot, clock);
		default:
			throw new WorkflowOperationError("INVALID_INPUT", `unsupported apply op: ${String(op)}`);
	}
}

function confirmationMessage(
	rawInput: unknown,
	validated: ValidatedApplyInput,
	config: ResolvedWorkflowConfig,
	prepared: PreparedApply,
) {
	const op = validated.op;
	const digest = inputDigest(rawInput);
	return [
		prepared.preview.summary,
		`Project: ${config.projectRoot}`,
		`Proposed input: ${JSON.stringify(validated.payload)}`,
		...(prepared.confirmExtra ? [prepared.confirmExtra] : []),
		`Op: workflow_apply ${op}`,
		`Input digest: ${digest}`,
		`Preview digest: ${prepared.preview.previewDigest}`,
		`Base state hash: ${prepared.preview.baseStateHash ?? "(none)"}`,
		"Single explicit confirmation; cancel/deny writes nothing.",
	].join("\n");
}

export async function previewSshAuthorization(rawInput: unknown, ctx: WorkflowHostContext) {
	const checked = validateApplyToolInput(rawInput);
	if (!checked.ok || checked.value.op !== "connector" || checked.value.payload.connector !== "ssh" || !ctx.loaded.ok)
		throw new WorkflowOperationError("INVALID_INPUT", "Expected SSH action");
	const config = ctx.loaded.value;
	const prepared = await prepareAnyApply(checked.value, config, { now: () => new Date().toISOString() }, ctx);
	return { body: confirmationMessage(rawInput, checked.value, config, prepared), overview: prepared.confirmOverview };
}
async function prepareAnyApply(
	validated: ValidatedApplyInput,
	config: ResolvedWorkflowConfig,
	clock: ClockPort,
	ctx: WorkflowHostContext,
): Promise<PreparedApply> {
	const extended = await executeExtendedApply({
		...makeHostOpInput(config, clock, ctx, validated.payload),
		op: validated.op,
	});
	if (extended !== null) return extended;
	return prepareApply(validated, config, clock);
}

export async function executeWorkflowReadTool(rawInput: unknown, ctx: WorkflowHostContext): Promise<Envelope> {
	if (isPlainObject(rawInput) && rawInput.op === "save_work_snapshot") {
		if (
			Object.keys(rawInput).some((key) => !["op", "source", "offset"].includes(key)) ||
			(rawInput.source !== undefined && typeof rawInput.source !== "string") ||
			(rawInput.offset !== undefined &&
				(!Number.isSafeInteger(rawInput.offset) || Number(rawInput.offset) < 0 || !rawInput.source))
		) {
			return errorEnvelope("save_work_snapshot", "INVALID_INPUT", "Invalid snapshot source or offset");
		}
		if (!ctx.loaded.ok) return errorEnvelope("save_work_snapshot", ctx.loaded.code, ctx.loaded.message);
		if (typeof ctx.saveWorkSnapshot !== "function") {
			return errorEnvelope(
				"save_work_snapshot",
				"UNAVAILABLE",
				"Save Work snapshot collector is unavailable in this host",
			);
		}
		try {
			const snapshot = await ctx.saveWorkSnapshot(
				ctx.loaded.value.projectRoot,
				typeof rawInput.source === "string"
					? { source: rawInput.source, offset: Number(rawInput.offset ?? 0) }
					: undefined,
			);
			return okEnvelope("save_work_snapshot", snapshot);
		} catch (error) {
			return errorEnvelope(
				"save_work_snapshot",
				"HOST_ERROR",
				error instanceof Error ? error.message : String(error),
			);
		}
	}
	if (
		isPlainObject(rawInput) &&
		typeof rawInput.op === "string" &&
		(Object.hasOwn(FLAT_READ_FIELDS, rawInput.op) || (rawInput.op === "resume" && Object.hasOwn(rawInput, "phase")))
	) {
		const { op } = rawInput;
		if (!ctx.loaded.ok) return errorEnvelope(op, ctx.loaded.code, ctx.loaded.message);
		try {
			return envelopeFromResult(op, flatRead(rawInput, ctx.loaded.value, ctx.clock ?? createDefaultClock()), false);
		} catch (e) {
			return e instanceof WorkflowOperationError
				? errorEnvelope(op, e.code, e.message, {
						...(e.details !== undefined ? { details: e.details } : {}),
					})
				: errorEnvelope(op, "HOST_ERROR", "Could not read the requested local workflow data");
		}
	}
	const validated = validateReadToolInput(rawInput);
	if (!validated.ok) return errorEnvelope("workflow_read", validated.code, validated.message);
	const { op, payload } = validated.value;
	const loaded = ctx.loaded;
	if (!loaded.ok) return errorEnvelope(op, loaded.code, loaded.message);
	const config = loaded.value;
	const clock = ctx.clock ?? createDefaultClock();
	try {
		const extendedRead = await dispatchExtendedRead(op, makeHostOpInput(config, clock, ctx, payload));
		if (extendedRead !== null) return envelopeFromResult(op, extendedRead, false);
		if (op === "resume") {
			const projectRoot = requireProjectRoot(config);
			const res = previewResume(
				{ projectRoot, ...(typeof payload.phaseId === "string" ? { phaseId: payload.phaseId } : {}) },
				{ clock },
			);
			return envelopeFromResult(op, res, false);
		}
		if (op === "health") {
			const projectRoot = requireProjectRoot(config);
			const res = previewHealth(
				{
					projectRoot,
					...(typeof payload.scope === "string" ? { scope: payload.scope as "project" | "phase" } : {}),
					...(typeof payload.phaseId === "string" ? { phaseId: payload.phaseId } : {}),
					...(typeof payload.includeInfo === "boolean" ? { includeInfo: payload.includeInfo } : {}),
					...(ctx.workspaceStatus ? { workspaceStatus: ctx.workspaceStatus } : {}),
					computeDirs: config.computeDirs,
				},
				{ clock },
			);
			return envelopeFromResult(op, res, false);
		}
		if (op === "review") {
			const projectRoot = requireProjectRoot(config);
			if (payload.kind !== undefined) {
				if (typeof payload.kind !== "string" || !(REVIEW_KINDS as readonly string[]).includes(payload.kind)) {
					return errorEnvelope(op, "INVALID_INPUT", `review.kind must be one of ${REVIEW_KINDS.join("|")}`);
				}
			}
			const res = previewReview(
				{
					projectRoot,
					phaseId: String(payload.phaseId),
					...(typeof payload.kind === "string" ? { kind: payload.kind as never } : {}),
				},
				{ clock },
			);
			return envelopeFromResult(op, res, false);
		}
		// inspect
		const target = String(payload.target);
		if (target === "logic-memory") {
			const resolved = resolveConfiguredComputeDir(config, payload.computeDir);
			if (!resolved.ok) return errorEnvelope(op, resolved.code, resolved.message);
			const res = previewInspect(
				{
					projectRoot: config.projectRoot ?? "",
					target: "logic-memory",
					computeDir: resolved.id,
					computeDirPath: resolved.path,
				},
				{ clock },
			);
			return envelopeFromResult(op, res, false);
		}
		const projectRoot = requireProjectRoot(config);
		if (isExtendedInspectTarget(target)) {
			const extendedInspect = await dispatchExtendedRead("inspect", makeHostOpInput(config, clock, ctx, payload));
			if (extendedInspect !== null) return envelopeFromResult(op, extendedInspect, false);
		}
		const res = previewInspect(
			{
				projectRoot,
				target: target as never,
				...(typeof payload.phaseId === "string" ? { phaseId: payload.phaseId } : {}),
				...(typeof payload.planId === "string" ? { planId: payload.planId } : {}),
				...(typeof payload.recordId === "string" ? { recordId: payload.recordId } : {}),
				...(typeof payload.recordKind === "string" ? { recordKind: payload.recordKind } : {}),
				...(typeof payload.packageId === "string" ? { packageId: payload.packageId } : {}),
				...(typeof payload.action === "string" ? { action: payload.action as "list" | "show" | "verify" } : {}),
				...(typeof payload.query === "string" ? { query: payload.query } : {}),
				...(typeof payload.currentOnly === "boolean" ? { currentOnly: payload.currentOnly } : {}),
				...(typeof payload.includeArchived === "boolean" ? { includeArchived: payload.includeArchived } : {}),
				...(typeof payload.computeDir === "string" ? { computeDir: payload.computeDir } : {}),
				...(typeof payload.guide === "string" ? { guide: payload.guide } : {}),
				...(typeof payload.limit === "number" ? { limit: payload.limit } : {}),
			},
			{ clock },
		);
		return envelopeFromResult(op, res, false);
	} catch (error) {
		if (error instanceof WorkflowOperationError)
			return errorEnvelope(op, error.code, error.message, {
				...(error.details !== undefined ? { details: error.details } : {}),
			});
		return errorEnvelope(op, "HOST_ERROR", error instanceof Error ? error.message : String(error));
	}
}

function saveGitScope(
	projectRoot: string,
	workspaceRoot: string,
	payload: Record<string, unknown>,
	resultData: unknown,
): { files: string[]; message: string } {
	const written =
		resultData && typeof resultData === "object" && !Array.isArray(resultData)
			? ((resultData as { writtenPaths?: unknown }).writtenPaths ?? [])
			: [];
	const touched = Array.isArray(written) ? written.filter((item): item is string => typeof item === "string") : [];
	const explicit =
		Array.isArray(payload.files) && payload.files.every((item) => typeof item === "string")
			? (payload.files as string[])
			: [];
	const hasRecords = Array.isArray(payload.records) && payload.records.length > 0;
	const repoRoot = findGitRepoRoot(projectRoot);
	const files: string[] = [];
	const seen = new Set<string>();
	let overflow = false;
	const add = (file: string) => {
		if (seen.has(file)) return;
		if (files.length >= 256) {
			overflow = true;
			return;
		}
		seen.add(file);
		files.push(file);
	};
	for (const file of touched) if (existsSync(`${projectRoot}/${file}`)) add(file);
	for (const file of explicit) add(file);
	// Include the generated roadmap at the first save only. Never sweep a dirty
	// tracked roadmap or unrelated documents into an unchanged receipt retry.
	if (touched.length && localGitStatus(projectRoot, ["ROADMAP.md"]).output?.startsWith("?? ")) add("ROADMAP.md");
	const contextSummary =
		typeof payload.contextEntry === "object" && payload.contextEntry !== null
			? String((payload.contextEntry as { summary?: unknown }).summary ?? "")
			: "";
	const fallback = hasRecords
		? `save records (${(payload.records as unknown[]).length})`
		: contextSummary.trim() || "workflow save";
	const requestedMessage = typeof payload.message === "string" ? payload.message.trim() : "";
	const message = (requestedMessage || `save-work: ${fallback}`).replace(/\s+/g, " ").slice(0, 4000);
	if (overflow) {
		return {
			files,
			message,
			scopeError: "Save Work Git scope exceeds 256 files; commit was not attempted",
		} as { files: string[]; message: string };
	}
	if (repoRoot && repoRoot !== projectRoot && repoRoot !== workspaceRoot) {
		return {
			files,
			message,
			scopeError: `Git repository ${repoRoot} is outside the configured workspace root ${workspaceRoot}; commit was not attempted`,
		} as { files: string[]; message: string };
	}
	return { files, message };
}

export async function executeWorkflowApplyTool(
	toolCallId: string,
	rawInput: unknown,
	ctx: WorkflowHostContext,
	runtime: WorkflowHostRuntime,
): Promise<Envelope> {
	if (isPlainObject(rawInput) && typeof rawInput.op === "string" && Object.hasOwn(FLAT_APPLY_FIELDS, rawInput.op)) {
		const { op } = rawInput;
		const loaded = ctx.loaded;
		if (!loaded.ok) return errorEnvelope(op, loaded.code, loaded.message, { write: true });
		let expanded: ReturnType<typeof expandChange>;
		try {
			expanded = expandChange(rawInput, loaded.value);
		} catch (e) {
			return e instanceof WorkflowOperationError
				? errorEnvelope(op, e.code, e.message, { write: true })
				: errorEnvelope(op, "INVALID_INPUT", "Unable to prepare this local change", { write: true });
		}
		const expected = inputDigest(expanded);
		const result = await executeWorkflowApplyTool(
			toolCallId,
			expanded,
			{
				...ctx,
				active() {
					try {
						return !!ctx.active?.() && expected === inputDigest(expandChange(rawInput, loaded.value));
					} catch {
						return false;
					}
				},
			},
			runtime,
		);
		return { ...result, op };
	}
	const validated = validateApplyToolInput(rawInput);
	if (!validated.ok) return errorEnvelope("workflow_apply", validated.code, validated.message, { write: true });
	const { op } = validated.value;
	if (
		!LOCAL_OPS.some((name) => name === op) ||
		(LOCAL_ACTIONS[op] && !LOCAL_ACTIONS[op].includes(String(validated.value.payload.action)))
	)
		return errorEnvelope(op, "DISABLED", "This operation is disabled in the local host", { write: true });
	const loaded = ctx.loaded;
	if (!loaded.ok) return errorEnvelope(op, loaded.code, loaded.message, { write: true });
	const config = loaded.value;
	if (typeof toolCallId !== "string" || toolCallId.length === 0) {
		return errorEnvelope(op, "INVALID_INPUT", "toolCallId is required", { write: true });
	}
	const replayKey = `${ctx.sessionId}:${toolCallId}`;
	if (runtime.usedToolCalls.has(replayKey)) {
		return errorEnvelope(
			op,
			"REPLAY_REJECTED",
			"toolCallId/session already consumed; replay rejected with zero writes",
			{ write: true },
		);
	}
	runtime.usedToolCalls.add(replayKey);
	const now = new Date().toISOString();
	const clock = ctx.clock ?? { now: () => now };
	let prepared: PreparedApply;
	try {
		prepared = await prepareAnyApply(validated.value, config, clock, ctx);
	} catch (error) {
		if (error instanceof WorkflowOperationError)
			return errorEnvelope(op, error.code, error.message, {
				write: true,
				...(error.details !== undefined ? { details: error.details } : {}),
			});
		return errorEnvelope(op, "HOST_ERROR", error instanceof Error ? error.message : String(error), { write: true });
	}
	if (typeof ctx.confirm !== "function") {
		return errorEnvelope(
			op,
			"UI_UNAVAILABLE",
			"confirmation UI unavailable; write refused fail-closed (zero writes)",
			{ write: true },
		);
	}
	const digest = inputDigest(rawInput);
	const message = confirmationMessage(rawInput, validated.value, config, prepared);
	let confirmed = false;
	const skipAllowed = canSkipWorkflowApplyConfirmation(prepared, op, validated.value.payload);
	if (skipAllowed) {
		if (!ctx.active?.())
			return errorEnvelope(op, "CONFLICT", "Project, session or authorization changed", { write: true });
		if (ctx.confirmSkipped && !ctx.confirmSkipped())
			return errorEnvelope(op, "CONFLICT", "Project, session or authorization changed", { write: true });
		confirmed = true;
	} else {
		try {
			confirmed =
				(await ctx.confirm(
					`Workflow ${op}`,
					message,
					op === "save" ||
						op === "close" ||
						(op === "connector" && validated.value.payload.connector === "overleaf")
						? prepared.confirmOverview
						: undefined,
				)) === true;
		} catch (error) {
			return errorEnvelope(
				op,
				"UI_ERROR",
				`confirmation UI failed: ${error instanceof Error ? error.message : String(error)}`,
				{ write: true },
			);
		}
		if (!ctx.active?.())
			return errorEnvelope(op, "CONFLICT", "Project, session or authorization changed", { write: true });
		if (!confirmed) {
			return errorEnvelope(op, "USER_CANCELLED", "user did not confirm; zero writes", { write: true });
		}
	}
	// Re-preview after confirmation; any state/file/input drift fails closed.
	let recheck: PreparedApply;
	try {
		recheck = await prepareAnyApply(validated.value, config, clock, ctx);
	} catch (error) {
		if (error instanceof WorkflowOperationError) {
			if (op === "record" && error.code === "INVALID_INPUT") {
				return errorEnvelope(
					op,
					"CONFLICT",
					`record evidence/input changed after confirmation; re-preview required (zero writes): ${error.message}`,
					{ write: true },
				);
			}
			return errorEnvelope(op, error.code, error.message, {
				write: true,
				...(error.details !== undefined ? { details: error.details } : {}),
			});
		}
		return errorEnvelope(op, "CONFLICT", error instanceof Error ? error.message : String(error), { write: true });
	}
	const recheckSkipAllowed = canSkipWorkflowApplyConfirmation(recheck, op, validated.value.payload);
	if (
		recheck.confirmExtra !== prepared.confirmExtra ||
		recheck.preview.previewDigest !== prepared.preview.previewDigest ||
		recheck.preview.baseStateHash !== prepared.preview.baseStateHash ||
		prepared.skipConfirm !== recheck.skipConfirm ||
		prepared.confirmRequirement !== recheck.confirmRequirement ||
		skipAllowed !== recheckSkipAllowed
	) {
		return errorEnvelope(
			op,
			"CONFLICT",
			"state/files changed after confirmation; preview digest mismatch (zero writes)",
			{ write: true },
		);
	}
	let result: WorkflowResult<unknown>;
	try {
		if (!ctx.active?.()) return errorEnvelope(op, "CONFLICT", "Stale confirmation", { write: true });
		result = await recheck.apply(
			{ previewDigest: recheck.preview.previewDigest, baseStateHash: recheck.preview.baseStateHash },
			{ kind: "user", source: "host" },
		);
	} catch (error) {
		if (error instanceof WorkflowOperationError) {
			return errorEnvelope(op, error.code, error.message, {
				write: true,
				outcome: error.code === "IO_FAILED" ? "unknown" : "not_committed",
				...(error.details !== undefined ? { details: error.details } : {}),
			});
		}
		return errorEnvelope(
			op,
			"UNKNOWN_RESULT",
			`apply failed after confirmation; inspect state before retrying: ${error instanceof Error ? error.message : String(error)}`,
			{
				write: true,
				outcome: "unknown",
			},
		);
	}
	if (result.ok && op === "save" && config.projectRoot) {
		const projectRoot = config.projectRoot;
		const payload = validated.value.payload;
		const scope = saveGitScope(projectRoot, config.workspaceRoot, payload, result.data);
		const scopeError = (scope as { scopeError?: string }).scopeError;
		const retry =
			(result.data as { changed?: boolean }).changed === false && runtime.pendingSave?.digest === digest
				? runtime.pendingSave
				: undefined;
		const files = retry?.files ?? scope.files;
		const mixed = files.filter((file) => recheck.dirtyBeforeSave?.includes(file));
		const fingerprint = () =>
			inputDigest(
				files.map((file) => {
					const path = `${projectRoot}/${file}`;
					if (!existsSync(path)) return [file, null];
					const stat = lstatSync(path);
					return [file, stat.ino, stat.size, stat.ctimeMs];
				}),
			);
		const git = scopeError
			? { ok: false, committed: false, reason: "repository-boundary", error: scopeError }
			: mixed.length || (retry && retry.fingerprint !== fingerprint())
				? {
						ok: false,
						committed: false,
						reason: "scope-changed",
						error: `Review existing or changed files before committing: ${(mixed.length ? mixed : files).join(", ")}`,
					}
				: files.length === 0
					? { ok: true, committed: false, reason: "no-changes" }
					: commitLocalGitScope(projectRoot, files, scope.message);
		if (git.ok) runtime.pendingSave = undefined;
		else if (git.reason === "locked" || git.reason === "conflict") {
			runtime.pendingSave = { digest, files, fingerprint: fingerprint() };
		}
		if (result.data && typeof result.data === "object" && !Array.isArray(result.data)) {
			result = {
				...result,
				data: { ...(result.data as Record<string, unknown>), git },
			} as typeof result;
		}
	}
	return envelopeFromResult(op, result, true, recheck.transform);
}
