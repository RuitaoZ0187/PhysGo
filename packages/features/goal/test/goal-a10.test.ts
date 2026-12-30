import assert from "node:assert/strict";
import test from "node:test";
import type { FeatureContext, SessionBranchEntry, SessionPort, ToolRegistration } from "@physgo/contracts";
import {
	cloneGoal,
	completeGoalSnapshot,
	createGoalFeature,
	createGoalSnapshot,
	DEFAULT_MAX_GOAL_ROUNDS,
	editGoalSnapshot,
	executeGoalTool,
	GOAL_GUIDANCE,
	GOAL_STATE_ENTRY,
	goalToolValue,
	isGoalSnapshot,
	NO_PROGRESS_ROUND_LIMIT,
	pauseGoalSnapshot,
	renderGoalStatus,
	resumeGoalSnapshot,
	startGoalRoundSnapshot,
} from "../src/index.ts";

test("goal A10 model: default 40, pauseReason validation, transitions and status text", () => {
	assert.equal(DEFAULT_MAX_GOAL_ROUNDS, 40);
	assert.equal(NO_PROGRESS_ROUND_LIMIT, 3);
	const created = createGoalSnapshot("budget default", undefined, 1000, "goal-default");
	assert.equal(created.maxGoalRounds, 40);
	assert.equal(created.pauseReason, undefined);
	assert.equal(isGoalSnapshot(created), true);

	const paused = pauseGoalSnapshot(created, 1100, "  session-switch  ");
	assert.equal(paused.phase, "paused");
	assert.equal(paused.pauseReason, "session-switch");
	assert.equal(isGoalSnapshot(paused), true);
	const pausedCopy = cloneGoal(paused);
	assert.equal(pausedCopy.pauseReason, "session-switch");
	assert.notEqual(pausedCopy, paused);
	assert.throws(() => pauseGoalSnapshot(created, 1200, "   "), /GOAL_INVALID_PAUSE_REASON/);
	assert.throws(() => pauseGoalSnapshot(created, 1210, 42), /GOAL_INVALID_PAUSE_REASON/);
	assert.equal(isGoalSnapshot({ ...paused, pauseReason: "" }), false);
	assert.equal(isGoalSnapshot({ ...paused, pauseReason: "   " }), false);
	assert.equal(isGoalSnapshot({ ...paused, pauseReason: 7 }), false);
	assert.equal(isGoalSnapshot({ ...paused, pauseReason: "budget-exhausted" }), true);

	const view = goalToolValue(paused, "disarmed");
	assert.equal(view.goal?.pauseReason, "session-switch");
	const status = renderGoalStatus("Goal", paused, "disarmed");
	assert.match(status, /Status: paused/);
	assert.match(status, /Pause reason: session-switch/);
	assert.match(status, /Rounds: 0\/40/);
	assert.match(status, /Remaining rounds: 40/);

	const pausedAfterWork = pauseGoalSnapshot(startGoalRoundSnapshot(created, 1050), 1060, "no-progress");
	assert.match(renderGoalStatus("Goal", pausedAfterWork, "disarmed"), /Rounds: 1\/40/);
	assert.match(renderGoalStatus("Goal", pausedAfterWork, "disarmed"), /Remaining rounds: 39/);

	const resumed = resumeGoalSnapshot(paused, 1300);
	assert.equal(resumed.phase, "active");
	assert.equal(resumed.pauseReason, undefined);
	const edited = editGoalSnapshot(paused, { objective: "new objective" }, 1310);
	assert.equal(edited.objective, "new objective");
	assert.equal(edited.pauseReason, undefined);
	const editedMax = editGoalSnapshot(paused, { maxGoalRounds: 42 }, 1320);
	assert.equal(editedMax.maxGoalRounds, 42);
	assert.equal(editedMax.pauseReason, undefined);
	const completed = completeGoalSnapshot(paused, 1330);
	assert.equal(completed.phase, "complete");
	assert.equal(completed.pauseReason, undefined);

	// Existing model behavior: an exhausted goal cannot be resumed until budget is raised.
	const exhausted = pauseGoalSnapshot(
		startGoalRoundSnapshot(createGoalSnapshot("cap", 1, 1, "g-cap"), 2),
		3,
		"budget-exhausted",
	);
	assert.throws(() => resumeGoalSnapshot(exhausted, 4), /GOAL_INVALID_TRANSITION/);
	const raised = editGoalSnapshot(exhausted, { maxGoalRounds: 2 }, 5);
	assert.equal(raised.pauseReason, undefined);
	assert.equal(resumeGoalSnapshot(raised, 6).phase, "active");

	assert.match(GOAL_GUIDANCE, /default automatic round budget is 40/);
	assert.match(GOAL_GUIDANCE, /budget-exhausted/);
	assert.match(GOAL_GUIDANCE, /no-progress/);
});

interface GoalA10HarnessOptions {
	readonly autoRound?: boolean;
	readonly promptBehavior?: "resolve" | "reject";
	readonly throwNotifications?: boolean;
	readonly seed?: ReturnType<typeof createGoalSnapshot>;
	readonly branch?: SessionBranchEntry[];
	readonly onGoalInvalidated?: (change: string) => void;
}

function createGoalA10Harness(options: GoalA10HarnessOptions = {}) {
	const branch: SessionBranchEntry[] = options.branch ?? [];
	if (options.seed) {
		branch.push({
			id: "seed",
			parentId: branch.at(-1)?.id ?? null,
			type: "custom",
			customType: GOAL_STATE_ENTRY,
			data: { goal: options.seed },
		});
	}
	let messageCounter = 0;
	let failAppend = false;
	const prompts: Array<{ text: string; origin?: string; goalRound?: unknown }> = [];
	const notifications: Array<{ source: string; content: string; details?: unknown }> = [];
	const notices: Array<{ message: string; level?: string }> = [];
	const listeners = new Set<(event: any) => void>();
	const tools: ToolRegistration[] = [];
	let command: { handler?: (args: string, context: any) => void | Promise<void> } | undefined;
	const session: SessionPort = {
		id: "session-goal-a10",
		generation: 1,
		cwd: "/tmp/goal-a10-workspace",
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
			prompts.push({
				text,
				origin: promptOptions?.origin,
				...(promptOptions?.goalRound === undefined ? {} : { goalRound: promptOptions.goalRound }),
			});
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
				if (options.throwNotifications) throw new Error("notification channel unavailable");
				notifications.push({
					source: message.source,
					content: message.content,
					...(message.details === undefined ? {} : { details: message.details }),
				});
			},
		},
	} as unknown as FeatureContext;
	const feature = createGoalFeature({
		...(options.autoRound === undefined ? {} : { autoRound: options.autoRound }),
		...(options.onGoalInvalidated === undefined ? {} : { onGoalInvalidated: options.onGoalInvalidated }),
	});
	feature.register(context);
	const executionContext = {
		toolCallId: "call-goal-a10",
		sessionId: "session-goal-a10",
		cwd: "/tmp/goal-a10-workspace",
		sandbox: {
			mode: "workspace-write" as const,
			workspace: "/tmp/goal-a10-workspace",
			writableRoots: ["/tmp/goal-a10-workspace"],
		},
	};
	return {
		feature,
		branch,
		prompts,
		notifications,
		notices,
		appendMessage(role: string, content: unknown, extra: Record<string, unknown> = {}) {
			const id = `message-${++messageCounter}`;
			const entry: SessionBranchEntry = {
				id,
				parentId: branch.at(-1)?.id ?? null,
				type: "message",
				message: { role, content: content as any, ...extra },
			};
			branch.push(entry);
			return entry;
		},
		setFailAppend(value: boolean) {
			failAppend = value;
		},
		emit(event: any) {
			for (const listener of [...listeners]) listener(event);
		},
		async executeTool(input: unknown) {
			assert.equal(tools.length, 1, "goal tool registered");
			return (await tools[0]!.execute(executionContext, input)) as unknown as {
				isError?: boolean;
				content: Array<{ text: string }>;
				details?: unknown;
			};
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

function waitForGoalTimers(ms = 25): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

test("goal A10 suspendForSessionSwitch cancels pending round, preserves quota, persists pause reason and stays paused on restart", async () => {
	const harness = createGoalA10Harness();
	try {
		harness.emit({ type: "turn_start", turnIndex: 0, origin: "direct-human", generation: 1 });
		await harness.runCommand("finish session switch guard");
		assert.equal(harness.feature.getActivation(), "armed");
		assert.equal(harness.feature.getGoal()?.roundsStarted, 1, "auto round start persisted before dispatch");
		const suspended = harness.feature.suspendForSessionSwitch();
		assert.equal(suspended, true);
		await waitForGoalTimers();
		assert.equal(harness.prompts.length, 0, "pending auto round must be cancelled");
		const goal = harness.feature.getGoal();
		assert.equal(goal?.phase, "paused");
		assert.equal(goal?.roundsStarted, 0, "unconsumed auto-round budget restored");
		assert.equal(goal?.maxGoalRounds, 40);
		assert.equal(goal?.pauseReason, "session-switch");
		assert.equal(harness.feature.getActivation(), "disarmed");
		const persisted = harness.branch.at(-1)?.data as { goal?: Record<string, unknown> } | undefined;
		assert.equal(persisted?.goal?.phase, "paused");
		assert.equal(persisted?.goal?.roundsStarted, 0);
		assert.equal(persisted?.goal?.pauseReason, "session-switch");
		const goalNotifications = harness.notifications.filter((entry) => entry.source === "goal");
		assert.ok(goalNotifications.length >= 1, "expected a source=goal pause notification");
		assert.ok(
			goalNotifications.some(
				(entry) => /session-switch/.test(entry.content) && /Remaining rounds: 40/.test(entry.content),
			),
			`expected switch pause notification with reason and remaining quota, got ${JSON.stringify(goalNotifications)}`,
		);
		// A second suspend with nothing active is a no-op.
		assert.equal(harness.feature.suspendForSessionSwitch(), false);
	} finally {
		harness.feature.dispose?.();
	}

	const restarted = createGoalA10Harness({ branch: harness.branch, autoRound: false });
	try {
		const goal = restarted.feature.getGoal();
		assert.equal(goal?.phase, "paused");
		assert.equal(goal?.roundsStarted, 0);
		assert.equal(goal?.pauseReason, "session-switch");
		assert.equal(restarted.feature.getActivation(), "disarmed");
		await waitForGoalTimers(30);
		assert.equal(restarted.prompts.length, 0);
		// Resuming after restart uses the preserved budget rather than consuming an extra round.
		await restarted.runCommand("resume");
		assert.equal(restarted.feature.getGoal()?.phase, "active");
		assert.equal(restarted.feature.getGoal()?.roundsStarted, 0);
		assert.equal(restarted.feature.getGoal()?.pauseReason, undefined);
		assert.equal(restarted.feature.getActivation(), "armed");
	} finally {
		restarted.feature.dispose?.();
	}
});

test("goal A10 suspendForSessionSwitch handles active goal without pending round, custom reason and throwing notifications", async () => {
	const harness = createGoalA10Harness({ autoRound: false });
	try {
		assert.equal(harness.feature.suspendForSessionSwitch(), false, "no goal means nothing to suspend");
		harness.emit({ type: "turn_start", turnIndex: 0, origin: "direct-human", generation: 1 });
		await harness.runCommand("active without pending round");
		assert.equal(harness.feature.getGoal()?.phase, "active");
		assert.equal(harness.feature.getActivation(), "armed");
		assert.equal(harness.feature.suspendForSessionSwitch("manual-switch"), true);
		await waitForGoalTimers();
		assert.equal(harness.prompts.length, 0);
		const goal = harness.feature.getGoal();
		assert.equal(goal?.phase, "paused");
		assert.equal(goal?.roundsStarted, 0);
		assert.equal(goal?.pauseReason, "manual-switch");
		assert.equal(harness.feature.getActivation(), "disarmed");
		assert.ok(
			harness.notifications.some(
				(entry) =>
					entry.source === "goal" &&
					/Goal paused/.test(entry.content) &&
					/Pause reason: manual-switch/.test(entry.content) &&
					/Remaining rounds: 40/.test(entry.content),
			),
		);
	} finally {
		harness.feature.dispose?.();
	}

	const throwing = createGoalA10Harness({ autoRound: false, throwNotifications: true });
	try {
		throwing.emit({ type: "turn_start", turnIndex: 0, origin: "direct-human", generation: 1 });
		await throwing.runCommand("notification failure must not block pause");
		assert.equal(throwing.feature.suspendForSessionSwitch("throwing-channel"), true);
		assert.equal(throwing.feature.getGoal()?.phase, "paused");
		assert.equal(throwing.feature.getGoal()?.pauseReason, "throwing-channel");
		assert.equal(throwing.feature.getActivation(), "disarmed");
	} finally {
		throwing.feature.dispose?.();
	}
});

test("goal A10 budget exhaustion pauses, notifies progress/remaining work, never schedules and requires budget increase before resume", async () => {
	const seedActive = startGoalRoundSnapshot(createGoalSnapshot("budget guard", 2, 1000, "goal-budget"), 1001);
	const harness = createGoalA10Harness({ seed: seedActive });
	try {
		harness.emit({ type: "turn_start", turnIndex: 0, origin: "direct-human", generation: 1 });
		const resumed = await harness.executeTool({ action: "resume", goal_id: "goal-budget", revision: 1 });
		assert.equal(resumed.isError, undefined);
		assert.equal(harness.feature.getGoal()?.phase, "active");
		assert.equal(harness.feature.getActivation(), "armed");

		// Direct-human completed settlement schedules the final allowed auto round.
		harness.emit({
			type: "agent_settled",
			aborted: false,
			outcome: "completed",
			generation: 1,
			origin: "direct-human",
		});
		await waitForGoalTimers();
		assert.equal(harness.prompts.length, 1);
		assert.equal(harness.feature.getGoal()?.roundsStarted, 2);

		harness.emit({ type: "turn_start", turnIndex: 1, origin: "goal-round", generation: 1 });
		harness.emit({
			type: "agent_settled",
			aborted: false,
			outcome: "completed",
			generation: 1,
			origin: "goal-round",
		});
		await waitForGoalTimers();
		assert.equal(harness.prompts.length, 1, "exhausted budget must not schedule another round");
		const paused = harness.feature.getGoal();
		assert.equal(paused?.phase, "paused");
		assert.equal(paused?.pauseReason, "budget-exhausted");
		assert.equal(paused?.roundsStarted, 2);
		assert.equal(paused?.maxGoalRounds, 2);
		assert.equal(harness.feature.getActivation(), "disarmed");
		const persisted = harness.branch.at(-1)?.data as { goal?: Record<string, unknown> } | undefined;
		assert.equal(persisted?.goal?.phase, "paused");
		assert.equal(persisted?.goal?.pauseReason, "budget-exhausted");
		assert.equal(persisted?.goal?.roundsStarted, 2);
		const goalNotifications = harness.notifications.filter((entry) => entry.source === "goal");
		assert.ok(
			goalNotifications.some(
				(entry) =>
					/2\/2/.test(entry.content) &&
					/0 remaining/.test(entry.content) &&
					/budget-exhausted/.test(entry.content) &&
					/Remaining work is not completed/.test(entry.content),
			),
			`expected budget exhaustion notification with progress and remaining work hint, got ${JSON.stringify(goalNotifications)}`,
		);

		// Model/tool still cannot resume a paused exhausted goal.
		harness.emit({ type: "turn_start", turnIndex: 2, origin: "direct-human", generation: 1 });
		const rejected = await harness.executeTool({ action: "resume", goal_id: "goal-budget", revision: 3 });
		assert.equal(rejected.isError, true);
		assert.match(rejected.content[0]?.text ?? "", /GOAL_TOOL_RESUME_PAUSED/);
		// Direct model transition rejects until maxGoalRounds is raised.
		assert.throws(() => resumeGoalSnapshot(paused!), /GOAL_INVALID_TRANSITION/);
		// /goal resume (human command) is likewise rejected while exhausted.
		await harness.runCommand("resume");
		assert.match(harness.notices.at(-1)?.message ?? "", /GOAL_INVALID_TRANSITION/);
		assert.equal(harness.feature.getGoal()?.phase, "paused");

		// Raising max_goal_rounds clears the stale pause reason; human command resume then succeeds.
		const edited = await harness.executeTool({
			action: "edit",
			goal_id: "goal-budget",
			revision: 3,
			max_goal_rounds: 5,
		});
		assert.equal(edited.isError, undefined);
		assert.equal(harness.feature.getGoal()?.maxGoalRounds, 5);
		assert.equal(harness.feature.getGoal()?.pauseReason, undefined);
		assert.equal(harness.feature.getGoal()?.phase, "paused");
		await harness.runCommand("resume");
		assert.match(harness.notices.at(-1)?.message ?? "", /Goal resumed/);
		assert.equal(harness.feature.getGoal()?.phase, "active");
		assert.equal(harness.feature.getActivation(), "armed");
		await waitForGoalTimers();
		assert.equal(harness.prompts.length, 2, "resume after raising budget schedules the next round");
		assert.equal(harness.feature.getGoal()?.roundsStarted, 3);
	} finally {
		harness.feature.dispose?.();
	}
});

test("goal A10 three consecutive no-progress rounds pause; new tool calls or different text reset the streak", async () => {
	const harness = createGoalA10Harness();
	const completeRound = async (turnIndex: number, append?: () => void) => {
		harness.emit({ type: "turn_start", turnIndex, origin: "goal-round", generation: 1 });
		append?.();
		harness.emit({
			type: "agent_settled",
			aborted: false,
			outcome: "completed",
			generation: 1,
			origin: "goal-round",
		});
		await waitForGoalTimers();
	};
	try {
		harness.emit({ type: "turn_start", turnIndex: 0, origin: "direct-human", generation: 1 });
		await harness.runCommand("no progress guard");
		await waitForGoalTimers();
		assert.equal(harness.prompts.length, 1);
		assert.equal(harness.feature.getGoal()?.roundsStarted, 1);

		// Round 1: no new messages at all -> no progress (streak 1).
		await completeRound(1);
		assert.equal(harness.prompts.length, 2);

		// Round 2: different visible assistant text -> progress resets the streak.
		await completeRound(2, () => {
			harness.appendMessage("assistant", [{ type: "text", text: "new concrete result" }]);
		});
		assert.equal(harness.prompts.length, 3);
		assert.equal(harness.feature.getGoal()?.phase, "active");

		// Round 3: repeated assistant text without tool activity -> no progress (streak 1).
		await completeRound(3, () => {
			harness.appendMessage("assistant", [{ type: "text", text: "new concrete result" }]);
		});
		assert.equal(harness.prompts.length, 4);

		// Round 4: repeated text but a new toolCall -> progress resets the streak.
		await completeRound(4, () => {
			harness.appendMessage("assistant", [
				{ type: "text", text: "new concrete result" },
				{ type: "toolCall", id: "tool-call-1", name: "read", arguments: { path: "x" } },
			]);
		});
		assert.equal(harness.prompts.length, 5);
		assert.equal(harness.feature.getGoal()?.phase, "active");

		// Rounds 5 and 6: repeated text with no tool activity -> no progress (streak 1, 2).
		await completeRound(5, () => {
			harness.appendMessage("assistant", [{ type: "text", text: "new concrete result" }]);
		});
		assert.equal(harness.prompts.length, 6);
		await completeRound(6, () => {
			harness.appendMessage("assistant", [{ type: "text", text: "new concrete result" }]);
		});
		assert.equal(harness.prompts.length, 7);
		assert.equal(harness.feature.getGoal()?.phase, "active");

		// Round 7: third consecutive no-progress round -> paused + no-progress, no further scheduling.
		await completeRound(7, () => {
			harness.appendMessage("assistant", [{ type: "text", text: "new concrete result" }]);
		});
		assert.equal(harness.prompts.length, 7, "no-progress pause must stop further rounds");
		const paused = harness.feature.getGoal();
		assert.equal(paused?.phase, "paused");
		assert.equal(paused?.pauseReason, "no-progress");
		assert.equal(paused?.roundsStarted, 7);
		assert.equal(paused?.maxGoalRounds, 40);
		assert.equal(harness.feature.getActivation(), "disarmed");
		const persisted = harness.branch.at(-1)?.data as { goal?: Record<string, unknown> } | undefined;
		assert.equal(persisted?.goal?.phase, "paused");
		assert.equal(persisted?.goal?.pauseReason, "no-progress");
		assert.equal(persisted?.goal?.roundsStarted, 7);
		const goalNotifications = harness.notifications.filter((entry) => entry.source === "goal");
		assert.ok(
			goalNotifications.some(
				(entry) =>
					/no-progress/.test(entry.content) &&
					/7\/40/.test(entry.content) &&
					/33 remaining/.test(entry.content) &&
					/Remaining work is not completed/.test(entry.content),
			),
			`expected no-progress pause notification, got ${JSON.stringify(goalNotifications)}`,
		);
		assert.equal(
			goalNotifications.some((entry) => /session-switch/.test(entry.content)),
			false,
		);
	} finally {
		harness.feature.dispose?.();
	}
});

test("goal A10 fork lifecycle and reload keep activation disarmed and cancel pending auto rounds", async () => {
	const harness = createGoalA10Harness();
	try {
		harness.emit({ type: "turn_start", turnIndex: 0, origin: "direct-human", generation: 1 });
		await harness.runCommand("fork reload guard");
		assert.equal(harness.feature.getActivation(), "armed");
		harness.emit({ type: "session_lifecycle", action: "fork", generation: 1 });
		await waitForGoalTimers();
		assert.equal(harness.feature.getActivation(), "disarmed");
		assert.equal(harness.prompts.length, 0, "fork must not dispatch a pending auto round");
		assert.equal(harness.feature.getGoal()?.phase, "active");
		harness.feature.reload();
		assert.equal(harness.feature.getActivation(), "disarmed");
		assert.equal(harness.feature.getGoal()?.phase, "active");
	} finally {
		harness.feature.dispose?.();
	}

	const restarted = createGoalA10Harness({ branch: harness.branch });
	try {
		assert.equal(restarted.feature.getActivation(), "disarmed");
		await waitForGoalTimers(30);
		assert.equal(restarted.prompts.length, 0);
	} finally {
		restarted.feature.dispose?.();
	}
});

// Keep a direct unit check for goal tool value and persistence helpers used above.
test("goal A10 goalToolValue retains pauseReason and tool rejects resume of paused goals", () => {
	const goal = pauseGoalSnapshot(createGoalSnapshot("paused tool", 4, 10, "g-paused"), 11, "session-switch");
	assert.equal(goalToolValue(goal, "disarmed").goal?.pauseReason, "session-switch");
	const state = { goal, activation: "disarmed" as const };
	const result = executeGoalTool({
		state,
		input: { action: "resume", goal_id: "g-paused", revision: 2 },
		authority: { directHuman: true },
	});
	assert.equal(result.isError, true);
	assert.match(result.content[0]?.text ?? "", /GOAL_TOOL_RESUME_PAUSED/);
});

test("goal A10 onGoalInvalidated fires only after successful command and tool state changes", async () => {
	const changes: string[] = [];
	const harness = createGoalA10Harness({ onGoalInvalidated: (change) => changes.push(change) });
	try {
		harness.emit({ type: "turn_start", turnIndex: 0, origin: "direct-human", generation: 1 });
		// Invalid commands do not change goal state and must not fire the hook.
		await harness.runCommand("edit");
		assert.match(harness.notices.at(-1)?.message ?? "", /Goal editing requires/);
		await harness.runCommand("clear");
		assert.match(harness.notices.at(-1)?.message ?? "", /No goal to clear/);
		assert.deepEqual(changes, []);

		await harness.runCommand("command goal");
		assert.equal(harness.feature.getGoal()?.objective, "command goal");
		assert.deepEqual(changes, [], "creating a fresh goal does not invalidate prior questions");

		const created = harness.feature.getGoal()!;
		const missing = await harness.executeTool({
			action: "edit",
			goal_id: created.id,
			revision: created.revision + 5,
			objective: "stale tool edit",
		});
		assert.equal(missing.isError, true);
		assert.deepEqual(changes, [], "failed tool mutation must not fire the hook");

		const edited = await harness.executeTool({
			action: "edit",
			goal_id: created.id,
			revision: created.revision,
			objective: "tool edited goal",
		});
		assert.equal(edited.isError, undefined);
		assert.deepEqual(changes, ["edited"]);

		const current = harness.feature.getGoal()!;
		const completed = await harness.executeTool({
			action: "complete",
			goal_id: current.id,
			revision: current.revision,
		});
		assert.equal(completed.isError, undefined);
		assert.deepEqual(changes, ["edited", "completed"]);

		await harness.runCommand("second command goal");
		await harness.runCommand("edit edited objective");
		await harness.runCommand("clear");
		assert.deepEqual(changes, ["edited", "completed", "created", "edited", "cleared"]);
	} finally {
		harness.feature.dispose?.();
	}
});
