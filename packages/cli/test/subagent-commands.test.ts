import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { fauxProvider, InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { ModelRuntime, type Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import type { SubagentHostEvent, SubagentHostStartRequest } from "@physgo/subagents";
import { createRuntimeHost, type RuntimeHostOptions } from "../src/host.ts";
import { createAgentSection } from "../src/interactive/agent-panel.ts";
import { createDiscussionViewport } from "../src/interactive/discussion-editor.ts";
import { createDiscussionSection } from "../src/interactive/discussion-section.ts";
import { organizeHistory } from "../src/save-work-workers.ts";
import { createSubagentProcessHost } from "../src/subagent-host.ts";
import { buildWorkerPrompt, validateWorkerStartRequest } from "../src/subagent-worker-state.ts";

async function fixture(t: TestContext, extra: Partial<RuntimeHostOptions> = {}) {
	const root = mkdtempSync(join(tmpdir(), "discuss-test-"));
	const [agentDir, homeDir, tmpDir, cwd] = ["agent", "home", "tmp", "workspace"].map((n) => join(root, n));
	for (const dir of [agentDir, homeDir, tmpDir, cwd]) mkdirSync(dir);
	let event: (e: SubagentHostEvent) => void = () => {};
	const requests: SubagentHostStartRequest[] = [],
		sent: string[] = [],
		stopped: string[] = [],
		notes: string[] = [];
	const host = await createRuntimeHost({
		agentDir,
		cwd,
		homeDir,
		tmpDir,
		productTools: true,
		env: { HOME: homeDir, TMPDIR: tmpDir },
		probeSandbox: () => ({ ok: false, message: "not available" }),
		subagentHost: {
			onEvent(fn) {
				event = fn;
				return () => {};
			},
			async spawn(req) {
				requests.push(req);
				return {
					alias: req.alias,
					async send(msg) {
						sent.push(msg);
					},
					async stop() {
						stopped.push(req.alias);
					},
				};
			},
		},
		...extra,
	});
	host.runtime.events.subscribe((e) => {
		if (e.type === "command_notice") notes.push(e.message);
	});
	t.after(async () => {
		await host.dispose();
		rmSync(root, { recursive: true, force: true });
	});
	return {
		host,
		requests,
		sent,
		stopped,
		notes,
		agentDir,
		emit: (e: SubagentHostEvent) => event(e),
		command: (s: string) => host.runtime.session.prompt(s, { origin: "direct-human" }),
	};
}

test("Save Work schedules clean history workers, keeps full reports and cancels only its own batch", async (t) => {
	const wakes: string[] = [];
	const f = await fixture(t, {
		notificationPort: {
			notify(message) {
				wakes.push(message.content);
			},
		},
	});
	const panel = f.host.agentsPanel!;
	const runtime = f.host.runtime;
	const tick = () => new Promise((resolve) => setImmediate(resolve));
	const { limit } = panel.overview();
	const jobs = Array.from({ length: limit + 1 }, (_, i) => ({
		session: String(i),
		prompt: "Inspect historic branch " + i,
	}));
	const batch = organizeHistory(runtime, panel, jobs, new AbortController().signal);
	await tick();
	assert.equal(f.requests.length, limit);
	const report = "Evidence ".repeat(2500) + "END";
	const finish = (i: number, summary: string) =>
		f.emit({ type: "status", alias: f.requests[i].alias, status: "idle", terminal: "completed", summary });
	finish(0, report);
	await tick();
	assert.equal(f.requests.length, jobs.length);
	assert.equal(new Set(f.requests.map((req) => req.label)).size, jobs.length);
	for (const req of f.requests) {
		assert.equal(req.role, "worker");
		assert.equal(req.contextMode, "clean");
		assert.match(req.label!, /^save-work-/);
	}
	f.emit({ type: "status", alias: f.requests[1].alias, status: "failed", summary: "no material" });
	for (let i = 2; i < jobs.length; i++) finish(i, jobs[i].prompt);
	const deliveries = await batch;
	assert.equal(deliveries[0].report, report);
	assert.equal(deliveries[1].error, "no material");
	assert.equal(deliveries.at(-1)?.report, jobs.at(-1)?.prompt);
	assert.equal(wakes.length, 0);
	const manual = await runtime.executeTool("subagent", {
		role: "worker",
		task_mode: "evidence",
		context_mode: "clean",
		label: "save-work-unregistered",
		task: "manual",
	});
	assert.notEqual(manual.isError, true);
	const abort = new AbortController();
	const next = organizeHistory(runtime, panel, jobs, abort.signal);
	await tick();
	abort.abort();
	assert.ok((await next).every((r) => r.error));
	assert.equal(f.stopped.length, limit - 1);
	assert.equal(f.requests.length, jobs.length + limit);
	assert.equal(panel.overview().running, 1);
	finish(jobs.length, "manual done");
	await tick();
	assert.equal(wakes.length, 1);
});

test("Product discussion opens a real leaf, routes follow-ups and manages focused threads", async (t) => {
	const f = await fixture(t);
	assert.ok(f.host.agentsPanel);
	let updates = 0;
	const off = f.host.agentsPanel.subscribe(() => updates++);
	await f.command("/chat");
	assert.deepEqual(f.host.agentsPanel.snapshot(), { agents: [], discuss: [], focused: true });
	await f.command("/chat send no current thread");
	assert.equal(f.requests.length, 0);
	await f.command("/chat new clean");
	assert.equal(f.requests.length, 0);
	assert.ok(f.host.agentsPanel.snapshot().focused);
	await f.command("/chat send test discussion");
	const first = f.requests[0];
	assert.equal(first.role, "discuss");
	assert.equal(first.alias, "discuss-1");
	assert.equal(first.taskMode, "evidence");
	assert.equal(validateWorkerStartRequest(first).error, undefined);
	assert.doesNotMatch(buildWorkerPrompt(first, "test", []), /physgo_return/);
	assert.match(first.payload.pack, /test discussion/);
	f.emit({ type: "status", alias: first.alias, status: "idle", summary: "response text" });
	assert.match(f.host.agentsPanel.snapshot().discuss.join(" "), /Chat #1 · response text/);
	assert.doesNotMatch(JSON.stringify(Object.values(f.host.agentsPanel.snapshot())), /discuss-1/);
	assert.match(f.host.agentsPanel.injection()!.content, /response text/);
	f.host.agentsPanel.toggleContext();
	assert.match(f.host.agentsPanel.snapshot().discuss.join(" "), /Chat context/);
	assert.equal(f.host.agentsPanel.back(), true);
	await f.command("/chat send follow up");
	assert.equal(f.host.agentsPanel.injection(), undefined);
	assert.deepEqual(f.sent, ["follow up"]);
	await f.command("/chat new fork");
	await f.command("/chat send different thread");
	assert.equal(f.requests[1].contextMode, "fork");
	await f.command("/chat");
	assert.ok(f.host.agentsPanel.move(-1));
	assert.equal(f.host.agentsPanel.selection(), "discuss-1");
	await f.command("/chat 1");
	assert.match(f.host.agentsPanel.snapshot().discuss.join(" "), /response text/);
	f.host.agentsPanel.blur();
	assert.equal(f.host.agentsPanel.snapshot().focused, false);
	assert.ok(updates > 2);
	off();
	await f.command("/chat close");
	assert.deepEqual(f.stopped, ["discuss-1"]);
});

test("Product agent manager updates persisted routes, lists and stops live agents", async (t) => {
	const f = await fixture(t);
	assert.ok(f.host.agentsPanel);
	await f.command("/subagent route reviewer test example low");
	assert.equal(JSON.parse(readFileSync(join(f.agentDir, "subagents.json"), "utf8")).roles.reviewer.model, "example");
	await f.command("/subagent start reviewer inspect this");
	assert.equal(f.requests[0].route.model, "example");
	const at = f.notes.length;
	await f.command("/subagent list");
	assert.doesNotMatch(f.notes.slice(at).join(" "), /reviewer · test\/example · low/);
	assert.match(f.notes.slice(at).join(" "), /reviewer-1/);
	await f.command("/subagent send reviewer-1 another task");
	assert.deepEqual(f.sent, ["another task"]);
	await f.command("/subagent stop reviewer-1");
	assert.deepEqual(f.stopped, ["reviewer-1"]);
	assert.match(f.host.agentsPanel.snapshot().agents.join(" "), /offline/);
});

test("Combined Workflow allows discussion and full-capability subagents, old mode remains closed", async (t) => {
	const f = await fixture(t, { combined: true, workflow: "local" });
	assert.ok(f.host.agentsPanel);
	assert.ok(f.host.runtime.activeToolNames.includes("subagent"));
	const input = { role: "worker", task_mode: "artifact", context_mode: "clean", task: "change project" };
	assert.notEqual((await f.host.runtime.executeTool("subagent", input)).isError, true);
	assert.equal(f.requests.length, 1);
	assert.equal(f.requests[0].taskMode, "artifact");
	await f.command("/chat new");
	await f.command("/chat hello");
	assert.equal(f.requests[1].role, "discuss");
	assert.notEqual((await f.host.runtime.executeTool("subagent", { ...input, task_mode: "evidence" })).isError, true);
	assert.equal(f.requests[2].taskMode, "evidence");
	const old = await fixture(t, { workflow: "local" });
	assert.equal(old.host.agentsPanel, undefined);
	assert.ok(!old.host.runtime.commands.some((c) => c.name === "chat"));
});

test("Interactive /subagent changes concurrency, shows agents and saves a selected role", async (t) => {
	const choices = [1, 0, 0, 3, 0, 0, 2, 0, 0];
	const menus: string[][] = [];
	const f = await fixture(t, {
		agentSelect: async (_title, rows) => {
			menus.push(rows);
			return choices.shift();
		},
	});
	await f.command("/subagent");
	const file = join(f.agentDir, "subagents.json");
	assert.equal(JSON.parse(readFileSync(file, "utf8")).limits.maxRunning, 1);
	await f.command("/subagent");
	assert.equal(JSON.parse(readFileSync(file, "utf8")).roles.discuss.thinking, "off");
	await f.command("/subagent start reviewer check");
	await f.command("/subagent");
	assert.ok(menus.flat().some((row) => row.includes("reviewer-1")));
	assert.deepEqual(f.stopped, ["reviewer-1"]);
});

test("An actual isolated discussion worker can write workspace files and continues the same conversation", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "discuss-child-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const [agentDir, homeDir, tmpDir, cwd] = ["agent", "home", "tmp", "workspace"].map((n) => join(root, n));
	for (const dir of [agentDir, homeDir, tmpDir, cwd]) mkdirSync(dir);
	writeFileSync(join(cwd, "README.md"), "unshared test body");
	writeFileSync(join(cwd, "private-key.txt"), "dummy");
	mkdirSync(join(cwd, "private-folder"));
	const workerEntry = join(root, "worker.mjs");
	const source = `
 import {InMemoryCredentialStore,InMemoryModelsStore, fauxAssistantMessage, fauxToolCall, fauxProvider} from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai"))};
 import {ModelRuntime} from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-coding-agent"))};
 import {createWorkerRuntime,runSubagentWorker} from ${JSON.stringify(import.meta.resolve("../src/subagent-worker.ts"))};
 const runtime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsStore:new InMemoryModelsStore(),modelsPath:null,allowModelNetwork:false});
 const faux=fauxProvider({models:[{id:"test",contextWindow:128000,maxTokens:4096}]});
 faux.setResponses([
 fauxAssistantMessage([fauxToolCall("ls",{path:"."},{id:"listing"})],{stopReason:"toolUse"}),
 fauxAssistantMessage([fauxToolCall("ls",{path:"private-folder"},{id:"empty-listing"})],{stopReason:"toolUse"}),
 fauxAssistantMessage([fauxToolCall("read",{path:"README.md"},{id:"read-doc"})],{stopReason:"toolUse"}),
 fauxAssistantMessage([fauxToolCall("write",{path:"project.txt",content:"unsafe"},{id:"write-test"})],{stopReason:"toolUse"}),
 (ctx)=>fauxAssistantMessage(ctx.messages.some(m=>m.role==="toolResult"&&m.toolCallId==="write-test"&&!m.isError)?"write allowed confirmed":"unexpected result"),
 (ctx)=>fauxAssistantMessage(JSON.stringify(ctx.messages).includes("write allowed confirmed")?"history confirmed":"missing history")
 ]);
 runtime.registerNativeProvider(faux.provider);
 runSubagentWorker({createRuntime:req=>createWorkerRuntime(req,runtime)});
 `;
	writeFileSync(workerEntry, source);
	const subagentHost = createSubagentProcessHost({ workspace: cwd, homeDir, agentDir, tmpDir, workerEntry });
	const f = await fixture(t, { subagentHost, combined: true, workflow: "local" });
	await f.command("/subagent route discuss faux test off");
	await f.command("/chat new");
	for (const answer of ["write allowed confirmed", "history confirmed"]) {
		await f.command("/chat send hello");
		const deadline = Date.now() + 6000;
		while (!f.host.agentsPanel?.snapshot().discuss.join(" ").includes(answer) && Date.now() < deadline)
			await new Promise((r) => setTimeout(r, 20));
		assert.match(f.host.agentsPanel?.snapshot().discuss.join(" ") ?? "", new RegExp(answer));
	}
	assert.equal(existsSync(join(cwd, "project.txt")), true);
	assert.equal(readFileSync(join(cwd, "project.txt"), "utf8"), "unsafe");
	assert.match(f.host.agentsPanel?.snapshot().discuss.join(" ") ?? "", /write.*ok/);
	const panel = f.host.agentsPanel!;
	const theme = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s, bold: (s: string) => s } as Theme;
	const section = createDiscussionSection(
		theme,
		() => panel,
		createDiscussionViewport(),
		() => ["draft"],
		() => true,
		() => {},
		undefined,
		() => 0.2,
		() => {},
	);
	const screen = { theme, width: 70, height: 48, focused: true };
	const render = () => section.render(screen);
	const frame = () => stripVTControlCharacters(render().join("\n"));
	const click = (label: string) => {
		const row = render().findIndex((line) => line.includes(label));
		assert.ok(row > 0);
		section.handleClick?.({ row, x: 4 }, screen);
	};
	assert.match(frame(), /● Process · tools 4/);
	assert.doesNotMatch(frame(), /LS|#1 ls|README/);
	click("● Process");
	assert.match(frame(), /● LS\(\.\)[^\n]*\n └ 3 entries/);
	assert.doesNotMatch(frame(), /README|private-folder|private-key/);
	click("● LS(.)");
	assert.match(frame(), /README.md/);
	click("● Process");
	assert.doesNotMatch(frame(), /LS|README/);
	panel.toggleTools("discuss-1");
	assert.match(frame(), /● LS +│\n └ Empty[^\n]*\n +\(empty directory\)/);
	assert.equal(frame().split("LS(.)").length, 2);
	assert.doesNotMatch(frame(), /private-folder|private-key|unsafe|unshared test body/);
	const inspected = panel.snapshot().discuss.join(" ");
	assert.match(inspected, /ls.*ok.*README.md.*read.*ok.*18 chars/);
	assert.doesNotMatch(inspected, /unshared test body|private-key|unsafe/);
	assert.doesNotMatch(panel.injection()?.content ?? "", /README.md|18 chars/);
	assert.doesNotMatch(f.host.agentsPanel?.injection()?.content ?? "", /unshared test body|private-key|unsafe/);
	f.host.agentsPanel?.toggleContext();
	assert.match(f.host.agentsPanel?.snapshot().discuss.join(" ") ?? "", /128000 tokens/);
	await f.command("/chat close");
});

test("Selected Pi default model retains the original per-role reasoning settings without a profile", async (t) => {
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsStore: new InMemoryModelsStore(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	const fake = fauxProvider({ models: [{ id: "deepseek-v4.1-flash", contextWindow: 32768, maxTokens: 4096 }] });
	modelRuntime.registerNativeProvider(fake.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	const base = modelRuntime.getModel("faux", "deepseek-v4.1-flash");
	assert.ok(base);
	const model = { ...base, provider: "opencode-go" };
	const lookup = modelRuntime.getModel.bind(modelRuntime);
	t.mock.method(modelRuntime, "getModel", (p: string, id: string) =>
		p === model.provider && id === model.id ? model : lookup(p, id),
	);
	const f = await fixture(t, { workflow: "local", combined: true, session: { model, modelRuntime } });
	await f.command("/chat new");
	await f.command("/chat test");
	assert.deepEqual(f.requests[0].route, { provider: model.provider, model: model.id, thinking: "high" });
});

test("Combined mode starts on the selected model and persisted routes take precedence", async (t) => {
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsStore: new InMemoryModelsStore(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	const fake = fauxProvider({ models: [{ id: "selected", contextWindow: 32768, maxTokens: 4096 }] });
	modelRuntime.registerNativeProvider(fake.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	const model = modelRuntime.getModel("faux", "selected");
	assert.ok(model);
	const options = { workflow: "local", combined: true, session: { model, modelRuntime } } as const;
	const f = await fixture(t, options);
	await f.command("/chat new");
	await f.command("/chat hello");
	assert.equal(f.requests[0].route.provider, "faux");
	assert.equal(f.requests[0].route.model, "selected");
	await f.command("/subagent route discuss local fixed high");
	const next = await fixture(t, { ...options, agentDir: f.agentDir });
	await next.command("/chat new");
	await next.command("/chat another");
	assert.deepEqual(next.requests[0].route, { provider: "local", model: "fixed", thinking: "high" });
});

test("Agent sidebar exposes only managed agents, routes interrupt and follow-ups through the runtime", async (t) => {
	const f = await fixture(t);
	const panel = f.host.agentsPanel!;
	await f.command("/chat new");
	await f.command("/subagent start reviewer inspect this");
	const name = "reviewer-1";
	assert.deepEqual(
		panel.overview().agents.map((a) => a.alias),
		[name],
	);
	assert.match(panel.activity(name).join(" "), /inspect this/);
	await panel.send(name, "", "interrupt");
	assert.deepEqual(f.sent, [""]);
	f.emit({ alias: name, type: "message", message: "Progress\x1b[2J" });
	f.emit({ alias: name, type: "status", status: "idle", summary: "Completed" });
	assert.doesNotMatch(panel.activity(name).join(" "), /\x1b/);
	assert.match(panel.activity(name).join(" "), /Progress.*Completed/);
	await assert.rejects(panel.send(name, "", "interrupt"));
	await assert.rejects(panel.send("discuss-1", "test", "followup"));
	await panel.send(name, "Check second item", "followup");
	assert.deepEqual(f.sent, ["", "Check second item"]);
	assert.match(panel.activity(name).join(" "), /Check second item/);
	await f.command("/subagent stop reviewer-1");
	await assert.rejects(panel.send(name, "test", "followup"));
	assert.equal(f.sent.length, 2);
});

test("Discuss context never receives editor input and pins original route after start", async (t) => {
	const f = await fixture(t);
	const p = f.host.agentsPanel!;
	await f.command("/subagent route discuss test first low");
	await f.command("/chat new fork");
	await f.command("/chat send check");
	await f.command("/subagent route discuss test second low");
	p.toggleContext();
	assert.equal(p.activeAlias(), undefined);
	assert.match(p.snapshot().discuss.join(" "), /test\/first/);
	assert.ok(p.back());
	assert.equal(p.activeAlias(), "discuss-1");
	assert.ok(p.back());
	assert.ok(p.move(-1));
	assert.equal(p.selection(), "discuss-1");
});

test("Agent cards open detail on hit, follow keyboard selection, reply and clear on host change", async (t) => {
	const f = await fixture(t);
	await f.command("/subagent start reviewer inspect first");
	await f.command("/subagent start thinker inspect second");
	let panel = f.host.agentsPanel;
	const theme = { fg: (_: string, s: string) => s, bold: (s: string) => s } as Theme;
	const tui = { terminal: { rows: 16, columns: 120 }, requestRender() {} } as unknown as TUI;
	let wide = true;
	const ui = createAgentSection(
		tui,
		theme,
		() => panel,
		() => wide,
	);
	const screen = { width: 42, height: 10, theme, focused: true };
	const list = () => ui.section.render(screen).join("\n");
	const detail = () => ui.detail.render(76).join("\n");
	const key = (data: string) => assert.ok(ui.section.handleInput?.(data, screen));
	assert.match(list(), /reviewer-1[\s\S]*thinker-1/);
	key("j");
	assert.equal(ui.section.revealLine?.(), 10);
	key("\r");
	assert.equal(ui.visible(), true);
	assert.match(detail(), /inspect second/);
	key("\t");
	assert.match(detail(), /thinker · [^ ]+ · [^ ]+ {2}evidence · context=clean/);
	key("\x1b");
	assert.ok(ui.section.handleClick?.({ row: 3, x: 1 }, screen));
	assert.match(detail(), /inspect first/);
	key("\x1bx");
	await new Promise((r) => setImmediate(r));
	assert.deepEqual(f.sent, [""]);
	f.emit({ alias: "reviewer-1", type: "status", status: "idle", summary: "ok" });
	key("m");
	key("a");
	key("b");
	assert.match(detail(), /Reply to reviewer-1/);
	key("\r");
	await new Promise((r) => setImmediate(r));
	assert.deepEqual(f.sent, ["", "ab"]);
	wide = false;
	assert.equal(ui.visible(), true);
	assert.match(detail(), /\bab\b/);
	assert.match(panel!.activity("reviewer-1").join(" "), /Main · ab/);
	key("m");
	key("d");
	panel = undefined;
	assert.doesNotMatch(list(), /reviewer-1|Main · ab/);
	assert.ok(!ui.editing());
	assert.ok(!ui.section.handleClick?.({ row: 3, x: 1 }, screen));
});

test("Discuss viewport pages transcript without moving the draft and starts context at the top", () => {
	const viewport = createDiscussionViewport();
	const rows = ["title", "alias", "1", "2", "3", "4", "5"];
	const host = {};
	// The enclosing section now reserves the two header rows and the pinned editor.
	const transcript = rows.slice(2).map((line) => ({ line }));
	const view = (context = false, owner = host) => [
		...rows.slice(0, 2),
		...viewport.render(owner, "a", context, transcript, 2).map((row) => row.line),
		"draft",
	];
	assert.deepEqual(view().slice(2), ["4", "5", "draft"]);
	assert.ok(viewport.input("\x1b[5~", false));
	assert.deepEqual(view().slice(2), ["3", "4", "draft"]);
	assert.deepEqual(view(true).slice(2), ["1", "2", "draft"]);
	assert.ok(viewport.input("j", true));
	assert.deepEqual(view(true).slice(2), ["2", "3", "draft"]);
	assert.deepEqual(view(true, {}).slice(2), ["1", "2", "draft"]);
	assert.deepEqual(view().slice(2), ["4", "5", "draft"]);
});

test("Detail tool events stay separate from model-visible messages and expand only validated fields", async (t) => {
	const f = await fixture(t);
	await f.command("/subagent start reviewer review");
	const p = f.host.agentsPanel!;
	const theme = { fg: (_: string, s: string) => s, bold: (s: string) => s } as Theme;
	const tui = { terminal: { rows: 18, columns: 120 }, requestRender() {} } as unknown as TUI;
	const ui = createAgentSection(
		tui,
		theme,
		() => p,
		() => true,
	);
	const screen = { width: 42, height: 12, theme, focused: true };
	ui.section.render(screen);
	ui.section.handleInput?.("\r", screen);
	const alias = "reviewer-1";
	const detail = () => ui.detail.render(90).join("\n");
	const start = {
		type: "tool",
		alias,
		tool: { id: 1, name: "ls", workingDirectory: true, state: "running" },
	} as const;
	f.emit(start);
	assert.match(detail(), /● LS\(\.\)[^\n]*\n └ Running/);
	f.emit({
		...start,
		tool: {
			...start.tool,
			state: "ok",
			characters: 22,
			listingEntries: 3,
			lines: 3,
			durationMs: 12,
			items: ["README.md", ".env", "auth.json", "../escape", "untrusted\x1b[2J"],
		},
	});
	assert.match(detail(), /● LS\(\.\)[^\n]*\n └ 3 entries · 12ms/);
	assert.doesNotMatch(detail(), /README/);
	assert.ok(ui.section.handleInput?.("\x0f", screen));
	// All folds include the initial context. On this 18-row terminal the LS result is below it.
	assert.match(detail(), /PhysGo subagent task/);
	assert.ok(ui.section.handleInput?.("\x1b[1;5F", screen));
	assert.match(detail(), /README.md/);
	assert.doesNotMatch(detail(), /\.env|auth\.json|escape|untrusted/);
	const row = ui.detail.render(90).findIndex((line) => line.includes("README.md"));
	const click = { type: "click", button: "left", y: row } as Parameters<typeof ui.detail.handleMouse>[0];
	for (const type of ["press", "drag", "release"] as const)
		ui.detail.handleMouse({ ...click, type, x: 3, screenX: 3, screenY: row });
	assert.match(detail(), /README.md/);
	assert.ok(ui.detail.handleMouse(click)?.handled);
	assert.doesNotMatch(detail(), /README/);
	assert.ok(ui.section.handleInput?.("\x0f", screen));
	assert.doesNotMatch(p.snapshot().agents.join(" "), /README/);
	assert.equal(f.sent.length, 0);
	assert.ok(ui.section.handleInput?.("\x0f", screen));
	assert.doesNotMatch(detail(), /README/);
	for (let n = 0; n < 90; n++) f.emit({ type: "message", alias, message: `progress-${n}` });
	assert.match(p.activity(alias).join(" "), /progress-0 /);
	for (let n = 0; n < 250; n++) f.emit({ type: "message", alias, message: `latest-${n}` });
	assert.ok(p.activity(alias).length <= 257);
	assert.match(p.activity(alias)[0]!, /earlier messages omitted .*earlier process events omitted/);
	assert.match(p.activity(alias).at(-1) ?? "", /latest-249/);
});

test("Typed worker return transcript collapses JSON without changing raw activity; drag cannot toggle", async (t) => {
	const fixtureHost = await fixture(t);
	await fixtureHost.command("/subagent start reviewer inspect");
	const panel = fixtureHost.host.agentsPanel!;
	const alias = "reviewer-1";
	const summary =
		"Review prose\n" +
		JSON.stringify({
			physgo_return: {
				status: "completed",
				task_mode: "evidence",
				verdict: "pass",
				summary: "result",
				evidence: ["fixture-source.ts:11"],
			},
		});
	fixtureHost.emit({
		type: "status",
		alias,
		status: "idle",
		terminal: "completed",
		summary,
		outcome: { verdict: "pass", hostStatus: "completed" },
	});
	const theme = { fg: (_: string, s: string) => s, bold: (s: string) => s } as Theme;
	const tui = { terminal: { rows: 36, columns: 120 }, requestRender() {} } as unknown as TUI;
	const view = createAgentSection(
		tui,
		theme,
		() => panel,
		() => true,
	);
	const screen = { width: 42, height: 24, theme, focused: true };
	view.section.render(screen);
	view.section.handleInput?.("\r", screen);
	const lines = () => view.detail.render(78);
	assert.match(lines().join("\n"), /Review prose[\s\S]*● Return message\(completed · evidence · pass\)/);
	assert.doesNotMatch(lines().join("\n"), /fixture-source/);
	const y = lines().findIndex((line) => line.includes("Return message"));
	for (const type of ["press", "drag", "release"])
		view.detail.handleMouse({ type, button: "left", x: 8, screenX: 8, y, screenY: y } as never);
	assert.doesNotMatch(lines().join("\n"), /fixture-source/);
	view.detail.handleMouse({ type: "click", button: "left", x: 8, screenX: 8, y, screenY: y } as never);
	assert.match(lines().join("\n"), /fixture-source/);
	assert.match(lines().join("\n"), /\n {2}\{ *[│┃]?\n {4}"status": "completed",/);
	// Same allOpen rule as pi-clean detail-view. A single click left the context folded.
	assert.doesNotMatch(lines().join("\n"), /Task-Chars/);
	view.section.handleInput?.("\x0f", screen);
	assert.match(lines().join("\n"), /Task-Chars[\s\S]*fixture-source/);
	view.section.handleInput?.("\x0f", screen);
	assert.doesNotMatch(lines().join("\n"), /Task-Chars|fixture-source/);
	assert.ok(panel.activity(alias).some((line) => line.includes(summary)));
});

test("Finished worker Process folds tools and expands only the projected LS result on Ctrl+O", async (t) => {
	const f = await fixture(t);
	await f.command("/subagent start reviewer inspect");
	const alias = "reviewer-1";
	const tool = {
		id: 1,
		name: "ls",
		state: "ok",
		durationMs: 2,
		characters: 14,
		lines: 2,
		items: ["README.md", ".env", "auth.json"],
		args: { path: "private-dir" },
	} as const;
	f.emit({ type: "tool", alias, tool });
	f.emit({ type: "status", alias, status: "idle", summary: "WORKER_DONE", terminal: "completed" });
	const theme = { fg: (_: string, s: string) => s, bold: (s: string) => s } as Theme;
	const tui = { terminal: { rows: 42, columns: 120 }, requestRender() {} } as unknown as TUI;
	const view = createAgentSection(
		tui,
		theme,
		() => f.host.agentsPanel,
		() => true,
	);
	const screen = { width: 42, height: 24, theme, focused: true };
	view.section.render(screen);
	view.section.handleInput?.("\r", screen);
	const frame = () => view.detail.render(90);
	assert.match(frame().join("\n"), /● Process · tools 1 ▸ +│\n +│\n WORKER_DONE +│/);
	assert.doesNotMatch(frame().join("\n"), /LS|README|#1 ls/);
	view.section.handleInput?.("\x0f", screen);
	assert.match(frame().join("\n"), /● LS +│\n └ 14 chars · 2 lines · 2ms[\s\S]*README.md/);
	assert.doesNotMatch(frame().join("\n"), /\.env|auth\.json|private-dir/);
	view.section.handleInput?.("\x0f", screen);
	assert.doesNotMatch(frame().join("\n"), /LS|README/);
	const y = frame().findIndex((line) => line.includes("Process"));
	view.detail.handleMouse({ type: "click", button: "left", x: 5, y, screenX: 5, screenY: y } as never);
	assert.match(frame().join("\n"), /● LS/);
	assert.doesNotMatch(frame().join("\n"), /README/);
});
