// The existing-project ledger is append-only and never grants authority over project state.
import { isPlainObject, validateNoForbiddenKeys } from "./contract.ts";
import { isDay } from "./record-query.ts";
import { deficiencyFingerprint, parseLedger } from "./repository-records.ts";
import { normalizePhaseNumber, normalizePlanKey } from "./repository-views.ts";

const sources = ["user", "save-work", "run-plan", "code-review", "derivation-review"];
const surfaces = ["dispatch", "roles", "skill", "preset", "tool", "model", "env"];
const codes = ["BRIEF", "ROUTE", "TOOL", "SKILL", "PROMPT", "MODEL", "STATE", "ENV"];
const required = ["symptom", "expected", "actual", "evidence"];
const text = { type: "string", maxLength: 2000 };
export const deficiencyStatus = { type: "string", enum: ["candidate", "open"] };
export const deficiencyFields = {
	symptom: text,
	expected: text,
	actual: text,
	evidence: text,
	impact: text,
	code: { ...text, description: codes.join("|") },
	repro: text,
	surface: { type: "string", enum: surfaces },
};
export const deficiencySource = { type: "string", enum: sources };
export const deficienciesSchema = {
	type: "array",
	maxItems: 10,
	items: {
		type: "object",
		additionalProperties: false,
		required,
		properties: {
			...deficiencyFields,
			phase: { type: "string" },
			plan: { type: "string" },
			status: deficiencyStatus,
		},
	},
};
const header =
	"# DEFICIENCIES\n\n> PhysGo 项目缺陷与能力缺口账本（append-only；不是状态来源，resume 不读）。\n> 状态：candidate → open → fixed / wontfix / accepted；归因默认 unknown，由 reviewer/人工复核。\n\n";

export class DeficiencyError extends Error {}
function check(ok: unknown, message = "Invalid deficiency fields"): asserts ok {
	if (!ok) throw new DeficiencyError(message);
}
function line(value: unknown, optional = false, max = 2000) {
	check(
		typeof value === "string" &&
			!/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value) &&
			value.trim().length <= max &&
			(optional || value.trim()),
	);
	return value.trim();
}
function normalize(item: unknown, standalone: boolean) {
	check(
		isPlainObject(item) &&
			Object.keys(item).every(
				(k) => Object.hasOwn(deficienciesSchema.items.properties, k) || (standalone && k === "source"),
			),
	);
	const out: Record<string, string> = {};
	for (const k of required) out[k] = line(item[k]);
	// Preserve original casing and field order in the gateway's save plan hash.
	for (const k of ["impact", "code", "repro"]) if (item[k] !== undefined) out[k] = line(item[k], true);
	check(!out.code || codes.includes(out.code.toUpperCase()));
	if (item.phase !== undefined) {
		const raw = line(item.phase, false, 32);
		const phase = normalizePhaseNumber(raw);
		check(phase && /^\d{1,3}(?:\.\d{1,3}){0,4}$/.test(raw));
		out.phase = phase;
	}
	if (item.plan !== undefined) {
		const raw = line(item.plan, false, 40);
		const plan = normalizePlanKey(raw);
		check(
			out.phase && plan && /^\d{1,3}(?:\.\d{1,3}){0,4}\s*-\s*\d{1,4}$/.test(raw) && plan.startsWith(`${out.phase}-`),
		);
		out.plan = plan;
	}
	for (const [key, allowed] of [
		["surface", surfaces],
		["status", deficiencyStatus.enum],
		["source", sources],
	] as const) {
		const value = item[key];
		if (value !== undefined) {
			check(typeof value === "string" && allowed.includes(value));
			out[key] = value;
		}
	}
	return out;
}
export function normalizeDeficiencyAdd(input: unknown) {
	check(isPlainObject(input) && input.op === "deficiency_add" && validateNoForbiddenKeys(input).ok);
	const { op: _, ...item } = input;
	const out = normalize(item, true);
	out.source ??= "user";
	return out;
}
export function normalizeDeficiencies(items: unknown) {
	check(Array.isArray(items) && items.length <= 10);
	return items.map((item) => normalize(item, false));
}
export function projectDeficiencies(before: string | null, items: readonly unknown[], date: string) {
	const max = 4 * 1024 * 1024;
	check(isDay(date) && items.length > 0 && items.length <= 10 && Buffer.byteLength(before ?? "") <= max);
	const entries = parseLedger(before ?? "", "", true);
	const seen = new Set<number>();
	const fingerprints = new Map<string, { id: string; status: string }>();
	let highest = 0;
	for (const e of entries) {
		const n = Number(e.id.slice(2));
		check(
			isDay(e.date) &&
				Number.isSafeInteger(n) &&
				n > 0 &&
				!seen.has(n) &&
				["candidate", "open", "accepted", "fixed", "stale", "wontfix"].includes(e.status),
			"Ambiguous ledger entry",
		);
		seen.add(n);
		highest = Math.max(highest, n);
		if (!fingerprints.has(e.fingerprint)) fingerprints.set(e.fingerprint, { id: e.id, status: e.status });
	}
	let after = before ?? "";
	const clean = (value: string) => value.replace(/\s+/gu, " ");
	const results = items.map((item) => {
		const row = normalize(item, true);
		const scope = row.plan || row.phase || "project";
		const code = row.code?.toUpperCase() ?? "";
		const symptom = clean(row.symptom),
			expected = clean(row.expected),
			actual = clean(row.actual);
		const fingerprint = deficiencyFingerprint(date, scope, code, symptom, expected, actual);
		const receipt = { schema_version: 1, ok: true, path: "PhysGo/DEFICIENCIES.md", fingerprint };
		const duplicate = fingerprints.get(fingerprint);
		if (duplicate) return { ...receipt, ...duplicate, duplicate: true };
		check(Number.isSafeInteger(++highest));
		const id = `D-${String(highest).padStart(3, "0")}`,
			status = row.status ?? "candidate";
		const lines = [
			`## ${date} · ${scope} · ${id}`,
			`- 状态: ${status}`,
			`- 来源: ${row.source ?? "save-work"}`,
			`- 症状: ${symptom}`,
			`- 期望: ${expected}`,
			`- 实际: ${actual}`,
			`- 影响: ${clean(row.impact || "未标注")}`,
			`- 证据: ${clean(row.evidence)}`,
			"- 归因: unknown",
			...(row.surface ? [`- 升级面: ${row.surface}`] : []),
			...(code ? [`- 症状码: ${code}`] : []),
			`- 复现: ${clean(row.repro || "未复现")}`,
			"- 处置: 待归因",
			`- 指纹: ${fingerprint}`,
		];
		// The owner opens Markdown in universal-newline mode. Never normalize on a duplicate.
		after = after.replace(/\r\n?/g, "\n");
		const prefix = !after.trim() ? header : after.endsWith("\n\n") ? "" : after.endsWith("\n") ? "\n" : "\n\n";
		after += `${prefix + lines.join("\n")}\n`;
		fingerprints.set(fingerprint, { id, status });
		return { ...receipt, id, status, duplicate: false };
	});
	check(Buffer.byteLength(after) <= max, "Oversized ledger");
	return { after, results };
}
