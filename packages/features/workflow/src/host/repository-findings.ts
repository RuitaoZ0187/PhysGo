// Existing PhysGo save-content state projection. Callers own phase, mirror and transaction checks.
import { createHash } from "node:crypto";
import { archivedResults } from "../engine/archive/memory.ts";
import { canonicalJson, isPlainObject } from "./contract.ts";
import { normalizePhaseNumber } from "./repository-views.ts";

type Row = Record<string, unknown>;
type Patch = { field: string; value: string };
type Decision = { phase?: string; summary: string; rationale?: string };
type Result = {
	id: string;
	description: string;
	equation?: string;
	units?: string;
	validity?: string;
	phase?: string;
	verified?: boolean;
};
type Findings = { patches?: Patch[]; results?: Result[]; decisions?: Decision[] };
const fields = new Map([
	["Last Activity", "last_activity"],
	["Last Activity Description", "last_activity_desc"],
	["Status", "status"],
]);
const placeholders = new Set(["None", "None yet.", "No conventions locked yet.", "-"]);

function check(valid: unknown, reason: string): asserts valid {
	if (!valid) throw new Error(`Invalid save findings: ${reason}`);
}
function single(value: unknown, max = 2000, empty = false) {
	check(typeof value === "string" && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value), "single-line text required");
	const text = value.trim();
	check((empty || text.length > 0) && text.length <= max, "text length");
	return text;
}
function rows(value: unknown, keys: string[], max = 20): Row[] {
	if (value === undefined) return [];
	check(Array.isArray(value) && value.length <= max, "item list");
	return Array.from(value, (item) => {
		check(isPlainObject(item) && Object.keys(item).every((k) => keys.includes(k)), "unsupported record fields");
		return item;
	});
}
function scope(raw: unknown, phase: string) {
	if (raw === undefined) return {};
	const value = single(raw, 32);
	check(/^\d{1,3}(?:\.\d{1,3}){0,4}$/.test(value) && normalizePhaseNumber(value) === phase, "cross-phase record");
	return { phase };
}
function normalize(input: Row, phase: string): Findings {
	check(
		isPlainObject(input) && /^\d{2,3}(?:\.\d{1,3}){0,4}$/.test(phase) && normalizePhaseNumber(phase) === phase,
		"phase",
	);
	const out: Findings = {};
	const used = new Set<string>();
	for (const item of rows(input.patches, ["field", "value"], 50)) {
		const field = single(item.field, 120);
		const value = single(item.value, 2000, true);
		check(fields.has(field) && !used.has(field), "unsupported or repeated patch");
		if (field === "Status")
			check(["Paused", "Executing", "Ready to plan", "Researching"].includes(value), "unsupported status");
		// Python parses JSON containers as structured values; they cannot round-trip text fields.
		if (value.startsWith("{") || value.startsWith("[")) {
			let structured = false;
			try {
				JSON.parse(value);
				structured = true;
			} catch {
				/* Plain prose. */
			}
			check(!structured, "structured patch");
		}
		used.add(field);
		out.patches ??= [];
		out.patches.push({ field, value });
	}
	const results = normalizeResults(input.results, phase);
	if (results.length) out.results = results;
	for (const item of rows(input.decisions, ["phase", "summary", "rationale"])) {
		const decision: Decision = { ...scope(item.phase, phase), summary: single(item.summary, 1200) };
		if (item.rationale !== undefined) decision.rationale = single(item.rationale, 2000, true);
		out.decisions ??= [];
		out.decisions.push(decision);
	}
	return out;
}

function normalizeResults(items: unknown, phase?: string) {
	const results: Result[] = [];
	const ids = new Set<string>();
	for (const item of rows(items, ["id", "description", "equation", "units", "validity", "phase", "verified"])) {
		const id = single(item.id, 64);
		check(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) && !ids.has(id), "duplicate or invalid result id");
		ids.add(id);
		const result: Result = { id, description: single(item.description) };
		for (const key of ["equation", "units", "validity"] as const)
			if (item[key] !== undefined) result[key] = single(item[key], 600, true);
		if (item.phase !== undefined) {
			check(phase, "invalid result phase");
			Object.assign(result, scope(item.phase, phase));
		}
		if (item.verified !== undefined) {
			check(typeof item.verified === "boolean", "verified must be boolean");
			result.verified = item.verified;
		}
		results.push(result);
	}
	return results;
}

export function normalizeFindings(input: Row, phase: string): Row {
	return normalize(input, phase);
}

function section(lines: string[], name: string) {
	let start = -1,
		end = lines.length;
	for (const [i, line] of lines.entries()) {
		const h = /^(#{1,6})\s+(.+?)\s*$/.exec(line.trim());
		if (!h) continue;
		if (start !== -1 && end === lines.length) end = i;
		if (h[2] === name) {
			check(start === -1 && h[1] === "##", `ambiguous ${name}`);
			start = i;
		}
	}
	check(start !== -1, `missing ${name}`);
	return { start: start + 1, end };
}
function append(lines: string[], name: string, bullets: string[]) {
	if (!bullets.length) return;
	const { start, end } = section(lines, name);
	const body = lines.slice(start, end).filter((s) => !placeholders.has(s.trim()));
	let at = body.length;
	while (at > 0 && !body[at - 1].trim()) at--;
	body.splice(at, 0, ...bullets);
	lines.splice(start, end - start, ...body);
}
function records(raw: unknown) {
	check(Array.isArray(raw) && raw.every(isPlainObject), "invalid state records");
	return [...raw];
}
export function projectFindings(state: Row, markdown: string, findings: Row, phase: string, timestamp: string): string {
	const data = normalize(findings, phase);
	if (!Object.keys(data).length) return markdown;
	check(
		isPlainObject(state.position) && normalizePhaseNumber(state.position.current_phase) === phase,
		"not current phase",
	);
	return project(state, markdown, data, phase, timestamp);
}

// Standalone result_add may be project-wide. It never changes the focus or dirty state.
export function projectStandaloneResult(state: Row, markdown: string, item: Row, timestamp: string) {
	const phase = normalizePhaseNumber(item.phase);
	return project(state, markdown, { results: normalizeResults([item], phase) }, phase, timestamp);
}
function project(state: Row, markdown: string, data: Findings, phase: string | undefined, timestamp: string): string {
	check(
		/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/.test(timestamp) && Number.isFinite(Date.parse(timestamp)),
		"timestamp",
	);
	check(isPlainObject(state.position), "missing position");
	check(!state.mirror_sync_pending, "mirror pending");
	if (state.archived_phases != null)
		check(
			isPlainObject(state.archived_phases) &&
				(!phase || !Object.keys(state.archived_phases).some((p) => normalizePhaseNumber(p) === phase)),
			"archived phase",
		);
	check(!/^\s*(?:```|~~~)/m.test(markdown) && !/[\u0085\u2028\u2029]/u.test(markdown), "unsupported markdown");
	const lines = markdown.split(/\r\n|\n|\r/);
	if (lines.at(-1) === "") lines.pop();
	const position = { ...state.position };
	const results = records(state.intermediate_results);
	const decisions = records(state.decisions);
	const history = state.history_index;
	check(history == null || isPlainObject(history), "invalid history");
	const archived = history == null ? [] : records(history.entries);
	const ids = archivedResults(markdown);
	if (isPlainObject(state.archived_phases))
		for (const row of Object.values(state.archived_phases)) {
			check(isPlainObject(row) && Array.isArray(row.entry_ids), "invalid archived phase");
			for (const id of row.entry_ids) ids.add(single(id, 2000));
		}
	for (const row of [...results, ...decisions, ...archived])
		for (const key of ["id", "entry_id"]) if (typeof row[key] === "string") ids.add(row[key].trim());
	for (const { field, value } of data.patches ?? []) {
		const { start, end } = section(lines, "Current Position");
		const prefix = `**${field}:**`;
		const labels = lines.slice(start, end).flatMap((line, i) => (line.trim().startsWith(prefix) ? [start + i] : []));
		check(labels.length === 1 && lines[labels[0]].startsWith(prefix), "ambiguous field");
		const key = fields.get(field)!;
		check(lines[labels[0]].slice(prefix.length).trim() === String(position[key] ?? "none"), "divergent position");
		lines[labels[0]] = `${prefix} ${value}`;
		position[key] = value;
	}
	const decisionLines: string[] = [];
	for (const item of data.decisions ?? []) {
		const entry = {
			phase: item.phase ?? null,
			summary: item.summary,
			rationale: item.rationale ?? "",
			recorded_at: timestamp,
		};
		const payload = { list: "decisions", index: decisions.length, entry };
		const id = `e-${createHash("sha256").update(canonicalJson(payload)).digest("hex").slice(0, 16)}`;
		check(!ids.has(id), "duplicate decision id");
		ids.add(id);
		decisions.push({ ...entry, entry_id: id });
		decisionLines.push(
			`- ${entry.phase ? `Phase ${phase}: ` : ""}${entry.summary}${entry.rationale ? `（${entry.rationale}）` : ""}`,
		);
	}
	append(lines, "Decisions", decisionLines);
	const resultLines: string[] = [];
	for (const item of data.results ?? []) {
		check(!ids.has(item.id), "duplicate or archived result id");
		ids.add(item.id);
		results.push({
			id: item.id,
			description: item.description,
			equation: item.equation ?? null,
			units: item.units ?? null,
			validity: item.validity ?? null,
			phase: item.phase ?? null,
			verified: item.verified ?? false,
			recorded_at: timestamp,
		});
		resultLines.push(`- \`${item.id}\`: ${item.description}`);
	}
	append(lines, "Intermediate Results", resultLines);
	const output = `${lines.join("\n")}\n`;
	if (data.patches) state.position = position;
	if (data.decisions) state.decisions = decisions;
	if (data.results) state.intermediate_results = results;
	state._synced_at = timestamp;
	return output;
}
