/**
 * pi-tui component adapters for physgo-ui pure renderers.
 *
 * The shell layer is allowed to peer `@earendil-works/pi-tui`; core modules
 * remain pure. These adapters never call Pi extension APIs or private layout
 * hooks. Mouse clicks are handled only on `click` events so drag-selection
 * remains available to TuiAltScreen.
 */

import {
	type Component,
	type Focusable,
	isFocusable,
	matchesKey,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { type ActivityModel, type ActivityOptions, formatActivity } from "../../src/activity.ts";
import { isPointerInert } from "../../src/dialog-contract.ts";
import {
	type DockOptionHit,
	type DockOptions,
	type DockRenderResult,
	type DockView,
	renderDock,
} from "../../src/dialog-view-native.ts";
import { type FooterModel, type FooterOptions, formatFooter } from "../../src/footer.ts";
import { type OverlayOptions, type OverlayRenderResult, type OverlayView, renderOverlay } from "../../src/overlay.ts";
import {
	type PickerHit,
	type PickerOptions,
	type PickerRenderResult,
	type PickerView,
	renderPicker,
} from "../../src/picker-view.ts";
import { layoutSidebar, type SidebarLayout, type SidebarModel, type SidebarOptions } from "../../src/sidebar.ts";

export class FooterComponent implements Component {
	private readonly getModel: () => FooterModel;
	private readonly getOptions: () => FooterOptions;
	constructor(getModel: () => FooterModel, getOptions: () => FooterOptions) {
		this.getModel = getModel;
		this.getOptions = getOptions;
	}
	render(width: number): readonly string[] {
		const result = formatFooter(this.getModel(), width, this.getOptions());
		return result.lines;
	}
	invalidate(): void {}
}

export class ActivityComponent implements Component {
	private readonly getModel: () => ActivityModel;
	private readonly getOptions: () => ActivityOptions;
	private readonly onBackgroundClick?: () => void;
	constructor(getModel: () => ActivityModel, getOptions: () => ActivityOptions, onBackgroundClick?: () => void) {
		this.getModel = getModel;
		this.getOptions = getOptions;
		this.onBackgroundClick = onBackgroundClick;
	}
	render(width: number): readonly string[] {
		const result = formatActivity(this.getModel(), width, this.getOptions());
		return result.line ? [result.line] : [];
	}
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		const result = formatActivity(this.getModel(), event.width, this.getOptions());
		if (!result.backgroundRange) return undefined;
		if (event.x >= result.backgroundRange.start && event.x < result.backgroundRange.end) {
			this.onBackgroundClick?.();
			return { handled: true, render: true };
		}
		return undefined;
	}
	invalidate(): void {}
}

export interface SidebarComponentCallbacks {
	readonly onTabChange?: (tab: SidebarModel["activeTab"]) => void;
	readonly onRowActivate?: (id: string, section: "content" | "jobs") => void;
	readonly onMoveSelection?: (delta: number) => void;
	readonly onEscape?: () => void;
	readonly onPage?: (delta: number) => void;
}

export class SidebarComponent implements Component, Focusable {
	focused = false;
	private readonly getModel: () => SidebarModel;
	private readonly getOptions: () => SidebarOptions;
	private readonly callbacks: SidebarComponentCallbacks;
	constructor(
		getModel: () => SidebarModel,
		getOptions: () => SidebarOptions,
		callbacks: SidebarComponentCallbacks = {},
	) {
		this.getModel = getModel;
		this.getOptions = getOptions;
		this.callbacks = callbacks;
	}
	get capturesViewportInput(): boolean {
		return this.focused;
	}
	render(width: number): readonly string[] {
		const model = { ...this.getModel(), focused: this.focused };
		return layoutSidebar(model, width, this.getOptions()).lines;
	}
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		const layout = layoutSidebar(this.getModel(), event.width, this.getOptions());
		if (event.y === 0) {
			const tab = layout.tabs.find((t) => event.x >= t.start && event.x < t.end);
			if (tab) {
				this.callbacks.onTabChange?.(tab.id);
				return { handled: true, focus: true, render: true };
			}
			return { handled: true, focus: true, render: true };
		}
		const row = layout.rows.find((r) => r.y === event.y);
		if (row) {
			this.callbacks.onRowActivate?.(row.id, row.section);
			return { handled: true, focus: true, render: true };
		}
		return { handled: true, focus: true, render: true };
	}
	handleInput(data: string): void {
		if (matchesKey(data, "up") || data === "k") {
			this.callbacks.onMoveSelection?.(-1);
			return;
		}
		if (matchesKey(data, "down") || data === "j") {
			this.callbacks.onMoveSelection?.(1);
			return;
		}
		if (matchesKey(data, "enter")) {
			const layout = layoutSidebar(this.getModel(), 80, this.getOptions());
			const selected = layout.rows.find((r) => r.selectable);
			// Shell owns selection; Enter is forwarded through onRowActivate via selected row id callback if provided.
			if (selected) this.callbacks.onRowActivate?.(selected.id, selected.section);
			return;
		}
		if (matchesKey(data, "left") || data === "h") {
			this.callbacks.onTabChange?.(previousTab(this.getModel().activeTab));
			return;
		}
		if (matchesKey(data, "right") || data === "l") {
			this.callbacks.onTabChange?.(nextTab(this.getModel().activeTab));
			return;
		}
		if (matchesKey(data, "pageUp")) {
			this.callbacks.onPage?.(-1);
			return;
		}
		if (matchesKey(data, "pageDown")) {
			this.callbacks.onPage?.(1);
			return;
		}
		if (matchesKey(data, "escape")) {
			this.callbacks.onEscape?.();
		}
	}
	invalidate(): void {}
}

const TAB_ORDER: readonly SidebarModel["activeTab"][] = ["plan", "context", "subagents", "discuss"];
function nextTab(tab: SidebarModel["activeTab"]): SidebarModel["activeTab"] {
	const i = TAB_ORDER.indexOf(tab);
	return TAB_ORDER[(i + 1) % TAB_ORDER.length]!;
}
function previousTab(tab: SidebarModel["activeTab"]): SidebarModel["activeTab"] {
	const i = TAB_ORDER.indexOf(tab);
	return TAB_ORDER[(i - 1 + TAB_ORDER.length) % TAB_ORDER.length]!;
}

export class DockComponent implements Component, Focusable {
	focused = false;
	private readonly getView: () => DockView;
	private readonly getOptions: () => DockOptions;
	private readonly onOptionClick?: (id: string) => void;
	constructor(getView: () => DockView, getOptions: () => DockOptions, onOptionClick?: (id: string) => void) {
		this.getView = getView;
		this.getOptions = getOptions;
		this.onOptionClick = onOptionClick;
	}
	render(width: number): readonly string[] {
		return renderDock(this.getView(), width, this.getOptions()).lines;
	}
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const view = this.getView();
		if (isPointerInert(view.kind)) {
			// Consume all mouse input on approval/confirm: never select, never submit, never fall through.
			return { handled: true, render: false };
		}
		if (event.type !== "click" || event.button !== "left") return undefined;
		const result = renderDock(view, event.width, this.getOptions());
		const hit = result.optionHits.find((h) => h.y === event.y && event.x >= h.start && event.x < h.end);
		if (hit) {
			this.onOptionClick?.(hit.id);
			return { handled: true, render: true };
		}
		return { handled: true, render: false };
	}
	handleInput(_data: string): void {
		// Shell-level input listener owns modal keys while a dock is open.
	}
	invalidate(): void {}
}

export class OverlayComponent implements Component, Focusable {
	focused = false;
	private scrollOffset = 0;
	private readonly getView: () => OverlayView;
	private readonly getOptions: () => OverlayOptions;
	private readonly onClose?: () => void;
	constructor(getView: () => OverlayView, getOptions: () => OverlayOptions, onClose?: () => void) {
		this.getView = getView;
		this.getOptions = getOptions;
		this.onClose = onClose;
	}
	get capturesViewportInput(): boolean {
		return this.focused;
	}
	resetScroll(): void {
		this.scrollOffset = 0;
	}
	render(width: number): readonly string[] {
		const view = this.getView();
		const result = renderOverlay({ ...view, scrollOffset: this.scrollOffset }, width, this.getOptions());
		this.scrollOffset = result.scrollOffset;
		return result.lines;
	}
	handleInput(data: string): void {
		const view = this.getView();
		const height = view.height ?? 20;
		const page = Math.max(1, height - 4);
		if (matchesKey(data, "up") || data === "k") this.scrollOffset = Math.max(0, this.scrollOffset - 1);
		else if (matchesKey(data, "down") || data === "j") this.scrollOffset += 1;
		else if (matchesKey(data, "pageUp")) this.scrollOffset = Math.max(0, this.scrollOffset - page);
		else if (matchesKey(data, "pageDown")) this.scrollOffset += page;
		else if (matchesKey(data, "escape")) this.onClose?.();
	}
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel" && event.wheelDelta) {
			this.scrollOffset = Math.max(0, this.scrollOffset + (event.wheelDelta < 0 ? -1 : 1));
			return { handled: true, render: true };
		}
		return undefined;
	}
	invalidate(): void {}
}

export class PickerComponent implements Component, Focusable {
	focused = false;
	private readonly getView: () => PickerView;
	private readonly getOptions: () => PickerOptions;
	private readonly callbacks: {
		readonly onSelect?: (id: string) => void;
		readonly onCancel?: () => void;
		readonly onMove?: (delta: number) => void;
	};
	constructor(
		getView: () => PickerView,
		getOptions: () => PickerOptions,
		callbacks: {
			readonly onSelect?: (id: string) => void;
			readonly onCancel?: () => void;
			readonly onMove?: (delta: number) => void;
		} = {},
	) {
		this.getView = getView;
		this.getOptions = getOptions;
		this.callbacks = callbacks;
	}
	get capturesViewportInput(): boolean {
		return this.focused;
	}
	render(width: number): readonly string[] {
		return renderPicker(this.getView(), width, this.getOptions()).lines;
	}
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		const result = renderPicker(this.getView(), event.width, this.getOptions());
		const hit = result.hits.find((h) => h.y === event.y);
		if (hit) {
			this.callbacks.onSelect?.(hit.id);
			return { handled: true, render: true };
		}
		return { handled: true, render: false };
	}
	handleInput(data: string): void {
		if (matchesKey(data, "up") || data === "k") this.callbacks.onMove?.(-1);
		else if (matchesKey(data, "down") || data === "j") this.callbacks.onMove?.(1);
		else if (matchesKey(data, "enter")) {
			const result = renderPicker(this.getView(), 80, this.getOptions());
			const view = this.getView();
			const query = (view.filter ?? "").trim().toLowerCase();
			const filtered = query
				? view.items.filter((item) =>
						`${item.label} ${item.value ?? ""} ${item.description ?? ""}`.toLowerCase().includes(query),
					)
				: view.items;
			const item = filtered[result.selectedIndex];
			if (item && !item.disabled) this.callbacks.onSelect?.(item.id);
		} else if (matchesKey(data, "escape")) this.callbacks.onCancel?.();
	}
	invalidate(): void {}
}

export class PaddedComponent implements Component, Focusable {
	private readonly child: Component;
	private readonly height: number;
	private _focused = false;
	constructor(child: Component, height: number) {
		this.child = child;
		this.height = Math.max(1, Math.floor(height));
	}
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		if (isFocusable(this.child)) this.child.focused = value;
	}
	get capturesViewportInput(): boolean {
		return (this.child as unknown as { capturesViewportInput?: boolean }).capturesViewportInput === true;
	}
	render(width: number): readonly string[] {
		const w = Math.max(1, Math.floor(width));
		const lines = [...this.child.render(w)];
		while (lines.length < this.height) lines.push(" ".repeat(w));
		return lines.slice(0, this.height).map((line) => {
			const plain = line.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b./g, "");
			const vw = [...plain].reduce((sum, ch) => {
				const cp = ch.codePointAt(0) ?? 0;
				return (
					sum +
					(cp >= 0x1100 &&
					(cp <= 0x115f ||
						(cp >= 0x2e80 && cp <= 0xa4cf) ||
						(cp >= 0xac00 && cp <= 0xd7a3) ||
						(cp >= 0xf900 && cp <= 0xfaff) ||
						(cp >= 0xff00 && cp <= 0xff60) ||
						(cp >= 0x1f300 && cp <= 0x1f64f) ||
						(cp >= 0x1f900 && cp <= 0x1f9ff))
						? 2
						: 1)
				);
			}, 0);
			return vw < w ? line + " ".repeat(w - vw) : line;
		});
	}
	handleInput(data: string): void {
		this.child.handleInput?.(data);
	}
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		return this.child.handleMouse?.(event);
	}
	invalidate(): void {
		this.child.invalidate();
	}
}

export type { SidebarLayout, DockRenderResult, DockOptionHit, OverlayRenderResult, PickerRenderResult, PickerHit };
