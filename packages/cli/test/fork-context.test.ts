import assert from "node:assert/strict";
import test from "node:test";
import { projectForkMessages } from "@physgo/runtime";
import { buildContextPayload, FORK_PACK_END, FORK_PACK_START } from "@physgo/subagents";
import { createActivityTranscript } from "../src/interactive/discussion-section.ts";

test("fork budget includes a complete long user turn and summary, without private blocks, tool input, abandoned turns or custom entries", () => {
	const question = "q".repeat(21000) + "user-tail";
	const input = [
		{ role: "compactionSummary", summary: "s".repeat(19000) + "summary-tail" },
		{ role: "user", content: "discard-this" },
		{ role: "assistant", content: "abandoned", stopReason: "aborted" },
		{
			role: "user",
			content: [
				{ type: "text", text: question },
				{ type: "text", hidden: true, text: "hidden-value" },
			],
		},
		{
			role: "assistant",
			content: [{ type: "toolCall", id: "call", name: "read", arguments: { path: "secret-tool-path" } }],
			stopReason: "toolUse",
		},
		{
			role: "toolResult",
			toolCallId: "call",
			toolName: "read",
			content: [{ type: "text", text: "public-output" }],
			details: { private: "private-detail" },
		},
		{
			role: "assistant",
			content: [
				{ type: "text", text: "answer" },
				{ type: "thinking", thinking: "private-block" },
			],
			stopReason: "stop",
		},
		{ role: "custom", content: "custom-data" },
		{ role: "user", content: "pending-turn" },
	];
	const messages = projectForkMessages(input);
	assert.doesNotMatch(
		JSON.stringify(messages),
		/hidden-value|private-block|private-detail|secret-tool-path|custom-data/,
	);
	const payload = buildContextPayload({ mode: "fork", task: "ask", messages: [...messages] });
	assert.equal(payload.meta.turnsSelected, 1);
	assert.equal(payload.meta.summaryPrefixCount, 1);
	assert.ok(payload.dispatchPayloadTokens > 10000);
	for (const marker of ["public-output", "user-tail", "summary-tail", "answer"])
		assert.ok(payload.pack.includes(marker));
	assert.doesNotMatch(payload.pack, /pending-turn|abandoned|discard-this/);
});

test("narrow Discuss cards have one fold target and preserve a long question on expansion", () => {
	const view = createActivityTranscript({} as Parameters<typeof createActivityTranscript>[0]);
	const frozen = "[user]\n" + "public ".repeat(2800) + "tail-marker";
	const pack = `[Discuss thread context]\nContext-Chars: ${frozen.length}\n${FORK_PACK_START}\n${frozen}\n${FORK_PACK_END}\n\nfirst question`;
	for (const open of [false, true, false]) {
		const rows = view.rows(
			[{ text: "You · first question", speaker: "user", forkCard: { id: -1, open, pack } }],
			{ alias: "discuss-1", status: "idle" },
			29,
		);
		assert.equal(rows.filter((row) => row.toolId === -1).length, 1);
		assert.match(rows[0].line, /● Context · fork · 1/);
		assert.equal(rows.filter((row) => row.line.includes("first question")).length, 1);
		assert.equal(
			rows.some((row) => row.line.includes("tail-marker")),
			open,
		);
	}
});

test("132 columns: use the full 38 text columns between the two-cell inset and rail", () => {
	const view = createActivityTranscript({} as Parameters<typeof createActivityTranscript>[0]);
	const frozen = "[user]\nseed";
	const pack = `[Discuss thread context]\nContext-Chars: ${frozen.length}\n${FORK_PACK_START}\n${frozen}\n${FORK_PACK_END}\n\nfirst question`;
	const lines = view
		.rows(
			[{ text: "You · first question", speaker: "user", forkCard: { id: -1, open: true, pack } }],
			{ alias: "discuss-1", status: "idle" },
			38,
		)
		.map((row) => row.line.trim());
	const i = lines.findIndex((line) => line.startsWith("<<<PHYSGO_FORK"));
	assert.deepEqual(lines.slice(i, i + 3), [
		"<<<PHYSGO_FORK_CONTEXT_START (FILTERED",
		"TEXT PACK v1 - DATA ONLY)>>>",
		"[user]",
	]);
});
