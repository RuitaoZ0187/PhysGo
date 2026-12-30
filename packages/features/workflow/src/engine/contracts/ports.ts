// Host-neutral workflow engine contracts (P0 minimal core).
// Pure types/errors only: no Pi/UI/network/process imports.

import type { StateHash } from "./state.ts";

export const WORKFLOW_CONTRACT_VERSION = "workflow-contract-2" as const;

export type WorkflowOutcome = "read_only" | "committed" | "not_committed" | "unknown";

export const WORKFLOW_ERROR_CODES = [
	"INVALID_INPUT",
	"STATE_CORRUPT",
	"SCHEMA_INVALID",
	"PATH_DENIED",
	"LOCKED",
	"CONFLICT",
	"CONFIRM_REQUIRED",
	"NOT_FOUND",
	"IO_FAILED",
	"MIGRATION_BLOCKED",
	"DISABLED",
	"UNAUTHORIZED",
] as const;

export type WorkflowErrorCode = (typeof WORKFLOW_ERROR_CODES)[number];

export interface WorkflowError {
	readonly code: WorkflowErrorCode;
	readonly message: string;
	readonly details?: Readonly<Record<string, unknown>>;
}

export class WorkflowOperationError extends Error {
	readonly code: WorkflowErrorCode;
	readonly details?: Readonly<Record<string, unknown>>;

	constructor(code: WorkflowErrorCode, message: string, details?: Readonly<Record<string, unknown>>) {
		super(message);
		this.name = "WorkflowOperationError";
		this.code = code;
		this.details = details;
	}
}

export function toWorkflowError(error: unknown): WorkflowError {
	if (error instanceof WorkflowOperationError) {
		return error.details
			? { code: error.code, message: error.message, details: error.details }
			: { code: error.code, message: error.message };
	}
	return { code: "IO_FAILED", message: error instanceof Error ? error.message : String(error) };
}

export type WorkflowResult<T> =
	| {
			readonly ok: true;
			readonly outcome: "read_only" | "committed";
			readonly data: T;
			readonly warnings?: readonly string[];
	  }
	| {
			readonly ok: false;
			readonly outcome: "not_committed" | "unknown";
			readonly error: WorkflowError;
			readonly warnings?: readonly string[];
	  };

export interface ConfirmBinding {
	readonly previewDigest: string;
	readonly baseStateHash: StateHash | null;
}

export type WorkflowActor =
	| { readonly kind: "user"; readonly source: "command" | "sidebar" | "host" }
	| { readonly kind: "ai"; readonly runId?: string }
	| { readonly kind: "owner"; readonly operation: string };

export interface ClockPort {
	now(): string;
}

function isPlainActorRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isWorkflowActor(value: unknown): value is WorkflowActor {
	if (!isPlainActorRecord(value)) return false;
	const keys = Object.keys(value);
	if (value.kind === "user") {
		return (
			keys.every((key) => key === "kind" || key === "source") &&
			(value.source === "command" || value.source === "sidebar" || value.source === "host")
		);
	}
	if (value.kind === "ai") {
		return (
			keys.every((key) => key === "kind" || key === "runId") &&
			(value.runId === undefined || typeof value.runId === "string")
		);
	}
	if (value.kind === "owner") {
		return (
			keys.every((key) => key === "kind" || key === "operation") &&
			typeof value.operation === "string" &&
			value.operation.length > 0
		);
	}
	return false;
}
