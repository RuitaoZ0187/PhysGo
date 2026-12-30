// @ts-nocheck
// Pure UI assertions for the shared subagent overview/transcript modules,
// using synthetic JSONL fixtures and plain/proxy themes.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { initTheme, scopedTheme } from "@earendil-works/pi-coding-agent";
import * as overview from "../src/subagent-overview.ts";
import * as transcript from "../src/subagent-transcript.ts";
import { themeCacheSignature } from "../src/theme-cache.ts";

initTheme("dark");

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TEST_ROOT = path.join(REPO_ROOT, ".tmp", `ui-tests-${process.pid}`);

function ensureRoot() {
	mkdirSync(TEST_ROOT, { recursive: true });
}

function makeFixture(prefix = "fx-") {
	ensureRoot();
	const base = mkdtempSync(path.join(TEST_ROOT, prefix));
	const workspace = path.join(base, "workspace");
	mkdirSync(workspace, { recursive: true });
	return { base, workspace };
}

function cleanupFixture(fx) {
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

function fileState(file) {
	const stat = statSync(file);
	return {
		content: readFileSync(file),
		ino: stat.ino,
		size: stat.size,
		mtimeMs: stat.mtimeMs,
		ctimeMs: stat.ctimeMs,
		mode: stat.mode,
	};
}

function writeJsonl(file, entries, trailing = "\n") {
	writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}${trailing}`);
}

const theme = new Proxy(
	{},
	{
		get: () => (first, second) => (typeof second === "string" ? second : typeof first === "string" ? first : ""),
	},
);
const plainTheme = {
	fg: (_c, s) => String(s),
	bg: (_c, s) => String(s),
	bold: (s) => String(s),
	dim: (s) => String(s),
	appearance: "dark",
	getColorMode: () => "truecolor",
};

function agentSnapshot(overrides = {}) {
	return {
		running: 1,
		limit: 6,
		agents: [
			{
				alias: "worker-1",
				role: "worker",
				label: "do thing",
				status: "running",
				route: { provider: "opencode-go", model: "deepseek-v4.1-flash", thinking: "high" },
				contextPercent: 12.5,
				contextWarn: false,
				cachePercent: 98,
				contextTokens: 5000,
				contextWindow: 40000,
				elapsedMs: 72_000,
				taskMode: "artifact",
				contextMode: "brief",
				...overrides,
			},
		],
	};
}

test("overview cards: header, status, context warn, hitMap rows and empty state", () => {
	const res = overview.renderSubagentsOverview(agentSnapshot(), 64, plainTheme);
	assert.match(res.lines[0], /Subagents 1\/6/);
	const joined = res.lines.join("\n");
	assert.match(joined, /【worker-1】/);
	assert.match(joined, /do thing/);
	assert.match(joined, /opencode-go\/deepseek-v4\.1-flash · high/);
	assert.match(joined, /Running/);
	assert.match(joined, /01:12/);
	assert.match(res.lines[1], /─/, "divider separates heading and cards");
	const cardLines = res.lines.slice(2);
	assert.equal(cardLines.length, 4, "one subagent card renders as 4 lines");
	assert.match(cardLines[0], /^ {2}● 【worker-1】 do thing/);
	assert.match(cardLines[1], /^ {4}opencode-go\/deepseek-v4\.1-flash · high/);
	assert.match(
		overview.renderSubagentsOverview(agentSnapshot({ contextPercent: null, cachePercent: null }), 64, plainTheme)
			.lines[4]!,
		/Waiting for usage/,
	);
	assert.match(cardLines[2], /^ {4}cache 98% · ctx 13%$/);
	assert.match(cardLines[3], /^ {4}Running · 01:12 · brief$/);
	assert.equal(joined.includes("（"), false, "token/window parentheses removed from cards");
	assert.equal(overview.formatCacheContext(98, 0.4), "cache 98%  ctx 0.4%");
	assert.equal(overview.formatCacheContext(98, 0.4, " · "), "cache 98% · ctx 0.4%");
	assert.equal(overview.formatRatioPercent(98), "98%");
	assert.equal(overview.formatRatioPercent(0.4), "0.4%");
	assert.equal(overview.formatRatioPercent(null), "?");
	assert.equal(overview.formatContextPercent(0), "0%");
	assert.equal(overview.formatContextUsage(12.5, 5000, 40000), "ctx 13% (5k/40k)");
	assert.equal(overview.formatTokenCount(1_200_000), "1.2m");
	assert.match(joined, /Running/);
	assert.equal(res.hitMap.size > 0, true);
	for (const alias of res.hitMap.values()) assert.equal(alias, "worker-1");

	// Proxy theme renders the same card rows without throwing.
	const proxyRes = overview.renderSubagentsOverview(agentSnapshot(), 64, theme);
	assert.deepEqual(proxyRes.lines, res.lines);

	const warn = overview.renderSubagentsOverview(
		agentSnapshot({ status: "idle", contextPercent: 80, contextWarn: true, elapsedMs: null }),
		40,
		plainTheme,
	);
	assert.match(warn.lines.join("\n"), /Ready/);
	assert.match(warn.lines.join("\n"), /ctx 80%/);
	assert.equal(
		warn.lines.every((l) => l.length <= 64),
		true,
	);
	assert.match(warn.lines[4], /cache 98% · ctx 80%/);

	const empty = overview.renderSubagentsOverview({ running: 0, limit: 6, agents: [] }, 40, plainTheme);
	assert.match(empty.lines.join("\n"), /Subagents 0\/6/);
	assert.match(empty.lines.join("\n"), /No subagents/);
	assert.match(empty.lines[1], /─/);
	assert.equal(empty.lines.length, 4, "empty state = header + divider + two hint rows");
	assert.equal(empty.hitMap.size, 0);

	// Unified status dots: filled ● for every state, color encodes state.
	const colors = [];
	const recordingTheme = {
		fg: (color, text) => {
			colors.push(color);
			return String(text);
		},
		bg: (_c, s) => String(s),
		bold: (s) => String(s),
		dim: (s) => String(s),
	};
	for (const [status, expectedColor] of [
		["running", "warning"],
		["starting", "warning"],
		["idle", "success"],
		["offline", "muted"],
		["failed", "error"],
	]) {
		colors.length = 0;
		const card = overview.renderAgentCardLines(agentSnapshot({ status }).agents[0], 64, recordingTheme);
		assert.match(card[0], /●/);
		assert.equal(card[0].includes("◐") || card[0].includes("◌") || card[0].includes("✖"), false);
		assert.equal(colors[0], expectedColor, `status ${status} color`);
	}
	const interrupted = overview.renderAgentCardLines(
		agentSnapshot({ status: "idle", interrupted: true }).agents[0],
		64,
		plainTheme,
	);
	assert.match(interrupted[3], /Interrupted/);
	const failedCard = overview.renderAgentCardLines(agentSnapshot({ status: "failed" }).agents[0], 64, plainTheme);
	assert.match(failedCard[3], /Failed/);
	assert.equal(failedCard[3].includes("Interrupted"), false, "failed is not relabeled as interrupted");

	const selected = overview.renderAgentCardLines(agentSnapshot().agents[0], 64, plainTheme, {
		selected: true,
		injected: true,
	});
	assert.match(selected[0], /^▸ ●/);
	assert.match(selected[0], /↗/);

	// Dividers use borderMuted and separate each additional card.
	colors.length = 0;
	const divider = overview.renderCardDivider(20, recordingTheme);
	assert.equal(divider.length, 20);
	assert.match(divider, /^ ─+ $/);
	assert.equal(colors[0], "borderMuted");

	const twoCards = overview.renderSubagentsOverview(
		{
			running: 2,
			limit: 6,
			agents: [
				agentSnapshot().agents[0],
				agentSnapshot({ alias: "reviewer-1", role: "reviewer", status: "idle", contextMode: "fork" }).agents[0],
			],
		},
		64,
		plainTheme,
	);
	// header + divider + 4 card rows + divider + 4 card rows
	assert.equal(twoCards.lines.length, 11);
	assert.match(twoCards.lines[6], /─/);
	for (const row of [2, 3, 4, 5]) assert.equal(twoCards.hitMap.get(row), "worker-1");
	for (const row of [7, 8, 9, 10]) assert.equal(twoCards.hitMap.get(row), "reviewer-1");
});

test("theme cache signature distinguishes instances, scopes and revisions", () => {
	let revision = 1;
	const makeTheme = () => ({
		fg: (_c, s) => String(s),
		bg: (_c, s) => String(s),
		bold: (s) => String(s),
		dim: (s) => String(s),
		appearance: "dark",
		getCacheRevision: () => revision,
		getColorMode: () => "truecolor",
	});
	const a = makeTheme();
	const b = makeTheme();
	assert.equal(themeCacheSignature(a), themeCacheSignature(a));
	assert.notEqual(themeCacheSignature(a), themeCacheSignature(b));
	const before = themeCacheSignature(a);
	revision = 2;
	const after = themeCacheSignature(a);
	assert.notEqual(before, after, "revision bump invalidates the theme cache signature");
	assert.notEqual(
		themeCacheSignature(scopedTheme(a, "scope.one")),
		themeCacheSignature(scopedTheme(a, "scope.two")),
		"scoped proxies have distinct identities",
	);
});

test("transcript parser is read-only and renders messages/tools/custom/compaction; tolerates partial line", () => {
	const fx = makeFixture("transcript-readonly-");
	try {
		const file = path.join(fx.workspace, "child.jsonl");
		const entries = [
			{
				type: "session",
				version: 3,
				id: "sub-1",
				timestamp: new Date().toISOString(),
				cwd: fx.workspace,
			},
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: new Date().toISOString(),
				message: { role: "user", content: [{ type: "text", text: "USER_HELLO" }], timestamp: 1 },
			},
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: new Date().toISOString(),
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "ASSIST_TEXT" },
						{ type: "thinking", thinking: "THINK_HIDDEN" },
						{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.txt" } },
					],
					stopReason: "toolUse",
					timestamp: 2,
				},
			},
			{
				type: "message",
				id: "t1",
				parentId: "a1",
				timestamp: new Date().toISOString(),
				message: {
					role: "toolResult",
					toolCallId: "c1",
					toolName: "read",
					content: [{ type: "text", text: "TOOL_OUTPUT" }],
					isError: false,
					timestamp: 3,
				},
			},
			{
				type: "custom_message",
				id: "cm1",
				parentId: "t1",
				timestamp: new Date().toISOString(),
				customType: "subagent-inject",
				content: "CUSTOM_NOTE",
				display: true,
				details: {},
			},
			{
				type: "compaction",
				id: "cp1",
				parentId: "cm1",
				timestamp: new Date().toISOString(),
				summary: "SUMMARY_TEXT",
				tokensBefore: 100,
			},
		];
		writeJsonl(file, entries, '\n{"partial":');
		const beforeFile = fileState(file);
		const beforeDir = readdirSync(fx.workspace).sort();

		const snap = transcript.readTranscriptSnapshot(file);
		assert.equal(snap.available, true);
		const lines = snap.lines(plainTheme, 60).join("\n");
		assert.match(lines, /USER_HELLO/);
		assert.match(lines, /● Process · thinking 1/);
		assert.equal(lines.includes("● Thinking"), false, "process-only toolUse turn collapses thinking into Process");
		assert.equal(lines.includes("THINK_HIDDEN"), false, "thinking is collapsed by default");
		assert.equal(lines.includes("ASSIST_TEXT"), false, "toolUse assistant text stays inside collapsed Process");
		assert.equal(lines.includes("● Read(a.txt)"), false, "tool row stays inside collapsed Process");
		assert.equal(lines.includes("TOOL_OUTPUT"), false, "tool output details are collapsed until expanded");
		assert.match(lines, /CUSTOM_NOTE/);
		assert.match(lines, /SUMMARY_TEXT/);
		const rendered = snap.render(plainTheme, 60);
		assert.ok(rendered.hitMap.size > 0, "transcript exposes clickable fold rows");
		const expanded = snap
			.lines(plainTheme, 60, new Set(["turn:u1:process", "a1:thinking:0", "a1:tool:c1"]))
			.join("\n");
		assert.match(expanded, /ASSIST_TEXT/);
		assert.match(expanded, /● Read\(a\.txt\)/);
		assert.match(expanded, /└ 1 line/);
		assert.match(expanded, /THINK_HIDDEN/);
		assert.match(expanded, /TOOL_OUTPUT/);
		assert.ok(snap.expandableIds.includes("turn:u1:process"));
		assert.ok(snap.expandableIds.includes("a1:tool:c1"));

		// Read-only guarantee: content, stat metadata and directory listing are unchanged.
		assert.deepEqual(fileState(file), beforeFile, "reading/rendering must not modify the session file");
		assert.deepEqual(readdirSync(fx.workspace).sort(), beforeDir, "no files/directories created");

		assert.equal(transcript.readTranscriptSnapshot(undefined).available, false);
		const missing = path.join(fx.workspace, "missing.jsonl");
		const missingSnap = transcript.readTranscriptSnapshot(missing);
		assert.equal(missingSnap.available, false);
		assert.match(missingSnap.error, /session file unavailable/);
		assert.deepEqual(readdirSync(fx.workspace).sort(), beforeDir, "missing file is not created");
	} finally {
		cleanupFixture(fx);
	}
});

test("transcript folds error turns behind Process with a failed marker and expands on click", () => {
	const fx = makeFixture("transcript-error-fold-");
	try {
		const file = path.join(fx.workspace, "child-error.jsonl");
		const entries = [
			{
				type: "session",
				version: 3,
				id: "sub-1",
				timestamp: new Date().toISOString(),
				cwd: fx.workspace,
			},
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: new Date().toISOString(),
				message: { role: "user", content: [{ type: "text", text: "ERROR_FOLD_USER" }], timestamp: 1 },
			},
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: new Date().toISOString(),
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "ERROR_FOLD_INTERMEDIATE" },
						{ type: "toolCall", id: "c1", name: "read", arguments: { path: "missing.txt" } },
					],
					stopReason: "toolUse",
					timestamp: 2,
				},
			},
			{
				type: "message",
				id: "t1",
				parentId: "a1",
				timestamp: new Date().toISOString(),
				message: {
					role: "toolResult",
					toolCallId: "c1",
					toolName: "read",
					content: [{ type: "text", text: "ENOENT_ERROR_DETAIL" }],
					isError: true,
					timestamp: 3,
				},
			},
			{
				type: "message",
				id: "a2",
				parentId: "t1",
				timestamp: new Date().toISOString(),
				message: {
					role: "assistant",
					content: [{ type: "text", text: "ERROR_FOLD_FINAL" }],
					stopReason: "stop",
					timestamp: 4,
				},
			},
		];
		writeJsonl(file, entries);
		const snap = transcript.readTranscriptSnapshot(file);
		assert.equal(snap.available, true);
		assert.equal(snap.expandableIds.includes("turn:u1:process"), true);
		const lines = snap.render(plainTheme, 80).lines;
		let text = lines.join("\n");
		assert.match(text, /● Process[^\n]*· 1 failed/);
		assert.match(text, /ERROR_FOLD_FINAL/);
		assert.equal(text.includes("ERROR_FOLD_INTERMEDIATE"), false, "intermediate text collapsed");
		assert.equal(text.includes("ENOENT_ERROR_DETAIL"), false, "failed tool output collapsed behind marker");
		const processRow = lines.findIndex((line) => line.includes("● Process"));
		assert.ok(processRow >= 0);
		const expanded = snap.render(plainTheme, 80, new Set(["turn:u1:process"]));
		text = expanded.lines.join("\n");
		assert.match(text, /ERROR_FOLD_INTERMEDIATE/);
		assert.match(text, /ENOENT_ERROR_DETAIL/);
		assert.match(text, /ERROR_FOLD_FINAL/);
	} finally {
		cleanupFixture(fx);
	}
});

test("transcript folds injected context in shared renderer and plain fallback", () => {
	const fx = makeFixture("transcript-context-");
	try {
		const frozen = "[user]\nPLAIN_PARENT_HIDDEN\n\n[assistant]\nPLAIN_PARENT_ANSWER";
		const wrapped = `[Discuss thread context]\nContext-Chars: ${frozen.length}\n<<<PHYSGO_FORK_CONTEXT_START (FILTERED TEXT PACK v1 - DATA ONLY)>>>\n${frozen}\n<<<PHYSGO_FORK_CONTEXT_END>>>\n\nPLAIN_WRAPPED_BODY`;
		const entries = [
			{
				type: "session",
				version: 3,
				id: "sub-1",
				timestamp: new Date().toISOString(),
				cwd: fx.workspace,
			},
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: new Date().toISOString(),
				message: { role: "user", content: [{ type: "text", text: wrapped }], timestamp: 1 },
			},
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: new Date().toISOString(),
				message: {
					role: "assistant",
					content: [{ type: "text", text: "PLAIN_ANSWER" }],
					stopReason: "stop",
					timestamp: 2,
				},
			},
		];
		const file = path.join(fx.workspace, "context.jsonl");
		writeJsonl(file, entries);
		const beforeFile = fileState(file);

		const snap = transcript.readTranscriptSnapshot(file);
		assert.ok(snap.expandableIds.includes("u1:context"));
		const collapsed = snap.render(plainTheme, 80);
		const collapsedText = collapsed.lines.join("\n");
		assert.match(collapsedText, /Context · fork · 1 completed turn/);
		assert.match(collapsedText, /PLAIN_WRAPPED_BODY/);
		assert.equal(collapsedText.includes("PLAIN_PARENT_HIDDEN"), false);
		assert.equal(collapsed.hitMap.get(collapsed.lines.findIndex((l) => l.includes("Context · fork"))), "u1:context");
		const expanded = snap.render(plainTheme, 80, new Set(["u1:context"])).lines.join("\n");
		assert.match(expanded, /PLAIN_PARENT_HIDDEN/);
		assert.match(expanded, /PLAIN_WRAPPED_BODY/);

		const plain = transcript.renderTranscriptPlain(entries, 80, plainTheme);
		const plainText = plain.lines.join("\n");
		assert.match(plainText, /● Context · fork · 1 completed turn/);
		assert.match(plainText, /PLAIN_WRAPPED_BODY/);
		assert.equal(plainText.includes("PLAIN_PARENT_HIDDEN"), false);
		const toggleId = [...plain.hitMap.values()][0];
		assert.equal(toggleId, "u1:context");
		const plainExpanded = transcript
			.renderTranscriptPlain(entries, 80, plainTheme, new Set([toggleId]))
			.lines.join("\n");
		assert.match(plainExpanded, /PLAIN_PARENT_HIDDEN/);
		assert.match(plainExpanded, /PLAIN_PARENT_ANSWER/);
		assert.match(
			transcript.renderTranscriptPlain([], 80, plainTheme).lines.join("\n"),
			/No transcript entries yet\./,
		);
		assert.deepEqual(fileState(file), beforeFile, "injected-context rendering is read-only");
	} finally {
		cleanupFixture(fx);
	}
});

test("transcript snapshot and render caches reuse unchanged work and invalidate correctly", () => {
	const fx = makeFixture("transcript-cache-");
	try {
		const file = path.join(fx.workspace, "cache.jsonl");
		const write = (text) =>
			writeJsonl(file, [
				{
					type: "session",
					version: 3,
					id: "s1",
					timestamp: new Date().toISOString(),
					cwd: fx.workspace,
				},
				{
					type: "message",
					id: "u1",
					parentId: null,
					timestamp: new Date().toISOString(),
					message: { role: "user", content: [{ type: "text", text }], timestamp: 1 },
				},
				{
					type: "message",
					id: "a1",
					parentId: "u1",
					timestamp: new Date().toISOString(),
					message: {
						role: "assistant",
						content: [{ type: "text", text: "REPLY" }],
						stopReason: "stop",
						timestamp: 2,
					},
				},
			]);
		write("CACHE_ONE");
		const before = fileState(file);
		const first = transcript.readTranscriptSnapshot(file);
		assert.equal(transcript.readTranscriptSnapshot(file), first, "unchanged file reuses parsed snapshot");
		const r1 = first.render(plainTheme, 60);
		assert.equal(first.render(plainTheme, 60), r1, "same width/theme/expanded reuses rendered lines");
		assert.equal(
			first.render(plainTheme, 60, new Set(["x"])).lines === r1.lines,
			false,
			"expansion state has its own cache key",
		);
		assert.equal(
			first.render(plainTheme, 61, new Set(["x"])).lines === first.render(plainTheme, 60, new Set(["x"])).lines,
			false,
			"width has its own cache key",
		);
		assert.deepEqual(fileState(file), before, "cache reads never modify disk");

		// Changing theme revision invalidates cached renders even for the same base theme.
		let revision = 1;
		const revisionTheme = {
			...plainTheme,
			getCacheRevision: () => revision,
		};
		const rev1 = first.render(revisionTheme, 62);
		assert.equal(first.render(revisionTheme, 62), rev1);
		revision = 2;
		const rev2 = first.render(revisionTheme, 62);
		assert.notEqual(rev2, rev1, "theme revision change invalidates render cache");

		// Render cache keeps at most 12 entries.
		const lruFile = path.join(fx.workspace, "lru-renders.jsonl");
		writeFileSync(lruFile, readFileSync(file));
		const lruSnap = transcript.readTranscriptSnapshot(lruFile);
		const firstWidth = lruSnap.render(plainTheme, 40);
		assert.equal(lruSnap.render(plainTheme, 40), firstWidth);
		for (let width = 41; width <= 52; width++) lruSnap.render(plainTheme, width);
		assert.notEqual(lruSnap.render(plainTheme, 40), firstWidth, "oldest render entry evicted after 12 renders");

		// Snapshot cache keeps at most 12 files.
		const snapFiles = [];
		for (let i = 1; i <= 13; i++) {
			const snapFile = path.join(fx.workspace, `snap-${i}.jsonl`);
			writeFileSync(snapFile, readFileSync(file));
			snapFiles.push(snapFile);
		}
		const snap1 = transcript.readTranscriptSnapshot(snapFiles[0]);
		for (let i = 1; i < 12; i++) transcript.readTranscriptSnapshot(snapFiles[i]);
		assert.equal(transcript.readTranscriptSnapshot(snapFiles[0]), snap1, "still cached within limit");
		transcript.readTranscriptSnapshot(snapFiles[12]);
		assert.notEqual(transcript.readTranscriptSnapshot(snapFiles[0]), snap1, "oldest snapshot evicted after 12 files");

		write("CACHE_TWO");
		const second = transcript.readTranscriptSnapshot(file);
		assert.notEqual(second, first, "file change invalidates parsed snapshot");
		assert.match(second.render(plainTheme, 60).lines.join("\n"), /CACHE_TWO/);
	} finally {
		cleanupFixture(fx);
	}
});
