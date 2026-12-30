// @ts-nocheck
// Host-neutral compaction feature tests: registration schema/tool contract,
// fail-closed execution paths, turn_start/agent_settled quota reset and dispose cleanup.
// Uses pure in-memory synthetic branches only (no filesystem/session/Pi I/O).

import assert from "node:assert/strict";
import { test } from "node:test";
import { createCompactionFeature } from "../src/feature.ts";
import { assistantMessage, makeEntry, toolResultMessage, userMessage } from "./helpers.ts";

function makeBranch() {
	return [
		makeEntry("message", "u1", null, { message: userMessage("First request alpha-1234 cursor-long-text") }),
		makeEntry("message", "a1", "u1", {
			message: assistantMessage([{ type: "text", text: "Answer beta-5678" }]),
		}),
		makeEntry("message", "t1", "a1", {
			message: toolResultMessage("call_1", "read", "FILE_MARKER_5678 at /data/foo.txt"),
		}),
	];
}

function toolContext(signal) {
	return {
		toolCallId: "recall-call-1",
		sessionId: "session-1",
		cwd: "/tmp/compaction-feature-workspace",
		sandbox: { mode: "none", writableRoots: [] },
		...(signal === undefined ? {} : { signal }),
	};
}

function createHarness({ branch = makeBranch(), sessionOverrides = {}, eventsAvailable = true } = {}) {
	const tools = [];
	const listeners = new Set();
	const effects = {
		sessionWrites: 0,
		sessionSubscribes: 0,
		prompts: 0,
		aborts: 0,
		eventSubscribes: 0,
		commandRegistrations: 0,
	};
	let toolUnsubscribes = 0;
	let eventUnsubscribes = 0;
	const session = {
		id: "session-1",
		cwd: "/tmp/compaction-feature-workspace",
		getBranch: () => branch,
		appendCustomEntry: () => {
			effects.sessionWrites += 1;
			throw new Error("session_recall must never write session entries");
		},
		subscribe: () => {
			effects.sessionSubscribes += 1;
			return () => {};
		},
		prompt: async () => {
			effects.prompts += 1;
		},
		abort: async () => {
			effects.aborts += 1;
		},
		...sessionOverrides,
	};
	const context = {
		session,
		...(eventsAvailable
			? {
					events: {
						subscribe(listener) {
							effects.eventSubscribes += 1;
							listeners.add(listener);
							let active = true;
							return () => {
								if (!active) return;
								active = false;
								listeners.delete(listener);
								eventUnsubscribes += 1;
							};
						},
					},
				}
			: {}),
		tools: {
			register(tool) {
				tools.push(tool);
				let active = true;
				return () => {
					if (!active) return;
					active = false;
					const index = tools.indexOf(tool);
					if (index !== -1) tools.splice(index, 1);
					toolUnsubscribes += 1;
				};
			},
			list: () => tools,
		},
		commands: {
			register() {
				effects.commandRegistrations += 1;
				throw new Error("command registry unavailable in this test harness");
			},
			list: () => [],
		},
		decisions: {
			request: async (request) => ({ requestId: request.requestId, action: "cancel" }),
		},
	};
	return {
		context,
		tools,
		effects,
		branch,
		emit(event) {
			for (const listener of [...listeners]) listener(event);
		},
		get listenerCount() {
			return listeners.size;
		},
		get toolUnsubscribes() {
			return toolUnsubscribes;
		},
		get eventUnsubscribes() {
			return eventUnsubscribes;
		},
	};
}

test("register exposes the session_recall schema and executes read-only search/read", async () => {
	const harness = createHarness();
	const feature = createCompactionFeature();
	assert.equal(feature.id, "compaction");
	feature.register(harness.context);

	assert.equal(harness.tools.length, 1);
	const tool = harness.tools[0];
	assert.equal(tool.name, "session_recall");
	assert.equal(tool.label, "Session recall");
	assert.equal(tool.executionMode, "sequential");
	assert.match(tool.description, /read-only/i);
	assert.match(tool.description, /untrusted/i);
	assert.equal(tool.annotations.readOnlyHint, true);
	assert.equal(tool.annotations.destructiveHint, false);
	assert.equal(tool.annotations.idempotentHint, true);
	assert.equal(tool.annotations.openWorldHint, false);

	const schema = tool.parameters;
	assert.equal(schema.type, "object");
	assert.equal(schema.additionalProperties, false);
	assert.deepEqual(schema.required, ["op"]);
	const properties = schema.properties;
	assert.deepEqual(Object.keys(properties), [
		"op",
		"query",
		"entryId",
		"callId",
		"seq",
		"offset",
		"limit",
		"cursor",
		"caseSensitive",
	]);
	assert.deepEqual(properties.op.anyOf, [
		{ type: "string", const: "search" },
		{ type: "string", const: "read" },
	]);
	for (const key of ["query", "entryId", "callId", "cursor"]) {
		assert.equal(properties[key].type, "string", key);
	}
	for (const key of ["seq", "offset", "limit"]) {
		assert.equal(properties[key].type, "integer", key);
	}
	assert.equal(properties.caseSensitive.type, "boolean");

	const searchResult = await tool.execute(toolContext(), {
		op: "search",
		query: "alpha-1234",
		caseSensitive: true,
	});
	assert.notEqual(searchResult.isError, true);
	assert.equal(searchResult.content.length, 1);
	assert.equal(searchResult.content[0].type, "text");
	const search = JSON.parse(searchResult.content[0].text);
	assert.equal(search.ok, true);
	assert.equal(search.hits.length, 1);
	assert.equal(search.hits[0].entryId, "u1");
	assert.equal(search.untrusted, true);
	assert.equal(search.instructions, false);
	assert.equal(search.authorization, "none");
	assert.equal(searchResult.details.ok, true);
	assert.equal(searchResult.details.untrusted, true);
	assert.equal(JSON.stringify(searchResult.details).includes("alpha-1234"), false);

	const readResult = await tool.execute(toolContext(), { op: "read", entryId: "t1" });
	assert.notEqual(readResult.isError, true);
	const read = JSON.parse(readResult.content[0].text);
	assert.equal(read.ok, true);
	assert.match(read.entry.text, /FILE_MARKER_5678/);
	assert.equal(read.untrusted, true);
	assert.equal(readResult.details.ok, true);
	assert.equal(readResult.details.entryId, "t1");
	assert.equal(JSON.stringify(readResult.details).includes("FILE_MARKER_5678"), false);

	assert.equal(harness.effects.sessionWrites, 0);
	assert.equal(harness.effects.sessionSubscribes, 0);
	assert.equal(harness.effects.prompts, 0);
	assert.equal(harness.effects.aborts, 0);
	assert.equal(harness.effects.commandRegistrations, 0);
	assert.equal(harness.effects.eventSubscribes, 1);
	await feature.dispose?.();
});

test("malformed input, unknown op, missing session API and aborts fail closed without writes", async () => {
	const harness = createHarness();
	const feature = createCompactionFeature();
	feature.register(harness.context);
	const tool = harness.tools[0];
	const branchLength = harness.branch.length;

	const invalidCases = [
		[null, "INVALID_ARGUMENT"],
		[[], "INVALID_ARGUMENT"],
		[{ op: "delete", query: "alpha" }, "INVALID_ARGUMENT"],
		[{ op: "search", query: "alpha", bogus: true }, "INVALID_ARGUMENT"],
		[{ op: "search", query: "alpha", sessionId: "other" }, "FORBIDDEN_PARAMETER"],
		[{ op: "search", query: "alpha", caseSensitive: "yes" }, "INVALID_ARGUMENT"],
		[{ op: "read", entryId: "u1", offset: -1 }, "INVALID_ARGUMENT"],
	];
	for (const [input, expectedCode] of invalidCases) {
		const result = await tool.execute(toolContext(), input);
		assert.equal(result.isError, true, JSON.stringify(input));
		const parsed = JSON.parse(result.content[0].text);
		assert.equal(parsed.ok, false);
		assert.equal(parsed.error.code, expectedCode, JSON.stringify(input));
		assert.equal(parsed.untrusted, true);
	}

	const aborted = await tool.execute(toolContext({ aborted: true }), { op: "search", query: "alpha" });
	assert.equal(aborted.isError, true);
	const abortedJson = JSON.parse(aborted.content[0].text);
	assert.equal(abortedJson.ok, false);
	assert.equal(abortedJson.error.code, "ABORTED");

	assert.equal(harness.branch.length, branchLength);
	assert.equal(harness.effects.sessionWrites, 0);
	assert.equal(harness.effects.prompts, 0);
	assert.equal(harness.effects.aborts, 0);
	await feature.dispose?.();

	const missingApi = createHarness({ sessionOverrides: { getBranch: undefined } });
	const missingFeature = createCompactionFeature();
	missingFeature.register(missingApi.context);
	const missingResult = await missingApi.tools[0].execute(toolContext(), { op: "search", query: "alpha" });
	assert.equal(missingResult.isError, true);
	const missingJson = JSON.parse(missingResult.content[0].text);
	assert.equal(missingJson.ok, false);
	assert.equal(missingJson.error.code, "API_ERROR");
	assert.equal(missingJson.coverage.unavailable, true);
	assert.equal(missingApi.effects.sessionWrites, 0);
	await missingFeature.dispose?.();

	const throwingApi = createHarness({
		sessionOverrides: {
			getBranch: () => {
				throw new Error("boom");
			},
		},
	});
	const throwingFeature = createCompactionFeature();
	throwingFeature.register(throwingApi.context);
	const throwingResult = await throwingApi.tools[0].execute(toolContext(), { op: "search", query: "alpha" });
	assert.equal(throwingResult.isError, true);
	const throwingJson = JSON.parse(throwingResult.content[0].text);
	assert.equal(throwingJson.ok, false);
	assert.equal(throwingJson.error.code, "API_ERROR");
	assert.equal(throwingApi.effects.sessionWrites, 0);
	await throwingFeature.dispose?.();
});

test("turn_start and agent_settled reset the quota and dispose unsubscribes", async () => {
	const harness = createHarness();
	const feature = createCompactionFeature();
	feature.register(harness.context);
	const tool = harness.tools[0];
	assert.equal(harness.effects.eventSubscribes, 1);
	assert.equal(harness.listenerCount, 1);

	for (let i = 0; i < 8; i += 1) {
		const result = await tool.execute(toolContext(), { op: "search", query: "alpha-1234" });
		assert.notEqual(result.isError, true, `call ${i + 1} should fit the per-turn quota`);
	}
	const exceeded = await tool.execute(toolContext(), { op: "search", query: "alpha-1234" });
	assert.equal(exceeded.isError, true);
	const exceededJson = JSON.parse(exceeded.content[0].text);
	assert.equal(exceededJson.ok, false);
	assert.equal(exceededJson.error.code, "QUOTA_EXCEEDED");

	// A non-settled event must not reset the quota.
	harness.emit({ type: "tool_start", toolName: "read", toolCallId: "c1" });
	const stillExceeded = await tool.execute(toolContext(), { op: "search", query: "alpha-1234" });
	assert.equal(stillExceeded.isError, true);
	assert.equal(JSON.parse(stillExceeded.content[0].text).error.code, "QUOTA_EXCEEDED");

	// Both turn_start and agent_settled (compatibility) reset the quota.
	harness.emit({ type: "agent_settled", aborted: false });
	const resetResult = await tool.execute(toolContext(), { op: "search", query: "alpha-1234" });
	assert.notEqual(resetResult.isError, true);
	assert.equal(JSON.parse(resetResult.content[0].text).ok, true);
	for (let i = 0; i < 7; i += 1) {
		const result = await tool.execute(toolContext(), { op: "search", query: "alpha-1234" });
		assert.notEqual(result.isError, true, `post-reset call ${i + 2} should fit the quota`);
	}
	const postResetExceeded = await tool.execute(toolContext(), { op: "search", query: "alpha-1234" });
	assert.equal(postResetExceeded.isError, true);
	assert.equal(JSON.parse(postResetExceeded.content[0].text).error.code, "QUOTA_EXCEEDED");

	harness.emit({ type: "turn_start", turnIndex: 2, origin: "direct-human", generation: 1 });
	const turnResetResult = await tool.execute(toolContext(), { op: "search", query: "alpha-1234" });
	assert.notEqual(turnResetResult.isError, true);
	assert.equal(JSON.parse(turnResetResult.content[0].text).ok, true);

	await feature.dispose?.();
	assert.equal(harness.tools.length, 0);
	assert.equal(harness.listenerCount, 0);
	assert.equal(harness.toolUnsubscribes, 1);
	assert.equal(harness.eventUnsubscribes, 1);
	harness.emit({ type: "agent_settled", aborted: false });
	await feature.dispose?.();
});

test("feature works without an event bus, supports custom id, and fails closed after dispose", async () => {
	const harness = createHarness({ eventsAvailable: false });
	const feature = createCompactionFeature({ id: "compaction-custom" });
	assert.equal(feature.id, "compaction-custom");
	feature.register(harness.context);
	assert.equal(harness.effects.eventSubscribes, 0);
	assert.equal(harness.tools.length, 1);
	const tool = harness.tools[0];

	const ok = await tool.execute(toolContext(), { op: "read", entryId: "u1" });
	assert.notEqual(ok.isError, true);
	assert.equal(JSON.parse(ok.content[0].text).ok, true);

	await feature.dispose?.();
	assert.equal(harness.tools.length, 0);
	const afterDispose = await tool.execute(toolContext(), { op: "read", entryId: "u1" });
	assert.equal(afterDispose.isError, true);
	const afterJson = JSON.parse(afterDispose.content[0].text);
	assert.equal(afterJson.ok, false);
	assert.equal(afterJson.error.code, "API_ERROR");
});

test("subagent-child gate skips registration; re-register after dispose and live session id changes fail closed", async () => {
	const childHarness = createHarness();
	const childFeature = createCompactionFeature({ isSubagentChild: true });
	childFeature.register(childHarness.context);
	assert.equal(childHarness.tools.length, 0);
	assert.equal(childHarness.listenerCount, 0);

	const envChildHarness = createHarness();
	const prevSubagent = process.env.PI_SUBAGENT;
	const prevRole = process.env.PHYSGO_SUBAGENT_ROLE;
	try {
		process.env.PI_SUBAGENT = "1";
		delete process.env.PHYSGO_SUBAGENT_ROLE;
		const envFeature = createCompactionFeature();
		envFeature.register(envChildHarness.context);
		assert.equal(envChildHarness.tools.length, 0);
	} finally {
		if (prevSubagent === undefined) delete process.env.PI_SUBAGENT;
		else process.env.PI_SUBAGENT = prevSubagent;
		if (prevRole === undefined) delete process.env.PHYSGO_SUBAGENT_ROLE;
		else process.env.PHYSGO_SUBAGENT_ROLE = prevRole;
	}

	const harness = createHarness();
	const feature = createCompactionFeature({ isSubagentChild: false });
	feature.register(harness.context);
	const tool = harness.tools[0];
	const page = await tool.execute(toolContext(), { op: "read", entryId: "u1", limit: 1 });
	assert.notEqual(page.isError, true);
	const cursor = JSON.parse(page.content[0].text).nextCursor;
	assert.equal(typeof cursor, "string");
	harness.context.session.id = "session-2";
	const stale = await tool.execute(toolContext(), { op: "read", cursor });
	assert.equal(stale.isError, true);
	if (cursor !== null) {
		assert.equal(JSON.parse(stale.content[0].text).error.code, "CURSOR_INVALID");
	}
	await feature.dispose?.();
	assert.equal(harness.tools.length, 0);

	const againHarness = createHarness();
	feature.register(againHarness.context);
	assert.equal(againHarness.tools.length, 1);
	const again = await againHarness.tools[0].execute(toolContext(), { op: "search", query: "alpha-1234" });
	assert.notEqual(again.isError, true);
	await feature.dispose?.();
});
