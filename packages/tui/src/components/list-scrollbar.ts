import { compositeTuiLine, type TuiMouseEvent, type TuiMouseEventResult } from "../tui.ts";

interface WindowRange {
	top: number;
	start: number;
	count: number;
	total: number;
	/** Rendered row count for multiline items. */
	height?: number;
	/** Absolute indices for nonuniform rows, e.g. wrapped model names. */
	rowIndices?: readonly number[];
}

/** Pi's centered selectors scroll by moving their cursor, without activating a row. */
export class ListScrollbar {
	private style: (glyph: string, thumb: boolean) => string;
	private bar?: {
		column: number;
		start: number;
		rowIndices?: readonly number[];
		top: number;
		height: number;
		thumb: number;
		size: number;
		count: number;
		total: number;
	};
	private drag?: { offset: number; y: number };
	constructor(style: (glyph: string, thumb: boolean) => string = (s) => s) {
		this.style = style;
	}
	reset() {
		this.bar = undefined;
		this.drag = undefined;
	}
	get dragging() {
		return this.drag !== undefined;
	}
	paint(lines: string[], width: number, { top, start, count, total, rowIndices, height = count }: WindowRange) {
		if (width < 2 || height < 1 || count < 1) {
			this.reset();
			return;
		}
		const overflow = count < total;
		if (!overflow) this.drag = undefined;
		const size = overflow ? Math.min(Math.max(1, height - 1), Math.max(2, Math.round((height * count) / total))) : 0;
		const thumb = overflow ? top + Math.round(((height - size) * start) / (total - count)) : top;
		this.bar = { column: width - 1, top, start, rowIndices, height, thumb, size, count, total };
		for (let row = top; row < top + height; row++) {
			const active = row >= thumb && row < thumb + size;
			const mark = active ? (this.drag ? "█" : "┃") : "│";
			lines[row] = compositeTuiLine(lines[row] ?? "", this.style(mark, active), width - 1, 1, width);
		}
	}
	handleMouse(
		event: TuiMouseEvent,
		selected: number,
		move: (index: number) => void,
		click?: (index: number) => void,
	): TuiMouseEventResult | undefined {
		const b = this.bar;
		if (!b) return;
		const inside = event.y >= b.top && event.y < b.top + b.height;
		const seek = (position: number) => {
			const range = Math.max(1, b.height - b.size);
			const index =
				position <= 0
					? 0
					: position >= range
						? b.total - 1
						: Math.round((position * (b.total - b.count)) / range) + Math.floor(b.count / 2);
			if (index !== selected) move(index);
		};
		if (this.drag && (event.type === "drag" || event.type === "release")) {
			const delta = event.screenY - this.drag.y;
			if (delta !== 0 || event.type === "drag") seek(this.drag.offset + delta);
			if (event.type === "release") this.drag = undefined;
			return { handled: true, render: true };
		}
		if (!inside) return;
		if (event.type === "wheel" && event.wheelDelta) {
			const index = Math.max(0, Math.min(b.total - 1, selected + Math.sign(event.wheelDelta)));
			if (index !== selected) move(index);
			return { handled: true, render: index !== selected };
		}
		if (event.button !== "left") return;
		if (event.x !== b.column) {
			if (!click || event.x < 0 || event.x > b.column || event.shift || event.ctrl || event.alt) return;
			// Let Pi synthesize clicks only after an unmoved press/release. A drag must never open an entry.
			if (event.type === "press") return { handled: true, focus: true };
			if (event.type !== "click") return;
			const row = event.y - b.top;
			const index = b.rowIndices?.[row] ?? b.start + Math.floor((row * b.count) / b.height);
			if (index >= b.start && index < b.start + b.count) click(index);
			return { handled: true, render: true };
		}
		if (!b.size || event.type === "click") return { handled: true };
		if (event.type === "press") {
			const hit = event.y >= b.thumb && event.y < b.thumb + b.size;
			const offset = hit ? b.thumb - b.top : event.y - b.top - Math.floor(b.size / 2);
			this.drag = { offset, y: event.screenY };
			if (!hit) seek(offset);
			return { handled: true, capture: true, render: true };
		}
	}
}
