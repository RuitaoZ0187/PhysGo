/**
 * Read-only child session JSONL → transcript view model.
 * No SessionManager loading/writing; malformed trailing lines are ignored.
 *
 * Rendering uses the shared PhysGo transcript renderer so subagent detail and
 * Discuss panels use the same fold/thinking/tool display logic as the main chat.
 */
import { readFileSync, statSync } from "node:fs";
import { scopedTheme, sessionEntryToContextMessages, type Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { themeCacheSignature } from "./theme-cache.ts";
import {
	collectExpandableIds,
	markTranscriptEntriesImmutable,
	parseUserPromptText,
	renderTranscript,
} from "./transcript-render.ts";

export interface TranscriptSnapshot {
	available: boolean;
	sessionFile?: string;
	error?: string;
	mtimeMs?: number;
	size?: number;
	entries: any[];
	/** All fold/thinking/tool/context toggle IDs for Ctrl+O expand-all. */
	expandableIds: string[];
	lines: (theme: Theme, width: number, expanded?: Set<string>) => string[];
	render: (theme: Theme, width: number, expanded?: Set<string>) => { lines: string[]; hitMap: Map<number, string> };
}

const MAX_CACHED_SNAPSHOTS = 12;
const MAX_CACHED_RENDERS = 12;

interface TranscriptFileCache {
	mtimeMs: number;
	ctimeMs: number;
	ino: number;
	size: number;
	snapshot: TranscriptSnapshot;
	renders: Array<{
		width: number;
		themeSig: string;
		expandedKey: string;
		result: { lines: string[]; hitMap: Map<number, string> };
	}>;
}

/**
 * Parsed/rendered snapshots survive across frames. Scrolling only changes the
 * visible slice; without this cache every wheel event re-read and re-parsed the
 * whole child session file and re-rendered the transcript.
 */
const transcriptFileCache = new Map<string, TranscriptFileCache>();

function unavailableSnapshot(sessionFile: string | undefined, error: string): TranscriptSnapshot {
	return {
		available: false,
		sessionFile,
		error,
		entries: [],
		expandableIds: [],
		lines: () => [],
		render: () => ({ lines: [], hitMap: new Map() }),
	};
}

export function readTranscriptSnapshot(sessionFile?: string): TranscriptSnapshot {
	if (!sessionFile) return unavailableSnapshot(undefined, "no session file yet");
	let stat: ReturnType<typeof statSync>;
	try {
		stat = statSync(sessionFile);
	} catch (error) {
		transcriptFileCache.delete(sessionFile);
		return unavailableSnapshot(sessionFile, `session file unavailable: ${String(error)}`);
	}
	const cached = transcriptFileCache.get(sessionFile);
	if (
		cached &&
		cached.mtimeMs === stat.mtimeMs &&
		cached.ctimeMs === stat.ctimeMs &&
		cached.ino === stat.ino &&
		cached.size === stat.size
	) {
		return cached.snapshot;
	}
	let raw: string;
	try {
		raw = readFileSync(sessionFile, "utf8");
	} catch (error) {
		transcriptFileCache.delete(sessionFile);
		return unavailableSnapshot(sessionFile, `cannot read session: ${String(error)}`);
	}
	const entries: any[] = [];
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			entries.push(JSON.parse(line));
		} catch {
			/* tolerate trailing/partial line */
		}
	}
	markTranscriptEntriesImmutable(entries);
	const renders: TranscriptFileCache["renders"] = [];
	const render = (theme: Theme, width: number, expanded: Set<string> = new Set()) => {
		const scoped = scopedTheme(theme, "subagents.transcript");
		const themeSig = themeCacheSignature(scoped);
		const expandedKey = expanded.size === 0 ? "" : [...expanded].sort().join("\u0002");
		const hit = renders.find(
			(item) => item.width === width && item.themeSig === themeSig && item.expandedKey === expandedKey,
		);
		if (hit) return hit.result;
		let result: { lines: string[]; hitMap: Map<number, string> };
		try {
			result = renderTranscript(entries, width, scoped as any, expanded);
		} catch {
			result = renderTranscriptPlain(entries, width, theme, expanded);
		}
		renders.unshift({ width, themeSig, expandedKey, result });
		if (renders.length > MAX_CACHED_RENDERS) renders.length = MAX_CACHED_RENDERS;
		return result;
	};
	const snapshot: TranscriptSnapshot = {
		available: entries.length > 0,
		sessionFile,
		mtimeMs: stat.mtimeMs,
		size: stat.size,
		entries,
		expandableIds: collectExpandableIds(entries),
		render,
		lines: (theme, width, expanded) => render(theme, width, expanded).lines,
	};
	const entry: TranscriptFileCache = {
		mtimeMs: stat.mtimeMs,
		ctimeMs: stat.ctimeMs,
		ino: stat.ino,
		size: stat.size,
		snapshot,
		renders,
	};
	transcriptFileCache.set(sessionFile, entry);
	if (transcriptFileCache.size > MAX_CACHED_SNAPSHOTS) {
		const oldest = transcriptFileCache.keys().next().value;
		if (oldest !== undefined && oldest !== sessionFile) transcriptFileCache.delete(oldest);
	}
	return snapshot;
}

function messageText(message: any): string {
	const content = message?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block: any) => {
			if (block?.type === "text") return block.text ?? "";
			if (block?.type === "toolCall") return `[toolCall ${block.name} ${JSON.stringify(block.arguments ?? {})}]`;
			if (block?.type === "thinking") return "";
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

export function renderTranscriptPlain(
	entries: any[],
	width: number,
	theme: Theme,
	expanded: Set<string> = new Set(),
): { lines: string[]; hitMap: Map<number, string> } {
	theme = scopedTheme(theme, "subagents.transcript");
	const safeWidth = Math.max(10, width);
	const out: string[] = [];
	const hitMap = new Map<number, string>();
	const pushWrapped = (text: string) => {
		const wrapped = wrapTextWithAnsi(String(text ?? ""), Math.max(4, safeWidth - 2));
		for (const line of wrapped.length > 0 ? wrapped : [""]) {
			out.push(truncateToWidth(line, safeWidth, "…"));
		}
	};
	let entryIndex = 0;
	for (const entry of entries) {
		entryIndex += 1;
		if (!entry || entry.type === "session" || entry.type === "model_change" || entry.type === "thinking_level_change")
			continue;
		if (entry.type === "custom" || entry.type === "context_edit") continue;
		if (entry.type === "compaction" || entry.type === "branch_summary") {
			out.push("");
			pushWrapped(
				theme.fg(
					"accent",
					theme.bold(entry.type === "compaction" ? "── compaction summary ──" : "── branch summary ──"),
				),
			);
			pushWrapped(String(entry.summary ?? ""));
			continue;
		}
		let messages: any[] = [];
		try {
			messages = sessionEntryToContextMessages(entry);
		} catch {
			messages = [];
		}
		let messageIndex = 0;
		for (const message of messages) {
			messageIndex += 1;
			if (!message) continue;
			if (message.role === "custom") {
				if (message.display === false) continue;
				out.push("");
				pushWrapped(theme.fg("accent", `── custom:${message.customType ?? "custom"} ──`));
				pushWrapped(messageText(message));
				continue;
			}
			if (message.role === "user") {
				const parsed = parseUserPromptText(messageText(message));
				const nodeId = typeof entry.id === "string" ? entry.id : `plain-${entryIndex}-u${messageIndex}`;
				if (parsed.injected) {
					out.push("");
					const toggleId = `${nodeId}:context`;
					hitMap.set(out.length, toggleId);
					pushWrapped(theme.fg("accent", `● ${parsed.injected.summary}`));
					if (expanded.has(toggleId)) {
						for (const rawLine of parsed.injected.raw.split("\n")) pushWrapped(rawLine);
					}
				}
				if (parsed.body.trim().length > 0) {
					out.push("");
					pushWrapped(parsed.body);
				}
				continue;
			}
			if (message.role === "assistant") {
				out.push("");
				for (const block of message.content ?? []) {
					if (block?.type === "thinking") {
						const txt = String(block.thinking ?? block.text ?? "");
						if (txt) pushWrapped(`[thinking] ${txt}`);
					} else if (block?.type === "text") {
						pushWrapped(String(block.text ?? ""));
					} else if (block?.type === "toolCall") {
						pushWrapped(`→ tool ${block.name} ${JSON.stringify(block.arguments ?? {})}`);
					}
				}
				if (message.stopReason === "aborted" || message.stopReason === "error") {
					out.push(
						theme.fg(
							"error",
							`  [${message.stopReason}${message.errorMessage ? `: ${message.errorMessage}` : ""}]`,
						),
					);
				}
				continue;
			}
			if (message.role === "toolResult") {
				out.push("");
				pushWrapped(`↳ tool result ${message.toolName ?? ""}${message.isError ? " (error)" : ""}`);
				pushWrapped(messageText(message));
			}
		}
	}
	return {
		lines: out.length > 0 ? out : [theme.fg("dim", "No transcript entries yet.")],
		hitMap,
	};
}
