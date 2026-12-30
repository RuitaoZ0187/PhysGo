/**
 * Sidebar rendering for the Usage dashboard: a responsive vertical layout
 * (header, map, category list, map key, notes) instead of the fullscreen
 * side-by-side map/legend. Pure formatting; the caller supplies the cached
 * UsageViewInput and selection.
 */

import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { scopedTheme } from "../../native-theme.ts";

import {
	AUTO_COMPACT_BUFFER_CATEGORY_ID,
	type CategoryColors,
	DEFAULT_ICON_STYLE,
	FREE_SPACE_CATEGORY_ID,
	type IconStyle,
	type MapSize,
	resolveCategoryColor,
} from "../config.ts";
import type { ContextUsageSnapshot } from "../model.ts";
import { normalizeInlineText } from "../text.ts";
import { colorizeCategory } from "./color.ts";
import { capNoticeLines, fitLine, wrapDescriptionLines } from "./layout.ts";
import { descriptionNoteLines, probingDisabledNote, usageNote } from "./notes.ts";
import { buildUsageMap, type UsageMap, type UsageMapCell } from "./usage-map.ts";
import {
	bufferTokens,
	buildCategoryLegendRows,
	type CategoryLegendRow,
	formatPercent,
	formatTokens,
	freeSpaceTokens,
	overflowTokens,
	type UsageViewInput,
	usageSummary,
} from "./usage-view.ts";

const CURSOR_COLUMN_WIDTH = 2;
const MAP_LEAD = " ";
const LEGEND_VALUE_GAP = 2;
const MIN_LEADER_WIDTH = 2;
const MAX_NOTICE_LINES = 3;
const OVERFLOW_COLOR: ThemeColor = "error";
const OVERFLOW_BACKGROUND = "toolErrorBg";

type SidebarLegendRow =
	| (CategoryLegendRow & { readonly type: "category" })
	| { readonly type: "buffer"; readonly tokens: number }
	| { readonly type: "free"; readonly tokens: number }
	| { readonly type: "overflow"; readonly tokens: number };

export interface UsageSidebarCategory {
	readonly id: string;
	readonly label: string;
	readonly tokens: number;
	readonly percent: string;
}

export interface UsageSidebarRenderOptions {
	readonly input: UsageViewInput;
	readonly width: number;
	readonly theme: Theme;
	readonly selectedCategoryId?: string;
	readonly focused?: boolean;
}

export interface UsageSidebarRenderResult {
	readonly lines: string[];
	/** Content row -> category id for mouse selection/opening. */
	readonly hitMap: Map<number, string>;
	readonly categories: UsageSidebarCategory[];
	readonly selectedCategoryId?: string;
}

/** Render the Usage dashboard for the sidebar at one width. */
export function renderUsageSidebar(options: UsageSidebarRenderOptions): UsageSidebarRenderResult {
	const { input } = options;
	const theme = scopedTheme(options.theme, "context.sidebar");
	const safeWidth = Math.max(1, Math.floor(options.width));
	const lines: string[] = [];
	const hitMap = new Map<number, string>();
	const push = (line: string): number => {
		lines.push(fitLine(line, safeWidth));
		return lines.length - 1;
	};

	const usage = input.usage;
	const summary = usageSummary(usage);
	const model = normalizeInlineText(usage.modelLabel ?? "");
	const separator = theme.fg("dim", " · ");

	push(` ${theme.fg("text", theme.bold("Context Usage"))}`);
	const meta =
		model === ""
			? theme.fg(summary.color, summary.text)
			: `${theme.fg("muted", model)}${separator}${theme.fg(summary.color, summary.text)}`;
	for (const line of wrapTextWithAnsi(meta, Math.max(1, safeWidth - 1))) {
		push(` ${line}`);
	}

	const notices = input.notices ?? [];
	if (notices.length > 0) {
		const blocks = notices.map((notice) =>
			wrapDescriptionLines(theme, normalizeInlineText(notice), "warning", Math.max(1, safeWidth - 1), " "),
		);
		const noticeLines = capNoticeLines(blocks, MAX_NOTICE_LINES, (notice) =>
			wrapDescriptionLines(theme, notice, "warning", Math.max(1, safeWidth - 1), " "),
		);
		push("");
		for (const line of noticeLines) push(line);
	}

	const map = buildSidebarMap(usage, input.mapSize, Math.max(1, safeWidth - MAP_LEAD.length));
	if (map !== undefined) {
		push("");
		for (const line of renderMapRows(theme, input.categoryColors, map.map, map.spaced)) {
			push(`${MAP_LEAD}${line}`);
		}
	}

	const rows = buildRows(usage);
	const categories = usageSidebarCategories(usage);
	let selectedCategoryId = options.selectedCategoryId;
	if (!selectedCategoryId || !categories.some((category) => category.id === selectedCategoryId)) {
		selectedCategoryId = categories[0]?.id;
	}

	push("");
	push(` ${theme.fg("mdHeading", theme.bold("Categories"))}`);
	if (rows.length === 0) {
		push(`  ${theme.fg("dim", "No context data yet.")}`);
	} else {
		const legend = renderLegend({
			theme,
			usage,
			rows,
			width: safeWidth,
			selectedCategoryId,
			categoryColors: input.categoryColors,
			push,
		});
		for (const [line, id] of legend) hitMap.set(line, id);
	}

	if (map !== undefined) {
		push("");
		push(` ${theme.fg("mdHeading", theme.bold("Map:"))}`);
		for (const line of mapKeyLines(theme, input.categoryColors, map.map, safeWidth)) push(line);
	}

	const notes = [usageNote(), ...(input.probingDisabled === true ? [probingDisabledNote(theme)] : [])];
	push("");
	for (const note of notes) {
		for (const line of descriptionNoteLines(theme, note, Math.max(1, safeWidth - 1))) {
			push(` ${line}`);
		}
	}

	if (categories.length > 0) {
		const hint = theme.fg("dim", "↑↓ select · Enter open");
		for (const line of wrapTextWithAnsi(hint, Math.max(1, safeWidth - 1))) push(` ${line}`);
	}

	return { lines, hitMap, categories, selectedCategoryId };
}

interface LegendRenderInput {
	readonly theme: Theme;
	readonly usage: ContextUsageSnapshot;
	readonly rows: readonly SidebarLegendRow[];
	readonly width: number;
	readonly selectedCategoryId?: string;
	readonly categoryColors: CategoryColors;
	readonly push: (line: string) => number;
}

interface SidebarMap {
	readonly map: UsageMap;
	readonly spaced: boolean;
}

function buildSidebarMap(usage: ContextUsageSnapshot, mapSize: MapSize, available: number): SidebarMap | undefined {
	const width = Math.max(1, Math.floor(available));
	const requestedColumns = Math.max(1, Math.floor(mapSize.columns));
	const requestedRows = Math.max(1, Math.floor(mapSize.rows));
	const spaced = requestedColumns * 2 - 1 <= width;
	const columns = spaced ? requestedColumns : Math.min(requestedColumns, width);
	if (columns < 1) return undefined;
	const map = buildUsageMap(usage, columns, requestedRows);
	return map === undefined ? undefined : { map, spaced };
}

function renderMapRows(theme: Theme, colors: CategoryColors, map: UsageMap, spaced: boolean): string[] {
	return Array.from({ length: map.rows }, (_, row) => {
		const start = row * map.columns;
		const cells = map.cells.slice(start, start + map.columns);
		return cells
			.map((cell, index) => {
				const glyph = mapCell(theme, colors, cell);
				if (index === 0 || !spaced) return glyph;
				const gap =
					cell.overflow === true && cells[index - 1]?.overflow === true ? theme.bg(OVERFLOW_BACKGROUND, " ") : " ";
				return `${gap}${glyph}`;
			})
			.join("");
	});
}

function mapCell(theme: Theme, colors: CategoryColors, cell: UsageMapCell): string {
	const icons = DEFAULT_ICON_STYLE;
	let glyph: string;
	if (cell.fill === "buffer") {
		glyph = paint(theme, colors, AUTO_COMPACT_BUFFER_CATEGORY_ID, icons.buffer, "context.map");
	} else if (cell.fill === "free") {
		glyph = paint(theme, colors, FREE_SPACE_CATEGORY_ID, icons.free, "context.map");
	} else {
		const icon =
			cell.categoryId === "compacted-data" ? icons.compacted : cell.fill === "full" ? icons.full : icons.partial;
		glyph = paint(theme, colors, cell.categoryId, icon, "context.map");
	}
	return cell.overflow === true ? theme.bg(OVERFLOW_BACKGROUND, glyph) : glyph;
}

/** Selectable categories in the same order the sidebar legend renders them. */
export function usageSidebarCategories(usage: ContextUsageSnapshot): UsageSidebarCategory[] {
	return buildRows(usage)
		.filter(isCategoryRow)
		.map((row) => ({
			id: row.category.id,
			label: normalizeInlineText(row.category.label),
			tokens: row.category.tokens,
			percent: percentText(usage, row.category.tokens),
		}));
}

function buildRows(usage: ContextUsageSnapshot): SidebarLegendRow[] {
	const rows: SidebarLegendRow[] = buildCategoryLegendRows(usage.categories).map((row) => ({ ...row }));
	const buffer = bufferTokens(usage);
	if (buffer > 0) rows.push({ type: "buffer", tokens: buffer });
	const free = freeSpaceTokens(usage);
	if (free !== undefined) rows.push({ type: "free", tokens: free });
	const overflow = overflowTokens(usage);
	if (overflow > 0) rows.push({ type: "overflow", tokens: overflow });
	return rows;
}

function isCategoryRow(row: SidebarLegendRow): row is SidebarLegendRow & { readonly type: "category" } {
	return row.type === "category";
}

function rowTokens(row: SidebarLegendRow): number {
	return row.type === "category" ? row.category.tokens : row.tokens;
}

function rowLabel(row: SidebarLegendRow): string {
	if (row.type === "buffer") return "Auto-Compact Buffer";
	if (row.type === "free") return "Free Space";
	if (row.type === "overflow") return "Overflow";
	return normalizeInlineText(row.category.label);
}

function rowDepth(row: SidebarLegendRow): number {
	return row.type === "category" ? row.depth : 0;
}

function percentText(usage: ContextUsageSnapshot, tokens: number): string {
	const contextWindow = usage.reported?.contextWindow;
	if (contextWindow === undefined || contextWindow <= 0) return "";
	return formatPercent(tokens / contextWindow);
}

function rowMarker(theme: Theme, colors: CategoryColors, row: SidebarLegendRow): string {
	const icons: IconStyle = DEFAULT_ICON_STYLE;
	if (row.type === "buffer") {
		return paint(theme, colors, AUTO_COMPACT_BUFFER_CATEGORY_ID, icons.buffer, "context.legend");
	}
	if (row.type === "free") {
		return paint(theme, colors, FREE_SPACE_CATEGORY_ID, icons.free, "context.legend");
	}
	if (row.type === "overflow") {
		return theme.bg(OVERFLOW_BACKGROUND, theme.fg("text", icons.full));
	}
	if (row.depth > 0) {
		return paint(theme, colors, row.rootId, "•", "context.legend");
	}
	const icon = row.category.id === "compacted-data" ? icons.compacted : icons.full;
	return paint(theme, colors, row.rootId, icon, "context.legend");
}

function paint(
	theme: Theme,
	colors: CategoryColors,
	categoryId: string | undefined,
	text: string,
	placement = "context.category",
): string {
	return colorizeCategory(theme, resolveCategoryColor(colors, categoryId), categoryId, text, placement);
}

function renderLegend(input: LegendRenderInput): Map<number, string> {
	const { theme, usage, rows, width, selectedCategoryId, categoryColors, push } = input;
	const tokens = rows.map((row) => formatTokens(rowTokens(row)));
	const percents = rows.map((row) => percentText(usage, rowTokens(row)));
	const tokenWidth = Math.max(1, ...tokens.map((text) => visibleWidth(text)));
	const percentWidth = Math.max(0, ...percents.map((text) => visibleWidth(text)));
	const rightWidth = tokenWidth + (percentWidth > 0 ? LEGEND_VALUE_GAP + percentWidth : 0);
	const leftWidths = rows.map((row) => rowDepth(row) * 2 + 1 + 1 + visibleWidth(rowLabel(row)));
	const maxLeftWidth = Math.max(1, ...leftWidths);
	const available = Math.max(0, width - CURSOR_COLUMN_WIDTH);
	const singleLine = maxLeftWidth + MIN_LEADER_WIDTH + rightWidth <= available;
	const hitMap = new Map<number, string>();

	if (singleLine) {
		const leaderWidth = Math.max(0, available - maxLeftWidth - rightWidth);
		for (let index = 0; index < rows.length; index++) {
			const row = rows[index]!;
			const selected = row.type === "category" && row.category.id === selectedCategoryId;
			const cursor = selected ? theme.fg("accent", "→ ") : " ".repeat(CURSOR_COLUMN_WIDTH);
			const indent = "  ".repeat(rowDepth(row));
			const marker = rowMarker(theme, categoryColors, row);
			const labelColor = labelColorFor(row, selected);
			const label = theme.fg(labelColor, rowLabel(row));
			const left = `${indent}${marker} ${label}`;
			const leftPadded = padRightVisible(left, maxLeftWidth);
			const token = tokens[index]!;
			const percent = percents[index]!;
			const valueColor = selected ? "accent" : row.type === "category" && row.depth > 0 ? "dim" : "muted";
			const tokenField = " ".repeat(Math.max(0, tokenWidth - visibleWidth(token))) + theme.fg(valueColor, token);
			const percentField =
				percentWidth === 0
					? ""
					: " ".repeat(LEGEND_VALUE_GAP) +
						" ".repeat(Math.max(0, percentWidth - visibleWidth(percent))) +
						theme.fg(selected ? "accent" : "dim", percent);
			const line = `${cursor}${leftPadded}${leader(theme, leaderWidth)}${tokenField}${percentField}`;
			const lineIndex = push(line);
			if (row.type === "category") hitMap.set(lineIndex, row.category.id);
		}
		return hitMap;
	}

	for (let index = 0; index < rows.length; index++) {
		const row = rows[index]!;
		const selected = row.type === "category" && row.category.id === selectedCategoryId;
		const cursor = selected ? theme.fg("accent", "→ ") : " ".repeat(CURSOR_COLUMN_WIDTH);
		const indent = "  ".repeat(rowDepth(row));
		const marker = rowMarker(theme, categoryColors, row);
		const prefix = `${cursor}${indent}${marker} `;
		const label = rowLabel(row);
		const labelColor = labelColorFor(row, selected);
		const contentWidth = Math.max(1, width - visibleWidth(prefix));
		const wrapped = wrapTextWithAnsi(label, contentWidth);
		for (let part = 0; part < wrapped.length; part++) {
			const lead = part === 0 ? prefix : " ".repeat(visibleWidth(prefix));
			const lineIndex = push(`${lead}${theme.fg(labelColor, wrapped[part]!)}`);
			if (row.type === "category") hitMap.set(lineIndex, row.category.id);
		}
		const valuePrefix = `${" ".repeat(CURSOR_COLUMN_WIDTH)}${indent}  `;
		const token = tokens[index]!;
		const percent = percents[index]!;
		const valueColor = selected ? "accent" : row.type === "category" && row.depth > 0 ? "dim" : "muted";
		const values =
			percent === ""
				? theme.fg(valueColor, token)
				: `${theme.fg(valueColor, token)}${theme.fg("dim", " · ")}${theme.fg(selected ? "accent" : "dim", percent)}`;
		const lineIndex = push(`${valuePrefix}${values}`);
		if (row.type === "category") hitMap.set(lineIndex, row.category.id);
	}
	return hitMap;
}

function labelColorFor(row: SidebarLegendRow, selected: boolean): ThemeColor {
	if (row.type === "overflow") return OVERFLOW_COLOR;
	if (selected) return "accent";
	if (row.type === "category" && row.depth === 1) return "muted";
	if (row.type === "category" && row.depth > 1) return "dim";
	return "text";
}

function leader(theme: Theme, width: number): string {
	if (width < 3) return " ".repeat(Math.max(0, width));
	return ` ${theme.fg("dim", ".".repeat(width - 2))} `;
}

function padRightVisible(text: string, width: number): string {
	const pad = sizeGap(width - visibleWidth(text));
	return pad > 0 ? `${text}${" ".repeat(pad)}` : text;
}

function sizeGap(value: number): number {
	return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function mapKeyLines(theme: Theme, colors: CategoryColors, map: UsageMap, width: number): string[] {
	const icons = DEFAULT_ICON_STYLE;
	const blockPercent = formatPercent(1 / (map.columns * map.rows));
	const blockTokens = formatTokens(Math.round(map.blockTokens));
	const entries: Array<{ glyph: string; text: string }> = [
		{ glyph: theme.fg("text", icons.full), text: "Single category" },
		{ glyph: theme.fg("text", icons.partial), text: "Shared, largest shown" },
		{
			glyph: paint(theme, colors, FREE_SPACE_CATEGORY_ID, icons.free, "context.mapKey"),
			text: `Block ${blockTokens} (${blockPercent})`,
		},
	];
	const lines: string[] = [];
	for (const entry of entries) {
		const prefix = `  ${entry.glyph}${theme.fg("dim", " - ")}`;
		const prefixWidth = visibleWidth(prefix);
		const contentWidth = Math.max(1, Math.floor(width) - prefixWidth);
		const wrapped = wrapTextWithAnsi(entry.text, contentWidth);
		wrapped.forEach((part, index) => {
			const lead = index === 0 ? prefix : " ".repeat(prefixWidth);
			lines.push(`${lead}${theme.fg("muted", part)}`);
		});
	}
	return lines;
}
