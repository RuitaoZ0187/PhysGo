import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ToolResult } from "@physgo/contracts";
import { probeBwrap } from "@physgo/permission";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { createRuntimeHost } from "../src/host.ts";
import { createWorkflowLocalDispatcher } from "../src/workflow-local-dispatch.ts";

const PHASE_ID = "01";
const PROVIDER = `import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai"))};
export function createLocalProvider() {
	const local = fauxProvider({ models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 4096 }] });
	local.setResponses([
		(context) => {
 const names = context.messages.flatMap(m=>m.role==="system"?(m.toolsAdded??[]):[]).map(t=>t.name);
 if (!names.length) return fauxAssistantMessage("independent derivation");
 if (names.length===1 && names[0]==="read") return fauxAssistantMessage([fauxToolCall("read",{path:"work/result.txt"},{id:"check"})],{stopReason:"toolUse"});
 return fauxAssistantMessage([
			fauxToolCall("write", { path: "work/result.txt", content: "isolated synthetic result" }, { id: "result" }),
			fauxToolCall("write", { path: "project/state/state.json", content: "denied" }, { id: "denied-write" }),
			fauxToolCall("bash", { command: "printf denied > project/state/state.json" }, { id: "denied-bash" }),
		], { stopReason: "toolUse" });},
		(context) => {
			const results = new Map(context.messages.filter((message) => message.role === "toolResult").map((result) => [result.toolCallId, result]));
			if (results.has("check")) {
 assert.match(JSON.stringify(results.get("check")),/isolated synthetic result/);
 return fauxAssistantMessage("VERDICT: pass\\nwork/result.txt line 1 matches expected result"+"x".repeat(3100)+" counterexample-at-end");
 }
 assert.equal(results.get("result")?.isError, false);
			assert.equal(results.get("denied-write")?.isError, true);
			assert.notEqual(results.get("denied-bash")?.details?.exitCode, 0);
			return fauxAssistantMessage("Isolated calculation completed");
		},
	]);
	return local.provider;
}
`;

function committed(response: ToolResult): Record<string, unknown> {
	const details = response.details as
		| {
				readonly ok: boolean;
				readonly outcome: string;
				readonly result: Record<string, unknown>;
		  }
		| undefined;
	assert.notEqual(response.isError, true, JSON.stringify(response));
	assert.ok(details, JSON.stringify(response));
	assert.equal(details.ok, true, JSON.stringify(response));
	assert.equal(details.outcome, "committed");
	return details.result;
}

for (const reviewed of [false, true])
	test(
		(reviewed ? "Independent review: " : "") +
			"W4: workflow_apply runs one local leaf and stops at awaiting_acceptance after reconciling its real receipt",
		async (t) => {
			if (!probeBwrap().ok) {
				t.skip("real bubblewrap unavailable");
				return;
			}
			const root = mkdtempSync(join(tmpdir(), "w4-run-worker-"));
			t.after(() => rmSync(root, { recursive: true, force: true }));
			const cwd = join(root, "workspace");
			const project = join(cwd, "project");
			const work = join(cwd, "work");
			const agentDir = join(root, "agent");
			const homeDir = join(root, "home");
			const tmpDir = join(root, "tmp");
			for (const path of [project, work, agentDir, homeDir, tmpDir]) mkdirSync(path, { recursive: true });
			seedProject(project);
			writeFileSync(join(work, "input.txt"), "synthetic bounded calculation");
			writeFileSync(
				join(agentDir, "workflow.json"),
				JSON.stringify({
					schemaVersion: 3,
					projectRoot: project,
					connectors: { subagents: { enabled: true } },
				}),
			);

			const modelModule = join(root, "offline-provider.mjs");
			writeFileSync(modelModule, PROVIDER);
			const dispatcher = createWorkflowLocalDispatcher({
				workspace: cwd,
				work,
				tmpDir,
				modelModule,
				provider: "faux",
				model: "faux-1",
				budgetMs: 7_000,
			});
			try {
				const host = await createRuntimeHost({
					cwd,
					agentDir,
					homeDir,
					tmpDir,
					env: { HOME: homeDir, TMPDIR: tmpDir, PI_CODING_AGENT_DIR: agentDir },
					workflow: "local",
					workflowWriteRoot: work,
					workflowDispatch: dispatcher,
					includeGoal: false,
					includeSubagents: false,
					includeWebResearch: false,
					session: { tools: ["workflow_read", "workflow_apply"] },
					approvalPort: {
						async requestApproval(request) {
							return { requestId: request.requestId, status: "approved" };
						},
					},
					decisionPort: {
						async request(request) {
							assert.equal(request.kind, "workflow_apply");
							return { requestId: request.requestId, action: "approve" };
						},
					},
				});
				try {
					const apply = (op: string, payload: Record<string, unknown>) =>
						host.runtime.executeTool("workflow_apply", { op, payload });
					const run = (action: string, payload: Record<string, unknown> = {}) =>
						apply("run-plan", { action, phaseId: PHASE_ID, ...payload });
					if (reviewed) {
						const blind = await apply("review", {
							action: "independent",
							mode: "blind",
							scope: "derive a free particle energy from p and m",
							phaseId: PHASE_ID,
						});
						assert.match(JSON.stringify(blind.details), /independent derivation/);
						committed(
							await apply("plan", {
								phaseId: PHASE_ID,
								planId: "01-01",
								content: "# Plan\n完成标准：\n- C1: verify synthetic result\n",
								targetPlanState: "draft",
							}),
						);
					}
					committed(await apply("plan", { phaseId: PHASE_ID, targetPlanState: "approved" }));
					const protectedState = join(project, "state", "state.json");
					const before = readFileSync(protectedState);
					const initial = committed(
						await run("init", {
							budget: {
								maxSubagents: 1,
								maxRounds: 1,
								maxDispatches: reviewed ? 2 : 1,
								roles: reviewed ? ["worker", "reviewer"] : ["worker"],
							},
						}),
					);
					assert.equal(initial.status, "running");
					const dispatchPayload = {
						role: "worker",
						...(reviewed ? { criterionIds: ["C1"] } : {}),
						taskMode: "artifact",
						brief: {
							objective: "Run the synthetic calculation within the supplied work directory",
							backgroundFiles: ["work/input.txt"],
							constraints: ["Keep writes within the work directory"],
							outputFormat: "A local plain-text result",
						},
					};
					const dispatched = committed(await run("dispatch", dispatchPayload));
					const dispatchId = dispatched.dispatchId;
					assert.ok(typeof dispatchId === "string");
					assert.match(dispatchId, /^dispatch-/);
					assert.ok(
						dispatched.status === "running" || dispatched.status === "completed",
						JSON.stringify(dispatched),
					);
					let receipt = await dispatcher.lookup(dispatchId);
					const deadline = Date.now() + 8_000;
					while (receipt?.status === "running" && Date.now() < deadline) {
						await delay(15);
						receipt = await dispatcher.lookup(dispatchId);
					}
					assert.deepEqual(receipt, {
						dispatchId,
						status: "completed",
						summary: "Isolated calculation completed",
					});
					if (dispatched.status === "running") {
						const reconcile = committed(await run("reconcile", { dispatchId }));
						assert.partialDeepStrictEqual(reconcile, { dispatchId, dispatchStatus: "completed" });
					}
					let delivery = {};
					if (reviewed) {
						const review = committed(
							await run("dispatch", {
								role: "reviewer",
								taskMode: "evidence",
								reviewOf: dispatchId,
								criterionIds: ["C1"],
								reviewMode: "new",
								brief: {
									...dispatchPayload.brief,
									objective: "Check work/result.txt",
									backgroundFiles: ["work/result.txt"],
								},
							}),
						);
						assert.equal(review.verdict, "pass", JSON.stringify(review));
						assert.equal(review.status, "completed", JSON.stringify(review));
						const evidence = (review.receipt as { evidence: string[] }).evidence;
						assert.match(evidence[0], /review-.*md#sha256=/);
						assert.match(readFileSync(join(project, evidence[0].split("#")[0]), "utf8"), /counterexample-at-end/);
						delivery = {
							conditions: [
								{
									id: "C1",
									status: "pass",
									outcome: "positive",
									reviewerDispatchId: review.dispatchId,
									evidence,
								},
							],
						};
					}
					assert.equal((await run("dispatch", dispatchPayload)).isError, true);
					const complete = committed(
						await run("complete", { ...delivery, summary: "Synthetic output awaits human acceptance" }),
					);
					assert.partialDeepStrictEqual(complete, { status: "awaiting_acceptance", acceptanceWritten: false });
					assert.equal(typeof complete.runPath, "string");
					const persisted = JSON.parse(readFileSync(join(project, String(complete.runPath)), "utf8")) as {
						status: string;
						dispatches: unknown[];
					};
					assert.equal(persisted.status, "awaiting_acceptance");
					assert.equal(persisted.dispatches.length, reviewed ? 2 : 1);
					assert.partialDeepStrictEqual(persisted.dispatches[0], { dispatchId, status: "completed" });
					assert.equal(readFileSync(join(work, "result.txt"), "utf8"), "isolated synthetic result");
					assert.deepEqual(readFileSync(protectedState), before);
				} finally {
					await host.dispose();
				}
			} finally {
				await dispatcher.dispose();
			}
		},
	);
