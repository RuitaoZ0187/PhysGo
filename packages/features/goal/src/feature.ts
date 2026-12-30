// Goal feature: session-branch goal state, `goal` tool, `/goal` command and
// event-driven auto-round continuation with direct-human/goal-round authority.

import type {
	CommandContext,
	Feature,
	FeatureContext,
	InputOrigin,
	SessionBranchEntry,
	SessionPort,
	Unsubscribe,
} from "@physgo/contracts";
import {
	cloneGoal,
	createGoalSnapshot,
	editGoalSnapshot,
	GOAL_COMMAND_NAME,
	GOAL_USAGE,
	type GoalActivation,
	GoalError,
	type GoalSnapshot,
	NO_PROGRESS_ROUND_LIMIT,
	normalizeAssistantBlocks,
	parseGoalCommand,
	pauseGoalSnapshot,
	renderGoalRoundPrompt,
	renderGoalStatus,
	resumeGoalSnapshot,
	startGoalRoundSnapshot,
} from "./model.ts";
import { loadGoalState, saveGoalState } from "./store.ts";
import {
	createGoalToolRegistration,
	type GoalRoundMarker,
	type GoalToolAuthority,
	type GoalToolState,
	NO_GOAL_AUTHORITY,
} from "./tool.ts";

export const GOAL_FEATURE_ID = "goal";

export interface GoalFeatureOptions {
	/** Runtime event integration seam; defaults to event-derived direct-human/goal-round authority. */
	authority?: () => GoalToolAuthority;
	/** Enable event-driven goal-round continuation (default true). */
	autoRound?: boolean;
	/** Host callback when a goal is actually replaced/cleared/completed/blocked (not on failed validation). */
	onGoalInvalidated?: (change: "created" | "edited" | "cleared" | "completed" | "blocked") => void;
}

export interface GoalFeature extends Feature {
	getGoal(): GoalSnapshot | undefined;
	getActivation(): GoalActivation;
	/** Last redacted settlement/persistence failure reason for diagnostics, if any. */
	getLastError(): string | undefined;
	/** Reload from the active session branch (activation always disarms). */
	reload(): void;
	/** Pause and disarm on session switch, cancelling any pending auto round. */
	suspendForSessionSwitch(reason?: string): boolean;
}

function goalErrorText(error: unknown): string {
	if (error instanceof GoalError) return error.message;
	return error instanceof Error ? error.message : String(error);
}

function requireGoal(state: GoalToolState): GoalSnapshot {
	if (!state.goal) throw new GoalError("GOAL_NOT_FOUND", "no current goal");
	return state.goal;
}

interface PendingRoundState {
	readonly previous: GoalSnapshot;
	readonly marker: GoalRoundMarker;
	readonly startGeneration: number;
}

interface ProgressBaseline {
	readonly goalId: string;
	readonly lastEntryId: string | null;
	readonly entryCount: number;
	readonly lastAssistantText: string;
}

interface ProgressStreakRef {
	readonly goalId: string;
	readonly revision: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasBlockingQuestion(session: SessionPort): boolean {
	let branch: ReturnType<SessionPort["getBranch"]>;
	try {
		branch = session.getBranch();
	} catch {
		return false;
	}
	const records = new Map<string, { status?: string; sessionId?: string }>();
	for (const entry of branch) {
		if (!entry || entry.type !== "custom" || entry.customType !== "ask-user-state") continue;
		const data = entry.data;
		if (!data || typeof data !== "object" || Array.isArray(data)) continue;
		const row = data as Record<string, unknown>;
		if (typeof row.recordId !== "string" || row.recordId.length === 0) continue;
		const current = records.get(row.recordId) ?? {};
		if (typeof row.sessionId === "string") current.sessionId = row.sessionId;
		if (typeof row.status === "string" && current.status !== "revoked") current.status = row.status;
		records.set(row.recordId, current);
	}
	for (const record of records.values()) {
		if (record.sessionId !== undefined && record.sessionId !== session.id) continue;
		if (record.status === "pending" || record.status === "deferred") return true;
	}
	return false;
}

function lastVisibleAssistantText(branch: readonly SessionBranchEntry[]): string {
	for (let i = branch.length - 1; i >= 0; i -= 1) {
		const entry = branch[i];
		if (!entry || entry.type !== "message" || !entry.message) continue;
		if (entry.message.role !== "assistant") continue;
		const text = normalizeAssistantBlocks(entry.message.content);
		if (text.length > 0) return text;
	}
	return "";
}

function tryCaptureProgressBaseline(session: SessionPort, goalId: string): ProgressBaseline | undefined {
	try {
		const branch = session.getBranch();
		const last = branch.at(-1);
		return {
			goalId,
			lastEntryId: last ? last.id : null,
			entryCount: branch.length,
			lastAssistantText: lastVisibleAssistantText(branch),
		};
	} catch {
		return undefined;
	}
}

function evaluateRoundProgress(session: SessionPort, baseline: ProgressBaseline): boolean {
	let branch: readonly SessionBranchEntry[];
	try {
		branch = session.getBranch();
	} catch {
		// Fail open: an unreadable branch must not pause a potentially progressing goal.
		return true;
	}
	let added: readonly SessionBranchEntry[];
	if (baseline.lastEntryId === null) {
		added = branch;
	} else {
		const anchorIndex = branch.findIndex((entry) => entry.id === baseline.lastEntryId);
		if (anchorIndex >= 0) added = branch.slice(anchorIndex + 1);
		else if (branch.length >= baseline.entryCount) added = branch.slice(baseline.entryCount);
		// A compacted/rewritten branch is not deterministic evidence of no progress.
		else return true;
	}
	let toolProgress = false;
	let differentVisibleText = false;
	for (const entry of added) {
		if (!entry || entry.type !== "message") continue;
		const message = entry.message;
		if (!message) continue;
		if (message.role === "toolResult" || message.role === "tool" || message.role === "bashExecution") {
			toolProgress = true;
			continue;
		}
		if (message.role !== "assistant") continue;
		if (Array.isArray(message.content)) {
			for (const block of message.content) {
				if (isRecord(block) && block.type === "toolCall") {
					toolProgress = true;
					break;
				}
			}
		}
		const text = normalizeAssistantBlocks(message.content);
		if (text.length > 0 && text !== baseline.lastAssistantText) differentVisibleText = true;
	}
	return toolProgress || differentVisibleText;
}

export function createGoalFeature(options: GoalFeatureOptions = {}): GoalFeature {
	const state: GoalToolState = { activation: "disarmed" };
	let session: SessionPort | undefined;
	let featureContext: FeatureContext | undefined;
	let disposed = false;
	let currentOrigin: InputOrigin = "system";
	let activeRound: GoalRoundMarker | null = null;
	let lastError: string | undefined;
	let roundTimer: ReturnType<typeof setTimeout> | undefined;
	let pendingRound: PendingRoundState | undefined;
	let progressBaseline: ProgressBaseline | undefined;
	let noProgressStreak = 0;
	let progressStreakRef: ProgressStreakRef | undefined;
	const unsubscribes: Unsubscribe[] = [];

	function authority(): GoalToolAuthority {
		if (options.authority) return options.authority();
		if (currentOrigin === "direct-human") return { directHuman: true, goalRound: null };
		if (currentOrigin === "goal-round" && activeRound && state.goal) {
			const matches =
				state.goal.phase === "active" &&
				activeRound.goalId === state.goal.id &&
				activeRound.revision === state.goal.revision &&
				activeRound.round === state.goal.roundsStarted;
			return { directHuman: false, goalRound: matches ? activeRound : null };
		}
		return NO_GOAL_AUTHORITY;
	}

	function persistGoal(goal: GoalSnapshot | undefined): void {
		if (!session) throw new Error("goal session is unavailable");
		saveGoalState(session, goal);
	}

	function resetNoProgressStreak(): void {
		noProgressStreak = 0;
		progressStreakRef = undefined;
	}

	function resetProgressTracking(): void {
		progressBaseline = undefined;
		resetNoProgressStreak();
	}

	function notifyGoal(content: string, details?: Readonly<Record<string, unknown>>): void {
		const notifications = featureContext?.notifications;
		if (!notifications) return;
		try {
			const result = notifications.notify({
				source: "goal",
				content,
				...(details === undefined ? {} : { details }),
			});
			void Promise.resolve(result).catch(() => {});
		} catch {
			// Notification delivery is best-effort; state handling must still complete.
		}
	}

	function rollbackRoundStart(marker: GoalRoundMarker, previous: GoalSnapshot, startGeneration: number): void {
		if (activeRound === marker) activeRound = null;
		if (pendingRound?.marker === marker) pendingRound = undefined;
		if (progressBaseline?.goalId === marker.goalId) progressBaseline = undefined;
		currentOrigin = "system";
		if (disposed) return;
		state.activation = "disarmed";
		const current = state.goal;
		const matches =
			current !== undefined &&
			current.id === marker.goalId &&
			current.revision === marker.revision &&
			current.roundsStarted === marker.round;
		if (!matches || !session) return;
		const currentSession = session;
		try {
			if (currentSession.generation !== startGeneration) return;
			saveGoalState(currentSession, previous);
			state.goal = cloneGoal(previous);
		} catch {
			try {
				state.goal = loadGoalState(currentSession);
			} catch {
				state.goal = undefined;
			}
		}
	}

	function scheduleAutoRound(): void {
		if (disposed || options.autoRound === false) return;
		if (roundTimer !== undefined || activeRound !== null) return;
		if (!session || !featureContext) return;
		const goal = state.goal;
		if (!goal || goal.phase !== "active" || state.activation !== "armed") return;
		if (goal.roundsStarted >= goal.maxGoalRounds) return;
		if (hasBlockingQuestion(session)) return;
		const previous = cloneGoal(goal);
		const startGeneration = session.generation;
		let next: GoalSnapshot;
		try {
			next = startGoalRoundSnapshot(goal);
			saveGoalState(session, next);
		} catch {
			return;
		}
		state.goal = next;
		const marker: GoalRoundMarker = {
			goalId: next.id,
			revision: next.revision,
			round: next.roundsStarted,
		};
		activeRound = marker;
		pendingRound = { previous, marker, startGeneration };
		const prompt = renderGoalRoundPrompt(next, next.roundsStarted);
		const feature = featureContext;
		roundTimer = setTimeout(() => {
			roundTimer = undefined;
			if (pendingRound?.marker === marker) pendingRound = undefined;
			if (disposed) {
				activeRound = null;
				return;
			}
			if (featureContext !== feature) {
				rollbackRoundStart(marker, previous, startGeneration);
				return;
			}
			try {
				progressBaseline = tryCaptureProgressBaseline(feature.session, next.id);
				const started = feature.session.prompt(prompt, {
					origin: "goal-round",
					goalRound: { round: marker.round, maxGoalRounds: next.maxGoalRounds, objective: next.objective },
				});
				void Promise.resolve(started).catch(() => {
					rollbackRoundStart(marker, previous, startGeneration);
				});
			} catch {
				rollbackRoundStart(marker, previous, startGeneration);
			}
		}, 0);
		roundTimer.unref?.();
	}

	function clearPendingRound(): void {
		if (roundTimer !== undefined) {
			clearTimeout(roundTimer);
			roundTimer = undefined;
		}
		pendingRound = undefined;
		activeRound = null;
	}

	function formatGoalNotification(title: string): string {
		return state.goal
			? renderGoalStatus(title, state.goal, state.activation)
			: `No goal is currently set.\n${GOAL_USAGE}`;
	}

	function commitGoal(goal: GoalSnapshot | undefined, activation: GoalActivation): void {
		persistGoal(goal);
		state.goal = goal ? cloneGoal(goal) : undefined;
		state.activation = activation;
	}

	function handleGoalCommand(commandContext: CommandContext): void {
		const command = parseGoalCommand(commandContext.args);
		try {
			if (command.kind === "show") {
				commandContext.notify(formatGoalNotification("Goal"), "info");
				return;
			}
			if (commandContext.origin !== "direct-human") {
				throw new GoalError(
					"GOAL_TOOL_AUTHORITY_REQUIRED",
					"goal commands require a direct human turn on a top-level agent",
				);
			}
			if (command.kind === "invalid-edit") {
				commandContext.notify(`Goal editing requires a replacement objective.\n${GOAL_USAGE}`, "error");
				return;
			}
			if (command.kind === "clear") {
				if (!state.goal) {
					commandContext.notify("No goal to clear.", "info");
					return;
				}
				commitGoal(undefined, "disarmed");
				clearPendingRound();
				resetProgressTracking();
				commandContext.notify("Goal cleared.", "info");
				options.onGoalInvalidated?.("cleared");
				return;
			}
			if (command.kind === "create") {
				if (state.goal && state.goal.phase !== "complete") {
					throw new GoalError("GOAL_ALREADY_EXISTS", `goal "${state.goal.id}" already exists`);
				}
				const hadGoal = state.goal !== undefined;
				const goal = createGoalSnapshot(command.objective);
				commitGoal(goal, "armed");
				resetProgressTracking();
				commandContext.notify(formatGoalNotification("Goal created"), "info");
				if (hadGoal) options.onGoalInvalidated?.("created");
				scheduleAutoRound();
				return;
			}
			if (!state.goal) {
				commandContext.notify(
					`No goal is currently set; /goal ${command.kind} requires one. ${GOAL_USAGE}`,
					"error",
				);
				return;
			}
			if (command.kind === "edit") {
				const current = requireGoal(state);
				const edited = editGoalSnapshot(current, { objective: command.objective });
				commitGoal(edited, state.activation);
				resetNoProgressStreak();
				commandContext.notify(formatGoalNotification("Goal updated"), "info");
				options.onGoalInvalidated?.("edited");
				scheduleAutoRound();
				return;
			}
			if (command.kind === "pause") {
				const current = requireGoal(state);
				const paused = pauseGoalSnapshot(current);
				commitGoal(paused, "disarmed");
				clearPendingRound();
				resetProgressTracking();
				commandContext.notify(formatGoalNotification("Goal paused"), "info");
				const pausedState = state.goal;
				if (currentOrigin !== "system")
					setImmediate(() => {
						if (!disposed && state.goal === pausedState && currentOrigin !== "system")
							void session?.abort().catch(() => {});
					});
				return;
			}
			if (command.kind === "resume") {
				const current = requireGoal(state);
				const resumed = resumeGoalSnapshot(current);
				commitGoal(resumed, "armed");
				resetProgressTracking();
				commandContext.notify(formatGoalNotification("Goal resumed"), "info");
				scheduleAutoRound();
			}
		} catch (error) {
			commandContext.notify(`Error: ${goalErrorText(error)}`, "error");
		}
	}

	function reportPersistenceFailure(message: string): void {
		lastError = message;
		notifyGoal(message);
	}

	function handleUnsuccessfulSettlement(failureReason: string | undefined): void {
		clearPendingRound();
		resetProgressTracking();
		const current = state.goal;
		// Any active goal must stop auto-scheduling after a failed direct-human/goal-round run.
		if (failureReason !== undefined) lastError = failureReason;
		if (current?.phase === "active") {
			try {
				const paused = pauseGoalSnapshot(current);
				commitGoal(paused, "disarmed");
				return;
			} catch (error) {
				state.activation = "disarmed";
				const persistenceMessage = `Goal pause could not be persisted: ${goalErrorText(error)}`;
				reportPersistenceFailure(
					failureReason !== undefined ? `${failureReason}; ${persistenceMessage}` : persistenceMessage,
				);
				return;
			}
		}
		state.activation = "disarmed";
	}

	function pauseActiveGoalWithReason(
		current: GoalSnapshot,
		reason: string,
		notificationContent: string,
		details?: Readonly<Record<string, unknown>>,
	): void {
		clearPendingRound();
		progressBaseline = undefined;
		try {
			const paused = pauseGoalSnapshot(current, Date.now(), reason);
			commitGoal(paused, "disarmed");
			resetProgressTracking();
			notifyGoal(notificationContent, details);
		} catch (error) {
			state.activation = "disarmed";
			resetProgressTracking();
			const persistenceMessage = `Goal pause could not be persisted: ${goalErrorText(error)}`;
			reportPersistenceFailure(`${persistenceMessage}; ${notificationContent}`);
		}
	}

	function handleCompletedSettlement(): void {
		const current = state.goal;
		const pendingAutoRound = roundTimer !== undefined || pendingRound !== undefined;
		if (!pendingAutoRound && current && current.phase === "active" && state.activation === "armed") {
			if (current.roundsStarted >= current.maxGoalRounds) {
				const remainingRounds = Math.max(0, current.maxGoalRounds - current.roundsStarted);
				pauseActiveGoalWithReason(
					current,
					"budget-exhausted",
					`Goal paused: budget-exhausted after ${current.roundsStarted}/${current.maxGoalRounds} automatic rounds (${remainingRounds} remaining). Remaining work is not completed; raise max_goal_rounds with goal action=edit and then resume to continue.`,
					{
						pauseReason: "budget-exhausted",
						roundsStarted: current.roundsStarted,
						maxGoalRounds: current.maxGoalRounds,
						remainingRounds,
					},
				);
				return;
			}
			const baseline = progressBaseline;
			progressBaseline = undefined;
			if (baseline && baseline.goalId === current.id && session) {
				if (
					progressStreakRef &&
					(progressStreakRef.goalId !== current.id || progressStreakRef.revision !== current.revision)
				) {
					noProgressStreak = 0;
				}
				const progressed = evaluateRoundProgress(session, baseline);
				if (progressed) {
					noProgressStreak = 0;
					progressStreakRef = { goalId: current.id, revision: current.revision };
				} else {
					noProgressStreak += 1;
					progressStreakRef = { goalId: current.id, revision: current.revision };
					if (noProgressStreak >= NO_PROGRESS_ROUND_LIMIT) {
						const remainingRounds = Math.max(0, current.maxGoalRounds - current.roundsStarted);
						pauseActiveGoalWithReason(
							current,
							"no-progress",
							`Goal paused: no-progress after ${NO_PROGRESS_ROUND_LIMIT} consecutive rounds without a new tool call/result or different visible assistant text. Progress: ${current.roundsStarted}/${current.maxGoalRounds} automatic rounds used, ${remainingRounds} remaining. Remaining work is not completed; review the objective and resume when there is a concrete next step.`,
							{
								pauseReason: "no-progress",
								roundsStarted: current.roundsStarted,
								maxGoalRounds: current.maxGoalRounds,
								remainingRounds,
								consecutiveNoProgress: noProgressStreak,
							},
						);
						return;
					}
				}
			}
		} else {
			progressBaseline = undefined;
		}
		scheduleAutoRound();
	}

	function suspendForSessionSwitch(reason?: string): boolean {
		if (disposed || !session) return false;
		const pauseReason = typeof reason === "string" && reason.trim().length > 0 ? reason.trim() : "session-switch";
		const current = state.goal;
		const pending = pendingRound;
		if (roundTimer !== undefined) {
			clearTimeout(roundTimer);
			roundTimer = undefined;
		}
		activeRound = null;
		pendingRound = undefined;
		progressBaseline = undefined;
		if (pending) {
			const pendingMatchesCurrent =
				current !== undefined &&
				current.id === pending.marker.goalId &&
				current.revision === pending.marker.revision &&
				current.roundsStarted === pending.marker.round;
			const base = pendingMatchesCurrent ? pending.previous : current;
			if (base && base.phase === "active") {
				try {
					const paused = pauseGoalSnapshot(base, Date.now(), pauseReason);
					persistGoal(paused);
					state.goal = cloneGoal(paused);
					state.activation = "disarmed";
					resetProgressTracking();
					notifyGoal(renderGoalStatus("Goal paused", paused, "disarmed"), {
						pauseReason,
						roundsStarted: paused.roundsStarted,
						maxGoalRounds: paused.maxGoalRounds,
						remainingRounds: Math.max(0, paused.maxGoalRounds - paused.roundsStarted),
						pendingRoundCancelled: true,
					});
					return true;
				} catch (error) {
					state.activation = "disarmed";
					resetProgressTracking();
					try {
						state.goal = loadGoalState(session);
					} catch {
						state.goal = cloneGoal(base);
					}
					reportPersistenceFailure(`Goal pause could not be persisted: ${goalErrorText(error)}`);
					return true;
				}
			}
		}
		if (current && current.phase === "active") {
			try {
				const paused = pauseGoalSnapshot(current, Date.now(), pauseReason);
				persistGoal(paused);
				state.goal = cloneGoal(paused);
				state.activation = "disarmed";
				resetProgressTracking();
				notifyGoal(renderGoalStatus("Goal paused", paused, "disarmed"), {
					pauseReason,
					roundsStarted: paused.roundsStarted,
					maxGoalRounds: paused.maxGoalRounds,
					remainingRounds: Math.max(0, paused.maxGoalRounds - paused.roundsStarted),
				});
				return true;
			} catch (error) {
				state.activation = "disarmed";
				resetProgressTracking();
				reportPersistenceFailure(`Goal pause could not be persisted: ${goalErrorText(error)}`);
				return true;
			}
		}
		resetProgressTracking();
		state.activation = "disarmed";
		return false;
	}

	function eventMatchesSessionGeneration(event: { readonly generation?: unknown }): boolean {
		if (!session) return false;
		return (
			typeof event.generation === "number" &&
			Number.isFinite(event.generation) &&
			event.generation === session.generation
		);
	}

	const feature: GoalFeature = {
		id: GOAL_FEATURE_ID,
		register(context: FeatureContext): void {
			disposed = false;
			featureContext = context;
			session = context.session;
			state.goal = loadGoalState(context.session);
			state.activation = "disarmed";
			currentOrigin = "system";
			activeRound = null;
			pendingRound = undefined;
			resetProgressTracking();
			lastError = undefined;
			context.tools.register(
				createGoalToolRegistration({
					state,
					authority,
					persist: (goal) => persistGoal(goal),
					...(options.onGoalInvalidated === undefined ? {} : { onInvalidated: options.onGoalInvalidated }),
				}),
			);
			context.commands.register({
				name: GOAL_COMMAND_NAME,
				description: "Show or manage the persisted goal",
				handler(_args, commandContext) {
					handleGoalCommand(commandContext);
				},
			});
			unsubscribes.push(
				context.events.subscribe((event) => {
					if (event.type === "turn_start") {
						if (!eventMatchesSessionGeneration(event)) return;
						currentOrigin = event.origin;
						if (session) {
							if (event.origin === "direct-human") {
								progressBaseline = tryCaptureProgressBaseline(session, state.goal?.id ?? "");
							} else if (
								event.origin === "goal-round" &&
								(!progressBaseline || progressBaseline.goalId !== state.goal?.id)
							) {
								progressBaseline = tryCaptureProgressBaseline(session, state.goal?.id ?? "");
							}
						}
						return;
					}
					if (event.type === "session_lifecycle") {
						if (!eventMatchesSessionGeneration(event)) return;
						if (event.action === "fork" || event.action === "tree" || event.action === "resume") {
							clearPendingRound();
							resetProgressTracking();
							state.activation = "disarmed";
							currentOrigin = "system";
							if (session) {
								try {
									state.goal = loadGoalState(session);
								} catch {
									// Keep the in-memory snapshot; activation is still disarmed.
								}
							}
						}
						return;
					}
					if (event.type === "agent_settled") {
						if (!eventMatchesSessionGeneration(event)) return;
						const settledOrigin = event.origin ?? currentOrigin;
						currentOrigin = "system";
						activeRound = null;
						const rawOutcome = (event as { outcome?: unknown }).outcome;
						const outcome =
							typeof rawOutcome === "string" && rawOutcome.length > 0
								? rawOutcome
								: event.aborted
									? "aborted"
									: "empty";
						if (settledOrigin !== "direct-human" && settledOrigin !== "goal-round") {
							progressBaseline = undefined;
							return;
						}
						if (!event.aborted && outcome === "completed") {
							lastError = undefined;
							handleCompletedSettlement();
							return;
						}
						const rawError = (event as { error?: unknown }).error;
						const failureReason =
							typeof rawError === "string" && rawError.trim().length > 0
								? rawError.trim()
								: outcome === "error" || outcome === "aborted" || outcome === "empty"
									? `Goal round ended with outcome ${outcome}`
									: "Goal round ended with an unknown outcome";
						handleUnsuccessfulSettlement(failureReason);
					}
				}),
			);
		},
		dispose(): void {
			disposed = true;
			clearPendingRound();
			while (unsubscribes.length > 0) {
				const unsubscribe = unsubscribes.pop();
				if (unsubscribe) {
					try {
						void Promise.resolve(unsubscribe()).catch(() => {});
					} catch {
						// Best-effort cleanup.
					}
				}
			}
			featureContext = undefined;
			session = undefined;
			state.goal = undefined;
			state.activation = "disarmed";
			currentOrigin = "system";
			resetProgressTracking();
			lastError = undefined;
		},
		getGoal(): GoalSnapshot | undefined {
			return state.goal ? cloneGoal(state.goal) : undefined;
		},
		getActivation(): GoalActivation {
			return state.activation;
		},
		getLastError(): string | undefined {
			return lastError;
		},
		reload(): void {
			clearPendingRound();
			resetProgressTracking();
			if (!session) return;
			state.goal = loadGoalState(session);
			state.activation = "disarmed";
			currentOrigin = "system";
			lastError = undefined;
		},
		suspendForSessionSwitch,
	};
	return feature;
}
