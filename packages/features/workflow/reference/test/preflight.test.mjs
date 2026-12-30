import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadTs, PLUGIN_ROOT } from "./helpers.mjs";

const preflight = await loadTs("src/preflight.ts");
const coreMod = await loadTs("src/core.ts");

test("buildDiscussionView normalizes and bounds entries without raw/secret leakage", () => {
  const rawEntries = Array.from({ length: 120 }, (_, i) => ({
    discussion_id: `DISC-2026-12-24-${String(i + 1).padStart(2, "0")}`,
    date: "2026-12-24",
    type: "note",
    status: i % 2 === 0 ? "open" : "decided",
    summary: `summary ${i}`,
    actor: "user",
    supersedes: null,
    raw_pointer: "PhysGo/phases/04-x/work/discussions/raw.md",
    superseded_by: null,
    secret: "SHOULD_NOT_LEAK",
  }));
  const view = preflight.buildDiscussionView({
    phase: "04",
    parsed: {
      exists: true,
      index_ref: "PhysGo/phases/04-x/04-DISCUSSION.md",
      entries: rawEntries,
      errors: [{ error_code: "discussion_index_corrupt", error: "bad marker", secret: "x" }],
      corrupt: true,
    },
    metrics: {
      count: 120,
      open_count: 60,
      by_type: { note: 120, question: 0, decision: 0, risk: 0 },
      by_status: { open: 60, decided: 60, deferred: 0, superseded: 0 },
    },
  });
  assert.equal(view.kind, "discussion_view");
  assert.equal(view.readOnly, true);
  assert.equal(view.phase, "04");
  assert.equal(view.exists, true);
  assert.equal(view.count, 120);
  assert.equal(view.openCount, 60);
  assert.equal(view.entries.length, 100);
  assert.equal(view.entries[0].discussion_id, "DISC-2026-12-24-21");
  assert.equal(view.entries[99].discussion_id, "DISC-2026-12-24-120");
  assert.equal(view.entries[0].raw_pointer, "PhysGo/phases/04-x/work/discussions/raw.md");
  assert.deepEqual(view.byType, { note: 120, question: 0, decision: 0, risk: 0 });
  assert.equal(view.errors.length, 1);
  assert.equal(view.corrupt, true);
  assert.match(view.notice, /non-evidence, non-approval/);
  assert.equal(JSON.stringify(view).includes("secret"), false);
  assert.equal(JSON.stringify(view).includes("SHOULD_NOT_LEAK"), false);

  const missing = preflight.buildDiscussionView({
    phase: "04",
    parsed: { exists: false, file: null, index_ref: null, entries: [], errors: [], corrupt: false },
    metrics: { count: 0, open_count: 0 },
  });
  assert.equal(missing.exists, false);
  assert.equal(missing.entries.length, 0);
  assert.equal(missing.corrupt, false);
});

function basePhasePayload() {
  return {
    phase_number: "04",
    phase_type: "computation",
    phase_subtypes: ["derivation"],
    type_status: "ok",
    has_plans: true,
    phase_completed: false,
    content_alignment_status: "aligned",
    phase_status: {
      plans: {
        "04-01": {
          plan_hash: "hash-01",
          assessment: {
            status: "pass",
            stale: false,
            updated_at: "2026-12-24T00:00:00+00:00",
            evidence: ["work/reviews/04-VERIFY-DRAFT.md"],
          },
          acceptance: { accepted_by_user: false },
          content_review: {
            status: "pass",
            reviewer: "phy-content-review",
            reviewed_at: "2026-12-24T00:00:00+00:00",
            inputs_hash: "old-hash",
          },
        },
      },
    },
  };
}

function baseBridge() {
  return {
    plan: {
      parsed: true,
      file: "PhysGo/phases/04-x/04-PLAN.md",
      declaration_consistent: true,
      type_decl: { primary_type: "computation", subtypes: ["derivation"] },
      declared_plans: ["04-01"],
      errors: [],
      plan_sections: [
        {
          id: "04-01",
          title: "Demo plan",
          missing: [],
          criteria: [{ id: "C1", text: "criterion one" }],
        },
      ],
    },
    phase_status_error: null,
    plan_checks: {
      "04-01": {
        readiness: {
          ready: true,
          state: "final_pass",
          needs_recheck: false,
          evidence_version_state: "ok",
          details: [],
        },
        plan_section_hash: "hash-01",
        content_review_inputs_hash: "new-hash",
      },
    },
    content_alignment: {
      status: "aligned",
      findings: [],
    },
  };
}

test("buildReviewPreflight separates machine facts from semantic review and classifies blockers/warnings", () => {
  const result = preflight.buildReviewPreflight({
    phase: "04",
    phasePayload: basePhasePayload(),
    bridge: baseBridge(),
  });
  assert.equal(result.kind, "review_preflight");
  assert.equal(result.readOnly, true);
  assert.equal(result.phase, "04");
  assert.equal(result.phaseInfo.phaseType, "computation");
  assert.equal(result.planFile.parsed, true);
  assert.equal(result.planFile.declaredPlans[0], "04-01");
  assert.equal(result.plans.length, 1);
  const plan = result.plans[0];
  assert.equal(plan.planId, "04-01");
  assert.equal(plan.declared, true);
  assert.equal(plan.statusPresent, true);
  assert.equal(plan.planHashMatches, true);
  assert.deepEqual(plan.planBlock.missingFields, []);
  assert.equal(plan.planBlock.criteria[0].id, "C1");
  assert.equal(plan.assessment.status, "pass");
  assert.equal(plan.readiness.ready, true);
  assert.equal(plan.readiness.state, "final_pass");
  assert.equal(plan.contentReview.inputsMatch, false);
  assert.ok(result.warnings.some((w) => w.code === "content_review_stale"));
  assert.equal(result.blockers.some((b) => b.code === "content_review_stale"), false);
  assert.equal(result.machineStatus, "attention");
  assert.equal(result.semanticReview.required, true);
  assert.equal(result.semanticReview.status, "not_evaluated");
  assert.equal(result.semanticReview.evaluatedByHarness, false);

  const filtered = preflight.buildReviewPreflight({
    phase: "04",
    phasePayload: basePhasePayload(),
    bridge: baseBridge(),
    targetPlan: "04-01",
  });
  assert.equal(filtered.plans.length, 1);
  const missingTarget = preflight.buildReviewPreflight({
    phase: "04",
    phasePayload: basePhasePayload(),
    bridge: baseBridge(),
    targetPlan: "04-99",
  });
  assert.equal(missingTarget.plans.length, 0);
  assert.ok(missingTarget.blockers.some((b) => b.code === "target_plan_not_found"));
  const invalidTarget = preflight.buildReviewPreflight({
    phase: "04",
    phasePayload: basePhasePayload(),
    bridge: baseBridge(),
    targetPlan: "../bad",
  });
  assert.ok(invalidTarget.blockers.some((b) => b.code === "invalid_plan_id"));
});

test("buildReviewPreflight surfaces PLAN/status failures and content alignment blockers as machine blockers", () => {
  const bridge = baseBridge();
  bridge.plan = {
    parsed: false,
    errors: ["PLAN missing"],
    declared_plans: [],
    declaration_consistent: false,
    type_decl: { primary_type: null, subtypes: null },
    plan_sections: [],
  };
  bridge.phase_status_error = "StatusError: corrupt";
  bridge.content_alignment = {
    status: "divergent",
    findings: [{ check: "plan_hash_binding", level: "blocker", detail: "hash mismatch", plan: "04-01", evidence: ["status"] }],
  };
  const result = preflight.buildReviewPreflight({
    phase: "04",
    phasePayload: basePhasePayload(),
    bridge,
  });
  for (const code of [
    "phase_status_invalid",
    "plan_not_parseable",
    "declaration_inconsistent",
    "content_alignment_blocker",
  ]) {
    assert.ok(result.blockers.some((b) => b.code === code), code);
  }
  assert.equal(result.machineStatus, "blocked");
  assert.equal(result.contentAlignment.status, "divergent");

  const warningBridge = baseBridge();
  warningBridge.plan_checks["04-01"].readiness = {
    ready: false,
    state: "stale",
    needs_recheck: true,
    evidence_version_state: "stale",
    details: ["evidence changed"],
  };
  warningBridge.plan_checks["04-01"].content_review_inputs_hash = "old-hash";
  warningBridge.plan.plan_sections[0].missing = ["completion"];
  warningBridge.plan.plan_sections[0].criteria = [];
  const warned = preflight.buildReviewPreflight({
    phase: "04",
    phasePayload: basePhasePayload(),
    bridge: warningBridge,
  });
  assert.ok(warned.warnings.some((w) => w.code === "assessment_not_ready"));
  assert.ok(warned.warnings.some((w) => w.code === "plan_field_missing"));
  assert.ok(warned.warnings.some((w) => w.code === "plan_criteria_missing"));
  assert.equal(warned.blockers.length, 0);
  assert.equal(warned.machineStatus, "attention");
});

test("write-op validators are strict and fail-closed", () => {
  assert.equal(preflight.validatePhaseType("computation"), "computation");
  assert.equal(preflight.validatePhaseType("unknown"), null);
  assert.equal(preflight.validatePhaseQuery("04"), "04");
  assert.equal(preflight.validatePhaseQuery("1.2"), "01.2");
  assert.equal(preflight.validatePhaseQuery("01.1.2"), "01.1.2");
  assert.equal(preflight.validatePhaseQuery("../04"), null);
  assert.equal(preflight.validatePlanId("04-01"), "04-01");
  assert.equal(preflight.validatePlanId("4-1"), "04-01");
  assert.equal(preflight.validatePlanId("004-001"), "04-01");
  assert.equal(preflight.validatePlanId("4.1-3"), "04.1-03");
  assert.equal(preflight.validatePlanId("01.1-1"), "01.1-01");
  assert.equal(preflight.validatePlanId("../04-01"), null);
  assert.equal(preflight.validatePlanId("04-01-x"), null);

  const desc = preflight.validatePhaseDescription("  Demo phase  ");
  assert.equal(desc.ok, true);
  assert.equal(desc.value, "Demo phase");
  for (const bad of [
    "",
    "   ",
    "line\nbreak",
    "nel\u0085break",
    "ls\u2028break",
    "ps\u2029break",
    "-leading",
    "x".repeat(201),
    null,
  ]) {
    assert.equal(preflight.validatePhaseDescription(bad).ok, false, String(bad));
  }

  const subs = preflight.validatePhaseSubtypes(["computation", "derivation", "derivation"], "literature");
  assert.equal(subs.ok, true);
  assert.deepEqual(subs.value, ["derivation", "computation"]);
  assert.equal(preflight.validatePhaseSubtypes(["literature"], "literature").ok, false);
  assert.equal(preflight.validatePhaseSubtypes(["bogus"], "literature").ok, false);
  assert.deepEqual(preflight.validatePhaseSubtypes(undefined, "general").value, []);

  assert.equal(preflight.validateDiscussionType("decision"), "decision");
  assert.equal(preflight.validateDiscussionType("bogus"), null);
  assert.equal(preflight.validateDiscussionStatus("decided"), "decided");
  assert.equal(preflight.validateDiscussionStatus("bogus"), null);
  assert.equal(preflight.validateDiscussionSummary("short").ok, true);
  assert.equal(preflight.validateDiscussionSummary("").ok, false);
  assert.equal(preflight.validateDiscussionSummary("line\nbreak").ok, false);
  assert.equal(preflight.validateDiscussionSummary("nel\u0085break").ok, false);
  assert.equal(preflight.validateDiscussionSummary("ls\u2028break").ok, false);
  assert.equal(preflight.validateDiscussionSummary("ps\u2029break").ok, false);
  assert.equal(preflight.validateDiscussionId("DISC-2026-12-24-01"), "DISC-2026-12-24-01");
  assert.equal(preflight.validateDiscussionId("DISC-bad"), null);
  assert.equal(preflight.validateDiscussionDate("2026-12-24"), "2026-12-24");
  assert.equal(preflight.validateDiscussionDate("24/12/2026"), null);
  assert.equal(preflight.validateDiscussionNote("", { required: false }).ok, true);
  assert.equal(preflight.validateDiscussionNote("reason text").value, "reason text");
  for (const bad of ["line\nbreak", "nel\u0085break", "x".repeat(801)]) {
    assert.equal(preflight.validateDiscussionNote(bad, { maxChars: 800 }).ok, false, String(bad));
  }
  assert.equal(preflight.validateDiscussionNote("", { required: true }).ok, false);
});

test("buildReviewPreflight reports missing assessment, undeclared status plan, hash errors and bounds criteria", () => {
  const phasePayload = basePhasePayload();
  const bridge = baseBridge();
  bridge.phase_status_error = null;
  bridge.plan_checks["04-01"].readiness = {
    ready: false,
    state: "missing",
    needs_recheck: false,
    evidence_version_state: null,
    details: [],
  };
  bridge.plan_checks["04-01"].content_review_inputs_hash = "old-hash";
  // 1000 criteria should be capped at 50 and bounded
  bridge.plan.plan_sections[0].criteria = Array.from({ length: 1000 }, (_, i) => ({
    id: `C${i + 1}`,
    text: `criterion ${i + 1}`,
  }));
  const missing = preflight.buildReviewPreflight({
    phase: "04",
    phasePayload,
    bridge,
  });
  assert.equal(missing.plans[0].planBlock.criteria.length, 50);
  assert.ok(missing.warnings.some((w) => w.code === "assessment_not_ready"));
  assert.equal(missing.machineStatus, "attention");

  // content_review stored hash present but current hash computation failed
  const hashErrorBridge = baseBridge();
  hashErrorBridge.plan_checks["04-01"].content_review_inputs_hash = null;
  hashErrorBridge.plan_checks["04-01"].content_review_inputs_hash_error = "OSError: unreadable";
  const hashError = preflight.buildReviewPreflight({
    phase: "04",
    phasePayload,
    bridge: hashErrorBridge,
  });
  assert.ok(hashError.blockers.some((b) => b.code === "content_review_hash_unavailable"));
  assert.equal(hashError.machineStatus, "blocked");

  // undeclared status plan is a blocker even without content alignment findings
  const undeclaredPhase = basePhasePayload();
  undeclaredPhase.phase_status.plans["04-99"] = { assessment: { status: "pass", evidence: ["x"] } };
  const undeclared = preflight.buildReviewPreflight({
    phase: "04",
    phasePayload: undeclaredPhase,
    bridge: baseBridge(),
  });
  assert.ok(undeclared.blockers.some((b) => b.code === "undeclared_status_plan"));
  assert.equal(undeclared.machineStatus, "blocked");

  // unsafe raw_pointer and oversized fields are dropped/bounded
  const view = preflight.buildDiscussionView({
    phase: "04",
    parsed: {
      exists: true,
      index_ref: "PhysGo/phases/04-x/04-DISCUSSION.md",
      entries: [
        {
          discussion_id: "DISC-2026-12-24-01",
          date: "2026-12-24",
          type: "note",
          status: "open",
          summary: "x".repeat(1000),
          actor: "a".repeat(500),
          raw_pointer: "../../etc/passwd",
          superseded_by: "s".repeat(200),
        },
        {
          discussion_id: "DISC-2026-12-24-02",
          date: "2026-12-24",
          type: "note",
          status: "open",
          summary: "ok",
          raw_pointer: "/etc/passwd",
        },
      ],
      errors: [],
      corrupt: false,
    },
    metrics: { count: 2, open_count: 2 },
  });
  assert.equal(view.entries[0].raw_pointer, null);
  assert.equal(view.entries[1].raw_pointer, null);
  assert.ok(view.entries[0].summary.length <= 400);
  assert.ok(view.entries[0].actor.length <= 120);
  assert.ok(view.entries[0].superseded_by.length <= 80);
  assert.equal(view.indexRef, "PhysGo/phases/04-x/04-DISCUSSION.md");
});

test("buildReviewPreflight handles legacy non-canonical status plan keys and bounds hashes", () => {
  // legacy status key "4-1" must merge into canonical "04-01" with data intact
  const legacyPayload = {
    phase_number: "04",
    phase_type: "computation",
    phase_subtypes: [],
    type_status: "ok",
    has_plans: true,
    phase_completed: false,
    content_alignment_status: "aligned",
    plans_declared: ["04-01"],
    phase_status: {
      plans: {
        "4-1": {
          plan_hash: "h1",
          assessment: { status: "pass", stale: false, evidence: ["e1"] },
          acceptance: { accepted_by_user: false },
          content_review: { status: "pass", reviewer: "phy-content-review", inputs_hash: "old-hash" },
        },
      },
    },
  };
  const view = coreMod.buildPhaseView(legacyPayload);
  assert.equal(view.plans.length, 1);
  assert.equal(view.plans[0].planId, "04-01");
  assert.equal(view.plans[0].assessment.status, "pass");
  assert.equal(view.plans[0].contentReview.inputsHash, "old-hash");

  // legacy keys in bridge.plan_checks are also canonicalized and matched
  const bridge = baseBridge();
  bridge.plan_checks = {
    "4-1": {
      readiness: { ready: true, state: "final_pass", needs_recheck: false, evidence_version_state: "ok", details: [] },
      plan_section_hash: "h1",
      content_review_inputs_hash: "new-hash",
    },
  };
  const merged = preflight.buildReviewPreflight({ phase: "04", phasePayload: legacyPayload, bridge });
  assert.equal(merged.plans.length, 1);
  assert.equal(merged.plans[0].planId, "04-01");
  assert.equal(merged.plans[0].statusPresent, true);
  assert.equal(merged.plans[0].assessment.status, "pass");
  assert.equal(merged.plans[0].statusPlanHash, "h1");
  assert.equal(merged.plans[0].planHashMatches, true);
  assert.equal(merged.plans[0].contentReview.inputsHash, "old-hash");
  assert.equal(merged.plans[0].contentReview.inputsMatch, false);
  assert.ok(merged.warnings.some((w) => w.code === "content_review_stale"));
  assert.equal(merged.blockers.some((b) => b.code === "content_review_hash_unavailable"), false);

  // legacy plan_checks key with canonical status should still resolve current hash
  const canonicalPayload = basePhasePayload();
  canonicalPayload.phase_status.plans["04-01"].content_review.inputs_hash = "old-hash";
  const legacyChecksBridge = baseBridge();
  legacyChecksBridge.plan_checks = {
    "4-1": {
      readiness: { ready: true, state: "final_pass", needs_recheck: false, evidence_version_state: "ok", details: [] },
      plan_section_hash: "hash-01",
      content_review_inputs_hash: "new-hash",
    },
  };
  const viaLegacyCheck = preflight.buildReviewPreflight({
    phase: "04",
    phasePayload: canonicalPayload,
    bridge: legacyChecksBridge,
  });
  assert.equal(viaLegacyCheck.plans[0].contentReview.inputsMatch, false);
  assert.ok(viaLegacyCheck.warnings.some((w) => w.code === "content_review_stale"));

  // oversized hashes are bounded; URI/absolute-like raw_pointer/indexRef are dropped
  const huge = "a".repeat(5000);
  const hugePayload = basePhasePayload();
  hugePayload.phase_status.plans["04-01"].plan_hash = huge;
  hugePayload.phase_status.plans["04-01"].content_review.inputs_hash = huge;
  const hugeBridge = baseBridge();
  hugeBridge.plan_checks["04-01"].plan_section_hash = huge;
  hugeBridge.plan_checks["04-01"].content_review_inputs_hash = huge;
  const bounded = preflight.buildReviewPreflight({ phase: "04", phasePayload: hugePayload, bridge: hugeBridge });
  assert.ok(bounded.plans[0].statusPlanHash.length <= 128);
  assert.ok(bounded.plans[0].planSectionHash.length <= 128);
  assert.ok(bounded.plans[0].contentReview.inputsHash.length <= 128);
  assert.ok(bounded.plans[0].contentReview.currentInputsHash.length <= 128);

  const pathView = preflight.buildDiscussionView({
    phase: "04",
    parsed: {
      exists: true,
      index_ref: "http://evil/x",
      entries: [
        { discussion_id: "DISC-2026-12-24-01", summary: "a", raw_pointer: "http://evil/x" },
        { discussion_id: "DISC-2026-12-24-02", summary: "b", raw_pointer: "~/.ssh/id_rsa" },
        { discussion_id: "DISC-2026-12-24-03", summary: "c", raw_pointer: "C:foo" },
        { discussion_id: "DISC-2026-12-24-04", summary: "d", raw_pointer: "PhysGo/a//b" },
        { discussion_id: "DISC-2026-12-24-05", summary: "e", raw_pointer: "PhysGo/a/./b" },
        { discussion_id: "DISC-2026-12-24-06", summary: "f", raw_pointer: "PhysGo/phases/04-x/work/discussions/raw.md" },
      ],
      errors: [],
    },
    metrics: { count: 6, open_count: 6 },
  });
  assert.equal(pathView.indexRef, null);
  assert.equal(pathView.entries[0].raw_pointer, null);
  assert.equal(pathView.entries[1].raw_pointer, null);
  assert.equal(pathView.entries[2].raw_pointer, null);
  assert.equal(pathView.entries[3].raw_pointer, null);
  assert.equal(pathView.entries[4].raw_pointer, null);
  assert.equal(pathView.entries[5].raw_pointer, "PhysGo/phases/04-x/work/discussions/raw.md");
});

test("preflight module is pure: no Pi/fs/network/child_process imports or write calls", () => {
  const source = readFileSync(path.join(PLUGIN_ROOT, "src", "preflight.ts"), "utf8");
  for (const banned of ["@earendil-works", "node:fs", "node:child_process", "node:net", "writeFile", "execFile"]) {
    assert.equal(source.includes(banned), false, banned);
  }
});
