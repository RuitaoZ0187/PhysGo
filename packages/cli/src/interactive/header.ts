// Adapted from pi-open-tui 0.4.10. See licenses/pi-open-tui-MIT.txt.
import type { AgentSession, Theme } from "@earendil-works/pi-coding-agent";
import { scopedTheme, slotFg } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { readBuildInfo, VERSION } from "../main.ts";
import { formatPhysgoCwd } from "./footer.ts";
import { padRight, truncateToWidth } from "./utils.ts";

/** Match the installed candidate without its packaging date or rebuild suffix. */
export function headerVersion(version: string, buildId?: string) {
	const candidate = buildId?.match(/^(\d+\.\d+\.\d+)-(rc\d+)(?:[.-]|$)/);
	return candidate && candidate[1] === version ? candidate[1] + "-" + candidate[2] : "v" + version;
}
const title = "PhysGo " + headerVersion(VERSION, readBuildInfo()?.buildId);

function borderLine(
	left: string,
	label: string,
	right: string,
	width: number,
	paint: (text: string) => string,
	labelPaint: (text: string) => string = paint,
): string {
	if (width <= 1) return "";
	if (width < 8 || label.length === 0) {
		return paint(truncateToWidth(left + "─".repeat(Math.max(0, width - 2)) + right, width, ""));
	}
	const before = "─ ";
	const after = " ";
	if (label.length + 5 > width) label = "PhysGo";
	const fill = Math.max(0, width - 2 - before.length - label.length - after.length);
	return `${paint(left)}${paint(before)}${labelPaint(label)}${paint(after + "─".repeat(fill))}${paint(right)}`;
}

function boxedLine(content: string, width: number, paint: (text: string) => string): string {
	if (width <= 2) return truncateToWidth(content, width, "");
	return `${paint("│")}${padRight(content, width - 2)}${paint("│")}`;
}

/** Large pixel-font PhysGo wordmark (PHYSGO): 5x7 glyphs rendered with half blocks in 4 lines. */
export const PHYSGO_WORDMARK = [
	"█▀▀▀▄ █   █ █   █ ▄▀▀▀▀ ▄▀▀▀▀ ▄▀▀▀▄",
	"█▄▄▄▀ █▄▄▄█  ▀▄▀  ▀▄▄▄  █ ▄▄▄ █   █",
	"█     █   █   █       █ █   █ █   █",
	"▀     ▀   ▀   ▀   ▀▀▀▀   ▀▀▀▀  ▀▀▀ ",
] as const;

/** Compact 2-line icon fallback for narrow headers. */
export const PHYSGO_ICON_LINES = ["▄▀█▀▄", "▀▄█▄▀"] as const;

export function paintPhysGoIcon(
	theme: { fg(color: string, text: string): string },
	line: (typeof PHYSGO_ICON_LINES)[number],
): string {
	return slotFg(theme as never, "header.icon", line);
}

/** Width of the prefix "PHYS" in the 35-cell wordmark (six 5-wide glyphs + five 1-cell gaps). */
const WORDMARK_SUFFIX_START = PHYSGO_WORDMARK[0].length - 2 * 5 - 1;

/** Two-tone wordmark: PHYS uses header.wordmark, GO uses the independent header.wordmarkGo slot. */
export function renderPhysGoWordmark(theme: { fg(color: string, text: string): string }): string[] {
	return PHYSGO_WORDMARK.map((line) => {
		const prefix = line.slice(0, WORDMARK_SUFFIX_START);
		const suffix = line.slice(WORDMARK_SUFFIX_START);
		return `${slotFg(theme as never, "header.wordmark", prefix)}${slotFg(theme as never, "header.wordmarkGo", suffix)}`;
	});
}

/** Compact PhysGo brand header: large pixel PHYSGO wordmark (or compact icon fallback) + model row. */
export class PhysGoHeader implements Component {
	private readonly session: () => AgentSession;
	private readonly colors: Theme;
	constructor(session: () => AgentSession, colors: Theme) {
		this.session = session;
		this.colors = colors;
	}
	render(width: number): string[] {
		const theme = scopedTheme(this.colors, "header");
		const paint = (s: string) => slotFg(theme as never, "header.border", s);
		const labelPaint = (s: string) => slotFg(theme as never, "header.title", s);
		const model = this.session().model?.id || this.session().model?.name || "/login · No model";
		const effort = this.session().thinkingLevel;
		const provider = this.session().model?.provider;
		const detail = [model, effort && effort !== "off" ? effort : undefined, provider].filter(Boolean).join(" · ");
		const cwd = this.session().sessionManager.getCwd();
		const workspace = cwd ? formatPhysgoCwd(cwd) : "";

		// Wordmark is 35 cells + 2 border/padding cells; keep it crisp when the host is narrow.
		if (width >= 39) {
			const logo = renderPhysGoWordmark(theme);
			const detailStyled = slotFg(
				theme as never,
				"header.model",
				truncateToWidth(detail, Math.max(1, width - 4), "…"),
			);
			const workspaceStyled = slotFg(
				theme as never,
				"header.workspace",
				truncateToWidth(workspace, Math.max(1, width - 4), "…"),
			);
			const top = borderLine("╭", title, "╮", width, paint, labelPaint);
			const bottom = borderLine("╰", "", "╯", width, paint);
			return [
				truncateToWidth(top, width, ""),
				...logo.map((line) => truncateToWidth(boxedLine(` ${line}`, width, paint), width, "")),
				truncateToWidth(boxedLine(` ${detailStyled}`, width, paint), width, ""),
				truncateToWidth(boxedLine(` ${workspaceStyled}`, width, paint), width, ""),
				truncateToWidth(bottom, width, ""),
			];
		}

		const icon = PHYSGO_ICON_LINES.map((line) => paintPhysGoIcon(theme, line));
		// Keep the compact fallback two-tone as well: PHYS uses header.brand, GO uses wordmarkGo.
		const brand = theme.bold(
			`${slotFg(theme as never, "header.brand", "PHYS")}${slotFg(theme as never, "header.wordmarkGo", "GO")}`,
		);
		if (width < 16) {
			return [truncateToWidth(`${icon[0]} ${brand}`, width, "")];
		}
		const detailStyled = slotFg(
			theme as never,
			"header.model",
			truncateToWidth(detail, Math.max(1, width - 14), "…"),
		);
		const workspaceStyled = slotFg(
			theme as never,
			"header.workspace",
			truncateToWidth(workspace, Math.max(1, width - 4), "…"),
		);
		const top = borderLine("╭", title, "╮", width, paint, labelPaint);
		const bottom = borderLine("╰", "", "╯", width, paint);
		const row1 = boxedLine(` ${icon[0]}  ${brand}`, width, paint);
		const row2 = boxedLine(` ${icon[1]}  ${detailStyled}`, width, paint);
		const row3 = boxedLine(` ${workspaceStyled}`, width, paint);
		return [
			truncateToWidth(top, width, ""),
			truncateToWidth(row1, width, ""),
			truncateToWidth(row2, width, ""),
			truncateToWidth(row3, width, ""),
			truncateToWidth(bottom, width, ""),
		];
	}

	invalidate(): void {}
}
