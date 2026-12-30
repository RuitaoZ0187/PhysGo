import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadTs, makeFixture, cleanupFixture } from "./helpers.mjs";

const serviceMod = await loadTs("src/service.ts");
const receiptsMod = await loadTs("src/receipts.ts");
const wfPreflight = await loadTs(
  "src/workflow-preflight.mjs",
);

const completeT6 = wfPreflight.buildSaveWorkPreflight({
  branchEntries: [],
  startSeq: 0,
  readback: { ok: true, dirty: false },
});
assert.equal(completeT6.complete, true);
assert.equal(completeT6.closure.allowed, true);

function makeSaveGateway(config = {}) {
  const calls = [];
  const state = {
    phase: "04",
    dirty: config.dirty ?? true,
    revision: config.revision ?? 3,
    validate: {
      valid: true,
      diverged: false,
      mirror_sync_pending: false,
      issues: [],
      divergences: [],
    },
    statePayload: { position: { current_phase: "04" }, state_revision: 0 },
  };
  let clearHandler =
    config.onClearDirty ??
    ((expectedRevision) => {
      if (state.revision !== expectedRevision) {
        return {
          written: false,
          error_code: "revision_conflict",
          error: `revision mismatch: expected ${expectedRevision}, current ${state.revision}`,
          blockers: ["revision_conflict"],
        };
      }
      state.dirty = false;
      state.revision += 1;
      return { written: true, dirty: false, revision: state.revision, last_saved_revision: 1 };
    });

  const gateway = {
    async readProject() {
      calls.push({ op: "project" });
      return { project_root: "/synthetic/proj", phases: [] };
    },
    async readResume(cwd, phase) {
      calls.push({ op: "resume", phase });
      return {
        schema_version: 1,
        state_exists: true,
        state_json_valid: true,
        project_root: "/synthetic/proj",
        project_name: "Synthetic",
        mode: "standard",
        phase_query: state.phase,
        phase_found: true,
        phase_dir: "PhysGo/phases/04-demo",
        phase_number: state.phase,
        position: { current_phase: state.phase, current_plan: "04-01", status: "Researching" },
        phase_status: {
          plans: {},
          session: {
            dirty: state.dirty,
            revision: state.revision,
            last_saved_revision: 0,
          },
        },
      };
    },
    async readStateValidate() {
      calls.push({ op: "validate" });
      return { ...state.validate };
    },
    async readState() {
      calls.push({ op: "state" });
      return state.statePayload;
    },
    async clearDirty(cwd, phase, expectedRevision) {
      calls.push({ op: "clearDirty", phase, expectedRevision });
      return clearHandler(expectedRevision, state);
    },
  };
  return {
    gateway,
    calls,
    state,
    setClearHandler(handler) {
      clearHandler = handler;
    },
    clearCalls() {
      return calls.filter((c) => c.op === "clearDirty");
    },
  };
}

function makeService(fx, gateway) {
  const store = receiptsMod.createReceiptStore({ agentDir: fx.agent });
  return {
    store,
    service: serviceMod.createWorkflowService(gateway, { receiptStore: store }),
  };
}

test("service.savePlan builds a read-only ready plan with complete T6 and no write calls", async () => {
  const fx = makeFixture("svc-plan-");
  try {
    const g = makeSaveGateway();
    const { service } = makeService(fx, g.gateway);
    const plan = await service.savePlan(fx.workspace, {
      t6: completeT6,
      opId: "save-plan-1",
      sessionBinding: { sessionId: "sess-1" },
      now: "2026-12-24T00:00:00Z",
    });
    assert.equal(plan.kind, "save_plan");
    assert.equal(plan.readOnly, true);
    assert.equal(plan.readyToCommit, true);
    assert.equal(plan.opId, "save-plan-1");
    assert.equal(plan.preconditions.phaseRevision, 3);
    assert.equal(plan.preconditions.dirty, true);
    assert.equal(plan.deliveryCoverage.status, "complete");
    assert.equal(plan.semanticAcceptance.status, "not_evaluated");
    assert.equal(g.clearCalls().length, 0);
    assert.deepEqual(
      g.calls.map((c) => c.op),
      ["resume", "validate", "state"],
    );
  } finally {
    cleanupFixture(fx);
  }
});

test("service.commitSave requires explicit approval and a ready plan; failures write nothing", async () => {
  const fx = makeFixture("svc-gate-");
  try {
    const g = makeSaveGateway();
    const { service, store } = makeService(fx, g.gateway);
    const plan = await service.savePlan(fx.workspace, { t6: completeT6, opId: "save-gate-1" });

    const noApproval = await service.commitSave(fx.workspace, { plan });
    assert.equal(noApproval.ok, false);
    assert.equal(noApproval.error.code, "APPROVAL_REQUIRED");

    const notReadyPlan = await service.savePlan(fx.workspace, { opId: "save-gate-2" });
    assert.equal(notReadyPlan.readyToCommit, false);
    const notReady = await service.commitSave(fx.workspace, {
      plan: notReadyPlan,
      approved: true,
    });
    assert.equal(notReady.ok, false);
    assert.equal(notReady.error.code, "PLAN_NOT_READY");

    const invalidOp = await service.commitSave(fx.workspace, {
      plan,
      approved: true,
      opId: "../bad",
    });
    assert.equal(invalidOp.ok, false);
    assert.equal(invalidOp.error.code, "INVALID_OPERATION_ID");

    assert.equal(g.clearCalls().length, 0);
    assert.deepEqual(await store.listReceipts(fx.workspace), []);
  } finally {
    cleanupFixture(fx);
  }
});

test("service.commitSave happy path commits, reads back, persists receipt, and replays idempotently", async () => {
  const fx = makeFixture("svc-commit-");
  try {
    const g = makeSaveGateway();
    const { service, store } = makeService(fx, g.gateway);
    const plan = await service.savePlan(fx.workspace, {
      t6: completeT6,
      opId: "save-happy-1",
      now: "2026-12-24T00:00:00Z",
    });
    const result = await service.commitSave(fx.workspace, {
      plan,
      approved: true,
      now: "2026-12-24T00:01:00Z",
    });
    assert.equal(result.ok, true);
    assert.equal(result.status, "committed");
    assert.equal(result.idempotent, false);
    assert.equal(result.receipt.status, "committed");
    assert.equal(result.receipt.stateTransaction.status, "committed");
    assert.equal(result.receipt.stateTransaction.committedRevision, 4);
    assert.equal(result.receipt.stateTransaction.dirtyAfter, false);
    assert.equal(result.receipt.deliveryCoverage.status, "complete");
    assert.equal(result.receipt.semanticAcceptance.status, "not_evaluated");
    assert.equal(result.receipt.semanticAcceptance.evaluatedByHarness, false);
    assert.equal(result.receipt.readback.ok, true);
    assert.equal(result.receipt.readback.dirty, false);
    assert.equal(result.receipt.readback.revision, 4);
    assert.equal(g.clearCalls().length, 1);
    assert.deepEqual(g.clearCalls()[0], { op: "clearDirty", phase: "04", expectedRevision: 3 });
    assert.equal(g.state.dirty, false);
    assert.equal(g.state.revision, 4);
    assert.equal((await store.getReceipt(fx.workspace, "save-happy-1")).status, "committed");
    assert.equal((await store.listReceipts(fx.workspace)).length, 1);

    const replay = await service.commitSave(fx.workspace, {
      plan,
      approved: true,
      now: "2026-12-24T00:02:00Z",
    });
    assert.equal(replay.ok, true);
    assert.equal(replay.status, "committed");
    assert.equal(replay.idempotent, true);
    assert.equal(g.clearCalls().length, 1);
    assert.equal(g.state.revision, 4);
  } finally {
    cleanupFixture(fx);
  }
});

test("service.commitSave rejects stale plan revision/digest/state and never calls engine write", async () => {
  const fx = makeFixture("svc-stale-");
  try {
    const g = makeSaveGateway();
    const { service, store } = makeService(fx, g.gateway);
    const plan = await service.savePlan(fx.workspace, { t6: completeT6, opId: "save-stale-1" });
    g.state.revision = 4;
    const stale = await service.commitSave(fx.workspace, { plan, approved: true });
    assert.equal(stale.ok, false);
    assert.equal(stale.error.code, "REVISION_CONFLICT");
    assert.equal(g.clearCalls().length, 0);
    assert.deepEqual(await store.listReceipts(fx.workspace), []);

    g.state.revision = 3;
    const plan2 = await service.savePlan(fx.workspace, { t6: completeT6, opId: "save-stale-2" });
    g.state.validate = { valid: false, diverged: true, mirror_sync_pending: false };
    const invalid = await service.commitSave(fx.workspace, { plan: plan2, approved: true });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error.code, "STATE_INVALID");
    assert.equal(g.clearCalls().length, 0);
  } finally {
    cleanupFixture(fx);
  }
});

test("service.commitSave records engine CAS rejection as failed and does not retry same opId", async () => {
  const fx = makeFixture("svc-fail-");
  try {
    const g = makeSaveGateway({
      onClearDirty: () => ({
        written: false,
        error_code: "revision_conflict",
        error: "revision mismatch: expected 3, current 4",
        blockers: ["revision_conflict"],
      }),
    });
    const { service, store } = makeService(fx, g.gateway);
    const plan = await service.savePlan(fx.workspace, { t6: completeT6, opId: "save-fail-1" });
    const first = await service.commitSave(fx.workspace, { plan, approved: true });
    assert.equal(first.ok, false);
    assert.equal(first.status, "failed");
    assert.equal(first.idempotent, false);
    assert.equal(first.receipt.status, "failed");
    assert.equal(first.receipt.stateTransaction.status, "failed");
    assert.equal(first.receipt.error.code, "revision_conflict");
    assert.equal(first.receipt.steps[0].result.errorCode, "revision_conflict");
    assert.equal(g.clearCalls().length, 1);

    const replay = await service.commitSave(fx.workspace, { plan, approved: true });
    assert.equal(replay.ok, false);
    assert.equal(replay.status, "failed");
    assert.equal(replay.idempotent, true);
    assert.equal(g.clearCalls().length, 1);
    assert.equal((await store.getReceipt(fx.workspace, "save-fail-1")).status, "failed");
  } finally {
    cleanupFixture(fx);
  }
});

test("service.commitSave unknown result blocks new ops and reconcile resolves from readback", async () => {
  const fx = makeFixture("svc-unknown-");
  try {
    const g = makeSaveGateway({
      onClearDirty: () => {
        const error = new Error("clear_dirty timed out");
        error.code = "WRITE_RESULT_UNKNOWN";
        throw error;
      },
    });
    const { service } = makeService(fx, g.gateway);
    const plan = await service.savePlan(fx.workspace, { t6: completeT6, opId: "save-unknown-1" });
    const first = await service.commitSave(fx.workspace, { plan, approved: true });
    assert.equal(first.ok, false);
    assert.equal(first.status, "unknown");
    assert.equal(first.needsReconcile, true);
    assert.equal(first.receipt.status, "unknown");
    assert.equal(first.receipt.stateTransaction.status, "unknown");
    assert.equal(first.receipt.error.code, "WRITE_RESULT_UNKNOWN");
    assert.equal(g.clearCalls().length, 1);

    const replay = await service.commitSave(fx.workspace, { plan, approved: true });
    assert.equal(replay.status, "unknown");
    assert.equal(replay.idempotent, true);
    assert.equal(replay.needsReconcile, true);
    assert.equal(g.clearCalls().length, 1);

    const other = await service.savePlan(fx.workspace, { t6: completeT6, opId: "save-unknown-2" });
    const blocked = await service.commitSave(fx.workspace, { plan: other, approved: true });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error.code, "OPERATION_UNKNOWN");
    assert.equal(g.clearCalls().length, 1);

    // readback shows unchanged dirty/revision -> safely reconciled as failed (not executed)
    const rec = await service.reconcileSave(fx.workspace, "save-unknown-1");
    assert.equal(rec.ok, true);
    assert.equal(rec.changed, true);
    assert.equal(rec.action, "failed");
    assert.equal(rec.receipt.status, "failed");
    assert.equal(rec.receipt.error.code, "RECONCILED_NOT_EXECUTED");
    assert.equal(rec.receipt.reconciled, true);
  } finally {
    cleanupFixture(fx);
  }
});

test("service reconcile marks committed when readback proves the write happened", async () => {
  const fx = makeFixture("svc-reconcile-");
  try {
    const g = makeSaveGateway({
      onClearDirty: (_expected, state) => {
        state.dirty = false;
        state.revision += 1;
        const error = new Error("ambiguous output");
        error.code = "WRITE_RESULT_UNKNOWN";
        throw error;
      },
    });
    const { service, store } = makeService(fx, g.gateway);
    const plan = await service.savePlan(fx.workspace, { t6: completeT6, opId: "save-recon-1" });
    const first = await service.commitSave(fx.workspace, { plan, approved: true });
    assert.equal(first.status, "unknown");
    assert.equal(g.state.dirty, false);
    assert.equal(g.state.revision, 4);

    const rec = await service.reconcileSave(fx.workspace, "save-recon-1");
    assert.equal(rec.ok, true);
    assert.equal(rec.changed, true);
    assert.equal(rec.action, "committed");
    assert.equal(rec.receipt.status, "committed");
    assert.equal(rec.receipt.reconciled, true);
    assert.equal(rec.receipt.stateTransaction.committedRevision, 4);
    assert.equal((await store.getReceipt(fx.workspace, "save-recon-1")).status, "committed");

    const again = await service.reconcileSave(fx.workspace, "save-recon-1");
    assert.equal(again.changed, false);
    assert.equal(again.action, "terminal");
  } finally {
    cleanupFixture(fx);
  }
});

test("service.commitSave marks readback mismatch as unknown (no false committed)", async () => {
  const fx = makeFixture("svc-readback-");
  try {
    const g = makeSaveGateway({
      onClearDirty: () => ({ written: true, dirty: false, revision: 4, last_saved_revision: 1 }),
    });
    const { service } = makeService(fx, g.gateway);
    const plan = await service.savePlan(fx.workspace, { t6: completeT6, opId: "save-mismatch-1" });
    const result = await service.commitSave(fx.workspace, { plan, approved: true });
    assert.equal(result.ok, false);
    assert.equal(result.status, "unknown");
    assert.equal(result.needsReconcile, true);
    assert.equal(result.receipt.status, "unknown");
    assert.equal(result.receipt.error.code, "READBACK_MISMATCH");
  } finally {
    cleanupFixture(fx);
  }
});

test("service without a receipt store still allows read-only savePlan but not commit", async () => {
  const fx = makeFixture("svc-nostore-");
  try {
    const g = makeSaveGateway();
    const service = serviceMod.createWorkflowService(g.gateway);
    const plan = await service.savePlan(fx.workspace, { t6: completeT6, opId: "save-nostore-1" });
    assert.equal(plan.readyToCommit, true);
    const result = await service.commitSave(fx.workspace, { plan, approved: true });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "RECEIPT_STORE_UNAVAILABLE");
    assert.equal(g.clearCalls().length, 0);
  } finally {
    cleanupFixture(fx);
  }
});
