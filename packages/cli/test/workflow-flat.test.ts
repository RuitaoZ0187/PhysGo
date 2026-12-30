import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createRuntimeHost } from "../src/host.ts";
import { makeFixture } from "./fixtures/workflow-terminal.ts";

async function setup(t: TestContext, initialize = false) {
	const fx = makeFixture(t);
	if (initialize) {
		fx.projectRoot = join(fx.cwd, "new-project");
		mkdirSync(fx.projectRoot);
	}
	const library = join(fx.cwd, "library");
	const work = join(fx.cwd, "work");
	mkdirSync(work);
	mkdirSync(library);
	writeFileSync(
		join(fx.hostOptions.agentDir, "workflow.json"),
		JSON.stringify({ schemaVersion: 3, projectRoot: fx.projectRoot, materialsRoot: library }),
	);
	const gates: string[] = [];
	let approve = true;
	let during: () => void = () => {};
	const host = await createRuntimeHost({
		...fx.hostOptions,
		workflow: "local",
		workflowWriteRoot: work,
		productTools: true,
		combined: true,
		includeWebResearch: false,
		includeSubagents: false,
		includeGoal: false,
		probeSandbox: () => ({ ok: true, message: "isolated" }),
		approvalPort: {
			async requestApproval(req) {
				gates.push("permission");
				return { requestId: req.requestId, status: "approved" };
			},
		},
		decisionPort: {
			async request(req) {
				gates.push("confirm");
				assert.match(req.body ?? "", /Preview digest:/);
				during();
				return { requestId: req.requestId, action: approve ? "approve" : "cancel" };
			},
		},
	});
	t.after(() => host.dispose());
	async function call(write: boolean, op: string, params: Record<string, unknown> = {}, ok = true) {
		const result = await host.runtime.executeTool(write ? "workflow_apply" : "workflow_read", { op, ...params });
		if (!ok) {
			assert.equal(result.isError, true, JSON.stringify(result));
			return "";
		}
		assert.ok(!result.isError, JSON.stringify(result).slice(0, 450));
		const data = result.details as { op: string; ok: boolean; readOnly: boolean; result: unknown };
		assert.equal(data.ok, true);
		assert.equal(data.op, op);
		if (!write) assert.equal(data.readOnly, true);
		return JSON.stringify(data.result);
	}
	return {
		...fx,
		library,
		gates,
		call,
		cancel() {
			approve = false;
		},
		during(fn: () => void) {
			during = fn;
		},
	};
}
test("Flat initialization only accepts the bound project without external effects", async (t) => {
	const fx = await setup(t, true);
	const manuscript = join(fx.projectRoot, "manuscript.tex");
	writeFileSync(manuscript, "existing work");
	const project = { name: "Wave lab", mode: "standard", dir: "new-project", git: true };
	await fx.call(true, "project_init", { ...project, dir: "elsewhere" }, false);
	await fx.call(true, "project_init", { ...project, git: "yes" }, false);
	assert.ok(!fx.gates.includes("confirm"));
	await fx.call(true, "project_init", project);
	assert.match(await fx.call(false, "snapshot"), /Wave lab/);
	assert.equal(readFileSync(manuscript, "utf8"), "existing work");
	await fx.call(true, "project_init", project, false);
	assert.ok(existsSync(join(fx.projectRoot, ".git")));
	assert.ok(!existsSync(join(fx.cwd, "elsewhere")));
});
test("Flat research queries use current project state without writes or permission side effects", async (t) => {
	const fx = await setup(t);
	const before = readdirSync(fx.projectRoot, { recursive: true });
	for (const [op, fields, expected] of [
		["snapshot", {}, /Energy/],
		["state", {}, /pg-state-1/],
		["progress", {}, /planned/],
		["next", {}, /reason/],
		["anchor", {}, /Workflow State Anchor/],
		["phase", { phase: "01" }, /Energy/],
		["phase_resolve", { query: "1" }, /01/],
		["phase_refs", { phase: "01" }, /R1.json/],
		["phase_next_decimal", { phase: "01" }, /01\.1/],
		["resume", { phase: "01" }, /Energy/],
		["discussion", { phase: "01" }, /entries/],
		["state_validate", {}, /true/],
		["result_show", { resultId: "R1" }, /0\.125/],
		["result_search", { term: "Forward" }, /0\.125/],
		["archive_list", {}, /items/],
		["conventions", {}, /conventions/],
		["deficiency_report", {}, /entries/],
	] as const)
		assert.match(await fx.call(false, op, fields), expected, op);
	for (const [op, params] of [
		["phase", {}],
		["resume", { phase: "01", payload: { phaseId: "02" } }],
		["state", { actor: "user" }],
		["phase_resolve", { query: "../01" }],
		["phase", { phase: "99" }],
		["result_show", { resultId: "R999" }],
		["archive_verify", {}],
		["materials_status", { projectRoot: fx.projectRoot }],
		["materials_list", {}],
	] as const)
		await fx.call(false, op, params, false);
	assert.deepEqual(fx.gates, []);
	assert.deepEqual(readdirSync(fx.projectRoot, { recursive: true }), before);
	assert.deepEqual(readdirSync(fx.library), []);
});
test("Flat phase, discussion and convention changes flow through the same approved writer", async (t) => {
	const fx = await setup(t);
	await fx.call(true, "phase_add", { phaseType: "computation", description: "Mesh study" });
	assert.match(await fx.call(false, "phase", { phase: "02" }), /Mesh study/);
	await fx.call(true, "discussion_add", {
		phase: "02",
		discussionType: "decision",
		status: "decided",
		summary: "Use a finer grid",
	});
	assert.match(await fx.call(false, "discussion", { phase: "02" }), /finer grid/);
	for (const key of ["units", "notation"]) await fx.call(true, "convention_set", { key, value: "SI" });
	const result = await fx.call(false, "conventions");
	assert.match(result, /units/);
	assert.match(result, /notation/);
	assert.deepEqual(fx.gates, Array(4).fill(["permission", "confirm"]).flat());
	fx.cancel();
	await fx.call(true, "phase_add", { phaseType: "general", description: "cancel me" }, false);
	assert.doesNotMatch(await fx.call(false, "snapshot"), /cancel me/);
	for (const extra of [{ actor: "user" }, { payload: {} }, { phase: "01" }, { subtypes: ["unknown"] }])
		await fx.call(true, "phase_add", { phaseType: "general", description: "unexpected", ...extra }, false);
	await fx.call(true, "convention_set", { key: "__proto__", value: "no" }, false);
	assert.equal(fx.gates.filter((x) => x === "confirm").length, 5);
});
test("Flat writes reject malformed conventions and keep legacy Materials data untouched", async (t) => {
	const fx = await setup(t);
	const file = join(fx.projectRoot, "state/conventions.json");
	const bad = Buffer.concat([Buffer.from('{"note":"'), Buffer.from([255]), Buffer.from('"}')]);
	writeFileSync(file, bad);
	await fx.call(true, "convention_set", { key: "units", value: "SI" }, false);
	assert.deepEqual(readFileSync(file), bad);
	for (const name of ["passwords.md", "tokens.md", "id_ed25519.md", "production.env.md"]) {
		writeFileSync(join(fx.projectRoot, name), "# Synthetic");
		await fx.call(true, "materials_add", { materialFile: name, mid: "ref:denied" }, false);
	}
	assert.ok(!fx.gates.includes("confirm"));
	assert.deepEqual(readdirSync(fx.library), []);
});
