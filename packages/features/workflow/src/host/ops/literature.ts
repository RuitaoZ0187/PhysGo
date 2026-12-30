// L3 (literature) apply + inspect handlers.
// Routes frozen `workflow_apply op=literature` payloads and
// `workflow_read inspect target=literature` to engine/literature/**.
// Permission/confirmation/recheck/lock handling stays in host/tools.ts and the
// engine modules; this adapter only injects config/ports and project paths.

import { WorkflowOperationError, type WorkflowResult } from "../../engine/contracts/ports.ts";

import { inspectLiterature, prepareLiterature } from "../../engine/literature/index.ts";

import { failFromError } from "../../engine/result.ts";

import { resolveStoragePaths } from "../../engine/storage/index.ts";

import type { ApplyOpHandler, HostOpInput } from "./types.ts";

function requireProjectRoot(input: HostOpInput): string {
	const root = input.config.projectRoot;
	if (typeof root !== "string" || root.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is not configured in workflow.json");
	}
	return root;
}

export const prepareLiteratureApply: ApplyOpHandler = async (input: HostOpInput) => {
	const projectRoot = requireProjectRoot(input);
	const paths = resolveStoragePaths(projectRoot);
	const webPort = input.ctx.connectorPorts?.web;
	const prepared = prepareLiterature({
		projectRoot,
		paths,
		clock: input.clock,
		payload: input.payload,
		web: {
			enabled: input.config.connectors.web.enabled === true,
			...(webPort !== undefined ? { port: webPort } : {}),
		},
	});
	return {
		preview: {
			previewDigest: prepared.previewDigest,
			baseStateHash: prepared.baseStateHash,
			summary: prepared.summary,
		},
		...(prepared.confirmExtra !== undefined ? { confirmExtra: prepared.confirmExtra } : {}),
		apply: async (confirm, actor) => prepared.apply(confirm, actor),
		transform: (data: unknown) => data,
	};
};

export async function inspectLiteratureTarget(input: HostOpInput): Promise<WorkflowResult<unknown>> {
	try {
		const projectRoot = requireProjectRoot(input);
		const paths = resolveStoragePaths(projectRoot);
		return inspectLiterature({
			paths,
			payload: input.payload,
			clock: input.clock,
		});
	} catch (error) {
		return failFromError<unknown>(error);
	}
}
