import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { getCompactionLockPath } from "@physgo/compaction";
import { createCompactionLockPort } from "../src/compaction-lock.ts";

const TEST_ROOT = fileURLToPath(new URL(`../../../.tmp/cli-compaction-lock-tests-${process.pid}/`, import.meta.url));
after(() => rmSync(TEST_ROOT, { recursive: true, force: true }));

function fixture() {
	mkdirSync(TEST_ROOT, { recursive: true });
	const agentDir = mkdtempSync(join(TEST_ROOT, "agent-"));
	return { agentDir, lockPath: getCompactionLockPath(agentDir) };
}
const context = { sessionId: "session-1", generation: 1, cwd: "/tmp/workspace", reason: "manual" as const };

test("compaction lock port acquires/releases and fails closed on busy/corrupt/held locks", async () => {
	const { agentDir, lockPath } = fixture();
	try {
		assert.throws(() => createCompactionLockPort(" "), /agentDir is required/);
		const port = createCompactionLockPort(agentDir);
		await port.acquire(context);
		assert.equal(existsSync(lockPath), true);
		await assert.rejects(async () => await port.acquire(context), /LOCK_FAILED.*already-held/);
		const contender = createCompactionLockPort(agentDir);
		await assert.rejects(async () => await contender.acquire(context), /LOCK_FAILED.*busy/);
		await port.release(context);
		assert.equal(existsSync(lockPath), false);
		await contender.acquire(context);
		await contender.release(context);
		assert.equal(existsSync(lockPath), false);

		// Corrupt existing lock: fail closed without deleting it.
		writeFileSync(lockPath, "{not-json", "utf8");
		await assert.rejects(async () => await createCompactionLockPort(agentDir).acquire(context), /LOCK_FAILED/);
		assert.equal(existsSync(lockPath), true);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

test("compaction lock port surfaces release ownership failures and leaves foreign lock in place", async () => {
	const { agentDir, lockPath } = fixture();
	try {
		const port = createCompactionLockPort(agentDir);
		await port.acquire(context);
		const original = JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, unknown>;
		writeFileSync(lockPath, JSON.stringify({ ...original, token: "replaced-token" }), "utf8");
		await assert.rejects(async () => await port.release(context), /RELEASE_FAILED.*token-mismatch/);
		assert.equal(existsSync(lockPath), true);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});
