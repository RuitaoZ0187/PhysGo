/**
 * Shared picker / settings list renderer (WP1 primitives).
 * Pure: title + optional filter + selectable rows + hint; returns hit map for
 * mouse selection. Approval/confirm decisions do not use this renderer.
 */

import { createI18n, type I18n, type Locale } from "./i18n.ts";
import { type ColorMode, createStyler } from "./style.ts";
import { fitLine, truncateToWidth, visibleWidth } from "./text.ts";
import { getThemePalette } from "./themes.ts";
import type { ThemeTokens } from "./tokens.ts";

export interface PickerItem {
	readonly id: string;
	readonly label: string;
	readonly value?: string;
	readonly description?: string;
	readonly disabled?: boolean;
}

export interface PickerView {
	readonly title: string;
	readonly items: readonly PickerItem[];
	readonly selectedIndex?: number;
	readonly filter?: string;
	readonly hint?: string;
	readonly maxVisible?: number;
	readonly emptyText?: string;
}

export interface PickerOptions {
	readonly locale?: Locale;
	readonly i18n?: I18n;
	readonly tokens?: ThemeTokens;
	readonly colorMode?: ColorMode;
}

export interface PickerHit {
	readonly id: string;
	readonly y: number;
}

export interface PickerRenderResult {
	readonly lines: readonly string[];
	readonly plainLines: readonly string[];
	readonly hits: readonly PickerHit[];
	readonly selectedIndex: number;
	readonly visibleCount: number;
	readonly totalCount: number;
}

export function renderPicker(view: PickerView, width: number, options: PickerOptions = {}): PickerRenderResult {
	const w = Math.max(1, Math.floor(width));
	const tokens = options.tokens ?? getThemePalette("warm-clay", "dark").tokens;
	const styler = createStyler(tokens, options.colorMode);
	const i18n = options.i18n ?? createI18n(options.locale ?? "zh");
	const lines: string[] = [];
	const plainLines: string[] = [];
	const hits: PickerHit[] = [];
	const push = (styled: string, plain: string) => {
		const clipped = truncateToWidth(plain, w);
		lines.push(visibleWidth(styled) <= w ? fitLine(styled, w) : fitLine(styler.fg("text", clipped), w));
		plainLines.push(fitLine(clipped, w));
	};

	const titleRaw = truncateToWidth(view.title, Math.max(1, w - 4));
	const left = `─ ${titleRaw} `;
	const fill = Math.max(0, w - visibleWidth(left));
	push(
		styler.fg("borderMuted", "─ ") +
			styler.fg("accent", titleRaw, { bold: true }) +
			styler.fg("borderMuted", ` ${"─".repeat(fill)}`),
		`${left}${"─".repeat(fill)}`,
	);

	if (view.filter !== undefined) {
		const raw = truncateToWidth(`${i18n.t("dialog.search")}: ${view.filter}▏`, w);
		push(styler.fg("muted", raw), raw);
	}

	const query = (view.filter ?? "").trim().toLowerCase();
	const filtered = query
		? view.items.filter((item) =>
				`${item.label} ${item.value ?? ""} ${item.description ?? ""}`.toLowerCase().includes(query),
			)
		: view.items;
	const total = filtered.length;
	const selected = Math.max(0, Math.min(total - 1, Math.floor(view.selectedIndex ?? 0)));
	const maxVisible = Math.max(1, Math.floor(view.maxVisible ?? 8));
	const start = Math.max(0, Math.min(Math.max(0, total - maxVisible), selected - Math.floor(maxVisible / 2)));
	const end = Math.min(total, start + maxVisible);

	if (total === 0) {
		const raw = truncateToWidth(view.emptyText ?? i18n.t("dialog.no_match"), w);
		push(styler.fg("muted", raw, { dim: true }), raw);
	} else {
		for (let i = start; i < end; i++) {
			const item = filtered[i]!;
			const isSelected = i === selected;
			const prefix = isSelected ? "❯ " : "  ";
			const valuePart = item.value !== undefined ? `  ${item.value}` : "";
			const raw = `${prefix}${item.label}${valuePart}`;
			const clipped = truncateToWidth(raw, w);
			let styled: string;
			if (item.disabled) styled = styler.fg("muted", clipped, { dim: true });
			else if (isSelected) styled = styler.fg("accent", clipped, { bold: true });
			else styled = styler.fg("text", clipped);
			const y = lines.length;
			push(styled, clipped);
			if (!item.disabled) hits.push({ id: item.id, y });
			if (isSelected && item.description) {
				const descRaw = truncateToWidth(`    ${item.description}`, w);
				push(styler.fg("muted", descRaw, { dim: true }), descRaw);
			}
		}
		if (start > 0 || end < total) {
			const raw = truncateToWidth(`  (${selected + 1}/${total})`, w);
			push(styler.fg("muted", raw, { dim: true }), raw);
		}
	}

	if (view.hint) {
		lines.push(" ".repeat(w));
		plainLines.push(" ".repeat(w));
		const raw = truncateToWidth(view.hint, w);
		push(styler.fg("muted", raw, { dim: true }), raw);
	}

	return { lines, plainLines, hits, selectedIndex: selected, visibleCount: end - start, totalCount: total };
}

/** Settings list is a picker with label/value rows and a fixed hint. */
export function renderSettings(
	view: Omit<PickerView, "hint"> & { hint?: string },
	width: number,
	options: PickerOptions = {},
): PickerRenderResult {
	const i18n = options.i18n ?? createI18n(options.locale ?? "zh");
	return renderPicker({ ...view, hint: view.hint ?? i18n.t("dialog.hint.select") }, width, options);
}
