/**
 * Pure SaveContentPlan contract for full `/wf-save-work` orchestration (Stage A1).
 *
 * Validates and normalizes the closed, bounded content plan that a model/user
 * proposes for a save, and computes a deterministic contentHash. It performs no
 * I/O and never talks to the engine; owner execution remains in gateway/service.
 */

import { createHash } from "node:crypto";
import { safeProjectRelativePath, validatePhaseQuery, validatePlanId } from "./preflight.ts";
import { isValidOperationId } from "./save.ts";

export const SAVE_CONTENT_SCHEMA_VERSION = 1;
export const SAVE_CONTENT_KIND = "save_content_plan";
export const SAVE_CONTENT_RECEIPT_KIND = "save_content_operation_receipt";
export const SAVE_CONTENT_OP_ID_PREFIX = "sc-";

const MAX_ITEMS = 50;
const MAX_TEXT = 2000;
const MAX_LONG_TEXT = 8000;
const LINE_BREAK_OR_CONTROL_RE = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/;
const NUL_OR_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0085\u2028\u2029]/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PATH_FIELD_RE = /^[A-Za-z0-9][A-Za-z0-9_. -]{0,119}$/;
const HASH_RE = /^[0-9a-f]{64}$/i;
const DEFICIENCY_SURFACES = Object.freeze(["dispatch", "roles", "skill", "preset", "tool", "model", "env"]);
const DEFICIENCY_STATUSES = Object.freeze(["candidate", "open"]);

function isRecord(value: unknown): value is Record<string, any> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isString(value: unknown): value is string {
	return typeof value === "string";
}

function fail(code: string, message: string): any {
	return { ok: false, code, message };
}

function ok(value: unknown): any {
	return { ok: true, value };
}

function checkClosed(obj: any, allowed: string[], label: string): any {
	if (!isRecord(obj)) return fail("INVALID_SHAPE", `${label} must be an object`);
	for (const key of Object.keys(obj)) {
		if (!allowed.includes(key)) return fail("UNKNOWN_FIELD", `${label} has unknown field: ${key}`);
	}
	return null;
}

function checkSingleLine(
	value: any,
	label: string,
	{
		max = MAX_TEXT,
		required = true,
		allowEmpty = false,
	}: { max?: number; required?: boolean; allowEmpty?: boolean } = {},
): any {
	if (value === undefined || value === null) {
		return required ? fail("MISSING_FIELD", `${label} is required`) : null;
	}
	if (!isString(value)) return fail("INVALID_FIELD", `${label} must be a string`);
	const trimmed = value.trim();
	if (!trimmed && !allowEmpty) return fail("EMPTY_FIELD", `${label} must not be empty`);
	if (trimmed.length > max) return fail("FIELD_TOO_LONG", `${label} exceeds ${max} chars`);
	if (LINE_BREAK_OR_CONTROL_RE.test(trimmed)) {
		return fail("INVALID_CHARACTER", `${label} must be single-line without control/line-separator chars`);
	}
	return { ok: true, value: trimmed };
}

function checkMultiLine(
	value: any,
	label: string,
	{ max = MAX_LONG_TEXT, required = false }: { max?: number; required?: boolean } = {},
): any {
	if (value === undefined || value === null) {
		return required ? fail("MISSING_FIELD", `${label} is required`) : null;
	}
	if (!isString(value)) return fail("INVALID_FIELD", `${label} must be a string`);
	if (value.length > max) return fail("FIELD_TOO_LONG", `${label} exceeds ${max} chars`);
	if (NUL_OR_CONTROL_RE.test(value)) {
		return fail("INVALID_CHARACTER", `${label} contains control characters`);
	}
	return { ok: true, value };
}

function checkArray(
	value: any,
	label: string,
	{ max = MAX_ITEMS, required = false }: { max?: number; required?: boolean } = {},
): any {
	if (value === undefined || value === null)
		return required ? fail("MISSING_FIELD", `${label} is required`) : { ok: true, value: undefined };
	if (!Array.isArray(value)) return fail("INVALID_FIELD", `${label} must be an array`);
	if (value.length > max) return fail("TOO_MANY_ITEMS", `${label} exceeds ${max} items`);
	return { ok: true, value };
}

function checkPhase(value: any, label: string): any {
	const phase = validatePhaseQuery(value);
	if (!phase) return fail("INVALID_PHASE", `${label} must be a valid phase query (e.g. 04 or 01.1)`);
	return ok(phase);
}

function checkPlan(value: any, label: string, phase?: any): any {
	const plan = validatePlanId(value);
	if (!plan) return fail("INVALID_PLAN", `${label} must be a canonical plan id like 04-01`);
	if (phase && !plan.startsWith(`${phase}-`)) {
		return fail("PLAN_PHASE_MISMATCH", `${label} ${plan} does not belong to phase ${phase}`);
	}
	return ok(plan);
}

function checkStringArray(
	value: any,
	label: string,
	{ max = MAX_ITEMS, maxItem = 600 }: { max?: number; maxItem?: number } = {},
): any {
	const arr = checkArray(value, label, { max });
	if (!arr.ok || arr.value === undefined) return arr;
	const out = [];
	for (let i = 0; i < arr.value.length; i += 1) {
		const item = checkSingleLine(arr.value[i], `${label}[${i}]`, { max: maxItem });
		if (!item.ok) return item;
		out.push(item.value);
	}
	return ok(out);
}

function checkPreconditions(value: any): any {
	if (!isRecord(value)) return fail("MISSING_FIELD", "preconditions is required");
	const closed = checkClosed(
		value,
		["phaseRevision", "dirty", "stateDigest", "stateValid", "stateDiverged", "mirrorSyncPending"],
		"preconditions",
	);
	if (closed) return closed;
	if (!Number.isInteger(value.phaseRevision) || value.phaseRevision < 0 || value.phaseRevision > 1_000_000_000) {
		return fail("INVALID_PRECONDITION", "preconditions.phaseRevision must be a non-negative integer");
	}
	if (value.dirty !== true) {
		return fail("INVALID_PRECONDITION", "preconditions.dirty must be true for a save plan");
	}
	const out: any = { phaseRevision: value.phaseRevision, dirty: true };
	if (value.stateDigest !== undefined) {
		if (!isString(value.stateDigest) || !HASH_RE.test(value.stateDigest)) {
			return fail("INVALID_PRECONDITION", "preconditions.stateDigest must be a 64-char sha256 hex digest");
		}
		out.stateDigest = value.stateDigest.toLowerCase();
	}
	for (const key of ["stateValid", "stateDiverged", "mirrorSyncPending"]) {
		if (value[key] !== undefined) {
			if (typeof value[key] !== "boolean")
				return fail("INVALID_PRECONDITION", `preconditions.${key} must be boolean`);
			out[key] = value[key];
		}
	}
	return ok(out);
}

function checkStatePatch(item: any, index: number): any {
	const label = `state.patches[${index}]`;
	const closed = checkClosed(item, ["field", "value"], label);
	if (closed) return closed;
	const field = checkSingleLine(item.field, `${label}.field`, { max: 120 });
	if (!field.ok) return field;
	if (!PATH_FIELD_RE.test(field.value) || field.value.startsWith("-")) {
		return fail("INVALID_FIELD", `${label}.field must be a safe STATE.md/dot field name`);
	}
	const value = checkSingleLine(item.value, `${label}.value`, { max: MAX_TEXT, allowEmpty: true });
	if (!value.ok) return value;
	return ok({ field: field.value, value: value.value });
}

function checkResult(item: any, index: number, focusPhase?: any): any {
	const label = `state.results[${index}]`;
	const closed = checkClosed(item, ["id", "description", "equation", "units", "validity", "phase", "verified"], label);
	if (closed) return closed;
	if (!isString(item.id) || !ID_RE.test(item.id.trim())) {
		return fail("INVALID_FIELD", `${label}.id must match ${ID_RE.source}`);
	}
	const out: any = { id: item.id.trim() };
	const desc = checkSingleLine(item.description, `${label}.description`, { max: MAX_TEXT });
	if (!desc.ok) return desc;
	out.description = desc.value;
	for (const key of ["equation", "units", "validity"]) {
		if (item[key] !== undefined) {
			const v = checkSingleLine(item[key], `${label}.${key}`, { max: 600, allowEmpty: true });
			if (!v.ok) return v;
			out[key] = v.value;
		}
	}
	if (item.phase !== undefined) {
		const ph = checkPhase(item.phase, `${label}.phase`);
		if (!ph.ok) return ph;
		if (focusPhase && ph.value !== focusPhase)
			return fail("PLAN_PHASE_MISMATCH", `${label}.phase must match focus phase ${focusPhase}`);
		out.phase = ph.value;
	}
	if (item.verified !== undefined) {
		if (typeof item.verified !== "boolean") return fail("INVALID_FIELD", `${label}.verified must be boolean`);
		out.verified = item.verified;
	}
	return ok(out);
}

function checkDecision(item: any, index: number): any {
	const label = `state.decisions[${index}]`;
	const closed = checkClosed(item, ["phase", "summary", "rationale"], label);
	if (closed) return closed;
	const out: any = {};
	if (item.phase !== undefined) {
		const ph = checkPhase(item.phase, `${label}.phase`);
		if (!ph.ok) return ph;
		out.phase = ph.value;
	}
	const summary = checkSingleLine(item.summary, `${label}.summary`, { max: MAX_TEXT });
	if (!summary.ok) return summary;
	out.summary = summary.value;
	if (item.rationale !== undefined) {
		const rationale = checkSingleLine(item.rationale, `${label}.rationale`, { max: MAX_TEXT, allowEmpty: true });
		if (!rationale.ok) return rationale;
		out.rationale = rationale.value;
	}
	return ok(out);
}

function checkStateBlock(value: any, focusPhase?: any): any {
	const closed = checkClosed(
		value,
		["patches", "results", "decisions", "openQuestions", "pendingTodos", "recordSession"],
		"state",
	);
	if (closed) return closed;
	const out: any = {};
	if (value.patches !== undefined) {
		const arr = checkArray(value.patches, "state.patches", { max: MAX_ITEMS });
		if (!arr.ok) return arr;
		const items = [];
		for (let i = 0; i < arr.value.length; i += 1) {
			const r = checkStatePatch(arr.value[i], i);
			if (!r.ok) return r;
			items.push(r.value);
		}
		if (items.length > 0) out.patches = items;
	}
	if (value.results !== undefined) {
		const arr = checkArray(value.results, "state.results", { max: 20 });
		if (!arr.ok) return arr;
		const items = [];
		for (let i = 0; i < arr.value.length; i += 1) {
			const r = checkResult(arr.value[i], i, focusPhase);
			if (!r.ok) return r;
			items.push(r.value);
		}
		if (items.length > 0) out.results = items;
	}
	if (value.decisions !== undefined) {
		const arr = checkArray(value.decisions, "state.decisions", { max: 20 });
		if (!arr.ok) return arr;
		const items = [];
		for (let i = 0; i < arr.value.length; i += 1) {
			const r = checkDecision(arr.value[i], i);
			if (!r.ok) return r;
			items.push(r.value);
		}
		if (items.length > 0) out.decisions = items;
	}
	for (const key of ["openQuestions", "pendingTodos"]) {
		if (value[key] !== undefined) {
			const r = checkStringArray(value[key], `state.${key}`, { max: MAX_ITEMS, maxItem: 600 });
			if (!r.ok) return r;
			out[key] = r.value;
		}
	}
	if (value.recordSession !== undefined) {
		const label = "state.recordSession";
		const c = checkClosed(value.recordSession, ["stoppedAt", "resumeFile"], label);
		if (c) return c;
		const stoppedAt = checkSingleLine(value.recordSession.stoppedAt, `${label}.stoppedAt`, { max: 600 });
		if (!stoppedAt.ok) return stoppedAt;
		const outSession: any = { stoppedAt: stoppedAt.value };
		if (value.recordSession.resumeFile !== undefined) {
			if (value.recordSession.resumeFile !== "PhysGo/CONTEXT.md") {
				return fail("INVALID_FIELD", `${label}.resumeFile must be "PhysGo/CONTEXT.md"`);
			}
			outSession.resumeFile = "PhysGo/CONTEXT.md";
		}
		out.recordSession = outSession;
	}
	return ok(out);
}

function checkContextBlock(value: any, _focusPhase?: any): any {
	const closed = checkClosed(value, ["entries", "overview"], "context");
	if (closed) return closed;
	const out: any = {};
	if (value.entries !== undefined) {
		const arr = checkArray(value.entries, "context.entries", { max: MAX_ITEMS });
		if (!arr.ok) return arr;
		const items = [];
		for (let i = 0; i < arr.value.length; i += 1) {
			const label = `context.entries[${i}]`;
			const c = checkClosed(arr.value[i], ["phase", "plan", "entry"], label);
			if (c) return c;
			const ph = checkPhase(arr.value[i].phase, `${label}.phase`);
			if (!ph.ok) return ph;
			const outEntry: any = { phase: ph.value };
			const pl = checkPlan(arr.value[i].plan, `${label}.plan`, ph.value);
			if (!pl.ok) return pl;
			outEntry.plan = pl.value;
			const entry = checkSingleLine(arr.value[i].entry, `${label}.entry`, { max: 1000 });
			if (!entry.ok) return entry;
			outEntry.entry = entry.value;
			items.push(outEntry);
		}
		if (items.length > 0) out.entries = items;
	}
	if (value.overview !== undefined) {
		const overview = checkMultiLine(value.overview, "context.overview", { max: MAX_LONG_TEXT });
		if (!overview.ok) return overview;
		out.overview = overview.value;
	}
	return ok(out);
}

function checkDeficiency(item: any, index: number): any {
	const label = `deficiencies[${index}]`;
	const closed = checkClosed(
		item,
		["symptom", "expected", "actual", "evidence", "phase", "plan", "impact", "code", "surface", "repro", "status"],
		label,
	);
	if (closed) return closed;
	const out: any = {};
	for (const key of ["symptom", "expected", "actual", "evidence"]) {
		const r = checkSingleLine(item[key], `${label}.${key}`, { max: MAX_TEXT });
		if (!r.ok) return r;
		out[key] = r.value;
	}
	for (const key of ["impact", "code", "repro"]) {
		if (item[key] !== undefined) {
			const r = checkSingleLine(item[key], `${label}.${key}`, { max: MAX_TEXT, allowEmpty: true });
			if (!r.ok) return r;
			out[key] = r.value;
		}
	}
	if (item.phase !== undefined) {
		const ph = checkPhase(item.phase, `${label}.phase`);
		if (!ph.ok) return ph;
		out.phase = ph.value;
	}
	if (item.plan !== undefined) {
		const pl = checkPlan(item.plan, `${label}.plan`, out.phase);
		if (!pl.ok) return pl;
		out.plan = pl.value;
	}
	if (item.surface !== undefined) {
		if (!DEFICIENCY_SURFACES.includes(item.surface)) {
			return fail("INVALID_FIELD", `${label}.surface must be one of ${DEFICIENCY_SURFACES.join("|")}`);
		}
		out.surface = item.surface;
	}
	if (item.status !== undefined) {
		if (!DEFICIENCY_STATUSES.includes(item.status)) {
			return fail("INVALID_FIELD", `${label}.status must be candidate|open`);
		}
		out.status = item.status;
	}
	return ok(out);
}

function checkAssessmentCriteria(value: any, label: string): any {
	if (value === undefined) return ok(undefined);
	if (!Array.isArray(value)) return fail("INVALID_FIELD", `${label} must be an array`);
	if (value.length > 50) return fail("TOO_MANY_ITEMS", `${label} exceeds 50 items`);
	if (value.length === 0) return fail("EMPTY_FIELD", `${label} must be non-empty`);
	const out = [];
	for (let i = 0; i < value.length; i += 1) {
		const itemLabel = `${label}[${i}]`;
		const c = checkClosed(value[i], ["criterion_id", "status", "evidence", "reviewed_by"], itemLabel);
		if (c) return c;
		const cid = checkSingleLine(value[i].criterion_id, `${itemLabel}.criterion_id`, { max: 120 });
		if (!cid.ok) return cid;
		const status = checkSingleLine(value[i].status, `${itemLabel}.status`, { max: 40 });
		if (!status.ok) return status;
		const evidence = checkStringArray(value[i].evidence, `${itemLabel}.evidence`, { max: 20, maxItem: 300 });
		if (!evidence.ok) return evidence;
		if (evidence.value.length === 0) return fail("EMPTY_FIELD", `${itemLabel}.evidence must be non-empty`);
		const item: any = { criterion_id: cid.value, status: status.value, evidence: evidence.value };
		if (value[i].reviewed_by !== undefined) {
			const rv = checkSingleLine(value[i].reviewed_by, `${itemLabel}.reviewed_by`, { max: 120 });
			if (!rv.ok) return rv;
			item.reviewed_by = rv.value;
		}
		out.push(item);
	}
	return ok(out);
}

function checkAssessment(item: any, index: number, focusPhase?: any): any {
	const label = `assessments[${index}]`;
	const closed = checkClosed(
		item,
		["phase", "plan", "status", "source", "evidence", "criteria", "provisional", "reviewed_by"],
		label,
	);
	if (closed) return closed;
	const ph = checkPhase(item.phase ?? focusPhase, `${label}.phase`);
	if (!ph.ok) return ph;
	const pl = checkPlan(item.plan, `${label}.plan`, ph.value);
	if (!pl.ok) return pl;
	const out: any = { phase: ph.value, plan: pl.value };
	const status = checkSingleLine(item.status, `${label}.status`, { max: 40 });
	if (!status.ok) return status;
	out.status = status.value;
	const source = checkSingleLine(item.source, `${label}.source`, { max: 120 });
	if (!source.ok) return source;
	out.source = source.value;
	const evidence = checkStringArray(item.evidence, `${label}.evidence`, { max: 50, maxItem: 300 });
	if (!evidence.ok) return evidence;
	if (evidence.value.length === 0) return fail("EMPTY_FIELD", `${label}.evidence must be non-empty`);
	out.evidence = evidence.value;
	if (item.criteria !== undefined) {
		const criteria = checkAssessmentCriteria(item.criteria, `${label}.criteria`);
		if (!criteria.ok) return criteria;
		out.criteria = criteria.value;
	}
	if (item.provisional !== undefined) {
		if (typeof item.provisional !== "boolean") return fail("INVALID_FIELD", `${label}.provisional must be boolean`);
		out.provisional = item.provisional;
	}
	if (item.reviewed_by !== undefined) {
		const rv = checkSingleLine(item.reviewed_by, `${label}.reviewed_by`, { max: 120 });
		if (!rv.ok) return rv;
		out.reviewed_by = rv.value;
	}
	return ok(out);
}

function checkContentReview(item: any, index: number, focusPhase?: any): any {
	const label = `contentReviews[${index}]`;
	const closed = checkClosed(
		item,
		[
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
		],
		label,
	);
	if (closed) return closed;
	const ph = checkPhase(item.phase ?? focusPhase, `${label}.phase`);
	if (!ph.ok) return ph;
	const pl = checkPlan(item.plan, `${label}.plan`, ph.value);
	if (!pl.ok) return pl;
	const status = checkSingleLine(item.status, `${label}.status`, { max: 40 });
	if (!status.ok) return status;
	const reviewer = checkSingleLine(item.reviewer, `${label}.reviewer`, { max: 120 });
	if (!reviewer.ok) return reviewer;
	const out: any = { phase: ph.value, plan: pl.value, status: status.value, reviewer: reviewer.value };
	if (item.inputsHash !== undefined) {
		const h = checkSingleLine(item.inputsHash, `${label}.inputsHash`, { max: 128 });
		if (!h.ok) return h;
		out.inputsHash = h.value;
	}
	if (item.findings !== undefined) {
		const arr = checkArray(item.findings, `${label}.findings`, { max: 50 });
		if (!arr.ok) return arr;
		const items = [];
		for (let i = 0; i < arr.value.length; i += 1) {
			const il = `${label}.findings[${i}]`;
			const c = checkClosed(arr.value[i], ["finding_id", "check", "detail"], il);
			if (c) return c;
			const findingId = checkSingleLine(arr.value[i].finding_id, `${il}.finding_id`, { max: 300 });
			if (!findingId.ok) return findingId;
			const check = checkSingleLine(arr.value[i].check, `${il}.check`, { max: 300 });
			if (!check.ok) return check;
			const detail = checkSingleLine(arr.value[i].detail ?? "", `${il}.detail`, { max: 600, allowEmpty: true });
			if (!detail.ok) return detail;
			items.push({ finding_id: findingId.value, check: check.value, detail: detail.value });
		}
		out.findings = items;
	}
	if (item.exemptions !== undefined) {
		const arr = checkArray(item.exemptions, `${label}.exemptions`, { max: 50 });
		if (!arr.ok) return arr;
		const items = [];
		for (let i = 0; i < arr.value.length; i += 1) {
			const il = `${label}.exemptions[${i}]`;
			const c = checkClosed(arr.value[i], ["finding_id", "reason"], il);
			if (c) return c;
			const findingId = checkSingleLine(arr.value[i].finding_id, `${il}.finding_id`, { max: 300 });
			if (!findingId.ok) return findingId;
			const reason = checkSingleLine(arr.value[i].reason, `${il}.reason`, { max: 600 });
			if (!reason.ok) return reason;
			items.push({ finding_id: findingId.value, reason: reason.value });
		}
		out.exemptions = items;
	}
	if (item.summaryTitle !== undefined) {
		const v = checkSingleLine(item.summaryTitle, `${label}.summaryTitle`, { max: 300 });
		if (!v.ok) return v;
		out.summaryTitle = v.value;
	}
	if (item.summaryMd !== undefined) {
		const v = checkMultiLine(item.summaryMd, `${label}.summaryMd`, { max: MAX_LONG_TEXT });
		if (!v.ok) return v;
		out.summaryMd = v.value;
	}
	if (item.entry !== undefined) {
		const v = checkSingleLine(item.entry, `${label}.entry`, { max: 1000, allowEmpty: true });
		if (!v.ok) return v;
		out.entry = v.value;
	}
	if (item.scope !== undefined) {
		if (!Array.isArray(item.scope) || item.scope.length > 100) {
			return fail("INVALID_FIELD", `${label}.scope must be an array (<=100) of project-relative paths`);
		}
		const scope = [];
		for (let i = 0; i < item.scope.length; i += 1) {
			const p = safeProjectRelativePath(item.scope[i]);
			if (!p) return fail("INVALID_PATH", `${label}.scope[${i}] must be a safe project-relative path`);
			scope.push(p);
		}
		out.scope = scope;
	}
	if (item.snapshotId !== undefined) {
		const v = checkSingleLine(item.snapshotId, `${label}.snapshotId`, { max: 120 });
		if (!v.ok) return v;
		out.snapshotId = v.value;
	}
	return ok(out);
}

function checkClose(item: any, index: number, focusPhase?: any): any {
	const label = `close[${index}]`;
	const closed = checkClosed(
		item,
		["phase", "plan", "summaryTitle", "summaryMd", "entry", "evidencePaths", "snapshotId"],
		label,
	);
	if (closed) return closed;
	const ph = checkPhase(item.phase ?? focusPhase, `${label}.phase`);
	if (!ph.ok) return ph;
	const pl = checkPlan(item.plan, `${label}.plan`, ph.value);
	if (!pl.ok) return pl;
	const out: any = { phase: ph.value, plan: pl.value };
	const title = checkSingleLine(item.summaryTitle, `${label}.summaryTitle`, { max: 300 });
	if (!title.ok) return title;
	out.summaryTitle = title.value;
	const md = checkMultiLine(item.summaryMd, `${label}.summaryMd`, { max: MAX_LONG_TEXT, required: true });
	if (!md.ok) return md;
	out.summaryMd = md.value;
	if (item.entry !== undefined) {
		const entry = checkSingleLine(item.entry, `${label}.entry`, { max: 1000, allowEmpty: true });
		if (!entry.ok) return entry;
		out.entry = entry.value;
	}
	if (item.evidencePaths !== undefined) {
		const arr = checkStringArray(item.evidencePaths, `${label}.evidencePaths`, { max: 30, maxItem: 300 });
		if (!arr.ok) return arr;
		const paths = [];
		for (let i = 0; i < arr.value.length; i += 1) {
			const p = safeProjectRelativePath(arr.value[i]);
			if (!p) return fail("INVALID_PATH", `${label}.evidencePaths[${i}] must be a safe project-relative path`);
			paths.push(p);
		}
		out.evidencePaths = paths;
	}
	if (item.snapshotId !== undefined) {
		const sid = checkSingleLine(item.snapshotId, `${label}.snapshotId`, { max: 120 });
		if (!sid.ok) return sid;
		out.snapshotId = sid.value;
	}
	return ok(out);
}

const T6_DISPOSITION_STATUSES = Object.freeze(["accepted", "superseded", "irrelevant-with-reason", "unresolved"]);
const T6_ATTESTATION_KEYS = Object.freeze([
	"indirect-writes-unknown",
	"indirectWritesReviewed",
	"permission-missing",
	"scan-truncated",
	"candidates-truncated",
]);

function checkT6Block(value: any): any {
	const closed = checkClosed(value, ["dispositions", "attestations"], "t6");
	if (closed) return closed;
	const out: any = {};
	if (value.dispositions !== undefined) {
		if (!Array.isArray(value.dispositions)) {
			return fail("INVALID_FIELD", "t6.dispositions must be an array of {key,status,reason?}");
		}
		if (value.dispositions.length > 500) {
			return fail("TOO_MANY_ITEMS", "t6.dispositions exceeds 500 items");
		}
		const seen = new Set();
		const items = [];
		for (let i = 0; i < value.dispositions.length; i += 1) {
			const label = `t6.dispositions[${i}]`;
			const c = checkClosed(value.dispositions[i], ["key", "status", "reason"], label);
			if (c) return c;
			const key = checkSingleLine(value.dispositions[i].key, `${label}.key`, { max: 400 });
			if (!key.ok) return key;
			if (seen.has(key.value)) return fail("DUPLICATE_KEY", `${label}.key duplicated: ${key.value}`);
			seen.add(key.value);
			const status = checkSingleLine(value.dispositions[i].status, `${label}.status`, { max: 40 });
			if (!status.ok) return status;
			if (!T6_DISPOSITION_STATUSES.includes(status.value)) {
				return fail("INVALID_FIELD", `${label}.status must be one of ${T6_DISPOSITION_STATUSES.join("|")}`);
			}
			const item: any = { key: key.value, status: status.value };
			if (status.value === "irrelevant-with-reason" && value.dispositions[i].reason === undefined) {
				return fail("MISSING_FIELD", `${label}.reason is required for irrelevant-with-reason`);
			}
			if (value.dispositions[i].reason !== undefined) {
				const reason = checkSingleLine(value.dispositions[i].reason, `${label}.reason`, { max: 600 });
				if (!reason.ok) return reason;
				item.reason = reason.value;
			}
			items.push(item);
		}
		out.dispositions = items;
	}
	if (value.attestations !== undefined) {
		if (!isRecord(value.attestations)) {
			return fail("INVALID_FIELD", "t6.attestations must be an object mapping gap code to reason");
		}
		const keys = Object.keys(value.attestations);
		if (keys.length > 50) return fail("TOO_MANY_ITEMS", "t6.attestations exceeds 50 entries");
		const attestations: Record<string, string> = {};
		for (const key of keys) {
			if (!T6_ATTESTATION_KEYS.includes(key)) {
				return fail("INVALID_FIELD", `t6.attestations has unknown key: ${key}`);
			}
			const reason = checkSingleLine(value.attestations[key], `t6.attestations.${key}`, { max: 600 });
			if (!reason.ok) return reason;
			attestations[key] = reason.value;
		}
		out.attestations = attestations;
	}
	return ok(out);
}

function normalizeSaveContentPlanUncached(input: any): any {
	if (!isRecord(input)) return fail("INVALID_SHAPE", "save content plan must be an object");
	const closed = checkClosed(
		input,
		[
			"schemaVersion",
			"kind",
			"phase",
			"focusPlan",
			"preconditions",
			"state",
			"context",
			"deficiencies",
			"assessments",
			"contentReviews",
			"close",
			"phaseAcceptance",
			"t6",
			"clearDirty",
			"contentHash",
		],
		"save_content_plan",
	);
	if (closed) return closed;
	if (input.schemaVersion !== undefined && input.schemaVersion !== SAVE_CONTENT_SCHEMA_VERSION) {
		return fail("UNSUPPORTED_SCHEMA", `schemaVersion must be ${SAVE_CONTENT_SCHEMA_VERSION}`);
	}
	if (input.kind !== undefined && input.kind !== SAVE_CONTENT_KIND) {
		return fail("INVALID_KIND", `kind must be ${SAVE_CONTENT_KIND}`);
	}
	const ph = checkPhase(input.phase, "phase");
	if (!ph.ok) return ph;
	const phase = ph.value;
	const out: any = { schemaVersion: SAVE_CONTENT_SCHEMA_VERSION, kind: SAVE_CONTENT_KIND, phase };
	if (input.focusPlan !== undefined) {
		const pl = checkPlan(input.focusPlan, "focusPlan", phase);
		if (!pl.ok) return pl;
		out.focusPlan = pl.value;
	}
	const pre = checkPreconditions(input.preconditions);
	if (!pre.ok) return pre;
	out.preconditions = pre.value;
	if (input.state !== undefined) {
		const state = checkStateBlock(input.state, phase);
		if (!state.ok) return state;
		out.state = state.value;
	}
	if (input.context !== undefined) {
		const context = checkContextBlock(input.context, phase);
		if (!context.ok) return context;
		out.context = context.value;
	}
	if (input.deficiencies !== undefined) {
		const arr = checkArray(input.deficiencies, "deficiencies", { max: 10 });
		if (!arr.ok) return arr;
		const items = [];
		for (let i = 0; i < arr.value.length; i += 1) {
			const r = checkDeficiency(arr.value[i], i);
			if (!r.ok) return r;
			items.push(r.value);
		}
		if (items.length > 0) out.deficiencies = items;
	}
	if (input.assessments !== undefined) {
		const arr = checkArray(input.assessments, "assessments", { max: 20 });
		if (!arr.ok) return arr;
		const items = [];
		for (let i = 0; i < arr.value.length; i += 1) {
			const r = checkAssessment(arr.value[i], i, phase);
			if (!r.ok) return r;
			items.push(r.value);
		}
		if (items.length > 0) out.assessments = items;
	}
	if (input.contentReviews !== undefined) {
		const arr = checkArray(input.contentReviews, "contentReviews", { max: 10 });
		if (!arr.ok) return arr;
		const items = [];
		for (let i = 0; i < arr.value.length; i += 1) {
			const r = checkContentReview(arr.value[i], i, phase);
			if (!r.ok) return r;
			items.push(r.value);
		}
		if (items.length > 0) out.contentReviews = items;
	}
	if (input.close !== undefined) {
		const arr = checkArray(input.close, "close", { max: 10 });
		if (!arr.ok) return arr;
		const items = [];
		for (let i = 0; i < arr.value.length; i += 1) {
			const r = checkClose(arr.value[i], i, phase);
			if (!r.ok) return r;
			items.push(r.value);
		}
		if (items.length > 0) out.close = items;
	}
	if (input.phaseAcceptance !== undefined) {
		if (typeof input.phaseAcceptance !== "boolean") {
			return fail("INVALID_FIELD", "phaseAcceptance must be boolean");
		}
		out.phaseAcceptance = input.phaseAcceptance;
	}
	if (input.t6 !== undefined) {
		const t6 = checkT6Block(input.t6);
		if (!t6.ok) return t6;
		if (Object.keys(t6.value).length > 0) out.t6 = t6.value;
	}
	if (input.clearDirty !== undefined) {
		if (typeof input.clearDirty !== "boolean") return fail("INVALID_FIELD", "clearDirty must be boolean");
		out.clearDirty = input.clearDirty;
	}
	// A content plan must perform at least one action.
	const hasAction = Boolean(
		(out.state && Object.keys(out.state).length > 0) ||
			(out.context && Object.keys(out.context).length > 0) ||
			(out.deficiencies && out.deficiencies.length > 0) ||
			(out.assessments && out.assessments.length > 0) ||
			(out.contentReviews && out.contentReviews.length > 0) ||
			(out.close && out.close.length > 0) ||
			out.phaseAcceptance !== undefined ||
			out.clearDirty === true,
	);
	if (!hasAction) return fail("EMPTY_PLAN", "save content plan must contain at least one action");
	return ok(out);
}

export function saveContentPlanHash(plan: any): string {
	const copy = isRecord(plan) ? { ...plan } : {};
	delete copy.contentHash;
	return createHash("sha256").update(JSON.stringify(copy)).digest("hex");
}

export function normalizeSaveContentPlan(input: any): any {
	const normalized = normalizeSaveContentPlanUncached(input);
	if (!normalized.ok) return normalized;
	if (isRecord(input) && input.contentHash !== undefined) {
		if (!isString(input.contentHash) || !HASH_RE.test(input.contentHash)) {
			return fail("INVALID_HASH", "contentHash must be a 64-char sha256 hex digest");
		}
		const actual = saveContentPlanHash(normalized.value);
		if (input.contentHash.toLowerCase() !== actual) {
			return fail("CONTENT_HASH_MISMATCH", "contentHash does not match the normalized plan content");
		}
	}
	return normalized;
}

export function buildSaveContentPlan(input: any): any {
	const normalized = normalizeSaveContentPlanUncached(input);
	if (!normalized.ok) return normalized;
	const contentHash = saveContentPlanHash(normalized.value);
	if (isRecord(input) && input.contentHash !== undefined) {
		if (!isString(input.contentHash) || !HASH_RE.test(input.contentHash)) {
			return fail("INVALID_HASH", "contentHash must be a 64-char sha256 hex digest");
		}
		if (input.contentHash.toLowerCase() !== contentHash) {
			return fail("CONTENT_HASH_MISMATCH", "contentHash does not match the normalized plan content");
		}
	}
	return ok({ ...normalized.value, contentHash });
}

export function verifySaveContentPlanHash(plan: any): any {
	if (!isRecord(plan)) return false;
	const result = normalizeSaveContentPlan(plan);
	return result.ok === true;
}

export function saveContentOpId(planOrHash: any): any {
	const hash = isRecord(planOrHash)
		? isString(planOrHash.contentHash)
			? planOrHash.contentHash
			: saveContentPlanHash(planOrHash)
		: isString(planOrHash)
			? planOrHash
			: "";
	if (!HASH_RE.test(hash)) return null;
	const opId = `${SAVE_CONTENT_OP_ID_PREFIX}${hash.slice(0, 32)}`;
	return isValidOperationId(opId) ? opId : null;
}

export function buildSaveContentSteps(plan: any): any {
	if (!isRecord(plan)) return [];
	const steps: any[] = [];
	const push = (id: string, op: string, input: any) => {
		steps.push({ id, op, status: "pending", input: cloneJson(input) });
	};
	const state = isRecord(plan.state) ? plan.state : null;
	if (state) {
		if (Array.isArray(state.patches) && state.patches.length > 0) {
			push("state_patch", "state_patch", { pairs: state.patches });
		}
		if (Array.isArray(state.decisions)) {
			state.decisions.forEach((item, index) => {
				push(`decision:${index}`, "state_add_decision", item);
			});
		}
		if (Array.isArray(state.results)) {
			state.results.forEach((item, index) => {
				push(`result:${index}`, "add_result", item);
			});
		}
		if (Array.isArray(state.openQuestions)) {
			push("open_questions", "state_set_open_questions", { items: state.openQuestions });
		}
		if (Array.isArray(state.pendingTodos)) {
			push("pending_todos", "state_set_pending_todos", { items: state.pendingTodos });
		}
		if (isRecord(state.recordSession)) {
			push("record_session", "state_record_session", state.recordSession);
		}
	}
	const context = isRecord(plan.context) ? plan.context : null;
	if (context) {
		if (Array.isArray(context.entries)) {
			context.entries.forEach((item, index) => {
				push(`context_entry:${index}`, "context_append_entry", item);
			});
		}
		if (isString(context.overview)) {
			push("context_overview", "context_update_overview", { text: context.overview });
		}
	}
	if (Array.isArray(plan.deficiencies)) {
		plan.deficiencies.forEach((item, index) => {
			push(`deficiency:${index}`, "add_deficiency", item);
		});
	}
	if (Array.isArray(plan.assessments)) {
		plan.assessments.forEach((item, index) => {
			push(`assessment:${index}`, "write_assessment", item);
		});
	}
	if (Array.isArray(plan.contentReviews)) {
		plan.contentReviews.forEach((item, index) => {
			push(`content_review:${index}`, "record_content_review", item);
		});
	}
	if (Array.isArray(plan.close)) {
		plan.close.forEach((item, index) => {
			push(`close:${index}`, "close_plan", item);
		});
	}
	if (typeof plan.phaseAcceptance === "boolean") {
		push("phase_acceptance", "apply_phase_acceptance", { accepted: plan.phaseAcceptance });
	}
	if (plan.clearDirty === true) {
		push("clear_dirty", "clear_dirty", { phase: plan.phase });
	}
	return steps;
}

function cloneJson(value: any): any {
	return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function createPendingSaveContentReceipt(input: any = {}): any {
	const rawPlan = input.plan;
	const built = buildSaveContentPlan(rawPlan);
	if (!built.ok) return built;
	const plan = built.value;
	const opId = asString(input.opId) ?? saveContentOpId(plan);
	if (!opId || !isValidOperationId(opId)) {
		return fail("INVALID_OPERATION_ID", "invalid save-content operation id");
	}
	if (!Number.isInteger(input.generation) || input.generation < 0) {
		return fail("INVALID_GENERATION", "receipt generation must be a non-negative integer");
	}
	const now = asString(input.now) ?? new Date().toISOString();
	const receipt: any = {
		schemaVersion: SAVE_CONTENT_SCHEMA_VERSION,
		kind: SAVE_CONTENT_RECEIPT_KIND,
		opId,
		projectRoot: asString(input.projectRoot) ?? null,
		generation: input.generation,
		status: "pending",
		createdAt: now,
		updatedAt: now,
		planHash: plan.contentHash,
		phase: plan.phase,
		...(plan.focusPlan ? { focusPlan: plan.focusPlan } : {}),
		expected: {
			phaseRevision: plan.preconditions.phaseRevision,
			dirty: true,
			stateDigest: plan.preconditions.stateDigest ?? null,
		},
		stateTransaction: {
			status: "pending",
			kind: "save_content",
			phase: plan.phase,
			expectedRevision: plan.preconditions.phaseRevision,
		},
		semanticAcceptance: {
			schemaVersion: 1,
			status: "not_evaluated",
			authority: "user",
			evaluatedByHarness: false,
			autoAccepted: false,
		},
		steps: buildSaveContentSteps(plan),
		error: null,
		reconciled: false,
	};
	if (isRecord(input.sessionBinding)) {
		const binding: Record<string, string> = {};
		for (const key of ["sessionId", "branchId", "leafId"]) {
			if (isString(input.sessionBinding[key]) && input.sessionBinding[key].length <= 120) {
				binding[key] = input.sessionBinding[key];
			}
		}
		if (Object.keys(binding).length > 0) receipt.sessionBinding = binding;
	}
	return ok(receipt);
}

export function updateSaveContentStep(receipt: any, stepId: any, update: any = {}): any {
	if (!isRecord(receipt) || !Array.isArray(receipt.steps)) {
		return fail("INVALID_RECEIPT", "save-content receipt is invalid");
	}
	const copy = cloneJson(receipt);
	const step = copy.steps.find((item: any) => isRecord(item) && item.id === stepId);
	if (!step) return fail("UNKNOWN_STEP", `unknown save-content step: ${stepId}`);
	if (update.status && ["pending", "committed", "failed", "unknown"].includes(update.status)) {
		step.status = update.status;
	}
	if (isString(update.at)) step.at = update.at;
	if (update.result !== undefined) step.result = cloneJson(update.result);
	if (update.error !== undefined) step.error = cloneJson(update.error);
	copy.updatedAt = asString(update.at) ?? new Date().toISOString();
	return ok(copy);
}

function asString(value: unknown): string | undefined {
	return isString(value) && value.length > 0 ? value : undefined;
}

export function reconcileSaveContentReceipt(receipt: any, observation: any, now?: any): any {
	const at = asString(now) ?? new Date().toISOString();
	const result: any = { changed: false, action: "terminal", receipt, observation: null };
	if (!isRecord(receipt) || receipt.kind !== SAVE_CONTENT_RECEIPT_KIND) return result;
	if (!["pending", "unknown"].includes(receipt.status)) return result;
	const obs = isRecord(observation) ? observation : {};
	const obsDirty = typeof obs.dirty === "boolean" ? obs.dirty : null;
	const obsRevision = Number.isInteger(obs.revision) && obs.revision >= 0 ? obs.revision : null;
	const expectedRevision =
		receipt.expected && Number.isInteger(receipt.expected.phaseRevision) ? receipt.expected.phaseRevision : null;
	const observationOut = { dirty: obsDirty, revision: obsRevision, expectedRevision };
	if (obsDirty === null || obsRevision === null) return { ...result, observation: observationOut };
	if (obsDirty === false) {
		const next = cloneJson(receipt);
		const readback = {
			ok: true,
			dirty: false,
			revision: obsRevision,
			checkedAt: at,
			source: "engine_readback_reconcile",
		};
		next.status = "committed";
		next.updatedAt = at;
		next.reconciled = true;
		next.readback = readback;
		next.error = null;
		next.stateTransaction = {
			...(isRecord(next.stateTransaction) ? next.stateTransaction : {}),
			status: "committed",
			committedRevision: obsRevision,
			dirtyAfter: false,
		};
		next.steps = Array.isArray(next.steps)
			? next.steps.map((step: any) => ({ ...step, status: "committed", readback }))
			: [];
		return { changed: true, action: "committed", receipt: next, observation: observationOut };
	}
	const started =
		Array.isArray(receipt.steps) &&
		receipt.steps.some((step: any) => ["committed", "failed", "unknown"].includes(step?.status));
	if (!started && expectedRevision !== null && obsRevision === expectedRevision) {
		const next = cloneJson(receipt);
		next.status = "failed";
		next.updatedAt = at;
		next.reconciled = true;
		next.error = {
			code: "RECONCILED_NOT_EXECUTED",
			message: "readback shows dirty state at expected revision; operation did not execute",
		};
		next.stateTransaction = {
			...(isRecord(next.stateTransaction) ? next.stateTransaction : {}),
			status: "failed",
		};
		return { changed: true, action: "failed", receipt: next, observation: observationOut };
	}
	return { ...result, action: "unknown", receipt, observation: observationOut };
}
