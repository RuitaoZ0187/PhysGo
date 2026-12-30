import { test } from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers.mjs";

const serviceMod = await loadTs("src/service.ts");

function makeGateway(overrides = {}) {
  const calls = [];
  const gateway = {
    async readProject() {
      return { project_root: "/synthetic/proj", phases: [] };
    },
    async readDiscussion(cwd, phase) {
      calls.push({ op: "readDiscussion", cwd, phase });
      return {
        parsed: {
          exists: true,
          index_ref: "PhysGo/phases/04-x/04-DISCUSSION.md",
          entries: [
            {
              discussion_id: "DISC-2026-12-24-01",
              date: "2026-12-24",
              type: "note",
              status: "open",
              summary: "hello",
              actor: "user",
              supersedes: null,
              raw_pointer: null,
              superseded_by: null,
            },
          ],
          errors: [],
          corrupt: false,
        },
        metrics: {
          count: 1,
          open_count: 1,
          by_type: { note: 1, question: 0, decision: 0, risk: 0 },
          by_status: { open: 1, decided: 0, deferred: 0, superseded: 0 },
        },
      };
    },
    async readPhase(cwd, phase) {
      calls.push({ op: "readPhase", cwd, phase });
      return {
        phase_number: "04",
        phase_found: true,
        phase_dir: "PhysGo/phases/04-x",
        phase_type: "general",
        phase_subtypes: [],
        type_status: "ok",
        has_plans: true,
        phase_completed: false,
        content_alignment_status: "aligned",
        phase_status: { plans: { "04-01": { plan_hash: "h1" } } },
      };
    },
    async readReviewPreflight(cwd, phase) {
      calls.push({ op: "readReviewPreflight", cwd, phase });
      return {
        plan: {
          parsed: true,
          file: "PhysGo/phases/04-x/04-PLAN.md",
          declaration_consistent: true,
          type_decl: { primary_type: "general", subtypes: null },
          declared_plans: ["04-01"],
          errors: [],
          plan_sections: [{ id: "04-01", missing: [], criteria: [{ id: "C1", text: "done" }] }],
        },
        phase_status_error: null,
        plan_checks: {
          "04-01": {
            readiness: { ready: true, state: "final_pass", needs_recheck: false, evidence_version_state: "ok", details: [] },
            plan_section_hash: "h1",
            content_review_inputs_hash: null,
          },
        },
        content_alignment: { status: "aligned", findings: [] },
      };
    },
    async phaseAdd(cwd, input) {
      calls.push({ op: "phaseAdd", cwd, input });
      return { phase_number: "05", padded: "05", directory: "PhysGo/phases/05-demo" };
    },
    async phaseInsert(cwd, after, input) {
      calls.push({ op: "phaseInsert", cwd, after, input });
      return { phase_number: "03", padded: "03" };
    },
    async phaseSetType(cwd, phase, input) {
      calls.push({ op: "phaseSetType", cwd, phase, input });
      return { written: true };
    },
    async phaseRemove(cwd, phase) {
      calls.push({ op: "phaseRemove", cwd, phase });
      return { removed: "04" };
    },
    async phaseSyncPlan(cwd, phase) {
      calls.push({ op: "phaseSyncPlan", cwd, phase });
      return { synced: true };
    },
    async appendDiscussion(cwd, phase, entry) {
      calls.push({ op: "appendDiscussion", cwd, phase, entry });
      return { ok: true, written: true, discussion_id: "DISC-2026-12-24-01" };
    },
    async supersedeDiscussion(cwd, phase, discussionId, reason) {
      calls.push({ op: "supersedeDiscussion", cwd, phase, discussionId, reason });
      return { ok: true, written: true, discussion_id: "DISC-2026-12-24-02", supersedes: discussionId };
    },
    async addDiscussionPointer(cwd, phase, discussionId, summary) {
      calls.push({ op: "addDiscussionPointer", cwd, phase, discussionId, summary });
      return { ok: true, written: true, pointer: `(${phase},${discussionId})` };
    },
    async appendDiscussionRaw(cwd, phase, date, relPath) {
      calls.push({ op: "appendDiscussionRaw", cwd, phase, date, relPath });
      return { ok: true, written: true, raw_pointer: "PhysGo/phases/04-x/work/discussions/2026-12-24.md" };
    },
    async writeAssessment(cwd, phase, plan, relPath) {
      calls.push({ op: "writeAssessment", cwd, phase, plan, relPath });
      return { written: true, plan, acceptance_staled: false, revision: 7 };
    },
    ...overrides,
  };
  return { gateway, calls };
}

test("service.discussion returns normalized read-only DiscussionView", async () => {
  const { gateway, calls } = makeGateway();
  const service = serviceMod.createWorkflowService(gateway);
  const view = await service.discussion("/synthetic/proj", "04");
  assert.equal(view.kind, "discussion_view");
  assert.equal(view.readOnly, true);
  assert.equal(view.phase, "04");
  assert.equal(view.count, 1);
  assert.equal(view.openCount, 1);
  assert.equal(view.entries[0].discussion_id, "DISC-2026-12-24-01");
  assert.equal(view.semanticAcceptance, undefined);
  assert.deepEqual(calls, [{ op: "readDiscussion", cwd: "/synthetic/proj", phase: "04" }]);
});

test("service.reviewPreflight combines phase view + machine bridge and keeps semantic review separate", async () => {
  const { gateway, calls } = makeGateway();
  const service = serviceMod.createWorkflowService(gateway);
  const result = await service.reviewPreflight("/synthetic/proj", "04");
  assert.equal(result.kind, "review_preflight");
  assert.equal(result.readOnly, true);
  assert.equal(result.phase, "04");
  assert.equal(result.planFile.parsed, true);
  assert.equal(result.plans.length, 1);
  assert.equal(result.plans[0].planHashMatches, true);
  assert.equal(result.semanticReview.status, "not_evaluated");
  assert.equal(result.semanticReview.evaluatedByHarness, false);
  assert.deepEqual(
    calls.map((c) => c.op),
    ["readPhase", "readReviewPreflight"],
  );

  const filtered = await service.reviewPreflight("/synthetic/proj", "04", "04-01");
  assert.equal(filtered.targetPlan, "04-01");
  assert.equal(filtered.plans.length, 1);
  const missing = await service.reviewPreflight("/synthetic/proj", "04", "04-99");
  assert.ok(missing.blockers.some((b) => b.code === "target_plan_not_found"));
  await assert.rejects(
    () => service.reviewPreflight("/synthetic/proj", "04", "../bad"),
    (e) => e.code === "INVALID_PARAMS",
  );

  const notFound = serviceMod.createWorkflowService(
    makeGateway({ async readPhase() { return { phase_found: false }; } }).gateway,
  );
  await assert.rejects(
    () => notFound.reviewPreflight("/synthetic/proj", "99"),
    (e) => e.code === "PHASE_INVALID",
  );
});

test("service phase ops and appendDiscussion delegate to gateway without inventing extra fields", async () => {
  const { gateway, calls } = makeGateway();
  const service = serviceMod.createWorkflowService(gateway);
  const added = await service.phaseAdd("/synthetic/proj", {
    description: "Demo",
    type: "general",
    subtypes: [],
  });
  assert.equal(added.phase_number, "05");
  await service.phaseInsert("/synthetic/proj", "02", { description: "Ins", type: "general" });
  await service.phaseSetType("/synthetic/proj", "04", { type: "derivation", subtypes: ["computation"] });
  await service.phaseRemove("/synthetic/proj", "04");
  await service.phaseSyncPlan("/synthetic/proj", "04");
  const appended = await service.appendDiscussion("/synthetic/proj", "04", {
    type: "note",
    status: "open",
    summary: "hello",
  });
  assert.equal(appended.ok, true);
  const superseded = await service.supersedeDiscussion("/synthetic/proj", "04", "DISC-2026-12-24-01", "why");
  assert.equal(superseded.ok, true);
  const pointer = await service.addDiscussionPointer("/synthetic/proj", "04", "DISC-2026-12-24-01", "summary");
  assert.equal(pointer.ok, true);
  const raw = await service.appendDiscussionRaw("/synthetic/proj", "04", "2026-12-24", "raw.md");
  assert.equal(raw.ok, true);
  const assessment = await service.writeAssessment("/synthetic/proj", "04", "04-01", "assessment.json");
  assert.equal(assessment.written, true);
  assert.deepEqual(
    calls.map((c) => c.op),
    ["phaseAdd", "phaseInsert", "phaseSetType", "phaseRemove", "phaseSyncPlan", "appendDiscussion", "supersedeDiscussion", "addDiscussionPointer", "appendDiscussionRaw", "writeAssessment"],
  );
  assert.deepEqual(calls[5].entry, { type: "note", status: "open", summary: "hello" });
  assert.deepEqual(calls[6], {
    op: "supersedeDiscussion",
    cwd: "/synthetic/proj",
    phase: "04",
    discussionId: "DISC-2026-12-24-01",
    reason: "why",
  });
  assert.deepEqual(calls[7], {
    op: "addDiscussionPointer",
    cwd: "/synthetic/proj",
    phase: "04",
    discussionId: "DISC-2026-12-24-01",
    summary: "summary",
  });

  const bare = serviceMod.createWorkflowService(
    makeGateway({
      phaseAdd: undefined,
      appendDiscussion: undefined,
    }).gateway,
  );
  await assert.rejects(
    () => bare.phaseAdd("/p", { description: "x", type: "general" }),
    (e) => e.code === "ENGINE_UNAVAILABLE",
  );
  await assert.rejects(
    () => bare.appendDiscussion("/p", "04", { type: "note", status: "open", summary: "x" }),
    (e) => e.code === "ENGINE_UNAVAILABLE",
  );
});
