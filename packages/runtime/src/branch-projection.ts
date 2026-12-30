/**
 * Pure session branch projection and redaction.
 *
 * Every projected value is a fresh, deeply frozen snapshot: raw session entries,
 * message content, tool details and custom data never leave this module as
 * mutable references. Malformed or unbounded values fail closed.
 */
import type {
	SessionBranchContent,
	SessionBranchContentBlock,
	SessionBranchEntry,
	SessionBranchRedactedBlock,
	SessionBranchRedactionReason,
} from "@physgo/contracts";

const TRUNCATION_MARKER = "…[truncated]";
const REDACTED_VALUE = "[redacted]";
const DANGEROUS_KEYS = new Set(["__proto__", "prototype", "constructor"]);

// Conservative allowlist for tool-call argument fields that can serve as
// visible evidence; unknown/free-form fields are dropped.
const SAFE_TOOL_ARGUMENT_KEYS = new Set([
	"path",
	"file_path",
	"filePath",
	"pattern",
	"query",
	"command",
	"url",
	"urls",
	"arxivId",
	"arxiv_id",
	"arxiv",
	"doi",
	"paperId",
	"paper_id",
	"id",
	"name",
	"action",
	"offset",
	"limit",
	"mode",
	"glob",
	"target",
	"description",
	"content",
	"oldText",
	"newText",
	"edits",
	"todos",
	"questions",
	"question",
	"header",
	"label",
	"options",
	"multiSelect",
	"multi_select",
	"timeout",
	"jobId",
	"source",
	"focus",
	"caseSensitive",
	"literal",
	"ignoreCase",
	"context",
	"searchProvider",
	"text",
	"message",
	"code",
	"prompt",
	"value",
	"values",
	"keys",
	"args",
	"input",
]);

interface SecretValuePattern {
	readonly source: string;
	readonly flags: string;
	readonly preservePrefix: boolean;
}

const SECRET_VALUE_PATTERN_SOURCES: readonly SecretValuePattern[] = [
	{
		source: "-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
		flags: "g",
		preservePrefix: false,
	},
	{ source: "-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*", flags: "g", preservePrefix: false },
	{ source: "\\bBearer\\s+[A-Za-z0-9._~+/=_-]{6,}", flags: "gi", preservePrefix: false },
	{ source: "\\bsk-(?:proj-)?[A-Za-z0-9_-]{6,}\\b", flags: "g", preservePrefix: false },
	{ source: "\\bgithub_pat_[A-Za-z0-9_]{4,}\\b", flags: "g", preservePrefix: false },
	{ source: "\\bghp_[A-Za-z0-9_]{4,}\\b", flags: "g", preservePrefix: false },
	{ source: "\\bAKIA[0-9A-Z]{8,}\\b", flags: "g", preservePrefix: false },
	{
		source:
			"(\\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|client[_-]?secret|api[_-]?secret|private[_-]?key|secret|password|passwd|pwd|token|authorization|cookie|credential)\\b[\"']?\\s*[:=]\\s*)(?:\"[^\"]*\"|'[^']*'|[^\\s,;{}]+)",
		flags: "gi",
		preservePrefix: true,
	},
];

export const BRANCH_PROJECTION_LIMITS: Readonly<{
	maxTextChars: number;
	maxArgValueChars: number;
	maxArgDepth: number;
	maxArgArrayItems: number;
	maxArgKeys: number;
	maxDataDepth: number;
	maxDataKeys: number;
	maxDataArrayItems: number;
	maxDataStringChars: number;
	maxDetailsDepth: number;
	maxDetailsKeys: number;
	maxDetailsArrayItems: number;
	maxDetailsStringChars: number;
	maxSecretPatterns: number;
}> = Object.freeze({
	maxTextChars: 16_000,
	maxArgValueChars: 1_000,
	maxArgDepth: 5,
	maxArgArrayItems: 50,
	maxArgKeys: 100,
	maxDataDepth: 8,
	maxDataKeys: 200,
	maxDataArrayItems: 200,
	maxDataStringChars: 32_000,
	maxDetailsDepth: 8,
	maxDetailsKeys: 200,
	maxDetailsArrayItems: 200,
	maxDetailsStringChars: 1_000,
	maxSecretPatterns: SECRET_VALUE_PATTERN_SOURCES.length,
});

const SENSITIVE_KEY_NAMES = new Set([
	"apikey",
	"token",
	"accesstoken",
	"refreshtoken",
	"idtoken",
	"authtoken",
	"secret",
	"clientsecret",
	"apisecret",
	"password",
	"passwd",
	"pwd",
	"authorization",
	"cookie",
	"cookies",
	"credential",
	"credentials",
	"privatekey",
	"accesskey",
	"secretkey",
	"sessionkey",
	"authkey",
	"auth",
	"bearer",
	"xapikey",
]);

interface MutableBranchMessage {
	role: string;
	content?: SessionBranchContent;
	toolCallId?: string;
	toolName?: string;
	isError?: true;
	details?: unknown;
	command?: string;
	output?: string;
	exitCode?: number | null;
	cancelled?: boolean;
	excludeFromContext?: boolean;
}

interface MutableBranchEntry {
	id: string;
	parentId: string | null;
	type: string;
	timestamp?: string;
	message?: MutableBranchMessage;
	customType?: string;
	data?: unknown;
	firstKeptEntryId?: string | null;
	targetId?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function isDangerousKey(key: string): boolean {
	return DANGEROUS_KEYS.has(key);
}

function normalizeKey(key: string): string {
	return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isSensitiveKey(key: string): boolean {
	const normalized = normalizeKey(key);
	if (normalized.length === 0) return false;
	if (SENSITIVE_KEY_NAMES.has(normalized)) return true;
	return (
		normalized.endsWith("token") ||
		normalized.endsWith("secret") ||
		normalized.endsWith("password") ||
		normalized.endsWith("passwd") ||
		normalized.endsWith("apikey") ||
		normalized.endsWith("privatekey") ||
		normalized.endsWith("credential") ||
		normalized.endsWith("authorization")
	);
}

function redactSecrets(text: string): string {
	let result = text;
	for (const pattern of SECRET_VALUE_PATTERN_SOURCES) {
		const regexp = new RegExp(pattern.source, pattern.flags);
		if (pattern.preservePrefix) {
			result = result.replace(regexp, (match: string, prefix: string) => {
				const remainder = match.slice(prefix.length);
				const quote = remainder[0];
				if (quote === '"' || quote === "'") return `${prefix}${quote}${REDACTED_VALUE}${quote}`;
				return `${prefix}${REDACTED_VALUE}`;
			});
		} else {
			result = result.replace(regexp, REDACTED_VALUE);
		}
	}
	return result;
}

function truncateText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const keep = Math.max(0, maxChars - TRUNCATION_MARKER.length);
	return `${text.slice(0, keep)}${TRUNCATION_MARKER}`;
}

function sanitizeText(text: string, maxChars: number): string {
	return truncateText(redactSecrets(text), maxChars);
}

function redactedBlock(reason: SessionBranchRedactionReason): SessionBranchRedactedBlock {
	return { type: "redacted", redacted: true, reason };
}

function hiddenReason(block: Record<string, unknown>): SessionBranchRedactionReason | null {
	if (block.type === "thinking") return "thinking";
	if (block.type === "redacted_thinking") return "redacted";
	if (block.type === "image") return "image";
	if (block.encrypted) return "encrypted";
	if (block.redacted) return "redacted";
	if (block.hidden || block.visible === false) return "hidden";
	return null;
}

function sanitizeArgValue(value: unknown, depth: number): unknown | undefined {
	if (depth >= BRANCH_PROJECTION_LIMITS.maxArgDepth) return undefined;
	if (typeof value === "string") return sanitizeText(value, BRANCH_PROJECTION_LIMITS.maxArgValueChars);
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (typeof value === "boolean" || value === null) return value;
	if (Array.isArray(value)) {
		const out: unknown[] = [];
		const length = Math.min(value.length, BRANCH_PROJECTION_LIMITS.maxArgArrayItems);
		for (let index = 0; index < length; index += 1) {
			let item: unknown;
			try {
				item = value[index];
			} catch {
				continue;
			}
			const sanitized = sanitizeArgValue(item, depth + 1);
			if (sanitized !== undefined) out.push(sanitized);
		}
		return out;
	}
	if (!isPlainObject(value)) return undefined;
	return sanitizeArgObject(value, depth);
}

function sanitizeArgObject(value: Record<string, unknown>, depth: number): Record<string, unknown> | undefined {
	if (depth >= BRANCH_PROJECTION_LIMITS.maxArgDepth) return undefined;
	let keys: string[];
	try {
		keys = Object.keys(value);
	} catch {
		return undefined;
	}
	if (keys.length > BRANCH_PROJECTION_LIMITS.maxArgKeys) return undefined;
	const out: Record<string, unknown> = {};
	for (const key of keys) {
		if (isDangerousKey(key)) continue;
		if (isSensitiveKey(key)) {
			out[key] = REDACTED_VALUE;
			continue;
		}
		if (!SAFE_TOOL_ARGUMENT_KEYS.has(key)) continue;
		let item: unknown;
		try {
			item = value[key];
		} catch {
			continue;
		}
		const sanitized = sanitizeArgValue(item, depth + 1);
		if (sanitized !== undefined) out[key] = sanitized;
	}
	return out;
}

function sanitizeToolArguments(raw: unknown): Readonly<Record<string, unknown>> {
	if (!isPlainObject(raw)) return {};
	return sanitizeArgObject(raw, 0) ?? {};
}

function sanitizeDataValue(value: unknown, depth: number, ancestors: Set<object>): unknown | undefined {
	if (depth >= BRANCH_PROJECTION_LIMITS.maxDataDepth) return undefined;
	if (value === null) return null;
	if (typeof value === "string") return sanitizeText(value, BRANCH_PROJECTION_LIMITS.maxDataStringChars);
	if (typeof value === "boolean") return value;
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (typeof value !== "object") return undefined;

	const object = value as object;
	if (ancestors.has(object)) return undefined;
	if (Array.isArray(value)) {
		if (value.length > BRANCH_PROJECTION_LIMITS.maxDataArrayItems) return undefined;
		ancestors.add(object);
		try {
			const out: unknown[] = [];
			for (let index = 0; index < value.length; index += 1) {
				if (!(index in value)) return undefined;
				let item: unknown;
				try {
					item = value[index];
				} catch {
					return undefined;
				}
				const sanitized = sanitizeDataValue(item, depth + 1, ancestors);
				if (sanitized === undefined) return undefined;
				out.push(sanitized);
			}
			return out;
		} finally {
			ancestors.delete(object);
		}
	}
	if (!isPlainObject(value)) return undefined;
	let keys: string[];
	try {
		keys = Object.keys(value);
	} catch {
		return undefined;
	}
	if (keys.length > BRANCH_PROJECTION_LIMITS.maxDataKeys) return undefined;
	for (const key of keys) {
		if (isDangerousKey(key)) return undefined;
	}
	ancestors.add(object);
	try {
		const out: Record<string, unknown> = {};
		for (const key of keys) {
			let item: unknown;
			try {
				item = value[key];
			} catch {
				return undefined;
			}
			const sanitized = sanitizeDataValue(item, depth + 1, ancestors);
			if (sanitized === undefined) return undefined;
			if (isSensitiveKey(key)) {
				out[key] = REDACTED_VALUE;
				continue;
			}
			out[key] = sanitized;
		}
		return out;
	} finally {
		ancestors.delete(object);
	}
}

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object") {
		for (const key of Object.keys(value)) {
			deepFreeze((value as unknown as Record<string, unknown>)[key]);
		}
		Object.freeze(value);
	}
	return value;
}

function snapshotDataValue(raw: unknown): unknown | undefined {
	if (raw === undefined) return undefined;
	try {
		const snapshot = sanitizeDataValue(raw, 0, new Set<object>());
		if (snapshot === undefined) return undefined;
		return deepFreeze(snapshot);
	} catch {
		return undefined;
	}
}

export function snapshotCustomEntryData(data: unknown): unknown {
	if (data === undefined) return undefined;
	const snapshot = snapshotDataValue(data);
	if (snapshot === undefined) {
		throw new Error("custom entry data must be a copyable bounded JSON-compatible value");
	}
	return snapshot;
}

/** Sanitize visible text for host-neutral context views/transformers. */
export function sanitizeProjectionText(text: string): string {
	return sanitizeText(text, BRANCH_PROJECTION_LIMITS.maxTextChars);
}

/** Redact secrets and bound a provider/runtime error message for host-visible events. */
export function redactRuntimeErrorText(error: unknown, maxChars = 2_000): string {
	const raw =
		error instanceof Error
			? error.message
			: typeof error === "string"
				? error
				: error === undefined || error === null
					? ""
					: String(error);
	const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 2_000;
	return truncateText(redactSecrets(raw), limit);
}

/** Project message content into the same bounded/redacted content snapshot used for branches. */
export function projectProjectionContent(raw: unknown): SessionBranchContent | undefined {
	return mapContent(raw);
}

function mapContent(raw: unknown, filterText = sanitizeProjectionText): SessionBranchContent | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw === "string") return filterText(raw);
	if (!Array.isArray(raw)) return [redactedBlock("unknown")];
	const blocks: SessionBranchContentBlock[] = [];
	for (let index = 0; index < raw.length; index += 1) {
		let block: unknown;
		try {
			block = raw[index];
		} catch {
			blocks.push(redactedBlock("unknown"));
			continue;
		}
		if (!isPlainObject(block)) {
			blocks.push(redactedBlock("unknown"));
			continue;
		}
		const reason = hiddenReason(block);
		if (reason !== null) {
			blocks.push(redactedBlock(reason));
			continue;
		}
		if (block.type === "text" && typeof block.text === "string") {
			blocks.push({ type: "text", text: filterText(block.text) });
			continue;
		}
		if (block.type === "toolCall") {
			if (typeof block.name !== "string" || (block.id !== undefined && typeof block.id !== "string")) {
				blocks.push(redactedBlock("unknown"));
				continue;
			}
			const id = typeof block.id === "string" ? block.id : "";
			const toolCall: SessionBranchContentBlock = {
				type: "toolCall",
				id,
				name: block.name,
				arguments: sanitizeToolArguments(block.arguments),
			};
			blocks.push(toolCall);
			if (block.thoughtSignature !== undefined) blocks.push(redactedBlock("signature"));
			continue;
		}
		blocks.push(redactedBlock("unknown"));
	}
	return blocks;
}

/** Public text from Pi's active projection. Leave tool arguments, custom entries and private blocks in the parent. */
export function projectForkMessages(messages: readonly unknown[]): readonly Record<string, unknown>[] {
	const result: Record<string, unknown>[] = [];
	for (const raw of messages) {
		if (!isPlainObject(raw) || hiddenReason(raw) !== null) continue;
		const { role } = raw;
		if (role === "compactionSummary" || role === "branchSummary") {
			if (typeof raw.summary === "string") result.push({ role, summary: redactSecrets(raw.summary) });
			continue;
		}
		if (role !== "user" && role !== "assistant" && role !== "toolResult") continue;
		// The fork is sized against the destination window. A preview limit would undercount long turns.
		const projected = mapContent(raw.content, redactSecrets);
		const content =
			typeof projected === "string"
				? projected
				: projected?.map((block) =>
						block.type === "toolCall"
							? {
									type: "toolCall",
									id: sanitizeProjectionText(block.id),
									name: sanitizeProjectionText(block.name),
								}
							: block,
					);
		const message: Record<string, unknown> = { role, content };
		if (role === "assistant" && typeof raw.stopReason === "string") message.stopReason = raw.stopReason;
		if (role === "toolResult" && typeof raw.toolCallId === "string")
			message.toolCallId = sanitizeProjectionText(raw.toolCallId);
		if (role === "toolResult" && typeof raw.toolName === "string")
			message.toolName = sanitizeProjectionText(raw.toolName);
		result.push(message);
	}
	return result;
}

function mapBashFields(raw: Record<string, unknown>, message: MutableBranchMessage): void {
	const rawExclude = raw.excludeFromContext;
	const excluded = rawExclude === true || (rawExclude !== undefined && typeof rawExclude !== "boolean");
	if (excluded) {
		message.excludeFromContext = true;
		return;
	}
	if (rawExclude === false) message.excludeFromContext = false;
	if (typeof raw.command === "string") {
		message.command = sanitizeText(raw.command, BRANCH_PROJECTION_LIMITS.maxTextChars);
	}
	if (typeof raw.output === "string") {
		message.output = sanitizeText(raw.output, BRANCH_PROJECTION_LIMITS.maxTextChars);
	}
	const rawExitCode = raw.exitCode;
	if (rawExitCode === null) {
		message.exitCode = null;
	} else if (typeof rawExitCode === "number" && Number.isFinite(rawExitCode) && Number.isInteger(rawExitCode)) {
		message.exitCode = rawExitCode;
	}
	if (typeof raw.cancelled === "boolean") message.cancelled = raw.cancelled;
}

function mapMessage(raw: unknown): MutableBranchMessage | undefined {
	if (!isPlainObject(raw)) return undefined;
	const role = raw.role;
	if (typeof role !== "string") return undefined;
	const message: MutableBranchMessage = { role };
	if (role === "user" || role === "assistant" || role === "toolResult") {
		if (raw.content !== undefined) {
			const content = mapContent(raw.content);
			if (content !== undefined) message.content = content;
		}
	}
	if (role === "toolResult") {
		if (typeof raw.toolCallId === "string") message.toolCallId = raw.toolCallId;
		if (typeof raw.toolName === "string") message.toolName = raw.toolName;
		if (raw.isError === true) message.isError = true;
		if (raw.details !== undefined) {
			const details = snapshotDataValue(raw.details);
			if (details !== undefined) message.details = details;
		}
	} else if (role === "bashExecution") {
		mapBashFields(raw, message);
	}
	return message;
}

function mapEntry(raw: unknown): SessionBranchEntry | undefined {
	if (!isPlainObject(raw)) return undefined;
	const id = raw.id;
	if (typeof id !== "string" || id.trim().length === 0) return undefined;
	const parentId = raw.parentId;
	if (parentId !== null && typeof parentId !== "string") return undefined;
	const type = raw.type;
	if (typeof type !== "string" || type.trim().length === 0) return undefined;

	const entry: MutableBranchEntry = { id, parentId, type };
	if (typeof raw.timestamp === "string") entry.timestamp = raw.timestamp;

	if (type === "message") {
		const message = mapMessage(raw.message);
		if (message !== undefined) entry.message = message;
		return entry;
	}
	if (type === "custom") {
		if (typeof raw.customType === "string") entry.customType = raw.customType;
		if (raw.data !== undefined) {
			const data = snapshotDataValue(raw.data);
			if (data !== undefined) entry.data = data;
		}
		return entry;
	}
	if (type === "compaction") {
		const firstKeptEntryId = raw.firstKeptEntryId;
		if (
			firstKeptEntryId === null ||
			(typeof firstKeptEntryId === "string" && firstKeptEntryId.length > 0 && firstKeptEntryId.trim().length > 0)
		) {
			entry.firstKeptEntryId = firstKeptEntryId;
		}
		return entry;
	}
	if (type === "context_edit") {
		const targetId = raw.targetId;
		if (typeof targetId === "string" && targetId.length > 0 && targetId.trim().length > 0) entry.targetId = targetId;
		return entry;
	}
	// custom_message and every other type expose only the validated envelope
	// fields; derived content/summary/replacement/details are never projected.
	return entry;
}

/**
 * Project raw session branch entries into fresh deeply frozen snapshots.
 */
export function projectSessionBranch(entries: readonly unknown[]): readonly SessionBranchEntry[] {
	const projected: SessionBranchEntry[] = [];
	if (Array.isArray(entries)) {
		for (let index = 0; index < entries.length; index += 1) {
			try {
				const mapped = mapEntry(entries[index]);
				if (mapped !== undefined) projected.push(mapped);
			} catch {
				// Malformed entries (including throwing getters/proxies) fail closed.
			}
		}
	}
	return deepFreeze(projected);
}
