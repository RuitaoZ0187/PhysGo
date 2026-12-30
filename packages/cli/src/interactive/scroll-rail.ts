import type { Theme } from "@earendil-works/pi-coding-agent";
import { type TuiMouseEvent, type TuiMouseEventResult, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

interface View {
	width: number;
	top: number;
	height: number;
	total: number;
	offset: number;
	theme?: Theme;
}
// Pi ScrollView geometry for paged dialogs. Capture uses local coordinates.
export function createScrollRail() {
	let column = -1,
		top = 0,
		height = 0,
		maximum = 0,
		thumb = 0,
		size = 0;
	let grab: number | undefined;
	let rows = 0;
	// Only the painted track is a control. Preserve full-width titles and actions.
	const selection = {
		getSelectionRegions() {
			if (column < 1 || !height) return;
			const regions = [{ x: 0, y: top, width: column, height }];
			if (top > 0) regions.unshift({ x: 0, y: 0, width: column + 1, height: top });
			const bottom = top + height;
			if (bottom < rows) regions.push({ x: 0, y: bottom, width: column + 1, height: rows - bottom });
			return regions;
		},
	};
	function reset() {
		grab = undefined;
		height = 0;
	}
	function paint(lines: string[], view: View) {
		rows = lines.length;
		const nextHeight = Math.max(0, Math.min(view.height, lines.length - view.top));
		if (column !== view.width - 1 || top !== view.top || height !== nextHeight) grab = undefined;
		column = view.width - 1;
		top = view.top;
		height = nextHeight;
		if (column < 1 || !height) return lines;
		maximum = Math.max(0, view.total - height);
		size = maximum
			? Math.max(1, Math.min(height - 1, Math.max(2, Math.round((height * height) / view.total))))
			: height;
		thumb = maximum ? Math.round((Math.min(maximum, Math.max(0, view.offset)) / maximum) * (height - size)) : 0;
		for (let i = 0; i < height; i++) {
			const text = truncateToWidth(lines[top + i] ?? "", column, "");
			const active = i >= thumb && i < thumb + size;
			const cell = active ? (grab !== undefined ? "█" : "┃") : "│";
			const glyph = view.theme?.fg(active && maximum ? "accent" : "muted", cell) ?? cell;
			lines[top + i] = text + " ".repeat(Math.max(0, column - visibleWidth(text))) + glyph;
		}
		return lines;
	}
	function mouse(event: TuiMouseEvent, scroll: (offset: number) => void): TuiMouseEventResult | undefined {
		const y = event.y - top;
		const inside = column >= 1 && event.x === column && y >= 0 && y < height;
		if (event.type === "wheel") return;
		// Never intercept a text selection that crosses the last column.
		if (grab === undefined && (event.type === "drag" || event.type === "release")) return;
		if (event.type === "release" && grab !== undefined) {
			grab = undefined;
			return { handled: true, render: true };
		}
		if (event.type === "press") {
			grab = undefined;
			if (!inside || event.button !== "left") return;
			if (!maximum) return { handled: true };
			if (y >= thumb && y < thumb + size) {
				grab = y - thumb;
				return { handled: true, capture: true, render: true };
			}
			grab = Math.floor(size / 2);
		} else if (event.type !== "drag" || grab === undefined) return inside ? { handled: true } : undefined;
		const travel = height - size;
		if (travel > 0) scroll(Math.round((maximum * Math.max(0, Math.min(travel, y - grab))) / travel));
		else if (y !== 0) scroll(y < 0 ? 0 : maximum);
		return { handled: true, capture: true, render: true };
	}
	return { paint, mouse, selection, reset };
}
