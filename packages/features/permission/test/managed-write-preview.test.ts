import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { FeatureContext, ToolExecutionContext, ToolRegistration } from "@physgo/contracts";
import { createManagedBuiltinToolsFeature } from "../src/managed-tools.ts";
import { createPermissionService } from "../src/service.ts";

function harness(t: TestContext, mode: "ordinary" | "product" | "workflow") {
	// /tmp is writable by default and would invalidate the approved-target test.
	const base = fileURLToPath(new URL("../../../../.tmp/", import.meta.url));
	mkdirSync(base, { recursive: true });
	const root = mkdtempSync(join(base, "managed-write-preview-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const workspace = join(root, "workspace");
	const work = join(workspace, "work");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [work, agentDir, homeDir, tmpDir]) mkdirSync(dir, { recursive: true });
	const permission = createPermissionService({
		workspaceCwd: workspace,
		agentDir,
		homeDir,
		tmpDir,
		env: { HOME: homeDir, TMPDIR: tmpDir },
		probeSandbox: () => ({ ok: true, message: "synthetic" }),
	});
	const tools = new Map<string, ToolRegistration>();
	const options = mode === "workflow" ? { workflowWriteRoot: work } : { strictWorkspace: mode === "product" };
	createManagedBuiltinToolsFeature(permission, options).register({
		tools: {
			register(tool: ToolRegistration) {
				tools.set(tool.name, tool);
				return () => tools.delete(tool.name);
			},
		},
	} as unknown as FeatureContext);
	const context: ToolExecutionContext = {
		toolCallId: "test",
		sessionId: "session",
		cwd: workspace,
		sandbox: { mode: "workspace-write", workspace, writableRoots: permission.snapshot.writableRoots },
	};
	const path = join(work, "example.txt");
	async function run(
		name: "write" | "edit",
		input: Record<string, unknown>,
		approvedTargets?: ToolExecutionContext["approvedTargets"],
	) {
		const tool = tools.get(name);
		assert.ok(tool);
		return tool.execute(approvedTargets ? { ...context, approvedTargets } : context, { path, ...input });
	}
	return { run, path, workspace, root };
}

for (const mode of ["ordinary", "product", "workflow"] as const) {
	test(`${mode} write identifies creation and overwrite without returning content`, async (t) => {
		const { run, path } = harness(t, mode);
		const created = await run("write", { content: "private-before" });
		assert.deepEqual(created.details, { path, existed: false });
		const replaced = await run("write", { content: "private-after" });
		assert.deepEqual(replaced.details, { path, existed: true });
		assert.doesNotMatch(JSON.stringify([created, replaced]), /private-(?:before|after)/);
		assert.equal(readFileSync(path, "utf8"), "private-after");
	});
	test(`${mode} edit returns only approved fragments in source order with shifted line numbers`, async (t) => {
		const { run, path } = harness(t, mode);
		writeFileSync(path, "private1\r\nprivate2 alpha private3\r\nprivate4\r\nomega\r\nprivate5");
		const edited = await run("edit", {
			edits: [
				{ oldText: "omega", newText: "end" },
				{ oldText: "alpha", newText: "first\r\nsecond" },
			],
		});
		assert.deepEqual(edited.details, { path, diff: "-2 alpha\n+2 first\n+3 second\n ...\n-4 omega\n+5 end" });
		assert.doesNotMatch(JSON.stringify(edited), /private/);
		assert.equal(
			readFileSync(path, "utf8"),
			"private1\r\nprivate2 first\r\nsecond private3\r\nprivate4\r\nend\r\nprivate5",
		);
		const single = await run("edit", { oldText: "first\r\nsecond", newText: "first\r\nlast" });
		assert.deepEqual(single.details, { path, diff: "-3 second\n+3 last" });
	});
}

test("edit merges same-line fragments without copying the intervening file text", async (t) => {
	const { run, path } = harness(t, "product");
	writeFileSync(path, "left private right");
	const edited = await run("edit", {
		edits: [
			{ oldText: "left", newText: "L" },
			{ oldText: "right", newText: "R" },
		],
	});
	assert.deepEqual(edited.details, { path, diff: "-1 left … right\n+1 L … R" });
	assert.equal(readFileSync(path, "utf8"), "L private R");
});

test("oversized edit returns a bounded diff with omission statistics and writes the complete replacement", async (t) => {
	const { run, path } = harness(t, "product");
	writeFileSync(path, "old");
	const newText = "n".repeat(200_001);
	const edited = await run("edit", { oldText: "old", newText });
	const details = edited.details as {
		path?: string;
		diff?: string;
		diffTruncated?: boolean;
		diffStats?: { added: number; removed: number };
		diffOmittedChars?: number;
	};
	assert.equal(details.path, path);
	assert.equal(details.diffTruncated, true);
	assert.deepEqual(details.diffStats, { added: 1, removed: 1 });
	assert.ok((details.diffOmittedChars ?? 0) > 0);
	assert.match(
		details.diff ?? "",
		/^-1 old\n\+1 n+…\n…\[diff truncated: omitted 0 lines, 198001 chars; total \+1 -1 lines\]$/,
	);
	assert.ok((details.diff ?? "").length < 100_000);
	assert.equal(readFileSync(path, "utf8"), newText);
});

test("workflow write and edit still reject out-of-scope and ambiguous changes", async (t) => {
	const { run, path, workspace } = harness(t, "workflow");
	const outside = join(workspace, "outside");
	writeFileSync(outside, "private");
	await assert.rejects(run("write", { path: outside, content: "forbidden" }), /Workflow write root/);
	await assert.rejects(
		run("edit", { path: outside, oldText: "private", newText: "forbidden" }),
		/Workflow write root/,
	);
	assert.equal(readFileSync(outside, "utf8"), "private");
	writeFileSync(path, "aa abc");
	await assert.rejects(run("edit", { oldText: "a", newText: "X" }), /not unique/);
	await assert.rejects(
		run("edit", {
			edits: [
				{ oldText: "ab", newText: "X" },
				{ oldText: "bc", newText: "Y" },
			],
		}),
		/overlap/,
	);
	assert.equal(readFileSync(path, "utf8"), "aa abc");
});

test("an approved new-file placeholder is a creation, with no unapproved extra targets", async (t) => {
	const { run, root } = harness(t, "ordinary");
	const path = join(root, "approved");
	await assert.rejects(run("write", { path, content: "forbidden" }), /not approved/);
	const extra = join(root, "unrelated");
	await assert.rejects(
		run("edit", { path, oldText: "first", newText: "second" }, [{ path, kind: "new-file" }]),
		/approved/,
	);
	assert.equal(existsSync(path), false);
	await assert.rejects(
		run("write", { path, content: "forbidden" }, [
			{ path, kind: "new-file" },
			{ path: extra, kind: "new-file" },
		]),
		/approved/,
	);
	assert.equal(existsSync(extra), false);
	assert.equal(existsSync(path), false);
	const created = await run("write", { path, content: "first" }, [{ path, kind: "new-file" }]);
	assert.deepEqual(created.details, { path, existed: false });
	await assert.rejects(run("write", { path, content: "forbidden" }, [{ path, kind: "new-file" }]), /already exists/);
	assert.equal(readFileSync(path, "utf8"), "first");
	const overwritten = await run("write", { path, content: "second" }, [{ path, kind: "file" }]);
	assert.deepEqual(overwritten.details, { path, existed: true });
	assert.equal(readFileSync(path, "utf8"), "second");
});

test("edit omits unchanged lines between two hunks without inflating counts", async (t) => {
	const { run, path } = harness(t, "product");
	const oldText = "one\nshared\ntwo";
	const newText = "first\nshared\nlast";
	writeFileSync(path, oldText);
	const edited = await run("edit", { oldText, newText });
	assert.deepEqual(edited.details, { path, diff: "-1 one\n+1 first\n ...\n-3 two\n+3 last" });
});
