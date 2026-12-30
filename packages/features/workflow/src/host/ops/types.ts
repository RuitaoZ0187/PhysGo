// Uniform host apply/read op handler contracts for Full v2 ops.
// Handlers live in per-domain files owned by independent lanes; host/tools.ts
// only dispatches via host/ops/index.ts.

import type { HostConnectorPorts } from "../../engine/contracts/connectors.ts";

import type { ClockPort, ConfirmBinding, WorkflowActor, WorkflowResult } from "../../engine/contracts/ports.ts";

import type { ResolvedWorkflowConfig } from "../config.ts";

export interface HostOpUiPort {
	readonly confirm?: (title: string, message: string, opts?: unknown) => Promise<boolean> | boolean;
	readonly select?: (
		title: string,
		message: string,
		opts?: unknown,
	) => Promise<string | undefined> | string | undefined;
	readonly notify?: (message: string, type?: "info" | "warning" | "error") => void;
}

export interface HostOpContext {
	readonly local?: boolean;
	readonly agentDir: string;
	readonly workspace: string;
	readonly sessionId: string;
	readonly hasUI?: boolean;
	readonly ui?: HostOpUiPort;
	readonly signal?: AbortSignal;
	readonly connectorPorts?: HostConnectorPorts;
	/** Read-only view of the current session branch (custom entries carry session grants). */
	readonly readSessionEntries?: () => readonly unknown[];
	/** Append a session custom entry; used for session-scoped push grants/invalidation markers. */
	readonly sessionPushApproved?: () => boolean;
	readonly appendSessionEntry?: (customType: string, data?: unknown) => void;
}

export interface HostOpInput {
	readonly config: ResolvedWorkflowConfig;
	readonly clock: ClockPort;
	readonly ctx: HostOpContext;
	readonly payload: Record<string, unknown>;
}

export interface PreparedHostApply {
	readonly preview: {
		readonly previewDigest: string;
		readonly baseStateHash: string | null;
		readonly summary: string;
	};
	readonly confirmExtra?: string;
	readonly confirmOverview?: string;
	/** Explicit opt-out of repeated confirmation for session-authorized operations only. */
	readonly skipConfirm?: boolean;
	readonly confirmRequirement?: "required" | "session-grant";
	readonly apply: (confirm: ConfirmBinding, actor: WorkflowActor) => Promise<WorkflowResult<unknown>>;
	readonly transform?: (data: unknown) => unknown;
}

export type ApplyOpHandler = (input: HostOpInput) => Promise<PreparedHostApply> | PreparedHostApply;
