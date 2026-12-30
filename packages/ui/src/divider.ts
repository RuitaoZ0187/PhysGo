/**
 * Shared PhysGo horizontal split divider for subagent detail and Discuss panel.
 * Quiet one-line rule with a centered grip/dot; active (focused/dragging) uses accent.
 * Uses only ●/○ status glyphs; no extra icon fonts.
 */
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export interface SplitDividerOptions {
	label: string;
	active?: boolean;
	dragging?: boolean;
}

export function renderSplitDivider(width: number, theme: any, options: SplitDividerOptions): string {
	const w = Math.max(1, Math.floor(width));
	const active = Boolean(options.active || options.dragging);
	const dotColor = active ? "accent" : "dim";
	const lineColor = active ? "accent" : "borderMuted";
	const labelColor = active ? "accent" : "dim";
	const label = ` ${options.label}`;
	const corePlain = `●${label}`;
	const coreWidth = visibleWidth(corePlain);
	if (w < coreWidth + 4) {
		return truncateToWidth(theme.fg(lineColor, "─".repeat(w)), w, "");
	}
	const sideTotal = Math.max(0, w - coreWidth - 2);
	const left = Math.floor(sideTotal / 2);
	const right = sideTotal - left;
	const dot = theme.fg(dotColor, "●");
	const text = theme.fg(labelColor, label);
	const line = (n: number) => theme.fg(lineColor, "─".repeat(n));
	return truncateToWidth(`${line(left)} ${dot}${text} ${line(right)}`, w, "");
}
