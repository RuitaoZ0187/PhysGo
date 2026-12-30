import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const PYTHON = "python3";
const CLI_PATH = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const DRIVER = fileURLToPath(new URL("./fixtures/pty-drive.py", import.meta.url));

test("native tui runs in a real PTY, accepts editor input, streams reply and restores terminal on /quit", async () => {
	const root = mkdtempSync(join(tmpdir(), "physgo-cli-pty-"));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir);
	try {
		const result = await execFileAsync(PYTHON, [DRIVER, process.execPath, CLI_PATH, cwd, agentDir, homeDir, tmpDir], {
			encoding: "utf8",
			timeout: 30000,
		});
		const parsed = JSON.parse(result.stdout) as { status: number; output: string; error?: string };
		assert.equal(parsed.error, undefined);
		assert.equal(parsed.status, 0);
		assert.match(parsed.output, /█▀▀▀▄/);
		assert.doesNotMatch(parsed.output, /PhysGo native TUI|native editor/);
		assert.match(parsed.output, /hello pty/);
		assert.match(parsed.output, /offline tui reply/);
		assert.ok(parsed.output.includes("\x1b[?1049h"), "entered alt screen");
		assert.ok(parsed.output.includes("\x1b[?1049l"), "restored alt screen");
		assert.deepEqual(readdirSync(cwd), []);
		assert.ok(readdirSync(join(agentDir, "sessions")).some((name) => name.includes("pty-s1")));
		assert.deepEqual(readdirSync(homeDir), []);
		assert.deepEqual(readdirSync(tmpDir), []);
		assert.deepEqual(readdirSync(agentDir).sort(), ["open-tui.json", "physgo", "sessions"]);
		const profile = join(agentDir, "open-tui.json");
		assert.equal(statSync(profile).mode & 0o777, 0o600);
		assert.deepEqual(JSON.parse(readFileSync(profile, "utf8")), {
			enabled: true,
			header: true,
			cursorStyle: "block",
			toolView: { mode: "compact", extensionTools: true },
		});
		assert.ok(parsed.output.includes("\x1b[?25h"), "cursor restored");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

const SYNTHETIC_SECRET = "sk-redact-me-123456789";
const PROVIDER = "reviewlocal";
const MODEL = "demo";

// Self-contained PTY driver written into this test's own temp root at runtime
// (never persisted into the repository). It uses a clean env and records the
// complete terminal stream plus exit status.
const PROVIDER_PTY_DRIVER = String.raw`#!/usr/bin/env python3
import fcntl
import json
import os
import pty
import select
import struct
import sys
import termios
import time

if len(sys.argv) != 9:
    print(json.dumps({"error": "usage: pty-provider.py <node> <cli> <cwd> <agent_dir> <home_dir> <tmp_dir> <provider> <model>"}))
    sys.exit(2)
node_bin, cli_path, cwd, agent_dir, home_dir, tmp_dir, provider, model = sys.argv[1:]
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
                         "--provider", provider, "--model", model,
                         "--session-action", "new", "--session-id", "pty-provider-s1"], env)

output = bytearray()
deadline = time.time() + 25.0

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

def send_keys(text, delay=0.02):
    for ch in text:
        os.write(master_fd, ch.encode())
        time.sleep(delay)

status = None
try:
    if not wait_for(lambda s: "█▀▀▀▄" in s, 10.0):
        raise AssertionError("banner not rendered")
    send_keys("SUCCESS_PROBE")
    send_keys("\r")
    if not wait_for(lambda s: "first success reply" in s, 10.0):
        raise AssertionError("first reply not rendered")
    send_keys("ERROR_PROBE")
    send_keys("\r")
    wait_for(lambda s: "error:" in s, 5.0)
    send_keys("/quit")
    send_keys("\r")
    while time.time() < deadline:
        read_some(0.2)
        done, status = os.waitpid(pid, os.WNOHANG)
        if done == pid:
            break
    else:
        os.kill(pid, 9)
        raise TimeoutError("tui did not exit after /quit")
    for _ in range(10):
        if not read_some(0.1):
            break
    print(json.dumps({"status": os.waitstatus_to_exitcode(status), "output": output.decode("utf-8", "ignore")}))
except Exception as exc:
    try:
        os.kill(pid, 9)
    except OSError:
        pass
    print(json.dumps({"error": str(exc), "output": output.decode("utf-8", "ignore")}))
    sys.exit(1)
`;

const SSE_CHUNK = (model: string, delta: Record<string, unknown>, finishReason: string | null): string =>
	`data: ${JSON.stringify({
		id: "chatcmpl-stub",
		object: "chat.completion.chunk",
		created: 1700000000,
		model,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	})}\n\n`;

async function startStubModelServer(): Promise<{ server: Server; port: number }> {
	const server = createServer((request, response) => {
		let raw = "";
		request.setEncoding("utf8");
		request.on("data", (chunk: string) => {
			raw += chunk;
		});
		request.on("end", () => {
			if (raw.includes("ERROR_PROBE")) {
				response.writeHead(401, {
					"content-type": "application/json",
					"www-authenticate": 'Bearer error="invalid_token"',
				});
				response.end(
					JSON.stringify({
						error: {
							message: `401 unauthorized: fixture auth failure api_key=${SYNTHETIC_SECRET}`,
							type: "authentication_error",
							code: "invalid_api_key",
						},
					}),
				);
				return;
			}
			response.writeHead(200, {
				"content-type": "text/event-stream",
				"cache-control": "no-cache",
				connection: "keep-alive",
			});
			response.end(
				`${SSE_CHUNK(MODEL, { role: "assistant", content: "first success reply" }, null)}${SSE_CHUNK(MODEL, {}, "stop")}data: [DONE]\n\n`,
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
	return { server, port: address.port };
}

test("native tui surfaces a redacted auth failure after a successful reply and restores the terminal", async () => {
	const root = mkdtempSync(join(tmpdir(), "physgo-cli-pty-auth-"));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	const driverPath = join(root, "pty-provider-drive.py");
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir);
	writeFileSync(driverPath, PROVIDER_PTY_DRIVER, { mode: 0o700 });

	let stub: { server: Server; port: number } | undefined;
	try {
		stub = await startStubModelServer();
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					[PROVIDER]: {
						baseUrl: `http://127.0.0.1:${stub.port}/v1`,
						api: "openai-completions",
						models: [{ id: MODEL, name: "Local Stub Model" }],
					},
				},
			}),
		);
		writeFileSync(
			join(agentDir, "auth.json"),
			JSON.stringify({ [PROVIDER]: { type: "api_key", key: SYNTHETIC_SECRET } }),
		);

		const result = await execFileAsync(
			PYTHON,
			[driverPath, process.execPath, CLI_PATH, cwd, agentDir, homeDir, tmpDir, PROVIDER, MODEL],
			{ encoding: "utf8", timeout: 30000 },
		);
		const parsed = JSON.parse(result.stdout) as { status: number; output: string; error?: string };

		assert.equal(parsed.error, undefined);
		assert.equal(parsed.status, 0, "process exits cleanly after /quit");
		assert.ok(parsed.output.includes("\x1b[?1049h"), "entered alt screen");
		assert.ok(parsed.output.includes("\x1b[?1049l"), "restored alt screen");
		assert.match(parsed.output, /first success reply/, "successful first reply remains visible");
		assert.match(parsed.output, /ERROR_PROBE/, "second prompt was submitted");
		assert.match(parsed.output, /error:/, "401 failure is rendered as a visible error line");
		assert.match(parsed.output, /401|auth|unauthori/i, "failure reason remains visible");
		assert.ok(!parsed.output.includes(SYNTHETIC_SECRET), "raw synthetic API key must not leak into TUI output");
		assert.match(parsed.output, /\[redacted\]/, "redaction marker is visible in TUI output");
		assert.deepEqual(readdirSync(cwd), []);
		assert.deepEqual(readdirSync(homeDir), []);
		assert.deepEqual(readdirSync(tmpDir), []);
	} finally {
		if (stub !== undefined) {
			stub.server.closeAllConnections?.();
			await new Promise<void>((resolve) => stub?.server.close(() => resolve()) ?? resolve());
		}
		rmSync(root, { recursive: true, force: true });
	}
});
