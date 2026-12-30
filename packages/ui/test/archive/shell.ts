/**
 * PhysgoApp own shell (WP2): first-class chat/sidebar/dock layout built on
 * pi-tui public components only. No Pi extension host, no ctx.ui, no private
 * layoutRoot. Features inject view models/callbacks; shell owns focus, layout,
 * mouse/key routing, two-line footer, activity strip, dialogs and overlays.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AutocompleteItem,
	CombinedAutocompleteProvider,
	type Component,
	Editor,
	type EditorTheme,
	getTerminalColorMode,
	HStack,
	isKeyRelease,
	isKeyRepeat,
	matchesKey,
	ProcessTerminal,
	ScrollView,
	type SelectItem,
	type SelectListTheme,
	type SlashCommand,
	stripTerminalSequences,
	type Terminal,
	type TUI,
	TuiAltScreen,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	VStack,
} from "@earendil-works/pi-tui";
import type { ActivityModel, ActivityOptions } from "../../src/activity.ts";
import { type DialogAction, isPointerInert } from "../../src/dialog-contract.ts";
import type { DockOption, DockOptions, DockView } from "../../src/dialog-view-native.ts";
import type { FooterModel, FooterOptions } from "../../src/footer.ts";
import { createI18n, type I18n, type Locale, type LocaleSetting, resolveLocale } from "../../src/i18n.ts";
import type { OverlayOptions, OverlayView } from "../../src/overlay.ts";
import type { PickerOptions, PickerView } from "../../src/picker-view.ts";
import type { SidebarModel, SidebarOptions, SidebarRow } from "../../src/sidebar.ts";
import { type ColorMode, createStyler, type Styler } from "../../src/style.ts";
import { getThemePalette } from "../../src/themes.ts";
import type { Appearance, ThemeFamilyId, ThemeTokens } from "../../src/tokens.ts";
import {
	ActivityComponent,
	DockComponent,
	FooterComponent,
	OverlayComponent,
	PaddedComponent,
	PickerComponent,
	SidebarComponent,
} from "./shell-components.ts";

export interface PhysgoThemeSetting {
	readonly family: ThemeFamilyId;
	readonly appearance: Appearance;
}

export interface PhysgoAppOptions {
	readonly terminal?: Terminal;
	readonly tui?: TUI;
	readonly theme?: PhysgoThemeSetting;
	readonly locale?: LocaleSetting;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly cwd: string;
	readonly branch?: string;
	readonly sessionName?: string;
	readonly model?: string;
	readonly thinking?: string;
	readonly showThinking?: boolean;
	readonly transcript: Component;
	readonly sidebar?: SidebarModel;
	readonly footer?: FooterModel;
	readonly activity?: ActivityModel;
	readonly commands?: readonly (SlashCommand | AutocompleteItem)[];
	readonly onExit?: (code: number) => void;
	readonly onLog?: (event: Readonly<Record<string, unknown>>) => void;
	readonly copySelection?: (text: string) => Promise<boolean | string>;
	readonly snapshotDir?: string;
	readonly preserveScreen?: boolean;
	readonly colorMode?: ColorMode;
	readonly onTranscriptToggleAll?: () => void;
	readonly onTranscriptToggleThinking?: () => void;
	readonly onSidebarTabChange?: (tab: SidebarModel["activeTab"]) => void;
	readonly onSidebarRowActivate?: (id: string, section: "content" | "jobs") => void;
	readonly onSidebarSelectionChange?: (id: string) => void;
	readonly onEditorSubmit?: (text: string) => void;
	readonly onEditorChange?: (text: string) => void;
	readonly onActivityBackgroundClick?: () => void;
	/** Return true when the interrupt (Ctrl+C) was handled (e.g. abort streaming). */
	readonly onInterrupt?: () => boolean;
}

interface DialogState {
	baseView: DockView;
	readonly onAction: (action: DialogAction, optionId?: string, text?: string) => void;
	readonly onCancel?: () => void;
	readonly onToggleOption?: (id: string) => void;
	readonly onInput?: (data: string) => boolean | undefined;
	readonly onPointerSelect?: (id: string) => void;
	selectedIndex: number;
	editorMode: boolean;
	editorTargetId?: string;
	editorValue: string;
	readonly previousFocus: "editor" | "sidebar";
}

interface OverlayState {
	readonly view?: OverlayView;
	readonly component: Component;
	readonly handle: ReturnType<TUI["showOverlay"]>;
	readonly factory?: () => Component;
}

interface PickerState {
	readonly view: PickerView;
	readonly component: PickerComponent;
	readonly handle: ReturnType<TUI["showOverlay"]>;
	readonly onSelect: (id: string) => void;
	readonly onCancel?: () => void;
}

interface Geometry {
	readonly mode: "split" | "wide-hidden" | "narrow-chat" | "narrow-panel";
	readonly chatWidth: number;
	readonly dividerWidth: number;
	readonly panelWidth: number;
	readonly canSplit: boolean;
}

function resolveColorMode(env: Readonly<Record<string, string | undefined>>): ColorMode {
	const forced = env.PHYSGO_UI_COLOR_MODE;
	if (forced === "16color" || forced === "256color" || forced === "truecolor") return forced;
	try {
		const mode = getTerminalColorMode();
		if (mode === "truecolor") return "truecolor";
		return "256color";
	} catch {
		return "truecolor";
	}
}

const CHAT_MIN = 64;
const PANEL_MIN = 28;
const DIVIDER_WIDTH = 1;
const SPLIT_MIN_COLS = CHAT_MIN + PANEL_MIN + DIVIDER_WIDTH; // 93

function clamp(n: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, n));
}

class ResizeAwareTerminal implements Terminal {
	private readonly inner: Terminal;
	private readonly onResize: () => void;
	constructor(inner: Terminal, onResize: () => void) {
		this.inner = inner;
		this.onResize = onResize;
	}
	get columns(): number {
		return this.inner.columns;
	}
	get rows(): number {
		return this.inner.rows;
	}
	get kittyProtocolActive(): boolean {
		return this.inner.kittyProtocolActive;
	}
	start(onInput: (data: string) => void, onResize: () => void): void {
		this.inner.start(onInput, () => {
			this.onResize();
			onResize();
		});
	}
	stop(): void {
		this.inner.stop();
	}
	restoreOnExit(before: string, after: string): void {
		this.inner.restoreOnExit?.(before, after);
	}
	drainInput(maxMs?: number, idleMs?: number): Promise<void> {
		return this.inner.drainInput?.(maxMs, idleMs) ?? Promise.resolve();
	}
	write(data: string): void {
		this.inner.write(data);
	}
	moveBy(lines: number): void {
		this.inner.moveBy(lines);
	}
	hideCursor(): void {
		this.inner.hideCursor();
	}
	showCursor(): void {
		this.inner.showCursor();
	}
	clearLine(): void {
		this.inner.clearLine();
	}
	clearFromCursor(): void {
		this.inner.clearFromCursor();
	}
	clearScreen(): void {
		this.inner.clearScreen();
	}
	setTitle(title: string): void {
		this.inner.setTitle(title);
	}
	setProgress(active: boolean): void {
		this.inner.setProgress(active);
	}
	setProgramStatus(status: Parameters<Terminal["setProgramStatus"]>[0]): void {
		this.inner.setProgramStatus?.(status);
	}
}

class PromptEditor extends Editor {
	private readonly promptStyler: Styler;
	constructor(
		tui: TUI,
		theme: EditorTheme,
		promptStyler: Styler,
		options?: { paddingX?: number; autocompleteMaxVisible?: number },
	) {
		super(tui, theme, options);
		this.promptStyler = promptStyler;
	}
	protected renderTopBorder(width: number, hiddenLineCount: number): string {
		if (width <= 2) return super.renderTopBorder(width, hiddenLineCount);
		return this.promptStyler.fg("accent", "❯ ") + super.renderTopBorder(width - 2, hiddenLineCount);
	}
}

class DividerComponent implements Component {
	private readonly getRows: () => number;
	private readonly getStyler: () => Styler;
	private readonly onDrag: (screenX: number) => void;
	constructor(getRows: () => number, getStyler: () => Styler, onDrag: (screenX: number) => void) {
		this.getRows = getRows;
		this.getStyler = getStyler;
		this.onDrag = onDrag;
	}
	render(width: number): readonly string[] {
		const rows = Math.max(1, Math.floor(this.getRows()));
		const line = this.getStyler().fg("borderMuted", "│");
		const w = Math.max(1, Math.floor(width));
		const padded = line + " ".repeat(Math.max(0, w - 1));
		return Array.from({ length: rows }, () => padded);
	}
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "press" && event.button === "left") return { handled: true, capture: true, render: false };
		if (event.type === "drag") {
			this.onDrag(event.screenX);
			return { handled: true, render: true };
		}
		if (event.type === "release") return { handled: true, render: true };
		return undefined;
	}
	invalidate(): void {}
}

export class PhysgoApp {
	readonly terminal: Terminal;
	readonly tui: TUI;
	readonly editor: PromptEditor;
	private readonly innerTerminal: Terminal;
	private readonly options: PhysgoAppOptions;
	private theme: PhysgoThemeSetting;
	private localeSetting: LocaleSetting;
	private locale: Locale;
	private i18n: I18n;
	private tokens: ThemeTokens;
	private styler: Styler;
	private readonly colorMode: ColorMode;
	private transcriptComponent: Component;
	private transcriptScroll: ScrollView;
	private sidebarModel: SidebarModel;
	private sidebarSelectedId: string | undefined;
	private footerModel: FooterModel;
	private activityModel: ActivityModel;
	private sidebarVisible = true;
	private narrowPage: "chat" | "panel" = "chat";
	private panelWidthOverride: number | null = null;
	private focus: "editor" | "sidebar" = "editor";
	private dialog: DialogState | null = null;
	private overlay: OverlayState | null = null;
	private picker: PickerState | null = null;
	private started = false;
	private exiting = false;
	private readonly footerComponent: FooterComponent;
	private readonly activityComponent: ActivityComponent;
	private readonly sidebarComponent: SidebarComponent;
	private readonly dockComponent: DockComponent;
	private readonly dividerComponent: DividerComponent;
	private readonly inputListener: (data: string) => { consume?: boolean; data?: string } | undefined;

	constructor(options: PhysgoAppOptions) {
		this.options = options;
		this.theme = options.theme ?? { family: "warm-clay", appearance: "dark" };
		this.localeSetting = options.locale ?? "auto";
		this.locale = resolveLocale(this.localeSetting, options.env ?? {});
		this.i18n = createI18n(this.locale);
		this.colorMode = options.colorMode ?? resolveColorMode(options.env ?? process.env);
		this.tokens = getThemePalette(this.theme.family, this.theme.appearance).tokens;
		this.styler = createStyler(this.tokens, this.colorMode);
		this.transcriptComponent = options.transcript;
		this.sidebarModel = options.sidebar ?? { tabs: [], activeTab: "plan", sections: [] };
		this.footerModel = options.footer ?? { cwd: options.cwd };
		this.activityModel = options.activity ?? {};
		this.innerTerminal = options.terminal ?? new ProcessTerminal();
		this.terminal = new ResizeAwareTerminal(this.innerTerminal, () => this.handleResize());
		this.tui =
			options.tui ??
			new TuiAltScreen(this.terminal, false, undefined, {
				mouse: true,
				copyOnSelect: false,
				copySelection: options.copySelection ?? (async () => false),
				wheelScrollLines: 1,
			});
		this.editor = new PromptEditor(this.tui, this.editorTheme(), this.styler, {
			paddingX: 1,
			autocompleteMaxVisible: 5,
		});
		this.editor.borderColor = (s) => this.styler.fg("promptBorder", s);
		this.editor.onSubmit = (text) => this.handleEditorSubmit(text);
		this.editor.onChange = (text) => this.options.onEditorChange?.(text);
		if (options.commands) {
			this.editor.setAutocompleteProvider(new CombinedAutocompleteProvider([...options.commands], options.cwd));
		}

		this.footerComponent = new FooterComponent(
			() => this.footerModel,
			() => this.footerOptions(),
		);
		this.activityComponent = new ActivityComponent(
			() => ({ ...this.activityModel, dialogOpen: this.dialog !== null }),
			() => this.activityOptions(),
			() => this.handleActivityBackgroundClick(),
		);
		this.sidebarComponent = new SidebarComponent(
			() => this.getDisplaySidebarModel(),
			() => this.sidebarOptions(),
			{
				onTabChange: (tab) => {
					this.options.onSidebarTabChange?.(tab);
					this.requestRender();
				},
				onRowActivate: (id, section) => {
					this.sidebarSelectedId = id;
					this.options.onSidebarRowActivate?.(id, section);
					this.requestRender();
				},
				onMoveSelection: (delta) => this.moveSidebarSelection(delta),
				onEscape: () => this.focusEditor(),
				onPage: (delta) => this.moveSidebarSelection(delta * 5),
			},
		);
		this.dockComponent = new DockComponent(
			() => this.getDisplayDockView(),
			() => this.dockOptions(),
			(id) => this.handleDockOptionClick(id),
		);
		this.dividerComponent = new DividerComponent(
			() => this.terminal.rows,
			() => this.styler,
			(screenX) => this.handleDividerDrag(screenX),
		);
		this.transcriptScroll = new ScrollView(this.transcriptComponent, {
			follow: "end",
			primary: true,
			overscroll: "chain",
			scrollbar: "auto",
			scrollbarTrackStyle: (t) => this.styler.fg("borderMuted", t),
			scrollbarThumbStyle: (t) => this.styler.fg("accent", t),
		});
		this.inputListener = (data) => this.handleGlobalInput(data);
		this.tui.addInputListener(this.inputListener);
		this.rebuildRoot();
		this.tui.setFocus(this.editor);
	}

	private log(event: Record<string, unknown>): void {
		this.options.onLog?.({ ts: new Date().toISOString(), ...event });
	}

	private editorTheme(): EditorTheme {
		const selectList: SelectListTheme = {
			selectedPrefix: (t) => this.styler.fg("accent", t),
			selectedText: (t) => this.styler.fg("accent", t, { bold: true }),
			description: (t) => this.styler.fg("muted", t),
			scrollInfo: (t) => this.styler.fg("muted", t),
			noMatch: (t) => this.styler.fg("muted", t),
		};
		return {
			borderColor: (s) => this.styler.fg("promptBorder", s),
			selectList,
		};
	}

	private footerOptions(): FooterOptions {
		return { tokens: this.tokens, i18n: this.i18n, colorMode: this.colorMode };
	}
	private activityOptions(): ActivityOptions {
		return { tokens: this.tokens, i18n: this.i18n, colorMode: this.colorMode };
	}
	private sidebarOptions(): SidebarOptions {
		return { tokens: this.tokens, i18n: this.i18n, colorMode: this.colorMode };
	}
	private dockOptions(): DockOptions {
		return { tokens: this.tokens, i18n: this.i18n, colorMode: this.colorMode };
	}
	private overlayOptions(): OverlayOptions {
		return { tokens: this.tokens, i18n: this.i18n, colorMode: this.colorMode };
	}
	private pickerOptions(): PickerOptions {
		return { tokens: this.tokens, i18n: this.i18n, colorMode: this.colorMode };
	}

	private geometry(): Geometry {
		const cols = Math.max(1, Math.floor(this.terminal.columns));
		const canSplit = cols >= SPLIT_MIN_COLS;
		if (!canSplit) {
			if (this.narrowPage === "panel") {
				return { mode: "narrow-panel", chatWidth: cols, dividerWidth: 0, panelWidth: cols, canSplit };
			}
			return { mode: "narrow-chat", chatWidth: cols, dividerWidth: 0, panelWidth: 0, canSplit };
		}
		if (!this.sidebarVisible) {
			return { mode: "wide-hidden", chatWidth: cols, dividerWidth: 0, panelWidth: 0, canSplit };
		}
		let chat: number;
		if (this.panelWidthOverride !== null) {
			chat = clamp(Math.floor(this.panelWidthOverride), CHAT_MIN, cols - PANEL_MIN - DIVIDER_WIDTH);
		} else {
			chat = clamp(Math.floor(cols * 0.68), CHAT_MIN, cols - PANEL_MIN - DIVIDER_WIDTH);
		}
		const panel = cols - chat - DIVIDER_WIDTH;
		return { mode: "split", chatWidth: chat, dividerWidth: DIVIDER_WIDTH, panelWidth: panel, canSplit };
	}

	private rebuildRoot(): void {
		const g = this.geometry();
		const inputComponent: Component = this.dialog ? this.dockComponent : this.editor;
		const chatCol = new VStack(
			[
				{ component: this.transcriptScroll, basis: 0, grow: 1, shrink: 1, minSize: 1 },
				{ component: this.activityComponent, basis: "auto", grow: 0, shrink: 0 },
				{ component: inputComponent, basis: "auto", grow: 0, shrink: 1, minSize: 3 },
				{ component: this.footerComponent, basis: 2, grow: 0, shrink: 0, minSize: 2, maxSize: 2 },
			],
			{ gap: 0 },
		);
		const sidebarCol = new VStack(
			[
				{
					component: new ScrollView(this.sidebarComponent, {
						follow: "none",
						overscroll: "contain",
						scrollbar: "auto",
						scrollbarTrackStyle: (t) => this.styler.fg("borderMuted", t),
						scrollbarThumbStyle: (t) => this.styler.fg("accent", t),
					}),
					basis: 0,
					grow: 1,
					shrink: 1,
					minSize: 1,
				},
			],
			{ gap: 0 },
		);

		let root: Component;
		if (g.mode === "split") {
			root = new HStack(
				[
					{
						component: chatCol,
						basis: g.chatWidth,
						grow: 0,
						shrink: 0,
						minSize: g.chatWidth,
						maxSize: g.chatWidth,
					},
					{
						component: this.dividerComponent,
						basis: g.dividerWidth,
						grow: 0,
						shrink: 0,
						minSize: g.dividerWidth,
						maxSize: g.dividerWidth,
					},
					{
						component: sidebarCol,
						basis: g.panelWidth,
						grow: 0,
						shrink: 0,
						minSize: g.panelWidth,
						maxSize: g.panelWidth,
					},
				],
				{ gap: 0 },
			);
		} else if (g.mode === "narrow-panel") {
			root = sidebarCol;
		} else {
			root = chatCol;
		}
		if (typeof (this.tui as unknown as { setLayoutRoot?: (c: Component) => void }).setLayoutRoot === "function") {
			(this.tui as unknown as { setLayoutRoot: (c: Component) => void }).setLayoutRoot(root);
		}
	}

	private requestRender(): void {
		this.tui.requestRender();
	}

	private getDisplaySidebarModel(): SidebarModel {
		const model = this.sidebarModel;
		const selected = this.sidebarSelectedId;
		const mapRow = (row: SidebarRow): SidebarRow => {
			if (row.kind === "header" || row.kind === "empty" || row.kind === "hint") return row;
			return { ...row, selected: selected !== undefined ? row.id === selected : row.selected };
		};
		return {
			...model,
			focused: this.focus === "sidebar" && this.isSidebarVisible(),
			sections: model.sections.map((section) => ({ ...section, rows: section.rows.map(mapRow) })),
			jobs: model.jobs ? { rows: model.jobs.rows.map(mapRow) } : undefined,
		};
	}

	private isSidebarVisible(): boolean {
		const g = this.geometry();
		return g.mode === "split" || g.mode === "narrow-panel";
	}

	private allSelectableRows(): { id: string; section: "content" | "jobs" }[] {
		const out: { id: string; section: "content" | "jobs" }[] = [];
		for (const section of this.sidebarModel.sections) {
			for (const row of section.rows) {
				if (row.kind !== "header" && row.kind !== "empty" && row.kind !== "hint" && row.clickable !== false) {
					out.push({ id: row.id, section: "content" });
				}
			}
		}
		for (const row of this.sidebarModel.jobs?.rows ?? []) {
			if (row.kind !== "header" && row.kind !== "empty" && row.kind !== "hint" && row.clickable !== false) {
				out.push({ id: row.id, section: "jobs" });
			}
		}
		return out;
	}

	private ensureSidebarSelection(): void {
		const rows = this.allSelectableRows();
		if (rows.length === 0) {
			this.sidebarSelectedId = undefined;
			return;
		}
		if (!this.sidebarSelectedId || !rows.some((r) => r.id === this.sidebarSelectedId)) {
			const preselected = [
				...this.sidebarModel.sections.flatMap((s) => s.rows),
				...(this.sidebarModel.jobs?.rows ?? []),
			].find((r) => r.selected);
			this.sidebarSelectedId = preselected?.id ?? rows[0]!.id;
		}
	}

	private moveSidebarSelection(delta: number): void {
		this.ensureSidebarSelection();
		const rows = this.allSelectableRows();
		if (rows.length === 0) return;
		const idx = Math.max(
			0,
			rows.findIndex((r) => r.id === this.sidebarSelectedId),
		);
		const next = rows[clamp(idx + delta, 0, rows.length - 1)]!;
		this.sidebarSelectedId = next.id;
		this.options.onSidebarSelectionChange?.(next.id);
		this.requestRender();
	}

	private getDisplayDockView(): DockView {
		const d = this.dialog;
		if (!d) return { kind: "confirm", title: "" };
		const base = d.baseView;
		const options: DockOption[] | undefined = base.options?.map((opt, i) => {
			const focused = i === d.selectedIndex;
			const single =
				base.kind === "approval" || base.kind === "confirm" || base.kind === "settings" || base.kind === "picker";
			return { ...opt, focused, selected: single ? focused : opt.selected };
		});
		const targetOption = base.options?.find((o) => o.id === d.editorTargetId);
		const editor = d.editorMode
			? {
					label: targetOption?.label
						? this.i18n.t("dialog.note_label", { label: targetOption.label })
						: (base.options?.find((o) => o.marker === "other")?.label ?? this.i18n.t("dialog.other")),
					value: d.editorValue,
					hint: this.i18n.t("dialog.hint.editor"),
				}
			: base.editor;
		return { ...base, options, editor };
	}

	private handleEditorSubmit(text: string): void {
		this.editor.addToHistory(text);
		this.editor.setText("");
		this.editor.invalidate();
		this.options.onEditorSubmit?.(text);
		this.requestRender();
	}

	private handleActivityBackgroundClick(): void {
		this.options.onActivityBackgroundClick?.();
		this.openSidebarJobs();
	}

	private openSidebarJobs(): void {
		this.options.onSidebarTabChange?.("subagents");
		const g = this.geometry();
		if (!g.canSplit) {
			this.narrowPage = "panel";
		} else {
			this.sidebarVisible = true;
		}
		this.focus = "sidebar";
		this.ensureSidebarSelection();
		const jobs = this.sidebarModel.jobs?.rows ?? [];
		if (jobs.length > 0) this.sidebarSelectedId = jobs[0]!.id;
		this.rebuildRoot();
		this.tui.setFocus(this.sidebarComponent);
		this.requestRender();
		this.log({ ev: "activity_jobs_click", selected: this.sidebarSelectedId });
	}

	private handleDividerDrag(screenX: number): void {
		const cols = Math.floor(this.terminal.columns);
		if (cols < SPLIT_MIN_COLS) return;
		this.panelWidthOverride = clamp(screenX, CHAT_MIN, cols - PANEL_MIN - DIVIDER_WIDTH);
		this.rebuildRoot();
		this.requestRender();
	}

	private handleGlobalInput(data: string): { consume?: boolean; data?: string } | undefined {
		if (this.exiting) return { consume: true };
		if (isKeyRelease(data)) return { consume: true };
		if (matchesKey(data, "ctrl+q")) {
			this.exit(0);
			return { consume: true };
		}
		if (this.dialog) return this.handleDialogInput(data);
		if (this.picker) {
			if (matchesKey(data, "escape")) {
				this.closePicker();
				return { consume: true };
			}
			return undefined;
		}
		if (this.overlay) {
			if (matchesKey(data, "escape")) {
				this.closeOverlay();
				return { consume: true };
			}
			return undefined;
		}
		if (matchesKey(data, "ctrl+c")) {
			if (
				typeof (this.tui as unknown as { hasActiveSelection?: () => boolean }).hasActiveSelection === "function" &&
				(this.tui as unknown as { hasActiveSelection: () => boolean }).hasActiveSelection()
			) {
				void (
					this.tui as unknown as { copyActiveSelectionToClipboard: () => Promise<boolean> }
				).copyActiveSelectionToClipboard();
				return { consume: true };
			}
			if (this.options.onInterrupt?.() === true) return { consume: true };
			this.exit(130);
			return { consume: true };
		}
		if (matchesKey(data, "ctrl+b")) {
			this.toggleSidebar();
			return { consume: true };
		}
		if (matchesKey(data, "ctrl+o")) {
			if (isKeyRepeat(data)) return { consume: true };
			this.options.onTranscriptToggleAll?.();
			this.requestRender();
			return { consume: true };
		}
		if (matchesKey(data, "ctrl+t")) {
			if (isKeyRepeat(data)) return { consume: true };
			this.options.onTranscriptToggleThinking?.();
			this.requestRender();
			return { consume: true };
		}
		if (matchesKey(data, "ctrl+s")) {
			this.snapshot("manual");
			return { consume: true };
		}
		if (matchesKey(data, "escape") && this.focus === "sidebar") {
			this.focusEditor();
			return { consume: true };
		}
		return undefined;
	}

	private handleDialogInput(data: string): { consume?: boolean; data?: string } | undefined {
		const d = this.dialog!;
		if (matchesKey(data, "ctrl+c")) {
			if (d.editorMode) {
				d.editorMode = false;
				d.editorTargetId = undefined;
				this.requestRender();
				return { consume: true };
			}
			if (d.onCancel) d.onCancel();
			else d.onAction("cancel");
			this.requestRender();
			this.exit(130);
			return { consume: true };
		}
		if (isKeyRepeat(data) && (matchesKey(data, "enter") || data === " ")) return { consume: true };
		if (d.onInput) {
			const handled = d.onInput(data);
			if (handled === true) {
				this.requestRender();
				return { consume: true };
			}
		}
		if (d.editorMode) {
			if (matchesKey(data, "escape")) {
				d.editorMode = false;
				this.requestRender();
				return { consume: true };
			}
			if (matchesKey(data, "enter")) {
				const text = d.editorValue;
				const targetId = d.editorTargetId;
				d.editorMode = false;
				d.editorTargetId = undefined;
				d.onAction("submit", targetId, text);
				this.requestRender();
				return { consume: true };
			}
			if (data === "\x7f" || data === "\b") {
				d.editorValue = [...d.editorValue].slice(0, -1).join("");
				this.requestRender();
				return { consume: true };
			}
			if (data.length === 1 && data >= " " && data !== "\x7f") {
				d.editorValue += data;
				this.requestRender();
				return { consume: true };
			}
			return { consume: true };
		}
		const options = d.baseView.options ?? [];
		const enabled = options.map((o, i) => ({ o, i })).filter(({ o }) => !o.disabled);
		if (matchesKey(data, "escape")) {
			if (d.onCancel) d.onCancel();
			else d.onAction("cancel");
			this.requestRender();
			return { consume: true };
		}
		if (matchesKey(data, "up") || data === "k") {
			const pos = enabled.findIndex(({ i }) => i === d.selectedIndex);
			d.selectedIndex = enabled[(pos - 1 + enabled.length) % Math.max(1, enabled.length)]?.i ?? d.selectedIndex;
			this.requestRender();
			return { consume: true };
		}
		if (matchesKey(data, "down") || data === "j") {
			const pos = enabled.findIndex(({ i }) => i === d.selectedIndex);
			d.selectedIndex = enabled[(pos + 1) % Math.max(1, enabled.length)]?.i ?? d.selectedIndex;
			this.requestRender();
			return { consume: true };
		}
		if (data === " " && d.baseView.kind === "question") {
			const opt = options[d.selectedIndex];
			if (opt) d.onToggleOption?.(opt.id);
			this.requestRender();
			return { consume: true };
		}
		if (matchesKey(data, "tab") && (d.baseView.kind === "approval" || d.baseView.kind === "confirm")) {
			const opt = options[d.selectedIndex];
			d.editorTargetId = opt?.id;
			d.editorMode = true;
			d.editorValue = "";
			this.requestRender();
			return { consume: true };
		}
		if (matchesKey(data, "enter")) {
			const opt = options[d.selectedIndex];
			if (!opt || opt.disabled) return { consume: true };
			if (opt.marker === "other") {
				d.editorTargetId = opt.id;
				d.editorMode = true;
				d.editorValue = "";
				this.requestRender();
				return { consume: true };
			}
			this.submitDialogOption(opt);
			return { consume: true };
		}
		return { consume: true };
	}

	private submitDialogOption(opt: DockOption): void {
		const d = this.dialog;
		if (!d) return;
		const kind = d.baseView.kind;
		if (kind === "approval") {
			if (opt.id === "allow" || opt.id === "approve") d.onAction("approve", opt.id);
			else if (opt.id === "deny" || opt.id === "reject") d.onAction("deny", opt.id);
			else d.onAction("choose", opt.id);
		} else if (kind === "confirm") {
			if (opt.id === "yes" || opt.id === "confirm" || opt.id === "allow") d.onAction("confirm", opt.id);
			else d.onAction("cancel", opt.id);
		} else if (kind === "question") {
			d.onAction("choose", opt.id);
		} else {
			d.onAction("choose", opt.id);
		}
		this.requestRender();
	}

	private handleDockOptionClick(id: string): void {
		const d = this.dialog;
		if (!d) return;
		if (isPointerInert(d.baseView.kind)) return;
		const idx = d.baseView.options?.findIndex((o) => o.id === id) ?? -1;
		if (idx >= 0) {
			d.selectedIndex = idx;
			d.onPointerSelect?.(id);
			this.requestRender();
		}
	}

	private toggleSidebar(): void {
		const g = this.geometry();
		if (!g.canSplit) {
			this.narrowPage = this.narrowPage === "chat" ? "panel" : "chat";
			this.focus = this.narrowPage === "panel" ? "sidebar" : "editor";
			this.rebuildRoot();
			this.tui.setFocus(this.focus === "sidebar" ? this.sidebarComponent : this.editor);
			this.requestRender();
			return;
		}
		if (!this.sidebarVisible) {
			this.sidebarVisible = true;
			this.focus = "sidebar";
		} else if (this.focus !== "sidebar") {
			this.focus = "sidebar";
		} else {
			this.sidebarVisible = false;
			this.focus = "editor";
		}
		this.rebuildRoot();
		this.tui.setFocus(this.focus === "sidebar" ? this.sidebarComponent : this.editor);
		this.requestRender();
	}

	/** Recompute layout after the injected terminal's dimensions changed. */
	refreshLayout(): void {
		this.handleResize();
	}

	setSidebarVisible(open: boolean): void {
		this.sidebarVisible = open === true;
		if (!this.sidebarVisible && this.focus === "sidebar") this.focus = "editor";
		this.rebuildRoot();
		this.tui.setFocus(this.focus === "sidebar" && this.isSidebarVisible() ? this.sidebarComponent : this.editor);
		this.requestRender();
	}

	focusEditor(): void {
		if (this.dialog) return;
		this.focus = "editor";
		this.tui.setFocus(this.editor);
		this.requestRender();
	}

	focusSidebar(): void {
		if (this.dialog) return;
		const g = this.geometry();
		if (!g.canSplit) this.narrowPage = "panel";
		else this.sidebarVisible = true;
		this.focus = "sidebar";
		this.ensureSidebarSelection();
		this.rebuildRoot();
		this.tui.setFocus(this.sidebarComponent);
		this.requestRender();
	}

	openDialog(
		view: DockView,
		callbacks: {
			readonly onAction: (action: DialogAction, optionId?: string, text?: string) => void;
			readonly onCancel?: () => void;
			readonly onToggleOption?: (id: string) => void;
			readonly onInput?: (data: string) => boolean | undefined;
			readonly onPointerSelect?: (id: string) => void;
		},
	): void {
		const previousFocus = this.focus;
		const firstEnabled = view.options?.findIndex((o) => !o.disabled && o.focused) ?? -1;
		const fallback = view.options?.findIndex((o) => !o.disabled) ?? -1;
		this.dialog = {
			baseView: view,
			onAction: callbacks.onAction,
			onCancel: callbacks.onCancel,
			onToggleOption: callbacks.onToggleOption,
			onInput: callbacks.onInput,
			onPointerSelect: callbacks.onPointerSelect,
			selectedIndex: firstEnabled >= 0 ? firstEnabled : Math.max(0, fallback),
			editorMode: false,
			editorValue: "",
			previousFocus,
		};
		this.rebuildRoot();
		this.tui.setFocus(this.dockComponent);
		this.requestRender();
		this.log({ ev: "dialog_open", kind: view.kind, title: view.title, pointerInert: isPointerInert(view.kind) });
	}

	setDialogView(view: DockView, selectedIndex?: number): void {
		if (!this.dialog) return;
		this.dialog.baseView = view;
		if (typeof selectedIndex === "number" && Number.isFinite(selectedIndex)) {
			this.dialog.selectedIndex = Math.max(0, Math.floor(selectedIndex));
		}
		this.requestRender();
	}

	closeDialog(): void {
		if (!this.dialog) return;
		const prev = this.dialog.previousFocus;
		this.dialog = null;
		this.rebuildRoot();
		if (prev === "sidebar" && this.isSidebarVisible()) {
			this.focus = "sidebar";
			this.tui.setFocus(this.sidebarComponent);
		} else {
			this.focus = "editor";
			this.tui.setFocus(this.editor);
		}
		this.requestRender();
	}

	openOverlay(view: OverlayView): void {
		if (this.overlay) this.closeOverlay();
		const g = this.geometry();
		const rows = Math.max(1, Math.floor(this.terminal.rows));
		const width = g.mode === "split" ? g.chatWidth : Math.max(1, Math.floor(this.terminal.columns));
		const height = rows;
		const component = new OverlayComponent(
			() => ({ ...view, height }),
			() => this.overlayOptions(),
			() => this.closeOverlay(),
		);
		const handle = this.tui.showOverlay(component, {
			width,
			maxHeight: height,
			row: 0,
			col: 0,
			anchor: "top-left",
			margin: 0,
		});
		this.overlay = { view: { ...view, height }, component, handle };
		handle.focus?.();
		this.requestRender();
		this.log({ ev: "overlay_open", title: view.title, width, height });
	}

	/** Interactive read-only overlay hosting a custom component (e.g. shared transcript overlay). */
	openInteractiveOverlay(factory: () => Component, meta: Readonly<Record<string, unknown>> = {}): void {
		if (this.overlay) this.closeOverlay();
		const g = this.geometry();
		const rows = Math.max(1, Math.floor(this.terminal.rows));
		const width = g.mode === "split" ? g.chatWidth : Math.max(1, Math.floor(this.terminal.columns));
		const height = rows;
		const component = factory();
		const handle = this.tui.showOverlay(component, {
			width,
			maxHeight: height,
			row: 0,
			col: 0,
			anchor: "top-left",
			margin: 0,
		});
		this.overlay = { component, handle, factory };
		handle.focus?.();
		this.requestRender();
		this.log({ ev: "overlay_open", interactive: true, width, height, ...meta });
	}

	closeOverlay(): void {
		if (!this.overlay) return;
		try {
			this.overlay.handle.hide();
		} catch {
			// best effort
		}
		this.overlay = null;
		this.tui.setFocus(this.focus === "sidebar" && this.isSidebarVisible() ? this.sidebarComponent : this.editor);
		this.requestRender();
	}

	openPicker(
		view: PickerView,
		callbacks: { readonly onSelect: (id: string) => void; readonly onCancel?: () => void },
	): void {
		if (this.picker) this.closePicker();
		if (this.overlay) this.closeOverlay();
		let currentView = view;
		const component = new PickerComponent(
			() => currentView,
			() => this.pickerOptions(),
			{
				onSelect: (id) => {
					this.closePicker();
					callbacks.onSelect(id);
				},
				onCancel: () => {
					this.closePicker();
					callbacks.onCancel?.();
				},
				onMove: (delta) => {
					const total = currentView.items.length;
					if (total === 0) return;
					const next = clamp((currentView.selectedIndex ?? 0) + delta, 0, total - 1);
					currentView = { ...currentView, selectedIndex: next };
					this.requestRender();
				},
			},
		);
		const cols = Math.max(1, Math.floor(this.terminal.columns));
		const rows = Math.max(1, Math.floor(this.terminal.rows));
		const g = this.geometry();
		const width = g.mode === "split" ? g.chatWidth : cols;
		const height = rows;
		const padded = new PaddedComponent(component, height);
		const handle = this.tui.showOverlay(padded, {
			width,
			maxHeight: height,
			row: 0,
			col: 0,
			anchor: "top-left",
			margin: 0,
		});
		this.picker = {
			view: currentView,
			component,
			handle,
			onSelect: callbacks.onSelect,
			onCancel: callbacks.onCancel,
		};
		handle.focus?.();
		this.requestRender();
	}

	closePicker(): void {
		if (!this.picker) return;
		try {
			this.picker.handle.hide();
		} catch {
			// best effort
		}
		this.picker = null;
		this.tui.setFocus(this.focus === "sidebar" && this.isSidebarVisible() ? this.sidebarComponent : this.editor);
		this.requestRender();
	}

	openSessionPicker(items: readonly SelectItem[], onSelect: (id: string) => void): void {
		const view: PickerView = {
			title: this.i18n.t("session.title"),
			items: items.map((item) => ({ id: item.value, label: item.label, description: item.description })),
			selectedIndex: 0,
			hint: this.i18n.t("dialog.hint.select"),
		};
		this.openPicker(view, { onSelect });
	}

	setTheme(family: ThemeFamilyId, appearance: Appearance): void {
		this.theme = { family, appearance };
		this.tokens = getThemePalette(family, appearance).tokens;
		this.styler = createStyler(this.tokens, this.colorMode);
		this.editor.borderColor = (s) => this.styler.fg("promptBorder", s);
		this.editor.invalidate();
		this.tui.invalidate();
		this.requestRender();
		this.log({ ev: "theme_set", family, appearance });
	}

	setLocale(setting: LocaleSetting): void {
		this.localeSetting = setting;
		this.locale = resolveLocale(setting, this.options.env ?? {});
		this.i18n = createI18n(this.locale);
		this.tui.invalidate();
		this.requestRender();
		this.log({ ev: "locale_set", setting, locale: this.locale });
	}

	setTranscriptComponent(component: Component): void {
		this.transcriptComponent = component;
		this.transcriptScroll = new ScrollView(component, {
			follow: "end",
			primary: true,
			overscroll: "chain",
			scrollbar: "auto",
			scrollbarTrackStyle: (t) => this.styler.fg("borderMuted", t),
			scrollbarThumbStyle: (t) => this.styler.fg("accent", t),
		});
		this.rebuildRoot();
		this.requestRender();
	}

	setSidebarModel(model: SidebarModel): void {
		this.sidebarModel = model;
		this.ensureSidebarSelection();
		this.requestRender();
	}

	setFooterModel(model: FooterModel): void {
		this.footerModel = model;
		this.requestRender();
	}

	setActivityModel(model: ActivityModel): void {
		this.activityModel = model;
		this.requestRender();
	}

	getEditorText(): string {
		return this.editor.getText();
	}

	setEditorText(text: string): void {
		this.editor.setText(text);
		this.editor.invalidate();
		this.requestRender();
	}

	private handleResize(): void {
		if (this.exiting) return;
		if (this.overlay) {
			const view = this.overlay.view;
			const factory = this.overlay.factory;
			this.closeOverlay();
			if (factory) this.openInteractiveOverlay(factory);
			else if (view) this.openOverlay(view);
		}
		this.rebuildRoot();
		this.requestRender();
		this.log({ ev: "resize", cols: this.terminal.columns, rows: this.terminal.rows });
	}

	snapshot(name: string): string | undefined {
		const dir = this.options.snapshotDir;
		const renderNow = (this.tui as unknown as { renderNow?: (force?: boolean) => void }).renderNow;
		if (typeof renderNow === "function") renderNow.call(this.tui, true);
		const screen = (this.tui as unknown as { getScreenLines?: () => string[] }).getScreenLines?.() ?? [];
		const plain = screen.map((line) => stripTerminalSequences(line));
		if (dir) {
			try {
				mkdirSync(dir, { recursive: true });
				const file = join(dir, `${name}.txt`);
				writeFileSync(file, `${plain.join("\n")}\n`, "utf8");
				this.log({ ev: "snapshot", name, file, cols: this.terminal.columns, rows: this.terminal.rows });
				return file;
			} catch (error) {
				this.log({ ev: "snapshot_error", name, error: String(error) });
			}
		}
		return undefined;
	}

	start(): void {
		if (this.started) return;
		this.started = true;
		this.tui.start();
		this.tui.setFocus(this.editor);
		this.requestRender();
		this.log({
			ev: "app_start",
			cols: this.terminal.columns,
			rows: this.terminal.rows,
			locale: this.locale,
			theme: this.theme,
		});
	}

	stop(): void {
		if (this.exiting) return;
		this.exiting = true;
		try {
			this.tui.stop({ preserveScreen: this.options.preserveScreen ?? false });
		} catch {
			// best effort
		}
	}

	exit(code = 0): void {
		if (this.exiting) return;
		this.log({ ev: "exit", code });
		this.stop();
		this.options.onExit?.(code);
	}

	getGeometry(): Geometry {
		return this.geometry();
	}
}
