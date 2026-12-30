import { type Component, ListScrollbar, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";
/** Windowed choices can occupy several rows each. Counters and details sit outside the track. */
export class SelectorRows implements Component {
	private rows: Component[] = [];
	private range?: { start: number; count: number; total: number };
	private readonly bar = new ListScrollbar((s, thumb) => theme.fg(thumb ? "scrollbarThumb" : "scrollbarTrack", s));
	private readonly selected: () => number;
	private readonly move: (index: number) => void;
	private readonly open?: (index: number) => void;
	constructor(selected: () => number, move: (index: number) => void, open?: (index: number) => void) {
		this.open = open;
		this.selected = selected;
		this.move = move;
	}
	clear() {
		this.rows = [];
		this.range = undefined;
	}
	addChild(c: Component) {
		this.rows.push(c);
	}
	window(start: number, count: number, total: number) {
		this.range = { start, count, total };
	}
	invalidate() {
		for (const c of this.rows) c.invalidate();
	}
	render(width: number) {
		const range = this.range;
		if (!range || range.count === 0 || width < 2) {
			this.bar.reset();
			return this.rows.flatMap((c) => c.render(width));
		}
		const rowIndices: number[] = [];
		const lines = this.rows.slice(0, range.count).flatMap((c, i) => {
			const part = c.render(width - 1);
			for (let row = 0; row < part.length; row++) rowIndices.push(range.start + i);
			return part;
		});
		this.bar.paint(lines, width, { ...range, rowIndices, top: 0, height: lines.length });
		return lines.concat(this.rows.slice(range.count).flatMap((c) => c.render(width)));
	}
	handleMouse(event: TuiMouseEvent) {
		return this.bar.handleMouse(event, this.selected(), this.move, this.open ?? this.move);
	}
}
