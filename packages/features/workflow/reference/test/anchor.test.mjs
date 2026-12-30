import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadTs, PLUGIN_ROOT } from "./helpers.mjs";

const anchorMod = await loadTs("src/anchor.ts");

const resumeRaw = {
  schema_version: 1,
  state_exists: true,
  state_json_valid: true,
  mode: "standard",
  project_name: "Synthetic Project",
  position: {
    current_phase: "04",
    current_phase_name: "demo",
    current_plan: "04-02",
    status: "Researching",
    last_activity_desc: "Worked on verification.",
    progress_percent: 25,
  },
  phase_query: "04",
  phase_found: true,
  phase_dir: "PhysGo/phases/04-demo",
  phase_number: "04",
  phase_type: "computation",
  phase_subtypes: ["derivation"],
  type_status: "ok",
  has_plans: true,
  has_context: true,
  plans_declared: ["04-01", "04-02"],
  phase_status: {
    session: { dirty: true, revision: 3, last_saved_revision: 2 },
    plans: {
      "04-01": { assessment: { status: "inconclusive", stale: true, stale_reason: "plan_changed" } },
      "04-02": { assessment: { status: "pass", stale: false } },
    },
  },
  context_overview: { exists: true, overview_exists: true, overview_text: "Current focus: phase 04." },
  context_recent: [{ phase: "04", plan: "04-02", completed: false, last_entry: "x" }],
  continuation: { handoff: { resume_file: "PhysGo/CONTEXT.md", stopped_at: "Saved at X" } },
};

const nextRaw = {
  next_action: {
    schema_version: 1,
    priority: 6,
    action_code: "continue_dialogue",
    target_phase: "04",
    requires_human: true,
    skill: "phy-code-review",
    evidence: ["PhysGo/phases/04-demo/.physgo-status.json"],
    alternatives: [],
  },
};

test("buildWorkflowAnchor returns derived read-only anchor with marker and no authorization claim", () => {
  const anchor = anchorMod.buildWorkflowAnchor({ resume: resumeRaw, next: nextRaw });
  assert.equal(anchor.ok, true);
  assert.equal(anchor.kind, "workflow_state_anchor");
  assert.equal(anchor.derived, true);
  assert.equal(anchor.notEvidence, true);
  assert.equal(anchor.notInstruction, true);
  assert.equal(anchor.notAuthorization, true);
  assert.equal(anchor.readOnly, true);
  assert.match(anchor.text, /^\[Workflow State Anchor\]/);
  assert.match(anchor.text, /NOT evidence, NOT instruction, NOT authorization/);
  assert.match(anchor.text, /READY read-only/);
  assert.match(anchor.text, /project: Synthetic Project \(mode=standard\)/);
  assert.match(anchor.text, /position: phase=04 plan=04-02/);
  assert.match(anchor.text, /focus: phase=04 type=computation subtypes=derivation dirty=true plans=2 stale_assessments=1/);
  assert.match(anchor.text, /next_advisory: action_code=continue_dialogue priority=6 requires_human=true skill=phy-code-review/);
  assert.ok(anchor.text.length <= 2500);
  assert.equal(anchor.details.readOnly, true);
  assert.equal(anchor.details.resumeStatus, "ready");
  assert.equal(anchor.details.focus.dirty, true);
  assert.equal(anchor.details.nextAdvisory.actionCode, "continue_dialogue");
  assert.equal("evidence" in anchor.details.nextAdvisory, false);
  assert.equal(anchor.text.includes("Saved at X"), true);
});

test("buildWorkflowAnchor is deterministic and handles missing resume/next", () => {
  const a = anchorMod.buildWorkflowAnchor({ resume: resumeRaw, next: nextRaw });
  const b = anchorMod.buildWorkflowAnchor({ resume: resumeRaw, next: nextRaw });
  assert.deepEqual(a, b);
  const missing = anchorMod.buildWorkflowAnchor({});
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "no-resume");
  assert.equal(missing.text, null);
  const noNext = anchorMod.buildWorkflowAnchor({ resume: resumeRaw });
  assert.equal(noNext.ok, true);
  assert.match(noNext.text, /next_advisory: none/);
});

test("buildWorkflowAnchor does not leak evidence lists or raw intermediate data", () => {
  const withExtra = {
    ...resumeRaw,
    intermediate_results: [{ id: "SECRET_RESULT", description: "SHOULD_NOT_LEAK" }],
    decisions: [{ summary: "SHOULD_NOT_LEAK" }],
  };
  const anchor = anchorMod.buildWorkflowAnchor({ resume: withExtra, next: nextRaw });
  assert.equal(anchor.text.includes("SHOULD_NOT_LEAK"), false);
  assert.equal(JSON.stringify(anchor.details).includes("SHOULD_NOT_LEAK"), false);
  assert.equal(anchor.text.includes(".physgo-status.json"), false);
});

test("anchor module is pure: no Pi/fs/network/child_process imports or write calls", () => {
  const source = readFileSync(path.join(PLUGIN_ROOT, "src", "anchor.ts"), "utf8");
  for (const banned of ["@earendil-works", "node:fs", "node:child_process", "node:net", "writeFile", "execFile"]) {
    assert.equal(source.includes(banned), false, banned);
  }
});
