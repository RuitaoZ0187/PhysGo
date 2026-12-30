// Command registration only. Instructions are loaded on demand from packaged Skills.
// Commands never write directly; persistence only happens through workflow_apply
// with per-call permission + explicit user confirmation.

import {
	WORKFLOW_COMMAND_NAMES as COMMAND_NAMES,
	WORKFLOW_COMMANDS,
	type WorkflowCommandName,
} from "../engine/contracts/commands.ts";

export const WORKFLOW_COMMAND_NAMES: readonly WorkflowCommandName[] = COMMAND_NAMES;

export function getWorkflowCommandDescription(name: WorkflowCommandName): string {
	return WORKFLOW_COMMANDS.find((item) => item.name === name)?.summary ?? "PhysGo workflow command.";
}
