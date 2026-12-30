// W02.2 current-state document: STATE.md renders only the currently adopted
// methods, results, decisions and limits from state.json. Progress/todos stay
// in state.json; event history stays in CONTEXT.md.

import { createHash } from "node:crypto";
import type { PgStateV1, SynthesisNote, SynthesisSection } from "../contracts/state.ts";

export const STATE_DOC_PATH = "STATE.md" as const;
export const STATE_DOC_START = "<!-- wf:state-doc:start -->";
export const STATE_DOC_END = "<!-- wf:state-doc:end -->";

function refsText(refs: readonly string[] | undefined): string {
	return refs && refs.length > 0 ? ` (refs: ${refs.join(", ")})` : "";
}

function section(title: string, lines: readonly string[]): string[] {
	return [`## ${title}`, ...(lines.length > 0 ? lines : ["_(none)_"]), ""];
}

function synthesisLine(sectionValue: SynthesisSection): string {
	return `${sectionValue.summary.trim()}${refsText(sectionValue.refs)}`;
}

function noteLine(note: SynthesisNote): string {
	const phase = note.nodeId ? `[phase ${note.nodeId}] ` : "";
	return `- ${phase}${note.summary.trim()}${refsText(note.refs)}`;
}

export function renderStateMarkdown(state: PgStateV1): string {
	const synth = state.currentSynthesis;
	const archived = new Set(state.workflow.nodes.filter((n) => n.status === "archived").map((n) => n.id));
	const projectName = state.project.name.replace(/\s+/g, " ").trim();
	const lines: string[] = [
		`# Project State · ${projectName}`,
		"",
		"> Current adopted methods, results, decisions and limits. Progress, todos and open questions are in `state/state.json`; event history is in `CONTEXT.md`. This file is rendered from state.json by workflow save.",
		"",
	];
	const understanding = [
		...(state.project.aiUnderstanding
			? ["- Project · " + state.project.aiUnderstanding.summary + refsText(state.project.aiUnderstanding.refs)]
			: []),
		...state.workflow.nodes
			.filter(
				(n) =>
					n.status !== "archived" &&
					!/^Phase [0-9.]+ created(?: with (?:formal discussion|plan draft))?[.]$/.test(n.aiUnderstanding.summary),
			)
			.map((n) => "- Phase " + n.id + " · " + n.aiUnderstanding.summary + refsText(n.aiUnderstanding.refs)),
	];
	if (understanding.length) lines.push(...section("AI Understanding", understanding));
	const method = synth.method.summary.trim();
	const code = synth.code.summary.trim();
	const data = synth.data.summary.trim();
	lines.push(...section("Method", method ? [synthesisLine(synth.method)] : []));
	lines.push(...section("Code", code ? [synthesisLine(synth.code)] : []));
	lines.push(...section("Data", data ? [synthesisLine(synth.data)] : []));
	const selected: string[] = [];
	for (const selectedResult of synth.selectedResults) {
		const node = state.workflow.nodes.find((candidate) => candidate.id === selectedResult.nodeId);
		const result = node?.results.find((candidate) => candidate.id === selectedResult.resultId);
		if (node?.status === "archived" || result?.status === "superseded") continue;
		selected.push(
			result
				? `- [phase ${selectedResult.nodeId}] ${result.id} (${result.status}): ${result.summary}${refsText(result.refs)}`
				: `- [phase ${selectedResult.nodeId}] ${selectedResult.resultId}`,
		);
	}
	lines.push(...section("Selected Results", selected));
	lines.push(
		...section(
			"Active Decisions",
			synth.activeDecisions
				.filter((d) => !archived.has(d.nodeId ?? ""))
				.map((decision) => {
					const phase = decision.nodeId ? `[phase ${decision.nodeId}] ` : "";
					return `- ${phase}${decision.id}: ${decision.summary}${refsText(decision.refs)}`;
				}),
		),
	);
	lines.push(...section("Limits and Open", synth.limitsAndOpen.map(noteLine)));
	lines.push(
		...section("Negative Results", synth.negativeResults.filter((n) => !archived.has(n.nodeId ?? "")).map(noteLine)),
	);
	return `${lines.join("\n").trimEnd()}\n`;
}

export function wrapStateMarkdown(content: string): string {
	const normalized = content.endsWith("\n") ? content : `${content}\n`;
	const digest = createHash("sha256").update(normalized).digest("hex");
	return `${STATE_DOC_START}\n<!-- wf:state-doc:sha256 ${digest} -->\n${normalized}${STATE_DOC_END}\n`;
}

export function readManagedStateMarkdown(existing: string): string | null {
	const start = existing.indexOf(STATE_DOC_START);
	const end = existing.indexOf(STATE_DOC_END);
	if (start < 0 || end < 0 || end < start) return null;
	return existing
		.slice(start + STATE_DOC_START.length, end)
		.replace(/^\r?\n/, "")
		.replace(/^<!-- wf:state-doc:sha256 [a-f0-9]{64} -->\r?\n/, "")
		.replace(/\r?\n$/, "\n");
}

export function upsertStateMarkdown(existing: string, rendered: string): string {
	const wrapped = wrapStateMarkdown(rendered);
	const start = existing.indexOf(STATE_DOC_START);
	const end = existing.indexOf(STATE_DOC_END);
	if (start >= 0 && end > start) {
		const before = existing.slice(0, start);
		const after = existing.slice(end + STATE_DOC_END.length).replace(/^\r?\n/, "");
		return `${before}${wrapped}${after}`;
	}
	if (existing.trim().length === 0) return wrapped;
	// Handwritten or legacy STATE.md content is preserved outside the managed block.
	return `${existing.replace(/\s+$/, "")}\n\n${wrapped}`;
}
