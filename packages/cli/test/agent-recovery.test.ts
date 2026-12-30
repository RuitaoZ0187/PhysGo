import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { initTheme, loadThemeFromPath, SessionManager } from "@earendil-works/pi-coding-agent";
import { buildSecretManifest } from "@physgo/permission";
import type { SubagentHostEvent, SubagentHostStartRequest } from "@physgo/subagents";
import {
	AgentActivity,
	type AgentThinkingObservation,
	agentThinkingObservation,
	agentToolObservation,
	buildContextPayload,
} from "@physgo/subagents";
import { createRuntimeHost } from "../src/host.ts";
import { visibleMessages } from "../src/interactive/context-view.ts";
import { createDiscussionComposer } from "../src/interactive/discussion-editor.ts";
import { createActivityTranscript } from "../src/interactive/discussion-section.ts";
import { createSubagentProcessHost } from "../src/subagent-host.ts";
import { createThinkingCounter } from "../src/subagent-worker.ts";
import { makeHarnessFixture } from "./fixtures/workflow-terminal.ts";

test("Restart restores panel history for this parent only, never reissues a task or completion", async (t) => {
	const f = makeHarnessFixture(t);
	const dir = join(f.hostOptions.agentDir, "sessions");
	const parent = SessionManager.create(f.cwd, dir);
	parent.appendMessage({ role: "user", content: "Start", timestamp: Date.now() });
	parent.appendMessage(fauxAssistantMessage("Ready"));
	const original = parent.getSessionFile()!;
	let emit = (e: SubagentHostEvent) => {
		void e;
	};
	const started: SubagentHostStartRequest[] = [],
		resumed: string[] = [],
		sent: string[] = [];
	const open = async (manager: SessionManager) => {
		const instance = await createRuntimeHost({
			...f.hostOptions,
			productTools: true,
			session: { sessionManager: manager },
			subagentHost: {
				onEvent(fn) {
					emit = fn;
					return () => {};
				},
				async spawn(request) {
					started.push(request);
					return {
						alias: request.alias,
						async send() {
							throw Error("Unexpected send");
						},
					};
				},
				restore(r) {
					assert.ok(r.persistSession);
					resumed.push(r.alias);
					return {
						alias: r.alias,
						suspended: true,
						async send(m) {
							sent.push(m);
						},
					};
				},
			},
		});
		t.after(() => instance.dispose());
		return instance;
	};
	const first = await open(parent);
	const prompt = (text: string) => first.runtime.session.prompt(text, { origin: "direct-human" });
	await prompt("/subagent start worker Verify the source");
	assert.equal(started[0]?.persistSession, true);
	const dispatch = first.agentsPanel!.details("worker-1").find((row) => row.forkCard)?.forkCard;
	assert.match(dispatch?.pack ?? "", /Task-Chars: 17\.\n\nVerify the source/);
	assert.equal(dispatch?.open, false);
	const taskRows = first.agentsPanel!.details("worker-1");
	const rendered = createActivityTranscript({} as never, true).rows(
		taskRows,
		{ alias: "worker-1", status: "running" },
		78,
	);
	assert.equal(rendered.filter((row) => row.user).length, 3);
	assert.match(
		rendered
			.filter((row) => row.user)
			.map((row) => row.line)
			.join(""),
		/Verify the source/,
	);
	assert.ok(rendered.every((row) => !row.line.includes("Task · ")));
	assert.deepEqual(visibleMessages(taskRows, "user-messages"), [dispatch!.pack]);
	first.agentsPanel!.toggleTools("worker-1", dispatch!.id);
	assert.equal(first.agentsPanel!.details("worker-1").find((row) => row.forkCard)?.forkCard?.open, true);
	assert.doesNotMatch(first.agentsPanel!.activity("worker-1").join("\n"), /Task-Chars/);
	for (const state of ["running", "running", "ok"] as const)
		emit({ type: "thinking", alias: "worker-1", thinking: { count: state === "running" ? 1 : 2, state } });
	emit({ type: "tool", alias: "worker-1", tool: { id: 1, name: "ls", state: "ok" } });
	emit({ type: "assistant_progress", alias: "worker-1", text: "WHY_worker-1", questionContext: true });
	emit({ type: "status", alias: "worker-1", status: "idle", summary: "scope checked" });
	await prompt("/chat new clean");
	await prompt("/chat send Evaluate options");
	for (const state of ["running", "running", "ok"] as const)
		emit({ type: "thinking", alias: "discuss-1", thinking: { count: state === "running" ? 1 : 2, state } });
	emit({ type: "tool", alias: "discuss-1", tool: { id: 1, name: "ls", state: "ok" } });
	emit({ type: "assistant_progress", alias: "discuss-1", text: "WHY_discuss-1", questionContext: true });
	assert.equal(first.agentsPanel!.injection(), undefined);
	emit({ type: "status", alias: "discuss-1", status: "idle", summary: "use option two" });
	assert.equal(first.agentsPanel!.injection()?.content, "use option two");
	assert.equal(started.length, 2);
	await first.dispose();
	const next = await open(SessionManager.open(original, dir));
	const panel = next.agentsPanel!;
	assert.ok(!panel.details("worker-1").some((row) => row.forkCard));
	for (const alias of ["worker-1", "discuss-1"]) {
		const restored = panel.usage(alias);
		assert.equal(restored?.childSource, "history");
		assert.equal(restored?.tokens, null);
		assert.ok(restored?.categories?.some((c) => c.id === "user-messages" && c.itemCount));
		assert.ok(restored?.categories?.some((c) => c.id === "assistant-messages" && c.itemCount));
		assert.equal(panel.usage(alias, "worker"), undefined);
		const rows = panel.details(alias);
		assert.equal(rows.filter((row) => row.text.includes("WHY_")).length, 1);
		assert.ok(rows.some((row) => row.speaker === "assistant" && row.text.includes("WHY_" + alias)));
		const cards = rows.flatMap((r) => (r.thinkingCard ? [r.thinkingCard] : []));
		assert.deepEqual(
			cards.map((c) => [c.count, c.state]),
			[[2, "ok"]],
		);
		assert.equal(cards[0].process.id, rows.find((r) => r.toolCard)?.toolCard?.process.id);
		panel.toggleTools(alias, cards[0].process.id);
		assert.equal(panel.details(alias).find((r) => r.thinkingCard)?.thinkingCard?.process.open, true);
	}
	assert.doesNotMatch(JSON.stringify(next.runtime.session.getBranch()), /thinkingCard|Thinking ·/);
	assert.match(panel.activity("worker-1").join("\n"), /Verify the source[\s\S]*scope checked/);
	assert.match(panel.activity("discuss-1").join("\n"), /Evaluate options[\s\S]*use option two/);
	const selected: string[] = [];
	const composer = createDiscussionComposer(
		{ terminal: { rows: 36, columns: 120 }, requestRender() {} } as never,
		{ fg: (_color: string, text: string) => text } as never,
		() => "discuss-1",
		(text) => selected.push(text),
		undefined,
		(alias) => panel.details(alias),
	);
	composer.input("\x1b[A");
	assert.equal(selected.length, 0);
	composer.input("\r");
	assert.deepEqual(selected, ["Evaluate options"]);
	assert.deepEqual(resumed.sort(), ["discuss-1", "worker-1"]);
	assert.equal(started.length, 2);
	assert.deepEqual(sent, []);
	assert.doesNotMatch(JSON.stringify(next.runtime.session.getBranch()), /scope checked|use option two|WHY_/);
	await panel.send("worker-1", "continue now", "followup");
	assert.deepEqual(sent, ["continue now"]);
	await next.runtime.session.prompt("/chat 1", { origin: "direct-human" });
	await next.runtime.session.prompt("/chat send compare again", { origin: "direct-human" });
	assert.deepEqual(sent, ["continue now", "compare again"]);
	for (let id = 2; id < 240; id++)
		emit({ type: "tool", alias: "discuss-1", tool: { id, name: "bash", state: "ok", displayOutput: "PANEL_ONLY" } });
	emit({ type: "status", alias: "discuss-1", status: "idle", summary: "after tools" });
	assert.match(panel.activity("discuss-1").join("\n"), /Evaluate options[\s\S]*use option two[\s\S]*after tools/);
	assert.match(panel.activity("discuss-1").join("\n"), /earlier process events omitted/);
	await next.runtime.session.prompt("/chat send Long answer", { origin: "direct-human" });
	emit({
		type: "status",
		alias: "discuss-1",
		status: "idle",
		terminal: "completed",
		summary: "long",
		discussionText: "A".repeat(95000),
	});
	await next.runtime.session.prompt("/chat send Longer answer", { origin: "direct-human" });
	emit({
		type: "status",
		alias: "discuss-1",
		status: "idle",
		terminal: "completed",
		summary: "longer",
		discussionText: "B".repeat(95000),
	});
	const restoredPanel = (await open(SessionManager.open(original, dir))).agentsPanel!;
	const older = restoredPanel.earlierMessages?.("discuss-1")?.load();
	assert.ok(older);
	assert.match(
		older.rows.map((row) => row.text).join("\n"),
		/Evaluate options[\s\S]*use option two[\s\S]*after tools/,
	);
	assert.ok(older.rows.some((row) => row.text.endsWith("A".repeat(95000))));
	assert.doesNotMatch(JSON.stringify(older.rows), /PANEL_ONLY|thinkingCard|toolCard/);
	assert.ok(restoredPanel.activity("discuss-1").some((row) => row.endsWith("B".repeat(95000))));
	assert.match(restoredPanel.activity("discuss-1").join("\n"), /earlier process events omitted/);
	const blank = await open(SessionManager.create(f.cwd, dir));
	assert.equal(blank.agentsPanel?.overview().agents.length, 0);
	assert.deepEqual(blank.agentsPanel?.threads(), []);
	assert.equal(blank.agentsPanel?.usage("worker-1"), undefined);
});
test("Recover only actual visible dispatch and completion evidence from pre-journal sessions", async (t) => {
	const f = makeHarnessFixture(t);
	const parent = SessionManager.create(f.cwd, join(f.hostOptions.agentDir, "sessions"));
	const msg = fauxAssistantMessage("dispatch");
	parent.appendMessage({
		...msg,
		content: [{ type: "toolCall", name: "subagent", id: "one", arguments: { task: "original task" } }],
	});
	parent.appendMessage({
		role: "toolResult",
		toolName: "subagent",
		toolCallId: "one",
		content: [],
		details: {
			alias: "worker-1",
			role: "worker",
			taskMode: "evidence",
			contextMode: "clean",
			route: { provider: "local", model: "fixture", thinking: "off" },
		},
		timestamp: Date.now(),
		isError: false,
	});
	parent.appendCustomMessageEntry("subagent-result", "original visible reply", true, { alias: "worker-1" });
	const h = await createRuntimeHost({
		...f.hostOptions,
		productTools: true,
		session: { sessionManager: SessionManager.open(parent.getSessionFile()!) },
	});
	t.after(() => h.dispose());
	assert.match(h.agentsPanel!.activity("worker-1").join("\n"), /original task[\s\S]*original visible reply/);
	assert.equal(h.agentsPanel!.overview().agents[0].status, "offline");
	await assert.rejects(h.agentsPanel!.send("worker-1", "must not restart", "followup"));
});

test("Worker public counters inspect only block tags, coalesce stream events and ignore duplicate ends", () => {
	const events: AgentThinkingObservation[] = [];
	const observe = createThinkingCounter((e) => events.push(e));
	const block = {
		type: "thinking",
		get thinking(): never {
			throw Error("do not read content");
		},
		get thinkingSignature(): never {
			throw Error("do not read signature");
		},
	} as const;
	const message = { ...fauxAssistantMessage("public"), content: [block, block] };
	observe({ type: "message_start", message });
	for (const contentIndex of [0, 0, 1])
		observe({
			type: "message_update",
			message,
			assistantMessageEvent: { type: "thinking_start", contentIndex, partial: message },
		});
	observe({ type: "message_end", message });
	observe({ type: "message_end", message });
	observe({ type: "message_start", message });
	observe({ type: "message_end", message: { ...message, stopReason: "aborted" } });
	assert.deepEqual(events, [
		{ count: 1, state: "running" },
		{ count: 2, state: "running" },
		{ count: 2, state: "ok" },
		{ count: 2, state: "error" },
	]);
	const activity = new AgentActivity();
	for (const event of events) activity.push(event);
	activity.push({ id: 1, name: "ls", state: "ok" });
	activity.push({ id: 2, name: "read", state: "ok" });
	const rows = activity.rows();
	assert.equal(rows.length, 4);
	assert.equal(new Set(rows.map((r) => r.toolId)).size, 4);
	assert.equal(new Set(rows.map((r) => r.thinkingCard?.process.id ?? r.toolCard?.process.id)).size, 1);
	assert.deepEqual(activity.checkpoint().slice(0, 2), [
		{ thinking: { count: 2, state: "ok" } },
		{ thinking: { count: 2, state: "error" } },
	]);
	assert.equal(agentThinkingObservation({ count: 1.5, state: "ok" }), undefined);
	assert.equal(agentThinkingObservation({ count: 0, state: "running" }), undefined);
	assert.equal(agentThinkingObservation({ count: 2, state: "failed" }), undefined);
	assert.deepEqual(
		agentThinkingObservation({
			count: 1,
			state: "ok",
			get text() {
				throw Error("not public");
			},
		}),
		{ count: 1, state: "ok" },
	);
});

test("Live Chat and reviewer expose only displayable Completions text during a turn", () => {
	const activity = new AgentActivity();
	const events: AgentThinkingObservation[] = [];
	const observe = createThinkingCounter(
		(e) => {
			events.push(e);
			activity.push(e);
		},
		undefined,
		true,
	);
	const message = {
		...fauxAssistantMessage(""),
		api: "openai-completions" as const,
		content: [
			{
				type: "thinking" as const,
				thinking: "Calibration\nCheck **units**\nResult 2.1 mV\nBearer ABCDEF123456",
				thinkingSignature: "PRIVATE_SIGNATURE",
			},
			{ type: "thinking" as const, thinking: "PRIVATE_REDACTED", redacted: true },
			{ type: "thinking" as const, thinking: "PRIVATE_HIDDEN", hidden: true },
		],
	};
	observe({ type: "message_start", message });
	observe({
		type: "message_update",
		message,
		assistantMessageEvent: { type: "thinking_start", contentIndex: 0, partial: message },
	});
	observe({
		type: "message_update",
		message,
		assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "PRIVATE_RAW", partial: message },
	});
	assert.ok(activity.rows()[0]?.thinkingCard?.displayThinking?.includes("Result 2.1 mV"));
	observe({ type: "message_end", message });
	assert.equal(activity.rows().length, 1);
	assert.ok(activity.rows()[0]?.thinkingCard?.durationMs !== undefined);
	const output = JSON.stringify(events);
	assert.match(output, /Calibration/);
	assert.doesNotMatch(output, /PRIVATE_|ABCDEF123456/);
	assert.doesNotMatch(JSON.stringify(activity.checkpoint()), /Calibration|Result 2.1/);
	const other = { ...message, api: "openai-responses" as const };
	observe({ type: "message_start", message: other });
	observe({ type: "message_end", message: other });
	assert.equal(events.at(-1)?.displayThinking, undefined);
});

test(
	"Worker public transcript and Chat steering reach the correct live turn through Responses IPC",
	{ timeout: 15000 },
	async (t) => {
		const { cwd: workspace, agentDir, homeDir, tmpDir } = makeHarnessFixture(t).hostOptions;
		const arrived = Promise.withResolvers<void>(),
			release = Promise.withResolvers<void>(),
			duringTool = Promise.withResolvers<void>(),
			afterTool = Promise.withResolvers<void>(),
			releaseReply = Promise.withResolvers<void>(),
			blocked = Promise.withResolvers<void>(),
			aborted = Promise.withResolvers<void>();
		const requests: string[] = [];
		const server = createServer(async (req, res) => {
			let body = "";
			for await (const part of req) body += part;
			requests.push(body);
			if (requests.length === 4) return blocked.resolve();
			const steeringTurn = requests.length === 2;
			if (steeringTurn) {
				afterTool.resolve();
				await releaseReply.promise;
			}
			const first = requests.length === 1;
			if (first) {
				arrived.resolve();
				await release.promise;
			}
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			const emit = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
			if (!first) {
				const reply = {
					type: "message",
					id: "msg_2",
					role: "assistant",
					content: [
						{
							type: "output_text",
							text: steeringTurn
								? "Intermediate result before steering."
								: `Final answer ${"x".repeat(18000)} TAIL_VISIBLE`,
						},
					],
				};
				emit({ type: "response.created", response: { id: "resp_2" } });
				emit({ type: "response.output_item.added", output_index: 0, item: { ...reply, content: [] } });
				emit({ type: "response.output_item.done", output_index: 0, item: reply });
				emit({ type: "response.completed", response: { id: "resp_2", status: "completed", output: [reply] } });
				res.end("data: [DONE]\n\n");
				return;
			}
			const reason = {
				type: "reasoning",
				id: "rs_1",
				encrypted_content: "PRIVATE_CIPHER",
				content: [{ type: "reasoning_text", text: "PRIVATE_BODY" }],
				summary: [
					{ type: "summary_text", text: `\x1b[31mCheck units\x1b[0m\nBearer ABCDEF123456\n${"x".repeat(1800)}` },
				],
			};
			const reply = {
				type: "message",
				id: "msg_1",
				role: "assistant",
				content: [{ type: "output_text", text: "Inspecting local notes. Bearer ABCDEF123456" }],
			};
			emit({ type: "response.created", response: { id: "resp_1" } });
			emit({
				type: "response.output_item.added",
				output_index: 0,
				item: { type: "reasoning", id: reason.id, summary: [] },
			});
			emit({ type: "response.reasoning_text.delta", output_index: 0, delta: "PRIVATE_DELTA" });
			emit({ type: "response.output_item.done", output_index: 0, item: reason });
			emit({ type: "response.output_item.added", output_index: 1, item: { ...reply, content: [] } });
			emit({ type: "response.output_item.done", output_index: 1, item: reply });
			const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "ls", arguments: '{"path":"."}' };
			emit({ type: "response.output_item.added", output_index: 2, item: { ...call, arguments: "" } });
			emit({ type: "response.output_item.done", output_index: 2, item: call });
			const read = {
				type: "function_call",
				id: "fc_2",
				call_id: "call_2",
				name: "read",
				arguments: '{"path":"units.txt"}',
			};
			emit({ type: "response.output_item.added", output_index: 3, item: { ...read, arguments: "" } });
			emit({ type: "response.output_item.done", output_index: 3, item: read });
			const extra = [
				["ls", { path: ".research/notes" }],
				["read", { path: ".research/notes/paper.md" }],
				["grep", { path: ".research/notes", pattern: "Flux" }],
				["read", { path: ".ssh/paper.md" }],
				["bash", { command: "sleep 0.4 && echo TOOL_COMPLETED" }],
				[
					"ask_user_question",
					{ questions: [{ id: "next", question: "Which sample?", options: [{ label: "A" }, { label: "B" }] }] },
				],
			].map(([name, args], i) => {
				const item = {
					type: "function_call",
					id: `fc_${3 + i}`,
					call_id: `call_${3 + i}`,
					name,
					arguments: JSON.stringify(args),
				};
				emit({ type: "response.output_item.added", output_index: 4 + i, item: { ...item, arguments: "" } });
				emit({ type: "response.output_item.done", output_index: 4 + i, item });
				return item;
			});
			emit({
				type: "response.completed",
				response: { id: "resp_1", status: "completed", output: [reason, reply, call, read, ...extra] },
			});
			res.end("data: [DONE]\n\n");
		});
		const host = createSubagentProcessHost({
			workspace,
			agentDir,
			homeDir,
			tmpDir,
			maxProcesses: 1,
			questionPort: {
				manualWait: true,
				async ask(request) {
					return { requestId: request.requestId, status: "answered", answers: [{ id: "next", selected: ["A"] }] };
				},
			},
		});
		t.after(async () => {
			releaseReply.resolve();
			await host.shutdown?.();
			server.closeAllConnections();
			server.close();
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		// Under /tmp the sandbox needs every protected mount point present, even in this synthetic home.
		for (const entry of buildSecretManifest({ homeDir, agentDir }).entries) {
			if (entry.kind === "dir") mkdirSync(entry.path, { recursive: true });
			else {
				mkdirSync(dirname(entry.path), { recursive: true });
				writeFileSync(entry.path, "{}", { mode: 0o600 });
			}
		}
		const provider = "local-summary",
			model = "synthetic-reasoner",
			task = "Verify units";
		writeFileSync(
			join(agentDir, "auth.json"),
			JSON.stringify({ [provider]: { type: "api_key", key: "local-test" } }),
			{ mode: 0o600 },
		);
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					[provider]: {
						baseUrl: `http://127.0.0.1:${address.port}/v1`,
						api: "openai-responses",
						models: [{ id: model, name: model, reasoning: true, contextWindow: 64000, maxTokens: 8192 }],
					},
				},
			}),
			{ mode: 0o600 },
		);
		writeFileSync(
			join(workspace, "units.txt"),
			"Public calibration\nBearer ABCDEF123456\n\x1b[31mfinal value\x1b[0m",
		);
		writeFileSync(join(workspace, "PRIVATE_key.txt"), "hidden");
		mkdirSync(join(workspace, ".research/notes"), { recursive: true });
		mkdirSync(join(workspace, ".ssh"));
		writeFileSync(join(workspace, ".research/notes/paper.md"), "Flux 2.1 mV\nBearer ABCDEF123456");
		writeFileSync(join(workspace, ".research/notes/.env"), "Flux PRIVATE_ENV");
		writeFileSync(join(workspace, ".ssh/paper.md"), "PRIVATE_SSH");
		const activity = new AgentActivity();
		const events: SubagentHostEvent[] = [];
		const idle = new Promise<void>((resolve, reject) =>
			host.onEvent?.((event) => {
				events.push(event);
				if (event.type === "tool" && event.tool.name === "bash" && event.tool.state === "running")
					duringTool.resolve();
				if (event.type === "thinking") activity.push(event.thinking);
				if (event.type === "status" && event.terminal === "aborted") aborted.resolve();
				if (event.type === "status" && event.status === "idle") resolve();
				if (event.type === "status" && event.status === "failed") reject(Error(event.summary));
			}),
		);
		const handle = await host.spawn({
			idleSuspendMinutes: 1,
			role: "discuss",
			alias: "discuss-1",
			task,
			systemPrompt: "Synthetic",
			contextMode: "clean",
			taskMode: "evidence",
			payload: buildContextPayload({ mode: "clean", task }),
			route: { model, provider, thinking: "medium" },
			parentSessionId: "public-summary",
			parentGeneration: 1,
		});
		await arrived.promise;
		assert.ok(handle.trySteer);
		const withdraw = new AbortController();
		const cancelled = handle.trySteer("WITHDRAW_STEERING", withdraw.signal);
		withdraw.abort();
		assert.equal(await cancelled, false);
		release.resolve();
		await duringTool.promise;
		const consumed = handle.trySteer("APPLY_STEERING", new AbortController().signal);
		await afterTool.promise;
		assert.ok(events.some((e) => e.type === "tool" && e.tool.name === "bash" && e.tool.state === "ok"));
		assert.match(requests[1], /TOOL_COMPLETED[\s\S]+APPLY_STEERING/);
		assert.equal(await consumed, true);
		const continued = handle.trySteer("SHOW_UNITS", new AbortController().signal);
		releaseReply.resolve();
		assert.equal(await continued, true);
		await idle;
		assert.equal(requests.length, 3);
		assert.equal(requests[2].split("SHOW_UNITS").length, 2);
		assert.ok(events.some((e) => e.type === "assistant_progress" && e.text.includes("Intermediate result")));
		assert.equal(requests[1].split("APPLY_STEERING").length, 2);
		assert.doesNotMatch(requests[1], /WITHDRAW_STEERING/);
		assert.equal(events.filter((e) => e.type === "status" && e.status === "idle").length, 1);
		assert.ok(events.some((e) => e.type === "assistant_progress" && e.text.includes("Inspecting local notes")));
		const contexts = events.filter((e) => e.type === "assistant_progress" && e.questionContext);
		assert.equal(contexts.length, 1);
		assert.match(JSON.stringify(contexts), /Inspecting local notes/);
		assert.doesNotMatch(JSON.stringify(contexts), /ABCDEF123456|Which sample|PRIVATE_|streaming/);
		assert.ok(events.some((e) => e.type === "status" && e.discussionText?.endsWith("TAIL_VISIBLE")));
		assert.ok(
			events.some((e) => e.type === "tool" && e.tool.name === "ls" && e.tool.displayOutput?.includes("units.txt")),
		);
		assert.ok(
			events.some(
				(e) =>
					e.type === "tool" &&
					e.tool.name === "read" &&
					e.tool.displayOutput?.includes("Public calibration") &&
					e.tool.displayOutput.includes("final value"),
			),
		);
		assert.doesNotMatch(JSON.stringify(events), /PRIVATE_|ABCDEF123456|\\u001b/);
		const completed = events.flatMap((e) => (e.type === "tool" && e.tool.state === "ok" ? [e.tool] : []));
		assert.ok(completed.some((tool) => tool.name === "ls" && tool.displayOutput?.includes("paper.md")));
		assert.ok(completed.some((tool) => tool.name === "read" && tool.displayOutput?.includes("Flux 2.1 mV")));
		assert.ok(completed.some((tool) => tool.name === "grep" && tool.displayOutput?.includes("Flux 2.1 mV")));
		assert.ok(
			events.some((e) => e.type === "tool" && e.tool.id === 6 && e.tool.previewHidden && !e.tool.displayOutput),
		);
		const transcript = new AgentActivity();
		for (const e of events) {
			if (e.type === "tool") transcript.push(e.tool);
			if (e.type === "thinking") transcript.push(e.thinking);
		}
		initTheme("dark", false);
		const live = createActivityTranscript({} as never)
			.rows(transcript.rows(), { alias: "discuss-1", status: "running" }, 64)
			.map((row) => row.line)
			.join("\n");
		assert.match(stripVTControlCharacters(live), /● Thinking · [0-9.]+m?s/);
		assert.match(live, /● Read ▸[^\n]*\n Flux 2.1 mV/);
		assert.match(live, /● Grep ▸[^\n]*\n paper.md:1: Flux 2.1 mV/);
		assert.match(live, /Preview hidden/);
		assert.doesNotMatch(JSON.stringify(transcript.checkpoint()), /Flux 2.1 mV|Check units/);
		const row = activity.rows()[0];
		const summary = row?.thinkingCard?.publicSummary;
		assert.ok(summary?.startsWith("Check units") && summary.length <= 1024 && summary.endsWith("[truncated]"));
		assert.ok(row.thinkingCard);
		assert.equal(row.thinkingCard.open, false);
		activity.toggle(row.thinkingCard.process.id);
		activity.toggle(row.toolId);
		assert.equal(activity.rows()[0].thinkingCard?.open, true);
		initTheme("dark", false);
		const theme = loadThemeFromPath(
			fileURLToPath(new URL("../../coding-agent/src/modes/interactive/theme/dark.json", import.meta.url)),
		);
		const visible = createActivityTranscript(theme).rows(activity.rows(), { alias: "discuss-1", status: "idle" }, 64);
		assert.ok(visible.some((row) => row.line.includes("Check units")));
		assert.ok(
			visible
				.map((row) => stripVTControlCharacters(row.line))
				.join("")
				.split("x").length > 1750,
		);
		activity.toggle();
		assert.equal(activity.rows()[0].thinkingCard?.open, false);
		assert.deepEqual(activity.checkpoint(), [{ thinking: { count: 1, state: "ok" } }]);

		await handle.send("Next calculation", "followup");
		await blocked.promise;
		const interrupted = handle.trySteer("UNDELIVERED_STEERING", new AbortController().signal);
		await handle.send("", "interrupt");
		await aborted.promise;
		assert.equal(await interrupted, false);
		assert.equal(requests.length, 4);
	},
);

test("Only a working-directory LS may expose the exact PhysGo/ root marker", () => {
	const items = [
		"PhysGo/",
		"physgo/",
		"PHysGo/",
		"Documents/",
		"PhysGo/private/",
		"./PhysGo/",
		"PhysGo",
		"README.md",
		"auth.md",
		"私人/",
	];
	const project = (name: string, workingDirectory?: boolean) =>
		agentToolObservation({ name, id: 1, items, state: "ok", workingDirectory })?.items;
	assert.deepEqual(project("ls", true), ["PhysGo/", "README.md"]);
	assert.deepEqual(project("ls"), ["README.md"]);
	assert.deepEqual(project("ls", false), ["README.md"]);
	assert.deepEqual(project("find", true), ["README.md"]);
	assert.equal(project("read", true), undefined);
});

test("Return cards survive all assistant prefixes, recovered messages and typed direct replies", () => {
	const envelope = {
		status: "completed",
		task_mode: "evidence",
		verdict: "pass",
		summary: "checked",
		evidence: ["proof.ts:1"],
	};
	const body = JSON.stringify({ physgo_return: envelope });
	for (const prefix of ["idle · ", "worker-2 · ", "discuss-3 · ", "failed · ", ""]) {
		const lines = new AgentActivity();
		lines.push(`${prefix}reply\n${body}`, "assistant");
		const restored = new AgentActivity();
		for (const line of lines.checkpoint())
			if ("text" in line && typeof line.text === "string") restored.push(line.text, line.speaker);
		for (const current of [lines, restored]) {
			const card = current.rows()[0]?.returnCard;
			assert.equal(card?.detail, "completed · evidence · pass", prefix);
			assert.equal(card.prose, "reply");
			assert.equal(card.failed, prefix === "failed · ");
			assert.equal(card.open, false);
			current.toggle(card.id);
			assert.ok(current.rows()[0]?.returnCard?.open);
			assert.match(card.fields, /proof\.ts/);
		}
	}
	const lines = new AgentActivity();
	lines.push(`idle · ${JSON.stringify(envelope)}`, "assistant");
	lines.push(`idle · ${body}`, "user");
	lines.push('idle · {"status":"ok","verdict":"pass"}', "assistant");
	assert.equal(lines.rows()[0]?.returnCard?.detail, "completed · evidence · pass");
	assert(!lines.rows()[1]?.returnCard && !lines.rows()[2]?.returnCard);
});
