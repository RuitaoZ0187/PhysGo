import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { withReadRoots } from "../src/engine/files.ts";
import { normalizeAssessments, projectAssessments } from "../src/host/repository-assessment.ts";
import { projectPlanClose } from "../src/host/repository-close.ts";
import { normalizeContentReviews, projectContentReviews } from "../src/host/repository-review.ts";
import { buildSnapshot } from "../src/host/repository-snapshot.ts";

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "physgo-close-")),
		base = join(root, "PhysGo"),
		dir = join(base, "phases", "01-test");
	mkdirSync(dir, { recursive: true });
	const meta = { schema_version: 1, primary_type: "computation", subtypes: [], phase_id: "p-synthetic" };
	const planText =
		"# Phase 01\n> primary_type: computation\n## Plans\n### 01-01 Mesh\n**大目标**：mesh\n**小目标（验证点）**：refine\n**工作路径**：work/\n**方法指引**：test\n**完成标准**：\n- C1: compare\n\n";
	for (const [name, text] of Object.entries({
		"PROJECT.md": "- mode: standard\n",
		"ROADMAP.md": "map",
		"state.json": "{}",
		"STATE.md": "state",
		"CONTEXT.md": "ctx",
	}))
		writeFileSync(join(base, name), text);
	writeFileSync(join(dir, ".physgo-phase.json"), JSON.stringify(meta));
	writeFileSync(join(dir, "01-PLAN.md"), planText);
	const state: Record<string, unknown> = {
		schema_version: 1,
		plans: {},
		phase_acceptance: { accepted_by_user: false, accepted_at: null },
		session: { dirty: false, last_saved_revision: 0 },
	};
	return { root, base, dir, meta, planText, state, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
test("close gate validates frozen review and projects acceptance and history exactly once", () =>
	checkClose("结果: ok\n证据: obs\n验证: yes\n限制: none"));
test("close accepts a reviewed English summary but not a frozen placeholder", () => {
	checkClose("On the coarse grid only, the mesh reproduced the reference within 0.5% (C1, recorded observation).");
	checkClose("# Pending\nTODO", true);
});
function checkClose(summary: string, placeholder = false) {
	const f = fixture();
	try {
		withReadRoots([f.root], () => {
			const timestamp = "2026-01-01T12:00:00+00:00",
				stamp = "20260101T120000123456";
			const assessed = normalizeAssessments(
				[
					{
						plan: "01-01",
						status: "pass",
						source: "mechanical",
						evidence: ["obs:mesh verified"],
						criteria: [{ criterion_id: "C1", status: "pass", evidence: ["obs:mesh verified"] }],
					},
				],
				"01",
			);
			projectAssessments(f.state, assessed, {
				phase: "01",
				timestamp,
				planText: f.planText,
				phaseDir: f.dir,
				meta: f.meta,
			});
			writeFileSync(join(f.dir, ".physgo-status.json"), JSON.stringify(f.state));
			const payload = {
				summary_title: "Mesh",
				summary_md: summary,
				entry: "done",
			};
			const snap = buildSnapshot(f.base, "01", "01-01", payload, [], timestamp),
				id = snap.manifest.snapshot_id as string;
			const path = join(f.base, ".physgo-review-snapshots", id);
			for (const [rel, bytes] of snap.files) {
				const target = join(path, rel);
				mkdirSync(dirname(target), { recursive: true });
				writeFileSync(target, bytes);
			}
			const reviews = normalizeContentReviews(
				[
					{
						plan: "01-01",
						status: "pass",
						reviewer: "phy-content-review",
						snapshotId: id,
						summaryTitle: payload.summary_title,
						summaryMd: payload.summary_md,
						entry: payload.entry,
					},
				],
				"01",
			);
			projectContentReviews(f.state, reviews, {
				phase: "01",
				timestamp,
				planText: f.planText,
				phaseDir: f.dir,
				meta: f.meta,
			});
			const before = structuredClone(f.state);
			const item = {
				phase: "01",
				plan: "01-01",
				summaryTitle: payload.summary_title,
				summaryMd: payload.summary_md,
				entry: payload.entry,
				snapshotId: id,
			};
			const options = { timestamp, stamp, allowRoot: () => true };
			for (const invalid of [
				{ ...item, summaryMd: "结果 only" },
				{ ...item, snapshotId: "rs-0000000000000000" },
				{ ...item, evidencePaths: ["https://example.org/not-verified"] },
				{ ...item, evidencePaths: ["../escape"] },
			]) {
				assert.throws(() => projectPlanClose(f.base, f.state, invalid, options));
				assert.deepEqual(f.state, before);
			}
			const provisional = structuredClone(f.state);
			(
				(provisional.plans as Record<string, Record<string, unknown>>)["01-01"].assessment as Record<
					string,
					unknown
				>
			).provisional = true;
			assert.throws(() => projectPlanClose(f.base, provisional, item, options));
			if (placeholder) {
				assert.throws(() => projectPlanClose(f.base, f.state, item, options), /summary_incomplete/);
				return;
			}
			const out = projectPlanClose(f.base, f.state, item, options);
			assert.deepEqual(f.state, before);
			assert.equal(out.alreadyClosed, false);
			assert.equal(out.snapshotId, id);
			const plan = (out.status.plans as Record<string, Record<string, unknown>>)["01-01"];
			assert.deepEqual(plan.acceptance, { accepted_by_user: true, accepted_at: timestamp });
			assert.equal((out.status.session as Record<string, unknown>).revision, 4);
			assert.equal((out.status.close_history as unknown[]).length, 1);
			const retry = projectPlanClose(f.base, out.status, item, options);
			assert.equal(retry.alreadyClosed, true);
			assert.deepEqual(retry.status, out.status);
		});
	} finally {
		f.cleanup();
	}
}
