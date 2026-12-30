// Read-only discovery of an associated PhysGo project above the current workspace.
// Discovery never changes the workspace root or loads project memory.

import { lstatSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

function isRealProjectRoot(dir: string): boolean {
	return [["PhysGo"], ["state"], ["project", "state"]].some((parts) => {
		try {
			let path = dir;
			for (const part of parts) {
				path = join(path, part);
				if (!lstatSync(path).isDirectory()) return false;
			}
			const state = lstatSync(join(path, "state.json"));
			return state.isFile() && state.nlink === 1;
		} catch {
			return false;
		}
	});
}

function isWithin(parent: string, child: string): boolean {
	const rel = relative(parent, child);
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** Find an enclosing project record root without reading its contents or widening `cwd`. */
export function findAssociatedProject(cwd: string, homeDir?: string): string | undefined {
	const start = resolve(cwd);
	const home = homeDir && isAbsolute(homeDir) ? resolve(homeDir) : undefined;
	const underHome = home !== undefined && isWithin(home, start);
	let current = start;
	while (true) {
		if (isRealProjectRoot(current)) return current;
		if (lstatSafe(join(current, ".git"))) return undefined;
		if (home && underHome && current === home) return undefined;
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

function lstatSafe(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}
