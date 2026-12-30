// Adapted from pi-open-tui 0.4.10. See licenses/pi-open-tui-MIT.txt.
export interface IconGlyphs {
	done: string;
	deleted: string;
	/** Compact tool view: call marker and result gutter. */
	toolCall: string;
	toolResult: string;
}

/** PhysGo uses only the fixed safe glyph set (●/○/└ plus x for failed nested calls); no Nerd/emoji glyphs. */
export function resolveGlyphs(): IconGlyphs {
	return {
		done: "○",
		deleted: "x",
		toolCall: "●",
		toolResult: "└",
	};
}
