import type { ToolResult } from "@physgo/contracts";
/**
 * Runtime ToolRegistration adapter for PhysGo workflow tools.
 *
 * Wraps a host-neutral workflow tool controller with plain JSON schemas and
 * runtime ToolRegistration interfaces. Permission/sandbox/approval are enforced
 * by the host runtime before execute; this module never bypasses them.
 */

import { applyResultSuccess, errorText, WORKFLOW_APPLY_OPS, WORKFLOW_OPS } from "./host-contract.ts";

export const WORKFLOW_READ_TOOL_NAME = "workflow_read";
export const WORKFLOW_APPLY_TOOL_NAME = "workflow_apply";

export const WORKFLOW_READ_PARAMETERS = {
	type: "object",
	additionalProperties: false,
	required: ["op"],
	properties: {
		op: { type: "string", enum: [...WORKFLOW_OPS], description: "Read-only workflow op." },
		phase: { type: "string", description: "Phase query (e.g. 04 or 01.1) where applicable." },
		plan: { type: "string", description: "Plan id (e.g. 04-01) where applicable." },
		briefId: { type: "string", description: "verify_brief: brief id." },
		purpose: { type: "string", description: "verify_brief: execute|blind|audit|evidence." },
		role: { type: "string", description: "verify_brief: worker|thinker|reviewer." },
		taskMode: { type: "string", description: "verify_brief: artifact|evidence." },
		templateVersion: { type: "string", description: "verify_brief: template version." },
		promptText: { type: "string", description: "verify_brief: prompt text bytes." },
		promptFile: { type: "string", description: "verify_brief: project-relative prompt file." },
		routeProvider: { type: "string", description: "verify_brief: route provider." },
		routeModel: { type: "string", description: "verify_brief: route model." },
		finalClose: { type: "boolean", description: "verify_brief: final close mode." },
		bundleId: { type: "string", description: "server_check: bundle id." },
		path: { type: "string", description: "contract_validate/docs_preview: project-relative path." },
		mode: { type: "string", description: "contract_validate: draft|final." },
		serverPlanRequest: { type: "object", description: "server_plan request object." },
		since: { type: "string", description: "deficiency_report: YYYY-MM-DD." },
		operationPath: { type: "string", description: "docs_preview: project-relative operation JSON path." },
		files: { type: "array", items: { type: "string" }, description: "git_pre_check: project-relative files." },
		packageId: { type: "string", description: "archive_show/archive_verify: safe archive package id." },
		packageType: { type: "string", description: "archive_list: phase|records|history." },
		deep: { type: "boolean", description: "archive_verify: deep verification." },
	},
} as const;

export const WORKFLOW_APPLY_PARAMETERS = {
	type: "object",
	additionalProperties: false,
	required: ["op"],
	properties: {
		op: {
			type: "string",
			enum: [...WORKFLOW_APPLY_OPS],
			description: "Owner write op (permission approval required per call).",
		},
		phase: { type: "string" },
		plan: { type: "string" },
		description: { type: "string" },
		phaseType: { type: "string", enum: ["literature", "derivation", "computation", "general"] },
		subtypes: { type: "array", items: { type: "string" } },
		after: { type: "string" },
		discussionId: { type: "string" },
		discussionType: { type: "string" },
		status: { type: "string" },
		summary: { type: "string" },
		reason: { type: "string" },
		date: { type: "string" },
		path: { type: "string" },
		savePlan: { type: "object" },
		plans: { type: "array", items: { type: "string" } },
		slug: { type: "string" },
		merge: { type: "boolean" },
		unacceptedArchive: { type: "boolean" },
		expectedPlanSha256: { type: "string" },
		approvalQuote: { type: "string" },
		previewId: { type: "string" },
		approvedAt: { type: "string" },
		purpose: { type: "string" },
		role: { type: "string" },
		taskMode: { type: "string" },
		criterion: { type: "string" },
		ttl: { type: "integer" },
		dispatchMode: { type: "string" },
		reusedExisting: { type: "boolean" },
		agentId: { type: "string" },
		dispatchReason: { type: "string" },
		constraintBasis: { type: "string" },
		reviewMode: { type: "string" },
		milestoneRisk: { type: "string" },
		isolationLevel: { type: "string" },
		rolesFile: { type: "string" },
		symptom: { type: "string" },
		expected: { type: "string" },
		actual: { type: "string" },
		evidence: { type: "string" },
		impact: { type: "string" },
		code: { type: "string" },
		surface: { type: "string" },
		repro: { type: "string" },
		source: { type: "string" },
		confirmationToken: { type: "string" },
		key: { type: "string" },
		value: { type: "string" },
		contractMode: { type: "string" },
		reviewer: { type: "string" },
		inputsHash: { type: "string" },
		findings: { type: "array" },
		exemptions: { type: "array" },
		summaryTitle: { type: "string" },
		summaryMd: { type: "string" },
		entry: { type: "string" },
		scope: { type: "array", items: { type: "string" } },
		snapshotId: { type: "string" },
		include: { type: "array", items: { type: "string" } },
		runPlanPatch: { type: "object" },
		message: { type: "string" },
	},
} as const;

export async function runWorkflowReadTool(
	controller: any,
	input: any,
	context: any = {},
	cwd?: string,
): Promise<ToolResult> {
	try {
		const params = input && typeof input === "object" && !Array.isArray(input) ? input : {};
		const { result, op } = await controller.executeRead(params, cwd ?? context?.cwd, context);
		return {
			content: [{ type: "text", text: JSON.stringify(result) }],
			details: { op, readOnly: true },
		};
	} catch (error: any) {
		const params = input && typeof input === "object" && !Array.isArray(input) ? input : {};
		return {
			content: [{ type: "text", text: JSON.stringify(errorText(error)) }],
			details: { op: typeof params?.op === "string" ? params.op : "unknown", readOnly: true },
			isError: true,
		};
	}
}

export async function runWorkflowApplyTool(
	controller: any,
	input: any,
	context: any = {},
	cwd?: string,
): Promise<ToolResult> {
	const params = input && typeof input === "object" && !Array.isArray(input) ? input : {};
	try {
		const { op, result } = await controller.executeApply(params, cwd ?? context?.cwd, context);
		if (applyResultSuccess(result)) {
			return {
				content: [{ type: "text", text: JSON.stringify({ schemaVersion: 1, op, ok: true, result }) }],
				details: { op, write: true, ok: true },
			};
		}
		const engineErrors = Array.isArray(result?.errors)
			? result.errors.filter((item: any) => typeof item === "string" && item.length > 0).slice(0, 5)
			: [];
		const nestedError =
			result?.error && typeof result.error === "object" && !Array.isArray(result.error) ? result.error : null;
		const error = {
			code:
				result?.error_code ??
				nestedError?.code ??
				(engineErrors.length > 0 ? "RUN_PLAN_FAILED" : "WORKFLOW_APPLY_FAILED"),
			message:
				typeof result?.error === "string"
					? result.error
					: (nestedError?.message ?? engineErrors[0] ?? "workflow owner op rejected"),
		};
		return {
			content: [{ type: "text", text: JSON.stringify({ schemaVersion: 1, op, ok: false, error, result }) }],
			details: { op, write: true, ok: false },
			isError: true,
		};
	} catch (error: any) {
		const payload = errorText(error);
		const op = typeof params?.op === "string" ? params.op : "unknown";
		return {
			content: [
				{
					type: "text",
					text: JSON.stringify({ ok: false, ...payload, readOnly: false, write: true, op }),
				},
			],
			details: { op, write: true, ok: false },
			isError: true,
		};
	}
}

export function createWorkflowRuntimeTools(controller: any): readonly any[] {
	if (!controller || typeof controller.executeRead !== "function" || typeof controller.executeApply !== "function") {
		throw new Error("createWorkflowRuntimeTools requires a workflow tool controller");
	}
	const read: any = {
		name: WORKFLOW_READ_TOOL_NAME,
		label: "Workflow read",
		description:
			"Read-only PhysGo workflow views via fixed engine ops (snapshot, phase, progress, next, resume, anchor, save_plan, discussion, review_preflight, run_plan, health, state, and domain read views). Never writes project/state files and never grants authorization.",
		parameters: WORKFLOW_READ_PARAMETERS,
		executionMode: "sequential",
		execute(context: any, input: any): Promise<any> {
			return runWorkflowReadTool(controller, input, context);
		},
	};
	const apply: any = {
		name: WORKFLOW_APPLY_TOOL_NAME,
		label: "Workflow owner write",
		description:
			"PhysGo owner write via fixed engine primitives. Every call requires host permission approval; resolve phase/plan/scope from workflow_read/context first and ask the user when ambiguous. Never fabricates acceptance or bypasses the engine.",
		parameters: WORKFLOW_APPLY_PARAMETERS,
		executionMode: "sequential",
		execute(context: any, input: any): Promise<any> {
			return runWorkflowApplyTool(controller, input, context);
		},
	};
	return [read, apply];
}
