import { inputDigest, isPlainObject, validateNoForbiddenKeys } from "./contract.ts";
import { expectSave } from "./repository-content-plan.ts";
import type { RepositoryDispatch } from "./repository-dispatch.ts";
import { type Row, record } from "./repository-plan.ts";
import { briefFields, previewBrief } from "./repository-run-brief.ts";
import { runPlanFields as patchFields, runProgressStatus, updateRun } from "./repository-run-patch.ts";
import { planFields } from "./repository-run-projection.ts";
import {
	activeOtherStates,
	aggregateBudgetRows,
	compareRun,
	otherRunStates,
	resolveRun,
	runKey,
	runStateActive,
} from "./repository-run-source.ts";
export const runPlanFields = {
	...patchFields,
	...briefFields,
	budgetId: { type: "string", maxLength: 128 },
	multiPlan: { type: "boolean" },
};
export const runPlanOps = ["run_plan_init", "run_plan_update", "run_plan_brief"];

function siblingSummary(base: string, key: string, allowRoot: (dir: string) => boolean) {
	const entries = otherRunStates(base, key, allowRoot)
		.map((other) => ({
			key: other.key,
			phase: other.phase,
			active: runStateActive(other.data),
			budget_id: typeof record(other.data).budget_id === "string" ? record(other.data).budget_id : null,
			multi_plan: record(other.data).multi_plan === true,
			budget_digest: typeof record(other.data).budget_digest === "string" ? record(other.data).budget_digest : null,
			state_hash: inputDigest(other.data),
		}))
		.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.phase < b.phase ? -1 : a.phase > b.phase ? 1 : 0));
	return { entries, digest: inputDigest(entries) };
}

export function runPlanGate(base: string, plan: unknown, allowRoot?: (dir: string) => boolean) {
	const planKey = runKey(plan);
	const source = resolveRun(base, planKey, allowRoot);
	const {
		phase,
		phaseDir,
		planFile,
		planSha256,
		planSectionSha256,
		planSection,
		specialist,
		data,
		errors,
		warnings,
		runDir,
		report,
		reportPath,
	} = source;
	const { gate, drift } = compareRun(source);
	const checks = Array.isArray(data?.checkpoints) ? data.checkpoints : [];
	const last = checks.findLast((c) => record(c).valid === true && record(c).stale !== true);
	const cur = record(data?.cursor),
		d = record(data?.delivery);
	const progressStatus = runProgressStatus(data);
	const paused = cur.state === "paused";
	const viewGate = gate === "ready" && progressStatus.stalled ? "blocked" : gate;
	const short = (v: unknown, max = 300) =>
		typeof v === "string" ? v.replace(/\s+/gu, " ").trim().slice(0, max) : null;
	const fields = planFields(source.sectionText);
	const dispatches = Array.isArray(data?.dispatches) ? data.dispatches : [];
	const open = dispatches
		.map(record)
		.filter((r) => r.stale !== true && (r.state === "running" || r.state === "unknown"));
	const conditions = Array.isArray(d.conditions) ? d.conditions.map(record) : [];
	const pendingCriteria = planSection.criteria.filter(
		({ id }) =>
			!conditions.some(
				(c) =>
					c.id === id &&
					c.stale !== true &&
					c.status === "pass" &&
					c.outcome !== "inconclusive" &&
					Array.isArray(c.evidence) &&
					c.evidence.length,
			),
	);
	function nextAction() {
		if (viewGate === "blocked") return "blocked";
		if (viewGate === "needs_init") return "initialize";
		if (open.some((row) => row.state === "unknown")) return "reconcile";
		if (open.length) return "inspect_receipts";
		if (paused) return "paused";
		if (cur.state === "blocked" || d.status !== "in_progress") return "stop";
		return "continue";
	}
	const progress = {
		cursor: { kind: short(cur.kind), id: short(cur.id), state: short(cur.state) },
		delivery: { status: short(d.status), report: short(d.report) },
		dispatchCount: dispatches.length,
		checkpointCount: checks.length,
		paused,
		stalled: progressStatus.stalled,
	};
	return {
		schemaVersion: 1,
		kind: "run_plan_gate",
		readOnly: true,
		planKey,
		gate: viewGate,
		mode: source.free ? "free" : "standard",
		versionBinding: source.versionBinding,
		nextAction: nextAction(),
		ok: viewGate === "ready",
		blocking: viewGate === "blocked",
		errors,
		warnings: [
			...warnings,
			...(paused ? ["run_plan_paused"] : []),
			...(progressStatus.stalled ? ["run_plan_no_progress_pause_required"] : []),
		],
		paused,
		progress: progressStatus,
		phase,
		phaseDir: `PhysGo/${phaseDir}`,
		planFile: `PhysGo/${planFile}`,
		planSha256,
		planSectionSha256,
		planSection: {
			id: planKey,
			title: short(planSection.title, 200),
			goal: short(fields.get("大目标")),
			target: short(fields.get("小目标")),
			workPath: short(fields.get("工作路径")),
			method: short(fields.get("方法")),
			soloEligible: planSection.soloSmallTask && planSection.criteria.length > 0 && !dispatches.length,
			criteria: planSection.criteria.slice(0, 50).map((c) => ({ id: c.id, text: short(c.text) })),
		},
		specialist: {
			...specialist,
			items: specialist.items.map((i) => ({
				kind: i.kind,
				path: i.path,
				approved: i.approved,
				approvalErrors: i.approval_errors.slice(0, 5),
			})),
		},
		runDir: `PhysGo/${runDir}`,
		runReport: report !== null ? `PhysGo/${reportPath}` : null,
		runState: data
			? {
					exists: true,
					corrupt: !!data._corrupt,
					planKey: short(data.plan_key),
					createdAt: short(data.created_at),
					...progress,
				}
			: { exists: source.state !== null, corrupt: source.state !== null },
		drift,
		resume: data
			? {
					...progress,
					budgetId: short(data.budget_id),
					pendingCriteria: pendingCriteria.map((c) => c.id),
					openDispatches: open.map((row) => ({
						childId: short(row.child_id),
						slot: short(row.slot),
						state: short(row.state),
					})),
					lastValidCheckpoint: last
						? {
								at: short(last.at),
								valid: true,
								evidence: Array.isArray(last.evidence)
									? last.evidence
											.slice(0, 8)
											.map((e: unknown) => (typeof e === "string" ? e.slice(0, 500) : null))
									: [],
								evidenceCount: Array.isArray(last.evidence) ? last.evidence.length : 0,
							}
						: null,
				}
			: null,
		git: { available: false, head: null, dirty: null },
		authorizationNotice:
			"Run-plan gate is read-only: it does not dispatch subagents, advance cursor/dispatches, or grant execution authorization. RUN-STATE init is a separate explicit human-confirmed owner write.",
	};
}

export function previewRunPlan(
	base: string,
	input: Row,
	timestamp: string,
	allowRoot: (p: string) => boolean,
	budget?: unknown,
	bind?: RepositoryDispatch,
) {
	if (input.op === "run_plan_brief") return previewBrief(base, input, timestamp, allowRoot);
	const init = input.op === "run_plan_init";
	expectSave(
		validateNoForbiddenKeys(input).ok &&
			(init || input.op === "run_plan_update") &&
			Object.keys(input).every(
				(k) =>
					k === "op" ||
					k === "plan" ||
					(!init && k === "runPlanPatch") ||
					k === "budgetId" ||
					(init && k === "multiPlan"),
			),
		"Invalid plan operation",
		"INVALID_INPUT",
	);
	if (input.budgetId !== undefined)
		expectSave(
			typeof input.budgetId === "string" &&
				input.budgetId.trim().length > 0 &&
				input.budgetId.length <= 128 &&
				!/[\p{Cc}\p{Cs}\p{Cf}\p{Zl}\p{Zp}]/u.test(input.budgetId),
			"Invalid budgetId",
			"INVALID_INPUT",
		);
	if (init) expectSave(input.multiPlan === undefined || typeof input.multiPlan === "boolean", "Invalid multiPlan");
	const key = runKey(input.plan);
	const src = resolveRun(base, key, allowRoot);
	const { gate } = compareRun(src);
	const reboot = !init && isPlainObject(input.runPlanPatch) && input.runPlanPatch.rebind !== undefined;
	expectSave(
		gate === (init ? "needs_init" : "ready") || (!init && gate === "blocked" && reboot),
		"Recheck run_plan. Existing, missing, invalid or drifted state.",
		"run_plan_blocked",
	);
	const { phase, stateHash, planSha256, planSectionSha256, specialist, statePath, reportPath } = src;
	if (init) {
		if (budget !== undefined) expectSave(isPlainObject(budget), "Invalid runPlanBudget", "INVALID_CONFIG");
		const activeOthers = activeOtherStates(base, key, allowRoot);
		if (input.multiPlan === true)
			expectSave(input.budgetId !== undefined, "multiPlan requires a shared budgetId", "run_plan_budget_conflict");
		expectSave(
			!activeOthers.length || input.multiPlan === true,
			"Multiple plans require explicit multiPlan authorization",
			"run_plan_multi_plan_unauthorized",
		);
		if (activeOthers.length && input.multiPlan === true) {
			const shared = input.budgetId!.trim();
			expectSave(
				activeOthers.every((other) => record(other.data).budget_id === shared),
				"multiPlan requires active plans to share the same budgetId",
				"run_plan_budget_conflict",
			);
			const digest = inputDigest(budget ?? null);
			expectSave(
				activeOthers.every((other) => record(other.data).budget_digest === digest),
				"Shared multiPlan runs require an identical budget",
				"run_plan_budget_conflict",
			);
		}
	} else if (
		input.budgetId !== undefined &&
		isPlainObject(input.runPlanPatch) &&
		input.runPlanPatch.budgetId !== undefined
	) {
		expectSave(input.budgetId === input.runPlanPatch.budgetId, "Conflicting budgetId");
	}
	const siblings = siblingSummary(base, key, allowRoot);
	const update = init
		? undefined
		: updateRun(src, input.runPlanPatch, budget, bind, {
				base,
				allowRoot,
				timestamp,
				...(input.budgetId !== undefined ? { budgetId: input.budgetId } : {}),
			});
	const state = update?.state ?? {
		schema_version: 1,
		plan_key: key,
		phase,
		created_at: timestamp,
		baseline: {
			plan_file: `PhysGo/${src.planFile}`,
			plan_sha256: planSha256,
			plan_section_sha256: planSectionSha256,
			specialist,
			criteria: src.planSection.criteria.map((c) => ({ id: c.id, text: c.text })),
			source_hash: src.hash,
			revision: 0,
			git_head: null,
			git_dirty: null,
		},
		revision: 0,
		cursor: { kind: specialist.kind === "none" ? "plan" : specialist.kind, id: null, state: "not_started" },
		dispatches: [],
		checkpoints: [],
		delivery: { status: "in_progress", report: null },
		...(input.budgetId !== undefined ? { budget_id: input.budgetId.trim() } : {}),
		budget_digest: inputDigest(budget ?? null),
		...(input.multiPlan === true ? { multi_plan: true } : {}),
	};
	const after = `${JSON.stringify(state, null, 2)}\n`;
	expectSave(Buffer.byteLength(after) <= 4 * 1024 * 1024, "Oversized run state");
	const edits = [
		...(update?.report !== undefined ? [{ file: reportPath, before: src.report, after: update.report }] : []),
		{ file: statePath, before: src.state, after },
	];
	const stateRows = Array.isArray(record(state).dispatches) ? (record(state).dispatches as Row[]) : [];
	const aggregateDigest = inputDigest(aggregateBudgetRows(base, key, state, stateRows, allowRoot));
	const multiPlanSummary = {
		requested: input.multiPlan === true,
		budgetId: typeof record(state).budget_id === "string" ? record(state).budget_id : null,
		activeKeys: siblings.entries.filter((entry) => entry.active).map((entry) => entry.key),
		authorized:
			!siblings.entries.some((entry) => entry.active) ||
			record(state).multi_plan === true ||
			siblings.entries.some((entry) => entry.active && entry.multi_plan),
	};
	const digest = inputDigest({
		source: src.hash,
		input,
		edits,
		budget: budget ?? null,
		otherRunStates: siblings.digest,
		aggregateBudget: aggregateDigest,
		multiPlan: multiPlanSummary,
	});
	const recheck = (written: number) => {
		try {
			const current = resolveRun(base, key, allowRoot);
			const currentSiblings = siblingSummary(base, key, allowRoot);
			return (
				current.hash === src.hash &&
				currentSiblings.digest === siblings.digest &&
				(!bind || bind.checkPolicy(budget)) &&
				(!update?.guard || update.guard.valid()) &&
				current.state === (written === edits.length ? after : src.state) &&
				current.report === (written > 0 && update?.report !== undefined ? update.report : src.report)
			);
		} catch {
			return false;
		}
	};
	const label = update?.guard?.label;
	const rebinding = !init && isPlainObject(input.runPlanPatch) && input.runPlanPatch.rebind !== undefined;
	const lines = [
		`${String(input.op)} · ${key}`,
		...edits.map((e) => `PhysGo/${e.file}`),
		`PLAN SHA-256 ${planSha256}`,
		...(init
			? [
					"仅初始化记录，请核对批准的计划和范围。执行仍须授权。",
					"Budget · " + JSON.stringify(budget ?? null),
					...(src.versionBinding === "unrecorded" ? ["未登记计划版本，请核对批准依据。"] : []),
				]
			: []),
		...(rebinding
			? [
					`PLAN section SHA-256 ${planSectionSha256}`,
					"Rebind approval is bound to the repository plan_hash and requires explicit workflow_apply user confirmation of this revised PLAN.",
				]
			: []),
		JSON.stringify(init ? state : input.runPlanPatch, null, 2),
		...(update?.guard?.submission ? [update.guard.submission] : []),
		...(label
			? [
					"Read-only child reservation: " +
						label +
						". A new reservation permits one matching clean evidence task in this session.",
				]
			: []),
		"This records execution progress only. No phase acceptance, closure or dirty clearing.",
	];
	expectSave(Buffer.byteLength(lines.join("\n")) < 60000, "Run preview too large");
	return {
		digest,
		stateHash,
		recheck,
		edits,
		lines,
		title: init ? "Initialize this plan's run record?" : "Update this plan's run record?",
		arm: update?.guard?.arm,
		result: {
			ok: true,
			plan_key: key,
			run_dir: `PhysGo/${src.runDir}`,
			...(init ? { run_state: state, budget: budget ?? null } : { state }),
			report: update?.report !== undefined ? `PhysGo/${reportPath}` : null,
			warnings: update?.warnings ?? [],
			...(label ? { label } : {}),
			acceptanceChanged: false,
		},
	};
}
