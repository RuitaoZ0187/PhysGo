// @ts-nocheck

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	closeSync as fsCloseSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmdirSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { cleanupFixture, loadTs, makeFixture, PLUGIN_ROOT } from "./helpers.ts";

const gateModule = await loadTs("src/transaction-gate.ts");
const configModule = await loadTs("src/config.ts");
const gateSourcePath = path.join(PLUGIN_ROOT, "src", "transaction-gate.ts");

const fixtures = [];

after(() => {
	for (const fx of fixtures) cleanupFixture(fx);
});

function fixture(prefix) {
	const fx = makeFixture(prefix);
	fixtures.push(fx);
	return fx;
}

function listTempFiles(dir) {
	return readdirSync(dir).filter((name) => name.includes(".tmp"));
}

function writeValidLock(lockDir, { token = "foreign-token", pid = 9999, acquiredAt = 10_000, sessionKey = null } = {}) {
	const lockPath = path.join(lockDir, "compaction.lock");
	writeFileSync(lockPath, `${JSON.stringify({ schemaVersion: 1, token, pid, acquiredAt, sessionKey })}\n`, "utf8");
	return lockPath;
}

function writeWorker(fx) {
	const scriptPath = path.join(fx.base, "gate-worker.mjs");
	const script = `
const gateModule = await import(${JSON.stringify(pathToFileURL(gateSourcePath).href)});
const [lockDir, mode] = process.argv.slice(2);
const gate = new gateModule.TransactionGate({ lockDir });
const acquired = gate.tryAcquire("cross-process-child");
let released = null;
if (acquired.ok && mode === "acquire-and-release") released = acquired.release();
process.stdout.write(JSON.stringify({ acquired, released, mode }) + "\\n");
if (mode === "hold") process.stdout.write("HOLDING\\n");
`;
	writeFileSync(scriptPath, script, "utf8");
	return scriptPath;
}

function runWorker(scriptPath, lockDir, mode) {
	const result = spawnSync(process.execPath, [scriptPath, lockDir, mode], {
		encoding: "utf8",
		timeout: 15_000,
	});
	assert.equal(result.error, undefined, String(result.error));
	assert.equal(result.status, 0, `child stderr: ${result.stderr}`);
	const jsonLine = result.stdout.split(/\r?\n/).find((line) => line.trim().startsWith("{"));
	assert.ok(jsonLine, `child produced no JSON line: ${result.stdout}`);
	return JSON.parse(jsonLine);
}

test("explicit lock paths fail closed without implicit agentDir defaults", () => {
	const fx = fixture("gate-explicit-");
	const expectedLockPath = path.join(fx.agent, "compaction.lock");
	assert.equal(gateModule.getCompactionLockPath(fx.agent), expectedLockPath);

	for (const invalidDir of [undefined, null, "", "   ", "\0", `a\0b`, 123]) {
		assert.throws(
			() => gateModule.getCompactionLockPath(invalidDir),
			/agentDir must be an explicit non-empty path string/,
		);
	}

	const invalidOptions = [
		undefined,
		null,
		{},
		{ lockDir: "" },
		{ lockDir: "   " },
		{ lockDir: "\0" },
		{ lockPath: "" },
		{ lockPath: "   " },
		{ lockPath: "\0" },
		{ lockPath: path.join(fx.agent, "bad\0name") },
		{ lockDir: fx.agent, lockFileName: "\0bad" },
	];
	for (const options of invalidOptions) {
		const gate = new gateModule.TransactionGate(options);
		assert.equal(gate.lockPath, null, JSON.stringify(options));
		const acquired = gate.tryAcquire();
		assert.equal(acquired.ok, false);
		assert.equal(acquired.reason, "lock-error");
		assert.equal(acquired.code, "lock-path-unavailable");
		assert.equal(acquired.lockPath, null);

		const inspected = gateModule.inspectCompactionLock(options);
		assert.equal(inspected.ok, false);
		assert.equal(inspected.exists, false);
		assert.equal(inspected.status, "unavailable");
		assert.equal(inspected.lockPath, null);
		assert.equal(inspected.fingerprint, null);

		const cleared = gateModule.clearCompactionLock({ ...(options ?? {}), expectedFingerprint: "00000000" });
		assert.equal(cleared.ok, false);
		assert.equal(cleared.cleared, false);
		assert.equal(cleared.status, "unavailable");
		assert.equal(cleared.reason, "lock-path-unavailable");
		assert.equal(cleared.lockPath, null);
	}

	// Even when legacy Pi-looking env vars exist, the new gate never falls back to them.
	const savedHome = process.env.HOME;
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	try {
		process.env.HOME = fx.home;
		process.env.PI_CODING_AGENT_DIR = fx.agent;
		const envGate = new gateModule.TransactionGate();
		assert.equal(envGate.lockPath, null);
		const envAcquire = envGate.tryAcquire();
		assert.equal(envAcquire.code, "lock-path-unavailable");
	} finally {
		if (savedHome === undefined) delete process.env.HOME;
		else process.env.HOME = savedHome;
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
	}
	assert.equal(existsSync(expectedLockPath), false);
	assert.deepEqual(readdirSync(fx.agent), []);

	// Explicit lockPath is honored and no default file appears in agentDir.
	const explicitPath = path.join(fx.base, "custom-gate.lock");
	const explicitGate = new gateModule.TransactionGate({ lockPath: explicitPath, pid: 777 });
	const explicitAcquire = explicitGate.tryAcquire("explicit-session");
	assert.equal(explicitAcquire.ok, true);
	assert.equal(explicitAcquire.lockPath, explicitPath);
	assert.equal(existsSync(explicitPath), true);
	assert.equal(existsSync(expectedLockPath), false);
	assert.equal(explicitAcquire.release().ok, true);
	assert.equal(existsSync(explicitPath), false);
});

test("transaction gate busy/in-process mutex/metadata and ownership-checked release", () => {
	const fx = fixture("gate-core-");
	const lockDir = fx.agent;
	const lockPath = gateModule.getCompactionLockPath(lockDir);
	const clock = () => 10_000;
	const gateA = new gateModule.TransactionGate({ lockDir, clock, pid: 4242, staleMs: 500 });
	const gateB = new gateModule.TransactionGate({ lockDir, clock, pid: 4243, staleMs: 500 });

	const a = gateA.tryAcquire("session-a");
	assert.equal(a.ok, true);
	assert.equal(existsSync(lockPath), true);
	assert.equal(statSync(lockPath).mode & 0o777, 0o600);
	const record = JSON.parse(readFileSync(lockPath, "utf8"));
	assert.equal(record.schemaVersion, 1);
	assert.equal(record.token, a.token);
	assert.equal(record.pid, 4242);
	assert.equal(record.acquiredAt, 10_000);
	assert.equal(record.sessionKey, "session-a");

	const again = gateA.tryAcquire("again");
	assert.equal(again.ok, false);
	assert.equal(again.reason, "locked");
	assert.equal(again.code, "already-held");

	const b = gateB.tryAcquire("session-b");
	assert.equal(b.ok, false);
	assert.equal(b.reason, "locked");
	assert.equal(b.code, "in-process-busy");

	const explicitSameDir = new gateModule.TransactionGate({ lockPath, clock, pid: 4244 });
	const explicitBusy = explicitSameDir.tryAcquire("session-c");
	assert.equal(explicitBusy.ok, false);
	assert.equal(explicitBusy.reason, "locked");
	assert.equal(explicitBusy.code, "in-process-busy");
	assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).token, a.token);

	const released = a.release();
	assert.equal(released.ok, true);
	assert.equal(released.code, "released");
	assert.equal(existsSync(lockPath), false);
	const secondRelease = gateA.release();
	assert.equal(secondRelease.ok, false);
	assert.equal(secondRelease.code, "not-held");
	const freshRelease = new gateModule.TransactionGate({ lockDir, clock }).release();
	assert.equal(freshRelease.ok, false);
	assert.equal(freshRelease.code, "not-held");

	const b2 = gateB.tryAcquire("session-b");
	assert.equal(b2.ok, true);
	assert.equal(b2.release().ok, true);
	assert.equal(existsSync(lockPath), false);

	// Release token mismatch leaves the foreign lock in place.
	const gateC = new gateModule.TransactionGate({ lockDir, clock, pid: 5000, staleMs: 500 });
	const c = gateC.tryAcquire();
	assert.equal(c.ok, true);
	writeFileSync(
		lockPath,
		JSON.stringify({ schemaVersion: 1, token: "someone-else", pid: 6000, acquiredAt: 10_000, sessionKey: null }),
		"utf8",
	);
	const mismatch = gateC.release();
	assert.equal(mismatch.ok, false);
	assert.equal(mismatch.code, "token-mismatch");
	assert.equal(existsSync(lockPath), true);
	assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).token, "someone-else");
	unlinkSync(lockPath);

	// Release on a corrupt lock or unreadable lock leaves it in place.
	const gateD = new gateModule.TransactionGate({ lockDir, clock, pid: 5001, staleMs: 500 });
	const d = gateD.tryAcquire();
	assert.equal(d.ok, true);
	writeFileSync(lockPath, "{broken-on-release", "utf8");
	const corruptRelease = gateD.release();
	assert.equal(corruptRelease.ok, false);
	assert.equal(corruptRelease.code, "corrupt-lock");
	assert.equal(readFileSync(lockPath, "utf8"), "{broken-on-release");
	unlinkSync(lockPath);

	const gateE = new gateModule.TransactionGate({ lockDir, clock, pid: 5002, staleMs: 500 });
	const e = gateE.tryAcquire();
	assert.equal(e.ok, true);
	unlinkSync(lockPath);
	const missingRelease = gateE.release();
	assert.equal(missingRelease.ok, true);
	assert.equal(missingRelease.code, "already-missing");

	const gateF = new gateModule.TransactionGate({ lockDir, clock, pid: 5003, staleMs: 500 });
	const f = gateF.tryAcquire();
	assert.equal(f.ok, true);
	chmodSync(lockPath, 0o000);
	try {
		const unreadableRelease = gateF.release();
		assert.equal(unreadableRelease.ok, false);
		assert.equal(unreadableRelease.code, "read-failed");
		assert.equal(existsSync(lockPath), true);
	} finally {
		chmodSync(lockPath, 0o600);
		if (existsSync(lockPath)) unlinkSync(lockPath);
	}

	// Foreign fresh lock -> busy (no steal); stale -> stale-lock fail-closed (no steal).
	writeFileSync(
		lockPath,
		JSON.stringify({ schemaVersion: 1, token: "foreign", pid: 9999, acquiredAt: 9_900, sessionKey: null }),
		"utf8",
	);
	const freshGate = new gateModule.TransactionGate({ lockDir, clock, staleMs: 500 });
	const fresh = freshGate.tryAcquire();
	assert.equal(fresh.ok, false);
	assert.equal(fresh.reason, "locked");
	assert.equal(fresh.code, "busy");
	assert.equal(fresh.details.ageMs, 100);
	assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).token, "foreign");
	unlinkSync(lockPath);

	writeFileSync(
		lockPath,
		JSON.stringify({ schemaVersion: 1, token: "foreign", pid: 9999, acquiredAt: 9_300, sessionKey: null }),
		"utf8",
	);
	const staleGate = new gateModule.TransactionGate({ lockDir, clock, staleMs: 500 });
	const stale = staleGate.tryAcquire();
	assert.equal(stale.ok, false);
	assert.equal(stale.reason, "locked");
	assert.equal(stale.code, "stale-lock");
	assert.equal(stale.details.ageMs, 700);
	assert.equal(stale.details.staleMs, 500);
	assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).token, "foreign", "stale lock must not be stolen/removed");
	unlinkSync(lockPath);

	// No queue/retry: acquisition fails synchronously and leaves no extra files.
	assert.deepEqual(readdirSync(lockDir), []);
});

test("transaction gate corrupt/unreadable/missing-dir/permission/clock failures fail closed", () => {
	const fx = fixture("gate-failclosed-");
	const lockDir = fx.agent;
	const lockPath = gateModule.getCompactionLockPath(lockDir);
	const clock = () => 10_000;

	const corruptTexts = [
		"{broken",
		"[]",
		"null",
		'"text"',
		"{}",
		JSON.stringify({ schemaVersion: 2, token: "x", pid: 1, acquiredAt: 0 }),
		JSON.stringify({ schemaVersion: 1, token: "", pid: 1, acquiredAt: 0 }),
		JSON.stringify({ schemaVersion: 1, token: "   ", pid: 1, acquiredAt: 0 }),
		JSON.stringify({ schemaVersion: 1, token: "x", pid: 0, acquiredAt: 0 }),
		JSON.stringify({ schemaVersion: 1, token: "x", pid: 1.5, acquiredAt: 0 }),
		JSON.stringify({ schemaVersion: 1, token: "x", pid: "1", acquiredAt: 0 }),
		JSON.stringify({ schemaVersion: 1, token: "x", pid: 1, acquiredAt: -1 }),
		JSON.stringify({ schemaVersion: 1, token: "x", pid: 1, acquiredAt: "0" }),
	];
	for (const text of corruptTexts) {
		writeFileSync(lockPath, text, "utf8");
		const gate = new gateModule.TransactionGate({ lockDir, clock, staleMs: 500 });
		const result = gate.tryAcquire();
		assert.equal(result.ok, false, text);
		assert.equal(result.reason, "locked", text);
		assert.equal(result.code, "corrupt-lock", text);
		assert.match(result.message, /refusing fail-closed/, text);
		assert.equal(readFileSync(lockPath, "utf8"), text, `corrupt lock must stay untouched: ${text}`);
	}
	unlinkSync(lockPath);

	// Unreadable file (EACCES) and unreadable path (directory/EISDIR) fail closed.
	writeFileSync(lockPath, JSON.stringify({ schemaVersion: 1, token: "x", pid: 1, acquiredAt: 10_000 }), "utf8");
	chmodSync(lockPath, 0o000);
	try {
		const unreadableGate = new gateModule.TransactionGate({ lockDir, clock, staleMs: 500 });
		const unreadable = unreadableGate.tryAcquire();
		assert.equal(unreadable.ok, false);
		assert.equal(unreadable.reason, "locked");
		assert.equal(unreadable.code, "unreadable-lock");
	} finally {
		chmodSync(lockPath, 0o600);
		unlinkSync(lockPath);
	}

	mkdirSync(lockPath);
	try {
		const dirGate = new gateModule.TransactionGate({ lockDir, clock, staleMs: 500 });
		const dirLock = dirGate.tryAcquire();
		assert.equal(dirLock.ok, false);
		assert.equal(dirLock.reason, "locked");
		assert.equal(dirLock.code, "unreadable-lock");
		assert.equal(statSync(lockPath).isDirectory(), true);
		const inspected = gateModule.inspectCompactionLock({ lockDir, clock, staleMs: 500 });
		assert.equal(inspected.ok, true);
		assert.equal(inspected.exists, true);
		assert.equal(inspected.status, "unreadable");
		assert.equal(inspected.fingerprint, null);
	} finally {
		rmdirSync(lockPath);
	}

	// Missing lockDir -> lock-error, no directory auto-created.
	const missingDir = path.join(lockDir, "does-not-exist");
	const missingDirGate = new gateModule.TransactionGate({ lockDir: missingDir, clock });
	const missingDirResult = missingDirGate.tryAcquire();
	assert.equal(missingDirResult.ok, false);
	assert.equal(missingDirResult.reason, "lock-error");
	assert.equal(missingDirResult.code, "create-failed");
	assert.equal(existsSync(missingDir), false);

	// Read-only lockDir -> lock-error, no lock file created.
	const readOnlyDir = path.join(fx.base, "readonly-lockdir");
	mkdirSync(readOnlyDir, { recursive: true });
	chmodSync(readOnlyDir, 0o500);
	try {
		const deniedGate = new gateModule.TransactionGate({ lockDir: readOnlyDir, clock });
		const denied = deniedGate.tryAcquire();
		assert.equal(denied.ok, false);
		assert.equal(denied.reason, "lock-error");
		assert.equal(denied.code, "create-failed");
		assert.equal(existsSync(path.join(readOnlyDir, "compaction.lock")), false);
	} finally {
		chmodSync(readOnlyDir, 0o700);
	}

	// Invalid injected clock fails closed before creating any lock.
	for (const badClock of [() => Number.NaN, () => -1, () => "10000", () => Number.POSITIVE_INFINITY]) {
		const badClockGate = new gateModule.TransactionGate({ lockDir, clock: badClock, staleMs: 500 });
		const badClockResult = badClockGate.tryAcquire();
		assert.equal(badClockResult.ok, false);
		assert.equal(badClockResult.reason, "lock-error");
		assert.equal(badClockResult.code, "clock-invalid");
		assert.equal(existsSync(lockPath), false);
	}
	assert.deepEqual(readdirSync(lockDir), []);
});

test("inspectCompactionLock is read-only and clearCompactionLock revalidates fingerprint before unlink (documented tiny window)", () => {
	const fx = fixture("gate-inspect-clear-");
	const lockPath = path.join(fx.agent, "compaction.lock");
	const clock = () => 10_000;

	const absent = gateModule.inspectCompactionLock({ lockDir: fx.agent, clock, staleMs: 500 });
	assert.equal(absent.ok, true);
	assert.equal(absent.exists, false);
	assert.equal(absent.status, "absent");
	assert.equal(absent.lockPath, lockPath);
	assert.equal(absent.inProcessHeld, false);
	assert.equal(absent.fingerprint, null);
	assert.equal(existsSync(lockPath), false);

	const absentClear = gateModule.clearCompactionLock({
		lockDir: fx.agent,
		expectedFingerprint: "0000000000000000",
	});
	assert.equal(absentClear.ok, false);
	assert.equal(absentClear.cleared, false);
	assert.equal(absentClear.code, "changed-before-clear");
	assert.equal(existsSync(lockPath), false);

	writeValidLock(fx.agent, {
		token: "direct-token",
		pid: 9999,
		acquiredAt: 10_000,
		sessionKey: "DIRECT_SECRET_SESSION",
	});
	const inspected = gateModule.inspectCompactionLock({ lockDir: fx.agent, clock, staleMs: 500 });
	assert.equal(inspected.ok, true);
	assert.equal(inspected.exists, true);
	assert.equal(inspected.status, "fresh");
	assert.equal(inspected.schemaVersion, 1);
	assert.equal(inspected.pid, 9999);
	assert.equal(inspected.acquiredAt, 10_000);
	assert.equal(inspected.ageMs, 0);
	assert.equal(inspected.stale, false);
	assert.equal(inspected.staleMs, 500);
	assert.equal(inspected.tokenPresent, true);
	assert.equal(inspected.sessionKeyPresent, true);
	assert.match(inspected.fingerprint, /^[0-9a-f]{16}$/);
	assert.equal(JSON.stringify(inspected).includes("direct-token"), false, "inspect must not expose token");
	assert.equal(
		JSON.stringify(inspected).includes("DIRECT_SECRET_SESSION"),
		false,
		"inspect must not expose sessionKey",
	);

	const staleInspect = gateModule.inspectCompactionLock({
		lockDir: fx.agent,
		clock: () => 11_000,
		staleMs: 500,
	});
	assert.equal(staleInspect.status, "stale");
	assert.equal(staleInspect.stale, true);
	assert.equal(staleInspect.ageMs, 1_000);

	const noFp = gateModule.clearCompactionLock({ lockDir: fx.agent });
	assert.equal(noFp.ok, false);
	assert.equal(noFp.code, "expected-fingerprint-required");
	assert.equal(existsSync(lockPath), true);

	const wrongFp = gateModule.clearCompactionLock({
		lockDir: fx.agent,
		expectedFingerprint: "0000000000000000",
	});
	assert.equal(wrongFp.ok, false);
	assert.equal(wrongFp.cleared, false);
	assert.equal(wrongFp.code, "changed-before-clear");
	assert.equal(existsSync(lockPath), true);

	const cleared = gateModule.clearCompactionLock({
		lockDir: fx.agent,
		expectedFingerprint: inspected.fingerprint,
	});
	assert.equal(cleared.ok, true);
	assert.equal(cleared.cleared, true);
	assert.equal(cleared.status, "cleared");
	assert.equal(cleared.lockPath, lockPath);
	assert.equal(cleared.fingerprint, inspected.fingerprint);
	assert.equal(existsSync(lockPath), false);

	// Corrupt preview bytes can be cleared only with the exact previewed fingerprint.
	writeFileSync(lockPath, "{corrupt-preview", "utf8");
	const corruptInspect = gateModule.inspectCompactionLock({ lockDir: fx.agent, clock });
	assert.equal(corruptInspect.status, "corrupt");
	assert.match(corruptInspect.fingerprint, /^[0-9a-f]{16}$/);
	const corruptCleared = gateModule.clearCompactionLock({
		lockDir: fx.agent,
		expectedFingerprint: corruptInspect.fingerprint,
	});
	assert.equal(corruptCleared.ok, true);
	assert.equal(corruptCleared.cleared, true);
	assert.equal(existsSync(lockPath), false);

	// TOCTOU: valid -> replaced with another valid lock during confirm.
	writeValidLock(fx.agent, { token: "old-lock-token", pid: 1111, acquiredAt: 10_000 });
	const oldFp = gateModule.inspectCompactionLock({ lockDir: fx.agent, clock }).fingerprint;
	writeValidLock(fx.agent, { token: "new-lock-token", pid: 2222, acquiredAt: 10_000 });
	const replaced = gateModule.clearCompactionLock({ lockDir: fx.agent, expectedFingerprint: oldFp });
	assert.equal(replaced.ok, false);
	assert.equal(replaced.cleared, false);
	assert.equal(replaced.code, "changed-before-clear");
	assert.equal(existsSync(lockPath), true);
	assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).token, "new-lock-token");
	unlinkSync(lockPath);

	// TOCTOU: valid -> corrupt.
	writeValidLock(fx.agent, { token: "old-valid-token", pid: 1111, acquiredAt: 10_000 });
	const oldValidFp = gateModule.inspectCompactionLock({ lockDir: fx.agent, clock }).fingerprint;
	writeFileSync(lockPath, "{corrupt-after-preview", "utf8");
	const validToCorrupt = gateModule.clearCompactionLock({
		lockDir: fx.agent,
		expectedFingerprint: oldValidFp,
	});
	assert.equal(validToCorrupt.ok, false);
	assert.equal(validToCorrupt.code, "changed-before-clear");
	assert.equal(readFileSync(lockPath, "utf8"), "{corrupt-after-preview");
	unlinkSync(lockPath);

	// TOCTOU: corrupt bytes changed to different corrupt bytes.
	writeFileSync(lockPath, "{first-corrupt", "utf8");
	const firstCorruptFp = gateModule.inspectCompactionLock({ lockDir: fx.agent, clock }).fingerprint;
	writeFileSync(lockPath, "{second-corrupt", "utf8");
	const corruptChanged = gateModule.clearCompactionLock({
		lockDir: fx.agent,
		expectedFingerprint: firstCorruptFp,
	});
	assert.equal(corruptChanged.ok, false);
	assert.equal(corruptChanged.code, "changed-before-clear");
	assert.equal(readFileSync(lockPath, "utf8"), "{second-corrupt");
	unlinkSync(lockPath);

	// TOCTOU: lock disappears before clear.
	writeValidLock(fx.agent, { token: "old-disappearing-token", pid: 1111, acquiredAt: 10_000 });
	const disappearingFp = gateModule.inspectCompactionLock({ lockDir: fx.agent, clock }).fingerprint;
	unlinkSync(lockPath);
	const disappeared = gateModule.clearCompactionLock({
		lockDir: fx.agent,
		expectedFingerprint: disappearingFp,
	});
	assert.equal(disappeared.ok, false);
	assert.equal(disappeared.code, "changed-before-clear");
	assert.equal(existsSync(lockPath), false);

	// Unreadable lock is never cleared.
	mkdirSync(lockPath);
	try {
		const unreadable = gateModule.clearCompactionLock({
			lockDir: fx.agent,
			expectedFingerprint: "0000000000000000",
		});
		assert.equal(unreadable.ok, false);
		assert.equal(unreadable.cleared, false);
		assert.equal(unreadable.code, "lock-unreadable");
		assert.equal(statSync(lockPath).isDirectory(), true);
	} finally {
		rmdirSync(lockPath);
	}

	// In-process held state is shared with inspect, without leaking token/sessionKey.
	const gate = new gateModule.TransactionGate({ lockDir: fx.agent, pid: 4321 });
	const held = gate.tryAcquire("LOCK_SECRET_SESSION");
	assert.equal(held.ok, true);
	try {
		const directInfo = gateModule.inspectCompactionLock({ lockDir: fx.agent });
		assert.equal(directInfo.inProcessHeld, true);
		assert.match(directInfo.fingerprint, /^[0-9a-f]{16}$/);
		assert.equal(JSON.stringify(directInfo).includes(held.token), false);
		assert.equal(JSON.stringify(directInfo).includes("LOCK_SECRET_SESSION"), false);
		const directClear = gateModule.clearCompactionLock({
			lockDir: fx.agent,
			expectedFingerprint: directInfo.fingerprint,
		});
		assert.equal(directClear.ok, true);
		assert.equal(existsSync(lockPath), false);
	} finally {
		held.release();
	}
	assert.equal(gateModule.inspectCompactionLock({ lockDir: fx.agent }).inProcessHeld, false);

	// Unlink failure during clear leaves the lock and reports failure.
	writeValidLock(fx.agent, { token: "unlink-fail-token", pid: 123, acquiredAt: 10_000 });
	const unlinkFp = gateModule.inspectCompactionLock({ lockDir: fx.agent, clock }).fingerprint;
	chmodSync(fx.agent, 0o500);
	try {
		const unlinkFailed = gateModule.clearCompactionLock({
			lockDir: fx.agent,
			expectedFingerprint: unlinkFp,
		});
		assert.equal(unlinkFailed.ok, false);
		assert.equal(unlinkFailed.cleared, false);
		assert.equal(unlinkFailed.status, "clear-failed");
		assert.equal(unlinkFailed.code, "unlink-failed");
		assert.equal(existsSync(lockPath), true);
	} finally {
		chmodSync(fx.agent, 0o700);
		if (existsSync(lockPath)) unlinkSync(lockPath);
	}
});

test("cross-process gate: parent busy, child acquire/release, child-held lock fails closed", () => {
	const fx = fixture("gate-cross-process-");
	const lockDir = fx.agent;
	const lockPath = path.join(lockDir, "compaction.lock");
	const scriptPath = writeWorker(fx);

	const parent = new gateModule.TransactionGate({ lockDir });
	const got = parent.tryAcquire("cross-process-parent");
	assert.equal(got.ok, true, JSON.stringify(got));
	try {
		assert.equal(existsSync(lockPath), true);
		const record = JSON.parse(readFileSync(lockPath, "utf8"));
		assert.equal(record.pid, process.pid);
		assert.equal(record.sessionKey, "cross-process-parent");

		const refused = runWorker(scriptPath, lockDir, "attempt-only");
		assert.equal(refused.acquired.ok, false);
		assert.equal(refused.acquired.reason, "locked");
		assert.equal(refused.acquired.code, "busy");
		assert.equal(existsSync(lockPath), true, "child must not remove parent lock");
	} finally {
		const release = parent.release();
		assert.equal(release.ok, true, JSON.stringify(release));
	}
	assert.equal(existsSync(lockPath), false);

	// After release, the child process can acquire and release its own lock.
	const childOk = runWorker(scriptPath, lockDir, "acquire-and-release");
	assert.equal(childOk.acquired.ok, true, JSON.stringify(childOk.acquired));
	assert.equal(childOk.released.ok, true, JSON.stringify(childOk.released));
	assert.equal(existsSync(lockPath), false, "child must release its own lock");

	// Child exits while holding its lock; parent refuses fail-closed without stealing.
	const held = runWorker(scriptPath, lockDir, "hold");
	assert.equal(held.acquired.ok, true, JSON.stringify(held.acquired));
	assert.equal(existsSync(lockPath), true);
	const heldText = readFileSync(lockPath, "utf8");
	const heldRecord = JSON.parse(heldText);
	assert.notEqual(heldRecord.pid, process.pid);
	const parentAfterChild = new gateModule.TransactionGate({ lockDir });
	const secondParent = parentAfterChild.tryAcquire("cross-process-parent-2");
	assert.equal(secondParent.ok, false);
	assert.equal(secondParent.reason, "locked");
	assert.ok(["busy", "stale-lock"].includes(secondParent.code), secondParent.code);
	assert.equal(readFileSync(lockPath, "utf8"), heldText, "foreign child lock must remain untouched");
});

test("compaction config explicit path, atomic mode write, permissions, cleanup and optimistic pre-rename revalidation", () => {
	const fx = fixture("config-atomic-");
	const configPath = path.join(fx.agent, "compaction.json");

	// Explicit paths are required; no implicit agentDir fallback.
	assert.equal(configModule.getCompactionConfigPath(fx.agent), configPath);
	for (const invalidDir of [undefined, null, "", "   ", "\0", `a\0b`, 123]) {
		assert.throws(
			() => configModule.getCompactionConfigPath(invalidDir),
			/agentDir must be an explicit non-empty path string/,
		);
	}
	for (const options of [undefined, null, {}, { filePath: "" }, { agentDir: "" }, { agentDir: "\0" }]) {
		const loaded = configModule.loadCompactionConfig(options);
		assert.equal(loaded.config.mode, "off", JSON.stringify(options));
		assert.deepEqual(loaded.config.handledReasons, []);
		assert.ok(loaded.warnings.length > 0, JSON.stringify(options));
		assert.equal(loaded.filePath, null);
		assert.equal(loaded.exists, false);
		assert.equal(loaded.missing, false);

		const raw = configModule.readCompactionConfigRawSnapshot(options);
		assert.equal(raw.ok, false);
		assert.equal(raw.reason, "config-path-unavailable");
		assert.equal(raw.filePath, null);

		const written = configModule.writeCompactionMode({ ...(options ?? {}), mode: "manual" });
		assert.equal(written.ok, false);
		assert.equal(written.reason, "config-path-unavailable");
		assert.equal(written.filePath, null);
	}
	assert.equal(existsSync(configPath), false);

	const missing = configModule.loadCompactionConfig({ agentDir: fx.agent });
	assert.equal(missing.config.mode, "auto");
	assert.deepEqual(missing.config.handledReasons, ["manual", "threshold", "overflow"]);
	assert.deepEqual(missing.warnings, []);
	assert.equal(missing.missing, true);
	assert.equal(missing.exists, false);
	assert.equal(existsSync(configPath), false, "missing config must not be auto-created");
	const missingRaw = configModule.readCompactionConfigRawSnapshot({ agentDir: fx.agent });
	assert.deepEqual(missingRaw, { ok: true, filePath: configPath, exists: false, text: null });

	// Missing file: minimal strict file, mode 0600, atomic temp cleanup.
	const created = configModule.writeCompactionMode({ agentDir: fx.agent, mode: "manual" });
	assert.equal(created.ok, true);
	assert.equal(created.changed, true);
	assert.equal(created.previousMode, "auto");
	assert.equal(created.mode, "manual");
	assert.deepEqual(created.warnings, []);
	assert.equal(created.filePath, configPath);
	assert.equal(existsSync(configPath), true);
	assert.equal(statSync(configPath).mode & 0o777, 0o600);
	assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { schemaVersion: 1, mode: "manual" });
	assert.deepEqual(listTempFiles(fx.agent), []);

	// Same mode -> changed:false and no rewrite/temp file.
	const original = readFileSync(configPath, "utf8");
	const same = configModule.writeCompactionMode({ filePath: configPath, mode: "manual" });
	assert.equal(same.ok, true);
	assert.equal(same.changed, false);
	assert.equal(same.previousMode, "manual");
	assert.equal(same.mode, "manual");
	assert.equal(readFileSync(configPath, "utf8"), original);
	assert.deepEqual(listTempFiles(fx.agent), []);

	// Existing valid file: preserve fields, change only mode, replacement stays 0600.
	writeFileSync(
		configPath,
		`${JSON.stringify(
			{
				schemaVersion: 1,
				mode: "manual",
				adapter: { includeThinking: true, timeoutMs: 500, maxOutputTokens: 2048 },
				enableSegmented: true,
			},
			null,
			2,
		)}\n`,
		"utf8",
	);
	chmodSync(configPath, 0o644);
	const before = JSON.parse(readFileSync(configPath, "utf8"));
	const changed = configModule.writeCompactionMode({ agentDir: fx.agent, mode: "auto" });
	assert.equal(changed.ok, true);
	assert.equal(changed.changed, true);
	const written = JSON.parse(readFileSync(configPath, "utf8"));
	assert.equal(written.mode, "auto");
	assert.equal(written.schemaVersion, 1);
	assert.deepEqual(written.adapter, before.adapter);
	assert.equal(written.enableSegmented, true);
	assert.equal(statSync(configPath).mode & 0o777, 0o600);
	assert.deepEqual(listTempFiles(fx.agent), []);
	const loaded = configModule.loadCompactionConfig({ agentDir: fx.agent });
	assert.equal(loaded.config.mode, "auto");
	assert.deepEqual(loaded.warnings, []);
	assert.equal(loaded.config.adapter.timeoutMs, 500);
	assert.equal(loaded.config.adapter.enableSegmented, true);

	// Invalid target mode -> no write.
	const invalidModeBefore = readFileSync(configPath, "utf8");
	for (const input of [
		{ agentDir: fx.agent, mode: "bogus" },
		{ agentDir: fx.agent },
		{ agentDir: fx.agent, mode: 1 },
	]) {
		const result = configModule.writeCompactionMode(input);
		assert.equal(result.ok, false);
		assert.equal(result.reason, "invalid-mode");
		assert.equal(result.filePath, null);
	}
	assert.equal(readFileSync(configPath, "utf8"), invalidModeBefore);

	// Invalid existing config is refused without overwrite.
	for (const badText of [
		"{ not json",
		JSON.stringify({ schemaVersion: 1, mode: "manual", unknownKey: true }),
		JSON.stringify({ schemaVersion: 2, mode: "manual" }),
		JSON.stringify({
			schemaVersion: 1,
			mode: "manual",
			includeThinking: true,
			adapter: { includeThinking: false },
		}),
	]) {
		writeFileSync(configPath, badText, "utf8");
		const result = configModule.writeCompactionMode({ agentDir: fx.agent, mode: "auto" });
		assert.equal(result.ok, false, badText);
		assert.equal(result.reason, "invalid-existing-config", badText);
		assert.ok(result.warnings.length > 0, badText);
		assert.equal(readFileSync(configPath, "utf8"), badText);
		assert.deepEqual(listTempFiles(fx.agent), []);
	}

	// Expected snapshot validation and mismatch.
	writeFileSync(configPath, `${JSON.stringify({ schemaVersion: 1, mode: "manual" })}\n`, "utf8");
	const manualText = readFileSync(configPath, "utf8");
	for (const expectedSnapshot of [
		{ exists: "yes", text: manualText },
		{ exists: true },
		{ exists: true, text: null },
		{ exists: false, text: "unexpected" },
	]) {
		const result = configModule.writeCompactionMode({
			agentDir: fx.agent,
			mode: "auto",
			expectedSnapshot,
		});
		assert.equal(result.ok, false);
		assert.equal(result.reason, "invalid-expected-snapshot");
		assert.equal(readFileSync(configPath, "utf8"), manualText);
	}
	const mismatch = configModule.writeCompactionMode({
		agentDir: fx.agent,
		mode: "auto",
		expectedSnapshot: { exists: true, text: `${manualText}changed` },
	});
	assert.equal(mismatch.ok, false);
	assert.equal(mismatch.reason, "config-changed-during-write");
	assert.equal(readFileSync(configPath, "utf8"), manualText);
	assert.deepEqual(listTempFiles(fx.agent), []);

	// Missing file created with expectedSnapshot {exists:false,text:null}.
	unlinkSync(configPath);
	const createdWithSnapshot = configModule.writeCompactionMode({
		agentDir: fx.agent,
		mode: "manual",
		expectedSnapshot: { exists: false, text: null },
	});
	assert.equal(createdWithSnapshot.ok, true);
	assert.equal(createdWithSnapshot.changed, true);
	assert.equal(existsSync(configPath), true);
	writeFileSync(configPath, manualText, "utf8");

	// Injected open/write/rename failures clean owned temp files and preserve original.
	const openFail = configModule.writeCompactionMode({
		filePath: configPath,
		mode: "auto",
		fsOps: {
			openSync: () => {
				const error = new Error("simulated EACCES while opening temp");
				error.code = "EACCES";
				throw error;
			},
		},
	});
	assert.equal(openFail.ok, false);
	assert.equal(openFail.reason, "write-failed");
	assert.equal(readFileSync(configPath, "utf8"), manualText);
	assert.deepEqual(listTempFiles(fx.agent), []);

	const writeFail = configModule.writeCompactionMode({
		filePath: configPath,
		mode: "auto",
		fsOps: {
			writeFileSync: () => {
				const error = new Error("simulated ENOSPC while writing temp");
				error.code = "ENOSPC";
				throw error;
			},
		},
	});
	assert.equal(writeFail.ok, false);
	assert.equal(writeFail.reason, "write-failed");
	assert.equal(readFileSync(configPath, "utf8"), manualText);
	assert.deepEqual(listTempFiles(fx.agent), []);

	const renameFail = configModule.writeCompactionMode({
		filePath: configPath,
		mode: "auto",
		fsOps: {
			renameSync: () => {
				throw new Error("simulated rename failure");
			},
		},
	});
	assert.equal(renameFail.ok, false);
	assert.equal(renameFail.reason, "rename-failed");
	assert.equal(readFileSync(configPath, "utf8"), manualText);
	assert.deepEqual(listTempFiles(fx.agent), []);

	// External edit between temp write and rename is detected after close, temp cleaned, no overwrite.
	const external = `${JSON.stringify({ schemaVersion: 1, mode: "auto", external: true }, null, 2)}\n`;
	let mutated = false;
	const midWriteChanged = configModule.writeCompactionMode({
		filePath: configPath,
		mode: "auto",
		fsOps: {
			closeSync: (fd) => {
				fsCloseSync(fd);
				if (!mutated) {
					mutated = true;
					writeFileSync(configPath, external, "utf8");
				}
			},
		},
	});
	assert.equal(mutated, true);
	assert.equal(midWriteChanged.ok, false);
	assert.equal(midWriteChanged.reason, "config-changed-during-write");
	assert.equal(readFileSync(configPath, "utf8"), external);
	assert.deepEqual(listTempFiles(fx.agent), []);
	assert.equal(statSync(configPath).isFile(), true);

	// Read-only agentDir -> honest failure, original intact, no temp leftovers.
	writeFileSync(configPath, manualText, "utf8");
	chmodSync(fx.agent, 0o500);
	try {
		const denied = configModule.writeCompactionMode({ agentDir: fx.agent, mode: "auto" });
		assert.equal(denied.ok, false);
		assert.equal(denied.reason, "write-failed");
		assert.equal(readFileSync(configPath, "utf8"), manualText);
		assert.deepEqual(listTempFiles(fx.agent), []);
	} finally {
		chmodSync(fx.agent, 0o700);
	}
	assert.equal(existsSync(configPath), true);
});
