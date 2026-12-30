/**
 * Host-neutral workflow tool contract: op lists, closed apply-parameter
 * validation, result classification and pure text formatters shared by the
 * legacy Pi extension adapter and the future runtime adapter.
 *
 * No Pi imports, no filesystem/network, no writes.
 */

import { WorkflowGatewayError } from "./gateway.ts";

export const WORKFLOW_OPS = [
	"snapshot",
	"phase",
	"progress",
	"next",
	"resume",
	"anchor",
	"save_plan",
	"discussion",
	"review_preflight",
	"run_plan",
	"health",
	"state",
	"state_validate",
	"archive_plan",
	"verify_brief",
	"brief_status",
	"brief_list",
	"server_status",
	"server_check",
	"deficiency_report",
	"docs_status",
	"proof_validate",
	"review_status",
	"review_validate",
	"result_show",
	"result_search",
	"roadmap_analyze",
	"docs_audit",
	"phase_refs",
	"phase_resolve",
	"phase_next_decimal",
	"review_snapshot",
	"health_fix_preview",
	"server_plan",
	"docs_preview",
	"git_pre_check",
	"contract_summary",
	"contract_validate",
	"conventions",
	"project_ignore_preview",
	"archive_list",
	"archive_show",
	"archive_verify",
	"phase_recover_preview",
	"phase_assign_id_preview",
	"phase_migrate_ghosts_preview",
];

export const WORKFLOW_APPLY_OPS = [
	"phase_add",
	"phase_insert",
	"phase_set_type",
	"phase_remove",
	"phase_sync_plan",
	"discussion_add",
	"discussion_supersede",
	"discussion_pointer",
	"discussion_raw",
	"assessment_write",
	"run_plan_init",
	"save_content",
	"archive_apply",
	"run_plan_brief",
	"run_plan_update",
	"deficiency_add",
	"health_fix_apply",
	"convention_set",
	"contract_set",
	"content_review_record",
	"content_review_snapshot",
	"server_approve",
	"docs_apply",
	"git_commit",
	"phase_acceptance",
	"result_add",
	"result_persist",
	"project_init",
	"project_ensure_ignore",
	"phase_recover_apply",
	"phase_assign_id_apply",
	"phase_migrate_ghosts_apply",
	"proof_skeleton",
	"proof_finalize",
];

export const APPLY_OP_FIELDS: Record<string, { required: string[]; optional: string[] }> = {
	phase_add: { required: ["description", "phaseType"], optional: ["subtypes"] },
	phase_insert: { required: ["after", "description", "phaseType"], optional: ["subtypes"] },
	phase_set_type: { required: ["phase", "phaseType"], optional: ["subtypes"] },
	phase_remove: { required: ["phase"], optional: [] },
	phase_sync_plan: { required: ["phase"], optional: [] },
	discussion_add: { required: ["phase", "discussionType", "status", "summary"], optional: [] },
	discussion_supersede: { required: ["phase", "discussionId"], optional: ["reason"] },
	discussion_pointer: { required: ["phase", "discussionId"], optional: ["summary"] },
	discussion_raw: { required: ["phase", "date", "path"], optional: [] },
	assessment_write: { required: ["phase", "plan", "path"], optional: [] },
	run_plan_init: { required: ["plan"], optional: [] },
};

export function validateApplyParams(params: any): any {
	if (!params || typeof params !== "object" || Array.isArray(params)) {
		throw new WorkflowGatewayError("INVALID_PARAMS", "workflow_apply params must be an object");
	}
	const op = params.op;
	if (op === "save_content") {
		for (const key of Object.keys(params)) {
			if (key !== "op" && key !== "savePlan") {
				throw new WorkflowGatewayError("INVALID_PARAMS", `field ${key} is not accepted for op=save_content`);
			}
		}
		if (!params.savePlan || typeof params.savePlan !== "object" || Array.isArray(params.savePlan)) {
			throw new WorkflowGatewayError("INVALID_PARAMS", "op=save_content requires savePlan object");
		}
		return op;
	}
	if (op === "docs_apply") {
		const allowed = new Set(["op", "previewId", "expectedSha256", "approvalQuote", "confirmedAt"]);
		for (const key of Object.keys(params)) {
			if (!allowed.has(key))
				throw new WorkflowGatewayError("INVALID_PARAMS", `field ${key} is not accepted for op=docs_apply`);
		}
		if (typeof params.previewId !== "string" || params.previewId.trim().length === 0)
			throw new WorkflowGatewayError("INVALID_PARAMS", "docs_apply requires previewId");
		if (!/^[0-9a-f]{64}$/i.test(String(params.expectedSha256 ?? "")))
			throw new WorkflowGatewayError("INVALID_PARAMS", "docs_apply requires expectedSha256 (64 hex)");
		if (typeof params.approvalQuote !== "string" || params.approvalQuote.trim().length === 0)
			throw new WorkflowGatewayError("INVALID_PARAMS", "docs_apply requires approvalQuote");
		return op;
	}
	if (op === "server_approve") {
		const allowed = new Set(["op", "expectedPlanSha256", "approvalQuote", "approvedAt"]);
		for (const key of Object.keys(params)) {
			if (!allowed.has(key))
				throw new WorkflowGatewayError("INVALID_PARAMS", `field ${key} is not accepted for op=server_approve`);
		}
		if (!/^[0-9a-f]{64}$/i.test(String(params.expectedPlanSha256 ?? ""))) {
			throw new WorkflowGatewayError("INVALID_PARAMS", "server_approve requires expectedPlanSha256 (64 hex)");
		}
		if (typeof params.approvalQuote !== "string" || params.approvalQuote.trim().length === 0) {
			throw new WorkflowGatewayError("INVALID_PARAMS", "server_approve requires approvalQuote");
		}
		return op;
	}
	if (op === "proof_skeleton") {
		const allowed = new Set(["op", "claimId", "claimText", "status", "output"]);
		for (const key of Object.keys(params)) {
			if (!allowed.has(key)) throw new WorkflowGatewayError("INVALID_PARAMS", `field ${key} is not accepted for op=proof_skeleton`);
		}
		for (const field of ["claimId", "claimText", "output"]) {
			if (typeof params[field] !== "string" || params[field].trim().length === 0) throw new WorkflowGatewayError("INVALID_PARAMS", `proof_skeleton requires ${field}`);
		}
		if (params.status !== "gaps_found" && params.status !== "human_needed") throw new WorkflowGatewayError("INVALID_PARAMS", "proof_skeleton status must be gaps_found|human_needed");
		return op;
	}
	if (op === "proof_finalize") {
		const allowed = new Set(["op", "path", "claimId", "claimText", "proofArtifactPath"]);
		for (const key of Object.keys(params)) {
			if (!allowed.has(key)) throw new WorkflowGatewayError("INVALID_PARAMS", `field ${key} is not accepted for op=proof_finalize`);
		}
		for (const field of ["path", "claimId", "claimText", "proofArtifactPath"]) {
			if (typeof params[field] !== "string" || params[field].trim().length === 0) throw new WorkflowGatewayError("INVALID_PARAMS", `proof_finalize requires ${field}`);
		}
		return op;
	}
	if (op === "project_init") {
		const allowed = new Set(["op", "dir", "name", "mode", "git"]);
		for (const key of Object.keys(params)) {
			if (!allowed.has(key)) throw new WorkflowGatewayError("INVALID_PARAMS", `field ${key} is not accepted for op=project_init`);
		}
		if (typeof params.dir !== "string" || params.dir.trim().length === 0) throw new WorkflowGatewayError("INVALID_PARAMS", "project_init requires dir");
		if (typeof params.name !== "string" || params.name.trim().length === 0) throw new WorkflowGatewayError("INVALID_PARAMS", "project_init requires name");
		if (params.mode !== "free" && params.mode !== "standard") throw new WorkflowGatewayError("INVALID_PARAMS", "project_init mode must be free|standard");
		if (params.git !== undefined && typeof params.git !== "boolean") throw new WorkflowGatewayError("INVALID_PARAMS", "project_init git must be boolean");
		return op;
	}
	if (op === "result_persist") {
		const allowed = new Set(["op", "id"]);
		for (const key of Object.keys(params)) {
			if (!allowed.has(key)) throw new WorkflowGatewayError("INVALID_PARAMS", `field ${key} is not accepted for op=result_persist`);
		}
		if (typeof params.id !== "string" || params.id.trim().length === 0) throw new WorkflowGatewayError("INVALID_PARAMS", "result_persist requires id");
		return op;
	}
	if (op === "result_add") {
		const allowed = new Set(["op", "id", "description", "equation", "units", "validity", "phase", "verified"]);
		for (const key of Object.keys(params)) {
			if (!allowed.has(key)) throw new WorkflowGatewayError("INVALID_PARAMS", `field ${key} is not accepted for op=result_add`);
		}
		if (typeof params.id !== "string" || params.id.trim().length === 0) throw new WorkflowGatewayError("INVALID_PARAMS", "result_add requires id");
		if (typeof params.description !== "string" || params.description.trim().length === 0) throw new WorkflowGatewayError("INVALID_PARAMS", "result_add requires description");
		if (params.verified !== undefined && typeof params.verified !== "boolean") throw new WorkflowGatewayError("INVALID_PARAMS", "result_add verified must be boolean");
		return op;
	}
	if (op === "phase_acceptance") {
		const allowed = new Set(["op", "phase", "accepted", "approvalQuote"]);
		for (const key of Object.keys(params)) {
			if (!allowed.has(key)) throw new WorkflowGatewayError("INVALID_PARAMS", `field ${key} is not accepted for op=phase_acceptance`);
		}
		if (typeof params.phase !== "string" || params.phase.trim().length === 0) throw new WorkflowGatewayError("INVALID_PARAMS", "phase_acceptance requires phase");
		if (typeof params.accepted !== "boolean") throw new WorkflowGatewayError("INVALID_PARAMS", "phase_acceptance requires boolean accepted");
		if (typeof params.approvalQuote !== "string" || params.approvalQuote.trim().length === 0) throw new WorkflowGatewayError("INVALID_PARAMS", "phase_acceptance requires approvalQuote");
		return op;
	}
	if (op === "phase_recover_apply") {
		const allowed = new Set(["op", "previewId"]);
		for (const key of Object.keys(params)) {
			if (!allowed.has(key))
				throw new WorkflowGatewayError("INVALID_PARAMS", `field ${key} is not accepted for op=phase_recover_apply`);
		}
		if (typeof params.previewId !== "string" || params.previewId.trim().length === 0)
			throw new WorkflowGatewayError("INVALID_PARAMS", "phase_recover_apply requires previewId");
		return op;
	}
	if (op === "phase_assign_id_apply") {
		const allowed = new Set(["op", "phase", "previewId"]);
		for (const key of Object.keys(params)) {
			if (!allowed.has(key))
				throw new WorkflowGatewayError("INVALID_PARAMS", `field ${key} is not accepted for op=phase_assign_id_apply`);
		}
		if (params.phase !== undefined && typeof params.phase !== "string")
			throw new WorkflowGatewayError("INVALID_PARAMS", "phase_assign_id_apply phase must be string");
		if (typeof params.previewId !== "string" || params.previewId.trim().length === 0)
			throw new WorkflowGatewayError("INVALID_PARAMS", "phase_assign_id_apply requires previewId");
		return op;
	}
	if (op === "phase_migrate_ghosts_apply") {
		const allowed = new Set(["op", "phase", "previewId"]);
		for (const key of Object.keys(params)) {
			if (!allowed.has(key))
				throw new WorkflowGatewayError("INVALID_PARAMS", `field ${key} is not accepted for op=phase_migrate_ghosts_apply`);
		}
		if (typeof params.phase !== "string" || params.phase.trim().length === 0)
			throw new WorkflowGatewayError("INVALID_PARAMS", "phase_migrate_ghosts_apply requires phase");
		if (typeof params.previewId !== "string" || params.previewId.trim().length === 0)
			throw new WorkflowGatewayError("INVALID_PARAMS", "phase_migrate_ghosts_apply requires previewId");
		return op;
	}
	if (op === "project_ensure_ignore") {
		const allowed = new Set(["op", "previewId"]);
		for (const key of Object.keys(params)) {
			if (!allowed.has(key))
				throw new WorkflowGatewayError("INVALID_PARAMS", `field ${key} is not accepted for op=project_ensure_ignore`);
		}
		if (typeof params.previewId !== "string" || params.previewId.trim().length === 0)
			throw new WorkflowGatewayError("INVALID_PARAMS", "project_ensure_ignore requires previewId");
		return op;
	}
	if (op === "git_commit") {
		const allowed = new Set(["op", "message", "files"]);
		for (const key of Object.keys(params)) {
			if (!allowed.has(key))
				throw new WorkflowGatewayError("INVALID_PARAMS", `field ${key} is not accepted for op=git_commit`);
		}
		if (typeof params.message !== "string" || params.message.trim().length === 0) {
			throw new WorkflowGatewayError("INVALID_PARAMS", "git_commit requires message");
		}
		if (!Array.isArray(params.files) || params.files.length === 0) {
			throw new WorkflowGatewayError("INVALID_PARAMS", "git_commit requires files array");
		}
		return op;
	}
	if (op === "content_review_snapshot") {
		const allowed = new Set(["op", "phase", "plan", "summaryTitle", "summaryMd", "entry", "include"]);
		for (const key of Object.keys(params)) {
			if (!allowed.has(key))
				throw new WorkflowGatewayError(
					"INVALID_PARAMS",
					`field ${key} is not accepted for op=content_review_snapshot`,
				);
		}
		for (const field of ["phase", "plan", "summaryTitle", "summaryMd"]) {
			if (typeof params[field] !== "string" || params[field].trim().length === 0) {
				throw new WorkflowGatewayError("INVALID_PARAMS", `content_review_snapshot requires ${field}`);
			}
		}
		return op;
	}
	if (op === "content_review_record") {
		const allowed = new Set([
			"op",
			"phase",
			"plan",
			"status",
			"reviewer",
			"inputsHash",
			"findings",
			"exemptions",
			"summaryTitle",
			"summaryMd",
			"entry",
			"scope",
			"snapshotId",
		]);
		for (const key of Object.keys(params)) {
			if (!allowed.has(key))
				throw new WorkflowGatewayError(
					"INVALID_PARAMS",
					`field ${key} is not accepted for op=content_review_record`,
				);
		}
		for (const field of ["phase", "plan", "status", "reviewer"]) {
			if (typeof params[field] !== "string" || params[field].trim().length === 0) {
				throw new WorkflowGatewayError("INVALID_PARAMS", `content_review_record requires ${field}`);
			}
		}
		return op;
	}
	if (op === "contract_set") {
		const allowed = new Set(["op", "path", "contractMode", "mode"]);
		for (const key of Object.keys(params)) {
			if (!allowed.has(key))
				throw new WorkflowGatewayError("INVALID_PARAMS", `field ${key} is not accepted for op=contract_set`);
		}
		if (typeof params.path !== "string" || params.path.trim().length === 0) {
			throw new WorkflowGatewayError("INVALID_PARAMS", "contract_set requires path");
		}
		return op;
	}
	if (op === "convention_set") {
		for (const key of Object.keys(params)) {
			if (key !== "op" && key !== "key" && key !== "value") {
				throw new WorkflowGatewayError("INVALID_PARAMS", `field ${key} is not accepted for op=convention_set`);
			}
		}
		if (typeof params.key !== "string" || params.key.trim().length === 0)
			throw new WorkflowGatewayError("INVALID_PARAMS", "convention_set requires key");
		if (typeof params.value !== "string" || params.value.trim().length === 0)
			throw new WorkflowGatewayError("INVALID_PARAMS", "convention_set requires value");
		return op;
	}
	if (op === "health_fix_apply") {
		for (const key of Object.keys(params)) {
			if (key !== "op" && key !== "confirmationToken") {
				throw new WorkflowGatewayError("INVALID_PARAMS", `field ${key} is not accepted for op=health_fix_apply`);
			}
		}
		if (typeof params.confirmationToken !== "string" || params.confirmationToken.trim().length === 0) {
			throw new WorkflowGatewayError(
				"INVALID_PARAMS",
				"health_fix_apply requires confirmationToken from health_fix_preview",
			);
		}
		return op;
	}
	if (op === "deficiency_add") {
		const allowed = new Set([
			"op",
			"symptom",
			"expected",
			"actual",
			"evidence",
			"phase",
			"plan",
			"impact",
			"code",
			"surface",
			"repro",
			"status",
			"source",
		]);
		for (const key of Object.keys(params)) {
			if (!allowed.has(key))
				throw new WorkflowGatewayError("INVALID_PARAMS", `field ${key} is not accepted for op=deficiency_add`);
		}
		for (const field of ["symptom", "expected", "actual", "evidence"]) {
			if (typeof params[field] !== "string" || params[field].trim().length === 0) {
				throw new WorkflowGatewayError("INVALID_PARAMS", `deficiency_add requires ${field}`);
			}
		}
		return op;
	}
	if (op === "run_plan_update") {
		for (const key of Object.keys(params)) {
			if (key !== "op" && key !== "plan" && key !== "runPlanPatch") {
				throw new WorkflowGatewayError("INVALID_PARAMS", `field ${key} is not accepted for op=run_plan_update`);
			}
		}
		if (typeof params.plan !== "string" || params.plan.trim().length === 0) {
			throw new WorkflowGatewayError("INVALID_PARAMS", "run_plan_update requires plan");
		}
		if (!params.runPlanPatch || typeof params.runPlanPatch !== "object" || Array.isArray(params.runPlanPatch)) {
			throw new WorkflowGatewayError("INVALID_PARAMS", "run_plan_update requires runPlanPatch object");
		}
		return op;
	}
	if (op === "run_plan_brief") {
		const allowed = new Set([
			"op",
			"plan",
			"purpose",
			"role",
			"taskMode",
			"criterion",
			"ttl",
			"dispatchMode",
			"reusedExisting",
			"agentId",
			"dispatchReason",
			"constraintBasis",
			"reviewMode",
			"milestoneRisk",
			"isolationLevel",
			"rolesFile",
		]);
		for (const key of Object.keys(params)) {
			if (!allowed.has(key))
				throw new WorkflowGatewayError("INVALID_PARAMS", `field ${key} is not accepted for op=run_plan_brief`);
		}
		if (typeof params.plan !== "string" || params.plan.trim().length === 0) {
			throw new WorkflowGatewayError("INVALID_PARAMS", "run_plan_brief requires plan");
		}
		if (typeof params.purpose !== "string" || params.purpose.trim().length === 0) {
			throw new WorkflowGatewayError("INVALID_PARAMS", "run_plan_brief requires purpose");
		}
		if (params.ttl !== undefined && (!Number.isInteger(params.ttl) || params.ttl < 30 || params.ttl > 86400)) {
			throw new WorkflowGatewayError("INVALID_PARAMS", "run_plan_brief ttl must be integer 30..86400");
		}
		return op;
	}
	if (op === "archive_apply") {
		const allowed = new Set([
			"op",
			"phase",
			"plan",
			"plans",
			"slug",
			"reason",
			"merge",
			"unacceptedArchive",
			"expectedPlanSha256",
			"approvalQuote",
			"approvedAt",
		]);
		for (const key of Object.keys(params)) {
			if (!allowed.has(key))
				throw new WorkflowGatewayError("INVALID_PARAMS", `field ${key} is not accepted for op=archive_apply`);
		}
		if (typeof params.phase !== "string" || params.phase.trim().length === 0) {
			throw new WorkflowGatewayError("INVALID_PARAMS", "archive_apply requires phase");
		}
		if (!/^[0-9a-f]{64}$/i.test(String(params.expectedPlanSha256 ?? ""))) {
			throw new WorkflowGatewayError("INVALID_PARAMS", "archive_apply requires expectedPlanSha256 (64 hex)");
		}
		if (typeof params.approvalQuote !== "string" || params.approvalQuote.trim().length === 0) {
			throw new WorkflowGatewayError("INVALID_PARAMS", "archive_apply requires approvalQuote");
		}
		if (params.plan !== undefined && params.plans !== undefined) {
			throw new WorkflowGatewayError("INVALID_PARAMS", "archive_apply accepts plan or plans, not both");
		}
		return op;
	}
	const spec = APPLY_OP_FIELDS[op];
	if (!spec) {
		throw new WorkflowGatewayError("INVALID_PARAMS", `unknown workflow_apply op: ${String(op)}`);
	}
	const allowed = new Set(["op", ...spec.required, ...spec.optional]);
	for (const key of Object.keys(params)) {
		if (!allowed.has(key)) {
			throw new WorkflowGatewayError("INVALID_PARAMS", `field ${key} is not accepted for op=${op}`);
		}
	}
	for (const field of spec.required) {
		const value = params[field];
		if (typeof value !== "string" || value.trim().length === 0) {
			throw new WorkflowGatewayError("INVALID_PARAMS", `op=${op} requires non-empty ${field}`);
		}
	}
	if (params.subtypes !== undefined) {
		if (!Array.isArray(params.subtypes) || params.subtypes.some((v: any) => typeof v !== "string")) {
			throw new WorkflowGatewayError("INVALID_PARAMS", "subtypes must be a string array");
		}
	}
	return op;
}

export function applyResultSuccess(result: any): boolean {
	if (!result || typeof result !== "object") return false;
	if (result.ok === true || result.written === true) return true;
	if (result.ok === false || result.written === false) return false;
	if (result.error_code || (typeof result.error === "string" && result.error.length > 0)) return false;
	return true;
}

export function errorTextRaw(error: any) {
	if (error && typeof error.code === "string" && typeof error.message === "string") {
		return { schemaVersion: 1, error: { code: error.code, message: error.message }, readOnly: true };
	}
	const message = error instanceof Error ? error.message : String(error ?? "unknown error");
	return {
		schemaVersion: 1,
		error: { code: "INTERNAL_ERROR", message: message.slice(0, 300) },
		readOnly: true,
	};
}

export function errorText(error: any): any {
	return errorTextRaw(error);
}

export function splitCommandArgs(args: any): string[] {
	return String(args ?? "")
		.trim()
		.split(/\s+/)
		.filter(Boolean);
}

export function summarizePayload(payload: any): string {
	const text = JSON.stringify(payload ?? null, null, 2);
	return text.length > 1500 ? `${text.slice(0, 1499)}…` : text;
}

export function formatPlanSummaryRaw(plan: any): string {
	const lines = [
		`Workflow save plan (read-only; ready=${plan.readyToCommit === true}):`,
		`project=${plan.projectRoot ?? "?"} phase=${plan.phase ?? "?"} ` +
			`revision=${plan.preconditions?.phaseRevision ?? "?"} dirty=${String(plan.preconditions?.dirty)}`,
		`state: valid=${String(plan.preconditions?.stateValid)} diverged=${String(plan.preconditions?.stateDiverged)} ` +
			`mirror_pending=${String(plan.preconditions?.mirrorSyncPending)}`,
		`t6: provided=${String(plan.t6?.provided)} complete=${String(plan.t6?.complete)} ` +
			`closure_allowed=${String(plan.t6?.closureAllowed)} readback_ok=${String(plan.t6?.readback?.ok)}`,
		`deliveryCoverage: status=${plan.deliveryCoverage?.status ?? "unknown"} ` +
			`deliveries=${plan.deliveryCoverage?.summary?.deliveries ?? 0} unresolved=${plan.deliveryCoverage?.summary?.unresolvedCandidates ?? 0}`,
		`semanticAcceptance: status=${plan.semanticAcceptance?.status ?? "not_evaluated"} ` +
			`(authority=user; harness never infers acceptance)`,
	];
	const blockers = Array.isArray(plan.blockers) ? plan.blockers : [];
	if (blockers.length > 0) {
		lines.push(
			`blockers: ${blockers
				.slice(0, 8)
				.map((b: any) => `${b.code}(${b.detail ?? ""})`)
				.join("; ")}`,
		);
	} else {
		lines.push("blockers: none");
	}
	lines.push("note: plan creation is not authorization; commit requires explicit confirm and is CAS-guarded.");
	return lines.join("\n");
}

function formatReceiptSummaryRaw(summary: any): string {
	if (!summary) return "Workflow receipt unavailable.";
	const tx = summary.stateTransaction ?? {};
	const cov = summary.deliveryCoverage ?? {};
	const sem = summary.semanticAcceptance ?? {};
	return [
		`Workflow save receipt ${summary.opId}: status=${summary.status}`,
		`phase=${summary.phase ?? "?"} expected_revision=${tx.expectedRevision ?? "?"} ` +
			`committed_revision=${tx.committedRevision ?? "-"} dirty ${String(tx.dirtyBefore)} -> ${String(tx.dirtyAfter)}`,
		`deliveryCoverage=${cov.status ?? "?"} semanticAcceptance=${sem.status ?? "not_evaluated"}`,
		`readback=${summary.readback ? JSON.stringify(summary.readback) : "none"}`,
		summary.error ? `error=${summary.error.code}: ${summary.error.message}` : "error=none",
		`reconciled=${summary.reconciled === true}`,
	].join("\n");
}

function formatReconcileResultRaw(result: any): string {
	if (!result) return "Workflow reconcile unavailable.";
	if (result.ok !== true) {
		return `Workflow reconcile failed: ${result.error?.code ?? "ERROR"}: ${result.error?.message ?? ""}`;
	}
	const obs = result.observation;
	return [
		`Workflow reconcile ${result.receipt?.opId}: action=${result.action} changed=${result.changed === true}`,
		`receipt status=${result.receipt?.status}${obs ? ` observed dirty=${String(obs.dirty)} revision=${String(obs.revision)}` : ""}`,
		"no automatic retry was performed.",
	].join("\n");
}

export function formatPlanSummary(plan: any): string {
	return formatPlanSummaryRaw(plan);
}

export function formatReceiptSummary(summary: any): string {
	return formatReceiptSummaryRaw(summary);
}

export function formatReconcileResult(result: any): string {
	return formatReconcileResultRaw(result);
}

export function formatDiscussionBrief(view: any): string {
	const entries = Array.isArray(view?.entries) ? view.entries.slice(-5) : [];
	const lines = [
		`Workflow discussion phase=${view?.phase ?? "?"} exists=${view?.exists === true} count=${view?.count ?? 0} open=${view?.openCount ?? 0} corrupt=${view?.corrupt === true}`,
		...entries.map((e: any) => `- ${e.discussion_id} [${e.type}/${e.status}] ${e.summary}`),
	];
	if (Array.isArray(view?.errors) && view.errors.length > 0) {
		lines.push(
			`errors: ${view.errors
				.slice(0, 3)
				.map((e: any) => e.error_code)
				.join(",")}`,
		);
	}
	return lines.join("\n");
}

export function formatHealthSummary(view: any): string {
	const lines = [
		`PhysGo health (read-only): valid=${view.valid === true} mode=${view.mode ?? "?"} ` +
			`checks=${view.summary?.checksOk ?? 0}/${view.summary?.checksTotal ?? 0} ` +
			`report_items=${view.summary?.reportItems ?? 0} routing=${view.summary?.routing ?? 0}`,
	];
	for (const failed of (view.failedChecks ?? []).slice(0, 8)) {
		lines.push(`- FAIL ${failed.check}: ${failed.detail}`);
	}
	for (const item of (view.reportItems ?? []).slice(0, 5)) {
		lines.push(`- REPORT ${item.check}: ${item.detail}`);
	}
	for (const route of (view.routing ?? []).slice(0, 5)) {
		lines.push(`- ROUTE ${route.kind}/${route.route}: ${route.target} -> ${route.nextStep}`);
	}
	return lines.join("\n");
}
