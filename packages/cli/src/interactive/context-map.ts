import type { Theme } from "@earendil-works/pi-coding-agent";
import type { ContextUsageSnapshot } from "@physgo/context-view";
import { colorizeCategory } from "@physgo/ui/context-colors";
import {
	AUTO_COMPACT_BUFFER_CATEGORY_ID,
	type ContextViewConfig,
	DEFAULT_ICON_STYLE,
	FREE_SPACE_CATEGORY_ID,
	resolveCategoryColor,
} from "@physgo/ui/context-config";
import { buildUsageMap } from "@physgo/ui/usage-map";

const icons = DEFAULT_ICON_STYLE;

export function paintContextCategory(
	theme: Theme,
	config: ContextViewConfig,
	id: string | undefined,
	icon: string,
	placement: "context.map" | "context.legend" | "context.mapKey",
): string {
	return colorizeCategory(theme, resolveCategoryColor(config.categoryColors, id), id, icon, placement);
}

export function mapGeometry(width: number, config: ContextViewConfig) {
	const available = Math.max(1, width - 1);
	const spaced = config.mapSize.columns * 2 - 1 <= available;
	const columns = Math.min(config.mapSize.columns, available);
	return { spaced, columns };
}
export function renderContextMap(usage: ContextUsageSnapshot, width: number, theme: Theme, config: ContextViewConfig) {
	const { spaced, columns } = mapGeometry(width, config);
	const map = buildUsageMap(usage, columns, config.mapSize.rows);
	if (!map) return;
	const lines = Array.from({ length: map.rows }, (_, row) =>
		map.cells
			.slice(row * columns, (row + 1) * columns)
			.map((cell) => {
				const id =
					cell.fill === "buffer"
						? AUTO_COMPACT_BUFFER_CATEGORY_ID
						: cell.fill === "free"
							? FREE_SPACE_CATEGORY_ID
							: cell.categoryId;
				const glyph = id === "compacted-data" ? icons.compacted : icons[cell.fill];
				const painted = paintContextCategory(theme, config, id, glyph, "context.map");
				return cell.overflow ? theme.bg("toolErrorBg", painted) : painted;
			})
			.join(spaced ? " " : ""),
	);
	return { lines, spaced, columns, cellCount: map.cells.length, blockTokens: map.blockTokens };
}
