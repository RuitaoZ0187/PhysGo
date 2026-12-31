// Own isolated subagent worker process: strict JSONL stdio protocol, clean
// explicit env, leaf runtime with restricted send_message bridge, no Pi
// extension host and no legacy pi-clean spawn.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSession, AgentSessionEvent, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type {
	DecisionPort,
	DialogRequest,
	DialogResult,
	PermissionDecision,
	PermissionPort,
	PermissionRequest,
	QuestionPort,
	QuestionRequest,
	QuestionResponse,
	ToolApprovalPort,
	ToolApprovalRequest,
	ToolApprovalResult,
} from "@physgo/contracts";
import { canonicalize, createPermissionService, scienceCandidates } from "@physgo/permission";
import { pauseForHumanInput, projectForkMessages, redactRuntimeErrorText } from "@physgo/runtime";
import type {
	AgentThinkingObservation,
	agentCategories,
	agentToolObservation,
	SubagentHostPort,
	SubagentHostStartRequest,
	SubagentSendMode,
} from "@physgo/subagents";
import type { RuntimeHost } from "./host.ts";
import { readStoredImage } from "./session-image.ts";
import {
	recoverCompletedSession,
	restoreCheckpoint,
	saveCheckpoint,
	saveCompletedSession,
} from "./subagent-suspend.ts";
import { WorkerRunController, type WorkerRunHost } from "./subagent-worker-runner.ts";
import {
	buildWorkerPrompt,
	clampWorkerText,
	discussionDisplay,
	validateWorkerStartRequest,
	WORKER_MESSAGE_MODES,
	workerInputDecoder,
} from "./subagent-worker-state.ts";

interface StartMessage {
	readonly imageKeys?: string[];
	readonly type: "start";
	readonly request: unknown;
}
interface InputMessage {
	readonly imageKeys?: string[];
	readonly type: "message";
	readonly mode: SubagentSendMode;
	readonly message: string;
}
interface ShutdownMessage {
	readonly type: "shutdown";
}
type WorkerInput =
	| StartMessage
	| InputMessage
	| ShutdownMessage
	| { type: "steer"; id: number; text: string }
	| { type: "withdraw"; id: number }
	| { type: "checkpoint"; id: number }
	| { type: "permission_response"; requestId: string; decision: unknown };
const cold = process.argv[2] === "--resume-saved";
const resumed = cold || process.argv[2] === "--resume-checkpoint";

import type { readChildEntries, readContextUsageDisplay } from "./interactive/context-usage.ts";

const sessions = new WeakMap<RuntimeHost, AgentSession>();
function currentUsage(
	session: AgentSession,
	readDisplay: typeof readContextUsageDisplay,
	categorize: typeof agentCategories,
	project: typeof readChildEntries,
	contextTokens: number | undefined,
	agentDir?: string,
) {
	try {
		const display = readDisplay(session, agentDir);
		const { tokens, window, cachePercent, categories, capacity, captureInfo } = display;
		return {
			tokens,
			window,
			cachePercent,
			contextTokens,
			categories: categorize(categories),
			reconstruction: project(session.sessionManager.buildSessionProjection().messages),
			...(capacity
				? {
						capacity: {
							engine: capacity.engine,
							compactionMode: capacity.compactionMode,
							usableTokens: capacity.usableTokens,
							reserveTokens: capacity.reserveTokens,
							bodyThresholdTokens: capacity.bodyThresholdTokens,
							toolReliefThresholdTokens: capacity.toolReliefThresholdTokens,
							pressureThresholdTokens: capacity.pressureThresholdTokens,
							pressureFraction: capacity.pressureFraction,
							toolReliefFraction: capacity.toolReliefFraction,
							usedTokens: capacity.usedTokens,
							bodyTokens: capacity.bodyTokens,
							autoEnabled: capacity.autoEnabled,
							notes: {
								committed: capacity.notes.committed,
								prepared: capacity.notes.prepared,
								stale: capacity.notes.stale,
								corrupt: capacity.notes.corrupt,
								warningCount: capacity.notes.warnings?.length ?? capacity.notes.warningCount ?? 0,
							},
						},
					}
				: {}),
			...(captureInfo
				? {
						captureInfo: {
							id: captureInfo.id,
							capturedAt: captureInfo.capturedAt,
							guard: captureInfo.guard,
							baselineMatchesCurrentLeaf: captureInfo.baselineMatchesCurrentLeaf,
							...(captureInfo.matchesCurrentEnvironment === undefined
								? {}
								: { matchesCurrentEnvironment: captureInfo.matchesCurrentEnvironment }),
							...(captureInfo.modelChangedSinceCapture ? { modelChangedSinceCapture: true } : {}),
							...(captureInfo.provider === undefined ? {} : { provider: captureInfo.provider }),
							...(captureInfo.model === undefined ? {} : { model: captureInfo.model }),
						},
					}
				: {}),
		};
	} catch {
		return undefined;
	}
}
let outputClosed = false;
let exitScheduled = false;

function emit(payload: Record<string, unknown>): void {
	if (outputClosed) return;
	try {
		process.stdout.write(`${JSON.stringify(payload)}\n`);
	} catch {
		// Parent closed the pipe; shutdown path exits.
	}
}

function safeMessage(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return clampWorkerText(text, 500);
}

// Child -> parent host request bridge (question / approval / decision). The
// parent keeps authority and UI ownership; this side only transports one
// bounded request at a time and fails closed on malformed or mismatched replies.
interface PendingHostRequest {
	readonly kind: "question" | "approval" | "decision";
	readonly requestId: string;
}
const pendingHostRequests = new Map<
	number,
	PendingHostRequest & { resolve(value: unknown): void; reject(error: Error): void }
>();
let nextHostRequestId = 0;

function resolveHostResponse(raw: Record<string, unknown>): boolean {
	if (typeof raw.id !== "number" || !Number.isSafeInteger(raw.id) || raw.id <= 0) return false;
	const pending = pendingHostRequests.get(raw.id);
	if (!pending) return true;
	pendingHostRequests.delete(raw.id);
	if (raw.ok !== true) {
		pending.reject(new Error(typeof raw.error === "string" ? raw.error.slice(0, 300) : "host request failed"));
		return true;
	}
	pending.resolve(raw.response);
	return true;
}

function requestHost(
	kind: "question" | "approval" | "decision",
	requestId: string,
	payload: unknown,
	signal?: AbortSignal,
): Promise<unknown> {
	if (signal?.aborted) return Promise.reject(new Error("aborted"));
	return new Promise((resolvePromise, rejectPromise) => {
		const id = ++nextHostRequestId;
		if (!Number.isSafeInteger(id) || id > 1_000_000) {
			rejectPromise(new Error("too many host requests"));
			return;
		}
		const encoded = JSON.stringify({ type: "host_request", id, kind, payload });
		if (Buffer.byteLength(encoded, "utf8") > 256 * 1024) {
			rejectPromise(new Error("host request too large"));
			return;
		}
		const cleanup = () => {
			signal?.removeEventListener("abort", onAbort);
			pendingHostRequests.delete(id);
		};
		const onAbort = () => {
			cleanup();
			emit({ type: "host_cancel", id });
			rejectPromise(new Error("aborted"));
		};
		pendingHostRequests.set(id, {
			kind,
			requestId,
			resolve(value) {
				cleanup();
				resolvePromise(value);
			},
			reject(error) {
				cleanup();
				rejectPromise(error);
			},
		});
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			process.stdout.write(`${encoded}\n`);
		} catch {
			cleanup();
			rejectPromise(new Error("host bridge unavailable"));
		}
	});
}

/** Isolated background persistence directory for one parent session/workspace/alias worker. */
export function workerBackgroundAgentDir(
	agentDir: string,
	workspace: string,
	parentSessionId: string,
	alias: string,
): string {
	const hashedScope = createHash("sha256").update(resolve(workspace)).digest("hex").slice(0, 16);
	const safePart = (value: string) => value.replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 64) || "scope";
	return join(
		agentDir,
		"physgo",
		"background",
		"workers",
		safePart(parentSessionId),
		`${hashedScope}-${safePart(alias)}`,
	);
}

export async function createWorkerRuntime(
	request: SubagentHostStartRequest,
	providerRuntime?: ModelRuntime,
	permissionPort?: PermissionPort,
): Promise<RuntimeHost> {
	const agentDir = process.env.PHYSGO_AGENT_DIR;
	const workspace = process.env.PHYSGO_WORKSPACE;
	const home = process.env.HOME;
	const tmp = process.env.TMPDIR;
	if (!agentDir || !workspace || !home || !tmp) {
		throw new Error("worker environment is missing PHYSGO_AGENT_DIR/PHYSGO_WORKSPACE/HOME/TMPDIR");
	}
	// Listen for cancellation before loading the provider and full runtime graph.
	// A worker that never receives a valid start request needs neither.
	const [{ ModelRuntime, SessionManager }, { createRuntimeHost }] = await Promise.all([
		import("@earendil-works/pi-coding-agent"),
		import("./host.ts"),
	]);
	const authPath = join(agentDir, "auth.json");
	const modelsPath = join(agentDir, "models.json");
	const modelRuntime =
		providerRuntime ??
		(await ModelRuntime.create({
			packagedCatalog: true,
			authPath,
			modelsPath: existsSync(modelsPath) ? modelsPath : null,
			allowModelNetwork: false,
		}));
	await modelRuntime.refresh({ allowNetwork: false });
	const model = modelRuntime.getModel(request.route.provider, request.route.model);
	if (!model) {
		throw new Error(`subagent model route unavailable: ${request.route.provider}/${request.route.model}`);
	}
	const bridgeHost: SubagentHostPort = {
		async spawn() {
			throw new Error("leaf subagent cannot spawn child agents");
		},
		async sendToMain(message: string) {
			emit({ type: "child_message", message: clampWorkerText(message, 4_000) });
		},
	};
	const questionPort: QuestionPort = {
		manualWait: true,
		async ask(question: QuestionRequest, options): Promise<QuestionResponse> {
			const resumeHuman = pauseForHumanInput();
			try {
				const raw = await requestHost(
					"question",
					question.requestId,
					{
						requestId: question.requestId,
						questions: question.questions,
						...(question.timeoutMs === undefined ? {} : { timeoutMs: question.timeoutMs }),
					},
					options?.signal,
				);
				if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
					return { requestId: question.requestId, status: "error", reason: "Malformed question response." };
				}
				const response = raw as Record<string, unknown>;
				if (response.requestId !== question.requestId) {
					return { requestId: question.requestId, status: "error", reason: "Question response id mismatch." };
				}
				return response as unknown as QuestionResponse;
			} catch (error) {
				if (options?.signal?.aborted) {
					return { requestId: question.requestId, status: "cancelled", reason: "aborted" };
				}
				return { requestId: question.requestId, status: "error", reason: safeMessage(error) };
			} finally {
				resumeHuman();
			}
		},
	};
	const approvalPort: ToolApprovalPort = {
		async requestApproval(approval: ToolApprovalRequest, options): Promise<ToolApprovalResult> {
			const resumeHuman = pauseForHumanInput();
			try {
				const raw = await requestHost("approval", approval.requestId, { request: approval }, options?.signal);
				if (!raw || typeof raw !== "object" || Array.isArray(raw))
					return { requestId: approval.requestId, status: "error" };
				const response = raw as Record<string, unknown>;
				if (response.requestId !== approval.requestId) return { requestId: approval.requestId, status: "error" };
				return response as unknown as ToolApprovalResult;
			} catch {
				return {
					requestId: approval.requestId,
					status: options?.signal?.aborted ? "cancelled" : "unavailable",
				};
			} finally {
				resumeHuman();
			}
		},
	};
	const decisionPort: DecisionPort = {
		async request(decision: DialogRequest, options): Promise<DialogResult> {
			const resumeHuman = pauseForHumanInput();
			try {
				const raw = await requestHost(
					"decision",
					decision.requestId,
					{ request: decision, ...(options?.timeout === undefined ? {} : { timeout: options.timeout }) },
					options?.signal,
				);
				if (!raw || typeof raw !== "object" || Array.isArray(raw))
					return { requestId: decision.requestId, action: "cancel" };
				const response = raw as Record<string, unknown>;
				if (
					response.requestId !== decision.requestId ||
					!["approve", "deny", "cancel"].includes(String(response.action))
				)
					return { requestId: decision.requestId, action: "cancel" };
				return response as unknown as DialogResult;
			} catch {
				return { requestId: decision.requestId, action: "cancel" };
			} finally {
				resumeHuman();
			}
		},
	};
	let current: AgentSession | undefined;
	// Only a confirmed legacy run-plan reservation carries this host-checked
	// label. Ordinary evidence tasks and Save Work retain their inherited tools.
	const blind = request.blind;
	if (
		blind &&
		(resumed ||
			request.persistSession ||
			request.contextMode !== "clean" ||
			request.label ||
			request.role === "discuss" ||
			request.role === "codex" ||
			request.workerRuntime?.workflow === "read")
	)
		throw Error("Blind review requires a fresh local writable worker.");
	const managedEvidence = request.label?.startsWith("run-plan:") === true;
	const runtimeConfig: SubagentHostStartRequest["workerRuntime"] = blind
		? {
				...request.workerRuntime,
				workflow: undefined,
				workflowWriteRoot: undefined,
				includeBackground: false,
				includeWebResearch: false,
				includeSessionHistorySearch: false,
				includeAskUser: false,
				includeTodo: false,
				includeGoal: false,
				includeCompaction: false,
				skillsEnabled: false,
				managedMcp: false,
			}
		: managedEvidence
			? {
					...request.workerRuntime,
					workflow: "read" as const,
					includeSessionHistorySearch: false,
					includeWebResearch: false,
					includeTodo: false,
					includeAskUser: false,
					includeBackground: false,
					managedMcp: false,
				}
			: request.workerRuntime;
	// "discuss" remains the wire and checkpoint key. Interactive Chat selects
	// tools like a primary session, independently of delegated task roles.
	const chat = request.role === "discuss";
	const readOnlyWorkflow = runtimeConfig?.workflow === "read";
	const toolFilter =
		runtimeConfig?.toolFilter === undefined
			? undefined
			: {
					...(runtimeConfig.toolFilter.tools === undefined ? {} : { tools: [...runtimeConfig.toolFilter.tools] }),
					...(runtimeConfig.toolFilter.excludeTools === undefined
						? {}
						: { excludeTools: [...runtimeConfig.toolFilter.excludeTools] }),
					...(runtimeConfig.toolFilter.noTools === undefined ? {} : { noTools: runtimeConfig.toolFilter.noTools }),
					...(runtimeConfig.toolFilter.noBuiltinTools === undefined
						? {}
						: { noBuiltinTools: runtimeConfig.toolFilter.noBuiltinTools }),
				};
	const host = await createRuntimeHost({
		productTools: true,
		combined: true,
		...(chat
			? {
					promptAdditions: [
						(await import("@physgo/subagents")).rolePrompt("discuss"),
						...(readOnlyWorkflow ? ["This session is explicitly read-only."] : []),
					],
				}
			: {}),
		onSessionReady(session) {
			current = session;
		},
		cwd: workspace,
		agentDir,
		homeDir: home,
		tmpDir: tmp,
		env: {
			...scienceCandidates(process.env),
			PATH: process.env.PATH,
			HOME: home,
			TMPDIR: tmp,
			...(typeof process.env.PHYSGO_DISPLAY_HOME === "string"
				? { PHYSGO_DISPLAY_HOME: process.env.PHYSGO_DISPLAY_HOME }
				: {}),
			...(typeof process.env.PHYSGO_DATA_ROOT === "string"
				? { PHYSGO_DATA_ROOT: process.env.PHYSGO_DATA_ROOT }
				: {}),
			...(typeof process.env.PI_OFFLINE === "string" ? { PI_OFFLINE: process.env.PI_OFFLINE } : {}),
		},
		includeTodo: runtimeConfig?.includeTodo !== false,
		includeAskUser: runtimeConfig?.includeAskUser !== false,
		askUserSource: request.alias,
		includeBackground: runtimeConfig?.includeBackground !== false,
		includeGoal: !readOnlyWorkflow && runtimeConfig?.includeGoal !== false,
		includeCompaction: runtimeConfig?.includeCompaction !== false,
		compactionFeatureOptions: {
			includeRecallForChild: true,
			...(runtimeConfig?.includeRecall === false ? { includeRecall: false } : {}),
		},
		includeWebResearch: runtimeConfig?.includeWebResearch !== false,
		includeSessionHistorySearch: runtimeConfig?.includeSessionHistorySearch !== false,
		includeSubagents: !chat && !blind,
		...(blind ? { blindMaterials: { ...blind, base: request.workerRuntime?.workflowWriteRoot ?? workspace } } : {}),
		skillsEnabled: runtimeConfig?.skillsEnabled ?? true,
		workspaceContextFiles: !blind && process.env.PHYSGO_NO_CONTEXT_FILES !== "1",
		...(runtimeConfig?.builtinSkillPaths?.length ? { builtinSkillPaths: [...runtimeConfig.builtinSkillPaths] } : {}),
		...(runtimeConfig?.workflow === undefined ? {} : { workflow: runtimeConfig.workflow }),
		...(runtimeConfig?.workflowWriteRoot === undefined ? {} : { workflowWriteRoot: runtimeConfig.workflowWriteRoot }),
		...(runtimeConfig?.workflowCommandsOnly === true ? { workflowCommandsOnly: true } : {}),
		...(runtimeConfig?.managedMcp === true ? { managedMcp: true, allowChildMcp: true } : {}),
		...(toolFilter === undefined ? {} : { toolFilter }),
		...(runtimeConfig?.approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs: runtimeConfig.approvalTimeoutMs }),
		questionPort,
		approvalPort,
		decisionPort,
		backgroundFeatureOptions: {
			agentDir: workerBackgroundAgentDir(agentDir, workspace, request.parentSessionId, request.alias),
		},
		...(!chat
			? { subagentHost: bridgeHost, subagentsFeatureOptions: { isChild: true, readOnly: managedEvidence } }
			: {}),
		includeBuiltins: runtimeConfig?.includeBuiltins !== false,
		...(permissionPort === undefined ? {} : { childPermissionPort: permissionPort }),
		session: {
			...(resumed
				? {
						sessionManager: SessionManager.inMemory(
							workspace,
							undefined,
							cold
								? recoverCompletedSession(
										await import("@physgo/subagents"),
										agentDir,
										workspace,
										request,
										process.argv[3] ?? "",
									)
								: restoreCheckpoint(3, request, workspace),
						),
					}
				: {}),
			modelRuntime,
			model,
			thinkingLevel: request.route.thinking as "off" | "low" | "medium" | "high" | "xhigh" | "max",
		},
	});
	if (current) sessions.set(host, current);
	return host;
}

// Responses' normalized thinking combines summaries with raw reasoning. Project only the
// explicit summary_text fields from the completed response, never deltas or replay signatures.
function completedSummary(raw: unknown) {
	if (
		!raw ||
		typeof raw !== "object" ||
		!("id" in raw) ||
		typeof raw.id !== "string" ||
		!raw.id ||
		!("output" in raw) ||
		!Array.isArray(raw.output)
	)
		return;
	let text = "";
	for (const item of raw.output) {
		if (item?.type !== "reasoning" || item.redacted || !Array.isArray(item.summary)) continue;
		for (const part of item.summary) {
			if (part?.type !== "summary_text" || part.redacted || typeof part.text !== "string") continue;
			text += `\n${part.text.slice(0, 64_000)}`;
			if (text.length >= 64_000) break;
		}
		if (text.length >= 64_000) break;
	}
	const clean = stripVTControlCharacters(text)
		.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/gu, " ")
		.trim();
	if (clean) return { id: raw.id, text: redactRuntimeErrorText(clean, 64_000) };
}

// Use the same user-visible Completions blocks as the main terminal. Never
// forward raw deltas, replay signatures or redacted/hidden content. Responses
// has its own summary protocol, matched by id after completion above.
function terminalThinking(message: AssistantMessage) {
	if (message.api !== "openai-completions") return;
	const text = message.content
		.flatMap((block) => {
			if (
				block.type !== "thinking" ||
				block.redacted ||
				("hidden" in block && block.hidden) ||
				("visible" in block && block.visible === false) ||
				("encrypted" in block && block.encrypted) ||
				("private" in block && block.private)
			)
				return [];
			return block.thinking.trim() ? [block.thinking] : [];
		})
		.join("\n\n");
	if (!text) return;
	return redactRuntimeErrorText(stripVTControlCharacters(text), 64_000);
}

// Coalesce worker updates while keeping the final message and tool events immediate.
const PANEL_INTERVAL_MS = 32;
export function createThinkingCounter(
	send: (observation: AgentThinkingObservation) => void,
	summaryFor?: (id?: string) => string | undefined,
	live = false,
) {
	let active = false;
	let start: number | undefined;
	let end: number | undefined;
	let lastPreview = -Infinity;
	const started = new Set<number>();
	return (event: AgentSessionEvent) => {
		if (event.type === "message_start" && event.message.role === "assistant") {
			active = true;
			started.clear();
			start = end = undefined;
			lastPreview = -Infinity;
			return;
		}
		if (!active) return;
		if (event.type === "message_update") {
			const update = event.assistantMessageEvent;
			if (update.type === "thinking_start") {
				if (started.has(update.contentIndex)) return;
				started.add(update.contentIndex);
				start ??= Date.now();
				send({ count: started.size, state: "running" });
			} else if (
				live &&
				update.type === "thinking_delta" &&
				started.size &&
				Date.now() - lastPreview >= PANEL_INTERVAL_MS
			) {
				lastPreview = Date.now();
				const displayThinking = terminalThinking(update.partial);
				if (displayThinking) send({ count: started.size, state: "running", displayThinking });
			} else if (update.type === "thinking_end") end = Date.now();
			return;
		}
		if (event.type !== "message_end" || event.message.role !== "assistant") return;
		active = false;
		let blocks = 0;
		for (const block of event.message.content) if (block.type === "thinking") blocks++;
		const summary = summaryFor?.(event.message.responseId);
		const count = Math.max(started.size, blocks, summary ? 1 : 0);
		if (!count) return;
		const failed = event.message.stopReason === "error" || event.message.stopReason === "aborted";
		const displayThinking = live && !failed ? (summary ?? terminalThinking(event.message)) : undefined;
		send({
			count,
			state: failed ? "error" : "ok",
			...(live && start !== undefined ? { durationMs: Math.max(0, (end ?? Date.now()) - start) } : {}),
			...(!failed && summary ? { publicSummary: redactRuntimeErrorText(summary, 1024) } : {}),
			...(displayThinking ? { displayThinking } : {}),
		});
	};
}

// Only projected public text, never provider events, arguments or private blocks.
function progressText(message: AssistantMessage) {
	const content = message.content.filter((block) => block.type === "text");
	if (!content.length) return;
	const parts = projectForkMessages([{ ...message, content }])[0]?.content;
	if (!Array.isArray(parts)) return;
	const body = parts
		.map((part) => (part.type === "text" ? part.text : ""))
		.join("")
		.trim();
	return redactRuntimeErrorText(stripVTControlCharacters(body), 16000);
}

// Project completed text only. Keep argument paths inside the worker and never
// forward a raw tool message, embedded media, private block or provider metadata.
// A dot directory can contain ordinary research notes or source trees. In such
// trees show public filenames, but restrict file contents to text/source formats.
const publicDocument = /\.(?:md|txt|tex|bib|csv|rst|[cm]?[jt]sx?|py|rs|go|c|cpp|h|sh|jl|f90|r|toml|yaml|yml)$/i;
function privatePath(path: unknown, listing = false) {
	if (typeof path !== "string") return false;
	const parts = path.split(/[\\/]/).filter((part) => part && part !== "." && part !== "..");
	if (
		parts.some(
			(part) =>
				/^(?:\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.git|\.netrc|\.npmrc|\.env(?:\..*)?|id_(?:rsa|ed25519).*)$/i.test(
					part,
				) ||
				/private|secret|token|cookie|auth|passw|api[_-]?key|credential|session|config|account|\.pem\b/i.test(part),
		)
	)
		return true;
	if (listing) return false;
	const leaf = parts.at(-1);
	return (
		!!leaf && (leaf.startsWith(".") || (parts.some((part) => part.startsWith(".")) && !publicDocument.test(leaf)))
	);
}

function liveToolOutput(name: string, result: Record<string, unknown>, hiddenTree: boolean) {
	if (!["read", "bash", "ls", "find", "grep"].includes(name)) return;
	const parts = projectForkMessages([{ ...result, role: "toolResult" }])[0]?.content;
	if (!Array.isArray(parts)) return;
	const text = stripVTControlCharacters(
		parts
			.filter((p) => p.type === "text")
			.map((p) => p.text)
			.join("\n"),
	).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Cf}]/gu, " ");
	const clean =
		name === "ls" || name === "find" || name === "grep"
			? text
					.split("\n")
					.filter((line) => {
						const file = name === "grep" ? line.split(/:\d+: |-\d+- /, 1)[0]! : line;
						if (name === "grep" && hiddenTree && !publicDocument.test(file) && !line.startsWith("(no matches"))
							return false;
						return !privatePath(file);
					})
					.join("\n")
			: text;
	return redactRuntimeErrorText(clean, 16000);
}

function observeTools(session: AgentSession, observe: typeof agentToolObservation, live: boolean) {
	// A revived process shares the parent's activity stream. Count calls in the
	// full branch (including pre-compaction messages), not the shortened context.
	let next = 0;
	if (resumed) {
		for (const entry of session.sessionManager.getBranch()) {
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			for (const block of entry.message.content) if (block.type === "toolCall") next++;
		}
	}
	const active = new Map<string, { id: number; workingDirectory?: true; preview?: boolean; hiddenTree?: boolean }>();
	function send(tool: unknown) {
		const value = observe(tool, live);
		if (value) emit({ type: "tool", tool: value });
	}
	let summary: ReturnType<typeof completedSummary>;
	const previous = session.agent.onProviderStreamEvent;
	session.agent.onProviderStreamEvent = (event, model) => {
		if (
			event &&
			typeof event === "object" &&
			"type" in event &&
			event.type === "response.completed" &&
			"response" in event &&
			["openai-responses", "openai-codex-responses", "azure-openai-responses"].includes(model.api)
		) {
			summary = completedSummary(event.response);
		}
		return previous?.(event, model);
	};
	const countThinking = createThinkingCounter(
		(thinking) => emit({ type: "thinking", thinking }),
		(id) => {
			const current = summary;
			summary = undefined;
			return id && current?.id === id ? current.text : undefined;
		},
		live,
	);
	let lastText = -Infinity;
	const unsubscribe = session.subscribe((event) => {
		try {
			countThinking(event);
			if (live && event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
				if (Date.now() - lastText < PANEL_INTERVAL_MS) return;
				lastText = Date.now();
				const text = progressText(event.assistantMessageEvent.partial);
				if (text) emit({ type: "assistant_progress", text, streaming: true });
				return;
			}
			if (event.type === "message_start") lastText = -Infinity;
			if (
				event.type === "message_end" &&
				event.message.role === "assistant" &&
				event.message.stopReason === "toolUse"
			) {
				const text = progressText(event.message);
				if (text) {
					const questionContext = event.message.content.some(
						(part) => part.type === "toolCall" && part.name === "ask_user_question",
					);
					emit({ type: "assistant_progress", text, ...(questionContext ? { questionContext: true } : {}) });
				}
				return;
			}
			if (event.type === "tool_execution_start") {
				if (active.size >= 256) return;
				// Project only Pi ls's cwd sentinel (including an omitted path). No raw argument crosses IPC.
				const args: unknown = event.args;
				const cwd =
					event.toolName === "ls" &&
					args &&
					typeof args === "object" &&
					!Array.isArray(args) &&
					!("file_path" in args) &&
					(!("path" in args) || args.path === "." || args.path === "./");
				const call = { id: ++next, ...(cwd ? { workingDirectory: true as const } : {}) };
				const paths =
					args && typeof args === "object"
						? ["path" in args && args.path, "file_path" in args && args.file_path]
						: [];
				const listing = ["ls", "find", "grep"].includes(event.toolName);
				const hidden = paths.some((path) => privatePath(path, listing));
				const hiddenTree = paths.some((path) => typeof path === "string" && /(?:^|[\\/])\.[^./\\]/.test(path));
				active.set(event.toolCallId, { ...call, preview: live && !hidden, hiddenTree });
				send({ ...call, name: event.toolName, state: "running" });
			}
			if (event.type !== "tool_execution_end") return;
			const { preview, hiddenTree, ...call } = active.get(event.toolCallId) ?? { id: ++next };
			active.delete(event.toolCallId);
			const displayOutput =
				preview && event.result ? liveToolOutput(event.toolName, event.result, !!hiddenTree) : undefined;
			const base = {
				...call,
				displayOutput,
				previewHidden:
					live &&
					!displayOutput?.trim() &&
					(!preview || displayOutput === "") &&
					["ls", "find", "grep", "read"].includes(event.toolName),
				name: event.toolName,
				state: event.isError ? "error" : "ok",
				durationMs: event.durationMs === undefined ? undefined : Math.round(event.durationMs),
			};
			if (event.isError) return send(base);
			const blocks: unknown = event.result?.content;
			if (!Array.isArray(blocks)) return send(base);
			let characters = 0,
				lines = 0;
			const items: string[] = [];
			for (const block of blocks) {
				if (block?.type !== "text" || typeof block.text !== "string") continue;
				const text: string = block.text;
				characters += text.length;
				if (text.length) lines += 1 + (text.match(/\n/g)?.length ?? 0);
				if (!base.previewHidden && (event.toolName === "ls" || event.toolName === "find"))
					items.push(...text.slice(0, 2048).split(/\r?\n/, 12));
			}
			// A file named "(no matches)" is legal. Use the scan count, not display text.
			const listingEntries = event.toolName === "ls" ? event.result?.details?.listingEntries : undefined;
			send({ ...base, characters, lines, items, listingEntries });
		} catch {
			/* Optional observations cannot break execution. */
		}
	});
	return () => {
		unsubscribe();
		session.agent.onProviderStreamEvent = previous;
	};
}
interface SubagentWorkerOptions {
	readonly createRuntime?: (request: SubagentHostStartRequest) => Promise<RuntimeHost>;
	readonly singleTask?: boolean;
}

async function main(options: SubagentWorkerOptions): Promise<void> {
	let runtimeHost: RuntimeHost | undefined;
	let releaseTools: (() => void) | undefined;
	let discussionBody: ((summary: string) => string | undefined) | undefined;
	let getUsage: (() => ReturnType<typeof currentUsage>) | undefined;
	// Publish only completed provider measurements. No polling or session projection on deltas.
	let usageTimer: ReturnType<typeof setTimeout> | undefined;
	let lastUsageAt = -Infinity;
	let running = false;
	function stopUsage() {
		running = false;
		clearTimeout(usageTimer);
		usageTimer = undefined;
		lastUsageAt = -Infinity;
	}
	let persist: (() => void) | undefined;
	let runtimeError: string | undefined;
	let outcome:
		| ((text: string) => { verdict: string; hostStatus: string; summary: string; filesVerified?: string[] })
		| undefined;
	let startRequest: SubagentHostStartRequest | undefined;
	let started = false;
	let shuttingDown = false;
	const pendingPermissions = new Map<string, (decision: PermissionDecision) => void>();
	let permissionCounter = 0;
	function permissionDeny(code: string, message: string): PermissionDecision {
		return { action: "deny", code, reason: `[permission:${code}] ${message}` };
	}
	let localPermission: PermissionPort | undefined;
	function getLocalPermission(): PermissionPort {
		if (localPermission) return localPermission;
		const agentDir = process.env.PHYSGO_AGENT_DIR;
		const workspace = process.env.PHYSGO_WORKSPACE;
		const homeDir = process.env.HOME;
		const tmpDir = process.env.TMPDIR;
		if (!agentDir || !workspace || !homeDir || !tmpDir)
			throw new Error("worker environment is missing PHYSGO_AGENT_DIR/PHYSGO_WORKSPACE/HOME/TMPDIR");
		const installation = canonicalize(fileURLToPath(new URL("../../../", import.meta.url)));
		const dataRoot =
			typeof process.env.PHYSGO_DATA_ROOT === "string" && process.env.PHYSGO_DATA_ROOT
				? canonicalize(process.env.PHYSGO_DATA_ROOT)
				: undefined;
		localPermission = createPermissionService({
			workspaceCwd: workspace,
			agentDir,
			homeDir,
			tmpDir,
			env: process.env,
			ordinaryWorkspace: true,
			privateWorkflowTmp: true,
			hiddenRoots: [installation, ...(dataRoot ? [dataRoot] : [])],
		}).permissions;
		return localPermission;
	}
	function createWorkerPermissionPort(): PermissionPort {
		return {
			async decide(request: PermissionRequest) {
				if (shuttingDown || !startRequest) {
					return permissionDeny("ABORTED", "Subagent worker is stopping; denied (fail-closed).");
				}
				let localDecision: PermissionDecision;
				try {
					localDecision = await getLocalPermission().decide(request);
				} catch (error) {
					return permissionDeny("LOCAL_POLICY_ERROR", `Subagent local policy failed: ${safeMessage(error)}`);
				}
				if (localDecision.action !== "ask") return localDecision;
				const requestId = `child-${process.pid}-${++permissionCounter}`;
				let serialized: string;
				try {
					serialized = JSON.stringify({
						toolCallId: request.toolCallId,
						toolName: request.toolName,
						input: request.input,
						cwd: request.cwd,
					});
				} catch {
					return permissionDeny("INVALID_INPUT", "Child tool input is not serializable; denied.");
				}
				return new Promise<PermissionDecision>((resolve) => {
					pendingPermissions.set(requestId, resolve);
					emit({
						type: "permission_request",
						requestId,
						request: JSON.parse(serialized) as Record<string, unknown>,
					});
				});
			},
		};
	}

	function hostAdapter(): WorkerRunHost | undefined {
		if (!runtimeHost) return undefined;
		const current = runtimeHost;
		return {
			prompt: async (text, imageKeys) => {
				let completed = false;
				const unsubscribe = current.runtime.events.subscribe((event) => {
					if (event.type === "agent_settled") completed = event.outcome === "completed";
				});
				try {
					const images = imageKeys?.map((key) => readStoredImage(process.env.PHYSGO_AGENT_DIR!, key));
					await current.runtime.session.prompt(text, { origin: "system", ...(images?.length ? { images } : {}) });
					if (!completed) throw new Error("Local Worker task did not complete");
				} finally {
					unsubscribe();
				}
			},
			abort: async () => {
				await current.runtime.session.abort();
			},
			getBranch: () => current.runtime.session.getBranch(),
		};
	}

	function scheduleExit(code: number): void {
		if (exitScheduled) return;
		exitScheduled = true;
		outputClosed = true;
		process.exitCode = code;
		setImmediate(() => process.exit(code));
	}

	const controller = new WorkerRunController({
		resumed,
		emitStatus(status, summary, terminal) {
			if (status === "running") running = true;
			else stopUsage();
			if (terminal && !shuttingDown) persist?.();
			// The organizer needs the final, filtered report before acceptance checks,
			// not a 16k prefix. Send only one copy within the normal status frame budget.
			const longer =
				status === "idle" && terminal === "completed" && summary ? discussionBody?.(summary) : undefined;
			const organizing = startRequest?.role === "worker" && startRequest.label?.startsWith("save-work-");
			if (organizing && longer) summary = longer;
			const result =
				terminal === "aborted"
					? { hostStatus: "aborted", verdict: "unverified", summary: "Interrupted" }
					: terminal === "completed"
						? outcome?.(summary ?? "")
						: undefined;
			const cost =
				runtimeHost && status !== "running" ? sessions.get(runtimeHost)?.getSessionStats().cost : undefined;
			emit({
				type: "status",
				status,
				...(cost === undefined ? {} : { cost }),
				...(runtimeHost?.runtime?.activeToolNames ? { tools: runtimeHost.runtime.activeToolNames } : {}),
				terminal,
				outcome: result,
				discussionText: organizing ? undefined : longer,
				usage: (status === "running" || status === "idle") && !options.singleTask ? getUsage?.() : undefined,
				...(summary === undefined ? {} : { summary }),
			});
		},
		currentHost: () => hostAdapter(),
		ensureReady: async () => {
			if (runtimeHost || runtimeError || !startRequest) return hostAdapter();
			try {
				runtimeHost = await (options.createRuntime ?? createWorkerRuntime)(
					startRequest,
					undefined,
					// Chat grants belong to this session. Its approval and decision
					// dialogs still travel to the parent editor with the Chat label.
					startRequest.role === "discuss" ? undefined : createWorkerPermissionPort(),
				);
				const kernel = sessions.get(runtimeHost);
				if (kernel && !options.singleTask && !shuttingDown) {
					const [context, activity, results] = await Promise.all([
						import("./interactive/context-usage.ts"),
						import("@physgo/subagents"),
						import("./subagent-result.ts"),
					]);
					if (!shuttingDown) {
						const snapshot = runtimeHost.permission.snapshot;
						const taskMode = startRequest.taskMode;
						const request = startRequest;
						const agentDir = process.env.PHYSGO_AGENT_DIR;
						const workspace = process.env.PHYSGO_WORKSPACE;
						if (request.persistSession === true && agentDir && workspace && !options.createRuntime)
							persist = () =>
								saveCompletedSession(activity, agentDir, workspace, request, kernel.sessionManager);
						if (startRequest.role !== "discuss") {
							outcome = (text) => results.childResult(text, taskMode, snapshot);
						}
						discussionBody = (summary) => {
							if (summary.length < 16_000 && !summary.includes("…[truncated]")) return;
							const last = kernel.sessionManager.getBranch().findLast((entry) => entry.type === "message");
							if (last?.type !== "message" || last.message.role !== "assistant") return;
							const body = discussionDisplay(
								projectForkMessages([last.message]),
								summary,
								activity.DISCUSSION_DISPLAY_LIMIT,
							);
							return body
								? redactRuntimeErrorText(stripVTControlCharacters(body), activity.DISCUSSION_DISPLAY_LIMIT)
								: undefined;
						};
						// Use the same parsed injection as the transcript. It excludes the task
						// body and the separator, while including approved brief or fork sections.
						const { parseUserPromptText } = await import("@physgo/ui/prompt-context");
						// On a cold resume the host only knows the task. Count the worker's
						// own original injection, never a regenerated placeholder or a follow-up.
						let prompt = "";
						if (!resumed) prompt = buildWorkerPrompt(startRequest, startRequest.payload.pack, []);
						else {
							for (const entry of kernel.sessionManager.getBranch()) {
								if (entry.type !== "message" || entry.message.role !== "user") continue;
								const content = entry.message.content;
								prompt =
									typeof content === "string"
										? content
										: content.map((part) => (part.type === "text" ? part.text : "")).join("");
								break;
							}
						}
						const raw = parseUserPromptText(prompt).injected?.raw;
						const contextTokens = raw ? Math.ceil(raw.length / 4) : undefined;
						getUsage = () =>
							currentUsage(
								kernel,
								context.readContextUsageDisplay,
								activity.agentCategories,
								context.readChildEntries,
								contextTokens,
								agentDir,
							);
						const releaseObservations = observeTools(
							kernel,
							activity.agentToolObservation,
							!options.createRuntime,
						);
						const releaseUsage = kernel.subscribe((event) => {
							if (
								!running ||
								usageTimer ||
								event.type !== "message_end" ||
								event.message.role !== "assistant" ||
								event.message.stopReason !== "toolUse"
							)
								return;
							// Coalesce bursts, reading the latest in-memory messages after the agent has committed the reply.
							usageTimer = setTimeout(
								() => {
									usageTimer = undefined;
									const window = kernel.model?.contextWindow;
									if (!running || shuttingDown || !window) return;
									const reconstruction = context.readChildEntries(kernel.messages);
									if (!reconstruction.tokens) return;
									lastUsageAt = performance.now();
									const { tokens, cachePercent } = reconstruction;
									emit({
										type: "usage",
										usage: { tokens, window, cachePercent, contextTokens, reconstruction },
									});
								},
								Math.max(0, 1000 - (performance.now() - lastUsageAt)),
							);
							usageTimer.unref();
						});
						releaseTools = () => {
							stopUsage();
							releaseUsage();
							releaseObservations();
						};
					}
				}
			} catch (error) {
				runtimeError = safeMessage(error);
				emit({ type: "status", status: "failed", summary: runtimeError });
			}
			return hostAdapter();
		},
		isShuttingDown: () => shuttingDown,
	});

	async function shutdownWorker(code = 0, fast = false): Promise<void> {
		if (shuttingDown) {
			scheduleExit(code);
			return;
		}
		shuttingDown = true;
		for (const resolve of pendingPermissions.values()) {
			resolve({
				action: "deny",
				code: "CANCELLED",
				reason: "[permission:CANCELLED] Subagent worker stopped; denied.",
			});
		}
		pendingPermissions.clear();
		getUsage = undefined;
		releaseTools?.();
		controller.clear();
		const host = runtimeHost;
		runtimeHost = undefined;
		if (host) {
			if (fast) {
				try {
					void host.runtime.session.abort().catch(() => {});
					void host.dispose().catch(() => {});
				} catch {
					// Best-effort fast shutdown.
				}
			} else {
				try {
					await host.runtime.session.abort();
				} catch {
					// Best-effort abort before dispose.
				}
				await host.dispose().catch(() => {});
			}
		}
		try {
			process.stdin.pause();
		} catch {
			// Ignore stdin cleanup errors.
		}
		scheduleExit(code);
	}

	// Only the active private Chat can accept text steering. It retains the
	// original system-origin run and cannot turn a command into a human action.
	let steering: { id: number; withdraw(): void } | undefined;
	async function steer(id: number, text: string) {
		const current = runtimeHost;
		const kernel = current && sessions.get(current);
		const run = kernel?.agent.signal;
		const reply = (consumed: boolean) => emit({ type: "steering_result", id, consumed });
		if (
			steering ||
			startRequest?.role !== "discuss" ||
			options.singleTask ||
			!current ||
			!kernel ||
			!run ||
			typeof text !== "string" ||
			!text.trim() ||
			text.length > 16000 ||
			/^\s*[!/]/u.test(text)
		)
			return reply(false);
		const finish = (consumed: boolean) => {
			if (steering?.id !== id) return;
			steering = undefined;
			unsubscribe();
			reply(consumed);
		};
		let priorReply: string | undefined;
		const unsubscribe = kernel.subscribe((event) => {
			if (event.type === "message_end" && event.message.role === "assistant" && event.message.stopReason === "stop")
				priorReply = progressText(event.message);
			if (event.type === "message_start" && event.message.role === "user") {
				const body = event.message.content;
				if (
					typeof body === "string"
						? body === text
						: body.some((block) => block.type === "text" && block.text === text)
				) {
					// Only when steering continues this turn will the prior answer
					// be superseded by a new final reply.
					if (priorReply) emit({ type: "assistant_progress", text: priorReply });
					finish(true);
				}
			}
			if (event.type === "agent_settled") {
				current.runtime.cancelSteering();
				finish(false);
			}
		});
		steering = {
			id,
			withdraw() {
				// Once dequeued, wait for message_start or settlement to decide which side won.
				if (current.runtime.cancelSteering().length) finish(false);
			},
		};
		const admitted = await kernel
			.tryManagedSteering(
				text,
				() =>
					!shuttingDown &&
					!run.aborted &&
					kernel.agent.signal === run &&
					kernel.isStreaming &&
					!kernel.isRetrying &&
					!kernel.isCompacting &&
					// Pi consumes steering after the entire tool batch, before the next model request.
					!pendingHostRequests.size &&
					!pendingPermissions.size,
			)
			.catch(() => false);
		if (!admitted) finish(false);
	}
	async function handleInput(message: WorkerInput): Promise<void> {
		if (message.type === "steer") return steer(message.id, message.text);
		if (message.type === "withdraw") {
			if (steering?.id === message.id) steering.withdraw();
			return;
		}
		if (message.type === "permission_response") {
			if (typeof message.requestId === "string") {
				const resolve = pendingPermissions.get(message.requestId);
				if (resolve) {
					pendingPermissions.delete(message.requestId);
					const decision = message.decision as PermissionDecision;
					resolve(
						decision &&
							typeof decision === "object" &&
							!Array.isArray(decision) &&
							typeof decision.action === "string"
							? decision
							: permissionDeny("INVALID_DECISION", "Parent returned an invalid permission decision; denied."),
					);
				}
			}
			return;
		}
		if (message.type === "checkpoint") {
			const kernel = runtimeHost && sessions.get(runtimeHost);
			const ok =
				!!kernel &&
				!!startRequest &&
				!startRequest.blind &&
				controller.canSuspend() &&
				saveCheckpoint(3, startRequest, kernel.sessionManager);
			emit({ type: "checkpoint", id: message.id, ok });
			return;
		}
		if (message.type === "shutdown") {
			await shutdownWorker(0);
			return;
		}
		if (message.type === "start") {
			if (started) {
				emit({ type: "status", status: "failed", summary: "duplicate start" });
				await shutdownWorker(1);
				return;
			}
			const validated = validateWorkerStartRequest(message.request);
			if (validated.error || !validated.request) {
				emit({ type: "status", status: "failed", summary: validated.error ?? "invalid start request" });
				await shutdownWorker(1);
				return;
			}
			started = true;
			startRequest = validated.request;
			emit({ type: "ready" });
			if (resumed) return;
			controller.enqueueFollowup(validated.request.payload.pack, message.imageKeys);
			void controller.pump(validated.request);
			return;
		}
		if (!startRequest) {
			emit({ type: "status", status: "failed", summary: "message before start" });
			await shutdownWorker(1);
			return;
		}
		const mode = message.mode;
		if (typeof mode !== "string" || !(WORKER_MESSAGE_MODES as readonly string[]).includes(mode)) {
			emit({ type: "status", status: "failed", summary: "invalid message mode" });
			await shutdownWorker(1);
			return;
		}
		if (mode === "interrupt") {
			await controller.interrupt();
			return;
		}
		if (options.singleTask) {
			emit({ type: "status", status: "failed", summary: "Local Worker accepts one task only" });
			await shutdownWorker(1);
			return;
		}
		if (typeof message.message !== "string") {
			emit({ type: "status", status: "failed", summary: "invalid message payload" });
			await shutdownWorker(1);
			return;
		}
		if (mode === "inject") {
			controller.enqueueInject(message.message);
			return;
		}
		if (message.message.trim().length === 0) {
			emit({ type: "status", status: "failed", summary: "empty followup message" });
			return;
		}
		controller.enqueueFollowup(message.message, message.imageKeys);
		void controller.pump(startRequest);
	}

	let buffer = "";
	let chain = Promise.resolve();
	const rejectProtocolLine = (summary: string): void => {
		if (shuttingDown) return;
		emit({ type: "status", status: "failed", summary });
		void shutdownWorker(1);
	};
	const decode = workerInputDecoder();
	const handleLine = (line: string): void => {
		const trimmed = line.replace(/\r$/, "");
		if (trimmed.length === 0) return;
		let parsed: unknown;
		try {
			parsed = decode(trimmed);
			if (parsed === undefined) return;
		} catch (error) {
			rejectProtocolLine(
				error instanceof SyntaxError ? "invalid JSON protocol line" : "invalid or incomplete fork transfer",
			);
			return;
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			rejectProtocolLine("invalid protocol message");
			return;
		}
		const raw = parsed as Record<string, unknown>;
		if (raw.type === "host_response") {
			if (!resolveHostResponse(raw)) rejectProtocolLine("invalid host response");
			return;
		}
		if (
			raw.type !== "start" &&
			raw.type !== "message" &&
			raw.type !== "shutdown" &&
			raw.type !== "steer" &&
			raw.type !== "withdraw" &&
			raw.type !== "checkpoint" &&
			raw.type !== "permission_response"
		) {
			rejectProtocolLine("unknown protocol message");
			return;
		}
		chain = chain
			.then(() => handleInput(parsed as WorkerInput))
			.catch((error) => emit({ type: "status", status: "failed", summary: safeMessage(error) }));
	};

	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk: string) => {
		if (shuttingDown) return;
		buffer += chunk;
		if (Buffer.byteLength(buffer, "utf8") > 1024 * 1024) {
			rejectProtocolLine("protocol line too large");
			return;
		}
		let newline = buffer.indexOf("\n");
		while (newline !== -1) {
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			handleLine(line);
			newline = buffer.indexOf("\n");
		}
	});
	process.stdin.on("end", () => {
		void shutdownWorker(0);
	});
	process.on("SIGTERM", () => {
		void shutdownWorker(0, true);
	});
}

export function runSubagentWorker(options: SubagentWorkerOptions = {}): void {
	void main(options).catch((error) => {
		emit({ type: "status", status: "failed", summary: safeMessage(error) });
		process.exitCode = 1;
		setImmediate(() => process.exit(1));
	});
}

const isDirectRun = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) runSubagentWorker();
