import {
	type Component,
	type Focusable,
	matchesKey,
	ScrollView,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { scopedTheme, type Theme } from "./native-theme.ts";
import { clampCompactHeight } from "./sidebar-geometry.ts";
import type { SidebarPanelGroup, SidebarRenderContext, SidebarSectionEntry } from "./sidebar-types.ts";

export interface SidebarTabHitbox {
	panelId: string;
	start: number;
	end: number;
}

export interface SidebarTabBarLayout {
	line: string;
	tabs: SidebarTabHitbox[];
	prev?: { start: number; end: number };
	next?: { start: number; end: number };
}

interface SidebarSectionRange {
	entry: SidebarSectionEntry;
	start: number;
	end: number;
}

function padToWidth(line: string, width: number): string {
	const safeWidth = Math.max(0, Math.floor(width));
	const clipped = truncateToWidth(line, safeWidth, "…");
	const pad = Math.max(0, safeWidth - visibleWidth(clipped));
	return pad > 0 ? clipped + " ".repeat(pad) : clipped;
}

export function fitLine(line: string, width: number): string {
	return padToWidth(String(line), width);
}

export function buildTabBar(
	panels: readonly SidebarPanelGroup[],
	activeId: string | undefined,
	width: number,
	theme: Theme,
	_focused: boolean,
): SidebarTabBarLayout {
	const safeWidth = Math.max(1, Math.floor(width));
	if (panels.length === 0) {
		return { line: fitLine(theme.fg("muted", " Sidebar"), safeWidth), tabs: [] };
	}
	const activePanel = panels.find((panel) => panel.id === activeId) ?? panels[0];
	const full = panels.map((panel) => ` ${panel.title} `);
	const labels =
		full.join("│").length > safeWidth && panels.some((p) => p.id === "state") ? panels.map((p) => p.title) : full;
	const separator = "│";
	const separatorWidth = visibleWidth(separator);
	const totalWidth =
		labels.reduce((sum, label) => sum + visibleWidth(label), 0) + Math.max(0, panels.length - 1) * separatorWidth;
	if (totalWidth <= safeWidth) {
		const tabs: SidebarTabHitbox[] = [];
		let line = "";
		let column = 0;
		for (let index = 0; index < panels.length; index++) {
			const panel = panels[index]!;
			const label = labels[index]!;
			if (index > 0) {
				line += theme.fg("borderMuted", separator);
				column += separatorWidth;
			}
			const widthCells = visibleWidth(label);
			const active = panel.id === activePanel?.id;
			const styled = active
				? theme.fg(panel.tone ?? "accent", theme.bold(label))
				: theme.fg(panel.tone ?? "text", label);
			line += styled;
			tabs.push({ panelId: panel.id, start: column, end: column + widthCells });
			column += widthCells;
		}
		return { line: fitLine(line, safeWidth), tabs };
	}
	// Not enough room for every tab: active title in the middle, clickable arrows.
	if (panels.length === 1) {
		const label = labels[0]!;
		return {
			line: fitLine(theme.fg("accent", theme.bold(label)), safeWidth),
			tabs: [{ panelId: panels[0]!.id, start: 0, end: safeWidth }],
		};
	}
	const arrow = (text: string): string => theme.fg("muted", text);
	const titleWidth = Math.max(1, safeWidth - 2);
	const title = labels[panels.indexOf(activePanel!)] ?? ` ${activePanel?.title ?? "Sidebar"} `;
	const middle = padToWidth(theme.fg(activePanel?.tone ?? "accent", theme.bold(title)), titleWidth);
	const line = `${arrow("◀")}${middle}${arrow("▶")}`;
	return {
		line: fitLine(line, safeWidth),
		tabs: [],
		prev: { start: 0, end: 1 },
		next: { start: Math.max(0, safeWidth - 1), end: safeWidth },
	};
}

export interface SidebarViewHost {
	readonly tui: TUI;
	/** Opt in for panes without their own independent transcript/list scrollbars. */
	hasPanelScrollbar?(panelId: string): boolean;
	getTheme(): Theme;
	isOpen(): boolean;
	isSplitActive(): boolean;
	isModalOpen(): boolean;
	isReadOnlyPreview?(): boolean;
	dismissReadOnlyPreview?(): void;
	isModalDepthOne?(): boolean;
	getEnabledPanels(): SidebarPanelGroup[];
	getActivePanelId(): string | undefined;
	setActivePanel(panelId: string): void;
	switchPanel(delta: number): void;
	getCompactHeight(): number;
	previewCompactHeight(height: number): void;
	commitCompactHeight(height: number): void;
	notifySidebarFocusRequested(view: SidebarView): void;
	requestRender(): void;
}

const LAYOUT_NODE: unique symbol = Symbol.for("@earendil-works/pi-tui/layout-node") as any;

interface HeightDrag {
	startY: number;
	startHeight: number;
}

export class SidebarView implements Component, Focusable {
	focused = false;
	readonly capturesViewportInput = true;
	private readonly host: SidebarViewHost;
	private readonly compact: boolean;
	private readonly scrollByPanel = new Map<string, number>();
	private tabPress?: { tab: SidebarTabHitbox; x: number; moved: boolean };
	private tabLayout: SidebarTabBarLayout = { line: "", tabs: [] };
	private contentStartRow = 0;
	private contentHeight = 0;
	private activePanelId = "";
	private maxScroll = 0;
	private scrollbar: { column: number; thumbTop: number; thumbHeight: number; travel: number } | undefined;
	private scrollbarDrag: { startScreenY: number; startThumbOffset: number } | undefined;
	private scrollbarHover = false;
	private railFocused = false;
	private drag: HeightDrag | undefined;
	private sectionRanges: SidebarSectionRange[] = [];
	private lastRenderWidth = 1;
	private lastRenderHeight = 0;
	private lastRenderTheme: Theme | undefined;
	private readonly scrollProxy: Component;
	private readonly scrollState: ScrollView;

	constructor(host: SidebarViewHost, compact: boolean) {
		this.host = host;
		this.compact = compact;
		// Expose the split sidebar body as a scroll viewport to the fullscreen
		// renderer. This gives mouse text selection its own coordinate space:
		// a drag inside the sidebar only selects sidebar columns/rows, and a drag
		// inside the main transcript stays confined to the main transcript.
		this.scrollProxy = {
			render: (width: number) => this.renderLines(width),
			invalidate: () => {},
		};
		this.scrollState = new ScrollView(this.scrollProxy, { scrollbar: "hidden", follow: "none" });
	}

	[LAYOUT_NODE](): unknown {
		if (this.compact) return undefined;
		return { type: "scroll", component: this.scrollProxy, state: this.scrollState };
	}

	invalidate(): void {
		// Stateless render: fresh output is computed from host state each frame.
	}

	private rows(): number {
		const rows = this.host.tui.terminal?.rows;
		return typeof rows === "number" && Number.isFinite(rows) ? Math.max(1, Math.floor(rows)) : 24;
	}

	private contentLines(
		panel: SidebarPanelGroup | undefined,
		width: number,
		height: number,
		theme: Theme,
	): { lines: string[]; ranges: SidebarSectionRange[] } {
		if (!panel) return { lines: [theme.fg("muted", " No panels enabled")], ranges: [] };
		const blocks: { entry: SidebarSectionEntry; lines: string[] }[] = [];
		for (const entry of panel.sections) {
			try {
				const lines = entry.definition.render({
					width,
					height,
					theme,
					focused: this.focused,
				});
				if (Array.isArray(lines) && lines.length > 0) {
					blocks.push({ entry, lines: lines.map((line) => String(line)) });
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				blocks.push({ entry, lines: [theme.fg("error", ` section error: ${message}`)] });
			}
		}
		if (blocks.length === 0) return { lines: [theme.fg("dim", " Nothing yet")], ranges: [] };
		const joined: string[] = [];
		const ranges: SidebarSectionRange[] = [];
		for (const block of blocks) {
			if (joined.length > 0) joined.push("");
			const start = joined.length;
			joined.push(...block.lines);
			ranges.push({ entry: block.entry, start, end: joined.length });
		}
		return { lines: joined, ranges };
	}

	private renderContext(): SidebarRenderContext {
		return {
			width: this.lastRenderWidth,
			height: this.lastRenderHeight,
			theme: this.lastRenderTheme ?? this.host.getTheme(),
			focused: this.focused,
		};
	}

	/** Route one key to the active panel's sections; true when a section consumed it. */
	handleContentInput(data: string): boolean {
		if (!this.host.isOpen()) return false;
		// A key can arrive in the same terminal read as a tab click, before the next paint.
		if (this.lastRenderTheme && this.activePanelId !== (this.host.getActivePanelId() ?? "")) {
			this.renderLines(this.lastRenderWidth + Number(!!this.scrollbar));
		}
		const context = this.renderContext();
		for (const range of this.sectionRanges) {
			const handler = range.entry.definition.handleInput;
			if (!handler) continue;
			try {
				if (!handler(data, context)) continue;
				this.revealSectionLine(range, range.entry.definition.revealLine?.());
				return true;
			} catch {
				// A broken section handler must not break sidebar input.
			}
		}
		return false;
	}

	private revealSectionLine(range: SidebarSectionRange, localLine: number | undefined): void {
		if (typeof localLine !== "number" || !Number.isFinite(localLine) || this.contentHeight <= 0) return;
		const absolute = range.start + Math.max(0, Math.floor(localLine));
		const current = Math.min(this.maxScroll, Math.max(0, this.scrollByPanel.get(this.activePanelId) ?? 0));
		let next = current;
		if (absolute < current) next = absolute;
		else if (absolute >= current + this.contentHeight) next = absolute - this.contentHeight + 1;
		next = Math.min(this.maxScroll, Math.max(0, next));
		if (next !== current) this.scrollByPanel.set(this.activePanelId, next);
	}

	/** Route a left click on an absolute panel content line to its owning section. */
	handleContentClick(line: number, x: number, preview = false): boolean {
		const range = this.sectionRanges.find((candidate) => line >= candidate.start && line < candidate.end);
		if (!range) return false;
		const handler = preview ? range.entry.definition.handlePreviewClick : range.entry.definition.handleClick;
		if (!handler) return false;
		try {
			return Boolean(handler({ row: line - range.start, x }, this.renderContext()));
		} catch {
			return false;
		}
	}

	/**
	 * While one overlay modal is open, an explicit opt-in from any section
	 * (agent detail / context preview) makes the sidebar interactive again:
	 * tabs can switch panels and sections can handle clicks. Permission/question
	 * modals have no opt-in and stay inert; nested modals also stay inert.
	 */
	private anySectionAllowsModalInteraction(): boolean {
		const context = this.renderContext();
		for (const panel of this.host.getEnabledPanels()) {
			for (const entry of panel.sections) {
				try {
					if (entry.definition.allowModalInteraction?.(context) === true) return true;
				} catch {
					// Ignore a broken predicate and keep the modal inert.
				}
			}
		}
		return false;
	}

	private resolveFooterHint(
		activePanel: SidebarPanelGroup | undefined,
		width: number,
		contentHeight: number,
		theme: Theme,
	): string[] {
		let hintText = " ← Switch →";
		if (activePanel) {
			for (const entry of activePanel.sections) {
				try {
					const custom = entry.definition.footerHint?.({
						width,
						height: contentHeight,
						theme,
						focused: this.focused,
					});
					if (custom !== undefined) {
						hintText = String(custom);
						break;
					}
				} catch {
					// ignore broken hint provider
				}
			}
		}
		const wrapped: string[] = [];
		const rawLines = hintText.replace(/\r/g, "").split("\n");
		for (const raw of rawLines) {
			const parts = wrapTextWithAnsi(raw, Math.max(1, width));
			if (parts.length === 0) wrapped.push("");
			else for (const part of parts) wrapped.push(part);
		}
		void theme;
		return wrapped.length > 0 ? wrapped : [" ← Switch →"];
	}

	private resolveFooterStatus(
		activePanel: SidebarPanelGroup | undefined,
		width: number,
		contentHeight: number,
		theme: Theme,
	): string | undefined {
		if (!activePanel) return undefined;
		for (const entry of activePanel.sections) {
			const handler = entry.definition.footerStatus;
			if (!handler) continue;
			try {
				const status = handler({ width, height: contentHeight, theme, focused: this.focused });
				if (status !== undefined) {
					const text = String(status).replace(/\r/g, "").replace(/\n/g, " ").trim();
					if (text.length > 0) return text;
				}
			} catch {
				// ignore broken status provider
			}
		}
		return undefined;
	}

	private composeFooterLastLine(hint: string, status: string | undefined, width: number, theme: Theme): string {
		if (!status) return fitLine(theme.fg("dim", hint), width);
		const statusText = truncateToWidth(status, Math.max(1, width - 1), "…");
		const statusWidth = visibleWidth(statusText);
		let leftText = hint;
		const maxLeft = Math.max(0, width - statusWidth - (width - statusWidth > 0 ? 1 : 0));
		if (leftText.length > 0 && visibleWidth(leftText) > maxLeft) {
			leftText = truncateToWidth(leftText, maxLeft, "…");
		}
		const leftWidth = visibleWidth(leftText);
		const gap = Math.max(0, width - leftWidth - statusWidth);
		const leftStyled = leftText.length > 0 ? theme.fg("dim", leftText) : "";
		return fitLine(`${leftStyled}${" ".repeat(gap)}${theme.fg("dim", statusText)}`, width);
	}

	render(width: number): string[] {
		return this.renderLines(width);
	}

	private renderLines(width: number): string[] {
		const safeWidth = Math.max(1, Math.floor(width));
		if (!this.host.isOpen()) return [];
		if (this.compact && this.host.isSplitActive()) return [];

		const theme = scopedTheme(this.host.getTheme(), "sidebar");
		const rows = this.rows();
		const height = this.compact ? clampCompactHeight(rows, this.host.getCompactHeight()) : Math.max(1, rows);
		const headerRow = this.compact ? 1 : 0;
		const dividerRow = headerRow + 1;
		const contentStartRow = headerRow + 2;
		void dividerRow;
		const panels = this.host.getEnabledPanels();
		const activeId = this.host.getActivePanelId();
		const activePanel = panels.find((panel) => panel.id === activeId);
		const tabLayout = buildTabBar(panels, activePanel?.id, safeWidth, theme, this.focused);

		// Resolve and wrap the footer hint first: long hints become multiple rows
		// and stay pinned to the bottom while the panel body shrinks accordingly.
		const provisionalContentHeight = Math.max(0, height - contentStartRow - 1);
		const hintLines = this.resolveFooterHint(activePanel, safeWidth, provisionalContentHeight, theme);
		const footerStatus = this.resolveFooterStatus(activePanel, safeWidth, provisionalContentHeight, theme);
		const hintHeight = Math.max(1, hintLines.length);
		const contentHeight = Math.max(0, height - contentStartRow - hintHeight);

		const panelKey = activePanel?.id ?? "";
		const samePanel = panelKey === this.activePanelId;
		if (!samePanel) this.railFocused = false;
		// Reserve one body column even for a short page. The header and footer keep their full width.
		const rail = this.host.hasPanelScrollbar?.(panelKey) && safeWidth > 1 && contentHeight > 0;
		const bodyWidth = rail ? safeWidth - 1 : safeWidth;
		const { lines: content, ranges } = this.contentLines(activePanel, bodyWidth, contentHeight, theme);
		const previousScroll = this.scrollByPanel.get(panelKey) ?? 0;
		const maxScroll = Math.max(0, content.length - contentHeight);
		const scrollTop = Math.min(maxScroll, Math.max(0, previousScroll));
		this.scrollByPanel.set(panelKey, scrollTop);
		if (!samePanel || this.contentHeight !== contentHeight || this.lastRenderWidth !== bodyWidth || !maxScroll) {
			this.scrollbarDrag = undefined;
			this.scrollbarHover = false;
		}
		this.scrollbar = undefined;
		const visible = content.slice(scrollTop, scrollTop + contentHeight).map((line) => fitLine(line, bodyWidth));
		while (visible.length < contentHeight) visible.push(" ".repeat(bodyWidth));
		if (rail) {
			const thumbHeight = maxScroll
				? Math.max(Math.min(2, contentHeight - 1), Math.round(contentHeight ** 2 / content.length))
				: 0;
			const travel = contentHeight - thumbHeight;
			const thumbTop = contentStartRow + (maxScroll ? Math.round((scrollTop / maxScroll) * travel) : 0);
			this.scrollbar = { column: bodyWidth, thumbTop, thumbHeight, travel };
			for (let i = 0; i < visible.length; i++) {
				const row = contentStartRow + i;
				const thumb = row >= thumbTop && row < thumbTop + thumbHeight;
				const glyph = thumb ? (this.scrollbarDrag ? "█" : "┃") : "│";
				const cell = theme.fg(thumb ? "scrollbarThumb" : "scrollbarTrack", glyph);
				visible[i] += thumb && this.scrollbarHover ? theme.bold(cell) : cell;
			}
		}

		this.tabLayout = tabLayout;
		this.contentStartRow = contentStartRow;
		this.contentHeight = contentHeight;
		this.activePanelId = panelKey;
		this.maxScroll = maxScroll;
		this.sectionRanges = ranges;
		this.lastRenderWidth = bodyWidth;
		this.lastRenderHeight = contentHeight;
		this.lastRenderTheme = theme;

		const lines: string[] = [];
		if (this.compact) {
			lines.push(theme.fg("borderMuted", "─".repeat(safeWidth)));
		}
		lines.push(tabLayout.line);
		lines.push(theme.fg("borderMuted", "─".repeat(safeWidth)));
		lines.push(...visible);
		while (lines.length < height - hintHeight) lines.push(" ".repeat(safeWidth));
		if (this.focused) {
			for (let i = 0; i < hintHeight - 1; i++) {
				lines.push(fitLine(theme.fg("dim", hintLines[i] ?? ""), safeWidth));
			}
		} else {
			for (let i = 0; i < hintHeight - 1; i++) lines.push(" ".repeat(safeWidth));
		}
		lines.push(
			this.composeFooterLastLine(
				this.focused ? (hintLines[hintHeight - 1] ?? "") : "",
				footerStatus,
				safeWidth,
				theme,
			),
		);
		while (lines.length < height) lines.push(" ".repeat(safeWidth));
		// Keep exactly `height` rows so the compact widget does not jump.
		return lines.slice(0, height);
	}

	private updateScroll(delta: number): boolean {
		const next = Math.min(this.maxScroll, Math.max(0, (this.scrollByPanel.get(this.activePanelId) ?? 0) + delta));
		const current = this.scrollByPanel.get(this.activePanelId) ?? 0;
		if (next === current) return false;
		this.scrollByPanel.set(this.activePanelId, next);
		return true;
	}

	/** A programmatic transfer to a section (including the sibling detail pane)
	 * ends keyboard scrolling of the previously clicked rail. */
	focusContent(): void {
		this.railFocused = false;
	}

	handleInput(data: string): void {
		// Right-click paste / direct focused-component input path: route to the
		// active section with the same handler used by the controller listener.
		if (this.railFocused && this.handleRailInput(data)) return;
		if (this.handleContentInput(data)) {
			this.focusContent();
			this.host.requestRender();
		} else this.handleRailInput(data);
	}
	private handleRailInput(data: string) {
		if (!this.scrollbar || !this.maxScroll || this.host.isModalOpen()) return false;
		const page = Math.max(1, this.contentHeight - 1);
		const delta = matchesKey(data, "up")
			? -1
			: matchesKey(data, "down")
				? 1
				: matchesKey(data, "pageUp")
					? -page
					: matchesKey(data, "pageDown")
						? page
						: matchesKey(data, "home") || matchesKey(data, "ctrl+home")
							? -this.maxScroll
							: matchesKey(data, "end") || matchesKey(data, "ctrl+end")
								? this.maxScroll
								: 0;
		if (!delta) return false;
		if (this.updateScroll(delta)) this.host.requestRender();
		return true;
	}

	private routeSectionMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const panels = this.host.getEnabledPanels();
		const active = panels.find((p) => p.id === this.host.getActivePanelId());
		if (!active) return undefined;
		const context = this.renderContext();
		const isEdge = event.type === "drag" || event.type === "release";
		for (const range of [...this.sectionRanges].reverse()) {
			if (!active.sections.some((s) => s.registrationId === range.entry.registrationId)) continue;
			const handler = range.entry.definition.handleMouse;
			if (!handler) continue;
			const absoluteRow = this.sidebarAbsoluteRow(event.y);
			if (!isEdge && (absoluteRow < range.start || absoluteRow >= range.end)) continue;
			const row = absoluteRow - range.start;
			try {
				const res = handler(event, { ...context, row } as any);
				if (res) return res;
			} catch {
				// ignore broken section mouse handler
			}
		}
		return undefined;
	}

	private contentScrollTop(): number {
		return this.scrollByPanel.get(this.activePanelId) ?? 0;
	}

	private sidebarAbsoluteRow(y: number | undefined): number {
		if (typeof y !== "number") return -1;
		const contentIndex = y - this.contentStartRow;
		if (contentIndex < 0 || contentIndex >= this.contentHeight) return -1;
		return this.contentScrollTop() + contentIndex;
	}

	private handleScrollbar(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const bar = this.scrollbar;
		if (!bar || this.host.getActivePanelId() !== this.activePanelId) return;
		const hit =
			event.x === bar.column &&
			event.y >= this.contentStartRow &&
			event.y < this.contentStartRow + this.contentHeight;
		if (event.type === "move" && this.scrollbarHover !== hit) {
			this.scrollbarHover = hit;
			this.host.requestRender();
		}
		if ((event.type === "click" || event.type === "press") && hit && event.button === "left") {
			// Captured presses bypass the ordinary synthesized click. Keep previews
			// scrollable without handing a modal's keyboard focus to this pane.
			const focus = !this.host.isModalOpen();
			if (focus) {
				this.railFocused = true;
				this.host.notifySidebarFocusRequested(this);
			}
			if (event.type === "click" || !this.maxScroll || !bar.travel) return { handled: true, focus };
			const onThumb = event.y >= bar.thumbTop && event.y < bar.thumbTop + bar.thumbHeight;
			const grabOffset = onThumb ? event.y - bar.thumbTop : Math.floor(bar.thumbHeight / 2);
			const offset = Math.min(bar.travel, Math.max(0, event.y - this.contentStartRow - grabOffset));
			this.scrollbarDrag = { startScreenY: event.screenY, startThumbOffset: offset };
			if (!onThumb) this.scrollByPanel.set(this.activePanelId, Math.round((offset / bar.travel) * this.maxScroll));
			return { handled: true, capture: true, render: true, focus };
		}
		const drag = this.scrollbarDrag;
		if (drag && (event.type === "drag" || event.type === "release")) {
			const delta = event.screenY - drag.startScreenY;
			const offset = Math.min(bar.travel, Math.max(0, drag.startThumbOffset + delta));
			this.scrollByPanel.set(this.activePanelId, Math.round((offset / bar.travel) * this.maxScroll));
			if (event.type === "release") this.scrollbarDrag = undefined;
			return { handled: true, render: true };
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (!this.host.isOpen()) return undefined;
		if (this.compact && this.host.isSplitActive()) return undefined;
		// Tab labels are buttons, not selectable transcript text. The terminal supplies
		// an ordinary click for a stationary press. Recover a small drift on the same tab.
		const header = this.compact ? 1 : 0;
		if (event.type === "press") {
			this.tabPress = undefined;
			if (
				event.y === header &&
				event.button === "left" &&
				(!this.host.isModalOpen() || this.host.isReadOnlyPreview?.())
			) {
				const tab = this.tabLayout.tabs.find((hit) => event.x >= hit.start && event.x < hit.end);
				if (tab) {
					this.tabPress = { tab, x: event.x, moved: false };
					return { handled: true, render: false };
				}
			}
		} else if (this.tabPress && (event.type === "drag" || event.type === "release")) {
			const press = this.tabPress;
			if (event.y !== header || Math.abs(event.x - press.x) > 1) {
				this.tabPress = undefined;
				return { handled: true, render: false };
			}
			if (event.x !== press.x) press.moved = true;
			if (event.type === "release") {
				this.tabPress = undefined;
				if (
					press.moved &&
					this.tabLayout.tabs.some((t) => t.panelId === press.tab.panelId && event.x >= t.start && event.x < t.end)
				)
					return this.handleMouse({ ...event, type: "click", button: "left" });
			}
			return { handled: true, render: false };
		}
		if (!this.host.isModalOpen() || this.host.isReadOnlyPreview?.()) {
			const scrollbar = this.handleScrollbar(event);
			if (scrollbar) return scrollbar;
			if (this.host.isReadOnlyPreview?.() && event.button === "left") {
				// The terminal synthesizes a click on release only when the pointer didn't drag.
				if (event.type === "press" || event.type === "drag" || event.type === "release") return;
				if (event.type === "click") {
					const row = event.y - this.contentStartRow;
					if (
						row >= 0 &&
						row < this.contentHeight &&
						this.activePanelId === this.host.getActivePanelId() &&
						this.handleContentClick(this.contentScrollTop() + row, event.x, true)
					)
						return { handled: true };
					// Close synchronously before the normal click path saves the prior focus.
					// Leave all other overlays in control of the keyboard.
					this.host.dismissReadOnlyPreview?.();
					if (this.host.isModalOpen()) return { handled: true };
				}
			}
			if (event.type === "wheel" && this.host.isReadOnlyPreview?.()) {
				if (event.wheelDelta && this.updateScroll(event.wheelDelta)) this.host.requestRender();
				return { handled: true };
			}
		}
		if (!this.host.isModalOpen()) {
			if (event.type === "click" && event.button === "left") this.focusContent();
			const sectionMouse = this.routeSectionMouse(event);
			if (sectionMouse) return sectionMouse;
		}
		if (this.host.isModalOpen()) {
			this.scrollbarDrag = undefined;
			if (event.button === "right") return undefined;
			const modalInteractive = this.host.isModalDepthOne?.() === true && this.anySectionAllowsModalInteraction();
			// While an opted-in overlay (agent detail / context preview) is open, an
			// independent sidebar section must still receive its own mouse events
			// (wheel scrolling, scrollbar press/drag/release, divider drag, ...).
			// Routing here keeps each section's scroll state separate from the outer
			// sidebar scroll; permission/question modals have no opt-in and stay inert.
			if (modalInteractive) {
				const sectionMouse = this.routeSectionMouse(event);
				if (sectionMouse) return sectionMouse;
			}
			const passthrough =
				modalInteractive && (event.type === "wheel" || (event.type === "click" && event.button === "left"));
			if (passthrough) {
				if (event.type === "wheel") {
					if (event.wheelDelta && this.updateScroll(event.wheelDelta)) this.host.requestRender();
					return { handled: true };
				}
				const headerRow = this.compact ? 1 : 0;
				if (event.y === headerRow) {
					const tab = this.tabLayout.tabs.find((hit) => event.x >= hit.start && event.x < hit.end);
					if (tab) {
						this.host.setActivePanel(tab.panelId);
						return { handled: true };
					}
					const prev = this.tabLayout.prev;
					if (prev && event.x >= prev.start && event.x < prev.end) {
						this.host.switchPanel(-1);
						return { handled: true };
					}
					const next = this.tabLayout.next;
					if (next && event.x >= next.start && event.x < next.end) {
						this.host.switchPanel(1);
						return { handled: true };
					}
				}
				const contentRow = event.y - this.contentStartRow;
				if (contentRow >= 0 && contentRow < this.contentHeight) {
					const line = (this.scrollByPanel.get(this.activePanelId) ?? 0) + contentRow;
					if (this.handleContentClick(line, event.x)) return { handled: true };
				}
			}
			// Leave left press/drag/release unhandled so fullscreen text selection can start
			// and continue in the sidebar while an opted-in overlay is open; the host
			// synthesizes clicks on release, so cards/tabs stay clickable without Esc.
			if (
				modalInteractive &&
				event.button === "left" &&
				(event.type === "press" || event.type === "drag" || event.type === "release")
			) {
				return undefined;
			}
			return { handled: true };
		}

		if (event.type === "wheel") {
			if (!event.wheelDelta) return { handled: true };
			if (this.updateScroll(event.wheelDelta)) this.host.requestRender();
			return { handled: true };
		}
		if (event.button === "right") return undefined;

		if (event.type === "press" && event.button === "left") {
			if (this.compact && event.y === 0) {
				this.drag = { startY: event.screenY, startHeight: this.host.getCompactHeight() };
				this.host.notifySidebarFocusRequested(this);
				return { handled: true, capture: true, focus: true };
			}
			// Leave content presses unhandled so the host's fullscreen text
			// selection can start on drag. A plain click is synthesized on release
			// and focuses the sidebar below.
			return undefined;
		}

		if (event.type === "drag" && this.drag) {
			const delta = this.drag.startY - event.screenY;
			const next = clampCompactHeight(this.rows(), this.drag.startHeight + delta);
			this.host.previewCompactHeight(next);
			return { handled: true, render: true };
		}

		if (event.type === "release" && this.drag) {
			const delta = this.drag.startY - event.screenY;
			const next = clampCompactHeight(this.rows(), this.drag.startHeight + delta);
			this.drag = undefined;
			this.host.previewCompactHeight(next);
			this.host.commitCompactHeight(next);
			return { handled: true, render: true };
		}

		if (event.type === "click" && event.button === "left") {
			this.host.notifySidebarFocusRequested(this);
			const headerRow = this.compact ? 1 : 0;
			if (event.y === headerRow) {
				const tab = this.tabLayout.tabs.find((hit) => event.x >= hit.start && event.x < hit.end);
				if (tab) {
					this.host.setActivePanel(tab.panelId);
					return { handled: true, focus: true };
				}
				const prev = this.tabLayout.prev;
				if (prev && event.x >= prev.start && event.x < prev.end) {
					this.host.switchPanel(-1);
					return { handled: true, focus: true };
				}
				const next = this.tabLayout.next;
				if (next && event.x >= next.start && event.x < next.end) {
					this.host.switchPanel(1);
					return { handled: true, focus: true };
				}
			}
			const contentRow = event.y - this.contentStartRow;
			if (contentRow >= 0 && contentRow < this.contentHeight) {
				const line = (this.scrollByPanel.get(this.activePanelId) ?? 0) + contentRow;
				this.handleContentClick(line, event.x);
			}
			return { handled: true, focus: true };
		}

		return undefined;
	}
}
