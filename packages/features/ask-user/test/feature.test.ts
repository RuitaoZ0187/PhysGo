import assert from "node:assert/strict";
import test from "node:test";
import type {
	FeatureContext,
	QuestionPort,
	QuestionRequest,
	QuestionResponse,
	SessionBranchEntry,
	ToolRegistration,
} from "@physgo/contracts";
import { createAskUserFeature } from "../src/feature.ts";
import {
	ASK_USER_RECORD_CUSTOM_TYPE,
	effectiveAskUserRecordStatus,
	reconstructAskUserRecords,
	summarizeAskUserRecords,
} from "../src/records.ts";

function toolContext(toolCallId = "call-ask") {
	return {
		toolCallId,
		sessionId: "session-1",
		cwd: "/tmp/ask-user-feature",
		sandbox: { mode: "workspace-write" as const, workspace: "/tmp/ask-user-feature", writableRoots: [] },
	};
}

interface SetupOptions {
	timeoutMs?: number;
	source?: string;
	sessionId?: string;
	appendCustomEntry?: (customType: string, data?: unknown) => string;
}

function setup(
	port: QuestionPort,
	featureOptions: { timeoutMs?: number; source?: string } = {},
	sessionOptions: SetupOptions = {},
) {
	const tools: ToolRegistration[] = [];
	const appended: Array<{ customType: string; data: any; id: string }> = [];
	const branch: SessionBranchEntry[] = [];
	const sessionId = sessionOptions.sessionId ?? "session-1";
	const context = {
		session: {
			id: sessionId,
			generation: 1,
			cwd: "/tmp/ask-user-feature",
			getBranch: () => branch,
			appendCustomEntry:
				sessionOptions.appendCustomEntry ??
				((customType: string, data?: unknown) => {
					const id = `entry-${branch.length + 1}`;
					appended.push({ customType, data, id });
					branch.push({ id, parentId: branch.at(-1)?.id ?? null, type: "custom", customType, data });
					return id;
				}),
			subscribe: () => () => {},
			prompt: async () => {},
			abort: async () => {},
		},
		events: { subscribe: () => () => {} },
		tools: {
			register(tool: ToolRegistration) {
				tools.push(tool);
				return () => {};
			},
			list: () => tools,
		},
		commands: { register: () => () => {}, list: () => [] },
		decisions: {
			request: async (request: { requestId: string }) => ({ requestId: request.requestId, action: "cancel" }),
		},
		questions: port,
	} as unknown as FeatureContext;
	const feature = createAskUserFeature(featureOptions);
	feature.register(context);
	return { feature, tool: tools[0]!, tools, appended, branch, sessionId };
}

const TWO_QUESTIONS = {
	questions: [
		{ id: "q1", question: "Pick one", options: [{ label: "A" }, { label: "B" }] },
		{ id: "q2", question: "Pick many", options: [{ label: "X" }, { label: "Y" }], multi_select: true },
	],
};

test("ask-user rejects duplicate/missing/unknown ids and malformed selected options", async () => {
	const cases: unknown[] = [
		[
			{ id: "q1", selected: ["A"] },
			{ id: "q1", selected: ["B"] },
		],
		[{ id: "q1", selected: ["A"] }],
		[
			{ id: "q1", selected: ["A"] },
			{ id: "q2", selected: ["Z"] },
		],
		[
			{ id: "q1", selected: ["A", "B"] },
			{ id: "q2", selected: [] },
		],
		[
			{ id: "q1", selected: ["A", "A"] },
			{ id: "q2", selected: [] },
		],
		[
			{ id: "q1", selected: ["A"], custom: "override" },
			{ id: "q2", selected: [] },
		],
		[
			{ id: "q1", selected: ["A"] },
			{ id: "unknown", selected: [] },
		],
	];
	for (const [index, answers] of cases.entries()) {
		const { tool } = setup({
			async ask(request): Promise<QuestionResponse> {
				return { requestId: request.requestId, status: "answered", answers: answers as never };
			},
		});
		const result = await tool.execute(toolContext(`dup-${index}`), TWO_QUESTIONS);
		assert.equal(result.isError, true, `case ${index} must fail closed`);
		assert.match(result.content[0]?.text ?? "", /ASK_INVALID_RESPONSE/);
	}

	const { tool } = setup({
		async ask(request): Promise<QuestionResponse> {
			return {
				requestId: request.requestId,
				status: "answered",
				answers: [
					{ id: "q2", selected: ["Y", "X"] },
					{ id: "q1", selected: ["B"], note: "note" },
				],
			};
		},
	});
	const ok = await tool.execute(toolContext("ok"), TWO_QUESTIONS);
	assert.notEqual(ok.isError, true);
	assert.deepEqual(JSON.parse(ok.content[0]?.text ?? ""), {
		answers: [
			{ id: "q1", selected: ["B"], note: "note" },
			{ id: "q2", selected: ["Y", "X"] },
		],
	});
});

test("ask-user checks requestId, no-ui, cancelled and malformed port responses", async () => {
	const mismatch = setup({
		async ask(): Promise<QuestionResponse> {
			return { requestId: "wrong", status: "answered", answers: [{ id: "q1", selected: ["A"] }] };
		},
	});
	const mismatchResult = await mismatch.tool.execute(toolContext("mismatch"), {
		questions: [{ id: "q1", question: "Q", options: [{ label: "A" }] }],
	});
	assert.equal(mismatchResult.isError, true);
	assert.match(mismatchResult.content[0]?.text ?? "", /ASK_ERROR/);

	const unavailable = createAskUserFeature();
	const noTools: ToolRegistration[] = [];
	unavailable.register({
		tools: {
			register(tool: ToolRegistration) {
				noTools.push(tool);
				return () => {};
			},
			list: () => noTools,
		},
	} as unknown as FeatureContext);
	const noUiResult = await noTools[0]!.execute(toolContext("no-ui"), {
		questions: [{ id: "q1", question: "Pick a simulation branch", header: "Method" }],
	});
	assert.equal(noUiResult.isError, true);
	assert.match(noUiResult.content[0]?.text ?? "", /ASK_UNAVAILABLE/);
	assert.match(noUiResult.content[0]?.text ?? "", /Blocked at question "q1" \(Method\): Pick a simulation branch/);
	assert.equal((noUiResult.details as { reason?: string }).reason, "no-ui");

	const unavailablePort = setup({
		async ask(request): Promise<QuestionResponse> {
			return { requestId: request.requestId, status: "unavailable" };
		},
	});
	const unavailableResult = await unavailablePort.tool.execute(toolContext("unavailable"), {
		questions: [{ id: "q1", question: "Pick a simulation branch", header: "Method" }],
	});
	assert.equal(unavailableResult.isError, true);
	assert.match(unavailableResult.content[0]?.text ?? "", /ASK_UNAVAILABLE/);
	assert.match(
		unavailableResult.content[0]?.text ?? "",
		/Blocked at question "q1" \(Method\): Pick a simulation branch/,
	);
	assert.equal((unavailableResult.details as { reason?: string }).reason, "no-ui");

	const cancelled = setup({
		async ask(request): Promise<QuestionResponse> {
			return { requestId: request.requestId, status: "cancelled", reason: "user pressed escape", answers: [] };
		},
	});
	const cancelledResult = await cancelled.tool.execute(toolContext("cancel"), {
		questions: [{ id: "q1", question: "Q" }],
	});
	assert.equal(cancelledResult.isError, true);
	assert.match(cancelledResult.content[0]?.text ?? "", /ASK_CANCELLED/);
	const cancelledDetails = cancelledResult.details as { reason?: string; cancelled?: boolean };
	assert.equal(cancelledDetails.reason, "cancel");
	assert.equal(cancelledDetails.cancelled, true);
});

test("ask-user has no default timeout and manualWait ports never time out", async () => {
	let seenRequest: QuestionRequest | undefined;
	let resolveAsk: ((response: QuestionResponse) => void) | undefined;
	const noDefault = setup({
		ask(request): Promise<QuestionResponse> {
			seenRequest = request;
			return new Promise((resolve) => {
				resolveAsk = resolve;
			});
		},
	});
	const pending = Promise.resolve(
		noDefault.tool.execute(toolContext("no-timeout"), {
			questions: [{ id: "q1", question: "Wait without countdown", options: [{ label: "A" }] }],
		}),
	);
	await new Promise((resolve) => setTimeout(resolve, 30));
	assert.equal(seenRequest?.timeoutMs, undefined);
	assert.equal(seenRequest?.source, "main");
	const stillWaiting = await Promise.race([
		pending.then(() => "settled"),
		new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 10)),
	]);
	assert.equal(stillWaiting, "waiting");
	assert.equal((noDefault.appended[0]?.data as { status?: string }).status, "pending");
	resolveAsk?.({ requestId: seenRequest!.requestId, status: "answered", answers: [{ id: "q1", selected: ["A"] }] });
	const answered = await pending;
	assert.notEqual(answered.isError, true);
	assert.equal((noDefault.appended.at(-1)?.data as { status?: string }).status, "answered");

	let manualRequest: QuestionRequest | undefined;
	let resolveManual: ((response: QuestionResponse) => void) | undefined;
	let manualSignal: AbortSignal | undefined;
	const manual = setup(
		{
			manualWait: true,
			ask(request, options): Promise<QuestionResponse> {
				manualRequest = request;
				manualSignal = options?.signal;
				return new Promise((resolve) => {
					resolveManual = resolve;
				});
			},
		},
		{ timeoutMs: 20, source: "  worker-alpha  " },
	);
	const manualPending = Promise.resolve(
		manual.tool.execute(toolContext("manual"), {
			questions: [{ id: "q1", question: "Manual wait", options: [{ label: "A" }] }],
		}),
	);
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(manualRequest?.timeoutMs, undefined);
	assert.equal(manualRequest?.source, "worker-alpha");
	assert.equal(manualSignal?.aborted, false);
	const manualStillWaiting = await Promise.race([
		manualPending.then(() => "settled"),
		new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 10)),
	]);
	assert.equal(manualStillWaiting, "waiting");
	resolveManual?.({
		requestId: manualRequest!.requestId,
		status: "answered",
		answers: [{ id: "q1", selected: ["A"] }],
	});
	const manualAnswered = await manualPending;
	assert.notEqual(manualAnswered.isError, true);
});

test("ask-user explicit timeout aborts the port signal and parent abort fails closed", async () => {
	let portSignal: AbortSignal | undefined;
	let seenRequest: QuestionRequest | undefined;
	const timeout = setup(
		{
			ask(request, options): Promise<QuestionResponse> {
				seenRequest = request;
				portSignal = options?.signal;
				return new Promise(() => {});
			},
		},
		{ timeoutMs: 20, source: "worker-timeout" },
	);
	const timedOut = await timeout.tool.execute(toolContext("timeout"), {
		questions: [{ id: "q1", question: "Q" }],
	});
	assert.equal(timedOut.isError, true);
	assert.match(timedOut.content[0]?.text ?? "", /ASK_TIMEOUT/);
	assert.equal(portSignal?.aborted, true);
	assert.equal(seenRequest?.timeoutMs, 20);
	assert.equal(seenRequest?.source, "worker-timeout");

	let abortSignal: AbortSignal | undefined;
	let resolveAsk: ((response: QuestionResponse) => void) | undefined;
	const controller = new AbortController();
	const aborted = setup({
		ask(_request, options): Promise<QuestionResponse> {
			abortSignal = options?.signal;
			return new Promise((resolve) => {
				resolveAsk = resolve;
			});
		},
	});
	const pending = aborted.tool.execute(
		{ ...toolContext("abort"), signal: controller.signal },
		{ questions: [{ id: "q1", question: "Q" }] },
	);
	await new Promise((resolve) => setTimeout(resolve, 5));
	controller.abort();
	const result = await pending;
	assert.equal(result.isError, true);
	assert.match(result.content[0]?.text ?? "", /ASK_ABORTED/);
	assert.equal(abortSignal?.aborted, true);
	resolveAsk?.({ requestId: "ask:abort", status: "cancelled" });
});

test("ask-user deferred returns ASK_DEFERRED without cancellation and records terminal state", async () => {
	const { tool, appended, branch } = setup(
		{
			async ask(request): Promise<QuestionResponse> {
				// Pending record must already be appended before the port is called.
				assert.equal(appended.length, 1);
				assert.equal((appended[0]?.data as { status?: string }).status, "pending");
				assert.equal((appended[0]?.data as { sessionId?: string }).sessionId, "session-1");
				return { requestId: request.requestId, status: "deferred", reason: "user will answer later" };
			},
		},
		{ source: "worker-defer" },
	);
	const result = await tool.execute(toolContext("defer"), {
		questions: [{ id: "q1", question: "Blocked work", header: "Header", options: [{ label: "A" }] }],
	});
	assert.equal(result.isError, true);
	assert.match(result.content[0]?.text ?? "", /ASK_DEFERRED/);
	assert.match(result.content[0]?.text ?? "", /No answer was submitted/);
	const details = result.details as {
		reason?: string;
		cancelled?: boolean;
		deferred?: boolean;
		answers?: unknown[];
	};
	assert.equal(details.reason, "deferred");
	assert.equal(details.cancelled, false);
	assert.equal(details.deferred, true);
	assert.deepEqual(details.answers, []);

	const records = reconstructAskUserRecords(branch);
	assert.equal(records.length, 1);
	const record = records[0]!;
	assert.equal(record.sessionId, "session-1");
	assert.equal(record.status, "deferred");
	assert.equal(record.reason, "deferred");
	assert.equal(record.source, "worker-defer");
	assert.equal(record.requestId, "ask:defer");
	assert.equal(record.toolCallId, "defer");
	assert.equal(record.recordId, "defer:ask:defer");
	assert.equal(record.questions[0]?.id, "q1");
	assert.equal(typeof record.createdAt, "string");
	assert.equal(typeof record.updatedAt, "string");
	const pendingEntry = appended[0]!.data as { recordId?: string };
	const terminalEntry = appended.at(-1)!.data as { recordId?: string; status?: string };
	assert.equal(pendingEntry.recordId, terminalEntry.recordId);
	assert.equal(terminalEntry.status, "deferred");
});

test("ask-user maps session/dispose/expired/revoked cancellations and records revoked summary", async () => {
	for (const rawReason of ["session", "dispose", "expired", "revoked"]) {
		const { tool, branch } = setup({
			async ask(request): Promise<QuestionResponse> {
				return { requestId: request.requestId, status: "cancelled", reason: rawReason };
			},
		});
		const result = await tool.execute(toolContext(`cancel-${rawReason}`), {
			questions: [{ id: "q1", question: "Q" }],
		});
		assert.equal(result.isError, true);
		assert.match(result.content[0]?.text ?? "", /ASK_CANCELLED/);
		const details = result.details as { reason?: string; cancelled?: boolean };
		assert.equal(details.reason, "session", `cancellation reason ${rawReason} maps to session`);
		assert.equal(details.cancelled, true);
		const records = reconstructAskUserRecords(branch);
		assert.equal(records.length, 1);
		assert.equal(records[0]?.status, "cancelled");
		assert.equal(records[0]?.reason, rawReason === "dispose" || rawReason === "expired" ? "session" : rawReason);
		assert.equal(effectiveAskUserRecordStatus(records[0]!), "revoked");
		assert.equal(summarizeAskUserRecords(branch).revoked.length, 1);
	}
});

test("ask-user record append failures never block asking and support reconstruction merge/damage handling", async () => {
	const failing = setup(
		{
			async ask(request): Promise<QuestionResponse> {
				return { requestId: request.requestId, status: "answered", answers: [{ id: "q1", selected: ["A"] }] };
			},
		},
		{},
		{
			appendCustomEntry() {
				throw new Error("storage unavailable");
			},
		},
	);
	const result = await failing.tool.execute(toolContext("append-fail"), {
		questions: [{ id: "q1", question: "Q", options: [{ label: "A" }] }],
	});
	assert.notEqual(result.isError, true);
	assert.deepEqual(JSON.parse(result.content[0]?.text ?? ""), {
		answers: [{ id: "q1", selected: ["A"] }],
	});

	const base = {
		recordId: "r1",
		sessionId: "session-1",
		requestId: "ask:call-1",
		toolCallId: "call-1",
		source: "main",
		questions: [{ id: "q1", question: "Q", options: [{ label: "A" }], multiSelect: false }],
		createdAt: "2026-01-01T00:00:00.000Z",
	};
	const draft = {
		index: 0,
		drafts: [{ selected: ["A"], notes: {}, custom: "", focusIndex: 0 }],
		phase: "choose",
		editorDraft: "",
	};
	const branch: SessionBranchEntry[] = [
		{
			id: "e1",
			parentId: null,
			type: "custom",
			customType: ASK_USER_RECORD_CUSTOM_TYPE,
			data: { ...base, status: "pending", updatedAt: "2026-01-01T00:00:00.000Z" },
		},
		{ id: "e2", parentId: "e1", type: "custom", customType: "other", data: { ...base, status: "bogus" } },
		{ id: "e3", parentId: "e2", type: "message", message: { role: "assistant" } },
		{
			id: "e4",
			parentId: "e3",
			type: "custom",
			customType: ASK_USER_RECORD_CUSTOM_TYPE,
			data: { recordId: "r1", draft, updatedAt: "2026-01-01T00:01:00.000Z" },
		},
		{
			id: "e5",
			parentId: "e4",
			type: "custom",
			customType: ASK_USER_RECORD_CUSTOM_TYPE,
			data: { ...base, status: "deferred", reason: "deferred", updatedAt: "2026-01-01T00:02:00.000Z" },
		},
		{
			id: "e6",
			parentId: "e5",
			type: "custom",
			customType: ASK_USER_RECORD_CUSTOM_TYPE,
			data: { ...base, recordId: "bad", status: "not-a-status", updatedAt: "2026-01-01T00:03:00.000Z" },
		},
		{
			id: "e7",
			parentId: "e6",
			type: "custom",
			customType: ASK_USER_RECORD_CUSTOM_TYPE,
			data: {
				...base,
				recordId: "r2",
				sessionId: "session-2",
				requestId: "ask:call-2",
				toolCallId: "call-2",
				status: "cancelled",
				reason: "revoked",
				updatedAt: "2026-01-01T00:04:00.000Z",
			},
		},
	];
	const records = reconstructAskUserRecords(branch);
	assert.equal(records.length, 2);
	const r1 = records.find((record) => record.recordId === "r1")!;
	assert.equal(r1.status, "deferred");
	assert.equal(r1.reason, "deferred");
	assert.deepEqual(r1.draft, draft);
	assert.equal(r1.createdAt, base.createdAt);
	assert.equal(r1.updatedAt, "2026-01-01T00:02:00.000Z");
	const r2 = records.find((record) => record.recordId === "r2")!;
	assert.equal(r2.sessionId, "session-2");
	assert.equal(effectiveAskUserRecordStatus(r2), "revoked");
	const summary = summarizeAskUserRecords(branch);
	assert.equal(summary.deferred.length, 1);
	assert.equal(summary.revoked.length, 1);
	assert.equal(summary.counts.pending, 0);
	assert.equal(summary.counts.deferred, 1);
	assert.equal(summary.counts.revoked, 1);

	// Legacy records without sessionId are retained; lead-side filtering can drop them.
	const legacy = reconstructAskUserRecords([
		{
			id: "legacy",
			parentId: null,
			type: "custom",
			customType: ASK_USER_RECORD_CUSTOM_TYPE,
			data: {
				...base,
				sessionId: undefined,
				status: "answered",
				answers: [{ id: "q1", selected: ["A"] }],
				updatedAt: base.createdAt,
			},
		},
	]);
	assert.equal(legacy.length, 1);
	assert.equal(legacy[0]?.sessionId, undefined);
	// Malformed / missing required fields are ignored.
	assert.deepEqual(
		reconstructAskUserRecords([
			{ id: "x", parentId: null, type: "custom", customType: ASK_USER_RECORD_CUSTOM_TYPE, data: { recordId: "r" } },
			{ id: "y", parentId: null, type: "custom", customType: ASK_USER_RECORD_CUSTOM_TYPE, data: null },
		]),
		[],
	);
	assert.deepEqual(reconstructAskUserRecords(null), []);
});

test("ask-user rejects invalid timeoutMs/source options and defaults source", () => {
	assert.doesNotThrow(() => createAskUserFeature());
	assert.doesNotThrow(() => createAskUserFeature({ timeoutMs: 1, source: "x".repeat(120) }));
	for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "20" as unknown as number]) {
		assert.throws(() => createAskUserFeature({ timeoutMs }), /invalid ask-user timeoutMs/);
	}
	for (const source of ["", "   ", "x".repeat(121), 5 as unknown as string]) {
		assert.throws(() => createAskUserFeature({ source }), /invalid ask-user source/);
	}
});
