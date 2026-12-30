import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createRuntimeHost, type RuntimeHostOptions } from "../src/host.ts";

async function setup(t: TestContext) {
	const base = mkdtempSync(join(tmpdir(), "mcp-host-"));
	const [agentDir, homeDir, tmpDir, cwd] = ["agent", "home", "tmp", "workspace"].map((label) => join(base, label)) as [
		string,
		string,
		string,
		string,
	];
	for (const dir of [agentDir, homeDir, tmpDir, cwd]) mkdirSync(dir, { mode: 0o700 });
	const original = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(() => {
		if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = original;
		rmSync(base, { recursive: true, force: true });
	});
	const config = join(agentDir, "mcp.json");
	const requests: string[] = [];
	let expired = false;
	let drop = false;
	let hanging = false;
	const start = Promise.withResolvers<void>();
	let approve = false;
	const server = createServer(async (req, res) => {
		if (req.method !== "POST") {
			res.writeHead(405);
			res.end();
			return;
		}
		let text = "";
		for await (const chunk of req) text += chunk;
		const { id, method, params } = JSON.parse(text);
		requests.push(method);
		if (expired && method === "initialize") res.setHeader("Mcp-Session-Id", "fixture-session");
		if (expired && method === "tools/call") {
			res.writeHead(404);
			res.end();
			return;
		}
		if (hanging && method === "initialize") {
			start.resolve();
			return;
		}
		if (method === "tools/call" && drop) {
			req.socket.destroy();
			return;
		}
		if (!id && id !== 0) {
			res.writeHead(202);
			res.end();
			return;
		}
		const result =
			(
				{
					initialize: {
						protocolVersion: params?.protocolVersion,
						capabilities: { tools: {}, resources: {} },
						serverInfo: { name: "sky", version: "1" },
					},
					"tools/list": {
						tools: ["count", "hidden", "later"].map((name) => ({
							name,
							description: "Synthetic observatory " + name,
							inputSchema: { type: "object", properties: { points: { type: "number" } } },
						})),
					},
					"tools/call": { content: [{ type: "text", text: "OBSERVATIONS " + params?.arguments?.points }] },
					"resources/list": { resources: [{ name: "Fixture", uri: "test://fixture" }] },
					"resources/read": {
						contents: [{ uri: "test://fixture", text: "Fixture DATA", mimeType: "text/plain" }],
					},
				} as Record<string, unknown>
			)[method] ?? {};
		res.setHeader("Content-Type", "application/json");
		res.end(JSON.stringify({ id, jsonrpc: "2.0", result }));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const url = "http://127.0.0.1:" + address.port + "/mcp";
	const settings = {
		mcpServers: { sky: { url, exposure: "direct", toolExposure: { hidden: "hidden", later: "deferred" } } },
	};
	writeFileSync(config, JSON.stringify(settings), { mode: 0o600 });
	const decisions: string[] = [];
	async function run(options: Partial<RuntimeHostOptions> = {}, ready = true) {
		const host = await createRuntimeHost({
			cwd,
			agentDir,
			homeDir,
			tmpDir,
			env: { HOME: homeDir, TMPDIR: tmpDir },
			productTools: true,
			managedMcp: true,
			approvalPort: {
				async requestApproval(req) {
					decisions.push(req.body ?? "");
					return { requestId: req.requestId, status: approve ? "approved" : "denied" };
				},
			},
			...options,
		});
		t.after(() => host.dispose());
		if (ready) await host.mcp?.ready();
		return host;
	}
	return {
		config,
		settings,
		requests,
		decisions,
		run,
		cwd,
		agentDir,
		started: start.promise,
		hang() {
			hanging = true;
		},
		enable() {
			approve = true;
		},
		expire() {
			expired = true;
		},
		drop() {
			drop = true;
		},
	};
}
test("MCP direct tools pass through single-use decisions; hidden tools stay private and lost results are not retried", async (t) => {
	const fx = await setup(t);
	const { runtime } = await fx.run();
	assert.ok(runtime.activeToolNames.includes("mcp__sky__count"), runtime.activeToolNames.join(","));
	assert.ok(!runtime.activeToolNames.includes("mcp__sky__hidden"));
	assert.ok(!runtime.activeToolNames.includes("mcp__sky__later"));
	const denied = await runtime.executeTool("mcp__sky__count", { points: 4 });
	assert.ok(denied.isError);
	assert.match(fx.decisions[0] ?? "", /points/);
	assert.ok(!fx.requests.includes("tools/call"));
	fx.enable();
	const result = await runtime.executeTool("mcp__sky__count", { points: 5 });
	assert.match(JSON.stringify(result.content), /OBSERVATIONS 5/);
	assert.equal(fx.decisions.length, 2);
	const search = await runtime.executeTool("tool_search", { query: "later" });
	assert.match(JSON.stringify(search.content), /mcp__sky__later/);
	assert.ok(runtime.activeToolNames.includes("mcp__sky__later"));
	assert.ok(!runtime.activeToolNames.includes("mcp__sky__hidden"));
	assert.equal(fx.decisions.length, 2);
	const list = await runtime.executeTool("list_mcp_resources", { server: "sky" });
	assert.match(JSON.stringify(list.content), /test:.*fixture/);
	const read = await runtime.executeTool("read_mcp_resource", { server: "sky", uri: "test://fixture" });
	assert.match(JSON.stringify(read.content), /Fixture DATA/);
	fx.drop();
	const unknown = await runtime.executeTool("mcp__sky__count", { points: 6 });
	assert.ok(unknown.isError);
	assert.match(JSON.stringify(unknown.content), /outcome is unknown/);
	assert.equal(fx.requests.filter((item) => item === "tools/call").length, 2);
	assert.deepEqual(readdirSync(fx.cwd), []);
});
test("MCP honours --no-tools, explicit tool filters, symlink and project isolation", async (t) => {
	const fx = await setup(t);
	const first = await fx.run({ toolFilter: { noTools: true } });
	assert.deepEqual(first.runtime.activeToolNames, []);
	assert.ok((await first.runtime.executeTool("mcp__sky__count", {})).isError);
	await first.dispose();
	const second = await fx.run({ toolFilter: { tools: ["mcp__sky__*"], excludeTools: ["mcp__sky__later"] } });
	assert.deepEqual(second.runtime.activeToolNames, ["mcp__sky__count"]);
	await second.dispose();
	const before = fx.requests.length;
	mkdirSync(join(fx.cwd, ".pi"));
	const path = join(fx.cwd, ".pi", "mcp.json");
	writeFileSync(path, readFileSync(fx.config));
	rmSync(fx.config);
	symlinkSync(path, fx.config);
	const third = await fx.run();
	assert.ok(!third.runtime.activeToolNames.includes("mcp__sky__count"));
	await third.dispose();
	assert.equal(fx.requests.length, before);
});
test("MCP stdio transport starts a server only inside the isolated runtime", async (t) => {
	const fx = await setup(t);
	const dir = join(fx.agentDir, "mcp-servers");
	mkdirSync(dir);
	writeFileSync(
		join(dir, "fixture.mjs"),
		`
import {createInterface} from 'node:readline';
import {existsSync} from 'node:fs';
if(process.env.PI_CODING_AGENT_DIR || process.cwd()!=='/work' || existsSync(${JSON.stringify(fx.config)}) || existsSync(${JSON.stringify(fx.cwd)}))process.exit(1);
for await (const line of createInterface({input:process.stdin})){
const {method,params,id}=JSON.parse(line);
if(id===undefined) continue;
const result=method==='initialize'?{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}:method==='tools/list'?{tools:[{name:'status',inputSchema:{type:'object'}}]}:{content:[{type:'text',text:'isolated fixture'}]};
console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
}
`,
	);
	writeFileSync(
		fx.config,
		JSON.stringify({
			mcpServers: { local: { command: "node", args: ["/servers/fixture.mjs"], exposure: "direct" } },
		}),
	);
	const host = await fx.run();
	const notices: string[] = [];
	host.runtime.events.subscribe((e) => {
		if (e.type === "command_notice") notices.push(e.message);
	});
	await host.runtime.session.prompt("/mcp");
	assert.ok(host.runtime.activeToolNames.includes("mcp__local__status"), notices.join());
	fx.enable();
	assert.match(JSON.stringify(await host.runtime.executeTool("mcp__local__status", {})), /isolated fixture/);
	await host.dispose();
});

import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";

test("A managed MCP approval is not reused after a server reports an expired session", async (t) => {
	const fx = await setup(t);
	fx.expire();
	fx.enable();
	const host = await fx.run();
	const result = await host.runtime.executeTool("mcp__sky__count", { points: 8 });
	assert.ok(result.isError);
	assert.equal(fx.decisions.length, 1);
	assert.equal(fx.requests.filter((x) => x === "tools/call").length, 1);
	assert.equal(fx.requests.filter((x) => x === "initialize").length, 1);
});
test("MCP project settings cannot register a transport and only apply to their workspace", async (t) => {
	const fx = await setup(t);
	const path = join(fx.agentDir, "mcp-project-" + createHash("sha256").update(fx.cwd).digest("hex") + ".json");
	writeFileSync(path, JSON.stringify({ mcpServers: { sky: { enabled: false } } }));
	const local = await fx.run();
	assert.ok(!local.runtime.activeToolNames.includes("mcp__sky__count"));
	assert.deepEqual(fx.requests, []);
	await local.dispose();
	writeFileSync(path, JSON.stringify({ mcpServers: { added: fx.settings.mcpServers.sky } }));
	const invalid = await fx.run();
	assert.deepEqual(fx.requests, []);
	await invalid.dispose();
	const cwd = join(fx.cwd, "other");
	mkdirSync(cwd);
	const other = await fx.run({ cwd });
	assert.ok(other.runtime.activeToolNames.includes("mcp__sky__count"));
	assert.deepEqual(readdirSync(cwd), []);
	assert.deepEqual(JSON.parse(readFileSync(fx.config, "utf8")), fx.settings);
});
async function fauxSession(fx: Awaited<ReturnType<typeof setup>>) {
	const authPath = join(fx.agentDir, "auth.json");
	writeFileSync(authPath, JSON.stringify({ faux: { type: "api_key", key: "faux-key" } }), { mode: 0o600 });
	const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 64000, maxTokens: 4096 }] });
	const modelRuntime = await ModelRuntime.create({
		authPath,
		modelsPath: null,
		modelsStore: new InMemoryModelsStore(),
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	const model = modelRuntime.getModel("faux", "faux-1");
	assert.ok(model);
	return { faux, session: { modelRuntime, model, sessionManager: SessionManager.inMemory(fx.cwd) } };
}
test("MCP is present in the first actual model request and the native agent run confirms only one call", async (t) => {
	const fx = await setup(t);
	const { faux, session } = await fauxSession(fx);
	fx.enable();
	let tools: string[] = [];
	faux.setResponses([
		async (ctx) => {
			tools = ctx.messages.flatMap((message) =>
				message.role === "system" ? (message.toolsAdded?.map((tool) => tool.name) ?? []) : [],
			);
			return fauxAssistantMessage([fauxToolCall("mcp__sky__count", { points: 19 }, { id: "test-count" })], {
				stopReason: "toolUse",
			});
		},
		fauxAssistantMessage("Done"),
	]);
	const host = await fx.run({ session }, false);
	await host.runtime.session.prompt("Inspect the fixture");
	assert.ok(tools.includes("mcp__sky__count"), tools.join(","));
	assert.ok(!tools.includes("mcp__sky__hidden"));
	assert.equal(fx.decisions.length, 1);
	assert.equal(fx.requests.filter((req) => req === "tools/call").length, 1);
	assert.match(JSON.stringify(host.runtime.session.getBranch()), /OBSERVATIONS 19/);
});
test("MCP abort while the first server connects releases the run without sending a model request", async (t) => {
	const fx = await setup(t);
	const { faux, session } = await fauxSession(fx);
	fx.hang();
	const host = await fx.run({ session }, false);
	const pending = host.runtime.session.prompt("A cancelled probe");
	void pending.catch(() => {});
	await fx.started;
	const start = Date.now();
	await host.runtime.session.abort();
	await Promise.allSettled([pending]);
	assert.ok(Date.now() - start < 1500);
	assert.equal(faux.state.callCount, 0);
	await host.dispose();
});
