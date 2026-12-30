import { join } from "node:path";
import { existsSync, lstatSync, readFileSync } from "../engine/files.ts";
import { sha256Hex } from "../engine/storage/index.ts";
import { canonicalJson, isPlainObject, validateNoForbiddenKeys } from "./contract.ts";
import { expectSave } from "./repository-content-plan.ts";
import { checkBudget, type RepositoryDispatch } from "./repository-dispatch.ts";
import { type Row, record } from "./repository-plan.ts";
import {
	aggregateBudgetRows,
	assertRunGroupAuthorization,
	compareRun,
	type resolveRun,
} from "./repository-run-source.ts";

const dispatchFields = [
	"childId",
	"slot",
	"task",
	"state",
	"briefId",
	"purpose",
	"role",
	"taskMode",
	"dispatchMode",
	"reusedExisting",
	"agentId",
	"dispatchReason",
	"constraintBasis",
	"reviewMode",
	"milestoneRisk",
	"isolationLevel",
	"leakRisk",
	"usage",
	"criterion",
	"criterionIds",
	"criterion_ids",
	"reviewOf",
	"review_of",
	"reviewVerdict",
	"review_verdict",
];
const kinds = ["plan", "code", "derivation", "mixed"];
const cursorStates = ["not_started", "in_progress", "review_pending", "done", "blocked", "paused"];
const deliveries = ["in_progress", "awaiting_acceptance", "incomplete", "blocked", "partial"];
const conditionStatuses = ["pass", "fail", "uncovered", "waived"];
const conditionOutcomes = ["positive", "negative", "inconclusive"];
const reviewVerdicts = ["pass", "fail", "uncovered", "waived", "inconclusive"];
const enums: Record<string, string[]> = {
	state: ["running", "settled", "failed", "abandoned", "unknown"],
	role: ["worker", "thinker", "reviewer"],
	purpose: ["execute", "blind", "audit", "evidence"],
	task_mode: ["artifact", "evidence"],
	dispatch_mode: ["fresh", "fork", "continue"],
	review_mode: ["new", "self", "reuse"],
	milestone_risk: ["high", "low"],
	isolation_level: ["standard", "fresh_context", "blind_projection_only", "read_only"],
	leak_risk: ["low", "medium", "high"],
	fresh_or_continue: ["fresh", "continue"],
};
const conditionSchema = {
	type: "object",
	additionalProperties: false,
	required: ["id", "status", "evidence"],
	properties: {
		id: { type: "string", maxLength: 120 },
		status: { enum: conditionStatuses },
		outcome: { enum: conditionOutcomes },
		evidence: { type: "array", maxItems: 50, items: { type: "string", maxLength: 500 } },
		reviewerDispatchId: { type: "string", maxLength: 120 },
	},
};
export const runPlanFields = {
	runPlanPatch: {
		type: "object",
		additionalProperties: false,
		minProperties: 1,
		properties: {
			cursor: {
				type: "object",
				additionalProperties: false,
				properties: {
					kind: { enum: kinds },
					state: { enum: cursorStates },
					id: { type: ["string", "null"], maxLength: 120 },
				},
			},
			dispatch: {
				type: "object",
				additionalProperties: false,
				required: ["childId"],
				properties: Object.fromEntries(
					dispatchFields.map((k) => {
						if (k === "usage") return [k, { type: "object" }];
						if (k === "reusedExisting") return [k, { type: "boolean" }];
						if (k === "criterionIds" || k === "criterion_ids")
							return [
								k,
								{
									type: "array",
									maxItems: 50,
									items: { type: "string", maxLength: 120 },
								},
							];
						if (k === "reviewOf" || k === "review_of")
							return [
								k,
								{
									oneOf: [
										{ type: "string", maxLength: 120 },
										{
											type: "array",
											maxItems: 50,
											items: { type: "string", maxLength: 120 },
										},
									],
								},
							];
						if (k === "reviewVerdict" || k === "review_verdict")
							return [k, { type: "string", enum: reviewVerdicts }];
						return [k, { type: "string", maxLength: 600 }];
					}),
				),
			},
			checkpoint: {
				type: "object",
				additionalProperties: false,
				required: ["valid", "evidence"],
				properties: {
					valid: { type: "boolean" },
					evidence: { type: "array", maxItems: 50, items: { type: "string", maxLength: 500 } },
					at: { type: "string", maxLength: 80 },
					progressKey: { type: "string", maxLength: 200 },
					advanced: { type: "boolean" },
					criterion: { type: "string", maxLength: 120 },
					criteria: {
						type: "array",
						maxItems: 50,
						items: { type: "string", maxLength: 120 },
					},
				},
			},
			delivery: {
				type: "object",
				additionalProperties: false,
				properties: {
					status: { enum: deliveries },
					report: { type: ["string", "null"] },
					conditions: { type: "array", maxItems: 100, items: conditionSchema },
					reviewerDispatchId: { type: "string", maxLength: 120 },
				},
			},
			report: {
				type: "object",
				additionalProperties: false,
				required: ["content"],
				properties: { content: { type: "string", maxLength: 200000 }, deliveryStatus: { enum: deliveries } },
			},
			rebind: {
				type: "object",
				additionalProperties: false,
				required: ["reason"],
				properties: {
					reason: { type: "string", maxLength: 600 },
					planSectionSha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
					affectedCriteria: {
						type: "array",
						maxItems: 100,
						items: { type: "string", maxLength: 120 },
					},
					affectedPaths: {
						type: "array",
						maxItems: 200,
						items: { type: "string", maxLength: 1024 },
					},
					affectedDispatchIds: {
						type: "array",
						maxItems: 200,
						items: { type: "string", maxLength: 120 },
					},
				},
			},
			reconcile: {
				type: "object",
				additionalProperties: false,
				required: ["dispatchId", "state", "reason"],
				properties: {
					dispatchId: { type: "string", maxLength: 120 },
					state: { enum: ["settled", "failed", "abandoned"] },
					evidence: { type: ["string", "array"] },
					reason: { type: "string", maxLength: 600 },
				},
			},
			progressKey: { type: "string", maxLength: 200 },
			advanced: { type: "boolean" },
			budgetId: { type: "string", maxLength: 128 },
			reviewerDispatchId: { type: "string", maxLength: 120 },
		},
	},
};
function check(value: unknown, message = "Invalid run-plan patch", code = "INVALID_INPUT"): asserts value {
	expectSave(value, message, code);
}
function closed(input: unknown, allowed: string[]): asserts input is Row {
	check(isPlainObject(input) && Object.keys(input).length && Object.keys(input).every((k) => allowed.includes(k)));
}
function line(input: unknown, max = 600) {
	check(
		typeof input === "string" &&
			input.length <= max &&
			input.trim() &&
			!/[\p{Cc}\p{Cs}\p{Cf}\p{Zl}\p{Zp}]/u.test(input),
	);
	return input.trim();
}
function optionalLine(input: unknown, max = 600) {
	if (input === undefined) return undefined;
	return line(input, max);
}
function stringArray(input: unknown, maxItems: number, maxLen: number) {
	check(Array.isArray(input) && input.length <= maxItems);
	return input.map((v) => line(v, maxLen));
}
function normalizeConditions(input: unknown) {
	check(Array.isArray(input) && input.length <= 100);
	const seen = new Set<string>();
	return input.map((raw) => {
		closed(raw, ["id", "status", "outcome", "evidence", "reviewerDispatchId"]);
		const id = line(raw.id, 120);
		check(!seen.has(id), "Duplicate delivery condition");
		seen.add(id);
		check(typeof raw.status === "string" && conditionStatuses.includes(raw.status));
		check(Array.isArray(raw.evidence) && raw.evidence.length <= 50);
		const evidence = raw.evidence.map((v) => line(v, 500));
		const out: Row = { id, status: raw.status, evidence };
		if (raw.outcome !== undefined) {
			check(typeof raw.outcome === "string" && conditionOutcomes.includes(raw.outcome));
			out.outcome = raw.outcome;
		}
		if (raw.reviewerDispatchId !== undefined) out.reviewerDispatchId = line(raw.reviewerDispatchId, 120);
		return out;
	});
}
function normalizeRebind(raw: unknown) {
	closed(raw, ["reason", "planSectionSha256", "affectedCriteria", "affectedPaths", "affectedDispatchIds"]);
	const scope = (value: unknown, field: string, maxItems: number, maxLen: number) => {
		if (value === undefined) return undefined;
		check(Array.isArray(value) && value.length > 0 && value.length <= maxItems, `${field} must be a non-empty scope`);
		const items = stringArray(value, maxItems, maxLen);
		check(new Set(items).size === items.length, `${field} must not contain duplicates`);
		return items;
	};
	let planSectionSha256: string | undefined;
	if (raw.planSectionSha256 !== undefined) {
		expectSave(
			typeof raw.planSectionSha256 === "string" && /^[0-9a-f]{64}$/.test(raw.planSectionSha256),
			"Invalid planSectionSha256",
			"INVALID_INPUT",
		);
		planSectionSha256 = raw.planSectionSha256;
	}
	return {
		reason: line(raw.reason, 600),
		planSectionSha256,
		affectedCriteria: scope(raw.affectedCriteria, "affectedCriteria", 100, 120),
		affectedPaths: scope(raw.affectedPaths, "affectedPaths", 200, 1024),
		affectedDispatchIds: scope(raw.affectedDispatchIds, "affectedDispatchIds", 200, 120),
	};
}
function normalizeReconcile(raw: unknown) {
	closed(raw, ["dispatchId", "state", "evidence", "reason"]);
	check(["settled", "failed", "abandoned"].includes(String(raw.state)));
	const evidence =
		raw.evidence === undefined
			? []
			: typeof raw.evidence === "string"
				? [line(raw.evidence, 500)]
				: stringArray(raw.evidence, 50, 500);
	return {
		dispatchId: line(raw.dispatchId, 120),
		state: raw.state as "settled" | "failed" | "abandoned",
		evidence,
		reason: line(raw.reason, 600),
	};
}
function validateDispatch(row: Row) {
	check(line(row.child_id) && line(row.slot) && line(row.task) && typeof row.state === "string");
	for (const [key, values] of Object.entries(enums))
		if (row[key] !== undefined) check(typeof row[key] === "string" && values.includes(row[key]));
	if (row.role !== undefined) check(row.role === row.slot);
	if (row.reused_existing !== undefined) check(typeof row.reused_existing === "boolean");
	if (row.agent_id !== undefined || row.reused_existing === true) line(row.agent_id);
	if (row.brief_id !== undefined) check(/^[A-Za-z0-9_-]{8,64}$/.test(line(row.brief_id)));
	if (row.dispatch_mode !== undefined && row.fresh_or_continue !== undefined)
		check(row.dispatch_mode === row.fresh_or_continue);
	if (row.usage !== undefined) check(isPlainObject(row.usage));
	if (row.criterion !== undefined) line(row.criterion, 120);
	if (row.criterion_ids !== undefined) {
		check(
			Array.isArray(row.criterion_ids) &&
				row.criterion_ids.length <= 50 &&
				row.criterion_ids.every((v) => typeof v === "string" && !!line(v, 120)),
		);
	}
	if (row.review_of !== undefined) {
		const valid =
			typeof row.review_of === "string"
				? !!line(row.review_of, 120)
				: Array.isArray(row.review_of) &&
					row.review_of.length > 0 &&
					row.review_of.length <= 50 &&
					row.review_of.every((v) => typeof v === "string" && !!line(v, 120));
		check(valid);
	}
	if (row.review_verdict !== undefined)
		check(typeof row.review_verdict === "string" && reviewVerdicts.includes(row.review_verdict));
	if (row.stale !== undefined) check(typeof row.stale === "boolean");
	if (row.stale_reasons !== undefined)
		check(Array.isArray(row.stale_reasons) && row.stale_reasons.every((v) => typeof v === "string"));
}
function dispatch(input: unknown, rows: Row[], paused: boolean) {
	closed(input, dispatchFields);
	const patch: Row = {};
	for (const [key, v] of Object.entries(input)) {
		const name = key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
		if (key === "usage") {
			check(isPlainObject(v));
			patch.usage = structuredClone(v);
		} else if (key === "reusedExisting") {
			check(typeof v === "boolean");
			patch[name] = v;
		} else if (key === "criterionIds" || key === "criterion_ids") {
			patch.criterion_ids = stringArray(v, 50, 120);
		} else if (key === "reviewOf" || key === "review_of") {
			if (typeof v === "string") patch.review_of = line(v, 120);
			else {
				const ids = stringArray(v, 50, 120);
				patch.review_of = ids.length === 1 ? ids[0] : ids;
			}
		} else if (key === "reviewVerdict" || key === "review_verdict") {
			check(typeof v === "string" && reviewVerdicts.includes(v));
			patch.review_verdict = v;
		} else patch[name] = line(v);
	}
	check(patch.child_id);
	const i = rows.findIndex((r) => r.child_id === patch.child_id);
	const prior = i < 0 ? undefined : rows[i];
	if (prior?.stale === true) expectSave(false, "Late result for a stale dispatch", "dispatch_late_result_isolated");
	if (!prior) {
		expectSave(!paused, "Run plan is paused; resume before reserving a new dispatch", "run_plan_paused");
		expectSave(patch.state === "running", "A new dispatch must start running");
		expectSave(
			!rows.some((r) => r.state === "unknown" && r.stale !== true),
			"An unknown dispatch must be reconciled before new reservations",
			"run_plan_unknown_dispatch",
		);
	}
	const next = { ...prior, ...patch };
	if (prior && prior.state !== "running" && prior.state !== next.state) {
		expectSave(
			prior.state === "failed" && next.state === "abandoned",
			"Late or regressive dispatch result",
			"dispatch_late_result_isolated",
		);
	}
	validateDispatch(next);
	if (i < 0) rows.push(next);
	else rows[i] = next;
	return { prior, next };
}
export function runProgressStatus(data: unknown) {
	const state = record(data);
	const log = Array.isArray(state.progress) ? state.progress.filter(isPlainObject) : [];
	let key: string | null = null;
	let digest: string | null = null;
	let count = 0;
	for (let i = log.length - 1; i >= 0; i--) {
		const item = log[i];
		if (item.advanced === true && item.verified === true) break;
		// Any non-advancing progress update accumulates, regardless of key or
		// digest changes; alternating keys or cosmetic digest changes cannot reset.
		const itemKey = typeof item.key === "string" ? item.key : "";
		const itemDigest = typeof item.evidence_digest === "string" ? item.evidence_digest : "";
		if (key === null) {
			key = itemKey;
			digest = itemDigest;
		}
		count++;
	}
	return {
		stalled: count >= 3,
		key: count > 0 && key ? key : null,
		digest: count > 0 && digest ? digest : null,
		count,
	};
}

function collectCriteria(row: Row) {
	const out: string[] = [];
	if (typeof row.criterion === "string" && row.criterion.trim()) out.push(row.criterion.trim());
	for (const key of ["criteria", "criterion_ids"]) {
		if (Array.isArray(row[key]))
			for (const value of row[key] as unknown[])
				if (typeof value === "string" && value.trim()) out.push(value.trim());
	}
	return out;
}
function escapeRegExp(value: string) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function mentionsId(text: string, id: string) {
	return new RegExp(`(?:^|[^A-Za-z0-9])${escapeRegExp(id)}(?:[^A-Za-z0-9]|$)`).test(text);
}
function safeRelativePath(raw: string) {
	if (
		!raw ||
		raw.startsWith("/") ||
		raw.startsWith("~") ||
		raw.includes("\\") ||
		raw.includes(":") ||
		/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(raw)
	)
		return null;
	const parts = raw.split("/");
	if (parts.some((part) => !part || part === "." || part === ".." || part.startsWith("."))) return null;
	return parts.join("/");
}
function evidenceCandidates(source: ReturnType<typeof resolveRun>, clean: string) {
	return [
		...new Set(
			clean.startsWith("work/") ? [`${source.phaseDir}/${clean}`, clean] : [clean, `${source.phaseDir}/${clean}`],
		),
	];
}
function resolveRegularEvidenceFile(
	base: string,
	relative: string,
	allowRoot: (p: string) => boolean,
): { ok: true; relative: string; absolutePath: string; size: number } | { ok: false; reason: string } {
	const safe = safeRelativePath(relative);
	if (!safe) return { ok: false, reason: "Unsafe evidence path" };
	if (!allowRoot(base)) return { ok: false, reason: "Evidence path is outside allowed scope" };
	let current = base;
	const parts = safe.split("/");
	for (let i = 0; i < parts.length; i++) {
		current = join(current, parts[i]);
		if (!allowRoot(current)) return { ok: false, reason: "Evidence path is outside allowed scope" };
		let stat: ReturnType<typeof lstatSync>;
		try {
			if (!existsSync(current)) return { ok: false, reason: "Evidence file does not exist" };
			stat = lstatSync(current);
		} catch {
			return { ok: false, reason: "Evidence path must not contain symlinks or special files" };
		}
		if (stat.isSymbolicLink()) return { ok: false, reason: "Evidence path must not contain symlinks" };
		if (i < parts.length - 1) {
			if (!stat.isDirectory()) return { ok: false, reason: "Evidence path is not a regular file path" };
		} else {
			if (!stat.isFile()) return { ok: false, reason: "Evidence path is not a regular file" };
			if (stat.size > 8 * 1024 * 1024) return { ok: false, reason: "Evidence file is too large" };
			return { ok: true, relative: safe, absolutePath: current, size: stat.size };
		}
	}
	return { ok: false, reason: "Evidence file does not exist" };
}

function staleMatchesPath(value: string, paths: readonly string[]) {
	return paths.some((path) => {
		const clean = path.replace(/^PhysGo\//, "");
		return value === path || value === clean || value.includes(clean) || value.includes(path);
	});
}
function markStale(row: Row, reasons: string[], at?: string) {
	const merged = [
		...new Set([...(Array.isArray(row.stale_reasons) ? row.stale_reasons.map(String) : []), ...reasons]),
	];
	row.stale = true;
	row.stale_reasons = merged;
	row.stale_reason = merged.join("; ");
	if (at !== undefined) row.stale_at = at;
}
function applyRebind(
	state: Row,
	source: ReturnType<typeof resolveRun>,
	rebind: ReturnType<typeof normalizeRebind>,
	base: string,
	allowRoot: (p: string) => boolean,
	at?: string,
) {
	check(
		source.errors.length === 0,
		"Plan revision is invalid or blocked by resolveRun errors",
		"run_plan_rebind_invalid",
	);
	check(
		source.planHashApproved === true,
		"PLAN revision is not approved: .physgo-status.json plan_hash does not match the current PLAN section. Confirm the revised PLAN through the workflow_apply user gate (save_plan or phase_sync_plan) before rebinding.",
		"run_plan_rebind_invalid",
	);
	if (rebind.planSectionSha256 !== undefined)
		check(
			rebind.planSectionSha256 === source.planSectionSha256,
			"PLAN revision approval hash does not match the current PLAN section",
			"run_plan_rebind_invalid",
		);
	const { drift } = compareRun(source);
	const allowed = new Set([
		"plan_changed",
		"plan_section_changed",
		"plan_file_changed",
		"specialist_changed",
		"specialist_approval_changed",
	]);
	check(drift.length > 0, "No plan or specialist drift to rebind", "run_plan_rebind_invalid");
	check(
		drift.every((item) => allowed.has(String(item.kind))),
		"Only plan/section/specialist drift can be rebound",
		"run_plan_rebind_invalid",
	);
	check(
		!drift.some((item) => item.kind === "specialist_approval_changed"),
		"Specialist approval changed; approve the revision before rebinding",
		"run_plan_rebind_invalid",
	);
	check(source.specialist.approved === true, "Specialist approval is required", "run_plan_rebind_invalid");
	const oldBaseline = record(state.baseline);
	const rawOldCriteria = oldBaseline.criteria;
	const legacyCriteria = !(
		Array.isArray(rawOldCriteria) &&
		rawOldCriteria.length > 0 &&
		rawOldCriteria.every((item) => isPlainObject(item) && typeof record(item).id === "string")
	);
	const oldCriteria = legacyCriteria ? [] : (rawOldCriteria as unknown[]).filter(isPlainObject).map(record);
	const newCriteria = source.planSection.criteria.map((c) => ({ id: c.id, text: c.text }));
	const sectionChanged = oldBaseline.plan_section_sha256 !== source.planSectionSha256;
	const derivedCriteria = new Set<string>();
	if (sectionChanged) {
		if (legacyCriteria) {
			for (const c of newCriteria) derivedCriteria.add(c.id.toUpperCase());
		} else {
			const oldMap = new Map(oldCriteria.map((c) => [String(c.id).toUpperCase(), String(c.text)]));
			const newMap = new Map(newCriteria.map((c) => [c.id.toUpperCase(), c.text]));
			for (const [id, text] of newMap) if (oldMap.get(id) !== text) derivedCriteria.add(id);
			for (const id of oldMap.keys()) if (!newMap.has(id)) derivedCriteria.add(id);
		}
	}
	const oldSpecialist = record(oldBaseline.specialist);
	const oldItems = Array.isArray(oldSpecialist.items) ? oldSpecialist.items.filter(isPlainObject).map(record) : [];
	const derivedPaths = new Set<string>();
	for (const item of source.specialist.items) {
		const old = oldItems.find((r) => r.path === item.path);
		if (
			!old ||
			old.contract_sha256 !== item.contract_sha256 ||
			old.sha256 !== item.sha256 ||
			old.approved !== item.approved
		)
			derivedPaths.add(item.path);
	}
	for (const old of oldItems)
		if (typeof old.path === "string" && !source.specialist.items.some((i) => i.path === old.path))
			derivedPaths.add(old.path);
	const rows = state.dispatches as Row[];
	const checkpoints = state.checkpoints as Row[];
	const validCriteriaIds = new Set([
		...oldCriteria.map((c) => String(c.id).toUpperCase()),
		...newCriteria.map((c) => c.id.toUpperCase()),
	]);
	const explicitCriteria =
		rebind.affectedCriteria === undefined ? undefined : rebind.affectedCriteria.map((id) => id.toUpperCase());
	if (explicitCriteria !== undefined)
		for (const id of explicitCriteria)
			check(validCriteriaIds.has(id), `Unknown affectedCriteria ${id}`, "INVALID_INPUT");
	const explicitPaths = rebind.affectedPaths;
	if (explicitPaths !== undefined) {
		const specialistPaths = [
			...oldItems.map((item) => (typeof item.path === "string" ? item.path : "")),
			...source.specialist.items.map((item) => item.path),
		].filter(Boolean);
		const known = (path: string) => {
			const clean = path.replace(/^PhysGo\//, "");
			const safe = safeRelativePath(clean);
			if (!safe) return false;
			const mentions = [
				...rows.flatMap((row) => [typeof row.task === "string" ? row.task : "", ...collectCriteria(row)]),
				...checkpoints.flatMap((cp) => (Array.isArray(cp.evidence) ? cp.evidence.map(String) : [])),
				...specialistPaths,
			];
			if (
				mentions.some(
					(value) => value && (value === path || value === clean || value.includes(clean) || value.includes(path)),
				)
			)
				return true;
			return evidenceCandidates(source, clean).some((candidate) => {
				const resolved = resolveRegularEvidenceFile(base, candidate, allowRoot);
				return resolved.ok;
			});
		};
		for (const path of explicitPaths) check(known(path), `Unknown or unsafe affectedPaths ${path}`, "INVALID_INPUT");
	}
	const explicitDispatchIds = rebind.affectedDispatchIds;
	if (explicitDispatchIds !== undefined)
		for (const id of explicitDispatchIds)
			check(
				rows.some((row) => String(row.child_id) === id),
				`Unknown affectedDispatchIds ${id}`,
				"INVALID_INPUT",
			);
	const explicitScope =
		rebind.affectedCriteria !== undefined ||
		rebind.affectedPaths !== undefined ||
		rebind.affectedDispatchIds !== undefined;
	// Derived invalidation is always unioned in; an explicit scope may only add.
	const affectedCriteria = new Set<string>([...(explicitCriteria ?? []), ...derivedCriteria]);
	const affectedPaths = new Set<string>([...(rebind.affectedPaths ?? []), ...derivedPaths]);
	const affectedIds = new Set<string>(rebind.affectedDispatchIds ?? []);
	const planDrift = drift.some((item) =>
		["plan_changed", "plan_section_changed", "plan_file_changed"].includes(String(item.kind)),
	);
	const proseOnly = planDrift && !sectionChanged;
	const sectionProseOnly = sectionChanged && derivedCriteria.size === 0;
	// A legacy baseline without criteria cannot localize invalidation; a
	// prose-only PLAN change has no criterion mapping either and fails closed
	// unless a valid explicit scope was supplied.
	const allStale = legacyCriteria || ((proseOnly || sectionProseOnly) && !explicitScope);
	const reason = `rebind: ${rebind.reason}`;
	const criteriaChanged = sectionChanged;
	const affectedUpper = new Set([...affectedCriteria].map((id) => id.toUpperCase()));
	const criterionMatches = (values: readonly string[]) =>
		values.some((value) => affectedUpper.has(value.toUpperCase()));
	for (const row of rows) {
		if (row.stale === true) continue;
		const dispatchId = String(row.child_id);
		const rowCriteria = collectCriteria(row);
		const text = [String(row.task ?? ""), ...rowCriteria].join(" ");
		let stale = allStale || affectedIds.has(dispatchId);
		if (!stale && rowCriteria.length > 0 && criterionMatches(rowCriteria)) stale = true;
		if (!stale && rowCriteria.length === 0 && criteriaChanged && affectedCriteria.size > 0) stale = true;
		if (!stale && [...affectedCriteria].some((id) => mentionsId(text, id))) stale = true;
		if (!stale && staleMatchesPath(text, [...affectedPaths])) stale = true;
		const inFlight = row.state === "running" || row.state === "unknown";
		if (stale || inFlight) {
			const reasons: string[] = [];
			if (stale) reasons.push(reason);
			if (inFlight)
				reasons.push(
					`${reason}; in-flight dispatch superseded by PLAN revision; re-dispatch or re-review required`,
				);
			markStale(row, reasons, at);
		}
	}
	for (const cp of checkpoints) {
		if (cp.stale === true) continue;
		const cpCriteria = collectCriteria(cp);
		const evidence = Array.isArray(cp.evidence) ? cp.evidence.map(String) : [];
		let stale = allStale;
		if (!stale && cpCriteria.length > 0 && criterionMatches(cpCriteria)) stale = true;
		if (!stale && cpCriteria.length === 0 && criteriaChanged && affectedCriteria.size > 0) stale = true;
		if (!stale && evidence.some((entry) => staleMatchesPath(entry, [...affectedPaths]))) stale = true;
		if (!stale && [...affectedCriteria].some((id) => evidence.some((entry) => mentionsId(entry, id)))) stale = true;
		if (stale) markStale(cp, [reason], at);
	}
	const oldRevision = Number.isSafeInteger(state.revision) && Number(state.revision) >= 0 ? Number(state.revision) : 0;
	const nextRevision = oldRevision + 1;
	state.revision = nextRevision;
	const history = Array.isArray(state.baseline_history) ? state.baseline_history : [];
	state.baseline_history = [
		...history,
		{
			...structuredClone(oldBaseline),
			superseded_reason: rebind.reason,
			...(at ? { superseded_at: at } : {}),
		},
	];
	state.baseline = {
		...oldBaseline,
		plan_file: `PhysGo/${source.planFile}`,
		plan_sha256: source.planSha256,
		plan_section_sha256: source.planSectionSha256,
		specialist: structuredClone(source.specialist),
		criteria: newCriteria,
		source_hash: source.hash,
		revision: nextRevision,
	};
	const delivery = state.delivery as Row;
	const oldDelivery = structuredClone(delivery);
	const oldReportPath = typeof oldDelivery.report === "string" ? oldDelivery.report : null;
	const oldConditions = Array.isArray(oldDelivery.conditions)
		? oldDelivery.conditions.filter(isPlainObject).map((item) => ({ ...record(item), stale: true }))
		: undefined;
	const hadDelivery =
		(oldConditions?.length ?? 0) > 0 ||
		oldDelivery.status !== "in_progress" ||
		oldReportPath !== null ||
		oldDelivery.reviewer_dispatch_id !== undefined ||
		source.report !== null;
	if (hadDelivery) {
		const deliveryHistory = Array.isArray(state.delivery_history) ? state.delivery_history : [];
		state.delivery_history = [
			...deliveryHistory,
			{
				...oldDelivery,
				...(oldConditions ? { conditions: oldConditions } : {}),
				...(source.report !== null
					? {
							report_path: `PhysGo/${source.reportPath}`,
							report_sha256: sha256Hex(source.report),
							report_content: source.report,
						}
					: {}),
				revision: oldRevision,
				superseded_reason: rebind.reason,
				...(at ? { superseded_at: at } : {}),
			},
		];
	}
	delivery.status = "in_progress";
	delivery.conditions = [];
	delete delivery.reviewer_dispatch_id;
	if (oldReportPath !== null) delivery.report = oldReportPath;
	return {
		reason: rebind.reason,
		staleCount: rows.filter((r) => r.stale === true).length,
		revision: nextRevision,
		invalidatedConditions: oldConditions?.length ?? 0,
	};
}

const MAX_EVIDENCE_BYTES = 8 * 1024 * 1024;
function verifyEvidenceEntry(
	entry: string,
	source: ReturnType<typeof resolveRun>,
	base: string,
	allowRoot: (p: string) => boolean,
) {
	if (/^(?:https?:\/\/|[A-Za-z][A-Za-z0-9+.-]*:\/\/)/.test(entry) || entry.startsWith("url:"))
		return { verified: false, kind: "url", reason: "URL evidence is not verified offline" };
	if (/^\d+(?:\.\d+)*:R\d+$/.test(entry))
		return { verified: false, kind: "record", reason: "Result reference requires a recorded result check" };
	let path = entry.trim();
	let expectedHash: string | undefined;
	const hashed = /^(.*?)(?:[#@]sha256[=:]([0-9a-fA-F]{64}))$/.exec(path);
	if (hashed) {
		path = hashed[1];
		expectedHash = hashed[2].toLowerCase();
	}
	const clean = path.startsWith("PhysGo/") ? path.slice(7) : path;
	const safe = safeRelativePath(clean);
	if (!safe) return { verified: false, kind: "path", reason: "Unsafe evidence path" };
	if (!allowRoot(base)) return { verified: false, kind: "path", reason: "Evidence path is outside allowed scope" };
	const candidates = evidenceCandidates(source, safe);
	let lastReason = "Evidence file does not exist";
	for (const relative of [...new Set(candidates)]) {
		const file = resolveRegularEvidenceFile(base, relative, allowRoot);
		if (!file.ok) {
			lastReason = file.reason;
			continue;
		}
		if (file.size > MAX_EVIDENCE_BYTES)
			return { verified: false, kind: "file", reason: "Evidence file is too large" };
		const bytes = readFileSync(file.absolutePath);
		const sha256 = sha256Hex(bytes);
		if (expectedHash !== undefined && expectedHash !== sha256)
			return {
				verified: false,
				kind: "file",
				path: `PhysGo/${file.relative}`,
				sha256,
				reason: "Evidence file hash does not match the recorded sha256",
			};
		return {
			verified: true,
			kind: "file",
			path: `PhysGo/${file.relative}`,
			sha256,
			bytes: bytes.length,
		};
	}
	return { verified: false, kind: "path", reason: lastReason };
}

function verifyConditionEvidence(
	entry: string,
	source: ReturnType<typeof resolveRun>,
	base: string,
	allowRoot: (p: string) => boolean,
	checkpoints: readonly Row[],
	revision: number,
) {
	const file = verifyEvidenceEntry(entry, source, base, allowRoot);
	if (!file.verified) return file;
	const bound = checkpoints.some((cp) => {
		if (cp.stale === true) return false;
		const cpRevision = Number.isSafeInteger(cp.revision) && Number(cp.revision) >= 0 ? Number(cp.revision) : 0;
		if (cpRevision !== revision) return false;
		const evidence = Array.isArray(cp.evidence) ? cp.evidence.map(String) : [];
		const hashes = Array.isArray(cp.evidence_sha256) ? cp.evidence_sha256 : [];
		return evidence.some((item, index) => {
			const resolved = verifyEvidenceEntry(item, source, base, allowRoot);
			if (!resolved.verified) return false;
			if (typeof hashes[index] === "string" && hashes[index] !== resolved.sha256) return false;
			return resolved.path === file.path;
		});
	});
	if (!bound)
		return {
			verified: false,
			kind: "checkpoint",
			path: file.path,
			sha256: file.sha256,
			reason: "Evidence file is not bound to a non-stale checkpoint of the current RUN-STATE revision",
		};
	return file;
}

type ReviewerCheck = { ok: boolean; code: string; message: string };
function inspectConditionReviewer(
	status: string,
	id: string,
	reviewer: Row | undefined,
	rows: readonly Row[],
	verifiedRow: (row: Row | undefined) => boolean,
): ReviewerCheck {
	if (
		!reviewer ||
		reviewer.slot !== "reviewer" ||
		reviewer.review_mode !== "new" ||
		reviewer.reused_existing === true ||
		(reviewer.dispatch_mode !== undefined && reviewer.dispatch_mode !== "fresh") ||
		reviewer.stale === true ||
		reviewer.state !== "settled" ||
		!verifiedRow(reviewer)
	)
		return {
			ok: false,
			code: "run_plan_condition_reviewer_missing",
			message: `Delivery condition ${id} requires an independent verified fresh reviewer`,
		};
	const criteria = collectCriteria(reviewer).map((value) => value.toUpperCase());
	if (!criteria.includes(id.toUpperCase()))
		return {
			ok: false,
			code: "run_plan_condition_reviewer_criterion_mismatch",
			message: `Reviewer ${String(reviewer.child_id)} does not cover criterion ${id}`,
		};
	const verdictOk =
		reviewer.review_verdict === "pass" || (status === "waived" && reviewer.review_verdict === "waived");
	if (!verdictOk)
		return {
			ok: false,
			code: "run_plan_condition_reviewer_verdict",
			message: `Reviewer ${String(reviewer.child_id)} must record a passing verdict for condition ${id}`,
		};
	const rawReviewOf = reviewer.review_of;
	const targets = Array.isArray(rawReviewOf)
		? rawReviewOf.map(String)
		: typeof rawReviewOf === "string"
			? [rawReviewOf]
			: [];
	if (!targets.length)
		return {
			ok: false,
			code: "run_plan_condition_reviewer_relationship",
			message: `Reviewer ${String(reviewer.child_id)} requires review_of pointing to the reviewed worker dispatch`,
		};
	let matched = false;
	for (const targetId of targets) {
		if (targetId === String(reviewer.child_id))
			return {
				ok: false,
				code: "run_plan_condition_reviewer_relationship",
				message: `Reviewer ${String(reviewer.child_id)} cannot review itself`,
			};
		const target = rows.find((row) => String(row.child_id) === targetId);
		if (!target)
			return {
				ok: false,
				code: "run_plan_condition_reviewer_relationship",
				message: `Reviewer ${String(reviewer.child_id)} review_of target ${targetId} does not exist`,
			};
		if (target.slot === "reviewer")
			return {
				ok: false,
				code: "run_plan_condition_reviewer_relationship",
				message: `Reviewer ${String(reviewer.child_id)} review_of must reference a worker dispatch`,
			};
		if (target.stale === true)
			return {
				ok: false,
				code: "run_plan_condition_reviewer_relationship",
				message: `Reviewer ${String(reviewer.child_id)} review_of target ${targetId} is stale`,
			};
		if (target.state !== "settled")
			return {
				ok: false,
				code: "run_plan_condition_reviewer_relationship",
				message: `Reviewer ${String(reviewer.child_id)} review_of target ${targetId} is not settled`,
			};
		const targetCriteria = collectCriteria(target).map((value) => value.toUpperCase());
		if (targetCriteria.length > 0) {
			if (targetCriteria.includes(id.toUpperCase())) matched = true;
		} else if (mentionsId(String(target.task ?? ""), id)) matched = true;
	}
	if (!matched)
		return {
			ok: false,
			code: "run_plan_condition_reviewer_criterion_mismatch",
			message: `Reviewer ${String(reviewer.child_id)} review_of does not cover criterion ${id}`,
		};
	return { ok: true, code: "", message: "" };
}

export function updateRun(
	source: ReturnType<typeof resolveRun>,
	patch: unknown,
	budget: unknown,
	bind?: RepositoryDispatch,
	options: {
		readonly base?: string;
		readonly allowRoot?: (p: string) => boolean;
		readonly timestamp?: string;
		readonly budgetId?: string;
	} = {},
) {
	closed(patch, Object.keys(runPlanFields.runPlanPatch.properties));
	check(validateNoForbiddenKeys(patch).ok && JSON.stringify(patch).length <= 300000);
	const state = structuredClone(source.data);
	check(
		state &&
			Array.isArray(state.dispatches) &&
			Array.isArray(state.checkpoints) &&
			isPlainObject(state.delivery) &&
			isPlainObject(state.cursor) &&
			isPlainObject(state.baseline),
	);
	const base = options.base ?? source.base;
	const allowRoot = options.allowRoot ?? (() => true);
	const at = options.timestamp;
	const rows: Row[] = state.dispatches;
	const checkpoints: Row[] = state.checkpoints;
	const priorCheckpoints = checkpoints.slice();
	const delivery = state.delivery;
	const currentRevision =
		Number.isSafeInteger(state.revision) && Number(state.revision) >= 0 ? Number(state.revision) : 0;
	let report: string | undefined;
	let guard: ReturnType<RepositoryDispatch["guard"]> | undefined;
	let rebindInfo: { reason: string; staleCount: number; revision: number; invalidatedConditions: number } | undefined;
	let paused = false;
	const warnings: string[] = [];
	if (patch.cursor !== undefined) {
		closed(patch.cursor, ["id", "state", "kind"]);
		if (patch.cursor.id !== undefined && patch.cursor.id !== null) line(patch.cursor.id, 120);
		Object.assign(state.cursor, patch.cursor);
	}
	check(kinds.includes(line(state.cursor.kind)) && cursorStates.includes(line(state.cursor.state)));
	paused = state.cursor.state === "paused";
	for (const row of rows) {
		check(isPlainObject(row));
		validateDispatch(row);
	}
	if (patch.rebind !== undefined) {
		const forbidden = [
			"dispatch",
			"reconcile",
			"checkpoint",
			"delivery",
			"report",
			"reviewerDispatchId",
			"advanced",
			"progressKey",
		];
		check(
			forbidden.every((field) => patch[field] === undefined),
			"Rebind cannot be combined with dispatch, reconcile, evidence, delivery or report updates in one update",
			"run_plan_rebind_invalid",
		);
		rebindInfo = applyRebind(state, source, normalizeRebind(patch.rebind), base, allowRoot, at);
	}
	let budgetId = state.budget_id;
	if (patch.budgetId !== undefined) {
		const nextBudgetId = line(patch.budgetId, 128);
		if (budgetId !== undefined)
			check(budgetId === nextBudgetId, "Run budgetId cannot be changed", "run_plan_budget_conflict");
		state.budget_id = nextBudgetId;
		budgetId = nextBudgetId;
	}
	if (options.budgetId !== undefined) {
		const nextBudgetId = line(options.budgetId, 128);
		if (budgetId !== undefined)
			check(budgetId === nextBudgetId, "Run budgetId cannot be changed", "run_plan_budget_conflict");
		state.budget_id = nextBudgetId;
		budgetId = nextBudgetId;
	}
	if (!Array.isArray(state.progress)) state.progress = [];
	if (patch.advanced !== undefined) check(typeof patch.advanced === "boolean");
	const topKey = optionalLine(patch.progressKey, 200);
	const topAdvanced = patch.advanced === true;
	if (patch.checkpoint !== undefined) {
		const cp = patch.checkpoint;
		closed(cp, ["valid", "evidence", "at", "progressKey", "advanced", "criterion", "criteria"]);
		check(typeof cp.valid === "boolean" && Array.isArray(cp.evidence) && cp.evidence.length <= 50);
		if (cp.advanced !== undefined) check(typeof cp.advanced === "boolean");
		if (cp.valid === true)
			expectSave(
				cp.evidence.length > 0,
				"A valid checkpoint requires verified file evidence",
				"run_plan_checkpoint_evidence_unverified",
			);
		const verifiedEvidence = cp.evidence.map((value: unknown) => {
			const entry = line(value, 500);
			const verified = verifyEvidenceEntry(entry, source, base, allowRoot);
			expectSave(
				verified.verified,
				`Checkpoint evidence is unverified: ${entry} (${verified.reason})`,
				"run_plan_checkpoint_evidence_unverified",
			);
			return { entry, sha256: verified.sha256, path: verified.path };
		});
		const stored: Row = {
			valid: cp.valid,
			evidence: verifiedEvidence.map((item) => item.entry),
			...(verifiedEvidence.length ? { evidence_sha256: verifiedEvidence.map((item) => item.sha256) } : {}),
			revision: currentRevision,
			...(cp.at === undefined ? {} : { at: line(cp.at, 80) }),
		};
		const key = optionalLine(cp.progressKey, 200);
		if (key !== undefined) stored.progress_key = key;
		if (cp.criterion !== undefined) stored.criterion = line(cp.criterion, 120);
		if (cp.criteria !== undefined) stored.criteria = stringArray(cp.criteria, 50, 120);
		const verifiedDigest = sha256Hex(canonicalJson(verifiedEvidence.map((item) => item.sha256)));
		if (key !== undefined) stored.evidence_digest = verifiedDigest;
		const requestedAdvanced = cp.advanced === true || (cp.advanced === undefined && topAdvanced);
		if (key !== undefined) {
			const log = state.progress as Row[];
			let previousDigest: string | null = null;
			let lastAdvancedDigest: string | null = null;
			for (let i = log.length - 1; i >= 0; i--) {
				const item = log[i] as Row;
				if (previousDigest === null && typeof item.evidence_digest === "string")
					previousDigest = item.evidence_digest;
				if (
					lastAdvancedDigest === null &&
					item.advanced === true &&
					item.verified === true &&
					typeof item.evidence_digest === "string"
				)
					lastAdvancedDigest = item.evidence_digest;
				if (previousDigest !== null && lastAdvancedDigest !== null) break;
			}
			const freshEvidence =
				verifiedEvidence.length > 0 && verifiedDigest !== previousDigest && verifiedDigest !== lastAdvancedDigest;
			const effectiveAdvanced = requestedAdvanced && freshEvidence;
			if (cp.advanced !== undefined || requestedAdvanced) stored.advanced = effectiveAdvanced;
			checkpoints.push(stored);
			(state.progress as Row[]).push({
				key,
				advanced: effectiveAdvanced,
				verified: effectiveAdvanced,
				evidence_digest: verifiedDigest,
				...(at ? { at } : {}),
			});
		} else {
			if (cp.advanced !== undefined) stored.advanced = cp.advanced === true;
			checkpoints.push(stored);
		}
	}
	const checkpointPatch = isPlainObject(patch.checkpoint) ? patch.checkpoint : undefined;
	if (topKey !== undefined) {
		const keyFromCheckpoint = checkpointPatch?.progressKey !== undefined;
		if (!keyFromCheckpoint)
			(state.progress as Row[]).push({
				key: topKey,
				advanced: false,
				verified: false,
				evidence_digest: null,
				...(at ? { at } : {}),
			});
	} else if (patch.advanced !== undefined) {
		check(checkpointPatch?.progressKey !== undefined, "progressKey is required with advanced");
	}
	const progress = runProgressStatus(state);
	if (progress.stalled) warnings.push("run_plan_no_progress_pause_required");
	let reconciled = false;
	if (patch.reconcile !== undefined) {
		const reconcile = normalizeReconcile(patch.reconcile);
		check(patch.dispatch === undefined, "Reconcile cannot be combined with a dispatch patch");
		check(bind, "Host verified receipt is required to reconcile an unknown dispatch", "run_plan_reconcile_denied");
		const index = rows.findIndex((r) => r.child_id === reconcile.dispatchId);
		const prior = index < 0 ? undefined : rows[index];
		check(prior && prior.stale !== true, "Dispatch not found or stale", "run_plan_reconcile_denied");
		check(prior.state === "unknown", "Only unknown dispatches can be reconciled", "run_plan_reconcile_denied");
		if (reconcile.state === "settled")
			check(
				String(prior.child_id).startsWith("run-"),
				"Host verified receipt is only available for managed dispatches",
				"run_plan_reconcile_denied",
			);
		const next: Row = {
			...prior,
			state: reconcile.state,
			reconcile_reason: reconcile.reason,
			...(reconcile.evidence.length ? { reconcile_evidence: reconcile.evidence } : {}),
			...(at ? { reconciled_at: at } : {}),
		};
		guard = bind.reconcile(source.key, prior, next, reconcile.state, source.hash, state.baseline);
		rows[index] = next;
		reconciled = true;
	}
	if (patch.dispatch !== undefined) {
		const priorExists = rows.some((r) => r.child_id === record(patch.dispatch).childId);
		if (!priorExists && paused)
			expectSave(false, "Run plan is paused; resume before reserving a new dispatch", "run_plan_paused");
		if (!priorExists && rows.some((r) => r.state === "unknown" && r.stale !== true))
			expectSave(
				false,
				"An unknown dispatch must be reconciled before new reservations",
				"run_plan_unknown_dispatch",
			);
		if (!priorExists) {
			check(
				!progress.stalled,
				"Three attempts with the same progressKey without advance; pause or decide",
				"run_plan_no_progress",
			);
		}
		const { prior, next } = dispatch(patch.dispatch, rows, paused);
		if (String(next.child_id).startsWith("run-")) {
			check(bind, "The read-only dispatch host is unavailable");
			guard = bind.guard(source.key, prior, next, source.hash, state.baseline);
		} else {
			check(next.state !== "settled", "The host must verify completion of a managed run- dispatch");
		}
	}
	assertRunGroupAuthorization(base, source.key, state, allowRoot);
	checkBudget(budget, aggregateBudgetRows(base, source.key, state, rows, allowRoot));
	check(new Set(rows.map((r) => r.child_id)).size === rows.length, "Duplicate child ID");
	if (patch.delivery !== undefined) {
		closed(patch.delivery, ["status", "report", "conditions", "reviewerDispatchId"]);
		if (patch.delivery.report !== undefined && patch.delivery.report !== null) {
			const path = line(patch.delivery.report, 1024);
			check(!/[\\:]/.test(path) && path.split("/").every((part) => part && part !== "." && part !== ".."));
		}
		if (patch.delivery.status !== undefined)
			check(typeof patch.delivery.status === "string" && deliveries.includes(patch.delivery.status));
		if (patch.delivery.conditions !== undefined) delivery.conditions = normalizeConditions(patch.delivery.conditions);
		if (patch.delivery.reviewerDispatchId !== undefined)
			delivery.reviewer_dispatch_id = line(patch.delivery.reviewerDispatchId, 120);
		Object.assign(delivery, {
			...(patch.delivery.status !== undefined ? { status: patch.delivery.status } : {}),
			...(patch.delivery.report !== undefined ? { report: patch.delivery.report } : {}),
		});
	}
	if (patch.reviewerDispatchId !== undefined) delivery.reviewer_dispatch_id = line(patch.reviewerDispatchId, 120);
	if (patch.report !== undefined) {
		const rp = patch.report;
		closed(rp, ["content", "deliveryStatus"]);
		check(
			typeof rp.content === "string" &&
				rp.content.trim() &&
				rp.content.length <= 200000 &&
				!/[\p{Cf}\p{Cs}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(rp.content),
		);
		report = rp.content.endsWith("\n") ? rp.content : `${rp.content}\n`;
		delivery.report = `PhysGo/${source.reportPath}`;
		if (rp.deliveryStatus !== undefined) delivery.status = rp.deliveryStatus;
	}
	check(typeof delivery.status === "string" && deliveries.includes(delivery.status));
	const baselineHistory = Array.isArray(state.baseline_history) ? state.baseline_history : [];
	const verifiedRow = (row: Row | undefined) =>
		!!row &&
		row.stale !== true &&
		row.state === "settled" &&
		!!(
			guard?.label === `run-plan:${source.key}:${row.child_id}` ||
			bind?.verified(source.key, row, source.hash, { baselineHistory })
		);
	const expected = source.planSection.criteria.map((c) => c.id);
	const conditionsOf = () =>
		Array.isArray(delivery.conditions) ? delivery.conditions.filter(isPlainObject).map(record) : undefined;
	if (delivery.status === "awaiting_acceptance") {
		expectSave(
			!rows.some((r) => r.state === "running" && r.stale !== true),
			"Outstanding dispatches",
			"run_plan_dispatch_still_running",
		);
		expectSave(
			!rows.some((r) => r.state === "unknown" && r.stale !== true),
			"An unknown dispatch must be reconciled before awaiting acceptance",
			"run_plan_unknown_dispatch",
		);
		expectSave(
			!progress.stalled,
			"Three non-advancing progress updates without fresh verified evidence; pause or decide",
			"run_plan_no_progress",
		);
		const conditions = conditionsOf();
		const solo =
			source.planSection.soloSmallTask &&
			expected.length > 0 &&
			rows.length === 0 &&
			conditions?.every((item) => item.status === "pass" && !item.reviewerDispatchId) &&
			!delivery.reviewer_dispatch_id;
		const last = rows.at(-1);
		const scoped =
			expected.length > 0 &&
			conditions?.length === expected.length &&
			conditions.every((item) => item.reviewerDispatchId);
		if (!solo && !scoped) {
			expectSave(rows.length > 0, "Awaiting acceptance requires a dispatch", "run_plan_dispatch_required");
			expectSave(last?.stale !== true, "Final dispatch is stale; re-review is required", "run_plan_review_stale");
			expectSave(
				last?.slot === "reviewer" &&
					last?.review_mode === "new" &&
					last?.reused_existing !== true &&
					(last?.dispatch_mode === undefined || last?.dispatch_mode === "fresh"),
				"Final review must be a fresh independent review",
				"run_plan_review_invalid",
			);
			expectSave(
				last?.review_verdict === "pass" || last?.review_verdict === "waived",
				"Final review must record a passing verdict",
				"run_plan_review_invalid",
			);
			expectSave(
				verifiedRow(last),
				"The last dispatch requires a verified completion",
				"run_plan_dispatch_unverified",
			);
			const reviewerBinding = delivery.reviewer_dispatch_id;
			if (reviewerBinding !== undefined)
				expectSave(
					last?.child_id === reviewerBinding,
					"Final reviewerDispatchId does not match the last dispatch",
					"run_plan_reviewer_mismatch",
				);
		}
		if (expected.length > 0) {
			expectSave(
				conditions !== undefined && conditions.length > 0,
				"Delivery conditions are required for PLAN completion criteria",
				"run_plan_conditions_missing",
			);
			const ids = conditions!.map((c) => String(c.id));
			const missing = expected.filter((id) => !ids.includes(id));
			const unknown = ids.filter((id) => !expected.includes(id));
			expectSave(
				new Set(ids).size === ids.length && missing.length === 0 && unknown.length === 0,
				"Delivery conditions must cover every PLAN criterion exactly once",
				"run_plan_conditions_incomplete",
			);
		}
		if (conditions !== undefined) {
			for (const condition of conditions) {
				const id = String(condition.id);
				expectSave(condition.stale !== true, `Delivery condition ${id} is stale`, "run_plan_condition_unmet");
				expectSave(
					condition.status === "pass" || condition.status === "waived",
					`Delivery condition ${id} is ${String(condition.status)}`,
					"run_plan_condition_unmet",
				);
				expectSave(
					condition.outcome !== "inconclusive",
					`Delivery condition ${id} outcome is inconclusive and cannot satisfy awaiting_acceptance`,
					"run_plan_condition_unmet",
				);
				const evidence = Array.isArray(condition.evidence) ? condition.evidence.map(String) : [];
				expectSave(
					evidence.length > 0,
					`Delivery condition ${id} requires evidence`,
					"run_plan_condition_evidence_missing",
				);
				for (const entry of evidence) {
					const verified = verifyConditionEvidence(
						entry,
						source,
						base,
						allowRoot,
						priorCheckpoints,
						currentRevision,
					);
					expectSave(
						verified.verified,
						`Delivery condition ${id} evidence is unverified: ${entry} (${verified.reason})`,
						"run_plan_condition_evidence_unverified",
					);
				}
				if (solo) continue;
				const objections = rows.filter(
					(row) =>
						row.slot === "reviewer" &&
						!row.stale &&
						row.review_verdict === "fail" &&
						Array.isArray(row.criterion_ids) &&
						row.criterion_ids.includes(id),
				);
				expectSave(
					!objections.length,
					"Outstanding reviewer objections for " + id + ": " + objections.map((row) => row.child_id).join(", "),
					"run_plan_review_invalid",
				);
				const reviewerId =
					condition.reviewerDispatchId !== undefined
						? String(condition.reviewerDispatchId)
						: String(last!.child_id);
				const reviewer = rows.find((r) => String(r.child_id) === reviewerId);
				const review = inspectConditionReviewer(String(condition.status), id, reviewer, rows, verifiedRow);
				expectSave(review.ok, review.message, review.code);
			}
		}
	} else if (["incomplete", "blocked", "partial"].includes(String(delivery.status))) {
		const conditions = conditionsOf();
		const gap = (message: string) => {
			if (warnings.length < 200) warnings.push(message);
		};
		if (expected.length > 0) {
			if (!conditions || conditions.length === 0) {
				gap("run_plan_delivery_conditions_missing");
				for (const id of expected) gap(`run_plan_delivery_gap:${id}:missing`);
			} else {
				const ids = conditions.map((c) => String(c.id));
				for (const id of expected) if (!ids.includes(id)) gap(`run_plan_delivery_gap:${id}:missing`);
				for (const id of ids) if (!expected.includes(id)) gap(`run_plan_delivery_gap:${id}:undeclared`);
				for (const id of new Set(ids))
					if (ids.filter((x) => x === id).length > 1) gap(`run_plan_delivery_gap:${id}:duplicate`);
			}
		}
		for (const condition of conditions ?? []) {
			const id = String(condition.id);
			if (condition.stale === true) gap(`run_plan_delivery_gap:${id}:stale`);
			if (condition.status !== "pass" && condition.status !== "waived")
				gap(`run_plan_delivery_gap:${id}:${String(condition.status)}`);
			if (condition.outcome === "inconclusive") gap(`run_plan_delivery_gap:${id}:inconclusive`);
			const evidence = Array.isArray(condition.evidence) ? condition.evidence.map(String) : [];
			if (!evidence.length) gap(`run_plan_delivery_gap:${id}:evidence_missing`);
			else
				for (const entry of evidence) {
					const verified = verifyConditionEvidence(
						entry,
						source,
						base,
						allowRoot,
						priorCheckpoints,
						currentRevision,
					);
					if (!verified.verified) {
						gap(`run_plan_delivery_gap:${id}:evidence_unverified`);
						break;
					}
				}
			const lastRow = rows.at(-1);
			const reviewerId =
				condition.reviewerDispatchId !== undefined
					? String(condition.reviewerDispatchId)
					: lastRow
						? String(lastRow.child_id)
						: undefined;
			const reviewer = reviewerId ? rows.find((r) => String(r.child_id) === reviewerId) : undefined;
			const review = inspectConditionReviewer(String(condition.status), id, reviewer, rows, verifiedRow);
			if (!review.ok) gap(`run_plan_delivery_gap:${id}:${review.code.replace(/^run_plan_condition_/, "")}`);
		}
		if (progress.stalled) warnings.push("run_plan_no_progress_pause_required");
	}
	if (paused) warnings.push("run_plan_paused");
	if (rebindInfo) {
		warnings.push("run_plan_rebind_re_review_required");
		warnings.push("run_plan_delivery_conditions_invalidated");
	}
	if (guard && record(patch.dispatch).state === "running") check(delivery.status === "in_progress");
	for (const row of rows) {
		if (row.review_mode === "self" || row.review_mode === "reuse") {
			if (!row.dispatch_reason) warnings.push("review_mode_missing_dispatch_reason");
			if (!row.constraint_basis) warnings.push("review_mode_missing_constraint_basis");
		}
	}
	return { state, report, guard, warnings, progress, paused, rebind: rebindInfo, reconciled };
}
