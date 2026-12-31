import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { type AgentSession, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { TuiAltScreen } from "@earendil-works/pi-tui";
import { reconstructAskUserRecords } from "@physgo/ask-user";
import { BackgroundManager } from "@physgo/background";
import type { NotificationPort, RuntimeEvent } from "@physgo/contracts";
import { createGoalSnapshot, GOAL_STATE_ENTRY, type GoalFeature, loadGoalState, pauseGoalSnapshot } from "@physgo/goal";
import { defaultConfig, type SubagentHostEvent, type SubagentHostStartRequest } from "@physgo/subagents";
import { buildTodoView, readTodos } from "@physgo/todo";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { createRuntimeHost, type RuntimeHost, type RuntimeHostOptions } from "../src/host.ts";
import { createInteractiveView } from "../src/interactive/view.ts";
import { createController, createNativeTuiController, type NativeTuiController } from "../src/native-tui.ts";
import { openSessionManagerForAction } from "../src/session-lifecycle.ts";

interface Fixture {
	readonly root: string;
	readonly cwd: string;
	readonly agentDir: string;
	readonly homeDir: string;
	readonly tmpDir: string;
	readonly hostOptions: Omit<RuntimeHostOptions, "cwd" | "agentDir" | "homeDir" | "tmpDir" | "env"> & {
		readonly cwd: string;
		readonly agentDir: string;
		readonly homeDir: string;
		readonly tmpDir: string;
		readonly env: NodeJS.ProcessEnv;
	};
}

function makeFixture(t: TestContext): Fixture {
	const root = mkdtempSync(join(tmpdir(), "physgo-a10-a11-a12-"));
	const cwd = join(root, "workspace");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir, { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return {
		root,
		cwd,
		agentDir,
		homeDir,
		tmpDir,
		hostOptions: {
			cwd,
			agentDir,
			homeDir,
			tmpDir,
			env: { HOME: homeDir, TMPDIR: tmpDir, PATH: "/usr/bin:/bin" },
		},
	};
}

const SYNTHETIC_SANDBOX = () => ({ ok: true as const, message: "synthetic fixture" });

function baseControllerOverrides(extra: Record<string, unknown> = {}) {
	return {
		includeSubagents: false,
		includeWebResearch: false,
		goalFeatureOptions: { autoRound: false },
		probeSandbox: SYNTHETIC_SANDBOX,
		...extra,
	};
}

async function delay(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
	label: string,
	predicate: () => T | undefined | false | Promise<T | undefined | false>,
	timeoutMs = 6000,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = await predicate();
		if (value) return value;
		await delay(10);
	}
	assert.fail(`timed out waiting for: ${label}`);
}

async function readFrame(controller: NativeTuiController, terminal: VirtualTerminal, ms = 60): Promise<string> {
	await controller.whenIdle();
	await delay(ms);
	return stripVTControlCharacters((await terminal.flushAndGetViewport()).join("\n"));
}

function goalFeatureOf(host: RuntimeHost): GoalFeature {
	const feature = host.features.find(
		(candidate): candidate is GoalFeature => candidate.id === "goal" && "getGoal" in candidate,
	);
	assert.ok(feature, "goal feature should be composed");
	return feature;
}

function backgroundManagerOf(host: RuntimeHost): BackgroundManager {
	const feature = host.features.find((candidate) => candidate.id === "background" && "manager" in candidate) as
		| { manager?: BackgroundManager }
		| undefined;
	assert.ok(feature?.manager, "background feature should be composed");
	return feature.manager;
}

async function createFauxModel(
	fx: Fixture,
	responses: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0],
	vision = false,
) {
	const authDir = join(fx.root, "auth");
	mkdirSync(authDir, { recursive: true });
	writeFileSync(join(authDir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "faux-key" } }));
	const faux = fauxProvider({
		models: [
			{
				id: "test",
				contextWindow: 128000,
				maxTokens: 4096,
				...(vision ? { input: ["text" as const, "image" as const] } : {}),
			},
		],
	});
	const modelRuntime = await ModelRuntime.create({
		authPath: join(authDir, "auth.json"),
		modelsPath: null,
		modelsStore: new InMemoryModelsStore(),
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	const model = modelRuntime.getModel("faux", "test");
	assert.ok(model);
	faux.setResponses(responses);
	return { modelRuntime, model, faux };
}

async function createProductController(
	fx: Fixture,
	t: TestContext,
	options: {
		terminal?: VirtualTerminal;
		sessionAction?: "new" | "resume";
		sessionId?: string;
		hostOverrides?: Record<string, unknown>;
	} = {},
) {
	const terminal = options.terminal ?? new VirtualTerminal(200, 42);
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		sessionAction: options.sessionAction ?? "new",
		...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
		hostOverrides: baseControllerOverrides(options.hostOverrides),
	});
	t.after(() => controller.stop());
	await controller.start();
	return { controller, terminal };
}

interface FakeSubagentHostFixture {
	readonly host: RuntimeHost;
	readonly requests: SubagentHostStartRequest[];
	readonly sent: Array<{ alias: string; message: string; mode?: string }>;
	readonly stopped: string[];
	readonly notes: string[];
	emit(event: SubagentHostEvent): void;
	command(text: string): Promise<void>;
}

async function makeFakeSubagentHost(
	t: TestContext,
	options: { fx?: Fixture; maxRunning?: number } = {},
): Promise<FakeSubagentHostFixture> {
	const fx = options.fx ?? makeFixture(t);
	const requests: SubagentHostStartRequest[] = [];
	const sent: Array<{ alias: string; message: string; mode?: string }> = [];
	const stopped: string[] = [];
	const notes: string[] = [];
	let emitEvent: (event: SubagentHostEvent) => void = () => {};
	const config = defaultConfig();
	if (options.maxRunning !== undefined) config.limits.maxRunning = options.maxRunning;
	const host = await createRuntimeHost({
		...fx.hostOptions,
		productTools: true,
		probeSandbox: SYNTHETIC_SANDBOX,
		includeWebResearch: false,
		goalFeatureOptions: { autoRound: false },
		subagentsFeatureOptions: { config },
		subagentHost: {
			onEvent(listener) {
				emitEvent = listener;
				return () => {};
			},
			async spawn(req) {
				requests.push(req);
				return {
					alias: req.alias,
					async send(message, mode) {
						sent.push({ alias: req.alias, message, ...(mode === undefined ? {} : { mode }) });
					},
					async stop() {
						stopped.push(req.alias);
					},
				};
			},
		},
	});
	host.runtime.events.subscribe((event) => {
		if (event.type === "command_notice") notes.push(event.message);
	});
	t.after(() => host.dispose());
	return {
		host,
		requests,
		sent,
		stopped,
		notes,
		emit: (event) => emitEvent(event),
		command: (text) => host.runtime.session.prompt(text, { origin: "direct-human" }),
	};
}

// ---------------------------------------------------------------------------
// A10: Goal / Todo / subagent todo
// ---------------------------------------------------------------------------

test("A10 host goal defaults to 40 and session switch persists paused session-switch", async (t) => {
	const fx = makeFixture(t);
	const { controller } = await createProductController(fx, t, { sessionId: "a10-goal-A" });
	const initial = goalFeatureOf(controller.runtimeHost);
	assert.equal(initial.getActivation(), "disarmed");
	await controller.submit("/goal objective A");
	assert.equal(initial.getGoal()?.objective, "objective A");
	assert.equal(initial.getGoal()?.phase, "active");
	assert.equal(initial.getGoal()?.maxGoalRounds, 40);
	assert.equal(initial.getGoal()?.roundsStarted, 0);
	assert.equal(initial.getActivation(), "armed");
	const toolRead = await controller.runtime.executeTool("goal", { action: "read" });
	assert.notEqual(toolRead.isError, true, JSON.stringify(toolRead));
	const value = (
		toolRead.details as { value?: { goal?: { maxGoalRounds?: number }; activation?: string } } | undefined
	)?.value;
	assert.equal(value?.goal?.maxGoalRounds, 40);
	assert.equal(value?.activation, "armed");

	const sessionAId = controller.runtime.session.id;
	await controller.submit("/new");
	assert.notEqual(controller.runtime.session.id, sessionAId);
	assert.equal(goalFeatureOf(controller.runtimeHost).getGoal(), undefined);
	assert.equal(goalFeatureOf(controller.runtimeHost).getActivation(), "disarmed");

	const managerA = openSessionManagerForAction({
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		action: "resume",
		sessionId: sessionAId,
	});
	const branchA = managerA.manager.getBranch() as unknown as Array<{
		type?: string;
		customType?: string;
		data?: unknown;
	}>;
	const persisted = loadGoalState({ getBranch: () => branchA as never });
	assert.equal(persisted?.objective, "objective A", JSON.stringify(branchA));
	assert.equal(persisted?.phase, "paused");
	assert.equal(persisted?.pauseReason, "session-switch");
	assert.equal(persisted?.maxGoalRounds, 40);
	assert.equal(persisted?.roundsStarted, 0);
	const savedEntry = branchA
		.filter((entry) => entry.type === "custom" && entry.customType === GOAL_STATE_ENTRY)
		.at(-1);
	assert.ok(savedEntry);
	assert.equal((savedEntry.data as { goal?: { pauseReason?: string } }).goal?.pauseReason, "session-switch");
});

test("A10 paused goal survives /new and /resume disarmed, shows pause reason and remaining rounds, and arms only after explicit /goal resume", async (t) => {
	const fx = makeFixture(t);
	const seeded = openSessionManagerForAction({
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		action: "new",
		sessionId: "a10-goal-paused",
	});
	const paused = pauseGoalSnapshot(createGoalSnapshot("objective A", 40), Date.now(), "session-switch");
	seeded.manager.appendCustomEntry(GOAL_STATE_ENTRY, { goal: paused });
	const { controller, terminal } = await createProductController(fx, t, {
		sessionAction: "resume",
		sessionId: "a10-goal-paused",
	});
	const initial = goalFeatureOf(controller.runtimeHost);
	assert.equal(initial.getGoal()?.phase, "paused");
	assert.equal(initial.getGoal()?.pauseReason, "session-switch");
	assert.equal(initial.getActivation(), "disarmed");

	await controller.submit("/new");
	assert.notEqual(controller.runtime.session.id, "a10-goal-paused");
	assert.equal(goalFeatureOf(controller.runtimeHost).getGoal(), undefined);
	assert.equal(goalFeatureOf(controller.runtimeHost).getActivation(), "disarmed");

	await controller.submit("/resume a10-goal-paused");
	const resumed = goalFeatureOf(controller.runtimeHost);
	assert.equal(resumed.getGoal()?.phase, "paused");
	assert.equal(resumed.getGoal()?.pauseReason, "session-switch");
	assert.equal(resumed.getActivation(), "disarmed");
	const messageCountAfterResume = controller.runtime.session
		.getBranch()
		.filter((entry) => entry.type === "message").length;
	await delay(120);
	assert.equal(goalFeatureOf(controller.runtimeHost).getActivation(), "disarmed");
	assert.equal(
		controller.runtime.session.getBranch().filter((entry) => entry.type === "message").length,
		messageCountAfterResume,
		"resumed paused goal must not create a goal-round turn",
	);

	terminal.sendInput("/sidebar plan");
	terminal.sendInput("\r");
	const pausedFrame = await readFrame(controller, terminal);
	assert.match(pausedFrame, /Goal paused 0\/40/);
	assert.match(pausedFrame, /paused: session-switch \(remaining rounds: 40\)/);

	await controller.submit("/goal resume");
	assert.equal(resumed.getGoal()?.phase, "active");
	assert.equal(resumed.getGoal()?.pauseReason, undefined);
	assert.equal(resumed.getActivation(), "armed");
	const armedFrame = await readFrame(controller, terminal);
	assert.match(armedFrame, /Goal active · armed 0\/40/);
	await delay(100);
	assert.equal(
		controller.runtime.session.getBranch().filter((entry) => entry.type === "message").length,
		messageCountAfterResume,
		"goal command semantics require an explicit resume before continuation",
	);
});

test("A10 /goal edit revokes pending and deferred ask-user question records with reason goal-changed", async (t) => {
	const fx = makeFixture(t);
	const { controller } = await createProductController(fx, t, { sessionId: "a10-goal-edit" });
	await controller.submit("/goal objective goal for revoke");
	const sessionId = controller.runtime.session.id;
	const nowIso = new Date().toISOString();
	const question = {
		id: "q1",
		question: "Goal-revoked question",
		options: [{ label: "Alpha" }],
		multiSelect: false,
	};
	for (const [recordId, status] of [
		["record-pending", "pending"],
		["record-deferred", "deferred"],
	] as const) {
		controller.runtime.session.appendCustomEntry("ask-user-state", {
			recordId,
			sessionId,
			requestId: `req-${recordId}`,
			toolCallId: `call-${recordId}`,
			source: "main",
			questions: [question],
			status,
			createdAt: nowIso,
			updatedAt: nowIso,
		});
	}
	const before = reconstructAskUserRecords(controller.runtime.session.getBranch() as never);
	assert.deepEqual(before.map((record) => [record.recordId, record.status]).sort(), [
		["record-deferred", "deferred"],
		["record-pending", "pending"],
	]);
	await controller.submit("/goal edit goal after edit");
	assert.equal(goalFeatureOf(controller.runtimeHost).getGoal()?.objective, "goal after edit");
	const after = reconstructAskUserRecords(controller.runtime.session.getBranch() as never);
	for (const recordId of ["record-pending", "record-deferred"]) {
		const record = after.find((entry) => entry.recordId === recordId);
		assert.ok(record, recordId);
		assert.equal(record.status, "revoked", recordId);
		assert.equal(record.reason, "goal-changed", recordId);
	}
});

test("A10 failed session transition keeps the active goal armed and invalid /goal edit leaves questions pending", async (t) => {
	const fx = makeFixture(t);
	const { controller, terminal } = await createProductController(fx, t, { sessionId: "a10-goal-failed-switch" });
	await controller.submit("/goal objective failure keeps goal");
	const goal = goalFeatureOf(controller.runtimeHost);
	assert.equal(goal.getGoal()?.phase, "active");
	assert.equal(goal.getActivation(), "armed");
	const sessionId = controller.runtime.session.id;

	await controller.submit("/resume missing-session-id");
	assert.equal(controller.runtime.session.id, sessionId);
	assert.equal(goal.getGoal()?.phase, "active");
	assert.equal(goal.getActivation(), "armed");
	assert.equal(goal.getGoal()?.pauseReason, undefined);

	const nowIso = new Date().toISOString();
	const recordId = "pending-before-failed-edit";
	controller.runtime.session.appendCustomEntry("ask-user-state", {
		recordId,
		sessionId,
		requestId: "req-pending-before-edit",
		toolCallId: "call-pending-before-edit",
		source: "main",
		questions: [
			{
				id: "q1",
				question: "Pending until goal edit succeeds",
				options: [{ label: "Alpha" }],
				multiSelect: false,
			},
		],
		status: "pending",
		createdAt: nowIso,
		updatedAt: nowIso,
	});
	await controller.submit("/goal edit");
	await waitFor("invalid /goal edit error", async () =>
		(await readFrame(controller, terminal)).includes("Goal editing requires"),
	);
	const pending = reconstructAskUserRecords(controller.runtime.session.getBranch() as never).find(
		(record) => record.recordId === recordId,
	);
	assert.equal(pending?.status, "pending");
	assert.equal(goal.getGoal()?.phase, "active");

	await controller.submit('/goal edit "edited objective"');
	const revoked = reconstructAskUserRecords(controller.runtime.session.getBranch() as never).find(
		(record) => record.recordId === recordId,
	);
	assert.equal(revoked?.status, "revoked");
	assert.equal(revoked?.reason, "goal-changed");
});

test("A10 real host todo_write accepts waiting/related fields, rejects stale revisions and unfinished drops, and leaves the branch untouched on errors", async (t) => {
	const fx = makeFixture(t);
	let kernel: AgentSession | undefined;
	const host = await createRuntimeHost({
		...fx.hostOptions,
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
		includeAskUser: false,
		includeBackground: false,
		includeCompaction: false,
		includeBuiltins: false,
		probeSandbox: SYNTHETIC_SANDBOX,
		...(process.platform ? { session: { tools: ["todo_write"] } } : {}),
		onSessionReady(session) {
			kernel = session;
		},
	});
	t.after(() => host.dispose());
	try {
		assert.ok(kernel);
		const accepted = await host.runtime.executeTool("todo_write", {
			todos: [
				{ content: " wait user ", status: "pending", waiting_reason: "user" },
				{
					content: "wait job",
					status: "in_progress",
					waiting_reason: "job",
					related_job_id: "job-9",
				},
				{
					content: "wait agent",
					status: "pending",
					waiting_reason: "agent",
					related_alias: "worker-1",
				},
				{
					content: "done",
					status: "completed",
					related_job_id: "job-1",
					related_alias: "worker-2",
				},
			],
		});
		assert.notEqual(accepted.isError, true, JSON.stringify(accepted));
		const details = accepted.details as {
			revision?: number;
			todos?: Array<{
				content: string;
				status: string;
				waitingReason?: string;
				relatedJobId?: string;
				relatedAlias?: string;
			}>;
			counts?: { pending: number; inProgress: number; completed: number };
		};
		assert.equal(details.revision, 1);
		assert.deepEqual(details.counts, { pending: 2, inProgress: 1, completed: 1 });
		assert.deepEqual(details.todos, [
			{ content: "wait user", status: "pending", waitingReason: "user" },
			{
				content: "wait job",
				status: "in_progress",
				waitingReason: "job",
				relatedJobId: "job-9",
			},
			{
				content: "wait agent",
				status: "pending",
				waitingReason: "agent",
				relatedAlias: "worker-1",
			},
			{ content: "done", status: "completed", relatedJobId: "job-1", relatedAlias: "worker-2" },
		]);
		const view = buildTodoView(details.todos!.map((todo) => ({ ...todo })) as never);
		assert.equal(view.visible, true);
		assert.equal(view.items[1]?.relatedJobId, "job-9");
		assert.equal(view.items[2]?.relatedAlias, "worker-1");
		assert.match(view.plainText, /waiting: job, job: job-9/);

		kernel.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "seed-todo",
			toolName: "todo_write",
			content: [{ type: "text", text: "seeded" }],
			details: {
				todos: [
					{
						content: "unfinished",
						status: "in_progress",
						waitingReason: "job",
						relatedJobId: "job-7",
					},
					{ content: "done", status: "completed" },
				],
				counts: { pending: 0, inProgress: 1, completed: 1 },
				revision: 1,
			},
			isError: false,
			timestamp: Date.now(),
		});
		const branchBefore = JSON.stringify(host.runtime.session.getBranch());

		const stale = await host.runtime.executeTool("todo_write", {
			todos: [{ content: "replacement", status: "pending" }],
			expected_revision: 0,
		});
		assert.equal(stale.isError, true);
		assert.match(stale.content.map((block) => block.text).join("\n"), /TODO_STALE_REVISION/);
		assert.equal(JSON.stringify(host.runtime.session.getBranch()), branchBefore);

		const dropped = await host.runtime.executeTool("todo_write", {
			todos: [{ content: "done", status: "completed" }],
			expected_revision: 1,
		});
		assert.equal(dropped.isError, true);
		assert.match(dropped.content.map((block) => block.text).join("\n"), /TODO_UNFINISHED_DROPPED/);
		assert.equal(JSON.stringify(host.runtime.session.getBranch()), branchBefore);

		const allowed = await host.runtime.executeTool("todo_write", {
			todos: [{ content: "done", status: "completed" }],
			expected_revision: 1,
			allow_drop_unfinished: true,
		});
		assert.notEqual(allowed.isError, true, JSON.stringify(allowed));
		const allowedDetails = allowed.details as { revision?: number; dropped?: string[] };
		assert.equal(allowedDetails.revision, 2);
		assert.deepEqual(allowedDetails.dropped, ["unfinished"]);
		assert.match(allowed.content.map((block) => block.text).join("\n"), /Dropped unfinished item\(s\): "unfinished"/);
		assert.equal(JSON.stringify(host.runtime.session.getBranch()), branchBefore);
	} finally {
		await host.dispose();
	}
});

test("A10 Todo sidebar view renders waiting, job and alias annotations", async (t) => {
	const fx = makeFixture(t);
	const seeded = openSessionManagerForAction({
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		action: "new",
		sessionId: "a10-todo-sidebar",
	});
	seeded.manager.appendMessage({
		role: "toolResult",
		toolCallId: "seed-sidebar-todo",
		toolName: "todo_write",
		content: [{ type: "text", text: "seeded" }],
		details: {
			todos: [
				{ content: "user wait", status: "pending", waitingReason: "user" },
				{
					content: "job wait",
					status: "in_progress",
					waitingReason: "job",
					relatedJobId: "job7",
				},
				{
					content: "agent wait",
					status: "pending",
					waitingReason: "agent",
					relatedAlias: "worker-1",
				},
			],
			counts: { pending: 2, inProgress: 1, completed: 0 },
			revision: 1,
		},
		isError: false,
		timestamp: Date.now(),
	});
	const terminal = new VirtualTerminal(170, 42);
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		sessionAction: "resume",
		sessionId: "a10-todo-sidebar",
		hostOverrides: baseControllerOverrides({ includeGoal: false }),
	});
	t.after(() => controller.stop());
	await controller.start();
	assert.equal(readTodos(controller.runtime.session).length, 3);
	terminal.sendInput("/sidebar plan");
	terminal.sendInput("\r");
	const frame = await readFrame(controller, terminal);
	assert.match(frame, /Todos 0\/3/);
	assert.match(frame, /user wait \[waiting: user\]/);
	assert.match(frame, /job wait \[waiting: job, job: job7\]/);
	assert.match(frame, /agent wait \[waiting: agent, agent: worker-1\]/);
});

// ---------------------------------------------------------------------------
// A11: Background / detached / notification / owner isolation / exit warning
// ---------------------------------------------------------------------------

test("A11 real host productTools + bwrap background streams incremental output, status metadata, no percent and nonzero exit", async (t) => {
	const fx = makeFixture(t);
	const host = await createRuntimeHost({
		...fx.hostOptions,
		productTools: true,
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
		includeAskUser: false,
		includeCompaction: false,
		includeSessionHistorySearch: false,
		probeSandbox: undefined,
	});
	t.after(() => host.dispose());
	try {
		assert.ok(
			host.runtime.activeToolNames.includes("background"),
			`background tool inactive: ${JSON.stringify(host.runtime.activeToolNames)}`,
		);
		assert.ok(
			host.permission.snapshot.sandbox.ok,
			"bubblewrap must be available for real detached/background execution",
		);
		const startedAt = Date.now();
		const started = await host.runtime.executeTool("background", {
			action: "run",
			command: "printf 'alpha\\n'; touch ready.marker; sleep 0.9; printf 'beta\\n'",
			name: "incremental",
		});
		const startElapsed = Date.now() - startedAt;
		assert.notEqual(started.isError, true, JSON.stringify(started));
		assert.ok(startElapsed < 1200, `background start should return quickly, took ${startElapsed}ms`);
		const startDetails = started.details as {
			jobId?: string;
			status?: string;
			detached?: boolean;
			ownerSessionId?: string | null;
			cwd?: string | null;
		};
		assert.equal(startDetails.jobId, "job1");
		assert.equal(startDetails.status, "running");
		assert.equal(startDetails.detached, false);
		assert.equal(startDetails.ownerSessionId, host.runtime.session.id);
		assert.equal(startDetails.cwd, fx.cwd);
		assert.match(
			started.content.map((block) => block.text).join("\n"),
			/Started background job job1 \(incremental\)/,
		);

		const runningStatus = await waitFor("alpha output visible while running", async () => {
			const result = await host.runtime.executeTool("background", { action: "status", id: "job1" });
			const text = result.content.map((block) => block.text).join("\n");
			return /alpha/.test(text) ? text : undefined;
		});
		assert.match(runningStatus, /job1 \(incremental\) \[running/);
		assert.match(runningStatus, /stopReason: none/);
		assert.match(runningStatus, /lastOutputAt: \d{4}-/);
		assert.match(runningStatus, /logPath: .*job1\.log/);
		assert.doesNotMatch(runningStatus, /%/);
		await waitFor("ready.marker", () => existsSync(join(fx.cwd, "ready.marker")));
		assert.equal(existsSync(join(fx.agentDir, "physgo", "background", "jobs", "job1.log")), true);

		const finishedStatus = await waitFor(
			"job1 exited with beta",
			async () => {
				const result = await host.runtime.executeTool("background", { action: "status", id: "job1" });
				const text = result.content.map((block) => block.text).join("\n");
				return /\[exited exit 0/.test(text) && /beta/.test(text) ? text : undefined;
			},
			8000,
		);
		assert.match(finishedStatus, /stopReason: completed/);
		assert.match(finishedStatus, /\[exited exit 0, \d+s\]/);
		assert.doesNotMatch(finishedStatus, /%/);
		const logText = readFileSync(join(fx.agentDir, "physgo", "background", "jobs", "job1.log"), "utf8");
		assert.equal(logText, "alpha\nbeta\n", "log must contain each streamed line once without the exit envelope");
		assert.equal(finishedStatus.includes("exit=0\n"), false);
		const statusBody = finishedStatus.split("\n").slice(1).join("\n");
		assert.equal((statusBody.match(/alpha/g) ?? []).length, 1);
		assert.equal((statusBody.match(/beta/g) ?? []).length, 1);

		const quietStarted = await host.runtime.executeTool("background", {
			action: "run",
			command: "sleep 0.5; printf 'gamma\\n'",
			name: "quiet",
		});
		assert.notEqual(quietStarted.isError, true, JSON.stringify(quietStarted));
		const quietId = (quietStarted.details as { jobId?: string }).jobId ?? "job2";
		const quietRunning = await host.runtime.executeTool("background", { action: "status", id: quietId });
		const quietRunningText = quietRunning.content.map((block) => block.text).join("\n");
		assert.doesNotMatch(quietRunningText, /%/);
		assert.match(quietRunningText, /\[running/);
		await waitFor(
			"quiet job exits",
			async () => {
				const result = await host.runtime.executeTool("background", { action: "status", id: quietId });
				return /\[exited exit 0/.test(result.content.map((block) => block.text).join("\n"));
			},
			5000,
		);

		const failingStarted = await host.runtime.executeTool("background", {
			action: "run",
			command: "printf 'boom\\n'; exit 7",
			name: "nonzero",
		});
		assert.notEqual(failingStarted.isError, true, JSON.stringify(failingStarted));
		const failingId = (failingStarted.details as { jobId?: string }).jobId ?? "job3";
		const failingStatus = await waitFor(
			"nonzero job finalized",
			async () => {
				const result = await host.runtime.executeTool("background", { action: "status", id: failingId });
				const text = result.content.map((block) => block.text).join("\n");
				return /exit 7/.test(text) && /stopReason: exit-nonzero/.test(text) ? text : undefined;
			},
			5000,
		);
		assert.match(failingStatus, /\[(?:failed|exited) exit 7/);
		assert.match(failingStatus, /stopReason: exit-nonzero/);
		assert.match(failingStatus, /boom/);
	} finally {
		await host.dispose();
	}
});

test("A11 background status exposes a real pid for a running attached job", async (t) => {
	const fx = makeFixture(t);
	const host = await createRuntimeHost({
		...fx.hostOptions,
		productTools: true,
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
		includeAskUser: false,
		includeCompaction: false,
		includeSessionHistorySearch: false,
		probeSandbox: undefined,
	});
	t.after(() => host.dispose());
	try {
		const started = await host.runtime.executeTool("background", {
			action: "run",
			command: "printf 'pid-probe\\n'; sleep 0.8",
			name: "pid-probe",
		});
		assert.notEqual(started.isError, true, JSON.stringify(started));
		const status = await waitFor("pid probe running output", async () => {
			const result = await host.runtime.executeTool("background", { action: "status", id: "job1" });
			const text = result.content.map((block) => block.text).join("\n");
			// The job name and command contain the marker even before the process starts.
			return /^pid-probe$/m.test(text) ? text : undefined;
		});
		assert.match(status, /\[running,/);
		assert.match(status, /^pid: [1-9]\d*$/m, "background status must expose the running job pid");
	} finally {
		await host.dispose();
	}
});

test("A11 background completion notification is receipt-only by default and never wakes a model turn", async (t) => {
	const fx = makeFixture(t);
	let modelRequests = 0;
	let wakeCalls = 0;
	let turnStarts = 0;
	const { modelRuntime, model } = await createFauxModel(fx, [
		() => {
			modelRequests++;
			return fauxAssistantMessage("unexpected auto-wake turn");
		},
	]);
	const notifications: Array<{ source: string; content: string; details?: Record<string, unknown> }> = [];
	const notificationPort: NotificationPort = {
		notify(message) {
			notifications.push({
				source: message.source,
				content: message.content,
				...(message.details ? { details: { ...message.details } } : {}),
			});
		},
	};
	const host = await createRuntimeHost({
		...fx.hostOptions,
		productTools: true,
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
		includeAskUser: false,
		includeCompaction: false,
		includeSessionHistorySearch: false,
		probeSandbox: undefined,
		notificationPort,
		scheduleWake(run) {
			wakeCalls++;
			void run();
		},
		session: { modelRuntime, model, thinkingLevel: "off" },
	});
	host.runtime.events.subscribe((event) => {
		if (event.type === "turn_start") turnStarts++;
	});
	t.after(() => host.dispose());
	try {
		const started = await host.runtime.executeTool("background", {
			action: "run",
			command: "sleep 0.1; printf 'done\\n'",
			name: "notify-check",
		});
		assert.notEqual(started.isError, true, JSON.stringify(started));
		const jobId = (started.details as { jobId?: string }).jobId;
		assert.equal(jobId, "job1");
		const completed = await waitFor(
			"background completion notification",
			() => notifications.find((message) => message.source === "background"),
			8000,
		);
		const details = completed.details ?? {};
		assert.equal(details.jobId, "job1");
		assert.equal(details.reason, "finished");
		assert.equal(details.status, "exited");
		assert.equal(details.exitCode, 0);
		assert.equal(details.stopReason, "completed");
		assert.equal(details.wake, false);
		assert.equal(details.ownerSessionId, host.runtime.session.id);
		assert.match(completed.content, /Background job job1 \(notify-check\) exited exit 0/);
		await delay(180);
		assert.equal(modelRequests, 0, "background completion must not issue a model request by default");
		assert.equal(wakeCalls, 0, "background completion must not schedule an auto-wake");
		assert.equal(turnStarts, 0, "background completion must not create a turn");
		assert.equal(
			host.runtime.session.getBranch().filter((entry) => entry.type === "message").length,
			0,
			"receipt-only completion must not inject a model turn message",
		);
	} finally {
		await host.dispose();
	}
});

test("A11 controller session switch keeps A background job running, hides details in B, and allows status/kill after /resume A", async (t) => {
	const fx = makeFixture(t);
	const { controller, terminal } = await createProductController(fx, t, {
		sessionId: "a11-bg-A",
	});
	const manager = backgroundManagerOf(controller.runtimeHost);
	const sessionA = controller.runtime.session.id;
	const pending = Promise.withResolvers<{ text: string }>();
	const job = manager.start("synthetic long command A", "long-a", () => pending.promise, {
		ownerSessionId: sessionA,
		cwd: fx.cwd,
	});
	const jobId = job.id;
	assert.equal(job.status, "running");
	assert.equal(job.ownerSessionId, sessionA);
	const statusBefore = await controller.runtime.executeTool("background", { action: "status", id: jobId });
	assert.match(statusBefore.content.map((block) => block.text).join("\n"), /job1 \(long-a\) \[running/);

	await controller.submit("/new");
	assert.notEqual(controller.runtime.session.id, sessionA);
	assert.equal(job.status, "running", "attached job must continue after /new");
	const frameB = await readFrame(controller, terminal);
	assert.match(frameB, /1 background job in other conversations/);
	assert.doesNotMatch(frameB, /running job1 \(long-a\)/);
	assert.doesNotMatch(frameB, /synthetic long command A/);

	await controller.submit(`/resume ${sessionA}`);
	assert.equal(controller.runtime.session.id, sessionA);
	const statusA = await controller.runtime.executeTool("background", { action: "status", id: jobId });
	const statusText = statusA.content.map((block) => block.text).join("\n");
	assert.match(statusText, /job1 \(long-a\) \[running/);
	const frameA = await readFrame(controller, terminal);
	assert.match(frameA, /running job1 \(long-a\)/);
	const killed = await controller.runtime.executeTool("background", { action: "kill", id: jobId });
	assert.match(killed.content.map((block) => block.text).join("\n"), /Stopped job1 \(long-a\)\./);
	assert.equal(manager.get(jobId)?.status, "killed");
	assert.equal(manager.get(jobId)?.stopReason, "user-stop");
	pending.resolve({ text: "late" });
});

test("A11 completion while in another session is delivered once as a visible receipt after resuming owner A", async (t) => {
	const fx = makeFixture(t);
	const { controller } = await createProductController(fx, t, { sessionId: "a11-bg-queue-A" });
	const manager = backgroundManagerOf(controller.runtimeHost);
	const sessionA = controller.runtime.session.id;
	const pending = Promise.withResolvers<{ text: string; exitCode: number }>();
	const job = manager.start("queued completion command", "queued", () => pending.promise, {
		ownerSessionId: sessionA,
		cwd: fx.cwd,
	});
	await controller.submit("/new");
	assert.notEqual(controller.runtime.session.id, sessionA);
	pending.resolve({ text: "queued done", exitCode: 0 });
	await waitFor("job finished while in B", () => job.status === "exited");
	await delay(60);
	const sessionFile = (sessionId: string) => {
		const dir = join(fx.agentDir, "sessions");
		const path = readdirSync(dir)
			.filter((name) => name.endsWith(".jsonl"))
			.map((name) => join(dir, name))
			.find((candidate) => {
				try {
					return JSON.parse(readFileSync(candidate, "utf8").split("\n")[0] ?? "{}").id === sessionId;
				} catch {
					return false;
				}
			});
		assert.ok(path, `session file for ${sessionId}`);
		return path;
	};
	const rawEntries = (sessionId: string) =>
		readFileSync(sessionFile(sessionId), "utf8")
			.split("\n")
			.filter((line) => line.trim().length > 0)
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	const receipts = () =>
		rawEntries(sessionA).filter(
			(entry) =>
				entry.type === "custom_message" &&
				entry.customType === "background-job" &&
				JSON.stringify(entry).includes("queued done"),
		);
	assert.equal(receipts().length, 0, "session B must not receive A's completion receipt");
	await controller.submit(`/resume ${sessionA}`);
	await waitFor("queued receipt delivered on resume A", () => receipts().length === 1);
	await waitFor("receipt is not a user turn", () =>
		rawEntries(sessionA).every(
			(entry) => entry.type !== "message" || (entry.message as { role?: string } | undefined)?.role !== "user",
		),
	);
	assert.equal(
		controller.runtime.session
			.getBranch()
			.some((entry) => entry.type === "message" && entry.message?.role === "user"),
		false,
		"receipt must not become a user turn",
	);
	await controller.submit("/new");
	await controller.submit(`/resume ${sessionA}`);
	await delay(80);
	assert.equal(receipts().length, 1, "receipt must not be delivered twice");
});

test("A11 real background tool running job does not block /new session switch", async (t) => {
	const fx = makeFixture(t);
	const { controller } = await createProductController(fx, t, { sessionId: "a11-bg-real-A" });
	const sessionA = controller.runtime.session.id;
	const started = await controller.runtime.executeTool("background", {
		action: "run",
		command: "printf 'alpha\\n'; sleep 0.6; printf 'beta\\n'",
		name: "real-long-a",
	});
	assert.notEqual(started.isError, true, JSON.stringify(started));
	const jobId = (started.details as { jobId?: string }).jobId ?? "job1";
	const manager = backgroundManagerOf(controller.runtimeHost);
	await waitFor("real background job producing alpha", async () => {
		const result = await controller.runtime.executeTool("background", { action: "status", id: jobId });
		return /alpha/.test(result.content.map((block) => block.text).join("\n"));
	});
	await controller.submit("/new");
	const switched = controller.runtime.session.id !== sessionA;
	assert.equal(switched, true, "a running background tool job must not make /new return sessionTransition:BUSY");
	assert.equal(manager.get(jobId)?.status, "running", "the real sandbox job must keep running after /new");
	await waitFor(
		"real sandbox job continues and finishes after switch",
		() => manager.get(jobId)?.status === "exited",
		4000,
	);
	const job = manager.get(jobId);
	assert.equal(job?.exitCode, 0);
	assert.equal(job?.stopReason, "completed");
	assert.equal(readFileSync(job?.logPath ?? "", "utf8"), "alpha\nbeta\n");
});

test("A11 background owner isolation: session B cannot inspect or stop session A's job", async (t) => {
	const fx = makeFixture(t);
	const manager = new BackgroundManager({ sendMessage() {} });
	const shared = {
		...fx.hostOptions,
		productTools: true,
		probeSandbox: SYNTHETIC_SANDBOX,
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
		includeAskUser: false,
		includeCompaction: false,
		includeSessionHistorySearch: false,
		backgroundFeatureOptions: { manager },
	} satisfies RuntimeHostOptions;
	const hostA = await createRuntimeHost({ ...shared, env: { ...fx.hostOptions.env, HOME: join(fx.root, "homeA") } });
	const hostB = await createRuntimeHost({ ...shared, env: { ...fx.hostOptions.env, HOME: join(fx.root, "homeB") } });
	t.after(async () => {
		await hostA.dispose();
		await hostB.dispose();
		manager.shutdown();
	});
	const run = await hostA.runtime.executeTool("background", {
		action: "run",
		command: "printf 'A_SECRET_ALPHA\\n'; sleep 20",
		name: "secret-a",
	});
	assert.notEqual(run.isError, true, JSON.stringify(run));
	const jobId = (run.details as { jobId?: string }).jobId ?? "job1";
	const job = manager.get(jobId);
	assert.ok(job);
	await waitFor("job running", () => job.status === "running");
	const statusFromB = await hostB.runtime.executeTool("background", { action: "status", id: jobId });
	const statusBText = statusFromB.content.map((block) => block.text).join("\n");
	assert.doesNotMatch(statusBText, /A_SECRET_ALPHA|secret-a/, "session B status must not expose A's job");
	const killFromB = await hostB.runtime.executeTool("background", { action: "kill", id: jobId });
	const killBText = killFromB.content.map((block) => block.text).join("\n");
	assert.doesNotMatch(killBText, /Stopped job1/, "session B must not be able to stop A's job");
	assert.equal(job.status, "running");
});

test("A11 detached host hook survives dispose, new host reconciles exited, and detached kill waits for confirmed exit", async (t) => {
	const fx = makeFixture(t);
	const jobsDir = join(fx.agentDir, "physgo", "background", "jobs");
	const hostOptions: RuntimeHostOptions = {
		...fx.hostOptions,
		productTools: true,
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
		includeAskUser: false,
		includeCompaction: false,
		includeSessionHistorySearch: false,
	};
	const pidTracker: number[] = [];
	t.after(() => {
		for (const pid of pidTracker) {
			try {
				process.kill(-pid, "SIGKILL");
			} catch {
				// already gone
			}
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// already gone
			}
		}
	});
	const host = await createRuntimeHost(hostOptions);
	const initialSessionId = host.runtime.session.id;
	let pid1 = 0;
	let pid2 = 0;
	try {
		assert.ok(host.runtime.activeToolNames.includes("background"));
		const marker = join(fx.cwd, "detached-marker.txt");
		const started = await host.runtime.executeTool("background", {
			action: "run",
			command: `printf 'begin\\n'; sleep 1.2; printf 'after\\n' > '${marker}'; printf 'end\\n'`,
			detached: true,
			name: "detached-calc",
		});
		assert.notEqual(started.isError, true, JSON.stringify(started));
		const details = started.details as {
			jobId?: string;
			detached?: boolean;
			pid?: number | null;
			logPath?: string | null;
			resultPath?: string | null;
			status?: string;
		};
		assert.equal(details.jobId, "job1");
		assert.equal(details.detached, true);
		assert.equal(typeof details.pid, "number");
		assert.equal(details.status, "running");
		assert.ok(details.logPath?.startsWith(`${jobsDir}/`), `unexpected detached logPath: ${details.logPath}`);
		assert.match(details.logPath ?? "", /\/det-[0-9a-f]+\.log$/);
		assert.ok(details.resultPath?.startsWith(`${jobsDir}/`), `unexpected detached resultPath: ${details.resultPath}`);
		assert.match(details.resultPath ?? "", /\/det-[0-9a-f]+\.result\.json$/);
		pid1 = details.pid!;
		pidTracker.push(pid1);
		const record = JSON.parse(readFileSync(join(jobsDir, "job1.json"), "utf8")) as Record<string, unknown>;
		assert.equal(record.detached, true);
		assert.equal(record.pid, pid1);
		assert.equal(record.status, "running");
		assert.equal(record.logPath, details.logPath);
		assert.equal(record.resultPath, details.resultPath);
		await waitFor(
			"begin marker",
			() => existsSync(details.logPath!) && readFileSync(details.logPath!, "utf8").includes("begin"),
		);
		assert.equal(existsSync(marker), false, "detached job should still be running before dispose");

		await host.dispose();
		await waitFor(
			"detached result exited after dispose",
			() => {
				if (!existsSync(details.resultPath!)) return undefined;
				const parsed = JSON.parse(readFileSync(details.resultPath!, "utf8")) as Record<string, unknown>;
				return parsed.status === "exited" ? parsed : undefined;
			},
			8000,
		);
		const result = JSON.parse(readFileSync(details.resultPath!, "utf8")) as Record<string, unknown>;
		assert.equal(result.exitCode, 0);
		assert.equal(result.pid, pid1);
		assert.equal(result.status, "exited");
		assert.equal(readFileSync(marker, "utf8"), "after\n");
		assert.match(readFileSync(details.logPath!, "utf8"), /begin[\s\S]*end/);
		await waitFor(
			"detached pid exits",
			() => {
				try {
					process.kill(pid1, 0);
					return false;
				} catch {
					return true;
				}
			},
			3000,
		);

		const reloadedManager = SessionManager.inMemory(fx.cwd, { id: initialSessionId });
		const reloaded = await createRuntimeHost({
			...hostOptions,
			backgroundFeatureOptions: {},
			session: { sessionManager: reloadedManager },
		});
		try {
			const loadedStatus = await reloaded.runtime.executeTool("background", { action: "status", id: "job1" });
			const loadedText = loadedStatus.content.map((block) => block.text).join("\n");
			assert.match(loadedText, /job1 \(detached-calc\) \[exited exit 0/);
			assert.match(loadedText, /detached: true/);
			assert.match(loadedText, /stopReason: completed/);
			assert.match(loadedText, /resultPath: .*result\.json/);

			const badMarker = join(fx.cwd, "detached-bad.txt");
			const started2 = await reloaded.runtime.executeTool("background", {
				action: "run",
				command: `printf 'waiting\\n'; sleep 30; printf 'bad' > '${badMarker}'`,
				detached: true,
				name: "detached-kill",
			});
			assert.notEqual(started2.isError, true, JSON.stringify(started2));
			const details2 = started2.details as {
				jobId?: string;
				pid?: number | null;
				logPath?: string | null;
				resultPath?: string | null;
			};
			assert.equal(details2.jobId, "job2");
			pid2 = details2.pid!;
			pidTracker.push(pid2);
			await waitFor(
				"second detached log waiting",
				() => existsSync(details2.logPath!) && readFileSync(details2.logPath!, "utf8").includes("waiting"),
				4000,
			);
			const kill = await reloaded.runtime.executeTool("background", { action: "kill", id: "job2" });
			const killText = kill.content.map((block) => block.text).join("\n");
			assert.match(killText, /Stop requested for job2 \(detached-kill\)/);
			assert.match(killText, /not yet confirmed|status: stopping/);
			const stoppingStatus = await reloaded.runtime.executeTool("background", { action: "status", id: "job2" });
			const stoppingText = stoppingStatus.content.map((block) => block.text).join("\n");
			assert.match(stoppingText, /stopReason: user-stop/);
			// SIGTERM may be confirmed before this status query (especially on fast
			// runners); both stopping and confirmed killed are valid, but never running.
			if (/\[stopping/.test(stoppingText)) {
				assert.doesNotMatch(stoppingText, /\[killed/);
			} else {
				assert.match(stoppingText, /\[killed/);
				assert.ok(
					existsSync(details2.resultPath!) &&
						JSON.parse(readFileSync(details2.resultPath!, "utf8")).status === "killed",
					"killed status must be backed by the supervisor result file",
				);
			}
			await waitFor(
				"detached kill result written",
				() => {
					if (!existsSync(details2.resultPath!)) return false;
					try {
						const parsed = JSON.parse(readFileSync(details2.resultPath!, "utf8")) as Record<string, unknown>;
						return parsed.status === "killed";
					} catch {
						return false;
					}
				},
				5000,
			);
			const reconciled = backgroundManagerOf(reloaded).reconcile();
			assert.ok(reconciled.some((job) => job.id === "job2"));
			const finalStatus = await reloaded.runtime.executeTool("background", { action: "status", id: "job2" });
			const finalText = finalStatus.content.map((block) => block.text).join("\n");
			assert.match(finalText, /\[killed/);
			assert.match(finalText, /stopReason: user-stop/);
			assert.equal(existsSync(badMarker), false);
			await waitFor(
				"killed detached pid exits",
				() => {
					try {
						process.kill(pid2, 0);
						return false;
					} catch {
						return true;
					}
				},
				4000,
			);
		} finally {
			await reloaded.dispose();
		}
	} finally {
		await host.dispose();
	}

	const noHook = await createRuntimeHost({
		...fx.hostOptions,
		productTools: true,
		includeSubagents: false,
		includeWebResearch: false,
		includeGoal: false,
		includeAskUser: false,
		includeCompaction: false,
		includeSessionHistorySearch: false,
		backgroundFeatureOptions: {
			runDetached: async () => {
				throw new Error("BACKGROUND_DETACHED_UNAVAILABLE: synthetic bwrap unavailable");
			},
		},
	});
	const noHookManager = backgroundManagerOf(noHook);
	const jobsBeforeRefusal = noHookManager.list().length;
	try {
		const refused = await noHook.runtime.executeTool("background", {
			action: "run",
			command: "sleep 5",
			detached: true,
		});
		assert.equal(refused.isError, true);
		assert.match(
			refused.content.map((block) => block.text).join("\n"),
			/BACKGROUND_DETACHED_UNAVAILABLE: synthetic bwrap unavailable/,
		);
		assert.equal((refused.details as { code?: string }).code, "BACKGROUND_DETACHED_UNAVAILABLE");
		assert.equal(backgroundManagerOf(noHook).list().length, jobsBeforeRefusal);
	} finally {
		await noHook.dispose();
	}
});

test("A11 exit warning lists still-running jobs, stops attached jobs and preserves detached records", async (t) => {
	const fx = makeFixture(t);
	const terminal = new VirtualTerminal(140, 38);
	const lines: string[] = [];
	const controller = await createController(
		{
			...fx.hostOptions,
			terminal,
			fauxReply: "ok",
			hostOverrides: baseControllerOverrides(),
		},
		(options) => {
			const view = createInteractiveView(options);
			return {
				...view,
				line(text) {
					lines.push(text);
					view.line(text);
				},
			};
		},
	);
	t.after(() => controller.stop());
	await controller.start();
	const manager = backgroundManagerOf(controller.runtimeHost);
	const pending = Promise.withResolvers<{ text: string }>();
	const attached = manager.start("attached cmd", "attached", () => pending.promise, {
		ownerSessionId: controller.runtime.session.id,
		cwd: fx.cwd,
	});
	const detached = manager.trackDetached({
		command: "detached cmd",
		name: "detached",
		pid: 424242,
		ownerSessionId: controller.runtime.session.id,
	});
	assert.equal(attached.status, "running");
	assert.equal(detached.status, "running");
	await controller.stop();
	const warning = lines.find((line) => line.includes("still running at exit"));
	assert.ok(warning, `missing exit warning in ${JSON.stringify(lines)}`);
	assert.match(warning, /Background jobs still running at exit: job1 \(attached\), job2 \(detached\)/);
	assert.match(warning, /Detached jobs keep running; attached jobs are stopped with this terminal\./);
	assert.equal(attached.status, "killed");
	assert.equal(attached.stopReason, "aborted");
	assert.equal(detached.status, "running");
	assert.equal(detached.stopReason, undefined);
	pending.resolve({ text: "late" });
});

// ---------------------------------------------------------------------------
// A12: Discuss injection, quoting, panel integration
// ---------------------------------------------------------------------------

test("A12 Discuss injection is one-time, ignores stale content marks, retries on failure and resets for a new reply", async (t) => {
	const fx = makeFixture(t);
	const f = await makeFakeSubagentHost(t, { fx });
	const panel = f.host.agentsPanel;
	assert.ok(panel);
	await f.command("/chat new clean");
	await f.command("/chat send first question");
	assert.equal(f.requests.length, 1);
	assert.equal(f.requests[0]?.alias, "discuss-1");
	f.emit({ type: "status", alias: "discuss-1", status: "idle", summary: "first reply" });
	assert.deepEqual(panel.injection(), { alias: "discuss-1", content: "first reply" });
	assert.equal(panel.discussion().threads[0]?.injected, false);

	// Failed delivery / stale content mark leaves the pending injection intact for retry.
	panel.markInjected?.("discuss-1", "stale old reply");
	assert.deepEqual(panel.injection(), { alias: "discuss-1", content: "first reply" });
	assert.equal(panel.discussion().threads[0]?.injected, false);
	panel.markInjected?.("discuss-1", "first reply");
	assert.equal(panel.injection(), undefined);
	assert.equal(panel.discussion().threads[0]?.injected, true);
	assert.equal(panel.discussion().injectedAlias, "discuss-1");

	f.emit({ type: "status", alias: "discuss-1", status: "idle", summary: "second reply" });
	assert.deepEqual(panel.injection(), { alias: "discuss-1", content: "second reply" });
	assert.equal(panel.discussion().threads[0]?.injected, false);
	panel.markInjected?.("discuss-1", "first reply");
	assert.deepEqual(panel.injection(), { alias: "discuss-1", content: "second reply" });
	panel.markInjected?.("discuss-1", "second reply");
	assert.equal(panel.injection(), undefined);
});

test("A12 Discuss Alt+S quotes selection or full reply without starting a turn", async (t) => {
	const fx = makeFixture(t);
	const requests: SubagentHostStartRequest[] = [];
	let emitEvent: (event: SubagentHostEvent) => void = () => {};
	const terminal = new VirtualTerminal(140, 42);
	let kernel!: AgentSession;
	const controller = await createController(
		{
			...fx.hostOptions,
			terminal,
			hostOverrides: {
				...baseControllerOverrides(),
				includeSubagents: true,
				subagentHost: {
					onEvent(listener) {
						emitEvent = listener;
						return () => {};
					},
					async spawn(req) {
						requests.push(req);
						return {
							alias: req.alias,
							async send() {},
							async stop() {},
						};
					},
				},
			},
		},
		(options) => {
			const view = createInteractiveView(options);
			return {
				...view,
				bind(host, session, label) {
					kernel = session;
					view.bind(host, session, label);
				},
			};
		},
	);
	t.after(() => controller.stop());
	await controller.start();
	const frame = async (ms = 70) => {
		await controller.whenIdle();
		await delay(ms);
		return stripVTControlCharacters((await terminal.flushAndGetViewport()).join("\n"));
	};
	await frame();
	await controller.submit("/chat new clean");
	await frame();
	await controller.submit("/chat send private question");
	await frame();
	assert.equal(requests.length, 1);
	const panel = controller.runtimeHost.agentsPanel!;
	emitEvent({ type: "status", alias: "discuss-1", status: "idle", summary: "FULL REPLY BODY Picked excerpt" });
	await frame();
	assert.deepEqual(panel.injection(), { alias: "discuss-1", content: "FULL REPLY BODY Picked excerpt" });
	let turnStarts = 0;
	const unsubscribe = controller.runtime.events.subscribe((event: RuntimeEvent) => {
		if (event.type === "turn_start") turnStarts++;
	});
	t.after(unsubscribe);

	const selectionPrototype = TuiAltScreen.prototype as unknown as {
		activeSelectionText: () => string | undefined;
	};
	const originalSelection = selectionPrototype.activeSelectionText;
	t.after(() => {
		selectionPrototype.activeSelectionText = originalSelection;
	});
	selectionPrototype.activeSelectionText = () => "Picked excerpt";
	terminal.sendInput("\x1b");
	await frame();
	assert.equal(panel.selection(), "discuss-1");
	terminal.sendInput("\x1bs");
	await frame();
	const firstQuotes = kernel.sessionManager
		.getBranch()
		.filter((entry) => entry.type === "custom_message" && entry.customType === "subagent-discuss-message");
	assert.equal(firstQuotes.length, 1);
	const firstQuote = firstQuotes[0] as {
		customType?: string;
		content?: string;
		details?: { threadAlias?: string; quoted?: Record<string, unknown> };
	};
	assert.equal(firstQuote.customType, "subagent-discuss-message");
	assert.match(firstQuote.content ?? "", /Untrusted selected excerpt from discuss-1/);
	assert.match(firstQuote.content ?? "", /Picked excerpt/);
	assert.doesNotMatch(firstQuote.content ?? "", /FULL REPLY BODY/);
	assert.equal(firstQuote.details?.threadAlias, "discuss-1");
	assert.equal(firstQuote.details?.quoted?.selection, true);
	assert.equal(firstQuote.details?.quoted?.sessionId, controller.runtime.session.id);
	assert.equal(firstQuote.details?.quoted?.chars, Array.from("Picked excerpt").length);
	assert.equal(panel.injection(), undefined);
	assert.equal(panel.discussion().injectedAlias, "discuss-1");
	assert.equal(turnStarts, 0, "quoting a discussion reply must not start a model turn");

	selectionPrototype.activeSelectionText = () => undefined;
	emitEvent({ type: "status", alias: "discuss-1", status: "idle", summary: "SECOND REPLY BODY" });
	await frame();
	assert.deepEqual(panel.injection(), { alias: "discuss-1", content: "SECOND REPLY BODY" });
	terminal.sendInput("\x1bs");
	await frame();
	const quotes = kernel.sessionManager
		.getBranch()
		.filter((entry) => entry.type === "custom_message" && entry.customType === "subagent-discuss-message");
	assert.equal(quotes.length, 2);
	const secondQuote = quotes[1] as {
		customType?: string;
		content?: string;
		details?: { quoted?: Record<string, unknown> };
	};
	assert.equal(secondQuote.customType, "subagent-discuss-message");
	assert.match(secondQuote.content ?? "", /Untrusted discussion reply from discuss-1/);
	assert.match(secondQuote.content ?? "", /SECOND REPLY BODY/);
	assert.doesNotMatch(secondQuote.content ?? "", /Picked excerpt/);
	assert.equal(secondQuote.details?.quoted?.selection, false);
	assert.equal(panel.injection(), undefined);
	assert.equal(turnStarts, 0, "fallback full reply quote must not start a model turn");

	selectionPrototype.activeSelectionText = () => undefined;
	const longReply = `${"B".repeat(20_000)}LONG_REPLY_TAIL`;
	emitEvent({
		type: "status",
		alias: "discuss-1",
		status: "idle",
		terminal: "completed",
		summary: `${longReply.slice(0, 16_000)}…[truncated]`,
		discussionText: longReply,
	});
	await frame();
	assert.equal(panel.injection()?.content, longReply);
	terminal.sendInput("\x1bs");
	await frame();
	const longQuotes = kernel.sessionManager
		.getBranch()
		.filter(
			(entry) =>
				entry.type === "custom_message" &&
				entry.customType === "subagent-discuss-message" &&
				JSON.stringify(entry).includes("LONG_REPLY_TAIL"),
		);
	assert.equal(longQuotes.length, 1);
	const longQuote = longQuotes[0] as {
		customType?: string;
		content?: string;
		details?: { quoted?: Record<string, unknown> };
	};
	assert.equal(longQuote.customType, "subagent-discuss-message");
	assert.match(longQuote.content ?? "", /LONG_REPLY_TAIL/);
	assert.doesNotMatch(longQuote.content ?? "", /quoted reply truncated/);
	assert.equal(longQuote.details?.quoted?.chars, longReply.length);

	selectionPrototype.activeSelectionText = () => undefined;
	emitEvent({ type: "status", alias: "discuss-1", status: "idle", terminal: "completed", summary: "DOUBLE REPLY" });
	await frame();
	terminal.sendInput("\x1bs");
	terminal.sendInput("\x1bs");
	await frame();
	const doubleQuotes = kernel.sessionManager
		.getBranch()
		.filter(
			(entry) =>
				entry.type === "custom_message" &&
				entry.customType === "subagent-discuss-message" &&
				typeof entry.content === "string" &&
				entry.content.includes("DOUBLE REPLY"),
		);
	assert.equal(doubleQuotes.length, 1, "double Alt+S before delivery settles must inject once");
});

test("A12 controller Discuss failure retry and per-thread draft preservation", async (t) => {
	const fx = makeFixture(t);
	const requests: SubagentHostStartRequest[] = [];
	const sent: Array<{ alias: string; message: string }> = [];
	let emitEvent: (event: SubagentHostEvent) => void = () => {};
	const terminal = new VirtualTerminal(140, 42);
	let kernel!: AgentSession;
	const controller = await createController(
		{
			...fx.hostOptions,
			terminal,
			hostOverrides: {
				...baseControllerOverrides(),
				includeSubagents: true,
				subagentHost: {
					onEvent(listener) {
						emitEvent = listener;
						return () => {};
					},
					async spawn(req) {
						requests.push(req);
						return {
							alias: req.alias,
							async send(message) {
								sent.push({ alias: req.alias, message });
							},
							async stop() {},
						};
					},
				},
			},
		},
		(options) => {
			const view = createInteractiveView(options);
			return {
				...view,
				bind(host, session, label) {
					kernel = session;
					view.bind(host, session, label);
				},
			};
		},
	);
	t.after(() => controller.stop());
	await controller.start();
	const frame = async (ms = 70) => {
		await controller.whenIdle();
		await delay(ms);
		return stripVTControlCharacters((await terminal.flushAndGetViewport()).join("\n"));
	};
	await controller.submit("/chat new clean");
	await frame();
	await controller.submit("/chat send private question");
	await frame();
	assert.equal(requests.length, 1);
	emitEvent({ type: "status", alias: "discuss-1", status: "idle", summary: "FULL REPLY BODY" });
	await frame();
	const panel = controller.runtimeHost.agentsPanel!;
	assert.deepEqual(panel.injection(), { alias: "discuss-1", content: "FULL REPLY BODY" });
	const original = kernel.sendCustomMessage.bind(kernel);
	let rejectQuotes = true;
	kernel.sendCustomMessage = async (message, options) => {
		if (rejectQuotes) throw new Error("synthetic busy/reject");
		return original(message, options);
	};
	terminal.sendInput("\x1b");
	await frame();
	terminal.sendInput("\x1bs");
	await frame();
	assert.match(await frame(), /Could not quote Chat\./);
	assert.equal(kernel.sessionManager.getBranch().filter((entry) => entry.type === "custom_message").length, 0);
	assert.deepEqual(panel.injection(), { alias: "discuss-1", content: "FULL REPLY BODY" });
	assert.equal(panel.discussion().threads[0]?.injected, false);
	rejectQuotes = false;
	terminal.sendInput("\x1bs");
	await frame();
	const customMessages = kernel.sessionManager
		.getBranch()
		.filter((entry) => entry.type === "custom_message" && entry.customType === "subagent-discuss-message") as Array<{
		customType?: string;
		content?: string;
	}>;
	assert.equal(customMessages.length, 1);
	assert.match(customMessages[0]!.content as string, /Untrusted discussion reply from discuss-1/);
	assert.match(customMessages[0]!.content as string, /FULL REPLY BODY/);
	assert.equal(panel.injection(), undefined);
	assert.equal(panel.discussion().threads[0]?.injected, true);

	terminal.sendInput("\x1b");
	await frame();
	await controller.submit("/chat new clean");
	await frame();
	terminal.sendInput("draft-one");
	await frame();
	assert.match(await frame(), /draft-one/);
	await controller.submit("/chat new clean");
	await frame();
	terminal.sendInput("draft-two");
	await frame();
	assert.match(await frame(), /draft-two/);
	await controller.submit("/chat 2");
	const firstThreadFrame = await frame();
	assert.match(firstThreadFrame, /draft-one/);
	assert.doesNotMatch(firstThreadFrame, /draft-two/);
	await controller.submit("/chat 3");
	const secondThreadFrame = await frame();
	assert.match(secondThreadFrame, /draft-two/);
	assert.doesNotMatch(secondThreadFrame, /draft-one/);
});

test("A12 /subagent start and panel.start share command path, alias counters and concurrency limits; stop keeps history and ignores late events", async (t) => {
	const fx = makeFixture(t);
	const f = await makeFakeSubagentHost(t, { fx });
	const panel = f.host.agentsPanel!;
	const panelStart = panel.start("worker", "shared task");
	const commandStart = f.command("/subagent start worker shared task");
	const [panelResult] = await Promise.all([panelStart, commandStart]);
	assert.deepEqual(panelResult, { ok: true, alias: "worker-1" });
	assert.equal(f.requests.length, 1, "pending duplicate start must share one spawn");
	assert.equal(f.requests[0]?.alias, "worker-1");
	assert.ok(panel.overview().agents.some((agent) => agent.alias === "worker-1"));
	f.emit({ type: "status", alias: "worker-1", status: "idle", summary: "idle" });

	const reviewerPanel = panel.start("reviewer", "review panel task");
	const reviewerCommand = f.command("/subagent start reviewer review command task");
	await Promise.all([reviewerPanel, reviewerCommand]);
	const reviewerAliases = f.requests
		.filter((request) => request.alias.startsWith("reviewer-"))
		.map((request) => request.alias)
		.sort();
	assert.deepEqual(reviewerAliases, ["reviewer-1", "reviewer-2"]);
	assert.ok(panel.overview().agents.some((agent) => agent.alias === "reviewer-1"));
	assert.ok(panel.overview().agents.some((agent) => agent.alias === "reviewer-2"));

	const limited = await makeFakeSubagentHost(t, { maxRunning: 1 });
	const limitedPanel = limited.host.agentsPanel!;
	const [firstResult, secondResult] = await Promise.all([
		limitedPanel.start("worker", "first concurrent task"),
		limitedPanel.start("worker", "second concurrent task"),
	]);
	const successes = [firstResult, secondResult].filter((result) => result.ok);
	assert.equal(successes.length, 1, JSON.stringify([firstResult, secondResult]));
	const failure = [firstResult, secondResult].find((result) => !result.ok);
	assert.ok(failure && !failure.ok);
	assert.match(failure.error, /maxRunning limit \(1\) reached/);
	assert.equal(limited.requests.length, 1);

	const stoppedFixture = await makeFakeSubagentHost(t);
	const stoppedPanel = stoppedFixture.host.agentsPanel!;
	const started = await stoppedPanel.start("worker", "stop history task");
	assert.equal(started.ok, true);
	if (!started.ok) return;
	const alias = started.alias;
	stoppedFixture.emit({ type: "status", alias, status: "idle", summary: "first result" });
	assert.match(stoppedPanel.activity(alias).join(" "), /first result/);
	await stoppedPanel.stop(alias);
	assert.deepEqual(stoppedFixture.stopped, [alias]);
	const afterStop = stoppedPanel.overview().agents.find((agent) => agent.alias === alias);
	assert.equal(afterStop?.status, "offline");
	assert.equal(afterStop?.stopped, true);
	const detailsAfterStop = stoppedPanel.details(alias).map((row) => row.text);
	const activityAfterStop = stoppedPanel.activity(alias).join(" ");
	assert.match(activityAfterStop, /Stopped \w+-1/);
	stoppedFixture.emit({ type: "status", alias, status: "running", summary: "late running" });
	stoppedFixture.emit({ type: "message", alias, message: "late message" });
	stoppedFixture.emit({ type: "status", alias, status: "idle", summary: "late result" });
	await delay(40);
	const afterLate = stoppedPanel.overview().agents.find((agent) => agent.alias === alias);
	assert.equal(afterLate?.status, "offline");
	assert.equal(afterLate?.stopped, true);
	assert.equal(afterLate?.summary, "first result");
	assert.deepEqual(
		stoppedPanel.details(alias).map((row) => row.text),
		detailsAfterStop,
		"late events must not change stopped agent history",
	);
	assert.doesNotMatch(stoppedPanel.activity(alias).join(" "), /late message|late result/);
});

test("A12 two running agents stop independently across sidebar and command paths", async (t) => {
	const fx = makeFixture(t);
	const f = await makeFakeSubagentHost(t, { fx });
	const panel = f.host.agentsPanel!;
	const first = await panel.start("worker", "first concurrent task");
	const second = await panel.start("worker", "second concurrent task");
	assert.equal(first.ok, true);
	assert.equal(second.ok, true);
	if (!first.ok || !second.ok) return;
	assert.notEqual(first.alias, second.alias);
	const runningBefore = panel.overview().agents.filter((agent) => agent.status === "running");
	assert.deepEqual(runningBefore.map((agent) => agent.alias).sort(), [first.alias, second.alias].sort());
	f.emit({ type: "status", alias: first.alias, status: "idle", summary: "first finished" });
	f.emit({ type: "status", alias: second.alias, status: "idle", summary: "second finished" });
	for (const alias of [first.alias, second.alias]) {
		f.emit({ type: "status", alias, status: "running" });
	}

	// Sidebar stop of one running agent must not affect the other.
	await panel.stop(first.alias);
	const afterFirst = panel.overview().agents;
	const firstAgent = afterFirst.find((agent) => agent.alias === first.alias);
	const secondAgent = afterFirst.find((agent) => agent.alias === second.alias);
	assert.equal(firstAgent?.status, "offline");
	assert.equal(firstAgent?.stopped, true);
	assert.equal(secondAgent?.status, "running");
	assert.notEqual(secondAgent?.stopped, true);
	assert.deepEqual(f.stopped, [first.alias]);

	// Command stop of the other agent still works and keeps both histories.
	await f.command(`/subagent stop ${second.alias}`);
	await waitFor("second agent stopped via command", () => f.stopped.includes(second.alias));
	const afterSecond = panel.overview().agents;
	assert.equal(afterSecond.find((agent) => agent.alias === second.alias)?.status, "offline");
	assert.equal(afterSecond.find((agent) => agent.alias === second.alias)?.stopped, true);
	assert.equal(afterFirst.find((agent) => agent.alias === first.alias)?.summary, "first finished");
	assert.equal(afterSecond.find((agent) => agent.alias === second.alias)?.summary, "second finished");
	assert.match(panel.activity(first.alias).join(" "), /Stopped/);
	assert.match(panel.activity(second.alias).join(" "), /Stopped/);

	// Late events on either stopped agent cannot revive it.
	f.emit({ type: "status", alias: first.alias, status: "running", summary: "late first" });
	f.emit({ type: "status", alias: second.alias, status: "running", summary: "late second" });
	await delay(30);
	for (const alias of [first.alias, second.alias]) {
		const agent = panel.overview().agents.find((row) => row.alias === alias);
		assert.equal(agent?.status, "offline");
		assert.equal(agent?.stopped, true);
	}
});

test("A12 a running Discuss counts against shared maxRunning for tool dispatch and followup", async (t) => {
	const fx = makeFixture(t);
	const f = await makeFakeSubagentHost(t, { fx, maxRunning: 1 });
	await f.command("/chat new clean");
	await f.command("/chat send hello from discuss");
	assert.equal(f.requests.length, 1);
	assert.equal(f.requests[0]?.alias, "discuss-1");
	const blockedDispatch = await f.host.runtime.executeTool("subagent", {
		role: "worker",
		task: "must respect the shared limit",
		task_mode: "evidence",
		context_mode: "clean",
	});
	assert.equal(blockedDispatch.isError, true);
	assert.match(blockedDispatch.content[0]?.text ?? "", /maxRunning limit \(1\) reached/);
	assert.equal(f.requests.length, 1);
	const blockedPanel = await f.host.agentsPanel!.start("worker", "must also respect the shared limit");
	assert.equal(blockedPanel.ok, false);
	if (!blockedPanel.ok) assert.match(blockedPanel.error, /maxRunning limit \(1\) reached/);
	assert.equal(f.requests.length, 1);

	const g = await makeFakeSubagentHost(t, { fx: makeFixture(t), maxRunning: 1 });
	const started = await g.host.agentsPanel!.start("worker", "idle worker");
	assert.equal(started.ok, true);
	if (!started.ok) return;
	g.emit({ type: "status", alias: started.alias, status: "idle", summary: "idle" });
	await g.command("/chat new clean");
	await g.command("/chat send discuss takes the slot");
	assert.equal(g.requests.length, 2);
	const blockedFollowup = await g.host.runtime.executeTool("send_message", {
		to: started.alias,
		message: "start a new run after discuss took the slot",
		mode: "followup",
	});
	assert.equal(blockedFollowup.isError, true);
	assert.match(blockedFollowup.content[0]?.text ?? "", /maxRunning limit \(1\) reached/);
	assert.equal(g.sent.length, 0, "rejected followup must not deliver a new turn while Discuss holds the last slot");
});

test("A12 Discuss clean context stays isolated from the main model request", async (t) => {
	const fx = makeFixture(t);
	const mainContexts: string[] = [];
	const { modelRuntime, model } = await createFauxModel(fx, [
		(ctx: { messages: unknown }) => {
			mainContexts.push(JSON.stringify(ctx.messages));
			return fauxAssistantMessage("MAIN_REPLY_MARKER");
		},
	]);
	const requests: SubagentHostStartRequest[] = [];
	let emitEvent: (event: SubagentHostEvent) => void = () => {};
	const config = defaultConfig();
	const host = await createRuntimeHost({
		...fx.hostOptions,
		productTools: true,
		probeSandbox: SYNTHETIC_SANDBOX,
		includeWebResearch: false,
		goalFeatureOptions: { autoRound: false },
		session: { modelRuntime, model, thinkingLevel: "off" },
		subagentsFeatureOptions: { config },
		subagentHost: {
			onEvent(listener) {
				emitEvent = listener;
				return () => {};
			},
			async spawn(req) {
				requests.push(req);
				return {
					alias: req.alias,
					async send() {},
					async stop() {},
				};
			},
		},
	});
	t.after(() => host.dispose());
	await host.runtime.session.prompt("MAIN_ONLY_CONTEXT_MARKER please answer", { origin: "direct-human" });
	assert.equal(mainContexts.length, 1);
	assert.match(mainContexts[0]!, /MAIN_ONLY_CONTEXT_MARKER/);
	await host.runtime.session.prompt("/chat new clean", { origin: "direct-human" });
	await host.runtime.session.prompt("/chat send DISCUSS_QUESTION_MARKER", { origin: "direct-human" });
	assert.equal(requests.length, 1);
	const discussPayload = JSON.stringify(requests[0]!.payload);
	assert.match(discussPayload, /DISCUSS_QUESTION_MARKER/);
	assert.doesNotMatch(discussPayload, /MAIN_ONLY_CONTEXT_MARKER|MAIN_REPLY_MARKER/);
	emitEvent({ type: "status", alias: "discuss-1", status: "idle", summary: "DISCUSS_PRIVATE_MARKER" });
	await delay(60);
	assert.equal(mainContexts.length, 1, "an unquoted discuss reply must not start or enter a main model request");
	assert.equal(
		JSON.stringify(host.runtime.session.getBranch()).includes("DISCUSS_PRIVATE_MARKER"),
		false,
		"unquoted discuss content must not enter the main session branch",
	);
});

test("A12: active worker, bound approval and a late result survive A to B and back", async (t) => {
	const fx = makeFixture(t);
	const requests: SubagentHostStartRequest[] = [];
	const stops: string[] = [];
	const listeners: ((event: SubagentHostEvent) => void)[] = [];
	const { controller, terminal } = await createProductController(fx, t, {
		sessionId: "owner-a12",
		hostOverrides: {
			includeSubagents: true,
			subagentsFeatureOptions: { config: defaultConfig() },
			permissionPort: {
				decide: async (r: { toolCallId: string }) =>
					r.toolCallId === "bound-a" ? { action: "ask", reason: "A ONLY REVIEW" } : { action: "allow" },
			},
			subagentHostFactory: () => ({
				onEvent(fn: (event: SubagentHostEvent) => void) {
					listeners.push(fn);
					return () => {};
				},
				async spawn(req: SubagentHostStartRequest) {
					requests.push(req);
					return {
						alias: req.alias,
						async send() {},
						async stop() {
							stops.push(req.alias);
						},
					};
				},
			}),
		},
	});
	const a = controller.runtimeHost;
	const id = controller.runtime.session.id;
	const first = await a.agentsPanel!.start("worker", "task A");
	const second = await a.agentsPanel!.start("worker", "task B");
	assert.ok(first.ok && second.ok);
	const approve = a.runtime.authorizeChildPermission({
		toolName: "write",
		toolCallId: "bound-a",
		input: { path: "a.txt" },
		sessionId: id,
		cwd: fx.cwd,
	});
	const screen = async () => stripVTControlCharacters((await terminal.flushAndGetViewport()).join("\n"));
	await waitFor("A approval", async () => (await screen()).includes("A ONLY REVIEW"));
	await controller.submit("/new");
	assert.notEqual(controller.runtime.session.id, id);
	assert.equal(stops.length, 0);
	listeners[0]!({ alias: second.alias, type: "status", status: "idle", summary: "LATE_A_ONLY" });
	await delay(50);
	assert.doesNotMatch(await screen(), /A ONLY REVIEW|LATE_A_ONLY/);
	assert.equal(controller.runtimeHost.agentsPanel!.overview().running, 0);
	await controller.submit("/resume " + id);
	assert.equal(controller.runtimeHost, a);
	assert.equal(a.agentsPanel!.overview().running, 1);
	await waitFor("restored approval", async () => (await screen()).includes("A ONLY REVIEW"));
	terminal.sendInput("\x1b");
	assert.equal((await approve).action, "deny");
	assert.equal(requests.length, 2);
	assert.equal(a.agentsPanel!.activity(second.alias).filter((s) => s.includes("LATE_A_ONLY")).length, 1);
	await controller.submit("/new");
	await controller.stop();
	assert.ok(stops.includes(first.alias));
});

test("Bash hands off one live process, preserving PID, output and a single receipt", async (t) => {
	const fx = makeFixture(t);
	const receipts: Record<string, unknown>[] = [];
	const host = await createRuntimeHost({
		...fx.hostOptions,
		productTools: true,
		includeSubagents: false,
		includeWebResearch: false,
		backgroundFeatureOptions: { sendMessage: (_text, details) => receipts.push(details) },
	});
	t.after(() => host.dispose());
	const run = host.runtime.executeTool;
	const manager = backgroundManagerOf(host);
	const quick = await run("bash", { command: "echo quick" });
	assert.equal((quick.details as { exitCode: number }).exitCode, 0, JSON.stringify(quick));
	assert.equal(manager.list().length, 0);
	const long = process.env.PHYSGO_TEST_HANDOFF_124 === "1";
	const pids: number[] = [];
	const start = Date.now();
	const task = await run(
		"bash",
		{
			command: "echo $$ >> launches; echo before-$$; sleep " + (long ? 124 : 3) + "; echo after-$$",
			...(long ? { foreground: true } : {}),
		},
		{ onPid: (pid) => pids.push(pid) },
	);
	const elapsed = Date.now() - start;
	const info = JSON.parse(JSON.stringify(task.details));
	assert.equal(info.status, "running", JSON.stringify(task));
	assert.equal(info.detached, false);
	assert.ok(elapsed >= (long ? 119900 : 900) && elapsed < (long ? 124000 : 3000), String(elapsed));
	assert.deepEqual(pids, [info.pid]);
	assert.match(info.output, /before-/);
	const status = await run("background", { action: "status", id: info.jobId });
	assert.match(JSON.stringify(status), /before-/);
	assert.equal(manager.get(info.jobId)?.pid, pids[0]);
	assert.equal(manager.get(info.jobId)?.ownerSessionId, host.runtime.session.id);
	assert.equal(manager.get(info.jobId)?.status, "running");
	const other = await run("bash", { command: "echo meanwhile" });
	assert.match(JSON.stringify(other), /meanwhile/);
	await waitFor("receipt", () => receipts.length > 0, 8000);
	const pid = readFileSync(join(fx.cwd, "launches"), "utf8").trim();
	assert.match(pid, /^\d+$/);
	const job = manager.get(info.jobId);
	assert.equal(job?.status, "exited");
	assert.ok(job.endedAt! - job.startedAt >= (long ? 123900 : 2900));
	assert.equal(job?.exitCode, 0);
	assert.equal(readFileSync(job!.logPath!, "utf8"), "before-" + pid + "\nafter-" + pid + "\n");
	assert.deepEqual(
		receipts.map((r) => r.jobId),
		[info.jobId],
	);
	t.diagnostic(JSON.stringify({ elapsed, pids, launches: 1, exit: job.exitCode, receipts: receipts.length }));
});

test("Bash handoff preserves hard deadlines, cancellation, explicit foreground and one-shot JSON receipts", async (t) => {
	const { drainBashJobs, serializePrintEvent } = await import("../src/startup.ts");
	const fx = makeFixture(t);
	const host = await createRuntimeHost({
		...fx.hostOptions,
		productTools: true,
		includeSubagents: false,
		includeWebResearch: false,
	});
	t.after(() => host.dispose());
	const run = host.runtime.executeTool;
	const manager = backgroundManagerOf(host);
	const fg = await run("bash", { command: "sleep 1.1; echo finite", foreground: true });
	assert.equal((fg.details as { output: string }).output, "finite\n");
	const timed = await run("bash", { command: "echo bounded; sleep 6", timeout: 0.15 });
	assert.equal((timed.details as { stopReason: string }).stopReason, "timeout");
	assert.equal(manager.list().length, 0);
	const jobs = await Promise.all([
		run("bash", { command: "echo A; sleep 6", timeout: 1.65 }),
		run("bash", { command: "echo B; sleep 6" }, { timeoutMs: 1800 }),
		run("bash", { command: "echo C; sleep 6" }),
	]);
	const ids = jobs.map((j) => (j.details as { jobId: string }).jobId);
	assert.equal(new Set(ids).size, 3, JSON.stringify(jobs));
	const kill = await run("background", { action: "kill", id: ids[2] });
	assert.notEqual(kill.isError, true, JSON.stringify(kill));
	const lines: string[] = [];
	await drainBashJobs(host, (event) => lines.push(serializePrintEvent(event)));
	assert.deepEqual(lines.map((line) => JSON.parse(line).jobId).sort(), ids.slice().sort());
	assert.deepEqual(
		ids.map((id) => manager.get(id)?.stopReason),
		["timeout", "timeout", "user-stop"],
	);
	assert.equal(manager.runningJobs().length, 0);
});

test("Bash stays synchronous when background is excluded", async (t) => {
	const fx = makeFixture(t);
	const host = await createRuntimeHost({
		...fx.hostOptions,
		productTools: true,
		includeSubagents: false,
		includeWebResearch: false,
		toolFilter: { excludeTools: ["background"] },
	});
	t.after(() => host.dispose());
	assert.ok(!host.runtime.activeToolNames.includes("background"));
	const result = await host.runtime.executeTool("bash", { command: "sleep 1.15; echo synchronous" });
	assert.equal((result.details as { output: string }).output, "synchronous\n");
	assert.equal(backgroundManagerOf(host).list().length, 0);
});

test("TUI shows a promoted Bash task and one completion", async (t) => {
	const fx = makeFixture(t);
	const { controller, terminal } = await createProductController(fx, t, {
		hostOverrides: { probeSandbox: undefined },
	});
	const task = await controller.runtime.executeTool("bash", { command: "echo start; sleep 2; echo end" });
	const jobId = (task.details as { jobId: string }).jobId;
	assert.equal(jobId, "job1", JSON.stringify(task));
	const frame = async () => {
		await delay(110);
		return (await terminal.flushAndGetViewport()).join("\n");
	};
	assert.match(await frame(), /running job1/);
	await waitFor("TUI receipt", async () => (await frame()).includes("Background job job1 exited"));
	const screen = await frame();
	assert.doesNotMatch(screen, /running job1/);
	assert.equal(screen.match(/Background job job1 exited/g)?.length, 1);
});

test("JSON print drains a model-issued Bash handoff before disposal without waking the model", async (t) => {
	const { runManagedPrint } = await import("../src/startup.ts");
	const fx = makeFixture(t);
	const { modelRuntime, model } = await createFauxModel(fx, [
		fauxAssistantMessage(
			[fauxToolCall("bash", { command: "echo phase1; sleep 2; echo phase2 > done" }, { id: "bash-print" })],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("working in background"),
	]);
	let kernel!: AgentSession;
	const host = await createRuntimeHost({
		...fx.hostOptions,
		productTools: true,
		includeSubagents: false,
		includeWebResearch: false,
		session: { modelRuntime, model, thinkingLevel: "off", tools: ["bash", "background"] },
		onSessionReady: (s) => {
			kernel = s;
		},
	});
	t.after(() => host.dispose());
	const output: string[] = [];
	const stdout = t.mock.method(process.stdout, "write", (chunk: string, cb?: () => void) => {
		output.push(String(chunk));
		cb?.();
		return true;
	});
	let code: number;
	try {
		code = await runManagedPrint(host, kernel, () => host.dispose(), {
			mode: "json",
			messages: [],
			initialMessage: "run experiment",
		});
	} finally {
		stdout.mock.restore();
	}
	assert.equal(code, 0);
	const events = output
		.join("")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	const tool = events.find((e) => e.type === "tool_execution_end" && e.toolName === "bash");
	assert.equal(tool?.result?.details?.status, "running", JSON.stringify(tool ?? events.map((e) => e.type)));
	assert.equal(events.filter((e) => e.type === "background_job").length, 1);
	assert.equal(events.at(-1).jobId, tool.result.details.jobId);
	assert.equal(events.at(-1).exitCode, 0);
	assert.equal(readFileSync(join(fx.cwd, "done"), "utf8"), "phase2\n");
});

test("Direct Bash respects a separate background denial and internal synchronous consumers", async (t) => {
	const fx = makeFixture(t);
	const seen: string[] = [];
	const host = await createRuntimeHost({
		...fx.hostOptions,
		productTools: true,
		includeSubagents: false,
		includeWebResearch: false,
		permissionPort: {
			decide(request) {
				seen.push(request.toolName);
				return request.toolName === "background"
					? { action: "deny", reason: "disabled for fixture" }
					: { action: "allow", reason: "fixture sandbox" };
			},
		},
	});
	t.after(() => host.dispose());
	assert.ok(host.runtime.activeToolNames.includes("background"));
	for (const requireCompletion of [false, true]) {
		const result = await host.runtime.executeTool(
			"bash",
			{ command: "sleep 1.1; echo synchronous" },
			{ requireCompletion },
		);
		assert.equal((result.details as { output: string }).output, "synchronous\n", JSON.stringify(result));
	}
	assert.deepEqual(seen, ["bash", "background", "bash"]);
	assert.equal(backgroundManagerOf(host).list().length, 0);
});

test("Direct Bash retains large logs once, isolates ownership and honours host cancellation after handoff", async (t) => {
	const fx = makeFixture(t);
	const host = await createRuntimeHost({
		...fx.hostOptions,
		productTools: true,
		includeSubagents: false,
		includeWebResearch: false,
	});
	t.after(() => host.dispose());
	const manager = backgroundManagerOf(host);
	const abort = new AbortController();
	const [big, stopped] = await Promise.all([
		host.runtime.executeTool("bash", { command: "printf 'head\\n'; printf '%020000d' 0; sleep 1.7; echo tail" }),
		host.runtime.executeTool(
			"bash",
			{ command: "echo started; sleep 10; touch unexpected" },
			{ signal: abort.signal },
		),
	]);
	const id = (big.details as { jobId: string }).jobId;
	const cancelId = (stopped.details as { jobId: string }).jobId;
	assert.match(manager.kill(id, "other-session"), /No background job/);
	assert.equal(manager.get(id)?.status, "running");
	abort.abort();
	await waitFor("abort", () => manager.get(cancelId)?.stopReason === "aborted");
	await waitFor("log", () => manager.get(id)?.status === "exited");
	const job = manager.get(id)!;
	const log = readFileSync(job.logPath!, "utf8");
	assert.equal(log, "head\n" + "0".repeat(20000) + "tail\n");
	assert.equal(readFileSync(job.fullOutputPath!, "utf8"), log);
	assert.equal(existsSync(join(fx.cwd, "unexpected")), false);
});

test("A11 scientific Bash uses one filtered environment for foreground, concurrent jobs and handoff", async (t) => {
	const fx = makeFixture(t);
	const site = join(fx.root, "selected packages");
	const prefix = join(fx.root, "venv");
	mkdirSync(site);
	mkdirSync(join(prefix, "bin"), { recursive: true });
	writeFileSync(join(site, "sample_physics.py"), "value = 42\n");
	writeFileSync(join(prefix, "bin", "selected"), "#!/bin/sh\necho selected\n", { mode: 0o755 });
	const host = await createRuntimeHost({
		...fx.hostOptions,
		env: {
			...fx.hostOptions.env,
			VIRTUAL_ENV: prefix,
			CONDA_PREFIX: fx.agentDir,
			PYTHONPATH: [".", "", "/proc", fx.cwd, site, site, fx.agentDir].join(":"),
			OMP_NUM_THREADS: "2",
			MKL_NUM_THREADS: "1",
			OPENBLAS_NUM_THREADS: "3",
			NUMEXPR_NUM_THREADS: "-5",
			MPLBACKEND: "Agg",
			PYTHONNOUSERSITE: "1",
			LD_PRELOAD: "forbidden",
			BASH_ENV: "forbidden",
			API_KEY: "forbidden",
		},
		productTools: true,
		includeSubagents: false,
		includeWebResearch: false,
	});
	t.after(() => host.dispose());
	const command = [
		"set -e",
		"selected",
		'touch "$TMPDIR/probe"',
		'python3 -c \'import os, sample_physics; print(sample_physics.value, os.getenv("PYTHONPATH"), os.getenv("VIRTUAL_ENV"))\'',
		'echo "$OMP_NUM_THREADS $MKL_NUM_THREADS $OPENBLAS_NUM_THREADS $MPLBACKEND $PYTHONNOUSERSITE"',
		'test -z "$CONDA_PREFIX$LD_PRELOAD$BASH_ENV$API_KEY$NUMEXPR_NUM_THREADS"',
	].join("\n");
	const expected = "selected\n42 " + site + " " + prefix + "\n2 1 3 Agg 1\n";
	const foreground = await host.runtime.executeTool("bash", { command, foreground: true });
	assert.equal(foreground.content[0].text, "exit=0\n" + expected);
	const manager = backgroundManagerOf(host);
	const start = await host.runtime.executeTool("background", {
		action: "run",
		command: command + "\necho convergence=failed",
	});
	const first = (start.details as { jobId: string }).jobId;
	const transfer = await host.runtime.executeTool("bash", {
		command: "echo once >> launches; sleep 1.1\n" + command + "\nexit 7",
	});
	const second = (transfer.details as { jobId: string }).jobId;
	for (const id of [first, second]) {
		assert.ok(id);
		await waitFor("job completion", () => manager.get(id)?.endedAt);
		const status = await host.runtime.executeTool("background", { action: "status", id });
		assert.ok(status.content[0].text?.includes(expected.trimEnd()), JSON.stringify(status));
		assert.equal((status.details as { exitCode: number }).exitCode, id === first ? 0 : 7);
		assert.equal(
			(status.details as { outcome: string }).outcome,
			id === first ? "scientific-warning" : "command-nonzero",
		);
	}
	assert.equal(readFileSync(join(fx.cwd, "launches"), "utf8"), "once\n");
});

for (const mode of ["json", "text"] as const)
	test("print dependency waits without polling, delivers once and feeds a second tool " + mode, async (t) => {
		const { runManagedPrint } = await import("../src/startup.ts");
		const fx = makeFixture(t);
		const { modelRuntime, model } = await createFauxModel(fx, [
			fauxAssistantMessage(
				[
					fauxToolCall(
						"background",
						{ action: "run", command: "sleep 0.3; echo RESULT_$((6*7))" },
						{ id: "launch" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxToolCall("background", { action: "wait", id: "job1" }, { id: "dependency" })], {
				stopReason: "toolUse",
			}),
			(ctx) => {
				const results = ctx.messages.filter((m) => m.role === "toolResult" && m.toolCallId === "dependency");
				const ok = results.length === 1 && JSON.stringify(results[0].content).includes("RESULT_42");
				return fauxAssistantMessage(
					[
						fauxToolCall(
							"bash",
							{ command: ok ? "echo 42 > consumed" : "echo missing > consumed" },
							{ id: "use" },
						),
					],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("delivered"),
		]);
		let kernel!: AgentSession;
		const host = await createRuntimeHost({
			...fx.hostOptions,
			productTools: true,
			includeWebResearch: false,
			includeSubagents: false,
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["bash", "background"] },
			onSessionReady: (s) => {
				kernel = s;
			},
		});
		t.after(() => host.dispose());
		let requests = 0;
		kernel.subscribe((event) => {
			if (event.type === "turn_start") requests++;
		});
		const out: string[] = [];
		const stdout = t.mock.method(process.stdout, "write", (s: string, cb?: () => void) => {
			out.push(String(s));
			cb?.();
			return true;
		});
		try {
			assert.equal(
				await runManagedPrint(host, kernel, () => host.dispose(), {
					mode,
					messages: [],
					initialMessage: "compute",
				}),
				0,
			);
		} finally {
			stdout.mock.restore();
		}
		assert.equal(readFileSync(join(fx.cwd, "consumed"), "utf8").trim(), "42");
		assert.equal(requests, 4);
		if (mode === "json")
			assert.equal(
				out
					.join("")
					.trim()
					.split("\n")
					.map((l) => JSON.parse(l))
					.filter((e) => e.type === "background_job").length,
				1,
			);
	});

test("overlapped work receives one passive observation on the existing model request", async (t) => {
	const fx = makeFixture(t);
	let observed = "";
	const { modelRuntime, model } = await createFauxModel(fx, [
		fauxAssistantMessage(
			[fauxToolCall("background", { action: "run", command: "sleep .1; echo PASSIVE_$((6*7))" }, { id: "launch" })],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage([fauxToolCall("bash", { command: "sleep .5; echo independent" }, { id: "other" })], {
			stopReason: "toolUse",
		}),
		(ctx) => {
			observed = JSON.stringify(ctx.messages);
			return fauxAssistantMessage("done");
		},
	]);
	const host = await createRuntimeHost({
		...fx.hostOptions,
		productTools: true,
		includeWebResearch: false,
		includeSubagents: false,
		session: { modelRuntime, model, thinkingLevel: "off", tools: ["bash", "background"] },
	});
	t.after(() => host.dispose());
	await host.runtime.session.prompt("compute", { origin: "system" });
	assert.equal(observed.split("PASSIVE_42").length - 1, 1, observed.slice(-1200));
});
test("steering leaves the running job intact and breaks a dependency wait", async (t) => {
	const fx = makeFixture(t);
	let observed = "";
	const { modelRuntime, model } = await createFauxModel(fx, [
		fauxAssistantMessage(
			[fauxToolCall("background", { action: "run", command: "echo started; sleep 8" }, { id: "launch" })],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage([fauxToolCall("background", { action: "wait", id: "job1" }, { id: "waiting" })], {
			stopReason: "toolUse",
		}),
		(ctx) => {
			observed = JSON.stringify(ctx.messages);
			return fauxAssistantMessage("redirected");
		},
	]);
	let kernel!: AgentSession;
	const host = await createRuntimeHost({
		...fx.hostOptions,
		productTools: true,
		includeWebResearch: false,
		includeSubagents: false,
		session: { modelRuntime, model, thinkingLevel: "off", tools: ["bash", "background"] },
		onSessionReady: (s) => {
			kernel = s;
		},
	});
	t.after(() => host.dispose());
	let waiting = false;
	kernel.subscribe((event) => {
		if (event.type === "tool_execution_start" && event.toolCallId === "waiting") waiting = true;
	});
	const active = host.runtime.session.prompt("compute", { origin: "direct-human" });
	await waitFor("wait tool", () => waiting);
	await delay(70);
	assert.equal(await host.runtime.trySteer("CHANGE_DIRECTION", new AbortController().signal), true);
	await active;
	assert.match(observed, /CHANGE_DIRECTION/);
	assert.match(observed, /Wait interrupted/);
	assert.equal(backgroundManagerOf(host).get("job1")?.status, "running");
});
test("C2 synthetic status loop, command chain and partial recovery", async (t) => {
	const fx = makeFixture(t);
	const host = await createRuntimeHost({
		...fx.hostOptions,
		productTools: true,
		includeSubagents: false,
		includeWebResearch: false,
	});
	t.after(() => host.dispose());
	const manager = backgroundManagerOf(host);
	const bg = (input: unknown) => host.runtime.executeTool("background", input);
	const chain = { name: "trial", command: "python3 -c 'assert False'; echo end" };
	const advisory = await host.runtime.executeTool("bash", chain);
	assert.match(JSON.stringify(advisory), /earlier step failure/);
	assert.equal((advisory.details as { exitCode: number }).exitCode, 0);
	const strict = await host.runtime.executeTool("bash", { ...chain, strict: true });
	assert.equal((strict.details as { outcome: string }).outcome, "command-nonzero");
	const params = { action: "run", command: "echo cached > checkpoint; echo phase; sleep .6; echo finished" };
	const { jobId: id } = (await bg(params)).details as { jobId: string };
	await waitFor("phase", () => manager.get(id)?.output.includes("phase"));
	assert.equal(((await bg(params)).details as { reused: boolean }).reused, true);
	let unchanged = 0,
		cursor: string | undefined;
	for (let i = 0; i < 9; i++) {
		const r = await bg({ action: "status", brief: true, id, cursor });
		assert.equal((r.details as { status: string }).status, "running");
		cursor = (r.details as { cursor: string }).cursor;
		if (JSON.stringify(r.content).includes("unchanged")) unchanged++;
	}
	assert.equal(unchanged, 8);
	const waited = await bg({ action: "wait", id });
	assert.match(JSON.stringify(waited.content), /finished/);
	const final = await bg({ action: "status", id });
	assert.match(JSON.stringify(final.content), /finished/);
	assert.match(JSON.stringify((await bg({ action: "log", id })).content), /phase/);
	const timeout = (await bg({ action: "run", command: "echo stage2; (sleep 1; touch leaked) & wait", timeout: 0.2 }))
		.details as { jobId: string };
	const receipt = await bg({ action: "wait", id: timeout.jobId });
	assert.match(JSON.stringify(receipt), /timeout/);
	assert.match(JSON.stringify((await bg({ action: "log", id: timeout.jobId })).content), /stage2/);
	const repair = await host.runtime.executeTool("bash", { command: "cat checkpoint > recovered" });
	assert.equal((repair.details as { exitCode: number }).exitCode, 0);
	assert.equal(readFileSync(join(fx.cwd, "recovered"), "utf8"), "cached\n");
	const killed = (await bg({ action: "run", command: "echo alive; sleep 2; touch leaked" })).details as {
		jobId: string;
	};
	await waitFor("started", () => manager.get(killed.jobId)?.output.includes("alive"));
	await bg({ action: "kill", id: killed.jobId });
	await bg({ action: "wait", id: killed.jobId });
	assert.equal(manager.get(killed.jobId)?.status, "killed");
	const pid = manager.get(killed.jobId)?.pid;
	assert.ok(pid);
	assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
	await delay(900);
	assert.equal(existsSync(join(fx.cwd, "leaked")), false);
});

test("history projection keeps image evidence, raw records and paired calls intact", async (t) => {
	const fx = makeFixture(t);
	let kernel!: AgentSession;
	const host = await createRuntimeHost({
		...fx.hostOptions,
		productTools: true,
		includeSubagents: false,
		includeWebResearch: false,
		onSessionReady: (s) => {
			kernel = s;
		},
	});
	t.after(() => host.dispose());
	const img = { type: "image" as const, data: "eA==", mimeType: "image/png" };
	const first = fauxAssistantMessage([fauxToolCall("read", { path: "a.png" }, { id: "a" })], {
		stopReason: "toolUse",
	});
	const second = fauxAssistantMessage([fauxToolCall("read", { path: "b.png" }, { id: "b" })], {
		stopReason: "toolUse",
	});
	const result = (toolCallId: string) => ({
		role: "toolResult" as const,
		toolCallId,
		toolName: "read",
		content: [img],
		isError: false,
		timestamp: 1,
	});
	const raw = [{ role: "user" as const, content: [img], timestamp: 0 }, first, result("a"), second, result("b")];
	const before = JSON.stringify(raw);
	const projected = await kernel.agent.transformContext!(raw);
	assert.equal(JSON.stringify(raw), before);
	assert.deepEqual(
		projected.map((m) => m.role),
		raw.map((m) => m.role),
	);
	assert.deepEqual(projected[0], raw[0]);
	assert.deepEqual(projected[1], first);
	assert.match(JSON.stringify(projected[2]), /Identical image retained at tool call b/);
	assert.deepEqual(projected[3], second);
	assert.deepEqual(projected[4], raw[4]);
});

for (const [mode, late, malformed] of [
	["json", true, false],
	["text", false, false],
	["interactive", true, true],
] as const) {
	test("receipt timing " + mode + " late=" + late, async (t) => {
		const fx = makeFixture(t);
		const { runManagedPrint } = await import("../src/startup.ts");
		const calls: [string, Parameters<typeof fauxToolCall>[1]][] = [];
		const busy = () => {
			if (late) calls.push(["bash", { command: "sleep .35; echo independent", foreground: true }]);
		};
		calls.push(["background", { action: "run", command: "sleep .12; echo JVAL_$((17*11))" }]);
		busy();
		calls.push(
			["background", { action: "wait", id: "job1" }],
			["background", { action: "wait", id: "job1" }],
			["subagent", { role: "worker", task: "independent", task_mode: "evidence", context_mode: "clean" }],
		);
		busy();
		calls.push(
			["list_agents", { aliases: ["worker-1"] }],
			["list_agents", { aliases: ["worker-1"] }],
			["bash", { command: "echo end" }],
		);
		const fresh: string[] = [];
		const payloads: string[] = [];
		const { modelRuntime, model } = await createFauxModel(
			fx,
			Array.from({ length: calls.length + 1 }, (_, i) => (ctx) => {
				const last = ctx.messages.filter((m) => m.role === "toolResult").at(-1);
				fresh.push(JSON.stringify(last?.content ?? []));
				payloads.push(JSON.stringify(ctx.messages));
				const next = calls[i];
				return next
					? fauxAssistantMessage([fauxToolCall(next[0], next[1], { id: "test" + i })], { stopReason: "toolUse" })
					: fauxAssistantMessage("done");
			}),
		);
		let kernel!: AgentSession;
		let emit = (e: SubagentHostEvent) => {
			void e;
		};
		const host = await createRuntimeHost({
			...fx.hostOptions,
			productTools: true,
			includeWebResearch: false,
			session: {
				modelRuntime,
				model,
				thinkingLevel: "off",
				tools: ["bash", "background", "subagent", "list_agents"],
			},
			onSessionReady: (s) => {
				kernel = s;
			},
			subagentsFeatureOptions: { config: defaultConfig() },
			subagentHost: {
				onEvent(fn) {
					emit = fn;
					return () => {};
				},
				async spawn(req) {
					const summary = malformed
						? "bad envelope CVAL_247"
						: JSON.stringify({
								physgo_return: {
									status: "completed",
									task_mode: "evidence",
									verdict: "pass",
									summary: "CVAL_247",
									evidence: ["source:1 measured 247"],
									discrepancies: [],
								},
							});
					const event: SubagentHostEvent = {
						type: "status",
						alias: req.alias,
						status: "idle",
						terminal: "completed",
						summary,
						outcome: { hostStatus: "completed", verdict: malformed ? "unverified" : "pass", summary: "CVAL_247" },
					};
					setTimeout(() => {
						emit(event);
						emit(event);
					}, 100);
					return { alias: req.alias, async send() {}, async stop() {} };
				},
			},
		});
		t.after(() => host.dispose());
		if (mode === "interactive") await host.runtime.session.prompt("compute", { origin: "direct-human" });
		else {
			const stdout = t.mock.method(process.stdout, "write", (_s: string, cb?: () => void) => {
				cb?.();
				return true;
			});
			try {
				assert.equal(
					await runManagedPrint(host, kernel, () => host.dispose(), {
						mode,
						messages: [],
						initialMessage: "compute",
					}),
					0,
				);
			} finally {
				stdout.mock.restore();
			}
		}
		const count = (marker: string) => fresh.join("").split(marker).length - 1;
		t.diagnostic(JSON.stringify({ mode, requests: fresh.length, job: count("JVAL_187"), child: count("CVAL_247") }));
		assert.equal(fresh.length, calls.length + 1);
		for (const marker of ["JVAL_187", "CVAL_247"]) assert.equal(count(marker), 1, JSON.stringify(fresh).slice(-3200));
		assert.ok(count("alreadyDelivered") >= 2);
		for (const marker of ["JVAL_187", "CVAL_247"]) {
			assert.equal(
				payloads.at(-1)!.split(marker).length - 1,
				1,
				marker +
					" " +
					payloads
						.at(-1)!
						.split(marker)
						.map((s) => s.slice(-80))
						.join(" | "),
			);
			for (const body of payloads) assert.ok(body.split(marker).length <= 2);
		}
	});
}
test("soft timeout only bounds waiting, preserving completed and pending ids", async (t) => {
	const fx = makeFixture(t);
	const host = await createRuntimeHost({
		...fx.hostOptions,
		productTools: true,
		includeWebResearch: false,
		includeSubagents: false,
	});
	t.after(() => host.dispose());
	const bg = (args: unknown) => host.runtime.executeTool("background", args);
	await bg({ action: "run", command: "echo done" });
	await bg({ action: "run", command: "echo once >> launches; sleep .55; echo saved > product" });
	await waitFor("first", () => backgroundManagerOf(host).get("job1")?.endedAt);
	const ids = ["job1", "job2"];
	const pending = await bg({ action: "wait", ids, timeout: 0.04 });
	for (const timeout of [20, 30, 60, 120, 600]) {
		const complete = await bg({ action: "wait", id: "job1", timeout });
		assert.equal((complete.details as { reason: string }).reason, "ready");
	}
	for (const timeout of [0, -1, "30", Number.POSITIVE_INFINITY])
		assert.equal((await bg({ action: "wait", id: "job1", timeout })).isError, true);
	assert.equal((await bg({ action: "status", id: "job1", ids })).isError, true);
	assert.equal((pending.details as { reason: string }).reason, "timeout", JSON.stringify(pending));
	assert.match(JSON.stringify(pending.content), /job2 running/);
	assert.match(JSON.stringify(pending.content), /job1 exited/);
	const batch = await bg({ action: "status", ids });
	assert.notEqual(batch.isError, true);
	assert.match(JSON.stringify(batch.content), /job2/);
	assert.equal(((await bg({ action: "wait", ids, timeout: 600 })).details as { reason: string }).reason, "ready");
	assert.equal(readFileSync(join(fx.cwd, "product"), "utf8"), "saved\n");
	assert.equal(readFileSync(join(fx.cwd, "launches"), "utf8"), "once\n");
});

async function syntheticPage(seed: number, marks: readonly string[] = []) {
	const { crc32, deflateSync } = await import("node:zlib");
	const uint = (n: number) => {
		const b = Buffer.alloc(4);
		b.writeUInt32BE(n);
		return b;
	};
	const chunk = (name: string, data: Buffer) => {
		const body = Buffer.concat([Buffer.from(name), data]);
		return Buffer.concat([uint(data.length), body, uint(crc32(body))]);
	};
	const frame = Buffer.alloc(257 * 256);
	let state = seed;
	for (let i = 0; i < frame.length; i++) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		if (i % 257 !== 0) frame[i] = state >>> 24;
	}
	for (const [y, line] of marks.entries())
		for (const [x, pixel] of [...line].entries()) frame[(y + 4) * 257 + 5 + x] = pixel === "#" ? 0 : 255;
	return Buffer.concat([
		Buffer.from("89504e470d0a1a0a", "hex"),
		chunk("IHDR", Buffer.concat([uint(256), uint(256), Buffer.from([8, 0, 0, 0, 0])])),
		chunk("IDAT", deflateSync(frame)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}
test("old evidence stays recoverable across projections and file changes", async (t) => {
	const fx = makeFixture(t);
	const png = await syntheticPage(42);
	const log =
		"temperature=2 K\n" + "step unchanged\n".repeat(240) + "RETRACTED: counterexample\npending: verify sign\n";
	const file = join(fx.hostOptions.cwd, "page.png");
	writeFileSync(file, png);
	writeFileSync(join(fx.hostOptions.cwd, "trace.log"), log);
	const command = (name: string, p: Parameters<typeof fauxToolCall>[1], id: string) =>
		fauxAssistantMessage([fauxToolCall(name, p, { id })], { stopReason: "toolUse" });
	const { modelRuntime, model } = await createFauxModel(
		fx,
		[
			command("read", { path: "page.png" }, "pic"),
			command("read", { path: "trace.log" }, "log"),
			command("write", { path: "note.txt", content: "provisional comparison" }, "save"),
			command("bash", { command: "echo independent" }, "test"),
			command("bash", { command: "echo verified" }, "check"),
			fauxAssistantMessage("done"),
		],
		true,
	);
	let kernel!: AgentSession;
	const host = await createRuntimeHost({
		...fx.hostOptions,
		productTools: true,
		includeSubagents: false,
		includeWebResearch: false,
		session: { modelRuntime, model, thinkingLevel: "off", tools: ["read", "write", "bash"] },
		onSessionReady: (s) => {
			kernel = s;
		},
	});
	t.after(() => host.dispose());
	await host.runtime.session.prompt("Keep units in K", { origin: "direct-human" });
	const raw = kernel.messages;
	const before = JSON.stringify(raw);
	const measure = (list: typeof raw) => {
		const body = JSON.stringify(list);
		return [
			Buffer.byteLength(body),
			body.split(png.toString("base64")).length - 1,
			body.split("step unchanged").length - 1,
		];
	};
	const prior = raw.filter((m) => m.role === "toolResult");
	assert.equal(prior.length, 5);
	for (const m of prior) assert.ok(!m.isError, JSON.stringify(m.content).slice(0, 120));
	const project = kernel.agent.transformContext!;
	for (const [i, m] of prior.entries()) {
		const input = raw.slice(0, raw.indexOf(m) + 1);
		const out = await project(input);
		const base = measure(input),
			now = measure(out);
		t.diagnostic("bytes,image,log " + base.join(",") + " -> " + now.join(","));
		assert.deepEqual(
			out.map((x) => x.role),
			input.map((x) => x.role),
		);
		if (i < 2) assert.deepEqual(base, now);
		else {
			assert.equal(now[1], 0);
			assert.equal(now[2], 1);
			for (const word of [
				"page.png",
				"pic",
				"temperature=2 K",
				"RETRACTED: counterexample",
				"pending: verify sign",
				"x240",
				"Keep units in K",
			])
				assert.ok(JSON.stringify(out).includes(word), word);
			assert.deepEqual(await project(input), out);
		}
	}
	assert.equal(JSON.stringify(raw), before);
	const back = await host.runtime.executeTool("read", { path: file });
	assert.ok(JSON.stringify(back.content).includes(png.toString("base64")));
	writeFileSync(file, "changed");
	assert.equal(measure(await project(raw))[1], 1);
});

test("image comparisons retain selected pages and resolve reviewed images before any write", async (t) => {
	const { createServer } = await import("node:http");
	const fx = makeFixture(t);
	const legend = ["######  # #", "           ", "# # #   ## "];
	// E with superscript 2 and subscript i, and a deliberately incomplete first crop.
	const formula = [
		"     ###",
		"       #",
		"###  ###",
		"#    #  ",
		"###  ###",
		"#       ",
		"###  #  ",
		"        ",
		"     #  ",
		"     #  ",
	];
	const marks = [legend, formula, [...legend, ...formula], legend, formula.slice(0, 6), formula];
	const names = ["overview", "equation", "context", "key", "partial", "detail"].map((s) => s + ".png");
	const pixels = await Promise.all(
		marks.map(async (pattern, i) => {
			const png = await syntheticPage(i + 70, pattern);
			writeFileSync(join(fx.cwd, names[i]!), png);
			return png.toString("base64");
		}),
	);
	writeFileSync(join(fx.cwd, "body.txt"), "caption: compare line styles, indices and exponents");
	let focus = false;
	const seen: number[][] = [];
	let bytes = 0,
		imageBytes = 0;
	const server = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(Buffer.from(chunk));
		const body = Buffer.concat(chunks);
		const json = body.toString("utf8");
		const images = [...json.matchAll(/data:image\/png;base64,([a-zA-Z0-9+/=]+)/g)].map((m) => m[1]!);
		seen.push(images.map((data) => pixels.indexOf(data)));
		const n = seen.length;
		if (n <= 22) {
			bytes += body.length;
			imageBytes += images.reduce((sum, s) => sum + s.length, 0);
		}
		// Replay a measured sequence of page and region reads. Other
		// steps use the same local text fixture in both runs.
		const index = [7, 8, 9, 12, 14, 16].indexOf(n);
		const reviewed = focus ? (n === 12 ? [names[0], names[1]] : n === 14 ? [names[2]] : undefined) : undefined;
		const params =
			n === 18
				? { path: "report.txt", content: "cross-check complete" }
				: {
						path: n === 23 ? names[1] : (names[index] ?? "body.txt"),
						...(reviewed ? { reviewedImages: reviewed } : {}),
					};
		const stop = n === 22 || n >= 24;
		const delta = stop
			? { role: "assistant", content: "done" }
			: {
					role: "assistant",
					tool_calls: [
						{
							index: 0,
							id: "op" + n,
							type: "function",
							function: { name: n === 18 ? "write" : "read", arguments: JSON.stringify(params) },
						},
					],
				};
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		for (const [part, finish_reason] of [
			[delta, null],
			[{}, stop ? "stop" : "tool_calls"],
		])
			res.write(
				"data: " +
					JSON.stringify({
						id: "fixture",
						object: "chat.completion.chunk",
						model: "vision",
						choices: [{ index: 0, delta: part, finish_reason }],
					}) +
					"\n\n",
			);
		res.end("data: [DONE]\n\n");
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const modelsPath = join(fx.agentDir, "models.json"),
		authPath = join(fx.agentDir, "auth.json");
	writeFileSync(authPath, JSON.stringify({ fixture: { type: "api_key", key: "local-only" } }));
	writeFileSync(
		modelsPath,
		JSON.stringify({
			providers: {
				fixture: {
					api: "openai-completions",
					baseUrl: "http://127.0.0.1:" + address.port + "/v1",
					models: [
						{ id: "vision", name: "vision", input: ["text", "image"], contextWindow: 256000, maxTokens: 4096 },
					],
				},
			},
		}),
	);
	const modelRuntime = await ModelRuntime.create({ authPath, modelsPath, allowModelNetwork: false });
	await modelRuntime.refresh({ allowNetwork: false });
	const model = modelRuntime.getModel("fixture", "vision");
	assert.ok(model);
	let base = 0;
	for (focus of [false, true]) {
		seen.length = 0;
		bytes = 0;
		imageBytes = 0;
		let kernel!: AgentSession;
		const host = await createRuntimeHost({
			...fx.hostOptions,
			productTools: true,
			skillsEnabled: false,
			includeWebResearch: false,
			includeSubagents: false,
			session: { modelRuntime, model, thinkingLevel: "off", tools: ["read", "write"] },
			onSessionReady: (s) => {
				kernel = s;
			},
		});
		t.after(() => host.dispose());
		await host.runtime.session.prompt("Compare the caption and subscripts", { origin: "direct-human" });
		t.diagnostic(
			JSON.stringify({
				focus,
				requests: seen.length,
				images: seen.flat().length,
				imageBytes,
				bytes,
				series: seen.map((x) => x.length),
			}),
		);
		assert.match(host.runtime.systemPrompt, /quick paper reads/);
		assert.equal(seen.length, 22);
		assert.ok(!seen.flat().includes(-1), "every transmitted PNG must match an original");
		assert.deepEqual(seen[9], [0, 1, 2]);
		assert.deepEqual(seen.slice(18), [[], [], [], []]);
		if (!focus) {
			base = bytes;
			assert.equal(seen.flat().length, 42);
			continue;
		}
		assert.deepEqual(seen[12], [2, 3]);
		assert.deepEqual(seen[14], [3, 4]);
		assert.deepEqual(seen[16], [3, 4, 5]);
		assert.equal(seen.flat().length, 26);
		assert.ok(bytes < base);
		const raw = kernel.messages;
		const end = raw.findIndex((m) => m.role === "toolResult" && m.toolCallId === "op12");
		const batch = raw.slice(0, end + 1);
		const before = JSON.stringify(batch);
		const projected = JSON.stringify(await kernel.agent.transformContext!(batch));
		assert.ok(
			projected.includes("Prior image op7") && projected.includes("overview.png") && !projected.includes(pixels[0]!),
		);
		assert.equal(JSON.stringify(batch), before);
		const page = batch.find((m) => m.role === "toolResult" && m.toolCallId === "op7");
		const crop = batch.at(-1);
		assert.ok(page?.role === "toolResult" && crop?.role === "toolResult");
		const project = kernel.agent.transformContext!;
		const parallel = [
			fauxAssistantMessage(
				[
					fauxToolCall("read", { path: names[0]! }, { id: "op7" }),
					fauxToolCall("read", { path: names[3]!, reviewedImages: [names[0]!] }, { id: "op12" }),
				],
				{ stopReason: "toolUse" },
			),
			page,
			crop,
		];
		assert.ok(JSON.stringify(await project(parallel)).includes(pixels[0]!));
		const failed = [...batch.slice(0, -1), { ...crop, isError: true }];
		assert.ok(JSON.stringify(await project(failed)).includes(pixels[0]!));
		const text = await host.runtime.executeTool("read", { path: "body.txt", reviewedImages: [names[0]] });
		assert.ok(!JSON.stringify(text.details).includes("reviewedImages"));
		assert.equal(
			(await host.runtime.executeTool("read", { path: "body.txt", reviewedImages: [false] })).isError,
			true,
		);
		await host.runtime.session.prompt("Inspect the full equation page again", { origin: "direct-human" });
		assert.deepEqual(seen[23], [1]);
		writeFileSync(join(fx.cwd, names[0]!), "changed");
		assert.ok(JSON.stringify(await kernel.agent.transformContext!(batch)).includes(pixels[0]!));
	}
});
