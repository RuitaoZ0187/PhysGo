import {
	type Component,
	Container,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";
import { formatThinkingDuration } from "./thinking-block.ts";

export interface TurnGroupStats {
	thinking: number;
	tools: number;
	text: number;
	/** Failed tools remain inspectable even when a later tool succeeds. */
	failed?: number;
	interrupted?: boolean;
	/** The turn ended without a valid final answer (error/aborted): red dot. */
	fatal?: boolean;
	durationMs?: number;
}

function formatSummary(stats: TurnGroupStats): string {
	const failed = stats.failed ?? 0;
	const separator = theme.fg("dim", " · ");
	const parts: string[] = [theme.fg("dim", "Process")];
	if (stats.interrupted) parts.push(theme.fg("error", "Interrupted"));
	if (stats.thinking > 0) parts.push(theme.fg("dim", `thinking ${stats.thinking}`));
	if (stats.tools > 0) parts.push(theme.fg("dim", `tools ${stats.tools}`));
	if (stats.text > 0) parts.push(theme.fg("dim", `text ${stats.text}`));
	if (stats.durationMs !== undefined && Number.isFinite(stats.durationMs)) {
		parts.push(theme.fg("dim", formatThinkingDuration(Math.max(0, stats.durationMs))));
	}
	if (failed > 0) parts.push(theme.fg("dim", `${failed} failed`));
	const dot = theme.fg(stats.fatal || stats.interrupted ? "error" : "success", "●");
	return `${dot} ${parts.join(separator)}`;
}

class FoldSummaryRow implements Component {
	private readonly label: () => string;
	private readonly onToggle: () => void;

	constructor(label: () => string, onToggle: () => void) {
		this.label = label;
		this.onToggle = onToggle;
	}

	render(width: number): readonly string[] {
		return [truncateToWidth(this.label(), Math.max(1, width), "…")];
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		this.onToggle();
		return { handled: true };
	}

	invalidate(): void {}
}

/**
 * Collapses a completed turn's process (thinking, tool calls, intermediate assistant text)
 * behind one summary row. The final assistant answer stays outside this group.
 *
 * Row click toggles the group only; Ctrl+O calls setExpanded() globally and also expands/collapses
 * inner thinking and tool rows.
 */
export class TurnFoldGroupComponent extends Container {
	private readonly summaryRow: FoldSummaryRow;
	private readonly content: Container;
	private readonly processChildren: readonly Component[];
	private readonly stats: TurnGroupStats;
	private expanded = false;

	constructor(children: readonly Component[], stats: TurnGroupStats) {
		super();
		this.processChildren = [...children];
		this.stats = { ...stats };
		this.content = new Container();
		this.summaryRow = new FoldSummaryRow(
			() => formatSummary(this.stats),
			() => this.toggle(),
		);
		this.addChild(this.summaryRow);
		this.addChild(this.content);
		this.applyExpanded(false);
	}

	setDurationMs(durationMs: number): void {
		this.stats.durationMs = durationMs;
		this.invalidate();
	}

	private applyExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.content.clear();
		if (expanded) {
			for (const child of this.processChildren) this.content.addChild(child);
		}
		this.invalidate();
	}

	toggle(): void {
		this.applyExpanded(!this.expanded);
	}

	/** Global Ctrl+O behavior: expand/collapse the group and propagate to inner rows. */
	setExpanded(expanded: boolean): void {
		for (const child of this.processChildren) {
			const candidate = child as { setExpanded?: (value: boolean) => void };
			if (typeof candidate.setExpanded === "function") candidate.setExpanded(expanded);
		}
		this.applyExpanded(expanded);
	}

	isExpanded(): boolean {
		return this.expanded;
	}

	getProcessChildren(): readonly Component[] {
		return this.processChildren;
	}
}
