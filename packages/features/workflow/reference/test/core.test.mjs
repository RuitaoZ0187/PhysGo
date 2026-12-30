import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadTs, PLUGIN_ROOT } from "./helpers.mjs";

const core = await loadTs("src/core.ts");

const projectPayload = {
  schema_version: 1,
  loader_version: "1.1.0",
  skill: "project",
  project_root: "/synthetic/proj",
  state_exists: true,
  state_json_valid: true,
  mode: "standard",
  roadmap_exists: true,
  project_name: "Synthetic Project",
  project_contract: { schema_version: 1, scope: { in_scope: ["scope-a"] } },
  contract_gate_authoritative: true,
  in_scope_items: ["scope-a"],
  active_anchors: [{ id: "A1", locator: "claim-1", role: "must_surface" }],
  position: {
    current_phase: "04",
    current_phase_name: "demo",
    current_plan: "04-02",
    status: "Researching",
    last_activity: "2026-12-24T00:00:00+08:00",
    last_activity_desc: "demo activity",
    progress_percent: 25,
    total_phases: 2,
    total_plans_in_phase: 2,
  },
  phases: ["02-lit", "04-demo"],
  intermediate_results: [{ id: "r1", description: "SHOULD_NOT_LEAK" }],
  continuation: { handoff: { resume_file: "PhysGo/CONTEXT.md", stopped_at: "Saved at X" } },
  bindings: ["phy-literature-search", 123],
};

const phase04Payload = {
  ...projectPayload,
  skill: "phase-op",
  phase_query: "04",
  phase_found: true,
  phase_dir: "PhysGo/phases/04-demo",
  phase_number: "04",
  phase_name: "demo",
  phase_slug: "demo",
  padded_phase: "04",
  has_context: true,
  has_plans: true,
  plan_count: 2,
  phase_type: "computation",
  phase_subtypes: ["derivation"],
  type_status: "ok",
  phase_status: {
    schema_version: 1,
    plans: {
      "04-02": {
        plan_hash: "hash-04-02",
        assessment: {
          status: "pass",
          source: "ai-assisted",
          stale: false,
          evidence: ["work/reviews/04-VERIFY-DRAFT.md"],
          updated_at: "2026-12-20T00:00:00+08:00",
        },
        acceptance: { accepted_by_user: true, accepted_at: "2026-12-21T00:00:00+08:00", stale: false },
        content_review: {
          status: "pass",
          reviewer: "phy-content-review",
          reviewed_at: "2026-12-21T00:00:00+08:00",
          inputs_hash: "inputs-1",
        },
      },
      "04-01": {
        plan_hash: "hash-04-01",
        assessment: { status: "inconclusive", stale: true, stale_reason: "plan_changed" },
      },
    },
    phase_acceptance: { accepted_by_user: true, stale: false },
  },
  plans_declared: ["04-02", "04-01"],
  phase_completed: false,
  content_alignment_status: "aligned",
  has_discussion: true,
  discussion_file: "PhysGo/phases/04-demo/04-DISCUSSION.md",
  discussion_count: 2,
  discussion_open_count: 1,
  discussion_recent: [{ id: "DISC-2026-12-20-01" }],
};

const phase02Payload = {
  ...projectPayload,
  skill: "phase-op",
  phase_query: "02",
  phase_found: true,
  phase_dir: "PhysGo/phases/02-lit",
  phase_number: "02",
  phase_name: "lit",
  has_context: true,
  has_plans: true,
  phase_type: "literature",
  phase_subtypes: [],
  type_status: "ok",
  phase_status: {
    plans: { "02-01": { plan_hash: "h1" } },
    session: { dirty: true, revision: 3, last_saved_revision: 2 },
  },
  plans_declared: ["02-01"],
  phase_completed: true,
  content_alignment_status: "aligned",
  has_discussion: false,
  discussion_file: null,
  discussion_count: 0,
  discussion_open_count: 0,
};

const progressPayload = {
  mode: "standard",
  position: projectPayload.position,
  notices: [{ kind: "nonfocus_pending", phase: "07" }],
  phases: [
    {
      dir: "02-lit",
      phase_number: "02",
      phase_type: "literature",
      type_status: "ok",
      has_plans: true,
      phase_completed: true,
    },
    {
      dir: "04-demo",
      phase_number: "04",
      phase_type: "computation",
      type_status: "ok",
      has_plans: true,
      phase_completed: false,
    },
  ],
  phase_count: 2,
  next_action: {
    schema_version: 1,
    priority: 6,
    action_code: "continue_dialogue",
    route: null,
    target_phase: "04",
    requires_human: true,
    command: null,
    skill: "phy-code-review",
    evidence: ["PhysGo/phases/04-demo/.physgo-status.json#plans.04-01.assessment"],
    alternatives: [],
    report_items: [{ kind: "nonfocus" }],
  },
};

const resumePayload = {
  ...phase04Payload,
  skill: "resume-work",
  state_md_exists: true,
  context_overview: {
    exists: true,
    path: "PhysGo/CONTEXT.md",
    modified: "2026-12-24T00:00:00",
    overview_exists: true,
    overview_text: "Current focus: phase 04.",
  },
  context_recent: [
    { phase: "04", plan: "04-02", title: "done", completed: true, last_entry: "x" },
  ],
  continuation: { handoff: { resume_file: "PhysGo/CONTEXT.md", stopped_at: "Saved at X" } },
};

test("buildSnapshot maps only normalized fields and is deterministic", () => {
  const snap = core.buildSnapshot({
    project: projectPayload,
    progress: progressPayload,
    phasePayloads: [phase04Payload, phase02Payload],
  });
  assert.equal(snap.schemaVersion, 1);
  assert.equal(snap.project.root, "/synthetic/proj");
  assert.equal(snap.project.name, "Synthetic Project");
  assert.equal(snap.project.mode, "standard");
  assert.equal(snap.project.stateExists, true);
  assert.equal(snap.project.stateValid, true);
  assert.deepEqual(snap.project.bindings, ["phy-literature-search"]);
  assert.deepEqual(snap.project.continuation, {
    resumeFile: "PhysGo/CONTEXT.md",
    stoppedAt: "Saved at X",
  });
  assert.equal(snap.position.currentPhase, "04");
  assert.equal(snap.position.currentPlan, "04-02");
  assert.equal(snap.position.progressPercent, 25);
  assert.equal(snap.position.totalPhases, 2);
  assert.deepEqual(
    snap.phases.map((p) => p.phaseId),
    ["02", "04"],
  );
  const p2 = snap.phases.find((p) => p.phaseId === "02");
  const p4 = snap.phases.find((p) => p.phaseId === "04");
  assert.equal(p2.session.dirty, true);
  assert.equal(p2.session.revision, 3);
  assert.equal(p4.phaseType, "computation");
  assert.deepEqual(p4.subtypes, ["derivation"]);
  assert.deepEqual(p4.planIds, ["04-02", "04-01"]);
  assert.equal(p4.hasDiscussion, true);
  assert.ok(snap.sourceVersions.length >= 4);
  for (const source of snap.sourceVersions) {
    assert.match(source.hash, /^[0-9a-f]{64}$/);
  }
  assert.equal(JSON.stringify(snap).includes("SHOULD_NOT_LEAK"), false);
  const again = core.buildSnapshot({
    project: projectPayload,
    progress: progressPayload,
    phasePayloads: [phase04Payload, phase02Payload],
  });
  assert.deepEqual(snap, again);
});

test("buildSnapshot falls back to progress phases when phase payloads are absent", () => {
  const snap = core.buildSnapshot({ project: projectPayload, progress: progressPayload });
  assert.deepEqual(
    snap.phases.map((p) => p.phaseId),
    ["02", "04"],
  );
  assert.equal(snap.phases[1].phaseType, "computation");
  assert.deepEqual(snap.phases[1].planIds, []);
});

test("buildPhaseView maps plans, assessment, acceptance, contentReview, discussion", () => {
  const view = core.buildPhaseView(phase04Payload);
  assert.equal(view.phaseId, "04");
  assert.equal(view.dirName, "04-demo");
  assert.deepEqual(view.planIds, ["04-02", "04-01"]);
  assert.deepEqual(
    view.plans.map((p) => p.planId),
    ["04-01", "04-02"],
  );
  const p2 = view.plans.find((p) => p.planId === "04-02");
  assert.equal(p2.planHash, "hash-04-02");
  assert.equal(p2.assessment.status, "pass");
  assert.equal(p2.assessment.stale, false);
  assert.equal(p2.acceptance.acceptedByUser, true);
  assert.equal(p2.contentReview.reviewer, "phy-content-review");
  assert.equal(view.phaseAcceptance.acceptedByUser, true);
  assert.equal(view.discussion.entryCount, 2);
  assert.equal(view.discussion.openCount, 1);
  const p1 = view.plans.find((p) => p.planId === "04-01");
  assert.equal(p1.assessment.status, "inconclusive");
  assert.equal(p1.assessment.stale, true);
  assert.equal(p1.assessment.staleReason, "plan_changed");
});

test("buildPhaseView marks missing phase and does not invent plans", () => {
  const view = core.buildPhaseView({
    phase_found: false,
    phase_dir: "PhysGo/phases/99-missing",
    phase_number: "99",
    phase_status: null,
  });
  assert.equal(view.phaseId, "99");
  assert.deepEqual(view.plans, []);
  assert.deepEqual(view.warnings, ["PHASE_NOT_FOUND"]);
});

test("buildProgressView maps phases, notices, and nextAction with readOnly", () => {
  const view = core.buildProgressView(progressPayload);
  assert.equal(view.schemaVersion, 1);
  assert.equal(view.phaseCount, 2);
  assert.deepEqual(view.phases.map((p) => p.phaseId), ["02", "04"]);
  assert.equal(view.phases[1].phaseCompleted, false);
  assert.equal(view.notices.length, 1);
  assert.equal(view.nextActions.length, 1);
  const action = view.nextActions[0];
  assert.equal(action.actionCode, "continue_dialogue");
  assert.equal(action.priority, 6);
  assert.equal(action.requiresHuman, true);
  assert.equal(action.skill, "phy-code-review");
  assert.equal(action.targetPhase, "04");
  assert.equal(action.readOnly, true);
  assert.deepEqual(action.evidence, ["PhysGo/phases/04-demo/.physgo-status.json#plans.04-01.assessment"]);
});

test("normalizeNextAction accepts envelope or raw action and rejects missing action_code", () => {
  const raw = progressPayload.next_action;
  const direct = core.normalizeNextAction(raw);
  const envelope = core.normalizeNextAction({ next_action: raw, bindings: [] });
  assert.deepEqual(direct, envelope);
  assert.equal(core.normalizeNextAction({}), null);
  assert.equal(core.normalizeNextAction(null), null);
});

test("buildResumeView is read-only READY and bounded", () => {
  const view = core.buildResumeView({ resume: resumePayload, next: progressPayload });
  assert.equal(view.status, "ready");
  assert.equal(view.readOnly, true);
  assert.match(view.readOnlyNotice, /no execution authorization/i);
  assert.equal(view.focusPhase.phaseId, "04");
  assert.equal(view.context.overviewExists, true);
  assert.equal(view.context.overview, "Current focus: phase 04.");
  assert.equal(view.context.recent.length, 1);
  assert.equal(view.context.fullContextPath, "PhysGo/CONTEXT.md");
  assert.deepEqual(view.handoff, { resumeFile: "PhysGo/CONTEXT.md", stoppedAt: "Saved at X" });
  assert.deepEqual(view.reasons, []);
});

test("buildResumeView reports state_invalid, conflict, and not_a_project without guessing", () => {
  const noState = core.buildResumeView({ resume: { ...resumePayload, state_exists: false } });
  assert.equal(noState.status, "state_invalid");
  assert.deepEqual(noState.reasons, ["STATE_MISSING"]);
  const badState = core.buildResumeView({ resume: { ...resumePayload, state_json_valid: false } });
  assert.equal(badState.status, "state_invalid");
  assert.deepEqual(badState.reasons, ["STATE_INVALID"]);
  const conflict = core.buildResumeView({
    resume: resumePayload,
    next: {
      next_action: {
        schema_version: 1,
        priority: 1,
        action_code: "health",
        requires_human: true,
        evidence: ["PhysGo/state.json"],
      },
    },
  });
  assert.equal(conflict.status, "conflict");
  assert.deepEqual(conflict.reasons, ["ENGINE_HEALTH_BLOCK"]);
  const notProject = core.buildResumeView({ resume: null });
  assert.equal(notProject.status, "not_a_project");
  assert.equal(notProject.readOnly, true);
});

test("core module is pure: no Pi/fs/network/child_process imports or write calls", () => {
  const source = readFileSync(path.join(PLUGIN_ROOT, "src", "core.ts"), "utf8");
  for (const banned of [
    "@earendil-works",
    "node:fs",
    "node:child_process",
    "node:net",
    "fetch(",
    "writeFile",
    "appendFile",
    "mkdir",
    "rm(",
    "execFile",
  ]) {
    assert.equal(source.includes(banned), false, banned);
  }
});
