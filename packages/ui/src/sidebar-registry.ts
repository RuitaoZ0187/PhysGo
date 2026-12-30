/**
 * Process-wide sidebar panel section registry.
 *
 * Other plugins import this tiny module and register read-only sections. The
 * registry is stored on a namespaced global symbol so separately loaded
 * extension module instances (jiti) still share one registry.
 */
import type { SidebarSectionDefinition, SidebarSectionEntry } from "./sidebar-types.ts";

const REGISTRY_KEY = Symbol.for("physgo.sidebar.registry.v1");
const HOST_KEY = Symbol.for("physgo.sidebar.host.v1");

export type SidebarOpenPanelResult = "opened" | "disabled" | "unavailable";

export interface SidebarLayoutInfo {
	readonly splitActive: boolean;
	readonly columns: number;
	readonly rows: number;
	readonly chatColumns: number;
	readonly panelColumns: number;
}

export interface SidebarHostControls {
	openPanel(panelId: string, options?: { focus?: boolean }): SidebarOpenPanelResult;
	layout(): SidebarLayoutInfo | undefined;
}

interface RegistryState {
	entries: Map<string, SidebarSectionEntry>;
	listeners: Set<() => void>;
	sequence: number;
	host?: SidebarHostControls;
}

function registryState(): RegistryState {
	const holder = globalThis as Record<symbol, unknown>;
	let state = holder[REGISTRY_KEY] as RegistryState | undefined;
	if (!state) {
		state = { entries: new Map(), listeners: new Set(), sequence: 0 };
		holder[REGISTRY_KEY] = state;
	}
	return state;
}

function hostHolder(): Record<symbol, unknown> {
	return globalThis as Record<symbol, unknown>;
}

function validateDefinition(definition: SidebarSectionDefinition): void {
	if (!definition || typeof definition !== "object") {
		throw new Error("sidebar section definition must be an object");
	}
	if (typeof definition.id !== "string" || definition.id.trim().length === 0) {
		throw new Error("sidebar section id must be a non-empty string");
	}
	if (typeof definition.panelId !== "string" || definition.panelId.trim().length === 0) {
		throw new Error(`sidebar section ${definition.id} requires a non-empty panelId`);
	}
	if (typeof definition.render !== "function") {
		throw new Error(`sidebar section ${definition.id} requires render()`);
	}
	if (definition.panelTitle !== undefined && typeof definition.panelTitle !== "string") {
		throw new Error(`sidebar section ${definition.id} panelTitle must be a string`);
	}
	if (definition.panelOrder !== undefined && !Number.isFinite(definition.panelOrder)) {
		throw new Error(`sidebar section ${definition.id} panelOrder must be a finite number`);
	}
	if (definition.order !== undefined && !Number.isFinite(definition.order)) {
		throw new Error(`sidebar section ${definition.id} order must be a finite number`);
	}
	if (definition.handleInput !== undefined && typeof definition.handleInput !== "function") {
		throw new Error(`sidebar section ${definition.id} handleInput must be a function`);
	}
	if (definition.handleClick !== undefined && typeof definition.handleClick !== "function") {
		throw new Error(`sidebar section ${definition.id} handleClick must be a function`);
	}
	if (definition.revealLine !== undefined && typeof definition.revealLine !== "function") {
		throw new Error(`sidebar section ${definition.id} revealLine must be a function`);
	}
	if (definition.allowModalInteraction !== undefined && typeof definition.allowModalInteraction !== "function") {
		throw new Error(`sidebar section ${definition.id} allowModalInteraction must be a function`);
	}
	if (definition.footerStatus !== undefined && typeof definition.footerStatus !== "function") {
		throw new Error(`sidebar section ${definition.id} footerStatus must be a function`);
	}
	if (definition.handleMouse !== undefined && typeof definition.handleMouse !== "function") {
		throw new Error(`sidebar section ${definition.id} handleMouse must be a function`);
	}
	if (definition.footerHint !== undefined && typeof definition.footerHint !== "function") {
		throw new Error(`sidebar section ${definition.id} footerHint must be a function`);
	}
}

function emit(state: RegistryState): void {
	for (const listener of [...state.listeners]) {
		try {
			listener();
		} catch {
			// One broken subscriber must not break sidebar updates.
		}
	}
}

export function registerSidebarSection(definition: SidebarSectionDefinition): () => void {
	validateDefinition(definition);
	const state = registryState();
	const entry: SidebarSectionEntry = {
		definition: {
			...definition,
			id: definition.id.trim(),
			panelId: definition.panelId.trim(),
		},
		registrationId: ++state.sequence,
	};
	// Last registration for an id wins; a stale disposer never removes a newer entry.
	state.entries.set(entry.definition.id, entry);
	emit(state);
	return () => {
		if (state.entries.get(entry.definition.id) === entry) {
			state.entries.delete(entry.definition.id);
			emit(state);
		}
	};
}

export function listSidebarSections(): readonly SidebarSectionEntry[] {
	return [...registryState().entries.values()];
}

export function subscribeSidebarRegistry(listener: () => void): () => void {
	const state = registryState();
	state.listeners.add(listener);
	return () => {
		state.listeners.delete(listener);
	};
}

/** Providers call this after their own visible state changes. */
export function notifySidebarChanged(): void {
	emit(registryState());
}

/** Register the active sidebar host (called by the sidebar controller). */
export function setSidebarHost(controls: SidebarHostControls | undefined): void {
	registryState().host = controls;
	hostHolder()[HOST_KEY] = controls;
}

/** Clear the host only when it still points at the supplied controls. */
export function clearSidebarHost(controls: SidebarHostControls): void {
	const state = registryState();
	if (state.host === controls) {
		state.host = undefined;
		if (hostHolder()[HOST_KEY] === controls) hostHolder()[HOST_KEY] = undefined;
	}
}

/** Ask the active host to open and activate a panel. */
export function openSidebarPanel(panelId: string, options?: { focus?: boolean }): SidebarOpenPanelResult {
	const host = registryState().host;
	if (!host) return "unavailable";
	try {
		return host.openPanel(panelId, options);
	} catch {
		return "unavailable";
	}
}

/** Current sidebar layout, used to place main-area overlays beside the split pane. */
export function getSidebarLayout(): SidebarLayoutInfo | undefined {
	const host = registryState().host;
	if (!host) return undefined;
	try {
		return host.layout();
	} catch {
		return undefined;
	}
}

/** Reset process-wide registry state between isolated tests. */
export function resetSidebarRegistryForTests(): void {
	const state = registryState();
	state.entries.clear();
	state.listeners.clear();
	state.sequence = 0;
	state.host = undefined;
	hostHolder()[HOST_KEY] = undefined;
}
