// Full v2 run-plan coordinator apply + inspect handlers.

import { WorkflowOperationError } from "../../engine/contracts/ports.ts";

import { fail } from "../../engine/result.ts";

import { applyRunPlan, inspectRunPlan, previewRunPlan } from "../../engine/runplan/index.ts";

import type { ApplyOpHandler, HostOpInput } from "./types.ts";

function requireProjectRoot(input: HostOpInput): string {
	if (typeof input.config.projectRoot !== "string" || input.config.projectRoot.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is not configured in workflow.json");
	}
	return input.config.projectRoot;
}

export const prepareRunPlanApply: ApplyOpHandler = async (input: HostOpInput) => {
	const projectRoot = requireProjectRoot(input);
	const action = String(input.payload.action ?? "");
	const subagentsEnabled = input.config.connectors.subagents.enabled === true;
	const subagentPort = input.ctx.connectorPorts?.subagents;
	if (["dispatch", "reconcile", "cancel"].includes(action) && (!subagentsEnabled || !subagentPort))
		throw new WorkflowOperationError(
			"DISABLED",
			"Local dispatch requires both the host port and explicit project configuration",
		);
	let payload = input.payload;
	if (action === "reconcile") {
		const id = payload.dispatchId;
		if (
			typeof id !== "string" ||
			!id ||
			Object.keys(payload).some((k) => !["action", "phaseId", "runId", "dispatchId"].includes(k))
		)
			throw new WorkflowOperationError("INVALID_INPUT", "Supply the original dispatchId only; status is host-owned");
		const result = await subagentPort!.status(id);
		if (!result.ok || result.data.dispatchId !== id || result.data.status === "unknown")
			throw new WorkflowOperationError("CONFLICT", "No verified receipt; keep outcome unknown and do not retry");
		payload = { ...payload, status: result.data.status, reason: `Host receipt ${id}` };
	}
	const preview = previewRunPlan({
		projectRoot,
		action,
		payload,
		clock: input.clock,
		subagentsEnabled,
		subagentPort,
	});
	if (!preview.ok) {
		throw new WorkflowOperationError(preview.error.code, preview.error.message, preview.error.details);
	}
	const p = preview.data;
	return {
		preview: {
			previewDigest: p.previewDigest,
			baseStateHash: p.baseStateHash,
			summary: p.summary,
		},
		apply: async (confirm, actor) =>
			applyRunPlan({
				projectRoot,
				action,
				payload,
				confirm,
				actor,
				clock: input.clock,
				subagentsEnabled,
				subagentPort,
			}),
	};
};

export async function inspectRunPlanTarget(input: HostOpInput) {
	if (typeof input.config.projectRoot !== "string" || input.config.projectRoot.length === 0) {
		return fail("INVALID_INPUT", "projectRoot is not configured in workflow.json");
	}
	return inspectRunPlan({ projectRoot: input.config.projectRoot, payload: input.payload });
}
