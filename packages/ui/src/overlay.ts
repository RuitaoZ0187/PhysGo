/**
 * Read-only overlay frame renderer (context preview, subagent detail, job output).
 * Pure: title rule + optional subtitle + scrollable content window + honest
 * truncation indicators + footer hint. Every line fits within width.
 */

import { createI18n, type I18n, type Locale } from "./i18n.ts";
import { type ColorMode, createStyler } from "./style.ts";
import { fitLine, truncateToWidth, visibleWidth } from "./text.ts";
import { getThemePalette } from "./themes.ts";
import type { ThemeTokens } from "./tokens.ts";

export interface OverlayView {
	readonly title: string;
	readonly subtitle?: string;
	readonly lines: readonly string[];
	readonly footer?: string;
	readonly scrollOffset?: number;
	/** Total frame height including border/title/footer; content is clipped honestly. */
	readonly height?: number;
}

export interface OverlayOptions {
	readonly locale?: Locale;
	readonly i18n?: I18n;
	readonly tokens?: ThemeTokens;
	readonly colorMode?: ColorMode;
}

export interface OverlayRenderResult {
	readonly lines: readonly string[];
	readonly plainLines: readonly string[];
	readonly contentStartY: number;
	readonly visibleContentLines: number;
	readonly totalContentLines: number;
	readonly scrollOffset: number;
	readonly maxScrollOffset: number;
}

export function renderOverlay(view: OverlayView, width: number, options: OverlayOptions = {}): OverlayRenderResult {
	const w = Math.max(1, Math.floor(width));
	const tokens = options.tokens ?? getThemePalette("warm-clay", "dark").tokens;
	const styler = createStyler(tokens, options.colorMode);
	const i18n = options.i18n ?? createI18n(options.locale ?? "zh");
	const lines: string[] = [];
	const plainLines: string[] = [];
	const push = (styled: string, plain: string) => {
		const clipped = truncateToWidth(plain, w);
		lines.push(visibleWidth(styled) <= w ? fitLine(styled, w) : fitLine(styler.fg("text", clipped), w));
		plainLines.push(fitLine(clipped, w));
	};

	// Top rule with title
	const titleRaw = truncateToWidth(view.title, Math.max(1, w - 4));
	const left = `─ ${titleRaw} `;
	const fill = Math.max(0, w - visibleWidth(left));
	push(
		styler.fg("borderMuted", "─ ") +
			styler.fg("accent", titleRaw, { bold: true }) +
			styler.fg("borderMuted", ` ${"─".repeat(fill)}`),
		`${left}${"─".repeat(fill)}`,
	);
	if (view.subtitle) {
		const raw = truncateToWidth(view.subtitle, w);
		push(styler.fg("muted", raw), raw);
	}

	const footerText = view.footer ?? i18n.t("overlay.scroll_hint");
	const footerLines = footerText ? 1 : 0;
	const chrome = lines.length + footerLines;
	const totalContent = view.lines.length;
	const available = view.height !== undefined ? Math.max(0, Math.floor(view.height) - chrome) : totalContent;
	const maxScroll = Math.max(0, totalContent - available);
	const scrollOffset = Math.max(0, Math.min(maxScroll, Math.floor(view.scrollOffset ?? 0)));
	const visibleCount = Math.min(available, totalContent);
	const contentStartY = lines.length;

	// Reserve one line each for above/below indicators when scrolled/clipped.
	const showAbove = scrollOffset > 0;
	const showBelow = scrollOffset + visibleCount < totalContent;
	let contentRows = visibleCount;
	if (showAbove && contentRows > 0) contentRows -= 1;
	if (showBelow && contentRows > 0) contentRows -= 1;
	// Recompute if indicators consume rows; keep at least content if available.
	if (showAbove) {
		const raw = truncateToWidth(i18n.t("overlay.more_above", { count: scrollOffset }), w);
		push(styler.fg("muted", raw, { dim: true }), raw);
	}
	const start = scrollOffset;
	const end = Math.min(totalContent, start + contentRows);
	for (let i = start; i < end; i++) {
		const raw = view.lines[i] ?? "";
		// Content lines may already contain ANSI; clip safely and pad.
		const clipped = truncateToWidth(raw, w);
		lines.push(fitLine(clipped, w));
		plainLines.push(
			fitLine(clipped.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b./g, ""), w),
		);
	}
	if (showBelow) {
		const remaining = Math.max(0, totalContent - end);
		const raw = truncateToWidth(i18n.t("overlay.more_below", { count: remaining }), w);
		push(styler.fg("muted", raw, { dim: true }), raw);
	}
	if (footerText) {
		const raw = truncateToWidth(footerText, w);
		push(styler.fg("muted", raw, { dim: true }), raw);
	}

	if (view.height !== undefined) {
		const target = Math.max(1, Math.floor(view.height));
		while (lines.length < target) {
			lines.push(" ".repeat(w));
			plainLines.push(" ".repeat(w));
		}
	}

	return {
		lines,
		plainLines,
		contentStartY,
		visibleContentLines: Math.max(0, end - start),
		totalContentLines: totalContent,
		scrollOffset,
		maxScrollOffset: maxScroll,
	};
}
