import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import type { ToolResult, WorkflowLocalDispatchPort, WorkflowLocalDispatchReceipt } from "@physgo/contracts";
import type { SubagentDispatchReceipt, SubagentPort } from "../../features/workflow/src/engine/contracts/connectors.ts";
import { localPort } from "../../features/workflow/src/local-port.ts";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { createRuntimeHost } from "../src/host.ts";

type Payload = Record<string, unknown>;
type Behavior = "completed" | "running" | "unknown" | "throw";
interface RunRecord {
	readonly status: string;
	readonly unknown: boolean;
	readonly revision?: number;
	readonly criteria?: Payload[];
	readonly revisions?: Payload[];
	readonly dispatches: Payload[];
	readonly checkpoints: Payload[];
	readonly budget?: Payload;
	readonly pauseReason?: unknown;
	readonly pausedAt?: unknown;
	readonly lateResults?: Payload[];
	readonly delivery?: Payload;
	readonly [key: string]: unknown;
}

const PHASE_ID = "01";
const PLAN_C1_C2 = `# Plan

大目标：Synthetic run-plan delivery verification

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
function reviewerJob(args: {
	readonly reviewOf: string;
	readonly criterionIds: string[];
	readonly extra?: Payload;
}): Payload {
	return {
		role: "reviewer",
		taskMode: "evidence",
		brief: BRIEF,
		reviewOf: args.reviewOf,
		criterionIds: args.criterionIds,
		reviewMode: "new",
		...(args.extra ?? {}),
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
	assert.equal(details.outcome, "read_only");
	return details.result;
}
function rejected(response: ToolResult): ToolResult {
	assert.equal(response.isError, true, JSON.stringify(response));
	return response;
}
function errorMessage(response: ToolResult): string {
	const details = response.details as { error?: { message?: string } } | undefined;
	return details?.error?.message ?? JSON.stringify(response);
}
function errorCode(response: ToolResult): string | undefined {
	const details = response.details as { error?: { code?: string } } | undefined;
	return details?.error?.code;
}
function sha256HexText(value: string): string {
	return createHash("sha256").update(value).digest("hex");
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

async function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "stage3-runplan-"));
	const cwd = join(root, "workspace");
	const project = join(cwd, "project");
	const work = join(cwd, "work");
	const [agentDir, homeDir, tmpDir] = ["agent", "home", "tmp"].map((name) => join(root, name));
	for (const path of [project, work, agentDir, homeDir, tmpDir]) mkdirSync(path, { recursive: true });
	seedProject(project);
	writeFileSync(join(work, "input.txt"), "synthetic bounded input");
	mkdirSync(join(project, "work"), { recursive: true });
	for (const name of ["c1.txt", "c2.txt", "negative-result.txt", "review-evidence.txt", "evidence.txt"]) {
		writeFileSync(join(project, "work", name), `synthetic ${name} evidence\n`);
	}
	writeFileSync(
		join(agentDir, "workflow.json"),
		JSON.stringify({ schemaVersion: 3, projectRoot: project, connectors: { subagents: { enabled: true } } }),
	);
	let behavior: Behavior = "completed";
	const dispatchCalls: { dispatchId: string; task: string; role: string; disk: Payload[] }[] = [];
	const localDispatchCalls: string[] = [];
	const lookupCalls: string[] = [];
	const cancelCalls: string[] = [];
	const receipts = new Map<string, WorkflowLocalDispatchReceipt>();
	const overrides = new Map<string, WorkflowLocalDispatchReceipt>();
	const hostReceipts = new Map<string, SubagentDispatchReceipt>();
	let reviewVerdict: SubagentDispatchReceipt["reviewVerdict"] | null = "pass";
	let reviewerEvidence: string[] | undefined = ["work/review-evidence.txt"];
	let reviewerFilesWritten: string[] | undefined;
	let workerReceiptFields: { filesWritten?: string[]; evidence?: string[] } = {};
	let receiptRoleOverride: string | undefined;
	let allowDecision = true;
	let decisions = 0;
	let preview = "";
	function readAllRuns(): Payload[] {
		const phasesDir = join(project, "phases");
		if (!existsSync(phasesDir)) return [];
		const out: Payload[] = [];
		for (const phase of readdirSync(phasesDir, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name),
		)) {
			if (!phase.isDirectory()) continue;
			const runsDir = join(phasesDir, phase.name, "runs");
			if (!existsSync(runsDir)) continue;
			for (const run of readdirSync(runsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
				if (!run.isDirectory()) continue;
				const file = join(runsDir, run.name, "RUN.json");
				if (!existsSync(file)) continue;
				out.push(JSON.parse(readFileSync(file, "utf8")) as Payload);
			}
		}
		return out;
	}
	const port: WorkflowLocalDispatchPort = {
		async dispatch(request) {
			// Local host port is worker-only; host-injected SubagentPort must win.
			localDispatchCalls.push(request.dispatchId);
			if (behavior === "throw") throw new Error("synthetic transport disconnected");
			const receipt: WorkflowLocalDispatchReceipt = { dispatchId: request.dispatchId, status: behavior };
			receipts.set(request.dispatchId, receipt);
			return receipt;
		},
		async lookup(dispatchId) {
			lookupCalls.push(dispatchId);
			return overrides.get(dispatchId) ?? receipts.get(dispatchId);
		},
		async cancel(dispatchId) {
			cancelCalls.push(dispatchId);
			const receipt: WorkflowLocalDispatchReceipt = { dispatchId, status: "cancelled" };
			receipts.set(dispatchId, receipt);
			overrides.set(dispatchId, receipt);
			return receipt;
		},
	};
	const hostSubagentPort: SubagentPort = {
		kind: "subagents",
		async dispatch(request) {
			const disk = readAllRuns();
			dispatchCalls.push({
				dispatchId: request.dispatchId,
				task: request.brief,
				role: request.role,
				disk,
			});
			if (behavior === "throw") throw new Error("synthetic transport disconnected");
			const role = receiptRoleOverride ?? request.role;
			const receipt: SubagentDispatchReceipt = {
				dispatchId: request.dispatchId,
				role,
				status: behavior,
				startedAt: "2026-12-29T00:00:00.000Z",
				...(request.role === "worker" && workerReceiptFields.filesWritten !== undefined
					? { filesWritten: workerReceiptFields.filesWritten }
					: {}),
				...(request.role === "worker" && workerReceiptFields.evidence !== undefined
					? { evidence: workerReceiptFields.evidence }
					: {}),
				...(request.role === "reviewer" && reviewVerdict !== null ? { reviewVerdict } : {}),
				...(request.role === "reviewer" && reviewerEvidence !== undefined ? { evidence: reviewerEvidence } : {}),
				...(request.role === "reviewer" && reviewerFilesWritten !== undefined
					? { filesWritten: reviewerFilesWritten }
					: {}),
			};
			hostReceipts.set(request.dispatchId, receipt);
			return { ok: true, outcome: "read_only", data: receipt };
		},
		async status(dispatchId) {
			lookupCalls.push(dispatchId);
			const override = overrides.get(dispatchId);
			const base = hostReceipts.get(dispatchId);
			if (override === undefined && base === undefined) {
				return {
					ok: false,
					outcome: "not_committed",
					error: { code: "NOT_FOUND", message: `no receipt for ${dispatchId}` },
				};
			}
			const statusValue = override?.status ?? base?.status ?? "unknown";
			const status: SubagentDispatchReceipt["status"] =
				statusValue === "timed_out" ? "unknown" : (statusValue as SubagentDispatchReceipt["status"]);
			const receipt: SubagentDispatchReceipt = {
				dispatchId,
				role: base?.role ?? "worker",
				status,
				startedAt: base?.startedAt ?? "2026-12-29T00:00:00.000Z",
				...(base?.reviewVerdict !== undefined ? { reviewVerdict: base.reviewVerdict } : {}),
				...(base?.evidence !== undefined ? { evidence: base.evidence } : {}),
				...(base?.filesWritten !== undefined ? { filesWritten: base.filesWritten } : {}),
			};
			return { ok: true, outcome: "read_only", data: receipt };
		},
		async cancel(dispatchId) {
			cancelCalls.push(dispatchId);
			const receipt: SubagentDispatchReceipt = {
				dispatchId,
				role: hostReceipts.get(dispatchId)?.role ?? "worker",
				status: "cancelled",
				startedAt: "2026-12-29T00:00:00.000Z",
			};
			hostReceipts.set(dispatchId, receipt);
			overrides.set(dispatchId, { dispatchId, status: "cancelled" });
			return { ok: true, outcome: "read_only", data: receipt };
		},
	};
	function open(withPort: boolean) {
		return createRuntimeHost({
			cwd,
			agentDir,
			homeDir,
			tmpDir,
			env: { HOME: homeDir, TMPDIR: tmpDir, PI_CODING_AGENT_DIR: agentDir },
			workflow: "local",
			workflowWriteRoot: work,
			...(withPort ? { workflowDispatch: port, workflowConnectorPorts: { subagents: hostSubagentPort } } : {}),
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
					decisions += 1;
					preview = request.body ?? "";
					return { requestId: request.requestId, action: allowDecision ? "approve" : "deny" };
				},
			},
		});
	}
	let host: Awaited<ReturnType<typeof open>> | undefined = await open(true);
	let hasPort = true;
	t.after(async () => {
		try {
			await host?.dispose();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	function apply(op: string, payload: Payload) {
		assert.ok(host);
		return host.runtime.executeTool("workflow_apply", { op, payload });
	}
	function readTool(payload: Payload) {
		assert.ok(host);
		return host.runtime.executeTool("workflow_read", { op: "inspect", payload });
	}
	const run = (action: string, args: Payload = {}) => apply("run-plan", { phaseId: PHASE_ID, action, ...args });
	async function createApprovedPlan(phaseId: string, slug: string, title: string, content: string) {
		if (phaseId === PHASE_ID) {
			committed(await apply("plan", { phaseId, planId: phaseId + "-01", content, targetPlanState: "draft" }));
		} else {
			committed(
				await apply("plan", {
					phaseId,
					phase: { slug, title },
					content,
					targetPlanState: "draft",
				}),
			);
		}
		committed(await apply("plan", { phaseId, targetPlanState: "approved" }));
	}
	async function reapprovePlan(phaseId: string, content: string) {
		committed(await apply("advance", { phaseId, transition: "reset", reason: "approved plan revision" }));
		committed(await apply("plan", { phaseId, planId: phaseId + "-01", content, targetPlanState: "draft" }));
		committed(await apply("plan", { phaseId, targetPlanState: "approved" }));
	}
	async function restartWithoutPort() {
		await host?.dispose();
		host = undefined;
		hasPort = false;
		host = await open(false);
	}
	return {
		root,
		cwd,
		project,
		work,
		state: join(project, "state/state.json"),
		apply,
		readTool,
		run,
		createApprovedPlan,
		reapprovePlan,
		restartWithoutPort,
		readAllRuns,
		preview: () => preview,
		snapshot: () => snapshot(project),
		dispatchCalls,
		localDispatchCalls,
		lookupCalls,
		cancelCalls,
		receipts,
		overrides,
		hasPort: () => hasPort,
		setBehavior: (value: Behavior) => {
			behavior = value;
		},
		setReviewVerdict: (value: SubagentDispatchReceipt["reviewVerdict"] | null) => {
			reviewVerdict = value;
		},
		setReviewerEvidence: (value: string[] | undefined) => {
			reviewerEvidence = value;
		},
		setReviewerFilesWritten: (value: string[] | undefined) => {
			reviewerFilesWritten = value;
		},
		setWorkerReceipt: (value: { filesWritten?: string[]; evidence?: string[] }) => {
			workerReceiptFields = value;
		},
		setReceiptRoleOverride: (value: string | undefined) => {
			receiptRoleOverride = value;
		},
		setDecision: (value: boolean) => {
			allowDecision = value;
		},
		decisions: () => decisions,
		get host() {
			assert.ok(host);
			return host;
		},
		runFile: (result: Payload) => join(project, String(result.runPath)),
		readRun: (result: Payload): RunRecord =>
			JSON.parse(readFileSync(join(project, String(result.runPath)), "utf8")) as RunRecord,
	};
}

const BUDGET = {
	maxSubagents: 1,
	maxRounds: 1,
	maxDurationMs: 300_000,
	maxDispatches: 2,
	roles: ["worker"],
} as const;

test("stage3 run-plan a: multiPlan shared budgetId aggregates maxDispatches across phases and survives pause/resume", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1_C2);
	await h.createApprovedPlan("02", "work", "Work", PLAN_C1);
	const before = h.snapshot();
	rejected(await h.run("init", { phaseId: "01", budget: { ...BUDGET, maxDispatches: 25 } }));
	rejected(await h.run("init", { phaseId: "01", budget: { ...BUDGET, roles: ["thinker"] } }));
	rejected(await h.run("init", { phaseId: "01", budget: { ...BUDGET, roles: ["worker", "worker"] } }));
	assert.deepEqual(h.snapshot(), before);
	const first = committed(await h.run("init", { phaseId: "01", budgetId: "shared-budget", budget: BUDGET }));
	const run1 = h.readRun(first);
	assert.equal(run1.status, "running");
	assert.equal(run1.revision, 0);
	assert.deepEqual(run1.criteria, [
		{ id: "C1", text: "produce a checked numeric result" },
		{ id: "C2", text: "produce a reproducible negative control" },
	]);
	// A second plan requires explicit multiPlan plus the same budgetId and byte-identical budget.
	let zeroBefore = h.snapshot();
	rejected(await h.run("init", { phaseId: "02", budgetId: "shared-budget", budget: BUDGET }));
	assert.deepEqual(h.snapshot(), zeroBefore);
	rejected(await h.run("init", { phaseId: "02", budget: BUDGET }));
	assert.deepEqual(h.snapshot(), zeroBefore);
	rejected(
		await h.run("init", {
			phaseId: "02",
			budgetId: "shared-budget",
			budget: { ...BUDGET, maxDispatches: 3 },
			multiPlan: true,
		}),
	);
	assert.deepEqual(h.snapshot(), zeroBefore);
	rejected(await h.run("init", { phaseId: "02", budgetId: "other-budget", budget: BUDGET, multiPlan: true }));
	assert.deepEqual(h.snapshot(), zeroBefore);
	const second = committed(
		await h.run("init", { phaseId: "02", budgetId: "shared-budget", budget: BUDGET, multiPlan: true }),
	);
	assert.equal(h.readRun(second).budgetId, "shared-budget");
	// Two completed dispatches exhaust the shared maxDispatches=2 across both plans.
	const d1 = committed(await h.run("dispatch", { phaseId: "01", ...workerJob() }));
	assert.equal(d1.status, "completed");
	assert.equal(d1.role, "worker");
	const d2 = committed(await h.run("dispatch", { phaseId: "02", ...workerJob() }));
	assert.equal(d2.status, "completed");
	zeroBefore = h.snapshot();
	rejected(await h.run("dispatch", { phaseId: "01", ...workerJob() }));
	rejected(await h.run("dispatch", { phaseId: "02", ...workerJob() }));
	assert.deepEqual(h.snapshot(), zeroBefore);
	// Pause/resume preserve budget, dispatch counters and already delivered evidence.
	const paused = committed(await h.run("pause", { phaseId: "01", reason: "hold plan 01" }));
	assert.equal(paused.status, "paused");
	assert.equal(h.readRun(first).pauseReason, "hold plan 01");
	assert.deepEqual(h.cancelCalls, []);
	const resumed = committed(await h.run("resume", { phaseId: "01" }));
	assert.equal(resumed.status, "running");
	const run1After = h.readRun(first);
	assert.equal(run1After.status, "running");
	assert.equal(run1After.dispatches.length, 1);
	assert.deepEqual(run1After.budget, { ...BUDGET });
	assert.equal(run1After.pauseReason, undefined);
	assert.equal(run1After.dispatches[0].stale === true, false);
	zeroBefore = h.snapshot();
	rejected(await h.run("dispatch", { phaseId: "01", ...workerJob() }));
	assert.deepEqual(h.snapshot(), zeroBefore);
	const u1 = await h.run("update", { phaseId: "01", checkpoint: "still running after resume" });
	committed(u1);
	assert.equal(h.readRun(first).status, "running");
});

test("stage3 run-plan b: revise invalidates only affected criterion evidence, preserves old records/budget, and completes against both old C1 and new C2", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1_C2);
	const budget = {
		maxSubagents: 1,
		maxRounds: 1,
		maxDurationMs: 300_000,
		maxDispatches: 6,
		roles: ["worker", "reviewer"],
	};
	const init = committed(await h.run("init", { phaseId: "01", budgetId: "revise-budget", budget }));
	const runFile = h.runFile(init);
	const w1 = committed(await h.run("dispatch", { ...workerJob({ criterionIds: ["C1"] }) }));
	const r1 = committed(
		await h.run("dispatch", reviewerJob({ reviewOf: String(w1.dispatchId), criterionIds: ["C1"] })),
	);
	const w2 = committed(await h.run("dispatch", { ...workerJob({ criterionIds: ["C2"] }) }));
	const r2 = committed(
		await h.run("dispatch", reviewerJob({ reviewOf: String(w2.dispatchId), criterionIds: ["C2"] })),
	);
	assert.equal(w1.role, "worker");
	assert.equal(r1.role, "reviewer");
	assert.equal(r1.taskMode, "evidence");
	assert.equal(r1.reviewMode, "new");
	assert.equal(r1.verdict, "pass");
	committed(await h.run("update", { phaseId: "01", checkpoint: "pre-revision checkpoint" }));
	assert.equal(h.cancelCalls.length, 0);
	assert.equal(runFile, join(h.project, String(init.runPath)));
	await h.reapprovePlan(
		"01",
		PLAN_C1_C2.replace(
			"- C2: produce a reproducible negative control",
			"- C2: produce a reproducible null-control result",
		),
	);
	const stateAfterApproval = readFileSync(h.state);
	assert.equal(readFileSync(h.state).toString(), stateAfterApproval.toString());
	const revised = committed(await h.run("revise", { phaseId: "01", reason: "C2 wording refined" }));
	assert.deepEqual(revised.affectedCriteria, ["C2"]);
	assert.equal(revised.revision, 1);
	assert.equal(revised.scopeBounded, true);
	assert.deepEqual(
		[...(revised.staleDispatchIds as string[])].sort(),
		[String(w2.dispatchId), String(r2.dispatchId)].sort(),
	);
	assert.deepEqual(readFileSync(h.state), stateAfterApproval);
	const revisedDoc = h.readRun(init);
	assert.equal(revisedDoc.revision, 1);
	assert.equal(revisedDoc.status, "running");
	assert.equal(revisedDoc.dispatches.length, 4);
	assert.deepEqual(revisedDoc.budget, budget);
	assert.equal(revisedDoc.checkpoints.length, 1);
	assert.equal((revisedDoc.revisions as Payload[]).length, 1);
	const revisionRecord = (revisedDoc.revisions as Payload[])[0];
	assert.equal(revisionRecord.revision, 1);
	assert.equal(typeof revisionRecord.planId, "string");
	assert.equal(typeof revisionRecord.planPath, "string");
	assert.equal(typeof revisionRecord.planHash, "string");
	assert.equal(typeof revisionRecord.approvedReceiptHash, "string");
	assert.equal(revisionRecord.scopeBounded, true);
	assert.equal(revisionRecord.reason, "C2 wording refined");
	assert.equal(typeof revisionRecord.at, "string");
	assert.deepEqual(
		(revisedDoc.criteria as Payload[]).map((c) => c.id),
		["C1", "C2"],
	);
	const byId = new Map((revisedDoc.dispatches as Payload[]).map((d) => [String(d.dispatchId), d]));
	assert.notEqual(byId.get(String(w1.dispatchId))?.stale, true);
	assert.notEqual(byId.get(String(r1.dispatchId))?.stale, true);
	assert.equal(byId.get(String(w2.dispatchId))?.stale, true);
	assert.equal(byId.get(String(r2.dispatchId))?.stale, true);
	assert.ok((byId.get(String(w2.dispatchId))?.staleReasons as string[]).includes("criterion_changed:C2"));
	assert.ok((byId.get(String(r2.dispatchId))?.staleReasons as string[]).includes("criterion_changed:C2"));
	// Late result for the old revision is isolated and never changes current status/staleness.
	const late = committed(
		await h.run("late_result", { phaseId: "01", dispatchId: String(w2.dispatchId), summary: "old revision late" }),
	);
	assert.equal(late.isolated, true);
	assert.equal(late.runStatus, "running");
	assert.equal(h.readRun(init).revision, 1);
	assert.equal(h.readRun(init).dispatches.length, 4);
	assert.equal((h.readRun(init).dispatches as Payload[]).find((d) => d.dispatchId === w2.dispatchId)?.stale, true);
	// Re-run only the affected criterion with a fresh worker + independent reviewer.
	const w2new = committed(await h.run("dispatch", { ...workerJob({ criterionIds: ["C2"] }) }));
	const r2new = committed(
		await h.run("dispatch", reviewerJob({ reviewOf: String(w2new.dispatchId), criterionIds: ["C2"] })),
	);
	assert.equal(w2new.revision, 1);
	assert.equal(r2new.revision, 1);
	const beforeComplete = h.snapshot();
	const stateBeforeComplete = readFileSync(h.state);
	const completed = committed(
		await h.run("complete", {
			phaseId: "01",
			summary: "C1 old review + C2 re-review complete",
			conditions: [
				{
					id: "C1",
					status: "pass",
					outcome: "positive",
					evidence: ["work/c1.txt"],
					reviewerDispatchId: r1.dispatchId,
				},
				{
					id: "C2",
					status: "pass",
					outcome: "positive",
					evidence: ["work/c2.txt"],
					reviewerDispatchId: r2new.dispatchId,
				},
			],
		}),
	);
	assert.equal(completed.status, "awaiting_acceptance");
	assert.equal(completed.deliveryStatus, "awaiting_acceptance");
	assert.equal(completed.acceptanceWritten, false);
	const delivery = completed.delivery as Payload;
	assert.equal(delivery.status, "awaiting_acceptance");
	assert.deepEqual(delivery.gaps, []);
	const completedDoc = h.readRun(init);
	assert.equal(completedDoc.status, "awaiting_acceptance");
	const afterComplete = h.snapshot();
	const changed = changedPaths(beforeComplete, afterComplete);
	assert.equal(changed.includes("state/state.json"), false);
	assert.ok(changed.includes("phases/01-energy/runs/run-001/RUN.json"));
	assert.ok(changed.includes("phases/01-energy/runs/run-001/RUN-REPORT.md"));
	assert.ok(changed.includes("phases/01-energy/runs/run-001/CHECKPOINTS.md"));
	assert.equal(
		changed.filter(
			(path) =>
				!path.startsWith("phases/") && !path.startsWith("state/.workflow/") && !path.startsWith("state/backups/"),
		).length,
		0,
	);
	assert.deepEqual(readFileSync(h.state), stateBeforeComplete);
	assert.equal(
		changed.some((path) => /REVIEW\.json$|CLOSE\.json$/.test(path)),
		false,
	);
	assert.equal(
		changed.some((path) => /SUMMARY\.md$/i.test(path) || /accept/i.test(path)),
		false,
	);
	const report = readFileSync(join(h.project, "phases/01-energy/runs/run-001/RUN-REPORT.md"), "utf8");
	assert.match(report, /## Criteria/);
	assert.match(report, /C1: produce a checked numeric result/);
	assert.match(report, /## Conditions/);
	assert.match(report, /## Reviews/);
	assert.match(report, /## Gaps/);
	assert.ok(report.includes(String(r1.dispatchId)));
	assert.ok(report.includes(String(r2new.dispatchId)));
	// Inspect exposes criteria/revisions/delivery/conditions and dispatch review/stale fields.
	const inspected = committedRead(await h.readTool({ target: "run-plan", phaseId: "01" }));
	const inspectedRun = (inspected.runs as Payload[])[0];
	assert.equal(inspectedRun.revision, 1);
	assert.equal((inspectedRun.criteria as Payload[]).length, 2);
	assert.equal((inspectedRun.revisions as Payload[]).length, 1);
	assert.equal((inspectedRun.delivery as Payload).status, "awaiting_acceptance");
	assert.equal((inspectedRun.conditions as Payload[]).length, 2);
	const inspectedById = new Map(
		(inspectedRun.dispatches as Payload[]).map((dispatch) => [String(dispatch.dispatchId), dispatch]),
	);
	assert.equal(inspectedById.get(String(r2new.dispatchId))?.reviewOf, w2new.dispatchId);
	assert.equal(inspectedById.get(String(r2new.dispatchId))?.reviewMode, "new");
	assert.equal(inspectedById.get(String(r2new.dispatchId))?.verdict, "pass");
	assert.equal(inspectedById.get(String(w2.dispatchId))?.stale, true);
	assert.ok((inspectedById.get(String(w2.dispatchId))?.staleReasons as string[]).includes("criterion_changed:C2"));
});

test("stage3 run-plan c1: negative outcome is delivered to awaiting_acceptance without rewriting it as positive or accepting", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("02", "work", "Work", PLAN_C1);
	const init = committed(
		await h.run("init", {
			phaseId: "02",
			budget: { maxSubagents: 1, maxRounds: 1, maxDispatches: 4, roles: ["worker", "reviewer"] },
		}),
	);
	const worker = committed(await h.run("dispatch", { phaseId: "02", ...workerJob({ criterionIds: ["C1"] }) }));
	const reviewer = committed(
		await h.run("dispatch", {
			phaseId: "02",
			...reviewerJob({ reviewOf: String(worker.dispatchId), criterionIds: ["C1"] }),
		}),
	);
	const stateBeforeComplete = readFileSync(h.state);
	const before = h.snapshot();
	const completed = committed(
		await h.run("complete", {
			phaseId: "02",
			summary: "Negative discrimination delivered",
			conditions: [
				{
					id: "C1",
					status: "pass",
					outcome: "negative",
					evidence: ["work/negative-result.txt"],
					reviewerDispatchId: reviewer.dispatchId,
				},
			],
		}),
	);
	assert.equal(completed.status, "awaiting_acceptance");
	assert.equal(completed.acceptanceWritten, false);
	const delivery = completed.delivery as Payload;
	assert.equal(delivery.status, "awaiting_acceptance");
	assert.equal((delivery.conditions as Payload[])[0].outcome, "negative");
	const after = h.snapshot();
	assert.deepEqual(readFileSync(h.state), stateBeforeComplete);
	const changed = changedPaths(before, after);
	assert.equal(
		changed.some((path) => /REVIEW\.json$|CLOSE\.json$/.test(path)),
		false,
	);
	const report = readFileSync(join(h.project, `phases/02-work/runs/${String(init.runId)}/RUN-REPORT.md`), "utf8");
	assert.match(report, /outcome=negative/);
	assert.doesNotMatch(report, /outcome=positive/);
	assert.match(report, /## Reviews/);
	assert.match(report, new RegExp(String(reviewer.dispatchId)));
});

test("stage3 run-plan c2: missing independent review or fail/uncovered produces partial delivery with visible gaps", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1_C2);
	const init = committed(
		await h.run("init", {
			phaseId: "01",
			budget: { maxSubagents: 1, maxRounds: 1, maxDispatches: 4, roles: ["worker", "reviewer"] },
		}),
	);
	const worker = committed(await h.run("dispatch", { ...workerJob({ criterionIds: ["C1", "C2"] }) }));
	assert.equal(worker.status, "completed");
	const noReview = committed(
		await h.run("complete", {
			phaseId: "01",
			conditions: [
				{ id: "C1", status: "pass", outcome: "positive", evidence: ["work/c1.txt"] },
				{ id: "C2", status: "pass", outcome: "positive", evidence: ["work/c2.txt"] },
			],
		}),
	);
	assert.equal(noReview.status, "awaiting_acceptance");
	assert.equal((noReview.delivery as Payload).status, "partial");
	const noReviewGaps = (noReview.delivery as Payload).gaps as string[];
	assert.ok(noReviewGaps.some((gap) => gap.includes("C1") && gap.includes("missing independent review")));
	assert.ok(noReviewGaps.some((gap) => gap.includes("C2") && gap.includes("missing independent review")));
	assert.equal(noReview.acceptanceWritten, false);
	const report1 = readFileSync(join(h.project, `phases/01-energy/runs/${String(init.runId)}/RUN-REPORT.md`), "utf8");
	assert.match(report1, /## Gaps/);
	assert.match(report1, /missing independent review: C1/);

	// A fresh run for fail/uncovered/inconclusive with no positive claim.
	await h.createApprovedPlan("02", "work", "Work", PLAN_C1_C2);
	const init2 = committed(
		await h.run("init", {
			phaseId: "02",
			budgetId: "partial-budget",
			budget: { maxSubagents: 1, maxRounds: 1, maxDispatches: 2, roles: ["worker"] },
		}),
	);
	const partial = committed(
		await h.run("complete", {
			phaseId: "02",
			conditions: [
				{
					id: "C1",
					status: "fail",
					outcome: "inconclusive",
					evidence: ["work/c1.txt"],
					reason: "evidence insufficient to distinguish hypotheses",
				},
				{ id: "C2", status: "uncovered", reason: "not executed" },
			],
		}),
	);
	assert.equal(partial.status, "awaiting_acceptance");
	assert.equal((partial.delivery as Payload).status, "partial");
	assert.equal(partial.acceptanceWritten, false);
	const gaps = (partial.delivery as Payload).gaps as string[];
	assert.ok(gaps.some((gap) => gap.includes("criterion failed: C1")));
	assert.ok(gaps.some((gap) => gap.includes("criterion uncovered: C2")));
	assert.ok(gaps.some((gap) => gap.includes("inconclusive")));
	const unresolved = (partial.delivery as Payload).unresolved as string[];
	assert.ok(unresolved.some((item) => item.includes("C1") && item.includes("evidence insufficient")));
	const report2 = readFileSync(join(h.project, `phases/02-work/runs/${String(init2.runId)}/RUN-REPORT.md`), "utf8");
	assert.match(report2, /outcome=inconclusive/);
	assert.match(report2, /insufficient evidence/);
	assert.doesNotMatch(report2, /outcome=positive/);
});

test("stage3 run-plan d: unknown dispatch keeps reservation, blocks dispatch/complete, reconciles only via host receipt without redispatched port calls, and late_result is isolated", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1);
	const budget = { maxSubagents: 1, maxRounds: 1, maxDispatches: 3, roles: ["worker", "reviewer"] };
	const init = committed(await h.run("init", { phaseId: "01", budgetId: "unknown-budget", budget }));
	h.setBehavior("throw");
	const dispatched = committed(await h.run("dispatch", { ...workerJob({ criterionIds: ["C1"] }) }));
	assert.equal(dispatched.status, "unknown");
	assert.equal(dispatched.unknown, true);
	assert.equal(h.dispatchCalls.length, 1);
	const observation = h.dispatchCalls[0].disk.find((doc) =>
		(doc.dispatches as Payload[]).some((d) => d.dispatchId === dispatched.dispatchId),
	);
	assert.ok(observation, "reservation must be on disk when the port is called");
	assert.equal(observation.status, "unknown");
	assert.equal(observation.unknown, true);
	const reserved = (observation.dispatches as Payload[]).find((d) => d.dispatchId === dispatched.dispatchId);
	assert.equal(reserved?.status, "unknown");
	const docUnknown = h.readRun(init);
	assert.equal(docUnknown.status, "unknown");
	assert.equal(docUnknown.unknown, true);
	let zeroBefore = h.snapshot();
	rejected(await h.run("dispatch", { ...workerJob({ criterionIds: ["C1"] }) }));
	assert.equal(h.dispatchCalls.length, 1);
	assert.deepEqual(h.snapshot(), zeroBefore);
	rejected(
		await h.run("complete", {
			phaseId: "01",
			conditions: [{ id: "C1", status: "pass", evidence: ["work/c1.txt"] }],
		}),
	);
	assert.deepEqual(h.snapshot(), zeroBefore);
	// Unconfirmed host lookup cannot reconcile and writes nothing.
	zeroBefore = h.snapshot();
	rejected(await h.run("reconcile", { phaseId: "01", dispatchId: dispatched.dispatchId }));
	assert.deepEqual(h.snapshot(), zeroBefore);
	assert.equal(h.dispatchCalls.length, 1);
	// Host-confirmed receipt reconciles in place: no second dispatch call, no cancel, count unchanged.
	h.overrides.set(String(dispatched.dispatchId), {
		dispatchId: String(dispatched.dispatchId),
		status: "completed",
	});
	const reconciled = committed(await h.run("reconcile", { phaseId: "01", dispatchId: dispatched.dispatchId }));
	assert.equal(reconciled.dispatchStatus, "completed");
	assert.equal(reconciled.runStatus, "running");
	assert.equal(h.dispatchCalls.length, 1);
	assert.equal(h.cancelCalls.length, 0);
	assert.ok(h.lookupCalls.filter((id) => id === dispatched.dispatchId).length > 0);
	const docReconciled = h.readRun(init);
	assert.equal(docReconciled.unknown, false);
	assert.equal(docReconciled.status, "running");
	assert.equal(docReconciled.dispatches.length, 1);
	assert.equal((docReconciled.dispatches as Payload[])[0].status, "completed");
	// late_result is reachable through workflow_apply and never changes status.
	const late = committed(
		await h.run("late_result", { phaseId: "01", dispatchId: dispatched.dispatchId, summary: "late isolated" }),
	);
	assert.equal(late.isolated, true);
	assert.equal(late.dispatchStatusBefore, "completed");
	assert.equal(late.dispatchStatusAfter, "completed");
	assert.equal(late.runStatus, "running");
	const docLate = h.readRun(init);
	assert.equal(docLate.status, "running");
	assert.equal(docLate.dispatches.length, 1);
	assert.equal((docLate.dispatches as Payload[])[0].status, "completed");
	assert.equal((docLate.lateResults as Payload[]).length, 1);
});

test("stage3 run-plan d2: reconcile cannot clear run.unknown while another unknown dispatch remains", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1);
	const budget = {
		maxSubagents: 1,
		maxRounds: 1,
		maxDurationMs: 300_000,
		maxDispatches: 2,
		roles: ["worker"],
	};
	const init = committed(await h.run("init", { phaseId: "01", budget, budgetId: "multi-unknown-budget" }));
	h.setBehavior("throw");
	const dispatched = committed(await h.run("dispatch", { ...workerJob() }));
	const runFile = h.runFile(init);
	const doc = JSON.parse(readFileSync(runFile, "utf8")) as Payload;
	const first = (doc.dispatches as Payload[])[0];
	(doc.dispatches as Payload[]).push({
		...first,
		dispatchId: "dispatch-second-unknown",
		status: "unknown",
	});
	writeFileSync(runFile, JSON.stringify(doc));
	h.overrides.set(String(dispatched.dispatchId), {
		dispatchId: String(dispatched.dispatchId),
		status: "completed",
	});
	const reconciled = committed(await h.run("reconcile", { phaseId: "01", dispatchId: dispatched.dispatchId }));
	assert.equal(reconciled.unknown, true);
	assert.equal(reconciled.runStatus, "unknown");
	const after = h.readRun(init);
	assert.equal(after.unknown, true);
	assert.equal(after.status, "unknown");
	const dispatches = after.dispatches as Payload[];
	assert.equal(dispatches.find((d) => d.dispatchId === dispatched.dispatchId)?.status, "completed");
	assert.equal(dispatches.find((d) => d.dispatchId === "dispatch-second-unknown")?.status, "unknown");
});

test("stage3 run-plan e: pause records intent without cancelling, resume restores running with budget/evidence preserved, and cancel remains terminal from paused", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1);
	const budget = {
		maxSubagents: 1,
		maxRounds: 1,
		maxDurationMs: 300_000,
		maxDispatches: 2,
		roles: ["worker"],
	};
	const init = committed(await h.run("init", { phaseId: "01", budgetId: "pause-budget", budget }));
	h.setBehavior("running");
	const dispatched = committed(await h.run("dispatch", { ...workerJob() }));
	assert.equal(dispatched.status, "running");
	const dispatchId = String(dispatched.dispatchId);
	const paused = committed(await h.run("pause", { phaseId: "01", reason: "user asked to stop" }));
	assert.equal(paused.status, "paused");
	assert.equal(paused.cancelled, false);
	assert.deepEqual(h.cancelCalls, []);
	const docPaused = h.readRun(init);
	assert.equal(docPaused.status, "paused");
	assert.equal(docPaused.pauseReason, "user asked to stop");
	assert.equal(typeof docPaused.pausedAt, "string");
	assert.equal((docPaused.dispatches as Payload[])[0].status, "running");
	assert.deepEqual(docPaused.budget, budget);
	let zeroBefore = h.snapshot();
	rejected(await h.run("dispatch", { ...workerJob() }));
	assert.deepEqual(h.snapshot(), zeroBefore);
	const completeRejected = rejected(
		await h.run("complete", {
			phaseId: "01",
			conditions: [{ id: "C1", status: "pass", evidence: ["work/c1.txt"] }],
		}),
	);
	assert.match(errorMessage(completeRejected), /paused/);
	assert.deepEqual(h.snapshot(), zeroBefore);
	const resumed = committed(await h.run("resume", { phaseId: "01" }));
	assert.equal(resumed.status, "running");
	assert.equal(resumed.previousStatus, "paused");
	const docResumed = h.readRun(init);
	assert.equal(docResumed.status, "running");
	assert.equal(docResumed.pauseReason, undefined);
	assert.equal(docResumed.dispatches.length, 1);
	assert.equal((docResumed.dispatches as Payload[])[0].status, "running");
	assert.deepEqual(docResumed.budget, budget);
	assert.equal(h.cancelCalls.length, 0);
	// Finish the running task by host receipt, then dispatch one more; budget is not reset.
	h.overrides.set(dispatchId, { dispatchId, status: "completed" });
	committed(await h.run("reconcile", { phaseId: "01", dispatchId }));
	h.setBehavior("completed");
	const second = committed(await h.run("dispatch", { ...workerJob() }));
	assert.equal(second.status, "completed");
	assert.equal(h.readRun(init).dispatches.length, 2);
	zeroBefore = h.snapshot();
	rejected(await h.run("dispatch", { ...workerJob() }));
	assert.deepEqual(h.snapshot(), zeroBefore);
	// Cancel from paused is still terminal and does not call cancel for completed dispatches.
	committed(await h.run("pause", { phaseId: "01", reason: "stop all" }));
	const cancelled = committed(await h.run("cancel", { phaseId: "01", reason: "user stop" }));
	assert.equal(cancelled.status, "cancelled");
	assert.equal(cancelled.runStatus, "cancelled");
	assert.deepEqual(h.cancelCalls, []);
	assert.equal(h.readRun(init).status, "cancelled");
	zeroBefore = h.snapshot();
	rejected(await h.run("resume", { phaseId: "01" }));
	rejected(await h.run("complete", { phaseId: "01", conditions: [] }));
	rejected(await h.run("dispatch", { ...workerJob() }));
	assert.deepEqual(h.snapshot(), zeroBefore);
});

test("stage3 run-plan e2: cancel from paused with an in-flight running dispatch calls port.cancel and never dispatches again", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1);
	const init = committed(
		await h.run("init", {
			phaseId: "01",
			budget: { maxSubagents: 1, maxRounds: 1, maxDispatches: 2, roles: ["worker"] },
		}),
	);
	h.setBehavior("running");
	const dispatched = committed(await h.run("dispatch", { ...workerJob() }));
	const dispatchId = String(dispatched.dispatchId);
	committed(await h.run("pause", { phaseId: "01", reason: "hold before cancel" }));
	assert.deepEqual(h.cancelCalls, []);
	const cancelled = committed(await h.run("cancel", { phaseId: "01", reason: "user explicit stop" }));
	assert.equal(cancelled.status, "cancelled");
	assert.equal(cancelled.runStatus, "cancelled");
	assert.deepEqual(h.cancelCalls, [dispatchId]);
	const doc = h.readRun(init);
	assert.equal(doc.status, "cancelled");
	assert.equal((doc.dispatches as Payload[])[0].status, "cancelled");
	const before = h.snapshot();
	rejected(await h.run("resume", { phaseId: "01" }));
	assert.deepEqual(h.snapshot(), before);
});

test("stage3 run-plan e3: cancel without an available port keeps zero-write fail-closed behavior", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1);
	const init = committed(
		await h.run("init", {
			phaseId: "01",
			budget: { maxSubagents: 1, maxRounds: 1, maxDispatches: 2, roles: ["worker"] },
		}),
	);
	h.setBehavior("running");
	const dispatched = committed(await h.run("dispatch", { ...workerJob() }));
	assert.equal(h.readRun(init).status, "running");
	await h.restartWithoutPort();
	const before = h.snapshot();
	rejected(await h.run("cancel", { phaseId: "01", dispatchId: dispatched.dispatchId }));
	assert.deepEqual(h.snapshot(), before);
	assert.equal(h.readRun(init).status, "running");
});

test("stage3 run-plan f1: duplicate dispatchId is rejected with zero writes and never redispatched", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1_C2);
	committed(
		await h.run("init", {
			phaseId: "01",
			budget: { maxSubagents: 1, maxRounds: 1, maxDispatches: 2, roles: ["worker", "reviewer"] },
		}),
	);
	const first = committed(await h.run("dispatch", { ...workerJob(), dispatchId: "dispatch-fixed" }));
	assert.equal(first.dispatchId, "dispatch-fixed");
	assert.equal(h.dispatchCalls.length, 1);
	const before = h.snapshot();
	rejected(await h.run("dispatch", { ...workerJob(), dispatchId: "dispatch-fixed" }));
	assert.deepEqual(h.snapshot(), before);
	assert.equal(h.dispatchCalls.length, 1);
});

test("stage3 run-plan f2: failure, overreach, denied confirmation and parameter errors write nothing", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1_C2);
	const init = committed(
		await h.run("init", {
			phaseId: "01",
			budget: { maxSubagents: 1, maxRounds: 1, maxDispatches: 1, roles: ["worker"] },
		}),
	);
	const before = h.snapshot();
	rejected(
		await h.run("dispatch", {
			...reviewerJob({ reviewOf: "missing-worker", criterionIds: ["C1"] }),
		}),
	);
	rejected(await h.run("dispatch", { role: "worker", taskMode: "artifact", brief: {} }));
	rejected(await h.run("dispatch", { ...workerJob(), taskMode: "evidence" }));
	rejected(await h.run("dispatch", { ...workerJob({ criterionIds: ["C9"] }) }));
	rejected(await h.run("dispatch", { ...workerJob({ criterionIds: ["C1", "C1"] }) }));
	rejected(await h.run("resume", { phaseId: "01" }));
	rejected(await h.run("revise", { phaseId: "01", reason: "unchanged plan" }));
	rejected(await h.run("complete", { phaseId: "01", summary: "missing conditions" }));
	rejected(
		await h.run("complete", {
			phaseId: "01",
			conditions: [
				{ id: "C1", status: "pass", evidence: ["a"] },
				{ id: "C2", status: "pass", evidence: ["b"] },
				{ id: "C9", status: "pass", evidence: ["c"] },
			],
		}),
	);
	rejected(await h.run("complete", { phaseId: "01", conditions: [{ id: "C1", status: "pass", evidence: ["a"] }] }));
	rejected(
		await h.run("complete", {
			phaseId: "01",
			conditions: [
				{ id: "C1", status: "pass", evidence: ["a"] },
				{ id: "C1", status: "pass", evidence: ["b"] },
			],
		}),
	);
	rejected(
		await h.run("complete", {
			phaseId: "01",
			conditions: [
				{ id: "C1", status: "ok", evidence: ["a"] },
				{ id: "C2", status: "pass", evidence: ["b"] },
			],
		}),
	);
	rejected(await h.run("late_result", { phaseId: "01", dispatchId: "missing", summary: "x", acceptance: true }));
	assert.deepEqual(h.snapshot(), before);
	assert.equal(h.dispatchCalls.length, 0);
	// Denied confirmation makes zero writes and still consumes one decision request.
	const decisionsBefore = h.decisions();
	h.setDecision(false);
	rejected(await h.run("pause", { phaseId: "01", reason: "denied" }));
	assert.equal(h.decisions(), decisionsBefore + 1);
	assert.deepEqual(h.snapshot(), before);
	h.setDecision(true);
	assert.equal(h.readRun(init).status, "running");
});

test("stage3 run-plan f3: legacy PLAN without criteria keeps the old single completed worker completion path and accepts an object report", async (t) => {
	const h = await fixture(t);
	committed(await h.apply("plan", { phaseId: "01", targetPlanState: "approved" }));
	const init = committed(await h.run("init"));
	const initialDoc = h.readRun(init);
	assert.equal(initialDoc.status, "running");
	assert.deepEqual(initialDoc.criteria, []);
	assert.equal(initialDoc.revision, 0);
	let before = h.snapshot();
	rejected(await h.run("complete", { phaseId: "01", summary: "no worker yet" }));
	assert.deepEqual(h.snapshot(), before);
	h.setBehavior("completed");
	const dispatched = committed(await h.run("dispatch", { ...workerJob() }));
	assert.equal(dispatched.status, "completed");
	const stateBeforeComplete = readFileSync(h.state);
	before = h.snapshot();
	const completed = committed(
		await h.run("complete", {
			phaseId: "01",
			summary: "legacy report object",
			report: { note: "object report", verdict: "awaiting human decision" },
		}),
	);
	assert.equal(completed.status, "awaiting_acceptance");
	assert.equal(completed.acceptanceWritten, false);
	const doc = h.readRun(init);
	assert.equal(doc.status, "awaiting_acceptance");
	assert.deepEqual(doc.criteria, []);
	assert.equal(doc.delivery, undefined);
	assert.deepEqual(readFileSync(h.state), stateBeforeComplete);
	const report = readFileSync(join(h.project, `phases/01-energy/runs/${String(init.runId)}/RUN-REPORT.md`), "utf8");
	assert.match(report, /"note": "object report"/);
	assert.match(report, /awaiting_acceptance/);
	assert.equal(
		changedPaths(before, h.snapshot()).some((path) => /REVIEW\.json$|CLOSE\.json$/.test(path)),
		false,
	);
});

test("stage3 run-plan f4: criteria mode rejects a pass condition without evidence as partial gap, and explicit invalid reviewer ids become gaps", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1_C2);
	const init = committed(
		await h.run("init", {
			phaseId: "01",
			budget: { maxSubagents: 1, maxRounds: 1, maxDispatches: 2, roles: ["worker", "reviewer"] },
		}),
	);
	const worker = committed(await h.run("dispatch", { ...workerJob({ criterionIds: ["C1"] }) }));
	h.setReviewVerdict("fail");
	const reviewer = committed(
		await h.run("dispatch", reviewerJob({ reviewOf: String(worker.dispatchId), criterionIds: ["C1"] })),
	);
	const partial = committed(
		await h.run("complete", {
			phaseId: "01",
			conditions: [
				{ id: "C1", status: "pass", outcome: "positive", reviewerDispatchId: reviewer.dispatchId },
				{ id: "C2", status: "pass", outcome: "positive", evidence: ["work/c2.txt"] },
			],
		}),
	);
	assert.equal(partial.status, "awaiting_acceptance");
	assert.equal((partial.delivery as Payload).status, "partial");
	const gaps = (partial.delivery as Payload).gaps as string[];
	assert.ok(gaps.some((gap) => gap.includes("C1") && gap.includes("missing evidence")));
	assert.ok(gaps.some((gap) => gap.includes("C1") && gap.includes("missing independent review")));
	assert.ok(gaps.some((gap) => gap.includes("C2") && gap.includes("missing independent review")));
	const report = readFileSync(join(h.project, `phases/01-energy/runs/${String(init.runId)}/RUN-REPORT.md`), "utf8");
	assert.match(report, /missing evidence: C1/);
	assert.match(report, /missing independent review: C2/);
});

test("stage3 run-plan d3: an unknown reservation preserves previously completed dispatch records", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1_C2);
	const init = committed(
		await h.run("init", {
			phaseId: "01",
			budget: { maxSubagents: 1, maxRounds: 1, maxDispatches: 4, roles: ["worker", "reviewer"] },
		}),
	);
	h.setBehavior("completed");
	const first = committed(await h.run("dispatch", { ...workerJob({ criterionIds: ["C1"] }) }));
	h.setBehavior("throw");
	const second = committed(await h.run("dispatch", { ...workerJob({ criterionIds: ["C2"] }) }));
	assert.equal(second.status, "unknown");
	assert.equal(h.dispatchCalls.length, 2);
	const observation = h.dispatchCalls[1].disk.find((doc) =>
		(doc.dispatches as Payload[]).some((d) => d.dispatchId === second.dispatchId),
	);
	assert.ok(observation);
	const reservedDispatches = observation.dispatches as Payload[];
	assert.equal(reservedDispatches.length, 2);
	assert.equal(reservedDispatches.find((d) => d.dispatchId === first.dispatchId)?.status, "completed");
	assert.equal(reservedDispatches.find((d) => d.dispatchId === second.dispatchId)?.status, "unknown");
	const persisted = h.readRun(init);
	assert.equal(persisted.status, "unknown");
	assert.equal(persisted.dispatches.length, 2);
	assert.equal(persisted.dispatches.find((d) => d.dispatchId === first.dispatchId)?.status, "completed");
	assert.equal(persisted.dispatches.find((d) => d.dispatchId === second.dispatchId)?.status, "unknown");
});

test("stage3 run-plan g1: a PLAN edit outside criteria with no explicit scope fails closed by marking every dispatch stale and scopeBounded=false", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1_C2);
	const init = committed(
		await h.run("init", {
			phaseId: "01",
			budget: { maxSubagents: 1, maxRounds: 1, maxDispatches: 4, roles: ["worker", "reviewer"] },
		}),
	);
	const w1 = committed(await h.run("dispatch", { ...workerJob({ criterionIds: ["C1"] }) }));
	const r1 = committed(
		await h.run("dispatch", reviewerJob({ reviewOf: String(w1.dispatchId), criterionIds: ["C1"] })),
	);
	const w2 = committed(await h.run("dispatch", { ...workerJob({ criterionIds: ["C2"] }) }));
	const r2 = committed(
		await h.run("dispatch", reviewerJob({ reviewOf: String(w2.dispatchId), criterionIds: ["C2"] })),
	);
	await h.reapprovePlan("01", `${PLAN_C1_C2}\n## Method\nAdditional methodological note outside the criteria list.\n`);
	const revised = committed(await h.run("revise", { phaseId: "01", reason: "plan note updated" }));
	assert.equal(revised.scopeBounded, false);
	assert.deepEqual(
		[...(revised.staleDispatchIds as string[])].sort(),
		[String(w1.dispatchId), String(r1.dispatchId), String(w2.dispatchId), String(r2.dispatchId)].sort(),
	);
	const doc = h.readRun(init);
	for (const dispatch of doc.dispatches as Payload[]) {
		assert.equal(dispatch.stale, true);
		assert.ok((dispatch.staleReasons as string[]).includes("plan_changed_unscoped"));
	}
});

test("stage3 run-plan g2: a PLAN edit outside criteria with explicit affectedCriteria/affectedDispatchIds scopes stale records", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1_C2);
	const init = committed(
		await h.run("init", {
			phaseId: "01",
			budget: { maxSubagents: 1, maxRounds: 1, maxDispatches: 4, roles: ["worker", "reviewer"] },
		}),
	);
	const w1 = committed(await h.run("dispatch", { ...workerJob({ criterionIds: ["C1"] }) }));
	const r1 = committed(
		await h.run("dispatch", reviewerJob({ reviewOf: String(w1.dispatchId), criterionIds: ["C1"] })),
	);
	const w2 = committed(await h.run("dispatch", { ...workerJob({ criterionIds: ["C2"] }) }));
	const r2 = committed(
		await h.run("dispatch", reviewerJob({ reviewOf: String(w2.dispatchId), criterionIds: ["C2"] })),
	);
	await h.reapprovePlan("01", `${PLAN_C1_C2}\n## Method\nAnother note outside the criteria list.\n`);
	const revised = committed(
		await h.run("revise", {
			phaseId: "01",
			reason: "only C1 affected by prose change",
			affectedCriteria: ["C1"],
		}),
	);
	assert.equal(revised.scopeBounded, true);
	assert.deepEqual(revised.affectedCriteria, ["C1"]);
	assert.deepEqual(
		[...(revised.staleDispatchIds as string[])].sort(),
		[String(w1.dispatchId), String(r1.dispatchId)].sort(),
	);
	const doc = h.readRun(init);
	const byId = new Map((doc.dispatches as Payload[]).map((d) => [String(d.dispatchId), d]));
	assert.equal(byId.get(String(w1.dispatchId))?.stale, true);
	assert.equal(byId.get(String(r1.dispatchId))?.stale, true);
	assert.notEqual(byId.get(String(w2.dispatchId))?.stale, true);
	assert.notEqual(byId.get(String(r2.dispatchId))?.stale, true);
});

test("stage3 run-plan h0: localPort fails closed for reviewer/evidence before host dispatch", async () => {
	let hostCalls = 0;
	const host: WorkflowLocalDispatchPort = {
		async dispatch() {
			hostCalls += 1;
			return { dispatchId: "local", status: "completed" };
		},
		async lookup() {
			return undefined;
		},
		async cancel() {
			return undefined;
		},
	};
	const port = localPort(host);
	const request = {
		dispatchId: "rev-1",
		timeoutMs: 1_000,
		runId: "run-001",
		phaseId: "01",
		brief: "review C1",
		budgetId: "budget-1",
	};
	const reviewer = await port.dispatch({ ...request, role: "reviewer", taskMode: "evidence" });
	assert.equal(reviewer.ok, false);
	assert.equal(reviewer.outcome, "not_committed");
	if (!reviewer.ok) {
		assert.equal(reviewer.error.code, "DISABLED");
		assert.equal(reviewer.error.details?.reason, "LOCAL_PORT_ROLE_UNSUPPORTED");
	}
	assert.equal(hostCalls, 0);
	const workerEvidence = await port.dispatch({ ...request, role: "worker", taskMode: "evidence" });
	assert.equal(workerEvidence.ok, false);
	assert.equal(hostCalls, 0);
	const worker = await port.dispatch({ ...request, role: "worker", taskMode: "artifact" });
	assert.equal(worker.ok, true);
	assert.equal(hostCalls, 1);
	if (worker.ok) assert.equal(worker.data.role, "worker");
});

test("stage3 run-plan h1: reviewer verdict comes only from host receipt; missing verdict, empty or forged reviewer evidence become gaps", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1);
	committed(
		await h.run("init", {
			phaseId: "01",
			budgetId: "review-verdict",
			budget: {
				maxSubagents: 1,
				maxRounds: 1,
				maxDurationMs: 300_000,
				maxDispatches: 5,
				roles: ["worker", "reviewer"],
			},
		}),
	);
	const worker = committed(await h.run("dispatch", { ...workerJob({ criterionIds: ["C1"] }) }));
	const before = h.snapshot();
	const callsBefore = h.dispatchCalls.length;
	rejected(
		await h.run("dispatch", {
			...reviewerJob({ reviewOf: String(worker.dispatchId), criterionIds: ["C1"] }),
			verdict: "pass",
		}),
	);
	assert.deepEqual(h.snapshot(), before);
	assert.equal(h.dispatchCalls.length, callsBefore);
	// Missing reviewVerdict in the receipt is not a passing basis.
	h.setReviewVerdict(null);
	const noVerdict = committed(
		await h.run("dispatch", reviewerJob({ reviewOf: String(worker.dispatchId), criterionIds: ["C1"] })),
	);
	assert.equal(noVerdict.status, "completed");
	assert.equal(noVerdict.role, "reviewer");
	assert.equal(noVerdict.verdict, undefined);
	const noVerdictComplete = committed(
		await h.run("complete", {
			phaseId: "01",
			conditions: [
				{
					id: "C1",
					status: "pass",
					outcome: "positive",
					evidence: ["work/c1.txt"],
					reviewerDispatchId: noVerdict.dispatchId,
				},
			],
		}),
	);
	assert.equal((noVerdictComplete.delivery as Payload).status, "partial");
	const noVerdictGaps = (noVerdictComplete.delivery as Payload).gaps as string[];
	assert.ok(
		noVerdictGaps.some(
			(gap) => gap.includes("C1") && gap.includes("missing independent review") && gap.includes("verdict is (none)"),
		),
	);

	await h.createApprovedPlan("02", "work", "Work", PLAN_C1);
	committed(
		await h.run("init", {
			phaseId: "02",
			budgetId: "review-evidence",
			budget: {
				maxSubagents: 1,
				maxRounds: 1,
				maxDurationMs: 300_000,
				maxDispatches: 5,
				roles: ["worker", "reviewer"],
			},
		}),
	);
	const worker2 = committed(await h.run("dispatch", { phaseId: "02", ...workerJob({ criterionIds: ["C1"] }) }));
	h.setReviewVerdict("pass");
	h.setReviewerEvidence([]);
	h.setReviewerFilesWritten([]);
	const emptyReview = committed(
		await h.run("dispatch", {
			phaseId: "02",
			...reviewerJob({ reviewOf: String(worker2.dispatchId), criterionIds: ["C1"] }),
		}),
	);
	assert.equal(emptyReview.verdict, "pass");
	const emptyComplete = committed(
		await h.run("complete", {
			phaseId: "02",
			conditions: [
				{
					id: "C1",
					status: "pass",
					outcome: "positive",
					evidence: ["work/c1.txt"],
					reviewerDispatchId: emptyReview.dispatchId,
				},
			],
		}),
	);
	assert.equal((emptyComplete.delivery as Payload).status, "partial");
	assert.ok(
		((emptyComplete.delivery as Payload).gaps as string[]).some(
			(gap) => gap.includes("C1") && gap.includes("no filesWritten/evidence"),
		),
	);

	await h.createApprovedPlan("03", "extra", "Extra", PLAN_C1);
	committed(
		await h.run("init", {
			phaseId: "03",
			budgetId: "review-role",
			budget: {
				maxSubagents: 1,
				maxRounds: 1,
				maxDurationMs: 300_000,
				maxDispatches: 5,
				roles: ["worker", "reviewer"],
			},
		}),
	);
	const worker3 = committed(await h.run("dispatch", { phaseId: "03", ...workerJob({ criterionIds: ["C1"] }) }));
	h.setReviewerEvidence(["work/review-evidence.txt"]);
	h.setReceiptRoleOverride("worker");
	const mismatch = committed(
		await h.run("dispatch", {
			phaseId: "03",
			...reviewerJob({ reviewOf: String(worker3.dispatchId), criterionIds: ["C1"] }),
		}),
	);
	assert.equal(mismatch.status, "unknown");
	assert.equal(mismatch.verdict, undefined);
	assert.match(String(mismatch.error), /role mismatch/);
});

test("stage3 run-plan h2: waived needs a reviewer verdict waived plus real evidence; waived cannot self-skip and zero-dispatch criteria stay partial", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1);
	const init = committed(
		await h.run("init", {
			phaseId: "01",
			budgetId: "waived",
			budget: {
				maxSubagents: 1,
				maxRounds: 1,
				maxDurationMs: 300_000,
				maxDispatches: 4,
				roles: ["worker", "reviewer"],
			},
		}),
	);
	const worker = committed(await h.run("dispatch", { ...workerJob({ criterionIds: ["C1"] }) }));
	h.setReviewVerdict("waived");
	const reviewer = committed(
		await h.run("dispatch", reviewerJob({ reviewOf: String(worker.dispatchId), criterionIds: ["C1"] })),
	);
	assert.equal(reviewer.verdict, "waived");
	const completed = committed(
		await h.run("complete", {
			phaseId: "01",
			conditions: [
				{
					id: "C1",
					status: "waived",
					outcome: "positive",
					evidence: ["work/c1.txt"],
					reviewerDispatchId: reviewer.dispatchId,
					reason: "accepted limitation",
				},
			],
		}),
	);
	assert.equal(completed.status, "awaiting_acceptance");
	assert.equal((completed.delivery as Payload).status, "awaiting_acceptance");
	const condition = ((completed.delivery as Payload).conditions as Payload[])[0];
	assert.equal(condition.status, "waived");
	assert.deepEqual(condition.evidence, ["work/c1.txt"]);
	assert.equal(condition.waivedByReviewer, reviewer.dispatchId);
	const review = ((completed.delivery as Payload).reviews as Payload[])[0];
	assert.equal(review.verdict, "waived");
	assert.deepEqual(review.evidence, ["work/review-evidence.txt"]);
	const report = readFileSync(join(h.project, `phases/01-energy/runs/${String(init.runId)}/RUN-REPORT.md`), "utf8");
	assert.match(report, new RegExp(`waivedByReviewer=${String(reviewer.dispatchId)}`));

	// Zero-dispatch criteria run cannot be accepted: no reviewer -> partial delivery with gaps.
	await h.createApprovedPlan("02", "work", "Work", PLAN_C1);
	committed(
		await h.run("init", {
			phaseId: "02",
			budgetId: "waived-zero",
			budget: {
				maxSubagents: 1,
				maxRounds: 1,
				maxDurationMs: 300_000,
				maxDispatches: 4,
				roles: ["worker", "reviewer"],
			},
		}),
	);
	const zeroDispatch = committed(
		await h.run("complete", {
			phaseId: "02",
			conditions: [{ id: "C1", status: "waived", evidence: ["work/c1.txt"] }],
		}),
	);
	assert.equal((zeroDispatch.delivery as Payload).status, "partial");
	assert.ok(
		((zeroDispatch.delivery as Payload).gaps as string[]).some((gap) => gap.includes("missing independent review")),
	);
	// A failing reviewer verdict does not satisfy a waived condition.
	await h.createApprovedPlan("03", "extra", "Extra", PLAN_C1);
	committed(
		await h.run("init", {
			phaseId: "03",
			budgetId: "waived-mismatch",
			budget: {
				maxSubagents: 1,
				maxRounds: 1,
				maxDurationMs: 300_000,
				maxDispatches: 4,
				roles: ["worker", "reviewer"],
			},
		}),
	);
	const worker3 = committed(await h.run("dispatch", { phaseId: "03", ...workerJob({ criterionIds: ["C1"] }) }));
	h.setReviewVerdict("fail");
	const reviewer3 = committed(
		await h.run("dispatch", {
			phaseId: "03",
			...reviewerJob({ reviewOf: String(worker3.dispatchId), criterionIds: ["C1"] }),
		}),
	);
	const mismatch = committed(
		await h.run("complete", {
			phaseId: "03",
			conditions: [
				{
					id: "C1",
					status: "waived",
					evidence: ["work/c1.txt"],
					reviewerDispatchId: reviewer3.dispatchId,
				},
			],
		}),
	);
	assert.equal((mismatch.delivery as Payload).status, "partial");
	assert.ok(
		((mismatch.delivery as Payload).gaps as string[]).some(
			(gap) => gap.includes("C1") && gap.includes("expected pass|waived"),
		),
	);
	// Inconclusive outcome cannot be accepted as pass even with a passing review.
	await h.createApprovedPlan("04", "four", "Four", PLAN_C1);
	committed(
		await h.run("init", {
			phaseId: "04",
			budgetId: "inconclusive",
			budget: {
				maxSubagents: 1,
				maxRounds: 1,
				maxDurationMs: 300_000,
				maxDispatches: 4,
				roles: ["worker", "reviewer"],
			},
		}),
	);
	const worker4 = committed(await h.run("dispatch", { phaseId: "04", ...workerJob({ criterionIds: ["C1"] }) }));
	h.setReviewVerdict("pass");
	const reviewer4 = committed(
		await h.run("dispatch", {
			phaseId: "04",
			...reviewerJob({ reviewOf: String(worker4.dispatchId), criterionIds: ["C1"] }),
		}),
	);
	const inconclusive = committed(
		await h.run("complete", {
			phaseId: "04",
			conditions: [
				{
					id: "C1",
					status: "pass",
					outcome: "inconclusive",
					evidence: ["work/c1.txt"],
					reviewerDispatchId: reviewer4.dispatchId,
				},
			],
		}),
	);
	assert.equal((inconclusive.delivery as Payload).status, "partial");
	assert.ok(
		((inconclusive.delivery as Payload).gaps as string[]).some(
			(gap) => gap.includes("C1") && gap.includes("inconclusive outcome cannot be accepted as pass"),
		),
	);
});

test("stage3 run-plan h3: criteria evidence must be real project files (sha256 optional); path attacks reject zero-write and missing/deleted/forged evidence becomes gaps", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1);
	committed(
		await h.run("init", {
			phaseId: "01",
			budgetId: "evidence-real",
			budget: {
				maxSubagents: 1,
				maxRounds: 1,
				maxDurationMs: 300_000,
				maxDispatches: 4,
				roles: ["worker", "reviewer"],
			},
		}),
	);
	const worker = committed(await h.run("dispatch", { ...workerJob({ criterionIds: ["C1"] }) }));
	const reviewer = committed(
		await h.run("dispatch", reviewerJob({ reviewOf: String(worker.dispatchId), criterionIds: ["C1"] })),
	);
	const hash = sha256HexText("synthetic c1.txt evidence\n");
	const good = committed(
		await h.run("complete", {
			phaseId: "01",
			conditions: [
				{
					id: "C1",
					status: "pass",
					outcome: "positive",
					evidence: [`work/c1.txt#sha256=${hash}`],
					reviewerDispatchId: reviewer.dispatchId,
				},
			],
		}),
	);
	assert.equal((good.delivery as Payload).status, "awaiting_acceptance");

	await h.createApprovedPlan("02", "work", "Work", PLAN_C1);
	committed(
		await h.run("init", {
			phaseId: "02",
			budgetId: "evidence-neg",
			budget: {
				maxSubagents: 1,
				maxRounds: 1,
				maxDurationMs: 300_000,
				maxDispatches: 4,
				roles: ["worker", "reviewer"],
			},
		}),
	);
	const worker2 = committed(await h.run("dispatch", { phaseId: "02", ...workerJob({ criterionIds: ["C1"] }) }));
	const reviewer2 = committed(
		await h.run("dispatch", {
			phaseId: "02",
			...reviewerJob({ reviewOf: String(worker2.dispatchId), criterionIds: ["C1"] }),
		}),
	);
	const conditionWith = (evidence: string[]) => [
		{
			id: "C1",
			status: "pass",
			outcome: "positive",
			evidence,
			reviewerDispatchId: reviewer2.dispatchId,
		},
	];
	let before = h.snapshot();
	for (const bad of [
		"/etc/passwd",
		"../state/state.json",
		"work/../state/state.json",
		"https://example.invalid/x",
		"work/c1.txt#sha256=xyz",
		"",
	]) {
		const response = rejected(await h.run("complete", { phaseId: "02", conditions: conditionWith([bad]) }));
		assert.equal(errorCode(response), "INVALID_INPUT");
		assert.deepEqual(h.snapshot(), before);
	}
	symlinkSync(join(h.project, "work", "c1.txt"), join(h.project, "work", "link-c1.txt"));
	before = h.snapshot();
	const symlinkRejected = rejected(
		await h.run("complete", { phaseId: "02", conditions: conditionWith(["work/link-c1.txt"]) }),
	);
	assert.equal(errorCode(symlinkRejected), "INVALID_INPUT");
	assert.deepEqual(h.snapshot(), before);
	// Wrong declared sha256 and directory path are verification gaps, not bypasses.
	const wrongHash = committed(
		await h.run("complete", {
			phaseId: "02",
			conditions: conditionWith([`work/c1.txt#sha256=${"0".repeat(64)}`]),
		}),
	);
	assert.equal((wrongHash.delivery as Payload).status, "partial");
	assert.ok(
		((wrongHash.delivery as Payload).gaps as string[]).some(
			(gap) => gap.includes("evidence unverified: C1") && gap.includes("sha256 mismatch"),
		),
	);

	// Deleted evidence file after dispatch is a gap.
	await h.createApprovedPlan("03", "three", "Three", PLAN_C1);
	committed(
		await h.run("init", {
			phaseId: "03",
			budgetId: "evidence-deleted",
			budget: {
				maxSubagents: 1,
				maxRounds: 1,
				maxDurationMs: 300_000,
				maxDispatches: 4,
				roles: ["worker", "reviewer"],
			},
		}),
	);
	const tempEvidence = join(h.project, "work", "deleted-later.txt");
	writeFileSync(tempEvidence, "temporary evidence\n");
	const worker3 = committed(await h.run("dispatch", { phaseId: "03", ...workerJob({ criterionIds: ["C1"] }) }));
	const reviewer3 = committed(
		await h.run("dispatch", {
			phaseId: "03",
			...reviewerJob({ reviewOf: String(worker3.dispatchId), criterionIds: ["C1"] }),
		}),
	);
	rmSync(tempEvidence);
	const deleted = committed(
		await h.run("complete", {
			phaseId: "03",
			conditions: [
				{
					id: "C1",
					status: "pass",
					outcome: "positive",
					evidence: ["work/deleted-later.txt"],
					reviewerDispatchId: reviewer3.dispatchId,
				},
			],
		}),
	);
	assert.equal((deleted.delivery as Payload).status, "partial");
	assert.ok(
		((deleted.delivery as Payload).gaps as string[]).some(
			(gap) => gap.includes("C1") && gap.includes("evidence file not found"),
		),
	);

	// Forged reviewer evidence and forged worker record both invalidate the review.
	await h.createApprovedPlan("04", "four", "Four", PLAN_C1);
	committed(
		await h.run("init", {
			phaseId: "04",
			budgetId: "evidence-reviewer",
			budget: {
				maxSubagents: 1,
				maxRounds: 1,
				maxDurationMs: 300_000,
				maxDispatches: 4,
				roles: ["worker", "reviewer"],
			},
		}),
	);
	const worker4 = committed(await h.run("dispatch", { phaseId: "04", ...workerJob({ criterionIds: ["C1"] }) }));
	h.setReviewerEvidence(["work/missing-review.txt"]);
	const reviewer4 = committed(
		await h.run("dispatch", {
			phaseId: "04",
			...reviewerJob({ reviewOf: String(worker4.dispatchId), criterionIds: ["C1"] }),
		}),
	);
	const forgedReviewer = committed(
		await h.run("complete", {
			phaseId: "04",
			conditions: [
				{
					id: "C1",
					status: "pass",
					outcome: "positive",
					evidence: ["work/c1.txt"],
					reviewerDispatchId: reviewer4.dispatchId,
				},
			],
		}),
	);
	assert.equal((forgedReviewer.delivery as Payload).status, "partial");
	assert.ok(
		((forgedReviewer.delivery as Payload).gaps as string[]).some(
			(gap) => gap.includes("C1") && gap.includes("reviewer") && gap.includes("evidence invalid"),
		),
	);

	await h.createApprovedPlan("05", "five", "Five", PLAN_C1);
	committed(
		await h.run("init", {
			phaseId: "05",
			budgetId: "evidence-worker",
			budget: {
				maxSubagents: 1,
				maxRounds: 1,
				maxDurationMs: 300_000,
				maxDispatches: 4,
				roles: ["worker", "reviewer"],
			},
		}),
	);
	h.setReviewerEvidence(["work/review-evidence.txt"]);
	h.setWorkerReceipt({ filesWritten: ["work/missing-worker.txt"] });
	const worker5 = committed(await h.run("dispatch", { phaseId: "05", ...workerJob({ criterionIds: ["C1"] }) }));
	const reviewer5 = committed(
		await h.run("dispatch", {
			phaseId: "05",
			...reviewerJob({ reviewOf: String(worker5.dispatchId), criterionIds: ["C1"] }),
		}),
	);
	const forgedWorker = committed(
		await h.run("complete", {
			phaseId: "05",
			conditions: [
				{
					id: "C1",
					status: "pass",
					outcome: "positive",
					evidence: ["work/c1.txt"],
					reviewerDispatchId: reviewer5.dispatchId,
				},
			],
		}),
	);
	assert.equal((forgedWorker.delivery as Payload).status, "partial");
	assert.ok(
		((forgedWorker.delivery as Payload).gaps as string[]).some(
			(gap) => gap.includes("C1") && gap.includes("worker") && gap.includes("evidence invalid"),
		),
	);
});

test("stage3 run-plan h4: legacy PLAN rejects invented conditions and accepts settled work from multiple workers", async (t) => {
	const h = await fixture(t);
	committed(await h.apply("plan", { phaseId: "01", planId: "01-01", content: "# Plan\n", targetPlanState: "draft" }));
	committed(await h.apply("plan", { phaseId: "01", targetPlanState: "approved" }));
	const init = committed(
		await h.run("init", {
			phaseId: "01",
			budgetId: "legacy-conditions",
			budget: { maxSubagents: 1, maxRounds: 1, maxDurationMs: 300_000, maxDispatches: 2, roles: ["worker"] },
		}),
	);
	assert.deepEqual(h.readRun(init).criteria, []);
	let before = h.snapshot();
	const emptyConditions = rejected(await h.run("complete", { phaseId: "01", conditions: [] }));
	assert.equal(errorCode(emptyConditions), "INVALID_INPUT");
	const conditionsList = rejected(
		await h.run("complete", {
			phaseId: "01",
			conditions: [{ id: "C1", status: "pass", evidence: ["work/c1.txt"] }],
		}),
	);
	assert.equal(errorCode(conditionsList), "INVALID_INPUT");
	assert.deepEqual(h.snapshot(), before);
	rejected(await h.run("complete", { phaseId: "01", summary: "no worker yet" }));
	h.setBehavior("completed");
	committed(await h.run("dispatch", { ...workerJob() }));
	committed(await h.run("dispatch", { ...workerJob() }));
	before = h.snapshot();
	rejected(await h.run("complete", { phaseId: "01", conditions: [] }));
	assert.deepEqual(h.snapshot(), before);
	const done = committed(
		await h.run("complete", { phaseId: "01", summary: "two workers", evidence: ["work/c1.txt"] }),
	);
	assert.equal(done.status, "awaiting_acceptance");
});

test("stage3 run-plan h5: awaiting_acceptance can be revised after re-approved PLAN preserving old delivery/report; new init succeeds after cancelled/awaiting runs", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1_C2);
	const init = committed(
		await h.run("init", {
			phaseId: "01",
			budgetId: "revise-awaited",
			budget: {
				maxSubagents: 1,
				maxRounds: 1,
				maxDurationMs: 300_000,
				maxDispatches: 6,
				roles: ["worker", "reviewer"],
			},
		}),
	);
	const w1 = committed(await h.run("dispatch", { ...workerJob({ criterionIds: ["C1"] }) }));
	const r1 = committed(
		await h.run("dispatch", reviewerJob({ reviewOf: String(w1.dispatchId), criterionIds: ["C1"] })),
	);
	const w2 = committed(await h.run("dispatch", { ...workerJob({ criterionIds: ["C2"] }) }));
	const r2 = committed(
		await h.run("dispatch", reviewerJob({ reviewOf: String(w2.dispatchId), criterionIds: ["C2"] })),
	);
	const completed = committed(
		await h.run("complete", {
			phaseId: "01",
			conditions: [
				{
					id: "C1",
					status: "pass",
					outcome: "positive",
					evidence: ["work/c1.txt"],
					reviewerDispatchId: r1.dispatchId,
				},
				{
					id: "C2",
					status: "pass",
					outcome: "positive",
					evidence: ["work/c2.txt"],
					reviewerDispatchId: r2.dispatchId,
				},
			],
		}),
	);
	assert.equal(completed.status, "awaiting_acceptance");
	const oldReportPath = join(h.project, `phases/01-energy/runs/${String(init.runId)}/RUN-REPORT.md`);
	const oldReport = readFileSync(oldReportPath, "utf8");
	await h.reapprovePlan(
		"01",
		PLAN_C1_C2.replace("- C2: produce a reproducible negative control", "- C2: produce a revised negative control"),
	);
	const revised = committed(await h.run("revise", { phaseId: "01", reason: "revise after delivery" }));
	assert.equal(revised.previousStatus, "awaiting_acceptance");
	assert.equal(revised.revision, 1);
	assert.equal(revised.previousReportPath, `phases/01-energy/runs/${String(init.runId)}/RUN-REPORT.md`);
	const doc = h.readRun(init);
	assert.equal(doc.status, "running");
	assert.equal(doc.revision, 1);
	assert.equal(doc.delivery, undefined);
	assert.equal((doc.deliveryHistory as Payload[]).length, 1);
	assert.equal(((doc.deliveryHistory as Payload[])[0].conditions as Payload[]).length, 2);
	assert.equal((doc.deliveryHistory as Payload[])[0].reportContent, oldReport);
	assert.equal(
		(doc.deliveryHistory as Payload[])[0].reportPath,
		`phases/01-energy/runs/${String(init.runId)}/RUN-REPORT.md`,
	);
	assert.equal(doc.dispatches.length, 4);
	assert.equal(readFileSync(oldReportPath, "utf8"), oldReport);
	const byId = new Map((doc.dispatches as Payload[]).map((d) => [String(d.dispatchId), d]));
	assert.notEqual(byId.get(String(w1.dispatchId))?.stale, true);
	assert.notEqual(byId.get(String(r1.dispatchId))?.stale, true);
	assert.equal(byId.get(String(w2.dispatchId))?.stale, true);
	assert.equal(byId.get(String(r2.dispatchId))?.stale, true);
	committed(await h.run("cancel", { phaseId: "01", reason: "cleanup after revise" }));

	// Cancelled old run also does not block a new init after re-approval.
	await h.createApprovedPlan("02", "work", "Work", PLAN_C1);
	committed(
		await h.run("init", {
			phaseId: "02",
			budgetId: "cancel-old",
			budget: { maxSubagents: 1, maxRounds: 1, maxDurationMs: 300_000, maxDispatches: 2, roles: ["worker"] },
		}),
	);
	committed(await h.run("cancel", { phaseId: "02", reason: "superseded" }));
	await h.reapprovePlan("02", PLAN_C1.replace("distinguish the null hypothesis", "distinguish the revised null"));
	committed(
		await h.run("init", {
			phaseId: "02",
			budgetId: "cancel-new",
			budget: { maxSubagents: 1, maxRounds: 1, maxDurationMs: 300_000, maxDispatches: 2, roles: ["worker"] },
		}),
	);
	committed(await h.run("cancel", { phaseId: "02", reason: "cleanup new init" }));

	// Awaiting_acceptance old run also does not block a new init after re-approval.
	await h.createApprovedPlan("03", "three", "Three", PLAN_C1);
	committed(
		await h.run("init", {
			phaseId: "03",
			budgetId: "await-old",
			budget: {
				maxSubagents: 1,
				maxRounds: 1,
				maxDurationMs: 300_000,
				maxDispatches: 4,
				roles: ["worker", "reviewer"],
			},
		}),
	);
	const w3 = committed(await h.run("dispatch", { phaseId: "03", ...workerJob({ criterionIds: ["C1"] }) }));
	const r3 = committed(
		await h.run("dispatch", {
			phaseId: "03",
			...reviewerJob({ reviewOf: String(w3.dispatchId), criterionIds: ["C1"] }),
		}),
	);
	committed(
		await h.run("complete", {
			phaseId: "03",
			conditions: [
				{
					id: "C1",
					status: "pass",
					outcome: "positive",
					evidence: ["work/c1.txt"],
					reviewerDispatchId: r3.dispatchId,
				},
			],
		}),
	);
	await h.reapprovePlan("03", PLAN_C1.replace("distinguish the null hypothesis", "distinguish the new null"));
	const newInit = committed(
		await h.run("init", {
			phaseId: "03",
			budgetId: "await-new",
			budget: { maxSubagents: 1, maxRounds: 1, maxDurationMs: 300_000, maxDispatches: 2, roles: ["worker"] },
		}),
	);
	assert.match(String(newInit.runId), /^run-002$/);
});

test("stage3 run-plan h6: revise rejects unknown explicit scopes zero-write and unions derived changed criteria with explicit scope", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1_C2);
	const init1 = committed(
		await h.run("init", {
			phaseId: "01",
			budgetId: "scope-union",
			budget: {
				maxSubagents: 1,
				maxRounds: 1,
				maxDurationMs: 300_000,
				maxDispatches: 6,
				roles: ["worker", "reviewer"],
			},
		}),
	);
	const w1 = committed(await h.run("dispatch", { ...workerJob({ criterionIds: ["C1"] }) }));
	const r1 = committed(
		await h.run("dispatch", reviewerJob({ reviewOf: String(w1.dispatchId), criterionIds: ["C1"] })),
	);
	const w2 = committed(await h.run("dispatch", { ...workerJob({ criterionIds: ["C2"] }) }));
	const r2 = committed(
		await h.run("dispatch", reviewerJob({ reviewOf: String(w2.dispatchId), criterionIds: ["C2"] })),
	);
	await h.reapprovePlan(
		"01",
		PLAN_C1_C2.replace("- C2: produce a reproducible negative control", "- C2: produce a changed negative control"),
	);
	const before = h.snapshot();
	const fakeCriterion = rejected(
		await h.run("revise", { phaseId: "01", reason: "fake criterion", affectedCriteria: ["C999"] }),
	);
	assert.equal(errorCode(fakeCriterion), "INVALID_INPUT");
	const fakeDispatch = rejected(
		await h.run("revise", { phaseId: "01", reason: "fake dispatch", affectedDispatchIds: ["dispatch-fake"] }),
	);
	assert.equal(errorCode(fakeDispatch), "INVALID_INPUT");
	const emptyScope = rejected(await h.run("revise", { phaseId: "01", reason: "empty", affectedCriteria: [] }));
	assert.equal(errorCode(emptyScope), "INVALID_INPUT");
	assert.deepEqual(h.snapshot(), before);
	const revised = committed(
		await h.run("revise", { phaseId: "01", reason: "explicit C1 plus derived C2", affectedCriteria: ["C1"] }),
	);
	assert.equal(revised.scopeBounded, true);
	assert.deepEqual([...(revised.affectedCriteria as string[])].sort(), ["C1", "C2"]);
	assert.deepEqual(
		[...(revised.staleDispatchIds as string[])].sort(),
		[String(w1.dispatchId), String(r1.dispatchId), String(w2.dispatchId), String(r2.dispatchId)].sort(),
	);
	const doc = h.readRun(init1);
	const byId = new Map((doc.dispatches as Payload[]).map((d) => [String(d.dispatchId), d]));
	assert.equal(byId.get(String(w2.dispatchId))?.stale, true);
	assert.equal(byId.get(String(r2.dispatchId))?.stale, true);

	// Non-criteria change with valid explicit affectedDispatchIds touches only that record.
	const h2 = await fixture(t);
	await h2.createApprovedPlan("01", "energy", "Energy", PLAN_C1);
	const init2 = committed(
		await h2.run("init", {
			phaseId: "01",
			budgetId: "scope-dispatch",
			budget: {
				maxSubagents: 1,
				maxRounds: 1,
				maxDurationMs: 300_000,
				maxDispatches: 4,
				roles: ["worker", "reviewer"],
			},
		}),
	);
	const wA = committed(await h2.run("dispatch", { ...workerJob({ criterionIds: ["C1"] }) }));
	const rA = committed(
		await h2.run("dispatch", reviewerJob({ reviewOf: String(wA.dispatchId), criterionIds: ["C1"] })),
	);
	const wB = committed(await h2.run("dispatch", { ...workerJob({ criterionIds: ["C1"] }) }));
	const rB = committed(
		await h2.run("dispatch", reviewerJob({ reviewOf: String(wB.dispatchId), criterionIds: ["C1"] })),
	);
	await h2.reapprovePlan("01", `${PLAN_C1}\n## Method\nprose-only revision\n`);
	const scoped = committed(
		await h2.run("revise", {
			phaseId: "01",
			reason: "only one dispatch record",
			affectedDispatchIds: [String(wB.dispatchId)],
		}),
	);
	assert.equal(scoped.scopeBounded, true);
	assert.deepEqual(scoped.staleDispatchIds, [String(wB.dispatchId)]);
	const doc2 = h2.readRun(init2);
	const byId2 = new Map((doc2.dispatches as Payload[]).map((d) => [String(d.dispatchId), d]));
	assert.equal(byId2.get(String(wB.dispatchId))?.stale, true);
	assert.notEqual(byId2.get(String(wA.dispatchId))?.stale, true);
	assert.notEqual(byId2.get(String(rA.dispatchId))?.stale, true);
	assert.notEqual(byId2.get(String(rB.dispatchId))?.stale, true);
});

test("stage3 run-plan h7: corrupt RUN.json fails closed for gate/init sharing budget checks", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1);
	await h.createApprovedPlan("02", "work", "Work", PLAN_C1);
	const active = committed(
		await h.run("init", {
			phaseId: "02",
			budgetId: "corrupt-other",
			budget: { maxSubagents: 1, maxRounds: 1, maxDurationMs: 300_000, maxDispatches: 2, roles: ["worker"] },
		}),
	);
	writeFileSync(join(h.project, String(active.runPath)), "{not valid json\n");
	const before = h.snapshot();
	const gate = rejected(await h.run("gate", { phaseId: "02" }));
	assert.match(errorMessage(gate), /run_record_corrupt|not valid JSON/);
	assert.deepEqual(h.snapshot(), before);
	const init = rejected(
		await h.run("init", {
			phaseId: "01",
			budgetId: "new-budget-after-corrupt",
			budget: { maxSubagents: 1, maxRounds: 1, maxDurationMs: 300_000, maxDispatches: 2, roles: ["worker"] },
		}),
	);
	assert.equal(errorCode(init), "STATE_CORRUPT");
	assert.match(errorMessage(init), /not valid JSON/);
	assert.deepEqual(h.snapshot(), before);
});

test("stage3 run-plan h8: three non-advancing progress attempts (alternating keys) stall dispatch/complete; inspect exposes progress and verified new evidence recovers", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1);
	const init = committed(
		await h.run("init", {
			phaseId: "01",
			budgetId: "progress-stall",
			budget: {
				maxSubagents: 1,
				maxRounds: 1,
				maxDurationMs: 300_000,
				maxDispatches: 4,
				roles: ["worker", "reviewer"],
			},
		}),
	);
	const worker = committed(await h.run("dispatch", { ...workerJob({ criterionIds: ["C1"] }) }));
	const first = committed(
		await h.run("update", { phaseId: "01", checkpoint: "attempt A", progressKey: "cause-A", advanced: false }),
	);
	assert.equal(first.status, "running");
	assert.equal((first.progress as Payload).attempts, 1);
	assert.equal((first.progress as Payload).stalled, false);
	const second = committed(
		await h.run("update", { phaseId: "01", checkpoint: "attempt B", progressKey: "cause-B", advanced: false }),
	);
	assert.equal((second.progress as Payload).attempts, 2);
	const inspectedBefore = committedRead(await h.readTool({ target: "run-plan", phaseId: "01" }));
	assert.equal(((inspectedBefore.runs as Payload[])[0].progress as Payload).attempts, 2);
	const third = committed(
		await h.run("update", { phaseId: "01", checkpoint: "attempt A again", progressKey: "cause-A", advanced: false }),
	);
	assert.equal(third.status, "paused");
	assert.equal((third.progress as Payload).attempts, 3);
	assert.equal((third.progress as Payload).stalled, true);
	const doc = h.readRun(init);
	assert.equal(doc.status, "paused");
	assert.equal(doc.pauseReason, "no_progress");
	assert.equal((doc.progress as Payload).stalled, true);
	assert.equal((doc.progress as Payload).reason, "no_progress");
	const inspected = committedRead(await h.readTool({ target: "run-plan", phaseId: "01" }));
	const inspectedRun = (inspected.runs as Payload[])[0];
	assert.equal(inspectedRun.stalled, true);
	assert.equal(inspectedRun.reason, "no_progress");
	assert.equal((inspectedRun.progress as Payload).attempts, 3);
	const before = h.snapshot();
	const blockedDispatch = rejected(await h.run("dispatch", { ...workerJob({ criterionIds: ["C1"] }) }));
	assert.match(errorMessage(blockedDispatch), /no_progress|stalled/i);
	const blockedComplete = rejected(
		await h.run("complete", {
			phaseId: "01",
			conditions: [
				{
					id: "C1",
					status: "pass",
					outcome: "positive",
					evidence: ["work/c1.txt"],
					reviewerDispatchId: worker.dispatchId,
				},
			],
		}),
	);
	assert.match(errorMessage(blockedComplete), /no_progress|stalled/i);
	assert.deepEqual(h.snapshot(), before);
	writeFileSync(join(h.project, "work", "progress-new.txt"), "verified progress evidence\n");
	const recovered = committed(
		await h.run("update", {
			phaseId: "01",
			checkpoint: "verified new progress",
			progressKey: "cause-A",
			advanced: true,
			evidence: ["work/progress-new.txt"],
		}),
	);
	assert.equal(recovered.status, "running");
	assert.equal(recovered.advancedVerified, true);
	assert.equal((recovered.progress as Payload).attempts, 0);
	assert.equal((recovered.progress as Payload).stalled, false);
	assert.equal(((recovered.progress as Payload).lastDigests as string[]).length, 1);
	const afterRecovery = h.readRun(init);
	assert.equal(afterRecovery.status, "running");
	assert.equal(afterRecovery.pauseReason, undefined);
	const nextWorker = committed(await h.run("dispatch", { ...workerJob({ criterionIds: ["C1"] }) }));
	assert.equal(nextWorker.status, "completed");
});

test("stage3 run-plan h9: advanced-only, repeated progressKey and unchanged evidence digest never reset the streak; changed file digest does", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1);
	const init = committed(
		await h.run("init", {
			phaseId: "01",
			budgetId: "progress-digest",
			budget: { maxSubagents: 1, maxRounds: 1, maxDurationMs: 300_000, maxDispatches: 4, roles: ["worker"] },
		}),
	);
	const baseline = committed(
		await h.run("update", {
			phaseId: "01",
			checkpoint: "baseline",
			progressKey: "k",
			advanced: true,
			evidence: ["work/evidence.txt"],
		}),
	);
	assert.equal(baseline.advancedVerified, true);
	assert.equal((baseline.progress as Payload).attempts, 0);
	assert.equal(((baseline.progress as Payload).lastDigests as string[]).length, 1);
	const sameDigest = committed(
		await h.run("update", {
			phaseId: "01",
			checkpoint: "same digest",
			progressKey: "k",
			advanced: true,
			evidence: ["work/evidence.txt"],
		}),
	);
	assert.equal(sameDigest.advancedVerified, false);
	assert.equal((sameDigest.progress as Payload).attempts, 1);
	const advancedOnly = committed(
		await h.run("update", { phaseId: "01", checkpoint: "advanced only", advanced: true }),
	);
	assert.equal(advancedOnly.advancedVerified, false);
	assert.equal((advancedOnly.progress as Payload).attempts, 2);
	const repeated = committed(
		await h.run("update", {
			phaseId: "01",
			checkpoint: "different key same evidence",
			progressKey: "different-key",
			advanced: true,
			evidence: ["work/evidence.txt"],
		}),
	);
	assert.equal(repeated.advancedVerified, false);
	assert.equal(repeated.status, "paused");
	assert.equal((repeated.progress as Payload).attempts, 3);
	assert.equal((repeated.progress as Payload).stalled, true);
	writeFileSync(join(h.project, "work", "evidence.txt"), "changed synthetic evidence content\n");
	const recovered = committed(
		await h.run("update", {
			phaseId: "01",
			checkpoint: "new digest",
			progressKey: "different-key",
			advanced: true,
			evidence: ["work/evidence.txt"],
		}),
	);
	assert.equal(recovered.status, "running");
	assert.equal(recovered.advancedVerified, true);
	assert.equal((recovered.progress as Payload).attempts, 0);
	assert.equal((recovered.progress as Payload).stalled, false);
	assert.equal(h.readRun(init).status, "running");
	const wrongHash = committed(
		await h.run("update", {
			phaseId: "01",
			checkpoint: "wrong hash",
			progressKey: "x",
			advanced: true,
			evidence: [`work/evidence.txt#sha256=${"0".repeat(64)}`],
		}),
	);
	assert.equal(wrongHash.advancedVerified, false);
	assert.equal((wrongHash.progress as Payload).attempts, 1);
});

test("stage3 run-plan h10: cross-phase unknown dispatch sharing budgetId blocks new dispatch until reconciled", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1);
	await h.createApprovedPlan("02", "work", "Work", PLAN_C1);
	const budget = {
		maxSubagents: 1,
		maxRounds: 1,
		maxDurationMs: 300_000,
		maxDispatches: 4,
		roles: ["worker", "reviewer"],
	};
	committed(await h.run("init", { phaseId: "01", budgetId: "shared-unknown", budget, multiPlan: true }));
	committed(await h.run("init", { phaseId: "02", budgetId: "shared-unknown", budget, multiPlan: true }));
	h.setBehavior("throw");
	const unknown = committed(await h.run("dispatch", { phaseId: "02", ...workerJob({ criterionIds: ["C1"] }) }));
	assert.equal(unknown.status, "unknown");
	h.setBehavior("completed");
	const callsBefore = h.dispatchCalls.length;
	const before = h.snapshot();
	const blocked = rejected(await h.run("dispatch", { phaseId: "01", ...workerJob({ criterionIds: ["C1"] }) }));
	assert.match(errorMessage(blocked), /unknown dispatch outcome|shared budget/i);
	assert.equal(h.dispatchCalls.length, callsBefore);
	assert.deepEqual(h.snapshot(), before);
	h.overrides.set(String(unknown.dispatchId), {
		dispatchId: String(unknown.dispatchId),
		status: "completed",
	});
	committed(await h.run("reconcile", { phaseId: "02", dispatchId: unknown.dispatchId }));
	const allowed = committed(await h.run("dispatch", { phaseId: "01", ...workerJob({ criterionIds: ["C1"] }) }));
	assert.equal(allowed.status, "completed");
});

test("stage3 run-plan h11: duplicate late_result with same dispatchId and normalized payload is read-only and does not append", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1);
	const init = committed(
		await h.run("init", {
			phaseId: "01",
			budgetId: "late-dedupe",
			budget: { maxSubagents: 1, maxRounds: 1, maxDurationMs: 300_000, maxDispatches: 2, roles: ["worker"] },
		}),
	);
	const worker = committed(await h.run("dispatch", { ...workerJob({ criterionIds: ["C1"] }) }));
	const payload = {
		phaseId: "01",
		dispatchId: worker.dispatchId,
		summary: "late receipt",
		evidence: ["work/evidence.txt"],
	};
	const first = committed(await h.run("late_result", payload));
	assert.equal(first.changed, true);
	assert.equal(first.duplicate, false);
	assert.equal(first.lateResultCount, 1);
	const afterFirst = h.snapshot();
	const second = committedRead(await h.run("late_result", payload));
	assert.equal(second.changed, false);
	assert.equal(second.duplicate, true);
	assert.equal(second.recorded, false);
	assert.equal(second.lateResultCount, 1);
	assert.deepEqual(h.snapshot(), afterFirst);
	assert.equal((h.readRun(init).lateResults as Payload[]).length, 1);
	const third = committed(await h.run("late_result", { ...payload, summary: "different late receipt" }));
	assert.equal(third.changed, true);
	assert.equal(third.duplicate, false);
	assert.equal(third.lateResultCount, 2);
	assert.equal((h.readRun(init).lateResults as Payload[]).length, 2);
});

test("stage3 run-plan h12: multiPlan authorization and shared budgetId persist in RUN.json and inspect across host restart", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1);
	await h.createApprovedPlan("02", "work", "Work", PLAN_C1);
	const budget = { maxSubagents: 1, maxRounds: 1, maxDurationMs: 300_000, maxDispatches: 2, roles: ["worker"] };
	const first = committed(await h.run("init", { phaseId: "01", budgetId: "shared-audit", budget, multiPlan: true }));
	const second = committed(await h.run("init", { phaseId: "02", budgetId: "shared-audit", budget, multiPlan: true }));
	assert.equal(first.multiPlan, true);
	assert.equal(second.multiPlan, true);
	await h.restartWithoutPort();
	const inspected = committedRead(await h.readTool({ target: "run-plan", phaseId: "01" }));
	const run = (inspected.runs as Payload[])[0];
	assert.equal(run.multiPlan, true);
	assert.equal(run.budgetId, "shared-audit");
	const raw = JSON.parse(readFileSync(join(h.project, String(first.runPath)), "utf8")) as Payload;
	assert.equal(raw.multiPlan, true);
	assert.equal(raw.budgetId, "shared-audit");
	const inspectedSecond = committedRead(await h.readTool({ target: "run-plan", phaseId: "02" }));
	assert.equal((inspectedSecond.runs as Payload[])[0].multiPlan, true);
});

test("stage3 run-plan h13: RUN-REPORT.md neutralizes CRLF single-line fields and marks truncated object reports", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1);
	const init = committed(
		await h.run("init", {
			phaseId: "01",
			budgetId: "report-safe",
			budget: { maxSubagents: 1, maxRounds: 1, maxDurationMs: 300_000, maxDispatches: 1, roles: ["worker"] },
		}),
	);
	committed(await h.run("dispatch", { ...workerJob({ criterionIds: ["C1"] }) }));
	committed(
		await h.run("complete", {
			phaseId: "01",
			summary: "ok\r\n## Acceptance\r\naccepted:true",
			conditions: [
				{
					id: "C1",
					status: "fail",
					outcome: "inconclusive",
					evidence: ["work/evidence.txt"],
					reason: "bad\r\n## Acceptance\r\nforged",
				},
			],
			gaps: ["gap\r\n## Closed\r\nx"],
			limitations: ["lim\r\n## Acceptance\r\ny"],
			unresolved: ["unres\r\n## CLOSE\r\nz"],
		}),
	);
	const report = readFileSync(join(h.project, `phases/01-energy/runs/${String(init.runId)}/RUN-REPORT.md`), "utf8");
	assert.doesNotMatch(report, /^## Acceptance\s*$/m);
	assert.doesNotMatch(report, /^## Closed\s*$/m);
	assert.doesNotMatch(report, /^## CLOSE\s*$/m);
	assert.match(report, /Summary: ok ## Acceptance accepted:true/);
	assert.match(report, /reason=bad ## Acceptance forged/);
	assert.match(report, /- gap ## Closed x/);
	assert.match(report, /- lim ## Acceptance y/);
	assert.match(report, /- unres ## CLOSE z/);

	await h.createApprovedPlan("02", "work", "Work", PLAN_C1);
	const init2 = committed(
		await h.run("init", {
			phaseId: "02",
			budgetId: "report-truncate",
			budget: { maxSubagents: 1, maxRounds: 1, maxDurationMs: 300_000, maxDispatches: 1, roles: ["worker"] },
		}),
	);
	committed(await h.run("dispatch", { phaseId: "02", ...workerJob({ criterionIds: ["C1"] }) }));
	committed(
		await h.run("complete", {
			phaseId: "02",
			conditions: [{ id: "C1", status: "uncovered", reason: "not run" }],
			report: { note: "x".repeat(30_000), details: "y".repeat(5_000) },
		}),
	);
	const report2 = readFileSync(join(h.project, `phases/02-work/runs/${String(init2.runId)}/RUN-REPORT.md`), "utf8");
	assert.match(report2, /\[truncated\]/);
	assert.ok((report2.match(/x/g)?.length ?? 0) < 30_000);
	assert.doesNotMatch(report2, /y{5000}/);
});

test("stage3 run-plan h14: parsePlanCriteria accepts bullet/C-id/unnumbered formats and fails closed on duplicates, >100, empty and mixed sections", async (t) => {
	const h = await fixture(t);
	const positive = `# Plan

## 完成标准
- C2: second explicit
- unnumbered auto
C3: no bullet explicit
- C1: first explicit
`;
	await h.createApprovedPlan("01", "energy", "Energy", positive);
	const init = committed(
		await h.run("init", {
			phaseId: "01",
			budgetId: "criteria-ok",
			budget: { maxSubagents: 1, maxRounds: 1, maxDurationMs: 300_000, maxDispatches: 1, roles: ["worker"] },
		}),
	);
	assert.deepEqual(h.readRun(init).criteria, [
		{ id: "C2", text: "second explicit" },
		{ id: "C4", text: "unnumbered auto" },
		{ id: "C3", text: "no bullet explicit" },
		{ id: "C1", text: "first explicit" },
	]);
	committed(await h.run("cancel", { phaseId: "01", reason: "finished criteria format check" }));
	const negatives: {
		readonly phaseId: string;
		readonly slug: string;
		readonly title: string;
		readonly content: string;
	}[] = [
		{
			phaseId: "02",
			slug: "dup",
			title: "Dup",
			content: "# Plan\n完成标准：\n- C1: first\n- C1: duplicate\n",
		},
		{
			phaseId: "03",
			slug: "many",
			title: "Many",
			content: `# Plan\n完成标准：\n${Array.from({ length: 101 }, (_, index) => `- item ${index}`).join("\n")}\n`,
		},
		{
			phaseId: "04",
			slug: "empty",
			title: "Empty",
			content: "# Plan\n完成标准：\n",
		},
		{
			phaseId: "05",
			slug: "mixed",
			title: "Mixed",
			content: "# Plan\n完成标准：\n- C1: first\nplain prose mixed into criteria\n",
		},
	];
	for (const item of negatives) {
		await h.createApprovedPlan(item.phaseId, item.slug, item.title, item.content);
		const before = h.snapshot();
		const response = rejected(
			await h.run("init", {
				phaseId: item.phaseId,
				budgetId: `criteria-bad-${item.phaseId}`,
				budget: { maxSubagents: 1, maxRounds: 1, maxDurationMs: 300_000, maxDispatches: 1, roles: ["worker"] },
			}),
		);
		assert.equal(errorCode(response), "INVALID_INPUT", `${item.phaseId}: ${errorMessage(response)}`);
		assert.deepEqual(h.snapshot(), before);
	}
});

test("Plan can submit the first version for one explicit approval and dispatch a concise task within budget", async (t) => {
	const h = await fixture(t);
	const phaseId = "02";
	const plan = { phaseId, phase: { slug: "mesh", title: "Mesh" }, targetPlanState: "approved", content: PLAN_C1 };
	const before = h.snapshot();
	// The fixture already has a different 01-01 draft. Never approve over it.
	rejected(await h.apply("plan", { phaseId: "01", targetPlanState: "approved", content: PLAN_C1 }));
	assert.deepEqual(h.snapshot(), before);
	h.setDecision(false);
	const decisions = h.decisions();
	rejected(await h.apply("plan", plan));
	assert.equal(h.decisions(), decisions + 1);
	assert.deepEqual(h.snapshot(), before);
	h.setDecision(true);
	const result = committed(await h.apply("plan", plan));
	assert.equal(h.decisions(), decisions + 2);
	assert.partialDeepStrictEqual(result, { planState: "approved", planId: "02-01" });
	assert.ok(h.preview().includes("保存并批准计划 02-01") && h.preview().includes(PLAN_C1));
	const approved = h.snapshot();
	rejected(await h.apply("plan", { ...plan, content: PLAN_C1_C2 }));
	assert.deepEqual(h.snapshot(), approved);
	const init = committed(await h.run("init", { phaseId }));
	assert.match(h.preview(), /Budget · worker · 1 dispatch/);
	const brief = "Measure the energy using the approved mesh.";
	committed(await h.run("dispatch", { phaseId, brief }));
	const run = h.readRun(init);
	assert.partialDeepStrictEqual(run.dispatches[0], {
		role: "worker",
		taskMode: "artifact",
		brief: { objective: brief },
	});
	rejected(await h.run("dispatch", { phaseId, brief }));
	assert.equal(h.dispatchCalls.length, 1);
});
test("Concise review still requires originals, checks the role budget and creates a fresh reviewer", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1);
	const init = committed(await h.run("init", { budget: { roles: ["reviewer"] } }));
	const review = {
		reviewOf: "main",
		criterionIds: ["C1"],
		brief: { objective: "Verify the energy", backgroundFiles: ["work/input.txt"] },
	};
	rejected(await h.run("dispatch", { ...review, role: "worker" }));
	rejected(await h.run("dispatch", { ...review, brief: { objective: "Verify the energy" } }));
	rejected(await h.run("dispatch", { ...review, reviewMode: "reuse" }));
	assert.equal(h.dispatchCalls.length, 0);
	committed(await h.run("dispatch", review));
	assert.partialDeepStrictEqual(h.readRun(init).dispatches[0], {
		role: "reviewer",
		taskMode: "evidence",
		reviewMode: "new",
		reviewOf: "main",
	});
});
test("approved small solo task requires real evidence without a worker", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1);
	await h.restartWithoutPort();
	const init = committed(await h.run("init", { budget: BUDGET }));
	const completed = committed(
		await h.run("complete", {
			conditions: [{ id: "C1", status: "pass", outcome: "negative", evidence: ["work/negative-result.txt"] }],
		}),
	);
	assert.equal(completed.status, "awaiting_acceptance");
	assert.equal(h.readRun(init).dispatches.length, 0);
});

test("approved review conditions survive wording, a restart and tampering with the run copy", async (t) => {
	const observed = [];
	const previews = [];
	for (const [scope, text] of [
		["required", "须独立复核"],
		["required", "必须由独立审查者复核"],
		["default", "无须独立复核"],
		["default", "旧文档写着「须独立复核」，此约定已取消"],
		["", "须独立复核"],
		["default", "本条件按默认规则复核"],
	]) {
		const h = await fixture(t);
		const tag = scope ? "[delivery=conclusion review=" + scope + "] " : "";
		await h.createApprovedPlan("01", "energy", "Energy", "## 完成标准\n- C1: " + tag + text);
		const preview = h.preview();
		const init = committed(
			await h.run("init", { budget: text.startsWith("本条件") ? { ...BUDGET, roles: ["reviewer"] } : BUDGET }),
		);
		const complete = () =>
			h.run("complete", {
				conditions: [
					{ id: "C1", status: "pass", outcome: "positive", reason: "bounded", evidence: ["work/c1.txt"] },
				],
			});
		await h.restartWithoutPort();
		if (text.startsWith("必须")) {
			const run = h.readRun(init);
			writeFileSync(h.runFile(init), JSON.stringify({ ...run, criteria: [{ id: "C1", text: "无须复核" }] }));
			observed.push(errorCode(await complete()));
			writeFileSync(h.runFile(init), JSON.stringify(run));
			const path = join(h.project, String(run.planPath));
			const old = readFileSync(path, "utf8");
			writeFileSync(path, old.replace("review=required", "review=default"));
			assert.equal(errorCode(await complete()), "CONFLICT");
			writeFileSync(path, old);
		}
		const delivery = committed(await complete()).delivery as Payload;
		observed.push(delivery.status);
		assert.equal(delivery.acceptanceWritten, false);
		if (scope) previews.push(preview.includes(text));
	}
	assert.deepEqual(observed, [
		"partial",
		"CONFLICT",
		"partial",
		"awaiting_acceptance",
		"awaiting_acceptance",
		"partial",
		"partial",
	]);
	assert.ok(previews.every(Boolean));
});
test("approved delivery contracts distinguish work, outcome and threshold without acceptance", async (t) => {
	const observed = [];
	for (const [mode, text, outcome, evidence] of [
		["assessment", "评估外推方向", "inconclusive", "c1.txt"],
		["assessment", "考察外推方向", "inconclusive", "c1.txt"],
		["conclusion", "评估后给出确定结论", "inconclusive", "c1.txt"],
		["threshold", "评估后须满足误差 < 0.05", "inconclusive", "c1.txt"],
		["threshold", "误差 < 0.05", "negative", "c1.txt"],
		["assessment", "考察外推方向", "inconclusive", "empty.txt"],
		["threshold", "误差 < 0.05", "positive", "c1.txt"],
		["", "评估后给出确定结论", "inconclusive", "c1.txt"],
	]) {
		const h = await fixture(t);
		const tag = mode ? "[delivery=" + mode + " review=default] " : "";
		await h.createApprovedPlan("01", "energy", "Energy", "## 完成标准\n- C1: " + tag + text);
		committed(await h.run("init", { budget: BUDGET }));
		writeFileSync(
			join(h.project, "work", evidence),
			evidence === "empty.txt" ? "" : outcome === "positive" ? "error=0.03" : "insufficient samples",
		);
		const state = readFileSync(h.state);
		const result = committed(
			await h.run("complete", {
				conditions: [
					{
						id: "C1",
						status: "pass",
						outcome,
						reason: outcome === "positive" ? "0.03 < 0.05" : "size range insufficient",
						evidence: ["work/" + evidence],
					},
				],
			}),
		);
		const delivery = result.delivery as Payload;
		observed.push(delivery.status);
		assert.equal(delivery.acceptanceWritten, false);
		const condition = (delivery.conditions as Payload[])[0];
		assert.equal(condition.outcome, outcome);
		if (mode && evidence === "c1.txt") {
			const expected = sha256HexText(readFileSync(join(h.project, "work", evidence), "utf8"));
			assert.deepEqual(condition.evidence, ["work/" + evidence + "#sha256=" + expected]);
		}
		assert.deepEqual(readFileSync(h.state), state);
	}
	assert.deepEqual(observed, [
		"awaiting_acceptance",
		"awaiting_acceptance",
		"partial",
		"partial",
		"partial",
		"partial",
		"awaiting_acceptance",
		"partial",
	]);
});
test("same-version objections survive an explicit pass in either order", async (t) => {
	for (const first of ["pass", "fail"] as const) {
		const h = await fixture(t);
		await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1);
		committed(await h.run("init", { budget: { ...BUDGET, maxDispatches: 3, roles: ["worker", "reviewer"] } }));
		const worker = committed(await h.run("dispatch", workerJob({ criterionIds: ["C1"] })));
		const reviews = [];
		for (const verdict of [first, first === "fail" ? "pass" : "fail"] as const) {
			h.setReviewVerdict(verdict);
			reviews.push(
				committed(
					await h.run("dispatch", reviewerJob({ reviewOf: String(worker.dispatchId), criterionIds: ["C1"] })),
				),
			);
		}
		const result = committed(
			await h.run("complete", {
				conditions: [
					{
						id: "C1",
						status: "pass",
						outcome: "positive",
						evidence: ["work/c1.txt"],
						reviewerDispatchId: reviews.find((r) => r.verdict === "pass")!.dispatchId,
					},
				],
			}),
		);
		assert.equal((result.delivery as Payload).status, "partial");
		assert.match(JSON.stringify(result.delivery), /unresolved review objections/);
	}
});
test("an inconclusive investigation and a required numeric result have different delivery criteria", async (t) => {
	for (const investigation of [false, true]) {
		const h = await fixture(t);
		await h.createApprovedPlan(
			"01",
			"energy",
			"Energy",
			PLAN_C1.replace(
				"distinguish the null hypothesis from the tested signal",
				investigation
					? "[delivery=assessment review=default] 判断能否外推"
					: "[delivery=conclusion review=default] 给出可靠外推值",
			),
		);
		committed(await h.run("init", { budget: BUDGET }));
		const result = committed(
			await h.run("complete", {
				conditions: [
					{
						id: "C1",
						status: "pass",
						outcome: "inconclusive",
						reason: "insufficient size range",
						evidence: ["work/c1.txt"],
					},
				],
			}),
		);
		assert.equal((result.delivery as Payload).status, investigation ? "awaiting_acceptance" : "partial");
	}
});

test("review existing originals without a worker and detect changed reviewed input", async (t) => {
	const h = await fixture(t);
	await h.createApprovedPlan("01", "energy", "Energy", PLAN_C1);
	committed(await h.run("init", { budget: { ...BUDGET, roles: ["reviewer"] } }));
	const review = committed(await h.run("dispatch", reviewerJob({ reviewOf: "main", criterionIds: ["C1"] })));
	writeFileSync(join(h.work, "input.txt"), "altered after review");
	const result = committed(
		await h.run("complete", {
			conditions: [
				{
					id: "C1",
					status: "pass",
					outcome: "positive",
					evidence: ["work/c1.txt"],
					reviewerDispatchId: review.dispatchId,
				},
			],
		}),
	);
	assert.equal((result.delivery as Payload).status, "partial");
	assert.match(JSON.stringify(result.delivery), /reviewed inputs changed/);
});
test("unknown consumes its own slot but an authorized independent phase can continue", async (t) => {
	const h = await fixture(t);
	for (const phaseId of ["01", "02"]) {
		await h.createApprovedPlan(phaseId, phaseId === "01" ? "energy" : "work", "Phase " + phaseId, PLAN_C1);
		committed(
			await h.run("init", {
				phaseId,
				budgetId: "parallel",
				multiPlan: true,
				budget: { ...BUDGET, maxSubagents: 2 },
			}),
		);
	}
	h.setBehavior("throw");
	assert.equal(
		committed(await h.run("dispatch", { phaseId: "01", ...workerJob({ criterionIds: ["C1"] }) })).status,
		"unknown",
	);
	h.setBehavior("completed");
	assert.equal(
		committed(await h.run("dispatch", { phaseId: "02", independent: true, ...workerJob({ criterionIds: ["C1"] }) }))
			.status,
		"completed",
	);
});
