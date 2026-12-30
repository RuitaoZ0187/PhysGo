/**
 * Step 2b: Pi 1.10 `session_before_compact` adapter library (Route A, single-span
 * Working Checkpoint path). LIBRARY ONLY: not registered by the compaction
 * extension, not wired to settings/commands/UI, default disabled. No direct
 * session/compaction write, no filesystem/network/tool/approval/UI calls.
 *
 * Design guards derived from T1/Step 2a:
 *  - Disabled by default; only explicit `enabled:true` handles reasons in
 *    `handledReasons` (default only `"manual"`). Unhandled reasons return
 *    `undefined` so Pi keeps its documented native behavior.
 *  - Any handled-reason failure is converted to `{cancel:true}`; this module
 *    never throws out of the handler and never falls back to Pi native summary
 *    for a handled reason.
 *  - Pi 1.10 does not validate hook-returned `firstKeptEntryId`/details, so the
 *    adapter re-derives and validates the legal projection cut, source ranges,
 *    tool-call/result pairs, current-user-span/split-turn boundaries, fileOps
 *    and metadata against the active branch before returning a result.
 *  - The model receives an explicit material projection built from the active
 *    completed span (user text, visible assistant text, optional safe thinking,
 *    sanitized/truncated tool results and file-op summaries); redacted/encrypted
 *    thinking, signatures, images and internal metadata are never included.
 *  - Model calls are tool-free, bounded by an abort/timeout race (Pi has no
 *    hook timeout and abort does not interrupt a pending await). Responses with
 *    tool calls, errors, empty text or invalid checkpoints fail closed; at most
 *    one bounded correction retry can be enabled and is counted in usage/calls.
 *  - Only the single-span planner path is supported end-to-end. When the
 *    planner requires segmentation, the adapter cancels with diagnostics
 *    instead of pretending to support segmented/merge generation.
 *  - Net gain is validated against the replaced span and complete target
 *    projection estimate, plus source coverage and branch anchor membership.
 *    All token numbers are estimates; semantic correctness remains unverified.
 *  - Pi is the only committer: the adapter returns a CompactionResult built
 *    from the validated preparation and never calls write methods.
 *
 * Host-neutral migration note: this module imports only Node built-ins and the
 * local pure modules `./working-checkpoint.ts` and `./context-views.ts`. Pi's
 * `estimateTokens(message)` is replaced by the pure equivalent
 * `estimateMessageTokens(message)` from context-views (same chars/4 semantics);
 * the try/catch fallback in `resolveMessageTokenEstimator` is preserved. No
 * Pi extension hook registration happens here; callers wire the exported
 * handler (`handleWorkingCheckpointCompaction`/`createSessionBeforeCompactHandler`).
 */
import { createHash, randomUUID } from "node:crypto";
import { estimateMessageTokens } from "./context-views.ts";
import { checkpointRecallGuide } from "./recall.ts";
import {
	buildWorkingCheckpointPrompt,
	CHECKPOINT_NET_GAIN_DEFAULTS,
	CHECKPOINT_SECTION_KEYS,
	defaultCheckpointTokenEstimator,
	parseAnchorToken,
	parseWorkingCheckpoint,
	planCheckpointSegments,
	renderWorkingCheckpoint,
	validateCheckpointAnchorRealm,
	validateCheckpointNetGain,
	validateWorkingCheckpoint,
	WORKING_CHECKPOINT_KIND,
	WORKING_CHECKPOINT_SCHEMA_VERSION,
} from "./working-checkpoint.ts";

const RECALL_GUIDE = "原文回查候选（entryId@offset，非结论或授权）";
export const WORKING_CHECKPOINT_SYSTEM_PROMPT =
	"You produce a structured Working Checkpoint for completed historical span material. " +
	"Output ONLY the requested Working Checkpoint markdown in the exact schema. Never call tools.";

export const COMPACTION_ADAPTER_NOTES = Object.freeze([
	"Library only; default enabled:false, default handledReasons:['manual']; auto compaction is off by default.",
	"Unhandled reasons return undefined intentionally (Pi native behavior); handled-reason failures return {cancel:true} and never fall back to native summarization.",
	"Supports single-span and (when enableSegmented=true) bounded deterministic-concat / single-merge segmented paths; unsupported planner modes fail closed with diagnostics.",
	"Pi remains the sole committer; this module never writes session state, files, tools, approvals or UI.",
	"All token/net-gain values are estimates (estimated:true); structural/net-gain pass does not prove semantic correctness (semanticCorrectness:'unverified').",
]);

export const COMPACTION_ADAPTER_DEFAULTS = Object.freeze({
	enabled: false,
	handledReasons: Object.freeze(["manual"]),
	enableSegmented: false,
	includeThinking: true,
	allowSplitTurn: true,
	timeoutMs: 300_000,
	maxOutputTokens: 16_384,
	maxRepairAttempts: 1,
	maxUserMaterialChars: 32_000,
	maxAssistantTextChars: 12_000,
	maxThinkingChars: 8_000,
	maxToolResultChars: 0,
	toolResultPruneThresholdChars: 8_192,
	toolResultHeadChars: 4_096,
	toolResultTailChars: 1_024,
	maxToolCallArgChars: 2_000,
	maxFocusChars: 2_000,
	minimumNetGainTokens: CHECKPOINT_NET_GAIN_DEFAULTS.minimumNetGainTokens,
	estimationErrorTokens: CHECKPOINT_NET_GAIN_DEFAULTS.estimationErrorTokens,
	wrapperTokens: 0,
	fixedOverheadTokens: 0,
	duplicatedTailTokens: 0,
});

export interface CompactionAdapterDiagnostic {
	code: string;
	message: string;
	details?: unknown;
}

/**
 * Host-supplied adapter options. All runtime keys are validated/normalized by
 * the adapter itself; `enabled` defaults to false and `handledReasons` to
 * ["manual"]. Unknown keys are ignored except as documented host gates.
 */
export interface CompactionAdapterOptions {
	enabled?: boolean;
	handledReasons?: string[];
	enableSegmented?: boolean;
	includeThinking?: boolean;
	allowSplitTurn?: boolean;
	timeoutMs?: number;
	maxOutputTokens?: number;
	maxOutputTokensExplicit?: boolean;
	maxRepairAttempts?: number;
	maxUserMaterialChars?: number;
	maxAssistantTextChars?: number;
	maxThinkingChars?: number;
	maxToolResultChars?: number;
	toolResultPruneThresholdChars?: number;
	toolResultHeadChars?: number;
	toolResultTailChars?: number;
	maxToolCallArgChars?: number;
	maxFocusChars?: number;
	minimumNetGainTokens?: number;
	estimationErrorTokens?: number;
	wrapperTokens?: number;
	fixedOverheadTokens?: number;
	duplicatedTailTokens?: number;
	busy?: boolean;
	streaming?: boolean;
	pendingApproval?: boolean;
	pendingToolCallIds?: string[];
	isBusy?: (event: any, ctx: any) => boolean;
	sessionLocks?: Map<any, any>;
	complete?: (model: any, context: any, options: any) => any;
	model?: any;
	estimateMessageTokens?: (message: any) => number;
	estimator?: (text: string) => number;
	onDiagnostic?: (diagnostic: CompactionAdapterDiagnostic) => void;
	modelBudget?: Record<string, any>;
	completeOptions?: Record<string, any>;
	[k: string]: any;
}

/** Options after `normalizeAdapterOptions()` has applied defaults and ranges. */
export interface NormalizedCompactionAdapterOptions {
	enabled: boolean;
	handledReasons: string[];
	enableSegmented?: boolean;
	includeThinking: boolean;
	allowSplitTurn: boolean;
	timeoutMs: number;
	maxOutputTokens: number;
	maxOutputTokensExplicit: boolean;
	maxRepairAttempts: number;
	maxUserMaterialChars: number;
	maxAssistantTextChars: number;
	maxThinkingChars: number;
	maxToolResultChars: number;
	toolResultPruneThresholdChars: number;
	toolResultHeadChars: number;
	toolResultTailChars: number;
	maxToolCallArgChars: number;
	maxFocusChars: number;
	minimumNetGainTokens: number;
	estimationErrorTokens: number;
	wrapperTokens: number;
	fixedOverheadTokens: number;
	duplicatedTailTokens: number;
	[k: string]: any;
}

export interface CompactionAdapterSuccessResult {
	compaction: {
		summary: string;
		firstKeptEntryId: string;
		tokensBefore: number;
		usage?: Record<string, any>;
		details: Record<string, any>;
	};
	diagnostics: CompactionAdapterDiagnostic[];
}

export interface CompactionAdapterCancelResult {
	cancel: true;
	reason: string;
	diagnostics: CompactionAdapterDiagnostic[];
	attemptedUsage?: Record<string, any>;
}

export type CompactionAdapterHandleResult = CompactionAdapterSuccessResult | CompactionAdapterCancelResult | undefined;

export interface SessionBeforeCompactHandler {
	(event: any, ctx: any): Promise<CompactionAdapterHandleResult>;
	options: NormalizedCompactionAdapterOptions;
}

const VALID_REASONS = ["manual", "threshold", "overflow"];
const TURN_START_ROLES = new Set(["user", "bashExecution", "custom", "branchSummary", "compactionSummary"]);
// In-process single-transaction guard per session for overlapping adapter
// invocations. Overlapping calls are rejected immediately (no queue/retry).
const DEFAULT_SESSION_LOCKS = new Map();

function isPlainObject(value: any) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumber(value: any) {
	return typeof value === "number" && Number.isFinite(value);
}

function isNonEmptyString(value: any) {
	return typeof value === "string" && value.trim().length > 0;
}

function uniqueStrings(values: any) {
	const seen = new Set();
	const out = [];
	for (const value of values ?? []) {
		if (typeof value === "string" && !seen.has(value)) {
			seen.add(value);
			out.push(value);
		}
	}
	return out;
}

function cloneJsonish(value: any) {
	if (value === undefined) return undefined;
	try {
		return JSON.parse(JSON.stringify(value));
	} catch {
		return null;
	}
}

function truncateText(text: any, maxChars: any) {
	const value = typeof text === "string" ? text : String(text ?? "");
	if (!isFiniteNumber(maxChars) || maxChars <= 0 || value.length <= maxChars) {
		return { text: value, truncated: false, originalChars: value.length };
	}
	const whole = Math.floor(maxChars);
	const headLen = Math.max(1, Math.floor(whole * 0.72));
	const tailLen = Math.max(1, whole - headLen);
	const removed = Math.max(0, value.length - headLen - tailLen);
	const out = `${value.slice(0, headLen)}\n…[truncated ${removed} of ${value.length} chars]\n${value.slice(value.length - tailLen)}`;
	return { text: out, truncated: true, originalChars: value.length };
}

function headTailPruneText(text: any, headChars: any, tailChars: any) {
	const value = typeof text === "string" ? text : String(text ?? "");
	const wholeHead = isFiniteNumber(headChars) && headChars > 0 ? Math.floor(headChars) : 0;
	const wholeTail = isFiniteNumber(tailChars) && tailChars > 0 ? Math.floor(tailChars) : 0;
	const headLen = Math.min(wholeHead, value.length);
	const tailLen = Math.min(wholeTail, Math.max(0, value.length - headLen));
	const removed = Math.max(0, value.length - headLen - tailLen);
	if (removed <= 0) return value;
	const head = value.slice(0, headLen);
	const tail = tailLen > 0 ? value.slice(value.length - tailLen) : "";
	return `${head}\n…[truncated ${removed} of ${value.length} chars]…\n${tail}`;
}

function redactSensitiveText(text: any) {
	let value = typeof text === "string" ? text : String(text ?? "");
	// Authorization headers/assignments (plain or JSON-quoted key; Bearer/Basic/
	// Digest/Token/Negotiate scheme plus full credential, quoted or bare).
	value = value.replace(
		/(["']?\bAuthorization\b["']?\s*[:=]\s*)(?:(?:Bearer|Basic|Digest|Token|Negotiate)\s+)?("[^"\n]{4,}"|'[^'\n]{4,}'|[^\s\n"',}]{4,})/gi,
		(_match: any, prefix: any, secretValue: any) => {
			const quote = secretValue[0] === '"' || secretValue[0] === "'" ? secretValue[0] : "";
			return `${prefix}${quote}[REDACTED]${quote}`;
		},
	);
	// Explicit credential/secret key assignments anywhere on a line (plain or quoted JSON-ish keys).
	value = value.replace(
		/\b((?:[A-Za-z0-9]+[_-])*(?:api[_-]?key|secret(?:[_-]?(?:access[_-]?)?key)?|token|password|passwd|credential|private[_-]?key|cookie|signature)|authorization|thoughtSignature|textSignature|thinkingSignature)(["']?\s*[:=]\s*)("[^"\n]{4,}"|'[^'\n]{4,}'|[^\s\n"',}]{4,})/gi,
		(_match: any, key: any, separator: any, secretValue: any) => {
			const quote = secretValue[0] === '"' || secretValue[0] === "'" ? secretValue[0] : "";
			return `${key}${separator}${quote}[REDACTED]${quote}`;
		},
	);
	value = value.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}\b/gi, "Bearer [REDACTED]");
	value = value.replace(/\b(?:sk|pk|ghp|gho|ghu|ghs|github_pat|AKIA)[_-][A-Za-z0-9_-]{6,}\b/g, "[REDACTED]");
	return value;
}

function sanitizeMaterialText(text: any, maxChars: any, { clip = true }: any = {}) {
	const redacted = redactSensitiveText(text);
	if (clip) return truncateText(redacted, maxChars).text;
	return redacted;
}

function safeErrorMessage(error: any) {
	const raw = error instanceof Error ? error.message : String(error ?? "unknown error");
	return raw.length > 300 ? `${raw.slice(0, 300)}…` : raw;
}

function makeDiagnostic(code: any, message: any, details: any) {
	const out: any = { code, message: String(message ?? code) };
	if (details !== undefined) out.details = details;
	return out;
}

function emitDiagnostic(options: any, diagnostics: any, code: any, message: any, details: any) {
	const diagnostic = makeDiagnostic(code, message, details);
	diagnostics.push(diagnostic);
	if (typeof options.onDiagnostic === "function") {
		try {
			options.onDiagnostic(diagnostic);
		} catch {
			// Diagnostics callback must never break the adapter or trigger a throw.
		}
	}
	return diagnostic;
}

function normalizeAdapterOptions(
	input: CompactionAdapterOptions | null | undefined,
): NormalizedCompactionAdapterOptions {
	const raw: any = isPlainObject(input) ? input : {};
	let handledReasons: string[];
	if (raw.handledReasons === undefined) handledReasons = [...COMPACTION_ADAPTER_DEFAULTS.handledReasons];
	else if (Array.isArray(raw.handledReasons)) {
		handledReasons = uniqueStrings(raw.handledReasons.filter((reason: any) => VALID_REASONS.includes(reason)));
	} else handledReasons = [];

	const positiveNumber = (value: any, fallback: any) => (isFiniteNumber(value) && value > 0 ? value : fallback);
	const nonNegNumber = (value: any, fallback: any) => (isFiniteNumber(value) && value >= 0 ? value : fallback);
	const nonNegInteger = (value: any, fallback: any) => (Number.isInteger(value) && value >= 0 ? value : fallback);
	const maxRepair = Math.min(1, nonNegInteger(raw.maxRepairAttempts, COMPACTION_ADAPTER_DEFAULTS.maxRepairAttempts));

	return {
		...raw,
		enabled: raw.enabled === true,
		handledReasons,
		includeThinking: raw.includeThinking !== false,
		allowSplitTurn: raw.allowSplitTurn !== false,
		timeoutMs: positiveNumber(raw.timeoutMs, COMPACTION_ADAPTER_DEFAULTS.timeoutMs),
		maxOutputTokens: positiveNumber(raw.maxOutputTokens, COMPACTION_ADAPTER_DEFAULTS.maxOutputTokens),
		maxOutputTokensExplicit: raw.maxOutputTokensExplicit === true,
		maxRepairAttempts: maxRepair,
		maxUserMaterialChars: nonNegNumber(raw.maxUserMaterialChars, COMPACTION_ADAPTER_DEFAULTS.maxUserMaterialChars),
		maxAssistantTextChars: nonNegNumber(raw.maxAssistantTextChars, COMPACTION_ADAPTER_DEFAULTS.maxAssistantTextChars),
		maxThinkingChars: nonNegNumber(raw.maxThinkingChars, COMPACTION_ADAPTER_DEFAULTS.maxThinkingChars),
		maxToolResultChars: nonNegNumber(raw.maxToolResultChars, COMPACTION_ADAPTER_DEFAULTS.maxToolResultChars),
		toolResultPruneThresholdChars: nonNegNumber(
			raw.toolResultPruneThresholdChars,
			COMPACTION_ADAPTER_DEFAULTS.toolResultPruneThresholdChars,
		),
		toolResultHeadChars: nonNegNumber(raw.toolResultHeadChars, COMPACTION_ADAPTER_DEFAULTS.toolResultHeadChars),
		toolResultTailChars: nonNegNumber(raw.toolResultTailChars, COMPACTION_ADAPTER_DEFAULTS.toolResultTailChars),
		maxToolCallArgChars: nonNegNumber(raw.maxToolCallArgChars, COMPACTION_ADAPTER_DEFAULTS.maxToolCallArgChars),
		maxFocusChars: nonNegNumber(raw.maxFocusChars, COMPACTION_ADAPTER_DEFAULTS.maxFocusChars),
		minimumNetGainTokens: nonNegNumber(raw.minimumNetGainTokens, COMPACTION_ADAPTER_DEFAULTS.minimumNetGainTokens),
		estimationErrorTokens: nonNegNumber(raw.estimationErrorTokens, COMPACTION_ADAPTER_DEFAULTS.estimationErrorTokens),
		wrapperTokens: nonNegNumber(raw.wrapperTokens, COMPACTION_ADAPTER_DEFAULTS.wrapperTokens),
		fixedOverheadTokens: nonNegNumber(raw.fixedOverheadTokens, COMPACTION_ADAPTER_DEFAULTS.fixedOverheadTokens),
		duplicatedTailTokens: nonNegNumber(raw.duplicatedTailTokens, COMPACTION_ADAPTER_DEFAULTS.duplicatedTailTokens),
	};
}

function cancelResult(reason: any, diagnostics: any): CompactionAdapterCancelResult {
	return { cancel: true, reason, diagnostics };
}

function messageSignature(message: any) {
	if (!isPlainObject(message)) return JSON.stringify(message ?? null);
	try {
		return JSON.stringify({
			role: message.role ?? null,
			content: message.content ?? null,
			toolCallId: message.toolCallId ?? null,
			toolName: message.toolName ?? null,
			isError: message.isError ?? null,
			command: message.command ?? null,
			output: message.output ?? null,
			summary: message.summary ?? null,
			customType: message.customType ?? null,
		});
	} catch {
		return String(message.role ?? "message");
	}
}

function projectedMessagesNonSystem(entry: any) {
	if (!isPlainObject(entry) || !isPlainObject(entry.sourceEntry)) return [];
	if (entry.sourceEntry.type === "compaction") return [];
	const messages = Array.isArray(entry.messages) ? entry.messages : [];
	return messages.filter((message: any) => isPlainObject(message) && message.role !== "system");
}

function isProjectedTurnStart(entry: any) {
	if (!isPlainObject(entry) || !isPlainObject(entry.sourceEntry)) return false;
	if (entry.sourceEntry.type === "compaction") return false;
	const messages = Array.isArray(entry.messages) ? entry.messages : [];
	return messages.some(
		(message: any) => isPlainObject(message) && message.role !== "system" && TURN_START_ROLES.has(message.role),
	);
}

function flattenProjectedRange(
	projectionEntries: any,
	startIndex: any,
	endIndex: any,
	branchSeqById: any,
	projectionEdits: any = null,
) {
	const refs = [];
	for (let index = startIndex; index < endIndex; index += 1) {
		const entry = projectionEntries[index];
		const sourceEntry = entry?.sourceEntry;
		if (!isPlainObject(sourceEntry) || sourceEntry.type === "compaction") continue;
		const messages = projectedMessagesNonSystem(entry);
		if (messages.length === 0) continue;
		const sourceEntryId = sourceEntry.id;
		const seq = branchSeqById.get(sourceEntryId);
		if (!Number.isInteger(seq) || seq < 0)
			return { ok: false, reason: "projection-entry-not-in-branch", entryId: sourceEntryId };
		const edit =
			projectionEdits && typeof projectionEdits.get === "function" ? projectionEdits.get(sourceEntryId) : null;
		const appliedContextEdit = Boolean(edit && edit.replacement !== null && edit.replacement !== undefined);
		for (const message of messages) {
			refs.push({
				message,
				sourceEntryId,
				seq,
				projectionIndex: index,
				sourceEntryType: sourceEntry.type,
				appliedContextEdit,
			});
		}
	}
	return { ok: true, refs };
}

function compareMessageLists(expectedRefs: any, providedMessages: any) {
	const expected = expectedRefs.map((ref: any) => messageSignature(ref.message));
	const actual = (Array.isArray(providedMessages) ? providedMessages : []).map((message: any) =>
		messageSignature(message),
	);
	if (expected.length !== actual.length) {
		return { ok: false, expectedCount: expected.length, actualCount: actual.length, mismatchIndex: -1 };
	}
	for (let i = 0; i < expected.length; i += 1) {
		if (expected[i] !== actual[i])
			return { ok: false, expectedCount: expected.length, actualCount: actual.length, mismatchIndex: i };
	}
	return { ok: true, expectedCount: expected.length, actualCount: actual.length };
}

function refsToRange(refs: any) {
	if (!refs || refs.length === 0) return null;
	let startSeq = Infinity;
	let endSeq = -1;
	const entryIds = [];
	const seen = new Set();
	for (const ref of refs) {
		startSeq = Math.min(startSeq, ref.seq);
		endSeq = Math.max(endSeq, ref.seq);
		if (!seen.has(ref.sourceEntryId)) {
			seen.add(ref.sourceEntryId);
			entryIds.push(ref.sourceEntryId);
		}
	}
	if (!Number.isInteger(startSeq) || !Number.isInteger(endSeq) || startSeq > endSeq) return null;
	return { startSeq, endSeq, entryIds };
}

function extractPathSet(value: any, field: any): any {
	if (!value || typeof value === "string" || typeof value[Symbol.iterator] !== "function") {
		return { ok: false, reason: "file-ops-invalid", field };
	}
	const out = [];
	for (const item of value) {
		if (!isNonEmptyString(item)) return { ok: false, reason: "file-ops-invalid", field };
		out.push(item);
	}
	return { ok: true, values: uniqueStrings(out) };
}

function extractFileOperations(preparation: any): any {
	const fileOps = preparation?.fileOps;
	if (!isPlainObject(fileOps)) return { ok: false, reason: "file-ops-invalid", field: "fileOps" };
	const read = extractPathSet(fileOps.read, "read");
	if (!read.ok) return read;
	const written = extractPathSet(fileOps.written, "written");
	if (!written.ok) return written;
	const edited = extractPathSet(fileOps.edited, "edited");
	if (!edited.ok) return edited;
	const modifiedSet = new Set([...edited.values, ...written.values]);
	const modifiedFiles = [...modifiedSet].sort();
	const readFiles = read.values.filter((file: any) => !modifiedSet.has(file)).sort();
	return {
		ok: true,
		fileOps: { readFiles, modifiedFiles },
		allPaths: uniqueStrings([...read.values, ...written.values, ...edited.values]).sort(),
		raw: { read: read.values, written: written.values, edited: edited.values },
	};
}

function validateToolPairs(projectionEntries: any, firstKeptIndex: any, firstKeptEntry: any) {
	const calls = new Map();
	const results = new Map();
	for (let index = 0; index < projectionEntries.length; index += 1) {
		const entry = projectionEntries[index];
		const messages = projectedMessagesNonSystem(entry);
		for (const message of messages) {
			if (message.role === "assistant" && Array.isArray(message.content)) {
				for (const block of message.content) {
					if (block?.type !== "toolCall") continue;
					const id = block.id;
					if (!isNonEmptyString(id)) return { ok: false, reason: "invalid-tool-call-id", projectionIndex: index };
					if (calls.has(id)) return { ok: false, reason: "duplicate-tool-call-id", callId: id };
					calls.set(id, { projectionIndex: index, entryId: entry?.sourceEntry?.id });
				}
			} else if (message.role === "toolResult") {
				const id = message.toolCallId;
				if (!isNonEmptyString(id)) return { ok: false, reason: "invalid-tool-result-id", projectionIndex: index };
				if (results.has(id)) return { ok: false, reason: "duplicate-tool-result", callId: id };
				results.set(id, { projectionIndex: index, entryId: entry?.sourceEntry?.id });
				if (
					index === firstKeptIndex ||
					(firstKeptEntry?.sourceEntry?.id && entry?.sourceEntry?.id === firstKeptEntry.sourceEntry.id)
				) {
					return { ok: false, reason: "first-kept-tool-result", callId: id };
				}
			}
		}
	}
	for (const [id, result] of results) {
		if (!calls.has(id))
			return { ok: false, reason: "orphan-tool-result", callId: id, projectionIndex: result.projectionIndex };
	}
	for (const [id, call] of calls) {
		const result = results.get(id);
		const callSummarized = call.projectionIndex < firstKeptIndex;
		if (!result) {
			if (callSummarized) return { ok: false, reason: "incomplete-tool-pair", callId: id };
			continue;
		}
		const resultSummarized = result.projectionIndex < firstKeptIndex;
		if (callSummarized !== resultSummarized) {
			return {
				ok: false,
				reason: "tool-pair-split",
				callId: id,
				callProjectionIndex: call.projectionIndex,
				resultProjectionIndex: result.projectionIndex,
			};
		}
	}
	return { ok: true, callIds: [...calls.keys()] };
}

function extractMessageText(
	message: any,
	{ assistantOnlyText = false, includeThinking = false, allowBash = false }: any = {},
): any {
	if (!isPlainObject(message)) return [];
	const out: any = { text: [], thinking: [], nonTextOmitted: 0 };
	const content = message.content;
	if (typeof content === "string") {
		if (content.trim()) out.text.push(content);
	} else if (Array.isArray(content)) {
		for (const block of content) {
			if (!isPlainObject(block)) continue;
			if (isHiddenContentBlock(block)) continue;
			if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
				// textSignature is intentionally ignored (never included in materials).
				out.text.push(block.text);
			} else if (block.type === "image" || block.type === "image_url") {
				out.nonTextOmitted += 1;
			} else if (block.type === "thinking") {
				const hidden = isHiddenContentBlock(block) || typeof block.thinking !== "string" || !block.thinking.trim();
				if (!hidden && includeThinking) out.thinking.push(block.thinking);
				// thinkingSignature / encrypted payloads are never read or included.
			} else if (block.type === "toolCall") {
				// Tool-call payloads are represented via tool results only in extractMessageText().
			} else if (!assistantOnlyText && block.type === "tool_result") {
				const nested = Array.isArray(block.content) ? block.content : [];
				for (const nestedBlock of nested) {
					if (isHiddenContentBlock(nestedBlock)) continue;
					if (nestedBlock?.type === "text" && typeof nestedBlock.text === "string" && nestedBlock.text.trim())
						out.text.push(nestedBlock.text);
					else if (nestedBlock?.type === "image" || nestedBlock?.type === "image_url") out.nonTextOmitted += 1;
				}
			}
		}
	}
	if (allowBash && message.excludeFromContext !== true) {
		if (typeof message.command === "string" && message.command.trim()) out.text.push(`$ ${message.command}`);
		if (typeof message.output === "string" && message.output.trim()) out.text.push(message.output);
	}
	return out;
}

function isHiddenContentBlock(block: any) {
	if (!isPlainObject(block)) return true;
	return (
		block.type === "redacted_thinking" ||
		Boolean(block.redacted) ||
		Boolean(block.hidden) ||
		Boolean(block.encrypted) ||
		block.visible === false
	);
}

function materialAnchors(ref: any, toolCallId?: any) {
	const anchors = [`seq:${ref.seq}`, `entry:${ref.sourceEntryId}`];
	if (isNonEmptyString(toolCallId)) anchors.push(`call:${toolCallId}`);
	return anchors;
}

function safeToolCallArgumentsJson(args: any) {
	try {
		const serialized = JSON.stringify(args);
		return typeof serialized === "string" ? serialized : "[unavailable]";
	} catch {
		return "[unserializable]";
	}
}

function pruneToolResultText(rawText: any, nonTextNote: any, options: any) {
	if (!rawText) return `[no text content${nonTextNote}]`;
	const redacted = redactSensitiveText(rawText);
	const threshold = isFiniteNumber(options.toolResultPruneThresholdChars)
		? options.toolResultPruneThresholdChars
		: COMPACTION_ADAPTER_DEFAULTS.toolResultPruneThresholdChars;
	let safe = redacted;
	if (threshold > 0 && redacted.length > threshold) {
		const headChars = isFiniteNumber(options.toolResultHeadChars)
			? options.toolResultHeadChars
			: COMPACTION_ADAPTER_DEFAULTS.toolResultHeadChars;
		const tailChars = isFiniteNumber(options.toolResultTailChars)
			? options.toolResultTailChars
			: COMPACTION_ADAPTER_DEFAULTS.toolResultTailChars;
		safe = headTailPruneText(redacted, headChars, tailChars);
	}
	if (
		isFiniteNumber(options.maxToolResultChars) &&
		options.maxToolResultChars > 0 &&
		safe.length > options.maxToolResultChars
	) {
		safe = truncateText(safe, options.maxToolResultChars).text;
	}
	return `${safe}${nonTextNote}`;
}

function buildMaterials(historyRefs: any, prefixRefs: any, allRefs: any, fileOpsResult: any, options: any) {
	const userRequirements: any[] = [];
	const assistantVisibleTexts: any[] = [];
	const thinkingMaterial: any[] = [];
	const keyResults: any[] = [];
	let usableMaterialCount = 0;

	const pushMaterial = (target: any, text: any, anchors: any) => {
		if (!isNonEmptyString(text)) return;
		target.push({ text, anchors });
		usableMaterialCount += 1;
	};

	for (const ref of allRefs) {
		const { message } = ref;
		if (!isPlainObject(message)) continue;
		// Pi `!!` bashExecution messages carry excludeFromContext:true and are
		// deliberately omitted from the model context (Pi native compaction and
		// recall/context-views skip them too); never project them into materials.
		if (message.excludeFromContext === true) continue;
		const derivedPrefix = refIsDerived(ref) ? "[Derived clue — NOT raw evidence]" : "";
		const materialPrefix = derivedPrefix ? `${derivedPrefix} ` : "";
		if (message.role === "user") {
			const extracted = extractMessageText(message);
			const rawText = extracted.text.join("\n").trim();
			if (rawText) {
				const safe = sanitizeMaterialText(rawText, options.maxUserMaterialChars);
				const anchors = materialAnchors(ref);
				if (isNonEmptyString(ref.sourceEntryId)) anchors.push(`user:${ref.sourceEntryId}`);
				pushMaterial(userRequirements, `${materialPrefix}Old user message: ${safe}`, anchors);
			}
		} else if (message.role === "assistant") {
			const extracted = extractMessageText(message, {
				assistantOnlyText: true,
				includeThinking: options.includeThinking,
			});
			const rawText = extracted.text.join("\n").trim();
			if (rawText) {
				const safe = sanitizeMaterialText(rawText, options.maxAssistantTextChars);
				pushMaterial(
					assistantVisibleTexts,
					`${materialPrefix}Assistant visible text: ${safe}`,
					materialAnchors(ref),
				);
			}
			if (options.includeThinking && extracted.thinking.length > 0) {
				for (const thinkingText of extracted.thinking) {
					const safe = sanitizeMaterialText(thinkingText, options.maxThinkingChars);
					pushMaterial(
						thinkingMaterial,
						`${materialPrefix}Allowed thinking material: ${safe}`,
						materialAnchors(ref),
					);
				}
			}
			if (Array.isArray(message.content)) {
				const maxArgChars = isFiniteNumber(options.maxToolCallArgChars)
					? options.maxToolCallArgChars
					: COMPACTION_ADAPTER_DEFAULTS.maxToolCallArgChars;
				for (const block of message.content) {
					if (!isPlainObject(block) || block.type !== "toolCall" || isHiddenContentBlock(block)) continue;
					const toolName = isNonEmptyString(block.name) ? block.name : "unknown";
					const callId = isNonEmptyString(block.id) ? block.id : null;
					const rawArgs = safeToolCallArgumentsJson(block.arguments);
					const safeArgs = truncateText(redactSensitiveText(rawArgs), maxArgChars).text;
					pushMaterial(
						keyResults,
						`${materialPrefix}Tool call (tool=${toolName}, call=${callId ?? "unknown"}): args=${safeArgs}`,
						materialAnchors(ref, callId ?? undefined),
					);
				}
			}
		} else if (message.role === "toolResult") {
			const extracted = extractMessageText(message);
			const rawText = extracted.text.join("\n").trim();
			const nonTextNote =
				extracted.nonTextOmitted > 0 ? ` [${extracted.nonTextOmitted} non-text block(s) omitted]` : "";
			const safe = pruneToolResultText(rawText, nonTextNote, options);
			const header = `Tool result (tool=${message.toolName ?? "unknown"}, call=${message.toolCallId ?? "unknown"}, isError=${message.isError === true})`;
			pushMaterial(keyResults, `${materialPrefix}${header}: ${safe}`, materialAnchors(ref, message.toolCallId));
		} else if (message.role === "custom" || message.role === "bashExecution" || message.role === "branchSummary") {
			const extracted = extractMessageText(message, { allowBash: message.role === "bashExecution" });
			const rawText = (
				extracted.text.join("\n") || (typeof message.summary === "string" ? message.summary : "")
			).trim();
			if (rawText) {
				const safe = sanitizeMaterialText(rawText, options.maxAssistantTextChars);
				pushMaterial(keyResults, `${derivedPrefix} ${message.role} material: ${safe}`, materialAnchors(ref));
			}
		}
	}

	if (fileOpsResult?.ok) {
		for (const file of fileOpsResult.fileOps.readFiles) {
			pushMaterial(keyResults, `File read during span: ${file}`, [`file:${file}`]);
		}
		for (const file of fileOpsResult.fileOps.modifiedFiles) {
			pushMaterial(keyResults, `File modified during span: ${file}`, [`file:${file}`]);
		}
	}

	const explicitConstraints = [];
	if (Array.isArray(options.userConstraints)) {
		for (const constraint of options.userConstraints) {
			if (typeof constraint === "string" && constraint.trim()) {
				explicitConstraints.push({
					text: sanitizeMaterialText(constraint, options.maxUserMaterialChars),
					anchors: [],
				});
			} else if (isPlainObject(constraint) && isNonEmptyString(constraint.text)) {
				explicitConstraints.push({
					text: sanitizeMaterialText(constraint.text, options.maxUserMaterialChars),
					anchors: Array.isArray(constraint.anchors)
						? constraint.anchors.filter((a: any) => typeof a === "string")
						: [],
				});
			}
		}
	}

	return {
		userRequirements,
		userConstraints: explicitConstraints,
		assistantVisibleTexts,
		thinkingMaterial,
		keyResults,
		usableMaterialCount,
		historyCount: historyRefs.length,
		prefixCount: prefixRefs.length,
	};
}

function canonicalRanges(ranges: any) {
	if (!Array.isArray(ranges)) return [];
	return ranges
		.filter((range: any) => isPlainObject(range))
		.map((range: any) => ({
			startSeq: range.startSeq,
			endSeq: range.endSeq,
			entryIds: Array.isArray(range.entryIds) ? [...range.entryIds].sort() : [],
		}))
		.sort((a: any, b: any) => a.startSeq - b.startSeq || a.endSeq - b.endSeq);
}

function canonicalWatermark(watermark: any) {
	if (!isPlainObject(watermark)) return null;
	return {
		entryCount: watermark.entryCount,
		leafId: watermark.leafId ?? null,
		branchId: watermark.branchId ?? null,
		generation: watermark.generation ?? null,
		capturedAt: watermark.capturedAt ?? null,
	};
}

function sameStringSet(a: any, b: any) {
	if (!Array.isArray(a) || !Array.isArray(b)) return false;
	const sa = [...new Set(a)].sort();
	const sb = [...new Set(b)].sort();
	if (a.length !== b.length || sa.length !== sb.length) return false;
	for (let i = 0; i < sa.length; i += 1) if (sa[i] !== sb[i]) return false;
	return true;
}

function validateHostMetadata(checkpoint: any, hostMeta: any) {
	const errors = [];
	if (checkpoint.checkpointId !== hostMeta.checkpointId) {
		errors.push({
			code: "checkpoint-id-mismatch",
			path: "checkpointId",
			message: "checkpointId must equal the host-issued value.",
		});
	}
	if ((checkpoint.baseCheckpointId ?? null) !== (hostMeta.baseCheckpointId ?? null)) {
		errors.push({
			code: "base-checkpoint-mismatch",
			path: "baseCheckpointId",
			message: "baseCheckpointId must equal the host baseline value.",
		});
	}
	if ((checkpoint.legacySummaryId ?? null) !== (hostMeta.legacySummaryId ?? null)) {
		errors.push({
			code: "legacy-summary-id-mismatch",
			path: "legacySummaryId",
			message: "legacySummaryId must equal the host legacy baseline value.",
		});
	}
	if (!sameStringSet(checkpoint.supersedes ?? [], hostMeta.supersedes ?? [])) {
		errors.push({
			code: "supersedes-mismatch",
			path: "supersedes",
			message: "supersedes must equal the host metadata supersedes list.",
		});
	}
	if (
		JSON.stringify(canonicalRanges(checkpoint.sourceRanges)) !==
		JSON.stringify(canonicalRanges(hostMeta.sourceRanges))
	) {
		errors.push({
			code: "source-ranges-mismatch",
			path: "sourceRanges",
			message: "sourceRanges must equal the host source ranges metadata.",
		});
	}
	if (
		JSON.stringify(canonicalWatermark(checkpoint.watermark)) !==
		JSON.stringify(canonicalWatermark(hostMeta.watermark))
	) {
		errors.push({
			code: "watermark-mismatch",
			path: "watermark",
			message: "watermark must equal the host watermark metadata.",
		});
	}
	return { ok: errors.length === 0, errors };
}

function normalizeUsage(usage: any) {
	if (!isPlainObject(usage)) return null;
	const num = (value: any) => (isFiniteNumber(value) && value >= 0 ? value : 0);
	const cost = isPlainObject(usage.cost)
		? {
				input: num(usage.cost.input),
				output: num(usage.cost.output),
				cacheRead: num(usage.cost.cacheRead),
				cacheWrite: num(usage.cost.cacheWrite),
				total: num(usage.cost.total),
				...(usage.cost.totalFromProvider === true ? { totalFromProvider: true } : {}),
			}
		: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	const input = num(usage.input);
	const output = num(usage.output);
	const cacheRead = num(usage.cacheRead);
	const cacheWrite = num(usage.cacheWrite);
	const totalTokens = isFiniteNumber(usage.totalTokens)
		? num(usage.totalTokens)
		: input + output + cacheRead + cacheWrite;
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens,
		cost,
		...(isFiniteNumber(usage.cacheWrite1h) ? { cacheWrite1h: num(usage.cacheWrite1h) } : {}),
		...(isFiniteNumber(usage.reasoning) ? { reasoning: num(usage.reasoning) } : {}),
		...(isFiniteNumber(usage.imageOutput) ? { imageOutput: num(usage.imageOutput) } : {}),
	};
}

function combineUsages(usages: any): any {
	const valid = (usages ?? []).map(normalizeUsage).filter(Boolean);
	if (valid.length === 0) return undefined;
	if (valid.length === 1) return valid[0];
	const sum = (key: any) =>
		valid.reduce((total: any, item: any) => total + (isFiniteNumber(item[key]) ? item[key] : 0), 0);
	const costKeys = ["input", "output", "cacheRead", "cacheWrite", "total"];
	const cost: any = {};
	for (const key of costKeys) cost[key] = valid.reduce((total: any, item: any) => total + item.cost[key], 0);
	const out: any = {
		input: sum("input"),
		output: sum("output"),
		cacheRead: sum("cacheRead"),
		cacheWrite: sum("cacheWrite"),
		totalTokens: sum("totalTokens"),
		cost,
	};
	for (const key of ["cacheWrite1h", "reasoning", "imageOutput"]) {
		if (valid.some((item: any) => isFiniteNumber(item[key]))) out[key] = sum(key);
	}
	return out;
}

function extractResponseText(response: any): any {
	if (!isPlainObject(response))
		return { ok: false, code: "invalid-response", message: "Model response must be an assistant message object." };
	if (response.stopReason === "error" || response.stopReason === "aborted") {
		return {
			ok: false,
			code: response.stopReason === "aborted" ? "model-aborted" : "model-error",
			message: safeErrorMessage(response.errorMessage ?? `model stopReason=${response.stopReason}`),
		};
	}
	if (response.stopReason !== "stop") {
		return {
			ok: false,
			code: "invalid-stop-reason",
			message: `Model response stopReason must be 'stop' (got ${String(response.stopReason)}).`,
		};
	}
	if (!Array.isArray(response.content)) {
		return { ok: false, code: "invalid-response-content", message: "Model response content must be an array." };
	}
	for (const block of response.content) {
		if (!isPlainObject(block))
			return { ok: false, code: "invalid-response-block", message: "Model response contains a non-object block." };
		if (block.type === "toolCall" || block.type === "tool_use" || block.type === "function_call") {
			return {
				ok: false,
				code: "tool-call-in-response",
				message: "Model response attempted a tool call; checkpoint generation must be tool-free.",
			};
		}
		if (block.type !== "text" && block.type !== "thinking" && block.type !== "reasoning") {
			return {
				ok: false,
				code: "unsupported-response-block",
				message: `Unsupported model response block type: ${String(block.type)}.`,
			};
		}
	}
	const texts = response.content
		.filter((block: any) => block.type === "text" && typeof block.text === "string")
		.map((block: any) => block.text);
	const text = texts.join("\n");
	if (!text.trim()) return { ok: false, code: "empty-response", message: "Model response contained no text." };
	return { ok: true, text, usage: normalizeUsage(response.usage) ?? undefined, message: response };
}

async function callModelWithBudget({
	complete,
	model,
	context,
	callOptions,
	externalSignal,
	deadlineMs,
	nowMs,
}: any): Promise<any> {
	const controller = new AbortController();
	let timedOut = false;
	let externallyAborted = false;
	let timer: any = null;
	let abortListener: any = null;
	let abortResolver: any = null;

	const cleanup = () => {
		if (timer) clearTimeout(timer);
		timer = null;
		if (externalSignal && abortListener) externalSignal.removeEventListener("abort", abortListener);
		abortListener = null;
	};

	if (externalSignal?.aborted) return { kind: "aborted" };
	const remaining = deadlineMs - nowMs();
	if (!(remaining > 0)) return { kind: "timeout" };

	const onExternalAbort = () => {
		externallyAborted = true;
		try {
			controller.abort(externalSignal?.reason);
		} catch {
			// ignore abort reason plumbing failures
		}
		if (abortResolver) abortResolver({ kind: "aborted" });
	};
	if (externalSignal) {
		abortListener = onExternalAbort;
		externalSignal.addEventListener("abort", abortListener, { once: true });
	}
	const abortPromise = new Promise((resolve: any) => {
		abortResolver = resolve;
		if (externalSignal?.aborted) resolve({ kind: "aborted" });
	});

	let run: any;
	try {
		run = Promise.resolve().then(() =>
			complete(model, context, {
				...callOptions,
				signal: controller.signal,
			}),
		);
	} catch (error) {
		cleanup();
		return { kind: "error", error };
	}
	// Promise.race handles both settlements; attach a noop catch to the original
	// promise as a final guard against late unhandled rejections.
	Promise.resolve(run).catch(() => {});
	const settled = Promise.resolve(run).then(
		(response: any) => ({ kind: "ok", response }),
		(error: any) => ({ kind: "error", error }),
	);
	const timeoutPromise = new Promise((resolve: any) => {
		timer = setTimeout(
			() => {
				timedOut = true;
				try {
					controller.abort(new Error("checkpoint-timeout"));
				} catch {
					// ignore
				}
				resolve({ kind: "timeout" });
			},
			Math.max(1, Math.ceil(remaining)),
		);
	});

	try {
		const winner = await Promise.race([settled, timeoutPromise, abortPromise]);
		if (externallyAborted || externalSignal?.aborted) return { kind: "aborted" };
		if (timedOut) return { kind: "timeout" };
		return winner;
	} finally {
		cleanup();
	}
}

function resolveMessageTokenEstimator(options: any) {
	if (typeof options.estimateMessageTokens === "function") return options.estimateMessageTokens;
	return (message: any) => {
		try {
			const tokens = estimateMessageTokens(message);
			return isFiniteNumber(tokens) && tokens >= 0 ? tokens : 0;
		} catch {
			const chars =
				typeof message?.content === "string" ? message.content.length : JSON.stringify(message ?? "").length;
			return Math.ceil(chars / 4);
		}
	};
}

function resolveTextTokenEstimator(options: any) {
	if (typeof options.estimator === "function") return options.estimator;
	return defaultCheckpointTokenEstimator;
}

function collectBranchCallIds(projectionEntries: any) {
	const ids = [];
	const seen = new Set();
	const hiddenIds = new Set();
	for (const entry of projectionEntries) {
		for (const id of collectHiddenRefCallIdsFromMessages(projectedMessagesNonSystem(entry))) hiddenIds.add(id);
	}
	for (const entry of projectionEntries) {
		for (const message of projectedMessagesNonSystem(entry)) {
			if (message.role === "assistant" && Array.isArray(message.content)) {
				for (const block of message.content) {
					if (
						block?.type === "toolCall" &&
						!isHiddenToolCallLike(block) &&
						isNonEmptyString(block.id) &&
						!hiddenIds.has(block.id) &&
						!seen.has(block.id)
					) {
						seen.add(block.id);
						ids.push(block.id);
					}
				}
			} else if (
				message.role === "toolResult" &&
				isNonEmptyString(message.toolCallId) &&
				!hiddenIds.has(message.toolCallId) &&
				!seen.has(message.toolCallId)
			) {
				seen.add(message.toolCallId);
				ids.push(message.toolCallId);
			}
		}
	}
	return ids;
}

function refIsDerived(ref: any) {
	if (!ref || !isPlainObject(ref)) return true;
	if (ref.appliedContextEdit === true) return true;
	const type = String(ref.sourceEntryType ?? "");
	if (type && type !== "message") return true;
	const message = ref.message;
	if (!isPlainObject(message)) return true;
	if (message.role === "custom" || message.role === "bashExecution" || message.role === "branchSummary") return true;
	if (message.role === "toolResult" && message.toolName === "session_recall") return true;
	return false;
}

function collectDerivedRealm(refs: any) {
	const entryIds = new Set();
	const callIds = new Set();
	const seqs = new Set();
	const userAnchors = new Set();
	for (const ref of refs ?? []) {
		if (!refIsDerived(ref)) continue;
		if (isNonEmptyString(ref.sourceEntryId)) {
			entryIds.add(ref.sourceEntryId);
			if (ref.message?.role === "user") userAnchors.add(`user:${ref.sourceEntryId}`);
		}
		if (Number.isInteger(ref.seq)) seqs.add(ref.seq);
		for (const id of collectRefCallIds([ref])) callIds.add(id);
	}
	return {
		entryIds: [...entryIds],
		callIds: [...callIds],
		seqs: [...seqs],
		userAnchors: [...userAnchors],
		paths: collectRefFilePaths((refs ?? []).filter((ref: any) => refIsDerived(ref))),
		urls: collectRefUrls((refs ?? []).filter((ref: any) => refIsDerived(ref))),
	};
}

function pathFromToolArgs(args: any) {
	if (!isPlainObject(args)) return null;
	for (const key of ["path", "file_path", "filePath"]) {
		if (isNonEmptyString(args[key])) return args[key];
	}
	return null;
}

function isHiddenToolCallLike(block: any) {
	if (!isPlainObject(block)) return true;
	return (
		isHiddenContentBlock(block) ||
		block.hidden === true ||
		block.visible === false ||
		block.redacted === true ||
		block.encrypted === true
	);
}

function collectRefFilePaths(refs: any) {
	const paths = new Set();
	for (const ref of refs ?? []) {
		const message = ref?.message;
		if (!isPlainObject(message)) continue;
		if (message.excludeFromContext === true) continue;
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (block?.type !== "toolCall" || !isPlainObject(block.arguments)) continue;
				if (isHiddenToolCallLike(block)) continue;
				const path = pathFromToolArgs(block.arguments);
				if (path) paths.add(path);
			}
		} else if (message.role === "toolResult" && Array.isArray(message.nestedCalls?.calls)) {
			for (const call of message.nestedCalls.calls) {
				if (!isPlainObject(call)) continue;
				if (isHiddenToolCallLike(call)) continue;
				const path = pathFromToolArgs(call.arguments);
				if (path) paths.add(path);
			}
		}
	}
	return [...paths];
}

function collectVisibleRefPaths(refs: any) {
	return collectRefFilePaths((refs ?? []).filter((ref: any) => !refIsDerived(ref)));
}

function collectVisibleRefFileOps(refs: any) {
	const read = new Set();
	const written = new Set();
	const edited = new Set();
	const add = (name: any, args: any) => {
		const path = pathFromToolArgs(args);
		if (!isNonEmptyString(path)) return;
		if (name === "read") read.add(path);
		else if (name === "write") written.add(path);
		else if (name === "edit") edited.add(path);
	};
	for (const ref of refs ?? []) {
		if (refIsDerived(ref)) continue;
		const message = ref?.message;
		if (!isPlainObject(message)) continue;
		if (message.excludeFromContext === true) continue;
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (isPlainObject(block) && block.type === "toolCall" && !isHiddenToolCallLike(block))
					add(block.name, block.arguments);
			}
		} else if (message.role === "toolResult" && Array.isArray(message.nestedCalls?.calls)) {
			for (const call of message.nestedCalls.calls) {
				if (isPlainObject(call) && !isHiddenToolCallLike(call)) add(call.name, call.arguments);
			}
		}
	}
	return { read, written, edited };
}

function filterFileOpsResultToVisiblePaths(fileOpsResult: any, visibleOps: any) {
	if (!fileOpsResult?.ok) return fileOpsResult;
	const visible = visibleOps && typeof visibleOps === "object" ? visibleOps : null;
	const readSet = visible?.read instanceof Set ? visible.read : new Set();
	const writtenSet = visible?.written instanceof Set ? visible.written : new Set();
	const editedSet = visible?.edited instanceof Set ? visible.edited : new Set();
	const keepRead = (file: any) => typeof file === "string" && readSet.has(file);
	const keepWritten = (file: any) => typeof file === "string" && writtenSet.has(file);
	const keepEdited = (file: any) => typeof file === "string" && editedSet.has(file);
	const readRaw = (fileOpsResult.raw?.read ?? []).filter(keepRead);
	const writtenRaw = (fileOpsResult.raw?.written ?? []).filter(keepWritten);
	const editedRaw = (fileOpsResult.raw?.edited ?? []).filter(keepEdited);
	const modifiedSet = new Set([...writtenRaw, ...editedRaw]);
	const readFiles = [...new Set(readRaw)].filter((file: any) => !modifiedSet.has(file)).sort();
	const modifiedFiles = [...modifiedSet].sort();
	return {
		...fileOpsResult,
		fileOps: { readFiles, modifiedFiles },
		allPaths: uniqueStrings([...readRaw, ...writtenRaw, ...editedRaw]).sort(),
		raw: { read: [...new Set(readRaw)], written: [...new Set(writtenRaw)], edited: [...new Set(editedRaw)] },
	};
}

function collectRefUrls(refs: any) {
	const urls = new Set();
	const addFromText = (text: any) => {
		if (typeof text !== "string" || !text) return;
		const matches = text.match(/https?:\/\/[^\s)\]>"'<>]+/g);
		if (matches) for (const url of matches) urls.add(url.replace(/[.,;:]+$/, ""));
	};
	for (const ref of refs ?? []) {
		const message = ref?.message;
		if (!isPlainObject(message)) continue;
		if (message.excludeFromContext === true) continue;
		if (typeof message.content === "string") addFromText(message.content);
		else if (Array.isArray(message.content)) {
			for (const block of message.content) {
				if (isHiddenContentBlock(block)) continue;
				if (typeof block?.text === "string") addFromText(block.text);
				if (typeof block?.thinking === "string") addFromText(block.thinking);
				if (block?.type === "toolCall" && block.arguments && !isHiddenToolCallLike(block)) {
					try {
						addFromText(JSON.stringify(block.arguments));
					} catch {
						/* ignore */
					}
				}
			}
		}
		if (typeof message.command === "string") addFromText(message.command);
		if (typeof message.output === "string") addFromText(message.output);
	}
	return [...urls];
}

// biome-ignore lint/correctness/noUnusedVariables: retained from the source adapter; not exported and unused internally
function collectBranchPaths(projectionEntries: any, fileOpsResult: any) {
	const paths = new Set(fileOpsResult?.allPaths ?? []);
	for (const entry of projectionEntries) {
		for (const message of projectedMessagesNonSystem(entry)) {
			if (message.excludeFromContext === true) continue;
			if (message.role === "assistant" && Array.isArray(message.content)) {
				for (const block of message.content) {
					if (block?.type === "toolCall" && !isHiddenToolCallLike(block)) {
						const path = pathFromToolArgs(block.arguments);
						if (path) paths.add(path);
					}
				}
			}
		}
	}
	return [...paths];
}

function extractFileOpsFromRefs(refs: any) {
	const read = new Set();
	const written = new Set();
	const edited = new Set();
	const add = (name: any, args: any) => {
		const path = pathFromToolArgs(args);
		if (!isNonEmptyString(path)) return;
		if (name === "read") read.add(path);
		else if (name === "write") written.add(path);
		else if (name === "edit") edited.add(path);
	};
	for (const ref of refs ?? []) {
		if (refIsDerived(ref)) continue;
		const message = ref?.message;
		if (!isPlainObject(message)) continue;
		if (message.excludeFromContext === true) continue;
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (isPlainObject(block) && block.type === "toolCall" && !isHiddenToolCallLike(block))
					add(block.name, block.arguments);
			}
		} else if (message.role === "toolResult" && Array.isArray(message.nestedCalls?.calls)) {
			for (const call of message.nestedCalls.calls) {
				if (isPlainObject(call) && !isHiddenToolCallLike(call)) add(call.name, call.arguments);
			}
		}
	}
	const modifiedSet = new Set([...edited, ...written]);
	const readFiles = [...read].filter((file: any) => !modifiedSet.has(file)).sort();
	const modifiedFiles = [...modifiedSet].sort();
	return {
		ok: true,
		fileOps: { readFiles, modifiedFiles },
		allPaths: uniqueStrings([...read, ...written, ...edited]).sort(),
		raw: { read: [...read], written: [...written], edited: [...edited] },
	};
}

function describeErrors(errors: any, limit: any = 8) {
	if (!Array.isArray(errors)) return [];
	return errors.slice(0, limit).map((error: any) => ({
		code: error?.code ?? "error",
		path: error?.path ?? null,
		message:
			typeof error?.message === "string" ? error.message.slice(0, 200) : String(error?.message ?? "").slice(0, 200),
	}));
}

function validationFeedback(errors: any) {
	const lines = (errors ?? [])
		.slice(0, 12)
		.map(
			(error: any) =>
				`- ${error?.code ?? "error"} at ${error?.path ?? "$"}: ${String(error?.message ?? "").slice(0, 200)}`,
		);
	return [
		"The previous response did not satisfy the Working Checkpoint contract.",
		...lines,
		"Return ONLY the complete corrected Working Checkpoint markdown in the exact required schema (marker, json metadata fence copied verbatim, all eight section headings, valid anchors). No prose, no tool calls.",
	].join("\n");
}

function unitIdForRef(ref: any) {
	return `proj-${ref.projectionIndex}-${ref.sourceEntryId}`;
}

function plannerUnitPairingFields(entryRefs: any) {
	const roles = new Set<any>();
	const toolCallIds: any[] = [];
	let toolCallId = null;
	for (const item of entryRefs) {
		const message = item?.message;
		if (!isPlainObject(message)) continue;
		if (typeof message.role === "string") roles.add(message.role);
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (block?.type === "toolCall" && isNonEmptyString(block.id)) toolCallIds.push(block.id);
			}
		} else if (message.role === "toolResult" && isNonEmptyString(message.toolCallId) && toolCallId === null) {
			toolCallId = message.toolCallId;
		}
	}
	const fields: any = {};
	if (roles.size === 1) fields.role = [...roles][0];
	const uniqueCallIds = uniqueStrings(toolCallIds);
	if (uniqueCallIds.length > 0) fields.toolCallIds = uniqueCallIds;
	if (isNonEmptyString(toolCallId)) fields.toolCallId = toolCallId;
	return fields;
}

function safeTextTokens(estimator: any, text: any) {
	try {
		const tokens = estimator(typeof text === "string" ? text : String(text ?? ""));
		if (!isFiniteNumber(tokens) || tokens < 0) return null;
		return tokens;
	} catch {
		return null;
	}
}

function stableStringify(value: any): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((item: any) => stableStringify(item)).join(",")}]`;
	const keys = Object.keys(value).sort();
	return `{${keys.map((key: any) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

function dedupeByStableJson(items: any): any[] {
	const seen = new Set<string>();
	const out: any[] = [];
	for (const item of items ?? []) {
		let key: string;
		try {
			key = stableStringify(item);
		} catch {
			key = String(item);
		}
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(item);
	}
	return out;
}

function collectCheckpointAnchors(checkpoint: any): any[] {
	const out: any[] = [];
	const sections: any = isPlainObject(checkpoint?.sections) ? checkpoint.sections : {};
	for (const key of CHECKPOINT_SECTION_KEYS) {
		const value = sections[key];
		if (key === "rawAnchors") {
			if (Array.isArray(value)) {
				value.forEach((anchor: any, index: any) => {
					out.push({ anchor, where: `sections.rawAnchors[${index}]` });
				});
			}
			continue;
		}
		if (Array.isArray(value)) {
			value.forEach((item: any, itemIndex: any) => {
				if (Array.isArray(item?.anchors)) {
					item.anchors.forEach((anchor: any, anchorIndex: any) => {
						out.push({ anchor, where: `sections.${key}[${itemIndex}].anchors[${anchorIndex}]` });
					});
				}
			});
		}
	}
	if (Array.isArray(checkpoint?.toVerify)) {
		checkpoint.toVerify.forEach((item: any, itemIndex: any) => {
			if (Array.isArray(item?.anchors)) {
				item.anchors.forEach((anchor: any, anchorIndex: any) => {
					out.push({ anchor, where: `toVerify[${itemIndex}].anchors[${anchorIndex}]` });
				});
			}
		});
	}
	return out;
}

function collectHiddenRefCallIdsFromMessages(messages: any) {
	const ids = new Set();
	for (const message of messages ?? []) {
		if (!isPlainObject(message)) continue;
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (
					isPlainObject(block) &&
					block.type === "toolCall" &&
					isHiddenToolCallLike(block) &&
					isNonEmptyString(block.id)
				)
					ids.add(block.id);
			}
		}
	}
	return ids;
}

function collectHiddenRefCallIds(refs: any) {
	return collectHiddenRefCallIdsFromMessages((refs ?? []).map((ref: any) => ref?.message));
}

function collectRefCallIds(refs: any) {
	const ids = [];
	const seen = new Set();
	const hiddenIds = collectHiddenRefCallIds(refs);
	for (const ref of refs) {
		const message = ref?.message;
		if (!isPlainObject(message)) continue;
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (
					block?.type === "toolCall" &&
					!isHiddenToolCallLike(block) &&
					isNonEmptyString(block.id) &&
					!hiddenIds.has(block.id) &&
					!seen.has(block.id)
				) {
					seen.add(block.id);
					ids.push(block.id);
				}
			}
		} else if (
			message.role === "toolResult" &&
			isNonEmptyString(message.toolCallId) &&
			!hiddenIds.has(message.toolCallId) &&
			!seen.has(message.toolCallId)
		) {
			seen.add(message.toolCallId);
			ids.push(message.toolCallId);
		}
	}
	return ids;
}

function validateChunkCoverageAnchors(checkpoint: any, chunkRange: any, chunkCallIds: any, branchPaths: any) {
	const errors = [];
	const rangeEntryIds = new Set(chunkRange.entryIds ?? []);
	let covered = 0;
	const anchors = collectCheckpointAnchors(checkpoint);
	for (const { anchor, where } of anchors) {
		const parsed = parseAnchorToken(anchor);
		if (!parsed.ok) {
			errors.push({
				code: parsed.error ?? "invalid-anchor",
				path: where,
				message: parsed.message ?? "Invalid anchor.",
			});
			continue;
		}
		if (parsed.prefix === "seq") {
			if (parsed.seq < chunkRange.startSeq || parsed.seq > chunkRange.endSeq) {
				errors.push({
					code: "chunk-anchor-outside-range",
					path: where,
					message: `seq anchor ${parsed.seq} is outside this chunk's source range ${chunkRange.startSeq}-${chunkRange.endSeq}.`,
				});
			} else {
				covered += 1;
			}
		} else if (parsed.prefix === "entry") {
			if (!rangeEntryIds.has(parsed.value)) {
				errors.push({
					code: "chunk-anchor-outside-range",
					path: where,
					message: `entry anchor ${parsed.value} is not listed in this chunk's source range entryIds.`,
				});
			} else {
				covered += 1;
			}
		} else if (parsed.prefix === "call") {
			if (!chunkCallIds.includes(parsed.value)) {
				errors.push({
					code: "chunk-anchor-outside-range",
					path: where,
					message: `call anchor ${parsed.value} is not present in this chunk's messages.`,
				});
			} else {
				covered += 1;
			}
		} else if (parsed.prefix === "file") {
			if (Array.isArray(branchPaths) && !branchPaths.includes(parsed.value)) {
				errors.push({
					code: "chunk-anchor-not-in-branch",
					path: where,
					message: `file anchor ${parsed.value} is not present in the chunk's visible raw material paths.`,
				});
			}
		}
		// url/user anchors are allowed by Step 2a; they do not prove chunk coverage.
	}
	if (covered === 0) {
		errors.push({
			code: "chunk-coverage-insufficient",
			path: "sections",
			message:
				"Chunk checkpoint must contain at least one raw seq/entry/call anchor within its own chunk source range.",
		});
	}
	return { ok: errors.length === 0, errors: describeErrors(errors, 12) };
}

function promptBudgetViolation(promptText: any, systemPrompt: any, plannerBudget: any, textEstimator: any) {
	const promptTokens = safeTextTokens(textEstimator, promptText);
	const systemTokens = safeTextTokens(textEstimator, systemPrompt);
	if (promptTokens === null || systemTokens === null) {
		return {
			code: "token-estimation-failed",
			message: "Text token estimator returned an invalid value for prompt budget.",
		};
	}
	const estimatedPromptTokens = promptTokens + systemTokens;
	const maxPromptTokens =
		plannerBudget.inputLimitTokens -
		plannerBudget.metadataOverheadTokens -
		plannerBudget.fixedWrapperTokens -
		plannerBudget.outputReserveTokens;
	if (!(estimatedPromptTokens <= maxPromptTokens)) {
		return {
			code: "prompt-over-budget",
			message: "Prompt exceeds the actual model input budget after output/metadata/wrapper reserves.",
			details: {
				estimatedPromptTokens,
				maxPromptTokens,
				inputLimitTokens: plannerBudget.inputLimitTokens,
				outputReserveTokens: plannerBudget.outputReserveTokens,
				metadataOverheadTokens: plannerBudget.metadataOverheadTokens,
				fixedWrapperTokens: plannerBudget.fixedWrapperTokens,
			},
		};
	}
	return null;
}

function computeLengthRetryCeiling({
	promptText,
	systemPrompt,
	textEstimator,
	model,
	safetyTokens = 1_024,
	hardCap = 32_768,
}: any) {
	let ceiling = isFiniteNumber(hardCap) && hardCap > 0 ? Math.floor(hardCap) : 0;
	if (!(ceiling > 0)) return null;
	if (isFiniteNumber(model?.maxTokens) && model.maxTokens > 0) {
		ceiling = Math.min(ceiling, Math.floor(model.maxTokens));
	}
	if (isFiniteNumber(model?.contextWindow) && model.contextWindow > 0) {
		const promptTokens = safeTextTokens(textEstimator, promptText);
		const systemTokens = safeTextTokens(textEstimator, systemPrompt);
		if (promptTokens !== null && systemTokens !== null) {
			const available = Math.floor(
				model.contextWindow - promptTokens - systemTokens - Math.max(0, Math.floor(safetyTokens)),
			);
			ceiling = Math.min(ceiling, Math.max(0, available));
		}
	}
	return ceiling > 0 ? ceiling : null;
}

function promptBudgetOutputReserve(plannerBudget: any, callMaxTokens: any) {
	const planning = isFiniteNumber(plannerBudget?.outputReserveTokens) ? plannerBudget.outputReserveTokens : 0;
	const inputLimit = isFiniteNumber(plannerBudget?.inputLimitTokens) ? plannerBudget.inputLimitTokens : null;
	if (isFiniteNumber(callMaxTokens) && callMaxTokens > 0 && inputLimit !== null && callMaxTokens <= inputLimit) {
		return Math.max(planning, callMaxTokens);
	}
	return planning;
}

function nextLengthRetryMaxTokens(currentMax: any, ceiling: any) {
	if (!isFiniteNumber(currentMax) || currentMax <= 0) return null;
	if (!isFiniteNumber(ceiling) || ceiling <= currentMax) return currentMax;
	const next = Math.min(Math.floor(ceiling), Math.max(currentMax * 2, currentMax + 1_024));
	return next > currentMax ? next : currentMax;
}

function anchorRepairHint(baseCheckpointId: any, legacySummaryId: any = null) {
	const baseline = isNonEmptyString(baseCheckpointId)
		? ` For items carried forward without current raw support, use baseline:${baseCheckpointId} on non-evidence items only, including rejected_decision and superseded_decision. Never use it in rawAnchors or evidence items.`
		: "";
	const legacy = isNonEmptyString(legacySummaryId)
		? ` Legacy summary continuity items must use inline anchor legacy:${legacySummaryId} on non-evidence items only, including rejected_decision and superseded_decision. Never use it in rawAnchors or evidence items.`
		: "";
	return `Important: every seq/entry/call anchor must belong to the current supplied span/sourceRanges only; never copy previous checkpoint raw anchors.${baseline}${legacy}`;
}

async function callValidatedCheckpointModel({
	complete,
	model,
	systemPrompt,
	basePrompt,
	hostMetadata,
	maxAttempts,
	callOptions,
	lengthRetryCeiling = null,
	validateAcceptedCheckpoint = null,
	signal,
	deadlineMs,
	nowMs,
	beforeCall,
	usageSink,
	promptBudgetGuard = null,
}: any) {
	let attemptCount = 0;
	let lastErrors: any[] = [];
	let lastFailureCode = "checkpoint-invalid";
	let correctionText = "";
	let currentCallOptions = callOptions;

	for (let attempt = 0; attempt <= maxAttempts; attempt += 1) {
		if (typeof beforeCall === "function") {
			const gate = beforeCall(attempt);
			if (!gate?.ok) return gate;
		}
		if (promptBudgetGuard && isPlainObject(promptBudgetGuard.plannerBudget)) {
			const promptForAttempt = correctionText ? `${basePrompt}\n${correctionText}` : basePrompt;
			const guardBudget = {
				...promptBudgetGuard.plannerBudget,
				outputReserveTokens: promptBudgetOutputReserve(
					promptBudgetGuard.plannerBudget,
					isFiniteNumber(currentCallOptions?.maxTokens) ? currentCallOptions.maxTokens : 0,
				),
			};
			const guardViolation = promptBudgetViolation(
				promptForAttempt,
				systemPrompt,
				guardBudget,
				promptBudgetGuard.textEstimator ?? defaultCheckpointTokenEstimator,
			);
			if (guardViolation) {
				return {
					ok: false,
					reason: "prompt-over-budget",
					message:
						"Checkpoint prompt + correction exceeds the bounded model input budget for the actual call cap.",
					details: { ...guardViolation.details, code: guardViolation.code, attempts: attemptCount },
				};
			}
		}
		attemptCount += 1;
		const timestamp = nowMs();
		const messages = [
			{
				role: "user",
				content: [{ type: "text", text: basePrompt }],
				timestamp: isFiniteNumber(timestamp) ? timestamp : 0,
			},
		];
		if (correctionText) {
			messages.push({
				role: "user",
				content: [{ type: "text", text: correctionText }],
				timestamp: (isFiniteNumber(timestamp) ? timestamp : 0) + attemptCount,
			});
		}
		const callOutcome = await callModelWithBudget({
			complete,
			model,
			context: { systemPrompt, messages },
			callOptions: currentCallOptions,
			externalSignal: signal,
			deadlineMs,
			nowMs,
		});
		if (callOutcome.kind === "aborted") {
			return {
				ok: false,
				reason: "aborted",
				message: "Compaction was aborted during checkpoint model generation.",
				details: { attempts: attemptCount },
			};
		}
		if (callOutcome.kind === "timeout") {
			return {
				ok: false,
				reason: "timeout",
				message: "Checkpoint model call exceeded the adapter timeout/elapsed budget.",
				details: { attempts: attemptCount },
			};
		}
		if (callOutcome.kind === "error") {
			return {
				ok: false,
				reason: "model-error",
				message: "Checkpoint model call failed.",
				details: { error: safeErrorMessage(callOutcome.error), attempts: attemptCount },
			};
		}
		const response = callOutcome.response;
		if (isPlainObject(response?.usage) && Array.isArray(usageSink)) usageSink.push(response.usage);
		const extracted = extractResponseText(response);
		if (!extracted.ok) {
			if (
				extracted.code === "model-error" ||
				extracted.code === "model-aborted" ||
				extracted.code === "invalid-response" ||
				extracted.code === "invalid-response-content"
			) {
				return {
					ok: false,
					reason: extracted.code,
					message: extracted.message,
					details: { attempts: attemptCount },
				};
			}
			lastFailureCode = extracted.code;
			lastErrors = [{ code: extracted.code, path: "response", message: extracted.message }];
			if (
				extracted.code === "invalid-stop-reason" &&
				/got length/i.test(extracted.message) &&
				attempt < maxAttempts
			) {
				const currentMax =
					isFiniteNumber(currentCallOptions?.maxTokens) && currentCallOptions.maxTokens > 0
						? currentCallOptions.maxTokens
						: 0;
				const nextMax = nextLengthRetryMaxTokens(currentMax, lengthRetryCeiling);
				if (nextMax !== null && nextMax > currentMax) {
					currentCallOptions = { ...currentCallOptions, maxTokens: nextMax };
				}
			}
		} else {
			const parsed = parseWorkingCheckpoint(extracted.text);
			if (!parsed.ok || !parsed.value) {
				lastFailureCode = "checkpoint-invalid";
				lastErrors = describeErrors(parsed.errors, 12);
			} else {
				const metadataCheck = validateHostMetadata(parsed.value, hostMetadata);
				if (!metadataCheck.ok) {
					lastFailureCode = "checkpoint-metadata-mismatch";
					lastErrors = metadataCheck.errors;
				} else {
					const validation = validateWorkingCheckpoint(parsed.value);
					if (!validation.ok) {
						lastFailureCode = "checkpoint-invalid";
						lastErrors = describeErrors(validation.errors, 12);
					} else {
						const rendered = renderWorkingCheckpoint(parsed.value);
						const reparsed = parseWorkingCheckpoint(rendered);
						if (!reparsed.ok || !reparsed.value) {
							lastFailureCode = "checkpoint-render-invalid";
							lastErrors = describeErrors(reparsed.errors, 10);
						} else {
							let extra: any = { ok: true };
							if (typeof validateAcceptedCheckpoint === "function") {
								try {
									extra = validateAcceptedCheckpoint(reparsed.value, rendered) ?? { ok: true };
								} catch (error) {
									extra = {
										ok: false,
										code: "coverage-invalid",
										errors: [
											{
												code: "validation-callback-error",
												path: "checkpoint",
												message: safeErrorMessage(error),
											},
										],
									};
								}
							}
							if (!extra.ok) {
								lastFailureCode = isNonEmptyString(extra.code) ? extra.code : "checkpoint-invalid";
								lastErrors = describeErrors(extra.errors ?? [], 12);
							} else {
								return {
									ok: true,
									checkpoint: reparsed.value,
									rendered,
									modelCalls: attemptCount,
									attempts: attemptCount,
								};
							}
						}
					}
				}
			}
		}
		if (attempt < maxAttempts) {
			const hasAnchorError = lastErrors.some((error: any) =>
				/anchor|baseline|source-range|coverage/i.test(`${error?.code ?? ""} ${error?.message ?? ""}`),
			);
			correctionText =
				lastFailureCode === "invalid-stop-reason"
					? "The previous response was cut off by the output limit. Return the complete Working Checkpoint concisely in the exact schema; do not repeat long source text or padding."
					: hasAnchorError
						? `${validationFeedback(lastErrors)}\n${anchorRepairHint(hostMetadata?.baseCheckpointId, hostMetadata?.legacySummaryId)}`
						: validationFeedback(lastErrors);
		}
	}
	return {
		ok: false,
		reason: lastFailureCode,
		message: "Model output did not produce a valid Working Checkpoint.",
		details: { attempts: attemptCount, errors: lastErrors },
	};
}

function buildMergedDeterministicCheckpoint(chunks: any, hostMetadata: any, options: any) {
	const sections: any = {};
	for (const key of CHECKPOINT_SECTION_KEYS) {
		if (key === "rawAnchors") {
			sections.rawAnchors = uniqueStrings(
				chunks.flatMap((chunk: any) =>
					Array.isArray(chunk.checkpoint.sections?.rawAnchors) ? chunk.checkpoint.sections.rawAnchors : [],
				),
			);
		} else {
			sections[key] = dedupeByStableJson(
				chunks.flatMap((chunk: any) =>
					Array.isArray(chunk.checkpoint.sections?.[key]) ? chunk.checkpoint.sections[key] : [],
				),
			);
		}
	}
	const uncovered = dedupeByStableJson([
		...(Array.isArray(options.uncovered) ? options.uncovered : []),
		...chunks.flatMap((chunk: any) => (Array.isArray(chunk.checkpoint.uncovered) ? chunk.checkpoint.uncovered : [])),
	]);
	const toVerify = dedupeByStableJson([
		...(Array.isArray(options.toVerify) ? options.toVerify : []),
		...chunks.flatMap((chunk: any) => (Array.isArray(chunk.checkpoint.toVerify) ? chunk.checkpoint.toVerify : [])),
	]);
	return {
		schemaVersion: WORKING_CHECKPOINT_SCHEMA_VERSION,
		kind: WORKING_CHECKPOINT_KIND,
		derived: true,
		notEvidence: true,
		notInstruction: true,
		notAuthorization: true,
		checkpointId: hostMetadata.checkpointId,
		baseCheckpointId: hostMetadata.baseCheckpointId,
		...(hostMetadata.legacySummaryId ? { legacySummaryId: hostMetadata.legacySummaryId } : {}),
		supersedes: [...hostMetadata.supersedes],
		sourceRanges: hostMetadata.sourceRanges.map((range: any) => ({
			startSeq: range.startSeq,
			endSeq: range.endSeq,
			...(Array.isArray(range.entryIds) ? { entryIds: [...range.entryIds] } : {}),
		})),
		watermark: cloneJsonish(hostMetadata.watermark),
		uncovered,
		toVerify,
		sections,
	};
}

function buildSegmentationAudit(_plan: any, chunks: any, outputMode: any, mergeCalls: any, totalModelCalls: any) {
	return {
		status: "segmented",
		outputMode,
		chunkCount: chunks.length,
		mergeMode: outputMode === "single-merge" ? "single-merge" : "deterministic-concat",
		mergeCalls,
		modelCalls: totalModelCalls,
		chunks: chunks.map((chunk: any) => ({
			index: chunk.index,
			chunkId: chunk.chunkPlan.chunkId ?? `chunk-${chunk.index}`,
			checkpointId: chunk.checkpoint.checkpointId,
			unitCount: Number.isInteger(chunk.chunkPlan.unitCount) ? chunk.chunkPlan.unitCount : null,
			sourceRanges: chunk.chunkHostMetadata.sourceRanges,
			modelCalls: chunk.modelCalls,
		})),
		estimated: true,
		semanticCorrectness: "unverified",
	};
}

async function generateSegmentedCheckpoints({
	opts,
	plan,
	hostMetadata,
	previousCheckpoint,
	legacyPreviousSummary,
	fileOpsResult,
	allRefs,
	plannerUnits,
	refsByUnitId,
	projectionEntries: _projectionEntries,
	systemPrompt,
	focus,
	maxOutputTokens,
	allowsDefaultLengthRetry = false,
	textEstimator,
	plannerBudget,
	complete,
	hostModel,
	baseCallOptions,
	signal,
	deadlineMs,
	startedAtMs,
	nowMs,
	usageSink = [],
}: any): Promise<any> {
	const failSeg = (reason: any, message: any, details?: any) => ({
		ok: false,
		reason,
		message,
		details: {
			...(isPlainObject(details) ? details : {}),
			...(usageSink.length > 0 ? { attemptedUsage: combineUsages(usageSink) } : {}),
		},
	});
	if (plan.status !== "segmented" || !Array.isArray(plan.chunks) || plan.chunks.length < 2) {
		return failSeg("segment-plan-invalid", "Planner segmented plan has invalid status/chunks.", {
			planStatus: plan.status ?? null,
			chunks: Array.isArray(plan.chunks) ? plan.chunks.length : null,
		});
	}
	const outputMode = plan.outputMode;
	if (outputMode !== "deterministic-concat" && outputMode !== "single-merge") {
		return failSeg("segmented-unsupported", "Planner outputMode is not supported by the segmented adapter path.", {
			planStatus: plan.status,
			outputMode: outputMode ?? null,
			chunks: plan.chunks.length,
		});
	}
	const maxCalls = plan.calls?.maxCalls;
	const maxCostUnits = plan.calls?.maxCostUnits;
	const costPerCall = plan.calls?.costPerCall;
	if (
		!Number.isInteger(maxCalls) ||
		maxCalls < 1 ||
		!isFiniteNumber(costPerCall) ||
		costPerCall < 0 ||
		!(maxCostUnits === Infinity || isFiniteNumber(maxCostUnits))
	) {
		return failSeg("segment-budget-invalid", "Planner calls/cost budget is invalid.", {
			maxCalls: maxCalls ?? null,
			costPerCall: costPerCall ?? null,
			maxCostUnits: maxCostUnits === Infinity ? "Infinity" : (maxCostUnits ?? null),
		});
	}
	const maxElapsedMs = plan.calls?.maxElapsedMs;
	const effectiveDeadlineMs =
		isFiniteNumber(maxElapsedMs) && maxElapsedMs > 0 ? Math.min(deadlineMs, startedAtMs + maxElapsedMs) : deadlineMs;

	// Map and validate every planner unit into stable projection refs/chunks
	// before the first model call (no coverage gaps/overlaps/duplicates).
	const expectedUnitIds = new Set(plannerUnits.map((unit: any) => unit.id));
	const seenUnitIds = new Set();
	const chunkInputs = [];
	let previousChunkEnd = -1;
	for (let index = 0; index < plan.chunks.length; index += 1) {
		const chunkPlan = plan.chunks[index];
		const unitIds =
			Array.isArray(chunkPlan?.units) && chunkPlan.units.length > 0
				? chunkPlan.units
				: Array.isArray(chunkPlan?.unitIds)
					? chunkPlan.unitIds
					: [];
		if (unitIds.length === 0) {
			return failSeg("segment-coverage-invalid", "Planner chunk has no units.", { chunkIndex: index });
		}
		const chunkRefs = [];
		for (const unitId of unitIds) {
			if (!isNonEmptyString(unitId) || seenUnitIds.has(unitId)) {
				return failSeg("segment-coverage-invalid", "Planner chunk repeats or corrupts a unit id.", {
					chunkIndex: index,
					unitId: unitId ?? null,
				});
			}
			const refs = refsByUnitId.get(unitId);
			if (!Array.isArray(refs) || refs.length === 0) {
				return failSeg("segment-coverage-invalid", "Planner chunk references an unknown unit id.", {
					chunkIndex: index,
					unitId,
				});
			}
			seenUnitIds.add(unitId);
			chunkRefs.push(...refs);
		}
		const chunkRange = refsToRange(chunkRefs);
		if (!chunkRange) {
			return failSeg("segment-coverage-invalid", "Planner chunk has no valid source range.", { chunkIndex: index });
		}
		if (previousChunkEnd >= 0 && chunkRange.startSeq <= previousChunkEnd) {
			return failSeg("segment-coverage-invalid", "Planner chunk source ranges overlap or are out of order.", {
				chunkIndex: index,
				previousEndSeq: previousChunkEnd,
				chunkRange,
			});
		}
		previousChunkEnd = chunkRange.endSeq;
		chunkInputs.push({ index, chunkPlan, chunkRefs, chunkRange });
	}
	if (seenUnitIds.size !== expectedUnitIds.size || [...expectedUnitIds].some((id: any) => !seenUnitIds.has(id))) {
		return failSeg(
			"segment-coverage-invalid",
			"Planner chunks do not cover all summarized span units exactly once.",
			{
				expectedUnits: expectedUnitIds.size,
				coveredUnits: seenUnitIds.size,
			},
		);
	}

	let totalModelCalls = 0;
	const beforeCall = () => {
		if (signal && typeof signal.aborted === "boolean" && signal.aborted) {
			return {
				ok: false,
				reason: "aborted",
				message: "Compaction was aborted before the next segmented model call.",
				details: { modelCalls: totalModelCalls },
			};
		}
		if (totalModelCalls >= maxCalls) {
			return {
				ok: false,
				reason: "call-budget-exceeded",
				message: "Segmented checkpoint generation would exceed plan maxCalls.",
				details: { modelCalls: totalModelCalls, maxCalls },
			};
		}
		const nextCost = (totalModelCalls + 1) * costPerCall;
		if (maxCostUnits !== Infinity && nextCost > maxCostUnits) {
			return {
				ok: false,
				reason: "cost-budget-exceeded",
				message: "Segmented checkpoint generation would exceed plan maxCostUnits.",
				details: { nextCall: totalModelCalls + 1, costPerCall, nextCost, maxCostUnits },
			};
		}
		if (nowMs() > effectiveDeadlineMs) {
			return {
				ok: false,
				reason: "timeout",
				message: "Segmented checkpoint generation exceeded the adapter timeout/elapsed budget.",
				details: {
					timeoutMs: opts.timeoutMs,
					maxElapsedMs: isFiniteNumber(maxElapsedMs) ? maxElapsedMs : null,
					modelCalls: totalModelCalls,
				},
			};
		}
		totalModelCalls += 1;
		return { ok: true };
	};

	// biome-ignore lint/correctness/noUnusedVariables: retained from the source adapter; planned chunk realm is recomputed per chunk
	const branchPaths = uniqueStrings([...collectVisibleRefPaths(allRefs), ...(fileOpsResult?.allPaths ?? [])]);
	const chunkOutputBudget =
		isFiniteNumber(plan.modelBudget?.estimatedOutputTokensPerChunk) &&
		plan.modelBudget.estimatedOutputTokensPerChunk > 0
			? Math.max(1, Math.floor(plan.modelBudget.estimatedOutputTokensPerChunk))
			: maxOutputTokens;
	const chunkMaxTokens =
		isFiniteNumber(plan.modelBudget?.maxOutputTokensPerCall) && plan.modelBudget.maxOutputTokensPerCall > 0
			? Math.min(maxOutputTokens, plan.modelBudget.maxOutputTokensPerCall)
			: maxOutputTokens;
	const chunkCallOptions = {
		...baseCallOptions,
		maxTokens:
			isFiniteNumber(opts.completeOptions?.maxTokens) && opts.completeOptions.maxTokens > 0
				? Math.min(opts.completeOptions.maxTokens, chunkMaxTokens)
				: chunkMaxTokens,
	};

	const chunks = [];
	for (const input of chunkInputs) {
		const { index, chunkPlan, chunkRefs, chunkRange } = input;
		if (signal && typeof signal.aborted === "boolean" && signal.aborted) {
			return failSeg("segmented-aborted", "Compaction was aborted before a segmented chunk call.", {
				chunkIndex: index,
				modelCalls: totalModelCalls,
			});
		}
		const chunkCheckpointId = `${hostMetadata.checkpointId}-chunk-${index + 1}`;
		const chunkBaseCheckpointId = index === 0 ? hostMetadata.baseCheckpointId : null;
		const chunkSupersedes = index === 0 ? [...hostMetadata.supersedes] : [];
		if (chunkCheckpointId === chunkBaseCheckpointId || chunkSupersedes.includes(chunkCheckpointId)) {
			return failSeg("checkpoint-id-collision", "Chunk checkpointId collides with host baseline/supersedes.", {
				chunkIndex: index,
			});
		}
		const chunkHostMetadata = {
			checkpointId: chunkCheckpointId,
			baseCheckpointId: chunkBaseCheckpointId,
			...(index === 0 && hostMetadata.legacySummaryId ? { legacySummaryId: hostMetadata.legacySummaryId } : {}),
			supersedes: chunkSupersedes,
			sourceRanges: [
				{
					startSeq: chunkRange.startSeq,
					endSeq: chunkRange.endSeq,
					...(Array.isArray(chunkRange.entryIds) && chunkRange.entryIds.length > 0
						? { entryIds: [...chunkRange.entryIds] }
						: {}),
				},
			],
			watermark: {
				...hostMetadata.watermark,
				chunkIndex: index,
				chunkCount: plan.chunks.length,
				chunkId: chunkPlan.chunkId ?? `chunk-${index}`,
			},
		};
		const chunkFileOps = extractFileOpsFromRefs(chunkRefs);
		const chunkRealmPaths = uniqueStrings([...collectVisibleRefPaths(chunkRefs), ...chunkFileOps.allPaths]);
		const chunkMaterials = buildMaterials([], [], chunkRefs, chunkFileOps, buildPromptMaterialProjection(opts));
		if (chunkMaterials.usableMaterialCount === 0) {
			return failSeg("chunk-no-usable-materials", "Chunk has no safe textual materials.", { chunkIndex: index });
		}
		let chunkPrompt = buildWorkingCheckpointPrompt({
			checkpointId: chunkHostMetadata.checkpointId,
			baseCheckpointId: chunkHostMetadata.baseCheckpointId,
			supersedes: chunkHostMetadata.supersedes,
			sourceRanges: chunkHostMetadata.sourceRanges,
			watermark: chunkHostMetadata.watermark,
			uncovered: Array.isArray(opts.uncovered) ? opts.uncovered : [],
			toVerify: Array.isArray(opts.toVerify) ? opts.toVerify : [],
			previousCheckpoint: index === 0 ? (previousCheckpoint ?? undefined) : undefined,
			legacyPreviousSummary: index === 0 ? (legacyPreviousSummary ?? undefined) : undefined,
			userRequirements: chunkMaterials.userRequirements,
			userConstraints: chunkMaterials.userConstraints,
			assistantVisibleTexts: chunkMaterials.assistantVisibleTexts,
			thinkingMaterial: chunkMaterials.thinkingMaterial,
			keyResults: chunkMaterials.keyResults,
			focus,
			outputBudgetTokens: chunkOutputBudget,
		});
		chunkPrompt += `\n## Segmented chunk context\nThis is chunk ${index + 1} of ${plan.chunks.length} (chunkId=${chunkPlan.chunkId ?? `chunk-${index}`}) for the same completed historical span. Summarize ONLY this chunk's supplied materials and preserve their raw anchors. The host metadata above is chunk-local and will be replaced by the final merged checkpoint metadata.\n`;
		const chunkPromptBudget = {
			...plannerBudget,
			outputReserveTokens: promptBudgetOutputReserve(plannerBudget, chunkCallOptions.maxTokens),
		};
		const budgetViolation = promptBudgetViolation(chunkPrompt, systemPrompt, chunkPromptBudget, textEstimator);
		if (budgetViolation) {
			return failSeg("chunk-over-budget", "Segmented chunk prompt exceeds the bounded model input budget.", {
				chunkIndex: index,
				chunkId: chunkPlan.chunkId ?? `chunk-${index}`,
				...budgetViolation.details,
				code: budgetViolation.code,
			});
		}
		const chunkCallIds = collectRefCallIds(chunkRefs);
		const chunkLengthRetryCeiling = allowsDefaultLengthRetry
			? computeLengthRetryCeiling({
					promptText: chunkPrompt,
					systemPrompt,
					textEstimator,
					model: hostModel,
				})
			: null;
		const chunkResult = await callValidatedCheckpointModel({
			complete,
			model: hostModel,
			systemPrompt,
			basePrompt: chunkPrompt,
			hostMetadata: chunkHostMetadata,
			maxAttempts: opts.maxRepairAttempts,
			callOptions: chunkCallOptions,
			lengthRetryCeiling: chunkLengthRetryCeiling,
			validateAcceptedCheckpoint: (checkpoint: any) => {
				const check = validateChunkCoverageAnchors(checkpoint, chunkRange, chunkCallIds, chunkRealmPaths);
				return check.ok ? { ok: true } : { ok: false, code: "coverage-invalid", errors: check.errors };
			},
			signal,
			deadlineMs: effectiveDeadlineMs,
			nowMs,
			beforeCall,
			usageSink,
			promptBudgetGuard: { plannerBudget, textEstimator },
		});
		if (!chunkResult.ok) {
			return failSeg(`chunk-${chunkResult.reason}`, `Segmented chunk ${index + 1} checkpoint generation failed.`, {
				chunkIndex: index,
				chunkId: chunkPlan.chunkId ?? `chunk-${index}`,
				...(chunkResult.details ?? {}),
				modelCalls: totalModelCalls,
			});
		}
		const anchorCheck = validateChunkCoverageAnchors(
			chunkResult.checkpoint,
			chunkRange,
			chunkCallIds,
			chunkRealmPaths,
		);
		if (!anchorCheck.ok) {
			return failSeg(
				"chunk-coverage-invalid",
				`Segmented chunk ${index + 1} checkpoint anchors do not cover/respect its chunk source range.`,
				{
					chunkIndex: index,
					chunkId: chunkPlan.chunkId ?? `chunk-${index}`,
					errors: anchorCheck.errors,
					modelCalls: totalModelCalls,
				},
			);
		}
		if (signal && typeof signal.aborted === "boolean" && signal.aborted) {
			return failSeg("segmented-aborted", "Compaction was aborted after a segmented chunk call.", {
				chunkIndex: index,
				modelCalls: totalModelCalls,
			});
		}
		chunks.push({
			index,
			chunkPlan,
			chunkRefs,
			chunkRange,
			chunkHostMetadata,
			checkpoint: chunkResult.checkpoint,
			rendered: chunkResult.rendered,
			modelCalls: chunkResult.modelCalls,
		});
	}

	let finalCheckpoint: any;
	let finalRendered: any;
	let mergeCalls = 0;

	if (outputMode === "deterministic-concat") {
		const merged = buildMergedDeterministicCheckpoint(chunks, hostMetadata, opts);
		const validation = validateWorkingCheckpoint(merged);
		if (!validation.ok) {
			return failSeg("segment-final-invalid", "Deterministically merged checkpoint failed validation.", {
				errors: describeErrors(validation.errors, 12),
				modelCalls: totalModelCalls,
			});
		}
		const rendered = renderWorkingCheckpoint(merged);
		const reparsed = parseWorkingCheckpoint(rendered);
		if (!reparsed.ok || !reparsed.value) {
			return failSeg("segment-final-invalid", "Deterministically merged checkpoint failed strict reparse.", {
				errors: describeErrors(reparsed.errors, 12),
				modelCalls: totalModelCalls,
			});
		}
		const metadataCheck = validateHostMetadata(reparsed.value, hostMetadata);
		if (!metadataCheck.ok) {
			return failSeg("segment-metadata-mismatch", "Deterministically merged checkpoint metadata mismatch.", {
				errors: describeErrors(metadataCheck.errors, 12),
				modelCalls: totalModelCalls,
			});
		}
		finalCheckpoint = reparsed.value;
		finalRendered = rendered;
		mergeCalls = 0;
	} else {
		// single-merge: exactly one merge model call over chunk notes only, never raw span.
		if (!plan.merge?.required || plan.calls?.mergeCallRequired !== true || plan.calls?.mergeCalls !== 1) {
			return failSeg("merge-plan-invalid", "Planner single-merge plan is missing required one-merge metadata.", {
				mergeRequired: plan.merge?.required ?? null,
				mergeCalls: plan.calls?.mergeCalls ?? null,
				mergeCallRequired: plan.calls?.mergeCallRequired ?? null,
				modelCalls: totalModelCalls,
			});
		}
		const mergeInputBudget = plan.merge?.inputEstimatedTokens;
		if (!isFiniteNumber(mergeInputBudget) || mergeInputBudget <= 0) {
			return failSeg("merge-budget-invalid", "Planner merge inputEstimatedTokens is invalid.", {
				inputEstimatedTokens: mergeInputBudget ?? null,
				modelCalls: totalModelCalls,
			});
		}
		const chunkNotes = chunks.map((chunk: any) => {
			const chunkId = chunk.chunkPlan.chunkId ?? `chunk-${chunk.index}`;
			return {
				text: `--- Chunk ${chunk.index + 1}/${chunks.length} (chunkId=${chunkId}, sourceRanges=${JSON.stringify(chunk.chunkRange)}) ---\n${chunk.rendered.trim()}`,
				anchors: [],
			};
		});
		let notesTokens = 0;
		for (const note of chunkNotes) {
			const tokens = safeTextTokens(textEstimator, note.text);
			if (tokens === null) {
				return failSeg("token-estimation-failed", "Text token estimator failed while measuring merge notes.", {
					modelCalls: totalModelCalls,
				});
			}
			notesTokens += tokens;
		}
		if (!(notesTokens <= mergeInputBudget)) {
			return failSeg("merge-input-over-budget", "Chunk merge notes exceed planner merge.inputEstimatedTokens.", {
				notesTokens,
				mergeInputBudget,
				modelCalls: totalModelCalls,
			});
		}
		const mergeOutputBudget =
			isFiniteNumber(plan.merge?.estimatedOutputTokens) && plan.merge.estimatedOutputTokens > 0
				? Math.min(maxOutputTokens, Math.floor(plan.merge.estimatedOutputTokens))
				: maxOutputTokens;
		let mergePrompt = buildWorkingCheckpointPrompt({
			checkpointId: hostMetadata.checkpointId,
			baseCheckpointId: hostMetadata.baseCheckpointId,
			legacySummaryId: hostMetadata.legacySummaryId,
			supersedes: hostMetadata.supersedes,
			sourceRanges: hostMetadata.sourceRanges,
			watermark: hostMetadata.watermark,
			uncovered: Array.isArray(opts.uncovered) ? opts.uncovered : [],
			toVerify: Array.isArray(opts.toVerify) ? opts.toVerify : [],
			keyResults: chunkNotes,
			focus,
			outputBudgetTokens: mergeOutputBudget,
		});
		mergePrompt += [
			"",
			"## Segmented merge task (single merge call)",
			"You are performing the single allowed merge call for chunk Working Checkpoint notes of one completed historical span.",
			"Synthesize exactly ONE final Working Checkpoint from the chunk notes above only; do not re-summarize raw messages and do not call tools.",
			"Merge and deduplicate all eight sections in order; preserve every chunk's old user requirements/constraints, decisions, rejected paths, evidence/artifacts and raw anchors; preserve any chunk uncovered/toVerify items.",
			"Copy the final host metadata JSON block above verbatim (checkpointId/baseCheckpointId/supersedes/sourceRanges/watermark are the final host values, not chunk metadata).",
			"Never use checkpoint/summary/derived anchors; only raw, baseline:<baseCheckpointId> or legacy:<legacySummaryId> continuity anchors. Preserve all carried_fact/constraint/decision items and exact identifiers from chunk notes. Output only the final Working Checkpoint markdown.",
			"",
		].join("\n");
		// Keep the merge call's API output cap separate from the visible final
		// checkpoint budget (same reasoning as single/chunk calls): real reasoning
		// models may need thousands of output tokens before emitting the concise
		// merged checkpoint. Using the visible budget (e.g. 2048) as maxTokens can
		// truncate reasoning and fail the single non-retried merge call.
		const mergeCallMaxTokens =
			isFiniteNumber(plan.modelBudget?.maxOutputTokensPerCall) && plan.modelBudget.maxOutputTokensPerCall > 0
				? Math.min(maxOutputTokens, plan.modelBudget.maxOutputTokensPerCall)
				: maxOutputTokens;
		const mergePromptBudget = {
			...plannerBudget,
			outputReserveTokens: promptBudgetOutputReserve(plannerBudget, mergeCallMaxTokens),
		};
		const budgetViolation = promptBudgetViolation(mergePrompt, systemPrompt, mergePromptBudget, textEstimator);
		if (budgetViolation) {
			return failSeg("merge-input-over-budget", "Merge prompt exceeds the bounded model input budget.", {
				notesTokens,
				mergeInputBudget,
				...budgetViolation.details,
				code: budgetViolation.code,
				modelCalls: totalModelCalls,
			});
		}
		const mergeCallOptions = {
			...baseCallOptions,
			maxTokens:
				isFiniteNumber(opts.completeOptions?.maxTokens) && opts.completeOptions.maxTokens > 0
					? Math.min(opts.completeOptions.maxTokens, mergeCallMaxTokens)
					: mergeCallMaxTokens,
		};
		const chunkRawAnchors = uniqueStrings(
			chunks.flatMap((chunk: any) =>
				Array.isArray(chunk.checkpoint?.sections?.rawAnchors) ? chunk.checkpoint.sections.rawAnchors : [],
			),
		);
		const mergeResult = await callValidatedCheckpointModel({
			complete,
			model: hostModel,
			systemPrompt,
			basePrompt: mergePrompt,
			hostMetadata,
			maxAttempts: 0, // exactly one merge call; no second merge / recursive merge
			callOptions: mergeCallOptions,
			signal,
			deadlineMs: effectiveDeadlineMs,
			nowMs,
			beforeCall,
			usageSink,
			promptBudgetGuard: { plannerBudget, textEstimator },
			validateAcceptedCheckpoint: (checkpoint: any) => {
				const finalRaw = Array.isArray(checkpoint?.sections?.rawAnchors) ? checkpoint.sections.rawAnchors : [];
				const missing = chunkRawAnchors.filter((anchor: any) => !finalRaw.includes(anchor));
				if (missing.length > 0) {
					return {
						ok: false,
						code: "content-dropped",
						errors: missing.slice(0, 24).map((anchor: any) => ({
							code: "merge-anchor-dropped",
							path: "sections.rawAnchors",
							message: `Merge output dropped chunk raw anchor ${anchor}.`,
						})),
					};
				}
				return { ok: true };
			},
		});
		if (!mergeResult.ok) {
			return failSeg(
				`merge-${mergeResult.reason}`,
				"Single merge call failed to produce a valid final Working Checkpoint.",
				{
					...(mergeResult.details ?? {}),
					modelCalls: totalModelCalls,
				},
			);
		}
		if (mergeResult.modelCalls !== 1) {
			return failSeg("merge-plan-invalid", "Single-merge path did not execute exactly one merge call.", {
				mergeCalls: mergeResult.modelCalls,
				modelCalls: totalModelCalls,
			});
		}
		mergeCalls = 1;
		finalCheckpoint = mergeResult.checkpoint;
		finalRendered = mergeResult.rendered;
	}

	const audit = buildSegmentationAudit(plan, chunks, outputMode, mergeCalls, totalModelCalls);
	return {
		ok: true,
		checkpoint: finalCheckpoint,
		rendered: finalRendered,
		usage: combineUsages(usageSink),
		modelCalls: totalModelCalls,
		audit,
	};
}

function buildPromptMaterialProjection(options: any) {
	return {
		maxUserMaterialChars: options.maxUserMaterialChars,
		maxAssistantTextChars: options.maxAssistantTextChars,
		maxThinkingChars: options.maxThinkingChars,
		maxToolResultChars: options.maxToolResultChars,
		toolResultPruneThresholdChars: options.toolResultPruneThresholdChars,
		toolResultHeadChars: options.toolResultHeadChars,
		toolResultTailChars: options.toolResultTailChars,
		maxToolCallArgChars: options.maxToolCallArgChars,
		includeThinking: options.includeThinking,
	};
}

/**
 * Handle one `session_before_compact` event. Returns:
 *  - `undefined` when disabled or when `event.reason` is not in
 *    `handledReasons` (intentional Pi native behavior);
 *  - `{compaction, diagnostics}` on success;
 *  - `{cancel:true, reason, diagnostics}` on any handled-reason failure.
 * Never throws (all unexpected exceptions are converted to cancel).
 */
export async function handleWorkingCheckpointCompaction(
	event: any,
	ctx: any,
	options: CompactionAdapterOptions | null | undefined = {},
): Promise<CompactionAdapterHandleResult> {
	const opts = normalizeAdapterOptions(options);
	const reason = event?.reason;
	if (!opts.enabled) return undefined;
	if (!opts.handledReasons.includes(reason)) return undefined;

	const diagnostics: any[] = [];
	const attemptedUsageSink: any[] = [];
	let lockStore = null;
	let lockKey = null;
	let lockToken = null;
	const fail = (code: any, message: any, details?: any) => {
		emitDiagnostic(opts, diagnostics, code, message, details);
		const base = cancelResult(code, diagnostics);
		const attemptedUsage = combineUsages(attemptedUsageSink);
		return attemptedUsage ? { ...base, attemptedUsage } : base;
	};

	try {
		if (!isPlainObject(event)) return fail("invalid-event", "Compaction event must be an object.");
		if (!isPlainObject(ctx)) return fail("invalid-context", "Extension context must be an object.");
		if (!VALID_REASONS.includes(reason))
			return fail("invalid-reason", `Unsupported compaction reason: ${String(reason)}.`);
		if (!opts.handledReasons.includes(reason)) return undefined;

		if (typeof ctx.hasPendingMessages === "function" && ctx.hasPendingMessages() === true) {
			return fail("pending-messages", "Refusing to compact while queued user messages are pending.");
		}
		if (
			opts.busy === true ||
			opts.streaming === true ||
			opts.pendingApproval === true ||
			(Array.isArray(opts.pendingToolCallIds) && opts.pendingToolCallIds.length > 0)
		) {
			return fail(
				"busy-or-pending",
				"Refusing to compact while busy/streaming/pending approval or tool calls exist.",
			);
		}
		if (typeof opts.isBusy === "function") {
			let busy = true;
			try {
				busy = opts.isBusy(event, ctx) === true;
			} catch {
				busy = true;
			}
			if (busy)
				return fail("busy-or-pending", "Refusing to compact because injected busy gate reported active work.");
		}

		const signal = event.signal;
		if (signal && typeof signal.aborted === "boolean" && signal.aborted) {
			return fail("aborted", "Compaction was aborted before checkpoint generation.");
		}

		const sessionManager = ctx.sessionManager;
		if (
			!isPlainObject(sessionManager) ||
			typeof sessionManager.getBranch !== "function" ||
			typeof sessionManager.buildSessionProjection !== "function"
		) {
			return fail("session-manager-unavailable", "Read-only session manager APIs are unavailable.");
		}
		lockStore = opts.sessionLocks instanceof Map ? opts.sessionLocks : DEFAULT_SESSION_LOCKS;
		const rawLockKey =
			typeof sessionManager.getSessionId === "function" ? sessionManager.getSessionId() : sessionManager;
		lockKey = isNonEmptyString(rawLockKey) ? rawLockKey : sessionManager;
		if (lockStore.has(lockKey)) {
			return fail("locked", "Another compaction adapter invocation for this session is already in progress.");
		}
		lockToken = Symbol("compaction-adapter-lock");
		lockStore.set(lockKey, lockToken);
		const branchEntries = Array.isArray(event.branchEntries) ? event.branchEntries : sessionManager.getBranch();
		if (!Array.isArray(branchEntries) || branchEntries.length === 0) {
			return fail("branch-unavailable", "Active branch entries are unavailable or empty.");
		}
		if (branchEntries.some((entry: any) => !isPlainObject(entry) || !isNonEmptyString(entry.id))) {
			return fail("invalid-branch-entries", "Branch entries contain invalid entries.");
		}
		const currentBranch = sessionManager.getBranch();
		if (
			!Array.isArray(currentBranch) ||
			currentBranch.length !== branchEntries.length ||
			currentBranch.some((entry: any, index: any) => entry?.id !== branchEntries[index]?.id)
		) {
			return fail(
				"branch-snapshot-mismatch",
				"Event branchEntries does not match the current active branch snapshot.",
			);
		}
		const projection = sessionManager.buildSessionProjection();
		if (!isPlainObject(projection) || !Array.isArray(projection.entries) || projection.entries.length === 0) {
			return fail("projection-unavailable", "Active session projection is unavailable.");
		}
		const projectionEntries = projection.entries;
		const projectionContextEdits = new Map();
		for (const entry of projectionEntries) {
			const se = entry?.sourceEntry;
			if (se?.type === "context_edit" && isNonEmptyString(se.targetId)) projectionContextEdits.set(se.targetId, se);
		}

		const preparation = event.preparation;
		if (!isPlainObject(preparation))
			return fail("invalid-preparation", "Compaction preparation is missing or invalid.");
		if (!isNonEmptyString(preparation.firstKeptEntryId))
			return fail("invalid-preparation", "preparation.firstKeptEntryId must be a non-empty entry ID.");
		if (!isFiniteNumber(preparation.tokensBefore) || preparation.tokensBefore < 0) {
			return fail("invalid-preparation", "preparation.tokensBefore must be a finite non-negative number.");
		}
		if (!Array.isArray(preparation.messagesToSummarize) || !Array.isArray(preparation.turnPrefixMessages)) {
			return fail("invalid-preparation", "preparation message arrays are invalid.");
		}
		if (typeof preparation.isSplitTurn !== "boolean")
			return fail("invalid-preparation", "preparation.isSplitTurn must be boolean.");

		let fileOpsResult = extractFileOperations(preparation);
		if (!fileOpsResult.ok) {
			return fail("file-ops-invalid", "preparation.fileOps must provide readable read/written/edited path sets.", {
				field: fileOpsResult.field,
			});
		}

		const branchById = new Map();
		const branchSeqById = new Map();
		for (let index = 0; index < branchEntries.length; index += 1) {
			branchById.set(branchEntries[index].id, branchEntries[index]);
			branchSeqById.set(branchEntries[index].id, index);
		}
		const firstKeptEntryId = preparation.firstKeptEntryId;
		if (!branchById.has(firstKeptEntryId)) {
			return fail(
				"first-kept-not-on-branch",
				"preparation.firstKeptEntryId does not exist on the active raw branch.",
			);
		}
		const firstKeptIndex = projectionEntries.findIndex((entry: any) => entry?.sourceEntry?.id === firstKeptEntryId);
		if (firstKeptIndex < 0) {
			return fail(
				"first-kept-not-in-projection",
				"preparation.firstKeptEntryId is not part of the active projection.",
			);
		}
		const firstKeptProjectionEntry = projectionEntries[firstKeptIndex];
		if (!isPlainObject(firstKeptProjectionEntry.sourceEntry)) {
			return fail("invalid-first-kept", "First kept projection entry has no source entry.");
		}
		if (
			firstKeptProjectionEntry.sourceEntry.type === "compaction" ||
			firstKeptProjectionEntry.sourceEntry.type === "context_edit"
		) {
			return fail("invalid-first-kept", "firstKeptEntryId must not point at a compaction/context_edit entry.");
		}
		const firstKeptMessages = projectedMessagesNonSystem(firstKeptProjectionEntry);
		const rawFirstKeptEntry = branchById.get(firstKeptEntryId);
		if (rawFirstKeptEntry?.type === "message" && rawFirstKeptEntry.message?.role === "toolResult") {
			return fail("first-kept-tool-result", "firstKeptEntryId must not be a toolResult entry.");
		}
		if (firstKeptMessages.length === 0) {
			// Pi overflow recovery legally keeps an omitted failed-assistant entry as
			// firstKeptEntryId (context_edit replacement:null). Only that exact shape
			// is allowed; arbitrary contentless/metadata entries are rejected.
			const omittedByEdit = projectionEntries.some(
				(entry: any) =>
					entry?.sourceEntry?.type === "context_edit" &&
					entry.sourceEntry.targetId === firstKeptEntryId &&
					entry.sourceEntry.replacement === null,
			);
			if (!omittedByEdit) {
				return fail(
					"invalid-first-kept",
					"firstKeptEntryId must point at an entry with active non-system content (or a context_edit omission).",
				);
			}
		}
		if (firstKeptMessages.some((message: any) => message.role === "toolResult")) {
			return fail("first-kept-tool-result", "firstKeptEntryId must not be a toolResult entry.");
		}

		const prevCompactionIndex = projectionEntries.findIndex(
			(entry: any) =>
				entry?.sourceEntry?.type === "compaction" && Array.isArray(entry.messages) && entry.messages.length > 0,
		);
		const boundaryStart = prevCompactionIndex >= 0 ? prevCompactionIndex + 1 : 0;
		if (firstKeptIndex < boundaryStart) {
			return fail(
				"first-kept-before-compaction-boundary",
				"firstKeptEntryId lies before the previous compaction boundary.",
			);
		}
		const previousSummaryRaw =
			typeof preparation.previousSummary === "string" && preparation.previousSummary.trim().length > 0
				? preparation.previousSummary
				: undefined;
		if (prevCompactionIndex >= 0) {
			const actualPreviousSummary = projectionEntries[prevCompactionIndex]?.sourceEntry?.summary;
			if (previousSummaryRaw !== actualPreviousSummary) {
				return fail(
					"previous-summary-mismatch",
					"preparation.previousSummary does not match the active previous compaction entry.",
				);
			}
		} else if (previousSummaryRaw !== undefined) {
			return fail(
				"previous-summary-mismatch",
				"previousSummary supplied without an active previous compaction entry.",
			);
		}

		let previousStatus = "none";
		let previousCheckpoint = null;
		let legacyPreviousSummary = null;
		if (previousSummaryRaw !== undefined) {
			const parsedPrevious = parseWorkingCheckpoint(previousSummaryRaw);
			if (parsedPrevious.ok && parsedPrevious.value) {
				previousStatus = "valid";
				previousCheckpoint = parsedPrevious.value;
				// Recompute host navigation on the new branch instead of recursively summarizing it.
				if (previousCheckpoint.toVerify.at(-1)?.text.startsWith(RECALL_GUIDE)) previousCheckpoint.toVerify.pop();
				emitDiagnostic(
					opts,
					diagnostics,
					"previous-checkpoint-valid",
					"Previous summary is a valid Working Checkpoint baseline.",
					{
						checkpointId: previousCheckpoint.checkpointId,
					},
				);
			} else {
				previousStatus = "legacy";
				const legacySummaryId = `legacy-${createHash("sha256").update(previousSummaryRaw, "utf8").digest("hex").slice(0, 16)}`;
				legacyPreviousSummary = { id: legacySummaryId, text: previousSummaryRaw };
				emitDiagnostic(
					opts,
					diagnostics,
					"previous-summary-legacy-continuity",
					"Previous summary is not a Working Checkpoint; carrying it as derived legacy continuity (not evidence) instead of dropping it.",
					{
						legacySummaryId,
						errors: describeErrors(parsedPrevious.errors, 4),
					},
				);
			}
		}

		const startsTurn = isProjectedTurnStart(firstKeptProjectionEntry);
		let turnStartIndex = -1;
		if (!startsTurn) {
			for (let index = firstKeptIndex; index >= boundaryStart; index -= 1) {
				if (isProjectedTurnStart(projectionEntries[index])) {
					turnStartIndex = index;
					break;
				}
			}
		}
		const expectedSplitTurn = !startsTurn && turnStartIndex !== -1;
		if (preparation.isSplitTurn !== expectedSplitTurn) {
			return fail(
				"split-turn-mismatch",
				"preparation.isSplitTurn does not match the active projection cut boundary.",
				{
					provided: preparation.isSplitTurn,
					expected: expectedSplitTurn,
				},
			);
		}
		if (expectedSplitTurn && opts.allowSplitTurn === false) {
			return fail("split-turn-disallowed", "Split-turn preparation is disabled by adapter options.");
		}

		let historyRefsResult: any;
		let prefixRefsResult: any;
		if (expectedSplitTurn) {
			historyRefsResult = flattenProjectedRange(
				projectionEntries,
				boundaryStart,
				turnStartIndex,
				branchSeqById,
				projectionContextEdits,
			);
			prefixRefsResult = flattenProjectedRange(
				projectionEntries,
				turnStartIndex,
				firstKeptIndex,
				branchSeqById,
				projectionContextEdits,
			);
		} else {
			historyRefsResult = flattenProjectedRange(
				projectionEntries,
				boundaryStart,
				firstKeptIndex,
				branchSeqById,
				projectionContextEdits,
			);
			prefixRefsResult = { ok: true, refs: [] };
		}
		if (!historyRefsResult.ok) {
			return fail(
				"projection-entry-not-in-branch",
				"A summarized projection entry is missing from the active raw branch.",
				{ entryId: historyRefsResult.entryId },
			);
		}
		if (!prefixRefsResult.ok) {
			return fail(
				"projection-entry-not-in-branch",
				"A split-turn prefix projection entry is missing from the active raw branch.",
				{ entryId: prefixRefsResult.entryId },
			);
		}
		const historyRefs = historyRefsResult.refs;
		const prefixRefs = prefixRefsResult.refs;
		if (expectedSplitTurn && prefixRefs.length === 0) {
			return fail(
				"split-prefix-empty",
				"Split-turn preparation has no turn-prefix messages in the active projection.",
			);
		}

		const historyCompare = compareMessageLists(historyRefs, preparation.messagesToSummarize);
		if (!historyCompare.ok) {
			return fail(
				"preparation-interval-mismatch",
				"preparation.messagesToSummarize does not match the active projection span.",
				{
					expectedCount: historyCompare.expectedCount,
					actualCount: historyCompare.actualCount,
					mismatchIndex: historyCompare.mismatchIndex,
				},
			);
		}
		const prefixCompare = compareMessageLists(prefixRefs, preparation.turnPrefixMessages);
		if (!prefixCompare.ok) {
			return fail(
				"preparation-interval-mismatch",
				"preparation.turnPrefixMessages does not match the active split-turn prefix span.",
				{
					expectedCount: prefixCompare.expectedCount,
					actualCount: prefixCompare.actualCount,
					mismatchIndex: prefixCompare.mismatchIndex,
				},
			);
		}
		const allRefs = [...historyRefs, ...prefixRefs];
		if (allRefs.length === 0)
			return fail("nothing-to-summarize", "Summarized span contains no active non-system messages.");

		// File anchor/evidence realm is restricted to visible raw materials in
		// this summarized span. Host preparation.fileOps is filtered through the
		// same visible-path set so hidden tool calls or kept-tail files cannot leak
		// into materials or support historical evidence.
		const visibleSpanOps = collectVisibleRefFileOps(allRefs);
		fileOpsResult = filterFileOpsResultToVisiblePaths(fileOpsResult, visibleSpanOps);

		const toolPairResult = validateToolPairs(projectionEntries, firstKeptIndex, firstKeptProjectionEntry);
		if (!toolPairResult.ok) {
			return fail(toolPairResult.reason, "Tool call/result pairing is invalid across the compaction cut.", {
				callId: toolPairResult.callId ?? null,
				projectionIndex: toolPairResult.projectionIndex ?? null,
			});
		}

		const historyRange = refsToRange(historyRefs);
		const prefixRange = refsToRange(prefixRefs);
		let sourceRanges: any;
		if (expectedSplitTurn) {
			if (!prefixRange) return fail("source-range-unavailable", "Split-turn prefix source range is unavailable.");
			if (!historyRange) {
				sourceRanges = [prefixRange];
			} else {
				if (historyRange.endSeq >= prefixRange.startSeq) {
					return fail(
						"source-range-order",
						"Split-turn history and prefix source ranges overlap or are out of order.",
					);
				}
				if (prefixRange.startSeq > historyRange.endSeq + 1) {
					historyRange.endSeq = prefixRange.startSeq - 1;
				}
				sourceRanges = [historyRange, prefixRange];
			}
		} else {
			const range = refsToRange(allRefs);
			if (!range) return fail("source-range-unavailable", "Summarized-span source range is unavailable.");
			sourceRanges = [range];
		}
		sourceRanges = sourceRanges.map((range: any) => ({
			startSeq: range.startSeq,
			endSeq: range.endSeq,
			...(Array.isArray(range.entryIds) && range.entryIds.length > 0 ? { entryIds: [...range.entryIds] } : {}),
		}));
		const overallStartSeq = Math.min(...sourceRanges.map((range: any) => range.startSeq));
		const overallEndSeq = Math.max(...sourceRanges.map((range: any) => range.endSeq));

		const materials = buildMaterials(
			historyRefs,
			prefixRefs,
			allRefs,
			fileOpsResult,
			buildPromptMaterialProjection(opts),
		);
		if (materials.usableMaterialCount === 0) {
			return fail("no-usable-materials", "No safe textual materials could be constructed from the summarized span.");
		}

		const leafId = typeof sessionManager.getLeafId === "function" ? (sessionManager.getLeafId() ?? null) : null;
		const branchId = isNonEmptyString(opts.branchId) ? opts.branchId : leafId !== null ? `branch:${leafId}` : null;
		const watermark = {
			entryCount: branchEntries.length,
			leafId,
			branchId,
			generation: opts.generation ?? null,
			capturedAt: opts.capturedAt ?? null,
		};

		const baseCheckpointId = previousCheckpoint ? previousCheckpoint.checkpointId : null;
		const supersedes = uniqueStrings([
			...(previousCheckpoint?.supersedes ?? []),
			...(previousCheckpoint ? [previousCheckpoint.checkpointId] : []),
			...(Array.isArray(opts.supersedes) ? opts.supersedes.filter((id: any) => typeof id === "string") : []),
		]);
		let checkpointId: string;
		if (isNonEmptyString(opts.checkpointId)) {
			checkpointId = opts.checkpointId;
			if (checkpointId === baseCheckpointId || supersedes.includes(checkpointId)) {
				return fail(
					"checkpoint-id-collision",
					"Explicit checkpointId collides with the previous checkpoint baseline/supersedes.",
				);
			}
		} else {
			checkpointId = `wc-${randomUUID()}`;
			let guard = 0;
			while ((checkpointId === baseCheckpointId || supersedes.includes(checkpointId)) && guard < 4) {
				checkpointId = `wc-${randomUUID()}`;
				guard += 1;
			}
		}
		const hostMetadata = {
			checkpointId,
			baseCheckpointId,
			...(legacyPreviousSummary ? { legacySummaryId: legacyPreviousSummary.id } : {}),
			supersedes,
			sourceRanges,
			watermark,
		};

		const hostModel = opts.model ?? ctx.model;
		const complete =
			typeof opts.complete === "function"
				? opts.complete
				: typeof ctx.modelRegistry?.complete === "function"
					? ctx.modelRegistry.complete.bind(ctx.modelRegistry)
					: null;
		if (!complete) return fail("model-client-unavailable", "No model completion client is available.");
		if (!isPlainObject(hostModel))
			return fail("model-unavailable", "No active model is available for checkpoint generation.");

		const textEstimator = resolveTextTokenEstimator(opts);
		// Long real spans carry many source-range entryIds in the required host
		// metadata. Ensure the effective output budget can at least emit the
		// metadata itself plus the checkpoint sections; otherwise final/merge
		// checkpoints are guaranteed to exceed maxTokens and single-merge notes
		// cannot fit the planner's merge input budget (real replay ab3a0cbd).
		const metadataJsonTokensRaw = safeTextTokens(textEstimator, JSON.stringify(hostMetadata));
		const metadataJsonTokens = isFiniteNumber(metadataJsonTokensRaw)
			? metadataJsonTokensRaw
			: defaultCheckpointTokenEstimator(JSON.stringify(hostMetadata));
		const metadataTokensCeil = Math.max(0, Math.ceil(metadataJsonTokens));
		// Small/synthetic fixtures keep the configured budget unchanged. Long real
		// spans have large mandatory metadata (all source-range entryIds) repeated
		// in final/merged checkpoints and in each chunk note; reserve at least two
		// metadata copies plus section/format headroom so single-merge notes and
		// final output fit both planner and model call limits.
		const metadataOutputFloor = metadataTokensCeil > 256 ? metadataTokensCeil * 2 + 2048 : 0;
		const modelContextWindow =
			isFiniteNumber(hostModel?.contextWindow) && hostModel.contextWindow > 0
				? hostModel.contextWindow
				: isPlainObject(opts.modelBudget) &&
						isFiniteNumber(opts.modelBudget.inputLimitTokens) &&
						opts.modelBudget.inputLimitTokens > 0
					? opts.modelBudget.inputLimitTokens
					: null;
		// Keep the API output cap (including real-model reasoning tokens) separate
		// from small/medium context windows: never let the default 8192 cap consume
		// a small model window. At >=81,920 tokens the full configured cap applies.
		const contextAdaptiveOutputCap = isFiniteNumber(modelContextWindow)
			? Math.max(1024, Math.floor(modelContextWindow * 0.1))
			: opts.maxOutputTokens;
		// Separate the API call cap (must cover real-model reasoning tokens) from the
		// planner's visible-checkpoint output estimate. Only the built-in default
		// adapts to small/medium context windows and uses a compact planner estimate;
		// explicit maxOutputTokens values are honored as configured.
		const usesDefaultOutputCap =
			opts.maxOutputTokensExplicit !== true && opts.maxOutputTokens === COMPACTION_ADAPTER_DEFAULTS.maxOutputTokens;
		const adaptedCallCap = usesDefaultOutputCap
			? Math.max(1024, Math.min(opts.maxOutputTokens, contextAdaptiveOutputCap))
			: opts.maxOutputTokens;
		const planningOutputBase = usesDefaultOutputCap ? Math.max(1024, Math.min(2048, adaptedCallCap)) : adaptedCallCap;
		if (!usesDefaultOutputCap && metadataOutputFloor > adaptedCallCap) {
			return fail(
				"output-budget-below-metadata",
				"Explicit maxOutputTokens is a hard cap but is too small to fit the required host metadata and checkpoint sections.",
				{
					maxOutputTokens: adaptedCallCap,
					metadataOutputFloor,
					metadataTokensCeil,
				},
			);
		}
		const planningOutputTokens = Math.min(32_768, Math.max(planningOutputBase, metadataOutputFloor));
		const maxOutputTokens = usesDefaultOutputCap
			? Math.min(32_768, Math.max(adaptedCallCap, planningOutputTokens))
			: adaptedCallCap;
		const messageEstimator = resolveMessageTokenEstimator(opts);
		const systemPrompt = isNonEmptyString(opts.systemPrompt) ? opts.systemPrompt : WORKING_CHECKPOINT_SYSTEM_PROMPT;
		const focusRaw =
			typeof opts.focus === "string"
				? opts.focus
				: typeof event.customInstructions === "string"
					? event.customInstructions
					: "";
		const focus = isNonEmptyString(focusRaw) ? sanitizeMaterialText(focusRaw, opts.maxFocusChars) : "";

		const basePlanningPrompt = buildWorkingCheckpointPrompt({
			checkpointId,
			baseCheckpointId,
			supersedes,
			sourceRanges,
			watermark,
			uncovered: Array.isArray(opts.uncovered) ? opts.uncovered : [],
			toVerify: Array.isArray(opts.toVerify) ? opts.toVerify : [],
			previousCheckpoint: previousCheckpoint ?? undefined,
			legacyPreviousSummary: legacyPreviousSummary ?? undefined,
			userRequirements: [],
			userConstraints: [],
			assistantVisibleTexts: [],
			thinkingMaterial: [],
			keyResults: [],
			focus,
			outputBudgetTokens: planningOutputTokens,
		});
		const buildSinglePrompt = () =>
			buildWorkingCheckpointPrompt({
				checkpointId,
				baseCheckpointId,
				supersedes,
				sourceRanges,
				watermark,
				uncovered: Array.isArray(opts.uncovered) ? opts.uncovered : [],
				toVerify: Array.isArray(opts.toVerify) ? opts.toVerify : [],
				previousCheckpoint: previousCheckpoint ?? undefined,
				legacyPreviousSummary: legacyPreviousSummary ?? undefined,
				userRequirements: materials.userRequirements,
				userConstraints: materials.userConstraints,
				assistantVisibleTexts: materials.assistantVisibleTexts,
				thinkingMaterial: materials.thinkingMaterial,
				keyResults: materials.keyResults,
				focus,
				outputBudgetTokens: maxOutputTokens,
			});

		const modelBudgetRaw = isPlainObject(opts.modelBudget) ? opts.modelBudget : {};
		const inputLimitTokens =
			isFiniteNumber(modelBudgetRaw.inputLimitTokens) && modelBudgetRaw.inputLimitTokens > 0
				? modelBudgetRaw.inputLimitTokens
				: isFiniteNumber(hostModel?.contextWindow) && hostModel.contextWindow > 0
					? hostModel.contextWindow
					: NaN;
		if (!isFiniteNumber(inputLimitTokens) || inputLimitTokens <= 0) {
			return fail(
				"model-budget-unavailable",
				"A positive model input limit/token budget is required for bounded planning.",
			);
		}
		let basePromptTokens = safeTextTokens(textEstimator, basePlanningPrompt);
		if (basePromptTokens === null) basePromptTokens = defaultCheckpointTokenEstimator(basePlanningPrompt);
		let systemPromptTokens = safeTextTokens(textEstimator, systemPrompt);
		if (systemPromptTokens === null) systemPromptTokens = defaultCheckpointTokenEstimator(systemPrompt);
		const defaultPromptTokens = basePromptTokens + systemPromptTokens;
		const plannerBudget = {
			inputLimitTokens,
			promptOverheadTokens: isFiniteNumber(modelBudgetRaw.promptOverheadTokens)
				? modelBudgetRaw.promptOverheadTokens
				: defaultPromptTokens,
			// The base prompt already carries one metadata copy; reserve one more copy
			// for chunk/merge metadata variance (conservative; may segment earlier).
			metadataOverheadTokens: isFiniteNumber(modelBudgetRaw.metadataOverheadTokens)
				? modelBudgetRaw.metadataOverheadTokens
				: metadataTokensCeil,
			outputReserveTokens: isFiniteNumber(modelBudgetRaw.outputReserveTokens)
				? modelBudgetRaw.outputReserveTokens
				: planningOutputTokens,
			fixedWrapperTokens: isFiniteNumber(modelBudgetRaw.fixedWrapperTokens) ? modelBudgetRaw.fixedWrapperTokens : 0,
			finalBudgetTokens: isFiniteNumber(modelBudgetRaw.finalBudgetTokens)
				? modelBudgetRaw.finalBudgetTokens
				: planningOutputTokens,
			maxOutputTokensPerCall: isFiniteNumber(modelBudgetRaw.maxOutputTokensPerCall)
				? modelBudgetRaw.maxOutputTokensPerCall
				: maxOutputTokens,
			estimatedOutputTokensPerChunk: isFiniteNumber(modelBudgetRaw.estimatedOutputTokensPerChunk)
				? modelBudgetRaw.estimatedOutputTokensPerChunk
				: Math.max(1, Math.floor(planningOutputTokens / 2)),
		};

		// Build planner units from the summarized projection entries; each unit's
		// tokens are the sum of the active projected message estimates so the
		// replaced-span estimate and planning input stay consistent.
		const plannerUnits = [];
		const refsByUnitId = new Map();
		const seenProjectionIndexes = new Set();
		for (const ref of allRefs) {
			const unitId = unitIdForRef(ref);
			if (!refsByUnitId.has(unitId)) refsByUnitId.set(unitId, []);
			refsByUnitId.get(unitId).push(ref);
			if (seenProjectionIndexes.has(ref.projectionIndex)) continue;
			seenProjectionIndexes.add(ref.projectionIndex);
			const entryRefs = refsByUnitId.get(unitId);
			let unitTokens = 0;
			for (const item of entryRefs) {
				const tokens = messageEstimator(item.message);
				if (!isFiniteNumber(tokens) || tokens < 0) {
					return fail("token-estimation-failed", "Injected message token estimator returned an invalid value.");
				}
				unitTokens += tokens;
			}
			plannerUnits.push({
				id: unitId,
				seq: Math.min(...entryRefs.map((item: any) => item.seq)),
				tokens: unitTokens,
				text: "span-unit",
				...plannerUnitPairingFields(entryRefs),
			});
		}
		if (plannerUnits.length === 0)
			return fail("nothing-to-summarize", "No planner units available for the summarized span.");
		const planOptions: any = {
			prefixClosed: true,
			completedPrefix: true,
			units: plannerUnits,
			modelBudget: plannerBudget,
			minimumNetGainTokens: 0,
			maxCalls: isFiniteNumber(opts.maxCalls) ? opts.maxCalls : 8,
		};
		for (const key of [
			"maxMergeCalls",
			"maxCostUnits",
			"costPerCall",
			"maxElapsedMs",
			"latencyPerCallMs",
			"maxCompressions",
			"compressionCount",
		]) {
			if (opts[key] !== undefined) planOptions[key] = opts[key];
		}
		if (planOptions.compressionCount === undefined) {
			planOptions.compressionCount = branchEntries.filter((entry: any) => entry?.type === "compaction").length;
		}
		const plan = planCheckpointSegments(planOptions);
		if (!plan?.ok) {
			return fail("planning-refused", "Checkpoint segment planner refused the span.", {
				planReason: plan?.reason ?? null,
				planErrors: describeErrors(plan?.errors, 6),
			});
		}
		const segmentationEnabled = plan.status === "segmented" && opts.enableSegmented === true;
		if (plan.status !== "single" && !segmentationEnabled) {
			return fail(
				"segmented-unsupported",
				"Single-span adapter path only; planner required segmentation/merge which is not implemented end-to-end.",
				{
					planStatus: plan.status,
					outputMode: plan.outputMode ?? null,
					chunks: Array.isArray(plan.chunks) ? plan.chunks.length : null,
				},
			);
		}

		const baseTimestamp = typeof opts.now === "function" ? opts.now() : Date.now();
		const hostSessionId = typeof sessionManager.getSessionId === "function" ? sessionManager.getSessionId() : null;
		const callOptions = {
			...(isPlainObject(opts.completeOptions) ? opts.completeOptions : {}),
			maxTokens:
				isFiniteNumber(opts.completeOptions?.maxTokens) && opts.completeOptions.maxTokens > 0
					? Math.min(opts.completeOptions.maxTokens, maxOutputTokens)
					: maxOutputTokens,
			// Preserve the host session routing id on direct modelRegistry.complete calls.
			// Providers such as opencode-go require x-opencode-session; Pi's agent loop passes
			// sessionId, but the adapter's auxiliary summarization call does not go through it.
			...(isNonEmptyString(opts.completeOptions?.sessionId)
				? {}
				: isNonEmptyString(hostSessionId)
					? { sessionId: hostSessionId }
					: {}),
		};
		const nowMs = () => (typeof opts.nowMs === "function" ? opts.nowMs() : Date.now());
		const startedAtMs = nowMs();
		const deadlineMs = startedAtMs + opts.timeoutMs;
		const derivedRealm = collectDerivedRealm(allRefs);
		const rawRefs = allRefs.filter((ref: any) => !refIsDerived(ref));
		const branchPaths = uniqueStrings([...collectVisibleRefPaths(rawRefs), ...(fileOpsResult?.allPaths ?? [])]);
		const rawUrlList = uniqueStrings(collectRefUrls(rawRefs));
		const rawPathSet = new Set(branchPaths);
		const branchIndexForValidation = {
			branchId: watermark.branchId,
			entryIds: branchEntries.map((entry: any) => entry.id),
			callIds: collectBranchCallIds(projectionEntries),
			seqs: branchEntries.map((_: any, index: any) => index),
			paths: branchPaths,
			spanCallIds: collectRefCallIds(allRefs),
			spanSeqs: [...new Set(allRefs.map((ref: any) => ref.seq).filter((n: any) => Number.isInteger(n)))],
			derivedEntryIds: derivedRealm.entryIds,
			derivedCallIds: derivedRealm.callIds,
			derivedSeqs: derivedRealm.seqs,
			derivedUserAnchors: derivedRealm.userAnchors,
			derivedFilePaths: derivedRealm.paths.filter((file: any) => !rawPathSet.has(file)),
			derivedUrls: derivedRealm.urls.filter((url: any) => !rawUrlList.includes(url)),
			urls: rawUrlList,
			userAnchors: uniqueStrings(
				allRefs
					.filter((ref: any) => ref?.message?.role === "user" && isNonEmptyString(ref.sourceEntryId))
					.map((ref: any) => `user:${ref.sourceEntryId}`),
			),
		};

		let accepted = null;
		let segmentationAudit = null;
		let totalModelCalls = 0;
		const budgetMaxCalls = isFiniteNumber(plan?.calls?.maxCalls)
			? plan.calls.maxCalls
			: isFiniteNumber(opts.maxCalls)
				? opts.maxCalls
				: 8;
		const budgetMaxCostUnits =
			plan?.calls?.maxCostUnits !== undefined
				? plan.calls.maxCostUnits
				: isFiniteNumber(opts.maxCostUnits)
					? opts.maxCostUnits
					: Infinity;
		const budgetCostPerCall = isFiniteNumber(plan?.calls?.costPerCall)
			? plan.calls.costPerCall
			: isFiniteNumber(opts.costPerCall)
				? opts.costPerCall
				: 1;
		const budgetMaxElapsedMs =
			plan?.calls?.maxElapsedMs !== undefined
				? plan.calls.maxElapsedMs
				: isFiniteNumber(opts.maxElapsedMs)
					? opts.maxElapsedMs
					: Infinity;
		const budgetDeadlineMs =
			isFiniteNumber(budgetMaxElapsedMs) && budgetMaxElapsedMs > 0
				? Math.min(deadlineMs, startedAtMs + budgetMaxElapsedMs)
				: deadlineMs;

		if (segmentationEnabled) {
			const segmented = await generateSegmentedCheckpoints({
				opts,
				plan,
				hostMetadata,
				previousCheckpoint,
				legacyPreviousSummary,
				fileOpsResult,
				allRefs,
				plannerUnits,
				refsByUnitId,
				projectionEntries,
				systemPrompt,
				focus,
				maxOutputTokens,
				allowsDefaultLengthRetry: usesDefaultOutputCap,
				textEstimator,
				plannerBudget,
				complete,
				hostModel,
				baseCallOptions: callOptions,
				signal,
				deadlineMs,
				startedAtMs,
				nowMs,
				usageSink: attemptedUsageSink,
			});
			if (!segmented.ok) return fail(segmented.reason, segmented.message, segmented.details);
			accepted = {
				checkpoint: segmented.checkpoint,
				rendered: segmented.rendered,
				usage: segmented.usage,
			};
			segmentationAudit = segmented.audit;
			totalModelCalls = segmented.modelCalls;
		} else {
			const prompt = buildSinglePrompt();
			const singlePromptBudget = {
				...plannerBudget,
				outputReserveTokens: promptBudgetOutputReserve(plannerBudget, maxOutputTokens),
			};
			const singleBudgetViolation = promptBudgetViolation(prompt, systemPrompt, singlePromptBudget, textEstimator);
			if (singleBudgetViolation) {
				return fail("prompt-over-budget", "Single-span checkpoint prompt exceeds the bounded model input budget.", {
					...singleBudgetViolation.details,
					code: singleBudgetViolation.code,
				});
			}
			const singleLengthRetryCeiling = usesDefaultOutputCap
				? computeLengthRetryCeiling({
						promptText: prompt,
						systemPrompt,
						textEstimator,
						model: hostModel,
					})
				: null;
			const baseMessages = [
				{
					role: "user",
					content: [{ type: "text", text: prompt }],
					timestamp: isFiniteNumber(baseTimestamp) ? baseTimestamp : 0,
				},
			];
			const attemptedUsages = attemptedUsageSink;
			let singleModelCalls = 0;
			let lastErrors: any[] = [];
			let lastFailureCode = "checkpoint-invalid";
			let correctionText = "";
			let currentCallOptions = callOptions;
			const beforeSingleCall = () => {
				if (signal && typeof signal.aborted === "boolean" && signal.aborted) {
					return {
						ok: false,
						reason: "aborted",
						message: "Compaction was aborted before the next model call.",
						details: { modelCalls: singleModelCalls },
					};
				}
				if (singleModelCalls >= budgetMaxCalls) {
					return {
						ok: false,
						reason: "call-budget-exceeded",
						message: "Checkpoint generation would exceed maxCalls.",
						details: { modelCalls: singleModelCalls, maxCalls: budgetMaxCalls },
					};
				}
				const nextCost = (singleModelCalls + 1) * budgetCostPerCall;
				if (budgetMaxCostUnits !== Infinity && nextCost > budgetMaxCostUnits) {
					return {
						ok: false,
						reason: "cost-budget-exceeded",
						message: "Checkpoint generation would exceed maxCostUnits.",
						details: {
							nextCall: singleModelCalls + 1,
							costPerCall: budgetCostPerCall,
							nextCost,
							maxCostUnits: budgetMaxCostUnits,
						},
					};
				}
				if (nowMs() > budgetDeadlineMs) {
					return {
						ok: false,
						reason: "timeout",
						message: "Checkpoint generation exceeded the adapter timeout/elapsed budget.",
						details: {
							timeoutMs: opts.timeoutMs,
							maxElapsedMs: isFiniteNumber(budgetMaxElapsedMs) ? budgetMaxElapsedMs : null,
							modelCalls: singleModelCalls,
						},
					};
				}
				singleModelCalls += 1;
				return { ok: true };
			};

			for (let attempt = 0; attempt <= opts.maxRepairAttempts; attempt += 1) {
				const gate = beforeSingleCall();
				if (!gate.ok) {
					return fail(gate.reason, gate.message, { ...(gate.details ?? {}), attempts: singleModelCalls });
				}
				const messages = [...baseMessages];
				if (correctionText) {
					messages.push({
						role: "user",
						content: [{ type: "text", text: correctionText }],
						timestamp: (isFiniteNumber(baseTimestamp) ? baseTimestamp : 0) + singleModelCalls,
					});
				}
				const promptForAttempt = correctionText ? `${prompt}\n${correctionText}` : prompt;
				const attemptPromptBudget = {
					...plannerBudget,
					outputReserveTokens: promptBudgetOutputReserve(
						plannerBudget,
						isFiniteNumber(currentCallOptions?.maxTokens) ? currentCallOptions.maxTokens : 0,
					),
				};
				const attemptBudgetViolation = promptBudgetViolation(
					promptForAttempt,
					systemPrompt,
					attemptPromptBudget,
					textEstimator,
				);
				if (attemptBudgetViolation) {
					return fail(
						"prompt-over-budget",
						"Single-span checkpoint prompt + correction exceeds the bounded model input budget for the actual call cap.",
						{
							...attemptBudgetViolation.details,
							code: attemptBudgetViolation.code,
							attempts: singleModelCalls,
						},
					);
				}
				const callContext = { systemPrompt, messages };
				const callOutcome = await callModelWithBudget({
					complete,
					model: hostModel,
					context: callContext,
					callOptions: currentCallOptions,
					externalSignal: signal,
					deadlineMs: budgetDeadlineMs,
					nowMs,
				});
				if (callOutcome.kind === "aborted") {
					return fail("aborted", "Compaction was aborted during checkpoint generation.", {
						modelCalls: singleModelCalls,
					});
				}
				if (callOutcome.kind === "timeout") {
					return fail("timeout", "Checkpoint model call exceeded the adapter timeout budget.", {
						timeoutMs: opts.timeoutMs,
						modelCalls: singleModelCalls,
					});
				}
				if (callOutcome.kind === "error") {
					return fail("model-error", "Checkpoint model call failed.", {
						error: safeErrorMessage(callOutcome.error),
						modelCalls: singleModelCalls,
					});
				}
				const response = callOutcome.response;
				if (isPlainObject(response?.usage)) attemptedUsages.push(response.usage);
				const extracted = extractResponseText(response);
				if (!extracted.ok) {
					if (
						extracted.code === "model-error" ||
						extracted.code === "model-aborted" ||
						extracted.code === "invalid-response" ||
						extracted.code === "invalid-response-content"
					) {
						return fail(extracted.code, extracted.message, {
							modelCalls: singleModelCalls,
							...(attemptedUsages.length > 0 ? { attemptedUsage: combineUsages(attemptedUsages) } : {}),
						});
					}
					lastFailureCode = extracted.code;
					lastErrors = [{ code: extracted.code, path: "response", message: extracted.message }];
					if (
						extracted.code === "invalid-stop-reason" &&
						/got length/i.test(extracted.message) &&
						attempt < opts.maxRepairAttempts
					) {
						const currentMax =
							isFiniteNumber(currentCallOptions?.maxTokens) && currentCallOptions.maxTokens > 0
								? currentCallOptions.maxTokens
								: 0;
						const nextMax = nextLengthRetryMaxTokens(currentMax, singleLengthRetryCeiling);
						if (nextMax !== null && nextMax > currentMax) {
							currentCallOptions = { ...currentCallOptions, maxTokens: nextMax };
						}
					}
				} else {
					const parsed = parseWorkingCheckpoint(extracted.text);
					if (!parsed.ok || !parsed.value) {
						lastFailureCode = "checkpoint-invalid";
						lastErrors = describeErrors(parsed.errors, 12);
					} else {
						const metadataCheck = validateHostMetadata(parsed.value, hostMetadata);
						if (!metadataCheck.ok) {
							lastFailureCode = "checkpoint-metadata-mismatch";
							lastErrors = metadataCheck.errors;
						} else {
							const validation = validateWorkingCheckpoint(parsed.value);
							if (!validation.ok) {
								lastFailureCode = "checkpoint-invalid";
								lastErrors = describeErrors(validation.errors, 12);
							} else {
								const rendered = renderWorkingCheckpoint(parsed.value);
								const reparsed = parseWorkingCheckpoint(rendered);
								if (!reparsed.ok || !reparsed.value) {
									lastFailureCode = "checkpoint-render-invalid";
									lastErrors = describeErrors(reparsed.errors, 10);
								} else {
									const anchorCheck = validateCheckpointAnchorRealm(reparsed.value, {
										replacedSpan: { startSeq: overallStartSeq, endSeq: overallEndSeq },
										branch: branchIndexForValidation,
									});
									if (!anchorCheck.ok) {
										lastFailureCode = "net-gain-rejected";
										lastErrors = describeErrors(anchorCheck.errors, 12);
									} else {
										accepted = { checkpoint: parsed.value, rendered, usage: combineUsages(attemptedUsages) };
										break;
									}
								}
							}
						}
					}
				}
				if (attempt < opts.maxRepairAttempts) {
					correctionText =
						lastFailureCode === "invalid-stop-reason"
							? "The previous response was cut off by the output limit. Return the complete Working Checkpoint concisely in the exact schema; do not repeat long source text or padding."
							: lastErrors.some((e: any) =>
										/anchor|baseline|source-range|coverage/i.test(`${e?.code ?? ""} ${e?.message ?? ""}`),
									)
								? `${validationFeedback(lastErrors)}\n${anchorRepairHint(hostMetadata?.baseCheckpointId, hostMetadata?.legacySummaryId)}`
								: validationFeedback(lastErrors);
				}
			}

			if (!accepted) {
				return fail(lastFailureCode, "Model output did not produce a valid Working Checkpoint.", {
					attempts: singleModelCalls,
					...(attemptedUsages.length > 0 ? { attemptedUsage: combineUsages(attemptedUsages) } : {}),
					errors: lastErrors,
				});
			}
			totalModelCalls = singleModelCalls;
		}

		// The summarizer may lose an earlier correction even with a valid
		// checkpoint. Supply navigation only, before all final size checks.
		const guide = ctx.sessionRecall
			? checkpointRecallGuide(branchEntries, branchSeqById.get(firstKeptEntryId))
			: undefined;
		const checkpoint = accepted.checkpoint;
		if (guide)
			checkpoint.toVerify.push({
				text: `${RECALL_GUIDE}${guide}。高代价操作前用 session_recall(op=read,entryId,offset) 核对原文、后续更正与当前授权，缺失或冲突时先澄清。`,
			});
		const rendered = guide ? renderWorkingCheckpoint(checkpoint) : accepted.rendered;
		const renderedCheckpoint = parseWorkingCheckpoint(rendered);
		if (!renderedCheckpoint.ok || !renderedCheckpoint.value) {
			return fail("checkpoint-render-invalid", "Rendered checkpoint failed strict reparse validation.", {
				errors: describeErrors(renderedCheckpoint.errors, 8),
			});
		}

		if (signal?.aborted) return fail("aborted", "Compaction was aborted before net-gain validation/result return.");

		let replacedSpanTokens: number;
		if (opts.replacedSpanTokens !== undefined) {
			if (!isFiniteNumber(opts.replacedSpanTokens) || opts.replacedSpanTokens <= 0) {
				return fail(
					"replaced-span-tokens-invalid",
					"Injected replacedSpanTokens must be a finite positive number.",
				);
			}
			replacedSpanTokens = opts.replacedSpanTokens;
		} else {
			replacedSpanTokens = 0;
			for (const message of allRefs.map((ref: any) => ref.message)) {
				const tokens = messageEstimator(message);
				if (!isFiniteNumber(tokens) || tokens < 0) {
					return fail(
						"token-estimation-failed",
						"Message token estimator returned an invalid value for the replaced span.",
					);
				}
				replacedSpanTokens += tokens;
			}
			if (!(replacedSpanTokens > 0)) {
				return fail("replaced-span-tokens-invalid", "Estimated replaced span tokens must be positive.");
			}
		}

		let checkpointTextTokens: number;
		try {
			checkpointTextTokens = textEstimator(rendered);
		} catch (error) {
			return fail("token-estimation-failed", "Text token estimator threw while estimating the checkpoint.", {
				error: safeErrorMessage(error),
			});
		}
		if (!isFiniteNumber(checkpointTextTokens) || checkpointTextTokens < 0) {
			return fail("token-estimation-failed", "Text token estimator returned an invalid value for the checkpoint.");
		}
		const totalReplacementTokens =
			checkpointTextTokens + opts.wrapperTokens + opts.fixedOverheadTokens + opts.duplicatedTailTokens;
		let keptProjectionTokens = 0;
		for (let index = firstKeptIndex; index < projectionEntries.length; index += 1) {
			for (const message of projectedMessagesNonSystem(projectionEntries[index])) {
				const tokens = messageEstimator(message);
				if (!isFiniteNumber(tokens) || tokens < 0) {
					return fail(
						"token-estimation-failed",
						"Message token estimator returned an invalid value for kept projection messages.",
					);
				}
				keptProjectionTokens += tokens;
			}
		}
		const hasInjectedBefore = opts.beforeProjectionTokens !== undefined;
		const hasInjectedAfter = opts.afterProjectionTokens !== undefined;
		let beforeProjectionTokens: number | undefined;
		let afterProjectionTokens: number | undefined;
		if (hasInjectedBefore || hasInjectedAfter) {
			beforeProjectionTokens = opts.beforeProjectionTokens;
			afterProjectionTokens = opts.afterProjectionTokens;
		} else {
			beforeProjectionTokens = keptProjectionTokens + replacedSpanTokens;
			afterProjectionTokens = keptProjectionTokens + totalReplacementTokens;
		}

		const netGain: any = validateCheckpointNetGain({
			checkpoint,
			replacedSpan: { startSeq: overallStartSeq, endSeq: overallEndSeq },
			replacedSpanTokens,
			wrapperTokens: opts.wrapperTokens,
			fixedOverheadTokens: opts.fixedOverheadTokens,
			duplicatedTailTokens: opts.duplicatedTailTokens,
			minimumNetGainTokens: opts.minimumNetGainTokens,
			estimationErrorTokens: opts.estimationErrorTokens,
			beforeProjectionTokens,
			afterProjectionTokens,
			branch: branchIndexForValidation,
			estimator: textEstimator,
		});
		if (!netGain?.ok) {
			return fail("net-gain-rejected", "Checkpoint failed net-gain/source-coverage/anchor validation.", {
				errors: describeErrors(netGain?.errors, 12),
				estimated: true,
				semanticCorrectness: "unverified",
				replacedSpanTokens,
				checkpointTextTokens,
				totalReplacementTokens,
				netGainTokens: netGain?.netGainTokens ?? null,
				beforeProjectionTokens: netGain?.beforeProjectionTokens ?? null,
				afterProjectionTokens: netGain?.afterProjectionTokens ?? null,
			});
		}

		if (signal?.aborted) return fail("aborted", "Compaction was aborted before returning the validated checkpoint.");

		// Revalidate active branch/projection stability across the async model call.
		const branchAfter = sessionManager.getBranch();
		if (
			!Array.isArray(branchAfter) ||
			branchAfter.length !== branchEntries.length ||
			branchAfter.some((entry: any, index: any) => entry?.id !== branchEntries[index]?.id)
		) {
			return fail(
				"branch-changed-during-compaction",
				"Active branch changed while the checkpoint model call was in flight.",
			);
		}
		const projectionAfter = sessionManager.buildSessionProjection();
		const firstKeptStillThere = Array.isArray(projectionAfter?.entries)
			? projectionAfter.entries.some((entry: any) => entry?.sourceEntry?.id === firstKeptEntryId)
			: false;
		if (!firstKeptStillThere) {
			return fail(
				"first-kept-changed-during-compaction",
				"First-kept entry is no longer present in the active projection after model generation.",
			);
		}
		if (typeof ctx.hasPendingMessages === "function" && ctx.hasPendingMessages() === true) {
			return fail(
				"pending-messages",
				"Queued user messages appeared while checkpoint generation was in flight; refusing to return it.",
			);
		}
		if (
			opts.busy === true ||
			opts.streaming === true ||
			opts.pendingApproval === true ||
			(Array.isArray(opts.pendingToolCallIds) && opts.pendingToolCallIds.length > 0)
		) {
			return fail(
				"busy-or-pending",
				"Compaction state became busy/pending while checkpoint generation was in flight.",
			);
		}
		if (signal?.aborted) return fail("aborted", "Compaction was aborted before result return.");

		const details = {
			schemaVersion: WORKING_CHECKPOINT_SCHEMA_VERSION,
			kind: WORKING_CHECKPOINT_KIND,
			checkpointId: checkpoint.checkpointId,
			derived: true,
			notEvidence: true,
			notInstruction: true,
			notAuthorization: true,
			baseCheckpointId: checkpoint.baseCheckpointId ?? null,
			...(checkpoint.legacySummaryId ? { legacySummaryId: checkpoint.legacySummaryId } : {}),
			supersedes: [...(checkpoint.supersedes ?? [])],
			sourceRanges: checkpoint.sourceRanges.map((range: any) => ({
				startSeq: range.startSeq,
				endSeq: range.endSeq,
				...(Array.isArray(range.entryIds) ? { entryIds: [...range.entryIds] } : {}),
			})),
			watermark: checkpoint.watermark,
			uncovered: Array.isArray(checkpoint.uncovered) ? checkpoint.uncovered : [],
			toVerify: Array.isArray(checkpoint.toVerify) ? checkpoint.toVerify : [],
			fileOps: {
				readFiles: [...fileOpsResult.fileOps.readFiles],
				modifiedFiles: [...fileOpsResult.fileOps.modifiedFiles],
			},
			replacedSpan: { startSeq: overallStartSeq, endSeq: overallEndSeq },
			netGain: {
				estimated: true,
				semanticCorrectness: "unverified",
				replacedSpanTokens: netGain.replacedSpanTokens,
				checkpointTextTokens: netGain.checkpointTextTokens,
				totalReplacementTokens: netGain.totalReplacementTokens,
				netGainTokens: netGain.netGainTokens,
				minimumNetGainTokens: netGain.minimumNetGainTokens,
				estimationErrorTokens: netGain.estimationErrorTokens,
				beforeProjectionTokens: netGain.beforeProjectionTokens,
				afterProjectionTokens: netGain.afterProjectionTokens,
				projectionNetGainTokens: netGain.projectionNetGainTokens,
			},
			previousSummaryStatus: previousStatus,
			modelCalls: totalModelCalls,
			adapterVersion: segmentationAudit ? "step2c-1" : "step2b-1",
			...(segmentationAudit ? { segmentation: segmentationAudit } : {}),
		};

		const compaction = {
			summary: rendered,
			firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			...(accepted.usage !== undefined ? { usage: accepted.usage } : {}),
			details,
		};

		emitDiagnostic(opts, diagnostics, "checkpoint-ready", "Validated Working Checkpoint ready for Pi to commit.", {
			checkpointId: checkpoint.checkpointId,
			reason,
			modelCalls: totalModelCalls,
			firstKeptEntryId,
			sourceRanges,
			...(segmentationAudit
				? {
						segmentation: {
							outputMode: segmentationAudit.outputMode,
							chunkCount: segmentationAudit.chunkCount,
							mergeCalls: segmentationAudit.mergeCalls,
						},
					}
				: {}),
			estimated: true,
			semanticCorrectness: "unverified",
		});
		return { compaction, diagnostics };
	} catch (error) {
		return fail("internal-error", "Adapter encountered an unexpected error; failing closed.", {
			error: safeErrorMessage(error),
		});
	} finally {
		if (lockStore && lockKey !== null && lockStore.get(lockKey) === lockToken) {
			lockStore.delete(lockKey);
		}
	}
}

/**
 * Create a `session_before_compact` handler bound to explicit options.
 * Options are normalized once at creation; `enabled` defaults to false and
 * `handledReasons` defaults to `["manual"]`.
 */
export function createSessionBeforeCompactHandler(
	options: CompactionAdapterOptions | null | undefined = {},
): SessionBeforeCompactHandler {
	const normalized = normalizeAdapterOptions(options);
	const handler = (async (event: any, ctx: any) =>
		handleWorkingCheckpointCompaction(event, ctx, normalized)) as SessionBeforeCompactHandler;
	handler.options = normalized;
	return handler;
}

export const handleSessionBeforeCompact = handleWorkingCheckpointCompaction;
export const createCompactionAdapter = createSessionBeforeCompactHandler;
