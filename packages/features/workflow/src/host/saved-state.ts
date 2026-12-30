// Project only durable state. The host refreshes on demand, never on a repaint.
import { dirname, join, resolve } from "node:path";
import type { SavedStateEntry, SavedStateSnapshot } from "@physgo/contracts";
import { archivedResults } from "../engine/archive/memory.ts";
import { existsSync, withReadRoots } from "../engine/files.ts";
import { verifiedSaveReceipt } from "../engine/recovery.ts";
import { lastMerge, stateVersion, unnamedId } from "../engine/save-work/merge.ts";
import { validatePgStateV1 } from "../engine/state/validate.ts";
import { sha256Hex } from "../engine/storage/index.ts";
import { isPlainObject } from "./contract.ts";
import { document, objectFile, type Row, record } from "./repository-plan.ts";
import { historicalRecord, selectedResultIds } from "./repository-records.ts";
import { normalizePhaseNumber } from "./repository-views.ts";

function first(...values: unknown[]) {
	return values.find((val): val is string => typeof val === "string" && !!val.trim());
}
function list(value: unknown): unknown[] {
	if (value == null) return [];
	if (!Array.isArray(value)) throw Error("Invalid State list");
	return value;
}
function project(state: Row, layout: "native" | "repository", file: string) {
	const version = stateVersion(state);
	const entries: SavedStateEntry[] = [];
	const ids = new Set<string>();
	const times = new Map<string, number>();
	const native = layout === "native";
	const pos = record(state.position);
	if (native) {
		const validation = validatePgStateV1(state);
		if (!validation.ok) throw Error("Invalid native State at " + validation.errors[0]?.path);
	} else if (
		!isPlainObject(state.position) ||
		state.schemaVersion !== undefined ||
		![undefined, 1, 2].includes(state.state_schema_version as number | undefined)
	)
		throw Error("Unrecognized PhysGo state.json");
	const nodes = list(record(state.workflow).nodes).map(record);
	const phase = native
		? first(record(state.focus).nodeId)
		: normalizePhaseNumber(pos.current_phase ?? pos.currentPhase);
	const project = first(
		record(state.project_reference).project_name,
		record(state.project).name,
		state.project_name,
		state.name,
	);
	const synth = record(native ? state.currentSynthesis : state.current_synthesis);
	const selected = native
		? new Set(
				list(synth.selectedResults ?? synth.selected_results).map((v) => {
					const row = record(v);
					const id = first(v, row.resultId, row.result_id, row.id, row.ref);
					return row.nodeId ? String(row.nodeId) + ":" + id : id;
				}),
			)
		: selectedResultIds(state);
	const archivedPhases = new Set(
		native
			? nodes.filter((n) => n.status === "archived").map((n) => String(n.id))
			: Object.keys(record(state.archived_phases)).map(normalizePhaseNumber),
	);
	const notes = new Set<string>();
	for (const item of list(state.recentActivity)) {
		const r = record(item);
		if (typeof r.ref === "string" && typeof r.at === "string") times.set(r.ref, Date.parse(r.at));
	}
	function add(
		section: SavedStateEntry["section"],
		path: string,
		raw: unknown,
		fixedId?: string,
		scope?: string,
		title?: string,
		archived = false,
	) {
		const r = record(raw);
		const text = first(
			title,
			raw,
			r.summary,
			r.description,
			r.text,
			r.question,
			r.todo,
			r.statement,
			r.title,
			r.content,
			r.message,
		);
		if (!text) throw Error("Missing State text at " + path);
		if (
			section === "understanding" &&
			/^Phase \d+(?:\.\d+)? created(?: with (?:plan draft|formal discussion))?\.$/.test(text)
		)
			return;
		const id = fixedId ?? first(r.id, r.entry_id) ?? unnamedId(version, path, raw);
		if (ids.has(id)) throw Error("Duplicate State ID: " + id);
		ids.add(id);
		const status = first(
			r.status,
			r.state,
			r.verified === true ? "verified" : r.verified === false ? "unverified" : undefined,
		);
		const historical = archived || historicalRecord(r) || (!!scope && archivedPhases.has(scope));
		const key = section === "results" && !historical && selected?.has(id);
		if (section === "negative" || section === "understanding") {
			const signature = JSON.stringify([section, scope, historical, text.trim(), r.refs]);
			if (notes.has(signature)) return;
			notes.add(signature);
		}
		const at = first(r.updated_at, r.updatedAt, r.recorded_at, r.at);
		if (section === "results") {
			if (at && Number.isFinite(Date.parse(at))) times.set(id, Date.parse(at));
			for (const ref of list(r.refs))
				if (typeof ref === "string" && times.has(ref)) times.set(id, Math.max(times.get(id) ?? 0, times.get(ref)!));
		}
		// Only explicit record references can disambiguate identically numbered plans and discussions.
		const relatedIds = new Set<string>();
		if (native && (section === "questions" || section === "todos")) {
			const kind = section === "questions" ? "DISCUSS" : "PLAN";
			for (const ref of list(r.refs)) {
				if (typeof ref !== "string") continue;
				const match = /(?:^|\/)(\d{2}(?:\.\d+)?-\d{2})-(PLAN|DISCUSS)\.md(?:#.*)?$/.exec(ref);
				if (match && match[2] === kind) relatedIds.add(match[1]!);
			}
		}
		entries.push({
			id,
			section,
			...(relatedIds.size ? { relatedIds: [...relatedIds] } : {}),
			title: text,
			detail: typeof raw === "string" ? raw : JSON.stringify(raw, null, 2),
			source: file + "#" + path,
			...(scope ? { scope } : {}),
			...(status ? { status } : {}),
			...(key ? { key: true } : {}),
			...(historical ? { historical: true } : {}),
		});
	}
	if (project)
		add(
			"project",
			native ? "project" : "project_reference",
			native ? state.project : (state.project_reference ?? project),
			"project",
			undefined,
			project,
		);
	const scope = record(state.project_contract).scope;
	if (scope != null && (typeof scope === "string" || Object.keys(record(scope)).length))
		add(
			"project",
			"project_contract.scope",
			scope,
			"scope",
			undefined,
			first(scope, record(scope).question) ?? "Scope",
		);
	const focus = nodes.find((n) => n.id === phase);
	if (phase)
		add(
			"project",
			native ? "focus" : "position",
			focus ?? pos,
			"phase",
			phase,
			["Phase " + phase, first(focus?.title, pos.current_phase_name, pos.currentPhaseName)]
				.filter(Boolean)
				.join(" · "),
		);
	const understanding = native ? record(state.project).aiUnderstanding : state.ai_understanding;
	if (understanding)
		add(
			"understanding",
			native ? "project.aiUnderstanding" : "ai_understanding",
			understanding,
			"understanding",
			"project",
		);
	if (native) {
		nodes.forEach((node, i) => {
			const scope = String(node.id);
			const path = "workflow.nodes[" + i + "]";
			add(
				"understanding",
				path + ".aiUnderstanding",
				node.aiUnderstanding,
				scope + ":understanding",
				scope,
				undefined,
				node.status === "archived",
			);
			list(node.results).forEach((res, j) => {
				add(
					"results",
					path + ".results[" + j + "]",
					res,
					scope + ":" + String(record(res).id),
					scope,
					undefined,
					node.status === "archived",
				);
			});
		});
	} else {
		for (const [id, value] of Object.entries(record(state.phase_understanding)))
			add("understanding", "phase_understanding." + id, value, id + ":understanding", id);
	}
	const active =
		!native && Array.isArray(synth.active_decisions)
			? new Set(synth.active_decisions.map((v) => first(v, record(v).entry_id, record(v).id)))
			: undefined;
	function items(section: SavedStateEntry["section"], field: string, source: Row = state, base = "") {
		list(source[field]).forEach((value, i) => {
			const row = record(value);
			const scope = normalizePhaseNumber(row.nodeId ?? row.phase);
			const id = section === "decisions" && native && scope ? scope + ":" + String(row.id) : undefined;
			const reference = first(value, row.entry_id, row.id);
			if (!native && field === "active_decisions" && reference && ids.has(reference)) return;
			const inactive = field === "decisions" && active !== undefined && (!reference || !active.has(reference));
			add(section, base + field + "[" + i + "]", value, id, scope, undefined, inactive);
		});
	}
	if (!native) items("results", "intermediate_results");
	items("questions", native ? "openQuestions" : "open_questions");
	if (!native) {
		items("questions", "resolved_questions");
		items("todos", "completed_todos");
	}
	items("todos", native ? "todos" : "pending_todos");
	items("reminders", native ? "humanReminders" : "human_reminders");
	if (!native) items("decisions", "decisions");
	const base = native ? "currentSynthesis." : "current_synthesis.";
	items("decisions", native ? "activeDecisions" : "active_decisions", synth, base);
	items("negative", native ? "negativeResults" : "negative_results", synth, base);
	if (!native) items("negative", "negative_results");
	const recent = entries
		.filter((e) => e.section === "results" && !e.historical && times.has(e.id))
		.sort((a, b) => times.get(b.id)! - times.get(a.id)!);
	for (const entry of recent.slice(0, 5)) entry.recent = true;
	return {
		resultSelection: selected ? ("explicit" as const) : ("legacy" as const),
		version,
		entries,
		...(project ? { project } : {}),
		...(phase ? { phase } : {}),
	};
}

export function readSavedState(cwd: string): SavedStateSnapshot {
	const dir = resolve(cwd);
	try {
		return withReadRoots([dir], (): SavedStateSnapshot => {
			const candidates = ["PhysGo/state.json", "state/state.json", "project/state/state.json"];
			const selected = candidates.find((path) => join(dir, path) === process.env.PHYSGO_SELECTED_STATE);
			const files = (selected ? [selected] : candidates).filter((path) => existsSync(join(dir, path)));
			if (!files.length)
				return { status: "missing", entries: [], message: "No saved state.json in this workspace." };
			if (files.length !== 1)
				return {
					status: "conflict",
					entries: [],
					message:
						"Multiple State files: " + files.join(", ") + " · --layout legacy | --layout native | --cwd project",
				};
			const file = files[0];
			const root = dirname(join(dir, file));
			const layout = file.startsWith("PhysGo/") ? "repository" : "native";
			const state = objectFile(root, "state.json");
			if (!state) throw Error("Missing state.json");
			const snapshot = project(state, layout, file);
			const result: SavedStateSnapshot = { status: "ready", root, layout, ...snapshot };
			const repo = layout === "repository";
			const base = repo ? root : dirname(root);
			const pending = repo ? ".save-backups/pending.json" : "state/.workflow/pending.json";
			if (existsSync(join(base, pending))) {
				result.message = "Interrupted save · " + pending + " · /wf-save-work";
				return result;
			}
			try {
				const count = archivedResults(document(base, "STATE.md")).size;
				if (count) result.archivedResultCount = count;
			} catch {
				result.message = "Record history unavailable. Check STATE.md.";
			}
			try {
				const proof = lastMerge(document(base, "CONTEXT.md"), snapshot.version);
				if (proof) {
					if (repo) {
						const journal = proof.opId && objectFile(root, ".save-backups/" + proof.opId + ".json");
						if (
							!journal ||
							journal.status !== "committed" ||
							!Array.isArray(journal.entries) ||
							journal.verified !== journal.entries.length ||
							!journal.entries.some(
								(entry) =>
									entry.file === "state.json" && entry.after === sha256Hex(document(root, "state.json", true)),
							) ||
							JSON.stringify(record(journal.result).mergeReceipt) !== JSON.stringify(proof.receipt)
						)
							throw Error("Unverified save");
					} else if (!proof.opId || !verifiedSaveReceipt(base, proof.opId)) throw Error("Unsettled save");
					result.mergeReceipt = proof.receipt;
				}
			} catch {
				result.message = "Save receipt unavailable. Check the previous operation before retrying.";
			}
			return result;
		});
	} catch (err) {
		return {
			status: "error",
			entries: [],
			message:
				err instanceof SyntaxError
					? "Invalid State JSON"
					: err instanceof Error
						? err.message
						: "Unable to read State",
		};
	}
}
