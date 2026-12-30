import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createPermissionService } from "@physgo/permission";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { permissionStatus } from "../src/interactive/permission-status.ts";
import { createNativeTuiController } from "../src/native-tui.ts";
import { makeFixture, optionalFeatures } from "./fixtures/workflow-terminal.ts";

for (const [columns, rows] of [
	[78, 24],
	[140, 44],
]) {
	test(`Product /permission reports live restrictions and keeps the next command editable at ${columns} columns`, async (t) => {
		const fx = makeFixture(t);
		const work = join(fx.cwd, "approved-work"),
			extra = join(fx.root, "extra-configured");
		mkdirSync(work);
		mkdirSync(extra);
		writeFileSync(
			join(fx.hostOptions.agentDir, "permission.json"),
			JSON.stringify({ schemaVersion: 1, additionalWritableRoots: [extra], approvalTimeoutMs: 18500 }),
		);
		const terminal = new VirtualTerminal(columns, rows);
		const controller = await createNativeTuiController({
			...fx.hostOptions,
			terminal,
			hostOverrides: {
				...optionalFeatures,
				workflow: "local",
				workflowWriteRoot: work,
				probeSandbox: () => ({ ok: false, message: "probe error dummy_api_secret" }),
			},
		});
		await controller.start();
		t.after(() => controller.stop());
		const frame = async () => {
			await controller.whenIdle();
			await new Promise((r) => setTimeout(r, 65));
			return (await terminal.flushAndGetViewport()).join("\n");
		};
		await frame();
		terminal.sendInput("/permission");
		terminal.sendInput("\r");
		const first = await frame();
		assert.match(first, /No approval timeout/);
		assert.match(first, /bwrap.*UNAVAILABLE/);
		assert.match(first, /approved-work/);
		assert.match(first, /fixed manifest/);
		assert.doesNotMatch(first, /dummy_api_secret/);
		terminal.sendInput("/permissions details");
		terminal.sendInput("\r");
		const detailed = await frame();
		assert.match(detailed, /SSH/);
		assert.match(detailed, /Workflow/);
		assert.doesNotMatch(detailed, /dummy_api_secret/);
		terminal.sendInput("\x1b[<64;4;4M");
		const earlier = await frame();
		assert.notEqual(earlier, detailed);
		terminal.sendInput("\x1b[1;5F");
		await frame();
		terminal.sendInput("/permissions");
		terminal.sendInput("\r");
		assert.match(await frame(), /Session grants: 0/);
		terminal.sendInput("/permission");
		assert.match(await frame(), /\/permission/);
	});
}

test("Permission reporting distinguishes a disabled tool, a bad config and a restricted Workflow root without printing credentials", (t) => {
	const fx = makeFixture(t);
	const { homeDir, agentDir, tmpDir, env } = fx.hostOptions;
	const service = createPermissionService({
		workspaceCwd: fx.cwd,
		homeDir,
		agentDir,
		tmpDir,
		env,
		privateWorkflowTmp: true,
		probeSandbox: () => ({
			ok: true,
			path: "/usr/bin/bwrap",
			message: "hidden-test-value",
			version: "bubblewrap 0.9.0",
		}),
	});
	const base = {
		snapshot: service.snapshot,
		active: ["read", "ls", "edit", "write", "bash", "background"],
		generation: 11,
		sessionId: "test-session-hidden-test-value",
		details: true,
	};
	const print = (params: Parameters<typeof permissionStatus>[0]) => permissionStatus(params).join("\n");
	const good = print(base);
	assert.match(good, /bwrap: ok.*bubblewrap 0\.9\.0/);
	assert.match(good, /Local writes: workspace/);
	assert.match(good, /network isolated/);
	assert.match(good, /Epoch: 11/);
	assert.doesNotMatch(good, /hidden-test-value/);
	const mixed = print({
		...base,
		workflow: "local",
		snapshot: { ...base.snapshot, ordinaryWorkspace: true },
		active: [...base.active, "subagent", "workflow_read", "workflow_apply"],
	});
	assert.match(mixed, /Local writes: workspace/);
	assert.match(mixed, /Workflow: project preview/);
	assert.match(print({ ...base, workflow: "local" }), /Local writes: workspace/);
	assert.match(mixed, /Subagent dispatch: role and task policy/);
	assert.doesNotMatch(mixed, /workspace only/);
	const restricted = print({ ...base, workflow: "read", active: ["read", "workflow_read"] });
	assert.match(restricted, /Local writes: read only/);
	assert.match(restricted, /Workflow: read only/);
	assert.match(restricted, /Bash: unavailable/);
	const broken = print({
		...base,
		snapshot: {
			...base.snapshot,
			configError: "unsafe diagnostic hidden-test-value",
			config: undefined,
			tmpDirError: "hidden-test-value",
		},
	});
	assert.match(broken, /Config error/);
	assert.match(broken, /TMPDIR error/);
	assert.match(broken, /Local writes: blocked/);
	assert.match(broken, /Bash: unavailable/);
	assert.doesNotMatch(broken, /hidden-test-value/);
	assert.equal(print(base), good);
});
