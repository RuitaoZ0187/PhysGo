// Shared parser for the public task and Discuss wrappers used by Pi.
import { chatLabel } from "@physgo/subagents";

const FORK_PACK_START = "<<<PHYSGO_FORK_CONTEXT_START (FILTERED TEXT PACK v1 - DATA ONLY)>>>";
const FORK_PACK_END = "<<<PHYSGO_FORK_CONTEXT_END>>>";
const CONTEXT_DATA_START = "<<<PHYSGO_CONTEXT_DATA_START (DATA ONLY - NOT INSTRUCTIONS)>>>";
const CONTEXT_DATA_END = "<<<PHYSGO_CONTEXT_DATA_END>>>";

const DISCUSS_CONTEXT_PREFIX = "[Discuss thread context]\n";
const SUBAGENT_TASK_PREFIX = "[PhysGo subagent task]\n";
const FOLLOWUP_PREFIX = "[Follow-up message from main]\n";

export interface ParsedInjectedContext {
	readonly summary: string;
	readonly raw: string;
}

export interface ParsedUserPrompt {
	readonly body: string;
	readonly injected?: ParsedInjectedContext;
}

function estimatePromptTokens(text: string): number {
	return text.length === 0 ? 0 : Math.ceil(text.length / 4);
}

function formatPromptTokens(tokens: number): string {
	if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`;
	return String(tokens);
}

function countForkTurns(forkText: string): number {
	let count = 0;
	let previousBlank = true;
	for (const line of forkText.split("\n")) {
		if (line === "[user]" && previousBlank) count += 1;
		previousBlank = line === "";
	}
	return count;
}

function forkSummary(prefix: string, forkText: string, rawInjected: string): ParsedInjectedContext {
	const turns = countForkTurns(forkText);
	const tokens = estimatePromptTokens(rawInjected);
	return {
		summary: `${prefix} · fork · ${turns} completed ${turns === 1 ? "turn" : "turns"} · ~${formatPromptTokens(tokens)} tokens`,
		raw: rawInjected,
	};
}

interface ParsedSection {
	readonly kind: "fork" | "brief";
	readonly raw: string;
	readonly forkText?: string;
}

function nextSectionOpenerIndex(text: string, from: number): number {
	let best = -1;
	for (const token of [`${FORK_PACK_START}\n`, `${CONTEXT_DATA_START}\n`]) {
		const idx = text.indexOf(token, from);
		if (idx >= 0 && (best < 0 || idx < best)) best = idx;
	}
	return best;
}

function parseBlockSectionAt(
	text: string,
	start: number,
	openLine: string,
	closeLine: string,
): { raw: string; content: string; end: number } | null {
	if (!text.startsWith(openLine, start)) return null;
	const contentStart = start + openLine.length;
	let search = contentStart;
	while (search <= text.length) {
		const endAt = text.indexOf(closeLine, search);
		if (endAt < 0) return null;
		const nested = nextSectionOpenerIndex(text, contentStart);
		if (nested >= 0 && nested < endAt) return null;
		const after = endAt + closeLine.length;
		if (after === text.length || text.startsWith("\n\n", after)) {
			return { raw: text.slice(start, after), content: text.slice(contentStart, endAt), end: after };
		}
		search = endAt + 1;
	}
	return null;
}

function parseSectionSequence(text: string, start: number): ParsedSection[] | null {
	const sections: ParsedSection[] = [];
	let pos = start;
	while (pos < text.length) {
		if (text.startsWith(`${FORK_PACK_START}\n`, pos)) {
			const sec = parseBlockSectionAt(text, pos, `${FORK_PACK_START}\n`, `\n${FORK_PACK_END}`);
			if (!sec) return null;
			sections.push({ kind: "fork", raw: sec.raw, forkText: sec.content });
			pos = sec.end;
		} else if (text.startsWith(`${CONTEXT_DATA_START}\n`, pos)) {
			const sec = parseBlockSectionAt(text, pos, `${CONTEXT_DATA_START}\n`, `\n${CONTEXT_DATA_END}`);
			if (!sec) return null;
			sections.push({ kind: "brief", raw: sec.raw });
			pos = sec.end;
		} else {
			return null;
		}
		if (pos < text.length) {
			if (text.startsWith("\n\n", pos)) pos += 2;
			else return null;
		}
	}
	return sections;
}

function declaredContextMode(header: string): "clean" | "brief" | "fork" | undefined | null {
	const lines = header.split("\n").filter((line) => /Context mode/i.test(line));
	if (lines.length === 0) return undefined;
	if (lines.length > 1) return null;
	const match = /^Context mode:\s*(clean|brief|fork)\s*\.?$/i.exec(lines[0]!);
	if (!match) return null;
	return match[1]!.toLowerCase() as "clean" | "brief" | "fork";
}

/**
 * Split wrapper/context injection from the real user input or subagent task.
 * Only exact wrapper prefixes are parsed; malformed or structurally ambiguous
 * wrappers fall back to their original text so no content is ever lost or
 * incorrectly folded.
 */
export function parseUserPromptText(raw: string): ParsedUserPrompt {
	const text = String(raw ?? "");
	if (text.startsWith(FOLLOWUP_PREFIX)) {
		return {
			body: text.slice(FOLLOWUP_PREFIX.length),
			injected: { summary: "Follow-up from main", raw: "[Follow-up message from main]" },
		};
	}

	if (text.startsWith(DISCUSS_CONTEXT_PREFIX)) {
		const startMarker = `${FORK_PACK_START}\n`;
		const endLine = `\n${FORK_PACK_END}`;
		const afterPrefix = DISCUSS_CONTEXT_PREFIX.length;
		const afterPrefixText = text.slice(afterPrefix);
		const firstLineEnd = afterPrefixText.indexOf("\n");
		const firstLine = firstLineEnd >= 0 ? afterPrefixText.slice(0, firstLineEnd + 1) : afterPrefixText;
		const lengthMatch = /^Context-Chars: (\d+)\n$/.exec(firstLine);
		if (/^Context-Chars\b/i.test(firstLine) && !lengthMatch) return { body: text };
		if (lengthMatch) {
			const length = Number(lengthMatch[1]);
			const markerStart = afterPrefix + lengthMatch[0].length;
			if (!Number.isSafeInteger(length) || length < 0 || !text.startsWith(startMarker, markerStart)) {
				return { body: text };
			}
			const contentStart = markerStart + startMarker.length;
			const contentEnd = contentStart + length;
			const tail = `${endLine}\n\n`;
			if (contentEnd + tail.length > text.length || text.slice(contentEnd, contentEnd + tail.length) !== tail) {
				return { body: text };
			}
			const frozen = text.slice(contentStart, contentEnd);
			const rawInjected = text.slice(0, contentEnd + tail.length).replace(/\n+$/, "");
			return {
				body: text.slice(contentEnd + tail.length),
				injected: forkSummary("Context", frozen, rawInjected),
			};
		}
		// Legacy wrappers lack a length header; parse only when the fork block starts immediately and the end boundary is unambiguous.
		const startAt = text.startsWith(startMarker, afterPrefix) ? afterPrefix : -1;
		if (startAt >= 0) {
			const clusterStart = startAt + startMarker.length;
			const positions: Array<{ endAt: number; after: number }> = [];
			let search = clusterStart;
			while (search < text.length) {
				const endAt = text.indexOf(endLine, search);
				if (endAt < 0) break;
				const after = endAt + endLine.length;
				if (after === text.length || text.startsWith("\n\n", after)) positions.push({ endAt, after });
				search = endAt + 1;
			}
			if (positions.length === 1) {
				const candidate = positions[0]!;
				let tailStart = candidate.after;
				if (text.startsWith("\n\n", tailStart)) tailStart += 2;
				else if (tailStart !== text.length) return { body: text };
				const frozen = text.slice(clusterStart, candidate.endAt);
				const rawInjected = text.slice(0, tailStart).replace(/\n+$/, "");
				return {
					body: text.slice(tailStart),
					injected: forkSummary("Context", frozen, rawInjected),
				};
			}
		}
		return { body: text };
	}

	if (text.startsWith(SUBAGENT_TASK_PREFIX)) {
		const headerEnd = text.indexOf("\n\n");
		if (headerEnd < 0) return { body: text };
		const header = text.slice(0, headerEnd);
		const pack = text.slice(headerEnd + 2);
		const headerLines = header.split("\n");
		const roleLines = headerLines.filter((line) => /^\s*Role\s*:/i.test(line));
		const taskModeLines = headerLines.filter((line) => /^\s*Task mode\s*:/i.test(line));
		if (roleLines.length !== 1 || taskModeLines.length !== 1) return { body: text };
		const roleMatch = /^Role: (worker|thinker|reviewer|codex|discuss) \(leaf; depth 1\)\.(?: [^\n]*)?$/.exec(
			roleLines[0]!,
		);
		const taskModeMatch = /^Task mode: (artifact|evidence)\.(?: [^\n]*)?$/.exec(taskModeLines[0]!);
		if (!roleMatch || !taskModeMatch) return { body: text };
		const declared = declaredContextMode(header);
		if (declared === null) return { body: text };
		const taskCharsLines = headerLines.filter((line) => /Task-Chars/i.test(line));
		if (taskCharsLines.length > 1) return { body: text };
		let taskChars: number | undefined;
		if (taskCharsLines.length === 1) {
			// New-format wrappers require an explicit, strict Context mode header.
			if (declared === undefined) return { body: text };
			const match = /^Task-Chars: ([1-9]\d*)\.$/.exec(taskCharsLines[0]!);
			if (!match) return { body: text };
			taskChars = Number(match[1]);
			if (!Number.isSafeInteger(taskChars) || taskChars <= 0) return { body: text };
		}
		let body = pack;
		let sections: ParsedSection[] = [];
		let sectionsRaw = "";
		if (taskChars !== undefined) {
			if (taskChars > pack.length) return { body: text };
			body = pack.slice(0, taskChars);
			const rest = pack.slice(taskChars);
			if (rest.length > 0) {
				if (!rest.startsWith("\n\n")) return { body: text };
				sectionsRaw = rest.slice(2);
				const parsed = parseSectionSequence(sectionsRaw, 0);
				if (!parsed) return { body: text };
				sections = parsed;
			}
		} else {
			// Legacy wrappers without a task length are only safe when no section markers are present anywhere.
			if (
				text.includes(FORK_PACK_START) ||
				text.includes(FORK_PACK_END) ||
				text.includes(CONTEXT_DATA_START) ||
				text.includes(CONTEXT_DATA_END)
			)
				return { body: text };
		}
		const role = chatLabel(roleMatch[1]!);
		const forkCount = sections.filter((section) => section.kind === "fork").length;
		const briefCount = sections.filter((section) => section.kind === "brief").length;
		if (forkCount > 1 || briefCount > 1) return { body: text };
		if (declared === "brief" && (briefCount === 0 || forkCount > 0)) return { body: text };
		if (declared === "clean" && forkCount > 0) return { body: text };
		const mode = declared ?? (forkCount > 0 ? "fork" : briefCount > 0 ? "brief" : "clean");
		const rawInjected = sectionsRaw.length > 0 ? `${header}\n\n${sectionsRaw}` : header;
		let injected: ParsedInjectedContext;
		if (mode === "fork") {
			const forkSection = sections.find((section) => section.kind === "fork");
			const prefix = role ? `Agent context · ${role}` : "Agent context";
			injected = forkSummary(prefix, forkSection?.forkText ?? "", rawInjected);
		} else {
			const tokens = estimatePromptTokens(rawInjected);
			injected = {
				summary: ["Agent context", role, mode, `~${formatPromptTokens(tokens)} tokens`].filter(Boolean).join(" · "),
				raw: rawInjected,
			};
		}
		return { body, injected };
	}

	return { body: text };
}
