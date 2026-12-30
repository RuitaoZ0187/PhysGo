import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { withReadRoots } from "../../features/workflow/src/engine/files.ts";
import { closePayloadHash } from "../../features/workflow/src/host/repository-scope.ts";
import { buildSnapshot, snapshotDigest, snapshotId } from "../../features/workflow/src/host/repository-snapshot.ts";

const payload = { summary_title: "Mesh", summary_md: "验证\n", entry: "OK" };
const now = "2027-01-04T12:30:40+08:00";
const include = ["docs/note.md", "PhysGo/PROJECT.md", "docs/note.md"];
function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "snapshot-"));
	t.after(() => rmSync(root, { force: true, recursive: true }));
	const base = join(root, "PhysGo"),
		phase = join(base, "phases", "01-demo");
	mkdirSync(phase, { recursive: true });
	mkdirSync(join(root, "work"));
	mkdirSync(join(root, "docs"));
	for (const [name, data] of Object.entries({
		"PhysGo/PROJECT.md": "- mode: standard\n",
		"PhysGo/state.json": "{}",
		"PhysGo/STATE.md": "state",
		"PhysGo/CONTEXT.md": "ctx",
		"PhysGo/ROADMAP.md": "map",
		"PhysGo/phases/01-demo/01-PLAN.md":
			"# Phase 01\n> primary_type: computation\n## Plans\n### 01-01 Mesh  \n**大目标**：mesh\n**小目标（验证点）**：refine\n**工作路径**：work/\n**方法指引**：test\n**完成标准**：\n- C1: compare\n\n",
		"PhysGo/phases/01-demo/.physgo-phase.json":
			'{"schema_version":1,"primary_type":"computation","subtypes":[],"phase_id":"p-145623ab"}',
		"PhysGo/phases/01-demo/01-DISCUSSION-2026.md": "thin",
		"work/mesh.txt": "test\r\n",
		"docs/note.md": "附录",
		"PhysGo/phases/01-demo/.physgo-status.json": JSON.stringify({
			schema_version: 1,
			phase_acceptance: {},
			session: {},
			plans: {
				"01-01": {
					assessment: {
						status: "pass",
						updated_at: "test",
						evidence: ["work/mesh.txt#test", "obs:scaled"],
						criteria: [{ criterion_id: "C1", evidence: ["work/mesh.txt#test", "https://example.org/page"] }],
						evidence_versions: {
							evidence: [
								{ entry: "work/mesh.txt#test", kind: "file", path: "work/mesh.txt" },
								{ entry: "obs:scaled", kind: "observation" },
							],
						},
					},
				},
			},
		}),
	})) {
		writeFileSync(join(root, name), data);
		chmodSync(join(root, name), 0o644);
	}
	return { root, base, phase, args: [base, "01", "01-01", payload] as const };
}

test("Frozen manifest and bytes match 1.1.0 with duplicate criterion evidence and optional includes", (t) => {
	const { root, base, args } = fixture(t);
	withReadRoots([root], () => {
		const { manifest, files } = buildSnapshot(...args, include, now);
		assert.equal(snapshotId(manifest), "rs-d175e0ba4c0791bf");
		assert.equal(manifest.snapshot_id, snapshotId(manifest));
		assert.equal(snapshotDigest(manifest), "98c4b368369eb47e14da40388a117aa77bad5b6ba2cb372f5cc1d421fd9cc5cd");
		assert.equal(manifest.snapshot_sha256, snapshotDigest(manifest));
		assert.equal(
			createHash("sha256")
				.update(files.get("manifest.json") ?? "")
				.digest("hex"),
			"aa444419dd97ae99769ee78ce54afe3ef30f6290ebe322a4af7b49a44d04700f",
		);
		assert.equal(files.size, 11);
		assert.deepEqual(files.get("frozen/close.json"), Buffer.from(JSON.stringify(payload)));
		assert.deepEqual(files.get("frozen/evidence/0-837ccb607e31/mesh.txt"), Buffer.from("test\r\n"));
		assert.equal(files.get("status.json")?.toString(), '{"status":"active"}\n');
		assert.equal(files.get("frozen/scope/docs/note.md")?.toString(), "附录");
		assert.equal(existsSync(join(base, ".physgo-review-snapshots")), false);
		const later = buildSnapshot(...args, ["docs/note.md"], now.replace("12:30", "12:31"));
		assert.equal(later.manifest.snapshot_id, manifest.snapshot_id);
		assert.notEqual(later.manifest.snapshot_sha256, manifest.snapshot_sha256);
		writeFileSync(join(root, "work/mesh.txt"), "changed");
		assert.notEqual(buildSnapshot(...args, include, now).manifest.snapshot_id, manifest.snapshot_id);
		assert.equal(files.get("frozen/evidence/0-837ccb607e31/mesh.txt")?.toString(), "test\r\n");
	});
});
test("Snapshot rejects denied paths, unsafe includes and indirect evidence", (t) => {
	const { root, base, args } = fixture(t);
	writeFileSync(join(root, "docs", "credentials.json"), "{}");
	symlinkSync(join(root, "docs/note.md"), join(root, "docs/link.md"));
	assert.throws(() => buildSnapshot(...args, [], now));
	withReadRoots([base], () => assert.throws(() => buildSnapshot(...args, include, now)));
	withReadRoots([root], () => {
		for (const rel of [
			"docs/link.md",
			"docs/credentials.json",
			"docs/../docs/note.md",
			"PhysGo/phases/01-demo/.physgo-status.json",
			"docs",
			"/docs/note.md",
			"../escape",
		]) {
			assert.throws(() => buildSnapshot(...args, [rel], now), rel);
		}
		for (const name of ["work", "docs"])
			assert.throws(() => buildSnapshot(...args, include, now, (dir) => dir !== join(root, name)));
	});
});

test("Unassessed plans may be frozen without inventing evidence, and close binds only authorized extra members", (t) => {
	const { root, base, phase, args } = fixture(t);
	rmSync(join(phase, ".physgo-status.json"));
	writeFileSync(join(phase, "01-DISCUSSION.md"), "discussion");
	writeFileSync(join(base, "SERVERS.md"), "catalog");
	withReadRoots([root], () => {
		const { manifest, files } = buildSnapshot(...args, include, now);
		assert.deepEqual(manifest.evidence_manifest, { entries: [], schema: "physgo-review-evidence-manifest-v1" });
		assert.deepEqual(manifest.evidence_versions, {});
		assert.deepEqual(manifest.optional_presence, {
			"PhysGo/OVERLEAF.md": false,
			"PhysGo/SERVERS.md": true,
			"PhysGo/phases/01-demo/01-DISCUSSION.md": true,
		});
		assert.equal(files.has("frozen/scope/PhysGo/phases/01-demo/01-DISCUSSION-2026.md"), false);
		const fields = { summaryTitle: "Mesh", summaryMd: "验证\n", scope: ["docs/note.md"] };
		const params = [base, "01", "01-01", fields] as const;
		assert.throws(() => closePayloadHash(...params));
		const options = { includedMembers: fields.scope };
		const first = closePayloadHash(...params, options);
		writeFileSync(join(root, "docs/note.md"), "revision");
		assert.notEqual(first, closePayloadHash(...params, options));
		assert.throws(() => closePayloadHash(...params, { ...options, allowRoot: (dir) => dir !== join(root, "docs") }));
	});
});
test("Snapshot rejects credential-bearing locators and unrelated version metadata before publication", (t) => {
	const { root, args, phase } = fixture(t);
	withReadRoots([root], () => {
		for (const assessment of [
			{ evidence: ["https://example.org/page?access_token=test"] },
			{ evidence: ["obs:authorization: dummy"] },
			{
				evidence: ["work/mesh.txt"],
				evidence_versions: {
					evidence: [{ entry: "work/mesh.txt", kind: "file", path: "work/mesh.txt", extra: "sensitive" }],
				},
			},
			{
				evidence: ["obs:measured"],
				evidence_versions: { criteria: { C1: [{ entry: "unused", kind: "file", path: "../other" }] } },
			},
		]) {
			writeFileSync(join(phase, ".physgo-status.json"), JSON.stringify({ plans: { "01-01": { assessment } } }));
			assert.throws(() => buildSnapshot(...args, [], now));
		}
	});
});
