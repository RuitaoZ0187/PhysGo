import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Terminal } from "@earendil-works/pi-tui";
import { createRuntimeHost } from "../src/host.ts";
import { createNativeTuiController } from "./archive/controller.ts";

class FakeTuiTerminal implements Terminal {
	columns = 120;
	rows = 30;
	readonly writes: string[] = [];
	inputHandler?: (data: string) => void;
	start(onInput: (data: string) => void, onResize: () => void): void {
		this.inputHandler = onInput;
		void onResize;
	}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.writes.push(data);
	}
	get kittyProtocolActive(): boolean {
		return false;
	}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	setProgramStatus(): void {}
	get output(): string {
		return this.writes.join("");
	}
}

function makeFixture(prefix: string) {
	const root = mkdtempSync(join(tmpdir(), `physgo-cli-${prefix}-`));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir);
	return { root, cwd, agentDir, homeDir, tmpDir };
}

const PROVIDER = "h2blocal";
const MODEL = "demo";

function sseChunk(model: string, delta: Record<string, unknown>, finishReason: string | null): string {
	return `data: ${JSON.stringify({
		id: "chatcmpl-h2b",
		object: "chat.completion.chunk",
		created: 1700000000,
		model,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	})}\n\n`;
}

interface RecordedRequest {
	readonly tools?: readonly { function?: { name?: string; parameters?: Record<string, unknown> } }[];
	readonly messages?: readonly { role?: string; content?: unknown; tool_call_id?: string }[];
}

async function startStubServer(): Promise<{ server: Server; port: number; requests: RecordedRequest[] }> {
	const requests: RecordedRequest[] = [];
	const server = createServer((request, response) => {
		let raw = "";
		request.setEncoding("utf8");
		request.on("data", (chunk: string) => {
			raw += chunk;
		});
		request.on("end", () => {
			const body = JSON.parse(raw) as RecordedRequest;
			requests.push(body);
			const messages = body.messages ?? [];
			const lastUserIndex = messages.map((m) => m.role).lastIndexOf("user");
			const lastUser = lastUserIndex >= 0 ? messages[lastUserIndex] : undefined;
			const userText = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content);
			const afterLastUser = messages.slice(lastUserIndex + 1);
			const hasToolResult = afterLastUser.some((m) => m.role === "tool");
			response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			if (userText.includes("CALL_WRITE") && !hasToolResult) {
				response.end(
					`${sseChunk(
						MODEL,
						{
							role: "assistant",
							tool_calls: [
								{
									index: 0,
									id: "call_write_1",
									type: "function",
									function: {
										name: "write",
										arguments: JSON.stringify({ path: "forbidden.txt", content: "nope" }),
									},
								},
							],
						},
						"tool_calls",
					)}data: [DONE]\n\n`,
				);
				return;
			}
			if (userText.includes("RUN_TODO") && !hasToolResult) {
				response.end(
					`${sseChunk(
						MODEL,
						{
							role: "assistant",
							tool_calls: [
								{
									index: 0,
									id: "call_todo_1",
									type: "function",
									function: {
										name: "todo_write",
										arguments: JSON.stringify({
											todos: [{ content: "synthetic check", status: "pending" }],
										}),
									},
								},
							],
						},
						"tool_calls",
					)}data: [DONE]\n\n`,
				);
				return;
			}
			const content = userText.includes("CALL_WRITE") ? "write rejected handled" : "todo finished";
			response.end(
				`${sseChunk(MODEL, { role: "assistant", content }, null)}${sseChunk(MODEL, {}, "stop")}data: [DONE]\n\n`,
			);
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const address = server.address();
	if (address === null || typeof address === "string") {
		server.close();
		throw new Error("stub model server did not bind a TCP port");
	}
	return { server, port: address.port, requests };
}

test("H2b: product TUI activates todo_write/read only, sends schema, executes todo_write and returns result", async () => {
	const fx = makeFixture("h2b-tui");
	let stub: { server: Server; port: number; requests: RecordedRequest[] } | undefined;
	try {
		stub = await startStubServer();
		writeFileSync(
			join(fx.agentDir, "models.json"),
			JSON.stringify({
				providers: {
					[PROVIDER]: {
						baseUrl: `http://127.0.0.1:${stub.port}/v1`,
						api: "openai-completions",
						models: [{ id: MODEL, name: "Local Stub" }],
					},
				},
			}),
		);
		writeFileSync(
			join(fx.agentDir, "auth.json"),
			JSON.stringify({ [PROVIDER]: { type: "api_key", key: "local-synthetic" } }),
		);
		const controller = await createNativeTuiController({
			cwd: fx.cwd,
			agentDir: fx.agentDir,
			homeDir: fx.homeDir,
			tmpDir: fx.tmpDir,
			fauxReply: "unused",
			provider: PROVIDER,
			model: MODEL,
			terminal: new FakeTuiTerminal(),
			hostOverrides: {
				includeSubagents: false,
				includeWebResearch: false,
				goalFeatureOptions: { autoRound: false },
			},
		});
		try {
			const active = controller.runtime.activeToolNames;
			assert.ok(active.includes("todo_write"), `expected todo_write active, got ${JSON.stringify(active)}`);
			assert.ok(active.includes("read"), `expected read active, got ${JSON.stringify(active)}`);
			assert.equal(active.includes("write"), false);
			assert.equal(active.includes("bash"), false);

			await controller.submit("RUN_TODO");
			await controller.whenIdle();
			assert.ok(stub.requests.length >= 2, "expected tool roundtrip request");
			const firstTools = stub.requests[0]?.tools ?? [];
			const names = firstTools.map((tool) => tool.function?.name);
			assert.ok(names.includes("todo_write"), `provider tools missing todo_write: ${JSON.stringify(names)}`);
			assert.ok(names.includes("read"), `provider tools missing read: ${JSON.stringify(names)}`);
			assert.equal(names.includes("write"), false);
			assert.equal(names.includes("bash"), false);
			const todoTool = firstTools.find((tool) => tool.function?.name === "todo_write");
			const todoParameters = todoTool?.function?.parameters as
				| { properties?: { todos?: { type?: string } }; required?: string[] }
				| undefined;
			assert.equal(todoParameters?.properties?.todos?.type, "array");
			assert.ok(todoParameters?.required?.includes("todos"));
			const readTool = firstTools.find((tool) => tool.function?.name === "read");
			assert.ok(readTool);
			const toolMessages = (stub.requests[1]?.messages ?? []).filter((message) => message.role === "tool");
			assert.ok(
				toolMessages.some((message) => String(message.content).includes("Updated todo list")),
				`tool result missing from follow-up request: ${JSON.stringify(toolMessages)}`,
			);
			const rendered = controller.render(120).join("\n");
			assert.match(rendered, /tool todo_write: ok/);
			assert.match(rendered, /assistant: todo finished/);

			await controller.submit("CALL_WRITE");
			await controller.whenIdle();
			assert.equal(
				stub.requests.some((request) =>
					(request.messages ?? []).some(
						(message) =>
							message.role === "tool" &&
							message.tool_call_id === "call_write_1" &&
							String(message.content).includes("not found") === true,
					),
				),
				true,
			);
			assert.deepEqual(readdirSync(fx.cwd), [], "unselected write must not create files");
		} finally {
			await controller.stop();
		}
	} finally {
		if (stub !== undefined) {
			stub.server.closeAllConnections?.();
			await new Promise<void>((resolve) => stub?.server.close(() => resolve()) ?? resolve());
		}
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("H2b: host explicit read executes managed policy and unknown selection fails closed", async () => {
	const fx = makeFixture("h2b-host");
	const authDir = join(fx.root, "auth");
	mkdirSync(authDir);
	writeFileSync(join(fx.cwd, "note.txt"), "VISIBLE_NOTE_CONTENT", "utf8");
	writeFileSync(join(fx.agentDir, "auth.json"), JSON.stringify({ secret: "agent-secret" }), "utf8");
	writeFileSync(join(authDir, "auth.json"), JSON.stringify({ faux: { type: "api_key", key: "faux-key" } }));
	const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 4096 }] });
	const modelRuntime = await ModelRuntime.create({
		authPath: join(authDir, "auth.json"),
		modelsPath: null,
		modelsStore: new InMemoryModelsStore(),
		allowModelNetwork: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	await modelRuntime.refresh({ allowNetwork: false });
	const model = modelRuntime.getModel("faux", "faux-1");
	assert.ok(model);
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" }, { id: "call_read_ok" })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage([fauxToolCall("read", { path: "/proc/self/status" }, { id: "call_read_pseudo" })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage(
			[fauxToolCall("read", { path: join(fx.agentDir, "auth.json") }, { id: "call_read_secret" })],
			{
				stopReason: "toolUse",
			},
		),
		fauxAssistantMessage("read checks done"),
	]);
	const host = await createRuntimeHost({
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		homeDir: fx.homeDir,
		env: { HOME: fx.homeDir, TMPDIR: fx.tmpDir },
		probeSandbox: () => ({ ok: true, message: "test" }),
		includeSubagents: false,
		includeWebResearch: false,
		session: { modelRuntime, model, thinkingLevel: "off", tools: ["read"] },
	});
	try {
		assert.deepEqual(host.runtime.activeToolNames, ["read"]);
		await host.runtime.session.prompt("read checks");
		const branch = host.runtime.session.getBranch();
		const toolResults = branch.filter((entry) => entry.type === "message" && entry.message?.role === "toolResult");
		const serialized = JSON.stringify(toolResults);
		assert.match(serialized, /VISIBLE_NOTE_CONTENT/);
		assert.match(serialized, /PSEUDO_READ|pseudo-filesystem/);
		assert.match(serialized, /SECRET_READ|protected Secret/);
		assert.equal(serialized.includes("agent-secret"), false);
	} finally {
		await host.dispose();
	}

	const defaultHost = await createRuntimeHost({
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		homeDir: fx.homeDir,
		env: { HOME: fx.homeDir, TMPDIR: fx.tmpDir },
		probeSandbox: () => ({ ok: true, message: "test" }),
		includeSubagents: false,
		includeWebResearch: false,
	});
	try {
		assert.deepEqual(defaultHost.runtime.activeToolNames, []);
	} finally {
		await defaultHost.dispose();
	}

	await assert.rejects(
		() =>
			createRuntimeHost({
				cwd: fx.cwd,
				agentDir: fx.agentDir,
				homeDir: fx.homeDir,
				env: { HOME: fx.homeDir, TMPDIR: fx.tmpDir },
				probeSandbox: () => ({ ok: true, message: "test" }),
				includeSubagents: false,
				includeWebResearch: false,
				session: { tools: ["not_registered_tool"] },
			}),
		/host:INVALID_TOOL_SELECTION/,
	);
	rmSync(fx.root, { recursive: true, force: true });
});
