/**
 * Sidebar split/compact geometry. Pure numeric helpers only.
 *
 * Wide layout geometry follows DSH TUI / the current .pi sidebar:
 * chat min 64, panel min 28, divider 1, split threshold 93, default chat
 * fraction 0.68. Compact fallback height is user-draggable within terminal
 * dependent bounds.
 */

export const CHAT_MIN_COLUMNS = 64;
export const PANEL_MIN_COLUMNS = 28;
export const DIVIDER_COLUMNS = 1;
export const SPLIT_MIN_COLUMNS = CHAT_MIN_COLUMNS + PANEL_MIN_COLUMNS + DIVIDER_COLUMNS;
export const DEFAULT_RATIO = 0.68;
export const MIN_SPLIT_ROWS = 10;

export const DEFAULT_COMPACT_HEIGHT = 8;
export const MIN_COMPACT_HEIGHT = 4;
export const MAX_COMPACT_HEIGHT = 20;

export interface SidebarSplit {
	readonly chat: number;
	readonly panel: number;
}

export function canSplit(columns: number, rows = MIN_SPLIT_ROWS): boolean {
	return columns >= SPLIT_MIN_COLUMNS && rows >= MIN_SPLIT_ROWS;
}

export function ratioRange(columns: number): { min: number; max: number } {
	if (columns <= 0) return { min: 0, max: 1 };
	return {
		min: Math.min(1, CHAT_MIN_COLUMNS / columns),
		max: Math.max(0, (columns - PANEL_MIN_COLUMNS - DIVIDER_COLUMNS) / columns),
	};
}

export function clampRatio(columns: number, ratio: number): number {
	if (!Number.isFinite(ratio)) return DEFAULT_RATIO;
	const range = ratioRange(columns);
	const safeMin = Math.min(range.min, range.max);
	return Math.min(range.max, Math.max(safeMin, ratio));
}

export function resolveSplit(columns: number, ratio: number): SidebarSplit {
	const nextRatio = clampRatio(columns, ratio);
	const chat = Math.min(
		columns - PANEL_MIN_COLUMNS - DIVIDER_COLUMNS,
		Math.max(CHAT_MIN_COLUMNS, Math.floor(columns * nextRatio)),
	);
	return { chat, panel: Math.max(PANEL_MIN_COLUMNS, columns - chat - DIVIDER_COLUMNS) };
}

export function resolveSidebarGeometry(input: {
	columns: number;
	rows: number;
	open: boolean;
	ratio: number;
}): SidebarSplit | null {
	const { columns, rows, open, ratio } = input;
	if (!open || !canSplit(columns, rows)) return null;
	return resolveSplit(columns, ratio);
}

/** Maximum compact height that still leaves transcript/editor/footer room. */
export function maxCompactHeight(rows: number): number {
	if (!Number.isFinite(rows) || rows <= 0) return MIN_COMPACT_HEIGHT;
	return Math.max(MIN_COMPACT_HEIGHT, Math.min(MAX_COMPACT_HEIGHT, Math.floor(rows) - 8));
}

export function clampCompactHeight(rows: number, requested: number): number {
	const value = Number.isFinite(requested) ? Math.floor(requested) : DEFAULT_COMPACT_HEIGHT;
	return Math.min(maxCompactHeight(rows), Math.max(MIN_COMPACT_HEIGHT, value));
}
