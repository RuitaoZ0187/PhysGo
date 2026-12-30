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
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { withReadRoots } from "../src/engine/files.ts";
import {
	assertUnambiguousEvidence,
	contentReviewInputsHash,
	planSectionHash,
	reviewScope,
	reviewScopeDescriptor,
} from "../src/host/repository-scope.ts";

const text =
	"# Phase 01\n> primary_type: computation\n## Plans\n### 01-01 Mesh  \n**大目标**：mesh\n**小目标（验证点）**：refine\n**工作路径**：work/\n**方法指引**：test\n**完成标准**：\n- C1: compare\n\n";
const status = {
	plans: {
		"01-01": {
			assessment: {
				evidence: ["work/mesh.txt#test", "obs:scaled"],
				criteria: [{ criterion_id: "C1", evidence: ["work/mesh.txt", "https://example.org/page"] }],
			},
		},
	},
};
function fixture(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "review-scope-"));
	t.after(() => rmSync(dir, { force: true, recursive: true }));
	const root = join(dir, "project"),
		base = join(root, "PhysGo"),
		phase = join(base, "phases", "01-demo");
	mkdirSync(phase, { recursive: true });
	mkdirSync(join(root, "work"));
	for (const [file, value] of Object.entries({
		"PROJECT.md": "- mode: standard\n",
		"state.json": "{}",
		"STATE.md": "state",
		"CONTEXT.md": "ctx",
		"ROADMAP.md": "map",
	}))
		writeFileSync(join(base, file), value);
	writeFileSync(join(phase, "01-PLAN.md"), text);
	writeFileSync(
		join(phase, ".physgo-phase.json"),
		JSON.stringify({ schema_version: 1, primary_type: "computation", subtypes: [], phase_id: "p-145623ab" }),
	);
	writeFileSync(join(phase, "01-DISCUSSION-2026.md"), "thin");
	writeFileSync(join(root, "work/mesh.txt"), "test\r\n");
	return { args: [base, "01", "01-01"] as const, root, base, dir, phase };
}
// Constants from the 1.1.0 status_ops and review_snapshot Python functions on this synthetic layout.
test("Review descriptor includes discussion indexes; Python inputs hash uses snapshot canonical members", (t) => {
	const { args, root, base } = fixture(t);
	withReadRoots([root], () => {
		assert.equal(planSectionHash(...args), "ca39f5088c2fbd5b50f2809534845d099de33296e59f1bfe461e2a618462c17e");
		assert.equal(
			contentReviewInputsHash(...args),
			"75de5a2d52db083f6cd8f40f2e521dde4485a58a4ab0a4340d109824e60c942a",
		);
		const r = reviewScope(...args, { status });
		assert.equal(r.inputsHash, "b857570d2a50f69b5c8cb53f4bd52bf21540c0b0cbc4bbaffdf452dce4464a12");
		assert.equal(
			r.closePayloadHash({ summaryTitle: "Mesh", summaryMd: "summary\n", entry: "OK", scope: r.scope }),
			"6fdbc234da5241ca708a5874b22e26c59ce459c230c613efc657b50bb39d91c3",
		);
		assert.equal(r.descriptor.write_authority, false);
		assert.equal(r.scope.length, 7);
		assert.equal(r.descriptor.members[4]?.authority, "phase_discussion_index");
		const overlay = new Map([["CONTEXT.md", "ctx2"]]);
		assert.equal(
			contentReviewInputsHash(...args, { status, overlay }),
			"9836f0e4a942130ed181a78c4b8c07f67760f49bcfebf3a0079900a77dffda4d",
		);
		assert.equal(readFileSync(join(base, "CONTEXT.md"), "utf8"), "ctx");
		unlinkSync(join(base, "ROADMAP.md"));
		assert.equal(
			contentReviewInputsHash(...args, { status }),
			"f106f98c72a68f3b76210fe320627f66cb940f58e336766133e1c91471db7bc3",
		);
		assert.throws(() => reviewScope(...args, { status }));
	});
});
test("Scope rejects unsafe, missing, indirect or private evidence, hidden members and repeated paths outside the host", (t) => {
	const { args, root, dir, phase } = fixture(t);
	writeFileSync(join(dir, "outside.txt"), "secret");
	symlinkSync(join(dir, "outside.txt"), join(root, "work/link.txt"));
	linkSync(join(dir, "outside.txt"), join(root, "work/hard.txt"));
	writeFileSync(join(root, "work/auth.json"), "{}");
	assert.throws(() => contentReviewInputsHash(...args));
	withReadRoots([root], () => {
		for (const path of [
			"../outside.txt",
			"work/link.txt",
			"work/hard.txt",
			"work/auth.json",
			"work/missing.txt",
			"obs:todo",
			"work/",
			"url:https://x@y.test",
			"PhysGo/.env",
		]) {
			const bad = { plans: { "01-01": { assessment: { evidence: [path] } } } };
			assert.throws(() => contentReviewInputsHash(...args, { status: bad }), path);
		}
		assert.throws(() => contentReviewInputsHash(...args, { status, allowRoot: () => false }));
		symlinkSync(join(dir, "outside.txt"), join(phase, "01-DISCUSSION.md"));
		assert.throws(() => reviewScopeDescriptor(...args));
	});
});
test("Content hash refuses conflicting file locators and excludes private files even when present", (t) => {
	const { args, root } = fixture(t);
	const evidence = ["work/mesh.txt"];
	const versions = { evidence: [{ entry: evidence[0], kind: "file", path: "PhysGo/phases/01-demo/work/mesh.txt" }] };
	const conflict = { plans: { "01-01": { assessment: { evidence, evidence_versions: versions } } } };
	withReadRoots([root], () => {
		assert.throws(() => contentReviewInputsHash(...args, { status: conflict }));
		for (const file of ["work/models.json", "work/result.env", "work/id_ecdsa", "PhysGo/phases/01-demo/raw.md"]) {
			writeFileSync(join(root, file), "private");
			const status = { plans: { "01-01": { assessment: { evidence: [file] } } } };
			assert.throws(() => contentReviewInputsHash(...args, { status }), file);
		}
	});
});

test("Phase-relative evidence is usable only when it resolves unambiguously", (t) => {
	const { args, root, phase } = fixture(t);
	const scoped = "PhysGo/phases/01-demo/work/mesh.txt";
	const testInput = (entry: string) => ({
		plans: {
			"01-01": {
				assessment: { evidence: [entry], evidence_versions: { evidence: [{ entry, kind: "file", path: scoped }] } },
			},
		},
	});
	mkdirSync(join(phase, "work"));
	writeFileSync(join(phase, "work/mesh.txt"), "phase");
	withReadRoots([root], () => {
		const get = (entry: string) => contentReviewInputsHash(...args, { status: testInput(entry) });
		assert.throws(() => get("work/mesh.txt"));
		const check = () =>
			assertUnambiguousEvidence(args[0], "01", [
				{ evidence: ["obs:test"], criteria: [{ evidence: ["work/mesh.txt#x"] }] },
			]);
		assert.throws(check);
		const explicit = get(scoped);
		unlinkSync(join(root, "work/mesh.txt"));
		assert.equal(explicit, get(scoped));
		check();
		const local = get("work/mesh.txt");
		writeFileSync(join(phase, "work/mesh.txt"), "changed");
		assert.notEqual(get("work/mesh.txt"), local);
	});
});
