import { isPlainObject } from "./contract.ts";
import { normalizePhaseNumber, normalizePlanKey } from "./repository-views.ts";

const MAX_STATUS_BYTES = 4 * 1024 * 1024;
const PHASE_NUMBER = /^\d{1,3}(?:\.\d{1,3}){0,4}$/u;
const PLAN_NUMBER = /^\d{1,3}(?:\.\d{1,3}){0,4}\s*-\s*\d{1,2}$/u;

function check(ok: unknown): asserts ok {
	if (!ok) throw new Error("Invalid phase status");
}

function filled(value: unknown): value is string {
	return typeof value === "string" && !!value.trim();
}

function revision(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validEntries(value: unknown, validate: (entry: Record<string, unknown>) => void) {
	check(Array.isArray(value) && value.length);
	const seen = new Set<string>();
	for (const entry of value) {
		check(isPlainObject(entry) && filled(entry.criterion_id) && !seen.has(entry.criterion_id));
		seen.add(entry.criterion_id);
		validate(entry);
	}
}

function validateStaleness(value: Record<string, unknown>) {
	check(value.stale === undefined || typeof value.stale === "boolean");
	check(value.stale_reason === undefined || typeof value.stale_reason === "string");
}

function validateAcceptance(value: unknown) {
	check(isPlainObject(value) && typeof value.accepted_by_user === "boolean");
	check(value.accepted_by_user ? filled(value.accepted_at) : value.accepted_at == null);
	validateStaleness(value);
	if (value.override != null) {
		const override = value.override;
		check(isPlainObject(override) && filled(override.reason) && filled(override.at));
		if (override.exemptions != null) validEntries(override.exemptions, (entry) => check(filled(entry.reason)));
	}
}

function validateResult(value: Record<string, unknown>) {
	check(value.status === "pass" || value.status === "fail" || value.status === "inconclusive");
	check(Array.isArray(value.evidence) && value.evidence.length && value.evidence.every(filled));
}

function validateAssessment(value: unknown) {
	check(isPlainObject(value) && (value.source === "ai-assisted" || value.source === "mechanical"));
	validateResult(value);
	validateStaleness(value);
	check(filled(value.updated_at));
	check(value.provisional === undefined || typeof value.provisional === "boolean");
	if (value.reviewed_by !== undefined) {
		check(
			!value.provisional &&
				(value.reviewed_by === "phy-code-review" || value.reviewed_by === "phy-derivation-review"),
		);
	}
	if (value.criteria != null) validEntries(value.criteria, validateResult);
}

function validatePlans(value: unknown, phase: string) {
	check(isPlainObject(value));
	const seen = new Set<string>();
	for (const [key, plan] of Object.entries(value)) {
		const id = normalizePlanKey(key);
		check(
			PLAN_NUMBER.test(key.trim()) &&
				id &&
				id.startsWith(`${phase}-`) &&
				!id.endsWith("-00") &&
				!seen.has(id) &&
				isPlainObject(plan),
		);
		seen.add(id);
		check(plan.plan_hash === undefined || typeof plan.plan_hash === "string");
		if (plan.assessment != null) validateAssessment(plan.assessment);
		if (plan.acceptance != null) validateAcceptance(plan.acceptance);
	}
}

interface PropertySpan {
	keyStart: number;
	keyEnd: number;
	valueStart: number;
	valueEnd: number;
}

/**
 * JSON.parse validates syntax; this token walk rejects duplicate keys and
 * locates the session properties without reserializing old or unknown values.
 */
function sessionSpans(text: string) {
	const tokens = text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]:,]|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/gu);
	const spans = new Map<string, PropertySpan>();
	let last: PropertySpan | undefined;
	function take() {
		const token = tokens.next();
		check(!token.done);
		return token.value;
	}
	function visit(token: RegExpExecArray, depth: number, session = false): number {
		check(depth <= 100);
		if (token[0] === "{") {
			const keys = new Set<string>();
			let key = take();
			while (key[0] !== "}") {
				const name = JSON.parse(key[0]) as string;
				check(!keys.has(name));
				keys.add(name);
				check(take()[0] === ":");
				const value = take();
				const valueEnd = visit(value, depth + 1, depth === 0 && name === "session");
				if (session) {
					last = { keyStart: key.index, keyEnd: key.index + key[0].length, valueStart: value.index, valueEnd };
					spans.set(name, last);
				}
				key = take();
				if (key[0] === ",") key = take();
			}
			return key.index + 1;
		}
		if (token[0] === "[") {
			let value = take();
			while (value[0] !== "]") {
				visit(value, depth + 1);
				value = take();
				if (value[0] === ",") value = take();
			}
			return value.index + 1;
		}
		return token.index + token[0].length;
	}
	visit(take(), 0);
	check(last);
	return { spans, last };
}

/** Compute a clear-dirty CAS preview after the caller verifies the phase, T6 and external write barriers. */
export function previewDirtyClear(
	statusText: string,
	phase: string,
	expectedRevision: number,
): { after: string; revision: number; lastSavedRevision: number } {
	if (!revision(expectedRevision)) throw new Error("Invalid expected revision");
	check(typeof phase === "string" && PHASE_NUMBER.test(phase));
	const phaseId = normalizePhaseNumber(phase);
	check(phaseId);
	check(
		typeof statusText === "string" &&
			Buffer.byteLength(statusText) <= MAX_STATUS_BYTES &&
			Buffer.from(statusText).toString("utf8") === statusText,
	);
	const status: unknown = JSON.parse(statusText.replace(/^\uFEFF/u, ""));
	check(isPlainObject(status) && status.schema_version === 1);
	if (status.archived || status.archive || status.archive_ref) throw new Error("Archived phase is read-only");
	check(status.plan_decl_hash == null || typeof status.plan_decl_hash === "string");
	validatePlans(status.plans, phaseId);
	validateAcceptance(status.phase_acceptance);
	if (status.orphaned_plans != null) {
		check(isPlainObject(status.orphaned_plans));
		for (const entry of Object.values(status.orphaned_plans)) {
			check(
				isPlainObject(entry) &&
					isPlainObject(entry._migrated) &&
					filled(entry._migrated.at) &&
					filled(entry._migrated.from_plan_key),
			);
		}
	}
	const session = status.session;
	check(isPlainObject(session) && typeof session.dirty === "boolean");
	const current = session.revision === undefined ? 0 : session.revision;
	const saved = session.last_saved_revision;
	if (!revision(current) || current >= Number.MAX_SAFE_INTEGER || current !== expectedRevision)
		throw new Error("Phase status revision conflict");
	if (!revision(saved) || saved >= Number.MAX_SAFE_INTEGER) throw new Error("Invalid last saved revision");

	const { spans, last } = sessionSpans(statusText);
	const dirty = spans.get("dirty");
	const lastSaved = spans.get("last_saved_revision");
	const oldRevision = spans.get("revision");
	const integer = (span: PropertySpan) => /^(?:0|[1-9]\d*)$/u.test(statusText.slice(span.valueStart, span.valueEnd));
	check(dirty && lastSaved && integer(lastSaved) && (!oldRevision || integer(oldRevision)));

	const next = current + 1;
	const lastSavedRevision = saved + 1;
	const edits = [
		{ start: dirty.valueStart, end: dirty.valueEnd, text: "false" },
		{ start: lastSaved.valueStart, end: lastSaved.valueEnd, text: String(lastSavedRevision) },
	];
	if (oldRevision) {
		edits.push({ start: oldRevision.valueStart, end: oldRevision.valueEnd, text: String(next) });
	} else {
		const previousLine = statusText.lastIndexOf("\n", last.keyStart - 1);
		const indent = statusText.slice(previousLine + 1, last.keyStart);
		const newline = previousLine > 0 && statusText[previousLine - 1] === "\r" ? "\r\n" : "\n";
		const separator = previousLine >= 0 && /^[ \t]*$/u.test(indent) ? newline + indent : "";
		const colon = statusText.slice(last.keyEnd, last.valueStart);
		edits.push({ start: last.valueEnd, end: last.valueEnd, text: `,${separator}"revision"${colon}${next}` });
	}
	let after = statusText;
	for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
		after = after.slice(0, start) + text + after.slice(end);
	}
	check(Buffer.byteLength(after) <= MAX_STATUS_BYTES);
	return { after, revision: next, lastSavedRevision };
}
