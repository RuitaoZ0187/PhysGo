// L4 (computation/code) apply + inspect handlers (Lean Full-Capability v2).
// Routes code plan/execute/review and LOGIC-MEMORY preview/apply/backup/restore.

import {
	applyCodeLog,
	applyCodePlan,
	applyCodeReview,
	applyLogicMemoryBackup,
	applyLogicMemoryProduct,
	applyLogicMemoryRestore,
	inspectCode,
	inspectLogicMemoryProduct,
	previewCodeLog,
	previewCodePlan,
	previewCodeReview,
	previewLogicMemoryBackup,
	previewLogicMemoryProduct,
	previewLogicMemoryRestore,
} from "../../engine/code/index.ts";

import { WorkflowOperationError, type WorkflowResult } from "../../engine/contracts/ports.ts";

import { resolveConfiguredComputeDir } from "../config.ts";

import type { ApplyOpHandler, HostOpInput, PreparedHostApply } from "./types.ts";

function requireProjectRoot(input: HostOpInput): string {
	const root = input.config.projectRoot;
	if (typeof root !== "string" || root.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is not configured in workflow.json");
	}
	return root;
}

function unwrapPreview<T>(result: WorkflowResult<T>): T {
	if (!result.ok) {
		throw new WorkflowOperationError(result.error.code, result.error.message, result.error.details);
	}
	return result.data;
}

function resolveComputeDir(input: HostOpInput): { readonly id: string; readonly path: string } {
	const resolved = resolveConfiguredComputeDir(input.config, input.payload.computeDir);
	if (!resolved.ok) {
		throw new WorkflowOperationError(resolved.code, resolved.message);
	}
	return { id: resolved.id, path: resolved.path };
}

export const prepareCodeApply: ApplyOpHandler = async (input: HostOpInput): Promise<PreparedHostApply> => {
	const payload = input.payload;
	const action = payload.action;
	const clock = input.clock;
	switch (action) {
		case "plan": {
			const projectRoot = requireProjectRoot(input);
			const preview = unwrapPreview(previewCodePlan(projectRoot, payload, { clock }));
			const confirmExtra = preview.approved
				? `High gate: explicit user approval of CODE-PLAN at ${preview.targetPath} (planHash ${preview.planHash}).`
				: "CODE-PLAN approval is pending; execution will refuse this plan until it is user-approved.";
			return {
				preview: {
					previewDigest: preview.previewDigest,
					baseStateHash: preview.baseStateHash,
					summary: preview.summary,
				},
				confirmExtra,
				apply: async (confirm, actor) => applyCodePlan(projectRoot, payload, confirm, actor, { clock }),
			};
		}
		case "execute": {
			const projectRoot = requireProjectRoot(input);
			const processPort = input.ctx.connectorPorts?.process;
			const preview = unwrapPreview(previewCodeLog(projectRoot, payload, { clock, processPort }));
			const confirmExtra =
				preview.mode === "process"
					? `Host process port execution (fixed argv, no shell): ${preview.plannedCommands.join(" ; ").slice(0, 400)}`
					: "Record externally observed CODE-LOG entry; never fabricates success or acceptance.";
			return {
				preview: {
					previewDigest: preview.previewDigest,
					baseStateHash: preview.baseStateHash,
					summary: preview.summary,
				},
				confirmExtra,
				apply: async (confirm, actor) => applyCodeLog(projectRoot, payload, confirm, actor, { clock, processPort }),
			};
		}
		case "review": {
			const projectRoot = requireProjectRoot(input);
			const preview = unwrapPreview(previewCodeReview(projectRoot, payload, { clock }));
			return {
				preview: {
					previewDigest: preview.previewDigest,
					baseStateHash: preview.baseStateHash,
					summary: preview.summary,
				},
				confirmExtra:
					"Advisory CODE-REVIEW report (advisory: true, acceptance: false); strict locator/evidenceRefs/scope required.",
				apply: async (confirm, actor) => applyCodeReview(projectRoot, payload, confirm, actor, { clock }),
			};
		}
		case "logic_memory_preview": {
			const computeDir = resolveComputeDir(input);
			const preview = previewLogicMemoryProduct(computeDir, payload);
			return {
				preview: {
					previewDigest: preview.previewDigest,
					baseStateHash: preview.baseStateHash,
					summary: preview.summary,
				},
				confirmExtra: "Preview only: no LOGIC-MEMORY.md write occurs; apply requires a separate confirmed action.",
				apply: async () => ({
					ok: true,
					outcome: "read_only",
					data: { ...preview, applied: false, previewOnly: true },
				}),
			};
		}
		case "logic_memory_apply": {
			const computeDir = resolveComputeDir(input);
			const preview = previewLogicMemoryProduct(computeDir, payload);
			return {
				preview: {
					previewDigest: preview.previewDigest,
					baseStateHash: preview.baseStateHash,
					summary: preview.summary,
				},
				confirmExtra:
					"LOGIC-MEMORY.md local update inside authorized computeDir: backup in .logic-memory-backups, atomic write, readback; project/state untouched.",
				apply: async (confirm, actor) => applyLogicMemoryProduct(computeDir, payload, confirm, actor, { clock }),
			};
		}
		case "logic_memory_backup": {
			const computeDir = resolveComputeDir(input);
			const preview = previewLogicMemoryBackup(computeDir, payload);
			return {
				preview: {
					previewDigest: preview.previewDigest,
					baseStateHash: preview.baseStateHash,
					summary: preview.summary,
				},
				confirmExtra: "Create an explicit backup of LOGIC-MEMORY.md inside .logic-memory-backups.",
				apply: async (confirm, actor) => applyLogicMemoryBackup(computeDir, payload, confirm, actor, { clock }),
			};
		}
		case "logic_memory_restore": {
			const computeDir = resolveComputeDir(input);
			const preview = previewLogicMemoryRestore(computeDir, payload);
			return {
				preview: {
					previewDigest: preview.previewDigest,
					baseStateHash: preview.baseStateHash,
					summary: preview.summary,
				},
				confirmExtra:
					"Restore LOGIC-MEMORY.md from a backup inside .logic-memory-backups; current manual is backed up first.",
				apply: async (confirm, actor) => applyLogicMemoryRestore(computeDir, payload, confirm, actor, { clock }),
			};
		}
		default:
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`unsupported code action: ${String(action)} (expected plan|execute|review|logic_memory_preview|logic_memory_apply|logic_memory_backup|logic_memory_restore)`,
			);
	}
};

export async function inspectCodeTarget(input: HostOpInput): Promise<WorkflowResult<unknown>> {
	if (typeof input.payload.computeDir === "string" && input.payload.phaseId === undefined) {
		const resolved = resolveConfiguredComputeDir(input.config, input.payload.computeDir);
		if (!resolved.ok) {
			throw new WorkflowOperationError(resolved.code, resolved.message);
		}
		return inspectLogicMemoryProduct([{ id: resolved.id, path: resolved.path }], input.payload);
	}
	const projectRoot = requireProjectRoot(input);
	return inspectCode(projectRoot, input.payload);
}
