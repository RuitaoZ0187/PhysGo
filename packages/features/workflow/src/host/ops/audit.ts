// Deterministic local read-only audit handler (`workflow_read op=audit`).

import { runAudit } from "../../engine/audit/index.ts";

import type { WorkflowResult } from "../../engine/contracts/ports.ts";

import { fail, failFromError, okRead } from "../../engine/result.ts";

import { resolveConfiguredComputeDir } from "../config.ts";

import type { HostOpInput } from "./types.ts";

export async function runAuditOp(input: HostOpInput): Promise<WorkflowResult<unknown>> {
	try {
		let computeDirRoot: string | undefined;
		if (input.payload.kind === "computation") {
			const resolved = resolveConfiguredComputeDir(input.config, input.payload.computeDir);
			if (!resolved.ok) return fail(resolved.code, resolved.message);
			computeDirRoot = resolved.path;
		}
		const data = runAudit({
			projectRoot: input.config.projectRoot ?? null,
			payload: input.payload,
			...(computeDirRoot !== undefined ? { computeDirRoot } : {}),
		});
		return okRead(data, data.warnings);
	} catch (error) {
		return failFromError(error);
	}
}
