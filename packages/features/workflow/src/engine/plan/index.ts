// Unified phase PLAN module (P0 minimal core).
// Plan identity: phases/<phaseId>-<slug>/<phaseId>-<MM>-PLAN.md
// Free-form content (no mandatory template). Draft -> approved requires an
// explicit host user confirmation; AI actors cannot approve.

import { createHash } from "node:crypto";
import { join } from "node:path";
import {
	type ClockPort,
	type ConfirmBinding,
	type WorkflowActor,
	WorkflowOperationError,
	type WorkflowResult,
} from "../contracts/ports.ts";
import { type Artifact, NODE_KINDS, type NodeKind, type PgStateV1, type WorkflowNode } from "../contracts/state.ts";
import { existsSync, readdirSync, readFileSync } from "../files.ts";

import { type FileWriteSpec, finishApplyWithState, type PreviewBase } from "../op-helpers.ts";

import {
	findNode,
	findPhaseDirectory,
	planRelativePathFor,
	resolveCurrentPlan,
	validatePhaseId,
	validateSlug,
} from "../phase/index.ts";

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

import { deliveryPreview } from "./criteria.ts";

export const PLAN_MAX_CHARS = 200_000;

const PHASE_PLAN_WRITABLE_STATUSES = new Set(["planned", "active", "blocked"]);

export type PlanAction = "draft" | "approve";

export interface PlanPhaseInput {
	readonly slug: string;
	readonly title: string;
	readonly kind?: NodeKind;
}

export interface PlanInput {
	readonly projectRoot: string;
	readonly phaseId: string;
	readonly action?: PlanAction;
	readonly targetPlanState?: "draft" | "approved";
	readonly planId?: string;
	readonly content?: string;
	readonly phase?: PlanPhaseInput;
}

export interface PlanPreview extends PreviewBase {
	readonly phaseId: string;
	readonly action: PlanAction;
	readonly planId: string;
	readonly relativePath: string;
	readonly previousPlanState: WorkflowNode["keyInfo"]["planState"] | null;
	readonly previousPlanId: string | null;
	readonly nextPlanState: WorkflowNode["keyInfo"]["planState"];
	readonly changed: boolean;
	readonly existingContentHash: string | null;
	readonly phaseCreated: boolean;
	readonly upcomingState: PgStateV1;
	readonly fileWrites: readonly FileWriteSpec[];
	readonly createDirs?: readonly string[];
}

export interface PlanApplyResult {
	readonly phaseId: string;
	readonly planId: string;
	readonly planState: WorkflowNode["keyInfo"]["planState"];
	readonly planPath: string;
	readonly phaseCreated: boolean;
	readonly stateHash: string;
	readonly changed: boolean;
	readonly backupRef?: string;
}

export interface PlanReadResult {
	readonly phaseId: string;
	readonly planId: string | null;
	readonly planState: WorkflowNode["keyInfo"]["planState"];
	readonly relativePath: string | null;
	readonly exists: boolean;
	readonly content: string | null;
	readonly summary: string | null;
}

function hashText(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function normalizeContent(value: unknown): string {
	if (typeof value !== "string") throw new WorkflowOperationError("INVALID_INPUT", "plan content must be a string");
	if (value.includes("\u0000")) throw new WorkflowOperationError("INVALID_INPUT", "plan content contains NUL");
	if (value.trim().length === 0) throw new WorkflowOperationError("INVALID_INPUT", "plan content must be non-empty");
	if (value.length > PLAN_MAX_CHARS) {
		throw new WorkflowOperationError("INVALID_INPUT", `plan content exceeds ${PLAN_MAX_CHARS} chars`);
	}
	return value;
}

function withPlanArtifact(node: WorkflowNode, relativePath: string, planId: string): readonly Artifact[] {
	const existing = node.artifacts.filter((item) => item.kind !== "plan" && item.path !== relativePath);
	return [...existing, { kind: "plan", path: relativePath, label: `${planId} PLAN` }];
}

function buildPlanState(
	state: PgStateV1,
	node: WorkflowNode,
	planId: string,
	relativePath: string,
	now: string,
	isNew: boolean,
	approve: boolean,
): PgStateV1 {
	const updated: WorkflowNode = {
		...node,
		keyInfo: { ...node.keyInfo, planState: approve ? "approved" : "draft", currentPlan: planId },
		artifacts: withPlanArtifact(node, relativePath, planId),
	};
	const nodes = isNew
		? [...state.workflow.nodes, updated]
		: state.workflow.nodes.map((item) => (item.id === node.id ? updated : item));
	const withNode: PgStateV1 = {
		...state,
		workflow: {
			...state.workflow,
			nodes,
		},
	};
	return withUpdatedAt(
		appendRecentActivity(
			withNode,
			{
				nodeId: node.id,
				kind: "plan",
				summary: approve ? `plan ${planId} approved by user` : `plan draft ${planId} saved`,
				ref: relativePath,
			},
			now,
		),
		now,
	);
}

function buildApproveState(state: PgStateV1, node: WorkflowNode, now: string): PgStateV1 {
	const updated: WorkflowNode = {
		...node,
		keyInfo: { ...node.keyInfo, planState: "approved" },
	};
	const withNode: PgStateV1 = {
		...state,
		workflow: {
			...state.workflow,
			nodes: state.workflow.nodes.map((item) => (item.id === node.id ? updated : item)),
		},
	};
	return withUpdatedAt(
		appendRecentActivity(
			withNode,
			{ nodeId: node.id, kind: "plan", summary: `plan ${node.keyInfo.currentPlan} approved by user` },
			now,
		),
		now,
	);
}

function validateStateOrThrow(state: PgStateV1): void {
	const validation = validatePgStateV1(state);
	if (!validation.ok) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "plan candidate failed validation", {
			errors: validation.errors,
		});
	}
}

function resolveAction(input: PlanInput): PlanAction {
	const action =
		input.action ??
		(input.targetPlanState === "approved" ? "approve" : input.targetPlanState === "draft" ? "draft" : undefined);
	if (action !== "draft" && action !== "approve") {
		throw new WorkflowOperationError("INVALID_INPUT", "plan action/targetPlanState must be draft or approved");
	}
	return action;
}

function approvalReceipt(
	phaseId: string,
	planId: string,
	relativePath: string,
	existingHash: string,
	now: string,
): FileWriteSpec {
	// Approval receipt binds the approved PLAN bytes so later start/run-plan
	// execution cannot silently run a PLAN edited after approval. It lives in
	// hidden state/.workflow metadata (not project state / not a second state).
	const receiptRelativePath = `state/.workflow/plan-approvals/${phaseId}.json`;
	const receiptContent = `${JSON.stringify(
		{
			schemaVersion: "pg-plan-approval-1",
			phaseId,
			planId,
			planPath: relativePath,
			planHash: existingHash,
			approvedAt: now,
			approvedBy: "user",
		},
		null,
		2,
	)}\n`;
	return { relativePath: receiptRelativePath, content: receiptContent };
}

function buildPreview(input: PlanInput, paths: StoragePaths, clock: ClockPort): PlanPreview {
	const loaded = loadStateOrThrow(paths);
	const action = resolveAction(input);
	validatePhaseId(input.phaseId);
	const phaseId = input.phaseId;
	const existingNode = findNode(loaded.state, phaseId);
	const baseStateHash = loaded.stateHash;
	const now = clock.now();
	// Approve new text in one confirmed transaction only when no existing
	// plan is selected. Existing drafts still require exact byte equality.
	const submit =
		action === "approve" &&
		input.content !== undefined &&
		(!existingNode || (existingNode.keyInfo.planState === "none" && existingNode.keyInfo.currentPlan === null));
	if (action === "draft" || submit) {
		if (existingNode && input.phase !== undefined) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`phase ${phaseId} already exists; cannot pass phase creation fields`,
			);
		}
		if (!existingNode && input.phase === undefined) {
			throw new WorkflowOperationError(
				"NOT_FOUND",
				`phase not found: ${phaseId} (provide phase {slug,title} to create it with the plan)`,
			);
		}
		if (existingNode && !PHASE_PLAN_WRITABLE_STATUSES.has(existingNode.status)) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`phase ${phaseId} status ${existingNode.status} cannot create/modify a PLAN (archived/in_review/accepted phases are read-only; use advance reopen/reset or archive restore)`,
				{ status: existingNode.status },
			);
		}
		const content = normalizeContent(input.content);
		let phaseCreated = false;
		let node: WorkflowNode;
		let phaseDirRelative: string;
		let createDirs: string[] | undefined;
		if (!existingNode) {
			const phaseInput = input.phase as PlanPhaseInput;
			if (typeof phaseInput.slug !== "string" || phaseInput.slug.trim().length === 0) {
				throw new WorkflowOperationError("INVALID_INPUT", "phase.slug is required when creating a phase");
			}
			const slug = phaseInput.slug.trim();
			validateSlug(slug);
			const kind: NodeKind = phaseInput.kind ?? "general";
			if (!(NODE_KINDS as readonly string[]).includes(kind)) {
				throw new WorkflowOperationError("INVALID_INPUT", `phase.kind must be one of ${NODE_KINDS.join("|")}`);
			}
			const title =
				typeof phaseInput.title === "string" && phaseInput.title.trim().length > 0
					? phaseInput.title.trim()
					: input.phaseId;
			if (title.length > 160) throw new WorkflowOperationError("INVALID_INPUT", "phase.title exceeds 160 chars");
			if (findPhaseDirectory(paths, phaseId)) {
				throw new WorkflowOperationError("CONFLICT", `phase directory already exists for phase ${phaseId}`);
			}
			phaseDirRelative = `phases/${phaseId}-${slug}`;
			if (existsSync(join(paths.projectRoot, ...phaseDirRelative.split("/")))) {
				throw new WorkflowOperationError("CONFLICT", `phase directory already exists: ${phaseDirRelative}`);
			}
			node = {
				id: phaseId,
				kind,
				status: "planned",
				title,
				oneLine: title.slice(0, 400),
				keyInfo: { planState: "none", currentPlan: null },
				artifacts: [],
				evidenceRefs: [],
				results: [],
				aiUnderstanding: {
					summary: `Phase ${phaseId} created with ${submit ? "approved plan" : "plan draft"}.`,
					updatedAt: now,
				},
			};
			phaseCreated = true;
			createDirs = [phaseDirRelative];
		} else {
			node = existingNode;
			const phaseDir = findPhaseDirectory(paths, phaseId);
			if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${phaseId}`);
			phaseDirRelative = phaseDir.relativePath;
		}
		let planId: string;
		let nextSequence = 0;
		const trackSequence = (id: string | null | undefined) => {
			if (!id) return;
			const match = /-(\d{2})$/.exec(id);
			if (match) nextSequence = Math.max(nextSequence, Number(match[1]));
		};
		trackSequence(node.keyInfo.currentPlan);
		for (const artifact of node.artifacts) {
			if (artifact.kind !== "plan") continue;
			const match = new RegExp(`^phases/[^/]+/${phaseId}-(\\d{2})-PLAN\\.md$`).exec(artifact.path);
			if (match) nextSequence = Math.max(nextSequence, Number(match[1]));
		}
		if (!phaseCreated) {
			const dir = findPhaseDirectory(paths, phaseId);
			if (dir) {
				for (const name of readdirSync(dir.absolutePath)) {
					const match = new RegExp(`^${phaseId.replace(/\./g, "\\.")}-(\\d{2})-PLAN\\.md$`).exec(name);
					if (match) nextSequence = Math.max(nextSequence, Number(match[1]));
				}
			}
		}
		const nextId = `${phaseId}-${String(Math.max(1, nextSequence + 1)).padStart(2, "0")}`;
		if (input.planId !== undefined) {
			if (typeof input.planId !== "string" || !input.planId.startsWith(`${phaseId}-`)) {
				throw new WorkflowOperationError("INVALID_INPUT", `planId must start with ${phaseId}-`);
			}
			planId = input.planId;
			const isCurrentDraft =
				!phaseCreated && node.keyInfo.planState === "draft" && planId === node.keyInfo.currentPlan;
			const isNextVersion =
				!phaseCreated &&
				planId === nextId &&
				(node.keyInfo.planState === "none" ||
					node.keyInfo.planState === "done" ||
					node.keyInfo.planState === "draft");
			if (phaseCreated) {
				if (planId !== `${phaseId}-01`) {
					throw new WorkflowOperationError("INVALID_INPUT", "new phase requires initial planId <phaseId>-01");
				}
			} else if (!isCurrentDraft && !isNextVersion) {
				throw new WorkflowOperationError(
					"CONFLICT",
					`planId ${planId} is not the current draft or the next plan version ${nextId}`,
					{ currentPlan: node.keyInfo.currentPlan, planState: node.keyInfo.planState, nextPlanId: nextId },
				);
			}
		} else if (phaseCreated || node.keyInfo.currentPlan === null) {
			planId = nextId;
		} else if (node.keyInfo.planState === "draft") {
			planId = node.keyInfo.currentPlan;
		} else if (node.keyInfo.planState === "done" || node.keyInfo.planState === "none") {
			planId = nextId;
		} else {
			throw new WorkflowOperationError(
				"CONFLICT",
				`phase ${phaseId} plan is ${node.keyInfo.planState}; reset/reopen before drafting a new plan`,
				{ planState: node.keyInfo.planState },
			);
		}
		if (!/^[0-9]+(?:\.[0-9]+)?-(?:0[1-9]|[1-9][0-9])$/.test(planId)) {
			throw new WorkflowOperationError("INVALID_INPUT", `invalid planId: ${planId}`);
		}
		const relativePath = `${phaseDirRelative}/${planId}-PLAN.md`;
		const existingContent = readProjectFile(paths, relativePath);
		if (existingContent !== null && existingContent !== content && input.planId === undefined)
			throw new WorkflowOperationError(
				"CONFLICT",
				"Existing draft: identify the planId explicitly to revise it, or choose the next id " +
					nextId +
					" to keep both originals",
			);
		const updatingCurrentDraft =
			!phaseCreated && node.keyInfo.planState === "draft" && planId === node.keyInfo.currentPlan;
		if (existingContent !== null && !updatingCurrentDraft) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`PLAN file already exists for non-current plan ${planId}: ${relativePath}`,
			);
		}
		const previousHash = existingContent !== null ? `sha256:${hashText(existingContent)}` : null;
		const changed = existingContent !== content || phaseCreated;
		const previewDigest = computeDigest({
			op: submit ? "plan.submit" : "plan.draft",
			phaseId,
			planId,
			baseStateHash,
			contentHash: hashText(content),
			existingHash: previousHash,
			phaseCreated,
			phase: input.phase ?? null,
		});
		const upcomingState = buildPlanState(loaded.state, node, planId, relativePath, now, phaseCreated, submit);
		validateStateOrThrow(upcomingState);
		return {
			phaseId,
			action,
			planId,
			relativePath,
			previousPlanState: existingNode?.keyInfo.planState ?? null,
			previousPlanId: existingNode?.keyInfo.currentPlan ?? null,
			nextPlanState: submit ? "approved" : "draft",
			changed,
			previewDigest,
			baseStateHash,
			summary: submit
				? `${phaseCreated ? "新建阶段并" : ""}保存并批准计划 ${planId} · ${relativePath}。本次不执行或验收。\n${content}` +
					deliveryPreview(content)
				: `${phaseCreated ? "create phase + " : previousHash ? "update" : "create"} plan ${planId} for phase ${phaseId} (${content.length} chars)` +
					deliveryPreview(content, true),
			existingContentHash: previousHash,
			phaseCreated,
			upcomingState,
			fileWrites: [
				{ relativePath, content },
				...(submit ? [approvalReceipt(phaseId, planId, relativePath, `sha256:${hashText(content)}`, now)] : []),
			],
			...(createDirs ? { createDirs } : {}),
		};
	}
	if (!existingNode) {
		throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
	}
	const node = existingNode;
	if (!PHASE_PLAN_WRITABLE_STATUSES.has(node.status)) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`phase ${phaseId} status ${node.status} cannot approve a PLAN (archived/in_review/accepted phases are read-only)`,
			{ status: node.status },
		);
	}
	const planId = input.planId ?? node.keyInfo.currentPlan;
	if (typeof planId !== "string" || planId.length === 0) {
		throw new WorkflowOperationError("NOT_FOUND", `phase ${phaseId} has no draft plan to approve`);
	}
	if (node.keyInfo.planState !== "draft") {
		throw new WorkflowOperationError(
			"CONFLICT",
			`phase ${phaseId} planState is ${node.keyInfo.planState}; only draft plans can be approved`,
		);
	}
	if (planId !== node.keyInfo.currentPlan) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`planId ${planId} is not the current draft ${node.keyInfo.currentPlan}`,
		);
	}
	const phaseDir = findPhaseDirectory(paths, phaseId);
	if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${phaseId}`);
	const relativePath = planRelativePathFor(phaseDir, planId);
	const existingContent = readProjectFile(paths, relativePath);
	if (existingContent === null || existingContent.trim().length === 0) {
		throw new WorkflowOperationError("NOT_FOUND", `draft PLAN file missing or empty: ${relativePath}`);
	}
	if (input.content !== undefined && input.content !== existingContent) {
		throw new WorkflowOperationError("CONFLICT", "approval content does not match the existing draft PLAN");
	}
	const existingHash = `sha256:${hashText(existingContent)}`;
	const previewDigest = computeDigest({
		op: "plan.approve",
		phaseId,
		planId,
		baseStateHash,
		existingHash,
	});
	const upcomingState = buildApproveState(loaded.state, node, now);
	validateStateOrThrow(upcomingState);
	return {
		phaseId,
		action: "approve",
		planId,
		relativePath,
		previousPlanState: "draft",
		previousPlanId: planId,
		nextPlanState: "approved",
		changed: true,
		previewDigest,
		baseStateHash,
		summary:
			`approve plan ${planId} for phase ${phaseId} (${existingContent.length} chars)` +
			deliveryPreview(existingContent),
		existingContentHash: existingHash,
		phaseCreated: false,
		upcomingState,
		fileWrites: [approvalReceipt(phaseId, planId, relativePath, existingHash, now)],
	};
}

export function previewPlan(
	input: PlanInput,
	options: { readonly clock?: ClockPort } = {},
): WorkflowResult<PlanPreview> {
	try {
		if (typeof input.phaseId !== "string" || input.phaseId.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "phaseId is required");
		}
		const paths = resolveStoragePaths(input.projectRoot);
		const clock = options.clock ?? createDefaultClock();
		return okRead(buildPreview(input, paths, clock));
	} catch (error) {
		return failFromError(error);
	}
}

export async function applyPlan(
	input: PlanInput & { readonly confirm: ConfirmBinding; readonly actor: WorkflowActor },
	options: { readonly clock?: ClockPort } = {},
): Promise<WorkflowResult<PlanApplyResult>> {
	const clock = options.clock ?? createDefaultClock();
	try {
		if (resolveAction(input) === "approve" && input.actor.kind !== "user") {
			throw new WorkflowOperationError("INVALID_INPUT", "plan approval requires a host user actor");
		}
		const paths = resolveStoragePaths(input.projectRoot);
		const preview = buildPreview(input, paths, clock);
		if (input.confirm.baseStateHash !== preview.baseStateHash) {
			throw new WorkflowOperationError("CONFLICT", "baseStateHash does not match current state");
		}
		if (input.confirm.previewDigest !== preview.previewDigest) {
			throw new WorkflowOperationError("CONFLICT", "previewDigest does not match current plan preview");
		}
		const result = await finishApplyWithState({
			paths,
			clock,
			preview,
			actor: input.actor,
			op: `plan.${preview.action}`,
			baseStateHash: preview.baseStateHash,
			recheckPreview: () => {
				const fresh = buildPreview(input, paths, clock);
				return { previewDigest: fresh.previewDigest, baseStateHash: fresh.baseStateHash };
			},
			syncDocs: true,
		});
		if (!result.ok) return result;
		return okCommitted<PlanApplyResult>({
			phaseId: preview.phaseId,
			planId: preview.planId,
			planState: preview.nextPlanState,
			planPath: preview.relativePath,
			phaseCreated: preview.phaseCreated,
			stateHash: result.data.stateHash,
			changed: result.data.changed,
			...(result.data.backupRef ? { backupRef: result.data.backupRef } : {}),
		});
	} catch (error) {
		return failFromError(error);
	}
}

export function readPlan(paths: StoragePaths, node: WorkflowNode): PlanReadResult {
	const plan = resolveCurrentPlan(paths, node);
	if (!plan) {
		return {
			phaseId: node.id,
			planId: null,
			planState: node.keyInfo.planState,
			relativePath: null,
			exists: false,
			content: null,
			summary: null,
		};
	}
	const content = existsSync(plan.absolutePath) ? readFileSync(plan.absolutePath, "utf8") : null;
	const summary =
		content
			?.split(/\r?\n/)
			.map((line) => line.trim())
			.find((line) => line.length > 0)
			?.slice(0, 200) ?? null;
	return {
		phaseId: node.id,
		planId: plan.planId,
		planState: node.keyInfo.planState,
		relativePath: plan.relativePath,
		exists: plan.exists,
		content,
		summary,
	};
}
