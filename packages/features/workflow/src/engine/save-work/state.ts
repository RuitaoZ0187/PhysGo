import type { PgStateV1 } from "../contracts/state.ts";
import { savedRefs } from "../state/validate.ts";
import { mergeSaveWorkContext, parseSaveWorkReceipts, type SaveWorkRecordInput } from "./index.ts";
import { describeChange, type MergeReview, requireMerge, unnamedId } from "./merge.ts";

type Editable<T> = { -readonly [K in keyof T]: Editable<T[K]> };
function nextId(rows: readonly { id: string }[], prefix: string) {
	let n = 1;
	while (rows.some((r) => r.id === prefix + n)) n++;
	return prefix + n;
}

// Apply only named corrections. Plan, phase and acceptance fields are not inputs.
export function mergeNativeState(source: PgStateV1, review: MergeReview, now: string, context: string) {
	const decisions: SaveWorkRecordInput[] = [];
	const state = structuredClone(source) as Editable<PgStateV1>;
	const synth = state.currentSynthesis;
	const events = parseSaveWorkReceipts(context);
	requireMerge(!events.errors.length, "Review damaged Save Work receipts before merging.");
	const seen = new Set<string>();
	for (const c of review.merge.changes) {
		const { section, text } = c;
		const qualified = c.id?.match(/^(\d{2}(?:\.\d+)?):(R\d+|D\d+|understanding)$/);
		const phase = c.phase ?? qualified?.[1];
		const node = state.workflow.nodes.find((n) => n.id === phase);
		requireMerge(
			!phase || (!!node && node.status !== "archived" && (!qualified || qualified[1] === phase)),
			"Missing, archived or mismatched phase.",
		);
		const id = qualified?.[2] ?? c.id;
		const scope = phase ? { nodeId: phase } : {};
		const key = [section, phase, id ?? text].join("/");
		requireMerge(!seen.has(key), "Duplicate correction: " + key);
		seen.add(key);
		const prior = events.latest[phase + "/" + id] ?? events.latest[String(id)];
		if (section === "understanding") {
			requireMerge(!id || id === "understanding", "Invalid understanding reference.");
			const target = node ?? state.project;
			describeChange(review, c, target.aiUnderstanding);
			const priorUnderstanding = target.aiUnderstanding;
			const refs = savedRefs([
				...(priorUnderstanding?.summary === text ? (priorUnderstanding.refs ?? []) : []),
				...(c.refs ?? []),
			]);
			target.aiUnderstanding = { summary: text, updatedAt: now, ...(refs.length ? { refs } : {}) };
		} else if (section === "results") {
			requireMerge(node && id && /^R[1-9]\d*$/.test(id), "Provide phase and result ID.");
			const old = node.results.find((r) => r.id === id);
			const select = c.selected;
			const updateSelection = (selected: boolean) => {
				const keep = synth.selectedResults.filter((r) => r.nodeId !== node.id || r.resultId !== id);
				if (selected) {
					if (keep.length === synth.selectedResults.length)
						synth.selectedResults.push({ nodeId: node.id, resultId: id });
				} else {
					if (keep.length < synth.selectedResults.length) delete node.keyInfo.keyResult;
					synth.selectedResults = keep;
				}
			};
			if (select === false) requireMerge(old, "Cannot deselect a missing result.");
			if (select !== undefined && old) {
				requireMerge(
					old.summary === text && (!c.status || c.status === old.status),
					"Keep the original text and status when changing a selection.",
				);
				requireMerge(
					old.status !== "superseded" && !["withdrawn", "rejected"].includes(prior?.status ?? ""),
					"Withdrawn result.",
				);
				describeChange(review, c, old);
				updateSelection(select);
				continue;
			}
			state.recentActivity.unshift({
				nodeId: node.id,
				ref: node.id + ":" + id,
				at: now,
				kind: "work",
				summary: text.slice(0, 300),
			});
			state.recentActivity.length = Math.min(30, state.recentActivity.length);
			requireMerge(
				old?.status !== "superseded" && !["withdrawn", "rejected"].includes(prior?.status ?? ""),
				"Withdrawn result. Review the user decision before reusing this ID.",
			);
			const status =
				c.status === "withdrawn"
					? "superseded"
					: (c.status ?? (old?.summary === text ? old.status : "provisional"));
			requireMerge(old || status !== "superseded", "No result to withdraw.");
			requireMerge(!old || old.summary === text || c.reason, "Give the evidence and scope of a result correction.");
			requireMerge(
				old?.status !== "accepted" || status === "superseded" || status === "supported" || old.summary === text,
				"Revised values do not inherit acceptance.",
			);
			describeChange(review, c, old);
			const value = {
				id,
				summary: text,
				status: status as (typeof node.results)[number]["status"],
				refs: [...new Set([...(old?.refs ?? []), ...(c.refs ?? [])])],
			};
			if (old) Object.assign(old, value);
			else node.results.push(value);
			if (status === "superseded" || select !== undefined) updateSelection(select === true);
		} else if (section === "questions" || section === "todos") {
			const todo = section === "todos";
			const rows = todo ? state.todos : state.openQuestions;
			const old = rows.find((r) => r.id === id);
			if (!todo && !old)
				requireMerge(
					!rows.some((r) => r.nodeId === phase && r.text === text),
					"Use the existing question ID and check its resolution.",
				);
			requireMerge(!id || old || (todo ? /^T[1-9]\d*$/ : /^Q[1-9]\d*$/).test(id), "Invalid item ID.");
			requireMerge(
				!old || ((!phase || old.nodeId === phase) && !["resolved", "done"].includes(old.status)),
				"Mismatched or closed item.",
			);
			const status = c.status ?? old?.status ?? "open";
			requireMerge(old || !["done", "resolved"].includes(status), "Missing item to close.");
			describeChange(review, c, old);
			const refs = savedRefs([...(old?.refs ?? []), ...(c.refs ?? [])]);
			const item = {
				id: id ?? nextId(rows, todo ? "T" : "Q"),
				text,
				status,
				...scope,
				...(!todo && status === "resolved" ? { reason: c.reason } : {}),
				...(refs.length ? { refs } : {}),
			};
			if (old) Object.assign(old, item);
			else if (todo) state.todos.push(item as (typeof state.todos)[number]);
			else state.openQuestions.push(item as (typeof state.openQuestions)[number]);
			if (todo && status === "done" && state.focus && state.focus.todoId === id && id) delete state.focus.todoId;
		} else if (section === "decisions") {
			const rows = synth.activeDecisions;
			const old = rows.find((r) => r.id === id && r.nodeId === phase);
			requireMerge(id && /^D[1-9]\d*$/.test(id), "Provide a scoped decision ID.");
			requireMerge(c.refs?.length, "Cite the user's decision.");
			requireMerge(
				!["withdrawn", "rejected"].includes(prior?.status ?? ""),
				"A withdrawn decision needs a fresh explicit user decision.",
			);
			requireMerge(!old || old.summary === text || c.reason, "Explain a decision replacement.");
			requireMerge(
				!rows.some((r) => r.nodeId === phase && r.id !== id && r.summary === text),
				"Reference the existing decision ID.",
			);
			describeChange(review, c, old);
			decisions.push({
				kind: "decision",
				id,
				...(phase ? { phaseId: phase } : {}),
				summary: text,
				refs: c.refs,
				status: c.status === "withdrawn" ? "withdrawn" : "adopted",
			});
			if (c.status === "withdrawn") {
				requireMerge(old, "Missing decision to withdraw.");
				rows.splice(rows.indexOf(old), 1);
			} else {
				const item = { id, summary: text, refs: [...new Set([...(old?.refs ?? []), ...c.refs])], ...scope };
				if (old) Object.assign(old, item);
				else rows.push(item);
			}
		} else {
			const old = synth.negativeResults.find((r, i) =>
				id
					? unnamedId(
							review.merge.baseVersion,
							"currentSynthesis.negativeResults[" + i + "]",
							source.currentSynthesis.negativeResults[i],
						) === id
					: r.nodeId === phase && r.summary === text,
			);
			requireMerge(!id || (old && (!phase || old.nodeId === phase)), "Missing or mismatched negative result.");
			describeChange(review, c, old);
			const item = { summary: text, refs: [...new Set([...(old?.refs ?? []), ...(c.refs ?? [])])], ...scope };
			if (old) Object.assign(old, item);
			else synth.negativeResults.push(item);
		}
	}
	return { state, context: decisions.length ? mergeSaveWorkContext(context, decisions, now).content : context };
}
