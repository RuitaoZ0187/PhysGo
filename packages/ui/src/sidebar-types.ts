import type { Theme } from "./native-theme.ts";

/**
 * Sidebar theme boundary. Native UI code consumes the structural `Theme`, while
 * still-unmigrated Pi-facing consumers still require the nominal Pi Theme class;
 * `Theme & any` keeps both sides assignable until that boundary is migrated.
 */
type SidebarTheme = Theme & any;

export interface SidebarRenderContext {
	/** Available columns for the section (full sidebar width, including padding). */
	width: number;
	/** Visible content rows available to the active panel. */
	height: number;
	theme: SidebarTheme;
	focused: boolean;
}

export interface SidebarSectionClickEvent {
	/** Row inside the section's rendered line block (zero-based). */
	row: number;
	/** Column inside the sidebar view. */
	x: number;
}

export interface SidebarSectionDefinition {
	/** Globally unique section id, e.g. "plan.goal". */
	id: string;
	/** Panel id that groups sections into one clickable tab. */
	panelId: string;
	/** Panel title; the first section of a panel supplies it. */
	panelTitle?: string;
	/** Tab order (ascending; default 0). */
	panelOrder?: number;
	/** Section order inside the panel (ascending; default 0). */
	order?: number;
	/** Render read-only lines for the section. */
	render(context: SidebarRenderContext): string[];
	/** Optional key handler when the sidebar is focused; return true when consumed. */
	// biome-ignore lint/suspicious/noConfusingVoidType: preserves legacy optional callback return type
	handleInput?(data: string, context: SidebarRenderContext): boolean | void;
	/** Optional left-click handler on a rendered content row; return true when consumed. */
	// biome-ignore lint/suspicious/noConfusingVoidType: preserves legacy optional callback return type
	handleClick?(event: SidebarSectionClickEvent, context: SidebarRenderContext): boolean | void;
	/** Only read-only category navigation is eligible while a preview covers the main pane. */
	handlePreviewClick?(event: SidebarSectionClickEvent, context: SidebarRenderContext): boolean;
	/** Optional one-shot section-local line to reveal after a consumed key. */
	revealLine?(): number | undefined;
	/** Optional predicate allowing mouse clicks/wheel on this section while a single modal is open. */
	allowModalInteraction?(context: SidebarRenderContext): boolean;
	/** Optional mouse hook for press/drag/release inside the section block. */
	handleMouse?(event: any, context: SidebarRenderContext & { row: number }): any;
	/** Optional footer hint override when this panel is focused. */
	footerHint?(context: SidebarRenderContext): string | undefined;
	/** Optional right-aligned status shown on the bottom footer row (e.g. cache/ctx). */
	footerStatus?(context: SidebarRenderContext): string | undefined;
}

export interface SidebarSectionEntry {
	definition: SidebarSectionDefinition;
	registrationId: number;
}

export interface SidebarPanelGroup {
	readonly tone?: "warning" | "error";
	id: string;
	title: string;
	order: number;
	sections: SidebarSectionEntry[];
}
