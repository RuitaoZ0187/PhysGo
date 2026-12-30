// Full v2 project-state governance/maintenance apply + inspect handlers.

import { WorkflowOperationError } from "../../engine/contracts/ports.ts";

import { applyProfileAction, inspectProfile, previewProfileAction } from "../../engine/profile/index.ts";
import { applyMaintain, inspectMaintain, previewMaintain } from "../../engine/project-state/index.ts";

import type { ApplyOpHandler, HostOpInput } from "./types.ts";

function requireProjectRoot(input: HostOpInput): string {
	if (typeof input.config.projectRoot !== "string" || input.config.projectRoot.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is not configured in workflow.json");
	}
	return input.config.projectRoot;
}

export const prepareMaintainApply: ApplyOpHandler = async (input: HostOpInput) => {
	const action = String(input.payload.action ?? "");
	if (action.startsWith("profile_")) {
		// The user research profile is an agentDir sidecar: no projectRoot required.
		const agentDir = input.ctx.agentDir;
		const preview = previewProfileAction({
			agentDir,
			action,
			payload: input.payload,
			clock: input.clock,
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
				applyProfileAction({
					agentDir,
					action,
					payload: input.payload,
					confirm,
					actor,
					clock: input.clock,
				}),
		};
	}
	const projectRoot = requireProjectRoot(input);
	const preview = previewMaintain({
		projectRoot,
		action,
		payload: input.payload,
		clock: input.clock,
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
			applyMaintain({
				projectRoot,
				action,
				payload: input.payload,
				confirm,
				actor,
				clock: input.clock,
			}),
	};
};

export async function inspectMaintainTarget(input: HostOpInput) {
	if (String(input.payload.target ?? "") === "profile") {
		return inspectProfile({ agentDir: input.ctx.agentDir, payload: input.payload });
	}
	const projectRoot = requireProjectRoot(input);
	return inspectMaintain({
		projectRoot,
		target: String(input.payload.target ?? ""),
		payload: input.payload,
	});
}
