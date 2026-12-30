// @ts-nocheck

import assert from "node:assert/strict";
import { test } from "node:test";
import { assistantMessage, buildSyntheticBranch, loadPi, loadTs, toolResultMessage, userMessage } from "./helpers.ts";

const views = await loadTs("src/context-views.ts");
const recall = await loadTs("src/recall.ts");
const pi = await loadPi();

function charsTokens(text) {
	return Math.ceil(text.length / 4);
}

test("raw branch evidence view vs Pi active projection view (compaction-aware) with exact T_text/T_tool/T_fixed", async () => {
	const { sm } = await buildSyntheticBranch([
		{ kind: "message", name: "u1", message: userMessage("old user text") },
		{
			kind: "message",
			name: "a1",
			message: assistantMessage([
				{ type: "text", text: "old assistant" },
				{ type: "thinking", thinking: "old thought" },
				{ type: "toolCall", id: "c1", name: "read", arguments: { path: "/old/path" } },
			]),
		},
		{ kind: "message", name: "t1", message: toolResultMessage("c1", "read", "old tool result") },
		{ kind: "message", name: "u2", message: userMessage("kept user") },
		{ kind: "message", name: "a2", message: assistantMessage([{ type: "text", text: "kept assistant" }]) },
		{ kind: "compaction", name: "cmp", firstKept: "u2", summary: "summary text", tokensBefore: 100 },
	]);

	const report = views.buildContextViews({
		sessionManager: sm,
		usage: { tokens: 5000, contextWindow: 200000, percent: 2.5 },
		generation: 7,
		capturedAt: 123456,
	});

	const { rawBranch, activeProjection, providerUsage } = report;
	assert.equal(rawBranch.view, "raw_branch_evidence");
	assert.equal(rawBranch.source, "pi.sessionManager.getBranch");
	assert.equal(rawBranch.estimated, true);
	assert.equal(rawBranch.unknown, false);
	assert.equal(rawBranch.generation, 7);
	assert.equal(rawBranch.freshness.generation, 7);
	assert.equal(rawBranch.freshness.capturedAt, 123456);

	const argJson = JSON.stringify({ path: "/old/path" });
	const expectedRawText =
		Math.ceil(("old user text".length + "kept user".length) / 4) +
		Math.ceil(("old assistant".length + "kept assistant".length) / 4) +
		Math.ceil("old thought".length / 4);
	const expectedRawTool = Math.ceil((4 + argJson.length) / 4) + charsTokens("old tool result");
	const expectedRawFixed = charsTokens("summary text");
	assert.equal(rawBranch.tokens.tText, expectedRawText);
	assert.equal(rawBranch.tokens.tTool, expectedRawTool);
	assert.equal(rawBranch.tokens.tFixed, expectedRawFixed);
	assert.equal(rawBranch.tokens.total, expectedRawText + expectedRawTool + expectedRawFixed);
	assert.equal(
		rawBranch.tokens.total,
		rawBranch.breakdown.tText.user +
			rawBranch.breakdown.tText.assistantText +
			rawBranch.breakdown.tText.assistantThinking +
			rawBranch.breakdown.tTool.toolCalls +
			rawBranch.breakdown.tTool.toolResults +
			rawBranch.breakdown.tFixed.system +
			rawBranch.breakdown.tFixed.customMessages +
			rawBranch.breakdown.tFixed.summaries +
			rawBranch.breakdown.tFixed.bashExecution +
			rawBranch.breakdown.tFixed.media,
	);
	assert.equal(rawBranch.entries.shadowedByCompaction, 3);
	assert.ok(rawBranch.shadowed.tokens.total > 0);
	assert.ok(!JSON.stringify(rawBranch).includes("old user text"), "stats must not expose raw text");

	assert.equal(activeProjection.view, "active_projection");
	assert.equal(activeProjection.source, "pi.sessionManager.buildSessionProjection");
	assert.equal(activeProjection.estimated, true);
	assert.equal(activeProjection.unknown, false);
	assert.equal(activeProjection.generation, 7);
	// Projection has compactionSummary + kept user + kept assistant only.
	const expectedActiveText = charsTokens("kept user") + charsTokens("kept assistant");
	assert.equal(activeProjection.tokens.tText, expectedActiveText);
	assert.equal(activeProjection.tokens.tTool, 0);
	assert.equal(activeProjection.tokens.tFixed, charsTokens("summary text"));
	assert.equal(activeProjection.tokens.total, expectedActiveText + charsTokens("summary text"));
	assert.ok(activeProjection.tokens.total < rawBranch.tokens.total);
	assert.ok(!JSON.stringify(activeProjection).includes("old user text"));
	assert.equal(activeProjection.breakdown.tFixed.summaries, charsTokens("summary text"));
	assert.match(activeProjection.method, /chars\/4/);
	assert.ok(activeProjection.definitions.T_text.includes("thinking"));

	assert.equal(providerUsage.view, "provider_usage");
	assert.equal(providerUsage.source, "pi.getContextUsage");
	assert.equal(providerUsage.total, 5000);
	assert.equal(providerUsage.displayTotal, "5000");
	assert.equal(providerUsage.unknown, false);
	assert.equal(providerUsage.estimated, true);
	assert.equal(providerUsage.generation, 7);
	assert.equal(providerUsage.contextWindow, 200000);
	assert.equal(providerUsage.percent, 2.5);
	// Report keeps views separate; there is no mixed total.
	assert.equal(report.total, undefined);
	assert.equal(typeof report.views.rawBranch.tokens.total, "number");
	assert.equal(typeof report.views.activeProjection.tokens.total, "number");
});

test("context_edit replacement and omission affect active projection only; raw branch + recall retain original", async () => {
	const { sm, ids } = await buildSyntheticBranch([
		{ kind: "message", name: "u1", message: userMessage("request") },
		{ kind: "message", name: "a1", message: assistantMessage([{ type: "text", text: "answer" }]) },
		{ kind: "message", name: "t1", message: toolResultMessage("call_1", "read", "ORIGINAL_TOOL_RESULT_0123456789") },
		{
			kind: "contextEdit",
			name: "edit",
			target: "t1",
			replacement: { content: [{ type: "text", text: "short card" }] },
		},
	]);
	const before = sm.buildSessionProjection();
	assert.equal(before.messages.find((m) => m.role === "toolResult").content[0].text, "short card");

	const edited = views.buildContextViews({ sessionManager: sm, usage: undefined, generation: 3, capturedAt: 1 });
	assert.equal(edited.rawBranch.tokens.tTool, charsTokens("ORIGINAL_TOOL_RESULT_0123456789"));
	assert.equal(edited.activeProjection.tokens.tTool, charsTokens("short card"));
	assert.equal(edited.activeProjection.breakdown.tTool.toolResults, charsTokens("short card"));
	assert.ok(edited.rawBranch.tokens.tTool > edited.activeProjection.tokens.tTool);

	// Raw recall still returns the pre-edit original (not the replacement).
	const snapshot = recall.createRecallSnapshot({
		branchEntries: sm.getBranch(),
		sessionId: sm.getSessionId(),
		leafId: sm.getLeafId(),
		generation: 3,
	});
	const rawRead = recall.queryRecall(snapshot, { op: "read", entryId: ids.t1 });
	assert.equal(rawRead.ok, true);
	assert.match(rawRead.entry.text, /ORIGINAL_TOOL_RESULT_0123456789/);
	assert.equal(rawRead.entry.replacedByContextEdit, true);

	const { sm: sm2 } = await buildSyntheticBranch([
		{ kind: "message", name: "u1", message: userMessage("request") },
		{ kind: "message", name: "t1", message: toolResultMessage("call_1", "read", "OMITTED_LONG_RESULT_0123456789") },
		{ kind: "contextEdit", name: "omit", target: "t1", replacement: null },
	]);
	const omitted = views.buildContextViews({ sessionManager: sm2, usage: undefined, generation: 4, capturedAt: 2 });
	assert.equal(omitted.rawBranch.tokens.tTool, charsTokens("OMITTED_LONG_RESULT_0123456789"));
	assert.equal(omitted.activeProjection.tokens.tTool, 0);
	assert.equal(omitted.activeProjection.breakdown.tTool.toolResults, 0);
});

test("provider usage view: null/undefined/stale are unknown '?', never 0 or stale cached value", async () => {
	const known = views.buildProviderUsageView(
		{ tokens: 51234, contextWindow: 200000, percent: 25.617 },
		{ generation: 5, capturedAt: 42 },
	);
	assert.equal(known.view, "provider_usage");
	assert.equal(known.source, "pi.getContextUsage");
	assert.equal(known.estimated, true);
	assert.equal(known.unknown, false);
	assert.equal(known.total, 51234);
	assert.equal(known.displayTotal, "51234");
	assert.equal(known.generation, 5);
	assert.equal(known.freshness.generation, 5);
	assert.equal(known.providerActual, false);

	const undef = views.buildProviderUsageView(undefined, { generation: 5, capturedAt: 42 });
	assert.equal(undef.unknown, true);
	assert.equal(undef.total, null);
	assert.equal(undef.displayTotal, "?");
	assert.notEqual(undef.total, 0);
	assert.equal(undef.freshness.snapshot, "unknown");
	assert.equal(undef.reason, "api_unavailable");

	const nullTokens = views.buildProviderUsageView(
		{ tokens: null, contextWindow: 200000, percent: null },
		{ generation: 6, capturedAt: 43 },
	);
	assert.equal(nullTokens.unknown, true);
	assert.equal(nullTokens.total, null);
	assert.equal(nullTokens.displayTotal, "?");
	assert.equal(nullTokens.contextWindow, 200000);
	assert.equal(nullTokens.percent, null);
	assert.equal(nullTokens.reason, "tokens_null");

	const unknownWindow = views.buildProviderUsageView(
		{ tokens: 100, contextWindow: 0, percent: null },
		{ generation: 6, capturedAt: 43 },
	);
	assert.equal(unknownWindow.unknown, true);
	assert.equal(unknownWindow.total, null);
	assert.equal(unknownWindow.contextWindow, null);
	assert.equal(unknownWindow.displayTotal, "?");

	const stale = views.buildProviderUsageView(
		{ tokens: 9999, contextWindow: 200000, percent: 5 },
		{ generation: 9, usageGeneration: 8, capturedAt: 44 },
	);
	assert.equal(stale.unknown, true);
	assert.equal(stale.total, null);
	assert.equal(stale.displayTotal, "?");
	assert.equal(stale.reason, "stale_generation");
	assert.equal(stale.stale, true);

	// buildContextViews re-reads getContextUsage on every call; no caching/stale reuse.
	let calls = 0;
	let current: any;
	const fakeSessionManager = {
		getBranch: () => [],
		buildSessionProjection: () => ({ entries: [], messages: [], thinkingLevel: "off", model: null }),
	};
	const first = views.buildContextViews({
		sessionManager: fakeSessionManager,
		getContextUsage: () => {
			calls += 1;
			return current;
		},
		generation: 1,
		capturedAt: 100,
	});
	assert.equal(calls, 1);
	assert.equal(first.views.providerUsage.unknown, true);
	assert.equal(first.views.providerUsage.total, null);
	current = { tokens: 777, contextWindow: 100000, percent: 0.777 };
	const second = views.buildContextViews({
		sessionManager: fakeSessionManager,
		getContextUsage: () => {
			calls += 1;
			return current;
		},
		generation: 2,
		capturedAt: 101,
	});
	assert.equal(calls, 2);
	assert.equal(second.views.providerUsage.unknown, false);
	assert.equal(second.views.providerUsage.total, 777);
	assert.equal(second.views.providerUsage.generation, 2);
	assert.equal(second.views.providerUsage.freshness.capturedAt, 101);

	// Missing Pi API views fail closed to unknown/diagnostic, not zero.
	const missing = views.buildContextViews({ generation: 1, capturedAt: 1 });
	assert.equal(missing.views.rawBranch.unknown, true);
	assert.equal(missing.views.activeProjection.unknown, true);
	assert.equal(missing.views.rawBranch.tokens.total, null);
	assert.equal(missing.views.activeProjection.displayTotal, "?");
	assert.equal(missing.views.providerUsage.unknown, true);
	assert.equal(missing.views.providerUsage.total, null);
});

test("context views stats are pure reads: no session writes, tool calls, or UI", async () => {
	const writes = [];
	const sm = pi.SessionManager.inMemory("/tmp/compaction-readonly-workspace");
	sm.appendMessage(userMessage("hello stats"));
	sm.appendMessage(assistantMessage([{ type: "text", text: "stats answer" }]));
	const calls = [];
	const spy = {
		getBranch: () => {
			calls.push("getBranch");
			return sm.getBranch();
		},
		buildSessionProjection: () => {
			calls.push("buildSessionProjection");
			return sm.buildSessionProjection();
		},
		appendMessage: (...args) => writes.push(["appendMessage", args]),
		appendContextEdit: (...args) => writes.push(["appendContextEdit", args]),
		appendCompaction: (...args) => writes.push(["appendCompaction", args]),
	};
	const report = views.buildContextViews({
		sessionManager: spy,
		getContextUsage: () => ({ tokens: null, contextWindow: 100000, percent: null }),
		generation: 2,
		capturedAt: 5,
	});
	assert.deepEqual(calls, ["getBranch", "buildSessionProjection"]);
	assert.deepEqual(writes, []);
	assert.equal(report.views.activeProjection.tokens.total > 0, true);
	assert.equal(report.views.providerUsage.unknown, true);
	assert.equal(report.views.providerUsage.total, null);
});
