import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadTs, makeFixture, cleanupFixture } from "./helpers.mjs";

const receiptsMod = await loadTs("src/receipts.ts");
const save = await loadTs("src/save.ts");

function minimalReceipt(opId, status = "pending") {
  return {
    schemaVersion: 1,
    kind: "save_operation_receipt",
    opId,
    status,
    createdAt: "2026-12-24T00:00:00Z",
    updatedAt: "2026-12-24T00:00:00Z",
  };
}

test("receipt store persists per-project ledger under isolated agentDir with generation and activeOpId", async () => {
  const fx = makeFixture("receipts-");
  try {
    const store = receiptsMod.createReceiptStore({ agentDir: fx.agent });
    const projectRoot = fx.workspace;
    const empty = await store.readLedger(projectRoot);
    assert.equal(empty.generation, 0);
    assert.equal(empty.activeOpId, null);
    assert.deepEqual(empty.operations, {});
    assert.equal(await store.getReceipt(projectRoot, "save-op-1"), null);

    await store.withLedger(projectRoot, async (ledger) => {
      ledger.generation = 1;
      ledger.operations["save-op-1"] = minimalReceipt("save-op-1");
      ledger.activeOpId = "save-op-1";
      return { write: true, value: "wrote" };
    });
    const receipt = await store.getReceipt(projectRoot, "save-op-1");
    assert.equal(receipt.opId, "save-op-1");
    assert.equal(receipt.status, "pending");
    const ledgerFile = path.join(
      fx.agent,
      receiptsMod.RECEIPT_DIR_NAME,
      `${receiptsMod.projectKeyFor(projectRoot)}.json`,
    );
    assert.equal(existsSync(ledgerFile), true);
    assert.deepEqual(readdirSync(fx.workspace), []);
    const listed = await store.listReceipts(projectRoot);
    assert.equal(listed.length, 1);

    // write:false must not persist mutations
    await store.withLedger(projectRoot, async (ledger) => {
      ledger.generation = 99;
      return { write: false, value: null };
    });
    assert.equal((await store.readLedger(projectRoot)).generation, 1);

    await assert.rejects(() => store.getReceipt(projectRoot, "../bad"), (e) => e.code === "INVALID_OPERATION_ID");
  } finally {
    cleanupFixture(fx);
  }
});

test("receipt store serializes concurrent ledger mutations with a file lock", async () => {
  const fx = makeFixture("receipts-lock-");
  try {
    const store = receiptsMod.createReceiptStore({ agentDir: fx.agent, lockTimeoutMs: 2000 });
    const projectRoot = fx.workspace;
    await Promise.all(
      Array.from({ length: 5 }, () =>
        store.withLedger(projectRoot, async (ledger) => {
          const current = ledger.generation;
          await new Promise((resolve) => setTimeout(resolve, 10));
          ledger.generation = current + 1;
          return { write: true, value: true };
        }),
      ),
    );
    assert.equal((await store.readLedger(projectRoot)).generation, 5);
    const locksDir = path.join(fx.agent, receiptsMod.RECEIPT_DIR_NAME, "locks");
    assert.deepEqual(readdirSync(locksDir), []);

    // An active foreign lock blocks fail-closed after timeout.
    mkdirSync(locksDir, { recursive: true });
    const lockPath = path.join(locksDir, `${receiptsMod.projectKeyFor(projectRoot)}.lock`);
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    const shortStore = receiptsMod.createReceiptStore({
      agentDir: fx.agent,
      lockTimeoutMs: 60,
      lockStaleMs: 60_000,
    });
    await assert.rejects(
      () => shortStore.withLedger(projectRoot, async () => ({ write: false })),
      (e) => e.code === "RECEIPT_LOCKED",
    );
  } finally {
    cleanupFixture(fx);
  }
});

test("receipt store fails closed on corrupt ledger without overwriting it", async () => {
  const fx = makeFixture("receipts-corrupt-");
  try {
    const store = receiptsMod.createReceiptStore({ agentDir: fx.agent });
    const projectRoot = fx.workspace;
    const dir = path.join(fx.agent, receiptsMod.RECEIPT_DIR_NAME);
    mkdirSync(dir, { recursive: true });
    const ledgerFile = path.join(dir, `${receiptsMod.projectKeyFor(projectRoot)}.json`);
    writeFileSync(ledgerFile, "{not-json", "utf8");
    await assert.rejects(
      () => store.getReceipt(projectRoot, "save-op-1"),
      (e) => e.code === "RECEIPT_LEDGER_CORRUPT",
    );
    await assert.rejects(
      () =>
        store.withLedger(projectRoot, async (ledger) => {
          ledger.generation = 5;
          return { write: true };
        }),
      (e) => e.code === "RECEIPT_LEDGER_CORRUPT",
    );
    assert.equal(readFileSync(ledgerFile, "utf8"), "{not-json");
  } finally {
    cleanupFixture(fx);
  }
});

test("projectKeyFor is path-normalized and requires a project root", () => {
  assert.equal(receiptsMod.projectKeyFor("/a/b/"), receiptsMod.projectKeyFor("/a/b"));
  assert.notEqual(receiptsMod.projectKeyFor("/a/b"), receiptsMod.projectKeyFor("/a/c"));
  assert.throws(() => receiptsMod.projectKeyFor(""), (e) => e.code === "INVALID_PROJECT_ROOT");
  assert.equal(typeof save.buildSavePlan, "function");
});
