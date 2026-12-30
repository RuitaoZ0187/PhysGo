import { Markdown, type MarkdownTheme, truncateToWidth, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import { theme } from "../theme/theme.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";

const CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
const ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[@-_])/g;

/** Last `count` non-empty logical lines of thinking text, sanitized for terminal display. */
export function thinkingPreviewLines(thinking: string, count = 2): string[] {
	const cleaned = thinking
		.replace(ANSI_RE, "")
		.replace(CONTROL_RE, "")
		.replace(/\r\n?/g, "\n")
		.replace(/\t/g, "   ");
	const lines = cleaned
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	return lines.slice(-Math.max(1, count));
}

export function formatThinkingDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const totalSeconds = Math.floor(ms / 1000);
	const minutes = Math.floor(totalSeconds / 60);
	return `${minutes}m ${totalSeconds % 60}s`;
}

export interface ThinkingBlockOptions {
	thinking: string;
	streaming: boolean;
	durationMs?: number;
	expanded?: boolean;
	/** Whole message ended with an error or abort; overrides the completed dot color. */
	failed?: boolean;
	markdownTheme: MarkdownTheme;
	outputPad?: number;
	markdownTransformers?: readonly MarkdownTransformer[];
	messageId?: string;
	timestamp?: string;
}

/**
 * PhysGo thinking display:
 * - streaming: `● Thinking` + up to two latest reasoning lines;
 * - finished: `● Thinking · <duration>` collapsed by default, click to expand;
 * - expanded content is rendered as thinking Markdown and is not clickable.
 */
export class ThinkingBlockComponent {
	private thinking: string;
	private streaming: boolean;
	private durationMs?: number;
	private expanded: boolean;
	private failed: boolean;
	private readonly markdown: Markdown;
	private readonly outputPad: number;

	constructor(options: ThinkingBlockOptions) {
		this.thinking = options.thinking;
		this.streaming = options.streaming;
		this.durationMs = options.durationMs;
		this.expanded = options.expanded ?? false;
		this.failed = options.failed ?? false;
		this.outputPad = options.outputPad ?? 1;
		this.markdown = new Markdown(
			options.thinking,
			this.outputPad,
			0,
			options.markdownTheme,
			{
				color: (text: string) => theme.fg("thinkingText", text),
				italic: true,
			},
			{
				transform: createMarkdownTransform(
					"assistant-thinking",
					() => this.streaming,
					options.markdownTransformers ?? [],
					options.messageId,
					options.timestamp,
				),
			},
		);
	}

	update(thinking: string, streaming: boolean, durationMs?: number, failed = this.failed): void {
		if (this.thinking !== thinking) {
			this.thinking = thinking;
			this.markdown.setText(thinking);
		}
		if (this.streaming !== streaming || this.durationMs !== durationMs || this.failed !== failed) {
			this.streaming = streaming;
			this.durationMs = durationMs;
			this.failed = failed;
		}
		this.invalidate();
	}

	setExpanded(expanded: boolean): void {
		if (this.expanded === expanded) return;
		this.expanded = expanded;
		this.invalidate();
	}

	isExpanded(): boolean {
		return this.expanded;
	}

	invalidate(): void {
		this.markdown.invalidate();
	}

	private summaryLine(): string {
		// Status is carried by the dot: running = yellow dot + white text,
		// completed = green dot + gray text, failed/aborted = red dot + gray text.
		if (this.streaming) {
			const icon = theme.fg("warning", "●");
			const title = theme.fg("text", "Thinking");
			return `${icon} ${title}`;
		}
		const icon = this.failed ? theme.fg("error", "●") : theme.fg("success", "●");
		const title = theme.fg("dim", "Thinking");
		const duration = this.durationMs !== undefined && Number.isFinite(this.durationMs)
			? ` ${theme.fg("dim", "·")} ${theme.fg("dim", formatThinkingDuration(this.durationMs))}`
			: "";
		return `${icon} ${title}${duration}`;
	}

	render(width: number): readonly string[] {
		if (!this.thinking.trim()) return [];
		const safeWidth = Math.max(1, width);
		const lines: string[] = [truncateToWidth(this.summaryLine(), safeWidth, "…")];
		if (this.expanded) {
			for (const line of this.markdown.render(safeWidth)) {
				lines.push(truncateToWidth(line, safeWidth, "…"));
			}
			return lines;
		}
		if (this.streaming) {
			for (const line of thinkingPreviewLines(this.thinking, 2)) {
				const prefix = "  ";
				const body = truncateToWidth(line, Math.max(1, safeWidth - prefix.length), "…");
				lines.push(`${theme.fg("dim", prefix)}${theme.fg("thinkingText", body)}`);
			}
		}
		return lines;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		// Only the summary row toggles; expanded thinking content remains selectable.
		if (event.y !== 0) return undefined;
		this.setExpanded(!this.expanded);
		return { handled: true };
	}
}
