// pg-state-1 owner read/write path: load, preview digest, actor/transition checks, atomic commit.

import {
	type ClockPort,
	type ConfirmBinding,
	isWorkflowActor,
	type WorkflowActor,
	WorkflowOperationError,
	type WorkflowResult,
} from "../contracts/ports.ts";
import type { NodeResult, NodeStatus, PgStateV1, PlanState, RecentActivity, StateHash } from "../contracts/state.ts";
import { readFileSync } from "../files.ts";

import { fail, failFromError, okCommitted, okRead } from "../result.ts";

import {
	canonicalJson,
	createStateBackup,
	ensurePrivateDir,
	formatJson,
	readTextFileIfExists,
	resolveManagedBackupPath,
	type StoragePaths,
	sha256Hex,
	writeFileAtomic,
} from "../storage/index.ts";

import { validatePgStateV1 } from "./validate.ts";

export function createDefaultClock(): ClockPort {
	return { now: () => new Date().toISOString() };
}

export function computeDigest(payload: unknown): string {
	return `sha256:${sha256Hex(canonicalJson(payload))}`;
}

export function computeStateHash(rawText: string): StateHash {
	return `sha256:${sha256Hex(rawText)}`;
}

export interface LoadedState {
	readonly state: PgStateV1;
	readonly stateHash: StateHash;
	readonly rawText: string;
}

export function loadStateOrThrow(paths: StoragePaths): LoadedState {
	const rawText = readTextFileIfExists(paths.statePath);
	if (rawText === null) throw new WorkflowOperationError("NOT_FOUND", "state.json does not exist");
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch (error) {
		throw new WorkflowOperationError(
			"STATE_CORRUPT",
			`state.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const validation = validatePgStateV1(parsed);
	if (!validation.ok) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "state.json failed pg-state-1 validation", {
			errors: validation.errors,
		});
	}
	return { state: validation.state, stateHash: computeStateHash(rawText), rawText };
}

export function withUpdatedAt(state: PgStateV1, now: string): PgStateV1 {
	return { ...state, updatedAt: now };
}

export function stripUpdatedAt(state: PgStateV1): Omit<PgStateV1, "updatedAt"> {
	const { updatedAt: _updatedAt, ...rest } = state;
	return rest;
}

export function statesEqualIgnoringUpdatedAt(a: PgStateV1, b: PgStateV1): boolean {
	return canonicalJson(stripUpdatedAt(a)) === canonicalJson(stripUpdatedAt(b));
}

export function collectChangedFields(previous: PgStateV1 | null, next: PgStateV1): string[] {
	if (!previous) return ["state"];
	const fields: string[] = [];
	for (const key of [
		"project",
		"focus",
		"workflow",
		"todos",
		"openQuestions",
		"humanReminders",
		"currentSynthesis",
		"recentActivity",
	] as const) {
		if (canonicalJson(previous[key]) !== canonicalJson(next[key])) fields.push(key);
	}
	return fields;
}

export function appendRecentActivity(
	state: PgStateV1,
	entry: {
		readonly at?: string;
		readonly nodeId?: string;
		readonly kind: RecentActivity["kind"];
		readonly summary: string;
		readonly ref?: string;
	},
	now: string,
): PgStateV1 {
	const added: RecentActivity = {
		at: entry.at ?? now,
		kind: entry.kind,
		summary: entry.summary,
		...(entry.nodeId !== undefined ? { nodeId: entry.nodeId } : {}),
		...(entry.ref !== undefined ? { ref: entry.ref } : {}),
	};
	return {
		...state,
		recentActivity: [added, ...state.recentActivity].slice(0, 30),
	};
}

const NODE_TRANSITIONS: Readonly<Record<NodeStatus, readonly NodeStatus[]>> = {
	planned: ["active", "archived", "planned"],
	active: ["blocked", "in_review", "archived", "planned"],
	blocked: ["active", "archived", "planned"],
	in_review: ["active", "blocked", "accepted", "archived", "planned"],
	accepted: ["active", "archived", "planned"],
	archived: ["planned"],
};

const PLAN_TRANSITIONS: Readonly<Record<PlanState, readonly PlanState[]>> = {
	none: ["draft", "none"],
	draft: ["approved", "none", "draft"],
	approved: ["running", "draft", "approved"],
	running: ["done", "approved", "draft", "running"],
	done: ["draft", "running", "none", "done"],
};

const RESULT_TRANSITIONS: Readonly<Record<NodeResult["status"], readonly NodeResult["status"][]>> = {
	provisional: ["supported", "superseded", "provisional"],
	supported: ["accepted", "superseded", "provisional", "supported"],
	accepted: ["supported", "superseded", "accepted"],
	superseded: ["superseded"],
};

const TODO_TRANSITIONS: Readonly<Record<string, readonly string[]>> = {
	open: ["open", "doing", "done"],
	doing: ["doing", "open", "done"],
	done: ["done", "open"],
};

function checkActorAndTransitions(oldState: PgStateV1, newState: PgStateV1, actor: WorkflowActor): void {
	const violations: string[] = [];
	const isAi = actor.kind === "ai";
	const oldNodes = new Map(oldState.workflow.nodes.map((node) => [node.id, node]));
	const newNodes = new Map(newState.workflow.nodes.map((node) => [node.id, node]));

	for (const nodeId of oldNodes.keys()) {
		if (!newNodes.has(nodeId) && isAi) violations.push(`ai cannot remove node ${nodeId}`);
	}
	for (const [nodeId, newNode] of newNodes) {
		const oldNode = oldNodes.get(nodeId);
		if (!oldNode) {
			if (isAi) violations.push(`ai cannot add node ${nodeId}`);
			continue;
		}
		if (oldNode.status !== newNode.status) {
			if (!NODE_TRANSITIONS[oldNode.status].includes(newNode.status)) {
				violations.push(`invalid node status transition ${nodeId}: ${oldNode.status} -> ${newNode.status}`);
			}
			if (isAi && (newNode.status === "accepted" || newNode.status === "archived")) {
				violations.push(`ai cannot set node ${nodeId} status ${newNode.status}`);
			}
		}
		const oldPlan = oldNode.keyInfo.planState;
		const newPlan = newNode.keyInfo.planState;
		if (oldPlan !== newPlan) {
			if (!PLAN_TRANSITIONS[oldPlan].includes(newPlan)) {
				violations.push(`invalid planState transition ${nodeId}: ${oldPlan} -> ${newPlan}`);
			}
			if (isAi && newPlan === "approved") violations.push(`ai cannot approve plan for node ${nodeId}`);
		}
		const oldPlanId = oldNode.keyInfo.currentPlan;
		const newPlanId = newNode.keyInfo.currentPlan;
		if (oldPlanId !== newPlanId) {
			const allowed =
				newPlanId !== null &&
				newPlan === "draft" &&
				(oldPlan === "none" || oldPlan === "done" || oldPlan === "draft");
			if (!allowed) {
				violations.push(
					`currentPlan change not allowed for node ${nodeId}: ${oldPlan}/${oldPlanId} -> ${newPlan}/${newPlanId}`,
				);
			}
		}
		const oldResults = new Map(oldNode.results.map((result) => [result.id, result]));
		for (const result of newNode.results) {
			const oldResult = oldResults.get(result.id);
			if (!oldResult) {
				if (isAi && result.status === "accepted") {
					violations.push(`ai cannot accept new result ${nodeId}:${result.id}`);
				}
				continue;
			}
			if (oldResult.status !== result.status) {
				if (!RESULT_TRANSITIONS[oldResult.status].includes(result.status)) {
					violations.push(
						`invalid result status transition ${nodeId}:${result.id}: ${oldResult.status} -> ${result.status}`,
					);
				}
				if (isAi && result.status === "accepted") {
					violations.push(`ai cannot accept result ${nodeId}:${result.id}`);
				}
			}
		}
	}

	const oldEdgeKeys = new Set(oldState.workflow.edges.map((edge) => `${edge.from}:${edge.to}:${edge.kind}`));
	const newEdgeKeys = new Set(newState.workflow.edges.map((edge) => `${edge.from}:${edge.to}:${edge.kind}`));
	if (isAi) {
		for (const key of oldEdgeKeys) {
			if (!newEdgeKeys.has(key)) violations.push(`ai cannot remove edge ${key}`);
		}
		for (const key of newEdgeKeys) {
			if (!oldEdgeKeys.has(key)) violations.push(`ai cannot add edge ${key}`);
		}
	}

	const oldTodos = new Map(oldState.todos.map((todo) => [todo.id, todo]));
	for (const todo of newState.todos) {
		const oldTodo = oldTodos.get(todo.id);
		if (!oldTodo) continue;
		if (!TODO_TRANSITIONS[oldTodo.status].includes(todo.status)) {
			violations.push(`invalid todo status transition ${todo.id}: ${oldTodo.status} -> ${todo.status}`);
		}
		if (isAi && oldTodo.status === "done" && todo.status === "open") {
			violations.push(`ai cannot reopen todo ${todo.id}`);
		}
	}

	const oldReminders = new Map(oldState.humanReminders.map((reminder) => [reminder.id, reminder]));
	const newReminderIds = new Set(newState.humanReminders.map((reminder) => reminder.id));
	if (isAi) {
		for (const id of oldReminders.keys()) {
			if (!newReminderIds.has(id)) violations.push(`ai cannot delete reminder ${id}`);
		}
		for (const reminder of newState.humanReminders) {
			const oldReminder = oldReminders.get(reminder.id);
			if (!oldReminder) {
				violations.push(`ai cannot create reminder ${reminder.id}`);
				continue;
			}
			if (oldReminder.text !== reminder.text) violations.push(`ai cannot modify reminder text ${reminder.id}`);
			if (oldReminder.createdAt !== reminder.createdAt)
				violations.push(`ai cannot modify reminder createdAt ${reminder.id}`);
			if (oldReminder.nodeId !== reminder.nodeId) violations.push(`ai cannot modify reminder nodeId ${reminder.id}`);
			if (oldReminder.targetRef !== reminder.targetRef)
				violations.push(`ai cannot modify reminder targetRef ${reminder.id}`);
			if (canonicalJson(oldReminder.humanNotes) !== canonicalJson(reminder.humanNotes)) {
				violations.push(`ai cannot modify reminder humanNotes ${reminder.id}`);
			}
			if (oldReminder.status === "resolved") {
				if (canonicalJson(oldReminder) !== canonicalJson(reminder)) {
					violations.push(`ai cannot modify resolved reminder ${reminder.id}`);
				}
				continue;
			}
			if (reminder.status === "resolved") violations.push(`ai cannot resolve reminder ${reminder.id}`);
			if (reminder.status === "open" && oldReminder.status !== "open") {
				violations.push(`ai cannot reopen reminder ${reminder.id}`);
			}
			if (reminder.status === "acknowledged" && !reminder.aiResponse) {
				violations.push(`acknowledged reminder ${reminder.id} requires aiResponse`);
			}
			if (reminder.status === "open" && oldReminder.status === "acknowledged") {
				violations.push(`ai cannot move reminder back to open ${reminder.id}`);
			}
		}
	}
	for (const reminder of newState.humanReminders) {
		const oldReminder = oldReminders.get(reminder.id);
		if (!oldReminder) continue;
		if (reminder.humanNotes.length < oldReminder.humanNotes.length) {
			violations.push(`humanNotes are append-only for reminder ${reminder.id}`);
		} else {
			for (let index = 0; index < oldReminder.humanNotes.length; index += 1) {
				if (canonicalJson(oldReminder.humanNotes[index]) !== canonicalJson(reminder.humanNotes[index])) {
					violations.push(`humanNotes are append-only for reminder ${reminder.id}`);
					break;
				}
			}
		}
	}

	if (violations.length > 0) {
		const forbidden = violations.filter(
			(violation) =>
				violation.startsWith("ai cannot") ||
				violation.includes("humanNotes are append-only") ||
				violation.includes("requires aiResponse"),
		);
		const invariant = violations.filter((violation) => !forbidden.includes(violation));
		const stateCategory = forbidden.length > 0 ? "STATE_MUTATION_FORBIDDEN" : "STATE_INVARIANT_VIOLATION";
		throw new WorkflowOperationError("SCHEMA_INVALID", violations.join("; "), {
			stateCategory,
			violations,
			forbidden,
			invariant,
		});
	}
}

export interface StateCommitInput {
	readonly paths: StoragePaths;
	readonly candidate: PgStateV1;
	readonly baseStateHash: StateHash | null;
	readonly confirm?: ConfirmBinding;
	readonly requireConfirm?: boolean;
	readonly expectedPreviewDigest?: string;
	readonly actor: WorkflowActor;
	readonly clock?: ClockPort;
	readonly op?: string;
	readonly skipActorChecks?: boolean;
}

export interface StateCommitResult {
	readonly stateHash: StateHash;
	readonly changed: boolean;
	readonly backupRef?: string;
	readonly changedFields: readonly string[];
}

async function rollbackState(paths: StoragePaths, backupRelativePath: string): Promise<void> {
	const backupAbsolute = resolveManagedBackupPath(paths, backupRelativePath);
	const raw = readFileSync(backupAbsolute, "utf8");
	writeFileAtomic(paths.statePath, raw, { mode: 0o600 });
}

async function commitStateBody(input: StateCommitInput): Promise<WorkflowResult<StateCommitResult>> {
	const { paths, candidate, baseStateHash, actor } = input;
	if (!isWorkflowActor(actor)) {
		return fail<StateCommitResult>("INVALID_INPUT", "invalid workflow actor (fail-closed)", { field: "actor" });
	}
	const clock = input.clock ?? createDefaultClock();
	const now = clock.now();
	const next = withUpdatedAt(candidate, now);
	const validation = validatePgStateV1(next);
	if (!validation.ok) {
		return fail<StateCommitResult>("SCHEMA_INVALID", "candidate state failed validation", {
			errors: validation.errors,
		});
	}
	const existingRaw = readTextFileIfExists(paths.statePath);
	let oldState: PgStateV1 | null = null;
	let currentHash: StateHash | null = null;
	if (existingRaw !== null) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(existingRaw);
		} catch (error) {
			return fail<StateCommitResult>(
				"STATE_CORRUPT",
				`existing state.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const oldValidation = validatePgStateV1(parsed);
		if (!oldValidation.ok) {
			return fail<StateCommitResult>("SCHEMA_INVALID", "existing state.json failed validation", {
				errors: oldValidation.errors,
			});
		}
		oldState = oldValidation.state;
		currentHash = computeStateHash(existingRaw);
	}

	if (baseStateHash === null) {
		if (currentHash !== null) {
			return fail<StateCommitResult>("CONFLICT", "state already exists; baseStateHash must match current state");
		}
	} else {
		if (currentHash === null) {
			return fail<StateCommitResult>("CONFLICT", "state does not exist but baseStateHash was provided");
		}
		if (currentHash !== baseStateHash) {
			return fail<StateCommitResult>("CONFLICT", "baseStateHash does not match current state", {
				currentStateHash: currentHash,
			});
		}
	}

	if (input.requireConfirm || input.confirm) {
		if (!input.confirm) {
			return fail<StateCommitResult>("CONFIRM_REQUIRED", "explicit confirmation binding is required");
		}
		if (input.confirm.baseStateHash !== baseStateHash) {
			return fail<StateCommitResult>("CONFLICT", "confirmation baseStateHash does not match");
		}
		if (input.expectedPreviewDigest !== undefined) {
			if (input.confirm.previewDigest !== input.expectedPreviewDigest) {
				return fail<StateCommitResult>("CONFLICT", "confirmation previewDigest does not match");
			}
		} else if (input.requireConfirm) {
			return fail<StateCommitResult>(
				"INVALID_INPUT",
				"expectedPreviewDigest is required when confirmation is required",
			);
		}
	}

	if (oldState) {
		if (!input.skipActorChecks) checkActorAndTransitions(oldState, next, actor);
		if (statesEqualIgnoringUpdatedAt(oldState, next)) {
			return okRead<StateCommitResult>({
				stateHash: currentHash as StateHash,
				changed: false,
				changedFields: [],
			});
		}
	}

	const backup = oldState ? createStateBackup(paths, clock) : null;
	ensurePrivateDir(paths.stateDir);
	const serialized = formatJson(next);
	const expectedHash = computeStateHash(serialized);
	writeFileAtomic(paths.statePath, serialized, { mode: 0o600 });
	try {
		const readBackRaw = readTextFileIfExists(paths.statePath);
		if (readBackRaw === null) throw new WorkflowOperationError("IO_FAILED", "state readback missing");
		const readBackParsed = JSON.parse(readBackRaw);
		const readBackValidation = validatePgStateV1(readBackParsed);
		if (!readBackValidation.ok) {
			throw new WorkflowOperationError("IO_FAILED", "state readback failed validation");
		}
		if (computeStateHash(readBackRaw) !== expectedHash) {
			throw new WorkflowOperationError("IO_FAILED", "state readback hash mismatch");
		}
	} catch (error) {
		if (backup) {
			try {
				await rollbackState(paths, backup.relativePath);
				return fail<StateCommitResult>(
					"IO_FAILED",
					`state write failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`,
				);
			} catch {
				return fail<StateCommitResult>(
					"IO_FAILED",
					`state write failed and rollback failed: ${error instanceof Error ? error.message : String(error)}`,
					undefined,
					"unknown",
				);
			}
		}
		return fail<StateCommitResult>(
			"IO_FAILED",
			`state write failed: ${error instanceof Error ? error.message : String(error)}`,
			undefined,
			"unknown",
		);
	}
	return okCommitted<StateCommitResult>({
		stateHash: expectedHash,
		changed: true,
		...(backup ? { backupRef: backup.relativePath } : {}),
		changedFields: collectChangedFields(oldState, next),
	});
}

/**
 * Internal multi-resource transaction helper: callers MUST already hold the project lock
 * (via withProjectLock) and own all file writes/rollbacks in the same critical section.
 */
export async function commitStateUnderLock(input: StateCommitInput): Promise<WorkflowResult<StateCommitResult>> {
	try {
		return await commitStateBody(input);
	} catch (error) {
		return failFromError(error);
	}
}
