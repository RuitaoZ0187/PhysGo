import type { SidebarPanelGroup, SidebarSectionEntry } from "./sidebar-types.ts";

/** Panels that are always present and cannot be disabled from /sidebar. */
export const FIXED_SIDEBAR_PANELS: ReadonlySet<string> = new Set(["discuss"]);

export function isFixedSidebarPanel(panelId: string): boolean {
	return FIXED_SIDEBAR_PANELS.has(panelId);
}

function titleFromId(id: string): string {
	if (id.length === 0) return "Sidebar";
	return id.charAt(0).toUpperCase() + id.slice(1);
}

/** Group sections by panel id, preserving registration order as the tiebreaker. */
export function buildPanelGroups(entries: readonly SidebarSectionEntry[]): SidebarPanelGroup[] {
	const groups = new Map<string, { group: SidebarPanelGroup; firstRegistration: number }>();
	for (const entry of entries) {
		const definition = entry.definition;
		let slot = groups.get(definition.panelId);
		if (!slot) {
			slot = {
				group: {
					id: definition.panelId,
					title: definition.panelTitle?.trim() || titleFromId(definition.panelId),
					order: definition.panelOrder ?? 0,
					sections: [],
				},
				firstRegistration: entry.registrationId,
			};
			groups.set(definition.panelId, slot);
		} else {
			if (definition.panelTitle?.trim()) slot.group.title = definition.panelTitle.trim();
			if (definition.panelOrder !== undefined) slot.group.order = definition.panelOrder;
		}
		slot.group.sections.push(entry);
	}
	const panels = [...groups.values()].map(({ group }) => ({
		...group,
		sections: group.sections.slice().sort((a, b) => {
			const ao = a.definition.order ?? 0;
			const bo = b.definition.order ?? 0;
			return ao - bo || a.registrationId - b.registrationId;
		}),
	}));
	panels.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
	return panels;
}

export function enabledPanelGroups(
	entries: readonly SidebarSectionEntry[],
	disabledPanels: readonly string[],
): SidebarPanelGroup[] {
	const disabled = new Set(disabledPanels);
	return buildPanelGroups(entries).filter((panel) => isFixedSidebarPanel(panel.id) || !disabled.has(panel.id));
}

export function resolveActivePanelId(
	panels: readonly SidebarPanelGroup[],
	requestedId: string | undefined,
): string | undefined {
	if (panels.length === 0) return undefined;
	if (requestedId && panels.some((panel) => panel.id === requestedId)) return requestedId;
	return panels[0]!.id;
}
