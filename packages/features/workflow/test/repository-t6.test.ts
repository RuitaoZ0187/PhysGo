import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { SessionBranchEntry as Entry } from "@physgo/contracts";
import { withReadRoots } from "../src/engine/files.ts";
import { repositoryT6 } from "../src/host/repository-t6.ts";

const user: Entry = {
	id: "test-a",
	parentId: null,
	type: "message",
	message: { role: "user", content: "private-marker require 237.991" },
};
const current: Entry = {
	id: "current",
	parentId: user.id,
	type: "message",
	message: {
		role: "assistant",
		content: [{ type: "toolCall", name: "workflow_apply", id: "applying", arguments: {} }],
	},
};
const expected = [{ file: "CONTEXT.md", before: "before", after: "approved" }];
const permit = () => true;
function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "t6-synthetic-"));
	const workspace = join(root, "project");
	const base = join(workspace, "PhysGo");
	mkdirSync(join(base, "phases", "01-test"), { recursive: true });
	writeFileSync(join(base, "CONTEXT.md"), "before");
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return {
		root,
		workspace,
		base,
		scan: (entries: Entry[], opts?: Parameters<typeof repositoryT6>[2]) =>
			withReadRoots([workspace], () => repositoryT6(workspace, entries, { allowRoot: permit, ...opts })),
	};
}
function dispositions(r: ReturnType<typeof repositoryT6>) {
	return r.t6Candidates.candidates.map(({ key }) => ({ key, status: "accepted" }));
}
function tool(name: string, path: string): Entry[] {
	return [
		{
			id: "invoke",
			parentId: null,
			type: "message",
			message: { role: "assistant", content: [{ type: "toolCall", name, id: "c", arguments: { path } }] },
		},
		{
			id: "reply",
			parentId: "invoke",
			type: "message",
			message: { role: "toolResult", toolCallId: "c", toolName: name, content: "private-marker" },
		},
	];
}
test("T6 advisory, approval and post-save readback remain distinct", (t) => {
	const { scan, base } = fixture(t);
	const read = scan([user]);
	assert.equal(read.precheckOk, false);
	assert.equal(read.complete, false);
	assert.equal(read.candidateCounts.userMessages, 1);
	assert.equal(read.candidateCounts.keyNumbers, 1);
	assert.match(JSON.stringify(read), /readback-not-performed/);
	assert.doesNotMatch(JSON.stringify(read), /private-marker|237\.991|test-a/);
	const opts = { t6: { dispositions: dispositions(read) }, ignoreToolCallId: "applying" };
	const preview = scan([user, current], opts);
	assert.equal(preview.precheckOk, true);
	assert.equal(preview.complete, false);
	assert.equal(scan([user, current], { ...opts, expected }).complete, false);
	writeFileSync(join(base, "CONTEXT.md"), "approved");
	const post = scan(
		[user, current, { id: "approval", type: "custom", customType: "permission", parentId: "current" }],
		{ ...opts, expected },
	);
	assert.equal(post.complete, true);
	assert.equal(post.closureAllowed, true);
	assert.equal(post.digest, preview.digest);
	assert.equal(scan([user, current], { ...opts, expected: [] }).complete, false);
	assert.equal(
		scan([user, current], { ...opts, expected: [{ file: "CONTEXT.md", before: "approved", after: "approved" }] })
			.complete,
		false,
	);
	const changed = scan([{ ...user, message: { role: "user", content: "changed" } }], opts);
	assert.notEqual(changed.digest, preview.digest);
	assert.equal(changed.precheckOk, false);
});
test("T6 rejects forged dispositions, malformed attestations and invented readback", (t) => {
	const { scan } = fixture(t);
	const ds = dispositions(scan([user]));
	const d = ds[0]!;
	for (const t6 of [
		{ dispositions: [] },
		{ dispositions: [...ds, d] },
		{ dispositions: [...ds, { key: "unknown", status: "accepted" }] },
		{ dispositions: ds.map((v) => ({ ...v, status: "irrelevant-with-reason" })) },
		{ dispositions: ds.map((v) => ({ ...v, status: "unresolved" })) },
		{ dispositions: ds, readback: { ok: true } },
		{ dispositions: ds, attestations: { bogus: "ok" } },
		{ dispositions: ds, attestations: { indirectWritesReviewed: true } },
	]) {
		assert.equal(scan([user], { t6 }).precheckOk, false);
	}
	assert.equal(
		scan([user], {
			t6: { dispositions: ds.map((v) => ({ ...v, status: "irrelevant-with-reason", reason: "duplicate" })) },
		}).precheckOk,
		true,
	);
});
test("A disposition cannot mask unverifiable paths, links, missing permissions or files", (t) => {
	const { scan, base, root } = fixture(t);
	writeFileSync(join(base, "note.txt"), "ok");
	writeFileSync(join(root, "outside.txt"), "private");
	symlinkSync(join(root, "outside.txt"), join(base, "sym.txt"));
	linkSync(join(root, "outside.txt"), join(base, "hard.txt"));
	for (const path of [
		"../outside.txt",
		"PhysGo/.env",
		"PhysGo/auth.json",
		"PhysGo/sym.txt",
		"PhysGo/hard.txt",
		"PhysGo/absent.txt",
		"PhysGo/note.txt",
	]) {
		const entries = tool("write", path);
		const t6 = { dispositions: dispositions(scan(entries)), attestations: { "permission-missing": "claimed" } };
		const result = scan(entries, { t6 });
		assert.equal(result.precheckOk, path === "PhysGo/note.txt", path);
		assert.doesNotMatch(JSON.stringify(result), /private|outside|note\.txt/);
		assert.equal(scan(entries, { t6, allowRoot: () => false }).precheckOk, false);
	}
});
test("Only an indirect write coverage gap is reviewable, never orphan results or truncated scans", (t) => {
	const { scan } = fixture(t);
	const entries = tool("bash", "unused");
	const ds = dispositions(scan(entries));
	assert.equal(scan(entries, { t6: { dispositions: ds } }).precheckOk, false);
	const t6 = { dispositions: ds, attestations: { indirectWritesReviewed: "output inspected" } };
	assert.equal(scan(entries, { t6 }).precheckOk, true);
	for (const bad of [
		[entries[0]!],
		[entries[1]!],
		[...entries, entries[1]!],
		[{ ...user, message: { role: "user", content: "1 ".repeat(41) } }],
		[{ ...user, parentId: "missing" }],
	]) {
		const r = scan(bad, { t6: { ...t6, dispositions: dispositions(scan(bad)) } });
		assert.equal(r.precheckOk, false);
	}
});
test("Finalize requires every authorized target to match exact disk bytes inside the hosted read scope", (t) => {
	const { scan, base, workspace } = fixture(t);
	const t6 = { dispositions: dispositions(scan([user])) };
	const edits = ["CONTEXT.md", "STATE.md", "state.json", "phases/01-test/.physgo-status.json"].map((file) => ({
		file,
		before: "before",
		after: file.endsWith(".json") ? "{}" : "approved",
	}));
	for (const { file, after } of edits) writeFileSync(join(base, file), after);
	assert.equal(scan([user], { t6, expected: edits }).complete, true);
	assert.equal(repositoryT6(workspace, [user], { t6, expected: edits }).complete, false);
	writeFileSync(join(base, "STATE.md"), "approved but changed");
	assert.equal(scan([user], { t6, expected: edits }).complete, false);
	for (const file of ["../outside.txt", ".env", "auth.json", "phases/../auth.json", "phases/01-test/01-PLAN.md"]) {
		assert.equal(scan([user], { t6, expected: [{ file, before: "before", after: "approved" }] }).complete, false);
	}
});

test("T6 skips derived summaries and never trusts a mismatched or duplicate current call", (t) => {
	const { scan } = fixture(t);
	const branch: Entry[] = [
		user,
		{ id: "summary", type: "compaction", parentId: user.id, firstKeptEntryId: user.id },
		{ id: "card", type: "custom", customType: "compaction_card", parentId: "summary" },
	];
	const summary = scan(branch);
	assert.equal(summary.t6Candidates.candidateCount, 2);
	assert.equal(summary.t6Candidates.complete, false);
	assert.deepEqual(summary.t6Candidates.candidates, scan([user]).t6Candidates.candidates);
	const call = tool("write", "PhysGo/CONTEXT.md")[0]!;
	assert.equal(scan([call], { ignoreToolCallId: "c" }).precheckOk, false);
	const duplicate = scan([user, current, { ...current, id: "other", parentId: current.id }], {
		ignoreToolCallId: "applying",
		t6: { dispositions: dispositions(summary) },
	});
	assert.equal(duplicate.precheckOk, false);
});
test("Projected delivery changes invalidate dispositions and unavailable content cannot become evidence", (t) => {
	const { scan } = fixture(t);
	const evidence: Entry = {
		id: "custom",
		type: "custom",
		parentId: null,
		customType: "artifact",
		data: { note: "private-marker" },
	};
	const t6 = { dispositions: dispositions(scan([evidence])) };
	assert.equal(scan([evidence], { t6 }).precheckOk, true);
	assert.equal(scan([{ ...evidence, data: { note: "different" } }], { t6 }).precheckOk, false);
	assert.equal(scan([{ ...user, message: { role: "user" } }]).precheckOk, false);
});
