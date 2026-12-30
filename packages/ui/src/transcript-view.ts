/**
 * Shared interactive/read-only transcript renderer + pi-tui component (WP3).
 *
 * One model + one renderer for main chat, Subagent detail, Discuss and future
 * previews. Uses TranscriptFoldModel for fold/visibility/error/copy rules and
 * the shared diff renderer for edit/write L3 details. Clicks toggle only the
 * clicked layer; L3 content is not clickable so drag-selection/copy works.
 */

import {
	type Component,
	type DefaultTextStyle,
	Markdown,
	type MarkdownTheme,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { buildDiffDocument, type DiffInput, type DiffLabels, renderDiffDocument } from "./diff-document.ts";
import { formatDurationMs } from "./format.ts";
import { createI18n, type I18n, type Locale } from "./i18n.ts";
import { getToolRowStatus } from "./status.ts";
import { type ColorMode, createStyler, type Styler } from "./style.ts";
import { fitLine, stripAnsi, truncateToWidth, visibleWidth, wrapText } from "./text.ts";
import { getThemePalette } from "./themes.ts";
import type { ThemeTokens } from "./tokens.ts";
import {
	HIDDEN_THINKING_LABEL,
	type IndependentBlock,
	type ProcessBlock,
	STANDALONE_SCOPE,
	type ThinkingBlock,
	type ToolGroupBlock,
	type ToolNode,
	type TranscriptDocument,
	TranscriptFoldModel,
	type TranscriptTurn,
} from "./transcript-model.ts";

export interface TranscriptHit {
	readonly y: number;
	readonly kind: "turn" | "block" | "tool";
	readonly turnId?: string;
	readonly key?: string;
	readonly callId?: string;
}

export interface TranscriptRenderResult {
	readonly lines: readonly string[];
	readonly plainLines: readonly string[];
	readonly hits: readonly TranscriptHit[];
}

export interface TranscriptRenderOptions {
	readonly width: number;
	readonly tokens?: ThemeTokens;
	readonly i18n?: I18n;
	readonly locale?: Locale;
	readonly maxDetailLines?: number;
	readonly colorMode?: ColorMode;
}

export interface TranscriptViewOptions {
	readonly document: TranscriptDocument;
	readonly showThinking?: boolean;
	readonly tokens?: ThemeTokens | (() => ThemeTokens);
	readonly i18n?: I18n | (() => I18n);
	readonly locale?: Locale;
	readonly maxDetailLines?: number;
	readonly colorMode?: ColorMode;
	readonly onChange?: () => void;
}

const CATEGORY_ORDER = ["read", "search", "list", "bash", "edit", "write", "other"] as const;

function categoryLabel(category: string, i18n: I18n): string {
	const key = `transcript.cat.${category}`;
	return i18n.has(key) ? i18n.t(key) : category;
}

function formatDuration(ms: number | undefined): string | undefined {
	return formatDurationMs(ms);
}

function createMarkdownTheme(styler: Styler): MarkdownTheme {
	return {
		heading: (t) => styler.fg("accent", t, { bold: true }),
		link: (t) => styler.fg("info", t, { underline: true }),
		linkUrl: (t) => styler.fg("muted", t),
		code: (t) => styler.fg("syntaxString", t),
		codeBlock: (t) => t,
		codeBlockBorder: (t) => styler.fg("borderMuted", t),
		quote: (t) => styler.fg("muted", t, { italic: true }),
		quoteBorder: (t) => styler.fg("borderMuted", t),
		hr: (t) => styler.fg("borderMuted", t),
		listBullet: (t) => styler.fg("accent", t),
		bold: (t) => styler.bold(t),
		italic: (t) => styler.italic(t),
		strikethrough: (t) => styler.fg("dim", t),
		underline: (t) => styler.style(t, { underline: true }),
	};
}

function renderMarkdownLines(text: string, width: number, styler: Styler): string[] {
	const w = Math.max(1, Math.floor(width));
	if (w < 4) return wrapText(text, w).map((l) => fitLine(l, w));
	try {
		const md = new Markdown(
			text,
			0,
			0,
			createMarkdownTheme(styler),
			{ color: (t) => styler.fg("text", t), bold: false, italic: false } satisfies DefaultTextStyle,
			{ renderLatex: false },
		);
		const rendered = md.render(w);
		return rendered.map((line) => fitLine(line, w));
	} catch {
		return wrapText(text, w).map((line) => fitLine(styler.fg("text", line), w));
	}
}

function diffLabels(i18n: I18n): DiffLabels {
	return {
		newFile: i18n.t("diff.new_file"),
		modified: i18n.t("diff.modified"),
		noBefore: i18n.t("diff.no_before"),
		statsUnavailable: i18n.t("diff.stats_unavailable"),
		truncatedLines: i18n.t("diff.truncated_lines", { count: "{count}" }),
		noChanges: i18n.t("diff.no_changes"),
		error: i18n.t("diff.error"),
		editSegment: i18n.t("diff.edit_segment", { index: "{index}", total: "{total}" }),
		preview: i18n.t("diff.preview"),
		approximate: i18n.t("diff.approximate"),
		partialStats: i18n.t("diff.partial_stats"),
		inputTruncated: i18n.t("diff.input_truncated"),
	};
}

interface Builder {
	readonly width: number;
	readonly styler: Styler;
	readonly i18n: I18n;
	readonly tokens: ThemeTokens;
	readonly maxDetailLines: number;
	readonly lines: string[];
	readonly hits: TranscriptHit[];
}

function pushLine(b: Builder, styled: string, hit?: Omit<TranscriptHit, "y">): void {
	const y = b.lines.length;
	const clipped = visibleWidth(styled) > b.width ? truncateToWidth(styled, b.width) : styled;
	b.lines.push(fitLine(clipped, b.width));
	if (hit) b.hits.push({ ...hit, y });
}

function i18nText(i18n: I18n, key: string, params?: Record<string, string | number>): string {
	return i18n.t(key, params);
}

function renderSummaryLine(
	b: Builder,
	turn: TranscriptTurn,
	model: TranscriptFoldModel,
	expanded: boolean,
	indent: number,
): void {
	const summary = model.getEffectiveTurnState(turn.turnId)?.summary;
	const hasProcess = turn.process.length > 0;
	const hasProblem = (summary?.failureCount ?? 0) > 0 || turn.status === "aborted" || turn.status === "error";
	if (!hasProcess && !hasProblem) return;
	const pieces: { text: string; color?: "error" | "muted" }[] = [];
	pieces.push({ text: i18nText(b.i18n, "transcript.process") });
	if (summary) {
		if (summary.thinkingCount > 0)
			pieces.push({ text: `${i18nText(b.i18n, "transcript.thinking_inline")} ${summary.thinkingCount}` });
		if (summary.toolCount > 0) pieces.push({ text: `${i18nText(b.i18n, "transcript.tools")} ${summary.toolCount}` });
		if (summary.failureCount > 0) {
			pieces.push({
				text: i18nText(b.i18n, "transcript.failed_count", { count: summary.failureCount }),
				color: "error",
			});
		}
		if (turn.status === "aborted") pieces.push({ text: i18nText(b.i18n, "transcript.interrupted"), color: "error" });
		const duration = formatDuration(summary.durationMs);
		if (duration) pieces.push({ text: duration });
	}
	const marker = expanded ? "▾ " : "▸ ";
	let styled = " ".repeat(indent) + b.styler.fg("accent", marker);
	pieces.forEach((piece, idx) => {
		if (idx > 0) styled += b.styler.fg("muted", " · ");
		styled +=
			piece.color === "error" ? b.styler.fg("error", piece.text) : b.styler.fg("muted", piece.text, { dim: true });
	});
	pushLine(b, styled, { kind: "turn", turnId: turn.turnId });
}

function renderUser(b: Builder, turn: TranscriptTurn): void {
	const lines = wrapText(turn.user.text, Math.max(1, b.width - 2));
	lines.forEach((line, i) => {
		const prefix = i === 0 ? b.styler.fg("accent", "❯ ") : "  ";
		pushLine(b, prefix + b.styler.fg("text", line, { bold: i === 0 }), { kind: "turn", turnId: turn.turnId });
	});
	if (lines.length === 0) pushLine(b, b.styler.fg("accent", "❯ "), { kind: "turn", turnId: turn.turnId });
}

function renderHiddenThinkingRow(b: Builder, turnId: string, block: ThinkingBlock, indent: number): void {
	const label = b.i18n.t("transcript.hidden_thinking");
	pushLine(b, " ".repeat(indent) + b.styler.fg("muted", `▸ ${label}`), { kind: "block", turnId, key: block.key });
}

function renderThinking(b: Builder, turn: TranscriptTurn, block: ThinkingBlock, model: TranscriptFoldModel): void {
	if (block.hidden === true) {
		renderHiddenThinkingRow(b, turn.turnId, block, 4);
		return;
	}
	const expanded = model.isBlockExpanded(turn.turnId, block.key);
	const streaming = block.status === "streaming" || block.streaming === true;
	const duration = formatDuration(block.durationMs);
	const parts: string[] = [];
	let row: string;
	if (streaming) {
		const label = b.i18n.t("activity.thinking");
		row =
			" ".repeat(4) +
			b.styler.fg("warning", "● ") +
			b.styler.fg("muted", label + (duration ? ` · ${duration}` : "…"));
	} else {
		const marker = expanded ? "▾ " : "▸ ";
		let text = b.i18n.t("transcript.thinking");
		if (duration) text += ` · ${duration}`;
		else if (typeof block.charCount === "number") text += ` · ${block.charCount}`;
		row = " ".repeat(4) + b.styler.fg("muted", marker) + b.styler.fg("thinkingText", text, { italic: true });
	}
	pushLine(b, row, { kind: "block", turnId: turn.turnId, key: block.key });
	if (!expanded) return;
	const body = block.text ?? "";
	if (!body) return;
	const avail = Math.max(1, b.width - 6);
	const wrapped: string[] = [];
	for (const raw of body.split("\n")) {
		if (raw === "") wrapped.push("");
		else wrapped.push(...wrapText(raw, avail));
	}
	const cap = b.maxDetailLines;
	const shown = wrapped.slice(0, cap);
	for (const line of shown) {
		pushLine(b, " ".repeat(6) + b.styler.fg("thinkingText", truncateToWidth(line, avail), { italic: true }));
	}
	if (wrapped.length > shown.length) {
		const remaining = wrapped.length - shown.length;
		pushLine(
			b,
			" ".repeat(6) +
				b.styler.fg("muted", b.i18n.t("transcript.truncated_lines", { count: remaining }), { dim: true }),
		);
	}
	void parts;
}

function renderIntermediateText(
	b: Builder,
	turn: TranscriptTurn,
	block: Extract<ProcessBlock, { kind: "intermediateText" }>,
	model: TranscriptFoldModel,
): void {
	const expanded = model.isBlockExpanded(turn.turnId, block.key);
	if (!expanded) {
		pushLine(b, " ".repeat(4) + b.styler.fg("muted", "▸ ") + b.styler.fg("text", b.i18n.t("transcript.process")), {
			kind: "block",
			turnId: turn.turnId,
			key: block.key,
		});
		return;
	}
	const indent = "    ";
	const lines = renderMarkdownLines(block.text, Math.max(1, b.width - visibleWidth(indent)), b.styler);
	for (const line of lines) {
		pushLine(b, indent + line, { kind: "block", turnId: turn.turnId, key: block.key });
	}
}

function toolStatusRight(tool: ToolNode, i18n: I18n): { glyph: string; color: string; text: string } {
	const state: ToolState =
		tool.status === "success"
			? "success"
			: tool.status === "error"
				? "error"
				: tool.status === "running"
					? "running"
					: tool.status === "cancelled"
						? "cancelled"
						: "pending";
	const def = getToolRowStatus(state);
	const color = def.color;
	const duration = formatDuration(tool.durationMs);
	switch (state) {
		case "success":
			return { glyph: "●", color, text: duration ?? i18n.t("status.completed") };
		case "running":
			return { glyph: "●", color, text: `${duration ? `${duration} ` : ""}${i18n.t("status.running")}` };
		case "error":
			return { glyph: "●", color, text: `${duration ? `${duration} ` : ""}${i18n.t("status.failed")}` };
		case "cancelled":
			return { glyph: "○", color, text: i18n.t("status.cancelled") };
		default:
			return { glyph: "○", color, text: i18n.t("status.pending") };
	}
}

type ToolState = "running" | "success" | "error" | "cancelled" | "pending";

function diffStatsText(tool: ToolNode): string | undefined {
	if (!tool.diffStats) return undefined;
	const { added, removed } = tool.diffStats;
	if (!Number.isFinite(added) || !Number.isFinite(removed)) return undefined;
	return removed > 0 ? `+${added} -${removed}` : `+${added}`;
}

function renderToolRow(
	b: Builder,
	turn: TranscriptTurn,
	group: ToolGroupBlock,
	tool: ToolNode,
	model: TranscriptFoldModel,
): void {
	const expanded = model.isToolExpanded(tool.callId);
	const status = toolStatusRight(tool, b.i18n);
	const cat = categoryLabel(tool.category, b.i18n);
	let desc = tool.target ?? tool.summary ?? tool.toolName;
	if (tool.category === "other" && tool.target && tool.target !== tool.toolName)
		desc = `${tool.toolName}  ${tool.target}`;
	const stats = diffStatsText(tool);
	const marker = expanded ? "▾ " : "▸ ";
	const rightPlain = `${status.glyph} ${status.text}`;
	const indent = "      ";
	const leftBudget = Math.max(1, b.width - visibleWidth(indent) - visibleWidth(rightPlain) - 2);
	const statsPlain = stats ? `  ${stats}` : "";
	const basePlain = `${cat}  ${desc}`;
	const baseBudget = Math.max(1, leftBudget - visibleWidth(statsPlain));
	const baseClipped = truncateToWidth(basePlain, baseBudget);
	const catPart = baseClipped.startsWith(cat) ? cat : baseClipped;
	const descPart = baseClipped.startsWith(cat) ? baseClipped.slice(cat.length) : "";
	let styledLeft = b.styler.fg("muted", catPart) + b.styler.fg("text", descPart);
	if (stats) {
		const addedMatch = /^\+(\d+)(?: -(\d+))?$/.exec(stats);
		if (addedMatch) {
			styledLeft +=
				b.styler.fg("success", `  +${addedMatch[1]}`) +
				(addedMatch[2] ? b.styler.fg("error", ` -${addedMatch[2]}`) : "");
		} else {
			styledLeft += b.styler.fg("muted", `  ${stats}`);
		}
	}
	const markerStyled = b.styler.fg("muted", marker);
	const rightStyled =
		b.styler.fg(status.color as "success" | "warning" | "error" | "dim" | "muted", status.glyph) +
		" " +
		b.styler.fg(status.color as "success" | "warning" | "error" | "dim" | "muted", status.text);
	const fixedWidth = visibleWidth(indent) + visibleWidth(marker) + visibleWidth(rightPlain) + 2;
	const leftWidth = Math.max(1, b.width - fixedWidth);
	let row =
		indent +
		markerStyled +
		styledLeft +
		" ".repeat(Math.max(1, b.width - visibleWidth(indent + markerStyled + styledLeft) - visibleWidth(rightStyled))) +
		rightStyled;
	if (visibleWidth(row) > b.width) row = truncateToWidth(row, b.width);
	pushLine(b, row, { kind: "tool", turnId: turn.turnId, key: group.key, callId: tool.callId });
	void leftWidth;

	if (expanded) renderToolDetails(b, tool);
}

function renderToolDetails(b: Builder, tool: ToolNode): void {
	const indent = " ".repeat(8);
	const width = Math.max(1, b.width - visibleWidth(indent));
	const details = tool.details;
	const detailObj = typeof details === "object" && details !== null ? details : undefined;
	const detailText = typeof details === "string" ? details : undefined;

	if (tool.category === "edit" || tool.category === "write") {
		const error = tool.error ?? detailObj?.error;
		if (tool.status === "error" || error) {
			pushDetailLines(b, error ? String(error) : b.i18n.t("diff.error"), "error");
			return;
		}
		const before = typeof detailObj?.before === "string" ? detailObj.before : undefined;
		const after = typeof detailObj?.after === "string" ? detailObj.after : undefined;
		if (before !== undefined && after !== undefined) {
			renderDiffDetail(b, { state: "known", filePath: tool.target, before, after });
			return;
		}
		if (after !== undefined) {
			const confirmedNew =
				detailObj?.confirmedNew === true || detailObj?.kind === "new" || detailObj?.kind === "confirmed-new";
			renderDiffDetail(
				b,
				confirmedNew
					? { state: "confirmed-new", filePath: tool.target, after }
					: { state: "unknown-before", filePath: tool.target, after },
			);
			return;
		}
		const rawDiff = detailObj?.diff ?? detailObj?.unified ?? detailObj?.patch;
		if (typeof rawDiff === "string") {
			for (const raw of rawDiff.split("\n").slice(0, b.maxDetailLines)) {
				const styled = raw.startsWith("+")
					? b.styler.fg("success", raw)
					: raw.startsWith("-")
						? b.styler.fg("error", raw)
						: b.styler.fg("muted", raw);
				pushLine(b, indent + truncateToWidth(styled, width));
			}
			return;
		}
		if (detailText) {
			pushDetailLines(b, detailText, "text");
			return;
		}
		if (tool.result) pushDetailLines(b, tool.result, "text");
		return;
	}

	if (tool.category === "bash") {
		const command =
			detailObj?.command ?? tool.target ?? tool.summary ?? (typeof detailText === "string" ? detailText : undefined);
		if (command) {
			for (const line of wrapText(`$ ${command}`, width)) {
				pushLine(b, indent + b.styler.fg("accent", line));
			}
		}
		const output = detailObj?.output ?? detailObj?.text ?? detailObj?.result ?? tool.result;
		if (typeof output === "string" && output.length > 0) {
			pushDetailLines(b, output, "text");
		}
		const exitCode = detailObj?.exitCode;
		const error = tool.error ?? detailObj?.error;
		if (error) {
			const errorText = String(error).trim();
			const duplicateExit =
				typeof exitCode === "number" && (errorText === `exit ${exitCode}` || errorText === `exit code ${exitCode}`);
			if (!duplicateExit) pushDetailLines(b, errorText, "error");
		}
		if (typeof exitCode === "number" && Number.isFinite(exitCode)) {
			pushLine(b, indent + b.styler.fg(exitCode === 0 ? "success" : "error", `exit ${exitCode}`));
		}
		return;
	}

	const error = tool.error ?? detailObj?.error;
	if (error) pushDetailLines(b, String(error), "error");
	const content =
		detailObj?.text ?? detailObj?.content ?? detailObj?.output ?? detailObj?.result ?? tool.result ?? detailText;
	if (typeof content === "string" && content.length > 0) {
		pushDetailLines(b, content, "text");
	}
	if (
		tool.truncated &&
		typeof tool.truncated === "object" &&
		typeof tool.truncated.remainingLines === "number" &&
		tool.truncated.remainingLines > 0
	) {
		pushLine(
			b,
			indent +
				b.styler.fg("muted", b.i18n.t("transcript.truncated_lines", { count: tool.truncated.remainingLines }), {
					dim: true,
				}),
		);
	}
}

function pushDetailLines(b: Builder, text: string, tone: "text" | "error"): void {
	const indent = " ".repeat(8);
	const width = Math.max(1, b.width - 8);
	const lines: string[] = [];
	for (const raw of String(text).split("\n")) {
		if (raw === "") {
			lines.push("");
			continue;
		}
		lines.push(...wrapText(raw, width));
	}
	const cap = b.maxDetailLines;
	const shown = lines.slice(0, cap);
	for (const line of shown) {
		const clipped = truncateToWidth(line, width);
		pushLine(b, indent + b.styler.fg(tone === "error" ? "error" : "text", clipped));
	}
	if (lines.length > shown.length) {
		pushLine(
			b,
			indent +
				b.styler.fg("muted", b.i18n.t("transcript.truncated_lines", { count: lines.length - shown.length }), {
					dim: true,
				}),
		);
	}
}

function renderDiffDetail(b: Builder, input: DiffInput): void {
	const indent = " ".repeat(8);
	const width = Math.max(1, b.width - 8);
	const doc = buildDiffDocument(input);
	const rendered = renderDiffDocument(doc, {
		width,
		tokens: b.tokens,
		labels: diffLabels(b.i18n),
		maxLines: Math.max(4, b.maxDetailLines),
	});
	for (const line of rendered) {
		pushLine(b, indent + fitLine(line, width));
	}
}

function renderToolGroup(b: Builder, turn: TranscriptTurn, block: ToolGroupBlock, model: TranscriptFoldModel): void {
	const expanded = model.isBlockExpanded(turn.turnId, block.key);
	const parts: string[] = [];
	for (const cat of CATEGORY_ORDER) {
		const count = block.categoryCounts[cat];
		if (count && count > 0) parts.push(`${categoryLabel(cat, b.i18n)} ${count}`);
	}
	const failure = block.failureCount > 0;
	const marker = expanded ? "▾ " : "▸ ";
	let styled = " ".repeat(4) + b.styler.fg("muted", marker);
	styled += b.styler.fg("muted", parts.join(" · "));
	if (failure) {
		styled +=
			b.styler.fg("muted", " · ") +
			b.styler.fg("error", b.i18n.t("transcript.failed_count", { count: block.failureCount }));
	}
	if (block.runningCount > 0) {
		styled += b.styler.fg("muted", " · ") + b.styler.fg("warning", b.i18n.t("status.running"));
	}
	pushLine(b, styled, { kind: "block", turnId: turn.turnId, key: block.key });
	if (!expanded) return;
	for (const tool of block.tools) renderToolRow(b, turn, block, tool, model);
}

function renderIndependentBlock(b: Builder, block: IndependentBlock, turnId: string | null, indentLevel: number): void {
	const indent = " ".repeat(indentLevel);
	if (block.kind === "compaction") {
		const before = block.beforeTokens;
		const after = block.afterTokens;
		const parts = [b.i18n.t("transcript.compacted")];
		if (typeof before === "number" && typeof after === "number") {
			parts.push(`${before} → ${after}`);
		}
		const dur = formatDuration(block.durationMs);
		if (dur) parts.push(dur);
		const marker = "▸";
		pushLine(b, indent + b.styler.fg("muted", marker + " ") + b.styler.fg("muted", parts.join(" · ")), {
			kind: "block",
			turnId: turnId ?? STANDALONE_SCOPE,
			key: block.key,
		});
		return;
	}
	if (block.kind === "notice") {
		const status = block.status ?? "";
		const failed = /fail|error|killed|stopped|interrupt|cancel/i.test(status);
		const running = /run|pending|start/i.test(status);
		const duration = formatDuration(block.durationMs);
		let text = block.text;
		if (!text && block.jobId) {
			const jobId = block.jobId;
			const name = block.jobName ?? "";
			const exit = block.exitCode ?? "?";
			if (failed) {
				text = b.i18n.t("job.notice_failed", { id: jobId, exit });
			} else if (running) {
				text = b.i18n.t("job.notice_running", { id: jobId, name, duration: duration ?? "?" });
			} else {
				text = b.i18n.t("job.notice_done", { id: jobId, name, exit, duration: duration ?? "?" });
			}
		}
		if (!text) text = b.i18n.t("jobs.title");
		const prefix = `${indent}⎿ `;
		const continuation = " ".repeat(visibleWidth(prefix));
		const wrapped = wrapText(text, Math.max(1, b.width - visibleWidth(prefix)));
		const bodyStyle = failed ? "error" : "muted";
		for (let i = 0; i < wrapped.length; i++) {
			const line =
				i === 0
					? `${indent}${b.styler.fg("muted", "⎿ ")}${b.styler.fg(bodyStyle, wrapped[i] ?? "")}`
					: `${continuation}${b.styler.fg(bodyStyle, wrapped[i] ?? "")}`;
			pushLine(b, line, i === 0 ? { kind: "block", turnId: turnId ?? STANDALONE_SCOPE, key: block.key } : undefined);
		}
		return;
	}
	if (block.kind === "system" || block.kind === "custom") {
		const text = block.text ?? "";
		if (!text) return;
		for (const line of wrapText(text, Math.max(1, b.width - indentLevel))) {
			pushLine(b, indent + b.styler.fg("muted", line, { dim: true }), {
				kind: "block",
				turnId: turnId ?? STANDALONE_SCOPE,
				key: block.key,
			});
		}
	}
}

function renderTurn(b: Builder, turn: TranscriptTurn, model: TranscriptFoldModel): void {
	renderUser(b, turn);
	const expanded = model.isTurnExpanded(turn.turnId);
	renderSummaryLine(b, turn, model, expanded, 2);
	if (expanded) {
		for (const block of turn.process) {
			if (block.kind === "thinking") renderThinking(b, turn, block, model);
			else if (block.kind === "intermediateText") renderIntermediateText(b, turn, block, model);
			else renderToolGroup(b, turn, block, model);
		}
	}
	if (turn.finalAnswer) {
		const final = turn.finalAnswer;
		const avail = Math.max(1, b.width - 2);
		const mdLines = renderMarkdownLines(final.text, avail, b.styler);
		const shown = mdLines.slice(0, Math.max(1, b.maxDetailLines * 2));
		shown.forEach((line, i) => {
			const prefix = i === 0 ? b.styler.fg("accent", "● ") : "  ";
			// Markdown lines are already padded to avail; strip trailing pad for cleaner composition.
			const clean = stripAnsi(line).replace(/\s+$/, "");
			const styledLine = renderSingleMarkdownLine(final.text, i, avail, b.styler) ?? line;
			pushLine(b, prefix + truncateToWidth(styledLine, avail), { kind: "turn", turnId: turn.turnId });
			void clean;
		});
		if (mdLines.length > shown.length) {
			pushLine(
				b,
				"  " +
					b.styler.fg("muted", b.i18n.t("transcript.truncated_lines", { count: mdLines.length - shown.length }), {
						dim: true,
					}),
				{ kind: "turn", turnId: turn.turnId },
			);
		}
	}
	for (const block of turn.independentBlocks) {
		renderIndependentBlock(b, block, turn.turnId, 2);
		const blockState = model.getEffectiveBlockState(turn.turnId, block.key);
		if (
			blockState?.expanded &&
			block.kind === "compaction" &&
			typeof block.text === "string" &&
			block.text.length > 0
		) {
			pushDetailLines(b, block.text, "text");
		} else if (blockState?.expanded && block.kind === "notice") {
			if (block.command) pushDetailLines(b, `$ ${block.command}`, "text");
			if (block.error) pushDetailLines(b, block.error, "error");
			if (block.output) pushDetailLines(b, block.output, "text");
		}
	}
}

function renderSingleMarkdownLine(_text: string, _index: number, _width: number, _styler: Styler): string | undefined {
	// Markdown lines already carry inline ANSI; return undefined to use rendered line.
	return undefined;
}

/**
 * Pure renderer: returns lines + click hit map. `model` must already hold the
 * projected document (showThinking applied) via `TranscriptFoldModel`.
 */
export function renderTranscript(model: TranscriptFoldModel, options: TranscriptRenderOptions): TranscriptRenderResult {
	const width = Math.max(1, Math.floor(options.width));
	const tokens = options.tokens ?? getThemePalette("warm-clay", "dark").tokens;
	const i18n = options.i18n ?? createI18n(options.locale ?? "zh");
	const styler = createStyler(tokens, options.colorMode);
	const b: Builder = {
		width,
		styler,
		i18n,
		tokens,
		maxDetailLines: Math.max(1, Math.floor(options.maxDetailLines ?? 12)),
		lines: [],
		hits: [],
	};
	const document = model.getDocument();
	if (!document) return { lines: [], plainLines: [], hits: [] };
	for (const turn of document.turns) renderTurn(b, turn, model);
	for (const block of document.standaloneBlocks) {
		renderIndependentBlock(b, block, null, 0);
		const state = model.getEffectiveBlockState(null, block.key);
		if (state?.expanded && block.kind === "compaction" && typeof block.text === "string" && block.text.length > 0) {
			pushDetailLines(b, block.text, "text");
		} else if (state?.expanded && block.kind === "notice") {
			if (block.command) pushDetailLines(b, `$ ${block.command}`, "text");
			if (block.error) pushDetailLines(b, block.error, "error");
			if (block.output) pushDetailLines(b, block.output, "text");
		}
	}
	return {
		lines: b.lines,
		plainLines: b.lines.map((line) => stripAnsi(line)),
		hits: b.hits,
	};
}

export class TranscriptViewComponent implements Component {
	private rawDocument: TranscriptDocument;
	private fold: TranscriptFoldModel;
	private readonly getTokens: () => ThemeTokens;
	private readonly getI18n: () => I18n;
	private readonly maxDetailLines: number;
	private readonly colorMode?: ColorMode;
	private readonly onChange?: () => void;
	private lastHits: TranscriptHit[] = [];

	constructor(options: TranscriptViewOptions) {
		this.rawDocument = options.document;
		this.getTokens =
			typeof options.tokens === "function"
				? options.tokens
				: () => (options.tokens as ThemeTokens | undefined) ?? getThemePalette("warm-clay", "dark").tokens;
		this.getI18n =
			typeof options.i18n === "function"
				? options.i18n
				: () => (options.i18n as I18n | undefined) ?? createI18n(options.locale ?? "zh");
		this.maxDetailLines = options.maxDetailLines ?? 12;
		this.colorMode = options.colorMode;
		this.onChange = options.onChange;
		this.fold = new TranscriptFoldModel(this.rawDocument, { showThinking: options.showThinking !== false });
	}

	getFoldModel(): TranscriptFoldModel {
		return this.fold;
	}

	/** Projected document (showThinking applied); raw source is never exposed. */
	getDocument(): TranscriptDocument {
		return this.fold.getDocument() ?? { ...this.rawDocument, turns: [], standaloneBlocks: [] };
	}

	setDocument(document: TranscriptDocument): void {
		this.rawDocument = document;
		this.fold.syncDocument(document);
		this.invalidate();
		this.onChange?.();
	}

	setShowThinking(showThinking: boolean): void {
		const raw = this.rawDocument;
		this.fold = new TranscriptFoldModel(raw, { showThinking });
		this.invalidate();
		this.onChange?.();
	}

	toggleAll(): boolean {
		const doc = this.fold.getDocument();
		if (!doc) return false;
		const state = this.fold.getViewState();
		const anyExpanded = Object.values(state.turns).some((t) => t.expanded);
		if (anyExpanded) this.fold.collapseAll();
		else this.fold.expandAll();
		this.invalidate();
		this.onChange?.();
		return !anyExpanded;
	}

	expandAll(): void {
		this.fold.expandAll();
		this.invalidate();
		this.onChange?.();
	}

	collapseAll(): void {
		this.fold.collapseAll();
		this.invalidate();
		this.onChange?.();
	}

	getCopyText(): string {
		return this.fold.extractCopyText();
	}

	render(width: number): readonly string[] {
		const result = renderTranscript(this.fold, {
			width,
			tokens: this.getTokens(),
			i18n: this.getI18n(),
			maxDetailLines: this.maxDetailLines,
			colorMode: this.colorMode,
		});
		this.lastHits = [...result.hits];
		return result.lines;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		const hit = this.lastHits.find((h) => h.y === event.y);
		if (!hit) return undefined;
		if (hit.kind === "turn" && hit.turnId) this.fold.toggleTurn(hit.turnId);
		else if (hit.kind === "block" && hit.key) {
			const turnId = hit.turnId === STANDALONE_SCOPE || !hit.turnId ? null : hit.turnId;
			this.fold.toggleBlock(turnId, hit.key);
		} else if (hit.kind === "tool" && hit.callId) {
			this.fold.toggleTool(hit.callId);
		} else return undefined;
		this.invalidate();
		this.onChange?.();
		return { handled: true, render: true };
	}

	invalidate(): void {
		// Renderer is stateless besides lastHits; no cached layout to clear.
	}
}

export function createTranscriptComponent(
	document: TranscriptDocument,
	options: Omit<TranscriptViewOptions, "document"> = {},
): TranscriptViewComponent {
	return new TranscriptViewComponent({ document, ...options });
}

export { HIDDEN_THINKING_LABEL };
