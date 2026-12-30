import { lstatSync } from "node:fs";
import { type AgentSession, FramedContainer, type Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	HStack,
	matchesKey,
	type SettingItem,
	SettingsList,
	type TUI,
	type TuiMouseEvent,
	truncateToWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { AgentsPanel } from "@physgo/subagents";
import {
	canSplit,
	clampCompactHeight,
	clampRatio,
	DEFAULT_SIDEBAR_CONFIG,
	isFixedSidebarPanel,
	loadSidebarConfig,
	matchesAppAction,
	resolveActivePanelId,
	resolveSplit,
	type SidebarConfig,
	type SidebarPanelGroup,
	SidebarView,
	type SidebarViewHost,
	saveSidebarConfig,
	sidebarConfigPath,
} from "@physgo/ui";
import type { StateWork } from "../state-work.ts";
import { createAgentSection } from "./agent-panel.ts";
import { createDiscussionViewport } from "./discussion-editor.ts";
import { createDiscussionSection, type OpenChildContext } from "./discussion-section.ts";
import { createContextSection } from "./sidebar-context.ts";
import { createStateSection } from "./state-section.ts";

const panels = [
	{ id: "state", title: "State", order: 5 },
	{ id: "discuss", title: "Chat", order: 6 },
	{ id: "plan", title: "Plan", order: 10 },
	{ id: "subagents", title: "Subagents", order: 15 },
	{ id: "context", title: "Context", order: 20 },
] as const;

interface SidebarOptions {
	state?: () => StateWork | undefined;
	insertState?: (text: string) => void;
	readonly openChildContext?: OpenChildContext;
	readonly openContextDetail?: (categoryId: string) => void;
	readonly agentDir: string;
	readonly agentPanel?: () => AgentsPanel | undefined;
	readonly agentsPanel?: () => {
		readonly agents: readonly string[];
		readonly discuss: readonly string[];
		readonly focused: boolean;
	};
	readonly notify?: (text: string) => void;
	readonly hideCompact?: () => boolean;
	readonly inspectingContext?: () => boolean;
	readonly dismissContextDetail?: () => void;
	readonly leaveDiscuss?: () => void;
	readonly openDiscuss?: (alias?: string) => void;
	readonly threads?: () => readonly string[];
	readonly spinner?: () => string;
	readonly composer?: (width: number, height: number, alias: string, focused: boolean) => string[];
	readonly pasteComposer?: (data: string) => void;
	readonly clickComposer?: (alias: string, row: number, x: number, paste?: boolean) => void;
	readonly discussKeys?: () => { discussInterrupt: string; discussInject: string; discussContext: string } | undefined;
	readonly discussDefault?: () => "clean" | "fork" | undefined;
	readonly discussSplitRatio?: () => number | undefined;
}

function isSafeConfig(agentDir: string): boolean {
	try {
		const stat = lstatSync(sidebarConfigPath(agentDir));
		return stat.isFile() && stat.nlink === 1;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

function openConfig(agentDir?: string): SidebarConfig {
	const config = agentDir && isSafeConfig(agentDir) ? loadSidebarConfig(agentDir) : DEFAULT_SIDEBAR_CONFIG;
	return {
		...config,
		disabledPanels: config.disabledPanels.filter(
			(id) => panels.some((panel) => panel.id === id) && !isFixedSidebarPanel(id),
		),
	};
}

export function createSidebar(
	session: () => AgentSession,
	plan: (width: number, theme: Theme) => string | string[],
	modal: () => boolean,
	options?: SidebarOptions,
) {
	const config = openConfig(options?.agentDir);
	const discussion = createDiscussionViewport();
	// Regular Pi mounts widgets above the editor even when the terminal is wide.
	let currentTui: TUI | undefined;
	const splitAvailable = (columns: number, rows: number) => currentTui?.mode !== "regular" && canSplit(columns, rows);
	let discussContextInput: ((data: string) => boolean) | undefined;
	let switchPanel = (delta: number) => {
		void delta;
	};
	if (!config.activePanel) config.activePanel = "discuss";
	if (options && !lstatSync(sidebarConfigPath(options.agentDir), { throwIfNoEntry: false })) {
		config.compactHeight = 12;
		config.widthRatio = 0.683206106870229;
	}
	let requestRender = () => {};
	let settingsTheme: Theme | undefined;
	let restoreMainFocus = () => {};
	let focusSidebar = () => {};
	let stateSessions = () => {};
	let resetAgents = () => {};
	let detailAlias: () => string | undefined = () => undefined;
	let agentDraftFocused = () => false;

	let releaseForShortcut = (_key: string) => {};
	let savedConfig: string | undefined;
	let pendingPersist: ReturnType<typeof setTimeout> | undefined;
	function persist() {
		clearTimeout(pendingPersist);
		pendingPersist = undefined;
		if (!options) return;
		const next = JSON.stringify(config);
		if (next === savedConfig) return;
		if (isSafeConfig(options.agentDir) && saveSidebarConfig(options.agentDir, config)) savedConfig = next;
		else options.notify?.("Sidebar settings could not be saved.");
	}
	function update() {
		persist();
		requestRender();
	}
	const enabled = (id: string) => isFixedSidebarPanel(id) || !config.disabledPanels.includes(id);
	let lastStateOpen = -Infinity;
	function choosePanel(id: string, selectingWork = false) {
		if (!panels.some((panel) => panel.id === id) || !enabled(id)) return false;
		// Chat blur notifies syncDiscuss synchronously. Switch first so that blur
		// cannot consume the editor focus target needed by Esc in the new panel.
		config.activePanel = id;
		if (id === "state" && !selectingWork) {
			const work = options?.state?.();
			const now = performance.now();
			// Reuse the same local view for a burst of tab clicks. Explicit S/R always reload.
			if (work && (work.includeHistory || now - lastStateOpen >= 200)) {
				work.open();
				lastStateOpen = now;
			}
		}
		if (id !== "discuss") options?.leaveDiscuss?.();
		if (id !== "subagents") resetAgents();
		return true;
	}

	type MountSettings = (mount: (component: Component) => () => void, signal: AbortSignal) => Promise<void>;

	async function openSettings(show: (create: MountSettings) => Promise<unknown>) {
		await show((mount, signal) => {
			if (signal.aborted) return Promise.resolve();
			const color = (token: ThemeColor, text: string) => settingsTheme?.fg(token, text) ?? text;
			const items: SettingItem[] = panels.map(({ id, title }) => {
				const fixed = isFixedSidebarPanel(id);
				return {
					id,
					label: fixed ? `${title} (fixed)` : title,
					description: fixed ? `${title} · always enabled (cannot be disabled)` : `Panel id: ${id}`,
					currentValue: fixed ? "fixed" : enabled(id) ? "enabled" : "disabled",
					values: fixed ? undefined : ["enabled", "disabled"],
				};
			});
			return new Promise<void>((resolve) => {
				let unmount: () => void;
				function close() {
					signal.removeEventListener("abort", close);
					unmount();
					resolve();
				}
				const list = new SettingsList(
					items,
					items.length,
					{
						label: (text, selected) => (selected ? color("accent", text) : text),
						value: (text, selected) => color(selected ? "accent" : "muted", text),
						description: (text) => color("dim", text),
						cursor: color("accent", "→ "),
						hint: (text) => color("dim", text),
					},
					(id, value) => {
						if (isFixedSidebarPanel(id)) return;
						if (value === "enabled") {
							config.disabledPanels = config.disabledPanels.filter((panel) => panel !== id);
						} else {
							config.disabledPanels.push(id);
							if (config.activePanel === id) config.activePanel = "";
						}
						update();
					},
					close,
				);
				class SidebarSettings extends FramedContainer {
					readonly capturesViewportInput = true;
					handleInput(data: string) {
						list.handleInput(data);
						requestRender();
					}
				}
				const component = new SidebarSettings("Sidebar panels", settingsTheme);
				component.addChild({
					invalidate() {},
					render(width) {
						return [
							truncateToWidth(
								color("dim", "  Enter/Space toggles · Esc closes · changes save immediately"),
								width,
							),
							"",
						];
					},
				});
				component.addChild(list);
				unmount = mount(component);
				signal.addEventListener("abort", close, { once: true });
			});
		});
	}

	function viewport(chat: Component, tui: TUI, theme: Theme, aboveEditor: (view: Component) => void): Component {
		currentTui = tui;
		requestRender = () => tui.requestRender();
		settingsTheme = theme;
		const agents = createAgentSection(
			tui,
			theme,
			() => options?.agentPanel?.(),
			() => splitAvailable(tui.terminal.columns, tui.terminal.rows),
			options?.notify,
			options?.openChildContext,
			options?.agentDir,
			() => {
				if (modal()) return;
				if (options?.agentPanel?.()?.isFocused()) options?.leaveDiscuss?.();
				focusSidebar();
			},
			options?.spinner,
		);
		resetAgents = agents.reset;
		detailAlias = agents.detailAlias;

		function openDiscuss(alias?: string) {
			if (!options?.openDiscuss) return false;
			queueMicrotask(() => {
				if (!config.open || config.activePanel !== "discuss") return;
				restoreMainFocus();
				options.openDiscuss?.(alias);
			});
			return true;
		}
		const discussionSection = createDiscussionSection(
			theme,
			() => options?.agentPanel?.(),
			discussion,
			(width, height, alias) =>
				options?.composer?.(width, height, alias, (host.isSplitActive() ? sidebar : compact).focused) ?? [],
			openDiscuss,
			() => {
				if (!modal()) focusSidebar();
			},
			options?.openChildContext,
			() => config.discussSplitRatio ?? options?.discussSplitRatio?.() ?? 0.3,
			(ratio) => {
				config.discussSplitRatio = ratio;
				update();
			},
			options?.clickComposer,
			options?.discussKeys,
			options?.agentDir,
			options?.discussDefault,
		);
		discussContextInput = discussionSection.contextInput;
		const contents: Record<"plan", (width: number) => string[]> = {
			plan: (width) => {
				const content = plan(width, theme);
				if (Array.isArray(content) && content.length) return content;
				return typeof content === "string" && content
					? wrapTextWithAnsi(content, width)
					: [theme.fg("dim", " Nothing yet")];
			},
		};
		const context = createContextSection(session, options?.agentDir, options?.openContextDetail);
		const stateSection = createStateSection(
			() => options?.state?.(),
			(text) => {
				restoreMainFocus();
				options?.insertState?.(text);
			},
		);
		stateSessions = () => {
			stateSection.openSessions(true);
			requestRender();
		};
		const groups: SidebarPanelGroup[] = panels.map(({ id, title, order }) => ({
			id,
			title,
			order,
			sections: [
				{
					registrationId: order,
					definition:
						id === "state"
							? stateSection
							: id === "context"
								? context
								: id === "subagents"
									? agents.section
									: id === "discuss"
										? discussionSection
										: { id, panelId: id, render: ({ width }) => contents[id](width) },
				},
			],
		}));
		const enabledPanels = () => groups.filter((panel) => enabled(panel.id));
		let compactPreview: number | undefined;
		let priorFocus: Component | null = null;
		const focusHost = tui as TUI & { getFocusedComponent?: () => Component | null };
		const getFocus = () => focusHost.getFocusedComponent?.() ?? null;
		agentDraftFocused = () =>
			getFocus() instanceof SidebarView && config.activePanel === "subagents" && agents.hasDraft();
		const host: SidebarViewHost = {
			tui,
			getTheme: () => theme,
			hasPanelScrollbar: (id) =>
				id === "state" ||
				id === "context" ||
				id === "plan" ||
				(id === "subagents" && (host.isSplitActive() || !agents.visible())),
			isOpen: () => config.open,
			isSplitActive: () => config.open && splitAvailable(tui.terminal.columns, tui.terminal.rows),
			isModalOpen: modal,
			isReadOnlyPreview: options?.inspectingContext,
			dismissReadOnlyPreview: options?.dismissContextDetail,
			getEnabledPanels: enabledPanels,
			getActivePanelId: () => resolveActivePanelId(enabledPanels(), config.activePanel),
			setActivePanel(id) {
				if (!choosePanel(id)) return;
				// Paint every switch, but only persist the last tab in a burst.
				clearTimeout(pendingPersist);
				pendingPersist = setTimeout(persist, 160);
				pendingPersist.unref();
				requestRender();
				const panel = options?.agentPanel?.();
				if (id === "discuss" && panel && !panel.isFocused()) openDiscuss(panel.discussion().open);
			},
			switchPanel(delta) {
				const enabled = enabledPanels();
				const active = resolveActivePanelId(enabled, config.activePanel);
				const index = enabled.findIndex(({ id }) => id === active);
				const next = enabled[(index + delta + enabled.length) % enabled.length];
				if (next) host.setActivePanel(next.id);
			},
			getCompactHeight: () => clampCompactHeight(tui.terminal.rows, compactPreview ?? config.compactHeight),
			previewCompactHeight(next) {
				compactPreview = next;
				requestRender();
			},
			commitCompactHeight(next) {
				compactPreview = undefined;
				config.compactHeight = next;
				update();
			},
			notifySidebarFocusRequested() {
				const current = getFocus();
				if (!(current instanceof SidebarView)) priorFocus = current;
			},
			requestRender,
		};
		restoreMainFocus = () => {
			if (!(getFocus() instanceof SidebarView) || !priorFocus) return;
			tui.setFocus(priorFocus);
			priorFocus = null;
		};
		releaseForShortcut = (key) => {
			if (modal() || key.length !== 1 || !(getFocus() instanceof SidebarView)) return;
			const id = host.getActivePanelId();
			if (id === "discuss" || (id === "subagents" && (agents.visible() || agents.editing() || agents.starting())))
				return;
			// Pi's sidebar hands global Ctrl shortcuts back to the main editor.
			const code = key.charCodeAt(0);
			if (code >= 1 && code <= 26 && code !== 9 && code !== 10 && code !== 13) restoreMainFocus();
		};
		let sidebarPress: number | undefined;
		class WorkspaceSidebar extends SidebarView {
			// The outer sidebar and Discuss paint their own rightmost rail inside
			// the Pi scroll proxy. It is a control, never clipboard content.
			getSelectionRegions() {
				if (!host.isSplitActive()) return undefined;
				return [{ x: 0, y: 0, width: Math.max(1, split().panel - 1), height: tui.terminal.rows }];
			}
			override handleMouse(event: TuiMouseEvent) {
				if (host.isSplitActive() && !modal() && event.type === "press" && event.button === "left")
					agents.parkDraft();
				const result = super.handleMouse(event);
				if (!result && event.type === "press" && event.button === "left" && !host.isSplitActive())
					sidebarPress = event.screenY;
				return result;
			}
			override handleInput(data: string) {
				if (modal()) return;
				// A clipboard paste goes directly to the focused component, bypassing terminal listeners.
				if (
					config.activePanel === "discuss" &&
					options?.agentPanel?.()?.activeAlias() &&
					data.startsWith("\x1b[200~")
				) {
					options.pasteComposer?.(data);
					return;
				}
				if (
					config.activePanel === "subagents" &&
					(agents.editing() || agents.starting()) &&
					this.handleContentInput(data)
				) {
					if (!agents.visible() && !agents.starting()) restoreMainFocus();
					requestRender();
					return;
				}
				if (matchesKey(data, "left")) host.switchPanel(-1);
				else if (matchesKey(data, "right")) host.switchPanel(1);
				else if (matchesKey(data, "escape")) {
					if (this.handleContentInput(data)) {
						if (config.activePanel === "subagents" && !agents.visible()) restoreMainFocus();
						requestRender();
					} else restoreMainFocus();
				} else super.handleInput(data);
			}
		}
		switchPanel = (delta) => host.switchPanel(delta);
		const sidebar = new WorkspaceSidebar(host, false);
		class CompactSidebar extends WorkspaceSidebar {
			override render(width: number) {
				// Keep the complete authorization prompt visible in the editor slot.
				return options?.hideCompact?.() ? [] : super.render(width);
			}
		}
		const compact = new CompactSidebar(host, true);
		aboveEditor(compact);
		focusSidebar = () => {
			const view = host.isSplitActive() ? sidebar : compact;
			view.focusContent();
			host.notifySidebarFocusRequested(view);
			tui.setFocus(view);
		};
		const visible = ({ width, height }: { width: number; height: number }) => {
			const split = config.open && splitAvailable(width, height);
			const active = split ? sidebar : compact;
			const focus = getFocus();
			if (config.open && !modal() && focus instanceof WorkspaceSidebar && focus !== active) {
				// Retain the original editor target while migrating keyboard ownership on resize.
				tui.setFocus(active);
			}
			return split;
		};
		let drag: { x: number; chat: number } | undefined;
		const split = () => resolveSplit(tui.terminal.columns, config.widthRatio);
		const divider = {
			invalidate() {},
			render() {
				return Array.from({ length: tui.terminal.rows }, () => theme.fg("border", "│"));
			},
			handleMouse(event: TuiMouseEvent) {
				if (modal() && !options?.inspectingContext?.()) {
					drag = undefined;
					return undefined;
				}
				if (event.type === "press" && event.button === "left") {
					drag = { x: event.screenX, chat: split().chat };
					return { handled: true, capture: true };
				}
				if (drag && (event.type === "drag" || event.type === "move" || event.type === "release")) {
					config.widthRatio = clampRatio(
						tui.terminal.columns,
						(drag.chat + event.screenX - drag.x + 0.5) / Math.max(1, tui.terminal.columns),
					);
					if (event.type === "release") {
						drag = undefined;
						persist();
					}
					return { handled: true, render: true };
				}
				return undefined;
			},
		};
		// Pi owns the viewport. Resolve the panel width on every layout pass (resize/drag).
		const detail = () => !modal() && config.open && host.getActivePanelId() === "subagents" && agents.visible();
		class Workspace extends HStack {
			override handleMouse(event: TuiMouseEvent) {
				if (event.type !== "press" || event.button !== "left") return;
				const inSidebar = host.isSplitActive() ? event.screenX >= split().chat : sidebarPress === event.screenY;
				sidebarPress = undefined;
				if (inSidebar || modal() || detail()) return;
				if (getFocus() instanceof SidebarView || options?.agentPanel?.()?.isFocused()) {
					options?.leaveDiscuss?.();
					restoreMainFocus();
					requestRender();
				}
				return undefined;
			}
			constructor() {
				super([
					{ component: chat, basis: 0, grow: 1, minSize: 1, visible: () => !detail() },
					{ component: agents.detail, basis: 0, grow: 1, minSize: 1, visible: detail },
					{ component: divider, basis: 1, visible },
					{ component: sidebar, visible },
				]);
				this.entries[3] = {
					component: sidebar,
					visible,
					get basis() {
						return split().panel;
					},
					shrink: 0,
				};
			}
		}
		return new Workspace();
	}
	return {
		viewport,
		flush() {
			if (pendingPersist) persist();
		},
		showsAgent: (alias: string) =>
			config.open && config.activePanel === "subagents" && !modal() && detailAlias() === alias,
		selectWork() {
			if (choosePanel("state", true)) {
				config.open = true;
				focusSidebar();
				update();
				stateSessions();
			}
		},
		isVisible: (panelId: string) => config.open && config.activePanel === panelId && !modal(),
		releaseForShortcut: (key: string) => releaseForShortcut(key),
		agentDraftFocused: () => agentDraftFocused(),
		detailWidth(columns: number, rows: number) {
			return config.open && splitAvailable(columns, rows)
				? resolveSplit(columns, config.widthRatio).chat
				: Math.max(1, columns);
		},
		restoreEditor() {
			restoreMainFocus();
		},
		syncDiscuss() {
			if (modal() || config.activePanel !== "discuss" || !config.open) return;
			const p = options?.agentPanel?.();
			if (p?.isFocused()) focusSidebar();
			else restoreMainFocus();
		},
		discussionInput(data: string, empty: boolean) {
			const p = options?.agentPanel?.();
			if (!p || !p.isFocused()) return false;
			const active = p.activeAlias() ?? (p.contextVisible() ? p.discussion().open : undefined);
			if (active && matchesAppAction(data, "app.tools.expand", "ctrl+o")) {
				if (!p.contextVisible()) discussion.keepStartOnFold();
				p.toggleTools(active);
				return true;
			}
			if (p.contextVisible() && discussContextInput?.(data)) {
				requestRender();
				return true;
			}
			if (empty && (matchesKey(data, "left") || matchesKey(data, "right"))) {
				switchPanel(matchesKey(data, "left") ? -1 : 1);
				focusSidebar();
				return true;
			}
			if ((p.activeAlias() || p.contextVisible()) && discussion.input(data, p.contextVisible())) {
				requestRender();
				return true;
			}
			if (
				p.contextVisible() &&
				!matchesKey(data, "escape") &&
				!matchesKey(data, "ctrl+q") &&
				!data.startsWith("\x1b[<")
			)
				return true;
			return false;
		},
		openSettings,
		focus(name: string): boolean {
			if (!choosePanel(name)) return false;
			config.open = true;
			focusSidebar();
			update();
			return true;
		},
		toggle(name = "") {
			if (name) {
				const id = name.toLowerCase();
				if (!choosePanel(id)) {
					options?.notify?.("Choose an enabled panel in /sidebar.");
					return;
				}
				config.open = true;
				if (id === "subagents" || id === "state") focusSidebar();
			} else {
				config.open = !config.open;
				if (!config.open) {
					resetAgents();
					options?.leaveDiscuss?.();
					restoreMainFocus();
				}
			}
			update();
		},
	};
}
