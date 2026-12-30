// @ts-nocheck
// Mechanical test helper migrated from tests/plugins/subagents/helpers.mjs;
// direct TS imports replace legacy jiti/pi-clean loading. Assertions stay unchanged.

import { mkdirSync, mkdtempSync, rmdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");
export const PLUGIN_ROOT = path.resolve(__dirname, "..");
export const TEST_ROOT = path.join(REPO_ROOT, ".tmp", `subagents-tests-${process.pid}`);

export async function loadTs(rel) {
	const abs = path.isAbsolute(rel) ? rel : path.join(PLUGIN_ROOT, rel);
	return import(pathToFileURL(abs).href);
}

export function ensureRoot() {
	mkdirSync(TEST_ROOT, { recursive: true });
}

export function makeFixture(prefix = "fx-") {
	ensureRoot();
	const base = mkdtempSync(path.join(TEST_ROOT, prefix));
	const dirs = {
		base,
		home: path.join(base, "home"),
		agent: path.join(base, "agent"),
		tmp: path.join(base, "tmp"),
		workspace: path.join(base, "workspace"),
	};
	for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
	return dirs;
}

export function cleanupFixture(fx) {
	try {
		rmSync(fx.base, { recursive: true, force: true });
		try {
			rmdirSync(TEST_ROOT);
		} catch {
			// non-empty or already removed
		}
	} catch {
		// ignore cleanup errors
	}
}
