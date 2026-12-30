import { describeChange, type MergeReview, requireMerge, unnamedId } from "../engine/save-work/merge.ts";
import { isPlainObject } from "./contract.ts";
import { projectFindings } from "./repository-findings.ts";
import { renderRecord } from "./repository-mirror.ts";
import { type Row, record } from "./repository-plan.ts";
import { historicalRecord, repositorySelection, selectedResultIds } from "./repository-records.ts";

function summary(v: unknown) {
	const text = typeof v === "string" ? v : record(v).summary;
	requireMerge(
		typeof text === "string" && text.trim() && !/[\r\n]/.test(text),
		"Invalid prior understanding or negative result.",
	);
	return text;
}
function block(state: Row, legacy = false) {
	const lines = [];
	if (state.ai_understanding) lines.push("- Project · " + summary(state.ai_understanding));
	for (const [id, entry] of Object.entries(record(state.phase_understanding)))
		lines.push("- Phase " + id + " · " + summary(entry));
	if (state.negative_results != null) {
		requireMerge(Array.isArray(state.negative_results), "Invalid negative results.");
		for (const item of state.negative_results) lines.push("- Negative · " + summary(item));
	}
	const selected = legacy ? undefined : repositorySelection(state);
	if (selected) {
		lines.push("## Selected Results");
		for (const result of selected)
			lines.push("- " + String(result.id) + " · " + String(result.description ?? result.summary));
	}
	return ["<!-- wf:understanding -->", "## AI Understanding", ...lines, "<!-- wf:understanding:end -->"].join("\n");
}
function syncBlock(markdown: string, before: string, after: string) {
	const start = "<!-- wf:understanding -->";
	if (!markdown.includes(start)) return markdown + "\n" + after + "\n";
	requireMerge(
		markdown.indexOf(start) === markdown.lastIndexOf(start) && markdown.includes(before),
		"Understanding mirror changed.",
	);
	return markdown.replace(before, () => after);
}

function updateBullet(md: string, key: string, before: unknown, after: unknown) {
	const from = renderRecord(key, before),
		to = renderRecord(key, after);
	requireMerge(from && to, "Unsupported previous item.");
	const lines = md.split("\n");
	const i = lines.findIndex((line) => line.trim() === from);
	requireMerge(
		i >= 0 && !lines.slice(i + 1).some((line) => line.trim() === from),
		"Ambiguous mirror entry. Check STATE.md first.",
	);
	lines[i] = to;
	return lines.join("\n");
}
export function mergeRepository(
	state: Row,
	md: string,
	review: MergeReview,
	phase: string,
	now: string,
	setList: (md: string, title: string, before: unknown, after: unknown[]) => string,
) {
	// RC14 did not render selections. Upgrade only an exact managed block, never edited prose.
	const legacy = block(state, true);
	const before = md.includes(legacy) ? legacy : block(state);
	const lists = new Map<string, unknown[]>();
	const source = structuredClone(state);
	for (const c of review.merge.changes) {
		const { section, id, text } = c;
		requireMerge(
			!c.phase || c.phase === phase || (section === "results" && c.selected !== undefined),
			"Only the focused repository phase can be edited.",
		);
		if (section === "understanding") {
			const field = c.phase ? "phase_understanding" : "ai_understanding";
			requireMerge(
				!id || id === (c.phase ? phase + ":understanding" : "understanding"),
				"Mismatched understanding reference.",
			);
			if (c.phase)
				requireMerge(state[field] === undefined || isPlainObject(state[field]), "Unsupported phase understanding.");
			const owner = c.phase ? record(state[field]) : state;
			const key = c.phase ?? field;
			const old = owner[key];
			describeChange(review, c, old);
			const prior = record(old);
			const refs = [
				...new Set([...(prior.summary === text && Array.isArray(prior.refs) ? prior.refs : []), ...(c.refs ?? [])]),
			];
			const { refs: _priorRefs, ...other } = prior;
			owner[key] = { ...other, summary: text, updated_at: now, ...(refs.length ? { refs } : {}) };
			if (c.phase) state[field] = owner;
			continue;
		}
		const key = {
			todos: "pending_todos",
			questions: "open_questions",
			negative: "negative_results",
			results: "intermediate_results",
			decisions: "decisions",
		}[section];
		const original = source[key] ?? [];
		requireMerge(Array.isArray(original), "Invalid " + key);
		const rows = lists.get(key) ?? [...original];
		lists.set(key, rows);
		const i =
			id === undefined
				? -1
				: original.findIndex((item, j) => {
						const r = record(item);
						return (r.id ?? r.entry_id ?? unnamedId(review.merge.baseVersion, key + "[" + j + "]", item)) === id;
					});
		const old = record(original[i]);
		const selectionOnly = section === "results" && c.selected !== undefined && i >= 0;
		if (selectionOnly)
			requireMerge(
				text === old.description && (!c.status || c.status === old.status),
				"Keep the original text and status when changing a selection.",
			);
		if (c.selected === false) requireMerge(selectionOnly, "Cannot deselect a missing result.");
		requireMerge(
			!c.phase || c.phase === phase || (selectionOnly && c.phase === old.phase),
			"Only an existing selection may reference another phase.",
		);
		requireMerge(
			!historicalRecord(old) &&
				!Object.hasOwn(record(state.archived_phases), String(old.phase)) &&
				(!old.phase || old.phase === phase || (selectionOnly && c.phase === old.phase)),
			"Closed, archived or cross-phase record.",
		);
		describeChange(review, c, original[i]);
		const refs = [...new Set([...(Array.isArray(old.refs) ? old.refs : []), ...(c.refs ?? [])])];
		const fields = {
			...(c.status ? { status: c.status } : {}),
			...(refs.length ? { refs } : {}),
			...(c.reason ? { reason: c.reason } : {}),
			updated_at: now,
		};
		if (section === "results" || section === "decisions") {
			const result = section === "results";
			if (result && id && (c.selected !== undefined || ["withdrawn", "superseded"].includes(c.status ?? ""))) {
				const selected = selectedResultIds(state);
				if (selected || c.selected !== undefined) {
					requireMerge(
						!state.current_synthesis,
						"A legacy synthesis needs separate review before changing its selection.",
					);
					const ids = selected ?? new Set<string>();
					if (c.selected) ids.add(id);
					else ids.delete(id);
					state.selected_results = [...ids];
					if (selectionOnly) continue;
				}
			}
			if (!result) {
				requireMerge(c.refs?.length, "Cite the user's decision.");
				if (i < 0)
					requireMerge(
						!rows.some(
							(r) => record(r).phase === phase && record(r).summary === text && !historicalRecord(record(r)),
						),
						"Reference the existing decision ID.",
					);
			}
			if (i < 0) {
				requireMerge(
					!["withdrawn", "superseded"].includes(c.status ?? "") && (result ? !!id : !id),
					"Provide a new result ID, or omit ID for a new decision.",
				);
				md = projectFindings(
					state,
					md,
					result ? { results: [{ id, description: text, phase }] } : { decisions: [{ summary: text, phase }] },
					phase,
					now,
				);
				const added = (state[key] as Row[]).at(-1)!;
				if (!result) rows.push(added);
				Object.assign(added, fields);
			} else {
				const row = (state[key] as Row[])[i];
				const field = result ? "description" : "summary";
				requireMerge(old[field] === text || c.reason, "Cite the evidence for a correction.");
				Object.assign(
					row,
					fields,
					{ [field]: text },
					result && (text !== old[field] || ["withdrawn", "superseded"].includes(c.status ?? ""))
						? { verified: false, status: c.status ?? "provisional" }
						: {},
				);
				md = updateBullet(md, key, old, row);
			}
			continue;
		}
		requireMerge(!id || i >= 0, "Use an existing State ID or omit it to append.");
		const field = section === "negative" ? "summary" : "text";
		const value = { ...old, [field]: text, ...fields, ...(c.phase ? { phase } : {}) };
		if (i < 0 && section === "questions") {
			const history = Array.isArray(state.resolved_questions) ? state.resolved_questions : [];
			requireMerge(
				![...rows, ...history].some((item) => {
					const q = record(item);
					return (
						(q.phase ?? undefined) === c.phase &&
						(typeof item === "string" ? item : (q.text ?? q.question ?? q.summary)) === text
					);
				}),
				"Use the existing question ID and check its resolution.",
			);
		}
		if (i < 0 && section === "negative") {
			const match = rows.find(
				(r) => record(r).summary === text && record(r).phase === c.phase && !historicalRecord(record(r)),
			);
			if (match) {
				const row = record(match);
				row.refs = [...new Set([...(Array.isArray(row.refs) ? row.refs : []), ...refs])];
				continue;
			}
		}
		if (i < 0) {
			requireMerge(!["resolved", "done"].includes(c.status ?? ""), "Nothing to close.");
			rows.push(value);
		} else if (c.status === "resolved" || c.status === "done") {
			const history = section === "questions" ? "resolved_questions" : "completed_todos";
			const past = state[history] ?? [];
			requireMerge(Array.isArray(past), "Invalid history.");
			state[history] = [...past, value];
			rows[i] = null;
		} else rows[i] = value;
	}
	for (const [key, rows] of lists) {
		if (key === "intermediate_results" || key === "decisions") continue;
		const items = rows.filter((v) => v !== null);
		if (key !== "negative_results") {
			md = setList(md, key === "pending_todos" ? "Pending Todos" : "Open Questions", source[key] ?? [], items);
		}
		state[key] = items;
	}
	const after = block(state);
	return after === before ? md : syncBlock(md, before, after);
}
