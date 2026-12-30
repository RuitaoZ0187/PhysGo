import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ToolResult, WorkflowLocalDispatchPort, WorkflowLocalDispatchReceipt } from "@physgo/contracts";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { createRuntimeHost } from "../src/host.ts";

const phaseId = "01";
const budget = { maxSubagents: 1, maxRounds: 1, roles: ["worker"] };
const job = {
	role: "worker",
	taskMode: "artifact",
	brief: {
		objective: "Measure the local error",
		backgroundFiles: ["work/input.txt"],
		constraints: ["Keep output within work"],
		outputFormat: "One line of text",
	},
};
type Payload = Record<string, unknown>;
interface Run {
	status: string;
	unknown: boolean;
	dispatches: { dispatchId: string; status: string }[];
}

function committed(response: ToolResult) {
	const details = response.details as { ok: boolean; outcome: string; result: Payload };
	assert.notEqual(response.isError, true, JSON.stringify(response));
	assert.equal(details?.ok, true, JSON.stringify(response));
	assert.equal(details.outcome, "committed");
	return details.result;
}
function rejected(response: ToolResult) {
	assert.equal(response.isError, true, JSON.stringify(response));
}
function snapshot(root: string) {
	return Object.fromEntries(
		readdirSync(root, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => {
				const path = join(entry.parentPath, entry.name);
				return [path, readFileSync(path)];
			}),
	);
}

async function fixture(t: TestContext, start: "running" | "timed_out" | "throw") {
	const root = mkdtempSync(join(tmpdir(), "w4-recovery-"));
	const cwd = join(root, "workspace");
	const project = join(cwd, "project");
	const work = join(cwd, "work");
	const [agentDir, homeDir, tmpDir] = ["agent", "home", "tmp"].map((name) => join(root, name));
	for (const path of [project, work, agentDir, homeDir, tmpDir]) mkdirSync(path, { recursive: true });
	seedProject(project);
	writeFileSync(join(work, "input.txt"), "synthetic data");
	writeFileSync(
		join(agentDir, "workflow.json"),
		JSON.stringify({ schemaVersion: 3, projectRoot: project, connectors: { subagents: { enabled: true } } }),
	);
	const state = join(project, "state/state.json");
	const plan = join(project, "phases/01-energy/01-01-PLAN.md");
	let path = "";
	const read = () => JSON.parse(readFileSync(path, "utf8")) as Run;
	const observations: { dispatchId: string; disk?: Run }[] = [];
	const lookups: string[] = [];
	const cancels: string[] = [];
	let receipt: WorkflowLocalDispatchReceipt | undefined;
	let decisions = 0;
	let decide: () => "approve" | "deny" = () => "approve";
	function open() {
		const port: WorkflowLocalDispatchPort = {
			async dispatch({ dispatchId }) {
				// Check the snapshot outside the callback: the runtime can catch port exceptions.
				const observation: { dispatchId: string; disk?: Run } = { dispatchId };
				observations.push(observation);
				observation.disk = read();
				if (start === "throw") throw new Error("synthetic transport disconnected");
				receipt = { dispatchId, status: start };
				return receipt;
			},
			async lookup(dispatchId) {
				lookups.push(dispatchId);
				return receipt;
			},
			async cancel(dispatchId) {
				cancels.push(dispatchId);
				receipt = { dispatchId, status: "cancelled" };
				return receipt;
			},
		};
		return createRuntimeHost({
			cwd,
			agentDir,
			homeDir,
			tmpDir,
			env: { HOME: homeDir, TMPDIR: tmpDir, PI_CODING_AGENT_DIR: agentDir },
			workflow: "local",
			workflowWriteRoot: work,
			workflowDispatch: port,
			session: { tools: ["workflow_read", "workflow_apply"] },
			includeGoal: false,
			includeSubagents: false,
			includeWebResearch: false,
			probeSandbox: () => ({ ok: true, message: "synthetic dispatch port" }),
			approvalPort: {
				async requestApproval(request) {
					return { requestId: request.requestId, status: "approved" };
				},
			},
			decisionPort: {
				async request(request) {
					assert.equal(request.kind, "workflow_apply");
					decisions++;
					return { requestId: request.requestId, action: decide() };
				},
			},
		});
	}
	let host: Awaited<ReturnType<typeof open>> | undefined;
	t.after(async () => {
		try {
			await host?.dispose();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	host = await open();
	async function restart() {
		await host?.dispose();
		host = undefined;
		receipt = undefined;
		host = await open();
	}
	function apply(op: string, payload: Payload) {
		assert.ok(host);
		return host.runtime.executeTool("workflow_apply", { op, payload });
	}
	const run = (action: string, args: Payload = {}) => apply("run-plan", { phaseId, action, ...args });
	committed(await apply("plan", { phaseId, targetPlanState: "approved" }));
	const protectedState = readFileSync(state);
	async function dispatch() {
		const result = committed(await run("init", { budget }));
		assert.ok(typeof result.runPath === "string");
		path = join(project, result.runPath);
		const response = await run("dispatch", job);
		assert.equal(observations.length, 1, JSON.stringify(response));
		const [{ dispatchId, disk }] = observations;
		assert.match(dispatchId, /^dispatch-/);
		assert.ok(disk, "RUN.json must be readable when the port is called");
		assert.partialDeepStrictEqual(disk, { status: "unknown", unknown: true });
		assert.equal(disk.dispatches.length, 1);
		assert.partialDeepStrictEqual(disk.dispatches[0], { dispatchId, status: "unknown" });
		const status = start === "running" ? "running" : "unknown";
		assert.partialDeepStrictEqual(committed(response), { dispatchId, status, unknown: status === "unknown" });
		const persisted = read();
		assert.partialDeepStrictEqual(persisted, { status, unknown: status === "unknown" });
		assert.equal(persisted.dispatches.length, 1);
		assert.partialDeepStrictEqual(persisted.dispatches[0], { dispatchId, status });
		assert.deepEqual(readFileSync(state), protectedState);
		return dispatchId;
	}
	function assertStopped() {
		assert.equal(observations.length, 1);
		assert.equal(read().dispatches.length, 1);
		assert.notEqual(read().status, "awaiting_acceptance");
		assert.equal(existsSync(join(dirname(path), "RUN-REPORT.md")), false);
		assert.deepEqual(readFileSync(state), protectedState);
	}
	return {
		run,
		read,
		dispatch,
		restart,
		assertStopped,
		project,
		state,
		plan,
		observations,
		lookups,
		cancels,
		setReceipt: (value: WorkflowLocalDispatchReceipt) => {
			receipt = value;
		},
		decide: (callback: typeof decide) => {
			decide = callback;
		},
		decisions: () => decisions,
	};
}

test("G09 oversized local budgets are rejected before a run exists", async (t) => {
	const h = await fixture(t, "running");
	const before = snapshot(h.project);
	for (const field of ["maxSubagents", "maxRounds"]) {
		rejected(await h.run("init", { budget: { ...budget, [field]: 2 } }));
		assert.deepEqual(snapshot(h.project), before);
	}
	assert.equal(h.observations.length, 0);
});

for (const event of ["timed_out", "throw"] as const) {
	test(`G09 persists before ${event} and never redispatches across a restart with no receipt`, async (t) => {
		const h = await fixture(t, event);
		const dispatchId = await h.dispatch();
		rejected(await h.run("dispatch", job));
		await h.restart();
		const before = snapshot(h.project);
		h.lookups.length = 0;
		rejected(await h.run("reconcile", { dispatchId }));
		assert.ok(h.lookups.includes(dispatchId));
		rejected(await h.run("dispatch", job));
		rejected(await h.run("complete", { summary: "model claimed success" }));
		assert.deepEqual(snapshot(h.project), before);
		assert.equal(h.read().dispatches[0].status, "unknown");
		h.assertStopped();
	});
}

test("G09 only a confirmed lookup for the persisted id can reconcile a late completion", async (t) => {
	const h = await fixture(t, "timed_out");
	const dispatchId = await h.dispatch();
	const before = snapshot(h.project);
	h.setReceipt({ dispatchId, status: "completed", summary: "host-confirmed local result" });
	for (const args of [
		{},
		{ dispatchId: "dispatch-other" },
		{ dispatchId, status: "completed" },
		{ dispatchId, outcome: "completed" },
		{ dispatchId, reconcile: { status: "completed" } },
	]) {
		rejected(await h.run("reconcile", args));
		assert.deepEqual(snapshot(h.project), before);
	}
	h.setReceipt({ dispatchId: "dispatch-other", status: "completed" });
	rejected(await h.run("reconcile", { dispatchId }));
	assert.deepEqual(snapshot(h.project), before);
	h.setReceipt({ dispatchId, status: "completed", summary: "host-confirmed local result" });
	h.decide(() => "deny");
	const n = h.decisions();
	rejected(await h.run("reconcile", { dispatchId }));
	assert.equal(h.decisions(), n + 1);
	assert.deepEqual(snapshot(h.project), before);
	h.lookups.length = 0;
	h.decide(() => "approve");
	const result = committed(await h.run("reconcile", { dispatchId }));
	assert.equal(h.decisions(), n + 2);
	assert.ok(h.lookups.length > 0 && h.lookups.every((id) => id === dispatchId));
	assert.partialDeepStrictEqual(result, { dispatchId, dispatchStatus: "completed" });
	assert.partialDeepStrictEqual(h.read().dispatches[0], { dispatchId, status: "completed" });
	rejected(await h.run("dispatch", job));
	h.assertStopped();
});

test("G09 a changed host receipt invalidates a pending reconciliation preview", async (t) => {
	const h = await fixture(t, "timed_out");
	const dispatchId = await h.dispatch();
	h.setReceipt({ dispatchId, status: "running" });
	const before = snapshot(h.project);
	const count = h.decisions();
	h.decide(() => {
		h.setReceipt({ dispatchId, status: "completed" });
		return "approve";
	});
	rejected(await h.run("reconcile", { dispatchId }));
	assert.equal(h.decisions(), count + 1);
	assert.deepEqual(snapshot(h.project), before);
	h.assertStopped();
});

for (const change of ["plan edited", "phase archived", "plan edited during confirmation"]) {
	test(`G09 stale completion cannot overwrite a run after ${change}`, async (t) => {
		const h = await fixture(t, "timed_out");
		const dispatchId = await h.dispatch();
		h.setReceipt({ dispatchId, status: "completed" });
		let expected = snapshot(h.project);
		function edit() {
			if (change === "phase archived") {
				const state = JSON.parse(readFileSync(h.state, "utf8"));
				state.workflow.nodes[0].status = "archived";
				writeFileSync(h.state, JSON.stringify(state));
			} else writeFileSync(h.plan, "# Manually changed plan\n");
			expected = snapshot(h.project);
			return "approve" as const;
		}
		const count = h.decisions();
		if (change === "plan edited during confirmation") h.decide(edit);
		else edit();
		rejected(await h.run("reconcile", { dispatchId }));
		if (change === "plan edited during confirmation") assert.equal(h.decisions(), count + 1);
		assert.deepEqual(snapshot(h.project), expected);
		assert.equal(h.read().dispatches[0].status, "unknown");
		assert.equal(h.observations.length, 1);
	});
}

test("G09 cancelling a running worker needs confirmation and never completes its run", async (t) => {
	const h = await fixture(t, "running");
	const dispatchId = await h.dispatch();
	const before = snapshot(h.project);
	h.decide(() => "deny");
	rejected(await h.run("cancel", { dispatchId }));
	assert.deepEqual(h.cancels, []);
	assert.deepEqual(snapshot(h.project), before);
	h.decide(() => "approve");
	rejected(await h.run("complete", { summary: "still running" }));
	committed(await h.run("cancel", { dispatchId }));
	assert.deepEqual(h.cancels, [dispatchId]);
	assert.partialDeepStrictEqual(h.read().dispatches[0], { dispatchId, status: "cancelled" });
	rejected(await h.run("complete", { summary: "cancelled work" }));
	rejected(await h.run("dispatch", job));
	h.assertStopped();
});
