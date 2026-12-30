import { extractReturnEnvelope, returnEnvelopeSummary } from "./return-display.ts";

export { extractReturnEnvelope } from "./return-display.ts";

/** Human-only, bounded tool observations. Never serialize a raw request or result. */
const names = new Set(["ls", "find", "grep", "read", "edit", "write", "bash", "send_message"]);

export interface AgentToolObservation {
	readonly id: number;
	readonly name: string;
	readonly state: "running" | "ok" | "error" | "interrupted";
	readonly durationMs?: number;
	/** Redacted text from the bundled worker, restricted to this live panel. */
	readonly displayOutput?: string;
	readonly previewHidden?: true;
	readonly characters?: number;
	readonly lines?: number;
	readonly items?: readonly string[];
	readonly workingDirectory?: true;
	readonly listingEntries?: number;
}
function publicFile(item: unknown): item is string {
	return (
		typeof item === "string" &&
		/^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,67}\.(?:md|txt|py|ts|js|cpp|c|h|tex|bib|rs|go|toml|csv)$/iu.test(item) &&
		!/(?:key|token|secret|auth|credential|pass(?:word|wd)|private|cookie|config|session|env|account|bearer|[a-z0-9]{24})/i.test(
			item,
		)
	);
}
function count(n: unknown) {
	return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n < 1e9 ? n : undefined;
}
export interface AgentThinkingObservation {
	/** Bounded, redacted provider summary for the live panel only. */
	readonly publicSummary?: string;
	/** Display-only text from the built-in worker. Never persisted or quoted. */
	readonly displayThinking?: string;
	readonly durationMs?: number;
	readonly count: number;
	readonly state: "running" | "ok" | "error";
}
export function agentThinkingObservation(raw: unknown, live = false): AgentThinkingObservation | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
	const data = raw as Record<string, unknown>;
	const blocks = count(data.count);
	const state = data.state;
	if (!blocks || !(state === "running" || state === "ok" || state === "error")) return;
	const summary =
		state === "ok" && typeof data.publicSummary === "string" && data.publicSummary.length <= 1024
			? data.publicSummary.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/gu, " ").trim()
			: "";
	const displayThinking =
		live && state !== "error" && typeof data.displayThinking === "string" && data.displayThinking.length <= 64_000
			? data.displayThinking.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}]/gu, " ").trimEnd()
			: "";
	const durationMs = count(data.durationMs);
	return {
		count: blocks,
		state,
		...(summary ? { publicSummary: summary } : {}),
		...(durationMs !== undefined ? { durationMs } : {}),
		...(displayThinking.trim() ? { displayThinking } : {}),
	};
}

export function agentToolObservation(raw: unknown, live = false): AgentToolObservation | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
	const {
		id,
		name,
		state,
		durationMs,
		characters,
		lines,
		items,
		workingDirectory,
		listingEntries,
		displayOutput,
		previewHidden,
	} = raw as Record<string, unknown>;
	const number = count(id);
	if (
		!number ||
		typeof name !== "string" ||
		!names.has(name) ||
		!(state === "running" || state === "ok" || state === "error")
	)
		return;
	const output =
		live &&
		state !== "running" &&
		name !== "send_message" &&
		typeof displayOutput === "string" &&
		displayOutput.length <= 16000
			? displayOutput.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Cf}]/gu, " ").trimEnd()
			: "";
	const base = {
		...(output.trim()
			? { displayOutput: output }
			: live && previewHidden === true
				? { previewHidden: true as const }
				: {}),
		id: number,
		name,
		state,
		durationMs: count(durationMs),
		...(name === "ls" && workingDirectory === true ? { workingDirectory: true as const } : {}),
	} as const;
	if (state !== "ok") return base;
	const entries = name === "ls" ? count(listingEntries) : undefined;
	return {
		...base,
		...(entries !== undefined && entries <= 200 ? { listingEntries: entries } : {}),
		characters: count(characters),
		lines: count(lines),
		items:
			(name === "find" || name === "ls") && Array.isArray(items)
				? items
						.slice(0, 12)
						.filter(
							(item) => publicFile(item) || (name === "ls" && workingDirectory === true && item === "PhysGo/"),
						)
				: undefined,
	};
}

function displayFields(envelope: Record<string, unknown>) {
	// Keep deeply nested untrusted JSON from overflowing the stack or producing quadratic indentation.
	const depth = new WeakMap<object, number>();
	return JSON.stringify(
		envelope,
		function (this: object, _key: string, value: unknown) {
			if (value && typeof value === "object") {
				const n = (depth.get(this) ?? 0) + 1;
				if (n > 12) return "…";
				depth.set(value, n);
			}
			return value;
		},
		2,
	).slice(0, DISCUSSION_DISPLAY_LIMIT);
}
// Leave room for the alias and status in a bounded 128k activity history.
export const DISCUSSION_DISPLAY_LIMIT = 127_000;
type ProcessOutcome = "answered" | "interrupted" | "empty";
type ProcessCard = Readonly<{ id: number; open: boolean; outcome?: ProcessOutcome }>;
export interface ActivityLine {
	readonly streaming?: true;
	/** Redacted, display-only text. Never indexed, injected or saved as a message. */
	readonly displayText?: string;
	readonly progressCard?: { readonly process: ProcessCard; readonly text: string };
	/** Initial agent or Discuss dispatch only. Reuse the filtered dispatch text in memory, never checkpoint it. */
	readonly forkCard?: Readonly<{ id: number; open: boolean; pack: string }>;
	readonly returnCard?: { id: number; prose: string; detail: string; failed: boolean; fields: string; open: boolean };
	readonly text: string;
	readonly toolId?: number;
	readonly thinkingCard?: AgentThinkingObservation & {
		readonly open?: boolean;
		readonly process: ProcessCard;
	};
	readonly toolCard?: Readonly<{
		name: string;
		state: AgentToolObservation["state"];
		durationMs?: number;
		characters?: number;
		lines?: number;
		workingDirectory?: true;
		listingEntries?: number;
		displayOutput?: string;
		previewHidden?: true;
		process: ProcessCard;
		open: boolean;
	}>;
	/** Assigned by the parent at submission or delivery. Never inferred from worker text. */
	readonly speaker?: "user" | "assistant";
	readonly timestamp?: number;
}
// Positive tool ids are bounded below 1e9; return and fork cards use negative ids. Keep process
// folds in the same per-thread set for mouse toggles and Ctrl+O in both panes.
const processId = (tool: number) => 1_000_000_000 + tool;
// Thinking rows and their group keys use separate ranges above tool/process ids.
type ActivityEntry =
	| ActivityLine
	| AgentToolObservation
	| { id: number; thinking: AgentThinkingObservation }
	| { id: number; progress: string };
export interface MessagePage {
	readonly digest?: string;
	load(): { rows: readonly ActivityLine[]; earlier?: MessagePage } | undefined;
}
export class AgentActivity {
	private readonly chat: boolean;
	constructor(chat = false) {
		this.chat = chat;
	}
	earlier?: MessagePage;
	private omittedMessages = 0;
	private processSize = 0;
	private messages = 0;
	private nextThinkingId = 2_000_000_000;
	// A steered Chat turn can have several groups split by user messages.
	// Bind the final status once, without writing live presentation state to the journal.
	private readonly outcomes = new WeakMap<object, ProcessOutcome | undefined>();
	private cachedRows?: readonly ActivityLine[];
	private entries: ActivityEntry[] = [];
	private expanded = new Set<number>();
	omitted = 0;
	// Keep output separate from receipts. It must never enter checkpoint(), activity()
	// or the parent's model input, nor evict the user's earlier messages.
	private readonly outputs = new Map<number, string>();
	private keepOutput(key: number, output: string) {
		this.outputs.set(key, output);
		let remaining = 128_000;
		for (const [id, text] of Array.from(this.outputs).reverse()) {
			remaining -= text.length;
			if (remaining < 0) this.outputs.delete(id);
		}
	}
	private nextCardId = -1;
	private size = 0;
	private weight(item: ActivityEntry) {
		if ("progress" in item) return item.progress.length;
		return "text" in item ? (item.displayText ?? item.text).length : 1024;
	}
	checkpoint() {
		return this.entries
			.filter((item) => !("progress" in item))
			.map((e) => {
				if ("thinking" in e) return { thinking: { count: e.thinking.count, state: e.thinking.state } };
				return "text" in e ? { text: e.text, speaker: e.speaker, timestamp: e.timestamp } : e;
			});
	}
	private liveText?: string;
	progress(text: string, streaming = false) {
		const visible = text
			.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Cf}]/gu, " ")
			.trim()
			.slice(0, 16000);
		if (!visible) return;
		if (streaming && this.liveText === visible) return;
		this.liveText = streaming ? visible : undefined;
		if (streaming) {
			// No committed line changed. Keep its identity for the pane's layout cache.
			if (this.cachedRows) {
				const rows = this.cachedRows.slice();
				if (rows.at(-1)?.streaming) rows.pop();
				rows.push(Object.freeze({ text: "", displayText: visible, streaming: true }));
				this.cachedRows = Object.freeze(rows);
			}
			return;
		}
		this.cachedRows = undefined;
		this.entries.push({ id: this.nextThinkingId++, progress: visible });
		this.account();
	}
	push(
		value: string | AgentToolObservation | AgentThinkingObservation,
		speaker?: ActivityLine["speaker"],
		timestamp = Date.now(),
		forkPack?: string,
		displayText?: string,
	) {
		this.cachedRows = undefined;
		let entry: ActivityEntry;
		if (typeof value === "string") {
			entry = {
				text: value,
				...(displayText && speaker === "assistant" ? { displayText } : {}),
				...(speaker ? { speaker, timestamp } : {}),
				...(speaker === "user" && forkPack
					? { forkCard: { id: this.nextCardId--, open: false, pack: forkPack } }
					: {}),
			};
		} else if ("count" in value) {
			const observation = agentThinkingObservation(value, true);
			if (!observation) return;
			const { displayThinking, ...thinking } = observation;
			const pending = this.entries.findLast((t) => "thinking" in t && t.thinking.state === "running");
			const id = pending && "thinking" in pending ? pending.id : this.nextThinkingId++;
			if (displayThinking) this.keepOutput(id, displayThinking);
			else if (thinking.state !== "running") this.outputs.delete(id);
			if (pending && "thinking" in pending) {
				pending.thinking = thinking;
				return;
			}
			entry = { id, thinking };
		} else {
			const { displayOutput, ...receipt } = value;
			entry = receipt;
			const i = this.entries.findIndex((t) => "id" in t && t.id === value.id);
			if (i >= 0) {
				const prior = this.entries[i] as AgentToolObservation;
				if (prior.name !== entry.name || prior.state !== "running") return;
				this.entries[i] = entry;
			}
			if (displayOutput) this.keepOutput(value.id, displayOutput);
			if (i >= 0) return;
		}
		if ("text" in entry && speaker === "assistant") {
			this.liveText = undefined;
			const { envelope, prose } = extractReturnEnvelope(
				entry.displayText ??
					entry.text.replace(/^(?:idle|failed|(?:worker|reviewer|thinker|codex|discuss)-[0-9]+) · /, ""),
			);
			if (envelope) {
				const { detail, failed } = returnEnvelopeSummary(envelope);
				this.entries.push({
					...entry,
					returnCard: {
						id: this.nextCardId--,
						prose: prose || (typeof envelope.summary === "string" ? envelope.summary.trim() : ""),
						detail,
						failed: failed || entry.text.startsWith("failed · "),
						fields: displayFields(envelope),
						open: false,
					},
				});
			} else this.entries.push(entry);
		} else this.entries.push(entry);
		this.account();
	}
	private account() {
		const item = this.entries.at(-1)!;
		if ("text" in item) {
			this.size += this.weight(item);
			this.messages++;
		} else this.processSize += this.weight(item);
		// Keep live receipts and partial output bounded independently from the dialogue.
		while (this.processSize > 128000 || this.entries.length - this.messages > 128 || this.entries.length > 256) {
			const index = this.entries.findIndex((e) => "id" in e);
			if (index < 0) break;
			this.discard(index);
		}
		const limit = this.chat ? 128 : 256;
		if (this.size <= 128000 && this.messages <= limit) return;
		// Move a prefix into a lazy text-only page. Retain at least the newest message.
		const rows: ActivityLine[] = [];
		const keep = this.chat ? Math.max(64000, this.weight(item)) : 128000;
		const countLimit = this.chat ? 64 : limit;
		while (this.messages > 1 && (this.size > keep || this.messages > countLimit)) {
			const old = this.entries[0]!;
			// Keep the current question next to its answer whenever they fit.
			if (
				rows.length &&
				this.messages <= countLimit &&
				this.size <= 128000 &&
				"text" in old &&
				old.speaker === "user"
			)
				break;
			if ("text" in old) {
				if (this.chat) rows.push({ text: old.text, speaker: old.speaker, timestamp: old.timestamp });
				else this.omittedMessages++;
			}
			this.discard(0);
		}
		if (rows.length) {
			const earlier = this.earlier;
			this.earlier = { load: () => ({ rows, earlier }) };
		}
	}
	private discard(index: number) {
		const old = this.entries.splice(index, 1)[0]!;
		if ("id" in old) {
			this.processSize -= this.weight(old);
			this.omitted++;
			this.outputs.delete(old.id);
			this.expanded.delete(old.id);
			this.expanded.delete(processId(old.id));
		} else {
			this.size -= this.weight(old);
			this.messages--;
			if (old.returnCard) this.expanded.delete(old.returnCard.id);
			if (old.forkCard) this.expanded.delete(old.forkCard.id);
		}
	}
	finish(outcome?: ProcessOutcome) {
		this.liveText = undefined;
		this.cachedRows = undefined;
		this.entries = this.entries.map((item) => {
			if ("text" in item || this.outcomes.has(item)) return item;
			if ("thinking" in item && item.thinking.state === "running") {
				this.outputs.delete(item.id);
				item = { id: item.id, thinking: { count: item.thinking.count, state: "error" } };
			} else if ("state" in item && item.state === "running") item = { ...item, state: "interrupted" };
			this.outcomes.set(item, outcome);
			return item;
		});
	}
	toggle(id?: number) {
		this.cachedRows = undefined;
		const keys = this.entries
			.flatMap((t, index) => {
				const key = "id" in t ? t.id : (t.returnCard?.id ?? t.forkCard?.id);
				if (key === undefined) return [];
				const previous = this.entries[index - 1];
				const keys =
					"progress" in t || ("thinking" in t && !t.thinking.publicSummary && !this.outputs.has(t.id))
						? []
						: [key];
				if ("id" in t && (!previous || !("id" in previous))) keys.push(processId(t.id));
				return keys;
			})
			.filter((key) => id === undefined || id === key);
		const collapse = keys.every((key) => this.expanded.has(key));
		for (const key of keys)
			if (collapse) this.expanded.delete(key);
			else this.expanded.add(key);
	}
	rows(): readonly ActivityLine[] {
		if (this.cachedRows) return this.cachedRows;
		const rows: ActivityLine[] = [];
		if (this.omittedMessages || this.omitted) {
			const summary = [];
			if (this.omittedMessages) summary.push(this.omittedMessages + " earlier messages omitted");
			if (this.omitted) summary.push(this.omitted + " earlier process events omitted");
			rows.push({ text: "… " + summary.join(" · ") });
		}
		let group: ProcessCard | undefined;
		for (const item of this.entries) {
			if ("text" in item) {
				group = undefined;
				if (item.returnCard)
					rows.push({
						...item,
						returnCard: Object.freeze({ ...item.returnCard, open: this.expanded.has(item.returnCard.id) }),
					});
				else if (item.forkCard)
					rows.push({
						...item,
						forkCard: Object.freeze({ ...item.forkCard, open: this.expanded.has(item.forkCard.id) }),
					});
				else rows.push(item);
				continue;
			}
			group ??= Object.freeze({
				id: processId(item.id),
				open: this.expanded.has(processId(item.id)),
				outcome: this.outcomes.get(item),
			});
			if ("progress" in item) {
				rows.push({
					toolId: item.id,
					text: "Assistant update",
					progressCard: Object.freeze({ process: group, text: item.progress }),
				});
				continue;
			}
			if ("thinking" in item) {
				const { count, state } = item.thinking;
				const displayThinking = this.outputs.get(item.id);
				rows.push({
					toolId: item.id,
					text: `Thinking · ${count} · ${state}`,
					thinkingCard: Object.freeze({
						...item.thinking,
						process: group,
						...(displayThinking ? { displayThinking } : {}),
						...(displayThinking || item.thinking.publicSummary ? { open: this.expanded.has(item.id) } : {}),
					}),
				});
				continue;
			}
			const { id, name, state, durationMs, characters, lines, items, workingDirectory, listingEntries } = item;
			const open = this.expanded.has(id);
			const displayOutput = this.outputs.get(id);
			const elapsed = durationMs === undefined ? "" : ` · ${durationMs} ms`;
			rows.push({
				toolCard: Object.freeze({
					name,
					state,
					durationMs,
					characters,
					lines,
					workingDirectory,
					listingEntries,
					...(displayOutput ? { displayOutput } : item.previewHidden ? { previewHidden: true as const } : {}),
					process: group,
					open,
				}),
				toolId: id,
				text: `${open ? "▾ " : "▸ "}#${id} ${name} · ${state}${elapsed}`,
			});
			if (open && !displayOutput) {
				if (listingEntries === 0) rows.push({ toolId: id, text: "  (empty directory)" });
				else if (characters !== undefined)
					rows.push({ toolId: id, text: `  ${characters} chars · ${lines ?? "?"} lines` });
				for (const item of items ?? []) rows.push({ toolId: id, text: `  ${item}` });
				if (state === "error") rows.push({ toolId: id, text: "  Failed · raw error hidden" });
				else if (state !== "running" && characters === undefined && listingEntries !== 0 && !items?.length)
					rows.push({ toolId: id, text: "  No public output" });
			}
		}
		if (this.liveText) rows.push({ text: "", displayText: this.liveText, streaming: true });
		this.cachedRows = Object.freeze(rows.map((row) => Object.freeze(row)));
		return this.cachedRows;
	}
}

const CATEGORY_LABELS = new Map(
	Object.entries({
		"system-prompt": "System Prompt",
		"context-files": "Instruction Files",
		skills: "Skills",
		"built-in-tools": "Built-in Tools",
		"custom-tools": "Custom Tools",
		"mcp-tools": "MCP Tools",
		"user-messages": "User Messages",
		"assistant-messages": "Assistant Messages",
		"assistant-thinking": "Assistant Thinking",
		"tool-calls": "Tool Calls",
		"tool-output": "Tool Output",
		extensions: "Extensions",
		"compacted-data": "Compacted Data",
	}),
);
/** Send only fixed category names and numeric totals across the worker boundary. */
export function agentCategories(raw: unknown) {
	if (!Array.isArray(raw)) return [];
	return raw.slice(0, 24).flatMap((row) => {
		const label = CATEGORY_LABELS.get(row?.id);
		const tokens = count(row?.tokens);
		return label && tokens !== undefined
			? [{ id: String(row.id), label, tokens, itemCount: count(row.itemCount) }]
			: [];
	});
}

const ENTRY_LABELS = new Map(
	Object.entries({
		"system-prompt": "System Prompt",
		"user-messages": "User messages",
		"assistant-messages": "Assistant messages",
		"tool-output": "Tool results",
		extensions: "Custom messages",
		"compacted-data": "Compaction / summaries",
	}),
);

/** The transcript view uses one estimate unit per non-empty projected entry.
 * Never accept labels, text, timestamps or private data over the usage port. */
export function childEntryUsage(value: unknown) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return;
	const { tokens, cachePercent, categories } = value as Record<string, unknown>;
	if ((tokens !== null && count(tokens) === undefined) || !Array.isArray(categories)) return;
	const seen = new Set<string>();
	const safe = categories.slice(0, 24).flatMap((raw) => {
		const id = raw?.id;
		const label = ENTRY_LABELS.get(id);
		const itemCount = count(raw?.itemCount);
		if (!label || typeof id !== "string" || !itemCount || seen.has(id)) return [];
		seen.add(id);
		return [{ id, label, tokens: itemCount, itemCount }];
	});
	if (!safe.length) return;
	return {
		tokens: tokens === null ? null : count(tokens)!,
		cachePercent: typeof cachePercent === "number" && cachePercent >= 0 && cachePercent <= 100 ? cachePercent : null,
		categories: safe,
	};
}
