import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Component, Terminal } from "@earendil-works/pi-tui";
import { stripAnsi, visibleWidth } from "../../ui/src/text.ts";
import { PhysgoApp } from "../../ui/test/archive/shell.ts";
import { createNativeTuiController } from "./archive/controller.ts";

const PROVIDER = "h3bexitlocal";
const MODEL = "demo";

class FakeTerminal implements Terminal {
	columns: number;
	rows: number;
	readonly writes: string[] = [];
	started = false;
	stopped = false;
	inputHandler?: (data: string) => void;
	resizeHandler?: () => void;
	constructor(columns = 120, rows = 32) {
		this.columns = columns;
		this.rows = rows;
	}
	start(onInput: (data: string) => void, onResize: () => void): void {
		this.started = true;
		this.inputHandler = onInput;
		this.resizeHandler = onResize;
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
	sendInput(data: string): void {
		this.inputHandler?.(data);
	}
	get output(): string {
		return this.writes.join("");
	}
}

class LinesComponent implements Component {
	private readonly getLines: (width: number) => readonly string[];
	constructor(getLines: (width: number) => readonly string[]) {
		this.getLines = getLines;
	}
	render(width: number): readonly string[] {
		return this.getLines(width);
	}
	invalidate(): void {}
}

interface Fixture {
	readonly root: string;
	readonly cwd: string;
	readonly agentDir: string;
	readonly homeDir: string;
	readonly tmpDir: string;
}

function makeFixture(prefix: string): Fixture {
	const root = mkdtempSync(join(tmpdir(), `physgo-cli-${prefix}-`));
	const cwd = join(root, "cwd");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	const tmpDir = join(root, "tmp");
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir, { recursive: true });
	return { root, cwd, agentDir, homeDir, tmpDir };
}

function waitResolvedWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
	return new Promise((resolve) => {
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			resolve(false);
		}, ms);
		void promise.then(
			() => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(true);
			},
			() => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(true);
			},
		);
	});
}

function waitForExitOutcome(exitPromise: Promise<number>, ms: number): Promise<{ resolved: boolean; code?: number }> {
	return new Promise((resolve) => {
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			resolve({ resolved: false });
		}, ms);
		void exitPromise.then(
			(code) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve({ resolved: true, code });
			},
			() => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve({ resolved: false });
			},
		);
	});
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	return predicate();
}

function sseChunk(delta: Record<string, unknown>, finishReason: string | null): string {
	return `data: ${JSON.stringify({
		id: "chatcmpl-h3b-exit",
		object: "chat.completion.chunk",
		created: 1700000000,
		model: MODEL,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	})}\n\n`;
}

function writeProviderConfig(fx: Fixture, port: number): void {
	writeFileSync(
		join(fx.agentDir, "models.json"),
		JSON.stringify({
			providers: {
				[PROVIDER]: {
					baseUrl: `http://127.0.0.1:${port}/v1`,
					api: "openai-completions",
					models: [{ id: MODEL, name: "Local H3b Exit Model" }],
				},
			},
		}),
	);
	writeFileSync(
		join(fx.agentDir, "auth.json"),
		JSON.stringify({ [PROVIDER]: { type: "api_key", key: "local-synthetic" } }),
	);
}

async function startDelayedStub(delayMs = 5000): Promise<{
	readonly server: Server;
	readonly port: number;
	readonly requestArrived: Promise<void>;
	readonly requests: string[];
	close(): Promise<void>;
}> {
	const requests: string[] = [];
	const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
	let markRequestArrived: () => void = () => {};
	const requestArrived = new Promise<void>((resolve) => {
		markRequestArrived = resolve;
	});
	const server = createServer((request, response) => {
		let raw = "";
		request.setEncoding("utf8");
		request.on("data", (chunk: string) => {
			raw += chunk;
		});
		request.on("end", () => {
			requests.push(raw);
			markRequestArrived();
			const timer = setTimeout(() => {
				pendingTimers.delete(timer);
				if (response.writableEnded || response.destroyed) return;
				response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
				response.end(
					`${sseChunk({ role: "assistant", content: "delayed reply" }, null)}${sseChunk({}, "stop")}data: [DONE]\n\n`,
				);
			}, delayMs);
			pendingTimers.add(timer);
			response.on("close", () => {
				clearTimeout(timer);
				pendingTimers.delete(timer);
			});
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const address = server.address();
	if (address === null || typeof address === "string") {
		server.close();
		throw new Error("delayed stub server did not bind a port");
	}
	return {
		server,
		port: address.port,
		requestArrived,
		requests,
		async close() {
			for (const timer of pendingTimers) clearTimeout(timer);
			pendingTimers.clear();
			server.closeAllConnections?.();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

function baseControllerOptions(fx: Fixture, terminal: FakeTerminal) {
	return {
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		homeDir: fx.homeDir,
		tmpDir: fx.tmpDir,
		fauxReply: "exit reply",
		terminal,
		hostOverrides: {
			includeSubagents: false,
			includeWebResearch: false,
			goalFeatureOptions: { autoRound: false },
		} as const,
	};
}

test("H3b exit: FakeTerminal Ctrl+C stops the native TUI controller within 400ms with exit code 130", async () => {
	const fx = makeFixture("h3b-exit-ctrlc");
	const terminal = new FakeTerminal(120, 32);
	const controller = await createNativeTuiController(baseControllerOptions(fx, terminal));
	try {
		controller.start();
		assert.equal(controller.isStopped(), false);
		assert.equal(controller.getExitCode(), null);
		assert.ok(terminal.output.includes("\x1b[?1049h"), "alt screen entered on start");
		terminal.sendInput("\x03");
		const exitOutcome = await waitForExitOutcome(controller.waitForExit(), 400);
		assert.equal(
			exitOutcome.resolved,
			true,
			"Ctrl+C in FakeTerminal must trigger controller exit and waitForExit() resolution within 400ms",
		);
		assert.equal(exitOutcome.code, 130, "Ctrl+C exit code is 130");
		assert.equal(controller.getExitCode(), 130);
		assert.equal(controller.isStopped(), true, "controller.isStopped() must become true after Ctrl+C");
		assert.ok(terminal.output.includes("\x1b[?1049l"), "alt screen exit sequence written");
		assert.ok(terminal.output.includes("\x1b[?25h"), "cursor restored on exit");
		assert.equal(terminal.stopped, true, "terminal.stop() called");

		// Repeated stop()/waitForExit() calls are idempotent.
		await Promise.all([controller.stop(), controller.stop()]);
		assert.equal((await waitForExitOutcome(controller.waitForExit(), 100)).resolved, true);
		assert.equal(controller.getExitCode(), 130, "repeated stop must not overwrite exit code");
	} finally {
		await controller.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("H3b exit: FakeTerminal Ctrl+Q stops the native TUI controller within 400ms with exit code 0", async () => {
	const fx = makeFixture("h3b-exit-ctrlq");
	const terminal = new FakeTerminal(120, 32);
	const controller = await createNativeTuiController(baseControllerOptions(fx, terminal));
	try {
		controller.start();
		assert.equal(controller.isStopped(), false);
		assert.equal(controller.getExitCode(), null);
		terminal.sendInput("\x11");
		const exitOutcome = await waitForExitOutcome(controller.waitForExit(), 400);
		assert.equal(
			exitOutcome.resolved,
			true,
			"Ctrl+Q in FakeTerminal must trigger controller exit and waitForExit() resolution within 400ms",
		);
		assert.equal(exitOutcome.code, 0, "Ctrl+Q exit code is 0");
		assert.equal(controller.getExitCode(), 0);
		assert.equal(controller.isStopped(), true, "controller.isStopped() must become true after Ctrl+Q");
		assert.ok(terminal.output.includes("\x1b[?1049l"), "alt screen exit sequence written");
		assert.ok(terminal.output.includes("\x1b[?25h"), "cursor restored on exit");
	} finally {
		await controller.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("H3b exit: /quit remains the working control path with exit code 0", async () => {
	const fx = makeFixture("h3b-exit-quit");
	const terminal = new FakeTerminal(120, 32);
	const controller = await createNativeTuiController(baseControllerOptions(fx, terminal));
	try {
		controller.start();
		await controller.submit("/quit");
		const exitOutcome = await waitForExitOutcome(controller.waitForExit(), 400);
		assert.equal(exitOutcome.resolved, true);
		assert.equal(exitOutcome.code, 0);
		assert.equal(controller.getExitCode(), 0);
		assert.equal(controller.isStopped(), true);
		assert.ok(terminal.output.includes("\x1b[?1049l"));
	} finally {
		await controller.stop();
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("H3b exit: shell emits exit code 130 for Ctrl+C and 0 for Ctrl+Q", async () => {
	const run = (key: string): number[] => {
		const terminal = new FakeTerminal(100, 24);
		const exitCodes: number[] = [];
		const app = new PhysgoApp({
			terminal,
			cwd: "/workspace/physgo",
			transcript: new LinesComponent(() => ["exit code probe"]),
			onExit: (code) => exitCodes.push(code),
		});
		try {
			app.start();
			app.tui.renderNow(true);
			terminal.sendInput(key);
			return exitCodes;
		} finally {
			app.stop();
		}
	};
	assert.deepEqual(run("\x03"), [130]);
	assert.deepEqual(run("\x11"), [0]);
});

type ExitScenario = {
	readonly name: string;
	readonly key: string;
	readonly expectedCode: number;
	readonly dialogKind: "approval" | "question";
};

const EXIT_SCENARIOS: readonly ExitScenario[] = [
	{ name: "Ctrl+C + approval", key: "\x03", expectedCode: 130, dialogKind: "approval" },
	{ name: "Ctrl+Q + approval", key: "\x11", expectedCode: 0, dialogKind: "approval" },
	{ name: "Ctrl+C + question", key: "\x03", expectedCode: 130, dialogKind: "question" },
	{ name: "Ctrl+Q + question", key: "\x11", expectedCode: 0, dialogKind: "question" },
];

for (const scenario of EXIT_SCENARIOS) {
	test(`H3b exit cleanup: ${scenario.name} with active task and pending ${scenario.dialogKind} dialog exits with code ${scenario.expectedCode}, cancels dialog, aborts task, cleans once and restores screen`, async () => {
		const fx = makeFixture(`h3b-exit-${scenario.dialogKind}-${scenario.key === "\x03" ? "ctrlc" : "ctrlq"}`);
		const stub = await startDelayedStub(5000);
		const terminal = new FakeTerminal(120, 32);
		let controller: Awaited<ReturnType<typeof createNativeTuiController>> | undefined;
		try {
			writeProviderConfig(fx, stub.port);
			controller = await createNativeTuiController({
				...baseControllerOptions(fx, terminal),
				fauxReply: "unused",
				provider: PROVIDER,
				model: MODEL,
			});
			const runtimeHost = controller.runtimeHost;
			const originalRuntimeDispose = runtimeHost.dispose.bind(runtimeHost);
			let runtimeDisposeCalls = 0;
			(runtimeHost as { dispose: () => Promise<void> }).dispose = async () => {
				runtimeDisposeCalls += 1;
				await originalRuntimeDispose();
			};
			const host = controller.host;
			const originalHostDispose = host.dispose.bind(host);
			let hostDisposeCalls = 0;
			(host as { dispose: () => void }).dispose = () => {
				hostDisposeCalls += 1;
				originalHostDispose();
			};

			controller.start();
			const activePrompt = controller.submit(`slow active task for ${scenario.name} cleanup`).then(
				() => "resolved" as const,
				() => "rejected" as const,
			);
			assert.equal(await waitResolvedWithin(stub.requestArrived, 3000), true, "slow model request must start");
			assert.equal(stub.requests.length, 1);

			const generation = controller.runtime.session.generation;
			const port = controller.host.portsForGeneration(generation);
			const dialogPromise =
				scenario.dialogKind === "approval"
					? port.approvalPort.requestApproval({
							requestId: "active-approval",
							toolCallId: "active-approval-call",
							toolName: "write",
							title: "PENDING APPROVAL DIALOG",
						})
					: port.questionPort.ask({
							requestId: "active-question",
							questions: [
								{
									id: "q1",
									question: "PENDING QUESTION DIALOG",
									options: [{ label: "Yes" }, { label: "No" }],
									multiSelect: false,
								},
							],
						});
			const expectedTitle =
				scenario.dialogKind === "approval" ? /PENDING APPROVAL DIALOG/ : /PENDING QUESTION DIALOG/;
			assert.match(stripAnsi(controller.render(120).join("\n")), expectedTitle);

			terminal.sendInput(scenario.key);
			const exitOutcome = await waitForExitOutcome(controller.waitForExit(), 400);
			assert.equal(
				exitOutcome.resolved,
				true,
				`${scenario.name} with pending ${scenario.dialogKind} dialog must exit within 400ms`,
			);
			assert.equal(exitOutcome.code, scenario.expectedCode);
			assert.equal(controller.getExitCode(), scenario.expectedCode);
			assert.equal(controller.isStopped(), true);

			assert.equal((await dialogPromise).status, "cancelled");
			assert.equal(controller.host.broker.getSnapshot().totalActive, 0, "no pending dialog residue");
			assert.equal(controller.host.pendingNotificationCount, 0, "no queued notification residue");
			assert.equal(await waitResolvedWithin(activePrompt, 1500), true, "active model task must settle on exit");
			assert.ok(terminal.output.includes("\x1b[?1049l"), "alt screen exit written");
			assert.ok(terminal.output.includes("\x1b[?25h"), "cursor restored");
			assert.equal(terminal.stopped, true, "terminal stopped");

			await Promise.all([controller.stop(), controller.stop()]);
			assert.equal((await waitForExitOutcome(controller.waitForExit(), 100)).resolved, true);
			assert.equal(runtimeDisposeCalls, 1, "runtime host disposed exactly once");
			assert.equal(hostDisposeCalls, 1, "UI host disposed exactly once");
		} finally {
			if (controller !== undefined) {
				try {
					await controller.stop();
				} catch {
					// Preserve the primary assertion failure during cleanup.
				}
			}
			await stub.close();
			rmSync(fx.root, { recursive: true, force: true });
		}
	});
}

test("H3b exit: Ctrl+C copies active selection instead of exiting (selection copy semantics preserved)", async () => {
	const terminal = new FakeTerminal(100, 24);
	const copied: string[] = [];
	const exitCodes: number[] = [];
	const app = new PhysgoApp({
		terminal,
		cwd: "/workspace/physgo",
		transcript: new LinesComponent(() => ["SELECT_ME alpha beta gamma", "second line for layout"]),
		copySelection: async (text: string) => {
			copied.push(text);
			return true;
		},
		onExit: (code) => exitCodes.push(code),
	});
	try {
		app.start();
		app.tui.renderNow(true);
		const screen = (app.tui as unknown as { getScreenLines?: () => string[] }).getScreenLines?.() ?? [];
		const plain = screen.map((line) => stripAnsi(line));
		const row = plain.findIndex((line) => line.includes("SELECT_ME"));
		assert.ok(row >= 0, "selection target line rendered");
		const index = plain[row]!.indexOf("SELECT_ME");
		const startCol = visibleWidth(plain[row]!.slice(0, index));
		const endCol = startCol + visibleWidth("SELECT_ME");
		terminal.sendInput(`\x1b[<0;${startCol + 1};${row + 1}M`);
		terminal.sendInput(`\x1b[<32;${endCol};${row + 1}M`);
		terminal.sendInput(`\x1b[<0;${endCol};${row + 1}m`);
		app.tui.renderNow(false);
		const tui = app.tui as unknown as { hasActiveSelection: () => boolean };
		assert.equal(typeof tui.hasActiveSelection, "function");
		assert.equal(tui.hasActiveSelection(), true, "mouse drag must create an active selection");

		terminal.sendInput("\x03");
		assert.equal(await waitFor(() => copied.length > 0, 200), true, "Ctrl+C copies selected transcript text");
		assert.match(copied[0] ?? "", /SELECT_ME/);
		assert.deepEqual(exitCodes, [], "Ctrl+C with active selection must not exit");
		terminal.sendInput("\x11");
		assert.deepEqual(exitCodes, [0], "Ctrl+Q still exits normally after copying");
	} finally {
		app.stop();
	}
});
