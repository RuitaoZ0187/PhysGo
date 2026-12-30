import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Terminal } from "@earendil-works/pi-tui";
import { TranscriptViewComponent } from "@physgo/ui/transcript-view";
import { createNativeTuiController } from "./archive/controller.ts";

const execFileAsync = promisify(execFile);
const PYTHON = "python3";
const CLI_PATH = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const PROVIDER = "h3blocal";
const MODEL = "demo";

class FakeTerminal implements Terminal {
	columns: number;
	rows: number;
	writes: string[] = [];
	started = false;
	inputHandler?: (data: string) => void;
	resizeHandler?: () => void;
	constructor(columns = 100, rows = 30) {
		this.columns = columns;
		this.rows = rows;
	}
	start(onInput: (data: string) => void, onResize: () => void): void {
		this.started = true;
		this.inputHandler = onInput;
		this.resizeHandler = onResize;
	}
	stop(): void {
		this.started = false;
	}
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.writes.push(data);
	}
	get kittyProtocolActive(): boolean {
		return false;
	}
	moveBy(): void {}
	hideCursor(): void {
		this.writes.push("\x1b[?25l");
	}
	showCursor(): void {
		this.writes.push("\x1b[?25h");
	}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	setProgramStatus(): void {}
	sendInput(data: string): void {
		this.inputHandler?.(data);
	}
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
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir, { recursive: true });
	return { root, cwd, agentDir, homeDir, tmpDir };
}

function stripAnsi(text: string): string {
	return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b./g, "");
}

function sseChunk(delta: Record<string, unknown>, finishReason: string | null): string {
	return `data: ${JSON.stringify({
		id: "chatcmpl-h3b",
		object: "chat.completion.chunk",
		created: 1700000000,
		model: MODEL,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	})}\n\n`;
}

async function startStub(): Promise<{ server: Server; port: number; requests: Record<string, unknown>[] }> {
	const requests: Record<string, unknown>[] = [];
	const server = createServer((request, response) => {
		let raw = "";
		request.setEncoding("utf8");
		request.on("data", (chunk: string) => {
			raw += chunk;
		});
		request.on("end", () => {
			requests.push(JSON.parse(raw) as Record<string, unknown>);
			response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			response.end(
				`${sseChunk({ role: "assistant", content: "equivalence reply" }, null)}${sseChunk({}, "stop")}data: [DONE]\n\n`,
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
		throw new Error("stub server did not bind a port");
	}
	return { server, port: address.port, requests };
}

function writeProviderConfig(fx: ReturnType<typeof makeFixture>, port: number): void {
	writeFileSync(
		join(fx.agentDir, "models.json"),
		JSON.stringify({
			providers: {
				[PROVIDER]: {
					baseUrl: `http://127.0.0.1:${port}/v1`,
					api: "openai-completions",
					models: [{ id: MODEL, name: "Local H3b Model" }],
				},
			},
		}),
	);
	writeFileSync(
		join(fx.agentDir, "auth.json"),
		JSON.stringify({ [PROVIDER]: { type: "api_key", key: "local-synthetic" } }),
	);
}

const PROVIDER_PTY_DRIVER = String.raw`#!/usr/bin/env python3
import fcntl, json, os, pty, select, struct, sys, termios, time
if len(sys.argv) != 9:
    print(json.dumps({"error": "usage"})); sys.exit(2)
node_bin, cli_path, cwd, agent_dir, home_dir, tmp_dir, provider, model = sys.argv[1:]
pid, master_fd = pty.fork()
if pid == 0:
    os.chdir(cwd)
    try:
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 32, 124, 0, 0))
    except OSError:
        pass
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": home_dir, "TMPDIR": tmp_dir,
           "PI_CODING_AGENT_DIR": agent_dir, "TERM": "xterm-256color", "LANG": "C.UTF-8",
           "NODE_OPTIONS": "--max-old-space-size=1024"}
    os.execve(node_bin, [node_bin, cli_path, "tui", "--cwd", cwd, "--agent-dir", agent_dir,
                         "--home-dir", home_dir, "--tmp-dir", tmp_dir, "--minimal-tools", "--provider", provider,
                         "--model", model, "--session-action", "new", "--session-id", "h3b-pty"], env)
output = bytearray()
deadline = time.time() + 20.0
def read_some(timeout=0.5):
    if time.time() > deadline: raise TimeoutError("deadline")
    ready, _, _ = select.select([master_fd], [], [], timeout)
    if ready:
        try: chunk = os.read(master_fd, 65536)
        except OSError: return False
        if not chunk: return False
        output.extend(chunk); return True
    return False
def wait_for(predicate, timeout):
    end = time.time() + timeout
    while time.time() < end:
        if predicate(output.decode("utf-8", "ignore")): return True
        read_some(0.2)
    return predicate(output.decode("utf-8", "ignore"))
def send_keys(text):
    for ch in text:
        os.write(master_fd, ch.encode()); time.sleep(0.01)
status = None
try:
    if not wait_for(lambda s: "█▀▀▀▄" in s, 10.0): raise AssertionError("banner not rendered")
    send_keys("equivalence prompt"); send_keys("\r")
    if not wait_for(lambda s: "equivalence reply" in s, 10.0): raise AssertionError("reply not rendered")
    send_keys("/quit"); send_keys("\r")
    while time.time() < deadline:
        read_some(0.2)
        done, status = os.waitpid(pid, os.WNOHANG)
        if done == pid: break
    else:
        os.kill(pid, 9); raise TimeoutError("no exit")
    for _ in range(10):
        if not read_some(0.1): break
    print(json.dumps({"status": os.waitstatus_to_exitcode(status), "output": output.decode("utf-8", "ignore")}))
except Exception as exc:
    try: os.kill(pid, 9)
    except OSError: pass
    print(json.dumps({"error": str(exc), "output": output.decode("utf-8", "ignore")})); sys.exit(1)
`;

test("H3b: archived fixture preserves the former PhysgoApp wiring (no legacy spike entry)", () => {
	const nativeTui = readFileSync(new URL("./archive/controller.ts", import.meta.url), "utf8");
	const appHost = readFileSync(new URL("../../ui/test/archive/native-app-host.ts", import.meta.url), "utf8");
	assert.equal(nativeTui.includes("createNativeUiHostSpike"), false);
	assert.equal(nativeTui.includes("createNativeAppHost"), true);
	assert.equal(appHost.includes("class PhysgoApp") || appHost.includes("new PhysgoApp"), true);
	assert.equal(appHost.includes("new TuiAltScreen"), false);
	assert.equal(appHost.includes("@earendil-works/pi-coding-agent"), false);
});

test("H3b: formal PhysgoApp host exposes formal components, command completion, notification queue and resize", async () => {
	const fx = makeFixture("h3b-host");
	const terminal = new FakeTerminal(100, 30);
	const controller = await createNativeTuiController({
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		homeDir: fx.homeDir,
		tmpDir: fx.tmpDir,
		fauxReply: "formal reply",
		terminal,
		hostOverrides: { includeSubagents: false, includeWebResearch: false, goalFeatureOptions: { autoRound: false } },
	});
	try {
		assert.ok(controller.host.transcriptView instanceof TranscriptViewComponent);
		const suggestions = await controller.host.autocomplete.getSuggestions(["/go"], 0, 3, {
			signal: new AbortController().signal,
		});
		assert.ok(suggestions?.items.some((item) => item.value === "/goal"));
		const exact = await controller.host.autocomplete.getSuggestions(["/goal"], 0, 5, {
			signal: new AbortController().signal,
		});
		assert.equal(exact, null);

		controller.start();
		const approval = controller.host.approvalPort.requestApproval({
			requestId: "h3b-approval",
			toolCallId: "call-h3b",
			toolName: "write",
			title: "Formal dock approval",
		});
		let rendered = stripAnsi(controller.render(100).join("\n"));
		assert.match(rendered, /Formal dock approval/);
		assert.match(rendered, /❯ ● approve/);
		controller.host.notificationPort.notify({ source: "goal", content: "pause could not be persisted" });
		assert.equal(controller.host.pendingNotificationCount, 1);
		rendered = stripAnsi(controller.render(100).join("\n"));
		assert.equal(rendered.includes("pause could not be persisted"), false);
		terminal.sendInput("\r");
		assert.equal((await approval).status, "approved");
		assert.equal(controller.host.pendingNotificationCount, 0);
		rendered = stripAnsi(controller.render(100).join("\n"));
		assert.match(rendered, /pause could not be persisted/);
		assert.match(rendered, /notice \[goal\]/);

		await controller.submit("wide 字符宽测试 and some long text ".repeat(2));
		await controller.whenIdle();
		controller.host.resize(60, 18);
		rendered = stripAnsi(controller.render(60).join("\n"));
		assert.match(rendered, /wide 字符宽测试/);
		for (const line of rendered.split("\n")) {
			assert.ok([...line].length <= 160, `resized render line too long: ${line.length}`);
		}
		controller.stop();
		assert.ok(terminal.output.includes("\x1b[?1049h"));
		assert.ok(terminal.output.includes("\x1b[?1049l"));
		assert.ok(terminal.output.includes("\x1b[?25h"));
	} finally {
		await controller.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("H3b: headless controller and real PTY run the same prompt with equivalent request, actions and terminal restore", async () => {
	const fx = makeFixture("h3b-equiv");
	let stub: { server: Server; port: number; requests: Record<string, unknown>[] } | undefined;
	try {
		stub = await startStub();
		writeProviderConfig(fx, stub.port);
		const events: string[] = [];
		const terminal = new FakeTerminal(124, 32);
		const controller = await createNativeTuiController({
			cwd: fx.cwd,
			agentDir: fx.agentDir,
			homeDir: fx.homeDir,
			tmpDir: fx.tmpDir,
			fauxReply: "unused",
			provider: PROVIDER,
			model: MODEL,
			terminal,
			hostOverrides: {
				includeSubagents: false,
				includeWebResearch: false,
				goalFeatureOptions: { autoRound: false },
			},
		});
		try {
			controller.runtime.events.subscribe((event) =>
				events.push(`${event.type}:${event.type === "agent_settled" ? event.outcome : ""}`),
			);
			await controller.submit("equivalence prompt");
			await controller.whenIdle();
			const rendered = stripAnsi(controller.render(124).join("\n"));
			assert.match(rendered, /equivalence prompt/);
			assert.match(rendered, /equivalence reply/);
			assert.ok(events.includes("turn_start:"));
			assert.ok(events.includes("agent_settled:completed"));
			assert.equal(terminal.output.includes("\x1b[?1049h"), true);
			const requestHeadless = stub.requests[0] as {
				messages?: { role?: string; content?: unknown }[];
				tools?: { function?: { name?: string } }[];
			};
			const headlessTools = (requestHeadless.tools ?? [])
				.map((tool) => tool.function?.name)
				.filter(Boolean)
				.sort();
			const headlessPrompt = JSON.stringify(requestHeadless.messages ?? []);
			assert.match(headlessPrompt, /equivalence prompt/);
			controller.stop();
			assert.equal(terminal.output.includes("\x1b[?1049l"), true);
			assert.equal(terminal.output.includes("\x1b[?25h"), true);

			const driverPath = join(fx.root, "pty-driver.py");
			writeFileSync(driverPath, PROVIDER_PTY_DRIVER, { mode: 0o700 });
			const beforePtyRequests = stub.requests.length;
			const result = await execFileAsync(
				PYTHON,
				[driverPath, process.execPath, CLI_PATH, fx.cwd, fx.agentDir, fx.homeDir, fx.tmpDir, PROVIDER, MODEL],
				{ encoding: "utf8", timeout: 30000 },
			);
			const parsed = JSON.parse(result.stdout) as { status: number; output: string; error?: string };
			assert.equal(parsed.error, undefined);
			assert.equal(parsed.status, 0);
			assert.match(parsed.output, /equivalence prompt/);
			assert.match(parsed.output, /equivalence reply/);
			assert.ok(parsed.output.includes("\x1b[?1049h"));
			assert.ok(parsed.output.includes("\x1b[?1049l"));
			const requestPty = stub.requests[beforePtyRequests] as {
				messages?: { role?: string; content?: unknown }[];
				tools?: { function?: { name?: string } }[];
			};
			assert.ok(requestPty);
			const ptyTools = (requestPty.tools ?? [])
				.map((tool) => tool.function?.name)
				.filter(Boolean)
				.sort();
			assert.deepEqual(ptyTools, headlessTools);
			const ptyMessages = requestPty.messages ?? [];
			assert.match(JSON.stringify(ptyMessages), /equivalence prompt/);
			assert.equal(
				ptyMessages.some((message) => message.role === "system" || message.role === "developer"),
				true,
			);
			assert.equal(
				(requestHeadless.messages ?? []).some(
					(message) => message.role === "system" || message.role === "developer",
				),
				true,
			);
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

test("H3b: stale generation dialog/question/notification ports fail closed after session switch", async () => {
	const fx = makeFixture("h3b-generation");
	const terminal = new FakeTerminal(100, 30);
	const controller = await createNativeTuiController({
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		homeDir: fx.homeDir,
		tmpDir: fx.tmpDir,
		fauxReply: "generation reply",
		terminal,
		hostOverrides: { includeSubagents: false, includeWebResearch: false, goalFeatureOptions: { autoRound: false } },
	});
	try {
		controller.start();
		const stale = controller.host.portsForGeneration(1);
		controller.host.invalidateSession("session changed", 2);

		const staleDecision = await stale.decisionPort.request({
			requestId: "stale-decision",
			kind: "tool_approval",
			title: "Stale decision",
		});
		assert.deepEqual(staleDecision, { requestId: "stale-decision", action: "cancel" });
		const staleApproval = await stale.approvalPort.requestApproval({
			requestId: "stale-approval",
			toolCallId: "stale-call",
			toolName: "write",
			title: "Stale approval",
		});
		assert.equal(staleApproval.status, "cancelled");
		const staleQuestion = await stale.questionPort.ask({
			requestId: "stale-question",
			timeoutMs: undefined,
			questions: [],
		} as never);
		assert.equal(staleQuestion.status, "cancelled");
		await stale.notificationPort.notify({ source: "goal", content: "stale generation notice" });
		assert.equal(controller.host.pendingNotificationCount, 0);
		assert.equal(stripAnsi(controller.render(100).join("\n")).includes("stale generation notice"), false);

		const current = controller.host.portsForGeneration(2);
		const approval = current.approvalPort.requestApproval({
			requestId: "current-approval",
			toolCallId: "current-call",
			toolName: "write",
			title: "Current generation approval",
		});
		const rendered = stripAnsi(controller.render(100).join("\n"));
		assert.match(rendered, /Current generation approval/);
		terminal.sendInput("\r");
		assert.equal((await approval).status, "approved");
	} finally {
		await controller.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});
