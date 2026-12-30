import assert from "node:assert/strict";
import test from "node:test";
import type { FeatureContext, SessionBranchEntry, SessionPort, ToolRegistration } from "@physgo/contracts";
import {
	auditBase,
	BLOCKED_AFTER_CONSECUTIVE_ROUNDS,
	blockGoalSnapshot,
	cloneGoal,
	completeGoalSnapshot,
	createGoalFeature,
	createGoalSnapshot,
	DEFAULT_MAX_GOAL_ROUNDS,
	editGoalSnapshot,
	executeGoalTool,
	GOAL_GUIDANCE,
	GOAL_STATE_ENTRY,
	GOAL_TOOL_NAME,
	type GoalSnapshot,
	type GoalToolAuthority,
	type GoalToolState,
	goalToolValue,
	isGoalSnapshot,
	NO_GOAL_AUTHORITY,
	NO_PROGRESS_ROUND_LIMIT,
	normalizeAssistantBlocks,
	parseGoalCommand,
	pauseGoalSnapshot,
	reconstructGoal,
	renderGoalRoundPrompt,
	renderGoalStatus,
	resumeGoalSnapshot,
	saveGoalState,
	startGoalRoundSnapshot,
} from "../src/index.ts";

test("goal model: creation, strict validation, transitions, audit resets and round cap", () => {
	assert.equal(DEFAULT_MAX_GOAL_ROUNDS, 40);
	assert.equal(NO_PROGRESS_ROUND_LIMIT, 3);
	const goal = createGoalSnapshot("  finish tests  ", undefined, 1000, "goal-1");
	assert.deepEqual(goal, {
		id: "goal-1",
		revision: 1,
		objective: "finish tests",
		phase: "active",
		maxGoalRounds: DEFAULT_MAX_GOAL_ROUNDS,
		roundsStarted: 0,
		createdAt: 1000,
		updatedAt: 1000,
		blockedAuditStartRound: 0,
	});
	assert.equal(isGoalSnapshot(goal), true);
	const copy = cloneGoal(goal);
	copy.objective = "changed";
	assert.equal(goal.objective, "finish tests");
	assert.equal(isGoalSnapshot({ ...goal, revision: 0 }), false);
	assert.equal(isGoalSnapshot({ ...goal, phase: "bogus" }), false);
	assert.equal(isGoalSnapshot({ ...goal, blockedReason: { code: "Bad Code", message: "x" } }), false);
	assert.equal(isGoalSnapshot({ ...goal, blockedReason: { code: "model-reported", message: "" } }), false);
	assert.equal(isGoalSnapshot({ ...goal, blockedAuditStartRound: -1 }), false);
	assert.equal(isGoalSnapshot({ ...goal, pauseReason: "" }), false);
	assert.equal(isGoalSnapshot({ ...goal, pauseReason: "   " }), false);
	assert.equal(isGoalSnapshot({ ...goal, pauseReason: 12 }), false);
	assert.equal(isGoalSnapshot({ ...goal, pauseReason: "session-switch" }), true);

	assert.throws(() => createGoalSnapshot("  "), /GOAL_INVALID_OBJECTIVE/);
	assert.throws(() => createGoalSnapshot("x", 0), /GOAL_INVALID_MAX_ROUNDS/);
	assert.throws(() => createGoalSnapshot("x", 1.2), /GOAL_INVALID_MAX_ROUNDS/);

	let state = createGoalSnapshot("objective", 3, 100, "goal-a");
	state = startGoalRoundSnapshot(state, 110);
	state = startGoalRoundSnapshot(state, 120);
	assert.equal(state.roundsStarted, 2);
	assert.equal(state.revision, 1);
	const edited = editGoalSnapshot(state, { objective: "new objective" }, 130);
	assert.equal(edited.revision, 2);
	assert.equal(edited.blockedAuditStartRound, 2);
	assert.throws(() => editGoalSnapshot(state, {}, 130), /GOAL_INVALID_EDIT/);
	const capEdit = editGoalSnapshot(state, { maxGoalRounds: 5 }, 130);
	assert.equal(capEdit.maxGoalRounds, 5);
	assert.equal(capEdit.blockedAuditStartRound, 0);

	const paused = pauseGoalSnapshot(state, 140);
	assert.equal(paused.phase, "paused");
	assert.equal(paused.pauseReason, undefined);
	assert.throws(() => pauseGoalSnapshot(paused), /GOAL_INVALID_TRANSITION/);
	const pausedWithReason = pauseGoalSnapshot(state, 140, "budget-exhausted");
	assert.equal(pausedWithReason.phase, "paused");
	assert.equal(pausedWithReason.pauseReason, "budget-exhausted");
	assert.deepEqual(cloneGoal(pausedWithReason), pausedWithReason);
	const resumedWithReason = resumeGoalSnapshot(pausedWithReason, 145);
	assert.equal(resumedWithReason.pauseReason, undefined);
	assert.equal(editGoalSnapshot(pausedWithReason, { objective: "edited" }, 146).pauseReason, undefined);
	assert.equal(completeGoalSnapshot(pausedWithReason, 147).pauseReason, undefined);
	const resumed = resumeGoalSnapshot(paused, 150);
	assert.equal(resumed.phase, "active");
	assert.equal(resumed.revision, 3);
	const completed = {
		...state,
		phase: "complete" as const,
		revision: 2,
	};
	assert.throws(() => resumeGoalSnapshot(completed), /GOAL_INVALID_TRANSITION/);

	const blockedBase = createGoalSnapshot("blocked", 3, 160, "goal-b");
	const blocked = blockGoalSnapshot(blockedBase, { code: "model-reported", message: "reason" }, 161);
	const resumedFromBlocked = resumeGoalSnapshot(blocked, 170);
	assert.equal(resumedFromBlocked.phase, "active");
	assert.equal(resumedFromBlocked.blockedReason, undefined);
	assert.equal(resumedFromBlocked.blockedAuditStartRound, 0);
	assert.equal(auditBase(blocked), 0);

	const exhausted = startGoalRoundSnapshot(createGoalSnapshot("cap", 1, 1, "g-cap"), 2);
	assert.throws(() => startGoalRoundSnapshot(exhausted, 3), /GOAL_INVALID_TRANSITION/);
	assert.throws(() => resumeGoalSnapshot(exhausted), /GOAL_INVALID_TRANSITION/);

	let progressed = createGoalSnapshot("progressed", 5, 100, "g-progressed");
	progressed = startGoalRoundSnapshot(progressed, 110);
	progressed = startGoalRoundSnapshot(progressed, 120);
	const blockedAfterProgress = blockGoalSnapshot(progressed, { code: "model-reported", message: "stuck" }, 130);
	const resumedAfterProgress = resumeGoalSnapshot(blockedAfterProgress, 140);
	assert.equal(resumedAfterProgress.phase, "active");
	assert.equal(resumedAfterProgress.blockedAuditStartRound, 2);
});

test("goal branch reconstruction and command grammar", () => {
	const created = createGoalSnapshot("old", undefined, 1000, "g1");
	const branch: SessionBranchEntry[] = [
		{ id: "e1", parentId: null, type: "custom", customType: GOAL_STATE_ENTRY, data: { goal: created } },
		{ id: "e2", parentId: "e1", type: "message", message: { role: "assistant" } },
		{ id: "e3", parentId: "e2", type: "custom", customType: "other", data: { goal: { bogus: true } } },
	];
	assert.deepEqual(reconstructGoal(branch), created);
	assert.equal(
		reconstructGoal([
			{ id: "e4", parentId: null, type: "custom", customType: GOAL_STATE_ENTRY, data: { goal: null } },
		]),
		undefined,
	);
	assert.equal(
		reconstructGoal([
			{ id: "e5", parentId: null, type: "custom", customType: GOAL_STATE_ENTRY, data: { goal: { bad: true } } },
		]),
		undefined,
	);
	assert.equal(reconstructGoal(null), undefined);

	assert.deepEqual(parseGoalCommand(""), { kind: "show" });
	assert.deepEqual(parseGoalCommand("PAUSE"), { kind: "pause" });
	assert.deepEqual(parseGoalCommand("edit"), { kind: "invalid-edit" });
	assert.deepEqual(parseGoalCommand("edit new objective"), { kind: "edit", objective: "new objective" });
	assert.deepEqual(parseGoalCommand("pause after verification"), {
		kind: "create",
		objective: "pause after verification",
	});
});

test("goal prompt/status/assistant text helpers", () => {
	const goal = createGoalSnapshot("verify the paper", 7, 1000, "g");
	assert.deepEqual(goalToolValue(undefined, "disarmed"), { goal: null });
	assert.equal(goalToolValue(goal, "armed").goal?.id, "g");
	assert.match(renderGoalStatus("Goal", goal, "armed"), /Rounds: 0\/7/);
	assert.match(renderGoalStatus("Goal", goal, "armed"), /Remaining rounds: 7/);
	const pausedGoal = pauseGoalSnapshot(goal, 1001, "session-switch");
	assert.match(renderGoalStatus("Goal", pausedGoal, "disarmed"), /Pause reason: session-switch/);
	assert.match(renderGoalStatus("Goal", pausedGoal, "disarmed"), /Remaining rounds: 7/);
	assert.equal(goalToolValue(pausedGoal, "disarmed").goal?.pauseReason, "session-switch");
	assert.match(GOAL_GUIDANCE, /long-running multi-step objective/);
	assert.match(GOAL_GUIDANCE, /default automatic round budget is 40/);
	assert.match(GOAL_GUIDANCE, /budget-exhausted/);
	assert.match(renderGoalRoundPrompt(goal, 2), /Round: 2\/7/);
	const round = renderGoalRoundPrompt(goal, 2);
	assert.match(round, /Blocked audit/);
	assert.match(round, /Completion audit/);
	assert.match(round, /3 consecutive goal rounds/);
	assert.match(round, /human resume.*restarts/);
	assert.doesNotMatch(round, /must poll/);
	assert.match(round, /status.*decision/i);
	assert.match(round, /never.*resubmit/i);
	assert.equal(
		normalizeAssistantBlocks([
			{ type: "thinking", thinking: "secret" },
			{ type: "text", text: "  Hello   WORLD  " },
			{ type: "text", text: "Second" },
		]),
		"hello world second",
	);
	assert.equal(normalizeAssistantBlocks(null), "");
});

test("goal tool authority, CAS, persistence and blocked threshold", () => {
	const state: GoalToolState = { activation: "disarmed" };
	const persisted: Array<unknown> = [];
	const persist = (goal: unknown) => {
		persisted.push(goal);
	};
	const execute = (input: unknown, authority: GoalToolAuthority = { directHuman: true }) =>
		executeGoalTool({ state, input, authority, persist });

	assert.equal(state.activation, "disarmed");
	const unauth = execute({ action: "create", objective: "x" }, { directHuman: false });
	assert.equal(unauth.isError, true);
	assert.match(unauth.content[0]?.text ?? "", /GOAL_TOOL_AUTHORITY_REQUIRED/);
	assert.equal(persisted.length, 0);

	const created = execute({ action: "create", objective: "ship feature", max_goal_rounds: 4 });
	assert.equal(created.isError, undefined);
	const createdValue = (created.details as { value: { goal: { id: string; revision: number; phase: string } } }).value;
	assert.equal(createdValue.goal.phase, "active");
	assert.equal(state.activation, "armed");
	assert.equal(persisted.length, 1);
	const id = createdValue.goal.id;

	const stale = execute({ action: "edit", goal_id: id, revision: 99, objective: "new" });
	assert.equal(stale.isError, true);
	assert.match(stale.content[0]?.text ?? "", /GOAL_STALE_REVISION/);

	const edit = execute({ action: "edit", goal_id: id, revision: 1, objective: "new objective" });
	assert.equal(edit.isError, undefined);
	assert.equal(
		(edit.details as { value: { goal: { revision: number; objective: string } } }).value.goal.objective,
		"new objective",
	);

	const paused = execute({ action: "pause", goal_id: id, revision: 2 });
	assert.equal(paused.isError, undefined);
	const pausedResume = execute({ action: "resume", goal_id: id, revision: 3 });
	assert.equal(pausedResume.isError, true);
	assert.match(pausedResume.content[0]?.text ?? "", /GOAL_TOOL_RESUME_PAUSED/);
	// After a new session/reload an active goal is disarmed; direct human can re-arm via resume.
	state.goal = { ...state.goal!, phase: "active" };
	state.activation = "disarmed";
	const resumed = execute({ action: "resume", goal_id: id, revision: 3 });
	assert.equal(resumed.isError, undefined);
	assert.equal(state.activation, "armed");

	const complete = execute({ action: "complete", goal_id: id, revision: 4 }, { directHuman: false });
	assert.equal(complete.isError, true);
	const completed = execute({ action: "complete", goal_id: id, revision: 4 });
	assert.equal(completed.isError, undefined);
	const completedGoal = state.goal;
	assert.equal(completedGoal?.phase, "complete");
	assert.equal(completedGoal?.revision, 5);

	// Blocked requires a concrete reason; goal-round authority enforces the audit threshold.
	state.goal = createGoalSnapshot("block test", 5, 200, "gb");
	state.activation = "armed";
	const roundMarker = { goalId: "gb", revision: 1, round: 0 };
	const tooEarly = execute(
		{ action: "blocked", goal_id: "gb", revision: 1, blocked_reason: "stuck" },
		{ directHuman: false, goalRound: roundMarker },
	);
	assert.equal(tooEarly.isError, true);
	assert.match(tooEarly.content[0]?.text ?? "", /GOAL_TOOL_BLOCK_THRESHOLD/);
	const withRounds = { ...state.goal!, roundsStarted: BLOCKED_AFTER_CONSECUTIVE_ROUNDS };
	state.goal = withRounds;
	const blocked = execute(
		{ action: "blocked", goal_id: "gb", revision: 1, blocked_reason: "  stuck persistently  " },
		{ directHuman: false, goalRound: { goalId: "gb", revision: 1, round: BLOCKED_AFTER_CONSECUTIVE_ROUNDS } },
	);
	assert.equal(blocked.isError, undefined);
	assert.equal(state.goal?.phase, "blocked");
	assert.equal(state.goal?.blockedReason?.message, "stuck persistently");
});

test("goal tool persist failure rolls back state and unknown fields are rejected", () => {
	const state: GoalToolState = { activation: "disarmed" };
	const failingPersist = () => {
		throw new Error("disk full");
	};
	const failedCreate = executeGoalTool({
		state,
		input: { action: "create", objective: "should rollback" },
		authority: { directHuman: true },
		persist: failingPersist,
	});
	assert.equal(failedCreate.isError, true);
	assert.match(failedCreate.content[0]?.text ?? "", /GOAL_ERROR: disk full/);
	assert.equal(state.goal, undefined);
	assert.equal(state.activation, "disarmed");

	const existing = createGoalSnapshot("existing", 3, 1000, "g-existing");
	state.goal = existing;
	state.activation = "armed";
	const failedEdit = executeGoalTool({
		state,
		input: { action: "edit", goal_id: "g-existing", revision: 1, objective: "changed" },
		authority: { directHuman: true },
		persist: failingPersist,
	});
	assert.equal(failedEdit.isError, true);
	assert.equal(state.goal?.objective, "existing");
	assert.equal(state.goal?.revision, 1);
	assert.equal(state.activation, "armed");

	const unknown = executeGoalTool({
		state,
		input: { action: "read", bogus: true },
		authority: { directHuman: true },
	});
	assert.equal(unknown.isError, true);
	assert.match(unknown.content[0]?.text ?? "", /unknown field/);
});

test("goal tool authority, stale refs, already exists, completion replacement and blocked direct-human", () => {
	const state: GoalToolState = { activation: "disarmed" };
	const run = (input: unknown, authority: GoalToolAuthority = { directHuman: true }) =>
		executeGoalTool({ state, input, authority });

	const created = run({ action: "create", objective: "first" });
	assert.equal(created.isError, undefined);
	const id = state.goal!.id;
	assert.match(run({ action: "create", objective: "second" }).content[0]?.text ?? "", /GOAL_ALREADY_EXISTS/);
	assert.match(run({ action: "edit", objective: "x" }).content[0]?.text ?? "", /goal_id/);
	assert.match(run({ action: "pause", goal_id: id, revision: 99 }).content[0]?.text ?? "", /GOAL_STALE_REVISION/);
	assert.match(run({ action: "complete", goal_id: id, revision: 99 }).content[0]?.text ?? "", /GOAL_STALE_REVISION/);
	assert.match(
		run({ action: "blocked", goal_id: id, revision: 1, blocked_reason: "" }).content[0]?.text ?? "",
		/blocked_reason|GOAL_TOOL_INVALID_UPDATE/,
	);
	// Direct human may block without satisfying the goal-round audit threshold.
	const directBlocked = run({ action: "blocked", goal_id: id, revision: 1, blocked_reason: "human stop" });
	assert.equal(directBlocked.isError, undefined);
	assert.equal(state.goal?.phase, "blocked");
	assert.equal(state.goal?.blockedReason?.code, "model-reported");
	const resumed = run({ action: "resume", goal_id: id, revision: 2 });
	assert.equal(resumed.isError, undefined);
	assert.equal(state.goal?.phase, "active");
	assert.equal(state.activation, "armed");
	const completed = run({ action: "complete", goal_id: id, revision: 3 });
	assert.equal(completed.isError, undefined);
	assert.equal(state.goal?.phase, "complete");
	const replaced = run({ action: "create", objective: "replacement" });
	assert.equal(replaced.isError, undefined);
	assert.equal(state.goal?.objective, "replacement");
	assert.equal(state.goal?.revision, 1);
});

test("goal feature registers tool, persists custom entries and reloads from branch", async () => {
	const branch: SessionBranchEntry[] = [];
	const appended: Array<{ type: string; data?: unknown; id: string }> = [];
	const session: SessionPort = {
		id: "session-1",
		generation: 1,
		cwd: "/tmp/goal-workspace",
		getBranch: () => branch,
		appendCustomEntry(customType, data) {
			const id = `entry-${branch.length + 1}`;
			appended.push({ type: customType, data, id });
			branch.push({
				id,
				parentId: branch.at(-1)?.id ?? null,
				type: "custom",
				customType,
				...(data === undefined ? {} : { data }),
			});
			return id;
		},
		subscribe: () => () => {},
		prompt: async () => {},
		abort: async () => {},
	};
	const tools: ToolRegistration[] = [];
	const context = {
		session,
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
			request: async (request: { requestId: string }) => ({
				requestId: request.requestId,
				action: "cancel" as const,
			}),
		},
	} satisfies FeatureContext;

	let directHuman = true;
	const feature = createGoalFeature({ authority: () => ({ directHuman }) });
	feature.register(context);
	assert.equal(tools.length, 1);
	assert.equal(tools[0]?.name, GOAL_TOOL_NAME);
	const tool = tools[0]!;
	const executionContext = {
		toolCallId: "c1",
		sessionId: "session-1",
		cwd: "/tmp/goal-workspace",
		sandbox: {
			mode: "workspace-write" as const,
			workspace: "/tmp/goal-workspace",
			writableRoots: ["/tmp/goal-workspace"],
		},
	};
	const created = (await tool.execute(executionContext, { action: "create", objective: "persist me" })) as {
		isError?: boolean;
		details: { value: { goal: { id: string; revision: number } } };
	};
	assert.equal(created.isError, undefined);
	assert.equal(appended.length, 1);
	assert.equal(appended[0]?.type, GOAL_STATE_ENTRY);
	const saved = branch.at(-1);
	assert.equal(saved?.customType, GOAL_STATE_ENTRY);
	assert.equal(feature.getGoal()?.objective, "persist me");
	assert.equal(feature.getActivation(), "armed");

	// A fresh feature reconstructs from the same branch, disarmed.
	const reloaded = createGoalFeature({ authority: () => ({ directHuman }) });
	reloaded.register({
		...context,
		tools: {
			register: () => () => {},
			list: () => [],
		},
	});
	assert.equal(reloaded.getGoal()?.id, feature.getGoal()?.id);
	assert.equal(reloaded.getActivation(), "disarmed");

	// reload() reads a new branch snapshot and disarms activation.
	directHuman = true;
	await tool.execute(executionContext, { action: "complete", goal_id: created.details.value.goal.id, revision: 1 });
	assert.equal(feature.getActivation(), "disarmed");
	const second = await tool.execute(executionContext, { action: "create", objective: "second goal" });
	assert.equal((second as { isError?: boolean }).isError, undefined);
	assert.equal(feature.getActivation(), "armed");
	feature.reload();
	assert.equal(feature.getGoal()?.objective, "second goal");
	assert.equal(feature.getActivation(), "disarmed");
	feature.dispose?.();
	assert.equal(feature.getGoal(), undefined);

	// A null tombstone clears the goal.
	saveGoalState(session, undefined);
	const cleared = createGoalFeature();
	cleared.register({ ...context, tools: { register: () => () => {}, list: () => [] } });
	assert.equal(cleared.getGoal(), undefined);

	// Default feature authority remains fail-closed for mutations.
	const failClosed = createGoalFeature();
	const noAuthTools: ToolRegistration[] = [];
	failClosed.register({
		...context,
		tools: {
			register: (tool: ToolRegistration) => {
				noAuthTools.push(tool);
				return () => {};
			},
			list: () => noAuthTools,
		},
	});
	const denied = (await noAuthTools[0]!.execute(executionContext, {
		action: "create",
		objective: "x",
	})) as unknown as {
		isError?: boolean;
		content: Array<{ text: string }>;
	};
	assert.equal(denied.isError, true);
	assert.match(denied.content[0]?.text ?? "", /GOAL_TOOL_AUTHORITY_REQUIRED/);
	assert.equal(NO_GOAL_AUTHORITY.directHuman, false);
});

interface GoalFeatureHarnessOptions {
	readonly autoRound?: boolean;
	readonly seed?: GoalSnapshot;
	readonly promptBehavior?: "resolve" | "reject";
	readonly branch?: SessionBranchEntry[];
	readonly generation?: number;
}

function createGoalFeatureHarness(options: GoalFeatureHarnessOptions = {}) {
	const branch: SessionBranchEntry[] = options.branch ?? [];
	if (options.seed) {
		branch.push({
			id: "seed",
			parentId: null,
			type: "custom",
			customType: GOAL_STATE_ENTRY,
			data: { goal: options.seed },
		});
	}
	let failAppend = false;
	let sessionGeneration = options.generation ?? 1;
	const prompts: Array<{ text: string; origin?: string }> = [];
	const notices: Array<{ message: string; level?: string }> = [];
	const notifications: Array<{ source: string; content: string; details?: unknown }> = [];
	const listeners = new Set<(event: any) => void>();
	const tools: ToolRegistration[] = [];
	let command: { handler?: (args: string, context: any) => void | Promise<void> } | undefined;
	const session: SessionPort = {
		id: "session-goal",
		get generation() {
			return sessionGeneration;
		},
		cwd: "/tmp/goal-workspace",
		getBranch: () => branch,
		appendCustomEntry(customType, data) {
			if (failAppend) throw new Error("append failed");
			const id = `entry-${branch.length + 1}`;
			branch.push({
				id,
				parentId: branch.at(-1)?.id ?? null,
				type: "custom",
				customType,
				...(data === undefined ? {} : { data }),
			});
			return id;
		},
		subscribe: () => () => {},
		prompt: async (text, promptOptions) => {
			prompts.push({ text, origin: promptOptions?.origin });
			if (options.promptBehavior === "reject") throw new Error("prompt failed");
		},
		abort: async () => {},
	};
	const context = {
		session,
		events: {
			subscribe(listener: (event: any) => void) {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
		},
		tools: {
			register(tool: ToolRegistration) {
				tools.push(tool);
				return () => {};
			},
			list: () => tools,
		},
		commands: {
			register(registration: { handler?: (args: string, context: any) => void | Promise<void> }) {
				command = registration;
				return () => {};
			},
			list: () => [],
		},
		decisions: {
			request: async (request: { requestId: string }) => ({
				requestId: request.requestId,
				action: "cancel" as const,
			}),
		},
		notifications: {
			notify(message: { source: string; content: string; details?: unknown }) {
				notifications.push({
					source: message.source,
					content: message.content,
					...(message.details === undefined ? {} : { details: message.details }),
				});
			},
		},
	} as unknown as FeatureContext;
	const feature = createGoalFeature(options.autoRound === undefined ? {} : { autoRound: options.autoRound });
	feature.register(context);
	return {
		feature,
		branch,
		prompts,
		notices,
		notifications,
		setFailAppend(value: boolean) {
			failAppend = value;
		},
		setGeneration(value: number) {
			sessionGeneration = value;
		},
		emit(event: any) {
			for (const listener of [...listeners]) listener(event);
		},
		async runCommand(args: string, origin: "direct-human" | "goal-round" | "system" = "direct-human") {
			assert.ok(command?.handler, "goal command registered");
			await command.handler(args, {
				session,
				decisions: context.decisions,
				args,
				origin,
				signal: new AbortController().signal,
				sendUserMessage: async () => {},
				notify(message: string, level?: string) {
					notices.push({ message, ...(level === undefined ? {} : { level }) });
				},
			});
		},
	};
}

test("goal abort pauses the active goal round, disarms and never schedules another round", async () => {
	const harness = createGoalFeatureHarness();
	try {
		harness.emit({ type: "turn_start", turnIndex: 0, origin: "direct-human", generation: 1 });
		await harness.runCommand("finish safely");
		assert.equal(harness.feature.getActivation(), "armed");
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(harness.prompts.length, 1);
		assert.equal(harness.prompts[0]?.origin, "goal-round");
		assert.equal(harness.feature.getGoal()?.roundsStarted, 1);

		harness.emit({ type: "turn_start", turnIndex: 1, origin: "goal-round", generation: 1 });
		harness.emit({
			type: "agent_settled",
			aborted: true,
			outcome: "aborted",
			generation: 1,
			origin: "goal-round",
		});
		assert.equal(harness.feature.getGoal()?.phase, "paused");
		assert.equal(harness.feature.getActivation(), "disarmed");
		const persisted = harness.branch.at(-1)?.data as { goal?: { phase?: string } } | undefined;
		assert.equal(persisted?.goal?.phase, "paused");
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(harness.prompts.length, 1);
	} finally {
		harness.feature.dispose?.();
	}
});

test("goal /goal mutations persist before commit and roll back on append failure", async () => {
	const harness = createGoalFeatureHarness({ autoRound: false });
	try {
		harness.setFailAppend(true);
		await harness.runCommand("new objective");
		assert.equal(harness.feature.getGoal(), undefined);
		assert.equal(harness.feature.getActivation(), "disarmed");
		assert.match(harness.notices.at(-1)?.message ?? "", /append failed/);

		harness.setFailAppend(false);
		await harness.runCommand("persisted objective");
		const created = harness.feature.getGoal();
		assert.equal(created?.objective, "persisted objective");
		assert.equal(harness.feature.getActivation(), "armed");
		const branchLength = harness.branch.length;

		harness.setFailAppend(true);
		await harness.runCommand("edit changed objective");
		assert.equal(harness.feature.getGoal()?.objective, "persisted objective");
		assert.equal(harness.feature.getActivation(), "armed");
		assert.equal(harness.branch.length, branchLength);
		await harness.runCommand("pause");
		assert.equal(harness.feature.getGoal()?.phase, "active");
		assert.equal(harness.feature.getActivation(), "armed");
		assert.equal(harness.branch.length, branchLength);
	} finally {
		harness.feature.dispose?.();
	}
});

test("goal auto-round waits while a pending or deferred ask-user record blocks the session", async () => {
	const harness = createGoalFeatureHarness();
	try {
		harness.emit({ type: "turn_start", turnIndex: 0, origin: "direct-human", generation: 1 });
		await harness.runCommand("wait for user answer");
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(harness.prompts.length, 1);
		assert.equal(harness.feature.getGoal()?.roundsStarted, 1);

		const waitingRecord = {
			recordId: "waiting-question-1",
			sessionId: "session-goal",
			status: "deferred",
		};
		harness.branch.push({
			id: "ask-waiting",
			parentId: harness.branch.at(-1)?.id ?? null,
			type: "custom",
			customType: "ask-user-state",
			data: waitingRecord,
		});
		harness.emit({ type: "turn_start", turnIndex: 1, origin: "goal-round", generation: 1 });
		harness.emit({
			type: "agent_settled",
			aborted: false,
			outcome: "completed",
			generation: 1,
			origin: "goal-round",
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(harness.prompts.length, 1, "waiting for a question must not wake another round");
		assert.equal(harness.feature.getGoal()?.roundsStarted, 1, "waiting must not consume a round");

		harness.branch.push({
			id: "ask-answered",
			parentId: harness.branch.at(-1)?.id ?? null,
			type: "custom",
			customType: "ask-user-state",
			data: { ...waitingRecord, status: "answered" },
		});
		harness.emit({ type: "turn_start", turnIndex: 2, origin: "direct-human", generation: 1 });
		harness.emit({
			type: "agent_settled",
			aborted: false,
			outcome: "completed",
			generation: 1,
			origin: "direct-human",
		});
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(harness.prompts.length, 2, "answering the question resumes automatic rounds");
		assert.equal(harness.feature.getGoal()?.roundsStarted, 2);
	} finally {
		harness.feature.dispose?.();
	}
});

test("goal auto-round prompt failure compensates roundsStarted and disarms fail-closed", async () => {
	const harness = createGoalFeatureHarness({ promptBehavior: "reject" });
	try {
		harness.emit({ type: "turn_start", turnIndex: 0, origin: "direct-human", generation: 1 });
		await harness.runCommand("fragile goal");
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.equal(harness.prompts.length, 1);
		assert.equal(harness.feature.getGoal()?.roundsStarted, 0);
		assert.equal(harness.feature.getActivation(), "disarmed");
		const persisted = harness.branch.at(-1)?.data as { goal?: { roundsStarted?: number } } | undefined;
		assert.equal(persisted?.goal?.roundsStarted, 0);
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(harness.prompts.length, 1);
	} finally {
		harness.feature.dispose?.();
	}
});

test("goal dispose before the auto-round timer cancels dispatch and leaves the persisted increment as teardown state", async () => {
	const harness = createGoalFeatureHarness();
	harness.emit({ type: "turn_start", turnIndex: 0, origin: "direct-human", generation: 1 });
	await harness.runCommand("teardown goal");
	harness.feature.dispose?.();
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(harness.prompts.length, 0);
	const persisted = harness.branch.at(-1)?.data as { goal?: { roundsStarted?: number } } | undefined;
	assert.equal(persisted?.goal?.roundsStarted, 1);
});

function waitForGoalTimers(ms = 25): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

test("goal completed settlement schedules the next goal round without reporting an error", async () => {
	const harness = createGoalFeatureHarness();
	try {
		harness.emit({ type: "turn_start", turnIndex: 0, origin: "direct-human", generation: 1 });
		await harness.runCommand("normal continuation");
		await waitForGoalTimers();
		assert.equal(harness.prompts.length, 1);
		assert.equal(harness.prompts[0]?.origin, "goal-round");
		assert.equal(harness.feature.getActivation(), "armed");
		assert.equal(harness.feature.getGoal()?.roundsStarted, 1);

		harness.emit({ type: "turn_start", turnIndex: 1, origin: "goal-round", generation: 1 });
		harness.emit({
			type: "agent_settled",
			aborted: false,
			outcome: "completed",
			generation: 1,
			origin: "goal-round",
		});
		await waitForGoalTimers();
		assert.equal(harness.prompts.length, 2);
		assert.equal(harness.prompts[1]?.origin, "goal-round");
		assert.equal(harness.feature.getGoal()?.roundsStarted, 2);
		assert.equal(harness.feature.getGoal()?.phase, "active");
		assert.equal(harness.feature.getActivation(), "armed");
		assert.equal(harness.notifications.length, 0);
	} finally {
		harness.feature.dispose?.();
	}
});

test("goal permanent error settlement pauses, disarms, reports sanitized reason and never schedules another round", async () => {
	const harness = createGoalFeatureHarness();
	try {
		harness.emit({ type: "turn_start", turnIndex: 0, origin: "direct-human", generation: 1 });
		await harness.runCommand("keep the objective");
		await waitForGoalTimers();
		assert.equal(harness.prompts.length, 1);

		// A prior successful completed settlement must not mask a later error settlement.
		harness.emit({ type: "turn_start", turnIndex: 1, origin: "goal-round", generation: 1 });
		harness.emit({
			type: "agent_settled",
			aborted: false,
			outcome: "completed",
			generation: 1,
			origin: "goal-round",
		});
		await waitForGoalTimers();
		assert.equal(harness.prompts.length, 2);
		assert.equal(harness.feature.getGoal()?.roundsStarted, 2);
		assert.equal(harness.feature.getActivation(), "armed");

		harness.emit({ type: "turn_start", turnIndex: 2, origin: "goal-round", generation: 1 });
		harness.emit({
			type: "agent_settled",
			aborted: false,
			outcome: "error",
			generation: 1,
			origin: "goal-round",
			error: "401 fixture-auth-failed",
		});
		await waitForGoalTimers();
		assert.equal(harness.prompts.length, 2);
		assert.equal(harness.feature.getActivation(), "disarmed");
		const goal = harness.feature.getGoal();
		assert.equal(goal?.phase, "paused");
		assert.equal(goal?.objective, "keep the objective");
		const lastError = harness.feature.getLastError();
		assert.ok(
			typeof lastError === "string" && /401 fixture-auth-failed/.test(lastError),
			`expected last error to contain the sanitized failure reason, got ${String(lastError)}`,
		);
		const persisted = harness.branch.at(-1)?.data as { goal?: { phase?: string; objective?: string } } | undefined;
		assert.equal(persisted?.goal?.phase, "paused");
		assert.equal(persisted?.goal?.objective, "keep the objective");
	} finally {
		harness.feature.dispose?.();
	}
});

test("goal empty settlement never schedules another round and never marks the goal complete", async () => {
	const harness = createGoalFeatureHarness();
	try {
		harness.emit({ type: "turn_start", turnIndex: 0, origin: "direct-human", generation: 1 });
		await harness.runCommand("empty response guard");
		await waitForGoalTimers();
		assert.equal(harness.prompts.length, 1);

		harness.emit({ type: "turn_start", turnIndex: 1, origin: "goal-round", generation: 1 });
		harness.emit({
			type: "agent_settled",
			aborted: false,
			outcome: "empty",
			generation: 1,
			origin: "goal-round",
		});
		await waitForGoalTimers();
		assert.equal(harness.prompts.length, 1);
		assert.equal(harness.feature.getActivation(), "disarmed");
		const goal = harness.feature.getGoal();
		assert.ok(goal, "expected goal to remain retained after an empty settlement");
		assert.notEqual(goal.phase, "complete");
		assert.equal(goal.objective, "empty response guard");
	} finally {
		harness.feature.dispose?.();
	}
});

test("goal ignores stale agent_settled events from a mismatched generation", async () => {
	const harness = createGoalFeatureHarness({ generation: 1 });
	try {
		harness.emit({ type: "turn_start", turnIndex: 0, origin: "direct-human", generation: 1 });
		await harness.runCommand("stale event guard");
		await waitForGoalTimers();
		assert.equal(harness.prompts.length, 1);
		const before = harness.feature.getGoal();
		assert.equal(before?.roundsStarted, 1);
		assert.equal(harness.feature.getActivation(), "armed");

		harness.emit({ type: "turn_start", turnIndex: 1, origin: "goal-round", generation: 1 });
		harness.emit({
			type: "agent_settled",
			aborted: false,
			outcome: "completed",
			generation: 2,
			origin: "goal-round",
		});
		await waitForGoalTimers();
		assert.equal(harness.prompts.length, 1);
		assert.deepEqual(harness.feature.getGoal(), before);
		assert.equal(harness.feature.getActivation(), "armed");
	} finally {
		harness.feature.dispose?.();
	}
});

test("goal pause persistence failure disarms in memory, notifies, preserves branch and stays disarmed after restart", async () => {
	const harness = createGoalFeatureHarness();
	try {
		harness.emit({ type: "turn_start", turnIndex: 0, origin: "direct-human", generation: 1 });
		await harness.runCommand("pause persist failure objective");
		await waitForGoalTimers();
		assert.equal(harness.prompts.length, 1);
		assert.equal(harness.feature.getGoal()?.roundsStarted, 1);
		const branchBefore = structuredClone(harness.branch);

		harness.emit({ type: "turn_start", turnIndex: 1, origin: "goal-round", generation: 1 });
		harness.setFailAppend(true);
		harness.emit({
			type: "agent_settled",
			aborted: false,
			outcome: "error",
			generation: 1,
			origin: "goal-round",
			error: "401 fixture-auth-failed",
		});
		await waitForGoalTimers();
		assert.equal(harness.prompts.length, 1);
		assert.equal(harness.feature.getActivation(), "disarmed");
		assert.equal(harness.feature.getGoal()?.objective, "pause persist failure objective");
		assert.deepEqual(harness.branch, branchBefore);
		const goalNotifications = harness.notifications.filter((entry) => entry.source === "goal");
		assert.ok(
			goalNotifications.some((entry) => /pause.*persist|persist.*pause/i.test(entry.content)),
			`expected a goal persistence failure notification, got ${JSON.stringify(goalNotifications)}`,
		);
		const lastError = harness.feature.getLastError();
		assert.ok(
			typeof lastError === "string" && /append failed|persist/i.test(lastError),
			`expected last error to include the pause persistence failure, got ${String(lastError)}`,
		);

		harness.feature.dispose?.();
		const restarted = createGoalFeatureHarness({ branch: harness.branch });
		try {
			assert.equal(restarted.feature.getActivation(), "disarmed");
			await waitForGoalTimers(30);
			assert.equal(restarted.prompts.length, 0);
		} finally {
			restarted.feature.dispose?.();
		}
	} finally {
		harness.feature.dispose?.();
	}
});
