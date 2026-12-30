import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createCheckpointScheduler } from "../src/checkpoint-scheduler.ts";

function fixture(
	t: TestContext,
	options: {
		prepare?: (triggerCode: string | null) => Promise<void> | void;
		reserveTokens?: number | (() => number | undefined);
	} = {},
) {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
	const agentDir = mkdtempSync(join(tmpdir(), "checkpoint-scheduler-"));
	const config = join(agentDir, "compaction.json");
	const mode = (mode: string) => writeFileSync(config, JSON.stringify({ schemaVersion: 1, mode }));
	mode("auto");
	const branch = [{ id: "1", type: "message" }];
	const attempts: (string | null)[] = [];
	const state = {
		sid: "session",
		enabled: true,
		usage: 650 as number | null,
		text: 0,
		reads: 0,
		projections: 0,
		commit: async () => {
			branch.push({ id: String(branch.length + 1), type: "compaction" });
		},
	};
	const kernel = {
		isIdle: true,
		isStreaming: false,
		isRetrying: false,
		isCompacting: false,
		pendingMessageCount: 0,
		model: { contextWindow: 17_384 },
		getContextUsage: () => ({ tokens: state.usage, contextWindow: kernel.model.contextWindow }),
		sessionManager: {
			getSessionId: () => state.sid,
			getLeafId: () => branch.at(-1)?.id ?? null,
			getBranch() {
				state.reads++;
				return branch.slice();
			},
			buildSessionProjection() {
				state.projections++;
				return { messages: [{ role: "user", content: "x".repeat(4 * state.text) }] };
			},
		},
	};
	const { onEvent, reset } = createCheckpointScheduler({
		agentDir,
		kernel,
		canAuto: () => state.enabled,
		...(options.prepare ? { prepare: options.prepare } : {}),
		...(options.reserveTokens === undefined ? {} : { reserveTokens: options.reserveTokens }),
		compact(code) {
			attempts.push(code);
			return state.commit();
		},
	});
	t.after(() => {
		reset();
		rmSync(agentDir, { recursive: true, force: true });
	});
	const tick = (ms = 25) => t.mock.timers.tick(ms);
	const schedule = (aborted = false) => onEvent({ type: "agent_settled", aborted });
	const settle = async () => {
		schedule();
		tick();
		for (let i = 0; i < 4; i++) await Promise.resolve();
	};
	const append = () => branch.push({ id: String(branch.length + 1), type: "message" });
	return { state, kernel, attempts, onEvent, reset, tick, schedule, settle, append, mode, config, branch };
}

test("Only a final idle settle schedules one attempt at P, and only new history rearms it", async (t) => {
	const f = fixture(t);
	f.state.usage = 799;
	await f.settle();
	assert.deepEqual(f.attempts, []);
	f.state.usage = 800;
	f.schedule();
	f.tick(24);
	f.schedule();
	f.tick(24);
	assert.deepEqual(f.attempts, []);
	f.tick(1);
	await Promise.resolve();
	assert.deepEqual(f.attempts, ["total-pressure"]);
	await f.settle();
	f.branch[1] = { id: "other", type: "message" };
	await f.settle();
	assert.equal(f.state.projections, 2);
	f.append();
	await f.settle();
	assert.deepEqual(f.attempts, ["total-pressure", "total-pressure"]);
});

test("Body threshold B is a reminder only: body warning alone never triggers automatic compaction", async (t) => {
	const f = fixture(t);
	f.state.usage = 1;
	f.state.text = 499;
	await f.settle();
	f.state.text = 500;
	await f.settle();
	f.append();
	f.kernel.model.contextWindow = 1_000_000;
	f.state.text = 250_000;
	await f.settle();
	f.append();
	f.kernel.model.contextWindow = 16_384;
	await f.settle();
	assert.deepEqual(f.attempts, []);
});

test("Unknown usage falls back to fresh projection, and tool share alone never triggers", async (t) => {
	const f = fixture(t);
	f.state.usage = null;
	f.kernel.sessionManager.buildSessionProjection = () => ({
		messages: [{ role: "toolResult", content: "x".repeat(f.state.text * 4) }],
	});
	f.state.text = 799;
	await f.settle();
	assert.deepEqual(f.attempts, []);
	f.state.text = 800;
	await f.settle();
	assert.deepEqual(f.attempts, ["tool-heavy-small-cut-first"]);
});

test("Ineligible modes, unsafe config, disabled hosts, stale, pending, aborted or busy turns skip history", async (t) => {
	const f = fixture(t);
	for (const mode of ["off", "manual", "invalid"]) {
		f.mode(mode);
		await f.settle();
	}
	f.mode("auto");
	f.state.enabled = false;
	await f.settle();
	f.state.enabled = true;
	f.schedule(true);
	f.tick();
	f.schedule();
	f.state.sid = "other";
	f.tick();
	f.schedule();
	f.reset();
	f.tick();
	for (const busy of ["isRetrying", "isStreaming", "isCompacting"] as const) {
		f.schedule();
		f.kernel[busy] = true;
		f.tick();
		f.kernel[busy] = false;
	}
	f.kernel.isIdle = false;
	await f.settle();
	f.kernel.isIdle = true;
	f.kernel.pendingMessageCount = 1;
	await f.settle();
	f.kernel.pendingMessageCount = 0;
	assert.equal(f.state.reads, 0);
	rmSync(f.config);
	await f.settle();
	assert.equal(f.state.reads, 1);
	assert.equal(f.state.projections, 1);
	assert.deepEqual(f.attempts, []);
	writeFileSync(`${f.config}.target`, '{"schemaVersion":1,"mode":"auto"}');
	symlinkSync(`${f.config}.target`, f.config);
	await f.settle();
	assert.equal(f.state.reads, 1);
	assert.equal(f.state.projections, 1);
	assert.deepEqual(f.attempts, []);
});

test("A Pi compaction before or after settle supersedes the timer; next run can schedule again", async (t) => {
	const f = fixture(t);
	f.state.usage = 800;
	f.onEvent({ type: "agent_start" });
	f.onEvent({ type: "compaction_start", reason: "threshold" });
	await f.settle();
	f.onEvent({ type: "agent_start" });
	f.schedule();
	f.onEvent({ type: "compaction_start", reason: "manual" });
	f.tick();
	assert.equal(f.state.reads, 0);
	f.onEvent({ type: "agent_start" });
	await f.settle();
	assert.deepEqual(f.attempts, ["total-pressure"]);
});

test("Pending requests serialize, stale completions do not block a new session", async (t) => {
	const f = fixture(t);
	f.state.usage = 800;
	const pending = Promise.withResolvers<void>();
	f.state.commit = () => pending.promise;
	await f.settle();
	f.append();
	await f.settle();
	assert.equal(f.state.projections, 1);
	f.reset();
	pending.reject(new Error("discard"));
	await Promise.resolve();
	f.state.commit = async () => {};
	await f.settle();
	assert.deepEqual(f.attempts, ["total-pressure", "total-pressure"]);
});

test("Failure backoff is bounded, requires new history and does not retry autonomously", async (t) => {
	const f = fixture(t);
	f.state.usage = 800;
	f.state.commit = async () => {
		throw Error("blocked");
	};
	await f.settle();
	for (const [index, delay] of [5000, 10000, 20000, 40000, 80000, 120000, 120000].entries()) {
		f.append();
		f.tick(delay - 26);
		await f.settle();
		assert.equal(f.attempts.length, index + 1);
		f.tick(1);
		await f.settle();
		assert.equal(f.attempts.length, index + 2);
	}
	f.tick(500_000);
	await f.settle();
	assert.equal(f.attempts.length, 8);
});

test("A missing usage API still permits fresh projection pressure when the window is known", async (t) => {
	const f = fixture(t);
	f.state.text = 800;
	f.kernel.getContextUsage = () => {
		throw Error("unavailable");
	};
	await f.settle();
	assert.deepEqual(f.attempts, ["body-warning"]);
});

test("65% U prepares a background note candidate without compacting below P", async (t) => {
	const events: string[] = [];
	const f = fixture(t, {
		prepare(code) {
			events.push(`prepare:${code}`);
		},
	});
	f.state.usage = 650;
	await f.settle();
	assert.deepEqual(events, ["prepare:prepare-threshold"]);
	assert.deepEqual(f.attempts, []);
	f.append();
	f.state.usage = 800;
	await f.settle();
	assert.deepEqual(events, ["prepare:prepare-threshold", "prepare:total-pressure"]);
	assert.deepEqual(f.attempts, ["total-pressure"]);
});

test("Background note preparation runs before compact and revalidates eligibility", async (t) => {
	const events: string[] = [];
	const f = fixture(t, {
		prepare(code) {
			events.push(`prepare:${code}`);
		},
	});
	f.state.usage = 800;
	await f.settle();
	assert.deepEqual(events, ["prepare:total-pressure"]);
	assert.deepEqual(f.attempts, ["total-pressure"]);
});

test("A state change during background preparation cancels that compact and rearms on the next settle", async (t) => {
	let first = true;
	const f = fixture(t, {
		prepare() {
			if (first) {
				first = false;
				f.state.enabled = false;
			}
		},
	});
	f.state.usage = 800;
	await f.settle();
	assert.deepEqual(f.attempts, []);
	f.state.enabled = true;
	await f.settle();
	assert.deepEqual(f.attempts, ["total-pressure"]);
});

test("A failing preparation never blocks compaction or the lock path", async (t) => {
	const f = fixture(t, {
		prepare() {
			throw new Error("synthetic note storage error");
		},
	});
	f.state.usage = 800;
	await f.settle();
	assert.deepEqual(f.attempts, ["total-pressure"]);
});

test("scheduler uses the actual Pi reserve and configured pressure fraction", async (t) => {
	const f = fixture(t, { reserveTokens: () => 8_000 });
	writeFileSync(f.config, JSON.stringify({ schemaVersion: 1, mode: "auto", adapter: { pressureFraction: 0.75 } }));
	f.state.usage = 7_037;
	await f.settle();
	assert.deepEqual(f.attempts, []);
	f.state.usage = 7_038; // 0.75 * (17384 - 8000) = 7038
	await f.settle();
	assert.deepEqual(f.attempts, ["total-pressure"]);
});
