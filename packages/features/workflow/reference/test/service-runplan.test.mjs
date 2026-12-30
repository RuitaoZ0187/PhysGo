import { test } from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers.mjs";

const serviceMod = await loadTs("src/service.ts");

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
    plan_section: { id: "04-02", title: "Demo", criteria: [{ id: "C1", text: "done" }] },
    specialist: { kind: "none", approved: true, mixed: false, items: [] },
    run_dir: "PhysGo/phases/04-demo/work/run/04-02",
    run_state: null,
    run_report: null,
    git: { available: false, head: null, dirty: null },
    warnings: [],
    errors: [],
    ...overrides,
  };
}

function makeGateway(overrides = {}) {
  const calls = [];
  const runState = {
    schema_version: 1,
    plan_key: "04-02",
    phase: "04",
    created_at: "t0",
    cursor: { kind: "plan", id: null, state: "not_started" },
    dispatches: [],
    checkpoints: [],
    delivery: { status: "in_progress", report: null },
  };
  const gateway = {
    async readProject() {
      return { project_root: "/synthetic/proj", phases: [] };
    },
    async runPlanResolve(cwd, plan) {
      calls.push({ op: "runPlanResolve", cwd, plan });
      return baseResolve({ plan_key: plan, ...(overrides.resolve || {}) });
    },
    async runPlanStatus(cwd, plan) {
      calls.push({ op: "runPlanStatus", cwd, plan });
      return baseResolve({
        plan_key: plan,
        ok: true,
        run_state: runState,
        drift: [],
        blocking: false,
        resume: { cursor: runState.cursor, checkpoints: 0, dispatches: [], delivery: runState.delivery },
        ...(overrides.status || {}),
      });
    },
    async runPlanInit(cwd, plan) {
      calls.push({ op: "runPlanInit", cwd, plan });
      return { ok: true, plan_key: plan, phase: "04", run_dir: `work/run/${plan}`, run_state: runState, errors: [] };
    },
  };
  if (overrides.withState !== false) gateway.runPlanResolve = undefined;
  // rebuild resolve according to withState flag
  gateway.runPlanResolve = async (cwd, plan) => {
    calls.push({ op: "runPlanResolve", cwd, plan });
    return baseResolve({
      plan_key: plan,
      ...(overrides.withState === true ? { run_state: runState } : {}),
      ...(overrides.resolve || {}),
    });
  };
  return { gateway, calls };
}

test("service.runPlanGate: missing run_state -> needs_init and does not call status", async () => {
  const { gateway, calls } = makeGateway({ withState: false });
  const service = serviceMod.createWorkflowService(gateway);
  const view = await service.runPlanGate("/synthetic/proj", "04-02");
  assert.equal(view.kind, "run_plan_gate");
  assert.equal(view.readOnly, true);
  assert.equal(view.planKey, "04-02");
  assert.equal(view.gate, "needs_init");
  assert.equal(view.ok, false);
  assert.equal(view.blocking, false);
  assert.equal(view.runState.exists, false);
  assert.equal(view.planSection.criteria[0].id, "C1");
  assert.deepEqual(calls.map((c) => c.op), ["runPlanResolve"]);
});

test("service.runPlanGate: existing run_state calls status and returns ready/blocked", async () => {
  const { gateway, calls } = makeGateway({ withState: true });
  const service = serviceMod.createWorkflowService(gateway);
  const view = await service.runPlanGate("/synthetic/proj", "04-02");
  assert.equal(view.gate, "ready");
  assert.equal(view.ok, true);
  assert.equal(view.runState.exists, true);
  assert.equal(view.runState.cursor.state, "not_started");
  assert.deepEqual(calls.map((c) => c.op), ["runPlanResolve", "runPlanStatus"]);

  const blocked = serviceMod.createWorkflowService(
    makeGateway({
      withState: true,
      status: {
        ok: false,
        blocking: true,
        drift: [{ kind: "plan_changed", expected: "x", actual: "y" }],
        errors: ["drift detected"],
      },
    }).gateway,
  );
  const blockedView = await blocked.runPlanGate("/synthetic/proj", "04-02");
  assert.equal(blockedView.gate, "blocked");
  assert.equal(blockedView.blocking, true);
  assert.equal(blockedView.drift.length, 1);
  assert.ok(blockedView.errors.some((e) => e.includes("drift")));

  // corrupt run_state also calls status (status reports blocking)
  const corrupt = serviceMod.createWorkflowService(
    makeGateway({ withState: true, resolve: { run_state: { _corrupt: true } }, status: { ok: false, blocking: true, errors: ["corrupt"], run_state: { _corrupt: true } } }).gateway,
  );
  const corruptView = await corrupt.runPlanGate("/synthetic/proj", "04-02");
  assert.equal(corruptView.gate, "blocked");
  assert.equal(corruptView.runState.corrupt, true);
});

test("service.runPlanGate validates plan id and surfaces resolve failure as blocked", async () => {
  const { gateway, calls } = makeGateway({ withState: false });
  const service = serviceMod.createWorkflowService(gateway);
  await assert.rejects(
    () => service.runPlanGate("/synthetic/proj", "bad-plan"),
    (e) => e.code === "INVALID_PARAMS",
  );
  assert.equal(calls.length, 0);

  const failed = serviceMod.createWorkflowService(
    makeGateway({ withState: false, resolve: { ok: false, errors: ["plan not declared"] } }).gateway,
  );
  const view = await failed.runPlanGate("/synthetic/proj", "04-02");
  assert.equal(view.gate, "blocked");
  assert.equal(view.ok, false);
  assert.ok(view.errors.includes("plan not declared"));
});

test("service.runPlanInit delegates to gateway and validates plan id", async () => {
  const { gateway, calls } = makeGateway({ withState: false });
  const service = serviceMod.createWorkflowService(gateway);
  const result = await service.runPlanInit("/synthetic/proj", "04-02");
  assert.equal(result.ok, true);
  assert.equal(result.plan_key, "04-02");
  assert.deepEqual(calls.map((c) => c.op), ["runPlanInit"]);
  await assert.rejects(
    () => service.runPlanInit("/synthetic/proj", "../04-02"),
    (e) => e.code === "INVALID_PARAMS",
  );
  const bare = serviceMod.createWorkflowService({
    async readProject() {
      return {};
    },
  });
  await assert.rejects(
    () => bare.runPlanGate("/p", "04-02"),
    (e) => e.code === "ENGINE_UNAVAILABLE",
  );
  await assert.rejects(
    () => bare.runPlanInit("/p", "04-02"),
    (e) => e.code === "ENGINE_UNAVAILABLE",
  );
});
