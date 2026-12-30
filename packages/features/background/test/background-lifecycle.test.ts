import assert from "node:assert/strict";
import test from "node:test";
import { BackgroundManager, type BackgroundRunOutcome, createBackgroundFeature } from "../src/index.ts";

test("Reminders already queued in the host expire on new output, supersession, finish or shutdown", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const notices: { reason: unknown; signal?: AbortSignal }[] = [];
	const manager = new BackgroundManager({
		sendMessage: (_, details, signal) => notices.push({ reason: details.reason, signal }),
		reminderMs: 50,
	});
	t.after(() => manager.shutdown());
	const done = Promise.withResolvers<BackgroundRunOutcome>();
	let update!: (s: string) => void;
	manager.start("slow", undefined, (_, opts) => {
		update = opts.onUpdate;
		return done.promise;
	});
	t.mock.timers.tick(50);
	assert.equal(notices[0]?.signal?.aborted, false);
	update("progress");
	assert.equal(notices[0]?.signal?.aborted, true);
	t.mock.timers.tick(50);
	assert.equal(notices[1]?.signal?.aborted, false);
	t.mock.timers.tick(50);
	assert.equal(notices[1]?.signal?.aborted, true);
	assert.equal(notices[2]?.signal?.aborted, false);
	done.resolve({ text: "ok" });
	await done.promise;
	assert.equal(notices[2]?.signal?.aborted, true);
	assert.deepEqual(
		notices.map((n) => n.reason),
		["stalled", "stalled", "stalled", "finished"],
	);
	manager.start("closing", undefined, () => new Promise(() => {}));
	t.mock.timers.tick(50);
	manager.shutdown();
	assert.equal(notices[4]?.signal?.aborted, true);
	t.mock.timers.tick(300);
	assert.equal(notices.length, 5);
});

test("Kill seals time and output before a late runner failure and suppresses completion", async (t) => {
	let now = 20;
	const notices: unknown[] = [];
	const manager = new BackgroundManager({ sendMessage: (s) => notices.push(s), now: () => now });
	t.after(() => manager.shutdown());
	const done = Promise.withResolvers<BackgroundRunOutcome>();
	const job = manager.start("slow", undefined, (_, opts) => {
		opts.onUpdate("before");
		return done.promise;
	});
	manager.kill(job.id);
	now = 30;
	done.reject(new Error("late failure"));
	await done.promise.catch(() => {});
	assert.equal(job.endedAt, 20);
	assert.equal(job.output, "before");
	assert.equal(job.status, "killed");
	assert.equal(job.stopReason, "user-stop");
	assert.deepEqual(notices, []);
});

test("Reject overflow delays instead of arming a 1 ms timer", () => {
	for (const value of [0, NaN, Infinity, 2 ** 31]) {
		assert.throws(() => createBackgroundFeature({ jobTimeoutMs: value }), /jobTimeoutMs/);
		assert.throws(() => createBackgroundFeature({ reminderMs: value }), /reminderMs/);
	}
});
