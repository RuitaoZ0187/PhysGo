import assert from "node:assert/strict";
import test from "node:test";
import { normalizeFindings, projectFindings } from "../src/host/repository-findings.ts";
import { validateRepositoryMirror } from "../src/host/repository-mirror.ts";

const timestamp = "2026-12-28T12:34:56+08:00";
const makeState = (): Record<string, unknown> => ({
	state_schema_version: 2,
	position: {
		current_phase: "01",
		current_plan: "01-01",
		status: "Paused",
		last_activity: null,
		last_activity_desc: null,
	},
	project_contract: {},
	convention_lock: {},
	continuation: {},
	decisions: [],
	intermediate_results: [],
	open_questions: [],
	pending_todos: [],
});
const markdown = `# Research State
## Current Position
**Current Phase:** 01
**Current Phase Name:** none
**Total Phases:** 1
**Current Plan:** 01-01
**Total Plans in Phase:** 1
**Status:** Paused
**Last Activity:** none
**Last Activity Description:** none

## Intermediate Results
None yet.
- human note

## Decisions
None yet.

## Open Questions
None yet.
## Pending Todos
None yet.
`;
const actions = {
	decisions: [{ phase: "01", summary: "网格 Δ", rationale: "smaller h" }, { summary: "next" }],
	patches: [
		{ field: "Last Activity Description", value: "saved $&" },
		{ field: "Status", value: "Researching" },
	],
	results: [
		{ id: "R-1", description: "Δ", phase: "01", verified: true, equation: "a + b", units: "eV", validity: "small h" },
		{ id: "R2", description: "next" },
	],
};
test("Save findings have the plugin's canonical property order, trim fields and leave list/handoff actions alone", () => {
	const out = normalizeFindings({ ...actions, openQuestions: ["later"], recordSession: {}, pendingTodos: [] }, "01");
	assert.deepEqual(Object.keys(out), ["patches", "results", "decisions"]);
	assert.deepEqual(out, actions);
	assert.deepEqual(Object.keys((out.results as object[])[0]!), [
		"id",
		"description",
		"equation",
		"units",
		"validity",
		"phase",
		"verified",
	]);
	assert.deepEqual(normalizeFindings({ patches: [], results: [], decisions: [], pendingTodos: [] }, "01"), {});
	assert.deepEqual(normalizeFindings({ decisions: [{ phase: "1", summary: "  choose  " }] }, "01"), {
		decisions: [{ phase: "01", summary: "choose" }],
	});
});
test("Deterministic 1.1.0 decision IDs, nullable result fields and ordered bullets match the engine", () => {
	const state = makeState();
	const normalized = normalizeFindings(actions, "01");
	const after = projectFindings(state, markdown, normalized, "01", timestamp);
	assert.equal(state._synced_at, timestamp);
	// Oracle: state_v2_schema.derive_decision_entry_id for this synthetic timestamp and rows.
	assert.deepEqual(state.decisions, [
		{ ...actions.decisions[0], recorded_at: timestamp, entry_id: "e-6fd39dcfb0261c3e" },
		{ phase: null, summary: "next", rationale: "", recorded_at: timestamp, entry_id: "e-2551b0bd87771c96" },
	]);
	assert.deepEqual(state.intermediate_results, [
		{ ...actions.results[0], recorded_at: timestamp },
		{
			id: "R2",
			description: "next",
			equation: null,
			units: null,
			validity: null,
			phase: null,
			verified: false,
			recorded_at: timestamp,
		},
	]);
	assert.equal(
		after,
		markdown
			.replace("**Status:** Paused", "**Status:** Researching")
			.replace("Description:** none", () => "Description:** saved $&")
			.replace("None yet.\n- human note", "- human note\n- `R-1`: Δ\n- `R2`: next")
			.replace("None yet.", "- Phase 01: 网格 Δ（smaller h）\n- next"),
	);
	assert.deepEqual(validateRepositoryMirror(state, after), { valid: true, diverged: false, issues: [] });
	const again = makeState();
	assert.equal(projectFindings(again, markdown, normalized, "01", timestamp), after);
	assert.deepEqual(again, state);
});
test("Reject unsupported patch, cross-phase data, archived flags, malformed records and colliding IDs", () => {
	for (const invalid of [
		...["__proto__", "position.status", "Current Plan", "Current Phase", "phase_acceptance", "Total Phases"].map(
			(field) => ({ patches: [{ field, value: "01" }] }),
		),
		{ patches: [{ field: "Status", value: "complete" }] },
		{ patches: [{ field: "Last Activity Description", value: "{}" }] },
		{ patches: [actions.patches[0], actions.patches[0]] },
		{ results: [actions.results[0], actions.results[0]] },
		{ decisions: [{ summary: "line\n## Injection" }] },
		{ decisions: [{ phase: "02", summary: "bad" }] },
		{ decisions: [{ summary: "x".repeat(1201) }] },
		{ results: [{ id: "../x", description: "bad" }] },
		{ results: [{ id: "a", description: "ok", verified: "true" }] },
		{ results: [{ id: "b", description: "ok", archived: true }] },
		{ results: [{ id: "c", description: "ok", phase: "01.1" }] },
		{ results: Array(21).fill({ id: "x", description: "ok" }) },
		{ patches: null },
	])
		assert.throws(() => normalizeFindings(invalid, "01"));
});
test("Projection publishes no mutations after a late conflict or ambiguous mirror", () => {
	for (const extra of [
		{ intermediate_results: [{ id: "R2", archived: true }] },
		{ archived_phases: { "01": {} } },
		{ history_index: { entries: [{ list: "intermediate_results", entry_id: "R-1" }] } },
		{ position: { current_phase: "02" } },
	]) {
		const state = { ...makeState(), ...extra };
		const before = structuredClone(state);
		assert.throws(() => projectFindings(state, markdown, actions, "01", timestamp));
		assert.deepEqual(state, before);
	}
	for (const md of [
		`${markdown}\n## Decisions\n`,
		markdown.replace("## Decisions", "## Other"),
		markdown.replace("**Status:** Paused", "**Status:** Paused\n**Status:** Done"),
	]) {
		const state = makeState();
		assert.throws(() => projectFindings(state, md, actions, "01", timestamp));
		assert.deepEqual(state, makeState());
	}
});

test("A result may not reuse an archived phase entry ID, even when its record is no longer active", () => {
	const state = { ...makeState(), archived_phases: { "02": { entry_ids: ["R2"] } } };
	const before = structuredClone(state);
	assert.throws(() => projectFindings(state, markdown, actions, "01", timestamp));
	assert.deepEqual(state, before);
});
test("Phase input has the plugin's one-to-three digit segment bounds; unchanged actions are inert", () => {
	assert.throws(() => normalizeFindings({ results: [{ id: "x", description: "x", phase: "0001" }] }, "01"));
	const state = makeState();
	assert.equal(projectFindings(state, markdown, {}, "01", timestamp), markdown);
	assert.deepEqual(state, makeState());
});
