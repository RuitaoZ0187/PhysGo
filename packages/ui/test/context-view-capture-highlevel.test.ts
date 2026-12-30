// Synthetic in-memory tests for the migrated context-view capture high-level
// modules. No real home, filesystem, network, model, or extension runtime is used.

import assert from "node:assert/strict";
import { test } from "node:test";

import type { Tool } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
	type ConvertibleCapture,
	convertCapturedRequest,
	type GrammarInputs,
	renderExpectedUnits,
} from "../src/context-view/capture/adjustments.ts";
import { SnapshotBuilder as RealSnapshotBuilder, type SnapshotBuilder } from "../src/context-view/capture/builder.ts";
import { DispatchConfirmer } from "../src/context-view/capture/dispatch.ts";
import {
	type FindModel,
	type GuardModel,
	PayloadGuard,
	type PayloadGuardOptions,
} from "../src/context-view/capture/guard.ts";
import { registerCapture } from "../src/context-view/capture/register.ts";
import {
	type BaselineMessage,
	type CapturedRequest,
	type CaptureInput,
	captureRequest,
	copyRequest,
	detectForcedPrompt,
	resolveForcedPrompt,
} from "../src/context-view/capture/request.ts";
import type { RequestMessage } from "../src/context-view/model-identity.ts";
import type { ProbeView } from "../src/context-view/probe/view.ts";
import type { Dispatch, GuardResult, RequestSnapshot } from "../src/context-view/snapshot.ts";

type AnyRecord = Record<string, any>;

function msg(value: AnyRecord): RequestMessage {
	return value as unknown as RequestMessage;
}

function user(content: unknown, timestamp = 1): RequestMessage {
	return msg({ role: "user", content, timestamp });
}

function assistant(
	content: unknown,
	options: { provider?: string; api?: string; model?: string; stopReason?: string; timestamp?: number } = {},
): RequestMessage {
	return msg({
		role: "assistant",
		content,
		api: options.api ?? "anthropic-messages",
		provider: options.provider ?? "anthropic",
		model: options.model ?? "claude",
		usage: {},
		stopReason: options.stopReason ?? "stop",
		timestamp: options.timestamp ?? 2,
	});
}

function system(content: unknown, options: AnyRecord = {}): RequestMessage {
	return msg({
		role: "system",
		content,
		...options,
		timestamp: options.timestamp ?? 0,
	});
}

function tool(
	name: string,
	description = "",
	parameters: Record<string, unknown> = { type: "object" },
	extra: AnyRecord = {},
): Tool {
	return { name, description, parameters, ...extra } as Tool;
}

function grammarTool(name: string): Tool {
	return tool(
		name,
		"grammar tool",
		{ type: "object", required: ["input"], properties: { input: { type: "string" } } },
		{
			constrainedSampling: {
				type: "grammar",
				variants: { openai_lark: "%start: x", openai_regex: "^x$" },
			},
		},
	);
}

function baselineMsg(entryId: string, message: RequestMessage): BaselineMessage {
	return { entryId, message };
}

function guardModel(overrides: Partial<GuardModel> = {}): GuardModel {
	return {
		provider: "anthropic",
		api: "anthropic-messages",
		id: "claude",
		input: ["text", "image"],
		compat: {},
		...overrides,
	};
}

function probeStub(
	options: { isCurrentRun?: boolean; filter?: (messages: RequestMessage[]) => RequestMessage[] } = {},
) {
	const calls: RequestMessage[][] = [];
	let current = options.isCurrentRun ?? false;
	const view: ProbeView = {
		get isCurrentRun() {
			return current;
		},
		filterMessages(messages) {
			calls.push(messages);
			return (options.filter ?? ((value) => value))(messages);
		},
	};
	return {
		view,
		calls,
		setCurrentRun(value: boolean) {
			current = value;
		},
	};
}

function sessionStub(entries: Array<{ id: string; messages: RequestMessage[] }>, leafId: string | null = "leaf-1") {
	let projectionCalls = 0;
	let leafCalls = 0;
	const sessionManager = {
		buildSessionProjection() {
			projectionCalls++;
			return {
				entries: entries.map(({ id, messages }) => ({ sourceEntry: { id }, messages })),
			};
		},
		getLeafId() {
			leafCalls++;
			return leafId;
		},
	};
	return {
		sessionManager: sessionManager as unknown as CaptureInput["sessionManager"],
		get projectionCalls() {
			return projectionCalls;
		},
		get leafCalls() {
			return leafCalls;
		},
	};
}

function makeCapture(options: {
	id?: number;
	origin?: CaptureInput["origin"];
	messages: RequestMessage[];
	baselineEntries?: Array<{ id: string; messages: RequestMessage[] }>;
	effectivePrompt?: string;
	model?: GuardModel;
	hiddenTools?: readonly string[];
	probe?: CaptureInput["probe"];
	leafId?: string | null;
}): CapturedRequest {
	const session = sessionStub(options.baselineEntries ?? [], options.leafId === undefined ? "leaf-1" : options.leafId);
	return captureRequest({
		id: options.id ?? 1,
		origin: options.origin ?? "real-turn",
		messages: options.messages,
		sessionManager: session.sessionManager,
		effectivePrompt: options.effectivePrompt ?? "Base",
		probe: options.probe ?? probeStub().view,
		requestModel: options.model,
		hiddenTools: options.hiddenTools,
	});
}

function tick(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

async function ticks(count: number): Promise<void> {
	for (let index = 0; index < count; index++) await tick();
}

// ============================================================================
// DispatchConfirmer
// ============================================================================

test("DispatchConfirmer expects, takes once, and clears the waiting request", () => {
	const confirmer = new DispatchConfirmer<number>();
	assert.equal(confirmer.take(), undefined);
	assert.equal(confirmer.expect(1), undefined);
	assert.equal(confirmer.expect(2), 1);
	assert.equal(confirmer.take(), 2);
	assert.equal(confirmer.take(), undefined);
	confirmer.expect(3);
	confirmer.clear();
	assert.equal(confirmer.take(), undefined);
});

// ============================================================================
// request
// ============================================================================

test("captureRequest reads a filtered baseline and copies request state", () => {
	const readTool = tool("read", "Read files");
	const writeTool = tool("write", "Write files");
	const baselineSystem = system("Base prompt", { toolsAdded: [readTool] });
	const baselineUser = user("hello", 5);
	const baselineAssistant = assistant([{ type: "text", text: "old" }], { timestamp: 6 });
	const probeMessage = user("probe", 1);
	const requestRead = structuredClone(readTool);
	const requestWrite = writeTool;
	const requestSystem = system("Base prompt", { toolsAdded: [requestRead] });
	const laterSystem = system("Update", {
		sections: { extra: "Extra" },
		toolsAdded: [requestWrite],
		toolsRemoved: [{ name: "other" }],
	});
	const requestAssistant = assistant([{ type: "text", text: "new" }], { timestamp: 6 });
	const custom = msg({
		role: "custom",
		customType: "note",
		content: "body",
		display: true,
		details: { source: "ext" },
		timestamp: 7,
	});
	const filterCalls: RequestMessage[][] = [];
	const probe = {
		isCurrentRun: false,
		filterMessages(messages: RequestMessage[]) {
			filterCalls.push(messages);
			return messages.filter((message) => message.role !== "user" || message.content !== "probe");
		},
	} as ProbeView;
	const model = guardModel({ input: ["text"], compat: { flag: true } });
	const hidden = ["hidden"];
	const captured = makeCapture({
		id: 7,
		origin: "synthetic-probe",
		messages: [requestSystem, baselineUser, laterSystem, requestAssistant, custom],
		baselineEntries: [
			{ id: "e0", messages: [probeMessage, baselineSystem] },
			{ id: "e1", messages: [baselineUser, baselineAssistant] },
		],
		effectivePrompt: "Base prompt",
		model,
		hiddenTools: hidden,
		probe,
		leafId: "leaf-x",
	});

	assert.equal(filterCalls.length, 2);
	assert.equal(filterCalls[0][0], probeMessage);
	assert.deepEqual(
		captured.baseline.messages.map(({ entryId, message }) => [entryId, message.role]),
		[
			["e0", "system"],
			["e1", "user"],
			["e1", "assistant"],
		],
	);
	assert.equal(captured.baseline.leafId, "leaf-x");
	assert.equal(captured.id, 7);
	assert.equal(captured.origin, "synthetic-probe");
	assert.equal(captured.effectivePrompt, "Base prompt");

	// Equal declarations keep the baseline's own object; changed ones are copied.
	const systemState = captured.system!;
	assert.equal(systemState.toolsAdded![0], readTool);
	assert.notEqual(systemState.toolsAdded![0], requestRead);
	assert.deepEqual(systemState.toolsAdded![1], writeTool);
	assert.notEqual(systemState.toolsAdded![1], requestWrite);
	assert.equal(captured.declarations[0], readTool);
	assert.notEqual(captured.declarations[1], requestWrite);

	assert.equal(captured.systemTexts.length, 2);
	assert.deepEqual(captured.systemTexts[0], {
		position: 0,
		content: "Base prompt",
		toolNames: { added: ["read"], removed: [] },
	});
	assert.deepEqual(captured.systemTexts[1], {
		position: 1,
		content: "Update",
		sections: { extra: "Extra" },
		toolNames: { added: ["write"], removed: ["other"] },
	});
	assert.notEqual(captured.systemTexts[1].sections, (laterSystem as { sections?: unknown }).sections);

	assert.equal(captured.conversation.prefix, 1);
	assert.deepEqual(
		captured.conversation.baseline.map(({ message }) => message),
		[baselineAssistant],
	);
	assert.equal(captured.conversation.request.length, 2);
	assert.notEqual(captured.conversation.request[1], custom);
	assert.deepEqual(captured.conversation.request[1], custom);

	// The model identity and hidden tools are owned copies.
	assert.notEqual(captured.requestModel, model);
	assert.notEqual(captured.requestModel!.input, model.input);
	assert.notEqual(captured.requestModel!.compat, model.compat);
	assert.notEqual(captured.hiddenTools, hidden);
	(model.input as string[]).push("added-later");
	(model.compat as AnyRecord).flag = false;
	hidden.push("later");
	assert.deepEqual(captured.requestModel!.input, ["text"]);
	assert.deepEqual(captured.requestModel!.compat, { flag: true });
	assert.deepEqual(captured.hiddenTools, ["hidden"]);
});

test("captureRequest omits empty hidden tools and absent model metadata", () => {
	const captured = makeCapture({
		messages: [user("hi")],
		effectivePrompt: "",
		hiddenTools: [],
		leafId: null,
	});
	assert.equal("hiddenTools" in captured, false);
	assert.equal("requestModel" in captured, false);
	assert.equal(captured.baseline.leafId, null);
});

test("copyRequest leaves matched ends out of the conversation and clones differing messages", () => {
	const baseline = [baselineMsg("e1", user("same", 1)), baselineMsg("e2", user("old", 2))];
	const request = [user("same", 99), user("new", 3)];
	const copy = copyRequest(baseline, request);
	assert.equal(copy.conversation.prefix, 1);
	assert.deepEqual(
		copy.conversation.baseline.map(({ entryId }) => entryId),
		["e2"],
	);
	assert.equal(copy.conversation.request.length, 1);
	assert.notEqual(copy.conversation.request[0], request[1]);
	assert.equal(copy.system, undefined);
	assert.deepEqual(copy.systemTexts, []);
	assert.deepEqual(copy.declarations, []);

	// An unchanged request has no unmatched middle.
	const unchanged = copyRequest([baselineMsg("e1", user("same", 1))], [user("same", 99)]);
	assert.deepEqual(unchanged.conversation, { prefix: 1, baseline: [], request: [] });

	// A differing message carrying a function cannot be cloned.
	const bad = msg({ role: "custom", customType: "bad", content: "x", display: true, details: () => 1, timestamp: 1 });
	assert.throws(() => copyRequest([], [bad]));
});

test("readBaseline, detectForcedPrompt, and resolveForcedPrompt use the canonical replay", () => {
	const baseline = [baselineMsg("e1", system("Base prompt", { timestamp: 0 }))];
	assert.equal(detectForcedPrompt("Base prompt", baseline), undefined);
	assert.equal(detectForcedPrompt("Forced prompt", baseline), "Forced prompt");
	// An empty effective prompt still differs from a non-empty replay.
	assert.equal(detectForcedPrompt("", baseline), "");
	// An empty baseline replays to an empty prompt.
	assert.equal(detectForcedPrompt("", []), undefined);
	assert.equal(detectForcedPrompt("Forced only", []), "Forced only");

	const replayed = [baselineMsg("e1", system([{ type: "text", text: "Array base" }], { timestamp: 0 }))];
	assert.equal(detectForcedPrompt("Array base", replayed), undefined);
	assert.equal(detectForcedPrompt("other", replayed), "other");

	let reads = 0;
	const slow = {
		effectivePrompt: "Forced",
		baseline: {
			get messages() {
				reads++;
				return baseline;
			},
		},
	};
	assert.equal(resolveForcedPrompt(slow), "Forced");
	assert.equal(resolveForcedPrompt(slow), "Forced");
	assert.equal(reads, 1);

	let emptyReads = 0;
	const empty = {
		effectivePrompt: "Base prompt",
		baseline: {
			get messages() {
				emptyReads++;
				return baseline;
			},
		},
	};
	assert.equal(resolveForcedPrompt(empty), undefined);
	assert.equal(resolveForcedPrompt(empty), undefined);
	assert.equal(emptyReads, 1);
});

// ============================================================================
// builder
// ============================================================================

function builderFixture(options: { id?: number } = {}) {
	const readTool = tool("read", "Read files");
	const writeTool = tool("write", "Write files");
	const baselineSystem = system("Base prompt", { toolsAdded: [readTool] });
	const baselineUser = user("hi", 1);
	const baselineAssistant = assistant([{ type: "text", text: "old answer" }], { timestamp: 2 });
	const requestSystem = system("Base prompt v2", {
		sections: { extra: "Extra section" },
		toolsAdded: [structuredClone(readTool), writeTool],
	});
	const requestAssistant = assistant(
		[
			{ type: "text", text: "new answer" },
			{ type: "thinking", thinking: "internal", thinkingSignature: "abcd" },
		],
		{ timestamp: 2 },
	);
	const custom = msg({
		role: "custom",
		customType: "note",
		content: [
			{ type: "image", data: "AAAA", mimeType: "image/png" },
			{ type: "text", text: "note" },
		],
		display: true,
		details: { source: "ext", reason: "why" },
		timestamp: 3,
	});
	const request = makeCapture({
		id: options.id ?? 1,
		messages: [requestSystem, user("hi", 1), requestAssistant, custom],
		baselineEntries: [
			{ id: "e0", messages: [baselineSystem] },
			{ id: "e1", messages: [baselineUser, baselineAssistant] },
		],
		effectivePrompt: "Base prompt",
		model: guardModel(),
		hiddenTools: ["secret"],
		leafId: "leaf-1",
	});
	return { request, readTool, writeTool };
}

test("SnapshotBuilder publishes a diffed, attributed, and redacted snapshot", async () => {
	const published: RequestSnapshot[] = [];
	const builder = new RealSnapshotBuilder({ publish: (snapshot) => published.push(snapshot) });
	const { request, writeTool } = builderFixture();
	builder.build(request);
	assert.equal(published.length, 0);
	await tick();

	assert.equal(published.length, 1);
	const snapshot = published[0];
	assert.equal(snapshot.id, 1);
	assert.equal(snapshot.origin, "real-turn");
	assert.equal(snapshot.leafId, "leaf-1");
	assert.deepEqual(snapshot.guard, { status: "pending" });
	assert.equal(snapshot.forcedPrompt, undefined);
	assert.deepEqual(snapshot.hiddenTools, ["secret"]);

	assert.deepEqual(snapshot.changes.conversation.length, 2);
	const [modified, added] = snapshot.changes.conversation;
	assert.equal(modified.type, "modified");
	if (modified.type === "modified") {
		assert.equal(modified.entryId, "e1");
		const content = (modified.message as AnyRecord).content as AnyRecord[];
		assert.equal(content[0].type, "text");
		assert.equal(content[0].text, "new answer");
		assert.equal(content[1].thinkingSignature, "****");
		assert.deepEqual(modified.attribution, {});
	}
	assert.equal(added.type, "added");
	if (added.type === "added") {
		const content = (added.message as AnyRecord).content as AnyRecord[];
		assert.equal(content[0].data, "<4B omitted>");
		assert.equal(content[0].mimeType, "image/png");
		assert.deepEqual(added.attribution, {
			customType: "note",
			provenance: { source: "ext", reason: "why" },
		});
	}

	const systemChanges = snapshot.changes.system;
	assert.deepEqual(systemChanges, [
		{ type: "content", text: "Base prompt v2" },
		{ type: "section", name: "extra", text: "Extra section" },
		{ type: "tool", name: "write", declaration: writeTool },
	]);
	builder.release(1);
});

test("SnapshotBuilder holds a guard that settles before the diff and replaces published guards", async () => {
	const published: RequestSnapshot[] = [];
	const builder = new RealSnapshotBuilder({ publish: (snapshot) => published.push(snapshot) });
	const { request } = builderFixture({ id: 10 });
	const earlyGuard: GuardResult = {
		status: "complete",
		dispatch: { provider: "anthropic", api: "anthropic-messages", model: "claude" },
		findings: [],
	};
	builder.build(request);
	builder.settleGuard(10, earlyGuard);
	await tick();
	assert.equal(published.length, 1);
	assert.deepEqual(published[0].guard, earlyGuard);
	builder.release(10);

	const second = builderFixture({ id: 11 }).request;
	builder.build(second);
	await tick();
	assert.equal(published.length, 2);
	assert.deepEqual(published[1].guard, { status: "pending" });
	const updated: GuardResult = {
		status: "incomplete",
		reason: "No dispatch identity was observed for this request.",
	};
	builder.settleGuard(11, updated);
	assert.equal(published.length, 3);
	assert.equal(published[2].id, 11);
	assert.deepEqual(published[2].guard, updated);
	builder.settleGuard(11, earlyGuard);
	assert.equal(published.length, 4);
	assert.deepEqual(published[3].guard, earlyGuard);
	builder.release(11);
	builder.settleGuard(11, updated);
	assert.equal(published.length, 4);
	builder.settleGuard(999, updated);
	assert.equal(published.length, 4);

	// A release before the diff still publishes the pending snapshot, then ignores updates.
	const third = builderFixture({ id: 12 }).request;
	builder.build(third);
	builder.release(12);
	await tick();
	assert.equal(published.length, 5);
	assert.deepEqual(published[4].guard, { status: "pending" });
	builder.settleGuard(12, earlyGuard);
	assert.equal(published.length, 5);
	builder.clear();
});

test("SnapshotBuilder clear cancels scheduled diffs and drops open guards", async () => {
	const published: RequestSnapshot[] = [];
	const builder = new RealSnapshotBuilder({ publish: (snapshot) => published.push(snapshot) });
	builder.build(builderFixture({ id: 20 }).request);
	builder.clear();
	await tick();
	assert.equal(published.length, 0);

	builder.build(builderFixture({ id: 21 }).request);
	await tick();
	assert.equal(published.length, 1);
	builder.clear();
	builder.settleGuard(21, { status: "pending" });
	assert.equal(published.length, 1);
});

test("SnapshotBuilder swallows deferred snapshot failures and reports forced prompts", async () => {
	const published: RequestSnapshot[] = [];
	const builder = new RealSnapshotBuilder({ publish: (snapshot) => published.push(snapshot) });
	const badMessage = msg({
		role: "user",
		content: [{ type: "text", text: "x", extra: 1n }],
		timestamp: 1,
	});
	const bad = makeCapture({ id: 30, messages: [badMessage] });
	builder.build(bad);
	await tick();
	assert.equal(published.length, 0);
	builder.clear();

	const forced = makeCapture({
		id: 31,
		messages: [system("Captured prompt"), user("hi")],
		baselineEntries: [{ id: "e0", messages: [system("Baseline prompt")] }],
		effectivePrompt: "Forced prompt",
	});
	builder.build(forced);
	await tick();
	assert.equal(published.length, 1);
	assert.equal(published[0].id, 31);
	assert.equal(published[0].forcedPrompt, "Forced prompt");
	assert.deepEqual(published[0].changes.system, [{ type: "content", text: "Captured prompt" }]);
	builder.clear();
});

// ============================================================================
// adjustments
// ============================================================================

function convertible(overrides: Partial<ConvertibleCapture> = {}): ConvertibleCapture {
	return {
		systemTexts: [],
		declarations: [],
		conversation: { prefix: 0, baseline: [], request: [] },
		baseline: { messages: [] },
		...overrides,
	};
}

test("convertCapturedRequest blocks images, converts custom messages, and strips payload bytes", () => {
	const current = grammarTool("currentG");
	const declared = grammarTool("declaredG");
	const capture = convertible({
		system: system("Base", {
			sections: { s: "S" },
			toolsAdded: [current],
		}) as unknown as ConvertibleCapture["system"],
		systemTexts: [{ position: 0, content: "Base", sections: { s: "S" } }],
		declarations: [current, declared],
		conversation: {
			prefix: 0,
			baseline: [],
			request: [
				user([
					{ type: "image", data: "AAAA", mimeType: "image/png" },
					{ type: "image", data: "BBBB", mimeType: "image/png" },
					{ type: "text", text: "look" },
				]),
				assistant(
					[
						{ type: "thinking", thinking: "think", thinkingSignature: "abcd" },
						{ type: "text", text: "answer", textSignature: "sig" },
						{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a" }, thoughtSignature: "xyz" },
					],
					{ provider: "anthropic", api: "anthropic-messages", model: "claude" },
				),
				msg({
					role: "custom",
					customType: "note",
					content: [
						{ type: "image", data: "CCCCCCCC", mimeType: "image/png" },
						{ type: "text", text: "note" },
					],
					display: true,
					timestamp: 4,
				}),
			],
		},
	});

	const converted = convertCapturedRequest(capture, { blockImages: true });
	assert.equal(converted.messages.length, 4);
	const [convertedSystem, blockedUser, strippedAssistant, customAsUser] = converted.messages as unknown as AnyRecord[];
	assert.equal(convertedSystem.role, "system");
	assert.equal(convertedSystem.content, "Base");
	assert.deepEqual(convertedSystem.sections, { s: "S" });
	assert.deepEqual(blockedUser.content, [
		{ type: "text", text: "Image reading is disabled." },
		{ type: "text", text: "look" },
	]);
	assert.deepEqual(strippedAssistant.content, [
		{ type: "thinking", thinking: "think", thinkingSignature: "*" },
		{ type: "text", text: "answer" },
		{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a" } },
	]);
	assert.deepEqual(customAsUser.content, [
		{ type: "text", text: "Image reading is disabled." },
		{ type: "text", text: "note" },
	]);

	const unblocked = convertCapturedRequest(capture, { blockImages: false });
	const unblockedUser = unblocked.messages[1] as AnyRecord;
	assert.equal(unblockedUser.content[0].type, "image");
	assert.equal(unblockedUser.content[0].data, "");
	assert.equal(unblockedUser.content[0].mimeType, "image/png");

	const expectedGrammar: GrammarInputs = {
		declared: new Map([
			["currentG", "input"],
			["declaredG", "input"],
		]),
		current: new Map([["currentG", "input"]]),
	};
	assert.deepEqual(converted.grammarInputs, expectedGrammar);
});

test("convertCapturedRequest projects a forced prompt and keeps only current grammar inputs", () => {
	const current = grammarTool("currentG");
	const declared = grammarTool("declaredG");
	const capture = convertible({
		system: system("Ignored", { toolsAdded: [current] }) as unknown as ConvertibleCapture["system"],
		systemTexts: [{ position: 0, content: "Ignored" }],
		declarations: [current, declared],
		conversation: { prefix: 0, baseline: [], request: [user("hi")] },
		forcedPrompt: "Forced only",
	});
	const converted = convertCapturedRequest(capture, { blockImages: false });
	assert.equal(converted.messages.length, 2);
	assert.equal(converted.messages[0].role, "system");
	assert.equal((converted.messages[0] as AnyRecord).content, "Forced only");
	assert.equal(converted.messages[1].role, "user");
	const expected = new Map([["currentG", "input"]]);
	assert.deepEqual(converted.grammarInputs, { declared: expected, current: expected });
});

test("renderExpectedUnits applies image placeholders, blockImages, and tool-result captions", () => {
	const noImageModel = guardModel({ input: ["text"] });
	const imageModel = guardModel({ input: ["text", "image"] });
	const capture = convertible({
		conversation: {
			prefix: 0,
			baseline: [],
			request: [
				user([
					{ type: "image", data: "AAAA", mimeType: "image/png" },
					{ type: "image", data: "BBBB", mimeType: "image/png" },
					{ type: "text", text: "see" },
				]),
				assistant([{ type: "toolCall", id: "call-img", name: "read", arguments: { path: "x" } }], {
					stopReason: "toolUse",
				}),
				msg({
					role: "toolResult",
					toolCallId: "call-img",
					toolName: "read",
					content: [
						{ type: "image", data: "AAAA", mimeType: "image/png" },
						{ type: "image", data: "BBBB", mimeType: "image/png" },
					],
					isError: false,
					timestamp: 3,
				}),
			],
		},
	});
	const noImage = renderExpectedUnits(convertCapturedRequest(capture, { blockImages: false }), noImageModel);
	const noImageUser = noImage.find((unit) => unit.part === "user");
	assert.equal(noImageUser?.text, "(image omitted: model does not support images)\nsee");
	assert.equal(
		noImage.find((unit) => unit.part === "tool-result")?.text,
		"(tool image omitted: model does not support images)",
	);

	const blocked = renderExpectedUnits(convertCapturedRequest(capture, { blockImages: true }), noImageModel);
	assert.equal(blocked.find((unit) => unit.part === "user")?.text, "Image reading is disabled.\nsee");

	const image = renderExpectedUnits(convertCapturedRequest(capture, { blockImages: false }), imageModel);
	assert.equal(image.find((unit) => unit.part === "user")?.text, "see");
	assert.equal(image.find((unit) => unit.part === "tool-result")?.text, "(see attached image)");

	const errorImageCapture = convertible({
		conversation: {
			prefix: 0,
			baseline: [],
			request: [
				assistant([{ type: "toolCall", id: "err-1", name: "read", arguments: {} }], { stopReason: "toolUse" }),
				msg({
					role: "toolResult",
					toolCallId: "err-1",
					toolName: "read",
					content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
					isError: true,
					timestamp: 3,
				}),
			],
		},
	});
	const errorUnits = renderExpectedUnits(
		convertCapturedRequest(errorImageCapture, { blockImages: false }),
		imageModel,
	);
	assert.equal(
		errorUnits.find((unit) => unit.part === "tool-result")?.text,
		"(image attached after the tool results)",
	);
	assert.equal(
		errorUnits.find((unit) => unit.part === "user")?.text,
		"Images from the error result of tool call err-1 (read):",
	);
});

test("renderExpectedUnits filters thinking, orders system updates, and normalizes Anthropic ids", () => {
	const model = guardModel({ input: ["text", "image"], compat: { supportsMidConvoSystemMessages: true } });
	const sameAssistant = assistant(
		[
			{ type: "thinking", thinking: "keeping", thinkingSignature: "sig" },
			{ type: "thinking", thinking: "unsigned", thinkingSignature: "" },
			{ type: "thinking", thinking: "   ", thinkingSignature: "" },
			{ type: "text", text: "visible" },
		],
		{ provider: "anthropic", api: "anthropic-messages", model: "claude", stopReason: "stop" },
	);
	const foreignAssistant = assistant(
		[
			{ type: "thinking", thinking: "foreign thought" },
			{ type: "text", text: "foreign answer" },
		],
		{
			provider: "openai",
			api: "openai-completions",
			model: "gpt",
		},
	);
	const foreignId = `bad id!@#${"x".repeat(70)}`;
	const normalizedId = foreignId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
	const capture = convertible({
		systemTexts: [
			{ position: 0, content: "Base" },
			{ position: 1, content: "Update before assistant" },
			{ position: 6, content: "Update at end" },
		],
		conversation: {
			prefix: 0,
			baseline: [],
			request: [
				user("q1"),
				sameAssistant,
				foreignAssistant,
				assistant([{ type: "toolCall", id: foreignId, name: "read", arguments: {} }], {
					provider: "openai",
					api: "openai-completions",
					model: "gpt",
					stopReason: "toolUse",
				}),
				msg({
					role: "toolResult",
					toolCallId: foreignId,
					toolName: "read",
					content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
					isError: true,
					timestamp: 4,
				}),
				user("q2"),
			],
		},
	});
	const units = renderExpectedUnits(convertCapturedRequest(capture, { blockImages: false }), model);
	assert.deepEqual(
		units.map((unit) => [unit.part, unit.text]),
		[
			["system", "Base"],
			["user", "q1"],
			["system", "Update before assistant"],
			["assistant", "unsigned\nvisible"],
			["assistant", "foreign answer"],
			["tool-call", "{}"],
			["tool-result", "(image attached after the tool results)"],
			["user", `Images from the error result of tool call ${normalizedId} (read):`],
			["user", "q2"],
			["system", "Update at end"],
		],
	);

	const allowEmpty = renderExpectedUnits(convertCapturedRequest(capture, { blockImages: false }), {
		...model,
		compat: { supportsMidConvoSystemMessages: true, allowEmptySignature: true },
	});
	assert.equal(allowEmpty.find((unit) => unit.part === "assistant")?.text, "visible");
});

test("renderExpectedUnits handles OpenAI Completions bridges, thinking, and empty results", () => {
	const model = guardModel({
		provider: "openai",
		api: "openai-completions",
		id: "gpt",
		input: ["text", "image"],
		compat: {
			supportsMidConvoSystemMessages: true,
			requiresAssistantAfterToolResult: true,
			requiresThinkingAsText: true,
		},
	});
	const capture = convertible({
		systemTexts: [
			{ position: 0, content: "Base", sections: { s: "S" } },
			{ position: 1, content: "Update", sections: { s: null } },
		],
		conversation: {
			prefix: 0,
			baseline: [],
			request: [
				user("question"),
				user("midconvo"),
				assistant(
					[
						{ type: "thinking", thinking: "think1" },
						{ type: "thinking", thinking: "think2" },
						{ type: "text", text: "answer" },
						{ type: "toolCall", id: "call-1", name: "read", arguments: {} },
					],
					{
						provider: "openai",
						api: "openai-completions",
						model: "gpt",
						stopReason: "toolUse",
					},
				),
				msg({
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "read",
					content: [],
					isError: false,
					timestamp: 3,
				}),
				user("after"),
			],
		},
	});
	const units = renderExpectedUnits(convertCapturedRequest(capture, { blockImages: false }), model);
	assert.deepEqual(
		units.map((unit) => [unit.part, unit.name ?? "", unit.text]),
		[
			["system", "", "Base\n\nS"],
			["user", "", "question"],
			["system", "", 'Update\n\nRemoved system prompt section "s".'],
			["user", "", "midconvo"],
			["assistant", "", "think1\n\nthink2\nanswer"],
			["tool-call", "read", "{}"],
			["tool-result", "", "(no tool output)"],
			["assistant", "", "I have processed the tool results."],
			["user", "", "after"],
		],
	);

	const noThinkingText = renderExpectedUnits(convertCapturedRequest(capture, { blockImages: false }), {
		...model,
		compat: { supportsMidConvoSystemMessages: true, requiresAssistantAfterToolResult: true },
	});
	assert.ok(noThinkingText.some((unit) => unit.part === "assistant" && unit.text === "answer"));
	assert.ok(noThinkingText.every((unit) => !unit.text.includes("think1")));

	const images = convertible({
		conversation: {
			prefix: 0,
			baseline: [],
			request: [
				assistant(
					[
						{ type: "text", text: "run" },
						{ type: "toolCall", id: "c1", name: "read", arguments: {} },
						{ type: "toolCall", id: "c2", name: "read", arguments: {} },
					],
					{ provider: "openai", api: "openai-completions", model: "gpt", stopReason: "toolUse" },
				),
				msg({
					role: "toolResult",
					toolCallId: "c1",
					toolName: "read",
					content: [],
					isError: false,
					timestamp: 3,
				}),
				msg({
					role: "toolResult",
					toolCallId: "c2",
					toolName: "read",
					content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
					isError: false,
					timestamp: 4,
				}),
				user("after"),
			],
		},
	});
	const imageUnits = renderExpectedUnits(convertCapturedRequest(images, { blockImages: false }), {
		...model,
		compat: { requiresAssistantAfterToolResult: true },
	});
	assert.ok(imageUnits.some((unit) => unit.part === "tool-result" && unit.text === "(no tool output)"));
	assert.ok(imageUnits.some((unit) => unit.part === "tool-result" && unit.text === "(see attached image)"));
	assert.ok(
		imageUnits.some((unit) => unit.part === "assistant" && unit.text === "I have processed the tool results."),
	);
	assert.ok(imageUnits.some((unit) => unit.part === "user" && unit.text === "Attached image(s) from tool result:"));
});

test("renderExpectedUnits handles OpenAI Responses tool notices and image results", () => {
	const model = guardModel({
		provider: "openai",
		api: "openai-responses",
		id: "gpt",
		input: ["text", "image"],
		compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
	});
	const capture = convertible({
		systemTexts: [
			{ position: 0, content: "Base", toolNames: { added: ["a"], removed: [] } },
			{ position: 0, content: "Next", toolNames: { added: ["b"], removed: ["a"] } },
			{ position: 0, content: "Remove", toolNames: { added: [], removed: ["c"] } },
			{ position: 0, content: "Again", toolNames: { added: ["c"], removed: [] } },
		],
		conversation: {
			prefix: 0,
			baseline: [],
			request: [
				user("q"),
				assistant(
					[
						{ type: "thinking", thinking: "hidden" },
						{ type: "text", text: "a1" },
						{ type: "text", text: "a2" },
						{ type: "toolCall", id: "fc", name: "read", arguments: { x: 1 } },
					],
					{ provider: "openai", api: "openai-responses", model: "gpt" },
				),
				msg({
					role: "toolResult",
					toolCallId: "fc",
					toolName: "read",
					content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
					isError: false,
					timestamp: 3,
				}),
			],
		},
	});
	const units = renderExpectedUnits(convertCapturedRequest(capture, { blockImages: false }), model);
	const incremental =
		"This is an incremental tools update. Previously declared tools remain available unless explicitly marked " +
		"unavailable. A tool declared again here is available again, and its latest definition replaces the earlier one.";
	const removal = "The following tools are no longer available. Do not call them:";
	assert.deepEqual(units, [
		{ part: "system", text: "Base" },
		{ part: "system", text: incremental },
		{ part: "system", text: `Next\n${removal}\n- a` },
		{ part: "system", text: `Remove\n${removal}\n- c` },
		{ part: "system", text: `${incremental}\nStill unavailable: a.` },
		{ part: "system", text: "Again" },
		{ part: "user", text: "q" },
		{ part: "assistant", text: "a1" },
		{ part: "assistant", text: "a2" },
		{ part: "tool-call", name: "read", text: '{"x":1}' },
		{ part: "tool-result", text: "" },
	]);
});

test("renderExpectedUnits handles grammar tools, missing tool results, and unknown APIs", () => {
	const current = grammarTool("currentG");
	const declared = grammarTool("declaredG");
	const capture = convertible({
		system: system("Base", { toolsAdded: [current] }) as unknown as ConvertibleCapture["system"],
		systemTexts: [{ position: 0, content: "Base" }],
		declarations: [current, declared],
		conversation: {
			prefix: 0,
			baseline: [],
			request: [
				assistant(
					[
						{ type: "toolCall", id: "c1", name: "declaredG", arguments: { input: "raw-grammar" } },
						{ type: "toolCall", id: "c2", name: "read", arguments: { b: 2, a: 1 } },
					],
					{ provider: "openai", api: "openai-completions", model: "gpt", stopReason: "toolUse" },
				),
			],
		},
	});
	const collapsed = renderExpectedUnits(
		convertCapturedRequest(capture, { blockImages: false }),
		guardModel({
			provider: "openai",
			api: "openai-completions",
			id: "gpt",
			input: ["text"],
			compat: { supportsOpenAIGrammarTools: true },
		}),
	);
	assert.ok(
		collapsed.some(
			(unit) => unit.part === "tool-call" && unit.name === "declaredG" && unit.text === '{"input":"raw-grammar"}',
		),
	);
	const expanded = renderExpectedUnits(
		convertCapturedRequest(capture, { blockImages: false }),
		guardModel({
			provider: "openai",
			api: "openai-completions",
			id: "gpt",
			input: ["text"],
			compat: { supportsMidConvoSystemMessages: true, supportsOpenAIGrammarTools: true },
		}),
	);
	assert.ok(
		expanded.some((unit) => unit.part === "tool-call" && unit.name === "declaredG" && unit.text === "raw-grammar"),
	);
	assert.ok(
		expanded.some((unit) => unit.part === "tool-call" && unit.name === "read" && unit.text === '{"a":1,"b":2}'),
	);
	assert.equal(expanded.filter((unit) => unit.part === "tool-result" && unit.text === "No result provided").length, 2);

	const errorCapture = convertible({
		conversation: {
			prefix: 0,
			baseline: [],
			request: [
				assistant([{ type: "toolCall", id: "c1", name: "read", arguments: {} }], {
					provider: "openai",
					api: "openai-completions",
					model: "gpt",
					stopReason: "error",
				}),
			],
		},
	});
	const dropped = renderExpectedUnits(
		convertCapturedRequest(errorCapture, { blockImages: false }),
		guardModel({ provider: "openai", api: "openai-completions", id: "gpt", input: ["text"] }),
	);
	assert.deepEqual(dropped, []);

	assert.throws(
		() =>
			renderExpectedUnits(convertCapturedRequest(convertible(), { blockImages: false }), {
				...guardModel(),
				api: "unknown-api",
			}),
		/No message rules for the unknown-api API\./,
	);
});

// ============================================================================
// guard
// ============================================================================

function guardCapture(
	options: {
		id?: number;
		model?: GuardModel;
		messages?: RequestMessage[];
		effectivePrompt?: string;
		hiddenTools?: readonly string[];
	} = {},
): CapturedRequest {
	const model = options.model ?? guardModel();
	const messages = options.messages ?? [
		system("Base", { toolsAdded: [tool("read", "Read files"), tool("hidden", "Hidden tool")] }),
		user("hello"),
	];
	return makeCapture({
		id: options.id ?? 1,
		messages,
		baselineEntries: [
			{
				id: "b0",
				messages: [system("Base", { toolsAdded: [tool("read", "Read files"), tool("hidden", "Hidden tool")] })],
			},
		],
		effectivePrompt: options.effectivePrompt ?? "Base",
		model,
		hiddenTools: options.hiddenTools ?? ["hidden"],
	});
}

function guardHarness(options: { blockImages?: () => boolean } = {}) {
	const settled: Array<{ id: number; guard: GuardResult }> = [];
	const released: number[] = [];
	const publisher = {
		settleGuard(id: number, guard: GuardResult) {
			settled.push({ id, guard });
		},
		release(id: number) {
			released.push(id);
		},
	};
	const guardOptions: PayloadGuardOptions = {
		publisher,
		blockImages: options.blockImages ?? (() => false),
	};
	const guard = new PayloadGuard(guardOptions);
	return { guard, settled, released };
}

const anthropicDispatch: Dispatch = {
	provider: "anthropic",
	api: "anthropic-messages",
	model: "claude",
};

const anthropicPayload = {
	system: "Base",
	tools: [{ name: "read", description: "Read files" }],
	messages: [{ role: "user", content: "hello" }],
};

test("PayloadGuard confirms matching physical payloads and reports tool and message findings", async () => {
	const { guard, settled, released } = guardHarness();
	const capture = guardCapture({ id: 1 });
	guard.accept(capture, anthropicPayload);
	await tick();
	assert.equal(settled.length, 1);
	assert.equal(settled[0].id, 1);
	assert.deepEqual(settled[0].guard, {
		status: "complete",
		dispatch: anthropicDispatch,
		findings: [],
	});
	assert.deepEqual(released, []);
	guard.confirm(1, anthropicDispatch, () => undefined);
	await tick();
	assert.deepEqual(released, [1]);

	const changed = guardCapture({ id: 2 });
	guard.accept(changed, {
		system: "Base",
		tools: [
			{ name: "read", description: "Changed read" },
			{ name: "extra", description: "Extra tool" },
		],
		messages: [{ role: "user", content: "hello changed" }],
	});
	await tick();
	const result = settled.at(-1)!.guard;
	assert.equal(result.status, "complete");
	if (result.status === "complete") {
		const findings = result.findings;
		assert.deepEqual(
			findings.map((finding) => [finding.type, finding.change]),
			[
				["payload-tool-change", "modified"],
				["payload-tool-change", "added"],
				["payload-change", "modified"],
			],
		);
		const modifiedTool = findings[0];
		assert.equal(modifiedTool.type, "payload-tool-change");
		if (modifiedTool.type === "payload-tool-change") {
			assert.equal(modifiedTool.name, "read");
			assert.deepEqual(modifiedTool.lines, [
				{ type: "removed", text: "Read files" },
				{ type: "added", text: "Changed read" },
			]);
		}
		const addedTool = findings[1];
		assert.equal(addedTool.type, "payload-tool-change");
		if (addedTool.type === "payload-tool-change") {
			assert.equal(addedTool.name, "extra");
			assert.deepEqual(addedTool.lines, [{ type: "added", text: "Extra tool" }]);
		}
		const modifiedMessage = findings[2];
		assert.equal(modifiedMessage.type, "payload-change");
		if (modifiedMessage.type === "payload-change") {
			assert.equal(modifiedMessage.part, "user");
			assert.deepEqual(modifiedMessage.lines, [
				{ type: "removed", text: "hello" },
				{ type: "added", text: "hello changed" },
			]);
		}
	}
	guard.clear();
});

test("PayloadGuard reports unsupported APIs, malformed payloads, and compared-channel findings", async () => {
	const { guard, settled, released } = guardHarness();
	const unsupportedApi = guardCapture({
		id: 1,
		model: guardModel({ provider: "x", api: "unknown-api", id: "m" }),
		messages: [user("hello")],
		effectivePrompt: "Base",
		hiddenTools: [],
	});
	guard.accept(unsupportedApi, { messages: [{ role: "user", content: "hello" }] });
	guard.confirm(1, { provider: "x", api: "unknown-api", model: "m" }, () => undefined);
	await tick();
	const apiResult = settled.at(-1)!.guard;
	assert.equal(apiResult.status, "incomplete");
	if (apiResult.status === "incomplete") {
		assert.equal(apiResult.reason, "Payloads of the unknown-api API are not compared.");
		assert.deepEqual(apiResult.dispatch, { provider: "x", api: "unknown-api", model: "m" });
	}
	assert.deepEqual(released, [1]);

	const functionPayload = guardCapture({ id: 2 });
	guard.accept(functionPayload, { system: "Base", fn: () => 1 });
	await tick();
	const copyResult = settled.at(-1)!.guard;
	assert.equal(copyResult.status, "incomplete");
	if (copyResult.status === "incomplete") {
		assert.equal(copyResult.reason, "The payload could not be copied as JSON data.");
	}

	const messageShape = guardCapture({ id: 3 });
	guard.accept(messageShape, {
		system: "Base",
		tools: [{ name: "extra", description: "Extra tool" }],
		messages: [{ role: "user", content: [{ type: "unknown-block" }] }],
	});
	await tick();
	const mixedResult = settled.at(-1)!.guard;
	assert.equal(mixedResult.status, "incomplete");
	if (mixedResult.status === "incomplete") {
		assert.equal(mixedResult.reason, "A payload message has a shape the anthropic-messages parser does not know.");
		assert.ok(mixedResult.findings?.some((finding) => finding.type === "payload-tool-change"));
	}

	const noModel = makeCapture({ id: 4, messages: [user("hello")], effectivePrompt: "Base" });
	guard.accept(noModel, anthropicPayload);
	await tick();
	const noModelResult = settled.at(-1)!.guard;
	assert.equal(noModelResult.status, "incomplete");
	if (noModelResult.status === "incomplete") {
		assert.equal(noModelResult.reason, "No model was selected for this request.");
	}
	guard.clear();
});

test("PayloadGuard swaps provisional results on dispatch mismatch and rejects unconfirmed requests", async () => {
	const { guard, settled, released } = guardHarness();
	const capture = guardCapture({ id: 1 });
	guard.accept(capture, anthropicPayload);
	await tick();
	assert.equal(settled.length, 1);
	assert.equal(settled[0].guard.status, "complete");

	guard.confirm(1, { provider: "openai", api: "openai-completions", model: "gpt" }, () => undefined);
	await tick();
	const mismatch = settled.at(-1)!.guard;
	assert.equal(mismatch.status, "incomplete");
	if (mismatch.status === "incomplete") {
		assert.equal(mismatch.reason, "The dispatched provider, API, or model differs from the captured selection.");
		assert.deepEqual(mismatch.dispatch, { provider: "openai", api: "openai-completions", model: "gpt" });
	}
	assert.deepEqual(released, [1]);

	const unconfirmed = guardCapture({ id: 2 });
	guard.accept(unconfirmed, anthropicPayload);
	await tick();
	guard.finishUnconfirmed(2);
	await tick();
	const unconfirmedResult = settled.at(-1)!.guard;
	assert.equal(unconfirmedResult.status, "incomplete");
	if (unconfirmedResult.status === "incomplete") {
		assert.equal(unconfirmedResult.reason, "No dispatch identity was observed for this request.");
	}
	assert.deepEqual(released, [1, 2]);
	guard.finishUnconfirmed(999);
	guard.confirm(999, anthropicDispatch, () => undefined);
	guard.clear();
});

test("PayloadGuard resolves virtual selections once the dispatched model is confirmed", async () => {
	const { guard, settled, released } = guardHarness();
	const virtualModel = guardModel({
		provider: "virtual",
		api: "pi-virtual",
		id: "auto",
		input: ["text", "image"],
		compat: {},
	});
	const capture = guardCapture({ id: 1, model: virtualModel });

	guard.accept(capture, anthropicPayload);
	await tick();
	assert.equal(settled.length, 0);
	guard.confirm(1, anthropicDispatch, (provider, modelId) =>
		provider === "anthropic" && modelId === "claude" ? guardModel() : undefined,
	);
	await tick();
	assert.equal(settled.length, 1);
	assert.deepEqual(settled[0].guard, {
		status: "complete",
		dispatch: anthropicDispatch,
		findings: [],
	});
	assert.deepEqual(released, [1]);

	const missing = guardCapture({ id: 2, model: virtualModel });
	guard.accept(missing, anthropicPayload);
	await tick();
	const findMissing: FindModel = () => undefined;
	guard.confirm(2, anthropicDispatch, findMissing);
	await tick();
	const missingResult = settled.at(-1)!.guard;
	assert.equal(missingResult.status, "incomplete");
	if (missingResult.status === "incomplete") {
		assert.equal(missingResult.reason, "The dispatched model is not registered.");
		assert.deepEqual(missingResult.dispatch, anthropicDispatch);
	}
	assert.deepEqual(released, [1, 2]);

	const wrong = guardCapture({ id: 3, model: virtualModel });
	guard.accept(wrong, anthropicPayload);
	guard.confirm(3, anthropicDispatch, () =>
		guardModel({ provider: "anthropic", api: "anthropic-messages", id: "other" }),
	);
	await tick();
	const wrongResult = settled.at(-1)!.guard;
	assert.equal(wrongResult.status, "incomplete");
	if (wrongResult.status === "incomplete") {
		assert.equal(wrongResult.reason, "The dispatched model is not registered.");
	}
	guard.clear();
});

test("PayloadGuard reads blockImages at accept and clear cancels pending work", async () => {
	let block = true;
	const { guard, settled, released } = guardHarness({ blockImages: () => block });
	const imageCapture = guardCapture({
		id: 1,
		model: guardModel({ input: ["text"] }),
		messages: [user([{ type: "image", data: "AAAA", mimeType: "image/png" }])],
		effectivePrompt: "Base",
		hiddenTools: [],
	});
	guard.accept(imageCapture, {
		system: "",
		messages: [{ role: "user", content: [{ type: "text", text: "Image reading is disabled." }] }],
	});
	block = false;
	await tick();
	assert.equal(settled.length, 1);
	assert.equal(settled[0].guard.status, "complete");
	if (settled[0].guard.status === "complete") assert.deepEqual(settled[0].guard.findings, []);
	guard.clear();

	const placeholderCapture = guardCapture({
		id: 2,
		model: guardModel({ input: ["text"] }),
		messages: [user([{ type: "image", data: "AAAA", mimeType: "image/png" }])],
		effectivePrompt: "Base",
		hiddenTools: [],
	});
	guard.accept(placeholderCapture, {
		system: "",
		messages: [{ role: "user", content: [{ type: "text", text: "(image omitted: model does not support images)" }] }],
	});
	await tick();
	assert.equal(settled.at(-1)!.guard.status, "complete");

	const pending = guardHarness();
	pending.guard.accept(guardCapture({ id: 3 }), anthropicPayload);
	pending.guard.clear();
	await tick();
	assert.equal(pending.settled.length, 0);
	assert.deepEqual(pending.released, []);
	pending.guard.confirm(3, anthropicDispatch, () => undefined);
	await tick();
	assert.equal(pending.settled.length, 0);
	assert.deepEqual(released, []);
	guard.clear();
});

// ============================================================================
// register
// ============================================================================

type Handler = (event: any, ctx: any) => any;

function fakePi(settings: AnyRecord | Error = { images: { blockImages: true } }) {
	const events: string[] = [];
	const handlers = new Map<string, Handler[]>();
	const api = {
		on(event: string, handler: Handler) {
			events.push(event);
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		getSettings() {
			if (settings instanceof Error) throw settings;
			return settings;
		},
	} as unknown as ExtensionAPI;
	return {
		api,
		events,
		emit(event: string, payload: any, ctx?: any) {
			const results: unknown[] = [];
			for (const handler of handlers.get(event) ?? []) results.push(handler(payload, ctx));
			return results;
		},
	};
}

class FakeBuilder {
	public built: CapturedRequest[] = [];
	public settled: Array<{ id: number; guard: GuardResult }> = [];
	public released: number[] = [];
	public cleared = 0;
	public build(request: CapturedRequest): void {
		this.built.push(request);
	}
	public settleGuard(id: number, guard: GuardResult): void {
		this.settled.push({ id, guard });
	}
	public release(id: number): void {
		this.released.push(id);
	}
	public clear(): void {
		this.cleared++;
	}
}

function fakeContext(
	options: {
		hasUI?: boolean;
		messages?: RequestMessage[];
		effectivePrompt?: string;
		model?: GuardModel;
		leafId?: string | null;
		findModel?: FindModel;
	} = {},
) {
	const messages = options.messages ?? [system("Base", { toolsAdded: [tool("read", "Read files")] }), user("hello")];
	const session = sessionStub([{ id: "e0", messages: [system("Base"), user("hello")] }], options.leafId ?? "leaf-1");
	return {
		ctx: {
			hasUI: options.hasUI ?? true,
			sessionManager: session.sessionManager,
			getSystemPrompt: () => options.effectivePrompt ?? "Base",
			model: options.model ?? guardModel(),
			modelRegistry: {
				find: (provider: string, modelId: string) =>
					options.findModel ? options.findModel(provider, modelId) : guardModel(),
			},
		} as unknown as ExtensionContext,
		session,
		messages,
	};
}

test("registerCapture registers Pi lifecycle handlers and skips capture without UI", async () => {
	const pi = fakePi();
	const probe = probeStub();
	const builder = new FakeBuilder();
	registerCapture(pi.api, probe.view, builder as unknown as SnapshotBuilder);
	assert.deepEqual(pi.events, [
		"before_agent_start",
		"context_with_system",
		"cache_warming_decision",
		"before_provider_request",
		"message_start",
		"message_end",
		"agent_settled",
		"session_shutdown",
	]);

	pi.emit(
		"before_agent_start",
		{ type: "before_agent_start", systemPromptOptions: { hiddenTools: ["secret"] } },
		fakeContext().ctx,
	);
	const noUi = fakeContext({ hasUI: false, messages: [user("ignored")] });
	pi.emit("context_with_system", { type: "context_with_system", messages: noUi.messages }, noUi.ctx);
	assert.equal(builder.built.length, 0);
	assert.equal(noUi.session.projectionCalls, 0);
	assert.equal(probe.calls.length, 0);

	const withUi = fakeContext();
	pi.emit("context_with_system", { type: "context_with_system", messages: withUi.messages }, withUi.ctx);
	assert.equal(builder.built.length, 1);
	const captured = builder.built[0];
	assert.equal(captured.id, 1);
	assert.equal(captured.origin, "real-turn");
	assert.deepEqual(captured.hiddenTools, ["secret"]);
	assert.equal(captured.requestModel?.id, "claude");
	assert.equal(captured.baseline.leafId, "leaf-1");
	assert.equal(probe.calls.length, 1);
	assert.equal(withUi.session.projectionCalls, 1);
	assert.equal(withUi.session.leafCalls, 1);

	probe.setCurrentRun(true);
	const synthetic = fakeContext({ leafId: "leaf-2" });
	pi.emit("context_with_system", { type: "context_with_system", messages: synthetic.messages }, synthetic.ctx);
	assert.equal(builder.built.length, 2);
	assert.equal(builder.built[1].origin, "synthetic-probe");
	assert.equal(builder.built[1].id, 2);
	// The previous unpaired capture is settled before the new one starts.
	assert.deepEqual(builder.settled, [
		{
			id: 1,
			guard: { status: "incomplete", reason: "No provider payload was observed for this request." },
		},
	]);
	assert.deepEqual(builder.released, [1]);

	pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, synthetic.ctx);
	assert.equal(builder.cleared, 1);
	await ticks(1);
});

test("registerCapture pairs payloads, confirms dispatch, and settles unpaired captures", async () => {
	const pi = fakePi();
	const probe = probeStub();
	const builder = new FakeBuilder();
	registerCapture(pi.api, probe.view, builder as unknown as SnapshotBuilder);
	const { ctx } = fakeContext();

	const capture = (id: number) => {
		const fixture = fakeContext({ effectivePrompt: "Base" });
		fixture.messages.push(
			msg({ role: "custom", customType: `c${id}`, content: `x${id}`, display: true, timestamp: id }),
		);
		pi.emit("context_with_system", { type: "context_with_system", messages: fixture.messages }, fixture.ctx);
		assert.equal(builder.built.at(-1)!.id, id);
	};

	capture(1);
	pi.emit("before_provider_request", { type: "before_provider_request", payload: anthropicPayload }, ctx);
	pi.emit("message_start", { type: "message_start", message: assistant([{ type: "text", text: "ok" }]) }, ctx);
	await ticks(2);
	assert.equal(builder.settled.length, 1);
	assert.equal(builder.settled[0].id, 1);
	assert.equal(builder.settled[0].guard.status, "complete");
	assert.deepEqual(builder.released, [1]);

	// A message_start with a non-assistant message is ignored.
	capture(2);
	pi.emit("before_provider_request", { type: "before_provider_request", payload: anthropicPayload }, ctx);
	await ticks(1);
	pi.emit("message_start", { type: "message_start", message: user("not assistant") }, ctx);
	pi.emit("message_end", { type: "message_end", message: assistant([{ type: "text", text: "done" }]) }, ctx);
	await ticks(1);
	assert.equal(builder.settled.at(-1)!.id, 2);
	assert.equal(builder.settled.at(-1)!.guard.status, "complete");
	assert.deepEqual(builder.released, [1, 2]);

	// Pairing a new request finishes the previous confirmer as unconfirmed.
	capture(3);
	pi.emit("before_provider_request", { type: "before_provider_request", payload: anthropicPayload }, ctx);
	await ticks(1);
	capture(4);
	pi.emit("before_provider_request", { type: "before_provider_request", payload: anthropicPayload }, ctx);
	await ticks(1);
	const replaced = builder.settled.filter((entry) => entry.id === 3).at(-1)!;
	assert.equal(replaced.guard.status, "incomplete");
	if (replaced.guard.status === "incomplete") {
		assert.equal(replaced.guard.reason, "No dispatch identity was observed for this request.");
	}
	assert.ok(builder.released.includes(3));
	pi.emit("message_end", { type: "message_end", message: assistant([{ type: "text", text: "done" }]) }, ctx);
	await ticks(1);
	assert.equal(builder.settled.filter((entry) => entry.id === 4).at(-1)!.guard.status, "complete");

	// Cache-warm refresh and unpaired settlement.
	capture(5);
	pi.emit("cache_warming_decision", { type: "cache_warming_decision" }, ctx);
	const beforeWarmSettled = builder.settled.length;
	pi.emit(
		"before_provider_request",
		{ type: "before_provider_request", payload: { ...anthropicPayload, max_tokens: 1 } },
		ctx,
	);
	await ticks(1);
	assert.equal(builder.settled.length, beforeWarmSettled);
	pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx);
	const unpaired = builder.settled.at(-1)!;
	assert.equal(unpaired.id, 5);
	assert.deepEqual(unpaired.guard, {
		status: "incomplete",
		reason: "No provider payload was observed for this request.",
	});
	assert.ok(builder.released.includes(5));

	// An unconfirmed paired capture is finished on agent_settled.
	capture(6);
	pi.emit("before_provider_request", { type: "before_provider_request", payload: anthropicPayload }, ctx);
	await ticks(1);
	pi.emit("agent_settled", { type: "agent_settled", aborted: false }, ctx);
	await ticks(1);
	const unconfirmed = builder.settled.filter((entry) => entry.id === 6).at(-1)!;
	assert.equal(unconfirmed.guard.status, "incomplete");
	if (unconfirmed.guard.status === "incomplete") {
		assert.equal(unconfirmed.guard.reason, "No dispatch identity was observed for this request.");
	}
	assert.ok(builder.released.includes(6));

	pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
	assert.equal(builder.cleared, 1);
	await ticks(1);
});

test("registerCapture swallows capture failures, resets hidden tools at shutdown, and tolerates settings errors", async () => {
	const pi = fakePi(new Error("settings unavailable"));
	const probe = probeStub();
	const builder = new FakeBuilder();
	registerCapture(pi.api, probe.view, builder as unknown as SnapshotBuilder);

	pi.emit(
		"before_agent_start",
		{ type: "before_agent_start", systemPromptOptions: { hiddenTools: ["secret"] } },
		fakeContext().ctx,
	);
	const failing = fakeContext({ messages: [] });
	const badMessage = msg({
		role: "custom",
		customType: "bad",
		content: "body",
		display: true,
		details: () => 1,
		timestamp: 5,
	});
	failing.messages.push(badMessage);
	assert.doesNotThrow(() =>
		pi.emit("context_with_system", { type: "context_with_system", messages: failing.messages }, failing.ctx),
	);
	assert.equal(builder.built.length, 0);

	const valid = fakeContext();
	pi.emit("context_with_system", { type: "context_with_system", messages: valid.messages }, valid.ctx);
	assert.equal(builder.built.length, 1);
	assert.deepEqual(builder.built[0].hiddenTools, ["secret"]);

	// Unreadable settings count as blockImages off; pairing still settles.
	pi.emit("before_provider_request", { type: "before_provider_request", payload: anthropicPayload }, valid.ctx);
	await ticks(1);
	assert.equal(builder.settled.at(-1)!.id, 2);
	assert.equal(builder.settled.at(-1)!.guard.status, "complete");

	pi.emit("session_shutdown", { type: "session_shutdown", reason: "reload" }, valid.ctx);
	const afterShutdown = fakeContext();
	pi.emit("context_with_system", { type: "context_with_system", messages: afterShutdown.messages }, afterShutdown.ctx);
	assert.equal(builder.built.at(-1)!.hiddenTools, undefined);
	pi.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, afterShutdown.ctx);
	await ticks(1);
});
