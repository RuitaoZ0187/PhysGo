// @ts-nocheck
// Migrated from tests/plugins/subagents/discuss.test.mjs: pure parse/format helpers only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadTs } from "./helpers.ts";

const { chatLabel, parseDiscussCommand, formatDiscussCreatedNotice } = await loadTs("src/discuss.ts");

test("parseDiscussCommand: open/new[clean|fork]/N and invalid args", () => {
	assert.deepEqual(parseDiscussCommand(""), { command: { action: "open" } });
	assert.deepEqual(parseDiscussCommand("   "), { command: { action: "open" } });
	assert.deepEqual(parseDiscussCommand("new"), { command: { action: "new" } });
	assert.deepEqual(parseDiscussCommand("new clean"), { command: { action: "new", contextMode: "clean" } });
	assert.deepEqual(parseDiscussCommand("new fork"), { command: { action: "new", contextMode: "fork" } });
	assert.deepEqual(parseDiscussCommand("new fork all"), { command: { action: "new", contextMode: "fork" } });
	assert.deepEqual(parseDiscussCommand("3"), { command: { action: "select", alias: "discuss-3" } });
	assert.match(parseDiscussCommand("0").error, /positive integer/);
	assert.match(parseDiscussCommand("-1").error, /Usage/);
	assert.match(parseDiscussCommand("new dirty").error, /Usage/);
	assert.match(parseDiscussCommand("new brief").error, /Usage/);
	assert.match(parseDiscussCommand("new fork 2").error, /Usage/);
	assert.match(parseDiscussCommand("foo").error, /Usage/);
	assert.equal(chatLabel("discuss"), "Chat");
	assert.equal(chatLabel("worker-2"), "worker-2");
	assert.equal(chatLabel("discuss-3"), "Chat #3");
	assert.equal(chatLabel("/wf-discuss"), "/wf-discuss");
	assert.equal(formatDiscussCreatedNotice("discuss-1", { mode: "clean" }), "Created Chat #1 (clean)");
	assert.equal(
		formatDiscussCreatedNotice("discuss-2", { mode: "fork", turnsSelected: 2, snapshotTokens: 150 }),
		"Created Chat #2 (fork · 2 completed turns · ~150 tokens)",
	);
	assert.equal(
		formatDiscussCreatedNotice("discuss-3", { mode: "fork", turnsSelected: 0, snapshotTokens: 0 }),
		"Created Chat #3 (fork · 0 completed turns)",
	);
});
