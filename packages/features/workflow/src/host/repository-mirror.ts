type ObjectValue = Record<string, unknown>;
type MirrorResult = { valid: boolean | null; diverged: boolean | null; issues: string[] };

const object = (value: unknown): value is ObjectValue =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

function sections(markdown: string, name: string): string[] | undefined {
	const lines = markdown.split(/\r\n|\n|\r/);
	let start = -1,
		level = 0;
	for (let i = 0; i < lines.length; i++) {
		const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(lines[i].trim());
		if (!heading) continue;
		if (start < 0 && heading[2].trim() === name) {
			start = i;
			level = heading[1].length;
		} else if (start >= 0 && heading[1].length <= level) return lines.slice(start + 1, i);
	}
	return start < 0 ? undefined : lines.slice(start + 1);
}

const names = ["Current Position", "Intermediate Results", "Decisions", "Open Questions", "Pending Todos"] as const;
const fields: ReadonlyArray<readonly [string, string, "advisory"?]> = [
	["Current Phase", "current_phase"],
	["Current Phase Name", "current_phase_name", "advisory"],
	["Total Phases", "total_phases", "advisory"],
	["Current Plan", "current_plan"],
	["Total Plans in Phase", "total_plans_in_phase", "advisory"],
	["Status", "status"],
	["Last Activity", "last_activity"],
	["Last Activity Description", "last_activity_desc"],
];
const lists: ReadonlyArray<readonly [string, string]> = [
	["Decisions", "decisions"],
	["Intermediate Results", "intermediate_results"],
	["Open Questions", "open_questions"],
	["Pending Todos", "pending_todos"],
];

function archivedMarker(row: ObjectValue): string | undefined {
	const ref = row.archive_ref;
	if (row.archived !== true && ref == null && row.status !== "archived") return undefined;
	if (object(ref)) return `[archived ${ref.package || ref.archive_path || "unknown"}]`;
	return `[archived ${ref || "unknown"}]`;
}

export function renderRecord(key: string, item: unknown): string | undefined {
	const line = renderBase(key, item);
	return line && object(item) && ["withdrawn", "superseded"].includes(String(item.status))
		? line + " [" + item.status + "]"
		: line;
}
function renderBase(key: string, item: unknown): string | undefined {
	if (key === "open_questions" || key === "pending_todos") {
		if (typeof item === "string") return `- ${item}`;
		if (object(item))
			for (const k of ["text", "question", "summary", "todo"]) {
				if (typeof item[k] === "string") return `- ${item[k]}`;
			}
		return undefined;
	}
	if (!object(item)) return undefined;
	// Python renders arbitrary JSON scalar values differently; only project strings here.
	for (const field of ["id", "entry_id", "description", "summary", "rationale", "phase", "status"]) {
		if (item[field] != null && typeof item[field] !== "string") return undefined;
	}
	const ref = object(item.archive_ref) ? item.archive_ref : {};
	if (item.archive_ref != null && typeof item.archive_ref !== "string" && !object(item.archive_ref)) return undefined;
	if (object(item.archive_ref) && [ref.package, ref.archive_path].some((v) => v != null && typeof v !== "string"))
		return undefined;
	const marker = archivedMarker(item);
	if (item.archived === true) {
		if (ref.package != null && typeof ref.package !== "string") return undefined;
		const pkg = ref.package || "",
			eid = item.entry_id || "";
		if (key === "decisions") {
			const text = [`- [archived ${pkg}]`, eid, item.phase ? `Phase ${item.phase}:` : "", item.summary || ""]
				.filter(Boolean)
				.join(" ")
				.trimEnd();
			return eid ? `${text} (entry_id: ${eid})` : text;
		}
		const rid = item.id || eid || "",
			desc = item.description || item.summary || "";
		return `- [archived ${pkg}] \`${rid}\`${eid && eid !== rid ? ` (${eid})` : ""}: ${desc}${eid ? ` (entry_id: ${eid})` : ""}`;
	}
	if (key === "decisions") {
		const prefix = item.phase ? `- Phase ${item.phase}: ${item.summary || ""}` : `- ${item.summary || ""}`;
		const base = item.rationale ? `${prefix}（${item.rationale}）` : prefix;
		return marker ? `${base} ${marker}${item.entry_id ? ` (entry_id: ${item.entry_id})` : ""}` : base;
	}
	const rid = item.id || (marker ? item.entry_id : "") || "";
	const desc = item.description || (marker ? item.summary : "") || "";
	return `- ${marker ? marker + " " : ""}\`${rid}\`: ${desc}${marker && item.entry_id && item.entry_id !== rid ? ` (entry_id: ${item.entry_id})` : ""}`;
}

const sha = (v: unknown) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const forbiddenArchive = new Set([
	"active_after_sha256",
	"self_sha256",
	"whole_file_sha256",
	"gzip",
	"tar",
	"zstd",
	"zip",
	"compressed",
	"compression",
	"stored_sha256",
	"compressed_bytes",
	"compressed_sha256",
]);
const archiveRequired = [
	"schema_version",
	"package",
	"package_type",
	"manifest_sha256",
	"archived_at",
	"verification_status",
];
const archiveAllowed = new Set([
	...archiveRequired,
	"original_sha256",
	"unaccepted_archive",
	"entry_id",
	"original_entry_sha256",
	"archive_path",
]);
function validateExtended(state: ObjectValue, issue: (s: string) => void) {
	const bad = (path: string) => issue(`E_STATE_SCHEMA_INVALID: ${path}`);
	const required = (row: ObjectValue, fields: readonly string[], path: string) => {
		for (const field of fields) if (row[field] == null) bad(`${path}.${field}`);
	};
	const unknown = (row: ObjectValue, allowed: Set<string>, path: string) => {
		for (const key of Object.keys(row)) if (!allowed.has(key)) bad(`${path}.${key}`);
	};
	const optionalString = (row: ObjectValue, fields: readonly string[], path: string) => {
		for (const f of fields) if (row[f] != null && !nonempty(row[f])) bad(`${path}.${f}`);
	};
	const archive = (v: unknown, path: string) => {
		if (!object(v)) {
			bad(path);
			return;
		}
		unknown(v, archiveAllowed, path);
		required(v, archiveRequired, path);
		if (v.schema_version != null && (!Number.isInteger(v.schema_version) || (v.schema_version as number) < 1))
			bad(`${path}.schema_version`);
		optionalString(v, ["package", "archived_at", "entry_id", "archive_path"], path);
		if (v.package_type != null && !["phase", "records", "history"].includes(v.package_type as string))
			bad(`${path}.package_type`);
		if (v.verification_status != null && !["verified", "unverified"].includes(v.verification_status as string))
			bad(`${path}.verification_status`);
		for (const field of ["manifest_sha256", "original_sha256", "original_entry_sha256"])
			if (v[field] != null && !sha(v[field])) bad(`${path}.${field}`);
		if (v.unaccepted_archive != null && typeof v.unaccepted_archive !== "boolean") bad(`${path}.unaccepted_archive`);
	};
	const history = state.history_index;
	if (history != null) {
		if (!object(history)) bad("history_index");
		else {
			unknown(history, new Set(["entries"]), "history_index");
			const entries = history.entries === undefined ? [] : history.entries;
			if (!Array.isArray(entries)) bad("history_index.entries");
			else
				entries.forEach((entry, i) => {
					const path = `history_index.entries[${i}]`;
					if (!object(entry)) {
						bad(path);
						return;
					}
					const fields = ["list", "entry_id", "summary", "archive_ref", "original_entry_sha256", "status"];
					unknown(entry, new Set(fields), path);
					required(entry, fields, path);
					optionalString(entry, ["list", "entry_id", "summary"], path);
					if (entry.original_entry_sha256 != null && !sha(entry.original_entry_sha256))
						bad(`${path}.original_entry_sha256`);
					if (entry.status != null && !["archived", "migrated"].includes(entry.status as string))
						bad(`${path}.status`);
					if (entry.archive_ref != null) archive(entry.archive_ref, `${path}.archive_ref`);
				});
		}
	}
	const phases = state.archived_phases;
	if (phases != null) {
		if (!object(phases)) bad("archived_phases");
		else
			for (const [key, row] of Object.entries(phases)) {
				const path = `archived_phases.${key}`;
				if (!/^[0-9]{2,}(?:\.[0-9]+)*$/.test(key)) bad(path);
				if (!object(row)) {
					bad(path);
					continue;
				}
				for (const f of Object.keys(row)) if (forbiddenArchive.has(f)) bad(`${path}.${f}`);
				required(
					row,
					[
						"archive_ref",
						"verification_status",
						"unaccepted_archive",
						"original_state_sha256",
						"entry_ids",
						"archived_at",
					],
					path,
				);
				if (row.archive_ref != null) archive(row.archive_ref, `${path}.archive_ref`);
				if (
					row.verification_status != null &&
					!["verified", "unverified"].includes(row.verification_status as string)
				)
					bad(`${path}.verification_status`);
				if (row.unaccepted_archive != null && typeof row.unaccepted_archive !== "boolean")
					bad(`${path}.unaccepted_archive`);
				if (row.original_state_sha256 != null && !sha(row.original_state_sha256))
					bad(`${path}.original_state_sha256`);
				if (row.entry_ids != null && (!Array.isArray(row.entry_ids) || row.entry_ids.some((id) => !nonempty(id))))
					bad(`${path}.entry_ids`);
				optionalString(row, ["archived_at"], path);
			}
	}
	const migrations = state.legacy_migrations;
	if (migrations != null) {
		if (!object(migrations)) bad("legacy_migrations");
		else {
			unknown(migrations, new Set(["schema_version", "entries"]), "legacy_migrations");
			if (migrations.schema_version !== 1) bad("legacy_migrations.schema_version");
			if (!Array.isArray(migrations.entries)) bad("legacy_migrations.entries");
			else {
				const seen = new Set<string>();
				migrations.entries.forEach((entry, i) => {
					const path = `legacy_migrations.entries[${i}]`;
					if (!object(entry)) {
						bad(path);
						return;
					}
					const fields = [
						"migration_id",
						"target",
						"approved_plan_sha256",
						"approval",
						"source_snapshot_sha256",
						"created_at",
						"current",
					];
					for (const f of fields) if (!Object.hasOwn(entry, f)) bad(`${path}.${f}`);
					unknown(entry, new Set(fields), path);
					const id = entry.migration_id;
					if (typeof id !== "string" || !id.startsWith("mig-") || seen.has(id)) bad(`${path}.migration_id`);
					else seen.add(id);
					const target = entry.target;
					if (!object(target)) bad(`${path}.target`);
					else {
						if (typeof target.phase !== "string" || !/^\s*[0-9]+(?:\.[0-9]+)*\s*$/.test(target.phase))
							bad(`${path}.target.phase`);
						if (typeof target.plan !== "string" || !target.plan) bad(`${path}.target.plan`);
						if (target.kind !== "assessment_evidence_current") bad(`${path}.target.kind`);
					}
					for (const f of ["approved_plan_sha256", "source_snapshot_sha256"])
						if (!sha(entry[f])) bad(`${path}.${f}`);
					if (!object(entry.approval)) bad(`${path}.approval`);
					else
						for (const f of ["by", "at", "quote"]) if (!nonempty(entry.approval[f])) bad(`${path}.approval.${f}`);
					if (!nonempty(entry.created_at)) bad(`${path}.created_at`);
					if (!object(entry.current)) bad(`${path}.current`);
					else {
						if (entry.current.legacy_fields_preserved !== true) bad(`${path}.current.legacy_fields_preserved`);
						if (!object(entry.current.evidence_versions)) bad(`${path}.current.evidence_versions`);
					}
				});
			}
		}
	}
}

/** Read-only, in-memory portion of PhysGo 1.1.0 state validate. */
export function validateRepositoryMirror(
	state: Record<string, unknown>,
	markdown: string,
	drift?: string[],
): MirrorResult {
	const issues: string[] = [];
	let unknownSchema = false,
		unknownMirror = false,
		diverged = false;
	const issue = (text: string) => issues.push(text);
	if (!object(state) || typeof markdown !== "string")
		return { valid: false, diverged: null, issues: ["E_STATE_SCHEMA_INVALID: expected state object and markdown"] };
	const rawVersion = state.state_schema_version;
	const version = rawVersion === undefined ? 1 : rawVersion;
	if (version !== 1 && version !== 2) issue("E_STATE_SCHEMA_VERSION_UNSUPPORTED: state_schema_version");
	for (const key of ["project", "roadmap_index", "governed_mirror", "context_event_log"])
		if (Object.hasOwn(state, key)) issue(`E_STATE_FORBIDDEN_MIRROR_KEY: ${key}`);
	for (const key of ["project_contract", "position", "convention_lock", "continuation"])
		if (!object(state[key])) issue(`state.json missing dict field: ${key}`);
	const position = object(state.position) ? state.position : {};
	if (object(state.position)) {
		if (!["Paused", "Executing", "Ready to plan", "Researching", "Done"].includes(String(position.status)))
			issue("position.status invalid");
		for (const key of ["total_phases", "total_plans_in_phase", "progress_percent"]) {
			const value = position[key];
			if (value != null && (!Number.isInteger(value) || (value as number) < 0)) issue(`position.${key} invalid`);
		}
		if (position.current_phase != null && typeof position.current_phase !== "string")
			issue("position.current_phase invalid");
		if (
			position.current_plan != null &&
			(typeof position.current_plan !== "string" ||
				!/^\s*[0-9]+(?:\.[0-9]+)*\s*-\s*[0-9]+\s*$/.test(position.current_plan))
		)
			issue("position.current_plan invalid");
	}
	for (const [key, idField, missingCode, duplicateCode] of [
		["intermediate_results", "id", "E_STATE_RESULT_ID_MISSING", "E_STATE_RESULT_ID_DUPLICATE"],
		["decisions", "entry_id", "E_STATE_SCHEMA_INVALID", "E_STATE_DECISION_ENTRY_ID_DUPLICATE"],
	] as const) {
		const items = state[key];
		if (items == null) continue;
		if (!Array.isArray(items)) {
			issue(`E_STATE_SCHEMA_INVALID: ${key} must be a list`);
			continue;
		}
		const seen = new Set<string>();
		for (const item of items) {
			if (!object(item)) {
				issue(`E_STATE_SCHEMA_INVALID: ${key} entry must be an object`);
				continue;
			}
			const id = item[idField];
			if (!nonempty(id)) {
				if (version === 2) issue(`${missingCode}: ${key}.${idField}`);
				continue;
			}
			if (seen.has(id) && version === 2) issue(`${duplicateCode}: ${key}.${idField}`);
			seen.add(id);
		}
	}
	validateExtended(state, issue);
	if (state.current_synthesis != null) {
		unknownSchema = true;
		unknownMirror = true;
		const synthesis = state.current_synthesis;
		const bad = (field: string) => issue(`E_SYNTHESIS_SCHEMA_INVALID: current_synthesis.${field}`);
		if (!object(synthesis)) issue("E_SYNTHESIS_SCHEMA_INVALID: current_synthesis must be an object");
		else {
			const allowed = new Set([
				"schema_version",
				"updated_at",
				"updated_by",
				"approved",
				"method",
				"code",
				"data",
				"selected_results",
				"active_decisions",
				"limits_and_unresolved",
				"negative_results",
			]);
			for (const key of Object.keys(synthesis)) if (!allowed.has(key)) bad(key);
			if (synthesis.schema_version !== 1) bad("schema_version");
			for (const key of ["updated_at", "updated_by"]) if (!nonempty(synthesis[key])) bad(key);
			const method = synthesis.method;
			if (!object(method)) bad("method");
			else {
				for (const key of ["entry_id", "statement", "status", "date"])
					if (!nonempty(method[key])) bad(`method.${key}`);
				if (!["selected", "provisional", "superseded"].includes(method.status as string)) bad("method.status");
			}
			for (const key of [
				"code",
				"data",
				"selected_results",
				"active_decisions",
				"limits_and_unresolved",
				"negative_results",
			]) {
				if (!Array.isArray(synthesis[key])) bad(key);
			}
		}
		if (!sections(markdown, "当前认识（Current Synthesis）")) diverged = true;
	}
	for (const name of names) if (!sections(markdown, name)) issue(`STATE.md missing section: ${name}`);
	const positionLines = sections(markdown, "Current Position") ?? [];
	for (const [label, key, advisory] of fields) {
		const prefix = `**${label}:**`;
		const matches = positionLines.map((s) => s.trim()).filter((s) => s.startsWith(prefix));
		if (matches.length !== 1)
			issue(`STATE.md Current Position ${label}: ${matches.length ? "duplicate" : "missing"}`);
		if (!matches.length) continue;
		const value = position[key];
		const actual = matches[0].slice(prefix.length).trim();
		// Older mirrors may derive these fields. Compare only explicit values in the read-only health report.
		if (advisory) {
			if (
				drift &&
				matches.length === 1 &&
				(nonempty(value) || Number.isInteger(value)) &&
				actual &&
				actual !== "none" &&
				actual !== String(value).trim()
			)
				drift.push(label);
			continue;
		}
		if (value != null && typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
			unknownMirror = true;
			continue;
		}
		const expected = value == null ? "none" : typeof value === "boolean" ? (value ? "True" : "False") : String(value);
		if (actual !== expected) {
			diverged = true;
			if (matches.length === 1) drift?.push(label);
		}
	}
	for (const [section, key] of lists) {
		const records = state[key];
		if (!Array.isArray(records) || records.length === 0) continue;
		if (records.some((item) => (key === "decisions" || key === "intermediate_results") && !object(item))) {
			issue(`state.json ${key} contains non-object item`);
			continue;
		}
		const expected = records.map((item) => renderRecord(key, item));
		if (expected.some((line) => line === undefined)) {
			if (key === "open_questions" || key === "pending_todos") issue(`state.json ${key} contains invalid item`);
			else unknownMirror = true;
			continue;
		}
		const region = sections(markdown, section);
		if (!region) {
			diverged = true;
			continue;
		}
		const actual = region.map((line) => line.trim()).filter((line) => line.startsWith("- "));
		let cursor = 0;
		for (const line of expected) {
			const found = actual.indexOf(line!, cursor);
			if (found < 0) {
				diverged = true;
				drift?.push(section);
				break;
			}
			cursor = found + 1;
		}
	}
	if (unknownSchema) issues.push("Validation incomplete: current_synthesis requires further validation");
	if (unknownMirror) issues.push("Mirror comparison incomplete: unsupported value or current_synthesis");
	return {
		valid: issues.some(
			(x) => !x.startsWith("Validation incomplete:") && !x.startsWith("Mirror comparison incomplete:"),
		)
			? false
			: unknownSchema
				? null
				: true,
		diverged: diverged ? true : unknownMirror ? null : false,
		issues,
	};
}
