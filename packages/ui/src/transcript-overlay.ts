/**
 * Interactive read-only transcript overlay for Subagent/Discuss detail views.
 * Wraps the shared TranscriptViewComponent so all conversation surfaces use
 * the same fold/visibility/renderer/click rules; adds a title rule, truthful
 * scroll indicators, and keyboard/mouse scrolling. Escape close is handled by
 * the shell overlay host (or onClose when used standalone).
 */
import {
	type Component,
	isKeyRelease,
	matchesKey,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { I18n } from "./i18n.ts";
import { type ColorMode, createStyler } from "./style.ts";
import { fitLine, truncateToWidth, visibleWidth } from "./text.ts";
import type { ThemeTokens } from "./tokens.ts";
import type { TranscriptDocument } from "./transcript-model.ts";
import { TranscriptViewComponent } from "./transcript-view.ts";

export interface TranscriptOverlayOptions {
	readonly title: string;
	readonly subtitle?: string;
	readonly document: TranscriptDocument;
	readonly height: number;
	readonly tokens: ThemeTokens;
	readonly i18n: I18n;
	readonly colorMode?: ColorMode;
	readonly maxDetailLines?: number;
	readonly showThinking?: boolean;
	readonly onClose?: () => void;
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

export class TranscriptOverlayComponent implements Component {
	private readonly transcript: TranscriptViewComponent;
	private readonly title: string;
	private readonly subtitle?: string;
	private readonly height: number;
	private readonly styler: ReturnType<typeof createStyler>;
	private readonly i18n: I18n;
	private readonly onClose?: () => void;
	private scrollOffset = 0;
	private lastContentLines = 0;
	private lastContentHeight = 1;
	private lastHeaderCount = 1;

	constructor(options: TranscriptOverlayOptions) {
		this.title = options.title;
		this.subtitle = options.subtitle;
		this.height = Math.max(4, Math.floor(options.height));
		this.i18n = options.i18n;
		this.onClose = options.onClose;
		this.styler = createStyler(options.tokens, options.colorMode);
		this.transcript = new TranscriptViewComponent({
			document: options.document,
			tokens: options.tokens,
			i18n: options.i18n,
			...(options.colorMode ? { colorMode: options.colorMode } : {}),
			maxDetailLines: options.maxDetailLines ?? 40,
			...(options.showThinking !== undefined ? { showThinking: options.showThinking } : {}),
		});
	}

	getTranscript(): TranscriptViewComponent {
		return this.transcript;
	}

	private headerLines(width: number): string[] {
		const w = Math.max(1, Math.floor(width));
		const titleRaw = truncateToWidth(this.title, Math.max(1, w - 4));
		const left = `─ ${titleRaw} `;
		const fill = Math.max(0, w - visibleWidth(left));
		const ruleStyled =
			this.styler.fg("borderMuted", "─ ") +
			this.styler.fg("accent", titleRaw, { bold: true }) +
			this.styler.fg("borderMuted", ` ${"─".repeat(fill)}`);
		const lines = [
			visibleWidth(ruleStyled) <= w
				? fitLine(ruleStyled, w)
				: fitLine(this.styler.fg("text", truncateToWidth(`${left}${"─".repeat(fill)}`, w)), w),
		];
		if (this.subtitle) {
			const raw = truncateToWidth(this.subtitle, w);
			lines.push(fitLine(this.styler.fg("muted", raw), w));
		}
		return lines;
	}

	render(width: number): readonly string[] {
		const w = Math.max(1, Math.floor(width));
		const header = this.headerLines(w);
		this.lastHeaderCount = header.length;
		const contentHeight = Math.max(1, this.height - header.length - 1);
		this.lastContentHeight = contentHeight;
		const content = [...this.transcript.render(w)];
		this.lastContentLines = content.length;
		const maxScroll = Math.max(0, content.length - contentHeight);
		this.scrollOffset = clamp(this.scrollOffset, 0, maxScroll);
		const start = this.scrollOffset;
		const end = Math.min(content.length, start + contentHeight);
		const visible = content.slice(start, end);
		while (visible.length < contentHeight) visible.push(" ".repeat(w));
		const above = start;
		const below = Math.max(0, content.length - end);
		const baseHint = this.i18n.t("transcript.overlay_hint");
		const scrollInfo = above > 0 || below > 0 ? ` · ↑${above} ↓${below}` : "";
		const footer = truncateToWidth(`${baseHint}${scrollInfo}`, w);
		return [
			...header,
			...visible.map((line) => (visibleWidth(line) > w ? fitLine(truncateToWidth(line, w), w) : line)),
			fitLine(this.styler.fg("muted", footer, { dim: true }), w),
		].slice(0, this.height);
	}

	handleInput(data: string): void {
		if (isKeyRelease(data)) return;
		if (matchesKey(data, "escape")) {
			this.onClose?.();
			return;
		}
		const maxScroll = Math.max(0, this.lastContentLines - this.lastContentHeight);
		const page = Math.max(1, this.lastContentHeight - 1);
		if (matchesKey(data, "up") || data === "k") this.scrollOffset = clamp(this.scrollOffset - 1, 0, maxScroll);
		else if (matchesKey(data, "down") || data === "j") this.scrollOffset = clamp(this.scrollOffset + 1, 0, maxScroll);
		else if (matchesKey(data, "pageUp")) this.scrollOffset = clamp(this.scrollOffset - page, 0, maxScroll);
		else if (matchesKey(data, "pageDown")) this.scrollOffset = clamp(this.scrollOffset + page, 0, maxScroll);
		else if (matchesKey(data, "home")) this.scrollOffset = 0;
		else if (matchesKey(data, "end")) this.scrollOffset = maxScroll;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const maxScroll = Math.max(0, this.lastContentLines - this.lastContentHeight);
		if (event.type === "wheel" && event.wheelDelta) {
			const delta = event.wheelDelta < 0 ? -1 : 1;
			this.scrollOffset = clamp(this.scrollOffset + delta, 0, maxScroll);
			return { handled: true, render: true };
		}
		if (event.type === "click" && event.button === "left") {
			const childEvent = { ...event, y: event.y - this.lastHeaderCount + this.scrollOffset } as TuiMouseEvent;
			if (childEvent.y < 0 || childEvent.y >= this.lastContentLines) return undefined;
			const result = this.transcript.handleMouse(childEvent);
			if (result?.handled) {
				this.scrollOffset = clamp(this.scrollOffset, 0, maxScroll);
				return { handled: true, render: true };
			}
		}
		return undefined;
	}

	invalidate(): void {
		this.transcript.invalidate();
	}
}
