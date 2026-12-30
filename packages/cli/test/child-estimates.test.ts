import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { AgentActivity, childEntryUsage } from "@physgo/subagents";
import { contextDiagnostics, createContextDashboard } from "../src/interactive/context-dashboard.ts";
import { readChildEntries } from "../src/interactive/context-usage.ts";
import { showContextUsage } from "../src/interactive/context-view.ts";

const theme = {
	fg: (_: string, s: string) => s,
	bg: (_: string, s: string) => s,
	bold: (s: string) => s,
	getColorMode: () => "truecolor",
} as unknown as Theme;
const sample = [
	{ role: "system", sections: { preamble: "private prompt" } },
	{ role: "user", content: "请解释误差比。" },
	{
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "never expose" },
			{ type: "toolCall", name: "read", arguments: { path: "private path" } },
		],
	},
	{ role: "toolResult", toolName: "read", content: "sensitive output" },
	{
		role: "assistant",
		content: [{ type: "text", text: "visible response" }],
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
	},
];
test("Child reconstruction counts projected non-empty entries separately from reported usage and never exports text", () => {
	const stats = readChildEntries(sample);
	assert.equal(stats.tokens, 0);
	assert.equal(stats.cachePercent, null);
	assert.deepEqual(
		stats.categories.map((c) => [c.label, c.tokens]),
		[
			["System Prompt", 1],
			["User messages", 1],
			["Assistant messages", 2],
			["Tool results", 1],
		],
	);
	assert.doesNotMatch(JSON.stringify(stats), /private|never expose|sensitive|visible response|误差比/);
	const cached = readChildEntries([
		{
			role: "assistant",
			content: "ok",
			usage: { input: 12, cacheRead: 18, cacheWrite: 6, output: 14, totalTokens: 0 },
		},
	]);
	assert.equal(cached.tokens, 50);
	assert.equal(cached.cachePercent, 50);
	assert.equal(
		readChildEntries([{ role: "assistant", content: "ok", usage: { input: 2, totalTokens: 14 } }]).tokens,
		14,
	);
	assert.equal(readChildEntries([{ role: "user", content: "no reply" }]).tokens, null);
	const dashboard = createContextDashboard();
	const data = {
		...stats,
		window: 128000,
		modelLabel: "delayed/delayed-fixture-model",
		childSource: "entries" as const,
	};
	const lines = dashboard(data, 40, theme).lines.join("\n");
	assert.match(lines, /Next · Est\. 0 \/ 128k \(0%\)[\s\S]*D Details/);
	assert.match(lines, /User messages[. ]+1 +0%/);
	const savedDetails = contextDiagnostics(data).join("\n");
	assert.match(savedDetails, /Reconstructed from saved entries/);
	assert.doesNotMatch(savedDetails, /Worker snapshot/);
	const worker = { ...data, childSource: "worker" as const, tokens: 864 };
	const live = dashboard(worker, 40, theme).lines.join("\n");
	assert.match(live, /Next · Est\. 864 \/ 128k \(0\.7%\)[\s\S]*D Details/);
	const liveDetails = contextDiagnostics(worker).join("\n");
	assert.match(liveDetails, /Worker snapshot/);
	assert.doesNotMatch(liveDetails, /Reconstructed from saved entries/);
	assert.doesNotMatch(lines + live, /Reconstructed from saved entries|Worker snapshot/);
});
test("Untrusted projected buckets are allowlisted and deduplicated, with no labels or content from the child", () => {
	const raw = {
		tokens: 20,
		cachePercent: 101,
		categories: [
			{ id: "user-messages", tokens: 77, itemCount: 1, label: "malicious", entries: [{ text: "secret" }] },
			{ id: "user-messages", itemCount: 10 },
			{ id: "bad", itemCount: 7 },
			{ id: "tool-output", itemCount: -1 },
		],
	};
	assert.deepEqual(childEntryUsage(raw), {
		tokens: 20,
		cachePercent: null,
		categories: [{ id: "user-messages", tokens: 1, label: "User messages", itemCount: 1 }],
	});
	assert.equal(childEntryUsage({ ...raw, tokens: -1 }), undefined);
});
test("A child header uses parent event time, speaker and the per-entry estimate. Copy only includes displayed message bodies", async () => {
	const activity = new AgentActivity();
	const start = Date.now();
	activity.push("You · proof · first", "user");
	activity.push("You · spoof");
	activity.push("You · proof · second", "user");
	assert.ok((activity.rows()[0]?.timestamp ?? 0) >= start);
	let view!: Component,
		copied = "";
	const terminal = { rows: 42, columns: 90 };
	const done = showContextUsage(
		{
			tokens: 0,
			window: 128000,
			childSource: "entries",
			categories: [{ id: "user-messages", tokens: 2, label: "ignored", itemCount: 2 }],
			initialCategoryId: "user-messages",
		},
		{ terminal, requestRender() {} } as unknown as TUI,
		theme,
		(c) => {
			view = c;
			return () => {};
		},
		new AbortController().signal,
		async (value) => {
			copied = value;
		},
		activity.rows(),
	);
	const lines = view.render(90).map(stripVTControlCharacters);
	assert.match(lines[2]!, /User messages +2 · 0%/);
	assert.match(lines[4]!, /^ {4}\[\d\d-\d\d-\d{4} \d\d:\d\d:\d\d\] \[user\] 1/);
	assert.match(lines[6]!, /^ {6}proof · first/);
	assert.equal(lines.filter((s) => s.includes("[user] 1")).length, 2);
	view.handleInput?.("C");
	await Promise.resolve();
	assert.equal(copied, "proof · first\n\nproof · second");
	view.handleInput?.("\x1b");
	await done;
});
