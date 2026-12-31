// Goal tool contract: closed JSON Schema, CAS/authority rules and result shape.

import type { ToolRegistration, ToolResult } from "@physgo/contracts";
import {
	auditBase,
	BLOCKED_AFTER_CONSECUTIVE_ROUNDS,
	blockGoalSnapshot,
	cloneGoal,
	completeGoalSnapshot,
	createGoalSnapshot,
	DEFAULT_MAX_GOAL_ROUNDS,
	editGoalSnapshot,
	GOAL_TOOL_NAME,
	type GoalActivation,
	GoalError,
	type GoalSnapshot,
	type GoalToolDetails,
	goalToolValue,
	pauseGoalSnapshot,
	resumeGoalSnapshot,
} from "./model.ts";

export const GOAL_TOOL_PARAMETERS: Readonly<Record<string, unknown>> = {
	type: "object",
	additionalProperties: false,
	properties: {
		action: {
			type: "string",
			enum: ["read", "create", "edit", "pause", "resume", "complete", "blocked"],
			description: "read current goal; create a goal; edit/pause/resume/complete/blocked the existing goal.",
		},
		objective: { type: "string", description: "Objective for create/edit." },
		max_goal_rounds: {
			type: "number",
			description: `Positive safe-integer round cap for create/edit; default ${DEFAULT_MAX_GOAL_ROUNDS}.`,
		},
		goal_id: {
			type: "string",
			description: "Exact goal id returned by action=read (required for mutations other than create).",
		},
		revision: {
			type: "number",
			description: "Exact positive revision returned by action=read (required for mutations other than create).",
		},
		blocked_reason: {
			type: "string",
			description: "Concrete blocking condition; required for action=blocked.",
		},
	},
	required: ["action"],
};

export const GOAL_TOOL_DESCRIPTION =
	"Manage the single persisted same-session goal. Actions: read, create, edit, pause, resume, complete, blocked. " +
	"Reserve for directly authorized persistent goals. Never create for internal plans or a routine calculation. " +
	"Read the exact goal_id and revision before mutations. create/edit/pause/resume require a direct human turn; " +
	"complete/blocked are also allowed in the exact current goal round. The model cannot resume a paused goal; " +
	"a human /goal resume does that. blocked requires a concrete blocked_reason and, in a goal round, at least " +
	`${BLOCKED_AFTER_CONSECUTIVE_ROUNDS} admitted goal rounds in the current audit. ` +
	"After complete or blocked, write the user-facing final report in your next response.";

export interface GoalToolState {
	goal?: GoalSnapshot;
	activation: GoalActivation;
}

export interface GoalRoundMarker {
	goalId: string;
	revision: number;
	round: number;
}

export interface GoalToolAuthority {
	/** True only for a top-level direct human turn. */
	readonly directHuman: boolean;
	/** Present only while an admitted goal round is active. */
	readonly goalRound?: GoalRoundMarker | null;
}

export const NO_GOAL_AUTHORITY: GoalToolAuthority = { directHuman: false, goalRound: null };

export interface ExecuteGoalOptions {
	readonly state: GoalToolState;
	readonly input: unknown;
	readonly authority?: GoalToolAuthority;
	readonly persist?: (goal: GoalSnapshot | undefined) => void;
	readonly onInvalidated?: (change: "created" | "edited" | "cleared" | "completed" | "blocked") => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const GOAL_INPUT_KEYS = new Set(["action", "objective", "max_goal_rounds", "goal_id", "revision", "blocked_reason"]);

function toGoalError(error: unknown): GoalError {
	if (error instanceof GoalError) return error;
	return new GoalError("GOAL_ERROR", error instanceof Error ? error.message : String(error));
}

function requireGoal(state: GoalToolState): GoalSnapshot {
	if (!state.goal) throw new GoalError("GOAL_NOT_FOUND", "no current goal");
	return state.goal;
}

function requireCurrentRef(state: GoalToolState, ref: { id: string; revision: number }): GoalSnapshot {
	const current = requireGoal(state);
	if (ref.id !== current.id || ref.revision !== current.revision) {
		throw new GoalError(
			"GOAL_STALE_REVISION",
			`stale goal ref "${ref.id}" revision ${ref.revision}; current is "${current.id}" revision ${current.revision}`,
		);
	}
	return current;
}

function parseRef(params: Record<string, unknown>): { id: string; revision: number } {
	const id = params.goal_id;
	const revision = params.revision;
	if (
		typeof id !== "string" ||
		id.length === 0 ||
		id !== id.trim() ||
		typeof revision !== "number" ||
		!Number.isSafeInteger(revision) ||
		revision < 1
	) {
		throw new GoalError(
			"GOAL_TOOL_INVALID_UPDATE",
			"goal_id must be non-empty and revision must be a positive safe integer",
		);
	}
	return { id, revision };
}

function requireDirectHuman(authority: GoalToolAuthority): void {
	if (!authority.directHuman) {
		throw new GoalError(
			"GOAL_TOOL_AUTHORITY_REQUIRED",
			"this goal operation requires a direct human turn on a top-level agent",
		);
	}
}

function matchingGoalRound(state: GoalToolState, authority: GoalToolAuthority): boolean {
	const round = authority.goalRound;
	return (
		round !== null &&
		round !== undefined &&
		state.goal !== undefined &&
		state.goal.phase === "active" &&
		round.goalId === state.goal.id &&
		round.revision === state.goal.revision &&
		round.round === state.goal.roundsStarted
	);
}

function completionAuthority(state: GoalToolState, authority: GoalToolAuthority): "direct-human" | "goal-round" {
	if (authority.directHuman) return "direct-human";
	if (matchingGoalRound(state, authority)) return "goal-round";
	throw new GoalError(
		"GOAL_TOOL_AUTHORITY_REQUIRED",
		"complete and blocked require a direct human turn or the exact current goal round",
	);
}

function successResult(state: GoalToolState): ToolResult {
	const value = goalToolValue(state.goal, state.activation);
	return {
		content: [{ type: "text", text: JSON.stringify(value) }],
		details: { value } satisfies GoalToolDetails,
	};
}

function errorResult(state: GoalToolState, error: unknown): ToolResult {
	const goalError = toGoalError(error);
	const prefixed = goalError.message.startsWith(`${goalError.code}:`)
		? goalError.message
		: `${goalError.code}: ${goalError.message}`;
	return {
		isError: true,
		content: [{ type: "text", text: `Error: ${prefixed}` }],
		details: {
			value: goalToolValue(state.goal, state.activation),
			error: { code: goalError.code, message: goalError.message },
		} satisfies GoalToolDetails,
	};
}

/** Apply one model tool call to the in-memory state atomically: persist failure rolls back. */
export function executeGoalTool(options: ExecuteGoalOptions): ToolResult {
	const { state, input } = options;
	const authority = options.authority ?? NO_GOAL_AUTHORITY;
	const persist = (): void => {
		options.persist?.(state.goal ? cloneGoal(state.goal) : undefined);
	};
	const params = isRecord(input) ? input : {};
	const unknownKeys = Object.keys(params).filter((key) => !GOAL_INPUT_KEYS.has(key));
	if (unknownKeys.length > 0) {
		return errorResult(
			state,
			new GoalError("GOAL_TOOL_INVALID_UPDATE", `unknown field(s): ${unknownKeys.join(", ")}`),
		);
	}
	const action = params.action;
	const previousGoal = state.goal ? cloneGoal(state.goal) : undefined;
	const previousActivation = state.activation;
	try {
		if (action === "read") return successResult(state);
		if (action === "create") {
			requireDirectHuman(authority);
			if (state.goal && state.goal.phase !== "complete") {
				throw new GoalError(
					"GOAL_ALREADY_EXISTS",
					`goal "${state.goal.id}" already exists with phase "${state.goal.phase}"`,
				);
			}
			state.goal = createGoalSnapshot(params.objective, params.max_goal_rounds);
			state.activation = "armed";
			persist();
			if (previousGoal) options.onInvalidated?.("created");
			return successResult(state);
		}
		if (action === "edit") {
			requireDirectHuman(authority);
			const current = requireCurrentRef(state, parseRef(params));
			const changes: { objective?: unknown; maxGoalRounds?: unknown } = {};
			if (params.objective !== undefined && params.objective !== "") changes.objective = params.objective;
			if (params.max_goal_rounds !== undefined && params.max_goal_rounds !== 0) {
				changes.maxGoalRounds = params.max_goal_rounds;
			}
			state.goal = editGoalSnapshot(current, changes);
			persist();
			options.onInvalidated?.("edited");
			return successResult(state);
		}
		if (action === "pause") {
			requireDirectHuman(authority);
			state.goal = pauseGoalSnapshot(requireCurrentRef(state, parseRef(params)));
			state.activation = "disarmed";
			persist();
			return successResult(state);
		}
		if (action === "resume") {
			requireDirectHuman(authority);
			const current = requireCurrentRef(state, parseRef(params));
			if (current.phase === "paused") {
				throw new GoalError(
					"GOAL_TOOL_RESUME_PAUSED",
					"the model cannot resume a paused goal; the user must resume it",
				);
			}
			if (current.phase === "active" && state.activation === "armed") {
				throw new GoalError("GOAL_INVALID_TRANSITION", `goal "${current.id}" is already active and armed`);
			}
			state.goal = resumeGoalSnapshot(current);
			state.activation = "armed";
			persist();
			return successResult(state);
		}
		if (action === "complete") {
			completionAuthority(state, authority);
			state.goal = completeGoalSnapshot(requireCurrentRef(state, parseRef(params)));
			state.activation = "disarmed";
			persist();
			options.onInvalidated?.("completed");
			return successResult(state);
		}
		if (action === "blocked") {
			const auth = completionAuthority(state, authority);
			const ref = parseRef(params);
			const reasonText = params.blocked_reason;
			if (typeof reasonText !== "string" || reasonText.trim().length === 0) {
				throw new GoalError("GOAL_TOOL_INVALID_UPDATE", "blocked_reason is required with action blocked");
			}
			if (auth === "goal-round") {
				const current = requireCurrentRef(state, ref);
				const auditRounds = current.roundsStarted - auditBase(current);
				if (auditRounds < BLOCKED_AFTER_CONSECUTIVE_ROUNDS) {
					throw new GoalError(
						"GOAL_TOOL_BLOCK_THRESHOLD",
						`blocked requires at least ${BLOCKED_AFTER_CONSECUTIVE_ROUNDS} consecutive goal rounds since the current audit started; current count is ${auditRounds}`,
					);
				}
			}
			state.goal = blockGoalSnapshot(requireCurrentRef(state, ref), {
				code: "model-reported",
				message: reasonText.trim(),
			});
			state.activation = "disarmed";
			persist();
			options.onInvalidated?.("blocked");
			return successResult(state);
		}
		throw new GoalError("GOAL_TOOL_INVALID_UPDATE", `unknown goal action: ${String(action)}`);
	} catch (error) {
		state.goal = previousGoal;
		state.activation = previousActivation;
		return errorResult(state, error);
	}
}

export function createGoalToolRegistration(options: {
	state: GoalToolState;
	authority?: () => GoalToolAuthority;
	persist?: (goal: GoalSnapshot | undefined) => void;
	onInvalidated?: (change: "created" | "edited" | "cleared" | "completed" | "blocked") => void;
}): ToolRegistration {
	return {
		name: GOAL_TOOL_NAME,
		label: "Goal",
		description: GOAL_TOOL_DESCRIPTION,
		promptSnippet: "Track one long-running objective with the user’s authorization.",
		parameters: GOAL_TOOL_PARAMETERS,
		executionMode: "sequential",
		execute(_context, input) {
			return executeGoalTool({
				state: options.state,
				input,
				authority: options.authority?.(),
				...(options.persist === undefined ? {} : { persist: options.persist }),
				...(options.onInvalidated === undefined ? {} : { onInvalidated: options.onInvalidated }),
			});
		},
	};
}
