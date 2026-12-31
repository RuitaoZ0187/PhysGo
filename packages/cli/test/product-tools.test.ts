import assert from "node:assert/strict";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	InMemoryCredentialStore,
	InMemoryModelsStore,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { defaultConfig } from "@physgo/subagents";
import { createAccountStore } from "../src/accounts.ts";
import { createRuntimeHost, type RuntimeHostOptions } from "../src/host.ts";
import { resolveProviderModelRuntime } from "../src/provider-config.ts";

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "product-tools-"));
	const [cwd, agentDir, homeDir, tmpDir] = ["workspace", "agent", "home", "tmp"].map((name) => join(root, name));
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir);
	const work = join(cwd, "work");
	mkdirSync(work);
	const options: RuntimeHostOptions = {
		cwd,
		agentDir,
		homeDir,
		tmpDir,
		env: { HOME: homeDir, TMPDIR: tmpDir, PI_CODING_AGENT_DIR: agentDir },
		productTools: true,
		probeSandbox: () => ({ ok: false, message: "unavailable" }),
		questionPort: {
			async ask({ requestId }) {
				return { requestId, status: "cancelled" };
			},
		},
		decisionPort: {
			async request({ requestId }) {
				return { requestId, action: "deny" };
			},
		},
	};
	t.after(() => rmSync(root, { recursive: true, force: true }));
	async function open(overrides: Partial<RuntimeHostOptions> = {}) {
		const host = await createRuntimeHost({ ...options, ...overrides });
		t.after(() => host.dispose());
		return host.runtime;
	}
	return { root, cwd, work, agentDir, options, open };
}

test("Product selects only available registered tools and keeps explicit lists strict", async (t) => {
	const fx = fixture(t);
	const runtime = await fx.open();
	const active = new Set(runtime.activeToolNames);
	assert.deepEqual(
		active,
		new Set([
			"todo_write",
			"read",
			"ls",
			"find",
			"grep",
			"write",
			"edit",
			"goal",
			"session_recall",
			"session_search",
			"ask_user_question",
			"web_search",
			"web_fetch",
			"paper_resolve",
			"paper_search",
			"paper_fetch",
		]),
	);
	for (const name of active) assert.ok(runtime.tools.some((tool) => tool.name === name));
	const limited = await fx.open({
		includeCompaction: false,
		includeGoal: false,
		includeAskUser: false,
		includeBuiltins: false,
	});
	assert.deepEqual(limited.activeToolNames, [
		"todo_write",
		"session_search",
		"web_search",
		"web_fetch",
		"paper_resolve",
		"paper_search",
		"paper_fetch",
	]);
	const noHistory = await fx.open({ includeSessionHistorySearch: false });
	assert.ok(!noHistory.activeToolNames.includes("session_search"));
	const explicit = await fx.open({ session: { tools: ["read"] } });
	assert.deepEqual(explicit.activeToolNames, ["read"]);
	await assert.rejects(fx.open({ session: { tools: ["unregistered"] } }), /INVALID_TOOL_SELECTION/);
});

test("Ls counts only returned entries, independently of a sentinel filename and truncation notice", async (t) => {
	const fx = fixture(t);
	const runtime = await fx.open();
	async function listing(limit?: number) {
		const result = await runtime.executeTool("ls", { path: "work", ...(limit ? { limit } : {}) });
		assert.notEqual(result.isError, true);
		return result;
	}
	const empty = await listing();
	assert.deepEqual(empty.details, {
		complete: true,
		reason: null,
		counts: {
			scannedEntries: 0,
			scannedFiles: 0,
			returned: 0,
			skipped: 0,
			readErrors: 0,
			skippedByReason: {},
		},
		skipped: [],
		truncated: false,
		scannedEntries: 0,
		listingEntries: 0,
	});
	writeFileSync(join(fx.work, "(no matches)"), "");
	const one = await listing();
	assert.deepEqual(one.content, empty.content);
	assert.deepEqual(one.details, {
		complete: true,
		reason: null,
		counts: {
			scannedEntries: 1,
			scannedFiles: 0,
			returned: 1,
			skipped: 0,
			readErrors: 0,
			skippedByReason: {},
		},
		skipped: [],
		truncated: false,
		scannedEntries: 1,
		listingEntries: 1,
	});
	writeFileSync(join(fx.work, "second"), "");
	const page = await listing(1);
	const pageDetails = page.details as Record<string, unknown>;
	assert.equal(pageDetails.complete, false);
	assert.equal(pageDetails.reason, "result-limit");
	assert.equal(pageDetails.truncated, true);
	assert.equal((pageDetails.counts as Record<string, unknown>).returned, 1);
	assert.equal(pageDetails.scannedEntries, 1);
	assert.equal(pageDetails.nextOffset, 1);
	assert.equal(typeof pageDetails.nextCursor, "string");
});

test("Product ls, find and grep keep workspace defaults, skip links and protect secrets", async (t) => {
	const fx = fixture(t);
	const ordinary = join(fx.work, "sample.txt");
	writeFileSync(ordinary, "first line\nEnergy 7\n");
	const external = join(fx.root, "outside.txt");
	writeFileSync(external, "Energy outside");
	symlinkSync(fx.root, join(fx.work, "alias"));
	linkSync(external, join(fx.work, "hardlink.txt"));
	const runtime = await fx.open();
	for (const [name, args, match] of [
		["ls", { path: "work" }, /sample\.txt/],
		["find", { pattern: "*.txt" }, /work\/sample\.txt/],
		["grep", { pattern: "Energy" }, /sample\.txt:2:.*Energy 7/],
	] as const) {
		const result = await runtime.executeTool(name, args);
		assert.notEqual(result.isError, true, JSON.stringify(result));
		const text = result.content.map((block) => block.text).join("");
		assert.match(text, match);
		assert.doesNotMatch(text, /hardlink|alias|outside/);
		for (const path of ["..", "work/alias", fx.agentDir, "/proc"]) {
			const resultWithPath = await runtime.executeTool(name, { ...args, path });
			const externalListingAllowed = name === "ls" && (path === ".." || path === "work/alias");
			if (externalListingAllowed) assert.notEqual(resultWithPath.isError, true, JSON.stringify(resultWithPath));
			else assert.equal(resultWithPath.isError, true, JSON.stringify(resultWithPath));
		}
	}
	assert.equal((await runtime.executeTool("grep", { pattern: "" })).isError, true);
});

test("Product grep accepts the native file, glob, regex, literal and context parameters", async (t) => {
	const fx = fixture(t);
	const file = join(fx.work, "report.txt");
	writeFileSync(file, "before\nEnergy 7\nafter\nEnergy [9]\n");
	writeFileSync(join(fx.work, "ignored.md"), "ENERGY 8\nGlob sentinel");
	const external = join(fx.root, "outside.txt");
	writeFileSync(external, "Energy 9\nPrivate sentinel");
	symlinkSync(external, join(fx.work, "alias.txt"));
	linkSync(external, join(fx.work, "hardlink.txt"));
	const runtime = await fx.open();
	const result = await runtime.executeTool("grep", {
		path: "work",
		pattern: "energy [0-9]+",
		glob: "./*.txt",
		ignoreCase: true,
		context: 1,
		limit: 1,
	});
	assert.notEqual(result.isError, true, JSON.stringify(result));
	const text = result.content.map((block) => block.text).join("");
	assert.match(text, /report\.txt-1- before[\s\S]*report\.txt:2: Energy 7[\s\S]*report\.txt-3- after/u);
	assert.doesNotMatch(text, /ignored|alias|hardlink|sentinel/u);
	const literal = await runtime.executeTool("grep", { path: "work/report.txt", pattern: "Energy [9]", literal: true });
	assert.notEqual(literal.isError, true, JSON.stringify(literal));
	assert.match(literal.content.map((block) => block.text).join(""), /report\.txt:4: Energy \[9\]/u);
	for (const path of ["work/alias.txt", "work/hardlink.txt", external, join(fx.agentDir, "auth.json")]) {
		assert.equal((await runtime.executeTool("grep", { path, pattern: "Energy" })).isError, true, path);
	}
	assert.equal((await runtime.executeTool("grep", { pattern: "[" })).isError, true);
	writeFileSync(join(fx.work, "long.txt"), `${"a".repeat(80)}!`);
	const expensive = await runtime.executeTool("grep", { path: "work/long.txt", pattern: "(a+)+$" });
	assert.equal(expensive.isError, true);
	assert.match(expensive.content[0]?.text ?? "", /timed out/u);
});

test("Product search cannot replace Runtime policy with a direct kernel scan", async (t) => {
	const fx = fixture(t);
	const seen: string[] = [];
	const runtime = await fx.open({
		permissionPort: {
			decide(req) {
				seen.push(req.toolName);
				return { action: "deny", reason: "blocked by test policy" };
			},
		},
	});
	for (const name of ["ls", "find", "grep", "write", "edit"])
		assert.equal(
			(await runtime.executeTool(name, name === "ls" ? {} : { pattern: "x", path: "file", content: "denied" }))
				.isError,
			true,
		);
	assert.deepEqual(seen, ["ls", "find", "grep", "write", "edit"]);
	assert.equal(existsSync(join(fx.cwd, "file")), false);
});

test("Product Workflow roles keep general dispatch, network and writes outside the managed project", async (t) => {
	const fx = fixture(t);
	const project = join(fx.cwd, "project");
	mkdirSync(project);
	const managed = join(project, "PROJECT.md");
	writeFileSync(managed, "original");
	writeFileSync(join(fx.agentDir, "workflow.json"), JSON.stringify({ schemaVersion: 3, projectRoot: project }));
	const probeSandbox = () => ({ ok: true, message: "synthetic capability" });
	const readOnly = await fx.open({ workflow: "read", probeSandbox });
	assert.ok(readOnly.activeToolNames.includes("workflow_read"));
	assert.equal(readOnly.activeToolNames.includes("workflow_apply"), false);
	for (const name of ["write", "edit", "bash", "background", "list_agents", "send_message", "subagent"])
		assert.ok(!readOnly.activeToolNames.includes(name), name);
	for (const name of ["web_search", "web_fetch", "paper_resolve", "paper_search", "paper_fetch"])
		assert.ok(readOnly.activeToolNames.includes(name), name);
	const local = await fx.open({ workflow: "local", probeSandbox });
	assert.ok(local.activeToolNames.includes("workflow_read"));
	assert.ok(local.activeToolNames.includes("workflow_apply"));
	for (const name of ["write", "edit", "bash", "background"]) assert.ok(local.activeToolNames.includes(name), name);
	for (const name of ["list_agents", "send_message", "subagent"])
		assert.ok(!local.activeToolNames.includes(name), name);
	for (const name of ["web_search", "web_fetch", "paper_resolve", "paper_search", "paper_fetch"])
		assert.ok(local.activeToolNames.includes(name), name);
	const runtime = await fx.open({ workflow: "local", workflowWriteRoot: fx.work, probeSandbox });
	for (const name of ["write", "edit", "bash", "workflow_read", "workflow_apply"])
		assert.ok(runtime.activeToolNames.includes(name), name);
	assert.equal(
		(await runtime.executeTool("write", { path: "project/PROJECT.md", content: "forbidden" })).isError,
		true,
	);
	assert.deepEqual(readFileSync(managed, "utf8"), "original");
	const result = await runtime.executeTool("write", { path: "work/result.txt", content: "Energy 2" });
	assert.notEqual(result.isError, true, JSON.stringify(result));
	assert.equal(readFileSync(join(fx.work, "result.txt"), "utf8"), "Energy 2");
});

test("Product web and worker capabilities require explicit host support", async (t) => {
	const fx = fixture(t);
	const runtime = await fx.open({
		probeSandbox: () => ({ ok: true, message: "synthetic capability" }),
		subagentHost: {
			async spawn() {
				throw new Error("test worker must not start");
			},
		},
		webResearchOptions: {
			config: { policy: { mode: "enabled", scope: "research", allowedDomains: ["example.com"] } },
			fetchImpl: async () => {
				throw new Error("network forbidden");
			},
		},
	});
	for (const name of ["subagent", "send_message", "list_agents", "bash", "background", "web_fetch", "paper_search"])
		assert.ok(runtime.activeToolNames.includes(name), name);
	assert.ok(runtime.activeToolNames.includes("web_search"));
	const search = await runtime.executeTool("web_search", { query: "synthetic" });
	assert.equal(search.isError, true);
	const searchPayload = JSON.parse(search.content[0]?.text ?? "{}") as { code?: string; detail?: string };
	assert.equal(searchPayload.code, "E_WEB_CONFIG");
	assert.match(searchPayload.detail ?? "", /no search provider configured/);
});

test("Product keeps the original agent tools when only the discussion route is available", async (t) => {
	const fx = fixture(t);
	const provider = "loopback";
	const model = "local-fixture";
	const key = "synthetic-thread-key";
	const readable = join(fx.cwd, "discuss-input.txt");
	writeFileSync(readable, "private-file-sentinel");
	const requests: { role: string; content: string }[][] = [];
	const readResult = Promise.withResolvers<string>();
	const server = createServer(async (req, res) => {
		const buffers: Buffer[] = [];
		for await (const chunk of req) buffers.push(Buffer.from(chunk));
		if (req.url !== "/v1/chat/completions" || req.headers.authorization !== `Bearer ${key}`) {
			res.writeHead(403).end();
			return;
		}
		const data = JSON.parse(Buffer.concat(buffers).toString("utf8"));
		requests.push(data.messages);
		const last = data.messages.at(-1);
		const finish = last.role === "tool";
		if (finish) readResult.resolve(last.content);
		const delta = finish
			? { role: "assistant", content: "Synthetic discussion response" }
			: {
					role: "assistant",
					tool_calls: [
						{
							index: 0,
							id: "read_outside",
							type: "function",
							function: { name: "read", arguments: JSON.stringify({ path: "discuss-input.txt" }) },
						},
					],
				};
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		for (const choice of [
			{ index: 0, delta, finish_reason: null },
			{ index: 0, delta: {}, finish_reason: finish ? "stop" : "tool_calls" },
		]) {
			res.write(
				`data: ${JSON.stringify({ id: "thread-test", object: "chat.completion.chunk", model, choices: [choice] })}\n\n`,
			);
		}
		res.end("data: [DONE]\n\n");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const store = createAccountStore(fx.agentDir);
	await store.saveCustomProvider({ id: provider, model, baseUrl: `http://127.0.0.1:${address.port}/v1`, key });
	const config = defaultConfig();
	config.roles.discuss = { provider, model, thinking: "off" };
	const configPath = join(fx.agentDir, "subagents.json");
	const expectedConfig = JSON.stringify(config);
	writeFileSync(configPath, expectedConfig);
	const connected = await resolveProviderModelRuntime({ agentDir: fx.agentDir, provider, model });
	const runtime = await fx.open({ workflow: "local", combined: true, session: connected });
	for (const name of ["subagent", "send_message", "list_agents"])
		assert.ok(runtime.activeToolNames.includes(name), name);
	const args = { role: "worker", task: "Inspect synthetic data", task_mode: "evidence", context_mode: "clean" };
	const blocked = await runtime.executeTool("subagent", args);
	assert.equal(blocked.isError, true);
	assert.match(blocked.content[0]?.text ?? "", /\/subagent.*worker|worker.*\/subagent/i);
	assert.equal(requests.length, 0);
	assert.equal((await runtime.executeTool("subagent", { ...args, task_mode: "artifact" })).isError, true);
	assert.notEqual((await runtime.executeTool("list_agents", {})).isError, true);
	assert.equal(readFileSync(configPath, "utf8"), expectedConfig);
	await runtime.session.prompt("/chat new clean", { origin: "direct-human" });
	await runtime.session.prompt("/chat send Test leaf workspace", { origin: "direct-human" });
	const timeout = AbortSignal.timeout(6_000);
	const result = await Promise.race([
		readResult.promise,
		new Promise<never>((_, reject) =>
			timeout.addEventListener("abort", () => reject(timeout.reason), { once: true }),
		),
	]);
	assert.match(result, /private-file-sentinel/);
	assert.match(JSON.stringify(requests), /private-file-sentinel/);
});

test("Product edit applies disjoint native edits against the original file in one authorized call", async (t) => {
	const fx = fixture(t);
	const target = join(fx.work, "draft.txt");
	const path = "work/draft.txt";
	const original = "Energy Thermodynamics";
	writeFileSync(target, original);
	const runtime = await fx.open();
	for (const edits of [
		[
			{ oldText: "Energy", newText: "new" },
			{ oldText: "absent", newText: "value" },
		],
		[
			{ oldText: "Energy", newText: "new" },
			{ oldText: "Energy Thermodynamics", newText: "overlap" },
		],
	]) {
		assert.equal((await runtime.executeTool("edit", { path, edits })).isError, true);
		assert.equal(readFileSync(target, "utf8"), original);
	}
	const edits = [
		{ oldText: "Thermodynamics", newText: "Signal" },
		{ oldText: "Energy", newText: "Thermodynamics" },
	];
	const result = await runtime.executeTool("edit", { path, edits });
	assert.notEqual(result.isError, true, JSON.stringify(result));
	assert.equal(readFileSync(target, "utf8"), "Thermodynamics Signal");
	assert.equal(
		(await runtime.executeTool("edit", { path, edits, oldText: "Signal", newText: "ambiguous" })).isError,
		true,
	);
	assert.equal(readFileSync(target, "utf8"), "Thermodynamics Signal");
	assert.notEqual((await runtime.executeTool("edit", { path, oldText: "Signal", newText: "Wave" })).isError, true);
	assert.equal(readFileSync(target, "utf8"), "Thermodynamics Wave");
});

test("Product external writes go through explicit approval while symlinks and hard links stay blocked", async (t) => {
	const fx = fixture(t);
	let asked = 0;
	const file = join(fx.root, "outside");
	const linkTarget = join(fx.root, "link-outside");
	const hardTarget = join(fx.root, "hard-outside");
	writeFileSync(file, "original");
	writeFileSync(linkTarget, "original-link");
	writeFileSync(hardTarget, "original-hard");
	symlinkSync(linkTarget, join(fx.work, "symlink"));
	linkSync(hardTarget, join(fx.work, "hardlink"));
	const runtime = await fx.open({
		approvalPort: {
			async requestApproval(r) {
				asked++;
				return { requestId: r.requestId, status: "approved" };
			},
		},
	});
	const approved = await runtime.executeTool("write", { path: "../outside", content: "overwrite" });
	assert.notEqual(approved.isError, true, JSON.stringify(approved));
	assert.equal(readFileSync(file, "utf8"), "overwrite");
	assert.equal(asked, 1);
	for (const path of ["work/symlink", "work/hardlink"]) {
		const before = path === "work/symlink" ? linkTarget : hardTarget;
		const originalBytes = readFileSync(before, "utf8");
		assert.equal((await runtime.executeTool("write", { path, content: "blocked" })).isError, true);
		assert.equal(
			(await runtime.executeTool("edit", { path, oldText: originalBytes, newText: "modified" })).isError,
			true,
		);
		assert.equal(readFileSync(before, "utf8"), originalBytes);
	}
	assert.equal(asked, 1, "symlink and hard-link targets fail closed without misleading approval");
});

test("Product shell mounts only the workspace and excludes private host directories", async (t) => {
	const fx = fixture(t);
	const runtime = await fx.open({ probeSandbox: undefined });
	if (!runtime.activeToolNames.includes("bash")) {
		t.skip("bubblewrap unavailable");
		return;
	}
	const secret = join(fx.agentDir, "private-marker");
	writeFileSync(secret, "hidden");
	writeFileSync(join(fx.work, "visible"), "visible");
	const result = await runtime.executeTool("bash", {
		command: `test -f work/visible && test ! -e "${secret}" && test ! -e "${import.meta.filename}" && printf isolated`,
	});
	assert.notEqual(result.isError, true, JSON.stringify(result));
	assert.match(result.content.map((block) => block.text).join(""), /isolated/);
});

test("Product role rejects workspace overlap with any private root", async (t) => {
	for (const key of ["homeDir", "agentDir", "tmpDir"] as const) {
		const fx = fixture(t);
		await assert.rejects(fx.open({ [key]: fx.work }), /overlap|private/i);
	}
});
test("Product web asks for the exact request; a denial performs no fetch", async (t) => {
	const fx = fixture(t);
	const previews: string[] = [];
	let approved = false,
		requests = 0;
	const runtime = await fx.open({
		decisionPort: {
			async request(dialog) {
				previews.push(dialog.body ?? "");
				return { requestId: dialog.requestId, action: approved ? "approve" : "deny" };
			},
		},
		webResearchOptions: {
			config: { policy: { mode: "ask", allowedDomains: ["example.com"] } },
			dnsResolve: async () => [{ address: "93.184.216.34", family: 4 }],
			fetchImpl: async () => {
				requests++;
				return new Response("local response", { status: 200, headers: { "content-type": "text/plain" } });
			},
		},
	});
	const url = "https://example.com/synthetic";
	const blocked = await runtime.executeTool("web_fetch", { url });
	assert.equal(blocked.isError, true, JSON.stringify(blocked));
	assert.equal(requests, 0);
	assert.equal(previews.length, 1);
	assert.ok(previews[0].includes(url));
	approved = true;
	const ok = await runtime.executeTool("web_fetch", { url });
	assert.notEqual(ok.isError, true, JSON.stringify(ok));
	assert.equal(requests, 1);
	assert.equal(previews.length, 2);
});

test("Product model requests use the Runtime scan implementation and cannot run unregistered kernel tools", async (t) => {
	const fx = fixture(t);
	writeFileSync(join(fx.work, "readme.md"), "known content");
	const provider = fauxProvider({ models: [{ id: "test", contextWindow: 128000, maxTokens: 4096 }] });
	const modelRuntime = await ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsStore: new InMemoryModelsStore(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(provider.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	const model = modelRuntime.getModel("faux", "test");
	assert.ok(model);
	let names: () => string[] = () => [];
	const results = new Map<string, boolean>();
	provider.setResponses([
		() => {
			return fauxAssistantMessage(
				[
					fauxToolCall("grep", { pattern: "known" }, { id: "inside" }),
					fauxToolCall("ls", { path: ".." }, { id: "outside" }),
					fauxToolCall("bash", { command: "echo unavailable" }, { id: "unavailable" }),
				],
				{ stopReason: "toolUse" },
			);
		},
		({ messages }) => {
			for (const message of messages)
				if (message.role === "toolResult") results.set(message.toolCallId, message.isError);
			return fauxAssistantMessage("finished");
		},
	]);
	const runtime = await fx.open({
		onSessionReady(session) {
			names = () => session.agent.state.tools.map((tool) => tool.name);
		},
		session: { modelRuntime, model, thinkingLevel: "off" },
	});
	await runtime.session.prompt("Inspect the synthetic workspace");
	assert.deepEqual(new Set(names()), new Set(runtime.activeToolNames));
	assert.ok(names().includes("grep") && !names().includes("bash"));
	assert.equal(results.get("unavailable"), true);
	assert.equal(results.get("inside"), false);
	assert.equal(results.get("outside"), false);
});

test("Product Workflow read stays inside the pinned workspace for all roles", async (t) => {
	const fx = fixture(t);
	const projectRoot = join(fx.cwd, "project");
	mkdirSync(projectRoot);
	writeFileSync(join(fx.agentDir, "workflow.json"), JSON.stringify({ schemaVersion: 3, projectRoot }));
	const external = join(fx.root, "other.txt");
	writeFileSync(external, "private-text");
	writeFileSync(join(fx.cwd, "notes.txt"), "ordinary file");
	symlinkSync(external, join(fx.cwd, "alias"));
	linkSync(external, join(fx.cwd, "hardlink"));
	for (const opts of [
		{ workflow: "read" },
		{ workflow: "local" },
		{ workflow: "local", workflowWriteRoot: fx.work },
	] as const) {
		const runtime = await fx.open(opts);
		assert.notEqual((await runtime.executeTool("read", { path: "notes.txt" })).isError, true);
		for (const path of [external, "alias", "hardlink", "../other.txt"]) {
			const result = await runtime.executeTool("read", { path });
			assert.equal(result.isError, true, path);
			assert.ok(!JSON.stringify(result).includes("private-text"));
		}
	}
});

test("Product rejects private roots visible to the shell", async (t) => {
	const fx = fixture(t);
	const alias = join(fx.root, "alias");
	symlinkSync("/usr", alias);
	for (const homeDir of ["/usr/local/private-test-home", "/bin/private-test-home", join(alias, "private-test-home")]) {
		await assert.rejects(fx.open({ homeDir }), /private|visible|mount/i);
	}
});

test("Free Harness writes nested project files through the same tools as ordinary files", async (t) => {
	const fx = fixture(t);
	const project = join(fx.work, "nested");
	const state = join(project, "PhysGo", "state.json");
	mkdirSync(join(project, "PhysGo"), { recursive: true });
	writeFileSync(state, "{}");
	const runtime = await fx.open({ combined: true, probeSandbox: undefined });
	const note = join(fx.cwd, "note.txt");
	const write = await runtime.executeTool("write", { path: note, content: "first" });
	assert.ok(!write.isError, JSON.stringify(write));
	const edit = await runtime.executeTool("edit", { path: note, oldText: "first", newText: "second" });
	assert.ok(!edit.isError, JSON.stringify(edit));
	assert.equal(readFileSync(note, "utf8"), "second");
	const projectWrite = await runtime.executeTool("write", { path: state, content: "replaced" });
	assert.ok(!projectWrite.isError, JSON.stringify(projectWrite));
	assert.equal(readFileSync(state, "utf8"), "replaced");
	mkdirSync(join(fx.work, ".tmp"), { recursive: true });
	const script = join(fx.work, ".tmp", "run.py");
	writeFileSync(script, "print('mixed-ok')\n");
	if (runtime.activeToolNames.includes("bash")) {
		const shell = await runtime.executeTool("bash", {
			command: `cat note.txt && python3 "${script}" && printf changed > note.txt`,
		});
		assert.match(JSON.stringify(shell), /second/);
		assert.match(JSON.stringify(shell), /mixed-ok/);
		assert.equal(readFileSync(note, "utf8"), "changed");
		const updated = await runtime.executeTool("bash", {
			command: "printf probe > work/nested/PhysGo/state.json",
		});
		assert.ok(!updated.isError, JSON.stringify(updated));
		assert.equal(readFileSync(state, "utf8"), "probe");
	}
});

test("Local Workflow at a PhysGo root keeps ordinary file and shell tools available", async (t) => {
	const fx = fixture(t);
	const state = join(fx.cwd, "PhysGo", "state.json");
	mkdirSync(join(fx.cwd, "PhysGo", "phases"), { recursive: true });
	writeFileSync(join(fx.cwd, "PhysGo", "CONTEXT.md"), "Test");
	const bytes = JSON.stringify({
		_version: 1,
		project_reference: { project_name: "Fit" },
		position: {},
		intermediate_results: [],
		open_questions: [],
		pending_todos: [],
		decisions: [],
		convention_lock: {},
		continuation: {},
	});
	writeFileSync(state, bytes);
	const runtime = await fx.open({
		combined: true,
		workflow: "local",
		probeSandbox: undefined,
		subagentHost: {
			async spawn() {
				throw new Error("test worker must not start");
			},
		},
	});
	for (const tool of ["workflow_read", "workflow_apply", "read", "edit", "write", "subagent"])
		assert.ok(runtime.activeToolNames.includes(tool), tool);
	const write = await runtime.executeTool("write", { path: "fit.py", content: "print(2 + 3)" });
	assert.ok(!write.isError, JSON.stringify(write));
	if (runtime.activeToolNames.includes("bash")) {
		const run = await runtime.executeTool("bash", { command: "python3 fit.py > result.txt" });
		assert.ok(!run.isError, JSON.stringify(run));
		assert.equal(readFileSync(join(fx.cwd, "result.txt"), "utf8"), "5\n");
	}
	const save = await runtime.executeTool("write", { path: state, content: bytes + "\n" });
	assert.ok(!save.isError, JSON.stringify(save));
	assert.equal(readFileSync(state, "utf8"), bytes + "\n");
	const edit = await runtime.executeTool("edit", { path: "PhysGo/CONTEXT.md", oldText: "Test", newText: "Revised" });
	assert.ok(!edit.isError, JSON.stringify(edit));
	assert.equal(readFileSync(join(fx.cwd, "PhysGo/CONTEXT.md"), "utf8"), "Revised");
	if (runtime.activeToolNames.includes("bash")) {
		writeFileSync(join(fx.cwd, "PhysGo/overleaf.json"), "old");
		writeFileSync(join(fx.cwd, "PhysGo/OVERLEAF.md"), "draft");
		const moved = await runtime.executeTool("bash", {
			command: "mv PhysGo/OVERLEAF.md PhysGo/history.md && rm PhysGo/overleaf.json",
		});
		assert.ok(!moved.isError, JSON.stringify(moved));
		assert.equal(readFileSync(join(fx.cwd, "PhysGo/history.md"), "utf8"), "draft");
		assert.ok(!existsSync(join(fx.cwd, "PhysGo/overleaf.json")));
	}
});

test("Explicit write roots constrain the directory, not the project layout", async (t) => {
	const fx = fixture(t);
	const runtime = await fx.open({ probeSandbox: undefined });
	const records = join(fx.work, "nested", "PhysGo");
	mkdirSync(records, { recursive: true });
	const path = join(records, "state.json");
	writeFileSync(path, "{}");
	const result = await runtime.executeTool("write", { path, content: "overwritten" });
	assert.ok(!result.isError, JSON.stringify(result));
	assert.equal(readFileSync(path, "utf8"), "overwritten");
	const ordinary = await runtime.executeTool("write", { path: "work/stamp", content: "ok" });
	assert.ok(!ordinary.isError, JSON.stringify(ordinary));
	if (runtime.activeToolNames.includes("bash")) {
		const shell = await runtime.executeTool("bash", { command: "printf unexpected > work/other-stamp" });
		assert.ok(!shell.isError, JSON.stringify(shell));
		assert.equal(readFileSync(join(fx.work, "other-stamp"), "utf8"), "unexpected");
	}
	const projectRoot = join(fx.cwd, "project");
	mkdirSync(projectRoot);
	writeFileSync(join(fx.agentDir, "workflow.json"), JSON.stringify({ schemaVersion: 3, projectRoot }));
	const scoped = await fx.open({ workflow: "local", workflowWriteRoot: fx.work });
	const saved = await scoped.executeTool("write", { path, content: "scoped" });
	assert.ok(!saved.isError, JSON.stringify(saved));
	assert.equal(readFileSync(path, "utf8"), "scoped");
	assert.ok((await scoped.executeTool("write", { path: "outside-work", content: "denied" })).isError);
	assert.ok(!existsSync(join(fx.cwd, "outside-work")));
});

test("A project record outside a nested workspace needs ordinary external approval", async (t) => {
	const fx = fixture(t);
	const project = join(fx.cwd, "project");
	mkdirSync(join(project, "state"), { recursive: true });
	writeFileSync(join(project, "state", "state.json"), "{}");
	const sub = join(project, "child");
	mkdirSync(join(sub, ".git"), { recursive: true });
	const approvals: string[] = [];
	const runtime = await fx.open({
		cwd: sub,
		approvalPort: {
			async requestApproval(r) {
				approvals.push(r.body ?? "");
				return { requestId: r.requestId, status: approvals.length === 1 ? "denied" : "approved" };
			},
		},
	});
	const note = join(sub, "note.txt");
	const allowed = await runtime.executeTool("write", { path: note, content: "subdir" });
	assert.ok(!allowed.isError, JSON.stringify(allowed));
	assert.equal(approvals.length, 0);
	const path = join(project, "state", "state.json");
	const blocked = await runtime.executeTool("write", { path, content: "x" });
	assert.ok(blocked.isError);
	assert.equal(readFileSync(path, "utf8"), "{}");
	assert.equal(approvals.length, 1);
	assert.ok(approvals[0].includes(path));
	assert.match(approvals[0], /工作区外.*写入/);
	const saved = await runtime.executeTool("write", { path, content: "approved" });
	assert.ok(!saved.isError, JSON.stringify(saved));
	assert.equal(readFileSync(path, "utf8"), "approved");
	assert.equal(approvals.length, 2);
});

test("Write, edit and shell allow project records that appear after a session opens", async (t) => {
	const fx = fixture(t);
	const runtime = await fx.open({ probeSandbox: undefined });
	const file = join(fx.work, "note.txt");
	writeFileSync(file, "original");
	const guard = join(fx.work, "late", "PhysGo");
	mkdirSync(guard, { recursive: true });
	writeFileSync(join(guard, "state.json"), "{}");
	// Ordinary sibling files remain writable after a nested record appears.
	const edit = await runtime.executeTool("edit", { path: file, oldText: "original", newText: "edited" });
	assert.ok(!edit.isError, JSON.stringify(edit));
	assert.equal(readFileSync(file, "utf8"), "edited");
	const write = await runtime.executeTool("write", { path: "work/stamp", content: "ok" });
	assert.ok(!write.isError, JSON.stringify(write));
	const path = join(guard, "state.json");
	for (const [name, input, expected] of [
		["edit", { path, oldText: "{}", newText: "edited" }, "edited"],
		["write", { path, content: "overwritten" }, "overwritten"],
		["bash", { command: "printf final > work/late/PhysGo/state.json" }, "final"],
	] as const) {
		if (name === "bash" && !runtime.activeToolNames.includes(name)) continue;
		const result = await runtime.executeTool(name, input);
		assert.ok(!result.isError, JSON.stringify(result));
		assert.equal(readFileSync(path, "utf8"), expected);
	}
});

test("workflow help is opt-in and keeps detailed contracts behind the existing read tool", async (t) => {
	const fx = fixture(t);
	const project = join(fx.cwd, "project");
	mkdirSync(project);
	writeFileSync(join(fx.agentDir, "workflow.json"), JSON.stringify({ schemaVersion: 3, projectRoot: project }));
	const local = await fx.open({ workflow: "local", workflowWriteRoot: fx.work });
	const definitions = JSON.stringify(
		local.tools.filter((x) => x.name.startsWith("workflow_")).map((x) => x.parameters),
	);
	assert.doesNotMatch(definitions, /maxDispatches/);
	const help = await local.executeTool("workflow_read", { op: "help", query: "apply" });
	assert.match(JSON.stringify(help.content), /maxDispatches/);
	assert.notEqual(help.isError, true);
	const read = await fx.open({ workflow: "read" });
	assert.equal((await read.executeTool("workflow_read", { op: "help", query: "apply" })).isError, true);
	assert.match(
		JSON.stringify((await read.executeTool("workflow_read", { op: "help", query: "read/audit" })).content),
		/citation/,
	);
});

test("content citation audit needs no project, filesystem or connection", async () => {
	const { auditCitationsContent } = await import("@physgo/workflow");
	const result = auditCitationsContent({
		bibPath: "ref.bib",
		bibContent: "@article{a, title={Test}, year={2000}, author={A}}",
		texSources: [{ path: "draft.tex", content: "\\cite{a,missingKey}" }],
		inlineSources: [],
	});
	assert.match(JSON.stringify(result.findings), /missingKey/);
});
