// @ts-nocheck
// Mechanical test helper migrated from tests/plugins/compaction/helpers.mjs;
// direct TS imports replace legacy jiti/pi-clean loading. Assertions stay unchanged.

import { mkdirSync, mkdtempSync, rmdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");
export const PLUGIN_ROOT = path.resolve(__dirname, "..");
export const TEST_ROOT = path.join(REPO_ROOT, ".tmp", `compaction-tests-${process.pid}`);

export async function loadTs(relOrAbs) {
	const abs = path.isAbsolute(relOrAbs) ? relOrAbs : path.join(PLUGIN_ROOT, relOrAbs);
	return import(pathToFileURL(abs).href);
}

export async function loadPermissionTs(relOrAbs) {
	const abs = path.isAbsolute(relOrAbs)
		? relOrAbs
		: path.join(REPO_ROOT, "packages", "features", "permission", relOrAbs);
	return import(pathToFileURL(abs).href);
}

export async function loadPi() {
	return import("@earendil-works/pi-coding-agent");
}

export function ensureTestRoot() {
	mkdirSync(TEST_ROOT, { recursive: true });
}

export function makeFixture(prefix = "fx-") {
	ensureTestRoot();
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

export function makeUsage(overrides = {}) {
	return {
		input: 10,
		output: 5,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 15,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		...overrides,
	};
}

export function userMessage(text, timestamp = 1) {
	return { role: "user", content: text, timestamp };
}

export function assistantMessage(content, timestamp = 2) {
	return {
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "fake",
		model: "fake-model",
		usage: makeUsage(),
		stopReason: "stop",
		timestamp,
	};
}

export function toolResultMessage(toolCallId, toolName, text, extra = {}) {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 3,
		...extra,
	};
}

export function makeEntry(type, id, parentId, extra = {}) {
	return {
		type,
		id,
		parentId,
		timestamp: "2026-12-23T00:00:00.000Z",
		...extra,
	};
}

export async function buildSyntheticBranch(spec) {
	const pi = await loadPi();
	const sm = pi.SessionManager.inMemory(path.join(REPO_ROOT, ".tmp", "compaction-synthetic-workspace"));
	const ids = {};
	for (const item of spec) {
		if (item.kind === "message") {
			ids[item.name] = sm.appendMessage(item.message);
		} else if (item.kind === "compaction") {
			ids[item.name] = sm.appendCompaction(item.summary, ids[item.firstKept] ?? null, item.tokensBefore ?? 100);
		} else if (item.kind === "contextEdit") {
			ids[item.name] = sm.appendContextEdit(ids[item.target], item.replacement);
		} else if (item.kind === "branch") {
			sm.branch(ids[item.from]);
		} else {
			throw new Error(`unknown synthetic spec kind: ${item.kind}`);
		}
	}
	return { sm, ids };
}

export function parseToolText(result) {
	const text = result?.content?.[0]?.text;
	if (typeof text !== "string") throw new Error("tool result has no text content");
	return JSON.parse(text);
}
