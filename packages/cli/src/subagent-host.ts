// Own isolated subagent child-process host: fixed Node + own worker entry,
// clean explicit env, JSONL protocol over stdio, readiness/stop timeouts,
// bounded line/stderr buffers and listener/event sanitization. Never spawns the
// legacy pi-clean bundle or inherits the caller's full environment.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
	DecisionPort,
	PermissionDecision,
	PermissionRequest,
	PromptImage,
	QuestionPort,
	ToolApprovalPort,
} from "@physgo/contracts";
import { scienceCandidates } from "@physgo/permission";
import type {
	SubagentChildHandle,
	SubagentHostEvent,
	SubagentHostPort,
	SubagentHostStartRequest,
	SubagentHostStatus,
	SubagentSendMode,
	SubagentWorkerRuntimeConfig,
} from "@physgo/subagents";
import * as tree from "@physgo/subagents";
import {
	agentCategories,
	agentThinkingObservation,
	agentToolObservation,
	childEntryUsage,
	DISCUSSION_DISPLAY_LIMIT,
} from "@physgo/subagents";

import { storeImage } from "./session-image.ts";
import { type CheckpointChild, completedVersion, createIdleHandle, openPrivateCheckpoint } from "./subagent-suspend.ts";
import { encodeForkFrames } from "./subagent-worker-state.ts";
export const DEFAULT_SUBAGENT_WORKER_ENTRY = fileURLToPath(new URL("./subagent-worker.ts", import.meta.url));

function workerUsage(value: unknown) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return;
	const { tokens, window, cachePercent, contextTokens } = value as Record<string, unknown>;
	if (typeof window !== "number" || !Number.isSafeInteger(window) || window <= 0) return;
	if (tokens !== null && (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens < 0)) return;
	const cache = typeof cachePercent === "number" && cachePercent >= 0 && cachePercent <= 100 ? cachePercent : null;
	const rawCapacity = (value as Record<string, unknown>).capacity;
	const capacity =
		rawCapacity &&
		typeof rawCapacity === "object" &&
		!Array.isArray(rawCapacity) &&
		(() => {
			const c = rawCapacity as Record<string, unknown>;
			const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
			if (
				typeof c.engine !== "string" ||
				typeof c.compactionMode !== "string" ||
				!finite(c.usableTokens) ||
				!finite(c.reserveTokens) ||
				!finite(c.bodyThresholdTokens) ||
				!finite(c.toolReliefThresholdTokens) ||
				!finite(c.pressureThresholdTokens) ||
				!finite(c.pressureFraction) ||
				!finite(c.toolReliefFraction) ||
				typeof c.autoEnabled !== "boolean" ||
				!c.notes ||
				typeof c.notes !== "object" ||
				Array.isArray(c.notes)
			)
				return false;
			const notes = c.notes as Record<string, unknown>;
			for (const key of ["committed", "prepared", "stale", "warningCount"] as const)
				if (typeof notes[key] !== "number" || !Number.isSafeInteger(notes[key]) || (notes[key] as number) < 0)
					return false;
			if (typeof notes.corrupt !== "boolean") return false;
			if (c.usedTokens !== null && !finite(c.usedTokens)) return false;
			if (c.bodyTokens !== null && !finite(c.bodyTokens)) return false;
			return true;
		})();
	const safeCapacity =
		capacity && rawCapacity && typeof rawCapacity === "object" && !Array.isArray(rawCapacity)
			? (() => {
					const c = rawCapacity as Record<string, unknown>;
					const n = c.notes as Record<string, unknown>;
					return {
						engine: String(c.engine).slice(0, 160),
						compactionMode: String(c.compactionMode).slice(0, 40),
						usableTokens: c.usableTokens as number,
						reserveTokens: c.reserveTokens as number,
						bodyThresholdTokens: c.bodyThresholdTokens as number,
						toolReliefThresholdTokens: c.toolReliefThresholdTokens as number,
						pressureThresholdTokens: c.pressureThresholdTokens as number,
						pressureFraction: c.pressureFraction as number,
						toolReliefFraction: c.toolReliefFraction as number,
						usedTokens: c.usedTokens as number | null,
						bodyTokens: c.bodyTokens as number | null,
						autoEnabled: c.autoEnabled as boolean,
						notes: {
							committed: n.committed as number,
							prepared: n.prepared as number,
							stale: n.stale as number,
							corrupt: n.corrupt as boolean,
							warningCount: n.warningCount as number,
						},
					};
				})()
			: undefined;
	const rawCapture = (value as Record<string, unknown>).captureInfo;
	const captureInfo =
		rawCapture &&
		typeof rawCapture === "object" &&
		!Array.isArray(rawCapture) &&
		(() => {
			const c = rawCapture as Record<string, unknown>;
			if (
				typeof c.id !== "number" ||
				!Number.isSafeInteger(c.id) ||
				typeof c.capturedAt !== "number" ||
				!Number.isFinite(c.capturedAt) ||
				typeof c.guard !== "string" ||
				typeof c.baselineMatchesCurrentLeaf !== "boolean"
			)
				return false;
			if (c.provider !== undefined && typeof c.provider !== "string") return false;
			if (c.model !== undefined && typeof c.model !== "string") return false;
			return true;
		})();
	const safeCapture =
		captureInfo && rawCapture && typeof rawCapture === "object" && !Array.isArray(rawCapture)
			? (() => {
					const c = rawCapture as Record<string, unknown>;
					return {
						id: c.id as number,
						capturedAt: c.capturedAt as number,
						guard: String(c.guard).slice(0, 40),
						baselineMatchesCurrentLeaf: c.baselineMatchesCurrentLeaf as boolean,
						...(c.matchesCurrentEnvironment === true || c.matchesCurrentEnvironment === false
							? { matchesCurrentEnvironment: c.matchesCurrentEnvironment }
							: {}),
						...(c.modelChangedSinceCapture === true ? { modelChangedSinceCapture: true } : {}),
						...(typeof c.provider === "string" ? { provider: c.provider.slice(0, 120) } : {}),
						...(typeof c.model === "string" ? { model: c.model.slice(0, 200) } : {}),
					};
				})()
			: undefined;
	return {
		tokens,
		window,
		cachePercent: cache,
		...(typeof contextTokens === "number" && Number.isSafeInteger(contextTokens) && contextTokens >= 0
			? { contextTokens }
			: {}),
		categories: agentCategories((value as Record<string, unknown>).categories),
		reconstruction: childEntryUsage((value as Record<string, unknown>).reconstruction),
		...(safeCapacity ? { capacity: safeCapacity } : {}),
		...(safeCapture ? { captureInfo: safeCapture } : {}),
	};
}
export interface SubagentProcessHostOptions {
	/** Explicit agent directory for the isolated child runtime. */
	readonly agentDir: string;
	/** Explicit workspace cwd for the child process. */
	readonly workspace: string;
	/** Explicit isolated HOME forwarded to the child (or env.HOME; required). */
	readonly homeDir?: string;
	/** Explicit isolated TMPDIR forwarded to the child (or env.TMPDIR; required and cannot equal agentDir/HOME). */
	readonly tmpDir?: string;
	/** Explicit environment from which only safe keys are selected. */
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly workspaceContextFiles?: boolean;
	/** Extra explicit env entries for trusted host wiring/tests. */
	readonly extraEnv?: Readonly<Record<string, string>>;
	/** Worker entry path; defaults to our own subagent-worker.ts (never pi-clean). */
	readonly workerEntry?: string;
	/** Maximum simultaneous child processes (default 8). */
	readonly maxProcesses?: number;
	/** Ready handshake timeout per child (default 5000ms). */
	readonly readyTimeoutMs?: number;
	/** Graceful shutdown timeout per child before SIGKILL (default 2000ms). */
	readonly stopTimeoutMs?: number;
	/** Maximum stdout/protocol line bytes accepted from a worker (default 256 KiB). */
	readonly maxLineBytes?: number;
	/** Maximum stderr bytes retained in memory (content is never exposed) (default 8 KiB). */
	readonly maxStderrBytes?: number;
	/** Parent-host authorization for a child agent's permission-gated tool call. */
	readonly permissionRequestHandler?: (
		request: PermissionRequest,
		signal?: AbortSignal,
	) => Promise<PermissionDecision>;
	/** Parent conversation's interactive ports for child question/approval requests. */
	readonly questionPort?: QuestionPort;
	readonly approvalPort?: ToolApprovalPort;
	readonly chatApprovalPort?: (owner: {
		parentSessionId: string;
		parentGeneration: number;
		alias: string;
		chatCreatedAt: number;
	}) => ToolApprovalPort;
	readonly decisionPort?: DecisionPort;
	/** Parent runtime capabilities forwarded to each isolated worker process. */
	readonly workerRuntime?: SubagentWorkerRuntimeConfig;
}

interface ChildRecord {
	readonly alias: string;
	readonly child: ChildProcessWithoutNullStreams;
	readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
	readonly exitInfo: () => { code: number | null; signal: NodeJS.Signals | null } | undefined;
	stop: () => Promise<void>;
	markExited: (code: number | null, signal: NodeJS.Signals | null) => void;
	isStopping: () => boolean;
	setStopping: () => void;
	rejectReady: (error: Error) => void;
	resolveReady: () => void;
}

function isStatus(value: unknown): value is SubagentHostStatus {
	return value === "running" || value === "idle" || value === "failed" || value === "offline";
}

function isSendMode(value: unknown): value is SubagentSendMode {
	return value === "followup" || value === "inject" || value === "interrupt";
}

function positiveNumber(value: unknown, fallback: number, name: string): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		throw new Error(`invalid subagent host ${name}`);
	}
	return value;
}

export function createSubagentProcessHost(options: SubagentProcessHostOptions): SubagentHostPort {
	if (typeof options.agentDir !== "string" || options.agentDir.trim().length === 0) {
		throw new Error("subagent process host agentDir is required");
	}
	if (typeof options.workspace !== "string" || options.workspace.trim().length === 0) {
		throw new Error("subagent process host workspace is required");
	}
	const agentDir = resolve(options.agentDir);
	const workspace = resolve(options.workspace);
	const sourceEnv = options.env ?? {};
	const explicitHome =
		options.homeDir ??
		(typeof sourceEnv.HOME === "string" && sourceEnv.HOME.trim().length > 0 ? sourceEnv.HOME : undefined);
	if (!explicitHome) throw new Error("subagent process host homeDir is required (explicit homeDir or env.HOME)");
	const explicitTmp =
		options.tmpDir ??
		(typeof sourceEnv.TMPDIR === "string" && sourceEnv.TMPDIR.trim().length > 0 ? sourceEnv.TMPDIR : undefined);
	if (!explicitTmp) throw new Error("subagent process host tmpDir is required (explicit tmpDir or env.TMPDIR)");
	const homeDir = resolve(explicitHome);
	const tmpDir = resolve(explicitTmp);
	if (tmpDir === agentDir) throw new Error("subagent process host TMPDIR cannot be agentDir");
	if (tmpDir === homeDir) throw new Error("subagent process host TMPDIR cannot be HOME");
	const RESERVED_EXTRA_ENV = new Set([
		"PATH",
		"HOME",
		"TMPDIR",
		"LANG",
		"PI_SUBAGENT",
		"PHYSGO_SUBAGENT_ROLE",
		"PHYSGO_AGENT_DIR",
		"PHYSGO_WORKSPACE",
	]);
	for (const key of Object.keys(options.extraEnv ?? {})) {
		if (RESERVED_EXTRA_ENV.has(key)) {
			throw new Error(`subagent process host extraEnv cannot override reserved key: ${key}`);
		}
	}
	const workerEntry = resolve(options.workerEntry ?? DEFAULT_SUBAGENT_WORKER_ENTRY);
	if (!existsSync(workerEntry)) throw new Error(`subagent worker entry not found: ${workerEntry}`);
	let workerStat: ReturnType<typeof statSync>;
	try {
		workerStat = statSync(workerEntry);
	} catch (error) {
		throw new Error(`subagent worker entry unreadable: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!workerStat.isFile()) throw new Error(`subagent worker entry is not a regular file: ${workerEntry}`);
	const maxProcesses = positiveNumber(options.maxProcesses, 8, "maxProcesses");
	if (!Number.isInteger(maxProcesses)) throw new Error("invalid subagent host maxProcesses");
	const readyTimeoutMs = positiveNumber(options.readyTimeoutMs, 5_000, "readyTimeoutMs");
	const stopTimeoutMs = positiveNumber(options.stopTimeoutMs, 2_000, "stopTimeoutMs");
	const maxLineBytes = positiveNumber(options.maxLineBytes, 256 * 1024, "maxLineBytes");
	const maxStderrBytes = positiveNumber(options.maxStderrBytes, 8 * 1024, "maxStderrBytes");
	const parentQuestionPort = options.questionPort;
	const parentApprovalPort = options.approvalPort;
	const parentDecisionPort = options.decisionPort;
	const listeners = new Set<(event: SubagentHostEvent) => void>();
	const children = new Map<string, ChildRecord>();
	let disposed = false;
	let taskTmpCounter = 0;

	function emit(event: SubagentHostEvent): void {
		if (disposed) return;
		for (const listener of [...listeners]) {
			try {
				listener(event);
			} catch {
				// Listener failures must not corrupt supervisor state.
			}
		}
	}

	function selectEnv(request: SubagentHostStartRequest, taskTmp: string): NodeJS.ProcessEnv {
		const pick = (key: string, fallback: string): string => {
			const value = sourceEnv[key];
			return typeof value === "string" && value.length > 0 ? value : fallback;
		};
		return {
			...Object.fromEntries(
				Object.entries(scienceCandidates(sourceEnv)).map(([key, value]) => ["PHYSGO_BASH_" + key, value]),
			),
			PATH: pick("PATH", "/usr/bin:/bin"),
			HOME: homeDir,
			TMPDIR: taskTmp,
			LANG: pick("LANG", "C"),
			PI_SUBAGENT: "1",
			...(options.workspaceContextFiles === false ? { PHYSGO_NO_CONTEXT_FILES: "1" } : {}),
			PHYSGO_SUBAGENT_ROLE: request.role,
			PHYSGO_AGENT_DIR: agentDir,
			PHYSGO_WORKSPACE: workspace,
			...(process.env.PHYSGO_SELECTED_STATE ? { PHYSGO_SELECTED_STATE: process.env.PHYSGO_SELECTED_STATE } : {}),
			PI_CODING_AGENT_DIR: agentDir,
			...(typeof sourceEnv.PHYSGO_DISPLAY_HOME === "string"
				? { PHYSGO_DISPLAY_HOME: sourceEnv.PHYSGO_DISPLAY_HOME }
				: {}),
			...(typeof sourceEnv.PHYSGO_DATA_ROOT === "string" ? { PHYSGO_DATA_ROOT: sourceEnv.PHYSGO_DATA_ROOT } : {}),
			...(typeof sourceEnv.PI_OFFLINE === "string" ? { PI_OFFLINE: sourceEnv.PI_OFFLINE } : {}),
			...(options.extraEnv ?? {}),
		};
	}

	async function writeLine(record: ChildRecord, payload: unknown, allowStopping = false, fork = false): Promise<void> {
		if (record.isStopping() && !allowStopping) throw Error("subagent worker is stopping");
		if (record.child.stdin.destroyed || record.child.stdin.writableEnded) {
			throw Error("subagent worker stdin is closed");
		}
		let line = `${JSON.stringify(payload)}\n`;
		if (Buffer.byteLength(line, "utf8") > (fork ? Math.min(maxLineBytes, 256 * 1024) : maxLineBytes)) {
			if (!fork) throw Error("subagent worker message exceeds maxLineBytes");
			line = encodeForkFrames(line, maxLineBytes);
		}
		return new Promise<void>((resolveWrite, rejectWrite) => {
			try {
				record.child.stdin.write(line, (error) => {
					if (error) rejectWrite(error);
					else resolveWrite();
				});
			} catch (error) {
				rejectWrite(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	function sleepUnref(ms: number): Promise<void> {
		return new Promise((resolveWait) => {
			const timer = setTimeout(resolveWait, ms);
			timer.unref?.();
		});
	}

	async function spawnChild(
		request: SubagentHostStartRequest,
		fd?: number,
		resume = false,
		observe?: (status: SubagentHostStatus) => void,
		version?: string,
	): Promise<CheckpointChild> {
		if (disposed) throw new Error("subagent process host is disposed");
		if (!request || typeof request !== "object" || typeof request.alias !== "string" || request.alias.length === 0) {
			throw new Error("invalid subagent start request");
		}
		if (children.has(request.alias)) throw new Error(`duplicate subagent alias: ${request.alias}`);
		if (children.size >= maxProcesses) {
			throw new Error(`subagent process limit (${maxProcesses}) reached`);
		}
		if (request.signal !== undefined) {
			const candidate = request.signal as AbortSignal;
			if (
				typeof candidate.aborted !== "boolean" ||
				typeof candidate.addEventListener !== "function" ||
				typeof candidate.removeEventListener !== "function"
			) {
				throw new Error("invalid subagent start signal");
			}
			if (candidate.aborted) throw new Error("subagent start aborted");
		}
		const taskTmp = join(tmpDir, `physgo-subagent-${process.pid}-${++taskTmpCounter}`);
		mkdirSync(taskTmp, { recursive: true, mode: 0o700 });
		const cleanupTaskTmp = (): void => {
			try {
				rmSync(taskTmp, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup of the per-task temporary directory.
			}
		};
		const child = spawn(
			process.execPath,
			version
				? [workerEntry, "--resume-saved", version]
				: resume
					? [workerEntry, "--resume-checkpoint"]
					: [workerEntry],
			{
				cwd: workspace,
				env: selectEnv(request, taskTmp),
				stdio: ["pipe", "pipe", "pipe", fd ?? "ignore"],
				windowsHide: true,
			},
		) as ChildProcessWithoutNullStreams;
		const childLifetime = new AbortController();
		child.stdin.on("error", () => {});
		let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | undefined;
		let resolveExit: (info: { code: number | null; signal: NodeJS.Signals | null }) => void = () => {};
		const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExited) => {
			resolveExit = resolveExited;
		});
		let resolveReady: () => void = () => {};
		let rejectReady: (error: Error) => void = () => {};
		const ready = new Promise<void>((resolve, reject) => {
			resolveReady = resolve;
			rejectReady = reject;
		});
		ready.catch(() => {});
		let stopping = false;
		let stopPromise: Promise<void> | undefined;
		const chat = request.role === "discuss";
		const chatApprovals =
			chat && request.chatCreatedAt !== undefined
				? options.chatApprovalPort?.({
						alias: request.alias,
						parentSessionId: request.parentSessionId,
						parentGeneration: request.parentGeneration,
						chatCreatedAt: request.chatCreatedAt,
					})
				: undefined;
		const summaryLimit =
			request.role === "worker" && request.label?.startsWith("save-work-") ? DISCUSSION_DISPLAY_LIMIT : 16_000;
		// A completed child turn may carry a redacted display copy as well as the short summary.
		// Allow for JSON escaping of every UTF-16 unit. Explicit host limits still take precedence.
		const responseLimit =
			(chat || workerEntry === DEFAULT_SUBAGENT_WORKER_ENTRY) && options.maxLineBytes === undefined
				? maxLineBytes + 6 * DISCUSSION_DISPLAY_LIMIT
				: maxLineBytes;
		let stdoutBuffer = "";
		let stderrBytes = 0;
		let readySettled = false;
		let exitedResolved = false;
		let protocolFailed = false;
		const hostRequests = new Map<number, AbortController>();
		const abortHostRequests = (): void => {
			for (const controller of hostRequests.values()) {
				try {
					controller.abort();
				} catch {
					// Best-effort dismissal of a child-originated prompt.
				}
			}
			hostRequests.clear();
		};
		const record: ChildRecord = {
			alias: request.alias,
			child,
			exited,
			exitInfo: () => exitInfo,
			isStopping: () => stopping,
			setStopping: () => {
				stopping = true;
			},
			resolveReady: () => {
				if (readySettled) return;
				readySettled = true;
				resolveReady();
			},
			rejectReady: (error) => {
				if (readySettled) return;
				readySettled = true;
				rejectReady(error);
			},
			markExited: (code, signal) => {
				if (exitedResolved) return;
				exitedResolved = true;
				childLifetime.abort();
				exitInfo = { code, signal };
				resolveExit({ code, signal });
			},
			stop: () => {
				if (stopPromise) return stopPromise;
				stopPromise = (async () => {
					stopping = true;
					abortHostRequests();
					if (!exitInfo) {
						// A blocked stdin must not delay escalation to TERM and KILL.
						void writeLine(record, { type: "shutdown" }, true).catch(() => {});
						const graceful = await Promise.race([
							exited.then(() => true),
							sleepUnref(stopTimeoutMs).then(() => false),
						]);
						if (!graceful) {
							try {
								child.kill("SIGTERM");
							} catch {
								// Ignore kill errors.
							}
							const term = await Promise.race([exited.then(() => true), sleepUnref(500).then(() => false)]);
							if (!term) {
								try {
									child.kill("SIGKILL");
								} catch {
									// Ignore kill errors.
								}
								await Promise.race([exited, sleepUnref(500)]);
								if (!exitedResolved) throw new Error("Subagent exit unconfirmed after SIGKILL");
							}
						}
					}
					if (children.get(record.alias) === record) children.delete(record.alias);
				})();
				return stopPromise;
			},
		};

		let abortListener: (() => void) | undefined;
		const removeAbortListener = (): void => {
			if (abortListener && request.signal) {
				request.signal.removeEventListener("abort", abortListener);
				abortListener = undefined;
			}
		};
		if (request.signal) {
			abortListener = () => {
				record.rejectReady(new Error("subagent start aborted"));
				if (!exitInfo) {
					try {
						child.kill("SIGKILL");
					} catch {
						// Ignore kill errors.
					}
				}
			};
			request.signal.addEventListener("abort", abortListener, { once: true });
		}

		const failProtocol = (summary: string): void => {
			if (protocolFailed || stopping) return;
			protocolFailed = true;
			abortHostRequests();
			if (!readySettled) {
				record.rejectReady(new Error(summary));
			} else {
				emit({ type: "status", alias: record.alias, status: "failed", summary });
			}
			try {
				child.kill("SIGKILL");
			} catch {
				// Ignore kill errors.
			}
		};

		let steeringId = 0;
		let pendingSteer: ((consumed: boolean) => void) | undefined;
		let checkpointId = 0;
		let pendingCheckpoint: ((ok: boolean) => void) | undefined;
		const asObject = (value: unknown): Record<string, unknown> | undefined =>
			value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
		const boundedText = (value: unknown, max: number): string | undefined =>
			typeof value === "string" && value.trim().length > 0 ? value.slice(0, max) : undefined;
		// Preserve full approval and decision previews within the IPC limit.
		// The parent rejects oversized reviews instead of approving a clipped prefix.
		const reviewFields = (request: Record<string, unknown>) => ({
			rawTitle: typeof request.title === "string" && request.title.trim() ? request.title : undefined,
			body: typeof request.body === "string" ? request.body : undefined,
		});
		const sendHostResponse = (id: number, response: unknown): Promise<void> =>
			writeLine(record, { type: "host_response", id, ok: true, response }).catch(() => {});
		const sendHostError = (id: number, message: string): Promise<void> =>
			writeLine(record, { type: "host_response", id, ok: false, error: message.slice(0, 300) }).catch(() => {});
		const handleHostRequest = (raw: Record<string, unknown>): boolean => {
			const id = raw.id;
			const kind = raw.kind;
			const payload = asObject(raw.payload);
			if (
				typeof id !== "number" ||
				!Number.isSafeInteger(id) ||
				id <= 0 ||
				id > 1_000_000 ||
				(kind !== "question" && kind !== "approval" && kind !== "decision") ||
				!payload ||
				hostRequests.has(id)
			)
				return false;
			const controller = new AbortController();
			hostRequests.set(id, controller);
			const finish = () => {
				if (hostRequests.get(id) === controller) hostRequests.delete(id);
			};
			void (async () => {
				try {
					if (kind === "question") {
						const request = asObject(payload.request ?? payload);
						if (!request) {
							await sendHostError(id, "Invalid question request.");
							return;
						}
						const requestId = boundedText(request.requestId, 200);
						const questions = Array.isArray(request.questions) ? request.questions : undefined;
						if (!requestId || !questions || questions.length === 0 || questions.length > 20) {
							await sendHostError(id, "Invalid question request.");
							return;
						}
						const normalized = questions.map((entry) => {
							const q = asObject(entry);
							if (!q) return undefined;
							const qid = boundedText(q.id, 128);
							const text = boundedText(q.question, 8000);
							if (!qid || !text || typeof q.multiSelect !== "boolean") return undefined;
							const options = Array.isArray(q.options) ? q.options : [];
							if (options.length > 20) return undefined;
							const parsedOptions = options.map((entryOption) => {
								const option = asObject(entryOption);
								const label = boundedText(option?.label, 500);
								if (!label) return undefined;
								const description = boundedText(option?.description, 2000);
								return { label, ...(description === undefined ? {} : { description }) };
							});
							if (parsedOptions.some((option) => option === undefined)) return undefined;
							const header = boundedText(q.header, 1000);
							return {
								id: qid,
								question: text,
								...(header === undefined ? {} : { header }),
								options: parsedOptions as { label: string; description?: string }[],
								multiSelect: q.multiSelect,
							};
						});
						if (normalized.some((entry) => entry === undefined)) {
							await sendHostError(id, "Invalid question request.");
							return;
						}
						const response = parentQuestionPort
							? await parentQuestionPort.ask(
									{
										requestId,
										questions: normalized as {
											id: string;
											question: string;
											header?: string;
											options: { label: string; description?: string }[];
											multiSelect: boolean;
										}[],
										source: record.alias,
									},
									{ signal: controller.signal },
								)
							: {
									requestId,
									status: "unavailable" as const,
									reason: `No interactive question UI is available for ${tree.chatLabel(record.alias)} (fail-closed).`,
								};
						if (!controller.signal.aborted) await sendHostResponse(id, response);
						return;
					}
					if (kind === "approval") {
						const request = asObject(payload.request);
						if (!request) {
							await sendHostError(id, "Invalid approval request.");
							return;
						}
						const requestId = boundedText(request.requestId, 200);
						const toolCallId = boundedText(request.toolCallId, 200);
						const toolName = boundedText(request.toolName, 128);
						const { rawTitle, body } = reviewFields(request);
						const overview =
							typeof request.overview === "string" && request.overview.length <= 2000
								? request.overview
								: undefined;
						if (!requestId || !toolCallId || !toolName || !rawTitle) {
							await sendHostError(id, "Invalid approval request.");
							return;
						}
						const timeoutMs =
							typeof request.timeoutMs === "number" &&
							Number.isFinite(request.timeoutMs) &&
							request.timeoutMs > 0 &&
							request.timeoutMs <= 2_147_483_647
								? request.timeoutMs
								: undefined;
						const approvals = chatApprovals ?? parentApprovalPort;
						const response = approvals
							? await approvals.requestApproval(
									{
										requestId,
										toolCallId,
										toolName,
										title: `[${tree.chatLabel(record.alias)}] ${rawTitle}`,
										...(chatApprovals && Array.isArray(request.targets) ? { targets: request.targets } : {}),
										...((chat && !chatApprovals) || request.sessionChoice === false
											? { sessionChoice: false }
											: {}),
										...(overview ? { overview } : {}),
										...(body === undefined ? {} : { body }),
										...(timeoutMs === undefined ? {} : { timeoutMs }),
									},
									{ signal: controller.signal },
								)
							: { requestId, status: "unavailable" as const };
						// A worker must not retain an independent copy of a parent-managed Chat grant.
						if (!controller.signal.aborted)
							await sendHostResponse(
								id,
								chat && response.status === "approved" && response.scope === "session"
									? { ...response, scope: "once" }
									: response,
							);
						return;
					}
					const request = asObject(payload.request);
					if (!request) {
						await sendHostError(id, "Invalid decision request.");
						return;
					}
					const requestId = boundedText(request.requestId, 200);
					const dialogKind = boundedText(request.kind, 128);
					const { rawTitle, body } = reviewFields(request);
					if (!requestId || !dialogKind || !rawTitle) {
						await sendHostError(id, "Invalid decision request.");
						return;
					}
					const timeout =
						typeof payload.timeout === "number" &&
						Number.isFinite(payload.timeout) &&
						payload.timeout > 0 &&
						payload.timeout <= 2_147_483_647
							? payload.timeout
							: undefined;
					const response = parentDecisionPort
						? await parentDecisionPort.request(
								{
									requestId,
									kind: dialogKind,
									// Keep the scope review on child pushes, without granting session-wide approval.
									...(dialogKind === "workflow_apply" && typeof request.sessionChoice === "boolean"
										? { sessionChoice: false }
										: {}),
									...(typeof request.reviewSummary === "string"
										? { reviewSummary: request.reviewSummary }
										: {}),
									title: `[${tree.chatLabel(record.alias)}] ${rawTitle}`,
									...(body === undefined ? {} : { body }),
								},
								{
									...(timeout === undefined ? {} : { timeout }),
									signal: controller.signal,
								},
							)
						: { requestId, action: "cancel" as const };
					if (!controller.signal.aborted) await sendHostResponse(id, response);
				} catch (error) {
					if (!controller.signal.aborted)
						await sendHostError(id, error instanceof Error ? error.message : "Host request failed.");
				} finally {
					finish();
				}
			})();
			return true;
		};
		const handleLine = (line: string): void => {
			let message: unknown;
			try {
				message = JSON.parse(line);
			} catch {
				failProtocol("worker protocol error: invalid JSON");
				return;
			}
			if (!message || typeof message !== "object" || Array.isArray(message)) {
				failProtocol("worker protocol error: non-object message");
				return;
			}
			const raw = message as Record<string, unknown>;
			if (raw.type === "host_request") {
				if (!readySettled || !handleHostRequest(raw)) {
					failProtocol("worker protocol error: invalid host_request");
				}
				return;
			}
			if (raw.type === "host_cancel") {
				const id = raw.id;
				if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
					failProtocol("worker protocol error: invalid host_cancel");
					return;
				}
				const controller = hostRequests.get(id);
				if (controller) {
					hostRequests.delete(id);
					controller.abort();
				}
				return;
			}
			if (raw.type === "steering_result" && chat) {
				if (raw.id === steeringId) pendingSteer?.(raw.consumed === true);
				return;
			}
			if (raw.type === "usage" && readySettled) {
				const usage = workerUsage(raw.usage);
				if (usage) emit({ type: "usage", alias: record.alias, usage });
				return;
			}
			if (raw.type === "assistant_progress" && readySettled && workerEntry === DEFAULT_SUBAGENT_WORKER_ENTRY) {
				const text = boundedText(raw.text, 16000);
				if (text)
					emit({
						type: "assistant_progress",
						alias: record.alias,
						text,
						...(raw.streaming === true
							? { streaming: true as const }
							: raw.questionContext === true
								? { questionContext: true as const }
								: {}),
					});
				return;
			}
			if (raw.type === "checkpoint" && fd !== undefined) {
				if (raw.id === checkpointId) pendingCheckpoint?.(raw.ok === true);
				return;
			}
			if (raw.type === "ready") {
				record.resolveReady();
				return;
			}
			if (raw.type === "status") {
				if (typeof raw.status !== "string" || !isStatus(raw.status)) {
					failProtocol("worker protocol error: invalid status");
					return;
				}
				const summary = typeof raw.summary === "string" ? raw.summary : undefined;
				if (!readySettled) {
					record.rejectReady(new Error(summary ?? "worker failed before ready"));
					return;
				}
				observe?.(raw.status);
				const usage = workerUsage(raw.usage);
				const outcome =
					raw.outcome && typeof raw.outcome === "object" && !Array.isArray(raw.outcome)
						? (raw.outcome as Readonly<Record<string, unknown>>)
						: undefined;
				const discussionText =
					(chat || workerEntry === DEFAULT_SUBAGENT_WORKER_ENTRY) &&
					raw.status === "idle" &&
					raw.terminal === "completed" &&
					summary !== undefined &&
					summary.length > 0 &&
					typeof raw.discussionText === "string" &&
					raw.discussionText.length > 0
						? boundedText(raw.discussionText, DISCUSSION_DISPLAY_LIMIT)
						: undefined;
				emit({
					type: "status",
					alias: record.alias,
					status: raw.status,
					...(typeof raw.cost === "number" && Number.isFinite(raw.cost) && raw.cost >= 0
						? { cost: raw.cost }
						: {}),
					...(Array.isArray(raw.tools) &&
					raw.tools.length <= 256 &&
					raw.tools.every((t) => typeof t === "string" && t.length <= 128)
						? { tools: raw.tools }
						: {}),
					...(raw.terminal === "completed" || raw.terminal === "aborted" ? { terminal: raw.terminal } : {}),
					...(summary === undefined
						? {}
						: {
								summary:
									workerEntry === DEFAULT_SUBAGENT_WORKER_ENTRY ? boundedText(summary, summaryLimit) : summary,
							}),
					...(discussionText === undefined ? {} : { discussionText }),
					...(outcome === undefined ? {} : { outcome }),
					...(usage ? { usage } : {}),
				});
				return;
			}
			if (raw.type === "thinking") {
				const thinking = agentThinkingObservation(raw.thinking, workerEntry === DEFAULT_SUBAGENT_WORKER_ENTRY);
				if (!readySettled || !thinking) {
					failProtocol("worker protocol error: invalid thinking observation");
					return;
				}
				emit({ type: "thinking", alias: record.alias, thinking });
				return;
			}
			if (raw.type === "tool") {
				const tool = agentToolObservation(raw.tool, workerEntry === DEFAULT_SUBAGENT_WORKER_ENTRY);
				if (!readySettled || !tool) {
					failProtocol("worker protocol error: invalid tool observation");
					return;
				}
				emit({ type: "tool", alias: record.alias, tool });
				return;
			}
			if (raw.type === "child_message") {
				if (!readySettled) {
					failProtocol("worker protocol error: child_message before ready");
					return;
				}
				if (typeof raw.message !== "string" || raw.message.trim().length === 0) {
					failProtocol("worker protocol error: invalid child_message");
					return;
				}
				emit({
					type: "message",
					alias: record.alias,
					message: boundedText(raw.message, 8_000) ?? raw.message.slice(0, 8_000),
				});
				return;
			}
			if (raw.type === "permission_request") {
				if (!readySettled) {
					failProtocol("worker protocol error: permission_request before ready");
					return;
				}
				const requestId = raw.requestId;
				const requestPayload = raw.request;
				if (
					typeof requestId !== "string" ||
					requestId.trim().length === 0 ||
					!requestPayload ||
					typeof requestPayload !== "object" ||
					Array.isArray(requestPayload)
				) {
					failProtocol("worker protocol error: invalid permission_request");
					return;
				}
				const candidate = requestPayload as Record<string, unknown>;
				if (
					typeof candidate.toolCallId !== "string" ||
					candidate.toolCallId.trim().length === 0 ||
					typeof candidate.toolName !== "string" ||
					candidate.toolName.trim().length === 0
				) {
					failProtocol("worker protocol error: invalid permission_request");
					return;
				}
				const permissionRequest: PermissionRequest = {
					toolCallId: candidate.toolCallId,
					toolName: candidate.toolName,
					input: candidate.input,
					sessionId: request.parentSessionId,
					cwd: typeof candidate.cwd === "string" ? candidate.cwd : workspace,
				};
				const respond = (decision: PermissionDecision) => {
					void writeLine(record, { type: "permission_response", requestId, decision }, true).catch(() => {});
				};
				const handler = options.permissionRequestHandler;
				if (!handler) {
					respond({
						action: "deny",
						code: "PERMISSION_UNAVAILABLE",
						reason:
							"[permission:PERMISSION_UNAVAILABLE] No parent approval UI is available; denied (fail-closed).",
					});
					return;
				}
				void Promise.resolve()
					.then(() => handler(permissionRequest, childLifetime.signal))
					.then(respond)
					.catch(() =>
						respond({
							action: "deny",
							code: "ERROR",
							reason: "[permission:ERROR] Parent authorization failed; denied (fail-closed).",
						}),
					);
				return;
			}
			if (raw.type === "error") {
				const text = typeof raw.message === "string" ? raw.message : "worker error";
				if (!readySettled) {
					record.rejectReady(new Error(boundedText(text, 1_000) ?? "worker error"));
					return;
				}
				emit({
					type: "status",
					alias: record.alias,
					status: "failed",
					summary: boundedText(text, 1_000),
				});
				return;
			}
			failProtocol("worker protocol error: unknown message type");
		};

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			if (protocolFailed) return;
			stdoutBuffer += chunk;
			let newline = stdoutBuffer.indexOf("\n");
			while (newline !== -1) {
				const rawLine = stdoutBuffer.slice(0, newline).replace(/\r$/, "");
				stdoutBuffer = stdoutBuffer.slice(newline + 1);
				if (Buffer.byteLength(rawLine, "utf8") > responseLimit) {
					failProtocol("worker protocol error: line exceeds maxLineBytes");
					stdoutBuffer = "";
					return;
				}
				if (rawLine.length > 0) handleLine(rawLine);
				if (protocolFailed) return;
				newline = stdoutBuffer.indexOf("\n");
			}
			if (Buffer.byteLength(stdoutBuffer, "utf8") > responseLimit) {
				failProtocol("worker protocol error: line exceeds maxLineBytes");
				stdoutBuffer = "";
			}
		});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			// Keep bounded byte accounting only; never surface raw stderr (may contain secrets).
			stderrBytes = Math.min(maxStderrBytes, stderrBytes + Buffer.byteLength(chunk, "utf8"));
		});
		const onFailure = (error: Error): void => {
			record.rejectReady(error);
			// A kill/send error on a spawned process is not proof of exit.
			if (child.pid === undefined && !exitedResolved) record.markExited(null, null);
		};
		child.on("error", (error) => {
			if (child.pid === undefined) cleanupTaskTmp();
			removeAbortListener();
			onFailure(new Error(`worker process error: ${error.message}`));
			if (readySettled && !stopping && !protocolFailed) {
				emit({ type: "status", alias: record.alias, status: "failed", summary: "worker process error" });
			}
			if (exitedResolved && children.get(record.alias) === record) children.delete(record.alias);
		});
		child.on("exit", (code, signal) => {
			cleanupTaskTmp();
			removeAbortListener();
			abortHostRequests();
			record.markExited(code, signal);
			pendingCheckpoint?.(false);
			pendingSteer?.(false);
			if (!readySettled) record.rejectReady(new Error("worker exited before ready"));
			if (readySettled && !stopping && !protocolFailed) {
				const status: SubagentHostStatus = code === 0 ? "offline" : "failed";
				emit({
					type: "status",
					alias: record.alias,
					status,
					summary: code === 0 ? "worker exited" : `worker exited with code ${code ?? "null"}`,
				});
			}
			if (children.get(record.alias) === record) children.delete(record.alias);
		});

		children.set(request.alias, record);
		try {
			const wireRequest =
				options.workerRuntime === undefined ? request : { ...request, workerRuntime: options.workerRuntime };
			const { images, payload, ...start } = wireRequest;
			// Only the filtered pack is consumed. Keep projections and duplicate text in the parent.
			const fork = request.contextMode === "fork";
			const requestPayload = fork ? { ...payload, messages: [], forkText: "" } : payload;
			// Share only verified content keys. Large screenshots cannot overflow a worker's JSONL frame.
			const imageKeys = resume ? undefined : images?.map((image) => storeImage(agentDir, image));
			await writeLine(
				record,
				{ type: "start", request: { ...start, payload: requestPayload }, imageKeys },
				false,
				fork,
			);
		} catch (error) {
			await record.stop().catch(() => {});
			throw error;
		}
		let timeout: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				ready,
				new Promise<never>((_, reject) => {
					timeout = setTimeout(() => reject(new Error("worker ready timeout")), readyTimeoutMs);
					timeout.unref?.();
				}),
			]);
		} catch (error) {
			await record.stop().catch(() => {});
			throw error instanceof Error ? error : new Error(String(error));
		} finally {
			if (timeout !== undefined) clearTimeout(timeout);
			removeAbortListener();
		}
		return {
			alias: request.alias,
			async trySteer(text: string, signal: AbortSignal) {
				if (
					request.role !== "discuss" ||
					workerEntry !== DEFAULT_SUBAGENT_WORKER_ENTRY ||
					signal.aborted ||
					stopping ||
					exitInfo ||
					pendingSteer ||
					disposed
				)
					return false;
				const id = ++steeringId;
				return new Promise<boolean>((resolve) => {
					const withdraw = () => void writeLine(record, { type: "withdraw", id }).catch(() => {});
					function finish(consumed: boolean) {
						if (pendingSteer !== finish) return;
						pendingSteer = undefined;
						signal.removeEventListener("abort", withdraw);
						resolve(consumed);
					}
					pendingSteer = finish;
					signal.addEventListener("abort", withdraw, { once: true });
					void writeLine(record, { type: "steer", id, text }).catch(() => finish(false));
				});
			},
			async checkpoint() {
				if (stopping || exitInfo || fd === undefined || pendingCheckpoint) return false;
				return new Promise<boolean>((resolve) => {
					const timer = setTimeout(() => finish(false), 1500);
					timer.unref?.();
					function finish(ok: boolean) {
						clearTimeout(timer);
						pendingCheckpoint = undefined;
						resolve(ok);
					}
					pendingCheckpoint = finish;
					void writeLine(record, { type: "checkpoint", id: ++checkpointId }).catch(() => finish(false));
				});
			},
			async send(message: string, mode: SubagentSendMode, images?: PromptImage[]): Promise<void> {
				if (disposed) throw new Error("subagent process host is disposed");
				if (!isSendMode(mode)) throw new Error("invalid subagent send mode");
				if (typeof message !== "string") throw new Error("invalid subagent message");
				if (stopping || exitInfo || children.get(request.alias) !== record) {
					throw new Error("subagent worker is not running");
				}
				const imageKeys = images?.map((image) => storeImage(agentDir, image));
				await writeLine(
					record,
					{ type: "message", mode, message, imageKeys },
					false,
					request.contextMode === "fork",
				);
			},
			stop: record.stop,
		};
	}

	const handles = new Map<string, SubagentChildHandle>();
	async function spawnManaged(request: SubagentHostStartRequest): Promise<SubagentChildHandle> {
		if (disposed) throw Error("subagent process host is disposed");
		if (handles.has(request?.alias)) throw Error("duplicate subagent alias");
		const minutes = request?.idleSuspendMinutes;
		if (
			workerEntry !== DEFAULT_SUBAGENT_WORKER_ENTRY ||
			!minutes ||
			!Number.isSafeInteger(minutes) ||
			minutes < 1 ||
			minutes > 10080
		)
			return spawnChild(request);
		const fd = openPrivateCheckpoint(tmpDir);
		if (fd === undefined) return spawnChild(request);
		const { idle, handle } = managed(request, fd, minutes);
		try {
			await idle.start();
			if (disposed) throw Error("subagent process host is disposed");
			return handle;
		} catch (error) {
			await handle.stop?.();
			throw error;
		}
	}
	function managed(request: SubagentHostStartRequest, fd: number | undefined, minutes: number, version?: string) {
		const { alias } = request;
		const saved = { ...request, signal: undefined, images: undefined };
		let cold = version;
		const idle = createIdleHandle(
			alias,
			minutes * 60_000,
			async (resume) => {
				if (cold && completedVersion(tree, agentDir, workspace, saved) !== cold)
					throw Error("Worker checkpoint unavailable");
				const launched = await spawnChild(
					resume ? saved : request,
					fd,
					resume,
					(status) => idle.status(status),
					cold,
				);
				cold = undefined;
				return launched;
			},
			() => emit({ type: "status", alias, status: "offline" }),
			version !== undefined,
		);
		let releasing: Promise<void> | undefined;
		const handle: SubagentChildHandle = {
			alias,
			get suspended() {
				return idle.suspended;
			},
			send: idle.send,
			trySteer: idle.trySteer,
			stop() {
				releasing ??= idle.stop().finally(() => {
					handles.delete(alias);
					if (fd !== undefined) closeSync(fd);
				});
				return releasing;
			},
		};
		handles.set(alias, handle);
		return { handle, idle };
	}
	function restore(request: SubagentHostStartRequest) {
		if (
			disposed ||
			workerEntry !== DEFAULT_SUBAGENT_WORKER_ENTRY ||
			request?.persistSession !== true ||
			request?.signal?.aborted ||
			handles.has(request?.alias) ||
			children.has(request?.alias)
		)
			return;
		const version = completedVersion(tree, agentDir, workspace, request);
		if (!version) return;
		const minutes = request.idleSuspendMinutes ?? 0;
		const fd =
			Number.isSafeInteger(minutes) && minutes > 0 && minutes <= 10080 ? openPrivateCheckpoint(tmpDir) : undefined;
		return managed({ ...request, signal: undefined }, fd, fd === undefined ? 0 : minutes, version).handle;
	}
	let shutdownPromise: Promise<void> | undefined;
	return {
		spawn: spawnManaged,
		restore,
		onEvent(listener) {
			if (typeof listener !== "function") throw new Error("invalid subagent event listener");
			if (disposed) throw new Error("subagent process host is disposed");
			listeners.add(listener);
			let active = true;
			return () => {
				if (!active) return;
				active = false;
				listeners.delete(listener);
			};
		},
		shutdown(): Promise<void> {
			if (shutdownPromise) return shutdownPromise;
			disposed = true;
			const records = [...children.values()];
			listeners.clear();
			shutdownPromise = (async () => {
				const stopped = await Promise.allSettled([
					...records.map((record) => record.stop()),
					...[...handles.values()].map((h) => h.stop?.()),
				]);
				const failed = stopped.find((result) => result.status === "rejected");
				if (failed) throw failed.reason;
			})();
			return shutdownPromise;
		},
	};
}
