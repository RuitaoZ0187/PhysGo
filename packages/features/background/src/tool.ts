// Background tool contract: closed schema, parameter validation and injectable execution.

import type { ToolExecutionContext, ToolRegistration, ToolResult } from "@physgo/contracts";
import type {
	BackgroundJob,
	BackgroundJobStatus,
	BackgroundManager,
	BackgroundOwnerInfo,
	BackgroundRunOutcome,
} from "./manager.ts";

export const BACKGROUND_TOOL_NAME = "background";

export const BACKGROUND_TOOL_DESCRIPTION =
	"Run a long shell command in the background so the main conversation stays free, or inspect/stop background jobs. " +
	"Execution goes through the registered bash tool (permission sandbox/approval still applies). " +
	"Completion produces a visible receipt only and does not wake the agent with a new model turn; check status only when needed. Do not busy-wait or resubmit an unresolved job. " +
	"Set detached=true only when the user explicitly asks for a long computation to keep running after the terminal closes.";

export const BACKGROUND_TOOL_PARAMETERS: Readonly<Record<string, unknown>> = {
	type: "object",
	additionalProperties: false,
	properties: {
		action: {
			type: "string",
			enum: ["run", "status", "kill"],
			description: "run a long shell command; status/lists jobs (id optional); kill stop a job (id required).",
		},
		command: {
			type: "string",
			description: "Shell command to run in the background (required for action=run).",
		},
		id: {
			type: "string",
			description: "Job id such as job1 (required for action=kill; optional for action=status).",
		},
		name: {
			type: "string",
			description: "Short optional label for a run job, e.g. 'train' or 'tests'.",
		},
		detached: {
			type: "boolean",
			description:
				"Only use when the user explicitly asks the job to keep running after the terminal closes; requires host detached support (fails closed otherwise).",
		},
	},
	required: ["action"],
};

export type BackgroundToolInput =
	| {
			readonly ok: true;
			readonly action: "run";
			readonly command: string;
			readonly name?: string;
			readonly detached?: true;
	  }
	| { readonly ok: true; readonly action: "status"; readonly id?: string }
	| { readonly ok: true; readonly action: "kill"; readonly id: string }
	| { readonly ok: false; readonly error: string };

export function parseBackgroundInput(input: unknown): BackgroundToolInput {
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		return { ok: false, error: "background action must be run, status, or kill." };
	}
	const params = input as Record<string, unknown>;
	const allowedKeys = new Set(["action", "command", "id", "name", "detached"]);
	const unknownKeys = Object.keys(params).filter((key) => !allowedKeys.has(key));
	if (unknownKeys.length > 0) {
		return { ok: false, error: `background has unknown field(s): ${unknownKeys.join(", ")}` };
	}
	for (const key of ["command", "id", "name"] as const) {
		if (params[key] !== undefined && typeof params[key] !== "string") {
			return { ok: false, error: `background ${key} must be a string.` };
		}
	}
	if (params.detached !== undefined && typeof params.detached !== "boolean") {
		return { ok: false, error: "background detached must be a boolean." };
	}
	const action = params.action;
	if (action === "run") {
		const command = typeof params.command === "string" ? params.command.trim() : "";
		if (!command) return { ok: false, error: "background action=run requires a non-empty command." };
		const name = typeof params.name === "string" && params.name.trim() ? params.name.trim().slice(0, 80) : undefined;
		return {
			ok: true,
			action: "run",
			command,
			...(name === undefined ? {} : { name }),
			...(params.detached === true ? { detached: true as const } : {}),
		};
	}
	if (params.detached !== undefined) {
		return { ok: false, error: "background detached is only valid with action=run." };
	}
	if (action === "status") {
		const id = typeof params.id === "string" && params.id.trim() ? params.id.trim() : undefined;
		return { ok: true, action: "status", ...(id === undefined ? {} : { id }) };
	}
	if (action === "kill") {
		const id = typeof params.id === "string" && params.id.trim() ? params.id.trim() : "";
		if (!id) return { ok: false, error: "background action=kill requires id." };
		return { ok: true, action: "kill", id };
	}
	return { ok: false, error: "background action must be run, status, or kill." };
}

function ok(text: string, details: Record<string, unknown> = {}): ToolResult {
	return { content: [{ type: "text", text }], details };
}

function error(text: string, details: Record<string, unknown> = {}): ToolResult {
	return { isError: true, content: [{ type: "text", text }], details };
}

export type BackgroundRunCommand = (
	command: string,
	options: {
		readonly signal: AbortSignal;
		readonly onUpdate: (text: string) => void;
		readonly onPid?: (pid: number) => void;
	},
) => Promise<BackgroundRunOutcome>;

export interface BackgroundDetachedRunOptions {
	readonly signal: AbortSignal;
	readonly cwd: string;
	readonly ownerSessionId?: string;
	readonly branchLeafId?: string | null;
	readonly name?: string;
}

export interface BackgroundDetachedResult {
	readonly pid: number;
	/** Start-time marker used to detect pid reuse; either alias is accepted. */
	readonly processStartTime?: string;
	readonly startTime?: string;
	readonly logPath?: string;
	readonly resultPath?: string;
	readonly text?: string;
	readonly exitCode?: number | null;
	readonly stopReason?: string;
	readonly status?: BackgroundJobStatus;
	readonly startedAt?: number;
}

export type BackgroundRunDetached = (
	command: string,
	options: BackgroundDetachedRunOptions,
) => BackgroundDetachedResult | Promise<BackgroundDetachedResult>;

export interface BackgroundToolOptions {
	readonly manager: BackgroundManager;
	/** Must delegate to the permission-gated bash execution port once available. */
	readonly runCommand: BackgroundRunCommand;
	/** Host hook for user-requested detached local long computations (optional, fail-closed). */
	readonly runDetached?: BackgroundRunDetached;
	/** Owner metadata resolver for this invocation (feature wires session info). */
	readonly resolveOwner?: (context: ToolExecutionContext) => BackgroundOwnerInfo;
}

export function createBackgroundToolRegistration(options: BackgroundToolOptions): ToolRegistration {
	return {
		name: BACKGROUND_TOOL_NAME,
		label: "Background",
		description: BACKGROUND_TOOL_DESCRIPTION,
		promptSnippet: "Run long shell commands in the background (single tool: action=run/status/kill).",
		promptGuidelines: [
			"Use background action=run for long commands (builds, tests, downloads, training); continue other work. Completion adds a visible receipt but does not start a new model turn automatically.",
			"Check background action=status only when needed for a decision. Do not busy-wait, sleep or resubmit unresolved jobs. Use action=kill to stop a stuck job.",
			"Exit code zero means the process exited, not that the science succeeded: inspect convergence/error/failed lines and use the retained full log path when output was truncated.",
			"Set detached=true only when the user explicitly asks for a computation to keep running after the terminal closes; if the host does not support detached jobs the tool fails closed.",
		],
		parameters: BACKGROUND_TOOL_PARAMETERS,
		async execute(context, input) {
			const parsed = parseBackgroundInput(input);
			if (!parsed.ok) return error(parsed.error);
			const resolved = options.resolveOwner?.(context);
			const ownerSessionId = resolved?.ownerSessionId ?? context.sessionId;
			if (parsed.action === "status") {
				if (parsed.id) await options.manager.refreshRemote(parsed.id, ownerSessionId);
				return ok(options.manager.status(parsed.id, ownerSessionId), parsed.id ? { jobId: parsed.id } : {});
			}
			if (parsed.action === "kill") {
				return ok(options.manager.kill(parsed.id, ownerSessionId), { jobId: parsed.id });
			}
			const owner: BackgroundOwnerInfo = {
				ownerSessionId,
				cwd: resolved?.cwd ?? context.cwd,
				...(resolved?.branchLeafId !== undefined ? { branchLeafId: resolved.branchLeafId } : {}),
			};
			if (parsed.detached) {
				if (!options.runDetached) {
					return error(
						"BACKGROUND_DETACHED_UNAVAILABLE: detached background jobs require host detached support; refusing to silently fall back to a process-bound background job.",
						{ code: "BACKGROUND_DETACHED_UNAVAILABLE" },
					);
				}
				const signal = context.signal ?? new AbortController().signal;
				let handle: BackgroundDetachedResult;
				try {
					handle = await options.runDetached(parsed.command, {
						signal,
						cwd: owner.cwd ?? context.cwd,
						ownerSessionId: owner.ownerSessionId,
						...(owner.branchLeafId !== undefined ? { branchLeafId: owner.branchLeafId } : {}),
						...(parsed.name ? { name: parsed.name } : {}),
					});
				} catch (detachError) {
					const message = detachError instanceof Error ? detachError.message : String(detachError);
					if (message.includes("BACKGROUND_DETACHED_UNAVAILABLE")) {
						return error(message, { code: "BACKGROUND_DETACHED_UNAVAILABLE" });
					}
					return error(`BACKGROUND_DETACHED_FAILED: ${message}`, { code: "BACKGROUND_DETACHED_FAILED" });
				}
				if (!handle || typeof handle.pid !== "number" || !Number.isSafeInteger(handle.pid) || handle.pid <= 0) {
					return error("BACKGROUND_DETACHED_FAILED: detached host returned no valid pid.", {
						code: "BACKGROUND_DETACHED_FAILED",
					});
				}
				const startTime = handle.processStartTime ?? handle.startTime;
				let job: BackgroundJob;
				try {
					job = options.manager.trackDetached({
						command: parsed.command,
						...(parsed.name ? { name: parsed.name } : {}),
						ownerSessionId: owner.ownerSessionId,
						cwd: owner.cwd ?? context.cwd,
						...(owner.branchLeafId !== undefined ? { branchLeafId: owner.branchLeafId } : {}),
						pid: handle.pid,
						...(startTime !== undefined ? { processStartTime: startTime } : {}),
						...(handle.logPath !== undefined ? { logPath: handle.logPath } : {}),
						...(handle.resultPath !== undefined ? { resultPath: handle.resultPath } : {}),
						...(handle.text !== undefined ? { output: handle.text } : {}),
						...(handle.exitCode !== undefined ? { exitCode: handle.exitCode } : {}),
						...(handle.stopReason !== undefined ? { stopReason: handle.stopReason } : {}),
						...(handle.status !== undefined ? { status: handle.status } : {}),
						...(handle.startedAt !== undefined ? { startedAt: handle.startedAt } : {}),
					});
				} catch (trackError) {
					const message = trackError instanceof Error ? trackError.message : String(trackError);
					return error(`BACKGROUND_DETACHED_FAILED: ${message}`, { code: "BACKGROUND_DETACHED_FAILED" });
				}
				return ok(
					`Started detached background job ${job.id}${job.name ? ` (${job.name})` : ""} (pid ${handle.pid}). It is recorded for cross-session/reopen status; use background action=status id=${job.id} to inspect or action=kill id=${job.id} to request stop.`,
					{
						jobId: job.id,
						status: job.status,
						detached: true,
						ownerSessionId: job.ownerSessionId ?? null,
						branchLeafId: job.branchLeafId ?? null,
						cwd: job.cwd ?? null,
						pid: job.pid ?? null,
						logPath: job.logPath ?? null,
						resultPath: job.resultPath ?? null,
						...(job.stopReason !== undefined ? { stopReason: job.stopReason } : {}),
					},
				);
			}
			let job: BackgroundJob;
			try {
				job = options.manager.start(
					parsed.command,
					parsed.name,
					(command, runOptions) => options.runCommand(command, runOptions),
					owner,
				);
			} catch (runError) {
				return error(runError instanceof Error ? runError.message : String(runError));
			}
			return ok(
				`Started background job ${job.id}${job.name ? ` (${job.name})` : ""}. Continue other work or end the turn; you will be notified when it finishes. Use background action=status id=${job.id} to inspect or action=kill id=${job.id} to stop.`,
				{
					jobId: job.id,
					status: "running",
					detached: false,
					ownerSessionId: job.ownerSessionId ?? null,
					branchLeafId: job.branchLeafId ?? null,
					cwd: job.cwd ?? null,
				},
			);
		},
	};
}
