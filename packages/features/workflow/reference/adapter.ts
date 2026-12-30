import path from "node:path";
import type { RunPlanBudget } from "./src/config.ts";
import { createEngineGateway } from "./src/gateway.ts";
import { runWorkflowApplyTool, runWorkflowReadTool } from "./src/runtime-tools.ts";
import { createWorkflowService } from "./src/service.ts";
import { createWorkflowToolController } from "./src/tool-controller.ts";

export { buildStateView } from "./src/service.ts";
export { DISCUSSION_NOTICE } from "./src/preflight.ts";
export { formatHealthSummary } from "./src/host-contract.ts";
export { readSchema, applySchema } from "./src/schema.ts";
export { buildTaskKickoff, WORKFLOW_TASK_COMMANDS } from "./src/task-prompts.ts";

export type OwnerRunner = (
	args: string[],
	opts: { cwd: string; env: Record<string, string>; timeout: number; maxBuffer: number; encoding: string },
	operation: { write: boolean; workspace: string },
) => Promise<{ stdout: string }>;

type ReferenceOptions = {
	runPlanBudget?: RunPlanBudget;
	receiptStore?: unknown;
	timeoutMs?: number;
	maxOutputBytes?: number;
};

function sessionBindingFrom(ctx: any) {
	const sm = ctx?.sessionManager;
	const sessionId = sm?.getSessionId?.();
	const leafId = sm?.getBranch?.()?.at(-1)?.id;
	if (!sessionId && !leafId) return undefined;
	return {
		...(typeof sessionId === "string" && sessionId ? { sessionId } : {}),
		...(typeof leafId === "string" && leafId ? { leafId } : {}),
	};
}

// The host owns authorization and the runner. Keep the controller and preview caches scoped to one session.
export function createReference(runner: OwnerRunner, engineRoot: string, options: ReferenceOptions = {}) {
	if (!path.isAbsolute(engineRoot)) throw new Error("Expected absolute bundled engine root");
	const gateway = createEngineGateway({
		...options,
		runner,
		engineRoot,
		engineBin: path.join(engineRoot, "bin", "physgo"),
	});
	const service = createWorkflowService(gateway, { receiptStore: options.receiptStore });
	const controller = createWorkflowToolController({ resolveService: () => service, sessionBindingFrom });
	// Saves require the native session preflight, receipt store, and project write authority.
	function requireHostSave(params: unknown) {
		if (
			params &&
			typeof params === "object" &&
			"op" in params &&
			(params.op === "save_content" || params.op === "save_plan")
		) {
			throw new Error("Save operations require the native Workflow host");
		}
	}
	return {
		async read(params: unknown, cwd: string, ctx?: unknown) {
			requireHostSave(params);
			return runWorkflowReadTool(controller, params, ctx, cwd);
		},
		async apply(params: unknown, cwd: string, ctx?: unknown) {
			requireHostSave(params);
			return runWorkflowApplyTool(controller, params, ctx, cwd);
		},
	};
}
