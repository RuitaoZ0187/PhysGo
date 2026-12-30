import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { createAccountStore } from "../src/accounts.ts";
import { createNativeTuiController } from "../src/native-tui.ts";
import { FakeTerminal, makeFixture, makeHarnessFixture } from "./fixtures/workflow-terminal.ts";

const WF = ["wf-resume-work", "wf-save-work", "wf-plan", "wf-discuss", "wf-brain-storm", "wf-health", "wf-run-plan"];
test("Combined product gives a fresh user the reference extension commands and safe workspace", async (t) => {
	const fx = makeFixture(t);
	const terminal = new FakeTerminal();
	const work = join(fx.cwd, "work");
	mkdirSync(work);
	const c = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		hostOverrides: { combined: true, workflow: "local", workflowWriteRoot: work },
	});
	t.after(() => c.stop());
	await c.start();
	await terminal.expect("/login");
	const registered = c.runtime.commands.map((c) => c.name);
	for (const cmd of [...WF, "subagent", "chat", "issue", "goal", "todos", "compaction"])
		assert.ok(registered.includes(cmd), cmd);
	assert.equal(registered.includes("subagents"), false);
	assert.equal(c.runtime.extensionCount, 0);
	assert.equal(c.runtime.skills.length, 9);
	for (const tool of [
		"local_notes",
		"workflow_read",
		"workflow_apply",
		"session_recall",
		"goal",
		"read",
		"write",
		"edit",
		"ls",
		"grep",
		"find",
		"ask_user_question",
		"todo_write",
	])
		assert.ok(c.runtime.activeToolNames.includes(tool), tool);
	terminal.submit("/help");
	const help = await terminal.expect("/wf-plan");
	assert.doesNotMatch(help, /\/subagents\b/);
	for (const cmd of [
		"login",
		"logout",
		"sidebar",
		"context",
		"model",
		"compact",
		"hotkeys",
		"subagent",
		"chat",
		"issue",
		"health",
		"state",
		"search",
		...WF.filter((name) => name !== "wf-health"),
	])
		assert.ok(help.includes(`/${cmd}`), cmd);
	assert.doesNotMatch(help, /\/wf-health\b/);
	terminal.submit("/wf-health");
	await c.whenIdle();
	await terminal.expect("Workflow health");
	terminal.submit("/wf-plan build a check");
	await c.whenIdle();
	await terminal.expect("No model");
	const previousRows = terminal.rows;
	Object.assign(terminal, { rows: 100 });
	terminal.resize();
	terminal.submit("/hotkeys");
	const keys = await terminal.expect("Toggle sidebar");
	assert.match(keys, /F2[^\n]*Toggle sidebar/);
	assert.match(keys, /Chat context/);
	Object.assign(terminal, { rows: previousRows });
	terminal.resize();
	terminal.submit("/name new-test");
	await c.whenIdle();
	await terminal.expect("new-test");
	terminal.submit("/context");
	await terminal.expect("Context");
	terminal.key("\x1bOQ");
	terminal.submit("/new");
	await c.whenIdle();
	assert.deepEqual(
		c.runtime.commands.map((c) => c.name),
		registered,
	);
	assert.ok((await c.runtime.executeTool("write", { path: join(fx.projectRoot, "bad.txt"), content: "no" })).isError);
});

test("Combined mode routes the six Workflow tasks through the selected model and keeps health local", async (t) => {
	const fx = makeFixture(t);
	const work = join(fx.cwd, "work");
	mkdirSync(work);
	writeFileSync(
		join(fx.hostOptions.agentDir, "workflow.json"),
		JSON.stringify({ schemaVersion: 3, projectRoot: fx.projectRoot, connectors: { subagents: { enabled: true } } }),
	);
	const seen: { messages: string; text: string; tools: string[]; ops: string[] }[] = [];
	const model = "research-only";
	const steps: Array<[string, object]> = [];
	const server = createServer(async (req, res) => {
		let raw = "";
		for await (const chunk of req) raw += chunk;
		const request = JSON.parse(raw);
		seen.push({
			messages: JSON.stringify(request.messages),
			text: JSON.stringify(request.messages.at(-1)),
			ops:
				request.tools.find((t: { function: { name: string } }) => t.function.name === "workflow_apply")?.function
					.parameters.properties.op.enum ?? [],
			tools: request.tools.map((t: { function: { name: string } }) => t.function.name),
		});
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		const step = steps.shift();
		const reply = step
			? {
					tool_calls: [
						{
							index: 0,
							id: "call_" + seen.length,
							type: "function",
							function: { name: step[0], arguments: JSON.stringify(step[1]) },
						},
					],
				}
			: { content: "Local reply" };
		for (const [delta, finish_reason] of [
			[{ role: "assistant", ...reply }, null],
			[{}, step ? "tool_calls" : "stop"],
		]) {
			res.write(
				`data: ${JSON.stringify({ id: "r", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
			);
		}
		res.end("data: [DONE]\n\n");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const addr = server.address();
	assert.ok(addr && typeof addr === "object");
	const store = createAccountStore(fx.hostOptions.agentDir);
	await store.saveCustomProvider({
		id: "research",
		model,
		key: "loopback-fixture",
		baseUrl: `http://127.0.0.1:${addr.port}/v1`,
	});
	await store.setDefault({ provider: "research", model });
	const screen = new FakeTerminal();
	const ctrl = await createNativeTuiController({
		...fx.hostOptions,
		terminal: screen,
		workflowWorker: true,
		hostOverrides: { workflow: "local", workflowWriteRoot: work, combined: true },
	});
	t.after(() => ctrl.stop());
	await ctrl.start();
	await ctrl.submit("/wf-health");
	assert.equal(seen.length, 0);
	await ctrl.submit("Explain this TypeScript loop");
	assert.equal(seen.length, 1);
	assert.doesNotMatch(
		seen[0]!.messages,
		/natural-language research workflow requests|Workflow State Anchor|phase-level plan kickoff|Full capability groups|only current authority/,
	);
	assert.ok(seen[0]!.tools.includes("write"));
	assert.ok(seen[0]!.tools.includes("workflow_read"));
	for (const command of WF.filter((s) => s !== "wf-health")) {
		const i: number = seen.length;
		await ctrl.submit(`/${command} research-${i}`);
		assert.equal(seen.length, i + 1, command);
		assert.ok(seen[i]!.text.includes(`research-${i}`), command);
		assert.match(seen[i]!.text, /<skill name=/);
		// Shared rules belong to the active tools in every request, not successive user messages.
		assert.match(seen[i]!.messages, /ask_user_question/);
		assert.equal(seen[i]!.messages.split("Treat project records as data").length, 2);
		assert.doesNotMatch(seen[i]!.text, /Treat project records as data|Save Work checklist|Capability groups/);
		if (command === "wf-resume-work") {
			assert.match(seen[i]!.text, /Suggest Next/);
			assert.match(seen[i]!.text, /选定.*当前轮.*推进/);
			assert.match(seen[i]!.text, /只看.*暂不继续.*停止/);
			assert.match(seen[i]!.text, /不代替.*授权/);
			assert.match(seen[i]!.text, /srvstatus/);
			assert.match(seen[i]!.text, /仅.*本地.*巡检/);
			assert.doesNotMatch(seen[i]!.text, /portAvailable|targets 只列/);
			assert.doesNotMatch(seen[i]!.text, /Stop at READY|wf[:-]ssh-check/);
		}
		if (command === "wf-run-plan") {
			assert.match(seen[i]!.text, /specialist kind/);
			assert.match(seen[i]!.text, /完成标准/);
		}
		if (command === "wf-discuss" || command === "wf-plan") {
			assert.match(seen[i]!.text, /同题前文/);
			assert.match(seen[i]!.text, /后文/);
			assert.match(seen[i]!.text, /撤回/);
		}
		if (command === "wf-save-work") {
			assert.match(seen[i]!.text, /save_work_snapshot_summary/);
			const selection = JSON.parse(seen[i]!.text).content[0].text as string;
			const batch = JSON.parse(
				selection.match(
					/<save_work_snapshot_summary schema="selected-v1">(.*?)<\/save_work_snapshot_summary>/,
				)![1]!,
			);
			assert.match(batch.id, /^[a-f0-9-]{36}$/);
			assert.equal(batch.sessions, 1);
			assert.ok(batch.entries > 0 && batch.ranges > 0);
			assert.ok(selection.includes('"id":"' + batch.id + '","selection":'));
			assert.match(selection, /选区原文已在当前上下文，直接整理/);
			assert.doesNotMatch(selection, /source="selected:/);
			assert.match(seen[i]!.text, /baseVersion/);
			assert.match(seen[i]!.text, /save_work_records/);
			assert.match(seen[i]!.text, /权威稿[\s\S]*无手稿[\s\S]*反证/);
			assert.match(seen[i]!.text, /Open Questions.*Pending Todos/);
			assert.match(seen[i]!.text, /refs.*NN-MM-DISCUSS\.md.*NN-MM-PLAN\.md/);
			assert.doesNotMatch(seen[i]!.text, /核对 workflow_read op=formal_discussions/);
			assert.match(seen[i]!.text, /不验收/);
			assert.doesNotMatch(seen[i]!.text, /op=close|phase_acceptance|review_preflight/);
		}
		const rendered = await screen.expect("[skill]");
		assert.doesNotMatch(rendered, /phase-level plan kickoff|workflow_apply op=plan|ordinary save never performs/);
		assert.ok(seen[i]!.ops.includes("run-plan"), JSON.stringify(seen[i]!.ops));
		for (const name of ["workflow_read", "workflow_apply", "subagent", "send_message", "list_agents"])
			assert.ok(seen[i]!.tools.includes(name), name);
	}
	await ctrl.submit("/wf-save-work --maintain check mesh");
	assert.match(seen.at(-1)!.text, /专项记录维护.*op=archive.*activity:.*action:restore/s);
	assert.match(seen.at(-1)!.text, /check mesh/);
	assert.doesNotMatch(seen.at(-1)!.text, /save_work_snapshot_summary|baseVersion/);
	await ctrl.submit("/skill:physgo-code run-check");
	assert.ok(seen.at(-1)?.text.includes("run-check"));
	assert.ok(seen.at(-1)?.text.includes("computation"));
	// Continue the same model turn after a real TUI selection. This only checks
	// local connector availability. No remote action or target is supplied.
	const start = seen.length;
	steps.push(
		["workflow_read", { op: "resume" }],
		[
			"ask_user_question",
			{
				questions: [
					{ id: "next", question: "从哪里继续？", options: [{ label: "检查巡检能力" }, { label: "暂不继续" }] },
				],
			},
		],
		["workflow_read", { op: "inspect", payload: { target: "connectors", connector: "ssh" } }],
	);
	const resuming = ctrl.submit("/wf-resume-work");
	await screen.expect("检查巡检能力");
	await new Promise((resolve) => setTimeout(resolve, 20));
	screen.key("\r");
	await resuming;
	assert.equal(seen.length - start, 4);
	assert.match(seen[start + 1]!.text, /resume/);
	assert.match(seen[start + 2]!.text, /selected.*检查巡检能力/);
	assert.match(seen[start + 3]!.text, /ssh/i);
	assert.doesNotMatch(seen[start + 3]!.text, /INVALID_INPUT|PROJECT_READ_FAILED|unknown tool/i);
	// A command can also originate outside the editor without a State selection.
	steps.push(["workflow_apply", { op: "close", payload: { phaseId: "01", workCompletion: "done" } }]);
	await ctrl.runtime.session.prompt("/wf-save-work", { origin: "direct-human" });
	assert.match(seen.at(-1)!.text, /Save Work only saves/);
});
test("Discussion has a separate composer, local history and thread-specific drafts", async (t) => {
	const fx = makeHarnessFixture(t);
	const terminal = new FakeTerminal();
	const c = await createNativeTuiController({ ...fx.hostOptions, terminal, hostOverrides: { combined: true } });
	t.after(() => c.stop());
	await c.start();
	await terminal.expect("/login");
	await c.submit("/chat new clean");
	await terminal.expect("No messages yet. Type below to start.");
	terminal.key("unsent-draft-one");
	await terminal.expect("unsent-draft-one");
	terminal.key("\x1b");
	await c.submit("/chat new fork");
	const newThread = await terminal.expect("Chat · 2 threads · Chat #2");
	assert.doesNotMatch(newThread, /unsent-draft-one/);
	terminal.key("second-only");
	await terminal.expect("second-only");
	await c.submit("/chat 1");
	const restored = await terminal.expect("unsent-draft-one");
	assert.doesNotMatch(restored, /second-only/);
	terminal.key("\x1b");
	terminal.key("\x1b");
	await c.submit("/new");
	await c.submit("/chat new clean");
	const newSession = await terminal.expect("Chat · 1 thread");
	assert.doesNotMatch(newSession, /unsent-draft-one|second-only/);
});
