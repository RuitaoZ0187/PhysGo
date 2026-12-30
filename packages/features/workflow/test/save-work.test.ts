import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PgStateV1 } from "../src/engine/contracts/state.ts";
import {
	latestWithdrawnDecisionIds,
	mergeSaveWorkContext,
	normalizeSaveWorkRecord,
	parseSaveWorkReceipts,
	saveWorkFingerprint,
	toSaveWorkReceipt,
} from "../src/engine/save-work/index.ts";
import { renderStateMarkdown, STATE_DOC_PATH } from "../src/engine/state-doc/index.ts";
import { seedProject } from "./fixture.ts";

const now = "2026-12-29T04:00:00.000Z";

test("Save Work records validate ids, kinds, statuses, refs and sanitize comment markers", () => {
	const base = {
		id: "decision-1",
		kind: "decision" as const,
		status: "completed" as const,
		summary: "Keep method",
	};
	assert.throws(() => normalizeSaveWorkRecord({ ...base, id: "../bad" }, now), /id must match/);
	assert.throws(() => normalizeSaveWorkRecord({ ...base, status: "decided" as never }, now), /invalid.*status/);
	assert.throws(() => normalizeSaveWorkRecord({ ...base, kind: "other" as never }, now), /kind/);
	assert.throws(() => normalizeSaveWorkRecord({ ...base, status: "completed", summary: "   " }, now), /summary/);
	assert.throws(() => normalizeSaveWorkRecord({ ...base, refs: ["a\nb"] }, now), /ref/);
	assert.throws(() => normalizeSaveWorkRecord({ ...base, at: "not-a-date" }, now), /timestamp/);
	const normalized = normalizeSaveWorkRecord(
		{ ...base, status: "completed", summary: "A --> B <!-- C", version: 2, refs: ["a.md", "a.md"], phaseId: "02" },
		now,
	);
	assert.equal(normalized.summary.includes("-->"), false);
	assert.equal(normalized.summary.includes("<!--"), false);
	assert.deepEqual(normalized.refs, ["a.md"]);
	assert.equal(normalized.version, "2");
});

test("Save Work fingerprints are stable across timestamp/source and change on status/summary/version", () => {
	const record = {
		id: "task-1",
		kind: "review" as const,
		status: "completed" as const,
		summary: "Review passed",
		version: "1",
		refs: ["records/R1.json"],
		at: now,
		source: "host",
	};
	const first = saveWorkFingerprint(record);
	const second = saveWorkFingerprint({ ...record, at: "2026-12-30T00:00:00.000Z", source: "another" });
	assert.equal(first, second);
	assert.notEqual(first, saveWorkFingerprint({ ...record, status: "late" }));
	assert.notEqual(first, saveWorkFingerprint({ ...record, version: "2" }));
	assert.notEqual(first, saveWorkFingerprint({ ...record, summary: "Review failed" }));
	const receipt = toSaveWorkReceipt(record);
	assert.equal(receipt.schema, "pg-save-work-1");
	assert.equal(receipt.fingerprint, first);
});

test("Save Work context merge is idempotent, appends only diffs and preserves history", () => {
	const initial = "# Context\n\nhandwritten notes\n\n## Save Work records\n";
	const records = [
		{ id: "d1", kind: "decision" as const, status: "completed" as const, summary: "Adopt A", version: 1 },
		{ id: "w1", kind: "work" as const, status: "unknown" as const, summary: "Lost job", refs: ["jobs/w1"] },
	];
	const first = mergeSaveWorkContext(initial, records, now);
	assert.equal(first.appended.length, 2);
	assert.equal(first.changed.length, 0);
	assert.match(first.content, /handwritten notes/);
	assert.match(first.content, /Adopt A/);
	const firstParsed = parseSaveWorkReceipts(first.content);
	assert.equal(firstParsed.errors.length, 0);
	assert.equal(firstParsed.receipts.length, 2);
	assert.equal(firstParsed.latest.w1?.status, "unknown");

	const same = mergeSaveWorkContext(first.content, records, "2026-12-30T00:00:00.000Z");
	assert.equal(same.content, first.content);
	assert.equal(same.appended.length, 0);
	assert.equal(same.changed.length, 0);
	assert.equal(same.skipped.length, 2);

	const late = mergeSaveWorkContext(
		first.content,
		[records[0]!, { ...records[1]!, status: "late", summary: "Late counter settled" }],
		"2026-12-30T00:00:00.000Z",
	);
	assert.equal(late.appended.length, 0);
	assert.equal(late.changed.length, 1);
	assert.equal(late.changed[0]?.record.id, "w1");
	assert.equal(late.skipped.length, 1);
	const lateParsed = parseSaveWorkReceipts(late.content);
	assert.equal(lateParsed.receipts.length, 3);
	assert.equal(lateParsed.history.w1?.length, 2);
	assert.equal(lateParsed.latest.w1?.status, "late");
	assert.equal((late.content.match(/"id":"d1"/g) ?? []).length, 1);
});

test("Save Work marker parsing reports malformed markers and rejects fingerprint mismatches", () => {
	const bad = [
		"<!-- wf:save-work {broken -->",
		'<!-- wf:save-work {"schema":"wrong"} -->',
		'<!-- wf:save-work {"schema":"pg-save-work-1","id":"x","kind":"work","status":"completed","summary":"s","refs":[],"at":"2026-12-29T00:00:00.000Z","fingerprint":"tampered"} -->',
	].join("\n");
	const parsed = parseSaveWorkReceipts(bad);
	assert.equal(parsed.receipts.length, 0);
	assert.equal(parsed.errors.length, 3);
	assert.match(parsed.errors[0] ?? "", /line 1/);
});

test("STATE.md renders current adopted synthesis only (no progress/todos), with refs and empty sections", (t: TestContext) => {
	const root = mkdtempSync(join(tmpdir(), "state-doc-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	seedProject(root);
	assert.equal(STATE_DOC_PATH, "STATE.md");
	const state = {
		schemaVersion: "pg-state-1",
		updatedAt: now,
		project: { name: "Synthetic state doc", mode: "standard" },
		workflow: {
			edges: [],
			nodes: [
				{
					id: "01",
					kind: "general",
					status: "active",
					title: "Energy",
					oneLine: "Energy",
					keyInfo: { planState: "running", currentPlan: "01-01" },
					artifacts: [],
					evidenceRefs: [],
					results: [
						{
							id: "R1",
							summary: "Coarse grid fails bound",
							status: "accepted",
							refs: ["records/R1.json"],
						},
					],
					aiUnderstanding: { summary: "Energy", updatedAt: now },
				},
			],
		},
		todos: [{ id: "T1", text: "TODO_SHOULD_NOT_APPEAR", status: "open" }],
		openQuestions: [{ id: "Q1", text: "QUESTION_SHOULD_NOT_APPEAR", status: "open" }],
		humanReminders: [],
		currentSynthesis: {
			method: { summary: "Use coarse grid", refs: ["phases/01-energy/01-01-PLAN.md"] },
			code: { summary: "", refs: [] },
			data: { summary: "", refs: [] },
			selectedResults: [{ nodeId: "01", resultId: "R1" }],
			activeDecisions: [
				{ id: "D1", summary: "Method A", nodeId: "01", refs: ["phases/01-energy/01-01-DISCUSS.md"] },
			],
			limitsAndOpen: [{ summary: "Only h <= 1/8" }],
			negativeResults: [],
		},
		recentActivity: [{ at: now, kind: "note", summary: "ACTIVITY_SHOULD_NOT_APPEAR" }],
	} as unknown as PgStateV1;
	const markdown = renderStateMarkdown(state);
	assert.match(markdown, /^# Project State · Synthetic state doc/m);
	assert.match(markdown, /## Method\nUse coarse grid \(refs: phases\/01-energy\/01-01-PLAN\.md\)/);
	assert.match(
		markdown,
		/## Selected Results\n- \[phase 01\] R1 \(accepted\): Coarse grid fails bound \(refs: records\/R1\.json\)/,
	);
	assert.match(markdown, /## Active Decisions\n- \[phase 01\] D1: Method A/);
	assert.match(markdown, /## Limits and Open\n- Only h <= 1\/8/);
	assert.match(markdown, /## Negative Results\n_\(none\)_/);
	assert.equal(markdown.includes("TODO_SHOULD_NOT_APPEAR"), false);
	assert.equal(markdown.includes("QUESTION_SHOULD_NOT_APPEAR"), false);
	assert.equal(markdown.includes("ACTIVITY_SHOULD_NOT_APPEAR"), false);
});

test("Save Work receipts persist phaseId/source and escape HTML-comment-breaking content", () => {
	const tricky = {
		id: "phase-record",
		kind: "decision" as const,
		status: "completed" as const,
		summary: "Adopt B",
		version: "1-->2",
		refs: ["a-->b", "<!-- c"],
		phaseId: "02",
		source: "main-session",
	};
	const merged = mergeSaveWorkContext("", [tricky], now);
	assert.equal(merged.errors.length, 0, JSON.stringify(merged.errors));
	assert.equal(merged.appended.length, 1);
	assert.match(merged.content, /^## Save Work records\n/);
	assert.deepEqual(merged.content.match(/^#{2,3} .+$/gm), ["## Save Work records", "### Phase 02"]);
	const parsed = parseSaveWorkReceipts(merged.content);
	assert.equal(parsed.errors.length, 0, JSON.stringify(parsed.errors));
	assert.equal(parsed.latest["02/phase-record"]?.phaseId, "02");
	assert.equal(parsed.latest["02/phase-record"]?.source, "main-session");
	assert.equal(parsed.latest["02/phase-record"]?.version, "1-->2");
	assert.deepEqual(parsed.latest["02/phase-record"]?.refs, ["a-->b", "<!-- c"]);
	assert.equal(parsed.latest["02/phase-record"]?.fingerprint, saveWorkFingerprint(tricky));
	const replay = mergeSaveWorkContext(merged.content, [tricky], "2026-12-30T00:00:00.000Z");
	assert.equal(replay.appended.length, 0);
	assert.equal(replay.changed.length, 0);
	assert.equal(replay.skipped.length, 1);
	assert.equal(replay.content, merged.content);
});

test("Save Work appends to an existing empty heading without duplicating the section title", () => {
	const initial = "# Context\n\n## Save Work records\n";
	const first = mergeSaveWorkContext(
		initial,
		[{ id: "one", kind: "work" as const, status: "completed" as const, summary: "did it" }],
		now,
	);
	assert.equal((first.content.match(/^## Save Work records$/gm) ?? []).length, 1);
	const second = mergeSaveWorkContext(
		first.content,
		[{ id: "two", kind: "work" as const, status: "completed" as const, summary: "did more" }],
		now,
	);
	assert.equal((second.content.match(/^## Save Work records$/gm) ?? []).length, 1);
});

test("Save Work rejects conflicting duplicate ids within one call and duplicates identical ones", () => {
	const record = {
		id: "dup",
		kind: "work" as const,
		status: "completed" as const,
		summary: "same",
	};
	const identical = mergeSaveWorkContext("", [record, { ...record }], now);
	assert.equal(identical.errors.length, 0);
	assert.equal(identical.appended.length, 1);
	assert.equal(identical.skipped.length, 1);
	assert.throws(
		() => mergeSaveWorkContext("", [record, { ...record, summary: "different" }], now),
		/conflicting duplicate/,
	);
});

test("two phases can independently revise the same decision number", () => {
	const a = {
		id: "D1",
		kind: "decision" as const,
		phaseId: "01",
		status: "completed" as const,
		version: "v1",
		summary: "A",
	};
	const b = { ...a, phaseId: "02", summary: "B" };
	const first = mergeSaveWorkContext("", [a, b], now);
	const second = mergeSaveWorkContext(first.content, [{ ...b, status: "withdrawn", version: "v2" }], now);
	assert.deepEqual(
		Object.values(second.latest).map((r) => r.status),
		["completed", "withdrawn"],
	);
	assert.throws(() => mergeSaveWorkContext(second.content, [b], now), /stale|older/i);
	assert.throws(() => mergeSaveWorkContext(second.content, [{ ...b, version: "v2" }], now), /version/i);
	assert.equal(mergeSaveWorkContext(second.content, [{ ...b, version: "v3" }], now).changed.length, 1);
	const late = mergeSaveWorkContext(second.content, [{ ...b, status: "late", version: "v2" }], now);
	assert.deepEqual([...latestWithdrawnDecisionIds(late.content, "02")], ["D1"]);
	assert.deepEqual([...latestWithdrawnDecisionIds(late.content, "01")], []);
	assert.throws(() => mergeSaveWorkContext(late.content, [{ ...b, version: "v2" }], now), /version/i);
});
