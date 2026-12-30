import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import type { ToolResult, WorkflowLocalDispatchPort, WorkflowLocalDispatchReceipt } from "@physgo/contracts";
import type { SubagentDispatchReceipt, SubagentPort } from "../../features/workflow/src/engine/contracts/connectors.ts";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { createRuntimeHost } from "../src/host.ts";

type Payload = Record<string, unknown>;
interface RunRecord {
	readonly status: string;
	readonly unknown: boolean;
	readonly revision?: number;
	readonly criteria?: Payload[];
	readonly dispatches: Payload[];
	readonly checkpoints: Payload[];
	readonly budget?: Payload;
	readonly budgetId?: string;
	readonly multiPlan?: boolean;
	readonly delivery?: Payload;
	readonly deliveryHistory?: Payload[];
	readonly [key: string]: unknown;
}

const PLAN_C1_C2 = `# Plan

大目标：Host-level run-plan delivery verification

完成标准：
- C1: produce a checked numeric result
- C2: produce a reproducible negative control
`;
const PLAN_C1 = `# Plan

完成标准：
- C1: distinguish the null hypothesis from the tested signal
`;
const BRIEF = {
	objective: "Measure synthetic quantities under the bounded brief",
	backgroundFiles: ["work/input.txt"],
	constraints: ["Keep output within work"],
	outputFormat: "One synthetic structured result",
};

function workerJob(extra: Payload = {}): Payload {
	return { role: "worker", taskMode: "artifact", brief: BRIEF, ...extra };
}
function reviewerJob(args: { readonly reviewOf: string; readonly criterionIds: string[] }): Payload {
	return {
		role: "reviewer",
		taskMode: "evidence",
		brief: BRIEF,
		reviewOf: args.reviewOf,
		criterionIds: args.criterionIds,
		reviewMode: "new",
	};
}
function committed(response: ToolResult): Payload {
	const details = response.details as { ok: boolean; outcome: string; result: Payload } | undefined;
	assert.notEqual(response.isError, true, JSON.stringify(response));
	assert.ok(details, JSON.stringify(response));
	assert.equal(details.ok, true, JSON.stringify(response));
	assert.equal(details.outcome, "committed", JSON.stringify(response));
	return details.result;
}
function committedRead(response: ToolResult): Payload {
	const details = response.details as { ok: boolean; outcome: string; result: Payload } | undefined;
	assert.notEqual(response.isError, true, JSON.stringify(response));
	assert.ok(details, JSON.stringify(response));
	assert.equal(details.ok, true, JSON.stringify(response));
	assert.equal(details.outcome, "read_only", JSON.stringify(response));
	return details.result;
}
function snapshot(root: string): Record<string, string> {
	return Object.fromEntries(
		readdirSync(root, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => {
				const path = join(entry.parentPath, entry.name);
				return [relative(root, path), readFileSync(path, "utf8")];
			})
			.sort(([a], [b]) => a.localeCompare(b)),
	);
}
function changedPaths(before: Record<string, string>, after: Record<string, string>): string[] {
	const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
	return [...keys].filter((key) => before[key] !== after[key]).sort((a, b) => a.localeCompare(b));
}

interface ReceiptSpec {
	readonly status?: SubagentDispatchReceipt["status"];
	readonly role?: string;
	readonly reviewVerdict?: SubagentDispatchReceipt["reviewVerdict"];
	readonly evidence?: string[];
	readonly filesWritten?: string[];
}

async function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "stage3-runplan-host-"));
	const cwd = join(root, "workspace");
	const project = join(cwd, "project");
	const work = join(cwd, "work");
	const [agentDir, homeDir, tmpDir] = ["agent", "home", "tmp"].map((name) => join(root, name));
	for (const path of [project, work, agentDir, homeDir, tmpDir]) mkdirSync(path, { recursive: true });
	seedProject(project);
	writeFileSync(join(work, "input.txt"), "synthetic bounded input");
	mkdirSync(join(project, "work"), { recursive: true });
	for (const name of [
		"c1-old.txt",
		"c2-old.txt",
		"c2-new.txt",
		"negative-result.txt",
		"review-c1.txt",
		"review-c2-old.txt",
		"review-c2-new.txt",
		"review-phase02.txt",
	]) {
		writeFileSync(join(project, "work", name), `synthetic ${name} evidence\n`);
	}
	writeFileSync(
		join(agentDir, "workflow.json"),
		JSON.stringify({ schemaVersion: 3, projectRoot: project, connectors: { subagents: { enabled: true } } }),
	);
	const queue: ReceiptSpec[] = [];
	const hostPortCalls: {
		readonly dispatchId: string;
		readonly role: string;
		readonly taskMode: string;
		readonly phaseId: string;
		readonly runId: string;
		readonly budgetId: string;
	}[] = [];
	const returnedRoles: string[] = [];
	const localPortCalls: string[] = [];
	const receipts = new Map<string, SubagentDispatchReceipt>();
	const hostSubagentPort: SubagentPort = {
		kind: "subagents",
		async dispatch(request) {
			hostPortCalls.push({
				dispatchId: request.dispatchId,
				role: request.role,
				taskMode: request.taskMode,
				phaseId: request.phaseId,
				runId: request.runId,
				budgetId: request.budgetId,
			});
			const spec = queue.shift();
			assert.ok(spec, `queue exhausted for ${request.role} ${request.dispatchId}`);
			const receipt: SubagentDispatchReceipt = {
				dispatchId: request.dispatchId,
				role: spec.role ?? request.role,
				status: spec.status ?? "completed",
				startedAt: "2026-12-29T00:00:00.000Z",
				...(spec.filesWritten !== undefined ? { filesWritten: spec.filesWritten } : {}),
				...(spec.evidence !== undefined ? { evidence: spec.evidence } : {}),
				...(request.role === "reviewer" && spec.reviewVerdict !== undefined
					? { reviewVerdict: spec.reviewVerdict }
					: {}),
			};
			returnedRoles.push(receipt.role);
			receipts.set(request.dispatchId, receipt);
			return { ok: true, outcome: "read_only", data: receipt };
		},
		async status(dispatchId) {
			const receipt = receipts.get(dispatchId);
			return receipt === undefined
				? { ok: false, outcome: "not_committed", error: { code: "NOT_FOUND", message: dispatchId } }
				: { ok: true, outcome: "read_only", data: receipt };
		},
		async cancel(dispatchId) {
			const receipt: SubagentDispatchReceipt = {
				dispatchId,
				role: receipts.get(dispatchId)?.role ?? "worker",
				status: "cancelled",
				startedAt: "2026-12-29T00:00:00.000Z",
			};
			receipts.set(dispatchId, receipt);
			return { ok: true, outcome: "read_only", data: receipt };
		},
	};
	const localDispatch: WorkflowLocalDispatchPort = {
		async dispatch(request) {
			localPortCalls.push(request.dispatchId);
			const receipt: WorkflowLocalDispatchReceipt = { dispatchId: request.dispatchId, status: "completed" };
			return receipt;
		},
		async lookup() {
			return undefined;
		},
		async cancel() {
			return undefined;
		},
	};
	let decisions = 0;
	const host = await createRuntimeHost({
		cwd,
		agentDir,
		homeDir,
		tmpDir,
		env: { HOME: homeDir, TMPDIR: tmpDir, PI_CODING_AGENT_DIR: agentDir },
		workflow: "local",
		workflowWriteRoot: work,
		workflowDispatch: localDispatch,
		workflowConnectorPorts: { subagents: hostSubagentPort },
		session: { tools: ["workflow_read", "workflow_apply"] },
		includeGoal: false,
		includeSubagents: false,
		includeWebResearch: false,
		probeSandbox: () => ({ ok: true, message: "synthetic host connector port" }),
		approvalPort: {
			async requestApproval(request) {
				return { requestId: request.requestId, status: "approved" };
			},
		},
		decisionPort: {
			async request(request) {
				assert.equal(request.kind, "workflow_apply");
				decisions += 1;
				return { requestId: request.requestId, action: "approve" };
			},
		},
	});
	t.after(async () => {
		try {
			await host.dispose();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	const apply = (op: string, payload: Payload) => host.runtime.executeTool("workflow_apply", { op, payload });
	const readTool = (payload: Payload) => host.runtime.executeTool("workflow_read", { op: "inspect", payload });
	const run = (action: string, args: Payload = {}) => apply("run-plan", { action, ...args });
	async function createApprovedPlan(phaseId: string, slug: string, title: string, content: string) {
		if (phaseId === "01") {
			committed(await apply("plan", { phaseId, planId: phaseId + "-01", content, targetPlanState: "draft" }));
		} else {
			committed(await apply("plan", { phaseId, phase: { slug, title }, content, targetPlanState: "draft" }));
		}
		committed(await apply("plan", { phaseId, targetPlanState: "approved" }));
	}
	async function reapprovePlan(phaseId: string, content: string) {
		committed(await apply("advance", { phaseId, transition: "reset", reason: "approved plan revision" }));
		committed(await apply("plan", { phaseId, planId: phaseId + "-01", content, targetPlanState: "draft" }));
		committed(await apply("plan", { phaseId, targetPlanState: "approved" }));
	}
	return {
		root,
		project,
		work,
		state: join(project, "state/state.json"),
		queue,
		hostPortCalls,
		returnedRoles,
		localPortCalls,
		apply,
		readTool,
		run,
		createApprovedPlan,
		reapprovePlan,
		snapshot: () => snapshot(project),
		readRun: (result: Payload): RunRecord =>
			JSON.parse(readFileSync(join(project, String(result.runPath)), "utf8")) as RunRecord,
		decisions: () => decisions,
	};
}

test("stage3 run-plan host acceptance: two multiPlan phases share a budgetId, revise preserves C1 evidence and re-runs C2, negative phase02 waits at acceptance without writing state/REVIEW/CLOSE", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1_C2);
	await h.createApprovedPlan("02", "work", "Work", PLAN_C1);
	const budget = {
		maxSubagents: 1,
		maxRounds: 1,
		maxDurationMs: 300_000,
		maxDispatches: 8,
		roles: ["worker", "reviewer"],
	};
	const init1 = committed(
		await h.run("init", {
			phaseId: "01",
			budgetId: "shared-host-budget",
			budget,
			multiPlan: true,
		}),
	);
	const init2 = committed(
		await h.run("init", {
			phaseId: "02",
			budgetId: "shared-host-budget",
			budget,
			multiPlan: true,
		}),
	);
	assert.equal(h.readRun(init1).multiPlan, true);
	assert.equal(h.readRun(init2).multiPlan, true);
	assert.equal(h.readRun(init1).budgetId, "shared-host-budget");

	h.queue.push(
		{ status: "completed", filesWritten: ["work/c1-old.txt"] },
		{ status: "completed", reviewVerdict: "pass", evidence: ["work/review-c1.txt"] },
		{ status: "completed", filesWritten: ["work/c2-old.txt"] },
		{ status: "completed", reviewVerdict: "pass", evidence: ["work/review-c2-old.txt"] },
		{ status: "completed", filesWritten: ["work/negative-result.txt"] },
		{ status: "completed", filesWritten: ["work/c2-new.txt"] },
		{ status: "completed", reviewVerdict: "pass", evidence: ["work/review-c2-new.txt"] },
		{ status: "completed", reviewVerdict: "pass", evidence: ["work/review-phase02.txt"] },
	);
	const w1 = committed(await h.run("dispatch", { phaseId: "01", ...workerJob({ criterionIds: ["C1"] }) }));
	const r1 = committed(
		await h.run("dispatch", {
			phaseId: "01",
			...reviewerJob({ reviewOf: String(w1.dispatchId), criterionIds: ["C1"] }),
		}),
	);
	const w2 = committed(await h.run("dispatch", { phaseId: "01", ...workerJob({ criterionIds: ["C2"] }) }));
	const r2 = committed(
		await h.run("dispatch", {
			phaseId: "01",
			...reviewerJob({ reviewOf: String(w2.dispatchId), criterionIds: ["C2"] }),
		}),
	);
	const phase02Worker = committed(await h.run("dispatch", { phaseId: "02", ...workerJob({ criterionIds: ["C1"] }) }));
	assert.equal(w1.role, "worker");
	assert.equal(r1.role, "reviewer");
	assert.equal(r1.verdict, "pass");
	assert.equal(r2.role, "reviewer");
	assert.equal(r2.verdict, "pass");
	assert.equal(phase02Worker.role, "worker");
	assert.equal(h.localPortCalls.length, 0, "host-injected SubagentPort must win over localPort");
	assert.equal(h.hostPortCalls.length, 5);
	assert.deepEqual(
		h.hostPortCalls.map((call) => call.role),
		["worker", "reviewer", "worker", "reviewer", "worker"],
	);
	assert.deepEqual(
		h.hostPortCalls.map((call) => call.phaseId),
		["01", "01", "01", "01", "02"],
	);
	assert.ok(h.hostPortCalls.every((call) => call.budgetId === "shared-host-budget"));
	assert.deepEqual(h.returnedRoles, ["worker", "reviewer", "worker", "reviewer", "worker"]);

	await h.reapprovePlan(
		"01",
		PLAN_C1_C2.replace(
			"- C2: produce a reproducible negative control",
			"- C2: produce a reproducible null-control result",
		),
	);
	const stateBefore = readFileSync(h.state);
	const projectBefore = h.snapshot();
	const revised = committed(await h.run("revise", { phaseId: "01", reason: "C2 refined" }));
	assert.equal(revised.revision, 1);
	assert.equal(revised.scopeBounded, true);
	assert.deepEqual(revised.affectedCriteria, ["C2"]);
	assert.deepEqual(
		[...(revised.staleDispatchIds as string[])].sort(),
		[String(w2.dispatchId), String(r2.dispatchId)].sort(),
	);
	const phase01AfterRevise = h.readRun(init1);
	assert.equal(phase01AfterRevise.status, "running");
	assert.equal(phase01AfterRevise.revision, 1);
	assert.equal(phase01AfterRevise.dispatches.length, 4);
	assert.deepEqual(phase01AfterRevise.budget, budget);
	assert.equal(phase01AfterRevise.budgetId, "shared-host-budget");
	const byIdRevise = new Map(
		(phase01AfterRevise.dispatches as Payload[]).map((dispatch) => [String(dispatch.dispatchId), dispatch]),
	);
	assert.notEqual(byIdRevise.get(String(w1.dispatchId))?.stale, true);
	assert.notEqual(byIdRevise.get(String(r1.dispatchId))?.stale, true);
	assert.equal(byIdRevise.get(String(w2.dispatchId))?.stale, true);
	assert.equal(byIdRevise.get(String(r2.dispatchId))?.stale, true);
	assert.ok((byIdRevise.get(String(w2.dispatchId))?.staleReasons as string[]).includes("criterion_changed:C2"));

	const w2new = committed(await h.run("dispatch", { phaseId: "01", ...workerJob({ criterionIds: ["C2"] }) }));
	const r2new = committed(
		await h.run("dispatch", {
			phaseId: "01",
			...reviewerJob({ reviewOf: String(w2new.dispatchId), criterionIds: ["C2"] }),
		}),
	);
	assert.equal(w2new.revision, 1);
	assert.equal(r2new.revision, 1);
	assert.equal(r2new.role, "reviewer");
	assert.equal(r2new.verdict, "pass");
	assert.equal(h.readRun(init1).dispatches.length, 6);
	const completed1 = committed(
		await h.run("complete", {
			phaseId: "01",
			summary: "C1 old review + C2 new review complete",
			conditions: [
				{
					id: "C1",
					status: "pass",
					outcome: "positive",
					evidence: ["work/c1-old.txt"],
					reviewerDispatchId: r1.dispatchId,
				},
				{
					id: "C2",
					status: "pass",
					outcome: "positive",
					evidence: ["work/c2-new.txt"],
					reviewerDispatchId: r2new.dispatchId,
				},
			],
		}),
	);
	assert.equal(completed1.status, "awaiting_acceptance");
	assert.equal(completed1.acceptanceWritten, false);
	assert.equal(completed1.deliveryStatus, "awaiting_acceptance");
	const delivery1 = completed1.delivery as Payload;
	assert.equal(delivery1.status, "awaiting_acceptance");
	assert.deepEqual(delivery1.gaps, []);
	const reviews1 = delivery1.reviews as Payload[];
	assert.deepEqual(
		reviews1.map((review) => [review.criterionId, review.reviewerDispatchId, review.accepted]),
		[
			["C1", r1.dispatchId, true],
			["C2", r2new.dispatchId, true],
		],
	);
	const phase01Final = h.readRun(init1);
	assert.equal(phase01Final.status, "awaiting_acceptance");
	const byIdFinal = new Map(
		(phase01Final.dispatches as Payload[]).map((dispatch) => [String(dispatch.dispatchId), dispatch]),
	);
	assert.notEqual(byIdFinal.get(String(w1.dispatchId))?.stale, true);
	assert.equal(byIdFinal.get(String(r1.dispatchId))?.verdict, "pass");
	assert.equal(byIdFinal.get(String(w2.dispatchId))?.stale, true);
	assert.equal(byIdFinal.get(String(r2.dispatchId))?.stale, true);

	const phase02Reviewer = committed(
		await h.run("dispatch", {
			phaseId: "02",
			...reviewerJob({ reviewOf: String(phase02Worker.dispatchId), criterionIds: ["C1"] }),
		}),
	);
	assert.equal(phase02Reviewer.role, "reviewer");
	assert.equal(phase02Reviewer.verdict, "pass");
	const completed2 = committed(
		await h.run("complete", {
			phaseId: "02",
			summary: "negative discrimination delivered",
			conditions: [
				{
					id: "C1",
					status: "pass",
					outcome: "negative",
					evidence: ["work/negative-result.txt"],
					reviewerDispatchId: phase02Reviewer.dispatchId,
				},
			],
		}),
	);
	assert.equal(completed2.status, "awaiting_acceptance");
	assert.equal(completed2.acceptanceWritten, false);
	const delivery2 = completed2.delivery as Payload;
	assert.equal(delivery2.status, "awaiting_acceptance");
	assert.equal((delivery2.conditions as Payload[])[0].outcome, "negative");
	const phase02Final = h.readRun(init2);
	assert.equal(phase02Final.status, "awaiting_acceptance");
	const report2 = readFileSync(
		join(h.project, `phases/02-work/runs/${String(phase02Final.runId)}/RUN-REPORT.md`),
		"utf8",
	);
	assert.match(report2, /outcome=negative/);
	assert.doesNotMatch(report2, /outcome=positive/);
	assert.doesNotMatch(report2, /acceptanceWritten:\s*true/i);
	assert.doesNotMatch(report2, /^\s*##\s*Acceptance\b/im);
	assert.equal(report2.includes("Acceptance written: false"), true);

	assert.equal(h.hostPortCalls.length, 8);
	assert.deepEqual(
		h.hostPortCalls.map((call) => call.role),
		["worker", "reviewer", "worker", "reviewer", "worker", "worker", "reviewer", "reviewer"],
	);
	assert.equal(h.localPortCalls.length, 0);
	assert.deepEqual(readFileSync(h.state), stateBefore);
	const changed = changedPaths(projectBefore, h.snapshot());
	assert.equal(changed.includes("state/state.json"), false);
	assert.equal(
		changed.filter(
			(path) =>
				!path.startsWith("phases/") && !path.startsWith("state/.workflow/") && !path.startsWith("state/backups/"),
		).length,
		0,
	);
	assert.equal(
		changed.some((path) => /REVIEW\.json$|CLOSE\.json$|accept/i.test(path)),
		false,
	);
	for (const phaseDir of ["01-energy", "02-work"]) {
		assert.equal(existsSync(join(h.project, "phases", phaseDir, "REVIEW.json")), false);
		assert.equal(existsSync(join(h.project, "phases", phaseDir, "CLOSE.json")), false);
	}
	const inspected = committedRead(await h.readTool({ target: "run-plan", phaseId: "01" }));
	const inspectedRun = (inspected.runs as Payload[])[0];
	assert.equal(inspectedRun.revision, 1);
	assert.equal(inspectedRun.multiPlan, true);
	const inspectedDelivery = inspectedRun.delivery as Payload;
	assert.equal(inspectedDelivery.status, "awaiting_acceptance");
	assert.equal(inspectedDelivery.acceptanceWritten, false);
});
