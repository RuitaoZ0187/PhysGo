// Closed semantic op contract for Full v2 tools (wf-tools-v2; P0 ops plus
// Full capability ops). Pure host-side validation: no filesystem/network/
// process/Pi imports.

import { createHash } from "node:crypto";

export const WORKFLOW_TOOL_SCHEMA_VERSION = 2 as const;

export const WORKFLOW_TOOL_CONTRACT_VERSION = "wf-tools-v2" as const;

export const P0_READ_OPS = ["resume", "inspect", "health", "review"] as const;

export const FULL_READ_OPS = ["audit"] as const;

export const READ_OPS = [...P0_READ_OPS, ...FULL_READ_OPS] as const;

export type WorkflowReadOp = (typeof READ_OPS)[number];

export const P0_APPLY_OPS = ["init", "plan", "advance", "save", "record", "discuss", "close", "archive"] as const;

export const FULL_APPLY_OPS = [
	"review",
	"literature",
	"derivation",
	"code",
	"manuscript",
	"connector",
	"run-plan",
	"maintain",
] as const;

export const APPLY_OPS = [...P0_APPLY_OPS, ...FULL_APPLY_OPS] as const;

export type WorkflowApplyOp = (typeof APPLY_OPS)[number];

export const INSPECT_TARGETS = [
	"state",
	"phase",
	"plan",
	"roadmap",
	"context",
	"project",
	"discussion",
	"records",
	"archive",
	"guides",
	"logic-memory",
	"references",
	"capabilities",
	"connectors",
	"manuscript",
	"literature",
	"derivation",
	"code",
	"run-plan",
	"conventions",
	"deficiencies",
	"reminders",
	"profile",
] as const;

export const INSPECT_RECORD_KINDS = ["result", "negative", "review", "close", "checkpoint", "claim-source"] as const;

export const RECORD_TYPES = [
	"result",
	"negative",
	"discussion",
	"checkpoint",
	"review",
	"claim-source",
	"reference",
	"guide",
] as const;

export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
	"actor",
	"confirm",
	"approval",
	"approvals",
	"approvalToken",
	"approvedBy",
	"previewDigest",
	"baseStateHash",
	"inputDigest",
	"stateHash",
	"currentStateHash",
	"permissionRoot",
	"workspaceRoot",
	"projectRoot",
	"engineBin",
	"shell",
	"command",
	"env",
	"sessionId",
]);

type PlainObject = Record<string, unknown>;

export type ValidationResult<T> =
	| { readonly ok: true; readonly value: T }
	| { readonly ok: false; readonly code: "INVALID_INPUT" | "PATH_DENIED"; readonly message: string };

export function isPlainObject(value: unknown): value is PlainObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sanitizeText(value: unknown, max: number): string {
	const raw = typeof value === "string" ? value : String(value ?? "");
	const cleaned = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").trim();
	return cleaned.length <= max ? cleaned : `${cleaned.slice(0, Math.max(0, max - 1))}…`;
}

// The full reviewed text stays available in Details. Retain the ending, where
// scientific summaries often state limitations and unresolved conditions.
export function decisionExcerpt(text: string) {
	const chars = Array.from(text.replace(/\s+/gu, " ").trim());
	return chars.length <= 360 ? chars.join("") : chars.slice(0, 230).join("") + " … " + chars.slice(-120).join("");
}
function sortValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortValue);
	if (isPlainObject(value)) {
		const sorted: PlainObject = {};
		for (const key of Object.keys(value).sort()) sorted[key] = sortValue(value[key]);
		return sorted;
	}
	return value;
}

export function canonicalJson(value: unknown): string {
	return JSON.stringify(sortValue(value));
}

export function inputDigest(input: unknown): string {
	return `sha256:${createHash("sha256").update(canonicalJson(input)).digest("hex")}`;
}

export function validateNoForbiddenKeys(value: unknown, path = "$"): ValidationResult<null> {
	if (Array.isArray(value)) {
		for (const [index, item] of value.entries()) {
			const checked = validateNoForbiddenKeys(item, `${path}[${index}]`);
			if (!checked.ok) return checked;
		}
		return { ok: true, value: null };
	}
	if (!isPlainObject(value)) return { ok: true, value: null };
	for (const key of Object.keys(value)) {
		if (FORBIDDEN_KEYS.has(key)) {
			return {
				ok: false,
				code: "INVALID_INPUT",
				message: `forbidden model-supplied field: ${path}.${key} (host constructs identity/confirmation/roots)`,
			};
		}
		const checked = validateNoForbiddenKeys(value[key], `${path}.${key}`);
		if (!checked.ok) return checked;
	}
	return { ok: true, value: null };
}

function checkAllowedKeys(obj: PlainObject, allowed: ReadonlySet<string>, label: string): ValidationResult<null> {
	for (const key of Object.keys(obj)) {
		if (!allowed.has(key)) {
			return { ok: false, code: "INVALID_INPUT", message: `unknown field for ${label}: ${key}` };
		}
	}
	return { ok: true, value: null };
}

const READ_PAYLOAD_KEYS: Readonly<Record<WorkflowReadOp, ReadonlySet<string>>> = {
	resume: new Set(["phaseId"]),
	inspect: new Set([
		"taskId",
		"scheduler",
		"jobId",
		"target",
		"phaseId",
		"planId",
		"recordId",
		"recordKind",
		"packageId",
		"action",
		"query",
		"currentOnly",
		"includeArchived",
		"computeDir",
		"guide",
		"limit",
		"runId",
		"kind",
		"topic",
		"name",
		"id",
		"connector",
		"projectId",
		"alias",
		"remotePath",
		"maxOutputBytes",
		"status",
		"scriptPath",
		"scriptSha256",
		"args",
		"section",
		"directions",
		"methods",
		"includeInactive",
		"profileId",
		"since",
	]),
	health: new Set(["scope", "phaseId", "includeInfo"]),
	review: new Set(["phaseId", "kind"]),
	audit: new Set([
		"kind",
		"phaseId",
		"path",
		"target",
		"source",
		"reportText",
		"sourceText",
		"referenceText",
		"tolerance",
		"whitelist",
		"glossary",
		"entries",
		"limit",
		"strict",
		"recordId",
		"computeDir",
		"expected",
		"observedPaths",
		"samples",
		"overlaps",
		"limits",
		"declaredOutputColumns",
		"reportedLogs",
	]),
};

export interface ValidatedReadInput {
	readonly op: WorkflowReadOp;
	readonly payload: PlainObject;
}

export function validateReadToolInput(raw: unknown): ValidationResult<ValidatedReadInput> {
	if (!isPlainObject(raw)) return { ok: false, code: "INVALID_INPUT", message: "tool input must be an object" };
	const top = checkAllowedKeys(raw, new Set(["op", "payload"]), "workflow_read");
	if (!top.ok) return top;
	if (typeof raw.op !== "string" || !(READ_OPS as readonly string[]).includes(raw.op)) {
		return { ok: false, code: "INVALID_INPUT", message: `workflow_read op must be one of ${READ_OPS.join("|")}` };
	}
	const op = raw.op as WorkflowReadOp;
	let payload: PlainObject = {};
	if (raw.payload !== undefined) {
		if (!isPlainObject(raw.payload))
			return { ok: false, code: "INVALID_INPUT", message: "payload must be an object" };
		payload = raw.payload;
	}
	const forbidden = validateNoForbiddenKeys(payload, "$.payload");
	if (!forbidden.ok) return forbidden;
	const allowed = READ_PAYLOAD_KEYS[op];
	const keys = checkAllowedKeys(payload, allowed, `read.${op}`);
	if (!keys.ok) return keys;
	if (op === "inspect") {
		if (typeof payload.target !== "string" || !(INSPECT_TARGETS as readonly string[]).includes(payload.target)) {
			return {
				ok: false,
				code: "INVALID_INPUT",
				message: `inspect.target must be one of ${INSPECT_TARGETS.join("|")}`,
			};
		}
		if (
			payload.recordKind !== undefined &&
			(typeof payload.recordKind !== "string" ||
				!(INSPECT_RECORD_KINDS as readonly string[]).includes(payload.recordKind))
		) {
			return {
				ok: false,
				code: "INVALID_INPUT",
				message: `inspect.recordKind must be one of ${INSPECT_RECORD_KINDS.join("|")}`,
			};
		}
		if (
			payload.action !== undefined &&
			(typeof payload.action !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(payload.action))
		) {
			return { ok: false, code: "INVALID_INPUT", message: "inspect.action must be a safe lowercase action" };
		}
		for (const field of ["directions", "methods"] as const) {
			if (
				payload[field] !== undefined &&
				(!Array.isArray(payload[field]) || (payload[field] as unknown[]).some((item) => typeof item !== "string"))
			) {
				return { ok: false, code: "INVALID_INPUT", message: `inspect.${field} must be an array of strings` };
			}
		}
		if (payload.includeInactive !== undefined && typeof payload.includeInactive !== "boolean") {
			return { ok: false, code: "INVALID_INPUT", message: "inspect.includeInactive must be boolean" };
		}
		for (const field of ["profileId", "since"] as const) {
			if (payload[field] !== undefined && typeof payload[field] !== "string") {
				return { ok: false, code: "INVALID_INPUT", message: `inspect.${field} must be a string` };
			}
		}
		if (
			payload.limit !== undefined &&
			(typeof payload.limit !== "number" ||
				!Number.isInteger(payload.limit) ||
				payload.limit < 1 ||
				payload.limit > 100)
		) {
			return { ok: false, code: "INVALID_INPUT", message: "inspect.limit must be an integer 1..100" };
		}
		if (
			payload.projectId !== undefined &&
			(payload.target !== "connectors" ||
				payload.connector !== "overleaf" ||
				payload.action !== "diff" ||
				typeof payload.projectId !== "string" ||
				!/^[0-9a-f]{24}$/i.test(payload.projectId))
		) {
			return {
				ok: false,
				code: "INVALID_INPUT",
				message: "inspect.projectId requires an Overleaf diff and a 24-hex project ID",
			};
		}
		for (const field of ["connector", "alias", "status"] as const) {
			if (payload[field] !== undefined && typeof payload[field] !== "string") {
				return { ok: false, code: "INVALID_INPUT", message: `inspect.${field} must be a string` };
			}
		}
		if (payload.remotePath !== undefined && typeof payload.remotePath !== "string") {
			return { ok: false, code: "INVALID_INPUT", message: "inspect.remotePath must be a string" };
		}
		for (const field of ["scriptPath", "scriptSha256"] as const) {
			if (payload[field] !== undefined && typeof payload[field] !== "string") {
				return { ok: false, code: "INVALID_INPUT", message: `inspect.${field} must be a string` };
			}
		}
		if (
			payload.args !== undefined &&
			(!Array.isArray(payload.args) || payload.args.some((arg) => typeof arg !== "string"))
		) {
			return { ok: false, code: "INVALID_INPUT", message: "inspect.args must be an array of strings" };
		}
		if (
			payload.maxOutputBytes !== undefined &&
			(typeof payload.maxOutputBytes !== "number" ||
				!Number.isInteger(payload.maxOutputBytes) ||
				payload.maxOutputBytes < 1 ||
				payload.maxOutputBytes > 16_777_216)
		) {
			return { ok: false, code: "INVALID_INPUT", message: "inspect.maxOutputBytes must be an integer 1..16777216" };
		}
	}
	if (op === "review") {
		if (typeof payload.phaseId !== "string" || payload.phaseId.length === 0) {
			return { ok: false, code: "INVALID_INPUT", message: "review.phaseId is required" };
		}
		if (payload.kind !== undefined && typeof payload.kind !== "string") {
			return { ok: false, code: "INVALID_INPUT", message: "review.kind must be a string" };
		}
	}
	if (op === "health") {
		if (payload.scope !== undefined && payload.scope !== "project" && payload.scope !== "phase") {
			return { ok: false, code: "INVALID_INPUT", message: "health.scope must be project|phase" };
		}
		if (payload.includeInfo !== undefined && typeof payload.includeInfo !== "boolean") {
			return { ok: false, code: "INVALID_INPUT", message: "health.includeInfo must be boolean" };
		}
	}
	if (op === "audit") {
		const auditKinds = [
			"citation",
			"units",
			"tex",
			"translation",
			"report-numbers",
			"claim-source",
			"manuscript-evidence",
			"computation",
		];
		if (typeof payload.kind !== "string" || !auditKinds.includes(payload.kind)) {
			return { ok: false, code: "INVALID_INPUT", message: `audit.kind must be one of ${auditKinds.join("|")}` };
		}
		if (payload.phaseId !== undefined && (typeof payload.phaseId !== "string" || payload.phaseId.length === 0)) {
			return { ok: false, code: "INVALID_INPUT", message: "audit.phaseId must be a non-empty string" };
		}
		if (
			payload.limit !== undefined &&
			(typeof payload.limit !== "number" ||
				!Number.isInteger(payload.limit) ||
				payload.limit < 1 ||
				payload.limit > 100)
		) {
			return { ok: false, code: "INVALID_INPUT", message: "audit.limit must be an integer 1..100" };
		}
		if (payload.kind === "computation") {
			if (typeof payload.computeDir !== "string" || payload.computeDir.length === 0) {
				return {
					ok: false,
					code: "INVALID_INPUT",
					message: "audit.computation requires computeDir configured id",
				};
			}
			if (!Array.isArray(payload.expected)) {
				return {
					ok: false,
					code: "INVALID_INPUT",
					message: "audit.computation requires expected slot array",
				};
			}
			for (const field of [
				"observedPaths",
				"samples",
				"overlaps",
				"declaredOutputColumns",
				"reportedLogs",
			] as const) {
				if (payload[field] !== undefined && !Array.isArray(payload[field])) {
					return {
						ok: false,
						code: "INVALID_INPUT",
						message: `audit.computation.${field} must be an array`,
					};
				}
			}
		}
	}
	if (
		op === "resume" &&
		payload.phaseId !== undefined &&
		(typeof payload.phaseId !== "string" || payload.phaseId.length === 0)
	) {
		return { ok: false, code: "INVALID_INPUT", message: "resume.phaseId must be a non-empty string" };
	}
	return { ok: true, value: { op, payload } };
}

const APPLY_PAYLOAD_KEYS: Readonly<Record<WorkflowApplyOp, ReadonlySet<string>>> = {
	init: new Set(["project", "git"]),
	plan: new Set(["phaseId", "planId", "content", "targetPlanState", "action", "phase"]),
	advance: new Set(["phaseId", "transition", "action", "reason", "phase", "slug", "title", "kind", "oneLine"]),
	save: new Set([
		"merge",
		"phaseId",
		"planId",
		"focus",
		"keyResult",
		"nextStep",
		"handoff",
		"contextEntry",
		"todos",
		"synthesis",
		"guide",
		"livingDoc",
		"oneLine",
		"methodSummary",
		"codeSummary",
		"dataSummary",
		"addLimit",
		"addNegative",
		"focusPhaseId",
		"records",
		"files",
		"message",
		"referenceNotes",
	]),
	discuss: new Set(["action", "phaseId", "discussionId", "title", "summary", "body", "status", "refs"]),
	record: new Set([
		"type",
		"phaseId",
		"planId",
		"description",
		"equation",
		"units",
		"validity",
		"outcome",
		"verified",
		"verifiedNote",
		"evidenceRefs",
		"refs",
		"select",
		"kind",
		"status",
		"summary",
		"reason",
		"scope",
		"reconsiderIf",
		"supersedes",
		"reopens",
		"raw",
		"rawMarkdown",
		"assumptions",
		"open",
		"done",
		"next",
		"claim",
		"claimId",
		"statementId",
		"verdict",
		"locator",
		"source",
		"notes",
		"findings",
		"uncovered",
		"machineChecks",
		"key",
		"metadata",
		"sourceRef",
		"content",
		"topic",
		"mode",
		"title",
		"authors",
		"author",
		"year",
		"venue",
		"journal",
		"doi",
		"arxiv",
		"eprint",
		"url",
		"mainContent",
		"main",
		"update",
		"expectedExistingHash",
		"version",
		"sourceKind",
		"readDepth",
		"quote",
		"context",
		"retrievedAt",
		"contentHash",
		"entryType",
		"limitations",
		"unresolved",
		"criteria",
		"provenance",
		"staleReasons",
		"reviewerDispatchId",
		"reviewMode",
		"independenceClaimed",
		"sameSource",
		"planCriteria",
	]),
	close: new Set([
		"phaseId",
		"planId",
		"summary",
		"verdict",
		"conditions",
		"limitations",
		"unresolved",
		"negativeResults",
		"evidenceRefs",
		"assessmentSummary",
		"workCompletion",
		"science",
		"summaryMarkdown",
		"note",
		"acceptanceScope",
		"outcome",
	]),
	archive: new Set([
		"memory",
		"action",
		"type",
		"phaseId",
		"scope",
		"reason",
		"allowUnaccepted",
		"unacceptedReason",
		"recordIds",
		"before",
		"keepRecent",
		"packageId",
		"targetPhaseId",
	]),
	review: new Set([
		"action",
		"phaseId",
		"planId",
		"kind",
		"mode",
		"target",
		"criteria",
		"evidence",
		"verdict",
		"findings",
		"uncovered",
		"waived",
		"summary",
		"scope",
		"reviewer",
		"report",
		"content",
		"files",
		"topic",
		"packet",
		"assignments",
		"quorum",
		"seats",
		"seatCount",
		"seatPreset",
		"seatMode",
		"onlineChecks",
		"freshContext",
		"handoff",
		"pointer",
		"pointers",
		"text",
		"notes",
		"provenance",
		"limitations",
		"unresolved",
		"outcome",
		"planCriteria",
		"reviewerDispatchId",
		"reviewMode",
		"independenceClaimed",
		"sameSource",
		"staleReasons",
	]),
	literature: new Set([
		"action",
		"phaseId",
		"query",
		"topic",
		"limit",
		"source",
		"sources",
		"entries",
		"references",
		"update",
		"scope",
		"claims",
		"claimIds",
		"window",
		"findings",
		"decision",
		"classifications",
		"candidate",
		"outline",
		"sections",
		"mode",
		"report",
		"title",
		"notes",
		"includeRaw",
		"path",
		"key",
		"section",
		"content",
		"expectedExistingHash",
	]),
	derivation: new Set([
		"taskId",
		"action",
		"phaseId",
		"planId",
		"content",
		"brief",
		"status",
		"approvalMarker",
		"mode",
		"verdict",
		"claim",
		"steps",
		"assumptions",
		"limits",
		"proof",
		"report",
		"findings",
		"uncovered",
		"evidenceRefs",
		"summary",
		"result",
		"next",
		"open",
		"outcome",
		"checked",
		"proofMarker",
		"reviewer",
		"sameSource",
		"blindSpot",
		"projectionHash",
		"contextFresh",
		"candidateVisible",
		"conventions",
		"locator",
		"version",
	]),
	code: new Set([
		"taskId",
		"action",
		"phaseId",
		"planId",
		"content",
		"sections",
		"commands",
		"entry",
		"outcome",
		"stdout",
		"stderr",
		"exitCode",
		"evidenceRefs",
		"locator",
		"findings",
		"scope",
		"computeDir",
		"expectedHash",
		"section",
		"line",
		"replacement",
		"reason",
		"backupId",
		"run",
		"plan",
		"summary",
		"notes",
		"inputFiles",
		"outputFiles",
		"command",
		"params",
		"cwd",
		"artifacts",
		"samples",
		"jobId",
	]),
	manuscript: new Set([
		"action",
		"phaseId",
		"mode",
		"depth",
		"title",
		"slug",
		"path",
		"content",
		"section",
		"brief",
		"intake",
		"target",
		"source",
		"ledger",
		"glossary",
		"terminology",
		"expectedHash",
		"tool",
		"command",
		"engine",
		"main",
		"textCheck",
		"visual",
		"firstPage",
		"lastPage",
		"maxPages",
		"timeoutMs",
		"backupId",
		"notes",
		"files",
		"language",
		"polish",
		"outputPath",
		"overwrite",
	]),
	connector: new Set([
		"direction",
		"connector",
		"action",
		"phaseId",
		"target",
		"alias",
		"projectId",
		"label",
		"localRoot",
		"rebind",
		"files",
		"paths",
		"pathsToPush",
		"pathsToPull",
		"remotePath",
		"localPath",
		"content",
		"command",
		"args",
		"script",
		"plan",
		"planId",
		"approvalId",
		"reason",
		"message",
		"scope",
		"expectedHash",
		"dryRun",
		"timeoutMs",
		"outputCap",
		"conflictPolicy",
		"backupId",
		"planClass",
		"summary",
		"expectedEffect",
		"commands",
		"pathsToStage",
		"notes",
		"actionClass",
		"planDigest",
		"fingerprint",
		"targetIdentity",
		"targetFingerprint",
		"receipt",
		"remoteCommands",
		"managedSection",
		"line",
		"maxOutputBytes",
		"planAction",
		"scriptPath",
		"scriptSha256",
		"allowedArgs",
		"registrationId",
		"overwrite",
		"description",
	]),
	"run-plan": new Set([
		"independent",
		"action",
		"phaseId",
		"planId",
		"runId",
		"objective",
		"brief",
		"budget",
		"roles",
		"role",
		"dispatch",
		"dispatchId",
		"result",
		"report",
		"reason",
		"outcome",
		"unknown",
		"reconcile",
		"checkpoint",
		"notes",
		"taskMode",
		"summary",
		"status",
		"filesWritten",
		"evidence",
		"error",
		"remaining",
		"budgetId",
		"multiPlan",
		"conditions",
		"reviewOf",
		"criterionIds",
		"reviewMode",
		"verdict",
		"affectedCriteria",
		"affectedDispatchIds",
		"state",
		"paused",
		"criteria",
		"limitations",
		"gaps",
		"unresolved",
		"pauseReason",
		"progressKey",
		"advanced",
	]),
	maintain: new Set([
		"action",
		"phaseId",
		"reason",
		"content",
		"conventions",
		"contract",
		"deficiency",
		"type",
		"severity",
		"summary",
		"reminderId",
		"text",
		"response",
		"links",
		"path",
		"packageId",
		"backupId",
		"dryRun",
		"notes",
		"id",
		"headings",
		"terms",
		"kind",
		"entry",
		"profile",
		"profileId",
		"directions",
		"methods",
		"applicability",
		"conditions",
		"limits",
		"origin",
		"status",
		"text",
		"supersedes",
		"supersededBy",
		"expectedRevision",
		"reviewedAt",
		"since",
		"includeInactive",
		"deliverables",
	]),
};

export interface ValidatedApplyInput {
	readonly op: WorkflowApplyOp;
	readonly payload: PlainObject;
}

export function validateApplyToolInput(raw: unknown): ValidationResult<ValidatedApplyInput> {
	if (!isPlainObject(raw)) return { ok: false, code: "INVALID_INPUT", message: "tool input must be an object" };
	const top = checkAllowedKeys(raw, new Set(["op", "payload"]), "workflow_apply");
	if (!top.ok) return top;
	if (typeof raw.op !== "string" || !(APPLY_OPS as readonly string[]).includes(raw.op)) {
		return { ok: false, code: "INVALID_INPUT", message: `workflow_apply op must be one of ${APPLY_OPS.join("|")}` };
	}
	const op = raw.op as WorkflowApplyOp;
	if (!isPlainObject(raw.payload)) {
		return { ok: false, code: "INVALID_INPUT", message: "workflow_apply payload must be an object" };
	}
	const payload = raw.payload;
	const forbidden = validateNoForbiddenKeys(payload, "$.payload");
	if (!forbidden.ok) return forbidden;
	const allowed = APPLY_PAYLOAD_KEYS[op];
	const keys = checkAllowedKeys(payload, allowed, `apply.${op}`);
	if (!keys.ok) return keys;
	if (op === "init") {
		if (!isPlainObject(payload.project)) {
			return { ok: false, code: "INVALID_INPUT", message: "init.project must be an object {name, mode?}" };
		}
		const projectKeys = checkAllowedKeys(payload.project, new Set(["name", "mode"]), "init.project");
		if (!projectKeys.ok) return projectKeys;
		if (typeof payload.project.name !== "string" || payload.project.name.trim().length === 0) {
			return { ok: false, code: "INVALID_INPUT", message: "init.project.name is required" };
		}
		if (
			payload.project.mode !== undefined &&
			payload.project.mode !== "standard" &&
			payload.project.mode !== "free"
		) {
			return { ok: false, code: "INVALID_INPUT", message: "init.project.mode must be standard|free" };
		}
		if (payload.git !== undefined && typeof payload.git !== "boolean") {
			return { ok: false, code: "INVALID_INPUT", message: "init.git must be boolean" };
		}
	}
	if (op === "discuss") {
		const action = payload.action;
		if (action !== "add" && action !== "append" && action !== "update") {
			return { ok: false, code: "INVALID_INPUT", message: "discuss.action must be add|append|update" };
		}
		if (payload.phaseId !== undefined && (typeof payload.phaseId !== "string" || payload.phaseId.length === 0)) {
			return { ok: false, code: "INVALID_INPUT", message: "discuss.phaseId must be a non-empty string" };
		}
		if ((action === "append" || action === "update") && typeof payload.discussionId !== "string") {
			return { ok: false, code: "INVALID_INPUT", message: "discuss append/update requires discussionId" };
		}
		for (const key of ["phaseId", "discussionId", "title", "summary", "body", "status"] as const) {
			if (payload[key] !== undefined && typeof payload[key] !== "string") {
				return { ok: false, code: "INVALID_INPUT", message: `discuss.${key} must be a string` };
			}
		}
		if (
			payload.refs !== undefined &&
			(!Array.isArray(payload.refs) || payload.refs.some((item) => typeof item !== "string"))
		) {
			return { ok: false, code: "INVALID_INPUT", message: "discuss.refs must be an array of strings" };
		}
		if (action === "add" && typeof payload.title !== "string") {
			return { ok: false, code: "INVALID_INPUT", message: "discuss add requires title" };
		}
	}
	if (op === "plan") {
		if (typeof payload.phaseId !== "string" || payload.phaseId.length === 0) {
			return { ok: false, code: "INVALID_INPUT", message: "plan.phaseId is required" };
		}
		if (
			payload.targetPlanState !== undefined &&
			payload.targetPlanState !== "draft" &&
			payload.targetPlanState !== "approved"
		) {
			return { ok: false, code: "INVALID_INPUT", message: "plan.targetPlanState must be draft|approved" };
		}
		if (payload.action !== undefined && payload.action !== "draft" && payload.action !== "approve") {
			return { ok: false, code: "INVALID_INPUT", message: "plan.action must be draft|approve" };
		}
		if (payload.phase !== undefined) {
			if (!isPlainObject(payload.phase))
				return { ok: false, code: "INVALID_INPUT", message: "plan.phase must be an object" };
			const phaseKeys = checkAllowedKeys(payload.phase, new Set(["slug", "title", "kind"]), "plan.phase");
			if (!phaseKeys.ok) return phaseKeys;
		}
	}
	if (op === "advance") {
		if (payload.phaseId !== undefined && (typeof payload.phaseId !== "string" || payload.phaseId.length === 0)) {
			return { ok: false, code: "INVALID_INPUT", message: "advance.phaseId must be a non-empty string" };
		}
		const transition = payload.transition ?? payload.action;
		if (typeof transition !== "string" || transition.length === 0) {
			return { ok: false, code: "INVALID_INPUT", message: "advance.transition is required" };
		}
	}
	if (op === "save") {
		if (payload.referenceNotes !== undefined) {
			if (!Array.isArray(payload.referenceNotes) || payload.referenceNotes.length > 50) {
				return {
					ok: false,
					code: "INVALID_INPUT",
					message: "save.referenceNotes must be an array of at most 50 objects",
				};
			}
			const noteKeys = new Set(["key", "section", "content", "expectedExistingHash"]);
			for (const [index, item] of payload.referenceNotes.entries()) {
				if (!isPlainObject(item)) {
					return {
						ok: false,
						code: "INVALID_INPUT",
						message: `save.referenceNotes[${index}] must be an object`,
					};
				}
				for (const key of Object.keys(item)) {
					if (!noteKeys.has(key)) {
						return {
							ok: false,
							code: "INVALID_INPUT",
							message: `save.referenceNotes[${index}] has unknown field: ${key}`,
						};
					}
				}
				for (const key of ["key", "section", "content"] as const) {
					if (typeof item[key] !== "string" || item[key].trim().length === 0) {
						return {
							ok: false,
							code: "INVALID_INPUT",
							message: `save.referenceNotes[${index}].${key} must be a non-empty string`,
						};
					}
				}
				if (item.expectedExistingHash !== undefined && typeof item.expectedExistingHash !== "string") {
					return {
						ok: false,
						code: "INVALID_INPUT",
						message: `save.referenceNotes[${index}].expectedExistingHash must be a string`,
					};
				}
			}
		}
		if (payload.records !== undefined) {
			if (!Array.isArray(payload.records) || payload.records.length > 200) {
				return {
					ok: false,
					code: "INVALID_INPUT",
					message: "save.records must be an array of at most 200 objects",
				};
			}
			const recordKeys = new Set(["id", "kind", "status", "summary", "version", "refs", "at", "phaseId", "source"]);
			for (const [index, item] of payload.records.entries()) {
				if (!isPlainObject(item)) {
					return { ok: false, code: "INVALID_INPUT", message: `save.records[${index}] must be an object` };
				}
				for (const key of Object.keys(item)) {
					if (!recordKeys.has(key)) {
						return {
							ok: false,
							code: "INVALID_INPUT",
							message: `save.records[${index}] has unknown field: ${key}`,
						};
					}
				}
				if (typeof item.id !== "string" || typeof item.kind !== "string" || typeof item.status !== "string") {
					return {
						ok: false,
						code: "INVALID_INPUT",
						message: `save.records[${index}] requires string id/kind/status`,
					};
				}
				if (typeof item.summary !== "string") {
					return { ok: false, code: "INVALID_INPUT", message: `save.records[${index}].summary must be a string` };
				}
				for (const key of ["version", "at", "phaseId", "source"] as const) {
					if (
						item[key] !== undefined &&
						typeof item[key] !== "string" &&
						!(key === "version" && typeof item[key] === "number")
					) {
						return {
							ok: false,
							code: "INVALID_INPUT",
							message: `save.records[${index}].${key} has an invalid type`,
						};
					}
				}
				if (
					item.refs !== undefined &&
					(!Array.isArray(item.refs) || item.refs.some((ref) => typeof ref !== "string"))
				) {
					return {
						ok: false,
						code: "INVALID_INPUT",
						message: `save.records[${index}].refs must be an array of strings`,
					};
				}
			}
		}
		if (payload.files !== undefined) {
			if (
				!Array.isArray(payload.files) ||
				payload.files.length === 0 ||
				payload.files.length > 100 ||
				payload.files.some((item) => typeof item !== "string" || item.trim().length === 0)
			) {
				return {
					ok: false,
					code: "INVALID_INPUT",
					message: "save.files must be a non-empty array of at most 100 paths",
				};
			}
		}
		if (
			payload.message !== undefined &&
			(typeof payload.message !== "string" || payload.message.trim().length === 0)
		) {
			return { ok: false, code: "INVALID_INPUT", message: "save.message must be a non-empty string" };
		}
	}
	if (op === "record") {
		if (typeof payload.type !== "string" || !(RECORD_TYPES as readonly string[]).includes(payload.type)) {
			return { ok: false, code: "INVALID_INPUT", message: `record.type must be one of ${RECORD_TYPES.join("|")}` };
		}
		if (payload.type === "guide") {
			if (typeof payload.topic !== "string" || typeof payload.content !== "string") {
				return { ok: false, code: "INVALID_INPUT", message: "record.guide requires topic and content" };
			}
		} else if (
			payload.type !== "reference" &&
			(typeof payload.phaseId !== "string" || payload.phaseId.length === 0)
		) {
			return { ok: false, code: "INVALID_INPUT", message: `record.${String(payload.type)} requires phaseId` };
		}
	}
	if (op === "close") {
		if (typeof payload.phaseId !== "string" || payload.phaseId.length === 0) {
			return { ok: false, code: "INVALID_INPUT", message: "close.phaseId is required" };
		}
		if (payload.science !== undefined) {
			if (!isPlainObject(payload.science))
				return { ok: false, code: "INVALID_INPUT", message: "close.science must be an object" };
			const scienceKeys = checkAllowedKeys(
				payload.science,
				new Set(["assessment", "summary", "limits", "open", "evidenceRefs"]),
				"close.science",
			);
			if (!scienceKeys.ok) return scienceKeys;
		}
	}
	if (op === "archive") {
		const action = payload.action;
		const normalized =
			typeof action === "string" && ["phase", "records", "history"].includes(action) ? "archive" : action;
		if (normalized !== "archive" && normalized !== "restore") {
			return {
				ok: false,
				code: "INVALID_INPUT",
				message: "archive.action must be archive|restore (or legacy phase|records|history)",
			};
		}
		if (normalized === "archive") {
			const type = payload.type ?? (action !== "archive" ? action : undefined);
			if (type !== "phase" && type !== "records" && type !== "history") {
				return { ok: false, code: "INVALID_INPUT", message: "archive.type must be phase|records|history" };
			}
		}
		if (normalized === "restore" && (typeof payload.packageId !== "string" || payload.packageId.length === 0)) {
			return { ok: false, code: "INVALID_INPUT", message: "archive restore requires packageId" };
		}
	}
	if ((FULL_APPLY_OPS as readonly string[]).includes(op)) {
		if (typeof payload.action !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(payload.action)) {
			return { ok: false, code: "INVALID_INPUT", message: `${op}.action must be a safe lowercase action` };
		}
		if (op === "connector") {
			if (payload.connector !== "overleaf" && payload.connector !== "ssh" && payload.connector !== "git") {
				return { ok: false, code: "INVALID_INPUT", message: "connector.connector must be overleaf|ssh|git" };
			}
		}
		if ((op === "derivation" || op === "code") && typeof payload.phaseId !== "string" && !payload.computeDir) {
			return {
				ok: false,
				code: "INVALID_INPUT",
				message: `${op}.phaseId is required (or computeDir for logic-memory actions)`,
			};
		}
	}
	return { ok: true, value: { op, payload } };
}
