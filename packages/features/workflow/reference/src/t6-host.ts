/**
 * Host-neutral T6 save preflight host helpers.
 *
 * The compaction layer supplies the canonical `buildSaveWorkPreflight`
 * implementation; this module only wraps path inspection, bounded candidate
 * summaries, save-content readback checks and the precheck/finalize controller.
 * No Pi imports; filesystem reads only (no writes).
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export function createWorkflowT6Host(options: any = {}) {
	const buildSaveWorkPreflight = options.buildSaveWorkPreflight;
	if (typeof buildSaveWorkPreflight !== "function") {
		throw new Error("createWorkflowT6Host requires buildSaveWorkPreflight");
	}

	function buildT6Preflight(ctx: any, options: any = {}) {
		try {
			const sm = ctx?.sessionManager;
			if (!sm || typeof sm.getBranch !== "function") {
				return {
					ok: false,
					kind: "save_work_preflight",
					error: { code: "BRANCH_UNAVAILABLE", message: "sessionManager branch is unavailable" },
				};
			}
			const input: any = {
				sessionManager: sm,
				startSeq: 0,
				limits: { maxScanEntries: 5000, maxCandidates: 2000 },
			};
			if (Array.isArray(options.dispositions)) input.dispositions = options.dispositions;
			if (options.attestations && typeof options.attestations === "object")
				input.attestations = options.attestations;
			if (typeof options.inspectPath === "function") input.inspectPath = options.inspectPath;
			if (options.readback !== undefined) input.readback = options.readback;
			if (typeof options.ignoreToolCallId === "string" && options.ignoreToolCallId.length > 0) {
				input.ignoreToolCallId = options.ignoreToolCallId;
			}
			if (Array.isArray(options.ignoreCallIds)) input.ignoreCallIds = options.ignoreCallIds;
			return buildSaveWorkPreflight(input);
		} catch (error) {
			return {
				ok: false,
				kind: "save_work_preflight",
				error: {
					code: "PREFLIGHT_ERROR",
					message: (error instanceof Error ? error.message : "preflight error").slice(0, 200),
				},
			};
		}
	}

	function makeT6InspectPath(cwd: any) {
		const root = path.resolve(cwd);
		return (rel: any) => {
			if (typeof rel !== "string" || rel.length === 0 || rel.includes("\u0000")) {
				return { exists: false, error: "invalid path" };
			}
			const candidate = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(root, rel);
			if (candidate !== root && !candidate.startsWith(root + path.sep)) {
				return { exists: false, error: "path outside project workspace" };
			}
			try {
				const st = statSync(candidate);
				if (!st.isFile()) return { exists: false, error: "not a regular file" };
				return { exists: true, readable: true, size: st.size };
			} catch (error: any) {
				if (error && error.code === "ENOENT") return { exists: false };
				return { exists: false, error: error instanceof Error ? error.message.slice(0, 200) : String(error) };
			}
		};
	}

	function summarizeT6Candidates(raw: any) {
		if (!raw || raw.ok !== true) {
			return {
				ok: false,
				error: raw?.error?.message ?? raw?.error?.code ?? "T6 preflight unavailable",
				candidates: [],
				gaps: [],
				blockers: [],
			};
		}
		const candidates = (Array.isArray(raw.candidates) ? raw.candidates : []).slice(0, 100).map((candidate: any) => {
			let preview = "";
			try {
				const text = JSON.stringify(candidate);
				preview = text.length > 500 ? `${text.slice(0, 499)}…` : text;
			} catch {
				preview = "";
			}
			return {
				key: String(candidate.key ?? ""),
				kind: String(candidate.kind ?? ""),
				status: String(candidate.status ?? ""),
				...(candidate.reason ? { reason: String(candidate.reason).slice(0, 200) } : {}),
				preview,
			};
		});
		const gaps = (Array.isArray(raw.coverageGaps) ? raw.coverageGaps : [])
			.filter((gap: any) => gap && gap.resolved !== true)
			.slice(0, 20)
			.map((gap: any) => ({ code: String(gap.code ?? ""), message: String(gap.message ?? "").slice(0, 300) }));
		const blockers = (Array.isArray(raw.closure?.blockers) ? raw.closure.blockers : [])
			.slice(0, 20)
			.map((b: any) => ({
				code: String(b.code ?? ""),
				detail: String(b.detail ?? "").slice(0, 300),
			}));
		return {
			ok: true,
			complete: raw.complete === true,
			candidateCount: Array.isArray(raw.candidates) ? raw.candidates.length : 0,
			candidates,
			gaps,
			blockers,
		};
	}

	function readPhaseStatusSync(cwd: any, phase: any) {
		const phasesDir = path.join(path.resolve(cwd), "PhysGo", "phases");
		let names: any;
		try {
			names = readdirSync(phasesDir);
		} catch {
			return null;
		}
		const numeric = phase.split(".")[0];
		const dir =
			names.find((name: any) => name.startsWith(`${phase}-`)) ??
			names.find((name: any) => /^([0-9]+)\.?[0-9]*-/.exec(name)?.[1] === numeric) ??
			names.find((name: any) => name === phase);
		if (!dir) return null;
		try {
			return JSON.parse(readFileSync(path.join(phasesDir, dir, ".physgo-status.json"), "utf8"));
		} catch {
			return null;
		}
	}

	function buildSaveContentReadback(cwd: any, plan: any) {
		const root = path.resolve(cwd);
		const errors: string[] = [];
		const checks: any[] = [];
		const addCheck = (name: any, ok: any, detail: any = "") => {
			checks.push({ name, ok, ...(detail ? { detail } : {}) });
			if (!ok) errors.push(`${name}${detail ? `: ${detail}` : ""}`);
		};
		try {
			if (plan.state && Object.keys(plan.state).length > 0) {
				const state = JSON.parse(readFileSync(path.join(root, "PhysGo", "state.json"), "utf8"));
				if (Array.isArray(plan.state.openQuestions)) {
					const actual = (Array.isArray(state.open_questions) ? state.open_questions : []).map((item: any) =>
						typeof item === "string" ? item : JSON.stringify(item),
					);
					const missing = plan.state.openQuestions.filter(
						(item: any) => !actual.some((value: any) => value.includes(item)),
					);
					addCheck(
						"open_questions readback",
						missing.length === 0,
						missing.length ? `missing ${missing.length}` : "",
					);
				}
				if (Array.isArray(plan.state.pendingTodos)) {
					const actual = (Array.isArray(state.pending_todos) ? state.pending_todos : []).map((item: any) =>
						typeof item === "string" ? item : JSON.stringify(item),
					);
					const missing = plan.state.pendingTodos.filter(
						(item: any) => !actual.some((value: any) => value.includes(item)),
					);
					addCheck(
						"pending_todos readback",
						missing.length === 0,
						missing.length ? `missing ${missing.length}` : "",
					);
				}
				if (Array.isArray(plan.state.decisions)) {
					const decisions = Array.isArray(state.decisions) ? state.decisions : [];
					const missing = plan.state.decisions.filter(
						(item: any) =>
							!decisions.some(
								(d: any) =>
									d && d.summary === item.summary && (item.phase === undefined || d.phase === item.phase),
							),
					);
					addCheck("decisions readback", missing.length === 0, missing.length ? `missing ${missing.length}` : "");
				}
				if (Array.isArray(plan.state.results)) {
					const results = Array.isArray(state.intermediate_results) ? state.intermediate_results : [];
					const missing = plan.state.results.filter(
						(item: any) => !results.some((r: any) => r && r.id === item.id),
					);
					addCheck("results readback", missing.length === 0, missing.length ? `missing ${missing.length}` : "");
				}
				if (plan.state.recordSession) {
					const handoff = state.continuation?.handoff ?? {};
					addCheck(
						"record_session readback",
						handoff.stopped_at === plan.state.recordSession.stoppedAt,
						handoff.stopped_at === plan.state.recordSession.stoppedAt ? "" : "stopped_at mismatch",
					);
				}
			}
			if (plan.context && (plan.context.entries?.length || plan.context.overview)) {
				const content = readFileSync(path.join(root, "PhysGo", "CONTEXT.md"), "utf8");
				for (let i = 0; i < (plan.context.entries?.length ?? 0); i += 1) {
					const entry = plan.context.entries[i].entry;
					addCheck(
						`context_entry_${i} readback`,
						content.includes(entry),
						content.includes(entry) ? "" : "entry missing",
					);
				}
				if (typeof plan.context.overview === "string") {
					const lines = plan.context.overview
						.split("\n")
						.map((line: any) => line.trim())
						.filter(Boolean);
					const missing = lines.filter((line: any) => !content.includes(line));
					addCheck(
						"context_overview readback",
						missing.length === 0,
						missing.length ? `missing ${missing.length} line(s)` : "",
					);
				}
			}
			if (Array.isArray(plan.deficiencies) && plan.deficiencies.length > 0) {
				const content = readFileSync(path.join(root, "PhysGo", "DEFICIENCIES.md"), "utf8");
				const missing = plan.deficiencies.filter((item: any) => !content.includes(item.symptom));
				addCheck("deficiencies readback", missing.length === 0, missing.length ? `missing ${missing.length}` : "");
			}
			if (
				(Array.isArray(plan.assessments) && plan.assessments.length > 0) ||
				(Array.isArray(plan.close) && plan.close.length > 0)
			) {
				const phaseStatus = readPhaseStatusSync(root, plan.phase);
				if (!phaseStatus || typeof phaseStatus !== "object") {
					addCheck("phase_status readback", false, "status file missing/unreadable");
				} else {
					const plans = phaseStatus.plans && typeof phaseStatus.plans === "object" ? phaseStatus.plans : {};
					for (let i = 0; i < (plan.assessments?.length ?? 0); i += 1) {
						const item = plan.assessments[i];
						const entry = plans[item.plan] && typeof plans[item.plan] === "object" ? plans[item.plan] : null;
						const assessment =
							entry?.assessment && typeof entry.assessment === "object" ? entry.assessment : null;
						addCheck(
							`assessment_${i} readback`,
							Boolean(assessment && assessment.status === item.status),
							assessment && assessment.status === item.status ? "" : "assessment missing/status mismatch",
						);
					}
					for (let i = 0; i < (plan.close?.length ?? 0); i += 1) {
						const item = plan.close[i];
						const entry = plans[item.plan] && typeof plans[item.plan] === "object" ? plans[item.plan] : null;
						const acc = entry?.acceptance && typeof entry.acceptance === "object" ? entry.acceptance : null;
						addCheck(
							`close_${i} acceptance readback`,
							Boolean(acc && acc.accepted_by_user === true && acc.stale !== true),
							acc && acc.accepted_by_user === true && acc.stale !== true ? "" : "acceptance missing/stale",
						);
					}
					if (typeof plan.phaseAcceptance === "boolean") {
						const pa =
							phaseStatus.phase_acceptance && typeof phaseStatus.phase_acceptance === "object"
								? phaseStatus.phase_acceptance
								: null;
						const expected = plan.phaseAcceptance === true;
						const actual = Boolean(pa && pa.accepted_by_user === expected);
						addCheck("phase_acceptance readback", actual, actual ? "" : "phase acceptance mismatch");
					}
				}
			}
		} catch (error) {
			addCheck("readback_files", false, error instanceof Error ? error.message.slice(0, 200) : String(error));
		}
		if (checks.length === 0) checks.push({ name: "save-content plan readback", ok: true });
		return { ok: errors.length === 0, dirty: errors.length > 0, checks, errors };
	}

	function createSaveT6Controller(ctx: any, cwd: any, plan: any) {
		const t6 = plan?.t6 && typeof plan.t6 === "object" ? plan.t6 : {};
		const dispositions = Array.isArray(t6.dispositions) ? t6.dispositions : [];
		const attestations = t6.attestations && typeof t6.attestations === "object" ? t6.attestations : {};
		const inspectPath = makeT6InspectPath(cwd);
		const ignoreToolCallId = typeof ctx?.toolCallId === "string" && ctx.toolCallId.length > 0 ? ctx.toolCallId : undefined;
		return {
			async precheck() {
				const raw = buildT6Preflight(ctx, {
					dispositions,
					attestations,
					inspectPath,
					...(ignoreToolCallId ? { ignoreToolCallId } : {}),
				});
				if (!raw || raw.ok !== true) {
					return {
						ok: false,
						error: {
							code: "T6_PREFLIGHT_ERROR",
							message: raw?.error?.message ?? raw?.error?.code ?? "T6 preflight failed",
						},
					};
				}
				const blockers = Array.isArray(raw.closure?.blockers) ? raw.closure.blockers : [];
				const writeBlockers = blockers.filter((b: any) => b && b.code !== "readback-not-performed");
				if (writeBlockers.length > 0) {
					return {
						ok: false,
						error: {
							code: "T6_INCOMPLETE",
							message: `T6 precheck blockers: ${writeBlockers
								.slice(0, 6)
								.map((b: any) => `${b.code}(${String(b.detail ?? "").slice(0, 120)})`)
								.join("; ")}`,
							blockers: writeBlockers,
						},
					};
				}
				return { ok: true };
			},
			async finalize() {
				const readback = () => buildSaveContentReadback(cwd, plan);
				const raw = buildT6Preflight(ctx, {
					dispositions,
					attestations,
					inspectPath,
					readback,
					...(ignoreToolCallId ? { ignoreToolCallId } : {}),
				});
				if (!raw || raw.ok !== true || raw.complete !== true || raw.closure?.allowed !== true) {
					const blockers = (Array.isArray(raw?.closure?.blockers) ? raw.closure.blockers : []).map((b: any) => ({
						code: String(b.code ?? ""),
						detail: String(b.detail ?? "").slice(0, 200),
					}));
					return {
						ok: false,
						error: {
							code: "T6_FINALIZE_FAILED",
							message: `T6 finalize incomplete: ${
								blockers
									.slice(0, 6)
									.map((b: any) => `${b.code}(${b.detail})`)
									.join("; ") ||
								raw?.error?.message ||
								"unknown"
							}`,
							blockers,
						},
					};
				}
				return { ok: true };
			},
		};
	}

	return {
		buildT6Preflight,
		makeT6InspectPath,
		summarizeT6Candidates,
		readPhaseStatusSync,
		buildSaveContentReadback,
		createSaveT6Controller,
	};
}
