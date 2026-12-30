import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createAskUserFeature } from "@physgo/ask-user";
import type { Feature, PermissionPort, RuntimeEvent, SandboxPort, ToolRegistration } from "@physgo/contracts";
import { readTodos } from "@physgo/todo";
import { createRuntimeHost } from "../src/host.ts";
import { createCheckpointModel } from "./fixtures/checkpoint-model.ts";

interface HostFixture {
	readonly base: string;
	readonly workspace: string;
	readonly agent: string;
	readonly home: string;
	readonly tmp: string;
	readonly authDir: string;
}

const HOST_TEST_ROOT = fileURLToPath(new URL(`../../../.tmp/cli-host-tests-${process.pid}/`, import.meta.url));
after(() => rmSync(HOST_TEST_ROOT, { recursive: true, force: true }));

function makeFixture(): HostFixture {
	mkdirSync(HOST_TEST_ROOT, { recursive: true });
	const base = mkdtempSync(join(HOST_TEST_ROOT, "physgo-cli-host-"));
	const workspace = join(base, "workspace");
	const agent = join(base, "agent");
	const home = join(base, "home");
	const tmp = join(base, "tmp");
	const authDir = join(base, "auth");
	for (const dir of [workspace, agent, home, tmp, authDir]) mkdirSync(dir, { recursive: true });
	return { base, workspace, agent, home, tmp, authDir };
}

function isolatedEnv(fx: HostFixture): NodeJS.ProcessEnv {
	return { HOME: fx.home, TMPDIR: fx.tmp };
}

async function createFauxModel(
	fx: HostFixture,
	responses: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0],
) {
	writeFileSync(join(fx.authDir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "faux-key" } }));
	const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 4096 }] });
	const modelRuntime = await ModelRuntime.create({
		authPath: join(fx.authDir, "auth.json"),
		modelsPath: null,
		modelsStore: new InMemoryModelsStore(),
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	const model = modelRuntime.getModel("faux", "faux-1");
	assert.ok(model);
	faux.setResponses(responses);
	return { modelRuntime, model, faux };
}

const ALLOW_SANDBOX: SandboxPort = {
	prepare(request) {
		return {
			action: "allow",
			context: { mode: "workspace-write", workspace: request.cwd, writableRoots: [request.cwd] },
		};
	},
};

test("runtime host composes todo + permission service with default fail-closed policy", async () => {
	const fx = makeFixture();
	try {
		const beforeWorkspace = readdirSync(fx.workspace).sort();
		const beforeAgent = readdirSync(fx.agent).sort();
		const beforeHome = readdirSync(fx.home).sort();
		const beforeTmp = readdirSync(fx.tmp).sort();
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
		});
		const notices: RuntimeEvent[] = [];
		host.runtime.events.subscribe((event) => {
			if (event.type === "command_notice") notices.push(event);
		});
		try {
			assert.equal(host.permission.snapshot.initialized, true);
			assert.deepEqual(
				host.features.map((feature) => feature.id),
				["todo", "ask-user", "background", "goal", "compaction", "subagents", "web-research", "builtin-tools"],
			);
			assert.deepEqual(host.runtime.featureIds, [
				"todo",
				"ask-user",
				"background",
				"goal",
				"compaction",
				"subagents",
				"web-research",
				"builtin-tools",
			]);
			assert.deepEqual(
				host.runtime.commands.map((command) => command.name),
				["todos", "goal", "compaction"],
			);
			assert.deepEqual(
				host.runtime.tools.map((tool) => tool.name),
				[
					"todo_write",
					"ask_user_question",
					"background",
					"goal",
					"session_recall",
					"subagent",
					"send_message",
					"list_agents",
					"web_search",
					"web_fetch",
					"paper_resolve",
					"paper_search",
					"paper_fetch",
					"bash",
					"read",
					"write",
					"edit",
				],
			);
			assert.deepEqual(host.runtime.activeToolNames, []);
			assert.equal(host.runtime.extensionCount, 0);

			const workflowApply = await host.permission.permissions.decide({
				toolCallId: "wf-apply",
				toolName: "workflow_apply",
				input: { op: "phase_add" },
				sessionId: host.runtime.session.id,
				cwd: fx.workspace,
			});
			assert.equal(workflowApply.action, "deny");
			assert.equal((workflowApply as { code?: string }).code, "UNCLASSIFIED_TOOL");
			const workflowRead = await host.permission.permissions.decide({
				toolCallId: "wf-read",
				toolName: "workflow_read",
				input: { op: "resume" },
				sessionId: host.runtime.session.id,
				cwd: fx.workspace,
			});
			assert.equal(workflowRead.action, "allow");
			assert.equal((workflowRead as { code?: string }).code, "TRUSTED_PASS_THROUGH");
			const todo = await host.permission.permissions.decide({
				toolCallId: "todo-1",
				toolName: "todo_write",
				input: { todos: [] },
				sessionId: host.runtime.session.id,
				cwd: fx.workspace,
			});
			assert.equal(todo.action, "allow");
			assert.equal((todo as { code?: string }).code, "TRUSTED_PASS_THROUGH");

			await host.runtime.session.prompt("/todos");
			await host.runtime.session.prompt("/todos extra");
			assert.deepEqual(notices, [
				{ type: "command_notice", command: "todos", message: "No todos.", level: "info" },
				{ type: "command_notice", command: "todos", message: "No todos.", level: "info" },
			]);
			assert.deepEqual(readdirSync(fx.workspace).sort(), beforeWorkspace);
			assert.deepEqual(readdirSync(fx.agent).sort(), beforeAgent);
			assert.deepEqual(readdirSync(fx.home).sort(), beforeHome);
			assert.deepEqual(readdirSync(fx.tmp).sort(), beforeTmp);
		} finally {
			await host.dispose();
		}
		assert.deepEqual(host.runtime.tools, []);
		assert.deepEqual(host.runtime.commands, []);
		assert.deepEqual(host.runtime.featureIds, []);
		await host.dispose();
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("runtime host todo offline slice persists branch results and rebuilds after file-session reopen", async () => {
	const fx = makeFixture();
	try {
		const { modelRuntime, model } = await createFauxModel(fx, [
			fauxAssistantMessage(
				[
					fauxToolCall(
						"todo_write",
						{
							todos: [
								{ content: "step one", status: "in_progress" },
								{ content: "step two", status: "pending" },
							],
						},
						{ id: "call-host-todo-1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("todo stored"),
		]);
		const sessionsDir = join(fx.base, "sessions");
		const manager = SessionManager.create(fx.workspace, sessionsDir);
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			session: {
				modelRuntime,
				model,
				thinkingLevel: "off",
				tools: ["todo_write"],
				sessionManager: manager,
			},
		});
		const events: RuntimeEvent[] = [];
		host.runtime.events.subscribe((event) => events.push(event));
		let sessionFile: string | undefined;
		try {
			assert.deepEqual(host.runtime.activeToolNames, ["todo_write"]);
			await host.runtime.session.prompt("plan the work");
			assert.deepEqual(readTodos(host.runtime.session), [
				{ content: "step one", status: "in_progress" },
				{ content: "step two", status: "pending" },
			]);
			await host.runtime.session.prompt("/todos");
			const todoNotice = events.find(
				(event): event is Extract<RuntimeEvent, { type: "command_notice" }> =>
					event.type === "command_notice" && event.command === "todos",
			);
			assert.ok(todoNotice);
			assert.match(todoNotice.message, /Todos 0\/2 · 1 in progress/);
			assert.match(todoNotice.message, /\[~\] step one/);
			assert.match(todoNotice.message, /\[ \] step two/);
			sessionFile = manager.getSessionFile();
			assert.ok(sessionFile);
			assert.equal(existsSync(sessionFile), true);
		} finally {
			await host.dispose();
		}
		assert.ok(sessionFile);
		const reopened = SessionManager.open(sessionFile, sessionsDir);
		const host2 = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			session: { sessionManager: reopened },
		});
		const notices2: RuntimeEvent[] = [];
		host2.runtime.events.subscribe((event) => {
			if (event.type === "command_notice") notices2.push(event);
		});
		try {
			assert.deepEqual(readTodos(host2.runtime.session), [
				{ content: "step one", status: "in_progress" },
				{ content: "step two", status: "pending" },
			]);
			await host2.runtime.session.prompt("/todos");
			const notice = notices2.find(
				(event): event is Extract<RuntimeEvent, { type: "command_notice" }> => event.type === "command_notice",
			);
			assert.ok(notice);
			assert.match(notice.message, /\[~\] step one/);
		} finally {
			await host2.dispose();
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("runtime host keeps interactive-approval tools fail-closed without a UI", async () => {
	const fx = makeFixture();
	try {
		const { modelRuntime, model } = await createFauxModel(fx, [
			fauxAssistantMessage([fauxToolCall("needs_approval", { value: "x" }, { id: "call-approval-1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("denied"),
		]);
		let handlerCalls = 0;
		const feature: Feature = {
			id: "approval-probe",
			register(context) {
				context.tools.register({
					name: "needs_approval",
					description: "needs interactive approval",
					parameters: { type: "object", properties: {} },
					execute() {
						handlerCalls += 1;
						return { content: [{ type: "text", text: "ran" }], details: {} };
					},
				} satisfies ToolRegistration);
			},
		};
		const askPermission: PermissionPort = {
			decide(request) {
				return {
					action: "ask",
					code: "ASK_TEST",
					reason: "one-time approval required",
					approval: {
						requestId: `approval-${request.toolCallId}`,
						toolCallId: request.toolCallId,
						toolName: request.toolName,
						title: "Approve probe",
					},
				};
			},
		};
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			features: [feature],
			permissionPort: askPermission,
			sandboxPort: ALLOW_SANDBOX,
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["needs_approval"] },
		});
		const events: RuntimeEvent[] = [];
		host.runtime.events.subscribe((event) => events.push(event));
		try {
			await host.runtime.session.prompt("call approval probe");
			assert.equal(handlerCalls, 0);
			assert.ok(events.some((event) => event.type === "tool_end" && event.isError === true));
		} finally {
			await host.dispose();
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("runtime host keeps tools disabled by default and rejects unchecked model tool calls", async () => {
	const fx = makeFixture();
	try {
		const { modelRuntime, model } = await createFauxModel(fx, [
			fauxAssistantMessage(
				[fauxToolCall("todo_write", { todos: [{ content: "x", status: "pending" }] }, { id: "call-off-1" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			session: { modelRuntime, model, thinkingLevel: "off" },
		});
		try {
			assert.deepEqual(host.runtime.activeToolNames, []);
			await host.runtime.session.prompt("try todo_write while disabled");
			assert.deepEqual(readTodos(host.runtime.session), []);
		} finally {
			await host.dispose();
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("runtime host allows explicit approval when an approval port is provided", async () => {
	const fx = makeFixture();
	try {
		const { modelRuntime, model } = await createFauxModel(fx, [
			fauxAssistantMessage([fauxToolCall("needs_approval", { value: "ok" }, { id: "call-approved-1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("approved"),
		]);
		let handlerCalls = 0;
		const feature: Feature = {
			id: "approval-probe-explicit",
			register(context) {
				context.tools.register({
					name: "needs_approval",
					description: "needs interactive approval",
					parameters: { type: "object", properties: {} },
					execute() {
						handlerCalls += 1;
						return { content: [{ type: "text", text: "approved ran" }], details: { approved: true } };
					},
				});
			},
		};
		const askPermission: PermissionPort = {
			decide(request) {
				return {
					action: "ask",
					code: "ASK_TEST",
					approval: {
						requestId: `approval-${request.toolCallId}`,
						toolCallId: request.toolCallId,
						toolName: request.toolName,
						title: "Approve probe",
					},
				};
			},
		};
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			features: [feature],
			permissionPort: askPermission,
			sandboxPort: ALLOW_SANDBOX,
			approvalPort: {
				async requestApproval(request) {
					return { requestId: request.requestId, status: "approved" };
				},
			},
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["needs_approval"] },
		});
		try {
			await host.runtime.session.prompt("call approval probe");
			assert.equal(handlerCalls, 1);
		} finally {
			await host.dispose();
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("layering boundary: runtime/contracts stay feature/UI-free and features do not import runtime/cli/ui", () => {
	const runtimeDir = new URL("../../runtime/src/", import.meta.url);
	for (const name of readdirSync(runtimeDir)) {
		if (!name.endsWith(".ts")) continue;
		const source = readFileSync(new URL(name, runtimeDir), "utf8");
		assert.equal(/from\s+["'][^"']*@physgo\/ui/.test(source), false, `runtime/${name} imports UI`);
		assert.equal(/from\s+["'][^"']*features\//.test(source), false, `runtime/${name} imports features`);
		assert.equal(/from\s+["'][^"']*@physgo\/cli/.test(source), false, `runtime/${name} imports cli`);
	}
	const contractsSource = readFileSync(new URL("../../contracts/src/index.ts", import.meta.url), "utf8");
	assert.equal(/^\s*import\b/m.test(contractsSource), false);
	const hostSource = readFileSync(new URL("../src/host.ts", import.meta.url), "utf8");
	assert.equal(/@physgo\/ui|pi-open-tui|layoutRoot|ctx\.ui/.test(hostSource), false);
	for (const feature of ["todo", "permission"]) {
		const dir = new URL(`../../features/${feature}/src/`, import.meta.url);
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".ts")) continue;
			const source = readFileSync(new URL(name, dir), "utf8");
			assert.equal(/@physgo\/(runtime|cli|ui)/.test(source), false, `${feature}/${name} reverse-imports host`);
		}
	}
});

test("runtime host rejects empty or whitespace cwd/agentDir before resolving or probing", async () => {
	const fx = makeFixture();
	try {
		let probeCalls = 0;
		const probeSandbox = () => {
			probeCalls += 1;
			return { ok: true, message: "test" };
		};
		for (const cwd of ["", "   "]) {
			await assert.rejects(
				createRuntimeHost({ cwd, agentDir: fx.agent, homeDir: fx.home, env: isolatedEnv(fx), probeSandbox }),
				/host cwd is required/,
			);
		}
		for (const agentDir of ["", "   "]) {
			await assert.rejects(
				createRuntimeHost({ cwd: fx.workspace, agentDir, homeDir: fx.home, env: isolatedEnv(fx), probeSandbox }),
				/host agentDir is required/,
			);
		}
		await assert.rejects(
			createRuntimeHost({ cwd: fx.workspace, agentDir: fx.agent, env: isolatedEnv(fx), probeSandbox }),
			/host homeDir is required/,
		);
		await assert.rejects(
			createRuntimeHost({ cwd: fx.workspace, agentDir: fx.agent, homeDir: fx.home, probeSandbox }),
			/host env is required/,
		);
		assert.equal(probeCalls, 0);
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("managed bash runs inside the real sandbox and records audit entries", async () => {
	const fx = makeFixture();
	try {
		const { modelRuntime, model } = await createFauxModel(fx, [
			fauxAssistantMessage(
				[
					fauxToolCall(
						"bash",
						{ command: "printf managed-bash-ok > out.txt && cat out.txt" },
						{ id: "call-bash-1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("bash done"),
		]);
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeTodo: false,
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["bash"] },
		});
		try {
			await host.runtime.session.prompt("run managed bash");
			const outPath = join(fx.workspace, "out.txt");
			assert.equal(existsSync(outPath), true);
			assert.equal(readFileSync(outPath, "utf8").includes("managed-bash-ok"), true);
			const result = [...host.runtime.session.getBranch()]
				.reverse()
				.find(
					(entry) =>
						entry.type === "message" && entry.message?.role === "toolResult" && entry.message.toolName === "bash",
				);
			assert.ok(result?.message?.details);
			const details = result.message.details as { exitCode?: number; output?: string };
			assert.equal(details.exitCode, 0);
			assert.match(String(details.output), /managed-bash-ok/);
			const audit = host.runtime.session
				.getBranch()
				.filter((entry) => entry.type === "custom" && entry.customType === "permission")
				.map((entry) => entry.data as Record<string, unknown>);
			assert.ok(audit.some((record) => record.tool === "bash" && record.event === "executed"));
		} finally {
			await host.dispose();
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("managed bash fails closed when the sandbox is unavailable", async () => {
	const fx = makeFixture();
	try {
		const { modelRuntime, model } = await createFauxModel(fx, [
			fauxAssistantMessage([fauxToolCall("bash", { command: "touch pwned.txt" }, { id: "call-bash-no-sandbox" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("denied"),
		]);
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: false, message: "bwrap unavailable" }),
			includeTodo: false,
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["bash"] },
		});
		const events: RuntimeEvent[] = [];
		host.runtime.events.subscribe((event) => events.push(event));
		try {
			await host.runtime.session.prompt("try bash");
			assert.equal(existsSync(join(fx.workspace, "pwned.txt")), false);
			assert.ok(events.some((event) => event.type === "tool_end" && event.isError === true));
		} finally {
			await host.dispose();
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("managed write/read/edit execute in workspace with audit and reject tampered approved targets", async () => {
	const fx = makeFixture();
	try {
		const outsideDir = join(fx.base, "outside");
		mkdirSync(outsideDir, { recursive: true });
		const outsidePath = join(outsideDir, "target.txt");
		writeFileSync(outsidePath, "outside original", "utf8");
		chmodSync(outsidePath, 0o644);
		const insidePath = join(fx.workspace, "inside.txt");
		writeFileSync(insidePath, "hello world", "utf8");
		const { modelRuntime, model } = await createFauxModel(fx, [
			fauxAssistantMessage(
				[fauxToolCall("write", { path: "inside.txt", content: "inside updated" }, { id: "call-write-inside" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("write inside done"),
			fauxAssistantMessage(
				[fauxToolCall("write", { path: outsidePath, content: "outside updated" }, { id: "call-write-outside" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("write outside done"),
			fauxAssistantMessage(
				[fauxToolCall("write", { path: outsidePath, content: "tampered write" }, { id: "call-write-tamper" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("tamper done"),
			fauxAssistantMessage([fauxToolCall("read", { path: "inside.txt" }, { id: "call-read" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("read done"),
			fauxAssistantMessage(
				[fauxToolCall("edit", { path: "inside.txt", oldText: "updated", newText: "edited" }, { id: "call-edit" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("edit done"),
		]);
		let approvalCalls = 0;
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeTodo: false,
			approvalPort: {
				async requestApproval(request) {
					approvalCalls += 1;
					if (approvalCalls === 2) chmodSync(outsidePath, 0o600);
					return { requestId: request.requestId, status: "approved" };
				},
			},
			session: {
				modelRuntime,
				model,
				thinkingLevel: "off",
				tools: ["write", "read", "edit"],
			},
		});
		const events: RuntimeEvent[] = [];
		host.runtime.events.subscribe((event) => events.push(event));
		try {
			await host.runtime.session.prompt("write inside");
			assert.equal(readFileSync(insidePath, "utf8"), "inside updated");
			await host.runtime.session.prompt("write outside");
			assert.equal(readFileSync(outsidePath, "utf8"), "outside updated");
			assert.equal(approvalCalls, 1);
			await host.runtime.session.prompt("write tampered");
			assert.equal(readFileSync(outsidePath, "utf8"), "outside updated");
			assert.equal(approvalCalls, 2);
			assert.ok(events.some((event) => event.type === "tool_end" && event.isError === true));
			await host.runtime.session.prompt("read inside");
			await host.runtime.session.prompt("edit inside");
			assert.equal(readFileSync(insidePath, "utf8"), "inside edited");
			const branch = host.runtime.session.getBranch();
			const readResult = [...branch]
				.reverse()
				.find(
					(entry) =>
						entry.type === "message" && entry.message?.role === "toolResult" && entry.message.toolName === "read",
				);
			assert.ok(readResult?.message?.content);
			assert.match(JSON.stringify(readResult.message.content), /inside updated/);
			const audit = branch
				.filter((entry) => entry.type === "custom" && entry.customType === "permission")
				.map((entry) => entry.data as Record<string, unknown>);
			assert.ok(audit.some((record) => record.tool === "write" && record.event === "executed"));
			assert.ok(
				audit.some(
					(record) =>
						record.tool === "write" && record.event === "execution-error" && record.code === "E_SANDBOX_LAYOUT",
				),
			);
			assert.ok(audit.some((record) => record.tool === "read" && record.event === "executed"));
			assert.ok(audit.some((record) => record.tool === "edit" && record.event === "executed"));
		} finally {
			await host.dispose();
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("managed read/write/edit reject pseudo-filesystem paths even with permissive permission overrides", async () => {
	const fx = makeFixture();
	try {
		const { modelRuntime, model } = await createFauxModel(fx, [
			fauxAssistantMessage([fauxToolCall("read", { path: "/proc/self/status" }, { id: "call-pseudo-read" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("read denied"),
			fauxAssistantMessage(
				[fauxToolCall("write", { path: "/proc/self/comm", content: "x" }, { id: "call-pseudo-write" })],
				{
					stopReason: "toolUse",
				},
			),
			fauxAssistantMessage("write denied"),
			fauxAssistantMessage(
				[fauxToolCall("edit", { path: "/proc/self/comm", oldText: "a", newText: "b" }, { id: "call-pseudo-edit" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("edit denied"),
		]);
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeTodo: false,
			permissionPort: { decide: () => ({ action: "allow", code: "ALLOW_OVERRIDE" }) },
			sandboxPort: ALLOW_SANDBOX,
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["read", "write", "edit"] },
		});
		const events: RuntimeEvent[] = [];
		host.runtime.events.subscribe((event) => events.push(event));
		try {
			await host.runtime.session.prompt("read pseudo");
			await host.runtime.session.prompt("write pseudo");
			await host.runtime.session.prompt("edit pseudo");
			const errors = events.filter((event) => event.type === "tool_end" && event.isError === true);
			assert.equal(errors.length, 3);
			const branchText = JSON.stringify(host.runtime.session.getBranch());
			assert.equal(branchText.includes("pseudo-filesystem path"), true);
			const audit = host.runtime.session
				.getBranch()
				.filter((entry) => entry.type === "custom" && entry.customType === "permission")
				.map((entry) => entry.data as Record<string, unknown>);
			for (const tool of ["read", "write", "edit"]) {
				assert.ok(audit.some((record) => record.tool === tool && record.event === "execution-error"));
			}
		} finally {
			await host.dispose();
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("runtime host supports includeBuiltins:false without registering managed built-ins", async () => {
	const fx = makeFixture();
	try {
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeBuiltins: false,
		});
		try {
			assert.deepEqual(
				host.features.map((feature) => feature.id),
				["todo", "ask-user", "background", "goal", "compaction", "subagents", "web-research"],
			);
			assert.deepEqual(host.runtime.featureIds, [
				"todo",
				"ask-user",
				"background",
				"goal",
				"compaction",
				"subagents",
				"web-research",
			]);
			assert.deepEqual(
				host.runtime.tools.map((tool) => tool.name),
				[
					"todo_write",
					"ask_user_question",
					"background",
					"goal",
					"session_recall",
					"subagent",
					"send_message",
					"list_agents",
					"web_search",
					"web_fetch",
					"paper_resolve",
					"paper_search",
					"paper_fetch",
				],
			);
			assert.deepEqual(host.runtime.activeToolNames, []);
		} finally {
			await host.dispose();
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("runtime host ask-user succeeds through the question port and fails closed without UI", async () => {
	const fx = makeFixture();
	try {
		const { modelRuntime, model } = await createFauxModel(fx, [
			fauxAssistantMessage(
				[
					fauxToolCall(
						"ask_user_question",
						{
							questions: [
								{
									id: "q1",
									question: "Which mode?",
									options: [{ label: "fast" }, { label: "safe" }],
								},
							],
						},
						{ id: "call-ask-1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("answered"),
		]);
		let seenRequest: unknown;
		let seenSignal = false;
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeTodo: false,
			questionPort: {
				async ask(request, options) {
					seenRequest = request;
					seenSignal = options?.signal instanceof AbortSignal;
					return {
						requestId: request.requestId,
						status: "answered",
						answers: [{ id: "q1", selected: ["safe"], note: "selected safe" }],
					};
				},
			},
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["ask_user_question"] },
		});
		try {
			await host.runtime.session.prompt("ask me");
			assert.ok(seenRequest && typeof seenRequest === "object");
			assert.equal(seenSignal, true);
			const req = seenRequest as { questions: Array<{ id: string; multiSelect: boolean }> };
			assert.equal(req.questions[0]?.id, "q1");
			assert.equal(req.questions[0]?.multiSelect, false);
			const result = [...host.runtime.session.getBranch()]
				.reverse()
				.find(
					(entry) =>
						entry.type === "message" &&
						entry.message?.role === "toolResult" &&
						entry.message.toolName === "ask_user_question",
				);
			assert.ok(result?.message?.content);
			const text = Array.isArray(result.message.content)
				? result.message.content.map((block) => (block.type === "text" ? block.text : "")).join("")
				: String(result.message.content);
			assert.match(text, /"selected":\["safe"\]/);
			const details = result.message.details as { answers?: unknown; cancelled?: boolean };
			assert.equal(details.cancelled, false);
			assert.deepEqual(details.answers, [{ id: "q1", selected: ["safe"], note: "selected safe" }]);
		} finally {
			await host.dispose();
		}

		const { modelRuntime: modelRuntime2, model: model2 } = await createFauxModel(fx, [
			fauxAssistantMessage(
				[
					fauxToolCall(
						"ask_user_question",
						{ questions: [{ id: "q1", question: "No UI?" }] },
						{ id: "call-ask-no-ui" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("no ui"),
		]);
		const noUiHost = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeTodo: false,
			session: { modelRuntime: modelRuntime2, model: model2, thinkingLevel: "off", tools: ["ask_user_question"] },
		});
		try {
			await noUiHost.runtime.session.prompt("ask without ui");
			const result = [...noUiHost.runtime.session.getBranch()]
				.reverse()
				.find(
					(entry) =>
						entry.type === "message" &&
						entry.message?.role === "toolResult" &&
						entry.message.toolName === "ask_user_question",
				);
			assert.ok(result?.message?.content);
			assert.match(JSON.stringify(result.message.content), /ASK_UNAVAILABLE/);
			assert.equal(result.message.isError, true);
		} finally {
			await noUiHost.dispose();
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("ask-user times out fail-closed when the question port never resolves", async () => {
	const fx = makeFixture();
	try {
		const { modelRuntime, model } = await createFauxModel(fx, [
			fauxAssistantMessage(
				[
					fauxToolCall(
						"ask_user_question",
						{ questions: [{ id: "q1", question: "Hang?" }] },
						{ id: "call-ask-timeout" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("timeout done"),
		]);
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeTodo: false,
			includeAskUser: false,
			features: [createAskUserFeature({ timeoutMs: 20 })],
			questionPort: {
				ask() {
					return new Promise(() => {});
				},
			},
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["ask_user_question"] },
		});
		try {
			await host.runtime.session.prompt("ask timeout");
			const result = [...host.runtime.session.getBranch()]
				.reverse()
				.find(
					(entry) =>
						entry.type === "message" &&
						entry.message?.role === "toolResult" &&
						entry.message.toolName === "ask_user_question",
				);
			assert.ok(result?.message?.content);
			assert.match(JSON.stringify(result.message.content), /ASK_TIMEOUT/);
			assert.equal(result.message.isError, true);
		} finally {
			await host.dispose();
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("background feature runs over the gated nested bash and emits a completion wake notification", async () => {
	const fx = makeFixture();
	try {
		const { modelRuntime, model } = await createFauxModel(fx, [
			fauxAssistantMessage(
				[fauxToolCall("background", { action: "run", command: "printf bg-ok", name: "demo" }, { id: "call-bg-1" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("started"),
		]);
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeTodo: false,
			includeAskUser: false,
			includeBuiltins: true,
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["background"] },
		});
		const events: RuntimeEvent[] = [];
		host.runtime.events.subscribe((event) => events.push(event));
		try {
			await host.runtime.session.prompt("run background");
			const deadline = Date.now() + 5_000;
			while (
				!events.some((event) => event.type === "notification_wake" && event.source === "background") &&
				Date.now() < deadline
			) {
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			const wakes = events.filter(
				(event): event is Extract<RuntimeEvent, { type: "notification_wake" }> =>
					event.type === "notification_wake" && event.source === "background",
			);
			assert.equal(wakes.length, 1);
			const bgFeature = host.features.find((feature) => feature.id === "background") as
				| { manager?: { list(): Array<{ status: string; output: string }> } }
				| undefined;
			assert.ok(bgFeature?.manager);
			const jobs = bgFeature.manager.list();
			assert.equal(jobs.length, 1);
			assert.equal(jobs[0].status, "exited");
			assert.match(jobs[0].output, /bg-ok/);
			const branchText = JSON.stringify(host.runtime.session.getBranch());
			assert.match(branchText, /Started background job job1/);
		} finally {
			await host.dispose();
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("goal /goal command requires direct-human authority and manages goal state", async () => {
	const fx = makeFixture();
	try {
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeTodo: false,
			includeAskUser: false,
			includeBackground: false,
			goalFeatureOptions: { autoRound: false },
		});
		const notices: Extract<RuntimeEvent, { type: "command_notice" }>[] = [];
		host.runtime.events.subscribe((event) => {
			if (event.type === "command_notice") notices.push(event);
		});
		const goalFeature = host.features.find((feature) => feature.id === "goal") as
			| { getGoal(): { objective: string; phase: string } | undefined; getActivation(): string }
			| undefined;
		assert.ok(goalFeature);
		try {
			await host.runtime.session.prompt("/goal", { origin: "direct-human" });
			assert.match(notices.at(-1)?.message ?? "", /^No goal is currently set\.\nUsage: \/goal/u);
			await host.runtime.session.prompt("/goal finalize harness", { origin: "system" });
			assert.match(notices.at(-1)?.message ?? "", /GOAL_TOOL_AUTHORITY_REQUIRED/);
			assert.equal(goalFeature.getGoal(), undefined);

			await host.runtime.session.prompt("/goal finalize harness", { origin: "direct-human" });
			assert.match(notices.at(-1)?.message ?? "", /Goal created/);
			assert.equal(goalFeature.getGoal()?.objective, "finalize harness");
			assert.equal(goalFeature.getActivation(), "armed");

			await host.runtime.session.prompt("/goal pause", { origin: "direct-human" });
			assert.equal(goalFeature.getGoal()?.phase, "paused");
			assert.equal(goalFeature.getActivation(), "disarmed");
			await host.runtime.session.prompt("/goal resume", { origin: "direct-human" });
			assert.equal(goalFeature.getGoal()?.phase, "active");
			assert.equal(goalFeature.getActivation(), "armed");
			await host.runtime.session.prompt("/goal clear", { origin: "direct-human" });
			assert.equal(goalFeature.getGoal(), undefined);
			assert.match(notices.at(-1)?.message ?? "", /Goal cleared/);
		} finally {
			await host.dispose();
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("goal auto-round continues with goal-round origin and stops on completion", async () => {
	const fx = makeFixture();
	try {
		const { modelRuntime, model } = await createFauxModel(fx, [
			fauxAssistantMessage(
				[
					fauxToolCall(
						"goal",
						{ action: "create", objective: "finish goal", max_goal_rounds: 2 },
						{ id: "call-goal-create" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("goal created"),
			(context: { messages: readonly unknown[] }) => {
				let goalId: string | undefined;
				let revision: number | undefined;
				for (let index = context.messages.length - 1; index >= 0; index -= 1) {
					const message = context.messages[index] as {
						role?: string;
						toolName?: string;
						content?: unknown;
					};
					if (message.role !== "toolResult" || message.toolName !== "goal") continue;
					const text = Array.isArray(message.content)
						? message.content
								.map((block) =>
									block && typeof block === "object" && "text" in block ? String(block.text) : "",
								)
								.join("")
						: String(message.content);
					const parsed = JSON.parse(text) as { goal?: { id?: string; revision?: number } };
					goalId = parsed.goal?.id;
					revision = parsed.goal?.revision;
					if (goalId !== undefined && revision !== undefined) break;
				}
				assert.ok(goalId);
				assert.ok(revision !== undefined);
				return fauxAssistantMessage(
					[fauxToolCall("goal", { action: "complete", goal_id: goalId, revision }, { id: "call-goal-complete" })],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("goal complete report"),
		]);
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeTodo: false,
			includeAskUser: false,
			includeBackground: false,
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["goal"] },
		});
		const events: RuntimeEvent[] = [];
		host.runtime.events.subscribe((event) => events.push(event));
		const goalFeature = host.features.find((feature) => feature.id === "goal") as
			| { getGoal(): { phase: string; roundsStarted: number } | undefined; getActivation(): string }
			| undefined;
		assert.ok(goalFeature);
		try {
			await host.runtime.session.prompt("start goal", { origin: "direct-human" });
			const deadline = Date.now() + 5_000;
			while (goalFeature.getGoal()?.phase !== "complete" && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			assert.equal(goalFeature.getGoal()?.phase, "complete");
			assert.equal(goalFeature.getGoal()?.roundsStarted, 1);
			assert.equal(goalFeature.getActivation(), "disarmed");
			const origins = events
				.filter((event): event is Extract<RuntimeEvent, { type: "turn_start" }> => event.type === "turn_start")
				.map((event) => event.origin);
			assert.equal(origins.includes("direct-human"), true);
			assert.equal(origins.includes("goal-round"), true);
		} finally {
			await host.dispose();
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("web-research is host-composed offline with explicit config and nested bash seam", async () => {
	const fx = makeFixture();
	try {
		const { modelRuntime, model } = await createFauxModel(fx, [
			fauxAssistantMessage(
				[fauxToolCall("web_fetch", { url: "https://example.com/doc" }, { id: "call-web-fetch" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("web done"),
		]);
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeTodo: false,
			includeAskUser: false,
			includeBackground: false,
			includeGoal: false,
			webResearchOptions: {
				config: {
					policy: { mode: "enabled", allowedDomains: ["example.com"], scope: "test" },
					stagingDir: join(fx.agent, "web-staging"),
				},
				dnsResolve: async () => [{ address: "93.184.216.34", family: 4 }],
				fetchImpl: async () =>
					new Response("<html><body>hello web</body></html>", {
						status: 200,
						headers: { "content-type": "text/html" },
					}),
			},
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["web_fetch"] },
		});
		try {
			assert.equal(
				host.runtime.tools.some((tool) => tool.name === "web_fetch"),
				true,
			);
			await host.runtime.session.prompt("fetch example");
			const result = [...host.runtime.session.getBranch()]
				.reverse()
				.find(
					(entry) =>
						entry.type === "message" &&
						entry.message?.role === "toolResult" &&
						entry.message.toolName === "web_fetch",
				);
			assert.ok(result?.message?.content);
			const text = Array.isArray(result.message.content)
				? result.message.content.map((block) => (block.type === "text" ? block.text : "")).join("")
				: String(result.message.content);
			const payload = JSON.parse(text) as { ok?: boolean; text?: string };
			assert.equal(payload.ok, true);
			assert.match(String(payload.text), /hello web/);
		} finally {
			await host.dispose();
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("compaction recall works through runtime with positive/negative history and file session reopen", async () => {
	const fx = makeFixture();
	try {
		const sessionsDir = join(fx.base, "sessions");
		const manager = SessionManager.create(fx.workspace, sessionsDir);
		manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "visible-token ALPHA" }],
			timestamp: Date.now(),
		});
		manager.appendMessage({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "HIDDEN_SECRET_REASONING" },
				{ type: "text", text: "assistant reply" },
			],
			timestamp: Date.now(),
		} as unknown as Parameters<SessionManager["appendMessage"]>[0]);
		const { modelRuntime, model } = await createFauxModel(fx, [
			fauxAssistantMessage(
				[fauxToolCall("session_recall", { op: "search", query: "visible-token" }, { id: "call-recall-1" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done one"),
			fauxAssistantMessage(
				[
					fauxToolCall(
						"session_recall",
						{ op: "search", query: "HIDDEN_SECRET_REASONING" },
						{ id: "call-recall-2" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done two"),
		]);
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeTodo: false,
			includeAskUser: false,
			includeBackground: false,
			includeGoal: false,
			includeBuiltins: false,
			includeWebResearch: false,
			session: {
				modelRuntime,
				model,
				thinkingLevel: "off",
				tools: ["session_recall"],
				sessionManager: manager,
			},
		});
		let sessionFile: string | undefined;
		try {
			await host.runtime.session.prompt("search visible");
			await host.runtime.session.prompt("search hidden");
			const results = host.runtime.session
				.getBranch()
				.filter(
					(entry) =>
						entry.type === "message" &&
						entry.message?.role === "toolResult" &&
						entry.message.toolName === "session_recall",
				);
			assert.equal(results.length, 2);
			const rawText = (entry: (typeof results)[number]) => {
				const content = entry.message?.content;
				return Array.isArray(content)
					? content.map((block) => (block.type === "text" ? block.text : "")).join("")
					: String(content);
			};
			const visible = JSON.parse(rawText(results[0])) as { ok?: boolean; hits?: unknown[] };
			assert.equal(visible.ok, true);
			assert.ok(Array.isArray(visible.hits) && visible.hits.length > 0);
			const hidden = JSON.parse(rawText(results[1])) as { ok?: boolean; hits?: unknown[] };
			assert.equal(hidden.ok, true);
			assert.equal(Array.isArray(hidden.hits) ? hidden.hits.length : -1, 0);
			assert.equal(JSON.stringify(hidden).includes("HIDDEN_SECRET_REASONING"), false);
			sessionFile = manager.getSessionFile();
			assert.ok(sessionFile && existsSync(sessionFile));
		} finally {
			await host.dispose();
		}
		assert.ok(sessionFile);
		const reopened = SessionManager.open(sessionFile, sessionsDir);
		const host2 = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeTodo: false,
			includeAskUser: false,
			includeBackground: false,
			includeGoal: false,
			includeBuiltins: false,
			includeWebResearch: false,
			session: { sessionManager: reopened },
		});
		try {
			const result = await host2.runtime.executeTool("session_recall", {
				op: "search",
				query: "visible-token",
			});
			assert.notEqual(result.isError, true);
			const text = result.content.map((block) => block.text).join("");
			const payload = JSON.parse(text) as { ok?: boolean; hits?: unknown[] };
			assert.equal(payload.ok, true);
			assert.ok(Array.isArray(payload.hits) && payload.hits.length > 0);
		} finally {
			await host2.dispose();
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("compaction feature appends the derived state anchor only after a compaction entry", async () => {
	const fx = makeFixture();
	try {
		const manager = SessionManager.inMemory(fx.workspace);
		manager.appendCustomEntry("goal-state", {
			goal: {
				id: "goal-anchor",
				revision: 1,
				objective: "anchor objective",
				phase: "active",
				roundsStarted: 0,
				maxGoalRounds: 3,
				createdAt: 1,
				updatedAt: 1,
				blockedAuditStartRound: 0,
			},
		});
		manager.appendCompaction("COMPACTION_SUMMARY_SECRET", null, 100, undefined, true);
		let capturedWithCompaction: readonly unknown[] | undefined;
		const { modelRuntime, model } = await createFauxModel(fx, [
			(context: { messages: readonly unknown[] }) => {
				capturedWithCompaction = [...context.messages];
				return fauxAssistantMessage("anchor ok");
			},
		]);
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeTodo: false,
			includeAskUser: false,
			includeBackground: false,
			includeGoal: false,
			includeBuiltins: false,
			includeWebResearch: false,
			session: { modelRuntime, model, thinkingLevel: "off", tools: [], sessionManager: manager },
		});
		try {
			await host.runtime.session.prompt("hello");
			assert.ok(capturedWithCompaction);
			const serialized = JSON.stringify(capturedWithCompaction);
			assert.match(serialized, /\[Compaction State Anchor\]/);
			assert.match(serialized, /anchor objective/);
		} finally {
			await host.dispose();
		}

		let capturedAnchorDisabled: readonly unknown[] | undefined;
		const { modelRuntime: modelRuntimeNoAnchor, model: modelNoAnchor } = await createFauxModel(fx, [
			(context: { messages: readonly unknown[] }) => {
				capturedAnchorDisabled = [...context.messages];
				return fauxAssistantMessage("anchor disabled");
			},
		]);
		const hostNoAnchor = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeTodo: false,
			includeAskUser: false,
			includeBackground: false,
			includeGoal: false,
			includeBuiltins: false,
			includeWebResearch: false,
			compactionFeatureOptions: { includeAnchor: false },
			session: {
				modelRuntime: modelRuntimeNoAnchor,
				model: modelNoAnchor,
				thinkingLevel: "off",
				tools: [],
				sessionManager: manager,
			},
		});
		try {
			await hostNoAnchor.runtime.session.prompt("hello without anchor");
			assert.ok(capturedAnchorDisabled);
			assert.equal(JSON.stringify(capturedAnchorDisabled).includes("[Compaction State Anchor]"), false);
		} finally {
			await hostNoAnchor.dispose();
		}

		const manager2 = SessionManager.inMemory(fx.workspace);
		manager2.appendCustomEntry("goal-state", {
			goal: {
				id: "goal-anchor2",
				revision: 1,
				objective: "no compaction objective",
				phase: "active",
				roundsStarted: 0,
				maxGoalRounds: 3,
				createdAt: 1,
				updatedAt: 1,
				blockedAuditStartRound: 0,
			},
		});
		let capturedWithoutCompaction: readonly unknown[] | undefined;
		const { modelRuntime: modelRuntime2, model: model2 } = await createFauxModel(fx, [
			(context: { messages: readonly unknown[] }) => {
				capturedWithoutCompaction = [...context.messages];
				return fauxAssistantMessage("no anchor");
			},
		]);
		const host2 = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeTodo: false,
			includeAskUser: false,
			includeBackground: false,
			includeGoal: false,
			includeBuiltins: false,
			includeWebResearch: false,
			session: {
				modelRuntime: modelRuntime2,
				model: model2,
				thinkingLevel: "off",
				tools: [],
				sessionManager: manager2,
			},
		});
		try {
			await host2.runtime.session.prompt("hello again");
			assert.ok(capturedWithoutCompaction);
			assert.equal(JSON.stringify(capturedWithoutCompaction).includes("[Compaction State Anchor]"), false);
		} finally {
			await host2.dispose();
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("runtime host wires compaction transaction lock and fails closed on a busy/corrupt lock", async () => {
	const fx = makeFixture();
	try {
		const { modelRuntime, model, provider, respond, legacyCalls } = await createCheckpointModel();
		provider.setResponses([fauxAssistantMessage("Recorded."), fauxAssistantMessage("Tail."), respond]);
		const settingsManager = SettingsManager.inMemory({
			compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 64 },
		});
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeTodo: false,
			includeAskUser: false,
			includeBackground: false,
			includeGoal: false,
			includeCompaction: false,
			includeWebResearch: false,
			includeSubagents: false,
			includeBuiltins: false,
			session: { modelRuntime, model, thinkingLevel: "off", tools: [], settingsManager },
		});
		try {
			assert.equal(host.runtime.featureIds.includes("compaction"), false);
			await host.runtime.session.prompt("Summarize this long host conversation prefix please.".repeat(450));
			await host.runtime.session.prompt("Keep the latest input.".repeat(16));
			const lockPath = join(fx.agent, "compaction.lock");
			writeFileSync(lockPath, "corrupt lock", "utf8");
			await assert.rejects(() => host.runtime.compact(), /compaction:LOCK_FAILED/);
			assert.equal(existsSync(lockPath), true);
			writeFileSync(
				lockPath,
				JSON.stringify({
					schemaVersion: 1,
					token: "busy-token",
					pid: process.pid,
					acquiredAt: Date.now(),
					sessionKey: "other-session",
				}),
				"utf8",
			);
			await assert.rejects(() => host.runtime.compact(), /compaction:LOCK_FAILED/);
			assert.equal(existsSync(lockPath), true);
			rmSync(lockPath, { force: true });
			await host.runtime.compact();
			assert.equal(legacyCalls.length, 0);
			assert.equal(existsSync(join(fx.agent, "physgo", "checkpoint-notes")), false);
			assert.equal(existsSync(lockPath), false);
			assert.equal(
				host.runtime.session.getBranch().some((entry) => entry.type === "compaction"),
				true,
			);
		} finally {
			await host.dispose();
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("runtime host honors a custom compaction lock port even with includeCompaction:false", async () => {
	const fx = makeFixture();
	try {
		const { modelRuntime, model, provider, respond, legacyCalls } = await createCheckpointModel();
		provider.setResponses([fauxAssistantMessage("Recorded."), fauxAssistantMessage("Tail."), respond]);
		const settingsManager = SettingsManager.inMemory({
			compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 64 },
		});
		const events: string[] = [];
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeCompaction: false,
			includeWebResearch: false,
			includeSubagents: false,
			includeBuiltins: false,
			compactionLockPort: {
				acquire(context) {
					events.push(`acquire:${context.reason}`);
				},
				release(context) {
					events.push(`release:${context.reason}`);
				},
			},
			session: { modelRuntime, model, thinkingLevel: "off", tools: [], settingsManager },
		});
		try {
			await host.runtime.session.prompt("Summarize this long custom lock conversation prefix please.".repeat(450));
			await host.runtime.session.prompt("Keep the latest input.".repeat(16));
			await host.runtime.compact();
			assert.equal(legacyCalls.length, 0);
			assert.equal(existsSync(join(fx.agent, "physgo", "checkpoint-notes")), false);
			assert.deepEqual(events, ["acquire:manual", "release:manual"]);
			assert.equal(existsSync(join(fx.agent, "compaction.lock")), false);
		} finally {
			await host.dispose();
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("compaction /compaction command reports status and clears lock only for direct-human origin", async () => {
	const fx = makeFixture();
	try {
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeTodo: false,
			includeAskUser: false,
			includeBackground: false,
			includeGoal: false,
			includeWebResearch: false,
			includeSubagents: false,
			includeBuiltins: false,
		});
		const notices: Extract<RuntimeEvent, { type: "command_notice" }>[] = [];
		host.runtime.events.subscribe((event) => {
			if (event.type === "command_notice") notices.push(event);
		});
		try {
			const lockPath = join(fx.agent, "compaction.lock");
			const writeLock = (acquiredAt: number) =>
				writeFileSync(
					lockPath,
					JSON.stringify({
						schemaVersion: 1,
						token: "test-token",
						pid: process.pid,
						acquiredAt,
						sessionKey: "session",
					}),
					"utf8",
				);
			writeLock(Date.now());
			await host.runtime.session.prompt("/compaction status", { origin: "direct-human" });
			assert.match(notices.at(-1)?.message ?? "", /Compaction entries: 0/);
			assert.match(notices.at(-1)?.message ?? "", /Lock: fresh/);
			await host.runtime.session.prompt("/compaction lock clear", { origin: "direct-human" });
			assert.match(notices.at(-1)?.message ?? "", /fresh or held by an active compaction/);
			assert.equal(existsSync(lockPath), true);
			writeLock(Date.now() - 20 * 60_000);
			await host.runtime.session.prompt("/compaction status", { origin: "direct-human" });
			assert.match(notices.at(-1)?.message ?? "", /Lock: stale/);
			await host.runtime.session.prompt("/compaction lock clear", { origin: "system" });
			assert.match(notices.at(-1)?.message ?? "", /requires a direct human command/);
			assert.equal(existsSync(lockPath), true);
			await host.runtime.session.prompt("/compaction lock clear", { origin: "direct-human" });
			assert.equal(notices.at(-1)?.message, "Compaction lock cleared.");
			assert.equal(existsSync(lockPath), false);
			await host.runtime.session.prompt("/compaction status", { origin: "direct-human" });
			assert.match(notices.at(-1)?.message ?? "", /Lock: absent$/);
			assert.doesNotMatch(notices.at(-1)?.message ?? "", /absent absent/);
			await host.runtime.session.prompt("/compaction bogus", { origin: "direct-human" });
			assert.match(notices.at(-1)?.message ?? "", /Usage: \/compaction/);
		} finally {
			await host.dispose();
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("H1a: permanent model failure stops goal auto-rounds with one redacted settled event", async () => {
	const fx = makeFixture();
	try {
		const secret = "sk-host-h1a-secret-123456";
		const { modelRuntime, model, faux } = await createFauxModel(
			fx,
			Array.from({ length: 5 }, () =>
				fauxAssistantMessage([], {
					stopReason: "error",
					errorMessage: `401 fixture-auth-failed api_key=${secret}`,
				}),
			),
		);
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeSubagents: false,
			includeWebResearch: false,
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["goal"] },
		});
		const events: RuntimeEvent[] = [];
		let releaseSettled: (() => void) | undefined;
		const settledPromise = new Promise<void>((resolve) => {
			releaseSettled = resolve;
		});
		host.runtime.events.subscribe((event) => {
			events.push(event);
			if (event.type === "agent_settled") releaseSettled?.();
		});
		const goalFeature = host.features.find((feature) => feature.id === "goal") as
			| {
					getGoal(): { objective: string; phase: string; roundsStarted: number } | undefined;
					getActivation(): string;
					getLastError?(): string | undefined;
			  }
			| undefined;
		assert.ok(goalFeature);
		try {
			await host.runtime.session.prompt("/goal measure the period", { origin: "direct-human" });
			await Promise.race([
				settledPromise,
				new Promise<never>((_, reject) => setTimeout(() => reject(new Error("no settled event")), 3000)),
			]);
			// Guard window to prove no follow-up round is scheduled.
			await new Promise((resolve) => setTimeout(resolve, 150));
			const settled = events.filter(
				(
					event,
				): event is Extract<RuntimeEvent, { type: "agent_settled" }> & {
					outcome?: string;
					error?: string;
					generation?: number;
					origin?: string;
				} => event.type === "agent_settled",
			);
			assert.equal(settled.length, 1);
			assert.equal(faux.state.callCount, 1);
			assert.equal(settled[0]?.outcome, "error");
			assert.match(settled[0]?.error ?? "", /401/);
			assert.equal((settled[0]?.error ?? "").includes(secret), false);
			assert.equal(goalFeature.getActivation(), "disarmed");
			const goal = goalFeature.getGoal();
			assert.ok(goal);
			assert.equal(goal.objective, "measure the period");
			assert.equal(goal.phase, "paused");
			assert.equal(goal.roundsStarted, 1);
			assert.match(goalFeature.getLastError?.() ?? "", /401/);
		} finally {
			await host.dispose();
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("H1a: prior success cannot mask a later permanent 401 error or restart goal rounds", async () => {
	const fx = makeFixture();
	try {
		const secret = "sk-host-combo-secret-123456";
		const { modelRuntime, model, faux } = await createFauxModel(fx, [
			fauxAssistantMessage("prior successful answer"),
			...Array.from({ length: 4 }, () =>
				fauxAssistantMessage([], {
					stopReason: "error",
					errorMessage: `401 fixture-auth-failed api_key=${secret}`,
				}),
			),
		]);
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeSubagents: false,
			includeWebResearch: false,
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["goal"] },
		});
		const events: RuntimeEvent[] = [];
		host.runtime.events.subscribe((event) => events.push(event));
		const goalFeature = host.features.find((feature) => feature.id === "goal") as
			| {
					getGoal(): { objective: string; phase: string; roundsStarted: number } | undefined;
					getActivation(): string;
					getLastError?(): string | undefined;
			  }
			| undefined;
		assert.ok(goalFeature);
		try {
			await host.runtime.session.prompt("warm up", { origin: "direct-human" });
			const warmSettled = events.filter(
				(event): event is Extract<RuntimeEvent, { type: "agent_settled" }> & { outcome?: string } =>
					event.type === "agent_settled",
			);
			assert.equal(warmSettled.length, 1);
			assert.equal(warmSettled[0]?.outcome, "completed");
			assert.equal(faux.state.callCount, 1);

			const beforeGoal = events.length;
			await host.runtime.session.prompt("/goal measure the period", { origin: "direct-human" });
			const deadline = Date.now() + 3000;
			while (Date.now() < deadline && !events.slice(beforeGoal).some((event) => event.type === "agent_settled")) {
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			await new Promise((resolve) => setTimeout(resolve, 150));
			const failureSettled = events.slice(beforeGoal).filter(
				(
					event,
				): event is Extract<RuntimeEvent, { type: "agent_settled" }> & {
					outcome?: string;
					error?: string;
				} => event.type === "agent_settled",
			);
			assert.equal(failureSettled.length, 1);
			assert.equal(faux.state.callCount, 2);
			assert.equal(failureSettled[0]?.outcome, "error");
			assert.match(failureSettled[0]?.error ?? "", /401/);
			assert.equal((failureSettled[0]?.error ?? "").includes(secret), false);
			assert.equal(goalFeature.getActivation(), "disarmed");
			const goal = goalFeature.getGoal();
			assert.ok(goal);
			assert.equal(goal.objective, "measure the period");
			assert.equal(goal.phase, "paused");
			assert.equal(goal.roundsStarted, 1);
			assert.match(goalFeature.getLastError?.() ?? "", /401/);
		} finally {
			await host.dispose();
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("O4: compaction feature flags and kernel compaction switch are independent", async () => {
	const fx = makeFixture();
	try {
		const host = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeTodo: false,
			includeAskUser: false,
			includeBackground: false,
			includeGoal: false,
			includeSubagents: false,
			includeWebResearch: false,
			includeBuiltins: false,
			includeCompaction: true,
			compactionFeatureOptions: { includeRecall: false, includeAnchor: false, includeCommand: false },
			compactionEnabled: false,
		});
		try {
			assert.equal(host.runtime.kernelCompactionEnabled, false);
			assert.equal(
				host.runtime.tools.some((tool) => tool.name === "session_recall"),
				false,
			);
			assert.equal(
				host.runtime.commands.some((command) => command.name === "compaction"),
				false,
			);
		} finally {
			await host.dispose();
		}
		const recallOnly = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeTodo: false,
			includeAskUser: false,
			includeBackground: false,
			includeGoal: false,
			includeSubagents: false,
			includeWebResearch: false,
			includeBuiltins: false,
			includeCompaction: true,
			compactionFeatureOptions: { includeAnchor: false, includeCommand: false },
		});
		try {
			assert.equal(
				recallOnly.runtime.tools.some((tool) => tool.name === "session_recall"),
				true,
			);
			assert.equal(
				recallOnly.runtime.commands.some((command) => command.name === "compaction"),
				false,
			);
		} finally {
			await recallOnly.dispose();
		}
		const commandOnly = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeTodo: false,
			includeAskUser: false,
			includeBackground: false,
			includeGoal: false,
			includeSubagents: false,
			includeWebResearch: false,
			includeBuiltins: false,
			includeCompaction: true,
			compactionFeatureOptions: { includeRecall: false, includeAnchor: false },
		});
		try {
			assert.equal(
				commandOnly.runtime.tools.some((tool) => tool.name === "session_recall"),
				false,
			);
			assert.equal(
				commandOnly.runtime.commands.some((command) => command.name === "compaction"),
				true,
			);
		} finally {
			await commandOnly.dispose();
		}
		const featureOff = await createRuntimeHost({
			cwd: fx.workspace,
			agentDir: fx.agent,
			homeDir: fx.home,
			env: isolatedEnv(fx),
			probeSandbox: () => ({ ok: true, message: "test" }),
			includeTodo: false,
			includeAskUser: false,
			includeBackground: false,
			includeGoal: false,
			includeSubagents: false,
			includeWebResearch: false,
			includeBuiltins: false,
			includeCompaction: false,
			compactionEnabled: true,
		});
		try {
			assert.equal(featureOff.runtime.kernelCompactionEnabled, true);
			assert.equal(
				featureOff.runtime.tools.some((tool) => tool.name === "session_recall"),
				false,
			);
			const { modelRuntime, model } = await createFauxModel(fx, []);
			const explicitSettings = SettingsManager.inMemory();
			await assert.rejects(
				() =>
					createRuntimeHost({
						cwd: fx.workspace,
						agentDir: fx.agent,
						homeDir: fx.home,
						env: isolatedEnv(fx),
						probeSandbox: () => ({ ok: true, message: "test" }),
						includeTodo: false,
						includeAskUser: false,
						includeBackground: false,
						includeGoal: false,
						includeSubagents: false,
						includeWebResearch: false,
						includeBuiltins: false,
						includeCompaction: false,
						compactionEnabled: false,
						session: {
							modelRuntime,
							model,
							settingsManager: explicitSettings,
							thinkingLevel: "off",
							tools: [],
						},
					}),
				/COMPACTION_SETTING_CONFLICT/,
			);
		} finally {
			await featureOff.dispose();
		}
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("An explicit CLI filter also limits nested and manual calls before permission prompts", async () => {
	const fx = makeFixture();
	let checks = 0;
	const host = await createRuntimeHost({
		cwd: fx.workspace,
		agentDir: fx.agent,
		homeDir: fx.home,
		env: isolatedEnv(fx),
		productTools: true,
		toolFilter: { tools: ["todo_write"] },
		permissionPort: {
			decide() {
				checks++;
				return { action: "deny", reason: "unexpected" };
			},
		},
		probeSandbox: () => ({ ok: true, message: "test" }),
	});
	try {
		assert.deepEqual(host.runtime.activeToolNames, ["todo_write"]);
		assert(host.runtime.tools.some((t) => t.name === "read"));
		const result = await host.runtime.executeTool("read", { path: "anything.txt" });
		assert(result.isError);
		assert.match(result.content[0]!.text, /disabled by startup options/);
		assert.equal(checks, 0);
	} finally {
		await host.dispose();
	}
});
