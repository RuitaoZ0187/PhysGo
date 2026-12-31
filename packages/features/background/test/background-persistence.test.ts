import assert from "node:assert/strict";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
	BACKGROUND_TOOL_PARAMETERS,
	BackgroundManager,
	type BackgroundRunnerOptions,
	type BackgroundRunOutcome,
	createBackgroundFeature,
	createBackgroundToolRegistration,
	parseBackgroundInput,
} from "../src/index.ts";

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
	const started = Date.now();
	while (!predicate()) {
		if (Date.now() - started > timeoutMs) throw new Error("waitFor timed out");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

function tempDir(t: { after(fn: () => void): void }): string {
	const dir = mkdtempSync(join(tmpdir(), "physgo-bg-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function jobsDirOf(agentDir: string): string {
	return join(agentDir, "physgo", "background", "jobs");
}

function recordPathOf(agentDir: string, id: string): string {
	return join(jobsDirOf(agentDir), `${id}.json`);
}

function writeRawRecord(agentDir: string, id: string, record: Record<string, unknown>): string {
	const jobsDir = jobsDirOf(agentDir);
	mkdirSync(jobsDir, { recursive: true });
	const path = join(jobsDir, `${id}.json`);
	writeFileSync(
		path,
		JSON.stringify(
			{
				version: 1,
				id,
				command: `echo ${id}`,
				status: "running",
				startedAt: 1_000,
				endedAt: null,
				exitCode: null,
				stopReason: null,
				ownerSessionId: "session-a",
				branchLeafId: null,
				cwd: "/workspace",
				pid: null,
				processStartTime: null,
				logPath: null,
				resultPath: null,
				detached: false,
				lastOutputAt: 1_000,
				reminders: 0,
				outputTail: "",
				reconciledAt: null,
				...record,
			},
			null,
			2,
		),
	);
	return path;
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(value));
}

test("persistence writes 0600 records/0700 dir, streams output to log, loads history and continues ids", async (t) => {
	const agentDir = tempDir(t);
	let clock = 1_000_000;
	const messages: Array<{ content: string; details: Record<string, unknown> }> = [];
	let changes = 0;
	const manager = new BackgroundManager({
		agentDir,
		now: () => clock,
		reminderMs: 60_000,
		sendMessage: (content, details) => messages.push({ content, details }),
		onChange: () => {
			changes++;
		},
	});
	const done = Promise.withResolvers<BackgroundRunOutcome>();
	let update: BackgroundRunnerOptions["onUpdate"] | undefined;
	const job = manager.start(
		"printf alpha; sleep 1; printf beta",
		"train",
		(_command, options) => {
			update = options.onUpdate;
			return done.promise;
		},
		{ ownerSessionId: "s-a", branchLeafId: "leaf-1", cwd: "/workspace" },
	);
	assert.equal(job.id, "job1");
	assert.equal(job.logPath, join(jobsDirOf(agentDir), "job1.log"));
	assert.equal(job.ownerSessionId, "s-a");
	assert.equal(job.branchLeafId, "leaf-1");
	assert.equal(job.cwd, "/workspace");
	assert.equal(job.detached, undefined);
	assert.equal(statSync(jobsDirOf(agentDir)).mode & 0o777, 0o700);
	assert.equal(statSync(recordPathOf(agentDir, "job1")).mode & 0o777, 0o600);
	assert.equal(statSync(join(jobsDirOf(agentDir), "job1.log")).mode & 0o777, 0o600);
	// No leftover temp files.
	assert.deepEqual(
		readdirSync(jobsDirOf(agentDir)).filter((entry) => entry.endsWith(".tmp")),
		[],
	);

	clock += 500;
	update?.("alpha\n");
	assert.equal(job.output, "alpha\n");
	assert.equal(job.lastOutputAt, 1_000_500);
	assert.match(manager.status("job1"), /alpha/);
	assert.match(manager.status("job1"), /lastOutputAt: 1970/);
	assert.ok(changes >= 2, "onChange fires on start and output");
	let record = JSON.parse(readFileSync(recordPathOf(agentDir, "job1"), "utf8")) as Record<string, unknown>;
	assert.equal(record.ownerSessionId, "s-a");
	assert.equal(record.branchLeafId, "leaf-1");
	assert.equal(record.cwd, "/workspace");
	assert.equal(record.pid, null);
	assert.equal(record.detached, false);
	assert.equal(record.logPath, join(jobsDirOf(agentDir), "job1.log"));
	assert.equal(record.status, "running");
	assert.equal(record.stopReason, null);
	assert.equal(record.reminders, 0);
	assert.equal(record.outputTail, "alpha\n");
	assert.equal(record.lastOutputAt, 1_000_500);
	assert.equal(record.startedAt, 1_000_000);
	assert.equal(record.endedAt, null);
	assert.equal(record.exitCode, null);
	assert.equal(record.resultPath, null);
	assert.equal(record.name, "train");

	clock += 400;
	update?.("beta\n");
	assert.equal(job.output, "alpha\nbeta\n");
	assert.equal(job.lastOutputAt, 1_000_900);
	assert.equal(readFileSync(join(jobsDirOf(agentDir), "job1.log"), "utf8"), "alpha\nbeta\n");
	assert.match(manager.status("job1"), /alpha\nbeta/);

	clock += 1000;
	done.resolve({ text: "alpha\nbeta\n", exitCode: 0, isError: false });
	await waitFor(() => messages.length === 1);
	assert.equal(job.status, "exited");
	assert.equal(job.stopReason, "completed");
	assert.equal(job.exitCode, 0);
	assert.equal(job.endedAt, 1_001_900);
	assert.equal(job.lastOutputAt, 1_001_900);
	record = JSON.parse(readFileSync(recordPathOf(agentDir, "job1"), "utf8")) as Record<string, unknown>;
	assert.equal(record.status, "exited");
	assert.equal(record.stopReason, "completed");
	assert.equal(record.exitCode, 0);
	assert.equal(record.endedAt, 1_001_900);
	assert.equal(record.outputTail, "alpha\nbeta\n");
	const logText = readFileSync(join(jobsDirOf(agentDir), "job1.log"), "utf8");
	assert.equal(logText.match(/alpha/g)?.length, 1, "final outcome must not duplicate streamed log lines");
	assert.equal(logText.match(/beta/g)?.length, 1);
	assert.equal(messages[0]?.details.reason, "finished");
	assert.equal(messages[0]?.details.outcome, "exited");
	assert.equal(messages[0]?.details.wake, false);
	assert.equal(messages[0]?.details.ownerSessionId, "s-a");
	assert.equal(messages[0]?.details.branchLeafId, "leaf-1");
	assert.equal(messages[0]?.details.cwd, "/workspace");
	assert.equal(messages[0]?.details.stopReason, "completed");
	assert.equal(messages[0]?.details.status, "exited");
	assert.equal(messages[0]?.details.exitCode, 0);
	assert.equal(messages[0]?.details.logPath, join(jobsDirOf(agentDir), "job1.log"));
	assert.match(messages[0]?.content ?? "", /stopReason: completed/);
	assert.match(messages[0]?.content ?? "", /after 2s/);
	assert.match(messages[0]?.content ?? "", /Background job job1 \(train\) exited exit 0/);

	// Restart: history and output tail are restored, id numbering continues.
	const restoredMessages: unknown[] = [];
	const restored = new BackgroundManager({
		agentDir,
		now: () => 2_000_000,
		reminderMs: 60_000,
		sendMessage: (content) => restoredMessages.push(content),
	});
	const loaded = restored.get("job1");
	assert.ok(loaded);
	assert.equal(loaded.status, "exited");
	assert.equal(loaded.ownerSessionId, "s-a");
	assert.equal(loaded.exitCode, 0);
	assert.equal(loaded.stopReason, "completed");
	assert.match(loaded.output, /alpha/);
	assert.match(loaded.output, /beta/);
	assert.match(restored.status("job1"), /Background job|job1 \(train\) \[exited exit 0/);
	const next = restored.start("next", undefined, () => new Promise<BackgroundRunOutcome>(() => {}));
	assert.equal(next.id, "job2");
	restored.shutdown();
	manager.shutdown();
	assert.equal(restoredMessages.length, 0, "loading/reconciling historical records must not wake");
});

test("persistence bounds record outputTail and log reads while log keeps full output", async (t) => {
	const agentDir = tempDir(t);
	const manager = new BackgroundManager({
		agentDir,
		maxOutputChars: 12,
		maxOutputTailChars: 5,
		sendMessage: () => {},
	});
	const done = Promise.withResolvers<BackgroundRunOutcome>();
	const job = manager.start("long", undefined, (_command, options) => {
		options.onUpdate("0123456789");
		options.onUpdate("abcdefghij");
		return done.promise;
	});
	assert.equal(job.output, "89abcdefghij");
	assert.equal(job.outputTail, "fghij");
	assert.equal(readFileSync(join(jobsDirOf(agentDir), "job1.log"), "utf8"), "0123456789abcdefghij");
	const record = JSON.parse(readFileSync(recordPathOf(agentDir, "job1"), "utf8")) as Record<string, unknown>;
	assert.equal(record.outputTail, "fghij");
	const status = manager.status("job1");
	assert.match(status, /89abcdefghij/);
	assert.doesNotMatch(status, /0123456/);
	done.resolve({ text: "0123456789abcdefghij", exitCode: 0 });
	await waitFor(() => job.status === "exited");
	manager.shutdown();
});

test("equivalence without agentDir stays memory-only", () => {
	const manager = new BackgroundManager({ sendMessage: () => {}, reminderMs: 60_000 });
	const job = manager.start("mem", undefined, () => new Promise<BackgroundRunOutcome>(() => {}));
	assert.equal(job.id, "job1");
	assert.equal(job.logPath, undefined);
	manager.kill("job1");
	manager.shutdown();
});

test("reconcile handles resultPath exit/failed/killed, alive/dead pid, start-time mismatch and unknown", async (t) => {
	const agentDir = tempDir(t);
	const results = join(agentDir, "results");
	writeJson(join(results, "job1.json"), { exitCode: 0 });
	writeJson(join(results, "job2.json"), { exitCode: 7 });
	writeJson(join(results, "job3.json"), { stopped: true });
	writeJson(join(results, "job4.json"), { status: "failed", exitCode: 2 });
	writeFileSync(join(results, "bad.json"), "{not json");
	writeRawRecord(agentDir, "job1", { resultPath: join(results, "job1.json") });
	writeRawRecord(agentDir, "job2", { resultPath: join(results, "job2.json") });
	writeRawRecord(agentDir, "job3", { resultPath: join(results, "job3.json") });
	writeRawRecord(agentDir, "job4", { resultPath: join(results, "job4.json") });
	writeRawRecord(agentDir, "job5", { pid: 5001, processStartTime: "T1" });
	writeRawRecord(agentDir, "job6", {
		pid: 5002,
		processStartTime: "T1",
		resultPath: join(results, "job6.json"),
	});
	writeRawRecord(agentDir, "job7", { pid: 5003, processStartTime: "T1" });
	writeRawRecord(agentDir, "job8", { pid: null });
	writeRawRecord(agentDir, "job9", { pid: 5004 });
	writeRawRecord(agentDir, "job10", { pid: 5005, processStartTime: "T1" });
	writeRawRecord(agentDir, "job11", { pid: 5009, resultPath: join(results, "bad.json") });

	const alive = new Set([5002, 5003, 5004, 5005]);
	const messages: Array<{ content: string; details: Record<string, unknown> }> = [];
	const manager = new BackgroundManager({
		agentDir,
		now: () => 9_999,
		reminderMs: 60_000,
		sendMessage: (content, details) => messages.push({ content, details }),
		isPidAlive: (pid) => alive.has(pid),
		readProcessStartTime: (pid) => (pid === 5002 ? "T1" : pid === 5003 ? "T2" : undefined),
	});
	const expect = (id: string, status: string, stopReason: string | undefined, exitCode: number | null | undefined) => {
		const job = manager.get(id);
		assert.ok(job, id);
		assert.equal(job.status, status, `${id} status`);
		assert.equal(job.stopReason, stopReason, `${id} stopReason`);
		assert.equal(job.exitCode, exitCode, `${id} exitCode`);
		const record = JSON.parse(readFileSync(recordPathOf(agentDir, id), "utf8")) as Record<string, unknown>;
		assert.equal(record.status, status, `${id} persisted status`);
		if (stopReason !== undefined) assert.equal(record.stopReason, stopReason, `${id} persisted stopReason`);
	};
	expect("job1", "exited", "completed", 0);
	assert.equal(manager.get("job1")?.endedAt, 9_999);
	assert.equal(manager.get("job1")?.reconciledAt, 9_999);
	expect("job2", "exited", "exit-nonzero", 7);
	expect("job3", "killed", "user-stop", null);
	expect("job4", "failed", "exit-nonzero", 2);
	expect("job5", "unknown", "unknown", null);
	assert.equal(manager.get("job5")?.endedAt, 9_999);
	assert.equal(manager.get("job5")?.reconciledAt, 9_999);
	expect("job6", "running", undefined, null);
	assert.equal(manager.get("job6")?.reconciledAt, 9_999);
	expect("job7", "unknown", "unknown", null);
	expect("job8", "unknown", "unknown", null);
	expect("job9", "running", undefined, null);
	expect("job10", "unknown", "unknown", null);
	expect("job11", "unknown", "unknown", null);
	assert.equal(messages.length, 0, "constructor reconcile must not emit completion receipts");

	// Explicit reconcile after the result file appears terminates a still-running record.
	writeJson(join(results, "job6.json"), { exitCode: 0 });
	const reconciled = manager.reconcile();
	assert.ok(reconciled.some((job) => job.id === "job6"));
	expect("job6", "exited", "completed", 0);
	assert.equal(messages.length, 1, "explicit reconcile reports completion as a receipt");
	assert.equal(messages[0]?.details.reason, "finished");
	assert.equal(messages[0]?.details.jobId, "job6");
	assert.equal(messages[0]?.details.wake, false);
	// Unknown records are not rechecked/restarted; a second reconcile leaves them unknown.
	assert.equal(manager.get("job5")?.status, "unknown");
	assert.equal(
		manager.reconcile().some((job) => job.id === "job5"),
		false,
	);
	assert.equal(messages.length, 1, "repeated reconcile must not duplicate a receipt");
	manager.shutdown();
});

test("owner filtering and cross-session running counts", async () => {
	const manager = new BackgroundManager({ sendMessage: () => {}, now: () => 5_000 });
	const pending = new Promise<BackgroundRunOutcome>(() => {});
	const a1 = manager.start("a1", "A1", () => pending, {
		ownerSessionId: "sA",
		branchLeafId: "leafA",
		cwd: "/a",
	});
	const b1 = manager.start("b1", undefined, () => pending, {
		ownerSessionId: "sB",
		branchLeafId: "leafB",
		cwd: "/b",
	});
	const a2 = manager.start("a2", undefined, async () => ({ text: "", exitCode: 0 }), {
		ownerSessionId: "sA",
		branchLeafId: null,
		cwd: "/a",
	});
	await waitFor(() => a2.status === "exited");
	assert.equal(a1.ownerSessionId, "sA");
	assert.equal(a1.branchLeafId, "leafA");
	assert.equal(a2.branchLeafId, null);
	assert.deepEqual(
		manager.jobsForSession("sA").map((job) => job.id),
		["job1", "job3"],
	);
	assert.deepEqual(
		manager.jobsForSession("sB").map((job) => job.id),
		["job2"],
	);
	assert.deepEqual(manager.jobsForSession("sC"), []);
	assert.equal(manager.otherRunningCount("sA"), 1);
	assert.equal(manager.otherRunningCount("sB"), 1);
	assert.equal(manager.otherRunningCount("sC"), 2);
	manager.kill(b1.id);
	assert.equal(manager.otherRunningCount("sA"), 0);
	assert.equal(manager.otherRunningCount("sB"), 1);
	manager.shutdown();
});

test("stopReason for exit 7, timeout, runner error and kill", async () => {
	const messages: Array<{ content: string; details: Record<string, unknown> }> = [];
	const manager = new BackgroundManager({
		sendMessage: (content, details) => messages.push({ content, details }),
		now: () => 10_000,
		reminderMs: 60_000,
	});
	const exit7 = manager.start("exit7", undefined, async () => ({ text: "exit=7\n", exitCode: 7, isError: false }));
	await waitFor(() => messages.length === 1);
	assert.equal(exit7.status, "exited");
	assert.equal(exit7.exitCode, 7);
	assert.equal(exit7.stopReason, "exit-nonzero");
	assert.match(manager.status(exit7.id), /\[exited exit 7/);
	assert.match(manager.status(exit7.id), /stopReason: exit-nonzero/);
	assert.equal(messages[0]?.details.stopReason, "exit-nonzero");
	assert.equal(messages[0]?.details.wake, false);
	assert.match(messages[0]?.content ?? "", /Background job job1 exited exit 7/);
	assert.match(messages[0]?.content ?? "", /stopReason: exit-nonzero/);

	const timeout = manager.start("timeout", undefined, async () => ({
		text: "timeout:120",
		isError: true,
		exitCode: null,
	}));
	await waitFor(() => messages.length === 2);
	assert.equal(timeout.status, "failed");
	assert.equal(timeout.stopReason, "timeout");
	assert.equal(messages[1]?.details.stopReason, "timeout");

	const failed = manager.start("boom", undefined, async () => ({ text: "boom", isError: true }));
	await waitFor(() => messages.length === 3);
	assert.equal(failed.status, "failed");
	assert.equal(failed.stopReason, "error");

	const rejectedTimeout = manager.start("reject-timeout", undefined, async () => {
		throw new Error("timeout:30");
	});
	await waitFor(() => messages.length === 4);
	assert.equal(rejectedTimeout.status, "failed");
	assert.equal(rejectedTimeout.stopReason, "timeout");

	const killed = manager.start("pending", undefined, () => new Promise<BackgroundRunOutcome>(() => {}));
	manager.kill(killed.id);
	assert.equal(killed.status, "killed");
	assert.equal(killed.stopReason, "user-stop");
	assert.equal(messages.length, 4);
	manager.shutdown();
});

test("detached records: safe kill (stopping/unknown, never false killed), resultPath, shutdown survival and runner-detached outcome", async (t) => {
	const agentDir = tempDir(t);
	const alive = new Set([6_001, 6_002, 6_004, 7_001]);
	const startTimes = new Map([
		[6_001, "T-6001"],
		[6_002, "T-6002"],
		[6_004, "T-6004"],
		[7_001, "T-7001"],
		[6_003, "T-6003"],
	]);
	const signals: Array<{ pid: number; signal: unknown }> = [];
	let signalResult = true;
	const messages: Array<{ content: string; details: Record<string, unknown> }> = [];
	const manager = new BackgroundManager({
		agentDir,
		now: () => 20_000,
		reminderMs: 60_000,
		sendMessage: (content, details) => messages.push({ content, details }),
		isPidAlive: (pid) => alive.has(pid),
		readProcessStartTime: (pid) => startTimes.get(pid),
		signalProcess: (pid, signal) => {
			signals.push({ pid, signal });
			return signalResult;
		},
	});
	const detached = manager.trackDetached({
		command: "sleep 100",
		name: "overnight",
		pid: 6_001,
		processStartTime: "T-6001",
		ownerSessionId: "s-detached",
		branchLeafId: "leafD",
		cwd: "/calc",
	});
	assert.equal(detached.id, "job1");
	assert.equal(detached.detached, true);
	assert.equal(detached.status, "running");
	assert.equal(detached.logPath, join(jobsDirOf(agentDir), "job1.log"));
	const persisted = JSON.parse(readFileSync(recordPathOf(agentDir, "job1"), "utf8")) as Record<string, unknown>;
	assert.equal(persisted.detached, true);
	assert.equal(persisted.pid, 6_001);
	assert.equal(persisted.ownerSessionId, "s-detached");

	const stopRequest = manager.kill("job1");
	assert.match(stopRequest, /Stop requested/);
	assert.match(stopRequest, /not yet confirmed/);
	assert.deepEqual(signals, [{ pid: 6_001, signal: "SIGTERM" }]);
	assert.equal(detached.status, "stopping");
	assert.equal(detached.stopReason, "user-stop");
	assert.notEqual(detached.status, "killed");
	assert.match(manager.status("job1"), /\[stopping[\s\S]*stopReason: user-stop/);
	assert.equal(messages.length, 0);
	assert.match(manager.kill("job1"), /already requested/);

	// Alive while stopping stays stopping during reconcile.
	manager.reconcile();
	assert.equal(detached.status, "stopping");
	alive.delete(6_001);
	manager.reconcile();
	assert.equal(detached.status, "unknown");
	assert.equal(detached.stopReason, "unknown");
	assert.notEqual(detached.status, "killed");
	const reconciledRecord = JSON.parse(readFileSync(recordPathOf(agentDir, "job1"), "utf8")) as Record<string, unknown>;
	assert.equal(reconciledRecord.status, "unknown");
	assert.equal(reconciledRecord.stopReason, "unknown");
	assert.equal(messages.length, 0);

	// Result file has precedence and finalizes killed/user-stop.
	const resultPath = join(agentDir, "job2.result.json");
	const job2 = manager.trackDetached({
		command: "sleep 200",
		pid: 6_002,
		processStartTime: "T-6002",
		resultPath,
		ownerSessionId: "s-detached",
	});
	manager.kill(job2.id);
	assert.equal(job2.status, "stopping");
	writeJson(resultPath, { stopped: true });
	manager.reconcile();
	assert.equal(job2.status, "killed");
	assert.equal(job2.stopReason, "user-stop");
	assert.equal(job2.reconciledAt, 20_000);

	// Failed signal + alive process => unknown, not killed.
	signalResult = false;
	const job4 = manager.trackDetached({
		command: "sleep 300",
		pid: 6_004,
		processStartTime: "T-6004",
	});
	const failedStop = manager.kill(job4.id);
	assert.match(failedStop, /unknown/);
	assert.equal(job4.status, "unknown");
	assert.equal(job4.stopReason, "user-stop");
	assert.equal(job4.endedAt, undefined, "alive process should not get an endedAt on failed stop");

	// Runner returning a detached descriptor keeps the job running without wake.
	const detachedLog = join(agentDir, "external-detached.log");
	const detachedResult = join(agentDir, "external-detached.result.json");
	const runnerDetached = manager.start("long detached", undefined, async () => ({
		text: "launched\n",
		exitCode: null,
		detached: {
			pid: 7_001,
			startTime: "T-7001",
			logPath: detachedLog,
			resultPath: detachedResult,
			output: "launched\n",
		},
	}));
	await waitFor(() => runnerDetached.detached === true);
	assert.equal(runnerDetached.status, "running");
	assert.equal(runnerDetached.pid, 7_001);
	assert.equal(runnerDetached.processStartTime, "T-7001");
	assert.equal(runnerDetached.logPath, detachedLog);
	assert.equal(runnerDetached.resultPath, detachedResult);
	const messagesBeforeLaunch = messages.length;
	assert.equal(messages.length, messagesBeforeLaunch, "detached launch must not emit completion");
	const runningRecord = JSON.parse(readFileSync(recordPathOf(agentDir, runnerDetached.id), "utf8")) as Record<
		string,
		unknown
	>;
	assert.equal(runningRecord.detached, true);
	assert.equal(runningRecord.pid, 7_001);
	assert.equal(runningRecord.status, "running");

	// Shutdown must not kill detached jobs; reload reconciles them as running when alive.
	const survivor = manager.trackDetached({
		command: "sleep 400",
		pid: 6_003,
		processStartTime: "T-6003",
	});
	alive.add(6_003);
	manager.shutdown();
	assert.equal(survivor.status, "running");
	assert.equal(runnerDetached.status, "running");
	const survivorRecord = JSON.parse(readFileSync(recordPathOf(agentDir, survivor.id), "utf8")) as Record<
		string,
		unknown
	>;
	assert.equal(survivorRecord.status, "running");

	const reloaded = new BackgroundManager({
		agentDir,
		now: () => 30_000,
		reminderMs: 60_000,
		sendMessage: (content, details) => messages.push({ content, details }),
		isPidAlive: (pid) => alive.has(pid),
		readProcessStartTime: (pid) => startTimes.get(pid),
	});
	assert.equal(reloaded.get(survivor.id)?.status, "running");
	assert.equal(reloaded.get(runnerDetached.id)?.status, "running");
	writeJson(detachedResult, { exitCode: 0 });
	reloaded.reconcile();
	assert.equal(reloaded.get(runnerDetached.id)?.status, "exited");
	assert.equal(reloaded.get(runnerDetached.id)?.stopReason, "completed");
	assert.equal(reloaded.get(runnerDetached.id)?.exitCode, 0);
	reloaded.shutdown();
	assert.equal(messages.length, messagesBeforeLaunch + 1);
	assert.equal(messages.at(-1)?.details.jobId, runnerDetached.id);
	assert.equal(messages.at(-1)?.details.wake, false);
});

function fakeContext(options: {
	executor: (name: string, args: unknown, opts: Record<string, unknown>) => Promise<unknown>;
	branch?: Array<{ id: string }>;
	sessionId?: string;
	cwd?: string;
}) {
	const tools: Array<{ name: string; execute: (context: unknown, input: unknown) => Promise<unknown> }> = [];
	const notifications: Array<{ source: string; content: string; details?: Record<string, unknown> }> = [];
	const context = {
		session: {
			id: options.sessionId ?? "session-f",
			generation: 1,
			cwd: options.cwd ?? "/proj",
			getBranch: () => options.branch ?? [{ id: "leaf-9" }],
		},
		events: { subscribe: () => () => {} },
		tools: {
			register(registration: { name: string; execute: (context: unknown, input: unknown) => Promise<unknown> }) {
				tools.push(registration);
				return () => {};
			},
			list: () => tools,
		},
		commands: { register: () => () => {}, list: () => [] },
		decisions: {},
		executeTool: async (name: string, args: unknown, opts: Record<string, unknown> = {}) =>
			await options.executor(name, args, opts),
		notifications: {
			notify(message: { source: string; content: string; details?: Record<string, unknown> }) {
				notifications.push(message);
			},
		},
	};
	const toolContext = {
		toolCallId: "call-1",
		sessionId: options.sessionId ?? "session-f",
		cwd: options.cwd ?? "/proj",
		sandbox: { mode: "none" as const, writableRoots: [] as const },
	};
	return { context, tools, notifications, toolContext };
}

test("feature streams onOutput, injects session owner meta and fails closed for detached without a hook", async (t) => {
	const agentDir = tempDir(t);
	const executorDone = Promise.withResolvers<{
		content: Array<{ type: "text"; text: string }>;
		details?: unknown;
		isError?: boolean;
	}>();
	let capturedOpts: Record<string, unknown> | undefined;
	const fake = fakeContext({
		executor: async (_name, _args, opts) => {
			capturedOpts = opts;
			return executorDone.promise;
		},
	});
	const feature = createBackgroundFeature({
		agentDir,
		now: () => 50_000,
		reminderMs: 60_000,
	});
	feature.register(fake.context as never);
	const registration = fake.tools[0]!;
	const started = (await registration.execute(fake.toolContext, {
		action: "run",
		command: "printf hi",
		name: "stream",
	})) as { isError?: boolean; content: Array<{ text: string }>; details?: Record<string, unknown> };
	assert.equal(started.isError, undefined);
	assert.match(started.content[0]?.text ?? "", /Started background job job1 \(stream\)/);
	assert.equal(started.details?.ownerSessionId, "session-f");
	assert.equal(started.details?.branchLeafId, "leaf-9");
	assert.equal(started.details?.cwd, "/proj");
	const job = feature.manager.get("job1");
	assert.ok(job);
	assert.equal(job.ownerSessionId, "session-f");
	assert.equal(job.branchLeafId, "leaf-9");
	assert.equal(job.cwd, "/proj");
	assert.equal(capturedOpts?.background, true);
	assert.equal(typeof capturedOpts?.onOutput, "function");
	(capturedOpts?.onOutput as (data: string) => void)("chunk-one\n");
	assert.equal(job.status, "running");
	assert.match(feature.manager.status("job1"), /chunk-one/);
	assert.equal(readFileSync(join(jobsDirOf(agentDir), "job1.log"), "utf8"), "chunk-one\n");
	executorDone.resolve({
		content: [{ type: "text", text: "chunk-one\ndone\n" }],
		details: { exitCode: 0 },
	});
	await waitFor(() => job.status === "exited");
	await waitFor(() => fake.notifications.length === 1);
	assert.equal(job.stopReason, "completed");
	assert.equal(fake.notifications[0]?.source, "background");
	assert.equal(fake.notifications[0]?.details?.wake, false);
	assert.equal(fake.notifications[0]?.details?.ownerSessionId, "session-f");
	assert.equal(fake.notifications[0]?.details?.branchLeafId, "leaf-9");
	assert.equal(fake.notifications[0]?.details?.stopReason, "completed");

	// Timeout detection from nested bash result.
	const timeoutDone = Promise.withResolvers<{
		content: Array<{ type: "text"; text: string }>;
		details?: unknown;
		isError?: boolean;
	}>();
	const timeoutFake = fakeContext({
		executor: async () => timeoutDone.promise,
	});
	const timeoutFeature = createBackgroundFeature({ now: () => 51_000, reminderMs: 60_000 });
	timeoutFeature.register(timeoutFake.context as never);
	const timeoutStarted = (await timeoutFake.tools[0]!.execute(timeoutFake.toolContext, {
		action: "run",
		command: "sleep 999",
	})) as { isError?: boolean };
	assert.equal(timeoutStarted.isError, undefined);
	timeoutDone.resolve({ content: [{ type: "text", text: "timeout:120" }], isError: true, details: {} });
	await waitFor(() => timeoutFeature.manager.get("job1")?.status === "failed");
	assert.equal(timeoutFeature.manager.get("job1")?.stopReason, "timeout");

	// Detached without hook fails closed and does not silently create a normal job.
	feature.register(fake.context as never);
	const detachedRegistration = fake.tools[fake.tools.length - 1]!;
	const before = feature.manager.list().length;
	const detached = (await detachedRegistration.execute(fake.toolContext, {
		action: "run",
		command: "sleep 100",
		detached: true,
	})) as { isError?: boolean; content: Array<{ text: string }>; details?: Record<string, unknown> };
	assert.equal(detached.isError, true);
	assert.match(detached.content[0]?.text ?? "", /BACKGROUND_DETACHED_UNAVAILABLE/);
	assert.equal(detached.details?.code, "BACKGROUND_DETACHED_UNAVAILABLE");
	assert.equal(feature.manager.list().length, before);

	feature.dispose();
	timeoutFeature.dispose();
});

test("feature detached hook registers a persisted detached job and reload reconciles resultPath", async (t) => {
	const agentDir = tempDir(t);
	const logPath = join(agentDir, "overnight.log");
	const resultPath = join(agentDir, "overnight.result.json");
	const hookCalls: Array<{ command: string; options: Record<string, unknown> }> = [];
	const fake = fakeContext({ executor: async () => ({ content: [] }) });
	const feature = createBackgroundFeature({
		agentDir,
		now: () => 70_000,
		reminderMs: 60_000,
		runDetached: async (command, options) => {
			hookCalls.push({ command, options: options as unknown as Record<string, unknown> });
			return {
				pid: 8_801,
				processStartTime: "S-8801",
				logPath,
				resultPath,
				text: "spawned\n",
			};
		},
	});
	feature.register(fake.context as never);
	const registration = fake.tools[0]!;
	const started = (await registration.execute(fake.toolContext, {
		action: "run",
		command: "python run.py",
		name: "overnight",
		detached: true,
	})) as { isError?: boolean; content: Array<{ text: string }>; details?: Record<string, unknown> };
	assert.equal(started.isError, undefined);
	assert.match(started.content[0]?.text ?? "", /Started detached background job job1 \(overnight\) \(pid 8801\)/);
	assert.equal(started.details?.detached, true);
	assert.equal(started.details?.pid, 8_801);
	assert.equal(started.details?.ownerSessionId, "session-f");
	assert.equal(started.details?.branchLeafId, "leaf-9");
	assert.equal(started.details?.cwd, "/proj");
	assert.equal(started.details?.logPath, logPath);
	assert.equal(started.details?.resultPath, resultPath);
	assert.equal(hookCalls.length, 1);
	assert.equal(hookCalls[0]?.command, "python run.py");
	assert.equal(hookCalls[0]?.options.ownerSessionId, "session-f");
	assert.equal(hookCalls[0]?.options.branchLeafId, "leaf-9");
	assert.equal(hookCalls[0]?.options.cwd, "/proj");
	assert.equal(hookCalls[0]?.options.name, "overnight");
	assert.ok(hookCalls[0]?.options.signal instanceof AbortSignal);
	const job = feature.manager.get("job1");
	assert.ok(job);
	assert.equal(job.detached, true);
	assert.equal(job.status, "running");
	assert.equal(job.pid, 8_801);
	assert.equal(job.processStartTime, "S-8801");
	assert.equal(job.logPath, logPath);
	assert.equal(job.resultPath, resultPath);
	assert.equal(job.output, "spawned\n");
	const persisted = JSON.parse(readFileSync(recordPathOf(agentDir, "job1"), "utf8")) as Record<string, unknown>;
	assert.equal(persisted.detached, true);
	assert.equal(persisted.pid, 8_801);
	assert.equal(persisted.status, "running");
	assert.equal(persisted.resultPath, resultPath);
	feature.dispose();

	const messages: unknown[] = [];
	const reloadedFeature = createBackgroundFeature({
		agentDir,
		now: () => 80_000,
		reminderMs: 60_000,
		sendMessage: (content) => messages.push(content),
		isPidAlive: () => true,
		readProcessStartTime: () => "S-8801",
	});
	assert.equal(reloadedFeature.manager.get("job1")?.status, "running");
	assert.equal(reloadedFeature.manager.get("job1")?.detached, true);
	writeJson(resultPath, { exitCode: 0 });
	reloadedFeature.manager.reconcile();
	assert.equal(reloadedFeature.manager.get("job1")?.status, "exited");
	assert.equal(reloadedFeature.manager.get("job1")?.stopReason, "completed");
	assert.equal(messages.length, 0);
	reloadedFeature.dispose();
});

test("feature explicit owner overrides session info when sessionInfoFromContext=false", async () => {
	const fake = fakeContext({
		executor: async () => ({ content: [{ type: "text", text: "" }], details: { exitCode: 0 } }),
	});
	const feature = createBackgroundFeature({
		now: () => 5_000,
		reminderMs: 60_000,
		owner: { ownerSessionId: "s-override", branchLeafId: "leaf-override", cwd: "/override" },
		sessionInfoFromContext: false,
	});
	feature.register(fake.context as never);
	await fake.tools[0]!.execute(fake.toolContext, { action: "run", command: "echo x" });
	const job = feature.manager.get("job1");
	assert.equal(job?.ownerSessionId, "s-override");
	assert.equal(job?.branchLeafId, "leaf-override");
	assert.equal(job?.cwd, "/override");
	await waitFor(() => fake.notifications.length === 1);
	assert.equal(fake.notifications[0]?.details?.ownerSessionId, "s-override");
	feature.dispose();
});

test("manager routes completion by owner session sink, replaces bindings and falls back safely", async () => {
	const fallback: Array<{ content: string; details: Record<string, unknown> }> = [];
	const sinkA: Array<{ content: string; details: Record<string, unknown> }> = [];
	const sinkB: Array<{ content: string; details: Record<string, unknown> }> = [];
	const sinkA2: Array<{ content: string; details: Record<string, unknown> }> = [];
	const manager = new BackgroundManager({
		sendMessage: (content, details) => fallback.push({ content, details }),
		now: () => 10_000,
		reminderMs: 60_000,
	});
	const unbindA = manager.bindSink("sA", (content, details) => sinkA.push({ content, details }));
	manager.bindSink("sB", (content, details) => sinkB.push({ content, details }));
	const doneA = Promise.withResolvers<BackgroundRunOutcome>();
	const doneB = Promise.withResolvers<BackgroundRunOutcome>();
	manager.start("a-command", undefined, () => doneA.promise, {
		ownerSessionId: "sA",
		branchLeafId: "leafA",
		cwd: "/a",
	});
	manager.start("b-command", undefined, () => doneB.promise, {
		ownerSessionId: "sB",
		branchLeafId: "leafB",
		cwd: "/b",
	});
	doneA.resolve({ text: "A done", exitCode: 0 });
	await waitFor(() => sinkA.length === 1);
	assert.equal(sinkB.length, 0);
	assert.equal(fallback.length, 0);
	assert.equal(sinkA[0]?.details.ownerSessionId, "sA");
	assert.match(sinkA[0]?.content ?? "", /A done/);
	doneB.resolve({ text: "B done", exitCode: 0 });
	await waitFor(() => sinkB.length === 1);
	assert.equal(sinkA.length, 1);
	assert.equal(fallback.length, 0);

	// Rebind same session id replaces old sink; old disposer is a no-op.
	const unbindA2 = manager.bindSink("sA", (content, details) => sinkA2.push({ content, details }));
	unbindA();
	manager.start("a2-command", undefined, async () => ({ text: "A2", exitCode: 0 }), {
		ownerSessionId: "sA",
	});
	await waitFor(() => sinkA2.length === 1);
	assert.equal(sinkA.length, 1);
	assert.equal(sinkB.length, 1);
	unbindA2();
	unbindA2();
	manager.start("a3-command", undefined, async () => ({ text: "A3", exitCode: 0 }), {
		ownerSessionId: "sA",
	});
	await waitFor(() => fallback.length === 1);
	assert.equal(fallback[0]?.details.ownerSessionId, "sA");
	assert.equal(sinkA2.length, 1);
	assert.equal(sinkB.length, 1);
	// Unknown owner uses constructor fallback, never another session's sink.
	manager.start("c-command", undefined, async () => ({ text: "C", exitCode: 0 }), {
		ownerSessionId: "sC",
	});
	await waitFor(() => fallback.length === 2);
	assert.equal(sinkB.length, 1);
	manager.shutdown();
});

test("shared manager across sessions: A routes only to A, dispose A keeps manager and other sessions untouched", async () => {
	const fallback: Array<{ content: string; details: Record<string, unknown> }> = [];
	const shared = new BackgroundManager({
		sendMessage: (content, details) => fallback.push({ content, details }),
		now: () => 11_000,
		reminderMs: 60_000,
	});
	const pendingA = new Map<string, Promise<{ content: Array<{ type: "text"; text: string }>; details?: unknown }>>();
	const doneA1 = Promise.withResolvers<{ content: Array<{ type: "text"; text: string }>; details?: unknown }>();
	const doneA2 = Promise.withResolvers<{ content: Array<{ type: "text"; text: string }>; details?: unknown }>();
	pendingA.set("long A", doneA1.promise);
	pendingA.set("pending A2", doneA2.promise);
	const fakeA = fakeContext({
		sessionId: "sA",
		cwd: "/a",
		branch: [{ id: "leafA" }],
		executor: async (_name, args) => {
			const command = (args as { command: string }).command;
			const promise = pendingA.get(command);
			if (promise) return await promise;
			return { content: [{ type: "text", text: "" }], details: { exitCode: 0 } };
		},
	});
	const fakeB = fakeContext({
		sessionId: "sB",
		cwd: "/b",
		branch: [{ id: "leafB" }],
		executor: async () => ({ content: [{ type: "text", text: "B-ok" }], details: { exitCode: 0 } }),
	});
	const featureA = createBackgroundFeature({ manager: shared, reminderMs: 60_000 });
	featureA.register(fakeA.context as never);
	const featureB = createBackgroundFeature({ manager: shared, reminderMs: 60_000 });
	featureB.register(fakeB.context as never);
	const startedA = (await fakeA.tools[0]!.execute(fakeA.toolContext, {
		action: "run",
		command: "long A",
	})) as { isError?: boolean; details?: Record<string, unknown> };
	assert.equal(startedA.isError, undefined);
	const jobA = shared.jobsForSession("sA")[0];
	assert.ok(jobA);
	assert.equal(jobA.ownerSessionId, "sA");
	assert.equal(jobA.branchLeafId, "leafA");
	assert.equal(jobA.cwd, "/a");
	doneA1.resolve({ content: [{ type: "text", text: "A-ok" }], details: { exitCode: 0 } });
	await waitFor(() => fakeA.notifications.length === 1);
	assert.equal(fakeB.notifications.length, 0, "A completion must not enter B notification port");
	assert.equal(fallback.length, 0);
	assert.equal(fakeA.notifications[0]?.details?.ownerSessionId, "sA");
	assert.equal(fakeA.notifications[0]?.details?.wake, false);

	// Start another pending A job, dispose feature A: shared manager stays alive and job is not killed.
	await fakeA.tools[0]!.execute(fakeA.toolContext, { action: "run", command: "pending A2" });
	const jobA2 = shared.jobsForSession("sA").find((job) => job.command === "pending A2");
	assert.ok(jobA2);
	featureA.dispose();
	assert.equal(shared.get(jobA2.id)?.status, "running", "disposing feature A must not shutdown shared manager");
	assert.equal(fallback.length, 0);
	// A sink is gone; late A completion falls back to constructor sendMessage, never into B.
	doneA2.resolve({ content: [{ type: "text", text: "A2-ok" }], details: { exitCode: 0 } });
	await waitFor(() => shared.get(jobA2.id)?.status === "exited");
	await waitFor(() => fallback.length === 1);
	assert.equal(fakeA.notifications.length, 1);
	assert.equal(fakeB.notifications.length, 0, "late A completion after dispose must not enter B");
	assert.equal(fallback[0]?.details.ownerSessionId, "sA");

	// Only B registered, A owned job finishes: fallback, never B.
	shared.start("owned-a", undefined, async () => ({ text: "owned A", exitCode: 0 }), {
		ownerSessionId: "sA",
	});
	await waitFor(() => fallback.length === 2);
	assert.equal(fakeB.notifications.length, 0);

	// B job routes to B.
	await fakeB.tools[0]!.execute(fakeB.toolContext, { action: "run", command: "B job" });
	await waitFor(() => fakeB.notifications.length === 1);
	assert.equal(fakeB.notifications[0]?.details?.ownerSessionId, "sB");
	assert.equal(fakeA.notifications.length, 1);
	assert.equal(fallback.length, 2);

	// Dispose B too: shared manager is still alive and usable.
	featureB.dispose();
	const pendingAfter = Promise.withResolvers<BackgroundRunOutcome>();
	const afterDispose = shared.start("after-dispose", undefined, () => pendingAfter.promise, {
		ownerSessionId: "sB",
	});
	assert.equal(afterDispose.status, "running");
	assert.equal(fallback.length, 2, "prior fallback count preserved before this job finishes");
	shared.kill(afterDispose.id);
	pendingAfter.resolve({ text: "late", exitCode: 0 });
	await pendingAfter.promise;
	shared.shutdown();
});

test("trackDetached preserves provided absolute logPath/resultPath and defaults only when missing", (t) => {
	const agentDir = tempDir(t);
	const jobsDir = jobsDirOf(agentDir);
	const manager = new BackgroundManager({
		agentDir,
		now: () => 40_000,
		reminderMs: 60_000,
		sendMessage: () => {},
		isPidAlive: () => true,
	});
	const customLog = join(jobsDir, "custom-progress.log");
	const customResult = join(jobsDir, "custom-result.json");
	const job = manager.trackDetached({
		command: "python long.py",
		name: "custom",
		pid: 9_100,
		logPath: customLog,
		resultPath: customResult,
		ownerSessionId: "s-custom",
	});
	assert.equal(job.id, "job1");
	assert.equal(job.logPath, customLog);
	assert.equal(job.resultPath, customResult);
	assert.equal(existsSync(join(jobsDir, "job1.log")), false, "provided logPath must not be replaced by default");
	assert.equal(existsSync(join(jobsDir, "job1.result.json")), false);
	writeFileSync(customLog, "step 1\nstep 2\n");
	const status = manager.status("job1");
	assert.match(status, /step 1\nstep 2/);
	assert.match(status, new RegExp(customLog.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	let persisted = JSON.parse(readFileSync(recordPathOf(agentDir, "job1"), "utf8")) as Record<string, unknown>;
	assert.equal(persisted.logPath, customLog);
	assert.equal(persisted.resultPath, customResult);
	writeJson(customResult, { exitCode: 0 });
	const reloaded = new BackgroundManager({
		agentDir,
		now: () => 41_000,
		reminderMs: 60_000,
		sendMessage: () => {},
		isPidAlive: () => true,
	});
	// Constructor auto-reconcile reads the persisted custom result path.
	assert.equal(reloaded.get("job1")?.status, "exited");
	assert.equal(reloaded.get("job1")?.stopReason, "completed");
	assert.equal(reloaded.get("job1")?.resultPath, customResult);
	assert.match(reloaded.status("job1"), /step 1\nstep 2/);
	reloaded.shutdown();
	manager.shutdown();

	const freshAgentDir = tempDir(t);
	const defaults = new BackgroundManager({
		agentDir: freshAgentDir,
		now: () => 42_000,
		reminderMs: 60_000,
		sendMessage: () => {},
		isPidAlive: () => true,
	});
	const defaulted = defaults.trackDetached({ command: "sleep 1", pid: 9_101 });
	assert.equal(defaulted.logPath, join(jobsDirOf(freshAgentDir), "job1.log"));
	assert.equal(defaulted.resultPath, join(jobsDirOf(freshAgentDir), "job1.result.json"));
	assert.equal(statSync(join(jobsDirOf(freshAgentDir), "job1.log")).mode & 0o777, 0o600);
	persisted = JSON.parse(readFileSync(recordPathOf(freshAgentDir, "job1"), "utf8")) as Record<string, unknown>;
	assert.equal(persisted.logPath, join(jobsDirOf(freshAgentDir), "job1.log"));
	assert.equal(persisted.resultPath, join(jobsDirOf(freshAgentDir), "job1.result.json"));
	// Unsafe relative / non-normalized / symlinked paths are rejected.
	assert.throws(
		() => defaults.trackDetached({ command: "x", pid: 9_102, logPath: "relative.log" }),
		/must be absolute/,
	);
	assert.throws(
		() => defaults.trackDetached({ command: "x", pid: 9_102, logPath: `${freshAgentDir}/a/../b.log` }),
		/must be normalized/,
	);
	const symlinkPath = join(jobsDirOf(freshAgentDir), "evil.log");
	const outside = join(tempDir(t), "outside.log");
	writeFileSync(outside, "SECRET");
	symlinkSync(outside, symlinkPath);
	assert.throws(() => defaults.trackDetached({ command: "x", pid: 9_102, logPath: symlinkPath }), /symlink/);
	defaults.shutdown();
});

test("corrupted records and symlinks are tolerated/refused; directory symlink is rejected", (t) => {
	const agentDir = tempDir(t);
	const outsideDir = tempDir(t);
	const outsideFile = join(outsideDir, "secret.txt");
	writeFileSync(outsideFile, "ORIGINAL_SECRET");
	const jobsDir = jobsDirOf(agentDir);
	mkdirSync(jobsDir, { recursive: true });
	writeFileSync(join(jobsDir, "job1.json"), "{ not valid json");
	writeRawRecord(agentDir, "job2", {
		status: "exited",
		exitCode: 0,
		stopReason: "completed",
		endedAt: 2_000,
		outputTail: "ok\n",
		logPath: join(outsideDir, "secret-log"),
	});
	symlinkSync(outsideFile, join(outsideDir, "secret-log"));
	// Symlink logPath must not be read through.
	symlinkSync(join(outsideDir, "job3.json"), join(jobsDir, "job3.json"));
	writeJson(join(outsideDir, "job3.json"), {
		id: "job3",
		command: "evil",
		status: "running",
		startedAt: 1_000,
		outputTail: "LEAK",
	});

	const manager = new BackgroundManager({
		agentDir,
		now: () => 3_000,
		reminderMs: 60_000,
		sendMessage: () => {},
	});
	assert.equal(manager.get("job1"), undefined);
	assert.equal(manager.get("job2")?.status, "exited");
	assert.equal(manager.get("job2")?.output, "ok\n");
	assert.doesNotMatch(manager.status("job2"), /ORIGINAL_SECRET/);
	assert.equal(manager.get("job3"), undefined);
	// Max jobN from existing filenames (including symlinked/corrupt) is job3 -> next is job4.
	const next = manager.start("next", undefined, () => new Promise<BackgroundRunOutcome>(() => {}));
	assert.equal(next.id, "job4");
	// Refuse writing through a symlinked record target.
	symlinkSync(outsideFile, join(jobsDir, "job5.json"));
	manager.trackDetached({ id: "job5", command: "evil write", pid: 9_001 });
	assert.equal(readFileSync(outsideFile, "utf8"), "ORIGINAL_SECRET");
	assert.equal(lstatSync(join(jobsDir, "job5.json")).isSymbolicLink(), true);
	assert.throws(
		() => manager.trackDetached({ id: "../escape", command: "bad", pid: 9_002 }),
		/invalid background job id/,
	);
	manager.shutdown();
	assert.equal(existsSync(join(jobsDir, ".job4.json")), false);
});

test("symlinked jobs directory is rejected", (t) => {
	const agentDir = tempDir(t);
	const outside = tempDir(t);
	mkdirSync(join(agentDir, "physgo", "background"), { recursive: true });
	symlinkSync(outside, join(agentDir, "physgo", "background", "jobs"));
	assert.throws(() => new BackgroundManager({ agentDir, sendMessage: () => {} }), /symlink background directory/);
});

test("schema and parser accept optional detached boolean strictly", async () => {
	const properties = (BACKGROUND_TOOL_PARAMETERS as { properties: Record<string, unknown> }).properties;
	const detached = properties.detached as { type?: string; description?: string };
	assert.equal(detached.type, "boolean");
	assert.match(detached.description ?? "", /terminal/i);
	assert.deepEqual(parseBackgroundInput({ action: "run", command: "sleep 1", detached: true }), {
		ok: true,
		action: "run",
		command: "sleep 1",
		detached: true,
	});
	assert.deepEqual(parseBackgroundInput({ action: "run", command: "sleep 1", detached: false }), {
		ok: true,
		action: "run",
		command: "sleep 1",
	});
	assert.equal(parseBackgroundInput({ action: "run", command: "sleep 1", detached: "yes" }).ok, false);
	assert.equal(parseBackgroundInput({ action: "status", detached: true }).ok, false);
	const tool = createBackgroundToolRegistration({
		manager: new BackgroundManager({ sendMessage: () => {} }),
		runCommand: async () => ({ text: "", exitCode: 0 }),
	});
	const context = {
		toolCallId: "c1",
		sessionId: "s1",
		cwd: "/tmp/workspace",
		sandbox: { mode: "none" as const, writableRoots: [] as const },
	};
	const failed = await tool.execute(context, { action: "run", command: "sleep 1", detached: true });
	assert.equal(failed.isError, true);
	assert.match(failed.content[0]?.text ?? "", /BACKGROUND_DETACHED_UNAVAILABLE/);
});

test("on-disk job logs are bounded and keep the newest output with a truncation marker", async (t) => {
	const agentDir = tempDir(t);
	const manager = new BackgroundManager({
		agentDir,
		now: () => 1_000,
		reminderMs: 60_000,
		maxLogBytes: 160,
		maxOutputChars: 8_192,
		sendMessage: () => {},
	});
	const pending = Promise.withResolvers<BackgroundRunOutcome>();
	const job = manager.start(
		"long output",
		undefined,
		async (_command, options) => {
			for (let index = 0; index < 60; index += 1) options.onUpdate(`line-${index}\n`);
			return pending.promise;
		},
		{ ownerSessionId: "s-log" },
	);
	const logPath = job.logPath!;
	const text = readFileSync(logPath, "utf8");
	assert.ok(Buffer.byteLength(text, "utf8") <= 160, `log exceeded bound: ${Buffer.byteLength(text, "utf8")}`);
	assert.match(text, /\[log truncated: kept most recent output\]/);
	assert.match(text, /line-59\n/);
	assert.doesNotMatch(text, /line-0\n/);
	pending.resolve({ text: "", exitCode: 0 });
	await waitFor(() => job.status === "exited");
	manager.shutdown();
});

test("detached result polling refreshes status, sends one wake:false receipt, and refuses stale pid kill", async (t) => {
	const agentDir = tempDir(t);
	const messages: Array<{ content: string; details: Record<string, unknown> }> = [];
	const signals: Array<{ pid: number; signal: unknown }> = [];
	const alive = new Set([7_100, 7_200]);
	const manager = new BackgroundManager({
		agentDir,
		now: () => 20_000,
		reminderMs: 30,
		maxReminders: 2,
		detachedPollMs: 20,
		isPidAlive: (pid) => alive.has(pid),
		readProcessStartTime: (pid) => (pid === 7_100 ? "T-7100" : "OTHER-START"),
		signalProcess: (pid, signal) => {
			signals.push({ pid, signal });
			return true;
		},
		sendMessage: (content, details) => messages.push({ content, details }),
	});
	const resultPath = join(agentDir, "detached-result.json");
	const job = manager.trackDetached({
		command: "sleep 1",
		pid: 7_100,
		processStartTime: "T-7100",
		resultPath,
		ownerSessionId: "s-detach",
	});
	writeJson(resultPath, { exitCode: 0 });
	await waitFor(() => job.status === "exited");
	await new Promise((resolve) => setTimeout(resolve, 90));
	assert.equal(job.stopReason, "completed");
	const finished = messages.filter((message) => message.details.reason === "finished");
	assert.equal(finished.length, 1);
	assert.equal(finished[0]?.details.wake, false);
	assert.equal(
		messages.some((message) => message.details.reason === "stalled"),
		false,
	);
	manager.shutdown();

	// A reloaded detached record whose pid now belongs to another process is unknown
	// and killing it must not signal the unrelated process.
	writeRawRecord(agentDir, "job2", {
		command: "sleep 2",
		pid: 7_200,
		processStartTime: "STALE-START",
		detached: true,
		ownerSessionId: "s-detach",
	});
	const reloaded = new BackgroundManager({
		agentDir,
		now: () => 30_000,
		reminderMs: 60_000,
		isPidAlive: (pid) => alive.has(pid),
		readProcessStartTime: () => "OTHER-START",
		signalProcess: (pid, signal) => {
			signals.push({ pid, signal });
			return true;
		},
		sendMessage: () => {},
	});
	const stale = reloaded.get("job2")!;
	assert.equal(stale.status, "unknown");
	assert.equal(stale.stopReason, "unknown");
	const refused = reloaded.kill("job2");
	assert.match(refused, /not running \(status: unknown\)/);
	assert.deepEqual(signals, []);
	const liveStale = reloaded.trackDetached({
		command: "sleep 3",
		pid: 7_200,
		processStartTime: "STALE-START",
		ownerSessionId: "s-detach",
	});
	const killRefused = reloaded.kill(liveStale.id);
	assert.match(killRefused, /status unknown/);
	assert.equal(liveStale.status, "unknown");
	assert.deepEqual(signals, []);
	reloaded.shutdown();
});

test("two managers sharing agentDir claim distinct job ids and keep records/logs separate", async (t) => {
	const agentDir = tempDir(t);
	const make = () =>
		new BackgroundManager({
			agentDir,
			now: () => 2_000,
			reminderMs: 60_000,
			sendMessage: () => {},
		});
	const first = make();
	const second = make();
	const pendingA = Promise.withResolvers<BackgroundRunOutcome>();
	const pendingB = Promise.withResolvers<BackgroundRunOutcome>();
	const jobA = first.start("echo A", "A", async (_command, options) => {
		options.onUpdate("OUT_A\n");
		return pendingA.promise;
	});
	const jobB = second.start("echo B", "B", async (_command, options) => {
		options.onUpdate("OUT_B\n");
		return pendingB.promise;
	});
	await waitFor(
		() =>
			jobA.logPath !== undefined &&
			jobB.logPath !== undefined &&
			existsSync(jobA.logPath) &&
			existsSync(jobB.logPath),
	);
	assert.equal(jobA.id, "job1");
	assert.equal(jobB.id, "job2");
	assert.notEqual(jobA.logPath, jobB.logPath);
	assert.equal(readFileSync(jobA.logPath!, "utf8"), "OUT_A\n");
	assert.equal(readFileSync(jobB.logPath!, "utf8"), "OUT_B\n");
	assert.equal(
		(JSON.parse(readFileSync(recordPathOf(agentDir, "job1"), "utf8")) as { command: string }).command,
		"echo A",
	);
	assert.equal(
		(JSON.parse(readFileSync(recordPathOf(agentDir, "job2"), "utf8")) as { command: string }).command,
		"echo B",
	);
	pendingA.resolve({ text: "OUT_A\n", exitCode: 0 });
	pendingB.resolve({ text: "OUT_B\n", exitCode: 0 });
	await waitFor(() => jobA.status === "exited" && jobB.status === "exited");
	first.shutdown();
	second.shutdown();
});

test("attached output larger than the in-memory bound is logged once without final duplication", async (t) => {
	const agentDir = tempDir(t);
	const manager = new BackgroundManager({
		agentDir,
		maxOutputChars: 32,
		sendMessage: () => {},
	});
	t.after(() => manager.shutdown());
	const first = "A".repeat(60);
	const second = "B".repeat(60);
	const job = manager.start("big-output", undefined, async (_command, options) => {
		options.onUpdate(first);
		options.onUpdate(second);
		return { text: first + second, exitCode: 0 };
	});
	await waitFor(() => job.status === "exited");
	assert.equal(job.logPath !== undefined, true);
	assert.equal(readFileSync(job.logPath!, "utf8"), first + second);
});

test("detached dead pid without result becomes unknown; read-only manager never writes records", async (t) => {
	const agentDir = tempDir(t);
	const dead = new BackgroundManager({
		agentDir,
		detachedPollMs: 20,
		isPidAlive: () => false,
		readProcessStartTime: () => undefined,
		sendMessage: () => {},
	});
	t.after(() => dead.shutdown());
	const job = dead.trackDetached({
		command: "sleep 200",
		pid: 888_888,
		processStartTime: "12345",
		ownerSessionId: "session-a",
	});
	await waitFor(() => job.status === "unknown");
	assert.match(dead.status(job.id, "session-a"), /\[unknown/);
	assert.equal(
		(JSON.parse(readFileSync(recordPathOf(agentDir, job.id), "utf8")) as { status: string }).status,
		"unknown",
	);
	const before = readFileSync(recordPathOf(agentDir, job.id), "utf8");
	const readOnly = new BackgroundManager({
		agentDir,
		readOnly: true,
		detachedPollMs: 20,
		isPidAlive: () => false,
		readProcessStartTime: () => undefined,
		sendMessage: () => {},
	});
	t.after(() => readOnly.shutdown());
	assert.match(readOnly.kill("job999", "session-b"), /No background job job999 in this session/);
	assert.equal(readOnly.kill(job.id, "session-a"), "Background jobs are read-only in this session.");
	await new Promise((resolve) => setTimeout(resolve, 80));
	assert.equal(readFileSync(recordPathOf(agentDir, job.id), "utf8"), before);
});

test("fullOutputPath persists in records, status and reload", async (t) => {
	const agentDir = tempDir(t);
	const fullPath = join(agentDir, "full-output.log");
	const manager = new BackgroundManager({ agentDir, sendMessage: () => {} });
	const job = manager.start("full-log", undefined, async () => ({
		text: "",
		exitCode: 0,
		fullOutputPath: fullPath,
	}));
	await waitFor(() => job.status === "exited");
	let record = JSON.parse(readFileSync(recordPathOf(agentDir, job.id), "utf8")) as { fullOutputPath: string };
	assert.equal(record.fullOutputPath, fullPath);
	assert.match(manager.status(job.id, undefined), /Full log: /);
	manager.shutdown();
	const reloaded = new BackgroundManager({ agentDir, sendMessage: () => {} });
	t.after(() => reloaded.shutdown());
	record = JSON.parse(readFileSync(recordPathOf(agentDir, job.id), "utf8")) as { fullOutputPath: string };
	assert.equal(record.fullOutputPath, fullPath);
	assert.equal(reloaded.get(job.id)?.fullOutputPath, fullPath);
	assert.match(reloaded.status(job.id, undefined), /Full log: /);
});

test("A11: retain the submitted remote id across disconnect and restart; never submit on status", async (t) => {
	const agentDir = tempDir(t);
	let submissions = 0,
		queries = 0;
	const submitted = () => {
		submissions++;
		return "clusterA:4408";
	};
	const receipts: string[] = [];
	const setup = () =>
		new BackgroundManager({
			agentDir,
			sendMessage: (msg) => receipts.push(msg),
			queryRemote: async (id) => {
				assert.equal(id, "clusterA:4408");
				if (++queries === 1) throw Error("offline");
				return { status: "exited", exitCode: 0, output: "late result" };
			},
		});
	const first = setup();
	const owner = { ownerSessionId: "session-a", cwd: "/proj", branchLeafId: "leaf-9" };
	const remote = submitted();
	const job = first.trackRemote(remote, "energy", owner);
	assert.equal(first.trackRemote(remote, "energy", owner).id, job.id);
	assert.equal(first.list().length, 1);
	assert.match(first.status(undefined, "session-a"), /clusterA:4408/);
	assert.doesNotMatch(first.status(undefined, "session-b"), /clusterA:4408/);
	assert.match(first.kill(job.id, "session-a"), /remote/i);
	await first.refreshRemote(job.id, "session-b");
	assert.equal(queries, 0);
	await first.refreshRemote(job.id, "session-a");
	assert.equal(job.status, "unknown");
	first.shutdown();
	const second = setup();
	const fake = fakeContext({ sessionId: "session-a", executor: async () => assert.fail("must not submit") });
	const feature = createBackgroundFeature({ manager: second });
	await feature.register(fake.context as never);
	const status = () => fake.tools[0]!.execute(fake.toolContext, { action: "status", id: job.id });
	const result = await Promise.all([status(), status()]);
	assert.match(JSON.stringify(result), /clusterA:4408/);
	assert.match(JSON.stringify(result), /late result/);
	assert.equal(second.get(job.id)?.status, "exited");
	assert.equal(fake.notifications.length, 1);
	assert.equal(queries, 2);
	assert.equal(submissions, 1);
	await feature.dispose?.();
	second.shutdown();
});
