// @ts-nocheck
// Adapter-focused pure/offline tests migrated from the legacy compaction suite
// (step2b-adapter, step2c-segmented, step2l-robustness, t2-provider-offline,
// t3-boundaries, t8-segmented-quality, t9-cost-accounting, compaction-upgrade).
// Pi extension registration, real provider transport, real bundle loading, PTY
// and AgentSession integration are intentionally excluded; the host-neutral
// adapter is exercised directly with synthetic branches, injected mock model
// completion callbacks and read-only sessionManager doubles.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { prepareCompaction } from "../../../coding-agent/src/core/compaction/compaction.ts";
import { cleanupFixture, loadTs, makeFixture } from "./helpers.ts";

const adapter = await loadTs("src/compaction-adapter.ts");
const wc = await loadTs("src/working-checkpoint.ts");
const pi = await import("@earendil-works/pi-coding-agent");

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const MODEL_META = { api: "t2-offline-api", provider: "t2-offline", model: "t2-model" };
const fixtures = [];

after(() => {
	for (const fx of fixtures) cleanupFixture(fx);
});

function fixture(prefix) {
	const fx = makeFixture(prefix);
	fixtures.push(fx);
	return fx;
}

function usage(input = 10, output = 5) {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { ...ZERO_COST },
	};
}

function textOf(content) {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.filter((block) => block?.type === "text")
			.map((block) => block.text)
			.join("");
	}
	return "";
}

function promptOfContext(context) {
	return (context?.messages ?? [])
		.filter((message) => message.role === "user")
		.map((message) => textOf(message.content))
		.join("\n");
}

function safeJsonLength(value) {
	try {
		return JSON.stringify(value ?? "").length;
	} catch {
		return 2000;
	}
}

function estimateMessageTokens(message) {
	if (!message || typeof message !== "object") return 1;
	if (message.role === "toolResult") return 20 + Math.ceil(safeJsonLength(message.content) / 4);
	if (message.role === "assistant") return 20 + Math.ceil(safeJsonLength(message.content) / 4);
	return 10 + Math.ceil(String(message.content ?? "").length / 4);
}

function textTokenEstimator(text) {
	return Math.ceil(String(text ?? "").length / 4);
}

function uniqueStrings(values) {
	return [...new Set(values)];
}

function extractHostMetadata(prompt) {
	const match = /## Host metadata[^\n]*\n+```json\s*([\s\S]*?)```/.exec(prompt);
	assert.ok(match, "prompt must contain host metadata JSON");
	return JSON.parse(match[1]);
}

function buildCheckpointFromPrompt(prompt) {
	const meta = extractHostMetadata(prompt);
	const startSeqs = meta.sourceRanges.map((range) => `seq:${range.startSeq}`);
	const anchors = uniqueStrings(startSeqs.length > 0 ? startSeqs : ["seq:0"]);
	const firstAnchor = anchors[0];
	const checkpoint = {
		...meta,
		uncovered: Array.isArray(meta.uncovered) ? meta.uncovered : [],
		toVerify: Array.isArray(meta.toVerify) ? meta.toVerify : [],
		sections: {
			goalAndConstraints: [
				{
					kind: "user_requirement",
					text: "Preserve supplied user requirements and constraints.",
					anchors: [firstAnchor],
				},
			],
			state: [{ kind: "completed", text: "Completed historical span summarized.", anchors: [] }],
			decisions: [
				{
					kind: "decision",
					text: "Use the derived checkpoint as continuity context only.",
					anchors: [firstAnchor],
				},
			],
			reasoningAndAssumptions: [{ kind: "assumption", text: "No unverified claim is asserted.", anchors: [] }],
			attemptedAndRejected: [{ kind: "attempted", text: "Historical work summarized.", anchors: [firstAnchor] }],
			evidenceAndArtifacts: [
				{ kind: "evidence", text: "Raw span remains available on the branch.", anchors: [firstAnchor] },
			],
			openQuestionsAndNextSteps: [{ kind: "next_step", text: "Continue from the preserved tail.", anchors: [] }],
			rawAnchors: anchors,
		},
	};
	return wc.renderWorkingCheckpoint(checkpoint);
}

function chunkIndexFromPrompt(prompt) {
	const meta = extractHostMetadata(prompt);
	return Number.isInteger(meta?.watermark?.chunkIndex) ? meta.watermark.chunkIndex : 0;
}

function isChunkPrompt(prompt) {
	return prompt.includes("## Segmented chunk context");
}

function isMergePrompt(prompt) {
	return prompt.includes("## Segmented merge task (single merge call)");
}

function buildChunkCheckpoint(prompt) {
	const meta = extractHostMetadata(prompt);
	const range = meta.sourceRanges[0];
	const anchors = uniqueStrings([
		`seq:${range.startSeq}`,
		...(Array.isArray(range.entryIds) && range.entryIds.length > 0 ? [`entry:${range.entryIds[0]}`] : []),
	]);
	const chunkIndex = chunkIndexFromPrompt(prompt);
	const checkpoint = {
		...meta,
		uncovered: [{ reason: `chunk-${chunkIndex + 1}-uncovered` }],
		toVerify: [{ text: `verify chunk ${chunkIndex + 1}`, anchors: [`seq:${range.startSeq}`] }],
		sections: {
			goalAndConstraints: [
				{ kind: "user_requirement", text: `Preserve chunk ${chunkIndex + 1} user requirements.`, anchors },
			],
			state: [{ kind: "completed", text: `Chunk ${chunkIndex + 1} processed.`, anchors: [] }],
			decisions: [{ kind: "decision", text: `Chunk ${chunkIndex + 1} decision.`, anchors }],
			reasoningAndAssumptions: [{ kind: "assumption", text: `Chunk ${chunkIndex + 1} assumption.`, anchors: [] }],
			attemptedAndRejected: [{ kind: "attempted", text: `Chunk ${chunkIndex + 1} attempted work.`, anchors }],
			evidenceAndArtifacts: [{ kind: "evidence", text: `Chunk ${chunkIndex + 1} evidence.`, anchors }],
			openQuestionsAndNextSteps: [
				{ kind: "next_step", text: `Continue after chunk ${chunkIndex + 1}.`, anchors: [] },
			],
			rawAnchors: anchors,
		},
	};
	return wc.renderWorkingCheckpoint(checkpoint);
}

function promptBulletAnchors(prompt) {
	const out = [];
	const re =
		/(?:seq:\d+|entry:[A-Za-z0-9_-]+|call:[A-Za-z0-9_-]+|file:[^\s|[\]<>]+|url:[^\s|[\]<>]+|user:[A-Za-z0-9_-]+)/g;
	for (const m of String(prompt ?? "").matchAll(re)) out.push(m[0]);
	return [...new Set(out)];
}

function buildFinalCheckpoint(prompt) {
	const meta = extractHostMetadata(prompt);
	const startAnchors = meta.sourceRanges.map((range) => `seq:${range.startSeq}`);
	const anchors = uniqueStrings([
		...(startAnchors.length > 0 ? startAnchors : ["seq:0"]),
		...promptBulletAnchors(prompt),
	]);
	const checkpoint = {
		...meta,
		uncovered: Array.isArray(meta.uncovered) ? meta.uncovered : [],
		toVerify: Array.isArray(meta.toVerify) ? meta.toVerify : [],
		sections: {
			goalAndConstraints: [
				{
					kind: "user_requirement",
					text: "Preserve merged segmented user requirements.",
					anchors: [anchors[0]],
				},
			],
			state: [{ kind: "completed", text: "Merged segmented span completed.", anchors: [] }],
			decisions: [{ kind: "decision", text: "Merged segmented decisions.", anchors: [anchors[0]] }],
			reasoningAndAssumptions: [{ kind: "assumption", text: "Merged segmented assumptions.", anchors: [] }],
			attemptedAndRejected: [{ kind: "attempted", text: "Merged segmented attempted work.", anchors: [anchors[0]] }],
			evidenceAndArtifacts: [{ kind: "evidence", text: "Merged segmented evidence.", anchors: [anchors[0]] }],
			openQuestionsAndNextSteps: [{ kind: "next_step", text: "Continue after merged checkpoint.", anchors: [] }],
			rawAnchors: anchors,
		},
	};
	return wc.renderWorkingCheckpoint(checkpoint);
}

function makeFakeSession(
	messages,
	{
		tailIndex = messages.length - 1,
		fileOps = { read: [], written: [], edited: [] },
		sessionId = "fake-adapter-session",
		model = { id: "fake-model", provider: "fake", api: "fake", contextWindow: 50_000 },
	} = {},
) {
	const ids = messages.map((_, index) => `entry-${index}`);
	const branchEntries = messages.map((message, index) => ({
		id: ids[index],
		type: "message",
		parentId: index === 0 ? null : ids[index - 1],
		timestamp: index + 1,
		message,
	}));
	const projectionEntries = messages.map((message, index) => ({
		sourceEntry: {
			id: ids[index],
			type: "message",
			parentId: index === 0 ? null : ids[index - 1],
			timestamp: index + 1,
		},
		messages: [message],
	}));
	assert.notEqual(messages[tailIndex]?.role, "toolResult", "fixture tail must be a non-toolResult entry");
	const readCalls = [];
	const writeCalls = [];
	const sessionManager = {
		getBranch() {
			readCalls.push("getBranch");
			return branchEntries;
		},
		buildSessionProjection() {
			readCalls.push("buildSessionProjection");
			return { entries: projectionEntries };
		},
		getSessionId() {
			readCalls.push("getSessionId");
			return sessionId;
		},
		getLeafId() {
			readCalls.push("getLeafId");
			return ids[ids.length - 1];
		},
	};
	for (const method of [
		"appendMessage",
		"appendCompaction",
		"appendCustomEntry",
		"appendContextEdit",
		"branch",
		"reset",
		"newSession",
	]) {
		sessionManager[method] = (...args) => {
			writeCalls.push({ method, args });
			throw new Error(`read-only sessionManager write method ${method} must not be called`);
		};
	}
	const event = {
		reason: "manual",
		branchEntries,
		preparation: {
			firstKeptEntryId: ids[tailIndex],
			tokensBefore: 5000,
			messagesToSummarize: messages.slice(0, tailIndex),
			turnPrefixMessages: [],
			isSplitTurn: false,
			fileOps,
		},
	};
	const ctx = { model, sessionManager };
	return { event, ctx, ids, readCalls, writeCalls, branchEntries, projectionEntries, sessionManager };
}

function makeReadOnlyWrapper(sm) {
	const readCalls = [];
	const writeCalls = [];
	const wrapper = {
		getBranch() {
			readCalls.push("getBranch");
			return sm.getBranch();
		},
		buildSessionProjection() {
			readCalls.push("buildSessionProjection");
			return sm.buildSessionProjection();
		},
		getSessionId() {
			readCalls.push("getSessionId");
			return sm.getSessionId();
		},
		getLeafId() {
			readCalls.push("getLeafId");
			return sm.getLeafId();
		},
	};
	for (const method of [
		"appendMessage",
		"appendCompaction",
		"appendCustomEntry",
		"appendContextEdit",
		"branch",
		"reset",
		"newSession",
	]) {
		wrapper[method] = (...args) => {
			writeCalls.push({ method, args });
			throw new Error(`read-only sessionManager write method ${method} must not be called`);
		};
	}
	return { wrapper, readCalls, writeCalls };
}

async function runAdapter(messages, options = {}, sessionOptions = {}) {
	const fake = makeFakeSession(messages, sessionOptions);
	const prompts = [];
	const completeCalls = [];
	const { complete: suppliedComplete, ...restOptions } = options;
	const complete =
		suppliedComplete ??
		(async (_model, context, _callOptions) => {
			const prompt = promptOfContext(context);
			prompts.push(prompt);
			return {
				role: "assistant",
				content: [{ type: "text", text: buildCheckpointFromPrompt(prompt) }],
				stopReason: "stop",
				usage: usage(),
			};
		});
	const wrappedComplete = async (model, context, callOptions) => {
		completeCalls.push({ model, context, options: callOptions });
		return await complete(model, context, callOptions);
	};
	const result = await adapter.handleWorkingCheckpointCompaction(fake.event, fake.ctx, {
		enabled: true,
		handledReasons: ["manual"],
		timeoutMs: 3000,
		model: fake.ctx.model,
		estimateMessageTokens,
		estimator: textTokenEstimator,
		minimumNetGainTokens: 0,
		maxOutputTokens: 1024,
		...restOptions,
		complete: wrappedComplete,
	});
	return { result, prompts, completeCalls, ...fake };
}

function simpleMessages() {
	return [
		{ role: "user", content: `USER_ROBUSTNESS_SCOPE ${"U".repeat(2200)}`, timestamp: 1 },
		{
			role: "assistant",
			content: [
				{ type: "text", text: "ASSISTANT_ROBUSTNESS_VISIBLE" },
				{ type: "toolCall", id: "call_robust", name: "read", arguments: { path: "/robust.txt" } },
			],
			timestamp: 2,
		},
		{
			role: "toolResult",
			toolCallId: "call_robust",
			toolName: "read",
			content: [{ type: "text", text: "ROBUST_RESULT key result." }],
			isError: false,
			timestamp: 3,
		},
		{ role: "user", content: "KEEP_TAIL_ROBUST", timestamp: 4 },
	];
}

function segmentedFixtureMessages() {
	return [
		{ role: "user", content: `USER_CHUNK_ZERO ${"U".repeat(320)}`, timestamp: 1 },
		{
			role: "assistant",
			content: [
				{ type: "text", text: "A1_VISIBLE_TOOL_CALLS" },
				{ type: "toolCall", id: "call_r1", name: "read", arguments: { path: "/local/z.txt" } },
				{ type: "toolCall", id: "call_r2", name: "read", arguments: { path: "/local/a.txt" } },
			],
			timestamp: 2,
		},
		{
			role: "toolResult",
			toolCallId: "call_r1",
			toolName: "read",
			content: [{ type: "text", text: `TR1A_RESULT ${"R".repeat(1500)}` }],
			isError: false,
			timestamp: 3,
		},
		{
			role: "toolResult",
			toolCallId: "call_r2",
			toolName: "read",
			content: [{ type: "text", text: `TR1B_RESULT ${"S".repeat(1500)}` }],
			isError: false,
			timestamp: 4,
		},
		{
			role: "assistant",
			content: [
				{ type: "text", text: "A2_VISIBLE_EDIT" },
				{ type: "toolCall", id: "call_edit", name: "edit", arguments: { path: "/local/edit.txt" } },
			],
			timestamp: 5,
		},
		{
			role: "toolResult",
			toolCallId: "call_edit",
			toolName: "edit",
			content: [{ type: "text", text: "TR2_RESULT_EDIT_OK" }],
			isError: false,
			timestamp: 6,
		},
		{ role: "user", content: "KEEP_TAIL_SEGMENTED", timestamp: 7 },
	];
}

function segmentedGroupTokens(messages = segmentedFixtureMessages()) {
	const tokens = messages.map(estimateMessageTokens);
	return {
		G1: tokens[0],
		G2: tokens[1] + tokens[2] + tokens[3],
		G3: tokens[4] + tokens[5],
	};
}

function safePromptOverhead(messages, inputLimitTokens = 12_000, outputReserveTokens = 500) {
	const tokens = messages.map(estimateMessageTokens);
	const total = tokens.reduce((sum, value) => sum + value, 0);
	const maxMsg = Math.max(...tokens);
	const available = Math.min(total - 1, Math.max(maxMsg + 1, maxMsg + Math.floor((total - maxMsg) / 2)));
	return {
		available,
		promptOverhead: Math.max(0, inputLimitTokens - outputReserveTokens - available),
	};
}

function segmentedOptions(messages, mode = "concat", overrides = {}) {
	const isMerge = mode === "merge";
	const outputTokensPerChunk = isMerge ? 700 : 600;
	const finalBudgetTokens = isMerge ? 800 : 1500;
	const { promptOverhead } = safePromptOverhead(messages);
	return {
		enabled: true,
		handledReasons: ["manual"],
		enableSegmented: true,
		timeoutMs: 3000,
		maxOutputTokens: 1024,
		modelBudget: {
			inputLimitTokens: 12_000,
			promptOverheadTokens: promptOverhead,
			metadataOverheadTokens: 0,
			outputReserveTokens: 500,
			fixedWrapperTokens: 0,
			finalBudgetTokens,
			maxOutputTokensPerCall: outputTokensPerChunk,
			estimatedOutputTokensPerChunk: outputTokensPerChunk,
		},
		...overrides,
	};
}

function budgetForAvailableSource(
	availableSourceTokens,
	{ outputTokensPerChunk = 120, finalBudgetTokens = 2000, maxOutputTokensPerCall = outputTokensPerChunk } = {},
) {
	return {
		inputLimitTokens: availableSourceTokens + 5200,
		promptOverheadTokens: 5000,
		metadataOverheadTokens: 0,
		outputReserveTokens: 200,
		fixedWrapperTokens: 0,
		finalBudgetTokens,
		maxOutputTokensPerCall,
		estimatedOutputTokensPerChunk: outputTokensPerChunk,
	};
}

function richConversationMessages({ trailingUser = true } = {}) {
	const messages = [
		{
			role: "user",
			content: `OLD_USER_REQUIREMENT keep constraint alpha and preserve readable output. ${"U".repeat(1400)}`,
			timestamp: 1,
		},
		{
			role: "assistant",
			content: [
				{
					type: "thinking",
					thinking: "VISIBLE_THINKING_MATERIAL analyze with care",
					thinkingSignature: "SIGNED_THINKING_SECRET",
				},
				{
					type: "thinking",
					thinking: "REDACTED_THINKING_SECRET",
					thinkingSignature: "ENCRYPTED_THINKING_SECRET",
					redacted: true,
				},
				{
					type: "text",
					text: `ASSISTANT_VISIBLE_TEXT found initial facts. Authorization: Bearer SECRET_TOKEN_ABC. ${"A".repeat(1400)}`,
					textSignature: "TEXT_SIGNATURE_SECRET",
				},
				{
					type: "toolCall",
					id: "call_read",
					name: "read",
					arguments: { path: "/step2b/read.txt" },
					thoughtSignature: "TOOL_THOUGHT_SIGNATURE_SECRET",
				},
			],
			...MODEL_META,
			usage: usage(200, 10),
			stopReason: "toolUse",
			timestamp: 2,
		},
		{
			role: "toolResult",
			toolCallId: "call_read",
			toolName: "read",
			content: [
				{
					type: "text",
					text: `READ_RESULT_EXCERPT key result; api_key=SECRET_API_VALUE. HEAD_MARKER ${"R".repeat(9000)} TAIL_RESULT_MARKER`,
				},
				{ type: "image", data: "IMAGE_BASE64_SECRET", mimeType: "image/png" },
			],
			isError: false,
			timestamp: 3,
		},
		{
			role: "assistant",
			content: [
				{ type: "text", text: `ASSISTANT_FINAL_VISIBLE edited the target. ${"B".repeat(600)}` },
				{ type: "toolCall", id: "call_edit", name: "edit", arguments: { path: "/step2b/edited.txt" } },
			],
			...MODEL_META,
			usage: usage(150, 10),
			stopReason: "toolUse",
			timestamp: 4,
		},
		{
			role: "toolResult",
			toolCallId: "call_edit",
			toolName: "edit",
			content: [{ type: "text", text: "EDIT_RESULT_OK" }],
			isError: false,
			timestamp: 5,
		},
	];
	if (trailingUser) {
		messages.push({ role: "user", content: "CURRENT_USER_REQUEST keep the final tail intact.", timestamp: 6 });
	}
	return messages;
}

test("adapter source-level single-committer guard, defaults, handledReasons gating and invalid-input cancels", async () => {
	const source = readFileSync(new URL("../src/compaction-adapter.ts", import.meta.url), "utf8");
	for (const forbidden of [
		/\.append(?:Compaction|ContextEdit|Message|Entry)\s*\(/,
		/\bwriteFileSync\b|\bappendFileSync\b|\bunlinkSync\b|\brmSync\b/,
		/\bchild_process\b/,
		/\bfetch\s*\(/,
		/\bregisterCommand\b|\bregisterTool\b/,
		/\bctx\.ui\b|\bctx\.compact\s*\(/,
		/sessionManager\.(?:append|branch|newSession)\s*\(/,
	]) {
		assert.equal(forbidden.test(source), false, `adapter source must not match ${forbidden}`);
	}

	assert.equal(adapter.COMPACTION_ADAPTER_DEFAULTS.enabled, false);
	assert.deepEqual(adapter.COMPACTION_ADAPTER_DEFAULTS.handledReasons, ["manual"]);
	assert.equal(adapter.COMPACTION_ADAPTER_DEFAULTS.enableSegmented, false);
	assert.equal(adapter.COMPACTION_ADAPTER_DEFAULTS.includeThinking, true);
	assert.equal(adapter.COMPACTION_ADAPTER_DEFAULTS.allowSplitTurn, true);
	assert.equal(adapter.COMPACTION_ADAPTER_DEFAULTS.timeoutMs, 300_000);
	assert.equal(adapter.COMPACTION_ADAPTER_DEFAULTS.maxOutputTokens, 16_384);
	assert.equal(adapter.COMPACTION_ADAPTER_DEFAULTS.maxRepairAttempts, 1);
	assert.match(adapter.WORKING_CHECKPOINT_SYSTEM_PROMPT, /structured Working Checkpoint/);
	assert.equal(adapter.COMPACTION_ADAPTER_NOTES.length >= 4, true);
	assert.equal(typeof adapter.createCompactionAdapter, "function");
	assert.equal(adapter.handleSessionBeforeCompact, adapter.handleWorkingCheckpointCompaction);

	const disabled = adapter.createSessionBeforeCompactHandler();
	assert.equal(disabled.options.enabled, false);
	assert.deepEqual(disabled.options.handledReasons, ["manual"]);
	assert.equal(await disabled({ reason: "manual" }, {}), undefined);

	const manualOnly = adapter.createSessionBeforeCompactHandler({ enabled: true });
	assert.equal(manualOnly.options.enabled, true);
	assert.equal(await manualOnly({ reason: "threshold" }, {}), undefined);
	assert.equal(await manualOnly({ reason: "overflow" }, {}), undefined);

	// Unhandled reason intentionally returns undefined so Pi keeps native behavior.
	assert.equal(await adapter.handleWorkingCheckpointCompaction({ reason: "bogus" }, {}, { enabled: true }), undefined);

	// Handled reason with invalid ctx/event/sessionManager fails closed without throwing.
	const invalidContext = await manualOnly({ reason: "manual" }, null);
	assert.equal(invalidContext.cancel, true);
	assert.equal(invalidContext.reason, "invalid-context");
	assert.ok(Array.isArray(invalidContext.diagnostics));
	assert.equal(invalidContext.diagnostics[0].code, "invalid-context");

	const noSessionManager = await adapter.handleWorkingCheckpointCompaction(
		{ reason: "manual" },
		{},
		{ enabled: true, handledReasons: ["manual"] },
	);
	assert.equal(noSessionManager.cancel, true);
	assert.equal(noSessionManager.reason, "session-manager-unavailable");

	const missingSession = await adapter.handleWorkingCheckpointCompaction(
		{ reason: "manual" },
		{},
		{
			enabled: true,
			handledReasons: ["manual"],
		},
	);
	assert.equal(missingSession.reason, "session-manager-unavailable");

	// Diagnostics callbacks must never break the adapter.
	const diagnosticCallbacks = [];
	const cancel = await adapter.handleWorkingCheckpointCompaction({ reason: "manual" }, null, {
		enabled: true,
		handledReasons: ["manual"],
		onDiagnostic: (diagnostic) => {
			diagnosticCallbacks.push(diagnostic);
			throw new Error("diagnostic callback failed");
		},
	});
	assert.equal(cancel.cancel, true);
	assert.equal(diagnosticCallbacks.length, 1);
	assert.equal(diagnosticCallbacks[0].code, "invalid-context");
});

test("adapter rejects malformed preparation, branch/projection mismatches and split-turn tampering before model calls", async () => {
	const messages = simpleMessages();
	const expectCancel = async (label, patch, expectedReason) => {
		const fake = makeFakeSession(messages);
		const event = patch ? patch(fake) : fake.event;
		let completeCalls = 0;
		const result = await adapter.handleWorkingCheckpointCompaction(event, fake.ctx, {
			enabled: true,
			handledReasons: ["manual"],
			timeoutMs: 1000,
			complete: async () => {
				completeCalls += 1;
				throw new Error("model must not be called");
			},
		});
		assert.equal(result?.cancel, true, `${label}: expected cancel result`);
		assert.equal(result.reason, expectedReason, `${label}: ${JSON.stringify(result.diagnostics)}`);
		assert.equal(completeCalls, 0, `${label}: no model call`);
		assert.equal(fake.writeCalls.length, 0, `${label}: no session writes`);
		return result;
	};

	await expectCancel("missing preparation", (f) => ({ ...f.event, preparation: undefined }), "invalid-preparation");
	await expectCancel(
		"empty firstKeptEntryId",
		(f) => ({ ...f.event, preparation: { ...f.event.preparation, firstKeptEntryId: "" } }),
		"invalid-preparation",
	);
	await expectCancel(
		"negative tokensBefore",
		(f) => ({ ...f.event, preparation: { ...f.event.preparation, tokensBefore: -1 } }),
		"invalid-preparation",
	);
	await expectCancel(
		"non-array messagesToSummarize",
		(f) => ({ ...f.event, preparation: { ...f.event.preparation, messagesToSummarize: null } }),
		"invalid-preparation",
	);
	await expectCancel(
		"invalid isSplitTurn",
		(f) => ({ ...f.event, preparation: { ...f.event.preparation, isSplitTurn: "false" } }),
		"invalid-preparation",
	);
	await expectCancel(
		"invalid fileOps",
		(f) => ({ ...f.event, preparation: { ...f.event.preparation, fileOps: { read: "not-array" } } }),
		"file-ops-invalid",
	);
	await expectCancel(
		"missing first kept on branch",
		(f) => ({ ...f.event, preparation: { ...f.event.preparation, firstKeptEntryId: "missing-entry" } }),
		"first-kept-not-on-branch",
	);
	await expectCancel(
		"first kept is toolResult",
		(f) => ({ ...f.event, preparation: { ...f.event.preparation, firstKeptEntryId: f.ids[2] } }),
		"first-kept-tool-result",
	);
	await expectCancel(
		"preparation interval mismatch",
		(f) => ({ ...f.event, preparation: { ...f.event.preparation, messagesToSummarize: [] } }),
		"preparation-interval-mismatch",
	);
	await expectCancel(
		"split-turn mismatch",
		(f) => ({ ...f.event, preparation: { ...f.event.preparation, isSplitTurn: true } }),
		"split-turn-mismatch",
	);
	await expectCancel(
		"branch snapshot mismatch",
		(f) => ({ ...f.event, branchEntries: [{ id: "other-entry", type: "message" }] }),
		"branch-snapshot-mismatch",
	);
	await expectCancel(
		"empty branch entries",
		(f) => ({
			...f.event,
			branchEntries: [],
		}),
		"branch-unavailable",
	);
	await expectCancel(
		"invalid branch entries",
		(f) => ({
			...f.event,
			branchEntries: [{ type: "message" }],
		}),
		"invalid-branch-entries",
	);
	await expectCancel(
		"previous summary mismatch",
		(f) => ({ ...f.event, preparation: { ...f.event.preparation, previousSummary: "stale summary" } }),
		"previous-summary-mismatch",
	);
});

test("adapter busy/pending/abort gates fail closed before model call and abort/timeout/lock release promptly", async () => {
	const messages = simpleMessages();
	for (const [label, options, expectedReason] of [
		["busy", { busy: true }, "busy-or-pending"],
		["streaming", { streaming: true }, "busy-or-pending"],
		["pendingApproval", { pendingApproval: true }, "busy-or-pending"],
		["pendingToolCallIds", { pendingToolCallIds: ["call_x"] }, "busy-or-pending"],
		["isBusy true", { isBusy: () => true }, "busy-or-pending"],
		[
			"isBusy throw",
			{
				isBusy: () => {
					throw new Error("probe failed");
				},
			},
			"busy-or-pending",
		],
	]) {
		const run = await runAdapter(messages, {
			...options,
			complete: async () => {
				throw new Error("busy gate must not call model");
			},
		});
		assert.equal(run.result.cancel, true, label);
		assert.equal(run.result.reason, expectedReason, label);
		assert.equal(run.completeCalls.length, 0, `${label}: no model calls`);
		assert.equal(run.writeCalls.length, 0, `${label}: no session writes`);
	}

	// Pending queued messages gate before model call.
	{
		const fake = makeFakeSession(messages);
		fake.ctx.hasPendingMessages = () => true;
		let calls = 0;
		const result = await adapter.handleWorkingCheckpointCompaction(fake.event, fake.ctx, {
			enabled: true,
			handledReasons: ["manual"],
			complete: async () => {
				calls += 1;
				throw new Error("must not call");
			},
		});
		assert.equal(result.reason, "pending-messages");
		assert.equal(calls, 0);
		assert.equal(fake.writeCalls.length, 0);
	}

	// Pre-aborted signal cancels before any model call.
	{
		const fake = makeFakeSession(messages);
		const controller = new AbortController();
		controller.abort();
		fake.event.signal = controller.signal;
		let calls = 0;
		const result = await adapter.handleWorkingCheckpointCompaction(fake.event, fake.ctx, {
			enabled: true,
			handledReasons: ["manual"],
			complete: async () => {
				calls += 1;
				return { role: "assistant", content: [{ type: "text", text: "no" }], stopReason: "stop" };
			},
		});
		assert.equal(result.cancel, true);
		assert.equal(result.reason, "aborted");
		assert.equal(calls, 0);
	}

	// Timeout: complete never settles; adapter races its timer and cancels promptly, then releases lock.
	{
		const fake = makeFakeSession(messages);
		const start = Date.now();
		let calls = 0;
		const result = await adapter.handleWorkingCheckpointCompaction(fake.event, fake.ctx, {
			enabled: true,
			handledReasons: ["manual"],
			timeoutMs: 30,
			model: fake.ctx.model,
			estimateMessageTokens,
			estimator: textTokenEstimator,
			minimumNetGainTokens: 0,
			maxOutputTokens: 1024,
			complete: async () => {
				calls += 1;
				return await new Promise(() => {});
			},
		});
		const elapsed = Date.now() - start;
		assert.equal(result.cancel, true);
		assert.equal(result.reason, "timeout");
		assert.equal(calls, 1);
		assert.ok(elapsed < 1000, `timeout should settle promptly (took ${elapsed}ms)`);
		assert.equal(fake.writeCalls.length, 0);

		// Lock was released by finally; same session can run again.
		const retry = await adapter.handleWorkingCheckpointCompaction(fake.event, fake.ctx, {
			enabled: true,
			handledReasons: ["manual"],
			timeoutMs: 1000,
			complete: async (_model, context) => ({
				role: "assistant",
				content: [{ type: "text", text: buildCheckpointFromPrompt(promptOfContext(context)) }],
				stopReason: "stop",
				usage: usage(),
			}),
			estimateMessageTokens,
			estimator: textTokenEstimator,
			minimumNetGainTokens: 0,
			maxOutputTokens: 1024,
		});
		assert.equal(retry.cancel, undefined, JSON.stringify(retry.diagnostics));
	}

	// Abort race + overlapping-session lock: model promise ignores signal; abort cancels,
	// overlapping invocation is rejected with "locked" without another model call, and
	// the lock clears after settlement.
	{
		const fake = makeFakeSession(messages);
		const controller = new AbortController();
		fake.event.signal = controller.signal;
		let enteredResolve = null;
		const entered = new Promise((resolve) => {
			enteredResolve = resolve;
		});
		let completeSignal = null;
		let calls = 0;
		const options = {
			enabled: true,
			handledReasons: ["manual"],
			timeoutMs: 60_000,
			model: fake.ctx.model,
			estimateMessageTokens,
			estimator: textTokenEstimator,
			minimumNetGainTokens: 0,
			maxOutputTokens: 1024,
			complete: async (_model, _context, callOptions) => {
				calls += 1;
				completeSignal = callOptions.signal;
				enteredResolve();
				return await new Promise(() => {});
			},
		};
		const pending = adapter.handleWorkingCheckpointCompaction(fake.event, fake.ctx, options);
		await entered;
		assert.equal(calls, 1);
		const overlapping = await adapter.handleWorkingCheckpointCompaction(fake.event, fake.ctx, options);
		assert.equal(overlapping.cancel, true);
		assert.equal(overlapping.reason, "locked");
		assert.equal(calls, 1, "locked invocation must not issue a second model call");
		const startAbort = Date.now();
		controller.abort();
		const result = await pending;
		const elapsed = Date.now() - startAbort;
		assert.equal(result.cancel, true);
		assert.equal(result.reason, "aborted");
		assert.ok(elapsed < 1000, `abort should settle promptly (took ${elapsed}ms)`);
		assert.equal(completeSignal?.aborted, true, "adapter local signal must be aborted on external abort");
		assert.equal(fake.writeCalls.length, 0);
	}

	// Custom sessionLocks map is cleaned on cancel so no stale lock remains.
	{
		const fake = makeFakeSession(messages);
		const sessionLocks = new Map();
		const result = await adapter.handleWorkingCheckpointCompaction(fake.event, fake.ctx, {
			enabled: true,
			handledReasons: ["manual"],
			sessionLocks,
			busy: true,
		});
		assert.equal(result.reason, "busy-or-pending");
		assert.equal(sessionLocks.size, 0, "busy failures happen before lock or clean it up");
	}
});

test("adapter single-span manual success: validated checkpoint, read-only sessionManager, projection materials and result structure", async () => {
	const messages = richConversationMessages({ trailingUser: true });
	const fake = makeFakeSession(messages, {
		fileOps: {
			read: ["/step2b/read.txt"],
			written: [],
			edited: ["/step2b/edited.txt"],
		},
	});
	const branchSnapshot = JSON.stringify(fake.branchEntries);
	const projectionSnapshot = JSON.stringify(fake.projectionEntries);
	let capturedPrompt = "";
	const capturedCalls = [];
	const result = await adapter.handleWorkingCheckpointCompaction(fake.event, fake.ctx, {
		enabled: true,
		handledReasons: ["manual"],
		includeThinking: true,
		checkpointId: "wc-step2b-manual",
		timeoutMs: 3000,
		maxOutputTokens: 1024,
		focus: "MANUAL_FOCUS preserve constraints",
		model: fake.ctx.model,
		estimateMessageTokens,
		estimator: textTokenEstimator,
		minimumNetGainTokens: 0,
		complete: async (_model, context, options) => {
			capturedPrompt = promptOfContext(context);
			capturedCalls.push({ context, options });
			return {
				role: "assistant",
				content: [{ type: "text", text: buildCheckpointFromPrompt(capturedPrompt) }],
				stopReason: "stop",
				usage: usage(123, 45),
			};
		},
	});

	assert.equal(result.cancel, undefined, JSON.stringify(result.diagnostics));
	assert.equal(capturedCalls.length, 1, "exactly one adapter model call");
	assert.match(capturedPrompt, /You are producing one generic, structured Working Checkpoint/);
	assert.match(capturedPrompt, /MANUAL_FOCUS preserve constraints/);
	for (const expected of [
		"OLD_USER_REQUIREMENT",
		"constraint alpha",
		"ASSISTANT_VISIBLE_TEXT",
		"VISIBLE_THINKING_MATERIAL",
		"READ_RESULT_EXCERPT",
		"EDIT_RESULT_OK",
		"File read during span: /step2b/read.txt",
		"File modified during span: /step2b/edited.txt",
		"[REDACTED]",
		"non-text block(s) omitted",
		"[truncated",
	]) {
		assert.ok(capturedPrompt.includes(expected), `prompt should include ${expected}`);
	}
	for (const secret of [
		"SIGNED_THINKING_SECRET",
		"ENCRYPTED_THINKING_SECRET",
		"REDACTED_THINKING_SECRET",
		"TEXT_SIGNATURE_SECRET",
		"TOOL_THOUGHT_SIGNATURE_SECRET",
		"SECRET_TOKEN_ABC",
		"SECRET_API_VALUE",
		"IMAGE_BASE64_SECRET",
	]) {
		assert.equal(capturedPrompt.includes(secret), false, `prompt must not include ${secret}`);
	}
	assert.equal(capturedPrompt.includes("HEAD_MARKER"), true, "over-threshold tool result keeps the head text");
	assert.equal(capturedPrompt.includes("TAIL_RESULT_MARKER"), true, "over-threshold tool result keeps the tail text");
	assert.match(capturedPrompt, /Tool result \(tool=read, call=call_read, isError=false\):/);
	assert.match(capturedPrompt, /…\[truncated \d+ of \d+ chars\]…/);
	assert.equal(
		capturedPrompt.includes("R".repeat(5000)),
		false,
		"middle of long tool result is pruned by head/tail pruner",
	);

	const prep = fake.event.preparation;
	assert.equal(result.compaction.firstKeptEntryId, prep.firstKeptEntryId);
	assert.equal(result.compaction.tokensBefore, prep.tokensBefore);
	assert.equal(result.compaction.usage.input, 123);
	assert.equal(result.compaction.usage.output, 45);
	assert.equal(result.compaction.usage.totalTokens, 168);
	assert.ok(result.compaction.summary.startsWith(wc.WORKING_CHECKPOINT_MARKER));
	const parsed = wc.parseWorkingCheckpoint(result.compaction.summary);
	assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
	assert.equal(parsed.value.checkpointId, "wc-step2b-manual");
	assert.equal(parsed.value.sourceRanges.length, 1);

	const details = result.compaction.details;
	assert.equal(details.schemaVersion, wc.WORKING_CHECKPOINT_SCHEMA_VERSION);
	assert.equal(details.kind, wc.WORKING_CHECKPOINT_KIND);
	assert.equal(details.checkpointId, "wc-step2b-manual");
	assert.equal(details.derived, true);
	assert.equal(details.notEvidence, true);
	assert.equal(details.notInstruction, true);
	assert.equal(details.notAuthorization, true);
	assert.equal(details.baseCheckpointId, null);
	assert.deepEqual(details.supersedes, []);
	assert.deepEqual(details.fileOps, {
		readFiles: ["/step2b/read.txt"],
		modifiedFiles: ["/step2b/edited.txt"],
	});
	assert.equal(details.watermark.entryCount, fake.branchEntries.length);
	assert.equal(details.previousSummaryStatus, "none");
	assert.equal(details.modelCalls, 1);
	assert.equal(details.adapterVersion, "step2b-1");
	assert.equal(details.netGain.estimated, true);
	assert.equal(details.netGain.semanticCorrectness, "unverified");
	assert.ok(details.netGain.netGainTokens > 1000);
	assert.ok(details.netGain.afterProjectionTokens < details.netGain.beforeProjectionTokens);

	// Pi remains sole committer: only read methods, no writes, branches unchanged.
	assert.deepEqual(
		uniqueStrings(fake.readCalls).sort(),
		["buildSessionProjection", "getBranch", "getLeafId", "getSessionId"].sort(),
	);
	assert.equal(fake.writeCalls.length, 0);
	assert.equal(JSON.stringify(fake.branchEntries), branchSnapshot);
	assert.equal(JSON.stringify(fake.projectionEntries), projectionSnapshot);
	assert.equal(Object.hasOwn(result.compaction, "details").valueOf(), true);
	assert.equal(typeof details.netGain.replacedSpanTokens, "number");
});

test("adapter failure matrix fails closed with bounded repair retry and aggregated attempted usage", async () => {
	const messages = simpleMessages();
	const expectCancel = async (label, options, expectedReason, expectedCalls) => {
		const run = await runAdapter(messages, options);
		assert.equal(run.result?.cancel, true, `${label}: expected cancel`);
		assert.equal(run.result.reason, expectedReason, `${label}: ${JSON.stringify(run.result.diagnostics)}`);
		assert.equal(run.completeCalls.length, expectedCalls, `${label}: model call count`);
		assert.equal(run.writeCalls.length, 0, `${label}: no session writes`);
		assert.equal(run.result.diagnostics.length > 0, true, `${label}: diagnostics expected`);
		return run;
	};

	await expectCancel(
		"model throw",
		{
			maxRepairAttempts: 1,
			complete: async () => {
				throw new Error("boom");
			},
		},
		"model-error",
		1,
	);

	await expectCancel(
		"model error response",
		{
			maxRepairAttempts: 1,
			complete: async () => ({
				role: "assistant",
				content: [],
				stopReason: "error",
				errorMessage: "mock provider failed",
				usage: usage(5, 0),
			}),
		},
		"model-error",
		1,
	);

	await expectCancel(
		"tool call response",
		{
			maxRepairAttempts: 1,
			complete: async (_model, context) => ({
				role: "assistant",
				content: [
					{ type: "text", text: buildCheckpointFromPrompt(promptOfContext(context)) },
					{ type: "toolCall", id: "illegal_call", name: "bash", arguments: {} },
				],
				usage: usage(5, 5),
				stopReason: "stop",
			}),
		},
		"tool-call-in-response",
		2,
	);

	await expectCancel(
		"empty response",
		{
			maxRepairAttempts: 1,
			complete: async () => ({
				role: "assistant",
				content: [{ type: "text", text: "   " }],
				usage: usage(5, 5),
				stopReason: "stop",
			}),
		},
		"empty-response",
		2,
	);

	await expectCancel(
		"invalid checkpoint text",
		{
			maxRepairAttempts: 1,
			complete: async () => ({
				role: "assistant",
				content: [{ type: "text", text: "not a checkpoint" }],
				usage: usage(5, 5),
				stopReason: "stop",
			}),
		},
		"checkpoint-invalid",
		2,
	);

	await expectCancel(
		"tampered metadata",
		{
			maxRepairAttempts: 1,
			complete: async (_model, context) => ({
				role: "assistant",
				content: [
					{
						type: "text",
						text: buildCheckpointFromPrompt(promptOfContext(context)).replace(
							/"checkpointId": "[^"]+"/,
							'"checkpointId": "wc-tampered-id"',
						),
					},
				],
				usage: usage(5, 5),
				stopReason: "stop",
			}),
		},
		"checkpoint-metadata-mismatch",
		2,
	);

	await expectCancel(
		"no net gain",
		{
			maxRepairAttempts: 1,
			minimumNetGainTokens: 1_000_000_000,
		},
		"net-gain-rejected",
		1,
	);

	await expectCancel(
		"timeout",
		{
			timeoutMs: 30,
			maxRepairAttempts: 1,
			complete: async () => await new Promise(() => {}),
		},
		"timeout",
		1,
	);

	// Bounded correction retry (max 1) succeeds once and aggregates usage/calls.
	let attempts = 0;
	const retryRun = await runAdapter(messages, {
		maxRepairAttempts: 1,
		complete: async (_model, context) => {
			attempts += 1;
			if (attempts === 1) {
				return {
					role: "assistant",
					content: [{ type: "text", text: "invalid first draft" }],
					usage: usage(11, 2),
					stopReason: "stop",
				};
			}
			const prompt = promptOfContext(context);
			assert.equal(context.messages.filter((message) => message.role === "user").length, 2);
			assert.match(prompt, /bad_checkpoint|Working Checkpoint|valid anchors|Invalid/);
			return {
				role: "assistant",
				content: [{ type: "text", text: buildCheckpointFromPrompt(prompt) }],
				usage: usage(13, 4),
				stopReason: "stop",
			};
		},
	});
	assert.equal(attempts, 2);
	assert.equal(retryRun.result.cancel, undefined, JSON.stringify(retryRun.result.diagnostics));
	assert.equal(retryRun.result.compaction.details.modelCalls, 2);
	assert.equal(retryRun.result.compaction.usage.input, 24);
	assert.equal(retryRun.result.compaction.usage.output, 6);
	assert.equal(wc.parseWorkingCheckpoint(retryRun.result.compaction.summary).ok, true);
	assert.equal(retryRun.writeCalls.length, 0);

	// Explicit maxRepairAttempts=0 fails closed on the first correctable error.
	await expectCancel(
		"no repair attempts",
		{
			maxRepairAttempts: 0,
			complete: async () => ({
				role: "assistant",
				content: [{ type: "text", text: "invalid first draft" }],
				stopReason: "stop",
				usage: usage(7, 1),
			}),
		},
		"checkpoint-invalid",
		1,
	);
});

test("adapter split-turn: two contiguous source ranges, disallowed/tampered split turn cancels before model call", async () => {
	const fx = fixture("adapter-split-");
	const sm = pi.SessionManager.inMemory(fx.workspace);
	const ids = {};
	ids.u1 = sm.appendMessage({
		role: "user",
		content: `OLD_SPLIT_REQUIREMENT keep split history constraint. ${"U".repeat(1200)}`,
		timestamp: 1,
	});
	ids.a1 = sm.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: `HISTORY_ASSISTANT_TEXT ${"H".repeat(8000)}` }],
		...MODEL_META,
		usage: usage(200, 10),
		stopReason: "stop",
		timestamp: 2,
	});
	ids.u2 = sm.appendMessage({
		role: "user",
		content: "CURRENT_TURN_REQUIREMENT continue the active split turn without dropping this prefix.",
		timestamp: 3,
	});
	ids.a2 = sm.appendMessage({
		role: "assistant",
		content: [
			{ type: "text", text: "SPLIT_PREFIX_ASSISTANT reading split file" },
			{ type: "toolCall", id: "call_split", name: "read", arguments: { path: "/step2b/split.txt" } },
		],
		...MODEL_META,
		usage: usage(120, 10),
		stopReason: "toolUse",
		timestamp: 4,
	});
	ids.trSplit = sm.appendMessage({
		role: "toolResult",
		toolCallId: "call_split",
		toolName: "read",
		content: [{ type: "text", text: "SPLIT_PREFIX_TOOL_RESULT" }],
		isError: false,
		timestamp: 5,
	});
	ids.a3 = sm.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "SPLIT_KEPT_ASSISTANT final answer" }],
		...MODEL_META,
		usage: usage(100, 10),
		stopReason: "stop",
		timestamp: 6,
	});
	const branchEntries = sm.getBranch();
	const preparation = prepareCompaction(branchEntries, {
		enabled: true,
		reserveTokens: 100,
		keepRecentTokens: 1,
	});
	assert.ok(preparation, "prepareCompaction must produce split-turn preparation");
	assert.equal(preparation.isSplitTurn, true);
	assert.ok(preparation.turnPrefixMessages.length > 0);
	const { wrapper, readCalls, writeCalls } = makeReadOnlyWrapper(sm);
	const event = {
		reason: "manual",
		branchEntries,
		preparation,
	};
	const ctx = {
		model: { id: "fake-model", provider: "fake", api: "fake", contextWindow: 50_000 },
		sessionManager: wrapper,
	};
	const branchSnapshot = JSON.stringify(branchEntries);
	const callWith = async (options, patchEvent) => {
		let calls = 0;
		const result = await adapter.handleWorkingCheckpointCompaction(patchEvent ? patchEvent(event) : event, ctx, {
			enabled: true,
			handledReasons: ["manual"],
			timeoutMs: 3000,
			maxOutputTokens: 1024,
			model: ctx.model,
			estimateMessageTokens,
			estimator: textTokenEstimator,
			minimumNetGainTokens: 0,
			complete: async (_model, context) => {
				calls += 1;
				const prompt = promptOfContext(context);
				return {
					role: "assistant",
					content: [{ type: "text", text: buildCheckpointFromPrompt(prompt) }],
					stopReason: "stop",
					usage: usage(80, 25),
				};
			},
			...options,
		});
		return { result, calls };
	};

	const disallowed = await callWith({ allowSplitTurn: false });
	assert.equal(disallowed.calls, 0);
	assert.equal(disallowed.result.cancel, true);
	assert.equal(disallowed.result.reason, "split-turn-disallowed");

	const tamperedFlag = await callWith({}, (original) => ({
		...original,
		preparation: { ...original.preparation, isSplitTurn: false },
	}));
	assert.equal(tamperedFlag.calls, 0);
	assert.equal(tamperedFlag.result.reason, "split-turn-mismatch");

	const tamperedPrefix = await callWith({}, (original) => ({
		...original,
		preparation: { ...original.preparation, turnPrefixMessages: [] },
	}));
	assert.equal(tamperedPrefix.calls, 0);
	assert.equal(tamperedPrefix.result.reason, "preparation-interval-mismatch");

	let capturedPrompt = "";
	let calls = 0;
	const result = await adapter.handleWorkingCheckpointCompaction(event, ctx, {
		enabled: true,
		handledReasons: ["manual"],
		allowSplitTurn: true,
		timeoutMs: 3000,
		maxOutputTokens: 1024,
		model: ctx.model,
		estimateMessageTokens,
		estimator: textTokenEstimator,
		minimumNetGainTokens: 0,
		complete: async (_model, context) => {
			calls += 1;
			capturedPrompt = promptOfContext(context);
			return {
				role: "assistant",
				content: [{ type: "text", text: buildCheckpointFromPrompt(capturedPrompt) }],
				stopReason: "stop",
				usage: usage(80, 25),
			};
		},
	});
	assert.equal(calls, 1);
	assert.equal(result.cancel, undefined, JSON.stringify(result.diagnostics));
	assert.equal(result.compaction.firstKeptEntryId, preparation.firstKeptEntryId);
	assert.equal(
		result.compaction.details.sourceRanges.length,
		2,
		"split-turn checkpoint must carry two contiguous source ranges",
	);
	const parsed = wc.parseWorkingCheckpoint(result.compaction.summary);
	assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
	assert.equal(parsed.value.sourceRanges.length, 2);
	assert.equal(
		result.compaction.details.sourceRanges[1].startSeq,
		result.compaction.details.sourceRanges[0].endSeq + 1,
	);
	assert.match(capturedPrompt, /CURRENT_TURN_REQUIREMENT/);
	assert.match(capturedPrompt, /SPLIT_PREFIX_TOOL_RESULT/);
	assert.match(capturedPrompt, /File read during span: \/step2b\/split\.txt/);
	assert.equal(writeCalls.length, 0);
	assert.equal(readCalls.includes("getBranch"), true);
	assert.equal(JSON.stringify(branchEntries), branchSnapshot);
	assert.ok(ids.u1 && ids.a1 && ids.u2 && ids.a2 && ids.trSplit && ids.a3);
});

test("adapter previous checkpoint baseline: valid Working Checkpoint carried as baseline/supersedes; invalid legacy summary carried as derived continuity only", async () => {
	const fx = fixture("adapter-baseline-");
	const smA = pi.SessionManager.inMemory(fx.workspace);
	const idsA = {};
	idsA.u1 = smA.appendMessage({
		role: "user",
		content: `OLD_USER_REQUIREMENT keep constraint alpha. ${"U".repeat(1400)}`,
		timestamp: 1,
	});
	idsA.a1 = smA.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: `ASSISTANT_VISIBLE_TEXT ${"A".repeat(1400)}` }],
		...MODEL_META,
		usage: usage(200, 10),
		stopReason: "stop",
		timestamp: 2,
	});
	idsA.uTail = smA.appendMessage({ role: "user", content: "CURRENT_USER_REQUEST keep tail", timestamp: 3 });
	const makeEvent = (sm) => {
		const branchEntries = sm.getBranch();
		const preparation = prepareCompaction(branchEntries, {
			enabled: true,
			reserveTokens: 100,
			keepRecentTokens: 1,
		});
		return { reason: "manual", branchEntries, preparation };
	};
	const ctxFor = (sm) => ({
		model: { id: "fake-model", provider: "fake", api: "fake", contextWindow: 50_000 },
		sessionManager: makeReadOnlyWrapper(sm).wrapper,
	});
	const runCompact = async (sm, options = {}) => {
		const event = makeEvent(sm);
		const prompts = [];
		const result = await adapter.handleWorkingCheckpointCompaction(event, ctxFor(sm), {
			enabled: true,
			handledReasons: ["manual"],
			timeoutMs: 3000,
			maxOutputTokens: 1024,
			model: { id: "fake-model", provider: "fake", api: "fake", contextWindow: 50_000 },
			estimateMessageTokens,
			estimator: textTokenEstimator,
			minimumNetGainTokens: 0,
			...options,
			complete: async (_model, context) => {
				const prompt = promptOfContext(context);
				prompts.push(prompt);
				return {
					role: "assistant",
					content: [{ type: "text", text: buildCheckpointFromPrompt(prompt) }],
					stopReason: "stop",
					usage: usage(40, 10),
				};
			},
		});
		return { result, prompts, event };
	};

	const first = await runCompact(smA, { checkpointId: "wc-step2b-first" });
	assert.equal(first.result.cancel, undefined, JSON.stringify(first.result.diagnostics));
	const firstParsed = wc.parseWorkingCheckpoint(first.result.compaction.summary);
	assert.equal(firstParsed.ok, true, JSON.stringify(firstParsed.errors));
	assert.equal(firstParsed.value.checkpointId, "wc-step2b-first");
	assert.equal(firstParsed.value.baseCheckpointId, null);
	assert.deepEqual(firstParsed.value.supersedes, []);
	assert.equal(first.result.compaction.details.previousSummaryStatus, "none");

	// Commit first checkpoint through Pi (sole committer), then add follow-up span.
	smA.appendCompaction(
		first.result.compaction.summary,
		first.result.compaction.firstKeptEntryId,
		first.result.compaction.tokensBefore,
	);
	smA.appendMessage({
		role: "user",
		content: `FOLLOWUP_USER_REQUIREMENT remember second span constraint. ${"F".repeat(4500)}`,
		timestamp: 20,
	});
	smA.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: `FOLLOWUP_ASSISTANT_VISIBLE second span content. ${"G".repeat(4500)}` }],
		...MODEL_META,
		usage: usage(120, 10),
		stopReason: "stop",
		timestamp: 21,
	});
	smA.appendMessage({ role: "user", content: "FOLLOWUP_FINAL_TAIL keep tail", timestamp: 22 });

	const second = await runCompact(smA);
	assert.equal(second.result.cancel, undefined, JSON.stringify(second.result.diagnostics));
	const secondParsed = wc.parseWorkingCheckpoint(second.result.compaction.summary);
	assert.equal(secondParsed.ok, true, JSON.stringify(secondParsed.errors));
	assert.notEqual(secondParsed.value.checkpointId, "wc-step2b-first");
	assert.equal(secondParsed.value.baseCheckpointId, "wc-step2b-first");
	assert.deepEqual(secondParsed.value.supersedes, ["wc-step2b-first"]);
	assert.equal(second.result.compaction.details.baseCheckpointId, "wc-step2b-first");
	assert.deepEqual(second.result.compaction.details.supersedes, ["wc-step2b-first"]);
	assert.equal(second.result.compaction.details.previousSummaryStatus, "valid");
	assert.match(second.prompts[0], /## Previous checkpoint baseline/);
	assert.match(second.prompts[0], /values with units/);
	assert.match(second.prompts[0], /withdrawn conclusions, unresolved conflicts and stop conditions/);
	assert.ok(second.prompts[0].includes(first.result.compaction.summary.trim()));
	assert.match(second.prompts[0], /FOLLOWUP_USER_REQUIREMENT/);
	assert.ok(idsA.uTail && idsA.u1 && idsA.a1);

	// Invalid/native previous summary is not used as a Working Checkpoint baseline;
	// it is carried as derived legacy continuity and raw text is preserved.
	const smB = pi.SessionManager.inMemory(fx.workspace);
	smB.appendMessage({ role: "user", content: `NATIVE_OLD_USER ${"U".repeat(1400)}`, timestamp: 1 });
	smB.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: `NATIVE_OLD_ASSISTANT ${"A".repeat(1400)}` }],
		...MODEL_META,
		usage: usage(100, 10),
		stopReason: "stop",
		timestamp: 2,
	});
	smB.appendMessage({ role: "user", content: "NATIVE_OLD_TAIL", timestamp: 3 });
	const rawNativeSummary = "## Goal\nNATIVE_PI_SUMMARY\n## Constraints & Preferences\n- none";
	smB.appendCompaction(rawNativeSummary, "entry-2", 100);
	smB.appendMessage({
		role: "user",
		content: `POST_NATIVE_USER_REQUIREMENT new span after native summary. ${"P".repeat(4500)}`,
		timestamp: 30,
	});
	smB.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: `POST_NATIVE_ASSISTANT_TEXT ${"Q".repeat(4500)}` }],
		...MODEL_META,
		usage: usage(100, 10),
		stopReason: "stop",
		timestamp: 31,
	});
	smB.appendMessage({ role: "user", content: "POST_NATIVE_TAIL keep", timestamp: 32 });
	const adapted = await runCompact(smB);
	assert.equal(adapted.result.cancel, undefined, JSON.stringify(adapted.result.diagnostics));
	const adaptedParsed = wc.parseWorkingCheckpoint(adapted.result.compaction.summary);
	assert.equal(adaptedParsed.ok, true, JSON.stringify(adaptedParsed.errors));
	assert.equal(
		adaptedParsed.value.baseCheckpointId,
		null,
		"legacy previous native summary must not become a fake baseCheckpointId",
	);
	assert.deepEqual(adaptedParsed.value.supersedes, []);
	assert.equal(adapted.result.compaction.details.previousSummaryStatus, "legacy");
	assert.match(adaptedParsed.value.legacySummaryId ?? "", /^legacy-[a-f0-9]{16}$/);
	assert.equal(
		adapted.prompts[0].includes("NATIVE_PI_SUMMARY"),
		true,
		"legacy previous summary must be carried into the prompt",
	);
	assert.match(adapted.prompts[0], /Legacy previous summary \(derived continuity only/);
	assert.ok(adapted.prompts[0].includes(adaptedParsed.value.legacySummaryId));
	smB.appendCompaction(
		adapted.result.compaction.summary,
		adapted.result.compaction.firstKeptEntryId,
		adapted.result.compaction.tokensBefore,
	);
	const compactions = smB.getEntries().filter((entry) => entry.type === "compaction");
	assert.equal(compactions.length, 2);
	assert.equal(compactions[0].summary, rawNativeSummary, "raw native summary entry remains untouched");
	assert.equal(compactions[1].summary, adapted.result.compaction.summary);
});

test("adapter projection: toolResult <=8192 kept whole and >8192 keeps head/tail with marker, redaction, header and anchors", async () => {
	const shortText = `SHORT_RESULT_START_${"S".repeat(8140)}_SHORT_RESULT_END`;
	assert.equal(shortText.length <= 8192, true);
	const shortRun = await runAdapter([
		{ role: "user", content: `USER_KEEP_ALL ${"U".repeat(2200)}`, timestamp: 1 },
		{
			role: "assistant",
			content: [
				{ type: "text", text: "ASSISTANT_SHORT_TOOL_CALL" },
				{ type: "toolCall", id: "call_short", name: "read", arguments: { path: "/short.txt" } },
			],
			timestamp: 2,
		},
		{
			role: "toolResult",
			toolCallId: "call_short",
			toolName: "read",
			content: [{ type: "text", text: shortText }],
			isError: false,
			timestamp: 3,
		},
		{ role: "user", content: "KEEP_TAIL_SHORT", timestamp: 4 },
	]);
	assert.equal(shortRun.result.cancel, undefined, JSON.stringify(shortRun.result.diagnostics));
	const shortPrompt = shortRun.prompts[0];
	assert.equal(shortPrompt.includes(shortText), true, "tool result at/below 8192 chars must remain whole");
	assert.equal(shortPrompt.includes("…[truncated"), false, "short tool result must not carry a truncation marker");
	assert.match(shortPrompt, /Tool result \(tool=read, call=call_short, isError=false\):/);
	assert.match(shortPrompt, /\[anchors: seq:\d+ \| entry:\S+ \| call:call_short\]/);

	const longHead = "LONG_RESULT_HEAD_MARKER ";
	const longMiddle = "LONG_RESULT_MIDDLE_MARKER";
	const longTail = " LONG_RESULT_TAIL_MARKER";
	const longText = `${longHead}${"H".repeat(3100)} api_key=LONG_RESULT_SECRET ${"H".repeat(2400)}${longMiddle}${"M".repeat(3000)}${longTail}`;
	assert.equal(longText.length > 8192, true);
	const longRun = await runAdapter([
		{ role: "user", content: `USER_KEEP_LONG ${"U".repeat(2200)}`, timestamp: 1 },
		{
			role: "assistant",
			content: [
				{ type: "text", text: "ASSISTANT_LONG_TOOL_CALL" },
				{ type: "toolCall", id: "call_long", name: "read", arguments: { path: "/long.txt" } },
			],
			timestamp: 2,
		},
		{
			role: "toolResult",
			toolCallId: "call_long",
			toolName: "read",
			content: [
				{ type: "text", text: longText },
				{ type: "image", data: "LONG_IMAGE_BASE64_SECRET", mimeType: "image/png" },
			],
			isError: true,
			timestamp: 3,
		},
		{ role: "user", content: "KEEP_TAIL_LONG", timestamp: 4 },
	]);
	assert.equal(longRun.result.cancel, undefined, JSON.stringify(longRun.result.diagnostics));
	const longPrompt = longRun.prompts[0];
	assert.equal(longPrompt.includes(longHead), true, "head is retained");
	assert.equal(longPrompt.includes(longTail), true, "tail end is retained");
	assert.equal(longPrompt.includes(longMiddle), false, "middle is pruned");
	assert.equal(longPrompt.includes("…[truncated"), true, "pruner marker uses …[truncated");
	assert.match(longPrompt, /…\[truncated \d+ of \d+ chars\]…/);
	assert.equal(longPrompt.includes("LONG_RESULT_SECRET"), false, "tool result is redacted before pruning");
	assert.equal(longPrompt.includes("[REDACTED]"), true);
	assert.equal(longPrompt.includes("LONG_IMAGE_BASE64_SECRET"), false, "image base64 is omitted");
	assert.match(longPrompt, /non-text block\(s\) omitted/);
	assert.match(longPrompt, /Tool result \(tool=read, call=call_long, isError=true\):/);
	assert.match(longPrompt, /\[anchors: seq:\d+ \| entry:\S+ \| call:call_long\]/);
});

test("adapter projection: all tool calls projected with safe redaction, truncation, circular degradation and anchors", async () => {
	const circularArgs = { path: "/circular.txt", note: "CIRCULAR_CALL_MARKER" };
	circularArgs.self = circularArgs;
	const run = await runAdapter([
		{ role: "user", content: `USER_TOOLCALL ${"U".repeat(2400)}`, timestamp: 1 },
		{
			role: "assistant",
			content: [
				{ type: "text", text: "ASSISTANT_TOOLCALL_VISIBLE" },
				{
					type: "toolCall",
					id: "call_args",
					name: "bash",
					arguments: {
						path: "/proj/a.txt",
						command: "echo Authorization: Bearer SECRET_ARG_TOKEN",
						token: "SECRET_JSON_TOKEN",
						api_key: "SECRET_API_KEY_VALUE",
						payload: "A".repeat(3000),
					},
					thoughtSignature: "TOOL_SIGNATURE_NEVER_OUTPUT",
				},
				{
					type: "toolCall",
					id: "call_second",
					name: "read",
					arguments: { path: "/proj/b.txt", note: "SECOND_CALL_MARKER" },
				},
				{
					type: "toolCall",
					id: "call_circular",
					name: "custom",
					arguments: circularArgs,
				},
			],
			timestamp: 2,
		},
		{
			role: "toolResult",
			toolCallId: "call_args",
			toolName: "bash",
			content: [{ type: "text", text: "TOOLCALL_RESULT_ONE" }],
			isError: false,
			timestamp: 3,
		},
		{
			role: "toolResult",
			toolCallId: "call_second",
			toolName: "read",
			content: [{ type: "text", text: "TOOLCALL_RESULT_TWO" }],
			isError: false,
			timestamp: 4,
		},
		{
			role: "toolResult",
			toolCallId: "call_circular",
			toolName: "custom",
			content: [{ type: "text", text: "TOOLCALL_RESULT_THREE" }],
			isError: false,
			timestamp: 5,
		},
		{ role: "user", content: "KEEP_TAIL_TOOLCALL", timestamp: 6 },
	]);
	assert.equal(run.result.cancel, undefined, JSON.stringify(run.result.diagnostics));
	const prompt = run.prompts[0];
	assert.equal(prompt.includes("ASSISTANT_TOOLCALL_VISIBLE"), true);
	assert.equal(prompt.includes("Tool call (tool=bash, call=call_args): args="), true);
	assert.match(
		prompt,
		/Tool call \(tool=bash, call=call_args\): args=.*\[anchors: seq:\d+ \| entry:\S+ \| call:call_args\]/,
	);
	assert.equal(prompt.includes('"path":"/proj/a.txt"'), true);
	assert.equal(prompt.includes("SECRET_ARG_TOKEN"), false, "Bearer token in args is redacted");
	assert.equal(prompt.includes("SECRET_JSON_TOKEN"), false, "JSON token key in args is redacted");
	assert.equal(prompt.includes("SECRET_API_KEY_VALUE"), false, "JSON api_key in args is redacted");
	assert.equal(prompt.includes("TOOL_SIGNATURE_NEVER_OUTPUT"), false, "thoughtSignature must never be projected");
	assert.equal(prompt.includes("[REDACTED]"), true);
	assert.equal(prompt.includes("…[truncated"), true, "over-length toolCall arguments are truncated");
	assert.equal(
		prompt.includes("A".repeat(2500)),
		false,
		"toolCall arguments keep bounded head/tail, not full payload",
	);
	assert.equal(
		prompt.includes("Tool call (tool=read, call=call_second): args="),
		true,
		"all tool calls are projected",
	);
	assert.match(
		prompt,
		/Tool call \(tool=read, call=call_second\): args=.*SECOND_CALL_MARKER.*\[anchors: seq:\d+ \| entry:\S+ \| call:call_second\]/,
	);
	assert.equal(
		prompt.includes("Tool call (tool=custom, call=call_circular): args=[unserializable]"),
		true,
		"unserializable args degrade safely",
	);
	assert.match(prompt, /call:call_circular\]/);
});

test("adapter projection: visible thinking included by default, hidden/redacted/encrypted/signatures never leak, includeThinking:false excludes", async () => {
	const messages = [
		{ role: "user", content: `USER_THINKING_SCOPE ${"U".repeat(2200)}`, timestamp: 1 },
		{
			role: "assistant",
			content: [
				{
					type: "thinking",
					thinking: "VISIBLE_THINKING_MATERIAL_OK",
					thinkingSignature: "VISIBLE_THINKING_SIG_SECRET",
				},
				{
					type: "thinking",
					thinking: "REDACTED_THINKING_SECRET",
					thinkingSignature: "REDACTED_SIG_SECRET",
					redacted: true,
				},
				{
					type: "thinking",
					thinking: "ENCRYPTED_THINKING_SECRET",
					encrypted: true,
					thinkingSignature: "ENCRYPTED_SIG_SECRET",
				},
				{ type: "thinking", thinking: "HIDDEN_THINKING_SECRET", hidden: true },
				{ type: "thinking", thinking: "INVISIBLE_THINKING_SECRET", visible: false },
				{ type: "redacted_thinking", data: "REDACTED_BLOCK_SECRET" },
				{ type: "text", text: "ASSISTANT_VISIBLE_THINKING_TEXT", textSignature: "TEXT_SIG_SECRET" },
				{
					type: "toolCall",
					id: "call_think",
					name: "read",
					arguments: { path: "/think.txt" },
					thoughtSignature: "TOOL_THOUGHT_SIG_SECRET",
				},
			],
			timestamp: 2,
		},
		{
			role: "toolResult",
			toolCallId: "call_think",
			toolName: "read",
			content: [
				{ type: "text", text: `THINK_TOOL_RESULT_BODY ${"R".repeat(2200)}` },
				{ type: "image", data: "THINK_IMAGE_BASE64_SECRET", mimeType: "image/png" },
			],
			isError: false,
			timestamp: 3,
		},
		{ role: "user", content: "KEEP_TAIL_THINKING", timestamp: 4 },
	];
	const defaultRun = await runAdapter(messages);
	assert.equal(defaultRun.result.cancel, undefined, JSON.stringify(defaultRun.result.diagnostics));
	const prompt = defaultRun.prompts[0];
	assert.equal(prompt.includes("VISIBLE_THINKING_MATERIAL_OK"), true, "visible thinking is material by default");
	assert.equal(prompt.includes("Allowed thinking material:"), true);
	assert.equal(prompt.includes("ASSISTANT_VISIBLE_THINKING_TEXT"), true);
	assert.equal(prompt.includes("THINK_TOOL_RESULT_BODY"), true);
	for (const secret of [
		"VISIBLE_THINKING_SIG_SECRET",
		"REDACTED_THINKING_SECRET",
		"REDACTED_SIG_SECRET",
		"ENCRYPTED_THINKING_SECRET",
		"ENCRYPTED_SIG_SECRET",
		"HIDDEN_THINKING_SECRET",
		"INVISIBLE_THINKING_SECRET",
		"REDACTED_BLOCK_SECRET",
		"TEXT_SIG_SECRET",
		"TOOL_THOUGHT_SIG_SECRET",
		"THINK_IMAGE_BASE64_SECRET",
	]) {
		assert.equal(prompt.includes(secret), false, `prompt must not contain ${secret}`);
	}
	const detailsText = JSON.stringify(defaultRun.result.compaction.details);
	for (const secret of [
		"VISIBLE_THINKING_SIG_SECRET",
		"REDACTED_BLOCK_SECRET",
		"TOOL_THOUGHT_SIG_SECRET",
		"THINK_IMAGE_BASE64_SECRET",
	]) {
		assert.equal(detailsText.includes(secret), false, `details must not contain ${secret}`);
	}

	const withoutThinking = await runAdapter(messages, { includeThinking: false });
	assert.equal(withoutThinking.result.cancel, undefined, JSON.stringify(withoutThinking.result.diagnostics));
	assert.equal(
		withoutThinking.prompts[0].includes("VISIBLE_THINKING_MATERIAL_OK"),
		false,
		"includeThinking:false excludes visible thinking",
	);
	assert.equal(withoutThinking.prompts[0].includes("Allowed thinking material:"), false);
	for (const secret of [
		"VISIBLE_THINKING_SIG_SECRET",
		"REDACTED_THINKING_SECRET",
		"ENCRYPTED_THINKING_SECRET",
		"TOOL_THOUGHT_SIG_SECRET",
	]) {
		assert.equal(withoutThinking.prompts[0].includes(secret), false, `excluded prompt must not contain ${secret}`);
	}
});

test("adapter projection edge cases: composite secret keys, truthy hidden flags, zero-removal pruner and legacy hard cap", async () => {
	const edgeText = `EDGE_HEAD access_token=ACCESS_TOKEN_SECRET signature=SIGNATURE_SECRET thoughtSignature=THOUGHT_SIG_SECRET ${"X".repeat(700)} EDGE_TAIL`;
	const run = await runAdapter([
		{ role: "user", content: `USER_EDGE_SCOPE ${"U".repeat(2200)}`, timestamp: 1 },
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "TRUTHY_HIDDEN_SECRET", hidden: "yes" },
				{ type: "thinking", thinking: "TRUTHY_REDACTED_SECRET", redacted: 1 },
				{ type: "text", text: "ASSISTANT_EDGE_VISIBLE" },
				{ type: "toolCall", id: "call_edge", name: "bash", arguments: { command: "echo edge" } },
			],
			timestamp: 2,
		},
		{
			role: "toolResult",
			toolCallId: "call_edge",
			toolName: "bash",
			content: [{ type: "text", text: edgeText }],
			isError: false,
			timestamp: 3,
		},
		{ role: "user", content: "KEEP_TAIL_EDGE", timestamp: 4 },
	]);
	assert.equal(run.result.cancel, undefined, JSON.stringify(run.result.diagnostics));
	const prompt = run.prompts[0];
	assert.equal(prompt.includes("ACCESS_TOKEN_SECRET"), false, "underscore token key must be redacted");
	assert.equal(prompt.includes("SIGNATURE_SECRET"), false, "signature key must be redacted");
	assert.equal(prompt.includes("THOUGHT_SIG_SECRET"), false, "camelCase thoughtSignature must be redacted");
	assert.equal(prompt.includes("TRUTHY_HIDDEN_SECRET"), false, "truthy hidden flag must exclude thinking");
	assert.equal(prompt.includes("TRUTHY_REDACTED_SECRET"), false, "truthy redacted flag must exclude thinking");
	assert.equal(prompt.includes("EDGE_HEAD"), true);
	assert.equal(prompt.includes("EDGE_TAIL"), true);

	// Ambiguous head+tail budget that removes nothing must not add a marker or grow the text.
	const noOpRun = await runAdapter(
		[
			{ role: "user", content: `USER_NOOP_SCOPE ${"U".repeat(2200)}`, timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "CALL_NOOP" },
					{ type: "toolCall", id: "call_noop", name: "read", arguments: { path: "/noop.txt" } },
				],
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call_noop",
				toolName: "read",
				content: [{ type: "text", text: `NOOP_RESULT_${"N".repeat(450)}_NOOP_TAIL` }],
				isError: false,
				timestamp: 3,
			},
			{ role: "user", content: "KEEP_TAIL_NOOP", timestamp: 4 },
		],
		{ toolResultPruneThresholdChars: 100, toolResultHeadChars: 2000, toolResultTailChars: 2000 },
	);
	assert.equal(noOpRun.result.cancel, undefined, JSON.stringify(noOpRun.result.diagnostics));
	assert.equal(noOpRun.prompts[0].includes("NOOP_RESULT_"), true);
	assert.equal(noOpRun.prompts[0].includes("…[truncated"), false, "zero-removal prune must not insert a marker");

	// Legacy hard cap still applies after pruner when explicitly configured.
	const legacyRun = await runAdapter(
		[
			{ role: "user", content: `USER_LEGACY_SCOPE ${"U".repeat(2200)}`, timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "CALL_LEGACY" },
					{ type: "toolCall", id: "call_legacy", name: "read", arguments: { path: "/legacy.txt" } },
				],
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call_legacy",
				toolName: "read",
				content: [{ type: "text", text: `LEGACY_HEAD_${"L".repeat(900)}_LEGACY_TAIL` }],
				isError: false,
				timestamp: 3,
			},
			{ role: "user", content: "KEEP_TAIL_LEGACY", timestamp: 4 },
		],
		{ toolResultPruneThresholdChars: 0, maxToolResultChars: 300 },
	);
	assert.equal(legacyRun.result.cancel, undefined, JSON.stringify(legacyRun.result.diagnostics));
	assert.equal(legacyRun.prompts[0].includes("LEGACY_HEAD_"), true);
	assert.equal(legacyRun.prompts[0].includes("LEGACY_TAIL"), true);
	assert.equal(
		legacyRun.prompts[0].includes("…[truncated"),
		true,
		"legacy hard cap applies when threshold is disabled",
	);
	assert.equal(legacyRun.prompts[0].includes("L".repeat(500)), false, "legacy hard cap removes the middle");
});

test("adapter forwards host sessionId to complete options, explicit completeOptions.sessionId wins, and output caps are bounded", async () => {
	const routeMessages = [
		{ role: "user", content: `USER_SESSION_ROUTE ${"U".repeat(2200)}`, timestamp: 1 },
		{
			role: "assistant",
			content: [
				{ type: "text", text: "CALL_SESSION_ROUTE" },
				{ type: "toolCall", id: "call_route", name: "read", arguments: { path: "/route.txt" } },
			],
			timestamp: 2,
		},
		{
			role: "toolResult",
			toolCallId: "call_route",
			toolName: "read",
			content: [{ type: "text", text: "ROUTE_RESULT" }],
			isError: false,
			timestamp: 3,
		},
		{ role: "user", content: "KEEP_TAIL_ROUTE", timestamp: 4 },
	];
	let seenOptions = null;
	const run = await runAdapter(routeMessages, {
		complete: async (_model, context, options) => {
			seenOptions = options;
			return {
				role: "assistant",
				content: [{ type: "text", text: buildCheckpointFromPrompt(promptOfContext(context)) }],
				stopReason: "stop",
				usage: usage(),
			};
		},
	});
	assert.equal(run.result.cancel, undefined, JSON.stringify(run.result.diagnostics));
	assert.equal(
		seenOptions?.sessionId,
		"fake-adapter-session",
		"host sessionId must be forwarded to direct complete calls",
	);

	let explicitOptions = null;
	const overridden = await runAdapter(routeMessages, {
		completeOptions: { sessionId: "explicit-route-session" },
		complete: async (_model, context, options) => {
			explicitOptions = options;
			return {
				role: "assistant",
				content: [{ type: "text", text: buildCheckpointFromPrompt(promptOfContext(context)) }],
				stopReason: "stop",
				usage: usage(),
			};
		},
	});
	assert.equal(overridden.result.cancel, undefined, JSON.stringify(overridden.result.diagnostics));
	assert.equal(explicitOptions?.sessionId, "explicit-route-session", "explicit completeOptions.sessionId must win");

	// Explicit maxOutputTokens is honored as configured and cannot be bypassed by completeOptions.maxTokens.
	let capturedExplicit = null;
	const explicitCap = await runAdapter(simpleMessages(), {
		maxOutputTokens: 1024,
		maxOutputTokensExplicit: true,
		maxRepairAttempts: 0,
		completeOptions: { maxTokens: 999_999 },
		complete: async (_model, context, options) => {
			capturedExplicit = options;
			return {
				role: "assistant",
				content: [{ type: "text", text: buildCheckpointFromPrompt(promptOfContext(context)) }],
				stopReason: "stop",
				usage: usage(),
			};
		},
	});
	assert.equal(explicitCap.result.cancel, undefined, JSON.stringify(explicitCap.result.diagnostics));
	assert.equal(capturedExplicit?.maxTokens, 1024, "explicit maxOutputTokens bounds completeOptions.maxTokens");

	// Small context window adapts default output cap; large window keeps default 16384.
	const makeAdaptiveMessages = (padLen) => [
		{ role: "user", content: `USER_ADAPTIVE_OUTPUT ${"U".repeat(padLen)}`, timestamp: 1 },
		{
			role: "assistant",
			content: [
				{ type: "text", text: "CALL_ADAPTIVE" },
				{ type: "toolCall", id: "call_adaptive", name: "read", arguments: { path: "/adaptive.txt" } },
			],
			timestamp: 2,
		},
		{
			role: "toolResult",
			toolCallId: "call_adaptive",
			toolName: "read",
			content: [{ type: "text", text: `ADAPTIVE_RESULT ${"R".repeat(8000)}` }],
			isError: false,
			timestamp: 3,
		},
		{ role: "user", content: "KEEP_TAIL_ADAPTIVE", timestamp: 4 },
	];
	let smallOptions = null;
	const smallRun = await runAdapter(makeAdaptiveMessages(6000), {
		maxOutputTokens: undefined,
		model: { id: "fake-model", provider: "fake", api: "fake", contextWindow: 12_000, maxTokens: 384_000 },
		complete: async (_model, context, options) => {
			smallOptions = options;
			return {
				role: "assistant",
				content: [{ type: "text", text: buildCheckpointFromPrompt(promptOfContext(context)) }],
				stopReason: "stop",
				usage: usage(),
			};
		},
	});
	assert.equal(smallRun.result.cancel, undefined, JSON.stringify(smallRun.result.diagnostics));
	assert.equal(smallOptions?.maxTokens, 1200, "small context window cap = max(1024, floor(0.1 * contextWindow))");

	let largeOptions = null;
	const largeRun = await runAdapter(makeAdaptiveMessages(30_000), {
		maxOutputTokens: undefined,
		model: { id: "fake-model", provider: "fake", api: "fake", contextWindow: 1_000_000, maxTokens: 384_000 },
		complete: async (_model, context, options) => {
			largeOptions = options;
			return {
				role: "assistant",
				content: [{ type: "text", text: buildCheckpointFromPrompt(promptOfContext(context)) }],
				stopReason: "stop",
				usage: usage(),
			};
		},
	});
	assert.equal(largeRun.result.cancel, undefined, JSON.stringify(largeRun.result.diagnostics));
	assert.equal(largeOptions?.maxTokens, 16384, "large context window uses the default 16384 output cap");

	// Explicit maxOutputTokens=16384 is not treated as an adaptive default.
	let captured16384 = null;
	const explicit16384 = await runAdapter(
		[
			{ role: "user", content: `USER_ROBUSTNESS_SCOPE ${"U".repeat(10_000)}`, timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "ASSISTANT_ROBUSTNESS_VISIBLE" },
					{ type: "toolCall", id: "call_robust", name: "read", arguments: { path: "/robust.txt" } },
				],
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call_robust",
				toolName: "read",
				content: [{ type: "text", text: "ROBUST_RESULT key result." }],
				isError: false,
				timestamp: 3,
			},
			{ role: "user", content: "KEEP_TAIL_ROBUST", timestamp: 4 },
		],
		{
			maxOutputTokens: 16384,
			maxOutputTokensExplicit: true,
			model: { id: "fake-model", provider: "fake", api: "fake", contextWindow: 60_000 },
			modelBudget: {
				inputLimitTokens: 40_000,
				promptOverheadTokens: 500,
				outputReserveTokens: 200,
				metadataOverheadTokens: 0,
				fixedWrapperTokens: 0,
				finalBudgetTokens: 2000,
				maxOutputTokensPerCall: 16384,
				estimatedOutputTokensPerChunk: 1000,
			},
			complete: async (_model, context, options) => {
				captured16384 = options;
				return {
					role: "assistant",
					content: [{ type: "text", text: buildCheckpointFromPrompt(promptOfContext(context)) }],
					stopReason: "stop",
					usage: usage(),
				};
			},
		},
	);
	assert.equal(explicit16384.result.cancel, undefined, JSON.stringify(explicit16384.result.diagnostics));
	assert.equal(captured16384?.maxTokens, 16384, "explicit maxOutputTokens=16384 must not be adaptive-clamped");

	// Explicit maxOutputTokens too small for mandatory host metadata fails closed.
	const many = [];
	for (let i = 0; i < 140; i += 1) many.push({ role: "user", content: `short user message ${i}`, timestamp: i });
	many.push({ role: "user", content: "tail keep", timestamp: 999 });
	const tooSmall = await runAdapter(many, {
		maxOutputTokens: 1024,
		maxOutputTokensExplicit: true,
		maxRepairAttempts: 0,
		model: { id: "fake-model", provider: "fake", api: "fake", contextWindow: 100_000 },
	});
	assert.equal(tooSmall.result.cancel, true);
	assert.equal(tooSmall.result.reason, "output-budget-below-metadata", JSON.stringify(tooSmall.result.diagnostics));
});

test("adapter single-path length-truncation retry raises default cap, honors explicit cap, and respects repair budget/usage caps", async () => {
	// Explicit 1024 is a hard cap and retry still gets concise hint.
	const explicitCalls = [];
	const explicitRun = await runAdapter(simpleMessages(), {
		maxOutputTokens: 1024,
		maxRepairAttempts: 1,
		complete: async (_model, context, options) => {
			const prompt = promptOfContext(context);
			explicitCalls.push({ options, prompt });
			if (explicitCalls.length === 1) {
				return {
					role: "assistant",
					content: [{ type: "text", text: "" }],
					stopReason: "length",
					usage: usage(10, 0),
				};
			}
			return {
				role: "assistant",
				content: [{ type: "text", text: buildCheckpointFromPrompt(prompt) }],
				stopReason: "stop",
				usage: usage(10, 10),
			};
		},
	});
	assert.equal(explicitRun.result.cancel, undefined, JSON.stringify(explicitRun.result.diagnostics));
	assert.equal(explicitCalls.length, 2, "single-span path retries once via correction text");
	assert.equal(explicitCalls[0].options.maxTokens, 1024);
	assert.equal(
		explicitCalls[1].options.maxTokens,
		1024,
		"explicit maxOutputTokens is honored as a hard cap on length retry",
	);
	assert.match(explicitCalls[1].prompt, /cut off by the output limit/);
	assert.equal(explicitCalls[1].prompt.includes("invalid-stop-reason"), false);
	assert.equal(explicitRun.result.compaction.details.modelCalls, 2);
	assert.equal(wc.parseWorkingCheckpoint(explicitRun.result.compaction.summary).ok, true);

	// Default cap path: 16384 -> 32768 bounded by contextWindow/model maxTokens.
	const defaultCalls = [];
	const defaultMessages = simpleMessages();
	defaultMessages[0] = { ...defaultMessages[0], content: `USER_DEFAULT_SCOPE ${"U".repeat(24_000)}` };
	const defaultRun = await runAdapter(defaultMessages, {
		maxOutputTokens: undefined,
		maxRepairAttempts: 1,
		model: { id: "fake-model", provider: "fake", api: "fake", contextWindow: 1_000_000, maxTokens: 128_000 },
		complete: async (_model, context, options) => {
			const prompt = promptOfContext(context);
			defaultCalls.push({ options, prompt });
			if (defaultCalls.length === 1) {
				return {
					role: "assistant",
					content: [{ type: "text", text: "" }],
					stopReason: "length",
					usage: usage(10, 0),
				};
			}
			return {
				role: "assistant",
				content: [{ type: "text", text: buildCheckpointFromPrompt(prompt) }],
				stopReason: "stop",
				usage: usage(10, 10),
			};
		},
	});
	assert.equal(defaultRun.result.cancel, undefined, JSON.stringify(defaultRun.result.diagnostics));
	assert.equal(defaultCalls.length, 2);
	assert.equal(defaultCalls[0].options.maxTokens, 16384);
	assert.equal(defaultCalls[1].options.maxTokens, 32768, "default cap length retry raises to bounded 32768");
	assert.equal(defaultRun.result.compaction.details.modelCalls, 2);

	// Repair attempts share maxCalls/maxCostUnits and aggregate attemptedUsage on cancel.
	let calls = 0;
	const callBudgetRun = await runAdapter(simpleMessages(), {
		maxOutputTokens: 1024,
		maxRepairAttempts: 1,
		maxCalls: 1,
		complete: async () => {
			calls += 1;
			return {
				role: "assistant",
				content: [{ type: "text", text: "INVALID_FIRST_ATTEMPT_OUTPUT" }],
				stopReason: "stop",
				usage: usage(10, 5),
			};
		},
	});
	assert.equal(callBudgetRun.result.cancel, true);
	assert.equal(callBudgetRun.result.reason, "call-budget-exceeded", JSON.stringify(callBudgetRun.result.diagnostics));
	assert.equal(calls, 1, "second repair attempt must be blocked before calling the model when maxCalls=1");
	assert.equal(callBudgetRun.result.attemptedUsage?.input, 10, "failed attempt usage must be reported on cancel");
	assert.equal(callBudgetRun.result.attemptedUsage?.output, 5);

	let costCalls = 0;
	const costRun = await runAdapter(simpleMessages(), {
		maxOutputTokens: 1024,
		maxRepairAttempts: 1,
		maxCostUnits: 1,
		costPerCall: 1,
		complete: async () => {
			costCalls += 1;
			return {
				role: "assistant",
				content: [{ type: "text", text: "INVALID_COST_ATTEMPT_OUTPUT" }],
				stopReason: "stop",
				usage: usage(10, 5),
			};
		},
	});
	assert.equal(costRun.result.cancel, true);
	assert.equal(costRun.result.reason, "cost-budget-exceeded", JSON.stringify(costRun.result.diagnostics));
	assert.equal(costCalls, 1);
	assert.equal(costRun.result.attemptedUsage?.input, 10);

	// Anchor-realm violation retries once with current-span-only hint, then accepts corrected output.
	const anchorCalls = [];
	const fixed = await runAdapter(simpleMessages(), {
		maxOutputTokens: 1024,
		maxRepairAttempts: 1,
		complete: async (_model, context) => {
			const prompt = promptOfContext(context);
			anchorCalls.push(prompt);
			if (anchorCalls.length === 1) {
				const bad = buildCheckpointFromPrompt(prompt).replace(/seq:0/g, "seq:99");
				return {
					role: "assistant",
					content: [{ type: "text", text: bad }],
					stopReason: "stop",
					usage: usage(10, 10),
				};
			}
			return {
				role: "assistant",
				content: [{ type: "text", text: buildCheckpointFromPrompt(prompt) }],
				stopReason: "stop",
				usage: usage(10, 10),
			};
		},
	});
	assert.equal(fixed.result.cancel, undefined, JSON.stringify(fixed.result.diagnostics));
	assert.equal(anchorCalls.length, 2, "anchor-realm error must be retried once");
	assert.match(
		anchorCalls[1],
		/every seq\/entry\/call anchor must belong to the current supplied span\/sourceRanges only/,
	);
	assert.match(anchorCalls[1], /never copy previous checkpoint raw anchors/);
	assert.equal(fixed.result.compaction.details.modelCalls, 2);
	assert.equal(wc.parseWorkingCheckpoint(fixed.result.compaction.summary).ok, true);

	// Exhausted retries fail closed on net-gain/anchor rejection.
	const exhaustedCalls = [];
	const exhausted = await runAdapter(simpleMessages(), {
		maxOutputTokens: 1024,
		maxRepairAttempts: 0,
		complete: async (_model, context) => {
			const prompt = promptOfContext(context);
			exhaustedCalls.push(prompt);
			return {
				role: "assistant",
				content: [{ type: "text", text: buildCheckpointFromPrompt(prompt).replace(/seq:0/g, "seq:99") }],
				stopReason: "stop",
				usage: usage(10, 10),
			};
		},
	});
	assert.equal(exhausted.result.cancel, true);
	assert.equal(exhausted.result.reason, "net-gain-rejected");
	assert.equal(exhaustedCalls.length, 1);
	assert.equal(
		exhausted.result.diagnostics[0].details.errors.some((error) => String(error.code).startsWith("anchor-")),
		true,
	);
});

test("adapter segmented planner keeps tool call/result atomic across small budgets and refuses oversized pair", async () => {
	const { G1, G2, G3 } = segmentedGroupTokens();
	assert.ok(G2 > G3 && G2 > G1, `fixture groups should be ordered for chunking: ${JSON.stringify({ G1, G2, G3 })}`);
	const messages = segmentedFixtureMessages();
	const scenarios = [
		{ label: "below atomic pair budget", available: Math.max(G1, G2, G3) - 1, expectRefusal: true },
		{ label: "two chunks", available: G1 + G2, expectedChunks: 2 },
		{ label: "three chunks", available: G2, expectedChunks: 3 },
	];
	for (const scenario of scenarios) {
		const run = await runAdapter(messages, {
			enableSegmented: true,
			modelBudget: budgetForAvailableSource(scenario.available, {
				outputTokensPerChunk: 120,
				finalBudgetTokens: 2000,
			}),
		});
		if (scenario.expectRefusal) {
			assert.equal(run.result.cancel, true, `${scenario.label}: must cancel rather than split atomic pair`);
			assert.equal(run.result.reason, "planning-refused");
			const details = run.result.diagnostics[0]?.details ?? {};
			assert.equal(details.planReason, "unit-over-budget", `${scenario.label}: expected planner unit-over-budget`);
			assert.equal(run.completeCalls.length, 0, `${scenario.label}: no model call on refusal`);
			continue;
		}
		assert.equal(run.result.cancel, undefined, `${scenario.label}: ${JSON.stringify(run.result.diagnostics)}`);
		assert.equal(run.result.compaction.details.segmentation.status, "segmented");
		assert.equal(run.result.compaction.details.segmentation.chunkCount, scenario.expectedChunks, scenario.label);
		assert.equal(run.result.compaction.details.segmentation.outputMode, "deterministic-concat");
		assert.equal(run.prompts.length, scenario.expectedChunks);
		const chunkRanges = run.result.compaction.details.segmentation.chunks.map((chunk) => chunk.sourceRanges[0]);
		assert.equal(chunkRanges[0].startSeq, run.result.compaction.details.replacedSpan.startSeq);
		assert.equal(chunkRanges[chunkRanges.length - 1].endSeq, run.result.compaction.details.replacedSpan.endSeq);
		for (let index = 1; index < chunkRanges.length; index += 1) {
			assert.equal(
				chunkRanges[index].startSeq,
				chunkRanges[index - 1].endSeq + 1,
				`${scenario.label}: contiguous chunk ranges`,
			);
		}
		let sawPairA = false;
		let sawPairB = false;
		for (const prompt of run.prompts) {
			const hasA1 = prompt.includes("A1_VISIBLE_TOOL_CALLS");
			const hasR1 = prompt.includes("TR1A_RESULT");
			const hasR2 = prompt.includes("TR1B_RESULT");
			assert.equal(hasA1, hasR1 && hasR2, `${scenario.label}: assistant call pair A must not split across chunks`);
			const hasA2 = prompt.includes("A2_VISIBLE_EDIT");
			const hasR3 = prompt.includes("TR2_RESULT_EDIT_OK");
			assert.equal(hasA2, hasR3, `${scenario.label}: assistant call pair B must not split across chunks`);
			if (hasA1 && hasR1 && hasR2) sawPairA = true;
			if (hasA2 && hasR3) sawPairB = true;
		}
		assert.equal(sawPairA && sawPairB, true, `${scenario.label}: both pairs must appear in chunks`);
	}
});

test("adapter deterministic-concat segmented success: three chunk calls, no merge, chunk-local fileOps, merged checkpoint metadata/usage/details", async () => {
	const messages = richConversationMessages({ trailingUser: true });
	const tokens = messages.map(estimateMessageTokens);
	const G2 = tokens[1] + tokens[2];
	const chunkPrompts = [];
	const run = await runAdapter(
		messages,
		{
			enableSegmented: true,
			checkpointId: "wc-step2c-concat",
			maxOutputTokens: 4096,
			modelBudget: budgetForAvailableSource(G2, {
				outputTokensPerChunk: 400,
				finalBudgetTokens: 2000,
			}),
			complete: async (_model, context) => {
				const prompt = promptOfContext(context);
				chunkPrompts.push(prompt);
				assert.ok(isChunkPrompt(prompt), "deterministic-concat must only issue chunk calls");
				const idx = chunkIndexFromPrompt(prompt);
				return {
					role: "assistant",
					content: [{ type: "text", text: buildChunkCheckpoint(prompt) }],
					stopReason: "stop",
					usage: usage(100 + idx * 100, 10 + idx * 10),
				};
			},
		},
		{
			fileOps: {
				read: ["/step2b/read.txt"],
				written: [],
				edited: ["/step2b/edited.txt"],
			},
		},
	);
	const result = run.result;
	assert.equal(result.cancel, undefined, JSON.stringify(result.diagnostics));
	assert.equal(chunkPrompts.length, 3, "exactly one chunk model call per planned atomic-paired chunk");
	assert.equal(run.completeCalls.length, 3, "deterministic-concat must not add a merge model call");
	assert.equal(chunkPrompts.every(isChunkPrompt), true);
	assert.equal(chunkPrompts.some(isMergePrompt), false);

	const promptWithUser = chunkPrompts.find((prompt) => prompt.includes("OLD_USER_REQUIREMENT"));
	const promptWithRead = chunkPrompts.find((prompt) => prompt.includes("READ_RESULT_EXCERPT"));
	const promptWithEdit = chunkPrompts.find((prompt) => prompt.includes("EDIT_RESULT_OK"));
	assert.ok(promptWithUser && promptWithRead && promptWithEdit, "each chunk carries its own chunk-local material");
	assert.equal(
		promptWithRead.includes("VISIBLE_THINKING_MATERIAL"),
		true,
		"visible thinking material projects with the assistant chunk",
	);
	assert.match(promptWithRead, /Tool call \(tool=read, call=call_read\): args=\{"path":"\/step2b\/read\.txt"\}/);
	assert.match(promptWithEdit, /Tool call \(tool=edit, call=call_edit\): args=\{"path":"\/step2b\/edited\.txt"\}/);
	assert.equal(promptWithRead.includes("File read during span: /step2b/read.txt"), true);
	assert.equal(
		promptWithRead.includes("/step2b/edited.txt"),
		false,
		"chunk-local fileOps must not repeat another chunk's file",
	);
	assert.equal(promptWithEdit.includes("File modified during span: /step2b/edited.txt"), true);
	assert.equal(
		promptWithEdit.includes("/step2b/read.txt"),
		false,
		"chunk-local fileOps must not repeat another chunk's file",
	);
	for (const prompt of chunkPrompts) {
		assert.match(prompt, /## Segmented chunk context/);
		assert.match(prompt, /chunk-local/);
		for (const secret of [
			"SECRET_TOKEN_ABC",
			"SECRET_API_VALUE",
			"SIGNED_THINKING_SECRET",
			"ENCRYPTED_THINKING_SECRET",
			"REDACTED_THINKING_SECRET",
			"TEXT_SIGNATURE_SECRET",
			"TOOL_THOUGHT_SIGNATURE_SECRET",
			"IMAGE_BASE64_SECRET",
		]) {
			assert.equal(prompt.includes(secret), false, `chunk prompt leaked ${secret}`);
		}
	}

	const parsed = wc.parseWorkingCheckpoint(result.compaction.summary);
	assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
	assert.equal(parsed.value.checkpointId, "wc-step2c-concat");
	assert.equal(parsed.value.baseCheckpointId, null);
	assert.deepEqual(parsed.value.supersedes, []);
	assert.equal(parsed.value.sourceRanges.length, 1);
	assert.equal(parsed.value.sections.goalAndConstraints.length, 3, "deterministic concat merges all chunk sections");
	const mergedGoals = parsed.value.sections.goalAndConstraints.map((item) => item.text).join(" ");
	assert.match(mergedGoals, /chunk 1 user requirements/);
	assert.match(mergedGoals, /chunk 2 user requirements/);
	assert.match(mergedGoals, /chunk 3 user requirements/);
	assert.equal(parsed.value.uncovered.length, 3);
	assert.equal(parsed.value.toVerify.length, 3);
	assert.equal(new Set(parsed.value.sections.rawAnchors).size, 6);

	const details = result.compaction.details;
	assert.equal(details.checkpointId, "wc-step2c-concat");
	assert.equal(details.adapterVersion, "step2c-1");
	assert.equal(details.segmentation.status, "segmented");
	assert.equal(details.segmentation.outputMode, "deterministic-concat");
	assert.equal(details.segmentation.chunkCount, 3);
	assert.equal(details.segmentation.mergeCalls, 0);
	assert.equal(details.segmentation.modelCalls, 3);
	assert.equal(details.segmentation.chunks.length, 3);
	assert.equal(new Set(details.segmentation.chunks.map((chunk) => chunk.checkpointId)).size, 3);
	const chunkRanges = details.segmentation.chunks.map((chunk) => chunk.sourceRanges[0]);
	assert.equal(chunkRanges[0].startSeq, details.replacedSpan.startSeq);
	assert.equal(chunkRanges[chunkRanges.length - 1].endSeq, details.replacedSpan.endSeq);
	for (let index = 1; index < chunkRanges.length; index += 1) {
		assert.equal(chunkRanges[index].startSeq, chunkRanges[index - 1].endSeq + 1);
	}
	assert.equal(details.modelCalls, 3);
	assert.equal(details.fileOps.readFiles.includes("/step2b/read.txt"), true);
	assert.equal(details.fileOps.modifiedFiles.includes("/step2b/edited.txt"), true);
	assert.equal(details.netGain.estimated, true);
	assert.equal(details.netGain.semanticCorrectness, "unverified");
	assert.ok(details.netGain.netGainTokens > 1000);
	assert.equal(result.compaction.usage.input, 100 + 200 + 300);
	assert.equal(result.compaction.usage.output, 10 + 20 + 30);
	assert.equal(run.writeCalls.length, 0);
});

test("adapter single-merge segmented success: chunks + exactly one merge over chunk notes only; final metadata/usage/details", async () => {
	const messages = richConversationMessages({ trailingUser: true });
	const chunkPrompts = [];
	const mergePrompts = [];
	const run = await runAdapter(
		messages,
		{
			enableSegmented: true,
			checkpointId: "wc-step2c-merge",
			...segmentedOptions(messages, "merge", { checkpointId: "wc-step2c-merge" }),
			complete: async (_model, context) => {
				const prompt = promptOfContext(context);
				if (isChunkPrompt(prompt)) {
					chunkPrompts.push(prompt);
					const idx = chunkIndexFromPrompt(prompt);
					return {
						role: "assistant",
						content: [{ type: "text", text: buildChunkCheckpoint(prompt) }],
						stopReason: "stop",
						usage: usage(100 + idx * 10, 10 + idx),
					};
				}
				assert.ok(isMergePrompt(prompt), "only chunk and merge calls are allowed");
				mergePrompts.push(prompt);
				return {
					role: "assistant",
					content: [{ type: "text", text: buildFinalCheckpoint(prompt) }],
					stopReason: "stop",
					usage: usage(500, 60),
				};
			},
		},
		{
			fileOps: {
				read: ["/step2b/read.txt"],
				written: [],
				edited: ["/step2b/edited.txt"],
			},
		},
	);
	const result = run.result;
	assert.equal(result.cancel, undefined, JSON.stringify(result.diagnostics));
	assert.equal(chunkPrompts.length, 3);
	assert.equal(mergePrompts.length, 1, "single-merge must make exactly one merge call");
	assert.equal(run.completeCalls.length, 4, "3 chunk calls + exactly 1 merge call");
	const mergePrompt = mergePrompts[0];
	assert.match(mergePrompt, /## Segmented merge task \(single merge call\)/);
	assert.match(mergePrompt, /chunk 1 user requirements/);
	assert.match(mergePrompt, /chunk 2 user requirements/);
	assert.match(mergePrompt, /chunk 3 user requirements/);
	assert.equal(mergePrompt.includes("OLD_USER_REQUIREMENT"), false, "merge prompt must not repeat full raw span");
	assert.equal(mergePrompt.includes("U".repeat(1000)), false);
	assert.equal(mergePrompt.includes("R".repeat(1000)), false);
	assert.equal(mergePrompt.includes("VISIBLE_THINKING_MATERIAL"), false);
	assert.equal(mergePrompt.includes("SECRET_TOKEN_ABC"), false);

	const parsed = wc.parseWorkingCheckpoint(result.compaction.summary);
	assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
	assert.equal(parsed.value.checkpointId, "wc-step2c-merge");
	assert.equal(parsed.value.baseCheckpointId, null);
	assert.deepEqual(parsed.value.supersedes, []);
	assert.equal(parsed.value.sections.goalAndConstraints[0].text, "Preserve merged segmented user requirements.");
	const details = result.compaction.details;
	assert.equal(details.segmentation.status, "segmented");
	assert.equal(details.segmentation.outputMode, "single-merge");
	assert.equal(details.segmentation.chunkCount, 3);
	assert.equal(details.segmentation.mergeCalls, 1);
	assert.equal(details.segmentation.modelCalls, 4);
	assert.equal(details.modelCalls, 4);
	assert.equal(result.compaction.usage.input, 100 + 110 + 120 + 500);
	assert.equal(result.compaction.usage.output, 10 + 11 + 12 + 60);
	assert.equal(details.fileOps.readFiles.includes("/step2b/read.txt"), true);
	assert.equal(details.fileOps.modifiedFiles.includes("/step2b/edited.txt"), true);
	assert.equal(details.netGain.estimated, true);
	assert.equal(details.netGain.semanticCorrectness, "unverified");
	assert.ok(details.netGain.netGainTokens > 1000);
	assert.equal(run.writeCalls.length, 0);
});

test("adapter single-merge failures fail closed without retry/native fallback: invalid merge, model error, timeout, maxMergeCalls and over-budget merge input", async () => {
	const messages = richConversationMessages({ trailingUser: true });
	const mergeBase = (overrides = {}) => segmentedOptions(messages, "merge", overrides);

	// Invalid merge output with maxRepairAttempts:1 still makes exactly one merge call.
	{
		let chunkCalls = 0;
		let mergeCalls = 0;
		const run = await runAdapter(messages, {
			...mergeBase({ maxRepairAttempts: 1 }),
			complete: async (_model, context) => {
				const prompt = promptOfContext(context);
				if (isChunkPrompt(prompt)) {
					chunkCalls += 1;
					return {
						role: "assistant",
						content: [{ type: "text", text: buildChunkCheckpoint(prompt) }],
						stopReason: "stop",
						usage: usage(50, 5),
					};
				}
				assert.ok(isMergePrompt(prompt));
				mergeCalls += 1;
				return {
					role: "assistant",
					content: [{ type: "text", text: "not a valid final checkpoint" }],
					stopReason: "stop",
					usage: usage(70, 9),
				};
			},
		});
		assert.equal(run.result.cancel, true);
		assert.equal(run.result.reason, "merge-checkpoint-invalid");
		assert.equal(chunkCalls, 3);
		assert.equal(mergeCalls, 1, "merge is never retried/second merged");
		assert.equal(run.writeCalls.length, 0);
	}

	// Merge model error stopReason.
	{
		let mergeCalls = 0;
		const run = await runAdapter(messages, {
			...mergeBase(),
			complete: async (_model, context) => {
				const prompt = promptOfContext(context);
				if (isChunkPrompt(prompt)) {
					return {
						role: "assistant",
						content: [{ type: "text", text: buildChunkCheckpoint(prompt) }],
						stopReason: "stop",
						usage: usage(51, 6),
					};
				}
				mergeCalls += 1;
				return {
					role: "assistant",
					content: [],
					stopReason: "error",
					errorMessage: "merge provider failed",
					usage: usage(80, 0),
				};
			},
		});
		assert.equal(run.result.cancel, true);
		assert.equal(run.result.reason, "merge-model-error");
		assert.equal(mergeCalls, 1);
		assert.equal(run.writeCalls.length, 0);
	}

	// Merge model timeout cancels promptly.
	{
		let mergeCalls = 0;
		const run = await runAdapter(messages, {
			...mergeBase({ timeoutMs: 30 }),
			complete: async (_model, context) => {
				const prompt = promptOfContext(context);
				if (isChunkPrompt(prompt)) {
					return {
						role: "assistant",
						content: [{ type: "text", text: buildChunkCheckpoint(prompt) }],
						stopReason: "stop",
						usage: usage(53, 8),
					};
				}
				mergeCalls += 1;
				return await new Promise(() => {});
			},
		});
		assert.equal(run.result.cancel, true);
		assert.equal(run.result.reason, "merge-timeout");
		assert.equal(mergeCalls, 1);
	}

	// maxMergeCalls=0 makes planner refuse single-merge before any model call.
	{
		const run = await runAdapter(messages, {
			...mergeBase({ maxMergeCalls: 0 }),
		});
		assert.equal(run.result.cancel, true);
		assert.equal(run.result.reason, "planning-refused");
		assert.equal(run.completeCalls.length, 0);
		assert.equal(run.writeCalls.length, 0);
	}

	// Oversized chunk notes exceed planner merge.inputEstimatedTokens before merge call.
	{
		let chunkCalls = 0;
		let mergeCalls = 0;
		const run = await runAdapter(messages, {
			...mergeBase(),
			complete: async (_model, context) => {
				const prompt = promptOfContext(context);
				if (isChunkPrompt(prompt)) {
					chunkCalls += 1;
					const meta = extractHostMetadata(prompt);
					const range = meta.sourceRanges[0];
					const anchors = [
						`seq:${range.startSeq}`,
						...(range.entryIds?.length ? [`entry:${range.entryIds[0]}`] : []),
					];
					const hugeNote = {
						...meta,
						uncovered: [{ reason: "chunk-uncovered" }],
						toVerify: [{ text: "verify chunk", anchors: [`seq:${range.startSeq}`] }],
						sections: {
							goalAndConstraints: [
								{ kind: "user_requirement", text: `HUGE_CHUNK_NOTE ${"Z".repeat(5000)}`, anchors },
							],
							state: [{ kind: "completed", text: "state", anchors: [] }],
							decisions: [{ kind: "decision", text: "decision", anchors }],
							reasoningAndAssumptions: [{ kind: "assumption", text: "assumption", anchors: [] }],
							attemptedAndRejected: [{ kind: "attempted", text: "attempted", anchors }],
							evidenceAndArtifacts: [{ kind: "evidence", text: "evidence", anchors }],
							openQuestionsAndNextSteps: [{ kind: "next_step", text: "next", anchors: [] }],
							rawAnchors: anchors,
						},
					};
					return {
						role: "assistant",
						content: [{ type: "text", text: wc.renderWorkingCheckpoint(hugeNote) }],
						stopReason: "stop",
						usage: usage(52, 7),
					};
				}
				mergeCalls += 1;
				return {
					role: "assistant",
					content: [{ type: "text", text: "MERGE_MUST_NOT_RUN" }],
					stopReason: "stop",
					usage: usage(1, 1),
				};
			},
		});
		assert.equal(run.result.cancel, true);
		assert.equal(run.result.reason, "merge-input-over-budget", JSON.stringify(run.result.diagnostics));
		assert.equal(chunkCalls, 3);
		assert.equal(mergeCalls, 0, "over-budget merge input must cancel before merge call");
		assert.equal(run.writeCalls.length, 0);
	}
});

test("adapter deterministic-concat failures: chunk errors/invalid/toolCall/metadata/timeout and planner budget refusals cancel with no fallback", async () => {
	const messages = richConversationMessages({ trailingUser: true });
	const baseOptions = segmentedOptions(messages, "concat");
	const control = { kind: "ok", timeoutMs: 3000, overrideBudget: null, extraOptions: null };

	const runScenario = async () =>
		await runAdapter(messages, {
			...baseOptions,
			timeoutMs: control.timeoutMs,
			...(control.overrideBudget ? { modelBudget: control.overrideBudget } : {}),
			...(control.extraOptions ?? {}),
			complete: async (_model, context) => {
				const prompt = promptOfContext(context);
				assert.ok(isChunkPrompt(prompt), "deterministic-concat must issue only chunk calls");
				const idx = chunkIndexFromPrompt(prompt);
				if (control.kind === "chunk2-error" && idx === 1) {
					return {
						role: "assistant",
						content: [],
						stopReason: "error",
						errorMessage: "chunk failed",
						usage: usage(20, 0),
					};
				}
				if (control.kind === "chunk1-invalid" && idx === 0) {
					return {
						role: "assistant",
						content: [{ type: "text", text: "not a checkpoint" }],
						stopReason: "stop",
						usage: usage(21, 1),
					};
				}
				if (control.kind === "chunk1-out-of-range" && idx === 0) {
					const meta = extractHostMetadata(prompt);
					const bad = {
						...meta,
						uncovered: [],
						toVerify: [],
						sections: {
							goalAndConstraints: [
								{ kind: "user_requirement", text: "Bad anchor claim.", anchors: ["seq:9999"] },
							],
							state: [{ kind: "completed", text: "state", anchors: [] }],
							decisions: [{ kind: "decision", text: "d", anchors: ["seq:9999"] }],
							reasoningAndAssumptions: [{ kind: "assumption", text: "a", anchors: [] }],
							attemptedAndRejected: [{ kind: "attempted", text: "t", anchors: ["seq:9999"] }],
							evidenceAndArtifacts: [{ kind: "evidence", text: "e", anchors: ["seq:9999"] }],
							openQuestionsAndNextSteps: [{ kind: "next_step", text: "n", anchors: [] }],
							rawAnchors: ["seq:9999"],
						},
					};
					return {
						role: "assistant",
						content: [{ type: "text", text: wc.renderWorkingCheckpoint(bad) }],
						stopReason: "stop",
						usage: usage(22, 2),
					};
				}
				if (control.kind === "chunk1-toolcall" && idx === 0) {
					return {
						role: "assistant",
						content: [
							{ type: "text", text: buildChunkCheckpoint(prompt) },
							{ type: "toolCall", id: "illegal_chunk_call", name: "bash", arguments: {} },
						],
						stopReason: "stop",
						usage: usage(23, 3),
					};
				}
				if (control.kind === "chunk1-metadata" && idx === 0) {
					return {
						role: "assistant",
						content: [
							{
								type: "text",
								text: buildChunkCheckpoint(prompt).replace(
									/"checkpointId": "[^"]+"/,
									'"checkpointId": "wc-wrong-chunk-id"',
								),
							},
						],
						stopReason: "stop",
						usage: usage(24, 4),
					};
				}
				if (control.kind === "timeout" && idx === 0) return await new Promise(() => {});
				return {
					role: "assistant",
					content: [{ type: "text", text: buildChunkCheckpoint(prompt) }],
					stopReason: "stop",
					usage: usage(100 + idx * 10, 10 + idx),
				};
			},
		});

	const expectCancel = async (kind, expectedReason, setup = {}) => {
		control.kind = kind;
		control.timeoutMs = setup.timeoutMs ?? 3000;
		control.overrideBudget = setup.overrideBudget ?? null;
		control.extraOptions = setup.extraOptions ?? null;
		const start = Date.now();
		const run = await runScenario();
		const elapsed = Date.now() - start;
		assert.equal(run.result?.cancel, true, `${kind}: expected cancel`);
		assert.equal(run.result.reason, expectedReason, `${kind}: ${JSON.stringify(run.result.diagnostics)}`);
		assert.equal(run.writeCalls.length, 0, `${kind}: no session writes`);
		return { run, elapsed, newCalls: run.completeCalls.length };
	};

	let outcome = await expectCancel("chunk2-error", "chunk-model-error");
	assert.equal(outcome.newCalls, 2);
	outcome = await expectCancel("chunk1-invalid", "chunk-checkpoint-invalid");
	assert.equal(outcome.newCalls, 2, "default maxRepairAttempts=1 retries an invalid chunk checkpoint once");
	outcome = await expectCancel("chunk1-out-of-range", "chunk-coverage-invalid");
	assert.equal(outcome.newCalls, 2);
	outcome = await expectCancel("chunk1-toolcall", "chunk-tool-call-in-response");
	assert.equal(outcome.newCalls, 2);
	outcome = await expectCancel("chunk1-metadata", "chunk-checkpoint-metadata-mismatch");
	assert.equal(outcome.newCalls, 2);
	outcome = await expectCancel("timeout", "chunk-timeout", { timeoutMs: 30 });
	assert.ok(outcome.elapsed < 1000, `chunk timeout should settle promptly (${outcome.elapsed}ms)`);
	assert.equal(outcome.newCalls, 1);

	// Planner refuses oversized single unit / no room for source.
	outcome = await expectCancel("ok", "planning-refused", {
		overrideBudget: {
			inputLimitTokens: 500,
			promptOverheadTokens: 0,
			metadataOverheadTokens: 0,
			outputReserveTokens: 100,
			fixedWrapperTokens: 0,
			finalBudgetTokens: 1024,
			maxOutputTokensPerCall: 300,
			estimatedOutputTokensPerChunk: 300,
		},
	});
	assert.equal(outcome.newCalls, 0);
	outcome = await expectCancel("ok", "planning-refused", { extraOptions: { maxCalls: 1 } });
	assert.equal(outcome.newCalls, 0);
	outcome = await expectCancel("ok", "planning-refused", {
		extraOptions: { maxCompressions: 0, compressionCount: 0 },
	});
	assert.equal(outcome.newCalls, 0);
	outcome = await expectCancel("ok", "planning-refused", {
		extraOptions: { maxCostUnits: 0, costPerCall: 1 },
	});
	assert.equal(outcome.newCalls, 0);
	outcome = await expectCancel("ok", "planning-refused", {
		extraOptions: { maxElapsedMs: 50, latencyPerCallMs: 100 },
	});
	assert.equal(outcome.newCalls, 0);
});

test("adapter segmented forwards host sessionId to every chunk/merge call and completeOptions.sessionId wins", async () => {
	const concatMessages = segmentedFixtureMessages();
	const { G1, G2 } = segmentedGroupTokens(concatMessages);
	const runConcat = async (extraOptions, sessionId) => {
		const calls = [];
		const run = await runAdapter(
			concatMessages,
			{
				enableSegmented: true,
				modelBudget: budgetForAvailableSource(G1 + G2, {
					outputTokensPerChunk: 400,
					finalBudgetTokens: 2000,
				}),
				complete: async (_model, context, options) => {
					const prompt = promptOfContext(context);
					calls.push({ options, prompt });
					assert.ok(isChunkPrompt(prompt), "deterministic-concat must issue only chunk calls");
					return {
						role: "assistant",
						content: [{ type: "text", text: buildChunkCheckpoint(prompt) }],
						stopReason: "stop",
						usage: usage(10, 10),
					};
				},
				...extraOptions,
			},
			{ sessionId },
		);
		return { run, calls };
	};

	const hostRun = await runConcat({}, "fake-step2l-session");
	assert.equal(hostRun.run.result.cancel, undefined, JSON.stringify(hostRun.run.result.diagnostics));
	assert.equal(hostRun.calls.length, 2, "two planned chunks = two model calls, no merge call");
	assert.equal(
		hostRun.calls.every((call) => isChunkPrompt(call.prompt)),
		true,
	);
	assert.equal(
		hostRun.calls.every((call) => isMergePrompt(call.prompt)),
		false,
	);
	assert.deepEqual(
		hostRun.calls.map((call) => chunkIndexFromPrompt(call.prompt)),
		[0, 1],
	);
	assert.deepEqual(
		hostRun.calls.map((call) => call.options.sessionId),
		["fake-step2l-session", "fake-step2l-session"],
	);
	assert.equal(hostRun.run.result.compaction.details.segmentation.outputMode, "deterministic-concat");
	assert.equal(hostRun.run.result.compaction.details.segmentation.chunkCount, 2);
	assert.equal(hostRun.run.result.compaction.details.segmentation.mergeCalls, 0);

	const overrideRun = await runConcat(
		{ completeOptions: { sessionId: "explicit-step2l-session" } },
		"fake-step2l-session",
	);
	assert.equal(overrideRun.run.result.cancel, undefined, JSON.stringify(overrideRun.run.result.diagnostics));
	assert.deepEqual(
		overrideRun.calls.map((call) => call.options.sessionId),
		["explicit-step2l-session", "explicit-step2l-session"],
	);

	// Single-merge forwards sessionId to every chunk and merge call; explicit overrides.
	const mergeMessages = richConversationMessages({ trailingUser: true });
	const runMerge = async (extraOptions, sessionId) => {
		const calls = [];
		const run = await runAdapter(
			mergeMessages,
			{
				...segmentedOptions(mergeMessages, "merge"),
				complete: async (_model, context, options) => {
					const prompt = promptOfContext(context);
					calls.push({ options, prompt });
					const text = isChunkPrompt(prompt) ? buildChunkCheckpoint(prompt) : buildFinalCheckpoint(prompt);
					return {
						role: "assistant",
						content: [{ type: "text", text }],
						stopReason: "stop",
						usage: usage(10, 10),
					};
				},
				...extraOptions,
			},
			{ sessionId },
		);
		return { run, calls };
	};
	const hostMerge = await runMerge({}, "fake-merge-session");
	assert.equal(hostMerge.run.result.cancel, undefined, JSON.stringify(hostMerge.run.result.diagnostics));
	assert.equal(hostMerge.run.result.compaction.details.segmentation.outputMode, "single-merge");
	assert.equal(hostMerge.calls.length, 4);
	assert.equal(
		hostMerge.calls.every((call) => call.options.sessionId === "fake-merge-session"),
		true,
	);
	const overrideMerge = await runMerge(
		{ completeOptions: { sessionId: "explicit-merge-session" } },
		"fake-merge-session",
	);
	assert.equal(overrideMerge.run.result.cancel, undefined, JSON.stringify(overrideMerge.run.result.diagnostics));
	assert.equal(
		overrideMerge.calls.every((call) => call.options.sessionId === "explicit-merge-session"),
		true,
	);
});

test("adapter segmented length-truncation repair: default cap raises 16384->32768, explicit cap honored, attempts bounded, merge uses API output cap", async () => {
	const { G1, G2 } = segmentedGroupTokens();
	const available = G1 + G2;

	const runScenario = async ({ explicitMaxOutputTokens, maxOutputTokensPerCall, maxRepairAttempts }) => {
		const calls = [];
		const perChunkAttempts = new Map();
		const messages = segmentedFixtureMessages();
		const complete = async (_model, context, options) => {
			const prompt = promptOfContext(context);
			calls.push({ options, prompt });
			assert.ok(isChunkPrompt(prompt), "deterministic-concat must only issue chunk calls");
			const chunkIndex = chunkIndexFromPrompt(prompt);
			const attempt = (perChunkAttempts.get(chunkIndex) ?? 0) + 1;
			perChunkAttempts.set(chunkIndex, attempt);
			if (chunkIndex === 0 && attempt === 1) {
				return {
					role: "assistant",
					content: [{ type: "text", text: "" }],
					stopReason: "length",
					usage: usage(10, 0),
				};
			}
			return {
				role: "assistant",
				content: [{ type: "text", text: buildChunkCheckpoint(prompt) }],
				stopReason: "stop",
				usage: usage(10, 10),
			};
		};
		const options = {
			enableSegmented: true,
			complete,
			model: { id: "fake-model", provider: "fake", api: "fake", contextWindow: 1_000_000 },
			modelBudget: budgetForAvailableSource(available, {
				finalBudgetTokens: 2000,
				maxOutputTokensPerCall,
				estimatedOutputTokensPerChunk: 400,
			}),
		};
		if (explicitMaxOutputTokens !== undefined) options.maxOutputTokens = explicitMaxOutputTokens;
		else options.maxOutputTokens = undefined;
		if (maxRepairAttempts !== undefined) options.maxRepairAttempts = maxRepairAttempts;
		const run = await runAdapter(messages, options);
		return { run, calls };
	};

	const defaultRun = await runScenario({ maxOutputTokensPerCall: 16_384 });
	assert.equal(defaultRun.run.result.cancel, undefined, JSON.stringify(defaultRun.run.result.diagnostics));
	assert.equal(defaultRun.calls.length, 3, "chunk 0 length attempt + repaired retry + chunk 1 = 3 calls");
	assert.equal(defaultRun.calls[0].options.maxTokens, 16_384, "default chunk cap starts at 16384");
	assert.equal(defaultRun.calls[1].options.maxTokens, 32_768, "length repair raises maxTokens to the 32768 ceiling");
	assert.ok(defaultRun.calls[1].options.maxTokens > defaultRun.calls[0].options.maxTokens);
	assert.match(defaultRun.calls[1].prompt, /cut off by the output limit/);
	const defaultDetails = defaultRun.run.result.compaction.details;
	assert.equal(defaultDetails.modelCalls, 3);
	assert.equal(defaultDetails.segmentation.status, "segmented");
	assert.equal(defaultDetails.segmentation.outputMode, "deterministic-concat");
	assert.equal(defaultDetails.segmentation.chunkCount, 2);
	assert.equal(defaultDetails.segmentation.mergeCalls, 0);
	assert.deepEqual(
		defaultDetails.segmentation.chunks.map((chunk) => chunk.modelCalls),
		[2, 1],
	);
	assert.equal(wc.parseWorkingCheckpoint(defaultRun.run.result.compaction.summary).ok, true);

	const explicitRun = await runScenario({ explicitMaxOutputTokens: 1024, maxOutputTokensPerCall: 1024 });
	assert.equal(explicitRun.run.result.cancel, undefined, JSON.stringify(explicitRun.run.result.diagnostics));
	assert.equal(explicitRun.calls.length, 3);
	assert.equal(explicitRun.calls[0].options.maxTokens, 1024, "explicit maxOutputTokens starts at 1024");
	assert.equal(
		explicitRun.calls[1].options.maxTokens,
		1024,
		"explicit maxOutputTokens is honored as a hard cap on length retry",
	);
	assert.match(explicitRun.calls[1].prompt, /cut off by the output limit/);
	assert.equal(explicitRun.run.result.compaction.details.modelCalls, 3);
	assert.deepEqual(
		explicitRun.run.result.compaction.details.segmentation.chunks.map((chunk) => chunk.modelCalls),
		[2, 1],
	);

	const noRetry = await runScenario({
		explicitMaxOutputTokens: 1024,
		maxOutputTokensPerCall: 1024,
		maxRepairAttempts: 0,
	});
	assert.equal(noRetry.run.result.cancel, true);
	assert.equal(noRetry.run.result.reason, "chunk-invalid-stop-reason");
	assert.equal(noRetry.calls.length, 1, "maxRepairAttempts=0 must not retry a length truncation");

	// Single-merge merge call uses API output cap, not the small final visible budget.
	const mergeMessages = richConversationMessages({ trailingUser: true });
	const mergeTokens = mergeMessages.map(estimateMessageTokens);
	const mergeG2 = mergeTokens[1] + mergeTokens[2];
	const mergeInputLimit = 60_000;
	const mergeCalls = [];
	const mergeRun = await runAdapter(mergeMessages, {
		...segmentedOptions(mergeMessages, "merge"),
		maxOutputTokens: 8192,
		modelBudget: {
			inputLimitTokens: mergeInputLimit,
			promptOverheadTokens: mergeInputLimit - 500 - mergeG2,
			metadataOverheadTokens: 0,
			outputReserveTokens: 500,
			fixedWrapperTokens: 0,
			finalBudgetTokens: 900,
			maxOutputTokensPerCall: 8192,
			estimatedOutputTokensPerChunk: 450,
		},
		complete: async (_model, context, options) => {
			const prompt = promptOfContext(context);
			mergeCalls.push({ prompt, options });
			const isChunk = isChunkPrompt(prompt);
			const isMerge = isMergePrompt(prompt);
			assert.equal(isChunk || isMerge, true, "single-merge must only issue chunk/merge adapter calls");
			return {
				role: "assistant",
				content: [{ type: "text", text: isChunk ? buildChunkCheckpoint(prompt) : buildFinalCheckpoint(prompt) }],
				stopReason: "stop",
				usage: usage(10, 10),
			};
		},
	});
	assert.equal(mergeRun.result.cancel, undefined, JSON.stringify(mergeRun.result.diagnostics));
	assert.equal(mergeRun.result.compaction.details.segmentation.outputMode, "single-merge");
	const mergeOnly = mergeCalls.filter((call) => isMergePrompt(call.prompt));
	assert.equal(mergeOnly.length, 1);
	assert.equal(mergeOnly[0].options.maxTokens, 8192, "merge output cap covers API output, not finalBudgetTokens=900");
	assert.equal(
		mergeCalls.every((call) => call.options.maxTokens === 8192),
		true,
	);
	assert.equal(wc.parseWorkingCheckpoint(mergeRun.result.compaction.summary).ok, true);
});

test("adapter segmented abort and overlapping lock: overlap rejects immediately; abort cancels in-flight chunk without write", async () => {
	const messages = richConversationMessages({ trailingUser: true });
	const fake = makeFakeSession(messages);
	const controller = new AbortController();
	fake.event.signal = controller.signal;
	let enteredResolve = null;
	const entered = new Promise((resolve) => {
		enteredResolve = resolve;
	});
	let calls = 0;
	const options = {
		...segmentedOptions(messages, "concat"),
		timeoutMs: 60_000,
		model: fake.ctx.model,
		estimateMessageTokens,
		estimator: textTokenEstimator,
		minimumNetGainTokens: 0,
		complete: async (_model, _context) => {
			calls += 1;
			enteredResolve();
			return await new Promise(() => {});
		},
	};
	const pending = adapter.handleWorkingCheckpointCompaction(fake.event, fake.ctx, options);
	await entered;
	assert.equal(calls, 1);
	const overlapping = await adapter.handleWorkingCheckpointCompaction(fake.event, fake.ctx, options);
	assert.equal(overlapping.cancel, true);
	assert.equal(overlapping.reason, "locked");
	assert.equal(calls, 1, "locked invocation must not call the provider again");
	const start = Date.now();
	controller.abort();
	const result = await pending;
	const elapsed = Date.now() - start;
	assert.equal(result.cancel, true);
	assert.equal(result.reason, "chunk-aborted", JSON.stringify(result.diagnostics));
	assert.ok(elapsed < 1000, `segmented abort should settle promptly (took ${elapsed}ms)`);
	assert.equal(fake.writeCalls.length, 0);
});

test("adapter hardening: tail-only/hidden fileOps cannot support evidence or leak, hidden call-id excluded, same-path filtering", async () => {
	// Tail-only file anchor (path exists only in kept tail, not summarized span).
	{
		const messages = [
			{ role: "user", content: `USER_SPAN_SCOPE ${"U".repeat(1800)}`, timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "SPAN_VISIBLE" },
					{ type: "toolCall", id: "call_span", name: "read", arguments: { path: "/span/allowed.txt" } },
				],
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call_span",
				toolName: "read",
				content: [{ type: "text", text: "SPAN_RESULT" }],
				isError: false,
				timestamp: 3,
			},
			{ role: "user", content: "KEEP_TAIL_SPAN", timestamp: 4 },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "call_tail", name: "read", arguments: { path: "/tail/only.txt" } }],
				timestamp: 5,
			},
		];
		let promptSeen = "";
		const run = await runAdapter(
			messages,
			{
				complete: async (_model, context) => {
					promptSeen = promptOfContext(context);
					const cp = wc.parseWorkingCheckpoint(buildCheckpointFromPrompt(promptSeen)).value;
					cp.sections.evidenceAndArtifacts[0].anchors = ["seq:0", "file:/tail/only.txt"];
					cp.sections.rawAnchors = ["seq:0", "file:/tail/only.txt"];
					return {
						role: "assistant",
						content: [{ type: "text", text: wc.renderWorkingCheckpoint(cp) }],
						stopReason: "stop",
						usage: usage(),
					};
				},
			},
			{ tailIndex: 3 },
		);
		assert.equal(run.result.cancel, true);
		assert.equal(run.result.reason, "net-gain-rejected", JSON.stringify(run.result.diagnostics));
		assert.equal(JSON.stringify(run.result.diagnostics).includes("anchor-not-in-branch"), true);
		assert.equal(promptSeen.includes("/tail/only.txt"), false, "kept-tail path must not enter span materials");
		assert.equal(run.writeCalls.length, 0);
	}

	// Hidden tool-call path supplied through host fileOps: never projected, never accepted as evidence.
	{
		const messages = [
			{ role: "user", content: `USER_HIDDEN_SCOPE ${"U".repeat(1800)}`, timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "VISIBLE_ASSISTANT_TEXT" },
					{
						type: "toolCall",
						hidden: true,
						id: "call_hidden",
						name: "read",
						arguments: { path: "/hidden/secret.txt" },
					},
				],
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call_hidden",
				toolName: "read",
				content: [{ type: "text", text: "HIDDEN_RESULT" }],
				isError: false,
				timestamp: 3,
			},
			{ role: "user", content: "KEEP_TAIL_HIDDEN", timestamp: 4 },
		];
		let promptSeen = "";
		const run = await runAdapter(
			messages,
			{
				complete: async (_model, context) => {
					promptSeen = promptOfContext(context);
					const cp = wc.parseWorkingCheckpoint(buildCheckpointFromPrompt(promptSeen)).value;
					cp.sections.evidenceAndArtifacts[0].anchors = ["seq:0", "file:/hidden/secret.txt"];
					cp.sections.rawAnchors = ["seq:0", "file:/hidden/secret.txt"];
					return {
						role: "assistant",
						content: [{ type: "text", text: wc.renderWorkingCheckpoint(cp) }],
						stopReason: "stop",
						usage: usage(),
					};
				},
			},
			{ fileOps: { read: ["/hidden/secret.txt"], written: [], edited: [] } },
		);
		assert.equal(
			promptSeen.includes("/hidden/secret.txt"),
			false,
			"hidden tool-call path must not enter fileOps materials",
		);
		assert.equal(
			promptSeen.includes("File read during span:"),
			false,
			"hidden-only host fileOps must be filtered out",
		);
		assert.equal(run.result.cancel, true);
		assert.equal(run.result.reason, "net-gain-rejected", JSON.stringify(run.result.diagnostics));
		assert.equal(JSON.stringify(run.result.diagnostics).includes("anchor-not-in-branch"), true);
	}

	// Same path visible read + hidden write: host fileOps must not classify the path as modified.
	{
		const messages = [
			{ role: "user", content: `USER_OPS_SCOPE ${"U".repeat(1800)}`, timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "OPS_VISIBLE" },
					{ type: "toolCall", id: "call_read_same", name: "read", arguments: { path: "/same/path.ts" } },
					{
						type: "toolCall",
						hidden: true,
						id: "call_hidden_write",
						name: "write",
						arguments: { path: "/same/path.ts", content: "HIDDEN_WRITE_BODY" },
					},
				],
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call_read_same",
				toolName: "read",
				content: [{ type: "text", text: "VISIBLE_READ_RESULT" }],
				isError: false,
				timestamp: 3,
			},
			{
				role: "toolResult",
				toolCallId: "call_hidden_write",
				toolName: "write",
				content: [{ type: "text", text: "WRITE_RESULT" }],
				isError: false,
				timestamp: 4,
			},
			{ role: "user", content: "KEEP_TAIL_OPS", timestamp: 5 },
		];
		let capturedPrompt = "";
		const run = await runAdapter(
			messages,
			{
				complete: async (_model, context) => {
					capturedPrompt = promptOfContext(context);
					return {
						role: "assistant",
						content: [{ type: "text", text: buildCheckpointFromPrompt(capturedPrompt) }],
						stopReason: "stop",
						usage: usage(),
					};
				},
			},
			{ fileOps: { read: ["/same/path.ts"], written: ["/same/path.ts"], edited: [] } },
		);
		assert.equal(run.result.cancel, undefined, JSON.stringify(run.result.diagnostics));
		assert.equal(capturedPrompt.includes("File read during span: /same/path.ts"), true);
		assert.equal(
			capturedPrompt.includes("File modified during span:"),
			false,
			"hidden write must not classify same path as modified",
		);
		assert.equal(capturedPrompt.includes("HIDDEN_WRITE_BODY"), false, "hidden tool-call args must stay hidden");
		assert.deepEqual(run.result.compaction.details.fileOps, { readFiles: ["/same/path.ts"], modifiedFiles: [] });
	}

	// Hidden call-id cannot be used as a call anchor even when a visible toolResult carries the same id.
	{
		const messages = [
			{ role: "user", content: `USER_HIDDEN_ID_SCOPE ${"U".repeat(1800)}`, timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "HIDDEN_ID_VISIBLE" },
					{
						type: "toolCall",
						hidden: true,
						id: "call_hidden_id",
						name: "read",
						arguments: { path: "/hidden/id.txt" },
					},
				],
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call_hidden_id",
				toolName: "read",
				content: [{ type: "text", text: "HIDDEN_ID_RESULT" }],
				isError: false,
				timestamp: 3,
			},
			{ role: "user", content: "KEEP_TAIL_HIDDEN_ID", timestamp: 4 },
		];
		const run = await runAdapter(messages, {
			complete: async (_model, context) => {
				const prompt = promptOfContext(context);
				const cp = wc.parseWorkingCheckpoint(buildCheckpointFromPrompt(prompt)).value;
				cp.sections.evidenceAndArtifacts[0].anchors = ["seq:0", "call:call_hidden_id"];
				cp.sections.rawAnchors = ["seq:0", "call:call_hidden_id"];
				return {
					role: "assistant",
					content: [{ type: "text", text: wc.renderWorkingCheckpoint(cp) }],
					stopReason: "stop",
					usage: usage(),
				};
			},
		});
		assert.equal(run.result.cancel, true, JSON.stringify(run.result.diagnostics));
		assert.equal(run.result.reason, "net-gain-rejected", JSON.stringify(run.result.diagnostics));
		const diag = JSON.stringify(run.result.diagnostics);
		assert.equal(
			diag.includes("anchor-call-outside-source-range") || diag.includes("anchor-not-in-branch"),
			true,
			diag,
		);
	}
});

test("adapter hardening: branch change and pending messages during model call fail closed; bashExecution exclusion and image/text handling", async () => {
	// Pending messages appearing during model call are rechecked before success.
	{
		const fake = makeFakeSession(simpleMessages());
		let pending = false;
		fake.ctx.hasPendingMessages = () => pending;
		const result = await adapter.handleWorkingCheckpointCompaction(fake.event, fake.ctx, {
			enabled: true,
			handledReasons: ["manual"],
			timeoutMs: 3000,
			model: { ...fake.ctx.model, contextWindow: 60_000 },
			estimateMessageTokens,
			estimator: textTokenEstimator,
			minimumNetGainTokens: 0,
			maxOutputTokens: 1024,
			complete: async (_model, context) => {
				pending = true;
				return {
					role: "assistant",
					content: [{ type: "text", text: buildCheckpointFromPrompt(promptOfContext(context)) }],
					stopReason: "stop",
					usage: usage(),
				};
			},
		});
		assert.equal(result.cancel, true);
		assert.equal(result.reason, "pending-messages", JSON.stringify(result.diagnostics));
		assert.equal(fake.writeCalls.length, 0);
	}

	// Branch changing during model call is revalidated and cancels.
	{
		const messages = simpleMessages();
		const fake = makeFakeSession(messages);
		let currentBranch = [...fake.branchEntries];
		fake.ctx.sessionManager.getBranch = () => currentBranch;
		let promptSeen = "";
		const result = await adapter.handleWorkingCheckpointCompaction(fake.event, fake.ctx, {
			enabled: true,
			handledReasons: ["manual"],
			timeoutMs: 3000,
			model: { ...fake.ctx.model, contextWindow: 60_000 },
			estimateMessageTokens,
			estimator: textTokenEstimator,
			minimumNetGainTokens: 0,
			maxOutputTokens: 1024,
			complete: async (_model, context) => {
				promptSeen = promptOfContext(context);
				currentBranch = [
					...currentBranch,
					{ id: "late-branch-entry", type: "message", message: { role: "user", content: "late", timestamp: 99 } },
				];
				return {
					role: "assistant",
					content: [{ type: "text", text: buildCheckpointFromPrompt(promptSeen) }],
					stopReason: "stop",
					usage: usage(),
				};
			},
		});
		assert.equal(result.cancel, true);
		assert.equal(result.reason, "branch-changed-during-compaction", JSON.stringify(result.diagnostics));
		assert.equal(fake.writeCalls.length, 0);
	}

	// Pi !! bashExecution excludeFromContext:true is excluded; allowed bash material remains.
	{
		const messages = simpleMessages();
		messages.splice(
			3,
			0,
			{
				role: "bashExecution",
				command: "echo EXCLUDED_SECRET_CMD_91",
				output: "EXCLUDED_SECRET_OUTPUT_91",
				exitCode: 0,
				cancelled: false,
				excludeFromContext: true,
				timestamp: 3.5,
			},
			{
				role: "bashExecution",
				command: "echo ALLOWED_CMD_22",
				output: "ALLOWED_OUTPUT_22",
				exitCode: 0,
				cancelled: false,
				excludeFromContext: false,
				timestamp: 3.6,
			},
		);
		const run = await runAdapter(messages);
		assert.equal(run.result.cancel, undefined, JSON.stringify(run.result.diagnostics));
		const prompt = run.prompts[0];
		assert.equal(prompt.includes("EXCLUDED_SECRET_CMD_91"), false, "excluded !! bash command must not be projected");
		assert.equal(
			prompt.includes("EXCLUDED_SECRET_OUTPUT_91"),
			false,
			"excluded !! bash output must not be projected",
		);
		assert.ok(prompt.includes("ALLOWED_OUTPUT_22"), "non-excluded bashExecution material remains projected");
	}

	// Image-only span cancels no-usable-materials before any model call.
	{
		const run = await runAdapter([
			{
				role: "user",
				content: [{ type: "image", data: "T3_IMAGE_ONLY_BASE64_SECRET", mimeType: "image/png" }],
				timestamp: 1,
			},
			{ role: "user", content: "T3_IMAGE_ONLY_KEPT_TAIL", timestamp: 2 },
		]);
		assert.equal(run.result.cancel, true);
		assert.equal(run.result.reason, "no-usable-materials", JSON.stringify(run.result.diagnostics));
		assert.equal(run.completeCalls.length, 0);
		assert.equal(run.writeCalls.length, 0);
	}

	// Failed tool result keeps isError=true diagnostic; image+text drops image bytes but keeps text.
	{
		const failed = await runAdapter([
			{ role: "user", content: `T3_FAILED_TOOL_OLD_USER ${"U".repeat(1800)}`, timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "T3_FAILED_TOOL_CALLING" },
					{ type: "toolCall", id: "call_t3_failed", name: "t3_dummy", arguments: { path: "/t3/failed" } },
				],
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call_t3_failed",
				toolName: "t3_dummy",
				content: [{ type: "text", text: "T3_FAILED_TOOL_DIAGNOSTIC command failed with exit code 7" }],
				isError: true,
				timestamp: 3,
			},
			{ role: "user", content: "T3_FAILED_TOOL_KEPT_TAIL", timestamp: 4 },
		]);
		assert.equal(failed.result.cancel, undefined, JSON.stringify(failed.result.diagnostics));
		assert.equal(failed.prompts[0].includes("T3_FAILED_TOOL_DIAGNOSTIC command failed with exit code 7"), true);
		assert.equal(failed.prompts[0].includes("isError=true"), true, "failed tool diagnostic retains isError status");

		const imageText = await runAdapter([
			{ role: "user", content: `T3_IMAGE_TEXT_OLD_USER ${"U".repeat(1800)}`, timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "T3_IMAGE_TEXT_CALL" },
					{ type: "toolCall", id: "call_t3_img", name: "t3_view", arguments: { path: "/t3/image.png" } },
				],
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call_t3_img",
				toolName: "t3_view",
				content: [
					{ type: "text", text: "T3_IMAGE_TEXT_RESULT_VISIBLE" },
					{ type: "image", data: "T3_IMAGE_BASE64_SECRET", mimeType: "image/png" },
				],
				isError: false,
				timestamp: 3,
			},
			{ role: "user", content: "T3_IMAGE_TEXT_KEPT_TAIL", timestamp: 4 },
		]);
		assert.equal(imageText.result.cancel, undefined, JSON.stringify(imageText.result.diagnostics));
		assert.equal(imageText.prompts[0].includes("T3_IMAGE_TEXT_RESULT_VISIBLE"), true);
		assert.equal(imageText.prompts[0].includes("[1 non-text block(s) omitted]"), true);
		assert.equal(imageText.prompts[0].includes("T3_IMAGE_BASE64_SECRET"), false);
		assert.equal(imageText.result.compaction.summary.includes("T3_IMAGE_BASE64_SECRET"), false);
		assert.equal(JSON.stringify(imageText.result.compaction.details).includes("T3_IMAGE_BASE64_SECRET"), false);
	}
});

test("adapter hardening: material redaction, rule 13 concision prompt, reversed-pair planner reason, dropped merge anchors and context_edit derived realm", async () => {
	// Authorization Basic/JSON-quoted and composite secret keys redacted before projection.
	{
		const messages = simpleMessages();
		messages[0] = {
			...messages[0],
			content: [
				"Authorization: Basic dXNlcjpwYXNz",
				'{"Authorization":"Basic ZXhhbXBsZTpzZWNyZXQ="}',
				"AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
				'{"client_secret":"SUPER_CLIENT_SECRET_VALUE"}',
				`preview public 12345 ${"P".repeat(6000)}`,
			].join("\n"),
		};
		const run = await runAdapter(messages);
		assert.equal(run.result.cancel, undefined, JSON.stringify(run.result.diagnostics));
		const prompt = run.prompts[0];
		for (const secret of [
			"dXNlcjpwYXNz",
			"ZXhhbXBsZTpzZWNyZXQ=",
			"wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
			"SUPER_CLIENT_SECRET_VALUE",
		]) {
			assert.equal(prompt.includes(secret), false, `secret leaked into prompt: ${secret}`);
		}
		assert.ok(prompt.includes("[REDACTED]"));
	}

	// Prompt includes rule 13 concision requirement and rule 9 no-old-anchor rule.
	{
		const run = await runAdapter(simpleMessages());
		assert.equal(run.result.cancel, undefined, JSON.stringify(run.result.diagnostics));
		const prompt = run.prompts[0];
		assert.ok(prompt.includes("13. Keep every bullet concise (one line when possible)."));
		assert.ok(
			prompt.includes("Never copy long source passages, repeated padding, logs, tables or raw excerpts verbatim"),
		);
		assert.ok(
			prompt.includes(
				"summarize requirements/evidence in your own words while preserving exact identifiers, numbers, paths, error codes and anchors.",
			),
		);
		assert.ok(
			prompt.includes("The whole output, including any reasoning tokens, must fit the output token budget hint."),
		);
		assert.match(prompt, /Output token budget hint: \d+\./);
		assert.ok(prompt.includes("never copy previousCheckpoint raw anchors"));
	}

	// Reversed tool result/call planner refusal exposes structural planReason and makes zero model calls.
	{
		let modelCalls = 0;
		const run = await runAdapter(
			[
				{ role: "user", content: `USER_REVERSED_SCOPE ${"U".repeat(1800)}`, timestamp: 1 },
				{
					role: "toolResult",
					toolCallId: "call_rev",
					toolName: "read",
					content: [{ type: "text", text: "REVERSED_RESULT" }],
					isError: false,
					timestamp: 2,
				},
				{
					role: "assistant",
					content: [{ type: "toolCall", id: "call_rev", name: "read", arguments: { path: "/rev.txt" } }],
					timestamp: 3,
				},
				{ role: "user", content: "KEEP_TAIL_REVERSED", timestamp: 4 },
			],
			{
				complete: async () => {
					modelCalls += 1;
					throw new Error("model must not be called on structural planner refusal");
				},
			},
		);
		assert.equal(modelCalls, 0);
		assert.equal(run.result.cancel, true);
		assert.equal(run.result.reason, "planning-refused", JSON.stringify(run.result.diagnostics));
		assert.equal(run.result.diagnostics?.[0]?.details?.planReason, "orphan-tool-result");
	}

	// Single-merge dropping chunk anchors fails merge-content-dropped.
	{
		const messages = richConversationMessages({ trailingUser: true });
		const run = await runAdapter(messages, {
			...segmentedOptions(messages, "merge"),
			complete: async (_model, context) => {
				const prompt = promptOfContext(context);
				if (isChunkPrompt(prompt)) {
					return {
						role: "assistant",
						content: [{ type: "text", text: buildChunkCheckpoint(prompt) }],
						stopReason: "stop",
						usage: usage(10, 10),
					};
				}
				assert.equal(isMergePrompt(prompt), true);
				const cp = wc.parseWorkingCheckpoint(buildFinalCheckpoint(prompt)).value;
				const raw = Array.isArray(cp.sections.rawAnchors) ? cp.sections.rawAnchors : [];
				const dropIndex = raw.findIndex(
					(anchor) => typeof anchor === "string" && (anchor.startsWith("seq:") || anchor.startsWith("entry:")),
				);
				assert.ok(dropIndex >= 0, "merge fixture must have a raw anchor to drop");
				cp.sections.rawAnchors = raw.filter((_, index) => index !== dropIndex);
				return {
					role: "assistant",
					content: [{ type: "text", text: wc.renderWorkingCheckpoint(cp) }],
					stopReason: "stop",
					usage: usage(10, 10),
				};
			},
		});
		assert.equal(run.result.cancel, true, JSON.stringify(run.result.diagnostics));
		assert.equal(run.result.reason, "merge-content-dropped", JSON.stringify(run.result.diagnostics));
	}

	// context_edit replacement is marked derived and cannot support evidence anchors; spanning user material exposes user:<entryId>.
	{
		const fx = fixture("adapter-context-edit-");
		const sm = pi.SessionManager.inMemory(fx.workspace);
		const userEntry = sm.appendMessage({
			role: "user",
			content: "RAW_USER_CONTENT_ORIGINAL",
			timestamp: 1,
		});
		sm.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: `RAW_ASSISTANT_CONTENT ${"A".repeat(8000)}` }],
			...MODEL_META,
			usage: usage(200, 10),
			stopReason: "stop",
			timestamp: 2,
		});
		sm.appendContextEdit(userEntry, { content: [{ type: "text", text: "DERIVED_CARD_REPLACEMENT_TEXT" }] });
		sm.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: `RAW_ASSISTANT_AFTER_EDIT ${"B".repeat(4000)}` }],
			...MODEL_META,
			usage: usage(200, 10),
			stopReason: "stop",
			timestamp: 3,
		});
		sm.appendMessage({ role: "user", content: "TAIL_KEEP_CONTEXT_EDIT_TEST", timestamp: 4 });
		const branchEntries = sm.getBranch();
		const preparation = prepareCompaction(branchEntries, {
			enabled: true,
			reserveTokens: 100,
			keepRecentTokens: 1,
		});
		assert.ok(preparation, "prepareCompaction should include the context_edit span");
		const { wrapper, writeCalls } = makeReadOnlyWrapper(sm);
		const event = {
			reason: "manual",
			branchEntries,
			preparation,
			signal: new AbortController().signal,
		};
		const ctx = {
			model: { id: "fake-model", provider: "fake", api: "fake", contextWindow: 50_000 },
			sessionManager: wrapper,
		};
		let capturedPrompt = "";
		const result = await adapter.handleWorkingCheckpointCompaction(event, ctx, {
			enabled: true,
			handledReasons: ["manual"],
			timeoutMs: 3000,
			model: ctx.model,
			estimateMessageTokens,
			estimator: textTokenEstimator,
			minimumNetGainTokens: 0,
			maxOutputTokens: 1024,
			complete: async (_model, context) => {
				capturedPrompt = promptOfContext(context);
				return {
					role: "assistant",
					content: [{ type: "text", text: buildCheckpointFromPrompt(capturedPrompt) }],
					stopReason: "stop",
					usage: usage(10, 5),
				};
			},
		});
		assert.match(
			capturedPrompt,
			/\[Derived clue — NOT raw evidence\] Old user message: DERIVED_CARD_REPLACEMENT_TEXT/,
		);
		assert.equal(
			capturedPrompt.includes("RAW_USER_CONTENT_ORIGINAL"),
			false,
			"raw pre-edit content must not be used as current material",
		);
		assert.ok(capturedPrompt.includes(`user:${userEntry}`), "user material must expose its user:<entryId> anchor");
		assert.equal(result.cancel, true, JSON.stringify(result.diagnostics));
		const errors = result.diagnostics?.[0]?.details?.errors ?? [];
		assert.ok(
			errors.some(
				(error) => error.code === "derived-source-used-as-evidence" || error.code === "derived-anchor-not-raw",
			),
			JSON.stringify(errors),
		);
		assert.equal(writeCalls.length, 0);
	}
});

test("adapter repair attempts merge usage/cost across attempts (offline accounting only)", async () => {
	const rates = { input: 3e-6, output: 15e-6 };
	const makeCostUsage = (input, output) => {
		const cost = {
			input: input * rates.input,
			output: output * rates.output,
			cacheRead: 0,
			cacheWrite: 0,
			total: input * rates.input + output * rates.output,
		};
		return {
			input,
			output,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: input + output,
			cost,
		};
	};
	let attempt = 0;
	const run = await runAdapter(simpleMessages(), {
		maxRepairAttempts: 1,
		complete: async (_model, context) => {
			attempt += 1;
			if (attempt === 1) {
				return {
					role: "assistant",
					content: [{ type: "text", text: "not a valid checkpoint" }],
					stopReason: "stop",
					usage: makeCostUsage(100, 20),
				};
			}
			return {
				role: "assistant",
				content: [{ type: "text", text: buildCheckpointFromPrompt(promptOfContext(context)) }],
				stopReason: "stop",
				usage: makeCostUsage(140, 35),
			};
		},
	});
	assert.equal(run.result.cancel, undefined, JSON.stringify(run.result.diagnostics));
	const merged = run.result.compaction.usage;
	assert.equal(merged.input, 240);
	assert.equal(merged.output, 55);
	assert.equal(merged.totalTokens, 295);
	assert.ok(Math.abs(merged.cost.total - (240 * rates.input + 55 * rates.output)) < 1e-9);
	assert.equal(run.result.compaction.details.modelCalls, 2);
	assert.equal(attempt, 2);
});

function emptySections() {
	return {
		goalAndConstraints: [],
		state: [],
		decisions: [],
		reasoningAndAssumptions: [],
		attemptedAndRejected: [],
		evidenceAndArtifacts: [],
		openQuestionsAndNextSteps: [],
		rawAnchors: [],
	};
}

function anchorsForRange(range) {
	const anchors = [`seq:${range.startSeq}`];
	if (Array.isArray(range.entryIds) && range.entryIds.length > 0) anchors.push(`entry:${range.entryIds[0]}`);
	return anchors;
}

function addT8Items(sections, promptText, anchors) {
	const has = (marker) => promptText.includes(marker);
	if (has("T8_OLD_CONSTRAINT") || has("T8_CONSTRAINT_CHANGE") || has("T8_CURRENT_CONSTRAINT")) {
		sections.goalAndConstraints.push({
			kind: "user_constraint",
			text: "T8_CURRENT_CONSTRAINT current output budget cap 42.5 GB after the constraint change.",
			anchors: [...anchors],
		});
		sections.goalAndConstraints.push({
			kind: "user_constraint",
			text: "T8_OLD_CONSTRAINT old budget 10 GB was superseded by the 42.5 GB cap.",
			anchors: [...anchors],
		});
	}
	if (has("T8_KEY_NUMBER")) {
		sections.goalAndConstraints.push({
			kind: "verified_fact",
			text: "T8_KEY_NUMBER measured latency 17.25 ms at 3.5 V.",
			anchors: [...anchors],
		});
	}
	if (has("T8_REJECTED_PLAN_X")) {
		sections.decisions.push({
			kind: "rejected_decision",
			text: "T8_REJECTED_PLAN_X rejected plan X because it is unstable.",
			anchors: [...anchors],
			supersedes: ["plan-X"],
		});
	}
	if (has("T8_DECISION_METHOD_B")) {
		sections.decisions.push({
			kind: "decision",
			text: "T8_DECISION_METHOD_B use method B for the current path.",
			anchors: [...anchors],
		});
	}
	if (has("T8_OLD_DECISION_A_METHOD_A") || has("T8_CONTRADICTION")) {
		sections.decisions.push({
			kind: "superseded_decision",
			text: "T8_OLD_DECISION_A_METHOD_A method A was superseded by method B.",
			anchors: [...anchors],
			supersedes: ["decision-A"],
		});
	}
	if (has("T8_FAILURE_PATH")) {
		sections.attemptedAndRejected.push({
			kind: "attempted",
			text: "T8_FAILURE_PATH export ran and failed with exit code 7.",
			anchors: [...anchors],
		});
		sections.attemptedAndRejected.push({
			kind: "rejected",
			text: "T8_FAILURE_PATH failed export path was abandoned.",
			anchors: [...anchors],
		});
	}
	if (has("T8_ARTIFACT_V1")) {
		sections.evidenceAndArtifacts.push({
			kind: "artifact",
			text: "T8_ARTIFACT_V1 report.md was replaced by T8_ARTIFACT_V2 report.md.",
			anchors: [...anchors],
		});
	}
	if (has("T8_NEW_DELTA_CONSTRAINT")) {
		sections.goalAndConstraints.push({
			kind: "user_constraint",
			text: "T8_NEW_DELTA_CONSTRAINT maintain the current budget cap 42.5 GB on the new delta.",
			anchors: [...anchors],
		});
	}
	if (has("T8_NEW_DELTA_RESULT")) {
		sections.evidenceAndArtifacts.push({
			kind: "verified_fact",
			text: "T8_NEW_DELTA_RESULT verified new delta result with 99.5 percent completion.",
			anchors: [...anchors],
		});
	}
	sections.state.push({ kind: "completed", text: "T8_SHARED_DEDUPE historical span chunk processed.", anchors: [] });
	sections.reasoningAndAssumptions.push({
		kind: "assumption",
		text: "T8_ASSUMPTION no unverified claim outside anchors.",
		anchors: [],
	});
	sections.openQuestionsAndNextSteps.push({
		kind: "next_step",
		text: "T8_NEXT continue from preserved tail.",
		anchors: [],
	});
}

function buildT8ChunkCheckpoint(prompt) {
	const meta = extractHostMetadata(prompt);
	const range = meta.sourceRanges[0];
	const anchors = anchorsForRange(range);
	const sections = emptySections();
	addT8Items(sections, prompt, anchors);
	sections.rawAnchors = [...anchors];
	const checkpoint = {
		...meta,
		uncovered: [...(Array.isArray(meta.uncovered) ? meta.uncovered : []), { reason: "T8_SHARED_UNCOVERED" }],
		toVerify: [...(Array.isArray(meta.toVerify) ? meta.toVerify : []), { text: "T8_SHARED_VERIFY" }],
		sections,
	};
	return wc.renderWorkingCheckpoint(checkpoint);
}

function buildT8MergeCheckpoint(prompt) {
	const meta = extractHostMetadata(prompt);
	const anchors = [...promptBulletAnchors(prompt)];
	for (const range of meta.sourceRanges) {
		for (const anchor of anchorsForRange(range)) if (!anchors.includes(anchor)) anchors.push(anchor);
	}
	const sections = emptySections();
	addT8Items(sections, prompt, anchors);
	sections.rawAnchors = [...anchors];
	const checkpoint = {
		...meta,
		uncovered: [...(Array.isArray(meta.uncovered) ? meta.uncovered : []), { reason: "T8_SHARED_UNCOVERED" }],
		toVerify: [...(Array.isArray(meta.toVerify) ? meta.toVerify : []), { text: "T8_SHARED_VERIFY" }],
		sections,
	};
	return wc.renderWorkingCheckpoint(checkpoint);
}

function baseT8Messages() {
	const big = (label, fill, chars = 3600) => `${label} ${fill.repeat(chars)}`;
	return [
		{
			role: "user",
			content: big(
				"T8_SHARED_STATE T8_OLD_CONSTRAINT T8_CONSTRAINT_CHANGE old budget 10 GB now superseded by current T8_CURRENT_CONSTRAINT budget cap 42.5 GB.",
				"P",
			),
			timestamp: 1,
		},
		{
			role: "assistant",
			content: [{ type: "text", text: big("T8_KEY_NUMBER measured latency 17.25 ms at 3.5 V.", "Q") }],
			timestamp: 2,
		},
		{
			role: "user",
			content: big(
				"T8_REJECTED_PLAN_X rejected because unstable; T8_DECISION_METHOD_B use method B; T8_OLD_DECISION_A_METHOD_A superseded by method B; T8_CONTRADICTION.",
				"S",
			),
			timestamp: 3,
		},
		{
			role: "assistant",
			content: [
				{
					type: "text",
					text: big(
						"T8_FAILURE_PATH export exited code 7; T8_ARTIFACT_V1 report.md replaced by T8_ARTIFACT_V2.",
						"W",
					),
				},
			],
			timestamp: 4,
		},
		{
			role: "user",
			content: big("T8_RAW_PADDING_DO_NOT_MERGE keep this raw padding out of chunk notes.", "X"),
			timestamp: 5,
		},
		{ role: "user", content: "T8_CURRENT_TAIL keep this current tail intact.", timestamp: 6 },
	];
}

function assertT8Quality(summary, details, sourceSpan) {
	const parsed = wc.parseWorkingCheckpoint(summary);
	assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
	const cp = parsed.value;
	assert.equal(cp.derived, true);
	assert.equal(cp.notEvidence, true);
	assert.equal(cp.notInstruction, true);
	assert.equal(cp.notAuthorization, true);
	assert.equal(details.derived, true);
	assert.equal(details.notEvidence, true);
	assert.equal(details.notInstruction, true);
	assert.equal(details.notAuthorization, true);
	assert.equal(details.netGain.estimated, true);
	assert.equal(details.netGain.semanticCorrectness, "unverified");
	if (details.segmentation) assert.equal(details.segmentation.semanticCorrectness, "unverified");

	const sectionTexts = (key) => (cp.sections?.[key] ?? []).map((item) => item.text);
	const constraints = sectionTexts("goalAndConstraints").join(" | ");
	assert.equal(constraints.includes("T8_CURRENT_CONSTRAINT"), true);
	assert.equal(constraints.includes("42.5 GB"), true);
	assert.equal(constraints.includes("T8_KEY_NUMBER"), true);
	assert.equal(constraints.includes("17.25 ms"), true);
	assert.equal(constraints.includes("3.5 V"), true);
	const decisions = cp.sections.decisions;
	assert.equal(
		decisions.some(
			(item) =>
				item.kind === "rejected_decision" &&
				item.text.includes("T8_REJECTED_PLAN_X") &&
				item.supersedes?.includes("plan-X"),
		),
		true,
	);
	assert.equal(
		decisions.some((item) => item.kind === "decision" && item.text.includes("T8_REJECTED_PLAN_X")),
		false,
		"rejected plan must never be revived as an active decision",
	);
	assert.equal(
		decisions.some((item) => item.kind === "superseded_decision" && item.text.includes("T8_OLD_DECISION_A_METHOD_A")),
		true,
	);
	assert.equal(
		decisions.some((item) => item.kind === "decision" && item.text.includes("T8_DECISION_METHOD_B")),
		true,
	);
	const attempted = sectionTexts("attemptedAndRejected").join(" | ");
	assert.equal(attempted.includes("T8_FAILURE_PATH"), true);
	assert.equal(attempted.includes("exit code 7"), true);
	const evidence = sectionTexts("evidenceAndArtifacts").join(" | ");
	assert.equal(evidence.includes("T8_ARTIFACT_V1"), true);
	assert.equal(evidence.includes("T8_ARTIFACT_V2"), true);

	assert.equal(cp.sections.state.filter((item) => item.text.includes("T8_SHARED_DEDUPE")).length, 1);
	assert.equal(cp.uncovered.filter((item) => item.reason === "T8_SHARED_UNCOVERED").length, 1);
	assert.equal(cp.toVerify.filter((item) => item.text === "T8_SHARED_VERIFY").length, 1);

	const rawAnchors = cp.sections.rawAnchors;
	assert.equal(Array.isArray(rawAnchors) && rawAnchors.length > 0, true);
	assert.equal(new Set(rawAnchors).size, rawAnchors.length, "rawAnchors deduped");
	for (const anchor of rawAnchors) {
		const parsedAnchor = wc.parseAnchorToken(anchor);
		assert.equal(parsedAnchor.ok, true, `invalid raw anchor ${anchor}`);
		assert.equal(["seq", "entry", "call", "file", "url", "user"].includes(parsedAnchor.prefix), true);
		if (parsedAnchor.prefix === "seq") {
			assert.equal(
				parsedAnchor.seq >= sourceSpan.startSeq && parsedAnchor.seq <= sourceSpan.endSeq,
				true,
				`seq anchor ${anchor} outside replaced span`,
			);
		}
	}
	for (const key of wc.CHECKPOINT_SECTION_KEYS) {
		if (key === "rawAnchors") continue;
		for (const item of cp.sections[key]) {
			for (const anchor of item.anchors ?? []) {
				const parsedAnchor = wc.parseAnchorToken(anchor);
				assert.equal(parsedAnchor.ok, true, `invalid item anchor ${anchor}`);
				assert.equal(
					["checkpoint", "summary", "derived", "compaction"].includes(parsedAnchor.prefix),
					false,
					"derived anchor used in checkpoint",
				);
			}
			if (item.kind === "verified_fact" || item.kind === "evidence" || item.kind === "artifact") {
				assert.ok((item.anchors ?? []).length > 0, `evidence-like item lacks source anchor: ${item.text}`);
			}
		}
	}
	assert.equal(cp.sourceRanges[0].startSeq, sourceSpan.startSeq);
	assert.equal(cp.sourceRanges[cp.sourceRanges.length - 1].endSeq, sourceSpan.endSeq);
	for (let i = 1; i < cp.sourceRanges.length; i += 1) {
		assert.equal(cp.sourceRanges[i].startSeq, cp.sourceRanges[i - 1].endSeq + 1);
	}
	return cp;
}

test("adapter T8 structural quality: deterministic-concat and single-merge preserve constraints/numbers/decisions/rejected/artifacts/anchors/dedupe", async () => {
	const messages = baseT8Messages();
	const makeComplete = (calls) => async (_model, context) => {
		const prompt = promptOfContext(context);
		const isChunk = isChunkPrompt(prompt);
		const isMerge = isMergePrompt(prompt);
		assert.equal(isChunk || isMerge, true, "only chunk/merge adapter calls expected");
		const idx = isChunk ? chunkIndexFromPrompt(prompt) : -1;
		calls.push({ prompt, type: isChunk ? "chunk" : "merge", idx });
		const text = isChunk ? buildT8ChunkCheckpoint(prompt) : buildT8MergeCheckpoint(prompt);
		return {
			role: "assistant",
			content: [{ type: "text", text }],
			stopReason: "stop",
			usage: isChunk ? usage(90 + idx * 20, 25 + idx * 5) : usage(140, 60),
		};
	};

	// deterministic-concat
	const concatCalls = [];
	const concatRun = await runAdapter(messages, {
		...segmentedOptions(messages, "concat"),
		complete: makeComplete(concatCalls),
	});
	assert.equal(concatRun.result.cancel, undefined, JSON.stringify(concatRun.result.diagnostics));
	const chunkPrompts = concatCalls.filter((call) => call.type === "chunk");
	const concatMerges = concatCalls.filter((call) => call.type === "merge");
	assert.equal(chunkPrompts.length >= 2, true, `expected >=2 chunk calls, got ${chunkPrompts.length}`);
	assert.equal(concatMerges.length, 0, "deterministic-concat must not call merge model");
	assert.equal(concatRun.result.compaction.details.segmentation.outputMode, "deterministic-concat");
	assert.equal(concatRun.result.compaction.details.segmentation.mergeCalls, 0);
	assert.equal(concatRun.result.compaction.details.segmentation.chunkCount, chunkPrompts.length);
	assert.equal(concatRun.result.compaction.details.previousSummaryStatus, "none");
	const concatCp = assertT8Quality(
		concatRun.result.compaction.summary,
		concatRun.result.compaction.details,
		concatRun.result.compaction.details.replacedSpan,
	);
	assert.equal(concatCp.baseCheckpointId, null);
	assert.deepEqual(concatCp.supersedes, []);
	const concatRanges = concatRun.result.compaction.details.segmentation.chunks.map((chunk) => chunk.sourceRanges[0]);
	assert.equal(concatRanges.length, chunkPrompts.length);
	for (let i = 1; i < concatRanges.length; i += 1) {
		assert.equal(concatRanges[i].startSeq, concatRanges[i - 1].endSeq + 1);
	}
	assert.equal(concatRun.writeCalls.length, 0);

	// single-merge
	const mergeCalls = [];
	const mergeRun = await runAdapter(messages, {
		...segmentedOptions(messages, "merge"),
		complete: makeComplete(mergeCalls),
	});
	assert.equal(mergeRun.result.cancel, undefined, JSON.stringify(mergeRun.result.diagnostics));
	const mergeChunks = mergeCalls.filter((call) => call.type === "chunk");
	const mergeOnly = mergeCalls.filter((call) => call.type === "merge");
	assert.equal(mergeChunks.length >= 2, true);
	assert.equal(mergeOnly.length, 1, "single-merge must make exactly one merge call");
	const mergePrompt = mergeOnly[0].prompt;
	assert.match(mergePrompt, /## Segmented merge task \(single merge call\)/);
	assert.equal(
		mergePrompt.includes("T8_CURRENT_CONSTRAINT"),
		true,
		"merge prompt should carry chunk notes with current constraint",
	);
	assert.equal(mergePrompt.includes("T8_KEY_NUMBER"), true);
	assert.equal(mergePrompt.includes("T8_REJECTED_PLAN_X"), true);
	assert.equal(
		mergePrompt.includes("T8_RAW_PADDING_DO_NOT_MERGE"),
		false,
		"merge prompt must not contain raw span padding",
	);
	assert.equal(mergePrompt.includes("X".repeat(500)), false);
	assert.equal(mergeRun.result.compaction.details.segmentation.outputMode, "single-merge");
	assert.equal(mergeRun.result.compaction.details.segmentation.mergeCalls, 1);
	assert.equal(mergeRun.result.compaction.details.segmentation.chunkCount, mergeChunks.length);
	assert.equal(mergeRun.result.compaction.details.segmentation.modelCalls, mergeChunks.length + 1);
	assert.equal(mergeRun.result.compaction.details.modelCalls, mergeChunks.length + 1);
	const mergeCp = assertT8Quality(
		mergeRun.result.compaction.summary,
		mergeRun.result.compaction.details,
		mergeRun.result.compaction.details.replacedSpan,
	);
	assert.equal(mergeCp.checkpointId, mergeRun.result.compaction.details.checkpointId);
	assert.equal(mergeCp.baseCheckpointId, mergeRun.result.compaction.details.baseCheckpointId);
	let expectedInput = 140;
	let expectedOutput = 60;
	for (let idx = 0; idx < mergeChunks.length; idx += 1) {
		expectedInput += 90 + idx * 20;
		expectedOutput += 25 + idx * 5;
	}
	assert.equal(mergeRun.result.compaction.usage.input, expectedInput);
	assert.equal(mergeRun.result.compaction.usage.output, expectedOutput);
	assert.equal(mergeRun.writeCalls.length, 0);
});

test("adapter segmented previous baseline: second compaction carries prior checkpoint baseline/supersedes and chunk 0 prompt metadata", async () => {
	const fx = fixture("adapter-seg-baseline-");
	const sm = pi.SessionManager.inMemory(fx.workspace);
	for (const message of richConversationMessages({ trailingUser: true })) sm.appendMessage(message);
	const append = (role, content, extra = {}) => sm.appendMessage({ role, content, ...extra });
	const makeEvent = () => {
		const branchEntries = sm.getBranch();
		const preparation = prepareCompaction(branchEntries, {
			enabled: true,
			reserveTokens: 100,
			keepRecentTokens: 1,
		});
		return { reason: "manual", branchEntries, preparation };
	};
	const runSegmented = async (extraOptions = {}) => {
		const event = makeEvent();
		const messages = [...event.preparation.messagesToSummarize, ...event.preparation.turnPrefixMessages];
		const { wrapper, writeCalls } = makeReadOnlyWrapper(sm);
		const ctx = {
			model: { id: "fake-model", provider: "fake", api: "fake", contextWindow: 50_000 },
			sessionManager: wrapper,
		};
		const chunkPrompts = [];
		const baseOptions = segmentedOptions(messages, "concat");
		const result = await adapter.handleWorkingCheckpointCompaction(event, ctx, {
			...baseOptions,
			model: ctx.model,
			estimateMessageTokens,
			estimator: textTokenEstimator,
			minimumNetGainTokens: 0,
			modelBudget: { ...baseOptions.modelBudget, finalBudgetTokens: 3000 },
			...extraOptions,
			complete: async (_model, context) => {
				const prompt = promptOfContext(context);
				assert.ok(isChunkPrompt(prompt), "baseline fixture must stay deterministic-concat");
				chunkPrompts.push(prompt);
				return {
					role: "assistant",
					content: [{ type: "text", text: buildChunkCheckpoint(prompt) }],
					stopReason: "stop",
					usage: usage(100, 10),
				};
			},
		});
		assert.equal(writeCalls.length, 0);
		return { result, event, chunkPrompts };
	};

	const first = await runSegmented({ checkpointId: "wc-seg-first" });
	assert.equal(first.result.cancel, undefined, JSON.stringify(first.result.diagnostics));
	const firstParsed = wc.parseWorkingCheckpoint(first.result.compaction.summary);
	assert.equal(firstParsed.ok, true, JSON.stringify(firstParsed.errors));
	assert.equal(firstParsed.value.checkpointId, "wc-seg-first");
	assert.equal(first.result.compaction.details.segmentation.outputMode, "deterministic-concat");

	// Pi remains the committer: append the first compaction entry to the branch.
	sm.appendCompaction(
		first.result.compaction.summary,
		first.result.compaction.firstKeptEntryId,
		first.result.compaction.tokensBefore,
		first.result.compaction.usage,
		first.result.compaction.details,
	);
	append("user", `SEGMENTED_FOLLOWUP_USER_REQUIREMENT keep followup constraint. ${"F".repeat(4200)}`, {
		timestamp: 20,
	});
	append("assistant", [{ type: "text", text: `SEGMENTED_FOLLOWUP_ASSISTANT ${"G".repeat(4200)}` }], {
		...MODEL_META,
		usage: usage(120, 10),
		stopReason: "stop",
		timestamp: 21,
	});
	append("user", "SEGMENTED_FOLLOWUP_TAIL keep tail", { timestamp: 22 });

	const second = await runSegmented();
	assert.equal(second.result.cancel, undefined, JSON.stringify(second.result.diagnostics));
	assert.equal(second.chunkPrompts.length >= 2, true, "second compaction should also be segmented");
	assert.match(second.chunkPrompts[0], /## Previous checkpoint baseline/);
	assert.ok(second.chunkPrompts[0].includes(first.result.compaction.summary.trim()));
	const secondParsed = wc.parseWorkingCheckpoint(second.result.compaction.summary);
	assert.equal(secondParsed.ok, true, JSON.stringify(secondParsed.errors));
	assert.notEqual(secondParsed.value.checkpointId, "wc-seg-first");
	assert.equal(secondParsed.value.baseCheckpointId, "wc-seg-first");
	assert.deepEqual(secondParsed.value.supersedes, ["wc-seg-first"]);
	assert.equal(second.result.compaction.details.baseCheckpointId, "wc-seg-first");
	assert.deepEqual(second.result.compaction.details.supersedes, ["wc-seg-first"]);
	assert.equal(second.result.compaction.details.previousSummaryStatus, "valid");
	const compactions = sm.getEntries().filter((entry) => entry.type === "compaction");
	assert.equal(compactions.length, 1, "adapter alone does not write the second compaction");
});

test("adapter rejects null/array/undefined host model before calling complete", async () => {
	const messages = simpleMessages();
	const fake = makeFakeSession(messages, { model: null });
	let completeCalls = 0;
	for (const model of [null, []]) {
		const result = await adapter.handleWorkingCheckpointCompaction(
			fake.event,
			{ ...fake.ctx, model },
			{
				enabled: true,
				handledReasons: ["manual"],
				timeoutMs: 1000,
				model,
				modelBudget: { inputLimitTokens: 50000 },
				complete: async () => {
					completeCalls += 1;
					throw new Error("complete must not be called for invalid host model");
				},
			},
		);
		assert.equal(result?.cancel, true, JSON.stringify(result));
		assert.ok(
			Array.isArray(result.diagnostics) && result.diagnostics.some((d) => d.code === "model-unavailable"),
			JSON.stringify(result),
		);
	}
	assert.equal(completeCalls, 0);
});
