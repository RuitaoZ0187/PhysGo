import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadTs, makeFixture, cleanupFixture } from "./helpers.mjs";

const configMod = await loadTs("src/config.ts");

test("validateWorkflowConfig accepts minimal config and optional limits", () => {
  assert.deepEqual(configMod.validateWorkflowConfig({ schemaVersion: 1, engineBin: "/x/physgo" }), {
    config: { schemaVersion: 1, engineBin: "/x/physgo" },
  });
  assert.deepEqual(
    configMod.validateWorkflowConfig({
      schemaVersion: 1,
      engineBin: "/x/physgo",
      timeoutMs: 5000,
      maxOutputBytes: 1024 * 1024,
    }),
    { config: { schemaVersion: 1, engineBin: "/x/physgo", timeoutMs: 5000, maxOutputBytes: 1024 * 1024 } },
  );
  assert.deepEqual(
    configMod.validateWorkflowConfig({
      schemaVersion: 1,
      engineBin: "/x/physgo",
      runPlanBudget: { maxRunning: 2, maxDispatches: 10 },
    }),
    { config: { schemaVersion: 1, engineBin: "/x/physgo", runPlanBudget: { maxRunning: 2, maxDispatches: 10 } } },
  );
});

test("validateWorkflowConfig fails closed on invalid/unknown fields", () => {
  const bad = [
    null,
    [],
    {},
    { schemaVersion: 2, engineBin: "/x" },
    { schemaVersion: 1, engineBin: "" },
    { schemaVersion: 1, engineBin: "relative/physgo" },
    { schemaVersion: 1, engineBin: "/x", extra: 1 },
    { schemaVersion: 1, engineBin: "/x", timeoutMs: 10 },
    { schemaVersion: 1, engineBin: "/x", timeoutMs: 1.5 },
    { schemaVersion: 1, engineBin: "/x", maxOutputBytes: 10 },
    { schemaVersion: 1, engineBin: "/x", runPlanBudget: {} },
    { schemaVersion: 1, engineBin: "/x", runPlanBudget: { maxRunning: 0 } },
    { schemaVersion: 1, engineBin: "/x", runPlanBudget: { maxRunning: 25 } },
    { schemaVersion: 1, engineBin: "/x", runPlanBudget: { maxDispatches: 0 } },
    { schemaVersion: 1, engineBin: "/x", runPlanBudget: { maxDispatches: 501 } },
    { schemaVersion: 1, engineBin: "/x", runPlanBudget: { maxRunning: "2" } },
    { schemaVersion: 1, engineBin: "/x", runPlanBudget: { extra: 1 } },
  ];
  for (const raw of bad) {
    assert.equal(typeof configMod.validateWorkflowConfig(raw).error, "string", JSON.stringify(raw));
  }
});

test("loadWorkflowConfig reads <agentDir>/workflow.json and reports missing/invalid files", () => {
  const fx = makeFixture("config-");
  try {
    assert.match(configMod.loadWorkflowConfig(fx.agent).error, /workflow config missing/);
    writeFileSync(path.join(fx.agent, "workflow.json"), "{broken");
    assert.match(configMod.loadWorkflowConfig(fx.agent).error, /invalid JSON/);
    writeFileSync(path.join(fx.agent, "workflow.json"), JSON.stringify({ schemaVersion: 1, engineBin: "/x/physgo" }));
    const loaded = configMod.loadWorkflowConfig(fx.agent);
    assert.equal(loaded.error, undefined);
    assert.equal(loaded.config.engineBin, "/x/physgo");
    assert.equal(loaded.path, path.join(fx.agent, "workflow.json"));
  } finally {
    cleanupFixture(fx);
  }
});
