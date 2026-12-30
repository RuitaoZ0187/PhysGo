import { getMarkdownTheme, scopedTheme, type Theme, ThinkingBlockComponent } from "@earendil-works/pi-coding-agent";
import {
	compositeTuiLine,
	getCellDimensions,
	Markdown,
	matchesKey,
	type TuiMouseEvent,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { redactRuntimeErrorText } from "@physgo/runtime";
import {
	type ActivityLine,
	type AgentsPanel,
	chatLabel as chatName,
	DISCUSSION_DISPLAY_LIMIT,
	type MessagePage,
} from "@physgo/subagents";
import { formatCacheContext, renderSplitDivider, type SidebarSectionDefinition } from "@physgo/ui";
import { renderAgentCardLines, renderCardDivider } from "@physgo/ui/agent-overview";
import { parseUserPromptText } from "@physgo/ui/prompt-context";
import { createContextDashboard, DETAILS, formatTokens } from "./context-dashboard.ts";
import type { createDiscussionViewport } from "./discussion-editor.ts";
import { isEditorPaste } from "./image-drafts.ts";
import { mediaRevision } from "./research.ts";

export type OpenChildContext = (alias: string, category?: string) => void;
type ThinkingState = NonNullable<ActivityLine["thinkingCard"]>["state"];
type DisplayLine = ActivityLine & {
	cardLayout?: "title" | "preview" | "body";
	thinking?: ThinkingState;
	processEnd?: boolean;
};
const none: readonly DisplayLine[] = [];
type HistoryRow = { line: string; toolId?: number; user?: boolean; thinking?: ThinkingState; styled?: boolean };

// The TUI invalidates a Markdown component when a visible formula finishes typesetting.
// Keep its owner alive with the wrapped rows, and refresh only the affected width.
class PaneMarkdown extends Markdown {
	layout?: { dirty: boolean };
	override invalidate() {
		super.invalidate();
		if (this.layout) this.layout.dirty = true;
	}
}
type Layout = { rows: HistoryRow[]; wrapped: Map<string, readonly string[] | PaneMarkdown>; dirty: boolean };

const MAX_LAYOUTS = 12;
const MAX_CACHED_ROWS = 32_000;

/** Keep only the current immutable snapshot. Dragging often revisits the same few widths. */
export function createActivityLayout(wrap = wrapTextWithAnsi, theme?: Theme) {
	let prior: readonly DisplayLine[] | undefined;
	let lastAlias: string | undefined;
	let palette: Theme["colors"] | undefined;
	let media = mediaRevision;
	let cell = getCellDimensions();
	let messages: {
		clean: string;
		toolId?: number;
		user: boolean;
		answer: boolean;
		cardLayout?: DisplayLine["cardLayout"];
		thinking?: ThinkingState;
		thinkingCard?: ActivityLine["thinkingCard"];
		processEnd?: boolean;
	}[] = [];
	const layouts = new Map<number, Layout>();
	let cachedRows = 0;
	return (source: readonly DisplayLine[] = none, width: number, alias?: string, dense = false) => {
		const columns = Math.max(1, width);
		const key = dense ? -columns : columns;
		// A stream update replaces the snapshot even if only the final line changed.
		// Carry forward only exact matches at this width, never old hit maps or roles.
		if (theme && (palette !== theme.colors || media !== mediaRevision || cell !== getCellDimensions())) {
			palette = theme.colors;
			media = mediaRevision;
			cell = getCellDimensions();
			layouts.clear();
			cachedRows = 0;
		}
		const priorWraps = lastAlias === alias ? layouts.get(key)?.wrapped : undefined;
		if (prior !== source || lastAlias !== alias) {
			const prefix = `${alias} · `;
			// A streaming tail often arrives with fresh copies of every earlier line.
			// Reuse sanitized text only when every input to its projection still matches.
			const previous = lastAlias === alias ? prior : undefined;
			messages = source.map(({ text, toolId, cardLayout, thinking, thinkingCard, processEnd }, index) => {
				const old = previous?.[index];
				if (
					old &&
					old.text === text &&
					old.toolId === toolId &&
					old.cardLayout === cardLayout &&
					old.thinking === thinking &&
					old.thinkingCard === thinkingCard &&
					old.processEnd === processEnd
				)
					return messages[index]!;
				const user = !!alias && !cardLayout && toolId === undefined && text.startsWith("You · ");
				const answer = !!alias && !cardLayout && toolId === undefined && text.startsWith(prefix);
				const content = user ? text.slice("You · ".length) : answer ? text.slice(prefix.length) : text;
				const clean = redactRuntimeErrorText(
					content,
					thinkingCard || cardLayout === "body"
						? Math.max(1, content.length)
						: answer
							? DISCUSSION_DISPLAY_LIMIT
							: 16100,
				).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Cf}]/gu, " ");
				return { clean, toolId, user, answer, cardLayout, thinking, thinkingCard, processEnd };
			});
			prior = source;
			lastAlias = alias;
			layouts.clear();
			cachedRows = 0;
		}
		const cached = layouts.get(key);
		if (cached) {
			layouts.delete(key);
			if (!cached.dirty) {
				layouts.set(key, cached);
				return cached.rows;
			}
			cachedRows -= cached.rows.length;
		}
		const layout: Layout = { rows: [], wrapped: new Map(), dirty: false };
		const { rows, wrapped } = layout;
		let followsProcess = false;
		for (const { clean, toolId, user, answer, cardLayout, thinking, thinkingCard, processEnd } of messages) {
			if (followsProcess && clean && (dense || (!user && !answer))) rows.push({ line: "" });
			followsProcess = !!processEnd;
			if (thinkingCard && clean && theme) {
				const block = new ThinkingBlockComponent({
					thinking: clean,
					streaming: thinkingCard.state === "running",
					durationMs: thinkingCard.durationMs,
					failed: thinkingCard.state === "error",
					expanded: thinkingCard.open,
					markdownTheme: getMarkdownTheme(),
				});
				for (const [i, line] of block.render(columns + 2).entries()) {
					rows.push({ line, toolId: i === 0 ? toolId : undefined, styled: true });
				}
				continue;
			}
			if (thinking) {
				rows.push({ line: clean, toolId, thinking });
				continue;
			}
			if (cardLayout === "title") {
				// Let the pane clip the heading once, leaving the scrollbar column clear.
				rows.push({ line: clean, toolId });
				continue;
			}
			if (cardLayout === "preview" || cardLayout === "body") {
				// Wrap before limiting the preview. A long first line must not swallow the rest of the receipt.
				const preview = cardLayout === "preview";
				const lines = wrap(preview ? clean.trimStart().split("\n", 4).join("\n") : clean, columns);
				const shown = preview ? lines.slice(0, dense ? 1 : 3) : lines;
				for (const [i, line] of shown.entries()) {
					const more = i === shown.length - 1 && lines.length > shown.length;
					rows.push({
						toolId,
						line: ` ${more ? truncateToWidth(line, Math.max(1, columns - 1), "") + "…" : line}`,
					});
				}
				continue;
			}
			if (!dense && (user || answer) && rows.length) rows.push({ line: "" });
			// Markdown owns the same margins and full-width user background as the main transcript.
			// Only public prose is Markdown. Tool receipts and structured fields remain literal.

			const rich = theme && (user || answer) && columns >= 8;
			const role = !rich ? "t" : user ? "u" : "a";
			const cacheKey = `${role}:${clean}`;
			let block = wrapped.get(cacheKey) ?? priorWraps?.get(cacheKey);
			if (rich && theme) {
				try {
					block ??= new PaneMarkdown(
						answer ? clean.trim() : clean,
						1,
						user && !dense ? 1 : 0,
						getMarkdownTheme(),
						user
							? {
									color: (s) => theme.fg("userMessageText", s),
									bgColor: (s) => theme.bg("userMessageBg", s),
								}
							: undefined,
						user ? { preserveOrderedListMarkers: true, preserveBackslashEscapes: true } : undefined,
					);
					if (block instanceof PaneMarkdown) {
						block.layout = layout;
						const lines = block.render(columns + 2);
						wrapped.set(cacheKey, block);
						for (const line of lines) rows.push({ line, user, styled: true });
						continue;
					}
				} catch {
					// In a headless preview Pi's global theme may be unavailable.
					block = undefined;
				}
			}
			const lines = block && !(block instanceof PaneMarkdown) ? block : wrap(clean, columns);
			wrapped.set(cacheKey, lines);
			if (user && !dense) rows.push({ line: "", user });
			for (const line of lines) rows.push({ line, toolId, user });
			if (user && !dense) rows.push({ line: "", user });
		}
		// A very narrow view may exceed the budget alone. Keep it only while it is current.
		for (const [old, lines] of layouts) {
			if (layouts.size < MAX_LAYOUTS && cachedRows + rows.length <= MAX_CACHED_ROWS) break;
			layouts.delete(old);
			cachedRows -= lines.rows.length;
		}
		layouts.set(key, layout);
		cachedRows += rows.length;
		return rows;
	};
}

function toolSummary(tool: NonNullable<ActivityLine["toolCard"]>) {
	if (tool.state === "running") return "Running";
	if (tool.state === "interrupted") return "Operation aborted";
	if (tool.state === "error") return "Error";
	const count = tool.listingEntries;
	if (count !== undefined) return count === 0 ? "Empty" : count === 1 ? "1 entry" : `${count} entries`;
	if (tool.characters === undefined) return tool.state;
	const lines = tool.lines === 1 ? "1 line" : `${tool.lines ?? "?"} lines`;
	if (tool.name === "read") return lines;
	return `${tool.characters} chars · ${lines}`;
}

/** Shared Pi Process and tool folds, rendered only from restricted parent observations. */
export function createActivityTranscript(theme: Theme, worker = false) {
	const layout = createActivityLayout(wrapTextWithAnsi, theme);
	const streamLayout = createActivityLayout(wrapTextWithAnsi, theme);
	let tail: DisplayLine[] = [];
	let prior: readonly ActivityLine[] | undefined;
	let transcript: DisplayLine[] = [];
	const colors = new Map<number, "success" | "error" | "warning">();
	const toolIds = new Set<number>();
	const labels: Record<string, string> = { ls: "LS", send_message: "Send message" };
	let priorStatus: string | undefined;

	let priorAlias: string | undefined;
	let priorInterrupted: boolean | undefined;
	function rows(
		source: readonly ActivityLine[] | undefined,
		agent: { alias: string; status: string; interrupted?: boolean },
		width: number,
		dense = false,
	) {
		// Render changing prose independently of completed tools and messages. A click,
		// a new event or a different agent still invalidates the committed prefix.
		const last = source?.at(-1);
		const streaming = last?.streaming === true;
		const length = (source?.length ?? 0) - Number(streaming);
		const changed =
			prior !== source &&
			!(
				streaming &&
				prior?.at(-1)?.streaming &&
				prior.length === source?.length &&
				prior.every((line, i) => i === length || line === source[i])
			);
		if (prior !== source || priorAlias !== agent.alias) {
			tail = streaming ? [{ text: `${agent.alias} · ${last.displayText}` }] : [];
		}
		prior = source;
		if (
			changed ||
			priorStatus !== agent.status ||
			priorAlias !== agent.alias ||
			priorInterrupted !== agent.interrupted
		) {
			priorStatus = agent.status;
			priorAlias = agent.alias;
			priorInterrupted = agent.interrupted;
			colors.clear();
			toolIds.clear();
			const entries = streaming ? source!.slice(0, length) : (source ?? []);
			let skip = 0;
			transcript = entries.flatMap((row, index): DisplayLine[] => {
				if (index < skip) return [];
				const group = row.toolCard?.process ?? row.thinkingCard?.process ?? row.progressCard?.process;
				if (group && row.toolId !== undefined) {
					let end = index + 1;
					while (end < entries.length && entries[end]?.toolId !== undefined) end++;
					// Keep the live tail visible until the worker has delivered its final answer.
					const grouped =
						group.outcome ||
						agent.status !== "running" ||
						(end < entries.length && !entries[end]?.streaming && entries[end]?.speaker !== "user");
					skip = end;
					const block = entries.slice(index, end);
					const tools = block.filter((line) => line.toolCard);
					const failed = tools.filter((line) => line.toolCard?.state === "error").length;
					const thinking = block.reduce((n, line) => n + (line.thinkingCard?.count ?? 0), 0);
					const updates = block.filter((line) => line.progressCard).length;
					const out: DisplayLine[] = [];
					if (grouped) {
						// A recovered tool failure is not a failed reply. Later turns must not repaint earlier dots.
						const reply = entries[end];
						const answered = group.outcome
							? group.outcome === "answered"
							: reply?.speaker === "assistant" && !reply.text.startsWith("failed · ");
						const stopped = group.outcome
							? group.outcome === "interrupted"
							: agent.interrupted && end >= entries.length - 1;
						colors.set(group.id, answered && !stopped ? "success" : "error");
						const parts = ["● Process"];
						if (stopped) parts.push("Interrupted");
						if (thinking) parts.push(`thinking ${thinking}`);
						if (tools.length) parts.push(`tools ${tools.length}`);
						if (updates) parts.push(`text ${updates}`);
						if (failed) parts.push(`${failed} failed`);
						const hasSummary = block.some(
							(line) => line.thinkingCard?.displayThinking?.trim() || line.thinkingCard?.publicSummary?.trim(),
						);
						const details = tools.length > 0 || updates > 0 || hasSummary;
						const arrow = details ? (group.open ? " ▾" : " ▸") : "";
						out.push(
							{ text: "" },
							{
								toolId: details ? group.id : undefined,
								thinking: details ? undefined : answered && !stopped ? "ok" : "error",
								text: parts.join(" · ") + arrow,
								processEnd: !group.open,
							},
						);
						if (!group.open) return out;
					}
					for (const line of block) {
						if (line.progressCard) {
							out.push({ text: `${agent.alias} · ${line.progressCard.text}` });
							continue;
						}
						if (line.thinkingCard) {
							const { state, count, displayThinking, publicSummary } = line.thinkingCard;
							const body = displayThinking || publicSummary;
							if (body?.trim()) {
								out.push({ text: "" }, { text: body, thinkingCard: line.thinkingCard, toolId: line.toolId });
								continue;
							}
							// Status-only fallback has no click target.
							if (state !== "running" && grouped && !tools.length && !updates) continue;
							let title = count > 1 ? `● Thinking · ${count}` : "● Thinking";
							if (state === "running") title = `● Thinking · ${count} · running`;
							else if (state === "error") title = "● Thinking · Interrupted";
							out.push({ text: "" }, { text: title, thinking: state });
							continue;
						}
						const tool = line.toolCard;
						if (!tool) {
							out.push(line);
							continue;
						}
						const id = line.toolId!;
						toolIds.add(id);
						const name = labels[tool.name] ?? tool.name.charAt(0).toUpperCase() + tool.name.slice(1);
						colors.set(id, tool.state === "running" ? "warning" : tool.state === "ok" ? "success" : "error");
						const summary =
							tool.name === "read" && tool.open && !tool.displayOutput && tool.characters
								? "Preview unavailable"
								: toolSummary(tool);
						const output = tool.displayOutput;
						const arrow = output ? (tool.open ? " ▾" : " ▸") : "";
						const ms = tool.durationMs;
						const duration = ms === undefined ? "" : ms < 1000 ? ` · ${ms}ms` : ` · ${(ms / 1000).toFixed(1)}s`;
						const title = `● ${name}${tool.workingDirectory ? "(.)" : ""}${arrow}`;
						out.push({ text: "" });
						if (tool.previewHidden) {
							out.push({
								text: `${title} · ${summary}${duration} · Preview hidden`,
								thinking: tool.state === "ok" ? "ok" : "error",
							});
						} else if (output) {
							out.push({ toolId: id, text: `${title} · ${summary}${duration}` });
							if (tool.open) out.push({ text: output, cardLayout: "body" });
							else if (tool.name !== "ls" && tool.name !== "find")
								out.push({ toolId: id, text: output, cardLayout: "preview" });
							else {
								const first = output.trimStart().split("\n", 1)[0]!;
								out.push({ toolId: id, text: " " + truncateToWidth(first, 96, "…"), cardLayout: "title" });
							}
						} else out.push({ toolId: id, text: title }, { toolId: id, text: `└ ${summary}${duration}` });
					}
					if (out.length) out[out.length - 1] = { ...out[out.length - 1]!, processEnd: true };
					return out;
				}

				const message =
					worker && row.speaker === "user"
						? { ...row, text: `You · ${row.text.replace(/^(?:Task|Main) · /, "")}` }
						: row;
				if (row.forkCard) {
					const { id, open, pack } = row.forkCard;
					const { injected } = parseUserPromptText(pack);
					if (injected) {
						colors.set(id, "success");
						return [
							{ toolId: id, text: `● ${injected.summary}`, cardLayout: "title" },
							...(open
								? [
										{
											text: injected.raw.replace(/^\[Discuss thread context\]/, "[Chat thread context]"),
											cardLayout: "body" as const,
										},
									]
								: []),
							message,
						];
					}
				}
				const card = row.returnCard;
				if (card) {
					colors.set(card.id, card.failed ? "error" : "success");
					return [
						...(card.prose ? [{ text: `${agent.alias} · ${card.prose}` }] : []),
						{ text: "" },
						{ toolId: card.id, text: `● Return message(${card.detail})` },
						...(card.open ? [{ text: card.fields, cardLayout: "body" as const }] : []),
					];
				}
				if ((worker || row.displayText) && row.speaker === "assistant")
					return [{ ...row, text: `${agent.alias} · ${row.displayText ?? row.text.replace(/^idle · /, "")}` }];
				return [message];
			});
		}
		const stable = layout(transcript, width, agent.alias, dense);
		if (!streaming) return stable;
		const gap = stable.length && (!dense || transcript.at(-1)?.processEnd);
		return stable.concat(gap ? [{ line: "" }] : [], streamLayout(tail, width, agent.alias, dense));
	}
	function paint({ line, toolId, user, styled, thinking }: HistoryRow, width: number) {
		const fit = (s: string, tail = "…") => truncateToWidth(s, Math.max(1, width), tail);
		if (styled) return fit(line);
		if (thinking) {
			const dot = thinking === "running" ? "warning" : thinking === "error" ? "error" : "success";
			return fit(`${theme.fg(dot, "●")} ${theme.fg(thinking === "running" ? "text" : "dim", line.slice(2))}`);
		}
		if (toolId !== undefined) {
			const color = colors.get(toolId);
			const indent = toolIds.has(toolId) ? " " : "";
			if (color && line.startsWith("●"))
				return fit(
					indent +
						theme.fg(color, "●") +
						theme.fg(color === "error" && !line.startsWith("● Process") ? "error" : "dim", line.slice(1)),
					line.startsWith("● Context · ") ? "" : "…",
				);
			return fit(indent + (line.startsWith("└") ? theme.fg("dim", line) : line));
		}
		if (user && theme.bg) {
			const text = fit(` ${line}`, "");
			return theme.bg(
				"userMessageBg",
				theme.fg("userMessageText", text + " ".repeat(Math.max(0, width - visibleWidth(text)))),
			);
		}
		return fit(` ${line}`);
	}
	return { rows, paint };
}

type ThreadCard = ReturnType<AgentsPanel["discussion"]>["threads"][number];
function card(panel: AgentsPanel, t: ThreadCard, width: number, theme: Theme, selected: boolean) {
	const usage = panel.usage(t.alias);
	const ratio = usage && usage.tokens !== null ? (usage.tokens / usage.window) * 100 : null;
	const clean = (s: string) => redactRuntimeErrorText(s, 140).replace(/[\p{Cc}\p{Cf}]/gu, " ");
	const rows = renderAgentCardLines(
		{
			alias: chatName(t.alias),
			status: t.status === "ready" ? "idle" : t.status,
			role: "discuss",
			label: `${t.status === "ready" || t.status === "idle" ? "Ready" : t.status} · ${t.mode}`,
			route: { provider: clean(t.route.provider), model: clean(t.route.model), thinking: clean(t.route.thinking) },
			contextMode: t.mode,
			cachePercent: usage?.cachePercent,
			contextPercent: ratio,
			contextWarn: usage?.contextWarn ?? (ratio !== null && ratio >= 65),
			elapsedMs: null,
		},
		width,
		theme,
		{ selected, injected: t.injected },
	);
	if (t.status === "offline") rows[3] = truncateToWidth(`    ${t.status} · ${t.mode}`, width);
	return rows;
}
export function createDiscussionSection(
	theme: Theme,
	get: () => AgentsPanel | undefined,
	viewport: ReturnType<typeof createDiscussionViewport>,
	composer: ((width: number, height: number, alias: string) => string[]) | undefined,
	open: (alias?: string) => boolean,
	restore: () => void,
	inspect: OpenChildContext | undefined,
	readRatio: () => number,
	saveRatio: (ratio: number) => void,
	clickComposer?: (alias: string, row: number, x: number, paste?: boolean) => void,
	keys?: () => { discussInterrupt: string; discussInject: string; discussContext: string } | undefined,
	agentDir?: string,
	defaultMode?: () => "clean" | "fork" | undefined,
) {
	const dashboard = createContextDashboard(agentDir);
	// Hold only the visible page. Navigation stores lightweight links, never rendered history.
	let pageOwner: AgentsPanel | undefined, pageAlias: string | undefined;
	let page: ReturnType<MessagePage["load"]>;
	const path: MessagePage[] = [];
	let pageBar = -1;
	let atStart = false;
	let navigate: ((x: number) => void) | undefined;
	function latest() {
		page = undefined;
		path.length = 0;
		viewport.scroll(Infinity);
	}

	const base = theme;
	let contextOwner: AgentsPanel | undefined;
	let contextAlias: string | undefined;
	let selected: string | undefined;
	let ids: readonly string[] = [];
	let reveal = false;
	function contextInput(data: string) {
		const p = get();
		const alias = p?.discussion().open;
		if (!alias || !p?.contextVisible()) return false;
		if (matchesKey(data, "d") && p.usage(alias) && p.usage(alias)?.childSource !== "history") {
			inspect?.(alias, DETAILS);
			return true;
		}
		if (matchesKey(data, "enter")) {
			inspect?.(alias, p === contextOwner && alias === contextAlias ? selected : undefined);
			return true;
		}
		if (!ids.length || p !== contextOwner || alias !== contextAlias) return false;
		const index = selected === undefined ? -1 : ids.indexOf(selected);
		let next: number;
		if (matchesKey(data, "up") || matchesKey(data, "k")) next = index - 1;
		else if (matchesKey(data, "down") || matchesKey(data, "j")) next = index + 1;
		else if (matchesKey(data, "home")) next = 0;
		else if (matchesKey(data, "end")) next = ids.length - 1;
		else return false;
		selected = ids[Math.max(0, Math.min(ids.length - 1, next))];
		reveal = true;
		return true;
	}
	theme = scopedTheme(theme, "subagents.discuss");
	type BarKind = "history" | "list";
	type ScrollDrag = { kind: BarKind; y: number; offset: number; range: number; max: number };
	let drag: ScrollDrag | { kind: "split"; y: number; initial: number; usable: number } | undefined;
	let preview: number | undefined;
	let hover: BarKind | undefined;
	let divider = -1,
		editorTop = 0,
		usable = 1,
		compactLimit = 0;
	const clampRatio = (n: number) => Math.max(0.15, Math.min(0.75, n));
	const bars: { kind: BarKind; y: number; height: number; thumb: number; size: number; max: number }[] = [];
	function paintBar(
		lines: string[],
		y: number,
		height: number,
		total: number,
		start: number,
		kind: BarKind,
		width: number,
	) {
		if (height < 1 || width < 2) return;
		const max = Math.max(0, total - height);
		const size = max ? Math.max(1, Math.min(height - 1, Math.max(2, Math.round((height * height) / total)))) : 0;
		const thumb = y + (max ? Math.round((start * (height - size)) / max) : 0);
		bars.push({ kind, y, height, thumb, size, max });
		for (let i = y; i < y + height; i++) {
			const current = i >= thumb && i < thumb + size;
			const glyph = current ? (drag?.kind === kind ? "█" : "┃") : "│";
			const styled = theme.fg(current ? "scrollbarThumb" : "scrollbarTrack", glyph);
			const bar = current && hover === kind ? theme.bold(styled) : styled;
			lines[i] = compositeTuiLine(lines[i] ?? "", bar, width - 1, 1, width);
		}
	}
	function moveBar(state: ScrollDrag, delta: number) {
		const target = state.range
			? Math.round(Math.min(1, Math.max(0, (state.offset + delta) / state.range)) * state.max)
			: 0;
		if (state.kind === "list") top = target;
		else viewport.seek(target);
	}

	const activity = createActivityTranscript(theme);
	const hits = new Map<number, string>();
	const contextHits = new Map<number, string>();
	function inspectCategory({ row }: { row: number }) {
		const p = get();
		const alias = p?.discussion().open;
		if (!alias || !p?.contextVisible() || contextOwner !== p || alias !== contextAlias || !contextHits.has(row))
			return false;
		selected = contextHits.get(row) || undefined;
		inspect?.(alias, selected);
		return true;
	}
	const toolHits = new Map<number, number>();
	let pendingFold: number | undefined;
	let listHeight = 0,
		top = 0,
		last = "";
	let lastOpen: string | undefined;
	let soloHeight: number | undefined;
	let solo = false;
	let listOwner: AgentsPanel | undefined;
	let jump: { row: number; x: number; width: number } | undefined;
	const section: SidebarSectionDefinition = {
		id: "discuss",
		panelId: "discuss",
		footerHint({ width, height }) {
			const p = get(),
				kb = keys?.();
			const format = (s: string) =>
				s
					.split("+")
					.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
					.join("+");
			const context = format(kb?.discussContext ?? "alt+c");
			const change = " ← → Switch";
			if (height < 8) return change;
			const hints = !p?.discussion().open
				? [" Enter Open · Esc Main"]
				: p.contextVisible()
					? [" ↑↓ Select · Enter Open", ` ${context}/Esc Back`]
					: [
							` ${format(kb?.discussInterrupt ?? "alt+x")} Interrupt · ${format(kb?.discussInject ?? "alt+s")} Quote`,
							` ${context} Context · Esc List`,
						];
			return [...hints, change].map((s) => truncateToWidth(s, width, "…")).join("\n");
		},
		footerStatus() {
			const p = get(),
				info = p?.discussion(),
				alias = info?.selected ?? info?.threads[0]?.alias;
			if (!p || !alias) return;
			const usage = p.usage(alias);
			return formatCacheContext(
				usage?.cachePercent,
				usage && usage.tokens !== null && usage.window > 0 ? (usage.tokens / usage.window) * 100 : null,
				" | ",
			);
		},
		render({ width, height, focused }) {
			const panel = get(),
				data = panel?.discussion();
			const threads = data?.threads ?? [],
				alias = data?.open;
			pageBar = -1;
			navigate = undefined;
			if (pageOwner !== panel || pageAlias !== alias || panel?.contextVisible()) {
				pageOwner = panel;
				pageAlias = alias;
				page = undefined;
				path.length = 0;
			}
			hits.clear();
			contextHits.clear();
			toolHits.clear();
			jump = undefined;
			divider = -1;
			editorTop = height;
			bars.length = 0;
			const fit = (text: string) => truncateToWidth(text, width, "…");
			const fitBody = (text: string) => truncateToWidth(text, Math.max(1, width - 1), "…");
			const currentAlias = alias ?? data?.current;
			const header = ` Chat · ${threads.length}${threads.length === 1 ? " thread" : " threads"}${currentAlias && threads.length > 1 ? ` · ${chatName(currentAlias)}` : ""}`;
			const injected = data?.injectedAlias
				? theme.fg("dim", ` · ${chatName(data.injectedAlias)} · Quoted · No turn started`)
				: "";
			const title = fit(theme.fg("text", theme.bold(header)) + injected);
			if (panel !== listOwner || !threads.length) {
				listOwner = panel;
				top = 0;
				last = "";
				lastOpen = undefined;
				drag = undefined;
				preview = undefined;
			}
			if (!panel || !threads.length) {
				const result = [
					title,
					renderCardDivider(width, theme),
					fitBody(theme.fg("dim", defaultMode?.() === "fork" ? " /chat new clean · Empty" : " /chat new · Empty")),
					fitBody(
						theme.fg(
							"dim",
							defaultMode?.() === "fork" ? " /chat new · Completed turns" : " /chat new fork · Completed turns",
						),
					),
				].slice(0, height);
				listHeight = Math.max(0, height - 1);
				paintBar(result, 1, listHeight, 0, 0, "list", width);
				return result;
			}
			const context = panel.contextVisible();
			const current = threads.find((t) => t.alias === alias);
			const ratio = clampRatio(preview ?? readRatio());
			const small = height <= 6 && height >= 5;
			const editorLimit = small && (ratio > 0.5 || (soloHeight ?? 0) > 1) ? 1 : Math.min(8, Math.max(1, height - 4));
			const withQueue = alias && !context && editorLimit < 4 && panel.queuedChat?.(alias);
			const budget = withQueue ? Math.max(editorLimit, Math.min(4, height - 3)) : editorLimit;
			const bottom = alias && !context ? (composer?.(width, budget, alias) ?? []) : [];
			usable = Math.max(1, height - 2);
			const maxList = Math.max(0, usable - bottom.length - 1);
			// A compact list uses a single line per thread, leaving room for the transcript and reply.
			solo = !!alias && threads.length === 1;
			if (!solo || alias !== lastOpen) soloHeight = undefined;
			compactLimit = alias && (maxList < 5 || solo) ? maxList : 0;

			listHeight = !alias
				? Math.max(0, height - 1)
				: solo
					? Math.min(maxList, soloHeight ?? 1)
					: compactLimit
						? Math.max(small ? 1 : 0, Math.round((compactLimit * (ratio - 0.15)) / 0.6))
						: Math.min(maxList, Math.max(5, 1 + Math.floor(usable * ratio)));
			const lines: string[] = [];
			const revealSelected = last !== data?.selected || (!!alias && alias !== lastOpen);
			last = data?.selected ?? "";
			lastOpen = alias;
			const headerRows = !compactLimit && listHeight >= 2 ? 1 : 0;
			const listRoom = listHeight - headerRows;
			const total = compactLimit ? threads.length : threads.length * 5 - 1;
			if (headerRows) lines.push(renderCardDivider(width, theme));
			if (compactLimit && listHeight > 0) {
				const selected = Math.max(
					0,
					threads.findIndex((t) => t.alias === data?.selected),
				);
				top = Math.min(Math.max(0, top), Math.max(0, threads.length - listHeight));
				if (revealSelected) {
					if (selected < top) top = selected;
					else if (selected >= top + listHeight) top = selected - listHeight + 1;
				}
				for (const item of threads.slice(top, top + listHeight)) {
					const cardRows = card(panel, item, Math.max(1, width - 1), theme, item.alias === data?.selected);
					for (const line of cardRows.slice(0, solo ? listHeight : 1)) {
						hits.set(1 + lines.length, item.alias);
						lines.push(line);
					}
				}
			} else if (listHeight > 0) {
				const idx = Math.max(
					0,
					threads.findIndex((t) => t.alias === data?.selected),
				);
				if (revealSelected) {
					if (idx * 5 < top) top = idx * 5;
					else if (idx * 5 + 4 > top + listRoom) top = idx * 5 + 4 - listRoom;
				}
				top = Math.min(Math.max(0, top), Math.max(0, total - listRoom));
				// The header divider is fixed. Scroll only the cards and inter-card dividers.
				const visible = Math.min(total, top + listRoom) + 1;
				for (let n = top + 1; n < visible; ) {
					const thread = threads[Math.floor(n / 5)];
					if (n % 5 === 0) {
						lines.push(renderCardDivider(width, theme));
						n++;
						continue;
					}
					const rows = card(panel, thread, Math.max(1, width - 1), theme, thread.alias === data?.selected);
					do {
						hits.set(lines.length + 1, thread.alias);
						lines.push(rows[(n % 5) - 1]);
						n++;
					} while (n < visible && n % 5);
				}
			}
			if (!alias || !current) {
				const result = [title, ...lines].slice(0, height);
				paintBar(result, 1 + headerRows, listRoom, total, top, "list", width);
				return result;
			}
			const stats = panel.usage(alias);
			if (!context || panel !== contextOwner || alias !== contextAlias) {
				contextOwner = panel;
				contextAlias = alias;
				selected = undefined;
				ids = [];
				reveal = false;
			}
			const view =
				context && stats?.categories?.length ? dashboard(stats, Math.max(1, width - 1), base, selected) : undefined;
			if (view) {
				selected = view.selectedId;
				ids = view.categories.map((c) => c.id);
			} else {
				ids = [];
				selected = undefined;
			}
			const status =
				context && !view
					? `Context · ${stats?.tokens != null ? `Est. ${formatTokens(stats.tokens)} / ${formatTokens(stats.window)}` : "waiting for usage"}`
					: context
						? "Context"
						: "Chat";
			while (lines.length < listHeight) lines.push("");
			const result = [title, ...lines];
			if (height < 3) return height > 0 ? (bottom.length ? bottom.slice(-height) : result.slice(0, height)) : [];
			divider = result.length;
			result.push(
				context && visibleWidth(status) + 6 > width
					? fit(theme.fg(focused || drag?.kind === "split" ? "accent" : "dim", `● ${status}`))
					: renderSplitDivider(width, theme, { label: status, active: focused, dragging: drag?.kind === "split" }),
			);
			editorTop = height - bottom.length;
			const earlier = page ? page.earlier : panel.earlierMessages?.(alias);
			if (!context && (page || earlier) && result.length + 1 < editorTop) {
				pageBar = result.length;
				const compact = width < 29;
				const prev = earlier ? (compact ? "↑ " : "↑ Earlier  ") : "";
				const next = page ? (compact ? "↓ " : "↓ Newer  ") : "";
				const end = page ? "Latest" : "";
				result.push(fitBody(theme.fg("accent", prev + next + end)));
				navigate = (x) => {
					if (x < visibleWidth(prev) && earlier) {
						const loaded = earlier.load();
						if (loaded) {
							page = loaded;
							path.push(earlier);
							viewport.scroll(Infinity);
						} else page = { rows: [{ text: "Earlier messages unavailable" }] };
					} else if (page && x >= visibleWidth(prev) && x < visibleWidth(prev + next)) {
						path.pop();
						page = path.at(-1)?.load();
						atStart = true;
					} else if (page && x < visibleWidth(prev + next + end)) latest();
				};
			}

			const offset = result.length;
			const room = Math.max(0, editorTop - offset);
			if (!room) {
				paintBar(result, 1 + headerRows, listRoom, total, top, "list", width);
				return [...result, ...bottom].slice(0, height);
			}
			const history = context
				? (view?.lines.map((line) => ({ line })) ?? [{ line: " Context View  ↗" }])
				: activity.rows(
						page?.rows ?? panel.details(alias),
						current ?? { alias, status: "ready" },
						Math.max(1, width - 3),
						height < 10,
					);
			const transcript = history.length
				? history
				: [{ line: theme.fg("dim", "No messages yet. Type below to start.") }];
			let body = viewport.render(panel, alias, context, transcript, room);
			if (atStart) {
				atStart = false;
				viewport.seek(0);
				body = viewport.render(panel, alias, context, transcript, room);
			}
			// Bottom-follow can scroll an expanded summary's first page out of sight.
			const fold = pendingFold;
			pendingFold = undefined;
			if (fold !== undefined && !context) {
				// Preview rows disappear on expansion, so anchor on the surviving heading.
				const index = history.findIndex((row) => "toolId" in row && row.toolId === fold);
				if (index >= 0 && (index < viewport.start() || index >= viewport.start() + room - 4)) {
					viewport.seek(index);
					body = viewport.render(panel, alias, context, transcript, room);
				}
			}
			if (view && selected && reveal) {
				const target = Array.from(view.rows).find(([, id]) => id === selected)?.[0];
				if (target !== undefined) {
					const topRow = viewport.start();
					if (target < topRow || target >= topRow + room) {
						viewport.seek(target < topRow ? target : target - room + 1);
						body = viewport.render(panel, alias, context, transcript, room);
					}
				}
				reveal = false;
			}
			const start = viewport.start();
			for (const [i, row] of body.entries()) {
				if (context) {
					const id = view?.rows.get(start + i);
					if (id || !view) contextHits.set(offset + i, id ?? "");
					result.push(fitBody(row.line));
				} else {
					if ("toolId" in row && typeof row.toolId === "number") toolHits.set(offset + i, row.toolId);
					result.push(activity.paint(row, width - 1));
				}
			}
			while (result.length < editorTop) result.push("");
			if (!context && viewport.older() && width >= 3) {
				const label = truncateToWidth(" ↓ Latest ", width - 2, "…");
				const span = visibleWidth(label);
				const x = Math.max(1, Math.floor((width - span) / 2));
				const row = editorTop - 1;
				const button = theme.bg("selectedBg", theme.fg("text", label));
				// Never splice a floating label into a number, line of code or wrapped sentence.
				if (room > 1 && visibleWidth(result[row]!.trimEnd()) > x) {
					result[row] = "";
					toolHits.delete(row);
				}
				result[row] = compositeTuiLine(result[row], button, x, span, width);
				jump = { row, x, width: span };
			}
			paintBar(result, offset, room, transcript.length, start, "history", width);
			paintBar(result, 1 + headerRows, listRoom, total, top, "list", width);
			return [...result, ...bottom].slice(0, height);
		},
		handleMouse(event: TuiMouseEvent, { row, width }) {
			if (row >= editorTop && isEditorPaste(event)) {
				const p = get();
				const alias = p?.discussion().open;
				if (alias && !p?.contextVisible() && clickComposer) {
					clickComposer(alias, row - editorTop, event.x, true);
					return { handled: true };
				}
			}
			if (event.type === "move") {
				const next = event.x === width - 1 ? bars.find((b) => row >= b.y && row < b.y + b.height)?.kind : undefined;
				if (next === hover) return;
				hover = next;
				return { handled: true, render: true };
			}
			if (event.type === "wheel") {
				const raw = event.wheelDelta ?? 0;
				const delta = Math.sign(raw) * Math.max(1, Math.floor(Math.abs(raw)));
				if (divider >= 0 && row > divider) viewport.scroll(delta);
				else top = Math.max(0, top + delta);
				return { handled: true, render: true };
			}
			if (event.type === "press" && event.button === "left") {
				drag = undefined;
				const bar = bars.find((b) => event.x === width - 1 && row >= b.y && row < b.y + b.height);
				if (bar) {
					if (!bar.max) return { handled: true };
					const grab = row >= bar.thumb && row < bar.thumb + bar.size ? row - bar.thumb : Math.floor(bar.size / 2);
					drag = {
						kind: bar.kind,
						y: event.screenY,
						offset: Math.max(0, Math.min(bar.height - bar.size, row - bar.y - grab)),
						range: bar.height - bar.size,
						max: bar.max,
					};
					moveBar(drag, 0);
				} else if (row === divider)
					drag = {
						kind: "split",
						y: event.screenY,
						initial: compactLimit ? listHeight : clampRatio(readRatio()),
						usable,
					};
				else return;
				return { handled: true, capture: true, render: true };
			}
			if (drag && (event.type === "drag" || event.type === "release")) {
				const delta = event.screenY - drag.y;
				if (drag.kind === "split") {
					if (solo) soloHeight = Math.max(1, Math.min(drag.usable - 1, drag.initial + delta));
					if (delta !== 0 || preview !== undefined)
						preview = clampRatio(
							solo
								? readRatio() + delta / drag.usable
								: compactLimit
									? 0.15 + ((drag.initial + delta) * 0.6) / compactLimit
									: drag.initial + delta / drag.usable,
						);
					if (event.type === "release" && preview !== undefined) {
						saveRatio(preview);
						preview = undefined;
					}
				} else moveBar(drag, delta);
				if (event.type === "release") drag = undefined;
				return { handled: true, render: true };
			}
			if (event.type === "click" && (row === divider || event.x === width - 1)) return { handled: true };
		},
		handlePreviewClick: inspectCategory,
		handleClick({ row, x }) {
			const p = get(),
				alias = p?.discussion().open;
			if (row === pageBar && p === pageOwner && alias === pageAlias && navigate) {
				navigate(x);
				return true;
			}
			if (hits.has(row)) return open(hits.get(row));
			if (alias && row >= editorTop && !p?.contextVisible()) clickComposer?.(alias, row - editorTop, x);
			if (!alias || !p) return open(alias);
			if (!p.isFocused()) open(alias);
			if (jump && row === jump.row && x >= jump.x && x < jump.x + jump.width) latest();
			else if (inspectCategory({ row })) return true;
			else {
				pendingFold = toolHits.get(row);
				if (pendingFold !== undefined) p.toggleTools(alias, pendingFold);
			}
			queueMicrotask(restore);
			return true;
		},
		handleInput(data) {
			return contextInput(data) || (matchesKey(data, "enter") && open(get()?.selection()));
		},
	};
	return { ...section, contextInput };
}
