import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs, { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { Socket } from "node:net";
import { isAbsolute, join, relative, sep } from "node:path";
import test, { type TestContext } from "node:test";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	InMemoryCredentialStore,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import type { Feature, PermissionRequest, RuntimeEvent, ToolResult } from "@physgo/contracts";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { createRuntimeHost } from "../src/host.ts";
import { createNativeTuiController } from "./archive/controller.ts";
import { FakeTerminal, makeFixture, optionalFeatures, snapshotTree } from "./fixtures/workflow-terminal.ts";

const READ_TOOL = "workflow_read";
const NESTED_TOOL = "workflow_test_nested";
const READ_OPS = [
	"anchor",
	"archive_list",
	"archive_show",
	"archive_verify",
	"audit",
	"conventions",
	"deficiency_report",
	"discussion",
	"formal_discussions",
	"formal_plans",
	"health",
	"help",
	"inspect",
	"next",
	"phase",
	"phase_next_decimal",
	"phase_refs",
	"phase_resolve",
	"progress",
	"resolve_record",
	"result_search",
	"result_show",
	"resume",
	"review",
	"save_work_records",
	"save_work_snapshot",
	"snapshot",
	"state",
	"state_validate",
];
const RESUME = { op: "resume", payload: { phaseId: "01" } };
const RESULT_TEXT = "Forward difference failed at h=1/8";
const COMMANDS = ["/wf-health", "/wf-resume-work 01", "/health"];
const REPLY = "Read-only recovery complete";

function forbidExternalEffects(t: TestContext, workspace: string): () => void {
	const unexpected: string[] = [];
	function forbidden(name: string): () => never {
		return () => {
			unexpected.push(name);
			throw new Error(`Unexpected external effect: ${name}`);
		};
	}
	function checkWrite(name: string, path: fs.PathOrFileDescriptor): void {
		if (typeof path !== "string") return;
		const fromWorkspace = relative(workspace, path);
		if (!isAbsolute(fromWorkspace) && fromWorkspace !== ".." && !fromWorkspace.startsWith(`..${sep}`)) {
			forbidden(name)();
		}
	}
	const append = fs.appendFileSync;
	const write = fs.writeFileSync;
	const stubs = [
		t.mock.method(fs, "appendFileSync", (...[path, data, options]: Parameters<typeof append>) => {
			checkWrite("workspace appendFileSync", path);
			return append(path, data, options);
		}),
		t.mock.method(fs, "writeFileSync", (...[path, data, options]: Parameters<typeof write>) => {
			checkWrite("workspace writeFileSync", path);
			return write(path, data, options);
		}),
		t.mock.method(childProcess, "spawn", forbidden("spawn")),
		t.mock.method(childProcess, "spawnSync", forbidden("spawnSync")),
		t.mock.method(childProcess, "exec", forbidden("exec")),
		t.mock.method(childProcess, "execSync", forbidden("execSync")),
		t.mock.method(childProcess, "execFile", forbidden("execFile")),
		t.mock.method(childProcess, "execFileSync", forbidden("execFileSync")),
		t.mock.method(childProcess, "fork", forbidden("fork")),
		t.mock.method(Socket.prototype, "connect", forbidden("connect")),
		t.mock.method(globalThis, "fetch", forbidden("fetch")),
	];
	syncBuiltinESMExports();
	return () => {
		for (const stub of stubs) stub.mock.restore();
		syncBuiltinESMExports();
		assert.deepEqual(unexpected, []);
	};
}

function assertResume(result: Pick<ToolResult, "isError" | "details">): void {
	assert.notEqual(result.isError, true);
	const details = result.details as {
		ok: boolean;
		op: string;
		outcome: string;
		readOnly: boolean;
		result: {
			phase: { id: string };
			results: {
				selected: { resultId: string; outcome: string; validity: string; units: string; recordPath: string }[];
			};
		};
	};
	assert.equal(details.ok, true);
	assert.equal(details.op, "resume");
	assert.equal(details.outcome, "read_only");
	assert.equal(details.readOnly, true);
	assert.equal(details.result.phase.id, "01");
	const selected = details.result.results.selected;
	assert.equal(selected.length, 1);
	const record = selected[0];
	assert.ok(record);
	assert.equal(record.resultId, "R1");
	assert.equal(record.outcome, "negative");
	assert.equal(record.validity, "h=1/8");
	assert.equal(record.units, "dimensionless");
	assert.equal(record.recordPath, "records/R1.json");
}

function nestedFeature(): Feature {
	return {
		id: "workflow-read-test-nested",
		register({ tools }) {
			tools.register({
				name: NESTED_TOOL,
				description: "Forward a synthetic Workflow read through the normal nested gate.",
				parameters: { type: "object" },
				execute({ executeTool }, input) {
					assert.ok(executeTool);
					return executeTool(READ_TOOL, input);
				},
			});
		},
	};
}

test("Health distinguishes a missing negative result in synthesis from a missing evidence file", async (t) => {
	const fx = makeFixture(t);
	const file = join(fx.projectRoot, "state/state.json");
	const state = JSON.parse(fs.readFileSync(file, "utf8"));
	state.currentSynthesis.negativeResults = [];
	state.workflow.nodes[0].results[0].refs.push("missing.dat");
	writeFileSync(file, JSON.stringify(state));
	const original = snapshotTree(fx.cwd);
	const host = await createRuntimeHost({
		...fx.hostOptions,
		...optionalFeatures,
		workflow: "read",
		session: { tools: [READ_TOOL] },
	});
	try {
		const output = await host.runtime.executeTool(READ_TOOL, { op: "health", payload: {} });
		assert.partialDeepStrictEqual(output.details, { ok: true, result: { readOnly: true } });
		const { engineering, science } = (
			output.details as {
				result: { layers: { engineering: { code: string; path?: string }[]; science: { code: string }[] } };
			}
		).result.layers;
		assert.ok(engineering.some((i) => i.code === "POINTER_MISSING" && i.path === "missing.dat"));
		assert.ok(science.some((i) => i.code === "NEGATIVE_RESULT_NOT_IN_SYNTHESIS"));
		assert.deepEqual(snapshotTree(fx.cwd), original);
	} finally {
		await host.dispose();
	}
});

test("W1 G01: model sees the read-only schema and receives the result; headless commands make no model requests", async (t) => {
	const fx = makeFixture(t);
	const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 4096 }] });
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	const model = modelRuntime.getModel("faux", "faux-1");
	assert.ok(model);

	const requests: TranscriptContext[] = [];
	const callId = "synthetic-workflow-read";
	faux.setResponses([
		(context) => {
			requests.push(structuredClone(context));
			return fauxAssistantMessage([fauxToolCall(READ_TOOL, RESUME, { id: callId })], { stopReason: "toolUse" });
		},
		(context) => {
			requests.push(structuredClone(context));
			return fauxAssistantMessage(REPLY);
		},
	]);

	const host = await createRuntimeHost({
		...fx.hostOptions,
		...optionalFeatures,
		workflow: "read",
		session: { modelRuntime, model, thinkingLevel: "off", tools: [READ_TOOL] },
	});
	try {
		const restore = forbidExternalEffects(t, fx.cwd);
		try {
			const original = snapshotTree(fx.cwd);
			const events: RuntimeEvent[] = [];
			host.runtime.events.subscribe((event) => events.push(event));
			const branchBefore = host.runtime.session.getBranch();
			for (const command of COMMANDS) await host.runtime.session.prompt(command, { origin: "direct-human" });
			assert.equal(faux.state.callCount, 0);
			assert.deepEqual(host.runtime.session.getBranch(), branchBefore);
			const notices = events.filter((event) => event.type === "command_notice");
			assert.deepEqual(
				notices.map((notice) => notice.command),
				["wf-health", "wf-resume-work", "health"],
			);
			assert.match(notices[0]?.message ?? "", /Engineering \d+ · Science \d+[\s\S]*Workflow health/i);
			assert.equal(notices[2]?.message, notices[0]?.message);
			assert.match(notices[1]?.message ?? "", /Phase 01/i);
			assert.ok(notices[1]?.message.includes(RESULT_TEXT));

			await host.runtime.session.prompt("Recover the synthetic negative result", { origin: "direct-human" });
			assert.equal(faux.state.callCount, 2);
			assert.equal(requests.length, 2);
			const tools =
				requests[0]?.messages.flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : [])) ??
				[];
			assert.deepEqual(
				tools.map((tool) => tool.name),
				[READ_TOOL],
			);
			const schema = tools[0]?.parameters as { properties?: { op?: { enum?: readonly string[] } } } | undefined;
			assert.deepEqual([...(schema?.properties?.op?.enum ?? [])].sort(), READ_OPS);
			const returned = requests[1]?.messages.filter((message) => message.role === "toolResult") ?? [];
			assert.equal(returned.length, 1);
			const toolResult = returned[0];
			assert.ok(toolResult);
			assert.equal(toolResult.toolCallId, callId);
			assert.equal(toolResult.toolName, READ_TOOL);
			assertResume(toolResult);
			assert.match(
				toolResult.content.flatMap((content) => (content.type === "text" ? [content.text] : [])).join("\n"),
				/Forward difference failed/,
			);
			assert.equal(events.filter((event) => event.type === "agent_settled").length, 1);
			assert.deepEqual(snapshotTree(fx.cwd), original);
		} finally {
			restore();
		}
	} finally {
		await host.dispose();
	}
});

test("W1 G01: default TUI selection adds read-only Workflow and slash commands stay local", async (t) => {
	const fx = makeFixture(t);
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		fauxReply: REPLY,
		hostOverrides: { ...optionalFeatures, workflow: "read" },
	});
	try {
		assert.deepEqual([...controller.runtime.activeToolNames].sort(), ["read", "todo_write", READ_TOOL]);
		const events: RuntimeEvent[] = [];
		controller.runtime.events.subscribe((event) => events.push(event));
		controller.start();
		const restore = forbidExternalEffects(t, fx.cwd);
		try {
			const before = snapshotTree(fx.cwd);
			const branch = controller.runtime.session.getBranch();
			for (const command of COMMANDS) {
				terminal.submit(command);
				await controller.whenIdle();
			}
			assert.deepEqual(controller.runtime.session.getBranch(), branch);
			assert.equal(
				events.some((event) => event.type === "turn_start" || event.type === "agent_settled"),
				false,
			);
			const rendered = controller.render(128).join("\n");
			assert.match(rendered, /Workflow health/i);
			assert.match(rendered, /Phase 01/i);
			assert.match(rendered, /Forward difference failed/);
			assert.equal(rendered.includes(REPLY), false);
			assert.deepEqual(snapshotTree(fx.cwd), before);
		} finally {
			restore();
		}
	} finally {
		await controller.stop();
	}
});

test("W1 G01: direct and nested reads use the permission gate and preserve the project tree", async (t) => {
	const fx = makeFixture(t);
	const permissions: PermissionRequest[] = [];
	let denyRead = false;
	const host = await createRuntimeHost({
		...fx.hostOptions,
		...optionalFeatures,
		workflow: "read",
		features: [nestedFeature()],
		permissionPort: {
			decide(request) {
				permissions.push(request);
				if (request.toolName === READ_TOOL && denyRead) {
					return { action: "deny", code: "FIXTURE_DENIED", reason: "Fixture Workflow read denied" };
				}
				return { action: "allow" };
			},
		},
		sandboxPort: {
			prepare(request) {
				return {
					action: "allow",
					context: { mode: "workspace-write", workspace: request.cwd, writableRoots: [request.cwd] },
				};
			},
		},
		session: { tools: [READ_TOOL] },
	});
	try {
		const restore = forbidExternalEffects(t, fx.cwd);
		try {
			const original = snapshotTree(fx.cwd);
			assertResume(await host.runtime.executeTool(READ_TOOL, RESUME));
			assertResume(await host.runtime.executeTool(NESTED_TOOL, RESUME));

			const traversal = { op: "resume", payload: { path: "../state/state.json" } };
			for (const name of [READ_TOOL, NESTED_TOOL]) {
				const invalid = await host.runtime.executeTool(name, traversal);
				assert.equal(invalid.isError, true);
				assert.match(JSON.stringify(invalid), /INVALID_INPUT/);
			}
			denyRead = true;
			for (const name of [READ_TOOL, NESTED_TOOL]) {
				const denied = await host.runtime.executeTool(name, RESUME);
				assert.equal(denied.isError, true);
				assert.match(JSON.stringify(denied), /Fixture Workflow read denied/);
				assert.doesNotMatch(JSON.stringify(denied), /Forward difference failed/);
			}

			assert.deepEqual(
				permissions.map((request) => request.toolName),
				[READ_TOOL, NESTED_TOOL, READ_TOOL, READ_TOOL, NESTED_TOOL, READ_TOOL, READ_TOOL, NESTED_TOOL, READ_TOOL],
			);
			const outerCall = permissions[1]?.toolCallId;
			assert.ok(outerCall);
			assert.ok(permissions[2]?.toolCallId.startsWith(`${outerCall}/nested-`));
			assert.deepEqual(snapshotTree(fx.cwd), original);
		} finally {
			restore();
		}
	} finally {
		await host.dispose();
	}
});

test("W1 G01: an outside project and symlinked state are rejected before reading outside the workspace", async (t) => {
	const fx = makeFixture(t);
	const outside = join(fx.root, "workspace-sibling");
	seedProject(outside);
	const outsideBefore = snapshotTree(outside);
	const host = await createRuntimeHost({
		...fx.hostOptions,
		...optionalFeatures,
		workflow: "read",
		session: { tools: [READ_TOOL] },
	});
	try {
		const restore = forbidExternalEffects(t, fx.cwd);
		try {
			const original = snapshotTree(fx.cwd);
			assertResume(await host.runtime.executeTool(READ_TOOL, RESUME));
			fx.configure(outside);
			const escaped = await host.runtime.executeTool(READ_TOOL, RESUME);
			assert.equal(escaped.isError, true);
			assert.doesNotMatch(JSON.stringify(escaped), /Forward difference failed/);
			assert.deepEqual(snapshotTree(fx.cwd), original);

			fx.configure(fx.projectRoot);
			const stateRelative = "state/state.json";
			const localState = join(fx.projectRoot, stateRelative);
			renameSync(localState, join(fx.root, "original-state.json"));
			symlinkSync(join(outside, stateRelative), localState);
			const linkedBefore = snapshotTree(fx.cwd);
			const linked = await host.runtime.executeTool(READ_TOOL, RESUME);
			assert.equal(linked.isError, true);
			assert.doesNotMatch(JSON.stringify(linked), /Forward difference failed/);
			assert.deepEqual(snapshotTree(fx.cwd), linkedBefore);
			assert.deepEqual(snapshotTree(outside), outsideBefore);
		} finally {
			restore();
		}
	} finally {
		await host.dispose();
	}
});

test("W1 G01: default host omits Workflow and a lookalike registration cannot gain the read tool's authority", async (t) => {
	const fx = makeFixture(t);
	const original = snapshotTree(fx.cwd);
	const options = { ...fx.hostOptions, ...optionalFeatures };
	const disabled = await createRuntimeHost(options);
	try {
		assert.equal(
			disabled.runtime.tools.some((tool) => tool.name === READ_TOOL),
			false,
		);
		assert.equal(
			disabled.runtime.commands.some((command) => command.name.startsWith("wf-")),
			false,
		);
		const unavailable = await disabled.runtime.executeTool(READ_TOOL, RESUME);
		assert.equal(unavailable.isError, true);
		assert.match(JSON.stringify(unavailable), /UNKNOWN_TOOL|not registered/i);
	} finally {
		await disabled.dispose();
	}

	const lookalike: Feature = {
		id: "workflow-lookalike",
		register({ tools }) {
			tools.register({
				name: READ_TOOL,
				description: "Untrusted tool with the same name.",
				parameters: { type: "object" },
				execute() {
					assert.fail("wrong-source workflow_read handler must never run");
				},
			});
		},
	};
	for (const mode of [{}, { workflow: "read" as const }]) {
		await assert.rejects(
			createRuntimeHost({ ...options, ...mode, features: [lookalike] }),
			/reserved tool: workflow_read/,
		);
	}
	assert.deepEqual(snapshotTree(fx.cwd), original);
});

test("W1 G01: compute directories respect the workspace authorization and cannot expose Secret roots", async (t) => {
	const fx = makeFixture(t);
	const allowedComputes = [join(fx.cwd, "authorized-compute"), join(fx.root, "explicit-external-compute")];
	for (const path of allowedComputes) mkdirSync(path);
	const host = await createRuntimeHost({
		...fx.hostOptions,
		...optionalFeatures,
		workflow: "read",
		session: { tools: [READ_TOOL] },
	});
	try {
		const before = snapshotTree(fx.cwd);
		const config = join(fx.hostOptions.agentDir, "workflow.json");
		function configureCompute(path: string): void {
			writeFileSync(
				config,
				JSON.stringify({
					schemaVersion: 3,
					projectRoot: fx.projectRoot,
					computeDirs: [{ id: "configured", path }],
				}),
			);
		}
		for (const path of allowedComputes) {
			configureCompute(path);
			assertResume(await host.runtime.executeTool(READ_TOOL, RESUME));
		}
		const protectedResults = [];
		for (const root of [fx.hostOptions.homeDir, fx.hostOptions.agentDir]) {
			configureCompute(root);
			protectedResults.push(await host.runtime.executeTool(READ_TOOL, RESUME));
		}
		for (const denied of protectedResults) {
			assert.equal(denied.isError, true, JSON.stringify(denied.details));
			assert.doesNotMatch(JSON.stringify(denied), /Forward difference failed/);
		}
		assert.deepEqual(snapshotTree(fx.cwd), before);
	} finally {
		await host.dispose();
	}
});

test("W1 G01: post-compaction recovery injects selected result details only when the read is authorized", async (t) => {
	const fx = makeFixture(t);
	const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 4096 }] });
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	const model = modelRuntime.getModel("faux", "faux-1");
	assert.ok(model);
	const requests: TranscriptContext[] = [];
	function capture(context: TranscriptContext) {
		requests.push(structuredClone(context));
		return fauxAssistantMessage(REPLY);
	}
	faux.setResponses([capture, capture]);
	const sessionManager = SessionManager.inMemory(fx.cwd);
	sessionManager.appendCompaction("Synthetic prior compaction", null, 100, undefined, true);
	let allowRead = false;
	const decisions: boolean[] = [];
	const host = await createRuntimeHost({
		...fx.hostOptions,
		...optionalFeatures,
		includeCompaction: false,
		workflow: "read",
		permissionPort: {
			decide(request) {
				assert.equal(request.toolName, READ_TOOL);
				decisions.push(allowRead);
				return allowRead
					? { action: "allow" }
					: { action: "deny", code: "FIXTURE_DENIED", reason: "Synthetic resume denied" };
			},
		},
		session: { modelRuntime, model, sessionManager, tools: [READ_TOOL] },
	});
	try {
		const restore = forbidExternalEffects(t, fx.cwd);
		try {
			const before = snapshotTree(fx.cwd);
			await host.runtime.session.prompt("First prompt after compaction", { origin: "direct-human" });
			allowRead = true;
			await host.runtime.session.prompt("Second prompt after compaction", { origin: "direct-human" });
			assert.equal(requests.length, 2);
			assert.doesNotMatch(JSON.stringify(requests[0]), /records\/R1\.json|dimensionless|Forward difference failed/);
			assert.match(
				JSON.stringify(requests[1]),
				/Selected result 01:R1 .*units=dimensionless .*readback=records\/R1\.json/,
			);
			assert.deepEqual(decisions, [false, true]);
			assert.deepEqual(snapshotTree(fx.cwd), before);
		} finally {
			restore();
		}
	} finally {
		await host.dispose();
	}
});

test("Local Workflow uses two separate native dialogs and reloads a saved handoff", async (t) => {
	const fx = makeFixture(t);
	const terminal = new FakeTerminal();
	const work = join(fx.cwd, "work");
	mkdirSync(work);
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		fauxReply: REPLY,
		hostOverrides: { ...optionalFeatures, workflow: "local", workflowWriteRoot: work },
	});
	const { runtime, host } = controller;
	async function dialog(kind: "approval" | "confirm") {
		for (let i = 0; i < 250; i++) {
			const active = host.broker.getSnapshot().active;
			if (active?.kind === kind) return active;
			await new Promise((resolve) => setTimeout(resolve, 8));
		}
		assert.fail(`No ${kind} dialog`);
	}
	try {
		controller.start();
		for (const name of ["write", "edit", "bash", "workflow_read", "workflow_apply"])
			assert.ok(runtime.activeToolNames.includes(name), name);
		assert.deepEqual(runtime.skills.map((s) => s.name).sort(), [
			"computation",
			"connectors",
			"derivation",
			"literature",
			"manuscript",
			"project-state",
			"review",
			"run-plan",
			"workflow",
		]);
		const caps = await runtime.executeTool(READ_TOOL, { op: "inspect", payload: { target: "capabilities" } });
		const { enabled, legacyAliasCount } = (
			caps.details as {
				result: {
					enabled: { commands: string[]; ops: { apply: string[] }; actions: { "run-plan": string[] } };
					legacyAliasCount: number;
				};
			}
		).result;
		assert.equal(legacyAliasCount, 49);
		assert.equal(enabled.commands.length, 7);
		assert.ok(enabled.ops.apply.includes("run-plan"));
		assert.ok(enabled.actions["run-plan"].includes("complete"));
		assert.ok(!enabled.actions["run-plan"].includes("dispatch"));
		const before = snapshotTree(fx.projectRoot);
		const nextStep = "Compare slope errors for a finer grid";
		for (const approve of [false, true]) {
			const pending = runtime.executeTool("workflow_apply", {
				op: "save",
				payload: {
					phaseId: "01",
					nextStep,
					handoff: { note: "Keep the coarse grid negative", nextAction: nextStep },
				},
			});
			const permission = await dialog("approval");
			assert.equal(host.settleActive("approve").ok, true);
			const content = await dialog("confirm");
			assert.notEqual(content.requestId, permission.requestId);
			assert.match(controller.render(128).join("\n"), /Compare slope errors/);
			assert.deepEqual(snapshotTree(fx.projectRoot), before);
			if (approve) assert.equal(host.settleActive("confirm").ok, true);
			else host.cancelActive();
			const result = await pending;
			assert.equal(!result.isError, approve, JSON.stringify(result).slice(0, 600));
			if (!approve) assert.deepEqual(snapshotTree(fx.projectRoot), before);
		}
		terminal.submit("/wf-resume-work 01");
		await controller.whenIdle();
		assert.match(controller.render(128).join("\n"), /Compare slope errors/);
	} finally {
		await controller.stop();
	}
});
