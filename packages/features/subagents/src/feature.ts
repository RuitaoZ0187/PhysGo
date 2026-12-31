// Headless subagents feature: registers dispatch/send/list tools over an
// injected isolated child host port; leaf roles, manual codex gate, limits and
// notification lifecycle stay host-neutral (no Pi extension host/UI imports).

import { randomUUID } from "node:crypto";
import { type FSWatcher, watch } from "node:fs";
import path from "node:path";
import type {
	Feature,
	FeatureContext,
	PromptImage,
	ToolRegistration,
	ToolResult,
	Unsubscribe,
} from "@physgo/contracts";
import { Value } from "typebox/value";
import {
	type AgentThinkingObservation,
	type AgentToolObservation,
	DISCUSSION_DISPLAY_LIMIT,
	extractReturnEnvelope,
} from "./activity.ts";
import { type AgentsPanel, createAgentCommands, forkMessages, type InteractiveSubagents } from "./commands.ts";
import {
	type CodexEffort,
	loadConfig,
	type RoleRouteConfig,
	type SubagentsConfig,
	validateConfigObject,
} from "./config.ts";
import { type BuiltContextPayload, buildContextPayload } from "./context.ts";
import { chatLabel } from "./discuss.ts";
import { listAgentsToolSchema, sendMessageToolSchema, subagentPrompt, subagentToolSchema } from "./dispatch.ts";
import {
	buildCodexGateDescriptor,
	consumeCodexApproval,
	type GateContextLike,
	gateDescriptorHash,
	requestCodexApproval,
	sha256Hex,
} from "./gate.ts";
import { type PanelSource, panelJournal } from "./panel-history.ts";
import { type RoleName, rolePrompt, roleRoute } from "./roles.ts";

export const SUBAGENTS_FEATURE_ID = "subagents";
export const SUBAGENTS_NOTIFICATION_SOURCE = "subagents";

export type SubagentSendMode = "followup" | "inject" | "interrupt";
export type SubagentDispatchRole = "worker" | "thinker" | "reviewer" | "codex";

export interface SubagentWorkerRuntimeConfig {
	readonly includeSessionHistorySearch?: boolean;
	readonly includeGoal?: boolean;
	readonly includeTodo?: boolean;
	readonly includeAskUser?: boolean;
	readonly includeBackground?: boolean;
	readonly includeBuiltins?: boolean;
	readonly includeCompaction?: boolean;
	readonly includeRecall?: boolean;
	readonly includeWebResearch?: boolean;
	readonly builtinSkillPaths?: readonly string[];
	readonly skillsEnabled?: boolean;
	readonly workflow?: "read" | "local";
	readonly workflowWriteRoot?: string;
	readonly workflowCommandsOnly?: boolean;
	readonly managedMcp?: boolean;
	readonly approvalTimeoutMs?: number;
	readonly toolFilter?: {
		readonly tools?: readonly string[];
		readonly excludeTools?: readonly string[];
		readonly noTools?: boolean;
		readonly noBuiltinTools?: boolean;
	};
}

export interface SubagentHostStartRequest {
	readonly blind?: { directory: string; files: string[] };
	readonly chatCreatedAt?: number;
	readonly images?: PromptImage[];
	readonly persistSession?: boolean;
	readonly alias: string;
	readonly role: SubagentDispatchRole | "discuss";
	readonly systemPrompt: string;
	readonly task: string;
	readonly taskMode: "artifact" | "evidence";
	readonly contextMode: "clean" | "brief" | "fork";
	readonly payload: BuiltContextPayload;
	readonly route: { readonly provider: string; readonly model: string; readonly thinking: string };
	readonly label?: string;
	readonly model?: string;
	readonly reasoningEffort?: string;
	readonly parentSessionId: string;
	readonly parentGeneration: number;
	readonly idleSuspendMinutes?: number;
	/** Host-supplied runtime capabilities copied to the isolated worker process. */
	readonly workerRuntime?: SubagentWorkerRuntimeConfig;
	readonly signal?: AbortSignal;
}

// Same first-task contract as pi-clean's wrapDispatchPrompt. Public role
// instructions are reproducible without inspecting a worker session.
export function workerPromptHeader(
	request: Pick<SubagentHostStartRequest, "role" | "systemPrompt" | "taskMode" | "contextMode" | "label">,
	taskChars: number,
) {
	const evidencePolicy = request.label?.startsWith("run-plan:")
		? "Managed read-only task."
		: "Delivery/acceptance format only; no tool/permission restriction.";
	const contract =
		request.taskMode === "artifact"
			? 'Task mode: artifact. Delivery/acceptance format only; no tool/permission restriction. Write artifacts to disk and return JSON: {"physgo_return":{"status":"completed","task_mode":"artifact","verdict":"pass|fail","summary":"...","files_written":["..."],"discrepancies":[]}}'
			: `Task mode: evidence. ${evidencePolicy} Return JSON: {"physgo_return":{"status":"completed","task_mode":"evidence","verdict":"pass|fail","summary":"...","evidence":["file:line quote"],"discrepancies":[]}}`;
	const coordination =
		request.role === "discuss"
			? "Reply directly to the user in this side chat."
			: 'Use send_message({to:"main",mode:"inject"}) only for blockers/findings.';
	return `[PhysGo subagent task]\nRole: ${request.role} (leaf; depth 1). You cannot dispatch agents or talk to other subagents. ${coordination} The task brief/context is your only task source; repository files are authoritative.\n${request.systemPrompt}\nContext mode: ${request.contextMode}.\n${contract}\nTask-Chars: ${taskChars}.`;
}

export interface SubagentChildHandle {
	readonly suspended?: boolean;
	readonly alias: string;
	send(message: string, mode: SubagentSendMode, images?: PromptImage[]): Promise<void>;
	trySteer?(text: string, signal: AbortSignal): Promise<boolean>;
	stop?(): Promise<void>;
}

export type SubagentHostStatus = "running" | "idle" | "failed" | "offline";

type SubagentUsage = {
	readonly tokens: number | null;
	readonly window: number;
	readonly cachePercent: number | null;
	readonly contextTokens?: number;
	readonly reconstruction?: {
		readonly tokens: number | null;
		readonly cachePercent: number | null;
		readonly categories: readonly { id: string; itemCount: number }[];
	};
	readonly categories?: readonly { id: string; label: string; tokens: number; itemCount?: number }[];
	readonly capacity?: {
		readonly engine: string;
		readonly compactionMode: string;
		readonly usableTokens: number;
		readonly reserveTokens: number;
		readonly bodyThresholdTokens: number;
		readonly toolReliefThresholdTokens: number;
		readonly pressureThresholdTokens: number;
		readonly pressureFraction: number;
		readonly toolReliefFraction: number;
		readonly usedTokens: number | null;
		readonly bodyTokens: number | null;
		readonly autoEnabled: boolean;
		readonly notes: {
			committed: number;
			prepared: number;
			stale: number;
			corrupt: boolean;
			warningCount: number;
		};
	};
	readonly captureInfo?: {
		readonly id: number;
		readonly capturedAt: number;
		readonly ageMs?: number;
		readonly guard: string;
		readonly leafId?: string | null;
		readonly baselineMatchesCurrentLeaf: boolean;
		readonly matchesCurrentEnvironment?: boolean;
		readonly modelChangedSinceCapture?: boolean;
		readonly provider?: string;
		readonly model?: string;
	};
};

export type SubagentHostEvent =
	| { readonly type: "usage"; readonly alias: string; readonly usage: SubagentUsage }
	| {
			readonly type: "assistant_progress";
			readonly streaming?: true;
			readonly questionContext?: true;
			readonly alias: string;
			readonly text: string;
	  }
	| { readonly type: "thinking"; readonly alias: string; readonly thinking: AgentThinkingObservation }
	| { readonly type: "tool"; readonly alias: string; readonly tool: AgentToolObservation }
	| {
			readonly type: "status";
			readonly cost?: number;
			readonly tools?: readonly string[];
			readonly alias: string;
			readonly status: SubagentHostStatus;
			readonly terminal?: "completed" | "aborted";
			readonly usage?: SubagentUsage;
			readonly summary?: string;
			/** Redacted final answer for the live Chat or Agent panel only. */
			readonly discussionText?: string;
			readonly outcome?: Readonly<Record<string, unknown>>;
	  }
	| {
			readonly type: "message";
			readonly alias: string;
			readonly message: string;
	  };

export interface SubagentHostPort {
	restore?(request: SubagentHostStartRequest): SubagentChildHandle | undefined;
	spawn(request: SubagentHostStartRequest): Promise<SubagentChildHandle>;
	onEvent?(listener: (event: SubagentHostEvent) => void): Unsubscribe;
	/** Optional child-to-main bridge used when this feature runs inside a leaf child. */
	sendToMain?(message: string): Promise<void>;
	shutdown?(): Promise<void>;
}

export interface SubagentsFeatureOptions {
	readonly parentCost?: () => number | undefined;
	readonly history?: PanelSource;
	readonly onChatEdit?: (alias: string, tool: string) => void;
	readonly interactive?: InteractiveSubagents;
	readonly readOnly?: boolean;
	/** View-only session guard: block subagent/panel mutations and panel sidecar writes. */
	readonly sessionReadOnly?: boolean | (() => boolean);
	/** Optional one-shot permission for a previously confirmed read-only Workflow reservation. */
	readonly runDispatch?: (input: {
		label: string;
		sessionId: string;
		generation: number;
		alias: string;
		role: string;
		task: string;
		taskMode?: string;
	}) => (status: string) => void;
	/** Explicit host-supplied agent directory (never defaults to real home). */
	readonly agentDir: string;
	/** Optional validated config override; otherwise `<agentDir>/subagents.json` is loaded strictly. */
	readonly config?: SubagentsConfig;
	/** Isolated child-process host/bridge; omitted means all dispatch/send fail closed. */
	readonly host?: SubagentHostPort;
	/** Override child-session registration gate (defaults to PI_SUBAGENT/PHYSGO_SUBAGENT_ROLE env). */
	readonly isChild?: boolean | (() => boolean);
	/** Trusted interactive TUI approval context for codex operations; omitted denies fail-closed. */
	readonly gateContext?: GateContextLike;
	/** Optional clock for deterministic record timestamps. */
	readonly now?: () => number;
}

export interface SubagentAgentInfo {
	readonly estimatedSessionCost?: number;
	readonly tools?: readonly string[];
	readonly reused?: boolean;
	readonly blind?: boolean;
	readonly alias: string;
	readonly taskId?: string;
	readonly role: RoleName;
	readonly label?: string;
	readonly taskMode: "artifact" | "evidence";
	readonly contextMode: "clean" | "brief" | "fork";
	readonly status: "running" | "idle" | "failed" | "offline";
	readonly route: { readonly provider: string; readonly model: string; readonly thinking: string };
	readonly createdAt: number;
	readonly dispatchPayloadTokens?: number;
	readonly summary?: string;
	readonly verdict?: string;
	readonly interrupted?: boolean;
	readonly suspended?: boolean;
	readonly stopped?: boolean;
	readonly runId?: string;
	readonly executionBatch?: number;
	readonly parentSessionId?: string;
	readonly branchLeafId?: string;
	readonly artifactPaths?: readonly string[];
	readonly resultVersion?: string;
}

// A live, panel-local reservation routes one clean dispatch to the Save Work
// collector. A model-supplied label alone must never silence notifications.
type SaveWorkDelivery = { report?: string; error?: string };
const saveWorkDeliveries = new WeakMap<AgentsPanel, Map<string, SaveWorkDelivery>>();
export function reserveSaveWorkResult(panel: AgentsPanel) {
	const active = saveWorkDeliveries.get(panel) ?? new Map<string, SaveWorkDelivery>();
	saveWorkDeliveries.set(panel, active);
	const label = "save-work-" + randomUUID();
	const delivery: SaveWorkDelivery = {};
	active.set(label, delivery);
	return { label, delivery, release: () => active.delete(label) };
}

interface ManagedSubagent {
	estimatedSessionCost?: number;
	tools?: readonly string[];
	blind?: boolean;
	reused?: boolean;
	readonly originalTask: string;
	readonly alias: string;
	readonly taskId: string;
	readonly role: SubagentDispatchRole;
	readonly label?: string;
	readonly taskMode: "artifact" | "evidence";
	readonly contextMode: "clean" | "brief" | "fork";
	readonly route: { readonly provider: string; readonly model: string; readonly thinking: string };
	readonly createdAt: number;
	readonly dispatchPayloadTokens?: number;
	readonly parentSessionId: string;
	branchLeafId?: string;
	artifactPaths?: readonly string[];
	executionBatch: number;
	status: SubagentHostStatus;
	summary?: string;
	fullSummary?: string;
	lastPanelSummary?: string;
	lastNotifiedStatus?: SubagentHostStatus;
	runId: string;
	interrupted?: boolean;
	verdict?: string;
	stopped?: boolean;
	stopPromise?: Promise<void>;
	handle?: SubagentChildHandle;
	runStatus?: (status: string) => void;
}

const UNAVAILABLE_HOST: SubagentHostPort = {
	async spawn() {
		throw new Error("subagent child host is unavailable (fail-closed)");
	},
};

function resolveSubagentChild(options: SubagentsFeatureOptions): boolean {
	const override = options.isChild;
	if (typeof override === "function") return override();
	if (typeof override === "boolean") return override;
	return process.env.PI_SUBAGENT === "1" || process.env.PHYSGO_SUBAGENT_ROLE !== undefined;
}

function errorResult(code: string, message: string, details: Record<string, unknown> = {}): ToolResult {
	return {
		isError: true,
		content: [{ type: "text", text: `Error: ${code}: ${message}` }],
		details: { error: { code, message }, ...details },
	};
}

function successResult(payload: Record<string, unknown>): ToolResult {
	return {
		content: [{ type: "text", text: JSON.stringify(payload) }],
		details: payload,
	};
}

function clampText(value: string, max: number): string {
	if (value.length <= max) return value;
	if (max <= 1) return value.slice(0, Math.max(0, max));
	return `${value.slice(0, max - 1)}…`;
}

function safeErrorMessage(error: unknown): string {
	return clampText(error instanceof Error ? error.message : String(error), 300);
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
	if (!value || typeof value !== "object" || seen.has(value as object)) return value;
	seen.add(value as object);
	for (const key of Object.keys(value as Record<string, unknown>)) {
		deepFreeze((value as Record<string, unknown>)[key], seen);
	}
	return Object.freeze(value);
}

function cloneOutcome(raw: unknown): Readonly<Record<string, unknown>> | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	try {
		return deepFreeze(structuredClone(raw) as Record<string, unknown>);
	} catch {
		return undefined;
	}
}

const ARTIFACT_OUTCOME_KEYS = [
	"filesVerified",
	"files_verified",
	"artifactPaths",
	"artifact_paths",
	"files_written",
	"files",
	"artifacts",
] as const;
const SENSITIVE_ARTIFACT_SEGMENTS = new Set([
	"auth.json",
	"credentials",
	"credentials.json",
	"secrets",
	"secret",
	"id_rsa",
	"id_ed25519",
]);

function isWithinDirectory(parent: string, child: string): boolean {
	const rel = path.relative(path.resolve(parent), path.resolve(child));
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function sanitizeArtifactPath(raw: unknown, workspace: string | undefined, agentDir: string): string | undefined {
	if (typeof raw !== "string") return;
	const value = raw.trim();
	if (!value || value.length > 240) return;
	if (/[\u0000-\u001f\u007f-\u009f]/u.test(value)) return;
	if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return;
	let candidate = value;
	if (path.isAbsolute(candidate) || /^[A-Za-z]:[\\/]/.test(candidate)) {
		if (!workspace || !path.isAbsolute(candidate)) return;
		const resolved = path.resolve(candidate);
		if (agentDir && isWithinDirectory(agentDir, resolved)) return;
		const root = path.resolve(workspace);
		const rel = path.relative(root, resolved);
		if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return;
		candidate = rel;
	} else if (agentDir && workspace && isWithinDirectory(agentDir, path.resolve(workspace, candidate))) {
		return;
	}
	const parts = candidate
		.replace(/\\/g, "/")
		.split("/")
		.filter((part) => part !== "" && part !== ".");
	if (!parts.length || parts.length > 64) return;
	const safe: string[] = [];
	for (const part of parts) {
		const lower = part.toLowerCase();
		if (part === "." || part === ".." || part.startsWith(".") || SENSITIVE_ARTIFACT_SEGMENTS.has(lower)) return;
		if (/^(?:secrets?|credentials?|auth)(?:\.|$)/i.test(part)) return;
		if (/^id_(?:rsa|ed25519)(?:\.|$)/i.test(part)) return;
		safe.push(part);
	}
	const relative = safe.join("/");
	return relative && relative.length <= 240 ? relative : undefined;
}

function collectArtifactPathStrings(value: Record<string, unknown>, out: unknown[]): void {
	for (const key of ARTIFACT_OUTCOME_KEYS) {
		const list = value[key];
		if (!Array.isArray(list)) continue;
		for (const item of list) {
			if (typeof item === "string") out.push(item);
			else if (item && typeof item === "object" && !Array.isArray(item)) {
				const record = item as Record<string, unknown>;
				for (const field of ["path", "file", "artifactPath", "filename"]) {
					if (typeof record[field] === "string") out.push(record[field]);
				}
			}
		}
	}
}

function extractArtifactPaths(
	outcome: Readonly<Record<string, unknown>> | undefined,
	workspace: string | undefined,
	agentDir: string,
): string[] | undefined {
	if (!outcome) return;
	const candidates: unknown[] = [];
	collectArtifactPathStrings(outcome, candidates);
	for (const key of ["acceptance", "result", "childResult"]) {
		const nested = outcome[key];
		if (nested && typeof nested === "object" && !Array.isArray(nested)) {
			collectArtifactPathStrings(nested as Record<string, unknown>, candidates);
		}
	}
	const seen = new Set<string>();
	const paths: string[] = [];
	for (const raw of candidates) {
		const safe = sanitizeArtifactPath(raw, workspace, agentDir);
		if (!safe || seen.has(safe)) continue;
		seen.add(safe);
		paths.push(safe);
		if (paths.length >= 32) break;
	}
	return paths.length ? paths : undefined;
}

function resultVersion(record: Pick<ManagedSubagent, "alias" | "executionBatch" | "runId">): string {
	return `${record.alias}:${record.executionBatch}:${record.runId}`;
}

function hasOnlyKeys(value: unknown, allowed: ReadonlySet<string>): boolean {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	return Object.keys(value as Record<string, unknown>).every((key) => allowed.has(key));
}

const SUBAGENT_INPUT_KEYS = new Set([
	"role",
	"task",
	"task_mode",
	"context_mode",
	"context",
	"label",
	"model",
	"reasoning_effort",
	"new_agent_reason",
	"blind",
	"reuse",
]);
const SEND_MESSAGE_INPUT_KEYS = new Set(["to", "message", "mode"]);
const LIST_AGENTS_INPUT_KEYS = new Set(["role", "status", "cursor", "limit", "aliases", "waitFor", "timeout", "full"]);

function resolveCodexSelection(
	config: SubagentsConfig,
	modelValue: unknown,
	effortValue: unknown,
): { route?: { provider: "openai"; model: string; thinking: CodexEffort }; error?: string } {
	const defaultModel = config.roles.codex.defaultModel;
	const defaultThinking = config.roles.codex.defaultThinking;
	if (modelValue !== undefined && (typeof modelValue !== "string" || modelValue.trim().length === 0)) {
		return { error: "model must be a non-empty string" };
	}
	const model = typeof modelValue === "string" ? modelValue.trim() : defaultModel;
	const allowed = config.roles.codex.allowed[model];
	if (!allowed || allowed.length === 0) {
		return { error: `model "${model}" is not allowed for codex` };
	}
	if (effortValue !== undefined && typeof effortValue !== "string") {
		return { error: "reasoning_effort must be a string" };
	}
	const requested = typeof effortValue === "string" ? effortValue : undefined;
	const effort =
		requested ?? (model === defaultModel && allowed.includes(defaultThinking) ? defaultThinking : allowed[0]);
	if (!effort || !allowed.includes(effort as CodexEffort)) {
		return {
			error: `reasoning_effort "${requested ?? effort}" is not allowed for codex model "${model}"`,
		};
	}
	return { route: { provider: "openai", model, thinking: effort as CodexEffort } };
}

export interface SubagentsFeature extends Feature {
	readonly panel?: AgentsPanel;
	readonly config: SubagentsConfig;
	list(): readonly SubagentAgentInfo[];
}

export function createSubagentsFeature(options: SubagentsFeatureOptions): SubagentsFeature {
	if (typeof options.agentDir !== "string" || options.agentDir.trim().length === 0) {
		throw new Error("subagents agentDir is required");
	}
	let config: SubagentsConfig;
	if (options.config !== undefined) {
		const checked = validateConfigObject(options.config);
		if (checked.error || !checked.config) {
			throw new Error(`invalid subagents config: ${checked.error ?? "unknown error"}`);
		}
		config = checked.config;
	} else {
		const loaded = loadConfig(options.agentDir);
		if (loaded.error || !loaded.config) {
			throw new Error(`invalid subagents config: ${loaded.error ?? "unknown error"}`);
		}
		config = loaded.config;
	}
	const host = options.host ?? UNAVAILABLE_HOST;
	const now = options.now ?? Date.now;
	const agents = new Map<string, ManagedSubagent>();
	const counters = new Map<SubagentDispatchRole, number>();
	let eventUnsubscribe: Unsubscribe | undefined;
	let featureContext: FeatureContext | undefined;
	let registeredGeneration: number | undefined;
	let disposed = false;

	function currentSessionIdentity(): { id: string; generation: number } | undefined {
		if (!featureContext) return undefined;
		try {
			return { id: featureContext.session.id, generation: featureContext.session.generation };
		} catch {
			return undefined;
		}
	}

	function currentBranchLeafId(): string | undefined {
		try {
			const branch = featureContext?.session.getBranch();
			if (!branch || branch.length === 0) return undefined;
			const last = branch[branch.length - 1];
			const id = last && typeof last === "object" ? (last as { id?: unknown }).id : undefined;
			return typeof id === "string" && id.length > 0 && id.length <= 240 ? id : undefined;
		} catch {
			return undefined;
		}
	}

	function visibleBranchLeafId(record: ManagedSubagent): string | undefined {
		const current = currentBranchLeafId();
		return record.branchLeafId !== undefined && current === record.branchLeafId ? record.branchLeafId : undefined;
	}

	function agentReceipt(record: ManagedSubagent): {
		readonly taskId: string;
		readonly runId: string;
		readonly executionBatch: number;
		readonly parentSessionId: string;
		readonly branchLeafId?: string;
		readonly artifactPaths?: readonly string[];
		readonly resultVersion: string;
	} {
		const branchLeafId = visibleBranchLeafId(record);
		return {
			taskId: record.taskId,
			runId: record.runId,
			executionBatch: record.executionBatch,
			parentSessionId: record.parentSessionId,
			...(branchLeafId === undefined ? {} : { branchLeafId }),
			...(record.artifactPaths === undefined ? {} : { artifactPaths: record.artifactPaths }),
			resultVersion: resultVersion(record),
		};
	}

	function checkUsable(signal?: AbortSignal): ToolResult | undefined {
		if (disposed || !featureContext) return errorResult("SUBAGENTS_DISPOSED", "subagents feature is disposed");
		if (signal?.aborted) return errorResult("SUBAGENT_ABORTED", "tool call was aborted");
		try {
			const identity = { id: featureContext.session.id, generation: featureContext.session.generation };
			if (registeredGeneration !== undefined && identity.generation !== registeredGeneration) {
				return errorResult("SUBAGENTS_SESSION_CHANGED", "session generation changed during subagent operation");
			}
			return undefined;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (/SESSION_CHANGED|generation changed/i.test(message)) {
				return errorResult("SUBAGENTS_SESSION_CHANGED", "session generation changed during subagent operation");
			}
			return errorResult("SUBAGENTS_DISPOSED", "feature context is inactive");
		}
	}

	function sessionIsReadOnly(): boolean {
		try {
			return (
				(typeof options.sessionReadOnly === "function" ? options.sessionReadOnly() : options.sessionReadOnly) ===
				true
			);
		} catch {
			return true;
		}
	}

	function runningCount(): number {
		const agentRuns = [...agents.values()].filter((record) => record.status === "running").length;
		const discussionRuns =
			commands?.panel.discussion().threads.filter((thread) => thread.status === "running").length ?? 0;
		return agentRuns + discussionRuns;
	}

	function nextAlias(role: SubagentDispatchRole): string {
		let next = (counters.get(role) ?? 0) + 1;
		while (agents.has(`${role}-${next}`) || journal?.hidden.has(`${role}-${next}`)) next += 1;
		counters.set(role, next);
		return `${role}-${next}`;
	}

	function findIdle(
		role: SubagentDispatchRole,
		request: {
			readonly taskMode: "artifact" | "evidence";
			readonly contextMode: "clean" | "brief" | "fork";
			readonly route: { readonly provider: string; readonly model: string; readonly thinking: string };
			readonly label?: string;
		},
	): ManagedSubagent | undefined {
		for (const record of agents.values()) {
			if (record.blind || record.role !== role || record.status !== "idle" || !record.handle) continue;
			if (record.taskMode !== request.taskMode || record.contextMode !== request.contextMode) continue;
			if (record.label !== request.label) continue;
			if (
				record.route.provider !== request.route.provider ||
				record.route.model !== request.route.model ||
				record.route.thinking !== request.route.thinking
			) {
				continue;
			}
			return record;
		}
		return undefined;
	}

	function notify(content: string, details: Record<string, unknown>): void {
		const notifications = featureContext?.notifications;
		if (!notifications) return;
		try {
			const result = notifications.notify({ source: SUBAGENTS_NOTIFICATION_SOURCE, content, details });
			if (result && typeof (result as Promise<void>).catch === "function") {
				void (result as Promise<void>).catch(() => {});
			}
		} catch {
			// Notification/wake failures must not corrupt agent state.
		}
	}

	function snapshot(record: ManagedSubagent): SubagentAgentInfo {
		return {
			...panelSnapshot(record, false),
			...(record.estimatedSessionCost === undefined ? {} : { estimatedSessionCost: record.estimatedSessionCost }),
			...agentReceipt(record),
			...(record.tools ? { tools: record.tools } : {}),
			...(record.blind ? { blind: true } : {}),
			reused: record.reused === true,
		};
	}

	// Rendering does not need the branch-bound dispatch receipt. Resolving it projects
	// the whole parent transcript, once per agent on every key and layout pass.
	function panelSnapshot(record: ManagedSubagent, history = true): SubagentAgentInfo {
		const summary = record.summary ?? (history ? record.lastPanelSummary : undefined);
		return {
			alias: record.alias,
			role: record.role,
			...(record.label === undefined ? {} : { label: record.label }),
			taskMode: record.taskMode,
			contextMode: record.contextMode,
			status: record.status,
			route: { ...record.route },
			createdAt: record.createdAt,
			...(record.dispatchPayloadTokens === undefined ? {} : { dispatchPayloadTokens: record.dispatchPayloadTokens }),
			...(summary === undefined ? {} : { summary }),
			...(record.verdict ? { verdict: record.verdict } : {}),
			...(record.interrupted ? { interrupted: true } : {}),
			...(record.handle?.suspended ? { suspended: true } : {}),
			...(record.stopped ? { stopped: true } : {}),
		};
	}

	// Non-recursive and scoped to an active shell command. A file event may
	// come from a simultaneous human edit, so it can only request review.
	const watches = new Map<string, FSWatcher>();
	const reported = new Set<string>();
	function stopWatching(prefix: string) {
		for (const [key, watcher] of watches)
			if (key.startsWith(prefix)) {
				watcher.close();
				watches.delete(key);
			}
	}
	function observeWork(alias: string, tool: AgentToolObservation, record?: ManagedSubagent) {
		if (!options.onChatEdit || !featureContext || sessionIsReadOnly()) return;
		const chat = alias.startsWith("discuss-") && commands?.panel.threads().includes(alias);
		if (
			!chat &&
			(!record ||
				record.parentSessionId !== featureContext.session.id ||
				(record.label && commands && saveWorkDeliveries.get(commands.panel)?.has(record.label)))
		)
			return;
		const key = alias + ":" + tool.id + ":";
		const report = (reason: string) => {
			if (disposed || reported.has(key) || sessionIsReadOnly()) return;
			reported.add(key);
			if (reported.size > 512) reported.delete(reported.values().next().value!);
			options.onChatEdit?.(alias, reason);
		};
		if (tool.state === "running") reported.delete(key);
		else stopWatching(key);
		if (tool.name === "bash" && tool.state === "running" && !watches.has(key)) {
			try {
				const watcher = watch(featureContext.session.cwd, { persistent: false }, (_, name) => {
					if (!watches.has(key) || !name || name.startsWith(".") || name === "node_modules") return;
					stopWatching(key);
					report("bash-review");
				});
				watches.set(key, watcher);
				watcher.on("error", () => {
					stopWatching(key);
					report("bash-review");
				});
			} catch {
				report("bash-review");
			}
		} else if (tool.state === "ok" && (tool.name === "edit" || tool.name === "write")) {
			const detached =
				record?.branchLeafId && !featureContext.session.getBranch().some((e) => e.id === record.branchLeafId);
			report(detached ? "branch-review" : tool.name);
		}
	}
	const lastFailure = new Map<string, string>();
	const blindDirectories = new Set<string>();
	const warnedFailure = new Set<string>();
	function handleEvent(event: unknown): void {
		if (disposed) return;
		if (!event || typeof event !== "object" || Array.isArray(event)) return;
		const raw = event as Record<string, unknown>;
		if (typeof raw.alias !== "string") return;
		const known = agents.get(raw.alias);
		// Stopping an agent is an irreversible terminal transition. Late tool,
		// message, status, summary or outcome events belong to a closed target.
		if (known?.stopped) return;
		if (raw.type === "status" && raw.status !== "running") stopWatching(raw.alias + ":");
		if (raw.type === "usage" || raw.type === "tool" || raw.type === "thinking" || raw.type === "assistant_progress") {
			if (raw.type === "tool") {
				const { tool } = event as Extract<SubagentHostEvent, { type: "tool" }>;
				if (tool) observeWork(raw.alias, tool, known);
				if (known && tool?.state === "error") {
					const version = resultVersion(known);
					if (lastFailure.get(known.alias) === tool.name && !warnedFailure.has(version)) {
						warnedFailure.add(version);
						notify(
							"Repeated " +
								tool.name +
								" errors by " +
								known.alias +
								". Inspect progress before retrying. Run still active.",
							{ alias: known.alias, reason: "diagnostic", wake: false },
						);
					}
					lastFailure.set(known.alias, tool.name);
				} else if (tool?.state === "ok") lastFailure.delete(raw.alias);
			}
			commands?.event(event as SubagentHostEvent);
			return;
		}
		if (commands?.event(event as SubagentHostEvent)) {
			if (
				!commands.panel.isFocused() &&
				(raw.type === "message" || (raw.status !== "running" && typeof raw.summary === "string"))
			)
				notify(
					`${chatLabel(raw.alias)} · ${raw.type === "message" ? "message" : String(raw.status)} · /chat ${raw.alias.slice(8)}`,
					{
						alias: raw.alias,
						role: "discuss",
					},
				);
			return;
		}
		const record = agents.get(raw.alias);
		if (!record) return;
		const delivery =
			commands && record.label && record.role === "worker"
				? saveWorkDeliveries.get(commands.panel)?.get(record.label)
				: undefined;
		if (raw.type === "message") {
			if (typeof raw.message !== "string" || raw.message.trim().length === 0) return;
			const text = clampText(raw.message, 4_000);
			commands?.record(record.alias, `${record.alias} · ${text}`, "assistant");
			if (delivery) return;
			notify(`Message from ${record.alias}: ${text}`, {
				...agentReceipt(record),
				alias: record.alias,
				role: record.role,
				type: "message",
				message: text,
			});
			return;
		}
		if (raw.type !== "status") return;
		if (typeof raw.cost === "number" && Number.isFinite(raw.cost) && raw.cost >= 0)
			record.estimatedSessionCost = raw.cost;
		if (Array.isArray(raw.tools) && raw.tools.every((t) => typeof t === "string")) record.tools = raw.tools;
		const allowed: readonly string[] = ["running", "idle", "failed", "offline"];
		if (typeof raw.status !== "string" || !allowed.includes(raw.status)) return;
		const status = raw.status as SubagentHostStatus;
		const summary = typeof raw.summary === "string" ? clampText(raw.summary, 4_000) : undefined;
		if (status === "offline" && record.handle?.suspended) {
			record.status = "offline";
			return;
		}
		if (record.runStatus && record.lastNotifiedStatus !== undefined) return;
		if (status !== "running" && record.lastNotifiedStatus === status) return;
		if (status === "running" && record.status !== "running") {
			record.runId = randomUUID();
			record.executionBatch += 1;
			// The panel retains the previous completion as history. Never
			// return that history as the new version's tool result.
			record.lastPanelSummary = record.summary ?? record.lastPanelSummary;
			record.summary = undefined;
			record.fullSummary = undefined;
			record.branchLeafId = currentBranchLeafId();
			record.artifactPaths = undefined;
		}
		record.interrupted = raw.terminal === "aborted";
		record.status = status;
		const outcome = cloneOutcome(raw.outcome);
		if (outcome !== undefined) {
			record.artifactPaths = extractArtifactPaths(outcome, featureContext?.session.cwd, options.agentDir);
		}
		const hostStatus = outcome?.hostStatus;
		const verdict = outcome?.verdict;
		const valid = raw.terminal === "completed" && hostStatus === "completed" && verdict === "pass";
		record.runStatus?.(status === "idle" && !valid ? "failed" : status);
		record.verdict =
			typeof verdict === "string" && ["pass", "needs_revision", "warning", "unverified"].includes(verdict)
				? verdict
				: undefined;
		if (summary !== undefined) {
			record.summary = summary;
			record.fullSummary =
				typeof raw.summary === "string" && raw.summary.length > 4000 ? clampText(raw.summary, 16000) : undefined;
		}
		if (status === "running") {
			record.lastNotifiedStatus = undefined;
			return;
		}
		record.lastNotifiedStatus = status;
		commands?.record(
			record.alias,
			summary ? `${status} · ${typeof raw.summary === "string" ? clampText(raw.summary, 16000) : summary}` : status,
			(status === "idle" || status === "failed") && summary ? "assistant" : undefined,
			undefined,
			status === "idle" && raw.terminal === "completed" && summary && typeof raw.discussionText === "string"
				? clampText(raw.discussionText, DISCUSSION_DISPLAY_LIMIT)
				: undefined,
		);
		if (delivery) {
			const report = typeof raw.summary === "string" ? raw.summary.trim() : "";
			if (status !== "idle" || raw.terminal !== "completed") delivery.error = summary || "Worker did not complete";
			else if (!report || report === "completed") delivery.error = "Worker returned no report";
			else if (
				report.length > DISCUSSION_DISPLAY_LIMIT ||
				report.endsWith("…[truncated]") ||
				(report.length === 16000 && report.endsWith("…"))
			)
				delivery.error = "Worker report truncated; retry with a smaller range";
			else {
				delivery.report = report;
				if (record.verdict && record.verdict !== "pass")
					delivery.error = "Worker report needs review: " + record.verdict;
			}
			return;
		}
		const preview =
			(status === "idle" || status === "failed") && typeof raw.summary === "string"
				? extractReturnEnvelope(clampText(raw.summary, 16000))
				: undefined;
		const checked =
			record.verdict &&
			typeof hostStatus === "string" &&
			["completed", "completed_with_warnings", "failed", "aborted"].includes(hostStatus);
		const title =
			typeof preview?.envelope?.summary === "string"
				? preview.envelope.summary.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim()
				: "";
		const label =
			record.verdict === "needs_revision" || !title
				? typeof outcome?.summary === "string"
					? outcome.summary
					: title
				: title;
		// Use one excerpt including evidence, never both a label and its JSON copy. Treat as
		// untrusted data. Only display code may collapse the structured return.
		const excerpt =
			summary && label && !summary.includes(label) && record.verdict === "needs_revision"
				? label + "\n" + summary
				: summary || label;
		const message = checked
			? `[subagent-result ${record.alias} · verdict=${record.verdict}${hostStatus === "completed" ? "" : ` · hostStatus=${hostStatus}`}]\n${clampText(excerpt, 1200)}`.trim()
			: `Subagent ${record.alias} ${status}${summary ? `: ${summary}` : ""}`;
		if (
			raw.terminal === "aborted" ||
			(record.branchLeafId && !featureContext?.session.getBranch().some((entry) => entry.id === record.branchLeafId))
		)
			return;
		notify(message, {
			...agentReceipt(record),
			...(record.branchLeafId ? { sourceLeafId: record.branchLeafId } : {}),
			wake: false,
			...(waiting.has(resultVersion(record)) ? { waited: true } : {}),
			...(status === "failed"
				? { terminal: "failed" }
				: status === "idle" && raw.terminal === "completed"
					? { terminal: "completed" }
					: {}),
			alias: record.alias,
			role: record.role,
			status,
			...(summary === undefined ? {} : { summary }),
			...(outcome === undefined ? {} : { outcome }),
		});
	}

	async function dispatch(params: unknown, executionSignal: AbortSignal | undefined): Promise<ToolResult> {
		const initial = checkUsable(executionSignal);
		if (initial) return initial;
		if (sessionIsReadOnly())
			return errorResult("SESSION_READ_ONLY", "This session is open read-only; subagent dispatch is disabled.");
		if (!hasOnlyKeys(params, SUBAGENT_INPUT_KEYS) || !Value.Check(subagentToolSchema, params)) {
			return errorResult("SUBAGENT_INVALID_PARAMS", "invalid subagent params (closed schema)");
		}
		const input = params as {
			role: SubagentDispatchRole;
			task: string;
			task_mode: "artifact" | "evidence";
			context_mode: "clean" | "brief" | "fork";
			context?: string;
			label?: string;
			model?: string;
			reasoning_effort?: string;
			new_agent_reason?: string;
			reuse?: boolean;
			blind?: SubagentHostStartRequest["blind"];
		};
		if (
			input.blind &&
			(input.context_mode !== "clean" ||
				input.reuse ||
				input.label ||
				input.context !== undefined ||
				options.readOnly ||
				input.role === "codex" ||
				!/^blind-[a-zA-Z0-9_-]+$/.test(input.blind.directory) ||
				input.blind.files.some((file) => !/^\w[\w.-]*$/.test(file) || /^AGENTS\.md$/i.test(file)))
		)
			return errorResult(
				"SUBAGENT_BLIND",
				"Use a fresh clean local agent, a blind-* directory and an explicit flat file list. No extra context or labels.",
			);
		if (input.blind && blindDirectories.has(input.blind.directory))
			return errorResult("SUBAGENT_BLIND", "Use a new material directory for each independent review.");
		if (options.readOnly && input.task_mode !== "evidence")
			return errorResult("SUBAGENT_READ_ONLY", "Explicit read-only subagents require task_mode=evidence.");
		if (input.task.trim().length === 0) {
			return errorResult("SUBAGENT_INVALID_TASK", "task must be a non-empty string");
		}
		if (input.label !== undefined && typeof input.label !== "string") {
			return errorResult("SUBAGENT_INVALID_LABEL", "label must be a string");
		}
		if (input.role !== "codex" && (input.model !== undefined || input.reasoning_effort !== undefined)) {
			return errorResult("SUBAGENT_MODEL_OVERRIDE", "model/reasoning_effort overrides are codex-only");
		}
		let route: RoleRouteConfig;
		if (input.role === "codex") {
			if (input.context_mode === "fork" && (input.model !== undefined || input.reasoning_effort !== undefined)) {
				return errorResult("SUBAGENT_CODEX_OVERRIDE", "codex model/effort overrides require clean|brief context");
			}
			const selected = resolveCodexSelection(config, input.model, input.reasoning_effort);
			if (selected.error || !selected.route) {
				return errorResult("SUBAGENT_CODEX_MODEL", clampText(selected.error ?? "invalid codex route", 300));
			}
			route = selected.route;
		} else {
			route = roleRoute(config, input.role);
		}
		if (options.interactive && !options.interactive.available(route)) {
			const target = clampText(`${route.provider}/${route.model}`, 200);
			const help =
				input.role === "codex" ? "Sign in with /login." : "Sign in with /login or select a route with /subagent.";
			return errorResult("SUBAGENT_ROUTE", `No authenticated model for ${input.role} (${target}). ${help}`);
		}
		const identity = currentSessionIdentity();
		if (!identity) return errorResult("SUBAGENTS_DISPOSED", "feature context is inactive");
		let payload: BuiltContextPayload;
		try {
			const branch =
				input.context_mode === "fork" && featureContext?.session
					? forkMessages(options.interactive, featureContext.session)
					: undefined;
			payload = buildContextPayload({
				mode: input.context_mode,
				task: input.task,
				...(input.context === undefined ? {} : { context: input.context }),
				...(branch === undefined ? {} : { messages: branch }),
			});
		} catch (error) {
			return errorResult("SUBAGENT_CONTEXT_ERROR", safeErrorMessage(error));
		}
		const forkInfo =
			input.context_mode === "fork"
				? {
						forkContext:
							"Completed parent turns, filtered text only. No images sent. For a user-authorized workspace image, ask a vision-capable worker to read its path.",
					}
				: {};
		const exceedsWindow = () => {
			const window = options.interactive?.contextWindow?.(route);
			return (
				window !== undefined &&
				window > 0 &&
				payload.dispatchPayloadTokens > Math.max(1, window - config.context.reserveTokens)
			);
		};
		if (exceedsWindow())
			return errorResult("CONTEXT_WINDOW_OVERFLOW", "Dispatch payload exceeds usable context window.");
		if (input.role === "codex" && payload.dispatchPayloadTokens > config.roles.codex.maxContextTokens) {
			return errorResult(
				"SUBAGENT_CODEX_PAYLOAD_LIMIT",
				`codex payload estimate ${payload.dispatchPayloadTokens} exceeds maxContextTokens ${config.roles.codex.maxContextTokens}`,
			);
		}
		if (runningCount() >= config.limits.maxRunning) {
			return errorResult(
				"SUBAGENT_LIMIT",
				`maxRunning limit (${config.limits.maxRunning}) reached; wait for an agent to become idle`,
			);
		}
		const planned = input.label?.startsWith("run-plan:") === true;
		const idle =
			!planned &&
			input.new_agent_reason === undefined &&
			!input.blind &&
			input.reuse !== false &&
			(input.context_mode !== "clean" || !!input.label || (input.reuse === true && input.role !== "reviewer"))
				? findIdle(input.role, {
						taskMode: input.task_mode,
						contextMode: input.context_mode,
						route,
						...(input.label === undefined ? {} : { label: input.label }),
					})
				: undefined;
		const alias = idle?.alias ?? nextAlias(input.role);
		if (input.role === "codex") {
			const descriptor = buildCodexGateDescriptor({
				kind: "dispatch",
				sessionId: identity.id,
				route: { provider: "openai", model: route.model, thinking: route.thinking },
				mode: input.task_mode,
				contextMode: input.context_mode,
				...(idle ? { targetAlias: alias } : {}),
				...(input.model === undefined ? {} : { model: input.model }),
				...(input.reasoning_effort === undefined ? {} : { reasoningEffort: input.reasoning_effort }),
				payloadHash: sha256Hex(payload.pack),
				taskChars: input.task.length,
				contextChars: input.context?.length ?? 0,
				dispatchPayloadTokens: payload.dispatchPayloadTokens,
				turnsSelected: payload.meta.turnsSelected,
			});
			const approval = await requestCodexApproval(descriptor, options.gateContext, {
				timeoutMs: 120_000,
				...(executionSignal === undefined ? {} : { signal: executionSignal }),
			});
			const postApproval = checkUsable(executionSignal);
			if (postApproval) return postApproval;
			if (!approval.approved) {
				return errorResult(
					"SUBAGENT_CODEX_APPROVAL_REQUIRED",
					clampText(approval.reason ?? "codex approval denied", 300),
				);
			}
			if (exceedsWindow() || payload.dispatchPayloadTokens > config.roles.codex.maxContextTokens)
				return errorResult("CONTEXT_WINDOW_OVERFLOW", "Updated context limits exclude this dispatch.");
			if (idle) {
				const current = agents.get(idle.alias);
				if (
					current !== idle ||
					idle.status !== "idle" ||
					!idle.handle ||
					idle.taskMode !== input.task_mode ||
					idle.contextMode !== input.context_mode ||
					idle.route.model !== route.model ||
					idle.route.thinking !== route.thinking ||
					idle.route.provider !== route.provider ||
					idle.label !== input.label
				) {
					return errorResult(
						"SUBAGENT_CODEX_APPROVAL_STALE",
						"codex target state changed while awaiting approval (fail-closed)",
					);
				}
			}
			if (runningCount() >= config.limits.maxRunning) {
				return errorResult(
					"SUBAGENT_LIMIT",
					`maxRunning limit (${config.limits.maxRunning}) reached while awaiting approval`,
				);
			}
			const consumed = consumeCodexApproval(approval.token, gateDescriptorHash(descriptor));
			if (!consumed.ok) {
				return errorResult("SUBAGENT_CODEX_APPROVAL_INVALID", consumed.error ?? "approval token rejected");
			}
			const afterConsume = checkUsable(executionSignal);
			if (afterConsume) return afterConsume;
		}
		if (idle) {
			const idleHandle = idle.handle;
			if (!idleHandle) {
				idle.status = "failed";
				return errorResult("SUBAGENT_NO_HANDLE", `subagent "${idle.alias}" has no active host handle`);
			}
			idle.reused = true;
			idle.runId = randomUUID();
			idle.executionBatch += 1;
			idle.branchLeafId = currentBranchLeafId();
			idle.artifactPaths = undefined;
			idle.interrupted = false;
			idle.verdict = undefined;
			idle.status = "running";
			idle.summary = undefined;
			idle.fullSummary = undefined;
			idle.lastPanelSummary = undefined;
			idle.lastNotifiedStatus = undefined;
			try {
				await idleHandle.send(payload.pack, "followup");
				commands?.record(idle.alias, `Task · ${input.task}`, "user");
			} catch (error) {
				idle.status = "failed";
				return errorResult("SUBAGENT_SEND_FAILED", safeErrorMessage(error), { alias: idle.alias });
			}
			const stale = checkUsable(executionSignal);
			if (stale) {
				if (!disposed) idle.status = "failed";
				return stale;
			}
			const current = agents.get(idle.alias);
			if (current !== idle || idle.handle !== idleHandle) {
				if (!disposed) idle.status = "failed";
				return errorResult("SUBAGENT_TARGET_STALE", "idle target changed during dispatch (fail-closed)");
			}
			return successResult({
				alias: idle.alias,
				role: idle.role,
				reused: true,
				status: idle.status,
				route: idle.route,
				taskMode: idle.taskMode,
				contextMode: idle.contextMode,
				dispatchPayloadTokens: payload.dispatchPayloadTokens,
				...forkInfo,
			});
		}
		if (agents.has(alias)) {
			return errorResult("SUBAGENT_ALIAS_CONFLICT", `alias "${alias}" is already registered`);
		}
		let runStatus: ((status: string) => void) | undefined;
		if (planned) {
			if (
				!options.runDispatch ||
				!input.label ||
				input.role === "codex" ||
				input.task_mode !== "evidence" ||
				input.context_mode !== "clean" ||
				input.context !== undefined
			)
				return errorResult("SUBAGENT_RUN_DENIED", "Use an approved clean dispatch.");
			try {
				runStatus = options.runDispatch({
					label: input.label,
					sessionId: identity.id,
					generation: identity.generation,
					alias,
					role: input.role,
					task: input.task,
					taskMode: input.task_mode,
				});
			} catch {
				return errorResult(
					"SUBAGENT_RUN_DENIED",
					"No current, matching run-plan reservation. Check status before proceeding.",
				);
			}
		}
		const record: ManagedSubagent = {
			originalTask: input.task,
			...(input.blind ? { blind: true } : {}),
			runId: randomUUID(),
			taskId: alias,
			executionBatch: 1,
			parentSessionId: identity.id,
			branchLeafId: currentBranchLeafId(),
			...(runStatus ? { runStatus } : {}),
			alias,
			role: input.role,
			...(input.label === undefined ? {} : { label: input.label }),
			taskMode: input.task_mode,
			contextMode: input.context_mode,
			route,
			createdAt: now(),
			dispatchPayloadTokens: payload.dispatchPayloadTokens,
			status: "running",
		};
		if (input.blind) blindDirectories.add(input.blind.directory);
		agents.set(alias, record);
		const prompt = {
			...(input.label === undefined ? {} : { label: input.label }),
			role: input.role,
			systemPrompt: rolePrompt(input.role),
			taskMode: input.task_mode,
			contextMode: input.context_mode,
		};
		commands?.record(
			alias,
			`Task · ${input.task}`,
			"user",
			`${workerPromptHeader(prompt, input.task.length)}\n\n${payload.pack}`,
		);
		commands?.changed();
		try {
			const handle = await host.spawn({
				...(journal && !runStatus && !input.blind ? { persistSession: true } : {}),
				...(input.blind ? { blind: input.blind } : {}),
				idleSuspendMinutes: config.limits.idleSuspendMinutes,
				alias,
				...prompt,
				task: input.task,
				payload,
				route,
				...(input.model === undefined ? {} : { model: input.model }),
				...(input.reasoning_effort === undefined ? {} : { reasoningEffort: input.reasoning_effort }),
				parentSessionId: identity.id,
				parentGeneration: identity.generation,
				...(executionSignal === undefined ? {} : { signal: executionSignal }),
			});
			const validHandle =
				!!handle &&
				typeof handle === "object" &&
				handle.alias === alias &&
				typeof handle.send === "function" &&
				(handle.stop === undefined || typeof handle.stop === "function");
			if (!validHandle) {
				if (handle && typeof handle.stop === "function") {
					await Promise.resolve(handle.stop()).catch(() => {});
				}
				record.status = "failed";
				record.runStatus?.("failed");
				return errorResult("SUBAGENT_HOST_INVALID_HANDLE", "child host returned an invalid handle");
			}
			const stale = checkUsable(executionSignal);
			if (stale) {
				if (typeof handle.stop === "function") {
					await Promise.resolve(handle.stop()).catch(() => {});
				}
				record.status = "failed";
				record.runStatus?.("failed");
				return stale;
			}
			record.handle = handle;
			return successResult({
				alias,
				role: record.role,
				reused: false,
				...(input.blind ? { blind: input.blind } : {}),
				status: record.status,
				route: record.route,
				taskMode: record.taskMode,
				contextMode: record.contextMode,
				dispatchPayloadTokens: payload.dispatchPayloadTokens,
				...forkInfo,
			});
		} catch (error) {
			record.status = "failed";
			record.runStatus?.("failed");
			const stale = checkUsable(executionSignal);
			if (stale) return stale;
			return errorResult("SUBAGENT_SPAWN_FAILED", safeErrorMessage(error), { alias });
		}
	}

	async function sendMessage(
		params: unknown,
		source: "main" | "child",
		executionSignal: AbortSignal | undefined,
	): Promise<ToolResult> {
		const initial = checkUsable(executionSignal);
		if (initial) return initial;
		if (!hasOnlyKeys(params, SEND_MESSAGE_INPUT_KEYS) || !Value.Check(sendMessageToolSchema, params)) {
			return errorResult("SUBAGENT_INVALID_PARAMS", "invalid send_message params (closed schema)");
		}
		const input = params as { to: string; message: string; mode?: SubagentSendMode };
		const mode = input.mode ?? "followup";
		if (source === "child") {
			if (input.to !== "main" || mode !== "inject") {
				return errorResult("SUBAGENT_CHILD_BRIDGE", 'leaf agents may only send mode="inject" to "main"');
			}
			if (input.message.trim().length === 0) {
				return errorResult("SUBAGENT_EMPTY_MESSAGE", "message must be non-empty for inject");
			}
			if (!host.sendToMain) {
				return errorResult("SUBAGENT_BRIDGE_UNAVAILABLE", "child-to-main bridge is unavailable (fail-closed)");
			}
			try {
				await host.sendToMain(input.message);
			} catch (error) {
				return errorResult("SUBAGENT_SEND_FAILED", safeErrorMessage(error));
			}
			const stale = checkUsable(executionSignal);
			if (stale) return stale;
			return successResult({ to: "main", delivered: true });
		}
		if (input.to === "main") {
			return errorResult("SUBAGENT_INVALID_TARGET", 'main cannot send_message to "main"');
		}
		if (mode !== "interrupt" && input.message.trim().length === 0) {
			return errorResult("SUBAGENT_EMPTY_MESSAGE", "message must be non-empty unless mode=interrupt");
		}
		const record = agents.get(input.to);
		if (
			!record ||
			record.stopped ||
			(record.status === "offline" && !(mode === "followup" && record.handle?.suspended)) ||
			record.status === "failed"
		) {
			return errorResult("SUBAGENT_UNKNOWN_TARGET", `no active subagent named "${input.to}"`);
		}
		if (record.runStatus && mode !== "interrupt")
			return errorResult("SUBAGENT_RUN_DENIED", "Run-plan tasks are immutable. Reserve a new task.");
		if (record.blind && mode !== "interrupt")
			return errorResult("SUBAGENT_BLIND", "Blind runs are single-use. Start another fresh verification.");
		const handle = record.handle;
		if (!handle) {
			return errorResult("SUBAGENT_NO_HANDLE", `subagent "${record.alias}" has no active host handle`);
		}
		if (mode === "followup" && record.status !== "running" && runningCount() >= config.limits.maxRunning) {
			return errorResult(
				"SUBAGENT_LIMIT",
				`maxRunning limit (${config.limits.maxRunning}) reached; cannot start a new run on "${record.alias}"`,
			);
		}
		if (record.role === "codex") {
			const identity = currentSessionIdentity();
			if (!identity) return errorResult("SUBAGENTS_DISPOSED", "feature context is inactive");
			const approvedStatus = record.status;
			const approvedRoute = { ...record.route };
			const descriptor = buildCodexGateDescriptor({
				kind: "send_message",
				sessionId: identity.id,
				targetAlias: record.alias,
				route: { provider: "openai", model: approvedRoute.model, thinking: approvedRoute.thinking },
				mode,
				payloadHash: sha256Hex(input.message),
				messageChars: input.message.length,
				inboxHash: sha256Hex(input.message),
			});
			const approval = await requestCodexApproval(descriptor, options.gateContext, {
				timeoutMs: 120_000,
				...(executionSignal === undefined ? {} : { signal: executionSignal }),
			});
			const postApproval = checkUsable(executionSignal);
			if (postApproval) return postApproval;
			if (!approval.approved) {
				return errorResult(
					"SUBAGENT_CODEX_APPROVAL_REQUIRED",
					clampText(approval.reason ?? "codex approval denied", 300),
				);
			}
			if (
				agents.get(record.alias) !== record ||
				record.handle !== handle ||
				record.status !== approvedStatus ||
				record.route.provider !== approvedRoute.provider ||
				record.route.model !== approvedRoute.model ||
				record.route.thinking !== approvedRoute.thinking
			) {
				return errorResult(
					"SUBAGENT_CODEX_APPROVAL_STALE",
					"codex target state changed while awaiting approval (fail-closed)",
				);
			}
			if (mode === "followup" && record.status !== "running" && runningCount() >= config.limits.maxRunning) {
				return errorResult(
					"SUBAGENT_LIMIT",
					`maxRunning limit (${config.limits.maxRunning}) reached while awaiting approval`,
				);
			}
			const consumed = consumeCodexApproval(approval.token, gateDescriptorHash(descriptor));
			if (!consumed.ok) {
				return errorResult("SUBAGENT_CODEX_APPROVAL_INVALID", consumed.error ?? "approval token rejected");
			}
			const afterConsume = checkUsable(executionSignal);
			if (afterConsume) return afterConsume;
		}
		const startsNewRun = mode === "followup" && record.status !== "running";
		if (startsNewRun) {
			record.runId = randomUUID();
			record.executionBatch += 1;
			record.summary = undefined;
			record.fullSummary = undefined;
			record.branchLeafId = currentBranchLeafId();
			record.artifactPaths = undefined;
			record.interrupted = false;
			record.verdict = undefined;
			record.status = "running";
			record.lastPanelSummary = undefined;
			record.lastNotifiedStatus = undefined;
		}
		try {
			await handle.send(input.message, mode);
			commands?.record(
				record.alias,
				mode === "interrupt" ? "Interrupt requested" : `Main · ${input.message}`,
				mode === "interrupt" ? undefined : "user",
			);
		} catch (error) {
			if (startsNewRun) record.status = "failed";
			return errorResult("SUBAGENT_SEND_FAILED", safeErrorMessage(error), { alias: record.alias });
		}
		const stale = checkUsable(executionSignal);
		if (stale) {
			if (!disposed && startsNewRun) record.status = "failed";
			return stale;
		}
		return successResult({ to: record.alias, mode, delivered: true, status: record.status });
	}

	const changes = new Set<() => void>();
	const waiting = new Map<string, number>();
	// Worker snapshots are cumulative per alias. Duplicate frames and followups
	// replace that alias's last observation; they must never be added twice.
	function estimatedCosts() {
		const main = options.parentCost?.();
		if (main === undefined) return {};
		let children = 0;
		const pending: string[] = [];
		for (const record of agents.values()) {
			children += record.estimatedSessionCost ?? 0;
			if (record.status === "running" || record.estimatedSessionCost === undefined) pending.push(record.alias);
		}
		return { estimatedCosts: { main, children, total: main + children, pending } };
	}
	function changed() {
		for (const check of changes) check();
	}
	async function listAgents(params: unknown, executionSignal: AbortSignal | undefined): Promise<ToolResult> {
		const initial = checkUsable(executionSignal);
		if (initial) return initial;
		if (!hasOnlyKeys(params, LIST_AGENTS_INPUT_KEYS) || !Value.Check(listAgentsToolSchema, params)) {
			return errorResult("SUBAGENT_INVALID_PARAMS", "invalid list_agents params (closed schema)");
		}
		const visible = (record: ManagedSubagent) =>
			!record.branchLeafId || featureContext?.session.getBranch().some((e) => e.id === record.branchLeafId);
		const group = params as { aliases?: string[]; waitFor?: "any" | "all"; timeout?: number; full?: boolean };
		const resultOf = (r: ManagedSubagent) =>
			group.full && r.fullSummary ? { ...snapshot(r), summary: r.fullSummary } : snapshot(r);
		if (group.aliases || group.waitFor || group.timeout !== undefined) {
			if (
				!group.aliases ||
				Object.keys(params as object).some((k) => !["aliases", "waitFor", "timeout", "full"].includes(k))
			)
				return errorResult("SUBAGENT_INVALID_PARAMS", "Use aliases with optional waitFor, timeout or full.");
			const members: ManagedSubagent[] = [];
			for (const alias of new Set(group.aliases)) {
				const agent = agents.get(alias);
				if (!agent || !visible(agent)) return errorResult("SUBAGENT_UNKNOWN", "No such agent on this branch.");
				members.push(agent);
			}
			let clean: (() => void) | undefined;
			const versions = members.map(resultVersion);
			for (const v of versions) waiting.set(v, 1 + (waiting.get(v) ?? 0));
			try {
				return await new Promise<ToolResult>((resolve) => {
					let timedOut = false;
					const check = () => {
						const stale = checkUsable(executionSignal);
						if (stale) return resolve(stale);
						if (
							members.some(
								(r, i) => !visible(r) || resultVersion(r) !== versions[i] || agents.get(r.alias) !== r,
							)
						)
							return resolve(errorResult("SUBAGENT_CHANGED", "Run changed while waiting."));
						const blocked = members.some(
							(r) => r.status === "failed" || r.status === "offline" || r.interrupted || r.stopped,
						);
						const ready =
							members.filter((r) => r.status === "idle").length >=
							(group.waitFor === "any" ? 1 : members.length);
						if (!blocked && !ready && !timedOut) return;
						resolve(
							successResult({
								reason: blocked ? "blocked" : ready ? "ready" : "timeout",
								pending: members.filter((r) => r.status === "running").map((r) => r.alias),
								agents: members.map(resultOf),
								...estimatedCosts(),
							}),
						);
					};
					const timer =
						group.timeout === undefined
							? undefined
							: setTimeout(
									() => {
										timedOut = true;
										check();
									},
									Math.ceil(group.timeout * 1000),
								);
					const cleanup = () => {
						clearTimeout(timer);
						changes.delete(check);
						executionSignal?.removeEventListener("abort", check);
					};
					clean = cleanup;
					changes.add(check);
					executionSignal?.addEventListener("abort", check, { once: true });
					check();
				});
			} finally {
				clean?.();
				for (const v of versions) {
					const n = waiting.get(v)! - 1;
					if (n) waiting.set(v, n);
					else waiting.delete(v);
				}
			}
		}
		const input = params as { role?: RoleName; status?: SubagentHostStatus; cursor?: string; limit?: number };
		const records = [...agents.values()].filter(visible);
		let start = 0;
		if (input.cursor !== undefined) {
			const index = records.findIndex((record) => record.alias === input.cursor);
			if (index === -1) return errorResult("SUBAGENT_INVALID_CURSOR", "unknown cursor alias");
			start = index + 1;
		}
		const filtered = records
			.slice(start)
			.filter(
				(record) =>
					(input.role === undefined || record.role === input.role) &&
					(input.status === undefined || record.status === input.status),
			);
		const limit = input.limit ?? 20;
		const page = filtered.slice(0, limit);
		const nextCursor = filtered.length > page.length && page.length > 0 ? page[page.length - 1]?.alias : undefined;
		return successResult({
			agents: page.map(resultOf),
			...estimatedCosts(),
			...(nextCursor === undefined ? {} : { nextCursor }),
		});
	}

	function createMainTool(
		name: string,
		label: string,
		description: string,
		parameters: unknown,
		handler: (input: unknown, signal?: AbortSignal) => Promise<ToolResult> | ToolResult,
	): ToolRegistration {
		return {
			name,
			label,
			description,
			...(name === "subagent" ? subagentPrompt : {}),
			...(name === "send_message"
				? {
						promptSnippet: resolveSubagentChild(options)
							? "Send an update to Main only."
							: "Follow up, inject a message or interrupt an agent.",
					}
				: {}),
			...(name === "list_agents" ? { promptSnippet: "List agents, status and results." } : {}),
			...(name === "subagent" && options.readOnly
				? { promptSnippet: `Read-only agents. Use task_mode=evidence. ${subagentPrompt.promptSnippet}` }
				: {}),
			parameters: parameters as Record<string, unknown>,
			executionMode: "sequential",
			async execute(executionContext, input) {
				try {
					return await handler(input, executionContext.signal);
				} finally {
					commands?.changed();
				}
			},
		};
	}

	async function stopAgent(alias: string): Promise<void> {
		const rec = agents.get(alias);
		if (rec?.stopPromise) return rec.stopPromise;
		const handle = rec?.handle;
		const stop = handle?.stop;
		if (!rec || !handle || !stop) throw Error(`No active agent named ${alias}`);
		const boundStop = stop.bind(handle);
		const promise = (async () => {
			try {
				await boundStop();
			} catch (error) {
				rec.status = "failed";
				rec.runStatus?.("failed");
				throw error;
			}
			stopWatching(alias + ":");
			rec.stopped = true;
			rec.status = "offline";
			rec.handle = undefined;
			rec.runStatus?.("offline");
		})();
		rec.stopPromise = promise;
		const clear = () => {
			if (rec.stopPromise === promise) rec.stopPromise = undefined;
			changed();
		};
		promise.then(clear, clear);
		return promise;
	}

	let journal: ReturnType<typeof panelJournal> | undefined;
	let warned = false;
	const commands =
		options.interactive && !resolveSubagentChild(options)
			? createAgentCommands({
					config,
					agentDir: options.agentDir,
					host,
					interactive: options.interactive,
					persistSession: () => !!journal,
					readOnly: sessionIsReadOnly,
					persist(alias, activity, thread) {
						if (!journal || disposed || sessionIsReadOnly()) return;
						try {
							if (!activity) {
								journal.write(alias);
								return;
							}
							const agent = agents.get(alias);
							if (agent)
								journal.write(alias, {
									alias,
									activity,
									task: agent.originalTask,
									role: agent.role,
									taskMode: agent.taskMode,
									contextMode: agent.contextMode,
									route: agent.route as RoleRouteConfig,
									label: agent.label,
									createdAt: agent.createdAt,
									...agentReceipt(agent),
									...(agent.stopped ? { stopped: true } : {}),
									resumable:
										!agent.runStatus &&
										!agent.interrupted &&
										(agent.status === "idle" || !!agent.handle?.suspended),
								});
							else if (thread?.task && thread.route)
								journal.write(alias, {
									alias,
									activity,
									task: thread.task,
									role: "discuss",
									taskMode: "evidence",
									contextMode: thread.mode,
									route: thread.route,
									createdAt: thread.createdAt ?? now(),
									taskId: alias,
									...(featureContext ? { parentSessionId: featureContext.session.id } : {}),
									...(currentBranchLeafId() === undefined ? {} : { branchLeafId: currentBranchLeafId() }),
									...(thread.reply === undefined ? {} : { reply: thread.reply }),
									...(thread.injected ? { injected: true } : {}),
									resumable: thread.status === "idle" || !!thread.handle?.suspended,
								});
						} catch {
							if (!warned) {
								warned = true;
								notify(
									"Could not save the private agent history. This conversation may be unavailable after restart.",
									{},
								);
							}
						}
					},
					list: () => [...agents.values()].map((record) => panelSnapshot(record)),
					stop: stopAgent,
				})
			: undefined;

	const feature: SubagentsFeature = {
		...(commands ? { panel: commands.panel } : {}),
		id: SUBAGENTS_FEATURE_ID,
		config,
		list(): readonly SubagentAgentInfo[] {
			return [...agents.values()].map(snapshot);
		},
		register(context: FeatureContext): void {
			disposed = false;
			featureContext = context;
			registeredGeneration = context.session.generation;
			if (options.host?.onEvent) {
				eventUnsubscribe = options.host.onEvent((event) => {
					handleEvent(event);
					changed();
					const activity =
						event.type === "assistant_progress" || event.type === "thinking" || event.type === "tool";
					commands?.changed(activity ? event.alias : undefined);
				});
			}
			if (
				commands &&
				options.history &&
				!resolveSubagentChild(options) &&
				options.history.getSessionId() === context.session.id
			) {
				journal = panelJournal(options.agentDir, context.session.cwd, options.history);
				for (const entry of journal.load()) {
					const { alias, role, route, taskMode, contextMode, task, createdAt, label } = entry;
					let handle: SubagentChildHandle | undefined;
					if (
						!sessionIsReadOnly() &&
						entry.resumable &&
						task &&
						!label?.startsWith("run-plan:") &&
						(!options.readOnly || taskMode === "evidence") &&
						options.interactive?.available(route)
					) {
						try {
							handle = host.restore?.({
								persistSession: true,
								alias,
								role,
								taskMode,
								contextMode,
								task,
								route,
								label,
								systemPrompt: rolePrompt(role),
								payload: buildContextPayload({ mode: "clean", task }),
								parentSessionId: context.session.id,
								parentGeneration: context.session.generation,
								idleSuspendMinutes: config.limits.idleSuspendMinutes,
							});
						} catch {
							/* A missing worker checkpoint still leaves visible history. */
						}
					}
					if (role !== "discuss") {
						agents.set(alias, {
							alias,
							taskId: entry.taskId ?? alias,
							role,
							route,
							taskMode,
							contextMode,
							createdAt,
							label,
							originalTask: task,
							runId: entry.runId ?? randomUUID(),
							executionBatch: entry.executionBatch ?? 1,
							parentSessionId: entry.parentSessionId ?? context.session.id,
							...(entry.branchLeafId === undefined ? {} : { branchLeafId: entry.branchLeafId }),
							...(entry.artifactPaths === undefined ? {} : { artifactPaths: entry.artifactPaths }),
							...(entry.stopped ? { stopped: true } : {}),
							status: "offline",
							handle,
						});
						counters.set(role, Math.max(counters.get(role) ?? 0, Number(alias.split("-")[1])));
					}
					commands.recover(entry, handle);
				}
				for (const alias of journal.hidden) commands.reserve(alias);
			}
			commands?.register(context);
			if (resolveSubagentChild(options)) {
				context.tools.register(
					createMainTool(
						"send_message",
						"Send message",
						"Leaf agent bridge: send mode=inject message to main only.",
						sendMessageToolSchema,
						(input, signal) => sendMessage(input, "child", signal),
					),
				);
				return;
			}
			context.tools.register(
				createMainTool(
					"subagent",
					"Subagent",
					(options.readOnly ? "Read-only agents. Use task_mode=evidence. " : "") +
						"Dispatch one background leaf subagent (worker/thinker/reviewer/codex). context_mode clean|brief|fork; brief requires context; fork passes filtered text of completed parent turns only, never images. For images, give a vision worker an authorized workspace path to read. Codex is manual-gated; model/effort overrides require clean|brief.",
					subagentToolSchema,
					(input, signal) => dispatch(input, signal),
				),
			);
			context.tools.register(
				createMainTool(
					"send_message",
					"Send message",
					"Main-to-subagent message: followup starts a turn, inject delivers without starting, interrupt aborts. Main->codex requires manual approval.",
					sendMessageToolSchema,
					(input, signal) => sendMessage(input, "main", signal),
				),
			);
			context.tools.register(
				createMainTool(
					"list_agents",
					"List agents",
					'List status, route, usage and results. Wait once with {"aliases":["worker-1"]} only if still needed. Use full=true for retained detail.',
					listAgentsToolSchema,
					(input, signal) => listAgents(input, signal),
				),
			);
		},
		async dispose(): Promise<void> {
			if (disposed) return;
			disposed = true;
			changed();
			stopWatching("");
			featureContext = undefined;
			registeredGeneration = undefined;
			const unsubscribe = eventUnsubscribe;
			eventUnsubscribe = undefined;
			if (unsubscribe) {
				try {
					await Promise.resolve(unsubscribe()).catch(() => {});
				} catch {
					// Best-effort cleanup.
				}
			}
			await commands?.dispose();
			const handles = [...agents.values()]
				.map((record) => record.handle)
				.filter((handle): handle is SubagentChildHandle => !!handle);
			for (const handle of handles) {
				if (typeof handle.stop === "function") {
					try {
						await Promise.resolve(handle.stop()).catch(() => {});
					} catch {
						// Best-effort stop.
					}
				}
			}
			if (host.shutdown) {
				try {
					await Promise.resolve(host.shutdown()).catch(() => {});
				} catch {
					// Best-effort host shutdown.
				}
			}
			agents.clear();
		},
	};
	return feature;
}
