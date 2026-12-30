import { test } from "node:test";
import assert from "node:assert/strict";
import { loadTs } from "./helpers.mjs";

const gw = await loadTs("src/gateway.ts");

test("gateway builds fixed argv lists and passes sanitized env/cwd/timeout", async () => {
  const calls = [];
  const runner = async (args, options) => {
    calls.push({ args, options });
    return { stdout: JSON.stringify({ ok: true, op: args.join(" ") }) };
  };
  const gateway = gw.createEngineGateway({ engineBin: "/fake/physgo", timeoutMs: 1234, maxOutputBytes: 65536, runner });
  const cwd = "/synthetic/project";

  const project = await gateway.readProject(cwd);
  assert.equal(project.ok, true);
  await gateway.readPhase(cwd, "04");
  await gateway.readProgress(cwd);
  await gateway.readNext(cwd);
  await gateway.readResume(cwd, "04");
  await gateway.readResume(cwd);

  assert.deepEqual(
    calls.map((c) => c.args),
    [
      ["load", "project", "--cwd", cwd],
      ["load", "phase-op", "04", "--cwd", cwd],
      ["progress", "json", "--cwd", cwd],
      ["suggest-next", "--cwd", cwd],
      ["load", "resume-work", "04", "--cwd", cwd],
      ["load", "resume-work", "--cwd", cwd],
    ],
  );
  for (const call of calls) {
    assert.equal(call.options.cwd, "/fake");
    assert.notEqual(call.options.cwd, cwd);
    assert.equal(call.args.includes(cwd), true);
    assert.equal(call.options.timeout, 1234);
    assert.equal(call.options.maxBuffer, 65536);
    assert.deepEqual(Object.keys(call.options.env).sort(), [
      "LANG",
      "LC_ALL",
      "PATH",
      "PYTHONIOENCODING",
      "PYTHONUTF8",
    ]);
    assert.equal(call.options.env.PATH, "/usr/local/bin:/usr/bin:/bin");
    assert.equal(call.options.env.HOME, undefined);
  }
});

test("gateway rejects invalid phase args before invoking the engine", async () => {
  let called = 0;
  const gateway = gw.createEngineGateway({
    engineBin: "/fake/physgo",
    runner: async () => {
      called += 1;
      return { stdout: "{}" };
    },
  });
  for (const bad of ["", "0000", "../04", "04;rm -rf /", "04 05", "abc", "-1", null]) {
    await assert.rejects(
      () => gateway.readPhase("/synthetic/project", bad),
      (error) => error && error.code === "PHASE_INVALID",
      String(bad),
    );
  }
  assert.equal(called, 0);
});

test("gateway maps engine error JSON, missing binary, non-JSON, and non-object output", async () => {
  const notProject = gw.createEngineGateway({
    engineBin: "/fake/physgo",
    runner: async () => {
      const error = new Error("exit 1");
      error.stdout = JSON.stringify({ schema_version: 1, error: "not a PhysGo project root: /tmp (no PhysGo/ directory found)" });
      throw error;
    },
  });
  await assert.rejects(
    () => notProject.readProject("/tmp"),
    (error) => error && error.code === "NOT_A_PROJECT",
  );

  const missing = gw.createEngineGateway({
    engineBin: "/fake/physgo",
    runner: async () => {
      const error = new Error("spawn failed");
      error.code = "ENOENT";
      throw error;
    },
  });
  await assert.rejects(
    () => missing.readProject("/synthetic/project"),
    (error) => error && error.code === "ENGINE_UNAVAILABLE",
  );

  const badJson = gw.createEngineGateway({
    engineBin: "/fake/physgo",
    runner: async () => ({ stdout: "not json" }),
  });
  await assert.rejects(
    () => badJson.readProject("/synthetic/project"),
    (error) => error && error.code === "ENGINE_OUTPUT_INVALID",
  );

  const badShape = gw.createEngineGateway({
    engineBin: "/fake/physgo",
    runner: async () => ({ stdout: "[]" }),
  });
  await assert.rejects(
    () => badShape.readProject("/synthetic/project"),
    (error) => error && error.code === "ENGINE_OUTPUT_INVALID",
  );

  const jsonError = gw.createEngineGateway({
    engineBin: "/fake/physgo",
    runner: async () => ({ stdout: JSON.stringify({ error: "state.json parse failed" }) }),
  });
  await assert.rejects(
    () => jsonError.readProject("/synthetic/project"),
    (error) => error && error.code === "STATE_INVALID",
  );
});

test("gateway constructor requires a non-empty engineBin", () => {
  assert.throws(
    () => gw.createEngineGateway({ engineBin: "" }),
    (error) => error && error.code === "ENGINE_UNAVAILABLE",
  );
});

test("gateway readStateValidate accepts exit code 2 JSON and readState uses fixed argv", async () => {
  const calls = [];
  const runner = async (args) => {
    calls.push(args);
    if (args[1] === "validate") {
      const error = new Error("exit 2");
      error.code = 2;
      error.stdout = JSON.stringify({
        valid: false,
        diverged: true,
        mirror_sync_pending: false,
        issues: [],
        divergences: [],
      });
      throw error;
    }
    return { stdout: JSON.stringify({ position: {}, state_revision: 0 }) };
  };
  const gateway = gw.createEngineGateway({ engineBin: "/fake/physgo", runner });
  const validation = await gateway.readStateValidate("/synthetic/project");
  assert.equal(validation.valid, false);
  assert.equal(validation.diverged, true);
  const state = await gateway.readState("/synthetic/project");
  assert.equal(state.state_revision, 0);
  assert.deepEqual(calls, [
    ["state", "validate", "--cwd", "/synthetic/project"],
    ["state", "get", "--cwd", "/synthetic/project"],
  ]);
});

test("gateway clearDirty uses fixed static script, validated args, and minimal env", async () => {
  const calls = [];
  const runner = async (args, options) => {
    calls.push({ args, options });
    return { stdout: JSON.stringify({ written: true, dirty: false, revision: 4, last_saved_revision: 1 }) };
  };
  const gateway = gw.createEngineGateway({
    engineBin: "/fake/physgo",
    engineRoot: "/fake/engine",
    pythonBin: "python3",
    timeoutMs: 1234,
    maxOutputBytes: 65536,
    runner,
  });
  const result = await gateway.clearDirty("/synthetic/project", "04", 3);
  assert.equal(result.written, true);
  assert.equal(result.revision, 4);
  assert.equal(calls.length, 1);
  const { args, options } = calls[0];
  assert.deepEqual(args.slice(0, 5), ["-I", "-B", "-X", "utf8", "-c"]);
  assert.match(args[5], /from physgo import status_ops/);
  assert.match(args[5], /clear_dirty\(root, phase, expected_revision=expected\)/);
  assert.match(args[5], /sys\.path\.insert\(0, sys\.argv\[1\]\)/);
  assert.deepEqual(args.slice(6), ["/fake/engine/src", "/synthetic/project", "04", "3"]);
  assert.equal(options.cwd, "/fake");
  assert.equal(options.timeout, 1234);
  assert.equal(options.maxBuffer, 65536);
  assert.equal(options.env.PYTHONPATH, undefined);
  assert.equal(options.env.PYTHONDONTWRITEBYTECODE, undefined);
  assert.equal(options.env.PYTHONNOUSERSITE, undefined);
  assert.equal(options.env.HOME, undefined);
  assert.equal(options.env.PATH, "/usr/local/bin:/usr/bin:/bin");

  let badCalls = 0;
  const badGateway = gw.createEngineGateway({
    engineBin: "/fake/physgo",
    engineRoot: "/fake/engine",
    runner: async () => {
      badCalls += 1;
      return { stdout: "{}" };
    },
  });
  for (const [phase, expected] of [
    ["../04", 3],
    ["04", -1],
    ["04", 1.5],
    ["04", "3"],
    ["04", true],
    ["04", Number.NaN],
  ]) {
    await assert.rejects(() => badGateway.clearDirty("/synthetic/project", phase, expected));
  }
  assert.equal(badCalls, 0);
});

test("gateway clearDirty maps malformed/timeout to WRITE_RESULT_UNKNOWN and spawn errors to ENGINE_UNAVAILABLE", async () => {
  const make = (runner) =>
    gw.createEngineGateway({
      engineBin: "/fake/physgo",
      engineRoot: "/fake/engine",
      runner,
    });

  await assert.rejects(
    () => make(async () => ({ stdout: JSON.stringify({ ok: true }) })).clearDirty("/p", "04", 3),
    (e) => e.code === "WRITE_RESULT_UNKNOWN",
  );
  await assert.rejects(
    () => make(async () => ({ stdout: "not json" })).clearDirty("/p", "04", 3),
    (e) => e.code === "WRITE_RESULT_UNKNOWN",
  );
  await assert.rejects(
    () =>
      make(async () => {
        const error = new Error("timeout");
        error.killed = true;
        throw error;
      }).clearDirty("/p", "04", 3),
    (e) => e.code === "WRITE_RESULT_UNKNOWN",
  );
  await assert.rejects(
    () =>
      make(async () => {
        const error = new Error("missing python");
        error.code = "ENOENT";
        throw error;
      }).clearDirty("/p", "04", 3),
    (e) => e.code === "ENGINE_UNAVAILABLE",
  );
  const conflict = await make(async () => {
    const error = new Error("engine rejected");
    error.code = 1;
    error.stdout = JSON.stringify({
      written: false,
      error_code: "revision_conflict",
      error: "revision mismatch",
      blockers: ["revision_conflict"],
    });
    throw error;
  }).clearDirty("/p", "04", 3);
  assert.equal(conflict.written, false);
  assert.equal(conflict.error_code, "revision_conflict");

  const rejected = await make(async () => ({
    stdout: JSON.stringify({
      written: false,
      error_code: "revision_conflict",
      error: "revision mismatch: expected 3, current 4",
      blockers: ["revision_conflict"],
    }),
  })).clearDirty("/p", "04", 3);
  assert.equal(rejected.written, false);
  assert.equal(rejected.error_code, "revision_conflict");
});

test("gateway discussion/review read bridges use fixed static scripts and minimal env", async () => {
  const calls = [];
  const runner = async (args, options) => {
    calls.push({ args, options });
    if (args[5].includes("parse_phase_discussion_index")) {
      return {
        stdout: JSON.stringify({
          parsed: { exists: true, index_ref: "PhysGo/phases/04-x/04-DISCUSSION.md", entries: [], errors: [], corrupt: false },
          metrics: { count: 0, open_count: 0, by_type: {}, by_status: {} },
        }),
      };
    }
    return {
      stdout: JSON.stringify({
        plan: { parsed: true, declared_plans: [], errors: [], plan_sections: [], type_decl: {}, declaration_consistent: true },
        phase_status_error: null,
        plan_checks: {},
        content_alignment: { status: "aligned", findings: [] },
      }),
    };
  };
  const gateway = gw.createEngineGateway({
    engineBin: "/fake/physgo",
    engineRoot: "/fake/engine",
    timeoutMs: 1234,
    maxOutputBytes: 65536,
    runner,
  });
  const discussion = await gateway.readDiscussion("/synthetic/project", "04");
  assert.equal(discussion.parsed.exists, true);
  const review = await gateway.readReviewPreflight("/synthetic/project", "04");
  assert.equal(review.content_alignment.status, "aligned");
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.deepEqual(call.args.slice(0, 5), ["-I", "-B", "-X", "utf8", "-c"]);
    assert.deepEqual(call.args.slice(6), ["/fake/engine/src", "/synthetic/project", "04"]);
    assert.equal(call.options.cwd, "/fake");
    assert.equal(call.options.timeout, 1234);
    assert.equal(call.options.maxBuffer, 65536);
    assert.equal(call.options.env.PYTHONPATH, undefined);
    assert.equal(call.options.env.HOME, undefined);
    assert.equal(call.options.env.PATH, "/usr/local/bin:/usr/bin:/bin");
  }
  assert.match(calls[0].args[5], /parse_phase_discussion_index/);
  assert.match(calls[0].args[5], /discussion_metrics/);
  assert.match(calls[1].args[5], /parse_phase_plan/);
  assert.match(calls[1].args[5], /assessment_readiness/);
  assert.match(calls[1].args[5], /content_alignment\.check_phase/);
  await assert.rejects(
    () => gateway.readDiscussion("/synthetic/project", "../04"),
    (e) => e.code === "PHASE_INVALID",
  );
});

test("gateway phase ops build fixed argv and reject force/purge/invalid input before execution", async () => {
  const calls = [];
  const runner = async (args) => {
    calls.push(args);
    return { stdout: JSON.stringify({ phase_number: "05", padded: "05", directory: "PhysGo/phases/05-x" }) };
  };
  const gateway = gw.createEngineGateway({ engineBin: "/fake/physgo", runner });
  const cwd = "/synthetic/project";

  await gateway.phaseAdd(cwd, { description: "Demo phase", type: "computation", subtypes: ["derivation"] });
  await gateway.phaseInsert(cwd, "02", { description: "Inserted", type: "general" });
  await gateway.phaseSetType(cwd, "04", { type: "literature", subtypes: ["derivation"] });
  await gateway.phaseRemove(cwd, "04");
  await gateway.phaseSyncPlan(cwd, "04");

  assert.deepEqual(calls, [
    ["phase", "add", "Demo phase", "--type", "computation", "--subtype", "derivation", "--cwd", cwd],
    ["phase", "insert", "02", "Inserted", "--type", "general", "--cwd", cwd],
    ["phase", "set-type", "04", "--type", "literature", "--subtype", "derivation", "--cwd", cwd],
    ["phase", "remove", "04", "--cwd", cwd],
    ["phase", "sync-plan", "04", "--cwd", cwd],
  ]);
  for (const args of calls) {
    assert.equal(args.includes("--force"), false);
    assert.equal(args.includes("--purge"), false);
  }

  let badCalls = 0;
  const badGateway = gw.createEngineGateway({
    engineBin: "/fake/physgo",
    runner: async () => {
      badCalls += 1;
      return { stdout: "{}" };
    },
  });
  for (const fn of [
    () => badGateway.phaseAdd(cwd, { description: "x\ny", type: "general" }),
    () => badGateway.phaseAdd(cwd, { description: "-x", type: "general" }),
    () => badGateway.phaseAdd(cwd, { description: "x", type: "bogus" }),
    () => badGateway.phaseAdd(cwd, { description: "x", type: "general", subtypes: ["general"] }),
    () => badGateway.phaseInsert(cwd, "../2", { description: "x", type: "general" }),
    () => badGateway.phaseSetType(cwd, "04", { type: "general", subtypes: ["bogus"] }),
    () => badGateway.phaseRemove(cwd, "04 --purge"),
    () => badGateway.phaseSyncPlan(cwd, ""),
  ]) {
    await assert.rejects(fn);
  }
  assert.equal(badCalls, 0);
});

test("gateway phase op failures map to PHASE_OP_FAILED without retrying", async () => {
  const gateway = gw.createEngineGateway({
    engineBin: "/fake/physgo",
    runner: async () => {
      const error = new Error("exit 1");
      error.stdout = JSON.stringify({ schema_version: 1, error: "phase 04 has SUMMARY.md — refuse to delete" });
      throw error;
    },
  });
  await assert.rejects(
    () => gateway.phaseRemove("/p", "04"),
    (e) => e.code === "PHASE_OP_FAILED" && e.message.includes("SUMMARY.md"),
  );
  const silent = gw.createEngineGateway({
    engineBin: "/fake/physgo",
    runner: async () => ({ stdout: JSON.stringify({ error: "phase not found" }) }),
  });
  await assert.rejects(
    () => silent.phaseSyncPlan("/p", "99"),
    (e) => e.code === "PHASE_OP_FAILED" && e.message.includes("phase not found"),
  );
});

test("gateway run-plan ops accept exit 1/2 JSON payloads, use fixed argv, and reject invalid plan ids", async () => {
  const calls = [];
  const runner = async (args) => {
    calls.push(args);
    if (args[1] === "resolve") {
      const error = new Error("exit 1");
      error.code = 1;
      error.stdout = JSON.stringify({ ok: false, plan_key: "04-02", errors: ["plan missing"], run_state: null });
      throw error;
    }
    if (args[1] === "status") {
      const error = new Error("exit 2");
      error.code = 2;
      error.stdout = JSON.stringify({
        ok: false,
        plan_key: "04-02",
        blocking: true,
        drift: [{ kind: "plan_changed" }],
        errors: ["drift"],
        run_state: { plan_key: "04-02" },
      });
      throw error;
    }
    return { stdout: JSON.stringify({ ok: true, plan_key: args[2], errors: [] }) };
  };
  const gateway = gw.createEngineGateway({ engineBin: "/fake/physgo", runner });
  const cwd = "/synthetic/project";
  const resolve = await gateway.runPlanResolve(cwd, "04-02");
  assert.equal(resolve.ok, false);
  assert.equal(resolve.errors[0], "plan missing");
  const status = await gateway.runPlanStatus(cwd, "04-02");
  assert.equal(status.blocking, true);
  assert.equal(status.drift[0].kind, "plan_changed");
  const init = await gateway.runPlanInit(cwd, "04-02");
  assert.equal(init.ok, true);
  assert.deepEqual(calls, [
    ["run-plan", "resolve", "04-02", "--cwd", cwd],
    ["run-plan", "status", "04-02", "--cwd", cwd],
    ["run-plan", "init", "04-02", "--cwd", cwd],
  ]);
  for (const args of calls) assert.equal(args.includes("--force"), false);

  let badCalls = 0;
  const bad = gw.createEngineGateway({
    engineBin: "/fake/physgo",
    runner: async () => {
      badCalls += 1;
      return { stdout: "{}" };
    },
  });
  for (const [method, plan] of [
    ["runPlanResolve", "bad-plan"],
    ["runPlanStatus", "../04-02"],
    ["runPlanInit", ""],
    ["runPlanInit", "04-02-x"],
  ]) {
    await assert.rejects(() => bad[method]("/p", plan));
  }
  assert.equal(badCalls, 0);

  const failing = gw.createEngineGateway({
    engineBin: "/fake/physgo",
    runner: async () => {
      const error = new Error("exit 1");
      error.code = 1;
      error.stdout = JSON.stringify({ schema_version: 1, error: "project lock insecure" });
      throw error;
    },
  });
  await assert.rejects(
    () => failing.runPlanInit("/p", "04-02"),
    (e) => e.code === "RUN_PLAN_FAILED" && e.message.includes("lock insecure"),
  );
});

test("gateway supersedeDiscussion/addDiscussionPointer use fixed scripts and validate input", async () => {
  const calls = [];
  const runner = async (args) => {
    calls.push(args);
    if (args[5].includes("supersede_discussion_entry")) {
      return {
        stdout: JSON.stringify({
          ok: true,
          written: true,
          appended: true,
          discussion_id: "DISC-2026-12-24-03",
          date: "2026-12-24",
          type: "note",
          status: "open",
          summary: "superseded reason",
          supersedes: "DISC-2026-12-24-01",
          old_preserved: true,
        }),
      };
    }
    return {
      stdout: JSON.stringify({
        ok: true,
        written: true,
        pointer: "(04,DISC-2026-12-24-02)",
        bullet: "- (04,DISC-2026-12-24-02)：decision pointer",
        file: "PhysGo/CONTEXT.md",
      }),
    };
  };
  const gateway = gw.createEngineGateway({
    engineBin: "/fake/physgo",
    engineRoot: "/fake/engine",
    runner,
  });
  const sup = await gateway.supersedeDiscussion(
    "/synthetic/project",
    "04",
    "DISC-2026-12-24-01",
    "superseded reason",
  );
  assert.equal(sup.ok, true);
  assert.equal(sup.supersedes, "DISC-2026-12-24-01");
  const ptr = await gateway.addDiscussionPointer(
    "/synthetic/project",
    "04",
    "DISC-2026-12-24-02",
    "decision pointer",
  );
  assert.equal(ptr.pointer, "(04,DISC-2026-12-24-02)");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].slice(0, 5), ["-I", "-B", "-X", "utf8", "-c"]);
  assert.match(calls[0][5], /supersede_discussion_entry/);
  assert.deepEqual(calls[0].slice(6), [
    "/fake/engine/src",
    "/synthetic/project",
    "04",
    "DISC-2026-12-24-01",
    "superseded reason",
  ]);
  assert.match(calls[1][5], /project_context_add_discussion_pointer/);
  assert.deepEqual(calls[1].slice(6), [
    "/fake/engine/src",
    "/synthetic/project",
    "04",
    "DISC-2026-12-24-02",
    "decision pointer",
  ]);

  let badCalls = 0;
  const bad = gw.createEngineGateway({
    engineBin: "/fake/physgo",
    engineRoot: "/fake/engine",
    runner: async () => {
      badCalls += 1;
      return { stdout: "{}" };
    },
  });
  for (const fn of [
    () => bad.supersedeDiscussion("/p", "../04", "DISC-2026-12-24-01", "x"),
    () => bad.supersedeDiscussion("/p", "04", "DISC-bad", "x"),
    () => bad.supersedeDiscussion("/p", "04", "DISC-2026-12-24-01", "nel\u0085break"),
    () => bad.supersedeDiscussion("/p", "04", "DISC-2026-12-24-01", "x".repeat(801)),
    () => bad.addDiscussionPointer("/p", "04", "DISC-bad", "x"),
    () => bad.addDiscussionPointer("/p", "04", "DISC-2026-12-24-01", "line\nbreak"),
    () => bad.addDiscussionPointer("/p", "04", "DISC-2026-12-24-01", "x".repeat(401)),
  ]) {
    await assert.rejects(fn);
  }
  assert.equal(badCalls, 0);
});

test("gateway appendDiscussionRaw/writeAssessment use fixed scripts and validate paths", async () => {
  const calls = [];
  const runner = async (args) => {
    calls.push(args);
    if (args[5].includes("write_authorized_discussion_raw")) {
      return {
        stdout: JSON.stringify({
          ok: true,
          written: true,
          relpath: "PhysGo/phases/04-x/work/discussions/2026-12-24.md",
          raw_pointer: "PhysGo/phases/04-x/work/discussions/2026-12-24.md",
          date: "2026-12-24",
          discussion_registered: false,
        }),
      };
    }
    return {
      stdout: JSON.stringify({ written: true, plan: "04-01", acceptance_staled: false, revision: 7 }),
    };
  };
  const gateway = gw.createEngineGateway({
    engineBin: "/fake/physgo",
    engineRoot: "/fake/engine",
    runner,
  });
  const raw = await gateway.appendDiscussionRaw(
    "/synthetic/project",
    "04",
    "2026-12-24",
    "raw-source.md",
  );
  assert.equal(raw.ok, true);
  assert.equal(raw.raw_pointer, "PhysGo/phases/04-x/work/discussions/2026-12-24.md");
  const assessment = await gateway.writeAssessment(
    "/synthetic/project",
    "04",
    "4-1",
    "assessment.json",
  );
  assert.equal(assessment.written, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].slice(0, 5), ["-I", "-B", "-X", "utf8", "-c"]);
  assert.match(calls[0][5], /write_authorized_discussion_raw/);
  assert.deepEqual(calls[0].slice(6), [
    "/fake/engine/src",
    "/synthetic/project",
    "04",
    "2026-12-24",
    "raw-source.md",
  ]);
  assert.match(calls[1][5], /status_ops\.write_assessment/);
  assert.deepEqual(calls[1].slice(6), [
    "/fake/engine/src",
    "/synthetic/project",
    "04",
    "04-01",
    "assessment.json",
  ]);

  let badCalls = 0;
  const bad = gw.createEngineGateway({
    engineBin: "/fake/physgo",
    engineRoot: "/fake/engine",
    runner: async () => {
      badCalls += 1;
      return { stdout: "{}" };
    },
  });
  for (const fn of [
    () => bad.appendDiscussionRaw("/p", "../04", "2026-12-24", "raw.md"),
    () => bad.appendDiscussionRaw("/p", "04", "bad-date", "raw.md"),
    () => bad.appendDiscussionRaw("/p", "04", "2026-12-24", "../raw.md"),
    () => bad.appendDiscussionRaw("/p", "04", "2026-12-24", "/abs/raw.md"),
    () => bad.appendDiscussionRaw("/p", "04", "2026-12-24", "http://evil/x"),
    () => bad.writeAssessment("/p", "04", "bad-plan", "a.json"),
    () => bad.writeAssessment("/p", "../04", "04-01", "a.json"),
    () => bad.writeAssessment("/p", "04", "04-01", "../a.json"),
    () => bad.writeAssessment("/p", "04", "04-01", "C:foo"),
  ]) {
    await assert.rejects(fn);
  }
  assert.equal(badCalls, 0);
});

test("gateway appendDiscussion validates input and uses a fixed static script with JSON argv", async () => {
  const calls = [];
  const runner = async (args, options) => {
    calls.push({ args, options });
    return {
      stdout: JSON.stringify({
        ok: true,
        written: true,
        appended: true,
        discussion_id: "DISC-2026-12-24-01",
        date: "2026-12-24",
        type: "decision",
        status: "decided",
        summary: "pick approach A",
        file: "/synthetic/project/PhysGo/phases/04-x/04-DISCUSSION.md",
      }),
    };
  };
  const gateway = gw.createEngineGateway({
    engineBin: "/fake/physgo",
    engineRoot: "/fake/engine",
    runner,
  });
  const result = await gateway.appendDiscussion("/synthetic/project", "04", {
    type: "decision",
    status: "decided",
    summary: "pick approach A",
  });
  assert.equal(result.ok, true);
  assert.equal(result.discussion_id, "DISC-2026-12-24-01");
  assert.equal(calls.length, 1);
  const { args, options } = calls[0];
  assert.deepEqual(args.slice(0, 5), ["-I", "-B", "-X", "utf8", "-c"]);
  assert.match(args[5], /append_discussion_entry/);
  assert.equal(args[6], "/fake/engine/src");
  assert.equal(args[7], "/synthetic/project");
  assert.equal(args[8], "04");
  assert.deepEqual(JSON.parse(args[9]), {
    type: "decision",
    status: "decided",
    summary: "pick approach A",
  });
  assert.equal(options.cwd, "/fake");
  assert.equal(options.env.PYTHONPATH, undefined);
  assert.equal(options.env.HOME, undefined);

  let badCalls = 0;
  const badGateway = gw.createEngineGateway({
    engineBin: "/fake/physgo",
    engineRoot: "/fake/engine",
    runner: async () => {
      badCalls += 1;
      return { stdout: "{}" };
    },
  });
  for (const entry of [
    { type: "bogus", status: "open", summary: "x" },
    { type: "note", status: "bogus", summary: "x" },
    { type: "note", status: "open", summary: "" },
    { type: "note", status: "open", summary: "line\nbreak" },
    { type: "note", status: "open", summary: "x", date: "2026-12-24" },
    { type: "note", status: "open", summary: "x", supersedes: "DISC-2026-12-24-01" },
    { type: "note", status: "open", summary: "x", extra: true },
  ]) {
    await assert.rejects(() => badGateway.appendDiscussion("/p", "04", entry));
  }
  assert.equal(badCalls, 0);
});

test("gateway save-content owner ops use fixed Python bridges with validated args", async () => {
  const calls = [];
  const runner = async (args, options) => {
    calls.push({ args, options });
    return { stdout: JSON.stringify({ ok: true, written: true, updated: true }) };
  };
  const gateway = gw.createEngineGateway({
    engineBin: "/fake/physgo",
    engineRoot: "/fake/engine",
    runner,
  });
  const cwd = "/synthetic/project";
  await gateway.appendContextEntry(cwd, "04", "04-03", "checked C1 with evidence");
  await gateway.updateContextOverview(cwd, "当前焦点：Phase 04\n未完成主线：report");
  await gateway.statePatch(cwd, [{ field: "Last Activity Description", value: "done" }]);
  await gateway.stateAddDecision(cwd, { phase: "04", summary: "choose A", rationale: "lower risk" });
  await gateway.stateSetOpenQuestions(cwd, ["is C2 done?"]);
  await gateway.stateSetPendingTodos(cwd, ["write report"]);
  await gateway.stateRecordSession(cwd, { stoppedAt: "Saved at 2026-12-25" });
  await gateway.addResult(cwd, { id: "RES-1", description: "result", phase: "04", verified: true });
  await gateway.addDeficiency(cwd, {
    symptom: "missing",
    expected: "present",
    actual: "absent",
    evidence: "work/reviews/04-VERIFY.md",
    phase: "04",
    plan: "04-03",
    surface: "skill",
    status: "candidate",
  });

  assert.equal(calls.length, 9);
  for (const call of calls) {
    assert.deepEqual(call.args.slice(0, 5), ["-I", "-B", "-X", "utf8", "-c"]);
    assert.equal(call.args[6], "/fake/engine/src");
    assert.equal(call.args[7], cwd);
    assert.equal(call.options.cwd, "/fake");
    assert.equal(call.options.env.PYTHONPATH, undefined);
    assert.equal(call.options.env.HOME, undefined);
  }
  // context append: script, engine_src, cwd, phase, plan, entry
  assert.deepEqual(calls[0].args.slice(8), ["04", "04-03", "checked C1 with evidence"]);
  assert.match(calls[0].args[5], /append_context_entry/);
  assert.deepEqual(calls[1].args.slice(8), ["当前焦点：Phase 04\n未完成主线：report"]);
  assert.deepEqual(JSON.parse(calls[2].args[8]), ["Last Activity Description", "done"]);
  assert.deepEqual(calls[3].args.slice(8), ["04", "choose A", "lower risk"]);
  assert.equal(calls[4].args[8], "open_questions");
  assert.deepEqual(JSON.parse(calls[4].args[9]), ["is C2 done?"]);
  assert.equal(calls[5].args[8], "pending_todos");
  assert.deepEqual(calls[6].args.slice(8), ["Saved at 2026-12-25", "PhysGo/CONTEXT.md"]);
  assert.deepEqual(JSON.parse(calls[7].args[8]), { id: "RES-1", description: "result", phase: "04", verified: true });
  assert.equal(JSON.parse(calls[8].args[8]).status, "candidate");
  assert.equal(JSON.parse(calls[8].args[8]).source, undefined);
});

test("gateway save-content ops reject invalid params before calling the engine", async () => {
  let called = 0;
  const gateway = gw.createEngineGateway({
    engineBin: "/fake/physgo",
    engineRoot: "/fake/engine",
    runner: async () => {
      called += 1;
      return { stdout: "{}" };
    },
  });
  const cases = [
    () => gateway.appendContextEntry("/p", "bad", "04-01", "x"),
    () => gateway.appendContextEntry("/p", "04", "05-01", "x"),
    () => gateway.appendContextEntry("/p", "04", "04-01", "line\nbreak"),
    () => gateway.updateContextOverview("/p", ""),
    () => gateway.updateContextOverview("/p", "bad\u0000text"),
    () => gateway.statePatch("/p", []),
    () => gateway.statePatch("/p", [{ field: "-bad", value: "x" }]),
    () => gateway.statePatch("/p", [{ field: "Status", value: "x", extra: 1 }]),
    () => gateway.stateAddDecision("/p", { summary: "" }),
    () => gateway.stateSetOpenQuestions("/p", "not-array"),
    () => gateway.stateRecordSession("/p", { stoppedAt: "ok", resumeFile: "other.md" }),
    () => gateway.addResult("/p", { id: "bad id", description: "x" }),
    () => gateway.addResult("/p", { id: "R1", description: "x", verified: "yes" }),
    () => gateway.addDeficiency("/p", { symptom: "s", expected: "e", actual: "a", evidence: "ev", plan: "04-01" }),
    () => gateway.addDeficiency("/p", { symptom: "s", expected: "e", actual: "a", evidence: "ev", surface: "other" }),
  ];
  for (const fn of cases) {
    await assert.rejects(fn, (error) => error instanceof gw.WorkflowGatewayError);
  }
  assert.equal(called, 0);
});

test("gateway content-review/close owner ops use fixed bridges and validate closed payloads", async () => {
  const calls = [];
  const runner = async (args, options) => {
    calls.push({ args, options });
    return { stdout: JSON.stringify({ ok: true, written: true }) };
  };
  const gateway = gw.createEngineGateway({ engineBin: "/fake/physgo", engineRoot: "/fake/engine", runner });
  const cwd = "/synthetic/project";
  const cr = await gateway.recordContentReview(cwd, "04", "04-03", {
    status: "pass",
    reviewer: "phy-content-review",
    summaryTitle: "Plan 04-03 Summary",
    summaryMd: "结果...\n证据...\n验证...\n限制...",
    entry: "closed content review",
  });
  assert.equal(cr.ok, true);
  const close = await gateway.closePlan(cwd, "04", "04-03", {
    summaryTitle: "Plan 04-03 Summary",
    summaryMd: "结果...\n证据...\n验证...\n限制...",
    entry: "closed",
    evidencePaths: ["work/reviews/04-VERIFY.md"],
    snapshotId: "snap-1",
    expectedRevision: 7,
  });
  assert.equal(close.ok, true);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.deepEqual(call.args.slice(0, 5), ["-I", "-B", "-X", "utf8", "-c"]);
    assert.equal(call.args[6], "/fake/engine/src");
    assert.equal(call.args[7], cwd);
    assert.equal(call.options.cwd, "/fake");
    assert.equal(call.options.env.PYTHONPATH, undefined);
  }
  assert.deepEqual(calls[0].args.slice(8, 10), ["04", "04-03"]);
  assert.match(calls[0].args[5], /record_content_review/);
  const crPayload = JSON.parse(calls[0].args[10]);
  assert.equal(crPayload.status, "pass");
  assert.equal(crPayload.reviewer, "phy-content-review");
  assert.equal(crPayload.summary_title, "Plan 04-03 Summary");
  assert.equal(crPayload.scope, undefined);
  assert.match(calls[1].args[5], /close_plan/);
  const closePayload = JSON.parse(calls[1].args[10]);
  assert.deepEqual(closePayload.evidence_paths, ["work/reviews/04-VERIFY.md"]);
  assert.equal(closePayload.snapshot_id, "snap-1");
  assert.equal(closePayload.expected_revision, 7);

  let badCalls = 0;
  const badGateway = gw.createEngineGateway({
    engineBin: "/fake/physgo",
    engineRoot: "/fake/engine",
    runner: async () => {
      badCalls += 1;
      return { stdout: "{}" };
    },
  });
  for (const fn of [
    () => badGateway.recordContentReview(cwd, "04", "05-01", { status: "pass", reviewer: "r" }),
    () => badGateway.recordContentReview(cwd, "04", "04-03", { status: "pass", reviewer: "r", extra: 1 }),
    () => badGateway.recordContentReview(cwd, "04", "04-03", { status: "pass", reviewer: "r", scope: ["../x"] }),
    () => badGateway.recordContentReview(cwd, "04", "04-03", { status: "pass", reviewer: "r", findings: [{ finding_id: "F1", check: "x", detail: "y", extra: 1 }] }),
    () => badGateway.closePlan(cwd, "04", "04-03", { summaryTitle: "t", summaryMd: "", entry: "e" }),
    () => badGateway.closePlan(cwd, "04", "04-03", { summaryTitle: "t", summaryMd: "body", manualOverrideReason: "x" }),
    () => badGateway.closePlan(cwd, "04", "04-03", { summaryTitle: "t", summaryMd: "body", evidencePaths: ["../x"] }),
    () => badGateway.closePlan(cwd, "04", "04-03", { summaryTitle: "t", summaryMd: "body", expectedRevision: -1 }),
  ]) {
    await assert.rejects(fn, (e) => e instanceof gw.WorkflowGatewayError);
  }
  assert.equal(badCalls, 0);
});
