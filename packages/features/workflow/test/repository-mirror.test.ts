import assert from "node:assert/strict";
import test from "node:test";
import { validateRepositoryMirror } from "../src/host/repository-mirror.ts";

const markdown = `# Research State
## Current Position
**Current Phase:** none
**Current Phase Name:** none
**Total Phases:** 1
**Current Plan:** none
**Total Plans in Phase:** none
**Status:** Paused
**Last Activity:** none
**Last Activity Description:** none
## Intermediate Results
None yet.
## Decisions
None yet.
## Open Questions
None yet.
## Pending Todos
None yet.
`;
const fixture = () => ({
	state_schema_version: 2,
	project_contract: {},
	position: {
		current_phase: null,
		current_plan: null,
		status: "Paused",
		last_activity: null,
		last_activity_desc: null,
	},
	convention_lock: {},
	continuation: {},
	intermediate_results: [],
	decisions: [],
	open_questions: [],
	pending_todos: [],
});
test("1.1.0 v2 validates a clean synthetic mirror and separates schema errors from divergence", () => {
	const drift: string[] = [];
	assert.deepEqual(validateRepositoryMirror(fixture(), markdown, drift), { valid: true, diverged: false, issues: [] });
	assert.deepEqual(drift, []);
	assert.equal(
		validateRepositoryMirror(fixture(), markdown.replace("**Status:** Paused", "**Status:** Executing"), drift)
			.diverged,
		true,
	);
	assert.deepEqual(drift, ["Status"]);
	const invalid = validateRepositoryMirror({ ...fixture(), state_schema_version: 9 }, markdown);
	assert.equal(invalid.valid, false);
	assert.ok(invalid.issues.some((x) => x.includes("E_STATE_SCHEMA_VERSION_UNSUPPORTED")));
	assert.equal(validateRepositoryMirror({ ...fixture(), mirror_sync_pending: true }, markdown).diverged, false);
});
test("v2 rejects missing or duplicate IDs and compares ordered mirror rows", () => {
	const state = {
		...fixture(),
		intermediate_results: [
			{ id: "r1", description: "one" },
			{ id: "r2", description: "two" },
		],
	};
	const lines = markdown.replace(
		"## Intermediate Results\nNone yet.",
		"## Intermediate Results\n- `r1`: one\n- human note\n- `r2`: two",
	);
	assert.equal(validateRepositoryMirror(state, lines).diverged, false);
	assert.equal(validateRepositoryMirror(state, lines.replace("- `r1`: one\n", "")).diverged, true);
	assert.equal(
		validateRepositoryMirror({ ...fixture(), intermediate_results: [{ description: "missing" }] }, markdown).valid,
		false,
	);
	assert.equal(
		validateRepositoryMirror({ ...fixture(), decisions: [{ entry_id: "d" }, { entry_id: "d" }] }, markdown).valid,
		false,
	);
});
test("unimplemented cross-file synthesis cannot be reported as valid or synchronized", () => {
	const result = validateRepositoryMirror({ ...fixture(), current_synthesis: {} }, markdown);
	assert.equal(result.valid, false);
	assert.equal(result.diverged, true);
});

test("history, archive and migration structures use the v2 schema", () => {
	const hash = "a".repeat(64);
	const ref = {
		schema_version: 1,
		package: "archives/a",
		package_type: "phase",
		manifest_sha256: hash,
		archived_at: "2026-01-01",
		verification_status: "verified",
	};
	const history = {
		entries: [
			{
				list: "decisions",
				entry_id: "e1",
				summary: "archived",
				archive_ref: ref,
				original_entry_sha256: hash,
				status: "archived",
			},
		],
	};
	const phases = {
		"01": {
			archive_ref: ref,
			verification_status: "verified",
			unaccepted_archive: false,
			original_state_sha256: hash,
			entry_ids: ["e1"],
			archived_at: "2026-01-01",
		},
	};
	const migration = {
		migration_id: "mig-1",
		target: { phase: "01", plan: "01-01", kind: "assessment_evidence_current" },
		approved_plan_sha256: hash,
		source_snapshot_sha256: hash,
		approval: { by: "test", at: "2026-01-01", quote: "yes" },
		created_at: "2026-01-01",
		current: { legacy_fields_preserved: true, evidence_versions: {} },
	};
	const migrations = { schema_version: 1, entries: [migration] };
	assert.equal(
		validateRepositoryMirror(
			{ ...fixture(), history_index: history, archived_phases: phases, legacy_migrations: migrations },
			markdown,
		).valid,
		true,
	);
	assert.equal(validateRepositoryMirror({ ...fixture(), history_index: { entries: [{}] } }, markdown).valid, false);
	assert.equal(validateRepositoryMirror({ ...fixture(), archived_phases: { "1": {} } }, markdown).valid, false);
	assert.equal(
		validateRepositoryMirror({ ...fixture(), legacy_migrations: { schema_version: 2, entries: [] } }, markdown).valid,
		false,
	);
	assert.equal(
		validateRepositoryMirror(
			{ ...fixture(), legacy_migrations: { schema_version: 1, entries: [migration, migration] } },
			markdown,
		).valid,
		false,
	);
});
