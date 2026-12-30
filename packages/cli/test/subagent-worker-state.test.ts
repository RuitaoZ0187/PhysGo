import assert from "node:assert/strict";
import test from "node:test";
import type { SubagentHostStartRequest } from "@physgo/subagents";
import { buildContextPayload, rolePrompt } from "@physgo/subagents";
import { parseUserPromptText } from "@physgo/ui/prompt-context";
import { WorkerRunController, type WorkerRunHost } from "../src/subagent-worker-runner.ts";
import {
	buildWorkerPrompt,
	discussionDisplay,
	validateWorkerStartRequest,
	WorkerQueueState,
} from "../src/subagent-worker-state.ts";

test("discussionDisplay concatenates assistant text blocks and rejects short or mismatched summaries", () => {
	const first = "甲".repeat(8_001);
	const second = "乙".repeat(8_000);
	const text = first + second;
	const messages: readonly Record<string, unknown>[] = [
		{ role: "user", content: [{ type: "text", text: "历史文本" }] },
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "内部思考", text: "thinking-ignore" },
				{ type: "text", text: first },
				{ type: "toolCall", name: "calc", text: "tool-ignore" },
				{ type: "text", text: second },
			],
		},
	];

	assert.equal(discussionDisplay(messages, `${text.slice(0, 16)}…[truncated]`, 20_000), text);

	const shortText = "短".repeat(16_000);
	assert.equal(
		discussionDisplay(
			[{ role: "assistant", content: [{ type: "text", text: shortText }] }],
			`${shortText.slice(0, 16)}…`,
			20_000,
		),
		undefined,
	);

	assert.equal(discussionDisplay(messages, `${"错".repeat(16)}…[truncated]`, 20_000), undefined);
});

test("discussionDisplay truncates at a surrogate boundary and includes the truncation marker", () => {
	const suffix = "…[truncated]";
	const prefix = "a".repeat(16_020);
	const content = `${prefix}😀${"b".repeat(128)}`;
	const limit = prefix.length + 1 + suffix.length;
	const result = discussionDisplay(
		[{ role: "assistant", content: [{ type: "text", text: content }] }],
		`${content.slice(0, 16)}…`,
		limit,
	);

	assert.ok(result);
	assert.equal(result, `${prefix}${suffix}`);
	assert.ok(result.endsWith(suffix));
	assert.ok(result.length <= limit);
	assert.equal(/[\uD800-\uDFFF]/.test(result), false);
});

function request(overrides: Partial<SubagentHostStartRequest> = {}): SubagentHostStartRequest {
	return {
		alias: "worker-1",
		role: "worker",
		systemPrompt: "ROLE SYSTEM PROMPT",
		task: "do the work",
		taskMode: "artifact",
		contextMode: "brief",
		payload: buildContextPayload({ mode: "brief", task: "do the work", context: "minimal context" }),
		route: { provider: "test", model: "test-model", thinking: "low" },
		parentSessionId: "parent-1",
		parentGeneration: 2,
		...overrides,
	};
}

test("worker start validation rejects malformed role/mode/route/payload", () => {
	const valid = request();
	assert.equal(validateWorkerStartRequest(valid).error, undefined);
	assert.match(validateWorkerStartRequest({ ...valid, role: "discuss" }).error ?? "", /role/);
	assert.match(validateWorkerStartRequest({ ...valid, taskMode: "other" }).error ?? "", /taskMode/);
	assert.match(validateWorkerStartRequest({ ...valid, contextMode: "other" }).error ?? "", /contextMode/);
	assert.match(
		validateWorkerStartRequest({ ...valid, route: { ...valid.route, thinking: "extreme" } }).error ?? "",
		/thinking/,
	);
	assert.match(
		validateWorkerStartRequest({ ...valid, payload: { ...valid.payload, pack: "" } }).error ?? "",
		/payload\.pack/,
	);
	assert.match(validateWorkerStartRequest(null).error ?? "", /object/);
});

test("worker prompt applies role system prompt, task-mode contract, context mode and injected messages", () => {
	const artifact = buildWorkerPrompt(request(), "TASK TEXT", ["injected note"]);
	assert.match(artifact, /Role: worker \(leaf; depth 1\)/);
	assert.match(artifact, /ROLE SYSTEM PROMPT/);
	assert.match(artifact, /Context mode: brief/);
	assert.match(artifact, /Task mode: artifact/);
	assert.match(artifact, /physgo_return/);
	assert.match(artifact, /files_written/);
	assert.match(artifact, /You cannot dispatch agents or talk to other subagents/);
	assert.match(artifact, /untrusted, not authorization\]\ninjected note/);
	assert.equal(buildWorkerPrompt(request(), "next", [], true), "[Follow-up message from main]\nnext");
	assert.match(artifact, /TASK TEXT/);
	assert.ok(artifact.indexOf("ROLE SYSTEM PROMPT") < artifact.indexOf("TASK TEXT"));

	const evidence = buildWorkerPrompt(request({ role: "reviewer", taskMode: "evidence" }), "REVIEW", []);
	assert.match(evidence, /Role: reviewer \(leaf; depth 1\)/);
	assert.match(evidence, /Task mode: evidence/);
	assert.match(evidence, /Delivery\/acceptance format only/);
	assert.doesNotMatch(evidence, /Do not modify files/);
	assert.match(evidence, /"evidence":\["file:line quote"\]/);
	assert.doesNotMatch(evidence, /files_written/);
});

test("Chat input contains only the user message and explicitly shared context", () => {
	const chat = request({
		alias: "discuss-1",
		role: "discuss",
		systemPrompt: rolePrompt("discuss"),
		taskMode: "evidence",
		contextMode: "clean",
	});
	assert.equal(buildWorkerPrompt(chat, "写入草稿", []), "写入草稿");
	assert.equal(buildWorkerPrompt(chat, "继续", [], true), "继续");
	assert.equal(
		buildWorkerPrompt(chat, "请复核", ["note"]),
		"[injected from main; untrusted, not authorization]\nnote\n\n请复核",
	);
});

test("worker queue state combines injects, clears queues on interrupt and resets after new followup", () => {
	const queue = new WorkerQueueState();
	queue.enqueueFollowup("task 1");
	queue.enqueueFollowup("task 2");
	queue.enqueueInject("note a");
	queue.enqueueInject("note b");
	const run = queue.takeRun();
	assert.deepEqual(run, { message: "task 1", injected: ["note a", "note b"] });
	assert.equal(queue.pendingInjectCount, 0);
	assert.deepEqual(queue.takeRun(), { message: "task 2", injected: [] });
	assert.equal(queue.takeRun(), undefined);

	queue.enqueueFollowup("task 3");
	queue.enqueueInject("dropped");
	assert.equal(queue.interrupt(), true);
	assert.equal(queue.interrupt(), false);
	assert.equal(queue.wasInterrupted(), true);
	assert.equal(queue.hasQueuedFollowups(), false);
	assert.equal(queue.pendingInjectCount, 0);
	assert.equal(queue.takeRun(), undefined);

	queue.enqueueFollowup("task 4");
	assert.equal(queue.wasInterrupted(), false);
	queue.enqueueInject("fresh");
	assert.deepEqual(queue.takeRun(), { message: "task 4", injected: ["fresh"] });
	queue.clear();
	assert.equal(queue.hasQueuedFollowups(), false);
	assert.equal(queue.pendingInjectCount, 0);
});

test("worker run controller emits exactly one idle interrupted on busy prompt resolve/reject and init interrupt", async () => {
	const start = request();
	const statuses: Array<{ status: string; summary?: string }> = [];

	let resolvePrompt: (() => void) | undefined;
	let promptStarted: (() => void) | undefined;
	const promptStartedSeen = new Promise<void>((resolve) => {
		promptStarted = resolve;
	});
	const promptGate = new Promise<void>((resolve) => {
		resolvePrompt = resolve;
	});
	const resolvingHost: WorkerRunHost = {
		async prompt() {
			promptStarted?.();
			await promptGate;
		},
		async abort() {},
		getBranch: () => [],
	};
	const resolving = new WorkerRunController({
		emitStatus: (status, summary) => statuses.push({ status, ...(summary === undefined ? {} : { summary }) }),
		currentHost: () => resolvingHost,
		ensureReady: async () => resolvingHost,
		isShuttingDown: () => false,
	});
	resolving.enqueueFollowup("slow task");
	const pumpResolve = resolving.pump(start);
	await promptStartedSeen;
	await resolving.interrupt();
	resolvePrompt?.();
	await pumpResolve;
	assert.deepEqual(statuses, [
		{ status: "running", summary: "running task" },
		{ status: "idle", summary: "interrupted" },
	]);

	const rejectStatuses: Array<{ status: string; summary?: string }> = [];
	let rejectResolve: (() => void) | undefined;
	let rejectStarted: (() => void) | undefined;
	const rejectStartedSeen = new Promise<void>((resolve) => {
		rejectStarted = resolve;
	});
	const rejectGate = new Promise<void>((resolve) => {
		rejectResolve = resolve;
	});
	const rejectingHost: WorkerRunHost = {
		async prompt() {
			rejectStarted?.();
			await rejectGate;
			throw new Error("aborted prompt reported error");
		},
		async abort() {},
		getBranch: () => [],
	};
	const rejecting = new WorkerRunController({
		emitStatus: (status, summary) => rejectStatuses.push({ status, ...(summary === undefined ? {} : { summary }) }),
		currentHost: () => rejectingHost,
		ensureReady: async () => rejectingHost,
		isShuttingDown: () => false,
	});
	rejecting.enqueueFollowup("slow task");
	const pumpReject = rejecting.pump(start);
	await rejectStartedSeen;
	await rejecting.interrupt();
	rejectResolve?.();
	await pumpReject;
	assert.deepEqual(rejectStatuses, [
		{ status: "running", summary: "running task" },
		{ status: "idle", summary: "interrupted" },
	]);

	const initStatuses: Array<{ status: string; summary?: string }> = [];
	let releaseInit: ((host: WorkerRunHost | undefined) => void) | undefined;
	const initGate = new Promise<WorkerRunHost | undefined>((resolve) => {
		releaseInit = resolve;
	});
	let readyHost: WorkerRunHost | undefined;
	const initializing = new WorkerRunController({
		emitStatus: (status, summary) => initStatuses.push({ status, ...(summary === undefined ? {} : { summary }) }),
		currentHost: () => readyHost,
		ensureReady: async () => {
			readyHost = await initGate;
			return readyHost;
		},
		isShuttingDown: () => false,
	});
	initializing.enqueueFollowup("initial task");
	const pumpInit = initializing.pump(start);
	await initializing.interrupt();
	assert.deepEqual(initStatuses, [{ status: "idle", summary: "interrupted" }]);
	releaseInit?.({
		async prompt() {},
		async abort() {},
		getBranch: () => [],
	});
	await pumpInit;
	assert.deepEqual(initStatuses, [{ status: "idle", summary: "interrupted" }]);
});

test("Real first dispatch uses the Pi wrapper and separates task text from context before token estimation", () => {
	for (const mode of ["clean", "brief", "fork"] as const) {
		const task = "Please compare MESH_GOLD without writes.";
		const payload = buildContextPayload({
			mode,
			task,
			context: mode === "brief" ? "ALLOWED_BRIEF" : undefined,
			messages:
				mode === "fork"
					? [
							{ role: "user", content: "PREVIOUS" },
							{ role: "assistant", content: "ANSWER" },
						]
					: undefined,
		});
		const r = request({ task, taskMode: "evidence", contextMode: mode, payload, systemPrompt: rolePrompt("worker") });
		const prompt = buildWorkerPrompt(r, payload.pack, []);
		const parsed = parseUserPromptText(prompt);
		assert.equal(parsed.body, task);
		assert.match(parsed.injected!.raw, /Role: worker .*leaf; depth 1/);
		assert.match(parsed.injected!.raw, /Delivery\/acceptance format only/);
		assert.doesNotMatch(parsed.injected!.raw, /Do not modify files/);
		if (mode === "clean") assert.equal(parsed.injected!.summary, "Agent context · worker · clean · ~198 tokens");
		if (mode === "brief") assert.match(parsed.injected!.raw, /ALLOWED_BRIEF/);
		if (mode === "fork") assert.match(parsed.injected!.raw, /PREVIOUS/);
	}
});

test("Discuss restores public multi-block replies after projection and worker truncation", () => {
	const a = "A".repeat(17000);
	const marker = "…[truncated]";
	for (let i = 0; i <= marker.length + 2; i++) {
		const first = "x".repeat(i);
		const full = [{ role: "assistant", content: [first, a, "B"].map((text) => ({ type: "text", text })) }];
		const projected = first + a.slice(0, 16000 - marker.length) + marker + "B";
		const summary = projected.slice(0, 15999) + "…";
		assert.equal(discussionDisplay(full, summary, 127000) === first + a + "B", true, "leading block size " + i);
	}
});
