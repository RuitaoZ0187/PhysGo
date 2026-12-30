import { WorkflowOperationError } from "../contracts/ports.ts";
import { PLAN_ID_PATTERN, type WorkflowNode } from "../contracts/state.ts";
import { readArtifactText, resolveNoSymlinkProjectPath } from "../derivation/fs-tx.ts";
import { previewRunPlan } from "../runplan/index.ts";
import type { StoragePaths } from "../storage/index.ts";

export type TaskRef = { planId?: unknown; taskId?: unknown };

// A task selects material only. It never selects a different execution authorization.
export function materialRoot(paths: StoragePaths, node: WorkflowNode, phase: string, ref: TaskRef, writing = false) {
	const planId = ref.planId ?? node.keyInfo.currentPlan ?? `${node.id}-01`;
	if (typeof planId !== "string" || !PLAN_ID_PATTERN.test(planId) || !planId.startsWith(`${node.id}-`))
		throw new WorkflowOperationError("INVALID_INPUT", "Expected a plan in this phase");
	if (writing && node.keyInfo.currentPlan && planId !== node.keyInfo.currentPlan)
		throw new WorkflowOperationError(
			"CONFLICT",
			"The requested plan is not the current plan. Inspect it before switching.",
		);
	const work = `${phase}/work/`;
	if (ref.taskId !== undefined) {
		if (typeof ref.taskId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(ref.taskId))
			throw new WorkflowOperationError("INVALID_INPUT", "Expected a taskId slug");
		return `${work + planId}-${ref.taskId}`;
	}
	const scoped = work + planId;
	if (resolveNoSymlinkProjectPath(paths, scoped, true).exists) return scoped;
	// Keep an old phase-wide series where it was created. Its signed log or brief
	// identifies its owner. Never relabel that series for a later plan.
	const derivation = node.kind === "derivation";
	const old = derivation ? `${work}PHYSICS-BRIEF.json` : `${phase}/CODE-LOG.jsonl`;
	const text = readArtifactText(paths, old, 16 * 1024 * 1024);
	if (text) {
		let owner: unknown;
		try {
			owner = JSON.parse(derivation ? text : text.split("\n", 1)[0]!).planId;
		} catch {
			throw new WorkflowOperationError("STATE_CORRUPT", `Cannot establish legacy task ownership: ${old}`);
		}
		if (owner) return owner === planId ? phase : scoped;
	}
	if (
		planId === `${node.id}-01` &&
		resolveNoSymlinkProjectPath(paths, work + (derivation ? "PHYSICS-BRIEF.md" : "CODE-PLAN.md"), true).exists
	)
		return phase;
	return scoped;
}

export function materialWork(root: string) {
	return root.includes("/work/") ? root : `${root}/work`;
}

// Reuse the ordinary gate and its byte-bound user approval. The action itself
// still goes through the host process permission and preview confirmation.
export function hasFormalReceipt(paths: StoragePaths, node: WorkflowNode) {
	return resolveNoSymlinkProjectPath(paths, `state/.workflow/plan-approvals/${node.id}.json`, true).exists;
}
export function approvedScope(paths: StoragePaths, node: WorkflowNode) {
	const planId = node.keyInfo.currentPlan;
	if (!planId) throw new WorkflowOperationError("CONFLICT", "No current PLAN");
	const gate = previewRunPlan({
		projectRoot: paths.projectRoot,
		action: "gate",
		payload: { phaseId: node.id, planId },
	});
	if (!gate.ok) throw new WorkflowOperationError(gate.error.code, gate.error.message, gate.error.details);
	const { planPath, planHash } = gate.data.data as { planPath: string; planHash: string };
	return { planId, planPath, planHash, warnings: [] as string[] };
}
