import type { AssistantMessage } from "@earendil-works/pi-ai";
import { type Component, Container, Markdown, type MarkdownTheme, Spacer, Text } from "@earendil-works/pi-tui";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import { getMarkdownTheme, theme } from "../theme/theme.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";
import { ThinkingBlockComponent } from "./thinking-block.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

/**
 * A Markdown block of the last update. The next update reuses it at the same position for the same kind of content, so
 * a streamed answer keeps the blocks it already rendered, also once the stream ends.
 */
interface MarkdownSlot {
	kind: "text";
	markdown: Markdown;
}

interface ThinkingTiming {
	startedAt?: number;
	durationMs?: number;
}

/**
 * Component that renders a complete assistant message.
 *
 * PhysGo thinking model: every thinking run renders as a collapsed summary row
 * (`● Thinking · <duration>` when finished), with a two-line live preview while streaming.
 * Clicking the summary row expands it; expanded content is not clickable.
 */
export class AssistantMessageComponent extends Container {
	private contentContainer: Container;
	private markdownTheme: MarkdownTheme;
	private outputPad: number;
	private markdownTransformers: readonly MarkdownTransformer[];
	private lastMessage?: AssistantMessage;
	private hasToolCalls = false;
	private isStreaming = false;
	private messageId?: string;
	private timestamp?: string;
	private markdownSlots: MarkdownSlot[] = [];
	private thinkingBlocks: ThinkingBlockComponent[] = [];
	private thinkingTimings = new Map<number, ThinkingTiming>();
	private zoneLines?: { source: readonly string[]; lines: string[] };
	private readonly suppressTerminalNotice: boolean;
	private thinkingHidden = false;

	constructor(
		message?: AssistantMessage,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
		suppressTerminalNotice = false,
	) {
		super();

		this.markdownTheme = markdownTheme;
		this.suppressTerminalNotice = suppressTerminalNotice;
		this.outputPad = outputPad;
		this.markdownTransformers = markdownTransformers;
		this.messageId = messageId;
		this.timestamp = timestamp;

		// Container for text/thinking content
		this.contentContainer = new Container();
		this.addChild(this.contentContainer);

		if (message) {
			this.updateContent(message);
		}
	}

	override invalidate(): void {
		super.invalidate();
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	setExpanded(expanded: boolean): void {
		for (const block of this.thinkingBlocks) block.setExpanded(expanded);
	}

	setThinkingHidden(hidden: boolean): void {
		if (this.thinkingHidden === hidden) return;
		this.thinkingHidden = hidden;
		if (this.lastMessage) this.updateContent(this.lastMessage, this.isStreaming);
	}

	setOutputPad(padding: number): void {
		this.outputPad = padding;
		// Markdown takes its padding at construction.
		this.markdownSlots = [];
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	override render(width: number): readonly string[] {
		const lines = super.render(width);
		if (this.hasToolCalls || lines.length === 0) {
			return lines;
		}

		// Container output is shared across frames; copy it once per change instead of mutating it.
		if (this.zoneLines?.source !== lines) {
			const zoned = [...lines];
			zoned[0] = OSC133_ZONE_START + zoned[0];
			zoned[zoned.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + zoned[zoned.length - 1];
			this.zoneLines = { source: lines, lines: zoned };
		}
		return this.zoneLines.lines;
	}

	/** Number of completed/streaming thinking runs in the current message (for turn summaries). */
	getThinkingCount(): number {
		return this.thinkingBlocks.length;
	}

	/** Number of visible assistant text blocks in the current message (for turn summaries). */
	getTextBlockCount(): number {
		if (!this.lastMessage) return 0;
		return this.lastMessage.content.filter((content) => content.type === "text" && content.text.trim()).length;
	}

	isInterrupted(): boolean {
		return this.lastMessage?.stopReason === "aborted";
	}

	/** Failed and interrupted replies belong to the folded process. */
	hasError(): boolean {
		return this.lastMessage?.stopReason === "error" || this.isInterrupted();
	}

	/** The public explanation attached to a question is part of the dialogue, even with other calls. */
	hasQuestionContext(): boolean {
		return (
			this.hasToolCalls &&
			!this.hasError() &&
			this.lastMessage?.content.some((part) => part.type === "toolCall" && part.name === "ask_user_question") ===
				true &&
			this.getTextBlockCount() > 0
		);
	}

	/** Whether this message is a completed final reply (not a tool-use/intermediate message). */
	isFinalAnswer(): boolean {
		if (!this.lastMessage) return false;
		if (this.hasError()) return false;
		if (this.lastMessage.stopReason === "toolUse") return false;
		return !this.hasToolCalls;
	}

	/**
	 * Split this final message's thinking runs from its answer text so turn folding can move
	 * the last thinking into the Process group and keep only the final answer visible.
	 */
	splitThinkingForFold(): { process: AssistantMessageComponent; final: AssistantMessageComponent } | undefined {
		if (!this.lastMessage) return undefined;
		const content = this.lastMessage.content;
		// Keep non-contiguous thinking runs distinct; moving only thinking parts into one
		// consecutive list would merge runs separated by text/tool content.
		const runs: Array<Array<{ type: "thinking"; thinking: string }>> = [];
		let currentRun: Array<{ type: "thinking"; thinking: string }> = [];
		const flushRun = () => {
			if (currentRun.length > 0) runs.push(currentRun);
			currentRun = [];
		};
		for (const part of content) {
			if (part.type === "thinking") {
				const thinking = String(part.thinking ?? "").trim();
				if (thinking) currentRun.push({ type: "thinking", thinking: part.thinking });
				else flushRun();
			} else {
				flushRun();
			}
		}
		flushRun();
		if (runs.length === 0) return undefined;
		const processContent: AssistantMessage["content"] = [];
		for (let runIndex = 0; runIndex < runs.length; runIndex++) {
			if (runIndex > 0) processContent.push({ type: "text", text: "" });
			processContent.push(...runs[runIndex]!);
		}
		const rest = content.filter((part) => part.type !== "thinking");
		// Keep the original stopReason so failed/truncated thinking stays red; suppress only
		// the terminal diagnostic text (owned by the final node) via the last constructor flag.
		const processMessage: AssistantMessage = { ...this.lastMessage, content: processContent };
		const finalMessage: AssistantMessage = { ...this.lastMessage, content: rest };
		const process = new AssistantMessageComponent(
			processMessage,
			this.markdownTheme,
			this.outputPad,
			this.markdownTransformers,
			this.messageId,
			this.timestamp,
			true,
		);
		// Preserve live timing and per-run expanded state collected before folding.
		process.thinkingHidden = this.thinkingHidden;
		process.thinkingTimings = new Map(this.thinkingTimings);
		process.updateContent(processMessage, false);
		const previousExpanded = this.thinkingBlocks.map((block) => block.isExpanded());
		process.thinkingBlocks.forEach((block, index) => {
			block.setExpanded(previousExpanded[index] ?? false);
		});
		const final = new AssistantMessageComponent(
			finalMessage,
			this.markdownTheme,
			this.outputPad,
			this.markdownTransformers,
			this.messageId,
			this.timestamp,
		);
		return { process, final };
	}

	updateContent(message: AssistantMessage, isStreaming = false): void {
		this.lastMessage = message;
		this.isStreaming = isStreaming;

		// Preserve user-clicked thinking expansion across re-renders/invalidations.
		const previousThinkingExpanded = this.thinkingBlocks.map((block) => block.isExpanded());
		// Clear content container
		this.contentContainer.clear();
		this.thinkingBlocks = [];
		const previousSlots = this.markdownSlots;
		this.markdownSlots = [];
		const markdownBlock = (text: string, create: () => Markdown): Markdown => {
			const slot = previousSlots[this.markdownSlots.length];
			const markdown = slot?.kind === "text" ? slot.markdown : create();
			markdown.setText(text);
			this.markdownSlots.push({ kind: "text", markdown });
			return markdown;
		};

		// Spacers are added lazily, right before the next visible content block. This puts a blank
		// line before the first visible block and after each visible thinking run that is followed
		// by more visible content, while hidden thinking runs without a label contribute nothing.
		let needsSpacer = true;
		const addVisibleChild = (child: Component) => {
			if (needsSpacer) {
				this.contentContainer.addChild(new Spacer(1));
				needsSpacer = false;
			}
			this.contentContainer.addChild(child);
		};

		// A failed/aborted message colors every thinking summary dot red.
		const failed =
			message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "length";

		// Render content in order
		let thinkingRunIndex = 0;
		for (let i = 0; i < message.content.length; i++) {
			const content = message.content[i];
			if (content.type === "text" && content.text.trim()) {
				// Assistant text messages with no background - trim the text
				// Set paddingY=0 to avoid extra spacing before tool executions
				const text = content.text.trim();
				addVisibleChild(
					markdownBlock(
						text,
						() =>
							new Markdown(text, this.outputPad, 0, this.markdownTheme, undefined, {
								transform: createMarkdownTransform(
									"assistant",
									() => this.isStreaming,
									this.markdownTransformers,
									this.messageId,
									this.timestamp,
								),
							}),
					),
				);
			} else if (content.type === "thinking") {
				const thinkingBlocks: string[] = [];
				let endIndex = i;
				for (; endIndex < message.content.length; endIndex++) {
					const thinkingContent = message.content[endIndex];
					if (thinkingContent.type !== "thinking") break;
					const thinking = thinkingContent.thinking.trim();
					if (thinking) thinkingBlocks.push(thinking);
				}
				i = endIndex - 1;

				if (thinkingBlocks.length === 0) {
					continue;
				}

				const runIndex = thinkingRunIndex++;
				const timing = this.thinkingTimings.get(runIndex) ?? {};
				if (isStreaming && timing.startedAt === undefined) timing.startedAt = Date.now();
				// A thinking run ends when streaming finishes or when later text/tool content appears.
				const ended =
					!isStreaming ||
					message.content
						.slice(endIndex)
						.some(
							(later) =>
								later.type === "text" ||
								later.type === "toolCall" ||
								(later.type === "thinking" && later.thinking.trim()),
						);
				if (ended && timing.startedAt !== undefined && timing.durationMs === undefined) {
					timing.durationMs = Math.max(0, Date.now() - timing.startedAt);
				}
				this.thinkingTimings.set(runIndex, timing);

				const thinking = thinkingBlocks.join("\n\n");
				const block = new ThinkingBlockComponent({
					thinking,
					streaming: isStreaming && !ended,
					durationMs: timing.durationMs,
					expanded: previousThinkingExpanded[runIndex] ?? false,
					failed,
					markdownTheme: this.markdownTheme,
					outputPad: this.outputPad,
					markdownTransformers: this.markdownTransformers,
					messageId: this.messageId,
					timestamp: this.timestamp,
				});
				this.thinkingBlocks.push(block);
				if (this.thinkingHidden) continue;
				addVisibleChild(block);
				// Add spacing only when another visible assistant content block follows.
				// This avoids a superfluous blank line before separately-rendered tool execution blocks.
				needsSpacer = true;
			}
		}

		// Check if incomplete/failed - show after partial content.
		// For aborted/error tool calls, tool execution components show the error.
		// Length stops can happen before a tool call is complete, so surface them here too.
		const hasToolCalls = message.content.some((c) => c.type === "toolCall");
		this.hasToolCalls = hasToolCalls;
		if (this.suppressTerminalNotice) {
			return;
		}
		if (message.stopReason === "length") {
			this.contentContainer.addChild(new Spacer(1));
			this.contentContainer.addChild(
				new Text(theme.fg("error", "Response was truncated before completion."), this.outputPad, 0),
			);
		} else if (!hasToolCalls) {
			if (message.stopReason === "aborted") {
				const abortMessage =
					message.errorMessage && message.errorMessage !== "Request was aborted"
						? message.errorMessage
						: "Operation aborted";
				this.contentContainer.addChild(new Spacer(1));
				this.contentContainer.addChild(new Text(theme.fg("error", abortMessage), this.outputPad, 0));
			} else if (message.stopReason === "error") {
				const errorMsg = message.errorMessage || "Unknown error";
				this.contentContainer.addChild(new Spacer(1));
				this.contentContainer.addChild(new Text(theme.fg("error", `Error: ${errorMsg}`), this.outputPad, 0));
			}
		}
	}
}
