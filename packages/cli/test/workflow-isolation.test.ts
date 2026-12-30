import assert from "node:assert/strict";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { BackgroundFeature } from "@physgo/background";
import { probeBwrap } from "@physgo/permission";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { createRuntimeHost, type RuntimeHostOptions } from "../src/host.ts";

const TOOLS = ["workflow_read", "workflow_apply", "read", "write", "edit", "bash"] as const;

function fixture(t: TestContext, fixtureParent = tmpdir()) {
	const root = mkdtempSync(join(fixtureParent, "physgo-workflow-isolation-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "workspace");
	const project = join(cwd, "project");
	const work = join(cwd, "work");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [project, work, agentDir, homeDir, tmpDir]) mkdirSync(dir, { recursive: true });
	seedProject(project);
	writeFileSync(join(agentDir, "workflow.json"), JSON.stringify({ schemaVersion: 3, projectRoot: project }));
	const state = join(project, "state", "state.json");
	const receipt = join(project, "state", "fixture-receipt.json");
	const agentRecord = join(agentDir, "fixture-host-record.json");
	writeFileSync(receipt, "synthetic receipt");
	writeFileSync(agentRecord, "synthetic host record");
	const options = {
		cwd,
		agentDir,
		homeDir,
		tmpDir,
		env: { HOME: homeDir, TMPDIR: tmpDir, PI_CODING_AGENT_DIR: agentDir },
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
		workflow: "local",
		workflowWriteRoot: work,
		session: { tools: [...TOOLS] },
	} satisfies RuntimeHostOptions;
	return { options, project, work, state, receipt, agentRecord, tmpDir };
}

test("W2 G08: managed writes and edits can change work files but cannot write project or host records even with approval", async (t) => {
	const fx = fixture(t);
	let approved = 0;
	const host = await createRuntimeHost({
		...fx.options,
		permissionPort: {
			decide(request) {
				const input = request.input as { path?: string };
				return input.path === fx.receipt
					? {
							action: "ask",
							code: "TEST_APPROVAL",
							reason: "Synthetic approved target",
							targets: [{ path: fx.receipt, kind: "file" }],
							approval: {
								requestId: `approve-${request.toolCallId}`,
								toolCallId: request.toolCallId,
								toolName: request.toolName,
								title: "Synthetic approval",
							},
						}
					: { action: "allow" };
			},
		},
		approvalPort: {
			async requestApproval(request) {
				approved++;
				return { requestId: request.requestId, status: "approved" };
			},
		},
	});
	try {
		const files = [fx.state, fx.receipt, fx.agentRecord];
		const before = files.map((file) => readFileSync(file));
		assert.notEqual(
			(await host.runtime.executeTool("write", { path: "work/notes.txt", content: "initial" })).isError,
			true,
		);
		assert.notEqual(
			(await host.runtime.executeTool("edit", { path: "work/notes.txt", oldText: "initial", newText: "updated" }))
				.isError,
			true,
		);
		assert.equal(readFileSync(join(fx.work, "notes.txt"), "utf8"), "updated");
		const read = await host.runtime.executeTool("read", { path: "work/notes.txt" });
		assert.match(JSON.stringify(read.content), /updated/);

		for (const file of files) {
			assert.equal((await host.runtime.executeTool("write", { path: file, content: "unauthorized" })).isError, true);
		}
		const edit = await host.runtime.executeTool("edit", {
			path: fx.receipt,
			oldText: "synthetic receipt",
			newText: "unauthorized",
		});
		assert.equal(edit.isError, true);
		assert.equal(approved, 2);
		assert.deepEqual(
			files.map((file) => readFileSync(file)),
			before,
		);

		const primary = join(fx.work, "linked.txt");
		const secondary = join(fx.work, "linked-copy.txt");
		writeFileSync(primary, "shared inode");
		linkSync(primary, secondary);
		for (const tool of ["write", "edit"] as const) {
			const input =
				tool === "write"
					? { path: primary, content: "unauthorized" }
					: { path: primary, oldText: "shared inode", newText: "unauthorized" };
			assert.equal((await host.runtime.executeTool(tool, input)).isError, true);
		}
		assert.equal(readFileSync(primary, "utf8"), "shared inode");
		assert.equal(readFileSync(secondary, "utf8"), "shared inode");
		const symlink = join(fx.work, "linked-notes.txt");
		symlinkSync(join(fx.work, "notes.txt"), symlink);
		assert.equal((await host.runtime.executeTool("write", { path: symlink, content: "unauthorized" })).isError, true);
		assert.equal(readFileSync(join(fx.work, "notes.txt"), "utf8"), "updated");

		renameSync(fx.work, join(fx.options.cwd, "retired-work"));
		mkdirSync(fx.work);
		const replacedRoot = await host.runtime.executeTool("write", { path: "work/stale.txt", content: "unauthorized" });
		assert.equal(replacedRoot.isError, true);
		assert.equal(existsSync(join(fx.work, "stale.txt")), false);
	} finally {
		await host.dispose();
	}
});

test("W2 G08: without a Workflow write root workspace writes include project records", async (t) => {
	const parent = join(process.cwd(), ".tmp");
	mkdirSync(parent, { recursive: true });
	const fx = fixture(t, parent);
	const { workflowWriteRoot: _work, ...options } = fx.options;
	const host = await createRuntimeHost(options);
	try {
		const file = join(fx.work, "notes.txt");
		writeFileSync(file, "initial");
		assert.notEqual((await host.runtime.executeTool("write", { path: file, content: "updated" })).isError, true);
		assert.equal(readFileSync(file, "utf8"), "updated");
		assert.notEqual(
			(await host.runtime.executeTool("edit", { path: file, oldText: "updated", newText: "edited" })).isError,
			true,
		);
		assert.equal(readFileSync(file, "utf8"), "edited");
		const bash = await host.runtime.executeTool("bash", { command: "printf root-ok > work/no-root.txt" });
		assert.notEqual(bash.isError, true, JSON.stringify(bash));
		assert.equal(readFileSync(join(fx.work, "no-root.txt"), "utf8"), "root-ok");
		const record = readFileSync(fx.state, "utf8");
		const saved = await host.runtime.executeTool("write", { path: fx.state, content: record + "\n" });
		assert.notEqual(saved.isError, true, JSON.stringify(saved));
		assert.equal(readFileSync(fx.state, "utf8"), record + "\n");
	} finally {
		await host.dispose();
	}
});

test("W2 G08: real bubblewrap gives bash a private network and temp directory and writes only inside the work root", async (t) => {
	const probe = probeBwrap();
	if (!probe.ok) {
		t.skip(`Real bubblewrap unavailable: ${probe.message}`);
		return;
	}
	const fx = fixture(t);
	const host = await createRuntimeHost({
		...fx.options,
		permissionPort: { decide: () => ({ action: "allow" }) },
		session: { tools: [...TOOLS, "background"] },
	});
	try {
		const before = readFileSync(fx.state);
		const positive = await host.runtime.executeTool("bash", {
			command:
				'printf allowed > work/result.txt && printf temporary > "$TMPDIR/g08-scratch.txt" && readlink /proc/self/ns/net',
		});
		assert.notEqual(positive.isError, true, JSON.stringify(positive));
		const details = positive.details as { exitCode: number; output: string };
		assert.equal(details.exitCode, 0, details.output);
		assert.match(details.output, /net:\[\d+\]/);
		assert.notEqual(details.output.trim(), readlinkSync("/proc/self/ns/net"));
		assert.equal(readFileSync(join(fx.work, "result.txt"), "utf8"), "allowed");
		assert.equal(existsSync(join(fx.tmpDir, "g08-scratch.txt")), false);

		const protectedWrite = await host.runtime.executeTool("bash", {
			command: "printf unauthorized > project/state/state.json",
		});
		assert.notEqual((protectedWrite.details as { exitCode?: number } | undefined)?.exitCode, 0);
		assert.deepEqual(readFileSync(fx.state), before);
		const background = host.features.find((feature): feature is BackgroundFeature => feature.id === "background");
		assert.ok(background);
		const started = await host.runtime.executeTool("background", {
			action: "run",
			command: "printf started > work/background.txt && printf unauthorized > project/state/state.json",
		});
		assert.notEqual(started.isError, true, JSON.stringify(started));
		const deadline = Date.now() + 2_000;
		while (Date.now() < deadline && background.manager.list()[0]?.status === "running") await delay(10);
		const job = background.manager.list()[0];
		assert.ok(job);
		assert.notEqual(job.status, "running");
		assert.equal(typeof job.exitCode, "number");
		assert.notEqual(job.exitCode, 0);
		assert.equal(readFileSync(join(fx.work, "background.txt"), "utf8"), "started");
		assert.deepEqual(readFileSync(fx.state), before);
		const workspaceWrite = await host.runtime.executeTool("bash", { command: "printf denied > outside-work.txt" });
		assert.notEqual((workspaceWrite.details as { exitCode?: number } | undefined)?.exitCode, 0);
		assert.equal(existsSync(join(fx.options.cwd, "outside-work.txt")), false);
		linkSync(join(fx.work, "result.txt"), join(fx.work, "result-alias.txt"));
		const unsafeWork = await host.runtime.executeTool("bash", { command: "printf denied > work/refused.txt" });
		assert.equal(unsafeWork.isError, true);
		assert.match(JSON.stringify(unsafeWork), /link or special file/);
		assert.equal(existsSync(join(fx.work, "refused.txt")), false);
	} finally {
		await host.dispose();
	}
});

test("W2 G08: unavailable bubblewrap fails closed without starting a host shell", async (t) => {
	const fx = fixture(t);
	const host = await createRuntimeHost({
		...fx.options,
		probeSandbox: () => ({ ok: false, message: "test sandbox unavailable" }),
	});
	try {
		const response = await host.runtime.executeTool("bash", { command: "printf denied > work/no-bwrap.txt" });
		assert.equal(response.isError, true);
		assert.match(JSON.stringify(response), /SANDBOX_UNAVAILABLE/);
		assert.equal(existsSync(join(fx.work, "no-bwrap.txt")), false);
	} finally {
		await host.dispose();
	}
});
