/**
 * Shared PhysGo transcript renderer for child-agent detail and Discuss panels.
 *
 * Uses the same display model as the main PhysGo transcript:
 * - completed turns collapse process (thinking/tools/intermediate text) into `● Process ...`;
 * - the final assistant answer stays visible;
 * - thinking runs render as `● Thinking` rows, click to expand;
 * - tool calls render compact rows `● Tool(...)` / `└ summary · duration`, click to expand;
 * - clickable rows are returned as a hitMap (absolute line -> toggle id), state is caller-owned.
 */
import { getMarkdownTheme, sessionEntryToContextMessages, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Markdown, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { chatLabel } from "@physgo/subagents";
import { extractReturnEnvelope, isReturnFailure, returnEnvelopeSummary } from "@physgo/subagents/return-display";
import { agentStatusColor, agentStatusGlyph } from "./agent-status.ts";
import { formatRatioPercent, normalizeContextUsage } from "./context-format.ts";
import { parseUserPromptText } from "./prompt-context.ts";

export { type ParsedInjectedContext, type ParsedUserPrompt, parseUserPromptText } from "./prompt-context.ts";

import { sourceLines } from "./diff.ts";
import { prepareToolPreview } from "./tool-preview.ts";

export interface TranscriptRenderResult {
	lines: string[];
	hitMap: Map<number, string>;
}

type AnyMessage = any;

type Node =
	| { kind: "user"; id: string; text: string; message: AnyMessage; entryId?: string; timestamp?: string }
	| {
			kind: "assistant";
			id: string;
			message: AnyMessage;
			entryId?: string;
			timestamp?: string;
			suppressStopNotice?: boolean;
	  }
	| { kind: "tool"; id: string; callId: string; call: any; result?: AnyMessage }
	| { kind: "custom"; id: string; message: AnyMessage; entryId?: string; timestamp?: string }
	| { kind: "summary"; id: string; label: string; text: string };

const ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[@-_])/g;
const CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

function cleanText(value: unknown): string {
	return String(value ?? "")
		.replace(ANSI_RE, "")
		.replace(CONTROL_RE, "");
}

function messageText(message: AnyMessage): string {
	const content = message?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block: any) => block?.type === "text")
		.map((block: any) => block.text ?? "")
		.filter(Boolean)
		.join("\n");
}

function isAssistantStopFailure(message: AnyMessage): boolean {
	return message?.stopReason === "error" || message?.stopReason === "aborted";
}

function isAssistantTruncated(message: AnyMessage): boolean {
	return message?.stopReason === "length";
}

function toolResultText(result: AnyMessage | undefined): string {
	if (!result) return "";
	const content = result.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block: any) => block?.type === "text")
		.map((block: any) => block.text ?? "")
		.join("\n");
}

function plural(count: number, one: string, many = `${one}s`): string {
	return `${count} ${count === 1 ? one : many}`;
}

function formatElapsed(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	return `${(ms / 1000).toFixed(1)}s`;
}

const TOOL_LABELS: Record<string, string> = {
	read: "Read",
	bash: "Bash",
	powershell: "PowerShell",
	edit: "Edit",
	write: "Write",
	grep: "Grep",
	find: "Find",
	ls: "LS",
	codemode: "Codemode",
	tool_search: "Tool Search",
	ask_user_question: "Ask user",
	background: "Background",
	todo_write: "Todo",
	goal: "Goal",
	session_recall: "Recall",
	subagent: "Subagent",
	send_message: "Send message",
	list_agents: "Agents",
	web_search: "Web search",
	web_fetch: "Web fetch",
	paper_search: "Paper search",
	paper_resolve: "Paper resolve",
	paper_fetch: "Paper fetch",
};

function toolLabel(name: string): string {
	if (!name) return "Tool";
	return TOOL_LABELS[name] ?? name.charAt(0).toUpperCase() + name.slice(1);
}

function displayPath(path: unknown, cwd: string): string {
	const value = typeof path === "string" ? path : "";
	if (!value) return "";
	if (!value.startsWith("/")) return value;
	const rel =
		cwd && value.startsWith(`${cwd.replace(/\/$/, "")}/`) ? value.slice(cwd.replace(/\/$/, "").length + 1) : "";
	return rel || value;
}

function toolDetail(name: string, args: any, cwd: string): string {
	const a = args && typeof args === "object" ? args : {};
	const path = displayPath(a.file_path ?? a.path, cwd);
	if (name === "read") {
		const start = typeof a.offset === "number" ? a.offset : undefined;
		const limit = typeof a.limit === "number" ? a.limit : undefined;
		return (
			path +
			(limit !== undefined ? `:${start ?? 1}-${(start ?? 1) + limit - 1}` : start !== undefined ? `:${start}` : "")
		);
	}
	if (name === "edit" || name === "write") return path;
	if (name === "bash" || name === "powershell") return cleanText(a.command ?? "").split("\n")[0] ?? "";
	if (name === "grep" || name === "find") {
		const pattern = cleanText(a.pattern ?? "");
		return pattern && path ? `${pattern} in ${path}` : pattern || path;
	}
	if (name === "ls") return path || ".";
	const first = (value: unknown, max = 80): string => {
		const text = cleanText(value).replace(/\s+/g, " ").trim();
		return text.length > max ? `${text.slice(0, max - 1)}…` : text;
	};
	if (name === "subagent") {
		return [first(a.role), first(a.label || a.task), first(a.context_mode)].filter(Boolean).join(" · ");
	}
	if (name === "send_message") return [first(a.to), first(a.mode) || "followup"].filter(Boolean).join(" · ");
	if (name === "list_agents") {
		return [a.role ? first(a.role) : "", a.status ? first(a.status) : "", a.limit ? `limit ${a.limit}` : ""]
			.filter(Boolean)
			.join(" · ");
	}
	if (name === "web_search" || name === "paper_search") return first(a.query);
	if (name === "web_fetch" || name === "paper_fetch") return first(a.url);
	if (name === "paper_resolve") return first(a.doi ?? a.arxiv ?? a.id ?? a.title);
	return first(a.command ?? a.query ?? a.path ?? a.file_path ?? "");
}

function countLines(text: string): number {
	return text ? text.split("\n").length : 0;
}

function renderSkipped(info: any): { count: number; reasons: string[] } {
	const reasons: string[] = [];
	let count = 0;
	if (Array.isArray(info?.skipped)) {
		count = info.skipped.length;
		for (const item of info.skipped) {
			const reason = item && typeof item === "object" ? item.reason : undefined;
			if (typeof reason === "string" && reason && !reasons.includes(reason)) reasons.push(reason);
		}
	} else if (typeof info?.skipped === "number") {
		count = info.skipped;
	}
	const counts = info?.counts && typeof info.counts === "object" ? info.counts : undefined;
	if (typeof counts?.skipped === "number") count = Math.max(count, counts.skipped);
	if (counts?.skippedByReason && typeof counts.skippedByReason === "object") {
		for (const [reason, value] of Object.entries(counts.skippedByReason)) {
			if (typeof value === "number" && value > 0 && !reasons.includes(reason)) reasons.push(reason);
		}
	}
	return { count, reasons };
}

function renderScanSuffix(result: AnyMessage | undefined): string {
	const info = result?.details && typeof result.details === "object" ? result.details : {};
	const parts: string[] = [];
	const oldLimit = ["matchLimitReached", "resultLimitReached", "entryLimitReached"].some(
		(key) => info[key] !== undefined,
	);
	const truncated = info.truncated === true || info.complete === false || info.truncation?.truncated === true;
	if (oldLimit) parts.push(" · limit reached");
	else if (truncated) {
		if (info.reason === "result-limit" || info.reason === "entry-limit") parts.push(" · limit reached");
		else if (info.reason === "skipped") {
			// Carried by the skipped suffix below.
		} else if (info.reason === "read-error") parts.push(" · read errors");
		else parts.push(" · truncated");
	}
	const skipped = renderSkipped(info);
	if (skipped.count > 0) {
		parts.push(
			` · ${plural(skipped.count, "skipped entry", "skipped entries")}${
				skipped.reasons.length ? ` (${skipped.reasons.join(", ")})` : ""
			}`,
		);
	}
	if (typeof info.nextOffset === "number" && !oldLimit) parts.push(` · next offset=${info.nextOffset}`);
	return parts.join("");
}

function toolSummary(
	node: Extract<Node, { kind: "tool" }>,
	_cwd: string,
): { summary: string; duration?: number; error: boolean } {
	const result = node.result;
	if (!result) return { summary: "Pending", error: false };
	const output = toolResultText(result).trim();
	const duration =
		typeof result.durationMs === "number" && Number.isFinite(result.durationMs) ? result.durationMs : undefined;
	if (result.isError) {
		const first =
			cleanText(output)
				.split("\n")
				.find((line) => line.trim()) ?? "Error";
		return { summary: first.trim(), error: true, duration };
	}
	const name = node.call?.name ?? result.toolName ?? "";
	const args = node.call?.arguments ?? {};
	let summary = "Done";
	if (name === "read") {
		const info: any = result.details && typeof result.details === "object" ? result.details : {};
		const hasImage = Array.isArray(result.content) && result.content.some((block: any) => block?.type === "image");
		if (hasImage) summary = "image";
		else if (info.imageUnsupportedByModel) summary = "image · unsupported by model";
		else {
			const more =
				info.hasMore === true || typeof info.nextOffset === "number" || /\bmore lines\b/.test(output)
					? " · more"
					: "";
			const truncated = info.truncated === true || info.truncation?.truncated === true ? " · truncated" : "";
			summary = plural(countLines(output), "line") + (more || truncated);
		}
	} else if (name === "edit") {
		const info: any = result.details && typeof result.details === "object" ? result.details : {};
		const diff = typeof info.diff === "string" ? info.diff : "";
		let added = 0;
		let removed = 0;
		for (const line of diff.split("\n")) {
			if (line.startsWith("+")) added++;
			else if (line.startsWith("-")) removed++;
		}
		if (typeof info.diffStats?.added === "number") added = info.diffStats.added;
		if (typeof info.diffStats?.removed === "number") removed = info.diffStats.removed;
		const suffix = info.diffTruncated === true ? " · truncated" : "";
		summary = (diff ? `+${added} −${removed}` : "Edited") + suffix;
	} else if (name === "write") {
		summary =
			typeof args.content === "string" ? `${plural(sourceLines(args.content).length, "line")} written` : "Written";
	} else if (name === "bash" || name === "powershell") {
		const info: any = result.details && typeof result.details === "object" ? result.details : {};
		summary =
			`Done · ${plural(countLines(output), "line")}` +
			(typeof info.fullOutputPath === "string" ? ` · log ${info.fullOutputPath}` : "") +
			(info.scientificFailure === true || typeof info.warning === "string" ? " · warning" : "");
	} else if (name === "grep") {
		const info: any = result.details && typeof result.details === "object" ? result.details : {};
		if (output === "No matches found" || output === "(no matches)" || output.startsWith("(no matches")) {
			summary = "No matches" + renderScanSuffix(result);
		} else if (typeof info.counts?.matches === "number" && typeof info.counts?.files === "number") {
			summary =
				(info.counts.matches === 0 && info.counts.files === 0
					? "No matches"
					: `${plural(info.counts.matches, "match", "matches")} in ${plural(info.counts.files, "file")}`) +
				renderScanSuffix(result);
		} else {
			const lines = output.split("\n").filter((line) => /^.+?:\d+(?::\d+)?: /.test(line));
			const files = new Set(lines.map((line) => line.replace(/:\d+(?::\d+)?: .*/, "")));
			summary =
				(lines.length === 0 && files.size === 0
					? "No matches"
					: `${plural(lines.length, "match", "matches")} in ${plural(files.size, "file")}`) +
				renderScanSuffix(result);
		}
	} else if (name === "find") {
		const info: any = result.details && typeof result.details === "object" ? result.details : {};
		if (typeof info.counts?.returned === "number") {
			summary =
				(info.counts.returned === 0 ? "No files" : plural(info.counts.returned, "file")) + renderScanSuffix(result);
		} else if (
			output === "No files found matching pattern" ||
			output === "(no matches)" ||
			output.startsWith("(no matches") ||
			output.trim().length === 0
		) {
			summary = "No files" + renderScanSuffix(result);
		} else {
			summary = plural(countLines(output), "file") + renderScanSuffix(result);
		}
	} else if (name === "ls") {
		const info: any = result.details && typeof result.details === "object" ? result.details : {};
		const returned =
			typeof info.counts?.returned === "number"
				? info.counts.returned
				: typeof info.listingEntries === "number"
					? info.listingEntries
					: undefined;
		if (returned !== undefined) {
			summary = (returned === 0 ? "Empty" : plural(returned, "entry", "entries")) + renderScanSuffix(result);
		} else if (
			output === "(empty directory)" ||
			output === "(no matches)" ||
			output.startsWith("(no matches") ||
			output.trim().length === 0
		) {
			summary = "Empty" + renderScanSuffix(result);
		} else {
			summary = plural(countLines(output), "entry", "entries") + renderScanSuffix(result);
		}
	} else if (name === "subagent" || name === "send_message" || name === "list_agents") {
		let info: any;
		try {
			info = result.details && typeof result.details === "object" ? result.details : JSON.parse(output);
		} catch {
			info = undefined;
		}
		if (name === "list_agents" && info && Array.isArray(info.agents)) {
			const counts = new Map<string, number>();
			for (const agent of info.agents) {
				const status = cleanText(agent?.status || "unknown");
				counts.set(status, (counts.get(status) ?? 0) + 1);
			}
			const statusSummary = ["running", "idle", "starting", "offline", "failed"]
				.map((status) => (counts.get(status) ? `${counts.get(status)} ${status}` : ""))
				.filter(Boolean)
				.join(" · ");
			summary = `${plural(info.agents.length, "agent")} · ${typeof info.running === "number" ? info.running : (counts.get("running") ?? 0)} running${typeof info.limit === "number" ? `/${info.limit}` : ""}${statusSummary ? ` · ${statusSummary}` : ""}`;
		} else if (info && typeof info === "object") {
			const alias = chatLabel(cleanText(info.alias ?? info.to));
			const status = cleanText(info.status ?? info.mode);
			summary =
				[name === "subagent" ? chatLabel(cleanText(info.role)) : "", alias, status].filter(Boolean).join(" · ") ||
				"Done";
		} else {
			summary =
				cleanText(output)
					.split("\n")
					.find((line) => line.trim())
					?.trim() || "Done";
		}
	} else if (name === "todo_write") {
		let info: any;
		try {
			info = result.details && typeof result.details === "object" ? result.details : JSON.parse(output);
		} catch {
			info = undefined;
		}
		const counts = info?.counts;
		summary = counts
			? `${counts.pending ?? 0} pending · ${counts.inProgress ?? 0} active · ${counts.completed ?? 0} done`
			: cleanText(output)
					.split("\n")
					.find((line) => line.trim())
					?.trim() || "Done";
	} else {
		// Unknown extension payloads: never dump raw JSON into the compact row.
		let info: any;
		try {
			info = result.details && typeof result.details === "object" ? result.details : JSON.parse(output);
		} catch {
			info = undefined;
		}
		if (info && typeof info === "object" && !Array.isArray(info)) {
			const keys = Object.keys(info).slice(0, 4).join(", ");
			summary = `JSON${keys ? ` · ${keys}` : ""}`;
		} else if (Array.isArray(info)) {
			summary = plural(info.length, "item");
		} else {
			summary =
				cleanText(output)
					.split("\n")
					.find((line) => line.trim())
					?.trim() || "Done";
		}
	}
	return { summary, error: false, duration };
}

function pushWrapped(out: string[], text: string, width: number, color?: (s: string) => string, indent = ""): void {
	const safeWidth = Math.max(4, width - indent.length);
	for (const rawLine of String(text ?? "").split("\n")) {
		const line = rawLine || "";
		const wrapped = wrapTextWithAnsi(line, safeWidth);
		for (const row of wrapped.length > 0 ? wrapped : [""]) {
			const clipped = truncateToWidth(row, safeWidth, "…");
			out.push(indent + (color ? color(clipped) : clipped));
		}
	}
}

function appendMarkdown(
	out: string[],
	text: string,
	width: number,
	_theme: any,
	_message: AnyMessage,
	_nodeId: string,
	_entryId?: string,
	_timestamp?: string,
): void {
	const safeWidth = Math.max(10, width);
	try {
		const markdown = new Markdown(text, 1, 0, getMarkdownTheme(), undefined, {}) as any;
		// Markdown transformers are not needed for historical child transcripts; keep plain Pi Markdown.
		const lines = markdown.render(safeWidth);
		for (const line of lines) out.push(truncateToWidth(String(line), safeWidth, "…"));
	} catch {
		pushWrapped(out, text, safeWidth, undefined, " ");
	}
}

function renderAssistantNode(
	node: Extract<Node, { kind: "assistant" }>,
	width: number,
	theme: any,
	expanded: Set<string>,
	lines: string[],
	hitMap: Map<number, string>,
): void {
	const message = node.message;
	const content = Array.isArray(message?.content) ? message.content : [];
	const addSpacer = () => {
		if (lines.length > 0 && lines[lines.length - 1] !== "") lines.push("");
	};
	let thinkingRun = 0;
	const failedStop = isAssistantStopFailure(message);
	const truncated = isAssistantTruncated(message);
	let textBlocks: string[] = [];
	const flushText = () => {
		if (textBlocks.length === 0) return;
		const rawText = textBlocks.join("\n\n");
		const returned = extractReturnEnvelope(rawText);
		if (returned.prose.trim().length > 0) {
			addSpacer();
			appendMarkdown(lines, returned.prose, width, theme, message, node.id, node.entryId, node.timestamp);
		}
		if (returned.envelope) {
			addSpacer();
			const env = returned.envelope;
			const returnId = `${node.id}:return`;
			const { detail, failed } = returnEnvelopeSummary(env);
			const row = lines.length;
			hitMap.set(row, returnId);
			lines.push(`${theme.fg(failed ? "error" : "success", "●")} ${theme.fg("dim", `Return message(${detail})`)}`);
			if (expanded.has(returnId)) {
				const raw = JSON.stringify(env, null, 2);
				for (const rawLine of raw.split("\n")) pushWrapped(lines, rawLine, width, undefined, "  ");
			}
		}
		textBlocks = [];
	};

	for (let i = 0; i < content.length; i++) {
		const part = content[i];
		if (part?.type === "text" && String(part.text ?? "").trim()) {
			textBlocks.push(String(part.text).trim());
			continue;
		}
		if (part?.type === "thinking") {
			flushText();
			const thoughts: string[] = [];
			for (; i < content.length; i++) {
				const p = content[i];
				if (p?.type !== "thinking") break;
				const t = String(p.thinking ?? p.text ?? "").trim();
				if (t) thoughts.push(t);
			}
			i--;
			if (thoughts.length === 0) continue;
			const runId = `${node.id}:thinking:${thinkingRun++}`;
			const isExpanded = expanded.has(runId);
			addSpacer();
			const row = lines.length;
			hitMap.set(row, runId);
			lines.push(`${theme.fg(failedStop || truncated ? "error" : "success", "●")} ${theme.fg("dim", "Thinking")}`);
			if (isExpanded) {
				const thought = thoughts.join("\n\n");
				for (const rawLine of thought.split("\n")) {
					pushWrapped(lines, rawLine, width, undefined, "  ");
				}
			}
		}
	}
	flushText();

	if (node.suppressStopNotice) {
		return;
	}
	if (truncated) {
		addSpacer();
		lines.push(theme.fg("error", "Response was truncated before completion."));
	} else if (message?.stopReason === "aborted" || message?.stopReason === "error") {
		const messageTextValue =
			message?.errorMessage || (message?.stopReason === "aborted" ? "Operation aborted" : "Error");
		addSpacer();
		lines.push(theme.fg("error", cleanText(messageTextValue)));
	}
}

function splitAssistantFinalThinking(node: Extract<Node, { kind: "assistant" }>): {
	processNode?: Extract<Node, { kind: "assistant" }>;
	finalNode: Extract<Node, { kind: "assistant" }>;
} {
	const content = Array.isArray(node.message?.content) ? node.message.content : [];
	// Preserve non-contiguous thinking runs. Filtering all thinking parts together would
	// merge runs that were separated by text/tool content and undercount thinking.
	const runs: any[][] = [];
	let current: any[] = [];
	const flush = () => {
		if (current.length > 0) runs.push(current);
		current = [];
	};
	for (const part of content) {
		if (part?.type === "thinking") {
			if (String(part.thinking ?? part.text ?? "").trim().length > 0) current.push(part);
			else flush();
		} else {
			flush();
		}
	}
	flush();
	if (runs.length === 0) return { finalNode: node };
	const processContent: any[] = [];
	for (let r = 0; r < runs.length; r++) {
		if (r > 0) processContent.push({ type: "text", text: "" });
		processContent.push(...runs[r]!);
	}
	const rest = content.filter((part: any) => part?.type !== "thinking");
	return {
		processNode: {
			...node,
			id: `${node.id}:final-thinking`,
			suppressStopNotice: true,
			message: { ...node.message, content: processContent },
		},
		finalNode: { ...node, message: { ...node.message, content: rest } },
	};
}

function assistantThinkingCount(message: AnyMessage): number {
	const content = Array.isArray(message?.content) ? message.content : [];
	let runs = 0;
	let inThinking = false;
	for (const part of content) {
		if (part?.type === "thinking" && String(part.thinking ?? "").trim()) {
			if (!inThinking) runs++;
			inThinking = true;
		} else if (part?.type !== "thinking" || !String(part.thinking ?? "").trim()) {
			inThinking = false;
		}
	}
	return runs;
}

function assistantTextCount(message: AnyMessage): number {
	const content = Array.isArray(message?.content) ? message.content : [];
	return content.filter((part: any) => part?.type === "text" && String(part.text ?? "").trim()).length;
}

function assistantHasToolCalls(message: AnyMessage): boolean {
	return Array.isArray(message?.content) && message.content.some((part: any) => part?.type === "toolCall");
}

function isFinalAnswerAssistant(node: Node): boolean {
	if (node.kind !== "assistant") return false;
	const message = node.message;
	if (isAssistantStopFailure(message)) return false;
	if (message?.stopReason === "toolUse") return false;
	return !assistantHasToolCalls(message);
}

function nodeHasError(node: Node, _cwd: string): boolean {
	if (node.kind === "assistant") {
		return node.message?.stopReason === "error" || node.message?.stopReason === "aborted";
	}
	if (node.kind === "tool") return node.result?.isError === true;
	return false;
}

function pushStructuredValue(out: string[], value: unknown, indent = "  "): void {
	if (value === null || value === undefined) {
		out.push(`${indent}(none)`);
		return;
	}
	if (Array.isArray(value)) {
		if (value.length === 0) {
			out.push(`${indent}(empty)`);
			return;
		}
		for (const item of value) {
			if (item !== null && typeof item === "object") {
				out.push(`${indent}-`);
				pushStructuredValue(out, item, `${indent}  `);
			} else {
				out.push(`${indent}- ${cleanText(item)}`);
			}
		}
		return;
	}
	if (typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>);
		if (entries.length === 0) {
			out.push(`${indent}(empty)`);
			return;
		}
		for (const [key, val] of entries) {
			if (val !== null && typeof val === "object") {
				out.push(`${indent}${key}:`);
				pushStructuredValue(out, val, `${indent}  `);
			} else {
				const lines = cleanText(val).split("\n");
				out.push(`${indent}${key}: ${lines[0] ?? ""}`);
				for (const line of lines.slice(1)) out.push(`${indent}  ${line}`);
			}
		}
		return;
	}
	for (const line of cleanText(value).split("\n")) out.push(`${indent}${line}`);
}

function extensionExpandedLines(name: string, result: AnyMessage, theme: any, _width: number): string[] {
	const out: string[] = [];
	const parsePayload = (): any => {
		const details = result?.details;
		if (details && typeof details === "object") return details;
		const raw = toolResultText(result).trim();
		if (!raw || !(raw.startsWith("{") || raw.startsWith("["))) return undefined;
		try {
			return JSON.parse(raw);
		} catch {
			return undefined;
		}
	};
	const info = parsePayload();
	if (name === "list_agents" && info && Array.isArray(info.agents)) {
		out.push(
			`  ${plural(info.agents.length, "agent")}${typeof info.limit === "number" ? ` · limit ${info.limit}` : ""}`,
		);
		for (const agent of info.agents) {
			if (!agent || typeof agent !== "object") continue;
			const status = cleanText(agent.status || "unknown");
			const color =
				agent.interrupted === true || status === "failed" || status === "interrupted"
					? "error"
					: agentStatusColor(status);
			const route =
				agent.route && typeof agent.route === "object"
					? [agent.route.provider, agent.route.model, agent.route.thinking].filter(Boolean).join("/")
					: "";
			const ctx = normalizeContextUsage(agent.context);
			const percent = ctx.percent !== null ? `ctx ${formatRatioPercent(ctx.percent)}` : "";
			const detail = [chatLabel(cleanText(agent.role)), cleanText(agent.label), route, percent]
				.filter(Boolean)
				.join(" · ");
			out.push(
				`  ${theme.fg(color, agentStatusGlyph(status))} ${theme.fg("accent", chatLabel(cleanText(agent.alias)) || "?")}${detail ? ` · ${detail}` : ""}`,
			);
		}
		return out;
	}
	// Structured payloads (extension tools/web research/etc.): render as readable
	// YAML-like lines instead of dumping one-line JSON.
	if (info !== undefined && info !== null && typeof info === "object") {
		pushStructuredValue(out, info, "  ");
		return out;
	}
	if (typeof info === "string" || typeof info === "number" || typeof info === "boolean") {
		for (const line of cleanText(info).split("\n")) out.push(`  ${line}`);
		return out;
	}
	const raw = toolResultText(result).trim();
	if (raw) for (const line of raw.split("\n")) out.push(`  ${cleanText(line)}`);
	return out;
}

function buildTranscriptNodes(entries: any[]): { nodes: Node[]; cwd: string } {
	const cwd = typeof entries[0]?.cwd === "string" ? entries[0].cwd : process.cwd();
	const nodes: Node[] = [];
	const pendingTools = new Map<string, Extract<Node, { kind: "tool" }>>();
	let counter = 0;
	const nextId = () => `n${++counter}`;

	for (const entry of entries) {
		if (!entry || entry.type === "session" || entry.type === "model_change" || entry.type === "thinking_level_change")
			continue;
		if (entry.type === "custom" || entry.type === "context_edit") continue;
		let messages: AnyMessage[] = [];
		try {
			messages = sessionEntryToContextMessages(entry);
		} catch {
			messages = [];
		}
		for (const message of messages) {
			if (!message) continue;
			const entryId = typeof entry.id === "string" ? entry.id : undefined;
			const timestamp = typeof entry.timestamp === "string" ? entry.timestamp : undefined;
			if (message.role === "user") {
				const text = messageText(message);
				if (!text.trim()) continue;
				nodes.push({ kind: "user", id: entryId ?? nextId(), text, message, entryId, timestamp });
			} else if (message.role === "assistant") {
				const node: Extract<Node, { kind: "assistant" }> = {
					kind: "assistant",
					id: entryId ?? nextId(),
					message,
					entryId,
					timestamp,
				};
				nodes.push(node);
				for (const part of Array.isArray(message.content) ? message.content : []) {
					if (part?.type !== "toolCall") continue;
					const toolNode: Extract<Node, { kind: "tool" }> = {
						kind: "tool",
						id: `${node.id}:tool:${part.id ?? nextId()}`,
						callId: String(part.id ?? ""),
						call: part,
					};
					nodes.push(toolNode);
					if (toolNode.callId) pendingTools.set(toolNode.callId, toolNode);
				}
			} else if (message.role === "toolResult") {
				const callId = String(message.toolCallId ?? "");
				const pending = callId ? pendingTools.get(callId) : undefined;
				if (pending) {
					pending.result = message;
					pendingTools.delete(callId);
				} else {
					nodes.push({
						kind: "tool",
						id: `${entryId ?? nextId()}:tool:${callId || nextId()}`,
						callId,
						call: { name: message.toolName, arguments: {} },
						result: message,
					});
				}
			} else if (message.role === "custom" || message.role === "customMessage") {
				if (message.display === false) continue;
				nodes.push({ kind: "custom", id: entryId ?? nextId(), message, entryId, timestamp });
			} else if (message.role === "compactionSummary") {
				nodes.push({
					kind: "summary",
					id: entryId ?? nextId(),
					label: "Compaction",
					text: String(message.summary ?? ""),
				});
			} else if (message.role === "branchSummary") {
				nodes.push({
					kind: "summary",
					id: entryId ?? nextId(),
					label: "Branch",
					text: String(message.summary ?? ""),
				});
			} else if (message.role === "system") {
			} else {
				// Unknown custom entry role: ignore rather than throwing.
			}
		}
	}
	return { nodes, cwd };
}

function assistantThinkingRunIds(node: Extract<Node, { kind: "assistant" }>): string[] {
	const content = Array.isArray(node.message?.content) ? node.message.content : [];
	const ids: string[] = [];
	let thinkingRun = 0;
	for (let i = 0; i < content.length; i++) {
		const part = content[i];
		if (part?.type !== "thinking") continue;
		let hasThought = false;
		for (; i < content.length; i++) {
			const next = content[i];
			if (next?.type !== "thinking") break;
			if (String(next.thinking ?? next.text ?? "").trim()) hasThought = true;
		}
		i--;
		if (hasThought) ids.push(`${node.id}:thinking:${thinkingRun++}`);
	}
	return ids;
}

const IMMUTABLE_ENTRIES = Symbol.for("@physgo/ui/transcript-entries-immutable");
const immutableEntryArrays = new WeakSet<object>();
const transcriptNodesCache = new WeakMap<object, { nodes: Node[]; cwd: string }>();

/** Mark a snapshot-owned entries array immutable so node caching is safe. */
export function markTranscriptEntriesImmutable(entries: any[]): void {
	immutableEntryArrays.add(entries);
	try {
		Object.defineProperty(entries, IMMUTABLE_ENTRIES, { value: true, enumerable: false, configurable: false });
	} catch {
		// Frozen/non-extensible arrays cannot take the symbol, but the WeakSet still records them.
	}
}

/** Build transcript nodes once per immutable snapshot array; mutable caller arrays stay uncached. */
function getTranscriptNodes(entries: any[]): { nodes: Node[]; cwd: string } {
	const cacheable = immutableEntryArrays.has(entries) || (entries as any)[IMMUTABLE_ENTRIES] === true;
	if (cacheable) {
		const cached = transcriptNodesCache.get(entries);
		if (cached) return cached;
	}
	const built = buildTranscriptNodes(entries);
	if (cacheable) transcriptNodesCache.set(entries, built);
	return built;
}

function isTurnBoundaryNode(node: Node): boolean {
	return node.kind === "user" || node.kind === "custom" || node.kind === "summary";
}

/** All row toggle IDs in a transcript, for Ctrl+O expand-all / collapse-all. */
export function collectExpandableIds(entries: any[]): string[] {
	const { nodes } = getTranscriptNodes(entries);
	const ids: string[] = [];
	const seen = new Set<string>();
	const add = (id: string) => {
		if (!seen.has(id)) {
			seen.add(id);
			ids.push(id);
		}
	};
	for (const node of nodes) {
		if (node.kind === "user") {
			if (parseUserPromptText(node.text).injected) add(`${node.id}:context`);
		} else if (node.kind === "assistant") {
			if (extractReturnEnvelope(messageText(node.message)).envelope) add(`${node.id}:return`);
		} else if (node.kind === "tool") {
			add(node.id);
		} else if (node.kind === "custom") {
			const customType = cleanText(node.message?.customType ?? "custom");
			if (customType === "subagent-result" && extractReturnEnvelope(messageText(node.message)).envelope)
				add(`${node.id}:return`);
		}
	}
	let i = 0;
	while (i < nodes.length) {
		const boundary = isTurnBoundaryNode(nodes[i]!) ? nodes[i]! : undefined;
		if (boundary) i++;
		const spanStart = i;
		while (i < nodes.length && !isTurnBoundaryNode(nodes[i]!)) i++;
		if (i === spanStart) continue;
		const span = nodes.slice(spanStart, i);
		const anchorId = boundary?.id ?? span[0]!.id;
		let finalAssistantIndex = -1;
		for (let k = span.length - 1; k >= 0; k--) {
			if (span[k]!.kind === "assistant") {
				finalAssistantIndex = k;
				break;
			}
		}
		let processNodes: Node[];
		if (finalAssistantIndex < 0) {
			processNodes = span;
		} else {
			const finalAssistant = span[finalAssistantIndex]!;
			const finalFailed =
				finalAssistant.kind === "assistant" &&
				(finalAssistant.message?.stopReason === "error" || finalAssistant.message?.stopReason === "aborted");
			const finalAnswer = isFinalAnswerAssistant(finalAssistant);
			const split =
				!finalFailed && finalAnswer && finalAssistant.kind === "assistant"
					? splitAssistantFinalThinking(finalAssistant)
					: undefined;
			processNodes =
				finalFailed || !finalAnswer
					? span
					: [
							...span.slice(0, finalAssistantIndex),
							...(split?.processNode ? [split.processNode] : []),
							...span.slice(finalAssistantIndex + 1),
						];
		}
		if (processNodes.length > 0) add(`turn:${anchorId}:process`);
		for (const item of processNodes) {
			if (item.kind === "assistant") {
				for (const id of assistantThinkingRunIds(item)) add(id);
			}
		}
	}
	return ids;
}

export function renderTranscript(
	entries: any[],
	width: number,
	theme: any,
	expanded: Set<string> = new Set(),
): TranscriptRenderResult {
	const safeWidth = Math.max(20, Math.floor(width));
	const { nodes, cwd } = getTranscriptNodes(entries);
	const lines: string[] = [];
	const hitMap = new Map<number, string>();
	let unresolvedFailedToolIds: ReadonlySet<string> = new Set();
	let unresolvedFailedToolLabel = "Error";

	const renderNode = (node: Node): void => {
		if (node.kind === "user") {
			const parsed = parseUserPromptText(node.text);
			const toggleId = `${node.id}:context`;
			if (parsed.injected) {
				if (lines.length > 0) lines.push("");
				const row = lines.length;
				hitMap.set(row, toggleId);
				lines.push(`${theme.fg("success", "●")} ${theme.fg("dim", cleanText(parsed.injected.summary))}`);
				if (expanded.has(toggleId)) {
					for (const rawLine of parsed.injected.raw
						.replace(/^\[Discuss thread context\]/, "[Chat thread context]")
						.split("\n")) {
						pushWrapped(lines, rawLine, safeWidth, undefined, "  ");
					}
				}
			}
			if (parsed.body.trim().length === 0) return;
			if (lines.length > 0) lines.push("");
			try {
				const userComponent = new UserMessageComponent(
					parsed.body,
					getMarkdownTheme(),
					1,
					[],
					node.entryId,
					node.timestamp,
				);
				for (const line of userComponent.render(safeWidth))
					lines.push(truncateToWidth(String(line), safeWidth, "…"));
			} catch {
				pushWrapped(lines, parsed.body, safeWidth, undefined, " ");
			}
			return;
		}
		if (node.kind === "assistant") {
			renderAssistantNode(node, safeWidth, theme, expanded, lines, hitMap);
			return;
		}
		if (node.kind === "tool") {
			if (lines.length > 0) lines.push("");
			const blockStart = lines.length;
			const name = node.call?.name ?? node.result?.toolName ?? "tool";
			const detail = toolDetail(name, node.call?.arguments, cwd);
			const summary = toolSummary(node, cwd);
			const unresolvedFailed = !node.result && unresolvedFailedToolIds.has(node.id);
			const toolError = summary.error || node.result?.isError === true || unresolvedFailed;
			const pending = !node.result && !toolError;
			const dotColor = toolError ? "error" : pending ? "warning" : "success";
			const labelColor = pending ? "text" : "dim";
			const row = lines.length;
			hitMap.set(row, node.id);
			lines.push(
				`${theme.fg(dotColor, "●")} ${theme.fg(labelColor, `${toolLabel(name)}${detail ? `(${truncateToWidth(cleanText(detail), Math.max(10, safeWidth - 8), "…")})` : ""}`)}`,
			);
			const duration = summary.duration !== undefined ? ` · ${formatElapsed(summary.duration)}` : "";
			const summaryText = unresolvedFailed ? unresolvedFailedToolLabel : summary.summary;
			const summaryLine = `└ ${summaryText}${duration}`;
			hitMap.set(lines.length, node.id);
			lines.push(theme.fg(labelColor, truncateToWidth(summaryLine, safeWidth, "…")));
			const args = node.call?.arguments ?? {};
			const resultPath = cleanText(args.file_path ?? args.path);
			const isExpanded = expanded.has(node.id);
			const editDiff = typeof node.result?.details?.diff === "string" ? String(node.result.details.diff) : "";
			const hasWriteContent = typeof args.content === "string";
			const writeContent = hasWriteContent ? String(args.content) : "";
			const previewSource = name === "edit" ? editDiff : writeContent;
			const previewAvailable = name === "write" ? hasWriteContent : Boolean(editDiff);
			const resultErrorText = summary.error
				? toolResultText(node.result).trim() || summary.summary || "Error"
				: undefined;
			const previewState = summary.error
				? "error"
				: name === "write"
					? node.result?.details?.existed === false
						? "confirmed-new"
						: "unknown-before"
					: "known";
			const renderDiffPreview = (previewExpanded: boolean): boolean => {
				if (name !== "edit" && name !== "write") return false;
				if (previewState !== "error" && (!resultPath || !previewAvailable)) return false;
				try {
					const preview = prepareToolPreview(name, previewSource, resultPath, theme, {
						state: previewState,
						...(previewState === "error" ? { error: resultErrorText } : {}),
					});
					const previewLines = preview(safeWidth, "  ", previewExpanded);
					if (previewLines.length === 0) return false;
					for (const previewLine of previewLines) lines.push(truncateToWidth(String(previewLine), safeWidth, "…"));
					return true;
				} catch {
					// Preview is display-only; fall back to raw lines / compact summary when malformed.
					return false;
				}
			};
			if (isExpanded) {
				if (unresolvedFailed) {
					// Terminal error/aborted summary is already shown above; do not describe it as pending.
				} else if (!summary.error && !node.result) {
					lines.push(theme.fg("dim", "  (no result yet)"));
				} else if ((name === "edit" || name === "write") && (summary.error || (resultPath && previewAvailable))) {
					if (!renderDiffPreview(true)) {
						const fallback = summary.error ? (resultErrorText ?? "") : previewSource;
						for (const rawLine of fallback.split("\n")) pushWrapped(lines, rawLine, safeWidth, undefined, "  ");
					}
				} else {
					const extLines = !summary.error ? extensionExpandedLines(name, node.result, theme, safeWidth) : [];
					if (extLines.length > 0) {
						for (const rawLine of extLines) pushWrapped(lines, rawLine, safeWidth);
					} else {
						const output = toolResultText(node.result).trim();
						if (output) {
							for (const rawLine of output.split("\n")) pushWrapped(lines, rawLine, safeWidth, undefined, "  ");
						} else {
							lines.push(theme.fg("dim", "  (no output)"));
						}
					}
				}
			} else if (node.result && (name === "edit" || name === "write")) {
				if (!renderDiffPreview(false) && summary.error) {
					// Fall back to the compact error summary already rendered above.
				}
			}
			if (toolError && typeof theme.bg === "function") {
				for (let j = blockStart; j < lines.length; j++) {
					lines[j] = theme.bg("toolErrorBg", lines[j]!);
				}
			}
			return;
		}
		if (node.kind === "custom") {
			const message = node.message;
			const customType = cleanText(message?.customType ?? "custom");
			const rawText = messageText(message);
			if (customType === "subagent-result") {
				const details =
					typeof message?.details === "object" && message.details !== null
						? (message.details as Record<string, unknown>)
						: {};
				const returned = extractReturnEnvelope(rawText);
				const env = returned.envelope;
				const envSummary = env ? returnEnvelopeSummary(env) : undefined;
				const detailStatus = typeof details.status === "string" ? details.status : undefined;
				const detailVerdict = typeof details.verdict === "string" ? details.verdict : undefined;
				const detailHostStatus = typeof details.hostStatus === "string" ? details.hostStatus : undefined;
				const detailAcceptance =
					typeof details.acceptance === "object" && details.acceptance !== null
						? (details.acceptance as Record<string, unknown>)
						: undefined;
				const detailsFailed =
					details.failed === true ||
					isReturnFailure(detailStatus, detailVerdict) ||
					isReturnFailure(
						detailHostStatus,
						typeof details.acceptanceVerdict === "string" ? details.acceptanceVerdict : undefined,
					) ||
					(typeof detailAcceptance?.verdict === "string" &&
						isReturnFailure(undefined, detailAcceptance.verdict)) ||
					(typeof details.error === "string" && details.error.trim().length > 0) ||
					/(?:verdict|status|hostStatus)\s*[:=]\s*"?\s*(fail|failed|error|aborted|needs_revision|cancelled|interrupted)\b/i.test(
						rawText,
					) ||
					/"(?:verdict|status|hostStatus)"\s*:\s*"(fail|failed|error|aborted|needs_revision|cancelled|interrupted)"/i.test(
						rawText,
					);
				// Host rejection must not be overridden by a self-reported pass envelope.
				const failed = detailsFailed || Boolean(envSummary?.failed);
				if (lines.length > 0) lines.push("");
				const blockStart = lines.length;
				lines.push(`${theme.fg(failed ? "error" : "success", "●")} ${theme.fg("dim", "subagent-result")}`);
				if (returned.prose.trim().length > 0) {
					lines.push("");
					appendMarkdown(lines, returned.prose, safeWidth, theme, message, node.id, node.entryId, node.timestamp);
				}
				if (env && envSummary) {
					if (lines.length > 0) lines.push("");
					const returnId = `${node.id}:return`;
					const row = lines.length;
					hitMap.set(row, returnId);
					lines.push(
						`${theme.fg(failed ? "error" : "success", "●")} ${theme.fg("dim", `Return message(${envSummary.detail})`)}`,
					);
					if (expanded.has(returnId)) {
						const raw = JSON.stringify(env, null, 2);
						for (const rawLine of raw.split("\n")) pushWrapped(lines, rawLine, safeWidth, undefined, "  ");
					}
				} else if (returned.prose.trim().length === 0) {
					pushWrapped(lines, rawText, safeWidth, undefined, " ");
				}
				if (typeof theme.bg === "function") {
					const bg = failed ? "toolErrorBg" : "toolSuccessBg";
					for (let j = blockStart; j < lines.length; j++) {
						lines[j] = theme.bg(bg, lines[j]!);
					}
				}
				return;
			}
			if (lines.length > 0) lines.push("");
			const alias = message?.details?.threadAlias ?? message?.details?.fromAlias ?? message?.customType ?? "custom";
			lines.push(`${theme.fg("accent", "●")} ${theme.fg("dim", `Injected · ${chatLabel(cleanText(alias))}`)}`);
			pushWrapped(lines, rawText, safeWidth, undefined, " ");
			return;
		}
		if (node.kind === "summary") {
			if (lines.length > 0) lines.push("");
			lines.push(`${theme.fg("accent", "●")} ${theme.fg("dim", cleanText(node.label))}`);
			pushWrapped(lines, node.text, safeWidth, undefined, " ");
		}
	};

	const renderBoundarySpan = (boundary: Node | undefined, span: Node[]): void => {
		if (span.length === 0) return;
		const anchorId = boundary?.id ?? span[0]!.id;
		let finalAssistantIndex = -1;
		for (let k = span.length - 1; k >= 0; k--) {
			if (span[k]!.kind === "assistant") {
				finalAssistantIndex = k;
				break;
			}
		}
		const finalAssistantRaw = finalAssistantIndex >= 0 ? span[finalAssistantIndex] : undefined;
		// Error/aborted turns fold too; failures stay visible through the red dot and `N failed` marker.
		const finalFailed =
			finalAssistantRaw?.kind === "assistant" &&
			(finalAssistantRaw.message?.stopReason === "error" || finalAssistantRaw.message?.stopReason === "aborted");
		const finalFailedAborted =
			finalAssistantRaw?.kind === "assistant" && finalAssistantRaw.message?.stopReason === "aborted";
		const finalAnswer = finalAssistantRaw !== undefined && isFinalAnswerAssistant(finalAssistantRaw);
		unresolvedFailedToolIds = new Set(
			finalFailed ? span.filter((item) => item.kind === "tool" && !item.result).map((item) => item.id) : [],
		);
		unresolvedFailedToolLabel = finalFailedAborted ? "Operation aborted" : "Error";
		const split =
			finalAnswer && finalAssistantRaw?.kind === "assistant"
				? splitAssistantFinalThinking(finalAssistantRaw)
				: undefined;
		const finalAssistant = split ? split.finalNode : finalAssistantRaw;
		const processNodes =
			finalFailed || !finalAnswer
				? span
				: [
						...span.slice(0, finalAssistantIndex),
						...(split?.processNode ? [split.processNode] : []),
						...span.slice(finalAssistantIndex + 1),
					];
		if (processNodes.length > 0) {
			const groupId = `turn:${anchorId}:process`;
			const thinking = processNodes.reduce(
				(sum, item) => sum + (item.kind === "assistant" ? assistantThinkingCount(item.message) : 0),
				0,
			);
			const tools = processNodes.filter((item) => item.kind === "tool").length;
			const text = processNodes.reduce(
				(sum, item) => sum + (item.kind === "assistant" ? assistantTextCount(item.message) : 0),
				0,
			);
			const failed = processNodes.filter(
				(item) => nodeHasError(item, cwd) || unresolvedFailedToolIds.has(item.id),
			).length;
			const separator = theme.fg("dim", " · ");
			const parts = [theme.fg("dim", "Process")];
			if (thinking > 0) parts.push(theme.fg("dim", `thinking ${thinking}`));
			if (tools > 0) parts.push(theme.fg("dim", `tools ${tools}`));
			if (text > 0) parts.push(theme.fg("dim", `text ${text}`));
			if (failed > 0) parts.push(theme.fg("error", `${failed} failed`));
			// Keep one blank line between the user's message block and the collapsed Process row.
			if (boundary?.kind === "user" && lines.length > 0 && lines[lines.length - 1] !== "") lines.push("");
			const row = lines.length;
			hitMap.set(row, groupId);
			lines.push(`${theme.fg(finalFailed ? "error" : "success", "●")} ${parts.join(separator)}`);
			if (expanded.has(groupId)) {
				for (const item of processNodes) renderNode(item);
			}
		}
		if (finalAnswer && finalAssistant) renderNode(finalAssistant);
	};

	let i = 0;
	while (i < nodes.length) {
		const boundary = isTurnBoundaryNode(nodes[i]!) ? nodes[i]! : undefined;
		if (boundary) {
			renderNode(boundary);
			i++;
		}
		const spanStart = i;
		while (i < nodes.length && !isTurnBoundaryNode(nodes[i]!)) i++;
		if (i > spanStart) renderBoundarySpan(boundary, nodes.slice(spanStart, i));
	}

	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	if (lines.length === 0) lines.push(theme.fg("dim", "No transcript entries yet."));
	return { lines, hitMap };
}
