import { approvedScope, hasFormalReceipt, materialRoot, materialWork, type TaskRef } from "./task.ts";
// CODE-PLAN five-section structural validation and product write path.
//
// Sections: functionalContract / verificationPlan / chunks / stopConditions /
// approval. Approval markers are parsed fail-closed: AI markers and acceptance
// declarations are rejected; approved requires an explicit user marker. The
// validated plan is persisted to phases/<phaseDir>/work/CODE-PLAN.md with
// confirmation, backup, atomic replacement and readback. planHash binds later
// CODE-LOG entries and review reports.

import type { ClockPort, ConfirmBinding, WorkflowActor, WorkflowResult } from "../contracts/ports.ts";

import { WorkflowOperationError } from "../contracts/ports.ts";

import type { WorkflowNode } from "../contracts/state.ts";

import { applyArtifactWrites, hashText, inspectArtifact } from "../derivation/fs-tx.ts";

import { findNode, findPhaseDirectory } from "../phase/index.ts";

import {
	EXPLICIT_FIELD_PATTERN,
	hasDefined,
	isPlaceholderOnly,
	isPlaceholderText,
	isPlainRecord,
	MARKDOWN_HEADING_PATTERN,
	meaningfulLines,
	normalizeApprover,
	normalizeKey,
	type PlainRecord,
	stripBullet,
} from "../plan-text.ts";
import { failFromError, okRead } from "../result.ts";

import { computeDigest, createDefaultClock, loadStateOrThrow } from "../state/owner.ts";

import { resolveStoragePaths, type StoragePaths } from "../storage/index.ts";

export const CODE_PLAN_FILENAME = "CODE-PLAN.md" as const;

export const CODE_PLAN_MAX_CHARS = 200_000;

export const CODE_PLAN_SECTIONS = [
	"functionalContract",
	"verificationPlan",
	"chunks",
	"stopConditions",
	"approval",
] as const;

export type CodePlanSection = (typeof CODE_PLAN_SECTIONS)[number];

export const CODE_PLAN_APPROVAL_STATUSES = ["pending", "approved", "missing", "invalid"] as const;

export type CodePlanApprovalStatus = (typeof CODE_PLAN_APPROVAL_STATUSES)[number];

export interface CodePlanValidation {
	readonly valid: boolean;
	readonly nodeKind: "code";
	readonly declaredNodeKind: string | null;
	readonly typeGate: "ok" | "missing" | "mismatch" | "invalid";
	readonly errors: readonly string[];
	readonly warnings: readonly string[];
	readonly requirements: readonly string[];
	readonly sections: Readonly<Record<CodePlanSection, boolean>>;
	readonly approvalStatus: CodePlanApprovalStatus;
	readonly approvedByUser: boolean;
	readonly approved: boolean;
}

export interface CodePlanRecord {
	readonly validation: CodePlanValidation;
	readonly content: string;
	readonly contentHash: string;
	readonly planId: string;
	readonly planPath: string;
	readonly planHash: string;
	readonly approved: boolean;
	readonly approvalStatus: CodePlanApprovalStatus;
	readonly approvedByUser: boolean;
	readonly warnings: readonly string[];
}

export interface CodePlanPreview {
	readonly previewDigest: string;
	readonly baseStateHash: string;
	readonly phaseId: string;
	readonly planId: string;
	readonly targetPath: string;
	readonly content: string;
	readonly contentHash: string;
	readonly planHash: string;
	readonly validation: CodePlanValidation;
	readonly sections: Readonly<Record<CodePlanSection, boolean>>;
	readonly approvalStatus: CodePlanApprovalStatus;
	readonly approvedByUser: boolean;
	readonly approved: boolean;
	readonly exists: boolean;
	readonly changed: boolean;
	readonly warnings: readonly string[];
	readonly summary: string;
}

const CODE_PLAN_INPUT_KEYS = new Set([
	"content",
	"nodeKind",
	"node_kind",
	"sections",
	"plan",
	"status",
	"approvalStatus",
	"approval_status",
	"approvalMarker",
	"approvedBy",
	"approved_by",
	"approval",
]);

const CODE_PLAN_SECTION_ALIASES: Readonly<Record<CodePlanSection, readonly string[]>> = {
	functionalContract: ["functionalcontract", "functioncontract", "contract", "功能契约", "功能合同"],
	verificationPlan: [
		"verificationplan",
		"verification",
		"testplan",
		"validationplan",
		"验证计划",
		"测试计划",
		"验证矩阵",
	],
	chunks: ["chunks", "chunk", "分块", "工作块"],
	stopConditions: ["stopconditions", "stopcondition", "stop", "nogo", "停止条件", "停工条件"],
	approval: [
		"approval",
		"approvalstatus",
		"approvalsection",
		"approval_section",
		"approvaltext",
		"approval_text",
		"approvedby",
		"批准",
		"审批",
		"批准状态",
		"审批状态",
	],
};

const CODE_PLAN_HEADING_PATTERNS: Readonly<Record<CodePlanSection, readonly RegExp[]>> = {
	functionalContract: [/functional[\s_-]*contract/i, /function[\s_-]*contract/i, /功能契约/, /功能合同/],
	verificationPlan: [/verification[\s_-]*plan/i, /test[\s_-]*plan/i, /验证计划/, /测试计划/, /验证矩阵/],
	chunks: [/^chunks?\b/i, /分块/, /工作块/],
	stopConditions: [/stop[\s_-]*conditions?/i, /no[\s_-]*go/i, /停止条件/, /停工条件/],
	approval: [/^approval\b/i, /^approved\b/i, /^approval[\s_-]*(?:section|status)?$/i, /批准/, /审批/],
};

function matchCodePlanHeading(heading: string): CodePlanSection | undefined {
	const text = heading.trim();
	const normalized = normalizeKey(text);
	for (const section of CODE_PLAN_SECTIONS) {
		if (CODE_PLAN_SECTION_ALIASES[section].includes(normalized)) return section;
	}
	for (const section of CODE_PLAN_SECTIONS) {
		if (CODE_PLAN_HEADING_PATTERNS[section].some((pattern) => pattern.test(text))) return section;
	}
	return undefined;
}

interface ExtractedSections {
	readonly present: Record<CodePlanSection, boolean>;
	readonly body: Record<CodePlanSection, string>;
}

function extractCodePlanSections(content: string): ExtractedSections {
	const lines = content.split(/\r?\n/);
	const headings: { index: number; level: number; text: string }[] = [];
	for (let index = 0; index < lines.length; index += 1) {
		const match = MARKDOWN_HEADING_PATTERN.exec(lines[index]);
		if (match) headings.push({ index, level: match[1].length, text: match[2].trim() });
	}
	const collected: Record<CodePlanSection, string[]> = {
		functionalContract: [],
		verificationPlan: [],
		chunks: [],
		stopConditions: [],
		approval: [],
	};
	const ranges: { start: number; end: number; section: CodePlanSection }[] = [];
	for (let h = 0; h < headings.length; h += 1) {
		const heading = headings[h];
		const section = matchCodePlanHeading(heading.text);
		if (!section) continue;
		let end = lines.length;
		for (let next = h + 1; next < headings.length; next += 1) {
			if (headings[next].level <= heading.level) {
				end = headings[next].index;
				break;
			}
		}
		collected[section].push(lines.slice(heading.index + 1, end).join("\n"));
		ranges.push({ start: heading.index + 1, end, section });
	}
	for (let index = 0; index < lines.length; index += 1) {
		const match = EXPLICIT_FIELD_PATTERN.exec(lines[index]);
		if (!match) continue;
		const normalized = normalizeKey(match[1]);
		const section = CODE_PLAN_SECTIONS.find((key) => CODE_PLAN_SECTION_ALIASES[key].includes(normalized));
		if (!section) continue;
		const inside = ranges.some((range) => range.section === section && index >= range.start && index < range.end);
		if (inside) continue;
		collected[section].push(section === "approval" ? lines[index].trim() : match[2].trim());
	}
	const present = {} as Record<CodePlanSection, boolean>;
	const body = {} as Record<CodePlanSection, string>;
	for (const section of CODE_PLAN_SECTIONS) {
		present[section] = collected[section].length > 0;
		body[section] = collected[section].join("\n");
	}
	return { present, body };
}

function normalizeStatusValue(raw: string): "approved" | "pending" | "invalid" {
	const normalized = raw.trim().toLowerCase();
	if (normalized.includes("accept") || normalized.includes("验收")) return "invalid";
	if (["approved", "approve", "批准", "已批准"].includes(normalized)) return "approved";
	if (
		[
			"pending",
			"pending_user",
			"pending-user",
			"pending approval",
			"draft",
			"requires_user",
			"requires user",
			"awaiting_user",
			"待批准",
			"草稿",
			"待用户批准",
		].includes(normalized)
	) {
		return "pending";
	}
	if (["rejected", "reject", "拒绝", "已拒绝"].includes(normalized)) return "invalid";
	return "invalid";
}

interface ParsedApproval {
	readonly status: CodePlanApprovalStatus;
	readonly approvedByUser: boolean;
	readonly approvalMarker: "user" | "ai" | null;
}

function parseCodePlanApproval(
	text: string,
	present: boolean,
	explicitStatuses: readonly string[],
	explicitMarkers: readonly string[],
	errors: string[],
	warnings: string[],
): ParsedApproval {
	if (!present && explicitStatuses.length === 0 && explicitMarkers.length === 0) {
		return { status: "missing", approvedByUser: false, approvalMarker: null };
	}
	const statusCandidates: string[] = [...explicitStatuses];
	const markerCandidates: string[] = [...explicitMarkers];
	let anyExplicit = explicitStatuses.length > 0 || explicitMarkers.length > 0;
	if (present) {
		if (isPlaceholderOnly(text)) {
			errors.push("CODE-PLAN approval section is empty or placeholder-only");
			return { status: "invalid", approvedByUser: false, approvalMarker: null };
		}
		if (/\b(?:accepted|acceptance)\b|验收/i.test(text)) {
			errors.push("CODE-PLAN approval cannot declare acceptance");
			return { status: "invalid", approvedByUser: false, approvalMarker: null };
		}
		const statusMatch =
			/(?:approval[\s_-]*status|approvalstatus|status|状态)\s*[:：]\s*([A-Za-z\u4e00-\u9fff_-]+)/i.exec(text);
		if (statusMatch) statusCandidates.push(statusMatch[1].trim());
		const bareApprovalMatch = /(?:^|\n)\s*approval\s*[:：]\s*([A-Za-z\u4e00-\u9fff_-]+)/i.exec(text);
		if (bareApprovalMatch) statusCandidates.push(bareApprovalMatch[1].trim());
		const approverMatch =
			/(?:approved[\s_-]*by|approvedby|approver|批准人|审批人)\s*[:：]\s*([A-Za-z\u4e00-\u9fff_-]+)/i.exec(text);
		if (approverMatch) markerCandidates.push(approverMatch[1].trim());
		else {
			const bareApprover = /\bapproved\s+by\s+([A-Za-z\u4e00-\u9fff_-]+)/i.exec(text);
			if (bareApprover) markerCandidates.push(bareApprover[1].trim());
		}
		if (!statusMatch && !bareApprovalMatch) {
			if (/\bapproved\b|已批准/i.test(text)) statusCandidates.push("approved");
			else if (/\b(?:pending|draft|awaiting|requires?\s+(?:explicit\s+)?user)\b|待批准|草稿/i.test(text)) {
				statusCandidates.push("pending");
			} else if (/\brejected\b|拒绝/i.test(text)) statusCandidates.push("rejected");
		}
		anyExplicit = true;
	}
	let status: CodePlanApprovalStatus = "pending";
	if (statusCandidates.length > 0) {
		let resolved: "approved" | "pending" | "invalid" = "pending";
		let saw = false;
		for (const candidate of statusCandidates) {
			const normalized = normalizeStatusValue(candidate);
			if (normalized === "invalid") {
				if (candidate.toLowerCase().includes("accept") || candidate.includes("验收")) {
					errors.push("CODE-PLAN approval cannot declare acceptance");
				} else if (["rejected", "reject", "拒绝", "已拒绝"].includes(candidate.toLowerCase())) {
					errors.push("CODE-PLAN approval is rejected");
				} else {
					errors.push(`unsupported CODE-PLAN approval status: ${candidate}`);
				}
				resolved = "invalid";
				break;
			}
			if (saw && resolved !== normalized) {
				errors.push("conflicting CODE-PLAN approval status declarations");
				resolved = "invalid";
				break;
			}
			resolved = normalized;
			saw = true;
		}
		if (resolved === "invalid") status = "invalid";
		else status = resolved;
	} else if (!anyExplicit) {
		status = "missing";
	} else {
		warnings.push("CODE-PLAN approval section does not declare an explicit status; treated as pending");
		status = "pending";
	}

	let marker: "user" | "ai" | null = null;
	if (markerCandidates.length > 0) {
		let resolved: "user" | "ai" | "invalid" | null = null;
		for (const candidate of markerCandidates) {
			const normalized = normalizeApprover(candidate);
			if (normalized === "invalid") {
				errors.push(`unsupported CODE-PLAN approver: ${candidate}`);
				resolved = "invalid";
				break;
			}
			if (resolved !== null && resolved !== normalized) {
				errors.push("conflicting CODE-PLAN approver declarations");
				resolved = "invalid";
				break;
			}
			resolved = normalized;
		}
		if (resolved === "invalid") {
			status = "invalid";
		} else {
			marker = resolved;
		}
	}
	if (marker === "ai") {
		errors.push("CODE-PLAN approval cannot be by ai (AI cannot self-approve)");
		status = "invalid";
	}
	if (status === "approved" && marker !== "user") {
		errors.push(
			"approved CODE-PLAN requires explicit user approval marker (approved_by: user / approvalMarker: user)",
		);
		status = "invalid";
	}
	if (status === "pending" && marker === "user") {
		errors.push("CODE-PLAN declares approved_by user but status is not approved");
		status = "invalid";
	}
	if (status === "invalid") return { status: "invalid", approvedByUser: false, approvalMarker: marker };
	return {
		status,
		approvedByUser: status === "approved" && marker === "user",
		approvalMarker: marker,
	};
}

function normalizeSectionsInput(raw: unknown, errors: string[]): Partial<Record<CodePlanSection, string>> | undefined {
	if (!isPlainRecord(raw)) {
		errors.push("CODE-PLAN sections must be an object with the five required sections");
		return undefined;
	}
	const out: Partial<Record<CodePlanSection, string>> = {};
	for (const [key, value] of Object.entries(raw)) {
		const lower = key.toLowerCase();
		if (lower === "accepted" || lower === "acceptance" || lower === "accept") {
			errors.push(`CODE-PLAN sections must not declare acceptance (${key})`);
			continue;
		}
		const normalized = normalizeKey(key);
		const section = CODE_PLAN_SECTIONS.find((item) => CODE_PLAN_SECTION_ALIASES[item].includes(normalized));
		if (!section) {
			errors.push(`unsupported CODE-PLAN section field: ${key}`);
			continue;
		}
		if (typeof value === "string") {
			out[section] = value;
			continue;
		}
		if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
			out[section] = value.map((item) => `- ${stripBullet(item as string)}`).join("\n");
			continue;
		}
		errors.push(`CODE-PLAN section ${key} must be a string or string array`);
	}
	for (const section of CODE_PLAN_SECTIONS) {
		if (out[section] === undefined) errors.push(`missing required section: ${section}`);
	}
	return out;
}

function renderSectionsMarkdown(sections: Partial<Record<CodePlanSection, string>>): string {
	const lines = ["# CODE-PLAN", ""];
	const headings: Record<CodePlanSection, string> = {
		functionalContract: "Functional Contract",
		verificationPlan: "Verification Plan",
		chunks: "Chunks",
		stopConditions: "Stop Conditions",
		approval: "Approval",
	};
	for (const section of CODE_PLAN_SECTIONS) {
		lines.push(`## ${headings[section]}`, "", (sections[section] ?? "").trim(), "");
	}
	return lines.join("\n");
}

interface CodePlanInputNormalized {
	readonly content: string | null;
	readonly validation: CodePlanValidation;
	readonly errors: readonly string[];
	readonly warnings: readonly string[];
}

function analyzeCodePlanInput(input: unknown): CodePlanInputNormalized {
	const errors: string[] = [];
	const warnings: string[] = [];
	if (!isPlainRecord(input)) {
		const validation: CodePlanValidation = {
			valid: false,
			nodeKind: "code",
			declaredNodeKind: null,
			typeGate: "invalid",
			errors: ["CODE-PLAN input must be an object"],
			warnings,
			requirements: [...CODE_PLAN_SECTIONS],
			sections: {
				functionalContract: false,
				verificationPlan: false,
				chunks: false,
				stopConditions: false,
				approval: false,
			},
			approvalStatus: "invalid",
			approvedByUser: false,
			approved: false,
		};
		return { content: null, validation, errors: validation.errors, warnings };
	}
	for (const key of Object.keys(input)) {
		const lower = key.toLowerCase();
		if (lower === "accepted" || lower === "acceptance" || lower === "accept") {
			errors.push(`CODE-PLAN input must not declare acceptance (${key})`);
			continue;
		}
		if (!CODE_PLAN_INPUT_KEYS.has(key)) errors.push(`unsupported CODE-PLAN input field: ${key}`);
	}

	let planObj: PlainRecord = {};
	if (hasDefined(input, "plan")) {
		const rawPlan = input.plan;
		if (typeof rawPlan === "string") {
			if (!hasDefined(input, "content")) input = { ...input, content: rawPlan };
		} else if (isPlainRecord(rawPlan)) {
			planObj = rawPlan;
			for (const key of Object.keys(rawPlan)) {
				if (["content", "sections", "status", "approvalStatus", "approval_status", "approvalMarker"].includes(key))
					continue;
				if (key.toLowerCase().includes("accept")) {
					errors.push(`CODE-PLAN plan object must not declare acceptance (${key})`);
					continue;
				}
				errors.push(`unsupported CODE-PLAN plan object field: ${key}`);
			}
		} else {
			errors.push("CODE-PLAN plan must be a string or object");
		}
	}
	const merged: PlainRecord = { ...(input as PlainRecord), ...planObj };
	let typeGate: "ok" | "missing" | "mismatch" | "invalid" = "ok";
	let declaredNodeKind: string | null = null;
	const nodeKind = merged.nodeKind ?? merged.node_kind;
	if (nodeKind !== undefined) {
		if (typeof nodeKind !== "string" || nodeKind.trim().length === 0) {
			typeGate = "invalid";
			errors.push("CODE-PLAN nodeKind must be a non-empty string");
		} else if (nodeKind !== "code") {
			typeGate = "mismatch";
			declaredNodeKind = nodeKind;
			errors.push(`CODE-PLAN requires node type code, got ${nodeKind}`);
		} else {
			typeGate = "ok";
			declaredNodeKind = "code";
		}
	}

	const sectionsRaw =
		merged.sections !== undefined ? merged.sections : planObj.sections !== undefined ? planObj.sections : undefined;
	let content: string | null = null;
	let parsedSections: ExtractedSections | null = null;
	if (sectionsRaw !== undefined) {
		const sections = normalizeSectionsInput(sectionsRaw, errors);
		if (sections) {
			content = renderSectionsMarkdown(sections);
			parsedSections = extractCodePlanSections(content);
		}
	} else {
		const rawContent = merged.content;
		if (typeof rawContent !== "string") {
			errors.push("CODE-PLAN content must be a string");
		} else if (rawContent.includes("\u0000")) {
			errors.push("CODE-PLAN content must not contain NUL");
		} else if (rawContent.length > CODE_PLAN_MAX_CHARS) {
			errors.push(`CODE-PLAN content exceeds ${CODE_PLAN_MAX_CHARS} chars`);
		} else if (rawContent.trim().length === 0) {
			errors.push("CODE-PLAN content must be non-empty");
		} else {
			content = rawContent;
			parsedSections = extractCodePlanSections(content);
		}
	}

	const sectionFlags: Record<CodePlanSection, boolean> = {
		functionalContract: false,
		verificationPlan: false,
		chunks: false,
		stopConditions: false,
		approval: false,
	};
	let approvalStatus: CodePlanApprovalStatus = "missing";
	let approvedByUser = false;
	if (parsedSections !== null) {
		if (isPlaceholderOnly(content ?? "")) {
			errors.push("CODE-PLAN content must not be placeholder-only");
		}
		for (const section of CODE_PLAN_SECTIONS) {
			if (!parsedSections.present[section]) {
				errors.push(`missing required section: ${section}`);
				continue;
			}
			const body = parsedSections.body[section];
			const lines = meaningfulLines(body);
			if (lines.length === 0) {
				errors.push(`section ${section} is empty`);
				continue;
			}
			if (lines.every(isPlaceholderText)) {
				errors.push(`section ${section} is placeholder-only`);
				continue;
			}
			sectionFlags[section] = true;
		}
		const explicitStatuses: string[] = [];
		const explicitMarkers: string[] = [];
		for (const source of [input as PlainRecord, planObj]) {
			for (const key of ["status", "approvalStatus", "approval_status"]) {
				const val = source[key];
				if (val === undefined) continue;
				if (typeof val !== "string" || val.trim().length === 0) {
					errors.push(`CODE-PLAN ${key} must be a non-empty string`);
				} else {
					explicitStatuses.push(val.trim());
				}
			}
			for (const key of ["approvalMarker", "approvedBy", "approved_by"]) {
				const val = source[key];
				if (val === undefined) continue;
				if (typeof val !== "string" || val.trim().length === 0) {
					errors.push(`CODE-PLAN ${key} must be a non-empty string`);
				} else {
					explicitMarkers.push(val.trim());
				}
			}
			const approvalObj = source.approval;
			if (approvalObj !== undefined) {
				if (!isPlainRecord(approvalObj)) {
					errors.push("CODE-PLAN approval must be an object");
				} else {
					for (const key of Object.keys(approvalObj)) {
						if (key.toLowerCase().includes("accept")) {
							errors.push(`CODE-PLAN approval must not declare acceptance (${key})`);
						} else if (
							!["status", "approvalStatus", "approvalMarker", "approvedBy", "approved_by"].includes(key)
						) {
							errors.push(`unsupported CODE-PLAN approval field: ${key}`);
						}
					}
					const st = approvalObj.status ?? approvalObj.approvalStatus;
					if (st !== undefined) {
						if (typeof st !== "string" || st.trim().length === 0) {
							errors.push("CODE-PLAN approval.status must be a non-empty string");
						} else explicitStatuses.push(st.trim());
					}
					const mk = approvalObj.approvalMarker ?? approvalObj.approvedBy ?? approvalObj.approved_by;
					if (mk !== undefined) {
						if (typeof mk !== "string" || mk.trim().length === 0) {
							errors.push("CODE-PLAN approval.approvedBy must be a non-empty string");
						} else explicitMarkers.push(mk.trim());
					}
				}
			}
		}
		const approval = parseCodePlanApproval(
			parsedSections.present.approval ? parsedSections.body.approval : "",
			parsedSections.present.approval,
			explicitStatuses,
			explicitMarkers,
			errors,
			warnings,
		);
		approvalStatus = approval.status;
		approvedByUser = approval.approvedByUser;
		if (approval.status === "missing") errors.push("missing required section: approval");
	}
	const valid = errors.length === 0 && typeGate !== "mismatch" && typeGate !== "invalid";
	const validation: CodePlanValidation = {
		valid,
		nodeKind: "code",
		declaredNodeKind,
		typeGate,
		errors,
		warnings,
		requirements: [...CODE_PLAN_SECTIONS],
		sections: sectionFlags,
		approvalStatus: valid ? approvalStatus : approvalStatus === "missing" ? "missing" : "invalid",
		approvedByUser: valid && approvedByUser,
		approved: valid && approvalStatus === "approved" && approvedByUser,
	};
	return { content, validation, errors, warnings };
}

/** Validate without throwing; returns the full validation report. */
export function validateCodePlanReport(input: unknown): CodePlanValidation {
	return analyzeCodePlanInput(input).validation;
}

function validatePhaseForCodePlan(node: WorkflowNode): void {
	if (node.kind !== "code") {
		throw new WorkflowOperationError("SCHEMA_INVALID", `CODE-PLAN requires a code phase, got ${node.kind}`, {
			phaseId: node.id,
			expected: "code",
			actual: node.kind,
			reason: "node_kind_mismatch",
		});
	}
	if (node.status === "accepted" || node.status === "archived") {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			`phase ${node.id} status ${node.status} does not allow CODE-PLAN writes`,
			{ phaseId: node.id, status: node.status, reason: "node_status_blocked" },
		);
	}
}

function buildCodePlanPreview(paths: StoragePaths, payload: PlainRecord, _clock: ClockPort): CodePlanPreview {
	const phaseId = payload.phaseId;
	if (typeof phaseId !== "string" || phaseId.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "code.plan requires phaseId");
	}
	const loaded = loadStateOrThrow(paths);
	const node = findNode(loaded.state, phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
	const phaseDir = findPhaseDirectory(paths, phaseId);
	if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${phaseId}`);
	validatePhaseForCodePlan(node);
	const rawInput: PlainRecord = {
		nodeKind: "code",
		...(payload.content !== undefined ? { content: payload.content } : {}),
		...(payload.sections !== undefined ? { sections: payload.sections } : {}),
		...(payload.plan !== undefined ? { plan: payload.plan } : {}),
		...(payload.status !== undefined ? { status: payload.status } : {}),
		...(payload.approvalMarker !== undefined ? { approvalMarker: payload.approvalMarker } : {}),
	};
	const analyzed = analyzeCodePlanInput(rawInput);
	const validation = analyzed.validation;
	if (!validation.valid || analyzed.content === null) {
		const code = validation.typeGate === "mismatch" ? "SCHEMA_INVALID" : "INVALID_INPUT";
		throw new WorkflowOperationError(code, `CODE-PLAN failed validation: ${validation.errors[0] ?? "invalid plan"}`, {
			errors: validation.errors,
			sections: validation.sections,
			approvalStatus: validation.approvalStatus,
			typeGate: validation.typeGate,
		});
	}
	const content = analyzed.content;
	const contentHash = hashText(content);
	const planId =
		typeof payload.planId === "string" && payload.planId.length > 0
			? payload.planId
			: (node.keyInfo.currentPlan ?? `${node.id}-01`);
	const targetPath = `${materialWork(materialRoot(paths, node, phaseDir.relativePath, payload, true))}/${CODE_PLAN_FILENAME}`;
	const existing = inspectArtifact(paths, targetPath, CODE_PLAN_MAX_CHARS * 4);
	const warnings = [...validation.warnings];
	if (existing.exists && existing.contentHash !== contentHash) {
		warnings.push(`${targetPath} exists; overwrite requires confirmation and creates a backup`);
	}
	const changed = existing.content !== content;
	const previewDigest = computeDigest({
		targetPath: targetPath,
		op: "code.plan.preview-v1",
		phaseId: node.id,
		planId,
		contentHash,
		approvalStatus: validation.approvalStatus,
		approved: validation.approved,
		existingHash: existing.contentHash,
		baseStateHash: loaded.stateHash,
	});
	return {
		previewDigest,
		baseStateHash: loaded.stateHash,
		phaseId: node.id,
		planId,
		targetPath,
		content,
		contentHash,
		planHash: contentHash,
		validation,
		sections: validation.sections,
		approvalStatus: validation.approvalStatus,
		approvedByUser: validation.approvedByUser,
		approved: validation.approved,
		exists: existing.exists,
		changed,
		warnings,
		summary: `${existing.exists ? "update" : "write"} CODE-PLAN (${validation.approvalStatus}) for phase ${node.id} at ${targetPath}`,
	};
}

export function previewCodePlan(
	projectRoot: string,
	payload: Record<string, unknown>,
	options: { readonly clock?: ClockPort } = {},
): WorkflowResult<CodePlanPreview> {
	try {
		const paths = resolveStoragePaths(projectRoot);
		const clock = options.clock ?? createDefaultClock();
		return okRead(buildCodePlanPreview(paths, payload, clock));
	} catch (error) {
		return failFromError(error);
	}
}

export async function applyCodePlan(
	projectRoot: string,
	payload: Record<string, unknown>,
	confirm: ConfirmBinding,
	actor: WorkflowActor,
	options: { readonly clock?: ClockPort } = {},
): Promise<WorkflowResult<Record<string, unknown>>> {
	const clock = options.clock ?? createDefaultClock();
	try {
		if (actor.kind === "ai") {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"CODE-PLAN apply requires a user or owner actor; ai is not allowed",
			);
		}
		const paths = resolveStoragePaths(projectRoot);
		const preview = buildCodePlanPreview(paths, payload, clock);
		if (preview.approved && actor.kind !== "user") {
			throw new WorkflowOperationError("INVALID_INPUT", "approved CODE-PLAN requires a host user actor");
		}
		const phaseDir = findPhaseDirectory(paths, preview.phaseId);
		if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found: ${preview.phaseId}`);
		const writeResult = await applyArtifactWrites({
			paths,
			clock,
			op: `code.plan.${preview.approvalStatus}`,
			baseStateHash: preview.baseStateHash,
			confirm,
			previewDigest: preview.previewDigest,
			recheckPreview: () => {
				const fresh = buildCodePlanPreview(paths, payload, clock);
				return { previewDigest: fresh.previewDigest, baseStateHash: fresh.baseStateHash };
			},
			writes: [{ relativePath: preview.targetPath, content: preview.content }],
			createDirs: [preview.targetPath.slice(0, preview.targetPath.lastIndexOf("/"))],
		});
		if (!writeResult.ok) return writeResult;
		return {
			ok: true,
			outcome: "committed",
			data: {
				phaseId: preview.phaseId,
				planId: preview.planId,
				targetPath: preview.targetPath,
				planPath: preview.targetPath,
				content: preview.content,
				contentHash: preview.contentHash,
				planHash: preview.planHash,
				validation: preview.validation,
				sections: preview.sections,
				approvalStatus: preview.approvalStatus,
				approvedByUser: preview.approvedByUser,
				approved: preview.approved,
				changed: writeResult.data.changed,
				written: writeResult.data.written,
				readbackVerified: writeResult.data.readbackVerified,
				...(writeResult.data.backupRef ? { backupRef: writeResult.data.backupRef } : {}),
				warnings: preview.warnings,
			},
		};
	} catch (error) {
		return failFromError(error);
	}
}

export interface ReadCodePlanResult {
	readonly exists: boolean;
	readonly targetPath: string;
	readonly content: string | null;
	readonly contentHash: string | null;
	readonly validation: CodePlanValidation | null;
	readonly approved: boolean;
	readonly approvalStatus: CodePlanApprovalStatus;
	readonly warnings: readonly string[];
}

export function readCodePlan(paths: StoragePaths, phaseId: string, payload: TaskRef = {}): ReadCodePlanResult {
	const node = findNode(loadStateOrThrow(paths).state, phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
	const phaseDir = findPhaseDirectory(paths, phaseId);
	if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${phaseId}`);
	const targetPath = `${materialWork(materialRoot(paths, node, phaseDir.relativePath, payload))}/${CODE_PLAN_FILENAME}`;
	const artifact = inspectArtifact(paths, targetPath, CODE_PLAN_MAX_CHARS * 4);
	if (!artifact.exists || artifact.content === null) {
		return {
			exists: false,
			targetPath,
			content: null,
			contentHash: null,
			validation: null,
			approved: false,
			approvalStatus: "missing",
			warnings: [`${targetPath} does not exist`],
		};
	}
	const validation = validateCodePlanReport({ content: artifact.content, nodeKind: "code" });
	const warnings = [...validation.warnings];
	if (!validation.valid) warnings.push(...validation.errors);
	return {
		exists: true,
		targetPath,
		content: artifact.content,
		contentHash: artifact.contentHash,
		validation,
		approved: validation.approved,
		approvalStatus: validation.approvalStatus,
		warnings,
	};
}

export interface ResolvedCodePlanForExecution extends CodePlanRecord {
	readonly planId: string;
	readonly planPath: string;
	readonly planHash: string;
}

/** Resolve an existing approved CODE-PLAN (work/CODE-PLAN.md or approved PLAN fallback). */
export function resolveApprovedCodePlanForExecution(
	paths: StoragePaths,
	node: WorkflowNode,
	payload: TaskRef = {},
): Pick<ResolvedCodePlanForExecution, "planId" | "planPath" | "planHash" | "warnings"> {
	if (node.kind !== "code") {
		throw new WorkflowOperationError("SCHEMA_INVALID", `code execution requires a code phase, got ${node.kind}`, {
			phaseId: node.id,
			expected: "code",
			actual: node.kind,
			reason: "node_kind_mismatch",
		});
	}
	if (node.status === "accepted" || node.status === "archived") {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			`phase ${node.id} status ${node.status} does not allow code execution records`,
			{ phaseId: node.id, status: node.status, reason: "node_status_blocked" },
		);
	}
	if (hasFormalReceipt(paths, node) && (node.keyInfo.planState === "approved" || node.keyInfo.planState === "running"))
		return approvedScope(paths, node);
	const workPlan = readCodePlan(paths, node.id, payload);
	if (workPlan.exists) {
		if (!workPlan.approved || !workPlan.contentHash)
			throw new WorkflowOperationError("SCHEMA_INVALID", "CODE-PLAN is not user-approved; execution refused", {
				phaseId: node.id,
				planPath: workPlan.targetPath,
				reason: "plan_not_approved",
				errors: workPlan.validation?.errors,
			});
		return {
			planId: typeof payload.planId === "string" ? payload.planId : (node.keyInfo.currentPlan ?? `${node.id}-01`),
			planPath: workPlan.targetPath,
			planHash: workPlan.contentHash,
			warnings: workPlan.warnings,
		};
	}

	throw new WorkflowOperationError(
		"SCHEMA_INVALID",
		`code phase ${node.id} requires an approved CODE-PLAN before execution (planState ${node.keyInfo.planState})`,
		{ phaseId: node.id, planState: node.keyInfo.planState, reason: "plan_missing" },
	);
}
