import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	acquireSessionWriteLock,
	inspectSessionWriteLock,
	type SessionLockHolder,
	sessionWriteLockPath,
} from "../src/session-lock.ts";

const TEST_ROOT = fileURLToPath(new URL(`../../../.tmp/cli-session-lock-tests-${process.pid}/`, import.meta.url));
after(() => rmSync(TEST_ROOT, { recursive: true, force: true }));

function fixture(): { dir: string; sessionFile: string; lockPath: string } {
	mkdirSync(TEST_ROOT, { recursive: true });
	const dir = mkdtempSync(join(TEST_ROOT, "case-"));
	const sessionFile = join(dir, "session-1.jsonl");
	const lockPath = sessionWriteLockPath(sessionFile);
	return { dir, sessionFile, lockPath };
}

function writeLock(lockPath: string, holder: Record<string, unknown>): string {
	const text = `${JSON.stringify(holder)}\n`;
	writeFileSync(lockPath, text, { encoding: "utf8", mode: 0o600 });
	return text;
}

test("acquire creates 0600 lock, verify passes, release removes and is idempotent", () => {
	const { sessionFile, lockPath } = fixture();
	try {
		assert.equal(sessionWriteLockPath("/x/session.jsonl"), "/x/session.jsonl.lock");
		assert.throws(() => sessionWriteLockPath(""), /sessionFile/);
		assert.equal(inspectSessionWriteLock(lockPath).state, "absent");

		const result = acquireSessionWriteLock({
			sessionFile,
			sessionId: "session-1",
			pid: process.pid,
			hostname: "test-host",
			now: () => 123456,
			readProcessStartTime: () => undefined,
		});
		assert.equal(result.ok, true);
		if (!result.ok) return;
		const lease = result.lease;
		assert.equal(lease.lockPath, lockPath);
		assert.equal(lease.sessionId, "session-1");
		assert.equal(lease.token, lease.holder.token);
		assert.equal(lease.holder.pid, process.pid);
		assert.equal(lease.holder.sessionId, "session-1");
		assert.equal(lease.holder.acquiredAt, 123456);
		assert.equal(lease.holder.hostname, "test-host");
		assert.equal(existsSync(lockPath), true);
		assert.equal(statSync(lockPath).mode & 0o777, 0o600);
		const onDisk = JSON.parse(readFileSync(lockPath, "utf8")) as SessionLockHolder;
		assert.equal(onDisk.token, lease.token);
		assert.equal(onDisk.sessionId, "session-1");

		assert.equal(lease.verify(), true);
		const inspected = inspectSessionWriteLock(lockPath, { readProcessStartTime: () => undefined });
		assert.equal(inspected.state, "active");
		assert.equal(inspected.holder?.token, lease.token);

		lease.release();
		assert.equal(existsSync(lockPath), false);
		assert.equal(lease.verify(), false);
		lease.release();
		assert.equal(existsSync(lockPath), false);
		assert.equal(inspectSessionWriteLock(lockPath).state, "absent");
	} finally {
		rmSync(dirname(lockPath), { recursive: true, force: true });
	}
});

test("same-process second acquire is held, different session files do not block", () => {
	const { dir, sessionFile } = fixture();
	try {
		const otherSessionFile = join(dir, "session-2.jsonl");
		const first = acquireSessionWriteLock({ sessionFile, sessionId: "s1" });
		assert.equal(first.ok, true);
		if (!first.ok) return;
		const second = acquireSessionWriteLock({ sessionFile, sessionId: "s1" });
		assert.equal(second.ok, false);
		if (second.ok) return;
		assert.equal(second.reason, "held");
		if (second.reason !== "held") return;
		assert.equal(second.holder.token, first.lease.token);
		assert.equal(second.holder.pid, process.pid);

		const other = acquireSessionWriteLock({ sessionFile: otherSessionFile, sessionId: "s2" });
		assert.equal(other.ok, true);
		if (!other.ok) return;
		assert.equal(first.lease.verify(), true);
		assert.equal(other.lease.verify(), true);
		other.lease.release();
		assert.equal(existsSync(`${otherSessionFile}.lock`), false);
		assert.equal(first.lease.verify(), true);

		first.lease.release();
		const again = acquireSessionWriteLock({ sessionFile, sessionId: "s1" });
		assert.equal(again.ok, true);
		if (again.ok) again.lease.release();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("dead pid stale lock is reclaimed safely and returns reclaimed holder", () => {
	const { dir, sessionFile, lockPath } = fixture();
	try {
		const staleHolder: SessionLockHolder = {
			pid: 424242,
			token: "old-token",
			sessionId: "old-session",
			acquiredAt: 10,
			hostname: "old-host",
			processStartTime: "111",
		};
		writeLock(lockPath, staleHolder as unknown as Record<string, unknown>);
		const inspected = inspectSessionWriteLock(lockPath, { isPidAlive: () => false });
		assert.equal(inspected.state, "stale");
		assert.equal(inspected.holder?.token, "old-token");

		const result = acquireSessionWriteLock({
			sessionFile,
			sessionId: "new-session",
			isPidAlive: (pid) => pid !== 424242,
			readProcessStartTime: () => undefined,
			now: () => 20,
		});
		assert.equal(result.ok, true);
		if (!result.ok) return;
		assert.deepEqual(result.reclaimed, staleHolder);
		assert.equal(result.lease.holder.sessionId, "new-session");
		assert.notEqual(result.lease.token, "old-token");
		assert.equal(result.lease.verify(), true);
		const remaining = readdirSync(dir).filter((name) => name.includes(".stale-"));
		assert.deepEqual(remaining, []);
		result.lease.release();
		assert.equal(existsSync(lockPath), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("live pid lock is reported held and not reclaimed", () => {
	const { dir, sessionFile, lockPath } = fixture();
	try {
		const holder = {
			pid: process.pid,
			token: "foreign-token",
			sessionId: "foreign-session",
			acquiredAt: 5,
		};
		const original = writeLock(lockPath, holder);
		const result = acquireSessionWriteLock({ sessionFile, sessionId: "s1" });
		assert.equal(result.ok, false);
		if (result.ok) return;
		assert.equal(result.reason, "held");
		if (result.reason !== "held") return;
		assert.equal(result.holder.token, "foreign-token");
		assert.equal(readFileSync(lockPath, "utf8"), original);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("processStartTime mismatch reclaims; matching start time stays held", () => {
	const { dir, sessionFile, lockPath } = fixture();
	try {
		const holder = {
			pid: process.pid,
			token: "old-token",
			sessionId: "old-session",
			acquiredAt: 5,
			processStartTime: "100",
		};
		writeLock(lockPath, holder);
		const matching = acquireSessionWriteLock({
			sessionFile,
			sessionId: "s1",
			readProcessStartTime: () => "100",
		});
		assert.equal(matching.ok, false);
		if (!matching.ok) assert.equal(matching.reason, "held");

		const reclaimed = acquireSessionWriteLock({
			sessionFile,
			sessionId: "s1",
			readProcessStartTime: () => "200",
			now: () => 7,
		});
		assert.equal(reclaimed.ok, true);
		if (!reclaimed.ok) return;
		assert.equal(reclaimed.reclaimed?.token, "old-token");
		assert.equal(reclaimed.lease.holder.processStartTime, "200");
		assert.equal(reclaimed.lease.verify(), true);
		reclaimed.lease.release();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("corrupt or oversized lock fails closed without overwriting", () => {
	const { dir, sessionFile, lockPath } = fixture();
	try {
		writeFileSync(lockPath, "{not-json", { encoding: "utf8", mode: 0o600 });
		const corruptInspect = inspectSessionWriteLock(lockPath);
		assert.equal(corruptInspect.state, "corrupt");
		assert.match(corruptInspect.error ?? "", /valid JSON/);
		const corruptAcquire = acquireSessionWriteLock({ sessionFile, sessionId: "s1" });
		assert.equal(corruptAcquire.ok, false);
		if (!corruptAcquire.ok) assert.equal(corruptAcquire.reason, "error");
		assert.equal(readFileSync(lockPath, "utf8"), "{not-json");

		const oversized = `${"x".repeat(500)}\n`;
		writeFileSync(lockPath, oversized, { encoding: "utf8", mode: 0o600 });
		const oversizedInspect = inspectSessionWriteLock(lockPath, { maxLockBytes: 64 });
		assert.equal(oversizedInspect.state, "corrupt");
		assert.match(oversizedInspect.error ?? "", /maxLockBytes/);
		const oversizedAcquire = acquireSessionWriteLock({
			sessionFile,
			sessionId: "s1",
			maxLockBytes: 64,
		});
		assert.equal(oversizedAcquire.ok, false);
		if (!oversizedAcquire.ok) assert.equal(oversizedAcquire.reason, "error");
		assert.equal(readFileSync(lockPath, "utf8"), oversized);

		writeFileSync(lockPath, JSON.stringify({ pid: 1, token: "t", sessionId: "s" }));
		const invalidFields = inspectSessionWriteLock(lockPath);
		assert.equal(invalidFields.state, "corrupt");
		const invalidAcquire = acquireSessionWriteLock({ sessionFile, sessionId: "s1" });
		assert.equal(invalidAcquire.ok, false);
		if (!invalidAcquire.ok) assert.equal(invalidAcquire.reason, "error");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("release leaves a foreign lock with a different token in place", () => {
	const { dir, sessionFile, lockPath } = fixture();
	try {
		const acquired = acquireSessionWriteLock({ sessionFile, sessionId: "s1" });
		assert.equal(acquired.ok, true);
		if (!acquired.ok) return;
		const lease = acquired.lease;
		const foreign = {
			pid: process.pid,
			token: "someone-else",
			sessionId: "s1",
			acquiredAt: 999,
		};
		writeLock(lockPath, foreign);
		assert.equal(lease.verify(), false);
		lease.release();
		assert.equal(existsSync(lockPath), true);
		const onDisk = JSON.parse(readFileSync(lockPath, "utf8")) as SessionLockHolder;
		assert.equal(onDisk.token, "someone-else");
		lease.release();
		assert.equal(existsSync(lockPath), true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("symlink lock path and symlink parent are rejected without touching targets", () => {
	const { dir, sessionFile, lockPath } = fixture();
	try {
		const victim = join(dir, "victim.txt");
		writeFileSync(victim, "victim-bytes");
		symlinkSync(victim, lockPath);
		const inspected = inspectSessionWriteLock(lockPath);
		assert.equal(inspected.state, "corrupt");
		assert.match(inspected.error ?? "", /symbolic link/);
		const result = acquireSessionWriteLock({ sessionFile, sessionId: "s1" });
		assert.equal(result.ok, false);
		if (!result.ok) assert.equal(result.reason, "error");
		assert.equal(readFileSync(victim, "utf8"), "victim-bytes");

		const realDir = join(dir, "real");
		mkdirSync(realDir);
		const linkDir = join(dir, "link-dir");
		symlinkSync(realDir, linkDir);
		const linkedSession = join(linkDir, "session-2.jsonl");
		const parentResult = acquireSessionWriteLock({ sessionFile: linkedSession, sessionId: "s2" });
		assert.equal(parentResult.ok, false);
		if (!parentResult.ok) {
			assert.equal(parentResult.reason, "error");
			assert.match(parentResult.message, /symbolic link/);
		}
		assert.equal(existsSync(join(realDir, "session-2.jsonl.lock")), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("invalid inputs are reported error or throw clearly", () => {
	const { dir, sessionFile } = fixture();
	try {
		const badFile = acquireSessionWriteLock({ sessionFile: "", sessionId: "s1" });
		assert.equal(badFile.ok, false);
		if (!badFile.ok) assert.equal(badFile.reason, "error");
		const badSession = acquireSessionWriteLock({ sessionFile, sessionId: "" });
		assert.equal(badSession.ok, false);
		if (!badSession.ok) assert.equal(badSession.reason, "error");
		const badPid = acquireSessionWriteLock({ sessionFile, sessionId: "s1", pid: 0 });
		assert.equal(badPid.ok, false);
		if (!badPid.ok) assert.equal(badPid.reason, "error");
		const badClock = acquireSessionWriteLock({
			sessionFile,
			sessionId: "s1",
			now: () => Number.NaN,
		});
		assert.equal(badClock.ok, false);
		if (!badClock.ok) assert.equal(badClock.reason, "error");
		assert.throws(() => inspectSessionWriteLock(""), /lockPath/);
		assert.equal(existsSync(`${sessionFile}.lock`), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("stale reclaim yields held without removing a fresh lock created during recheck", () => {
	const { dir, sessionFile, lockPath } = fixture();
	try {
		const oldPid = 424242;
		const oldHolder = {
			pid: oldPid,
			token: "old-token",
			sessionId: "old-session",
			acquiredAt: 1,
		};
		writeLock(lockPath, oldHolder);
		const freshHolder = {
			pid: process.pid,
			token: "fresh-token",
			sessionId: "fresh-session",
			acquiredAt: 2,
		};
		let calls = 0;
		let replaced = false;
		const result = acquireSessionWriteLock({
			sessionFile,
			sessionId: "new-session",
			isPidAlive: (pid) => {
				if (pid === oldPid) {
					calls++;
					if (calls === 2 && !replaced) {
						replaced = true;
						writeLock(lockPath, freshHolder);
					}
					return false;
				}
				return true;
			},
			readProcessStartTime: () => undefined,
		});
		assert.equal(replaced, true);
		assert.equal(result.ok, false);
		if (result.ok) return;
		assert.equal(result.reason, "held");
		if (result.reason !== "held") return;
		assert.equal(result.holder.token, "fresh-token");
		const onDisk = JSON.parse(readFileSync(lockPath, "utf8")) as SessionLockHolder;
		assert.equal(onDisk.token, "fresh-token");
		assert.deepEqual(
			readdirSync(dir).filter((name) => name.includes(".stale-")),
			[],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("two concurrent child processes acquire only one lock", async () => {
	const { dir, sessionFile } = fixture();
	try {
		const moduleUrl = pathToFileURL(fileURLToPath(new URL("../src/session-lock.ts", import.meta.url))).href;
		const script = `
import { acquireSessionWriteLock } from ${JSON.stringify(moduleUrl)};
const sessionFile = process.env.TEST_SESSION_FILE;
const sessionId = process.env.TEST_SESSION_ID;
const result = acquireSessionWriteLock({ sessionFile, sessionId, readProcessStartTime: () => undefined });
const payload = result.ok
  ? { ok: true, token: result.lease.token, pid: result.lease.holder.pid }
  : { ok: false, reason: result.reason, holder: result.reason === "held" ? result.holder : undefined };
console.log("RESULT:" + JSON.stringify(payload));
if (result.ok) {
  setTimeout(() => { result.lease.release(); process.exit(0); }, 500);
} else {
  process.exit(0);
}
`;
		const runChild = (): Promise<{ code: number | null; stdout: string; stderr: string }> =>
			new Promise((resolveRun) => {
				const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
					env: {
						...process.env,
						TEST_SESSION_FILE: sessionFile,
						TEST_SESSION_ID: "s-concurrent",
						NODE_NO_WARNINGS: "1",
					},
				});
				let stdout = "";
				let stderr = "";
				child.stdout.on("data", (chunk) => {
					stdout += String(chunk);
				});
				child.stderr.on("data", (chunk) => {
					stderr += String(chunk);
				});
				child.on("close", (code) => resolveRun({ code, stdout, stderr }));
			});

		const [a, b] = await Promise.all([runChild(), runChild()]);
		assert.equal(a.code, 0, a.stderr);
		assert.equal(b.code, 0, b.stderr);
		const parse = (stdout: string): Record<string, unknown> => {
			const line = stdout.split("\n").find((entry) => entry.startsWith("RESULT:"));
			assert.ok(line, `missing RESULT line in ${JSON.stringify(stdout)}`);
			return JSON.parse(line.slice("RESULT:".length)) as Record<string, unknown>;
		};
		const outcomes = [parse(a.stdout), parse(b.stdout)];
		const winners = outcomes.filter((entry) => entry.ok === true);
		const losers = outcomes.filter((entry) => entry.ok === false);
		assert.equal(winners.length, 1, JSON.stringify(outcomes));
		assert.equal(losers.length, 1, JSON.stringify(outcomes));
		assert.equal(losers[0]!.reason, "held");
		assert.equal((losers[0]!.holder as SessionLockHolder).token, winners[0]!.token);
		assert.equal(existsSync(`${sessionFile}.lock`), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("default Linux process start time and liveness keep live lock active", () => {
	const { dir, sessionFile, lockPath } = fixture();
	try {
		const acquired = acquireSessionWriteLock({ sessionFile, sessionId: "s1" });
		assert.equal(acquired.ok, true);
		if (!acquired.ok) return;
		if (process.platform === "linux") {
			assert.match(acquired.lease.holder.processStartTime ?? "", /^\d+$/);
		}
		const inspected = inspectSessionWriteLock(lockPath);
		assert.equal(inspected.state, "active");
		assert.equal(acquired.lease.verify(), true);
		acquired.lease.release();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
