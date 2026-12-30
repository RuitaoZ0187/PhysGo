// Read-only resume digest (P0 read op `resume`): research context, current
// phase/plan, handoff/context/ROADMAP pointers and next-action suggestion.
// Does not treat todos as the research direction and never writes.
// Uses the shared read-only records/decision view so ordinary resume,
// compaction anchor and inspect present the same selected-result facts.

import { join } from "node:path";
import { resumeSshJobs } from "../connectors/ssh.ts";
import type { ClockPort, WorkflowResult } from "../contracts/ports.ts";
import type { PgStateV1, WorkflowNode } from "../contracts/state.ts";
import { listFormalDiscussions } from "../discussions/formal.ts";
import { existsSync, lstatSync, readdirSync } from "../files.ts";
import {
	formatScopedEntry,
	readLivingDoc,
	readManagedSection,
	renderContextOverviewSection,
	resolveSemanticPhaseId,
	semanticPhaseScope,
} from "../living-docs/index.ts";
import { checkCurrentPlanResolution, findNode, findPhaseDirectory } from "../phase/index.ts";
import { readPlan } from "../plan/index.ts";
import { listResultRecords } from "../records/index.ts";
import {
	buildActiveResultView,
	buildPhaseDecisionContext,
	collectSelectedResultViews,
	type ResultRecordView,
} from "../records/view.ts";
import { failFromError, okRead } from "../result.ts";
import { currentRunReceipt } from "../runplan/index.ts";
import { readContextHandoff } from "../save/index.ts";
import { parseSaveWorkReceipts } from "../save-work/index.ts";
import { loadStateOrThrow } from "../state/owner.ts";
import { validatePgStateV1 } from "../state/validate.ts";
import { resolvePathInsideRoot, resolveStoragePaths, type StoragePaths } from "../storage/index.ts";

export interface ResumeOptions {
	readonly clock?: ClockPort;
}

export interface ResumeNextAction {
	readonly summary: string;
	readonly reason: string;
}

export interface ResumeReport extends ReturnType<typeof resumeSshJobs> {
	readonly project: { readonly name: string; readonly mode: string };
	readonly stateHash: string | null;
	readonly focus: { readonly phaseId: string | null; readonly planId: string | null };
	readonly phase: {
		readonly id: string;
		readonly kind: string;
		readonly status: string;
		readonly title: string;
		readonly oneLine: string;
		readonly keyResult: string | null;
		readonly nextStep: string | null;
		readonly planState: string;
		readonly currentPlan: string | null;
	} | null;
	readonly plan: {
		readonly planId: string | null;
		readonly path: string | null;
		readonly exists: boolean;
		readonly summary: string | null;
	} | null;
	readonly researchContext: {
		readonly question: string | null;
		readonly model: string | null;
		readonly assumptions: readonly string[];
		readonly conclusion: string | null;
		readonly conditions: readonly string[];
		readonly limits: readonly string[];
		readonly negativeResults: readonly string[];
		readonly rejectedRoutes: readonly {
			readonly id: string;
			readonly phaseId: string;
			readonly qualifiedId: string;
			readonly summary: string;
			readonly reason: string | null;
			readonly scope: string | null;
			readonly reconsiderIf: string | null;
		}[];
		readonly openQuestions: readonly string[];
		readonly activeDecisions: readonly {
			readonly id: string;
			readonly phaseId: string;
			readonly qualifiedId: string;
			readonly summary: string;
		}[];
		readonly reopenedDecisions: readonly {
			readonly id: string;
			readonly phaseId: string;
			readonly qualifiedId: string;
			readonly status: string;
			readonly summary: string;
			readonly reopens: string | null;
			readonly reason?: string | null;
			readonly scope?: string | null;
			readonly reconsiderIf?: string | null;
		}[];
	};
	readonly formalDiscussions?: readonly {
		readonly id: string;
		readonly title: string;
		readonly status: string;
		readonly summary: string;
		readonly path: string;
	}[];
	readonly roadmapOverview: string | null;
	readonly contextOverview: string | null;
	readonly contextRecent: readonly string[];
	readonly handoff: string | null;
	readonly discussions: {
		readonly path: string | null;
		readonly current: readonly {
			readonly id: string;
			readonly phaseId: string;
			readonly qualifiedId: string;
			readonly status: string;
			readonly summary: string;
		}[];
		readonly pending: readonly {
			readonly id: string;
			readonly phaseId: string;
			readonly qualifiedId: string;
			readonly status: string;
			readonly summary: string;
			readonly reopens: string | null;
		}[];
		readonly historyCount: number;
	} | null;
	readonly results: {
		readonly total: number;
		readonly recent: readonly ResultRecordView[];
		readonly selected: readonly (ResultRecordView & { readonly resultId: string })[];
	};
	readonly guides: readonly string[];
	readonly recentActivity: readonly {
		readonly at: string;
		readonly kind: string;
		readonly nodeId?: string;
		readonly summary: string;
	}[];
	readonly todos?: readonly string[];
	readonly execution?: ReturnType<typeof currentRunReceipt>;
	readonly nextAction: ResumeNextAction;
	readonly blockers: readonly string[];
	readonly lightHandoff?: {
		readonly text: string;
		readonly maxChars: number;
		readonly truncated: boolean;
		readonly detailHint: string;
	};
	readonly warnings: readonly string[];
}

function bounded(value: string | null, max = 4000): string | null {
	if (value === null) return null;
	return value.length <= max ? value : `${value.slice(0, max)}\n…[truncated]`;
}

function resolveTargetNode(state: PgStateV1, phaseId?: string): WorkflowNode | null {
	const resolvedId = resolveSemanticPhaseId(state, phaseId);
	return resolvedId === null ? null : findNode(state, resolvedId);
}

function nextActionFor(node: WorkflowNode | null): ResumeNextAction {
	if (!node) {
		return {
			summary: "No phases yet; start with /wf-brain-storm or /wf-plan to define a first phase and plan.",
			reason: "The project has no research phases.",
		};
	}
	if (node.status === "accepted" || node.status === "archived")
		return { summary: "No further action required.", reason: "Phase " + node.status };
	switch (node.keyInfo.planState) {
		case "none":
			return {
				summary: `Draft a plan for phase ${node.id} (${node.title}) before doing formal work.`,
				reason: `Phase ${node.id} has no plan yet.`,
			};
		case "draft":
			return {
				summary: `Review draft plan ${node.keyInfo.currentPlan} for phase ${node.id} and obtain explicit user approval.`,
				reason: `Phase ${node.id} plan is draft (not approved).`,
			};
		case "approved":
			return {
				summary: `Start phase ${node.id} to move its approved plan into running.`,
				reason: `Phase ${node.id} plan is approved but not started.`,
			};
		case "running":
			return {
				summary: `Continue phase ${node.id}: record results/checkpoints/failures; do not treat todo lists as the research direction.`,
				reason: `Phase ${node.id} plan is running.`,
			};
		case "done":
			if (node.status === "in_review") {
				return {
					summary: `Complete the independent review binding for phase ${node.id}, then obtain explicit user confirmation to close/accept it.`,
					reason: `Phase ${node.id} is in_review with planState done.`,
				};
			}
			return {
				summary: `Enter in_review for completed phase ${node.id}, then register the current review and close only after explicit user acceptance.`,
				reason: `Phase ${node.id} work is done/awaiting_acceptance; not accepted.`,
			};
		default:
			return {
				summary: `Inspect phase ${node.id} state (${node.status}) and decide the next explicit transition.`,
				reason: "Unknown phase state.",
			};
	}
}

function missingLocalEvidenceRefs(paths: StoragePaths, evidenceRefs: readonly string[]): string[] {
	const missing: string[] = [];
	for (const ref of evidenceRefs) {
		if (/^https?:\/\//i.test(ref)) continue;
		if (/^[0-9]+(?:\.[0-9]+)*:R[0-9]+$/.test(ref)) continue;
		try {
			const resolved = resolvePathInsideRoot(paths.projectRoot, ref, { allowMissing: true });
			if (!existsSync(resolved.absolutePath)) missing.push(ref);
		} catch {
			// Unsafe/unresolvable refs are graded by the shared evidence assessment.
		}
	}
	return missing;
}

function listGuidePaths(paths: StoragePaths): string[] {
	const guidesDir = join(paths.projectRoot, "guides");
	if (!existsSync(guidesDir)) return [];
	try {
		const stat = lstatSync(guidesDir);
		if (stat.isSymbolicLink() || !stat.isDirectory()) return [];
		const guides: string[] = [];
		for (const name of readdirSync(guidesDir).sort()) {
			if (/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\.md$/.test(name)) guides.push(`guides/${name}`);
		}
		return guides;
	} catch {
		return [];
	}
}

export function buildResumeReport(
	paths: StoragePaths,
	input: { readonly phaseId?: string } = {},
	_options: { readonly clock?: ClockPort } = {},
): WorkflowResult<ResumeReport> {
	try {
		const loaded = loadStateOrThrow(paths);
		const state = loaded.state;
		const validation = validatePgStateV1(state);
		if (!validation.ok) throw new Error("state validation failed");
		const warnings: string[] = [];
		const blockers: string[] = [];
		if (input.phaseId !== undefined && !findNode(state, input.phaseId)) {
			blockers.push(`requested phase not found: ${input.phaseId}`);
		}
		const node = resolveTargetNode(state, input.phaseId);
		// Semantic scope = current phase + explicit direct `depends` prerequisites.
		// A3 filtering happens before any synthesis/open-question is stringified.
		const scope = semanticPhaseScope(state, node ? node.id : null);
		if (state.focus?.nodeId && !findNode(state, state.focus.nodeId)) {
			blockers.push(`state focus points to missing phase: ${state.focus.nodeId}`);
		}
		let planReport: ResumeReport["plan"] = null;
		let phaseDir = null;
		let planContent: string | null = null;
		if (node) {
			const check = checkCurrentPlanResolution(paths, node);
			if (!check.ok && (node.keyInfo.planState !== "none" || node.keyInfo.currentPlan !== null)) {
				blockers.push(`plan resolution: ${check.reason ?? "unresolved"}`);
			}
			const read = readPlan(paths, node);
			planContent = read.content;
			planReport = {
				planId: read.planId,
				path: read.relativePath,
				exists: read.exists,
				summary: read.summary,
			};
			phaseDir = findPhaseDirectory(paths, node.id);
			if (!phaseDir) blockers.push(`phase directory missing for phase ${node.id}`);
		}
		let roadmapOverview: string | null = null;
		let contextOverview: string | null = null;
		let contextRecent: string[] = [];
		let contextText = "";
		let handoff: string | null = null;
		try {
			const roadmap = readLivingDoc(paths, "ROADMAP.md");
			if (roadmap.trim().length > 0) roadmapOverview = bounded(readManagedSection(roadmap, "phases") ?? roadmap);
		} catch (error) {
			warnings.push(`roadmap unreadable: ${error instanceof Error ? error.message : String(error)}`);
		}
		try {
			const context = readLivingDoc(paths, "CONTEXT.md");
			contextText = context;
			if (context.trim().length > 0) {
				// CONTEXT.md overview is a derived cache: re-derive the overview from the
				// scoped state view when the managed section exists, so stale cross-phase
				// summaries cannot leak into resume/anchor. Handwritten text and recent
				// history outside the managed section stay untouched.
				const existingOverview = readManagedSection(context, "overview");
				if (existingOverview !== null) {
					contextOverview = bounded(renderContextOverviewSection(state, scope.phaseId));
				}
				const recent = readManagedSection(context, "recent");
				contextRecent = (recent ?? "")
					.split(/\r?\n/)
					.map((line) => line.trim())
					.filter((line) => line.startsWith("- ") || line.startsWith("(no activity"))
					.slice(0, 20);
			}
			handoff = readContextHandoff(paths);
		} catch (error) {
			warnings.push(`context unreadable: ${error instanceof Error ? error.message : String(error)}`);
		}

		// Result records are read through the shared view so legacy/corrupt
		// handling, evidence grading and read-only warnings stay consistent.
		const recordsResult = listResultRecords(paths);
		const records = recordsResult.ok ? recordsResult.data : [];
		const recordParseWarnings: string[] = [];
		if (recordsResult.ok) {
			if (recordsResult.warnings) {
				recordParseWarnings.push(...recordsResult.warnings);
				warnings.push(...recordsResult.warnings);
			}
		} else {
			warnings.push(`records unreadable: ${recordsResult.error.message}`);
		}
		const phaseRecords = node ? records.filter((record) => record.phase === node.id) : [];

		// Match State for the requested phase. Historical source records remain inspectable.
		let selectedViews: readonly ResultRecordView[] = [];
		if (node && node.status !== "archived") {
			const selectedResult = collectSelectedResultViews(paths, state, node.id);
			selectedViews = selectedResult.views;
			warnings.push(...selectedResult.warnings);
		}

		// Decisions and phase-scoped discussion entries come from the originals.
		const decisionContext = node ? buildPhaseDecisionContext(paths, state, node, phaseDir) : null;
		if (decisionContext) warnings.push(...decisionContext.warnings);

		const synthesis = state.currentSynthesis;
		const openQuestions = state.openQuestions
			.filter((q) => q.status === "open")
			.map((q) => formatScopedEntry(q.text, q.nodeId, scope))
			.filter((item): item is string => item !== null);

		const planAssumptions: string[] = [];
		if (planContent) {
			for (const line of planContent.split(/\r?\n/)) {
				if (/^\s*(?:[-*]\s*)?(?:assumption|假设)s?\s*[:：]/i.test(line)) {
					planAssumptions.push(line.replace(/^\s*(?:[-*]\s*)?/i, "").trim());
					if (planAssumptions.length >= 12) break;
				}
			}
		}
		const planSource = planReport?.path ?? null;
		const assumptions = planAssumptions.map((item) => (planSource !== null ? `${item} [${planSource}]` : item));

		// Conditions come from selected-record validity + sourced plan assumptions.
		// synthesis.limitsAndOpen is projected only into `limits`, never duplicated here.
		const conditions: string[] = [];
		for (const view of selectedViews) {
			const validity = view.validity?.trim() ?? "";
			if (validity.length > 0) {
				conditions.push(`${validity} [${view.qualifiedId}]`);
			} else {
				// A1: when validity is absent but the evidence assessment carries a scope,
				// show that known scope with an exact readback location instead of only
				// the generic 条件待核对 marker.
				const evidenceScope = view.evidenceScope?.trim() ?? "";
				if (evidenceScope.length > 0) {
					conditions.push(
						`检查范围 ${evidenceScope}（validity 未记录；回读 ${view.qualifiedId} ${view.recordPath}）`,
					);
				}
			}
		}
		for (const item of assumptions) conditions.push(item);
		if (conditions.length === 0) {
			const fallback = selectedViews[0];
			if (fallback) {
				conditions.push(`条件待核对（回读 ${fallback.qualifiedId} ${fallback.recordPath}）`);
			} else if (phaseRecords.length > 0) {
				const first = [...phaseRecords].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)))[0];
				conditions.push(`条件待核对（回读 ${first.phase}:${first.id} records/${first.id}.json）`);
			} else {
				conditions.push(`条件待核对（回读 ${node?.id ?? "?"}:none state/state.json）`);
			}
		}

		const limits = synthesis.limitsAndOpen
			.map((item) => formatScopedEntry(item.summary, item.nodeId, scope, item.refs))
			.filter((item): item is string => item !== null);
		const negativeResults = synthesis.negativeResults
			.map((item) => formatScopedEntry(item.summary, item.nodeId, scope, item.refs))
			.filter((item): item is string => item !== null);

		// Recent results: active selected entries first, then newest active records by id desc.
		const parseWarningsFor = (id: string): string[] =>
			recordParseWarnings.filter((warningText) => warningText.includes(`records/${id}.json`));
		const recent: ResultRecordView[] = [];
		const recentSeen = new Set<string>();
		for (const view of selectedViews) {
			if (recent.length >= 5) break;
			if (view.recordState !== "active" || recentSeen.has(view.id)) continue;
			recentSeen.add(view.id);
			recent.push({ ...view, description: bounded(view.description, 300) ?? "" });
		}
		const superseded = new Set(node?.results.filter((r) => r.status === "superseded").map((r) => r.id));
		const phaseRecordsDesc = phaseRecords
			.filter((r) => !superseded.has(r.id))
			.sort((a, b) => Number(b.id.slice(1)) - Number(a.id.slice(1)));
		for (const record of phaseRecordsDesc) {
			if (recent.length >= 5) break;
			if (recentSeen.has(record.id)) continue;
			const view = buildActiveResultView(paths, record, parseWarningsFor(record.id));
			recentSeen.add(record.id);
			recent.push({ ...view, description: bounded(view.description, 300) ?? "" });
		}

		const selectedWarningsExtra: string[] = [];
		const selectedEntries = selectedViews.map((view) => {
			const missingEvidence = missingLocalEvidenceRefs(paths, view.evidenceRefs);
			const extraWarnings = missingEvidence.map(
				(ref) =>
					`selected result ${view.qualifiedId} original evidence missing: ${ref} (recordState=${view.recordState})`,
			);
			if (extraWarnings.length > 0) {
				selectedWarningsExtra.push(...extraWarnings);
				return { ...view, resultId: view.id, warnings: [...(view.warnings ?? []), ...extraWarnings] };
			}
			return { ...view, resultId: view.id };
		});
		warnings.push(...selectedWarningsExtra);

		const conclusion =
			selectedEntries.find((item) => !item.warnings?.length)?.description ??
			(selectedViews.length ? null : (node?.keyInfo.keyResult ?? null));
		const rejectedRoutes = decisionContext ? decisionContext.rejectedRoutes : [];
		// A raw rejected entry that another entry reopens stays rejected history and
		// must not be surfaced as a pending reopened decision (only the reopening entry is pending).
		const rejectedIds = new Set(rejectedRoutes.map((entry) => entry.id));
		const pendingEntries = (decisionContext?.pending ?? []).filter((entry) => !rejectedIds.has(entry.id));
		const reopenedEntries = (decisionContext?.reopenedDecisions ?? []).filter((entry) => !rejectedIds.has(entry.id));
		const activeDecisions = (decisionContext?.current ?? []).map((entry) => ({
			id: entry.id,
			phaseId: entry.phaseId,
			qualifiedId: entry.qualifiedId,
			summary: entry.summary,
		}));
		const reopenedDecisions = reopenedEntries.map((entry) => ({
			id: entry.id,
			phaseId: entry.phaseId,
			qualifiedId: entry.qualifiedId,
			status: "reopened",
			summary: entry.summary,
			reopens: entry.reopens ?? null,
			...(entry.reason !== undefined ? { reason: entry.reason } : {}),
			...(entry.scope !== undefined ? { scope: entry.scope } : {}),
			...(entry.reconsiderIf !== undefined ? { reconsiderIf: entry.reconsiderIf } : {}),
		}));

		let discussions: ResumeReport["discussions"] = null;
		if (node && phaseDir && decisionContext) {
			discussions = {
				path: decisionContext.path,
				current: decisionContext.current.map((entry) => ({
					id: entry.id,
					phaseId: entry.phaseId,
					qualifiedId: entry.qualifiedId,
					status: entry.status,
					summary: entry.summary,
				})),
				pending: pendingEntries.map((entry) => ({
					id: entry.id,
					phaseId: entry.phaseId,
					qualifiedId: entry.qualifiedId,
					status: "reopened",
					summary: entry.summary,
					reopens: entry.reopens ?? null,
				})),
				historyCount: decisionContext.historyCount,
			};
		}

		const researchContext: ResumeReport["researchContext"] = {
			question: node ? node.oneLine : null,
			model: synthesis.method.summary.length > 0 ? synthesis.method.summary : null,
			assumptions,
			conclusion,
			conditions,
			limits,
			negativeResults,
			rejectedRoutes,
			openQuestions,
			activeDecisions,
			reopenedDecisions,
		};
		let formalDiscussions: ResumeReport["formalDiscussions"] = [];
		if (node && phaseDir) {
			try {
				formalDiscussions = listFormalDiscussions(paths.projectRoot, node.id, phaseDir.relativePath).documents.map(
					(doc) => {
						const withdrawn =
							doc.status === "decided" &&
							!state.currentSynthesis.activeDecisions.some(
								(d) =>
									d.nodeId === node.id &&
									(d.refs.includes(doc.path) ||
										d.summary.startsWith("[save-work " + doc.id + "]") ||
										d.summary.startsWith("[Discuss " + doc.id + "]")),
							);
						return {
							id: doc.id,
							title: doc.title,
							status: withdrawn ? "withdrawn" : doc.status,
							summary: doc.summary,
							path: doc.path,
						};
					},
				);
			} catch {
				formalDiscussions = [];
			}
		}
		const todos = state.todos
			.filter((todo) => todo.status !== "done")
			.map((todo) => (todo.nodeId ?? "project") + " " + todo.id + ": " + todo.text);
		// Show only the last state of each scoped receipt. Historical versions remain in CONTEXT.
		const receipts = parseSaveWorkReceipts(contextText);
		if (receipts.errors.length) warnings.push("Check invalid Save Work receipts in CONTEXT.md before continuing.");
		const priority = (row: (typeof receipts.receipts)[number]) =>
			["withdrawn", "rejected", "blocked"].includes(row.status)
				? 2
				: row.kind === "result" || row.kind === "decision"
					? 1
					: 0;
		const recentEvents = Object.values(receipts.latest)
			.filter((row) => !row.phaseId || !scope.phaseId || row.phaseId === scope.phaseId)
			.sort((a, b) => priority(b) - priority(a) || Date.parse(b.at) - Date.parse(a.at))
			.slice(0, 6)
			.map((row) =>
				[row.at, row.phaseId, row.id, row.status, row.summary, row.source, ...row.refs].filter(Boolean).join(" "),
			);
		contextRecent = [...recentEvents, ...contextRecent].slice(0, 20);
		let execution: ReturnType<typeof currentRunReceipt>;
		if (node && node.status !== "accepted" && node.status !== "archived") {
			try {
				execution = currentRunReceipt(paths, node.id, node.keyInfo.currentPlan);
			} catch {
				blockers.push("Check unreadable run receipts before continuing");
			}
		}
		if (execution && !execution.ready)
			blockers.push(
				[execution.updatedAt, execution.runId, execution.status, ...execution.issues, execution.path].join(" "),
			);
		let nextAction = nextActionFor(node);
		if (blockers.length) nextAction = { summary: "核对在途任务、版本或缺口，先不要重新派发", reason: blockers[0] };
		else if (execution?.ready && node?.keyInfo.planState !== "done")
			nextAction = { summary: "核对已交付成果和限制，再按权限标记工作完成", reason: execution.path };
		else if (node?.keyInfo.planState === "none" && (openQuestions.length || formalDiscussions.length || todos.length))
			nextAction = {
				summary: openQuestions[0] ?? todos[0] ?? "回看讨论依据与未决分歧",
				reason: formalDiscussions.at(-1)?.path ?? "Pending work",
			};
		const report: ResumeReport = {
			...resumeSshJobs(paths),
			todos,
			execution,
			formalDiscussions,
			project: { name: state.project.name, mode: state.project.mode },
			stateHash: loaded.stateHash,
			focus: { phaseId: node?.id ?? null, planId: node?.keyInfo.currentPlan ?? null },
			phase: node
				? {
						id: node.id,
						kind: node.kind,
						status: node.status,
						title: node.title,
						oneLine: node.oneLine,
						keyResult: node.keyInfo.keyResult ?? null,
						nextStep: node.keyInfo.nextStep ?? null,
						planState: node.keyInfo.planState,
						currentPlan: node.keyInfo.currentPlan,
					}
				: null,
			plan: planReport,
			researchContext,
			roadmapOverview,
			contextOverview,
			contextRecent,
			handoff,
			discussions,
			results: {
				total: phaseRecords.length,
				recent,
				selected: selectedEntries,
			},
			guides: listGuidePaths(paths),
			recentActivity: state.recentActivity.slice(0, 10).map((item) => ({
				at: item.at,
				kind: item.kind,
				...(item.nodeId ? { nodeId: item.nodeId } : {}),
				summary: item.summary,
			})),
			nextAction,
			blockers,
			warnings,
		};
		const lightHandoff = renderLightHandoff(report);
		return okRead({ ...report, lightHandoff }, warnings.length > 0 ? warnings : undefined);
	} catch (error) {
		return failFromError(error);
	}
}

function renderLightHandoff(report: ResumeReport): NonNullable<ResumeReport["lightHandoff"]> {
	const complex =
		report.blockers.length > 0 ||
		report.researchContext.openQuestions.length > 2 ||
		report.researchContext.activeDecisions.length > 2 ||
		report.results.selected.length > 2 ||
		(report.formalDiscussions?.length ?? 0) > 3;
	const maxChars = complex ? 2400 : 1200;
	const detailHint =
		"For evidence, read STATE.md, CONTEXT.md, state/state.json or call workflow_read inspect/records/result_show; do not preload the full history.";
	type Line = { readonly label: string; readonly text: string };
	const entries: Line[] = [];
	const add = (label: string, value: string | null | undefined, max = 500) => {
		if (!value || value.trim().length === 0) return;
		const trimmed = value.trim();
		entries.push({ label, text: trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed });
	};
	const joinList = (items: readonly string[], maxItems: number, maxItem: number) =>
		items
			.slice(0, maxItems)
			.map((item) => {
				const value = item.trim();
				return value.length > maxItem ? `${value.slice(0, maxItem - 1)}…` : value;
			})
			.filter(Boolean)
			.join("; ");
	// Priority order: blockers/corrections and current direction first, then adopted
	// basis and limits; recent context is lowest priority.
	add("Project", `${report.project.name} (${report.project.mode})`);
	if (report.blockers.length > 0) add("Blockers", joinList(report.blockers, 4, 260), 1100);
	add("Next action", `${report.nextAction.summary} (${report.nextAction.reason})`, 500);
	if (report.phase) {
		add("Phase", `${report.phase.id} [${report.phase.status}/${report.phase.planState}] ${report.phase.title}`, 320);
		add("Plan", report.phase.currentPlan);
		add("Key result", report.phase.keyResult, 360);
		add("Next step", report.phase.nextStep, 360);
	}
	if (report.todos?.length) add("Todos", joinList(report.todos, 4, 120));
	add("Focus", `${report.focus.phaseId ?? "none"}/${report.focus.planId ?? "none"}`);
	if (report.handoff) add("Handoff", report.handoff.replace(/\s+/g, " "), 520);
	if (report.formalDiscussions && report.formalDiscussions.length > 0) {
		const activeFormal = report.formalDiscussions.filter(
			(doc) => doc.status !== "superseded" && doc.status !== "rejected" && doc.status !== "withdrawn",
		);
		if (activeFormal.length > 0) {
			add(
				"Formal discussions",
				activeFormal
					.slice(-6)
					.map((doc) => `${doc.id} [${doc.status}] ${doc.title}`.slice(0, 120))
					.join("; "),
				760,
			);
		}
	}
	if (report.results.selected.length > 0) {
		add(
			"Selected results",
			report.results.selected
				.slice(0, 6)
				.map((row) => `${row.qualifiedId} (${row.outcome}) ${row.description ?? ""}`.trim().slice(0, 200))
				.join("; "),
			1200,
		);
	}
	if (report.researchContext.conclusion) add("Conclusion", report.researchContext.conclusion, 480);
	if (report.researchContext.limits.length > 0) {
		add("Limits", joinList(report.researchContext.limits, 5, 220), 1000);
	}
	if (report.researchContext.negativeResults.length > 0) {
		add("Negative results", joinList(report.researchContext.negativeResults, 5, 220), 1000);
	}
	if (report.researchContext.openQuestions.length > 0) {
		add("Open questions", joinList(report.researchContext.openQuestions, 5, 180), 820);
	}
	if (report.remoteJobs?.length)
		add(
			"SSH · local receipts",
			report.remoteJobs
				.slice(0, 3)
				.map((j) => [j.alias, j.scheduler, j.jobId ?? "unknown", j.status, j.observedAt ?? j.planId].join(" "))
				.join(" · "),
			280,
		);
	if (report.contextRecent.length > 0) {
		add("Recent context", joinList(report.contextRecent, 4, 240), 900);
	}
	const bodyLimit = Math.max(1, maxChars - detailHint.length - 80);
	const kept: string[] = [];
	const omitted: string[] = [];
	let used = 0;
	for (const entry of entries) {
		const rendered = `${entry.label}: ${entry.text}`;
		if (used + rendered.length + 1 <= bodyLimit) {
			kept.push(rendered);
			used += rendered.length + 1;
		} else {
			omitted.push(entry.label);
		}
	}
	const truncated = omitted.length > 0;
	const omissionNote = truncated
		? `Omitted: ${omitted.join(", ")} (truncated; read the full report or files for details).`
		: "";
	const text = `${kept.join("\n")}${omissionNote ? `\n${omissionNote}` : ""}\n${detailHint}`;
	return { text, maxChars, truncated, detailHint };
}

export function previewResume(
	input: { readonly projectRoot: string; readonly phaseId?: string },
	options: ResumeOptions = {},
): WorkflowResult<ResumeReport> {
	try {
		const paths = resolveStoragePaths(input.projectRoot);
		return buildResumeReport(paths, input, options);
	} catch (error) {
		return failFromError(error);
	}
}
