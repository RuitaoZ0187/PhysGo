import assert from "node:assert/strict";
import test from "node:test";
import type {
	SessionBranchContentBlock,
	SessionBranchEntry,
	SessionBranchMessage,
	SessionBranchRedactedBlock,
	SessionBranchTextBlock,
	SessionBranchToolCallBlock,
} from "@physgo/contracts";
import { BRANCH_PROJECTION_LIMITS, projectSessionBranch, snapshotCustomEntryData } from "../src/branch-projection.ts";

const LIMITS = BRANCH_PROJECTION_LIMITS;

function asRecord(value: unknown): Record<string, unknown> {
	assert.ok(value !== null && typeof value === "object" && !Array.isArray(value));
	return value as Record<string, unknown>;
}

function asArray(value: unknown): unknown[] {
	assert.ok(Array.isArray(value));
	return value as unknown[];
}

function setProperty(target: unknown, key: string, value: unknown): void {
	const record = asRecord(target);
	record[key] = value;
}

function assertDeepFrozen(value: unknown, seen = new WeakSet<object>()): void {
	if (value === null || typeof value !== "object") return;
	assert.equal(Object.isFrozen(value), true);
	const object = value as object;
	if (seen.has(object)) return;
	seen.add(object);
	if (Array.isArray(value)) {
		for (const item of value) assertDeepFrozen(item, seen);
		return;
	}
	const record = value as unknown as Record<string, unknown>;
	for (const key of Object.keys(record)) assertDeepFrozen(record[key], seen);
}

function messageOf(entry: SessionBranchEntry | undefined): SessionBranchMessage {
	if (!entry?.message) assert.fail("expected entry.message");
	return entry.message;
}

function contentBlocks(message: SessionBranchMessage): readonly SessionBranchContentBlock[] {
	assert.ok(message.content !== undefined && typeof message.content !== "string");
	assert.ok(Array.isArray(message.content));
	return message.content as readonly SessionBranchContentBlock[];
}

function asTextBlock(block: SessionBranchContentBlock | undefined): SessionBranchTextBlock {
	assert.ok(block);
	assert.equal(block.type, "text");
	return block as SessionBranchTextBlock;
}

function asToolCallBlock(block: SessionBranchContentBlock | undefined): SessionBranchToolCallBlock {
	assert.ok(block);
	assert.equal(block.type, "toolCall");
	return block as SessionBranchToolCallBlock;
}

function messageEntry(id: string, message: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id,
		parentId: null,
		type: "message",
		timestamp: "2026-01-02T03:04:05.000Z",
		...extra,
		message,
	};
}

function nestedDepth(count: number): unknown {
	let value: unknown = "leaf";
	for (let index = 0; index < count; index += 1) value = { next: value };
	return value;
}

function objectWithKeys(count: number): Record<string, unknown> {
	const object: Record<string, unknown> = {};
	for (let index = 0; index < count; index += 1) object[`key${index}`] = index;
	return object;
}

test("branch projection limits are frozen positive bounds", () => {
	assert.equal(Object.isFrozen(LIMITS), true);
	for (const value of Object.values(LIMITS)) {
		assert.equal(typeof value, "number");
		assert.ok(value > 0);
	}
});

test("malformed entries fail closed and leak no fields", () => {
	const malformed: unknown[] = [
		null,
		undefined,
		"plain string",
		42,
		[],
		new Date(),
		{ parentId: null, type: "message", message: { role: "user", content: "NO_ID_SECRET" } },
		{ id: "", parentId: null, type: "message", message: { role: "user", content: "EMPTY_ID_SECRET" } },
		{ id: "   ", parentId: null, type: "message", message: { role: "user", content: "SPACE_ID_SECRET" } },
		{ id: 7, parentId: null, type: "message", message: { role: "user", content: "NUMBER_ID_SECRET" } },
		{ id: "no-parent", type: "message", message: { role: "user", content: "NO_PARENT_SECRET" } },
		{ id: "bad-parent", parentId: 9, type: "message", message: { role: "user", content: "BAD_PARENT_SECRET" } },
		{ id: "bad-type", parentId: null, type: 4, message: { role: "user", content: "BAD_TYPE_SECRET" } },
		{ id: "empty-type", parentId: null, type: "", message: { role: "user", content: "EMPTY_TYPE_SECRET" } },
	];
	const projected = projectSessionBranch(malformed);
	assert.deepEqual(projected, []);
	assert.equal(Object.isFrozen(projected), true);
	assert.equal(JSON.stringify(projected).includes("SECRET"), false);
});

test("only user/assistant/toolResult messages project content; other roles cannot expose it", () => {
	const entries = [
		messageEntry("sys", {
			role: "system",
			content: "SYSTEM_PROMPT_SECRET",
			details: { token: "SYSTEM_DETAIL_SECRET" },
			command: "SYSTEM_COMMAND_SECRET",
			output: "SYSTEM_OUTPUT_SECRET",
			exitCode: 1,
			cancelled: true,
			excludeFromContext: false,
		}),
		messageEntry("custom-role", {
			role: "custom",
			content: "CUSTOM_ROLE_SECRET",
			details: { secret: "CUSTOM_DETAIL_SECRET" },
		}),
		messageEntry("derived", {
			role: "branchSummary",
			content: ["DERIVED_CONTENT_SECRET"],
			details: { secret: "DERIVED_DETAIL_SECRET" },
			command: "DERIVED_COMMAND_SECRET",
		}),
		messageEntry(
			"user",
			{
				role: "user",
				content: "USER_TEXT_OK",
				details: { apiKey: "USER_DETAIL_SECRET" },
				command: "USER_COMMAND_SECRET",
				output: "USER_OUTPUT_SECRET",
				exitCode: 3,
				cancelled: true,
				excludeFromContext: true,
			},
			{ extra: "ENTRY_EXTRA_SECRET", summary: "ENTRY_SUMMARY_SECRET" },
		),
		messageEntry("assistant", {
			role: "assistant",
			content: [{ type: "text", text: "ASSISTANT_TEXT_OK" }],
			details: { secret: "ASSISTANT_DETAIL_SECRET" },
			stopReason: "stop",
			errorMessage: "ASSISTANT_ERROR_SECRET",
		}),
	];
	const projected = projectSessionBranch(entries);
	assert.equal(projected.length, entries.length);

	const systemMessage = messageOf(projected[0]);
	assert.deepEqual(systemMessage, { role: "system" });
	for (const forbidden of ["details", "command", "output", "exitCode", "cancelled", "excludeFromContext"]) {
		assert.equal(Object.hasOwn(systemMessage, forbidden), false, forbidden);
	}

	assert.deepEqual(messageOf(projected[1]), { role: "custom" });
	assert.deepEqual(messageOf(projected[2]), { role: "branchSummary" });

	const userMessage = messageOf(projected[3]);
	assert.deepEqual(userMessage, { role: "user", content: "USER_TEXT_OK" });
	for (const forbidden of ["details", "command", "output", "exitCode", "cancelled", "excludeFromContext"]) {
		assert.equal(Object.hasOwn(userMessage, forbidden), false, forbidden);
	}
	for (const forbidden of ["extra", "summary"]) {
		assert.equal(Object.hasOwn(projected[3], forbidden), false, forbidden);
	}

	const assistantMessage = messageOf(projected[4]);
	assert.equal(assistantMessage.role, "assistant");
	const assistantBlocks = contentBlocks(assistantMessage);
	assert.deepEqual(assistantBlocks, [{ type: "text", text: "ASSISTANT_TEXT_OK" }]);
	for (const forbidden of ["details", "stopReason", "errorMessage"]) {
		assert.equal(Object.hasOwn(assistantMessage, forbidden), false, forbidden);
	}

	const serialized = JSON.stringify(projected);
	for (const secret of [
		"SYSTEM_PROMPT_SECRET",
		"SYSTEM_DETAIL_SECRET",
		"SYSTEM_COMMAND_SECRET",
		"SYSTEM_OUTPUT_SECRET",
		"CUSTOM_ROLE_SECRET",
		"CUSTOM_DETAIL_SECRET",
		"DERIVED_CONTENT_SECRET",
		"DERIVED_DETAIL_SECRET",
		"DERIVED_COMMAND_SECRET",
		"USER_DETAIL_SECRET",
		"USER_COMMAND_SECRET",
		"USER_OUTPUT_SECRET",
		"ASSISTANT_DETAIL_SECRET",
		"ASSISTANT_ERROR_SECRET",
		"ENTRY_EXTRA_SECRET",
		"ENTRY_SUMMARY_SECRET",
	]) {
		assert.equal(serialized.includes(secret), false, secret);
	}
	assertDeepFrozen(projected);
});

test("string content is redacted and bounded; non-string/non-array content is redacted", () => {
	const longText = `${"A".repeat(LIMITS.maxTextChars)}SECRET_TAIL_MARKER`;
	const entries = [
		messageEntry("short", { role: "user", content: "plain short text" }),
		messageEntry("long", { role: "user", content: longText }),
		messageEntry("missing", { role: "assistant" }),
		messageEntry("number", { role: "user", content: 123 }),
		messageEntry("object", { role: "user", content: { text: "OBJECT_CONTENT_SECRET" } }),
		messageEntry("null", { role: "user", content: null }),
		messageEntry("empty-array", { role: "user", content: [] }),
	];
	const projected = projectSessionBranch(entries);
	assert.equal(messageOf(projected[0]).content, "plain short text");
	const longContent = messageOf(projected[1]).content;
	assert.equal(typeof longContent, "string");
	const longString = longContent as string;
	assert.ok(longString.length <= LIMITS.maxTextChars);
	assert.ok(longString.endsWith("…[truncated]"));
	assert.equal(longString.includes("SECRET_TAIL_MARKER"), false);
	assert.equal(Object.hasOwn(messageOf(projected[2]), "content"), false);
	for (const index of [3, 4, 5]) {
		const message = messageOf(projected[index]);
		const blocks = contentBlocks(message);
		assert.equal(blocks.length, 1);
		assert.deepEqual(blocks[0], { type: "redacted", redacted: true, reason: "unknown" });
	}
	const emptyBlocks = contentBlocks(messageOf(projected[6]));
	assert.deepEqual(emptyBlocks, []);
	assertDeepFrozen(projected);
});

test("content blocks redact hidden/thinking/image/signature/unknown blocks and sanitize visible blocks", () => {
	const entries = [
		messageEntry("assistant", {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "THINKING_SECRET", thinkingSignature: "THINKING_SIG_SECRET" },
				{ type: "redacted_thinking", data: "REDACTED_THINKING_SECRET", signature: "SIG_SECRET" },
				{ type: "text", text: "visible sk-SECRETKEY1234567890", textSignature: "TEXT_SIG_SECRET" },
				{ type: "text", text: "HIDDEN_FLAG_SECRET", hidden: true },
				{ type: "text", text: "ENCRYPTED_SECRET", encrypted: true },
				{ type: "text", text: "INVISIBLE_SECRET", visible: false },
				{ type: "text", text: "REDACTED_FLAG_SECRET", redacted: true },
				{ type: "image", data: "BASE64_IMAGE_SECRET", mimeType: "image/png" },
				{
					type: "toolCall",
					id: "call-1",
					name: "read",
					arguments: {
						path: "/tmp/safe",
						command: "echo ghp_SECRETTOKEN123456",
						apiKey: "sk-ARGKEY1234567890",
						unknown: "DROP_ARG_SECRET",
					},
					thoughtSignature: "CALL_SIGNATURE_SECRET",
					argumentsError: "ARGS_ERROR_SECRET",
					namespace: "NS_SECRET",
				},
				{ type: "toolCall", id: 42, name: "read", arguments: { path: "/tmp/SECRET_ID" } },
				{ type: "toolCall", name: 123, arguments: { path: "/tmp/SECRET_NAME" } },
				{ type: "mystery", payload: "UNKNOWN_BLOCK_SECRET" },
				"STRING_BLOCK_SECRET",
				["ARRAY_BLOCK_SECRET"],
			],
		}),
	];
	const projected = projectSessionBranch(entries);
	const blocks = contentBlocks(messageOf(projected[0]));
	assert.equal(blocks.length, 15);

	const reasons: Array<SessionBranchRedactedBlock["reason"]> = [
		"thinking",
		"redacted",
		"hidden",
		"encrypted",
		"hidden",
		"redacted",
		"image",
		"signature",
		"unknown",
		"unknown",
		"unknown",
		"unknown",
		"unknown",
	];
	const redactedReasons = blocks
		.filter((block) => block.type === "redacted")
		.map((block) => {
			const redacted = block as SessionBranchRedactedBlock;
			assert.equal(redacted.redacted, true);
			return redacted.reason;
		});
	assert.deepEqual(redactedReasons, reasons);

	const textBlock = asTextBlock(blocks[2]);
	assert.equal(textBlock.text, "visible [redacted]");
	assert.deepEqual(Object.keys(textBlock), ["type", "text"]);

	const toolCallBlock = asToolCallBlock(blocks[8]);
	assert.equal(toolCallBlock.id, "call-1");
	assert.equal(toolCallBlock.name, "read");
	assert.deepEqual(Object.keys(toolCallBlock).sort(), ["arguments", "id", "name", "type"]);
	const args = asRecord(toolCallBlock.arguments);
	assert.equal(args.path, "/tmp/safe");
	assert.equal(args.command, "echo [redacted]");
	assert.equal(args.apiKey, "[redacted]");
	assert.equal(Object.hasOwn(args, "unknown"), false);

	const serialized = JSON.stringify(projected);
	for (const secret of [
		"THINKING_SECRET",
		"THINKING_SIG_SECRET",
		"REDACTED_THINKING_SECRET",
		"SIG_SECRET",
		"SK-SECRETKEY",
		"TEXT_SIG_SECRET",
		"HIDDEN_FLAG_SECRET",
		"ENCRYPTED_SECRET",
		"INVISIBLE_SECRET",
		"REDACTED_FLAG_SECRET",
		"BASE64_IMAGE_SECRET",
		"CALL_SIGNATURE_SECRET",
		"ARGS_ERROR_SECRET",
		"NS_SECRET",
		"DROP_ARG_SECRET",
		"ghp_SECRETTOKEN123456",
		"sk-ARGKEY1234567890",
		"SECRET_ID",
		"SECRET_NAME",
		"UNKNOWN_BLOCK_SECRET",
		"STRING_BLOCK_SECRET",
		"ARRAY_BLOCK_SECRET",
	]) {
		assert.equal(serialized.includes(secret), false, secret);
	}
	assertDeepFrozen(projected);
});

test("toolCall arguments use the safe allowlist with bounds, redaction and frozen output", () => {
	const tooManyArgumentKeys: Record<string, unknown> = { path: "/tmp/kept" };
	for (let index = 0; index < LIMITS.maxArgKeys + 5; index += 1) {
		tooManyArgumentKeys[`unrelated${index}`] = `value${index}`;
	}
	let deepInput: unknown = { content: "DEEP_ARGUMENT_SECRET" };
	for (let index = 0; index < LIMITS.maxArgDepth + 5; index += 1) deepInput = { input: deepInput };
	const longValue = `${"x".repeat(LIMITS.maxArgValueChars + 20)}ARG_TAIL_SECRET`;
	const entries = [
		messageEntry("assistant", {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: "call-bounds",
					name: "read",
					arguments: {
						path: "/tmp/file",
						content: longValue,
						values: Array.from({ length: LIMITS.maxArgArrayItems + 20 }, (_, index) => index),
						input: deepInput,
						password: "RAW_ARG_PASSWORD",
						constructor: "DANGEROUS_ARG_SECRET",
					},
				},
				{
					type: "toolCall",
					id: "call-non-object",
					name: "read",
					arguments: ["NOT_AN_OBJECT_ARG_SECRET"],
				},
				{
					type: "toolCall",
					id: "call-too-many-keys",
					name: "read",
					arguments: tooManyArgumentKeys,
				},
			],
		}),
	];
	const projected = projectSessionBranch(entries);
	const blocks = contentBlocks(messageOf(projected[0]));
	const args = asRecord(asToolCallBlock(blocks[0]).arguments);
	assert.equal(args.path, "/tmp/file");
	assert.equal(typeof args.content, "string");
	const contentString = args.content as string;
	assert.ok(contentString.length <= LIMITS.maxArgValueChars);
	assert.ok(contentString.endsWith("…[truncated]"));
	assert.equal(contentString.includes("ARG_TAIL_SECRET"), false);
	const values = asArray(args.values);
	assert.ok(values.length <= LIMITS.maxArgArrayItems);
	assert.equal(values.length, LIMITS.maxArgArrayItems);
	assert.equal(args.password, "[redacted]");
	assert.equal(Object.hasOwn(args, "constructor"), false);
	assert.equal(JSON.stringify(args).includes("DEEP_ARGUMENT_SECRET"), false);
	assert.deepEqual(asToolCallBlock(blocks[1]).arguments, {});
	assert.deepEqual(asToolCallBlock(blocks[2]).arguments, {});
	assertDeepFrozen(projected);
});

test("value-level secret patterns are redacted conservatively without touching ordinary text", () => {
	const cases: Array<{ readonly input: string; readonly secrets: readonly string[] }> = [
		{
			input: "Authorization: Bearer SECRET_BEARER_TOKEN_123",
			secrets: ["SECRET_BEARER_TOKEN_123"],
		},
		{
			input: "api key sk-proj-SECRETAPI1234567890 here",
			secrets: ["sk-proj-SECRETAPI1234567890"],
		},
		{
			input: "github ghp_SECRETGHP1234567890 done",
			secrets: ["ghp_SECRETGHP1234567890"],
		},
		{
			input: "github github_pat_11ABCDEFG0123456789_ABCDEF done",
			secrets: ["github_pat_11ABCDEFG0123456789_ABCDEF"],
		},
		{
			input: "aws AKIAIOSFODNN7EXAMPLE key",
			secrets: ["AKIAIOSFODNN7EXAMPLE"],
		},
		{
			input: "-----BEGIN RSA PRIVATE KEY-----\nMIIBSECRETKEYBODY\n-----END RSA PRIVATE KEY-----",
			secrets: ["MIIBSECRETKEYBODY"],
		},
		{
			input: "api_key=SECRET_API_VALUE token=SECRET_TOKEN_VALUE password=p@ssw0rd_secret secret=SECRET_VALUE",
			secrets: ["SECRET_API_VALUE", "SECRET_TOKEN_VALUE", "p@ssw0rd_secret", "SECRET_VALUE"],
		},
	];
	for (const { input, secrets } of cases) {
		const projected = projectSessionBranch([messageEntry("u", { role: "user", content: input })]);
		const content = messageOf(projected[0]).content;
		assert.equal(typeof content, "string");
		const text = content as string;
		assert.ok(text.includes("[redacted]"), input);
		for (const secret of secrets) assert.equal(text.includes(secret), false, secret);
	}

	const ordinary = "This is ordinary short text: tokenizer, risk-assessment, Bearer of good news, sk-short.";
	const projected = projectSessionBranch([messageEntry("u", { role: "user", content: ordinary })]);
	assert.equal(messageOf(projected[0]).content, ordinary);
});

test("toolResult projects only its typed fields and sanitizes details", () => {
	const entries = [
		messageEntry("ok", {
			role: "toolResult",
			content: [{ type: "text", text: "result text Bearer SECRET_RESULT_BEARER" }],
			toolCallId: "call-1",
			toolName: "read",
			isError: true,
			details: {
				todos: [{ content: "write tests", status: "in_progress" }],
				counts: { pending: 0, inProgress: 1, completed: 0 },
				note: "DETAILS_NOTE_OK",
			},
			command: "FORGED_COMMAND",
			output: "FORGED_OUTPUT",
			exitCode: 2,
			cancelled: true,
			excludeFromContext: false,
			stopReason: "stop",
		}),
		messageEntry("wrong-types", {
			role: "toolResult",
			toolCallId: 5,
			toolName: null,
			isError: false,
			details: "NOT_ASSIGNED_WHEN_WRONG",
		}),
		messageEntry("bad-details", {
			role: "toolResult",
			toolCallId: "call-2",
			toolName: "read",
			details: (() => {
				const cycle: Record<string, unknown> = { leak: "DETAIL_CYCLE_SECRET" };
				cycle.self = cycle;
				return cycle;
			})(),
		}),
	];
	const projected = projectSessionBranch(entries);

	const message = messageOf(projected[0]);
	assert.equal(message.toolCallId, "call-1");
	assert.equal(message.toolName, "read");
	assert.equal(message.isError, true);
	const content = contentBlocks(message);
	assert.equal(content.length, 1);
	assert.equal(asTextBlock(content[0]).text, "result text [redacted]");
	const details = asRecord(message.details);
	assert.deepEqual(details.todos, [{ content: "write tests", status: "in_progress" }]);
	assert.deepEqual(details.counts, { pending: 0, inProgress: 1, completed: 0 });
	assert.equal(details.note, "DETAILS_NOTE_OK");
	for (const forbidden of ["command", "output", "exitCode", "cancelled", "excludeFromContext"]) {
		assert.equal(Object.hasOwn(message, forbidden), false, forbidden);
	}
	for (const forbidden of ["stopReason", "errorMessage"]) {
		assert.equal(Object.hasOwn(message, forbidden), false, forbidden);
	}

	const wrong = messageOf(projected[1]);
	assert.deepEqual(wrong, { role: "toolResult", details: "NOT_ASSIGNED_WHEN_WRONG" });
	assert.equal(Object.hasOwn(wrong, "isError"), false);
	assert.equal(Object.hasOwn(wrong, "toolCallId"), false);
	assert.equal(Object.hasOwn(wrong, "toolName"), false);

	const badDetails = messageOf(projected[2]);
	assert.equal(Object.hasOwn(badDetails, "details"), false);
	assert.equal(JSON.stringify(projected).includes("DETAIL_CYCLE_SECRET"), false);
	assertDeepFrozen(projected);
});

test("custom, custom_message, compaction, context_edit and other entries expose only approved fields", () => {
	const entries = [
		{
			id: "custom-1",
			parentId: null,
			type: "custom",
			timestamp: "2026-01-02T03:04:05.000Z",
			customType: "note",
			data: { label: "ok", secret: "CUSTOM_DATA_SECRET" },
			content: "CUSTOM_FORBIDDEN_CONTENT",
			display: true,
			details: "CUSTOM_FORBIDDEN_DETAILS",
		},
		{
			id: "custom-bad-data",
			parentId: "custom-1",
			type: "custom",
			timestamp: "2026-01-02T03:04:05.000Z",
			customType: "note",
			data: (() => {
				const cycle: Record<string, unknown> = { leak: "CUSTOM_CYCLE_SECRET" };
				cycle.self = cycle;
				return cycle;
			})(),
		},
		{
			id: "custom-bad-type",
			parentId: "custom-1",
			type: "custom",
			customType: 123,
			data: { label: "kept" },
		},
		{
			id: "cm-1",
			parentId: null,
			type: "custom_message",
			timestamp: "2026-01-02T03:04:05.000Z",
			customType: "hidden",
			content: "CUSTOM_MESSAGE_CONTENT_SECRET",
			display: true,
			details: { secret: "CUSTOM_MESSAGE_DETAIL_SECRET" },
			summary: "CUSTOM_MESSAGE_SUMMARY_SECRET",
		},
		{
			id: "comp-1",
			parentId: "cm-1",
			type: "compaction",
			timestamp: "2026-01-02T03:04:05.000Z",
			summary: "COMPACTION_SUMMARY_SECRET",
			firstKeptEntryId: "kept-entry",
			tokensBefore: 100,
			details: { secret: "COMPACTION_DETAIL_SECRET" },
		},
		{
			id: "comp-null",
			parentId: "comp-1",
			type: "compaction",
			timestamp: 12345,
			summary: "COMPACTION_SUMMARY_SECRET_2",
			firstKeptEntryId: null,
		},
		{
			id: "comp-bad",
			parentId: "comp-1",
			type: "compaction",
			firstKeptEntryId: 42,
			summary: "COMPACTION_SUMMARY_SECRET_3",
		},
		{
			id: "edit-1",
			parentId: "comp-bad",
			type: "context_edit",
			timestamp: "2026-01-02T03:04:05.000Z",
			targetId: "target-entry",
			replacement: { content: "CONTEXT_EDIT_REPLACEMENT_SECRET" },
		},
		{
			id: "edit-empty",
			parentId: "edit-1",
			type: "context_edit",
			targetId: "",
			replacement: { content: "CONTEXT_EDIT_REPLACEMENT_SECRET_2" },
		},
		{
			id: "edit-wrong",
			parentId: "edit-1",
			type: "context_edit",
			targetId: 7,
			replacement: null,
		},
		{
			id: "summary-1",
			parentId: null,
			type: "branch_summary",
			timestamp: "2026-01-02T03:04:05.000Z",
			summary: "BRANCH_SUMMARY_SECRET",
			fromId: "from",
			details: { secret: "BRANCH_SUMMARY_DETAIL_SECRET" },
		},
	];
	const projected = projectSessionBranch(entries);
	assert.deepEqual(projected[0], {
		id: "custom-1",
		parentId: null,
		type: "custom",
		timestamp: "2026-01-02T03:04:05.000Z",
		customType: "note",
		data: { label: "ok", secret: "[redacted]" },
	});
	for (const forbidden of ["content", "display", "details"]) {
		assert.equal(Object.hasOwn(projected[0], forbidden), false, forbidden);
	}
	assert.deepEqual(projected[1], {
		id: "custom-bad-data",
		parentId: "custom-1",
		type: "custom",
		timestamp: "2026-01-02T03:04:05.000Z",
		customType: "note",
	});
	assert.deepEqual(projected[2], {
		id: "custom-bad-type",
		parentId: "custom-1",
		type: "custom",
		data: { label: "kept" },
	});

	assert.deepEqual(projected[3], {
		id: "cm-1",
		parentId: null,
		type: "custom_message",
		timestamp: "2026-01-02T03:04:05.000Z",
	});
	for (const forbidden of ["customType", "content", "display", "details", "summary"]) {
		assert.equal(Object.hasOwn(projected[3], forbidden), false, forbidden);
	}

	assert.deepEqual(projected[4], {
		id: "comp-1",
		parentId: "cm-1",
		type: "compaction",
		timestamp: "2026-01-02T03:04:05.000Z",
		firstKeptEntryId: "kept-entry",
	});
	for (const forbidden of ["summary", "tokensBefore", "details"]) {
		assert.equal(Object.hasOwn(projected[4], forbidden), false, forbidden);
	}
	assert.deepEqual(projected[5], {
		id: "comp-null",
		parentId: "comp-1",
		type: "compaction",
		firstKeptEntryId: null,
	});
	assert.deepEqual(projected[6], { id: "comp-bad", parentId: "comp-1", type: "compaction" });
	assert.equal(Object.hasOwn(projected[6], "firstKeptEntryId"), false);

	assert.deepEqual(projected[7], {
		id: "edit-1",
		parentId: "comp-bad",
		type: "context_edit",
		timestamp: "2026-01-02T03:04:05.000Z",
		targetId: "target-entry",
	});
	assert.equal(Object.hasOwn(projected[7], "replacement"), false);
	assert.deepEqual(projected[8], {
		id: "edit-empty",
		parentId: "edit-1",
		type: "context_edit",
	});
	assert.equal(Object.hasOwn(projected[8], "targetId"), false);
	assert.equal(Object.hasOwn(projected[8], "replacement"), false);
	assert.deepEqual(projected[9], { id: "edit-wrong", parentId: "edit-1", type: "context_edit" });
	assert.deepEqual(projected[10], {
		id: "summary-1",
		parentId: null,
		type: "branch_summary",
		timestamp: "2026-01-02T03:04:05.000Z",
	});
	const serialized = JSON.stringify(projected);
	for (const secret of [
		"CUSTOM_DATA_SECRET",
		"CUSTOM_CYCLE_SECRET",
		"CUSTOM_FORBIDDEN_CONTENT",
		"CUSTOM_FORBIDDEN_DETAILS",
		"CUSTOM_MESSAGE_CONTENT_SECRET",
		"CUSTOM_MESSAGE_DETAIL_SECRET",
		"CUSTOM_MESSAGE_SUMMARY_SECRET",
		"COMPACTION_SUMMARY_SECRET",
		"COMPACTION_DETAIL_SECRET",
		"CONTEXT_EDIT_REPLACEMENT_SECRET",
		"BRANCH_SUMMARY_SECRET",
		"BRANCH_SUMMARY_DETAIL_SECRET",
	]) {
		assert.equal(serialized.includes(secret), false, secret);
	}
	assertDeepFrozen(projected);
});

test("bashExecution maps sanitized fields, normalizes exitCode/exclude, and omits excluded payloads", () => {
	const longCommand = `echo ${"c".repeat(LIMITS.maxTextChars + 10)}`;
	const entries = [
		messageEntry("bash-normal", {
			role: "bashExecution",
			content: "BASH_CONTENT_SECRET",
			command: `echo sk-BASHCOMMAND1234567890 ${longCommand}`,
			output: `Bearer SECRET_BASH_OUTPUT ${"o".repeat(LIMITS.maxTextChars + 10)}`,
			exitCode: 2,
			cancelled: false,
			excludeFromContext: false,
			fullOutputPath: "/tmp/FULL_OUTPUT_PATH_SECRET",
			fullOutputError: "FULL_OUTPUT_ERROR_SECRET",
			truncated: true,
			details: { secret: "BASH_DETAILS_SECRET" },
		}),
		messageEntry("bash-null-exit", {
			role: "bashExecution",
			command: "echo ok",
			output: "ok",
			exitCode: null,
			cancelled: true,
		}),
		messageEntry("bash-undefined-exit", {
			role: "bashExecution",
			command: "echo ok",
			exitCode: undefined,
			cancelled: undefined,
			excludeFromContext: undefined,
		}),
		messageEntry("bash-bad-exit", {
			role: "bashExecution",
			command: "echo ok",
			exitCode: 1.5,
			cancelled: "true",
			excludeFromContext: undefined,
		}),
		messageEntry("bash-nan-exit", { role: "bashExecution", command: "echo ok", exitCode: Number.NaN }),
		messageEntry("bash-infinity-exit", {
			role: "bashExecution",
			command: "echo ok",
			exitCode: Number.POSITIVE_INFINITY,
		}),
		messageEntry("bash-string-exit", { role: "bashExecution", command: "echo ok", exitCode: "2" }),
		messageEntry("bash-excluded", {
			role: "bashExecution",
			command: "echo EXCLUDED_COMMAND_SECRET",
			output: "EXCLUDED_OUTPUT_SECRET",
			exitCode: 1,
			cancelled: true,
			excludeFromContext: true,
			fullOutputPath: "EXCLUDED_PATH_SECRET",
		}),
		messageEntry("bash-malformed-string", {
			role: "bashExecution",
			command: "echo MALFORMED_STRING_SECRET",
			output: "MALFORMED_OUTPUT_SECRET",
			exitCode: 1,
			cancelled: false,
			excludeFromContext: "false",
		}),
		messageEntry("bash-malformed-null", {
			role: "bashExecution",
			command: "echo MALFORMED_NULL_SECRET",
			output: "MALFORMED_NULL_OUTPUT_SECRET",
			exitCode: 1,
			excludeFromContext: null,
		}),
		messageEntry("bash-malformed-number", {
			role: "bashExecution",
			command: "echo MALFORMED_NUMBER_SECRET",
			output: "MALFORMED_NUMBER_OUTPUT_SECRET",
			cancelled: true,
			excludeFromContext: 0,
		}),
		messageEntry("bash-malformed-object", {
			role: "bashExecution",
			command: "echo MALFORMED_OBJECT_SECRET",
			output: "MALFORMED_OBJECT_OUTPUT_SECRET",
			excludeFromContext: {},
		}),
		messageEntry("user-spoof", {
			role: "user",
			content: "ok",
			command: "SPOOF_COMMAND_SECRET",
			output: "SPOOF_OUTPUT_SECRET",
			exitCode: 1,
			cancelled: true,
			excludeFromContext: true,
		}),
	];
	const projected = projectSessionBranch(entries);

	const normal = messageOf(projected[0]);
	assert.equal(Object.hasOwn(normal, "content"), false);
	assert.equal(Object.hasOwn(normal, "details"), false);
	assert.equal(typeof normal.command, "string");
	assert.ok((normal.command as string).length <= LIMITS.maxTextChars);
	assert.ok((normal.command as string).endsWith("…[truncated]"));
	assert.equal((normal.command as string).includes("sk-BASHCOMMAND1234567890"), false);
	assert.equal(typeof normal.output, "string");
	assert.ok((normal.output as string).length <= LIMITS.maxTextChars);
	assert.ok((normal.output as string).endsWith("…[truncated]"));
	assert.equal((normal.output as string).includes("SECRET_BASH_OUTPUT"), false);
	assert.equal(normal.exitCode, 2);
	assert.equal(normal.cancelled, false);
	assert.equal(normal.excludeFromContext, false);
	for (const forbidden of ["fullOutputPath", "fullOutputError", "truncated"]) {
		assert.equal(Object.hasOwn(normal, forbidden), false, forbidden);
	}

	const nullExit = messageOf(projected[1]);
	assert.equal(nullExit.exitCode, null);
	assert.equal(nullExit.cancelled, true);
	assert.equal(Object.hasOwn(nullExit, "excludeFromContext"), false);

	const undefinedExit = messageOf(projected[2]);
	assert.equal(Object.hasOwn(undefinedExit, "exitCode"), false);
	assert.equal(Object.hasOwn(undefinedExit, "cancelled"), false);
	assert.equal(Object.hasOwn(undefinedExit, "excludeFromContext"), false);
	assert.equal(undefinedExit.command, "echo ok");

	for (const index of [3, 4, 5, 6]) {
		const message = messageOf(projected[index]);
		assert.equal(Object.hasOwn(message, "exitCode"), false, String(index));
		assert.equal(message.command, "echo ok");
	}
	assert.equal(Object.hasOwn(messageOf(projected[3]), "cancelled"), false);

	for (const index of [7, 8, 9, 10, 11]) {
		const message = messageOf(projected[index]);
		assert.equal(message.excludeFromContext, true, String(index));
		for (const forbidden of ["content", "command", "output", "exitCode", "cancelled", "fullOutputPath"]) {
			assert.equal(Object.hasOwn(message, forbidden), false, `${index}:${forbidden}`);
		}
	}

	const spoof = messageOf(projected[12]);
	assert.deepEqual(spoof, { role: "user", content: "ok" });

	const serialized = JSON.stringify(projected);
	for (const secret of [
		"BASH_CONTENT_SECRET",
		"FULL_OUTPUT_PATH_SECRET",
		"FULL_OUTPUT_ERROR_SECRET",
		"BASH_DETAILS_SECRET",
		"EXCLUDED_COMMAND_SECRET",
		"EXCLUDED_OUTPUT_SECRET",
		"EXCLUDED_PATH_SECRET",
		"MALFORMED_STRING_SECRET",
		"MALFORMED_OUTPUT_SECRET",
		"MALFORMED_NULL_SECRET",
		"MALFORMED_NULL_OUTPUT_SECRET",
		"MALFORMED_NUMBER_SECRET",
		"MALFORMED_NUMBER_OUTPUT_SECRET",
		"MALFORMED_OBJECT_SECRET",
		"MALFORMED_OBJECT_OUTPUT_SECRET",
		"SPOOF_COMMAND_SECRET",
		"SPOOF_OUTPUT_SECRET",
	]) {
		assert.equal(serialized.includes(secret), false, secret);
	}
	assertDeepFrozen(projected);
});

test("details/data snapshots preserve todo structure, redact sensitive keys/values and enforce bounds", () => {
	const todoDetails = {
		todos: [
			{ content: "write projection tests", status: "in_progress" },
			{ content: "run biome check", status: "pending" },
		],
		counts: { pending: 1, inProgress: 1, completed: 0 },
	};
	const sensitiveKeys = [
		"apiKey",
		"api_key",
		"token",
		"accessToken",
		"refreshToken",
		"secret",
		"password",
		"passwd",
		"authorization",
		"cookie",
		"credential",
		"privateKey",
		"API-KEY",
		"access_token",
		"clientSecret",
	];
	const sensitiveData: Record<string, unknown> = {};
	for (const key of sensitiveKeys) sensitiveData[key] = "RAW_SENSITIVE_VALUE";
	sensitiveData.note = "Bearer SECRET_DETAIL_BEARER and sk-DETAILDATA1234567890 and ghp_DETAILGHP1234567890";
	sensitiveData.long = "z".repeat(LIMITS.maxDataStringChars + 20);
	const entries = [
		messageEntry("todo", { role: "toolResult", toolCallId: "c1", toolName: "todo_write", details: todoDetails }),
		messageEntry("sensitive", { role: "toolResult", toolCallId: "c2", toolName: "read", details: sensitiveData }),
		{
			id: "custom-snapshot",
			parentId: null,
			type: "custom",
			customType: "snapshot",
			data: sensitiveData,
		},
	];
	const projected = projectSessionBranch(entries);

	const todoProjected = messageOf(projected[0]);
	assert.deepEqual(todoProjected.details, todoDetails);
	assertDeepFrozen(todoProjected.details);

	for (const index of [1, 2]) {
		const container = index === 1 ? asRecord(messageOf(projected[1]).details) : asRecord(projected[2].data);
		for (const key of sensitiveKeys) assert.equal(container[key], "[redacted]", key);
		assert.equal(container.note, "[redacted] and [redacted] and [redacted]");
		assert.equal(typeof container.long, "string");
		assert.ok((container.long as string).length <= LIMITS.maxDataStringChars);
		assert.ok((container.long as string).endsWith("…[truncated]"));
		assert.equal(JSON.stringify(container).includes("RAW_SENSITIVE_VALUE"), false);
		assert.equal(JSON.stringify(container).includes("DETAIL_BEARER"), false);
		assert.equal(JSON.stringify(container).includes("DETAILGHP"), false);
	}

	const invalidDetails: unknown[] = [
		() => "FUNCTION_DETAIL_SECRET",
		Symbol("SYMBOL_DETAIL_SECRET"),
		10n,
		Number.NaN,
		Number.POSITIVE_INFINITY,
		new (class DetailExample {
			readonly leak = "CLASS_DETAIL_SECRET";
		})(),
		new Date(),
		{ nested: undefined },
		nestedDepth(LIMITS.maxDataDepth),
		objectWithKeys(LIMITS.maxDataKeys + 1),
		Array.from({ length: LIMITS.maxDataArrayItems + 1 }, (_, index) => index),
		JSON.parse('{"__proto__":{"polluted":"PROTO_DETAIL_SECRET"}}'),
		{ constructor: "CONSTRUCTOR_DETAIL_SECRET" },
		{ prototype: "PROTOTYPE_DETAIL_SECRET" },
	];
	for (const [index, details] of invalidDetails.entries()) {
		const withDetails = projectSessionBranch([
			messageEntry(`bad-details-${index}`, {
				role: "toolResult",
				toolCallId: "c",
				toolName: "read",
				details,
			}),
			{
				id: `bad-custom-${index}`,
				parentId: null,
				type: "custom",
				customType: "snapshot",
				data: details,
			},
		]);
		assert.equal(Object.hasOwn(messageOf(withDetails[0]), "details"), false, String(index));
		assert.equal(Object.hasOwn(withDetails[1], "data"), false, String(index));
		assert.equal(JSON.stringify(withDetails).includes("_DETAIL_SECRET"), false, String(index));
		assert.deepEqual(withDetails[1].customType, "snapshot");
		assert.equal(withDetails[1].timestamp, undefined);
	}
	assert.equal(Object.hasOwn(Object.prototype, "polluted"), false);
	assert.throws(() => snapshotCustomEntryData(JSON.parse('{"__proto__":{"polluted":true}}')), Error);
});

test("snapshotCustomEntryData clones/freezes copyable data and rejects uncloneable values", () => {
	assert.equal(snapshotCustomEntryData(undefined), undefined);

	const input = {
		todos: [{ content: "write tests", status: "in_progress" }],
		counts: { pending: 0, inProgress: 1, completed: 0 },
		apiKey: "sk-SNAPSHOTAPI1234567890",
		nested: { message: "Bearer SECRET_SNAPSHOT_BEARER", list: ["safe", { password: "raw-password" }] },
	};
	const snapshot = snapshotCustomEntryData(input);
	const snapshotRecord = asRecord(snapshot);
	assert.deepEqual(snapshotRecord.todos, input.todos);
	assert.deepEqual(snapshotRecord.counts, input.counts);
	assert.equal(snapshotRecord.apiKey, "[redacted]");
	const snapshotNested = asRecord(snapshotRecord.nested);
	assert.equal(snapshotNested.message, "[redacted]");
	const nestedList = asArray(snapshotNested.list);
	assert.equal(nestedList[0], "safe");
	assert.equal(asRecord(nestedList[1]).password, "[redacted]");
	assert.deepEqual(Object.keys(input).sort(), Object.keys(snapshotRecord).sort());
	assertDeepFrozen(snapshot);

	input.todos.push({ content: "mutated", status: "pending" });
	input.counts.pending = 99;
	input.nested.message = "MUTATED_INPUT_MESSAGE";
	input.nested.list.push("mutated");
	assert.deepEqual(snapshotRecord.todos, [{ content: "write tests", status: "in_progress" }]);
	assert.deepEqual(snapshotRecord.counts, { pending: 0, inProgress: 1, completed: 0 });
	assert.equal(asRecord(snapshotRecord.nested).message, "[redacted]");
	assert.equal(asArray(asRecord(snapshotRecord.nested).list).length, 2);

	assert.throws(() => setProperty(snapshotRecord, "apiKey", "changed"), TypeError);
	assert.throws(() => setProperty(snapshotRecord.nested, "message", "changed"), TypeError);
	assert.throws(() => setProperty(asArray(snapshotRecord.todos)[0], "content", "changed"), TypeError);
	assert.throws(() => asArray(asRecord(snapshotRecord.nested).list).push("x"), TypeError);

	const secondSnapshot = snapshotCustomEntryData(input);
	assert.notEqual(secondSnapshot, snapshot);
	const secondRecord = asRecord(secondSnapshot);
	assert.notEqual(secondRecord.nested, snapshotRecord.nested);
	assert.notEqual(secondRecord.todos, snapshotRecord.todos);

	const validAtBoundary = snapshotCustomEntryData(nestedDepth(LIMITS.maxDataDepth - 1));
	assertDeepFrozen(validAtBoundary);

	const cyclic: Record<string, unknown> = { label: "cycle" };
	cyclic.self = cyclic;
	const invalidValues: unknown[] = [
		Number.NaN,
		Number.POSITIVE_INFINITY,
		10n,
		Symbol("symbol"),
		() => 1,
		new Date(),
		new (class Example {
			readonly value = 1;
		})(),
		cyclic,
		{ nested: undefined },
		{ nested: () => 1 },
		{ nested: Symbol("x") },
		{ nested: 1n },
		nestedDepth(LIMITS.maxDataDepth),
		objectWithKeys(LIMITS.maxDataKeys + 1),
		Array.from({ length: LIMITS.maxDataArrayItems + 1 }, (_, index) => index),
		JSON.parse('{"__proto__":{"polluted":true}}'),
		{ constructor: "x" },
		{ prototype: "x" },
	];
	for (const value of invalidValues) {
		assert.throws(() => snapshotCustomEntryData(value), Error);
	}
});

test("projection returns fresh deeply frozen snapshots isolated from input and each other", () => {
	const inputContent = [
		{ type: "text", text: "visible", textSignature: "DROP_SIG" },
		{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "/tmp/a", content: "arg text" } },
	];
	const inputDetails = {
		todos: [{ content: "task", status: "pending" }],
		counts: { pending: 1, inProgress: 0, completed: 0 },
	};
	const inputData = { nested: { list: [1, 2, 3] } };
	const inputMessage: Record<string, unknown> = { role: "assistant", content: inputContent };
	const inputEntry: Record<string, unknown> = {
		id: "entry-1",
		parentId: null,
		type: "message",
		timestamp: "2026-01-02T03:04:05.000Z",
		message: inputMessage,
	};
	const inputCustom: Record<string, unknown> = {
		id: "custom-1",
		parentId: "entry-1",
		type: "custom",
		customType: "data",
		data: inputData,
	};
	const inputToolResultEntry: Record<string, unknown> = messageEntry("tool-1", {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "read",
		content: "result",
		details: inputDetails,
	});

	const first = projectSessionBranch([inputEntry, inputCustom, inputToolResultEntry]);
	const second = projectSessionBranch([inputEntry, inputCustom, inputToolResultEntry]);
	assert.notEqual(first, second);
	assert.notEqual(first[0], second[0]);
	assert.notEqual(first[0].message, second[0].message);
	assert.notEqual(first[0].message?.content, second[0].message?.content);
	const firstBlocks = contentBlocks(messageOf(first[0]));
	const secondBlocks = contentBlocks(messageOf(second[0]));
	assert.notEqual(firstBlocks[0], secondBlocks[0]);
	assert.notEqual(asToolCallBlock(firstBlocks[1]).arguments, asToolCallBlock(secondBlocks[1]).arguments);
	assert.notEqual(first[2].message?.details, second[2].message?.details);
	assert.notEqual(first[1].data, second[1].data);
	assert.notEqual(asRecord(first[1].data).nested, asRecord(second[1].data).nested);
	assertDeepFrozen(first);
	assertDeepFrozen(second);

	asRecord(inputContent[0]).text = "MUTATED_INPUT_TEXT";
	asRecord(asRecord(inputContent[1]).arguments).path = "/tmp/MUTATED_INPUT_PATH";
	const firstInputTodo = asRecord(asArray(inputDetails.todos)[0]);
	firstInputTodo.content = "MUTATED_TODO";
	inputData.nested.list.push(99);

	const firstBlocksAfter = contentBlocks(messageOf(first[0]));
	assert.equal(asTextBlock(firstBlocksAfter[0]).text, "visible");
	assert.equal(asRecord(asToolCallBlock(firstBlocksAfter[1]).arguments).path, "/tmp/a");
	const firstDetailsRecord = asRecord(messageOf(first[2]).details);
	assert.deepEqual(firstDetailsRecord.todos, [{ content: "task", status: "pending" }]);
	assert.deepEqual(asRecord(first[1].data).nested, { list: [1, 2, 3] });

	assert.throws(() => setProperty(first[0], "type", "changed"), TypeError);
	assert.throws(() => setProperty(messageOf(first[0]), "role", "changed"), TypeError);
	assert.throws(() => setProperty(firstBlocksAfter[0], "text", "changed"), TypeError);
	assert.throws(() => setProperty(asToolCallBlock(firstBlocksAfter[1]).arguments, "path", "changed"), TypeError);
	assert.throws(() => setProperty(first[1].data, "nested", {}), TypeError);
	assert.throws(() => setProperty(messageOf(first[2]).details, "todos", []), TypeError);

	assert.equal(first[0].type, "message");
	assert.equal(messageOf(first[0]).role, "assistant");
	assert.equal(asTextBlock(contentBlocks(messageOf(first[0]))[0]).text, "visible");
	assert.deepEqual(asRecord(asRecord(first[1].data).nested).list, [1, 2, 3]);
	assert.equal(JSON.stringify(first).includes("MUTATED"), false);
});

test("every mapped entry copies string timestamps and omits non-string timestamps", () => {
	const entries = [
		{ id: "m", parentId: null, type: "message", timestamp: "TS_MESSAGE", message: { role: "user", content: "x" } },
		{ id: "c", parentId: "m", type: "custom", timestamp: "TS_CUSTOM", customType: "x" },
		{ id: "cm", parentId: "c", type: "custom_message", timestamp: "TS_CM" },
		{ id: "cmp", parentId: "cm", type: "compaction", timestamp: "TS_COMPACTION", firstKeptEntryId: null },
		{ id: "ce", parentId: "cmp", type: "context_edit", timestamp: "TS_EDIT", targetId: "m" },
		{ id: "o", parentId: "ce", type: "other", timestamp: "TS_OTHER" },
		{ id: "n", parentId: null, type: "other", timestamp: 123 },
		{ id: "u", parentId: null, type: "other", timestamp: null },
	];
	const projected = projectSessionBranch(entries);
	assert.deepEqual(
		projected.map((entry) => entry.timestamp),
		["TS_MESSAGE", "TS_CUSTOM", "TS_CM", "TS_COMPACTION", "TS_EDIT", "TS_OTHER", undefined, undefined],
	);
	assert.equal(Object.hasOwn(projected[6], "timestamp"), false);
	assert.equal(Object.hasOwn(projected[7], "timestamp"), false);
});

test("compaction firstKeptEntryId rejects empty/whitespace strings and keeps null/valid ids", () => {
	const projected = projectSessionBranch([
		{ id: "c1", parentId: null, type: "compaction", firstKeptEntryId: "" },
		{ id: "c2", parentId: null, type: "compaction", firstKeptEntryId: "   " },
		{ id: "c3", parentId: null, type: "compaction", firstKeptEntryId: null },
		{ id: "c4", parentId: null, type: "compaction", firstKeptEntryId: "kept-entry" },
	]);
	assert.equal(Object.hasOwn(projected[0], "firstKeptEntryId"), false);
	assert.equal(Object.hasOwn(projected[1], "firstKeptEntryId"), false);
	assert.equal(projected[2].firstKeptEntryId, null);
	assert.equal(projected[3].firstKeptEntryId, "kept-entry");
	assert.equal(Object.hasOwn(projected[3], "summary"), false);
});

test("context_edit targetId rejects empty/whitespace strings", () => {
	const projected = projectSessionBranch([
		{ id: "e1", parentId: null, type: "context_edit", targetId: "" },
		{ id: "e2", parentId: null, type: "context_edit", targetId: "   " },
		{ id: "e3", parentId: null, type: "context_edit", targetId: "target-1" },
	]);
	assert.equal(Object.hasOwn(projected[0], "targetId"), false);
	assert.equal(Object.hasOwn(projected[1], "targetId"), false);
	assert.equal(projected[2].targetId, "target-1");
});

test("value-level redaction preserves surrounding JSON quote style for quoted secrets", () => {
	const input = JSON.stringify({ api_key: "SECRET_TOKEN_VALUE", ok: 1 });
	const projected = JSON.stringify(
		projectSessionBranch([
			{
				id: "e1",
				parentId: null,
				type: "message",
				message: {
					role: "toolResult",
					toolName: "read",
					content: [{ type: "text", text: input }],
				},
			},
		]),
	);
	assert.match(projected, /\\"api_key\\":\\"\[redacted\]\\"/);
	assert.match(projected, /\\"ok\\":1/);
	const parsed = JSON.parse(JSON.parse(projected)[0].message.content[0].text);
	assert.deepEqual(parsed, { api_key: "[redacted]", ok: 1 });
	const singleQuoted = projectSessionBranch([
		{
			id: "e2",
			parentId: null,
			type: "message",
			message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "token='SECRET_X' ok=1" }] },
		},
	]) as any[];
	assert.match(singleQuoted[0].message.content[0].text, /token='\[redacted\]'/);
	const unclosed = projectSessionBranch([
		{
			id: "e3",
			parentId: null,
			type: "message",
			message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: 'api_key="SECRET_X' }] },
		},
	]) as any[];
	assert.doesNotMatch(unclosed[0].message.content[0].text, /SECRET_X/);
});
