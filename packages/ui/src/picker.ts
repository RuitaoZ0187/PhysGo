/**
 * Small reusable searchable select picker built on pi-tui SelectList.
 * Used by model/thinking/range picker flows.
 */

import {
	type Component,
	type Focusable,
	fuzzyFilter,
	getKeybindings,
	Input,
	matchesKey,
	type SelectItem,
	SelectList,
	type SelectListTheme,
	type TuiMouseEvent,
	truncateToWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { scopedTheme } from "./native-theme.ts";

export interface PickerOption extends SelectItem {
	value: string;
	label: string;
	description?: string;
}

export interface PickerConfig {
	title: string;
	subtitle?: string;
	options: PickerOption[];
	preselect?: string;
	searchable?: boolean;
	maxVisible?: number;
	/** Intermediate navigation only. Final settings require explicit confirmation. */
	clickToNavigate?: boolean;
	hint?: string;
	error?: string;
	theme: any;
	onSelect: (value: string) => void;
	onCancel: () => void;
}

function pickerTheme(theme: any): SelectListTheme {
	theme = scopedTheme(theme, "subagents.picker");
	return {
		selectedPrefix: (text: string) => theme.fg("accent", text),
		selectedText: (text: string) => theme.fg("accent", text),
		description: (text: string) => theme.fg("dim", text),
		scrollInfo: (text: string) => theme.fg("dim", text),
		noMatch: (text: string) => theme.fg("dim", text),
	};
}

export class PickerComponent implements Component, Focusable {
	private readonly theme: any;
	private readonly title: string;
	private subtitle?: string;
	private readonly allOptions: PickerOption[];
	private options: PickerOption[];
	private readonly searchable: boolean;
	private readonly maxVisible: number;
	private readonly hint: string;
	private error?: string;
	private readonly onSelect: (value: string) => void;
	private readonly onCancel: () => void;
	private readonly searchInput?: Input;
	private list!: SelectList;
	private _focused = false;
	private readonly clickToNavigate: boolean;
	private listTop = -1;
	private searchTop = -1;

	constructor(config: PickerConfig) {
		this.theme = scopedTheme(config.theme, "subagents.picker");
		this.title = config.title;
		this.clickToNavigate = config.clickToNavigate === true;
		this.subtitle = config.subtitle;
		this.allOptions = config.options.map((o) => ({ ...o }));
		this.options = config.options.map((o) => ({ ...o }));
		this.searchable = config.searchable === true;
		this.maxVisible = Math.max(1, Math.min(14, config.maxVisible ?? 10));
		this.hint = config.hint ?? "↑↓ 选择 · Enter 确认 · Esc 返回";
		this.error = config.error;
		this.onSelect = config.onSelect;
		this.onCancel = config.onCancel;
		if (this.searchable) this.searchInput = new Input();
		this.rebuildList(config.preselect ?? "");
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		if (this.searchInput) this.searchInput.focused = value;
	}

	invalidate(): void {
		this.list?.invalidate();
	}

	private getFiltered(query: string): PickerOption[] {
		if (!query) return this.allOptions;
		return fuzzyFilter(this.allOptions, query, (item) => `${item.label} ${item.value} ${item.description ?? ""}`);
	}

	private rebuildList(preselect: string): void {
		const query = this.searchInput?.getValue() ?? "";
		this.options = this.getFiltered(query);
		this.list = new SelectList(
			this.options,
			Math.max(1, Math.min(this.maxVisible, Math.max(1, this.options.length))),
			pickerTheme(this.theme),
			{ minPrimaryColumnWidth: 14, maxPrimaryColumnWidth: 46, clickToConfirm: this.clickToNavigate },
		);
		const idx = preselect ? this.options.findIndex((item) => item.value === preselect) : -1;
		if (idx >= 0) this.list.setSelectedIndex(idx);
		this.list.onSelect = (item) => this.onSelect(item.value);
		this.list.onCancel = () => this.onCancel();
	}

	getSelectedValue(): string | undefined {
		return this.list.getSelectedItem()?.value;
	}

	setError(message: string | undefined): void {
		this.error = message;
	}

	setSubtitle(subtitle: string | undefined): void {
		this.subtitle = subtitle;
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		const isNav =
			kb.matches(data, "tui.select.up") ||
			kb.matches(data, "tui.select.down") ||
			kb.matches(data, "tui.select.pageUp") ||
			kb.matches(data, "tui.select.pageDown") ||
			kb.matches(data, "tui.select.confirm") ||
			kb.matches(data, "tui.select.cancel");
		if (!this.searchable) {
			this.list.handleInput(data);
			return;
		}
		if (matchesKey(data, "escape") || data === "\x1b") {
			this.onCancel();
			return;
		}
		if (isNav) {
			this.list.handleInput(data);
			return;
		}
		const input = this.searchInput!;
		const previous = input.getValue();
		input.handleInput(data);
		const query = input.getValue();
		if (query !== previous) {
			const selected = this.list.getSelectedItem()?.value;
			this.rebuildList(selected ?? "");
		}
	}

	handleMouse(event: TuiMouseEvent) {
		if (this.listTop < 0) return;
		if (this.searchInput && event.y === this.searchTop && (event.type === "click" || event.type === "press")) {
			return this.searchInput.handleMouse({ ...event, y: 0 });
		}
		const y = event.y - this.listTop;
		return this.list.handleMouse({ ...event, y });
	}
	render(width: number): string[] {
		const safeWidth = Math.max(10, Math.floor(width));
		const theme = this.theme;
		const lines: string[] = [];
		const push = (line: string) => lines.push(truncateToWidth(line, safeWidth, "…"));
		push(theme.fg("text", theme.bold(this.title)));
		if (this.subtitle) {
			for (const line of wrapTextWithAnsi(this.subtitle, Math.max(4, safeWidth - 2))) {
				push(theme.fg("dim", `  ${line}`));
			}
		}
		if (this.searchable) {
			lines.push("");
			this.searchTop = lines.length;
			lines.push(...this.searchInput!.render(safeWidth));
		}
		lines.push("");
		this.listTop = lines.length;
		lines.push(...this.list.render(safeWidth));
		if (this.error) {
			lines.push("");
			for (const line of wrapTextWithAnsi(this.error, Math.max(4, safeWidth - 2))) {
				push(theme.fg("warning", `  ${line}`));
			}
		}
		lines.push("");
		push(theme.fg("dim", `  ${this.hint}`));
		return lines;
	}
}
