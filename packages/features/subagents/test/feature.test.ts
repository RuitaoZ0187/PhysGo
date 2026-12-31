import assert from "node:assert/strict";
import test from "node:test";
import type {
	FeatureContext,
	SessionBranchEntry,
	ToolExecutionContext,
	ToolRegistration,
	ToolResult,
} from "@physgo/contracts";
import { defaultConfig } from "../src/config.ts";
import {
	createSubagentsFeature,
	type SubagentChildHandle,
	type SubagentHostEvent,
	type SubagentHostPort,
	type SubagentHostStartRequest,
	workerPromptHeader,
} from "../src/feature.ts";
import { resetGateStateForTest } from "../src/gate.ts";
import { rolePrompt } from "../src/roles.ts";

const EXEC_CONTEXT = {
	toolCallId: "call-1",
	sessionId: "session-main",
	cwd: "/tmp/subagents-workspace",
	sandbox: { mode: "none" as const, writableRoots: [] },
};

function createHarness(
	options: {
		child?: boolean;
		interactive?: Parameters<typeof createSubagentsFeature>[0]["interactive"];
		gateContext?: Parameters<typeof createSubagentsFeature>[0]["gateContext"];
		maxRunning?: number;
		parentCost?: () => number;
		runStatus?: (status: string) => void;
		readOnly?: boolean;
		withHost?: boolean;
		withSendToMain?: boolean;
		spawnOverride?: (request: SubagentHostStartRequest) => Promise<SubagentChildHandle>;
		sendOverride?: (alias: string, message: string, mode: string) => Promise<void>;
	} = {},
) {
	const config = defaultConfig();
	if (options.maxRunning !== undefined) config.limits.maxRunning = options.maxRunning;
	const starts: SubagentHostStartRequest[] = [];
	const sends: Array<{ alias: string; message: string; mode: string }> = [];
	const stopped: string[] = [];
	const toMain: string[] = [];
	const notifications: Array<{ source: string; content: string; details?: unknown }> = [];
	let listener: ((event: SubagentHostEvent) => void) | undefined;
	let shutdownCalls = 0;
	const host: SubagentHostPort = {
		async spawn(request): Promise<SubagentChildHandle> {
			starts.push(request);
			if (options.spawnOverride) return await options.spawnOverride(request);
			return {
				alias: request.alias,
				async send(message, mode) {
					if (options.sendOverride) await options.sendOverride(request.alias, message, mode);
					sends.push({ alias: request.alias, message, mode });
				},
				async stop() {
					stopped.push(request.alias);
				},
			};
		},
		onEvent(handler) {
			listener = handler;
			return () => {
				if (listener === handler) listener = undefined;
			};
		},
		async shutdown() {
			shutdownCalls += 1;
		},
		...(options.withSendToMain
			? {
					async sendToMain(message: string) {
						toMain.push(message);
					},
				}
			: {}),
	};
	const branch: SessionBranchEntry[] = [
		{
			id: "u1",
			parentId: null,
			type: "message",
			message: { role: "user", content: [{ type: "text", text: "parent request" }] },
		},
		{
			id: "a1",
			parentId: "u1",
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text: "parent answer" }] },
		},
	];
	const tools: ToolRegistration[] = [];
	let sessionGeneration = 3;
	let generationError: Error | undefined;
	const context = {
		session: {
			id: "session-main",
			get generation() {
				if (generationError) throw generationError;
				return sessionGeneration;
			},
			cwd: "/tmp/subagents-workspace",
			getBranch: () => branch,
			appendCustomEntry: () => "entry",
			subscribe: () => () => {},
			prompt: async () => {},
			abort: async () => {},
		},
		events: { subscribe: () => () => {} },
		tools: {
			register(tool: ToolRegistration) {
				tools.push(tool);
				return () => {};
			},
			list: () => tools,
		},
		commands: { register: () => () => {}, list: () => [] },
		decisions: {
			request: async (request: { requestId: string }) => ({ requestId: request.requestId, action: "cancel" }),
		},
		notifications: {
			notify(message: { source: string; content: string; details?: unknown }) {
				notifications.push(message);
			},
		},
	} as unknown as FeatureContext;
	const feature = createSubagentsFeature({
		parentCost: options.parentCost,
		...(options.runStatus ? { runDispatch: () => options.runStatus! } : {}),
		...(options.readOnly ? { readOnly: true } : {}),
		agentDir: "/tmp/subagents-agent",
		...(options.interactive ? { interactive: options.interactive } : {}),
		config,
		...(options.withHost === false ? {} : { host }),
		isChild: options.child ?? false,
		...(options.gateContext === undefined ? {} : { gateContext: options.gateContext }),
		now: () => 1000,
	});
	feature.register(context);
	return {
		feature,
		tools,
		host,
		starts,
		sends,
		stopped,
		toMain,
		notifications,
		branch,
		emit(event: SubagentHostEvent) {
			listener?.(event);
		},
		get shutdownCalls() {
			return shutdownCalls;
		},
		setGeneration(value: number) {
			sessionGeneration = value;
		},
		setGenerationError(error: Error | undefined) {
			generationError = error;
		},
		async call(name: string, input: unknown, signal?: AbortSignal): Promise<ToolResult> {
			const tool = tools.find((item) => item.name === name);
			assert.ok(tool, `tool ${name} registered`);
			const base: ToolExecutionContext = {
				toolCallId: EXEC_CONTEXT.toolCallId,
				sessionId: EXEC_CONTEXT.sessionId,
				cwd: EXEC_CONTEXT.cwd,
				sandbox: { mode: "none", writableRoots: [] },
			};
			const executionContext: ToolExecutionContext = signal === undefined ? base : { ...base, signal };
			return (await tool.execute(executionContext, input)) as ToolResult;
		},
	};
}

function parse(result: ToolResult): any {
	return JSON.parse(result.content[0]?.text ?? "null");
}

test("subagents registers main tools, leaf child bridge, and rejects malformed input", async () => {
	const main = createHarness();
	assert.deepEqual(main.tools.map((tool) => tool.name).sort(), ["list_agents", "send_message", "subagent"]);
	const invalid = await main.call("subagent", {
		role: "discuss",
		task: "x",
		task_mode: "artifact",
		context_mode: "clean",
	});
	assert.equal(invalid.isError, true);
	assert.match(invalid.content[0]?.text ?? "", /SUBAGENT_INVALID_PARAMS/);
	const override = await main.call("subagent", {
		role: "worker",
		task: "x",
		task_mode: "artifact",
		context_mode: "clean",
		model: "gpt-6.3-astra",
	});
	assert.equal(override.isError, true);
	assert.match(override.content[0]?.text ?? "", /SUBAGENT_MODEL_OVERRIDE/);
	assert.equal(main.starts.length, 0);
	await main.feature.dispose?.();

	const child = createHarness({ child: true, withSendToMain: true });
	assert.deepEqual(
		child.tools.map((tool) => tool.name),
		["send_message"],
	);
	const deniedTarget = await child.call("send_message", { to: "worker-1", message: "hi" });
	assert.equal(deniedTarget.isError, true);
	const deniedMode = await child.call("send_message", { to: "main", message: "hi", mode: "followup" });
	assert.equal(deniedMode.isError, true);
	const sent = await child.call("send_message", { to: "main", message: "hello main", mode: "inject" });
	assert.notEqual(sent.isError, true);
	assert.deepEqual(child.toMain, ["hello main"]);
	await child.feature.dispose?.();

	const noBridge = createHarness({ child: true, withSendToMain: false });
	const noBridgeResult = await noBridge.call("send_message", { to: "main", message: "hi", mode: "inject" });
	assert.equal(noBridgeResult.isError, true);
	assert.match(noBridgeResult.content[0]?.text ?? "", /SUBAGENT_BRIDGE_UNAVAILABLE/);
	await noBridge.feature.dispose?.();

	const defaultNoHostChild = createHarness({ child: true, withHost: false });
	const defaultNoHostResult = await defaultNoHostChild.call("send_message", {
		to: "main",
		message: "hi",
		mode: "inject",
	});
	assert.equal(defaultNoHostResult.isError, true);
	assert.match(defaultNoHostResult.content[0]?.text ?? "", /SUBAGENT_BRIDGE_UNAVAILABLE/);
	await defaultNoHostChild.feature.dispose?.();
});

test("subagents dispatch validates context, builds clean/brief/fork payloads and routes roles", async () => {
	const harness = createHarness();
	try {
		const briefMissing = await harness.call("subagent", {
			role: "worker",
			task: "do brief",
			task_mode: "artifact",
			context_mode: "brief",
		});
		assert.equal(briefMissing.isError, true);
		assert.match(briefMissing.content[0]?.text ?? "", /SUBAGENT_CONTEXT_ERROR/);

		const brief = await harness.call("subagent", {
			role: "worker",
			task: "do brief",
			task_mode: "artifact",
			context_mode: "brief",
			context: "minimal context",
			label: "brief worker",
		});
		assert.notEqual(brief.isError, true);
		assert.match(JSON.stringify(harness.starts[0]?.payload.pack), /minimal context/);
		assert.equal(harness.starts[0]?.alias, "worker-1");
		assert.equal(harness.starts[0]?.route.provider, defaultConfig().roles.worker.provider);
		assert.equal(harness.starts[0]?.parentSessionId, "session-main");
		assert.equal(harness.starts[0]?.parentGeneration, 3);

		// Force a second spawn and fork the parent's completed interaction.
		const fork = await harness.call("subagent", {
			role: "thinker",
			task: "analyze fork",
			task_mode: "evidence",
			context_mode: "fork",
			new_agent_reason: "parallel analysis",
		});
		assert.notEqual(fork.isError, true);
		assert.match(fork.content[0]?.text ?? "", /filtered text only.*No images sent.*workspace image/);
		const forkRequest = harness.starts[1];
		assert.equal(forkRequest?.alias, "thinker-1");
		assert.equal(forkRequest?.payload.mode, "fork");
		assert.equal(forkRequest?.payload.meta.turnsSelected, 1);
		assert.match(forkRequest?.payload.pack ?? "", /parent request/);

		const extraField = await harness.call("subagent", {
			role: "reviewer",
			task: "x",
			task_mode: "artifact",
			context_mode: "clean",
			extra_evil: "yes",
		});
		assert.equal(extraField.isError, true);
		assert.match(extraField.content[0]?.text ?? "", /SUBAGENT_INVALID_PARAMS/);
		const extraList = await harness.call("list_agents", { extra: "no" });
		assert.equal(extraList.isError, true);
		assert.match(extraList.content[0]?.text ?? "", /SUBAGENT_INVALID_PARAMS/);

		const hugeCodex = await harness.call("subagent", {
			role: "codex",
			task: "x".repeat(40_000),
			task_mode: "evidence",
			context_mode: "clean",
		});
		assert.equal(hugeCodex.isError, true);
		assert.match(hugeCodex.content[0]?.text ?? "", /SUBAGENT_CODEX_PAYLOAD_LIMIT/);

		const revoked = await harness.call(
			"subagent",
			{
				role: "reviewer",
				task: "x",
				task_mode: "artifact",
				context_mode: "clean",
			},
			AbortSignal.abort(),
		);
		assert.equal(revoked.isError, true);
		assert.match(revoked.content[0]?.text ?? "", /SUBAGENT_ABORTED/);
	} finally {
		await harness.feature.dispose?.();
	}
});

test("subagents codex manual gate fails closed and consumes one-time TUI approval", async () => {
	resetGateStateForTest();
	const denied = createHarness();
	try {
		const result = await denied.call("subagent", {
			role: "codex",
			task: "review this",
			task_mode: "evidence",
			context_mode: "clean",
		});
		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /SUBAGENT_CODEX_APPROVAL_REQUIRED/);
		assert.equal(denied.starts.length, 0);
	} finally {
		await denied.feature.dispose?.();
	}

	let confirmCalls = 0;
	const approved = createHarness({
		gateContext: {
			mode: "tui",
			hasUI: true,
			ui: {
				async confirm() {
					confirmCalls += 1;
					return true;
				},
			},
		},
	});
	try {
		const badModel = await approved.call("subagent", {
			role: "codex",
			task: "review",
			task_mode: "evidence",
			context_mode: "clean",
			model: "gpt-unknown",
		});
		assert.equal(badModel.isError, true);
		assert.match(badModel.content[0]?.text ?? "", /SUBAGENT_CODEX_MODEL/);
		assert.equal(confirmCalls, 0);
		const longModel = await approved.call("subagent", {
			role: "codex",
			task: "review",
			task_mode: "evidence",
			context_mode: "clean",
			model: "m".repeat(2_000),
		});
		assert.equal(longModel.isError, true);
		assert.equal((longModel.content[0]?.text ?? "").length < 400, true);

		const approvedResult = await approved.call("subagent", {
			role: "codex",
			task: "review",
			task_mode: "evidence",
			context_mode: "clean",
			model: "gpt-6.3-astra",
			reasoning_effort: "low",
		});
		assert.notEqual(approvedResult.isError, true);
		assert.equal(confirmCalls, 1);
		assert.equal(approved.starts[0]?.route.model, "gpt-6.3-astra");
		assert.equal(approved.starts[0]?.route.thinking, "low");

		const forkOverride = await approved.call("subagent", {
			role: "codex",
			task: "review",
			task_mode: "evidence",
			context_mode: "fork",
			model: "gpt-6.3-astra",
		});
		assert.equal(forkOverride.isError, true);
		assert.match(forkOverride.content[0]?.text ?? "", /SUBAGENT_CODEX_OVERRIDE/);
		assert.equal(confirmCalls, 1);

		// Same route/mode/context reuses the idle codex agent only after fresh approval.
		approved.emit({ type: "status", alias: "codex-1", status: "idle" });
		const reused = await approved.call("subagent", {
			reuse: true,
			role: "codex",
			task: "follow up task",
			task_mode: "evidence",
			context_mode: "clean",
			model: "gpt-6.3-astra",
			reasoning_effort: "low",
		});
		assert.notEqual(reused.isError, true);
		assert.equal(parse(reused).reused, true);
		assert.equal(parse(reused).alias, "codex-1");
		assert.equal(confirmCalls, 2);
		assert.equal(approved.starts.length, 1);
		assert.deepEqual(approved.sends.at(-1)?.alias, "codex-1");

		// Different route/model/effort/task/context spawns a new codex agent (never reuses mismatched target).
		approved.emit({ type: "status", alias: "codex-1", status: "idle" });
		const different = await approved.call("subagent", {
			role: "codex",
			task: "artifact review",
			task_mode: "artifact",
			context_mode: "brief",
			context: "brief context",
			model: "gpt-6.2-sol",
			reasoning_effort: "low",
		});
		assert.notEqual(different.isError, true);
		assert.equal(parse(different).reused, false);
		assert.equal(parse(different).alias, "codex-2");
		assert.equal(parse(different).route.model, "gpt-6.2-sol");
		assert.equal(parse(different).route.thinking, "low");
		assert.equal(confirmCalls, 3);
		assert.equal(approved.starts.length, 2);
		const listed = parse(await approved.call("list_agents", {}));
		const first = listed.agents.find((agent: { alias: string }) => agent.alias === "codex-1");
		assert.equal(first?.taskMode, "evidence");
		assert.equal(first?.contextMode, "clean");

		const message = await approved.call("send_message", { to: "codex-1", message: "follow up", mode: "inject" });
		assert.notEqual(message.isError, true, JSON.stringify(message));
		assert.equal(confirmCalls, 4);
		assert.deepEqual(approved.sends.at(-1), { alias: "codex-1", message: "follow up", mode: "inject" });

		const extraSend = await approved.call("send_message", {
			to: "codex-1",
			message: "x",
			mode: "inject",
			extra: true,
		});
		assert.equal(extraSend.isError, true);
		assert.match(extraSend.content[0]?.text ?? "", /SUBAGENT_INVALID_PARAMS/);
	} finally {
		await approved.feature.dispose?.();
	}

	// A target state change during approval invalidates the pending send.
	let staleHarness: ReturnType<typeof createHarness> | undefined;
	let confirmMode: () => Promise<boolean> | boolean = () => true;
	const stale = createHarness({
		gateContext: {
			mode: "tui",
			hasUI: true,
			ui: {
				async confirm() {
					return await confirmMode();
				},
			},
		},
	});
	staleHarness = stale;
	try {
		const spawned = await stale.call("subagent", {
			role: "codex",
			task: "review",
			task_mode: "evidence",
			context_mode: "clean",
		});
		assert.notEqual(spawned.isError, true);
		stale.emit({ type: "status", alias: "codex-1", status: "idle" });
		confirmMode = () => {
			staleHarness?.emit({ type: "status", alias: "codex-1", status: "failed", summary: "gone" });
			return true;
		};
		const staleMessage = await stale.call("send_message", { to: "codex-1", message: "too late", mode: "inject" });
		assert.equal(staleMessage.isError, true);
		assert.match(staleMessage.content[0]?.text ?? "", /SUBAGENT_CODEX_APPROVAL_STALE/);
		assert.equal(stale.sends.length, 0);
	} finally {
		await stale.feature.dispose?.();
	}
});

test("subagents enforces maxRunning, reuses idle agents, emits wakes and paginates/filter list", async () => {
	const harness = createHarness({ maxRunning: 1 });
	try {
		const first = await harness.call("subagent", {
			role: "worker",
			task: "first task",
			task_mode: "artifact",
			context_mode: "clean",
		});
		assert.notEqual(first.isError, true);
		const limited = await harness.call("subagent", {
			role: "worker",
			task: "second task",
			task_mode: "artifact",
			context_mode: "clean",
			new_agent_reason: "force new",
		});
		assert.equal(limited.isError, true);
		assert.match(limited.content[0]?.text ?? "", /SUBAGENT_LIMIT/);

		harness.emit({ type: "status", alias: "unknown", status: "failed" });
		assert.equal(harness.notifications.length, 0);
		harness.emit({ type: "status", alias: "worker-1", status: "idle", summary: "all done" });
		assert.equal(harness.notifications.length, 1);
		assert.equal(harness.notifications[0]?.source, "subagents");
		assert.match(harness.notifications[0]?.content ?? "", /worker-1 idle: all done/);
		harness.emit({ type: "status", alias: "worker-1", status: "idle", summary: "all done" });
		assert.equal(harness.notifications.length, 1);

		const second = await harness.call("subagent", {
			role: "worker",
			task: "second task",
			task_mode: "artifact",
			context_mode: "clean",
			new_agent_reason: "force new",
		});
		assert.notEqual(second.isError, true);
		assert.equal(parse(second).alias, "worker-2");
		assert.equal(harness.starts.length, 2);
		// Idle reuse also counts against maxRunning: worker-1 is idle but worker-2 is running.
		const limitedReuse = await harness.call("subagent", {
			role: "worker",
			task: "reuse blocked",
			task_mode: "artifact",
			context_mode: "clean",
		});
		assert.equal(limitedReuse.isError, true);
		assert.match(limitedReuse.content[0]?.text ?? "", /SUBAGENT_LIMIT/);
		const limitedFollowup = await harness.call("send_message", {
			to: "worker-1",
			message: "start a new run",
			mode: "followup",
		});
		assert.equal(limitedFollowup.isError, true);
		assert.match(limitedFollowup.content[0]?.text ?? "", /SUBAGENT_LIMIT/);
		assert.equal(harness.sends.length, 0);

		harness.emit({ type: "status", alias: "worker-2", status: "idle", summary: "second done" });
		assert.equal(harness.notifications.length, 2);
		const reused = await harness.call("subagent", {
			reuse: true,
			role: "worker",
			task: "reuse task",
			task_mode: "artifact",
			context_mode: "clean",
		});
		assert.notEqual(reused.isError, true);
		assert.equal(parse(reused).reused, true);
		assert.equal(parse(reused).alias, "worker-1");
		assert.equal(harness.starts.length, 2);
		assert.equal(harness.sends.at(-1)?.alias, "worker-1");
		assert.equal(harness.sends.at(-1)?.mode, "followup");

		// Mismatched task/context does not reuse an idle agent.
		harness.emit({ type: "status", alias: "worker-1", status: "idle" });
		const listedBefore = await harness.call("send_message", {
			to: "worker-2",
			message: "interrupt now",
			mode: "interrupt",
		});
		assert.notEqual(listedBefore.isError, true, JSON.stringify(listedBefore));
		const empty = await harness.call("send_message", { to: "worker-1", message: "  ", mode: "followup" });
		assert.equal(empty.isError, true);
		assert.match(empty.content[0]?.text ?? "", /SUBAGENT_EMPTY_MESSAGE/);
		const unknown = await harness.call("send_message", { to: "ghost-1", message: "x" });
		assert.equal(unknown.isError, true);
		assert.match(unknown.content[0]?.text ?? "", /SUBAGENT_UNKNOWN_TARGET/);

		const list = await harness.call("list_agents", { status: "idle" });
		assert.notEqual(list.isError, true);
		assert.deepEqual(
			parse(list).agents.map((agent: { alias: string }) => agent.alias),
			["worker-1", "worker-2"],
		);
		const paginated = await harness.call("list_agents", { limit: 1 });
		assert.equal(parse(paginated).agents.length, 1);
		const badCursor = await harness.call("list_agents", { cursor: "missing" });
		assert.equal(badCursor.isError, true);
		assert.match(badCursor.content[0]?.text ?? "", /SUBAGENT_INVALID_CURSOR/);
	} finally {
		await harness.feature.dispose?.();
	}
	assert.equal(harness.stopped.includes("worker-1"), true);
	assert.equal(harness.stopped.includes("worker-2"), true);
	assert.equal(harness.shutdownCalls, 1);
});

test("subagents host unavailable fails closed and dispose ignores late host events", async () => {
	const noHost = createHarness({ withHost: false });
	try {
		const result = await noHost.call("subagent", {
			role: "worker",
			task: "do work",
			task_mode: "artifact",
			context_mode: "clean",
		});
		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /SUBAGENT_SPAWN_FAILED/);
	} finally {
		await noHost.feature.dispose?.();
	}
	const harness = createHarness();
	const dispatched = await harness.call("subagent", {
		role: "worker",
		task: "late event",
		task_mode: "artifact",
		context_mode: "clean",
	});
	assert.notEqual(dispatched.isError, true);
	await harness.feature.dispose?.();
	harness.emit({ type: "status", alias: "worker-1", status: "failed", summary: "late" });
	assert.equal(harness.notifications.length, 0);
});

test("subagents dispose cancels in-flight spawn/approval and stops late handles", async () => {
	let releaseSpawn: ((handle: SubagentChildHandle) => void) | undefined;
	let spawnStarted: (() => void) | undefined;
	const spawnGate = new Promise<SubagentChildHandle>((resolve) => {
		releaseSpawn = resolve;
	});
	const spawnSeen = new Promise<void>((resolve) => {
		spawnStarted = resolve;
	});
	const lateStops: string[] = [];
	const spawnHarness = createHarness({
		spawnOverride: async () => {
			spawnStarted?.();
			return await spawnGate;
		},
	});
	const pendingSpawn = spawnHarness.call("subagent", {
		role: "worker",
		task: "in-flight spawn",
		task_mode: "artifact",
		context_mode: "clean",
	});
	await spawnSeen;
	const disposeSpawn = spawnHarness.feature.dispose?.();
	releaseSpawn?.({
		alias: "worker-1",
		async send() {},
		async stop() {
			lateStops.push("worker-1");
		},
	});
	const spawnResult = await pendingSpawn;
	assert.equal(spawnResult.isError, true);
	assert.match(spawnResult.content[0]?.text ?? "", /SUBAGENTS_DISPOSED/);
	assert.deepEqual(lateStops, ["worker-1"]);
	assert.equal(spawnHarness.feature.list().length, 0);
	await disposeSpawn;

	let releaseConfirm: ((value: boolean) => void) | undefined;
	let confirmStarted: (() => void) | undefined;
	const confirmGate = new Promise<boolean>((resolve) => {
		releaseConfirm = resolve;
	});
	const confirmSeen = new Promise<void>((resolve) => {
		confirmStarted = resolve;
	});
	const approvalHarness = createHarness({
		gateContext: {
			mode: "tui",
			hasUI: true,
			ui: {
				async confirm() {
					confirmStarted?.();
					return await confirmGate;
				},
			},
		},
	});
	const pendingApproval = approvalHarness.call("subagent", {
		role: "codex",
		task: "in-flight approval",
		task_mode: "evidence",
		context_mode: "clean",
	});
	await confirmSeen;
	const disposeApproval = approvalHarness.feature.dispose?.();
	releaseConfirm?.(true);
	const approvalResult = await pendingApproval;
	assert.equal(approvalResult.isError, true);
	assert.match(approvalResult.content[0]?.text ?? "", /SUBAGENTS_DISPOSED/);
	assert.equal(approvalHarness.starts.length, 0);
	assert.equal(approvalHarness.sends.length, 0);
	await disposeApproval;

	let releaseAbortConfirm: ((value: boolean) => void) | undefined;
	let abortConfirmStarted: (() => void) | undefined;
	const abortConfirmGate = new Promise<boolean>((resolve) => {
		releaseAbortConfirm = resolve;
	});
	const abortConfirmSeen = new Promise<void>((resolve) => {
		abortConfirmStarted = resolve;
	});
	const abortHarness = createHarness({
		gateContext: {
			mode: "tui",
			hasUI: true,
			ui: {
				async confirm() {
					abortConfirmStarted?.();
					return await abortConfirmGate;
				},
			},
		},
	});
	const controller = new AbortController();
	const pendingAbort = abortHarness.call(
		"subagent",
		{ role: "codex", task: "abort approval", task_mode: "evidence", context_mode: "clean" },
		controller.signal,
	);
	await abortConfirmSeen;
	controller.abort();
	releaseAbortConfirm?.(true);
	const abortResult = await pendingAbort;
	assert.equal(abortResult.isError, true);
	assert.match(abortResult.content[0]?.text ?? "", /SUBAGENT_ABORTED/);
	assert.equal(abortHarness.starts.length, 0);
	await abortHarness.feature.dispose?.();
});

test("subagents deduplicates terminal notifications and clones bounded outcome/summary", async () => {
	const harness = createHarness();
	try {
		const spawned = await harness.call("subagent", {
			role: "worker",
			task: "notify work",
			task_mode: "artifact",
			context_mode: "clean",
		});
		assert.notEqual(spawned.isError, true);
		const originOutcome = { nested: { value: 1 }, text: "ok" };
		harness.emit({ type: "status", alias: "worker-1", status: "idle", summary: "done", outcome: originOutcome });
		assert.equal(harness.notifications.length, 1);
		const details = harness.notifications[0]?.details as {
			outcome?: { readonly nested?: { value?: number } };
		};
		assert.equal(Object.isFrozen(details.outcome), true);
		assert.equal(Object.isFrozen(details.outcome?.nested), true);
		originOutcome.nested.value = 2;
		assert.equal(details.outcome?.nested?.value, 1);

		harness.emit({ type: "status", alias: "worker-1", status: "idle", summary: "done again" });
		assert.equal(harness.notifications.length, 1);
		harness.emit({ type: "status", alias: "worker-1", status: "failed", summary: "x".repeat(5_000) });
		assert.equal(harness.notifications.length, 2);
		const failedDetails = harness.notifications[1]?.details as { summary?: string };
		assert.equal((failedDetails.summary ?? "").length, 4_000);
		assert.equal(failedDetails.summary?.endsWith("…"), true);
		const full = await harness.call("list_agents", { aliases: ["worker-1"], full: true });
		assert.ok(full.content[0]!.text.includes("x".repeat(5000)));
		harness.emit({ type: "status", alias: "worker-1", status: "failed", summary: "duplicate failed" });
		assert.equal(harness.notifications.length, 2);

		harness.emit({ type: "status", alias: "worker-1", status: "running" });
		assert.equal(harness.notifications.length, 2);
		harness.emit({ type: "status", alias: "worker-1", status: "idle", summary: "new run done" });
		assert.equal(harness.notifications.length, 3);
		assert.match(harness.notifications[2]?.content ?? "", /worker-1 idle: new run done/);
	} finally {
		await harness.feature.dispose?.();
	}
});

test("subagents rejects invalid handles and honors abort on send/list/bridge calls", async () => {
	const invalidStops: string[] = [];
	const invalid = createHarness({
		spawnOverride: async (request) =>
			({
				alias: request.alias,
				async stop() {
					invalidStops.push(request.alias);
				},
			}) as unknown as SubagentChildHandle,
	});
	try {
		const result = await invalid.call("subagent", {
			role: "worker",
			task: "invalid handle",
			task_mode: "artifact",
			context_mode: "clean",
		});
		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /SUBAGENT_HOST_INVALID_HANDLE/);
		assert.deepEqual(invalidStops, ["worker-1"]);
		assert.equal(invalid.feature.list()[0]?.status, "failed");
	} finally {
		await invalid.feature.dispose?.();
	}

	const harness = createHarness();
	try {
		const spawned = await harness.call("subagent", {
			role: "worker",
			task: "abort checks",
			task_mode: "artifact",
			context_mode: "clean",
		});
		assert.notEqual(spawned.isError, true);
		const aborted = AbortSignal.abort();
		const sendAborted = await harness.call(
			"send_message",
			{ to: "worker-1", message: "do not send", mode: "followup" },
			aborted,
		);
		assert.equal(sendAborted.isError, true);
		assert.match(sendAborted.content[0]?.text ?? "", /SUBAGENT_ABORTED/);
		assert.equal(harness.sends.length, 0);
		const listAborted = await harness.call("list_agents", {}, aborted);
		assert.equal(listAborted.isError, true);
		assert.match(listAborted.content[0]?.text ?? "", /SUBAGENT_ABORTED/);
	} finally {
		await harness.feature.dispose?.();
	}

	const child = createHarness({ child: true, withSendToMain: true });
	try {
		const abortedChild = await child.call(
			"send_message",
			{ to: "main", message: "no", mode: "inject" },
			AbortSignal.abort(),
		);
		assert.equal(abortedChild.isError, true);
		assert.match(abortedChild.content[0]?.text ?? "", /SUBAGENT_ABORTED/);
		assert.equal(child.toMain.length, 0);
	} finally {
		await child.feature.dispose?.();
	}
});

test("subagents revalidates maxRunning after codex approval and fails closed on generation change", async () => {
	let releaseConfirm: ((value: boolean) => void) | undefined;
	let confirmStarted: (() => void) | undefined;
	const confirmGate = new Promise<boolean>((resolve) => {
		releaseConfirm = resolve;
	});
	const confirmSeen = new Promise<void>((resolve) => {
		confirmStarted = resolve;
	});
	const spawnRace = createHarness({
		maxRunning: 1,
		gateContext: {
			mode: "tui",
			hasUI: true,
			ui: {
				async confirm() {
					confirmStarted?.();
					return await confirmGate;
				},
			},
		},
	});
	try {
		const pendingCodex = spawnRace.call("subagent", {
			role: "codex",
			task: "race spawn",
			task_mode: "evidence",
			context_mode: "clean",
		});
		await confirmSeen;
		const worker = await spawnRace.call("subagent", {
			role: "worker",
			task: "fill capacity",
			task_mode: "artifact",
			context_mode: "clean",
		});
		assert.notEqual(worker.isError, true);
		releaseConfirm?.(true);
		const codexResult = await pendingCodex;
		assert.equal(codexResult.isError, true);
		assert.match(codexResult.content[0]?.text ?? "", /SUBAGENT_LIMIT/);
		assert.equal(spawnRace.starts.length, 1);
		assert.equal(parse(await spawnRace.call("list_agents", { status: "running" })).agents[0]?.alias, "worker-1");
	} finally {
		await spawnRace.feature.dispose?.();
	}

	let reuseRelease: ((value: boolean) => void) | undefined;
	let reuseStarted: (() => void) | undefined;
	let reuseGate: Promise<boolean> | undefined;
	const reuseSeen = new Promise<void>((resolve) => {
		reuseStarted = resolve;
	});
	let deferReuse = false;
	const reuseRace = createHarness({
		maxRunning: 1,
		gateContext: {
			mode: "tui",
			hasUI: true,
			ui: {
				async confirm() {
					if (!deferReuse) return true;
					reuseStarted?.();
					reuseGate = new Promise<boolean>((resolve) => {
						reuseRelease = resolve;
					});
					return await reuseGate;
				},
			},
		},
	});
	try {
		const firstCodex = await reuseRace.call("subagent", {
			role: "codex",
			task: "base codex",
			task_mode: "evidence",
			context_mode: "clean",
		});
		assert.notEqual(firstCodex.isError, true);
		assert.equal(parse(firstCodex).alias, "codex-1");
		reuseRace.emit({ type: "status", alias: "codex-1", status: "idle" });
		deferReuse = true;
		const pendingReuse = reuseRace.call("subagent", {
			reuse: true,
			role: "codex",
			task: "race reuse",
			task_mode: "evidence",
			context_mode: "clean",
		});
		await reuseSeen;
		const worker2 = await reuseRace.call("subagent", {
			role: "worker",
			task: "fill capacity again",
			task_mode: "artifact",
			context_mode: "clean",
		});
		assert.notEqual(worker2.isError, true);
		reuseRelease?.(true);
		const reuseResult = await pendingReuse;
		assert.equal(reuseResult.isError, true);
		assert.match(reuseResult.content[0]?.text ?? "", /SUBAGENT_LIMIT/);
		assert.equal(reuseRace.sends.length, 0);
		const running = parse(await reuseRace.call("list_agents", { status: "running" })).agents.map(
			(agent: { alias: string }) => agent.alias,
		);
		assert.deepEqual(running, ["worker-1"]);
	} finally {
		await reuseRace.feature.dispose?.();
	}

	const generationHarness = createHarness();
	try {
		generationHarness.setGeneration(4);
		const changed = await generationHarness.call("subagent", {
			role: "worker",
			task: "stale generation",
			task_mode: "artifact",
			context_mode: "clean",
		});
		assert.equal(changed.isError, true);
		assert.match(changed.content[0]?.text ?? "", /SUBAGENTS_SESSION_CHANGED/);
		assert.equal(generationHarness.starts.length, 0);
		generationHarness.setGenerationError(new Error("[featureContext:SESSION_CHANGED] session changed"));
		const thrown = await generationHarness.call("subagent", {
			role: "worker",
			task: "inactive context",
			task_mode: "artifact",
			context_mode: "clean",
		});
		assert.equal(thrown.isError, true);
		assert.match(thrown.content[0]?.text ?? "", /SUBAGENTS_SESSION_CHANGED/);
		assert.equal(generationHarness.starts.length, 0);
	} finally {
		await generationHarness.feature.dispose?.();
	}
});

test("Workflow dispatch requires typed completion and a passing envelope, with no later terminal override", async () => {
	for (const [terminal, verdict, expected] of [
		["completed", "pass", "idle"],
		["aborted", "pass", "failed"],
		[undefined, "pass", "failed"],
		["completed", "needs_revision", "failed"],
	] as const) {
		const states: string[] = [];
		const h = createHarness({ runStatus: (status) => states.push(status) });
		try {
			const first = await h.call("subagent", {
				task: "Check a boundary",
				label: "run-plan:fixture",
				task_mode: "evidence",
				context_mode: "clean",
				role: "worker",
			});
			assert.notEqual(first.isError, true);
			const event = {
				type: "status",
				alias: "worker-1",
				status: "idle",
				summary: "interrupted",
				terminal,
				outcome: { hostStatus: "completed", verdict },
			} as const;
			h.emit(event);
			h.emit({ ...event, terminal: "completed", outcome: { hostStatus: "completed", verdict: "pass" } });
			assert.deepEqual(states, [expected]);
			if (terminal === "aborted") assert.equal(h.notifications.length, 0);
		} finally {
			await h.feature.dispose?.();
		}
	}
});

test("Notification IDs belong to actual worker runs, not to every status transition", async () => {
	const h = createHarness();
	try {
		await h.call("subagent", { task: "Fixture", role: "worker", task_mode: "evidence", context_mode: "clean" });
		const idle = { type: "status", alias: "worker-1", status: "idle", terminal: "completed" } as const;
		h.emit(idle);
		h.emit(idle);
		await h.call("send_message", { to: "worker-1", mode: "followup", message: "Again" });
		h.emit({ ...idle, status: "running", terminal: undefined });
		h.emit(idle);
		h.emit({ ...idle, status: "offline", terminal: undefined });
		const details = h.notifications.map((n) => n.details as { runId: string; terminal?: string });
		assert.equal(details.length, 3);
		assert.equal(typeof details[0]?.runId, "string");
		assert.notEqual(details[0]?.runId, details[1]?.runId);
		assert.equal(details[1]?.runId, details[2]?.runId);
		assert.deepEqual(
			details.map((d) => d.terminal),
			["completed", "completed", undefined],
		);
	} finally {
		await h.feature.dispose?.();
	}
});

test("Ordinary fork uses the same host projection as Discuss, including an explicitly empty projection", async () => {
	const harness = createHarness({
		interactive: {
			available: () => true,
			forkProjection: () => [],
			async invoke() {
				throw Error("unexpected call");
			},
		},
	});
	try {
		const result = await harness.call("subagent", {
			role: "thinker",
			task: "review",
			task_mode: "evidence",
			context_mode: "fork",
		});
		assert.notEqual(result.isError, true);
		assert.equal(harness.starts[0].payload.meta.turnsSelected, 0);
		assert.equal(harness.starts[0].payload.pack, "review");
	} finally {
		await harness.feature.dispose?.();
	}
});

test("Role prompts and task_mode express responsibility and delivery format instead of tool bans", () => {
	const reviewer = rolePrompt("reviewer");
	assert.doesNotMatch(reviewer, /without modifying it/i);
	assert.match(reviewer, /Review-only does not modify it/);
	assert.match(reviewer, /requested fixes may modify and re-verify/);
	const codex = rolePrompt("codex");
	assert.match(codex, /read only the named files\/lines/);
	assert.match(codex, /do not scan the repo/);
	assert.match(codex, /not which configured tools you may use/);
	assert.doesNotMatch(codex, /tools? (?:are|is) (?:disabled|forbidden)/i);
	const discuss = rolePrompt("discuss");
	assert.match(discuss, /reply directly to the user/);
	assert.match(discuss, /full scientific toolset/);
	assert.doesNotMatch(discuss, /message main/);
	assert.match(discuss, /Do not dispatch agents/);

	const evidence = workerPromptHeader(
		{ role: "worker", systemPrompt: "ROLE", taskMode: "evidence", contextMode: "clean" },
		10,
	);
	assert.match(evidence, /Task mode: evidence/);
	assert.doesNotMatch(evidence, /Do not modify files/);
	assert.match(evidence, /Delivery\/acceptance format only; no tool\/permission restriction/);
	assert.doesNotMatch(evidence, /files_written/);
	const artifact = workerPromptHeader(
		{ role: "worker", systemPrompt: "ROLE", taskMode: "artifact", contextMode: "clean" },
		10,
	);
	assert.match(artifact, /Task mode: artifact/);
	assert.match(artifact, /files_written/);
	assert.match(artifact, /Delivery\/acceptance format only; no tool\/permission restriction/);
	assert.match(artifact, /You cannot dispatch agents or talk to other subagents/);
	const discussHeader = workerPromptHeader(
		{ role: "discuss", systemPrompt: rolePrompt("discuss"), taskMode: "evidence", contextMode: "clean" },
		10,
	);
	assert.match(discussHeader, /Reply directly to the user/);
	assert.doesNotMatch(discussHeader, /send_message/);
});

test("Artifact and evidence dispatch stay available unless read-only is explicitly requested", async () => {
	const normal = createHarness();
	try {
		const evidence = await normal.call("subagent", {
			role: "worker",
			task: "evidence work",
			task_mode: "evidence",
			context_mode: "clean",
		});
		assert.notEqual(evidence.isError, true);
		const artifact = await normal.call("subagent", {
			role: "thinker",
			task: "artifact work",
			task_mode: "artifact",
			context_mode: "clean",
		});
		assert.notEqual(artifact.isError, true);
		assert.equal(normal.starts.length, 2);
	} finally {
		await normal.feature.dispose?.();
	}

	const explicit = createHarness({ readOnly: true });
	try {
		const rejected = await explicit.call("subagent", {
			role: "worker",
			task: "write",
			task_mode: "artifact",
			context_mode: "clean",
		});
		assert.equal(rejected.isError, true);
		assert.match(rejected.content[0]?.text ?? "", /SUBAGENT_READ_ONLY/);
		assert.equal(explicit.starts.length, 0);
		const allowed = await explicit.call("subagent", {
			role: "worker",
			task: "read",
			task_mode: "evidence",
			context_mode: "clean",
		});
		assert.notEqual(allowed.isError, true);
	} finally {
		await explicit.feature.dispose?.();
	}

	const planned = createHarness({ runStatus: () => {} });
	try {
		const artifact = await planned.call("subagent", {
			role: "worker",
			task: "run-plan artifact",
			label: "run-plan:fixture",
			task_mode: "artifact",
			context_mode: "clean",
		});
		assert.equal(artifact.isError, true);
		assert.match(artifact.content[0]?.text ?? "", /SUBAGENT_RUN_DENIED/);
		const evidence = await planned.call("subagent", {
			role: "thinker",
			task: "run-plan evidence",
			label: "run-plan:fixture",
			task_mode: "evidence",
			context_mode: "clean",
		});
		assert.notEqual(evidence.isError, true);
	} finally {
		await planned.feature.dispose?.();
	}
});

test("Receipts expose task/run/batch/session/branch/artifacts and sanitize outcome paths", async () => {
	const h = createHarness();
	try {
		await h.call("subagent", {
			role: "worker",
			task: "write report",
			task_mode: "artifact",
			context_mode: "clean",
		});
		const first = h.feature.list()[0]!;
		assert.equal(first.taskId, "worker-1");
		assert.equal(first.executionBatch, 1);
		assert.equal(first.parentSessionId, "session-main");
		assert.equal(first.branchLeafId, "a1");
		assert.equal(typeof first.runId, "string");
		assert.equal(first.resultVersion, `worker-1:1:${first.runId}`);
		assert.equal(first.artifactPaths, undefined);

		h.emit({
			type: "status",
			alias: "worker-1",
			status: "idle",
			terminal: "completed",
			summary: "Report written",
			outcome: {
				hostStatus: "completed",
				verdict: "pass",
				filesVerified: [
					"/tmp/subagents-workspace/out/report.md",
					"./out/data.json",
					"../escape.txt",
					".ssh/id_rsa",
					".env",
					"/tmp/other/secret.txt",
					"/tmp/subagents-workspace/notes/../summary.md",
					"/tmp/subagents-agent/out/private.txt",
					"out/report.md",
				],
			},
		});
		const after = h.feature.list()[0]!;
		assert.deepEqual(after.artifactPaths, ["out/report.md", "out/data.json", "summary.md"]);
		assert.equal(after.summary, "Report written");
		assert.equal(after.verdict, "pass");
		const details = h.notifications.at(-1)?.details as Record<string, unknown>;
		assert.equal(details.taskId, "worker-1");
		assert.equal(details.runId, after.runId);
		assert.equal(details.executionBatch, 1);
		assert.equal(details.parentSessionId, "session-main");
		assert.equal(details.branchLeafId, "a1");
		assert.deepEqual(details.artifactPaths, ["out/report.md", "out/data.json", "summary.md"]);
		assert.equal(details.resultVersion, after.resultVersion);

		await h.call("send_message", { to: "worker-1", message: "second pass", mode: "followup" });
		const next = h.feature.list()[0]!;
		assert.equal(next.executionBatch, 2);
		assert.notEqual(next.runId, after.runId);
		assert.equal(next.resultVersion, `worker-1:2:${next.runId}`);
		assert.equal(next.artifactPaths, undefined);

		h.emit({
			type: "status",
			alias: "worker-1",
			status: "idle",
			terminal: "completed",
			summary: "Second pass",
			outcome: {
				hostStatus: "completed",
				verdict: "pass",
				artifacts: [{ path: "out/second.txt" }],
			},
		});
		assert.deepEqual(h.feature.list()[0]?.artifactPaths, ["out/second.txt"]);
		h.branch.push({
			id: "u2",
			parentId: "a1",
			type: "message",
			message: { role: "user", content: [{ type: "text", text: "next" }] },
		});
		assert.equal(h.feature.list()[0]?.branchLeafId, undefined);
		h.emit({ type: "status", alias: "worker-1", status: "failed", summary: "branch changed" });
		const changedDetails = h.notifications.at(-1)?.details as Record<string, unknown>;
		assert.equal("branchLeafId" in changedDetails, false);
		assert.equal(changedDetails.taskId, "worker-1");
		assert.equal(changedDetails.resultVersion, h.feature.list()[0]?.resultVersion);
	} finally {
		await h.feature.dispose?.();
	}
});

test("Stopping marks an agent terminal offline and ignores every late event", async () => {
	const h = createHarness({
		interactive: {
			available: () => true,
			async invoke() {
				throw Error("unexpected call");
			},
		},
	});
	try {
		await h.call("subagent", {
			role: "worker",
			task: "long task",
			task_mode: "artifact",
			context_mode: "clean",
		});
		h.emit({
			type: "status",
			alias: "worker-1",
			status: "idle",
			terminal: "completed",
			summary: "done",
			outcome: { hostStatus: "completed", verdict: "pass" },
		});
		const panel = h.feature.panel!;
		const before = h.notifications.length;
		await panel.stop("worker-1");
		assert.deepEqual(h.stopped, ["worker-1"]);
		assert.match(panel.activity("worker-1").join(" "), /Stopped worker-1/);
		const stopped = h.feature.list().find((agent) => agent.alias === "worker-1");
		assert.equal(stopped?.status, "offline");
		assert.equal(stopped?.stopped, true);
		assert.equal(stopped?.summary, "done");
		assert.equal(stopped?.verdict, "pass");

		h.emit({
			type: "status",
			alias: "worker-1",
			status: "idle",
			terminal: "completed",
			summary: "late summary",
			outcome: { hostStatus: "completed", verdict: "fail" },
		});
		h.emit({
			type: "status",
			alias: "worker-1",
			status: "failed",
			terminal: "aborted",
			summary: "late failure",
			outcome: { hostStatus: "failed", verdict: "needs_revision" },
		});
		h.emit({ type: "status", alias: "worker-1", status: "running" });
		h.emit({ type: "message", alias: "worker-1", message: "late message" });
		h.emit({ type: "status", alias: "worker-1", status: "idle" });

		const after = h.feature.list().find((agent) => agent.alias === "worker-1");
		assert.equal(after?.status, "offline");
		assert.equal(after?.summary, "done");
		assert.equal(after?.verdict, "pass");
		assert.equal(after?.stopped, true);
		assert.equal(after?.executionBatch, 1);
		assert.equal(after?.artifactPaths, undefined);
		assert.equal(h.notifications.length, before);
		assert.doesNotMatch(panel.activity("worker-1").join(" "), /late/);
		await assert.rejects(panel.send("worker-1", "after stop", "followup"));
	} finally {
		await h.feature.dispose?.();
	}
});

test("A failed stop keeps the agent handle and status so the stop can be retried", async () => {
	let attempts = 0;
	const stopped: string[] = [];
	const h = createHarness({
		interactive: {
			available: () => true,
			async invoke() {
				throw Error("unexpected call");
			},
		},
		async spawnOverride(request) {
			return {
				alias: request.alias,
				async send() {},
				async stop() {
					attempts += 1;
					if (attempts === 1) throw new Error("Subagent exit unconfirmed after SIGKILL");
					stopped.push(request.alias);
				},
			};
		},
	});
	try {
		await h.call("subagent", {
			role: "worker",
			task: "long task",
			task_mode: "artifact",
			context_mode: "clean",
		});
		h.emit({ type: "status", alias: "worker-1", status: "running", summary: "working" });
		const panel = h.feature.panel!;
		await assert.rejects(panel.stop("worker-1"), /exit unconfirmed/);
		const failed = h.feature.list().find((agent) => agent.alias === "worker-1");
		assert.equal(failed?.status, "failed");
		assert.notEqual(failed?.stopped, true, "failed stop must not be recorded as stopped");
		await panel.stop("worker-1");
		assert.equal(attempts, 2);
		assert.deepEqual(stopped, ["worker-1"]);
		const retried = h.feature.list().find((agent) => agent.alias === "worker-1");
		assert.equal(retried?.status, "offline");
		assert.equal(retried?.stopped, true);
	} finally {
		await h.feature.dispose?.();
	}
});

test("unlabelled clean starts fresh; waits consume terminal versions without another wake", async () => {
	const h = createHarness({});
	try {
		const params = { role: "worker", task: "independent", task_mode: "evidence", context_mode: "clean" };
		const first = parse(await h.call("subagent", params));
		assert.equal(first.reused, false);
		h.emit({ type: "status", alias: first.alias, status: "idle", terminal: "completed", summary: "old" });
		const second = parse(await h.call("subagent", params));
		assert.equal(second.reused, false);
		assert.notEqual(first.alias, second.alias);
		const dependency = h.call("list_agents", { aliases: [first.alias, second.alias], waitFor: "all" });
		h.emit({
			type: "status",
			alias: second.alias,
			status: "idle",
			terminal: "completed",
			summary: "fresh",
			tools: ["bash"],
		});
		const result = parse(await dependency);
		assert.equal(result.reason, "ready");
		assert.equal(result.agents[1].summary, "fresh");
		assert.deepEqual(result.agents[1].tools, ["bash"]);
		assert.equal((h.notifications.at(-1)?.details as { wake?: boolean })?.wake, false);
		assert.equal(parse(await h.call("list_agents", { aliases: [first.alias], waitFor: "any" })).reason, "ready");
	} finally {
		await h.feature.dispose?.();
	}
});

test("cumulative child costs replace earlier frames in the main plus live pool estimate", async () => {
	const h = createHarness({ parentCost: () => 2 });
	try {
		const { alias } = parse(
			await h.call("subagent", { role: "worker", task: "cost", task_mode: "evidence", context_mode: "clean" }),
		);
		for (const cost of [1, 1, 3]) h.emit({ type: "status", status: "idle", alias, terminal: "completed", cost });
		const result = parse(await h.call("list_agents", {}));
		assert.deepEqual(result.estimatedCosts, { main: 2, children: 3, total: 5, pending: [] });
		assert.equal(result.agents[0].estimatedSessionCost, 3);
	} finally {
		await h.feature.dispose?.();
	}
});

test("timed alias dependencies leave the run alive, then follow its new version", async () => {
	const h = createHarness();
	try {
		const { alias } = parse(
			await h.call("subagent", { role: "worker", task: "estimate", task_mode: "evidence", context_mode: "clean" }),
		);
		const wait = () => h.call("list_agents", { aliases: [alias], timeout: 0.03 });
		const partial = parse(await wait());
		assert.equal(partial.reason, "timeout");
		assert.equal(partial.agents[0].status, "running");
		h.emit({ type: "status", alias, status: "idle", terminal: "completed", summary: "first" });
		const done = parse(await wait());
		assert.equal(done.reason, "ready");
		await h.call("send_message", { to: alias, mode: "followup", message: "verify" });
		h.emit({ type: "status", alias, status: "idle", terminal: "completed", summary: "second" });
		const next = parse(await wait());
		assert.notEqual(done.agents[0].resultVersion, next.agents[0].resultVersion);
		assert.equal(next.agents[0].summary, "second");
	} finally {
		await h.feature.dispose?.();
	}
});
