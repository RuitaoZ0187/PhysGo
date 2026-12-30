// Manuscript/TeX apply + inspect handler (Full v2 Lane A).

import type { WorkflowResult } from "../../engine/contracts/ports.ts";

import { WorkflowOperationError } from "../../engine/contracts/ports.ts";

import { inspectManuscriptTargetData, prepareManuscriptOperation } from "../../engine/manuscript/index.ts";

import { failFromError, okRead } from "../../engine/result.ts";

import type { ApplyOpHandler, HostOpInput } from "./types.ts";

function hostProcPort(input: HostOpInput) {
	const key: keyof NonNullable<HostOpInput["ctx"]["connectorPorts"]> = "process";
	return input.ctx.connectorPorts ? input.ctx.connectorPorts[key] : undefined;
}

function requireProjectRoot(input: HostOpInput): string {
	const projectRoot = input.config.projectRoot;
	if (typeof projectRoot !== "string" || projectRoot.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is required for manuscript operations");
	}
	return projectRoot;
}

export const prepareManuscriptApply: ApplyOpHandler = async (input: HostOpInput) => {
	try {
		const projectRoot = requireProjectRoot(input);
		const procPort = hostProcPort(input);
		return prepareManuscriptOperation({
			projectRoot,
			payload: input.payload,
			clock: input.clock,
			options: {
				texConfig: {
					enabled: input.config.connectors.tex.enabled === true,
					...(Array.isArray(input.config.connectors.tex.tools)
						? { tools: input.config.connectors.tex.tools }
						: {}),
				},
				...(procPort !== undefined ? { processPort: procPort } : {}),
			},
		});
	} catch (error) {
		if (error instanceof WorkflowOperationError) throw error;
		throw new WorkflowOperationError(
			"IO_FAILED",
			`manuscript prepare failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
};

export async function inspectManuscriptTarget(input: HostOpInput): Promise<WorkflowResult<unknown>> {
	try {
		const projectRoot = requireProjectRoot(input);
		const limit =
			typeof input.payload.limit === "number" && Number.isInteger(input.payload.limit)
				? input.payload.limit
				: undefined;
		const procPort = hostProcPort(input);
		const data = inspectManuscriptTargetData({
			projectRoot,
			clock: input.clock,
			...(limit !== undefined ? { limit } : {}),
			texConfig: {
				enabled: input.config.connectors.tex.enabled === true,
				...(Array.isArray(input.config.connectors.tex.tools) ? { tools: input.config.connectors.tex.tools } : {}),
			},
			texPortAvailable: procPort !== undefined && procPort.disabled !== true,
		});
		const warnings = Array.isArray(data.warnings) ? (data.warnings as string[]) : undefined;
		return okRead(data, warnings);
	} catch (error) {
		return failFromError(error);
	}
}
