import { join } from "node:path";
import type { SavedStateSnapshot } from "@physgo/contracts";
import { withReadRoots } from "../engine/files.ts";
import { isPlainObject } from "./contract.ts";
import { checkAlignment } from "./repository-alignment.ts";
import { assessmentReadiness } from "./repository-assessment.ts";
import { document, objectFile, phaseDirectories, type phaseDocuments, type Row, record } from "./repository-plan.ts";
import { contentReviewInputsHash, planSectionHash } from "./repository-scope.ts";
import { normalizePlanKey } from "./repository-views.ts";

const label = (v: unknown, max = 128) =>
	typeof v === "string" ? v.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, max) : null;
const flag = (v: unknown) => (typeof v === "boolean" ? v : null);
function criteria(text: string) {
	const lines = text.split("\n");
	const values: { id: string; text: string }[] = [];
	let inside = false,
		auto = 0;
	for (let s of lines) {
		const m = /^(?:-\s*)?(?:\*\*)?完成标准(?:\*\*)?\s*[:：]\s*(.*)$/.exec(s.trim());
		if (m) {
			inside = true;
			s = m[1];
		} else if (!inside) continue;
		else if (!/^\s*[-*]\s+/.test(s)) break;
		s = s
			.trim()
			.replace(/^[-*]\s+/, "")
			.trim();
		if (!s) continue;
		const id = /^C?(\d+)\s*[.、:)：]\s*(.+)$/.exec(s);
		values.push({ id: `C${id ? Number(id[1]) : ++auto}`, text: label(id ? id[2] : s, 300) ?? "" });
		if (values.length === 100) break;
	}
	return values;
}
export function reviewPreflight(base: string, phase: string, docs: ReturnType<typeof phaseDocuments>, query: unknown) {
	const targetPlan = query === undefined ? null : normalizePlanKey(query);
	if (query !== undefined && !targetPlan) throw new Error("Invalid target plan");
	const declaredPlans = [...docs.plans].filter(([, v]) => v.content).map(([id]) => id);
	const stored = new Map<string, Row>();
	const blockers: { code: string; detail: string }[] = [],
		warnings: typeof blockers = [],
		machineFindings: Row[] = [];
	function alert(code: string, detail: string, plan: string | null = null, critical = false) {
		const list = critical ? blockers : warnings;
		if (list.length < 100) list.push({ code, detail });
		if (machineFindings.length < 100 && code !== "assessment_not_ready")
			machineFindings.push({ check: code, detail, level: critical ? "blocker" : "report", plan, evidence: [] });
	}
	if (!docs.valid) alert("plan_not_parseable", "PLAN or its type declaration is invalid.", null, true);
	if (docs.status && !isPlainObject(docs.status.plans))
		alert("phase_status_invalid", "Invalid status plans", null, true);
	for (const [key, raw] of Object.entries(record(docs.status?.plans))) {
		const id = normalizePlanKey(key);
		if (!id || stored.has(id) || !isPlainObject(raw)) {
			alert("phase_status_invalid", "Ambiguous or invalid plan status", null, true);
			continue;
		}
		stored.set(id, raw);
	}
	const ids = [...new Set([...declaredPlans, ...stored.keys()])].sort((a, b) =>
		a.localeCompare(b, "en", { numeric: true }),
	);
	const shown = targetPlan ? ids.filter((id) => id === targetPlan) : ids.slice(0, 100);
	if (targetPlan && !shown.length) alert("target_plan_not_found", "Plan not declared or recorded.", null, true);
	if (!targetPlan && ids.length > shown.length)
		alert("truncated", "Choose a single plan to inspect remaining entries.");
	const planText = docs.file ? document(docs.dir, docs.file, true) : "";
	const options = { phase, phaseDir: docs.dir, planText, meta: docs.meta ?? {}, timestamp: "" };
	const plans = shown.map((planId) => {
		const entry = stored.get(planId) ?? {};
		const a = record(entry.assessment),
			u = record(entry.acceptance),
			cr = record(entry.content_review);
		const declared = declaredPlans.includes(planId);
		if (!declared) alert("undeclared_status_plan", `${planId} is missing from PLAN`, planId, true);
		let section: string | null = null,
			currentInputsHash: string | null = null;
		try {
			section = planSectionHash(base, phase, planId) ?? null;
			currentInputsHash = contentReviewInputsHash(base, phase, planId, { status: docs.status });
		} catch {
			alert("content_review_hash_unavailable", `${planId} inputs unavailable`, planId, !!cr.inputs_hash);
		}
		const storedHash = label(entry.plan_hash),
			inputsHash = label(cr.inputs_hash);
		const inputsMatch = inputsHash && currentInputsHash ? inputsHash === currentInputsHash : null;
		if (inputsMatch === false) alert("content_review_stale", `${planId} review inputs changed`, planId);
		let readiness: ReturnType<typeof assessmentReadiness>;
		try {
			readiness = assessmentReadiness(entry, planId, options);
		} catch {
			readiness = { ready: false, state: "error", needsRecheck: true, evidenceVersionState: null, details: [] };
		}
		if (!readiness.ready) alert("assessment_not_ready", `${planId} readiness=${readiness.state}`, planId);
		if (u.stale === true && u.accepted_by_user === true)
			alert("acceptance_stale", `${planId} has stale acceptance`, planId);
		const parsed = criteria(docs.plans.get(planId)?.content ?? "");
		if (declared && !parsed.length) alert("plan_criteria_missing", `${planId} lacks criteria`, planId);
		return {
			planId,
			declared,
			statusPresent: stored.has(planId),
			planSectionHash: section,
			statusPlanHash: storedHash,
			planHashMatches: storedHash && section ? storedHash === section : null,
			planBlock: { missingFields: docs.valid ? [] : null, criteria: parsed },
			assessment: {
				status: label(a.status, 32),
				stale: flag(a.stale),
				provisional: flag(a.provisional),
				reviewedBy: label(a.reviewed_by, 80),
				updatedAt: label(a.updated_at, 64),
				evidenceCount: Array.isArray(a.evidence) ? a.evidence.length : 0,
			},
			readiness,
			acceptance: { acceptedByUser: u.accepted_by_user === true, stale: flag(u.stale) },
			contentReview: {
				snapshotId: label(record(cr.close_payload).snapshot_id, 32),
				status: label(cr.status, 40),
				reviewer: label(cr.reviewer, 80),
				reviewedAt: label(cr.reviewed_at, 64),
				inputsHash,
				currentInputsHash,
				inputsMatch,
			},
		};
	});
	const completed = record(docs.status?.phase_acceptance).accepted_by_user === true;
	const checked = docs.status ? checkAlignment(base, phase, docs.status) : { status: "none", findings: [] };
	const alignment = checked.archived ? "archived" : checked.status;
	const alignmentFindings = Array.isArray(checked.findings)
		? checked.findings.slice(0, 100).map((raw: unknown) => {
				const f = record(raw);
				return {
					check: label(f.check, 80) ?? "content_alignment",
					level: f.level === "blocker" ? "blocker" : "report",
					detail: label(f.detail, 300) ?? "",
					plan: label(f.plan, 40),
					evidence: Array.isArray(f.evidence) ? f.evidence.slice(0, 5).map((x) => label(x, 200)) : [],
				};
			})
		: [];
	for (const finding of alignmentFindings) {
		if (machineFindings.length < 100) machineFindings.push(finding);
		if (finding.level === "blocker" && blockers.length < 100)
			blockers.push({ code: "content_alignment_blocker", detail: finding.detail });
	}
	return {
		kind: "review_preflight",
		schemaVersion: 1,
		phase,
		readOnly: true,
		targetPlan,
		phaseInfo: {
			phaseType: label(docs.meta?.primary_type),
			subtypes: docs.declarationSubtypes,
			hasPlans: !!docs.file,
			phaseCompleted: completed,
			contentAlignmentStatus: alignment,
		},
		planFile: {
			parsed: docs.valid,
			file: docs.file ? join("PhysGo", "phases", docs.raw.phase_dir, docs.file) : null,
			declarationConsistent: docs.valid ? true : null,
			declaredPlans,
			typeDecl: { primary_type: label(docs.meta?.primary_type), subtypes: docs.declarationSubtypes },
			errors: docs.valid ? [] : ["Invalid or missing PLAN"],
		},
		plans,
		blockers,
		warnings,
		machineFindings,
		contentAlignment: {
			status: alignment,
			findings: alignmentFindings,
		},
		machineStatus: blockers.length ? "blocked" : warnings.length ? "attention" : "ok",
		semanticReview: {
			required: true,
			status: "not_evaluated",
			evaluatedByHarness: false,
			note: "Machine checks only. Review and user acceptance are separate.",
		},
	};
}

// A Save Work hint, never authorization. Only inspect the focused phase on command,
// not on sidebar refresh. The write path still validates the live review and evidence.
export function pendingSaveDecision(snapshot: SavedStateSnapshot): string | undefined {
	return acceptanceCandidates(snapshot)[0];
}
export function acceptanceCandidates(snapshot: SavedStateSnapshot): string[] {
	return candidates(snapshot) ?? [];
}
function candidates(snapshot: SavedStateSnapshot): string[] | undefined {
	const { root, phase, layout } = snapshot;
	if (!root || !phase || snapshot.status !== "ready") return;
	return withReadRoots([layout === "repository" ? join(root, "..") : root], () => {
		const state = objectFile(root, "state.json");
		if (!state) return;
		if (layout === "native") {
			const nodes = record(state.workflow).nodes;
			const node = Array.isArray(nodes) ? nodes.find((n) => n.id === phase) : undefined;
			const info = record(node?.keyInfo);
			if (node?.status === "in_review" && info.planState === "done")
				return [
					"Phase " +
						phase +
						(typeof info.currentPlan === "string" ? " · Plan " + info.currentPlan : "") +
						" · Joint review",
				];
			return;
		}
		const folder = phaseDirectories(root, phase)[0];
		if (!folder) return;
		const status = objectFile(root, join("phases", folder.dirName, ".physgo-status.json"));
		if (!status || status.archived || record(status.phase_acceptance).accepted_by_user !== false) return;
		const plans = record(status.plans);
		const ids = Object.keys(plans);
		if (!ids.length) return;
		const open = ids.filter((key) => {
			const a = record(record(plans[key]).acceptance);
			return a.accepted_by_user !== true || a.stale === true;
		});
		// Candidate only. Full alignment and evidence checks run on explicit review.
		if (!open.length) return ["Phase " + phase];
		const target = normalizePlanKey(record(state.position).current_plan);
		return open
			.flatMap((key) => {
				const item = record(plans[key]),
					assessment = record(item.assessment),
					review = record(item.content_review);
				const id = normalizePlanKey(key);
				return id &&
					assessment.status === "pass" &&
					assessment.stale !== true &&
					review.status === "pass" &&
					review.stale !== true &&
					record(item.acceptance).stale !== true &&
					record(review.close_payload).snapshot_id
					? ["Plan " + id]
					: [];
			})
			.sort((a, b) => Number(b === "Plan " + target) - Number(a === "Plan " + target));
	});
}
