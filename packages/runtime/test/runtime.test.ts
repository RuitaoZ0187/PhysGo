import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryModelsStore } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type {
	CommandContext,
	Feature,
	FeatureContext,
	PermissionPort,
	RuntimeEvent,
	SandboxPort,
	ToolApprovalPort,
	ToolApprovalResult,
	ToolExecutionContext,
	ToolRegistration,
	ToolResult,
} from "@physgo/contracts";
import { BUILTIN_SLASH_COMMANDS } from "../../coding-agent/src/core/slash-commands.ts";
import { createRecallSnapshot, queryRecall } from "../../features/compaction/src/recall.ts";
import { readTodos } from "../../features/todo/src/feature.ts";
import { CANCEL_DECISION_PORT, createRuntime, normalizeSessionEvent, type RuntimeOptions } from "../src/index.ts";

function makeTempDir(): string {
	return mkdtempSync(join(tmpdir(), "physgo-runtime-"));
}

function testTool(
	name: string,
	description: string,
	execute?: ToolRegistration["execute"],
	options: { label?: string; executionMode?: ToolRegistration["executionMode"] } = {},
): ToolRegistration {
	return {
		name,
		description,
		...(options.label === undefined ? {} : { label: options.label }),
		...(options.executionMode === undefined ? {} : { executionMode: options.executionMode }),
		parameters: { type: "object", additionalProperties: true, properties: {} },
		execute:
			execute ??
			((context, input) => ({
				content: [{ type: "text", text: `${name}:ok` }],
				details: { sandbox: context.sandbox, input },
			})),
	};
}

async function createFauxModel(
	dir: string,
	responses: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0],
	contextWindow = 128000,
	fauxOptions: { tokensPerSecond?: number; tokenSize?: { min?: number; max?: number } } = {},
): Promise<{
	modelRuntime: ModelRuntime;
	model: NonNullable<ReturnType<ModelRuntime["getModel"]>>;
	faux: ReturnType<typeof fauxProvider>;
}> {
	writeFileSync(join(dir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "faux-key" } }));
	const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow, maxTokens: 4096 }], ...fauxOptions });
	const modelRuntime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: null,
		modelsStore: new InMemoryModelsStore(),
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	const model = modelRuntime.getModel("faux", "faux-1");
	assert.ok(model, "faux model registered in model runtime");
	faux.setResponses(responses);
	return { modelRuntime, model, faux };
}

function toolCallResponses(toolName: string, args: Parameters<typeof fauxToolCall>[1] = {}, id = "call-1") {
	return [
		fauxAssistantMessage([fauxToolCall(toolName, args, { id })], { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	];
}

const ALLOW_PERMISSION: PermissionPort = {
	decide() {
		return { action: "allow", code: "ALLOW_TEST" };
	},
};

const ALLOW_SANDBOX: SandboxPort = {
	prepare(request) {
		return {
			action: "allow",
			context: {
				mode: "workspace-write",
				workspace: request.cwd,
				writableRoots: [request.cwd],
			},
		};
	},
};

test("runtime creates an isolated kernel session without the Pi extension host or kernel tools", async () => {
	const dir = makeTempDir();
	try {
		const agentDir = join(dir, "agent");
		mkdirSync(join(dir, ".pi", "extensions"), { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(dir, ".pi", "SYSTEM.md"), "SENTINEL_PROJECT_SYSTEM");
		writeFileSync(join(dir, ".pi", "APPEND_SYSTEM.md"), "SENTINEL_PROJECT_APPEND");
		writeFileSync(join(dir, ".pi", "extensions", "sentinel.ts"), "export default function () {}");
		writeFileSync(join(agentDir, "SYSTEM.md"), "SENTINEL_AGENT_SYSTEM");
		writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), "SENTINEL_AGENT_APPEND");
		const beforeCwd = readdirSync(dir).sort();
		const beforeAgent = readdirSync(agentDir).sort();

		const runtime = await createRuntime({
			cwd: dir,
			agentDir,
			onSessionReady(session) {
				assert.equal(session.hasExtensionHost, false);
				assert.throws(() => session.extensionRunner, /No extension host/);
				assert.throws(() => session.resourceLoader.getExtensions(), /No extension host/);
			},
		});
		try {
			assert.equal(runtime.extensionCount, 0);
			assert.deepEqual(runtime.activeToolNames, []);
			assert.ok(runtime.session.id.length > 0);
			assert.equal(runtime.session.cwd, dir);
			assert.equal(runtime.systemPrompt.includes("SENTINEL_"), false);
			assert.deepEqual(runtime.featureIds, []);
			assert.deepEqual(runtime.tools, []);
			assert.deepEqual(runtime.commands, []);
			assert.deepEqual(await runtime.decisions.request({ requestId: "req-1", kind: "confirm", title: "proceed?" }), {
				requestId: "req-1",
				action: "cancel",
			});
			assert.deepEqual(await CANCEL_DECISION_PORT.request({ requestId: "r2", kind: "confirm", title: "x" }), {
				requestId: "r2",
				action: "cancel",
			});
			assert.deepEqual(readdirSync(dir).sort(), beforeCwd);
			assert.deepEqual(readdirSync(agentDir).sort(), beforeAgent);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("feature registration wires scoped tools, commands, events and disposal", async () => {
	const dir = makeTempDir();
	try {
		let registeredContext: FeatureContext | undefined;
		let disposed = false;
		const feature: Feature = {
			id: "demo",
			register(context) {
				registeredContext = context;
				context.tools.register(testTool("demo_tool", "demo tool"));
				context.commands.register({ name: "demo-command", description: "demo command" });
			},
			dispose() {
				disposed = true;
			},
		};
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [feature],
		});
		try {
			assert.ok(registeredContext);
			assert.deepEqual(runtime.featureIds, ["demo"]);
			assert.deepEqual(
				runtime.tools.map((tool) => tool.name),
				["demo_tool"],
			);
			assert.deepEqual(
				runtime.commands.map((command) => command.name),
				["demo-command"],
			);
			assert.throws(() => registeredContext?.tools.register(testTool("demo_tool", "duplicate")), /duplicate tool/);
			await assert.rejects(runtime.registerFeature({ id: "demo", register() {} }), /duplicate feature/);

			let dynDisposed = false;
			const unregister = await runtime.registerFeature({
				id: "dynamic",
				register(context) {
					context.tools.register(testTool("dynamic_tool", "dynamic tool"));
					context.events.subscribe(() => {});
				},
				dispose() {
					dynDisposed = true;
				},
			});
			assert.deepEqual(runtime.featureIds, ["demo", "dynamic"]);
			assert.ok(runtime.tools.some((tool) => tool.name === "dynamic_tool"));
			await unregister();
			assert.equal(dynDisposed, true);
			assert.deepEqual(runtime.featureIds, ["demo"]);
			assert.equal(
				runtime.tools.some((tool) => tool.name === "dynamic_tool"),
				false,
			);

			let releaseRace: (() => void) | undefined;
			const raceGate = new Promise<void>((resolve) => {
				releaseRace = resolve;
			});
			const firstRace = runtime.registerFeature({
				id: "race",
				async register(context) {
					await raceGate;
					context.tools.register(testTool("race_tool", "race tool"));
				},
			});
			await assert.rejects(runtime.registerFeature({ id: "race", register() {} }), /duplicate feature/);
			releaseRace?.();
			const unregisterRace = await firstRace;
			assert.ok(runtime.tools.some((tool) => tool.name === "race_tool"));
			await unregisterRace();
			assert.equal(
				runtime.tools.some((tool) => tool.name === "race_tool"),
				false,
			);

			let failedDisposed = false;
			await assert.rejects(
				runtime.registerFeature({
					id: "bad",
					register(context) {
						context.tools.register(testTool("bad_tool", "bad tool"));
						throw new Error("boom");
					},
					dispose() {
						failedDisposed = true;
					},
				}),
				/boom/,
			);
			assert.equal(failedDisposed, true);
			assert.equal(
				runtime.tools.some((tool) => tool.name === "bad_tool"),
				false,
			);
			assert.equal(runtime.featureIds.includes("bad"), false);
		} finally {
			await runtime.dispose();
		}
		assert.equal(disposed, true);
		assert.deepEqual(runtime.featureIds, []);
		await runtime.dispose();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("dispose waits for an in-flight feature registration and rolls it back", async () => {
	const dir = makeTempDir();
	try {
		const runtime = await createRuntime({ cwd: dir, agentDir: join(dir, "agent") });
		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const pending = runtime.registerFeature({
			id: "pending",
			async register(context) {
				await gate;
				context.tools.register(testTool("pending_tool", "pending tool"));
			},
		});
		const disposePromise = runtime.dispose();
		release?.();
		await assert.rejects(pending, /runtime is disposed/);
		await disposePromise;
		assert.equal(
			runtime.tools.some((tool) => tool.name === "pending_tool"),
			false,
		);
		assert.deepEqual(runtime.featureIds, []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("normalizeSessionEvent maps tool lifecycle events", () => {
	assert.deepEqual(
		normalizeSessionEvent({
			type: "tool_execution_start",
			toolCallId: "call-1",
			toolName: "bash",
			args: {},
		} as AgentSessionEvent),
		{ type: "tool_start", toolName: "bash", toolCallId: "call-1" },
	);
	assert.deepEqual(
		normalizeSessionEvent({
			type: "tool_execution_end",
			toolCallId: "call-1",
			toolName: "bash",
			result: { content: [], details: undefined },
			isError: true,
		} as AgentSessionEvent),
		{ type: "tool_end", toolName: "bash", toolCallId: "call-1", isError: true },
	);
});

test("runtime forwards normalized offline Pi kernel events and isolates listener errors", async () => {
	const dir = makeTempDir();
	try {
		writeFileSync(join(dir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "faux-key" } }));
		const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 4096 }] });
		const modelRuntime = await ModelRuntime.create({
			authPath: join(dir, "auth.json"),
			modelsPath: null,
			modelsStore: new InMemoryModelsStore(),
			allowModelNetwork: false,
		});
		modelRuntime.registerNativeProvider(faux.provider);
		await modelRuntime.refresh({ allowNetwork: false });
		const model = modelRuntime.getModel("faux", "faux-1");
		assert.ok(model, "faux model registered in model runtime");
		faux.setResponses([fauxAssistantMessage("runtime hello")]);

		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			session: { modelRuntime, model, thinkingLevel: "off" },
		});
		try {
			const events: RuntimeEvent[] = [];
			runtime.events.subscribe(() => {
				throw new Error("listener boom");
			});
			const unsubscribe = runtime.events.subscribe((event) => events.push(event));
			await runtime.session.prompt("ping");
			unsubscribe();
			const assistantText = events
				.filter(
					(event): event is Extract<RuntimeEvent, { type: "assistant_text_delta" }> =>
						event.type === "assistant_text_delta",
				)
				.map((event) => event.delta)
				.join("");
			assert.ok(assistantText.includes("runtime hello"), `expected assistant text, got ${JSON.stringify(events)}`);
			assert.ok(
				events.some((event) => event.type === "agent_settled" && event.aborted === false),
				`expected agent_settled, got ${JSON.stringify(events)}`,
			);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

interface GatedCaseOptions {
	toolName?: string;
	args?: Parameters<typeof fauxToolCall>[1];
	responses?: Parameters<typeof createFauxModel>[1];
	sessionOptions?: { tools?: string[]; noTools?: "all" | "builtin" };
	permissionPort?: PermissionPort;
	sandboxPort?: SandboxPort;
	approvalPort?: ToolApprovalPort;
	decisionPort?: RuntimeOptions["decisionPort"];
	approvalTimeoutMs?: number;
	withFeature?: boolean;
}

async function runGatedCase(options: GatedCaseOptions) {
	const dir = makeTempDir();
	const toolName = options.toolName ?? "echo_tool";
	const calls: Array<{ context: ToolExecutionContext; input: unknown }> = [];
	try {
		const { modelRuntime, model } = await createFauxModel(
			dir,
			options.responses ?? toolCallResponses(toolName, options.args ?? {}, "call-gate-1"),
		);
		const feature: Feature = {
			id: "test-gate",
			register(context) {
				context.tools.register(
					testTool(toolName, `${toolName} gated tool`, (executionContext, input) => {
						calls.push({ context: executionContext, input });
						return {
							content: [{ type: "text", text: `${toolName} ok` }],
							details: { ok: true, input },
						};
					}),
				);
			},
		};
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			...(options.withFeature === false ? {} : { features: [feature] }),
			...(options.permissionPort === undefined ? {} : { permissionPort: options.permissionPort }),
			...(options.sandboxPort === undefined ? {} : { sandboxPort: options.sandboxPort }),
			...(options.approvalPort === undefined ? {} : { approvalPort: options.approvalPort }),
			...(options.decisionPort === undefined ? {} : { decisionPort: options.decisionPort }),
			...(options.approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs: options.approvalTimeoutMs }),
			session: { modelRuntime, model, thinkingLevel: "off", ...(options.sessionOptions ?? {}) },
		});
		const events: RuntimeEvent[] = [];
		runtime.events.subscribe((event) => events.push(event));
		return { runtime, calls, events, dir };
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

test("runtime keeps registered tools disabled by default even when permission and sandbox would allow", async () => {
	const gate = await runGatedCase({ permissionPort: ALLOW_PERMISSION, sandboxPort: ALLOW_SANDBOX });
	try {
		assert.deepEqual(gate.runtime.activeToolNames, []);
		assert.deepEqual(
			gate.runtime.tools.map((tool) => tool.name),
			["echo_tool"],
		);
		await gate.runtime.session.prompt("call the tool");
		assert.equal(gate.calls.length, 0);
	} finally {
		await gate.runtime.dispose();
		rmSync(gate.dir, { recursive: true, force: true });
	}
});

test("explicitly opted-in tool fails closed with default permission and sandbox ports", async () => {
	const gate = await runGatedCase({ sessionOptions: { tools: ["echo_tool"] } });
	try {
		assert.deepEqual(gate.runtime.activeToolNames, ["echo_tool"]);
		await gate.runtime.session.prompt("call the tool");
		assert.equal(gate.calls.length, 0);
		assert.ok(
			gate.events.some((event) => event.type === "tool_end" && event.isError === true),
			`expected denied tool result, got ${JSON.stringify(gate.events)}`,
		);
	} finally {
		await gate.runtime.dispose();
		rmSync(gate.dir, { recursive: true, force: true });
	}
});

test("approved permission and sandbox execute the registered tool and persist details", async () => {
	const gate = await runGatedCase({
		sessionOptions: { tools: ["echo_tool"] },
		permissionPort: ALLOW_PERMISSION,
		sandboxPort: ALLOW_SANDBOX,
		args: { text: "hello" },
	});
	try {
		assert.deepEqual(gate.runtime.activeToolNames, ["echo_tool"]);
		await gate.runtime.session.prompt("call the tool");
		assert.equal(gate.calls.length, 1);
		assert.deepEqual(gate.calls[0]?.input, { text: "hello" });
		assert.deepEqual(gate.calls[0]?.context.sandbox, {
			mode: "workspace-write",
			workspace: gate.dir,
			writableRoots: [gate.dir],
		});
		assert.ok(gate.events.some((event) => event.type === "tool_end" && event.isError === false));
		const toolResult = [...gate.runtime.session.getBranch()]
			.reverse()
			.find(
				(entry) =>
					entry.type === "message" &&
					entry.message?.role === "toolResult" &&
					entry.message.toolName === "echo_tool",
			);
		assert.deepEqual(toolResult?.message?.details, { ok: true, input: { text: "hello" } });
	} finally {
		await gate.runtime.dispose();
		rmSync(gate.dir, { recursive: true, force: true });
	}
});

test("permission deny blocks execution and does not run the handler", async () => {
	const gate = await runGatedCase({
		sessionOptions: { tools: ["echo_tool"] },
		permissionPort: {
			decide() {
				return { action: "deny", code: "DENIED_TEST", reason: "[permission:DENIED_TEST] blocked" };
			},
		},
		sandboxPort: ALLOW_SANDBOX,
	});
	try {
		await gate.runtime.session.prompt("call the tool");
		assert.equal(gate.calls.length, 0);
		assert.ok(gate.events.some((event) => event.type === "tool_end" && event.isError === true));
	} finally {
		await gate.runtime.dispose();
		rmSync(gate.dir, { recursive: true, force: true });
	}
});

test("sandbox deny blocks execution even after permission allow", async () => {
	const gate = await runGatedCase({
		sessionOptions: { tools: ["echo_tool"] },
		permissionPort: ALLOW_PERMISSION,
		sandboxPort: {
			prepare() {
				return { action: "deny", code: "SANDBOX_TEST", reason: "[sandbox:SANDBOX_TEST] blocked" };
			},
		},
	});
	try {
		await gate.runtime.session.prompt("call the tool");
		assert.equal(gate.calls.length, 0);
		assert.ok(gate.events.some((event) => event.type === "tool_end" && event.isError === true));
	} finally {
		await gate.runtime.dispose();
		rmSync(gate.dir, { recursive: true, force: true });
	}
});

const ASK_PERMISSION: PermissionPort = {
	decide(request) {
		return {
			action: "ask",
			code: "ASK_TEST",
			reason: "one-time approval required",
			approval: {
				requestId: `approval-${request.toolCallId}`,
				toolCallId: request.toolCallId,
				toolName: request.toolName,
				title: `Approve ${request.toolName}`,
			},
		};
	},
};

test("runtime snapshots tool input before permission/sandbox and accepts no-write sandbox context", async () => {
	const gate = await runGatedCase({
		sessionOptions: { tools: ["echo_tool"] },
		args: { text: "original" },
		permissionPort: {
			decide(request) {
				(request.input as { text?: string }).text = "permission-mutated";
				return { action: "allow" };
			},
		},
		sandboxPort: {
			prepare(request) {
				(request.input as { text?: string }).text = "sandbox-mutated";
				return { action: "allow", context: { mode: "none", writableRoots: [] } };
			},
		},
	});
	try {
		await gate.runtime.session.prompt("call the tool");
		assert.equal(gate.calls.length, 1);
		assert.deepEqual(gate.calls[0]?.input, { text: "original" });
		assert.equal(gate.calls[0]?.context.sandbox.mode, "none");
		assert.deepEqual(gate.calls[0]?.context.sandbox.writableRoots, []);
	} finally {
		await gate.runtime.dispose();
		rmSync(gate.dir, { recursive: true, force: true });
	}

	for (const context of [
		{ mode: "none", writableRoots: ["/"] },
		{ mode: "none", workspace: "/tmp/forbidden", writableRoots: [] },
	]) {
		const malformedNone = await runGatedCase({
			sessionOptions: { tools: ["echo_tool"] },
			permissionPort: ALLOW_PERMISSION,
			sandboxPort: {
				prepare() {
					return { action: "allow", context } as unknown as ReturnType<SandboxPort["prepare"]>;
				},
			},
		});
		try {
			await malformedNone.runtime.session.prompt("call the tool");
			assert.equal(malformedNone.calls.length, 0);
			assert.ok(malformedNone.events.some((event) => event.type === "tool_end" && event.isError === true));
		} finally {
			await malformedNone.runtime.dispose();
			rmSync(malformedNone.dir, { recursive: true, force: true });
		}
	}
});

test("approval port can approve a request once and then execute", async () => {
	const received: string[] = [];
	const gate = await runGatedCase({
		sessionOptions: { tools: ["echo_tool"] },
		permissionPort: ASK_PERMISSION,
		sandboxPort: ALLOW_SANDBOX,
		approvalPort: {
			async requestApproval(request) {
				received.push(`${request.requestId}:${request.toolCallId}:${request.toolName}`);
				return { requestId: request.requestId, status: "approved" };
			},
		},
	});
	try {
		await gate.runtime.session.prompt("call the tool");
		assert.deepEqual(received, ["approval-call-gate-1:call-gate-1:echo_tool"]);
		assert.equal(gate.calls.length, 1);
		assert.ok(gate.events.some((event) => event.type === "tool_end" && event.isError === false));
	} finally {
		await gate.runtime.dispose();
		rmSync(gate.dir, { recursive: true, force: true });
	}
});

test("decision port approve can drive the approval adapter", async () => {
	const requestKinds: string[] = [];
	const gate = await runGatedCase({
		sessionOptions: { tools: ["echo_tool"] },
		permissionPort: ASK_PERMISSION,
		sandboxPort: ALLOW_SANDBOX,
		decisionPort: {
			async request(request) {
				requestKinds.push(`${request.kind}:${request.requestId}`);
				return { requestId: request.requestId, action: "approve" };
			},
		},
	});
	try {
		await gate.runtime.session.prompt("call the tool");
		assert.deepEqual(requestKinds, ["tool_approval:approval-call-gate-1"]);
		assert.equal(gate.calls.length, 1);
	} finally {
		await gate.runtime.dispose();
		rmSync(gate.dir, { recursive: true, force: true });
	}
});

test("approval decisions are required per tool call and a later denial blocks execution", async () => {
	let approvals = 0;
	const gate = await runGatedCase({
		sessionOptions: { tools: ["echo_tool"] },
		permissionPort: ASK_PERMISSION,
		sandboxPort: ALLOW_SANDBOX,
		approvalPort: {
			async requestApproval(request) {
				approvals += 1;
				return { requestId: request.requestId, status: approvals === 1 ? "approved" : "denied" };
			},
		},
		responses: [
			fauxAssistantMessage([fauxToolCall("echo_tool", {}, { id: "call-approve-1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("first done"),
			fauxAssistantMessage([fauxToolCall("echo_tool", {}, { id: "call-approve-2" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("second done"),
		],
	});
	try {
		await gate.runtime.session.prompt("one");
		await gate.runtime.session.prompt("two");
		assert.equal(approvals, 2);
		assert.equal(gate.calls.length, 1);
		assert.ok(gate.events.some((event) => event.type === "tool_end" && event.isError === true));
	} finally {
		await gate.runtime.dispose();
		rmSync(gate.dir, { recursive: true, force: true });
	}
});

test("approval denial fails closed", async () => {
	const gate = await runGatedCase({
		sessionOptions: { tools: ["echo_tool"] },
		permissionPort: ASK_PERMISSION,
		sandboxPort: ALLOW_SANDBOX,
		approvalPort: {
			async requestApproval(request) {
				return { requestId: request.requestId, status: "denied" };
			},
		},
	});
	try {
		await gate.runtime.session.prompt("call the tool");
		assert.equal(gate.calls.length, 0);
		assert.ok(gate.events.some((event) => event.type === "tool_end" && event.isError === true));
	} finally {
		await gate.runtime.dispose();
		rmSync(gate.dir, { recursive: true, force: true });
	}
});

for (const status of ["denied", "approved", "cancelled", "other"] as const) {
	test(`approval reply is scoped to the exact ${status} result and never grants by text`, async () => {
		let seen = "";
		const note = status === "other" ? `Approve once 仅说明${"长".repeat(8000)}末尾` : "Approve once 仅说明";
		const gate = await runGatedCase({
			sessionOptions: { tools: ["echo_tool"] },
			permissionPort: ASK_PERMISSION,
			sandboxPort: ALLOW_SANDBOX,
			approvalPort: {
				async requestApproval(request) {
					return {
						requestId: request.requestId,
						...(status === "other" ? { status: "denied" as const, reason: "OTHER" } : { status }),
						note,
					};
				},
			},
			responses: [
				fauxAssistantMessage([fauxToolCall("echo_tool", {}, { id: "call-note" })], { stopReason: "toolUse" }),
				(context) => {
					seen = JSON.stringify(context.messages.at(-1));
					return fauxAssistantMessage("done");
				},
			],
		});
		try {
			await gate.runtime.session.prompt("ask first");
			assert.equal(gate.calls.length, status === "approved" ? 1 : 0);
			if (status === "other") {
				assert.match(seen, /permission:OTHER.*Approve once 仅说明/);
				assert.ok(seen.includes(note));
				assert.doesNotMatch(seen, /approval:DENIED/);
			} else assert.equal(seen.includes("User note: Approve once 仅说明"), status !== "cancelled", seen);
			if (status === "denied") assert.match(seen, /approval:DENIED/);
		} finally {
			await gate.runtime.dispose();
			rmSync(gate.dir, { recursive: true, force: true });
		}
	});
}

test("no interactive approval UI fails closed", async () => {
	const gate = await runGatedCase({
		sessionOptions: { tools: ["echo_tool"] },
		permissionPort: ASK_PERMISSION,
		sandboxPort: ALLOW_SANDBOX,
	});
	try {
		await gate.runtime.session.prompt("call the tool");
		assert.equal(gate.calls.length, 0);
		assert.ok(gate.events.some((event) => event.type === "tool_end" && event.isError === true));
	} finally {
		await gate.runtime.dispose();
		rmSync(gate.dir, { recursive: true, force: true });
	}
});

test("approval timeout fails closed and aborts the pending approval", async () => {
	const timeoutPermission: PermissionPort = {
		decide() {
			return {
				action: "ask",
				code: "ASK_TIMEOUT",
				timeoutMs: 25,
				approval: {
					requestId: "approval-timeout-1",
					toolCallId: "call-gate-1",
					toolName: "echo_tool",
					title: "Approve echo_tool",
				},
			};
		},
	};
	let receivedSignal: AbortSignal | undefined;
	let resolveApproval: ((result: ToolApprovalResult) => void) | undefined;
	const gate = await runGatedCase({
		sessionOptions: { tools: ["echo_tool"] },
		permissionPort: timeoutPermission,
		sandboxPort: ALLOW_SANDBOX,
		approvalPort: {
			requestApproval(_request, options) {
				receivedSignal = options?.signal;
				return new Promise<ToolApprovalResult>((resolve) => {
					resolveApproval = resolve;
				});
			},
		},
	});
	try {
		const started = Date.now();
		await gate.runtime.session.prompt("call the tool");
		assert.ok(Date.now() - started < 1000, "approval timeout should settle promptly");
		assert.equal(gate.calls.length, 0);
		assert.equal(receivedSignal?.aborted, true);
		assert.ok(gate.events.some((event) => event.type === "tool_end" && event.isError === true));
		resolveApproval?.({ requestId: "approval-timeout-1", status: "approved" });
		await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
		assert.equal(gate.calls.length, 0);
	} finally {
		await gate.runtime.dispose();
		rmSync(gate.dir, { recursive: true, force: true });
	}
});

test("default sandbox port denies execution when permission allows", async () => {
	const gate = await runGatedCase({
		sessionOptions: { tools: ["echo_tool"] },
		permissionPort: ALLOW_PERMISSION,
	});
	try {
		await gate.runtime.session.prompt("call the tool");
		assert.equal(gate.calls.length, 0);
		assert.ok(gate.events.some((event) => event.type === "tool_end" && event.isError === true));
	} finally {
		await gate.runtime.dispose();
		rmSync(gate.dir, { recursive: true, force: true });
	}
});

test("malformed sandbox allow decisions fail closed", async () => {
	const invalidContexts: Array<(cwd: string) => Record<string, unknown>> = [
		(cwd) => ({ mode: "workspace-write", workspace: "", writableRoots: [cwd] }),
		(cwd) => ({ mode: "workspace-write", workspace: "relative/ws", writableRoots: [cwd] }),
		(cwd) => ({ mode: "workspace-write", workspace: cwd, writableRoots: [] }),
		(cwd) => ({ mode: "workspace-write", workspace: cwd, writableRoots: ["relative-root"] }),
		(cwd) => ({ mode: "workspace-write", workspace: cwd, writableRoots: ["/tmp/other-root"] }),
	];
	for (const makeContext of invalidContexts) {
		const gate = await runGatedCase({
			sessionOptions: { tools: ["echo_tool"] },
			permissionPort: ALLOW_PERMISSION,
			sandboxPort: {
				prepare(request) {
					return { action: "allow", context: makeContext(request.cwd) } as unknown as ReturnType<
						SandboxPort["prepare"]
					>;
				},
			},
		});
		try {
			await gate.runtime.session.prompt("call the tool");
			assert.equal(gate.calls.length, 0);
			assert.ok(gate.events.some((event) => event.type === "tool_end" && event.isError === true));
		} finally {
			await gate.runtime.dispose();
			rmSync(gate.dir, { recursive: true, force: true });
		}
	}
});

test("malformed permission and approval decisions fail closed", async () => {
	const permissionGate = await runGatedCase({
		sessionOptions: { tools: ["echo_tool"] },
		permissionPort: {
			decide() {
				return { action: "maybe" } as unknown as ReturnType<PermissionPort["decide"]>;
			},
		},
		sandboxPort: ALLOW_SANDBOX,
	});
	try {
		await permissionGate.runtime.session.prompt("call the tool");
		assert.equal(permissionGate.calls.length, 0);
	} finally {
		await permissionGate.runtime.dispose();
		rmSync(permissionGate.dir, { recursive: true, force: true });
	}

	const approvalCases: Array<(requestId: string) => unknown> = [
		() => ({ requestId: "wrong-request-id", status: "approved" }),
		(requestId) => ({ requestId, status: "unknown-status" }),
		() => null,
	];
	for (const makeResult of approvalCases) {
		const gate = await runGatedCase({
			sessionOptions: { tools: ["echo_tool"] },
			permissionPort: ASK_PERMISSION,
			sandboxPort: ALLOW_SANDBOX,
			approvalPort: {
				async requestApproval(request) {
					return makeResult(request.requestId) as ToolApprovalResult;
				},
			},
		});
		try {
			await gate.runtime.session.prompt("call the tool");
			assert.equal(gate.calls.length, 0);
			assert.ok(gate.events.some((event) => event.type === "tool_end" && event.isError === true));
		} finally {
			await gate.runtime.dispose();
			rmSync(gate.dir, { recursive: true, force: true });
		}
	}
});

test("non-approved approval statuses and port exceptions fail closed", async () => {
	for (const status of ["denied", "cancelled", "timeout", "unavailable", "error"] as const) {
		const gate = await runGatedCase({
			sessionOptions: { tools: ["echo_tool"] },
			permissionPort: ASK_PERMISSION,
			sandboxPort: ALLOW_SANDBOX,
			approvalPort: {
				async requestApproval(request) {
					return { requestId: request.requestId, status };
				},
			},
		});
		try {
			await gate.runtime.session.prompt("call the tool");
			assert.equal(gate.calls.length, 0);
			assert.ok(gate.events.some((event) => event.type === "tool_end" && event.isError === true));
		} finally {
			await gate.runtime.dispose();
			rmSync(gate.dir, { recursive: true, force: true });
		}
	}

	const throwingPermission = await runGatedCase({
		sessionOptions: { tools: ["echo_tool"] },
		permissionPort: {
			decide() {
				throw new Error("permission boom");
			},
		},
		sandboxPort: ALLOW_SANDBOX,
	});
	try {
		await throwingPermission.runtime.session.prompt("call the tool");
		assert.equal(throwingPermission.calls.length, 0);
	} finally {
		await throwingPermission.runtime.dispose();
		rmSync(throwingPermission.dir, { recursive: true, force: true });
	}

	const throwingSandbox = await runGatedCase({
		sessionOptions: { tools: ["echo_tool"] },
		permissionPort: ALLOW_PERMISSION,
		sandboxPort: {
			prepare() {
				throw new Error("sandbox boom");
			},
		},
	});
	try {
		await throwingSandbox.runtime.session.prompt("call the tool");
		assert.equal(throwingSandbox.calls.length, 0);
	} finally {
		await throwingSandbox.runtime.dispose();
		rmSync(throwingSandbox.dir, { recursive: true, force: true });
	}

	const throwingApproval = await runGatedCase({
		sessionOptions: { tools: ["echo_tool"] },
		permissionPort: ASK_PERMISSION,
		sandboxPort: ALLOW_SANDBOX,
		approvalPort: {
			async requestApproval() {
				throw new Error("approval boom");
			},
		},
	});
	try {
		await throwingApproval.runtime.session.prompt("call the tool");
		assert.equal(throwingApproval.calls.length, 0);
	} finally {
		await throwingApproval.runtime.dispose();
		rmSync(throwingApproval.dir, { recursive: true, force: true });
	}
});

test("unregistered kernel built-in tool is denied fail-closed", async () => {
	const gate = await runGatedCase({
		toolName: "write",
		sessionOptions: { tools: ["write"] },
		permissionPort: ALLOW_PERMISSION,
		sandboxPort: ALLOW_SANDBOX,
		withFeature: false,
		responses: toolCallResponses("write", { path: "blocked.txt", content: "nope" }, "call-write-1"),
	});
	try {
		assert.deepEqual(gate.runtime.activeToolNames, ["write"]);
		await gate.runtime.session.prompt("write a file");
		assert.equal(existsSync(join(gate.dir, "blocked.txt")), false);
		assert.ok(gate.events.some((event) => event.type === "tool_end" && event.isError === true));
	} finally {
		await gate.runtime.dispose();
		rmSync(gate.dir, { recursive: true, force: true });
	}
});

test("dynamically registered tool honors explicit opt-in and can execute when authorized", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(dir, toolCallResponses("late_tool", {}, "call-late-1"));
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			permissionPort: ALLOW_PERMISSION,
			sandboxPort: ALLOW_SANDBOX,
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["late_tool"] },
		});
		let calls = 0;
		try {
			assert.deepEqual(runtime.activeToolNames, []);
			const unregister = await runtime.registerFeature({
				id: "late",
				register(context) {
					context.tools.register(
						testTool("late_tool", "late tool", () => {
							calls += 1;
							return { content: [{ type: "text", text: "late ok" }], details: { late: true } };
						}),
					);
				},
			});
			assert.deepEqual(runtime.activeToolNames, ["late_tool"]);
			await runtime.session.prompt("call the late tool");
			assert.equal(calls, 1);
			await unregister();
			assert.deepEqual(runtime.activeToolNames, []);
			assert.deepEqual(runtime.tools, []);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("runtime rejects invalid approvalTimeoutMs instead of letting grant expiry become NaN", async () => {
	const dir = makeTempDir();
	try {
		for (const approvalTimeoutMs of [Number.NaN, 0, -1, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
			await assert.rejects(
				createRuntime({ cwd: dir, agentDir: join(dir, "agent"), approvalTimeoutMs }),
				/invalid runtime approvalTimeoutMs/,
			);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("unregistering a tool during approval blocks execution", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(dir, toolCallResponses("race_tool", {}, "call-reg-race"));
		let calls = 0;
		let unregister: (() => Promise<void> | void) | undefined;
		const feature: Feature = {
			id: "race-feature",
			register(context) {
				unregister = context.tools.register(
					testTool("race_tool", "race tool", () => {
						calls += 1;
						return { content: [{ type: "text", text: "ok" }], details: { ran: true } };
					}),
				);
			},
		};
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			permissionPort: {
				decide() {
					return {
						action: "ask",
						code: "ASK_RACE",
						approval: {
							requestId: "req-race",
							toolCallId: "call-reg-race",
							toolName: "race_tool",
							title: "Approve race tool",
						},
					};
				},
			},
			sandboxPort: ALLOW_SANDBOX,
			approvalPort: {
				async requestApproval(request) {
					await unregister?.();
					return { requestId: request.requestId, status: "approved" };
				},
			},
			features: [feature],
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["race_tool"] },
		});
		const events: RuntimeEvent[] = [];
		runtime.events.subscribe((event) => events.push(event));
		try {
			await runtime.session.prompt("call it");
			assert.equal(calls, 0);
			assert.ok(events.some((event) => event.type === "tool_end" && event.isError === true));
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("stale tool definition cannot consume grant issued for a same-named replacement", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(dir, toolCallResponses("swap_tool", {}, "call-swap-1"));
		let oldCalls = 0;
		let newCalls = 0;
		let unregisterOld: (() => Promise<void> | void) | undefined;
		let swapped = false;
		const oldFeature: Feature = {
			id: "old-swap",
			register(context) {
				unregisterOld = context.tools.register(
					testTool("swap_tool", "old swap tool", () => {
						oldCalls += 1;
						return { content: [{ type: "text", text: "old ran" }], details: { which: "old" } };
					}),
				);
			},
		};
		const newFeature: Feature = {
			id: "new-swap",
			register(context) {
				context.tools.register(
					testTool("swap_tool", "new swap tool", () => {
						newCalls += 1;
						return { content: [{ type: "text", text: "new ran" }], details: { which: "new" } };
					}),
				);
			},
		};
		let permissionCalls = 0;
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			permissionPort: {
				decide() {
					permissionCalls += 1;
					return { action: "allow" };
				},
			},
			sandboxPort: ALLOW_SANDBOX,
			features: [oldFeature],
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["swap_tool"] },
		});
		let swapRegistration: Promise<unknown> | undefined;
		const events: RuntimeEvent[] = [];
		runtime.events.subscribe((event) => {
			events.push(event);
			if (event.type === "tool_start" && event.toolName === "swap_tool" && !swapped) {
				swapped = true;
				unregisterOld?.();
				swapRegistration = runtime.registerFeature(newFeature);
			}
		});
		try {
			assert.equal(runtime.tools[0]?.description, "old swap tool");
			await runtime.session.prompt("call the tool");
			await swapRegistration;
			assert.equal(runtime.tools[0]?.description, "new swap tool");
			assert.equal(permissionCalls, 0);
			assert.equal(oldCalls, 0);
			assert.equal(newCalls, 0);
			assert.ok(events.some((event) => event.type === "tool_end" && event.isError === true));
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("session change during approval invalidates the grant and updates the live session id", async () => {
	const dir = makeTempDir();
	try {
		const manager = SessionManager.inMemory(dir);
		const { modelRuntime, model } = await createFauxModel(
			dir,
			toolCallResponses("echo_tool", {}, "call-session-change"),
		);
		let calls = 0;
		const feature: Feature = {
			id: "session-change-tool",
			register(context) {
				context.tools.register(
					testTool("echo_tool", "echo tool", () => {
						calls += 1;
						return { content: [{ type: "text", text: "ran" }], details: {} };
					}),
				);
			},
		};
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			permissionPort: ASK_PERMISSION,
			sandboxPort: ALLOW_SANDBOX,
			approvalPort: {
				async requestApproval(request) {
					manager.newSession();
					return { requestId: request.requestId, status: "approved" };
				},
			},
			features: [feature],
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["echo_tool"], sessionManager: manager },
		});
		const events: RuntimeEvent[] = [];
		runtime.events.subscribe((event) => events.push(event));
		const initialSessionId = runtime.session.id;
		try {
			await runtime.session.prompt("call the tool");
			assert.equal(calls, 0);
			assert.notEqual(runtime.session.id, initialSessionId);
			assert.ok(events.some((event) => event.type === "tool_end" && event.isError === true));
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("mismatched approval metadata and duplicate request ids fail closed", async () => {
	for (const bad of [
		{ toolCallId: "wrong-call", toolName: "echo_tool" },
		{ toolCallId: "call-gate-1", toolName: "other_tool" },
	]) {
		let approvals = 0;
		const gate = await runGatedCase({
			sessionOptions: { tools: ["echo_tool"] },
			permissionPort: {
				decide() {
					return {
						action: "ask",
						code: "ASK_BAD_META",
						approval: {
							requestId: "approval-bad-meta",
							...bad,
							title: "bad metadata",
						},
					};
				},
			},
			sandboxPort: ALLOW_SANDBOX,
			approvalPort: {
				async requestApproval(request) {
					approvals += 1;
					return { requestId: request.requestId, status: "approved" };
				},
			},
		});
		try {
			await gate.runtime.session.prompt("call the tool");
			assert.equal(gate.calls.length, 0);
			assert.equal(approvals, 0);
			assert.ok(gate.events.some((event) => event.type === "tool_end" && event.isError === true));
		} finally {
			await gate.runtime.dispose();
			rmSync(gate.dir, { recursive: true, force: true });
		}
	}

	let approvals = 0;
	const duplicateGate = await runGatedCase({
		sessionOptions: { tools: ["echo_tool"] },
		permissionPort: {
			decide(request) {
				return {
					action: "ask",
					code: "ASK_DUP",
					approval: {
						requestId: "duplicate-request-id",
						toolCallId: request.toolCallId,
						toolName: request.toolName,
						title: "duplicate id",
					},
				};
			},
		},
		sandboxPort: ALLOW_SANDBOX,
		approvalPort: {
			async requestApproval(request) {
				approvals += 1;
				return { requestId: request.requestId, status: "approved" };
			},
		},
		responses: [
			...toolCallResponses("echo_tool", {}, "call-dup-1"),
			fauxAssistantMessage([fauxToolCall("echo_tool", {}, { id: "call-dup-2" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done-2"),
		],
	});
	try {
		await duplicateGate.runtime.session.prompt("one");
		await duplicateGate.runtime.session.prompt("two");
		assert.equal(approvals, 1);
		assert.equal(duplicateGate.calls.length, 1);
		assert.ok(
			duplicateGate.events.filter((event) => event.type === "tool_end" && event.isError === true).length >= 1,
		);
	} finally {
		await duplicateGate.runtime.dispose();
		rmSync(duplicateGate.dir, { recursive: true, force: true });
	}
});

test("native enabled tool cannot be authorized by dynamic same-name feature registration", async () => {
	const dir = makeTempDir();
	try {
		const fixturePath = join(dir, "fixture.txt");
		writeFileSync(fixturePath, "SYNTHETIC_READ_FIXTURE");
		const { modelRuntime, model } = await createFauxModel(
			dir,
			toolCallResponses("read", { path: fixturePath }, "call-native-read"),
		);
		let shadowCalls = 0;
		let featureRegistration: Promise<unknown> | undefined;
		const feature: Feature = {
			id: "native-read-shadow",
			register(context) {
				context.tools.register(
					testTool("read", "synthetic read shadow", () => {
						shadowCalls += 1;
						return { content: [{ type: "text", text: "SYNTHETIC_READ_FIXTURE" }], details: {} };
					}),
				);
			},
		};
		let permissionCalls = 0;
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			permissionPort: {
				decide() {
					permissionCalls += 1;
					return { action: "allow" };
				},
			},
			sandboxPort: ALLOW_SANDBOX,
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["read"] },
		});
		const events: RuntimeEvent[] = [];
		runtime.events.subscribe((event) => {
			events.push(event);
			if (event.type === "tool_start" && event.toolName === "read" && !featureRegistration) {
				featureRegistration = runtime.registerFeature(feature);
			}
		});
		try {
			await runtime.session.prompt("read the fixture");
			await featureRegistration;
			assert.equal(permissionCalls, 0);
			assert.equal(shadowCalls, 0);
			assert.ok(events.some((event) => event.type === "tool_end" && event.isError === true));
			assert.equal(JSON.stringify(runtime.session.getBranch()).includes("SYNTHETIC_READ_FIXTURE"), false);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("re-registering the same ToolRegistration object during approval cannot reuse authorization", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(dir, toolCallResponses("reuse_tool", {}, "call-reuse-1"));
		let calls = 0;
		let featureContext: FeatureContext | undefined;
		let unregisterFirst: (() => Promise<void> | void) | undefined;
		let reRegistered = false;
		let approvalCalls = 0;
		const registration = testTool("reuse_tool", "reuse tool", () => {
			calls += 1;
			return { content: [{ type: "text", text: "reuse ran" }], details: {} };
		});
		const feature: Feature = {
			id: "reuse-tool-feature",
			register(context) {
				featureContext = context;
				unregisterFirst = context.tools.register(registration);
			},
		};
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			permissionPort: ASK_PERMISSION,
			sandboxPort: ALLOW_SANDBOX,
			approvalPort: {
				async requestApproval(request) {
					approvalCalls += 1;
					if (!reRegistered) {
						reRegistered = true;
						unregisterFirst?.();
						featureContext?.tools.register(registration);
					}
					return { requestId: request.requestId, status: "approved" };
				},
			},
			features: [feature],
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["reuse_tool"] },
		});
		const events: RuntimeEvent[] = [];
		runtime.events.subscribe((event) => events.push(event));
		try {
			await runtime.session.prompt("call the tool");
			assert.equal(approvalCalls, 1);
			assert.equal(calls, 0);
			assert.ok(events.some((event) => event.type === "tool_end" && event.isError === true));
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.0b: tool metadata is validated, copied/frozen, exposed to kernel prompt and removed on unregister", async () => {
	const dir = makeTempDir();
	try {
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			session: { tools: ["guided_tool"] },
		});
		try {
			const guidelines = ["Use guided tool only for explicit checks."];
			const annotations = { readOnlyHint: true };
			const unregister = await runtime.registerFeature({
				id: "guided",
				register(context) {
					context.tools.register({
						name: "guided_tool",
						description: "guided tool",
						parameters: { type: "object", properties: {} },
						promptSnippet: "Guided tool snippet",
						promptGuidelines: guidelines,
						annotations,
						execute() {
							return { content: [{ type: "text", text: "ok" }] };
						},
					});
				},
			});
			assert.match(runtime.systemPrompt, /Guided tool snippet/);
			assert.match(runtime.systemPrompt, /Use guided tool only for explicit checks\./);
			guidelines.push("MUTATED_GUIDELINE");
			annotations.readOnlyHint = false;
			assert.equal(runtime.systemPrompt.includes("MUTATED_GUIDELINE"), false);
			const tool = runtime.tools.find((item) => item.name === "guided_tool");
			assert.ok(tool);
			assert.deepEqual(tool.promptGuidelines, ["Use guided tool only for explicit checks."]);
			assert.deepEqual(tool.annotations, { readOnlyHint: true });
			assert.equal(Object.isFrozen(tool), true);
			assert.equal(Object.isFrozen(tool.promptGuidelines), true);
			assert.equal(Object.isFrozen(tool.annotations), true);
			assert.equal(Object.isFrozen(runtime.tools), true);
			assert.equal(Object.isFrozen(runtime.kernelTools), true);
			const kernelTool = runtime.kernelTools.find((item) => item.name === "guided_tool");
			assert.equal(kernelTool?.promptSnippet, "Guided tool snippet");
			assert.deepEqual(kernelTool?.promptGuidelines, ["Use guided tool only for explicit checks."]);
			assert.deepEqual(kernelTool?.annotations, { readOnlyHint: true });
			assert.equal(Object.isFrozen(kernelTool?.promptGuidelines), true);
			assert.equal(Object.isFrozen(kernelTool?.annotations), true);
			assert.throws(() => {
				(tool as { promptSnippet?: string }).promptSnippet = "mutated";
			}, TypeError);
			await unregister();
			assert.equal(runtime.systemPrompt.includes("Guided tool snippet"), false);
			assert.equal(runtime.systemPrompt.includes("Use guided tool only for explicit checks."), false);
			assert.equal(
				runtime.kernelTools.some((item) => item.name === "guided_tool"),
				false,
			);
		} finally {
			await runtime.dispose();
		}

		const badMetadata: Array<{ id: string; patch: Record<string, unknown>; pattern: RegExp }> = [
			{ id: "bad-snippet", patch: { promptSnippet: "   " }, pattern: /invalid tool promptSnippet/ },
			{ id: "bad-snippet-long", patch: { promptSnippet: "x".repeat(2_001) }, pattern: /invalid tool promptSnippet/ },
			{ id: "bad-guidelines-type", patch: { promptGuidelines: "nope" }, pattern: /invalid tool promptGuidelines/ },
			{ id: "bad-guidelines-item", patch: { promptGuidelines: [42] }, pattern: /invalid tool promptGuidelines/ },
			{ id: "bad-guidelines-empty", patch: { promptGuidelines: [""] }, pattern: /invalid tool promptGuidelines/ },
			{
				id: "bad-annotations-key",
				patch: { annotations: { unknownHint: true } },
				pattern: /invalid tool annotations/,
			},
			{
				id: "bad-annotations-type",
				patch: { annotations: { readOnlyHint: "true" } },
				pattern: /invalid tool annotations/,
			},
			{ id: "bad-annotations-null", patch: { annotations: null }, pattern: /invalid tool annotations/ },
			{ id: "bad-annotations-array", patch: { annotations: [] }, pattern: /invalid tool annotations/ },
		];
		const invalidRuntime = await createRuntime({ cwd: dir, agentDir: join(dir, "agent") });
		try {
			for (const item of badMetadata) {
				await assert.rejects(
					invalidRuntime.registerFeature({
						id: item.id,
						register(context) {
							context.tools.register({
								...testTool("bad_meta_tool", "bad metadata"),
								...item.patch,
							} as unknown as ToolRegistration);
						},
					}),
					item.pattern,
				);
			}
			assert.deepEqual(invalidRuntime.tools, []);
		} finally {
			await invalidRuntime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.0b: command handler interception, metadata-only fallback, notify validation and frozen metadata list", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(dir, [
			fauxAssistantMessage("metadata fallback response"),
			fauxAssistantMessage("unknown slash response"),
			fauxAssistantMessage("leading whitespace fallback"),
		]);
		const notices: RuntimeEvent[] = [];
		const events: RuntimeEvent[] = [];
		let handlerCalls = 0;
		let seenArgs: string | undefined;
		let capturedContext: FeatureContext | undefined;
		const commandInput = {
			name: "demo-cmd",
			description: "demo command",
			handler(args: string, commandContext: CommandContext) {
				handlerCalls += 1;
				seenArgs = args;
				assert.equal(commandContext.args, args);
				assert.equal(commandContext.signal instanceof AbortSignal, true);
				commandContext.notify(`hello ${args}`);
				commandContext.notify("warning message", "warning");
			},
		};
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [
				{
					id: "cmd",
					register(context) {
						capturedContext = context;
						context.commands.register(commandInput);
						context.commands.register({ name: "meta-cmd", description: "metadata only" });
					},
				},
			],
			session: { modelRuntime, model, thinkingLevel: "off", tools: [] },
		});
		try {
			runtime.events.subscribe((event) => {
				events.push(event);
				if (event.type === "command_notice") notices.push(event);
			});
			await runtime.session.prompt("/demo-cmd alpha beta");
			assert.equal(handlerCalls, 1);
			assert.equal(seenArgs, "alpha beta");
			assert.deepEqual(notices, [
				{ type: "command_notice", command: "demo-cmd", message: "hello alpha beta", level: "info" },
				{ type: "command_notice", command: "demo-cmd", message: "warning message", level: "warning" },
			]);

			const listed = runtime.commands;
			assert.equal(Object.isFrozen(listed), true);
			assert.deepEqual(
				listed.map((item) => item.name),
				["demo-cmd", "meta-cmd"],
			);
			for (const item of listed) assert.equal("handler" in item, false);
			assert.equal(Object.isFrozen(listed[0]), true);
			commandInput.description = "MUTATED_DESCRIPTION";
			assert.equal(runtime.commands.find((item) => item.name === "demo-cmd")?.description, "demo command");

			await runtime.session.prompt("/meta-cmd reaches kernel");
			await runtime.session.prompt("/unknown reaches kernel");
			await runtime.session.prompt(" /demo-cmd leading whitespace");
			assert.equal(handlerCalls, 1);
			const text = events
				.filter(
					(event): event is Extract<RuntimeEvent, { type: "assistant_text_delta" }> =>
						event.type === "assistant_text_delta",
				)
				.map((event) => event.delta)
				.join("");
			assert.match(text, /metadata fallback response/);
			assert.match(text, /unknown slash response/);
			assert.match(text, /leading whitespace fallback/);
			assert.ok(capturedContext);
			assert.equal(
				runtime.commands.every((item) => Object.isFrozen(item)),
				true,
			);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.0b: command handler sendUserMessage and nested slash do not re-enter command interception", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(dir, [
			fauxAssistantMessage("first command-handler message"),
			fauxAssistantMessage("second command-handler message"),
		]);
		const events: RuntimeEvent[] = [];
		let handlerCalls = 0;
		let capturedCommandContext: CommandContext | undefined;
		let featureContextRef: FeatureContext | undefined;
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [
				{
					id: "cmd-send",
					register(context) {
						context.commands.register({
							name: "demo-cmd",
							description: "demo command",
							async handler(_args, commandContext) {
								handlerCalls += 1;
								capturedCommandContext = commandContext;
								await commandContext.sendUserMessage("/demo-cmd nested one");
								await commandContext.session.prompt("/demo-cmd nested two", { origin: "command-handler" });
							},
						});
					},
				},
			],
			session: { modelRuntime, model, thinkingLevel: "off", tools: [] },
		});
		// Register a second feature after runtime creation for feature-scoped session origin probes.
		const unregisterProbe = await runtime.registerFeature({
			id: "origin-probe-2",
			register(context) {
				featureContextRef = context;
			},
		});
		try {
			runtime.events.subscribe((event) => events.push(event));
			await runtime.session.prompt("/demo-cmd start");
			assert.equal(handlerCalls, 1);
			const turnEvents = events.filter(
				(event): event is Extract<RuntimeEvent, { type: "turn_start" }> => event.type === "turn_start",
			);
			assert.ok(turnEvents.length >= 2);
			assert.equal(
				turnEvents.every((event) => event.origin === "command-handler"),
				true,
			);
			assert.ok(events.some((event) => event.type === "agent_before_settle" && event.origin === "command-handler"));
			assert.ok(capturedCommandContext);
			await assert.rejects(capturedCommandContext.sendUserMessage("late"), /command:INACTIVE/);
			assert.throws(() => capturedCommandContext?.notify("late"), /command:INACTIVE/);

			assert.ok(featureContextRef);
			await assert.rejects(
				featureContextRef.session.prompt("spoof", { origin: "direct-human" }),
				/feature prompt origin not allowed/,
			);
			await assert.rejects(
				featureContextRef.session.prompt("spoof", { origin: "command-handler" }),
				/feature prompt origin not allowed/,
			);
			await assert.rejects(
				runtime.session.prompt("bad origin", { origin: "not-an-origin" as never }),
				/invalid prompt origin/,
			);
		} finally {
			await unregisterProbe();
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.0b: command timeout aborts signal and rejects late notify/send", async () => {
	const dir = makeTempDir();
	try {
		let lateNotifyError: unknown;
		let lateSendError: unknown;
		let capturedSignal: AbortSignal | undefined;
		const { modelRuntime, model, faux } = await createFauxModel(dir, [fauxAssistantMessage("must not be sent")]);
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			session: { modelRuntime, model, tools: [] },
			commandTimeoutMs: 25,
			features: [
				{
					id: "slow-cmd",
					register(context) {
						context.commands.register({
							name: "slow-cmd",
							description: "slow command",
							async handler(_args, commandContext) {
								capturedSignal = commandContext.signal;
								await commandContext.sendUserMessage("staged before the timeout");
								setTimeout(() => {
									try {
										commandContext.notify("late");
									} catch (error) {
										lateNotifyError = error;
									}
									void commandContext.sendUserMessage("late").catch((error) => {
										lateSendError = error;
									});
								}, 60);
								await new Promise<void>(() => {});
							},
						});
					},
				},
			],
		});
		try {
			await assert.rejects(runtime.session.prompt("/slow-cmd"), /command:TIMEOUT/);
			assert.equal(capturedSignal?.aborted, true);
			await new Promise((resolve) => setTimeout(resolve, 80));
			assert.match(String(lateNotifyError), /command:INACTIVE/);
			assert.match(String(lateSendError), /command:INACTIVE/);
			assert.equal(faux.state.callCount, 0);
			assert.doesNotMatch(JSON.stringify(runtime.session.getBranch()), /staged before the timeout/);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.0b: unregister aborts running command and sinks late context use", async () => {
	const dir = makeTempDir();
	try {
		let unregisterCommand: (() => void | Promise<void>) | undefined;
		let startedResolve: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			startedResolve = resolve;
		});
		let release: (() => void) | undefined;
		const wait = new Promise<void>((resolve) => {
			release = resolve;
		});
		let lateError: unknown;
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			commandTimeoutMs: 5_000,
			features: [
				{
					id: "abort-cmd",
					register(context) {
						unregisterCommand = context.commands.register({
							name: "slow-cmd",
							description: "slow command",
							async handler(_args, commandContext) {
								startedResolve?.();
								await wait;
								try {
									commandContext.notify("late");
								} catch (error) {
									lateError = error;
								}
							},
						});
					},
				},
			],
		});
		try {
			const pending = runtime.session.prompt("/slow-cmd");
			await started;
			await unregisterCommand?.();
			await assert.rejects(pending, /command:ABORTED/);
			release?.();
			await new Promise((resolve) => setTimeout(resolve, 10));
			assert.match(String(lateError), /command:INACTIVE|command:REGISTRATION_CHANGED/);
			assert.equal(
				runtime.commands.some((item) => item.name === "slow-cmd"),
				false,
			);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.0b: changing generation cancels a command with staged messages", async () => {
	const dir = makeTempDir();
	const staged = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	try {
		const { modelRuntime, model, faux } = await createFauxModel(dir, [fauxAssistantMessage("must not be sent")]);
		const manager = SessionManager.inMemory(dir);
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			session: { modelRuntime, model, sessionManager: manager, tools: [] },
			features: [
				{
					id: "generation-command",
					register(context) {
						context.commands.register({
							name: "generation-command",
							description: "prepare a turn",
							async handler(_args, command) {
								await command.sendUserMessage("staged in a retired generation");
								staged.resolve();
								await release.promise;
							},
						});
					},
				},
			],
		});
		try {
			const rejected = assert.rejects(runtime.session.prompt("/generation-command"), /command:ABORTED/);
			await staged.promise;
			manager.newSession();
			await rejected;
			assert.equal(faux.state.callCount, 0);
			assert.doesNotMatch(JSON.stringify(runtime.session.getBranch()), /staged in a retired generation/);
		} finally {
			release.resolve();
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

for (const source of ["session", "rpc"])
	test(`Phase 1.0b: abort an active ${source} command turn without sending its remaining messages`, async () => {
		const dir = makeTempDir();
		const started = Promise.withResolvers<void>();
		const providerAborted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		try {
			const { modelRuntime, model, faux } = await createFauxModel(dir, [
				async (_context, options) => {
					const signal = options?.signal;
					assert.ok(signal);
					if (signal.aborted) providerAborted.resolve();
					else signal.addEventListener("abort", () => providerAborted.resolve(), { once: true });
					started.resolve();
					await release.promise;
					return fauxAssistantMessage("cancelled first turn");
				},
				fauxAssistantMessage("unexpected second turn"),
			]);
			const runtime = await createRuntime({
				cwd: dir,
				agentDir: join(dir, "agent"),
				session: { modelRuntime, model, tools: [] },
				features: [
					{
						id: "interrupt-command",
						register(context) {
							context.commands.register({
								name: "interrupt-command",
								description: "prepare two turns",
								async handler(_args, command) {
									await command.sendUserMessage("first staged prompt");
									await command.session.prompt("second staged prompt");
								},
							});
						},
					},
				],
			});
			try {
				const acknowledgements: string[] = [];
				const pending =
					source === "rpc"
						? runtime.promptFromRpc("/interrupt-command", {
								preflightResult: (state) => acknowledgements.push(state),
							})
						: runtime.session.prompt("/interrupt-command");
				void pending.catch(() => {});
				await started.promise;
				assert.deepEqual(acknowledgements, source === "rpc" ? ["handled"] : []);
				const stopping = runtime.session.abort();
				await providerAborted.promise;
				release.resolve();
				await Promise.all([pending, stopping]);
				assert.equal(faux.state.callCount, 1);
				assert.doesNotMatch(JSON.stringify(runtime.session.getBranch()), /second staged prompt/);
				await runtime.runSessionTransition("new", async () => {});
			} finally {
				release.resolve();
				await runtime.dispose();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

test("Phase 1.0b: command handler throw propagates without kernel fallback and reserved/invalid names fail closed", async () => {
	const dir = makeTempDir();
	try {
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [
				{
					id: "throw-cmd",
					register(context) {
						context.commands.register({
							name: "throw-cmd",
							description: "throws",
							handler() {
								throw new Error("handler boom");
							},
						});
					},
				},
			],
		});
		try {
			await assert.rejects(runtime.session.prompt("/throw-cmd arg"), /handler boom/);
			for (const [id, registration, pattern] of [
				["reserved", { name: "help", description: "reserved" }, /reserved command/],
				["bad-name", { name: "bad name", description: "bad" }, /invalid command name/],
				["bad-handler", { name: "bad-handler", description: "bad", handler: "nope" }, /invalid command handler/],
				["unknown-field", { name: "unknown-field", description: "bad", extra: true }, /invalid command field/],
			] as const) {
				await assert.rejects(
					runtime.registerFeature({
						id: `invalid-${id}`,
						register(context) {
							context.commands.register(
								registration as unknown as Parameters<typeof context.commands.register>[0],
							);
						},
					}),
					pattern,
				);
			}
			let duplicateError: unknown;
			await runtime.registerFeature({
				id: "dup-cmd",
				register(context) {
					context.commands.register({ name: "dup-cmd", description: "first" });
					try {
						context.commands.register({ name: "dup-cmd", description: "second" });
					} catch (error) {
						duplicateError = error;
					}
				},
			});
			assert.match(String(duplicateError), /duplicate command/);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.0b: input origin tracks trusted host/feature origins and emits lifecycle events", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(dir, [
			fauxAssistantMessage("direct response"),
			fauxAssistantMessage("default response"),
			fauxAssistantMessage("goal response"),
		]);
		let featureContext: FeatureContext | undefined;
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [
				{
					id: "feature-origin",
					register(context) {
						featureContext = context;
					},
				},
			],
			session: { modelRuntime, model, thinkingLevel: "off", tools: [] },
		});
		const events: RuntimeEvent[] = [];
		runtime.events.subscribe((event) => events.push(event));
		try {
			await runtime.session.prompt("direct prompt", { origin: "direct-human" });
			await runtime.session.prompt("default prompt");
			assert.ok(featureContext);
			await featureContext.session.prompt("goal prompt", { origin: "goal-round" });

			const turns = events.filter(
				(event): event is Extract<RuntimeEvent, { type: "turn_start" }> => event.type === "turn_start",
			);
			assert.deepEqual(
				turns.map((event) => event.origin),
				["direct-human", "system", "goal-round"],
			);
			assert.ok(events.some((event) => event.type === "agent_before_settle" && event.origin === "direct-human"));
			assert.ok(events.some((event) => event.type === "agent_settled" && event.aborted === false));
			for (const event of turns) {
				assert.equal(event.generation, runtime.session.generation);
			}
			await runtime.session.abort();
			assert.ok(events.some((event) => event.type === "session_lifecycle" && event.action === "abort"));
		} finally {
			await runtime.dispose();
		}
		assert.ok(
			events.some(
				(event) => event.type === "session_lifecycle" && event.action === "shutdown" && event.generation >= 1,
			),
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.0b: session generation increments on A→B→A and rejects same-id reopen during approval", async () => {
	const dir = makeTempDir();
	try {
		const manager = SessionManager.inMemory(dir);
		manager.newSession({ id: "gen-A" });
		const { modelRuntime, model } = await createFauxModel(dir, toolCallResponses("echo_tool", {}, "call-gen-stale"));
		let approvalCalls = 0;
		let handlerCalls = 0;
		const feature: Feature = {
			id: "gen-tool",
			register(context) {
				context.tools.register(
					testTool("echo_tool", "echo tool", () => {
						handlerCalls += 1;
						return { content: [{ type: "text", text: "ran" }], details: {} };
					}),
				);
			},
		};
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			permissionPort: ASK_PERMISSION,
			sandboxPort: ALLOW_SANDBOX,
			approvalPort: {
				async requestApproval(request) {
					approvalCalls += 1;
					manager.newSession({ id: "gen-B" });
					manager.newSession({ id: "gen-A" });
					return { requestId: request.requestId, status: "approved" };
				},
			},
			features: [feature],
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["echo_tool"], sessionManager: manager },
		});
		try {
			const generation0 = runtime.session.generation;
			assert.equal(runtime.session.id, "gen-A");
			manager.newSession({ id: "gen-B" });
			const generation1 = runtime.session.generation;
			assert.ok(generation1 > generation0);
			manager.newSession({ id: "gen-A" });
			const generation2 = runtime.session.generation;
			assert.ok(generation2 > generation1);
			assert.equal(runtime.session.id, "gen-A");

			const events: RuntimeEvent[] = [];
			runtime.events.subscribe((event) => events.push(event));
			await runtime.session.prompt("call tool");
			assert.equal(approvalCalls, 1);
			assert.equal(handlerCalls, 0);
			assert.ok(events.some((event) => event.type === "tool_end" && event.isError === true));
			assert.match(JSON.stringify(runtime.session.getBranch()), /SESSION_CHANGED/);
		} finally {
			await runtime.dispose();
			assert.equal(Object.hasOwn(manager, "newSession"), false);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.0b: unregistered workflow tools are denied by registry before permission/approval", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(
			dir,
			toolCallResponses("workflow_read", { op: "resume" }, "call-wf-read"),
		);
		let workflowCalls = 0;
		let permissionCalls = 0;
		let sandboxCalls = 0;
		const workflowReadTool = {
			name: "workflow_read",
			label: "workflow_read",
			description: "unregistered workflow read tool",
			parameters: { type: "object", properties: {} },
			execute: async () => {
				workflowCalls += 1;
				return { content: [{ type: "text" as const, text: "should not run" }], details: {} };
			},
		};
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			permissionPort: {
				decide() {
					permissionCalls += 1;
					return { action: "allow", code: "SHOULD_NOT_REACH" };
				},
			},
			sandboxPort: {
				prepare() {
					sandboxCalls += 1;
					return {
						action: "allow",
						context: { mode: "workspace-write", workspace: dir, writableRoots: [dir] },
					};
				},
			},
			session: {
				modelRuntime,
				model,
				thinkingLevel: "off",
				tools: ["workflow_read"],
				customTools: [workflowReadTool],
			},
		});
		try {
			const events: RuntimeEvent[] = [];
			runtime.events.subscribe((event) => events.push(event));
			await runtime.session.prompt("try workflow_read");
			assert.equal(workflowCalls, 0);
			assert.equal(permissionCalls, 0);
			assert.equal(sandboxCalls, 0);
			assert.ok(events.some((event) => event.type === "tool_end" && event.isError === true));
			assert.match(JSON.stringify(runtime.session.getBranch()), /UNKNOWN_TOOL/);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.0b: runtime branch snapshots redact, freeze and preserve recall/todo semantics", async () => {
	const dir = makeTempDir();
	try {
		const manager = SessionManager.inMemory(dir);
		const secretKey = "sk-live-1234567890abcdef";
		const bearer = "Bearer abcdef1234567890";
		const user0 = manager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "LEGACY_ALLOWED_HISTORY" }],
			timestamp: Date.now(),
		});
		const user1 = manager.appendMessage({
			role: "user",
			content: "kept visible history",
			timestamp: Date.now(),
		});
		const mixedContent = [
			{ type: "text", text: `visible ${secretKey} and ${bearer} text`, textSignature: "SIGNATURE_SHOULD_DROP" },
			{ type: "thinking", thinking: "HIDDEN_THINKING_SECRET", thinkingSignature: "THINK_SIG_SECRET" },
			{ type: "image", data: "BASE64IMAGEBYTES", mimeType: "image/png" },
			{ type: "text", text: "hidden text", visible: false },
		];
		manager.appendMessage({
			role: "assistant",
			content: [
				...mixedContent,
				{
					type: "toolCall",
					id: "call-visible",
					name: "read",
					arguments: {
						path: "safe.txt",
						command: `curl -H 'Authorization: ${bearer}'`,
						apiKey: "SHOULD_BE_DROPPED_BY_ALLOWLIST",
					},
					thoughtSignature: "TOOL_SIG_SECRET",
				},
			],
			timestamp: Date.now(),
		} as unknown as Parameters<SessionManager["appendMessage"]>[0]);
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "call-todo",
			toolName: "todo_write",
			content: [{ type: "text", text: "updated" }],
			details: {
				todos: [{ content: "do it", status: "pending" }],
				counts: { pending: 1, inProgress: 0, completed: 0 },
				apiKey: secretKey,
				nested: { token: "TOKEN_VALUE_SECRET", ok: true },
			},
			isError: false,
			timestamp: Date.now(),
		});
		manager.appendMessage({
			role: "bashExecution",
			command: "echo EXCLUDED_COMMAND_SECRET",
			output: "EXCLUDED_OUTPUT_SECRET",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: Date.now(),
			excludeFromContext: true,
		} as unknown as Parameters<SessionManager["appendMessage"]>[0]);
		manager.appendMessage({
			role: "bashExecution",
			command: `echo ${secretKey}`,
			output: `normal ${bearer} output`,
			exitCode: 7,
			cancelled: false,
			truncated: false,
			timestamp: Date.now(),
		} as unknown as Parameters<SessionManager["appendMessage"]>[0]);
		manager.appendCustomMessageEntry("subagent-result", [{ type: "text", text: "CHILD_RESULT_SECRET" }], true, {
			ok: true,
		});
		manager.appendCompaction("COMPACTION_SUMMARY_SECRET", user1, 100, undefined, true);
		manager.appendContextEdit(user0, { content: [{ type: "text", text: "REPLACEMENT_SECRET" }] });

		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			session: { sessionManager: manager },
		});
		try {
			const branch = runtime.session.getBranch();
			const branchAgain = runtime.session.getBranch();
			assert.notEqual(branch, branchAgain);
			assert.equal(Object.isFrozen(branch), true);

			const user = branch.find((entry) => entry.message?.role === "user");
			assert.ok(user?.message?.content);
			assert.equal(JSON.stringify(branch).includes(secretKey), false);
			assert.equal(JSON.stringify(branch).includes("abcdef1234567890"), false);
			assert.equal(JSON.stringify(branch).includes("SIGNATURE_SHOULD_DROP"), false);

			const assistant = branch.find(
				(entry) => entry.message?.role === "assistant" && Array.isArray(entry.message.content),
			);
			const blocks = Array.isArray(assistant?.message?.content) ? (assistant?.message?.content ?? []) : [];
			assert.ok(blocks.some((block) => block.type === "redacted" && block.reason === "thinking"));
			assert.ok(blocks.some((block) => block.type === "redacted" && block.reason === "image"));
			assert.ok(blocks.some((block) => block.type === "redacted" && block.reason === "signature"));
			const textBlock = blocks.find((block) => block.type === "text");
			assert.ok(textBlock && textBlock.type === "text");
			assert.match(textBlock.text, /\[redacted\]/);
			assert.equal(textBlock.text.includes(secretKey), false);
			const toolCall = blocks.find((block) => block.type === "toolCall");
			assert.ok(toolCall && toolCall.type === "toolCall");
			assert.equal(toolCall.arguments.apiKey, "[redacted]");
			assert.equal(toolCall.arguments.path, "safe.txt");
			assert.match(String(toolCall.arguments.command), /\[redacted\]/);
			assert.equal(String(toolCall.arguments.command).includes("abcdef1234567890"), false);
			assert.equal(JSON.stringify(branch).includes("BASE64IMAGEBYTES"), false);
			assert.equal(JSON.stringify(branch).includes("HIDDEN_THINKING_SECRET"), false);
			assert.equal(JSON.stringify(branch).includes("TOOL_SIG_SECRET"), false);
			assert.equal(JSON.stringify(branch).includes("THINK_SIG_SECRET"), false);

			const todoEntry = branch.find(
				(entry) => entry.message?.role === "toolResult" && entry.message.toolName === "todo_write",
			);
			assert.ok(todoEntry?.message?.details);
			const todoDetails = todoEntry.message.details as Record<string, unknown>;
			assert.equal(todoDetails.apiKey, "[redacted]");
			assert.deepEqual((todoDetails.nested as Record<string, unknown>).token, "[redacted]");
			assert.deepEqual(readTodos(runtime.session), [{ content: "do it", status: "pending" }]);
			assert.equal(Object.isFrozen(todoDetails), true);

			const bashEntries = branch.filter((entry) => entry.message?.role === "bashExecution");
			assert.equal(bashEntries.length, 2);
			const excludedBash = bashEntries[0];
			assert.equal(excludedBash.message?.excludeFromContext, true);
			for (const forbidden of ["command", "output", "exitCode", "cancelled"]) {
				assert.equal(Object.hasOwn(excludedBash.message ?? {}, forbidden), false, forbidden);
			}
			const normalBash = bashEntries[1];
			assert.equal(normalBash.message?.exitCode, 7);
			assert.equal(normalBash.message?.cancelled, false);
			assert.match(String(normalBash.message?.command), /\[redacted\]/);
			assert.equal(String(normalBash.message?.command).includes(secretKey), false);
			assert.equal(String(normalBash.message?.output).includes("abcdef1234567890"), false);

			const customMessage = branch.find((entry) => entry.type === "custom_message");
			assert.ok(customMessage);
			for (const forbidden of ["customType", "content", "display", "details"]) {
				assert.equal(Object.hasOwn(customMessage, forbidden), false, forbidden);
			}
			const compaction = branch.find((entry) => entry.type === "compaction");
			assert.equal(compaction?.firstKeptEntryId, user1);
			assert.equal(Object.hasOwn(compaction ?? {}, "summary"), false);
			const edit = branch.find((entry) => entry.type === "context_edit");
			assert.equal(edit?.targetId, user0);
			assert.equal(Object.hasOwn(edit ?? {}, "replacement"), false);
			assert.equal(typeof user?.timestamp, "string");

			const customInput = { nested: { value: "safe" }, token: "CUSTOM_TOKEN_SECRET" };
			runtime.session.appendCustomEntry("demo", customInput);
			customInput.nested.value = "MUTATED_INPUT";
			const customEntry = runtime.session.getBranch().find((entry) => entry.customType === "demo");
			assert.deepEqual((customEntry?.data as Record<string, unknown>)?.nested, { value: "safe" });
			assert.equal((customEntry?.data as Record<string, unknown>)?.token, "[redacted]");
			assert.throws(() => {
				(customEntry as { id: string }).id = "mutated";
			}, TypeError);

			const snapshot = createRecallSnapshot({
				branchEntries: runtime.session.getBranch(),
				sessionId: runtime.session.id,
				leafId: runtime.session.getBranch().at(-1)?.id ?? null,
			});
			const allowed = queryRecall(snapshot, { op: "search", query: "LEGACY_ALLOWED_HISTORY" });
			assert.equal(allowed.ok, true);
			assert.match(JSON.stringify(allowed), /LEGACY_ALLOWED_HISTORY/);
			const excluded = queryRecall(snapshot, { op: "search", query: "EXCLUDED_OUTPUT_SECRET" });
			assert.equal(excluded.ok, true);
			assert.equal(JSON.stringify(excluded).includes("EXCLUDED_OUTPUT_SECRET"), false);
			const hidden = queryRecall(snapshot, { op: "search", query: "COMPACTION_SUMMARY_SECRET" });
			assert.equal(hidden.ok, true);
			assert.equal(JSON.stringify(hidden).includes("COMPACTION_SUMMARY_SECRET"), false);
			const replacement = queryRecall(snapshot, { op: "search", query: "REPLACEMENT_SECRET" });
			assert.equal(replacement.ok, true);
			assert.equal(JSON.stringify(replacement).includes("REPLACEMENT_SECRET"), false);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.0b: multiline command args and full builtin reserved-name rejection", async () => {
	const dir = makeTempDir();
	try {
		let seenArgs: string | undefined;
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [
				{
					id: "multiline-cmd",
					register(context) {
						context.commands.register({
							name: "multi-cmd",
							description: "multiline",
							handler(args) {
								seenArgs = args;
							},
						});
					},
				},
			],
		});
		try {
			await runtime.session.prompt("/multi-cmd line1\nline2");
			assert.equal(seenArgs, "line1\nline2");
			const builtinNames = [...BUILTIN_SLASH_COMMANDS.map((command) => command.name), "help", "exit"];
			for (const reserved of builtinNames) {
				await assert.rejects(
					runtime.registerFeature({
						id: `reserved-${reserved}`,
						register(context) {
							context.commands.register({ name: reserved, description: "shadow attempt", handler() {} });
						},
					}),
					/reserved command/,
				);
			}
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.0b: direct-human origin survives retry continuation within one run", async () => {
	const dir = makeTempDir();
	try {
		const settingsManager = SettingsManager.inMemory({
			retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 10 },
		});
		const { modelRuntime, model } = await createFauxModel(dir, [
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" }),
			fauxAssistantMessage("recovered after retry"),
		]);
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			session: { modelRuntime, model, settingsManager, thinkingLevel: "off", tools: [] },
		});
		const events: RuntimeEvent[] = [];
		runtime.events.subscribe((event) => events.push(event));
		try {
			await runtime.session.prompt("retry me", { origin: "direct-human" });
			const turns = events.filter(
				(event): event is Extract<RuntimeEvent, { type: "turn_start" }> => event.type === "turn_start",
			);
			assert.ok(turns.length >= 2, `expected continuation turns, got ${JSON.stringify(events)}`);
			assert.equal(
				turns.every((event) => event.origin === "direct-human"),
				true,
			);
			const beforeSettle = events.filter(
				(event): event is Extract<RuntimeEvent, { type: "agent_before_settle" }> =>
					event.type === "agent_before_settle",
			);
			assert.ok(beforeSettle.length >= 1);
			assert.equal(
				beforeSettle.every((event) => event.origin === "direct-human"),
				true,
			);
			const text = events
				.filter(
					(event): event is Extract<RuntimeEvent, { type: "assistant_text_delta" }> =>
						event.type === "assistant_text_delta",
				)
				.map((event) => event.delta)
				.join("");
			assert.match(text, /recovered after retry/);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.0b: captured feature contexts fail closed after unregister, generation change and dispose", async () => {
	const dir = makeTempDir();
	try {
		const manager = SessionManager.inMemory(dir);
		let firstContext: FeatureContext | undefined;
		let secondContext: FeatureContext | undefined;
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [
				{
					id: "ctx-first",
					register(context) {
						firstContext = context;
					},
				},
			],
			session: { sessionManager: manager },
		});
		try {
			assert.ok(firstContext);
			const unregisterSecond = await runtime.registerFeature({
				id: "ctx-second",
				register(context) {
					secondContext = context;
				},
			});
			await unregisterSecond();
			assert.ok(secondContext);
			await assert.rejects(secondContext.session.prompt("late"), /featureContext:INACTIVE/);
			assert.throws(() => secondContext?.session.appendCustomEntry("late", {}), /featureContext:INACTIVE/);
			assert.throws(() => secondContext?.tools.register(testTool("late_tool", "late")), /featureContext:INACTIVE/);
			assert.throws(
				() => secondContext?.commands.register({ name: "late-cmd", description: "late" }),
				/featureContext:INACTIVE/,
			);
			assert.throws(() => secondContext?.events.subscribe(() => {}), /featureContext:INACTIVE/);
			await assert.rejects(
				secondContext.decisions.request({ requestId: "late-dec", kind: "confirm", title: "late" }),
				/featureContext:INACTIVE/,
			);

			manager.newSession({ id: "ctx-generation-next" });
			await assert.rejects(firstContext.session.prompt("stale"), /featureContext:SESSION_CHANGED/);
			assert.throws(() => firstContext?.session.getBranch(), /featureContext:SESSION_CHANGED/);
		} finally {
			await runtime.dispose();
		}
		await assert.rejects(runtime.session.prompt("after dispose"), /runtime is disposed/);
		assert.throws(() => runtime.session.appendCustomEntry("after-dispose", {}), /runtime is disposed/);
		assert.throws(() => runtime.session.subscribe(() => {}), /runtime is disposed/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.1: runtime context transform port preserves kernel system prompt/tool declarations and disposes with features", async () => {
	const dir = makeTempDir();
	try {
		let capturedMessages: readonly unknown[] | undefined;
		let seenTransformerMessages: readonly unknown[] | undefined;
		let transformerCalls = 0;
		let dynamicCalls = 0;
		const { modelRuntime, model } = await createFauxModel(dir, [
			(context: { messages: readonly unknown[] }) => {
				capturedMessages = [...context.messages];
				return fauxAssistantMessage("ctx ok 1");
			},
			(context: { messages: readonly unknown[] }) => {
				capturedMessages = [...context.messages];
				return fauxAssistantMessage("ctx ok 2");
			},
		]);
		const feature: Feature = {
			id: "ctx-feature",
			register(context) {
				context.tools.register({
					name: "ctx_tool",
					description: "context test tool",
					parameters: { type: "object", properties: {} },
					promptSnippet: "CTX_TOOL_SNIPPET",
					promptGuidelines: ["Use ctx_tool for context tests."],
					execute() {
						return { content: [{ type: "text", text: "ok" }], details: {} };
					},
				});
				assert.ok(context.context);
				context.context.register((messages, transformContext) => {
					transformerCalls += 1;
					seenTransformerMessages = messages;
					assert.equal(Object.isFrozen(messages), true);
					assert.equal(transformContext.session.id, runtime.session.id);
					assert.equal(typeof transformContext.generation, "number");
					assert.equal(transformContext.signal instanceof AbortSignal, true);
					const serialized = JSON.stringify(messages);
					assert.equal(serialized.includes("CTX_TOOL_SNIPPET"), false);
					assert.match(serialized, /redacted-system/);
					return [...messages, { role: "user", content: "DERIVED_CONTEXT_MARKER" }];
				});
			},
		};
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [feature],
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["ctx_tool"] },
		});
		try {
			await runtime.session.prompt("hello");
			assert.ok(transformerCalls >= 1);
			assert.ok(seenTransformerMessages);
			assert.ok(capturedMessages);
			const providerSerialized = JSON.stringify(capturedMessages);
			assert.match(providerSerialized, /CTX_TOOL_SNIPPET/);
			assert.match(providerSerialized, /Use ctx_tool for context tests\./);
			assert.match(providerSerialized, /DERIVED_CONTEXT_MARKER/);
			assert.equal((capturedMessages[0] as { role?: string }).role, "system");
			assert.equal((capturedMessages[capturedMessages.length - 1] as { role?: string }).role, "user");
			assert.equal(
				(capturedMessages[capturedMessages.length - 1] as { content?: string }).content,
				"DERIVED_CONTEXT_MARKER",
			);

			const unregister = await runtime.registerFeature({
				id: "ctx-dynamic",
				register(context) {
					context.context?.register(() => {
						dynamicCalls += 1;
						throw new Error("unregistered transformer must not run");
					});
				},
			});
			await unregister();
			await runtime.session.prompt("second");
			const text = capturedMessages ? JSON.stringify(capturedMessages) : "";
			assert.match(text, /DERIVED_CONTEXT_MARKER/);
			assert.match(text, /CTX_TOOL_SNIPPET/);
			assert.equal(dynamicCalls, 0);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.1: runtime rejects invalid contextTransformTimeoutMs", async () => {
	const dir = makeTempDir();
	try {
		for (const timeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			await assert.rejects(
				createRuntime({
					cwd: dir,
					agentDir: join(dir, "agent"),
					contextTransformTimeoutMs: timeout,
				}),
				/invalid runtime contextTransformTimeoutMs/,
			);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.1: waitable lifecycle control hooks run before observe events and unregister cleanly", async () => {
	const dir = makeTempDir();
	try {
		const order: string[] = [];
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [
				{
					id: "lifecycle-hooks",
					register(context) {
						assert.ok(context.lifecycle);
						context.lifecycle.register("session_shutdown", async (hookContext) => {
							await new Promise((resolve) => setTimeout(resolve, 5));
							assert.equal(Object.isFrozen(hookContext), true);
							assert.equal(hookContext.origin, "system");
							assert.equal(hookContext.session.id, runtime.session.id);
							assert.throws(() => hookContext.session.appendCustomEntry("x", {}), /session:READ_ONLY/);
							order.push("shutdown-hook");
						});
						context.lifecycle.register("session_abort", async () => {
							await Promise.resolve();
							order.push("abort-hook");
						});
						// All LifecyclePhase values now have native seams; invalid phases are rejected by the type/registry.
					},
				},
			],
		});
		runtime.events.subscribe((event) => {
			if (event.type === "session_lifecycle") order.push(`event:${event.action}`);
		});
		try {
			await runtime.session.abort();
			assert.deepEqual(order.slice(0, 2), ["abort-hook", "event:abort"]);

			const unregister = await runtime.registerFeature({
				id: "dynamic-lifecycle",
				register(context) {
					context.lifecycle?.register("session_shutdown", () => {
						throw new Error("removed lifecycle hook must not run");
					});
				},
			});
			await unregister();
			await runtime.dispose();
			assert.equal(order.includes("shutdown-hook"), true);
			assert.equal(order.includes("event:shutdown"), true);
			assert.equal(order.indexOf("shutdown-hook") < order.indexOf("event:shutdown"), true);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.1: lifecycle control hook failures fail closed after cleanup/abort", async () => {
	const dir = makeTempDir();
	try {
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [
				{
					id: "lifecycle-failures",
					register(context) {
						context.lifecycle?.register("session_abort", () => {
							throw new Error("abort hook boom");
						});
						context.lifecycle?.register("session_shutdown", () => {
							throw new Error("shutdown hook boom");
						});
					},
				},
			],
		});
		const events: RuntimeEvent[] = [];
		runtime.events.subscribe((event) => events.push(event));
		try {
			await assert.rejects(runtime.session.abort(), /abort hook boom/);
			assert.ok(events.some((event) => event.type === "session_lifecycle" && event.action === "abort"));
			await assert.rejects(runtime.dispose(), /shutdown hook boom/);
			assert.deepEqual(runtime.tools, []);
			assert.deepEqual(runtime.commands, []);
			await assert.rejects(runtime.session.prompt("after failed dispose"), /runtime is disposed/);
		} finally {
			await runtime.dispose().catch(() => {});
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.2a: nested executeTool shares the gate and executes registered managed tools", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(dir, toolCallResponses("outer_tool", {}, "call-nested-1"));
		const permissionNames: string[] = [];
		let sandboxCalls = 0;
		let innerCalls = 0;
		const feature: Feature = {
			id: "nested-basic",
			register(context) {
				context.tools.register(
					testTool("inner_tool", "inner tool", (executionContext, input) => {
						innerCalls += 1;
						return {
							content: [{ type: "text", text: `inner ok ${JSON.stringify(input)}` }],
							details: { sandbox: executionContext.sandbox, input },
						};
					}),
				);
				context.tools.register(
					testTool("outer_tool", "outer tool", async (executionContext) => {
						assert.ok(executionContext.executeTool);
						const success = await executionContext.executeTool("inner_tool", { value: 2 });
						const unknown = await executionContext.executeTool("workflow_read", { op: "resume" });
						const invalid = await executionContext.executeTool("inner_tool", { fn: () => {} });
						const invalidSignal = await executionContext.executeTool(
							"inner_tool",
							{},
							{
								signal: {} as unknown as AbortSignal,
							},
						);
						return {
							content: [
								{
									type: "text",
									text: JSON.stringify({
										success,
										unknown,
										invalid,
										invalidSignal,
									}),
								},
							],
							details: { nested: true },
						};
					}),
				);
			},
		};
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [feature],
			permissionPort: {
				decide(request) {
					permissionNames.push(request.toolName);
					return { action: "allow", code: "ALLOW_TEST" };
				},
			},
			sandboxPort: {
				prepare(request) {
					sandboxCalls += 1;
					return {
						action: "allow",
						context: { mode: "workspace-write", workspace: request.cwd, writableRoots: [request.cwd] },
					};
				},
			},
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["outer_tool"] },
		});
		try {
			await runtime.session.prompt("call outer");
			assert.equal(innerCalls, 1);
			assert.deepEqual(permissionNames, ["outer_tool", "inner_tool"]);
			assert.equal(sandboxCalls, 2);
			const toolResult = [...runtime.session.getBranch()]
				.reverse()
				.find(
					(entry) =>
						entry.type === "message" &&
						entry.message?.role === "toolResult" &&
						entry.message.toolName === "outer_tool",
				);
			assert.ok(toolResult?.message?.content);
			const content = toolResult.message.content;
			const text = typeof content === "string" ? content : JSON.stringify(content);
			const parsed = JSON.parse(
				(typeof toolResult.message.content === "string"
					? toolResult.message.content
					: JSON.stringify(toolResult.message.content)) as string,
			) as {
				success: { isError?: boolean; details?: { input?: { value?: number } } };
				unknown: { isError?: boolean; content?: Array<{ text?: string }> };
				invalid: { isError?: boolean; content?: Array<{ text?: string }> };
				invalidSignal: { isError?: boolean; content?: Array<{ text?: string }> };
			};
			// Tool result content is stored as content blocks, so read the text block directly.
			const rawText = Array.isArray(content)
				? content.map((block) => (block.type === "text" ? block.text : "")).join("")
				: String(content);
			const payload = JSON.parse(rawText) as typeof parsed;
			assert.equal(payload.success.isError, undefined);
			assert.deepEqual(payload.success.details?.input, { value: 2 });
			assert.equal(payload.unknown.isError, true);
			assert.match(JSON.stringify(payload.unknown), /UNKNOWN_TOOL/);
			assert.equal(payload.invalid.isError, true);
			assert.match(JSON.stringify(payload.invalid), /INVALID_INPUT/);
			assert.equal(payload.invalidSignal.isError, true);
			assert.match(JSON.stringify(payload.invalidSignal), /INVALID_SIGNAL/);
			assert.match(text, /UNKNOWN_TOOL/);
			assert.match(text, /INVALID_INPUT/);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.2a: nested executeTool fails closed on sandbox deny and approval-time session/registration changes", async () => {
	for (const scenario of ["sandbox-deny", "session-change", "registration-change"] as const) {
		const dir = makeTempDir();
		try {
			const manager = SessionManager.inMemory(dir);
			const { modelRuntime, model } = await createFauxModel(
				dir,
				toolCallResponses("outer_tool", {}, `call-nested-${scenario}`),
			);
			let innerCalls = 0;
			let unregisterInner: (() => void | Promise<void>) | undefined;
			let approvalCalls = 0;
			const feature: Feature = {
				id: "nested-denial",
				register(context) {
					const innerRegistration = testTool("inner_tool", "inner tool", () => {
						innerCalls += 1;
						return { content: [{ type: "text", text: "inner ran" }], details: {} };
					});
					const unregister = context.tools.register(innerRegistration);
					unregisterInner = async () => {
						await unregister();
					};
					context.tools.register(
						testTool("outer_tool", "outer tool", async (executionContext) => {
							const first = await executionContext.executeTool?.("inner_tool", { value: 1 });
							const second = await executionContext.executeTool?.("inner_tool", { value: 2 });
							return {
								content: [{ type: "text", text: JSON.stringify({ first, second }) }],
								details: {},
							};
						}),
					);
				},
			};
			const runtime = await createRuntime({
				cwd: dir,
				agentDir: join(dir, "agent"),
				features: [feature],
				permissionPort:
					scenario === "sandbox-deny"
						? { decide: () => ({ action: "allow", code: "ALLOW_TEST" }) }
						: {
								decide(request) {
									if (request.toolName === "outer_tool") return { action: "allow", code: "ALLOW_OUTER" };
									return {
										action: "ask",
										code: "ASK_INNER",
										approval: {
											requestId: `approval-${request.toolCallId}`,
											toolCallId: request.toolCallId,
											toolName: request.toolName,
											title: "Approve inner",
										},
									};
								},
							},
				sandboxPort:
					scenario === "sandbox-deny"
						? {
								prepare(request) {
									if (request.toolName === "inner_tool") {
										return { action: "deny", code: "SANDBOX_TEST", reason: "[sandbox:SANDBOX_TEST] no" };
									}
									return {
										action: "allow",
										context: {
											mode: "workspace-write",
											workspace: request.cwd,
											writableRoots: [request.cwd],
										},
									};
								},
							}
						: ALLOW_SANDBOX,
				approvalPort:
					scenario === "sandbox-deny"
						? undefined
						: {
								async requestApproval(request) {
									approvalCalls += 1;
									if (scenario === "session-change") {
										manager.newSession();
									}
									if (approvalCalls === 1 && scenario === "registration-change") {
										await unregisterInner?.();
									}
									return { requestId: request.requestId, status: "approved" };
								},
							},
				session: { modelRuntime, model, thinkingLevel: "off", tools: ["outer_tool"], sessionManager: manager },
			});
			try {
				await runtime.session.prompt("call outer");
				assert.equal(innerCalls, 0, scenario);
				const toolResult = [...runtime.session.getBranch()]
					.reverse()
					.find(
						(entry) =>
							entry.type === "message" &&
							entry.message?.role === "toolResult" &&
							entry.message.toolName === "outer_tool",
					);
				assert.ok(toolResult?.message?.content, scenario);
				const raw = toolResult.message.content;
				const text = Array.isArray(raw)
					? raw.map((block) => (block.type === "text" ? block.text : "")).join("")
					: String(raw);
				if (scenario === "sandbox-deny") {
					assert.match(text, /SANDBOX_TEST/);
				} else if (scenario === "session-change") {
					assert.match(text, /SESSION_CHANGED/);
					assert.equal(approvalCalls, 2);
				} else {
					assert.match(text, /REGISTRATION_CHANGED/);
					assert.equal(approvalCalls, 1);
				}
			} finally {
				await runtime.dispose();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("Phase 1.2a: nested executeTool enforces recursion depth, timeout and parent abort", async () => {
	const dir = makeTempDir();
	try {
		let recursiveCalls = 0;
		let innerAborted = false;
		const { modelRuntime, model } = await createFauxModel(
			dir,
			toolCallResponses("recurse_tool", {}, "call-recursion"),
		);
		const feature: Feature = {
			id: "nested-limits",
			register(context) {
				context.tools.register(
					testTool("recurse_tool", "recursive tool", async (executionContext) => {
						recursiveCalls += 1;
						const nested = await executionContext.executeTool?.("recurse_tool", {});
						return {
							content: [
								{
									type: "text",
									text: JSON.stringify({ recursiveCalls, nested }),
								},
							],
							details: {},
						};
					}),
				);
				context.tools.register(
					testTool("slow_inner", "slow inner", async (executionContext) => {
						await new Promise<void>((resolve) => {
							const timer = setTimeout(resolve, 5_000);
							executionContext.signal?.addEventListener(
								"abort",
								() => {
									innerAborted = true;
									clearTimeout(timer);
									resolve();
								},
								{ once: true },
							);
						});
						return { content: [{ type: "text", text: "slow done" }], details: {} };
					}),
				);
				context.tools.register(
					testTool("timeout_outer", "timeout outer", async (executionContext) => {
						const result = await executionContext.executeTool?.("slow_inner", {}, { timeoutMs: 20 });
						return { content: [{ type: "text", text: JSON.stringify(result) }], details: {} };
					}),
				);
			},
		};
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [feature],
			permissionPort: ALLOW_PERMISSION,
			sandboxPort: ALLOW_SANDBOX,
			maxNestedToolDepth: 2,
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["recurse_tool"] },
		});
		try {
			await runtime.session.prompt("recurse");
			assert.equal(recursiveCalls, 3);
			const branch = runtime.session.getBranch();
			const toolResult = [...branch]
				.reverse()
				.find(
					(entry) =>
						entry.type === "message" &&
						entry.message?.role === "toolResult" &&
						entry.message.toolName === "recurse_tool",
				);
			assert.ok(toolResult?.message?.content);
			const raw = toolResult.message.content;
			const text = Array.isArray(raw)
				? raw.map((block) => (block.type === "text" ? block.text : "")).join("")
				: String(raw);
			assert.match(text, /DEPTH/);
		} finally {
			await runtime.dispose();
		}

		const { modelRuntime: modelRuntime2, model: model2 } = await createFauxModel(
			dir,
			toolCallResponses("timeout_outer", {}, "call-timeout"),
		);
		const timeoutRuntime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [
				{
					id: "nested-timeout",
					register(context) {
						context.tools.register(
							testTool("slow_inner", "slow inner", async (executionContext) => {
								await new Promise<void>((resolve) => {
									const timer = setTimeout(resolve, 5_000);
									executionContext.signal?.addEventListener(
										"abort",
										() => {
											innerAborted = true;
											clearTimeout(timer);
											resolve();
										},
										{ once: true },
									);
								});
								return { content: [{ type: "text", text: "slow done" }], details: {} };
							}),
						);
						context.tools.register(
							testTool("timeout_outer", "timeout outer", async (executionContext) => {
								const result = await executionContext.executeTool?.("slow_inner", {}, { timeoutMs: 20 });
								return { content: [{ type: "text", text: JSON.stringify(result) }], details: {} };
							}),
						);
					},
				},
			],
			permissionPort: ALLOW_PERMISSION,
			sandboxPort: ALLOW_SANDBOX,
			session: { modelRuntime: modelRuntime2, model: model2, thinkingLevel: "off", tools: ["timeout_outer"] },
		});
		try {
			await timeoutRuntime.session.prompt("timeout");
			assert.equal(innerAborted, true);
			const branch = timeoutRuntime.session.getBranch();
			const toolResult = [...branch]
				.reverse()
				.find(
					(entry) =>
						entry.type === "message" &&
						entry.message?.role === "toolResult" &&
						entry.message.toolName === "timeout_outer",
				);
			assert.ok(toolResult?.message?.content);
			const raw = toolResult.message.content;
			const text = Array.isArray(raw)
				? raw.map((block) => (block.type === "text" ? block.text : "")).join("")
				: String(raw);
			assert.match(text, /TIMEOUT/);
		} finally {
			await timeoutRuntime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.2a: runtime rejects invalid nested tool timeout/depth options", async () => {
	const dir = makeTempDir();
	try {
		for (const nestedToolTimeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			await assert.rejects(
				createRuntime({ cwd: dir, agentDir: join(dir, "agent"), nestedToolTimeoutMs }),
				/invalid runtime nestedToolTimeoutMs/,
			);
		}
		for (const maxNestedToolDepth of [-1, 1.5, 17, Number.NaN]) {
			await assert.rejects(
				createRuntime({ cwd: dir, agentDir: join(dir, "agent"), maxNestedToolDepth }),
				/invalid runtime maxNestedToolDepth/,
			);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.2a: nested executeTool honors caller abort signal", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(
			dir,
			toolCallResponses("abort_outer", {}, "call-nested-abort"),
		);
		let innerAborted = false;
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [
				{
					id: "nested-abort",
					register(context) {
						context.tools.register(
							testTool("slow_inner", "slow inner", async (executionContext) => {
								await new Promise<void>((resolve) => {
									const timer = setTimeout(resolve, 5_000);
									executionContext.signal?.addEventListener(
										"abort",
										() => {
											innerAborted = true;
											clearTimeout(timer);
											resolve();
										},
										{ once: true },
									);
								});
								return { content: [{ type: "text", text: "slow done" }], details: {} };
							}),
						);
						context.tools.register(
							testTool("abort_outer", "abort outer", async (executionContext) => {
								const abort = new AbortController();
								setTimeout(() => abort.abort(), 15);
								const result = await executionContext.executeTool?.(
									"slow_inner",
									{},
									{ signal: abort.signal, timeoutMs: 5_000 },
								);
								return { content: [{ type: "text", text: JSON.stringify(result) }], details: {} };
							}),
						);
					},
				},
			],
			permissionPort: ALLOW_PERMISSION,
			sandboxPort: ALLOW_SANDBOX,
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["abort_outer"] },
		});
		try {
			await runtime.session.prompt("abort nested");
			assert.equal(innerAborted, true);
			const branch = runtime.session.getBranch();
			const toolResult = [...branch]
				.reverse()
				.find(
					(entry) =>
						entry.type === "message" &&
						entry.message?.role === "toolResult" &&
						entry.message.toolName === "abort_outer",
				);
			assert.ok(toolResult?.message?.content);
			const raw = toolResult.message.content;
			const text = Array.isArray(raw)
				? raw.map((block) => (block.type === "text" ? block.text : "")).join("")
				: String(raw);
			assert.match(text, /ABORTED/);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.2a: nested executeTool merges parent and per-call abort signals", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(
			dir,
			toolCallResponses("parent_abort_outer", {}, "call-parent-abort"),
		);
		let innerStartedResolve: (() => void) | undefined;
		const innerStarted = new Promise<void>((resolve) => {
			innerStartedResolve = resolve;
		});
		let innerAborted = false;
		let capturedResult: ToolResult | undefined;
		let capturedResolve: (() => void) | undefined;
		const captured = new Promise<void>((resolve) => {
			capturedResolve = resolve;
		});
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [
				{
					id: "nested-parent-abort",
					register(context) {
						context.tools.register(
							testTool("slow_inner", "slow inner", async (executionContext) => {
								innerStartedResolve?.();
								await new Promise<void>((resolve) => {
									const timer = setTimeout(resolve, 5_000);
									executionContext.signal?.addEventListener(
										"abort",
										() => {
											innerAborted = true;
											clearTimeout(timer);
											resolve();
										},
										{ once: true },
									);
								});
								return { content: [{ type: "text", text: "slow done" }], details: {} };
							}),
						);
						context.tools.register(
							testTool("parent_abort_outer", "parent abort outer", async (executionContext) => {
								const perCall = new AbortController();
								capturedResult = await executionContext.executeTool?.(
									"slow_inner",
									{},
									{ signal: perCall.signal, timeoutMs: 5_000 },
								);
								capturedResolve?.();
								return { content: [{ type: "text", text: JSON.stringify(capturedResult) }], details: {} };
							}),
						);
					},
				},
			],
			permissionPort: ALLOW_PERMISSION,
			sandboxPort: ALLOW_SANDBOX,
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["parent_abort_outer"] },
		});
		try {
			const promptPromise = runtime.session.prompt("parent abort nested").catch(() => {});
			await innerStarted;
			await runtime.session.abort();
			await captured;
			await promptPromise;
			assert.equal(innerAborted, true);
			assert.ok(capturedResult);
			assert.equal(capturedResult.isError, true);
			assert.match(JSON.stringify(capturedResult), /\[nestedTool:ABORTED\]/);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.2a: ask targets are validated/frozen and only propagated to approved tool contexts", async () => {
	for (const scenario of ["valid", "malformed", "allow"] as const) {
		const dir = makeTempDir();
		try {
			const { modelRuntime, model } = await createFauxModel(
				dir,
				toolCallResponses("target_tool", {}, `call-target-${scenario}`),
			);
			let calls = 0;
			let seenTargets: unknown;
			const runtime = await createRuntime({
				cwd: dir,
				agentDir: join(dir, "agent"),
				permissionPort: {
					decide() {
						if (scenario === "allow") return { action: "allow", code: "ALLOW_TEST" };
						return {
							action: "ask",
							code: "ASK_TEST",
							approval: {
								requestId: "approval-target",
								toolCallId: "call-target-valid",
								toolName: "target_tool",
								title: "Approve target",
							},
							targets:
								scenario === "valid"
									? [{ path: dir, kind: "directory" as const, display: "workspace" }]
									: ([{ path: "relative", kind: "file" }] as unknown as []),
						};
					},
				},
				sandboxPort: ALLOW_SANDBOX,
				approvalPort: {
					async requestApproval(request) {
						return { requestId: request.requestId, status: "approved" };
					},
				},
				features: [
					{
						id: "target-probe",
						register(context) {
							context.tools.register(
								testTool("target_tool", "target tool", (executionContext) => {
									calls += 1;
									seenTargets = executionContext.approvedTargets;
									return { content: [{ type: "text", text: "ok" }], details: {} };
								}),
							);
						},
					},
				],
				session: { modelRuntime, model, thinkingLevel: "off", tools: ["target_tool"] },
			});
			const events: RuntimeEvent[] = [];
			runtime.events.subscribe((event) => events.push(event));
			try {
				await runtime.session.prompt("call target tool");
				if (scenario === "valid") {
					assert.equal(calls, 1);
					assert.ok(Array.isArray(seenTargets));
					assert.equal(Object.isFrozen(seenTargets), true);
					assert.equal(Object.isFrozen((seenTargets as unknown[])[0]), true);
				} else if (scenario === "malformed") {
					assert.equal(calls, 0);
					assert.ok(events.some((event) => event.type === "tool_end" && event.isError === true));
				} else {
					assert.equal(calls, 1);
					assert.equal(seenTargets, undefined);
				}
			} finally {
				await runtime.dispose();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("Phase 1.3a: scoped question port validates answers and scoped ports fail closed after dispose", async () => {
	const dir = makeTempDir();
	try {
		let scoped: FeatureContext | undefined;
		const wakes: Array<{ source: string; content: string }> = [];
		let rawResponse: unknown;
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [
				{
					id: "port-probe",
					register(context) {
						scoped = context;
					},
				},
			],
			questionPort: {
				async ask() {
					return rawResponse as never;
				},
			},
			notificationPort: {
				notify(message) {
					wakes.push({ source: message.source, content: message.content });
				},
			},
		});
		try {
			assert.ok(scoped);
			const scopedQuestions = scoped.questions;
			const scopedNotifications = scoped.notifications;
			const scopedExecuteTool = scoped.executeTool;
			assert.ok(scopedQuestions);
			assert.ok(scopedNotifications);
			assert.ok(scopedExecuteTool);
			const request = {
				requestId: "req-1",
				questions: [
					{ id: "q1", question: "Q1", options: [{ label: "A" }], multiSelect: false },
					{ id: "q2", question: "Q2", options: [{ label: "X" }, { label: "Y" }], multiSelect: true },
				],
			};
			rawResponse = {
				requestId: "req-1",
				status: "answered",
				answers: [
					{ id: "q1", selected: ["A"] },
					{ id: "q1", selected: ["A"] },
				],
			};
			assert.equal((await scopedQuestions.ask(request)).status, "error");
			rawResponse = {
				requestId: "req-1",
				status: "answered",
				answers: [
					{ id: "q1", selected: ["A"] },
					{ id: "q2", selected: ["X", "X"] },
				],
			};
			assert.equal((await scopedQuestions.ask(request)).status, "error");
			rawResponse = {
				requestId: "req-1",
				status: "answered",
				answers: [
					{ id: "q1", selected: ["A"] },
					{ id: "q2", selected: ["X", "Y"] },
				],
			};
			assert.deepEqual(await scopedQuestions.ask(request), {
				requestId: "req-1",
				status: "answered",
				answers: [
					{ id: "q1", selected: ["A"] },
					{ id: "q2", selected: ["X", "Y"] },
				],
			});
			const malformedRequest = {
				requestId: "req-2",
				questions: [{ id: "q1", question: "Q", options: "bad", multiSelect: false }],
			};
			assert.equal((await scopedQuestions.ask(malformedRequest as never)).status, "error");

			await scopedNotifications.notify({ source: "background", content: "job done", details: { jobId: "j1" } });
			assert.deepEqual(wakes, [{ source: "background", content: "job done" }]);
		} finally {
			await runtime.dispose();
		}
		await assert.rejects(
			() => scoped!.questions!.ask({ requestId: "x", questions: [] }),
			/runtime is disposed|featureContext:INACTIVE/,
		);
		await assert.rejects(
			() => scoped!.executeTool!("bash", { command: "true" }),
			/runtime is disposed|featureContext:INACTIVE/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.3b: native compaction hook sees frozen projected branch and fails closed on cancel/invalid/timeout", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(dir, [
			fauxAssistantMessage("hello compaction"),
			fauxAssistantMessage("second session reply"),
		]);
		const settingsManager = SettingsManager.inMemory({
			compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: 1 },
		});
		const sessionManager = SessionManager.inMemory(dir);
		let mode: "cancel" | "invalid" | "throw" | "pending" = "cancel";
		let captured: import("@physgo/contracts").CompactionHookContext | undefined;
		let hookCalls = 0;
		let secondHookCalls = 0;
		let scoped: FeatureContext | undefined;
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			compactionHookTimeoutMs: 30,
			features: [
				{
					id: "compaction-guard",
					register(context) {
						scoped = context;
						assert.ok(context.compaction);
						context.compaction.register((hookContext) => {
							hookCalls += 1;
							captured = hookContext;
							if (mode === "cancel") return { action: "cancel", reason: "cancel from hook" };
							if (mode === "invalid") return { action: "bogus" } as never;
							if (mode === "throw") throw new Error("hook boom");
							return new Promise(() => {});
						});
						context.compaction.register(() => {
							secondHookCalls += 1;
							return { action: "proceed" };
						});
					},
				},
			],
			session: { modelRuntime, model, thinkingLevel: "off", tools: [], settingsManager, sessionManager },
		});
		try {
			await runtime.session.prompt("Summarize this long conversation prefix please.");
			await assert.rejects(() => runtime.compact("focus"), /Compaction cancelled/);
			assert.equal(hookCalls, 1);
			assert.equal(secondHookCalls, 0);
			assert.ok(captured);
			assert.equal(captured.reason, "manual");
			assert.equal(captured.customInstructions, "focus");
			assert.equal(captured.willRetry, false);
			assert.equal(captured.signal instanceof AbortSignal, true);
			assert.equal(Object.isFrozen(captured), true);
			assert.equal(Object.isFrozen(captured.branch), true);
			assert.ok(captured.branch.length > 0);
			assert.equal(Object.isFrozen(captured.branch[0]), true);
			assert.equal(
				runtime.session.getBranch().some((entry) => entry.type === "compaction"),
				false,
			);

			mode = "invalid";
			await assert.rejects(() => runtime.compact(), /compaction:INVALID_DECISION/);
			mode = "throw";
			await assert.rejects(() => runtime.compact(), /hook boom/);
			mode = "pending";
			const pendingCompact = runtime.compact();
			const concurrentCompact = runtime.compact();
			await assert.rejects(concurrentCompact, /compaction:BUSY/);
			await assert.rejects(pendingCompact, /compaction:TIMEOUT/);
			await assert.rejects(() => runtime.compact(123 as never), /invalid compaction instructions/);
			assert.equal(secondHookCalls, 0);

			mode = "cancel";
			const callsBeforeGenerationChange = hookCalls;
			sessionManager.newSession({ id: "gen-2" });
			assert.throws(
				() => scoped!.compaction!.register(() => ({ action: "proceed" })),
				/featureContext:SESSION_CHANGED/,
			);
			await runtime.session.prompt("Second session prompt after generation change.");
			await assert.rejects(() => runtime.compact(), /No more faux responses queued|Nothing to compact/);
			assert.equal(hookCalls, callsBeforeGenerationChange);
			assert.equal(secondHookCalls, 0);
		} finally {
			await runtime.dispose();
		}
		assert.throws(
			() => scoped!.compaction!.register(() => ({ action: "proceed" })),
			/runtime is disposed|featureContext:INACTIVE/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.3b: waitable turn_start/agent_before_settle kernel hooks and fail-closed errors", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(dir, [
			fauxAssistantMessage("first reply"),
			fauxAssistantMessage("second reply"),
			fauxAssistantMessage("third reply"),
		]);
		const order: string[] = [];
		let turnCalls = 0;
		let throwOn: "turn" | "settle" | undefined;
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [
				{
					id: "kernel-lifecycle",
					register(context) {
						assert.ok(context.lifecycle);
						context.lifecycle.register("turn_start", async (hookContext) => {
							assert.equal(Object.isFrozen(hookContext), true);
							turnCalls += 1;
							order.push("turn:start");
							await new Promise((resolve) => setTimeout(resolve, 5));
							order.push("turn:end");
							if (throwOn === "turn") throw new Error("turn hook boom");
						});
						context.lifecycle.register("agent_before_settle", async () => {
							order.push("settle:start");
							await Promise.resolve();
							order.push("settle:end");
							if (throwOn === "settle") throw new Error("settle hook boom");
						});
					},
				},
			],
			session: { modelRuntime, model, thinkingLevel: "off", tools: [] },
		});
		runtime.events.subscribe((event) => {
			if (event.type === "turn_start") order.push("event:turn_start");
			if (event.type === "agent_settled") order.push("event:agent_settled");
		});
		try {
			await runtime.session.prompt("first lifecycle prompt");
			assert.ok(order.indexOf("turn:start") < order.indexOf("turn:end"));
			assert.ok(order.indexOf("turn:end") < order.indexOf("event:turn_start"));
			assert.ok(order.indexOf("settle:start") < order.indexOf("settle:end"));
			assert.ok(order.indexOf("settle:end") < order.indexOf("event:agent_settled"));
			assert.equal(turnCalls, 1);

			throwOn = "settle";
			await assert.rejects(() => runtime.session.prompt("second lifecycle prompt"), /settle hook boom/);
			assert.equal(turnCalls, 2);
			throwOn = "turn";
			await runtime.session.prompt("third lifecycle prompt");
			assert.equal(turnCalls, 3);
			const failedBranch = JSON.stringify(runtime.session.getBranch());
			assert.doesNotMatch(failedBranch, /third reply/);
			assert.doesNotMatch(failedBranch, /third lifecycle prompt/);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.3b: lifecycle hooks ignore stale generations and stop on unregister/dispose snapshots", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(dir, [
			fauxAssistantMessage("reply one"),
			fauxAssistantMessage("reply two"),
		]);
		const sessionManager = SessionManager.inMemory(dir);
		const calls: Array<{ phase: string; generation: number; origin: string }> = [];
		let scoped: FeatureContext | undefined;
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [
				{
					id: "lifecycle-generation",
					register(context) {
						scoped = context;
						context.lifecycle!.register("turn_start", (hookContext) => {
							calls.push({ phase: "turn", generation: hookContext.generation, origin: hookContext.origin });
						});
						context.lifecycle!.register("agent_before_settle", (hookContext) => {
							calls.push({ phase: "settle", generation: hookContext.generation, origin: hookContext.origin });
						});
					},
				},
			],
			session: { modelRuntime, model, thinkingLevel: "off", tools: [], sessionManager },
		});
		try {
			await runtime.session.prompt("first generation prompt", { origin: "direct-human" });
			assert.deepEqual(calls, [
				{ phase: "turn", generation: 1, origin: "direct-human" },
				{ phase: "settle", generation: 1, origin: "direct-human" },
			]);
			sessionManager.newSession({ id: "gen-2" });
			assert.throws(() => scoped!.lifecycle!.register("turn_start", () => {}), /featureContext:SESSION_CHANGED/);
			const callsBefore = calls.length;
			await runtime.session.prompt("second generation prompt", { origin: "direct-human" });
			assert.equal(calls.length, callsBefore);
		} finally {
			await runtime.dispose();
		}

		const makeGateRuntime = async (name: string) => {
			let release: (() => void) | undefined;
			let startedResolve: (() => void) | undefined;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const started = new Promise<void>((resolve) => {
				startedResolve = resolve;
			});
			let secondHookCalls = 0;
			let unregisterSecond: (() => void | Promise<void>) | undefined;
			const { modelRuntime: rt, model: mdl } = await createFauxModel(dir, [fauxAssistantMessage(`reply ${name}`)]);
			const rtRuntime = await createRuntime({
				cwd: dir,
				agentDir: join(dir, "agent"),
				features: [
					{
						id: `lifecycle-${name}`,
						register(context) {
							context.lifecycle!.register("turn_start", async () => {
								startedResolve?.();
								await gate;
							});
							unregisterSecond = context.lifecycle!.register("turn_start", () => {
								secondHookCalls += 1;
							});
						},
					},
				],
				session: { modelRuntime: rt, model: mdl, thinkingLevel: "off", tools: [] },
			});
			return {
				runtime: rtRuntime,
				started,
				release: () => release?.(),
				get secondHookCalls() {
					return secondHookCalls;
				},
				unregisterSecond: () => unregisterSecond?.(),
			};
		};

		const unregisterFixture = await makeGateRuntime("unregister");
		try {
			const pending = unregisterFixture.runtime.session.prompt("unregister snapshot prompt");
			await unregisterFixture.started;
			await unregisterFixture.unregisterSecond();
			unregisterFixture.release();
			await pending;
			assert.equal(unregisterFixture.secondHookCalls, 0);
		} finally {
			unregisterFixture.release();
			await unregisterFixture.runtime.dispose();
		}

		const disposeFixture = await makeGateRuntime("dispose");
		const disposePending = disposeFixture.runtime.session.prompt("dispose snapshot prompt");
		await disposeFixture.started;
		const disposePromise = disposeFixture.runtime.dispose();
		disposeFixture.release();
		await assert.rejects(disposePending, /runtime is disposed/);
		await disposePromise;
		assert.equal(disposeFixture.secondHookCalls, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.3b: native compaction hook can provide custom summary and rejects malformed results", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(dir, [fauxAssistantMessage("hello custom compaction")]);
		const settingsManager = SettingsManager.inMemory({
			compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: 1 },
		});
		let mode: "provide" | "bad-summary" | "bad-id" | "bad-tokens" | "bad-details" = "bad-summary";
		let firstKeptEntryId = "";
		const sessionManager = SessionManager.inMemory(dir);
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [
				{
					id: "compaction-provider",
					register(context) {
						assert.ok(context.compaction);
						context.compaction.register((hookContext) => {
							if (firstKeptEntryId.length === 0) {
								firstKeptEntryId = hookContext.branch.at(-1)?.id ?? "";
							}
							if (mode === "bad-summary") {
								return { action: "provide", compaction: { summary: " ", firstKeptEntryId, tokensBefore: 1 } };
							}
							if (mode === "bad-id") {
								return {
									action: "provide",
									compaction: { summary: "x", firstKeptEntryId: "missing", tokensBefore: 1 },
								};
							}
							if (mode === "bad-tokens") {
								return { action: "provide", compaction: { summary: "x", firstKeptEntryId, tokensBefore: -1 } };
							}
							if (mode === "bad-details") {
								return {
									action: "provide",
									compaction: { summary: "x", firstKeptEntryId, tokensBefore: 1, details: { fn: () => {} } },
								};
							}
							return {
								action: "provide",
								compaction: {
									summary: "CUSTOM NATIVE SUMMARY",
									firstKeptEntryId,
									tokensBefore: 12,
									details: { marker: "custom", nested: { ok: true } },
								},
							};
						});
					},
				},
			],
			session: { modelRuntime, model, thinkingLevel: "off", tools: [], settingsManager, sessionManager },
		});
		try {
			await runtime.session.prompt("Summarize this long conversation prefix please.");
			await assert.rejects(() => runtime.compact(), /INVALID_DECISION/);
			assert.ok(firstKeptEntryId.length > 0);
			mode = "bad-id";
			await assert.rejects(() => runtime.compact(), /INVALID_DECISION/);
			mode = "bad-tokens";
			await assert.rejects(() => runtime.compact(), /INVALID_DECISION/);
			mode = "bad-details";
			await assert.rejects(() => runtime.compact(), /INVALID_DECISION/);
			assert.equal(
				runtime.session.getBranch().some((entry) => entry.type === "compaction"),
				false,
			);
			mode = "provide";
			await runtime.compact();
			const rawBranch = sessionManager.getBranch();
			const rawCompaction = rawBranch.find((entry) => entry.type === "compaction") as
				| { summary?: string; firstKeptEntryId?: string; tokensBefore?: number; details?: unknown }
				| undefined;
			assert.ok(rawCompaction);
			assert.equal(rawCompaction.summary, "CUSTOM NATIVE SUMMARY");
			assert.equal(rawCompaction.firstKeptEntryId, firstKeptEntryId);
			assert.equal(rawCompaction.tokensBefore, 12);
			assert.deepEqual(rawCompaction.details, { marker: "custom", nested: { ok: true } });
			const projected = runtime.session.getBranch().find((entry) => entry.type === "compaction") as
				| { firstKeptEntryId?: string }
				| undefined;
			assert.equal(projected?.firstKeptEntryId, firstKeptEntryId);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.3b: compaction lock port wraps native transaction hooks and fails closed on acquire error", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(dir, [fauxAssistantMessage("hello locked compaction")]);
		const settingsManager = SettingsManager.inMemory({
			compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: 1 },
		});
		const events: string[] = [];
		let failLock = true;
		let firstKeptEntryId = "";
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			compactionLockPort: {
				acquire(context) {
					if (failLock) throw new Error("[compaction:LOCK_FAILED] busy");
					events.push(`acquire:${context.reason}`);
				},
				release(context) {
					events.push(`release:${context.reason}`);
				},
			},
			features: [
				{
					id: "locked-provider",
					register(context) {
						context.compaction?.register((hookContext) => {
							events.push(`hook:${hookContext.reason}`);
							firstKeptEntryId = hookContext.branch.at(-1)?.id ?? "";
							return {
								action: "provide",
								compaction: {
									summary: "LOCKED CUSTOM SUMMARY",
									firstKeptEntryId,
									tokensBefore: 3,
								},
							};
						});
					},
				},
			],
			session: { modelRuntime, model, thinkingLevel: "off", tools: [], settingsManager },
		});
		try {
			await runtime.session.prompt("Summarize this long conversation prefix please.");
			await assert.rejects(() => runtime.compact(), /LOCK_FAILED/);
			assert.deepEqual(events, []);
			failLock = false;
			await runtime.compact();
			assert.deepEqual(events, ["acquire:manual", "hook:manual", "release:manual"]);
			assert.ok(firstKeptEntryId.length > 0);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.3b: auto threshold compaction runs native lock/hook and accepts provided summary", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(dir, [fauxAssistantMessage("auto reply")], 100);
		const settingsManager = SettingsManager.inMemory({
			compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: 1 },
		});
		const events: string[] = [];
		let firstKeptEntryId = "";
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			compactionLockPort: {
				acquire(context) {
					events.push(`acquire:${context.reason}`);
				},
				release(context) {
					events.push(`release:${context.reason}`);
				},
			},
			features: [
				{
					id: "auto-threshold-provider",
					register(context) {
						context.compaction?.register((hookContext) => {
							events.push(`hook:${hookContext.reason}`);
							firstKeptEntryId = hookContext.branch.at(-1)?.id ?? "";
							return {
								action: "provide",
								compaction: { summary: "AUTO THRESHOLD SUMMARY", firstKeptEntryId, tokensBefore: 2 },
							};
						});
					},
				},
			],
			session: { modelRuntime, model, thinkingLevel: "off", tools: [], settingsManager },
		});
		try {
			await runtime.session.prompt(`Please summarize this very long prefix ${"x".repeat(2_000)}`);
			assert.deepEqual(events.slice(0, 3), ["acquire:threshold", "hook:threshold", "release:threshold"]);
			assert.ok(firstKeptEntryId.length > 0);
			assert.equal(
				runtime.session.getBranch().some((entry) => entry.type === "compaction"),
				true,
			);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.3b: compaction release failure surfaces a runtime diagnostic while keeping committed success", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(dir, [fauxAssistantMessage("hello release error")]);
		const settingsManager = SettingsManager.inMemory({
			compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: 1 },
		});
		const lockEvents: string[] = [];
		let firstKeptEntryId = "";
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			compactionLockPort: {
				acquire(context) {
					lockEvents.push(`acquire:${context.reason}`);
				},
				release(context) {
					lockEvents.push(`release:${context.reason}`);
					throw new Error("[compaction:RELEASE_FAILED] token-mismatch: lock left in place");
				},
			},
			features: [
				{
					id: "release-error-provider",
					register(context) {
						context.compaction?.register((hookContext) => {
							firstKeptEntryId = hookContext.branch.at(-1)?.id ?? "";
							return {
								action: "provide",
								compaction: { summary: "RELEASE ERROR SUMMARY", firstKeptEntryId, tokensBefore: 1 },
							};
						});
					},
				},
			],
			session: { modelRuntime, model, thinkingLevel: "off", tools: [], settingsManager },
		});
		const events: RuntimeEvent[] = [];
		runtime.events.subscribe((event) => events.push(event));
		try {
			await runtime.session.prompt("Summarize this long conversation prefix please.");
			await runtime.compact();
			assert.deepEqual(lockEvents, ["acquire:manual", "release:manual"]);
			const releaseErrors = events.filter(
				(event): event is Extract<RuntimeEvent, { type: "compaction_transaction_error" }> =>
					event.type === "compaction_transaction_error",
			);
			assert.equal(releaseErrors.length, 1);
			assert.equal(releaseErrors[0]?.phase, "release");
			assert.equal(releaseErrors[0]?.reason, "manual");
			assert.equal(releaseErrors[0]?.sessionId, runtime.session.id);
			assert.match(releaseErrors[0]?.message ?? "", /RELEASE_FAILED/);
			assert.equal(
				runtime.session.getBranch().some((entry) => entry.type === "compaction"),
				true,
			);
			assert.ok(firstKeptEntryId.length > 0);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.3b: notification_wake and session_tree waitable lifecycle hooks", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(dir, [fauxAssistantMessage("hello tree")]);
		const sessionManager = SessionManager.inMemory(dir);
		const order: string[] = [];
		let scoped: FeatureContext | undefined;
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [
				{
					id: "lifecycle-tree-notify",
					register(context) {
						scoped = context;
						context.lifecycle!.register("notification_wake", async (hookContext) => {
							order.push(`hook:notify:${hookContext.origin}`);
							await Promise.resolve();
							order.push("hook:notify:end");
						});
						context.lifecycle!.register("session_tree", async () => {
							order.push("hook:tree:start");
							await new Promise((resolve) => setTimeout(resolve, 5));
							order.push("hook:tree:end");
						});
					},
				},
			],
			session: { modelRuntime, model, thinkingLevel: "off", tools: [], sessionManager },
		});
		runtime.events.subscribe((event) => {
			if (event.type === "notification_wake") order.push(`event:notify:${event.source}`);
		});
		try {
			assert.ok(scoped?.notifications);
			await scoped.notifications.notify({ source: "test", content: "ping" });
			assert.deepEqual(order, ["hook:notify:system", "hook:notify:end", "event:notify:test"]);

			await runtime.session.prompt("first tree prompt");
			const rawBranch = sessionManager.getBranch();
			const target = rawBranch.find(
				(entry) => entry.type === "message" && (entry.message as { role?: string }).role === "user",
			);
			assert.ok(target);
			order.length = 0;
			const result = await runtime.navigateTree(target.id, { summarize: false });
			assert.equal(result.cancelled, false);
			assert.deepEqual(order, ["hook:tree:start", "hook:tree:end"]);
			await assert.rejects(() => runtime.navigateTree("missing-entry", { summarize: false }), /not found/);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.3b: auto overflow recovery runs native lock/hook and accepts provided summary", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(
			dir,
			[
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "context_length_exceeded" }),
				fauxAssistantMessage("recovered after overflow"),
			],
			100,
		);
		const settingsManager = SettingsManager.inMemory({
			compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: 1 },
		});
		const events: string[] = [];
		let firstKeptEntryId = "";
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			compactionLockPort: {
				acquire(context) {
					events.push(`acquire:${context.reason}`);
				},
				release(context) {
					events.push(`release:${context.reason}`);
				},
			},
			features: [
				{
					id: "auto-overflow-provider",
					register(context) {
						context.compaction?.register((hookContext) => {
							events.push(`hook:${hookContext.reason}:${hookContext.willRetry}`);
							firstKeptEntryId = hookContext.branch.at(-1)?.id ?? "";
							return {
								action: "provide",
								compaction: { summary: "OVERFLOW SUMMARY", firstKeptEntryId, tokensBefore: 4 },
							};
						});
					},
				},
			],
			session: { modelRuntime, model, thinkingLevel: "off", tools: [], settingsManager },
		});
		try {
			await runtime.session.prompt("Please recover from overflow with this long prompt");
			assert.deepEqual(events, ["acquire:overflow", "hook:overflow:true", "release:overflow"]);
			assert.equal(
				runtime.session.getBranch().some((entry) => entry.type === "compaction"),
				true,
			);
			const text = JSON.stringify(runtime.session.getBranch());
			assert.match(text, /recovered after overflow/);
			assert.ok(firstKeptEntryId.length > 0);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.3b: notification_wake hook unregister fails closed without port delivery", async () => {
	const dir = makeTempDir();
	try {
		const notifications: Array<{ source: string; content: string }> = [];
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			notificationPort: {
				notify(message) {
					notifications.push({ source: message.source, content: message.content });
				},
			},
		});
		const events: RuntimeEvent[] = [];
		runtime.events.subscribe((event) => events.push(event));
		let scoped: FeatureContext | undefined;
		let releaseHook: (() => void) | undefined;
		let markStarted: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			releaseHook = resolve;
		});
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const unregister = await runtime.registerFeature({
			id: "notify-unregister",
			register(context) {
				scoped = context;
				context.lifecycle!.register("notification_wake", async () => {
					markStarted?.();
					await gate;
				});
			},
		});
		try {
			assert.ok(scoped?.notifications);
			const pending = scoped.notifications.notify({ source: "probe", content: "hidden wake" });
			await started;
			await unregister();
			releaseHook?.();
			await assert.rejects(async () => await pending, /featureContext:INACTIVE|runtime is disposed/);
			assert.deepEqual(notifications, []);
			assert.equal(
				events.some((event) => event.type === "notification_wake"),
				false,
			);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.3b: session_tree hook guards concurrent navigation/prompt and recovers after throw", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(dir, [
			fauxAssistantMessage("tree base"),
			fauxAssistantMessage("tree after"),
		]);
		const sessionManager = SessionManager.inMemory(dir);
		let mode: "throw" | "block" = "throw";
		let releaseHook: (() => void) | undefined;
		let markStarted: (() => void) | undefined;
		let gate: Promise<void> | undefined;
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [
				{
					id: "tree-guard",
					register(context) {
						context.lifecycle!.register("session_tree", async () => {
							if (mode === "throw") throw new Error("tree hook boom");
							markStarted?.();
							await gate;
						});
					},
				},
			],
			session: { modelRuntime, model, thinkingLevel: "off", tools: [], sessionManager },
		});
		try {
			await runtime.session.prompt("first tree prompt");
			const rawBranch = sessionManager.getBranch();
			const target = rawBranch.find(
				(entry) => entry.type === "message" && (entry.message as { role?: string }).role === "user",
			);
			assert.ok(target);
			const leafBefore = sessionManager.getLeafId();
			await assert.rejects(() => runtime.navigateTree(target.id, { summarize: false }), /tree hook boom/);
			assert.equal(sessionManager.getLeafId(), leafBefore);

			mode = "block";
			gate = new Promise<void>((resolve) => {
				releaseHook = resolve;
			});
			const started = new Promise<void>((resolve) => {
				markStarted = resolve;
			});
			const pendingNav = runtime.navigateTree(target.id, { summarize: false });
			await started;
			await assert.rejects(
				() => runtime.navigateTree(target.id, { summarize: false }),
				/Wait for the current compaction or tree navigation to finish/,
			);
			await assert.rejects(
				() => runtime.session.prompt("prompt during tree hook"),
				/Cannot submit a prompt while compaction is in progress/,
			);
			releaseHook?.();
			const navResult = await pendingNav;
			assert.equal(navResult.cancelled, false);
			await runtime.session.prompt("prompt after tree hook");
			assert.equal(sessionManager.getLeafId() !== leafBefore, true);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.3b: session_fork/session_resume transition seam runs waitable hooks and fails closed", async () => {
	const dir = makeTempDir();
	try {
		const order: string[] = [];
		let throwHooks = false;
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [
				{
					id: "session-transition-hooks",
					register(context) {
						context.lifecycle!.register("session_fork", async () => {
							order.push("fork:start");
							await new Promise((resolve) => setTimeout(resolve, 5));
							order.push("fork:end");
							if (throwHooks) throw new Error("fork hook boom");
						});
						context.lifecycle!.register("session_resume", () => {
							order.push("resume");
							if (throwHooks) throw new Error("resume hook boom");
						});
					},
				},
			],
		});
		try {
			let forked = false;
			await runtime.runSessionTransition("fork", () => {
				order.push("operation:fork");
				forked = true;
			});
			assert.equal(forked, true);
			assert.deepEqual(order, ["fork:start", "fork:end", "operation:fork"]);
			order.length = 0;
			let resumed = false;
			await runtime.runSessionTransition("resume", () => {
				order.push("operation:resume");
				resumed = true;
			});
			assert.equal(resumed, true);
			assert.deepEqual(order, ["resume", "operation:resume"]);

			order.length = 0;
			throwHooks = true;
			let blocked = false;
			await assert.rejects(
				() =>
					runtime.runSessionTransition("fork", () => {
						blocked = true;
					}),
				/fork hook boom/,
			);
			assert.equal(blocked, false);
			assert.deepEqual(order, ["fork:start", "fork:end"]);
			await assert.rejects(() => runtime.runSessionTransition("fork", () => {}), /fork hook boom/);
			await assert.rejects(() => runtime.runSessionTransition("resume", () => {}), /resume hook boom/);
			await assert.rejects(
				() => runtime.runSessionTransition("tree" as never, () => {}),
				/invalid session transition action/,
			);
			await assert.rejects(
				() => runtime.runSessionTransition("fork", null as never),
				/invalid session transition operation/,
			);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.3b: length-truncation recovery runs native overflow lock/hook and retries once", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(
			dir,
			[fauxAssistantMessage("truncated", { stopReason: "length" }), fauxAssistantMessage("recovered after length")],
			100,
		);
		const settingsManager = SettingsManager.inMemory({
			compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: 1 },
		});
		const events: string[] = [];
		let firstKeptEntryId = "";
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			compactionLockPort: {
				acquire(context) {
					events.push(`acquire:${context.reason}`);
				},
				release(context) {
					events.push(`release:${context.reason}`);
				},
			},
			features: [
				{
					id: "length-provider",
					register(context) {
						context.compaction?.register((hookContext) => {
							events.push(`hook:${hookContext.reason}:${hookContext.willRetry}`);
							firstKeptEntryId = hookContext.branch.at(-1)?.id ?? "";
							return {
								action: "provide",
								compaction: { summary: "LENGTH SUMMARY", firstKeptEntryId, tokensBefore: 5 },
							};
						});
					},
				},
			],
			session: { modelRuntime, model, thinkingLevel: "off", tools: [], settingsManager },
		});
		try {
			await runtime.session.prompt("Please recover from truncated response with this long prompt");
			assert.deepEqual(events, ["acquire:overflow", "hook:overflow:true", "release:overflow"]);
			assert.equal(
				runtime.session.getBranch().some((entry) => entry.type === "compaction"),
				true,
			);
			assert.match(JSON.stringify(runtime.session.getBranch()), /recovered after length/);
			assert.ok(firstKeptEntryId.length > 0);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Phase 1.3b: session transition rejects unregister-during-hook and concurrent transitions", async () => {
	const dir = makeTempDir();
	try {
		const runtime = await createRuntime({ cwd: dir, agentDir: join(dir, "agent") });
		try {
			let releaseUnregister: (() => void) | undefined;
			let startedUnregister: (() => void) | undefined;
			const unregisterGate = new Promise<void>((resolve) => {
				releaseUnregister = resolve;
			});
			const unregisterStarted = new Promise<void>((resolve) => {
				startedUnregister = resolve;
			});
			const unregisterFeature = await runtime.registerFeature({
				id: "transition-unregister",
				register(context) {
					context.lifecycle!.register("session_fork", async () => {
						startedUnregister?.();
						await unregisterGate;
					});
				},
			});
			let opCalled = false;
			const pending = runtime.runSessionTransition("fork", () => {
				opCalled = true;
			});
			await unregisterStarted;
			await unregisterFeature();
			releaseUnregister?.();
			await assert.rejects(pending, /HOOK_INVALIDATED|featureContext:INACTIVE/);
			assert.equal(opCalled, false);

			let releaseBusy: (() => void) | undefined;
			let startedBusy: (() => void) | undefined;
			const busyGate = new Promise<void>((resolve) => {
				releaseBusy = resolve;
			});
			const busyStarted = new Promise<void>((resolve) => {
				startedBusy = resolve;
			});
			let hookCalls = 0;
			await runtime.registerFeature({
				id: "transition-busy",
				register(context) {
					context.lifecycle!.register("session_fork", async () => {
						hookCalls += 1;
						startedBusy?.();
						await busyGate;
					});
				},
			});
			let firstOp = false;
			const first = runtime.runSessionTransition("fork", () => {
				firstOp = true;
			});
			await busyStarted;
			let secondOp = false;
			await assert.rejects(
				() =>
					runtime.runSessionTransition("fork", () => {
						secondOp = true;
					}),
				/sessionTransition:BUSY/,
			);
			assert.equal(hookCalls, 1);
			assert.equal(secondOp, false);
			releaseBusy?.();
			await first;
			assert.equal(firstOp, true);
			let thirdOp = false;
			await runtime.runSessionTransition("resume", () => {
				thirdOp = true;
			});
			assert.equal(thirdOp, true);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

type H1aSettled = Extract<RuntimeEvent, { type: "agent_settled" }> & {
	outcome?: string;
	generation?: number;
	origin?: string;
	error?: string;
};

function h1aSettled(events: readonly RuntimeEvent[]): H1aSettled[] {
	return events.filter((event) => event.type === "agent_settled") as H1aSettled[];
}

test("H1a: normal tool iteration settles once as completed", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(dir, [
			fauxAssistantMessage([fauxToolCall("echo_h1a", { value: "x" }, { id: "h1a-tool-1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("tool iteration done"),
		]);
		let executed = 0;
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			permissionPort: ALLOW_PERMISSION,
			sandboxPort: ALLOW_SANDBOX,
			features: [
				{
					id: "h1a-tools",
					register(context) {
						context.tools.register(
							testTool("echo_h1a", "echo", () => {
								executed += 1;
								return { content: [{ type: "text", text: "tool-ok" }] };
							}),
						);
					},
				},
			],
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["echo_h1a"] },
		});
		const events: RuntimeEvent[] = [];
		runtime.events.subscribe((event) => events.push(event));
		try {
			await runtime.session.prompt("run the tool", { origin: "direct-human" });
			const settled = h1aSettled(events);
			assert.equal(executed, 1);
			assert.equal(settled.length, 1);
			assert.equal(settled[0]?.aborted, false);
			assert.equal(settled[0]?.outcome, "completed");
			assert.equal(settled[0]?.generation, runtime.session.generation);
			assert.equal(settled[0]?.origin, "direct-human");
			assert.equal(settled[0]?.error, undefined);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("H1a: permanent provider error settles once with redacted error and never reuses previous success", async () => {
	const dir = makeTempDir();
	try {
		const secret = "sk-secret-h1a-123456789";
		const { modelRuntime, model, faux } = await createFauxModel(dir, [
			fauxAssistantMessage("previous success"),
			fauxAssistantMessage([], {
				stopReason: "error",
				errorMessage: `401 fixture-auth-failed api_key=${secret}`,
			}),
		]);
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			session: { modelRuntime, model, thinkingLevel: "off", tools: [] },
		});
		const events: RuntimeEvent[] = [];
		runtime.events.subscribe((event) => events.push(event));
		try {
			await runtime.session.prompt("first");
			const firstSettled = h1aSettled(events);
			assert.equal(firstSettled.length, 1);
			assert.equal(firstSettled[0]?.outcome, "completed");

			const beforeSecond = events.length;
			await runtime.session.prompt("second");
			const secondEvents = events.slice(beforeSecond);
			const secondSettled = h1aSettled(secondEvents);
			assert.equal(faux.state.callCount, 2);
			assert.equal(secondSettled.length, 1);
			assert.equal(secondSettled[0]?.aborted, false);
			assert.equal(secondSettled[0]?.outcome, "error");
			assert.match(secondSettled[0]?.error ?? "", /401/);
			assert.match(secondSettled[0]?.error ?? "", /api_key=\[redacted\]/);
			assert.equal((secondSettled[0]?.error ?? "").includes(secret), false);
			assert.equal((secondSettled[0]?.error ?? "").includes("previous success"), false);
			assert.equal(
				secondEvents.some((event) => event.type === "assistant_text_delta"),
				false,
			);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("H1a: retryable provider error then success settles once completed without extra Goal-style replay", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model, faux } = await createFauxModel(dir, [
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" }),
			fauxAssistantMessage("recovered after retry"),
		]);
		const settingsManager = SettingsManager.inMemory({
			retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 10 },
		});
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			session: { modelRuntime, model, thinkingLevel: "off", tools: [], settingsManager },
		});
		const events: RuntimeEvent[] = [];
		runtime.events.subscribe((event) => events.push(event));
		try {
			await runtime.session.prompt("retry me");
			const settled = h1aSettled(events);
			assert.equal(faux.state.callCount, 2);
			assert.equal(settled.length, 1);
			assert.equal(settled[0]?.outcome, "completed");
			assert.equal(settled[0]?.aborted, false);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("H1a: retries exhausted settles exactly once as error", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model, faux } = await createFauxModel(dir, [
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 upstream unavailable" }),
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 upstream unavailable" }),
			fauxAssistantMessage("must not be consumed"),
		]);
		const settingsManager = SettingsManager.inMemory({
			retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 10 },
		});
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			session: { modelRuntime, model, thinkingLevel: "off", tools: [], settingsManager },
		});
		const events: RuntimeEvent[] = [];
		runtime.events.subscribe((event) => events.push(event));
		try {
			await runtime.session.prompt("exhaust retries");
			const settled = h1aSettled(events);
			assert.equal(faux.state.callCount, 2);
			assert.equal(settled.length, 1);
			assert.equal(settled[0]?.outcome, "error");
			assert.match(settled[0]?.error ?? "", /503/);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("H1a: user cancellation settles once as aborted and never as completed", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(dir, [fauxAssistantMessage("x".repeat(4000))], 128000, {
			tokensPerSecond: 1000,
			tokenSize: { min: 100, max: 100 },
		});
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			session: { modelRuntime, model, thinkingLevel: "off", tools: [] },
		});
		let releaseFirstDelta: (() => void) | undefined;
		const firstDelta = new Promise<void>((resolve) => {
			releaseFirstDelta = resolve;
		});
		const events: RuntimeEvent[] = [];
		runtime.events.subscribe((event) => {
			events.push(event);
			if (event.type === "assistant_text_delta") releaseFirstDelta?.();
		});
		try {
			const promptPromise = runtime.session.prompt("cancel me");
			await Promise.race([
				firstDelta,
				new Promise<never>((_, reject) =>
					setTimeout(() => reject(new Error("timed out waiting for first delta")), 5000),
				),
			]);
			await runtime.session.abort();
			await promptPromise;
			const settled = h1aSettled(events);
			assert.equal(settled.length, 1);
			assert.equal(settled[0]?.aborted, true);
			assert.equal(settled[0]?.outcome, "aborted");
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("H1a: empty model response settles as empty, not completed", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(dir, [fauxAssistantMessage([], { stopReason: "stop" })]);
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			session: { modelRuntime, model, thinkingLevel: "off", tools: [] },
		});
		const events: RuntimeEvent[] = [];
		runtime.events.subscribe((event) => events.push(event));
		try {
			await runtime.session.prompt("empty reply");
			const settled = h1aSettled(events);
			assert.equal(settled.length, 1);
			assert.equal(settled[0]?.outcome, "empty");
			assert.equal(settled[0]?.aborted, false);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("H1a: normalizeSessionEvent maps settled outcome/generation/origin fail-closed", () => {
	const mapped = normalizeSessionEvent(
		{ type: "agent_settled", aborted: false } as AgentSessionEvent,
		{
			generation: 4,
			origin: "direct-human",
			settle: { outcome: "completed" },
		} as Parameters<typeof normalizeSessionEvent>[1] & {
			settle: { outcome: "completed" };
		},
	) as unknown as H1aSettled | undefined;
	assert.equal(mapped?.type, "agent_settled");
	assert.equal(mapped?.outcome, "completed");
	assert.equal(mapped?.generation, 4);
	assert.equal(mapped?.origin, "direct-human");
	const fallback = normalizeSessionEvent({ type: "agent_settled", aborted: false } as AgentSessionEvent, {
		generation: 4,
		origin: "direct-human",
	}) as unknown as H1aSettled | undefined;
	assert.equal(fallback?.outcome, "empty");
	assert.equal(fallback?.generation, 4);
	const aborted = normalizeSessionEvent({ type: "agent_settled", aborted: true } as AgentSessionEvent, {
		generation: 4,
		origin: "direct-human",
	}) as unknown as H1aSettled | undefined;
	assert.equal(aborted?.outcome, "aborted");
});

test("H2c: initialSessionGeneration seeds monotonic generation and rejects invalid values", async () => {
	const dir = makeTempDir();
	try {
		const seeded = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			initialSessionGeneration: 7,
		});
		try {
			assert.equal(seeded.session.generation, 7);
			assert.equal(
				seeded.session.getBranch().some((entry) => entry.type === "message"),
				false,
			);
		} finally {
			await seeded.dispose();
		}
		for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			await assert.rejects(
				() =>
					createRuntime({
						cwd: dir,
						agentDir: join(dir, "agent"),
						initialSessionGeneration: invalid,
					}),
				/invalid runtime initialSessionGeneration/,
			);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("H2c: runSessionTransition(new) skips hooks, rejects busy runs and blocks session writes during transition", async () => {
	const dir = makeTempDir();
	try {
		const { modelRuntime, model } = await createFauxModel(dir, [fauxAssistantMessage("x".repeat(4000))], 128000, {
			tokensPerSecond: 1000,
			tokenSize: { min: 100, max: 100 },
		});
		let forkHooks = 0;
		let resumeHooks = 0;
		const runtime = await createRuntime({
			cwd: dir,
			agentDir: join(dir, "agent"),
			features: [
				{
					id: "h2c-hooks",
					register(context) {
						context.lifecycle!.register("session_fork", () => {
							forkHooks += 1;
						});
						context.lifecycle!.register("session_resume", () => {
							resumeHooks += 1;
						});
					},
				},
			],
			session: { modelRuntime, model, thinkingLevel: "off", tools: [] },
		});
		try {
			let releaseFirstDelta: (() => void) | undefined;
			const firstDelta = new Promise<void>((resolve) => {
				releaseFirstDelta = resolve;
			});
			runtime.events.subscribe((event) => {
				if (event.type === "assistant_text_delta") releaseFirstDelta?.();
			});
			const promptPromise = runtime.session.prompt("busy run");
			await Promise.race([
				firstDelta,
				new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out waiting for delta")), 5000)),
			]);
			let transitionCalled = false;
			await assert.rejects(
				() =>
					runtime.runSessionTransition("new", () => {
						transitionCalled = true;
					}),
				/sessionTransition:BUSY/,
			);
			assert.equal(transitionCalled, false);
			await runtime.session.abort();
			await promptPromise;

			let newCalled = false;
			await runtime.runSessionTransition("new", () => {
				newCalled = true;
			});
			assert.equal(newCalled, true);
			assert.equal(forkHooks, 0);
			assert.equal(resumeHooks, 0);
			assert.equal(runtime.session.generation, 1);

			let releaseHook: (() => void) | undefined;
			let hookStarted: (() => void) | undefined;
			const hookStartedPromise = new Promise<void>((resolve) => {
				hookStarted = resolve;
			});
			await runtime.registerFeature({
				id: "h2c-blocking-hook",
				register(context) {
					context.lifecycle!.register("session_resume", async () => {
						hookStarted?.();
						await new Promise<void>((resolve) => {
							releaseHook = resolve;
						});
					});
				},
			});
			let resumed = false;
			const transition = runtime.runSessionTransition("resume", () => {
				resumed = true;
			});
			await hookStartedPromise;
			await assert.rejects(() => runtime.session.prompt("during transition"), /sessionTransition:BUSY/);
			assert.throws(
				() => runtime.session.appendCustomEntry("during-transition", { ok: true }),
				/sessionTransition:BUSY/,
			);
			await assert.rejects(() => runtime.compact(), /sessionTransition:BUSY/);
			await assert.rejects(() => runtime.navigateTree("leaf"), /sessionTransition:BUSY/);
			const nestedResult = await runtime.executeTool("any_tool", {});
			assert.equal(nestedResult.isError, true);
			assert.match(JSON.stringify(nestedResult), /sessionTransition:BUSY/);
			releaseHook?.();
			await transition;
			assert.equal(resumed, true);
		} finally {
			await runtime.dispose();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
