import type { Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { PreviewSearch, searchHints } from "@physgo/ui/context-search";

/** The shared preview matcher only receives sanitized, displayable lines. */
export function contextSearch(theme: Theme) {
	const search = new PreviewSearch();
	return {
		clear: () => search.clear(),
		get shown() {
			return search.prompt.shown;
		},
		input(key: string, scroll: number) {
			if (search.prompt.editing) {
				if (
					key.length <= 1024 &&
					(!/[\p{Cc}\p{Cf}]/u.test(key) ||
						matchesKey(key, "escape") ||
						matchesKey(key, "enter") ||
						matchesKey(key, "backspace") ||
						matchesKey(key, "left") ||
						matchesKey(key, "right") ||
						matchesKey(key, "home") ||
						matchesKey(key, "end"))
				) {
					if (!/[\p{Cc}\p{Cf}]/u.test(key) && key.length + search.prompt.query.length > 256) return true;
					search.handlePromptKey(key);
				}
				return true;
			}
			if (key === "/") {
				search.edit(scroll);
				return true;
			}
			if (key === "n" || key === "N") return search.step(key === "n" ? 1 : -1);
			return false;
		},
		render(lines: readonly string[], width: number, rows: number, scroll: number, copy = "Copy") {
			const reveal = search.sync(lines);
			const top =
				search.prompt.shown && rows >= 8
					? search.promptLines(theme, Math.max(1, width - 4)).map((s) => (s ? `  ${s}` : s))
					: [];
			const hint = searchHints(search.prompt, ["C", copy])
				.map(([key, label]) => theme.fg("muted", key) + theme.fg("dim", ` ${label}`))
				.join(theme.fg("dim", " · "));
			return {
				offset: (page: number) => (reveal === undefined ? scroll : Math.max(0, reveal - Math.min(2, page - 1))),
				top,
				hint,
			};
		},
		highlight(line: string, index: number) {
			if (!search.matches.length) return line;
			if (typeof theme.inverse === "function" && typeof theme.underline === "function")
				return search.highlight(theme, line, index);
			return search.matches[search.current ?? 0]?.segments.some((s) => s.row === index)
				? theme.fg("warning", line)
				: line;
		},
	};
}
