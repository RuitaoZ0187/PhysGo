import { Container, type TuiMouseEvent, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Theme } from "../theme/theme.ts";

export function dialogFrame(theme: Theme | undefined, width: number, title: string) {
	const columns = Math.max(1, width - 4);
	const edge = (line: string) => theme?.fg("borderAccent", line) ?? line;
	const titleText = truncateToWidth(` ${title} `, columns, "…");
	const label = theme?.bold(theme.fg("accent", titleText)) ?? titleText;
	const top = title
		? edge("╭─") + label + edge(`${"─".repeat(Math.max(0, width - 3 - visibleWidth(titleText)))}╮`)
		: edge(`╭${"─".repeat(Math.max(0, width - 2))}╮`);
	const bottom = edge(`╰${"─".repeat(Math.max(0, width - 2))}╯`);
	function line(raw: string, kind: "selected" | "locked" | "text" | "hint" | "title" | "error" = "text") {
		const text = truncateToWidth(raw, columns, "…");
		const padded = text + " ".repeat(Math.max(0, columns - visibleWidth(text)));
		if (!theme) return padded;
		if (kind === "selected") return theme.bg("selectedBg", theme.bold(theme.fg("text", padded)));
		if (kind === "title") return theme.bold(theme.fg("text", padded));
		return theme.fg(kind === "hint" ? "muted" : kind === "locked" ? "dim" : kind, padded);
	}
	function wrap(lines: string[]) {
		if (width < 5) return lines.map((l) => truncateToWidth(l, width, ""));
		return [top, ...lines.map((l) => edge("│ ") + l + edge(" │")), bottom];
	}
	return { columns, wrap, line };
}

/** Keep focus on the original selector and translate pointer coordinates into its content. */
export class FramedContainer extends Container {
	private readonly frameTitle: string;
	private readonly frameTheme: Theme | undefined;
	constructor(title: string, theme?: Theme) {
		super();
		this.frameTitle = title;
		this.frameTheme = theme;
	}

	override render(width: number): readonly string[] {
		if (width < 5) return super.render(width);
		const box = dialogFrame(this.frameTheme, width, this.frameTitle);
		return box.wrap(super.render(box.columns).map((line) => box.line(line)));
	}

	override handleMouse(event: TuiMouseEvent) {
		if (event.width < 5) return super.handleMouse(event);
		const { x, y, width, height } = event;
		if (x < 2 || x >= width - 2 || y < 1 || y >= height - 1) return undefined;
		return super.handleMouse({ ...event, x: x - 2, y: y - 1, width: width - 4, height: height - 2 });
	}
}
