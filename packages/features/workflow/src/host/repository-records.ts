import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { existsSync, lstatSync } from "../engine/files.ts";
import { isPlainObject } from "./contract.ts";
import { isDay, searchTerm, sinceDay } from "./record-query.ts";
import { document, type Row, record } from "./repository-plan.ts";

export const standardConventions = [
	"metric_signature",
	"fourier_convention",
	"natural_units",
	"gauge_choice",
	"regularization_scheme",
	"renormalization_scheme",
	"coordinate_system",
	"spin_basis",
	"state_normalization",
	"coupling_convention",
	"index_positioning",
	"time_ordering",
	"commutation_convention",
	"levi_civita_sign",
	"generator_normalization",
	"covariant_derivative_sign",
	"gamma_matrix_convention",
	"creation_annihilation_order",
];
export function repositoryConventions(base: string, state: Row) {
	const lock = record(state.convention_lock);
	const path = join(base, "CONVENTIONS.md");
	return {
		vocabulary: Object.fromEntries(
			[...new Set([...standardConventions, "custom_conventions", ...Object.keys(lock)])].map((k) => [
				k,
				k.replaceAll("_", " "),
			]),
		),
		convention_lock: lock,
		conventions_md_exists: existsSync(path) && lstatSync(path).isFile(),
		locked: Object.fromEntries(
			Object.entries(lock).filter(([key, value]) => key !== "custom_conventions" && value !== null),
		),
		unlocked_keys: standardConventions.filter((key) => lock[key] == null),
		custom_conventions: record(lock.custom_conventions),
	};
}

// Match the bounded v1 gateway response, keeping repository-relative paths.
function relativeValues(root: string, value: unknown, depth = 0): unknown {
	if (depth > 8) return null;
	if (typeof value === "string") return value === root ? "." : value.replaceAll(`${root}/`, "");
	if (Array.isArray(value)) return value.slice(0, 100).map((v) => relativeValues(root, v, depth + 1));
	if (isPlainObject(value))
		return Object.fromEntries(
			Object.entries(value)
				.slice(0, 100)
				.map(([k, v]) => [k, relativeValues(root, v, depth + 1)]),
		);
	return value;
}
export function historicalRecord(row: Row) {
	return (
		!!row.archived ||
		!!row.archive_ref ||
		row.completed === true ||
		row.resolved === true ||
		[row.status, row.state].some(
			(s) =>
				typeof s === "string" &&
				/^(superseded|withdrawn|archived|done|completed|resolved|closed|rejected|cancelled)$/i.test(s),
		)
	);
}

// Old projects may have no synthesis object at all. Never fabricate its method or approval.
export function selectedResultIds(state: Row): Set<string> | undefined {
	const synth = record(state.current_synthesis);
	const source = synth.selected_results ?? synth.selectedResults ?? state.selected_results;
	if (source === undefined) return;
	if (!Array.isArray(source)) throw Error("Invalid selected results");
	const ids = new Set<string>();
	for (const item of source) {
		const row = record(item);
		const id = typeof item === "string" ? item : (row.result_id ?? row.resultId ?? row.id ?? row.ref);
		if (typeof id === "string") ids.add(id);
	}
	return ids;
}

export function repositorySelection(state: Row) {
	const ids = selectedResultIds(state);
	if (!ids) return;
	const archived = record(state.archived_phases);
	return (Array.isArray(state.intermediate_results) ? state.intermediate_results : []).filter(
		(r): r is Row =>
			isPlainObject(r) &&
			typeof r.id === "string" &&
			ids.has(r.id) &&
			!historicalRecord(r) &&
			!Object.hasOwn(archived, String(r.phase)),
	);
}

// The saved view intentionally hides inactive records. Health must also inspect the
// original selection, otherwise a withdrawn citation simply disappears from view.
export function synthesisWarnings(state: Row) {
	const warnings: string[] = [];
	const archived = record(state.archived_phases);
	const check = (field: string, source: unknown, key: string, ids: Set<string>) => {
		if (!ids.size) return;
		const seen = new Set<string>();
		for (const row of Array.isArray(source) ? source : []) {
			const item = record(row);
			const id = item[key];
			if (typeof id !== "string" || !ids.has(id)) continue;
			if (seen.has(id)) warnings.push(field + " · " + id + " · duplicate source ID");
			seen.add(id);
			if (historicalRecord(item) || Object.hasOwn(archived, String(item.phase)))
				warnings.push(
					field + " · " + id + " · inactive source (" + (item.status ?? item.state ?? "archived") + ")",
				);
		}
		for (const id of ids) if (!seen.has(id)) warnings.push(field + " · " + id + " · missing source");
	};
	const synth = record(state.current_synthesis);
	const selected = synth.selected_results ?? synth.selectedResults ?? state.selected_results;
	if (selected != null && !Array.isArray(selected)) warnings.push("selected_results · invalid list");
	else if (Array.isArray(selected)) {
		const ids = selectedResultIds(state)!;
		if (ids.size !== selected.length) warnings.push("selected_results · duplicate or invalid reference");
		check("selected_results", state.intermediate_results, "id", ids);
	}
	// A synthesis decision_id can denote a standalone decision. Only an explicit
	// source reference binds it to decisions[].entry_id.
	const active = new Set<string>();
	for (const item of Array.isArray(synth.active_decisions) ? synth.active_decisions : []) {
		const id = typeof item === "string" ? item : record(item).entry_id;
		if (typeof id === "string") active.add(id);
	}
	check("active_decisions", state.decisions, "entry_id", active);
	return warnings;
}

const fields = ["id", "description", "equation", "units", "validity", "phase"];
export function repositoryResults(root: string, state: Row, input: Row) {
	const rows = state.intermediate_results ?? [];
	if (!Array.isArray(rows) || !rows.every(isPlainObject)) throw new Error("Invalid intermediate result records");
	const id = input.resultId;
	if (input.op === "result_show" && id !== undefined) {
		if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) throw new Error("Invalid resultId");
		return { result: relativeValues(root, rows.find((row) => row.id === id) ?? null) };
	}
	const term = input.op === "result_search" ? searchTerm(input.term).toLowerCase() : undefined;
	const selected =
		term === undefined
			? rows
			: rows.filter((row) =>
					fields.some((key) => {
						const value = row[key];
						return (
							(typeof value === "string" || typeof value === "number") &&
							String(value).toLowerCase().includes(term)
						);
					}),
				);
	return {
		[term === undefined ? "results" : "hits"]: relativeValues(root, selected),
		total: selected.length,
		truncated: selected.length > 100,
	};
}

const aliases = new Map([
	["状态", "status"],
	["来源", "source"],
	["症状", "symptom"],
	["期望", "expected"],
	["实际", "actual"],
	["影响", "impact"],
	["证据", "evidence"],
	["归因", "attribution"],
	["layer", "attribution"],
	["升级面", "surface"],
	["症状码", "code"],
	["复现", "repro"],
	["处置", "disposition"],
	["指纹", "fingerprint"],
	["会话", "session"],
]);
for (const name of [...aliases.values()]) aliases.set(name, name);
const ledger = "PhysGo/DEFICIENCIES.md";
type Entry = Record<string, string>;
// This fingerprint is a compatibility key for deduplication only.
export function deficiencyFingerprint(
	date: string,
	scope: string,
	code: string,
	symptom: string,
	expected: string,
	actual: string,
) {
	return createHash("sha1")
		.update([date, scope, code, symptom, expected, actual].join("|"))
		.digest("hex")
		.slice(0, 12);
}
export function parseLedger(text: string, project: string, appending = false) {
	const entries: Entry[] = [];
	let current: Entry | undefined, last: string | undefined;
	let raw: string[] = [];
	function flush() {
		if (!current) return;
		current.raw = raw.join("\n");
		if (!current.fingerprint || appending) {
			const fp = deficiencyFingerprint(
				current.date,
				current.scope,
				current.code,
				current.symptom,
				current.expected,
				current.actual,
			);
			if (current.fingerprint && current.fingerprint !== fp) throw new Error("Inconsistent deficiency fingerprint");
			current.fingerprint = fp;
		}
		entries.push(current);
		raw = [];
		last = undefined;
	}
	const lines = text.split(/\r\n?|\n/);
	if (!lines.at(-1)) lines.pop();
	for (const line of lines) {
		const header = /^##\s+(\d{4}-\d{2}-\d{2})\s*[·|](.+?)[·|]\s*(D-\d+)$/.exec(line.trim());
		if (header?.[2].trim()) {
			flush();
			current = {
				date: header[1],
				scope: header[2].trim(),
				id: header[3],
				status: "open",
				source: "unknown",
				attribution: "unknown",
				surface: "",
				code: "",
				symptom: "",
				expected: "",
				actual: "",
				impact: "",
				evidence: "",
				repro: "",
				disposition: "",
				fingerprint: "",
				project,
				path: ledger,
			};
			continue;
		}
		if (appending && /^##(?:\s|$)/.test(line.trim())) throw new Error("Ambiguous deficiency heading");
		if (!current) continue;
		raw.push(line);
		const pair = /^-([^:：]+)[:：](.*)$/.exec(line);
		if (pair) {
			const key = aliases.get(pair[1].trim().toLowerCase());
			if (key) {
				current[key] = pair[2].trim();
				last = key;
			}
		} else if (last && /^[ \t]/.test(line) && line.trim()) current[last] = `${current[last]} ${line.trim()}`.trim();
	}
	flush();
	return entries;
}
function bucket(entries: Entry[], key: string, rank = false) {
	const counts = new Map<string, number>();
	for (const entry of entries) {
		const label = entry[key] || (rank && key === "attribution" ? "unknown" : "(未标注)");
		counts.set(label, (counts.get(label) ?? 0) + 1);
	}
	return Object.fromEntries([...counts].sort(([a, x], [b, y]) => (rank ? y - x : 0) || (a < b ? -1 : a > b ? 1 : 0)));
}
export function repositoryDeficiencies(root: string, input: Row) {
	const since = sinceDay(input.since);
	const project = basename(root);
	// The host grants one active project. Never discover ledgers in neighbouring projects.
	const present = existsSync(join(root, ledger));
	const entries = (
		present ? parseLedger(document(root, ledger, true).replaceAll(`${root}/`, ""), project) : []
	).filter((e) => !since || (isDay(e.date) && e.date >= since));
	entries.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
	return {
		schema_version: 1,
		ok: true,
		generated_at: new Date().toISOString(),
		roots: present ? [ledger] : [],
		projects: present ? [project] : [],
		filters: { since, status: null, group: ["layer", "surface"], limit: null },
		counts: {
			entries: entries.length,
			entries_returned: entries.length,
			by_status: bucket(entries, "status"),
			by_layer: bucket(entries, "attribution"),
			by_surface: bucket(entries, "surface"),
			by_code: bucket(entries, "code"),
			by_project: bucket(entries, "project"),
		},
		groups: { layer: bucket(entries, "attribution", true), surface: bucket(entries, "surface", true) },
		entries,
	};
}
