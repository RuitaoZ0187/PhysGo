import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { withReadRoots } from "../../features/workflow/src/engine/files.ts";
import { checkAlignment, projectPhaseAcceptance } from "../../features/workflow/src/host/repository-alignment.ts";
import { projectAssessments } from "../../features/workflow/src/host/repository-assessment.ts";

const phase = "01";
const plan = "01-01";
const stamp = "2026-12-27T10:15:03+00:00";
const phasePath = "phases/01-synthetic";
const contextPath = `${phasePath}/01-CONTEXT.md`;
const summaryPath = `${phasePath}/01-SUMMARY.md`;
const planText =
	"> primary_type: computation\n### 01-01 Mesh\n大目标：limit\n小目标：refine\n工作路径：work/\n方法：grid\n完成标准：\n- C1: compare\n";
const summaryBody = "## 01-01 Mesh\n结果: convergence\n证据: measured\n验证: checked\n限制: synthetic\n";
const phaseContext = "### 01-01 Mesh\n<!-- phy-promotion: 01-01:316be744b4f5 -->\n";
const projectContext = "# Synthetic context\n\n## Phase 01 Mesh\n\n### 01-01 Mesh\n";
const meta = { schema_version: 1, primary_type: "computation", subtypes: [] };
const evidence = [`PhysGo/${phasePath}/work/mesh.md`];

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "repository-alignment-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const base = join(root, "PhysGo");
	const phaseDir = join(base, phasePath);
	mkdirSync(join(phaseDir, "work"), { recursive: true });
	const write = (path: string, value: string) => writeFileSync(join(base, path), value);
	write(`${phasePath}/.physgo-phase.json`, JSON.stringify(meta));
	write(`${phasePath}/01-PLAN.md`, planText);
	write(`${phasePath}/work/mesh.md`, "Measured convergence\n");
	const status = {
		schema_version: 1,
		plans: { [plan]: { acceptance: { accepted_by_user: true, accepted_at: stamp } } },
		phase_acceptance: { accepted_by_user: false, accepted_at: null },
		session: { revision: 4, last_saved_revision: 2, dirty: true, unknown: "keep" },
		unknown: { nested: "keep" },
	};
	const read = <T>(fn: () => T) => withReadRoots([root], fn);
	read(() =>
		projectAssessments(
			status,
			[
				{
					plan,
					status: "pass",
					source: "mechanical",
					evidence,
					criteria: [{ criterion_id: "C1", status: "pass", evidence }],
				},
			],
			{ phase, timestamp: stamp, phaseDir, planText, meta },
		),
	);
	// A recorded acceptance survives assessment projection, but the actual close owns the new acceptance.
	Object.assign(status.plans[plan], { acceptance: { accepted_by_user: true, accepted_at: stamp } });
	const planHash = createHash("sha256").update(planText.split("\n").slice(1).join("\n").trimEnd()).digest("hex");
	const summary = `${summaryBody}> phy-plan-section-hash: ${planHash}\n`;
	const overlay = new Map([
		["CONTEXT.md", projectContext],
		[contextPath, phaseContext],
		[summaryPath, summary],
	]);
	const persist = () => {
		for (const [path, text] of overlay) write(path, text);
	};
	const check = (updates?: ReadonlyMap<string, string>) => read(() => checkAlignment(base, phase, status, updates));
	const project = (accepted: boolean, updates?: ReadonlyMap<string, string>) =>
		read(() => projectPhaseAcceptance(base, phase, status, accepted, stamp, updates));
	return { root, base, overlay, write, status, read, check, project, persist };
}

test("phase acceptance checks plan closure through a trusted overlay and projects an independent revised state", (t) => {
	const f = fixture(t);
	const before = structuredClone(f.status);
	assert.throws(() => f.project(true), { code: "content_not_closed" });
	const alignment = f.check(f.overlay);
	assert.equal(alignment.status, "aligned", JSON.stringify(alignment));
	assert.deepEqual(alignment.findings, []);
	const projected = f.project(true, f.overlay);
	assert.deepEqual(projected, {
		...before,
		phase_acceptance: { accepted_by_user: true, accepted_at: stamp },
		session: { ...before.session, revision: before.session.revision + 1 },
	});
	assert.notEqual(projected.plans, f.status.plans);
	assert.deepEqual(f.status, before);
	assert.throws(() => readFileSync(join(f.base, summaryPath)), { code: "ENOENT" });
	f.persist();
	assert.deepEqual(f.check(), alignment);
});

test("phase acceptance rejects stale plan acceptance, changed evidence, bad summary, and ghost keys", (t) => {
	const f = fixture(t);
	f.persist();
	const acceptance = f.status.plans[plan].acceptance;
	Object.assign(acceptance, { stale: true });
	assert.throws(() => f.project(true), { code: "plans_unaccepted" });
	Object.assign(acceptance, { stale: false });
	assert.throws(() => f.project(true, new Map([[summaryPath, summaryBody]])), { code: "content_not_closed" });
	assert.throws(() => f.project(true, new Map([[summaryPath, `${f.overlay.get(summaryPath)}## 01-02 Ghost\n`]])), {
		code: "phase_sets_mismatch",
	});
	f.write(`${phasePath}/work/mesh.md`, "changed evidence\n");
	const alignment = f.check();
	assert.equal(alignment.status, "divergent");
	assert.match(JSON.stringify(alignment.findings), /evidence_binding/);
	assert.throws(() => f.project(true), { code: "content_not_closed" });
});

test("withdrawal preserves plan acceptance and all unrelated state without requiring closure", (t) => {
	const f = fixture(t);
	Object.assign(f.status.phase_acceptance, { accepted_by_user: true, accepted_at: stamp, stale: true });
	assert.deepEqual(f.project(false), {
		...f.status,
		phase_acceptance: { accepted_by_user: false, accepted_at: null },
		session: { ...f.status.session, revision: f.status.session.revision + 1 },
	});
	assert.equal(f.status.phase_acceptance.accepted_by_user, true);
	Object.assign(f.status, { archived: true });
	assert.equal(f.check().archived, true);
	assert.throws(() => f.project(false), /archived/i);
});

test("an overlay cannot hide a linked phase document or supply unrelated project content", (t) => {
	const f = fixture(t);
	f.persist();
	const source = join(f.root, "unrelated.md");
	writeFileSync(source, f.overlay.get(summaryPath) ?? "");
	const target = join(f.base, summaryPath);
	unlinkSync(target);
	symlinkSync(source, target);
	assert.throws(() => f.project(true, f.overlay));
	assert.throws(() => f.project(true, new Map([["../CONTEXT.md", projectContext]])));
});

test("historical project headings report while code and comments cannot close a plan", (t) => {
	const f = fixture(t);
	f.persist();
	const migrated = new Map([["CONTEXT.md", `${projectContext}### 01-07 migrated\n`]]);
	const alignment = f.check(migrated);
	assert.equal(alignment.status, "aligned");
	assert.match(JSON.stringify(alignment.findings), /undeclared_plan_sections.*report/);
	assert.doesNotThrow(() => f.project(true, migrated));
	for (const text of [
		"## Phase 01 Mesh\n<!-- placeholder 01-01 -->\n",
		"## Phase 01 Mesh\n~~~md\n### 01-01 sample\n~~~\n",
	]) {
		assert.throws(() => f.project(true, new Map([["CONTEXT.md", text]])), { code: "content_not_closed" });
	}
});
