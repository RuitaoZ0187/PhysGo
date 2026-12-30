import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { applyClose, previewClose } from "../src/engine/close/index.ts";
import { withReadRoots, withWriteAccess } from "../src/engine/files.ts";
import { applyReviewRecord, previewReviewRecord } from "../src/engine/review/index.ts";
import { applyReviewExt, previewReviewExt } from "../src/engine/review-ext/index.ts";
import { createRepositoryDispatch } from "../src/host/repository-dispatch.ts";
import type { Row } from "../src/host/repository-plan.ts";
import { previewRunPlan, runPlanGate } from "../src/host/repository-run.ts";
import { seedProject } from "./fixture.ts";

const timestamp = "2026-01-01T10:00:00+00:00";
const clock = { now: () => "2026-12-29T10:00:00.000Z" };

function checked<T>(result: { ok: true; data: T } | { ok: false; error: { code: string; message: string } }): T {
	assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
	return (result as { ok: true; data: T }).data;
}

let writeSequence = 0;
function writeContext(projectRoot: string) {
	const sequence = ++writeSequence;
	return {
		projectRoot,
		sessionId: "stage3",
		toolCallId: `stage3-call-${sequence}`,
		digest: `stage3-digest-${sequence}`,
		assertActive() {},
		unchanged: () => true,
	};
}

function planText(options: { second?: boolean; c2?: string; mode?: string } = {}) {
	const c2 = options.c2 ?? "repeat";
	return `# Phase 01\n> primary_type: computation\n## Plans\n### 01-01 Mesh\n**大目标**：mesh\n**小目标（验证点）**：refine\n**工作路径**：work/\n**方法指引**：test\n**完成标准**：\n- C1: compare\n- C2: ${c2}\n${
		options.second
			? "\n### 01-02 Second\n**大目标**：second\n**小目标（验证点）**：check\n**工作路径**：work/\n**方法指引**：test\n**完成标准**：\n- C1: second check\n"
			: ""
	}\n`;
}

function setupRepo(
	root: string,
	options: { text?: string; budget?: { maxRunning: number; maxDispatches: number }; mode?: string } = {},
) {
	const base = join(root, "PhysGo");
	const dir = join(base, "phases", "01-test");
	const work = join(dir, "work");
	const folder = join(work, "run", "01-01");
	mkdirSync(dir, { recursive: true });
	mkdirSync(work, { recursive: true });
	for (const [file, data] of Object.entries({
		"state.json": "{}",
		"STATE.md": "state",
		"PROJECT.md": `- mode: ${options.mode ?? "standard"}\n`,
		"CONTEXT.md": "ctx",
	}))
		writeFileSync(join(base, file), data);
	writeFileSync(
		join(dir, ".physgo-phase.json"),
		JSON.stringify({ schema_version: 1, primary_type: "computation", subtypes: [], phase_id: "p-test" }),
	);
	writeFileSync(join(dir, ".physgo-status.json"), JSON.stringify({ session: { revision: 0, dirty: false } }));
	const file = join(dir, "01-PLAN.md");
	const text = options.text ?? planText();
	writeFileSync(file, text);
	const statusFile = join(dir, ".physgo-status.json");
	const budget = options.budget ?? { maxRunning: 5, maxDispatches: 10 };
	const makeBind = () =>
		createRepositoryDispatch(
			root,
			() => budget,
			() => true,
		);
	let bind = makeBind();
	const preview = (planKey: string, patch?: Row, init?: { budgetId?: string; multiPlan?: boolean }) =>
		previewRunPlan(
			base,
			patch
				? { op: "run_plan_update", plan: planKey, runPlanPatch: patch }
				: { op: "run_plan_init", plan: planKey, ...(init ?? {}) },
			timestamp,
			() => true,
			budget,
			bind,
		);
	const commit = (p: ReturnType<typeof preview>) => {
		assert.ok(p.recheck(0), "preview recheck before writes");
		for (const [i, e] of p.edits.entries()) {
			const path = join(base, e.file);
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, e.after);
			assert.ok(p.recheck(i + 1), "preview recheck after write");
		}
		p.arm?.("s", 1);
	};
	const gate = (planKey = "01-01") => runPlanGate(base, planKey);
	const approveRevision = (planKey = "01-01") => {
		const nextGate = runPlanGate(base, planKey);
		const status = JSON.parse(readFileSync(statusFile, "utf8")) as Row;
		const plans = (status.plans ?? {}) as Row;
		plans[planKey] = { ...((plans[planKey] ?? {}) as Row), plan_hash: nextGate.planSectionSha256 };
		status.plans = plans;
		writeFileSync(statusFile, JSON.stringify(status));
	};
	const state = (planKey = "01-01") =>
		JSON.parse(readFileSync(join(work, "run", planKey, "RUN-STATE.json"), "utf8")) as Row;
	const reportFile = (planKey = "01-01") => join(work, "run", planKey, "RUN-REPORT.md");
	const resetBind = () => {
		bind = makeBind();
		return bind;
	};
	return {
		root,
		base,
		dir,
		work,
		file,
		folder,
		statusFile,
		preview,
		commit,
		gate,
		approveRevision,
		state,
		reportFile,
		bind,
		resetBind,
		budget,
	};
}

async function withRepo(
	options: { text?: string; budget?: { maxRunning: number; maxDispatches: number }; mode?: string } = {},
	fn: (f: ReturnType<typeof setupRepo>) => Promise<void> | void,
) {
	const root = mkdtempSync(join(tmpdir(), "stage3-adapter-"));
	try {
		const f = setupRepo(root, options);
		await withReadRoots([root], () => fn(f));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function managedSettle(
	f: ReturnType<typeof setupRepo>,
	planKey: string,
	childId: string,
	task: string,
	fields: Row = { slot: "worker" },
	status: "idle" | "failed" = "idle",
) {
	const role = String(fields.slot ?? "worker");
	const reservation: Row = {
		childId,
		task,
		slot: role,
		state: "running",
		taskMode: "evidence",
		...(role === "reviewer" ? { reviewMode: "new" } : {}),
		...fields,
	};
	f.commit(f.preview(planKey, { dispatch: reservation }));
	const ticket = f.bind.start({
		label: `run-plan:${planKey}:${childId}`,
		sessionId: "s",
		generation: 1,
		role,
		task,
		alias: `${role}-${childId}`,
	});
	ticket(status);
	f.commit(f.preview(planKey, { dispatch: { childId, state: status === "idle" ? "settled" : "failed" } }));
	return ticket;
}

function checkpoint(evidence: string[], extra: Row = {}) {
	return { valid: true, evidence, at: timestamp, ...extra };
}

test("rebind keeps unaffected evidence, stales C2/reviewer, preserves report and budget, isolates late receipts", () =>
	withRepo({ budget: { maxRunning: 5, maxDispatches: 3 } }, async (f) => {
		f.commit(f.preview("01-01"));
		writeFileSync(join(f.work, "c1.txt"), "c1");
		writeFileSync(join(f.work, "c2.txt"), "c2");
		managedSettle(f, "01-01", "run-wc01", "Check C1", { slot: "worker", criterion: "C1" });
		f.commit(
			f.preview("01-01", {
				checkpoint: checkpoint(["work/c1.txt"], { criterion: "C1" }),
			}),
		);
		managedSettle(f, "01-01", "run-wc02", "Check C2", { slot: "worker", criterion: "C2" });
		f.commit(
			f.preview("01-01", {
				checkpoint: checkpoint(["work/c2.txt"], { criterion: "C2" }),
			}),
		);
		managedSettle(f, "01-01", "run-rev01", "Independent review", {
			slot: "reviewer",
			criterionIds: ["C1", "C2"],
			reviewOf: ["run-wc01", "run-wc02"],
			reviewVerdict: "pass",
		});
		f.commit(
			f.preview("01-01", {
				delivery: {
					conditions: [
						{ id: "C1", status: "pass", evidence: ["work/c1.txt"], reviewerDispatchId: "run-rev01" },
						{ id: "C2", status: "pass", evidence: ["work/c2.txt"], reviewerDispatchId: "run-rev01" },
					],
				},
				report: { content: "Initial report", deliveryStatus: "awaiting_acceptance" },
			}),
		);
		assert.equal((f.state().delivery as Row).status, "awaiting_acceptance");
		const oldBaseline = f.state().baseline as Row;

		// An invalid revised PLAN / missing approval cannot be rebound.
		writeFileSync(f.file, "# Phase 01\n> primary_type: computation\n## Plans\n### 01-01 Mesh\n**大目标**：mesh\n");
		assert.throws(() => f.preview("01-01", { rebind: { reason: "bad revision" } }));
		writeFileSync(f.file, planText({ c2: "repeat revised" }));
		assert.equal(f.gate().gate, "blocked");
		assert.throws(() => f.preview("01-01", { cursor: { state: "done" } }));
		// An unapproved revised PLAN cannot be rebound.
		assert.throws(
			() => f.preview("01-01", { rebind: { reason: "user revised C2", affectedCriteria: ["C2"] } }),
			(error: { reason?: string }) => error.reason === "run_plan_rebind_invalid",
		);
		f.approveRevision("01-01");
		// A declared approval hash must match the current PLAN section.
		assert.throws(
			() =>
				f.preview("01-01", {
					rebind: {
						reason: "mismatched revision",
						affectedCriteria: ["C2"],
						planSectionSha256: "0".repeat(64),
					},
				}),
			(error: { reason?: string }) => error.reason === "run_plan_rebind_invalid",
		);
		f.commit(
			f.preview("01-01", {
				rebind: {
					reason: "user revised C2",
					affectedCriteria: ["C2"],
					planSectionSha256: f.gate().planSectionSha256,
				},
			}),
		);
		const state = f.state();
		assert.equal(f.gate().gate, "ready");
		assert.equal((state.baseline as Row).plan_sha256, f.gate().planSha256);
		assert.notEqual((state.baseline as Row).plan_sha256, oldBaseline.plan_sha256);
		assert.equal((state.baseline_history as Row[]).length, 1);
		const rows = state.dispatches as Row[];
		assert.equal(rows.length, 3);
		assert.equal(rows.find((r) => r.child_id === "run-wc01")?.stale, undefined);
		assert.equal(rows.find((r) => r.child_id === "run-wc02")?.stale, true);
		assert.equal(rows.find((r) => r.child_id === "run-rev01")?.stale, true);
		const checkpoints = state.checkpoints as Row[];
		assert.equal(checkpoints.find((c) => c.criterion === "C1")?.stale, undefined);
		assert.equal(checkpoints.find((c) => c.criterion === "C2")?.stale, true);
		assert.equal((state.delivery as Row).status, "in_progress");
		assert.deepEqual((state.delivery as Row).conditions, []);
		const deliveryHistory = state.delivery_history as Row[];
		assert.equal(deliveryHistory.length, 1);
		assert.equal(deliveryHistory[0].report_content, "Initial report\n");
		assert.deepEqual(
			(deliveryHistory[0].conditions as Row[]).map((c) => [c.id, c.stale]),
			[
				["C1", true],
				["C2", true],
			],
		);
		assert.equal(readFileSync(f.reportFile(), "utf8"), "Initial report\n");
		assert.equal((state.delivery as Row).report, "PhysGo/phases/01-test/work/run/01-01/RUN-REPORT.md");
		// Old-version late receipts cannot mutate stale records or current state.
		const before = JSON.stringify(state);
		assert.throws(
			() => f.preview("01-01", { dispatch: { childId: "run-wc02", state: "failed" } }),
			(error: { reason?: string }) => error.reason === "dispatch_late_result_isolated",
		);
		assert.equal(JSON.stringify(f.state()), before);
		// Budget counts were not reset by rebind.
		assert.throws(
			() =>
				f.preview("01-01", {
					dispatch: {
						childId: "run-extra",
						slot: "worker",
						task: "Extra",
						state: "running",
						taskMode: "evidence",
					},
				}),
			(error: { reason?: string }) => error.reason === "run_plan_budget_exceeded",
		);
		// A stale final reviewer can no longer satisfy awaiting_acceptance.
		assert.throws(
			() => f.preview("01-01", { report: { content: "Again", deliveryStatus: "awaiting_acceptance" } }),
			(error: { reason?: string }) => error.reason === "run_plan_review_stale",
		);
	}));

test("pausing rejects new reservations and host starts but keeps checkpoint/report writes; resume restores", () =>
	withRepo({ budget: { maxRunning: 3, maxDispatches: 4 } }, async (f) => {
		f.commit(f.preview("01-01"));
		f.commit(f.preview("01-01", { cursor: { state: "paused" } }));
		assert.equal(f.gate().paused, true);
		assert.throws(
			() =>
				f.preview("01-01", {
					dispatch: { childId: "w1", slot: "worker", task: "Check", state: "running" },
				}),
			(error: { reason?: string }) => error.reason === "run_plan_paused",
		);
		// Report and checkpoint remain writable while paused.
		writeFileSync(join(f.work, "paused-progress.txt"), "paused progress");
		f.commit(
			f.preview("01-01", {
				checkpoint: checkpoint(["work/paused-progress.txt"]),
				report: { content: "Paused progress", deliveryStatus: "in_progress" },
			}),
		);
		assert.equal((f.state().checkpoints as Row[]).length, 1);
		assert.equal(readFileSync(f.reportFile(), "utf8"), "Paused progress\n");
		assert.equal((f.state().cursor as Row).state, "paused");
		f.commit(f.preview("01-01", { cursor: { state: "in_progress" } }));
		f.commit(
			f.preview("01-01", {
				dispatch: {
					childId: "run-p001",
					slot: "worker",
					task: "Check",
					state: "running",
					taskMode: "evidence",
				},
			}),
		);
		const request = {
			label: "run-plan:01-01:run-p001",
			role: "worker",
			task: "Check",
			alias: "worker-p001",
			sessionId: "s",
			generation: 1,
		};
		f.commit(f.preview("01-01", { cursor: { state: "paused" } }));
		assert.throws(() => f.bind.start(request), /paused|Changed run-plan inputs/);
		assert.equal((f.state().dispatches as Row[])[0].state, "running");
		f.commit(f.preview("01-01", { cursor: { state: "in_progress" } }));
		const ticket = f.bind.start(request);
		ticket("idle");
		f.commit(f.preview("01-01", { dispatch: { childId: "run-p001", state: "settled" } }));
		assert.equal((f.state().dispatches as Row[])[0].state, "settled");
	}));

test("unknown receipts block reservations/awaiting, reconcile needs host confirmation and never redispatches", () =>
	withRepo({ budget: { maxRunning: 4, maxDispatches: 5 } }, async (f) => {
		f.commit(f.preview("01-01"));
		f.commit(
			f.preview("01-01", {
				dispatch: {
					childId: "run-u001",
					slot: "worker",
					task: "Unknown job",
					state: "running",
					taskMode: "evidence",
				},
			}),
		);
		const request = {
			label: "run-plan:01-01:run-u001",
			role: "worker",
			task: "Unknown job",
			alias: "worker-u001",
			sessionId: "s",
			generation: 1,
		};
		const ticket = f.bind.start(request);
		ticket("failed");
		f.commit(f.preview("01-01", { dispatch: { childId: "run-u001", state: "unknown" } }));
		assert.equal((f.state().dispatches as Row[])[0].state, "unknown");
		assert.throws(
			() =>
				f.preview("01-01", {
					dispatch: {
						childId: "run-new01",
						slot: "worker",
						task: "New",
						state: "running",
						taskMode: "evidence",
					},
				}),
			(error: { reason?: string }) => error.reason === "run_plan_unknown_dispatch",
		);
		assert.throws(
			() => f.preview("01-01", { report: { content: "Done", deliveryStatus: "awaiting_acceptance" } }),
			(error: { reason?: string }) => error.reason === "run_plan_unknown_dispatch",
		);
		assert.throws(
			() => f.preview("01-01", { dispatch: { childId: "run-u001", state: "settled" } }),
			(error: { reason?: string }) => error.reason === "dispatch_late_result_isolated",
		);
		// Host reported failed, so it cannot confirm a settled outcome.
		assert.throws(
			() =>
				f.preview("01-01", {
					reconcile: { dispatchId: "run-u001", state: "settled", reason: "claim completion" },
				}),
			(error: { reason?: string }) => error.reason === "run_plan_reconcile_denied",
		);
		f.commit(
			f.preview("01-01", {
				reconcile: {
					dispatchId: "run-u001",
					state: "failed",
					reason: "host confirmed failure",
					evidence: ["host:failed"],
				},
			}),
		);
		const row = (f.state().dispatches as Row[])[0];
		assert.equal(row.state, "failed");
		assert.equal((f.state().dispatches as Row[]).length, 1);
		assert.equal(row.reconcile_reason, "host confirmed failure");
		assert.throws(() => f.bind.start(request));
		assert.throws(() =>
			f.preview("01-01", { reconcile: { dispatchId: "run-u001", state: "failed", reason: "again" } }),
		);
		// A host-confirmed settled receipt reconciles unknown -> settled without a new dispatch.
		f.commit(
			f.preview("01-01", {
				dispatch: {
					childId: "run-s001",
					slot: "worker",
					task: "Later job",
					state: "running",
					taskMode: "evidence",
				},
			}),
		);
		const laterRequest = {
			label: "run-plan:01-01:run-s001",
			role: "worker",
			task: "Later job",
			alias: "worker-s001",
			sessionId: "s",
			generation: 1,
		};
		f.bind.start(laterRequest)("idle");
		f.commit(f.preview("01-01", { dispatch: { childId: "run-s001", state: "unknown" } }));
		f.commit(
			f.preview("01-01", {
				reconcile: { dispatchId: "run-s001", state: "settled", reason: "host confirmed idle completion" },
			}),
		);
		const settledRows = f.state().dispatches as Row[];
		assert.equal(settledRows.length, 2);
		assert.equal(settledRows[1].state, "settled");
		assert.throws(() => f.bind.start(laterRequest));
	}));

test("restart without a host receipt only allows host-confirmed failed/abandoned reconcile, never settles or redispatches", async () => {
	await withRepo({ budget: { maxRunning: 4, maxDispatches: 5 } }, async (f) => {
		f.commit(f.preview("01-01"));
		f.commit(
			f.preview("01-01", {
				dispatch: {
					childId: "run-u002",
					slot: "worker",
					task: "Lost job",
					state: "running",
					taskMode: "evidence",
				},
			}),
		);
		f.commit(f.preview("01-01", { dispatch: { childId: "run-u002", state: "unknown" } }));
		const fresh = f.resetBind();
		assert.throws(
			() =>
				previewRunPlan(
					f.base,
					{
						op: "run_plan_update",
						plan: "01-01",
						runPlanPatch: {
							reconcile: { dispatchId: "run-u002", state: "settled", reason: "fabricated completion" },
						},
					},
					timestamp,
					() => true,
					f.budget,
					fresh,
				),
			(error: { reason?: string }) => error.reason === "run_plan_reconcile_denied",
		);
		assert.throws(() =>
			f.preview("01-01", {
				dispatch: { childId: "run-new1", slot: "worker", task: "New", state: "running" },
			}),
		);
		assert.throws(() =>
			fresh.start({
				label: "run-plan:01-01:run-u002",
				sessionId: "s",
				generation: 1,
				role: "worker",
				task: "Lost job",
				alias: "worker-u002",
			}),
		);
		// Host-confirmed unknown -> failed reconcile is available after restart and
		// never creates a replacement dispatch or fabricates settled completion.
		f.commit(
			f.preview("01-01", {
				reconcile: {
					dispatchId: "run-u002",
					state: "failed",
					reason: "host confirmed lost job after restart",
				},
			}),
		);
		const rows = f.state().dispatches as Row[];
		assert.equal(rows.length, 1);
		assert.equal(rows[0].state, "failed");
		assert.equal(rows[0].reconcile_reason, "host confirmed lost job after restart");
		assert.throws(() =>
			fresh.start({
				label: "run-plan:01-01:run-u002",
				sessionId: "s",
				generation: 1,
				role: "worker",
				task: "Lost job",
				alias: "worker-u002",
			}),
		);
	});
});

test("conditions gate requires full C* coverage, verified evidence and an independent fresh reviewer", async () => {
	await withRepo({ budget: { maxRunning: 4, maxDispatches: 5 } }, async (f) => {
		f.commit(f.preview("01-01"));
		writeFileSync(join(f.work, "result.txt"), "verified result");
		managedSettle(f, "01-01", "run-work1", "Work C1/C2", {
			slot: "worker",
			criterionIds: ["C1", "C2"],
		});
		managedSettle(f, "01-01", "run-rev1", "Independent review", {
			slot: "reviewer",
			criterionIds: ["C1", "C2"],
			reviewOf: "run-work1",
			reviewVerdict: "pass",
		});
		f.commit(
			f.preview("01-01", {
				checkpoint: checkpoint(["work/result.txt"]),
				report: { content: "Draft", deliveryStatus: "in_progress" },
			}),
		);
		const validConditions = [
			{
				id: "C1",
				status: "pass",
				outcome: "positive",
				evidence: ["work/result.txt"],
				reviewerDispatchId: "run-rev1",
			},
			{
				id: "C2",
				status: "pass",
				outcome: "negative",
				evidence: ["work/result.txt"],
				reviewerDispatchId: "run-rev1",
			},
		];
		assert.throws(
			() => f.preview("01-01", { report: { content: "Done", deliveryStatus: "awaiting_acceptance" } }),
			(error: { reason?: string }) => error.reason === "run_plan_conditions_missing",
		);
		assert.throws(
			() =>
				f.preview("01-01", {
					delivery: { conditions: [validConditions[0]] },
					report: { content: "Done", deliveryStatus: "awaiting_acceptance" },
				}),
			(error: { reason?: string }) => error.reason === "run_plan_conditions_incomplete",
		);
		assert.throws(
			() =>
				f.preview("01-01", {
					delivery: {
						conditions: [{ ...validConditions[0], evidence: ["work/missing.txt"] }, validConditions[1]],
					},
					report: { content: "Done", deliveryStatus: "awaiting_acceptance" },
				}),
			(error: { reason?: string }) => error.reason === "run_plan_condition_evidence_unverified",
		);
		assert.throws(
			() =>
				f.preview("01-01", {
					delivery: {
						conditions: [
							{ ...validConditions[0], evidence: ["https://example.invalid/paper"] },
							validConditions[1],
						],
					},
					report: { content: "Done", deliveryStatus: "awaiting_acceptance" },
				}),
			(error: { reason?: string }) => error.reason === "run_plan_condition_evidence_unverified",
		);
		assert.throws(
			() =>
				f.preview("01-01", {
					delivery: {
						conditions: [{ ...validConditions[0], reviewerDispatchId: "run-missing" }, validConditions[1]],
					},
					report: { content: "Done", deliveryStatus: "awaiting_acceptance" },
				}),
			(error: { reason?: string }) => error.reason === "run_plan_condition_reviewer_missing",
		);
		// Negative outcome is delivered honestly and preserved verbatim, never rewritten positive.
		f.commit(
			f.preview("01-01", {
				delivery: { conditions: validConditions, reviewerDispatchId: "run-rev1" },
				report: { content: "Negative C2 evidence delivered", deliveryStatus: "awaiting_acceptance" },
			}),
		);
		const delivery = f.state().delivery as Row;
		assert.equal(delivery.status, "awaiting_acceptance");
		assert.equal(delivery.reviewer_dispatch_id, "run-rev1");
		const c2 = (delivery.conditions as Row[]).find((c) => c.id === "C2");
		assert.equal(c2?.outcome, "negative");
		assert.equal(c2?.status, "pass");
		assert.equal(JSON.stringify(f.state()).includes('"outcome":"positive"'), true); // C1 is positive; C2 stays negative
		const json = readFileSync(join(f.folder, "RUN-STATE.json"), "utf8");
		assert.match(json, /"id": "C2"[\s\S]*?"outcome": "negative"/);
		assert.doesNotMatch(json, /acceptance:true|acceptance": true/i);
	});
});

test("free mode does not bypass final independent reviewer requirements", () =>
	withRepo({ mode: "free", budget: { maxRunning: 4, maxDispatches: 5 } }, async (f) => {
		f.commit(f.preview("01-01"));
		writeFileSync(join(f.work, "result.txt"), "free result");
		// A reuse/self reviewer row cannot become the final reviewer.
		f.commit(
			f.preview("01-01", {
				dispatch: {
					childId: "run-free-rev",
					slot: "reviewer",
					task: "Review",
					state: "running",
					taskMode: "evidence",
					reviewMode: "reuse",
					dispatchReason: "reuse",
					constraintBasis: "none",
				},
			}),
		);
		const ticket = f.bind.start({
			label: "run-plan:01-01:run-free-rev",
			role: "reviewer",
			task: "Review",
			alias: "reviewer-free",
			sessionId: "s",
			generation: 1,
		});
		ticket("idle");
		f.commit(f.preview("01-01", { dispatch: { childId: "run-free-rev", state: "settled" } }));
		f.commit(f.preview("01-01", { checkpoint: checkpoint(["work/result.txt"]) }));
		assert.throws(
			() =>
				f.preview("01-01", {
					delivery: {
						conditions: [
							{ id: "C1", status: "pass", evidence: ["work/result.txt"] },
							{ id: "C2", status: "pass", evidence: ["work/result.txt"] },
						],
					},
					report: { content: "Done", deliveryStatus: "awaiting_acceptance" },
				}),
			(error: { reason?: string }) => error.reason === "run_plan_review_invalid",
		);
	}));

test("three same-cause non-advancing attempts pause new work and require a real reset", () =>
	withRepo({ budget: { maxRunning: 5, maxDispatches: 10 } }, async (f) => {
		f.commit(f.preview("01-01"));
		writeFileSync(join(f.work, "same.txt"), "same evidence");
		writeFileSync(join(f.work, "new.txt"), "new evidence");
		for (let i = 0; i < 3; i++)
			f.commit(
				f.preview("01-01", {
					checkpoint: checkpoint(["work/same.txt"], { progressKey: "stall-cause", advanced: false }),
				}),
			);
		assert.equal(f.gate().progress?.stalled, true);
		assert.equal(f.gate().gate, "blocked");
		for (const childId of ["w-a", "w-b"])
			assert.throws(
				() =>
					f.preview("01-01", {
						dispatch: { childId, slot: "worker", task: "Try again", state: "running" },
					}),
				(error: { reason?: string }) => error.reason === "run_plan_no_progress",
			);
		assert.throws(
			() => f.preview("01-01", { report: { content: "Done", deliveryStatus: "awaiting_acceptance" } }),
			(error: { reason?: string }) => error.reason === "run_plan_no_progress",
		);
		// Pause/resume alone does not reset the streak.
		f.commit(f.preview("01-01", { cursor: { state: "paused" } }));
		f.commit(f.preview("01-01", { cursor: { state: "in_progress" } }));
		assert.throws(() =>
			f.preview("01-01", {
				dispatch: { childId: "w-c", slot: "worker", task: "Retry", state: "running" },
			}),
		);
		// New evidence digest resets the streak.
		f.commit(
			f.preview("01-01", {
				checkpoint: checkpoint(["work/new.txt"], { progressKey: "stall-cause", advanced: true }),
			}),
		);
		assert.equal(f.gate().progress?.stalled, false);
		f.commit(
			f.preview("01-01", {
				dispatch: { childId: "w-ok", slot: "worker", task: "Proceed", state: "running" },
			}),
		);
		assert.equal((f.state().dispatches as Row[])[0].child_id, "w-ok");
	}));

test("shared budgetId aggregates across RUN-STATEs and multi-plan execution needs explicit authorization", () =>
	withRepo({ text: planText({ second: true }), budget: { maxRunning: 5, maxDispatches: 3 } }, async (f) => {
		f.commit(f.preview("01-01", undefined, { budgetId: "shared-budget" }));
		assert.throws(
			() => f.preview("01-02", undefined, { budgetId: "shared-budget" }),
			(error: { reason?: string }) => error.reason === "run_plan_multi_plan_unauthorized",
		);
		f.commit(f.preview("01-02", undefined, { budgetId: "shared-budget", multiPlan: true }));
		const reserve = (planKey: string, childId: string) =>
			f.commit(
				f.preview(planKey, {
					dispatch: { childId, slot: "worker", task: "Work", state: "running" },
				}),
			);
		reserve("01-01", "w1");
		reserve("01-01", "w2");
		reserve("01-02", "w3");
		assert.throws(
			() => reserve("01-02", "w4"),
			(error: { reason?: string }) => error.reason === "run_plan_budget_exceeded",
		);
		// Pause/resume and rebind do not reset shared budget accounting.
		f.commit(f.preview("01-02", { cursor: { state: "paused" } }));
		f.commit(f.preview("01-02", { cursor: { state: "in_progress" } }));
		assert.throws(() => reserve("01-02", "w4"));
		writeFileSync(f.file, planText({ second: true }).replace("second check", "second check revised"));
		f.approveRevision("01-02");
		f.commit(f.preview("01-02", { rebind: { reason: "revise 01-02", affectedCriteria: ["C1"] } }));
		assert.throws(
			() => reserve("01-02", "w5"),
			(error: { reason?: string }) => error.reason === "run_plan_budget_exceeded",
		);
	}));

function engineRoot() {
	const root = mkdtempSync(join(tmpdir(), "stage3-engine-"));
	seedProject(root);
	const statePath = join(root, "state", "state.json");
	const state = JSON.parse(readFileSync(statePath, "utf8"));
	state.workflow.nodes[0].status = "in_review";
	state.workflow.nodes[0].keyInfo.planState = "done";
	state.workflow.nodes[0].keyInfo.currentPlan = "01-01";
	writeFileSync(statePath, JSON.stringify(state, null, 2));
	mkdirSync(join(root, "phases", "01-energy", "work"), { recursive: true });
	return { root, statePath };
}

test("review-ext preserves criterion_id/provenance, verifies evidence and merges partial re-review", async () => {
	const { root } = engineRoot();
	try {
		const file = join(root, "phases", "01-energy", "work", "result.txt");
		writeFileSync(file, "result");
		await withReadRoots([root], async () => {
			const preview = previewReviewExt({
				projectRoot: root,
				action: "verify",
				payload: {
					phaseId: "01",
					verdict: "pass",
					criteria: [
						{
							criterion_id: "C2",
							criterion: "repeat",
							verdict: "pass",
							evidence: ["phases/01-energy/work/result.txt"],
						},
						{
							criterion_id: "C1",
							criterion: "compare",
							verdict: "pass",
							evidence: ["phases/01-energy/work/result.txt"],
						},
					],
				},
				clock,
			});
			const p = checked(preview);
			assert.equal(p.data.changed, true);
			const report = p.data.report as Row;
			assert.deepEqual(
				(report.criteria as Row[]).map((c) => c.id),
				["C2", "C1"],
			);
			assert.equal(report.acceptance, false);
			assert.equal((report.evidenceVerification as Row).allVerified, true);
			assert.equal((((report.criteria as Row[])[0] as Row).evidenceChecks as Row[])[0].verified, true);
			checked(
				await withWriteAccess(writeContext(root), () =>
					applyReviewExt({
						projectRoot: root,
						action: "verify",
						payload: {
							phaseId: "01",
							verdict: "pass",
							criteria: [
								{
									criterion_id: "C2",
									criterion: "repeat",
									verdict: "pass",
									evidence: ["phases/01-energy/work/result.txt"],
								},
								{
									criterion_id: "C1",
									criterion: "compare",
									verdict: "pass",
									evidence: ["phases/01-energy/work/result.txt"],
								},
							],
						},
						confirm: { previewDigest: p.previewDigest, baseStateHash: p.baseStateHash },
						actor: { kind: "user", source: "host" },
						clock,
					}),
				),
			);
			// Duplicate ids and uplift are rejected; URLs/missing paths are marked unverified.
			const duplicate = previewReviewExt({
				projectRoot: root,
				action: "verify",
				payload: {
					phaseId: "01",
					criteria: [
						{
							criterion_id: "C9",
							criterion: "a",
							verdict: "pass",
							evidence: ["phases/01-energy/work/result.txt"],
						},
						{
							criterion_id: "C9",
							criterion: "b",
							verdict: "pass",
							evidence: ["phases/01-energy/work/result.txt"],
						},
					],
				},
				clock,
			});
			assert.equal(duplicate.ok, false);
			const uplift = previewReviewExt({
				projectRoot: root,
				action: "verify",
				payload: {
					phaseId: "01",
					verdict: "pass",
					criteria: [{ criterion_id: "C1", criterion: "compare", verdict: "fail" }],
				},
				clock,
			});
			assert.equal(uplift.ok, false);
			const unverified = checked(
				previewReviewExt({
					projectRoot: root,
					action: "verify",
					payload: {
						phaseId: "01",
						verdict: "pass",
						criteria: [
							{
								criterion_id: "C1",
								criterion: "compare",
								verdict: "pass",
								evidence: ["https://example.invalid/paper", "phases/01-energy/work/missing.txt"],
							},
						],
					},
					clock,
				}),
			);
			const unverifiedReport = unverified.data.report as Row;
			assert.equal((unverifiedReport.evidenceVerification as Row).allVerified, false);
			assert.equal(((unverifiedReport.criteria as Row[]).find((c) => c.id === "C1") as Row).evidenceVerified, false);
			// waived requires a user/owner actor (AI rejected).
			const waivedPreview = checked(
				previewReviewExt({
					projectRoot: root,
					action: "verify",
					payload: {
						phaseId: "01",
						verdict: "pass_with_conditions",
						criteria: [{ criterion_id: "C1", criterion: "compare", verdict: "waived" }],
					},
					clock,
				}),
			);
			const aiApply = await withReadRoots([root], () =>
				withWriteAccess(writeContext(root), () =>
					applyReviewExt({
						projectRoot: root,
						action: "verify",
						payload: {
							phaseId: "01",
							verdict: "pass_with_conditions",
							criteria: [{ criterion_id: "C1", criterion: "compare", verdict: "waived" }],
						},
						confirm: { previewDigest: waivedPreview.previewDigest, baseStateHash: waivedPreview.baseStateHash },
						actor: { kind: "ai" },
						clock,
					}),
				),
			);
			assert.equal(aiApply.ok, false);

			// Revise PLAN C2: only C2 is re-reviewed, C1 report/evidence stays preserved.
			writeFileSync(
				join(root, "phases", "01-energy", "01-01-PLAN.md"),
				"# Plan C1: compare\n# Plan C2: repeat revised\n",
			);
			const second = checked(
				previewReviewExt({
					projectRoot: root,
					action: "verify",
					payload: {
						phaseId: "01",
						verdict: "pass",
						criteria: [
							{
								criterion_id: "C2",
								criterion: "repeat revised",
								verdict: "pass",
								evidence: ["phases/01-energy/work/result.txt"],
							},
						],
						provenance: {
							reviewerDispatchId: "run-rev1",
							reviewMode: "new",
							independenceClaimed: true,
							sameSource: false,
						},
					},
					clock,
				}),
			);
			const report2 = second.data.report as Row;
			const criteria2 = report2.criteria as Row[];
			assert.deepEqual(
				criteria2.map((c) => c.id),
				["C2", "C1"],
			);
			assert.equal(criteria2.find((c) => c.id === "C1")?.criterion, "compare");
			assert.equal(criteria2.find((c) => c.id === "C2")?.criterion, "repeat revised");
			assert.deepEqual(report2.provenance, {
				reviewerDispatchId: "run-rev1",
				reviewMode: "new",
				independenceClaimed: true,
				sameSource: false,
			});
			assert.ok(Array.isArray(report2.staleReasons) && (report2.staleReasons as string[]).length > 0);
			assert.equal(report2.acceptance, false);
			assert.equal((second.data.existing as Row).stale, true);
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("close preserves negative/inconclusive verdicts, limitations and limited acceptance scope; user gate holds", async () => {
	const { root } = engineRoot();
	try {
		await withReadRoots([root], async () => {
			const reviewPayload = {
				projectRoot: root,
				phaseId: "01",
				kind: "computation" as const,
				verdict: "negative" as const,
				summary: "Coarse grid fails the stated bound.",
				findings: ["error exceeds bound"],
				uncovered: ["independent recalculation not done"],
				refs: ["records/R1.json"],
				outcome: "negative",
				limitations: ["coarse grid only"],
				unresolved: ["independent recalculation missing"],
			};
			const reviewPreview = checked(previewReviewRecord(reviewPayload, { clock }));
			checked(
				await withWriteAccess(writeContext(root), () =>
					applyReviewRecord(
						{
							...reviewPayload,
							confirm: {
								previewDigest: reviewPreview.previewDigest,
								baseStateHash: reviewPreview.baseStateHash,
							},
							actor: { kind: "user", source: "host" },
						},
						{ clock },
					),
				),
			);
			const negative = checked(
				previewClose(
					{
						projectRoot: root,
						phaseId: "01",
						summary: "Negative result delivered honestly.",
						verdict: "negative",
						workCompletion: "incomplete",
						limitations: ["coarse grid only"],
						unresolved: ["independent recalculation missing"],
						negativeResults: ["error bound not met"],
						acceptanceScope: "limited",
						outcome: "negative",
					},
					{ clock },
				),
			);
			assert.equal(negative.closeRecord.verdict, "negative");
			assert.equal(negative.closeRecord.acceptanceScope, "limited");
			assert.equal(negative.closeRecord.outcome, "negative");
			assert.deepEqual(negative.closeRecord.limitations, ["coarse grid only"]);
			assert.deepEqual(negative.closeRecord.unresolved, ["independent recalculation missing"]);
			assert.match(negative.summaryContent, /Acceptance scope: limited/);
			assert.match(negative.summaryContent, /coarse grid only/);
			assert.match(negative.summaryContent, /independent recalculation missing/);
			assert.match(negative.summaryContent, /error bound not met/);
			assert.doesNotMatch(negative.summaryContent, /acceptance:\s*true/i);
			// AI and owner actors cannot close; explicit confirmation is required.
			const ai = await withReadRoots([root], () =>
				withWriteAccess(writeContext(root), () =>
					applyClose({
						projectRoot: root,
						phaseId: "01",
						summary: "Negative result delivered honestly.",
						verdict: "negative",
						workCompletion: "incomplete",
						limitations: ["coarse grid only"],
						unresolved: ["independent recalculation missing"],
						negativeResults: ["error bound not met"],
						acceptanceScope: "limited",
						outcome: "negative",
						confirm: { previewDigest: negative.previewDigest, baseStateHash: negative.baseStateHash },
						actor: { kind: "ai" },
					}),
				),
			);
			assert.equal(ai.ok, false);
			const owner = await withReadRoots([root], () =>
				withWriteAccess(writeContext(root), () =>
					applyClose({
						projectRoot: root,
						phaseId: "01",
						summary: "Negative result delivered honestly.",
						verdict: "negative",
						workCompletion: "incomplete",
						limitations: ["coarse grid only"],
						unresolved: ["independent recalculation missing"],
						negativeResults: ["error bound not met"],
						acceptanceScope: "limited",
						outcome: "negative",
						confirm: { previewDigest: negative.previewDigest, baseStateHash: negative.baseStateHash },
						actor: { kind: "owner", operation: "close" },
					}),
				),
			);
			assert.equal(owner.ok, false);
			const applied = checked(
				await withWriteAccess(writeContext(root), () =>
					applyClose(
						{
							projectRoot: root,
							phaseId: "01",
							summary: "Negative result delivered honestly.",
							verdict: "negative",
							workCompletion: "incomplete",
							limitations: ["coarse grid only"],
							unresolved: ["independent recalculation missing"],
							negativeResults: ["error bound not met"],
							acceptanceScope: "limited",
							outcome: "negative",
							confirm: { previewDigest: negative.previewDigest, baseStateHash: negative.baseStateHash },
							actor: { kind: "user", source: "host" },
						},
						{ clock },
					),
				),
			);
			assert.equal(applied.status, "accepted");
			assert.equal(applied.verdict, "negative");
			assert.equal(applied.acceptanceScope, "limited");
			assert.equal(applied.outcome, "negative");
			assert.deepEqual(applied.limitations, ["coarse grid only"]);
			assert.deepEqual(applied.unresolved, ["independent recalculation missing"]);
			const closeRecord = JSON.parse(readFileSync(join(root, "phases", "01-energy", "CLOSE.json"), "utf8")) as Row;
			assert.equal(closeRecord.verdict, "negative");
			assert.equal(closeRecord.acceptanceScope, "limited");
			assert.equal(closeRecord.outcome, "negative");
			assert.doesNotMatch(JSON.stringify(closeRecord), /"acceptance"\s*:\s*true/i);
			assert.match(
				readFileSync(join(root, "phases", "01-energy", "01-SUMMARY.md"), "utf8"),
				/Acceptance scope: limited/,
			);
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
