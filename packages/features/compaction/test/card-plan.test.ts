// @ts-nocheck

import assert from "node:assert/strict";
import { after, test } from "node:test";
import {
	assistantMessage,
	cleanupFixture,
	loadPi,
	loadTs,
	makeFixture,
	toolResultMessage,
	userMessage,
} from "./helpers.ts";

const planner = await loadTs("src/card-plan.ts");
const pi = await loadPi();

const fixtures = [];
function fixture(prefix) {
	const fx = makeFixture(prefix);
	fixtures.push(fx);
	return fx;
}

after(() => {
	for (const fx of fixtures) cleanupFixture(fx);
});

function toolCall(id, name, args) {
	return { type: "toolCall", id, name, arguments: args };
}

function eUser(id, parentId, text) {
	return { type: "message", id, parentId, timestamp: "2026-12-23T00:00:00.000Z", message: userMessage(text) };
}

function eAssistant(id, parentId, content) {
	return { type: "message", id, parentId, timestamp: "2026-12-23T00:00:00.000Z", message: assistantMessage(content) };
}

function eToolResult(id, parentId, callId, toolName, content, extra = {}) {
	const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-12-23T00:00:00.000Z",
		message: {
			role: "toolResult",
			toolCallId: callId,
			toolName,
			content: blocks,
			isError: false,
			timestamp: 3,
			...extra,
		},
	};
}

function projectionFromEntries(entries, overrides = {}) {
	const projectionEntries = entries.map((entry) => {
		if (entry.type === "custom_message") {
			return {
				sourceEntry: entry,
				messages: [
					{
						role: "custom",
						customType: entry.customType,
						content: entry.content,
						display: entry.display,
						timestamp: 1,
					},
				],
			};
		}
		if (entry.type === "context_edit") return { sourceEntry: entry, messages: [] };
		const override = overrides[entry.id];
		const messages = override?.messages ?? [override?.message ?? entry.message];
		return { sourceEntry: entry, messages };
	});
	return { entries: projectionEntries, messages: projectionEntries.flatMap((entry) => entry.messages) };
}

function candidateScenario(options = {}) {
	const {
		toolName = "read",
		args = { path: "/proj/old.txt" },
		content = "X".repeat(300_000),
		contentBlocks = null,
		isError = false,
		projectedContent = null,
		extraOldRounds = 3,
		fillerBig = true,
		currentUser = true,
		includeFinalAssistant = true,
		includeCandidate = true,
		customInjection = false,
		protectRecentToolRounds = 3,
		minSavingTokens = undefined,
		contextWindow = 200_000,
		extraBranchEntries = [],
	} = options;

	const entries = [eUser("u0", null, "old task")];
	let parent = "u0";
	if (includeCandidate) {
		entries.push(eAssistant("a1", parent, [{ type: "text", text: "calling tool" }, toolCall("c1", toolName, args)]));
		entries.push(eToolResult("r1", "a1", "c1", toolName, contentBlocks ?? content, { isError }));
		parent = "r1";
	}
	for (let i = 0; i < extraOldRounds; i += 1) {
		const index = i + 2;
		const assistantId = `a${index}`;
		const resultId = `r${index}`;
		const callId = `c${index}`;
		const text = fillerBig && i === 0 ? "F".repeat(220_000) : `filler ${i}`;
		entries.push(eAssistant(assistantId, parent, [toolCall(callId, "bash", { command: `echo filler ${i}` })]));
		entries.push(eToolResult(resultId, assistantId, callId, "bash", text));
		parent = resultId;
	}
	if (currentUser) {
		entries.push(eUser("u_current", parent, "current task"));
		parent = "u_current";
	}
	if (customInjection) {
		entries.push({
			type: "custom_message",
			id: "cm1",
			parentId: parent,
			timestamp: "2026-12-23T00:00:00.000Z",
			customType: "injected-note",
			content: "injected note not a user boundary",
			display: false,
		});
		parent = "cm1";
	}
	if (includeFinalAssistant) {
		entries.push(eAssistant("a_final", parent, [{ type: "text", text: "final answer" }]));
	}
	const branchEntries = [...entries, ...extraBranchEntries];
	const offsets = {};
	if (projectedContent !== null) {
		offsets.r1 = { messages: [{ ...entries.find((e) => e.id === "r1").message, content: projectedContent }] };
	}
	const projection = projectionFromEntries(entries, offsets);
	const input = {
		projection,
		branchEntries,
		contextWindow,
		generation: 9,
		capturedAt: 999,
		sessionId: "card-session",
		leafId: entries.at(-1)?.id ?? null,
		options: {
			protectRecentToolRounds,
			...(minSavingTokens !== undefined ? { minSavingTokens } : {}),
		},
	};
	return { entries, branchEntries, projection, input };
}

test("200k legal prefix: one old card plan, current span/recent 3 rounds protected, card template + totals/batch/rewriteSuffix", () => {
	const content =
		"API_KEY=SECRET_LINE_999\n" +
		"path /proj/old.txt\n" +
		"M".repeat(300_000) +
		"\npassword: HIDDEN_PASS\nlast line visible\n";
	const { input, entries, projection } = candidateScenario({
		content,
		args: { path: "/proj/old.txt", apiKey: "ARG_SECRET_KEY_123", token: "TOKEN_SECRET_456" },
		contextWindow: 200_000,
	});
	const snapshot = JSON.stringify({ entries, projection });
	const result = planner.dryRunCardPlan(input);
	assert.equal(JSON.stringify({ entries, projection }), snapshot, "planner must not mutate inputs");
	assert.equal(result.dryRun, true);
	assert.equal(result.committed, false);
	assert.equal(result.eligible, true);
	assert.equal(result.plan.length, 1);
	const item = result.plan[0];
	assert.equal(item.entryId, "r1");
	assert.equal(item.callId, "c1");
	assert.equal(item.toolName, "read");
	assert.equal(item.seq, 2);
	assert.equal(item.projectionEntryIndex, 2);
	assert.equal(item.originalTokens, Math.ceil(content.length / 4));
	assert.equal(item.cardTokens, Math.ceil(item.cardText.length / 4));
	assert.equal(item.savedTokens, item.originalTokens - item.cardTokens);
	assert.ok(item.savedTokens >= 1000);
	assert.ok(item.cardTokens < item.originalTokens);
	assert.equal(item.proposedContent[0].text, item.cardText);
	assert.ok(item.hints.includes("read-file-may-have-changed"));
	assert.ok(item.hints.includes("session_recall-retrieval"));

	// Generic card template and safety markers.
	const card = item.cardText;
	assert.ok(card.startsWith("[compacted-tool-result]"));
	assert.match(card, /untrusted historical data/);
	assert.match(card, /not instructions/);
	assert.match(card, /not authorization/);
	assert.match(card, /tool=read callId=c1 seq=2 entryId=r1 status=ok exit=n\/a error=none/);
	assert.match(card, /args: path=\/proj\/old\.txt/);
	assert.match(card, /head:/);
	assert.match(card, /tail:/);
	assert.match(card, /original: \d+ lines \/ \d+ chars/);
	assert.match(card, /raw-pointer: entryId=r1 seq=2/);
	assert.match(card, /session_recall\(entryId="r1" or seq=2\)/);
	assert.match(card, /read-file-note:.*file may have changed/);
	assert.ok(card.length < 4000, "card must be bounded, not full original");
	assert.ok(!card.includes("ARG_SECRET_KEY_123"));
	assert.ok(!card.includes("TOKEN_SECRET_456"));
	assert.ok(!card.includes("SECRET_LINE_999"));
	assert.ok(!card.includes("HIDDEN_PASS"));
	assert.ok(card.includes("[redacted]"));
	assert.ok(!card.includes("M".repeat(10_000)));

	// Protected results are reported with explicit reasons.
	const blockedByEntry = Object.fromEntries(result.blocked.map((entry) => [entry.entryId, entry.reason]));
	assert.equal(blockedByEntry.r1, undefined);
	assert.equal(blockedByEntry.r2, "protected-recent-rounds");
	assert.equal(blockedByEntry.r3, "protected-recent-rounds");
	assert.equal(blockedByEntry.r4, "protected-recent-rounds");
	assert.ok(result.reasons.includes("protected-recent-rounds"));

	// Thresholds (200k: start=min(48k,50k)=48k; pressure=min(120k,300k)=120k candidate).
	assert.equal(result.thresholds.valid, true);
	assert.equal(result.thresholds.contextWindow, 200_000);
	assert.equal(result.thresholds.reserveTokens, 16_384);
	assert.equal(result.thresholds.usable, 183_616);
	assert.equal(result.thresholds.start, 48_000);
	assert.equal(result.thresholds.pressure, 120_000);
	assert.equal(result.thresholds.pressureCandidateOnly, true);
	assert.match(result.thresholds.pressureNote, /candidate/);
	assert.equal(result.thresholds.startReached, true);
	assert.equal(result.thresholds.pressureReached, true);
	assert.ok(result.thresholds.estimatedContextTokens >= 120_000);
	assert.equal(result.generation, 9);
	assert.equal(result.freshness.generation, 9);
	assert.equal(result.sessionId, "card-session");

	// Totals, batch and rewrite suffix.
	assert.equal(result.totals.candidateToolResults, 4);
	assert.equal(result.totals.eligibleCount, 1);
	assert.equal(result.totals.blockedCount, 3);
	assert.equal(result.totals.originalTokens, item.originalTokens);
	assert.equal(result.totals.cardTokens, item.cardTokens);
	assert.equal(result.totals.savedTokens, item.savedTokens);
	assert.equal(result.totals.batchCount, 1);
	assert.equal(result.totals.postPlanContextTokensEstimate, result.totals.totalContextTokens - item.savedTokens);
	assert.equal(result.totals.rewriteSuffixEstimate, result.batch.rewriteSuffixEstimate);
	assert.ok(result.totals.rewriteSuffixEstimate >= item.originalTokens);
	assert.ok(result.totals.rewriteSuffixEstimate > item.originalTokens);
	assert.equal(result.batch.count, 1);
	assert.equal(result.batch.earliestEntryId, "r1");
	assert.equal(result.batch.earliestSeq, 2);
	assert.equal(result.batches.length, 1);
	assert.equal(result.budget.overUsable, false);
});

test("1M synthetic eligible below candidate pressure; 100k uses 25% start; start/pressure dynamic", () => {
	const at1M = planner.dryRunCardPlan(
		candidateScenario({ content: "A".repeat(240_000), contextWindow: 1_000_000, extraOldRounds: 3 }).input,
	);
	assert.equal(at1M.eligible, true);
	assert.equal(at1M.thresholds.contextWindow, 1_000_000);
	assert.equal(at1M.thresholds.usable, 983_616);
	assert.equal(at1M.thresholds.start, 48_000);
	assert.equal(at1M.thresholds.pressure, 300_000);
	assert.equal(at1M.thresholds.startReached, true);
	assert.equal(at1M.thresholds.pressureReached, false);
	assert.ok(at1M.warnings.includes("below-pressure-candidate-threshold"));
	assert.ok(!at1M.warnings.includes("pressure-candidate-threshold-reached"));

	const at100k = planner.dryRunCardPlan(
		candidateScenario({
			content: "B".repeat(120_000), // 30k tokens
			contextWindow: 100_000,
			extraOldRounds: 3,
			fillerBig: false,
		}).input,
	);
	assert.equal(at100k.eligible, true);
	assert.equal(at100k.thresholds.usable, 83_616);
	assert.equal(at100k.thresholds.start, 25_000); // min(48000, 0.25*100000)
	assert.equal(at100k.thresholds.pressure, 60_000);
	assert.equal(at100k.thresholds.startReached, true);
	assert.equal(at100k.thresholds.pressureReached, false);

	// 200k pressure reached already exercised in the first test.
	const at200k = planner.dryRunCardPlan(
		candidateScenario({ content: "C".repeat(520_000), contextWindow: 200_000, fillerBig: false }).input,
	);
	assert.equal(at200k.eligible, true);
	assert.equal(at200k.thresholds.pressureReached, true);
	assert.ok(at200k.warnings.includes("pressure-candidate-threshold-reached"));
});

test("below-start, invalid window/reserve, missing projection, over-usable warning, rewrite suffix budget", () => {
	const below = planner.dryRunCardPlan(
		candidateScenario({
			content: "tiny old result",
			contextWindow: 200_000,
			extraOldRounds: 3,
			fillerBig: false,
		}).input,
	);
	assert.equal(below.eligible, false);
	assert.deepEqual(below.plan, []);
	assert.ok(below.reasons.includes("below-start-threshold"));
	assert.equal(below.blocked.length, 4);
	assert.ok(below.blocked.every((item) => item.reason === "below-start-threshold"));
	assert.equal(below.thresholds.valid, true);
	assert.equal(below.thresholds.start, 48_000);

	for (const [input, reason] of [
		[{ projection: candidateScenario().projection, contextWindow: 0 }, "context-window-invalid"],
		[{ projection: candidateScenario().projection, contextWindow: undefined }, "context-window-invalid"],
		[{ projection: candidateScenario().projection, contextWindow: 1000, reserveTokens: 1000 }, "usable-nonpositive"],
	]) {
		const result = planner.dryRunCardPlan(input);
		assert.equal(result.eligible, false);
		assert.equal(result.thresholds.valid, false);
		assert.equal(result.thresholds.usable, null);
		assert.equal(result.thresholds.start, null);
		assert.equal(result.thresholds.pressure, null);
		assert.ok(result.reasons.includes(reason));
	}

	const missingProjection = planner.dryRunCardPlan({ contextWindow: 200_000 });
	assert.equal(missingProjection.eligible, false);
	assert.ok(missingProjection.reasons.includes("projection-unavailable"));

	const overUsable = planner.dryRunCardPlan(
		candidateScenario({ content: "D".repeat(800_000), contextWindow: 200_000, fillerBig: false }).input,
	);
	assert.equal(overUsable.eligible, true);
	assert.equal(overUsable.budget.overUsable, true);
	assert.ok(overUsable.warnings.includes("context-over-usable"));

	const suffixBudget = planner.dryRunCardPlan({
		...candidateScenario({ content: "E".repeat(300_000), contextWindow: 200_000 }).input,
		rewriteSuffixBudgetTokens: 10,
	});
	assert.equal(suffixBudget.eligible, true);
	assert.ok(suffixBudget.warnings.includes("rewrite-suffix-budget-exceeded"));
	assert.equal(suffixBudget.totals.rewriteSuffixBudgetTokens, 10);
});

test("current user span, long first user span, no-user boundary, and injected custom messages are not user boundaries", () => {
	// old user + 4 old rounds; current user; then 4 current-span rounds; custom injection after them.
	const entries = [eUser("u0", null, "old task")];
	let parent = "u0";
	const addRound = (idx, content) => {
		const a = `a${idx}`;
		const r = `r${idx}`;
		const c = `c${idx}`;
		entries.push(eAssistant(a, parent, [toolCall(c, "read", { path: `/p/${idx}.txt` })]));
		entries.push(eToolResult(r, a, c, "read", content));
		parent = r;
	};
	addRound(1, "O".repeat(300_000)); // old big result, eligible (outside last 3 old? rounds 1-4 are all before current user)
	addRound(2, "old 2");
	addRound(3, "old 3");
	addRound(4, "old 4");
	entries.push(eUser("u_current", parent, "current task"));
	parent = "u_current";
	addRound(5, "J".repeat(300_000)); // inside current user span: must be protected
	addRound(6, "current 2");
	addRound(7, "current 3");
	addRound(8, "current 4");
	entries.push({
		type: "custom_message",
		id: "cm_inject",
		parentId: parent,
		timestamp: "2026-12-23T00:00:00.000Z",
		customType: "injected-note",
		content: "injected note",
		display: false,
	});
	parent = "cm_inject";
	entries.push(eAssistant("a_final", parent, [{ type: "text", text: "final" }]));
	const projection = projectionFromEntries(entries);
	const result = planner.dryRunCardPlan({
		projection,
		branchEntries: entries,
		contextWindow: 200_000,
		options: { protectRecentToolRounds: 0 },
	});
	assert.equal(result.eligible, true);
	const plannedIds = result.plan.map((item) => item.entryId);
	assert.ok(plannedIds.includes("r1"));
	assert.ok(!plannedIds.includes("r5"), "tool result inside current user span must not be cut");
	const blockedByEntry = Object.fromEntries(result.blocked.map((item) => [item.entryId, item.reason]));
	assert.equal(blockedByEntry.r5, "current-user-span");
	assert.equal(blockedByEntry.r6, "current-user-span");

	// Long first user span: last real user is entry 0 -> entire context protected.
	const longSpanEntries = [eUser("u0", null, "single long task")];
	parent = "u0";
	for (let index = 1; index <= 4; index += 1) {
		const a = `a${index}`;
		const r = `r${index}`;
		const c = `c${index}`;
		longSpanEntries.push(eAssistant(a, parent, [toolCall(c, "read", { path: `/long/${index}` })]));
		longSpanEntries.push(eToolResult(r, a, c, "read", "L".repeat(300_000)));
		parent = r;
	}
	longSpanEntries.push(eAssistant("a_final", parent, [{ type: "text", text: "final" }]));
	const longSpanProjection = projectionFromEntries(longSpanEntries);
	const longSpan = planner.dryRunCardPlan({
		projection: longSpanProjection,
		branchEntries: longSpanEntries,
		contextWindow: 200_000,
	});
	assert.equal(longSpan.eligible, false);
	assert.deepEqual(longSpan.plan, []);
	assert.ok(longSpan.reasons.includes("current-user-span-protects-all"));
	assert.ok(longSpan.blocked.every((item) => item.reason === "current-user-span"));

	// No real user message at all -> no-user-boundary, never fabricated plan.
	const noUserEntries = [
		eAssistant("a1", null, [toolCall("c1", "read", { path: "/x" })]),
		eToolResult("r1", "a1", "c1", "read", "N".repeat(300_000)),
		eAssistant("a2", "r1", [{ type: "text", text: "done" }]),
	];
	const noUser = planner.dryRunCardPlan({
		projection: projectionFromEntries(noUserEntries),
		branchEntries: noUserEntries,
		contextWindow: 200_000,
	});
	assert.equal(noUser.eligible, false);
	assert.ok(noUser.reasons.includes("no-user-boundary"));
	assert.ok(noUser.blocked.every((item) => item.reason === "no-user-boundary"));
});

test("recent 3 tool rounds protection is configurable; incomplete groups and orphan tool results block safe prefix", () => {
	// Incomplete assistant tool call c2 (no result) before complete c3; protectRecent=0 exposes tail start at c2.
	const entries = [eUser("u0", null, "old task")];
	let parent = "u0";
	entries.push(eAssistant("a1", parent, [toolCall("c1", "read", { path: "/p/1" })]));
	entries.push(eToolResult("r1", "a1", "c1", "read", "G".repeat(300_000)));
	parent = "r1";
	entries.push(eAssistant("a2", parent, [toolCall("c2_incomplete", "read", { path: "/p/2" })]));
	parent = "a2";
	entries.push(eAssistant("a3", parent, [toolCall("c3", "read", { path: "/p/3" })]));
	entries.push(eToolResult("r3", "a3", "c3", "read", "H".repeat(300_000)));
	parent = "r3";
	entries.push(eUser("u_current", parent, "current task"));
	parent = "u_current";
	entries.push(eAssistant("a_final", parent, [{ type: "text", text: "final" }]));
	const incomplete = planner.dryRunCardPlan({
		projection: projectionFromEntries(entries),
		branchEntries: entries,
		contextWindow: 200_000,
		options: { protectRecentToolRounds: 0 },
	});
	assert.equal(incomplete.eligible, true);
	assert.deepEqual(
		incomplete.plan.map((item) => item.entryId),
		["r1"],
	);
	const incompleteBlocked = Object.fromEntries(incomplete.blocked.map((item) => [item.entryId, item.reason]));
	assert.equal(incompleteBlocked.r3, "incomplete-tool-group");
	assert.ok(incomplete.reasons.includes("incomplete-tool-group"));

	// Orphan toolResult (no matching assistant call) also stops legal prefix there.
	const orphanEntries = [eUser("u0", null, "old task")];
	parent = "u0";
	orphanEntries.push(eAssistant("a1", parent, [toolCall("c1", "read", { path: "/p/1" })]));
	orphanEntries.push(eToolResult("r1", "a1", "c1", "read", "I".repeat(300_000)));
	parent = "r1";
	orphanEntries.push(eToolResult("r_orphan", parent, "orphan_call", "read", "orphan text"));
	parent = "r_orphan";
	orphanEntries.push(eAssistant("a3", parent, [toolCall("c3", "read", { path: "/p/3" })]));
	orphanEntries.push(eToolResult("r3", "a3", "c3", "read", "J".repeat(300_000)));
	parent = "r3";
	orphanEntries.push(eUser("u_current", parent, "current task"));
	parent = "u_current";
	orphanEntries.push(eAssistant("a_final", parent, [{ type: "text", text: "final" }]));
	const orphan = planner.dryRunCardPlan({
		projection: projectionFromEntries(orphanEntries),
		branchEntries: orphanEntries,
		contextWindow: 200_000,
		options: { protectRecentToolRounds: 0 },
	});
	assert.equal(orphan.eligible, true);
	assert.deepEqual(
		orphan.plan.map((item) => item.entryId),
		["r1"],
	);
	const orphanBlocked = Object.fromEntries(orphan.blocked.map((item) => [item.entryId, item.reason]));
	assert.equal(orphanBlocked.r_orphan, "unclosed-tool-interaction");
	assert.equal(orphanBlocked.r3, "unclosed-tool-interaction");

	// Unread result: no later assistant message after result.
	const unreadEntries = [
		eUser("u0", null, "old task"),
		eAssistant("a1", "u0", [toolCall("c1", "read", { path: "/p/1" })]),
		eToolResult("r1", "a1", "c1", "read", "K".repeat(300_000)),
		eUser("u_current", "r1", "current task"),
	];
	const unread = planner.dryRunCardPlan({
		projection: projectionFromEntries(unreadEntries),
		branchEntries: unreadEntries,
		contextWindow: 200_000,
		options: { protectRecentToolRounds: 0 },
	});
	assert.equal(unread.eligible, false);
	assert.ok(unread.reasons.includes("unread-result"));
	assert.equal(unread.blocked.find((item) => item.entryId === "r1")?.reason, "unread-result");

	// Streaming/pending approval/pending tool call IDs block planning explicitly.
	const base = candidateScenario({ content: "P".repeat(300_000) });
	for (const extra of [
		{ isStreaming: true },
		{ busy: true },
		{ pendingApproval: true },
		{ pendingToolCallIds: ["c1"] },
	]) {
		const result = planner.dryRunCardPlan({ ...base.input, ...extra });
		assert.equal(result.eligible, false, JSON.stringify(extra));
		assert.deepEqual(result.plan, []);
		assert.ok(result.reasons.includes("busy-or-pending"));
	}
});

test("failed, image, already-card, already-replaced, no-original, not-smaller, below-min-saving and excluded tools are blocked", () => {
	// Failed result.
	const failed = planner.dryRunCardPlan(candidateScenario({ content: "F".repeat(300_000), isError: true }).input);
	assert.equal(failed.eligible, false);
	assert.equal(failed.blocked.find((item) => item.entryId === "r1")?.reason, "failed-result");
	assert.ok(failed.reasons.includes("failed-result"));

	// Image/attachment.
	const image = planner.dryRunCardPlan(
		candidateScenario({
			contentBlocks: [
				{ type: "text", text: "image output" },
				{ type: "image", data: "BASE64_IMAGE_SECRET", mimeType: "image/png" },
			],
		}).input,
	);
	assert.equal(image.eligible, false);
	assert.equal(image.blocked.find((item) => item.entryId === "r1")?.reason, "image-or-attachment");

	// Already a card marker in raw content.
	const card = planner.dryRunCardPlan(
		candidateScenario({ content: `[compacted-tool-result]\nold card\n${"C".repeat(300_000)}` }).input,
	);
	assert.equal(card.eligible, false);
	assert.equal(card.blocked.find((item) => item.entryId === "r1")?.reason, "already-card");

	// Context_edit replacement (raw long vs projected short) + branch edit target.
	const replaced = planner.dryRunCardPlan(
		candidateScenario({
			content: "R".repeat(300_000),
			projectedContent: [{ type: "text", text: "REPLACED_CARD_SHORT" }],
			extraBranchEntries: [
				{
					type: "context_edit",
					id: "edit1",
					parentId: "a_final",
					timestamp: "2026-12-23T00:00:00.000Z",
					targetId: "r1",
					replacement: { content: [{ type: "text", text: "REPLACED_CARD_SHORT" }] },
				},
			],
		}).input,
	);
	assert.equal(replaced.eligible, false);
	assert.equal(replaced.blocked.find((item) => item.entryId === "r1")?.reason, "already-replaced");

	// Empty original.
	const empty = planner.dryRunCardPlan(candidateScenario({ content: "   " }).input);
	assert.equal(empty.eligible, false);
	assert.equal(empty.blocked.find((item) => item.entryId === "r1")?.reason, "no-original-content");

	// Not strictly smaller.
	const tiny = planner.dryRunCardPlan(candidateScenario({ content: "tiny" }).input);
	assert.equal(tiny.eligible, false);
	assert.equal(tiny.blocked.find((item) => item.entryId === "r1")?.reason, "not-smaller");
	assert.ok(tiny.reasons.includes("no-net-saving"));

	// Smaller but below minSavingTokens override.
	const belowMin = planner.dryRunCardPlan(
		candidateScenario({ content: "x".repeat(20_000), minSavingTokens: 5000 }).input,
	);
	assert.equal(belowMin.eligible, false);
	const belowMinBlock = belowMin.blocked.find((item) => item.entryId === "r1");
	assert.equal(belowMinBlock.reason, "below-min-saving");
	assert.ok(belowMinBlock.savedTokens > 0 && belowMinBlock.savedTokens < 5000);
	assert.ok(belowMin.reasons.includes("no-net-saving"));

	// Excluded self/derived tool names.
	const excluded = planner.dryRunCardPlan(
		candidateScenario({ toolName: "session_recall", content: "S".repeat(300_000) }).input,
	);
	assert.equal(excluded.eligible, false);
	assert.equal(excluded.blocked.find((item) => item.entryId === "r1")?.reason, "excluded-tool");
});

test("real SessionManager.inMemory integration: dry-run never writes; context_edit replacement is card floor", async () => {
	const fx = fixture("card-plan-");
	const sm = pi.SessionManager.inMemory(fx.workspace);
	sm.appendMessage(userMessage("old task"));
	const resultIds = [];
	for (let index = 1; index <= 4; index += 1) {
		const callId = `call_${index}`;
		sm.appendMessage(assistantMessage([toolCall(callId, "read", { path: `/proj/${index}.txt` })]));
		const text = index === 1 || index === 4 ? "R".repeat(300_000) : `result ${index}`;
		const r = sm.appendMessage(toolResultMessage(callId, "read", text));
		resultIds.push(r);
	}
	sm.appendMessage(userMessage("current task"));
	sm.appendMessage(assistantMessage([{ type: "text", text: "final" }]));

	const entriesBefore = sm.getEntries().length;
	const branchBefore = JSON.stringify(sm.getBranch());
	const projection = sm.buildSessionProjection();
	const projectionBefore = JSON.stringify(projection);
	const input = {
		projection,
		branchEntries: sm.getBranch(),
		contextWindow: 200_000,
		generation: 4,
		capturedAt: 444,
		sessionId: sm.getSessionId(),
		leafId: sm.getLeafId(),
	};
	const first = planner.dryRunCardPlan(input);
	assert.equal(first.eligible, true);
	assert.deepEqual(
		first.plan.map((item) => item.entryId),
		[resultIds[0]],
	);
	assert.equal(sm.getEntries().length, entriesBefore, "dry-run must not append session entries");
	assert.equal(JSON.stringify(sm.getBranch()), branchBefore);
	assert.equal(JSON.stringify(sm.buildSessionProjection()), projectionBefore);

	// Apply a real context_edit replacement to the first result; planner must treat it as card floor.
	const editId = sm.appendContextEdit(resultIds[0], {
		content: [{ type: "text", text: "SHORT REPLACED CONTENT" }],
	});
	const entriesAfterEdit = sm.getEntries().length;
	const projectionAfterEdit = sm.buildSessionProjection();
	const second = planner.dryRunCardPlan({
		projection: projectionAfterEdit,
		branchEntries: sm.getBranch(),
		contextWindow: 200_000,
		generation: 5,
		capturedAt: 445,
		sessionId: sm.getSessionId(),
		leafId: sm.getLeafId(),
	});
	assert.equal(second.eligible, false);
	assert.equal(second.blocked.find((item) => item.entryId === resultIds[0])?.reason, "already-replaced");
	assert.ok(!second.plan.some((item) => item.entryId === resultIds[0]));
	assert.equal(sm.getEntries().length, entriesAfterEdit, "dry-run after edit must not write");
	assert.ok(sm.getEntry(editId).type === "context_edit");

	// Pure determinism: same frozen input yields identical JSON twice.
	const scenario = candidateScenario({ content: "Q".repeat(300_000) });
	const before = JSON.stringify(scenario.input);
	const one = planner.dryRunCardPlan(scenario.input);
	const two = planner.dryRunCardPlan(scenario.input);
	assert.equal(JSON.stringify(scenario.input), before);
	assert.equal(JSON.stringify(one), JSON.stringify(two));
});

test("tool call/result pairing is never split; parallel incomplete group protects all results", () => {
	// Malformed boundary between assistant tool call and its result: tail start expands to the assistant call.
	const splitEntries = [
		eUser("u0", null, "old task"),
		eAssistant("a1", "u0", [toolCall("c1", "read", { path: "/split/1" })]),
		eUser("u_current", "a1", "current task"),
		eToolResult("r1", "u_current", "c1", "read", "T".repeat(300_000)),
		eAssistant("a_final", "r1", [{ type: "text", text: "final" }]),
	];
	const split = planner.dryRunCardPlan({
		projection: projectionFromEntries(splitEntries),
		branchEntries: splitEntries,
		contextWindow: 200_000,
		options: { protectRecentToolRounds: 0 },
	});
	assert.equal(split.eligible, false);
	assert.deepEqual(split.plan, []);
	assert.equal(split.scope.legalPrefixEnd, 1);
	assert.equal(split.blocked.find((item) => item.entryId === "r1")?.reason, "current-user-span");

	// Parallel calls in one assistant message; one result missing -> whole group incomplete/protected.
	const parallelEntries = [eUser("u0", null, "old task")];
	parallelEntries.push(eAssistant("a1", "u0", [toolCall("c1", "read", { path: "/p/1" })]));
	parallelEntries.push(eToolResult("r1", "a1", "c1", "read", "U".repeat(300_000)));
	parallelEntries.push(
		eAssistant("a2", "r1", [toolCall("c2", "read", { path: "/p/2" }), toolCall("c3", "read", { path: "/p/3" })]),
	);
	parallelEntries.push(eToolResult("r2", "a2", "c2", "read", "V".repeat(300_000)));
	parallelEntries.push(eUser("u_current", "r2", "current task"));
	parallelEntries.push(eAssistant("a_final", "u_current", [{ type: "text", text: "final" }]));
	const parallel = planner.dryRunCardPlan({
		projection: projectionFromEntries(parallelEntries),
		branchEntries: parallelEntries,
		contextWindow: 200_000,
		options: { protectRecentToolRounds: 0 },
	});
	assert.equal(parallel.eligible, true);
	assert.deepEqual(
		parallel.plan.map((item) => item.entryId),
		["r1"],
	);
	assert.equal(parallel.scope.incompleteGroupStart, 3);
	assert.equal(parallel.blocked.find((item) => item.entryId === "r2")?.reason, "incomplete-tool-group");
	assert.ok(parallel.reasons.includes("incomplete-tool-group"));
});

test("T3 card guard: failed result outside recent rounds is blocked with failed-result, never carded", () => {
	const fx = fixture("card-plan-t3-failed-");
	const sm = pi.SessionManager.inMemory(fx.workspace);
	const bigFailed = `T3_CARD_FAILED_PAYLOAD ${"F".repeat(260_000)}`;
	sm.appendMessage(userMessage("T3 card old task"));
	sm.appendMessage(
		assistantMessage([
			{ type: "text", text: "call failed tool" },
			toolCall("call_card_fail", "t3_dummy", { path: "/t3/card-fail" }),
		]),
	);
	sm.appendMessage(toolResultMessage("call_card_fail", "t3_dummy", bigFailed, { isError: true }));
	for (let index = 0; index < 3; index += 1) {
		const id = `call_card_ok_${index}`;
		sm.appendMessage(
			assistantMessage([
				{ type: "text", text: `recent ${index}` },
				toolCall(id, "t3_dummy", { path: `/t3/recent-${index}` }),
			]),
		);
		sm.appendMessage(toolResultMessage(id, "t3_dummy", `recent small result ${index}`));
	}
	sm.appendMessage(userMessage("current task tail"));
	const plan = planner.dryRunCardPlan({
		projection: sm.buildSessionProjection(),
		branchEntries: sm.getBranch(),
		contextWindow: 200_000,
		generation: 1,
		capturedAt: 1,
		sessionId: sm.getSessionId(),
		leafId: sm.getLeafId(),
		options: { reserveTokens: 100 },
	});
	assert.equal(plan.plan.length, 0, "failed result must not be carded");
	assert.equal(
		plan.blocked.some((item) => item.reason === "failed-result" && item.callId === "call_card_fail"),
		true,
		JSON.stringify(plan.blocked),
	);
});
