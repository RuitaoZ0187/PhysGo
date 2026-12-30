import assert from "node:assert/strict";
import { test } from "node:test";
import { createReference, readSchema, applySchema, WORKFLOW_TASK_COMMANDS, buildTaskKickoff } from "../adapter.ts";
import { WORKFLOW_OPS, WORKFLOW_APPLY_OPS } from "../src/host-contract.ts";
import { createEngineGateway } from "../src/gateway.ts";

test("default task commands and complete extension schemas", () => {
	assert.equal(WORKFLOW_TASK_COMMANDS.length, 7);
	assert.match(buildTaskKickoff("wf-run-plan", "my plan"), /User context: my plan$/);
	for (const [schema, ops] of [
		[readSchema, WORKFLOW_OPS],
		[applySchema, WORKFLOW_APPLY_OPS],
	]) {
		assert.deepEqual(new Set(schema.properties.op.anyOf.map((v) => v.const)), new Set(ops));
		assert.equal(schema.additionalProperties, false);
	}
	for (const key of ["query", "includeExpired", "routeProvider", "routeModel"]) assert.ok(readSchema.properties[key]);
	for (const key of ["runPlanPatch", "rolesFile", "savePlan"]) assert.ok(applySchema.properties[key]);
});
test("gateway cannot spawn without a host and tags every engine mode", async () => {
	assert.throws(() => createEngineGateway({ engineBin: "/bin/echo" }), /runner/);
	const calls = [];
	const runner = async (args, opts, meta) => {
		calls.push({ args, opts, meta });
		return { stdout: '{"ok":true,"written":true}' };
	};
	const cwd = "/workspace";
	const ref = createReference(runner, "/owner");
	await ref.read({ op: "state" }, cwd);
	await ref.read({ op: "brief_list" }, cwd);
	await ref.apply({ op: "run_plan_init", plan: "01-01" }, cwd);
	await ref.apply({ op: "phase_sync_plan", phase: "01" }, cwd);
	const gateway = createEngineGateway({ engineRoot: "/owner", engineBin: "/owner/bin/physgo", runner });
	await gateway.clearDirty(cwd, "01", 0);
	assert.ok(calls.some((c) => c.args[0] === "state" && !c.meta.write));
	assert.ok(calls.some((c) => c.args[0] === "-I" && c.args[6] === "/owner/src" && !c.meta.write));
	assert.ok(calls.some((c) => c.args[0] === "run-plan" && c.args[1] === "init" && c.meta.write));
	assert.ok(calls.some((c) => c.args[0] === "phase" && c.meta.write));
	assert.ok(calls.some((c) => c.args[0] === "-I" && c.meta.write));
	for (const c of calls) assert.equal(c.meta.workspace, cwd);
});

test("save paths stay with the authorized host, even with an injected runner", async () => {
	const ref = createReference(async () => assert.fail("unexpected owner call"), "/owner");
	await assert.rejects(ref.read({ op: "save_plan" }, "/project"), /native Workflow host/);
	await assert.rejects(ref.apply({ op: "save_content" }, "/project"), /native Workflow host/);
});
