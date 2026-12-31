/**
 * Pure same-session goal model, validation, transitions and prompt text.
 * No filesystem, network, configuration or Pi runtime calls.
 */

import { randomUUID } from "node:crypto";
import type { SessionBranchEntry } from "@physgo/contracts";

export const GOAL_TOOL_NAME = "goal";
export const GOAL_COMMAND_NAME = "goal";
export const GOAL_STATE_ENTRY = "goal-state";
export const GOAL_ROUND_MESSAGE = "goal-round";
export const DEFAULT_MAX_GOAL_ROUNDS = 40;
export const BLOCKED_AFTER_CONSECUTIVE_ROUNDS = 3;
export const NO_PROGRESS_ROUND_LIMIT = 3;

export type GoalPhase = "active" | "paused" | "blocked" | "complete";
export type GoalActivation = "armed" | "disarmed";

export interface GoalBlockReason {
	code: string;
	message: string;
}

export interface GoalSnapshot {
	id: string;
	revision: number;
	objective: string;
	phase: GoalPhase;
	maxGoalRounds: number;
	roundsStarted: number;
	createdAt: number;
	updatedAt: number;
	blockedReason?: GoalBlockReason;
	/** First admitted round of the current blocked audit (persisted). */
	blockedAuditStartRound?: number;
	/** Why the goal was paused, when known (persisted, non-empty). */
	pauseReason?: string;
}

export interface GoalStateEntry {
	goal: GoalSnapshot | null;
}

export interface GoalView {
	id: string;
	revision: number;
	objective: string;
	phase: GoalPhase;
	roundsStarted: number;
	maxGoalRounds: number;
	blockedReason?: GoalBlockReason;
	pauseReason?: string;
}

export type GoalToolValue = { goal: null } | { goal: GoalView; activation: GoalActivation };

export interface GoalToolDetails {
	value: GoalToolValue;
	error?: { code: string; message: string };
}

export interface GoalRoundDetails {
	goalId: string;
	revision: number;
	round: number;
	maxGoalRounds: number;
	objective: string;
}

export class GoalError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(`${code}: ${message}`);
		this.name = "GoalError";
		this.code = code;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isGoalSnapshot(value: unknown): value is GoalSnapshot {
	if (!isRecord(value)) return false;
	const phases: readonly string[] = ["active", "paused", "blocked", "complete"];
	if (typeof value.id !== "string" || value.id.length === 0) return false;
	if (typeof value.revision !== "number" || !Number.isSafeInteger(value.revision) || value.revision < 1) return false;
	if (typeof value.objective !== "string" || value.objective.trim().length === 0) return false;
	if (typeof value.phase !== "string" || !phases.includes(value.phase)) return false;
	if (
		typeof value.maxGoalRounds !== "number" ||
		!Number.isSafeInteger(value.maxGoalRounds) ||
		value.maxGoalRounds < 1
	) {
		return false;
	}
	if (
		typeof value.roundsStarted !== "number" ||
		!Number.isSafeInteger(value.roundsStarted) ||
		value.roundsStarted < 0
	) {
		return false;
	}
	if (typeof value.createdAt !== "number" || !Number.isFinite(value.createdAt)) return false;
	if (typeof value.updatedAt !== "number" || !Number.isFinite(value.updatedAt)) return false;
	if (value.blockedReason !== undefined) {
		if (!isRecord(value.blockedReason)) return false;
		if (typeof value.blockedReason.code !== "string" || !isBlockCode(value.blockedReason.code)) return false;
		if (typeof value.blockedReason.message !== "string" || value.blockedReason.message.trim().length === 0)
			return false;
	}
	if (value.blockedAuditStartRound !== undefined) {
		if (
			typeof value.blockedAuditStartRound !== "number" ||
			!Number.isSafeInteger(value.blockedAuditStartRound) ||
			value.blockedAuditStartRound < 0
		) {
			return false;
		}
	}
	if (value.pauseReason !== undefined) {
		if (typeof value.pauseReason !== "string" || value.pauseReason.trim().length === 0) return false;
	}
	return true;
}

function isBlockCode(value: string): boolean {
	return /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value);
}

export function cloneGoal(goal: GoalSnapshot): GoalSnapshot {
	return {
		...goal,
		...(goal.blockedReason ? { blockedReason: { ...goal.blockedReason } } : {}),
	};
}

export function resolveObjective(value: unknown): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new GoalError("GOAL_INVALID_OBJECTIVE", "goal objective must be a non-empty string");
	}
	return value.trim();
}

export function resolveMaxGoalRounds(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
		throw new GoalError("GOAL_INVALID_MAX_ROUNDS", "max_goal_rounds must be a positive safe integer");
	}
	return value;
}

export function resolveBlockReason(reason: unknown): GoalBlockReason {
	if (!isRecord(reason)) {
		throw new GoalError("GOAL_INVALID_BLOCK_REASON", "goal block reason requires a code and non-empty message");
	}
	const code = reason.code;
	const message = reason.message;
	if (typeof code !== "string" || !isBlockCode(code) || typeof message !== "string" || message.trim().length === 0) {
		throw new GoalError(
			"GOAL_INVALID_BLOCK_REASON",
			"goal block reason requires a lower-kebab-case code and a non-empty message",
		);
	}
	return { code, message: message.trim() };
}

export function resolvePauseReason(reason: unknown): string {
	if (typeof reason !== "string" || reason.trim().length === 0) {
		throw new GoalError("GOAL_INVALID_PAUSE_REASON", "pause reason must be a non-empty string");
	}
	return reason.trim();
}

export function auditBase(goal: GoalSnapshot): number {
	return typeof goal.blockedAuditStartRound === "number" ? goal.blockedAuditStartRound : 0;
}

function mutatedTime(current: GoalSnapshot | undefined, now: number): number {
	const safeNow = Number.isFinite(now) ? now : Date.now();
	return Math.max(safeNow, current?.updatedAt ?? 0);
}

export function createGoalSnapshot(
	objectiveValue: unknown,
	maxRoundsValue?: unknown,
	now = Date.now(),
	id = `goal-${randomUUID()}`,
): GoalSnapshot {
	const objective = resolveObjective(objectiveValue);
	const maxGoalRounds = maxRoundsValue === undefined ? DEFAULT_MAX_GOAL_ROUNDS : resolveMaxGoalRounds(maxRoundsValue);
	const timestamp = Number.isFinite(now) ? now : Date.now();
	return {
		id,
		revision: 1,
		objective,
		phase: "active",
		maxGoalRounds,
		roundsStarted: 0,
		createdAt: timestamp,
		updatedAt: timestamp,
		blockedAuditStartRound: 0,
	};
}

export function editGoalSnapshot(
	current: GoalSnapshot,
	changes: { objective?: unknown; maxGoalRounds?: unknown },
	now = Date.now(),
): GoalSnapshot {
	const objective = changes.objective === undefined ? undefined : resolveObjective(changes.objective);
	const maxGoalRounds = changes.maxGoalRounds === undefined ? undefined : resolveMaxGoalRounds(changes.maxGoalRounds);
	if (objective === undefined && maxGoalRounds === undefined) {
		throw new GoalError("GOAL_INVALID_EDIT", "goal edit requires objective and/or max_goal_rounds");
	}
	const objectiveChanged = objective !== undefined && objective !== current.objective;
	const next: GoalSnapshot = {
		...cloneGoal(current),
		revision: current.revision + 1,
		objective: objective ?? current.objective,
		maxGoalRounds: maxGoalRounds ?? current.maxGoalRounds,
		updatedAt: mutatedTime(current, now),
		blockedAuditStartRound: objectiveChanged ? current.roundsStarted : auditBase(current),
	};
	delete next.pauseReason;
	return next;
}

export function pauseGoalSnapshot(current: GoalSnapshot, now = Date.now(), reason?: unknown): GoalSnapshot {
	if (current.phase !== "active") {
		throw new GoalError(
			"GOAL_INVALID_TRANSITION",
			`cannot pause goal "${current.id}" from phase "${current.phase}"; expected active`,
		);
	}
	const next = cloneGoal(current);
	delete next.blockedReason;
	delete next.pauseReason;
	next.phase = "paused";
	if (reason !== undefined) next.pauseReason = resolvePauseReason(reason);
	next.revision = current.revision + 1;
	next.updatedAt = mutatedTime(current, now);
	next.blockedAuditStartRound = auditBase(current);
	return next;
}

export function resumeGoalSnapshot(current: GoalSnapshot, now = Date.now()): GoalSnapshot {
	if (current.phase === "complete") {
		throw new GoalError("GOAL_INVALID_TRANSITION", `cannot resume goal "${current.id}" from phase "complete"`);
	}
	if (current.roundsStarted >= current.maxGoalRounds) {
		throw new GoalError(
			"GOAL_INVALID_TRANSITION",
			`goal "${current.id}" exhausted ${current.maxGoalRounds} goal rounds; increase max_goal_rounds before resuming`,
		);
	}
	const next = cloneGoal(current);
	delete next.blockedReason;
	delete next.pauseReason;
	next.phase = "active";
	next.revision = current.revision + 1;
	next.updatedAt = mutatedTime(current, now);
	next.blockedAuditStartRound = current.phase === "blocked" ? current.roundsStarted : auditBase(current);
	return next;
}

export function completeGoalSnapshot(current: GoalSnapshot, now = Date.now()): GoalSnapshot {
	if (current.phase === "complete") {
		throw new GoalError("GOAL_INVALID_TRANSITION", `goal "${current.id}" is already complete`);
	}
	const next = cloneGoal(current);
	delete next.blockedReason;
	delete next.pauseReason;
	next.phase = "complete";
	next.revision = current.revision + 1;
	next.updatedAt = mutatedTime(current, now);
	next.blockedAuditStartRound = auditBase(current);
	return next;
}

export function blockGoalSnapshot(
	current: GoalSnapshot,
	reason: GoalBlockReason | unknown,
	now = Date.now(),
): GoalSnapshot {
	if (current.phase !== "active") {
		throw new GoalError(
			"GOAL_INVALID_TRANSITION",
			`cannot block goal "${current.id}" from phase "${current.phase}"; expected active`,
		);
	}
	const validated = resolveBlockReason(reason);
	const next = cloneGoal(current);
	delete next.pauseReason;
	next.phase = "blocked";
	next.blockedReason = validated;
	next.revision = current.revision + 1;
	next.updatedAt = mutatedTime(current, now);
	next.blockedAuditStartRound = auditBase(current);
	return next;
}

/** Advance roundsStarted without changing revision/phase. */
export function startGoalRoundSnapshot(current: GoalSnapshot, now = Date.now()): GoalSnapshot {
	if (current.phase !== "active") {
		throw new GoalError("GOAL_INVALID_TRANSITION", "only an active goal can start a goal round");
	}
	if (current.roundsStarted >= current.maxGoalRounds) {
		throw new GoalError("GOAL_INVALID_TRANSITION", "goal round budget is exhausted");
	}
	return {
		...cloneGoal(current),
		roundsStarted: current.roundsStarted + 1,
		updatedAt: mutatedTime(current, now),
	};
}

export function goalToolValue(goal: GoalSnapshot | undefined, activation: GoalActivation): GoalToolValue {
	if (!goal) return { goal: null };
	return {
		goal: {
			id: goal.id,
			revision: goal.revision,
			objective: goal.objective,
			phase: goal.phase,
			roundsStarted: goal.roundsStarted,
			maxGoalRounds: goal.maxGoalRounds,
			...(goal.blockedReason ? { blockedReason: { ...goal.blockedReason } } : {}),
			...(goal.pauseReason ? { pauseReason: goal.pauseReason } : {}),
		},
		activation,
	};
}

export function reconstructGoal(branch: readonly SessionBranchEntry[] | undefined | null): GoalSnapshot | undefined {
	if (!Array.isArray(branch)) return undefined;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (!entry || entry.type !== "custom" || entry.customType !== GOAL_STATE_ENTRY) continue;
		const data = entry.data as GoalStateEntry | undefined;
		const saved = data?.goal;
		if (saved && isGoalSnapshot(saved)) return cloneGoal(saved);
		return undefined;
	}
	return undefined;
}

export type GoalCommand =
	| { kind: "show" }
	| { kind: "create"; objective: string }
	| { kind: "edit"; objective: string }
	| { kind: "invalid-edit" }
	| { kind: "pause" }
	| { kind: "resume" }
	| { kind: "clear" };

export function parseGoalCommand(rawInput: string): GoalCommand {
	const input = rawInput.trim();
	if (input.length === 0) return { kind: "show" };
	const control = input.toLowerCase();
	if (control === "clear") return { kind: "clear" };
	if (control === "pause") return { kind: "pause" };
	if (control === "resume") return { kind: "resume" };
	if (control === "edit") return { kind: "invalid-edit" };
	if (/^edit(?=\s)/iu.test(input)) return { kind: "edit", objective: input.slice(4).trim() };
	return { kind: "create", objective: input };
}

export function commandHint(goal: GoalSnapshot, activation: GoalActivation): string {
	if (goal.phase === "active") {
		return activation === "armed"
			? "/goal edit <objective>, /goal pause, /goal clear"
			: "/goal edit <objective>, /goal resume, /goal clear";
	}
	if (goal.phase === "paused" || goal.phase === "blocked") {
		return "/goal edit <objective>, /goal resume, /goal clear";
	}
	return "/goal <objective>, /goal clear";
}

export function renderGoalStatus(title: string, goal: GoalSnapshot, activation: GoalActivation): string {
	const blocker =
		goal.phase === "blocked" && goal.blockedReason
			? [`Blocker: ${goal.blockedReason.code}: ${goal.blockedReason.message}`]
			: [];
	const pauseReason = goal.phase === "paused" && goal.pauseReason ? [`Pause reason: ${goal.pauseReason}`] : [];
	const remainingRounds = Math.max(0, goal.maxGoalRounds - goal.roundsStarted);
	return [
		title,
		`Status: ${goal.phase}`,
		...pauseReason,
		...blocker,
		`Objective: ${goal.objective}`,
		`Rounds: ${goal.roundsStarted}/${goal.maxGoalRounds}`,
		`Remaining rounds: ${remainingRounds}`,
		`Activation: ${activation}`,
		"",
		`Commands: ${commandHint(goal, activation)}`,
	].join("\n");
}

export const GOAL_USAGE = "Usage: /goal [<objective>|clear|edit <objective>|pause|resume]";

export const GOAL_GUIDANCE =
	"Use one persistent goal only for a long-running multi-step objective from a direct human request. Internal plans need no goal. Read goal_id and revision before changes. " +
	"Pause only on human request. After opening, resuming or forking a session, use action=resume on a direct request to continue a disarmed active goal. Only the user can resume a paused goal via /goal resume. " +
	"The default automatic round budget is " +
	DEFAULT_MAX_GOAL_ROUNDS +
	". Raising it never resets usage. At budget-exhausted the user must raise max_goal_rounds before resuming. Repeated no-progress also pauses. " +
	"Verify the whole objective against current evidence before completion. Block only after the same obstacle prevents further progress for " +
	BLOCKED_AFTER_CONSECUTIVE_ROUNDS +
	" consecutive rounds since start or human resume. After completion or blocking, report without further mutations.";

export function renderGoalRoundPrompt(goal: GoalSnapshot, round: number): string {
	return (
		"<goal_round>\n" +
		`Objective: ${JSON.stringify(goal.objective)}\n` +
		`Goal: ${goal.id} revision ${goal.revision}\n` +
		`Round: ${round}/${goal.maxGoalRounds}\n\n` +
		"Continue working toward the objective in this same session. The current workspace, tool results, and durable session state are authoritative; inspect them instead of assuming earlier narration is still current.\n\n" +
		"No-progress check:\n" +
		`- After ${NO_PROGRESS_ROUND_LIMIT} consecutive rounds without new output or tool activity, automatic progress pauses. At the budget limit report progress and remaining work, never completion by default.\n` +
		"- Make concrete progress each round. Status restatements, unexecuted plans, and repeated output are not progress.\n" +
		"- Check a specific live job or process status only when needed for a decision. Never busy-wait, sleep or resubmit unresolved work. Continue other authorized work.\n\n" +
		"Completion audit:\n" +
		"- Before deciding the goal is achieved, treat completion as unproven and verify every requirement, numbered item, named artifact, command, and deliverable against current authoritative evidence.\n" +
		"- Preserve the full objective; do not redefine success around a smaller or easier subset.\n" +
		"- If evidence is missing, weak, or unverified, keep working instead of completing.\n\n" +
		"Blocked audit:\n" +
		"- Do not report blocked the first time a blocker appears.\n" +
		"- Use blocked only when the same concrete blocking condition has persisted for at least 3 consecutive goal rounds, counting the original turn and automatic goal rounds, and you cannot make meaningful progress without user input or an external state change.\n" +
		"- After a human resume, the blocked audit restarts. Do not block merely because work is hard, slow, uncertain, incomplete, or would benefit from clarification.\n" +
		"- Include the concrete blocked_reason.\n\n" +
		"Fidelity:\n" +
		"- Optimize for movement toward the requested end state, not a narrower or easier substitute.\n\n" +
		"Finish this round cleanly: if the objective is complete, call goal action=complete with the current goal_id and revision, then write your final report; if genuinely blocked under the audit rule, call goal action=blocked with blocked_reason, then write your final report. Otherwise leave the goal active after making concrete progress.\n" +
		"</goal_round>"
	);
}

/** Normalize assistant visible text for deterministic no-progress detection. */
export function normalizeAssistantBlocks(content: unknown): string {
	if (typeof content === "string") return normalizeVisibleText(content);
	if (!Array.isArray(content)) return "";
	const texts: string[] = [];
	for (const block of content) {
		if (!isRecord(block)) continue;
		if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
	}
	return normalizeVisibleText(texts.join("\n"));
}

function normalizeVisibleText(text: string): string {
	return text
		.normalize("NFKC")
		.toLowerCase()
		.replace(/\s+/gu, " ")
		.replace(/[\p{Cc}\p{Cf}]/gu, "")
		.trim();
}
