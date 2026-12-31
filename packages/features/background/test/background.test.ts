import assert from "node:assert/strict";
import test from "node:test";
import {
	BACKGROUND_TOOL_NAME,
	BACKGROUND_TOOL_PARAMETERS,
	BackgroundManager,
	type BackgroundRunOutcome,
	createBackgroundToolRegistration,
	parseBackgroundInput,
} from "../src/index.ts";

async function waitFor(predicate: () => boolean, timeoutMs = 800): Promise<void> {
	const started = Date.now();
	while (!predicate()) {
		if (Date.now() - started > timeoutMs) throw new Error("waitFor timed out");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

test("background manager tracks lifecycle, output, notifications, kill and shutdown", async () => {
	const messages: Array<{ content: string; details: Record<string, unknown> }> = [];
	const manager = new BackgroundManager({
		sendMessage: (content, details) => messages.push({ content, details }),
		reminderMs: 10_000,
		now: () => 1_000_000,
	});
	let finish: ((outcome: BackgroundRunOutcome) => void) | undefined;
	const job = manager.start("echo hi", "test job", (_command, options) => {
		options.onUpdate("first line\n");
		return new Promise((resolve) => {
			finish = resolve;
		});
	});
	assert.equal(job.id, "job1");
	assert.match(manager.status(), /job1 \(test job\) \[running/);
	// Runner starts synchronously, so the first output and abort listener exist immediately.
	assert.equal(finish !== undefined, true);
	assert.match(manager.status("job1"), /first line/);
	assert.equal(manager.runningJobs().length, 1);
	finish?.({ text: "done line\n", exitCode: 0, isError: false });
	await waitFor(() => messages.length === 1);
	assert.match(manager.status("job1"), /\[exited exit 0/);
	assert.match(manager.status("job1"), /done line/);
	assert.match(manager.status("job1"), /stopReason: completed/);
	assert.equal(job.stopReason, "completed");
	assert.equal(messages.length, 1);
	assert.match(messages[0]?.content ?? "", /Background job job1 \(test job\) exited exit 0/);
	assert.equal(messages[0]?.details.reason, "finished");
	assert.equal(messages[0]?.details.wake, false);
	assert.equal(messages[0]?.details.stopReason, "completed");
	assert.equal(messages[0]?.details.ownerSessionId, null);

	let aborted = false;
	let runnerStarted = false;
	const killedJob = manager.start("sleep 100", undefined, (_command, options) => {
		runnerStarted = true;
		options.signal.addEventListener("abort", () => {
			aborted = true;
		});
		return new Promise(() => {});
	});
	assert.equal(runnerStarted, true);
	assert.match(manager.kill(killedJob.id), /Stopped job2/);
	assert.equal(aborted, true);
	assert.match(manager.status("job2"), /\[killed/);
	assert.equal(killedJob.stopReason, "user-stop");
	assert.equal(messages.length, 1, "explicit kill must not send a completion wake");

	let shutdownAborted = false;
	let shutdownStarted = false;
	const pending = manager.start("pending", undefined, (_command, options) => {
		shutdownStarted = true;
		options.signal.addEventListener("abort", () => {
			shutdownAborted = true;
		});
		return new Promise(() => {});
	});
	assert.equal(shutdownStarted, true);
	manager.shutdown();
	assert.equal(shutdownAborted, true);
	assert.match(manager.status(pending.id), /\[killed/);
	assert.equal(pending.stopReason, "aborted");
	assert.throws(() => manager.start("after close", undefined, async () => ({ text: "", exitCode: 0 })), /closed/);
});

test("background manager sends bounded stall reminders and stops", async () => {
	const messages: Array<{ content: string; details: Record<string, unknown> }> = [];
	const manager = new BackgroundManager({
		sendMessage: (content, details) => messages.push({ content, details }),
		reminderMs: 15,
		maxReminders: 2,
	});
	const job = manager.start("quiet", undefined, () => new Promise(() => {}));
	await waitFor(() => messages.length >= 2);
	await new Promise((resolve) => setTimeout(resolve, 40));
	assert.equal(messages.length, 2);
	assert.ok(messages.every((message) => message.details.reason === "stalled" && message.details.jobId === job.id));
	assert.ok(messages.every((message) => message.content.includes("background action=status")));
	manager.shutdown();
});

test("background tool schema/validation stays strict and tool registration delegates runs", async () => {
	assert.deepEqual(parseBackgroundInput({ action: "run", command: "  echo hi  ", name: " demo " }), {
		ok: true,
		action: "run",
		command: "echo hi",
		name: "demo",
	});
	assert.deepEqual(parseBackgroundInput({ action: "status" }), { ok: true, action: "status" });
	assert.deepEqual(parseBackgroundInput({ action: "status", id: " job1 " }), {
		ok: true,
		action: "status",
		id: "job1",
	});
	assert.deepEqual(parseBackgroundInput({ action: "kill", id: "job1" }), { ok: true, action: "kill", id: "job1" });
	assert.equal(parseBackgroundInput({ action: "kill" }).ok, false);
	assert.equal(parseBackgroundInput({ action: "run" }).ok, false);
	assert.equal(parseBackgroundInput({ action: "nope" }).ok, false);
	assert.equal(parseBackgroundInput(null).ok, false);
	assert.equal(parseBackgroundInput({ action: "status", extra: 1 }).ok, false);
	assert.deepEqual(parseBackgroundInput({ action: "run", command: "echo hi", detached: true }), {
		ok: true,
		action: "run",
		command: "echo hi",
		detached: true,
	});
	assert.equal(parseBackgroundInput({ action: "run", command: "echo hi", detached: "yes" }).ok, false);
	assert.equal(parseBackgroundInput({ action: "status", detached: true }).ok, false);
	const detachedParam = (BACKGROUND_TOOL_PARAMETERS as { properties: Record<string, unknown> }).properties
		.detached as { type?: string };
	assert.equal(detachedParam.type, "boolean");
	for (const action of ["run", "status", "kill"] as const) {
		for (const key of ["command", "id", "name"] as const) {
			const input: Record<string, unknown> = { action };
			if (action === "run") input.command = "echo hi";
			if (action === "kill") input.id = "job1";
			input[key] = 123;
			assert.equal(parseBackgroundInput(input).ok, false, `${action}.${key}`);
		}
	}
	assert.match(
		(parseBackgroundInput({ action: "kill", id: 123 }) as { error?: string }).error ?? "",
		/id must be a string/,
	);
	assert.equal(BACKGROUND_TOOL_PARAMETERS.additionalProperties, false);

	const messages: Array<{ content: string; details: Record<string, unknown> }> = [];
	const manager = new BackgroundManager({
		sendMessage: (content, details) => messages.push({ content, details }),
		reminderMs: 10_000,
	});
	const calls: Array<{ command: string; onUpdateCalled: boolean }> = [];
	let finish: ((outcome: BackgroundRunOutcome) => void) | undefined;
	const tool = createBackgroundToolRegistration({
		manager,
		runCommand: async (command, options) => {
			const record = { command, onUpdateCalled: false };
			calls.push(record);
			options.onUpdate("partial output\n");
			record.onUpdateCalled = true;
			return new Promise((resolve) => {
				finish = resolve;
			});
		},
	});
	assert.equal(tool.name, BACKGROUND_TOOL_NAME);
	const context = {
		toolCallId: "c1",
		sessionId: "s1",
		cwd: "/tmp/workspace",
		sandbox: { mode: "workspace-write" as const, workspace: "/tmp/workspace", writableRoots: ["/tmp/workspace"] },
	};
	const started = await tool.execute(context, { action: "run", command: "echo hi", name: "demo" });
	assert.equal(started.isError, undefined);
	assert.match(started.content[0]?.text ?? "", /Started background job job1 \(demo\)/);
	const startedDetails = started.details as Record<string, unknown>;
	assert.equal(startedDetails.ownerSessionId, "s1");
	assert.equal(startedDetails.cwd, "/tmp/workspace");
	assert.equal(startedDetails.detached, false);
	assert.equal(calls.length, 1);
	assert.match(manager.status("job1"), /partial output/);
	assert.equal(calls.length, 1);
	assert.equal(calls[0]?.command, "echo hi");
	const status = await tool.execute(context, { action: "status", id: "job1" });
	assert.match(status.content[0]?.text ?? "", /partial output/);
	await waitFor(() => finish !== undefined);
	finish?.({ text: "finished\n", exitCode: 0 });
	await waitFor(() => messages.length === 1);
	assert.equal(messages.length, 1);
	assert.match(messages[0]?.content ?? "", /Background job job1 \(demo\) exited exit 0/);
	assert.equal(messages[0]?.details.wake, false);
	assert.equal(messages[0]?.details.ownerSessionId, "s1");
	assert.equal(messages[0]?.details.stopReason, "completed");
	const bad = await tool.execute(context, { action: "run" });
	assert.equal(bad.isError, true);
	const kill = await tool.execute(context, { action: "kill", id: "job1" });
	assert.match(kill.content[0]?.text ?? "", /not running/);
});

test("background manager reports runner failures and truncates output", async () => {
	const messages: Array<{ content: string; details: Record<string, unknown> }> = [];
	const manager = new BackgroundManager({
		sendMessage: (content, details) => messages.push({ content, details }),
		reminderMs: 60_000,
		maxOutputChars: 10,
	});
	const failed = manager.start("throws", undefined, () => Promise.reject(new Error("boom")));
	await waitFor(() => messages.length === 1);
	assert.match(manager.status(failed.id), /\[failed/);
	assert.equal(failed.stopReason, "error");
	assert.match(messages[0]?.content ?? "", /failed/);
	assert.equal(messages[0]?.details.status, "failed");
	assert.equal(messages[0]?.details.wake, false);
	assert.equal(messages[0]?.details.stopReason, "error");

	const flagged = manager.start("flag", undefined, async () => ({
		text: "1234567890abcdefghij",
		exitCode: 2,
		isError: true,
	}));
	await waitFor(() => messages.length === 2);
	assert.match(manager.status(flagged.id), /\[failed exit 2/);
	assert.equal(flagged.stopReason, "exit-nonzero");
	assert.equal(manager.get(flagged.id)?.output, "abcdefghij");
	assert.match(manager.status(flagged.id), /^abcdefghij$/m);
	assert.equal(manager.status(flagged.id).includes("1234567890"), false);

	const syncFail = manager.start("sync", undefined, () => {
		throw new Error("sync fail");
	});
	assert.match(manager.status(syncFail.id), /\[running/);
	await waitFor(() => messages.length === 3);
	assert.match(manager.status(syncFail.id), /\[failed/);
	assert.equal(syncFail.stopReason, "error");
	assert.match(messages[2]?.content ?? "", /sync fail/);
	manager.shutdown();
});

test("background tool reports consistent status for synchronous runner errors and empty states", async () => {
	const messages: Array<{ content: string; details: Record<string, unknown> }> = [];
	const manager = new BackgroundManager({
		sendMessage: (content, details) => messages.push({ content, details }),
		reminderMs: 60_000,
	});
	const tool = createBackgroundToolRegistration({
		manager,
		runCommand: () => {
			throw new Error("sync boom");
		},
	});
	const context = {
		toolCallId: "c1",
		sessionId: "s1",
		cwd: "/tmp/workspace",
		sandbox: { mode: "workspace-write" as const, workspace: "/tmp/workspace", writableRoots: ["/tmp/workspace"] },
	};
	const started = await tool.execute(context, { action: "run", command: "false" });
	assert.equal(started.isError, undefined);
	assert.match(started.content[0]?.text ?? "", /Started background job job1/);
	await waitFor(() => messages.length === 1);
	assert.match(messages[0]?.content ?? "", /sync boom|failed/);
	assert.equal(messages[0]?.details.wake, false);
	assert.equal(messages[0]?.details.stopReason, "error");
	const status = await tool.execute(context, { action: "status" });
	assert.match(status.content[0]?.text ?? "", /job1 .*failed/);
	const unknown = await tool.execute(context, { action: "status", id: "job99" });
	assert.match(unknown.content[0]?.text ?? "", /No background job job99/);
	const extra = await tool.execute(context, { action: "status", bogus: 1 });
	assert.equal(extra.isError, true);
	assert.match(extra.content[0]?.text ?? "", /unknown field/);
	const empty = createBackgroundToolRegistration({
		manager: new BackgroundManager({ sendMessage: () => {} }),
		runCommand: async () => ({ text: "", exitCode: 0 }),
	});
	const emptyStatus = await empty.execute(context, { action: "status" });
	assert.match(emptyStatus.content[0]?.text ?? "", /No background jobs\./);
	manager.shutdown();
});

test("wait handles early, simultaneous, failed, interrupted and remote observations by owner", async () => {
	let n = 0;
	const manager = new BackgroundManager({
		sendMessage: () => {},
		queryRemote: async () => {
			if (!n++) throw Error("offline");
			return { status: "exited", exitCode: 0, output: "verified" };
		},
	});
	const owner = { ownerSessionId: "s", cwd: "/workspace" };
	try {
		const first = Promise.withResolvers<BackgroundRunOutcome>(),
			second = Promise.withResolvers<BackgroundRunOutcome>();
		const a = manager.start("a", undefined, () => first.promise, owner),
			b = manager.start("b", undefined, () => second.promise, owner);
		const abort = new AbortController();
		const pending = manager.wait([a, b], "all", "s", abort.signal);
		abort.abort();
		assert.equal(await pending, "interrupted");
		assert.equal(a.status, "running");
		assert.equal(b.status, "running");
		const any = manager.wait([a, b], "any", "s");
		const all = manager.wait([a, b], "all", "s");
		first.resolve({ exitCode: 0, text: "ok" });
		assert.equal(await any, "ready");
		assert.equal(await manager.wait([a], "all", "s"), "ready");
		assert.equal(await manager.wait([a], "all", "other"), "interrupted");
		second.resolve({ exitCode: 7, text: "bad" });
		assert.equal(await all, "blocked");
		const remote = manager.trackRemote("remote1", "solve", owner);
		assert.equal(await manager.wait([remote], "all", "s"), "blocked");
		assert.equal(remote.status, "unknown");
		assert.equal(await manager.wait([remote], "all", "s"), "ready");
		assert.equal(remote.output, "verified");
		assert.equal(n, 2);
		const c = manager.start("c", undefined, async () => ({ exitCode: 0, text: "c" }), owner);
		const d = manager.start("d", undefined, async () => ({ exitCode: 0, text: "d" }), owner);
		assert.equal(await manager.wait([c, d], "all", "s"), "ready");
	} finally {
		manager.shutdown();
	}
});
