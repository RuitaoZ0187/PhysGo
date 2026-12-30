import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadTs, PLUGIN_ROOT } from "./helpers.mjs";

const save = await loadTs("src/save.ts");

const resume = {
  schema_version: 1,
  state_exists: true,
  state_json_valid: true,
  project_root: "/synthetic/proj",
  project_name: "Synthetic",
  mode: "standard",
  phase_query: "04",
  phase_found: true,
  phase_dir: "PhysGo/phases/04-demo",
  phase_number: "04",
  position: { current_phase: "04", current_plan: "04-02", status: "Researching" },
  phase_status: {
    plans: {},
    session: { dirty: true, revision: 3, last_saved_revision: 0 },
  },
};
const stateValidation = { valid: true, diverged: false, mirror_sync_pending: false };
const statePayload = { position: { current_phase: "04" }, state_revision: 0 };
const completeT6 = {
  ok: true,
  kind: "save_work_preflight",
  complete: true,
  closure: { allowed: true, blockers: [] },
  candidateCounts: {
    total: 2,
    deliveries: 1,
    writeEvents: 1,
    uniqueWritePaths: 1,
    keyNumbers: 0,
    userMessages: 1,
  },
  dispositions: { allDisposed: true, unresolvedKeys: [], invalidKeys: [], unknownKeys: [] },
  readback: { performed: true, ok: true, dirty: false, errors: [] },
  writePaths: ["PhysGo/phases/04-demo/SUMMARY.md"],
  fileVerifications: [{ path: "PhysGo/phases/04-demo/SUMMARY.md", status: "ok" }],
  verificationFailures: [],
  candidates: [
    { key: "delivery:1", kind: "delivery", path: "PhysGo/phases/04-demo/SUMMARY.md", rawText: "SECRET_RAW" },
  ],
  rawCandidates: [{ secret: "SECRET_RAW" }],
};

test("buildSavePlan ready plan keeps state/delivery/semantic states separate and is deterministic", () => {
  const a = save.buildSavePlan({
    resume,
    stateValidation,
    statePayload,
    t6: completeT6,
    deliverables: ["PhysGo/phases/04-demo/SUMMARY.md"],
    now: "2026-12-24T00:00:00Z",
  });
  const b = save.buildSavePlan({
    resume,
    stateValidation,
    statePayload,
    t6: completeT6,
    deliverables: ["PhysGo/phases/04-demo/SUMMARY.md"],
    now: "2026-12-25T00:00:00Z",
  });
  assert.equal(a.kind, "save_plan");
  assert.equal(a.readOnly, true);
  assert.equal(a.requiresHumanApproval, true);
  assert.equal(a.readyToCommit, true);
  assert.deepEqual(a.blockers, []);
  assert.equal(a.phase, "04");
  assert.equal(a.preconditions.phaseRevision, 3);
  assert.equal(a.preconditions.dirty, true);
  assert.equal(a.preconditions.stateValid, true);
  assert.ok(a.preconditions.stateDigest);
  assert.deepEqual(a.t6.blockers, []);
  assert.equal(a.t6.complete, true);
  assert.equal(a.t6.closureAllowed, true);
  assert.equal(a.deliveryCoverage.status, "complete");
  assert.equal(a.deliveryCoverage.source, "t6_workflow_preflight");
  assert.equal(a.deliveryCoverage.items[0].covered, true);
  assert.equal(a.deliveryCoverage.semanticAcceptanceSeparate, true);
  assert.equal(a.semanticAcceptance.status, "not_evaluated");
  assert.equal(a.semanticAcceptance.authority, "user");
  assert.equal(a.semanticAcceptance.evaluatedByHarness, false);
  assert.equal(a.semanticAcceptance.autoAccepted, false);
  assert.deepEqual(a.steps.map((s) => [s.id, s.kind, s.status]), [["clear_dirty", "clear_dirty", "pending"]]);
  assert.equal(a.steps[0].requiresT6Complete, true);
  assert.equal(a.steps[0].requiresHumanApproval, true);
  assert.equal("suggestedOpId" in a, false);
  assert.match(a.opId, /^save-[0-9a-f]{16}$/);
  assert.equal(a.planHash, b.planHash);
  assert.equal(a.opId, b.opId);
  assert.notEqual(a.generatedAt, b.generatedAt);
  assert.equal(JSON.stringify(a).includes("SECRET_RAW"), false);
});

test("buildSavePlan blocks on missing/incomplete T6, dirty false, invalid state, and uncovered deliverables", () => {
  const missingT6 = save.buildSavePlan({ resume, stateValidation, statePayload });
  assert.equal(missingT6.readyToCommit, false);
  assert.ok(missingT6.blockers.some((b) => b.code === "t6_not_provided"));
  assert.equal(missingT6.deliveryCoverage.status, "not_checked");

  const incompleteT6 = save.buildSavePlan({
    resume,
    stateValidation,
    statePayload,
    t6: {
      ...completeT6,
      complete: false,
      closure: { allowed: false, blockers: [{ code: "readback-not-performed", detail: "x" }] },
      readback: { performed: false, ok: false, dirty: null, errors: [] },
    },
  });
  assert.equal(incompleteT6.readyToCommit, false);
  assert.ok(incompleteT6.blockers.some((b) => b.code === "t6_incomplete"));
  assert.equal(incompleteT6.deliveryCoverage.status, "partial");

  const closureNotAllowed = save.buildSavePlan({
    resume,
    stateValidation,
    statePayload,
    t6: { ...completeT6, closure: { allowed: false, blockers: [] } },
  });
  assert.ok(closureNotAllowed.blockers.some((b) => b.code === "t6_incomplete"));

  const cleanResume = {
    ...resume,
    phase_status: { ...resume.phase_status, session: { dirty: false, revision: 3 } },
  };
  const clean = save.buildSavePlan({ resume: cleanResume, stateValidation, statePayload, t6: completeT6 });
  assert.ok(clean.blockers.some((b) => b.code === "nothing_to_save"));

  const invalidState = save.buildSavePlan({
    resume,
    stateValidation: { valid: false, diverged: true, mirror_sync_pending: true },
    statePayload,
    t6: completeT6,
  });
  for (const code of ["state_invalid", "state_diverged", "mirror_sync_pending"]) {
    assert.ok(invalidState.blockers.some((b) => b.code === code), code);
  }

  const missingDigest = save.buildSavePlan({ resume, stateValidation, t6: completeT6 });
  assert.ok(missingDigest.blockers.some((b) => b.code === "state_digest_missing"));

  const uncovered = save.buildSavePlan({
    resume,
    stateValidation,
    statePayload,
    t6: completeT6,
    deliverables: [{ path: "PhysGo/phases/04-demo/OTHER.md", required: true }],
  });
  assert.equal(uncovered.readyToCommit, false);
  assert.equal(uncovered.deliveryCoverage.status, "partial");
  assert.ok(uncovered.blockers.some((b) => b.code === "deliverables_uncovered"));
});

test("buildSavePlan validates explicit opId and rejects invalid ones back to deterministic suggestion", () => {
  const base = { resume, stateValidation, statePayload, t6: completeT6 };
  const explicit = save.buildSavePlan({ ...base, opId: "save-custom-1" });
  assert.equal(explicit.opId, "save-custom-1");
  const invalid = save.buildSavePlan({ ...base, opId: "../escape" });
  assert.match(invalid.opId, /^save-[0-9a-f]{16}$/);
  assert.equal(save.isValidOperationId("a.b_c-1"), true);
  assert.equal(save.isValidOperationId("../x"), false);
  assert.equal(save.isValidOperationId(""), false);
  assert.equal(save.isValidOperationId("x".repeat(65)), false);
});

test("receipt lifecycle separates three states and never auto-accepts semantics", () => {
  const plan = save.buildSavePlan({
    resume,
    stateValidation,
    statePayload,
    t6: completeT6,
    opId: "save-op-1",
  });
  const pending = save.createPendingReceipt({
    plan,
    opId: "save-op-1",
    generation: 1,
    now: "2026-12-24T00:00:00Z",
    sessionBinding: { sessionId: "sess-1", leafId: "leaf-1" },
  });
  assert.equal(pending.status, "pending");
  assert.equal(pending.stateTransaction.status, "pending");
  assert.equal(pending.deliveryCoverage.status, "complete");
  assert.equal(pending.semanticAcceptance.status, "not_evaluated");
  assert.equal(pending.steps[0].status, "pending");
  assert.equal(pending.generation, 1);
  assert.throws(() => save.createPendingReceipt({ plan, opId: "../bad" }), /invalid save operation id/);

  const committed = save.markReceiptCommitted(pending, {
    result: { written: true, dirty: false, revision: 4, last_saved_revision: 1 },
    readback: { ok: true, dirty: false, revision: 4, checkedAt: "2026-12-24T00:01:00Z" },
    now: "2026-12-24T00:01:00Z",
  });
  assert.equal(committed.status, "committed");
  assert.equal(committed.stateTransaction.status, "committed");
  assert.equal(committed.stateTransaction.committedRevision, 4);
  assert.equal(committed.stateTransaction.dirtyAfter, false);
  assert.equal(committed.steps[0].status, "committed");
  assert.equal(committed.deliveryCoverage.status, "complete");
  assert.equal(committed.semanticAcceptance.status, "not_evaluated");
  assert.equal(committed.semanticAcceptance.evaluatedByHarness, false);

  const failed = save.markReceiptFailed(pending, {
    code: "revision_conflict",
    message: "revision mismatch",
    result: { written: false, error_code: "revision_conflict", blockers: ["revision_conflict"] },
  });
  assert.equal(failed.status, "failed");
  assert.equal(failed.stateTransaction.status, "failed");
  assert.equal(failed.error.code, "revision_conflict");

  const unknown = save.markReceiptUnknown(pending, {
    code: "WRITE_RESULT_UNKNOWN",
    message: "timeout",
  });
  assert.equal(unknown.status, "unknown");
  assert.equal(unknown.stateTransaction.status, "unknown");
  assert.equal(unknown.error.code, "WRITE_RESULT_UNKNOWN");

  const summary = save.summarizeReceipt(committed);
  assert.equal(summary.opId, "save-op-1");
  assert.equal(summary.status, "committed");
  assert.equal(summary.semanticAcceptance.status, "not_evaluated");
  assert.equal(JSON.stringify(summary).includes("SECRET_RAW"), false);
});

test("reconcileReceipt proves committed/failed from readback and never retries or guesses", () => {
  const plan = save.buildSavePlan({
    resume,
    stateValidation,
    statePayload,
    t6: completeT6,
    opId: "save-op-2",
  });
  const pending = save.createPendingReceipt({ plan, opId: "save-op-2", generation: 1, now: "t0" });

  const committed = save.reconcileReceipt(
    pending,
    { dirty: false, revision: 4 },
    "2026-12-24T00:02:00Z",
  );
  assert.equal(committed.changed, true);
  assert.equal(committed.action, "committed");
  assert.equal(committed.receipt.status, "committed");
  assert.equal(committed.receipt.reconciled, true);
  assert.equal(committed.receipt.readback.revision, 4);
  assert.equal(committed.receipt.semanticAcceptance.status, "not_evaluated");

  const notExecuted = save.reconcileReceipt(
    pending,
    { dirty: true, revision: 3 },
    "2026-12-24T00:02:00Z",
  );
  assert.equal(notExecuted.changed, true);
  assert.equal(notExecuted.action, "failed");
  assert.equal(notExecuted.receipt.error.code, "RECONCILED_NOT_EXECUTED");

  const ambiguous = save.reconcileReceipt(
    save.markReceiptUnknown(pending, { code: "WRITE_RESULT_UNKNOWN", message: "x" }),
    { dirty: false, revision: 3 },
    "2026-12-24T00:02:00Z",
  );
  assert.equal(ambiguous.changed, false);
  assert.equal(ambiguous.action, "unknown");
  assert.equal(ambiguous.receipt.status, "unknown");

  const terminal = save.reconcileReceipt(
    save.markReceiptCommitted(pending, { result: { written: true, revision: 4 }, readback: { ok: true, dirty: false, revision: 4 } }),
    { dirty: false, revision: 5 },
    "2026-12-24T00:02:00Z",
  );
  assert.equal(terminal.changed, false);
  assert.equal(terminal.action, "terminal");
});

test("save module is pure: no Pi/fs/network/child_process imports or write calls", () => {
  const source = readFileSync(path.join(PLUGIN_ROOT, "src", "save.ts"), "utf8");
  for (const banned of ["@earendil-works", "node:fs", "node:child_process", "node:net", "writeFile", "execFile"]) {
    assert.equal(source.includes(banned), false, banned);
  }
});
