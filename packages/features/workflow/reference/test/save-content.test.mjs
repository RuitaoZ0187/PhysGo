import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadTs, PLUGIN_ROOT } from "./helpers.mjs";

const mod = await loadTs("src/save-content.ts");

const baseInput = {
  phase: "04",
  focusPlan: "04-03",
  preconditions: {
    phaseRevision: 3,
    dirty: true,
    stateDigest: "A".repeat(64),
    stateValid: true,
    stateDiverged: false,
    mirrorSyncPending: false,
  },
  state: {
    patches: [{ field: "Last Activity Description", value: "finalized plan verification" }],
    results: [{ id: "RES-01", description: "result summary", phase: "04", verified: true }],
    decisions: [{ phase: "04", summary: "choose approach A", rationale: "lower risk" }],
    openQuestions: ["is C2 fully verified?"],
    pendingTodos: ["write final report"],
    recordSession: { stoppedAt: "Saved at 2026-12-25", resumeFile: "PhysGo/CONTEXT.md" },
  },
  context: {
    entries: [{ phase: "04", plan: "04-03", entry: "checked C1/C2 with evidence work/reviews/04-VERIFY.md" }],
    overview: "当前焦点：Phase 04 / plan 04-03\n上次活动：2026-12-25\n未完成主线：final report",
  },
  deficiencies: [
    {
      symptom: "missing figure",
      expected: "figure export",
      actual: "not exported",
      evidence: "work/reviews/04-VERIFY.md",
      phase: "04",
      plan: "04-03",
      surface: "skill",
      status: "candidate",
    },
  ],
  assessments: [
    {
      phase: "04",
      plan: "04-03",
      status: "pass",
      source: "ai-assisted",
      evidence: ["work/reviews/04-VERIFY.md"],
      criteria: [{ criterion_id: "C1", status: "pass", evidence: ["work/reviews/04-VERIFY.md"] }],
      provisional: false,
      reviewed_by: "phy-code-review",
    },
  ],
  close: [
    {
      phase: "04",
      plan: "04-03",
      summaryTitle: "Plan 04-03 Summary",
      summaryMd: "summary body\nwith newline",
      entry: "closed",
      evidencePaths: ["work/reviews/04-VERIFY.md"],
      snapshotId: "snapshot-1",
    },
  ],
  clearDirty: true,
};

test("buildSaveContentPlan normalizes and hashes a closed full plan", () => {
  const built = mod.buildSaveContentPlan(baseInput);
  assert.equal(built.ok, true, JSON.stringify(built));
  const plan = built.value;
  assert.equal(plan.schemaVersion, 1);
  assert.equal(plan.kind, "save_content_plan");
  assert.equal(plan.phase, "04");
  assert.equal(plan.focusPlan, "04-03");
  assert.equal(plan.preconditions.stateDigest, "a".repeat(64));
  assert.equal(plan.preconditions.phaseRevision, 3);
  assert.equal(plan.state.recordSession.resumeFile, "PhysGo/CONTEXT.md");
  assert.match(plan.contentHash, /^[0-9a-f]{64}$/);
  assert.equal(mod.verifySaveContentPlanHash(plan), true);
  assert.equal(mod.saveContentPlanHash(plan), plan.contentHash);
});

test("normalization is deterministic and contentHash detects any mutation", () => {
  const a = mod.buildSaveContentPlan(baseInput).value;
  const reordered = {
    clearDirty: true,
    close: baseInput.close,
    assessments: baseInput.assessments,
    deficiencies: baseInput.deficiencies,
    context: baseInput.context,
    state: baseInput.state,
    preconditions: baseInput.preconditions,
    focusPlan: baseInput.focusPlan,
    phase: baseInput.phase,
  };
  const b = mod.buildSaveContentPlan(reordered).value;
  assert.equal(a.contentHash, b.contentHash);
  const tampered = { ...a, state: { ...a.state, openQuestions: ["changed"] } };
  assert.equal(mod.verifySaveContentPlanHash(tampered), false);
  const wrongHash = { ...a, contentHash: "0".repeat(64) };
  const rejected = mod.normalizeSaveContentPlan(wrongHash);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, "CONTENT_HASH_MISMATCH");
});

test("save-content rejects unknown fields, bad shapes, bad phases/plans/paths and controls", () => {
  const pieces = [
    [{ ...baseInput, extra: true }, /UNKNOWN_FIELD/],
    [{ ...baseInput, phase: "bad" }, /INVALID_PHASE/],
    [{ ...baseInput, focusPlan: "05-01" }, /PLAN_PHASE_MISMATCH/],
    [{ ...baseInput, preconditions: { phaseRevision: -1, dirty: true } }, /INVALID_PRECONDITION/],
    [{ ...baseInput, preconditions: { phaseRevision: 1, dirty: false } }, /INVALID_PRECONDITION/],
    [{ ...baseInput, preconditions: { phaseRevision: 1, dirty: true, stateDigest: "x" } }, /INVALID_PRECONDITION/],
    [{ ...baseInput, state: { patches: [{ field: "-bad", value: "x" }] } }, /INVALID_FIELD/],
    [{ ...baseInput, state: { patches: [{ field: "Status", value: "ok" }], extra: 1 } }, /UNKNOWN_FIELD/],
    [{ ...baseInput, state: { openQuestions: ["bad\nline"] } }, /INVALID_CHARACTER/],
    [{ ...baseInput, state: { recordSession: { stoppedAt: "ok", resumeFile: "other.md" } } }, /INVALID_FIELD/],
    [{ ...baseInput, context: { overview: "bad\u0000null" } }, /INVALID_CHARACTER/],
    [{ ...baseInput, deficiencies: [{ ...baseInput.deficiencies[0], surface: "other" }] }, /INVALID_FIELD/],
    [{ ...baseInput, assessments: [{ ...baseInput.assessments[0], criteria: [] }] }, /INVALID_FIELD|EMPTY_FIELD/],
    [{ ...baseInput, close: [{ ...baseInput.close[0], evidencePaths: ["../escape.md"] }] }, /INVALID_PATH/],
    [{ phase: "04", preconditions: { phaseRevision: 1, dirty: true } }, /EMPTY_PLAN/],
  ];
  for (const [input, pattern] of pieces) {
    const res = mod.buildSaveContentPlan(input);
    assert.equal(res.ok, false, JSON.stringify(input));
    assert.match(res.code, pattern, `${res.code}: ${res.message}`);
  }
});

test("save-content enforces item limits and bounded text", () => {
  const tooMany = { ...baseInput, state: { openQuestions: Array.from({ length: 51 }, (_, i) => `q${i}`) } };
  assert.equal(mod.buildSaveContentPlan(tooMany).code, "TOO_MANY_ITEMS");
  const tooLong = { ...baseInput, state: { patches: [{ field: "Status", value: "x".repeat(3000) }] } };
  assert.equal(mod.buildSaveContentPlan(tooLong).code, "FIELD_TOO_LONG");
});

test("save-content module is pure: no Pi/fs/network/child_process imports or writes", () => {
  const src = readFileSync(`${PLUGIN_ROOT}/src/save-content.ts`, "utf8");
  assert.doesNotMatch(src, /@earendil-works|from\s+["'](?:node:fs|node:fs\/promises|node:child_process|node:net|node:http)/);
  assert.doesNotMatch(src, /\b(writeFile|appendFile|mkdir|rmSync|spawn|execFile|fetch)\s*\(/);
});

test("save-content receipt/steps are deterministic and closed", () => {
  const plan = mod.buildSaveContentPlan(baseInput).value;
  const opId = mod.saveContentOpId(plan);
  assert.match(opId, /^sc-[0-9a-f]{32}$/);
  const steps = mod.buildSaveContentSteps(plan);
  assert.deepEqual(steps.map((s) => s.id), [
    "state_patch", "decision:0", "result:0", "open_questions", "pending_todos",
    "record_session", "context_entry:0", "context_overview", "deficiency:0",
    "assessment:0", "close:0", "clear_dirty",
  ]);
  assert.ok(steps.every((s) => s.status === "pending"));
  const receipt = mod.createPendingSaveContentReceipt({
    plan,
    generation: 1,
    now: "2026-12-25T00:00:00Z",
    projectRoot: "/synthetic/project",
  });
  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.equal(receipt.value.kind, "save_content_operation_receipt");
  assert.equal(receipt.value.opId, opId);
  assert.equal(receipt.value.status, "pending");
  assert.equal(receipt.value.planHash, plan.contentHash);
  assert.equal(receipt.value.semanticAcceptance.status, "not_evaluated");
  assert.equal(receipt.value.steps.length, 12);
  assert.equal(mod.buildSaveContentPlan({ ...baseInput, contentHash: "0".repeat(64) }).code, "CONTENT_HASH_MISMATCH");
  const updated = mod.updateSaveContentStep(receipt.value, "state_patch", {
    status: "committed",
    at: "2026-12-25T00:01:00Z",
    result: { written: true },
  });
  assert.equal(updated.ok, true);
  assert.equal(updated.value.steps[0].status, "committed");
  assert.equal(receipt.value.steps[0].status, "pending");
  assert.equal(mod.updateSaveContentStep(receipt.value, "missing", { status: "failed" }).code, "UNKNOWN_STEP");
});

test("save-content validates and preserves closed t6 dispositions/attestations", () => {
  const withT6 = {
    ...baseInput,
    t6: {
      dispositions: [
        { key: "write_event:tool:call_1", status: "accepted" },
        { key: "key_number:e2:12.5%", status: "irrelevant-with-reason", reason: "historical evidence" },
      ],
      attestations: { "indirect-writes-unknown": "shell commands reviewed, no unaccounted writes" },
    },
  };
  const built = mod.buildSaveContentPlan(withT6);
  assert.equal(built.ok, true, JSON.stringify(built));
  assert.equal(built.value.t6.dispositions.length, 2);
  assert.equal(built.value.t6.dispositions[1].reason, "historical evidence");
  assert.equal(built.value.t6.attestations["indirect-writes-unknown"].startsWith("shell"), true);
  // t6 is part of contentHash.
  const changed = mod.buildSaveContentPlan({ ...withT6, t6: { dispositions: [{ key: "k", status: "accepted" }] } }).value;
  assert.notEqual(changed.contentHash, built.value.contentHash);
  for (const [t6, code] of [
    [{ dispositions: [{ key: "k", status: "irrelevant-with-reason" }] }, "MISSING_FIELD"],
    [{ dispositions: [{ key: "k", status: "bogus" }] }, "INVALID_FIELD"],
    [{ dispositions: [{ key: "k", status: "accepted" }, { key: "k", status: "accepted" }] }, "DUPLICATE_KEY"],
    [{ dispositions: [{ key: "k", status: "accepted", extra: 1 }] }, "UNKNOWN_FIELD"],
    [{ attestations: { unknown: "reason" } }, "INVALID_FIELD"],
    [{ dispositions: [] , extra: 1 }, "UNKNOWN_FIELD"],
  ]) {
    const res = mod.buildSaveContentPlan({ ...baseInput, t6 });
    assert.equal(res.ok, false, JSON.stringify(t6));
    assert.equal(res.code, code, JSON.stringify(res));
  }
});

test("save-content contentReviews validate and execute before close/clear steps", () => {
  const withCr = {
    ...baseInput,
    contentReviews: [
      {
        phase: "04",
        plan: "04-03",
        status: "pass",
        reviewer: "phy-content-review",
        summaryTitle: "Summary",
        summaryMd: "结果\n证据\n验证\n限制",
        entry: "reviewed",
      },
    ],
  };
  const built = mod.buildSaveContentPlan(withCr);
  assert.equal(built.ok, true, JSON.stringify(built));
  assert.equal(built.value.contentReviews[0].reviewer, "phy-content-review");
  const steps = mod.buildSaveContentSteps(built.value);
  const idxAssessment = steps.findIndex((s) => s.id === "assessment:0");
  const idxReview = steps.findIndex((s) => s.id === "content_review:0");
  const idxClose = steps.findIndex((s) => s.id === "close:0");
  assert.ok(idxAssessment >= 0 && idxReview > idxAssessment && idxClose > idxReview);
  const badPath = mod.buildSaveContentPlan({
    ...withCr,
    contentReviews: [{ ...withCr.contentReviews[0], scope: ["../escape.md"] }],
  });
  assert.equal(badPath.code, "INVALID_PATH");
  const badFinding = mod.buildSaveContentPlan({
    ...withCr,
    contentReviews: [{ ...withCr.contentReviews[0], findings: [{ finding_id: "F1", check: "x", detail: "y", extra: 1 }] }],
  });
  assert.equal(badFinding.code, "UNKNOWN_FIELD");
});
