import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { scopedTheme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	type SettingItem,
	SettingsList,
	type TUI,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { isFixedSidebarPanel } from "./sidebar-model.ts";
import type { SidebarPanelGroup } from "./sidebar-types.ts";

/** Minimal controller controls used by `/sidebar` settings; keeps host wiring host-neutral. */
export interface SidebarSettingsController {
	getAllPanels(): SidebarPanelGroup[];
	isPanelEnabled(panelId: string): boolean;
	setPanelEnabled(panelId: string, enabled: boolean): void;
}

class SidebarSettingsComponent extends Container {
	private readonly tui: TUI;
	private readonly list: SettingsList;

	constructor(tui: TUI, list: SettingsList, title: Component) {
		super();
		this.tui = tui;
		this.list = list;
		this.addChild(title);
		this.addChild(list);
	}

	get capturesViewportInput(): boolean {
		return this.list.capturesViewportInput;
	}

	handleInput(data: string): void {
		this.list.handleInput(data);
		this.tui.requestRender();
	}
}

/** Inline `/sidebar` settings: lists registered panels and persists enable/disable toggles. */
export async function openSidebarSettings(
	ctx: ExtensionCommandContext,
	controller: SidebarSettingsController,
): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify("/sidebar requires TUI mode", "error");
		return;
	}
	const panels = controller.getAllPanels();
	if (panels.length === 0) {
		ctx.ui.notify("No sidebar panels are registered.", "info");
		return;
	}
	await ctx.ui.custom<void>((tui, theme, _kb, done) => {
		theme = scopedTheme(theme, "sidebar.settings");
		const title: Component = {
			render(width: number): string[] {
				return [
					truncateToWidth(theme.fg("text", theme.bold("Sidebar panels")), width),
					truncateToWidth(theme.fg("dim", "  Enter/Space toggles · Esc closes · changes save immediately"), width),
					"",
				];
			},
			invalidate(): void {},
		};
		const items: SettingItem[] = panels.map((panel) => {
			const fixed = isFixedSidebarPanel(panel.id);
			const title = panel.id === "discuss" ? "Chat" : panel.title;
			return {
				id: panel.id,
				label: fixed ? `${title} (fixed)` : title,
				description: fixed ? `${title} · always enabled (cannot be disabled)` : `Panel id: ${panel.id}`,
				currentValue: fixed ? "fixed" : controller.isPanelEnabled(panel.id) ? "enabled" : "disabled",
				...(fixed ? {} : { values: ["enabled", "disabled"] }),
			};
		});
		const listTheme = {
			label: (text: string, selected: boolean) => (selected ? theme.fg("accent", text) : text),
			value: (text: string, selected: boolean) => theme.fg(selected ? "accent" : "muted", text),
			description: (text: string) => theme.fg("dim", text),
			cursor: theme.fg("accent", "→ "),
			hint: (text: string) => theme.fg("dim", text),
		};
		const list = new SettingsList(
			items,
			Math.min(items.length + 2, 15),
			listTheme,
			(id, newValue) => {
				if (isFixedSidebarPanel(id)) return;
				controller.setPanelEnabled(id, newValue === "enabled");
				tui.requestRender();
			},
			() => done(undefined),
		);
		return new SidebarSettingsComponent(tui, list, title);
	});
}
