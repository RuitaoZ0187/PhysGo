import assert from "node:assert/strict";
import test from "node:test";
import type { SessionBranchEntry } from "@physgo/contracts";
import { formatSaveWorkPreflight } from "../src/workflow-preflight.ts";

test("Preflight caps long branches without pairing a write with a result past the scan boundary", () => {
	const entries: SessionBranchEntry[] = Array.from({ length: 5001 }, (_, seq) => ({
		type: "custom",
		id: String(seq),
		parentId: seq ? String(seq - 1) : null,
	}));
	entries[4999] = {
		...entries[4999],
		type: "message",
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: "late", name: "write", arguments: { path: "sensitive" } }],
		},
	};
	entries[5000] = {
		...entries[5000],
		type: "message",
		message: { role: "toolResult", toolCallId: "late", toolName: "write", content: "11" },
	};
	const summary = formatSaveWorkPreflight(entries);
	assert.match(summary, /entries=5000 origin=explicit-start truncated=true/);
	assert.match(summary, /success=0 failed=0 unconfirmed=1/);
	assert.match(summary, /readback-not-performed/);
	assert.doesNotMatch(summary, /sensitive/);
});

test("Saturated candidate lists and unverifiable custom entries cannot certify closure", () => {
	const entries: SessionBranchEntry[] = Array.from({ length: 2010 }, (_, seq) => ({
		type: "message",
		id: String(seq),
		parentId: seq ? String(seq - 1) : null,
		message: { role: "user", content: "request" },
	}));
	const summary = formatSaveWorkPreflight(entries);
	assert.match(summary, /total=2000/);
	assert.match(summary, /candidates-truncated/);
	const hidden = formatSaveWorkPreflight([{ type: "custom_message", id: "redacted", parentId: null }]);
	assert.match(hidden, /unavailable-custom-content/);
	assert.match(hidden, /allDisposed=false/);
	assert.match(hidden, /complete=false/);
});
