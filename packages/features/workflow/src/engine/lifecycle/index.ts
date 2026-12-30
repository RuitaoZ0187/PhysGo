// Controlled phase lifecycle transitions (apply op `advance`).
// approve is intentionally handled by the dedicated `plan` op; this module
// handles add-phase/start/complete/enter-review/reopen/reset/block/unblock.
// approved != running and done != accepted (close is the only path to accepted).

import { join } from "node:path";
import {
	type ClockPort,
	type ConfirmBinding,
	type WorkflowActor,
	WorkflowOperationError,
	type WorkflowResult,
} from "../contracts/ports.ts";
import { NODE_ID_PATTERN, NODE_KINDS, type NodeKind, type PgStateV1, type WorkflowNode } from "../contracts/state.ts";
import { existsSync } from "../files.ts";
import { finishApplyWithState, type PreviewBase } from "../op-helpers.ts";
import { findNode, findPhaseDirectory, slugify, validatePhaseId, validateSlug } from "../phase/index.ts";
import { failFromError, okCommitted, okRead } from "../result.ts";
import { currentRunReceipt } from "../runplan/index.ts";

import {
	appendRecentActivity,
	computeDigest,
	createDefaultClock,
	loadStateOrThrow,
	withUpdatedAt,
} from "../state/owner.ts";

import { validatePgStateV1 } from "../state/validate.ts";

import { resolveStoragePaths, type StoragePaths } from "../storage/index.ts";

export const ADVANCE_ACTIONS = [
	"add-phase",
	"start",
	"complete",
	"enter-review",
	"reopen",
	"reset",
	"block",
	"unblock",
] as const;

export type AdvanceAction = (typeof ADVANCE_ACTIONS)[number];

export interface AdvanceInput {
	readonly projectRoot: string;
	readonly action: AdvanceAction;
	readonly phaseId?: string;
	readonly slug?: string;
	readonly kind?: NodeKind;
	readonly title?: string;
	readonly oneLine?: string;
	readonly reason?: string;
}

export interface AdvancePreview extends PreviewBase {
	readonly action: AdvanceAction;
	readonly phaseId: string;
	readonly previousStatus: WorkflowNode["status"] | null;
	readonly nextStatus: WorkflowNode["status"];
	readonly previousPlanState: WorkflowNode["keyInfo"]["planState"] | null;
	readonly nextPlanState: WorkflowNode["keyInfo"]["planState"];
	readonly changed: boolean;
	readonly upcomingState: PgStateV1;
}

export interface AdvanceApplyResult {
	readonly action: AdvanceAction;
	readonly phaseId: string;
	readonly status: WorkflowNode["status"];
	readonly planState: WorkflowNode["keyInfo"]["planState"];
	readonly stateHash: string;
	readonly changed: boolean;
	readonly backupRef?: string;
}

function allocatePhaseId(state: PgStateV1): string {
	let max = 0;
	for (const node of state.workflow.nodes) {
		const top = node.id.includes(".") ? node.id.split(".")[0] : node.id;
		const value = Number(top);
		if (Number.isInteger(value) && value > max) max = value;
	}
	if (max >= 99) throw new WorkflowOperationError("CONFLICT", "phase id space exhausted");
	return String(max + 1).padStart(2, "0");
}

function normalizeTitle(value: unknown): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "title must be a non-empty string");
	}
	if (value.length > 160) throw new WorkflowOperationError("INVALID_INPUT", "title exceeds 160 chars");
	return value.trim();
}

function normalizeOneLine(value: unknown): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "oneLine must be a non-empty string");
	}
	if (value.length > 400) throw new WorkflowOperationError("INVALID_INPUT", "oneLine exceeds 400 chars");
	return value.trim();
}

function normalizeKind(value: unknown): NodeKind {
	if (typeof value !== "string" || !(NODE_KINDS as readonly string[]).includes(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", `kind must be one of ${NODE_KINDS.join("|")}`);
	}
	return value as NodeKind;
}

function setNodeStatus(
	state: PgStateV1,
	node: WorkflowNode,
	status: WorkflowNode["status"],
	planState: WorkflowNode["keyInfo"]["planState"],
): PgStateV1 {
	const nextNode: WorkflowNode = { ...node, status, keyInfo: { ...node.keyInfo, planState } };
	return {
		...state,
		workflow: {
			...state.workflow,
			nodes: state.workflow.nodes.map((item) => (item.id === node.id ? nextNode : item)),
		},
	};
}

function validateStateOrThrow(state: PgStateV1): void {
	const validation = validatePgStateV1(state);
	if (!validation.ok) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "phase lifecycle candidate failed validation", {
			errors: validation.errors,
		});
	}
}

function buildPreview(input: AdvanceInput, paths: StoragePaths, clock: ClockPort): AdvancePreview {
	const loaded = loadStateOrThrow(paths);
	const now = clock.now();
	const baseStateHash = loaded.stateHash;
	if (input.action === "add-phase") {
		const phaseId = input.phaseId ?? allocatePhaseId(loaded.state);
		validatePhaseId(phaseId);
		if (findNode(loaded.state, phaseId)) {
			throw new WorkflowOperationError("CONFLICT", `phase already exists: ${phaseId}`);
		}
		const title = normalizeTitle(input.title ?? input.phaseId);
		const oneLine = normalizeOneLine(input.oneLine ?? title.slice(0, 120));
		const kind = normalizeKind(input.kind ?? "general");
		const slug = input.slug ?? slugify(title, `p${phaseId.replace(".", "-")}`);
		validateSlug(slug);
		if (findPhaseDirectory(paths, phaseId)) {
			throw new WorkflowOperationError("CONFLICT", `phase directory already exists for phase ${phaseId}`);
		}
		const relativeDir = `phases/${phaseId}-${slug}`;
		if (existsSync(join(paths.projectRoot, relativeDir))) {
			throw new WorkflowOperationError("CONFLICT", `phase directory already exists: ${relativeDir}`);
		}
		const newNode: WorkflowNode = {
			id: phaseId,
			kind,
			status: "planned",
			title,
			oneLine,
			keyInfo: { planState: "none", currentPlan: null },
			artifacts: [],
			evidenceRefs: [],
			results: [],
			aiUnderstanding: { summary: `Phase ${phaseId} created.`, updatedAt: now },
		};
		const withNode: PgStateV1 = {
			...loaded.state,
			workflow: { ...loaded.state.workflow, nodes: [...loaded.state.workflow.nodes, newNode] },
		};
		const upcoming = withUpdatedAt(
			appendRecentActivity(
				withNode,
				{ nodeId: phaseId, kind: "plan", summary: `phase ${phaseId} (${kind}) added`, ref: relativeDir },
				now,
			),
			now,
		);
		validateStateOrThrow(upcoming);
		const previewDigest = computeDigest({ op: "advance.add-phase", phaseId, slug, kind, title, baseStateHash });
		return {
			action: "add-phase",
			phaseId,
			previousStatus: null,
			nextStatus: "planned",
			previousPlanState: null,
			nextPlanState: "none",
			changed: true,
			previewDigest,
			baseStateHash,
			summary: `add phase ${phaseId} (${slug}) kind=${kind} title="${title}"`,
			upcomingState: upcoming,
			createDirs: [relativeDir],
		};
	}
	const phaseId = input.phaseId;
	if (typeof phaseId !== "string" || !NODE_ID_PATTERN.test(phaseId)) {
		throw new WorkflowOperationError("INVALID_INPUT", "phaseId is required");
	}
	const node = findNode(loaded.state, phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
	const prevStatus = node.status;
	const prevPlan = node.keyInfo.planState;
	let nextStatus: WorkflowNode["status"] = node.status;
	let nextPlan: WorkflowNode["keyInfo"]["planState"] = prevPlan;
	let summary = "";
	switch (input.action) {
		case "start": {
			if (prevPlan !== "approved") {
				throw new WorkflowOperationError(
					"CONFLICT",
					`phase ${phaseId} plan must be approved before start (current ${prevPlan})`,
				);
			}
			if (prevStatus === "archived" || prevStatus === "accepted" || prevStatus === "in_review") {
				throw new WorkflowOperationError("CONFLICT", `phase ${phaseId} cannot start from status ${prevStatus}`);
			}
			nextStatus = "active";
			nextPlan = "running";
			summary = `phase ${phaseId} started (running)`;
			break;
		}
		case "complete": {
			const run = currentRunReceipt(paths, phaseId, node.keyInfo.currentPlan);
			if (run && !run.ready)
				throw new WorkflowOperationError(
					"CONFLICT",
					"Reconcile delivery before completing: " + [run.path, run.status, ...run.issues].join(" "),
				);
			if (prevPlan !== "running") {
				throw new WorkflowOperationError(
					"CONFLICT",
					`phase ${phaseId} plan must be running before complete (current ${prevPlan})`,
				);
			}
			if (prevStatus !== "active") {
				throw new WorkflowOperationError(
					"CONFLICT",
					`phase ${phaseId} must be active before complete (current ${prevStatus})`,
				);
			}
			nextPlan = "done";
			summary = `phase ${phaseId} work completed (awaiting_acceptance; not accepted)`;
			break;
		}
		case "enter-review": {
			if (prevPlan !== "done") {
				throw new WorkflowOperationError(
					"CONFLICT",
					`phase ${phaseId} plan must be done before review (current ${prevPlan})`,
				);
			}
			if (prevStatus !== "active" && prevStatus !== "blocked") {
				throw new WorkflowOperationError(
					"CONFLICT",
					`phase ${phaseId} must be active/blocked before enter-review (current ${prevStatus})`,
				);
			}
			nextStatus = "in_review";
			summary = `phase ${phaseId} entered in_review`;
			break;
		}
		case "reopen": {
			if (prevStatus !== "accepted" && prevStatus !== "in_review" && prevStatus !== "blocked") {
				throw new WorkflowOperationError("CONFLICT", `phase ${phaseId} cannot reopen from status ${prevStatus}`);
			}
			nextStatus = "active";
			if (prevPlan === "done") nextPlan = "draft";
			summary = `phase ${phaseId} reopened; prior review/acceptance is stale until re-verified`;
			break;
		}
		case "reset": {
			if (prevStatus === "archived") {
				throw new WorkflowOperationError("CONFLICT", "archived phase cannot be reset; use archive restore");
			}
			nextStatus = "planned";
			if (prevPlan === "approved" || prevPlan === "running" || prevPlan === "done") nextPlan = "draft";
			if (prevPlan === "none" && node.keyInfo.currentPlan !== null) nextPlan = "draft";
			summary = `phase ${phaseId} reset (status planned, planState ${nextPlan})`;
			break;
		}
		case "block": {
			if (prevStatus !== "active" && prevStatus !== "in_review") {
				throw new WorkflowOperationError("CONFLICT", `phase ${phaseId} cannot block from status ${prevStatus}`);
			}
			nextStatus = "blocked";
			summary = `phase ${phaseId} blocked${input.reason ? `: ${input.reason.slice(0, 120)}` : ""}`;
			break;
		}
		case "unblock": {
			if (prevStatus !== "blocked") {
				throw new WorkflowOperationError("CONFLICT", `phase ${phaseId} is not blocked (current ${prevStatus})`);
			}
			nextStatus = "active";
			summary = `phase ${phaseId} unblocked`;
			break;
		}
		default:
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`unsupported advance action: ${String((input as { action?: unknown }).action)}`,
			);
	}
	const changed = nextStatus !== prevStatus || nextPlan !== prevPlan;
	if (!changed) {
		throw new WorkflowOperationError("CONFLICT", `advance ${input.action} is a no-op for phase ${phaseId}`);
	}
	const withTransition = setNodeStatus(loaded.state, node, nextStatus, nextPlan);
	const upcoming = withUpdatedAt(
		appendRecentActivity(
			withTransition,
			{
				nodeId: phaseId,
				kind:
					input.action === "enter-review"
						? "verify"
						: input.action === "block" || input.action === "unblock"
							? "note"
							: "work",
				summary,
			},
			now,
		),
		now,
	);
	validateStateOrThrow(upcoming);
	const previewDigest = computeDigest({
		op: `advance.${input.action}`,
		phaseId,
		prevStatus,
		prevPlan,
		nextStatus,
		nextPlan,
		baseStateHash,
	});
	return {
		action: input.action,
		phaseId,
		previousStatus: prevStatus,
		nextStatus,
		previousPlanState: prevPlan,
		nextPlanState: nextPlan,
		changed,
		previewDigest,
		baseStateHash,
		summary,
		upcomingState: upcoming,
	};
}

export function previewAdvance(
	input: AdvanceInput,
	options: { readonly clock?: ClockPort } = {},
): WorkflowResult<AdvancePreview> {
	try {
		const paths = resolveStoragePaths(input.projectRoot);
		const clock = options.clock ?? createDefaultClock();
		return okRead(buildPreview(input, paths, clock));
	} catch (error) {
		return failFromError(error);
	}
}

export async function applyAdvance(
	input: AdvanceInput & { readonly confirm: ConfirmBinding; readonly actor: WorkflowActor },
	options: { readonly clock?: ClockPort } = {},
): Promise<WorkflowResult<AdvanceApplyResult>> {
	const clock = options.clock ?? createDefaultClock();
	try {
		if (input.actor.kind !== "user") {
			throw new WorkflowOperationError("INVALID_INPUT", "phase lifecycle advance requires a host user actor");
		}
		const paths = resolveStoragePaths(input.projectRoot);
		const preview = buildPreview(input, paths, clock);
		if (input.confirm.baseStateHash !== preview.baseStateHash) {
			throw new WorkflowOperationError("CONFLICT", "baseStateHash does not match current state");
		}
		if (input.confirm.previewDigest !== preview.previewDigest) {
			throw new WorkflowOperationError("CONFLICT", "previewDigest does not match current advance preview");
		}
		const result = await finishApplyWithState({
			paths,
			clock,
			preview,
			actor: input.actor,
			op: `advance.${preview.action}`,
			baseStateHash: preview.baseStateHash,
			recheckPreview: () => {
				const fresh = buildPreview(input, paths, clock);
				return { previewDigest: fresh.previewDigest, baseStateHash: fresh.baseStateHash };
			},
			syncDocs: true,
		});
		if (!result.ok) return result;
		return okCommitted<AdvanceApplyResult>({
			action: preview.action,
			phaseId: preview.phaseId,
			status: preview.nextStatus,
			planState: preview.nextPlanState,
			stateHash: result.data.stateHash,
			changed: result.data.changed,
			...(result.data.backupRef ? { backupRef: result.data.backupRef } : {}),
		});
	} catch (error) {
		return failFromError(error);
	}
}
