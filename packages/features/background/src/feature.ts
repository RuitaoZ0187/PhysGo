// Headless background feature: registers the background tool and routes job
// commands through the runtime's unified gated nested bash executor.

import type {
	Feature,
	FeatureContext,
	NestedToolExecutor,
	SessionPort,
	ToolExecutionContext,
	ToolResult,
} from "@physgo/contracts";
import { runManagedBash } from "./handoff.ts";
import {
	BackgroundManager,
	type BackgroundManagerOptions,
	type BackgroundNotificationSink,
	type BackgroundOwnerInfo,
} from "./manager.ts";
import { type BackgroundRunDetached, createBackgroundToolRegistration } from "./tool.ts";

export const BACKGROUND_FEATURE_ID = "background";
export const DEFAULT_BACKGROUND_JOB_TIMEOUT_MS = 24 * 60 * 60_000;

export interface BackgroundFeatureOptions {
	readonly reminderMs?: number;
	readonly maxReminders?: number;
	readonly now?: () => number;
	readonly maxOutputChars?: number;
	/** Optional timeout for the underlying nested bash call (default 24h). */
	readonly jobTimeoutMs?: number;
	/** Optional explicit notification sink; defaults to FeatureContext.notifications. */
	readonly sendMessage?: (content: string, details: Record<string, unknown>, signal?: AbortSignal) => unknown;
	/** Enables on-disk persistence under `<agentDir>/physgo/background/jobs/`. */
	readonly agentDir?: string;
	/** Explicit owner metadata (overridden/filled by FeatureContext.session when sessionInfoFromContext is not false). */
	readonly owner?: BackgroundOwnerInfo | (() => BackgroundOwnerInfo | undefined);
	/** Take session id / branch leaf / cwd from FeatureContext.session at register time (default true). */
	readonly sessionInfoFromContext?: boolean;
	/** Optional shared manager instance; when provided the feature does not create/shutdown it. */
	readonly manager?: BackgroundManager;
	/** Host hook for detached local long computations (absent = fail closed). */
	readonly runDetached?: BackgroundRunDetached;
	readonly isPidAlive?: (pid: number) => boolean;
	readonly readProcessStartTime?: (pid: number) => string | undefined;
	readonly signalProcess?: (pid: number, signal?: NodeJS.Signals | number) => boolean;
	readonly maxOutputTailChars?: number;
}

export interface BackgroundFeature extends Feature {
	manageBash(
		command: string,
		context: ToolExecutionContext,
		foreground: boolean,
		run: (context: ToolExecutionContext, hardLimitMs: number) => Promise<ToolResult>,
	): Promise<ToolResult>;
	readonly manager: BackgroundManager;
	/** Deliver queued completion notifications when the owning session becomes active again. */
	flushQueuedNotifications?(ownerSessionId?: string): number;
	dispose(): void;
}

function textOf(result: ToolResult): string {
	return result.content.map((block) => block.text).join("\n");
}

function bashOutcome(result: ToolResult) {
	const details = result.details as
		| {
				exitCode?: unknown;
				scientificFailure?: unknown;
				code?: unknown;
				timedOut?: unknown;
				stopReason?: unknown;
				fullOutputPath?: unknown;
		  }
		| undefined;
	const exitCode =
		typeof details?.exitCode === "number" || details?.exitCode === null ? (details.exitCode as number | null) : null;
	// Managed bash prefixes its text result with an `exit=N` envelope;
	// the background job already stores exitCode separately. Keep the
	// real command output only so logs and status do not duplicate or
	// include the synthetic envelope.
	const text = textOf(result).replace(/^exit=(?:\?|-?\d+)\n/, "");
	const isError = result.isError === true;
	let stopReason: string | undefined;
	if (isError) {
		const candidate =
			typeof details?.stopReason === "string" && details.stopReason.trim()
				? details.stopReason.trim()
				: details?.code === "TIMEOUT" ||
						details?.timedOut === true ||
						/timeout:\d+|\[nestedTool:TIMEOUT\]|timed out/i.test(text)
					? "timeout"
					: undefined;
		if (details?.code === "DENIED" || /^\[(?:permission:|nestedTool:(?:DENIED|PERMISSION))/i.test(text))
			stopReason = "denied";
		else if (candidate !== undefined) stopReason = candidate;
	} else if (typeof details?.stopReason === "string" && details.stopReason.trim()) {
		stopReason = details.stopReason.trim();
	}
	const fullOutputPath =
		typeof details?.fullOutputPath === "string" && details.fullOutputPath.length > 0
			? details.fullOutputPath
			: undefined;
	return {
		text,
		isError,
		exitCode,
		...(details?.scientificFailure === true ? { scientificFailure: true } : {}),
		...(stopReason === undefined ? {} : { stopReason }),
		...(fullOutputPath === undefined ? {} : { fullOutputPath }),
	};
}

function baseOwnerOf(
	owner: BackgroundOwnerInfo | (() => BackgroundOwnerInfo | undefined) | undefined,
): BackgroundOwnerInfo {
	if (typeof owner === "function") {
		try {
			return owner() ?? {};
		} catch {
			return {};
		}
	}
	return owner ?? {};
}

function branchLeafOf(session: SessionPort | undefined): string | null | undefined {
	if (!session) return undefined;
	try {
		const branch = session.getBranch();
		if (branch.length === 0) return null;
		return branch[branch.length - 1]?.id ?? null;
	} catch {
		return undefined;
	}
}

function sessionIdOf(session: SessionPort | undefined): string | undefined {
	if (!session) return undefined;
	try {
		const id = session.id;
		return typeof id === "string" && id.length > 0 ? id : undefined;
	} catch {
		return undefined;
	}
}

export function createBackgroundFeature(options: BackgroundFeatureOptions = {}): BackgroundFeature {
	const jobTimeoutMs = options.jobTimeoutMs ?? DEFAULT_BACKGROUND_JOB_TIMEOUT_MS;
	if (
		typeof jobTimeoutMs !== "number" ||
		!Number.isSafeInteger(jobTimeoutMs) ||
		jobTimeoutMs <= 0 ||
		jobTimeoutMs > 2147483647
	) {
		throw new Error("invalid background jobTimeoutMs");
	}
	const explicitNotify = options.sendMessage;
	let contextNotify:
		| ((content: string, details: Record<string, unknown>, signal?: AbortSignal) => unknown)
		| undefined;
	const sinkCleanups: Array<() => void> = [];
	let registeredSession: SessionPort | undefined;
	const sessionInfoFromContext = options.sessionInfoFromContext !== false;

	function resolveFeatureOwner(): BackgroundOwnerInfo {
		const base = baseOwnerOf(options.owner);
		const baseOwnerSessionId = base.ownerSessionId ?? base.sessionId;
		const baseBranchLeafId = base.branchLeafId !== undefined ? base.branchLeafId : base.leafId;
		const baseCwd = base.cwd;
		const baseNormalized: BackgroundOwnerInfo = {
			...(baseOwnerSessionId !== undefined ? { ownerSessionId: baseOwnerSessionId } : {}),
			...(baseBranchLeafId !== undefined ? { branchLeafId: baseBranchLeafId } : {}),
			...(baseCwd !== undefined ? { cwd: baseCwd } : {}),
		};
		if (!sessionInfoFromContext || !registeredSession) return baseNormalized;
		const session = registeredSession;
		let ownerSessionId: string | undefined = baseOwnerSessionId;
		let cwd: string | undefined = baseCwd;
		const sessionId = sessionIdOf(session);
		if (sessionId !== undefined) ownerSessionId = sessionId;
		try {
			const sessionCwd = session.cwd;
			if (typeof sessionCwd === "string" && sessionCwd.length > 0) cwd = sessionCwd;
		} catch {
			// keep base owner
		}
		const leaf = branchLeafOf(session);
		const branchLeafId = leaf !== undefined ? leaf : baseBranchLeafId;
		return {
			...(ownerSessionId !== undefined ? { ownerSessionId } : {}),
			...(branchLeafId !== undefined ? { branchLeafId } : {}),
			...(cwd !== undefined ? { cwd } : {}),
		};
	}

	let manager: BackgroundManager;
	let ownsManager = false;
	if (options.manager !== undefined) {
		manager = options.manager;
	} else {
		ownsManager = true;
		const managerOptions: BackgroundManagerOptions = {
			sendMessage(content, details, signal) {
				const ownerSessionId =
					typeof details.ownerSessionId === "string" && details.ownerSessionId.length > 0
						? details.ownerSessionId
						: undefined;
				if (ownerSessionId !== undefined) {
					const currentId = sessionIdOf(registeredSession);
					if (currentId !== ownerSessionId) return;
				}
				const target = explicitNotify ?? contextNotify;
				if (!target) return;
				try {
					const result = target(content, details, signal);
					if (result && typeof (result as Promise<void>).catch === "function") {
						void (result as Promise<void>).catch(() => {});
					}
				} catch {
					// Notification/wake is best-effort and must not break job settlement.
				}
			},
			owner: () => resolveFeatureOwner(),
			...(options.reminderMs === undefined ? {} : { reminderMs: options.reminderMs }),
			...(options.maxReminders === undefined ? {} : { maxReminders: options.maxReminders }),
			...(options.now === undefined ? {} : { now: options.now }),
			...(options.maxOutputChars === undefined ? {} : { maxOutputChars: options.maxOutputChars }),
			...(options.agentDir === undefined ? {} : { agentDir: options.agentDir }),
			...(options.isPidAlive === undefined ? {} : { isPidAlive: options.isPidAlive }),
			...(options.readProcessStartTime === undefined ? {} : { readProcessStartTime: options.readProcessStartTime }),
			...(options.signalProcess === undefined ? {} : { signalProcess: options.signalProcess }),
			...(options.maxOutputTailChars === undefined ? {} : { maxOutputTailChars: options.maxOutputTailChars }),
		};
		manager = new BackgroundManager(managerOptions);
	}

	return {
		id: BACKGROUND_FEATURE_ID,
		manageBash(command, context, foreground, run) {
			return runManagedBash(
				manager,
				{
					ownerSessionId: context.sessionId,
					cwd: context.cwd,
					branchLeafId: branchLeafOf(registeredSession) ?? null,
				},
				command,
				context,
				foreground,
				jobTimeoutMs,
				run,
				bashOutcome,
			);
		},
		manager,
		flushQueuedNotifications(ownerSessionId?: string): number {
			return manager.flushQueuedNotifications(ownerSessionId);
		},
		register(context: FeatureContext): void {
			registeredSession = context.session;
			if (options.sendMessage === undefined) {
				contextNotify = (content, details, signal) => {
					const notifications = context.notifications;
					if (!notifications) return;
					return notifications.notify({ source: "background", content, details, ...(signal ? { signal } : {}) });
				};
			}
			const sinkIds = new Set<string>();
			const sessionId = sessionIdOf(context.session);
			if (sessionId !== undefined) sinkIds.add(sessionId);
			const configuredOwner = resolveFeatureOwner().ownerSessionId;
			if (configuredOwner !== undefined) sinkIds.add(configuredOwner);
			if (sinkIds.size > 0) {
				const notifications = context.notifications;
				const sink: BackgroundNotificationSink =
					explicitNotify ??
					((content, details, signal) =>
						notifications
							? notifications.notify({ source: "background", content, details, ...(signal ? { signal } : {}) })
							: undefined);
				for (const id of sinkIds) sinkCleanups.push(manager.bindSink(id, sink));
			}
			const executor: NestedToolExecutor | undefined = context.executeTool;
			context.tools.register(
				createBackgroundToolRegistration({
					manager,
					onBranch(job) {
						return (
							!sessionInfoFromContext ||
							!job.branchLeafId ||
							registeredSession?.getBranch().some((e) => e.id === job.branchLeafId) === true
						);
					},
					resolveOwner(toolContext) {
						const base = resolveFeatureOwner();
						if (!sessionInfoFromContext) {
							const ownerSessionId = base.ownerSessionId ?? toolContext.sessionId;
							const cwd = base.cwd ?? toolContext.cwd;
							return {
								ownerSessionId,
								cwd,
								...(base.branchLeafId !== undefined ? { branchLeafId: base.branchLeafId } : {}),
							};
						}
						const leaf = branchLeafOf(registeredSession);
						const branchLeafId = leaf !== undefined ? leaf : base.branchLeafId;
						return {
							ownerSessionId: toolContext.sessionId,
							cwd: toolContext.cwd,
							...(branchLeafId !== undefined ? { branchLeafId } : {}),
						};
					},
					...(options.runDetached === undefined ? {} : { runDetached: options.runDetached }),
					async runCommand(command, runOptions) {
						if (!executor) {
							return { text: "background bash executor unavailable (fail-closed).", isError: true };
						}
						const result = await executor(
							"bash",
							{ command, ...(runOptions.timeout ? { timeout: runOptions.timeout } : {}) },
							{
								signal: runOptions.signal,
								timeoutMs: jobTimeoutMs,
								background: true,
								...(runOptions.onPid === undefined ? {} : { onPid: runOptions.onPid }),
								onOutput: (data: string) => {
									if (typeof data === "string" && data.length > 0) runOptions.onUpdate(data);
								},
							},
						);
						return bashOutcome(result);
					},
				}),
			);
		},
		dispose(): void {
			for (const cleanup of sinkCleanups.splice(0)) {
				try {
					cleanup();
				} catch {
					// best-effort sink cleanup
				}
			}
			contextNotify = undefined;
			registeredSession = undefined;
			if (ownsManager) manager.shutdown();
		},
	};
}
