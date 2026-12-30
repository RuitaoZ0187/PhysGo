import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { withReadRoots } from "../src/engine/files.ts";
import {
	assessmentCriteria,
	assessmentReadiness,
	normalizeAssessments,
	projectAssessments,
} from "../src/host/repository-assessment.ts";

const planText = [
	"> primary_type: general",
	"### 01-01 Check limit",
	"大目标：Bound error",
	"小目标：Run comparison",
	"工作路径：work/",
	"方法：Grid refinement",
	"完成标准：",
	"- C2: Step comparison",
	"- Preservation of units",
	"",
].join("\n");
const timestamp = "2026-12-27T10:15:03+00:00";
const meta = { schema_version: 1, primary_type: "general", subtypes: [] };
const sha = (str: string) => createHash("sha256").update(str).digest("hex");
const initial = {
	schema_version: 1,
	plans: { "01-01": { acceptance: { accepted_by_user: true, accepted_at: timestamp }, keep: "legacy field" } },
	phase_acceptance: { accepted_by_user: false },
	session: { dirty: true, revision: 9, last_saved_revision: 1 },
};
const assessment = { plan: "1-1", source: "mechanical", status: "pass", evidence: ["work/converge.txt"] };
function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "repository-assessment-"));
	const phaseDir = join(root, "PhysGo", "phases", "01-fixture");
	mkdirSync(join(phaseDir, "work"), { recursive: true });
	writeFileSync(join(phaseDir, "work/converge.txt"), "step results\n");
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const project = (status: Record<string, unknown>, inputs: unknown) =>
		withReadRoots([root], () =>
			projectAssessments(status, normalizeAssessments(inputs, "01"), {
				phase: "01",
				timestamp,
				planText,
				phaseDir,
				meta,
			}),
		);
	const readiness = (entry: Record<string, unknown>) =>
		withReadRoots([root], () =>
			assessmentReadiness(entry, "01-01", { phase: "01", timestamp, planText, phaseDir, meta }),
		);
	return { root, phaseDir, project, readiness };
}

test("assessment projection matches owner fields, increments revision and preserves acceptance", (t) => {
	const fx = fixture(t);
	const status = structuredClone(initial);
	fx.project(status, [
		{ ...assessment, criteria: [{ criterion_id: "C2", status: "pass", evidence: ["obs: Drift small"] }] },
	]);
	assert.deepEqual(status, {
		...initial,
		plan_decl_hash: sha("general||01-01"),
		plan_shared_hash: sha("> primary_type: general"),
		session: { dirty: true, revision: 10, last_saved_revision: 1 },
		plans: {
			"01-01": {
				keep: "legacy field",
				acceptance: { accepted_by_user: true, accepted_at: timestamp, stale: true },
				plan_hash: sha(planText.split("\n").slice(1).join("\n").trimEnd()),
				assessment: {
					status: "pass",
					source: "mechanical",
					evidence: ["work/converge.txt"],
					updated_at: timestamp,
					criteria: [{ criterion_id: "C2", status: "pass", evidence: ["obs: Drift small"] }],
					evidence_versions: {
						schema_version: 1,
						recorded_at: timestamp,
						evidence: [
							{
								entry: "work/converge.txt",
								kind: "file",
								path: "PhysGo/phases/01-fixture/work/converge.txt",
								sha256: sha("step results\n"),
								size: 13,
								verified: true,
								verification_level: "digest",
							},
						],
						criteria: {
							C2: [
								{
									entry: "obs: Drift small",
									kind: "observation",
									digest: sha("drift small"),
									resolvable: true,
									verified: true,
									verification_level: "recorded",
								},
							],
						},
					},
				},
			},
		},
	});
	assert.equal(readFileSync(join(fx.phaseDir, "work/converge.txt"), "utf8"), "step results\n");
});

test("assessment projection rejects a cross-phase, reviewer mismatch, or partial batch", (t) => {
	const fx = fixture(t);
	const status = structuredClone(initial);
	assert.deepEqual(normalizeAssessments([], "01"), []);
	assert.throws(() => normalizeAssessments([{ ...assessment, phase: "02" }], "01"));
	assert.throws(() => normalizeAssessments([{ ...assessment, accepted_by_user: true }], "01"));
	assert.throws(() => normalizeAssessments([{ ...assessment, provisional: false }], "01"));
	assert.throws(() => fx.project(status, [assessment, { ...assessment, plan: "01-02" }]));
	assert.deepEqual(status, initial);

	mkdirSync(join(fx.phaseDir, "work/code/01-01"), { recursive: true });
	writeFileSync(join(fx.phaseDir, "work/code/01-01/CODE-PLAN.md"), "Fixture");
	assert.throws(() => fx.project(status, [assessment]), /finality/i);
	assert.throws(
		() => fx.project(status, [{ ...assessment, provisional: false, reviewed_by: "phy-derivation-review" }]),
		/reviewer/i,
	);
	assert.deepEqual(status, initial);
	fx.project(status, [{ ...assessment, provisional: false, reviewed_by: "phy-code-review" }]);
	assert.throws(() => fx.project(status, [assessment]), /finality/i);
	assert.equal(status.session.revision, 10);
});

test("unsafe evidence is never read and URL evidence remains unverified", (t) => {
	const fx = fixture(t);
	const status = structuredClone(initial);
	const outside = join(fx.root, "private.txt");
	writeFileSync(outside, "PRIVATE");
	symlinkSync(outside, join(fx.phaseDir, "work/alias.txt"));
	for (const path of ["../private.txt", outside, "work/alias.txt", ".env", "https://user:secret@example.com/"])
		assert.throws(() => fx.project(status, [{ ...assessment, evidence: [path] }]));
	assert.deepEqual(status, initial);
	fx.project(status, [{ ...assessment, evidence: ["https://example.com/paper"] }]);
	const entry = status.plans["01-01"] as Record<string, unknown>;
	assert.match(JSON.stringify(entry.assessment), /"fetched":false,"verified":false/);
});

test("assessment readiness requires fresh versioned criterion evidence and keeps legacy advisory", (t) => {
	const fx = fixture(t);
	const status = structuredClone(initial);
	const options = { phase: "01", timestamp, planText, phaseDir: fx.phaseDir, meta };
	assert.deepEqual(assessmentCriteria("01-01", options), ["C2", "C1"]);
	const evidence = ["work/converge.txt"];
	const criteria = ["C2", "C1"].map((criterion_id) => ({ criterion_id, status: "pass", evidence }));
	fx.project(status, [{ ...assessment, criteria }]);
	const entry = status.plans["01-01"];
	assert.deepEqual(fx.readiness(entry), {
		ready: true,
		state: "final_pass",
		needsRecheck: false,
		evidenceVersionState: "current",
		details: [],
	});
	writeFileSync(join(fx.phaseDir, "work/converge.txt"), "edited after assessment");
	assert.equal(fx.readiness(entry).state, "evidence_stale");
	assert.equal(fx.readiness(entry).needsRecheck, true);
	const readyLegacy = fx.readiness({ assessment: { status: "pass", evidence } });
	assert.equal(readyLegacy.state, "legacy_needs_recheck");
	assert.equal(readyLegacy.needsRecheck, true);
	fx.project(status, [
		{
			...assessment,
			criteria: criteria.map((item) => ({ ...item, evidence: ["https://example.com/paper"] })),
		},
	]);
	assert.equal(fx.readiness(status.plans["01-01"]).state, "criteria_unmet");
});
