/**
 * Stable cache identity for a Theme instance. Uses a WeakMap id so scoped
 * proxies and swapped theme instances never collide, plus the theme's own
 * monotonically increasing cache revision (and appearance/mode for fakes).
 */
const themeCacheIds = new WeakMap<object, number>();
let nextThemeCacheId = 1;

function themeCacheId(theme: object): number {
	let id = themeCacheIds.get(theme);
	if (id === undefined) {
		id = nextThemeCacheId++;
		themeCacheIds.set(theme, id);
	}
	return id;
}

export function themeCacheSignature(theme: any): string {
	try {
		const scopedIdentity = themeCacheId(theme as object);
		const revision = typeof theme?.getCacheRevision === "function" ? theme.getCacheRevision() : "no-revision";
		return `${scopedIdentity}\u0001${revision}\u0001${theme?.appearance ?? ""}\u0001${theme?.getColorMode?.() ?? ""}`;
	} catch {
		return String(theme);
	}
}
