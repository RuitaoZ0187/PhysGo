import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { workflowSkillPath } from "@physgo/workflow";
import { createAccountStore } from "../src/accounts.ts";
import { createRuntimeHost } from "../src/host.ts";
import { resolveProviderModelRuntime } from "../src/provider-config.ts";
import { makeFixture, optionalFeatures, snapshotTree } from "./fixtures/workflow-terminal.ts";

test("Existing projects require confirmation before a single approved evidence child can run", async (t) => {
	const fx = makeFixture(t),
		{ agentDir, cwd } = fx.hostOptions;
	renameSync(fx.projectRoot, join(cwd, "other"));
	const base = join(cwd, "PhysGo"),
		phase = join(base, "phases", "01-test"),
		plan = "01-01";
	mkdirSync(phase, { recursive: true });
	const state = JSON.stringify({
		_version: 1,
		project_reference: { project_name: "Mesh" },
		project_contract: {},
		position: { current_phase: "01", current_plan: plan },
		intermediate_results: [],
		open_questions: [],
		decisions: [],
		convention_lock: {},
		pending_todos: [],
		continuation: {},
	});
	const status = JSON.stringify({
		schema_version: 1,
		session: { revision: 1, dirty: true },
		plans: {},
		phase_acceptance: { accepted_by_user: false },
	});
	const file = join(phase, "01-PLAN.md");
	const text =
		"# Phase 01\n> primary_type: general\n### 01-01 A\n大目标：task\n小目标：test\n工作路径：work/\n方法：test\n完成标准：check\n";
	writeFileSync(join(base, "state.json"), state);
	writeFileSync(join(base, "PROJECT.md"), "- mode: standard\n");
	writeFileSync(join(base, "CONTEXT.md"), "testing");
	writeFileSync(
		join(phase, ".physgo-phase.json"),
		JSON.stringify({ schema_version: 1, primary_type: "general", subtypes: [] }),
	);
	writeFileSync(join(phase, ".physgo-status.json"), status);
	writeFileSync(file, text);
	const model = "mesh-worker",
		provider = "local-test",
		key = "test-mesh-token";
	const requests: string[] = [];
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		requests.push(body);
		if (requests.length === 2) {
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.flushHeaders();
			return;
		}
		const content = JSON.stringify({
			physgo_return: {
				status: "completed",
				summary: "Mesh checked",
				verdict: "pass",
				task_mode: "evidence",
				files_written: [],
				evidence: ["Check synthetic mesh"],
			},
		});
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		for (const choice of [
			{ index: 0, delta: { role: "assistant", content }, finish_reason: null },
			{ index: 0, delta: {}, finish_reason: "stop" },
		])
			res.write(
				`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", model, choices: [choice] })}\n\n`,
			);
		res.end("data: [DONE]\n\n");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	await createAccountStore(agentDir).saveCustomProvider({
		id: provider,
		model,
		key,
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
	});
	const session = await resolveProviderModelRuntime({ agentDir, provider, model });
	const settingsPath = join(agentDir, "workflow.json");
	const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
	const setBudget = (maxDispatches: number) =>
		writeFileSync(settingsPath, JSON.stringify({ ...settings, runPlanBudget: { maxDispatches, maxRunning: 1 } }));
	setBudget(2);
	const grants: string[] = [],
		confirms: string[] = [],
		notes: string[] = [];
	let approve = false;
	const host = await createRuntimeHost({
		...fx.hostOptions,
		...optionalFeatures,
		includeSubagents: true,
		productTools: true,
		workflow: "local",
		combined: true,
		session,
		notificationPort: {
			notify(m) {
				notes.push(JSON.stringify(m.details));
			},
		},
		approvalPort: {
			async requestApproval(r) {
				grants.push(r.requestId);
				return { requestId: r.requestId, status: "approved" };
			},
		},
		decisionPort: {
			async request(r) {
				confirms.push(r.body ?? "");
				return { requestId: r.requestId, action: approve ? "approve" : "deny" };
			},
		},
	});
	t.after(() => host.dispose());
	const exec = host.runtime.executeTool.bind(host.runtime);
	const complete = async (name: string, input: Record<string, unknown>) => {
		const r = await exec(name, input);
		assert.ok(!r.isError, JSON.stringify(r));
		return r;
	};
	assert.ok(host.runtime.skills.some((s) => s.name === "run-plan" && !s.disableModelInvocation));
	const guidance = await complete("read", { path: join(workflowSkillPath, "run-plan", "SKILL.md") });
	assert.match(JSON.stringify(guidance.content), /既有项目.*run_plan_gate.*verify_brief.*reconcile/);
	const before = snapshotTree(base);
	const read = { op: "run_plan", plan };
	const init = { op: "run_plan_init", plan };
	const dispatch = {
		childId: "run-mesh",
		slot: "worker",
		task: "Check synthetic mesh",
		taskMode: "evidence",
		state: "running",
	};
	const start = {
		label: "run-plan:01-01:run-mesh",
		role: "worker",
		task: dispatch.task,
		task_mode: "evidence",
		context_mode: "clean",
	};
	const reserve = { op: "run_plan_update", plan, runPlanPatch: { dispatch } };
	const settle = {
		op: "run_plan_update",
		plan,
		runPlanPatch: { dispatch: { childId: dispatch.childId, state: "settled" } },
	};
	assert.match(JSON.stringify((await complete("workflow_read", read)).details), /needs_init/);
	assert.ok((await exec("workflow_apply", init)).isError);
	assert.ok((await exec("subagent", start)).isError);
	assert.deepEqual(snapshotTree(base), before);
	assert.equal(requests.length, 0);
	approve = true;
	await complete("workflow_apply", init);
	assert.match(JSON.stringify((await complete("workflow_read", read)).details), /"gate":"ready"/);
	await complete("workflow_apply", reserve);
	const beyondBudget = async () => {
		const snapshot = snapshotTree(base);
		const count = requests.length;
		const response = await exec("workflow_apply", {
			...reserve,
			runPlanPatch: { dispatch: { ...dispatch, childId: "run-extra", task: "Separate evidence" } },
		});
		assert.equal(response.isError, true);
		assert.match(JSON.stringify(response), /run_plan_budget_exceeded|dispatch budget exceeded/i);
		assert.deepEqual(snapshotTree(base), snapshot);
		assert.equal(requests.length, count);
	};
	// One active job already occupies the only permitted slot.
	await beyondBudget();
	assert.ok((await exec("workflow_apply", settle)).isError);
	assert.ok((await exec("subagent", { ...start, task: "changed" })).isError);
	assert.ok((await exec("subagent", { ...start, task_mode: "artifact" })).isError);
	assert.equal(requests.length, 0);
	const child = await complete("subagent", start);
	assert.ok((await exec("subagent", start)).isError);
	for (
		let i = 0;
		i < 160 &&
		!notes.some(
			(n) =>
				n.includes('"status":"idle"') && n.includes('"verdict":"pass"') && n.includes('"hostStatus":"completed"'),
		);
		i++
	)
		await wait(40);
	assert.ok(
		notes.some(
			(n) =>
				n.includes('"status":"idle"') && n.includes('"verdict":"pass"') && n.includes('"hostStatus":"completed"'),
		),
		JSON.stringify(notes),
	);
	assert.equal(requests.length, 1);
	assert.match(requests[0], /Check synthetic mesh/);
	const tools = JSON.parse(requests[0]).tools ?? [];
	const toolNames = new Set(tools.map((x: { function: { name: string } }) => x.function.name));
	assert.match(requests[0], /Managed read-only task/);
	for (const name of ["read", "grep", "ls", "session_recall"])
		assert.ok(toolNames.has(name), `evidence worker missing ${name}`);
	for (const name of [
		"write",
		"edit",
		"bash",
		"background",
		"todo_write",
		"workflow_apply",
		"session_search",
		"subagent",
	])
		assert.ok(!toolNames.has(name), `unexpected managed tool ${name}`);
	await complete("workflow_apply", settle);
	const ledger = JSON.parse(readFileSync(join(phase, "work", "run", plan, "RUN-STATE.json"), "utf8"));
	assert.equal(ledger.dispatches.length, 1);
	assert.equal(ledger.dispatches[0].state, "settled");
	assert.ok(ledger.dispatches[0].agent_id);
	assert.match(JSON.stringify(child.details), new RegExp(ledger.dispatches[0].agent_id));
	assert.equal(readFileSync(join(base, "state.json"), "utf8"), state);
	assert.equal(readFileSync(join(phase, ".physgo-status.json"), "utf8"), status);
	assert.ok(grants.length >= 4);
	assert.equal(confirms.filter((s) => s.includes("RUN-STATE.json")).length, 4);
	// A settled job no longer occupies a slot, but counts toward the total.
	setBudget(1);
	await beyondBudget();
	setBudget(2);
	const brief = await complete("workflow_apply", { op: "run_plan_brief", plan, purpose: "evidence" });
	const issued = (brief.details as { result: { brief_id: string; submission_text: string } }).result;
	const verify = {
		op: "verify_brief",
		briefId: issued.brief_id,
		purpose: "evidence",
		role: "worker",
		taskMode: "evidence",
		templateVersion: "brief-v1",
		promptText: issued.submission_text,
	};
	await complete("workflow_read", verify);
	assert.ok((await exec("workflow_read", { ...verify, promptText: `${issued.submission_text}!` })).isError);
	const hold = { ...dispatch, childId: "run-hold", briefId: issued.brief_id };
	await complete("workflow_apply", { op: "run_plan_update", plan, runPlanPatch: { dispatch: hold } });
	const second = { ...start, label: "run-plan:01-01:run-hold", task: issued.submission_text };
	assert.ok((await exec("subagent", { ...second, task: dispatch.task })).isError);
	const result = await complete("subagent", second);
	for (let i = 0; i < 160 && requests.length < 2; i++) await wait(40);
	assert.equal(requests.length, 2);
	assert.ok(
		JSON.parse(requests[1]).messages.some((m: { content: unknown }) =>
			JSON.stringify(m.content).includes(JSON.stringify(issued.submission_text).slice(1, -1)),
		),
	);
	const alias = (result.details as { alias: string }).alias;
	assert.ok(alias);
	await complete("send_message", { to: alias, mode: "interrupt", message: "" });
	const update = (state: string) => ({
		op: "run_plan_update",
		plan,
		runPlanPatch: { dispatch: { childId: hold.childId, state } },
	});
	for (let i = 0; i < 160; i++) {
		const agents = await complete("list_agents", {});
		const items = (agents.details as { agents: { alias: string; status: string }[] }).agents;
		if (items.find((a) => a.alias === alias)?.status === "idle") break;
		await wait(40);
	}
	assert.ok((await exec("workflow_apply", update("settled"))).isError);
	await complete("workflow_apply", update("failed"));
	assert.ok((await exec("subagent", second)).isError);
	assert.equal(requests.length, 2);
});
