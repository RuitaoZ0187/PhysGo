// @ts-nocheck

import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { cleanupFixture, loadTs, makeFixture } from "./helpers.ts";

const treeState = await loadTs("src/tree-state.ts");
const {
	openTreeState,
	resolveSubagentsPath,
	atomicWriteSecure,
	assertUnderSubagentsRoot,
	acquireLock,
	withFileLock,
	determineIdleSuspend,
} = treeState;

function fixture(prefix = "tree-") {
	return makeFixture(prefix);
}

test("aliases are monotonic per role, never reused, and continue after reload", () => {
	const fx = fixture("tree-alias-");
	try {
		const ts = openTreeState({
			agentDir: fx.agent,
			treeId: "tree-a",
			ownerGeneration: 1,
			ownerNonce: "nonce-1",
			ownerPid: 123,
		});
		assert.equal(ts.allocateAlias("worker"), "worker-1");
		assert.equal(ts.allocateAlias("worker"), "worker-2");
		assert.equal(ts.allocateAlias("thinker"), "thinker-1");
		assert.equal(ts.allocateAlias("reviewer"), "reviewer-1");
		assert.equal(ts.allocateAlias("codex"), "codex-1");
		assert.equal(ts.allocateAlias("discuss"), "discuss-1");

		const stateFile = path.join(fx.agent, "physgo", "subagents", "trees", "tree-a", "state.json");
		const state = JSON.parse(readFileSync(stateFile, "utf8"));
		assert.equal(state.schemaVersion, 1);
		assert.equal(state.treeId, "tree-a");
		assert.equal(state.ownerGeneration, 1);
		assert.deepEqual(state.counters, { worker: 2, thinker: 1, reviewer: 1, codex: 1, discuss: 1 });
		assert.equal(statSync(stateFile).mode & 0o777, 0o600);
		assert.equal(statSync(path.dirname(stateFile)).mode & 0o777, 0o700);
		assert.equal(statSync(path.dirname(path.dirname(stateFile))).mode & 0o777, 0o700);
		assert.equal(
			readdirSync(path.dirname(stateFile)).some((n) => n.endsWith(".tmp")),
			false,
		);

		// Insert a higher existing live alias without touching counters, then
		// reload with a new instance: allocation must continue from max(counters, records).
		ts.writeLive("m10", { alias: "worker-10", role: "worker", status: "idle" });
		const reloaded = openTreeState({
			agentDir: fx.agent,
			treeId: "tree-a",
			ownerGeneration: 1,
			ownerNonce: "nonce-2",
		});
		assert.equal(reloaded.allocateAlias("worker"), "worker-11");
		assert.equal(reloaded.allocateAlias("thinker", { existingAliases: ["thinker-7", "worker-99"] }), "thinker-8");
		assert.equal(reloaded.allocateAlias("thinker"), "thinker-9");
		assert.deepEqual(reloaded.getState().counters, { worker: 11, thinker: 9, reviewer: 1, codex: 1, discuss: 1 });

		assert.throws(
			() => reloaded.allocateAlias("eyes"),
			(error) => error.code === "invalid-role",
		);
		assert.throws(
			() => openTreeState({ agentDir: fx.agent, treeId: "../escape", ownerGeneration: 1 }),
			(error) => error.code === "path-escape" || error.code === "invalid-path",
		);
	} finally {
		cleanupFixture(fx);
	}
});

test("concurrency admission counts only four roles, discuss is uncounted, rejection does not queue, release is idempotent", () => {
	const fx = fixture("tree-slots-");
	try {
		let clock = 1_000_000;
		const ts = openTreeState({
			agentDir: fx.agent,
			treeId: "tree-slots",
			ownerGeneration: 1,
			ownerNonce: "slot-nonce",
			now: () => clock,
		});

		const a1 = ts.admitRun({ role: "worker", maxRunning: 2, machineId: "m1", leaseMs: 1000 });
		assert.equal(a1.ok, true);
		assert.equal(a1.running, 1);
		assert.equal(a1.limit, 2);
		assert.equal(a1.slot.ownerNonce, "slot-nonce");
		assert.equal(a1.slot.ownerGeneration, 1);
		assert.equal(a1.slot.role, "worker");
		assert.equal(a1.slot.runGeneration, 1);

		const a2 = ts.admitRun({ role: "thinker", maxRunning: 2, machineId: "m2", leaseMs: 1000 });
		assert.equal(a2.ok, true);
		assert.equal(a2.running, 2);

		const rejected = ts.admitRun({ role: "reviewer", maxRunning: 2, machineId: "m3", leaseMs: 1000 });
		assert.deepEqual(
			{ ok: rejected.ok, running: rejected.running, limit: rejected.limit, code: rejected.code },
			{ ok: false, running: 2, limit: 2, code: "limit" },
		);
		assert.equal(
			ts.listSlots().some((s) => s.machineId === "m3"),
			false,
			"rejection writes no slot and does not queue",
		);

		// discuss is admitted even at/over the counted limit and does not increment running count.
		const discuss = ts.admitRun({ role: "discuss", maxRunning: 2, machineId: "d1", leaseMs: 1000 });
		assert.equal(discuss.ok, true);
		assert.equal(discuss.running, 2);
		assert.equal(ts.countActiveRuns(), 2);
		assert.equal(ts.listSlots().filter((s) => s.role === "discuss").length, 1);

		// Same active machine cannot be admitted twice.
		const busy = ts.admitRun({ role: "worker", maxRunning: 2, machineId: "m1", leaseMs: 1000 });
		assert.equal(busy.ok, false);
		assert.equal(busy.code, "machine-busy");
		assert.equal(busy.running, 2);

		// codex counts against the same limit.
		const codexRejected = ts.admitRun({ role: "codex", maxRunning: 2, machineId: "c1", leaseMs: 1000 });
		assert.equal(codexRejected.ok, false);
		assert.equal(codexRejected.code, "limit");

		// Release is idempotent; freeing a slot allows a new counted role.
		const r1 = ts.releaseRun("m1");
		assert.deepEqual(r1, { ok: true, released: true, machineId: "m1" });
		const r2 = ts.releaseRun("m1");
		assert.deepEqual(r2, { ok: true, released: false, machineId: "m1" });
		const unknownRelease = ts.releaseRun("never-existed");
		assert.deepEqual(unknownRelease, { ok: true, released: false, machineId: "never-existed" });
		const a3 = ts.admitRun({ role: "reviewer", maxRunning: 2, machineId: "m3", leaseMs: 1000 });
		assert.equal(a3.ok, true);
		assert.equal(a3.running, 2);
		assert.equal(ts.countActiveRuns(), 2);

		// Active slots are visible to inspect/prune but not blindly removed.
		clock = 1_000_500;
		assert.equal(ts.countActiveRuns(), 2);
		const inspectedActive = ts.inspectSlots();
		assert.ok(inspectedActive.some((x) => x.slot.machineId === "m2" && x.stale === false && x.active));
		const prunedActive = ts.pruneStaleSlots();
		assert.deepEqual(prunedActive.removed, []);
		assert.deepEqual(prunedActive.kept.sort(), ["d1", "m2", "m3"]);

		// Lease expiry marks stale; explicit prune removes only stale slots.
		clock = 1_001_001;
		assert.equal(ts.countActiveRuns(), 0);
		const inspectedStale = ts.inspectSlots();
		assert.equal(inspectedStale.find((x) => x.slot.machineId === "m2").reason, "lease-expired");
		const pruned = ts.pruneStaleSlots();
		assert.deepEqual(pruned.removed.sort(), ["d1", "m2", "m3"]);
		assert.deepEqual(pruned.kept, []);
		assert.equal(ts.listSlots().length, 0);

		// Invalid role / unsafe machineId fail closed.
		assert.throws(
			() => ts.admitRun({ role: "eyes", maxRunning: 2, machineId: "m9" }),
			(error) => error.code === "invalid-role",
		);
		assert.throws(
			() => ts.admitRun({ role: "worker", maxRunning: 2, machineId: "../x" }),
			(error) => error.code === "path-escape" || error.code === "invalid-path",
		);
		assert.throws(
			() => ts.admitRun({ role: "worker", maxRunning: 0, machineId: "m9" }),
			(error) => error.code === "invalid-limit",
		);
	} finally {
		cleanupFixture(fx);
	}
});

test("ownerGeneration/ownerNonce binding rejects stale writers and slots", () => {
	const fx = fixture("tree-owner-");
	try {
		const old = openTreeState({
			agentDir: fx.agent,
			treeId: "tree-own",
			ownerGeneration: 1,
			ownerNonce: "old-nonce",
			ownerPid: 11,
		});
		assert.equal(old.allocateAlias("worker"), "worker-1");
		const admitted = old.admitRun({ role: "worker", maxRunning: 4, machineId: "old-m", leaseMs: 60_000 });
		assert.equal(admitted.ok, true);
		const oldLive = old.writeLive("old-m", {
			alias: "worker-1",
			role: "worker",
			status: "running",
			phase: "tool",
			label: "old",
		});
		assert.equal(oldLive.ownerNonce, "old-nonce");

		// Takeover with a higher ownerGeneration.
		const fresh = openTreeState({
			agentDir: fx.agent,
			treeId: "tree-own",
			ownerGeneration: 2,
			ownerNonce: "new-nonce",
			ownerPid: 22,
			takeover: true,
		});
		assert.equal(fresh.allocateAlias("worker"), "worker-2");

		// Old process writes are rejected everywhere.
		assert.throws(
			() => old.allocateAlias("worker"),
			(error) => error.code === "owner-mismatch",
		);
		assert.throws(
			() => old.admitRun({ role: "worker", maxRunning: 4, machineId: "old-2" }),
			(error) => error.code === "owner-mismatch",
		);
		assert.throws(
			() => old.releaseRun("old-m"),
			(error) => error.code === "owner-mismatch",
		);
		assert.throws(
			() => old.writeLive("old-m", { alias: "worker-1", role: "worker", status: "offline" }),
			(error) => error.code === "owner-mismatch",
		);
		assert.throws(
			() => old.pruneStaleSlots(),
			(error) => error.code === "owner-mismatch",
		);

		// Same-generation old nonce cannot release a new nonce's slot or overwrite active live.
		assert.equal(fresh.admitRun({ role: "worker", maxRunning: 4, machineId: "new-m" }).ok, true);
		const sameGenOld = openTreeState({
			agentDir: fx.agent,
			treeId: "tree-own",
			ownerGeneration: 2,
			ownerNonce: "other-nonce",
		});
		assert.throws(
			() => sameGenOld.releaseRun("new-m"),
			(error) => error.code === "owner-mismatch",
		);

		// Old generation slot is not counted/active for the new owner; prune removes it explicitly.
		assert.equal(fresh.countActiveRuns(), 1);
		const inspection = fresh.inspectSlots();
		assert.equal(inspection.find((x) => x.slot.machineId === "old-m").reason, "old-owner");
		assert.equal(inspection.find((x) => x.slot.machineId === "old-m").stale, true);
		const pruned = fresh.pruneStaleSlots();
		assert.deepEqual(pruned.removed, ["old-m"]);
		assert.deepEqual(pruned.kept, ["new-m"]);

		// Opening an owned tree without takeover fails closed.
		assert.throws(
			() => openTreeState({ agentDir: fx.agent, treeId: "tree-own", ownerGeneration: 3 }),
			(error) => error.code === "owner-mismatch",
		);
		// transferOwnership also invalidates the caller.
		fresh.transferOwnership(3);
		assert.throws(
			() => fresh.allocateAlias("worker"),
			(error) => error.code === "owner-mismatch",
		);
	} finally {
		cleanupFixture(fx);
	}
});

test("path protection, secure atomic writes, locking timeout/stale, and release on error", () => {
	const fx = fixture("tree-paths-");
	try {
		assert.throws(
			() => resolveSubagentsPath(fx.agent, "..", "outside"),
			(error) => error.code === "path-escape",
		);
		assert.throws(
			() => resolveSubagentsPath(fx.agent, "trees", "../outside"),
			(error) => error.code === "path-escape" || error.code === "invalid-path",
		);
		assert.throws(
			() => atomicWriteSecure(fx.agent, ["trees", "..", "escape.json"], "nope"),
			(error) => error.code === "path-escape" || error.code === "invalid-path",
		);
		assert.throws(
			() => assertUnderSubagentsRoot(fx.agent, path.join(fx.base, "outside.json")),
			(error) => error.code === "path-escape",
		);
		assert.throws(
			() => atomicWriteSecure(fx.agent, ["trees", "t", "data.json"], "x", { mode: 0o644 }),
			(error) => error.code === "invalid-mode",
		);
		assert.equal(existsSync(path.join(fx.base, "outside.json")), false);

		const written = atomicWriteSecure(fx.agent, ["trees", "t", "data.json"], "hello\n");
		assert.equal(readFileSync(written, "utf8"), "hello\n");
		assert.equal(statSync(written).mode & 0o777, 0o600);
		assert.equal(statSync(path.dirname(written)).mode & 0o777, 0o700);
		assert.equal(
			readdirSync(path.dirname(written)).some((n) => n.endsWith(".tmp")),
			false,
		);

		const lockPath = path.join(fx.base, "locks", "test.lock");
		const lease1 = acquireLock(lockPath, { timeoutMs: 200, staleMs: 10_000, pollMs: 5 });
		assert.equal(existsSync(lockPath), true);
		assert.throws(
			() => acquireLock(lockPath, { timeoutMs: 35, staleMs: 10_000, pollMs: 5 }),
			(error) => error instanceof treeState.LockTimeoutError && error.code === "lock-timeout",
		);

		// Stale lock takeover: age the lock dir, then steal atomically.
		const oldDate = new Date(Date.now() - 5000);
		utimesSync(lockPath, oldDate, oldDate);
		const lease2 = acquireLock(lockPath, { timeoutMs: 500, staleMs: 1000, pollMs: 5 });
		assert.notEqual(lease1.nonce, lease2.nonce);
		// Releasing the stale holder must not remove the new holder's lock.
		lease1.release();
		assert.equal(existsSync(lockPath), true);
		assert.throws(
			() => acquireLock(lockPath, { timeoutMs: 25, staleMs: 10_000, pollMs: 5 }),
			(error) => error.code === "lock-timeout",
		);
		lease2.release();
		assert.equal(existsSync(lockPath), false);

		// withFileLock releases even when the body throws.
		assert.throws(
			() =>
				withFileLock(lockPath, () => {
					throw new Error("boom");
				}),
			/boom/,
		);
		assert.equal(existsSync(lockPath), false);
		const lease3 = acquireLock(lockPath, { timeoutMs: 100 });
		lease3.release();
	} finally {
		cleanupFixture(fx);
	}
});

test("live projection is read-only UI state with owner binding and validation", () => {
	const fx = fixture("tree-live-");
	try {
		let clock = 1_700_000_000_000;
		const tsA = openTreeState({
			agentDir: fx.agent,
			treeId: "tree-live",
			ownerGeneration: 1,
			ownerNonce: "live-A",
			now: () => clock,
		});
		const first = tsA.writeLive("m1", {
			alias: "worker-1",
			role: "worker",
			status: "running",
			phase: "tool",
			label: "worker label",
			route: { provider: "openai", model: "m", thinking: "high" },
			contextUsage: { tokens: 100, window: 1000 },
			outcome: null,
		});
		assert.equal(first.alias, "worker-1");
		assert.equal(first.role, "worker");
		assert.equal(first.status, "running");
		assert.equal(first.phase, "tool");
		assert.equal(first.label, "worker label");
		assert.equal(first.ownerGeneration, 1);
		assert.equal(first.ownerNonce, "live-A");
		assert.equal(typeof first.timestamps.createdAt, "string");
		assert.equal(first.timestamps.createdAt, first.timestamps.updatedAt);

		const liveFile = path.join(fx.agent, "physgo", "subagents", "trees", "tree-live", "live", "m1.json");
		assert.equal(statSync(liveFile).mode & 0o777, 0o600);
		assert.deepEqual(tsA.readLive("m1"), first);
		assert.deepEqual(tsA.listLive(), [first]);

		clock += 5000;
		const updated = tsA.writeLive("m1", {
			alias: "worker-1",
			role: "worker",
			status: "idle",
			outcome: { summary: "done" },
		});
		assert.equal(updated.status, "idle");
		assert.equal(updated.timestamps.createdAt, first.timestamps.createdAt);
		assert.notEqual(updated.timestamps.updatedAt, first.timestamps.updatedAt);
		assert.equal(updated.outcome.summary, "done");

		// Another nonce in the same generation cannot overwrite an active card.
		const tsB = openTreeState({
			agentDir: fx.agent,
			treeId: "tree-live",
			ownerGeneration: 1,
			ownerNonce: "live-B",
		});
		tsA.writeLive("m1", { alias: "worker-1", role: "worker", status: "running" });
		assert.throws(
			() => tsB.writeLive("m1", { alias: "worker-1", role: "worker", status: "running" }),
			(error) => error.code === "owner-mismatch",
		);

		// Validation failures are fail-closed.
		assert.throws(
			() => tsA.writeLive("m2", { alias: "thinker-1", role: "worker", status: "idle" }),
			(error) => error.code === "invalid-alias",
		);
		assert.throws(
			() => tsA.writeLive("m2", { alias: "worker-1", role: "worker", status: "bogus" }),
			(error) => error.code === "invalid-live",
		);
		assert.throws(
			() => tsA.writeLive("m2", { alias: "worker-1", role: "eyes", status: "idle" }),
			(error) => error.code === "invalid-role",
		);
		assert.equal(tsA.readLive("missing"), null);
		assert.equal(tsA.removeLive("m1"), true);
		assert.equal(tsA.removeLive("m1"), false);

		// Idle suspend pure helper: 0 disables, otherwise threshold in minutes.
		const base = 1_000_000_000;
		assert.equal(determineIdleSuspend(base + 999 * 60_000, base, 0), false);
		assert.equal(determineIdleSuspend(base + 14 * 60_000 + 59_000, base, 15), false);
		assert.equal(determineIdleSuspend(base + 15 * 60_000, base, 15), true);
		assert.equal(determineIdleSuspend(base, base + 1000, 15), false);
		assert.equal(determineIdleSuspend(new Date(base + 15 * 60_000), new Date(base), 15), true);
		assert.equal(determineIdleSuspend(new Date(base + 15 * 60_000).toISOString(), base, 15), true);
		assert.throws(
			() => determineIdleSuspend(base, base - 1, -1),
			(error) => error.code === "invalid-minutes",
		);
	} finally {
		cleanupFixture(fx);
	}
});

test("safe path segments and protected root boundaries reject unsafe values", () => {
	const fx = fixture("tree-seg-");
	try {
		const { assertSafeSegment } = treeState;
		assert.equal(assertSafeSegment("abc_DEF-1.2", "x"), "abc_DEF-1.2");
		for (const bad of ["", ".", "..", "a/b", "a\\b", "a\u0000b", "../x", "-leading", ".hidden"]) {
			assert.throws(
				() => assertSafeSegment(bad, "x"),
				(error) => error.code === "path-escape" || error.code === "invalid-path",
			);
		}
		assert.throws(
			() => resolveSubagentsPath(fx.agent, "..", "x"),
			(error) => error.code === "path-escape",
		);
		assert.throws(
			() => resolveSubagentsPath(fx.agent, "trees", ["nested", "../x"]),
			(error) => error.code === "path-escape" || error.code === "invalid-path",
		);
		assert.throws(
			() => assertUnderSubagentsRoot(fx.agent, path.join(fx.agent, "physgo", "subagents")),
			(error) => error.code === "path-escape",
		);
	} finally {
		cleanupFixture(fx);
	}
});

test("symlink under protected root cannot redirect writes outside the root", () => {
	const fx = fixture("tree-symlink-");
	try {
		const outside = path.join(fx.base, "outside");
		mkdirSync(outside, { recursive: true });
		mkdirSync(path.join(fx.agent, "physgo", "subagents"), { recursive: true });
		symlinkSync(outside, path.join(fx.agent, "physgo", "subagents", "trees"));
		let rejected = false;
		try {
			atomicWriteSecure(fx.agent, ["trees", "t", "data.json"], "escaped");
		} catch (error) {
			rejected = error.code === "path-escape" || error.code === "invalid-path" || error.code === "invalid-symlink";
			if (!rejected) throw error;
		}
		assert.equal(rejected, true, "symlinked protected path must be rejected");
		assert.equal(existsSync(path.join(outside, "t", "data.json")), false, "write must not escape via symlink");
	} finally {
		cleanupFixture(fx);
	}
});

test("corrupt state/slot/live JSON and unknown keys fail closed", () => {
	const fx = fixture("tree-json-");
	try {
		const ts = openTreeState({
			agentDir: fx.agent,
			treeId: "tree-json",
			ownerGeneration: 1,
			ownerNonce: "nonce-json",
		});
		const stateFile = path.join(fx.agent, "physgo", "subagents", "trees", "tree-json", "state.json");
		const original = readFileSync(stateFile, "utf8");
		const parsed = JSON.parse(original);

		writeFileSync(stateFile, "{broken");
		assert.throws(
			() => ts.getState(),
			(error) => error.code === "corrupt-json",
		);
		writeFileSync(stateFile, JSON.stringify({ ...parsed, extra: true }));
		assert.throws(
			() => ts.getState(),
			(error) =>
				(error.code === "invalid-state" || error.code === "invalid-record") && /unknown key/.test(error.message),
		);
		writeFileSync(stateFile, JSON.stringify({ ...parsed, counters: { ...parsed.counters, bogus: 1 } }));
		assert.throws(
			() => ts.getState(),
			(error) => error.code === "invalid-state" || error.code === "invalid-record",
		);
		writeFileSync(stateFile, JSON.stringify({ ...parsed, schemaVersion: 2 }));
		assert.throws(
			() => ts.getState(),
			(error) => error.code === "invalid-state",
		);
		writeFileSync(stateFile, original);

		const admitted = ts.admitRun({ role: "worker", maxRunning: 2, machineId: "m1", leaseMs: 1000 });
		assert.equal(admitted.ok, true);
		const slotPath = path.join(fx.agent, "physgo", "subagents", "trees", "tree-json", "slots", "bad.json");
		const badSlot = JSON.parse(readFileSync(path.join(path.dirname(slotPath), "m1.json"), "utf8"));
		writeFileSync(slotPath, JSON.stringify({ ...badSlot, machineId: "bad", extra: true }));
		assert.throws(
			() => ts.listSlots(),
			(error) => error.code === "invalid-slot" || error.code === "invalid-record",
		);
		writeFileSync(slotPath, "{broken");
		assert.throws(
			() => ts.listSlots(),
			(error) => error.code === "corrupt-json",
		);
		rmSync(slotPath);

		ts.writeLive("m2", { alias: "worker-2", role: "worker", status: "idle" });
		const liveFile = path.join(fx.agent, "physgo", "subagents", "trees", "tree-json", "live", "m2.json");
		const badLive = JSON.parse(readFileSync(liveFile, "utf8"));
		writeFileSync(liveFile, JSON.stringify({ ...badLive, extra: true }));
		assert.throws(
			() => ts.listLive(),
			(error) => error.code === "invalid-live" || error.code === "invalid-record",
		);
		writeFileSync(liveFile, "{broken");
		assert.throws(
			() => ts.readLive("m2"),
			(error) => error.code === "corrupt-json",
		);
		assert.throws(
			() => ts.writeLive("m3", { alias: "worker-1", role: "worker", status: "idle", timestamps: { bad: {} } }),
			(error) => error.code === "invalid-live",
		);
	} finally {
		cleanupFixture(fx);
	}
});

test("takeover requires a higher generation and validates owner options", () => {
	const fx = fixture("tree-takeover-");
	try {
		const ts = openTreeState({ agentDir: fx.agent, treeId: "tree-take", ownerGeneration: 2 });
		assert.throws(
			() => openTreeState({ agentDir: fx.agent, treeId: "tree-take", ownerGeneration: 1 }),
			(error) => error.code === "owner-mismatch",
		);
		assert.throws(
			() =>
				openTreeState({
					agentDir: fx.agent,
					treeId: "tree-take",
					ownerGeneration: 1,
					takeover: true,
				}),
			(error) => error.code === "owner-takeover-invalid",
		);
		const next = openTreeState({
			agentDir: fx.agent,
			treeId: "tree-take",
			ownerGeneration: 3,
			takeover: true,
		});
		assert.equal(next.getState().ownerGeneration, 3);
		assert.throws(
			() => ts.allocateAlias("worker"),
			(error) => error.code === "owner-mismatch",
		);
		assert.throws(
			() => next.transferOwnership(3),
			(error) => error.code === "owner-takeover-invalid",
		);
		assert.throws(
			() => openTreeState({ agentDir: fx.agent, treeId: "tree-other", ownerGeneration: 0 }),
			(error) => error.code === "invalid-owner",
		);
		assert.throws(
			() =>
				openTreeState({
					agentDir: fx.agent,
					treeId: "tree-other",
					ownerGeneration: 1,
					ownerNonce: "",
				}),
			(error) => error.code === "invalid-owner",
		);
		assert.throws(
			() =>
				openTreeState({
					agentDir: fx.agent,
					treeId: "tree-other",
					ownerGeneration: 1,
					now: 5,
				}),
			(error) => error.code === "invalid-options",
		);
	} finally {
		cleanupFixture(fx);
	}
});

test("slot leases renew, expire, prune with grace, and enforce release generation/nonce", () => {
	const fx = fixture("tree-lease-");
	try {
		let clock = 2_000_000;
		const ts = openTreeState({
			agentDir: fx.agent,
			treeId: "tree-lease",
			ownerGeneration: 1,
			ownerNonce: "n1",
			now: () => clock,
		});
		const admitted = ts.admitRun({
			role: "worker",
			maxRunning: 2,
			machineId: "m1",
			leaseMs: 1000,
			runGeneration: 2,
		});
		assert.equal(admitted.ok, true);
		assert.equal(admitted.slot.lease.acquiredAt, new Date(clock).toISOString());
		assert.equal(admitted.slot.lease.expiresAt, new Date(clock + 1000).toISOString());
		assert.equal(treeState.isSlotStale(admitted.slot, clock + 999), false);
		assert.equal(treeState.isSlotStale(admitted.slot, clock + 1000), true);
		assert.equal(
			treeState.isSlotStale({ ...admitted.slot, ownerGeneration: 2 }, clock, { ownerGeneration: 1 }),
			true,
		);
		assert.throws(
			() => treeState.isSlotStale(admitted.slot, "bad-time"),
			(error) => error.code === "invalid-time",
		);

		clock += 400;
		const renewed = ts.renewLease("m1", { leaseMs: 5000 });
		assert.equal(renewed.lease.acquiredAt, admitted.slot.lease.acquiredAt);
		assert.equal(renewed.lease.expiresAt, new Date(clock + 5000).toISOString());
		assert.equal(renewed.lease.ms, 5000);
		assert.throws(
			() => ts.renewLease("m1", { leaseMs: 0 }),
			(error) => error.code === "invalid-options",
		);
		assert.throws(
			() => ts.renewLease("missing"),
			(error) => error.code === "not-found",
		);

		// Old expiry would have been clock0 + 1000 = 2_001_000; renewal extends to 2_005_400.
		clock = 2_001_500;
		assert.equal(ts.countActiveRuns(), 1);
		assert.equal(ts.inspectSlots().find((item) => item.slot.machineId === "m1").stale, false);
		assert.equal(ts.pruneStaleSlots().kept.includes("m1"), true);
		clock = 2_005_400;
		assert.equal(ts.countActiveRuns(), 0);
		assert.equal(ts.inspectSlots()[0].reason, "lease-expired");
		assert.equal(ts.pruneStaleSlots({ graceMs: 1 }).kept.includes("m1"), true);
		assert.deepEqual(ts.pruneStaleSlots().removed, ["m1"]);

		assert.equal(
			ts.admitRun({ role: "worker", maxRunning: 2, machineId: "m2", leaseMs: 10_000, runGeneration: 7 }).ok,
			true,
		);
		assert.throws(
			() => ts.releaseRun("m2", { runGeneration: 8 }),
			(error) => error.code === "run-mismatch",
		);
		assert.equal(
			ts.listSlots().some((slot) => slot.machineId === "m2"),
			true,
		);
		assert.deepEqual(ts.releaseRun("m2", { runGeneration: 7 }), {
			ok: true,
			released: true,
			machineId: "m2",
		});

		const other = openTreeState({
			agentDir: fx.agent,
			treeId: "tree-lease",
			ownerGeneration: 1,
			ownerNonce: "n2",
			now: () => clock,
		});
		assert.equal(other.admitRun({ role: "worker", maxRunning: 2, machineId: "m3", leaseMs: 10_000 }).ok, true);
		assert.throws(
			() => ts.releaseRun("m3"),
			(error) => error.code === "owner-mismatch",
		);
		assert.throws(
			() => ts.renewLease("m3"),
			(error) => error.code === "owner-mismatch",
		);
		assert.throws(
			() => ts.admitRun({ role: "worker", maxRunning: 2, machineId: "m4", leaseMs: -1 }),
			(error) => error.code === "invalid-options",
		);
	} finally {
		cleanupFixture(fx);
	}
});

test("lock options validate and lock ownership/modes are enforced", () => {
	const fx = fixture("tree-lock-edge-");
	try {
		const lockPath = path.join(fx.base, "locks", "edge.lock");
		assert.throws(
			() => acquireLock(lockPath, { timeoutMs: -1 }),
			(error) => error.code === "invalid-lock-option",
		);
		assert.throws(
			() => acquireLock(lockPath, { staleMs: Number.NaN }),
			(error) => error.code === "invalid-lock-option",
		);
		assert.throws(
			() => acquireLock(lockPath, { pollMs: 0 }),
			(error) => error.code === "invalid-lock-option",
		);
		assert.throws(
			() => acquireLock("", {}),
			(error) => error.code === "invalid-path",
		);
		const lease = acquireLock(lockPath, { timeoutMs: 50, staleMs: 10_000, pollMs: 2 });
		assert.equal(statSync(lockPath).mode & 0o777, 0o700);
		assert.equal(statSync(path.join(lockPath, "owner.json")).mode & 0o777, 0o600);
		lease.release();
		lease.release();
		assert.equal(existsSync(lockPath), false);
		assert.equal(
			withFileLock(lockPath, () => 42),
			42,
		);
		assert.equal(existsSync(lockPath), false);
	} finally {
		cleanupFixture(fx);
	}
});

test("idle suspend validates timestamps and fractional minute thresholds", () => {
	const base = 1_000_000;
	assert.equal(determineIdleSuspend(base + 30_000, base, 0.5), true);
	assert.equal(determineIdleSuspend(base + 29_999, base, 0.5), false);
	assert.throws(
		() => determineIdleSuspend("not-a-date", base, 15),
		(error) => error.code === "invalid-time",
	);
	assert.throws(
		() => determineIdleSuspend(base, base, Number.NaN),
		(error) => error.code === "invalid-minutes",
	);
});
