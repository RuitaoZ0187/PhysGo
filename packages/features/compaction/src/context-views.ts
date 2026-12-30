/**
 * Read-only context three-view statistics (pure module; no UI, no command
 * registration, no automatic compaction).
 *
 * Views are intentionally separate; their numbers are never mixed or summed:
 *  1. rawBranch — evidence view over getBranch() (includes shadowed raw and
 *     derived entries; NOT what the model receives).
 *  2. activeProjection — estimate over buildSessionProjection().messages
 *     (compaction-aware, context_edit applied; what Pi actively projects).
 *  3. providerUsage — public getContextUsage() result or unknown (`?`).
 *
 * Estimate categories (all chars/4 heuristic, documented in CATEGORY_DEFINITIONS;
 * per-leaf rounding uses Math.ceil so component sums equal category totals):
 *   T_text = user text + assistant visible text + assistant thinking
 *   T_tool = assistant tool-call names+arguments + toolResult content
 *   T_fixed = current replayed system prompt/tools + custom/injected messages
 *             + compaction/branch summaries + bash executions + media estimates
 * Images are estimated as 4800 chars. Signatures are metadata and are never
 * counted.
 *
 * The Pi-facing imports are intentionally replaced by local pure functions so
 * this feature stays host-neutral: `estimateMessageTokens` matches the Pi
 * chars/4/Math.ceil estimator, and `getCurrentSystemMessage` replays system
 * prompt content/sections/tools without depending on Pi packages.
 */

export const ESTIMATE_METHOD = "chars/4 per leaf (Math.ceil; images=4800 chars; Pi estimateTokens semantics)";

export const CONTEXT_VIEW_SOURCES = Object.freeze({
	rawBranch: "pi.sessionManager.getBranch",
	activeProjection: "pi.sessionManager.buildSessionProjection",
	providerUsage: "pi.getContextUsage",
});

export const CATEGORY_DEFINITIONS = Object.freeze({
	T_text:
		"user text + assistant visible text + assistant thinking (thinking excluded from recall, counted here as protected body estimate)",
	T_tool: "assistant tool-call names+arguments + toolResult content (text and image estimate)",
	T_fixed:
		"current replayed system prompt/tools + custom/injected messages + compaction/branch summaries + bash executions + media estimates",
});

const IMAGE_CHARS = 4800;

export interface ContentBlock {
	type?: string;
	text?: string;
	[key: string]: unknown;
}

export interface ContextUsage {
	tokens?: number | null;
	contextWindow?: number;
	percent?: number | null;
}

export interface SessionEntry {
	type?: string;
	id?: string;
	message?: unknown;
	summary?: unknown;
	content?: unknown;
	firstKeptEntryId?: string;
	targetId?: string;
	[key: string]: unknown;
}

export interface SessionProjection {
	entries?: unknown[];
	messages?: unknown[];
	[key: string]: unknown;
}

export interface ToolDeclaration {
	name: string;
	[key: string]: unknown;
}

export interface TranscriptMessage {
	role: string;
	content?: unknown;
	sections?: Record<string, string | null>;
	toolsAdded?: readonly ToolDeclaration[];
	toolsRemoved?: readonly { name: string; [key: string]: unknown }[];
	timestamp?: number;
	[key: string]: unknown;
}

export interface SynthesizedSystemMessage {
	role: "system";
	content: string;
	sections?: Record<string, string>;
	toolsAdded?: ToolDeclaration[];
	timestamp: number;
	[key: string]: unknown;
}

export interface EstimateMessage {
	role: string;
	content?: unknown;
	sections?: Record<string, string | null | undefined> | null;
	toolsAdded?: unknown;
	summary?: string;
	command?: string;
	output?: string;
	excludeFromContext?: boolean;
	[key: string]: unknown;
}

export interface ViewOptions {
	generation?: unknown;
	capturedAt?: unknown;
	usageGeneration?: unknown;
}

export interface BuildContextViewsInput {
	branchEntries?: unknown;
	projection?: unknown;
	sessionManager?: {
		getBranch?: () => unknown;
		buildSessionProjection?: () => unknown;
	} | null;
	usage?: unknown;
	usageGeneration?: unknown;
	getContextUsage?: () => unknown;
	generation?: unknown;
	capturedAt?: unknown;
	[key: string]: unknown;
}

interface CharCounts {
	text: { user: number; assistantText: number; assistantThinking: number };
	tool: { toolCalls: number; toolResults: number };
	fixed: { customMessages: number; summaries: number; bashExecution: number; media: number };
}

const EMPTY_CHARS = (): CharCounts => ({
	text: { user: 0, assistantText: 0, assistantThinking: 0 },
	tool: { toolCalls: 0, toolResults: 0 },
	fixed: { customMessages: 0, summaries: 0, bashExecution: 0, media: 0 },
});

function estimateTextAndImageContentChars(content: unknown): number {
	if (typeof content === "string") {
		return content.length;
	}

	let chars = 0;
	for (const block of content as { type?: string; text?: string }[]) {
		if (block.type === "text" && block.text) {
			chars += block.text.length;
		} else if (block.type === "image") {
			chars += IMAGE_CHARS;
		}
	}
	return chars;
}

/** Pure equivalent of Pi's `estimateTokens` (chars/4 with Math.ceil). */
export function estimateMessageTokens(message: EstimateMessage): number {
	let chars = 0;

	switch (message.role) {
		case "system":
			chars = estimateTextAndImageContentChars(message.content);
			if (message.sections) {
				for (const section of Object.values(message.sections)) {
					if (section) chars += section.length;
				}
			}
			if (message.toolsAdded) chars += (JSON.stringify(message.toolsAdded) as string).length;
			return Math.ceil(chars / 4);
		case "user":
			return Math.ceil(estimateTextAndImageContentChars(message.content) / 4);
		case "assistant": {
			for (const block of message.content as {
				type?: string;
				text?: string;
				thinking?: string;
				name?: string;
				arguments?: unknown;
			}[]) {
				if (block.type === "text") {
					chars += (block.text as string).length;
				} else if (block.type === "thinking") {
					chars += (block.thinking as string).length;
				} else if (block.type === "toolCall") {
					chars += (block.name as string).length + (JSON.stringify(block.arguments) as string).length;
				}
			}
			return Math.ceil(chars / 4);
		}
		case "custom":
		case "toolResult":
			return Math.ceil(estimateTextAndImageContentChars(message.content) / 4);
		case "bashExecution":
			if (message.excludeFromContext) return 0;
			chars = (message.command as string).length + (message.output as string).length;
			return Math.ceil(chars / 4);
		case "branchSummary":
		case "compactionSummary":
			chars = (message.summary as string).length;
			return Math.ceil(chars / 4);
	}

	return 0;
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	return (content as { type?: string; text?: string }[])
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
}

function isSystemMessage(message: { role: string }): message is TranscriptMessage {
	return message.role === "system";
}

function getCurrentTools(messages: readonly { role: string }[]): ToolDeclaration[] {
	const tools = new Map<string, ToolDeclaration>();
	for (const message of messages) {
		if (!isSystemMessage(message)) continue;
		for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
		for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
	}
	return [...tools.values()];
}

/** Pure equivalent of Pi's transcript system-message replay. */
export function getCurrentSystemMessage(messages: readonly { role: string }[]): SynthesizedSystemMessage | undefined {
	const content: string[] = [];
	const sections = new Map<string, string>();
	let timestamp: number | undefined;
	for (const message of messages) {
		if (!isSystemMessage(message)) continue;
		timestamp ??= message.timestamp;
		const text = contentText(message.content);
		if (text.length > 0) content.push(text);
		for (const [name, value] of Object.entries(message.sections ?? {})) {
			if (value === null) sections.delete(name);
			else sections.set(name, value);
		}
	}
	const tools = getCurrentTools(messages);
	if (timestamp === undefined && tools.length === 0) return undefined;
	return {
		role: "system",
		content: content.join("\n\n"),
		...(sections.size > 0 ? { sections: Object.fromEntries(sections) } : {}),
		...(tools.length > 0 ? { toolsAdded: tools } : {}),
		timestamp: timestamp ?? 0,
	};
}

function charsFromContent(content: unknown): { text: number; media: number } {
	if (typeof content === "string") return { text: content.length, media: 0 };
	if (!Array.isArray(content)) return { text: 0, media: 0 };
	let text = 0;
	let media = 0;
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const blockRecord = block as { type?: unknown; text?: unknown };
		if (blockRecord.type === "text" && typeof blockRecord.text === "string") text += blockRecord.text.length;
		else if (blockRecord.type === "image") media += IMAGE_CHARS;
	}
	return { text, media };
}

function addMessageToChars(message: unknown, chars: CharCounts): void {
	if (!message || typeof message !== "object") return;
	const messageRecord = message as Record<string, any>;
	switch (messageRecord.role) {
		case "user": {
			const { text, media } = charsFromContent(messageRecord.content);
			chars.text.user += text;
			chars.fixed.media += media;
			break;
		}
		case "assistant": {
			const content = Array.isArray(messageRecord.content) ? messageRecord.content : [];
			for (const block of content) {
				if (!block || typeof block !== "object") continue;
				if (block.type === "text" && typeof block.text === "string") {
					chars.text.assistantText += block.text.length;
				} else if (block.type === "thinking") {
					// Only visible thinking text is estimated; signatures/encrypted payloads are metadata.
					if (typeof block.thinking === "string") chars.text.assistantThinking += block.thinking.length;
				} else if (block.type === "toolCall" && typeof block.name === "string") {
					let argsText: any = "{}";
					try {
						argsText = JSON.stringify(block.arguments ?? {});
					} catch {
						argsText = "";
					}
					chars.tool.toolCalls += block.name.length + argsText.length;
				}
			}
			break;
		}
		case "toolResult": {
			const { text, media } = charsFromContent(messageRecord.content);
			chars.tool.toolResults += text + media;
			break;
		}
		case "custom": {
			const { text, media } = charsFromContent(messageRecord.content);
			chars.fixed.customMessages += text + media;
			break;
		}
		case "bashExecution": {
			if (messageRecord.excludeFromContext === true) break;
			const command = typeof messageRecord.command === "string" ? messageRecord.command.length : 0;
			const output = typeof messageRecord.output === "string" ? messageRecord.output.length : 0;
			chars.fixed.bashExecution += command + output;
			break;
		}
		case "compactionSummary":
		case "branchSummary": {
			if (typeof messageRecord.summary === "string") chars.fixed.summaries += messageRecord.summary.length;
			break;
		}
		default:
			break;
	}
}

function tokensFromChars(chars: CharCounts, systemTokens = 0) {
	const text = {
		user: Math.ceil(chars.text.user / 4),
		assistantText: Math.ceil(chars.text.assistantText / 4),
		assistantThinking: Math.ceil(chars.text.assistantThinking / 4),
	};
	const tool = {
		toolCalls: Math.ceil(chars.tool.toolCalls / 4),
		toolResults: Math.ceil(chars.tool.toolResults / 4),
	};
	const fixed = {
		system: Math.max(0, systemTokens),
		customMessages: Math.ceil(chars.fixed.customMessages / 4),
		summaries: Math.ceil(chars.fixed.summaries / 4),
		bashExecution: Math.ceil(chars.fixed.bashExecution / 4),
		media: Math.ceil(chars.fixed.media / 4),
	};
	const tText = text.user + text.assistantText + text.assistantThinking;
	const tTool = tool.toolCalls + tool.toolResults;
	const tFixed = fixed.system + fixed.customMessages + fixed.summaries + fixed.bashExecution + fixed.media;
	return {
		tokens: { tText, tTool, tFixed, total: tText + tTool + tFixed },
		breakdown: { tText: text, tTool: tool, tFixed: fixed },
	};
}

function normalizedGeneration(generation: unknown): number | null {
	return typeof generation === "number" && Number.isInteger(generation) && generation >= 0 ? generation : null;
}

function normalizedCapturedAt(capturedAt: unknown): number | null {
	return typeof capturedAt === "number" && Number.isFinite(capturedAt) ? capturedAt : null;
}

interface MetaFields {
	source: string | null | undefined;
	estimated?: unknown;
	unknown?: unknown;
	generation?: unknown;
	capturedAt?: unknown;
	reason?: string;
	extra?: Record<string, unknown>;
}

function metaFor({
	source,
	estimated = true,
	unknown = false,
	generation = null,
	capturedAt = null,
	reason = undefined,
	extra = {},
}: MetaFields) {
	const gen = normalizedGeneration(generation);
	const at = normalizedCapturedAt(capturedAt);
	return {
		source,
		estimated,
		unknown,
		generation: gen,
		capturedAt: at,
		freshness: {
			snapshot: unknown ? "unknown" : "current_call",
			generation: gen,
			capturedAt: at,
		},
		...(reason ? { reason } : {}),
		...extra,
	};
}

function unavailableView(
	view: string,
	source: string,
	generation: unknown,
	capturedAt: unknown,
	reason: string,
	extra: Record<string, unknown> = {},
) {
	return {
		view,
		...metaFor({ source, unknown: true, generation, capturedAt, reason }),
		tokens: { tText: null, tTool: null, tFixed: null, total: null },
		displayTotal: "?",
		error: { code: "VIEW_UNAVAILABLE", reason },
		...extra,
	};
}

function shadowAndEditIds(branchEntries: any[]) {
	let compactionIndex = -1;
	let compaction: any = null;
	for (let index = 0; index < branchEntries.length; index += 1) {
		if (branchEntries[index]?.type === "compaction") {
			compaction = branchEntries[index];
			compactionIndex = index;
		}
	}
	const shadowed = new Set<string>();
	if (compaction) {
		let firstKeptIndex = -1;
		for (let index = 0; index < compactionIndex; index += 1) {
			if (branchEntries[index]?.id === compaction.firstKeptEntryId) {
				firstKeptIndex = index;
				break;
			}
		}
		const stop = firstKeptIndex >= 0 ? firstKeptIndex : compactionIndex;
		for (let index = 0; index < stop; index += 1) {
			if (typeof branchEntries[index]?.id === "string") shadowed.add(branchEntries[index].id);
		}
	}
	const editedTargets = new Set<string>();
	for (const entry of branchEntries) {
		if (entry?.type === "context_edit" && typeof entry.targetId === "string") editedTargets.add(entry.targetId);
	}
	return { shadowed, editedTargets };
}

export function buildRawBranchView(branchEntries: unknown, options: ViewOptions = {}) {
	const generation = options.generation;
	const capturedAt = options.capturedAt;
	if (!Array.isArray(branchEntries)) {
		return unavailableView(
			"raw_branch_evidence",
			CONTEXT_VIEW_SOURCES.rawBranch,
			generation,
			capturedAt,
			"branch_unavailable",
		);
	}
	const chars = EMPTY_CHARS();
	const shadowChars = EMPTY_CHARS();
	let systemTokens = 0;
	let shadowSystemTokens = 0;
	const byType: Record<string, number> = {};
	const messageRoles: Record<string, number> = {};
	const { shadowed, editedTargets } = shadowAndEditIds(branchEntries);
	let rawEntries = 0;

	for (const entry of branchEntries) {
		if (!entry || typeof entry !== "object") continue;
		rawEntries += 1;
		byType[entry.type as string] = (byType[entry.type as string] ?? 0) + 1;
		const isShadowed = typeof entry.id === "string" && (shadowed.has(entry.id) || editedTargets.has(entry.id));
		if (entry.type === "message") {
			const role = typeof entry.message?.role === "string" ? entry.message.role : "unknown";
			messageRoles[role] = (messageRoles[role] ?? 0) + 1;
			if (role === "system") {
				try {
					const estimate = estimateMessageTokens(entry.message);
					const tokens = Number.isFinite(estimate) ? estimate : 0;
					systemTokens += tokens;
					if (isShadowed) shadowSystemTokens += tokens;
				} catch {
					// missing/malformed system message contributes 0 tokens
				}
			} else {
				addMessageToChars(entry.message, chars);
				if (isShadowed) addMessageToChars(entry.message, shadowChars);
			}
		} else if (entry.type === "compaction" || entry.type === "branch_summary") {
			const summary = typeof entry.summary === "string" ? entry.summary : "";
			chars.fixed.summaries += summary.length;
			if (isShadowed) shadowChars.fixed.summaries += summary.length;
		} else if (entry.type === "custom_message") {
			const content = entry.content ?? [];
			const { text, media } = charsFromContent(content);
			chars.fixed.customMessages += text + media;
			if (isShadowed) shadowChars.fixed.customMessages += text + media;
		} else {
			// context_edit, custom, label, usage, model/thinking changes are metadata:
			// zero context tokens in this evidence estimate.
		}
	}

	const classified = tokensFromChars(chars, systemTokens);
	const shadowClassified = tokensFromChars(shadowChars, shadowSystemTokens);
	return {
		view: "raw_branch_evidence",
		...metaFor({ source: CONTEXT_VIEW_SOURCES.rawBranch, generation, capturedAt }),
		tokens: classified.tokens,
		breakdown: classified.breakdown,
		shadowed: {
			entries: [...shadowed, ...editedTargets].filter((id, index, all) => all.indexOf(id) === index).length,
			tokens: shadowClassified.tokens,
			note: "entries shadowed by latest compaction or replaced by context_edit; included in raw tokens above",
		},
		entries: {
			total: rawEntries,
			byType,
			messageRoles,
			shadowedByCompaction: shadowed.size,
			replacedByContextEdit: editedTargets.size,
		},
		method: ESTIMATE_METHOD,
		definitions: CATEGORY_DEFINITIONS,
		notes: [
			"Raw branch evidence view over getBranch(): includes shadowed raw originals and derived entries; NOT the model request projection.",
			"Raw system messages are estimated per raw entry (not replayed); use activeProjection for request-equivalent system/tools overhead.",
			"Do not sum or compare rawBranch totals with activeProjection/providerUsage as if they were one number.",
		],
	};
}

export function buildActiveProjectionView(projection: unknown, options: ViewOptions = {}) {
	const generation = options.generation;
	const capturedAt = options.capturedAt;
	if (!projection || typeof projection !== "object") {
		return unavailableView(
			"active_projection",
			CONTEXT_VIEW_SOURCES.activeProjection,
			generation,
			capturedAt,
			"projection_unavailable",
		);
	}
	const projectionData = projection as { messages?: unknown; entries?: unknown };
	if (!Array.isArray(projectionData.messages)) {
		return unavailableView(
			"active_projection",
			CONTEXT_VIEW_SOURCES.activeProjection,
			generation,
			capturedAt,
			"projection_unavailable",
		);
	}
	const messages = projectionData.messages as any[];
	let systemTokens = 0;
	try {
		const currentSystem = getCurrentSystemMessage(messages);
		if (currentSystem) {
			const estimate = estimateMessageTokens(currentSystem);
			if (Number.isFinite(estimate)) systemTokens = estimate;
		}
	} catch {
		systemTokens = 0;
	}
	const chars = EMPTY_CHARS();
	let nonSystemMessages = 0;
	for (const message of messages) {
		if (!message || typeof message !== "object") continue;
		if (message.role === "system") continue; // replayed once above to avoid double-counting deltas
		nonSystemMessages += 1;
		addMessageToChars(message, chars);
	}
	const classified = tokensFromChars(chars, systemTokens);
	return {
		view: "active_projection",
		...metaFor({ source: CONTEXT_VIEW_SOURCES.activeProjection, generation, capturedAt }),
		tokens: classified.tokens,
		breakdown: classified.breakdown,
		entries: {
			projectedEntries: Array.isArray(projectionData.entries) ? projectionData.entries.length : 0,
			messages: messages.length,
			nonSystemMessages,
		},
		method: ESTIMATE_METHOD,
		definitions: CATEGORY_DEFINITIONS,
		notes: [
			"Active model context projection from buildSessionProjection(): compaction shadows applied and latest context_edit replacements/omissions applied.",
			"System messages are replayed with Pi getCurrentSystemMessage() and estimated once (prompt sections + tool declarations).",
			"Estimate only; providerUsage is the separate Pi public usage view.",
		],
	};
}

export function buildProviderUsageView(usage: unknown, options: ViewOptions = {}) {
	const generation = normalizedGeneration(options.generation);
	const capturedAt = normalizedCapturedAt(options.capturedAt);
	const usageGeneration =
		typeof options.usageGeneration === "number" && Number.isInteger(options.usageGeneration)
			? options.usageGeneration
			: null;
	const baseNote =
		"Pi getContextUsage() is a Pi-computed estimate/total (last valid assistant usage + trailing estimate, or chars/4 estimate; null after compaction before next response). No public API exposes a raw provider request token count; this value is never mixed with raw/active estimates.";

	if (usageGeneration !== null && generation !== null && usageGeneration !== generation) {
		return {
			view: "provider_usage",
			...metaFor({
				source: CONTEXT_VIEW_SOURCES.providerUsage,
				estimated: true,
				unknown: true,
				generation,
				capturedAt,
				reason: "stale_generation",
			}),
			total: null,
			contextWindow: null,
			percent: null,
			displayTotal: "?",
			providerActual: false,
			kind: "pi_public_api_usage_view",
			note: baseNote,
			stale: true,
		};
	}
	if (usage === undefined || usage === null || typeof usage !== "object") {
		return {
			view: "provider_usage",
			...metaFor({
				source: CONTEXT_VIEW_SOURCES.providerUsage,
				estimated: true,
				unknown: true,
				generation,
				capturedAt,
				reason: "api_unavailable",
			}),
			total: null,
			contextWindow: null,
			percent: null,
			displayTotal: "?",
			providerActual: false,
			kind: "pi_public_api_usage_view",
			note: baseNote,
		};
	}
	const usageRecord = usage as { tokens?: unknown; contextWindow?: unknown; percent?: unknown };
	const contextWindow =
		typeof usageRecord.contextWindow === "number" &&
		Number.isFinite(usageRecord.contextWindow) &&
		usageRecord.contextWindow > 0
			? usageRecord.contextWindow
			: null;
	const tokensRaw = usageRecord.tokens;
	const tokensKnown = typeof tokensRaw === "number" && Number.isFinite(tokensRaw) && tokensRaw >= 0;
	if (!tokensKnown || contextWindow === null) {
		const reason =
			tokensRaw === null ? "tokens_null" : contextWindow === null ? "context_window_unknown" : "tokens_invalid";
		return {
			view: "provider_usage",
			...metaFor({
				source: CONTEXT_VIEW_SOURCES.providerUsage,
				estimated: true,
				unknown: true,
				generation,
				capturedAt,
				reason,
			}),
			total: null,
			contextWindow,
			percent: null,
			displayTotal: "?",
			providerActual: false,
			kind: "pi_public_api_usage_view",
			note: baseNote,
		};
	}
	const percent =
		typeof usageRecord.percent === "number" && Number.isFinite(usageRecord.percent) ? usageRecord.percent : null;
	return {
		view: "provider_usage",
		...metaFor({
			source: CONTEXT_VIEW_SOURCES.providerUsage,
			estimated: true,
			unknown: false,
			generation,
			capturedAt,
		}),
		total: tokensRaw as number,
		contextWindow,
		percent,
		displayTotal: String(tokensRaw),
		providerActual: false,
		kind: "pi_public_api_usage_view",
		note: baseNote,
	};
}

export function buildContextViews(input: BuildContextViewsInput = {}) {
	const generation = normalizedGeneration(input.generation);
	const capturedAt = normalizedCapturedAt(input.capturedAt);
	const sessionManager = input.sessionManager;

	let branchEntries: any = input.branchEntries;
	let branchError: string | null = null;
	if (!Array.isArray(branchEntries)) {
		if (sessionManager && typeof sessionManager.getBranch === "function") {
			try {
				branchEntries = sessionManager.getBranch();
			} catch {
				branchError = "getBranch_threw";
			}
		} else {
			branchError = "getBranch_unavailable";
		}
	}
	let projection: any = input.projection;
	let projectionError: string | null = null;
	if (!projection || !Array.isArray(projection.messages)) {
		if (sessionManager && typeof sessionManager.buildSessionProjection === "function") {
			try {
				projection = sessionManager.buildSessionProjection();
			} catch {
				projectionError = "buildSessionProjection_threw";
			}
		} else {
			projectionError = "buildSessionProjection_unavailable";
		}
	}

	const rawBranch = branchError
		? unavailableView("raw_branch_evidence", CONTEXT_VIEW_SOURCES.rawBranch, generation, capturedAt, branchError)
		: buildRawBranchView(branchEntries, { generation, capturedAt });
	const activeProjection = projectionError
		? unavailableView(
				"active_projection",
				CONTEXT_VIEW_SOURCES.activeProjection,
				generation,
				capturedAt,
				projectionError,
			)
		: buildActiveProjectionView(projection, { generation, capturedAt });

	let usage: unknown;
	let usageReason: string | null = null;
	if (Object.hasOwn(input, "usage")) {
		usage = input.usage;
	} else if (typeof input.getContextUsage === "function") {
		try {
			usage = input.getContextUsage();
		} catch {
			usage = undefined;
			usageReason = "api_threw";
		}
	} else {
		usageReason = "api_unavailable";
	}
	const providerUsage: any = buildProviderUsageView(usage, {
		generation,
		capturedAt,
		usageGeneration: input.usageGeneration,
	});
	if (usageReason && providerUsage.unknown) providerUsage.reason = usageReason;

	return {
		generation,
		capturedAt,
		views: { rawBranch, activeProjection, providerUsage },
		rawBranch,
		activeProjection,
		providerUsage,
		notes: [
			"Three separate views, never mixed: rawBranch (evidence), activeProjection (Pi model-context projection estimate), providerUsage (Pi public API usage total or unknown '?').",
			"All numeric estimates carry estimated/source/freshness/generation; unknown provider usage is null/'?' and never 0 or a stale value.",
		],
	};
}
