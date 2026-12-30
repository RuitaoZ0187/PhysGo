import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadTs, PLUGIN_ROOT } from "./helpers.mjs";

const runplan = await loadTs("src/runplan.ts");

function baseResolve(overrides = {}) {
  return {
    schema_version: 1,
    ok: true,
    plan_key: "04-02",
    phase: "04",
    phase_dir: "PhysGo/phases/04-demo",
    plan_file: "PhysGo/phases/04-demo/04-PLAN.md",
    plan_sha256: "a".repeat(64),
    plan_section_sha256: "b".repeat(64),
    plan_section: {
      id: "04-02",
      title: "Demo plan",
      criteria: [
        { id: "C1", text: "first criterion" },
        { id: "C2", text: "second criterion" },
      ],
    },
    specialist: { kind: "none", approved: true, mixed: false, items: [] },
    archived: [],
    run_dir: "PhysGo/phases/04-demo/work/run/04-02",
    run_state: null,
    run_report: null,
    git: { available: true, head: "abc123", dirty: false },
    warnings: [],
    errors: [],
    ...overrides,
  };
}

const runState = {
  schema_version: 1,
  plan_key: "04-02",
  phase: "04",
  created_at: "2026-12-24T00:00:00+00:00",
  cursor: { kind: "plan", id: "C1", state: "in_progress" },
  dispatches: [{ child_id: "c1" }, { child_id: "c2" }],
  checkpoints: [{ at: "t1", valid: true, evidence: ["e1"] }],
  delivery: { status: "in_progress", report: null },
};

test("buildRunPlanGateView: missing RUN-STATE -> needs_init, read-only, criteria/specialist/git normalized", () => {
  const view = runplan.buildRunPlanGateView({
    plan: "04-02",
    resolvePayload: baseResolve(),
    statusPayload: null,
  });
  assert.equal(view.kind, "run_plan_gate");
  assert.equal(view.readOnly, true);
  assert.equal(view.planKey, "04-02");
  assert.equal(view.gate, "needs_init");
  assert.equal(view.ok, false);
  assert.equal(view.blocking, false);
  assert.deepEqual(view.errors, []);
  assert.equal(view.planSection.criteria.length, 2);
  assert.equal(view.planSection.criteria[0].id, "C1");
  assert.equal(view.specialist.kind, "none");
  assert.equal(view.specialist.approved, true);
  assert.equal(view.runState.exists, false);
  assert.equal(view.runState.corrupt, false);
  assert.equal(view.git.available, true);
  assert.equal(view.git.dirty, false);
  assert.match(view.authorizationNotice, /does not dispatch subagents/);

  const withSpecialist = runplan.buildRunPlanGateView({
    plan: "04-02",
    resolvePayload: baseResolve({
      specialist: {
        kind: "code",
        approved: false,
        mixed: false,
        items: [{ kind: "code", path: "work/code/04-02/CODE-PLAN.md", approved: false, approval_errors: ["missing approval"] }],
      },
    }),
    statusPayload: null,
  });
  assert.equal(withSpecialist.specialist.approved, false);
  assert.equal(withSpecialist.specialist.items[0].approved, false);
  assert.deepEqual(withSpecialist.specialist.items[0].approvalErrors, ["missing approval"]);
});

test("buildRunPlanGateView: existing clean status -> ready, resume normalized without raw dispatch list", () => {
  const statusPayload = {
    ...baseResolve({ run_state: runState, ok: true }),
    drift: [],
    blocking: false,
    resume: {
      cursor: runState.cursor,
      checkpoints: 1,
      last_valid_checkpoint: { at: "t1", valid: true, evidence: ["e1"] },
      dispatches: runState.dispatches,
      delivery: runState.delivery,
    },
  };
  const view = runplan.buildRunPlanGateView({
    plan: "04-02",
    resolvePayload: baseResolve({ run_state: runState }),
    statusPayload,
  });
  assert.equal(view.gate, "ready");
  assert.equal(view.ok, true);
  assert.equal(view.blocking, false);
  assert.equal(view.runState.exists, true);
  assert.equal(view.runState.corrupt, false);
  assert.equal(view.runState.cursor.state, "in_progress");
  assert.equal(view.runState.dispatchCount, 2);
  assert.equal(view.runState.checkpointCount, 1);
  assert.equal(view.resume.checkpointCount, 1);
  assert.equal(view.resume.dispatchCount, 2);
  assert.equal(view.resume.lastValidCheckpoint.evidenceCount, 1);
  assert.equal("dispatches" in view.resume, false);
});

test("buildRunPlanGateView: drift/blocking/corrupt/errors -> blocked with deduped bounded diagnostics", () => {
  const statusPayload = {
    ...baseResolve({ run_state: runState, ok: false }),
    drift: [
      {
        kind: "plan_section_changed",
        expected: "b".repeat(64),
        actual: "c".repeat(64),
      },
      { kind: "specialist_changed", path: "work/code/04-02/CODE-PLAN.md" },
    ],
    blocking: true,
    errors: ["运行记录已存在", "运行记录已存在"],
    warnings: ["mixed plan"],
    resume: { cursor: runState.cursor, checkpoints: 1, dispatches: [], delivery: null },
  };
  const view = runplan.buildRunPlanGateView({
    plan: "04-02",
    resolvePayload: baseResolve({ run_state: runState }),
    statusPayload,
  });
  assert.equal(view.gate, "blocked");
  assert.equal(view.ok, false);
  assert.equal(view.blocking, true);
  assert.equal(view.drift.length, 2);
  assert.equal(view.drift[0].kind, "plan_section_changed");
  assert.equal(view.errors.length, 1);
  assert.deepEqual(view.errors, ["运行记录已存在"]);
  assert.deepEqual(view.warnings, ["mixed plan"]);

  const corrupt = runplan.buildRunPlanGateView({
    plan: "04-02",
    resolvePayload: baseResolve({ run_state: { _corrupt: true } }),
    statusPayload: {
      ...baseResolve({ ok: false, run_state: { _corrupt: true } }),
      blocking: true,
      errors: ["运行记录不可解析"],
    },
  });
  assert.equal(corrupt.gate, "blocked");
  assert.equal(corrupt.runState.exists, true);
  assert.equal(corrupt.runState.corrupt, true);

  const resolveFailed = runplan.buildRunPlanGateView({
    plan: "04-02",
    resolvePayload: baseResolve({
      ok: false,
      errors: ["plan '04-02' 不在 PLAN 声明集 ['04-01'] 内"],
    }),
    statusPayload: null,
  });
  assert.equal(resolveFailed.gate, "blocked");
  assert.equal(resolveFailed.ok, false);
  assert.match(resolveFailed.errors[0], /不在 PLAN 声明集/);
});

test("run-plan module is pure: no Pi/fs/network/child_process imports or write calls", () => {
  const source = readFileSync(path.join(PLUGIN_ROOT, "src", "runplan.ts"), "utf8");
  for (const banned of ["@earendil-works", "node:fs", "node:child_process", "node:net", "writeFile", "execFile"]) {
    assert.equal(source.includes(banned), false, banned);
  }
});
