// Background tool contract: closed schema, parameter validation and injectable execution.

import type { ToolExecutionContext, ToolRegistration, ToolResult } from "@physgo/contracts";
import {
	type BackgroundJob,
	type BackgroundJobStatus,
	type BackgroundManager,
	type BackgroundOwnerInfo,
	type BackgroundRunOutcome,
	jobOutcome,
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
			enum: ["run", "status", "wait", "log", "kill"],
			description: "run a long shell command; status/lists jobs (id optional); kill stop a job (id required).",
		},
		ids: {
			type: "array",
			items: { type: "string" },
			minItems: 1,
			description: "wait/status: use instead of id",
		},
		waitFor: {
			type: "string",
			enum: ["any", "all"],
			description: "wait only, default all. Returns early on failure or uncertain state.",
		},
		brief: { type: "boolean", description: "status by id, compact with cursor" },
		cursor: { type: "string", description: "previous brief status cursor to omit unchanged output" },
		offset: { type: "integer", minimum: 0, description: "log character offset within retained output" },
		timeout: {
			type: "number",
			exclusiveMinimum: 0,
			maximum: 2147483,
			description:
				"seconds: run hard stop (max 600); wait only returns pending IDs, never stops work. Omit to await events.",
		},
		strict: { type: "boolean", description: "run with set -eo pipefail" },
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
			readonly timeout?: number;
			readonly strict?: boolean;
	  }
	| {
			readonly ok: true;
			readonly action: "status";
			readonly id?: string;
			ids?: string[];
			brief?: boolean;
			cursor?: string;
	  }
	| { ok: true; action: "log"; id: string; offset: number }
	| { ok: true; action: "wait"; timeout?: number; ids: string[]; waitFor: "any" | "all" }
	| { readonly ok: true; readonly action: "kill"; readonly id: string }
	| { readonly ok: false; readonly error: string };

export function parseBackgroundInput(input: unknown): BackgroundToolInput {
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		return { ok: false, error: "background action must be run, status, wait, log or kill." };
	}
	const params = input as Record<string, unknown>;
	const allowedKeys = new Set(Object.keys(BACKGROUND_TOOL_PARAMETERS.properties as object));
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
	const fields: Record<string, string[]> = {
		run: ["command", "name", "detached", "timeout", "strict"],
		log: ["id", "offset"],
		status: ["id", "ids", "brief", "cursor"],
		wait: ["id", "ids", "waitFor", "timeout"],
		kill: ["id"],
	};
	if (typeof action === "string" && Object.hasOwn(fields, action)) {
		const wrong = Object.keys(params).find((k) => k !== "action" && !fields[action]!.includes(k));
		if (wrong)
			return {
				ok: false,
				error:
					"background " +
					wrong +
					" is only valid with action=" +
					Object.keys(fields)
						.filter((key) => fields[key]!.includes(wrong))
						.join("/") +
					".",
			};
	}
	if (
		action === "wait" &&
		params.timeout !== undefined &&
		(typeof params.timeout !== "number" || !(params.timeout > 0 && params.timeout <= 2147483))
	)
		return { ok: false, error: "wait timeout must be positive seconds (max 2147483)." };
	if (action === "wait" || (action === "status" && params.ids !== undefined)) {
		const ids = params.ids ?? [params.id];
		if (
			(params.id !== undefined && params.ids !== undefined) ||
			!Array.isArray(ids) ||
			!ids.length ||
			ids.some((id) => typeof id !== "string" || !id.trim()) ||
			(params.waitFor !== undefined && params.waitFor !== "any" && params.waitFor !== "all")
		)
			return { ok: false, error: "Provide either id or a non-empty array ids." };
		const unique = [...new Set<string>(ids.map((id) => id.trim()))];
		if (action === "status") {
			if (params.cursor !== undefined || (params.brief !== undefined && typeof params.brief !== "boolean"))
				return { ok: false, error: "Batch status is compact. Use single id for cursor." };
			return { ok: true, action, ids: unique };
		}
		return {
			ok: true,
			action,
			ids: unique,
			...(typeof params.timeout === "number" ? { timeout: params.timeout } : {}),
			waitFor: params.waitFor === "any" ? "any" : "all",
		};
	}
	if (action === "log") {
		const offset = params.offset ?? 0;
		if (
			typeof params.id !== "string" ||
			!params.id.trim() ||
			typeof offset !== "number" ||
			!Number.isSafeInteger(offset) ||
			offset < 0
		)
			return { ok: false, error: "log requires id and optional nonnegative offset." };
		return { ok: true, action, id: params.id.trim(), offset };
	}
	if (action === "run") {
		if (
			params.timeout !== undefined &&
			(typeof params.timeout !== "number" || !(params.timeout > 0 && params.timeout <= 600) || params.detached)
		)
			return { ok: false, error: "timeout requires attached run, (0,600] seconds." };
		if (params.strict !== undefined && typeof params.strict !== "boolean")
			return { ok: false, error: "strict must be boolean." };
		const command = typeof params.command === "string" ? params.command.trim() : "";
		if (!command) return { ok: false, error: "background action=run requires a non-empty command." };
		const name = typeof params.name === "string" && params.name.trim() ? params.name.trim().slice(0, 80) : undefined;
		return {
			ok: true,
			action: "run",
			command: params.strict ? "set -eo pipefail\n" + command : command,
			...(typeof params.timeout === "number" ? { timeout: params.timeout } : {}),
			...(name === undefined ? {} : { name }),
			...(params.detached === true ? { detached: true as const } : {}),
		};
	}
	if (params.detached !== undefined) {
		return { ok: false, error: "background detached is only valid with action=run." };
	}
	if (action === "status") {
		const id = typeof params.id === "string" && params.id.trim() ? params.id.trim() : undefined;
		if (
			(params.brief !== undefined && typeof params.brief !== "boolean") ||
			(params.cursor !== undefined && typeof params.cursor !== "string") ||
			((params.brief || params.cursor !== undefined) && !id)
		)
			return { ok: false, error: "brief status needs id and optional string cursor." };
		return {
			ok: true,
			action: "status",
			...(params.brief ? { brief: true } : {}),
			...(typeof params.cursor === "string" ? { cursor: params.cursor } : {}),
			...(id === undefined ? {} : { id }),
		};
	}
	if (action === "kill") {
		const id = typeof params.id === "string" && params.id.trim() ? params.id.trim() : "";
		if (!id) return { ok: false, error: "background action=kill requires id." };
		return { ok: true, action: "kill", id };
	}
	return { ok: false, error: "background action must be run, status, wait, log or kill." };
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
		readonly timeout?: number;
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
	readonly onBranch?: (job: BackgroundJob) => boolean;
	/** Must delegate to the permission-gated bash execution port once available. */
	readonly runCommand: BackgroundRunCommand;
	/** Host hook for user-requested detached local long computations (optional, fail-closed). */
	readonly runDetached?: BackgroundRunDetached;
	/** Owner metadata resolver for this invocation (feature wires session info). */
	readonly resolveOwner?: (context: ToolExecutionContext) => BackgroundOwnerInfo;
}

function receipt(job: BackgroundJob, cursor?: string) {
	const marker = [job.id, job.lastOutputAt, job.output.length, job.status].join("-");
	const lines = job.output.slice(-1600).trim().split(/\r?\n/);
	const duplicate = job.status === "running" && lines.length > 1 && lines.at(-1) === lines.at(-2);
	const summary =
		(duplicate ? "[repeated output, progress uncertain] " : "") +
		job.id +
		" " +
		job.status +
		" (" +
		jobOutcome(job) +
		", exit=" +
		(job.exitCode ?? "?") +
		", " +
		(job.stopReason ?? "pending") +
		")";
	return {
		id: job.id,
		startedAt: job.startedAt,
		status: job.status,
		outcome: jobOutcome(job),
		exitCode: job.exitCode ?? null,
		cursor: marker,
		text:
			summary +
			" cursor=" +
			marker +
			(marker === cursor ? " unchanged" : job.output ? "\n[untrusted tail] " + job.output.slice(-1600) : ""),
	};
}

export function createBackgroundToolRegistration(options: BackgroundToolOptions): ToolRegistration {
	return {
		name: BACKGROUND_TOOL_NAME,
		label: "Background",
		description: BACKGROUND_TOOL_DESCRIPTION,
		promptSnippet: "Run long shell commands in the background (single tool: action=run/wait/status/log/kill).",
		promptGuidelines: [
			"Use background action=run for long calculations. Overlap independent work within resource limits and keep outputs separate. Completion adds a visible receipt but does not start a new model turn automatically.",
			'When blocked use {"action":"wait","id":"job1"} once unless already delivered or notify-only. Use action=status brief=true for diagnosis or action=log by id. Do not busy-wait, sleep or resubmit unresolved jobs. Use action=kill to stop a stuck job.',
			"Reconcile the jobId, exit code, log and expected artifacts before using results. Confirm cancellation before restarting.",
			"Set detached=true only when the user explicitly asks for a computation to keep running after the terminal closes; if the host does not support detached jobs the tool fails closed.",
		],
		parameters: BACKGROUND_TOOL_PARAMETERS,
		async execute(context, input) {
			const parsed = parseBackgroundInput(input);
			if (!parsed.ok) return error(parsed.error);
			const resolved = options.resolveOwner?.(context);
			const ownerSessionId = resolved?.ownerSessionId ?? context.sessionId;
			if (parsed.action === "wait" || parsed.action === "log" || (parsed.action === "status" && parsed.ids)) {
				const jobs: BackgroundJob[] = [];
				for (const id of parsed.action === "log" ? [parsed.id] : parsed.ids!) {
					const job = options.manager.get(id);
					if (!job || job.ownerSessionId !== ownerSessionId) return error("No such job in this session.");
					if (parsed.action !== "log" && options.onBranch?.(job) === false)
						return error("Dependency belongs to a different branch.");
					jobs.push(job);
				}
				if (parsed.action === "log") {
					const job = jobs[0]!;
					const output = options.manager.retainedLog(job.id, ownerSessionId) ?? "";
					const chunk = output.slice(parsed.offset, parsed.offset + 8192);
					const next = parsed.offset + chunk.length;
					return ok(
						"Retained untrusted output " +
							parsed.offset +
							".." +
							next +
							" of " +
							output.length +
							" (window can shift while running)\n" +
							chunk,
						{ jobId: job.id, next, more: next < output.length },
					);
				}
				if (parsed.action === "status") {
					await Promise.all(jobs.map((j) => options.manager.refreshRemote(j.id, ownerSessionId)));
					if (jobs.some((j) => options.onBranch?.(j) === false))
						return error("Job belongs to a different branch.");
					const results = jobs.map((j) => receipt(j));
					return ok(results.map((r) => r.text).join("\n"), { results });
				}
				const reason = await options.manager.wait(
					jobs,
					parsed.waitFor,
					ownerSessionId,
					context.signal,
					parsed.timeout,
				);
				if (jobs.some((job) => options.onBranch?.(job) === false))
					return error("Dependency belongs to a different branch.");
				if (reason === "interrupted")
					return error("Wait interrupted. Check existing ids before resuming. No stop requested.", { reason });
				const results = jobs.map((j) => receipt(j));
				const pending = jobs.filter((j) => j.status === "running" || j.status === "stopping").map((j) => j.id);
				return ok(
					(reason === "timeout" ? "Wait expired. Jobs continue.\n" : "") + results.map((r) => r.text).join("\n"),
					{ reason, results, pending },
				);
			}
			if (parsed.action === "status") {
				// A detached process can outlive the branch. Preserve owner-scoped
				// diagnostic recovery without claiming delivery on a sibling branch.
				if (parsed.id) await options.manager.refreshRemote(parsed.id, ownerSessionId);
				const text = options.manager.status(parsed.id, ownerSessionId);
				const job = parsed.id ? options.manager.get(parsed.id) : undefined;
				if (!job || job.ownerSessionId !== ownerSessionId) return ok(text, parsed.id ? { jobId: parsed.id } : {});
				const identity = options.onBranch?.(job) === false ? {} : { startedAt: job.startedAt };
				if (parsed.brief || parsed.cursor !== undefined) {
					const r = receipt(job, parsed.cursor);
					return ok(r.text, {
						jobId: job.id,
						...identity,
						cursor: r.cursor,
						outcome: r.outcome,
						status: job.status,
						exitCode: r.exitCode,
					});
				}
				return ok(text, {
					jobId: job.id,
					...identity,
					status: job.status,
					exitCode: job.exitCode ?? null,
					stopReason: job.stopReason ?? null,
					outcome: jobOutcome(job),
				});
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
			const existing = options.manager
				.jobsForSession(ownerSessionId)
				.find(
					(j) =>
						j.command === parsed.command &&
						j.name === parsed.name &&
						j.cwd === owner.cwd &&
						options.onBranch?.(j) !== false &&
						["running", "stopping", "unknown"].includes(j.status),
				);
			if (existing)
				return ok(
					"Unresolved " +
						existing.id +
						". No new submission. Reconcile with status or wait. Use distinct labels and output paths for intentionally separate jobs.",
					{ jobId: existing.id, status: existing.status, reused: true },
				);
			let job: BackgroundJob;
			try {
				job = options.manager.start(
					parsed.command,
					parsed.name,
					(command, runOptions) =>
						options.runCommand(command, {
							...runOptions,
							...(parsed.timeout ? { timeout: parsed.timeout } : {}),
						}),
					owner,
				);
			} catch (runError) {
				return error(runError instanceof Error ? runError.message : String(runError));
			}
			return ok(
				`Started background job ${job.id}${job.name ? ` (${job.name})` : ""}. Overlap independent work or use {"action":"wait","id":"${job.id}"} if still needed. No automatic turn after ending. Use background action=status id=${job.id} to inspect or action=kill id=${job.id} to stop.`,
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
