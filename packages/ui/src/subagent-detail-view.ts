/**
 * Main-area read-only agent detail overlay: transcript + resizable context dock.
 * Reuses context-view's pure sidebar renderer for the dock; no private Pi APIs.
 */
// biome-ignore lint/correctness/noUnusedImports: retained from the legacy detail view type surface
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { scopedTheme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	compositeTuiLine,
	isKeyRelease,
	matchesKey,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { agentStatusColor, agentStatusGlyph } from "./agent-status.ts";
import { formatCacheContext, normalizeContextUsage } from "./context-format.ts";
import type { UsageSidebarCategory } from "./context-view/ui/usage-sidebar.ts";
import { renderSplitDivider } from "./divider.ts";
import { matchesAppAction } from "./key-hint.ts";
import { buildChildContextLines } from "./subagent-child-usage.ts";
import { readTranscriptSnapshot } from "./subagent-transcript.ts";

export interface DetailAgent {
	alias: string;
	role: string;
	label?: string;
	status: "starting" | "running" | "idle" | "offline" | "failed";
	route: { provider: string; model: string; thinking?: string };
	taskMode?: string;
	sessionFile?: string;
	sessionState?: string;
	contextWindow?: number;
	contextUsage?: Record<string, any>;
	context?: Record<string, unknown>;
	outcome?: Record<string, any>;
}

export interface AgentDetailViewOptions {
	tui: TUI;
	theme: Theme;
	done: (result?: undefined) => void;
	getAgent: (alias: string) => DetailAgent | undefined;
	initialAlias: string;
	initialDockHeight: number;
	onDockHeightChange: (height: number) => void;
	getReserveTokens: () => number;
	agentDir?: string;
	contextWarnPercent?: number;
	contextWarnBasis?: "usable" | "window";
	contextReserveTokens?: number;
	contextWarnTokens?: number | null;
	onCategoryOpen?: (categoryId: string) => void;
}

const HEADER_LINES = 3;
const MIN_DOCK_LINES = 4;

interface ScrollbarSpec {
	kind: "transcript" | "dock";
	top: number;
	height: number;
	contentRows: number;
	viewportRows: number;
	scrollTop: number;
	maxScroll: number;
	maxThumbTop: number;
	thumbTop: number;
	thumbHeight: number;
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function _formatElapsed(ms: number | null | undefined): string {
	if (typeof ms !== "number" || !Number.isFinite(ms)) return "?";
	const sec = Math.max(0, Math.floor(ms / 1000));
	const mm = Math.floor(sec / 60)
		.toString()
		.padStart(2, "0");
	const ss = (sec % 60).toString().padStart(2, "0");
	return `${mm}:${ss}`;
}

export class AgentDetailView implements Component {
	alias: string;
	private readonly options: AgentDetailViewOptions;
	private transcriptScroll = 0;
	private dockScroll = 0;
	private dockHeightPref: number;
	private focus: "transcript" | "dock" = "transcript";
	private drag: { startY: number; startHeight: number } | undefined;
	private lastDividerRow = -1;
	private lastDockStartRow = -1;
	private selectedCategoryId: string | undefined;
	private lastDockCategories: UsageSidebarCategory[] = [];
	private lastDockHitMap = new Map<number, string>();
	private lastTranscriptRows = 1;
	private lastTranscriptStartRow = -1;
	private lastTranscriptHitMap = new Map<number, string>();
	private lastJumpButton: { row: number; col: number; width: number } | undefined;
	private transcriptExpanded = new Map<string, Set<string>>();
	private lastDockRows = MIN_DOCK_LINES;
	private lastRows = 24;
	private lastWidth = 80;
	private lastTranscriptScrollbar: ScrollbarSpec | undefined;
	private lastDockScrollbar: ScrollbarSpec | undefined;
	private scrollbarDrag: { kind: "transcript" | "dock"; startScreenY: number; startThumbOffset: number } | undefined;
	private scrollbarHover: "transcript" | "dock" | undefined;

	constructor(options: AgentDetailViewOptions) {
		this.options = options;
		this.alias = options.initialAlias;
		this.dockHeightPref = Math.max(3, Math.floor(options.initialDockHeight) || 10);
	}

	invalidate(): void {}

	dispose(): void {
		this.drag = undefined;
		this.scrollbarDrag = undefined;
		this.scrollbarHover = undefined;
	}

	switchAgent(alias: string): boolean {
		if (!this.options.getAgent(alias)) return false;
		this.alias = alias;
		this.transcriptScroll = 0;
		this.dockScroll = 0;
		this.focus = "transcript";
		this.lastTranscriptStartRow = -1;
		this.lastTranscriptHitMap = new Map();
		this.lastJumpButton = undefined;
		this.drag = undefined;
		this.scrollbarDrag = undefined;
		this.selectedCategoryId = undefined;
		this.lastDockCategories = [];
		this.lastDockHitMap = new Map();
		return true;
	}

	refresh(): void {
		this.options.tui.requestRender();
	}

	private visibleDockHeight(rows: number): number {
		const maxForTranscript = Math.max(3, rows - HEADER_LINES - 1 - 3);
		if (rows < 12) return Math.max(3, Math.min(3, maxForTranscript));
		const maxDock = Math.max(MIN_DOCK_LINES, maxForTranscript);
		return clamp(this.dockHeightPref, Math.min(MIN_DOCK_LINES, maxDock), maxDock);
	}

	private dockBounds(rows: number): { min: number; max: number } {
		const maxForTranscript = Math.max(3, rows - HEADER_LINES - 1 - 3);
		const max = Math.max(3, maxForTranscript);
		const min = Math.min(MIN_DOCK_LINES, max);
		return { min, max };
	}

	private scrollActive(delta: number, page: boolean): void {
		if (this.focus === "transcript") {
			const pageSize = Math.max(1, Math.floor(this.lastTranscriptRows * 0.8));
			this.transcriptScroll = Math.max(0, this.transcriptScroll + delta * (page ? pageSize : 1));
		} else {
			const pageSize = Math.max(1, Math.floor(this.lastDockRows * 0.8));
			this.dockScroll = Math.max(0, this.dockScroll + delta * (page ? pageSize : 1));
		}
	}

	private selectCategory(delta: number, absolute = false): void {
		const categories = this.lastDockCategories;
		if (categories.length === 0) return;
		let index = this.selectedCategoryId ? categories.findIndex((c) => c.id === this.selectedCategoryId) : 0;
		if (index < 0) index = 0;
		const nextIndex = absolute
			? delta < 0
				? 0
				: categories.length - 1
			: Math.max(0, Math.min(categories.length - 1, index + delta));
		const next = categories[nextIndex];
		if (!next) return;
		this.selectedCategoryId = next.id;
		this.focus = "dock";
		let firstLine: number | undefined;
		for (const [line, id] of this.lastDockHitMap) {
			if (id !== next.id) continue;
			if (firstLine === undefined || line < firstLine) firstLine = line;
		}
		if (firstLine !== undefined) {
			if (firstLine < this.dockScroll) this.dockScroll = firstLine;
			else if (firstLine >= this.dockScroll + this.lastDockRows) {
				this.dockScroll = firstLine - this.lastDockRows + 1;
			}
		}
	}

	private openSelectedCategory(): void {
		const categoryId = this.selectedCategoryId ?? this.lastDockCategories[0]?.id;
		if (!categoryId) return;
		this.selectedCategoryId = categoryId;
		this.focus = "dock";
		this.options.onCategoryOpen?.(categoryId);
	}

	private toggleAllExpanded(): void {
		const agent = this.options.getAgent(this.alias);
		const file = agent?.sessionFile;
		if (!file) return;
		const snapshot = readTranscriptSnapshot(file);
		if (!snapshot.available || snapshot.expandableIds.length === 0) return;
		let expanded = this.transcriptExpanded.get(file);
		if (!expanded) {
			expanded = new Set();
			this.transcriptExpanded.set(file, expanded);
		}
		const allOpen = snapshot.expandableIds.every((id) => expanded!.has(id));
		if (allOpen) expanded.clear();
		else for (const id of snapshot.expandableIds) expanded.add(id);
		this.focus = "transcript";
		this.options.tui.requestRender();
	}

	handleInput(data: string): void {
		if (isKeyRelease(data)) return;
		if (matchesAppAction(data, "app.tools.expand", "ctrl+o")) {
			this.toggleAllExpanded();
			return;
		}
		if (matchesAppAction(data, "app.clear", "ctrl+c")) {
			this.options.done(undefined);
			return;
		}
		if (matchesKey(data, "escape")) {
			this.options.done(undefined);
			return;
		}
		if (matchesAppAction(data, "tui.altScreen.top", "ctrl+home")) {
			if (this.focus === "transcript") this.transcriptScroll = 0;
			else this.dockScroll = 0;
			return;
		}
		if (matchesAppAction(data, "tui.altScreen.bottom", "ctrl+end")) {
			if (this.focus === "transcript") this.transcriptScroll = Number.MAX_SAFE_INTEGER;
			else this.dockScroll = Number.MAX_SAFE_INTEGER;
			return;
		}
		if (matchesKey(data, "tab")) {
			this.focus = this.focus === "transcript" ? "dock" : "transcript";
			return;
		}
		const hasCategories = this.lastDockCategories.length > 0;
		if (matchesKey(data, "up") || matchesKey(data, "k")) {
			if (hasCategories) this.selectCategory(-1);
			else this.scrollActive(-1, false);
			return;
		}
		if (matchesKey(data, "down") || matchesKey(data, "j")) {
			if (hasCategories) this.selectCategory(1);
			else this.scrollActive(1, false);
			return;
		}
		if (matchesKey(data, "enter") && hasCategories) {
			this.openSelectedCategory();
			return;
		}
		if (matchesKey(data, "pageUp")) {
			this.scrollActive(-1, true);
			return;
		}
		if (matchesKey(data, "pageDown")) {
			this.scrollActive(1, true);
			return;
		}
		if (matchesKey(data, "home")) {
			if (hasCategories) this.selectCategory(-1, true);
			else if (this.focus === "transcript") this.transcriptScroll = 0;
			else this.dockScroll = 0;
			return;
		}
		if (matchesKey(data, "end")) {
			if (hasCategories) this.selectCategory(1, true);
			else if (this.focus === "dock") this.dockScroll = Number.MAX_SAFE_INTEGER;
			// Transcript jump-to-latest is mouse-button only (no keyboard shortcut).
			return;
		}
	}

	/** Internal selection panes so fullscreen selection cannot cross the sidebar or transcript/dock split. */
	getSelectionRegions(): Array<{ x: number; y: number; width: number; height: number }> {
		const contentWidth = Math.max(1, this.lastWidth - 1);
		const regions: Array<{ x: number; y: number; width: number; height: number }> = [];
		if (this.lastTranscriptStartRow >= 0 && this.lastTranscriptRows > 0) {
			regions.push({ x: 0, y: this.lastTranscriptStartRow, width: contentWidth, height: this.lastTranscriptRows });
		}
		if (this.lastDockStartRow >= 0 && this.lastDockRows > 0) {
			regions.push({ x: 0, y: this.lastDockStartRow, width: contentWidth, height: this.lastDockRows });
		}
		return regions;
	}

	private scrollbarGeometry(
		kind: "transcript" | "dock",
		top: number,
		height: number,
		contentRows: number,
		viewportRows: number,
		scrollTop: number,
	): ScrollbarSpec | undefined {
		if (height <= 0 || contentRows <= viewportRows) return undefined;
		const thumbHeight = Math.max(Math.min(2, height), Math.min(height, Math.round((height * height) / contentRows)));
		const maxThumbTop = Math.max(0, height - thumbHeight);
		const maxScroll = Math.max(0, contentRows - viewportRows);
		const thumbOffset = maxScroll === 0 ? 0 : Math.round((scrollTop / maxScroll) * maxThumbTop);
		return {
			kind,
			top,
			height,
			contentRows,
			viewportRows,
			scrollTop,
			maxScroll,
			maxThumbTop,
			thumbTop: top + thumbOffset,
			thumbHeight,
		};
	}

	private scrollbarSpecAt(column: number, row: number): ScrollbarSpec | undefined {
		if (column !== this.lastWidth - 1 || typeof row !== "number") return undefined;
		for (const spec of [this.lastTranscriptScrollbar, this.lastDockScrollbar]) {
			if (!spec) continue;
			if (row >= spec.top && row < spec.top + spec.height) return spec;
		}
		return undefined;
	}

	private scrollbarCell(theme: any, spec: ScrollbarSpec | undefined, row: number): string {
		if (!spec || row < spec.top || row >= spec.top + spec.height) return " ";
		const isThumb = row >= spec.thumbTop && row < spec.thumbTop + spec.thumbHeight;
		const glyph = isThumb ? (this.scrollbarDrag?.kind === spec.kind ? "█" : "┃") : "│";
		const styled = theme.fg(isThumb ? "scrollbarThumb" : "scrollbarTrack", glyph);
		return isThumb && this.scrollbarHover === spec.kind && typeof theme.bold === "function"
			? theme.bold(styled)
			: styled;
	}

	private withScrollbar(line: string, width: number, glyph: string): string {
		const contentWidth = Math.max(0, width - 1);
		const clipped = truncateToWidth(line, contentWidth, "…");
		const pad = Math.max(0, contentWidth - visibleWidth(clipped));
		return `${clipped}${" ".repeat(pad)}${glyph}`;
	}

	private setScrollbarScroll(kind: "transcript" | "dock", scrollTop: number, maxScroll: number): void {
		const next = clamp(Math.round(scrollTop), 0, Math.max(0, maxScroll));
		if (kind === "transcript") this.transcriptScroll = next;
		else this.dockScroll = next;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "move") {
			const hoverX = typeof event.x === "number" ? event.x : event.screenX;
			const nextHover = this.scrollbarSpecAt(hoverX, event.y)?.kind;
			if (nextHover !== this.scrollbarHover) {
				this.scrollbarHover = nextHover;
				return { handled: true, render: true };
			}
			return undefined;
		}
		if (event.type === "wheel") {
			if (!event.wheelDelta) return { handled: true };
			// wheelDelta < 0 is wheel-up (scroll toward the start); > 0 scrolls toward the end.
			const magnitude = Math.max(1, Math.floor(Math.abs(event.wheelDelta)));
			const delta = event.wheelDelta < 0 ? -magnitude : magnitude;
			if (typeof event.y === "number" && event.y >= this.lastDividerRow && this.lastDividerRow >= 0) {
				this.focus = "dock";
				this.dockScroll = Math.max(0, this.dockScroll + delta);
			} else {
				this.focus = "transcript";
				this.transcriptScroll = Math.max(0, this.transcriptScroll + delta);
			}
			return { handled: true, render: true };
		}
		if (event.type === "press" && event.button === "left") {
			const pressX = typeof event.x === "number" ? event.x : event.screenX;
			const scrollbar = this.scrollbarSpecAt(pressX, event.y);
			if (scrollbar) {
				const row = event.y;
				const onThumb = row >= scrollbar.thumbTop && row < scrollbar.thumbTop + scrollbar.thumbHeight;
				const grabOffset = onThumb ? row - scrollbar.thumbTop : Math.floor(scrollbar.thumbHeight / 2);
				const thumbOffset = clamp(row - scrollbar.top - grabOffset, 0, scrollbar.maxThumbTop);
				const scrollTop =
					scrollbar.maxThumbTop === 0 ? 0 : (thumbOffset / scrollbar.maxThumbTop) * scrollbar.maxScroll;
				this.setScrollbarScroll(scrollbar.kind, scrollTop, scrollbar.maxScroll);
				this.scrollbarDrag = {
					kind: scrollbar.kind,
					startScreenY: event.screenY,
					startThumbOffset: thumbOffset,
				};
				this.focus = scrollbar.kind === "transcript" ? "transcript" : "dock";
				return { handled: true, capture: true, render: true };
			}
			this.scrollbarDrag = undefined;
			if (event.y === this.lastDividerRow) {
				this.drag = { startY: event.screenY, startHeight: this.lastDockRows };
				return { handled: true, capture: true, render: false };
			}
			// Row/card activation happens on a real click (release without drag), not on press,
			// so starting a text selection in the overlay never toggles rows accidentally.
			return undefined;
		}
		if (event.type === "click" && event.button === "left") {
			const clickX = typeof event.x === "number" ? event.x : event.screenX;
			// The rightmost column is reserved for the per-pane scrollbar.
			if (clickX >= this.lastWidth - 1) return undefined;
			if (
				this.lastJumpButton &&
				event.y === this.lastJumpButton.row &&
				clickX >= this.lastJumpButton.col &&
				clickX < this.lastJumpButton.col + this.lastJumpButton.width
			) {
				this.transcriptScroll = Number.MAX_SAFE_INTEGER;
				this.focus = "transcript";
				return { handled: true, render: true };
			}
			if (typeof event.y === "number" && this.lastDockStartRow >= 0 && event.y >= this.lastDockStartRow) {
				const localRow = this.dockScroll + (event.y - this.lastDockStartRow);
				const categoryId = this.lastDockHitMap.get(localRow);
				if (categoryId) {
					this.selectedCategoryId = categoryId;
					this.focus = "dock";
					this.options.onCategoryOpen?.(categoryId);
					return { handled: true, render: true };
				}
			}
			if (
				typeof event.y === "number" &&
				this.lastTranscriptStartRow >= 0 &&
				event.y >= this.lastTranscriptStartRow &&
				event.y < this.lastTranscriptStartRow + this.lastTranscriptRows
			) {
				const absoluteRow = this.transcriptScroll + (event.y - this.lastTranscriptStartRow);
				const id = this.lastTranscriptHitMap.get(absoluteRow);
				if (id) {
					const file = this.options.getAgent(this.alias)?.sessionFile ?? "";
					let expanded = this.transcriptExpanded.get(file);
					if (!expanded) {
						expanded = new Set();
						this.transcriptExpanded.set(file, expanded);
					}
					if (expanded.has(id)) expanded.delete(id);
					else expanded.add(id);
					this.focus = "transcript";
					return { handled: true, render: true };
				}
			}
			return undefined;
		}
		if ((event.type === "drag" || event.type === "release") && this.scrollbarDrag) {
			const drag = this.scrollbarDrag;
			if (event.type === "drag") {
				const spec = drag.kind === "transcript" ? this.lastTranscriptScrollbar : this.lastDockScrollbar;
				if (spec) {
					const pointerY = typeof event.screenY === "number" ? event.screenY : event.y;
					const thumbOffset = clamp(drag.startThumbOffset + (pointerY - drag.startScreenY), 0, spec.maxThumbTop);
					const scrollTop = spec.maxThumbTop === 0 ? 0 : (thumbOffset / spec.maxThumbTop) * spec.maxScroll;
					this.setScrollbarScroll(drag.kind, scrollTop, spec.maxScroll);
				}
			} else {
				this.scrollbarDrag = undefined;
			}
			return { handled: true, render: true };
		}
		if (event.type === "drag" && this.drag) {
			const delta = this.drag.startY - event.screenY;
			const bounds = this.dockBounds(this.lastRows);
			this.dockHeightPref = clamp(this.drag.startHeight + delta, bounds.min, bounds.max);
			return { handled: true, render: true };
		}
		if (event.type === "release" && this.drag) {
			const delta = this.drag.startY - event.screenY;
			const bounds = this.dockBounds(this.lastRows);
			this.dockHeightPref = clamp(this.drag.startHeight + delta, bounds.min, bounds.max);
			this.drag = undefined;
			this.options.onDockHeightChange(this.dockHeightPref);
			return { handled: true, render: true };
		}
		return undefined;
	}

	render(width: number): string[] {
		const rows = Math.max(6, this.options.tui.terminal?.rows ?? 24);
		const safeWidth = Math.max(20, Math.floor(width));
		this.lastRows = rows;
		this.lastWidth = safeWidth;
		const theme = scopedTheme(this.options.theme, "subagents.detail");
		const agent = this.options.getAgent(this.alias);
		const lines: string[] = [];
		const push = (line: string) => lines.push(truncateToWidth(line, safeWidth, "…"));

		const header: string[] = [];
		if (!agent) {
			header.push(theme.fg("error", `Agent ${this.alias} no longer exists`));
			header.push("");
			header.push("");
		} else {
			const interrupted = agent.outcome?.aborted === true || agent.outcome?.hostStatus === "aborted";
			const displayStatus = interrupted ? "interrupted" : agent.status;
			const statusGlyph = agentStatusGlyph(displayStatus);
			const statusColor = agentStatusColor(displayStatus);
			header.push(
				`${theme.fg(statusColor, theme.bold(`${agent.alias}${agent.label ? ` · ${agent.label}` : ""}`))}  ${theme.fg(statusColor, `${statusGlyph} ${displayStatus}`)}`,
			);
			header.push(
				theme.fg(
					"muted",
					`${agent.role} · ${agent.route.provider}/${agent.route.model}${agent.route.thinking ? ` · ${agent.route.thinking}` : ""}`,
				) +
					theme.fg(
						"dim",
						`  ${agent.taskMode ?? ""}${agent.context?.mode ? ` · context=${String(agent.context.mode)}` : ""}`,
					),
			);
			const cu = agent.contextUsage;
			const normalized = normalizeContextUsage(cu, {
				window: agent.contextWindow,
				warnPercent: this.options.contextWarnPercent,
				warnBasis: this.options.contextWarnBasis,
				reserveTokens: this.options.contextReserveTokens,
				warnTokens: this.options.contextWarnTokens,
			});
			let ctxInfo = "ctx ? (no usage yet)";
			if (cu && typeof cu.tokens === "number") {
				ctxInfo =
					formatCacheContext(normalized.cachePercent, normalized.percent, "  ") +
					(normalized.warn ? " · WARN" : "");
			}
			const verdict = agent.outcome?.verdict ? ` · verdict=${String(agent.outcome.verdict)}` : "";
			header.push(
				theme.fg(
					normalized.warn ? "warning" : "dim",
					`${ctxInfo}${verdict} · ↑↓ 选择 · Enter 打开 · Tab 切换 · Esc 返回`,
				),
			);
		}
		for (const line of header.slice(0, HEADER_LINES)) push(line);
		while (lines.length < HEADER_LINES) push("");

		const contentWidth = Math.max(1, safeWidth - 1);
		const transcriptSnapshot = agent
			? readTranscriptSnapshot(agent.sessionFile)
			: ({ available: false, render: () => ({ lines: [], hitMap: new Map() }) } as any);
		let transcriptLines: string[];
		this.lastTranscriptHitMap = new Map();
		if (transcriptSnapshot.available) {
			const file = agent?.sessionFile ?? "";
			let expanded = this.transcriptExpanded.get(file);
			if (!expanded) {
				expanded = new Set();
				this.transcriptExpanded.set(file, expanded);
			}
			const rendered = transcriptSnapshot.render(theme, contentWidth, expanded);
			transcriptLines = rendered.lines;
			this.lastTranscriptHitMap = rendered.hitMap;
		} else {
			transcriptLines = [
				theme.fg(
					"dim",
					agent?.sessionFile
						? "Transcript unavailable or not materialized yet."
						: "No session file yet (agent not spawned or lost).",
				),
			];
		}

		const dockHeight = this.visibleDockHeight(rows);
		const transcriptHeight = Math.max(1, rows - HEADER_LINES - 1 - dockHeight);
		this.lastTranscriptRows = transcriptHeight;
		this.lastDockRows = dockHeight;
		const maxTranscriptScroll = Math.max(0, transcriptLines.length - transcriptHeight);
		this.transcriptScroll = clamp(this.transcriptScroll, 0, maxTranscriptScroll);
		this.lastTranscriptStartRow = lines.length;
		this.lastJumpButton = undefined;
		this.lastTranscriptScrollbar = this.scrollbarGeometry(
			"transcript",
			this.lastTranscriptStartRow,
			transcriptHeight,
			transcriptLines.length,
			transcriptHeight,
			this.transcriptScroll,
		);
		const tSlice = transcriptLines.slice(this.transcriptScroll, this.transcriptScroll + transcriptHeight);
		for (let i = 0; i < transcriptHeight; i++) {
			const row = lines.length;
			push(
				this.withScrollbar(
					tSlice[i] ?? "",
					safeWidth,
					this.scrollbarCell(theme, this.lastTranscriptScrollbar, row),
				),
			);
		}
		if (
			this.transcriptScroll < maxTranscriptScroll &&
			transcriptHeight > 0 &&
			transcriptLines.length > transcriptHeight
		) {
			const label = truncateToWidth(" ↓ Jump to latest message ", Math.max(1, contentWidth - 2), "…");
			const labelWidth = visibleWidth(label);
			const col = Math.max(1, Math.floor((contentWidth - labelWidth) / 2));
			const row = this.lastTranscriptStartRow + transcriptHeight - 1;
			const button = theme.bg("selectedBg", theme.fg("text", label));
			lines[row] = compositeTuiLine(lines[row] ?? "", button, col, labelWidth, safeWidth);
			this.lastJumpButton = { row, col, width: labelWidth };
		}
		this.lastDividerRow = lines.length;
		push(
			renderSplitDivider(safeWidth, theme, {
				label: "Context",
				active: this.focus === "dock" || this.drag !== undefined,
				dragging: this.drag !== undefined,
			}),
		);

		const usage = agent
			? buildChildContextLines(agent.sessionFile, {
					width: contentWidth,
					theme,
					modelLabel: `${agent.route.provider}/${agent.route.model}`,
					contextWindow: agent.contextWindow,
					contextUsage: agent.contextUsage,
					reserveTokens: this.options.getReserveTokens(),
					agentDir: this.options.agentDir,
					selectedCategoryId: this.selectedCategoryId,
					focused: this.focus === "dock",
				})
			: ({
					available: false,
					lines: [" Context data unavailable"],
					hitMap: new Map(),
					categories: [],
					selectedCategoryId: undefined,
				} as any);
		this.lastDockCategories = usage.categories ?? [];
		this.lastDockHitMap = usage.hitMap ?? new Map();
		if (usage.selectedCategoryId) this.selectedCategoryId = usage.selectedCategoryId;
		const dockLines = usage.lines.length > 0 ? usage.lines : [" Context data unavailable"];
		this.lastDockStartRow = lines.length;
		const maxDockScroll = Math.max(0, dockLines.length - dockHeight);
		this.dockScroll = clamp(this.dockScroll, 0, maxDockScroll);
		this.lastDockScrollbar = this.scrollbarGeometry(
			"dock",
			this.lastDockStartRow,
			dockHeight,
			dockLines.length,
			dockHeight,
			this.dockScroll,
		);
		const dSlice = dockLines.slice(this.dockScroll, this.dockScroll + dockHeight);
		for (let i = 0; i < dockHeight; i++) {
			const row = lines.length;
			push(this.withScrollbar(dSlice[i] ?? "", safeWidth, this.scrollbarCell(theme, this.lastDockScrollbar, row)));
		}
		while (lines.length < rows) push("");
		return lines.slice(0, rows);
	}
}

export function selectDockHeight(current: number, rows: number): number {
	const max = Math.max(3, rows - HEADER_LINES - 1 - 3);
	return clamp(current, Math.min(MIN_DOCK_LINES, max), Math.max(MIN_DOCK_LINES, max));
}
