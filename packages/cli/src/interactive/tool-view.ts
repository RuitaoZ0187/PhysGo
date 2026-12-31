// Adapted from pi-open-tui 0.4.10. See licenses/pi-open-tui-MIT.txt.
import { homedir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import type { Theme, ThemeColor, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { getLanguageFromPath, highlightCode, scopedTheme, slotFg } from "@earendil-works/pi-coding-agent";
import {
	Box,
	type Component,
	getCapabilities,
	getImageDimensions,
	hasInlineRenderer,
	imageFallback,
	Spacer,
	Text,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { chatLabel } from "@physgo/subagents";
import {
	agentStatusColor,
	agentStatusGlyph,
	appKeyLabel,
	codeLines,
	formatRatioPercent,
	normalizeContextUsage,
	renderToolPreview,
} from "@physgo/ui";
import type { IconGlyphs } from "./icons.ts";
import type { ToolViewConfig } from "./open-tui.ts";
import { sanitizeStatus, stripAnsi } from "./utils.ts";

const syntax = { getLanguageFromPath, highlightCode };
type RenderCall = NonNullable<ToolRenderers["renderCall"]>;
type RenderResult = NonNullable<ToolRenderers["renderResult"]>;
type RenderContext = Parameters<RenderCall>[2];
type ToolResult = Parameters<RenderResult>[0];
type Args = Record<string, unknown>;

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
};
const EXTENSION_LABELS: Record<string, string> = {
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
const LIVE_TAIL_LINES = 3;
/** Arguments that best identify a call to a tool this view knows nothing else about. */
const GENERIC_DETAIL_KEYS = ["command", "query", "sql", "pattern", "prompt", "task", "url", "path", "file_path"];
const GENERIC_DETAIL_ARGS = 3;
const GENERIC_DETAIL_VALUE_CHARS = 80;

/** Per-row slots: Pi's native renderers keep their own state and components here. */
interface RowState {
	nativeState: Record<string, unknown>;
	nativeCall?: Component;
	nativeResult?: Component;
	callCard?: Box;
	callCardBottom?: Spacer;
	resultCard?: Box;
	hasResult?: boolean;
	startedAt?: number;
	pulse?: ReturnType<typeof setInterval>;
	preview?: {
		source: string;
		path: string;
		colors: Theme["colors"];
		state: string;
		render: ReturnType<typeof renderToolPreview>;
	};
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");

function plural(count: number, one: string, many = `${one}s`): string {
	return `${count} ${count === 1 ? one : many}`;
}

/**
 * Streaming shell output arrives raw: drop escape sequences and control characters as Pi does,
 * and keep only the text after a lone `\r` so progress bars show their latest frame.
 */
function cleanOutput(text: string): string {
	return stripAnsi(text)
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => {
			const frames = line.replace(/\r+$/, "");
			return frames.slice(frames.lastIndexOf("\r") + 1);
		})
		.join("\n")
		.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFF9-\uFFFB]/g, "");
}

export function textOutput(result: ToolResult): string {
	return cleanOutput(result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n"));
}

const NOTICE_SIZE = String.raw`\d+(?:\.\d+)?(?:B|KB|MB)`;
const BYTE_LIMIT_NOTICE = `${NOTICE_SIZE} limit reached`;
const GREP_LINES_NOTICE = String.raw`Some lines truncated to \d+ chars\. Use read tool to see full lines`;
const SHOWN_LINES_NOTICE = String.raw`Showing lines \d+-\d+ of \d+(?: \(${NOTICE_SIZE} limit\))?`;
// Pi 1.2–1.4 appends these tool-specific notices, not arbitrary bracketed output.
const TOOL_NOTICES: Record<string, RegExp> = {
	read: new RegExp(
		String.raw`^(?:${SHOWN_LINES_NOTICE}\. Use offset=\d+ to continue\.|\d+ more lines in file\. Use offset=\d+ to continue\.)$`,
	),
	bash: new RegExp(
		String.raw`^(?:${SHOWN_LINES_NOTICE}|Showing last ${NOTICE_SIZE} of line \d+ \(line is ${NOTICE_SIZE}\))\. Full output: [^\n]+$`,
	),
	grep: new RegExp(
		String.raw`^(?:\d+ matches limit reached\. Use limit=\d+ for more, or refine pattern(?:\. ${BYTE_LIMIT_NOTICE})?(?:\. ${GREP_LINES_NOTICE})?|${BYTE_LIMIT_NOTICE}(?:\. ${GREP_LINES_NOTICE})?|${GREP_LINES_NOTICE})$`,
	),
	find: new RegExp(
		String.raw`^(?:\d+ results limit reached(?:\. Use limit=\d+ for more, or refine pattern)?(?:\. ${BYTE_LIMIT_NOTICE})?|${BYTE_LIMIT_NOTICE})$`,
	),
	ls: new RegExp(
		String.raw`^(?:\d+ entries limit reached\. Use limit=\d+ for more(?:\. ${BYTE_LIMIT_NOTICE})?|${BYTE_LIMIT_NOTICE})$`,
	),
};

/** Drop only a recognized notice for this tool, preserving bracketed content and errors. */
export function stripNotice(toolName: string, text: string): string {
	const notice = /\n\n\[([^\n]+)\]\s*$/.exec(text);
	if (notice && TOOL_NOTICES[toolName === "powershell" ? "bash" : toolName]?.test(notice[1]!)) {
		text = text.slice(0, notice.index);
	}
	return text.replace(/\n+$/, "");
}

function countLines(text: string): number {
	return text ? text.split("\n").length : 0;
}

export function diffStats(diff: string): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const line of diff.split("\n")) {
		if (line.startsWith("+")) added++;
		else if (line.startsWith("-")) removed++;
	}
	return { added, removed };
}

/** First command line, with a `… (+N lines)` hint for multi-line commands. */
export function firstLine(text: string): string {
	const lines = text.replace(/\r\n?/g, "\n").trim().split("\n");
	const head = lines[0] ?? "";
	return lines.length > 1 ? `${head} … (+${lines.length - 1} lines)` : head;
}

export function tailLines(text: string, count: number): string[] {
	const lines = cleanOutput(text)
		.split("\n")
		.filter((line) => line.trim() !== "");
	return lines.slice(-count);
}

/** `rel` when `path` is `base` or inside it; undefined for siblings such as `/home/sam-old`. */
function inside(base: string, path: string): string | undefined {
	const rel = relative(base, path);
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? rel.split(sep).join("/") : undefined;
}

export function displayPath(path: string, cwd: string, home = homedir()): string {
	if (!path || !isAbsolute(path)) return path;
	const inCwd = inside(cwd, path);
	if (inCwd) return inCwd;
	const inHome = inside(home, path);
	return inHome === undefined ? path : inHome ? `~/${inHome}` : "~";
}

function lineRange(offset: unknown, limit: unknown): string {
	if (typeof offset !== "number" && typeof limit !== "number") return "";
	const start = typeof offset === "number" ? offset : 1;
	return typeof limit === "number" ? `:${start}-${start + limit - 1}` : `:${start}`;
}

/** The single key argument shown inside `Tool(...)`. */
export function callDetail(toolName: string, args: Args, cwd: string): string {
	const path = displayPath(str(args.file_path ?? args.path), cwd);
	switch (toolName) {
		case "read":
			return path + lineRange(args.offset, args.limit);
		case "edit":
		case "write":
			return path;
		case "bash":
		case "powershell":
			return firstLine(str(args.command));
		case "tool_search":
			return firstLine(str(args.query));
		case "codemode":
			return firstLine(str(args.code).replace(/^\/\/ @options:[^\n]*\n/, ""));
		case "grep": {
			const pattern = str(args.pattern);
			return pattern ? `/${pattern}/${path ? ` in ${path}` : ""}` : path;
		}
		case "find": {
			const pattern = str(args.pattern);
			return pattern && path ? `${pattern} in ${path}` : pattern || path;
		}
		case "ls":
			return path || ".";
		default:
			return "";
	}
}

/** `Tool(...)` for tools with unknown arguments: the most identifying one, else the first few as `key=value`. */
export function genericDetail(args: Args, cwd: string): string {
	for (const key of GENERIC_DETAIL_KEYS) {
		const value = args[key];
		if (typeof value !== "string" || !value.trim()) continue;
		return key === "path" || key === "file_path" ? displayPath(value, cwd) : firstLine(value);
	}
	return Object.entries(args)
		.filter(([, value]) => value !== undefined && value !== null)
		.slice(0, GENERIC_DETAIL_ARGS)
		.map(([key, value]) => {
			const shown = typeof value === "string" ? firstLine(value) : (JSON.stringify(value) ?? String(value));
			return `${key}=${shown.slice(0, GENERIC_DETAIL_VALUE_CHARS)}`;
		})
		.join(", ");
}

/** Compact `Tool(...)` detail for PhysGo extension tools. */
export function extensionCallDetail(toolName: string, args: Args, cwd: string): string {
	const first = (value: unknown, max = 80): string => {
		const text = cleanOutput(str(value)).replace(/\s+/g, " ").trim();
		return text.length > max ? `${text.slice(0, max - 1)}…` : text;
	};
	switch (toolName) {
		case "subagent": {
			const role = chatLabel(first(args.role));
			const label = first(args.label);
			const task = first(args.task);
			const mode = first(args.context_mode);
			return [role, label || task, mode].filter(Boolean).join(" · ");
		}
		case "send_message":
			return [chatLabel(first(args.to)), first(args.mode) || "followup"].filter(Boolean).join(" · ");
		case "list_agents": {
			const parts = [
				args.role ? chatLabel(first(args.role)) : "",
				args.status ? first(args.status) : "",
				args.limit ? `limit ${args.limit}` : "",
			].filter(Boolean);
			return parts.join(" · ");
		}
		case "background": {
			const action = first(args.action);
			const target = first(args.name) || first(args.id) || first(args.command);
			return [action, target].filter(Boolean).join(" · ");
		}
		case "session_recall": {
			const op = first(args.op);
			const query = first(args.query);
			const entry = first(args.entryId);
			return [op, query ? `"${query}"` : entry].filter(Boolean).join(" · ");
		}
		case "web_search":
		case "paper_search":
			return first(args.query);
		case "web_fetch":
		case "paper_fetch":
			return first(args.url);
		case "paper_resolve":
			return first(args.doi ?? args.arxiv ?? args.id ?? args.title);
		case "ask_user_question": {
			const questions = Array.isArray(args.questions) ? args.questions : [];
			const firstQuestion =
				questions[0] && typeof questions[0] === "object"
					? first(
							(questions[0] as Record<string, unknown>).header ||
								(questions[0] as Record<string, unknown>).question,
						)
					: "";
			return `${plural(questions.length, "question")}${firstQuestion ? ` · ${firstQuestion}` : ""}`;
		}
		case "todo_write": {
			const todos = Array.isArray(args.todos) ? args.todos : [];
			return plural(todos.length, "item");
		}
		case "goal": {
			const action = first(args.action);
			const detail = first(args.objective ?? args.reason ?? args.goal_id);
			return [action, detail].filter(Boolean).join(" · ");
		}
		default: {
			const value = first(args.path ?? args.file_path);
			return value ? displayPath(value, cwd) : "";
		}
	}
}

function details(result: ToolResult): Record<string, unknown> {
	const value: unknown = result.details;
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function truncation(result: ToolResult): { truncated: boolean; totalLines?: number } {
	const value = details(result).truncation;
	if (typeof value !== "object" || value === null) return { truncated: false };
	const { truncated, totalLines } = value as { truncated?: unknown; totalLines?: unknown };
	return { truncated: truncated === true, totalLines: typeof totalLines === "number" ? totalLines : undefined };
}

function skippedDetails(result: ToolResult): { count: number; reasons: string[] } {
	const info = details(result);
	const reasons: string[] = [];
	let count = 0;
	if (Array.isArray(info.skipped)) {
		count = info.skipped.length;
		for (const item of info.skipped) {
			if (typeof item !== "object" || item === null) continue;
			const reason = (item as Record<string, unknown>).reason;
			if (typeof reason === "string" && reason && !reasons.includes(reason)) reasons.push(reason);
		}
	} else if (typeof info.skipped === "number") {
		count = info.skipped;
	}
	const counts = info.counts;
	if (typeof counts === "object" && counts !== null) {
		const record = counts as Record<string, unknown>;
		if (typeof record.skipped === "number") count = Math.max(count, record.skipped);
		if (typeof record.skippedByReason === "object" && record.skippedByReason !== null) {
			for (const [reason, value] of Object.entries(record.skippedByReason as Record<string, unknown>)) {
				if (typeof value === "number" && value > 0 && !reasons.includes(reason)) reasons.push(reason);
			}
		}
	}
	return { count, reasons };
}

function scanStatus(result: ToolResult): string {
	const info = details(result);
	const parts: string[] = [];
	const oldLimit = ["matchLimitReached", "resultLimitReached", "entryLimitReached"].some(
		(key) => info[key] !== undefined,
	);
	const complete = info.complete === true ? true : info.complete === false ? false : undefined;
	const truncated = info.truncated === true || complete === false || truncation(result).truncated;
	if (oldLimit) parts.push(" · limit reached");
	else if (truncated) {
		if (info.reason === "result-limit" || info.reason === "entry-limit") parts.push(" · limit reached");
		else if (info.reason === "skipped") {
			// The skipped-entry suffix below carries the reason.
		} else if (info.reason === "read-error") parts.push(" · read errors");
		else parts.push(" · truncated");
	}
	const skipped = skippedDetails(result);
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

/** Keeps the hint that a result is incomplete, which stripNotice drops from the text. */
function incomplete(result: ToolResult): string {
	const info = details(result);
	const limit = ["matchLimitReached", "resultLimitReached", "entryLimitReached"].some(
		(key) => info[key] !== undefined,
	);
	return (
		(limit ? " · limit reached" : "") +
		(truncation(result).truncated ||
		info.linesTruncated === true ||
		(info.truncated === true && info.complete === undefined)
			? " · truncated"
			: "")
	);
}

/** Line count of shell output plus any incomplete-result hint. */
function shellLines(output: string, result: ToolResult): string {
	const text = output.trim();
	const lines = text === "(no output)" ? 0 : (truncation(result).totalLines ?? countLines(text));
	return (lines === 0 ? "no output" : plural(lines, "line")) + incomplete(result);
}

/** Pi emits the script status as a separate block; keep it out of output counts and previews. */
function codemodeOutput(result: ToolResult): ToolResult {
	const [first, ...rest] = result.content;
	return first?.type === "text" &&
		/^Script (?:completed|failed)\r?\nWall time [\d.]+ seconds\r?\nOutput:\r?\n$/.test(first.text)
		? { ...result, content: rest }
		: result;
}

interface NestedCall {
	name: string;
	args: string;
	status: "running" | "ok" | "error" | "cancelled";
	durationMs?: number;
}

function codemodeCalls(result: ToolResult): NestedCall[] {
	const calls = details(result).calls;
	if (!Array.isArray(calls)) return [];
	return calls.flatMap((call: unknown): NestedCall[] => {
		if (typeof call !== "object" || call === null) return [];
		const { name, args, status, durationMs } = call as Record<string, unknown>;
		if (
			typeof name !== "string" ||
			typeof args !== "string" ||
			(status !== "running" && status !== "ok" && status !== "error" && status !== "cancelled")
		)
			return [];
		return [
			{
				name,
				args,
				status,
				durationMs:
					typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0
						? durationMs
						: undefined,
			},
		];
	});
}

function codemodeCounts(calls: NestedCall[]): string {
	if (!calls.length) return "";
	return [
		plural(calls.length, "call"),
		...(["running", "error", "cancelled"] as const).flatMap((status) => {
			const count = calls.filter((call) => call.status === status).length;
			return count ? [`${count} ${status === "error" ? "failed" : status}`] : [];
		}),
	].join(" · ");
}

function codemodeBody(result: ToolResult): string[] {
	let output = textOutput(codemodeOutput(result));
	// Keep the warning visible when Pi could not save the full output.
	if (typeof details(result).fullOutputPath === "string") {
		output = output.replace(
			/^Warning: truncated output \(original token count: \d+\)\nTotal output lines: \d+\n\n/,
			"",
		);
	}
	return output
		.split("\n")
		.filter((line) => line.trim() && !/^(?:==> text \d+\/\d+ <==|<\/?console_output>)$/.test(line.trim()));
}

function codemodeError(result: ToolResult): string {
	const output = textOutput(codemodeOutput(result)).trim();
	const marker = "Script error:\n";
	const index = output.lastIndexOf(marker);
	return (
		(index >= 0 ? output.slice(index + marker.length) : output)
			.split("\n")
			.find((line) => line.trim())
			?.trim() ?? "Failed"
	);
}

function summarizeCodemode(result: ToolResult, duration = "", status = "Done"): string {
	const counts = codemodeCounts(codemodeCalls(result));
	const images = result.content.filter((block) => block.type === "image").length;
	return (
		status +
		(counts ? ` · ${counts}` : "") +
		duration +
		(images ? ` · ${plural(images, "image")}` : "") +
		(typeof details(result).fullOutputPath === "string" ? " · truncated" : "")
	);
}

function loadedTools(result: ToolResult): string[] | undefined {
	const loaded = details(result).loaded;
	return Array.isArray(loaded) && loaded.every((name: unknown) => typeof name === "string" && name.trim())
		? loaded
		: undefined;
}

function nestedCallRows(calls: NestedCall[], theme: Theme, cwd: string, icons: IconGlyphs): string[] {
	const ascii = icons.toolResult === "`-";
	const rows = calls.slice(-3).map((call) => {
		let detail = firstLine(call.args);
		try {
			const args: unknown = JSON.parse(call.args);
			if (typeof args === "object" && args !== null && !Array.isArray(args)) {
				detail = callDetail(call.name, args as Args, cwd) || genericDetail(args as Args, cwd);
			}
		} catch {
			/* Pi truncates long argument JSON for display. */
		}
		const label = Object.hasOwn(TOOL_LABELS, call.name) ? TOOL_LABELS[call.name]! : call.name;
		const color: ThemeColor = call.status === "error" ? "error" : call.status === "running" ? "warning" : "dim";
		const icon =
			call.status === "ok"
				? icons.done
				: call.status === "error"
					? icons.deleted
					: call.status === "cancelled"
						? ascii
							? "-"
							: "⊘"
						: ascii
							? "..."
							: "…";
		const duration = call.durationMs === undefined ? "" : ` · ${formatElapsed(call.durationMs)}`;
		return (
			theme.fg("dim", ascii ? "|-  " : "├  ") +
			theme.fg(color, `${icon} ${sanitizeStatus(label)}${detail ? `(${sanitizeStatus(detail)})` : ""}${duration}`)
		);
	});
	const expandHint = appKeyLabel("app.tools.expand", "ctrl+o");
	const expandSuffix = expandHint ? ` (${expandHint} to expand)` : "";
	if (calls.length > 3)
		rows.unshift(
			theme.fg("dim", `${ascii ? "|-" : "├"}  … ${plural(calls.length - 3, "earlier call")}${expandSuffix}`),
		);
	return rows;
}

/** One-line result summary for a finished, successful call. */
export function summarizeResult(toolName: string, result: ToolResult, args: Args): string {
	const raw = textOutput(result);
	const text = stripNotice(toolName, raw);
	switch (toolName) {
		case "read": {
			if (result.content.some((block) => block.type === "image")) return "image";
			const info = details(result);
			if (info.imageUnsupportedByModel) return "image · unsupported by model";
			// An explicit `limit` that stops early adds this notice without setting details.truncation.
			const more =
				info.hasMore === true ||
				typeof info.nextOffset === "number" ||
				/\n\n\[\d+ more lines in file\. Use offset=\d+ to continue\.\]\s*$/.test(raw)
					? " · more"
					: "";
			return plural(countLines(text), "line") + incomplete(result) + more;
		}
		case "tool_search": {
			const loaded = loadedTools(result);
			return loaded
				? loaded.length
					? `Loaded ${plural(loaded.length, "tool")}`
					: "No matching tools"
				: summarizeGeneric(result);
		}
		case "codemode":
			return summarizeCodemode(result);
		case "bash":
		case "powershell":
			if (details(result).status === "running" && typeof details(result).jobId === "string")
				return "Background · " + details(result).jobId;
			return (
				`Done · ${shellLines(text, result)}` +
				(typeof details(result).fullOutputPath === "string" ? ` · log ${details(result).fullOutputPath}` : "") +
				(details(result).scientificFailure === true || typeof details(result).warning === "string"
					? " · warning"
					: "")
			);
		case "edit": {
			const info = details(result);
			const diff = info.diff;
			const suffix = info.diffTruncated === true ? " · truncated" : "";
			if (typeof diff !== "string") return `Edited${suffix}`;
			const provided =
				typeof info.diffStats === "object" && info.diffStats !== null
					? (info.diffStats as { added?: unknown; removed?: unknown })
					: undefined;
			const fallback = diffStats(diff);
			const added = typeof provided?.added === "number" ? provided.added : fallback.added;
			const removed = typeof provided?.removed === "number" ? provided.removed : fallback.removed;
			return `+${added} −${removed}${suffix}`;
		}
		case "write":
			return typeof args.content === "string"
				? `${plural(codeLines(args.content).length, "line")} written`
				: "Written";
		case "grep": {
			const info = details(result);
			const counts =
				typeof info.counts === "object" && info.counts !== null
					? (info.counts as Record<string, unknown>)
					: undefined;
			if (text === "No matches found" || text === "(no matches)" || text.startsWith("(no matches")) {
				return "No matches" + scanStatus(result);
			}
			const files = new Set<string>();
			let matches = 0;
			if (typeof counts?.matches === "number" && typeof counts.files === "number") {
				matches = counts.matches;
			} else {
				for (const line of text.split("\n")) {
					const match = /^(.+?):\d+(?::\d+)?: /.exec(line);
					if (!match) continue;
					matches++;
					files.add(match[1]!);
				}
				if (matches === 0) return "No matches" + scanStatus(result);
			}
			const fileCount = typeof counts?.files === "number" ? counts.files : files.size;
			if (matches === 0 && fileCount === 0) return "No matches" + scanStatus(result);
			return `${plural(matches, "match", "matches")} in ${plural(fileCount, "file")}${scanStatus(result)}`;
		}
		case "find": {
			const info = details(result);
			const counts =
				typeof info.counts === "object" && info.counts !== null
					? (info.counts as Record<string, unknown>)
					: undefined;
			if (typeof counts?.returned === "number") {
				return (counts.returned === 0 ? "No files" : plural(counts.returned, "file")) + scanStatus(result);
			}
			if (
				text === "No files found matching pattern" ||
				text === "(no matches)" ||
				text.startsWith("(no matches") ||
				text.trim().length === 0
			) {
				return "No files" + scanStatus(result);
			}
			return plural(countLines(text), "file") + scanStatus(result);
		}
		case "ls": {
			const info = details(result);
			const counts =
				typeof info.counts === "object" && info.counts !== null
					? (info.counts as Record<string, unknown>)
					: undefined;
			const returned =
				typeof counts?.returned === "number"
					? counts.returned
					: typeof info.listingEntries === "number"
						? info.listingEntries
						: undefined;
			if (returned !== undefined) {
				return (returned === 0 ? "Empty" : plural(returned, "entry", "entries")) + scanStatus(result);
			}
			if (
				text === "(empty directory)" ||
				text === "(no matches)" ||
				text.startsWith("(no matches") ||
				text.trim().length === 0
			) {
				return "Empty" + scanStatus(result);
			}
			return plural(countLines(text), "entry", "entries") + scanStatus(result);
		}
		default:
			return "";
	}
}

/** Best-effort structured payload from details or JSON content. */
function resultPayload(result: ToolResult): unknown {
	const info = details(result);
	if (Object.keys(info).length > 0) return info;
	const raw = textOutput(result).trim();
	if (!raw || !(raw.startsWith("{") || raw.startsWith("["))) return undefined;
	try {
		return JSON.parse(raw);
	} catch {
		return undefined;
	}
}

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/** One-line summary for PhysGo extension tools (keeps large JSON out of compact rows). */
export function summarizeExtensionTool(toolName: string, result: ToolResult, duration = ""): string {
	const payload = resultPayload(result);
	const info = record(payload);
	const output = cleanOutput(textOutput(result)).trim();
	if (toolName === "workflow_read") {
		const row = record(info?.result);
		const scan = record(row?.legacyReferences) ?? row;
		if (scan?.schemaVersion === "pg-legacy-references-1" && scan.partial === true) {
			const count = scan.skippedCount;
			return typeof count === "number" && count > 0
				? `Partial · ${plural(count, "reference")} skipped (shared files)${duration}`
				: `Partial reference listing · check warnings${duration}`;
		}
	}
	if (toolName === "list_agents") {
		if (Array.isArray(info?.agents)) {
			const agents = info.agents.filter(
				(agent): agent is Record<string, unknown> => typeof agent === "object" && agent !== null,
			);
			const counts = new Map<string, number>();
			for (const agent of agents) {
				const status = str(agent.status) || "unknown";
				counts.set(status, (counts.get(status) ?? 0) + 1);
			}
			const running = typeof info.running === "number" ? info.running : (counts.get("running") ?? 0);
			const limit = typeof info.limit === "number" ? info.limit : undefined;
			const statusSummary = ["running", "idle", "starting", "offline", "failed"]
				.map((status) => (counts.get(status) ? `${counts.get(status)} ${status}` : ""))
				.filter(Boolean)
				.join(" · ");
			return `${plural(agents.length, "agent")} · ${running} running${limit !== undefined ? `/${limit}` : ""}${statusSummary ? ` · ${statusSummary}` : ""}${duration}`;
		}
		if (info && typeof info.status === "string") {
			const candidates = Array.isArray(info.candidates) ? info.candidates.length : undefined;
			return `${str(info.status)}${candidates !== undefined ? ` · ${plural(candidates, "candidate")}` : ""}${duration}`;
		}
	}
	if (toolName === "subagent") {
		if (info) {
			const alias = chatLabel(str(info.alias));
			const status = str(info.status);
			const role = chatLabel(str(info.role));
			if (alias || status) return [role, alias, status].filter(Boolean).join(" · ") + duration;
		}
	}
	if (toolName === "send_message") {
		if (info) {
			const alias = chatLabel(str(info.alias ?? info.to));
			const status = str(info.status ?? info.mode);
			if (alias || status) return [alias, status].filter(Boolean).join(" · ") + duration;
		}
	}
	if (toolName === "background") {
		if (info) {
			const jobId = str(info.jobId);
			const jobs = Array.isArray(info.jobs) ? info.jobs : Array.isArray(info.job) ? [info.job] : [];
			if (jobId) return `${jobId} · ${str(info.status) || "updated"}${duration}`;
			if (info.status)
				return `${str(info.status)}${jobs.length ? ` · ${plural(jobs.length, "job")}` : ""}${duration}`;
		}
		const head = output.split("\n").find((line) => line.trim());
		if (head) return `${firstLine(head)}${duration}`;
	}
	if (toolName === "session_recall") {
		if (info) {
			const error = record(info.error);
			if (error) return `error: ${firstLine(str(error.message ?? error.code ?? "failed"))}${duration}`;
			const op = str(info.op) || "recall";
			const items = Array.isArray(info.items)
				? info.items.length
				: Array.isArray(info.results)
					? info.results.length
					: Array.isArray(info.entries)
						? info.entries.length
						: undefined;
			if (items !== undefined) return `${op} · ${plural(items, "result")}${duration}`;
			const entry = record(info.entry);
			if (entry) return `${op} · ${firstLine(str(entry.id ?? "entry"))}${duration}`;
			if (info.ok === true) return `${op} · done${duration}`;
		}
		const head = output.split("\n").find((line) => line.trim());
		if (head) return `${firstLine(head)}${duration}`;
	}
	if (toolName === "ask_user_question") {
		if (info) {
			if (info.cancelled === true) return `cancelled${info.reason ? ` · ${str(info.reason)}` : ""}${duration}`;
			const answers = Array.isArray(info.answers) ? info.answers : [];
			return `${plural(answers.length, "answer")}${duration}`;
		}
	}
	if (toolName === "todo_write") {
		const counts = record(info?.counts);
		if (counts) {
			const pending = typeof counts.pending === "number" ? counts.pending : 0;
			const active = typeof counts.inProgress === "number" ? counts.inProgress : 0;
			const done = typeof counts.completed === "number" ? counts.completed : 0;
			return `${pending} pending · ${active} active · ${done} done${duration}`;
		}
	}
	if (toolName === "goal") {
		const value = info?.value;
		const text = str(value) || output.split("\n").find((line) => line.trim()) || "";
		if (text) return firstLine(sanitizeStatus(text)) + duration;
	}
	if (["web_search", "web_fetch", "paper_search", "paper_resolve", "paper_fetch"].includes(toolName)) {
		if (Array.isArray(info?.results ?? info?.papers ?? info?.items)) {
			const list = (info?.results ?? info?.papers ?? info?.items) as unknown[];
			return `${plural(list.length, "result")}${duration}`;
		}
		const lines = output.split("\n").filter((line) => line.trim());
		const head = firstLine(sanitizeStatus(lines[0] ?? ""));
		if (head) return `${plural(lines.length, "line")}${head ? ` · ${head}` : ""}${duration}`;
	}
	// Unknown JSON payloads: never dump a long single-line JSON object into the compact row.
	if (info) {
		const keys = Object.keys(info).slice(0, 4).join(", ");
		return `JSON${keys ? ` · ${keys}` : ""}${duration}`;
	}
	if (Array.isArray(payload)) return `${plural(payload.length, "item")}${duration}`;
	return summarizeGeneric(result, duration);
}

/** Pretty result text for expanded PhysGo extension tools without a native renderer. */
export function formatExtensionResult(toolName: string, result: ToolResult, theme: Theme): string {
	theme = scopedTheme(theme, "tools");
	const payload = resultPayload(result);
	const info = record(payload);
	if (toolName === "list_agents" && info && Array.isArray(info.agents)) {
		const agents = info.agents.filter(
			(agent): agent is Record<string, unknown> => typeof agent === "object" && agent !== null,
		);
		const lines = [
			`${plural(agents.length, "agent")} · running ${typeof info.running === "number" ? info.running : 0}${typeof info.limit === "number" ? `/${info.limit}` : ""}`,
		];
		for (const agent of agents) {
			const status = str(agent.status) || "unknown";
			const interrupted = agent.interrupted === true || status === "interrupted" || status === "failed";
			const color = interrupted ? "error" : agentStatusColor(status);
			const glyph = agentStatusGlyph(status);
			const alias = chatLabel(str(agent.alias)) || "?";
			const role = chatLabel(str(agent.role));
			const label = str(agent.label);
			const route = record(agent.route);
			const model = route
				? [str(route.provider), str(route.model), str(route.thinking)].filter(Boolean).join("/")
				: "";
			const ctx = record(agent.context);
			const usage = normalizeContextUsage(ctx ?? undefined);
			const percent =
				ctx && (usage.percent !== null || usage.tokens !== null) ? `ctx ${formatRatioPercent(usage.percent)}` : "";
			const detail = [role, label, model, percent].filter(Boolean).join(" · ");
			lines.push(`${theme.fg(color, glyph)} ${theme.fg("accent", alias)}${detail ? ` · ${detail}` : ""}`);
		}
		return lines.join("\n");
	}
	if (info && ["session_recall", "subagent", "send_message", "background", "goal"].includes(toolName)) {
		const rendered = Object.entries(info).map(([key, value]) => {
			const shown = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value));
			return `  ${key}: ${shown}`;
		});
		return rendered.join("\n");
	}
	const raw = textOutput(result).trim();
	if (payload && (raw.startsWith("{") || raw.startsWith("["))) {
		return JSON.stringify(payload, null, 2);
	}
	return textOutput(result);
}

/**
 * One-line summary for a tool whose output format is unknown, so nothing is parsed out of it.
 * The first line goes last so narrow rows cut it before the counts and duration.
 */
export function summarizeGeneric(result: ToolResult, duration = ""): string {
	const body = textOutput(result)
		.split("\n")
		.filter((line) => line.trim());
	const images = result.content.filter((block) => block.type === "image").length;
	const head = sanitizeStatus((body[0] ?? "").replace(/^#+\s+/, ""));
	const info = truncation(result);
	const totalLines =
		info.truncated &&
		typeof info.totalLines === "number" &&
		Number.isSafeInteger(info.totalLines) &&
		info.totalLines >= body.length
			? info.totalLines
			: body.length;
	const counts = [
		...(totalLines ? [plural(totalLines, "line")] : []),
		...(images ? [plural(images, "image")] : []),
	].join(" · ");
	return (counts || "Done") + (info.truncated ? " · truncated" : "") + duration + (head ? ` · ${head}` : "");
}

/** FFF's grep count belongs to this page; find's count covers all matching files. */
export function summarizeError(toolName: string, result: ToolResult, duration = ""): string {
	if (toolName === "codemode") {
		return codemodeError(result) + summarizeCodemode(result, duration, "");
	}
	const text = textOutput(result).trim();
	// Pi ends failed shell output with "Command exited with code N", "Command aborted", etc.
	const status = toolName === "bash" || toolName === "powershell" ? /(?:^|\n\n)Command ([^\n]+)$/.exec(text) : null;
	if (status) {
		const reason = status[1]!;
		const output = stripNotice(toolName, text.slice(0, status.index));
		// The last output line usually names the failure; it goes last so narrow rows cut it first.
		const last = tailLines(output, 1)[0]?.trim();
		const tail = last && last !== "(no output)" ? ` · ${last}` : "";
		return `${reason[0]!.toUpperCase()}${reason.slice(1)} · ${shellLines(output, result)}${duration}${tail}`;
	}
	return (
		text
			.split("\n")
			.find((line) => line.trim())
			?.trim() ?? "Failed"
	);
}

function formatElapsed(ms: number): string {
	return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** Stable rows reuse their final lines until width, theme, icons, or invalidation changes them. */
function lines(
	build: (width: number, icons: IconGlyphs) => string[],
	theme: Theme,
	glyphs: () => IconGlyphs,
	cacheable = true,
): Component {
	let cache:
		| { width: number; colors: Theme["colors"]; toolCall: string; toolResult: string; lines: string[] }
		| undefined;
	return {
		render(width) {
			const icons = glyphs();
			const colors = theme.colors;
			if (
				cacheable &&
				cache &&
				cache.width === width &&
				cache.colors === colors &&
				cache.toolCall === icons.toolCall &&
				cache.toolResult === icons.toolResult
			)
				return cache.lines;
			const rendered = build(width, icons).map((line) => truncateToWidth(line, Math.max(0, width), "…"));
			if (cacheable)
				cache = { width, colors, toolCall: icons.toolCall, toolResult: icons.toolResult, lines: rendered };
			return rendered;
		},
		invalidate() {
			cache = undefined;
		},
	};
}

function rowState(context: RenderContext): RowState {
	const state = context.state as Partial<RowState>;
	state.nativeState ??= {};
	return state as RowState;
}

function nativeContext(context: RenderContext, row: RowState, lastComponent: Component | undefined): RenderContext {
	return { ...context, state: row.nativeState, lastComponent };
}

function statusBg(theme: Theme, context: RenderContext): (text: string) => string {
	// Tool cards use the configured card background; only failed cards switch to the error background.
	return context.isError ? (text) => theme.bg("toolErrorBg", text) : (text) => theme.bg("toolPendingBg", text);
}

function stopPulse(row: RowState): void {
	if (row.pulse) clearInterval(row.pulse);
	row.pulse = undefined;
}

/** Pi's expanded card for a tool without its own call renderer. */
function genericCall(toolName: string, args: unknown, theme: Theme): Component {
	theme = scopedTheme(theme, "tools");
	const entries = typeof args === "object" && args !== null ? Object.entries(args) : [];
	const rows = entries.map(([key, value]) => {
		const shown = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value));
		return `  ${sanitizeStatus(key)}: ${cleanOutput(shown).replace(/\t/g, "   ").split("\n").join("\n    ")}`;
	});
	const title = theme.fg("toolTitle", sanitizeStatus(toolName));
	return new Text(rows.length ? `${title}\n${theme.fg("muted", rows.join("\n"))}` : title, 0, 0);
}

/** Pi's expanded card for a tool without its own result renderer. Pi still draws images it can show. */
function genericResult(toolName: string, result: ToolResult, theme: Theme, context: RenderContext): Component {
	theme = scopedTheme(theme, "tools");
	const inline = (getCapabilities().images || hasInlineRenderer()) && context.showImages;
	const missing = inline
		? []
		: result.content.flatMap((block) =>
				block.type === "image"
					? [imageFallback(block.mimeType, getImageDimensions(block.data, block.mimeType) ?? undefined)]
					: [],
			);
	const output = [formatExtensionResult(toolName, result, theme).replace(/\t/g, "   "), ...missing]
		.filter(Boolean)
		.join("\n");
	return new Text(output ? theme.fg("toolOutput", output) : "", 0, 0);
}

/**
 * `generic` is for tools other than Pi's own built-ins: their output format and renderers are
 * unknown. A known extension can supply its own summary. Native renderers start on expansion;
 * after collapse they still receive completion and error updates, but skip hidden progress.
 */
export function createCompactRenderers(
	toolName: string,
	native: ToolRenderers | undefined,
	glyphs: () => IconGlyphs,
	running?: Map<string, RowState | undefined>,
	generic = false,
	summarizeExtension = summarizeGeneric,
): ToolRenderers {
	const label = Object.hasOwn(TOOL_LABELS, toolName)
		? TOOL_LABELS[toolName]!
		: Object.hasOwn(EXTENSION_LABELS, toolName)
			? EXTENSION_LABELS[toolName]!
			: sanitizeStatus(toolName);
	const isShell = !generic && (toolName === "bash" || toolName === "powershell");
	const isCodemode = !generic && toolName === "codemode";
	const isToolSearch = !generic && toolName === "tool_search";
	const lazyNative = generic || isCodemode || isToolSearch;
	const nativeShell = native?.renderShell;
	const renderNativeCall: RenderCall | undefined =
		native?.renderCall ?? (lazyNative ? (args, theme) => genericCall(toolName, args, theme) : undefined);
	const renderNativeResult: RenderResult | undefined =
		native?.renderResult ??
		(lazyNative ? (result, _options, theme, context) => genericResult(toolName, result, theme, context) : undefined);
	// edit/write keep the shared PhysGo diff even when expanded; other tools hand off to Pi's card.
	const sharedDiff = !generic && (toolName === "edit" || toolName === "write");
	const showNative = (context: RenderContext) => context.expanded && !sharedDiff;
	// A generic row that was expanded skips hidden progress but still sees the call finish, for a renderer's own timers.
	const feedCollapsedNative = (row: RowState, isPartial: boolean, isError: boolean) =>
		row.nativeCall !== undefined && (!isPartial || isError);

	return {
		renderShell: "self",
		renderCall(args, theme, context) {
			theme = scopedTheme(theme, "tools");
			const row = rowState(context);
			// Keep native timers/edit state current; write rebuilds its full highlight cache only on expansion.
			if (
				!sharedDiff &&
				(context.expanded ||
					(lazyNative ? feedCollapsedNative(row, context.isPartial, context.isError) : toolName !== "write"))
			) {
				row.nativeCall = renderNativeCall?.(args, theme, nativeContext(context, row, row.nativeCall));
			}
			if (context.executionStarted) row.startedAt ??= Date.now();
			const live = context.executionStarted && context.isPartial && !context.isError;
			// Actual execution events exclude history rebuilding and HTML export's partial call context.
			if (live && !context.expanded && running?.has(context.toolCallId)) {
				running.set(context.toolCallId, row);
				if (!row.pulse) {
					row.pulse = setInterval(() => context.invalidate(), 1000);
					row.pulse.unref();
				}
			} else {
				stopPulse(row);
			}
			if (showNative(context) && row.nativeCall) {
				if (nativeShell === "self") return row.nativeCall;
				// Recreate Pi's default card: top padding, call, then result (or bottom padding while pending).
				row.callCard ??= new Box(context.outputPad, 0);
				row.callCardBottom ??= new Spacer(1);
				row.callCard.setBgFn(statusBg(theme, context));
				row.callCard.setPaddingX(context.outputPad);
				row.callCard.clear();
				row.callCard.addChild(new Spacer(1));
				row.callCard.addChild(row.nativeCall);
				row.callCard.addChild(row.callCardBottom);
				return row.callCard;
			}
			// Status dot carries state: done = green, running = yellow, error = red.
			// Text follows the same rule: done/error gray, running white.
			const color: ThemeColor = context.isError ? "error" : context.isPartial ? "warning" : "success";
			const titleColor = context.isPartial ? "text" : "dim";
			const callArgs = (args ?? {}) as Args;
			const detail = sanitizeStatus(
				generic
					? extensionCallDetail(toolName, callArgs, context.cwd) || genericDetail(callArgs, context.cwd)
					: callDetail(toolName, callArgs, context.cwd),
			);
			const pad = " ".repeat(context.outputPad);
			return lines(
				(_width, icons) => {
					const labelStyled = context.isError
						? slotFg(theme as never, "tools.errorTitle", label)
						: theme.fg(titleColor, label);
					const detailStyled = detail
						? context.isError
							? slotFg(theme as never, "tools.errorDetail", `(${detail})`)
							: theme.fg(context.isPartial ? "text" : "dim", `(${detail})`)
						: "";
					const call = `${pad + theme.fg(color, icons.toolCall)} ${labelStyled}${detailStyled}`;
					// Pi does not call renderResult until the tool provides its first result.
					// Read the shared flag during rendering, after both slots have been prepared.
					if (lazyNative && live && !row.hasResult) {
						const elapsed = row.startedAt === undefined ? "" : ` ${formatElapsed(Date.now() - row.startedAt)}`;
						const gutter = `${pad}  ${theme.fg("dim", icons.toolResult)}  `;
						return [call, gutter + theme.fg("text", `Running…${elapsed}`)];
					}
					return [call];
				},
				theme,
				glyphs,
				!context.isPartial,
			);
		},

		renderResult(result, options, theme, context) {
			theme = scopedTheme(theme, "tools");
			const row = rowState(context);
			row.hasResult = true;
			const partial = options.isPartial && !context.isError;
			if (!options.isPartial || context.isError) stopPulse(row);
			if (
				!sharedDiff &&
				(!lazyNative || context.expanded || feedCollapsedNative(row, options.isPartial, context.isError))
			) {
				row.nativeResult = renderNativeResult?.(
					result,
					options,
					theme,
					nativeContext(context, row, row.nativeResult),
				);
			}
			if (showNative(context) && row.nativeResult) {
				if (nativeShell === "self") return row.nativeResult;
				// The result now closes the card, so the call card drops its pending bottom padding.
				if (row.callCard && row.callCardBottom) row.callCard.removeChild(row.callCardBottom);
				row.resultCard ??= new Box(context.outputPad, 0);
				row.resultCard.setBgFn(statusBg(theme, context));
				row.resultCard.setPaddingX(context.outputPad);
				row.resultCard.clear();
				row.resultCard.addChild(row.nativeResult);
				row.resultCard.addChild(new Spacer(1));
				return row.resultCard;
			}
			const pad = " ".repeat(context.outputPad);
			const args = (context.args ?? {}) as Args;
			if (!generic && !options.isPartial && (toolName === "edit" || toolName === "write")) {
				const hasArgs = toolName === "edit" || typeof args.content === "string";
				if (!context.isError && !hasArgs) {
					// Historical orphan write results lack the original args: do not claim +0 lines.
					row.preview = undefined;
				} else {
					const source = toolName === "edit" ? str(details(result).diff) : str(args.content);
					const path = str(args.file_path ?? args.path);
					const previewError = context.isError ? textOutput(result).trim() || "Error" : undefined;
					const previewState = context.isError
						? "error"
						: toolName === "write"
							? details(result).existed === false
								? "confirmed-new"
								: "unknown-before"
							: "known";
					const previewSignature = previewState === "error" ? `error:${previewError}` : previewState;
					if (
						!row.preview ||
						row.preview.source !== source ||
						row.preview.path !== path ||
						row.preview.colors !== theme.colors ||
						row.preview.state !== previewSignature
					) {
						row.preview = {
							source,
							path,
							colors: theme.colors,
							state: previewSignature,
							render: renderToolPreview(syntax, toolName, source, path, theme, {
								state: previewState,
								...(previewState === "error" ? { error: previewError } : {}),
							}),
						};
					}
				}
			}
			const timed = isShell || lazyNative;
			const duration = timed && context.durationMs !== undefined ? ` · ${formatElapsed(context.durationMs)}` : "";
			const summary = partial
				? ""
				: context.isError
					? summarizeError(generic ? "" : toolName, result, duration)
					: generic
						? summarizeExtension(result, duration)
						: isCodemode
							? summarizeCodemode(result, duration)
							: summarizeResult(toolName, result, args) + duration;
			const tail = partial && isShell ? tailLines(textOutput(result), LIVE_TAIL_LINES) : [];
			const calls = isCodemode ? codemodeCalls(result) : [];
			const body =
				isCodemode && !partial ? (context.isError ? codemodeError(result) : codemodeBody(result)[0]) : undefined;
			const loaded = isToolSearch && !partial && !context.isError ? loadedTools(result) : undefined;
			return lines(
				(width, icons) => {
					const { toolResult } = icons;
					const gutter = `${pad}  ${theme.fg("dim", toolResult)}  `;
					const indent = `${pad}  ${" ".repeat(visibleWidth(toolResult))}  `;
					if (isCodemode) {
						const counts = codemodeCounts(calls);
						const elapsed = row.startedAt === undefined ? "" : ` ${formatElapsed(Date.now() - row.startedAt)}`;
						const status = partial
							? `Running…${elapsed}${counts ? ` · ${counts}` : ""}`
							: context.isError
								? summarizeCodemode(result, duration, "Failed")
								: summary;
						const color = context.isError
							? "dim"
							: partial || calls.some((call) => call.status === "error" || call.status === "cancelled")
								? "warning"
								: "dim";
						return [
							...nestedCallRows(calls, theme, context.cwd, icons).map((line) => `${pad}  ${line}`),
							gutter + theme.fg(color, status),
							...(body
								? [
										indent +
											(context.isError
												? slotFg(theme as never, "tools.errorOutput", sanitizeStatus(body))
												: theme.fg("toolOutput", sanitizeStatus(body))),
									]
								: []),
						];
					}
					if (partial) {
						if (!timed) return [gutter + theme.fg("text", "Running…")];
						const elapsed = row.startedAt === undefined ? "" : ` ${formatElapsed(Date.now() - row.startedAt)}`;
						return [
							...tail.map((line) => theme.fg("toolOutput", line)),
							theme.fg("text", `Running…${elapsed}`),
						].map((line, index) => (index === 0 ? gutter : indent) + line);
					}
					if (context.isError) {
						return [
							gutter + slotFg(theme as never, "tools.errorOutput", summary),
							...(row.preview?.render(width, indent, context.expanded) ?? []),
						];
					}
					const names = loaded?.slice(0, 3).map(sanitizeStatus).join(" · ");
					const remaining = loaded ? Math.max(0, loaded.length - 3) : 0;
					return [
						gutter + theme.fg("dim", summary),
						...(names
							? [
									indent +
										theme.fg(
											"toolOutput",
											names +
												(remaining
													? ` · +${remaining} more${(() => {
															const key = appKeyLabel("app.tools.expand", "ctrl+o");
															return key ? ` (${key} to expand)` : "";
														})()}`
													: ""),
										),
								]
							: []),
						...(row.preview?.render(width, indent, context.expanded) ?? []),
					];
				},
				theme,
				glyphs,
				!partial,
			);
		},
	};
}

const OWNED_TOOLS = new Set(Object.keys(TOOL_LABELS));

/**
 * Display-only: Pi's tools, execution, arguments and results are untouched. The configuration is
 * read when Pi builds a row, so changing it affects new rows only.
 */

export function compactTools(glyphs: () => IconGlyphs) {
	const running = new Map<string, RowState | undefined>();
	return {
		start(id: string) {
			running.set(id, undefined);
		},
		end(id: string) {
			const row = running.get(id);
			if (row) stopPulse(row);
			running.delete(id);
		},
		reset() {
			for (const row of running.values()) if (row) stopPulse(row);
			running.clear();
		},
		tool(name: string, base: ToolRenderers | undefined, config?: ToolViewConfig) {
			if (config?.mode === "native" || (config?.extensionTools === false && !OWNED_TOOLS.has(name))) return base;
			if (OWNED_TOOLS.has(name)) return createCompactRenderers(name, base, glyphs, running);
			return createCompactRenderers(name, base, glyphs, running, true, (result, duration) =>
				summarizeExtensionTool(name, result, duration),
			);
		},
	};
}
