import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { withReadRoots } from "../src/engine/files.ts";
import { createRepositoryDispatch } from "../src/host/repository-dispatch.ts";
import type { Row } from "../src/host/repository-plan.ts";
import { previewRunPlan, runPlanGate } from "../src/host/repository-run.ts";
import { runStateActive } from "../src/host/repository-run-source.ts";

const timestamp = "2026-01-01T10:00:00+00:00";
const plan = "01-01";
const second = "01-02";

function planText(
	options: { second?: boolean; third?: boolean; c2?: string; secondText?: string; thirdText?: string } = {},
) {
	const thirdText = options.thirdText ?? "third check";
	return `# Phase 01\n> primary_type: computation\n## Plans\n### 01-01 Mesh\n**大目标**：mesh\n**小目标（验证点）**：refine\n**工作路径**：work/\n**方法指引**：test\n**完成标准**：\n- C1: compare\n- C2: ${options.c2 ?? "repeat"}\n${
		options.second
			? `\n### 01-02 Second\n**大目标**：second\n**小目标（验证点）**：check\n**工作路径**：work/\n**方法指引**：test\n**完成标准**：\n- C1: ${options.secondText ?? "second check"}\n`
			: ""
	}${options.third ? `\n### 01-03 Third\n**大目标**：third\n**小目标（验证点）**：check\n**工作路径**：work/\n**方法指引**：test\n**完成标准**：\n- C1: ${thirdText}\n` : ""}\n`;
}

function sha256(content: string | Buffer) {
	return createHash("sha256").update(content).digest("hex");
}

function fixture(
	root: string,
	options: {
		text?: string;
		budget?: { maxRunning: number; maxDispatches: number };
		mode?: string;
	} = {},
) {
	const base = join(root, "PhysGo");
	const dir = join(base, "phases", "01-test");
	const work = join(dir, "work");
	const statusFile = join(dir, ".physgo-status.json");
	mkdirSync(dir, { recursive: true });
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
	writeFileSync(statusFile, JSON.stringify({ session: { revision: 0, dirty: false } }));
	const file = join(dir, "01-PLAN.md");
	writeFileSync(file, options.text ?? planText());
	const budget = options.budget ?? { maxRunning: 6, maxDispatches: 30 };
	const makeBind = () =>
		createRepositoryDispatch(
			root,
			() => budget,
			() => true,
		);
	let bind = makeBind();
	const previewWith = (
		planKey: string,
		patch: Row | undefined,
		extra: { budget?: unknown; bind?: ReturnType<typeof makeBind>; init?: Row } = {},
	) =>
		previewRunPlan(
			base,
			patch
				? { op: "run_plan_update", plan: planKey, runPlanPatch: patch }
				: { op: "run_plan_init", plan: planKey, ...(extra.init ?? {}) },
			timestamp,
			() => true,
			extra.budget ?? budget,
			extra.bind ?? bind,
		);
	const preview = (planKey = plan, patch?: Row, init?: Row) => previewWith(planKey, patch, { init });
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
	const gate = (planKey = plan) => runPlanGate(base, planKey);
	const state = (planKey = plan) =>
		JSON.parse(readFileSync(join(work, "run", planKey, "RUN-STATE.json"), "utf8")) as Row;
	const writeState = (planKey: string, data: Row) =>
		writeFileSync(join(work, "run", planKey, "RUN-STATE.json"), `${JSON.stringify(data, null, 2)}\n`);
	const reportFile = (planKey = plan) => join(work, "run", planKey, "RUN-REPORT.md");
	const writeWork = (name: string, content: string) => {
		mkdirSync(work, { recursive: true });
		writeFileSync(join(work, name), content);
		return `work/${name}`;
	};
	const approveRevision = (planKey = plan) => {
		const current = gate(planKey);
		const status = JSON.parse(readFileSync(statusFile, "utf8")) as Row;
		const plans = (status.plans ?? {}) as Row;
		plans[planKey] = { ...((plans[planKey] ?? {}) as Row), plan_hash: current.planSectionSha256 };
		status.plans = plans;
		writeFileSync(statusFile, JSON.stringify(status));
	};
	const resetBind = () => {
		bind = makeBind();
		return bind;
	};
	const managedSettle = (
		planKey: string,
		childId: string,
		task: string,
		fields: Row = { slot: "worker" },
		status: "idle" | "failed" = "idle",
	) => {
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
		commit(preview(planKey, { dispatch: reservation }));
		const ticket = bind.start({
			label: `run-plan:${planKey}:${childId}`,
			sessionId: "s",
			generation: 1,
			role,
			task,
			alias: `${role}-${childId}`,
		});
		ticket(status);
		commit(preview(planKey, { dispatch: { childId, state: status === "idle" ? "settled" : "failed" } }));
		return ticket;
	};
	return {
		root,
		base,
		dir,
		work,
		file,
		statusFile,
		budget,
		preview,
		previewWith,
		commit,
		gate,
		state,
		writeState,
		reportFile,
		writeWork,
		approveRevision,
		resetBind,
		managedSettle,
		get bind() {
			return bind;
		},
	};
}

async function withRepo(
	options: Parameters<typeof fixture>[1] = {},
	fn: (f: ReturnType<typeof fixture>) => Promise<void> | void,
) {
	const root = mkdtempSync(join(tmpdir(), "stage3-hardening-"));
	try {
		const f = fixture(root, options);
		await withReadRoots([root], () => fn(f));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function checkpoint(evidence: string[], extra: Row = {}) {
	return { valid: true, evidence, at: timestamp, ...extra };
}

test("rebind scope validation: derived C2 cannot be suppressed, empty/fake scopes reject, legacy baseline is all-stale", async () => {
	await withRepo({ budget: { maxRunning: 6, maxDispatches: 20 } }, async (f) => {
		f.commit(f.preview());
		const c1 = f.writeWork("c1.txt", "c1 evidence");
		const c2 = f.writeWork("c2.txt", "c2 evidence");
		f.managedSettle(plan, "run-wc01", "Check C1", { slot: "worker", criterionIds: ["C1"] });
		f.commit(f.preview(plan, { checkpoint: checkpoint([c1], { criterion: "C1" }) }));
		f.managedSettle(plan, "run-wc02", "Check C2", { slot: "worker", criterionIds: ["C2"] });
		f.commit(f.preview(plan, { checkpoint: checkpoint([c2], { criterion: "C2" }) }));
		writeFileSync(f.file, planText({ c2: "repeat revised" }));
		f.approveRevision();
		const before = JSON.stringify(f.state());
		for (const rebind of [
			{ reason: "empty scope", affectedCriteria: [] },
			{ reason: "fake criterion", affectedCriteria: ["C999"] },
			{ reason: "fake dispatch", affectedDispatchIds: ["run-missing"] },
			{ reason: "fake path", affectedPaths: ["work/no-such-file.txt"] },
			{
				reason: "mismatch revision",
				affectedCriteria: ["C2"],
				planSectionSha256: "0".repeat(64),
			},
		])
			assert.throws(
				() => f.preview(plan, { rebind }),
				(error: { reason?: string }) =>
					error.reason === "INVALID_INPUT" || error.reason === "run_plan_rebind_invalid",
			);
		assert.equal(JSON.stringify(f.state()), before);
		// Declaring only C1 cannot hide the derived C2 invalidation.
		f.commit(f.preview(plan, { rebind: { reason: "scope C1 only", affectedCriteria: ["C1"] } }));
		const rows = f.state().dispatches as Row[];
		assert.equal(rows.find((r) => r.child_id === "run-wc01")?.stale, true);
		assert.equal(rows.find((r) => r.child_id === "run-wc02")?.stale, true);
		const cps = f.state().checkpoints as Row[];
		assert.equal(cps.find((c) => c.criterion === "C1")?.stale, true);
		assert.equal(cps.find((c) => c.criterion === "C2")?.stale, true);
	});
	// Legacy 0.0.8 RUN-STATE without baseline.criteria fails closed even with
	// a valid explicit scope.
	await withRepo({ budget: { maxRunning: 6, maxDispatches: 20 } }, async (f) => {
		f.commit(f.preview());
		const c1 = f.writeWork("c1.txt", "c1 evidence");
		const c2 = f.writeWork("c2.txt", "c2 evidence");
		f.managedSettle(plan, "run-wc01", "Check C1", { slot: "worker", criterionIds: ["C1"] });
		f.commit(f.preview(plan, { checkpoint: checkpoint([c1], { criterion: "C1" }) }));
		f.managedSettle(plan, "run-wc02", "Check C2", { slot: "worker", criterionIds: ["C2"] });
		f.commit(f.preview(plan, { checkpoint: checkpoint([c2], { criterion: "C2" }) }));
		const legacy = f.state();
		delete (legacy.baseline as Row).criteria;
		f.writeState(plan, legacy);
		writeFileSync(f.file, planText({ c2: "repeat legacy revised" }));
		f.approveRevision();
		f.commit(f.preview(plan, { rebind: { reason: "legacy scope", affectedCriteria: ["C1"] } }));
		const rows = f.state().dispatches as Row[];
		assert.equal(rows.length, 2);
		assert.ok(rows.every((r) => r.stale === true));
		assert.ok((f.state().checkpoints as Row[]).every((c) => c.stale === true));
	});
});

test("prose-only PLAN change is all-stale without scope, scoped with valid scope, and old sourceHash receipts are not laundered", async () => {
	await withRepo({ budget: { maxRunning: 6, maxDispatches: 20 } }, async (f) => {
		f.commit(f.preview());
		const c1 = f.writeWork("c1.txt", "c1 evidence");
		f.managedSettle(plan, "run-w001", "Check C1", { slot: "worker", criterionIds: ["C1"] });
		f.commit(f.preview(plan, { checkpoint: checkpoint([c1], { criterion: "C1" }) }));
		writeFileSync(f.file, planText().replace("# Phase 01", "# Phase 01 prose"));
		f.approveRevision();
		f.commit(f.preview(plan, { rebind: { reason: "prose change scoped", affectedCriteria: ["C2"] } }));
		const rowsAfterScoped = f.state().dispatches as Row[];
		assert.equal(rowsAfterScoped[0].stale, undefined);
		assert.equal((f.state().checkpoints as Row[])[0].stale, undefined);
		const newSourceHash = JSON.stringify((f.state().baseline as Row).source_hash);
		assert.ok(newSourceHash.includes("sha256"));
		// The old closed ticket is accepted only through a recorded baseline batch hash.
		const row = rowsAfterScoped[0];
		const history = f.state().baseline_history as Row[];
		assert.equal(typeof history[0].source_hash, "string");
		assert.equal(f.bind.verified(plan, row, `${sha256("new-source")}`, { baselineHistory: history }), true);
		const sourceHash = (f.state().baseline as Row).source_hash as string;
		assert.equal(f.bind.verified(plan, row, sourceHash, { baselineHistory: history }), true);
		assert.equal(
			f.bind.verified(plan, row, sourceHash, {
				baselineHistory: [{ ...history[0], source_hash: "0".repeat(64) }],
			}),
			false,
		);
		assert.equal(f.bind.verified(plan, row, sourceHash, { baselineHistory: [] }), false);
		// A second prose-only change without explicit scope fails closed for all evidence.
		writeFileSync(f.file, planText().replace("# Phase 01", "# Phase 01 prose two"));
		f.approveRevision();
		f.commit(f.preview(plan, { rebind: { reason: "prose unscoped" } }));
		assert.equal((f.state().dispatches as Row[])[0].stale, true);
		assert.equal((f.state().checkpoints as Row[])[0].stale, true);
	});
});

test("section prose-only PLAN change fails closed without scope and honors a valid explicit scope", async () => {
	const revised = () => planText().replace("**大目标**：mesh", "**大目标**：mesh v2");
	const prepare = (f: ReturnType<typeof fixture>) => {
		f.commit(f.preview());
		const c1 = f.writeWork("c1.txt", "c1 evidence");
		const c2 = f.writeWork("c2.txt", "c2 evidence");
		f.managedSettle(plan, "run-wc01", "Check C1", { slot: "worker", criterionIds: ["C1"] });
		f.commit(f.preview(plan, { checkpoint: checkpoint([c1], { criterion: "C1" }) }));
		f.managedSettle(plan, "run-wc02", "Check C2", { slot: "worker", criterionIds: ["C2"] });
		f.commit(f.preview(plan, { checkpoint: checkpoint([c2], { criterion: "C2" }) }));
	};
	await withRepo({ budget: { maxRunning: 6, maxDispatches: 20 } }, async (f) => {
		prepare(f);
		writeFileSync(f.file, revised());
		f.approveRevision();
		f.commit(f.preview(plan, { rebind: { reason: "section prose unscoped" } }));
		const rows = f.state().dispatches as Row[];
		assert.equal(rows.length, 2);
		assert.ok(rows.every((r) => r.stale === true));
		assert.ok((f.state().checkpoints as Row[]).every((c) => c.stale === true));
	});
	await withRepo({ budget: { maxRunning: 6, maxDispatches: 20 } }, async (f) => {
		prepare(f);
		writeFileSync(f.file, revised());
		f.approveRevision();
		f.commit(f.preview(plan, { rebind: { reason: "section prose scoped", affectedCriteria: ["C1"] } }));
		const rows = f.state().dispatches as Row[];
		assert.equal(rows.find((r) => r.child_id === "run-wc01")?.stale, true);
		assert.equal(rows.find((r) => r.child_id === "run-wc02")?.stale, undefined);
		const cps = f.state().checkpoints as Row[];
		assert.equal(cps.find((c) => c.criterion === "C1")?.stale, true);
		assert.equal(cps.find((c) => c.criterion === "C2")?.stale, undefined);
	});
});

test("rebind stales in-flight running/unknown tickets without deadlock, keeps receipts and budget, never redispatches", async () => {
	await withRepo({ budget: { maxRunning: 3, maxDispatches: 4 } }, async (f) => {
		f.commit(f.preview());
		f.commit(
			f.preview(plan, {
				dispatch: {
					childId: "run-w001",
					slot: "worker",
					task: "Long C1 job",
					state: "running",
					taskMode: "evidence",
					criterionIds: ["C1"],
				},
			}),
		);
		const runningRequest = {
			label: "run-plan:01-01:run-w001",
			role: "worker",
			task: "Long C1 job",
			alias: "worker-w001",
			sessionId: "s",
			generation: 1,
		};
		const runningTicket = f.bind.start(runningRequest);
		f.commit(
			f.preview(plan, {
				dispatch: {
					childId: "run-u001",
					slot: "worker",
					task: "Unknown C2 job",
					state: "running",
					taskMode: "evidence",
					criterionIds: ["C2"],
				},
			}),
		);
		const unknownRequest = {
			label: "run-plan:01-01:run-u001",
			role: "worker",
			task: "Unknown C2 job",
			alias: "worker-u001",
			sessionId: "s",
			generation: 1,
		};
		f.bind.start(unknownRequest)("failed");
		f.commit(f.preview(plan, { dispatch: { childId: "run-u001", state: "unknown" } }));
		const unknownReceipt = ((f.state().dispatches as Row[]).find((r) => r.child_id === "run-u001") as Row).agent_id;
		assert.equal(unknownReceipt, "worker-u001");
		writeFileSync(f.file, planText({ c2: "repeat revised" }));
		f.approveRevision();
		f.commit(f.preview(plan, { rebind: { reason: "revise C2 while in flight", affectedCriteria: ["C2"] } }));
		const rows = f.state().dispatches as Row[];
		assert.equal(rows.length, 2);
		assert.equal(rows[0].state, "running");
		assert.equal(rows[0].stale, true);
		assert.match(String(rows[0].stale_reason), /in-flight|re-dispatch|re-review/i);
		assert.equal(rows[1].state, "unknown");
		assert.equal(rows[1].stale, true);
		assert.equal(rows[1].agent_id, "worker-u001");
		// Old in-flight ticket cannot be started or settled; receipt is not dropped.
		assert.throws(() => f.bind.start(runningRequest));
		const beforeLate = JSON.stringify(f.state());
		assert.throws(
			() => f.preview(plan, { dispatch: { childId: "run-w001", state: "settled" } }),
			(error: { reason?: string }) => error.reason === "dispatch_late_result_isolated",
		);
		assert.equal(JSON.stringify(f.state()), beforeLate);
		runningTicket("idle");
		// Stale unknown/running do not block a fresh explicit reservation.
		// maxRunning counts live concurrency only; stale running receipts do not consume it.
		f.budget.maxRunning = 1;
		f.budget.maxDispatches = 4;
		f.commit(
			f.preview(plan, {
				dispatch: {
					childId: "run-n001",
					slot: "worker",
					task: "Fresh job",
					state: "running",
					taskMode: "evidence",
				},
			}),
		);
		const freshRequest = {
			label: "run-plan:01-01:run-n001",
			role: "worker",
			task: "Fresh job",
			alias: "worker-n001",
			sessionId: "s",
			generation: 1,
		};
		assert.ok(f.bind.start(freshRequest));
		assert.equal((f.state().dispatches as Row[]).length, 3);
		// Rebind did not reset dispatch budget accounting.
		assert.throws(
			() =>
				f.previewWith(
					plan,
					{
						dispatch: {
							childId: "run-extra",
							slot: "worker",
							task: "Extra",
							state: "running",
							taskMode: "evidence",
						},
					},
					{ budget: { maxRunning: 3, maxDispatches: 3 } },
				),
			(error: { reason?: string }) => error.reason === "run_plan_budget_exceeded",
		);
	});
});

test("rebind invalidates delivery conditions, archives report history and blocks old-condition/new-reviewer bypass", async () => {
	await withRepo({ budget: { maxRunning: 6, maxDispatches: 20 } }, async (f) => {
		f.commit(f.preview());
		const c1 = f.writeWork("c1.txt", "c1 evidence");
		const c2 = f.writeWork("c2.txt", "c2 evidence");
		f.managedSettle(plan, "run-wc01", "Check C1", { slot: "worker", criterionIds: ["C1"] });
		f.commit(f.preview(plan, { checkpoint: checkpoint([c1], { criterion: "C1" }) }));
		f.managedSettle(plan, "run-wc02", "Check C2", { slot: "worker", criterionIds: ["C2"] });
		f.commit(f.preview(plan, { checkpoint: checkpoint([c2], { criterion: "C2" }) }));
		f.managedSettle(plan, "run-rev01", "Initial independent review", {
			slot: "reviewer",
			criterionIds: ["C1", "C2"],
			reviewOf: ["run-wc01", "run-wc02"],
			reviewVerdict: "pass",
		});
		f.commit(
			f.preview(plan, {
				delivery: {
					conditions: [
						{ id: "C1", status: "pass", evidence: [c1], reviewerDispatchId: "run-rev01" },
						{ id: "C2", status: "pass", evidence: [c2], reviewerDispatchId: "run-rev01" },
					],
					reviewerDispatchId: "run-rev01",
				},
				report: { content: "Initial report", deliveryStatus: "awaiting_acceptance" },
			}),
		);
		assert.equal((f.state().delivery as Row).status, "awaiting_acceptance");
		writeFileSync(f.file, planText({ c2: "repeat revised" }));
		f.approveRevision();
		f.commit(f.preview(plan, { rebind: { reason: "revise C2", affectedCriteria: ["C2"] } }));
		const state = f.state();
		assert.equal((state.delivery as Row).status, "in_progress");
		assert.deepEqual((state.delivery as Row).conditions, []);
		assert.equal((state.delivery as Row).reviewer_dispatch_id, undefined);
		const history = state.delivery_history as Row[];
		assert.equal(history.length, 1);
		assert.equal(history[0].report_content, "Initial report\n");
		assert.equal(history[0].report_path, "PhysGo/phases/01-test/work/run/01-01/RUN-REPORT.md");
		assert.ok((history[0].conditions as Row[]).every((c) => c.stale === true));
		assert.equal(readFileSync(f.reportFile(), "utf8"), "Initial report\n");
		assert.equal((state.delivery as Row).report, "PhysGo/phases/01-test/work/run/01-01/RUN-REPORT.md");
		const cps = state.checkpoints as Row[];
		assert.equal(cps.find((c) => c.criterion === "C1")?.stale, undefined);
		assert.equal(cps.find((c) => c.criterion === "C2")?.stale, true);
		// New reviewer + new C2 worker + old C2 file/checkpoint: still blocked.
		f.managedSettle(plan, "run-wc03", "Recheck C2", { slot: "worker", criterionIds: ["C2"] });
		f.managedSettle(plan, "run-rev02", "Second independent review", {
			slot: "reviewer",
			criterionIds: ["C1", "C2"],
			reviewOf: ["run-wc01", "run-wc03"],
			reviewVerdict: "pass",
		});
		// Current-revision checkpoint binds C1 evidence only, not the stale C2 file.
		f.commit(f.preview(plan, { checkpoint: checkpoint([c1], { criterion: "C1" }) }));
		assert.throws(
			() =>
				f.preview(plan, {
					delivery: {
						conditions: [
							{ id: "C1", status: "pass", evidence: [c1], reviewerDispatchId: "run-rev02" },
							{ id: "C2", status: "pass", evidence: [c2], reviewerDispatchId: "run-rev02" },
						],
						reviewerDispatchId: "run-rev02",
					},
					report: { content: "Bypass attempt", deliveryStatus: "awaiting_acceptance" },
				}),
			(error: { reason?: string }) => error.reason === "run_plan_condition_evidence_unverified",
		);
		// Re-submission with current-revision evidence succeeds.
		const c2new = f.writeWork("c2-new.txt", "revised c2 evidence");
		f.commit(f.preview(plan, { checkpoint: checkpoint([c1, c2new], { criterion: "C2" }) }));
		f.commit(
			f.preview(plan, {
				delivery: {
					conditions: [
						{ id: "C1", status: "pass", outcome: "positive", evidence: [c1], reviewerDispatchId: "run-rev02" },
						{ id: "C2", status: "pass", outcome: "positive", evidence: [c2new], reviewerDispatchId: "run-rev02" },
					],
					reviewerDispatchId: "run-rev02",
				},
				report: { content: "Revised report", deliveryStatus: "awaiting_acceptance" },
			}),
		);
		assert.equal((f.state().delivery as Row).status, "awaiting_acceptance");
		assert.equal((f.state().delivery_history as Row[]).length, 1);
	});
});

test("outcome inconclusive cannot satisfy awaiting; degraded delivery reports every gap", async () => {
	await withRepo({ budget: { maxRunning: 6, maxDispatches: 20 } }, async (f) => {
		f.commit(f.preview());
		const result = f.writeWork("result.txt", "verified result");
		f.managedSettle(plan, "run-w001", "Work C1/C2", { slot: "worker", criterionIds: ["C1", "C2"] });
		f.managedSettle(plan, "run-rev1", "Independent review", {
			slot: "reviewer",
			criterionIds: ["C1", "C2"],
			reviewOf: "run-w001",
			reviewVerdict: "pass",
		});
		f.commit(f.preview(plan, { checkpoint: checkpoint([result]) }));
		const conditions = [
			{ id: "C1", status: "pass", outcome: "positive", evidence: [result], reviewerDispatchId: "run-rev1" },
			{ id: "C2", status: "pass", outcome: "inconclusive", evidence: [result], reviewerDispatchId: "run-rev1" },
		];
		assert.throws(
			() =>
				f.preview(plan, {
					delivery: { conditions, reviewerDispatchId: "run-rev1" },
					report: { content: "Claimed done", deliveryStatus: "awaiting_acceptance" },
				}),
			(error: { reason?: string }) => error.reason === "run_plan_condition_unmet",
		);
		const partial = f.preview(plan, {
			delivery: { conditions, reviewerDispatchId: "run-rev1" },
			report: { content: "Partial with inconclusive C2", deliveryStatus: "partial" },
		});
		f.commit(partial);
		assert.equal((f.state().delivery as Row).status, "partial");
		assert.ok(partial.result.warnings?.includes("run_plan_delivery_gap:C2:inconclusive"));
		const incomplete = f.preview(plan, {
			delivery: {
				conditions: [
					{ id: "C1", status: "pass", outcome: "positive", evidence: [result], reviewerDispatchId: "run-rev1" },
					{ id: "C2", status: "fail", outcome: "negative", evidence: [], reviewerDispatchId: "run-rev1" },
				],
			},
			report: { content: "Incomplete C2 failed", deliveryStatus: "incomplete" },
		});
		f.commit(incomplete);
		assert.equal((f.state().delivery as Row).status, "incomplete");
		for (const gap of ["run_plan_delivery_gap:C2:fail", "run_plan_delivery_gap:C2:evidence_missing"])
			assert.ok(incomplete.result.warnings?.includes(gap), JSON.stringify(incomplete.result.warnings));
		// Waived completion conditions are acceptable with a verified independent reviewer.
		f.commit(
			f.preview(plan, {
				delivery: {
					conditions: [
						{ id: "C1", status: "pass", outcome: "positive", evidence: [result], reviewerDispatchId: "run-rev1" },
						{
							id: "C2",
							status: "waived",
							outcome: "positive",
							evidence: [result],
							reviewerDispatchId: "run-rev1",
						},
					],
					reviewerDispatchId: "run-rev1",
				},
				report: { content: "C2 explicitly waived", deliveryStatus: "awaiting_acceptance" },
			}),
		);
		assert.equal((f.state().delivery as Row).status, "awaiting_acceptance");
		assert.throws(
			() =>
				f.preview(plan, {
					delivery: {
						conditions: [
							{
								id: "C1",
								status: "pass",
								outcome: "positive",
								evidence: [result],
								reviewerDispatchId: "run-rev1",
							},
						],
					},
					report: { content: "Missing C2", deliveryStatus: "awaiting_acceptance" },
				}),
			(error: { reason?: string }) => error.reason === "run_plan_conditions_incomplete",
		);
	});
});

test("condition reviewers must match criterion, avoid self-review, carry pass verdict and stay independent", async () => {
	await withRepo({ budget: { maxRunning: 8, maxDispatches: 30 } }, async (f) => {
		f.commit(f.preview());
		const result = f.writeWork("result.txt", "verified result");
		f.managedSettle(plan, "run-w001", "Work C1/C2", { slot: "worker", criterionIds: ["C1", "C2"] });
		f.commit(f.preview(plan, { checkpoint: checkpoint([result]) }));
		f.managedSettle(plan, "run-c2only", "Review C2 only", {
			slot: "reviewer",
			criterionIds: ["C2"],
			reviewOf: "run-w001",
			reviewVerdict: "pass",
		});
		const conds = (reviewerId: string, status = "pass") => [
			{ id: "C1", status, evidence: [result], reviewerDispatchId: reviewerId },
			{ id: "C2", status: "pass", evidence: [result], reviewerDispatchId: "run-rev-final" },
		];
		f.managedSettle(plan, "run-rev-final", "Final independent review", {
			slot: "reviewer",
			criterionIds: ["C1", "C2"],
			reviewOf: "run-w001",
			reviewVerdict: "pass",
		});
		// Reviewer that only reviewed C2 cannot prove C1.
		assert.throws(
			() =>
				f.preview(plan, {
					delivery: { conditions: conds("run-c2only") },
					report: { content: "Bad C1 reviewer", deliveryStatus: "awaiting_acceptance" },
				}),
			(error: { reason?: string }) => error.reason === "run_plan_condition_reviewer_criterion_mismatch",
		);
		// Self-review is rejected.
		f.managedSettle(plan, "run-self1", "Self review", {
			slot: "reviewer",
			criterionIds: ["C1", "C2"],
			reviewOf: "run-self1",
			reviewVerdict: "pass",
		});
		assert.throws(
			() =>
				f.preview(plan, {
					delivery: { conditions: conds("run-self1") },
					report: { content: "Self review", deliveryStatus: "awaiting_acceptance" },
				}),
			(error: { reason?: string }) => error.reason === "run_plan_condition_reviewer_relationship",
		);
		// Non-pass verdict is rejected.
		f.managedSettle(plan, "run-uncovered", "Uncovered criterion", {
			slot: "reviewer",
			criterionIds: ["C1", "C2"],
			reviewOf: "run-w001",
			reviewVerdict: "uncovered",
		});
		f.managedSettle(plan, "run-revf2", "Final passing review", {
			slot: "reviewer",
			criterionIds: ["C1", "C2"],
			reviewOf: "run-w001",
			reviewVerdict: "pass",
		});
		assert.throws(
			() =>
				f.preview(plan, {
					delivery: { conditions: conds("run-uncovered") },
					report: { content: "Uncovered verdict", deliveryStatus: "awaiting_acceptance" },
				}),
			(error: { reason?: string }) => error.reason === "run_plan_condition_reviewer_verdict",
		);
		// Reused reviewer is not independent for a condition.
		f.managedSettle(plan, "run-reuse", "Reused review", {
			slot: "reviewer",
			reviewMode: "reuse",
			dispatchReason: "reuse",
			constraintBasis: "none",
			criterionIds: ["C1", "C2"],
			reviewOf: "run-w001",
			reviewVerdict: "pass",
		});
		f.managedSettle(plan, "run-revf3", "Fresh final review", {
			slot: "reviewer",
			criterion_ids: ["C1", "C2"],
			review_of: "run-w001",
			review_verdict: "pass",
		});
		assert.throws(
			() =>
				f.preview(plan, {
					delivery: {
						conditions: [
							{ id: "C1", status: "pass", evidence: [result], reviewerDispatchId: "run-reuse" },
							{ id: "C2", status: "pass", evidence: [result], reviewerDispatchId: "run-revf3" },
						],
					},
					report: { content: "Reused reviewer", deliveryStatus: "awaiting_acceptance" },
				}),
			(error: { reason?: string }) => error.reason === "run_plan_condition_reviewer_missing",
		);
		// Both an explicit failure and a named pass remain blocked while the objection is outstanding.
		f.managedSettle(plan, "run-verdf", "Failed review", {
			slot: "reviewer",
			criterionIds: ["C1", "C2"],
			reviewOf: "run-w001",
			reviewVerdict: "fail",
		});
		f.managedSettle(plan, "run-revf4", "Final passing review", {
			slot: "reviewer",
			criterionIds: ["C1", "C2"],
			reviewOf: "run-w001",
			reviewVerdict: "pass",
		});
		for (const reviewer of ["run-verdf", "run-revf4"])
			assert.throws(
				() =>
					f.preview(plan, {
						delivery: { conditions: conds(reviewer) },
						report: { content: "Outstanding objection", deliveryStatus: "awaiting_acceptance" },
					}),
				(error: { reason?: string; message?: string }) =>
					error.reason === "run_plan_review_invalid" && Boolean(error.message?.includes("run-verdf")),
			);
		// Legacy rows without the new optional review fields still load for updates.
		const legacyState = f.state();
		(legacyState.dispatches as Row[]).push({
			child_id: "legacy1",
			slot: "worker",
			task: "Legacy manual row",
			state: "abandoned",
		});
		f.writeState(plan, legacyState);
		f.commit(f.preview(plan, { cursor: { state: "in_progress" } }));
		assert.ok(existsSync(join(f.work, "run", plan, "RUN-STATE.json")));
	});
});

test("forged evidence strings, unsafe paths, symlinks, hashes and same-update checkpoint minting are rejected", async () => {
	await withRepo({ budget: { maxRunning: 6, maxDispatches: 20 } }, async (f) => {
		f.commit(f.preview());
		const ok = f.writeWork("ok.txt", "ok evidence");
		const hash = sha256(readFileSync(join(f.work, "ok.txt")));
		f.managedSettle(plan, "run-w001", "Work", { slot: "worker", criterionIds: ["C1", "C2"] });
		f.managedSettle(plan, "run-rev1", "Review", {
			slot: "reviewer",
			criterionIds: ["C1", "C2"],
			reviewOf: "run-w001",
			reviewVerdict: "pass",
		});
		for (const evidence of [
			"result",
			"/etc/passwd",
			"../outside.txt",
			"work/missing.txt",
			`${ok}#sha256=${"0".repeat(64)}`,
		])
			assert.throws(
				() => f.preview(plan, { checkpoint: checkpoint([evidence]) }),
				(error: { reason?: string }) => error.reason === "run_plan_checkpoint_evidence_unverified",
			);
		const link = join(f.work, "link.txt");
		symlinkSync(join(f.work, "ok.txt"), link);
		assert.throws(
			() => f.preview(plan, { checkpoint: checkpoint(["work/link.txt"]) }),
			(error: { reason?: string }) => error.reason === "run_plan_checkpoint_evidence_unverified",
		);
		f.commit(f.preview(plan, { checkpoint: checkpoint([`${ok}#sha256=${hash}`]) }));
		// Arbitrary string evidence cannot ride a valid checkpoint token.
		assert.throws(
			() =>
				f.preview(plan, {
					delivery: {
						conditions: [
							{ id: "C1", status: "pass", evidence: ["result"], reviewerDispatchId: "run-rev1" },
							{ id: "C2", status: "pass", evidence: [ok], reviewerDispatchId: "run-rev1" },
						],
					},
					report: { content: "Token bypass", deliveryStatus: "awaiting_acceptance" },
				}),
			(error: { reason?: string }) => error.reason === "run_plan_condition_evidence_unverified",
		);
		// Same-update self-reported checkpoint cannot mint unverified evidence.
		const fresh = f.writeWork("fresh.txt", "fresh evidence");
		assert.throws(
			() =>
				f.preview(plan, {
					checkpoint: checkpoint([fresh]),
					delivery: {
						conditions: [
							{ id: "C1", status: "pass", evidence: [fresh], reviewerDispatchId: "run-rev1" },
							{ id: "C2", status: "pass", evidence: [ok], reviewerDispatchId: "run-rev1" },
						],
					},
					report: { content: "Same update mint", deliveryStatus: "awaiting_acceptance" },
				}),
			(error: { reason?: string }) => error.reason === "run_plan_condition_evidence_unverified",
		);
	});
});

test("three non-advancing progress updates stall across keys; only verified new evidence resets", async () => {
	await withRepo({ budget: { maxRunning: 6, maxDispatches: 20 } }, async (f) => {
		f.commit(f.preview());
		const a = f.writeWork("a.txt", "evidence a");
		const b = f.writeWork("b.txt", "evidence b");
		const fresh = f.writeWork("fresh.txt", "fresh evidence");
		for (const key of ["key-a", "key-b", "key-a"])
			f.commit(
				f.preview(plan, {
					checkpoint: checkpoint([key === "key-a" ? a : b], { progressKey: key, advanced: false }),
				}),
			);
		assert.equal(f.gate().progress?.stalled, true);
		assert.equal(f.gate().gate, "blocked");
		assert.throws(
			() =>
				f.preview(plan, {
					dispatch: { childId: "run-new1", slot: "worker", task: "Retry", state: "running", taskMode: "evidence" },
				}),
			(error: { reason?: string }) => error.reason === "run_plan_no_progress",
		);
		assert.throws(
			() => f.preview(plan, { report: { content: "Done", deliveryStatus: "awaiting_acceptance" } }),
			(error: { reason?: string }) => error.reason === "run_plan_no_progress",
		);
		// Top-level advanced-only (no checkpoint) never resets.
		f.commit(f.preview(plan, { progressKey: "key-c", advanced: true }));
		assert.equal(f.gate().progress?.stalled, true);
		// Checkpoint advanced without progressKey also never resets.
		f.commit(f.preview(plan, { checkpoint: checkpoint([fresh], { advanced: true }) }));
		assert.equal(f.gate().progress?.stalled, true);
		// Advanced with old digest does not reset.
		f.commit(f.preview(plan, { checkpoint: checkpoint([a], { progressKey: "key-a", advanced: true }) }));
		assert.equal(f.gate().progress?.stalled, true);
		// Pause/resume does not reset.
		f.commit(f.preview(plan, { cursor: { state: "paused" } }));
		f.commit(f.preview(plan, { cursor: { state: "in_progress" } }));
		assert.equal(f.gate().progress?.stalled, true);
		// Real new verified file evidence resets the streak.
		f.commit(f.preview(plan, { checkpoint: checkpoint([fresh], { progressKey: "key-a", advanced: true }) }));
		assert.equal(f.gate().progress?.stalled, false);
		assert.equal(f.gate().gate, "ready");
		f.commit(
			f.preview(plan, {
				dispatch: { childId: "run-new2", slot: "worker", task: "Proceed", state: "running", taskMode: "evidence" },
			}),
		);
	});
});

test("multiPlan init shares budgetId and identical budget; historical inactive plans do not require multiPlan; sibling change conflicts recheck", async () => {
	await withRepo({ text: planText({ second: true }), budget: { maxRunning: 5, maxDispatches: 3 } }, async (f) => {
		f.commit(f.preview(plan, undefined, { budgetId: "shared-budget" }));
		assert.throws(
			() => f.preview(second, undefined, { budgetId: "shared-budget" }),
			(error: { reason?: string }) => error.reason === "run_plan_multi_plan_unauthorized",
		);
		assert.throws(
			() => f.preview(second, undefined, { multiPlan: true }),
			(error: { reason?: string }) => error.reason === "run_plan_budget_conflict",
		);
		assert.throws(
			() => f.preview(second, undefined, { multiPlan: true, budgetId: "other-budget" }),
			(error: { reason?: string }) => error.reason === "run_plan_budget_conflict",
		);
		assert.throws(
			() =>
				f.previewWith(second, undefined, {
					init: { multiPlan: true, budgetId: "shared-budget" },
					budget: { maxRunning: 5, maxDispatches: 5 },
				}),
			(error: { reason?: string }) => error.reason === "run_plan_budget_conflict",
		);
		f.commit(f.preview(second, undefined, { multiPlan: true, budgetId: "shared-budget" }));
		const reserve = (planKey: string, childId: string) =>
			f.commit(
				f.preview(planKey, {
					dispatch: { childId, slot: "worker", task: "Shared work", state: "running" },
				}),
			);
		reserve(plan, "w1");
		reserve(plan, "w2");
		reserve(second, "w3");
		assert.throws(
			() => reserve(second, "w4"),
			(error: { reason?: string }) => error.reason === "run_plan_budget_exceeded",
		);
		// Sibling RUN-STATE change after preview makes recheck fail (CONFLICT).
		const pending = f.preview(second, { cursor: { state: "in_progress" } });
		assert.ok(pending.recheck(0));
		const sibling = f.state(plan);
		sibling.sibling_probe = true;
		f.writeState(plan, sibling);
		assert.equal(pending.recheck(0), false);
	});
	// Historical terminal plans (incomplete report / awaiting_acceptance) are inactive.
	await withRepo({ text: planText({ second: true }), budget: { maxRunning: 5, maxDispatches: 4 } }, async (f) => {
		f.commit(f.preview(plan, undefined, { budgetId: "old-budget" }));
		f.commit(f.preview(plan, { report: { content: "Historical incomplete", deliveryStatus: "incomplete" } }));
		assert.equal(runStateActive(f.state()), false);
		f.commit(f.preview(second, undefined, {}));
	});
	await withRepo({ text: planText({ second: true }), budget: { maxRunning: 5, maxDispatches: 2 } }, async (f) => {
		f.commit(f.preview(plan, undefined, { budgetId: "old-await" }));
		// Inactive historical rows are excluded from aggregate budget accounting.
		f.commit(
			f.preview(plan, {
				dispatch: { childId: "w1", slot: "worker", task: "Historical", state: "running" },
			}),
		);
		f.commit(f.preview(plan, { dispatch: { childId: "w1", state: "abandoned" } }));
		f.commit(
			f.preview(plan, {
				dispatch: { childId: "w2", slot: "worker", task: "Historical 2", state: "running" },
			}),
		);
		f.commit(f.preview(plan, { dispatch: { childId: "w2", state: "abandoned" } }));
		const state = f.state(plan);
		(state.delivery as Row).status = "awaiting_acceptance";
		f.writeState(plan, state);
		assert.equal(runStateActive(state), false);
		f.commit(f.preview(second, undefined, { budgetId: "old-await" }));
		// second shares the budgetId, but inactive plan rows must not count.
		f.commit(f.preview(second, { dispatch: { childId: "s1", slot: "worker", task: "S1", state: "running" } }));
		f.commit(f.preview(second, { dispatch: { childId: "s2", slot: "worker", task: "S2", state: "running" } }));
		assert.throws(
			() => f.preview(second, { dispatch: { childId: "s3", slot: "worker", task: "S3", state: "running" } }),
			(error: { reason?: string }) => error.reason === "run_plan_budget_exceeded",
		);
	});
});

test("restart without ticket: running -> unknown -> host-confirmed abandoned/failed recoverable without redispatch", async () => {
	await withRepo({ budget: { maxRunning: 4, maxDispatches: 6 } }, async (f) => {
		f.commit(f.preview());
		f.commit(
			f.preview(plan, {
				dispatch: { childId: "run-u001", slot: "worker", task: "Lost job", state: "running", taskMode: "evidence" },
			}),
		);
		f.resetBind();
		f.commit(f.preview(plan, { dispatch: { childId: "run-u001", state: "unknown" } }));
		assert.equal((f.state().dispatches as Row[])[0].state, "unknown");
		assert.partialDeepStrictEqual(f.gate(), {
			nextAction: "reconcile",
			resume: { openDispatches: [{ childId: "run-u001", slot: "worker", state: "unknown" }] },
		});
		assert.throws(
			() => f.preview(plan, { reconcile: { dispatchId: "run-u001", state: "settled", reason: "claim" } }),
			(error: { reason?: string }) => error.reason === "run_plan_reconcile_denied",
		);
		f.commit(
			f.preview(plan, { reconcile: { dispatchId: "run-u001", state: "abandoned", reason: "host confirmed lost" } }),
		);
		const rows = f.state().dispatches as Row[];
		assert.equal(rows.length, 1);
		assert.equal(rows[0].state, "abandoned");
		assert.throws(() =>
			f.bind.start({
				label: "run-plan:01-01:run-u001",
				sessionId: "s",
				generation: 1,
				role: "worker",
				task: "Lost job",
				alias: "worker-u001",
			}),
		);
	});
});

test("end-to-end old adapter acceptance: shared budget + multiPlan, rebind retains unaffected evidence/report/budget, negative outcome is honest", async () => {
	await withRepo({ text: planText({ second: true }), budget: { maxRunning: 5, maxDispatches: 12 } }, async (f) => {
		f.commit(f.preview(plan, undefined, { budgetId: "e2e-shared", multiPlan: true }));
		f.commit(f.preview(second, undefined, { budgetId: "e2e-shared", multiPlan: true }));
		// Second plan delivers a negative outcome honestly with real evidence + independent fresh reviewer.
		const n1 = f.writeWork("n1.txt", "negative evidence");
		f.managedSettle(second, "run-nw01", "Second plan work", { slot: "worker", criterionIds: ["C1"] });
		f.commit(f.preview(second, { checkpoint: checkpoint([n1]) }));
		f.managedSettle(second, "run-nrev1", "Second plan review", {
			slot: "reviewer",
			criterionIds: ["C1"],
			reviewOf: "run-nw01",
			reviewVerdict: "pass",
		});
		f.commit(
			f.preview(second, {
				delivery: {
					conditions: [
						{ id: "C1", status: "pass", outcome: "negative", evidence: [n1], reviewerDispatchId: "run-nrev1" },
					],
					reviewerDispatchId: "run-nrev1",
				},
				report: { content: "Negative outcome delivered honestly", deliveryStatus: "awaiting_acceptance" },
			}),
		);
		const secondState = f.state(second);
		const delivery = secondState.delivery as Row;
		assert.equal(delivery.status, "awaiting_acceptance");
		assert.equal((delivery.conditions as Row[])[0].outcome, "negative");
		assert.doesNotMatch(JSON.stringify(secondState), /acceptance"\s*:\s*true/i);
		// Incomplete/partial conditions cannot enter awaiting_acceptance.
		assert.throws(
			() =>
				f.preview(second, {
					delivery: {
						conditions: [
							{
								id: "C1",
								status: "pass",
								outcome: "inconclusive",
								evidence: [n1],
								reviewerDispatchId: "run-nrev1",
							},
						],
					},
					report: { content: "Inconclusive is not accepted", deliveryStatus: "awaiting_acceptance" },
				}),
			(error: { reason?: string }) => error.reason === "run_plan_condition_unmet",
		);
		const c1 = f.writeWork("c1.txt", "C1 evidence");
		const c2 = f.writeWork("c2.txt", "C2 evidence");
		f.managedSettle(plan, "run-wc01", "Check C1", { slot: "worker", criterionIds: ["C1"] });
		f.commit(f.preview(plan, { checkpoint: checkpoint([c1], { criterion: "C1" }) }));
		f.managedSettle(plan, "run-wc02", "Check C2", { slot: "worker", criterionIds: ["C2"] });
		f.commit(f.preview(plan, { checkpoint: checkpoint([c2], { criterion: "C2" }) }));
		f.managedSettle(plan, "run-rev01", "Independent review", {
			slot: "reviewer",
			criterionIds: ["C1", "C2"],
			reviewOf: ["run-wc01", "run-wc02"],
			reviewVerdict: "pass",
		});
		f.commit(
			f.preview(plan, {
				delivery: {
					conditions: [
						{ id: "C1", status: "pass", outcome: "positive", evidence: [c1], reviewerDispatchId: "run-rev01" },
						{ id: "C2", status: "pass", outcome: "positive", evidence: [c2], reviewerDispatchId: "run-rev01" },
					],
					reviewerDispatchId: "run-rev01",
				},
				report: { content: "E2E initial report", deliveryStatus: "awaiting_acceptance" },
			}),
		);
		assert.equal((f.state(plan).delivery as Row).status, "awaiting_acceptance");
		writeFileSync(f.file, planText({ second: true, c2: "repeat revised" }));
		f.approveRevision(plan);
		f.commit(f.preview(plan, { rebind: { reason: "revise C2", affectedCriteria: ["C2"] } }));
		let state = f.state(plan);
		assert.equal((state.delivery as Row).status, "in_progress");
		assert.deepEqual((state.delivery as Row).conditions, []);
		assert.equal((state.delivery_history as Row[])[0].report_content, "E2E initial report\n");
		assert.equal(readFileSync(f.reportFile(plan), "utf8"), "E2E initial report\n");
		const rows = state.dispatches as Row[];
		assert.equal(rows.length, 3);
		assert.equal(rows.find((r) => r.child_id === "run-wc01")?.stale, undefined);
		assert.equal(rows.find((r) => r.child_id === "run-wc02")?.stale, true);
		assert.equal(rows.find((r) => r.child_id === "run-rev01")?.stale, true);
		const cps = state.checkpoints as Row[];
		assert.equal(cps.find((c) => c.criterion === "C1")?.stale, undefined);
		assert.equal(cps.find((c) => c.criterion === "C2")?.stale, true);
		// Shared budget is not reset by rebind.
		assert.throws(
			() =>
				f.previewWith(
					plan,
					{
						dispatch: {
							childId: "run-extra",
							slot: "worker",
							task: "Extra",
							state: "running",
							taskMode: "evidence",
						},
					},
					{ budget: { maxRunning: 5, maxDispatches: 3 } },
				),
			(error: { reason?: string }) => error.reason === "run_plan_budget_exceeded",
		);
		// Re-review C2 with current-revision evidence while retaining C1 evidence.
		const c2new = f.writeWork("c2-new.txt", "revised C2 evidence");
		f.managedSettle(plan, "run-wc03", "Recheck C2", { slot: "worker", criterionIds: ["C2"] });
		f.commit(f.preview(plan, { checkpoint: checkpoint([c1, c2new], { criterion: "C2" }) }));
		f.managedSettle(plan, "run-rev02", "Second independent review", {
			slot: "reviewer",
			criterionIds: ["C1", "C2"],
			reviewOf: ["run-wc01", "run-wc03"],
			reviewVerdict: "pass",
		});
		f.commit(
			f.preview(plan, {
				delivery: {
					conditions: [
						{ id: "C1", status: "pass", outcome: "positive", evidence: [c1], reviewerDispatchId: "run-rev02" },
						{ id: "C2", status: "pass", outcome: "positive", evidence: [c2new], reviewerDispatchId: "run-rev02" },
					],
					reviewerDispatchId: "run-rev02",
				},
				report: { content: "E2E revised report", deliveryStatus: "awaiting_acceptance" },
			}),
		);
		state = f.state(plan);
		assert.equal((state.delivery as Row).status, "awaiting_acceptance");
		assert.equal((state.delivery_history as Row[]).length, 1);
	});
});
