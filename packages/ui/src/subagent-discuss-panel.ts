/**
 * Sidebar Discuss panel: fixed panel with thread cards (same card style as the
 * Subagents panel), optional thread conversation/context (bottom), main-consistent
 * multiline Editor composer, draggable split, Alt+X/S/C and layered Esc.
 */
import { statSync } from "node:fs";
import { scopedTheme, slotFg, type Theme } from "@earendil-works/pi-coding-agent";
import {
	compositeTuiLine,
	Editor,
	isKeyRelease,
	matchesKey,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { chatLabel, configPathFor, loadConfig, type SubagentsConfig } from "@physgo/subagents";
import { formatCacheContext, normalizeContextUsage } from "./context-format.ts";
import { renderSplitDivider } from "./divider.ts";
import { renderEditorFrame } from "./editor-frame.ts";
import { matchesAppAction } from "./key-hint.ts";
import { buildChildContextLines } from "./subagent-child-usage.ts";
import { type OverviewAgent, renderAgentCardLines, renderCardDivider } from "./subagent-overview.ts";
import { readTranscriptSnapshot } from "./subagent-transcript.ts";
import { parseUserPromptText } from "./transcript-render.ts";

export interface DiscussThreadSummary {
	alias: string;
	status: "starting" | "running" | "idle" | "offline" | "failed";
	label?: string;
	route: { provider: string; model: string; thinking?: string };
	sessionFile?: string;
	sessionState?: string;
	context?: Record<string, unknown>;
	outcome?: Record<string, any>;
	lastResultExcerpt?: string;
	contextUsage?: Record<string, any>;
	contextWindow?: number;
	elapsedMs?: number | null;
}

export interface DiscussPanelDeps {
	getRuntime: () => any;
	getCtx: () => any;
	getAgentDir: () => string;
	onSplitRatioChange: (ratio: number) => void;
	notify: () => void;
	onOpenContextCategory?: (alias: string, categoryId: string) => void;
}

const MIN_RATIO = 0.15;
const MAX_RATIO = 0.75;

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function matchesConfiguredAlt(data: string, binding: string): boolean {
	try {
		if (matchesKey(data, binding as any)) return true;
	} catch {}
	const m = /^alt\+([a-z])$/i.exec(binding.trim());
	if (m) {
		return data === `\x1b${m[1]!.toLowerCase()}` || data === `\x1b${m[1]!.toUpperCase()}`;
	}
	return false;
}

export class DiscussPanel {
	private selectedAlias: string | undefined;
	/** Highlighted card while the thread list (not a conversation) has keyboard focus. */
	private listSelectedAlias: string | undefined;
	private lowerOpen = false;
	private layer: "conversation" | "context" = "conversation";
	private readonly drafts = new Map<string, string>();
	private readonly histories = new Map<string, string[]>();
	private historyIndex = -1;
	private historyDraft = "";
	private readonly injected = new Set<string>();
	private readonly editorStub: any;
	private readonly editor: Editor;
	private currentTheme: any = {
		fg: (_c: string, s: string) => String(s),
		bold: (s: string) => String(s),
		dim: (s: string) => String(s),
		bg: (_c: string, s: string) => String(s),
	};
	private splitRatio: number;
	private listScroll = 0;
	private revealSelected = false;
	private transcriptOffset = 0;
	private contextScroll = 0;
	private statusMessage = "";
	private lastListHitMap = new Map<number, string>();
	private lastTranscriptHitMap = new Map<number, string>();
	private lastTranscriptStartRow = -1;
	private lastTranscriptAbsStart = 0;
	private lastTranscriptBodyRows = 0;
	private lastJumpButton: { row: number; col: number; width: number } | undefined;
	private transcriptExpanded = new Map<string, Set<string>>();
	private lastTranscriptExpandedKey: string | undefined;
	private contextCategoryId: string | undefined;
	private lastContextHitMap = new Map<number, string>();
	private lastContextCategories: Array<{ id: string; label: string }> = [];
	private lastContextStartRow = -1;
	private lastContextVisibleRows = 1;
	private lastDividerRow = -1;
	private lastLowerStartRow = -1;
	private lastUsableRows = 10;
	private dragging: { startY: number; startRatio: number; usable: number } | undefined;
	private lastWidth = 80;
	private lastScrollbars: Array<{
		kind: "list" | "lower";
		top: number;
		height: number;
		contentRows: number;
		viewportRows: number;
		scrollTop: number;
		maxScroll: number;
		thumbTop: number;
		thumbHeight: number;
		maxThumbTop: number;
	}> = [];
	private scrollbarHover: "list" | "lower" | undefined;
	private scrollbarDrag:
		| {
				kind: "list" | "lower";
				startScreenY: number;
				startThumbOffset: number;
				maxThumbTop: number;
				maxScroll: number;
		  }
		| undefined;
	private configCache:
		| {
				agentDir: string;
				mtimeMs: number | null;
				ctimeMs: number | null;
				ino: number | null;
				size: number | null;
				value: SubagentsConfig | undefined;
		  }
		| undefined;

	private readonly deps: DiscussPanelDeps;

	constructor(deps: DiscussPanelDeps) {
		this.deps = deps;
		const loaded = this.config();
		this.splitRatio = clamp(loaded?.ui.discussSplitRatio ?? 0.3, MIN_RATIO, MAX_RATIO);
		this.editorStub = {
			terminal: { rows: 40, columns: 80 },
			requestRender: () => {
				try {
					this.deps.notify();
				} catch {}
			},
		};
		const paint = (slot: string, text: string) =>
			typeof this.currentTheme?.fg === "function" ? slotFg(this.currentTheme, slot, text) : text;
		const editorTheme = {
			borderColor: (text: string) => paint("discuss.composer.border", text),
			textColor: (text: string) => paint("discuss.composer.text", text),
			selectList: {
				selectedPrefix: (text: string) => paint("discuss.composer.autocomplete.selectedPrefix", text),
				selectedText: (text: string) => paint("discuss.composer.autocomplete.selectedText", text),
				description: (text: string) => paint("discuss.composer.autocomplete.description", text),
				scrollInfo: (text: string) => paint("discuss.composer.autocomplete.scrollInfo", text),
				noMatch: (text: string) => paint("discuss.composer.autocomplete.noMatch", text),
			},
		};
		this.editor = new Editor(this.editorStub as any, editorTheme as any, { paddingX: 0 });
		this.editor.onSubmit = (text: string) => {
			void this.sendMessage(text);
		};
	}

	private config(): SubagentsConfig | undefined {
		let agentDir = "";
		try {
			agentDir = this.deps.getAgentDir();
			const stat = statSync(configPathFor(agentDir));
			const cached = this.configCache;
			if (
				cached &&
				cached.agentDir === agentDir &&
				cached.mtimeMs === stat.mtimeMs &&
				cached.ctimeMs === stat.ctimeMs &&
				cached.ino === stat.ino &&
				cached.size === stat.size
			) {
				return cached.value;
			}
			const loaded = loadConfig(agentDir);
			const value = !loaded.error ? loaded.config : undefined;
			this.configCache = {
				agentDir,
				mtimeMs: stat.mtimeMs,
				ctimeMs: stat.ctimeMs,
				ino: stat.ino,
				size: stat.size,
				value,
			};
			return value;
		} catch {
			// Missing/unreadable config file: default config (loadConfig also handles this, cached when readable).
			const cached = this.configCache;
			if (
				cached &&
				cached.agentDir === agentDir &&
				cached.mtimeMs === null &&
				cached.ctimeMs === null &&
				cached.ino === null &&
				cached.size === null
			)
				return cached.value;
			try {
				const loaded = loadConfig(agentDir);
				const value = !loaded.error ? loaded.config : undefined;
				if (agentDir)
					this.configCache = {
						agentDir,
						mtimeMs: null,
						ctimeMs: null,
						ino: null,
						size: null,
						value,
					};
				return value;
			} catch {
				return undefined;
			}
		}
	}

	getSelectedAlias(): string | undefined {
		return this.selectedAlias;
	}

	isLowerOpen(): boolean {
		return this.lowerOpen;
	}

	getLayer(): "conversation" | "context" {
		return this.layer;
	}

	openThread(alias: string): boolean {
		const runtime = this.deps.getRuntime();
		if (!runtime) return false;
		const threads: DiscussThreadSummary[] = runtime.discussThreads();
		if (!threads.some((t) => t.alias === alias)) return false;
		if (this.selectedAlias && this.selectedAlias !== alias) {
			this.saveDraft();
		}
		if (this.selectedAlias !== alias) {
			this.transcriptOffset = 0;
			this.contextScroll = 0;
			this.contextCategoryId = undefined;
			this.editor.setText(this.drafts.get(alias) ?? "");
		}
		this.selectedAlias = alias;
		this.listSelectedAlias = alias;
		this.loadThreadHistory(alias);
		this.resetHistoryBrowsing();
		this.revealSelected = true;
		this.lowerOpen = true;
		this.layer = "conversation";
		this.statusMessage = "";
		this.deps.notify();
		return true;
	}

	openList(): void {
		if (this.selectedAlias) {
			this.saveDraft();
			this.listSelectedAlias = this.selectedAlias;
		}
		this.resetHistoryBrowsing();
		this.lowerOpen = false;
		this.layer = "conversation";
		this.statusMessage = "";
		this.deps.notify();
	}

	/** Clear thread-scoped UI state when the host session tree resets. */
	resetSessionState(): void {
		this.drafts.clear();
		this.histories.clear();
		this.injected.clear();
		this.transcriptExpanded.clear();
		this.selectedAlias = undefined;
		this.listSelectedAlias = undefined;
		this.lowerOpen = false;
		this.layer = "conversation";
		this.statusMessage = "";
		this.historyIndex = -1;
		this.historyDraft = "";
		this.dragging = undefined;
		this.scrollbarDrag = undefined;
		this.scrollbarHover = undefined;
		this.editor.setText("");
	}

	private resetHistoryBrowsing(): void {
		this.historyIndex = -1;
		this.historyDraft = "";
	}

	/** Seed composer history from the thread's existing user turns (including pre-restart messages). */
	private loadThreadHistory(alias: string): void {
		if (this.histories.has(alias)) return;
		const list: string[] = [];
		try {
			const thread = (this.deps.getRuntime()?.discussThreads?.() ?? []).find((t: any) => t.alias === alias);
			if (thread?.sessionFile) {
				const snap = readTranscriptSnapshot(thread.sessionFile);
				if (snap.available) {
					for (const entry of snap.entries ?? []) {
						if (entry?.type !== "message" || entry?.message?.role !== "user") continue;
						const content = entry.message.content;
						const raw =
							typeof content === "string"
								? content
								: Array.isArray(content)
									? content
											.filter((block: any) => block?.type === "text")
											.map((block: any) => String(block.text ?? ""))
											.join("\n")
									: "";
						const body = parseUserPromptText(raw).body.trim();
						if (!body || body.startsWith("[PhysGo subagent task]") || body.startsWith("[Discuss thread context]"))
							continue;
						const existing = list.indexOf(body);
						if (existing >= 0) list.splice(existing, 1);
						list.push(body);
					}
				}
			}
		} catch {
			// History is best-effort; a damaged session must not break the composer.
		}
		this.histories.set(alias, list.slice(-100));
	}

	private recordSentHistory(alias: string, text: string): void {
		this.loadThreadHistory(alias);
		const list = this.histories.get(alias) ?? [];
		const existing = list.indexOf(text);
		if (existing >= 0) list.splice(existing, 1);
		list.push(text);
		if (list.length > 100) list.shift();
		this.histories.set(alias, list);
		this.resetHistoryBrowsing();
	}

	/** Up/Down browse this thread's previously sent messages, like the main editor history. */
	private handleHistoryInput(data: string): boolean {
		const up =
			matchesAppAction(data, "tui.editor.cursorUp", "up") || matchesAppAction(data, "tui.editor.historyPrevious");
		const down =
			matchesAppAction(data, "tui.editor.cursorDown", "down") || matchesAppAction(data, "tui.editor.historyNext");
		if (!up && !down) return false;
		const alias = this.selectedAlias;
		if (!alias) return false;
		if (
			typeof (this.editor as any).isShowingAutocomplete === "function" &&
			(this.editor as any).isShowingAutocomplete()
		)
			return false;
		const list = this.histories.get(alias) ?? [];
		if (list.length === 0) return false;
		if (up) {
			if (this.historyIndex === -1) {
				const text = this.editor.getText();
				const cursor = typeof this.editor.getCursor === "function" ? this.editor.getCursor() : undefined;
				// Match main Editor: only leave the first visual line / column 0 for history.
				if (cursor && cursor.line > 0) return false;
				if (text.length > 0 && cursor && cursor.col > 0) return false;
				this.historyDraft = text;
				this.historyIndex = list.length - 1;
			} else if (this.historyIndex > 0) {
				this.historyIndex -= 1;
			}
			this.editor.setText(list[this.historyIndex] ?? "");
			return true;
		}
		if (this.historyIndex === -1) return false;
		if (this.historyIndex < list.length - 1) {
			this.historyIndex += 1;
			this.editor.setText(list[this.historyIndex] ?? "");
		} else {
			const draft = this.historyDraft;
			this.resetHistoryBrowsing();
			this.editor.setText(draft);
		}
		return true;
	}

	private saveDraft(): void {
		if (this.selectedAlias) this.drafts.set(this.selectedAlias, this.editor.getText());
	}

	private async sendMessage(text?: string): Promise<void> {
		const raw = text ?? this.editor.getText();
		const trimmed = raw.trim();
		const alias = this.selectedAlias;
		if (!alias || !trimmed) return;
		const runtime = this.deps.getRuntime();
		if (!runtime) {
			this.statusMessage = "Runtime unavailable";
			if (!this.editor.getText().trim()) this.editor.setText(raw);
			this.deps.notify();
			return;
		}
		this.resetHistoryBrowsing();
		this.statusMessage = "Sending…";
		this.deps.notify();
		try {
			const res = await runtime.sendMessage(
				{ to: alias, mode: "followup", message: trimmed },
				this.deps.getCtx(),
				"main",
			);
			if (res?.status === "rejected" || res?.error) {
				this.statusMessage = `Error: ${res.error ?? "send failed"}`;
				if (!this.editor.getText().trim()) this.editor.setText(raw);
			} else {
				this.recordSentHistory(alias, trimmed);
				this.editor.setText("");
				this.drafts.delete(alias);
				this.transcriptOffset = 0;
				this.statusMessage = "";
			}
		} catch (error) {
			this.statusMessage = `Error: ${error instanceof Error ? error.message : String(error)}`;
			if (!this.editor.getText().trim()) this.editor.setText(raw);
		}
		this.deps.notify();
	}

	private interruptSelected(): void {
		const alias = this.selectedAlias;
		if (!alias) return;
		const runtime = this.deps.getRuntime();
		if (!runtime) return;
		this.statusMessage = `Interrupting ${chatLabel(alias)}…`;
		void Promise.resolve(
			runtime.sendMessage({ to: alias, mode: "interrupt", message: "" }, this.deps.getCtx(), "main"),
		)
			.then((res: any) => {
				this.statusMessage =
					res?.status === "interrupted" ? `${chatLabel(alias)} interrupted` : `${chatLabel(alias)} is not running`;
			})
			.catch((error: any) => {
				this.statusMessage = `Interrupt failed: ${error instanceof Error ? error.message : String(error)}`;
			})
			.finally(() => this.deps.notify());
		this.deps.notify();
	}

	private injectSelected(): void {
		const alias = this.selectedAlias;
		if (!alias) return;
		const runtime = this.deps.getRuntime();
		if (!runtime) return;
		const res = runtime.injectDiscussToMain(alias);
		if (res?.ok) {
			this.injected.add(alias);
			this.statusMessage = `Injected ${chatLabel(alias)} to main (not auto-triggered)`;
		} else {
			this.statusMessage = `Inject failed: ${res?.error ?? "no reply yet"}`;
		}
		this.deps.notify();
	}

	private selectContextCategory(delta: number, absolute = false): void {
		const categories = this.lastContextCategories;
		if (categories.length === 0) return;
		let index = this.contextCategoryId ? categories.findIndex((c) => c.id === this.contextCategoryId) : 0;
		if (index < 0) index = 0;
		const nextIndex = absolute
			? delta < 0
				? 0
				: categories.length - 1
			: Math.max(0, Math.min(categories.length - 1, index + delta));
		const next = categories[nextIndex];
		if (!next) return;
		this.contextCategoryId = next.id;
		this.layer = "context";
		let firstLine: number | undefined;
		for (const [line, id] of this.lastContextHitMap) {
			if (id !== next.id) continue;
			if (firstLine === undefined || line < firstLine) firstLine = line;
		}
		if (firstLine !== undefined) {
			if (firstLine < this.contextScroll) this.contextScroll = firstLine;
			else if (firstLine >= this.contextScroll + this.lastContextVisibleRows) {
				this.contextScroll = firstLine - this.lastContextVisibleRows + 1;
			}
		}
	}

	private openSelectedContextCategory(): void {
		const alias = this.selectedAlias;
		const categoryId = this.contextCategoryId ?? this.lastContextCategories[0]?.id;
		if (!alias || !categoryId) return;
		this.contextCategoryId = categoryId;
		this.layer = "context";
		this.deps.onOpenContextCategory?.(alias, categoryId);
	}

	private contextCategoryAt(row: number): string | undefined {
		if (this.layer !== "context" || this.lastContextStartRow < 0 || row < this.lastContextStartRow) return undefined;
		const sourceRow = this.contextScroll + (row - this.lastContextStartRow);
		return this.lastContextHitMap.get(sourceRow);
	}

	private toggleAllExpanded(): void {
		const runtime = this.deps.getRuntime();
		const selected = (runtime?.discussThreads?.() ?? []).find((t: any) => t.alias === this.selectedAlias);
		const file = selected?.sessionFile;
		if (!file) return;
		const snapshot = readTranscriptSnapshot(file);
		if (!snapshot.available || snapshot.expandableIds.length === 0) {
			this.deps.notify();
			return;
		}
		let expanded = this.transcriptExpanded.get(file);
		if (!expanded) {
			expanded = new Set();
			this.transcriptExpanded.set(file, expanded);
		}
		const allOpen = snapshot.expandableIds.every((id) => expanded!.has(id));
		if (allOpen) expanded.clear();
		else for (const id of snapshot.expandableIds) expanded.add(id);
		this.deps.notify();
	}

	handleInput(data: string, context: { width: number; height: number; theme: Theme; focused: boolean }): boolean {
		if (isKeyRelease(data)) return false;
		const cfg = this.config();
		const kb = cfg?.keybindings ?? { discussInterrupt: "alt+x", discussInject: "alt+s", discussContext: "alt+c" };

		if (matchesConfiguredAlt(data, kb.discussInterrupt)) {
			this.interruptSelected();
			return true;
		}
		if (matchesConfiguredAlt(data, kb.discussInject)) {
			this.injectSelected();
			return true;
		}
		if (matchesConfiguredAlt(data, kb.discussContext)) {
			if (this.selectedAlias && this.lowerOpen) {
				this.layer = this.layer === "context" ? "conversation" : "context";
				this.contextScroll = 0;
				this.statusMessage = "";
				this.deps.notify();
			}
			return true;
		}
		if (matchesKey(data, "escape") || data === "\x1b") {
			if (this.layer === "context") {
				this.layer = "conversation";
				this.deps.notify();
				return true;
			}
			if (this.lowerOpen) {
				this.openList();
				return true;
			}
			return false; // host returns focus to main
		}
		const threads: DiscussThreadSummary[] = this.deps.getRuntime()?.discussThreads?.() ?? [];
		if (!this.lowerOpen || !this.selectedAlias) {
			// Thread list focus: arrow keys only move the highlight. Enter opens the thread,
			// which is the point where drafts are saved/restored.
			if (matchesKey(data, "left") || matchesKey(data, "right")) return false;
			const listAlias = this.listSelectedAlias ?? this.selectedAlias;
			const listIndex = listAlias ? threads.findIndex((t) => t.alias === listAlias) : -1;
			const selectIndex = (index: number) => {
				const next = threads[Math.max(0, Math.min(threads.length - 1, index))];
				if (!next) return;
				this.listSelectedAlias = next.alias;
				this.revealSelected = true;
				this.statusMessage = "";
				this.deps.notify();
			};
			if (matchesKey(data, "up") || matchesKey(data, "k")) {
				if (threads.length > 0) selectIndex(listIndex < 0 ? 0 : listIndex - 1);
				return true;
			}
			if (matchesKey(data, "down") || matchesKey(data, "j")) {
				if (threads.length > 0) selectIndex(listIndex < 0 ? 0 : listIndex + 1);
				return true;
			}
			if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
				const target = this.listSelectedAlias ?? this.selectedAlias;
				if (target && threads.some((t) => t.alias === target)) {
					this.openThread(target);
				}
				return true;
			}
			return true;
		}
		// Conversation relative viewport action: expand/collapse all folds/thinking/tools.
		// Check before the context-layer key router so Ctrl+O works there too.
		if (matchesAppAction(data, "app.tools.expand", "ctrl+o")) {
			this.toggleAllExpanded();
			return true;
		}
		if (matchesAppAction(data, "app.clear", "ctrl+c")) {
			if (this.editor.getText().length > 0) {
				this.editor.setText("");
				this.resetHistoryBrowsing();
				this.deps.notify();
			}
			return true; // Discuss never forwards Ctrl+C to abort the main turn.
		}
		if (matchesAppAction(data, "tui.altScreen.top", "ctrl+home")) {
			if (this.layer === "context") this.contextScroll = 0;
			else this.transcriptOffset = Number.MAX_SAFE_INTEGER;
			return true;
		}
		if (matchesAppAction(data, "tui.altScreen.bottom", "ctrl+end")) {
			if (this.layer === "context") this.contextScroll = Number.MAX_SAFE_INTEGER;
			else this.transcriptOffset = 0;
			return true;
		}
		if (this.layer === "context") {
			if (matchesKey(data, "left") || matchesKey(data, "right")) return false;
			const hasCategories = this.lastContextCategories.length > 0;
			if (matchesKey(data, "up") || matchesKey(data, "k")) {
				if (hasCategories) this.selectContextCategory(-1);
				else this.contextScroll = Math.max(0, this.contextScroll - 1);
				return true;
			}
			if (matchesKey(data, "down") || matchesKey(data, "j")) {
				if (hasCategories) this.selectContextCategory(1);
				else this.contextScroll += 1;
				return true;
			}
			if (matchesKey(data, "enter") || data === "\r") {
				if (hasCategories) {
					this.openSelectedContextCategory();
					this.deps.notify();
				}
				return true;
			}
			if (matchesKey(data, "pageUp")) {
				this.contextScroll = Math.max(0, this.contextScroll - Math.max(1, Math.floor(context.height / 2)));
				return true;
			}
			if (matchesKey(data, "pageDown")) {
				this.contextScroll += Math.max(1, Math.floor(context.height / 2));
				return true;
			}
			if (matchesKey(data, "home")) {
				if (hasCategories) this.selectContextCategory(-1, true);
				else this.contextScroll = 0;
				return true;
			}
			if (matchesKey(data, "end")) {
				if (hasCategories) this.selectContextCategory(1, true);
				else this.contextScroll = Number.MAX_SAFE_INTEGER;
				return true;
			}
			return true;
		}
		if (this.handleHistoryInput(data)) {
			this.deps.notify();
			return true;
		}
		if (
			!matchesAppAction(data, "tui.editor.cursorUp", "up") &&
			!matchesAppAction(data, "tui.editor.cursorDown", "down") &&
			!matchesAppAction(data, "tui.editor.historyPrevious") &&
			!matchesAppAction(data, "tui.editor.historyNext")
		) {
			this.resetHistoryBrowsing();
		}
		// Conversation: main-consistent Editor has priority for cursor/paste/text/Enter/Shift+Enter.
		if (matchesKey(data, "pageUp")) {
			this.transcriptOffset += Math.max(1, Math.floor(context.height / 2));
			return true;
		}
		if (matchesKey(data, "pageDown")) {
			this.transcriptOffset = Math.max(0, this.transcriptOffset - Math.max(1, Math.floor(context.height / 2)));
			return true;
		}
		if (matchesKey(data, "left") || matchesKey(data, "right")) {
			if (this.editor.getText().length === 0) return false; // allow host panel switching when empty
			this.editor.handleInput(data);
			this.deps.notify();
			return true;
		}
		this.editor.handleInput(data);
		this.deps.notify();
		return true;
	}

	handleClick(event: { row: number; x: number }, _context: any): boolean {
		// The rightmost column is the panel scrollbar; plain clicks there must not activate rows.
		if (typeof event.x === "number" && event.x >= this.lastWidth - 1) return false;
		const alias = this.lastListHitMap.get(event.row);
		if (alias) return this.openThread(alias);
		const categoryId = this.contextCategoryAt(event.row);
		if (categoryId && this.selectedAlias) {
			this.contextCategoryId = categoryId;
			this.layer = "context";
			this.deps.onOpenContextCategory?.(this.selectedAlias, categoryId);
			return true;
		}
		if (
			this.layer === "conversation" &&
			this.lastJumpButton &&
			event.row === this.lastJumpButton.row &&
			event.x >= this.lastJumpButton.col &&
			event.x < this.lastJumpButton.col + this.lastJumpButton.width
		) {
			this.transcriptOffset = 0;
			this.deps.notify();
			return true;
		}
		if (
			this.lowerOpen &&
			this.layer === "conversation" &&
			this.selectedAlias &&
			this.lastTranscriptStartRow >= 0 &&
			event.row >= this.lastTranscriptStartRow &&
			event.row < this.lastTranscriptStartRow + this.lastTranscriptBodyRows
		) {
			const absolute = this.lastTranscriptAbsStart + (event.row - this.lastTranscriptStartRow);
			const id = this.lastTranscriptHitMap.get(absolute);
			if (id) {
				const key = this.lastTranscriptExpandedKey ?? this.selectedAlias;
				let expanded = this.transcriptExpanded.get(key);
				if (!expanded) {
					expanded = new Set();
					this.transcriptExpanded.set(key, expanded);
				}
				if (expanded.has(id)) expanded.delete(id);
				else expanded.add(id);
				this.deps.notify();
				return true;
			}
		}
		return false;
	}

	private applyScrollTop(kind: "list" | "lower", scrollTop: number, maxScroll: number): void {
		const next = clamp(Math.round(scrollTop), 0, Math.max(0, maxScroll));
		if (kind === "list") {
			this.listScroll = next;
			return;
		}
		if (this.layer === "context") {
			this.contextScroll = next;
			return;
		}
		// Transcript uses an offset from the latest line; scrollTop is top-based.
		this.transcriptOffset = Math.max(0, maxScroll - next);
	}

	private scrollbarGeometry(
		kind: "list" | "lower",
		top: number,
		height: number,
		contentRows: number,
		viewportRows: number,
		scrollTop: number,
	) {
		if (height <= 0 || contentRows <= viewportRows) return undefined;
		const maxScroll = Math.max(0, contentRows - viewportRows);
		const thumbHeight = Math.max(Math.min(2, height), Math.min(height, Math.round((height * height) / contentRows)));
		const maxThumbTop = Math.max(0, height - thumbHeight);
		const offset = maxScroll === 0 ? 0 : Math.round((clamp(scrollTop, 0, maxScroll) / maxScroll) * maxThumbTop);
		return {
			kind,
			top,
			height,
			contentRows,
			viewportRows,
			scrollTop: clamp(scrollTop, 0, maxScroll),
			maxScroll,
			thumbTop: top + offset,
			thumbHeight,
			maxThumbTop,
		};
	}

	private paintScrollbar(
		lines: string[],
		width: number,
		theme: any,
		spec: NonNullable<ReturnType<DiscussPanel["scrollbarGeometry"]>>,
	): void {
		const column = Math.max(0, width - 1);
		for (let offset = 0; offset < spec.height; offset++) {
			const row = spec.top + offset;
			if (row < 0 || row >= lines.length) continue;
			const isThumb = row >= spec.thumbTop && row < spec.thumbTop + spec.thumbHeight;
			const dragging = this.scrollbarDrag?.kind === spec.kind;
			const glyph = isThumb ? (dragging ? "█" : "┃") : "│";
			const styled = theme.fg(isThumb ? "scrollbarThumb" : "scrollbarTrack", glyph);
			const hovered = isThumb && this.scrollbarHover === spec.kind && typeof theme.bold === "function";
			lines[row] = compositeTuiLine(lines[row] ?? "", hovered ? theme.bold(styled) : styled, column, 1, width);
		}
	}

	private paintScrollbarRegion(
		lines: string[],
		width: number,
		theme: any,
		kind: "list" | "lower",
		top: number,
		height: number,
		contentRows: number,
		viewportRows: number,
		scrollTop: number,
	): void {
		const spec = this.scrollbarGeometry(kind, top, height, contentRows, viewportRows, scrollTop);
		if (!spec) return;
		this.lastScrollbars.push(spec);
		this.paintScrollbar(lines, width, theme, spec);
	}

	private scrollbarPress(event: any, context: any): boolean {
		const width = Number.isFinite(context?.width) ? Number(context.width) : this.lastWidth;
		const x = typeof event.x === "number" ? event.x : undefined;
		const row = typeof context?.row === "number" ? context.row : event.y;
		if (x !== width - 1) return false;
		if (typeof row !== "number") return false;
		const spec = this.lastScrollbars.find((item) => row >= item.top && row < item.top + item.height);
		if (!spec) return false;
		const onThumb = row >= spec.thumbTop && row < spec.thumbTop + spec.thumbHeight;
		const grabOffset = onThumb ? row - spec.thumbTop : Math.floor(spec.thumbHeight / 2);
		const thumbOffset = clamp(row - spec.top - grabOffset, 0, spec.maxThumbTop);
		const scrollTop = spec.maxThumbTop === 0 ? 0 : (thumbOffset / spec.maxThumbTop) * spec.maxScroll;
		this.applyScrollTop(spec.kind, scrollTop, spec.maxScroll);
		this.scrollbarDrag = {
			kind: spec.kind,
			startScreenY: typeof event.screenY === "number" ? event.screenY : row,
			startThumbOffset: thumbOffset,
			maxThumbTop: spec.maxThumbTop,
			maxScroll: spec.maxScroll,
		};
		this.deps.notify();
		return true;
	}

	private scrollbarDragMove(event: any, finish: boolean): boolean {
		const drag = this.scrollbarDrag;
		if (!drag) return false;
		const pointer = typeof event.screenY === "number" ? event.screenY : event.y;
		if (typeof pointer === "number") {
			const nextOffset = clamp(drag.startThumbOffset + (pointer - drag.startScreenY), 0, drag.maxThumbTop);
			const scrollTop = drag.maxThumbTop === 0 ? 0 : (nextOffset / drag.maxThumbTop) * drag.maxScroll;
			this.applyScrollTop(drag.kind, scrollTop, drag.maxScroll);
		}
		if (finish) this.scrollbarDrag = undefined;
		this.deps.notify();
		return true;
	}

	handleMouse(event: any, context: unknown): TuiMouseEventResult | undefined {
		const row = typeof (context as any)?.row === "number" ? (context as any).row : event.y;
		if (event.type === "move") {
			const x = typeof event.x === "number" ? event.x : undefined;
			const hover =
				x === this.lastWidth - 1 && typeof row === "number"
					? this.lastScrollbars.find((item) => row >= item.top && row < item.top + item.height)?.kind
					: undefined;
			if (hover !== this.scrollbarHover) {
				this.scrollbarHover = hover;
				return { handled: true, render: true };
			}
			return undefined;
		}
		if (event.type === "wheel") {
			if (!event.wheelDelta) return { handled: true };
			// event.wheelDelta already carries the host's accelerated line count (same unit as main chat).
			const raw = Number(event.wheelDelta);
			const amount = Math.max(1, Math.floor(Math.abs(raw)));
			const inLower = this.lastLowerStartRow >= 0 && row >= this.lastLowerStartRow && this.lowerOpen;
			if (inLower) {
				if (this.layer === "context") {
					this.contextScroll = Math.max(0, this.contextScroll + (raw < 0 ? -amount : amount));
				} else if (raw < 0) {
					this.transcriptOffset += amount;
				} else {
					this.transcriptOffset = Math.max(0, this.transcriptOffset - amount);
				}
			} else {
				this.listScroll = Math.max(0, this.listScroll + (raw < 0 ? -amount : amount));
			}
			return { handled: true, render: true };
		}
		if (event.type === "press" && event.button === "left") {
			this.scrollbarDrag = undefined;
			if (this.scrollbarPress(event, context)) {
				return { handled: true, capture: true, render: true };
			}
			if (row === this.lastDividerRow) {
				this.dragging = {
					startY: event.screenY,
					startRatio: this.splitRatio,
					usable: Math.max(1, this.lastUsableRows),
				};
				return { handled: true, capture: true, render: false };
			}
			return undefined;
		}
		if ((event.type === "drag" || event.type === "release") && this.scrollbarDrag) {
			this.scrollbarDragMove(event, event.type === "release");
			return { handled: true, render: true };
		}
		if (event.type === "drag" && this.dragging) {
			const delta = event.screenY - this.dragging.startY;
			this.splitRatio = clamp(this.dragging.startRatio + delta / this.dragging.usable, MIN_RATIO, MAX_RATIO);
			this.deps.notify();
			return { handled: true, render: true };
		}
		if (event.type === "release" && this.dragging) {
			const delta = event.screenY - this.dragging.startY;
			this.splitRatio = clamp(this.dragging.startRatio + delta / this.dragging.usable, MIN_RATIO, MAX_RATIO);
			const ratio = this.splitRatio;
			this.dragging = undefined;
			this.deps.onSplitRatioChange(ratio);
			this.deps.notify();
			return { handled: true, render: true };
		}
		return undefined;
	}

	private formatBinding(binding: string): string {
		return binding
			.split("+")
			.filter(Boolean)
			.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
			.join("+");
	}

	footerHint(_context: unknown): string {
		const kb = this.config()?.keybindings ?? {
			discussInterrupt: "alt+x",
			discussInject: "alt+s",
			discussContext: "alt+c",
		};
		const interrupt = this.formatBinding(kb.discussInterrupt);
		const inject = this.formatBinding(kb.discussInject);
		const context = this.formatBinding(kb.discussContext);
		if (!this.lowerOpen || !this.selectedAlias) {
			return " Enter 打开 · Esc 返回主对话\n ← → 切换";
		}
		if (this.layer === "context") {
			return ` ↑↓ 选择分类 · Enter 打开内容\n ${context}/Esc 返回对话\n ← → 切换`;
		}
		return ` ${interrupt} 打断 · ${inject} 注入主对话\n ${context} Context · Esc 返回列表\n ← → 切换`;
	}

	private threadOverviewAgent(
		thread: DiscussThreadSummary,
		warnPercent: number,
		warnBasis: "usable" | "window",
		reserveTokens: number,
		warnTokens: number | null,
	): OverviewAgent {
		const usage = normalizeContextUsage(thread.contextUsage, {
			window: thread.contextWindow,
			warnPercent,
			warnBasis,
			reserveTokens,
			warnTokens,
		});
		return {
			alias: chatLabel(thread.alias),
			role: "discuss",
			label: thread.label,
			status: thread.status,
			route: thread.route,
			contextPercent: usage.percent,
			contextWarn: usage.warn,
			cachePercent: usage.cachePercent,
			contextTokens: usage.tokens,
			contextWindow: usage.window,
			elapsedMs: thread.elapsedMs ?? null,
			contextMode: typeof thread.context?.mode === "string" ? thread.context.mode : undefined,
			interrupted: thread.outcome?.aborted === true || thread.outcome?.hostStatus === "aborted",
		};
	}

	/** Bottom-right status line for the Discuss panel: cache hit + context usage. */
	footerStatus(): string | undefined {
		const threads: DiscussThreadSummary[] = this.deps.getRuntime()?.discussThreads?.() ?? [];
		if (threads.length === 0) return undefined;
		const thread = threads.find((t) => t.alias === this.selectedAlias) ?? threads[0];
		if (!thread) return undefined;
		const usage = normalizeContextUsage(thread.contextUsage, { window: thread.contextWindow });
		return formatCacheContext(usage.cachePercent, usage.percent, " | ");
	}

	render(context: { width: number; height: number; theme: Theme; focused: boolean }): string[] {
		const width = Math.max(10, Math.floor(context.width));
		const height = Math.max(1, Math.floor(context.height));
		const theme = scopedTheme(context.theme, "subagents.discuss");
		this.currentTheme = theme;
		this.lastWidth = width;
		this.lastScrollbars = [];
		this.editorStub.terminal.rows = Math.max(24, height);
		this.editorStub.terminal.columns = width;
		const runtime = this.deps.getRuntime();
		const threads: DiscussThreadSummary[] = runtime?.discussThreads?.() ?? [];
		if (this.selectedAlias && !threads.some((t) => t.alias === this.selectedAlias)) {
			this.selectedAlias = undefined;
			this.lowerOpen = false;
		}
		if (this.listSelectedAlias && !threads.some((t) => t.alias === this.listSelectedAlias)) {
			this.listSelectedAlias = undefined;
		}
		const listSelectedAlias = this.lowerOpen ? this.selectedAlias : (this.listSelectedAlias ?? this.selectedAlias);
		const cfg = this.config();
		if (cfg && !this.dragging) this.splitRatio = clamp(cfg.ui.discussSplitRatio, MIN_RATIO, MAX_RATIO);
		const warnPercent = cfg?.context.warnPercent ?? 65;
		const warnBasis = cfg?.context.warnBasis ?? "window";
		const reserveTokens = cfg?.context.reserveTokens ?? 16384;
		const warnTokens = cfg?.context.warnTokens ?? null;
		const lines: string[] = [];
		const push = (line: string) => lines.push(truncateToWidth(line, width, "…"));
		const selectedThread = threads.find((t) => t.alias === this.selectedAlias);
		const header = ` Chat · ${threads.length} thread${threads.length === 1 ? "" : "s"}${selectedThread ? ` · ${chatLabel(selectedThread.alias)}` : ""}`;
		push(
			theme.fg("text", theme.bold(header)) + (this.statusMessage ? theme.fg("dim", ` · ${this.statusMessage}`) : ""),
		);
		const contentHeight = Math.max(1, height - 1);
		this.lastListHitMap = new Map();
		this.lastContextHitMap = new Map();
		this.lastContextCategories = [];
		this.lastContextStartRow = -1;
		this.lastDividerRow = -1;
		this.lastLowerStartRow = -1;

		if (threads.length === 0) {
			push(renderCardDivider(width, theme));
			push(theme.fg("dim", " No Chat threads yet."));
			push(theme.fg("dim", " Use /chat new (clean) or /chat new fork (all completed turns)."));
			return lines.slice(0, height);
		}

		const usable = this.lowerOpen ? Math.max(1, contentHeight - 1) : contentHeight;
		const editorLines: string[] = [];
		if (this.lowerOpen && selectedThread && this.layer === "conversation") {
			this.editor.focused = Boolean(context.focused);
			const innerWidth = Math.max(1, width - 4);
			const innerLines = this.editor.render(innerWidth).map((line) => String(line));
			editorLines.push(
				...renderEditorFrame(innerLines, width, {
					focused: Boolean(context.focused),
					theme: scopedTheme(theme, "discuss.composer") as any,
				}),
			);
		} else {
			this.editor.focused = false;
		}

		let listRows = contentHeight;
		let lowerRows = 0;
		if (this.lowerOpen) {
			// Keep at least one full 4-line card visible (plus the header divider)
			// whenever the panel is tall enough; never let the divider squeeze the
			// list viewport down to a clipping 3-row sliver.
			const maxListRows = Math.max(1, usable - 4);
			const desiredViewport = clamp(Math.max(4, Math.floor(usable * this.splitRatio)), 1, maxListRows);
			listRows = Math.min(Math.max(1, usable - 1), desiredViewport + 1);
			lowerRows = Math.max(1, usable - listRows);
			if (this.layer === "conversation" && editorLines.length > 0) {
				const neededLower = Math.min(Math.max(1, usable - 1), Math.max(4, editorLines.length + 1));
				if (neededLower > lowerRows) {
					lowerRows = neededLower;
					listRows = Math.max(1, usable - lowerRows);
				}
			}
			this.lastUsableRows = usable;
		}
		const headerDivider = listRows >= 2;
		const listViewportRows = headerDivider ? listRows - 1 : listRows;

		// Same card renderer as the Subagents panel: 3 lines + blank separator.
		const flat: Array<{ line: string; alias?: string }> = [];
		for (const thread of threads) {
			if (flat.length > 0) flat.push({ line: renderCardDivider(width, theme) });
			const card = renderAgentCardLines(
				this.threadOverviewAgent(thread, warnPercent, warnBasis, reserveTokens, warnTokens),
				width,
				theme,
				{ selected: thread.alias === listSelectedAlias, injected: this.injected.has(thread.alias) },
			);
			for (let i = 0; i < card.length; i++) {
				flat.push({ line: card[i]!, alias: thread.alias });
			}
		}
		if (listSelectedAlias && this.revealSelected) {
			const selRows = flat
				.map((item, idx) => ({ item, idx }))
				.filter(({ item }) => item.alias === listSelectedAlias);
			if (selRows.length > 0) {
				const start = selRows[0]!.idx;
				const end = selRows[selRows.length - 1]!.idx;
				if (start < this.listScroll) this.listScroll = start;
				else if (end >= this.listScroll + listViewportRows)
					this.listScroll = Math.max(0, end - listViewportRows + 1);
			}
			this.revealSelected = false;
		}
		if (headerDivider) push(renderCardDivider(width, theme));
		this.listScroll = clamp(this.listScroll, 0, Math.max(0, flat.length - listViewportRows));
		for (let i = 0; i < listViewportRows; i++) {
			const item = flat[this.listScroll + i];
			if (!item) {
				push("");
				continue;
			}
			const rowIndex = lines.length;
			push(item.line);
			if (item.alias) this.lastListHitMap.set(rowIndex, item.alias);
		}
		if (!this.lowerOpen) {
			lines.length = Math.min(lines.length, height);
			return lines.slice(0, height);
		}
		this.lastDividerRow = lines.length;
		push(
			renderSplitDivider(width, theme, {
				label: "Chat",
				active: this.dragging !== undefined || Boolean((context as any)?.focused),
				dragging: this.dragging !== undefined,
			}),
		);
		this.lastLowerStartRow = lines.length;
		this.lastTranscriptHitMap = new Map();
		this.lastTranscriptStartRow = -1;
		this.lastTranscriptBodyRows = 0;
		this.lastJumpButton = undefined;
		if (!selectedThread) {
			for (let i = 0; i < lowerRows; i++) push(i === 0 ? theme.fg("dim", " No thread selected.") : "");
			return lines.slice(0, height);
		}
		if (this.layer === "context") {
			const usage = buildChildContextLines(selectedThread.sessionFile, {
				width: Math.max(10, width - 1),
				theme,
				modelLabel: `${selectedThread.route.provider}/${selectedThread.route.model}`,
				contextWindow: selectedThread.contextWindow,
				contextUsage: selectedThread.contextUsage,
				reserveTokens: cfg?.context.reserveTokens,
				agentDir: this.deps.getAgentDir(),
				selectedCategoryId: this.contextCategoryId,
				focused: Boolean(context.focused),
			});
			const src = usage.lines.length > 0 ? usage.lines : [" Context data unavailable"];
			this.lastContextCategories = (usage.categories ?? []).map((c: any) => ({ id: c.id, label: c.label }));
			this.lastContextHitMap = usage.hitMap ?? new Map();
			if (usage.selectedCategoryId) this.contextCategoryId = usage.selectedCategoryId;
			this.contextScroll = clamp(this.contextScroll, 0, Math.max(0, src.length - lowerRows));
			this.lastContextStartRow = lines.length;
			this.lastContextVisibleRows = lowerRows;
			const slice = src.slice(this.contextScroll, this.contextScroll + lowerRows);
			const contextTop = lines.length;
			for (let i = 0; i < lowerRows; i++) push(slice[i] ?? "");
			this.paintScrollbarRegion(
				lines,
				width,
				theme,
				"lower",
				contextTop,
				lowerRows,
				src.length,
				lowerRows,
				this.contextScroll,
			);
			return lines.slice(0, height);
		}
		// Conversation: shared PhysGo transcript renderer + auto-growing main-style Editor.
		const snap = readTranscriptSnapshot(selectedThread.sessionFile);
		let transcriptLines: string[];
		this.lastTranscriptHitMap = new Map();
		if (snap.available) {
			const key = selectedThread.sessionFile ?? this.selectedAlias ?? "discuss";
			this.lastTranscriptExpandedKey = key;
			let expanded = this.transcriptExpanded.get(key);
			if (!expanded) {
				expanded = new Set();
				this.transcriptExpanded.set(key, expanded);
			}
			// Leave the rightmost column for the draggable scrollbar so it never covers text.
			const rendered = snap.render(theme, Math.max(10, width - 1), expanded);
			transcriptLines = rendered.lines;
			this.lastTranscriptHitMap = rendered.hitMap;
		} else {
			transcriptLines = [
				theme.fg(
					"dim",
					selectedThread.sessionFile ? " Transcript unavailable." : " No messages yet. Type below to start.",
				),
			];
		}

		let composerLines = editorLines;
		const maxComposer = Math.max(1, lowerRows);
		if (composerLines.length > maxComposer) {
			if (maxComposer === 1) composerLines = composerLines.slice(0, 1);
			else composerLines = [composerLines[0]!, ...composerLines.slice(-(maxComposer - 1))];
		}
		const composerRows = Math.min(composerLines.length, Math.max(1, lowerRows - 1));
		const shownComposer = composerLines.slice(0, composerRows);
		const bodyRows = Math.max(0, lowerRows - composerRows);
		const maxOffset = Math.max(0, transcriptLines.length - bodyRows);
		this.transcriptOffset = clamp(this.transcriptOffset, 0, maxOffset);
		const start = Math.max(0, transcriptLines.length - bodyRows - this.transcriptOffset);
		const bodySlice = transcriptLines.slice(start, start + bodyRows);
		this.lastTranscriptStartRow = lines.length;
		this.lastTranscriptAbsStart = start;
		this.lastTranscriptBodyRows = bodyRows;
		for (let i = 0; i < bodyRows; i++) push(bodySlice[i] ?? "");
		if (this.transcriptOffset > 0 && bodyRows > 0 && transcriptLines.length > bodyRows) {
			const label = truncateToWidth(" ↓ Jump to latest message ", Math.max(1, width - 2), "…");
			const labelWidth = visibleWidth(label);
			const col = Math.max(1, Math.floor((width - labelWidth) / 2));
			const row = this.lastTranscriptStartRow + bodyRows - 1;
			const button = theme.bg("selectedBg", theme.fg("text", label));
			lines[row] = compositeTuiLine(lines[row] ?? "", button, col, labelWidth, width);
			this.lastJumpButton = { row, col, width: labelWidth };
		}
		if (bodyRows > 0) {
			const scrollTop = Math.max(0, transcriptLines.length - bodyRows - this.transcriptOffset);
			this.paintScrollbarRegion(
				lines,
				width,
				theme,
				"lower",
				this.lastTranscriptStartRow,
				bodyRows,
				transcriptLines.length,
				bodyRows,
				scrollTop,
			);
		}
		for (let i = 0; i < shownComposer.length && lines.length < height; i++) push(shownComposer[i] ?? "");
		while (lines.length < height) push("");
		return lines.slice(0, height);
	}
}
