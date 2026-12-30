/**
 * Pure WP4 helpers: DiscussionView / ReviewPreflight normalization and
 * phase/discussion write-op input validation.
 *
 * Read-only normalization only. The semantic review/acceptance split is a hard
 * invariant: ReviewPreflight.semanticReview is always not_evaluated and never
 * evaluated by the harness. Pure module: no Pi/fs/network/child_process/write.
 */

import { buildPhaseView } from "./core.ts";

export const PREFLIGHT_SCHEMA_VERSION = 1;
export const PHASE_TYPES = Object.freeze(["literature", "derivation", "computation", "general"]);
export const PHASE_QUERY_RE = /^[0-9]{1,3}(?:\.[0-9]{1,3}){0,4}$/;
export const PLAN_ID_RE = /^[0-9]{2,4}(?:\.[0-9]{1,3}){0,4}-[0-9]{2,4}$/;
export const DISCUSSION_TYPES = Object.freeze(["note", "question", "decision", "risk"]);
export const DISCUSSION_STATUSES = Object.freeze(["open", "decided", "deferred", "superseded"]);
export const DISCUSSION_ID_RE = /^DISC-\d{4}-\d{2}-\d{2}-\d{2}$/;
export const DISCUSSION_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const LINE_BREAK_OR_CONTROL_RE = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/;

const MAX_ENTRIES = 100;
const MAX_PLANS = 50;
const MAX_CRITERIA = 50;
const MAX_FINDINGS = 50;
const MAX_ERRORS = 20;
const MAX_DETAIL = 300;

function isRecord(value: unknown): value is Record<string, any> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isString(value: unknown): value is string {
	return typeof value === "string";
}

function asString(value: unknown): string | undefined {
	return isString(value) && value.length > 0 ? value : undefined;
}

function asStringArray(value: unknown, max = MAX_ERRORS): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item) => isString(item)).slice(0, max);
}

function bounded(value: unknown, max = MAX_DETAIL): string {
	if (!isString(value)) return "";
	const clean = value.replace(/\s+/g, " ").trim();
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function boundedId(value: unknown, max = 120): string | null {
	if (!isString(value)) return null;
	const clean = value.trim();
	if (!clean) return null;
	return clean.length > max ? clean.slice(0, max) : clean;
}

function optionalBool(value: unknown): boolean | null {
	return typeof value === "boolean" ? value : null;
}

function requiredError(code: string, message: string): any {
	return { ok: false, code, message };
}

function okValue(value: unknown): any {
	return { ok: true, value };
}

export function safeProjectRelativePath(value: unknown): any {
	if (!isString(value)) return null;
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > 300) return null;
	if (LINE_BREAK_OR_CONTROL_RE.test(trimmed)) return null;
	if (trimmed.startsWith("/") || trimmed.startsWith("~")) return null;
	if (trimmed.includes("://") || trimmed.includes(":") || trimmed.includes("\\")) return null;
	const parts = trimmed.split("/");
	if (parts.some((part) => part === "" || part === "." || part === "..")) return null;
	return trimmed;
}

export function canonicalizePhaseQuery(value: unknown): string | null {
	if (!isString(value)) return null;
	const trimmed = value.trim();
	if (!PHASE_QUERY_RE.test(trimmed)) return null;
	const parts = trimmed.split(".");
	const head = String(Number(parts[0])).padStart(2, "0");
	const tail = parts.slice(1).map((part) => String(Number(part)));
	return [head, ...tail].join(".");
}

export function canonicalizePlanId(value: unknown): string | null {
	if (!isString(value)) return null;
	const trimmed = value.trim();
	if (trimmed.length > 40) return null;
	const match = /^([0-9]{1,4}(?:\.[0-9]{1,4}){0,4})\s*-\s*([0-9]{1,4})$/.exec(trimmed);
	if (!match) return null;
	const phase = canonicalizePhaseQuery(match[1]);
	if (!phase) return null;
	const mm = String(Number(match[2])).padStart(2, "0");
	if (!/^[0-9]{2,4}$/.test(mm)) return null;
	return `${phase}-${mm}`;
}

export function validatePhaseType(value: unknown) {
	return isString(value) && PHASE_TYPES.includes(value) ? value : null;
}

export function validatePhaseQuery(value: unknown) {
	return canonicalizePhaseQuery(value);
}

export function validatePlanId(value: unknown) {
	return canonicalizePlanId(value);
}

export function validatePhaseDescription(value: unknown, maxChars = 200) {
	if (!isString(value)) return requiredError("INVALID_DESCRIPTION", "phase description must be a string");
	const trimmed = value.trim();
	if (trimmed.length === 0) return requiredError("INVALID_DESCRIPTION", "phase description is required");
	if (trimmed.length > maxChars) {
		return requiredError("INVALID_DESCRIPTION", `phase description exceeds ${maxChars} chars`);
	}
	if (LINE_BREAK_OR_CONTROL_RE.test(trimmed)) {
		return requiredError(
			"INVALID_DESCRIPTION",
			"phase description must be a single line without control/line-separator characters",
		);
	}
	if (trimmed.startsWith("-")) {
		return requiredError("INVALID_DESCRIPTION", "phase description must not start with '-'");
	}
	return okValue(trimmed);
}

export function validatePhaseSubtypes(value: unknown, primary: unknown) {
	if (value === undefined || value === null) return okValue([]);
	const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : null;
	if (!list) return requiredError("INVALID_SUBTYPES", "subtypes must be a list");
	const seen = new Set<string>();
	for (const raw of list) {
		if (!isString(raw)) return requiredError("INVALID_SUBTYPES", "subtype must be a string");
		const item = raw.trim();
		if (!item) return requiredError("INVALID_SUBTYPES", "subtype must not be empty");
		if (!PHASE_TYPES.includes(item)) {
			return requiredError("INVALID_SUBTYPES", `unknown subtype: ${item}`);
		}
		if (item === primary) {
			return requiredError("INVALID_SUBTYPES", "subtype must not equal primary type");
		}
		seen.add(item);
	}
	const ordered = PHASE_TYPES.filter((t: string) => seen.has(t));
	return okValue(ordered);
}

export function validateDiscussionType(value: unknown) {
	return isString(value) && DISCUSSION_TYPES.includes(value) ? value : null;
}

export function validateDiscussionStatus(value: unknown) {
	return isString(value) && DISCUSSION_STATUSES.includes(value) ? value : null;
}

export function validateDiscussionSummary(value: unknown, maxChars = 800) {
	if (!isString(value)) return requiredError("INVALID_SUMMARY", "discussion summary must be a string");
	const trimmed = value.trim();
	if (trimmed.length === 0) return requiredError("INVALID_SUMMARY", "discussion summary is required");
	if (trimmed.length > maxChars) {
		return requiredError("INVALID_SUMMARY", `discussion summary exceeds ${maxChars} chars`);
	}
	if (LINE_BREAK_OR_CONTROL_RE.test(trimmed)) {
		return requiredError(
			"INVALID_SUMMARY",
			"discussion summary must be a single line without control/line-separator characters",
		);
	}
	return okValue(trimmed);
}

export function validateDiscussionNote(
	value: unknown,
	{ maxChars = 400, required = false }: { maxChars?: number; required?: boolean } = {},
) {
	if (value === undefined || value === null) {
		return required ? requiredError("INVALID_NOTE", "note is required") : okValue("");
	}
	if (!isString(value)) return requiredError("INVALID_NOTE", "note must be a string");
	const trimmed = value.trim();
	if (trimmed.length === 0) {
		return required ? requiredError("INVALID_NOTE", "note is required") : okValue("");
	}
	if (trimmed.length > maxChars) {
		return requiredError("INVALID_NOTE", `note exceeds ${maxChars} chars`);
	}
	if (LINE_BREAK_OR_CONTROL_RE.test(trimmed)) {
		return requiredError("INVALID_NOTE", "note must be a single line without control/line-separator characters");
	}
	return okValue(trimmed);
}

export function validateDiscussionId(value: unknown) {
	return isString(value) && DISCUSSION_ID_RE.test(value) ? value : null;
}

export function validateDiscussionDate(value: unknown) {
	return isString(value) && DISCUSSION_DATE_RE.test(value) ? value : null;
}

function normalizeDiscussionEntry(raw: unknown) {
	if (!isRecord(raw)) return null;
	const id = boundedId(raw.discussion_id, 80);
	if (!id) return null;
	const date = boundedId(raw.date, 32);
	const type = boundedId(raw.type, 32);
	const status = boundedId(raw.status, 32);
	const actor = boundedId(raw.actor, 120);
	const supersedes = boundedId(raw.supersedes, 80);
	const supersededBy = boundedId(raw.superseded_by, 80);
	return {
		discussion_id: id,
		date: date && DISCUSSION_DATE_RE.test(date) ? date : null,
		type: type && DISCUSSION_TYPES.includes(type) ? type : null,
		status: status && DISCUSSION_STATUSES.includes(status) ? status : null,
		summary: bounded(raw.summary ?? "", 400),
		actor,
		supersedes,
		raw_pointer: safeProjectRelativePath(raw.raw_pointer),
		superseded_by: supersededBy,
	};
}

export const DISCUSSION_NOTICE = "Thin DISCUSSION index only; non-evidence, non-approval. Raw discussion bodies are read on demand via raw_pointer.";

export function buildDiscussionView(input: any = {}) {
	const phase = canonicalizePhaseQuery(input?.phase) ?? boundedId(input?.phase, 20);
	const parsed = isRecord(input?.parsed) ? input.parsed : {};
	const metrics = isRecord(input?.metrics) ? input.metrics : {};
	const rawEntries = Array.isArray(parsed.entries) ? parsed.entries : [];
	const entries: any[] = [];
	// Engine index is append-only (old -> new); the view exposes the most recent
	// MAX_ENTRIES in their original order.
	for (const raw of rawEntries.slice(-MAX_ENTRIES)) {
		const entry = normalizeDiscussionEntry(raw);
		if (entry) entries.push(entry);
	}
	const byType: Record<string, number> = {};
	for (const t of DISCUSSION_TYPES) byType[t] = Number.isInteger(metrics.by_type?.[t]) ? metrics.by_type[t] : 0;
	const byStatus: Record<string, number> = {};
	for (const s of DISCUSSION_STATUSES) {
		byStatus[s] = Number.isInteger(metrics.by_status?.[s]) ? metrics.by_status[s] : 0;
	}
	const errors = Array.isArray(parsed.errors)
		? parsed.errors.slice(0, MAX_ERRORS).map((e: any) => ({
				error_code: boundedId(e?.error_code, 80) ?? "discussion_index_error",
				error: bounded(e?.error ?? "", 200),
			}))
		: [];
	return {
		schemaVersion: PREFLIGHT_SCHEMA_VERSION,
		kind: "discussion_view",
		readOnly: true,
		phase,
		exists: parsed.exists === true,
		indexRef: safeProjectRelativePath(parsed.index_ref),
		count: Number.isInteger(metrics.count) ? metrics.count : entries.length,
		openCount: Number.isInteger(metrics.open_count)
			? metrics.open_count
			: entries.filter((e) => e.status === "open").length,
		byType,
		byStatus,
		entries,
		errors,
		corrupt: parsed.corrupt === true,
		notice: DISCUSSION_NOTICE,
	};
}

function normalizeAssessment(raw: unknown) {
	if (!isRecord(raw)) {
		return { status: null, stale: null, provisional: null, reviewedBy: null, updatedAt: null, evidenceCount: 0 };
	}
	return {
		status: boundedId(raw.status, 32),
		stale: optionalBool(raw.stale),
		provisional: optionalBool(raw.provisional),
		reviewedBy: boundedId(raw.reviewed_by, 80),
		updatedAt: boundedId(raw.updated_at, 64),
		evidenceCount: Array.isArray(raw.evidence) ? raw.evidence.length : 0,
	};
}

function normalizeAcceptance(raw: unknown) {
	if (!isRecord(raw)) return { acceptedByUser: false, stale: null };
	return {
		acceptedByUser: raw.accepted_by_user === true,
		stale: optionalBool(raw.stale),
	};
}

function normalizeReadiness(raw: unknown) {
	if (!isRecord(raw)) {
		return { ready: false, state: "missing", needsRecheck: false, evidenceVersionState: null, details: [] };
	}
	return {
		ready: raw.ready === true,
		state: boundedId(raw.state, 40) ?? "missing",
		needsRecheck: raw.needs_recheck === true,
		evidenceVersionState: boundedId(raw.evidence_version_state, 40),
		details: asStringArray(raw.details, 10).map((d) => bounded(d, 200)),
	};
}

function normalizeAlignmentFinding(raw: unknown) {
	if (!isRecord(raw)) return null;
	const level = raw.level === "blocker" ? "blocker" : "report";
	return {
		check: boundedId(raw.check, 80) ?? "content_alignment",
		level,
		detail: bounded(raw.detail ?? "", 300),
		plan: canonicalizePlanId(raw.plan) ?? boundedId(raw.plan, 40),
		evidence: asStringArray(raw.evidence, 5).map((e) => bounded(e, 200)),
	};
}

export function buildReviewPreflight(input: any = {}) {
	const phase = canonicalizePhaseQuery(input?.phase) ?? boundedId(input?.phase, 20);
	const targetInput = asString(input?.targetPlan) ?? null;
	const canonicalTarget = targetInput ? canonicalizePlanId(targetInput) : null;
	const targetPlan = canonicalTarget;
	const phasePayload = isRecord(input?.phasePayload) ? input.phasePayload : {};
	const phaseView = buildPhaseView(phasePayload);
	const viewPlans = Array.isArray(phaseView.plans) ? phaseView.plans : [];
	const bridge = isRecord(input?.bridge) ? input.bridge : {};
	const planRaw = isRecord(bridge.plan) ? bridge.plan : {};
	const bridgeStatusError = asString(bridge.phase_status_error) ?? null;
	const planChecksRaw = isRecord(bridge.plan_checks) ? bridge.plan_checks : {};
	const planChecks = new Map();
	for (const [rawKey, value] of Object.entries(planChecksRaw)) {
		const key = canonicalizePlanId(rawKey) ?? rawKey;
		if (!planChecks.has(key) || rawKey === key) planChecks.set(key, value);
	}
	const alignmentRaw = isRecord(bridge.content_alignment) ? bridge.content_alignment : {};

	const declaredPlans: string[] = asStringArray(planRaw.declared_plans, MAX_PLANS)
		.map((id) => canonicalizePlanId(id))
		.filter((v): v is string => Boolean(v));
	const sections: unknown[] = Array.isArray(planRaw.plan_sections) ? planRaw.plan_sections : [];
	const sectionById = new Map<string, Record<string, any>>();
	for (const section of sections) {
		if (!isRecord(section)) continue;
		const id = canonicalizePlanId(section.id);
		if (id) sectionById.set(id, section);
	}
	const phaseStatusObj = isRecord(phasePayload.phase_status) ? phasePayload.phase_status : {};
	const statusPlans = isRecord(phaseStatusObj.plans) ? phaseStatusObj.plans : {};
	const statusKeys: string[] = Object.keys(statusPlans)
		.map((id) => canonicalizePlanId(id))
		.filter((v): v is string => Boolean(v));
	const allIds: string[] = [...new Set([...declaredPlans, ...statusKeys, ...sectionById.keys()])].sort((a, b) =>
		a.localeCompare(b, undefined, { numeric: true }),
	);
	const targetValid = targetInput === null || targetPlan !== null;
	const targetFound = targetPlan === null || allIds.includes(targetPlan);
	const shownIds: string[] = targetPlan ? (targetFound ? [targetPlan] : []) : allIds.slice(0, MAX_PLANS);

	const machineFindings: Array<Record<string, any>> = [];
	const blockers: Array<Record<string, any>> = [];
	const warnings: Array<Record<string, any>> = [];
	const seenBlocker = new Set<string>();
	const addMachineFinding = (item: Record<string, any>) => {
		if (machineFindings.length >= MAX_FINDINGS) return;
		machineFindings.push(item);
	};
	const addBlocker = (code: string, detail: unknown) => {
		const key = `${code}\u0000${detail}`;
		if (seenBlocker.has(key) || blockers.length >= MAX_FINDINGS) return;
		seenBlocker.add(key);
		blockers.push({ code, detail: bounded(detail, 300) });
	};
	const addWarning = (code: string, detail: unknown) => {
		if (warnings.length >= MAX_FINDINGS) return;
		warnings.push({ code, detail: bounded(detail, 300) });
	};

	const phaseInfo = {
		phaseType: boundedId(phasePayload.phase_type, 40),
		subtypes: asStringArray(phasePayload.phase_subtypes, 4),
		typeStatus: boundedId(phasePayload.type_status, 40),
		hasPlans: phasePayload.has_plans === true,
		phaseCompleted: phasePayload.phase_completed === true,
		contentAlignmentStatus: boundedId(phasePayload.content_alignment_status, 40),
	};

	if (bridgeStatusError) {
		const finding = {
			check: "phase_status",
			level: "blocker",
			detail: bounded(bridgeStatusError, 300),
			plan: null,
			evidence: [],
		};
		addMachineFinding(finding);
		addBlocker("phase_status_invalid", bridgeStatusError);
	}

	const planFile = {
		parsed: planRaw.parsed === true,
		file: safeProjectRelativePath(planRaw.file),
		declarationConsistent: optionalBool(planRaw.declaration_consistent),
		typeDecl: isRecord(planRaw.type_decl)
			? {
					primary_type: boundedId(planRaw.type_decl.primary_type, 40),
					subtypes: Array.isArray(planRaw.type_decl.subtypes)
						? asStringArray(planRaw.type_decl.subtypes, 4)
						: null,
				}
			: { primary_type: null, subtypes: null },
		declaredPlans,
		errors: asStringArray(planRaw.errors, MAX_ERRORS).map((e) => bounded(e, 300)),
	};
	if (!planFile.parsed) {
		const detail = `PLAN not parseable: ${planFile.errors.join("; ") || "unknown error"}`;
		addMachineFinding({
			check: "plan_parseable",
			level: "blocker",
			detail: bounded(detail, 300),
			plan: null,
			evidence: [],
		});
		addBlocker("plan_not_parseable", detail);
	}
	if (planFile.declarationConsistent === false) {
		const detail = "PLAN type declaration differs from .physgo-phase.json";
		addMachineFinding({ check: "declaration_inconsistent", level: "blocker", detail, plan: null, evidence: [] });
		addBlocker("declaration_inconsistent", detail);
	}

	const plans: Array<Record<string, any>> = [];
	for (const planId of shownIds) {
		const viewPlan = viewPlans.find((p: any) => isRecord(p) && canonicalizePlanId(p.planId) === planId);
		const viewPlanRecord: Record<string, any> = isRecord(viewPlan) ? viewPlan : {};
		const section = sectionById.get(planId);
		const rawCheck = planChecks.get(planId);
		const check = isRecord(rawCheck) ? rawCheck : {};
		const readiness = normalizeReadiness(check.readiness);
		const planSectionHash = boundedId(check.plan_section_hash, 128);
		const planSectionHashError = boundedId(check.plan_section_hash_error, 200);
		const currentInputsHash = boundedId(check.content_review_inputs_hash, 128);
		const currentInputsHashError = boundedId(check.content_review_inputs_hash_error, 200);
		const storedPlanHash = boundedId(viewPlanRecord.planHash, 128);
		const assessment = normalizeAssessment(viewPlanRecord.assessment);
		const acceptance = normalizeAcceptance(viewPlanRecord.acceptance);
		const crRaw = isRecord(viewPlanRecord.contentReview) ? viewPlanRecord.contentReview : {};
		const contentReview = {
			status: boundedId(crRaw.status, 40),
			reviewer: boundedId(crRaw.reviewer, 80),
			reviewedAt: boundedId(crRaw.reviewedAt, 64),
			inputsHash: boundedId(crRaw.inputsHash, 128),
			currentInputsHash,
			inputsMatch:
				boundedId(crRaw.inputsHash, 128) && currentInputsHash
					? boundedId(crRaw.inputsHash, 128) === currentInputsHash
					: null,
			...(currentInputsHashError ? { currentInputsHashError: bounded(currentInputsHashError, 200) } : {}),
		};
		const missingFields = Array.isArray(section?.missing) ? asStringArray(section.missing, 10) : [];
		const criteria = Array.isArray(section?.criteria)
			? section.criteria
					.filter((c: any) => isRecord(c) && boundedId(c.id, 20))
					.slice(0, MAX_CRITERIA)
					.map((c: any) => ({ id: boundedId(c.id, 20), text: bounded(c.text ?? "", 300) }))
			: [];
		const planEntry = {
			planId,
			declared: declaredPlans.includes(planId),
			statusPresent: Object.hasOwn(statusPlans, planId) || statusKeys.includes(planId),
			planSectionHash,
			statusPlanHash: storedPlanHash,
			planHashMatches: storedPlanHash && planSectionHash ? storedPlanHash === planSectionHash : null,
			planBlock: { missingFields, criteria },
			assessment,
			readiness,
			acceptance,
			contentReview,
		};
		plans.push(planEntry);

		if (section && missingFields.length > 0) {
			addMachineFinding({
				check: "plan_field_missing",
				level: "report",
				detail: `${planId}: PLAN fields missing ${missingFields.join(",")}`,
				plan: planId,
				evidence: [],
			});
			addWarning("plan_field_missing", `${planId}: missing ${missingFields.join(",")}`);
		}
		if (section && criteria.length === 0) {
			addMachineFinding({
				check: "plan_criteria_missing",
				level: "report",
				detail: `${planId}: no completion criteria parsed`,
				plan: planId,
				evidence: [],
			});
			addWarning("plan_criteria_missing", `${planId}: no completion criteria parsed`);
		}
		if (planEntry.declared === false && planEntry.statusPresent === true) {
			const detail = `${planId}: appears in status plans but not in PLAN declaration`;
			addMachineFinding({ check: "undeclared_status_plan", level: "blocker", detail, plan: planId, evidence: [] });
			addBlocker("undeclared_status_plan", detail);
		}
		if (contentReview.inputsMatch === false) {
			const detail = `${planId}: content_review inputs hash is stale`;
			addMachineFinding({ check: "content_review_stale", level: "report", detail, plan: planId, evidence: [] });
			addWarning("content_review_stale", detail);
		} else if (contentReview.inputsHash && !currentInputsHash) {
			const detail = `${planId}: content_review inputs hash unavailable${currentInputsHashError ? ` (${currentInputsHashError})` : ""}`;
			addMachineFinding({
				check: "content_review_hash_unavailable",
				level: "blocker",
				detail,
				plan: planId,
				evidence: [],
			});
			addBlocker("content_review_hash_unavailable", detail);
		} else if (currentInputsHashError) {
			addWarning("content_review_hash_error", `${planId}: ${currentInputsHashError}`);
		}
		if (storedPlanHash && !planSectionHash) {
			const detail = `${planId}: plan section hash unavailable${planSectionHashError ? ` (${planSectionHashError})` : ""}`;
			addMachineFinding({ check: "plan_hash_unavailable", level: "report", detail, plan: planId, evidence: [] });
			addWarning("plan_hash_unavailable", detail);
		}
		if (acceptance.acceptedByUser === true && acceptance.stale === true) {
			addWarning("acceptance_stale", `${planId}: user acceptance is stale`);
		}
		if (readiness.ready === false) {
			addWarning(
				"assessment_not_ready",
				`${planId}: readiness=${readiness.state}${readiness.details.length ? ` (${readiness.details.join("; ")})` : ""}`,
			);
			if (readiness.state === "error") {
				addMachineFinding({
					check: "assessment_readiness_error",
					level: "report",
					detail: `${planId}: assessment readiness computation error`,
					plan: planId,
					evidence: [],
				});
			}
		}
	}

	const alignmentFindings: Array<Record<string, any>> = Array.isArray(alignmentRaw.findings)
		? alignmentRaw.findings
				.map(normalizeAlignmentFinding)
				.filter((f: any): f is Record<string, any> => Boolean(f))
				.slice(0, MAX_FINDINGS)
		: [];
	const contentAlignment = {
		status: boundedId(alignmentRaw.status, 40),
		findings: alignmentFindings,
	};
	for (const finding of alignmentFindings) {
		addMachineFinding(finding);
		if (finding.level === "blocker") {
			addBlocker("content_alignment_blocker", finding.detail);
		}
	}
	if (!targetValid) {
		addBlocker("invalid_plan_id", `invalid target plan id: ${bounded(targetInput ?? "", 80)}`);
	} else if (!targetFound) {
		addBlocker("target_plan_not_found", `plan ${targetPlan} is not declared or recorded in phase status`);
	}

	const machineStatus =
		blockers.length > 0 ? "blocked" : machineFindings.length > 0 || warnings.length > 0 ? "attention" : "ok";

	return {
		schemaVersion: PREFLIGHT_SCHEMA_VERSION,
		kind: "review_preflight",
		readOnly: true,
		phase,
		targetPlan,
		phaseInfo,
		planFile,
		plans,
		contentAlignment,
		machineFindings,
		machineStatus,
		semanticReview: {
			required: true,
			status: "not_evaluated",
			evaluatedByHarness: false,
			note: "Machine preflight only; cross-artifact semantic alignment/review and acceptance remain model/user responsibilities.",
		},
		blockers,
		warnings,
	};
}

export const __preflightInternal = {
	normalizeDiscussionEntry,
	normalizeReadiness,
	normalizeAlignmentFinding,
	safeProjectRelativePath,
};
