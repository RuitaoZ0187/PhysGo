import assert from "node:assert/strict";
import { ChildProcess, type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { NotificationPort } from "@physgo/contracts";
import type { SubagentHostEvent, SubagentHostStartRequest } from "@physgo/subagents";
import { buildContextPayload } from "@physgo/subagents";
import { createRuntimeHost } from "../src/host.ts";
import { createSubagentProcessHost } from "../src/subagent-host.ts";

const TEST_ROOT = fileURLToPath(new URL(`../../../.tmp/cli-subagent-tests-${process.pid}/`, import.meta.url));
const FIXTURE_WORKER = fileURLToPath(new URL("./fixtures/subagent-test-worker.mjs", import.meta.url));
after(() => rmSync(TEST_ROOT, { recursive: true, force: true }));

interface Fixture {
	readonly base: string;
	readonly workspace: string;
	readonly agent: string;
	readonly home: string;
	readonly tmp: string;
}

function makeFixture(): Fixture {
	mkdirSync(TEST_ROOT, { recursive: true });
	const base = mkdtempSync(join(TEST_ROOT, "physgo-subagent-host-"));
	const workspace = join(base, "workspace");
	const agent = join(base, "agent");
	const home = join(base, "home");
	const tmp = join(base, "tmp");
	for (const dir of [workspace, agent, home, tmp]) mkdirSync(dir, { recursive: true });
	return { base, workspace, agent, home, tmp };
}

type StatusEvent = Extract<SubagentHostEvent, { type: "status" }>;
type MessageEvent = Extract<SubagentHostEvent, { type: "message" }>;

function isStatusEvent(event: SubagentHostEvent): event is StatusEvent {
	return event.type === "status";
}

function isMessageEvent(event: SubagentHostEvent): event is MessageEvent {
	return event.type === "message";
}

function findStatus(
	events: readonly SubagentHostEvent[],
	predicate: (event: StatusEvent) => boolean = () => true,
): StatusEvent | undefined {
	return events.find((event): event is StatusEvent => isStatusEvent(event) && predicate(event));
}

function lastStatus(events: readonly SubagentHostEvent[]): StatusEvent["status"] | undefined {
	const last = events.at(-1);
	return last && isStatusEvent(last) ? last.status : undefined;
}

function startRequest(
	alias: string,
	task = "hello child",
	role: SubagentHostStartRequest["role"] = "worker",
): SubagentHostStartRequest {
	return {
		alias,
		role,
		systemPrompt: "test role",
		task,
		taskMode: "artifact",
		contextMode: "clean",
		payload: buildContextPayload({ mode: "clean", task }),
		route: { provider: "test", model: "test-model", thinking: "off" },
		parentSessionId: "parent-session",
		parentGeneration: 1,
	};
}

const READY_BUDGET_MS = 3_000;
const EXIT_BUDGET_MS = 1_500;
const SCENARIO_BUDGET_MS = READY_BUDGET_MS + EXIT_BUDGET_MS;
const SCENARIO_TEST_TIMEOUT_MS = 10_000;
const KILL_WAIT_MS = 1_000;

interface ScenarioTiming {
	readonly label: string;
	readonly spawnAtMs: number;
	readyAtMs?: number;
	stopAtMs?: number;
	stopKind?: "SIGTERM" | "shutdown";
	exitAtMs?: number;
}

interface ExitResult {
	readonly code: number | null;
	readonly signal: NodeJS.Signals | null;
	readonly atMs: number;
}

function describeTiming(timing: ScenarioTiming): string {
	const afterSpawn = (value: number | undefined): string =>
		value === undefined ? "n/a" : `${value - timing.spawnAtMs}ms`;
	const stopName = timing.stopKind ?? "SIGTERM|shutdown";
	const stopToExit =
		timing.stopAtMs === undefined || timing.exitAtMs === undefined ? "n/a" : `${timing.exitAtMs - timing.stopAtMs}ms`;
	return (
		`[${timing.label}] spawnAt=${timing.spawnAtMs} readyAt=${timing.readyAtMs ?? "n/a"} ` +
		`${stopName}At=${timing.stopAtMs ?? "n/a"} exitAt=${timing.exitAtMs ?? "n/a"} ` +
		`(spawn->ready=${afterSpawn(timing.readyAtMs)}, ${stopName}->exit=${stopToExit}, ` +
		`spawn->exit=${afterSpawn(timing.exitAtMs)})`
	);
}

function waitReady(
	child: ChildProcessWithoutNullStreams,
	spawnAtMs: number,
	timeoutMs = READY_BUDGET_MS,
): Promise<number> {
	const promise = new Promise<number>((resolve, reject) => {
		let settled = false;
		let stdout = "";
		let timer: ReturnType<typeof setTimeout> | undefined;

		function cleanup(): void {
			if (timer !== undefined) clearTimeout(timer);
			child.off("exit", onExit);
			child.off("error", onError);
			child.stdout.off("data", onData);
		}

		function fail(message: string): void {
			if (settled) return;
			settled = true;
			cleanup();
			reject(new Error(message));
		}

		function onExit(code: number | null, signal: NodeJS.Signals | null): void {
			const atMs = Date.now();
			fail(
				`worker exited before ready: code=${code ?? "null"} signal=${signal ?? "null"} ` +
					`elapsed=${atMs - spawnAtMs}ms after spawn (spawnAt=${spawnAtMs}, exitAt=${atMs})`,
			);
		}

		function onError(error: Error): void {
			const atMs = Date.now();
			fail(
				`worker process error before ready: ${error.message} ` +
					`elapsed=${atMs - spawnAtMs}ms after spawn (spawnAt=${spawnAtMs}, at=${atMs})`,
			);
		}

		function onData(chunk: string): void {
			stdout += chunk;
			if (!stdout.split("\n").some((line) => line.includes('"type":"ready"'))) return;
			if (settled) return;
			const atMs = Date.now();
			settled = true;
			cleanup();
			resolve(atMs);
		}

		if (child.exitCode !== null || child.signalCode !== null) {
			onExit(child.exitCode, child.signalCode);
			return;
		}
		child.once("exit", onExit);
		child.once("error", onError);
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", onData);
		const delayMs = Math.max(0, spawnAtMs + timeoutMs - Date.now());
		timer = setTimeout(() => {
			timer = undefined;
			const atMs = Date.now();
			fail(
				`worker ready timeout after ${timeoutMs}ms: elapsed=${atMs - spawnAtMs}ms after spawn ` +
					`(spawnAt=${spawnAtMs}, at=${atMs})`,
			);
		}, delayMs);
	});
	void promise.catch(() => {});
	return promise;
}

function waitExitAfter(
	child: ChildProcessWithoutNullStreams,
	stopAtMs: number,
	timeoutMs = EXIT_BUDGET_MS,
): Promise<ExitResult> {
	const promise = new Promise<ExitResult>((resolve, reject) => {
		let settled = false;
		let timedOut = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let killFallbackTimer: ReturnType<typeof setTimeout> | undefined;

		function cleanup(): void {
			if (timer !== undefined) clearTimeout(timer);
			if (killFallbackTimer !== undefined) clearTimeout(killFallbackTimer);
			child.off("exit", onExit);
		}

		function finish(action: () => void): void {
			if (settled) return;
			settled = true;
			cleanup();
			action();
		}

		function onExit(code: number | null, signal: NodeJS.Signals | null): void {
			const atMs = Date.now();
			if (timedOut) {
				finish(() =>
					reject(
						new Error(
							`worker did not exit within ${timeoutMs}ms after stop; forced SIGKILL and waited for real exit ` +
								`code=${code ?? "null"} signal=${signal ?? "null"} at=${atMs - stopAtMs}ms after stop ` +
								`(stopAt=${stopAtMs}, exitAt=${atMs})`,
						),
					),
				);
				return;
			}
			finish(() => resolve({ code, signal, atMs }));
		}

		if (child.exitCode !== null || child.signalCode !== null) {
			onExit(child.exitCode, child.signalCode);
			return;
		}
		child.once("exit", onExit);
		const delayMs = Math.max(0, stopAtMs + timeoutMs - Date.now());
		timer = setTimeout(() => {
			timer = undefined;
			if (settled) return;
			if (child.exitCode !== null || child.signalCode !== null) {
				onExit(child.exitCode, child.signalCode);
				return;
			}
			timedOut = true;
			try {
				child.kill("SIGKILL");
			} catch {
				// Ignore kill errors; exit listener and fallback timer settle failure.
			}
			killFallbackTimer = setTimeout(() => {
				killFallbackTimer = undefined;
				const atMs = Date.now();
				finish(() =>
					reject(
						new Error(
							`worker did not exit within ${timeoutMs}ms after stop and did not exit within ${KILL_WAIT_MS}ms ` +
								`after SIGKILL (stopAt=${stopAtMs}, at=${atMs})`,
						),
					),
				);
			}, KILL_WAIT_MS);
		}, delayMs);
	});
	void promise.catch(() => {});
	return promise;
}

async function killAndAwaitExit(child: ChildProcessWithoutNullStreams, timeoutMs = KILL_WAIT_MS): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	try {
		child.kill("SIGKILL");
	} catch {
		// Ignore kill errors; fallback timeout still resolves cleanup.
	}
	await new Promise<void>((resolve) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;

		function done(): void {
			if (settled) return;
			settled = true;
			if (timer !== undefined) clearTimeout(timer);
			child.off("exit", onExit);
			resolve();
		}

		function onExit(): void {
			done();
		}

		if (child.exitCode !== null || child.signalCode !== null) {
			done();
			return;
		}
		child.once("exit", onExit);
		timer = setTimeout(done, timeoutMs);
	});
}

function assertChildGone(child: ChildProcessWithoutNullStreams, context: string): void {
	assert.ok(
		child.exitCode !== null || child.signalCode !== null,
		`child exitCode/signalCode must be populated after cleanup (${context})`,
	);
	if (child.pid === undefined) assert.fail(`child pid must be defined (${context})`);
	const pid = child.pid;
	assert.throws(
		() => process.kill(pid, 0),
		(error: unknown) => (error as NodeJS.ErrnoException).code === "ESRCH",
		`child pid ${pid} must not remain after cleanup (${context})`,
	);
}

async function waitAndAssertPromptExit(child: ChildProcessWithoutNullStreams, timing: ScenarioTiming): Promise<void> {
	const stopAtMs = timing.stopAtMs;
	if (stopAtMs === undefined) {
		assert.fail(`${timing.label}: stop timestamp must be recorded (${describeTiming(timing)})`);
	}
	const result = await waitExitAfter(child, stopAtMs, EXIT_BUDGET_MS);
	timing.exitAtMs = result.atMs;
	assert.deepEqual(
		{ code: result.code, signal: result.signal },
		{ code: 0, signal: null },
		`${timing.label} should exit cleanly via handler (${describeTiming(timing)})`,
	);
	assert.ok(
		timing.exitAtMs - stopAtMs <= EXIT_BUDGET_MS,
		`${timing.label}: stop->exit exceeded ${EXIT_BUDGET_MS}ms budget (${describeTiming(timing)})`,
	);
	assert.ok(
		timing.exitAtMs - timing.spawnAtMs <= SCENARIO_BUDGET_MS,
		`${timing.label}: scenario exceeded ${SCENARIO_BUDGET_MS}ms total budget (${describeTiming(timing)})`,
	);
	if (timing.readyAtMs !== undefined) {
		assert.ok(
			timing.readyAtMs - timing.spawnAtMs <= READY_BUDGET_MS,
			`${timing.label}: spawn->ready exceeded ${READY_BUDGET_MS}ms budget (${describeTiming(timing)})`,
		);
	}
}

async function runChildScenario(
	label: string,
	workerEntry: string,
	env: Record<string, string>,
	body: (child: ChildProcessWithoutNullStreams, timing: ScenarioTiming, ready: Promise<number>) => Promise<void>,
): Promise<void> {
	const timing: ScenarioTiming = { label, spawnAtMs: Date.now() };
	const child = spawn(process.execPath, [workerEntry], {
		env,
		stdio: ["pipe", "pipe", "pipe"],
	});
	child.stdin.on("error", () => {});
	const ready = waitReady(child, timing.spawnAtMs, READY_BUDGET_MS);
	void ready.catch(() => {});
	let failure: unknown;
	try {
		await body(child, timing, ready);
	} catch (error) {
		failure = error;
	} finally {
		await killAndAwaitExit(child);
	}
	if (timing.exitAtMs === undefined && (child.exitCode !== null || child.signalCode !== null)) {
		timing.exitAtMs = Date.now();
	}
	let cleanupFailure: unknown;
	try {
		assertChildGone(child, describeTiming(timing));
	} catch (error) {
		cleanupFailure = error;
	}
	if (failure !== undefined || cleanupFailure !== undefined) {
		const details = [failure, cleanupFailure]
			.filter((value) => value !== undefined)
			.map((value) => (value instanceof Error ? value.message : String(value)));
		throw new Error(`${label}: ${details.join(" | ")} [${describeTiming(timing)}]`, {
			cause: failure ?? cleanupFailure,
		});
	}
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("timed out waiting for condition");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

test("subagent process host isolates env, speaks JSONL protocol and cleans up processes", async () => {
	const fx = makeFixture();
	const events: SubagentHostEvent[] = [];
	const host = createSubagentProcessHost({
		agentDir: fx.agent,
		workspace: fx.workspace,
		homeDir: fx.home,
		tmpDir: fx.tmp,
		env: { HOME: fx.home, TMPDIR: fx.tmp, PATH: process.env.PATH, LEGACY_SECRET: "must-not-leak" },
		extraEnv: { PHYSGO_EXTRA: "explicit" },
		workerEntry: FIXTURE_WORKER,
		readyTimeoutMs: 3_000,
		stopTimeoutMs: 1_000,
		maxProcesses: 1,
	});
	try {
		host.onEvent?.((event) => events.push(event));
		const handle = await host.spawn(startRequest("worker-1", "WRITE_ARTIFACT"));
		assert.equal(handle.alias, "worker-1");
		await waitFor(() => findStatus(events, (event) => event.status === "idle") !== undefined);
		const idle = findStatus(events, (event) => event.status === "idle");
		const outcome = idle?.outcome as Record<string, unknown>;
		assert.equal(outcome.pid !== process.pid, true);
		assert.equal(outcome.cwd, fx.workspace);
		assert.equal(outcome.home, fx.home);
		assert.equal(typeof outcome.tmp, "string");
		assert.ok(String(outcome.tmp).startsWith(join(fx.tmp, "physgo-subagent-")), String(outcome.tmp));
		assert.equal(outcome.legacySecret, null);
		assert.equal(outcome.extra, "explicit");
		assert.equal(outcome.roleEnv, "worker");
		assert.equal(outcome.agentDir, fx.agent);
		assert.equal(outcome.workspace, fx.workspace);
		assert.equal((outcome.envKeys as string[]).includes("LEGACY_SECRET"), false);
		assert.equal(readFileSync(join(fx.workspace, "artifact.txt"), "utf8"), "artifact from child\n");

		// maxProcesses=1 rejects a concurrent spawn; stopping releases the slot.
		await assert.rejects(() => host.spawn(startRequest("worker-2")), /process limit \(1\)/);

		const beforeSend = events.length;
		await handle.send("injected note", "inject");
		await handle.send("echo please", "followup");
		await waitFor(() =>
			events
				.slice(beforeSend)
				.some((event) => isStatusEvent(event) && event.summary === "echo:injected note\necho please"),
		);
		assert.equal(lastStatus(events), "idle");

		await handle.send("SEND_MAIN followup", "followup");
		await waitFor(() => events.some((event) => isMessageEvent(event) && event.alias === "worker-1"));
		assert.match(events.find(isMessageEvent)?.message ?? "", /followup to main/);

		await handle.send("FAIL now", "followup");
		await waitFor(() => events.some((event) => isStatusEvent(event) && event.summary === "failed by request"));
		assert.equal(lastStatus(events), "failed");

		await handle.send("", "interrupt");
		await waitFor(() => events.some((event) => isStatusEvent(event) && event.summary === "interrupted"));
		await handle.stop!();
		await assert.rejects(() => handle.send("after stop", "followup"), /not running/);
		const second = await host.spawn(startRequest("worker-2"));
		assert.equal(second.alias, "worker-2");
		await waitFor(() =>
			events.some((event) => isStatusEvent(event) && event.status === "idle" && event.alias === "worker-2"),
		);
		await second.stop!();
	} finally {
		await host.shutdown!();
	}
	await assert.rejects(() => host.spawn(startRequest("worker-3")), /disposed/);
});

test("subagent process host fails closed on ready timeout, protocol errors, oversized lines and ignored shutdown", async () => {
	const fx = makeFixture();
	const modes: Array<{ mode: string; pattern: RegExp; maxLineBytes?: number }> = [
		{ mode: "no-ready", pattern: /ready timeout/ },
		{ mode: "bad-json", pattern: /protocol error: invalid JSON|worker exited before ready|ready timeout/ },
		{
			mode: "spam-line",
			pattern: /protocol error: line exceeds maxLineBytes|worker exited before ready|ready timeout/,
			maxLineBytes: 2048,
		},
	];
	for (const item of modes) {
		const events: SubagentHostEvent[] = [];
		const host = createSubagentProcessHost({
			agentDir: fx.agent,
			workspace: fx.workspace,
			homeDir: fx.home,
			tmpDir: fx.tmp,
			env: { HOME: fx.home, TMPDIR: fx.tmp },
			extraEnv: { TEST_WORKER_MODE: item.mode },
			workerEntry: FIXTURE_WORKER,
			readyTimeoutMs: 60,
			stopTimeoutMs: 200,
			...(item.maxLineBytes === undefined ? {} : { maxLineBytes: item.maxLineBytes }),
		});
		try {
			host.onEvent?.((event) => events.push(event));
			await assert.rejects(() => host.spawn(startRequest(`worker-${item.mode}`)), item.pattern);
			assert.equal(events.length, 0, `${item.mode} must not emit business status before ready`);
		} finally {
			await host.shutdown!();
		}
	}

	const killEvents: SubagentHostEvent[] = [];
	const killHost = createSubagentProcessHost({
		agentDir: fx.agent,
		workspace: fx.workspace,
		homeDir: fx.home,
		tmpDir: fx.tmp,
		env: { HOME: fx.home, TMPDIR: fx.tmp },
		extraEnv: { TEST_WORKER_MODE: "ignore-shutdown" },
		workerEntry: FIXTURE_WORKER,
		readyTimeoutMs: 2_000,
		stopTimeoutMs: 30,
	});
	try {
		killHost.onEvent?.((event) => killEvents.push(event));
		const handle = await killHost.spawn(startRequest("ignorer"));
		const started = Date.now();
		await handle.stop!();
		assert.ok(Date.now() - started < 1_500, "stop timeout must force kill ignored shutdown");
	} finally {
		await killHost.shutdown!();
	}

	const stderrEvents: SubagentHostEvent[] = [];
	const stderrHost = createSubagentProcessHost({
		agentDir: fx.agent,
		workspace: fx.workspace,
		homeDir: fx.home,
		tmpDir: fx.tmp,
		env: { HOME: fx.home, TMPDIR: fx.tmp },
		extraEnv: { TEST_WORKER_MODE: "stderr-secret" },
		workerEntry: FIXTURE_WORKER,
		readyTimeoutMs: 2_000,
		stopTimeoutMs: 500,
	});
	try {
		stderrHost.onEvent?.((event) => stderrEvents.push(event));
		const handle = await stderrHost.spawn(startRequest("stderr-worker"));
		await waitFor(() => stderrEvents.some((event) => isStatusEvent(event) && event.status === "idle"));
		assert.equal(JSON.stringify(stderrEvents).includes("SECRET_STDERR_MARKER"), false);
		await handle.stop!();
	} finally {
		await stderrHost.shutdown!();
	}
});

test("default own subagent worker starts, fails closed without a configured model route, and stops cleanly", async () => {
	const fx = makeFixture();
	const events: SubagentHostEvent[] = [];
	const host = createSubagentProcessHost({
		agentDir: fx.agent,
		workspace: fx.workspace,
		homeDir: fx.home,
		tmpDir: fx.tmp,
		env: { HOME: fx.home, TMPDIR: fx.tmp },
		readyTimeoutMs: 5_000,
		stopTimeoutMs: 1_000,
	});
	try {
		host.onEvent?.((event) => events.push(event));
		const handle = await host.spawn(startRequest("worker-default", "hello default worker"));
		await waitFor(() => events.some((event) => isStatusEvent(event) && event.status === "failed"));
		const failed = findStatus(events, (event) => event.status === "failed");
		assert.equal(typeof failed?.summary, "string");
		assert.equal((failed?.summary ?? "").length > 0, true);
		await handle.stop!();
	} finally {
		await host.shutdown!();
	}
});

test("runtime host composes the isolated process host and runs a subagent tool E2E offline", async () => {
	const fx = makeFixture();
	const authDir = join(fx.base, "auth");
	mkdirSync(authDir, { recursive: true });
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
		fauxAssistantMessage(
			[
				fauxToolCall(
					"subagent",
					{ role: "worker", task: "SEND_MAIN WRITE_ARTIFACT e2e", task_mode: "artifact", context_mode: "clean" },
					{ id: "call-subagent-1" },
				),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("dispatched"),
	]);
	const notifications: Array<{ source: string; content: string; details?: unknown }> = [];
	const notificationPort: NotificationPort = {
		notify(message) {
			notifications.push({ source: message.source, content: message.content, details: message.details });
		},
	};
	const host = await createRuntimeHost({
		cwd: fx.workspace,
		agentDir: fx.agent,
		homeDir: fx.home,
		env: { HOME: fx.home, TMPDIR: fx.tmp },
		probeSandbox: () => ({ ok: true, message: "test" }),
		subagentsFeatureOptions: { gateContext: undefined },
		subagentHostOptions: {
			workerEntry: FIXTURE_WORKER,
			readyTimeoutMs: 3_000,
			stopTimeoutMs: 1_000,
			env: { HOME: fx.home, TMPDIR: fx.tmp, PATH: process.env.PATH },
		},
		notificationPort,
		session: { modelRuntime, model, thinkingLevel: "off", tools: ["subagent"] },
	});
	try {
		await host.runtime.session.prompt("dispatch the worker");
		await waitFor(() => notifications.some((item) => item.source === "subagents"));
		await waitFor(() =>
			notifications.some((item) => item.source === "subagents" && /Message from worker-1/.test(item.content)),
		);
		await waitFor(() => existsSync(join(fx.workspace, "artifact.txt")));
		const wake = notifications.find((item) => item.source === "subagents" && /worker-1 idle/.test(item.content));
		assert.ok(wake);
		assert.match(wake.content, /worker-1 idle: child:worker/);
		const details = wake.details as { alias?: string; role?: string; status?: string; outcome?: { pid?: number } };
		assert.equal(details.alias, "worker-1");
		assert.equal(details.role, "worker");
		assert.equal(details.status, "idle");
		assert.equal(typeof details.outcome?.pid, "number");
		assert.equal(details.outcome?.pid !== process.pid, true);
	} finally {
		await host.dispose();
	}
});

test("runtime host supports includeSubagents:false and leaves subagent tools unregistered", async () => {
	const fx = makeFixture();
	const host = await createRuntimeHost({
		cwd: fx.workspace,
		agentDir: fx.agent,
		homeDir: fx.home,
		env: { HOME: fx.home, TMPDIR: fx.tmp },
		probeSandbox: () => ({ ok: true, message: "test" }),
		includeSubagents: false,
	});
	try {
		assert.equal(host.runtime.featureIds.includes("subagents"), false);
		for (const name of ["subagent", "send_message", "list_agents"]) {
			assert.equal(
				host.runtime.tools.some((tool) => tool.name === name),
				false,
				`${name} should be absent`,
			);
		}
	} finally {
		await host.dispose();
	}
});

test("subagent process host requires valid explicit tmp/home, rejects reserved extraEnv and honors default PATH plus abort", async () => {
	const fx = makeFixture();
	assert.throws(
		() =>
			createSubagentProcessHost({
				agentDir: fx.agent,
				workspace: fx.workspace,
				homeDir: fx.home,
				env: { HOME: fx.home },
			}),
		/tmpDir is required/,
	);
	assert.throws(
		() =>
			createSubagentProcessHost({
				agentDir: fx.agent,
				workspace: fx.workspace,
				homeDir: fx.home,
				tmpDir: fx.agent,
			}),
		/TMPDIR cannot be agentDir/,
	);
	assert.throws(
		() =>
			createSubagentProcessHost({
				agentDir: fx.agent,
				workspace: fx.workspace,
				homeDir: fx.home,
				tmpDir: fx.tmp,
				extraEnv: { HOME: "/elsewhere" },
			}),
		/reserved key/,
	);

	const events: SubagentHostEvent[] = [];
	const host = createSubagentProcessHost({
		agentDir: fx.agent,
		workspace: fx.workspace,
		homeDir: fx.home,
		tmpDir: fx.tmp,
		env: { HOME: fx.home, TMPDIR: fx.tmp },
		workerEntry: FIXTURE_WORKER,
		readyTimeoutMs: 2_000,
		stopTimeoutMs: 500,
	});
	try {
		host.onEvent?.((event) => events.push(event));
		await assert.rejects(
			() => host.spawn({ ...startRequest("aborted"), signal: AbortSignal.abort() }),
			/start aborted/,
		);
		const handle = await host.spawn(startRequest("path-worker"));
		await waitFor(() =>
			events.some((event) => isStatusEvent(event) && event.status === "idle" && event.alias === "path-worker"),
		);
		const outcome = findStatus(events, (event) => event.alias === "path-worker" && event.status === "idle")
			?.outcome as Record<string, unknown>;
		assert.equal(outcome.path, "/usr/bin:/bin");
		await handle.stop!();
	} finally {
		await host.shutdown!();
	}

	const timeoutEvents: SubagentHostEvent[] = [];
	const timeoutHost = createSubagentProcessHost({
		agentDir: fx.agent,
		workspace: fx.workspace,
		homeDir: fx.home,
		tmpDir: fx.tmp,
		env: { HOME: fx.home, TMPDIR: fx.tmp },
		extraEnv: { TEST_WORKER_MODE: "ignore-shutdown" },
		workerEntry: FIXTURE_WORKER,
		readyTimeoutMs: 2_000,
		stopTimeoutMs: 30,
	});
	try {
		timeoutHost.onEvent?.((event) => timeoutEvents.push(event));
		await timeoutHost.spawn(startRequest("concurrent-shutdown"));
		const p1 = timeoutHost.shutdown!();
		const p2 = timeoutHost.shutdown!();
		const started = Date.now();
		let p2Elapsed = 0;
		await p2.then(() => {
			p2Elapsed = Date.now() - started;
		});
		await p1;
		assert.ok(p2Elapsed >= 20, "concurrent shutdown must wait for cleanup");
	} finally {
		await timeoutHost.shutdown!();
	}
});

test("runtime host derives a valid isolated tmpDir when env omits TMPDIR", async () => {
	const fx = makeFixture();
	await assert.rejects(
		() =>
			createRuntimeHost({
				cwd: fx.workspace,
				agentDir: fx.agent,
				homeDir: fx.home,
				env: { HOME: fx.home, TMPDIR: "/etc" },
				probeSandbox: () => ({ ok: true, message: "test" }),
			}),
		/invalid host TMPDIR/,
	);
	const host = await createRuntimeHost({
		cwd: fx.workspace,
		agentDir: fx.agent,
		homeDir: fx.home,
		env: { HOME: fx.home },
		probeSandbox: () => ({ ok: true, message: "test" }),
		includeCompaction: false,
		includeBuiltins: false,
	});
	try {
		assert.equal(host.permission.snapshot.tmpDirError, undefined);
		assert.ok(host.permission.snapshot.tmpDir);
		assert.notEqual(host.permission.snapshot.tmpDir, fx.agent);
		assert.equal(host.runtime.featureIds.includes("subagents"), true);
	} finally {
		await host.dispose();
	}
});

test(
	"default own subagent worker exits promptly on SIGTERM and shutdown before start",
	{ timeout: SCENARIO_TEST_TIMEOUT_MS },
	async () => {
		const fx = makeFixture();
		const workerEntry = fileURLToPath(new URL("../src/subagent-worker.ts", import.meta.url));
		const env = { PATH: "/usr/bin:/bin", HOME: fx.home, TMPDIR: fx.tmp };

		await runChildScenario("sigterm", workerEntry, env, async (child, timing, ready) => {
			child.stdin.write(
				`${JSON.stringify({
					type: "start",
					request: {
						alias: "sigterm-worker",
						role: "worker",
						systemPrompt: "role prompt",
						task: "task",
						taskMode: "artifact",
						contextMode: "clean",
						payload: buildContextPayload({ mode: "clean", task: "task" }),
						route: { provider: "test", model: "none", thinking: "off" },
						parentSessionId: "parent",
						parentGeneration: 1,
					},
				})}\n`,
			);
			timing.readyAtMs = await ready;
			assert.ok(
				timing.readyAtMs - timing.spawnAtMs <= READY_BUDGET_MS,
				`sigterm: spawn->ready exceeded ${READY_BUDGET_MS}ms budget (${describeTiming(timing)})`,
			);
			timing.stopKind = "SIGTERM";
			timing.stopAtMs = Date.now();
			child.kill("SIGTERM");
			await waitAndAssertPromptExit(child, timing);
		});

		await runChildScenario("shutdown-before-start", workerEntry, env, async (child, timing) => {
			await new Promise((resolve) => setTimeout(resolve, 200));
			timing.stopKind = "shutdown";
			timing.stopAtMs = Date.now();
			child.stdin.write(`${JSON.stringify({ type: "shutdown" })}\n`);
			await waitAndAssertPromptExit(child, timing);
		});
	},
);

test(
	"synthetic slow-start worker ready after old 1500ms exit timer still exits promptly",
	{ timeout: SCENARIO_TEST_TIMEOUT_MS },
	async () => {
		const fx = makeFixture();
		const dir = mkdtempSync(join(fx.base, "slow-worker-"));
		try {
			const script = join(dir, "slow-start-worker.mjs");
			writeFileSync(
				script,
				[
					"const keepAlive = setInterval(() => {}, 1000);",
					"setTimeout(() => {",
					'  process.stdout.write(JSON.stringify({ type: "ready" }) + "\\n");',
					"}, 1600);",
					"process.stdin.on('error', () => {});",
					"process.stdin.resume();",
					"process.on('SIGTERM', () => {",
					"  clearInterval(keepAlive);",
					"  setTimeout(() => process.exit(0), 5);",
					"});",
					"",
				].join("\n"),
			);
			await runChildScenario(
				"synthetic-slow-start",
				script,
				{ PATH: "/usr/bin:/bin", HOME: fx.home, TMPDIR: fx.tmp },
				async (child, timing, ready) => {
					timing.readyAtMs = await ready;
					assert.ok(
						timing.readyAtMs - timing.spawnAtMs > 1_500,
						`synthetic worker must become ready after the old 1500ms spawn-based exit budget (${describeTiming(timing)})`,
					);
					assert.ok(
						timing.readyAtMs - timing.spawnAtMs <= READY_BUDGET_MS,
						`synthetic-slow-start: spawn->ready exceeded ${READY_BUDGET_MS}ms budget (${describeTiming(timing)})`,
					);
					timing.stopKind = "SIGTERM";
					timing.stopAtMs = Date.now();
					child.kill("SIGTERM");
					await waitAndAssertPromptExit(child, timing);
				},
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

test("unverified worker exit cannot release the slot or report successful shutdown", async (t) => {
	const fx = makeFixture();
	const host = createSubagentProcessHost({
		workspace: fx.workspace,
		homeDir: fx.home,
		tmpDir: fx.tmp,
		agentDir: fx.agent,
		workerEntry: FIXTURE_WORKER,
		maxProcesses: 1,
		stopTimeoutMs: 25,
		extraEnv: { TEST_WORKER_MODE: "ignore-shutdown" },
	});
	const child = await host.spawn(startRequest("stuck"));
	let blocked: ChildProcess | undefined;
	const kill = t.mock.method(ChildProcess.prototype, "kill", function (this: ChildProcess) {
		blocked = this;
		this.emit("error", new Error("synthetic signal delivery failure"));
		return false;
	});
	try {
		assert.ok(child.stop);
		await assert.rejects(child.stop(), /exit.*unconfirmed/i);
		await assert.rejects(host.spawn(startRequest("next")), /limit/);
		await assert.rejects(host.shutdown!(), /exit.*unconfirmed/i);
	} finally {
		kill.mock.restore();
		if (blocked && blocked.exitCode === null && blocked.signalCode === null) {
			const exited = new Promise<void>((resolve) => blocked?.once("exit", () => resolve()));
			blocked.kill("SIGKILL");
			await exited;
		}
		await host.shutdown?.().catch(() => {});
	}
});
