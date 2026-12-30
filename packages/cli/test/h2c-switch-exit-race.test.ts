import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Terminal } from "@earendil-works/pi-tui";
import { stripAnsi } from "../../ui/src/text.ts";
import { createNativeTuiController } from "./archive/controller.ts";

class FakeTerminal implements Terminal {
	columns = 120;
	rows = 32;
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
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir);
	return { root, cwd, agentDir, homeDir, tmpDir, sessionsDir: join(agentDir, "sessions") };
}

function waitExitWithin(promise: Promise<unknown>, ms: number): Promise<{ resolved: boolean; code?: unknown }> {
	return new Promise((resolve) => {
		let done = false;
		const timer = setTimeout(() => {
			if (done) return;
			done = true;
			resolve({ resolved: false });
		}, ms);
		void promise.then(
			(code) => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				resolve({ resolved: true, code });
			},
			() => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				resolve({ resolved: false });
			},
		);
	});
}

async function waitFor(predicate: () => boolean, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	return predicate();
}

test("H2c exit race: stop during pending /new waits for candidate cleanup, removes candidate file and resolves exit code 130", async () => {
	const fx = makeFixture("h2c-switch-race");
	const terminal = new FakeTerminal();
	let factoryCalls = 0;
	let candidateBuildStarted = false;
	let releaseCandidate: (() => void) | undefined;
	let candidateDisposed = 0;
	let initialDisposed = 0;
	const controller = await createNativeTuiController({
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		homeDir: fx.homeDir,
		tmpDir: fx.tmpDir,
		fauxReply: "race reply",
		terminal,
		sessionAction: "new",
		sessionId: "race-A",
		hostOverrides: {
			includeSubagents: false,
			includeWebResearch: false,
			goalFeatureOptions: { autoRound: false },
			featureFactories: [
				() => {
					factoryCalls += 1;
					const instance = factoryCalls;
					return {
						id: `race-feature-${instance}`,
						async register() {
							if (instance === 2) {
								candidateBuildStarted = true;
								await new Promise<void>((resolve) => {
									releaseCandidate = resolve;
								});
							}
						},
						dispose() {
							if (instance === 1) initialDisposed += 1;
							if (instance === 2) candidateDisposed += 1;
						},
					};
				},
			],
		},
	});
	try {
		const initialSessions = readdirSync(fx.sessionsDir).filter((name) => name.endsWith(".jsonl"));
		assert.equal(initialSessions.length, 1, "persistent initial session file");
		controller.start();
		const switching = controller.submit("/new");
		assert.equal(await waitFor(() => candidateBuildStarted, 2000), true, "candidate host build must start");
		terminal.sendInput("\x03");
		const beforeRelease = await waitExitWithin(controller.waitForExit(), 120);
		assert.equal(
			beforeRelease.resolved,
			false,
			"exit must wait for the pending candidate build/cleanup instead of resolving early",
		);
		assert.ok(releaseCandidate, "candidate build release hook exists");
		releaseCandidate();
		const exit = await waitExitWithin(controller.waitForExit(), 1000);
		assert.equal(exit.resolved, true, "exit resolves after candidate cleanup");
		assert.equal(exit.code, 130);
		assert.equal(controller.getExitCode(), 130);
		assert.equal(controller.isStopped(), true);
		await switching.catch(() => {});
		assert.equal(candidateDisposed, 1, "candidate host disposed exactly once");
		assert.equal(initialDisposed, 1, "initial host feature disposed exactly once");
		const remainingSessions = readdirSync(fx.sessionsDir).filter((name) => name.endsWith(".jsonl"));
		assert.deepEqual(remainingSessions, initialSessions, "failed candidate /new session file must be removed");
		assert.ok(terminal.output.includes("\x1b[?1049l"), "terminal restored");
	} finally {
		releaseCandidate?.();
		await controller.stop().catch(() => {});
		rmSync(fx.root, { recursive: true, force: true });
	}
});

test("H3b labels and disposed ports: real session/model labels render and disposed-generation ports fail closed", async () => {
	const fx = makeFixture("h3b-labels-disposed");
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({
		cwd: fx.cwd,
		agentDir: fx.agentDir,
		homeDir: fx.homeDir,
		tmpDir: fx.tmpDir,
		fauxReply: "label reply",
		terminal,
		sessionAction: "new",
		sessionId: "label-A",
		hostOverrides: { includeSubagents: false, includeWebResearch: false, goalFeatureOptions: { autoRound: false } },
	});
	try {
		controller.start();
		const initialId = controller.runtime.session.id;
		let screen = stripAnsi(controller.render(120).join("\n"));
		assert.ok(screen.includes(initialId), "footer/sidebar shows actual initial session id");
		assert.ok(screen.includes("faux/faux-1"), "footer shows actual model provider/id");
		assert.equal(screen.includes("native-tui"), false, "placeholder session label must not render");
		const ports = controller.host.portsForGeneration(controller.runtime.session.generation);
		await controller.submit("/new");
		assert.notEqual(controller.runtime.session.id, initialId);
		const nextId = controller.runtime.session.id;
		screen = stripAnsi(controller.render(120).join("\n"));
		assert.ok(screen.includes(nextId), "footer/sidebar updates to actual new session id");
		assert.equal(screen.includes("native-tui"), false);
		await controller.stop();
		await ports.notificationPort.notify({ source: "goal", content: "after dispose must be dropped" });
		assert.equal(controller.host.pendingNotificationCount, 0, "disposed host must drop notifications");
		const disposedApproval = await ports.approvalPort.requestApproval({
			requestId: "disposed-approval",
			toolCallId: "disposed-call",
			toolName: "write",
			title: "After dispose",
		});
		assert.equal(disposedApproval.status, "cancelled");
		assert.match(disposedApproval.reason ?? "", /disposed/);
	} finally {
		await controller.stop().catch(() => {});
		rmSync(fx.root, { recursive: true, force: true });
	}
});
