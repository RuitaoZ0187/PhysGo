import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { Terminal } from "@earendil-works/pi-tui";
import { runHeadlessSmoke } from "../src/headless-smoke.ts";
import { createNativeTuiController } from "./archive/controller.ts";

const execFileAsync = promisify(execFile);
const CLI_PATH = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const NODE = process.execPath;
const PRODUCT_VERSION: string = JSON.parse(
	readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
).version;
const versionOutput = `physgo ${PRODUCT_VERSION}\n`;

type ProcessResult = { code: number; stdout: string; stderr: string };

async function runProcess(
	command: string,
	args: readonly string[],
	options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<ProcessResult> {
	try {
		const result = await execFileAsync(command, args, { encoding: "utf8", ...options });
		return { code: 0, stdout: result.stdout, stderr: result.stderr };
	} catch (error: unknown) {
		if (
			error !== null &&
			typeof error === "object" &&
			"code" in error &&
			typeof error.code === "number" &&
			"stdout" in error &&
			"stderr" in error
		) {
			return { code: error.code, stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? "") };
		}
		throw error;
	}
}

function isolatedEnv(homeDir: string, tmpDir: string, agentDir: string): NodeJS.ProcessEnv {
	return {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: homeDir,
		TMPDIR: tmpDir,
		PI_CODING_AGENT_DIR: agentDir,
		...(process.env.LANG === undefined ? {} : { LANG: process.env.LANG }),
	};
}

test("cli exposes its own version and runtime-check without the Pi bundle", async () => {
	const version = await execFileAsync(NODE, [CLI_PATH, "--version"], { encoding: "utf8" });
	assert.equal(version.stdout, versionOutput);

	const dir = mkdtempSync(join(tmpdir(), "physgo-cli-"));
	try {
		const check = await execFileAsync(
			NODE,
			[CLI_PATH, "runtime-check", "--cwd", dir, "--agent-dir", join(dir, "agent")],
			{ encoding: "utf8" },
		);
		const summary = JSON.parse(check.stdout) as {
			ok: boolean;
			sessionId: string;
			cwd: string;
			extensionCount: number;
		};
		assert.equal(summary.ok, true);
		assert.ok(summary.sessionId.length > 0);
		assert.equal(summary.cwd, dir);
		assert.equal(summary.extensionCount, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("cli runtime-check without --agent-dir does not write into cwd", async () => {
	const dir = mkdtempSync(join(tmpdir(), "physgo-cli-"));
	try {
		const check = await execFileAsync(NODE, [CLI_PATH, "runtime-check", "--cwd", dir], { encoding: "utf8" });
		const summary = JSON.parse(check.stdout) as { ok: boolean; extensionCount: number };
		assert.equal(summary.ok, true);
		assert.equal(summary.extensionCount, 0);
		assert.deepEqual(readdirSync(dir), []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("doctor checks the supplied executable and directories without creating them", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "physgo-doctor-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const env = isolatedEnv(root, root, root);
	const doctor = (...args: string[]) => runProcess(NODE, [CLI_PATH, "doctor", ...args], { cwd: root, env });
	const invalid = await doctor("--node", "no-node", "--home-dir", "no-home", "--tmp-dir", "no-tmp");
	assert.equal(invalid.code, 1);
	assert.match(invalid.stdout, /node path .*no-node · missing or not executable/);
	assert.match(invalid.stdout, /home dir .*no-home · missing or inaccessible/);
	assert.match(invalid.stdout, /tmp dir .*no-tmp · missing or inaccessible/);
	assert.deepEqual(readdirSync(root), []);
	const valid = await doctor("--node", NODE, "--home-dir", root, "--tmp-dir", root);
	assert.equal(valid.code, 0, valid.stdout);
	assert.match(valid.stdout, /node path .* · ok/);
	assert.match(valid.stdout, /home dir .* · ok/);
	assert.match(valid.stdout, /tmp dir .* · ok/);
});

test("cli rejects unknown commands", async () => {
	await assert.rejects(execFileAsync(NODE, [CLI_PATH, "nope"], { encoding: "utf8" }), (error: unknown) => {
		assert.ok(error && typeof error === "object" && "code" in error && error.code === 2);
		assert.ok(
			error && typeof error === "object" && "stderr" in error && String(error.stderr).includes("unknown command"),
		);
		return true;
	});
});

test("cli headless-smoke runs isolated native host with offline faux provider and writes nothing", async () => {
	const root = mkdtempSync(join(tmpdir(), "physgo-cli-smoke-"));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	mkdirSync(cwd);
	mkdirSync(agentDir);
	mkdirSync(homeDir);
	mkdirSync(tmpDir);
	try {
		const run = await execFileAsync(
			NODE,
			[
				CLI_PATH,
				"headless-smoke",
				"--cwd",
				cwd,
				"--agent-dir",
				agentDir,
				"--home-dir",
				homeDir,
				"--tmp-dir",
				tmpDir,
				"--prompt",
				"hello native",
				"--faux-reply",
				"native reply",
			],
			{
				encoding: "utf8",
				env: {
					...process.env,
					HOME: homeDir,
					TMPDIR: tmpDir,
					NODE_OPTIONS: "--max-old-space-size=1024",
				},
			},
		);
		const result = JSON.parse(run.stdout) as {
			ok: boolean;
			sessionId: string;
			cwd: string;
			extensionCount: number;
			featureIds: string[];
			activeToolNames: string[];
			assistantText: string;
			eventTypes: string[];
		};
		assert.equal(result.ok, true);
		assert.equal(result.cwd, cwd);
		assert.equal(result.extensionCount, 0);
		assert.equal(result.assistantText, "native reply");
		assert.deepEqual(result.activeToolNames, []);
		assert.ok(result.featureIds.includes("todo"));
		assert.ok(result.featureIds.includes("builtin-tools"));
		assert.ok(result.eventTypes.includes("turn_start"));
		assert.ok(result.eventTypes.includes("assistant_text_delta"));
		assert.ok(result.eventTypes.includes("agent_settled"));
		assert.deepEqual(readdirSync(cwd), []);
		assert.deepEqual(readdirSync(agentDir), []);
		assert.deepEqual(readdirSync(homeDir), []);
		assert.deepEqual(readdirSync(tmpDir), []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("cli headless-smoke rejects missing/empty required arguments and invalid flags", async () => {
	const expectUsageError = async (args: readonly string[]) => {
		await assert.rejects(
			execFileAsync(NODE, [CLI_PATH, "headless-smoke", ...args], { encoding: "utf8" }),
			(error: unknown) => {
				assert.ok(error && typeof error === "object" && "code" in error && error.code === 2);
				assert.ok(
					error &&
						typeof error === "object" &&
						"stderr" in error &&
						String(error.stderr).includes("headless-smoke requires"),
				);
				return true;
			},
		);
	};
	const dir = mkdtempSync(join(tmpdir(), "physgo-cli-args-"));
	const cwd = join(dir, "cwd");
	const agentDir = join(dir, "agent");
	const homeDir = join(dir, "home");
	const tmpDir = join(dir, "tmp");
	mkdirSync(cwd);
	mkdirSync(agentDir);
	mkdirSync(homeDir);
	mkdirSync(tmpDir);
	try {
		const base = [
			"--cwd",
			cwd,
			"--agent-dir",
			agentDir,
			"--home-dir",
			homeDir,
			"--tmp-dir",
			tmpDir,
			"--prompt",
			"hi",
		];
		// Omitted --cwd must not default to process.cwd().
		await expectUsageError(base.slice(2));
		await expectUsageError(["--cwd", "", ...base.slice(2)]);
		await expectUsageError([
			"--cwd",
			cwd,
			"--agent-dir",
			"",
			"--home-dir",
			homeDir,
			"--tmp-dir",
			tmpDir,
			"--prompt",
			"hi",
		]);
		await expectUsageError([
			"--cwd",
			cwd,
			"--agent-dir",
			agentDir,
			"--home-dir",
			"",
			"--tmp-dir",
			tmpDir,
			"--prompt",
			"hi",
		]);
		await expectUsageError([
			"--cwd",
			cwd,
			"--agent-dir",
			agentDir,
			"--home-dir",
			homeDir,
			"--tmp-dir",
			"",
			"--prompt",
			"hi",
		]);
		await expectUsageError([...base.slice(0, base.length - 2)]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	await assert.rejects(
		execFileAsync(NODE, [CLI_PATH, "headless-smoke", "--bogus"], { encoding: "utf8" }),
		(error: unknown) => {
			assert.ok(error && typeof error === "object" && "code" in error && error.code === 2);
			return true;
		},
	);
});

test("runHeadlessSmoke requires explicit isolated paths and disposes host on prompt failure", async () => {
	const root = mkdtempSync(join(tmpdir(), "physgo-cli-fail-"));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	mkdirSync(cwd);
	mkdirSync(agentDir);
	mkdirSync(homeDir);
	mkdirSync(tmpDir);
	let disposed = false;
	try {
		await assert.rejects(
			runHeadlessSmoke({
				cwd,
				agentDir,
				homeDir: "",
				tmpDir,
				prompt: "hi",
				fauxReply: "ok",
			}),
			/headless-smoke homeDir is required/,
		);
		await assert.rejects(
			runHeadlessSmoke({
				cwd,
				agentDir,
				homeDir,
				tmpDir: "",
				prompt: "hi",
				fauxReply: "ok",
			}),
			/headless-smoke tmpDir is required/,
		);
		let capturedRuntime: { session: { prompt(text: string): Promise<void> } } | undefined;
		await assert.rejects(
			runHeadlessSmoke({
				cwd,
				agentDir,
				homeDir,
				tmpDir,
				prompt: "trigger prompt failure",
				fauxReply: "ok",
				hostOverrides: {
					features: [
						{
							id: "fail-lifecycle",
							register() {},
							dispose() {
								disposed = true;
							},
						},
					],
				},
				promptRunner: async (runtime) => {
					capturedRuntime = runtime;
					throw new Error("scripted prompt failure");
				},
			}),
			/scripted prompt failure/,
		);
		assert.equal(disposed, true);
		assert.ok(capturedRuntime !== undefined);
		await assert.rejects(capturedRuntime.session.prompt("after dispose"), /disposed/i);
		assert.deepEqual(readdirSync(cwd), []);
		assert.deepEqual(readdirSync(agentDir), []);
		assert.deepEqual(readdirSync(homeDir), []);
		assert.deepEqual(readdirSync(tmpDir), []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("cli headless-smoke --tool-smoke runs offline gated todo_write tool call", async () => {
	const root = mkdtempSync(join(tmpdir(), "physgo-cli-tool-smoke-"));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	mkdirSync(cwd);
	mkdirSync(agentDir);
	mkdirSync(homeDir);
	mkdirSync(tmpDir);
	try {
		const run = await execFileAsync(
			NODE,
			[
				CLI_PATH,
				"headless-smoke",
				"--cwd",
				cwd,
				"--agent-dir",
				agentDir,
				"--home-dir",
				homeDir,
				"--tmp-dir",
				tmpDir,
				"--prompt",
				"call todo_write",
				"--faux-reply",
				"tool smoke done",
				"--tool-smoke",
			],
			{
				encoding: "utf8",
				env: { ...process.env, HOME: homeDir, TMPDIR: tmpDir, NODE_OPTIONS: "--max-old-space-size=1024" },
			},
		);
		const result = JSON.parse(run.stdout) as {
			ok: boolean;
			assistantText: string;
			eventTypes: string[];
			toolEvents: Array<{ toolName: string; toolCallId: string; isError: boolean }>;
		};
		assert.equal(result.ok, true);
		assert.equal(result.assistantText, "tool smoke done");
		assert.ok(result.eventTypes.includes("tool_start"));
		assert.ok(result.eventTypes.includes("tool_end"));
		assert.deepEqual(result.toolEvents, [{ toolName: "todo_write", toolCallId: "offline-tool-1", isError: false }]);
		assert.deepEqual(readdirSync(cwd), []);
		assert.deepEqual(readdirSync(agentDir), []);
		assert.deepEqual(readdirSync(homeDir), []);
		assert.deepEqual(readdirSync(tmpDir), []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

class FakeTuiTerminal implements Terminal {
	columns = 100;
	rows = 30;
	readonly writes: string[] = [];
	started = false;
	stopped = false;
	inputHandler?: (data: string) => void;
	start(onInput: (data: string) => void, onResize: () => void): void {
		this.started = true;
		this.inputHandler = onInput;
		void onResize;
	}
	sendInput(data: string): void {
		this.inputHandler?.(data);
	}
	stop(): void {
		this.stopped = true;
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
	get output(): string {
		return this.writes.join("");
	}
}

test("native tui controller composes runtime + tui editor, renders transcript and restores terminal", async () => {
	const root = mkdtempSync(join(tmpdir(), "physgo-cli-tui-"));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	mkdirSync(cwd);
	mkdirSync(agentDir);
	mkdirSync(homeDir);
	mkdirSync(tmpDir);
	const terminal = new FakeTuiTerminal();
	try {
		const controller = await createNativeTuiController({
			cwd,
			agentDir,
			homeDir,
			tmpDir,
			terminal,
			fauxReply: "tui offline reply",
		});
		controller.start();
		assert.ok(terminal.output.includes("\x1b[?1049h"));
		// Real terminal input routing must reach the focused Editor.
		terminal.sendInput("hello tui");
		terminal.sendInput("\r");
		await controller.whenIdle();
		const rendered = controller.render(80).join("\n");
		assert.ok(rendered.includes("you: hello tui"));
		assert.ok(rendered.includes("assistant: tui offline reply"));
		for (const ch of "/clear") terminal.sendInput(ch);
		terminal.sendInput("\r");
		await controller.whenIdle();
		assert.equal(controller.render(80).join("\n").includes("you: hello tui"), false);
		const firstStop = controller.stop();
		const secondStop = controller.stop();
		assert.equal(firstStop, secondStop);
		await Promise.all([firstStop, secondStop]);
		await controller.waitForExit();
		assert.equal(controller.isStopped(), true);
		assert.equal(terminal.stopped, true);
		assert.ok(terminal.output.includes("\x1b[?1049l"));
		assert.ok(terminal.output.includes("\x1b[?25h"));
		assert.deepEqual(readdirSync(cwd), []);
		assert.deepEqual(readdirSync(agentDir), []);
		assert.deepEqual(readdirSync(homeDir), []);
		assert.deepEqual(readdirSync(tmpDir), []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("cli tui rejects missing/empty required flags and validates direct controller options", async () => {
	const expectTuiUsageError = async (args: readonly string[]) => {
		await assert.rejects(execFileAsync(NODE, [CLI_PATH, "tui", ...args], { encoding: "utf8" }), (error: unknown) => {
			assert.ok(error && typeof error === "object" && "code" in error && error.code === 2);
			assert.ok(
				error &&
					typeof error === "object" &&
					"stderr" in error &&
					(String(error.stderr).includes("tui requires") || String(error.stderr).includes("invalid tui argument")),
			);
			return true;
		});
	};
	const dir = mkdtempSync(join(tmpdir(), "physgo-cli-tui-args-"));
	const cwd = join(dir, "cwd");
	const agentDir = join(dir, "agent");
	const homeDir = join(dir, "home");
	const tmpDir = join(dir, "tmp");
	mkdirSync(cwd);
	mkdirSync(agentDir);
	mkdirSync(homeDir);
	mkdirSync(tmpDir);
	try {
		const base = ["--cwd", cwd, "--agent-dir", agentDir, "--home-dir", homeDir, "--tmp-dir", tmpDir];
		await expectTuiUsageError([]);
		// missing each required flag
		for (let index = 0; index < base.length; index += 2) {
			await expectTuiUsageError([...base.slice(0, index), ...base.slice(index + 2)]);
			await expectTuiUsageError([...base.slice(0, index + 1), "", ...base.slice(index + 2)]);
			await expectTuiUsageError([...base.slice(0, index + 1), "   ", ...base.slice(index + 2)]);
		}
		await expectTuiUsageError([...base, "--bogus"]);
		await expectTuiUsageError([...base, "--provider", "local-test"]);
		await expectTuiUsageError([...base, "--model", "offline-model"]);
		await expectTuiUsageError([...base, "--provider", "local-test", "--model", ""]);
		const fake = new FakeTuiTerminal();
		await assert.rejects(
			createNativeTuiController({
				cwd,
				agentDir,
				homeDir,
				tmpDir,
				terminal: fake,
				fauxReply: "   ",
			}),
			/fauxReply must be a non-empty string/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("native tui controller accepts explicit provider/model config without faux fallback", async () => {
	const root = mkdtempSync(join(tmpdir(), "physgo-cli-tui-provider-"));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir);
	writeFileSync(
		join(agentDir, "auth.json"),
		JSON.stringify({ "local-test": { type: "api_key", key: "sk-test-fake-key" } }),
	);
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				"local-test": {
					baseUrl: "https://example.invalid/v1",
					api: "openai-completions",
					models: [{ id: "offline-model", name: "Offline Model" }],
				},
			},
		}),
	);
	const terminal = new FakeTuiTerminal();
	try {
		const controller = await createNativeTuiController({
			cwd,
			agentDir,
			homeDir,
			tmpDir,
			terminal,
			fauxReply: "unused",
			provider: "local-test",
			model: "offline-model",
		});
		assert.ok(controller.render(80).join("\n").includes("local-test/offline-model"));
		controller.start();
		await controller.stop();
		await controller.waitForExit();
		assert.equal(controller.isStopped(), true);
		assert.equal(terminal.stopped, true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("native tui controller wires new/resume/fork persisted sessions under explicit agentDir", async () => {
	const root = mkdtempSync(join(tmpdir(), "physgo-cli-tui-sessions-"));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir);
	try {
		const base = { cwd, agentDir, homeDir, tmpDir, fauxReply: "ok" };
		const created = await createNativeTuiController({
			...base,
			terminal: new FakeTuiTerminal(),
			sessionAction: "new",
			sessionId: "life-s1",
		});
		assert.equal(created.runtime.session.id, "life-s1");
		assert.ok(readdirSync(join(agentDir, "sessions")).some((name) => name.includes("life-s1")));
		await created.stop();

		const resumed = await createNativeTuiController({
			...base,
			terminal: new FakeTuiTerminal(),
			sessionAction: "resume",
			sessionId: "life-s1",
		});
		assert.equal(resumed.runtime.session.id, "life-s1");
		await resumed.stop();

		const forked = await createNativeTuiController({
			...base,
			terminal: new FakeTuiTerminal(),
			sessionAction: "fork",
			sessionId: "life-fork",
			parentSessionId: "life-s1",
		});
		assert.equal(forked.runtime.session.id, "life-fork");
		await forked.stop();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("importing cli main has no startup side effects", async () => {
	const root = mkdtempSync(join(tmpdir(), "physgo-cli-import-"));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir);
	try {
		const moduleUrl = pathToFileURL(CLI_PATH).href;
		const script = `const before = process.exitCode; await import(${JSON.stringify(moduleUrl)}); if (process.exitCode !== before) process.exit(7);`;
		const result = await runProcess(NODE, ["--input-type=module", "-e", script], {
			cwd,
			env: isolatedEnv(homeDir, tmpDir, agentDir),
		});
		assert.deepEqual(result, { code: 0, stdout: "", stderr: "" });
		assert.deepEqual(readdirSync(cwd), []);
		assert.deepEqual(readdirSync(agentDir), []);
		assert.deepEqual(readdirSync(homeDir), []);
		assert.deepEqual(readdirSync(tmpDir), []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("cli light commands expose full stdout/stderr/exit triple and reject trailing arguments", async () => {
	const root = mkdtempSync(join(tmpdir(), "physgo-cli-light-"));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir);
	const env = isolatedEnv(homeDir, tmpDir, agentDir);
	try {
		for (const args of [["--version"], ["version"]]) {
			const result = await runProcess(NODE, [CLI_PATH, ...args], { cwd, env });
			assert.deepEqual(result, { code: 0, stdout: versionOutput, stderr: "" });
		}
		for (const args of [["--help"], ["-h"], ["help"]]) {
			const result = await runProcess(NODE, [CLI_PATH, ...args], { cwd, env });
			assert.equal(result.code, 0);
			assert.equal(result.stderr, "");
			assert.ok(result.stdout.includes("usage: physgo"));
		}
		for (const args of [
			["--version", "--bogus"],
			["version", "extra"],
			["--help", "extra"],
			["-h", "extra"],
			["help", "extra"],
		]) {
			const result = await runProcess(NODE, [CLI_PATH, ...args], { cwd, env });
			assert.equal(result.code, 2);
			assert.equal(result.stdout, "");
			assert.notEqual(result.stderr, "");
			assert.ok(result.stderr.includes("invalid"));
			assert.ok(result.stderr.includes("usage: physgo"));
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("cli rejects unknown arguments with nonzero exit and empty stdout", async () => {
	const root = mkdtempSync(join(tmpdir(), "physgo-cli-unknown-"));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir);
	const env = isolatedEnv(homeDir, tmpDir, agentDir);
	try {
		for (const args of [["--bogus"], ["runtime-check", "--bogus"], ["nope"]]) {
			const result = await runProcess(NODE, [CLI_PATH, ...args], { cwd, env });
			assert.equal(result.code, 2);
			assert.equal(result.stdout, "");
			assert.notEqual(result.stderr, "");
		}
		assert.deepEqual(readdirSync(cwd), []);
		assert.deepEqual(readdirSync(agentDir), []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("cli bin symlink entrypoint matches direct node invocation", async () => {
	const cliRoot = resolve(dirname(CLI_PATH), "..");
	const packageJson = JSON.parse(readFileSync(join(cliRoot, "package.json"), "utf8")) as {
		bin?: Record<string, string> | string;
	};
	assert.ok(packageJson.bin !== undefined && typeof packageJson.bin === "object");
	const binEntry = packageJson.bin?.physgo;
	assert.equal(binEntry, "./src/main.ts");
	assert.ok(binEntry !== undefined);
	const binTarget = resolve(cliRoot, binEntry);
	assert.equal(realpathSync(binTarget), realpathSync(CLI_PATH));
	const workspaceRoot = resolve(cliRoot, "..", "..");
	const binLink = join(workspaceRoot, "node_modules", ".bin", "physgo");
	assert.equal(realpathSync(binLink), realpathSync(CLI_PATH));
	assert.notEqual(statSync(binLink).mode & 0o111, 0);
	const firstLine = readFileSync(CLI_PATH, "utf8").split("\n", 1)[0];
	assert.equal(firstLine, "#!/usr/bin/env node");

	const root = mkdtempSync(join(tmpdir(), "physgo-cli-bin-"));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir);
	const env = isolatedEnv(homeDir, tmpDir, agentDir);
	try {
		for (const args of [["--version"], ["--bogus"]]) {
			const binRun = await runProcess(binLink, args, { cwd, env });
			const nodeRun = await runProcess(NODE, [CLI_PATH, ...args], { cwd, env });
			assert.equal(binRun.code, nodeRun.code);
			assert.equal(binRun.stdout, nodeRun.stdout);
			assert.equal(binRun.stderr, nodeRun.stderr);
			if (args[0] === "--version") {
				assert.deepEqual(binRun, { code: 0, stdout: versionOutput, stderr: "" });
			} else {
				assert.equal(binRun.code, 2);
				assert.equal(binRun.stdout, "");
				assert.notEqual(binRun.stderr, "");
			}
		}
		assert.deepEqual(readdirSync(cwd), []);
		assert.deepEqual(readdirSync(agentDir), []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("cli light commands do not load heavy runtime modules under deterministic import hook", async () => {
	const root = mkdtempSync(join(tmpdir(), "physgo-cli-hook-"));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir);
	const hookPath = join(root, "block-heavy-hooks.mjs");
	writeFileSync(
		hookPath,
		`import { registerHooks } from "node:module";

const heavySpecifiers = new Set([
	"@physgo/runtime",
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-tui",
	"@earendil-works/pi-ai",
	"./headless-smoke.ts",
	"./native-tui.ts",
]);

function isHeavySpecifier(specifier) {
	return (
		heavySpecifiers.has(specifier) ||
		specifier.startsWith("@physgo/runtime/") ||
		specifier.startsWith("@earendil-works/")
	);
}

function isHeavyUrl(url) {
	if (!url.startsWith("file:")) return false;
	const pathname = decodeURIComponent(new URL(url).pathname);
	return (
		pathname.endsWith("/packages/cli/src/headless-smoke.ts") ||
		pathname.endsWith("/packages/cli/src/native-tui.ts") ||
		pathname.includes("/packages/runtime/") ||
		pathname.includes("/node_modules/@physgo/runtime/") ||
		pathname.includes("/node_modules/@earendil-works/")
	);
}

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (isHeavySpecifier(specifier)) {
			throw new Error("BLOCKED heavy import specifier: " + specifier);
		}
		const result = nextResolve(specifier, context);
		if (result && typeof result === "object" && "url" in result && isHeavyUrl(result.url)) {
			throw new Error("BLOCKED heavy import url: " + result.url);
		}
		return result;
	},
});
`,
	);
	const hookUrl = pathToFileURL(hookPath).href;
	const env = isolatedEnv(homeDir, tmpDir, agentDir);
	const runWithHook = (args: readonly string[]) =>
		runProcess(NODE, ["--import", hookUrl, CLI_PATH, ...args], { cwd, env });
	try {
		const version = await runWithHook(["--version"]);
		assert.deepEqual(version, { code: 0, stdout: versionOutput, stderr: "" });
		for (const args of [["--help"], ["-h"]]) {
			const result = await runWithHook(args);
			assert.equal(result.code, 0);
			assert.equal(result.stderr, "");
			assert.ok(result.stdout.includes("usage: physgo"));
		}
		const unknown = await runWithHook(["nope"]);
		assert.equal(unknown.code, 2);
		assert.equal(unknown.stdout, "");
		assert.ok(unknown.stderr.includes("unknown command"));
		assert.equal(unknown.stderr.includes("BLOCKED"), false);

		const blocked = await runWithHook(["runtime-check", "--cwd", cwd, "--agent-dir", agentDir]);
		assert.notEqual(blocked.code, 0);
		assert.equal(blocked.stdout, "");
		assert.ok(blocked.stderr.includes("BLOCKED"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
