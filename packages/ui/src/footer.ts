/**
 * Two-line PhysGo footer model + pure formatter (D3, M-06).
 *
 * Fixed exactly two lines:
 *   line 1: workspace (cwd + branch + optional session), middle-truncated
 *   line 2: usage/cache/cost + context% + extension/pending status + model·thinking
 *
 * Layout is measured in terminal display columns (`visibleWidth`). The second
 * line keeps context% (including unknown `?`, warning/error tone, `(auto)`) and
 * model·thinking first; tokens/cache/cost next; extension/pending status last.
 * It never wraps or emits a third line.
 */

import { formatCompactNumber, formatCostUsd } from "./format.ts";
import { createI18n, type I18n, type Locale } from "./i18n.ts";
import { type ColorMode, createStyler, type Styler } from "./style.ts";
import { fitLine, middleTruncate, truncateToWidth, visibleWidth } from "./text.ts";
import { getThemePalette } from "./themes.ts";
import type { ThemeTokens } from "./tokens.ts";

export type FooterContextTone = "normal" | "warning" | "error" | "unknown";

export interface FooterTokensInfo {
	readonly input?: number;
	readonly output?: number;
	readonly cacheRead?: number;
	readonly cacheWrite?: number;
	readonly cacheHitPercent?: number;
}

export interface FooterContextInfo {
	/** Percent used (0-100+); null/undefined with `unknown` or missing percent renders `?`. */
	readonly percent?: number | null;
	readonly limit?: number;
	readonly auto?: boolean;
	readonly unknown?: boolean;
}

export interface FooterExtensionStatus {
	readonly key?: string;
	readonly text: string;
	readonly tone?: "muted" | "warning" | "error" | "success" | "accent";
}

export interface FooterModel {
	readonly cwd: string;
	readonly branch?: string;
	readonly sessionName?: string;
	readonly tokens?: FooterTokensInfo;
	readonly cost?: number | null;
	readonly context?: FooterContextInfo;
	readonly model?: string;
	readonly thinking?: string;
	readonly extensions?: readonly FooterExtensionStatus[];
	readonly pending?: readonly string[];
}

export interface FooterOptions {
	readonly locale?: Locale;
	readonly i18n?: I18n;
	readonly tokens?: ThemeTokens;
	readonly colorMode?: ColorMode;
}

export interface FooterResult {
	/** Styled lines, each exactly <= width columns. */
	readonly lines: readonly [string, string];
	/** ANSI-stripped lines for tests/snapshots. */
	readonly plainLines: readonly [string, string];
	readonly contextTone: FooterContextTone;
}

function trimLineToWidth(line: string, width: number): string {
	return fitLine(line, width);
}

function buildWorkspaceLine(model: FooterModel, width: number, styler: Styler, i18n: I18n): string {
	const w = Math.max(1, Math.floor(width));
	const pathRaw = model.cwd || "~";
	const branchRaw = model.branch ? ` (${model.branch})` : "";
	const sessionRaw = model.sessionName ? ` · ${model.sessionName}` : "";
	const suffix = `${branchRaw}${sessionRaw}`;
	const suffixW = visibleWidth(suffix);
	let plain: string;
	if (visibleWidth(pathRaw) + suffixW <= w) {
		plain = `${pathRaw}${suffix}`;
	} else {
		const budget = Math.max(0, w - suffixW);
		if (budget >= 8) {
			plain = `${middleTruncate(pathRaw, budget)}${suffix}`;
		} else if (visibleWidth(`${pathRaw}${branchRaw}`) <= w) {
			plain = `${pathRaw}${branchRaw}`;
		} else {
			// Drop session first, then keep basename-ish middle truncation.
			const branch = model.branch ? ` (${model.branch})` : "";
			const branchW = visibleWidth(branch);
			const pathBudget = Math.max(0, w - branchW);
			plain = pathBudget >= 8 ? `${middleTruncate(pathRaw, pathBudget)}${branch}` : middleTruncate(pathRaw, w);
		}
	}
	// Style the whole workspace line dim/muted; still strip to exact width.
	const clipped = truncateToWidth(plain, w);
	// i18n is accepted for future label extensions; line 1 is path/branch/session.
	void i18n;
	return trimLineToWidth(styler.fg("muted", clipped, { dim: true }), w);
}

interface TokenPiece {
	readonly text: string;
}

function buildTokenPieces(info: FooterTokensInfo | undefined, cost: number | null | undefined): TokenPiece[] {
	const pieces: TokenPiece[] = [];
	if (info) {
		const inp = formatCompactNumber(info.input);
		const out = formatCompactNumber(info.output);
		if (inp !== undefined) pieces.push({ text: `↑${inp}` });
		if (out !== undefined) pieces.push({ text: `↓${out}` });
		const r = formatCompactNumber(info.cacheRead);
		const wr = formatCompactNumber(info.cacheWrite);
		if (r !== undefined) pieces.push({ text: `R${r}` });
		if (wr !== undefined) pieces.push({ text: `W${wr}` });
		if (typeof info.cacheHitPercent === "number" && Number.isFinite(info.cacheHitPercent)) {
			pieces.push({ text: `CH${Math.round(info.cacheHitPercent)}%` });
		}
	}
	const costText = formatCostUsd(cost);
	if (costText !== undefined) pieces.push({ text: costText });
	return pieces;
}

function contextInfo(
	model: FooterModel,
	i18n: I18n,
): {
	text: string;
	tone: FooterContextTone;
	rawPercent: number | null;
} {
	const ctx = model.context;
	const label = i18n.t("footer.context_short");
	if (!ctx) return { text: "", tone: "unknown", rawPercent: null };
	const unknown = ctx.unknown === true || typeof ctx.percent !== "number" || !Number.isFinite(ctx.percent);
	const rawPercent = unknown ? null : Math.max(0, ctx.percent as number);
	let text = label;
	if (unknown) {
		text += " ?";
	} else {
		text += ` ${Math.round(rawPercent!)}%`;
		if (typeof ctx.limit === "number" && Number.isFinite(ctx.limit) && ctx.limit > 0) {
			const limitText = formatCompactNumber(ctx.limit);
			if (limitText) text += `/${limitText}`;
		}
	}
	if (ctx.auto) text += ` ${i18n.t("footer.auto")}`;
	const tone: FooterContextTone = unknown
		? "unknown"
		: rawPercent! > 90
			? "error"
			: rawPercent! > 70
				? "warning"
				: "normal";
	return { text, tone, rawPercent };
}

function styleContext(text: string, tone: FooterContextTone, styler: Styler): string {
	switch (tone) {
		case "error":
			return styler.fg("error", text, { bold: true });
		case "warning":
			return styler.fg("warning", text);
		case "unknown":
			return styler.fg("muted", text, { dim: true });
		default:
			return styler.fg("muted", text);
	}
}

function buildModelRightText(model: FooterModel): string {
	const parts: string[] = [];
	if (model.model) parts.push(model.model);
	if (model.thinking) parts.push(model.thinking);
	return parts.join(" · ");
}

function extensionParts(model: FooterModel): { text: string; tone: NonNullable<FooterExtensionStatus["tone"]> }[] {
	const out: { text: string; tone: NonNullable<FooterExtensionStatus["tone"]> }[] = [];
	for (const ext of model.extensions ?? []) {
		if (ext.text) out.push({ text: ext.text, tone: ext.tone ?? "muted" });
	}
	for (const pending of model.pending ?? []) {
		if (pending) out.push({ text: pending, tone: "muted" });
	}
	return out;
}

function styleExtension(text: string, tone: NonNullable<FooterExtensionStatus["tone"]>, styler: Styler): string {
	switch (tone) {
		case "error":
			return styler.fg("error", text);
		case "warning":
			return styler.fg("warning", text);
		case "success":
			return styler.fg("success", text);
		case "accent":
			return styler.fg("accent", text);
		default:
			return styler.fg("muted", text, { dim: true });
	}
}

function buildInfoLine(
	model: FooterModel,
	width: number,
	styler: Styler,
	i18n: I18n,
): {
	line: string;
	tone: FooterContextTone;
} {
	const w = Math.max(1, Math.floor(width));
	const ctx = contextInfo(model, i18n);
	const ctxText = ctx.text;
	const ctxWidth = visibleWidth(ctxText);
	const rightRaw = buildModelRightText(model);

	// Context is mandatory (if provided): never drop it for model/tokens/extensions.
	let ctxFit = ctxText;
	if (ctxWidth > w) {
		ctxFit = truncateToWidth(ctxText, w);
	}
	const ctxFitWidth = visibleWidth(ctxFit);
	if (ctxFitWidth === 0) {
		// No context info: model right-aligned if it fits, else left truncated.
		if (!rightRaw) return { line: " ".repeat(w), tone: ctx.tone };
		const fitted = truncateToWidth(rightRaw, w);
		return { line: fitLine(styler.fg("muted", fitted), w), tone: ctx.tone };
	}

	// Reserve context + model. Model is trimmed if required, but kept when possible.
	let modelFit = "";
	const needGap = 1;
	if (rightRaw) {
		const maxModel = w - ctxFitWidth - needGap;
		if (maxModel >= 4) {
			const clipped = truncateToWidth(rightRaw, maxModel);
			modelFit = visibleWidth(clipped) > 0 ? clipped : "";
		}
	}
	const modelFitWidth = visibleWidth(modelFit);
	const leftBudget = Math.max(ctxFitWidth, w - modelFitWidth - (modelFitWidth > 0 ? needGap : 0));

	// Extensions/pending are lowest priority; reserve last.
	// Token/cost pieces are next; context is highest.
	const gap = 1;
	const extItems = extensionParts(model);

	// Display order on left: tokens/cost, context, extensions/pending.
	// Allocate tokens/cost greedily within budget minus ctx and minus extensions.
	const tokenPieces = buildTokenPieces(model.tokens, model.cost);
	const leftParts: { text: string; styled: string; width: number }[] = [];
	let used = 0;

	// Reserve context width inside leftBudget first.
	const tokenBudget = Math.max(0, leftBudget - ctxFitWidth - gap);
	let tokenUsed = 0;
	// Token pieces order; don't partially truncate a token piece unless it's the first
	// and no context would be lost. Dropping lower-priority pieces is deterministic.
	for (const piece of tokenPieces) {
		const sep = leftParts.length > 0 ? gap : 0;
		if (tokenUsed + sep + visibleWidth(piece.text) <= tokenBudget) {
			leftParts.push({ text: piece.text, styled: styler.fg("muted", piece.text), width: visibleWidth(piece.text) });
			tokenUsed += sep + visibleWidth(piece.text);
		}
	}
	used = tokenUsed;
	// Append context (mandatory); if tokens consumed too much, trim trailing token parts until it fits.
	while (leftParts.length > 0 && used + gap + ctxFitWidth > leftBudget) {
		const removed = leftParts.pop()!;
		used -= removed.width + (leftParts.length > 0 ? gap : 0);
	}
	if (used > 0) used += gap;
	const ctxStyled = styleContext(ctxFit, ctx.tone, styler);
	leftParts.push({ text: ctxFit, styled: ctxStyled, width: ctxFitWidth });
	if (ctxFitWidth > 0) used += ctxFitWidth;

	// Extensions/pending fit only after tokens/context, in remaining left budget.
	const extBudget = leftBudget;
	for (const item of extItems) {
		const sep = leftParts.length > 0 ? gap : 0;
		if (used + sep + visibleWidth(item.text) <= extBudget) {
			const styled = styleExtension(item.text, item.tone, styler);
			leftParts.push({ text: item.text, styled, width: visibleWidth(item.text) });
			used += sep + visibleWidth(item.text);
			continue;
		}
		// Try a truncated final extension if meaningful width remains (lowest priority).
		const remaining = extBudget - used - sep;
		if (remaining >= 8) {
			const cut = truncateToWidth(item.text, remaining);
			if (cut && cut !== "…") {
				leftParts.push({ text: cut, styled: styleExtension(cut, item.tone, styler), width: visibleWidth(cut) });
				used += sep + visibleWidth(cut);
			}
		}
		break;
	}
	// Compose left + right within w, with model right-aligned.
	let line = leftParts.map((p) => p.styled).join(" ".repeat(gap));
	const leftPlainWidth = leftParts.reduce((sum, p, i) => sum + p.width + (i > 0 ? gap : 0), 0);
	if (modelFit) {
		const modelStyled = styler.fg("muted", modelFit);
		const spaces = Math.max(needGap, w - leftPlainWidth - modelFitWidth);
		line += " ".repeat(spaces) + modelStyled;
	}
	// Safety: line must fit exactly w; truncate styled output if a wide-char edge slipped.
	if (visibleWidth(line) > w) {
		line = truncateToWidth(line, w);
	}
	line = fitLine(line, w);
	return { line, tone: ctx.tone };
}

/** Render the fixed two-line footer. */
export function formatFooter(model: FooterModel, width: number, options: FooterOptions = {}): FooterResult {
	const w = Math.max(1, Math.floor(width));
	const palette = options.tokens ?? getThemePalette("warm-clay", "dark").tokens;
	const styler = createStyler(palette, options.colorMode);
	const i18n = options.i18n ?? createI18n(options.locale ?? "zh");
	const line1 = buildWorkspaceLine(model, w, styler, i18n);
	const info = buildInfoLine(model, w, styler, i18n);
	const plainLines: [string, string] = [stripAll(line1), stripAll(info.line)];
	return { lines: [line1, info.line], plainLines, contextTone: info.tone };
}

function stripAll(text: string): string {
	// Local tiny strip to avoid importing stripAnsi twice; keep consistent.
	return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b./g, "");
}
