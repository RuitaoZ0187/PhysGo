// Synthetic in-memory tests for the migrated context-view capture low-level
// modules. No real home, filesystem, network, model, or extension runtime is used.

import assert from "node:assert/strict";
import { test } from "node:test";

import type { Tool } from "@earendil-works/pi-ai";

import { attributeMessage } from "../src/context-view/capture/attribution.ts";
import {
	alignSequences,
	type ConversationEdit,
	canonicalJson,
	diffConversation,
	diffSystemState,
	messageKey,
	sameDeclaration,
	sameMessage,
	trimMatchedEnds,
} from "../src/context-view/capture/diff.ts";
import {
	compareMessageUnits,
	diffLines,
	type MessageComparisonOptions,
	type MessageUnit,
	normalizeText,
	UnitCollector,
} from "../src/context-view/capture/messages.ts";
import {
	CLAUDE_CODE_IDENTITY,
	copyPayload,
	DEFERRED_PLACEHOLDER_NAME,
	hasWarmOutputLimit,
	PAYLOAD_SHAPE_CHECKS,
	parsePayloadMessages,
	parsePayloadTools,
	RESPONSES_TOOL_REMOVAL_NOTICE,
	SUPPORTED_APIS,
} from "../src/context-view/capture/payload.ts";
import { redactMessage } from "../src/context-view/capture/redact.ts";
import { compareToolDeclarations } from "../src/context-view/capture/tools.ts";
import { NO_PAYLOAD_REASON, RequestTracker } from "../src/context-view/capture/tracker.ts";
import type { RequestMessage } from "../src/context-view/model-identity.ts";

function msg(value: Record<string, unknown>): RequestMessage {
	return value as unknown as RequestMessage;
}

function user(content: unknown): RequestMessage {
	return msg({ role: "user", content, timestamp: 1 });
}

function assistant(content: unknown): RequestMessage {
	return msg({
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude",
		usage: {},
		stopReason: "stop",
		timestamp: 2,
	});
}

function system(content: unknown, sections?: Record<string, string | null>, toolsAdded?: Tool[]): RequestMessage {
	return msg({
		role: "system",
		content,
		...(sections === undefined ? {} : { sections }),
		...(toolsAdded === undefined ? {} : { toolsAdded }),
		timestamp: 3,
	});
}

function baselineMessage(entryId: string, message: RequestMessage): { entryId: string; message: RequestMessage } {
	return { entryId, message };
}

function declaration(name: string, description?: string): { name: string; description?: string } {
	return description === undefined ? { name } : { name, description };
}

function tool(name: string, description: string, parameters: Record<string, unknown> = { type: "object" }): Tool {
	return { name, description, parameters };
}

const defaultOptions: MessageComparisonOptions = { ignoreNameCase: false };

// ============================================================================
// attribution
// ============================================================================

test("attributeMessage reads customType and provenance from custom messages only", () => {
	assert.deepEqual(attributeMessage(user("hi")), {});
	assert.deepEqual(attributeMessage(assistant([{ type: "text", text: "hi" }])), {});

	const customWithoutRecipe = msg({
		role: "custom",
		customType: "note",
		content: "body",
		display: true,
		timestamp: 1,
	});
	assert.deepEqual(attributeMessage(customWithoutRecipe), { customType: "note" });

	const withBoth = msg({
		role: "custom",
		customType: "note",
		content: "body",
		display: true,
		timestamp: 1,
		details: { source: "extension-a", reason: "injected reminder" },
	});
	assert.deepEqual(attributeMessage(withBoth), {
		customType: "note",
		provenance: { source: "extension-a", reason: "injected reminder" },
	});

	const sourceOnly = msg({
		role: "custom",
		customType: "note",
		content: "body",
		display: true,
		timestamp: 1,
		details: { source: "extension-b", reason: 7 },
	});
	assert.deepEqual(attributeMessage(sourceOnly), {
		customType: "note",
		provenance: { source: "extension-b" },
	});
});

test("attributeMessage ignores malformed or empty provenance", () => {
	const cases: unknown[] = [
		undefined,
		null,
		"extension-a",
		42,
		{},
		{ source: "" },
		{ source: 5, reason: "why" },
		{ reason: "why" },
	];
	for (const details of cases) {
		const message = msg({
			role: "custom",
			customType: "note",
			content: "body",
			display: true,
			timestamp: 1,
			details,
		});
		assert.deepEqual(attributeMessage(message), { customType: "note" }, `details=${JSON.stringify(details)}`);
	}
});

// ============================================================================
// redact
// ============================================================================

test("redactMessage strips text, thinking, and tool-call signatures and keeps other fields", () => {
	const input = assistant([
		{ type: "text", text: "visible answer", textSignature: "text-sig" },
		{ type: "thinking", thinking: "internal", thinkingSignature: "abcd" },
		{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.txt" }, thoughtSignature: "xyz" },
	]);
	const redacted = redactMessage(input);

	assert.equal(redacted.role, "assistant");
	assert.equal(redacted.timestamp, 2);
	assert.equal(redacted.provider, "anthropic");
	const content = (redacted as unknown as { content: Record<string, unknown>[] }).content;
	assert.equal(content.length, 3);
	assert.deepEqual(content[0], { type: "text", text: "visible answer" });
	assert.equal(Object.hasOwn(content[0], "textSignature"), false);
	assert.deepEqual(content[1], { type: "thinking", thinking: "internal", thinkingSignature: "****" });
	assert.deepEqual(content[2], {
		type: "toolCall",
		id: "call-1",
		name: "read",
		arguments: { path: "a.txt" },
		thoughtSignature: "***",
	});
	// The original message is not mutated.
	const original = (input as unknown as { content: Record<string, unknown>[] }).content;
	assert.equal(original[0].textSignature, "text-sig");
	assert.equal(original[1].thinkingSignature, "abcd");
	assert.equal(original[2].thoughtSignature, "xyz");
});

test("redactMessage masks non-string signatures as empty strings", () => {
	const input = assistant([
		{ type: "thinking", thinking: "internal", thinkingSignature: 123 },
		{ type: "toolCall", id: "call-1", name: "read", arguments: {}, thoughtSignature: null },
	]);
	const redacted = redactMessage(input) as unknown as { content: Record<string, unknown>[] };
	assert.equal(redacted.content[0].thinkingSignature, "");
	assert.equal(redacted.content[1].thoughtSignature, "");
});

test("redactMessage replaces image data with a size marker for user, custom, and toolResult", () => {
	const imageBlock = { type: "image", data: "AAAA", mimeType: "image/png" };
	const message = user([imageBlock, { type: "text", text: "describe" }]);
	const redacted = redactMessage(message) as unknown as {
		role: string;
		content: Record<string, unknown>[];
		timestamp: number;
	};
	assert.equal(redacted.role, "user");
	assert.equal(redacted.timestamp, 1);
	assert.deepEqual(redacted.content[0], { type: "image", data: "<4B omitted>", mimeType: "image/png" });
	assert.deepEqual(redacted.content[1], { type: "text", text: "describe" });
	// Base64 data must not be mutated on the retained original.
	assert.equal(imageBlock.data, "AAAA");

	const large = user([{ type: "image", data: "x".repeat(2048), mimeType: "image/jpeg" }]);
	const redactedLarge = redactMessage(large) as unknown as { content: Record<string, unknown>[] };
	assert.equal(redactedLarge.content[0].data, "<2.0KB omitted>");

	const custom = msg({
		role: "custom",
		customType: "shot",
		content: [{ type: "image", data: "BBBBBBBB", mimeType: "image/png" }],
		display: true,
		timestamp: 4,
		details: { source: "eyes" },
	});
	const redactedCustom = redactMessage(custom) as unknown as {
		role: string;
		customType: string;
		content: Record<string, unknown>[];
		details: unknown;
	};
	assert.equal(redactedCustom.role, "custom");
	assert.equal(redactedCustom.customType, "shot");
	assert.deepEqual(redactedCustom.details, { source: "eyes" });
	assert.equal(redactedCustom.content[0].data, "<8B omitted>");

	const toolResult = msg({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "read",
		content: [{ type: "image", data: "data", mimeType: "image/png" }],
		isError: false,
		timestamp: 5,
	});
	const redactedResult = redactMessage(toolResult) as unknown as {
		role: string;
		toolCallId: string;
		toolName: string;
		isError: boolean;
		content: Record<string, unknown>[];
	};
	assert.equal(redactedResult.role, "toolResult");
	assert.equal(redactedResult.toolCallId, "call-1");
	assert.equal(redactedResult.toolName, "read");
	assert.equal(redactedResult.isError, false);
	assert.equal(redactedResult.content[0].data, "<4B omitted>");
});

test("redactMessage leaves string content, non-image blocks, and toolResult content untouched", () => {
	const stringUser = user("plain text");
	assert.equal(redactMessage(stringUser), stringUser);

	const textToolResult = msg({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "read",
		content: [{ type: "text", text: "file contents" }],
		isError: false,
		timestamp: 5,
	});
	const redacted = redactMessage(textToolResult) as unknown as { content: unknown[] };
	assert.deepEqual(redacted.content, [{ type: "text", text: "file contents" }]);

	const imageWithoutData = user([{ type: "image", mimeType: "image/png" }]);
	const redactedNoData = redactMessage(imageWithoutData) as unknown as { content: unknown[] };
	assert.deepEqual(redactedNoData.content, [{ type: "image", mimeType: "image/png" }]);
});

// ============================================================================
// messages
// ============================================================================

test("normalizeText strips whitespace and lone surrogates but keeps paired surrogates", () => {
	assert.equal(normalizeText("  a b\n\tc\r "), "abc");
	assert.equal(normalizeText("a\uD800b"), "ab");
	assert.equal(normalizeText("a\uDC00b"), "ab");
	assert.equal(normalizeText("a\uD83D\uDE00b"), "a\uD83D\uDE00b");
});

test("diffLines reports removed lines then added lines and ignores whitespace-only lines", () => {
	assert.deepEqual(diffLines("a\nb\n  \nc", "a\nB\nc\nd"), [
		{ type: "removed", text: "b" },
		{ type: "added", text: "B" },
		{ type: "added", text: "d" },
	]);
	assert.deepEqual(diffLines("alpha beta\nkeep", "alphabeta\nkeep"), []);
	assert.deepEqual(diffLines("same\nlines", "same\nlines"), []);
	assert.deepEqual(diffLines("only before", ""), [{ type: "removed", text: "only before" }]);
	assert.deepEqual(diffLines("", "only after"), [{ type: "added", text: "only after" }]);
});

test("UnitCollector merges open same-part text and splits at boundaries, parts, and tools", () => {
	const collector = new UnitCollector();
	collector.text("system", "one");
	collector.text("system", "two");
	collector.text("user", "question");
	collector.boundary();
	collector.text("user", "next message");
	collector.toolCall("read", "{}");
	collector.text("assistant", "after tool");
	collector.toolResult("result");
	collector.text("assistant", "after result");

	assert.deepEqual(collector.result(), [
		{ part: "system", text: "one\ntwo" },
		{ part: "user", text: "question" },
		{ part: "user", text: "next message" },
		{ part: "tool-call", name: "read", text: "{}" },
		{ part: "assistant", text: "after tool" },
		{ part: "tool-result", text: "result" },
		{ part: "assistant", text: "after result" },
	]);
});

test("compareMessageUnits reports added, deleted, and modified units with lines", () => {
	const units = {
		system: (text: string): MessageUnit => ({ part: "system", text }),
		user: (text: string): MessageUnit => ({ part: "user", text }),
		assistant: (text: string): MessageUnit => ({ part: "assistant", text }),
		toolCall: (name: string, text: string): MessageUnit => ({ part: "tool-call", name, text }),
		toolResult: (text: string): MessageUnit => ({ part: "tool-result", text }),
	};

	assert.deepEqual(compareMessageUnits([units.user("keep\nold")], [units.user("keep\nnew")], defaultOptions), [
		{
			type: "payload-change",
			change: "modified",
			part: "user",
			lines: [
				{ type: "removed", text: "old" },
				{ type: "added", text: "new" },
			],
		},
	]);

	assert.deepEqual(compareMessageUnits([], [units.toolCall("read", '{"a":1}')], defaultOptions), [
		{
			type: "payload-change",
			change: "added",
			part: "tool-call",
			lines: [{ type: "added", text: 'read {"a":1}' }],
		},
	]);

	assert.deepEqual(compareMessageUnits([units.assistant("gone")], [], defaultOptions), [
		{
			type: "payload-change",
			change: "deleted",
			part: "assistant",
			lines: [{ type: "removed", text: "gone" }],
		},
	]);

	assert.deepEqual(compareMessageUnits([units.toolResult("before")], [units.toolResult("after")], defaultOptions), [
		{
			type: "payload-change",
			change: "modified",
			part: "tool-result",
			lines: [
				{ type: "removed", text: "before" },
				{ type: "added", text: "after" },
			],
		},
	]);
});

test("compareMessageUnits ignores whitespace-only omitted parts and matches whitespace-insensitive keys", () => {
	const units = {
		system: (text: string): MessageUnit => ({ part: "system", text }),
		user: (text: string): MessageUnit => ({ part: "user", text }),
		assistant: (text: string): MessageUnit => ({ part: "assistant", text }),
		toolCall: (name: string, text: string): MessageUnit => ({ part: "tool-call", name, text }),
	};

	assert.deepEqual(compareMessageUnits([units.system(" \n\t ")], [], defaultOptions), []);
	assert.deepEqual(compareMessageUnits([units.user("hello   world")], [units.user("helloworld")], defaultOptions), []);

	// White-space-only user text is omitted by Pi and therefore not reported as a deletion.
	assert.deepEqual(compareMessageUnits([units.user("   ")], [], defaultOptions), []);

	// Tool calls always count, even with empty text.
	assert.deepEqual(compareMessageUnits([units.toolCall("read", "")], [], defaultOptions), [
		{
			type: "payload-change",
			change: "deleted",
			part: "tool-call",
			lines: [{ type: "removed", text: "read " }],
		},
	]);

	// Tool names match case-insensitively only when requested.
	const expected = [units.toolCall("read", "{}")];
	const sent = [units.toolCall("READ", "{}")];
	assert.deepEqual(compareMessageUnits(expected, sent, { ignoreNameCase: true }), []);
	assert.deepEqual(compareMessageUnits(expected, sent, { ignoreNameCase: false }), [
		{
			type: "payload-change",
			change: "modified",
			part: "tool-call",
			lines: [
				{ type: "removed", text: "read {}" },
				{ type: "added", text: "READ {}" },
			],
		},
	]);
});

// ============================================================================
// diff
// ============================================================================

test("canonicalJson sorts object keys at every level and mirrors JSON special values", () => {
	assert.equal(
		canonicalJson({ b: 1, a: { z: 2, y: [3, { d: 4, c: 5 }] } }),
		'{"a":{"y":[3,{"c":5,"d":4}],"z":2},"b":1}',
	);
	assert.equal(canonicalJson(undefined), "");
	assert.equal(canonicalJson({ a: undefined, b: 1 }), '{"b":1}');
	assert.equal(canonicalJson([undefined, Number.NaN]), "[null,null]");
	assert.equal(canonicalJson(Number.NaN), "null");
	assert.equal(canonicalJson({ x: Number.POSITIVE_INFINITY }), '{"x":null}');
	assert.equal(canonicalJson("text"), '"text"');
});

test("messageKey uses role, customType, and only the model-facing payload", () => {
	const userA = msg({ role: "user", content: "hi", timestamp: 1, display: true });
	const userB = msg({ role: "user", content: "hi", timestamp: 999, display: false });
	assert.equal(messageKey(userA), messageKey(userB));
	assert.equal(messageKey(userA), 'user\u0000\u0000"hi"');

	const custom = msg({ role: "custom", customType: "note", content: "body", timestamp: 1, details: { a: 1 } });
	assert.equal(messageKey(custom), 'custom\u0000note\u0000"body"');

	const toolResult = msg({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "read",
		content: [{ type: "text", text: "ok" }],
		isError: false,
		timestamp: 1,
		details: { ignored: true },
	});
	assert.equal(
		messageKey(toolResult),
		'toolResult\u0000\u0000{"content":[{"text":"ok","type":"text"}],"isError":false,"toolCallId":"call-1","toolName":"read"}',
	);

	assert.equal(
		messageKey(msg({ role: "branchSummary", summary: "sum", timestamp: 1 })),
		'branchSummary\u0000\u0000"sum"',
	);
	assert.equal(
		messageKey(msg({ role: "compactionSummary", summary: "comp", timestamp: 1 })),
		'compactionSummary\u0000\u0000"comp"',
	);

	// Unknown roles keep every field except the timestamp.
	assert.equal(
		messageKey(msg({ role: "other", value: 1, timestamp: 10 })),
		'other\u0000\u0000{"role":"other","value":1}',
	);
});

test("sameMessage compares roles, custom types, and JSON-order-insensitive content", () => {
	const content = [{ type: "text", text: "hi" }];
	const left = msg({ role: "user", content, timestamp: 1 });
	const right = msg({ role: "user", content: [{ text: "hi", type: "text" }], timestamp: 2 });
	assert.equal(sameMessage(left, right), true);
	assert.equal(sameMessage(left, user("hi")), false);
	assert.equal(sameMessage(left, msg({ role: "assistant", content, timestamp: 1 })), false);

	const customA = msg({ role: "custom", customType: "a", content: "x", timestamp: 1 });
	const customB = msg({ role: "custom", customType: "b", content: "x", timestamp: 1 });
	assert.equal(sameMessage(customA, customB), false);

	// Values outside plain JSON fall back to the canonical keys.
	class Box {
		public readonly value: number;
		constructor(value: number) {
			this.value = value;
		}
	}
	const boxA = msg({ role: "user", content: new Box(1), timestamp: 1 });
	const boxB = msg({ role: "user", content: new Box(1), timestamp: 2 });
	const boxC = msg({ role: "user", content: new Box(2), timestamp: 1 });
	assert.equal(sameMessage(boxA, boxB), true);
	assert.equal(sameMessage(boxA, boxC), false);
});

test("sameDeclaration compares Pi declaration fields and falls back for non-plain JSON", () => {
	const a: Tool = {
		name: "read",
		description: "Read files",
		parameters: { type: "object", properties: { path: { type: "string" } } },
		constrainedSampling: false,
	};
	const b: Tool = {
		name: "read",
		description: "Read files",
		parameters: { type: "object", properties: { path: { type: "string" } } },
		constrainedSampling: false,
	};
	assert.equal(sameDeclaration(a, a), true);
	assert.equal(sameDeclaration(a, b), true);

	const reordered: Tool = {
		name: "read",
		description: "Read files",
		parameters: { properties: { path: { type: "string" } }, type: "object" },
		constrainedSampling: false,
	};
	assert.equal(sameDeclaration(a, reordered), false);
	assert.equal(sameDeclaration(a, { ...a, description: "Read files v2" }), false);
	assert.equal(sameDeclaration(a, { ...a, constrainedSampling: undefined }), false);

	// Fields outside Pi's kept declaration fields are ignored.
	const withExtras = { ...a, execute: () => "ignored", display: "different" } as unknown as Tool;
	assert.equal(sameDeclaration(a, withExtras), true);

	// A function in parameters is outside plain JSON and falls back to declarationsEqual;
	// JSON.stringify drops it, so both declarations compare equal as Pi does.
	const withFunction = {
		name: "read",
		description: "Read files",
		parameters: { type: "object", fn: () => 1 },
	} as unknown as Tool;
	const withoutFunction: Tool = { name: "read", description: "Read files", parameters: { type: "object" } };
	assert.equal(sameDeclaration(withoutFunction, withFunction), true);
});

test("diffSystemState reports content, section, and tool additions, changes, and removals", () => {
	const readV1 = tool("read", "Read files v1", { type: "object", properties: { path: { type: "string" } } });
	const readV2 = tool("read", "Read files v2", { type: "object", properties: { path: { type: "string" } } });
	const oldTool = tool("old", "Old tool");
	const newTool = tool("new", "New tool");

	const before = [system("old prompt", { kept: "same", changed: "before", removed: "gone" }, [readV1, oldTool])];
	const after = [system("new prompt", { kept: "same", changed: "after", added: "fresh" }, [readV2, newTool])];

	const changes = diffSystemState(before, after);
	assert.deepEqual(changes, [
		{ type: "content", text: "new prompt" },
		{ type: "section", name: "changed", text: "after" },
		{ type: "section", name: "added", text: "fresh" },
		{ type: "section", name: "removed", text: null },
		{ type: "tool", name: "read", declaration: readV2 },
		{ type: "tool", name: "new", declaration: newTool },
		{ type: "tool", name: "old", declaration: null },
	]);

	assert.deepEqual(diffSystemState(before, before), []);
	// Later system messages replay into the same current state.
	assert.deepEqual(
		diffSystemState(
			[system("prompt", { a: "one" }, [readV1])],
			[system("prompt", { a: "one" }, [readV1]), system("", undefined, [readV1])],
		),
		[],
	);
});

test("diffConversation reports added, deleted, modified, and reordered messages", () => {
	const u1 = user("u1");
	const a1 = assistant("a1");
	const u2 = user("u2");
	const a2 = assistant("a2");

	// Addition
	assert.deepEqual(diffConversation([baselineMessage("e1", u1)], [u1, u2]), [{ type: "added", message: u2 }]);

	// Deletion
	assert.deepEqual(diffConversation([baselineMessage("e1", u1), baselineMessage("e2", a1)], [u1]), [
		{ type: "deleted", baseline: baselineMessage("e2", a1) },
	]);

	// Modification: same role in one gap
	assert.deepEqual(diffConversation([baselineMessage("e1", user("old"))], [user("new")]), [
		{ type: "modified", baseline: baselineMessage("e1", user("old")), message: user("new") },
	]);

	// System messages are excluded from conversation edits.
	assert.deepEqual(
		diffConversation([baselineMessage("s", system("sys")), baselineMessage("e1", u1)], [system("sys"), u1, a2]),
		[{ type: "added", message: a2 }],
	);

	// Reorder: an exact copy at another position is a deletion plus an addition, never a modification.
	const reordered = diffConversation([baselineMessage("e1", u1), baselineMessage("e2", a1)], [a1, u1]);
	assert.equal(
		reordered.some((edit) => edit.type === "modified"),
		false,
	);
	assert.equal(reordered.length, 2);
	assert.deepEqual(reordered.map((edit) => edit.type).sort(), ["added", "deleted"]);
	const deleted = reordered.find(
		(edit): edit is Extract<ConversationEdit, { type: "deleted" }> => edit.type === "deleted",
	);
	const added = reordered.find((edit): edit is Extract<ConversationEdit, { type: "added" }> => edit.type === "added");
	assert.ok(deleted !== undefined && added !== undefined);
	assert.equal(deleted.baseline.entryId === "e1" || deleted.baseline.entryId === "e2", true);
	assert.equal(added.message.role === "user" || added.message.role === "assistant", true);
});

test("trimMatchedEnds removes equal non-system starts and ends and ignores system messages", () => {
	const u1 = user("u1");
	const u2 = user("u2");
	const u3 = user("u3");
	const baseline = [
		baselineMessage("s1", system("baseline system")),
		baselineMessage("e1", u1),
		baselineMessage("e2", u2),
		baselineMessage("e3", u3),
	];
	const captured = [system("captured system"), u1, u3];
	const unmatched = trimMatchedEnds(baseline, captured);
	assert.equal(unmatched.prefix, 1);
	assert.deepEqual(unmatched.baseline, [baselineMessage("e2", u2)]);
	assert.deepEqual(unmatched.request, []);

	const unchanged = trimMatchedEnds([baselineMessage("e1", u1), baselineMessage("e2", u2)], [u1, u2]);
	assert.equal(unchanged.prefix, 2);
	assert.deepEqual(unchanged.baseline, []);
	assert.deepEqual(unchanged.request, []);
});

test("alignSequences computes known longest common subsequence alignments", () => {
	assert.deepEqual(alignSequences([1, 2, 3, 4, 5], [1, 3, 4, 5, 6]), [
		{ before: 0, after: 0 },
		{ before: 2, after: 1 },
		{ before: 3, after: 2 },
		{ before: 4, after: 3 },
	]);
	assert.deepEqual(alignSequences([1, 2, 3], [2, 3]), [
		{ before: 1, after: 0 },
		{ before: 2, after: 1 },
	]);
	assert.deepEqual(alignSequences([1, 2, 1], [1, 1]), [
		{ before: 0, after: 0 },
		{ before: 2, after: 1 },
	]);
	assert.deepEqual(alignSequences([], [1, 2]), []);
	assert.deepEqual(alignSequences([1, 2], []), []);
	assert.deepEqual(alignSequences([], []), []);
});

// ============================================================================
// payload
// ============================================================================

test("payload constants and supported APIs match Pi's capture contract", () => {
	assert.equal(DEFERRED_PLACEHOLDER_NAME, "__pi_deferred_placeholder__");
	assert.equal(CLAUDE_CODE_IDENTITY, "You are Claude Code, Anthropic's official CLI for Claude.");
	assert.equal(RESPONSES_TOOL_REMOVAL_NOTICE, "The following tools are no longer available. Do not call them:");
	assert.deepEqual(SUPPORTED_APIS, ["openai-completions", "openai-responses", "anthropic-messages"]);
	assert.deepEqual(Object.keys(PAYLOAD_SHAPE_CHECKS), [...SUPPORTED_APIS]);
});

test("copyPayload copies arrays and plain objects, shares strings, and preserves __proto__", () => {
	const payload = {
		text: "shared",
		list: [1, { nested: "value" }],
		object: { a: true, b: null },
	};
	const result = copyPayload(payload);
	assert.equal(result.supported, true);
	if (!result.supported) return;
	const copy = result.payload as typeof payload;
	assert.notEqual(copy, payload);
	assert.equal(copy.text, payload.text);
	assert.notEqual(copy.list, payload.list);
	assert.notEqual(copy.list[1], payload.list[1]);
	assert.notEqual(copy.object, payload.object);
	assert.deepEqual(copy, payload);

	copy.list.push(2);
	copy.object.a = false;
	assert.equal(payload.list.length, 2);
	assert.equal(payload.object.a, true);

	const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"ok":1}') as Record<string, unknown>;
	const protoCopy = copyPayload(protoPayload);
	assert.equal(protoCopy.supported, true);
	if (!protoCopy.supported) return;
	const protoResult = protoCopy.payload as Record<string, unknown>;
	assert.equal(Object.getPrototypeOf(protoResult), Object.prototype);
	assert.equal(Object.hasOwn(protoResult, "__proto__"), true);
	assert.deepEqual(Object.getOwnPropertyDescriptor(protoResult, "__proto__")?.value, { polluted: true });
	assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("copyPayload rejects non-JSON values, class instances, throwing getters, and deep nesting", () => {
	const unsupportedReason = "The payload could not be copied as JSON data.";
	for (const value of [
		{ fn: () => 1 },
		{ symbol: Symbol("x") },
		{ big: 1n },
		new (class Box {
			public readonly x: number;
			constructor() {
				this.x = 1;
			}
		})(),
	]) {
		assert.deepEqual(copyPayload(value), { supported: false, reason: unsupportedReason });
	}

	const throwing = {};
	Object.defineProperty(throwing, "secret", {
		enumerable: true,
		get() {
			throw new Error("raw secret content");
		},
	});
	assert.deepEqual(copyPayload(throwing), { supported: false, reason: unsupportedReason });

	let deep: unknown = {};
	for (let index = 0; index < 300; index++) deep = [deep];
	assert.deepEqual(copyPayload(deep), { supported: false, reason: unsupportedReason });
});

test("hasWarmOutputLimit accepts only the one-token and Responses minimum limits", () => {
	assert.equal(hasWarmOutputLimit({ max_tokens: 1 }), true);
	assert.equal(hasWarmOutputLimit({ max_completion_tokens: 1 }), true);
	assert.equal(hasWarmOutputLimit({ max_output_tokens: 1 }), true);
	assert.equal(hasWarmOutputLimit({ max_output_tokens: 16 }), true);
	assert.equal(hasWarmOutputLimit({ max_tokens: 2 }), false);
	assert.equal(hasWarmOutputLimit({ max_output_tokens: 17 }), false);
	assert.equal(hasWarmOutputLimit({ max_tokens: "1" }), false);
	assert.equal(hasWarmOutputLimit(null), false);
	assert.equal(hasWarmOutputLimit([]), false);
	assert.equal(hasWarmOutputLimit("payload"), false);
});

test("parsePayloadTools parses OpenAI Completions with inline system tool additions", () => {
	const payload = {
		messages: [
			{
				role: "system",
				content: "sys",
				tools: [
					{ type: "function", function: { name: "read", description: "Read v2" } },
					{ type: "function", function: { name: "extra" } },
				],
			},
			{ role: "user", content: "hi" },
		],
		tools: [
			{ type: "function", function: { name: "read", description: "Read v1" } },
			{ type: "custom", custom: { name: "grammar", description: "Grammar" } },
		],
	};
	assert.deepEqual(parsePayloadTools("openai-completions", payload), {
		status: "parsed",
		declarations: [declaration("read", "Read v2"), declaration("grammar", "Grammar"), declaration("extra")],
	});

	assert.deepEqual(parsePayloadTools("openai-responses", payload), {
		status: "unsupported",
		reason: "The payload does not match the openai-responses request format.",
	});
	assert.deepEqual(parsePayloadTools("unknown-api", payload), {
		status: "unsupported",
		reason: "Payloads of the unknown-api API are not compared.",
	});
	assert.deepEqual(
		parsePayloadTools("openai-completions", { messages: [{ role: "user", content: "hi" }], tools: "bad" }),
		{
			status: "unsupported",
			reason: "The payload does not match the openai-completions request format.",
		},
	);
	assert.deepEqual(
		parsePayloadTools("openai-completions", {
			messages: [{ role: "user", content: "hi" }],
			tools: [{ type: "web_search" }],
		}),
		{
			status: "unsupported",
			reason: "The payload does not match the openai-completions request format.",
		},
	);
});

test("parsePayloadTools parses OpenAI Responses inline additions and announced removals", () => {
	const payload = {
		tools: [
			{ type: "function", name: "read", description: "Read v1" },
			{ type: "custom", name: "grammar", description: "Grammar" },
		],
		input: [
			{
				type: "additional_tools",
				tools: [
					{ type: "function", name: "extra", description: "Extra" },
					{ type: "function", name: "read", description: "Read v2" },
				],
			},
			{
				role: "system",
				content: `${RESPONSES_TOOL_REMOVAL_NOTICE}\n- extra\n- missing`,
			},
			{ role: "user", content: "hi" },
		],
	};
	assert.deepEqual(parsePayloadTools("openai-responses", payload), {
		status: "parsed",
		declarations: [declaration("read", "Read v2"), declaration("grammar", "Grammar")],
	});

	assert.deepEqual(parsePayloadTools("openai-responses", { messages: [{ role: "user", content: "hi" }] }), {
		status: "unsupported",
		reason: "The payload does not match the openai-responses request format.",
	});
	assert.deepEqual(
		parsePayloadTools("openai-responses", { input: [{ role: "user", content: "hi" }], tools: [{ type: "mcp" }] }),
		{
			status: "unsupported",
			reason: "The payload does not match the openai-responses request format.",
		},
	);
});

test("parsePayloadTools parses Anthropic declarations, replays inline changes, and rejects malformed blocks", () => {
	const payload = {
		system: "base",
		tools: [
			{ name: DEFERRED_PLACEHOLDER_NAME, description: "never seen" },
			{ name: "read", description: "Read v1" },
			{ name: "edit", description: "Edit" },
		],
		messages: [
			{
				role: "system",
				content: [
					{ type: "text", text: "later" },
					{ type: "tool_removal", tool: { type: "tool_reference", name: "edit" } },
					{
						type: "tool_addition",
						tool: { type: "tool_definition", definition: { name: "web", description: "Web" } },
					},
					{
						type: "tool_addition",
						tool: { type: "tool_definition", definition: { name: "read", description: "Read v2" } },
					},
				],
			},
			{ role: "user", content: "hi" },
		],
	};
	assert.deepEqual(parsePayloadTools("anthropic-messages", payload), {
		status: "parsed",
		declarations: [declaration("read", "Read v2"), declaration("web", "Web")],
	});

	const malformed = {
		messages: [
			{
				role: "system",
				content: [{ type: "tool_removal", tool: { type: "tool_reference", name: 5 } }],
			},
		],
	};
	assert.deepEqual(parsePayloadTools("anthropic-messages", malformed), {
		status: "unsupported",
		reason: "The payload does not match the anthropic-messages request format.",
	});

	assert.deepEqual(
		parsePayloadTools("anthropic-messages", {
			tools: [{ name: "read", description: "Read", function: {} }],
			messages: [],
		}),
		{
			status: "unsupported",
			reason: "The payload does not match the anthropic-messages request format.",
		},
	);
});

test("parsePayloadMessages parses OpenAI Completions units and skips images and reasoning", () => {
	const payload = {
		messages: [
			{ role: "system", content: "sys prompt" },
			{ role: "developer", content: [{ type: "text", text: "dev prompt" }] },
			{
				role: "user",
				content: [
					{ type: "text", text: "hello" },
					{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
				],
			},
			{
				role: "assistant",
				content: "reply",
				tool_calls: [
					{ type: "function", function: { name: "read", arguments: '{"b":1,"a":2}' } },
					{ type: "custom", custom: { name: "grammar", input: "raw input" } },
				],
			},
			{ role: "tool", content: "result" },
		],
	};
	assert.deepEqual(parsePayloadMessages("openai-completions", payload), {
		status: "parsed",
		units: [
			{ part: "system", text: "sys prompt" },
			{ part: "system", text: "dev prompt" },
			{ part: "user", text: "hello" },
			{ part: "assistant", text: "reply" },
			{ part: "tool-call", name: "read", text: '{"a":2,"b":1}' },
			{ part: "tool-call", name: "grammar", text: "raw input" },
			{ part: "tool-result", text: "result" },
		],
	});

	// A system message with only inline tools contributes no content unit.
	assert.deepEqual(
		parsePayloadMessages("openai-completions", {
			messages: [
				{
					role: "system",
					tools: [{ type: "function", function: { name: "read" } }],
				},
				{ role: "assistant", content: null, tool_calls: [] },
			],
		}),
		{
			status: "parsed",
			units: [{ part: "assistant", text: "" }],
		},
	);

	assert.deepEqual(parsePayloadMessages("openai-completions", { messages: [{ role: "unknown", content: "x" }] }), {
		status: "unsupported",
		reason: "The payload does not match the openai-completions request format.",
	});
	assert.deepEqual(
		parsePayloadMessages("openai-completions", {
			messages: [{ role: "assistant", content: "x", tool_calls: [{ type: "function", function: {} }] }],
		}),
		{
			status: "unsupported",
			reason: "A payload message has a shape the openai-completions parser does not know.",
		},
	);
	assert.deepEqual(
		parsePayloadMessages("openai-completions", {
			messages: [{ role: "user", content: [{ type: "input_audio" }] }],
		}),
		{
			status: "unsupported",
			reason: "A payload message has a shape the openai-completions parser does not know.",
		},
	);
});

test("parsePayloadMessages parses OpenAI Responses input items and skips non-text items", () => {
	const payload = {
		input: [
			{ role: "system", content: [{ type: "input_text", text: "sys" }] },
			{ role: "developer", content: "dev" },
			{
				role: "user",
				content: [
					{ type: "input_text", text: "hi" },
					{ type: "input_image", image_url: "data:image/png;base64,AAAA" },
				],
			},
			{ type: "reasoning", summary: [] },
			{ type: "configuration_update", effort: "high" },
			{ type: "additional_tools", tools: [{ type: "function", name: "read" }] },
			{ type: "tool_search_call", query: "x" },
			{ type: "tool_search_output", tools: [] },
			{ type: "function_call", name: "read", arguments: '{"a":1}' },
			{ type: "custom_tool_call", name: "grammar", input: "raw" },
			{
				type: "function_call_output",
				output: [
					{ type: "input_text", text: "tool out" },
					{ type: "input_image", image_url: "data" },
				],
			},
			{ type: "custom_tool_call_output", output: "custom out" },
			{ role: "assistant", content: [{ type: "output_text", text: "done" }] },
		],
	};
	assert.deepEqual(parsePayloadMessages("openai-responses", payload), {
		status: "parsed",
		units: [
			{ part: "system", text: "sys" },
			{ part: "system", text: "dev" },
			{ part: "user", text: "hi" },
			{ part: "tool-call", name: "read", text: '{"a":1}' },
			{ part: "tool-call", name: "grammar", text: "raw" },
			{ part: "tool-result", text: "tool out" },
			{ part: "tool-result", text: "custom out" },
			{ part: "assistant", text: "done" },
		],
	});

	assert.deepEqual(parsePayloadMessages("openai-responses", { input: [{ type: "function_call", arguments: "{}" }] }), {
		status: "unsupported",
		reason: "A payload message has a shape the openai-responses parser does not know.",
	});
	assert.deepEqual(parsePayloadMessages("openai-responses", { input: [{ type: "unknown_item" }] }), {
		status: "unsupported",
		reason: "A payload message has a shape the openai-responses parser does not know.",
	});
	assert.deepEqual(parsePayloadMessages("openai-responses", { messages: [] }), {
		status: "unsupported",
		reason: "The payload does not match the openai-responses request format.",
	});
});

test("parsePayloadMessages parses Anthropic units, drops the Claude Code identity, and skips reasoning/images", () => {
	const payload = {
		system: [
			{ type: "text", text: CLAUDE_CODE_IDENTITY },
			{ type: "text", text: "real system" },
		],
		messages: [
			{ role: "user", content: "hi" },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "hidden", signature: "sig" },
					{ type: "redacted_thinking", data: "opaque" },
					{ type: "text", text: "answer" },
					{ type: "tool_use", id: "call-1", name: "read", input: { b: 1, a: 2 } },
				],
			},
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "call-1",
						content: [
							{ type: "text", text: "out" },
							{ type: "image", source: { type: "base64", data: "AAAA" } },
						],
					},
				],
			},
			{ role: "user", content: [{ type: "image", source: { type: "base64", data: "AAAA" } }] },
			{
				role: "system",
				content: [
					{ type: "text", text: "later instructions" },
					{ type: "tool_addition", tool: { type: "tool_definition", definition: { name: "web" } } },
				],
			},
		],
	};
	assert.deepEqual(parsePayloadMessages("anthropic-messages", payload), {
		status: "parsed",
		units: [
			{ part: "system", text: "real system" },
			{ part: "user", text: "hi" },
			{ part: "assistant", text: "answer" },
			{ part: "tool-call", name: "read", text: '{"a":2,"b":1}' },
			{ part: "tool-result", text: "out" },
			{ part: "system", text: "later instructions" },
		],
	});

	// Empty tool_result content becomes an empty tool-result unit.
	assert.deepEqual(
		parsePayloadMessages("anthropic-messages", {
			messages: [
				{
					role: "user",
					content: [{ type: "tool_result", tool_use_id: "call-1" }],
				},
			],
		}),
		{
			status: "parsed",
			units: [{ part: "tool-result", text: "" }],
		},
	);

	assert.deepEqual(parsePayloadMessages("anthropic-messages", { messages: [{ role: "user", content: 5 }] }), {
		status: "unsupported",
		reason: "A payload message has a shape the anthropic-messages parser does not know.",
	});
	assert.deepEqual(
		parsePayloadMessages("anthropic-messages", {
			messages: [{ role: "assistant", content: [{ type: "unknown_block" }] }],
		}),
		{
			status: "unsupported",
			reason: "A payload message has a shape the anthropic-messages parser does not know.",
		},
	);
	assert.deepEqual(parsePayloadMessages("anthropic-messages", { input: [] }), {
		status: "unsupported",
		reason: "The payload does not match the anthropic-messages request format.",
	});
	assert.deepEqual(parsePayloadMessages("other-api", { messages: [] }), {
		status: "unsupported",
		reason: "Payloads of the other-api API are not compared.",
	});
});

test("PAYLOAD_SHAPE_CHECKS distinguish the three supported representations", () => {
	const completions = PAYLOAD_SHAPE_CHECKS["openai-completions"];
	const responses = PAYLOAD_SHAPE_CHECKS["openai-responses"];
	const anthropic = PAYLOAD_SHAPE_CHECKS["anthropic-messages"];

	assert.equal(completions({ messages: [{ role: "user", content: "hi" }] }), true);
	assert.equal(completions({ input: [{ role: "user", content: "hi" }] }), false);

	assert.equal(responses({ input: [{ role: "user", content: "hi" }] }), true);
	assert.equal(responses({ messages: [{ role: "user", content: "hi" }] }), false);

	assert.equal(anthropic({ messages: [{ role: "user", content: "hi" }] }), true);
	assert.equal(anthropic({ input: [{ role: "user", content: "hi" }] }), false);
});

// ============================================================================
// tools
// ============================================================================

test("compareToolDeclarations reports deleted, modified, and added declarations with lines", () => {
	const findings = compareToolDeclarations({
		expected: [declaration("read", "Read files"), declaration("edit", "Edit files"), declaration("old", "Old tool")],
		declarations: [
			declaration("read", "Read files changed"),
			declaration("new", "New tool"),
			declaration("edit", "Edit   files"),
		],
		ignoreNameCase: false,
	});

	assert.deepEqual(findings, [
		{
			type: "payload-tool-change",
			change: "deleted",
			name: "old",
			lines: [{ type: "removed", text: "Old tool" }],
		},
		{
			type: "payload-tool-change",
			change: "modified",
			name: "read",
			lines: [
				{ type: "removed", text: "Read files" },
				{ type: "added", text: "Read files changed" },
			],
		},
		{
			type: "payload-tool-change",
			change: "added",
			name: "new",
			lines: [{ type: "added", text: "New tool" }],
		},
	]);
});

test("compareToolDeclarations supports case-insensitive names and empty descriptions", () => {
	assert.deepEqual(
		compareToolDeclarations({
			expected: [declaration("read", "Read files")],
			declarations: [declaration("READ", "Read   files")],
			ignoreNameCase: true,
		}),
		[],
	);

	assert.deepEqual(
		compareToolDeclarations({
			expected: [declaration("read", "Read files")],
			declarations: [declaration("READ", "Read files changed")],
			ignoreNameCase: true,
		}),
		[
			{
				type: "payload-tool-change",
				change: "modified",
				name: "read",
				lines: [
					{ type: "removed", text: "Read files" },
					{ type: "added", text: "Read files changed" },
				],
			},
		],
	);

	assert.deepEqual(
		compareToolDeclarations({
			expected: [declaration("old")],
			declarations: [declaration("new"), declaration("empty", "")],
			ignoreNameCase: false,
		}),
		[
			{ type: "payload-tool-change", change: "deleted", name: "old", lines: [] },
			{ type: "payload-tool-change", change: "added", name: "new", lines: [] },
			{ type: "payload-tool-change", change: "added", name: "empty", lines: [] },
		],
	);

	assert.deepEqual(
		compareToolDeclarations({
			expected: [declaration("read", "same")],
			declarations: [declaration("read", "same")],
			ignoreNameCase: false,
		}),
		[],
	);
});

// ============================================================================
// tracker
// ============================================================================

test("RequestTracker pairs each payload with the latest unpaired capture", () => {
	const tracker = new RequestTracker<string>();
	assert.equal(tracker.nextId(), 1);
	assert.equal(tracker.nextId(), 2);
	assert.deepEqual(tracker.pair({}), { type: "unpaired" });

	tracker.track("capture-1");
	assert.deepEqual(tracker.pair({ messages: [] }), { type: "paired", capture: "capture-1" });
	assert.deepEqual(tracker.pair({ messages: [] }), { type: "unpaired" });

	tracker.track("capture-2");
	tracker.track("capture-3");
	assert.deepEqual(tracker.pair({}), { type: "paired", capture: "capture-3" });
});

test("RequestTracker takes unpaired captures and clears state without resetting numbering", () => {
	const tracker = new RequestTracker<string>();
	assert.equal(tracker.nextId(), 1);
	tracker.track("capture-1");
	assert.equal(tracker.takeUnpaired(), "capture-1");
	assert.equal(tracker.takeUnpaired(), undefined);
	assert.deepEqual(tracker.pair({}), { type: "unpaired" });

	tracker.track("capture-2");
	tracker.noteWarmDecision();
	tracker.clear();
	assert.equal(tracker.takeUnpaired(), undefined);
	assert.deepEqual(tracker.pair({ max_tokens: 1 }), { type: "unpaired" });
	assert.equal(tracker.nextId(), 2);
});

test("RequestTracker recognizes warm refreshes only with both a warm decision and a one-token limit", () => {
	const tracker = new RequestTracker<string>();
	tracker.track("capture-1");
	tracker.noteWarmDecision();

	// Warm decision without the refresh's output limit still pairs the capture.
	assert.deepEqual(tracker.pair({ max_tokens: 50 }), { type: "paired", capture: "capture-1" });

	tracker.track("capture-2");
	tracker.noteWarmDecision();
	assert.deepEqual(tracker.pair({ max_tokens: 1 }), { type: "warm-refresh" });
	// A warm refresh does not consume the waiting capture.
	assert.deepEqual(tracker.pair({ max_tokens: 50 }), { type: "paired", capture: "capture-2" });

	// A new capture clears the earlier warm decision.
	tracker.noteWarmDecision();
	tracker.track("capture-3");
	assert.deepEqual(tracker.pair({ max_tokens: 1 }), { type: "paired", capture: "capture-3" });

	// Responses' minimum output limit confirms a refresh too.
	tracker.track("capture-4");
	tracker.noteWarmDecision();
	assert.deepEqual(tracker.pair({ max_output_tokens: 16 }), { type: "warm-refresh" });
	assert.deepEqual(tracker.pair({ max_output_tokens: 17 }), { type: "paired", capture: "capture-4" });

	// A warm payload without a waiting capture is still reported as a refresh.
	tracker.noteWarmDecision();
	assert.deepEqual(tracker.pair({ max_tokens: 1 }), { type: "warm-refresh" });
});

test("RequestTracker exposes the no-payload guard reason", () => {
	assert.equal(NO_PAYLOAD_REASON, "No provider payload was observed for this request.");
});
