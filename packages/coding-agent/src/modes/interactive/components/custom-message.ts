import type { TextContent } from "@earendil-works/pi-ai";
import type { Component } from "@earendil-works/pi-tui";
import {
	Box,
	Container,
	Markdown,
	type MarkdownTheme,
	MouseRegion,
	Spacer,
	Text,
	TruncatedText,
} from "@earendil-works/pi-tui";
import type { MarkdownTransformer, MessageRenderer } from "../../../core/extensions/types.ts";
import type { CustomMessage } from "../../../core/messages.ts";
import { getMarkdownTheme, theme } from "../theme/theme.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";

function customMessageContentText(message: CustomMessage<unknown>): string {
	if (typeof message.content === "string") return message.content;
	return message.content
		.filter((c): c is TextContent => c.type === "text")
		.map((c) => c.text)
		.join("\n");
}

function isReturnPayload(parsed: unknown): boolean {
	if (!parsed || typeof parsed !== "object") return false;
	const row = parsed as Record<string, unknown>;
	return (
		!!row.physgo_return ||
		((row.task_mode === "evidence" || row.task_mode === "artifact") &&
			typeof row.status === "string" &&
			typeof row.verdict === "string")
	);
}

/** Hide a subagent return envelope from the notification preview; the raw session keeps it. */
function customMessageDisplayText(message: CustomMessage<unknown>, text: string): string {
	if (message.customType !== "subagent-result") return text;
	let cleaned = text.replace(/```(?:json)?[ \t]*\r?\n?([\s\S]*?)```/g, (whole, body) => {
		try {
			const parsed = JSON.parse(String(body ?? "").trim());
			if (isReturnPayload(parsed)) return "";
		} catch {
			// Not the return envelope; keep ordinary code blocks visible.
		}
		return whole;
	});
	// The direct (unwrapped) form is also accepted by the worker. Only strip
	// a complete typed payload, leaving ordinary JSON examples untouched.
	const offset = cleaned.indexOf("\n\n");
	if (offset >= 0) {
		const excerpt = cleaned.slice(offset + 2).trim();
		try {
			if (isReturnPayload(JSON.parse(excerpt))) cleaned = cleaned.slice(0, offset);
		} catch {
			// Pi caps the excerpt at 320 characters. A direct envelope can lose
			// its closing brace. Match its mode plus a result field, not arbitrary JSON.
			const fragment = excerpt.replace(/^```(?:json)?\s*/i, "");
			if (
				fragment.startsWith("{") &&
				fragment.endsWith("…") &&
				/"task_mode"\s*:\s*"(?:artifact|evidence)"/.test(fragment) &&
				/"(?:verdict|status)"\s*:\s*"/.test(fragment)
			)
				cleaned = cleaned.slice(0, offset);
		}
	}
	// Notification excerpts can cut an envelope mid-JSON; drop only that trailing fragment.
	cleaned = cleaned
		.replace(/```(?:json)?[ \t]*\r?\n?\{\s*"physgo_return"[\s\S]*$/i, "")
		.replace(/\{\s*"physgo_return"\s*:[\s\S]*$/i, "");
	return cleaned.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Transcript backgrounds are reserved: user input owns its gray panel, normal custom
 * messages are transparent, and only subagent results use state panels (green/red).
 */
function customMessageBackgroundToken(
	message: CustomMessage<unknown>,
	text = customMessageContentText(message),
): "toolSuccessBg" | "toolErrorBg" | undefined {
	if (message.customType !== "subagent-result") return undefined;
	const details =
		typeof message.details === "object" && message.details !== null
			? (message.details as Record<string, unknown>)
			: {};
	const failureValues = new Set(["fail", "failed", "error", "aborted", "needs_revision", "cancelled", "interrupted"]);
	const value = (key: string): string => {
		const raw = details[key];
		return typeof raw === "string" ? raw.toLowerCase() : "";
	};
	const acceptance =
		typeof details.acceptance === "object" && details.acceptance !== null
			? (details.acceptance as Record<string, unknown>)
			: undefined;
	const failed =
		details.failed === true ||
		failureValues.has(value("verdict")) ||
		failureValues.has(value("status")) ||
		failureValues.has(value("hostStatus")) ||
		failureValues.has(value("acceptanceVerdict")) ||
		(typeof acceptance?.verdict === "string" && failureValues.has(acceptance.verdict.toLowerCase())) ||
		(typeof details.error === "string" && details.error.trim().length > 0) ||
		/(?:verdict|status|hostStatus)\s*[:=]\s*"?\s*(fail|failed|error|aborted|needs_revision|cancelled|interrupted)\b/i.test(
			text,
		) ||
		/"(?:verdict|status|hostStatus)"\s*:\s*"(fail|failed|error|aborted|needs_revision|cancelled|interrupted)"/i.test(
			text,
		);
	return failed ? "toolErrorBg" : "toolSuccessBg";
}

/**
 * Component that renders a custom message entry from extensions.
 * Uses distinct styling to differentiate from user messages.
 */
export class CustomMessageComponent extends Container {
	private message: CustomMessage<unknown>;
	private customRenderer?: MessageRenderer;
	private box: Box;
	private customComponent?: Component;
	private markdownTheme: MarkdownTheme;
	private _expanded = false;
	private outputPad: number;
	private markdownTransformers: readonly MarkdownTransformer[];
	private messageId?: string;
	private timestamp?: string;

	constructor(
		message: CustomMessage<unknown>,
		customRenderer?: MessageRenderer,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
	) {
		super();
		this.message = message;
		this.customRenderer = customRenderer;
		this.markdownTheme = markdownTheme;
		this.outputPad = outputPad;
		this.markdownTransformers = markdownTransformers;
		this.messageId = messageId;
		this.timestamp = timestamp;

		this.addChild(new Spacer(1));

		// Default box has no background unless the message carries a state (subagent result green/red).
		this.box = new Box(1, message.customType === "subagent-result" ? 0 : 1);

		this.rebuild();
	}

	setExpanded(expanded: boolean): void {
		if (this._expanded !== expanded) {
			this._expanded = expanded;
			this.rebuild();
		}
	}

	setOutputPad(outputPad: number): void {
		if (this.outputPad !== outputPad) {
			this.outputPad = outputPad;
			this.rebuild();
		}
	}

	override invalidate(): void {
		super.invalidate();
		this.rebuild();
	}

	private rebuild(): void {
		// Remove previous content component
		if (this.customComponent) {
			this.removeChild(this.customComponent);
			this.customComponent = undefined;
		}
		this.removeChild(this.box);

		const rawText = customMessageContentText(this.message);
		const text = customMessageDisplayText(this.message, rawText);
		const bgToken = customMessageBackgroundToken(this.message, rawText);

		// Try custom renderer first - it handles its own styling, wrapped in the state background.
		if (this.customRenderer) {
			try {
				const component = this.customRenderer(
					this.message,
					{ expanded: this._expanded, outputPad: this.outputPad, keyText, keyHint },
					theme,
				);
				if (component) {
					if (bgToken) {
						const wrapper = new Box(0, 0, (t) => theme.bg(bgToken, t));
						wrapper.addChild(component);
						this.customComponent = wrapper;
						this.addChild(wrapper);
					} else {
						this.customComponent = component;
						this.addChild(component);
					}
					return;
				}
			} catch {
				// Fall through to default rendering
			}
		}

		// Only host completion receipts have this shape. Older custom messages keep their original display.
		const details = this.message.details as Record<string, unknown> | undefined;
		const alias = details?.alias;
		const receipt =
			this.message.customType === "subagent-result" &&
			details?.untrusted === true &&
			typeof alias === "string" &&
			/^[\w.-]{1,80}$/.test(alias) &&
			(details.terminal === "completed" || details.terminal === "failed");
		this.addChild(this.box);
		this.box.clear();
		this.box.setBgFn(!receipt && bgToken ? (t) => theme.bg(bgToken, t) : undefined);
		this.box.setPaddingX(this.outputPad);

		if (receipt) {
			const failed = details.terminal === "failed";
			const review =
				!failed &&
				(bgToken === "toolErrorBg" ||
					details.reviewRequired === true ||
					/\[subagent-result [\w.-]+ · verdict=(?:warning|needs_revision)\b/.test(rawText));
			const status = failed ? "Failed" : review ? "Completed · Review needed" : "Completed";
			const dot = theme.fg(failed ? "error" : review ? "warning" : "success", "●");
			const key = keyText("app.tools.expand");
			const label =
				dot +
				" " +
				theme.bold(alias) +
				" · " +
				status +
				theme.fg("dim", " · Untrusted " + (this._expanded ? "▾" : "▸") + (key ? " " + key : ""));
			this.box.addChild(
				new MouseRegion(new TruncatedText(label), (event) => {
					if (event.type !== "click" || event.button !== "left") return undefined;
					this.setExpanded(!this._expanded);
					return { handled: true };
				}),
			);
			if (!this._expanded) return;
		} else {
			const label = theme.fg("customMessageLabel", `\x1b[1m[${this.message.customType}]\x1b[22m`);
			this.box.addChild(new Text(label, 0, 0));
			this.box.addChild(new Spacer(1));
		}

		this.box.addChild(
			new Markdown(
				text,
				0,
				0,
				this.markdownTheme,
				{ color: (text: string) => theme.fg("customMessageText", text) },
				{
					transform: createMarkdownTransform(
						"custom",
						() => false,
						this.markdownTransformers,
						this.messageId,
						this.timestamp,
					),
				},
			),
		);
	}
}
