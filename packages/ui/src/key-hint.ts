/**
 * Resolve Pi app-action keybindings for shared PhysGo UI hints/handlers.
 * Falls back to the documented default when the global keybindings manager is
 * unavailable (unit tests / non-interactive callers).
 */
import { getKeybindings, matchesKey } from "@earendil-works/pi-tui";

interface RuntimeKeybindings {
	matches?: (data: string, binding: string) => boolean;
	getKeys?: (binding: string) => string[];
	getDefinition?: (binding: string) => unknown;
	getResolvedBindings?: () => Record<string, unknown>;
}

function actionIsKnown(kb: RuntimeKeybindings, action: string): boolean {
	try {
		if (typeof kb.getDefinition === "function") return kb.getDefinition(action) !== undefined;
		if (typeof kb.getResolvedBindings === "function") {
			const resolved = kb.getResolvedBindings();
			return !!resolved && Object.hasOwn(resolved, action);
		}
	} catch {
		// Treat a throwing manager as unavailable.
	}
	return false;
}

export function matchesAppAction(data: string, action: string, fallback?: string): boolean {
	try {
		const kb = getKeybindings() as unknown as RuntimeKeybindings;
		if (typeof kb.matches === "function" && actionIsKnown(kb, action)) {
			// A known action is authoritative even when the user rebound it to another key
			// or unbound it (empty array): never fall back to the old default key.
			return kb.matches(data, action);
		}
	} catch {
		// Fall back to the stable default below.
	}
	return fallback !== undefined ? matchesKey(data, fallback as any) : false;
}

export function appKeyLabel(action: string, fallback: string): string {
	try {
		const kb = getKeybindings() as unknown as RuntimeKeybindings;
		if (typeof kb.getKeys === "function" && actionIsKnown(kb, action)) {
			const keys = kb.getKeys(action);
			return Array.isArray(keys) ? keys.join("/") : "";
		}
	} catch {
		// Fall back to the stable default below.
	}
	return fallback;
}
