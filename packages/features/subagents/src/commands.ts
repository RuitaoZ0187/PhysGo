import type { CommandContext, FeatureContext, PromptImage, ToolResult } from "@physgo/contracts";
import {
	type ActivityLine,
	AgentActivity,
	agentCategories,
	agentThinkingObservation,
	agentToolObservation,
	childEntryUsage,
	DISCUSSION_DISPLAY_LIMIT,
} from "./activity.ts";
import {
	type FixedRoleName,
	type RoleRouteConfig,
	type SubagentsConfig,
	saveConfig,
	THINKING_LEVELS,
	validateConfigObject,
} from "./config.ts";
import {
	type BuiltContextPayload,
	buildContextPayload,
	estimateDispatchPayloadTokens,
	FORK_PACK_END,
	FORK_PACK_START,
	type ProjectedMessage,
} from "./context.ts";
import { chatLabel, formatDiscussCreatedNotice, MAX_CHAT_MESSAGE_CHARS, parseDiscussCommand } from "./discuss.ts";
import type { SubagentAgentInfo, SubagentChildHandle, SubagentHostEvent, SubagentHostPort } from "./feature.ts";
import type { PanelEntry } from "./panel-history.ts";
import { extractReturnEnvelope, returnEnvelopeSummary } from "./return-display.ts";
import { FIXED_ROLES, rolePrompt } from "./roles.ts";

type Usage = NonNullable<Extract<SubagentHostEvent, { type: "status" }>["usage"]> & {
	readonly modelLabel?: string;
	readonly childSource?: "entries" | "worker" | "history";
	readonly reserveTokens?: number;
	readonly contextWarn?: boolean;
};
export const PANEL_START_ROLES = ["worker", "thinker", "reviewer"] as const;
export type PanelStartRole = (typeof PANEL_START_ROLES)[number];
export type AgentPanelStartResult = { ok: true; alias: string } | { ok: false; error: string };
interface ChatInput {
	text: string;
	images?: PromptImage[];
	followUp?: boolean;
	restore?(reason: "withdrawn" | "interrupted" | "failed"): void;
}

export interface AgentsPanel {
	sendChat?(alias: string, input: ChatInput): Promise<void>;
	queuedChat?(alias: string): { steeringCount: number; text: string; count: number; remaining: string[] } | undefined;
	dequeueChat?(alias?: string, closing?: boolean): Promise<void>;
	isFocused(): boolean;
	discussion(): {
		selected?: string;
		current?: string;
		injectedAlias?: string;
		open?: string;
		threads: readonly {
			injected?: boolean;
			alias: string;
			mode: string;
			status: Thread["status"];
			interrupted?: boolean;
			route: RoleRouteConfig;
		}[];
	};
	usage(alias: string, source?: "worker" | "entries"): Usage | undefined;
	contextDockHeight?(): number;
	setContextDockHeight?(rows: number): boolean;
	overview(): { agents: readonly SubagentAgentInfo[]; running: number; limit: number };
	activity(alias: string): readonly string[];
	details(alias: string): readonly ActivityLine[];
	earlierMessages?(alias: string): AgentActivity["earlier"];
	toggleTools(alias: string, id?: number): void;
	start(role: PanelStartRole, task: string): Promise<AgentPanelStartResult>;
	stop(alias: string): Promise<void>;
	send(alias: string, message: string, mode: "followup" | "inject" | "interrupt"): Promise<void>;
	contextVisible(): boolean;
	canReply(): boolean;
	snapshot(): { agents: string[]; discuss: string[]; focused: boolean };
	subscribe(listener: (activityAlias?: string) => void): () => void;
	focusDiscussion?(alias?: string): boolean;
	/** Allocate an unsent clean thread. No snapshot or process until the user submits a message. */
	prepareChatDraft?(restoredAlias?: string): string | undefined;
	blur(): void;
	toggleContext(): void;
	back(): boolean;
	move(delta: number): boolean;
	selection(): string | undefined;
	markInjected?(alias: string, content?: string): void;
	injection(): { alias: string; content: string } | undefined;
	activeAlias(): string | undefined;
	threads(): string[];
}

export interface InteractiveSubagents {
	available(route: RoleRouteConfig): boolean;
	acceptsImages?(route: RoleRouteConfig): boolean;
	/** Host-filtered effective projection after compaction and context edits. */
	forkProjection?(): readonly unknown[] | undefined;
	contextWindow?(route: { provider: string; model: string }): number | undefined;
	select?: (title: string, items: string[]) => Promise<number | undefined>;
	models?: () => RoleRouteConfig[];
	invoke(name: string, input: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult>;
}

export function forkMessages(
	interactive: InteractiveSubagents | undefined,
	session: CommandContext["session"],
): ProjectedMessage[] {
	const projection = interactive?.forkProjection?.();
	if (projection !== undefined)
		return projection.filter((message): message is ProjectedMessage => !!message && typeof message === "object");
	const messages: ProjectedMessage[] = [];
	for (const entry of session.getBranch()) {
		if (entry.type === "message" && entry.message && typeof entry.message === "object")
			messages.push(entry.message as ProjectedMessage);
	}
	return messages;
}

type DiscussSnapshot = Pick<BuiltContextPayload, "forkText" | "meta" | "fallbackReason"> & { snapshotTokens: number };

function discussPayload(task: string, snapshot: DiscussSnapshot): BuiltContextPayload {
	const { forkText, meta, fallbackReason } = snapshot;
	const pack = forkText.trim()
		? `[Discuss thread context]\nContext-Chars: ${forkText.length}\n${FORK_PACK_START}\n${forkText}\n${FORK_PACK_END}\n\n${task}`
		: task;
	return {
		mode: "fork",
		task,
		pack,
		forkText,
		// The child receives only the filtered, frozen text, never the original branch.
		messages: [],
		meta: { ...meta, taskChars: task.length },
		fallbackReason,
		dispatchPayloadTokens: estimateDispatchPayloadTokens({ task, forkProjectionText: forkText }),
	};
}

interface Thread {
	interrupted?: boolean;
	pending: ChatInput[];
	steering?: { input: ChatInput; waiting: ChatInput[]; cancel: AbortController; done: Promise<void> };
	inFlight?: ChatInput;
	task?: string;
	createdAt?: number;
	alias: string;
	mode: "clean" | "fork";
	snapshot?: DiscussSnapshot;
	initialMessages: number;
	reply?: string;
	injected?: boolean;
	route?: RoleRouteConfig;
	lines: string[];
	status: "ready" | "running" | "idle" | "failed" | "offline";
	handle?: SubagentChildHandle;
}
function clean(s: string, max = 4000) {
	return s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, " ").slice(0, max);
}

export function createAgentCommands(opts: {
	config: SubagentsConfig;
	agentDir: string;
	host: SubagentHostPort;
	interactive: InteractiveSubagents;
	list(): readonly SubagentAgentInfo[];
	persistSession?(): boolean;
	readOnly?(): boolean;
	persist?(alias: string, activity?: AgentActivity, thread?: Thread): void;
	stop(alias: string): Promise<void>;
}) {
	const { config, interactive } = opts;
	function readOnlyBlocked(): boolean {
		try {
			return opts.readOnly?.() === true;
		} catch {
			return true;
		}
	}
	const threads = new Map<string, Thread>();
	let parent: FeatureContext["session"];
	const lifetime = new AbortController();
	const usage = new Map<string, Usage>();
	const projected = new Map<string, Usage>();
	const history = new Map<string, AgentActivity>();
	const emptyHistory: readonly ActivityLine[] = Object.freeze([]);
	type StartOutcome = { ok: true; alias: string; text: string } | { ok: false; error: string };
	const pendingStarts = new Map<string, Promise<StartOutcome>>();
	const pendingStops = new Map<string, Promise<void>>();
	function discussionRunningCount(): number {
		let count = 0;
		for (const thread of threads.values()) {
			if (thread.status === "running") count += 1;
		}
		return count;
	}
	function totalRunningCount(): number {
		return (
			opts.list().filter((agent) => agent.status === "running").length +
			discussionRunningCount() +
			pendingStarts.size
		);
	}
	function append(t: Thread, line: string, speaker?: ActivityLine["speaker"], forkPack?: string) {
		t.lines.push(clean(line, 16100));
		if (t.lines.length > 40) t.lines.shift();
		record(t.alias, line, speaker, forkPack);
	}
	function record(
		alias: string,
		line: string,
		speaker?: ActivityLine["speaker"],
		forkPack?: string,
		displayText?: string,
	) {
		if (disposed) return;
		const lines = history.get(alias) ?? new AgentActivity(threads.has(alias));
		lines.push(
			clean(line, threads.has(alias) && speaker === "assistant" ? DISCUSSION_DISPLAY_LIMIT + 100 : 16100),
			speaker,
			undefined,
			forkPack,
			displayText,
		);
		history.set(alias, lines);
		opts.persist?.(alias, lines, threads.get(alias));
	}
	const listeners = new Set<(activityAlias?: string) => void>();
	let current: Thread | undefined;
	let injectedAlias: string | undefined;
	let focused = false,
		disposed = false,
		counter = 0;
	function changed(activityAlias?: string) {
		for (const listener of listeners) {
			try {
				listener(activityAlias);
			} catch {
				/* A view cannot veto a state change. */
			}
		}
	}
	function localToolError(code: string, message: string): ToolResult {
		return {
			isError: true,
			content: [{ type: "text", text: `Error: ${code}: ${message}` }],
			details: { error: { code, message } },
		};
	}
	async function invokeTool(
		name: string,
		input: Record<string, unknown>,
		signal: AbortSignal = lifetime.signal,
	): Promise<ToolResult> {
		try {
			return await interactive.invoke(name, input, signal);
		} catch (error) {
			return localToolError(
				"SUBAGENT_INVOKE_FAILED",
				clean(error instanceof Error ? error.message : "Agent action failed.", 300),
			);
		}
	}
	async function startSubagent(
		role: PanelStartRole,
		task: string,
		signal: AbortSignal = lifetime.signal,
	): Promise<StartOutcome> {
		if (readOnlyBlocked())
			return {
				ok: false,
				error: "Error: SESSION_READ_ONLY: this session is open read-only; starting agents is disabled.",
			};
		if (disposed) return { ok: false, error: "Error: SUBAGENTS_DISPOSED: subagents feature is disposed" };
		if (!PANEL_START_ROLES.includes(role)) {
			return { ok: false, error: "Error: SUBAGENT_INVALID_ROLE: role must be worker, thinker or reviewer" };
		}
		const taskText = task.trim();
		if (!taskText) {
			return { ok: false, error: "Error: SUBAGENT_INVALID_TASK: task must be a non-empty string" };
		}
		const key = `${role}\u0000${taskText}`;
		const existing = pendingStarts.get(key);
		if (existing) return existing;
		const running = opts.list().filter((agent) => agent.status === "running").length;
		if (running + discussionRunningCount() + pendingStarts.size >= config.limits.maxRunning) {
			return {
				ok: false,
				error: `Error: SUBAGENT_LIMIT: maxRunning limit (${config.limits.maxRunning}) reached; wait for an agent to become idle`,
			};
		}
		const promise = (async (): Promise<StartOutcome> => {
			const result = await invokeTool(
				"subagent",
				{
					role,
					task: taskText,
					task_mode: "evidence",
					context_mode: "clean",
				},
				signal,
			);
			const text = result.content.map((part) => part.text).join("\n");
			if (result.isError) return { ok: false, error: text };
			let alias: string | undefined;
			try {
				const parsed = JSON.parse(text) as { alias?: unknown };
				if (typeof parsed?.alias === "string" && parsed.alias) alias = parsed.alias;
			} catch {
				/* Fall back to structured details below. */
			}
			if (!alias && result.details && typeof result.details === "object") {
				const candidate = (result.details as Record<string, unknown>).alias;
				if (typeof candidate === "string" && candidate) alias = candidate;
			}
			if (!alias) {
				return {
					ok: false,
					error: "Error: SUBAGENT_INVALID_RESULT: start response did not include an alias",
				};
			}
			return { ok: true, alias, text };
		})();
		pendingStarts.set(key, promise);
		const clear = () => {
			if (pendingStarts.get(key) === promise) pendingStarts.delete(key);
			changed();
		};
		promise.then(clear, clear);
		return promise;
	}
	async function stopAgent(alias: string): Promise<void> {
		if (readOnlyBlocked())
			throw Error("Error: SESSION_READ_ONLY: this session is open read-only; stopping agents is disabled.");
		const pending = pendingStops.get(alias);
		if (pending) return pending;
		const promise = (async () => {
			await opts.stop(alias);
			record(alias, `Stopped ${alias}`);
		})();
		pendingStops.set(alias, promise);
		const clear = () => {
			if (pendingStops.get(alias) === promise) pendingStops.delete(alias);
			changed();
		};
		promise.then(clear, clear);
		return promise;
	}
	async function sendAgent(
		alias: string,
		message: string,
		mode: "followup" | "inject" | "interrupt",
		signal: AbortSignal = lifetime.signal,
	): Promise<ToolResult> {
		if (readOnlyBlocked())
			return localToolError("SESSION_READ_ONLY", "This session is open read-only; sending to agents is disabled.");
		const agent = opts.list().find((candidate) => candidate.alias === alias);
		if (disposed || !agent || agent.status === "failed" || (agent.status === "offline" && !agent.suspended)) {
			return localToolError("SUBAGENT_UNAVAILABLE", "Agent unavailable.");
		}
		if (
			mode === "interrupt"
				? agent.status !== "running" || message !== ""
				: (mode !== "followup" && mode !== "inject") || !message.trim()
		) {
			return localToolError("SUBAGENT_INVALID_ACTION", "Invalid agent action.");
		}
		return await invokeTool("send_message", { to: alias, message, mode }, signal);
	}
	function replyPreview(summary: string) {
		const { envelope, prose } = extractReturnEnvelope(summary);
		if (!envelope) return summary;
		return [prose, `● Return message(${returnEnvelopeSummary(envelope).detail})`].filter(Boolean).join(" ");
	}
	function rows() {
		return [
			...opts
				.list()
				.map((a) =>
					clean(
						a.alias +
							" · " +
							a.status +
							" · " +
							a.route.provider +
							"/" +
							a.route.model +
							(a.summary ? ` · ${replyPreview(a.summary).slice(0, 140)}` : ""),
					),
				),
			...Array.from(threads.values(), (t) => `${t.alias} · ${t.status} · ${t.mode}`),
		];
	}
	let contextOpen = false;
	let listOpen = false;
	let index = 0;
	function displayRow(line: string) {
		return line.replace(/^(discuss-\d+) · /, (_, id: string) => `${chatLabel(id)} · `);
	}
	function discussionRows() {
		if (listOpen)
			return Array.from(
				threads.values(),
				(t, i) => `${i === index ? "›" : " "} ${chatLabel(t.alias)} · ${t.mode} · ${t.status}`,
			);
		if (!current) return [];
		const title = `${chatLabel(current.alias)} · ${current.mode} · ${current.status}`;
		const stats = panel.usage(current.alias);
		if (contextOpen)
			return [
				title,
				"Chat context",
				...(stats ? [`Context · ${stats.tokens ?? "?"}/${stats.window} tokens`] : []),
				`Initial branch: ${current.initialMessages} messages`,
				`Transcript: ${current.lines.length} lines`,
				`Route: ${(current.route ?? config.roles.discuss).provider}/${(current.route ?? config.roles.discuss).model}`,
				...current.lines.slice(-5).map(displayRow),
			];
		return [title, ...panel.activity(current.alias).map(displayRow)];
	}
	const panel: AgentsPanel = {
		isFocused: () => focused,
		async sendChat(alias, input) {
			const thread = threads.get(alias);
			if (!thread || disposed) throw Error("Chat thread unavailable.");
			await submitChat(thread, input, lifetime.signal);
		},
		queuedChat(alias) {
			const t = threads.get(alias);
			if (!t) return;
			const active = t.steering;
			const first = active?.input ?? t.pending[0];
			if (!first) return;
			const steeringCount = active ? 1 + active.waiting.length : 0;
			const remaining = active ? active.waiting.slice(0, 6) : [];
			const offset = active ? 0 : 1;
			remaining.push(...t.pending.slice(offset, offset + 6 - remaining.length));
			return {
				steeringCount,
				text: first.text,
				count: t.pending.length + steeringCount,
				remaining: remaining.map((item) => item.text),
			};
		},
		async dequeueChat(alias, closing) {
			await Promise.all(
				[...threads.values()]
					.filter((t) => !alias || alias === t.alias)
					.map((t) => withdraw(t, "withdrawn", closing)),
			);
		},
		discussion: () => ({
			current: current?.alias,
			injectedAlias,
			selected: listOpen ? panel.selection() : current?.alias,
			open: listOpen ? undefined : current?.alias,
			threads: [...threads.values()].map((t) => ({
				alias: t.alias,
				injected: t.injected,
				mode: t.mode,
				status: t.status,
				...(t.interrupted ? { interrupted: true } : {}),
				route: { ...(t.route ?? config.roles.discuss) },
			})),
		}),
		usage(alias, requested) {
			const source = requested === "worker" || !projected.has(alias) ? usage : projected;
			const data = source.get(alias);
			if (!data) return;
			const { reserveTokens, warnBasis, warnPercent, warnTokens } = config.context;
			const base = warnBasis === "usable" ? Math.max(1, data.window - reserveTokens) : data.window;
			const capacityWarn = data.capacity
				? (() => {
						const used = data.capacity.usedTokens ?? data.tokens;
						if (used === null) return false;
						return (
							used >= data.capacity.pressureThresholdTokens ||
							(data.capacity.bodyTokens !== null &&
								data.capacity.bodyTokens >= data.capacity.bodyThresholdTokens)
						);
					})()
				: undefined;
			const contextWarn =
				capacityWarn ??
				(data.tokens !== null &&
					((base > 0 && (data.tokens / base) * 100 >= warnPercent) ||
						(warnTokens !== null && data.tokens >= warnTokens)));
			if (data.reserveTokens === reserveTokens && data.contextWarn === contextWarn) return data;
			const next = { ...data, reserveTokens, contextWarn };
			source.set(alias, next);
			return next;
		},
		contextDockHeight: () => config.ui.contextDockHeight,
		setContextDockHeight(rows) {
			if (readOnlyBlocked()) return false;
			if (disposed || !Number.isInteger(rows) || rows < 3 || rows > 200) return false;
			if (config.ui.contextDockHeight === rows) return true;
			const next = { ...config, ui: { ...config.ui, contextDockHeight: rows } };
			if (!saveConfig(opts.agentDir, next).ok) return false;
			config.ui = next.ui;
			return true;
		},
		overview() {
			const agents = disposed ? [] : opts.list();
			return {
				agents,
				limit: config.limits.maxRunning,
				running: agents.filter((a) => a.status === "running").length + discussionRunningCount(),
			};
		},
		activity(alias) {
			return panel.details(alias).map((row) => row.text);
		},
		earlierMessages(alias) {
			return history.get(alias)?.earlier;
		},
		details(alias) {
			return history.get(alias)?.rows() ?? emptyHistory;
		},
		toggleTools(alias, id) {
			history.get(alias)?.toggle(id);
			changed();
		},
		async start(role, task) {
			const started = await startSubagent(role, task);
			return started.ok ? { ok: true, alias: started.alias } : { ok: false, error: started.error };
		},
		async stop(alias) {
			await stopAgent(alias);
		},
		async send(alias, message, mode) {
			const result = await sendAgent(alias, message, mode);
			if (result.isError) {
				const text = result.content.map((part) => part.text).join("\n");
				throw Error(text || "Message was not delivered.");
			}
		},
		contextVisible() {
			return focused && contextOpen;
		},
		canReply() {
			return (
				focused &&
				!contextOpen &&
				!listOpen &&
				(current?.status === "idle" ||
					current?.status === "running" ||
					current?.status === "ready" ||
					!!current?.handle?.suspended)
			);
		},
		snapshot: () => ({
			agents: rows().map(displayRow),
			discuss: discussionRows(),
			focused,
		}),
		subscribe(fn) {
			listeners.add(fn);
			return () => {
				listeners.delete(fn);
			};
		},
		toggleContext() {
			injectedAlias = undefined;
			if (current && !listOpen) {
				contextOpen = !contextOpen;
				changed();
			}
		},
		threads() {
			return [...threads.keys()];
		},
		activeAlias() {
			return focused && !contextOpen && !listOpen ? current?.alias : undefined;
		},
		selection() {
			return listOpen ? Array.from(threads.keys())[index] : undefined;
		},
		move(delta) {
			injectedAlias = undefined;
			if (!listOpen || !threads.size) return false;
			index = Math.max(0, Math.min(threads.size - 1, index + delta));
			changed();
			return true;
		},
		back() {
			injectedAlias = undefined;
			if (contextOpen) contextOpen = false;
			else if (!listOpen && threads.size) listOpen = true;
			else return false;
			changed();
			return true;
		},
		injection() {
			if (current?.status !== "idle" || !current.reply || current.injected) return;
			return { alias: current.alias, content: current.reply };
		},
		markInjected(alias, content) {
			const thread = threads.get(alias);
			if (!thread) return;
			if (content !== undefined && thread.reply !== content) return;
			thread.injected = true;
			injectedAlias = alias;
			const activity = history.get(alias);
			if (activity) opts.persist?.(alias, activity, thread);
			changed();
		},
		prepareChatDraft(restoredAlias) {
			if (disposed || readOnlyBlocked()) return;
			if (restoredAlias) {
				if (!/^discuss-[1-9]\d{0,8}$/.test(restoredAlias) || threads.has(restoredAlias) || threads.size >= 32)
					return;
				reserve(restoredAlias);
			}
			return create(parent, "clean", restoredAlias).alias;
		},
		focusDiscussion(alias) {
			if (disposed) return false;
			if (alias) {
				const thread = threads.get(alias);
				if (!thread) return false;
				current = thread;
			}
			listOpen = !alias;
			contextOpen = false;
			index = current ? Array.from(threads.keys()).indexOf(current.alias) : 0;
			focused = true;
			changed();
			return true;
		},
		blur() {
			injectedAlias = undefined;
			contextOpen = false;
			focused = false;
			changed();
		},
	};
	function create(session: CommandContext["session"], mode = config.discuss.defaultContext, alias?: string) {
		if (threads.size >= 32) throw Error("Close a Chat thread before opening another.");
		const route = { ...config.roles.discuss };
		let snapshot: DiscussSnapshot | undefined;
		if (mode === "fork") {
			const { forkText, meta, fallbackReason } = buildContextPayload({
				mode,
				task: "(discuss thread context)",
				messages: forkMessages(interactive, session),
			});
			// Check only the frozen projection, before allocating an alias. The first user task is still unknown.
			const snapshotTokens = estimateDispatchPayloadTokens({ task: "", forkProjectionText: forkText });
			const window = interactive.contextWindow?.(route);
			const reserve = config.context.reserveTokens;
			if (window && window > 0) {
				const usable = Math.max(1, window - reserve);
				if (snapshotTokens > usable)
					throw Error(
						`CONTEXT_WINDOW_OVERFLOW: dispatchPayloadTokens=${snapshotTokens} exceeds usable context window ${usable} (window=${window}, reserve=${reserve})`,
					);
			}
			snapshot = { forkText, meta, fallbackReason, snapshotTokens };
		}
		const thread: Thread = {
			alias: alias ?? `discuss-${++counter}`,
			mode,
			status: "ready",
			route,
			snapshot,
			initialMessages: snapshot?.meta.selectedMessageCount ?? 0,
			pending: [],
			lines: [],
		};
		threads.set(thread.alias, thread);
		return thread;
	}
	function event(e: SubagentHostEvent) {
		if (e.type === "assistant_progress") {
			if (typeof e.text !== "string" || !history.has(e.alias)) return true;
			if (e.questionContext === true && !e.streaming && e.text.trim()) {
				// Only completed, public question prose joins panel history. It is not a
				// final reply, a return envelope or a candidate for injection into Main.
				const prefix = threads.has(e.alias) ? e.alias : "idle";
				record(e.alias, prefix + " · " + e.text.slice(0, 16000), "assistant");
			} else history.get(e.alias)?.progress(e.text, e.streaming);
			return true;
		}
		const t = threads.get(e.alias);
		if (e.type === "tool" || e.type === "thinking") {
			const observation =
				e.type === "tool" ? agentToolObservation(e.tool, true) : agentThinkingObservation(e.thinking, true);
			if (observation) history.get(e.alias)?.push(observation);
			return true;
		}
		if (e.type === "status" && e.status !== "running")
			history
				.get(e.alias)
				?.finish(
					e.terminal === "aborted"
						? "interrupted"
						: e.status === "idle" && e.summary?.trim()
							? "answered"
							: "empty",
				);
		if ((e.type === "usage" || e.type === "status") && e.usage && (t || history.has(e.alias))) {
			const route = t?.route ?? (t ? config.roles.discuss : opts.list().find((a) => a.alias === e.alias)?.route);
			const order = ["system-prompt", "user-messages", "assistant-messages"];
			const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
			const { tokens, window, cachePercent } = e.usage;
			const worker: Usage = {
				childSource: "worker",
				tokens,
				window,
				cachePercent,
				contextTokens: e.usage.contextTokens,
				modelLabel: route ? clean(`${route.provider}/${route.model}`, 160) : undefined,
				reserveTokens: config.context.reserveTokens,
				...(e.usage.capacity ? { capacity: e.usage.capacity } : {}),
				...(e.usage.captureInfo
					? {
							captureInfo: {
								...e.usage.captureInfo,
								ageMs: Math.max(0, Date.now() - e.usage.captureInfo.capturedAt),
							},
						}
					: {}),
				categories: agentCategories(e.usage.categories).sort((a, b) => rank(a.id) - rank(b.id)),
			};
			usage.set(e.alias, worker);
			const reconstruction = childEntryUsage(e.usage.reconstruction);
			if (reconstruction) projected.set(e.alias, { ...worker, ...reconstruction, childSource: "entries" });
			else projected.delete(e.alias);
		}
		if (e.type === "usage") return true;
		if (!t) return false;
		if (e.type === "message") append(t, `${t.alias} · ${e.message}`, "assistant");
		else {
			t.status = e.status;
			t.interrupted = e.terminal === "aborted";
			const nextReplySource =
				e.status === "idle" && e.summary?.trim() && e.terminal !== "aborted"
					? (e.discussionText ?? e.summary)
					: undefined;
			const nextReply = nextReplySource === undefined ? undefined : clean(nextReplySource, DISCUSSION_DISPLAY_LIMIT);
			if (
				(e.status === "running" || (nextReply !== undefined && nextReply !== t.reply)) &&
				(t.injected || injectedAlias === t.alias)
			) {
				t.injected = false;
				if (injectedAlias === t.alias) injectedAlias = undefined;
			}
			t.reply = nextReply;
			const displayText =
				e.status === "idle" && e.terminal === "completed" && e.summary?.trim()
					? (e.discussionText ?? e.summary)
					: e.summary;
			if (e.status !== "running" && e.summary)
				append(
					t,
					`${t.alias} · ${displayText}`,
					e.status === "idle" && e.terminal !== "aborted" ? "assistant" : undefined,
				);
			if (e.status !== "running") {
				const active = t.inFlight;
				t.inFlight = undefined;
				if (e.status === "idle" && !t.interrupted) drain(t);
				else {
					void withdraw(t, t.interrupted ? "interrupted" : "failed");
					if (e.status === "failed") active?.restore?.("failed");
				}
			}
		}
		return true;
	}
	async function discuss(raw: string, ctx: CommandContext): Promise<string> {
		if (raw.trim() !== "list" && readOnlyBlocked())
			throw Error("Error: SESSION_READ_ONLY: this session is open read-only; Chat is disabled.");
		injectedAlias = undefined;
		const args = raw.trim();
		if (args === "list")
			return (
				Array.from(threads.values(), (t) => `${chatLabel(t.alias)} · ${t.mode} · ${t.status}`).join("\n") ||
				"No Chat threads."
			);
		if (args === "close") {
			if (!current) throw Error("No active Chat thread.");
			const t = current;
			if (t.pending.length || t.steering) throw Error("Chat 有待发消息，请先撤回或等待发送后再关闭。");
			await t.handle?.stop?.();
			threads.delete(t.alias);
			usage.delete(t.alias);
			projected.delete(t.alias);
			history.delete(t.alias);
			opts.persist?.(t.alias);
			contextOpen = false;
			listOpen = false;
			current = undefined;
			focused = false;
			return `Closed ${chatLabel(t.alias)}`;
		}
		if (args === "interrupt") {
			if (!current?.handle || current.status !== "running") throw Error("No running Chat thread.");
			const t = current;
			await withdraw(t, "interrupted");
			if (t.status === "running") await t.handle?.send("", "interrupt");
			return "Interrupt requested.";
		}
		if (!args || /^new(?:\s|$)|^\d+$/.test(args)) {
			const parsed = parseDiscussCommand(args);
			if (!parsed.command) throw Error(parsed.error);
			const cmd = parsed.command;
			if (cmd.action === "select") {
				const target = threads.get(cmd.alias);
				if (!target) throw Error(`Unknown ${chatLabel(cmd.alias)}`);
				current = target;
			} else if (cmd.action === "new") current = create(ctx.session, cmd.contextMode);
			contextOpen = false;
			listOpen = cmd.action === "open";
			index = current ? Array.from(threads.keys()).indexOf(current.alias) : 0;
			focused = true;
			return cmd.action === "new" && current
				? formatDiscussCreatedNotice(current.alias, {
						mode: current.mode,
						turnsSelected: current.snapshot?.meta.turnsSelected,
						snapshotTokens: current.snapshot?.snapshotTokens,
					})
				: "";
		}
		const message = args.replace(/^send(?:\s+|$)/, "").trim();
		if (!current || listOpen) throw Error("Create a thread with /chat new or select /chat N.");
		focused = true;
		await submitChat(current, { text: message, images: ctx.images }, ctx.signal);
		return "";
	}

	// The pending items belong to this child, never to whichever panel happens to be visible later.
	async function withdraw(t: Thread, reason: "withdrawn" | "interrupted" | "failed", closing = false) {
		const queued = t.pending.splice(0);
		const active = t.steering;
		if (!queued.length && !active) return;
		for (const item of queued.reverse()) item.restore?.(reason);
		if (active) {
			for (const item of active.waiting.splice(0).reverse()) item.restore?.(reason);
			// Terminal shutdown flushes drafts synchronously, before the child can acknowledge cancellation.
			if (closing) {
				active.input.restore?.(reason);
				active.input.restore = undefined;
			}
			active.cancel.abort(reason);
			await active.done;
		}
		changed();
	}

	function drain(t: Thread) {
		if (disposed || t.status !== "idle" || t.steering || !t.handle || !threads.has(t.alias)) return;
		const next = t.pending.shift();
		if (!next) return;
		void dispatch(t, next, lifetime.signal).catch((error) => {
			void withdraw(t, "failed");
			append(t, clean(error instanceof Error ? error.message : "Chat delivery failed."));
			next.restore?.("failed");
			changed();
		});
	}

	async function submitChat(t: Thread, input: ChatInput, signal: AbortSignal) {
		if (readOnlyBlocked()) throw Error("Chat is disabled in a read-only session.");
		if (!input.text.trim() || input.text.length > MAX_CHAT_MESSAGE_CHARS)
			throw Error("Enter a Chat message of 1–16000 characters.");
		const route = t.route ?? { ...config.roles.discuss };
		if (input.images?.length && !interactive.acceptsImages?.(route))
			throw Error("当前 Chat 模型不支持图片。请切换至视觉模型或删除图片标记后仅发送文字。");
		if (!t.handle && !interactive.available(route))
			throw Error("No authenticated Chat route. Choose a model in /model or /subagent settings.");
		if (t.status !== "running" && !t.steering) return dispatch(t, input, signal);
		if (!input.images?.length && !input.followUp && !/^\s*[!/]/u.test(input.text) && t.handle?.trySteer) {
			if (t.steering) t.steering.waiting.push(input);
			else steer(t, input, []);
		} else t.pending.push(input);
		changed();
	}

	// The worker acknowledges one steer when its user message actually starts.
	// Send the next correction at that point, without waiting for an idle turn.
	function steer(t: Thread, input: ChatInput, waiting: ChatInput[]) {
		const cancel = new AbortController();
		const done = t.handle!.trySteer!(input.text, cancel.signal).then(
			(consumed) => {
				t.steering = undefined;
				if (consumed) append(t, `You · ${input.text}`, "user");
				else if (cancel.signal.aborted) input.restore?.(cancel.signal.reason);
				else waiting.unshift(input);
				if (consumed && waiting.length && t.status === "running" && !disposed && !readOnlyBlocked()) {
					steer(t, waiting.shift()!, waiting);
				} else {
					t.pending.unshift(...waiting);
					drain(t);
				}
				changed();
			},
			() => {
				t.steering = undefined;
				for (const item of waiting.reverse()) item.restore?.("failed");
				input.restore?.("failed");
				drain(t);
				changed();
			},
		);
		t.steering = { input, waiting, cancel, done };
	}

	async function dispatch(t: Thread, input: ChatInput, signal: AbortSignal) {
		if (disposed || readOnlyBlocked() || signal.aborted) throw Error("Chat unavailable.");
		const message = input.text;
		const route = t.route ?? { ...config.roles.discuss };
		if (t.status === "failed" || (t.status === "offline" && !t.handle?.suspended))
			throw Error("Open a new thread with /chat new.");
		// Main agents and discussions share the same configured concurrency limit.
		if (totalRunningCount() >= config.limits.maxRunning)
			throw Error(
				`SUBAGENT_LIMIT: maxRunning limit (${config.limits.maxRunning}) reached; wait for an agent or Chat to finish`,
			);
		t.task ??= message;
		t.route ??= route;
		t.createdAt ??= Date.now();
		t.status = "running";
		t.interrupted = false;
		t.inFlight = input;
		t.reply = undefined;
		t.injected = false;
		const initialFork = t.snapshot ? discussPayload(message, t.snapshot) : undefined;
		append(t, `You · ${message}`, "user", initialFork?.forkText ? initialFork.pack : undefined);
		changed();
		try {
			if (t.handle) await t.handle.send(message, "followup", input.images);
			else {
				const payload = initialFork ?? buildContextPayload({ mode: "clean", task: message });
				const handle = await opts.host.spawn({
					...(opts.persistSession?.() ? { persistSession: true } : {}),
					idleSuspendMinutes: config.limits.idleSuspendMinutes,
					alias: t.alias,
					chatCreatedAt: t.createdAt,
					role: "discuss",
					...(input.images?.length ? { images: input.images } : {}),
					taskMode: "evidence",
					task: message,
					systemPrompt: rolePrompt("discuss"),
					contextMode: t.mode,
					payload,
					route,
					parentSessionId: parent.id,
					parentGeneration: parent.generation,
					signal,
				});
				if (disposed || signal.aborted || handle.alias !== t.alias || !threads.has(t.alias)) {
					await handle.stop?.();
					throw Error("Chat ended before startup.");
				}
				t.handle = handle;
				t.snapshot = undefined;
				drain(t);
			}
		} catch (error) {
			if (t.inFlight !== input) return;
			t.inFlight = undefined;
			t.status = "failed";
			void withdraw(t, "failed");
			changed();
			throw error;
		}
	}

	async function settings(ctx: CommandContext): Promise<string> {
		if (readOnlyBlocked())
			throw Error("Error: SESSION_READ_ONLY: this session is open read-only; subagent settings are disabled.");
		const select = interactive.select;
		if (!select) return manage("", ctx);
		const ask = async (title: string, choices: string[]) => {
			const index = await select(
				title,
				choices.map((choice) => clean(choice)),
			);
			if (
				index === undefined ||
				!Number.isInteger(index) ||
				index < 0 ||
				index >= choices.length ||
				ctx.signal.aborted ||
				disposed
			)
				throw Error("Selection cancelled.");
			return index;
		};
		const choice = await ask("Subagents", [
			"Model and thinking by role",
			`Concurrency · ${config.limits.maxRunning}`,
			"Processes and Chat",
			`New Chat · ${config.discuss.defaultContext}`,
		]);
		if (choice === 0) {
			const role =
				FIXED_ROLES[
					await ask(
						"Select a role",
						FIXED_ROLES.map((name) => {
							const r = config.roles[name];
							return `${name === "discuss" ? "Chat" : name} · ${r.provider}/${r.model} · ${r.thinking}`;
						}),
					)
				];
			const routes = [config.roles[role], ...(interactive.models?.() ?? [])];
			const unique = Array.from(
				new Map(
					routes.filter(interactive.available).map((r) => [JSON.stringify([r.provider, r.model]), r]),
				).values(),
			);
			if (!unique.length) throw Error("Choose a model with /model first.");
			const route =
				unique[
					await ask(
						`Model for ${role === "discuss" ? "Chat" : role}`,
						unique.map((r) => `${r.provider}/${r.model}`),
					)
				];
			const level = THINKING_LEVELS[await ask("Thinking level", [...THINKING_LEVELS])];
			return manage(`route ${role} ${route.provider} ${route.model} ${level}`, ctx);
		}
		if (choice === 2) {
			const list = rows();
			if (!list.length) return "No agents running.";
			const row = await ask("Agents and Chat", list.map(displayRow));
			const alias = list[row].split(" · ")[0];
			if (threads.has(alias)) return discuss(alias.slice("discuss-".length), ctx);
			const record = opts.list().find((a) => a.alias === alias);
			if (!record || record.status === "offline") return list[row];
			const action = await ask(alias, ["Stop agent", "Show last response"]);
			if (action === 1) return record.summary ? replyPreview(record.summary) : list[row];
			return manage(`stop ${alias}`, ctx);
		}
		const next = structuredClone(config);
		if (choice === 1)
			next.limits.maxRunning =
				1 +
				(await ask(
					"Maximum simultaneous agents",
					Array.from({ length: 24 }, (_, i) => String(i + 1)),
				));
		else
			next.discuss.defaultContext =
				(await ask("Default Chat context", ["Clean", "Fork completed turns"])) === 0 ? "clean" : "fork";
		if (!saveConfig(opts.agentDir, next).ok) throw Error("Unable to save subagent settings.");
		config.limits = next.limits;
		config.discuss = next.discuss;
		return choice === 1
			? `Maximum simultaneous agents · ${config.limits.maxRunning}`
			: `New Chat · ${config.discuss.defaultContext}`;
	}

	async function manage(raw: string, ctx: CommandContext): Promise<string> {
		const args = raw.trim();
		if (!args || args === "list" || args === "routes") {
			return [
				...rows().map(displayRow),
				"/subagent · Role settings  /subagent start <role> <task> · send <alias> <message> · stop <alias>",
			].join("\n");
		}
		const [action, key, ...rest] = args.split(/\s+/);
		if (
			action === "route" &&
			FIXED_ROLES.includes(key as FixedRoleName) &&
			(rest.length === 2 || rest.length === 3)
		) {
			const role = key as FixedRoleName;
			const next = structuredClone(config);
			Object.assign(next.roles[role], { provider: rest[0], model: rest[1], thinking: rest[2] ?? "off" });
			const check = validateConfigObject(next);
			if (!check.config || !interactive.available(check.config.roles[role]))
				throw Error("Invalid or unavailable model route.");
			if (readOnlyBlocked())
				throw Error("Error: SESSION_READ_ONLY: this session is open read-only; route changes are disabled.");
			if (!saveConfig(opts.agentDir, check.config).ok) throw Error("Could not save subagent routes.");
			config.roles[role] = check.config.roles[role];
			return `Updated ${chatLabel(role)} for new agents.`;
		}
		if (action === "stop" && key && !rest.length) {
			await stopAgent(key);
			return `Stopped ${key}`;
		}
		if (action === "start" && PANEL_START_ROLES.includes(key as PanelStartRole) && rest.length) {
			const started = await startSubagent(key as PanelStartRole, args.replace(/^start\s+\S+\s+/, ""), ctx.signal);
			if (!started.ok) throw Error(started.error);
			return started.text;
		}
		if (action === "send" && key && rest.length) {
			const result = await sendAgent(key, args.replace(/^send\s+\S+\s+/, ""), "followup", ctx.signal);
			const text = result.content.map((c) => c.text).join("\n");
			if (result.isError) throw Error(text);
			return text;
		}
		throw Error("Use /subagent list, start, send, stop or route.");
	}
	function register(context: FeatureContext) {
		parent = context.session;
		for (const name of ["subagent", "chat"]) {
			context.commands.register({
				name,
				description:
					name === "chat"
						? "Open Chat · new [clean|fork] · N · send <message>"
						: "Agent settings · list, start, send, stop or route",
				async handler(args, ctx) {
					if (ctx.signal.aborted || disposed) return;
					if (ctx.origin !== "direct-human") {
						if (name === "chat") ctx.notify("Chat panel is not available in this mode.", "warning");
						else ctx.notify("/subagent requires TUI mode", "error");
						return;
					}
					try {
						const response =
							name === "subagent" && !args.trim()
								? await settings(ctx)
								: await (name === "chat" ? discuss : manage)(args, ctx);
						if (!ctx.signal.aborted && response) ctx.notify(clean(response));
					} catch (err) {
						if (ctx.images?.length) throw err;
						if (!ctx.signal.aborted)
							ctx.notify(clean(err instanceof Error ? err.message : "Agent command failed."), "error");
					} finally {
						changed();
					}
				},
			});
		}
	}
	async function dispose() {
		disposed = true;
		lifetime.abort();
		history.clear();
		usage.clear();
		projected.clear();
		listeners.clear();
		const active = [...threads.values()];
		threads.clear();
		current = undefined;
		focused = false;
		await Promise.allSettled(active.map(async (t) => t.handle?.stop?.()));
	}
	function recover(entry: PanelEntry, handle?: SubagentChildHandle) {
		history.set(entry.alias, entry.activity);
		// Rebuild only from visible messages on this parent's restored branch.
		// No hidden context, token estimates, or worker replay.
		const rows = entry.activity.rows();
		const categories = (["user", "assistant"] as const).flatMap((role) => {
			const count = rows.filter((row) => row.speaker === role && row.toolId === undefined && row.text.trim()).length;
			return count
				? [
						{
							id: `${role}-messages`,
							label: role === "user" ? "User Messages" : "Assistant Messages",
							tokens: 0,
							itemCount: count,
						},
					]
				: [];
		});
		if (categories.length)
			projected.set(entry.alias, {
				childSource: "history",
				tokens: null,
				window: 0,
				cachePercent: null,
				categories,
			});
		if (entry.role === "discuss" && entry.contextMode !== "brief") {
			const lines = entry.activity
				.rows()
				.map((r) => r.text)
				.slice(-40);
			threads.set(entry.alias, {
				alias: entry.alias,
				mode: entry.contextMode,
				initialMessages: 0,
				pending: [],
				createdAt: entry.createdAt,
				task: entry.task,
				route: entry.route,
				lines,
				status: "offline",
				...(entry.reply === undefined ? {} : { reply: entry.reply }),
				...(entry.injected ? { injected: true } : {}),
				handle,
			});
			counter = Math.max(counter, Number(entry.alias.split("-")[1]));
		}
	}
	function reserve(alias: string) {
		if (alias.startsWith("discuss-")) counter = Math.max(counter, Number(alias.split("-")[1]));
	}
	return { panel, register, dispose, event, changed, record, recover, reserve };
}
