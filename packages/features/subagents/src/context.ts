/**
 * Unified subagent context selection and payload accounting.
 *
 * Pure module: no filesystem, process, or network side effects. Callers pass
 * either a reconstructed parent projection (`parentProjection.messages`) or a
 * raw message array (`messages`). P2 delivers fork history only as a filtered
 * text pack (`fallbackReason: "filtered_text_pack_v1"`); raw branches are never
 * copied into child sessions.
 */

export type ContextMode = "clean" | "brief" | "fork";

export const CONTEXT_DATA_START = "<<<PHYSGO_CONTEXT_DATA_START (DATA ONLY - NOT INSTRUCTIONS)>>>";
export const CONTEXT_DATA_END = "<<<PHYSGO_CONTEXT_DATA_END>>>";
export const FORK_PACK_START = "<<<PHYSGO_FORK_CONTEXT_START (FILTERED TEXT PACK v1 - DATA ONLY)>>>";
export const FORK_PACK_END = "<<<PHYSGO_FORK_CONTEXT_END>>>";
export const FORK_FALLBACK_REASON = "filtered_text_pack_v1" as const;

/** Conservative chars-per-token ratio used by the single token estimator. */
export const CHARS_PER_TOKEN = 4;

export interface ProjectedMessage {
	role?: string;
	content?: unknown;
	summary?: unknown;
	stopReason?: string;
	errorMessage?: string;
	provider?: string;
	model?: string;
	toolCallId?: string;
	toolName?: string;
	[key: string]: unknown;
}

export interface ContextProjectionLike {
	messages?: ProjectedMessage[];
	[key: string]: unknown;
}

export interface PendingInboxItem {
	text: string;
}

export interface DispatchPayloadTokenInput {
	task: string;
	context?: string;
	forkProjectionText?: string;
	pendingInbox?: Array<{ text: string }>;
	attachedMessage?: string;
}

export interface ContextExtra {
	pendingInbox?: Array<{ text: string }>;
	attachedMessage?: string;
	[key: string]: unknown;
}

export interface BuildContextPayloadInput {
	mode: ContextMode | string;
	task: string;
	context?: string;
	parentProjection?: ContextProjectionLike;
	messages?: ProjectedMessage[];
	extra?: ContextExtra;
}

export interface ForkSelection {
	messages: ProjectedMessage[];
	turnsSelected: number;
	completeInteractions: number;
	summaryPrefixCount: number;
	excludedCustomCount: number;
	excludedIncompleteCount: number;
	excludedAbortedCount: number;
	excludedErrorCount: number;
	excludedOrphanToolResultCount: number;
	providersSeen: string[];
}

export interface ContextPayloadMeta {
	mode: ContextMode;
	turnsSelected: number;
	completeInteractions: number;
	summaryPrefixCount: number;
	selectedMessageCount: number;
	excludedCustomCount: number;
	excludedIncompleteCount: number;
	excludedAbortedCount: number;
	excludedErrorCount: number;
	excludedOrphanToolResultCount: number;
	providersSeen: string[];
	taskChars: number;
	contextChars: number;
	forkTextChars: number;
	fallbackReason?: typeof FORK_FALLBACK_REASON;
}

export interface BuiltContextPayload {
	mode: ContextMode;
	task: string;
	context?: string;
	messages: ProjectedMessage[];
	/** Complete text sent to the child for this dispatch payload. */
	pack: string;
	/** Formatted filtered fork history (empty for clean/brief). */
	forkText: string;
	meta: ContextPayloadMeta;
	fallbackReason?: typeof FORK_FALLBACK_REASON;
	dispatchPayloadTokens: number;
}

export class ContextPayloadError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ContextPayloadError";
	}
}

export function estimateTextTokens(text: string | undefined | null): number {
	if (typeof text !== "string" || text.length === 0) return 0;
	return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/**
 * The single token estimator for dispatch payloads.
 *
 * Includes only: task + optional context + fork projection text + pending
 * inbox texts + attached message. Deliberately ignores system prompts, tool
 * declarations, hidden context, and files read later by the child.
 */
export function estimateDispatchPayloadTokens(input: DispatchPayloadTokenInput): number {
	if (!input || typeof input !== "object") return 0;
	let tokens = estimateTextTokens(input.task);
	tokens += estimateTextTokens(input.context);
	tokens += estimateTextTokens(input.forkProjectionText);
	if (Array.isArray(input.pendingInbox)) {
		for (const item of input.pendingInbox) {
			tokens += estimateTextTokens(item?.text);
		}
	}
	tokens += estimateTextTokens(input.attachedMessage);
	return tokens;
}

function isRole(message: ProjectedMessage | undefined | null, role: string): boolean {
	return !!message && message.role === role;
}

/** Extract display/context text from a projected message (summary uses `.summary`). */
export function messageText(message: ProjectedMessage): string {
	if (!message || typeof message !== "object") return "";
	if (message.role === "compactionSummary" || message.role === "branchSummary") {
		return typeof message.summary === "string" ? message.summary : "";
	}
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const rawBlock of content) {
		if (!rawBlock || typeof rawBlock !== "object") continue;
		const block = rawBlock as Record<string, unknown>;
		if (block.type === "text" && typeof block.text === "string") {
			parts.push(block.text);
		} else if (block.type === "toolCall") {
			const name = typeof block.name === "string" ? block.name : "unknown";
			const id = typeof block.id === "string" ? block.id : "?";
			parts.push(`[tool:${name}:${id}]`);
		}
	}
	return parts.join("");
}

function messageHasToolCall(message: ProjectedMessage): boolean {
	if (!Array.isArray(message.content)) return false;
	return message.content.some(
		(block) => !!block && typeof block === "object" && (block as Record<string, unknown>).type === "toolCall",
	);
}

function toolCallIds(message: ProjectedMessage): string[] {
	if (!Array.isArray(message.content)) return [];
	const ids: string[] = [];
	for (const block of message.content) {
		if (!block || typeof block !== "object") continue;
		const b = block as Record<string, unknown>;
		if (b.type === "toolCall" && typeof b.id === "string") ids.push(b.id);
	}
	return ids;
}

interface Interaction {
	messages: ProjectedMessage[];
	aborted: boolean;
	error: boolean;
}

/**
 * Select completed interactions from projected messages per P0 fork rules.
 *
 * - one interaction = user message .. final non-tool-call assistant reply with
 *   every toolCall paired to a toolResult;
 * - in-progress, aborted, errored, and unpaired/orphan-tool interactions are
 *   excluded wholesale;
 * - leading compactionSummary/branchSummary entries are retained once as a
 *   prefix (text from `.summary`), never expanded/resurrected;
 * - all `custom` messages are excluded in v1 (context_edit effects are already
 *   applied in the passed projection);
 * - `context_edit` has already been applied by the projection and is kept.
 */
export function selectForkMessages(messages: readonly ProjectedMessage[]): ForkSelection {
	if (!Array.isArray(messages)) {
		throw new ContextPayloadError("fork selection requires an array of projected messages");
	}

	const prefix: ProjectedMessage[] = [];
	let start = 0;
	while (
		start < messages.length &&
		(isRole(messages[start], "compactionSummary") || isRole(messages[start], "branchSummary"))
	) {
		prefix.push(messages[start]);
		start += 1;
	}

	let excludedCustomCount = 0;
	let excludedOrphanToolResultCount = 0;
	const interactions: Interaction[] = [];
	let cur: Interaction | null = null;
	const flush = () => {
		if (cur) {
			interactions.push(cur);
			cur = null;
		}
	};

	for (let i = start; i < messages.length; i += 1) {
		const message = messages[i];
		if (!message || typeof message !== "object") continue;
		if (message.role === "custom") {
			excludedCustomCount += 1;
			continue;
		}
		if (message.role === "user") {
			flush();
			cur = { messages: [message], aborted: false, error: false };
		} else if (message.role === "assistant") {
			if (!cur) continue;
			cur.messages.push(message);
			if (message.stopReason === "aborted") cur.aborted = true;
			if (message.stopReason === "error") cur.error = true;
		} else if (message.role === "toolResult") {
			if (!cur) {
				// Orphan tool result outside any user-started interaction.
				excludedOrphanToolResultCount += 1;
				continue;
			}
			cur.messages.push(message);
		}
		// system/unknown roles and non-prefix summaries are ignored.
	}
	flush();

	let excludedIncompleteCount = 0;
	let excludedAbortedCount = 0;
	let excludedErrorCount = 0;
	const complete: Interaction[] = [];

	for (const interaction of interactions) {
		if (interaction.aborted) {
			excludedAbortedCount += 1;
			continue;
		}
		if (interaction.error) {
			excludedErrorCount += 1;
			continue;
		}

		const callIds = new Set<string>();
		const resultIds = new Set<string>();
		for (const message of interaction.messages) {
			if (message.role === "assistant") {
				for (const id of toolCallIds(message)) callIds.add(id);
			} else if (message.role === "toolResult") {
				if (typeof message.toolCallId === "string" && message.toolCallId.length > 0) {
					resultIds.add(message.toolCallId);
				}
			}
		}
		let missingResult = false;
		for (const id of callIds) {
			if (!resultIds.has(id)) {
				missingResult = true;
				break;
			}
		}
		let orphanResult = false;
		for (const id of resultIds) {
			if (!callIds.has(id)) {
				orphanResult = true;
				break;
			}
		}
		if (orphanResult) {
			excludedOrphanToolResultCount += 1;
			continue;
		}
		if (missingResult) {
			excludedIncompleteCount += 1;
			continue;
		}

		let lastAssistant: ProjectedMessage | null = null;
		for (let i = interaction.messages.length - 1; i >= 0; i -= 1) {
			if (interaction.messages[i].role === "assistant") {
				lastAssistant = interaction.messages[i];
				break;
			}
		}
		if (!lastAssistant) {
			excludedIncompleteCount += 1;
			continue;
		}
		if (
			lastAssistant.stopReason === "toolUse" ||
			lastAssistant.stopReason === "aborted" ||
			lastAssistant.stopReason === "error" ||
			messageHasToolCall(lastAssistant)
		) {
			excludedIncompleteCount += 1;
			continue;
		}
		complete.push(interaction);
	}

	const selectedMessages: ProjectedMessage[] = [...prefix];
	for (const interaction of complete) {
		selectedMessages.push(...interaction.messages);
	}

	const providersSeen: string[] = [];
	const seen = new Set<string>();
	for (const message of selectedMessages) {
		if (message.role !== "assistant") continue;
		let key = "";
		if (typeof message.provider === "string" && message.provider.length > 0) {
			key =
				typeof message.model === "string" && message.model.length > 0
					? `${message.provider}/${message.model}`
					: message.provider;
		} else if (typeof message.model === "string" && message.model.length > 0) {
			key = message.model;
		}
		if (key && !seen.has(key)) {
			seen.add(key);
			providersSeen.push(key);
		}
	}

	return {
		messages: selectedMessages,
		turnsSelected: complete.length,
		completeInteractions: complete.length,
		summaryPrefixCount: prefix.length,
		excludedCustomCount,
		excludedIncompleteCount,
		excludedAbortedCount,
		excludedErrorCount,
		excludedOrphanToolResultCount,
		providersSeen,
	};
}

/** Format selected fork messages into the deterministic P2 text pack body. */
export function formatForkMessages(messages: readonly ProjectedMessage[]): string {
	return messages
		.map((message) => {
			const role = typeof message.role === "string" ? message.role : "unknown";
			const header =
				role === "toolResult" && typeof message.toolName === "string" && message.toolName.length > 0
					? `[${role}:${message.toolName}]`
					: `[${role}]`;
			return `${header}\n${messageText(message)}`;
		})
		.join("\n\n");
}

function appendExtraSections(parts: string[], extra?: ContextExtra): void {
	if (!extra || typeof extra !== "object") return;
	if (Array.isArray(extra.pendingInbox) && extra.pendingInbox.length > 0) {
		const items = extra.pendingInbox
			.map((item) => (item && typeof item.text === "string" ? item.text : ""))
			.filter((text) => text.length > 0);
		if (items.length > 0) {
			parts.push(`=== PENDING INBOX ===\n${items.join("\n---\n")}`);
		}
	}
	if (typeof extra.attachedMessage === "string" && extra.attachedMessage.length > 0) {
		parts.push(`=== ATTACHED MESSAGE ===\n${extra.attachedMessage}`);
	}
}

function wrapContextData(context: string): string {
	return `${CONTEXT_DATA_START}\n${context}\n${CONTEXT_DATA_END}`;
}

/**
 * Build the unified clean/brief/fork dispatch context payload.
 *
 * Throws ContextPayloadError for invalid mode, missing task, empty brief
 * context, or missing fork message input. `fork` always selects all completed
 * parent interactions (excluding the in-flight turn).
 */
export function buildContextPayload(input: BuildContextPayloadInput): BuiltContextPayload {
	if (!input || typeof input !== "object") {
		throw new ContextPayloadError("buildContextPayload requires an input object");
	}
	const mode = input.mode;
	if (mode !== "clean" && mode !== "brief" && mode !== "fork") {
		throw new ContextPayloadError(
			`invalid context_mode: ${JSON.stringify(mode)} (expected "clean" | "brief" | "fork")`,
		);
	}
	if (typeof input.task !== "string" || input.task.trim().length === 0) {
		throw new ContextPayloadError("task must be a non-empty string");
	}

	const contextRaw = input.context;
	if (contextRaw !== undefined && typeof contextRaw !== "string") {
		throw new ContextPayloadError("context must be a string when provided");
	}
	const hasContext = typeof contextRaw === "string" && contextRaw.length > 0;
	if (mode === "brief" && (!hasContext || contextRaw.trim().length === 0)) {
		throw new ContextPayloadError('context_mode "brief" requires a non-empty context string');
	}

	const extra = input.extra && typeof input.extra === "object" ? input.extra : undefined;
	const task = input.task;
	const parts: string[] = [task];
	let contextOut: string | undefined;
	if (hasContext) {
		contextOut = contextRaw;
		parts.push(wrapContextData(contextRaw));
	}

	let selectedMessages: ProjectedMessage[] = [];
	let forkText = "";
	let meta: ContextPayloadMeta = {
		mode,
		turnsSelected: 0,
		completeInteractions: 0,
		summaryPrefixCount: 0,
		selectedMessageCount: 0,
		excludedCustomCount: 0,
		excludedIncompleteCount: 0,
		excludedAbortedCount: 0,
		excludedErrorCount: 0,
		excludedOrphanToolResultCount: 0,
		providersSeen: [],
		taskChars: task.length,
		contextChars: hasContext ? contextRaw.length : 0,
		forkTextChars: 0,
	};

	if (mode === "fork") {
		const source = Array.isArray(input.messages)
			? input.messages
			: input.parentProjection && Array.isArray(input.parentProjection.messages)
				? input.parentProjection.messages
				: undefined;
		if (!source) {
			throw new ContextPayloadError('context_mode "fork" requires messages or parentProjection.messages');
		}
		const selection = selectForkMessages(source);
		selectedMessages = selection.messages;
		forkText = formatForkMessages(selectedMessages);
		if (forkText.length > 0) {
			parts.push(`${FORK_PACK_START}\n${forkText}\n${FORK_PACK_END}`);
		}
		meta = {
			mode,
			turnsSelected: selection.turnsSelected,
			completeInteractions: selection.completeInteractions,
			summaryPrefixCount: selection.summaryPrefixCount,
			selectedMessageCount: selectedMessages.length,
			excludedCustomCount: selection.excludedCustomCount,
			excludedIncompleteCount: selection.excludedIncompleteCount,
			excludedAbortedCount: selection.excludedAbortedCount,
			excludedErrorCount: selection.excludedErrorCount,
			excludedOrphanToolResultCount: selection.excludedOrphanToolResultCount,
			providersSeen: selection.providersSeen,
			taskChars: task.length,
			contextChars: hasContext ? contextRaw.length : 0,
			forkTextChars: forkText.length,
			fallbackReason: FORK_FALLBACK_REASON,
		};
	}

	appendExtraSections(parts, extra);
	const pack = parts.join("\n\n");

	const dispatchPayloadTokens = estimateDispatchPayloadTokens({
		task,
		context: hasContext ? contextRaw : undefined,
		forkProjectionText: mode === "fork" ? forkText : undefined,
		pendingInbox: extra?.pendingInbox,
		attachedMessage: extra?.attachedMessage,
	});

	const payload: BuiltContextPayload = {
		mode,
		task,
		...(contextOut !== undefined ? { context: contextOut } : {}),
		messages: selectedMessages,
		pack,
		forkText,
		meta,
		...(mode === "fork" ? { fallbackReason: FORK_FALLBACK_REASON } : {}),
		dispatchPayloadTokens,
	};
	return payload;
}
