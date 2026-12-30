// Session-branch persistence for the single goal state.

import type { SessionPort } from "@physgo/contracts";
import { cloneGoal, GOAL_STATE_ENTRY, type GoalSnapshot, reconstructGoal } from "./model.ts";

export function loadGoalState(session: Pick<SessionPort, "getBranch">): GoalSnapshot | undefined {
	return reconstructGoal(session.getBranch());
}

/** Persist the snapshot (or a null tombstone when cleared) as a branch custom entry. */
export function saveGoalState(
	session: Pick<SessionPort, "appendCustomEntry">,
	goal: GoalSnapshot | undefined | null,
): string {
	return session.appendCustomEntry(GOAL_STATE_ENTRY, { goal: goal ? cloneGoal(goal) : null });
}
