import { materialRoot, type TaskRef } from "./task.ts";
// CODE-REVIEW strict advisory reports.
//
// Every finding must be a structured object carrying a traceable locator and
// at least one evidenceRef; the report requires an explicit scope and is always
// advisory:true / acceptance:false. Reports live under phases/<phaseDir>/reviews/
// (mirrored to work/) and never write acceptance or P0 REVIEW.json.

import type { ClockPort, ConfirmBinding, WorkflowActor, WorkflowResult } from "../contracts/ports.ts";
import { WorkflowOperationError } from "../contracts/ports.ts";
import { ISO_DATE_TIME_PATTERN } from "../contracts/state.ts";
import { applyArtifactWrites, formatArtifactJson, hashText, inspectArtifact } from "../derivation/fs-tx.ts";
import { existsSync, lstatSync } from "../files.ts";

import { findNode, findPhaseDirectory } from "../phase/index.ts";

import { failFromError, okRead } from "../result.ts";

import { computeDigest, createDefaultClock, loadStateOrThrow } from "../state/owner.ts";

import {
	resolvePathInsideRoot,
	resolveStoragePaths,
	type StoragePaths,
	sanitizeRelativePath,
} from "../storage/index.ts";

import { readCodeLogState } from "./execute.ts";

import { readCodePlan } from "./plan.ts";

export const CODE_REVIEW_SCHEMA_VERSION = "pg-code-review-1" as const;

export const CODE_REVIEW_FILENAME = "CODE-REVIEW.json" as const;

export const CODE_REVIEW_LIMITS = {
	maxFindings: 128,
	maxSummaryChars: 2000,
	maxReviewerChars: 200,
	maxLocatorChars: 500,
	maxListItems: 128,
	maxListItemChars: 500,
	maxRefs: 32,
	maxRefChars: 500,
	maxReportBytes: 512 * 1024,
} as const;

export interface CodeReviewFinding {
	readonly message: string;
	readonly locator: string;
	readonly evidenceRefs: readonly string[];
	readonly classification?: string;
	readonly severity?: string;
}

export interface CodeReviewReport {
	readonly schemaVersion: typeof CODE_REVIEW_SCHEMA_VERSION;
	readonly kind: "code";
	readonly phaseId: string;
	readonly nodeId: string;
	readonly advisory: true;
	readonly acceptance: false;
	readonly reviewedStateHash: string;
	readonly findings: readonly CodeReviewFinding[];
	readonly scope: readonly string[];
	readonly uncovered: readonly string[];
	readonly evidenceRefs?: readonly string[];
	readonly summary?: string;
	readonly reviewer?: string;
	readonly outcome?: string;
	readonly planId?: string;
	readonly planHash?: string;
	readonly codeLogEntryHash?: string;
	readonly codeLogStale?: boolean;
	readonly recordedAt: string;
	readonly reportHash: string;
}

export interface CodeReviewPreview {
	readonly previewDigest: string;
	readonly baseStateHash: string;
	readonly phaseId: string;
	readonly nodeId: string;
	readonly advisory: true;
	readonly acceptance: false;
	readonly targetPath: string;
	readonly mirrorPath: string;
	readonly content: string;
	readonly report: CodeReviewReport;
	readonly exists: boolean;
	readonly changed: boolean;
	readonly warnings: readonly string[];
	readonly summary: string;
}

type PlainRecord = Record<string, unknown>;

const STATE_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

const URL_REF_PATTERN = /^https?:\/\/[^\s\u0000-\u001f\u007f]+$/;

const RESULT_REF_PATTERN = /^(?:0[0-9]|[1-9][0-9])(?:\.[1-9][0-9]*)?:R[1-9][0-9]*$/;

const LOCATOR_LINE_PATTERN = /:(\d+)(?::(\d+))?$/;

const REPORT_KEYS = new Set([
	"schemaVersion",
	"kind",
	"phaseId",
	"nodeId",
	"advisory",
	"acceptance",
	"reviewedStateHash",
	"findings",
	"scope",
	"uncovered",
	"evidenceRefs",
	"summary",
	"reviewer",
	"outcome",
	"planId",
	"planHash",
	"codeLogEntryHash",
	"codeLogStale",
	"recordedAt",
	"reportHash",
]);

function isPlainRecord(value: unknown): value is PlainRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateLocatorFormat(locator: string): string | null {
	if (locator.length === 0 || locator.length > CODE_REVIEW_LIMITS.maxLocatorChars) {
		return "locator must be a bounded non-empty string";
	}
	if (/[\u0000-\u001f\u007f]/.test(locator)) return "locator must not contain control characters";
	if (URL_REF_PATTERN.test(locator)) return null;
	if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(locator)) return "locator URL must use http or https";
	if (locator.startsWith("/") || locator.startsWith("\\") || /^[A-Za-z]:/.test(locator)) {
		return "locator must not be an absolute path";
	}
	if (locator.includes("\\")) return "locator must not contain backslashes";
	const withoutLine = locator.replace(LOCATOR_LINE_PATTERN, "");
	const pathPart = withoutLine.split(/[?#]/)[0];
	if (pathPart.split("/").some((segment) => segment === "..")) return "locator must not traverse upwards";
	return null;
}

function validateEvidenceRef(paths: StoragePaths, ref: string, label: string): string | null {
	if (ref.length === 0 || ref.length > CODE_REVIEW_LIMITS.maxRefChars) {
		return `${label}: evidenceRef must be a bounded non-empty string`;
	}
	if (/[\u0000-\u001f\u007f]/.test(ref)) return `${label}: evidenceRef contains control characters`;
	if (URL_REF_PATTERN.test(ref)) return null;
	if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(ref)) return `${label}: evidenceRef URL must use http or https`;
	if (RESULT_REF_PATTERN.test(ref)) return null;
	try {
		sanitizeRelativePath(ref);
	} catch {
		return `${label}: evidenceRef must be a safe relative path, result ref, or http(s) URL`;
	}
	const pathLike = ref.includes("/") || /\.[A-Za-z0-9]{1,8}$/.test(ref);
	if (!pathLike) return null;
	let resolved: { absolutePath: string };
	try {
		resolved = resolvePathInsideRoot(paths.projectRoot, ref, { allowMissing: true });
	} catch {
		return `${label}: evidenceRef escapes project root`;
	}
	if (!existsSync(resolved.absolutePath)) {
		return `${label}: evidenceRef does not exist: ${ref}`;
	}
	try {
		if (lstatSync(resolved.absolutePath).isSymbolicLink()) {
			return `${label}: evidenceRef must not be a symlink: ${ref}`;
		}
	} catch {
		return `${label}: evidenceRef cannot be inspected: ${ref}`;
	}
	return null;
}

function parseScope(raw: unknown, errors: string[]): string[] {
	if (raw === undefined) {
		errors.push("CODE-REVIEW requires scope");
		return [];
	}
	const rawItems: unknown[] = Array.isArray(raw) ? raw : [raw];
	if (rawItems.length === 0) {
		errors.push("CODE-REVIEW scope must not be empty");
		return [];
	}
	if (rawItems.length > CODE_REVIEW_LIMITS.maxListItems) {
		errors.push(`CODE-REVIEW scope exceeds ${CODE_REVIEW_LIMITS.maxListItems} items`);
		return [];
	}
	const out: string[] = [];
	for (const item of rawItems) {
		if (
			typeof item !== "string" ||
			item.trim().length === 0 ||
			item.length > CODE_REVIEW_LIMITS.maxListItemChars ||
			/[\u0000-\u001f\u007f]/.test(item)
		) {
			errors.push("CODE-REVIEW scope entries must be bounded non-empty strings");
			continue;
		}
		out.push(item.trim());
	}
	return out;
}

function parseFindings(paths: StoragePaths, raw: unknown, errors: string[]): CodeReviewFinding[] {
	if (raw === undefined) {
		errors.push("CODE-REVIEW requires findings array");
		return [];
	}
	if (!Array.isArray(raw)) {
		errors.push("CODE-REVIEW findings must be an array");
		return [];
	}
	if (raw.length > CODE_REVIEW_LIMITS.maxFindings) {
		errors.push(`CODE-REVIEW findings exceeds ${CODE_REVIEW_LIMITS.maxFindings} entries`);
		return [];
	}
	const out: CodeReviewFinding[] = [];
	for (let index = 0; index < raw.length; index += 1) {
		const item = raw[index];
		const label = `$.findings[${index}]`;
		if (typeof item === "string") {
			errors.push(
				`${label}: strict CODE-REVIEW findings must be objects with locator and evidenceRefs (string findings rejected)`,
			);
			continue;
		}
		if (!isPlainRecord(item)) {
			errors.push(`${label}: finding must be an object`);
			continue;
		}
		for (const key of Object.keys(item)) {
			const lower = key.toLowerCase();
			if (lower.includes("accept") || lower.includes("approv")) {
				errors.push(`${label}: finding must not declare ${key}`);
			}
		}
		const messageRaw =
			typeof item.message === "string"
				? item.message
				: typeof item.summary === "string"
					? item.summary
					: typeof item.description === "string"
						? item.description
						: undefined;
		if (
			messageRaw === undefined ||
			messageRaw.trim().length === 0 ||
			messageRaw.length > CODE_REVIEW_LIMITS.maxListItemChars ||
			/[\u0000-\u001f\u007f]/.test(messageRaw)
		) {
			errors.push(`${label}: finding requires a bounded non-empty message`);
		}
		if (typeof item.locator !== "string" || item.locator.trim().length === 0) {
			errors.push(`${label}: finding requires locator`);
		} else {
			const locErr = validateLocatorFormat(item.locator.trim());
			if (locErr) errors.push(`${label}.locator: ${locErr}`);
		}
		const rawRefs = item.evidenceRefs !== undefined ? item.evidenceRefs : item.refs;
		if (!Array.isArray(rawRefs) || rawRefs.length === 0) {
			errors.push(`${label}: finding requires at least one evidenceRefs entry`);
		} else if (rawRefs.length > CODE_REVIEW_LIMITS.maxRefs) {
			errors.push(`${label}: evidenceRefs exceeds ${CODE_REVIEW_LIMITS.maxRefs} entries`);
		} else {
			for (let r = 0; r < rawRefs.length; r += 1) {
				const ref = rawRefs[r];
				if (typeof ref !== "string") {
					errors.push(`${label}.evidenceRefs[${r}]: evidenceRef must be a string`);
					continue;
				}
				const refErr = validateEvidenceRef(paths, ref.trim(), `${label}.evidenceRefs[${r}]`);
				if (refErr) errors.push(refErr);
			}
		}
		if (item.classification !== undefined && typeof item.classification !== "string") {
			errors.push(`${label}: classification must be a string`);
		}
		if (item.severity !== undefined && typeof item.severity !== "string") {
			errors.push(`${label}: severity must be a string`);
		}
		if (typeof messageRaw === "string" && typeof item.locator === "string") {
			const finding: Record<string, unknown> = {
				message: messageRaw.trim(),
				locator: item.locator.trim(),
				evidenceRefs: Array.isArray(rawRefs)
					? rawRefs.filter((ref): ref is string => typeof ref === "string").map((ref) => ref.trim())
					: [],
			};
			if (typeof item.classification === "string" && item.classification.trim().length > 0) {
				finding.classification = item.classification.trim();
			}
			if (typeof item.severity === "string" && item.severity.trim().length > 0) {
				finding.severity = item.severity.trim();
			}
			out.push(finding as unknown as CodeReviewFinding);
		}
	}
	return out;
}

function computeReportHash(unsigned: Record<string, unknown>): string {
	return computeDigest(unsigned);
}

export function validateCodeReviewReport(raw: unknown): {
	readonly valid: boolean;
	readonly errors: readonly string[];
	readonly report?: CodeReviewReport;
} {
	const errors: string[] = [];
	if (!isPlainRecord(raw)) {
		return { valid: false, errors: ["code review report must be an object"] };
	}
	for (const key of Object.keys(raw)) {
		if (!REPORT_KEYS.has(key)) errors.push(`unsupported code review report field: ${key}`);
	}
	if (raw.schemaVersion !== CODE_REVIEW_SCHEMA_VERSION) errors.push("invalid schemaVersion");
	if (raw.kind !== "code") errors.push("kind must be code");
	if (typeof raw.phaseId !== "string" || typeof raw.nodeId !== "string" || raw.phaseId !== raw.nodeId) {
		errors.push("phaseId/nodeId invalid");
	}
	if (raw.advisory !== true) errors.push("advisory must be true");
	if (raw.acceptance !== false) errors.push("acceptance must be false");
	if (typeof raw.reviewedStateHash !== "string" || !STATE_HASH_PATTERN.test(raw.reviewedStateHash)) {
		errors.push("reviewedStateHash invalid");
	}
	if (!Array.isArray(raw.scope) || raw.scope.length === 0) errors.push("scope must be a non-empty array");
	if (!Array.isArray(raw.findings)) errors.push("findings must be an array");
	else {
		raw.findings.forEach((finding, index) => {
			if (!isPlainRecord(finding)) {
				errors.push(`findings[${index}] must be an object`);
				return;
			}
			if (typeof finding.message !== "string" || finding.message.trim().length === 0) {
				errors.push(`findings[${index}].message invalid`);
			}
			if (typeof finding.locator !== "string" || validateLocatorFormat(finding.locator) !== null) {
				errors.push(`findings[${index}].locator invalid`);
			}
			if (!Array.isArray(finding.evidenceRefs) || finding.evidenceRefs.length === 0) {
				errors.push(`findings[${index}].evidenceRefs required`);
			}
		});
	}
	if (!Array.isArray(raw.uncovered)) errors.push("uncovered must be an array");
	if (typeof raw.recordedAt !== "string" || !ISO_DATE_TIME_PATTERN.test(raw.recordedAt)) {
		errors.push("recordedAt invalid");
	}
	if (typeof raw.reportHash !== "string" || !STATE_HASH_PATTERN.test(raw.reportHash)) {
		errors.push("reportHash invalid");
	}
	if (errors.length > 0) return { valid: false, errors };
	const unsigned: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (key === "reportHash") continue;
		unsigned[key] = value;
	}
	if (computeReportHash(unsigned) !== raw.reportHash) {
		return { valid: false, errors: ["reportHash does not match report content (tampered)"] };
	}
	return { valid: true, errors: [], report: raw as unknown as CodeReviewReport };
}

function reviewPaths(phaseDirRelative: string): { targetPath: string; mirrorPath: string } {
	return {
		targetPath: `${phaseDirRelative}/reviews/${CODE_REVIEW_FILENAME}`,
		mirrorPath: `${phaseDirRelative}/work/${CODE_REVIEW_FILENAME}`,
	};
}

function validateExistingReview(paths: StoragePaths, relativePath: string): void {
	const artifact = inspectArtifact(paths, relativePath, CODE_REVIEW_LIMITS.maxReportBytes);
	if (!artifact.exists || artifact.content === null) return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(artifact.content);
	} catch {
		throw new WorkflowOperationError("STATE_CORRUPT", `${relativePath} is not valid JSON (tampered)`);
	}
	const validation = validateCodeReviewReport(parsed);
	if (!validation.valid) {
		throw new WorkflowOperationError(
			"STATE_CORRUPT",
			`${relativePath} failed report validation (tampered): ${validation.errors[0] ?? "invalid"}`,
			{ errors: validation.errors },
		);
	}
}

function buildCodeReviewPreview(paths: StoragePaths, payload: PlainRecord, _clock: ClockPort): CodeReviewPreview {
	const phaseId = payload.phaseId;
	if (typeof phaseId !== "string" || phaseId.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "code.review requires phaseId");
	}
	const loaded = loadStateOrThrow(paths);
	const node = findNode(loaded.state, phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
	const phaseDir = findPhaseDirectory(paths, phaseId);
	if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${phaseId}`);
	if (node.kind !== "code") {
		throw new WorkflowOperationError("SCHEMA_INVALID", `code review requires a code phase, got ${node.kind}`, {
			phaseId: node.id,
			expected: "code",
			actual: node.kind,
			reason: "node_kind_mismatch",
		});
	}
	if (node.status === "accepted" || node.status === "archived") {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			`phase ${node.id} status ${node.status} does not allow code review writes`,
			{ phaseId: node.id, status: node.status, reason: "node_status_blocked" },
		);
	}
	const errors: string[] = [];
	const findings = parseFindings(paths, payload.findings, errors);
	const scope = parseScope(payload.scope, errors);
	const uncovered = Array.isArray(payload.notes)
		? payload.notes
				.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
				.map((item) => item.trim().slice(0, CODE_REVIEW_LIMITS.maxListItemChars))
		: [];
	const topRefs: string[] = [];
	if (payload.evidenceRefs !== undefined) {
		if (!Array.isArray(payload.evidenceRefs)) {
			errors.push("CODE-REVIEW evidenceRefs must be an array");
		} else {
			if (payload.evidenceRefs.length > CODE_REVIEW_LIMITS.maxRefs) {
				errors.push(`CODE-REVIEW evidenceRefs exceeds ${CODE_REVIEW_LIMITS.maxRefs} entries`);
			}
			payload.evidenceRefs.forEach((item, index) => {
				if (typeof item !== "string") {
					errors.push(`$.evidenceRefs[${index}]: evidenceRef must be a string`);
					return;
				}
				const refErr = validateEvidenceRef(paths, item.trim(), `$.evidenceRefs[${index}]`);
				if (refErr) errors.push(refErr);
				else topRefs.push(item.trim());
			});
		}
	}
	let summary: string | undefined;
	if (payload.summary !== undefined) {
		if (
			typeof payload.summary !== "string" ||
			payload.summary.trim().length === 0 ||
			payload.summary.length > CODE_REVIEW_LIMITS.maxSummaryChars ||
			/[\u0000-\u001f\u007f]/.test(payload.summary)
		) {
			errors.push(
				`CODE-REVIEW summary must be 1..${CODE_REVIEW_LIMITS.maxSummaryChars} chars without control characters`,
			);
		} else {
			summary = payload.summary.trim();
		}
	}
	let outcome: string | undefined;
	if (payload.outcome !== undefined) {
		if (typeof payload.outcome !== "string" || payload.outcome.trim().length === 0) {
			errors.push("CODE-REVIEW outcome must be a non-empty string");
		} else {
			const normalized = payload.outcome.trim().toLowerCase();
			if (normalized.includes("accept") || normalized.includes("验收")) {
				errors.push("CODE-REVIEW outcome must not declare acceptance");
			} else if (["provisional", "inconclusive", "fail", "pass"].includes(normalized)) {
				outcome = normalized;
			} else {
				errors.push(`unsupported CODE-REVIEW outcome: ${payload.outcome}`);
			}
		}
	}
	if (errors.length > 0) {
		throw new WorkflowOperationError("INVALID_INPUT", `CODE-REVIEW failed validation: ${errors[0]}`, { errors });
	}
	let planId: string | undefined;
	let planHash: string | undefined;
	const warnings: string[] = [];
	try {
		const plan = readCodePlan(paths, node.id, payload);
		if (plan.exists && plan.validation?.valid && plan.contentHash !== null) {
			planId = typeof payload.planId === "string" ? payload.planId : (node.keyInfo.currentPlan ?? `${node.id}-01`);
			planHash = plan.contentHash;
		} else {
			warnings.push("no valid CODE-PLAN found; code review is advisory on supplied evidence only");
		}
	} catch {
		warnings.push("CODE-PLAN could not be read; code review is advisory on supplied evidence only");
	}
	let codeLogEntryHash: string | undefined;
	let codeLogStale: boolean | undefined;
	try {
		const log = readCodeLogState(paths, node.id, payload);
		if (log.exists) {
			codeLogEntryHash = log.entryHash ?? undefined;
			codeLogStale = log.stale;
			warnings.push(...log.warnings);
		} else {
			warnings.push("no CODE-LOG found; code review is independent of execution history");
		}
	} catch (error) {
		if (error instanceof WorkflowOperationError && error.code === "STATE_CORRUPT") throw error;
		warnings.push("CODE-LOG could not be read; code review is advisory only");
	}
	const unsigned: Record<string, unknown> = {
		schemaVersion: CODE_REVIEW_SCHEMA_VERSION,
		kind: "code",
		phaseId: node.id,
		nodeId: node.id,
		advisory: true,
		acceptance: false,
		reviewedStateHash: loaded.stateHash,
		findings,
		scope,
		uncovered,
		...(topRefs.length > 0 ? { evidenceRefs: topRefs } : {}),
		...(summary !== undefined ? { summary } : {}),
		...(outcome !== undefined ? { outcome } : {}),
		...(planId !== undefined ? { planId } : {}),
		...(planHash !== undefined ? { planHash } : {}),
		...(codeLogEntryHash !== undefined ? { codeLogEntryHash } : {}),
		...(codeLogStale !== undefined ? { codeLogStale } : {}),
		recordedAt: loaded.state.updatedAt,
	};
	const reportHash = computeReportHash(unsigned);
	const report = { ...unsigned, reportHash } as unknown as CodeReviewReport;
	const validation = validateCodeReviewReport(report);
	if (!validation.valid) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`built CODE-REVIEW report failed validation: ${validation.errors[0] ?? "invalid"}`,
			{ errors: validation.errors },
		);
	}
	const pathsInfo = reviewPaths(materialRoot(paths, node, phaseDir.relativePath, payload, true));
	validateExistingReview(paths, pathsInfo.targetPath);
	validateExistingReview(paths, pathsInfo.mirrorPath);
	const existingTarget = inspectArtifact(paths, pathsInfo.targetPath, CODE_REVIEW_LIMITS.maxReportBytes);
	const existingMirror = inspectArtifact(paths, pathsInfo.mirrorPath, CODE_REVIEW_LIMITS.maxReportBytes);
	const content = formatArtifactJson(report);
	const changed = existingTarget.content !== content || existingMirror.content !== content;
	const previewDigest = computeDigest({
		targetPath: pathsInfo.targetPath,
		op: "code.review.preview-v1",
		phaseId: node.id,
		reportHash,
		contentHash: hashText(content),
		existingTargetHash: existingTarget.contentHash,
		existingMirrorHash: existingMirror.contentHash,
		baseStateHash: loaded.stateHash,
	});
	return {
		previewDigest,
		baseStateHash: loaded.stateHash,
		phaseId: node.id,
		nodeId: node.id,
		advisory: true,
		acceptance: false,
		targetPath: pathsInfo.targetPath,
		mirrorPath: pathsInfo.mirrorPath,
		content,
		report,
		exists: existingTarget.exists,
		changed,
		warnings,
		summary: `write advisory CODE-REVIEW (${findings.length} finding(s), scope ${scope.join("; ").slice(0, 120)}) for phase ${node.id} at ${pathsInfo.targetPath}`,
	};
}

export function previewCodeReview(
	projectRoot: string,
	payload: Record<string, unknown>,
	options: { readonly clock?: ClockPort } = {},
): WorkflowResult<CodeReviewPreview> {
	try {
		const paths = resolveStoragePaths(projectRoot);
		const clock = options.clock ?? createDefaultClock();
		return okRead(buildCodeReviewPreview(paths, payload, clock));
	} catch (error) {
		return failFromError(error);
	}
}

export async function applyCodeReview(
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
				"CODE-REVIEW apply requires a user or owner actor; ai is not allowed",
			);
		}
		const paths = resolveStoragePaths(projectRoot);
		const preview = buildCodeReviewPreview(paths, payload, clock);
		const phaseDir = findPhaseDirectory(paths, preview.phaseId);
		if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found: ${preview.phaseId}`);
		const writeResult = await applyArtifactWrites({
			paths,
			clock,
			op: "code.review",
			baseStateHash: preview.baseStateHash,
			confirm,
			previewDigest: preview.previewDigest,
			recheckPreview: () => {
				const fresh = buildCodeReviewPreview(paths, payload, clock);
				return { previewDigest: fresh.previewDigest, baseStateHash: fresh.baseStateHash };
			},
			writes: [
				{ relativePath: preview.targetPath, content: preview.content },
				{ relativePath: preview.mirrorPath, content: preview.content },
			],
			createDirs: [
				preview.targetPath.slice(0, preview.targetPath.lastIndexOf("/")),
				preview.mirrorPath.slice(0, preview.mirrorPath.lastIndexOf("/")),
			],
		});
		if (!writeResult.ok) return writeResult;
		return {
			ok: true,
			outcome: "committed",
			data: {
				phaseId: preview.phaseId,
				nodeId: preview.nodeId,
				advisory: preview.advisory,
				acceptance: preview.acceptance,
				report: preview.report,
				reportHash: preview.report.reportHash,
				targetPath: preview.targetPath,
				mirrorPath: preview.mirrorPath,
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

export function readCodeReview(
	paths: StoragePaths,
	phaseId: string,
	payload: TaskRef = {},
): {
	readonly exists: boolean;
	readonly targetPath: string;
	readonly mirrorPath: string;
	readonly report: CodeReviewReport | null;
	readonly reportHash: string | null;
	readonly contentHash: string | null;
	readonly warnings: readonly string[];
} {
	const node = findNode(loadStateOrThrow(paths).state, phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
	const phaseDir = findPhaseDirectory(paths, phaseId);
	if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${phaseId}`);
	const { targetPath, mirrorPath } = reviewPaths(materialRoot(paths, node, phaseDir.relativePath, payload));
	const target = inspectArtifact(paths, targetPath, CODE_REVIEW_LIMITS.maxReportBytes);
	const mirror = inspectArtifact(paths, mirrorPath, CODE_REVIEW_LIMITS.maxReportBytes);
	if (target.exists && mirror.exists && target.content !== mirror.content) {
		throw new WorkflowOperationError("STATE_CORRUPT", "CODE-REVIEW copies diverge (tampered)");
	}
	const chosen = target.exists ? target : mirror.exists ? mirror : null;
	if (!chosen || chosen.content === null) {
		return {
			exists: false,
			targetPath,
			mirrorPath,
			report: null,
			reportHash: null,
			contentHash: null,
			warnings: [`${targetPath} does not exist`],
		};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(chosen.content);
	} catch {
		throw new WorkflowOperationError("STATE_CORRUPT", `${targetPath} is not valid JSON (tampered)`);
	}
	const validation = validateCodeReviewReport(parsed);
	if (!validation.valid || !validation.report) {
		throw new WorkflowOperationError(
			"STATE_CORRUPT",
			`${targetPath} failed report validation (tampered): ${validation.errors[0] ?? "invalid"}`,
			{ errors: validation.errors },
		);
	}
	return {
		exists: true,
		targetPath,
		mirrorPath,
		report: validation.report,
		reportHash: validation.report.reportHash,
		contentHash: chosen.contentHash,
		warnings: [],
	};
}
