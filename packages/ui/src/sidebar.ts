/**
 * Unified sidebar view model + pure renderer (D-027, M-03/M-04).
 *
 * Tabs stay Plan / Context / Subagents / Discuss (no separate Jobs tab).
 * Subagents panel shows running jobs as a lower section only while jobs run;
 * finished jobs disappear from the sidebar and remain as transcript notices.
 * Every status row uses the shared `●`/`○` + semantic color + text label map.
 */

import { createI18n, type I18n, type Locale } from "./i18n.ts";
import { getStatusDefinition, type StatusState } from "./status.ts";
import { type ColorMode, createStyler, type Styler } from "./style.ts";
import { fitLine, truncateToWidth, visibleWidth } from "./text.ts";
import { getThemePalette } from "./themes.ts";
import type { ThemeTokens } from "./tokens.ts";

export type SidebarTabId = "plan" | "context" | "subagents" | "discuss";

export interface SidebarTab {
	readonly id: SidebarTabId;
	readonly label: string;
	readonly badge?: string | number;
}

export type SidebarRowKind = "row" | "header" | "card" | "hint" | "empty";
export type SidebarRowTone = "text" | "muted" | "warning" | "error" | "success" | "accent";

export interface SidebarRow {
	readonly id: string;
	readonly kind?: SidebarRowKind;
	readonly title: string;
	/** Optional second line (cards/rows); rendered dim, truncated to width. */
	readonly meta?: string;
	/** Shared status state; renders glyph + mandatory localized label. */
	readonly status?: StatusState;
	/** Optional explicit localized status label override (defaults to i18n status.*). */
	readonly statusLabel?: string;
	/** Structural glyph when no status is given (e.g. ▸, ·). Never a status icon. */
	readonly glyph?: string;
	readonly selected?: boolean;
	readonly indent?: number;
	readonly tone?: SidebarRowTone;
	readonly clickable?: boolean;
}

export interface SidebarSection {
	readonly id?: string;
	readonly header?: string;
	readonly rows: readonly SidebarRow[];
}

export interface SidebarJobsView {
	readonly rows: readonly SidebarRow[];
}

export interface SidebarModel {
	readonly tabs: readonly SidebarTab[];
	readonly activeTab: SidebarTabId;
	readonly sections: readonly SidebarSection[];
	/** Running jobs only; omit/empty hides the lower Jobs section entirely. */
	readonly jobs?: SidebarJobsView;
	readonly hint?: string;
	readonly focused?: boolean;
}

export interface SidebarOptions {
	readonly locale?: Locale;
	readonly i18n?: I18n;
	readonly tokens?: ThemeTokens;
	readonly colorMode?: ColorMode;
}

export interface SidebarTabHit {
	readonly id: SidebarTabId;
	readonly start: number;
	readonly end: number;
}

export interface SidebarRowHit {
	readonly id: string;
	readonly y: number;
	readonly section: "content" | "jobs";
	readonly selectable: boolean;
}

export interface SidebarLayout {
	readonly lines: readonly string[];
	readonly plainLines: readonly string[];
	readonly tabs: readonly SidebarTabHit[];
	readonly rows: readonly SidebarRowHit[];
	readonly jobsHeaderY?: number;
	readonly hintY?: number;
}

function toneStyle(styler: Styler, tone: SidebarRowTone | undefined, text: string): string {
	switch (tone) {
		case "muted":
			return styler.fg("muted", text);
		case "warning":
			return styler.fg("warning", text);
		case "error":
			return styler.fg("error", text);
		case "success":
			return styler.fg("success", text);
		case "accent":
			return styler.fg("accent", text);
		default:
			return styler.fg("text", text);
	}
}

function statusColorToken(state: StatusState): "success" | "warning" | "error" | "dim" | "muted" {
	return getStatusDefinition(state).color;
}

function renderTabs(
	model: SidebarModel,
	width: number,
	styler: Styler,
): { line: string; plain: string; hits: SidebarTabHit[] } {
	const w = Math.max(1, width);
	const tabs = model.tabs;
	if (tabs.length === 0) return { line: " ".repeat(w), plain: " ".repeat(w), hits: [] };

	const activeIndex = Math.max(
		0,
		tabs.findIndex((t) => t.id === model.activeTab),
	);
	const labelOf = (tab: SidebarTab): string =>
		`${tab.label}${tab.badge !== undefined && tab.badge !== "" ? ` ${tab.badge}` : ""}`;
	const styledOf = (tab: SidebarTab, active: boolean): string => {
		const raw = labelOf(tab);
		if (active) return styler.fg("accent", raw, { bold: true });
		return styler.fg("muted", raw);
	};

	const fullPlain = tabs.map(labelOf).join("  ");
	if (visibleWidth(fullPlain) <= w) {
		let plain = "";
		let styled = "";
		const hits: SidebarTabHit[] = [];
		tabs.forEach((tab, i) => {
			if (i > 0) {
				plain += "  ";
				styled += "  ";
			}
			const start = visibleWidth(plain);
			const label = labelOf(tab);
			plain += label;
			styled += styledOf(tab, i === activeIndex);
			hits.push({ id: tab.id, start, end: visibleWidth(plain) });
		});
		return { line: fitLine(styled, w), plain: fitLine(plain, w), hits };
	}

	// Overflow: keep active tab visible, add neighbors while they fit, with ◀/▶ indicators.
	const activeLabel = labelOf(tabs[activeIndex]!);
	const leftHidden = activeIndex > 0;
	const rightHidden = activeIndex < tabs.length - 1;
	const leftMark = leftHidden ? "◀ " : "";
	const rightMark = rightHidden ? " ▶" : "";
	const markWidth = visibleWidth(leftMark) + visibleWidth(rightMark);
	const maxActive = Math.max(1, w - markWidth);
	const activeFit = truncateToWidth(activeLabel, maxActive);
	let startIdx = activeIndex;
	let endIdx = activeIndex;
	let used = visibleWidth(activeFit);
	const sep = "  ";

	// Expand neighbors alternately, preferring right then left, only if fully fit.
	let progress = true;
	while (progress) {
		progress = false;
		if (endIdx + 1 < tabs.length) {
			const next = tabs[endIdx + 1]!;
			const nextW = visibleWidth(sep) + visibleWidth(labelOf(next));
			if (used + nextW <= maxActive) {
				endIdx += 1;
				used += nextW;
				progress = true;
			}
		}
		if (startIdx - 1 >= 0) {
			const prev = tabs[startIdx - 1]!;
			const prevW = visibleWidth(sep) + visibleWidth(labelOf(prev));
			if (used + prevW <= maxActive) {
				startIdx -= 1;
				used += prevW;
				progress = true;
			}
		}
	}

	const showLeft = startIdx > 0;
	const showRight = endIdx < tabs.length - 1;
	const prefix = showLeft ? "◀ " : "";
	const suffix = showRight ? " ▶" : "";
	let plain = prefix;
	let styled = prefix ? styler.fg("muted", prefix) : "";
	const hits: SidebarTabHit[] = [];
	for (let i = startIdx; i <= endIdx; i++) {
		const tab = tabs[i]!;
		if (i > startIdx) {
			plain += sep;
			styled += sep;
		}
		const start = visibleWidth(plain);
		let label = labelOf(tab);
		if (i === activeIndex) label = activeFit;
		plain += label;
		styled += styledOf({ ...tab, label }, i === activeIndex);
		hits.push({ id: tab.id, start, end: visibleWidth(plain) });
	}
	plain += suffix;
	styled += suffix ? styler.fg("muted", suffix) : "";
	const clippedPlain = truncateToWidth(plain, w);
	const line = visibleWidth(styled) <= w ? fitLine(styled, w) : fitLine(styler.fg("muted", clippedPlain), w);
	return { line, plain: fitLine(clippedPlain, w), hits };
}

function renderRow(
	row: SidebarRow,
	width: number,
	styler: Styler,
	i18n: I18n,
): { lines: string[]; plainLines: string[] } {
	const w = Math.max(1, width);
	if (row.kind === "header") {
		const raw = truncateToWidth(row.title, w);
		return {
			lines: [fitLine(styler.fg("accent", raw, { bold: true }), w)],
			plainLines: [fitLine(raw, w)],
		};
	}
	if (row.kind === "empty") {
		const raw = truncateToWidth(row.title || i18n.t("sidebar.empty"), w);
		return {
			lines: [fitLine(styler.fg("muted", raw, { dim: true }), w)],
			plainLines: [fitLine(raw, w)],
		};
	}
	if (row.kind === "hint") {
		const raw = truncateToWidth(row.title, w);
		return {
			lines: [fitLine(styler.fg("muted", raw, { dim: true }), w)],
			plainLines: [fitLine(raw, w)],
		};
	}

	const indent = "  ".repeat(Math.max(0, Math.floor(row.indent ?? 0)));
	const marker = row.selected ? "❯ " : "  ";
	let glyphStyled = "";
	let glyphPlain = "";
	let statusLabel = "";
	if (row.status) {
		const def = getStatusDefinition(row.status);
		const color = statusColorToken(row.status);
		glyphPlain = def.glyph;
		glyphStyled = styler.fg(color, def.glyph);
		statusLabel = row.statusLabel ?? i18n.t(def.labelKey);
	} else if (row.glyph) {
		glyphPlain = row.glyph;
		glyphStyled = styler.fg(row.selected ? "accent" : "muted", row.glyph);
	}

	const titleTone = row.tone ?? "text";
	const titleStyled = toneStyle(styler, titleTone, row.title);
	const statusSuffixPlain = statusLabel ? ` · ${statusLabel}` : "";
	const statusSuffixStyled = statusLabel
		? ` · ${styler.fg(row.status ? statusColorToken(row.status) : "muted", statusLabel)}`
		: "";

	const prefixPlain = `${marker}${indent}${glyphPlain ? `${glyphPlain} ` : ""}`;
	const prefixStyled = `${row.selected ? styler.fg("accent", marker) : marker}${indent}${glyphStyled ? `${glyphStyled} ` : ""}`;
	const firstPlainRaw = `${prefixPlain}${row.title}${statusSuffixPlain}`;
	const firstStyledRaw = `${prefixStyled}${titleStyled}${statusSuffixStyled}`;
	const firstPlain = truncateToWidth(firstPlainRaw, w);
	let firstStyled = firstStyledRaw;
	if (visibleWidth(firstStyled) > w) firstStyled = styler.fg("text", firstPlain);
	if (row.selected) {
		firstStyled = styler.bg(
			"selectionBg",
			fitLine(
				styler.fg("accent", marker) +
					indent +
					(glyphStyled ? `${glyphStyled} ` : "") +
					titleStyled +
					statusSuffixStyled,
				w,
			),
		);
	} else {
		firstStyled = fitLine(firstStyled, w);
	}

	const lines = [firstStyled];
	const plainLines = [fitLine(firstPlain, w)];
	if (row.meta) {
		const metaPrefix = `  ${indent}`;
		const metaPlainRaw = `${metaPrefix}${row.meta}`;
		const metaPlain = truncateToWidth(metaPlainRaw, w);
		const metaStyled = fitLine(styler.fg("muted", metaPlain, { dim: true }), w);
		lines.push(metaStyled);
		plainLines.push(fitLine(metaPlain, w));
	}
	return { lines, plainLines };
}

/**
 * Lay out the sidebar and return hit maps for tabs/rows. Pure and deterministic.
 */
export function layoutSidebar(model: SidebarModel, width: number, options: SidebarOptions = {}): SidebarLayout {
	const w = Math.max(1, Math.floor(width));
	const tokens = options.tokens ?? getThemePalette("warm-clay", "dark").tokens;
	const styler = createStyler(tokens, options.colorMode);
	const i18n = options.i18n ?? createI18n(options.locale ?? "zh");
	const lines: string[] = [];
	const plainLines: string[] = [];
	const rows: SidebarRowHit[] = [];

	const tabLine = renderTabs(model, w, styler);
	lines.push(tabLine.line);
	plainLines.push(tabLine.plain);

	let contentCount = 0;
	for (const section of model.sections) {
		if (section.header) {
			const raw = truncateToWidth(section.header, w);
			lines.push(fitLine(styler.fg("muted", raw, { bold: true }), w));
			plainLines.push(fitLine(raw, w));
		}
		for (const row of section.rows) {
			const rendered = renderRow(row, w, styler, i18n);
			const y = lines.length;
			lines.push(...rendered.lines);
			plainLines.push(...rendered.plainLines);
			if (row.kind !== "header" && row.kind !== "hint") {
				rows.push({
					id: row.id,
					y,
					section: "content",
					selectable: row.kind !== "empty" && row.clickable !== false,
				});
				contentCount += 1;
			}
		}
	}

	let jobsHeaderY: number | undefined;
	const jobsRows = model.activeTab === "subagents" ? (model.jobs?.rows ?? []) : [];
	if (jobsRows.length > 0) {
		jobsHeaderY = lines.length;
		const header = i18n.t("sidebar.jobs_section", { count: jobsRows.length });
		const raw = truncateToWidth(header, w);
		lines.push(fitLine(styler.fg("muted", raw, { bold: true }), w));
		plainLines.push(fitLine(raw, w));
		for (const row of jobsRows) {
			const rendered = renderRow(row, w, styler, i18n);
			const y = lines.length;
			lines.push(...rendered.lines);
			plainLines.push(...rendered.plainLines);
			rows.push({ id: row.id, y, section: "jobs", selectable: row.clickable !== false });
		}
	}

	if (contentCount === 0 && jobsRows.length === 0) {
		const raw = truncateToWidth(i18n.t("sidebar.empty"), w);
		lines.push(fitLine(styler.fg("muted", raw, { dim: true }), w));
		plainLines.push(fitLine(raw, w));
	}

	let hintY: number | undefined;
	if (model.focused && model.hint) {
		hintY = lines.length;
		const raw = truncateToWidth(model.hint, w);
		lines.push(fitLine(styler.fg("muted", raw, { dim: true }), w));
		plainLines.push(fitLine(raw, w));
	}

	return {
		lines,
		plainLines,
		tabs: tabLine.hits,
		rows,
		jobsHeaderY,
		hintY,
	};
}

export function renderSidebar(model: SidebarModel, width: number, options: SidebarOptions = {}): readonly string[] {
	return layoutSidebar(model, width, options).lines;
}
