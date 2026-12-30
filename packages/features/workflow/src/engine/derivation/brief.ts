import { materialRoot, materialWork, type TaskRef } from "../code/task.ts";
// PHYSICS-BRIEF structural validation and product write path.
//
// Free-form Markdown or structured input is validated against the minimal
// derivation brief requirements (problem / conventions-or-assumptions / route /
// pre-registered branches / blind boundaries / approval). Approval status is
// draft|pending_user|approved|rejected with an explicit user marker; AI markers
// are rejected and approval is never fabricated by the engine. Persistence goes
// to phases/<phaseDir>/work/PHYSICS-BRIEF.{md,json} with confirmation, backup,
// atomic write and readback.

import type { ClockPort, ConfirmBinding, WorkflowActor, WorkflowResult } from "../contracts/ports.ts";

import { WorkflowOperationError } from "../contracts/ports.ts";

import type { WorkflowNode } from "../contracts/state.ts";

import { findNode, findPhaseDirectory } from "../phase/index.ts";

import {
	EXPLICIT_FIELD_PATTERN,
	hasDefined,
	isPlaceholderOnly,
	isPlaceholderText,
	isPlainRecord,
	MARKDOWN_HEADING_PATTERN,
	normalizeApprover,
	normalizeKey,
	type PlainRecord,
	stripBullet,
} from "../plan-text.ts";
import { failFromError, okRead } from "../result.ts";

import { computeDigest, createDefaultClock, loadStateOrThrow } from "../state/owner.ts";

import { resolveStoragePaths, type StoragePaths } from "../storage/index.ts";

import {
	applyArtifactWrites,
	formatArtifactJson,
	hashText,
	inspectArtifact,
	resolveNoSymlinkProjectPath,
} from "./fs-tx.ts";

import { computeDerivationStaleReasons, currentDerivationHashes, type DerivationStaleReason } from "./staleness.ts";

export const DERIVATION_BRIEF_SCHEMA_VERSION = "pg-derivation-brief-1" as const;

export const DERIVATION_BRIEF_MD_FILENAME = "PHYSICS-BRIEF.md" as const;

export const DERIVATION_BRIEF_JSON_FILENAME = "PHYSICS-BRIEF.json" as const;

export const DERIVATION_BRIEF_MAX_CHARS = 200_000;

export const DERIVATION_BRIEF_REQUIREMENTS = [
	"problem",
	"conventions_or_assumptions",
	"route",
	"preRegisteredBranches",
	"blindBoundaries",
	"approval",
] as const;

export const DERIVATION_BRIEF_STATUSES = ["draft", "pending_user", "approved", "rejected"] as const;

export type DerivationBriefStatus = (typeof DERIVATION_BRIEF_STATUSES)[number];

export interface DerivationBriefFields {
	readonly problem: string;
	readonly conventions: readonly string[];
	readonly assumptions: readonly string[];
	readonly route: string;
	readonly preRegisteredBranches: readonly string[];
	readonly blindBoundaries: readonly string[];
}

export interface DerivationBriefValidation {
	readonly valid: boolean;
	readonly nodeKind: "derivation";
	readonly declaredNodeKind: string | null;
	readonly typeGate: "ok" | "missing" | "mismatch" | "invalid";
	readonly errors: readonly string[];
	readonly warnings: readonly string[];
	readonly missing: readonly string[];
	readonly requirements: readonly string[];
	readonly approvalStatus: DerivationBriefStatus | "missing" | "invalid";
	readonly approvalMarker: "user" | "ai" | null;
	readonly approvedByUser: boolean;
	readonly readyToExecute: boolean;
	readonly fields?: DerivationBriefFields;
}

export interface DerivationBriefRecord {
	readonly schemaVersion: typeof DERIVATION_BRIEF_SCHEMA_VERSION;
	readonly phaseId: string;
	readonly planId: string;
	readonly status: DerivationBriefStatus;
	readonly approvalMarker: "user" | "ai" | null;
	readonly approvedByUser: boolean;
	readonly readyToExecute: boolean;
	readonly requirements: readonly string[];
	readonly fields: DerivationBriefFields;
	readonly contentHash: string;
	readonly filePath: string;
	readonly metadataPath: string;
	readonly updatedAt: string;
	/** Hash of state/conventions.json when this brief was recorded (optional for legacy records). */
	readonly conventionsHash?: string | null;
	/** Current PLAN path/hash when this brief was recorded (optional for legacy records). */
	readonly planPath?: string | null;
	readonly planHash?: string | null;
	/** State hash when this brief was recorded (optional for legacy records). */
	readonly baseStateHash?: string | null;
}

export interface DerivationBriefPreview {
	readonly phaseId: string;
	readonly planId: string;
	readonly status: DerivationBriefStatus;
	readonly approvalStatus: DerivationBriefStatus;
	readonly approvalMarker: "user" | "ai" | null;
	readonly approvedByUser: boolean;
	readonly readyToExecute: boolean;
	readonly valid: true;
	readonly requirements: readonly string[];
	readonly fields: DerivationBriefFields;
	readonly warnings: readonly string[];
	readonly targetPath: string;
	readonly metadataPath: string;
	readonly content: string;
	readonly metadataContent: string;
	readonly contentHash: string;
	readonly briefHash: string;
	readonly conventionsHash: string | null;
	readonly planPath: string | null;
	readonly planHash: string | null;
	readonly staleReasons: readonly DerivationStaleReason[];
	readonly record: DerivationBriefRecord;
	readonly exists: boolean;
	readonly changed: boolean;
	readonly previewDigest: string;
	readonly baseStateHash: string;
	readonly summary: string;
	readonly validation: DerivationBriefValidation;
}

type BriefSectionKey =
	| "problem"
	| "conventions"
	| "assumptions"
	| "route"
	| "preRegisteredBranches"
	| "blindBoundaries"
	| "approval";

const BRIEF_FIELD_KEYS = [
	"problem",
	"conventions",
	"assumptions",
	"route",
	"preRegisteredBranches",
	"blindBoundaries",
] as const;

const BRIEF_SECTIONS: readonly BriefSectionKey[] = [...BRIEF_FIELD_KEYS, "approval"];

const BRIEF_SECTION_ALIASES: Readonly<Record<BriefSectionKey, readonly string[]>> = {
	problem: ["problem", "researchquestion", "question", "问题"],
	conventions: ["conventions", "convention", "约定", "约定或假设"],
	assumptions: ["assumptions", "assumption", "假设", "假设或约定"],
	route: ["route", "approach", "method", "路线", "方法"],
	preRegisteredBranches: [
		"preregisteredbranches",
		"preregisteredbranch",
		"preregistered",
		"branches",
		"branch",
		"预注册分支",
		"分支",
	],
	blindBoundaries: [
		"blindboundaries",
		"blindboundary",
		"blindboundariesandlimits",
		"blindboundary",
		"盲推边界",
		"盲推",
	],
	approval: ["approval", "approvalstatus", "approvedby", "批准", "审批", "批准状态", "审批状态"],
};

const BRIEF_HEADING_PATTERNS: Readonly<Record<BriefSectionKey, readonly RegExp[]>> = {
	problem: [/problem/i, /research\s*question/i, /问题/],
	conventions: [/conventions?/i, /约定/],
	assumptions: [/assumptions?/i, /假设/],
	route: [/route/i, /approach/i, /路线/],
	preRegisteredBranches: [/pre[-\s]*registered/i, /branches?/i, /预注册分支/, /分支/],
	blindBoundaries: [/blind[-\s]*(?:inference|derivation|analysis)?[-\s]*boundar/i, /盲推边界/, /盲推/],
	approval: [/approval/i, /approved/i, /批准/, /审批/],
};

const WRAPPER_ALLOWED = new Set([
	"content",
	"nodeKind",
	"node_kind",
	"brief",
	"status",
	"approvalStatus",
	"approval_status",
	"approvalMarker",
	"approvedBy",
	"approved_by",
	"approval",
	...BRIEF_FIELD_KEYS,
	"pre_registered_branches",
	"blind_boundaries",
]);

const BRIEF_OBJECT_ALLOWED = new Set([...WRAPPER_ALLOWED, "content"]);

function matchBriefHeading(heading: string): BriefSectionKey | undefined {
	const text = heading.trim();
	const normalized = normalizeKey(text);
	for (const section of BRIEF_SECTIONS) {
		if (BRIEF_SECTION_ALIASES[section].includes(normalized)) return section;
	}
	for (const section of BRIEF_SECTIONS) {
		if (BRIEF_HEADING_PATTERNS[section].some((pattern) => pattern.test(text))) return section;
	}
	return undefined;
}

interface ExtractedBrief {
	readonly present: Record<BriefSectionKey, boolean>;
	readonly lines: Record<BriefSectionKey, string[]>;
}

function extractBriefContent(content: string): ExtractedBrief {
	const present = {} as Record<BriefSectionKey, boolean>;
	const lines = {} as Record<BriefSectionKey, string[]>;
	for (const section of BRIEF_SECTIONS) {
		present[section] = false;
		lines[section] = [];
	}
	const contentLines = content.split(/\r?\n/);
	const headings: { index: number; level: number; section?: BriefSectionKey }[] = [];
	for (let index = 0; index < contentLines.length; index += 1) {
		const match = MARKDOWN_HEADING_PATTERN.exec(contentLines[index]);
		if (!match) continue;
		const section = matchBriefHeading(match[2]);
		headings.push({ index, level: match[1].length, ...(section ? { section } : {}) });
	}
	const headingRanges: { start: number; end: number; section: BriefSectionKey }[] = [];
	for (let h = 0; h < headings.length; h += 1) {
		const heading = headings[h];
		if (!heading.section) continue;
		let end = contentLines.length;
		for (let next = h + 1; next < headings.length; next += 1) {
			if (headings[next].level <= heading.level) {
				end = headings[next].index;
				break;
			}
		}
		const body = contentLines.slice(heading.index + 1, end);
		present[heading.section] = true;
		lines[heading.section].push(...body);
		headingRanges.push({ start: heading.index + 1, end, section: heading.section });
	}
	for (let index = 0; index < contentLines.length; index += 1) {
		const match = EXPLICIT_FIELD_PATTERN.exec(contentLines[index]);
		if (!match) continue;
		const normalized = normalizeKey(match[1]);
		const section = BRIEF_SECTIONS.find((key) => BRIEF_SECTION_ALIASES[key].includes(normalized));
		if (!section) continue;
		const inHeading = headingRanges.some(
			(range) => range.section === section && index >= range.start && index < range.end,
		);
		if (inHeading) continue;
		present[section] = true;
		lines[section].push(section === "approval" ? contentLines[index].trim() : match[2].trim());
	}
	return { present, lines };
}

function normalizeListRaw(raw: unknown, field: string, errors: string[]): string[] {
	const rawItems: unknown[] = Array.isArray(raw) ? raw : [raw];
	const values: string[] = [];
	for (const item of rawItems) {
		if (typeof item !== "string") {
			errors.push(`PHYSICS-BRIEF field ${field} entries must be strings`);
			continue;
		}
		if (item.includes("\u0000")) {
			errors.push(`PHYSICS-BRIEF field ${field} must not contain NUL`);
			continue;
		}
		for (const line of item.split(/\r?\n/)) {
			const stripped = stripBullet(line);
			if (stripped.length === 0) continue;
			if (isPlaceholderText(stripped)) {
				errors.push(`PHYSICS-BRIEF field ${field} is placeholder-only`);
				continue;
			}
			values.push(stripped);
		}
	}
	return values;
}

function normalizeScalarRaw(raw: unknown, field: string, errors: string[]): string | undefined {
	if (typeof raw !== "string") {
		errors.push(`PHYSICS-BRIEF field ${field} must be a string`);
		return undefined;
	}
	if (raw.includes("\u0000")) {
		errors.push(`PHYSICS-BRIEF field ${field} must not contain NUL`);
		return undefined;
	}
	const lines = raw
		.split(/\r?\n/)
		.map((line) => stripBullet(line))
		.filter((line) => line.length > 0);
	if (lines.length === 0 || lines.every((line) => isPlaceholderText(line))) {
		errors.push(`PHYSICS-BRIEF field ${field} must be non-empty and non-placeholder`);
		return undefined;
	}
	return lines.join(" ");
}

function normalizeStatus(raw: string): DerivationBriefStatus | "invalid" {
	const normalized = raw.trim().toLowerCase();
	if (normalized.includes("accept") || normalized.includes("验收") || normalized.includes("accepted")) {
		return "invalid";
	}
	if (["approved", "approve", "批准", "已批准", "approved_by_user", "user_approved"].includes(normalized)) {
		return "approved";
	}
	if (["draft", "草稿", "initial"].includes(normalized)) return "draft";
	if (
		[
			"pending",
			"pending_user",
			"pending-user",
			"pending user",
			"pending_approval",
			"requires_user",
			"requires user",
			"waiting_user",
			"待批准",
			"待用户批准",
			"待定",
		].includes(normalized)
	) {
		return "pending_user";
	}
	if (["rejected", "reject", "拒绝", "已拒绝"].includes(normalized)) return "rejected";
	return "invalid";
}

function readAlias(record: PlainRecord, keys: readonly string[], label: string, errors: string[]): unknown {
	let found: unknown;
	let foundKey: string | undefined;
	for (const key of keys) {
		if (!hasDefined(record, key)) continue;
		if (foundKey !== undefined) {
			errors.push(`duplicate PHYSICS-BRIEF field aliases: ${foundKey}/${key}`);
		}
		found = record[key];
		foundKey = key;
	}
	if (foundKey === undefined) return undefined;
	if (typeof found === "string" && found.includes("\u0000")) {
		errors.push(`${label} must not contain NUL`);
	}
	return found;
}

function collectRecordFields(record: PlainRecord, label: string, errors: string[]): void {
	for (const key of Object.keys(record)) {
		const lower = key.toLowerCase();
		if (lower === "accepted" || lower === "acceptance" || lower === "accept") {
			errors.push(`${label} must not declare acceptance (${key})`);
			continue;
		}
		if (!BRIEF_OBJECT_ALLOWED.has(key)) {
			errors.push(`unsupported PHYSICS-BRIEF field in ${label}: ${key}`);
		}
	}
}

interface AnalyzedBrief {
	readonly validation: DerivationBriefValidation;
	readonly content: string | null;
	readonly status: DerivationBriefStatus | null;
	readonly marker: "user" | "ai" | null;
}

function analyzeBriefInput(input: unknown): AnalyzedBrief {
	const errors: string[] = [];
	const warnings: string[] = [];
	const missing: string[] = [];
	if (!isPlainRecord(input)) {
		const validation: DerivationBriefValidation = {
			valid: false,
			nodeKind: "derivation",
			declaredNodeKind: null,
			typeGate: "invalid",
			errors: ["PHYSICS-BRIEF input must be an object"],
			warnings,
			missing,
			requirements: [...DERIVATION_BRIEF_REQUIREMENTS],
			approvalStatus: "invalid",
			approvalMarker: null,
			approvedByUser: false,
			readyToExecute: false,
		};
		return { validation, content: null, status: null, marker: null };
	}
	collectRecordFields(input, "input", errors);
	let briefObj: PlainRecord = {};
	if (hasDefined(input, "brief")) {
		const rawBrief = input.brief;
		if (typeof rawBrief === "string") {
			briefObj = { content: rawBrief };
		} else if (isPlainRecord(rawBrief)) {
			collectRecordFields(rawBrief, "brief", errors);
			briefObj = rawBrief;
		} else if (rawBrief !== undefined) {
			errors.push("PHYSICS-BRIEF brief must be an object or string");
		}
	}
	const merged: PlainRecord = { ...input, ...briefObj };
	if (hasDefined(input, "status") && hasDefined(briefObj, "status") && input.status !== briefObj.status) {
		errors.push("conflicting PHYSICS-BRIEF status declarations");
	}
	if (
		hasDefined(input, "approvalMarker") &&
		hasDefined(briefObj, "approvalMarker") &&
		input.approvalMarker !== briefObj.approvalMarker
	) {
		errors.push("conflicting PHYSICS-BRIEF approvalMarker declarations");
	}
	const contentRaw = readAlias(merged, ["content"], "PHYSICS-BRIEF content", errors);
	let content: string | null = null;
	if (contentRaw !== undefined) {
		if (typeof contentRaw !== "string") {
			errors.push("PHYSICS-BRIEF content must be a string");
		} else if (contentRaw.includes("\u0000")) {
			errors.push("PHYSICS-BRIEF content must not contain NUL");
		} else if (contentRaw.length > DERIVATION_BRIEF_MAX_CHARS) {
			errors.push(`PHYSICS-BRIEF content exceeds ${DERIVATION_BRIEF_MAX_CHARS} chars`);
		} else {
			content = contentRaw;
		}
	}

	let typeGate: "ok" | "missing" | "mismatch" | "invalid" = "missing";
	let declaredNodeKind: string | null = null;
	const nodeKindValue = readAlias(merged, ["nodeKind", "node_kind"], "PHYSICS-BRIEF nodeKind", errors);
	if (nodeKindValue !== undefined) {
		if (typeof nodeKindValue !== "string" || nodeKindValue.trim().length === 0) {
			typeGate = "invalid";
			errors.push("PHYSICS-BRIEF nodeKind must be a non-empty string");
		} else if (nodeKindValue !== "derivation") {
			typeGate = "mismatch";
			declaredNodeKind = nodeKindValue;
			errors.push(`PHYSICS-BRIEF requires node type derivation, got ${nodeKindValue}`);
		} else {
			typeGate = "ok";
			declaredNodeKind = "derivation";
		}
	} else {
		typeGate = "missing";
		errors.push("PHYSICS-BRIEF requires nodeType derivation (nodeKind)");
	}

	const extraction = content !== null ? extractBriefContent(content) : null;
	const structured: Partial<Record<(typeof BRIEF_FIELD_KEYS)[number], unknown>> = {};
	const fieldInputKeys: Record<(typeof BRIEF_FIELD_KEYS)[number], readonly string[]> = {
		problem: ["problem"],
		conventions: ["conventions"],
		assumptions: ["assumptions"],
		route: ["route"],
		preRegisteredBranches: ["preRegisteredBranches", "pre_registered_branches"],
		blindBoundaries: ["blindBoundaries", "blind_boundaries"],
	};
	for (const field of BRIEF_FIELD_KEYS) {
		const value = readAlias(merged, fieldInputKeys[field], `PHYSICS-BRIEF field ${field}`, errors);
		if (value !== undefined) structured[field] = value;
	}

	let problem: string | undefined;
	if (structured.problem !== undefined) {
		problem = normalizeScalarRaw(structured.problem, "problem", errors);
	} else if (extraction?.present.problem) {
		problem = normalizeScalarRaw(extraction.lines.problem.join("\n"), "problem", errors);
	}
	let route: string | undefined;
	if (structured.route !== undefined) {
		route = normalizeScalarRaw(structured.route, "route", errors);
	} else if (extraction?.present.route) {
		route = normalizeScalarRaw(extraction.lines.route.join("\n"), "route", errors);
	}
	const conventions =
		structured.conventions !== undefined
			? normalizeListRaw(structured.conventions, "conventions", errors)
			: extraction?.present.conventions
				? normalizeListRaw(extraction.lines.conventions.join("\n"), "conventions", errors)
				: [];
	const assumptions =
		structured.assumptions !== undefined
			? normalizeListRaw(structured.assumptions, "assumptions", errors)
			: extraction?.present.assumptions
				? normalizeListRaw(extraction.lines.assumptions.join("\n"), "assumptions", errors)
				: [];
	const preRegisteredBranches =
		structured.preRegisteredBranches !== undefined
			? normalizeListRaw(structured.preRegisteredBranches, "preRegisteredBranches", errors)
			: extraction?.present.preRegisteredBranches
				? normalizeListRaw(extraction.lines.preRegisteredBranches.join("\n"), "preRegisteredBranches", errors)
				: [];
	const blindBoundaries =
		structured.blindBoundaries !== undefined
			? normalizeListRaw(structured.blindBoundaries, "blindBoundaries", errors)
			: extraction?.present.blindBoundaries
				? normalizeListRaw(extraction.lines.blindBoundaries.join("\n"), "blindBoundaries", errors)
				: [];

	if (problem === undefined) {
		missing.push("problem");
		if (!errors.some((error) => error.includes("field problem"))) {
			errors.push("missing required PHYSICS-BRIEF field: problem");
		}
	}
	if (conventions.length === 0 && assumptions.length === 0) {
		missing.push("conventions_or_assumptions");
		errors.push("missing required PHYSICS-BRIEF field: conventions or assumptions");
	}
	if (route === undefined) {
		missing.push("route");
		if (!errors.some((error) => error.includes("field route"))) {
			errors.push("missing required PHYSICS-BRIEF field: route");
		}
	}
	if (preRegisteredBranches.length === 0) {
		missing.push("preRegisteredBranches");
		errors.push("missing required PHYSICS-BRIEF field: preRegisteredBranches");
	}
	if (blindBoundaries.length === 0) {
		missing.push("blindBoundaries");
		errors.push("missing required PHYSICS-BRIEF field: blindBoundaries");
	}

	// Approval: explicit fields and/or the approval section text.
	const statusCandidates: string[] = [];
	const approverCandidates: string[] = [];
	let anyApprovalDeclaration = false;
	const approvalObjRaw = readAlias(merged, ["approval"], "PHYSICS-BRIEF approval", errors);
	if (approvalObjRaw !== undefined) {
		anyApprovalDeclaration = true;
		if (!isPlainRecord(approvalObjRaw)) {
			errors.push("PHYSICS-BRIEF approval must be an object");
		} else {
			collectRecordFields(approvalObjRaw, "approval", errors);
			const approvalStatus = readAlias(
				approvalObjRaw,
				["status", "approvalStatus", "approval_status"],
				"approval.status",
				errors,
			);
			if (approvalStatus !== undefined) {
				if (typeof approvalStatus !== "string" || approvalStatus.trim().length === 0) {
					errors.push("approval.status must be a non-empty string");
				} else {
					statusCandidates.push(approvalStatus.trim());
				}
			}
			const approvalMarker = readAlias(
				approvalObjRaw,
				["approvalMarker", "approvedBy", "approved_by"],
				"approval.approvalMarker",
				errors,
			);
			if (approvalMarker !== undefined) {
				if (typeof approvalMarker !== "string" || approvalMarker.trim().length === 0) {
					errors.push("approval.approvedBy must be a non-empty string");
				} else {
					approverCandidates.push(approvalMarker.trim());
				}
			}
		}
	}
	const explicitStatus = readAlias(
		merged,
		["status", "approvalStatus", "approval_status"],
		"PHYSICS-BRIEF status",
		errors,
	);
	if (explicitStatus !== undefined) {
		anyApprovalDeclaration = true;
		if (typeof explicitStatus !== "string" || explicitStatus.trim().length === 0) {
			errors.push("PHYSICS-BRIEF status must be a non-empty string");
		} else {
			statusCandidates.push(explicitStatus.trim());
		}
	}
	const explicitMarker = readAlias(
		merged,
		["approvalMarker", "approvedBy", "approved_by"],
		"PHYSICS-BRIEF approvalMarker",
		errors,
	);
	if (explicitMarker !== undefined) {
		anyApprovalDeclaration = true;
		if (typeof explicitMarker !== "string" || explicitMarker.trim().length === 0) {
			errors.push("PHYSICS-BRIEF approvalMarker must be a non-empty user/ai string");
		} else {
			approverCandidates.push(explicitMarker.trim());
		}
	}
	const approvalText = extraction?.present.approval ? extraction.lines.approval.join("\n") : "";
	if (extraction?.present.approval) {
		if (isPlaceholderOnly(approvalText)) {
			errors.push("PHYSICS-BRIEF approval section is empty or placeholder-only");
		} else {
			anyApprovalDeclaration = true;
			const statusMatch =
				/(?:approval[\s_-]*status|approvalstatus|status|状态)\s*[:：]\s*([A-Za-z\u4e00-\u9fff_-]+)/i.exec(
					approvalText,
				);
			if (statusMatch) statusCandidates.push(statusMatch[1].trim());
			const bareApprovalMatch = /(?:^|\n)\s*approval\s*[:：]\s*([A-Za-z\u4e00-\u9fff_-]+)/i.exec(approvalText);
			if (bareApprovalMatch) statusCandidates.push(bareApprovalMatch[1].trim());
			const approverMatch =
				/(?:approved[\s_-]*by|approvedby|approver|批准人|审批人)\s*[:：]\s*([A-Za-z\u4e00-\u9fff_-]+)/i.exec(
					approvalText,
				);
			if (approverMatch) approverCandidates.push(approverMatch[1].trim());
			else {
				const bareApprover = /\bapproved\s+by\s+([A-Za-z\u4e00-\u9fff_-]+)/i.exec(approvalText);
				if (bareApprover) approverCandidates.push(bareApprover[1].trim());
			}
			if (!statusMatch && !bareApprovalMatch) {
				if (/\bapproved\b|已批准/i.test(approvalText)) statusCandidates.push("approved");
				else if (
					/\b(?:pending|pending_user|awaiting|requires?\s+(?:explicit\s+)?user)\b|待批准|待用户批准/i.test(
						approvalText,
					)
				) {
					statusCandidates.push("pending_user");
				} else if (/\bdraft\b|草稿/i.test(approvalText)) statusCandidates.push("draft");
				else if (/\brejected\b|拒绝/i.test(approvalText)) statusCandidates.push("rejected");
			}
		}
	}

	let normalizedStatus: DerivationBriefStatus | "missing" | "invalid" = "missing";
	if (statusCandidates.length > 0) {
		let resolved: DerivationBriefStatus | "invalid" = "invalid";
		for (const candidate of statusCandidates) {
			const next = normalizeStatus(candidate);
			if (next === "invalid") {
				if (candidate.toLowerCase().includes("accept") || candidate.includes("验收")) {
					errors.push("acceptance is not allowed in PHYSICS-BRIEF approval/status");
				} else {
					errors.push(`unsupported PHYSICS-BRIEF approval status: ${candidate}`);
				}
				resolved = "invalid";
			} else if (resolved !== "invalid" && resolved !== next) {
				errors.push(`conflicting PHYSICS-BRIEF approval status declarations (${resolved}/${next})`);
				resolved = "invalid";
			} else {
				resolved = next;
			}
		}
		if (resolved === "invalid") normalizedStatus = "invalid";
		else normalizedStatus = resolved;
	} else if (anyApprovalDeclaration) {
		errors.push("PHYSICS-BRIEF approval status is required");
		normalizedStatus = "invalid";
	} else {
		missing.push("approval");
		errors.push("missing required PHYSICS-BRIEF field: approval");
	}

	let normalizedMarker: "user" | "ai" | null = null;
	if (approverCandidates.length > 0) {
		let resolved: "user" | "ai" | "invalid" | null = null;
		for (const candidate of approverCandidates) {
			const next = normalizeApprover(candidate);
			if (next === "invalid") {
				errors.push(`unsupported PHYSICS-BRIEF approver: ${candidate}`);
				resolved = "invalid";
			} else if (resolved !== null && resolved !== "invalid" && resolved !== next) {
				errors.push("conflicting PHYSICS-BRIEF approver declarations");
				resolved = "invalid";
			} else if (resolved !== "invalid") {
				resolved = next;
			}
		}
		if (resolved === "invalid") {
			normalizedMarker = null;
			normalizedStatus = "invalid";
		} else {
			normalizedMarker = resolved;
		}
	}
	if (normalizedMarker === "ai") {
		errors.push("PHYSICS-BRIEF approval cannot be by ai (AI cannot self-approve)");
		normalizedStatus = "invalid";
	}
	if (normalizedStatus === "approved" && normalizedMarker !== "user") {
		errors.push(
			"approved PHYSICS-BRIEF requires explicit user approval marker (approvalMarker: user or Approved-by: user)",
		);
		normalizedStatus = "invalid";
	}
	if (
		normalizedStatus !== "approved" &&
		normalizedStatus !== "invalid" &&
		normalizedStatus !== "missing" &&
		normalizedMarker === "user"
	) {
		errors.push(`PHYSICS-BRIEF approval marker conflicts with status ${normalizedStatus}`);
		normalizedStatus = "invalid";
	}
	if (normalizedStatus === "rejected") {
		warnings.push("PHYSICS-BRIEF approval is rejected; execution must not proceed");
	} else if (normalizedStatus === "pending_user" || normalizedStatus === "draft") {
		warnings.push("PHYSICS-BRIEF is not user-approved; execution must wait for explicit user approval");
	}

	const fieldsReady =
		problem !== undefined &&
		route !== undefined &&
		preRegisteredBranches.length > 0 &&
		blindBoundaries.length > 0 &&
		(conventions.length > 0 || assumptions.length > 0);
	const fields: DerivationBriefFields | undefined = fieldsReady
		? {
				problem: problem as string,
				conventions,
				assumptions,
				route: route as string,
				preRegisteredBranches,
				blindBoundaries,
			}
		: undefined;
	const valid = errors.length === 0 && fields !== undefined && typeGate === "ok";
	const approvedByUser = valid && normalizedStatus === "approved" && normalizedMarker === "user";
	const validation: DerivationBriefValidation = {
		valid,
		nodeKind: "derivation",
		declaredNodeKind,
		typeGate,
		errors,
		warnings,
		missing,
		requirements: [...DERIVATION_BRIEF_REQUIREMENTS],
		approvalStatus: valid ? (normalizedStatus as DerivationBriefStatus) : normalizedStatus,
		approvalMarker: normalizedMarker,
		approvedByUser,
		readyToExecute: valid && approvedByUser,
		...(fields !== undefined ? { fields } : {}),
	};
	const normalizedResolvedStatus =
		normalizedStatus === "approved" ||
		normalizedStatus === "draft" ||
		normalizedStatus === "pending_user" ||
		normalizedStatus === "rejected"
			? normalizedStatus
			: null;
	return {
		validation,
		content,
		status: normalizedResolvedStatus,
		marker: normalizedMarker,
	};
}

/** Pure minimal PHYSICS-BRIEF validation; missing fields, markers and type mismatches fail closed. */
export function validateDerivationBrief(input: unknown): DerivationBriefValidation {
	return analyzeBriefInput(input).validation;
}

export function renderDerivationBrief(
	fields: DerivationBriefFields,
	status: DerivationBriefStatus,
	marker: "user" | "ai" | null,
): string {
	const lines: string[] = ["# PHYSICS-BRIEF", "", "## Problem", "", fields.problem, ""];
	if (fields.conventions.length > 0) {
		lines.push("## Conventions", "");
		for (const item of fields.conventions) lines.push(`- ${item}`);
		lines.push("");
	}
	if (fields.assumptions.length > 0) {
		lines.push("## Assumptions", "");
		for (const item of fields.assumptions) lines.push(`- ${item}`);
		lines.push("");
	}
	lines.push("## Route", "", fields.route, "");
	lines.push("## Pre-registered branches", "");
	for (const item of fields.preRegisteredBranches) lines.push(`- ${item}`);
	lines.push("");
	lines.push("## Blind boundaries", "");
	for (const item of fields.blindBoundaries) lines.push(`- ${item}`);
	lines.push("");
	lines.push("## Approval", "", `status: ${status}`);
	if (marker === "user") lines.push("Approved-by: user");
	else if (status === "pending_user") lines.push("Awaiting explicit user approval");
	else if (status === "rejected") lines.push("Rejected by user");
	lines.push("");
	return lines.join("\n");
}

function buildPersistedMarkdown(analyzed: AnalyzedBrief, fields: DerivationBriefFields): string {
	const status = analyzed.status ?? "draft";
	if (analyzed.content === null || analyzed.content.trim().length === 0) {
		return renderDerivationBrief(fields, status, analyzed.marker);
	}
	const body = analyzed.content.replace(/\s+$/, "");
	const canonicalApproval = ["## Approval", "", `status: ${status}`];
	if (analyzed.marker === "user") canonicalApproval.push("Approved-by: user");
	else if (status === "pending_user") canonicalApproval.push("Awaiting explicit user approval");
	else if (status === "rejected") canonicalApproval.push("Rejected by user");
	// Include a canonical approval block so the persisted brief remains
	// self-validating when read later without payload metadata.
	return `${body}\n\n${canonicalApproval.join("\n")}\n`;
}

function validatePhaseForBrief(node: WorkflowNode, phaseDirRelative: string): void {
	if (node.kind !== "derivation") {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			`PHYSICS-BRIEF requires a derivation phase, got ${node.kind}`,
			{ phaseId: node.id, expected: "derivation", actual: node.kind, reason: "node_kind_mismatch" },
		);
	}
	if (node.status === "accepted" || node.status === "archived") {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			`phase ${node.id} status ${node.status} does not allow PHYSICS-BRIEF writes`,
			{ phaseId: node.id, status: node.status, reason: "node_status_blocked", phaseDir: phaseDirRelative },
		);
	}
}

function buildBriefPreview(paths: StoragePaths, payload: PlainRecord, clock: ClockPort): DerivationBriefPreview {
	const phaseId = payload.phaseId;
	if (typeof phaseId !== "string" || phaseId.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "derivation.brief requires phaseId");
	}
	const loaded = loadStateOrThrow(paths);
	const node = findNode(loaded.state, phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
	const phaseDir = findPhaseDirectory(paths, phaseId);
	if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${phaseId}`);
	validatePhaseForBrief(node, phaseDir.relativePath);

	const statusFallback = typeof payload.status === "string" ? payload.status : undefined;
	const markerFallback = typeof payload.approvalMarker === "string" ? payload.approvalMarker : undefined;
	const planId =
		typeof payload.planId === "string" && payload.planId.length > 0
			? payload.planId
			: (node.keyInfo.currentPlan ?? `${node.id}-01`);

	const rawForValidation: PlainRecord = {
		nodeKind: "derivation",
		...(typeof payload.content === "string" ? { content: payload.content } : {}),
		...(statusFallback !== undefined ? { status: statusFallback } : {}),
		...(markerFallback !== undefined ? { approvalMarker: markerFallback } : {}),
	};
	if (payload.brief !== undefined) {
		const rawBrief = payload.brief;
		if (typeof rawBrief === "string") {
			if (rawForValidation.content === undefined) rawForValidation.content = rawBrief;
		} else if (isPlainRecord(rawBrief)) {
			for (const [key, value] of Object.entries(rawBrief)) rawForValidation[key] = value;
			if (statusFallback !== undefined && rawBrief.status === undefined && rawBrief.approvalStatus === undefined) {
				rawForValidation.status = statusFallback;
			}
			if (
				markerFallback !== undefined &&
				rawBrief.approvalMarker === undefined &&
				rawBrief.approvedBy === undefined &&
				rawBrief.approved_by === undefined
			) {
				rawForValidation.approvalMarker = markerFallback;
			}
		} else if (rawBrief !== undefined) {
			rawForValidation.brief = rawBrief;
		}
	} else if (payload.content === undefined && payload.brief === undefined) {
		// Let validator report the missing fields instead of failing opaquely.
	}
	const analyzed = analyzeBriefInput(rawForValidation);
	const validation = analyzed.validation;
	if (!validation.valid || validation.fields === undefined || analyzed.status === null) {
		const code = validation.typeGate === "mismatch" ? "SCHEMA_INVALID" : "INVALID_INPUT";
		throw new WorkflowOperationError(
			code,
			`PHYSICS-BRIEF failed validation: ${validation.errors[0] ?? "invalid brief"}`,
			{
				errors: validation.errors,
				missing: validation.missing,
				warnings: validation.warnings,
				typeGate: validation.typeGate,
				approvalStatus: validation.approvalStatus,
			},
		);
	}
	const fields = validation.fields;
	const content = buildPersistedMarkdown(analyzed, fields);
	const contentHash = hashText(content);
	const taskWork = materialWork(materialRoot(paths, node, phaseDir.relativePath, payload, true));
	const targetPath = `${taskWork}/${DERIVATION_BRIEF_MD_FILENAME}`;
	const metadataPath = `${taskWork}/${DERIVATION_BRIEF_JSON_FILENAME}`;
	const now = loaded.state.updatedAt;
	void clock;
	const currentHashes = currentDerivationHashes(paths, node, loaded.stateHash, payload);
	const record: DerivationBriefRecord = {
		schemaVersion: DERIVATION_BRIEF_SCHEMA_VERSION,
		phaseId: node.id,
		planId,
		status: analyzed.status,
		approvalMarker: analyzed.marker,
		approvedByUser: validation.approvedByUser,
		readyToExecute: validation.readyToExecute,
		requirements: [...DERIVATION_BRIEF_REQUIREMENTS],
		fields,
		contentHash,
		filePath: targetPath,
		metadataPath,
		updatedAt: now,
		conventionsHash: currentHashes.conventionsHash,
		planPath: currentHashes.planPath,
		planHash: currentHashes.planHash,
		baseStateHash: loaded.stateHash,
	};
	const metadataContent = formatArtifactJson(record);
	const existingMd = inspectArtifact(paths, targetPath);
	const existingMeta = inspectArtifact(paths, metadataPath);
	const warnings = [...validation.warnings];
	const existingStaleReasons = computeExistingBriefStaleReasons(paths, node, loaded.stateHash, existingMeta, payload);
	if (existingStaleReasons.length > 0) {
		warnings.push(`existing PHYSICS-BRIEF is stale: ${existingStaleReasons.join(", ")}`);
	}
	if (existingMd.exists && existingMd.contentHash !== contentHash) {
		warnings.push(`${targetPath} exists; overwrite requires confirmation and creates a backup`);
	}
	const changed = existingMd.content !== content || existingMeta.content !== metadataContent;
	const previewDigest = computeDigest({
		targetPath: targetPath,
		op: "derivation.brief.preview-v1",
		phaseId: node.id,
		planId,
		status: analyzed.status,
		approvalMarker: analyzed.marker,
		contentHash,
		metadataHash: hashText(metadataContent),
		existingHash: existingMd.contentHash,
		existingMetadataHash: existingMeta.contentHash,
		baseStateHash: loaded.stateHash,
	});
	return {
		phaseId: node.id,
		planId,
		status: analyzed.status,
		approvalStatus: analyzed.status,
		approvalMarker: analyzed.marker,
		approvedByUser: validation.approvedByUser,
		readyToExecute: validation.readyToExecute,
		valid: true,
		requirements: [...DERIVATION_BRIEF_REQUIREMENTS],
		fields,
		warnings,
		targetPath,
		metadataPath,
		content,
		metadataContent,
		contentHash,
		briefHash: contentHash,
		conventionsHash: currentHashes.conventionsHash,
		planPath: currentHashes.planPath,
		planHash: currentHashes.planHash,
		staleReasons: existingStaleReasons,
		record,
		exists: existingMd.exists,
		changed,
		previewDigest,
		baseStateHash: loaded.stateHash,
		summary: `${existingMd.exists ? "update" : "write"} PHYSICS-BRIEF (${analyzed.status}) for phase ${node.id} at ${targetPath}`,
		validation,
	};
}

function computeExistingBriefStaleReasons(
	paths: StoragePaths,
	node: WorkflowNode,
	stateHash: string,
	existingMeta: { readonly exists: boolean; readonly content: string | null },
	payload: TaskRef = {},
): DerivationStaleReason[] {
	if (!existingMeta.exists || existingMeta.content === null) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(existingMeta.content);
	} catch {
		return [];
	}
	if (!isPlainRecord(parsed) || parsed.schemaVersion !== DERIVATION_BRIEF_SCHEMA_VERSION) return [];
	if (typeof parsed.phaseId === "string" && parsed.phaseId !== node.id) return [];
	if (typeof parsed.contentHash !== "string" || parsed.contentHash.length === 0) return [];
	const recorded: {
		stateHash?: string | null;
		briefHash?: string | null;
		conventionsHash?: string | null;
		planPath?: string | null;
		planHash?: string | null;
	} = { briefHash: parsed.contentHash };
	if (typeof parsed.baseStateHash === "string") recorded.stateHash = parsed.baseStateHash;
	if (parsed.conventionsHash === null || typeof parsed.conventionsHash === "string") {
		recorded.conventionsHash = parsed.conventionsHash;
	}
	if (parsed.planPath === null || typeof parsed.planPath === "string") recorded.planPath = parsed.planPath;
	if (parsed.planHash === null || typeof parsed.planHash === "string") recorded.planHash = parsed.planHash;
	return computeDerivationStaleReasons(paths, node, stateHash, recorded, payload).staleReasons;
}

export function previewDerivationBrief(
	projectRoot: string,
	payload: Record<string, unknown>,
	options: { readonly clock?: ClockPort } = {},
): WorkflowResult<DerivationBriefPreview> {
	try {
		const paths = resolveStoragePaths(projectRoot);
		const clock = options.clock ?? createDefaultClock();
		return okRead(buildBriefPreview(paths, payload, clock));
	} catch (error) {
		return failFromError(error);
	}
}

export async function applyDerivationBrief(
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
				"PHYSICS-BRIEF writes require a host user/owner actor; ai cannot write or approve",
			);
		}
		const paths = resolveStoragePaths(projectRoot);
		const preview = buildBriefPreview(paths, payload, clock);
		if (preview.status === "approved" && actor.kind !== "user") {
			throw new WorkflowOperationError("INVALID_INPUT", "approved PHYSICS-BRIEF requires a host user actor");
		}
		const phaseDir = findPhaseDirectory(paths, preview.phaseId);
		if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found: ${preview.phaseId}`);
		const writeResult = await applyArtifactWrites({
			paths,
			clock,
			op: `derivation.brief.${preview.status}`,
			baseStateHash: preview.baseStateHash,
			confirm,
			previewDigest: preview.previewDigest,
			recheckPreview: () => {
				const fresh = buildBriefPreview(paths, payload, clock);
				return { previewDigest: fresh.previewDigest, baseStateHash: fresh.baseStateHash };
			},
			writes: [
				{ relativePath: preview.targetPath, content: preview.content },
				{ relativePath: preview.metadataPath, content: preview.metadataContent },
			],
			createDirs: [preview.targetPath.slice(0, preview.targetPath.lastIndexOf("/"))],
		});
		if (!writeResult.ok) return writeResult;
		return {
			ok: true,
			outcome: "committed",
			data: {
				phaseId: preview.phaseId,
				planId: preview.planId,
				status: preview.status,
				approvalStatus: preview.approvalStatus,
				approvalMarker: preview.approvalMarker,
				approvedByUser: preview.approvedByUser,
				readyToExecute: preview.readyToExecute,
				valid: true,
				requirements: preview.requirements,
				fields: preview.fields,
				contentHash: preview.contentHash,
				briefHash: preview.briefHash,
				conventionsHash: preview.conventionsHash,
				planPath: preview.planPath,
				planHash: preview.planHash,
				staleReasons: [],
				replacedStaleReasons: preview.staleReasons,
				targetPath: preview.targetPath,
				metadataPath: preview.metadataPath,
				record: preview.record,
				warnings: preview.warnings,
				written: writeResult.data.written,
				changed: writeResult.data.changed,
				readbackVerified: writeResult.data.readbackVerified,
				...(writeResult.data.backupRef ? { backupRef: writeResult.data.backupRef } : {}),
			},
		};
	} catch (error) {
		return failFromError(error);
	}
}

export interface ReadDerivationBriefResult {
	readonly exists: boolean;
	readonly targetPath: string;
	readonly metadataPath: string;
	readonly content: string | null;
	readonly contentHash: string | null;
	readonly conventionsHash: string | null;
	readonly planPath: string | null;
	readonly planHash: string | null;
	readonly staleReasons: readonly DerivationStaleReason[];
	readonly validation: DerivationBriefValidation | null;
	readonly record: DerivationBriefRecord | null;
	readonly warnings: readonly string[];
}

export function readDerivationBrief(
	paths: StoragePaths,
	phaseId: string,
	payload: TaskRef = {},
): ReadDerivationBriefResult {
	const loadedState = loadStateOrThrow(paths);
	const node = findNode(loadedState.state, phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
	const phaseDir = findPhaseDirectory(paths, phaseId);
	if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found: ${phaseId}`);
	const taskWork = materialWork(materialRoot(paths, node, phaseDir.relativePath, payload));
	const targetPath = `${taskWork}/${DERIVATION_BRIEF_MD_FILENAME}`;
	const metadataPath = `${taskWork}/${DERIVATION_BRIEF_JSON_FILENAME}`;
	const resolvedMd = resolveNoSymlinkProjectPath(paths, targetPath, true);
	if (!resolvedMd.exists) {
		return {
			exists: false,
			targetPath,
			metadataPath,
			content: null,
			contentHash: null,
			conventionsHash: null,
			planPath: null,
			planHash: null,
			staleReasons: [],
			validation: null,
			record: null,
			warnings: [`${targetPath} does not exist`],
		};
	}
	const artifact = inspectArtifact(paths, targetPath, DERIVATION_BRIEF_MAX_CHARS * 4);
	if (artifact.content === null) {
		throw new WorkflowOperationError("IO_FAILED", `PHYSICS-BRIEF content missing at ${targetPath}`);
	}
	const validation = validateDerivationBrief({ content: artifact.content, nodeKind: "derivation" });
	const warnings: string[] = [...validation.warnings];
	let record: DerivationBriefRecord | null = null;
	const existingMeta = inspectArtifact(paths, metadataPath);
	if (existingMeta.exists && existingMeta.content !== null) {
		let parsedMeta: unknown;
		try {
			parsedMeta = JSON.parse(existingMeta.content);
		} catch {
			throw new WorkflowOperationError("STATE_CORRUPT", `${metadataPath} is not valid JSON`);
		}
		if (!isPlainRecord(parsedMeta) || parsedMeta.schemaVersion !== DERIVATION_BRIEF_SCHEMA_VERSION) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${metadataPath} failed schema validation`);
		}
		if (typeof parsedMeta.contentHash === "string" && parsedMeta.contentHash !== artifact.contentHash) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${metadataPath} contentHash does not match ${targetPath}`);
		}
		record = parsedMeta as unknown as DerivationBriefRecord;
	}
	if (!validation.valid) {
		warnings.push(...validation.errors);
	}
	let staleReasons: DerivationStaleReason[] = [];
	let conventionsHash: string | null = record?.conventionsHash ?? null;
	let planPath: string | null = record?.planPath ?? null;
	let planHash: string | null = record?.planHash ?? null;
	if (record !== null) {
		const recorded: {
			stateHash?: string | null;
			briefHash?: string | null;
			conventionsHash?: string | null;
			planPath?: string | null;
			planHash?: string | null;
		} = {};
		if (record.contentHash !== undefined) recorded.briefHash = record.contentHash;
		if (record.baseStateHash !== undefined) recorded.stateHash = record.baseStateHash;
		if (record.conventionsHash !== undefined) recorded.conventionsHash = record.conventionsHash;
		if (record.planPath !== undefined) recorded.planPath = record.planPath;
		if (record.planHash !== undefined) recorded.planHash = record.planHash;
		const computed = computeDerivationStaleReasons(paths, node, loadedState.stateHash, recorded, payload);
		staleReasons = computed.staleReasons;
		conventionsHash = computed.current.conventionsHash;
		planPath = computed.current.planPath;
		planHash = computed.current.planHash;
	}
	if (staleReasons.length > 0) {
		warnings.push(`PHYSICS-BRIEF is stale: ${staleReasons.join(", ")}`);
	}
	return {
		exists: true,
		targetPath,
		metadataPath,
		content: artifact.content,
		contentHash: artifact.contentHash,
		conventionsHash,
		planPath,
		planHash,
		staleReasons,
		validation,
		record,
		warnings,
	};
}
