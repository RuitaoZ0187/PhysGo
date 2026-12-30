import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { withReadRoots, withWriteAccess } from "../../features/workflow/src/engine/files.ts";
import { createOwnerSession } from "../../features/workflow/src/host/owner-exec.ts";
import { previewInit } from "../../features/workflow/src/host/owner-init.ts";
import { createRuntimeHost } from "../src/host.ts";
import { makeFixture, optionalFeatures, snapshotTree } from "./fixtures/workflow-terminal.ts";

const init = { op: "project_init", dir: "mesh", name: "合成网格", mode: "standard" };
function fixture(t: TestContext) {
	const f = makeFixture(t);
	renameSync(f.projectRoot, join(f.cwd, "other"));
	const base = join(f.cwd, "PhysGo");
	mkdirSync(join(base, "phases"), { recursive: true });
	writeFileSync(
		join(base, "state.json"),
		JSON.stringify({
			_version: 1,
			project_reference: { project_name: "Parent" },
			position: {},
			intermediate_results: [],
			open_questions: [],
			pending_todos: [],
			decisions: [],
			continuation: {},
			convention_lock: {},
		}),
	);
	writeFileSync(join(base, "CONTEXT.md"), "parent");
	const session = createOwnerSession();
	const allow = (path: string) => path === f.cwd || path.startsWith(`${f.cwd}/`);
	const preview = (overrides: Record<string, unknown> = {}, signal?: AbortSignal) =>
		previewInit(session, f.cwd, { ...init, ...overrides }, allow, signal);
	const publish = (p: Awaited<ReturnType<typeof preview>>, current = () => true) =>
		withWriteAccess(
			{
				projectRoot: f.cwd,
				onlyProjectInit: { target: p.target, staging: p.staging },
				assertActive: () => {},
				unchanged: p.recheck,
				digest: p.digest,
				sessionId: "test",
				toolCallId: "initialization",
			},
			() => p.publish(current),
		);
	return { ...f, base, allow, preview, publish };
}
test("project_init uses the original skeleton and local Git defaults and verifies the entire approved tree", async (t) => {
	const f = fixture(t);
	await withReadRoots([f.cwd], async () => {
		const before = snapshotTree(f.cwd);
		const p = await f.preview();
		assert.deepEqual(snapshotTree(f.cwd), before);
		assert.equal(p.target, join(f.cwd, "mesh"));
		assert.equal(p.recheck(), true);
		assert.equal(p.verify(), false);
		assert.equal(p.result.git.initialized, true);
		assert.throws(() => p.publish(() => true));
		assert.equal(existsSync(p.target), false);
		f.publish(p);
		assert.equal(p.verify(), true);
		assert.equal(p.recheck(), false);
		assert.ok(!existsSync(p.staging));
		for (const name of [
			"PhysGo/ROADMAP.md",
			"PhysGo/project",
			"PhysGo/phases",
			"PhysGo/server-actions",
			"PhysGo/review",
			"PhysGo/reference",
			".gitignore",
			".git/HEAD",
		])
			assert.ok(existsSync(join(p.target, name)), name);
		assert.deepEqual(readdirSync(join(p.target, ".git/refs/heads")), []);
		assert.doesNotMatch(readFileSync(join(p.target, ".git/config"), "utf8"), /\[remote/);
		assert.equal(
			JSON.parse(readFileSync(join(p.target, "PhysGo/state.json"), "utf8")).project_reference.project_name,
			init.name,
		);
		await assert.rejects(f.preview());
		writeFileSync(join(p.target, "PhysGo/PROJECT.md"), "edited");
		assert.equal(p.verify(), false);
	});
});
test("project_init respects ancestor repositories without borrowing their configuration, and explicit git:false", async (t) => {
	const f = fixture(t);
	for (const d of [".git/objects", ".git/refs", "studies"]) mkdirSync(join(f.cwd, d), { recursive: true });
	writeFileSync(join(f.cwd, ".git/HEAD"), "ref: refs/heads/main\n");
	writeFileSync(join(f.cwd, ".git/config"), "[core]\n  bare = false\n");
	const old = snapshotTree(join(f.cwd, ".git"));
	await withReadRoots([f.cwd], async () => {
		const p = await f.preview({ dir: "studies/check", mode: "free" });
		assert.equal(p.result.git.reason, "ancestor");
		f.publish(p);
		assert.ok(p.verify());
		assert.ok(existsSync(join(p.target, ".gitignore")));
		assert.ok(!existsSync(join(p.target, ".git")));
		assert.ok(!existsSync(join(p.target, "PhysGo/ROADMAP.md")));
		await assert.rejects(f.preview({ git: false }));
	});
	assert.deepEqual(snapshotTree(join(f.cwd, ".git")), old);
});
test("project_init rejects unsafe, ambiguous, occupied and raced destinations with no replacement", async (t) => {
	const f = fixture(t);
	mkdirSync(join(f.cwd, "empty"));
	symlinkSync(f.hostOptions.tmpDir, join(f.cwd, "link"));
	await withReadRoots([f.cwd], async () => {
		const before = snapshotTree(f.cwd);
		for (const dir of [
			".",
			"..",
			"../sibling",
			"a/../../sibling",
			"/outside",
			"~",
			"a\\b",
			".git/a",
			"PhysGo",
			"PhysGo/nested",
			"state/x",
			"other/state/mesh",
			"empty",
			"link",
			"link/child",
			"missing/child",
			"empty//child",
			"mesh\nother",
			".nested",
		])
			await assert.rejects(f.preview({ dir }), dir);
		for (const input of [{ name: "bad\nname" }, { git: "false" }, { mode: "unknown" }, { force: true }])
			await assert.rejects(f.preview(input));
		assert.deepEqual(snapshotTree(f.cwd), before);
		const p = await f.preview({});
		mkdirSync(p.target);
		assert.equal(p.recheck(), false);
		assert.throws(() => f.publish(p));
		assert.deepEqual(readdirSync(p.target), []);
		const q = await f.preview({ dir: "empty/study" });
		renameSync(join(f.cwd, "empty"), join(f.cwd, "replaced"));
		mkdirSync(join(f.cwd, "empty"));
		assert.equal(q.recheck(), false);
		assert.throws(() => f.publish(q));
		const stop = new AbortController();
		const r = await f.preview({ dir: "revoked" }, stop.signal);
		stop.abort();
		assert.equal(r.recheck(), false);
		assert.throws(() => f.publish(r));
		assert.ok(!existsSync(r.target));
	});
});
test("project_init host requires both gates and preserves the parent before and after a new project", async (t) => {
	const f = fixture(t);
	const hostConfig = { schemaVersion: 3, connectors: { git: { enabled: true } } };
	writeFileSync(join(f.hostOptions.agentDir, "workflow.json"), JSON.stringify(hostConfig));
	let permission = false,
		confirmation = false;
	const gates: string[] = [];
	const host = await createRuntimeHost({
		...f.hostOptions,
		...optionalFeatures,
		workflow: "local",
		productTools: true,
		combined: true,
		approvalPort: {
			async requestApproval(r) {
				gates.push("permission");
				return { requestId: r.requestId, status: permission ? "approved" : "denied" };
			},
		},
		decisionPort: {
			async request(r) {
				gates.push("confirm");
				assert.match(r.body ?? "", /mesh/);
				return { requestId: r.requestId, action: confirmation ? "approve" : "deny" };
			},
		},
	});
	t.after(() => host.dispose());
	const apply = () => host.runtime.executeTool("workflow_apply", init);
	const before = snapshotTree(f.cwd);
	assert.equal((await apply()).isError, true);
	assert.deepEqual(gates.splice(0), ["permission"]);
	permission = true;
	const denied = await apply();
	assert.equal(denied.isError, true);
	assert.deepEqual(gates.splice(0), ["permission", "confirm"], JSON.stringify(denied.details));
	assert.deepEqual(snapshotTree(f.cwd), before);
	confirmation = true;
	const result = await apply();
	assert.ok(!result.isError, JSON.stringify(result.details));
	assert.deepEqual(gates.splice(0), ["permission", "confirm"]);
	assert.ok(existsSync(join(f.cwd, init.dir, "PhysGo/state.json")));
	assert.ok(existsSync(join(f.cwd, init.dir, ".git/HEAD")));
	assert.equal(readFileSync(join(f.base, "CONTEXT.md"), "utf8"), "parent");
	const published = snapshotTree(f.cwd);
	assert.equal((await apply()).isError, true);
	assert.deepEqual(snapshotTree(f.cwd), published);
});

test("project_init resists a competing empty directory and a concurrent Git root", async (t) => {
	const f = fixture(t);
	await withReadRoots([f.cwd], async () => {
		const p = await f.preview({});
		assert.throws(() =>
			f.publish(p, () => {
				if (existsSync(join(p.staging, "PhysGo/state.json")) && !existsSync(p.target)) mkdirSync(p.target);
				return true;
			}),
		);
		assert.deepEqual(readdirSync(p.target), []);
		assert.equal(p.verify(), false);
		const q = await f.preview({ dir: "nested" });
		mkdirSync(join(f.cwd, ".git"));
		assert.equal(q.recheck(), false);
		assert.throws(() => f.publish(q));
		assert.ok(!existsSync(q.target));
	});
});

test("project_init respects disabled Git configuration and accepts an explicitly Git-free project", async (t) => {
	const f = fixture(t);
	writeFileSync(
		join(f.hostOptions.agentDir, "workflow.json"),
		JSON.stringify({ schemaVersion: 3, connectors: { git: { enabled: false } } }),
	);
	let approvals = 0;
	const host = await createRuntimeHost({
		...f.hostOptions,
		...optionalFeatures,
		workflow: "local",
		productTools: true,
		combined: true,
		approvalPort: {
			async requestApproval(r) {
				return { requestId: r.requestId, status: "approved" };
			},
		},
		decisionPort: {
			async request(r) {
				approvals++;
				return { requestId: r.requestId, action: "approve" };
			},
		},
	});
	t.after(() => host.dispose());
	const before = snapshotTree(f.cwd);
	const refused = await host.runtime.executeTool("workflow_apply", init);
	assert.equal(refused.isError, true, JSON.stringify(refused.details));
	assert.equal(approvals, 0);
	assert.deepEqual(snapshotTree(f.cwd), before);
	const accepted = await host.runtime.executeTool("workflow_apply", { ...init, git: false });
	assert.equal(accepted.isError, true);
	assert.equal(approvals, 0);
	assert.deepEqual(snapshotTree(f.cwd), before);
});
