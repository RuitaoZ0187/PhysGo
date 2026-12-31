import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fauxProvider, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { DecisionPort, NotificationPort, QuestionPort, ToolApprovalPort } from "@physgo/contracts";
import type { SubagentHostEvent, SubagentHostStartRequest } from "@physgo/subagents";
import { buildContextPayload } from "@physgo/subagents";
import { readTodos } from "@physgo/todo";
import { createRuntimeHost } from "../src/host.ts";
import { createNativeTuiController } from "../src/native-tui.ts";
import { organizeHistory } from "../src/save-work-workers.ts";
import { createSubagentProcessHost, type SubagentProcessHostOptions } from "../src/subagent-host.ts";
import { workerBackgroundAgentDir } from "../src/subagent-worker.ts";
import { FakeTerminal, makeHarnessFixture, optionalFeatures } from "./fixtures/workflow-terminal.ts";

const BRIDGE_WORKER_SOURCE = String.raw`
function emit(payload) {
  try {
    process.stdout.write(JSON.stringify(payload) + "\n");
  } catch {}
}
let nextId = 0;
const pending = new Map();
function requestHost(kind, payload) {
  const id = ++nextId;
  emit({ type: "host_request", id, kind, payload });
  return new Promise((resolve) => pending.set(id, resolve));
}
function statusIdle(summary) {
  emit({ type: "status", status: "idle", terminal: "completed", summary });
}
function questionPayload(requestId, question) {
  return {
    request: {
      requestId,
      questions: question ?? [
        {
          id: "q1",
          question: "Pick one",
          header: "Choice",
          options: [
            { label: "Alpha", description: "first" },
            { label: "Beta" },
          ],
          multiSelect: false,
        },
      ],
    },
  };
}
async function runMode(task) {
  if (task.includes("MODE_QUESTION")) {
    const response = await requestHost("question", questionPayload("q-req-1"));
    statusIdle("CHILD_RESULT:" + JSON.stringify({ kind: "question", response }));
    return;
  }
  if (task.includes("MODE_APPROVAL")) {
    const response = await requestHost("approval", {
      request: {
        requestId: "a-req-1",
        toolCallId: "call-1",
        toolName: task.includes("SCOPED") ? "workflow_apply" : "write",
        title: task.includes("SCOPED") ? "Workflow" : "Write file",
        ...(task.includes("SCOPED") ? {targets:[{path:process.cwd(),operationPath:process.cwd(),kind:"directory",operation:"workflow_apply:connector:overleaf:pull"}]} : {}),
        body: task.includes("LONG") ? "body text".repeat(1000) : "body text",
        timeoutMs: 1234,
      },
    });
    statusIdle("CHILD_RESULT:" + JSON.stringify({ kind: "approval", response }));
    return;
  }
  if (task.includes("MODE_DECISION")) {
    const response = await requestHost("decision", {
      request: task.includes("PUSH")
        ? {requestId: "d-req-2", kind: "workflow_apply", title: "Workflow connector", body: "full preview", reviewSummary:"推送稿件", sessionChoice:true}
        : { requestId: "d-req-1", kind: "confirm", title: "Proceed?", body: "dialog body" },
      timeout: 500,
    });
    statusIdle("CHILD_RESULT:" + JSON.stringify({ kind: "decision", response }));
    return;
  }
  if (task.includes("MODE_HOST_CANCEL")) {
    const id = ++nextId;
    emit({ type: "host_request", id, kind: "question", payload: questionPayload("q-req-cancel") });
    setTimeout(() => {
      emit({ type: "host_cancel", id });
    }, 25);
    setTimeout(() => {
      statusIdle("HOST_CANCEL_SENT");
    }, 150);
    return;
  }
  if (task.includes("MODE_PARENT_ABORT")) {
    await requestHost("question", questionPayload("q-req-abort"));
    return;
  }
  if (task.includes("MODE_MALFORMED")) {
    process.stdout.write("not-json\n");
    return;
  }
  if (task.includes("MODE_UNKNOWN_KIND")) {
    emit({ type: "host_request", id: 1, kind: "bogus", payload: {} });
    return;
  }
  if (task.includes("MODE_BAD_SHAPE")) {
    emit({ type: "host_request", id: 1, kind: "question" });
    return;
  }
  if (task.includes("MODE_DUPLICATE_ID")) {
    const first = requestHost("question", questionPayload("q-req-dup"));
    emit({ type: "host_request", id: 1, kind: "question", payload: questionPayload("q-req-dup") });
    await first;
    return;
  }
  if (task.includes("MODE_OVERSIZED")) {
    process.stdout.write("x".repeat(4096) + "\n");
    return;
  }
  statusIdle("CHILD_READY");
}
function handleLine(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (!message || typeof message !== "object") return;
  if (message.type === "start") {
    emit({ type: "ready" });
    emit({ type: "status", status: "running", summary: "starting" });
    const task = typeof message.request?.task === "string" ? message.request.task : "";
    void runMode(task);
    return;
  }
  if (message.type === "host_response") {
    const resolve = pending.get(message.id);
    if (resolve) {
      pending.delete(message.id);
      resolve(message.ok === true ? message.response : { error: message.error });
    }
    return;
  }
  if (message.type === "shutdown") {
    process.exit(0);
  }
}
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf("\n");
  while (index !== -1) {
    const line = buffer.slice(0, index).replace(/\r$/, "");
    buffer = buffer.slice(index + 1);
    if (line.length > 0) handleLine(line);
    index = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => process.exit(0));
`;

type StatusEvent = Extract<SubagentHostEvent, { type: "status" }>;
function statusEvents(events: readonly SubagentHostEvent[]): StatusEvent[] {
	return events.filter((event): event is StatusEvent => event.type === "status");
}

interface BridgeFixture {
	readonly root: string;
	readonly workspace: string;
	readonly agent: string;
	readonly home: string;
	readonly tmp: string;
	readonly worker: string;
}

function makeBridgeFixture(t: TestContext): BridgeFixture {
	const root = mkdtempSync(join(tmpdir(), "physgo-a12-bridge-"));
	const workspace = join(root, "workspace");
	const agent = join(root, "agent");
	const home = join(root, "home");
	const tmp = join(root, "tmp");
	for (const dir of [workspace, agent, home, tmp]) mkdirSync(dir, { recursive: true });
	const worker = join(root, "bridge-worker.mjs");
	writeFileSync(worker, BRIDGE_WORKER_SOURCE, "utf8");
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return { root, workspace, agent, home, tmp, worker };
}

function makeHostOptions(
	fx: BridgeFixture,
	extra: Partial<SubagentProcessHostOptions> = {},
): SubagentProcessHostOptions {
	return {
		agentDir: fx.agent,
		workspace: fx.workspace,
		homeDir: fx.home,
		tmpDir: fx.tmp,
		env: { HOME: fx.home, TMPDIR: fx.tmp, PATH: "/usr/bin:/bin" },
		workerEntry: fx.worker,
		readyTimeoutMs: 3000,
		stopTimeoutMs: 500,
		...extra,
	};
}

function startRequest(alias: string, task: string): SubagentHostStartRequest {
	return {
		alias,
		role: "worker",
		systemPrompt: "test role",
		task,
		taskMode: "artifact",
		contextMode: "clean",
		payload: buildContextPayload({ mode: "clean", task }),
		route: { provider: "test", model: "test-model", thinking: "off" },
		parentSessionId: "parent-session",
		parentGeneration: 1,
	};
}

async function waitFor<T>(predicate: () => T | undefined | false, timeoutMs = 4000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = predicate();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("timed out waiting for condition");
}

function parseSummary(summary: string | undefined): Record<string, unknown> {
	assert.ok(summary, "expected status summary");
	if (summary.startsWith("CHILD_RESULT:")) {
		return JSON.parse(summary.slice("CHILD_RESULT:".length)) as Record<string, unknown>;
	}
	return { raw: summary };
}

function inspectionWorkerSource(inspectPath: string): string {
	const piAiUrl = import.meta.resolve("@earendil-works/pi-ai");
	const piCodingUrl = import.meta.resolve("@earendil-works/pi-coding-agent");
	const workerUrl = import.meta.resolve("../src/subagent-worker.ts");
	return `
import { writeFileSync } from "node:fs";
import { InMemoryCredentialStore, InMemoryModelsStore, fauxAssistantMessage, fauxProvider } from ${JSON.stringify(piAiUrl)};
import { ModelRuntime } from ${JSON.stringify(piCodingUrl)};
import { createWorkerRuntime, runSubagentWorker } from ${JSON.stringify(workerUrl)};
const runtime = await ModelRuntime.create({
  credentials: new InMemoryCredentialStore(),
  modelsStore: new InMemoryModelsStore(),
  modelsPath: null,
  allowModelNetwork: false,
});
const faux = fauxProvider({ models: [{ id: "test", contextWindow: 128000, maxTokens: 4096 }] });
const inspectPrompt = (ctx) => {
  const content = ctx.messages.filter(m => m.role === "user").at(-1).content;
  writeFileSync(${JSON.stringify(inspectPath + ".prompt")}, JSON.stringify(content));
  if (JSON.stringify(content).includes("ORGANIZE_PROBE")) return fauxAssistantMessage(JSON.stringify({
    physgo_return:{status:"completed",task_mode:"evidence",verdict:"pass",summary:"Unit check",evidence:["branch:u1 "+"measured ".repeat(2250)+"END_OF_REPORT"],discrepancies:[]}
  }));
  return fauxAssistantMessage("INSPECT_OK");
};
faux.setResponses([inspectPrompt, inspectPrompt]);
runtime.registerNativeProvider(faux.provider);
let captured = false;
runSubagentWorker({
  createRuntime: async (req, _, permissions) => {
    const host = await createWorkerRuntime(req, runtime, permissions);
    if (!captured) {
      captured = true;
      writeFileSync(${JSON.stringify(inspectPath)}, JSON.stringify({
        blind:req.blind?{prompt:host.runtime.systemPrompt,read:await host.runtime.executeTool("read",{path:"prior.txt"}).then(r=>r.content,()=>[]),calc:await host.runtime.executeTool("bash",{command:"cd blind-check && test ! -f ../prior.txt && gcc original.c -o solve && ./solve > evidence && cat evidence"})}:undefined,
        listed: req.task==="P1" && host.runtime.activeToolNames.includes("session_search") ? (await host.runtime.executeTool("session_search",{op:"list",sessionId:"prior"})).content[0].text : undefined,
        denied: req.task==="P1" ? await host.runtime.executeTool("subagent",{role:"worker",task:"nested"}).then(r=>!!r.isError,()=>true):undefined,
        history: host.runtime.activeToolNames.includes("session_search") ? (await host.runtime.executeTool("session_search",{op:"search",query:"MAIN_HISTORY_PROBE"})).content[0].text : undefined,
        goal: req.task==="P1" && host.runtime.activeToolNames.includes("goal") ? await host.runtime.executeTool("goal",{action:"read"}) : undefined,
        state: req.task==="P1" && host.runtime.activeToolNames.includes("workflow_read") ? await host.runtime.executeTool("workflow_read",{op:"state"}) : undefined,
        skills: host.runtime.skills.map((skill) => skill.name),
        tools: host.runtime.activeToolNames,
        suggestsHistory: host.runtime.systemPrompt.includes("session_search"),
        isChat: host.runtime.systemPrompt.includes("You are Chat"),
        mcp: Boolean(host.mcp),
        workflow: req.workerRuntime?.workflow ?? null,
        tmpdir: process.env.TMPDIR ?? null,
      }));
    }
    return host;
  },
});
`;
}

test("A12 long fork carries the complete filtered pack and only the attached image to the worker model", async (t) => {
	const fx = makeBridgeFixture(t);
	const inspect = join(fx.root, "worker.json");
	writeFileSync(fx.worker, inspectionWorkerSource(inspect));
	const host = createSubagentProcessHost(makeHostOptions(fx, { readyTimeoutMs: 6000 }));
	t.after(() => host.shutdown?.());
	const image = {
		type: "image" as const,
		mimeType: "image/png",
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	};
	const task = "Check the attached plot";
	const payload = buildContextPayload({
		mode: "fork",
		task,
		messages: [
			{
				role: "user",
				content: [
					{ type: "text", text: "previous plot" },
					{ type: "image", data: "PRIVATE_PARENT_IMAGE" },
				],
			},
			{ role: "assistant", content: "物理🙂".repeat(35000) + "END_OF_HISTORY", stopReason: "stop" },
		],
	});
	assert.ok(Buffer.byteLength(payload.pack) > 256 * 1024);
	let idle = 0;
	host.onEvent?.((event) => {
		if (event.type === "status" && event.status === "idle") idle++;
	});
	const handle = await host.spawn({
		...startRequest("inspect", task),
		contextMode: "fork",
		payload,
		images: [image],
		route: { provider: "faux", model: "test", thinking: "off" },
	});
	await waitFor(() => idle === 1, 8000);
	const blocks = JSON.parse(readFileSync(inspect + ".prompt", "utf8")) as Array<{ type: string; text?: string }>;
	assert.ok(blocks.some((b) => b.type === "text" && b.text?.endsWith(payload.pack)));
	assert.deepEqual(
		blocks.filter((b) => b.type === "image"),
		[image],
	);
	await handle.send(payload.pack, "followup");
	await waitFor(() => idle === 2, 8000);
	const next = readFileSync(inspect + ".prompt", "utf8");
	assert.ok(next.includes("END_OF_HISTORY") && !next.includes(image.data));
	await assert.rejects(handle.send("x".repeat(8 * 1024 * 1024 + 1), "followup"), /fork.*8 MiB/i);
});

test("Chat grants share /permissions with Main but never the authorization", async (t) => {
	const fx = makeHarnessFixture(t);
	const worker = makeBridgeFixture(t);
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		hostOverrides: {
			...optionalFeatures,
			includeSubagents: true,
			subagentHost: createSubagentProcessHost(
				makeHostOptions(worker, {
					workspace: fx.cwd,
					chatApprovalPort: (owner) => controller.runtime.chatApprovalPort(owner),
				}),
			),
		},
	});
	t.after(() => controller.stop());
	await controller.start();
	await controller.submit("/chat new clean");
	const first = controller.submit("/chat send MODE_APPROVAL_SCOPED");
	await terminal.expect("Allow for this session");
	terminal.key("\x1b[B");
	terminal.key("\x1b[B");
	terminal.key("\r");
	await first;
	const runtime = controller.runtime;
	await waitFor(() => runtime.listSessionGrants().length === 1);
	const grant = runtime.listSessionGrants()[0]!;
	assert.match(grant.targets[0]!.operation!, /^chat:discuss-1:\d+:workflow_apply:connector:overleaf:pull$/);
	await controller.submit("/chat send /permissions");
	await terminal.expect("Chat #1 · workflow_apply");
	const owner = {
		parentSessionId: runtime.session.id,
		parentGeneration: runtime.session.generation,
		alias: "discuss-1",
		chatCreatedAt: Number(grant.targets[0]!.operation!.split(":")[2]),
	};
	const ask = {
		requestId: "reuse",
		toolCallId: "test",
		toolName: "workflow_apply",
		title: "Confirm Chat scope",
		targets: [{ ...grant.targets[0]!, operation: "workflow_apply:connector:overleaf:pull" }],
	};
	assert.equal((await runtime.chatApprovalPort(owner).requestApproval(ask)).scope, "once");
	const other = runtime
		.chatApprovalPort({ ...owner, alias: "discuss-2" })
		.requestApproval({ ...ask, requestId: "other" });
	await terminal.expect("Confirm Chat scope");
	terminal.key("\x1b");
	assert.notEqual((await other).status, "approved");
	await controller.submit("/permissions revoke 1");
	await terminal.expect("Revoked session grant");
	assert.equal(runtime.listSessionGrants().length, 0);
	const again = runtime
		.chatApprovalPort(owner)
		.requestApproval({ ...ask, requestId: "revoked", title: "Check revoked target" });
	await terminal.expect("Check revoked target");
	terminal.key("\x1b");
	assert.notEqual((await again).status, "approved");
});

test("A12 subagent host bridge forwards question/approval/decision with timeout, source and response round-trip", async (t) => {
	const fx = makeBridgeFixture(t);
	const questionRequests: Array<{
		request: Parameters<QuestionPort["ask"]>[0];
		signal?: AbortSignal;
	}> = [];
	const approvalRequests: Array<{
		request: Parameters<ToolApprovalPort["requestApproval"]>[0];
		signal?: AbortSignal;
	}> = [];
	const decisionRequests: Array<{
		request: Parameters<DecisionPort["request"]>[0];
		options?: { timeout?: number; signal?: AbortSignal };
	}> = [];
	const questionPort: QuestionPort = {
		manualWait: true,
		async ask(request, options) {
			questionRequests.push({ request, ...(options?.signal ? { signal: options.signal } : {}) });
			return {
				requestId: request.requestId,
				status: "answered",
				answers: [{ id: "q1", selected: ["Alpha"] }],
			};
		},
	};
	const approvalPort: ToolApprovalPort = {
		async requestApproval(request, options) {
			approvalRequests.push({ request, ...(options?.signal ? { signal: options.signal } : {}) });
			if (request.sessionChoice === false)
				return { requestId: request.requestId, status: "approved", scope: "session" };
			return { requestId: request.requestId, status: "denied", reason: "fixture denied" };
		},
	};
	const decisionPort: DecisionPort = {
		async request(request, options) {
			decisionRequests.push({ request, ...(options ? { options } : {}) });
			return { requestId: request.requestId, action: "deny" };
		},
	};
	const host = createSubagentProcessHost(makeHostOptions(fx, { questionPort, approvalPort, decisionPort }));
	const events: SubagentHostEvent[] = [];
	host.onEvent?.((event) => events.push(event));
	try {
		const q = await host.spawn(startRequest("qworker", "MODE_QUESTION"));
		const qIdle = await waitFor(() =>
			statusEvents(events).find((event) => event.alias === "qworker" && event.status === "idle"),
		);
		const qPayload = parseSummary(qIdle.summary);
		assert.equal(qPayload.kind, "question");
		assert.equal((qPayload.response as Record<string, unknown>).status, "answered");
		assert.equal(
			(((qPayload.response as { answers?: Array<{ selected?: string[] }> }).answers ?? [])[0]?.selected ?? [])[0],
			"Alpha",
		);
		assert.equal(questionRequests.length, 1);
		assert.equal(questionRequests[0]?.request.source, "qworker");
		assert.equal(questionRequests[0]?.request.requestId, "q-req-1");
		assert.equal(questionRequests[0]?.request.questions[0]?.id, "q1");
		assert.equal(questionRequests[0]?.request.questions[0]?.question, "Pick one");
		assert.equal(questionRequests[0]?.request.questions[0]?.header, "Choice");
		assert.equal(questionRequests[0]?.request.questions[0]?.options.length, 2);
		assert.equal(questionRequests[0]?.request.questions[0]?.multiSelect, false);
		assert.equal(questionRequests[0]?.signal?.aborted, false);
		await q.stop?.();

		const a = await host.spawn(startRequest("aworker", "MODE_APPROVAL"));
		const aIdle = await waitFor(() =>
			statusEvents(events).find((event) => event.alias === "aworker" && event.status === "idle"),
		);
		const aPayload = parseSummary(aIdle.summary);
		assert.equal(aPayload.kind, "approval");
		assert.equal((aPayload.response as Record<string, unknown>).status, "denied");
		assert.equal(approvalRequests.length, 1);
		const approval = approvalRequests[0]!.request;
		assert.equal(approval.requestId, "a-req-1");
		assert.equal(approval.title, "[aworker] Write file");
		assert.equal(approval.sessionChoice, undefined);
		assert.equal(approval.toolCallId, "call-1");
		assert.equal(approval.toolName, "write");
		assert.equal(approval.body, "body text");
		assert.equal(approval.timeoutMs, 1234);
		assert.equal(approvalRequests[0]?.signal?.aborted, false);
		await a.stop?.();

		const chat = await host.spawn({
			...startRequest("discuss-7", "MODE_APPROVAL_LONG"),
			role: "discuss",
			taskMode: "evidence",
		});
		const chatIdle = await waitFor(() =>
			statusEvents(events).find((event) => event.alias === "discuss-7" && event.status === "idle"),
		);
		assert.equal(approvalRequests[1]?.request.sessionChoice, false);
		assert.equal((parseSummary(chatIdle.summary).response as Record<string, unknown>).scope, "once");
		assert.equal(approvalRequests[1]?.request.title, "[Chat #7] Write file");
		assert.equal(approvalRequests[1]?.request.body, "body text".repeat(1000));
		await chat.stop?.();

		const d = await host.spawn(startRequest("dworker", "MODE_DECISION"));
		const dIdle = await waitFor(() =>
			statusEvents(events).find((event) => event.alias === "dworker" && event.status === "idle"),
		);
		const dPayload = parseSummary(dIdle.summary);
		assert.equal(dPayload.kind, "decision");
		assert.equal((dPayload.response as Record<string, unknown>).action, "deny");
		assert.equal(decisionRequests.length, 1);
		const decision = decisionRequests[0]!;
		assert.equal(decision.request.requestId, "d-req-1");
		assert.equal(decision.request.kind, "confirm");
		assert.equal(decision.request.title, "[dworker] Proceed?");
		assert.equal(decision.request.body, "dialog body");
		assert.equal(decision.options?.timeout, 500);
		assert.equal(decision.options?.signal?.aborted, false);
		await d.stop?.();
		const push = await host.spawn({
			...startRequest("discuss-8", "MODE_DECISION_PUSH"),
			role: "discuss",
			taskMode: "evidence",
		});
		await waitFor(() => statusEvents(events).find((event) => event.alias === "discuss-8" && event.status === "idle"));
		const review = decisionRequests[1]!.request;
		assert.equal(review.title, "[Chat #8] Workflow connector");
		assert.equal(review.reviewSummary, "推送稿件");
		assert.equal(review.body, "full preview");
		assert.equal(review.sessionChoice, false);
		await push.stop?.();
	} finally {
		await host.shutdown?.();
	}
});

test("A12 subagent host bridge fails closed without ports: unavailable question/approval and cancel decision", async (t) => {
	const fx = makeBridgeFixture(t);
	const host = createSubagentProcessHost(makeHostOptions(fx));
	const events: SubagentHostEvent[] = [];
	host.onEvent?.((event) => events.push(event));
	try {
		await host.spawn(startRequest("qempty", "MODE_QUESTION"));
		await host.spawn(startRequest("aempty", "MODE_APPROVAL"));
		await host.spawn(startRequest("dempty", "MODE_DECISION"));
		const qIdle = await waitFor(() =>
			statusEvents(events).find((event) => event.alias === "qempty" && event.status === "idle"),
		);
		const aIdle = await waitFor(() =>
			statusEvents(events).find((event) => event.alias === "aempty" && event.status === "idle"),
		);
		const dIdle = await waitFor(() =>
			statusEvents(events).find((event) => event.alias === "dempty" && event.status === "idle"),
		);
		const q = parseSummary(qIdle.summary).response as Record<string, unknown>;
		assert.equal(q.requestId, "q-req-1");
		assert.equal(q.status, "unavailable");
		assert.match(String(q.reason), /No interactive question UI/i);
		const a = parseSummary(aIdle.summary).response as Record<string, unknown>;
		assert.equal(a.requestId, "a-req-1");
		assert.equal(a.status, "unavailable");
		const d = parseSummary(dIdle.summary).response as Record<string, unknown>;
		assert.equal(d.requestId, "d-req-1");
		assert.equal(d.action, "cancel");
	} finally {
		await host.shutdown?.();
	}
});

test("A12 subagent host bridge aborts pending parent requests on host_cancel and child stop", async (t) => {
	const fx = makeBridgeFixture(t);
	const pending: Array<{ signal?: AbortSignal; requestId: string }> = [];
	const questionPort: QuestionPort = {
		manualWait: true,
		ask(request, options) {
			pending.push({ requestId: request.requestId, ...(options?.signal ? { signal: options.signal } : {}) });
			return new Promise(() => {});
		},
	};
	const host = createSubagentProcessHost(makeHostOptions(fx, { questionPort }));
	const events: SubagentHostEvent[] = [];
	host.onEvent?.((event) => events.push(event));
	try {
		const cancelHandle = await host.spawn(startRequest("cancelworker", "MODE_HOST_CANCEL"));
		await waitFor(() => pending.find((entry) => entry.requestId === "q-req-cancel"));
		const cancelPending = pending.find((entry) => entry.requestId === "q-req-cancel")!;
		await waitFor(() => cancelPending.signal?.aborted === true);
		assert.equal(cancelPending.signal?.aborted, true);
		await waitFor(() =>
			statusEvents(events).find(
				(event) =>
					event.alias === "cancelworker" && event.status === "idle" && event.summary === "HOST_CANCEL_SENT",
			),
		);
		await cancelHandle.stop?.();

		const abortHandle = await host.spawn(startRequest("abortworker", "MODE_PARENT_ABORT"));
		await waitFor(() => pending.find((entry) => entry.requestId === "q-req-abort"));
		const abortPending = pending.find((entry) => entry.requestId === "q-req-abort")!;
		assert.equal(abortPending.signal?.aborted, false);
		await abortHandle.stop?.();
		await waitFor(() => abortPending.signal?.aborted === true);
		assert.equal(abortPending.signal?.aborted, true);
	} finally {
		await host.shutdown?.();
	}
});

test("A12 subagent host bridge rejects malformed, unknown, duplicate-id and oversized host requests via failProtocol", async (t) => {
	const fx = makeBridgeFixture(t);
	const cases: Array<{ mode: string; pattern: RegExp; maxLineBytes?: number }> = [
		{ mode: "MODE_MALFORMED", pattern: /invalid JSON/ },
		{ mode: "MODE_UNKNOWN_KIND", pattern: /invalid host_request/ },
		{ mode: "MODE_BAD_SHAPE", pattern: /invalid host_request/ },
		{ mode: "MODE_DUPLICATE_ID", pattern: /invalid host_request/ },
		{ mode: "MODE_OVERSIZED", pattern: /line exceeds maxLineBytes/, maxLineBytes: 1024 },
	];
	for (const item of cases) {
		const pending: Array<{ signal?: AbortSignal; requestId: string }> = [];
		const questionPort: QuestionPort = {
			manualWait: true,
			ask(request, options) {
				pending.push({ requestId: request.requestId, ...(options?.signal ? { signal: options.signal } : {}) });
				return new Promise(() => {});
			},
		};
		const host = createSubagentProcessHost(
			makeHostOptions(fx, {
				questionPort,
				...(item.maxLineBytes === undefined ? {} : { maxLineBytes: item.maxLineBytes }),
			}),
		);
		const events: SubagentHostEvent[] = [];
		host.onEvent?.((event) => events.push(event));
		try {
			const handle = await host.spawn(startRequest(`bad-${item.mode}`, item.mode));
			const failed = await waitFor(() =>
				statusEvents(events).find((event) => event.alias === `bad-${item.mode}` && event.status === "failed"),
			);
			assert.match(failed.summary ?? "", item.pattern, JSON.stringify(failed));
			assert.equal(
				statusEvents(events).some((event) => event.alias === `bad-${item.mode}` && event.status === "idle"),
				false,
			);
			await handle.stop?.();
		} finally {
			await host.shutdown?.();
		}
	}
});

test("A12 real worker runs todo_write, ask_user_question, workspace artifact and denied outside write without touching main todo", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "physgo-a12-worker-"));
	const workspace = join(root, "workspace");
	const agent = join(root, "agent");
	const home = join(root, "home");
	const tmp = join(root, "tmp");
	for (const dir of [workspace, agent, home, tmp]) mkdirSync(dir, { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const authDir = join(root, "auth");
	mkdirSync(authDir);
	writeFileSync(join(authDir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "faux-key" } }));
	const parentFaux = fauxProvider({ models: [{ id: "test", contextWindow: 128000, maxTokens: 4096 }] });
	parentFaux.setResponses([]);
	const modelRuntime = await ModelRuntime.create({
		authPath: join(authDir, "auth.json"),
		modelsPath: null,
		modelsStore: new InMemoryModelsStore(),
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(parentFaux.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	const model = modelRuntime.getModel("faux", "test");
	assert.ok(model);

	const workerEntry = join(root, "worker.mjs");
	const piAiUrl = import.meta.resolve("@earendil-works/pi-ai");
	const piCodingUrl = import.meta.resolve("@earendil-works/pi-coding-agent");
	const workerUrl = import.meta.resolve("../src/subagent-worker.ts");
	const source = `
import { InMemoryCredentialStore, InMemoryModelsStore, fauxAssistantMessage, fauxToolCall, fauxProvider } from ${JSON.stringify(piAiUrl)};
import { ModelRuntime } from ${JSON.stringify(piCodingUrl)};
import { createWorkerRuntime, runSubagentWorker } from ${JSON.stringify(workerUrl)};
const runtime = await ModelRuntime.create({
  credentials: new InMemoryCredentialStore(),
  modelsStore: new InMemoryModelsStore(),
  modelsPath: null,
  allowModelNetwork: false,
});
const faux = fauxProvider({ models: [{ id: "test", contextWindow: 128000, maxTokens: 4096 }] });
faux.setResponses([
  fauxAssistantMessage([fauxToolCall("todo_write", { todos: [{ content: "child todo", status: "in_progress", waiting_reason: "user" }] }, { id: "c-todo" })], { stopReason: "toolUse" }),
  fauxAssistantMessage([fauxToolCall("ask_user_question", { questions: [{ id: "q1", question: "Pick one", options: [{ label: "Option A" }, { label: "Option B" }] }] }, { id: "c-ask" })], { stopReason: "toolUse" }),
  fauxAssistantMessage([fauxToolCall("bash", { command: "echo $OMP_NUM_THREADS > worker-threads" }, { id: "c-env" })], { stopReason: "toolUse" }),
  fauxAssistantMessage([fauxToolCall("write", { path: "child-artifact.txt", content: "from child" }, { id: "c-write" })], { stopReason: "toolUse" }),
  fauxAssistantMessage([fauxToolCall("write", { path: "../escape.txt", content: "must not escape" }, { id: "c-escape" })], { stopReason: "toolUse" }),
  (ctx) => {
    const result = (id) => ctx.messages.find((m) => m.role === "toolResult" && m.toolCallId === id);
    const todo = result("c-todo");
    const ask = result("c-ask");
    const write = result("c-write");
    const escape = result("c-escape");
    const todoOk = !!todo && !todo.isError && JSON.stringify(todo.details ?? todo.content ?? "").includes("child todo");
    const askOk = !!ask && !ask.isError && JSON.stringify(ask.content ?? "").includes("Option A");
    const writeOk = !!write && !write.isError;
    const escapeDenied = !!escape && escape.isError === true;
    return fauxAssistantMessage(
      "CHILD_SUMMARY " +
        (todoOk ? "TODO_OK" : "TODO_FAIL") + " " +
        (askOk ? "PARENT_ANSWER_OK" : "PARENT_ANSWER_MISS") + " " +
        (writeOk ? "WRITE_OK" : "WRITE_FAIL") + " " +
        (escapeDenied ? "ESCAPE_DENIED" : "ESCAPE_ALLOWED"),
    );
  },
]);
runtime.registerNativeProvider(faux.provider);
runSubagentWorker({ createRuntime: (req) => createWorkerRuntime(req, runtime) });
`;
	writeFileSync(workerEntry, source, "utf8");

	let kernel: { sessionManager: { appendMessage: (message: unknown) => void } } | undefined;
	const questionRequests: Array<Parameters<QuestionPort["ask"]>[0]> = [];
	const approvalRequests: Array<Parameters<ToolApprovalPort["requestApproval"]>[0]> = [];
	const notifications: Array<{ source: string; content: string }> = [];
	const questionPort: QuestionPort = {
		manualWait: true,
		async ask(request) {
			questionRequests.push(request);
			// Hold the second tool call open. The running card must show provider usage
			// without waiting for a final answer or changing the task lifecycle.
			await waitFor(() => {
				const panel = host.agentsPanel;
				const stats = panel?.usage("worker-1");
				return (
					!!stats &&
					(stats.tokens ?? 0) > 0 &&
					(stats.cachePercent ?? 0) > 0 &&
					panel?.overview().agents.some((a) => a.alias === "worker-1" && a.status === "running")
				);
			});
			return {
				requestId: request.requestId,
				status: "answered",
				answers: [{ id: request.questions[0]!.id, selected: ["Option A"] }],
			};
		},
	};
	const approvalPort: ToolApprovalPort = {
		async requestApproval(request) {
			approvalRequests.push(request);
			return { requestId: request.requestId, status: "denied", reason: "fixture denies approval" };
		},
	};
	const notificationPort: NotificationPort = {
		notify(message) {
			notifications.push({ source: message.source, content: message.content });
		},
	};
	const host = await createRuntimeHost({
		cwd: workspace,
		agentDir: agent,
		homeDir: home,
		tmpDir: tmp,
		env: { HOME: home, TMPDIR: tmp, PATH: "/usr/bin:/bin", PI_CODING_AGENT_DIR: agent, OMP_NUM_THREADS: "3" },
		productTools: true,
		probeSandbox: () => ({ ok: true, message: "synthetic fixture" }),
		questionPort,
		approvalPort,
		notificationPort,
		subagentHostOptions: {
			workerEntry,
			readyTimeoutMs: 6000,
			stopTimeoutMs: 1500,
			env: { HOME: home, TMPDIR: tmp, PATH: "/usr/bin:/bin" },
		},
		session: { modelRuntime, model, thinkingLevel: "off" },
		onSessionReady(session) {
			kernel = session as never;
		},
	});
	try {
		assert.ok(kernel, "expected session ready");
		const mainTodo = {
			content: "MAIN_TODO",
			status: "in_progress",
		};
		kernel.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "main-todo-seed",
			toolName: "todo_write",
			content: [{ type: "text", text: "seeded main todo" }],
			details: {
				todos: [mainTodo],
				counts: { pending: 0, inProgress: 1, completed: 0 },
				revision: 1,
			},
			isError: false,
			timestamp: Date.now(),
		});
		assert.deepEqual(
			readTodos(host.runtime.session).map((todo) => todo.content),
			["MAIN_TODO"],
		);

		const dispatched = await host.runtime.executeTool("subagent", {
			role: "worker",
			task: "run child tools and ask parent a question",
			task_mode: "artifact",
			context_mode: "clean",
		});
		assert.notEqual(dispatched.isError, true, JSON.stringify(dispatched));
		const panel = host.agentsPanel;
		assert.ok(panel);
		await waitFor(
			() =>
				panel.overview().agents.find((agent) => agent.alias === "worker-1" && agent.status === "idle") !==
				undefined,
			8000,
		);
		const agent = panel.overview().agents.find((entry) => entry.alias === "worker-1");
		const summary =
			agent?.summary ??
			notifications.find((entry) => entry.source === "subagents" && /worker-1/.test(entry.content))?.content;
		assert.match(summary ?? "", /TODO_OK/, `summary=${summary}`);
		assert.match(summary ?? "", /PARENT_ANSWER_OK/, `summary=${summary}`);
		assert.match(summary ?? "", /WRITE_OK/, `summary=${summary}`);
		assert.match(summary ?? "", /ESCAPE_DENIED/, `summary=${summary}`);

		assert.equal(questionRequests.length, 1);
		assert.equal(questionRequests[0]?.source, "worker-1");
		assert.equal(questionRequests[0]?.questions[0]?.id, "q1");
		assert.equal(questionRequests[0]?.questions[0]?.question, "Pick one");
		assert.equal(
			questionRequests[0]?.questions[0]?.options.map((option) => option.label).join(","),
			"Option A,Option B",
		);

		assert.equal(readFileSync(join(workspace, "worker-threads"), "utf8").trim(), "3");
		assert.equal(readFileSync(join(workspace, "child-artifact.txt"), "utf8"), "from child");
		assert.equal(existsSync(join(root, "escape.txt")), false);
		// With the integrated A04 permission stage, the outside-workspace write is
		// forwarded to the parent approval port and denied there.
		assert.equal(approvalRequests.length, 1);
		assert.deepEqual(
			readTodos(host.runtime.session),
			[{ content: "MAIN_TODO", status: "in_progress" }],
			"child todo_write must not modify the main branch todo snapshot",
		);
	} finally {
		await host.dispose();
	}
});

test("A12 worker receives configured skill roots and MCP capability from the parent host", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "physgo-a12-config-"));
	const workspace = join(root, "workspace");
	const agent = join(root, "agent");
	const home = join(root, "home");
	const tmp = join(root, "tmp");
	const skills = join(root, "skills");
	const skillDir = join(skills, "synthetic-skill");
	for (const dir of [workspace, agent, home, tmp, skillDir]) mkdirSync(dir, { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true }));
	writeFileSync(
		join(skillDir, "SKILL.md"),
		"---\nname: synthetic-skill\ndescription: Synthetic skill for worker inspection\n---\n\nBODY\n",
	);
	const inspectPath = join(root, "inspect.json");
	const workerEntry = join(root, "inspect-worker.mjs");
	writeFileSync(workerEntry, inspectionWorkerSource(inspectPath), "utf8");

	const authDir = join(root, "auth");
	mkdirSync(authDir);
	writeFileSync(join(authDir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "faux-key" } }));
	const faux = fauxProvider({ models: [{ id: "test", contextWindow: 128000, maxTokens: 4096 }] });
	const modelRuntime = await ModelRuntime.create({
		authPath: join(authDir, "auth.json"),
		modelsPath: null,
		modelsStore: new InMemoryModelsStore(),
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	const model = modelRuntime.getModel("faux", "test");
	assert.ok(model);

	const host = await createRuntimeHost({
		cwd: workspace,
		agentDir: agent,
		homeDir: home,
		tmpDir: tmp,
		env: { HOME: home, TMPDIR: tmp, PATH: "/usr/bin:/bin", PI_CODING_AGENT_DIR: agent },
		productTools: true,
		probeSandbox: () => ({ ok: true, message: "synthetic fixture" }),
		builtinSkillPaths: [skills],
		skillsEnabled: true,
		managedMcp: true,
		subagentHostOptions: {
			workerEntry,
			readyTimeoutMs: 6000,
			stopTimeoutMs: 1500,
			env: { HOME: home, TMPDIR: tmp, PATH: "/usr/bin:/bin" },
		},
		session: { modelRuntime, model, thinkingLevel: "off" },
	});
	try {
		const dispatched = await host.runtime.executeTool("subagent", {
			role: "worker",
			task: "inspect runtime configuration",
			task_mode: "artifact",
			context_mode: "clean",
		});
		assert.notEqual(dispatched.isError, true, JSON.stringify(dispatched));
		await waitFor(() => existsSync(inspectPath), 6000);
		const info = JSON.parse(readFileSync(inspectPath, "utf8")) as {
			skills: string[];
			tools: string[];
			mcp: boolean;
		};
		assert.ok(info.skills.includes("synthetic-skill"), JSON.stringify(info.skills));
		assert.equal(info.mcp, true, "managed MCP capability must reach the isolated worker");
		const [history] = await organizeHistory(
			host.runtime,
			host.agentsPanel!,
			[{ session: "old", prompt: "ORGANIZE_PROBE" }],
			AbortSignal.timeout(9000),
		);
		assert.equal(history.error, undefined);
		assert.ok(history.report && history.report.length > 16000);
		assert.match(history.report, /END_OF_REPORT/);
	} finally {
		await host.dispose();
	}
});

test("P1 actual roles inherit main scientific tools and find the correction without inheriting dispatch", async (t) => {
	const fx = makeBridgeFixture(t);
	const inspect = join(fx.root, "inspect.json");
	writeFileSync(fx.worker, inspectionWorkerSource(inspect));
	mkdirSync(join(fx.workspace, "PhysGo"));
	writeFileSync(
		join(fx.workspace, "PhysGo/state.json"),
		JSON.stringify({ project_name: "P1_MESH_FIXTURE", position: { status: "Paused" } }),
	);
	mkdirSync(join(fx.agent, "sessions"));
	writeFileSync(
		join(fx.agent, "sessions", "old.jsonl"),
		[
			{ type: "session", version: 3, id: "prior", cwd: fx.workspace, timestamp: new Date().toISOString() },
			{
				type: "message",
				id: "u1",
				parentId: null,
				message: { role: "user", content: "MAIN_HISTORY_PROBE initial" },
			},
			{
				type: "message",
				id: "u2",
				parentId: "u1",
				message: { role: "user", content: "MAIN_HISTORY_PROBE corrected" },
			},
		]
			.map((item) => JSON.stringify(item))
			.join("\n") + "\n",
	);
	const options = makeHostOptions(fx, { workerRuntime: { workflow: "local" }, readyTimeoutMs: 6000 });
	const main = await createRuntimeHost({
		cwd: fx.workspace,
		agentDir: fx.agent,
		homeDir: fx.home,
		tmpDir: fx.tmp,
		env: options.env!,
		productTools: true,
		combined: true,
		workflow: "local",
		includeSubagents: false,
		questionPort: {
			async ask(r) {
				return { requestId: r.requestId, status: "cancelled" };
			},
		},
		decisionPort: {
			async request(r) {
				return { requestId: r.requestId, action: "cancel" };
			},
		},
	});
	t.after(() => main.dispose());
	const host = createSubagentProcessHost(options);
	t.after(() => host.shutdown?.());
	const completed = new Set<string>();
	host.onEvent?.((event) => {
		if (event.type === "status" && event.status === "idle") completed.add(event.alias);
	});
	const shared = (tools: readonly string[]) => tools.filter((n) => n !== "send_message").sort();
	for (const role of ["worker", "thinker", "reviewer", "codex", "discuss"] as const) {
		const alias = role + "-1";
		const handle = await host.spawn({
			...startRequest(alias, "P1"),
			role,
			taskMode: "evidence",
			route: { provider: "faux", model: "test", thinking: "off" },
		});
		await waitFor(() => completed.has(alias), 7000);
		const info = JSON.parse(readFileSync(inspect, "utf8"));
		assert.deepEqual(
			shared(info.tools),
			shared(main.runtime.activeToolNames),
			role + " " + JSON.stringify(info.tools),
		);
		assert.equal(info.tools.includes("send_message"), role !== "discuss");
		assert.equal(info.suggestsHistory, true);
		assert.equal(info.isChat, role === "discuss");
		assert.equal(info.denied, true);
		assert.equal(JSON.parse(info.listed).sessions[0].sessionId, "prior");
		assert.match(info.history, /initial/);
		assert.match(info.history, /corrected/);
		assert.notEqual(info.goal.isError, true, JSON.stringify(info.goal));
		assert.match(JSON.stringify(info.state), /P1_MESH_FIXTURE/);
		await handle.stop?.();
	}
	const restricted = createSubagentProcessHost({
		...options,
		workerRuntime: {
			includeSessionHistorySearch: false,
			toolFilter: { tools: ["read", "session_search", "subagent", "goal"], excludeTools: ["goal"] },
		},
	});
	t.after(() => restricted.shutdown?.());
	restricted.onEvent?.((event) => {
		if (event.type === "status" && event.status === "idle") completed.add(event.alias);
	});
	for (const role of ["worker", "discuss"] as const) {
		const alias = role === "discuss" ? "discuss-2" : "restricted";
		const handle = await restricted.spawn({
			...startRequest(alias, "P1"),
			role,
			taskMode: role === "discuss" ? "evidence" : "artifact",
			route: { provider: "faux", model: "test", thinking: "off" },
		});
		await waitFor(() => completed.has(alias), 7000);
		const info = JSON.parse(readFileSync(inspect, "utf8"));
		assert.deepEqual(info.tools, ["read"]);
		assert.equal(info.history, undefined);
		assert.equal(info.suggestsHistory, false);
		assert.equal(info.isChat, role === "discuss");
		assert.equal(info.denied, true);
		await handle.stop?.();
	}
});

for (const offline of [true, false]) {
	test(
		offline
			? "A12 offline worker excludes web and paper tools despite enabled host config"
			: "A12 worker with workflow configuration gains workflow tools and built-in workflow skills",
		async (t) => {
			const root = mkdtempSync(join(tmpdir(), "physgo-a12-workflow-worker-"));
			const workspace = join(root, "workspace");
			const agent = join(root, "agent");
			const home = join(root, "home");
			const tmp = join(root, "tmp");
			for (const dir of [workspace, agent, home, tmp]) mkdirSync(dir, { recursive: true });
			t.after(() => rmSync(root, { recursive: true, force: true }));
			writeFileSync(
				join(agent, "web-research.json"),
				JSON.stringify({ mode: "enabled", allowedDomains: ["example.com"], scope: "lit" }),
			);
			const inspectPath = join(root, "inspect.json");
			const workerEntry = join(root, "inspect-worker.mjs");
			writeFileSync(workerEntry, inspectionWorkerSource(inspectPath), "utf8");
			const host = createSubagentProcessHost({
				agentDir: agent,
				workspace,
				homeDir: home,
				tmpDir: tmp,
				env: { ...(offline ? { PI_OFFLINE: "1" } : {}), HOME: home, TMPDIR: tmp, PATH: "/usr/bin:/bin" },
				workerEntry,
				workerRuntime: { workflow: "local" },
				readyTimeoutMs: 6000,
				stopTimeoutMs: 1500,
			});
			const events: SubagentHostEvent[] = [];
			host.onEvent?.((event) => events.push(event));
			try {
				const handle = await host.spawn({
					...startRequest("inspect", "inspect workflow tools"),
					route: { provider: "faux", model: "test", thinking: "off" },
				});
				await waitFor(
					() =>
						events.some(
							(event) => event.type === "status" && event.alias === "inspect" && event.status === "idle",
						),
					6000,
				);
				assert.equal(existsSync(inspectPath), true);
				const info = JSON.parse(readFileSync(inspectPath, "utf8")) as {
					skills: string[];
					tools: string[];
					workflow: string | null;
					tmpdir: string | null;
				};
				assert.equal(info.workflow, "local");
				assert.ok(info.tools.includes("workflow_read"), JSON.stringify(info.tools));
				assert.ok(info.tools.includes("workflow_apply"), JSON.stringify(info.tools));
				assert.ok(info.tools.includes("session_search"));
				assert.ok(info.tools.includes("goal"));
				assert.ok(!info.tools.includes("subagent") && !info.tools.includes("list_agents"));
				if (offline)
					assert.deepEqual(
						info.tools.filter((name) => /^(web|paper)_/.test(name)),
						[],
					);
				else
					assert.ok(
						info.tools.some((name) => name.startsWith("web_")),
						`workflow-mode worker must keep configured web tools: ${JSON.stringify(info.tools)}`,
					);
				assert.ok(info.skills.includes("computation"), JSON.stringify(info.skills));
				assert.ok(info.tmpdir, "worker temp directory missing");
				assert.ok(info.tmpdir.startsWith(join(tmp, "physgo-subagent-")), String(info.tmpdir));
				assert.equal(existsSync(info.tmpdir), true, "per-task tmp dir exists while the worker runs");
				await handle.stop?.();
				await waitFor(() => !existsSync(info.tmpdir!), 2000);
			} finally {
				await host.shutdown?.();
			}
		},
	);
}

test("worker background directories isolate parent sessions, workspace hashes and aliases", () => {
	const agent = "/tmp/agent";
	const first = workerBackgroundAgentDir(agent, "/workspace/a", "session-a", "worker-1");
	const same = workerBackgroundAgentDir(agent, "/workspace/a", "session-a", "worker-1");
	const otherSession = workerBackgroundAgentDir(agent, "/workspace/a", "session-b", "worker-1");
	const otherWorkspace = workerBackgroundAgentDir(agent, "/workspace/b", "session-a", "worker-1");
	const otherAlias = workerBackgroundAgentDir(agent, "/workspace/a", "session-a", "worker-2");
	assert.equal(first, same);
	assert.notEqual(first, otherSession);
	assert.notEqual(first, otherWorkspace);
	assert.notEqual(first, otherAlias);
	assert.match(first, /workers\/session-a\/[0-9a-f]{16}-worker-1$/);
});

test("A12 read-only workflow worker starts with its registered read-only tool set", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "physgo-a12-readonly-worker-"));
	const workspace = join(root, "workspace");
	const agent = join(root, "agent");
	const home = join(root, "home");
	const tmp = join(root, "tmp");
	for (const dir of [workspace, agent, home, tmp]) mkdirSync(dir, { recursive: true });
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(agent, "sessions"));
	writeFileSync(
		join(agent, "sessions", "prior.jsonl"),
		[
			{ type: "session", version: 3, id: "saved-main", cwd: workspace, timestamp: new Date().toISOString() },
			{
				type: "message",
				id: "u1",
				parentId: null,
				message: { role: "user", content: "MAIN_HISTORY_PROBE visible prior message" },
			},
		]
			.map((item) => JSON.stringify(item))
			.join("\n") + "\n",
	);
	const inspectPath = join(root, "inspect-readonly.json");
	const workerEntry = join(root, "inspect-readonly-worker.mjs");
	writeFileSync(workerEntry, inspectionWorkerSource(inspectPath), "utf8");
	const host = createSubagentProcessHost({
		agentDir: agent,
		workspace,
		homeDir: home,
		tmpDir: tmp,
		env: { HOME: home, TMPDIR: tmp, PATH: "/usr/bin:/bin" },
		workerEntry,
		workerRuntime: { workflow: "read" },
		readyTimeoutMs: 6000,
		stopTimeoutMs: 1500,
	});
	const events: SubagentHostEvent[] = [];
	host.onEvent?.((event) => events.push(event));
	try {
		for (const alias of ["inspect", "discuss-1"]) {
			await host.spawn({
				...startRequest(alias, "inspect read-only workflow tools"),
				...(alias === "inspect" ? {} : { role: "discuss" as const, taskMode: "evidence" as const }),
				route: { provider: "faux", model: "test", thinking: "off" },
			});
			await waitFor(
				() =>
					events.some(
						(event) =>
							event.type === "status" &&
							event.alias === alias &&
							(event.status === "idle" || event.status === "failed"),
					),
				6000,
			);
			const failed = events.find((event) => event.type === "status" && event.status === "failed");
			assert.equal(failed, undefined, JSON.stringify(failed));
			assert.equal(existsSync(inspectPath), true, JSON.stringify(events));
			const info = JSON.parse(readFileSync(inspectPath, "utf8")) as {
				tools: string[];
				workflow: string | null;
				history?: string;
			};
			assert.equal(info.workflow, "read");
			for (const name of ["read", "ls", "find", "grep", "workflow_read"])
				assert.ok(
					info.tools.includes(name),
					`read-only workflow worker missing ${name}: ${JSON.stringify(info.tools)}`,
				);
			for (const name of ["write", "edit", "bash", "background", "workflow_apply"])
				assert.equal(info.tools.includes(name), false, `read-only workflow worker must not expose ${name}`);
			assert.ok(info.tools.includes("session_search"));
			assert.match(info.history ?? "", /visible prior message/);
			if (alias !== "inspect") {
				for (const name of ["subagent", "send_message", "list_agents", "goal", "local_notes"])
					assert.equal(info.tools.includes(name), false, "Chat in read-only mode exposed " + name);
			}
		}
	} finally {
		await host.shutdown?.();
	}
});

test("blind material worker compiles original inputs without workspace rules, old results or memory", async (t) => {
	const fx = makeBridgeFixture(t);
	const inspect = join(fx.root, "blind.json");
	writeFileSync(fx.worker, inspectionWorkerSource(inspect));
	writeFileSync(join(fx.workspace, "AGENTS.md"), "WITHDRAWN_PROBE");
	writeFileSync(join(fx.workspace, "prior.txt"), "WITHDRAWN_PROBE");
	const dir = join(fx.workspace, "blind-check");
	mkdirSync(dir);
	writeFileSync(join(dir, "original.c"), '#include <stdio.h>\nint main(void){printf("%d",6*7);}\n');
	const host = createSubagentProcessHost(makeHostOptions(fx, { readyTimeoutMs: 6000 }));
	t.after(() => host.shutdown?.());
	let status = "";
	host.onEvent?.((e) => {
		if (e.type === "status" && e.status !== "running") status = e.status + " " + e.summary;
	});
	const handle = await host.spawn({
		...startRequest("worker-1", "calculate"),
		contextMode: "clean",
		blind: { directory: "blind-check", files: ["original.c"] },
		route: { provider: "faux", model: "test", thinking: "off" },
	});
	await waitFor(() => !!status, 10000);
	assert.match(status, /idle/);
	const text = readFileSync(inspect, "utf8");
	assert.doesNotMatch(text, /WITHDRAWN_PROBE/);
	const data = JSON.parse(text);
	assert.deepEqual(data.tools.sort(), ["bash", "edit", "read", "write"]);
	assert.equal(data.blind.calc.details?.exitCode, 0, JSON.stringify(data.blind.calc));
	assert.equal(readFileSync(join(dir, "evidence"), "utf8"), "42");
	await handle.stop?.();
});
