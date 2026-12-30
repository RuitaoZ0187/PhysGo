// Synthetic tests for the migrated context-view probe core (failure/token/filter/view/silent-probe).
// Uses fake Pi APIs and in-memory events only; never touches files, network, home, or real sessions.

import assert from "node:assert/strict";
import { test } from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { type ProbeFailureCause, probeFailure } from "../src/context-view/probe/failure.ts";
import {
	type PersistedIdentities,
	PROBE_IDENTITIES_CUSTOM_TYPE,
	ProbeFilter,
	parsePersistedIdentities,
	registerProbeFilter,
} from "../src/context-view/probe/filter.ts";
import { type ProbeLimits, registerSilentProbe, SilentProbe } from "../src/context-view/probe/silent-probe.ts";
import { createProbeToken, readProbeToken, runWithProbeToken } from "../src/context-view/probe/token.ts";
import { createProbeView } from "../src/context-view/probe/view.ts";

const EXPECTED_REASONS: Record<ProbeFailureCause, string> = {
	compaction: "Silent probe unavailable: context compaction is in progress.",
	"pending-messages": "Silent probe unavailable: messages are waiting to be delivered.",
	"missing-model": "Silent probe unavailable: no model is selected.",
	"virtual-model": "Silent probe unavailable: a virtual model is selected.",
	"missing-auth": "Silent probe unavailable: anthropic has no configured authentication.",
	"idle-warming": "Silent probe unavailable: idle cache warming may still refresh the last request.",
	"context-limit": "Silent probe unavailable: context exceeds the auto-compaction threshold.",
	settings: "Silent probe unavailable: Pi settings could not be checked.",
	timeout: "Silent probe timed out.",
	"no-run": "Silent probe run did not start in time.",
	"foreign-run": "Another agent run started before the silent probe was recognized.",
	"nested-send":
		"Another extension sent a user message during the silent probe. Neither run was stopped, " +
		"so the empty probe prompt may reach the model.",
	shutdown: "Session ended before the silent probe completed.",
	startup: "startup exploded",
	"missing-snapshot": "Silent probe settled without a request snapshot.",
};

const FAST_LIMITS: ProbeLimits = { timeoutMs: 500, inputStageMs: 500, runStageMs: 500 };

type FakeHandler = (event: any, ctx: any) => any;

interface FakePi {
	readonly handlers: Map<string, FakeHandler[]>;
	readonly appended: { customType: string; data: unknown }[];
	on(event: string, handler: FakeHandler): () => void;
	appendEntry(customType: string, data?: unknown): void;
}

function createFakePi(): FakePi {
	const handlers = new Map<string, FakeHandler[]>();
	const appended: { customType: string; data: unknown }[] = [];
	return {
		handlers,
		appended,
		on(event, handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		appendEntry(customType, data) {
			appended.push({ customType, data });
		},
	};
}

function handlerOf(fake: FakePi, event: string): FakeHandler {
	const handler = fake.handlers.get(event)?.[0];
	assert.ok(handler, `missing handler for ${event}`);
	return handler;
}

function createFakeContext(options: { hasUI?: boolean; entries?: unknown[] } = {}) {
	const notifications: { message: string; type: string | undefined }[] = [];
	const state = { aborted: 0, workingVisible: 0 };
	const ctx = {
		hasUI: options.hasUI ?? true,
		ui: {
			notify(message: string, type?: string) {
				notifications.push({ message, type });
			},
			setWorkingVisible(visible: boolean) {
				state.workingVisible += visible ? 1 : 0;
			},
		},
		sessionManager: {
			getEntries: () => options.entries ?? [],
		},
		abort() {
			state.aborted += 1;
		},
	};
	return { ctx, notifications, state };
}

function userMessage(content: string | unknown[], timestamp: number): any {
	return { role: "user", content, timestamp };
}

function assistantMessage(timestamp: number, overrides: Record<string, unknown> = {}): any {
	return {
		role: "assistant",
		content: [{ type: "text", text: "response" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 },
		stopReason: "aborted",
		errorMessage: "This operation was aborted",
		timestamp,
		...overrides,
	};
}

function startClaimedRun(probe: SilentProbe) {
	const attempt = probe.start(FAST_LIMITS);
	const claimedInput = runWithProbeToken(attempt.token, () =>
		probe.claimInput({ source: "extension", streamingBehavior: undefined }, readProbeToken()),
	);
	assert.equal(claimedInput, true);
	const claim = runWithProbeToken(attempt.token, () => probe.beginRun("user", readProbeToken()));
	assert.equal(claim, "claimed");
	return attempt;
}

// ---------------------------------------------------------------------------
// failure
// ---------------------------------------------------------------------------

test("probeFailure covers every cause and interpolates detail", () => {
	for (const [cause, reason] of Object.entries(EXPECTED_REASONS) as [ProbeFailureCause, string][]) {
		const detail = cause === "missing-auth" ? "anthropic" : cause === "startup" ? "startup exploded" : undefined;
		const failure = probeFailure(cause, detail);
		assert.equal(failure.status, "failed");
		assert.equal(failure.cause, cause);
		assert.equal(failure.reason, reason);
	}

	assert.equal(
		probeFailure("missing-auth", "openai").reason,
		"Silent probe unavailable: openai has no configured authentication.",
	);
	assert.equal(probeFailure("startup", "boot failed").reason, "boot failed");
});

// ---------------------------------------------------------------------------
// token
// ---------------------------------------------------------------------------

test("probe token correlates nested runs and restores the outer token", () => {
	const first = createProbeToken();
	const second = createProbeToken();
	assert.notEqual(first, second);
	assert.equal(readProbeToken(), undefined);

	const result = runWithProbeToken(first, () => {
		assert.equal(readProbeToken(), first);
		const inner = runWithProbeToken(second, () => {
			assert.equal(readProbeToken(), second);
			return "inner";
		});
		assert.equal(inner, "inner");
		assert.equal(readProbeToken(), first);
		return "outer";
	});

	assert.equal(result, "outer");
	assert.equal(readProbeToken(), undefined);
});

// ---------------------------------------------------------------------------
// filter
// ---------------------------------------------------------------------------

test("ProbeFilter records, deduplicates, and returns defensive copies", () => {
	const filter = new ProbeFilter();
	const identity = { role: "user" as const, timestamp: 100 };

	assert.equal(filter.has(identity), false);
	assert.equal(filter.record(identity), true);
	assert.equal(filter.record(identity), false);
	assert.equal(filter.has(identity), true);
	assert.equal(filter.has({ role: "assistant", timestamp: 100 }), false);

	identity.timestamp = 999;
	assert.equal(filter.has({ role: "user", timestamp: 100 }), true);
	assert.equal(filter.has({ role: "user", timestamp: 999 }), false);

	filter.restoreIdentities([
		{ role: "assistant", timestamp: 200 },
		{ role: "user", timestamp: 100 },
	]);
	const copy = filter.syntheticMessages;
	assert.deepEqual(copy, [
		{ role: "user", timestamp: 100 },
		{ role: "assistant", timestamp: 200 },
	]);
	(copy[0] as unknown as { timestamp: number }).timestamp = 777;
	assert.equal(filter.syntheticMessages[0].timestamp, 100);
});

test("ProbeFilter matches only blank user messages and exact assistant identities", () => {
	const filter = new ProbeFilter();
	filter.record({ role: "user", timestamp: 1000 });
	filter.record({ role: "assistant", timestamp: 2000 });

	assert.equal(filter.matches(userMessage("", 1000)), true);
	assert.equal(filter.matches(userMessage([], 1000)), true);
	assert.equal(filter.matches(userMessage([{ type: "text", text: "" }], 1000)), true);
	assert.equal(filter.matches(userMessage([{ type: "text", text: "hi" }], 1000)), false);
	assert.equal(filter.matches(userMessage("real content", 1000)), false);
	assert.equal(filter.matches(userMessage("", 1001)), false);
	assert.equal(filter.matches(userMessage([{ type: "image", data: "x", mimeType: "image/png" }], 1000)), false);

	assert.equal(filter.matches(assistantMessage(2000)), true);
	assert.equal(filter.matches(assistantMessage(2001)), false);
	assert.equal(filter.matches(userMessage("", 2000)), false);
});

test("ProbeFilter.filterMessages returns the same array only when nothing matches", () => {
	const empty = new ProbeFilter();
	const messages = [userMessage("hello", 1), assistantMessage(2)] as any[];
	assert.equal(empty.filterMessages(messages), messages);

	const filter = new ProbeFilter();
	assert.equal(filter.filterMessages(messages), messages);

	filter.record({ role: "user", timestamp: 10 });
	const unmatched = [userMessage("hello", 1), assistantMessage(2)] as any[];
	assert.equal(filter.filterMessages(unmatched), unmatched);

	const probe = userMessage("", 10);
	const mixed = [userMessage("hello", 1), probe, assistantMessage(2)] as any[];
	const filtered = filter.filterMessages(mixed);
	assert.notEqual(filtered, mixed);
	assert.deepEqual(filtered, [mixed[0], mixed[2]]);
});

test("parsePersistedIdentities ignores malformed payloads and keeps valid identities", () => {
	assert.deepEqual(parsePersistedIdentities(undefined), []);
	assert.deepEqual(parsePersistedIdentities(null), []);
	assert.deepEqual(parsePersistedIdentities(42), []);
	assert.deepEqual(parsePersistedIdentities("bad"), []);
	assert.deepEqual(parsePersistedIdentities({}), []);
	assert.deepEqual(parsePersistedIdentities({ messages: "bad" }), []);
	assert.deepEqual(
		parsePersistedIdentities({
			messages: [
				null,
				1,
				{},
				{ role: "system", timestamp: 1 },
				{ role: "user", timestamp: "1" },
				{ role: "assistant", timestamp: Number.NaN },
				{ role: "assistant", timestamp: Number.POSITIVE_INFINITY },
			],
		}),
		[],
	);

	assert.deepEqual(
		parsePersistedIdentities({
			messages: [
				{ role: "user", timestamp: 11, content: "ignored" },
				{ role: "assistant", timestamp: 22 },
				{ role: "assistant", timestamp: "23" },
			],
		}),
		[
			{ role: "user", timestamp: 11 },
			{ role: "assistant", timestamp: 22 },
		],
	);
});

test("registerProbeFilter restores persisted identities and filters context_with_system", () => {
	const filter = new ProbeFilter();
	const fake = createFakePi();
	registerProbeFilter(fake as unknown as ExtensionAPI, filter);

	assert.deepEqual([...fake.handlers.keys()].sort(), ["context_with_system", "session_start"]);

	const entries = [
		{
			type: "custom",
			customType: PROBE_IDENTITIES_CUSTOM_TYPE,
			data: { messages: [{ role: "user", timestamp: 111 }] },
		},
		{
			type: "custom",
			customType: "other-extension",
			data: { messages: [{ role: "user", timestamp: 222 }] },
		},
		{
			type: "custom",
			customType: PROBE_IDENTITIES_CUSTOM_TYPE,
			data: {
				messages: [
					{ role: "assistant", timestamp: 333 },
					{ role: "bogus", timestamp: 444 },
				],
			},
		},
		{
			type: "custom",
			customType: PROBE_IDENTITIES_CUSTOM_TYPE,
			data: "corrupt",
		},
	];

	const sessionCtx = createFakeContext({ entries }).ctx;
	handlerOf(fake, "session_start")({ type: "session_start", reason: "resume" }, sessionCtx);

	assert.equal(filter.has({ role: "user", timestamp: 111 }), true);
	assert.equal(filter.has({ role: "assistant", timestamp: 333 }), true);
	assert.equal(filter.has({ role: "user", timestamp: 222 }), false);
	assert.equal(filter.has({ role: "user", timestamp: 444 }), false);

	const probe = userMessage("", 111);
	const genuine = userMessage("real", 111);
	const contextHandler = handlerOf(fake, "context_with_system");

	const unchanged = contextHandler(
		{ type: "context_with_system", messages: [genuine, assistantMessage(999)] },
		sessionCtx,
	);
	assert.equal(unchanged, undefined);

	const eventMessages = [genuine, probe, assistantMessage(999)];
	const result = contextHandler({ type: "context_with_system", messages: eventMessages }, sessionCtx);
	assert.deepEqual(result, { messages: [genuine, assistantMessage(999)] });
	assert.equal(result.messages === eventMessages, false);
});

// ---------------------------------------------------------------------------
// view
// ---------------------------------------------------------------------------

test("createProbeView forwards isCurrentRun dynamically and delegates filterMessages", () => {
	const filter = new ProbeFilter();
	filter.record({ role: "user", timestamp: 50 });
	let current = false;
	const fakeProbe = {
		get isCurrentRun() {
			return current;
		},
	};
	const view = createProbeView(filter, fakeProbe as unknown as SilentProbe);

	assert.equal(view.isCurrentRun, false);
	current = true;
	assert.equal(view.isCurrentRun, true);

	const probe = userMessage("", 50);
	const genuine = userMessage("kept", 51);
	const messages = [genuine, probe] as any[];
	const filtered = view.filterMessages(messages);
	assert.deepEqual(filtered, [genuine]);
	assert.notEqual(filtered, messages);

	const other = [genuine] as any[];
	assert.equal(view.filterMessages(other), other);
});

// ---------------------------------------------------------------------------
// SilentProbe
// ---------------------------------------------------------------------------

test("SilentProbe.start creates one attempt and repeat calls share completion", async () => {
	const filter = new ProbeFilter();
	const probe = new SilentProbe(filter);
	assert.equal(probe.isCurrentRun, false);

	const first = probe.start(FAST_LIMITS);
	assert.equal(first.started, true);
	assert.equal(typeof first.token, "string");
	assert.ok(first.token.length > 0);
	assert.equal(probe.isCurrentRun, false);

	const second = probe.start(FAST_LIMITS);
	assert.equal(second.started, false);
	assert.equal(second.token, first.token);
	assert.strictEqual(second.completion, first.completion);

	probe.fail("startup", "boot failed");
	const outcome = await second.completion;
	assert.deepEqual(outcome, { status: "failed", cause: "startup", reason: "boot failed" });
	assert.deepEqual(await first.completion, outcome);
});

test("SilentProbe claimInput rejects mismatched inputs and treats nested idle token sends as nested-send", async () => {
	const probe = new SilentProbe(new ProbeFilter());
	const attempt = probe.start(FAST_LIMITS);

	assert.equal(probe.claimInput({ source: "interactive", streamingBehavior: undefined }, attempt.token), false);
	assert.equal(probe.claimInput({ source: "extension", streamingBehavior: "steer" }, attempt.token), false);
	assert.equal(probe.claimInput({ source: "extension", streamingBehavior: undefined }, undefined), false);
	assert.equal(probe.claimInput({ source: "extension", streamingBehavior: undefined }, "wrong-token"), false);

	assert.equal(probe.claimInput({ source: "extension", streamingBehavior: undefined }, attempt.token), true);
	assert.equal(probe.claimInput({ source: "extension", streamingBehavior: undefined }, attempt.token), false);
	const outcome = await attempt.completion;
	assert.deepEqual(outcome, { status: "failed", cause: "nested-send", reason: EXPECTED_REASONS["nested-send"] });
	assert.equal(probe.isCurrentRun, false);
	assert.equal(probe.settle(), false);
});

test("SilentProbe.beginRun fails foreign runs while waiting and leaves ownership untouched", async () => {
	const probe = new SilentProbe(new ProbeFilter());
	const attempt = probe.start(FAST_LIMITS);
	assert.equal(probe.beginRun("user", undefined), "foreign");
	const outcome = await attempt.completion;
	assert.deepEqual(outcome, {
		status: "failed",
		cause: "foreign-run",
		reason: EXPECTED_REASONS["foreign-run"],
	});

	const customToken = createProbeToken();
	const customProbe = new SilentProbe(new ProbeFilter());
	const customAttempt = customProbe.start(FAST_LIMITS);
	assert.equal(customProbe.beginRun("custom", customToken), "foreign");
	const customOutcome = await customAttempt.completion;
	assert.equal(customOutcome.status, "failed");
	assert.equal((customOutcome as { cause: string }).cause, "foreign-run");
});

test("SilentProbe.beginRun claims the own run, reports one wrong claim, then treats later runs as foreign", async () => {
	const probe = new SilentProbe(new ProbeFilter());
	const attempt = startClaimedRun(probe);
	assert.equal(probe.isCurrentRun, true);

	assert.equal(
		runWithProbeToken(attempt.token, () => probe.beginRun("user", readProbeToken())),
		"wrong-claim",
	);
	assert.equal(
		runWithProbeToken(attempt.token, () => probe.beginRun("user", readProbeToken())),
		"foreign",
	);
	assert.equal(
		runWithProbeToken(attempt.token, () => probe.beginRun("custom", readProbeToken())),
		"foreign",
	);
	assert.equal(probe.beginRun("user", "wrong-token"), "foreign");
	assert.equal(probe.isCurrentRun, true);

	assert.equal(probe.settle(), true);
	assert.equal(probe.isCurrentRun, false);
	assert.deepEqual(await attempt.completion, { status: "settled" });
	assert.equal(probe.settle(), false);
});

test("SilentProbe stage and overall timeouts clear timers and keep ownership", async () => {
	const timeoutProbe = new SilentProbe(new ProbeFilter());
	const timeoutAttempt = timeoutProbe.start({ timeoutMs: 10, inputStageMs: 5_000, runStageMs: 5_000 });
	assert.deepEqual(await timeoutAttempt.completion, {
		status: "failed",
		cause: "timeout",
		reason: EXPECTED_REASONS.timeout,
	});

	// Ownership outlives the failed attempt: a delayed probe run is still claimed.
	assert.equal(
		runWithProbeToken(timeoutAttempt.token, () =>
			timeoutProbe.claimInput({ source: "extension", streamingBehavior: undefined }, readProbeToken()),
		),
		true,
	);
	assert.equal(
		runWithProbeToken(timeoutAttempt.token, () => timeoutProbe.beginRun("user", readProbeToken())),
		"claimed",
	);
	assert.equal(timeoutProbe.isCurrentRun, true);
	assert.equal(timeoutProbe.settle(), true);

	const noRunProbe = new SilentProbe(new ProbeFilter());
	const noRunAttempt = noRunProbe.start({ timeoutMs: 5_000, inputStageMs: 10, runStageMs: 5_000 });
	assert.deepEqual(await noRunAttempt.completion, {
		status: "failed",
		cause: "no-run",
		reason: EXPECTED_REASONS["no-run"],
	});
});

test("SilentProbe records, sanitizes, omits, and persists probe message identities", () => {
	const filter = new ProbeFilter();
	const probe = new SilentProbe(filter);
	// Not owned: every operation is a no-op.
	probe.recordMessage(userMessage("ignored", 1));
	assert.equal(probe.sanitizeMessage(userMessage("", 1)), undefined);
	assert.deepEqual(probe.createContextEdits([]), []);
	const writesBeforeClaim: PersistedIdentities[] = [];
	probe.persistIdentities((data) => writesBeforeClaim.push(data));
	assert.deepEqual(writesBeforeClaim, []);

	startClaimedRun(probe);
	const prompt = userMessage([{ type: "text", text: "injected" }], 1000);
	probe.recordMessage(prompt);
	// Only the first user message is the prompt.
	probe.recordMessage(userMessage("late user", 1500));
	// Non-user/assistant roles are ignored.
	probe.recordMessage({ role: "toolResult", timestamp: 1600, content: [] } as any);
	const abort = assistantMessage(2000);
	probe.recordMessage(abort);
	// Duplicate identity is not re-queued for persistence.
	probe.recordMessage(assistantMessage(2000));

	const edits = probe.createContextEdits([
		{
			sourceEntry: { type: "message", id: "entry-user", message: { role: "user", content: [], timestamp: 1000 } },
			messages: [prompt],
		},
		{
			sourceEntry: { type: "message", id: "entry-assistant", message: { role: "assistant", timestamp: 2000 } },
			messages: [abort],
		},
		{
			sourceEntry: {
				type: "message",
				id: "entry-unmatched",
				message: { role: "user", content: "hi", timestamp: 1000 },
			},
			messages: [userMessage("hi", 1000)],
		},
		{
			sourceEntry: { type: "custom", id: "entry-custom" },
			messages: [userMessage("", 1000)],
		},
		{
			sourceEntry: { type: "message", id: "entry-empty", message: { role: "user", content: [], timestamp: 1000 } },
			messages: [],
		},
	] as any);
	assert.deepEqual(edits, [
		{ type: "context_edit", targetId: "entry-user", replacement: null },
		{ type: "context_edit", targetId: "entry-assistant", replacement: null },
	]);

	const sanitizedUser = probe.sanitizeMessage(prompt);
	assert.deepEqual(sanitizedUser, { ...prompt, content: [] });
	assert.equal(probe.sanitizeMessage(prompt), undefined);

	const sanitizedAbort = probe.sanitizeMessage(abort);
	assert.deepEqual(sanitizedAbort, {
		...abort,
		content: [],
		stopReason: "stop",
		errorMessage: undefined,
	});
	assert.equal(probe.sanitizeMessage(assistantMessage(2000, { errorMessage: "different" })), undefined);
	assert.equal(probe.sanitizeMessage(assistantMessage(2000, { stopReason: "stop" })), undefined);
	assert.equal(probe.sanitizeMessage(assistantMessage(2999)), undefined);
	assert.equal(probe.sanitizeMessage({ role: "toolResult", timestamp: 2000 } as any), undefined);
	assert.equal(probe.sanitizeMessage(userMessage("", 1000)), undefined);

	const writes: PersistedIdentities[] = [];
	probe.persistIdentities((data) => writes.push(data));
	assert.deepEqual(writes, [
		{
			messages: [
				{ role: "user", timestamp: 1000 },
				{ role: "assistant", timestamp: 2000 },
			],
		},
	]);
	probe.persistIdentities((data) => writes.push(data));
	assert.equal(writes.length, 1);
	assert.equal(probe.settle(), true);
});

test("SilentProbe blanks Bun abort and ignores zero-length or unconsumed prompts", () => {
	const filter = new ProbeFilter();
	const probe = new SilentProbe(filter);
	const attempt = startClaimedRun(probe);

	// No user message recorded yet: user sanitize is a no-op.
	assert.equal(probe.sanitizeMessage(userMessage("", 300)), undefined);

	// Zero-length content consumes the prompt without a replacement.
	probe.recordMessage(userMessage("", 400));
	assert.equal(probe.sanitizeMessage(userMessage("", 400)), undefined);
	assert.equal(probe.sanitizeMessage(userMessage([{ type: "text", text: "x" }], 400)), undefined);

	const bunAbort = assistantMessage(500, { errorMessage: "The operation was aborted." });
	probe.recordMessage(bunAbort);
	assert.deepEqual(probe.sanitizeMessage(bunAbort), {
		...bunAbort,
		content: [],
		stopReason: "stop",
		errorMessage: undefined,
	});

	probe.fail("shutdown");
	return attempt.completion.then((outcome) => {
		assert.deepEqual(outcome, { status: "failed", cause: "shutdown", reason: EXPECTED_REASONS.shutdown });
	});
});

test("SilentProbe fail is ignored without an attempt and after resolution", async () => {
	const probe = new SilentProbe(new ProbeFilter());
	probe.fail("shutdown");
	const attempt = probe.start(FAST_LIMITS);
	probe.fail("shutdown");
	assert.deepEqual(await attempt.completion, {
		status: "failed",
		cause: "shutdown",
		reason: EXPECTED_REASONS.shutdown,
	});
	probe.fail("startup", "later");
	assert.deepEqual(await attempt.completion, {
		status: "failed",
		cause: "shutdown",
		reason: EXPECTED_REASONS.shutdown,
	});
});

// ---------------------------------------------------------------------------
// registerSilentProbe
// ---------------------------------------------------------------------------

test("registerSilentProbe registers lifecycle handlers and drives the probe", async () => {
	const fake = createFakePi();
	const filter = new ProbeFilter();
	const probe = new SilentProbe(filter);
	registerSilentProbe(fake as unknown as ExtensionAPI, probe);

	assert.deepEqual([...fake.handlers.keys()].sort(), [
		"agent_settled",
		"before_agent_start",
		"input",
		"message_end",
		"message_start",
		"session_shutdown",
		"turn_end",
		"turn_start",
	]);

	const { ctx, notifications, state } = createFakeContext({ hasUI: true });

	// Handlers are inert before a probe starts.
	assert.equal(handlerOf(fake, "input")({ type: "input", source: "extension", text: "hello" }, ctx), undefined);
	assert.equal(handlerOf(fake, "turn_start")({ type: "turn_start" }, ctx), undefined);
	assert.equal(state.aborted, 0);
	assert.equal(handlerOf(fake, "agent_settled")({ type: "agent_settled", aborted: false }, ctx), undefined);
	assert.equal(state.workingVisible, 0);
	assert.equal(fake.appended.length, 0);
	assert.equal(
		handlerOf(fake, "turn_end")({ type: "turn_end", entries: [], context: { contextEntries: [] } }, ctx),
		undefined,
	);

	const attempt = probe.start(FAST_LIMITS);

	// Input with the probe token is claimed and transformed to empty text.
	const inputResult = runWithProbeToken(attempt.token, () =>
		handlerOf(fake, "input")({ type: "input", source: "extension", text: "injected" }, ctx),
	);
	assert.deepEqual(inputResult, { action: "transform", text: "" });

	// First user run with the token is claimed; a second is a wrong claim with a warning.
	runWithProbeToken(attempt.token, () =>
		handlerOf(fake, "before_agent_start")({ type: "before_agent_start", messageType: "user" }, ctx),
	);
	assert.equal(notifications.length, 0);
	runWithProbeToken(attempt.token, () =>
		handlerOf(fake, "before_agent_start")({ type: "before_agent_start", messageType: "user" }, ctx),
	);
	assert.deepEqual(notifications, [
		{
			message:
				"Silent probe may have stopped another extension's message instead of its own. " +
				"Its empty prompt may reach the model.",
			type: "warning",
		},
	]);

	// turn_start aborts the owned run.
	handlerOf(fake, "turn_start")({ type: "turn_start" }, ctx);
	assert.equal(state.aborted, 1);

	// message_start records, message_end sanitizes the probe prompt and abort.
	const prompt = userMessage([{ type: "text", text: "injected" }], 700);
	handlerOf(fake, "message_start")({ type: "message_start", message: prompt }, ctx);
	const abort = assistantMessage(800);
	handlerOf(fake, "message_start")({ type: "message_start", message: abort }, ctx);
	const sanitizedPrompt = handlerOf(fake, "message_end")({ type: "message_end", message: prompt }, ctx);
	assert.deepEqual(sanitizedPrompt, { message: { ...prompt, content: [] } });
	const sanitizedAbort = handlerOf(fake, "message_end")({ type: "message_end", message: abort }, ctx);
	assert.deepEqual(sanitizedAbort, {
		message: { ...abort, content: [], stopReason: "stop", errorMessage: undefined },
	});
	assert.equal(
		handlerOf(fake, "message_end")({ type: "message_end", message: userMessage("real", 900) }, ctx),
		undefined,
	);

	// turn_end omits matching projected entries and leaves unmatched ones alone.
	const turnEndNoMatch = handlerOf(fake, "turn_end")(
		{
			type: "turn_end",
			entries: [],
			context: {
				contextEntries: [
					{
						sourceEntry: {
							type: "message",
							id: "other",
							message: { role: "user", content: "hi", timestamp: 700 },
						},
						messages: [userMessage("hi", 700)],
					},
				],
			},
		},
		ctx,
	);
	assert.equal(turnEndNoMatch, undefined);

	const existingEntry = { type: "custom", customType: "existing" };
	const turnEndMatch = handlerOf(fake, "turn_end")(
		{
			type: "turn_end",
			entries: [existingEntry],
			context: {
				contextEntries: [
					{
						sourceEntry: { type: "message", id: "probe-entry", message: { role: "assistant", timestamp: 800 } },
						messages: [abort],
					},
				],
			},
		},
		ctx,
	);
	assert.deepEqual(turnEndMatch, {
		entries: [existingEntry, { type: "context_edit", targetId: "probe-entry", replacement: null }],
	});

	// agent_settled restores the working indicator, settles, and persists identities once.
	handlerOf(fake, "agent_settled")({ type: "agent_settled", aborted: false }, ctx);
	assert.equal(state.workingVisible, 1);
	assert.equal(probe.isCurrentRun, false);
	assert.deepEqual(await attempt.completion, { status: "settled" });
	assert.equal(fake.appended.length, 1);
	assert.equal(fake.appended[0].customType, PROBE_IDENTITIES_CUSTOM_TYPE);
	assert.deepEqual(fake.appended[0].data, {
		messages: [
			{ role: "user", timestamp: 700 },
			{ role: "assistant", timestamp: 800 },
		],
	});

	handlerOf(fake, "agent_settled")({ type: "agent_settled", aborted: false }, ctx);
	assert.equal(state.workingVisible, 1);
	assert.equal(fake.appended.length, 1);
});

test("registerSilentProbe input handler claims an empty prompt and returns undefined", async () => {
	const fake = createFakePi();
	const probe = new SilentProbe(new ProbeFilter());
	registerSilentProbe(fake as unknown as ExtensionAPI, probe);
	const { ctx } = createFakeContext();

	const attempt = probe.start(FAST_LIMITS);
	const result = runWithProbeToken(attempt.token, () =>
		handlerOf(fake, "input")({ type: "input", source: "extension", text: "" }, ctx),
	);
	assert.equal(result, undefined);
	runWithProbeToken(attempt.token, () =>
		handlerOf(fake, "before_agent_start")({ type: "before_agent_start", messageType: "user" }, ctx),
	);
	assert.equal(probe.isCurrentRun, true);
	probe.settle();
	assert.deepEqual(await attempt.completion, { status: "settled" });
});

test("registerSilentProbe before_agent_start reports foreign runs and agent_settled respects hasUI", async () => {
	const fake = createFakePi();
	const probe = new SilentProbe(new ProbeFilter());
	registerSilentProbe(fake as unknown as ExtensionAPI, probe);

	const foreignCtx = createFakeContext({ hasUI: false });
	const foreignAttempt = probe.start(FAST_LIMITS);
	handlerOf(fake, "before_agent_start")({ type: "before_agent_start", messageType: "user" }, foreignCtx.ctx);
	assert.deepEqual(await foreignAttempt.completion, {
		status: "failed",
		cause: "foreign-run",
		reason: EXPECTED_REASONS["foreign-run"],
	});

	const secondFake = createFakePi();
	const secondProbe = new SilentProbe(new ProbeFilter());
	registerSilentProbe(secondFake as unknown as ExtensionAPI, secondProbe);
	const noUi = createFakeContext({ hasUI: false });
	const secondAttempt = startClaimedProbeWithHandlers(secondFake, secondProbe);
	handlerOf(secondFake, "agent_settled")({ type: "agent_settled", aborted: false }, noUi.ctx);
	assert.equal(noUi.state.workingVisible, 0);
	assert.equal(secondProbe.isCurrentRun, false);
	assert.deepEqual(await secondAttempt.completion, { status: "settled" });
	assert.equal(secondFake.appended.length, 0);
});

test("registerSilentProbe session_shutdown persists identities and fails the pending attempt", async () => {
	const fake = createFakePi();
	const probe = new SilentProbe(new ProbeFilter());
	registerSilentProbe(fake as unknown as ExtensionAPI, probe);
	const { ctx } = createFakeContext();

	// Shutdown without an attempt still persists pending identities without error.
	handlerOf(fake, "session_shutdown")({ type: "session_shutdown", reason: "reload" }, ctx);
	assert.equal(fake.appended.length, 0);

	const attempt = probe.start(FAST_LIMITS);
	runWithProbeToken(attempt.token, () =>
		handlerOf(fake, "input")({ type: "input", source: "extension", text: "x" }, ctx),
	);
	runWithProbeToken(attempt.token, () =>
		handlerOf(fake, "before_agent_start")({ type: "before_agent_start", messageType: "user" }, ctx),
	);
	handlerOf(fake, "message_start")({ type: "message_start", message: userMessage("", 1234) }, ctx);

	handlerOf(fake, "session_shutdown")({ type: "session_shutdown", reason: "quit" }, ctx);
	assert.equal(fake.appended.length, 1);
	assert.equal(fake.appended[0].customType, PROBE_IDENTITIES_CUSTOM_TYPE);
	assert.deepEqual(fake.appended[0].data, { messages: [{ role: "user", timestamp: 1234 }] });
	assert.deepEqual(await attempt.completion, {
		status: "failed",
		cause: "shutdown",
		reason: EXPECTED_REASONS.shutdown,
	});

	// A second shutdown writes nothing new and leaves the resolved outcome intact.
	handlerOf(fake, "session_shutdown")({ type: "session_shutdown", reason: "quit" }, ctx);
	assert.equal(fake.appended.length, 1);
	assert.deepEqual(await attempt.completion, {
		status: "failed",
		cause: "shutdown",
		reason: EXPECTED_REASONS.shutdown,
	});
});

function startClaimedProbeWithHandlers(fake: FakePi, probe: SilentProbe) {
	const { ctx } = createFakeContext();
	const attempt = probe.start(FAST_LIMITS);
	runWithProbeToken(attempt.token, () =>
		handlerOf(fake, "input")({ type: "input", source: "extension", text: "x" }, ctx),
	);
	runWithProbeToken(attempt.token, () =>
		handlerOf(fake, "before_agent_start")({ type: "before_agent_start", messageType: "user" }, ctx),
	);
	return attempt;
}
