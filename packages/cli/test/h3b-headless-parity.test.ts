import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { RuntimeEvent } from "@physgo/contracts";
import metadata from "../package.json" with { type: "json" };
import { runHeadlessSmoke } from "../src/headless-smoke.ts";
import { createRuntimeHost } from "../src/host.ts";
import { resolveProviderModelRuntime } from "../src/provider-config.ts";

const execFileAsync = promisify(execFile);
const PYTHON = "python3";
const CLI_PATH = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const PROVIDER = "paritylocal";
const MODEL = "demo";
const SECRET = "sk-parity-secret-123456789";

interface Fixture {
	readonly root: string;
	readonly cwd: string;
	readonly agentDir: string;
	readonly homeDir: string;
	readonly tmpDir: string;
	readonly workspaceDir: string;
}

function makeFixture(prefix: string, baseDir = tmpdir()): Fixture {
	mkdirSync(baseDir, { recursive: true });
	const root = mkdtempSync(join(baseDir, `physgo-parity-${prefix}-`));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir);
	return { root, cwd, agentDir, homeDir, tmpDir, workspaceDir: cwd };
}

function writeProviderConfig(fx: Fixture, port: number): void {
	writeFileSync(
		join(fx.agentDir, "models.json"),
		JSON.stringify({
			providers: {
				[PROVIDER]: {
					baseUrl: `http://127.0.0.1:${port}/v1`,
					api: "openai-completions",
					models: [{ id: MODEL, name: "Local Parity Model" }],
				},
			},
		}),
	);
	writeFileSync(join(fx.agentDir, "auth.json"), JSON.stringify({ [PROVIDER]: { type: "api_key", key: SECRET } }));
}

interface RecordedRequest {
	readonly model?: string;
	readonly messages?: readonly {
		readonly role?: string;
		readonly content?: unknown;
		readonly tool_calls?: unknown;
		readonly tool_call_id?: string;
	}[];
	readonly tools?: readonly {
		readonly type?: string;
		readonly function?: { readonly name?: string; readonly parameters?: unknown };
	}[];
	readonly stream?: boolean;
}

function sseChunk(model: string, delta: Record<string, unknown>, finishReason: string | null): string {
	return `data: ${JSON.stringify({
		id: "chatcmpl-parity",
		object: "chat.completion.chunk",
		created: 1700000000,
		model,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	})}\n\n`;
}

function lastUserText(request: RecordedRequest): string {
	const messages = request.messages ?? [];
	const lastUserIndex = messages.map((message) => message.role).lastIndexOf("user");
	const lastUser = lastUserIndex >= 0 ? messages[lastUserIndex] : undefined;
	return typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content ?? "");
}

function hasToolResultAfterLastUser(request: RecordedRequest): boolean {
	const messages = request.messages ?? [];
	const lastUserIndex = messages.map((message) => message.role).lastIndexOf("user");
	return messages.slice(lastUserIndex + 1).some((message) => message.role === "tool");
}

async function startParityStub(onSlowRequest?: () => void): Promise<{
	readonly server: Server;
	readonly port: number;
	readonly requests: RecordedRequest[];
	readonly agents: Set<string | undefined>;
	close(): Promise<void>;
}> {
	const requests: RecordedRequest[] = [];
	const agents = new Set<string | undefined>();
	const slowTimers = new Set<ReturnType<typeof setTimeout>>();
	const handle = (request: IncomingMessage, response: ServerResponse): void => {
		let raw = "";
		request.setEncoding("utf8");
		request.on("data", (chunk: string) => {
			raw += chunk;
		});
		request.on("end", () => {
			const body = JSON.parse(raw) as RecordedRequest;
			requests.push(body);
			agents.add(request.headers["user-agent"]);
			const userText = lastUserText(body);
			if (userText.includes("PARITY_401")) {
				response.writeHead(401, {
					"content-type": "application/json",
					"www-authenticate": 'Bearer error="invalid_token"',
				});
				response.end(
					JSON.stringify({
						error: {
							message: `401 parity auth failure api_key=${SECRET}`,
							type: "authentication_error",
							code: "invalid_api_key",
						},
					}),
				);
				return;
			}
			if (userText.includes("PARITY_SLOW")) {
				onSlowRequest?.();
				// Hold the response until aborted/closed; never emit a retry or final answer.
				const timer = setTimeout(() => {
					slowTimers.delete(timer);
					if (!response.writableEnded) {
						response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
						response.end(
							`${sseChunk(MODEL, { role: "assistant", content: "SHOULD_NOT_COMPLETE" }, null)}${sseChunk(MODEL, {}, "stop")}data: [DONE]\n\n`,
						);
					}
				}, 30_000);
				slowTimers.add(timer);
				response.once("close", () => {
					clearTimeout(timer);
					slowTimers.delete(timer);
				});
				return;
			}
			response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			if (userText.includes("PARITY_TOOL") && !hasToolResultAfterLastUser(body)) {
				response.end(
					`${sseChunk(
						MODEL,
						{
							role: "assistant",
							tool_calls: [
								{
									index: 0,
									id: "call_parity_todo",
									type: "function",
									function: {
										name: "todo_write",
										arguments: JSON.stringify({
											todos: [{ content: "parity todo", status: "pending" }],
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
			if (userText.includes("PARITY_EMPTY")) {
				response.end(
					`${sseChunk(MODEL, { role: "assistant", content: "" }, null)}${sseChunk(MODEL, {}, "stop")}data: [DONE]\n\n`,
				);
				return;
			}
			if (userText.includes("PARITY_WRITE_OUTSIDE") && !hasToolResultAfterLastUser(body)) {
				response.end(
					`${sseChunk(
						MODEL,
						{
							role: "assistant",
							tool_calls: [
								{
									index: 0,
									id: "call_parity_write",
									type: "function",
									function: {
										name: "write",
										arguments: JSON.stringify({ path: "../escape-parity.txt", content: "must not write" }),
									},
								},
							],
						},
						"tool_calls",
					)}data: [DONE]\n\n`,
				);
				return;
			}
			const content = userText.includes("PARITY_TOOL")
				? "PARITY_TOOL_DONE"
				: userText.includes("PARITY_WRITE_OUTSIDE")
					? "PARITY_WRITE_DENIED_HANDLED"
					: "PARITY_NORMAL_REPLY";
			response.end(
				`${sseChunk(MODEL, { role: "assistant", content }, null)}${sseChunk(MODEL, {}, "stop")}data: [DONE]\n\n`,
			);
		});
	};
	const server = createServer(handle);
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const address = server.address();
	if (address === null || typeof address === "string") {
		server.close();
		throw new Error("parity stub server did not bind a port");
	}
	return {
		server,
		port: address.port,
		requests,
		agents,
		async close() {
			for (const timer of slowTimers) clearTimeout(timer);
			slowTimers.clear();
			server.closeAllConnections?.();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

function normalizedRequest(
	request: RecordedRequest,
	fixtureRoot: string,
): {
	readonly tools: readonly string[];
	readonly toolSchemas: readonly unknown[];
	readonly messages: readonly {
		readonly role: string;
		readonly content: unknown;
		readonly toolCalls?: unknown;
		readonly toolCallId?: string;
	}[];
} {
	const tools = request.tools ?? [];
	const normalized = {
		tools: tools.map((tool) => tool.function?.name ?? "").sort(),
		toolSchemas: tools
			.map((tool) => ({ name: tool.function?.name, parameters: tool.function?.parameters }))
			.sort((a, b) => String(a.name).localeCompare(String(b.name))),
		messages: (request.messages ?? []).map((message) => ({
			role: message.role ?? "",
			content: message.content,
			...(message.tool_calls === undefined ? {} : { toolCalls: message.tool_calls }),
			...(message.tool_call_id === undefined ? {} : { toolCallId: message.tool_call_id }),
		})),
	};
	return JSON.parse(JSON.stringify(normalized).replaceAll(fixtureRoot, "<ROOT>")) as typeof normalized;
}

function readOnlyHostOverrides(): {
	readonly includeSubagents: false;
	readonly includeWebResearch: false;
	readonly goalFeatureOptions: { readonly autoRound: false };
} {
	return {
		includeSubagents: false,
		includeWebResearch: false,
		goalFeatureOptions: { autoRound: false },
	};
}

const PARITY_DRIVER = String.raw`#!/usr/bin/env python3
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import time

if len(sys.argv) != 10:
    print(json.dumps({"error": "usage: <node> <cli> <cwd> <agent> <home> <tmp> <provider> <model> <mode>"}))
    sys.exit(2)
node_bin, cli_path, cwd, agent_dir, home_dir, tmp_dir, provider, model, mode = sys.argv[1:]
pid, master_fd = pty.fork()
if pid == 0:
    os.chdir(cwd)
    try:
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 240, 0, 0))
    except OSError:
        pass
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": home_dir,
        "TMPDIR": tmp_dir,
        "PI_CODING_AGENT_DIR": agent_dir,
        "TERM": "xterm-256color",
        "LANG": "C.UTF-8",
        "NODE_OPTIONS": "--max-old-space-size=1024",
    }
    os.execve(node_bin, [node_bin, cli_path, "tui", "--cwd", cwd, "--agent-dir", agent_dir,
                         "--home-dir", home_dir, "--tmp-dir", tmp_dir,
                         "--minimal-tools", "--provider", provider, "--model", model,
                         "--session-action", "new", "--session-id", "parity-pty-s1"], env)

output = bytearray()
deadline = time.time() + 35.0

def read_some(timeout=1.0):
    if time.time() > deadline:
        raise TimeoutError("pty deadline exceeded")
    ready, _, _ = select.select([master_fd], [], [], timeout)
    if ready:
        try:
            chunk = os.read(master_fd, 65536)
        except OSError:
            return False
        if not chunk:
            return False
        output.extend(chunk)
        return True
    return False

def wait_for(predicate, timeout):
    end = time.time() + timeout
    while time.time() < end:
        if predicate(output.decode("utf-8", "ignore")):
            return True
        read_some(0.2)
    return predicate(output.decode("utf-8", "ignore"))

def send_keys(text, delay=0.015):
    for ch in text:
        os.write(master_fd, ch.encode())
        time.sleep(delay)

def wait_exit(seconds=8.0):
    end = time.time() + seconds
    status = None
    while time.time() < end:
        read_some(0.1)
        done, status = os.waitpid(pid, os.WNOHANG)
        if done == pid:
            return status
    return None

status = None
error = None
try:
    if not wait_for(lambda s: "█▀▀▀▄" in s, 10.0):
        raise AssertionError("banner not rendered")
    if mode == "normal":
        # A saved Plan tab must display the actual pending item after the tool round trip.
        if not wait_for(lambda s: "Nothing yet" in s, 5.0):
            raise AssertionError("Plan panel not ready")
        for probe, reply in [
            ("PARITY_NORMAL", "PARITY_NORMAL_REPLY"),
            ("PARITY_TOOL", "PARITY_TOOL_DONE"),
        ]:
            send_keys(probe); send_keys("\r")
            if not wait_for(lambda s, r=reply: r in s, 10.0):
                raise AssertionError("missing reply " + reply)
        if not wait_for(lambda s: "parity todo" in s and "0/1" in s and "○" in s, 5.0):
            raise AssertionError("missing pending task or count in Plan")
        send_keys("PARITY_401"); send_keys("\r")
        if not wait_for(lambda s: "error:" in s and "401" in s, 10.0):
            raise AssertionError("missing 401 error")
        send_keys("PARITY_EMPTY"); send_keys("\r")
        if not wait_for(lambda s: "model returned an empty response" in s, 10.0):
            raise AssertionError("missing empty response error")
        send_keys("/quit"); send_keys("\r")
        status = wait_exit()
    elif mode == "cancel":
        send_keys("PARITY_SLOW"); send_keys("\r")
        if not wait_for(lambda s: "PARITY_SLOW" in s, 8.0):
            raise AssertionError("slow prompt not rendered")
        # Echoed input is not proof that the model received it. Cancel an actual in-flight request.
        marker = os.path.join(os.path.dirname(__file__), "slow-request")
        if not wait_for(lambda _: os.path.isfile(marker), 8.0):
            raise AssertionError("slow prompt did not reach loopback provider before cancel")
        os.write(master_fd, b"\x03")
        time.sleep(.12)
        if os.waitpid(pid, os.WNOHANG)[0]:
            raise AssertionError("Pi must interrupt without exiting on first Ctrl+C")
        os.write(master_fd, b"\x03")
        status = wait_exit()
    elif mode == "ctrlq":
        os.write(master_fd, b"\x11")
        status = wait_exit()
    if status is None:
        raise TimeoutError("tui did not exit")
    for _ in range(20):
        if not read_some(0.05):
            break
    print(json.dumps({
        "status": os.waitstatus_to_exitcode(status),
        "restored": "\x1b[?1049l" in output.decode("utf-8", "ignore"),
        "output": output.decode("utf-8", "ignore"),
        "error": error,
    }))
except Exception as exc:
    try:
        os.kill(pid, signal.SIGKILL)
    except OSError:
        pass
    print(json.dumps({"error": str(exc), "output": output.decode("utf-8", "ignore")}))
    sys.exit(1)
`;

async function runPtyDriver(
	fx: Fixture,
	mode: "normal" | "cancel" | "ctrlq",
): Promise<{
	readonly status: number;
	readonly restored: boolean;
	readonly output: string;
	readonly error: string | null;
}> {
	const driverPath = join(fx.root, "parity-pty-driver.py");
	writeFileSync(driverPath, PARITY_DRIVER, { mode: 0o700 });
	const result = await execFileAsync(
		PYTHON,
		[driverPath, process.execPath, CLI_PATH, fx.cwd, fx.agentDir, fx.homeDir, fx.tmpDir, PROVIDER, MODEL, mode],
		{ encoding: "utf8", timeout: 50_000 },
	);
	return JSON.parse(result.stdout) as {
		status: number;
		restored: boolean;
		output: string;
		error: string | null;
	};
}

test(
	"H3b true headless vs real PTY parity: requests, tool roundtrip, 401, empty, no auto-rounds, zero writes",
	{ timeout: 90_000 },
	async () => {
		const headlessFx = makeFixture("headless");
		const ptyFx = makeFixture("pty");
		writeFileSync(
			join(ptyFx.agentDir, "sidebar.json"),
			JSON.stringify({
				schemaVersion: 1,
				open: true,
				activePanel: "plan",
				widthRatio: 0.68,
				compactHeight: 12,
				disabledPanels: [],
			}),
		);
		const headlessStub = await startParityStub();
		const ptyStub = await startParityStub();
		try {
			writeProviderConfig(headlessFx, headlessStub.port);
			writeProviderConfig(ptyFx, ptyStub.port);
			const resolved = await resolveProviderModelRuntime({
				agentDir: headlessFx.agentDir,
				provider: PROVIDER,
				model: MODEL,
			});
			const host = await createRuntimeHost({
				...readOnlyHostOverrides(),
				cwd: headlessFx.cwd,
				agentDir: headlessFx.agentDir,
				homeDir: headlessFx.homeDir,
				tmpDir: headlessFx.tmpDir,
				env: { HOME: headlessFx.homeDir, TMPDIR: headlessFx.tmpDir },
				session: {
					modelRuntime: resolved.modelRuntime,
					model: resolved.model,
					thinkingLevel: "off",
					tools: ["read", "todo_write"],
				},
			});
			try {
				assert.deepEqual([...host.runtime.activeToolNames].sort(), ["read", "todo_write"]);
				const events: RuntimeEvent[] = [];
				const unsubscribe = host.runtime.events.subscribe((event) => events.push(event));
				try {
					const settledEvents: Array<Extract<RuntimeEvent, { type: "agent_settled" }>> = [];
					const runPrompt = async (prompt: string): Promise<void> => {
						const before = events.length;
						await host.runtime.session.prompt(prompt, { origin: "direct-human" });
						const settled = events
							.slice(before)
							.filter(
								(event): event is Extract<RuntimeEvent, { type: "agent_settled" }> =>
									event.type === "agent_settled",
							);
						assert.equal(settled.length, 1, `expected one settlement for ${prompt}`);
						settledEvents.push(settled[0] as Extract<RuntimeEvent, { type: "agent_settled" }>);
					};
					await runPrompt("PARITY_NORMAL");
					const normalSettled = settledEvents[0];
					assert.ok(normalSettled);
					assert.equal(normalSettled.outcome, "completed");
					assert.equal(normalSettled.origin, "direct-human");

					const beforeTool = headlessStub.requests.length;
					await runPrompt("PARITY_TOOL");
					const toolSettled = settledEvents[1];
					assert.ok(toolSettled);
					assert.equal(toolSettled.outcome, "completed");
					assert.equal(
						headlessStub.requests.length - beforeTool,
						2,
						"tool roundtrip must use exactly one follow-up request",
					);
					const toolEvent = events.find((event) => event.type === "tool_end" && event.toolName === "todo_write");
					assert.ok(toolEvent, "headless side must observe todo_write tool_end");
					assert.equal(toolEvent.type === "tool_end" ? toolEvent.isError : true, false);
					const secondToolResult = (headlessStub.requests[beforeTool + 1]?.messages ?? []).find(
						(message) => message.role === "tool" && message.tool_call_id === "call_parity_todo",
					);
					assert.match(String(secondToolResult?.content ?? ""), /Updated todo list: 1 pending/);
					assert.ok(
						host.runtime.session
							.getBranch()
							.some(
								(entry) =>
									entry.type === "message" &&
									entry.message?.role === "toolResult" &&
									entry.message.toolName === "todo_write" &&
									JSON.stringify(entry.message.details).includes("parity todo"),
							),
						"headless effect must contain persisted todo result",
					);

					const before401 = headlessStub.requests.length;
					await runPrompt("PARITY_401");
					const errorSettled = settledEvents[2];
					assert.ok(errorSettled);
					assert.equal(errorSettled.outcome, "error");
					assert.match(errorSettled.error ?? "", /401|auth|unauthori/i);
					assert.equal((errorSettled.error ?? "").includes(SECRET), false);
					assert.equal(headlessStub.requests.length - before401, 1, "401 must not retry or auto-round");

					const beforeEmpty = headlessStub.requests.length;
					await runPrompt("PARITY_EMPTY");
					const emptySettled = settledEvents[3];
					assert.ok(emptySettled);
					assert.equal(emptySettled.outcome, "empty");
					assert.equal(headlessStub.requests.length - beforeEmpty, 1, "empty must not retry or auto-round");
					const requestCountAfterHeadless = headlessStub.requests.length;
					await new Promise((resolve) => setTimeout(resolve, 250));
					assert.equal(
						headlessStub.requests.length,
						requestCountAfterHeadless,
						"headless must not schedule extra rounds",
					);
					assert.deepEqual(readdirSync(headlessFx.workspaceDir), [], "headless must not write workspace files");
				} finally {
					unsubscribe();
				}
			} finally {
				await host.dispose();
			}

			const ptyResult = await runPtyDriver(ptyFx, "normal");
			assert.equal(ptyResult.error, null, String(ptyResult.error));
			assert.equal(ptyResult.status, 0);
			assert.equal(ptyResult.restored, true);
			assert.ok(ptyResult.output.includes("\x1b[?1049h"));
			assert.match(ptyResult.output, /PARITY_NORMAL_REPLY/);
			assert.match(ptyResult.output, /PARITY_TOOL_DONE/);
			assert.match(ptyResult.output, /Todos[\s\S]*0\/1[\s\S]*○[^\n]*parity todo/);
			assert.doesNotMatch(ptyResult.output, /tool todo_write: ok/);
			assert.match(ptyResult.output, /error:.*401/i);
			assert.match(ptyResult.output, /model returned an empty response/);
			assert.equal(ptyResult.output.includes(SECRET), false, "PTY must not leak fixture secret");
			assert.deepEqual(readdirSync(ptyFx.workspaceDir), [], "PTY run must not write workspace files");

			assert.equal(
				ptyStub.requests.length,
				headlessStub.requests.length,
				"both sides must issue the same number of model requests",
			);
			const identity = new Set([`PhysGoAgent/${metadata.version}`]);
			assert.deepEqual(headlessStub.agents, identity);
			assert.deepEqual(ptyStub.agents, identity);
			for (let index = 0; index < headlessStub.requests.length; index += 1) {
				const headlessNorm = normalizedRequest(headlessStub.requests[index] as RecordedRequest, headlessFx.root);
				const ptyNorm = normalizedRequest(ptyStub.requests[index] as RecordedRequest, ptyFx.root);
				assert.deepEqual(ptyNorm.tools, headlessNorm.tools, `tools mismatch at request ${index}`);
				assert.deepEqual(
					ptyNorm.toolSchemas,
					headlessNorm.toolSchemas,
					`tool schemas mismatch at request ${index}`,
				);
				assert.deepEqual(ptyNorm.messages, headlessNorm.messages, `messages mismatch at request ${index}`);
			}
			const ptyToolResultRequest = ptyStub.requests.find((request) =>
				(request.messages ?? []).some(
					(message) => message.role === "tool" && message.tool_call_id === "call_parity_todo",
				),
			);
			assert.ok(ptyToolResultRequest, "PTY side must return tool result to model");
			const ptyToolMessages = (ptyToolResultRequest.messages ?? []).filter((message) => message.role === "tool");
			assert.ok(
				ptyToolMessages.some((message) => String(message.content).includes("Updated todo list: 1 pending")),
				"PTY tool result must match headless effect",
			);
			const ptySessionDir = join(ptyFx.agentDir, "sessions");
			const sessionFiles = readdirSync(ptySessionDir).filter((name) => name.endsWith(".jsonl"));
			assert.ok(sessionFiles.length > 0, "PTY must persist its session branch");
			const sessionText = readFileSync(join(ptySessionDir, sessionFiles[0] as string), "utf8");
			assert.match(sessionText, /Updated todo list: 1 pending/);
			assert.match(sessionText, /parity todo/);

			const beforeAfterPty = ptyStub.requests.length;
			await new Promise((resolve) => setTimeout(resolve, 250));
			assert.equal(ptyStub.requests.length, beforeAfterPty, "PTY must not schedule extra rounds after 401/empty");
		} finally {
			await headlessStub.close();
			await ptyStub.close();
			rmSync(headlessFx.root, { recursive: true, force: true });
			rmSync(ptyFx.root, { recursive: true, force: true });
		}
	},
);

test(
	"H3b true headless cancellation and no-trusted-approval fail closed with zero writes",
	{ timeout: 60_000 },
	async () => {
		const cancelFx = makeFixture("cancel-headless");
		const ptyFx = makeFixture("cancel-pty");
		const cancelStub = await startParityStub();
		const ptyStub = await startParityStub(() => writeFileSync(join(ptyFx.root, "slow-request"), "ready"));
		const approvalFx = makeFixture("approval-headless", join(process.cwd(), ".tmp"));
		const approvalStub = await startParityStub();
		try {
			writeProviderConfig(cancelFx, cancelStub.port);
			writeProviderConfig(ptyFx, ptyStub.port);
			const resolved = await resolveProviderModelRuntime({
				agentDir: cancelFx.agentDir,
				provider: PROVIDER,
				model: MODEL,
			});
			const host = await createRuntimeHost({
				...readOnlyHostOverrides(),
				cwd: cancelFx.cwd,
				agentDir: cancelFx.agentDir,
				homeDir: cancelFx.homeDir,
				tmpDir: cancelFx.tmpDir,
				env: { HOME: cancelFx.homeDir, TMPDIR: cancelFx.tmpDir },
				session: {
					modelRuntime: resolved.modelRuntime,
					model: resolved.model,
					thinkingLevel: "off",
					tools: ["read", "todo_write"],
				},
			});
			try {
				let settled: Extract<RuntimeEvent, { type: "agent_settled" }> | undefined;
				const unsubscribe = host.runtime.events.subscribe((event) => {
					if (event.type === "agent_settled") settled = event;
				});
				try {
					const promptPromise = host.runtime.session.prompt("PARITY_SLOW", { origin: "direct-human" });
					const deadline = Date.now() + 5000;
					while (Date.now() < deadline && cancelStub.requests.length === 0) {
						await new Promise((resolve) => setTimeout(resolve, 10));
					}
					assert.equal(cancelStub.requests.length, 1, "headless slow request must reach model before abort");
					await host.runtime.session.abort();
					await promptPromise.catch(() => {});
					const settleDeadline = Date.now() + 3000;
					while (Date.now() < settleDeadline && settled === undefined) {
						await new Promise((resolve) => setTimeout(resolve, 10));
					}
					assert.ok(settled, "aborted headless run must settle");
					assert.equal(settled.outcome, "aborted");
					assert.equal(cancelStub.requests.length, 1, "headless cancellation must not retry");
					const settledAt = cancelStub.requests.length;
					await new Promise((resolve) => setTimeout(resolve, 250));
					assert.equal(cancelStub.requests.length, settledAt);
					assert.deepEqual(
						readdirSync(cancelFx.workspaceDir),
						[],
						"cancelled headless run must not write workspace files",
					);
				} finally {
					unsubscribe();
				}
			} finally {
				await host.dispose();
			}

			const ptyResult = await runPtyDriver(ptyFx, "cancel");
			assert.equal(ptyResult.error, null, String(ptyResult.error));
			assert.equal(ptyResult.status, 0, "Pi double Ctrl+C performs a normal interactive shutdown");
			assert.equal(ptyResult.restored, true);
			assert.equal(ptyStub.requests.length, 1, "PTY Ctrl+C must stop once without retry");
			assert.equal(ptyResult.output.includes("SHOULD_NOT_COMPLETE"), false);
			assert.deepEqual(readdirSync(ptyFx.workspaceDir), [], "cancelled PTY run must not write workspace files");

			// Interactive tool without a trusted approval port: explicit role/tool policy, never default TUI.
			writeProviderConfig(approvalFx, approvalStub.port);
			const approvalResolved = await resolveProviderModelRuntime({
				agentDir: approvalFx.agentDir,
				provider: PROVIDER,
				model: MODEL,
			});
			const approvalHost = await createRuntimeHost({
				...readOnlyHostOverrides(),
				// The product's private tmp policy applies even to checkouts under /tmp.
				// Keep the explicit write-only role and omit all approval ports.
				productTools: true,
				cwd: approvalFx.cwd,
				agentDir: approvalFx.agentDir,
				homeDir: approvalFx.homeDir,
				tmpDir: approvalFx.tmpDir,
				env: { HOME: approvalFx.homeDir, TMPDIR: approvalFx.tmpDir },
				session: {
					modelRuntime: approvalResolved.modelRuntime,
					model: approvalResolved.model,
					thinkingLevel: "off",
					tools: ["write"],
				},
			});
			try {
				const events: RuntimeEvent[] = [];
				const unsubscribe = approvalHost.runtime.events.subscribe((event) => events.push(event));
				try {
					assert.deepEqual([...approvalHost.runtime.activeToolNames], ["write"]);
					await approvalHost.runtime.session.prompt("PARITY_WRITE_OUTSIDE", { origin: "direct-human" });
					const toolEnd = events.find((event) => event.type === "tool_end");
					assert.ok(toolEnd);
					assert.equal(toolEnd.type === "tool_end" ? toolEnd.isError : false, true);
					const branch = approvalHost.runtime.session.getBranch();
					const toolResult = branch.find(
						(entry) =>
							entry.type === "message" &&
							entry.message?.role === "toolResult" &&
							entry.message.toolName === "write",
					);
					assert.ok(toolResult);
					assert.equal(toolResult.type === "message" ? toolResult.message?.isError : false, true);
					assert.equal(
						approvalStub.requests.length,
						2,
						"interactive denial must report tool error once and finish",
					);
					assert.equal(existsSync(join(approvalFx.root, "escape-parity.txt")), false);
					assert.equal(existsSync(join(approvalFx.cwd, "escape-parity.txt")), false);
					assert.deepEqual(readdirSync(approvalFx.cwd), []);
					const settled = events.find((event) => event.type === "agent_settled");
					assert.ok(settled);
					const countAfter = approvalStub.requests.length;
					await new Promise((resolve) => setTimeout(resolve, 250));
					assert.equal(approvalStub.requests.length, countAfter, "interactive denial must not auto-round");
				} finally {
					unsubscribe();
				}
			} finally {
				await approvalHost.dispose();
			}
		} finally {
			await cancelStub.close();
			await ptyStub.close();
			await approvalStub.close();
			rmSync(cancelFx.root, { recursive: true, force: true });
			rmSync(ptyFx.root, { recursive: true, force: true });
			rmSync(approvalFx.root, { recursive: true, force: true });
		}
	},
);

test("runHeadlessSmoke exposes explicit task outcome and CLI exit distinguishes empty from completed", async () => {
	const fx = makeFixture("smoke-outcome");
	try {
		const completed = await runHeadlessSmoke({
			cwd: fx.cwd,
			agentDir: fx.agentDir,
			homeDir: fx.homeDir,
			tmpDir: fx.tmpDir,
			prompt: "completed probe",
			fauxReply: "done",
			hostOverrides: readOnlyHostOverrides(),
		});
		assert.equal(completed.ok, true);
		assert.equal(completed.taskOutcome, "completed");
		assert.equal(completed.settled?.outcome, "completed");
		assert.equal(completed.assistantText, "done");

		const empty = await runHeadlessSmoke({
			cwd: fx.cwd,
			agentDir: fx.agentDir,
			homeDir: fx.homeDir,
			tmpDir: fx.tmpDir,
			prompt: "empty probe",
			fauxReply: "",
			hostOverrides: readOnlyHostOverrides(),
		});
		assert.equal(empty.ok, false);
		assert.equal(empty.taskOutcome, "empty");
		assert.equal(empty.settled?.outcome, "empty");
		assert.equal(empty.assistantText, "");

		const cli = execFileAsync(
			process.execPath,
			[
				CLI_PATH,
				"headless-smoke",
				"--cwd",
				fx.cwd,
				"--agent-dir",
				fx.agentDir,
				"--home-dir",
				fx.homeDir,
				"--tmp-dir",
				fx.tmpDir,
				"--prompt",
				"empty cli probe",
				"--faux-reply",
				"",
			],
			{ encoding: "utf8" },
		);
		await assert.rejects(cli, (error: unknown) => {
			assert.ok(error && typeof error === "object" && "code" in error && error.code === 1);
			const stdout = error && typeof error === "object" && "stdout" in error ? String(error.stdout) : "";
			const parsed = JSON.parse(stdout) as { ok?: boolean; taskOutcome?: string; settled?: { outcome?: string } };
			assert.equal(parsed.ok, false);
			assert.equal(parsed.taskOutcome, "empty");
			assert.equal(parsed.settled?.outcome, "empty");
			return true;
		});
	} finally {
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("H3b real PTY idle Ctrl+Q exits 0 and restores terminal screen", async () => {
	const fx = makeFixture("pty-ctrlq");
	try {
		writeProviderConfig(fx, 9);
		const result = await runPtyDriver(fx, "ctrlq");
		assert.equal(result.error, null, String(result.error));
		assert.equal(result.status, 0);
		assert.equal(result.restored, true);
		assert.ok(result.output.includes("\x1b[?1049h"));
		assert.ok(result.output.includes("\x1b[?1049l"));
		assert.deepEqual(readdirSync(fx.workspaceDir), []);
	} finally {
		rmSync(fx.root, { recursive: true, force: true });
	}
});
