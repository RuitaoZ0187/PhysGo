import { test } from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers.mjs";

const serviceMod = await loadTs("src/service.ts");
const gw = await loadTs("src/gateway.ts");

const project = {
  project_root: "/synthetic/proj",
  state_exists: true,
  state_json_valid: true,
  mode: "standard",
  phases: ["02-lit", "04-demo"],
  position: { current_phase: "04", current_plan: "04-02", progress_percent: 10 },
};
const progress = {
  phase_count: 2,
  position: { current_phase: "04", current_plan: "04-02" },
  phases: [],
  notices: [],
  next_action: { schema_version: 1, priority: 6, action_code: "continue_dialogue", requires_human: true, evidence: [] },
};
const phase = {
  phase_dir: "PhysGo/phases/04-demo",
  phase_number: "04",
  phase_found: true,
  has_plans: true,
  phase_status: { plans: { "04-01": { plan_hash: "h" } } },
};

function makeGateway(overrides = {}) {
  const calls = [];
  const gateway = {
    async readProject(cwd) {
      calls.push(["project", cwd]);
      return project;
    },
    async readProgress(cwd) {
      calls.push(["progress", cwd]);
      return progress;
    },
    async readPhase(cwd, phaseNumber) {
      calls.push(["phase", cwd, phaseNumber]);
      return {
        ...phase,
        phase_number: phaseNumber,
        phase_dir: `PhysGo/phases/${phaseNumber}-demo`,
      };
    },
    async readNext(cwd) {
      calls.push(["next", cwd]);
      return { next_action: progress.next_action };
    },
    async readResume(cwd, phaseNumber) {
      calls.push(["resume", cwd, phaseNumber]);
      return {
        ...phase,
        state_exists: true,
        state_json_valid: true,
        state_md_exists: true,
        context_overview: { overview_exists: true, overview_text: "overview" },
        context_recent: [],
      };
    },
    ...overrides,
  };
  return { gateway, calls };
}

test("service.snapshot composes project + progress + per-phase reads", async () => {
  const { gateway, calls } = makeGateway();
  const service = serviceMod.createWorkflowService(gateway);
  const snap = await service.snapshot("/synthetic/proj");
  assert.deepEqual(
    calls.map((c) => c[0] + ":" + (c[2] ?? "")),
    ["project:", "progress:", "phase:02", "phase:04"],
  );
  assert.equal(snap.project.root, "/synthetic/proj");
  assert.deepEqual(
    snap.phases.map((p) => p.phaseId),
    ["02", "04"],
  );
  assert.equal(snap.position.currentPhase, "04");
});

test("service.phase rejects a missing phase", async () => {
  const { gateway } = makeGateway({
    async readPhase() {
      return { phase_found: false, phase_number: "99" };
    },
  });
  const service = serviceMod.createWorkflowService(gateway);
  await assert.rejects(
    () => service.phase("/synthetic/proj", "99"),
    (error) => error && error.code === "PHASE_INVALID",
  );
});

test("service.next returns normalized action and rejects missing next_action", async () => {
  const { gateway } = makeGateway();
  const service = serviceMod.createWorkflowService(gateway);
  const action = await service.next("/synthetic/proj");
  assert.equal(action.actionCode, "continue_dialogue");
  assert.equal(action.readOnly, true);

  const missing = serviceMod.createWorkflowService(
    makeGateway({ async readNext() { return {}; } }).gateway,
  );
  await assert.rejects(
    () => missing.next("/synthetic/proj"),
    (error) => error && error.code === "ENGINE_OUTPUT_INVALID",
  );
});

test("service.resume maps engine NOT_A_PROJECT/STATE_INVALID to read-only view statuses", async () => {
  const notProject = serviceMod.createWorkflowService(
    makeGateway({
      async readResume() {
        throw new gw.WorkflowGatewayError("NOT_A_PROJECT", "not a project");
      },
    }).gateway,
  );
  const view = await notProject.resume("/tmp");
  assert.equal(view.status, "not_a_project");
  assert.equal(view.readOnly, true);

  const stateInvalid = serviceMod.createWorkflowService(
    makeGateway({
      async readResume() {
        throw new gw.WorkflowGatewayError("STATE_INVALID", "bad state");
      },
    }).gateway,
  );
  const invalid = await stateInvalid.resume("/synthetic/proj");
  assert.equal(invalid.status, "state_invalid");
  assert.deepEqual(invalid.reasons, ["STATE_INVALID"]);
});

test("service.resume returns READY with focus phase and context", async () => {
  const { gateway } = makeGateway();
  const service = serviceMod.createWorkflowService(gateway);
  const view = await service.resume("/synthetic/proj", "04");
  assert.equal(view.status, "ready");
  assert.equal(view.readOnly, true);
  assert.equal(view.focusPhase.phaseId, "04");
  assert.equal(view.context.overview, "overview");
});

test("service requires a gateway with readProject", () => {
  assert.throws(
    () => serviceMod.createWorkflowService({}),
    (error) => error && error.code === "ENGINE_UNAVAILABLE",
  );
});

test("service.snapshot reads phase details concurrently while preserving order", async () => {
  let active = 0;
  let maxActive = 0;
  const gateway = {
    async readProject() {
      return { ...project, phases: ["02-demo", "04-demo", "05-demo"] };
    },
    async readProgress() {
      return progress;
    },
    async readPhase(cwd, phaseNumber) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      return { ...phase, phase_number: phaseNumber, phase_dir: `PhysGo/phases/${phaseNumber}-demo` };
    },
  };
  const service = serviceMod.createWorkflowService(gateway);
  const snap = await service.snapshot("/synthetic/proj");
  assert.equal(maxActive >= 2, true, `expected concurrent phase reads, maxActive=${maxActive}`);
  assert.deepEqual(snap.phases.map((p) => p.phaseId), ["02", "04", "05"]);
});
