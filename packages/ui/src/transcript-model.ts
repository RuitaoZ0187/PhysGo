/**
 * Pure transcript model + visibility projection + TurnFold state machine for physgo-ui.
 *
 * Shared data core for main chat, subagent detail, discuss replay and any
 * future transcript surface. No Pi imports, no Node/fs APIs, no ANSI rendering,
 * no side effects, no fabricated metrics: counts/timings/status only come from
 * the normalized input entries.
 *
 * Layers:
 *   L0 turn (user + final answer + collapsed process summary)
 *   L1 process blocks (thinking / intermediateText / toolGroup) + independent blocks
 *   L2 tool rows inside a toolGroup
 *   L3 tool detail (command/output/diff/error) inside a tool row
 *
 * H-03: render/select/copy/expand/replay/preview must use projectTranscript()
 * with `showThinking: false` when thinking is hidden. Hidden thinking nodes keep
 * only a structural key and the hidden placeholder label; text, char counts,
 * excerpts and durations are stripped from the projected document.
 */

import { codePointLength, stripAnsi } from "./text.ts";

export const TOOL_CATEGORIES = ["read", "search", "list", "bash", "edit", "write", "other"] as const;
export type ToolCategory = (typeof TOOL_CATEGORIES)[number];

export const TOOL_STATUSES = ["running", "success", "error", "cancelled", "pending"] as const;
export type ToolStatus = (typeof TOOL_STATUSES)[number];

export const TURN_STATUSES = ["running", "done", "error", "aborted"] as const;
export type TurnStatus = (typeof TURN_STATUSES)[number];

export const THINKING_STATUSES = ["streaming", "done"] as const;
export type ThinkingStatus = (typeof THINKING_STATUSES)[number];

export const ASSISTANT_MARKERS = ["final", "intermediate"] as const;
export type AssistantMarker = (typeof ASSISTANT_MARKERS)[number];

export const HIDDEN_THINKING_LABEL = "思考（已隐藏）";
export const HIDDEN_THINKING_LABEL_KEY = "transcript.thinkingHidden";
export const STANDALONE_SCOPE = "@standalone";

const FAILURE_STATUSES: ReadonlySet<string> = new Set([
	"error",
	"failed",
	"aborted",
	"cancelled",
	"stopped",
	"killed",
	"interrupted",
]);

// ---------------------------------------------------------------------------
// Normalized input entries
// ---------------------------------------------------------------------------

export interface ToolDiffStats {
	readonly added: number;
	readonly removed: number;
}

export interface TranscriptTruncation {
	readonly shownLines?: number;
	readonly totalLines?: number;
	readonly remainingLines?: number;
	readonly fullLength?: number;
}

export interface ToolDetailObject {
	readonly kind?: string;
	readonly text?: string;
	readonly result?: string;
	readonly command?: string;
	readonly output?: string;
	readonly content?: string;
	readonly diff?: string;
	readonly unified?: string;
	readonly patch?: string;
	readonly before?: string;
	readonly after?: string;
	readonly exitCode?: number;
	readonly error?: string;
	readonly stderr?: string;
	readonly stdout?: string;
	readonly lines?: readonly string[];
	readonly data?: unknown;
	readonly [key: string]: unknown;
}

export type ToolDetails = string | ToolDetailObject;

export interface EntryBase {
	readonly id?: string;
	readonly turnId?: string | null;
	readonly at?: number;
	readonly standalone?: boolean;
	readonly turnStatus?: TurnStatus;
	readonly turnStartedAt?: number;
	readonly turnEndedAt?: number;
	readonly turnDurationMs?: number;
}

export interface UserEntry extends EntryBase {
	readonly type: "user";
	readonly text: string;
}

export interface AssistantEntry extends EntryBase {
	readonly type: "assistant";
	readonly text: string;
	readonly marker?: AssistantMarker;
	readonly final?: boolean;
	readonly intermediate?: boolean;
	readonly toolCallIds?: readonly string[];
	readonly toolCalls?: readonly unknown[];
	readonly hasToolCall?: boolean;
	readonly streaming?: boolean;
}

export interface ThinkingEntry extends EntryBase {
	readonly type: "thinking";
	readonly text: string;
	readonly streaming?: boolean;
	readonly status?: ThinkingStatus;
	readonly durationMs?: number;
	readonly charCount?: number;
}

export interface ToolEntry extends EntryBase {
	readonly type: "tool";
	readonly callId: string;
	readonly toolName: string;
	readonly category?: ToolCategory | string;
	readonly target?: string;
	readonly summary?: string;
	readonly status: ToolStatus | string;
	readonly durationMs?: number;
	readonly diffStats?: ToolDiffStats;
	readonly details?: ToolDetails;
	readonly result?: string;
	readonly error?: string;
	readonly truncated?: boolean | TranscriptTruncation;
}

export interface CompactionEntry extends EntryBase {
	readonly type: "compaction";
	readonly text?: string;
	readonly summary?: string;
	readonly beforeTokens?: number;
	readonly afterTokens?: number;
	readonly durationMs?: number;
}

export interface NoticeEntry extends EntryBase {
	readonly type: "notice";
	readonly noticeKind?: string;
	readonly text?: string;
	readonly status?: string;
	readonly jobId?: string;
	readonly jobName?: string;
	readonly command?: string;
	readonly exitCode?: number;
	readonly durationMs?: number;
	readonly dedupeKey?: string;
	readonly output?: string;
	readonly error?: string;
}

export interface SystemEntry extends EntryBase {
	readonly type: "system";
	readonly text: string;
	readonly status?: string;
}

export interface CustomEntry extends EntryBase {
	readonly type: "custom";
	readonly text?: string;
	readonly customType?: string;
	readonly data?: unknown;
	readonly status?: string;
}

export type TranscriptEntry =
	| UserEntry
	| AssistantEntry
	| ThinkingEntry
	| ToolEntry
	| CompactionEntry
	| NoticeEntry
	| SystemEntry
	| CustomEntry;

// ---------------------------------------------------------------------------
// Transcript document model
// ---------------------------------------------------------------------------

export interface UserMessage {
	readonly kind: "user";
	readonly text: string;
	readonly id?: string;
	readonly at?: number;
}

export interface ThinkingBlock {
	readonly kind: "thinking";
	readonly key: string;
	readonly id?: string;
	readonly status?: ThinkingStatus;
	readonly streaming?: boolean;
	readonly text?: string;
	readonly durationMs?: number;
	readonly charCount?: number;
	readonly hidden?: boolean;
	readonly hiddenLabel?: string;
	readonly hiddenLabelKey?: string;
}

export interface IntermediateTextBlock {
	readonly kind: "intermediateText";
	readonly key: string;
	readonly id?: string;
	readonly text: string;
	readonly at?: number;
}

export interface ToolNode {
	readonly kind: "tool";
	readonly key: string;
	readonly callId: string;
	readonly toolName: string;
	readonly category: ToolCategory;
	readonly target?: string;
	readonly summary?: string;
	readonly status: ToolStatus;
	readonly durationMs?: number;
	readonly diffStats?: ToolDiffStats;
	readonly details?: ToolDetails;
	readonly result?: string;
	readonly error?: string;
	readonly truncated?: boolean | TranscriptTruncation;
}

export interface ToolGroupBlock {
	readonly kind: "toolGroup";
	readonly key: string;
	readonly tools: readonly ToolNode[];
	readonly toolCount: number;
	readonly categoryCounts: Readonly<Partial<Record<ToolCategory, number>>>;
	readonly failureCount: number;
	readonly interruptedCount: number;
	readonly runningCount: number;
	readonly durationMs?: number;
}

export type ProcessBlock = ThinkingBlock | IntermediateTextBlock | ToolGroupBlock;

export interface FinalAnswerBlock {
	readonly kind: "finalAnswer";
	readonly key: "finalAnswer";
	readonly text: string;
	readonly id?: string;
	readonly at?: number;
}

export interface CompactionBlock {
	readonly kind: "compaction";
	readonly key: string;
	readonly id?: string;
	readonly text?: string;
	readonly beforeTokens?: number;
	readonly afterTokens?: number;
	readonly durationMs?: number;
}

export interface NoticeBlock {
	readonly kind: "notice";
	readonly key: string;
	readonly id?: string;
	readonly noticeKind?: string;
	readonly text?: string;
	readonly status?: string;
	readonly jobId?: string;
	readonly jobName?: string;
	readonly command?: string;
	readonly exitCode?: number;
	readonly durationMs?: number;
	readonly dedupeKey?: string;
	readonly output?: string;
	readonly error?: string;
}

export interface SystemBlock {
	readonly kind: "system";
	readonly key: string;
	readonly id?: string;
	readonly text: string;
	readonly status?: string;
}

export interface CustomBlock {
	readonly kind: "custom";
	readonly key: string;
	readonly id?: string;
	readonly customType?: string;
	readonly text?: string;
	readonly data?: unknown;
	readonly status?: string;
}

export type IndependentBlock = CompactionBlock | NoticeBlock | SystemBlock | CustomBlock;

export interface TranscriptTurn {
	readonly kind: "turn";
	readonly turnId: string;
	readonly status: TurnStatus;
	readonly startedAt?: number;
	readonly endedAt?: number;
	readonly durationMs?: number;
	readonly user: UserMessage;
	readonly process: readonly ProcessBlock[];
	readonly finalAnswer?: FinalAnswerBlock;
	readonly independentBlocks: readonly IndependentBlock[];
}

export interface TranscriptDocument {
	readonly sessionId?: string;
	readonly turns: readonly TranscriptTurn[];
	readonly standaloneBlocks: readonly IndependentBlock[];
	readonly activeTurnId?: string;
}

export interface TurnTimingInput {
	readonly startedAt?: number;
	readonly endedAt?: number;
	readonly durationMs?: number;
}

export interface BuildTranscriptOptions {
	readonly sessionId?: string;
	readonly activeTurnId?: string;
	readonly turnStatuses?: Readonly<Record<string, TurnStatus>>;
	readonly turnTiming?: Readonly<Record<string, TurnTimingInput>>;
}

// ---------------------------------------------------------------------------
// Summaries (real counts / real durations only)
// ---------------------------------------------------------------------------

export interface ToolGroupStats {
	readonly toolCount: number;
	readonly categoryCounts: Readonly<Partial<Record<ToolCategory, number>>>;
	readonly failureCount: number;
	readonly interruptedCount: number;
	readonly runningCount: number;
	readonly durationMs?: number;
}

export interface TranscriptSummary {
	readonly turnId: string;
	readonly status: TurnStatus;
	readonly thinkingCount: number;
	readonly toolCount: number;
	readonly categoryCounts: Readonly<Partial<Record<ToolCategory, number>>>;
	readonly toolFailureCount: number;
	readonly noticeFailureCount: number;
	readonly failureCount: number;
	readonly interruptedCount: number;
	readonly aborted: boolean;
	readonly hasError: boolean;
	readonly errorMarkerVisible: true;
	readonly durationMs?: number;
}

// ---------------------------------------------------------------------------
// Small normalization helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function finiteNonNegative(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
	return value;
}

function isTurnStatus(value: unknown): value is TurnStatus {
	return typeof value === "string" && (TURN_STATUSES as readonly string[]).includes(value);
}

function isToolCategory(value: unknown): value is ToolCategory {
	return typeof value === "string" && (TOOL_CATEGORIES as readonly string[]).includes(value);
}

function isToolStatus(value: unknown): value is ToolStatus {
	return typeof value === "string" && (TOOL_STATUSES as readonly string[]).includes(value);
}

function normalizeToolStatus(value: unknown): ToolStatus {
	if (isToolStatus(value)) return value;
	if (value === "failed" || value === "failure") return "error";
	if (value === "completed" || value === "complete" || value === "done" || value === "ok") return "success";
	if (value === "stopped" || value === "killed" || value === "aborted" || value === "interrupted") return "cancelled";
	return "pending";
}

function deriveToolCategory(toolName: unknown): ToolCategory {
	const name = typeof toolName === "string" ? toolName.toLowerCase() : "";
	switch (name) {
		case "read":
		case "read_file":
		case "view":
			return "read";
		case "grep":
		case "find":
		case "search":
		case "glob":
			return "search";
		case "ls":
		case "list":
		case "list_dir":
			return "list";
		case "bash":
		case "shell":
		case "sh":
		case "terminal":
			return "bash";
		case "edit":
		case "patch":
		case "replace":
			return "edit";
		case "write":
		case "create":
		case "write_file":
			return "write";
		default:
			return "other";
	}
}

function normalizeCategory(category: unknown, toolName: unknown): ToolCategory {
	return isToolCategory(category) ? category : deriveToolCategory(toolName);
}

function normalizeDiffStats(value: unknown): ToolDiffStats | undefined {
	if (!isRecord(value)) return undefined;
	const added = finiteNonNegative(value.added);
	const removed = finiteNonNegative(value.removed);
	if (added === undefined || removed === undefined) return undefined;
	return { added, removed };
}

function normalizeTruncation(value: unknown): boolean | TranscriptTruncation | undefined {
	if (typeof value === "boolean") return value ? true : undefined;
	if (!isRecord(value)) return undefined;
	const shownLines = finiteNonNegative(value.shownLines);
	const totalLines = finiteNonNegative(value.totalLines);
	const remainingLines = finiteNonNegative(value.remainingLines);
	const fullLength = finiteNonNegative(value.fullLength);
	if (
		shownLines === undefined &&
		totalLines === undefined &&
		remainingLines === undefined &&
		fullLength === undefined
	) {
		return undefined;
	}
	const out: {
		shownLines?: number;
		totalLines?: number;
		remainingLines?: number;
		fullLength?: number;
	} = {};
	if (shownLines !== undefined) out.shownLines = shownLines;
	if (totalLines !== undefined) out.totalLines = totalLines;
	if (remainingLines !== undefined) out.remainingLines = remainingLines;
	if (fullLength !== undefined) out.fullLength = fullLength;
	return out;
}

function normalizeDetails(value: unknown): ToolDetails | undefined {
	if (typeof value === "string") return value;
	if (isRecord(value)) return { ...value } as ToolDetailObject;
	return undefined;
}

function normalizeNoticeIdentity(input: {
	readonly dedupeKey?: unknown;
	readonly jobId?: unknown;
}): string | undefined {
	const dedupeKey = nonEmptyString(input.dedupeKey);
	if (dedupeKey) return `d:${dedupeKey}`;
	const jobId = nonEmptyString(input.jobId);
	if (jobId) return `job:${jobId}`;
	return undefined;
}

/** Public helper: dedupe identity used for background job terminal notices. */
export function jobNoticeDedupeKey(jobId?: string, dedupeKey?: string): string | undefined {
	return normalizeNoticeIdentity({ jobId, dedupeKey });
}

function noticeFailureStatus(status: unknown): boolean {
	return typeof status === "string" && FAILURE_STATUSES.has(status.toLowerCase());
}

function isFailureNotice(block: NoticeBlock): boolean {
	return noticeFailureStatus(block.status);
}

function isToolProblem(tool: ToolNode): boolean {
	return tool.status === "error" || tool.status === "cancelled";
}

function toolFailed(tool: ToolNode): boolean {
	return tool.status === "error";
}

function buildCategoryCounts(tools: readonly ToolNode[]): Partial<Record<ToolCategory, number>> {
	const counts: Partial<Record<ToolCategory, number>> = {};
	for (const tool of tools) {
		counts[tool.category] = (counts[tool.category] ?? 0) + 1;
	}
	return counts;
}

function buildGroupDurationMs(tools: readonly ToolNode[]): number | undefined {
	if (tools.length === 0) return undefined;
	let total = 0;
	for (const tool of tools) {
		if (tool.durationMs === undefined) return undefined;
		total += tool.durationMs;
	}
	return total;
}

export function summarizeToolGroup(group: ToolGroupBlock): ToolGroupStats {
	const durationMs = group.durationMs;
	const base = {
		toolCount: group.toolCount,
		categoryCounts: group.categoryCounts,
		failureCount: group.failureCount,
		interruptedCount: group.interruptedCount,
		runningCount: group.runningCount,
	};
	return durationMs !== undefined ? { ...base, durationMs } : base;
}

function turnHasProblem(turn: TranscriptTurn): boolean {
	if (turn.status === "error" || turn.status === "aborted") return true;
	for (const block of turn.process) {
		if (block.kind === "toolGroup" && block.tools.some(isToolProblem)) return true;
	}
	for (const block of turn.independentBlocks) {
		if (block.kind === "notice" && isFailureNotice(block)) return true;
	}
	return false;
}

export function summarizeTurn(turn: TranscriptTurn): TranscriptSummary {
	let thinkingCount = 0;
	let toolCount = 0;
	let toolFailureCount = 0;
	let interruptedCount = 0;
	const categoryCounts: Partial<Record<ToolCategory, number>> = {};

	for (const block of turn.process) {
		if (block.kind === "thinking") {
			thinkingCount += 1;
			continue;
		}
		if (block.kind !== "toolGroup") continue;
		toolCount += block.toolCount;
		toolFailureCount += block.failureCount;
		interruptedCount += block.interruptedCount;
		for (const category of TOOL_CATEGORIES) {
			const count = block.categoryCounts[category];
			if (count !== undefined && count > 0) {
				categoryCounts[category] = (categoryCounts[category] ?? 0) + count;
			}
		}
	}

	let noticeFailureCount = 0;
	for (const block of turn.independentBlocks) {
		if (block.kind !== "notice") continue;
		if (isFailureNotice(block)) {
			noticeFailureCount += 1;
			if (
				block.status === "cancelled" ||
				block.status === "stopped" ||
				block.status === "killed" ||
				block.status === "interrupted"
			) {
				interruptedCount += 1;
			}
		}
	}

	const failureCount = toolFailureCount + noticeFailureCount;
	const aborted = turn.status === "aborted";
	const hasError = turnHasProblem(turn) || failureCount > 0;
	const base = {
		turnId: turn.turnId,
		status: turn.status,
		thinkingCount,
		toolCount,
		categoryCounts,
		toolFailureCount,
		noticeFailureCount,
		failureCount,
		interruptedCount,
		aborted,
		hasError,
		errorMarkerVisible: true as const,
	};
	return turn.durationMs !== undefined ? { ...base, durationMs: turn.durationMs } : base;
}

// ---------------------------------------------------------------------------
// Builder: normalized entries -> TranscriptDocument
// ---------------------------------------------------------------------------

interface RawItem {
	readonly entry: TranscriptEntry;
	readonly index: number;
}

interface RawTurn {
	readonly turnId: string;
	readonly user: UserEntry;
	readonly ordinal: number;
	readonly entries: RawItem[];
}

function isFinalAssistantEntry(entry: AssistantEntry): boolean {
	if (entry.marker === "intermediate") return false;
	if (entry.marker === "final") return true;
	if (entry.intermediate === true) return false;
	if (entry.final === true) return true;
	const hasToolCalls =
		entry.hasToolCall === true ||
		(Array.isArray(entry.toolCallIds) && entry.toolCallIds.length > 0) ||
		(Array.isArray(entry.toolCalls) && entry.toolCalls.length > 0);
	return !hasToolCalls;
}

function assistantStreaming(entry: AssistantEntry): boolean {
	return entry.streaming === true;
}

function normalizeThinkingBlock(entry: ThinkingEntry, turnId: string, seq: number): ThinkingBlock {
	const streaming = entry.status !== undefined ? entry.status === "streaming" : entry.streaming === true;
	const text = typeof entry.text === "string" ? entry.text : "";
	const providedChars = finiteNonNegative(entry.charCount);
	const charCount =
		text.length > 0 ? (providedChars !== undefined ? providedChars : codePointLength(text)) : undefined;
	const durationMs = finiteNonNegative(entry.durationMs);
	const id = nonEmptyString(entry.id);
	const key = id ? `thinking:${id}` : `thinking:${turnId}:${seq}`;
	const out: {
		kind: "thinking";
		key: string;
		id?: string;
		status: ThinkingStatus;
		streaming: boolean;
		text: string;
		durationMs?: number;
		charCount?: number;
	} = {
		kind: "thinking",
		key,
		status: streaming ? "streaming" : "done",
		streaming,
		text,
	};
	if (id !== undefined) out.id = id;
	if (durationMs !== undefined) out.durationMs = durationMs;
	if (charCount !== undefined) out.charCount = charCount;
	return out;
}

function normalizeToolNode(entry: ToolEntry, seq: number): ToolNode {
	const callId = nonEmptyString(entry.callId) ?? nonEmptyString(entry.id) ?? `tool-${seq}`;
	const toolName = nonEmptyString(entry.toolName) ?? "unknown";
	const category = normalizeCategory(entry.category, toolName);
	const status = normalizeToolStatus(entry.status);
	const target = nonEmptyString(entry.target);
	const summary = nonEmptyString(entry.summary);
	const durationMs = finiteNonNegative(entry.durationMs);
	const diffStats = normalizeDiffStats(entry.diffStats);
	const details = normalizeDetails(entry.details);
	const result = typeof entry.result === "string" ? entry.result : undefined;
	const error = nonEmptyString(entry.error);
	const truncated = normalizeTruncation(entry.truncated);

	const node: {
		kind: "tool";
		key: string;
		callId: string;
		toolName: string;
		category: ToolCategory;
		target?: string;
		summary?: string;
		status: ToolStatus;
		durationMs?: number;
		diffStats?: ToolDiffStats;
		details?: ToolDetails;
		result?: string;
		error?: string;
		truncated?: boolean | TranscriptTruncation;
	} = {
		kind: "tool",
		key: `tool:${callId}`,
		callId,
		toolName,
		category,
		status,
	};
	if (target !== undefined) node.target = target;
	if (summary !== undefined) node.summary = summary;
	if (durationMs !== undefined) node.durationMs = durationMs;
	if (diffStats !== undefined) node.diffStats = diffStats;
	if (details !== undefined) node.details = details;
	if (result !== undefined) node.result = result;
	if (error !== undefined) node.error = error;
	if (truncated !== undefined) node.truncated = truncated;
	return node;
}

function makeToolGroup(turnId: string, tools: readonly ToolNode[]): ToolGroupBlock {
	const categoryCounts = buildCategoryCounts(tools);
	let failureCount = 0;
	let interruptedCount = 0;
	let runningCount = 0;
	for (const tool of tools) {
		if (toolFailed(tool)) failureCount += 1;
		if (tool.status === "cancelled") interruptedCount += 1;
		if (tool.status === "running") runningCount += 1;
	}
	const durationMs = buildGroupDurationMs(tools);
	const first = tools[0];
	const group: {
		kind: "toolGroup";
		key: string;
		tools: readonly ToolNode[];
		toolCount: number;
		categoryCounts: Readonly<Partial<Record<ToolCategory, number>>>;
		failureCount: number;
		interruptedCount: number;
		runningCount: number;
		durationMs?: number;
	} = {
		kind: "toolGroup",
		key: `toolGroup:${turnId}:${first ? first.callId : "empty"}`,
		tools,
		toolCount: tools.length,
		categoryCounts,
		failureCount,
		interruptedCount,
		runningCount,
	};
	if (durationMs !== undefined) group.durationMs = durationMs;
	return group;
}

function normalizeCompactionBlock(entry: CompactionEntry, key: string, id?: string): CompactionBlock {
	const text = nonEmptyString(entry.text) ?? nonEmptyString(entry.summary);
	const beforeTokens = finiteNonNegative(entry.beforeTokens);
	const afterTokens = finiteNonNegative(entry.afterTokens);
	const durationMs = finiteNonNegative(entry.durationMs);
	const block: {
		kind: "compaction";
		key: string;
		id?: string;
		text?: string;
		beforeTokens?: number;
		afterTokens?: number;
		durationMs?: number;
	} = { kind: "compaction", key };
	if (id !== undefined) block.id = id;
	if (text !== undefined) block.text = text;
	if (beforeTokens !== undefined) block.beforeTokens = beforeTokens;
	if (afterTokens !== undefined) block.afterTokens = afterTokens;
	if (durationMs !== undefined) block.durationMs = durationMs;
	return block;
}

function normalizeNoticeBlock(entry: NoticeEntry | JobNoticeLike, key: string): NoticeBlock {
	const source = entry as NoticeEntry & {
		readonly turnId?: string | null;
	};
	const id = nonEmptyString(source.id);
	const noticeKind = nonEmptyString(source.noticeKind);
	const text = nonEmptyString(source.text);
	const status = nonEmptyString(source.status);
	const jobId = nonEmptyString(source.jobId);
	const jobName = nonEmptyString(source.jobName);
	const command = nonEmptyString(source.command);
	const exitCode = finiteNumber(source.exitCode);
	const durationMs = finiteNonNegative(source.durationMs);
	const dedupeKey = nonEmptyString(source.dedupeKey);
	const output = typeof source.output === "string" ? source.output : undefined;
	const error = nonEmptyString(source.error);

	const block: {
		kind: "notice";
		key: string;
		id?: string;
		noticeKind?: string;
		text?: string;
		status?: string;
		jobId?: string;
		jobName?: string;
		command?: string;
		exitCode?: number;
		durationMs?: number;
		dedupeKey?: string;
		output?: string;
		error?: string;
	} = { kind: "notice", key };
	if (id !== undefined) block.id = id;
	if (noticeKind !== undefined) block.noticeKind = noticeKind;
	if (text !== undefined) block.text = text;
	if (status !== undefined) block.status = status;
	if (jobId !== undefined) block.jobId = jobId;
	if (jobName !== undefined) block.jobName = jobName;
	if (command !== undefined) block.command = command;
	if (exitCode !== undefined) block.exitCode = exitCode;
	if (durationMs !== undefined) block.durationMs = durationMs;
	if (dedupeKey !== undefined) block.dedupeKey = dedupeKey;
	if (output !== undefined) block.output = output;
	if (error !== undefined) block.error = error;
	return block;
}

function normalizeSystemBlock(entry: SystemEntry, key: string, id?: string): SystemBlock {
	const status = nonEmptyString(entry.status);
	const block: { kind: "system"; key: string; id?: string; text: string; status?: string } = {
		kind: "system",
		key,
		text: typeof entry.text === "string" ? entry.text : "",
	};
	if (id !== undefined) block.id = id;
	if (status !== undefined) block.status = status;
	return block;
}

function normalizeCustomBlock(entry: CustomEntry, key: string, id?: string): CustomBlock {
	const customType = nonEmptyString(entry.customType);
	const text = typeof entry.text === "string" ? entry.text : undefined;
	const status = nonEmptyString(entry.status);
	const block: {
		kind: "custom";
		key: string;
		id?: string;
		customType?: string;
		text?: string;
		data?: unknown;
		status?: string;
	} = { kind: "custom", key };
	if (id !== undefined) block.id = id;
	if (customType !== undefined) block.customType = customType;
	if (text !== undefined) block.text = text;
	if (entry.data !== undefined) block.data = entry.data;
	if (status !== undefined) block.status = status;
	return block;
}

function lastDefinedTurnStatus(items: readonly RawItem[], user: UserEntry): TurnStatus | undefined {
	let status: TurnStatus | undefined;
	if (isTurnStatus(user.turnStatus)) status = user.turnStatus;
	for (const item of items) {
		const entryStatus = (item.entry as EntryBase).turnStatus;
		if (isTurnStatus(entryStatus)) status = entryStatus;
	}
	return status;
}

function deriveTurnStatus(
	turnId: string,
	user: UserEntry,
	items: readonly RawItem[],
	options: BuildTranscriptOptions,
): TurnStatus {
	const optionStatus = options.turnStatuses?.[turnId];
	if (isTurnStatus(optionStatus)) return optionStatus;
	const explicit = lastDefinedTurnStatus(items, user);
	if (explicit !== undefined) return explicit;
	if (options.activeTurnId === turnId) return "running";

	let anyStreaming = assistantStreaming(user as unknown as AssistantEntry);
	let anyRunningTool = false;
	let anyErrorTool = false;
	let anyCancelledTool = false;
	let anyFailureNotice = false;
	let anyAbortedNotice = false;

	for (const item of items) {
		const entry = item.entry;
		if (entry.type === "thinking") {
			const streaming = entry.status !== undefined ? entry.status === "streaming" : entry.streaming === true;
			if (streaming) anyStreaming = true;
		} else if (entry.type === "assistant") {
			if (assistantStreaming(entry)) anyStreaming = true;
		} else if (entry.type === "tool") {
			const status = normalizeToolStatus(entry.status);
			if (status === "running") anyRunningTool = true;
			if (status === "error") anyErrorTool = true;
			if (status === "cancelled") anyCancelledTool = true;
		} else if (entry.type === "notice" && nonEmptyString(entry.turnId) !== undefined) {
			// Notices without an explicit turnId attach only to an active turn;
			// they must not manufacture an error status for an already done turn.
			const status = typeof entry.status === "string" ? entry.status.toLowerCase() : "";
			if (status === "error" || status === "failed") anyFailureNotice = true;
			else if (
				status === "cancelled" ||
				status === "stopped" ||
				status === "killed" ||
				status === "aborted" ||
				status === "interrupted"
			) {
				anyAbortedNotice = true;
			}
		}
	}

	if (anyRunningTool || anyStreaming) return "running";
	if (anyErrorTool || anyFailureNotice) return "error";
	if (anyCancelledTool || anyAbortedNotice) return "aborted";
	return "done";
}

function resolveTurnTiming(
	turnId: string,
	status: TurnStatus,
	user: UserEntry,
	items: readonly RawItem[],
	options: BuildTranscriptOptions,
): { startedAt?: number; endedAt?: number; durationMs?: number } {
	const optionTiming = options.turnTiming?.[turnId];
	let startedAt = finiteNonNegative(optionTiming?.startedAt);
	let endedAt = finiteNonNegative(optionTiming?.endedAt);
	let explicitDuration = finiteNonNegative(optionTiming?.durationMs);

	if (startedAt === undefined) startedAt = finiteNonNegative(user.turnStartedAt);
	if (endedAt === undefined) endedAt = finiteNonNegative(user.turnEndedAt);
	if (explicitDuration === undefined) explicitDuration = finiteNonNegative(user.turnDurationMs);
	if (startedAt === undefined) startedAt = finiteNonNegative(user.at);

	let lastNonUserAt: number | undefined;
	for (const item of items) {
		const entry = item.entry;
		if (finiteNonNegative(entry.turnStartedAt) !== undefined) {
			startedAt = finiteNonNegative(entry.turnStartedAt);
		}
		if (finiteNonNegative(entry.turnEndedAt) !== undefined) {
			endedAt = finiteNonNegative(entry.turnEndedAt);
		}
		if (finiteNonNegative(entry.turnDurationMs) !== undefined) {
			explicitDuration = finiteNonNegative(entry.turnDurationMs);
		}
		const at = finiteNonNegative(entry.at);
		if (
			at !== undefined &&
			!(entry.type === "notice" && nonEmptyString(entry.turnId) === undefined && status !== "running")
		) {
			lastNonUserAt = at;
		}
	}

	if (endedAt === undefined && status !== "running" && lastNonUserAt !== undefined) {
		endedAt = lastNonUserAt;
	}

	let durationMs = explicitDuration;
	if (durationMs === undefined && startedAt !== undefined && endedAt !== undefined && endedAt >= startedAt) {
		durationMs = endedAt - startedAt;
	}

	const out: { startedAt?: number; endedAt?: number; durationMs?: number } = {};
	if (startedAt !== undefined) out.startedAt = startedAt;
	if (endedAt !== undefined) out.endedAt = endedAt;
	if (durationMs !== undefined) out.durationMs = durationMs;
	return out;
}

function buildTurnBlocks(
	rawTurn: RawTurn,
	status: TurnStatus,
	seenNotices: Set<string>,
	movedNotices: { block: NoticeBlock; index: number }[],
): TranscriptTurn {
	const entries = rawTurn.entries;
	const user = rawTurn.user;
	const turnId = rawTurn.turnId;

	// Last assistant candidate without toolCall / marked final is the final answer.
	let finalAssistantIndex = -1;
	entries.forEach((item, idx) => {
		if (item.entry.type === "assistant" && isFinalAssistantEntry(item.entry)) {
			finalAssistantIndex = idx;
		}
	});

	const process: ProcessBlock[] = [];
	const independentBlocks: IndependentBlock[] = [];
	let pendingTools: ToolNode[] = [];
	let thinkingSeq = 0;
	let textSeq = 0;
	let noteSeq = 0;
	let toolSeq = 0;
	let finalAnswer: FinalAnswerBlock | undefined;

	const flushTools = () => {
		if (pendingTools.length === 0) return;
		process.push(makeToolGroup(turnId, pendingTools));
		pendingTools = [];
	};

	entries.forEach((item, idx) => {
		const entry = item.entry;
		if (entry.type === "tool") {
			toolSeq += 1;
			pendingTools.push(normalizeToolNode(entry, toolSeq));
			return;
		}

		// Any non-tool entry breaks a run of consecutive tool calls.
		flushTools();

		if (entry.type === "thinking") {
			thinkingSeq += 1;
			process.push(normalizeThinkingBlock(entry, turnId, thinkingSeq));
			return;
		}

		if (entry.type === "assistant") {
			const text = typeof entry.text === "string" ? entry.text : "";
			if (idx === finalAssistantIndex) {
				if (text.length > 0) {
					const answer: { kind: "finalAnswer"; key: "finalAnswer"; text: string; id?: string; at?: number } = {
						kind: "finalAnswer",
						key: "finalAnswer",
						text,
					};
					const id = nonEmptyString(entry.id);
					const at = finiteNonNegative(entry.at);
					if (id !== undefined) answer.id = id;
					if (at !== undefined) answer.at = at;
					finalAnswer = answer;
				}
			} else if (text.length > 0) {
				textSeq += 1;
				const id = nonEmptyString(entry.id);
				const at = finiteNonNegative(entry.at);
				const block: {
					kind: "intermediateText";
					key: string;
					id?: string;
					text: string;
					at?: number;
				} = {
					kind: "intermediateText",
					key: id ? `text:${id}` : `text:${turnId}:${textSeq}`,
					text,
				};
				if (id !== undefined) block.id = id;
				if (at !== undefined) block.at = at;
				process.push(block);
			}
			return;
		}

		if (entry.type === "compaction") {
			noteSeq += 1;
			const id = nonEmptyString(entry.id);
			const key = id ? `compaction:${id}` : `compaction:${turnId}:${noteSeq}`;
			independentBlocks.push(normalizeCompactionBlock(entry, key, id));
			return;
		}

		if (entry.type === "notice") {
			const explicitTurnId = nonEmptyString(entry.turnId);
			if (explicitTurnId === undefined && status !== "running") {
				// A late job/notice in a non-active turn belongs outside the turn.
				const identity = normalizeNoticeIdentity(entry);
				noteSeq += 1;
				const key = identity
					? `notice:${identity}`
					: nonEmptyString(entry.id)
						? `notice:${entry.id}`
						: `notice:standalone:${item.index}`;
				if (identity !== undefined) {
					if (seenNotices.has(identity)) return;
					seenNotices.add(identity);
				}
				movedNotices.push({ block: normalizeNoticeBlock(entry, key), index: item.index });
				return;
			}
			const identity = normalizeNoticeIdentity(entry);
			if (identity !== undefined) {
				if (seenNotices.has(identity)) return;
				seenNotices.add(identity);
			}
			noteSeq += 1;
			const id = nonEmptyString(entry.id);
			const key = identity ? `notice:${identity}` : id ? `notice:${id}` : `notice:${turnId}:${noteSeq}`;
			independentBlocks.push(normalizeNoticeBlock(entry, key));
			return;
		}

		if (entry.type === "system") {
			noteSeq += 1;
			const id = nonEmptyString(entry.id);
			const key = id ? `system:${id}` : `system:${turnId}:${noteSeq}`;
			independentBlocks.push(normalizeSystemBlock(entry, key, id));
			return;
		}

		if (entry.type === "custom") {
			noteSeq += 1;
			const id = nonEmptyString(entry.id);
			const key = id ? `custom:${id}` : `custom:${turnId}:${noteSeq}`;
			independentBlocks.push(normalizeCustomBlock(entry, key, id));
			return;
		}
	});

	flushTools();

	const userMsg: { kind: "user"; text: string; id?: string; at?: number } = {
		kind: "user",
		text: typeof user.text === "string" ? user.text : "",
	};
	const userId = nonEmptyString(user.id);
	const userAt = finiteNonNegative(user.at);
	if (userId !== undefined) userMsg.id = userId;
	if (userAt !== undefined) userMsg.at = userAt;

	return {
		kind: "turn",
		turnId,
		status,
		user: userMsg,
		process,
		independentBlocks,
		...(finalAnswer !== undefined ? { finalAnswer } : {}),
	};
}

export function buildTranscript(
	entries: readonly TranscriptEntry[],
	options: BuildTranscriptOptions = {},
): TranscriptDocument {
	const list = Array.isArray(entries) ? entries : [];
	const rawTurns: RawTurn[] = [];
	const standaloneItems: RawItem[] = [];
	const turnByUserTurnId = new Map<string, RawTurn>();
	let current: RawTurn | null = null;
	let ordinal = 0;

	list.forEach((entry, index) => {
		if (!entry || typeof entry !== "object") return;
		if (entry.type === "user") {
			ordinal += 1;
			const explicit = nonEmptyString(entry.turnId) ?? nonEmptyString(entry.id);
			let turnId = explicit ?? `turn-${ordinal}`;
			if (turnByUserTurnId.has(turnId)) turnId = `${turnId}-${ordinal}`;
			const raw: RawTurn = { turnId, user: entry, ordinal, entries: [] };
			rawTurns.push(raw);
			turnByUserTurnId.set(turnId, raw);
			current = raw;
			return;
		}

		if (entry.standalone === true || entry.turnId === null || entry.turnId === "") {
			standaloneItems.push({ entry, index });
			return;
		}

		const explicitTurnId = nonEmptyString(entry.turnId);
		if (explicitTurnId !== undefined && turnByUserTurnId.has(explicitTurnId)) {
			turnByUserTurnId.get(explicitTurnId)!.entries.push({ entry, index });
			return;
		}
		if (current) {
			current.entries.push({ entry, index });
		} else {
			standaloneItems.push({ entry, index });
		}
	});

	const seenNotices = new Set<string>();
	const movedNotices: { block: NoticeBlock; index: number }[] = [];
	const turns: TranscriptTurn[] = [];

	for (const raw of rawTurns) {
		const status = deriveTurnStatus(raw.turnId, raw.user, raw.entries, options);
		const timing = resolveTurnTiming(raw.turnId, status, raw.user, raw.entries, options);
		const turn = buildTurnBlocks(raw, status, seenNotices, movedNotices);
		const withTiming: TranscriptTurn = {
			...turn,
			...(timing.startedAt !== undefined ? { startedAt: timing.startedAt } : {}),
			...(timing.endedAt !== undefined ? { endedAt: timing.endedAt } : {}),
			...(timing.durationMs !== undefined ? { durationMs: timing.durationMs } : {}),
		};
		turns.push(withTiming);
	}

	// Standalone raw entries + moved late notices ordered by original entry order.
	const allStandalone: { entry?: TranscriptEntry; block?: NoticeBlock; index: number }[] = [];
	for (const item of standaloneItems) {
		allStandalone.push({ entry: item.entry, index: item.index });
	}
	for (const moved of movedNotices) {
		allStandalone.push({ block: moved.block, index: moved.index });
	}
	allStandalone.sort((a, b) => a.index - b.index);

	const standaloneBlocks: IndependentBlock[] = [];
	for (const item of allStandalone) {
		if (item.block) {
			standaloneBlocks.push(item.block);
			continue;
		}
		const entry = item.entry;
		if (!entry) continue;
		if (entry.type === "notice") {
			const identity = normalizeNoticeIdentity(entry);
			if (identity !== undefined) {
				if (seenNotices.has(identity)) continue;
				seenNotices.add(identity);
			}
			const id = nonEmptyString(entry.id);
			const key = identity ? `notice:${identity}` : id ? `notice:${id}` : `notice:standalone:${item.index}`;
			standaloneBlocks.push(normalizeNoticeBlock(entry, key));
		} else if (entry.type === "compaction") {
			const id = nonEmptyString(entry.id);
			const key = id ? `compaction:${id}` : `compaction:standalone:${item.index}`;
			standaloneBlocks.push(normalizeCompactionBlock(entry, key, id));
		} else if (entry.type === "system") {
			const id = nonEmptyString(entry.id);
			const key = id ? `system:${id}` : `system:standalone:${item.index}`;
			standaloneBlocks.push(normalizeSystemBlock(entry, key, id));
		} else if (entry.type === "custom") {
			const id = nonEmptyString(entry.id);
			const key = id ? `custom:${id}` : `custom:standalone:${item.index}`;
			standaloneBlocks.push(normalizeCustomBlock(entry, key, id));
		}
		// Non-user/process entries before any turn are ignored except independent blocks.
	}

	let activeTurnId: string | undefined;
	if (options.activeTurnId !== undefined && turns.some((turn) => turn.turnId === options.activeTurnId)) {
		activeTurnId = options.activeTurnId;
	} else {
		for (let i = turns.length - 1; i >= 0; i -= 1) {
			if (turns[i]!.status === "running") {
				activeTurnId = turns[i]!.turnId;
				break;
			}
		}
	}

	const sessionId = nonEmptyString(options.sessionId);
	return {
		...(sessionId !== undefined ? { sessionId } : {}),
		turns,
		standaloneBlocks,
		...(activeTurnId !== undefined ? { activeTurnId } : {}),
	};
}

// ---------------------------------------------------------------------------
// H-03 Visibility projection
// ---------------------------------------------------------------------------

export interface ProjectTranscriptOptions {
	readonly showThinking?: boolean;
}

export type TranscriptVisibilityProjection = (
	document: TranscriptDocument,
	options: ProjectTranscriptOptions,
) => TranscriptDocument;

function projectThinking(block: ThinkingBlock, showThinking: boolean): ThinkingBlock {
	const key = block.key;
	const id = nonEmptyString(block.id);
	const hiddenSource = block.hidden === true;
	if (!showThinking || hiddenSource || typeof block.text !== "string") {
		const hidden: {
			kind: "thinking";
			key: string;
			id?: string;
			hidden: true;
			hiddenLabel: string;
			hiddenLabelKey: string;
		} = {
			kind: "thinking",
			key,
			hidden: true,
			hiddenLabel: HIDDEN_THINKING_LABEL,
			hiddenLabelKey: HIDDEN_THINKING_LABEL_KEY,
		};
		if (id !== undefined) hidden.id = id;
		return hidden;
	}

	// Whitelist only approved visible fields (drops excerpt/preview/extra fields).
	const visible: {
		kind: "thinking";
		key: string;
		id?: string;
		status: ThinkingStatus;
		streaming: boolean;
		text: string;
		durationMs?: number;
		charCount?: number;
	} = {
		kind: "thinking",
		key,
		status: block.status === "streaming" || block.streaming === true ? "streaming" : "done",
		streaming: block.status === "streaming" || block.streaming === true,
		text: block.text,
	};
	if (id !== undefined) visible.id = id;
	const durationMs = finiteNonNegative(block.durationMs);
	if (durationMs !== undefined) visible.durationMs = durationMs;
	const providedChars = finiteNonNegative(block.charCount);
	if (providedChars !== undefined) {
		visible.charCount = providedChars;
	} else if (block.text.length > 0) {
		visible.charCount = codePointLength(block.text);
	}
	return visible;
}

function projectTool(tool: ToolNode): ToolNode {
	return {
		...tool,
		...(tool.diffStats !== undefined ? { diffStats: { ...tool.diffStats } } : {}),
		...(tool.details !== undefined && typeof tool.details === "object"
			? { details: { ...(tool.details as ToolDetailObject) } as ToolDetailObject }
			: {}),
		...(tool.truncated !== undefined && typeof tool.truncated === "object"
			? { truncated: { ...(tool.truncated as Exclude<typeof tool.truncated, boolean>) } }
			: {}),
	};
}

function projectProcessBlock(block: ProcessBlock, showThinking: boolean): ProcessBlock {
	if (block.kind === "thinking") return projectThinking(block, showThinking);
	if (block.kind === "intermediateText") return { ...block };
	const tools = block.tools.map(projectTool);
	const out: ToolGroupBlock = {
		...block,
		tools,
		categoryCounts: { ...block.categoryCounts },
	};
	return out;
}

function projectIndependentBlock(block: IndependentBlock): IndependentBlock {
	return { ...block } as IndependentBlock;
}

function projectTurn(turn: TranscriptTurn, showThinking: boolean): TranscriptTurn {
	const user: UserMessage = { ...turn.user };
	const process = turn.process.map((block) => projectProcessBlock(block, showThinking));
	const independentBlocks = turn.independentBlocks.map(projectIndependentBlock);
	const finalAnswer: FinalAnswerBlock | undefined =
		turn.finalAnswer !== undefined ? { ...turn.finalAnswer } : undefined;
	return {
		...turn,
		user,
		process,
		independentBlocks,
		...(finalAnswer !== undefined ? { finalAnswer } : {}),
	};
}

export function projectTranscript(
	document: TranscriptDocument,
	options: ProjectTranscriptOptions = {},
): TranscriptDocument {
	// Fail closed: only an explicit `showThinking === true` keeps thinking text.
	const showThinking = options.showThinking === true;
	return {
		...(document.sessionId !== undefined ? { sessionId: document.sessionId } : {}),
		...(document.activeTurnId !== undefined ? { activeTurnId: document.activeTurnId } : {}),
		turns: document.turns.map((turn) => projectTurn(turn, showThinking)),
		standaloneBlocks: document.standaloneBlocks.map(projectIndependentBlock),
	};
}

/** Alias documenting the H-03 contract name. */
export const applyVisibilityProjection: TranscriptVisibilityProjection = projectTranscript;

// ---------------------------------------------------------------------------
// M-04 Job terminal notice upsert (idempotent by stable jobId/dedupeKey)
// ---------------------------------------------------------------------------

export interface JobNoticeInput {
	readonly jobId?: string;
	readonly status: string;
	readonly text?: string;
	readonly noticeKind?: string;
	readonly jobName?: string;
	readonly command?: string;
	readonly exitCode?: number;
	readonly durationMs?: number;
	readonly dedupeKey?: string;
	readonly output?: string;
	readonly error?: string;
	readonly at?: number;
	readonly turnId?: string | null;
	readonly id?: string;
}

export type JobNoticeLike = JobNoticeInput | NoticeEntry | NoticeBlock;

export interface UpsertJobNoticeResult {
	readonly document: TranscriptDocument;
	readonly added: boolean;
}

function noticeBlockIdentity(block: IndependentBlock): string | undefined {
	if (block.kind !== "notice") return undefined;
	return normalizeNoticeIdentity(block);
}

function documentContainsNoticeIdentity(document: TranscriptDocument, identity: string): boolean {
	for (const turn of document.turns) {
		for (const block of turn.independentBlocks) {
			if (block.kind === "notice" && noticeBlockIdentity(block) === identity) return true;
		}
	}
	for (const block of document.standaloneBlocks) {
		if (block.kind === "notice" && noticeBlockIdentity(block) === identity) return true;
	}
	return false;
}

function findActiveTurn(document: TranscriptDocument): TranscriptTurn | undefined {
	if (document.activeTurnId !== undefined) {
		const active = document.turns.find((turn) => turn.turnId === document.activeTurnId);
		if (active && active.status === "running") return active;
	}
	for (let i = document.turns.length - 1; i >= 0; i -= 1) {
		const turn = document.turns[i]!;
		if (turn.status === "running") return turn;
	}
	return undefined;
}

export function upsertJobNotice(document: TranscriptDocument, notice: JobNoticeLike): UpsertJobNoticeResult {
	const identity = normalizeNoticeIdentity(notice as { dedupeKey?: unknown; jobId?: unknown });
	if (identity === undefined) {
		throw new TypeError("upsertJobNotice requires a non-empty stable jobId or dedupeKey");
	}
	if (documentContainsNoticeIdentity(document, identity)) {
		return { document, added: false };
	}

	const block = normalizeNoticeBlock(notice, `notice:${identity}`);
	const explicitTurnId = nonEmptyString((notice as { turnId?: unknown }).turnId);
	let targetTurn: TranscriptTurn | undefined;
	if (explicitTurnId !== undefined) {
		targetTurn = document.turns.find((turn) => turn.turnId === explicitTurnId);
	}
	if (targetTurn === undefined && explicitTurnId === undefined) {
		targetTurn = findActiveTurn(document);
	}

	if (targetTurn !== undefined) {
		const nextTurns = document.turns.map((turn) =>
			turn.turnId === targetTurn!.turnId ? { ...turn, independentBlocks: [...turn.independentBlocks, block] } : turn,
		);
		return { document: { ...document, turns: nextTurns }, added: true };
	}

	return {
		document: { ...document, standaloneBlocks: [...document.standaloneBlocks, block] },
		added: true,
	};
}

// ---------------------------------------------------------------------------
// TurnFold state machine (pure in-memory, keyed by turnId/blockKey/callId)
// ---------------------------------------------------------------------------

export interface FoldStateOptions {
	readonly showThinking?: boolean;
}

export interface BlockFoldViewState {
	readonly key: string;
	readonly kind: TranscriptBlockKind;
	readonly expanded: boolean;
	readonly showL1: boolean;
	readonly showL2?: boolean;
	readonly showContent: boolean;
	readonly hidden?: boolean;
	readonly hiddenLabel?: string;
	readonly hasError: boolean;
	readonly errorMarkerVisible: true;
	readonly toolCount?: number;
	readonly failureCount?: number;
	readonly categoryCounts?: Readonly<Partial<Record<ToolCategory, number>>>;
	readonly durationMs?: number;
}

export interface ToolFoldViewState {
	readonly callId: string;
	readonly toolName: string;
	readonly category: ToolCategory;
	readonly status: ToolStatus;
	readonly expanded: boolean;
	readonly showL2: boolean;
	readonly showL3: boolean;
	readonly hasError: boolean;
	readonly errorMarkerVisible: true;
	readonly hasDetails: boolean;
	readonly durationMs?: number;
	readonly diffStats?: ToolDiffStats;
}

export type TranscriptBlockKind =
	| "thinking"
	| "intermediateText"
	| "toolGroup"
	| "compaction"
	| "notice"
	| "system"
	| "custom"
	| "finalAnswer";

export interface TurnFoldViewState {
	readonly turnId: string;
	readonly status: TurnStatus;
	readonly expanded: boolean;
	readonly showL1: boolean;
	readonly showL0Summary: true;
	readonly hasError: boolean;
	readonly errorCount: number;
	readonly errorMarkerVisible: true;
	readonly summary: TranscriptSummary;
	readonly blocks: Readonly<Record<string, BlockFoldViewState>>;
	readonly tools: Readonly<Record<string, ToolFoldViewState>>;
}

export interface TranscriptViewState {
	readonly document: TranscriptDocument;
	readonly showThinking: boolean;
	readonly turns: Readonly<Record<string, TurnFoldViewState>>;
	readonly standaloneBlocks: Readonly<Record<string, BlockFoldViewState>>;
}

function scopeKey(scope: string, blockKey: string): string {
	return `${scope}\u0000${blockKey}`;
}

function blockHasError(block: ProcessBlock | IndependentBlock): boolean {
	if (block.kind === "toolGroup") {
		return block.failureCount > 0 || block.interruptedCount > 0;
	}
	if (block.kind === "notice") return isFailureNotice(block);
	return false;
}

function toolHasDetails(tool: ToolNode): boolean {
	return (
		tool.details !== undefined ||
		(typeof tool.result === "string" && tool.result.length > 0) ||
		(typeof tool.error === "string" && tool.error.length > 0)
	);
}

function currentRunningToolId(turn: TranscriptTurn): string | undefined {
	if (turn.status !== "running") return undefined;
	let current: string | undefined;
	for (const block of turn.process) {
		if (block.kind !== "toolGroup") continue;
		for (const tool of block.tools) {
			if (tool.status === "running") current = tool.callId;
		}
	}
	return current;
}

function defaultTurnExpanded(turn: TranscriptTurn): boolean {
	if (turn.status === "running") return true;
	if (turn.status === "error" || turn.status === "aborted") return true;
	return turnHasProblem(turn);
}

function defaultBlockExpanded(turn: TranscriptTurn, block: ProcessBlock | IndependentBlock): boolean {
	if (block.kind === "thinking") {
		if (block.hidden === true) return false;
		return turn.status === "running" && (block.status === "streaming" || block.streaming === true);
	}
	if (block.kind === "intermediateText") return true;
	if (block.kind === "toolGroup") {
		if (turn.status === "running") {
			if (block.tools.some(isToolProblem)) return true;
			const currentId = currentRunningToolId(turn);
			if (currentId !== undefined) {
				return block.tools.some((tool) => tool.callId === currentId);
			}
			const lastProcess = turn.process[turn.process.length - 1];
			return lastProcess === block;
		}
		if (turn.status === "error" || turn.status === "aborted" || turnHasProblem(turn)) {
			return block.tools.some(isToolProblem);
		}
		return false;
	}
	if (block.kind === "notice") return isFailureNotice(block);
	if (block.kind === "compaction") return false;
	return true; // system / custom
}

function defaultToolExpanded(turn: TranscriptTurn, tool: ToolNode): boolean {
	if (isToolProblem(tool)) {
		if (turn.status === "running" || turn.status === "error" || turn.status === "aborted" || turnHasProblem(turn)) {
			return true;
		}
	}
	if (turn.status === "running") {
		return tool.status === "running" && tool.callId === currentRunningToolId(turn);
	}
	if (turn.status === "error" || turn.status === "aborted" || turnHasProblem(turn)) {
		return isToolProblem(tool);
	}
	return false;
}

function turnProblemSignature(turn: TranscriptTurn): string {
	const parts: string[] = [];
	if (turn.status === "error" || turn.status === "aborted") parts.push(`status:${turn.status}`);
	for (const block of turn.process) {
		if (block.kind !== "toolGroup") continue;
		for (const tool of block.tools) {
			if (isToolProblem(tool)) parts.push(`tool:${tool.callId}:${tool.status}`);
		}
	}
	for (const block of turn.independentBlocks) {
		if (block.kind === "notice" && isFailureNotice(block)) {
			parts.push(`notice:${block.key}:${block.status ?? "failed"}`);
		}
	}
	return parts.join("|");
}

function standaloneProblemSignature(block: IndependentBlock): string {
	if (block.kind !== "notice") return "";
	return isFailureNotice(block) ? (block.status ?? "failed") : "";
}

interface ToolContext {
	readonly turn: TranscriptTurn;
	readonly group: ToolGroupBlock;
	readonly tool: ToolNode;
}

export class TranscriptFoldModel {
	private document: TranscriptDocument | null = null;
	private readonly showThinkingFlag: boolean;
	private readonly turnOverrides = new Map<string, boolean>();
	private readonly blockOverrides = new Map<string, boolean>();
	private readonly toolOverrides = new Map<string, boolean>();
	private turnProblemSignatures = new Map<string, string>();
	private standaloneProblemSignatures = new Map<string, string>();

	constructor(document?: TranscriptDocument | null, options: FoldStateOptions = {}) {
		this.showThinkingFlag = options.showThinking !== false;
		if (document) this.syncDocument(document);
	}

	get showThinking(): boolean {
		return this.showThinkingFlag;
	}

	getDocument(): TranscriptDocument | null {
		return this.document;
	}

	reset(nextDocument?: TranscriptDocument | null): this {
		this.turnOverrides.clear();
		this.blockOverrides.clear();
		this.toolOverrides.clear();
		this.turnProblemSignatures = new Map();
		this.standaloneProblemSignatures = new Map();
		if (nextDocument !== undefined) {
			this.document = null;
			if (nextDocument !== null) this.syncDocument(nextDocument);
		} else if (this.document !== null) {
			const current = this.document;
			this.document = null;
			this.syncDocument(current);
		}
		return this;
	}

	syncDocument(nextDocument: TranscriptDocument, options: { readonly reset?: boolean } = {}): this {
		if (!nextDocument || typeof nextDocument !== "object") return this;
		const previous = this.document;
		const incoming = projectTranscript(nextDocument, { showThinking: this.showThinkingFlag });

		const sessionChanged =
			previous !== null &&
			previous.sessionId !== undefined &&
			incoming.sessionId !== undefined &&
			previous.sessionId !== incoming.sessionId;

		if (options.reset === true || sessionChanged) {
			this.turnOverrides.clear();
			this.blockOverrides.clear();
			this.toolOverrides.clear();
			this.turnProblemSignatures = new Map();
			this.standaloneProblemSignatures = new Map();
		}

		this.document = incoming;
		this.applyFailureTransitions(incoming);
		return this;
	}

	private applyFailureTransitions(document: TranscriptDocument): void {
		const nextTurnSignatures = new Map<string, string>();
		for (const turn of document.turns) {
			const signature = turnProblemSignature(turn);
			const previous = this.turnProblemSignatures.get(turn.turnId);
			if (signature.length > 0 && previous !== signature) {
				this.clearTurnProblemOverrides(turn);
			}
			nextTurnSignatures.set(turn.turnId, signature);
		}
		this.turnProblemSignatures = nextTurnSignatures;

		const nextStandaloneSignatures = new Map<string, string>();
		for (const block of document.standaloneBlocks) {
			const signature = standaloneProblemSignature(block);
			const previous = this.standaloneProblemSignatures.get(block.key);
			if (signature.length > 0 && previous !== signature) {
				this.blockOverrides.delete(scopeKey(STANDALONE_SCOPE, block.key));
			}
			nextStandaloneSignatures.set(block.key, signature);
		}
		this.standaloneProblemSignatures = nextStandaloneSignatures;
	}

	private clearTurnProblemOverrides(turn: TranscriptTurn): void {
		this.turnOverrides.delete(turn.turnId);
		for (const block of turn.process) {
			if (block.kind !== "toolGroup") continue;
			const problemTools = block.tools.filter(isToolProblem);
			if (problemTools.length > 0) {
				this.blockOverrides.delete(scopeKey(turn.turnId, block.key));
				for (const tool of problemTools) this.toolOverrides.delete(tool.callId);
			}
		}
		for (const block of turn.independentBlocks) {
			if (block.kind === "notice" && isFailureNotice(block)) {
				this.blockOverrides.delete(scopeKey(turn.turnId, block.key));
			}
		}
	}

	private findTurn(turnId: string): TranscriptTurn | undefined {
		if (!this.document) return undefined;
		return this.document.turns.find((turn) => turn.turnId === turnId);
	}

	private findStandaloneBlock(blockKey: string): IndependentBlock | undefined {
		if (!this.document) return undefined;
		return this.document.standaloneBlocks.find((block) => block.key === blockKey);
	}

	private findTurnBlock(turn: TranscriptTurn, blockKey: string): ProcessBlock | IndependentBlock | undefined {
		for (const block of turn.process) if (block.key === blockKey) return block;
		for (const block of turn.independentBlocks) if (block.key === blockKey) return block;
		return undefined;
	}

	private findToolContext(callId: string): ToolContext | undefined {
		if (!this.document) return undefined;
		for (const turn of this.document.turns) {
			for (const block of turn.process) {
				if (block.kind !== "toolGroup") continue;
				for (const tool of block.tools) {
					if (tool.callId === callId) return { turn, group: block, tool };
				}
			}
		}
		return undefined;
	}

	isTurnExpanded(turnId: string): boolean {
		const turn = this.findTurn(turnId);
		if (!turn) return false;
		const override = this.turnOverrides.get(turnId);
		if (override !== undefined) return override;
		return defaultTurnExpanded(turn);
	}

	isBlockExpanded(turnId: string | null | undefined, blockKey: string): boolean {
		const isStandalone = turnId === null || turnId === undefined || turnId === STANDALONE_SCOPE;
		if (isStandalone) {
			const block = this.findStandaloneBlock(blockKey);
			if (!block) return false;
			const override = this.blockOverrides.get(scopeKey(STANDALONE_SCOPE, blockKey));
			if (override !== undefined) return override;
			return defaultBlockExpandedStandalone(block);
		}
		const turn = this.findTurn(turnId);
		if (!turn) return false;
		const block = this.findTurnBlock(turn, blockKey);
		if (!block) return false;
		const override = this.blockOverrides.get(scopeKey(turn.turnId, blockKey));
		if (override !== undefined) return override;
		return defaultBlockExpanded(turn, block);
	}

	isToolExpanded(callId: string): boolean {
		const context = this.findToolContext(callId);
		if (!context) return false;
		const override = this.toolOverrides.get(callId);
		if (override !== undefined) return override;
		return defaultToolExpanded(context.turn, context.tool);
	}

	toggleTurn(turnId: string): boolean {
		const turn = this.findTurn(turnId);
		if (!turn) return false;
		const next = !this.isTurnExpanded(turnId);
		this.turnOverrides.set(turnId, next);
		return next;
	}

	toggleBlock(turnId: string | null | undefined, blockKey: string): boolean {
		const isStandalone = turnId === null || turnId === undefined || turnId === STANDALONE_SCOPE;
		if (isStandalone) {
			const block = this.findStandaloneBlock(blockKey);
			if (!block) return false;
			const next = !this.isBlockExpanded(STANDALONE_SCOPE, blockKey);
			this.blockOverrides.set(scopeKey(STANDALONE_SCOPE, blockKey), next);
			return next;
		}
		const turn = this.findTurn(turnId);
		if (!turn) return false;
		const block = this.findTurnBlock(turn, blockKey);
		if (!block) return false;
		const next = !this.isBlockExpanded(turn.turnId, blockKey);
		this.blockOverrides.set(scopeKey(turn.turnId, blockKey), next);
		return next;
	}

	toggleTool(callId: string): boolean {
		const context = this.findToolContext(callId);
		if (!context) return false;
		const next = !this.isToolExpanded(callId);
		this.toolOverrides.set(callId, next);
		return next;
	}

	expandAll(): void {
		if (!this.document) return;
		for (const turn of this.document.turns) {
			this.turnOverrides.set(turn.turnId, true);
			for (const block of turn.process) {
				this.blockOverrides.set(scopeKey(turn.turnId, block.key), true);
				if (block.kind === "toolGroup") {
					for (const tool of block.tools) this.toolOverrides.set(tool.callId, true);
				}
			}
			for (const block of turn.independentBlocks) {
				this.blockOverrides.set(scopeKey(turn.turnId, block.key), true);
			}
		}
		for (const block of this.document.standaloneBlocks) {
			this.blockOverrides.set(scopeKey(STANDALONE_SCOPE, block.key), true);
		}
	}

	collapseAll(): void {
		if (!this.document) return;
		for (const turn of this.document.turns) {
			this.turnOverrides.set(turn.turnId, false);
			for (const block of turn.process) {
				this.blockOverrides.set(scopeKey(turn.turnId, block.key), false);
				if (block.kind === "toolGroup") {
					for (const tool of block.tools) this.toolOverrides.set(tool.callId, false);
				}
			}
			for (const block of turn.independentBlocks) {
				this.blockOverrides.set(scopeKey(turn.turnId, block.key), false);
			}
		}
		for (const block of this.document.standaloneBlocks) {
			this.blockOverrides.set(scopeKey(STANDALONE_SCOPE, block.key), false);
		}
	}

	private effectiveBlockState(
		scope: string,
		block: ProcessBlock | IndependentBlock,
		isProcess: boolean,
		turnExpanded: boolean,
	): BlockFoldViewState {
		const ownExpanded = this.isBlockExpanded(scope === STANDALONE_SCOPE ? null : scope, block.key);
		const showL1 = isProcess ? turnExpanded : true;
		const base = {
			key: block.key,
			kind: block.kind as TranscriptBlockKind,
			expanded: ownExpanded,
			showL1,
			showContent: showL1 && ownExpanded,
			hasError: blockHasError(block),
			errorMarkerVisible: true as const,
		};
		if (block.kind === "thinking") {
			return {
				...base,
				...(block.hidden === true ? { hidden: true, hiddenLabel: block.hiddenLabel ?? HIDDEN_THINKING_LABEL } : {}),
			};
		}
		if (block.kind === "toolGroup") {
			return {
				...base,
				showL2: showL1 && ownExpanded,
				toolCount: block.toolCount,
				failureCount: block.failureCount,
				categoryCounts: block.categoryCounts,
				...(block.durationMs !== undefined ? { durationMs: block.durationMs } : {}),
			};
		}
		return base;
	}

	private effectiveToolState(tool: ToolNode, turnExpanded: boolean, groupExpanded: boolean): ToolFoldViewState {
		const expanded = this.isToolExpanded(tool.callId);
		const showL2 = turnExpanded && groupExpanded;
		return {
			callId: tool.callId,
			toolName: tool.toolName,
			category: tool.category,
			status: tool.status,
			expanded,
			showL2,
			showL3: showL2 && expanded,
			hasError: isToolProblem(tool),
			errorMarkerVisible: true,
			hasDetails: toolHasDetails(tool),
			...(tool.durationMs !== undefined ? { durationMs: tool.durationMs } : {}),
			...(tool.diffStats !== undefined ? { diffStats: tool.diffStats } : {}),
		};
	}

	getEffectiveTurnState(turnId: string): TurnFoldViewState | undefined {
		const turn = this.findTurn(turnId);
		if (!turn) return undefined;
		const expanded = this.isTurnExpanded(turnId);
		const summary = summarizeTurn(turn);
		const blocks: Record<string, BlockFoldViewState> = {};
		const tools: Record<string, ToolFoldViewState> = {};

		for (const block of turn.process) {
			const blockState = this.effectiveBlockState(turn.turnId, block, true, expanded);
			blocks[block.key] = blockState;
			if (block.kind === "toolGroup") {
				const groupExpanded = blockState.expanded;
				for (const tool of block.tools) {
					tools[tool.callId] = this.effectiveToolState(tool, expanded, groupExpanded);
				}
			}
		}
		for (const block of turn.independentBlocks) {
			blocks[block.key] = this.effectiveBlockState(turn.turnId, block, false, expanded);
		}

		return {
			turnId: turn.turnId,
			status: turn.status,
			expanded,
			showL1: expanded,
			showL0Summary: true,
			hasError: summary.hasError,
			errorCount: summary.failureCount,
			errorMarkerVisible: true,
			summary,
			blocks,
			tools,
		};
	}

	getEffectiveBlockState(turnId: string | null | undefined, blockKey: string): BlockFoldViewState | undefined {
		const isStandalone = turnId === null || turnId === undefined || turnId === STANDALONE_SCOPE;
		if (isStandalone) {
			const block = this.findStandaloneBlock(blockKey);
			if (!block) return undefined;
			return this.effectiveBlockState(STANDALONE_SCOPE, block, false, true);
		}
		const turn = this.findTurn(turnId);
		if (!turn) return undefined;
		const block = this.findTurnBlock(turn, blockKey);
		if (!block) return undefined;
		const isProcess = block.kind === "thinking" || block.kind === "intermediateText" || block.kind === "toolGroup";
		const turnExpanded = this.isTurnExpanded(turn.turnId);
		return this.effectiveBlockState(turn.turnId, block, isProcess, turnExpanded);
	}

	getEffectiveToolState(callId: string): ToolFoldViewState | undefined {
		const context = this.findToolContext(callId);
		if (!context) return undefined;
		const turnExpanded = this.isTurnExpanded(context.turn.turnId);
		const groupExpanded = this.isBlockExpanded(context.turn.turnId, context.group.key);
		return this.effectiveToolState(context.tool, turnExpanded, groupExpanded);
	}

	getViewState(): TranscriptViewState {
		const document = this.document ?? { turns: [], standaloneBlocks: [] };
		const turns: Record<string, TurnFoldViewState> = {};
		for (const turn of document.turns) {
			const state = this.getEffectiveTurnState(turn.turnId);
			if (state) turns[turn.turnId] = state;
		}
		const standaloneBlocks: Record<string, BlockFoldViewState> = {};
		for (const block of document.standaloneBlocks) {
			const state = this.effectiveBlockState(STANDALONE_SCOPE, block, false, true);
			standaloneBlocks[block.key] = state;
		}
		return {
			document,
			showThinking: this.showThinkingFlag,
			turns,
			standaloneBlocks,
		};
	}

	extractCopyText(): string {
		if (!this.document) return "";
		return extractCopyText(this.document, this);
	}
}

function defaultBlockExpandedStandalone(block: IndependentBlock): boolean {
	if (block.kind === "notice") return isFailureNotice(block);
	if (block.kind === "compaction") return false;
	return true;
}

export function createFoldState(
	document?: TranscriptDocument | null,
	options: FoldStateOptions = {},
): TranscriptFoldModel {
	return new TranscriptFoldModel(document, options);
}

// ---------------------------------------------------------------------------
// Copy extraction: visible/expanded content only, decoration stripped
// ---------------------------------------------------------------------------

function cleanCopyText(value: string): string {
	return stripAnsi(String(value))
		.replace(/\r\n/g, "\n")
		.replace(/[ \t]+$/gm, "");
}

function extractToolDetailsCopy(details: ToolDetails | undefined): string[] {
	if (details === undefined) return [];
	if (typeof details === "string") return [details];
	if (!isRecord(details)) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	const add = (value: unknown) => {
		if (typeof value !== "string") return;
		if (value.trim().length === 0) return;
		if (seen.has(value)) return;
		seen.add(value);
		out.push(value);
	};
	const keys = [
		"command",
		"text",
		"result",
		"content",
		"diff",
		"unified",
		"patch",
		"before",
		"after",
		"output",
		"stderr",
		"stdout",
		"error",
	];
	for (const key of keys) add(details[key]);
	if (Array.isArray(details.lines)) {
		const joined = details.lines.filter((line): line is string => typeof line === "string").join("\n");
		add(joined);
	}
	if (out.length === 0) {
		add(details.data);
	}
	return out;
}

function extractToolCopy(tool: ToolNode, includeDetails: boolean): string[] {
	const out: string[] = [];
	const rowParts = [tool.toolName];
	if (typeof tool.target === "string" && tool.target.length > 0) rowParts.push(tool.target);
	if (typeof tool.summary === "string" && tool.summary.length > 0 && tool.summary !== tool.target) {
		rowParts.push(tool.summary);
	}
	out.push(rowParts.join(" "));
	if (!includeDetails) return out;

	const seen = new Set<string>();
	const add = (value: unknown) => {
		if (typeof value !== "string") return;
		if (value.trim().length === 0) return;
		if (seen.has(value)) return;
		seen.add(value);
		out.push(value);
	};
	for (const text of extractToolDetailsCopy(tool.details)) add(text);
	add(tool.result);
	add(tool.error);
	return out;
}

function extractBlockCopy(block: IndependentBlock, expanded: boolean): string[] {
	if (block.kind === "notice") {
		const out: string[] = [];
		if (typeof block.text === "string" && block.text.length > 0) {
			out.push(block.text);
		} else if (expanded) {
			const bits: string[] = [];
			if (block.jobId) bits.push(block.jobId);
			if (block.jobName) bits.push(block.jobName);
			if (block.status) bits.push(block.status);
			if (block.exitCode !== undefined) bits.push(`exit ${block.exitCode}`);
			if (bits.length > 0) out.push(bits.join(" "));
		}
		if (expanded) {
			if (typeof block.command === "string" && block.command.length > 0) out.push(block.command);
			if (typeof block.error === "string" && block.error.length > 0) out.push(block.error);
			if (typeof block.output === "string" && block.output.length > 0) out.push(block.output);
		}
		return out;
	}
	if (block.kind === "compaction") {
		if (expanded && typeof block.text === "string" && block.text.length > 0) return [block.text];
		return [];
	}
	if (expanded && typeof block.text === "string" && block.text.length > 0) return [block.text];
	return [];
}

export function extractCopyText(projectedDocument: TranscriptDocument, foldState: TranscriptFoldModel): string {
	if (!projectedDocument || typeof projectedDocument !== "object") return "";
	if (!foldState) return "";
	const safeDocument =
		foldState.showThinking === false
			? projectTranscript(projectedDocument, { showThinking: false })
			: projectedDocument;
	// A freshly created fold state may not have been synced yet; use a local
	// default model so copy output still follows the default fold rules.
	const state =
		foldState.getDocument() === null
			? new TranscriptFoldModel(safeDocument, { showThinking: foldState.showThinking })
			: foldState;

	const chunks: string[] = [];
	const pushChunk = (value: unknown) => {
		if (typeof value !== "string") return;
		const cleaned = cleanCopyText(value);
		if (cleaned.trim().length === 0) return;
		chunks.push(cleaned);
	};

	for (const turn of safeDocument.turns) {
		pushChunk(turn.user.text);
		const turnExpanded = state.isTurnExpanded(turn.turnId);
		if (turnExpanded) {
			for (const block of turn.process) {
				if (block.kind === "thinking") {
					if (!state.isBlockExpanded(turn.turnId, block.key)) continue;
					if (block.hidden === true) {
						pushChunk(block.hiddenLabel ?? HIDDEN_THINKING_LABEL);
					} else {
						pushChunk(block.text);
					}
					continue;
				}
				if (block.kind === "intermediateText") {
					if (state.isBlockExpanded(turn.turnId, block.key)) pushChunk(block.text);
					continue;
				}
				if (block.kind === "toolGroup") {
					if (!state.isBlockExpanded(turn.turnId, block.key)) continue;
					for (const tool of block.tools) {
						const toolExpanded = state.isToolExpanded(tool.callId);
						for (const text of extractToolCopy(tool, toolExpanded)) pushChunk(text);
					}
				}
			}
		}
		if (turn.finalAnswer !== undefined) pushChunk(turn.finalAnswer.text);
		for (const block of turn.independentBlocks) {
			const expanded = state.isBlockExpanded(turn.turnId, block.key);
			for (const text of extractBlockCopy(block, expanded)) pushChunk(text);
		}
	}

	for (const block of safeDocument.standaloneBlocks) {
		const expanded = state.isBlockExpanded(null, block.key);
		for (const text of extractBlockCopy(block, expanded)) pushChunk(text);
	}

	return chunks.join("\n");
}
