import { test } from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers.mjs";

const serviceMod = await loadTs("src/service.ts");

test("service save-content wrappers delegate to gateway and fail when gateway lacks methods", async () => {
  const calls = [];
  const gateway = {
    async readProject() { return {}; },
    async appendContextEntry(...args) { calls.push(["appendContextEntry", ...args]); return { ok: true }; },
    async updateContextOverview(...args) { calls.push(["updateContextOverview", ...args]); return { ok: true }; },
    async statePatch(...args) { calls.push(["statePatch", ...args]); return { ok: true }; },
    async stateAddDecision(...args) { calls.push(["stateAddDecision", ...args]); return { ok: true }; },
    async stateSetOpenQuestions(...args) { calls.push(["stateSetOpenQuestions", ...args]); return { ok: true }; },
    async stateSetPendingTodos(...args) { calls.push(["stateSetPendingTodos", ...args]); return { ok: true }; },
    async stateRecordSession(...args) { calls.push(["stateRecordSession", ...args]); return { ok: true }; },
    async addResult(...args) { calls.push(["addResult", ...args]); return { ok: true }; },
    async addDeficiency(...args) { calls.push(["addDeficiency", ...args]); return { ok: true }; },
    async recordContentReview(...args) { calls.push(["recordContentReview", ...args]); return { ok: true }; },
    async closePlan(...args) { calls.push(["closePlan", ...args]); return { ok: true }; },
  };
  const service = serviceMod.createWorkflowService(gateway);
  await service.appendContextEntry("/p", "04", "04-03", "entry");
  await service.updateContextOverview("/p", "overview");
  await service.statePatch("/p", [{ field: "Status", value: "Researching" }]);
  await service.stateAddDecision("/p", { summary: "s" });
  await service.stateSetOpenQuestions("/p", ["q"]);
  await service.stateSetPendingTodos("/p", ["t"]);
  await service.stateRecordSession("/p", { stoppedAt: "saved" });
  await service.addResult("/p", { id: "R1", description: "d" });
  await service.addDeficiency("/p", { symptom: "s", expected: "e", actual: "a", evidence: "ev" });
  await service.recordContentReview("/p", "04", "04-03", { status: "pass", reviewer: "r" });
  await service.closePlan("/p", "04", "04-03", { summaryTitle: "t", summaryMd: "m" });
  assert.deepEqual(calls.map((c) => c[0]), [
    "appendContextEntry", "updateContextOverview", "statePatch", "stateAddDecision",
    "stateSetOpenQuestions", "stateSetPendingTodos", "stateRecordSession", "addResult",
    "addDeficiency", "recordContentReview", "closePlan",
  ]);
  assert.deepEqual(calls[0], ["appendContextEntry", "/p", "04", "04-03", "entry"]);
  assert.deepEqual(calls[9], ["recordContentReview", "/p", "04", "04-03", { status: "pass", reviewer: "r" }]);

  const bare = serviceMod.createWorkflowService({ async readProject() { return {}; } });
  for (const fn of [
    () => bare.appendContextEntry("/p", "04", "04-03", "e"),
    () => bare.recordContentReview("/p", "04", "04-03", {}),
    () => bare.closePlan("/p", "04", "04-03", {}),
  ]) {
    await assert.rejects(fn, (e) => e.code === "ENGINE_UNAVAILABLE");
  }
});

import path from "node:path";
import { makeFixture, cleanupFixture } from "./helpers.mjs";

const saveContentMod = await loadTs("src/save-content.ts");
const receiptsMod = await loadTs("src/receipts.ts");
const wfPreflight = await loadTs(
  "src/workflow-preflight.mjs",
);

const completeT6 = wfPreflight.buildSaveWorkPreflight({
  branchEntries: [],
  startSeq: 0,
  readback: { ok: true, dirty: false },
});

function makeSaveContentFakeGateway(options = {}) {
  const calls = [];
  let dirty = true;
  let revision = 3;
  const state = { position: { current_phase: "04", current_plan: "04-03" }, open_questions: [] };
  const session = () => ({ dirty, revision, last_saved_revision: 0 });
  const gateway = {
    async readProject() { return {}; },
    async readResume(cwd, phase) {
      calls.push(["readResume", phase]);
      return {
        phase_found: true,
        phase_number: "04",
        phase_dir: "PhysGo/phases/04-demo",
        phase_status: { session: session() },
        mode: "standard",
        position: { current_phase: "04", current_plan: "04-03" },
      };
    },
    async readStateValidate() {
      return { valid: true, diverged: false, mirror_sync_pending: false, issues: [], divergences: [] };
    },
    async readState() { return state; },
    async statePatch(cwd, pairs) { calls.push(["statePatch", pairs]); return options.failStep === "state_patch" ? { ok: false, error_code: "state_patch_failed", error: "rejected" } : { ok: true, written: true, updated: pairs.map((p) => p.field) }; },
    async stateAddDecision(cwd, input) { calls.push(["stateAddDecision", input]); return { ok: true, written: true }; },
    async addResult(cwd, input) { calls.push(["addResult", input]); return { ok: true, written: true }; },
    async stateSetOpenQuestions(cwd, items) { calls.push(["stateSetOpenQuestions", items]); return { ok: true, written: true }; },
    async stateSetPendingTodos(cwd, items) { calls.push(["stateSetPendingTodos", items]); return { ok: true, written: true }; },
    async stateRecordSession(cwd, input) { calls.push(["stateRecordSession", input]); return { ok: true, written: true }; },
    async appendContextEntry(cwd, phase, plan, entry) { calls.push(["appendContextEntry", phase, plan, entry]); return { ok: true, appended: true }; },
    async updateContextOverview(cwd, text) { calls.push(["updateContextOverview", text]); return { ok: true, updated: true }; },
    async addDeficiency(cwd, input) {
      calls.push(["addDeficiency", input]);
      return options.failStep === "add_deficiency" ? { ok: false, error_code: "deficiency_rejected", error: "bad deficiency" } : { ok: true, written: true };
    },
    async writeAssessmentPayload(cwd, phase, plan, input) { calls.push(["writeAssessmentPayload", phase, plan, input]); return { ok: true, written: true }; },
    async closePlan(cwd, phase, plan, input) { calls.push(["closePlan", phase, plan, input]); return { ok: true, written: true }; },
    async clearDirty(cwd, phase, expected) {
      calls.push(["clearDirty", phase, expected]);
      if (options.failStep === "clear_dirty") return { written: false, error_code: "revision_conflict", error: "conflict" };
      if (expected !== revision) return { written: false, error_code: "revision_conflict", error: "stale" };
      dirty = false;
      revision += 1;
      return { written: true, dirty: false, last_saved_revision: 1, revision };
    },
  };
  return { gateway, calls };
}

function planInput(overrides = {}) {
  return {
    phase: "04",
    focusPlan: "04-03",
    preconditions: { phaseRevision: 3, dirty: true },
    state: {
      patches: [{ field: "Last Activity Description", value: "save content test" }],
      decisions: [{ phase: "04", summary: "choose A" }],
      results: [{ id: "RES-01", description: "result", phase: "04" }],
      openQuestions: ["q1"],
      pendingTodos: ["t1"],
      recordSession: { stoppedAt: "Saved at 2026-12-25" },
    },
    context: {
      entries: [{ phase: "04", plan: "04-03", entry: "context entry" }],
      overview: "overview text",
    },
    deficiencies: [{ symptom: "s", expected: "e", actual: "a", evidence: "ev", phase: "04", plan: "04-03" }],
    assessments: [{ phase: "04", plan: "04-03", status: "pass", source: "ai-assisted", evidence: ["ev"] }],
    close: [{ phase: "04", plan: "04-03", summaryTitle: "Summary", summaryMd: "结果\n证据\n验证\n限制" }],
    clearDirty: true,
    ...overrides,
  };
}

test("service.commitSaveContent executes ordered steps, persists receipt, replays idempotently", async () => {
  const fx = makeFixture("save-content-svc-");
  try {
    const store = receiptsMod.createReceiptStore({ agentDir: fx.agent });
    const { gateway, calls } = makeSaveContentFakeGateway();
    const service = serviceMod.createWorkflowService(gateway, { receiptStore: store });
    const plan = saveContentMod.buildSaveContentPlan(planInput()).value;
    const result = await service.commitSaveContent(fx.workspace, { plan, approved: true, t6: completeT6, now: "2026-12-25T00:00:00Z" });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.status, "committed");
    assert.equal(result.idempotent, false);
    assert.equal(result.receipt.kind, "save_content_operation_receipt");
    assert.equal(result.receipt.steps.length, 12);
    assert.ok(result.receipt.steps.every((s) => s.status === "committed"));
    assert.equal(result.receipt.semanticAcceptance.status, "not_evaluated");
    assert.equal(result.receipt.readback.dirty, false);
    assert.equal(result.receipt.readback.revision, 4);
    assert.deepEqual(calls.map((c) => c[0]), [
      "readResume", "statePatch", "stateAddDecision", "addResult",
      "stateSetOpenQuestions", "stateSetPendingTodos", "stateRecordSession",
      "appendContextEntry", "updateContextOverview", "addDeficiency",
      "writeAssessmentPayload", "closePlan", "readResume", "clearDirty",
      "readResume",
    ]);
    const stored = await store.getReceipt(fx.workspace, result.opId);
    assert.equal(stored.status, "committed");
    const callCount = calls.length;
    const replay = await service.commitSaveContent(fx.workspace, { plan, approved: true, t6: completeT6 });
    assert.equal(replay.ok, true);
    assert.equal(replay.idempotent, true);
    assert.equal(calls.length, callCount, "idempotent replay must not call engine");
  } finally {
    cleanupFixture(fx);
  }
});

test("service.commitSaveContent rejects unapproved/T6-incomplete/stale/tampered plans with zero writes", async () => {
  const fx = makeFixture("save-content-svc-reject-");
  try {
    const store = receiptsMod.createReceiptStore({ agentDir: fx.agent });
    const { gateway, calls } = makeSaveContentFakeGateway();
    const service = serviceMod.createWorkflowService(gateway, { receiptStore: store });
    const plan = saveContentMod.buildSaveContentPlan(planInput()).value;
    const unapproved = await service.commitSaveContent(fx.workspace, { plan, approved: false, t6: completeT6 });
    assert.equal(unapproved.error.code, "APPROVAL_REQUIRED");
    const noT6 = await service.commitSaveContent(fx.workspace, { plan, approved: true, t6: undefined });
    assert.equal(noT6.error.code, "T6_INCOMPLETE");
    const tampered = { ...plan, state: { ...plan.state, openQuestions: ["changed"] } };
    const bad = await service.commitSaveContent(fx.workspace, { plan: tampered, approved: true, t6: completeT6 });
    assert.equal(bad.error.code, "INVALID_PLAN");
    const stalePlan = saveContentMod.buildSaveContentPlan(planInput({ preconditions: { phaseRevision: 2, dirty: true } })).value;
    const stale = await service.commitSaveContent(fx.workspace, { plan: stalePlan, approved: true, t6: completeT6 });
    assert.equal(stale.error.code, "REVISION_CONFLICT");
    assert.equal(calls.filter((c) => !["readResume"].includes(c[0])).length, 0);
  } finally {
    cleanupFixture(fx);
  }
});

test("service.commitSaveContent reports failed on first rejection and unknown on partial failure, blocking new ops", async () => {
  const fx = makeFixture("save-content-svc-partial-");
  try {
    const store1 = receiptsMod.createReceiptStore({ agentDir: fx.agent });
    const failFirst = makeSaveContentFakeGateway({ failStep: "state_patch" });
    const service1 = serviceMod.createWorkflowService(failFirst.gateway, { receiptStore: store1 });
    const planA = saveContentMod.buildSaveContentPlan(planInput({ preconditions: { phaseRevision: 3, dirty: true } })).value;
    const first = await service1.commitSaveContent(fx.workspace, { plan: planA, approved: true, t6: completeT6 });
    assert.equal(first.ok, false);
    assert.equal(first.status, "failed");
    assert.equal(first.needsReconcile, false);
    assert.equal(first.receipt.steps[0].status, "failed");

    // Fresh fixture/agent dir for partial failure so active receipt state is isolated.
    const fx2 = makeFixture("save-content-svc-partial2-");
    try {
      const store2 = receiptsMod.createReceiptStore({ agentDir: fx2.agent });
      const failSecond = makeSaveContentFakeGateway({ failStep: "add_deficiency" });
      const service2 = serviceMod.createWorkflowService(failSecond.gateway, { receiptStore: store2 });
      const planB = saveContentMod.buildSaveContentPlan(planInput({ preconditions: { phaseRevision: 3, dirty: true } })).value;
      const partial = await service2.commitSaveContent(fx2.workspace, { plan: planB, approved: true, t6: completeT6 });
      assert.equal(partial.ok, false);
      assert.equal(partial.status, "unknown");
      assert.equal(partial.needsReconcile, true);
      assert.equal(partial.receipt.steps.find((s) => s.id === "deficiency:0").status, "unknown");
      assert.equal(partial.receipt.activeOpId, undefined);
      const active = await store2.readLedger(fx2.workspace);
      assert.equal(active.activeOpId, partial.opId);
      // New plan after partial failure is blocked by active unknown receipt.
      const planC = saveContentMod.buildSaveContentPlan(planInput({ preconditions: { phaseRevision: 3, dirty: true }, state: { patches: [{ field: "Status", value: "Researching" }] } })).value;
      const blocked = await service2.commitSaveContent(fx2.workspace, { plan: planC, approved: true, t6: completeT6 });
      assert.equal(blocked.error.code, "ACTIVE_OPERATION_EXISTS");
    } finally {
      cleanupFixture(fx2);
    }
  } finally {
    cleanupFixture(fx);
  }
});
