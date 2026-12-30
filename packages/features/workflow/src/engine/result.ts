// Result helpers shared by workflow engine modules.

import {
	toWorkflowError,
	type WorkflowError,
	type WorkflowErrorCode,
	type WorkflowOutcome,
	type WorkflowResult,
} from "./contracts/ports.ts";

export function okRead<T>(data: T, warnings?: readonly string[]): WorkflowResult<T> {
	return warnings && warnings.length > 0
		? { ok: true, outcome: "read_only", data, warnings }
		: { ok: true, outcome: "read_only", data };
}

export function okCommitted<T>(data: T, warnings?: readonly string[]): WorkflowResult<T> {
	return warnings && warnings.length > 0
		? { ok: true, outcome: "committed", data, warnings }
		: { ok: true, outcome: "committed", data };
}

export function failResult<T>(
	error: WorkflowError,
	outcome: Exclude<WorkflowOutcome, "read_only" | "committed"> = "not_committed",
	warnings?: readonly string[],
): WorkflowResult<T> {
	return warnings && warnings.length > 0 ? { ok: false, outcome, error, warnings } : { ok: false, outcome, error };
}

export function fail<T>(
	code: WorkflowErrorCode,
	message: string,
	details?: Readonly<Record<string, unknown>>,
	outcome: Exclude<WorkflowOutcome, "read_only" | "committed"> = "not_committed",
): WorkflowResult<T> {
	return failResult<T>(details ? { code, message, details } : { code, message }, outcome);
}

export function failFromError<T>(
	error: unknown,
	outcome: Exclude<WorkflowOutcome, "read_only" | "committed"> = "not_committed",
): WorkflowResult<T> {
	const workflowError = toWorkflowError(error);
	const details = workflowError.details;
	const mustBeUnknown =
		outcome === "not_committed" &&
		details !== undefined &&
		(details.partialFailure === true || details.externalEffect === "unknown");
	return failResult<T>(workflowError, mustBeUnknown ? "unknown" : outcome);
}
