import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { type Tool, validateToolArguments } from "@earendil-works/pi-ai";
import { createRuntimeHost } from "../src/host.ts";
import { makeHarnessFixture, optionalFeatures, snapshotTree } from "./fixtures/workflow-terminal.ts";

async function fixture(t: TestContext, enabled = true) {
	const fx = makeHarnessFixture(t);
	const { cwd, agentDir } = fx.hostOptions;
	const base = join(cwd, "PhysGo");
	mkdirSync(join(base, "phases"), { recursive: true });
	writeFileSync(join(base, "CONTEXT.md"), "context");
	writeFileSync(
		join(base, "state.json"),
		JSON.stringify({
			_version: 1,
			project_reference: { project_name: "Test" },
			position: {},
			intermediate_results: [],
			open_questions: [],
			pending_todos: [],
			decisions: [],
			continuation: {},
			convention_lock: {},
		}),
	);
	const configure = (on: boolean) =>
		writeFileSync(
			join(agentDir, "workflow.json"),
			JSON.stringify({ schemaVersion: 3, connectors: { git: { enabled: on } } }),
		);
	configure(enabled);
	const git = (...args: string[]) =>
		execFileSync("/usr/bin/git", args, {
			cwd,
			env: {
				PATH: "/usr/bin:/bin",
				HOME: fx.hostOptions.homeDir,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_ALLOW_PROTOCOL: "",
				GIT_OPTIONAL_LOCKS: "0",
			},
			encoding: "utf8",
		}).trim();
	git("init", "-q", "-b", "test/feature");
	git("config", "user.email", "test@example.invalid");
	git("config", "user.name", "Test Local");
	const trace: string[] = [];
	let decide = () => true;
	const host = await createRuntimeHost({
		...fx.hostOptions,
		...optionalFeatures,
		workflow: "local",
		productTools: true,
		combined: true,
		approvalPort: {
			async requestApproval(req) {
				trace.push("permission");
				return { requestId: req.requestId, status: "approved" };
			},
		},
		decisionPort: {
			async request(req) {
				trace.push(req.body ?? "");
				return { requestId: req.requestId, action: decide() ? "approve" : "deny" };
			},
		},
	});
	t.after(() => host.dispose());
	const commit = (...files: string[]) =>
		host.runtime.executeTool("workflow_apply", { op: "git_commit", files, message: "Record mesh study" });
	return {
		base,
		cwd,
		git,
		commit,
		configure,
		trace,
		decision(fn: () => boolean) {
			decide = fn;
		},
		validate: (args: Parameters<typeof validateToolArguments>[1]["arguments"]) =>
			validateToolArguments(host.runtime.tools.find((t) => t.name === "workflow_apply") as unknown as Tool, {
				type: "toolCall",
				name: "workflow_apply",
				id: "schema",
				arguments: args,
			}),
		capabilities: () =>
			host.runtime.executeTool("workflow_read", { op: "inspect", payload: { target: "capabilities" } }),
		read: (files: string[]) => host.runtime.executeTool("workflow_read", { op: "git_pre_check", files }),
	};
}
test("Local Git publishes the reviewed commit only, retaining other staged work and executable mode", async (t) => {
	const f = await fixture(t);
	const script = join(f.cwd, "solve.sh");
	writeFileSync(script, "echo sample\n");
	chmodSync(script, 0o755);
	writeFileSync(join(f.cwd, "other.md"), "staged");
	f.git("add", "--", "other.md");
	writeFileSync(join(f.cwd, "other.md"), "unstaged");
	const pre = await f.read(["solve.sh"]);
	assert.ok(!pre.isError, JSON.stringify(pre.details));
	assert.match(JSON.stringify(pre.details), /solve\.sh/);
	const before = snapshotTree(f.cwd);
	f.decision(() => false);
	const denied = await f.commit("solve.sh");
	assert.match(JSON.stringify(denied.details), /USER_CANCELLED/);
	assert.deepEqual(snapshotTree(f.cwd), before);
	assert.match(f.trace.at(-1) ?? "", /test\/feature/);
	assert.match(f.trace.at(-1) ?? "", /echo sample/);
	f.decision(() => true);
	const r = await f.commit("solve.sh");
	assert.ok(!r.isError, JSON.stringify(r.details));
	assert.equal(f.git("log", "-1", "--format=%s"), "Record mesh study");
	assert.equal(f.git("ls-tree", "-r", "--name-only", "HEAD"), "solve.sh");
	assert.match(f.git("ls-tree", "HEAD", "solve.sh"), /^100755/);
	assert.equal(f.git("show", ":other.md"), "staged");
	assert.equal(readFileSync(join(f.cwd, "other.md"), "utf8"), "unstaged");
	assert.equal(f.git("diff", "--cached", "--name-only"), "other.md");
	writeFileSync(script, "echo refined\n");
	const next = await f.commit("solve.sh", "PhysGo/CONTEXT.md");
	assert.ok(!next.isError, JSON.stringify(next.details));
	rmSync(script);
	const del = await f.commit("solve.sh");
	assert.ok(!del.isError, JSON.stringify(del.details));
	assert.equal(f.git("rev-list", "--count", "HEAD"), "3");
	assert.equal(f.git("ls-tree", "-r", "--name-only", "HEAD"), "PhysGo/CONTEXT.md");
	f.git("fsck", "--no-dangling");
	assert.equal(f.git("reflog", "-1", "--format=%gs"), "commit: Record mesh study");
	assert.ok(!existsSync(join(f.base, ".save-backups", "pending.json")));
	assert.ok(readdirSync(join(f.base, ".save-backups")).some((n) => n.endsWith(".json")));
	assert.equal(f.git("diff", "--cached", "--name-only"), "other.md");
});
test("Local Git refuses stale review, ambiguous inputs, foreign locks and revoked connector", async (t) => {
	const f = await fixture(t);
	const name = join(f.cwd, "note.md");
	writeFileSync(name, "1");
	f.git("add", "--", "note.md");
	f.git("commit", "-q", "-m", "base");
	const oid = f.git("rev-parse", "HEAD");
	writeFileSync(name, "2");
	for (const path of ["PhysGo", ".git/config", "../note.md", "missing"]) {
		assert.ok((await f.commit(path)).isError);
	}
	f.decision(() => {
		writeFileSync(name, "3");
		return true;
	});
	assert.ok((await f.commit("note.md")).isError);
	assert.equal(readFileSync(name, "utf8"), "3");
	f.decision(() => true);
	const lock = join(f.cwd, ".git", "index.lock");
	writeFileSync(lock, "busy");
	assert.ok((await f.commit("note.md")).isError);
	assert.equal(readFileSync(lock, "utf8"), "busy");
	rmSync(lock);
	f.decision(() => {
		f.configure(false);
		return true;
	});
	assert.ok((await f.commit("note.md")).isError);
	assert.equal(f.git("rev-parse", "HEAD"), oid);
	assert.ok(!existsSync(join(f.base, ".save-backups", "pending.json")));
});
test("Local Git is opt-in", async (t) => {
	const f = await fixture(t, false);
	const before = snapshotTree(f.cwd);
	assert.ok((await f.commit("PhysGo/CONTEXT.md")).isError);
	assert.deepEqual(snapshotTree(f.cwd), before);
});
test("Workflow operation list includes project initialization and only explicitly enabled Git", async (t) => {
	for (const enabled of [true, false]) {
		const f = await fixture(t, enabled);
		const v = await f.capabilities();
		const { apply } = (v.details as { result: { enabled: { ops: { apply: string[] } } } }).result.enabled.ops;
		assert.ok(apply.includes("project_init"));
		for (const mode of ["standard", "free"])
			f.validate({ op: "project_init", dir: "energy-notes", name: "Energy study", mode, git: false });
		for (const mode of ["draft", "final"]) f.validate({ op: "contract_set", path: "file.json", mode });
		assert.throws(() => f.validate({ op: "project_init", mode: "invalid" }));
		if (enabled) f.validate({ op: "git_commit", message: "Energy study", files: ["note.md"] });
		assert.equal(apply.includes("git_commit"), enabled);
		assert.equal(apply.length, new Set(apply).size);
	}
});
