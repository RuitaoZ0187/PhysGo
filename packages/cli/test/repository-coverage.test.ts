import assert from "node:assert/strict";
import {
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { withReadRoots } from "../../features/workflow/src/engine/files.ts";
import { loadSnapshot, validateCoverage } from "../../features/workflow/src/host/repository-coverage.ts";
import { buildSnapshot, snapshotDigest } from "../../features/workflow/src/host/repository-snapshot.ts";

const payload = { summary_title: "Conclusion", summary_md: "Mesh converges.\n", entry: "Checked by user" };
const plan =
	"> primary_type: computation\n### 01-01 Mesh\n大目标：limit\n小目标：refine\n工作路径：work/\n方法：grid\n完成标准：\n- C1: compare\n";
const assessment = {
	status: "pass",
	source: "mechanical",
	evidence: ["PhysGo/phases/01-synthetic/work/mesh.md", "obs:convergence recorded"],
	criteria: [{ criterion_id: "C1", evidence: ["PhysGo/phases/01-synthetic/work/mesh.md"], status: "pass" }],
};
function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "repository-coverage-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const base = join(root, "PhysGo");
	const phaseDir = join(base, "phases", "01-synthetic");
	mkdirSync(join(phaseDir, "work"), { recursive: true });
	for (const [name, value] of Object.entries({
		"PROJECT.md": "- mode: standard\n",
		"state.json": "{}",
		"STATE.md": "state",
		"CONTEXT.md": "context",
		"ROADMAP.md": "roadmap",
		"notes.md": "included",
	}))
		writeFileSync(join(base, name), value);
	writeFileSync(join(phaseDir, "01-PLAN.md"), plan);
	writeFileSync(join(phaseDir, "work", "mesh.md"), "# Evidence\n");
	writeFileSync(
		join(phaseDir, ".physgo-phase.json"),
		JSON.stringify({ schema_version: 1, primary_type: "computation", subtypes: [] }),
	);
	const status = { schema_version: 1, plans: { "01-01": { assessment } } };
	writeFileSync(join(phaseDir, ".physgo-status.json"), JSON.stringify(status));
	const read = <T>(fn: () => T) => withReadRoots([root], fn);
	const snapshot = read(() =>
		buildSnapshot(base, "01", "01-01", payload, ["PhysGo/notes.md"], "2026-12-27T10:15:03+00:00"),
	);
	const id = String(snapshot.manifest.snapshot_id);
	const directory = join(base, ".physgo-review-snapshots", id);
	const persist = () => {
		for (const [path, data] of snapshot.files) {
			const file = join(directory, path);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, data);
		}
	};
	const coverage = (options?: Parameters<typeof validateCoverage>[4]) =>
		read(() => validateCoverage(base, "01", "01-01", id, options));
	return { root, base, phaseDir, status, read, snapshot, id, directory, persist, coverage };
}

test("review coverage checks primary and included members, live input, payload and trusted memory preview", (t) => {
	const f = fixture(t);
	assert.equal(f.coverage().ok, false);
	const preview = f.coverage({ previewSnapshot: f.snapshot.manifest, payload });
	assert.equal(preview.ok, true, JSON.stringify(preview));
	f.persist();
	const load = f.read(() => loadSnapshot(f.base, f.id));
	assert.equal(load.status, "active");
	assert.equal(load.snapshot_sha256, f.snapshot.manifest.snapshot_sha256);
	assert.deepEqual(f.coverage({ payload }), preview);
	assert.equal(
		f.coverage({ payload: { ...payload, entry: "Different entry" } }).error_code,
		"review_payload_mismatch",
	);
	assert.equal(
		f.coverage({ overlay: new Map([["CONTEXT.md", "different context"]]) }).error_code,
		"review_snapshot_stale",
	);
	assert.equal(readFileSync(join(f.base, "CONTEXT.md"), "utf8"), "context");

	const altered = structuredClone(f.status);
	altered.plans["01-01"].assessment.evidence.push("obs:alternate measurement");
	assert.equal(f.coverage({ status: altered }).error_code, "review_snapshot_stale");
	writeFileSync(join(f.base, "notes.md"), "changed optional include");
	assert.equal(f.coverage().error_code, "review_snapshot_stale");
});

test("review coverage rejects tampered frozen bytes, links and snapshot lifecycle changes", (t) => {
	const f = fixture(t);
	f.persist();
	const frozenPath = [...f.snapshot.files.keys()].find((p) => p.startsWith("frozen/evidence/"));
	assert.ok(frozenPath);
	const evidence = join(f.directory, frozenPath);
	const real = readFileSync(evidence);
	writeFileSync(evidence, "# Tampered\n");
	assert.equal(f.coverage().ok, false);
	unlinkSync(evidence);
	const external = join(f.root, "same-bytes");
	writeFileSync(external, real);
	symlinkSync(external, evidence);
	assert.equal(f.coverage().ok, false);
	unlinkSync(evidence);
	linkSync(external, evidence);
	assert.equal(f.coverage().ok, false);
	unlinkSync(evidence);
	writeFileSync(evidence, real);
	writeFileSync(join(f.directory, "status.json"), '{"status":"consumed"}\n');
	assert.equal(f.coverage().error_code, "review_snapshot_stale");
});

test("review coverage refuses manifest changes, private or escaping paths, and invalid IDs", (t) => {
	const f = fixture(t);
	f.persist();
	const altered = { ...f.snapshot.manifest, created_at: "2025-06-01T00:00:00Z" };
	writeFileSync(join(f.directory, "manifest.json"), JSON.stringify(altered));
	assert.equal(f.coverage().error_code, "content_review_coverage_required");
	for (const path of ["PhysGo/auth.json", "../outside.md"]) {
		const bad = { ...f.snapshot.manifest, included_members: [path] };
		Object.assign(bad, { snapshot_sha256: snapshotDigest(bad) });
		assert.equal(f.coverage({ previewSnapshot: bad }).ok, false);
	}
	assert.equal(f.read(() => validateCoverage(f.base, "01", "01-01", "../x")).error_code, "review_snapshot_stale");
	assert.equal(f.read(() => validateCoverage(f.base, "01", "01-02", f.id)).ok, false);
});

test("duplicate JSON members cannot restore a consumed snapshot", (t) => {
	const f = fixture(t);
	f.persist();
	writeFileSync(join(f.directory, "status.json"), '{"status":"consumed","statu\\u0073":"active"}\n');
	assert.equal(f.coverage().error_code, "content_review_coverage_required");
});
