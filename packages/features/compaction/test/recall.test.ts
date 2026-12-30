// @ts-nocheck

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	assistantMessage,
	buildSyntheticBranch,
	loadPermissionTs,
	loadTs,
	makeEntry,
	toolResultMessage,
	userMessage,
} from "./helpers.ts";

const recall = await loadTs("src/recall.ts");

function snapshotOf(branch, options = {}) {
	return recall.createRecallSnapshot({
		branchEntries: branch,
		sessionId: options.sessionId ?? "test-session",
		leafId: options.leafId ?? branch.at(-1)?.id ?? null,
		generation: options.generation ?? 1,
		limits: options.limits,
	});
}

function allResultJson(result) {
	return JSON.stringify(result);
}

test("shadowed raw entries remain searchable/readable after compaction; derived summary excluded", async () => {
	const { sm, ids } = await buildSyntheticBranch([
		{ kind: "message", name: "u1", message: userMessage("First request alpha-1234") },
		{
			kind: "message",
			name: "a1",
			message: assistantMessage([{ type: "text", text: "Answer about /workspace/result.txt" }]),
		},
		{
			kind: "message",
			name: "t1",
			message: toolResultMessage("call_1", "read", "FILE_MARKER_5678 at /data/foo.txt"),
		},
		{ kind: "message", name: "u2", message: userMessage("latest question") },
		{ kind: "message", name: "a2", message: assistantMessage([{ type: "text", text: "latest answer" }]) },
		{
			kind: "compaction",
			name: "cmp",
			firstKept: "u2",
			summary: "COMPACTION_SUMMARY_SECRET derived text",
			tokensBefore: 100,
		},
	]);
	const branch = sm.getBranch();
	const snapshot = snapshotOf(branch, { sessionId: sm.getSessionId(), leafId: sm.getLeafId() });

	const foundMarker = recall.queryRecall(snapshot, { op: "search", query: "FILE_MARKER_5678", caseSensitive: true });
	assert.equal(foundMarker.ok, true);
	assert.equal(foundMarker.hits.length, 1);
	assert.equal(foundMarker.hits[0].entryId, ids.t1);
	assert.equal(foundMarker.hits[0].shadowedByCompaction, true);
	assert.equal(foundMarker.untrusted, true);
	assert.equal(foundMarker.instructions, false);
	assert.equal(foundMarker.authorization, "none");

	const foundOldUser = recall.queryRecall(snapshot, { op: "search", query: "alpha-1234", caseSensitive: true });
	assert.equal(foundOldUser.hits.length, 1);
	assert.equal(foundOldUser.hits[0].entryId, ids.u1);
	assert.equal(foundOldUser.hits[0].shadowedByCompaction, true);

	const readOld = recall.queryRecall(snapshot, { op: "read", entryId: ids.t1 });
	assert.equal(readOld.ok, true);
	assert.match(readOld.entry.text, /FILE_MARKER_5678/);
	assert.equal(readOld.entry.shadowedByCompaction, true);
	assert.equal(readOld.entry.replacedByContextEdit, false);

	const derived = recall.queryRecall(snapshot, {
		op: "search",
		query: "COMPACTION_SUMMARY_SECRET",
		caseSensitive: true,
	});
	assert.equal(derived.ok, true);
	assert.equal(derived.hits.length, 0);
	assert.equal(derived.truncated, false);
	assert.equal(derived.coverage.complete, true);
	assert.ok(derived.coverage.filtered.derived >= 1);

	const kept = recall.queryRecall(snapshot, { op: "search", query: "latest answer", caseSensitive: true });
	assert.equal(kept.hits.length, 1);
	assert.equal(kept.hits[0].entryId, ids.a2);
	assert.equal(kept.hits[0].shadowedByCompaction, false);
});

test("context_edit: raw original is retrievable; replacement is not searchable; omission keeps raw original", async () => {
	const { sm, ids } = await buildSyntheticBranch([
		{ kind: "message", name: "u1", message: userMessage("edit request") },
		{ kind: "message", name: "a1", message: assistantMessage([{ type: "text", text: "edit answer" }]) },
		{
			kind: "message",
			name: "t1",
			message: toolResultMessage("call_1", "read", "ORIGINAL_LONG_EVIDENCE path /x/y/z"),
		},
		{
			kind: "contextEdit",
			name: "edit",
			target: "t1",
			replacement: { content: [{ type: "text", text: "CARD_SHORT derived" }] },
		},
	]);
	const projection = sm.buildSessionProjection();
	const projectedTool = projection.messages.find((m) => m.role === "toolResult");
	assert.equal(projectedTool.content[0].text, "CARD_SHORT derived");

	const snapshot = snapshotOf(sm.getBranch(), { sessionId: sm.getSessionId(), leafId: sm.getLeafId() });
	const original = recall.queryRecall(snapshot, {
		op: "search",
		query: "ORIGINAL_LONG_EVIDENCE",
		caseSensitive: true,
	});
	assert.equal(original.hits.length, 1);
	assert.equal(original.hits[0].entryId, ids.t1);
	assert.equal(original.hits[0].replacedByContextEdit, true);
	const card = recall.queryRecall(snapshot, { op: "search", query: "CARD_SHORT", caseSensitive: true });
	assert.equal(card.hits.length, 0);
	const read = recall.queryRecall(snapshot, { op: "read", entryId: ids.t1 });
	assert.match(read.entry.text, /ORIGINAL_LONG_EVIDENCE/);
	assert.doesNotMatch(read.entry.text, /CARD_SHORT/);

	const { sm: sm2, ids: ids2 } = await buildSyntheticBranch([
		{ kind: "message", name: "u1", message: userMessage("omit request") },
		{ kind: "message", name: "t1", message: toolResultMessage("call_1", "read", "OMISSION_RAW_EVIDENCE") },
		{ kind: "contextEdit", name: "omit", target: "t1", replacement: null },
	]);
	assert.equal(sm2.buildSessionProjection().messages.filter((m) => m.role === "toolResult").length, 0);
	const snapshot2 = snapshotOf(sm2.getBranch(), { sessionId: sm2.getSessionId(), leafId: sm2.getLeafId() });
	const rawOmitted = recall.queryRecall(snapshot2, { op: "read", entryId: ids2.t1 });
	assert.equal(rawOmitted.ok, true);
	assert.match(rawOmitted.entry.text, /OMISSION_RAW_EVIDENCE/);
	assert.equal(rawOmitted.entry.replacedByContextEdit, true);
});

test("literal search handles numbers, Chinese, regex characters literally, and case option", () => {
	const branch = [
		makeEntry("message", "u1", null, {
			message: userMessage("路径 /proj/数据 值 3.14159 hello"),
		}),
		makeEntry("message", "a1", "u1", {
			message: assistantMessage([{ type: "text", text: "a.*b literal (foo|bar) [x] and done" }]),
		}),
	];
	const snapshot = snapshotOf(branch);

	for (const [query, entryId] of [
		["数据", "u1"],
		["3.14159", "u1"],
		["hello", "u1"],
		["HELLO", "u1"],
		[".*", "a1"],
		["(foo|bar)", "a1"],
		["[x]", "a1"],
	]) {
		const result = recall.queryRecall(snapshot, { op: "search", query });
		assert.equal(result.ok, true, query);
		assert.equal(result.hits.length, 1, query);
		assert.equal(result.hits[0].entryId, entryId, query);
		assert.ok(result.hits[0].snippet.includes(query) || result.hits[0].snippet.includes(query.toLowerCase()), query);
	}

	// Not regex: "a.b" must not match "a.*b"; "[a-z]" is literal.
	assert.equal(recall.queryRecall(snapshot, { op: "search", query: "a.b", caseSensitive: true }).hits.length, 0);
	assert.equal(recall.queryRecall(snapshot, { op: "search", query: "[a-z]", caseSensitive: true }).hits.length, 0);
	assert.equal(recall.queryRecall(snapshot, { op: "search", query: "hello", caseSensitive: true }).hits.length, 1);
	assert.equal(recall.queryRecall(snapshot, { op: "search", query: "HELLO", caseSensitive: true }).hits.length, 0);

	const empty = recall.queryRecall(snapshot, { op: "search", query: "" });
	assert.equal(empty.ok, false);
	assert.equal(empty.error.code, "INVALID_ARGUMENT");
	assert.equal(empty.coverage !== null, true);
});

test("hidden thinking, signatures, encrypted/image blocks, system/custom/summaries, recall self excluded from search and read", () => {
	const branch = [
		makeEntry("message", "sys1", null, {
			message: { role: "system", content: "SYSTEM_SECRET_PROMPT", timestamp: 1 },
		}),
		makeEntry("custom_message", "cm1", "sys1", {
			customType: "hidden",
			content: "HIDDEN_INSTRUCTION_SECRET",
			display: false,
		}),
		makeEntry("message", "u1", "cm1", { message: userMessage("public question") }),
		makeEntry("message", "a1", "u1", {
			message: assistantMessage([
				{ type: "thinking", thinking: "THINKING_SECRET_ABC", thinkingSignature: "SIG_SECRET_XYZ" },
				{ type: "thinking", thinking: "", thinkingSignature: "ENCRYPTED_BLOB_QWERTY", redacted: true },
				{ type: "text", text: "visible answer", textSignature: "TEXT_SIG_SECRET" },
				{
					type: "toolCall",
					id: "call1",
					name: "read",
					arguments: { path: "/visible/path.txt", apiKey: "ARG_SECRET_KEY", token: "ARG_TOKEN_SECRET" },
					thoughtSignature: "CALL_SIG_SECRET",
				},
			]),
		}),
		makeEntry("message", "tr1", "a1", {
			message: toolResultMessage("call1", "read", "Tool visible result", {
				content: [
					{ type: "text", text: "Tool visible result" },
					{ type: "image", data: "BASE64_IMAGE_SECRET", mimeType: "image/png" },
				],
			}),
		}),
		makeEntry("message", "a2", "tr1", {
			message: assistantMessage([{ type: "thinking", thinking: "ONLY_THINKING_SECRET" }]),
		}),
		makeEntry("message", "selfA", "a2", {
			message: assistantMessage([
				{
					type: "toolCall",
					id: "recall1",
					name: "session_recall",
					arguments: { op: "search", query: "RECALL_QUERY_SECRET" },
				},
			]),
		}),
		makeEntry("message", "selfT", "selfA", {
			message: toolResultMessage("recall1", "session_recall", "RECALL_RESULT_SECRET"),
		}),
		makeEntry("message", "uImg", "selfT", {
			message: userMessage([{ type: "image", data: "USER_IMAGE_SECRET_BASE64", mimeType: "image/png" }]),
		}),
		makeEntry("compaction", "comp1", "uImg", {
			summary: "COMPACTION_SUMMARY_SECRET",
			firstKeptEntryId: "u1",
			tokensBefore: 10,
		}),
		makeEntry("custom", "custom1", "comp1", { customType: "meta", data: { note: "CUSTOM_METADATA_SECRET" } }),
	];
	const snapshot = snapshotOf(branch);
	assert.deepEqual(snapshot.entries.map((entry) => entry.entryId).sort(), ["a1", "tr1", "u1"]);

	const secrets = [
		"THINKING_SECRET_ABC",
		"SIG_SECRET_XYZ",
		"ENCRYPTED_BLOB_QWERTY",
		"TEXT_SIG_SECRET",
		"ARG_SECRET_KEY",
		"ARG_TOKEN_SECRET",
		"CALL_SIG_SECRET",
		"BASE64_IMAGE_SECRET",
		"ONLY_THINKING_SECRET",
		"SYSTEM_SECRET_PROMPT",
		"HIDDEN_INSTRUCTION_SECRET",
		"COMPACTION_SUMMARY_SECRET",
		"RECALL_QUERY_SECRET",
		"RECALL_RESULT_SECRET",
		"USER_IMAGE_SECRET_BASE64",
		"CUSTOM_METADATA_SECRET",
	];
	for (const secret of secrets) {
		const result = recall.queryRecall(snapshot, { op: "search", query: secret, caseSensitive: true });
		assert.equal(result.ok, true, secret);
		assert.equal(result.hits.length, 0, secret);
		assert.ok(!allResultJson(result).includes(secret), `secret leaked in result for ${secret}`);
	}

	assert.equal(
		recall.queryRecall(snapshot, { op: "search", query: "visible answer", caseSensitive: true }).hits.length,
		1,
	);
	assert.equal(
		recall.queryRecall(snapshot, { op: "search", query: "/visible/path.txt", caseSensitive: true }).hits.length,
		1,
	);
	assert.equal(
		recall.queryRecall(snapshot, { op: "search", query: "Tool visible result", caseSensitive: true }).hits.length,
		1,
	);

	const a1 = recall.queryRecall(snapshot, { op: "read", entryId: "a1" });
	assert.equal(a1.ok, true);
	assert.match(a1.entry.text, /visible answer/);
	assert.match(a1.entry.text, /\/visible\/path\.txt/);
	for (const secret of secrets) assert.ok(!allResultJson(a1).includes(secret), `secret leaked in read for ${secret}`);
	assert.ok(!a1.entry.text.includes("apiKey") && !a1.entry.text.includes("token"));
	assert.ok(!a1.entry.text.includes("THINKING_SECRET"));

	const tr1 = recall.queryRecall(snapshot, { op: "read", entryId: "tr1" });
	assert.equal(tr1.ok, true);
	assert.match(tr1.entry.text, /Tool visible result/);
	assert.ok(!allResultJson(tr1).includes("BASE64_IMAGE_SECRET"));

	for (const hiddenId of ["sys1", "cm1", "a2", "selfA", "selfT", "uImg", "comp1", "custom1"]) {
		const result = recall.queryRecall(snapshot, { op: "read", entryId: hiddenId });
		assert.equal(result.ok, false, hiddenId);
		assert.equal(result.error.code, "ENTRY_NOT_AVAILABLE", hiddenId);
	}
	assert.ok(snapshot.filtered.selfReference >= 2);
	assert.ok(snapshot.filtered.derived >= 2);
	assert.ok(snapshot.filtered.hidden >= 2);
});

test("hidden/redacted/encrypted/visible:false text and toolCall blocks are never indexed or returned", () => {
	const branch = [
		makeEntry("message", "u1", null, {
			message: {
				role: "user",
				content: [
					{ type: "text", text: "VISIBLE_USER_MARKER safe" },
					{ type: "text", text: "HIDDEN_USER_MARKER secret", hidden: true },
					{ type: "text", text: "REDACTED_USER_MARKER secret", redacted: true },
					{ type: "text", text: "ENCRYPTED_USER_MARKER secret", encrypted: true },
					{ type: "text", text: "INVISIBLE_USER_MARKER secret", visible: false },
				],
				timestamp: 1,
			},
		}),
		makeEntry("message", "a1", "u1", {
			message: assistantMessage([
				{ type: "text", text: "VISIBLE_ASSISTANT_MARKER safe" },
				{ type: "text", text: "HIDDEN_ASSISTANT_MARKER secret", hidden: true },
				{ type: "text", text: "REDACTED_ASSISTANT_MARKER secret", redacted: true },
				{ type: "text", text: "ENCRYPTED_ASSISTANT_MARKER secret", encrypted: true },
				{ type: "text", text: "INVISIBLE_ASSISTANT_MARKER secret", visible: false },
				{ type: "toolCall", id: "visible_call", name: "read", arguments: { path: "/visible/path.txt" } },
				{
					type: "toolCall",
					id: "hidden_call",
					name: "read",
					arguments: { path: "/HIDDEN_CALL_MARKER" },
					hidden: true,
				},
				{
					type: "toolCall",
					id: "redacted_call",
					name: "read",
					arguments: { path: "/REDACTED_CALL_MARKER" },
					redacted: true,
				},
				{
					type: "toolCall",
					id: "encrypted_call",
					name: "read",
					arguments: { path: "/ENCRYPTED_CALL_MARKER" },
					encrypted: true,
				},
				{
					type: "toolCall",
					id: "invisible_call",
					name: "read",
					arguments: { path: "/INVISIBLE_CALL_MARKER" },
					visible: false,
				},
			]),
		}),
		makeEntry("message", "t1", "a1", {
			message: toolResultMessage("visible_call", "read", "VISIBLE_TOOL_MARKER safe"),
		}),
		makeEntry("message", "t2", "t1", {
			message: {
				role: "toolResult",
				toolCallId: "hidden_call",
				toolName: "read",
				isError: false,
				timestamp: 4,
				content: [
					{ type: "text", text: "HIDDEN_TOOL_MARKER secret", hidden: true },
					{ type: "text", text: "REDACTED_TOOL_MARKER secret", redacted: true },
					{ type: "text", text: "ENCRYPTED_TOOL_MARKER secret", encrypted: true },
					{ type: "text", text: "INVISIBLE_TOOL_MARKER secret", visible: false },
					{ type: "text", text: "VISIBLE_TOOL_MARKER_TWO safe" },
				],
			},
		}),
	];
	const snapshot = snapshotOf(branch);
	const visible = [
		"VISIBLE_USER_MARKER",
		"VISIBLE_ASSISTANT_MARKER",
		"/visible/path.txt",
		"VISIBLE_TOOL_MARKER",
		"VISIBLE_TOOL_MARKER_TWO",
	];
	for (const marker of visible) {
		const found = recall.queryRecall(snapshot, { op: "search", query: marker, caseSensitive: true });
		assert.ok(found.hits.length >= 1, `visible marker should be searchable: ${marker}`);
	}
	const secrets = [
		"HIDDEN_USER_MARKER",
		"REDACTED_USER_MARKER",
		"ENCRYPTED_USER_MARKER",
		"INVISIBLE_USER_MARKER",
		"HIDDEN_ASSISTANT_MARKER",
		"REDACTED_ASSISTANT_MARKER",
		"ENCRYPTED_ASSISTANT_MARKER",
		"INVISIBLE_ASSISTANT_MARKER",
		"HIDDEN_CALL_MARKER",
		"REDACTED_CALL_MARKER",
		"ENCRYPTED_CALL_MARKER",
		"INVISIBLE_CALL_MARKER",
		"HIDDEN_TOOL_MARKER",
		"REDACTED_TOOL_MARKER",
		"ENCRYPTED_TOOL_MARKER",
		"INVISIBLE_TOOL_MARKER",
	];
	for (const marker of secrets) {
		const found = recall.queryRecall(snapshot, { op: "search", query: marker, caseSensitive: true });
		assert.equal(found.hits.length, 0, `hidden marker leaked in search: ${marker}`);
	}
	for (const id of ["u1", "a1", "t2"]) {
		const read = recall.queryRecall(snapshot, { op: "read", entryId: id });
		assert.equal(read.ok, true, id);
		for (const marker of secrets) {
			assert.equal(allResultJson(read).includes(marker), false, `hidden marker leaked in read ${id}: ${marker}`);
		}
	}
});

test("branch/session scope: sibling, detached, other-branch entries rejected; forbidden parameters rejected", async () => {
	const { sm, ids } = await buildSyntheticBranch([
		{ kind: "message", name: "u1", message: userMessage("root question") },
		{ kind: "message", name: "a1", message: assistantMessage([{ type: "text", text: "branch A answer" }]) },
		{ kind: "message", name: "u2", message: userMessage("branch A followup") },
	]);
	const branchA = sm.getBranch();
	const snapshotA = snapshotOf(branchA, { sessionId: "session-A", generation: 1 });

	sm.branch(ids.u1);
	const ub = sm.appendMessage(userMessage("branch B question"));
	const ab = sm.appendMessage(assistantMessage([{ type: "text", text: "branch B answer" }]));
	sm.branch(ub);
	const ub2 = sm.appendMessage(userMessage("branch C latest (detached sibling ab)"));
	const branchC = sm.getBranch();
	assert.ok(branchC.some((entry) => entry.id === ub2));
	assert.ok(!branchC.some((entry) => entry.id === ab), "ab must be a detached descendant of ub");
	const snapshotC = snapshotOf(branchC, { sessionId: "session-A", generation: 2 });

	for (const [snapshot, entryId] of [
		[snapshotA, ub],
		[snapshotA, ub2],
		[snapshotC, ids.a1],
		[snapshotC, ids.u2],
		[snapshotC, ab],
	]) {
		const result = recall.queryRecall(snapshot, { op: "read", entryId });
		assert.equal(result.ok, false, entryId);
		assert.equal(result.error.code, "ENTRY_NOT_AVAILABLE", entryId);
	}

	// Other session id with identical branch entries: old cursor is still bound to session-A.
	const snapshotOther = snapshotOf(branchA, { sessionId: "session-B", generation: 1 });
	const cursorResult = recall.queryRecall(snapshotA, { op: "read", entryId: ids.u1, limit: 4 });
	assert.equal(cursorResult.truncated, true);
	const cursor = cursorResult.nextCursor;
	assert.equal(typeof cursor, "string");
	const otherCursor = recall.queryRecall(snapshotOther, { op: "read", cursor });
	assert.equal(otherCursor.ok, false);
	assert.equal(otherCursor.error.code, "CURSOR_INVALID");

	// Branch C has a different branchId from branch A even in the same session.
	const branchCcursor = recall.queryRecall(snapshotC, { op: "read", cursor });
	assert.equal(branchCcursor.ok, false);
	assert.equal(branchCcursor.error.code, "CURSOR_INVALID");

	for (const [request, code] of [
		[{ op: "search", query: "x", sessionId: "other-session" }, "FORBIDDEN_PARAMETER"],
		[{ op: "read", entryId: ids.u1, path: "/etc/passwd" }, "FORBIDDEN_PARAMETER"],
		[{ op: "search", query: "x", branch: "other" }, "FORBIDDEN_PARAMETER"],
		[{ op: "search", query: "x", foo: 1 }, "INVALID_ARGUMENT"],
		[{ op: "read" }, "INVALID_ARGUMENT"],
		[{ op: "read", entryId: ids.u1, callId: "x" }, "INVALID_ARGUMENT"],
		[{ op: "nope" }, "INVALID_ARGUMENT"],
	]) {
		const result = recall.queryRecall(snapshotA, request);
		assert.equal(result.ok, false, JSON.stringify(request));
		assert.equal(result.error.code, code, JSON.stringify(request));
	}
});

test("pagination, truncation, nextCursor, coverage, Unicode, byte caps, and cursor binding", () => {
	const longText = `needle-1 ${"甲".repeat(100)} needle-2 ${"乙".repeat(60)} needle-3`;
	const branch = [
		makeEntry("message", "e1", null, { message: userMessage(longText) }),
		makeEntry("message", "e2", "e1", { message: assistantMessage([{ type: "text", text: "another needle here" }]) }),
	];
	const snapshot = snapshotOf(branch, { limits: { maxHits: 2, maxReturnBytes: 4096, maxSnippetChars: 40 } });

	let cursor: any;
	const collected = [];
	let pages = 0;
	let last: any;
	do {
		const result = recall.queryRecall(snapshot, {
			op: "search",
			query: "needle",
			caseSensitive: true,
			...(cursor ? { cursor } : {}),
		});
		assert.equal(result.ok, true);
		for (const key of ["truncated", "nextCursor", "coverage", "error"]) {
			assert.ok(Object.hasOwn(result, key), key);
		}
		collected.push(...result.hits);
		cursor = result.nextCursor;
		last = result;
		pages += 1;
		assert.ok(pages < 10, "pagination must terminate");
	} while (cursor);
	assert.equal(collected.length, 4);
	assert.equal(new Set(collected.map((hit) => `${hit.entryId}:${hit.matchOffset}`)).size, 4);
	assert.equal(last.truncated, false);
	assert.equal(last.nextCursor, null);
	assert.equal(last.coverage.complete, true);

	// Scan-byte limit: incremental pages must still find the hit and terminate.
	const scanSnapshot = snapshotOf(branch, {
		limits: { maxScanBytes: 40, maxHits: 20, maxReturnBytes: 4096, timeoutMs: 5000 },
	});
	let scanCursor: any;
	let found = 0;
	let scanPages = 0;
	do {
		const result = recall.queryRecall(scanSnapshot, {
			op: "search",
			query: "needle-3",
			caseSensitive: true,
			...(scanCursor ? { cursor: scanCursor } : {}),
		});
		assert.equal(result.ok, true);
		found += result.hits.length;
		scanCursor = result.nextCursor;
		scanPages += 1;
		assert.ok(scanPages < 30, "scan pagination must terminate");
	} while (scanCursor);
	assert.equal(found, 1);

	// Read pagination in Unicode code points (no split surrogate pairs).
	const unicodeBranch = [
		makeEntry("message", "u1", null, { message: userMessage("a😀b你") }),
		makeEntry("message", "u2", "u1", { message: userMessage("x".repeat(800)) }),
	];
	const unicodeSnapshot = snapshotOf(unicodeBranch, {
		limits: { maxReadChars: 2, defaultReadChars: 2, maxReturnBytes: 4096 },
	});
	const p1 = recall.queryRecall(unicodeSnapshot, { op: "read", entryId: "u1" });
	assert.equal(p1.entry.text, "a😀");
	assert.equal(p1.entry.totalChars, 4);
	assert.equal(p1.truncated, true);
	assert.equal(typeof p1.nextCursor, "string");
	const p2 = recall.queryRecall(unicodeSnapshot, { op: "read", cursor: p1.nextCursor });
	assert.equal(p2.entry.text, "b你");
	assert.equal(p2.truncated, false);
	assert.equal(p2.nextCursor, null);
	assert.equal(p2.entry.text, "b你");
	assert.equal(p1.entry.text + p2.entry.text, "a😀b你");
	const outOfRange = recall.queryRecall(unicodeSnapshot, { op: "read", entryId: "u1", offset: 99 });
	assert.equal(outOfRange.ok, true);
	assert.equal(outOfRange.entry.text, "");
	assert.equal(outOfRange.truncated, false);

	// Byte cap on read result: serialized result must fit maxReturnBytes.
	const byteSnapshot = snapshotOf(unicodeBranch, {
		limits: { maxReadChars: 1000, defaultReadChars: 1000, maxReturnBytes: 1600 },
	});
	const capped = recall.queryRecall(byteSnapshot, { op: "read", entryId: "u2" });
	assert.equal(capped.ok, true);
	assert.ok(Buffer.byteLength(JSON.stringify(capped), "utf8") <= 1600);
	assert.equal(capped.truncated, true);
	assert.equal(typeof capped.nextCursor, "string");

	// Invalid/tampered/mismatched cursors are explicit errors.
	assert.equal(recall.queryRecall(snapshot, { op: "read", cursor: "not-a-cursor" }).error.code, "CURSOR_INVALID");
	assert.equal(
		recall.queryRecall(snapshot, { op: "search", query: "needle", cursor: "not-a-cursor" }).error.code,
		"CURSOR_INVALID",
	);
	const searchP1 = recall.queryRecall(snapshot, { op: "search", query: "needle", caseSensitive: true });
	assert.equal(recall.queryRecall(snapshot, { op: "read", cursor: searchP1.nextCursor }).error.code, "CURSOR_INVALID");
	assert.equal(
		recall.queryRecall(snapshot, { op: "search", query: "different", cursor: searchP1.nextCursor }).error.code,
		"CURSOR_INVALID",
	);

	// Timeout/abort must be explicit, never an empty success.
	let now = 0;
	const timeoutSnapshot = snapshotOf(branch, { limits: { timeoutMs: 50, maxHits: 20 } });
	const timeout = recall.queryRecall(
		timeoutSnapshot,
		{ op: "search", query: "needle" },
		{
			clock: () => {
				now += 100;
				return now;
			},
		},
	);
	assert.equal(timeout.ok, false);
	assert.equal(timeout.error.code, "TIMEOUT");
	assert.equal(timeout.truncated, true);
	const aborted = recall.queryRecall(snapshot, { op: "search", query: "needle" }, { signal: AbortSignal.abort() });
	assert.equal(aborted.ok, false);
	assert.equal(aborted.error.code, "ABORTED");
});

test("callId/seq auxiliary queries return multiple candidates on ambiguity; entryId is primary", () => {
	const branch = [
		makeEntry("message", "u0", null, { message: userMessage("ask") }),
		makeEntry("message", "a1", "u0", {
			message: assistantMessage([
				{ type: "text", text: "calling read" },
				{ type: "toolCall", id: "call_dup", name: "read", arguments: { path: "/a" } },
			]),
		}),
		makeEntry("message", "t1", "a1", { message: toolResultMessage("call_dup", "read", "RESULT_A") }),
	];
	const snapshot = snapshotOf(branch);
	const byCall = recall.queryRecall(snapshot, { op: "read", callId: "call_dup" });
	assert.equal(byCall.ok, true);
	assert.equal(byCall.ambiguous, true);
	assert.equal(byCall.candidates.length, 2);
	assert.deepEqual(
		byCall.candidates.map((c) => c.entryId),
		["a1", "t1"],
	);
	assert.equal(byCall.entry, null);
	assert.deepEqual(byCall.coverage.filtered, snapshot.filtered);

	const bySeq = recall.queryRecall(snapshot, { op: "read", seq: 1 });
	assert.equal(bySeq.ok, true);
	assert.equal(bySeq.ambiguous, true);
	assert.deepEqual(
		bySeq.candidates.map((c) => c.entryId),
		["a1", "t1"],
	);

	const uniqueSeq = recall.queryRecall(snapshot, { op: "read", seq: 0 });
	assert.equal(uniqueSeq.ok, true);
	assert.equal(uniqueSeq.ambiguous, false);
	assert.equal(uniqueSeq.entry.entryId, "u0");

	const uniqueEntry = recall.queryRecall(snapshot, { op: "read", entryId: "a1" });
	assert.equal(uniqueEntry.ok, true);
	assert.equal(uniqueEntry.entry.entryId, "a1");
	assert.match(uniqueEntry.entry.text, /calling read/);

	const missingCall = recall.queryRecall(snapshot, { op: "read", callId: "missing" });
	assert.equal(missingCall.ok, false);
	assert.equal(missingCall.error.code, "ENTRY_NOT_AVAILABLE");
	const missingSeq = recall.queryRecall(snapshot, { op: "read", seq: 999 });
	assert.equal(missingSeq.ok, false);
	assert.equal(missingSeq.error.code, "ENTRY_NOT_AVAILABLE");
});

test("quota, generation tracking, runtime no-write/no-replay/no-approval, and cursor stability across recall-owned entries", async () => {
	const { BranchGenerationTracker, RecallQuota } = recall;
	const quota = new RecallQuota(2);
	assert.equal(quota.consume(), true);
	assert.equal(quota.consume(), true);
	assert.equal(quota.consume(), false);
	quota.resetTurn();
	assert.equal(quota.consume(), true);
	const tracker = new BranchGenerationTracker();
	assert.equal(tracker.observe("s", "a"), 1);
	assert.equal(tracker.observe("s", "a"), 1);
	assert.equal(tracker.observe("s", "b"), 2);
	assert.equal(tracker.bump(), 3);
	tracker.reset();
	assert.equal(tracker.observe("s", "b"), 5);

	const branch = [
		makeEntry("message", "u1", null, { message: userMessage("cursor token abcdef") }),
		makeEntry("message", "a1", "u1", { message: assistantMessage([{ type: "text", text: "answer" }]) }),
	];
	let sessionId = "runtime-session";
	let leafId = "a1";
	const sessionManager = {
		getBranch: () => branch,
		getSessionId: () => sessionId,
		getLeafId: () => leafId,
	};
	const ctx = { sessionManager, getContextUsage: () => undefined };

	const { RecallRuntime, compactToolDetails } = await loadTs("src/service.ts");
	const runtime = new RecallRuntime({ limits: { maxCallsPerTurn: 100 } });
	const read1 = runtime.execute({ op: "read", entryId: "u1", limit: 5 }, ctx, undefined);
	assert.equal(read1.ok, true);
	assert.equal(read1.truncated, true);
	const cursor = read1.nextCursor;
	assert.equal(typeof cursor, "string");
	assert.equal(compactToolDetails(read1).ok, true);

	// Recall-owned entries appended by Pi after tool calls must not invalidate the snapshot.
	branch.push(
		makeEntry("message", "selfA", "a1", {
			message: assistantMessage([
				{ type: "thinking", thinking: "internal reasoning before recall" },
				{ type: "text", text: "Reading the next page." },
				{ type: "toolCall", id: "recall-x", name: "session_recall", arguments: { op: "read", cursor } },
			]),
		}),
	);
	branch.push(
		makeEntry("message", "selfT", "selfA", {
			message: toolResultMessage("recall-x", "session_recall", "RECALL_OUTPUT_EXCLUDED"),
		}),
	);
	const read2 = runtime.execute({ op: "read", cursor }, ctx, undefined);
	assert.equal(read2.ok, true, JSON.stringify(read2));
	assert.equal(read2.entry.text, "r token abcdef");

	// Ordinary branch growth invalidates old cursors (snapshot binding).
	branch.push(makeEntry("message", "u2", "selfT", { message: userMessage("new ordinary content") }));
	const stale = runtime.execute({ op: "read", cursor }, ctx, undefined);
	assert.equal(stale.ok, false);
	assert.equal(stale.error.code, "CURSOR_INVALID");

	// Session tree switch bumps generation too.
	const readForTree = runtime.execute({ op: "read", entryId: "u1", limit: 5 }, ctx, undefined);
	runtime.sessionTree();
	const afterTree = runtime.execute({ op: "read", cursor: readForTree.nextCursor }, ctx, undefined);
	assert.equal(afterTree.ok, false);
	assert.equal(afterTree.error.code, "CURSOR_INVALID");

	// Per-turn quota through the runtime (reset on turn_start).
	const quotaRuntime = new RecallRuntime({ limits: { maxCallsPerTurn: 1 } });
	const q1 = quotaRuntime.execute({ op: "search", query: "cursor" }, ctx, undefined);
	assert.equal(q1.ok, true);
	const q2 = quotaRuntime.execute({ op: "search", query: "cursor" }, ctx, undefined);
	assert.equal(q2.ok, false);
	assert.equal(q2.error.code, "QUOTA_EXCEEDED");
	assert.equal(compactToolDetails(q2).errorCode, "QUOTA_EXCEEDED");
	quotaRuntime.turnStart();
	assert.equal(quotaRuntime.execute({ op: "search", query: "cursor" }, ctx, undefined).ok, true);

	// Missing Pi API fails closed explicitly.
	const unavailable = runtime.execute({ op: "search", query: "x" }, { sessionManager: {} }, undefined);
	assert.equal(unavailable.ok, false);
	assert.equal(unavailable.error.code, "API_UNAVAILABLE");
	assert.equal(unavailable.coverage.unavailable, true);

	// session change invalidates cursor via generation tracking.
	sessionId = "other-session";
	leafId = "a1";
	const afterSession = runtime.execute({ op: "search", query: "cursor" }, ctx, undefined);
	assert.equal(afterSession.ok, true);
	runtime.sessionStart();
	assert.equal(runtime.execute({ op: "search", query: "cursor" }, ctx, undefined).ok, true);
});

test("permission trusted allowlist contains exact session_recall only", async () => {
	const trusted = await loadPermissionTs("src/trusted-tools.ts");
	assert.equal(trusted.isTrustedPassThroughTool("session_recall"), true);
	for (const name of [
		"session_recall2",
		"Session_Recall",
		"mcp__session_recall",
		"session_recall__x",
		"session_recall ",
		" recall",
		"session_recall/extra",
	]) {
		assert.equal(trusted.isTrustedPassThroughTool(name), false, name);
	}
	assert.equal(trusted.TRUSTED_PASS_THROUGH_TOOLS.has("session_recall"), true);
});

test("search maxHits pagination preserves overlapping matches", () => {
	const branch = [makeEntry("message", "u1", null, { message: userMessage("aaaa") })];
	const snapshot = snapshotOf(branch, { limits: { maxHits: 1, maxSnippetChars: 40, maxReturnBytes: 4096 } });
	const seen = [];
	let cursor: any;
	for (let i = 0; i < 6; i += 1) {
		const res = recall.queryRecall(
			snapshot,
			cursor ? { op: "search", cursor } : { op: "search", query: "aa", caseSensitive: true },
		);
		assert.equal(res.ok, true, JSON.stringify(res));
		for (const hit of res.hits) seen.push(hit.matchOffset);
		if (!res.nextCursor) {
			cursor = undefined;
			break;
		}
		cursor = res.nextCursor;
	}
	assert.deepEqual(seen, [0, 1, 2], "all overlapping matches must be returned without gaps");
});
