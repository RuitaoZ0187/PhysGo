import { join } from "node:path";
import { buildStateView, DISCUSSION_NOTICE, readSchema } from "../../reference/adapter.ts";
import { buildSavePlan } from "../../reference/src/save.ts";
import { resumeSshJobs } from "../engine/connectors/ssh.ts";
import { WorkflowOperationError } from "../engine/contracts/ports.ts";
import { existsSync } from "../engine/files.ts";
import { readLegacyReferences } from "../engine/references/legacy.ts";
import { resolveStoragePaths } from "../engine/storage/index.ts";
import { inputDigest, isPlainObject, validateNoForbiddenKeys } from "./contract.ts";
import { ownerReads } from "./owner-exec.ts";
import { recordQueryParameters } from "./record-query.ts";
import { SavePlanError } from "./repository-content-plan.ts";
import { contractMode, contractReadOps, contractSummary, readContract } from "./repository-contract.ts";
import { discussionHealth, discussionView } from "./repository-discussion.ts";
import { readFrozenReview } from "./repository-freeze.ts";
import { validateRepositoryMirror } from "./repository-mirror.ts";
import { inspectPendingSave } from "./repository-pending.ts";
import { phaseDecimal, phaseResolution } from "./repository-phase-write.ts";
import {
	document,
	objectFile,
	type PlanConflict,
	phaseDirectories,
	phaseDocuments,
	planConflictMessage,
	projectSource,
	projectTitle,
	type Row,
	readForView,
	readPhaseDocuments,
	record,
} from "./repository-plan.ts";
import { reviewPreflight } from "./repository-preflight.ts";
import {
	repositoryConventions,
	repositoryDeficiencies,
	repositoryResults,
	repositorySelection,
	synthesisWarnings,
} from "./repository-records.ts";
import { runPlanGate } from "./repository-run.ts";
import { readBriefStatus, verifyBrief, verifyBriefFields } from "./repository-run-brief.ts";
import {
	buildPhaseView,
	buildProgressView,
	buildResumeView,
	buildSnapshot,
	contextExcerpt,
	normalizePhaseNumber,
	normalizePlanKey,
} from "./repository-views.ts";

const ops = [
	...ownerReads,
	"review_snapshot",
	"save_plan",
	"save_work_snapshot",
	"snapshot",
	"phase",
	"phase_resolve",
	"discussion",
	"state",
	"resume",
	"conventions",
	"phase_next_decimal",
	"inspect",
	"result_show",
	"result_search",
	"deficiency_report",
	...contractReadOps,
	"verify_brief",
	"brief_status",
	"brief_list",
];
export const repositoryParameters = {
	type: "object",
	additionalProperties: false,
	required: ["op"],
	properties: {
		...readSchema.properties,
		op: {
			type: "string",
			enum: ops,
			description:
				"Read the active repository's PhysGo/state.json and phase documents. Read-only. Use resume to restore current phase, plan, handoff and context.",
		},
		source: { type: "string" },
		offset: { type: "integer", minimum: 0 },
		phase: { type: "string" },
		snapshotId: {
			type: "string",
			pattern: "^rs-[0-9a-f]{16}$",
			description: "Frozen evidence identifier for review_snapshot.",
		},
		plan: { type: "string", description: "Required NN-MM for run_plan. Optional plan for review_preflight." },
		query: { type: "string" },
		limit: { type: "number", description: "inspect references: optional bounded limit 1..100." },
		...recordQueryParameters,
		...verifyBriefFields,
		includeExpired: { type: "boolean" },
		path: { type: "string", description: "Project-relative JSON file for contract_validate." },
		mode: contractMode,
		payload: {
			type: "object",
			description:
				"inspect: target=state|project|context|roadmap|phase|plan|discussion|capabilities|references|connectors|manuscript, phaseId?, planId?, query? (references reads legacy PhysGo/reference/<key> scan only; never writes). For SSH use target=connectors, connector=ssh for local settings. portAvailable does not verify remote access. In terminal mode targets excludes OpenSSH aliases. Only for a requested live check add action=srvstatus, alias, optionally scheduler and jobId. resume: phaseId?.",
		},
	},
};

function string(...values: unknown[]) {
	const found = values.find((v) => typeof v === "string" && v.trim());
	return typeof found === "string"
		? found
				.replace(/[\p{Cc}\p{Cf}]/gu, " ")
				.trim()
				.slice(0, 500)
		: "";
}
function numberId(value: unknown) {
	if (typeof value === "number" && Number.isSafeInteger(value)) value = String(value);
	if (typeof value !== "string" || !/^\d{1,3}(?:\.\d{1,3}){0,4}$/.test(value)) throw new Error("Invalid phase number");
	return normalizePhaseNumber(value)!;
}
function knownKeys(row: Row, allowed: string[]) {
	if (!Object.keys(row).every((k) => allowed.includes(k))) throw new Error("Unsupported project query options");
}
// The roadmap is human-authored. Compare only explicit headings, never prose
// about an earlier phase or example markup in comments and code blocks.
function roadmapWarnings(text: string, current: string) {
	const warnings = new Set<string>();
	let fence = "";
	for (const line of text.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/)) {
		const mark = /^ {0,3}(~{3,}|\x60{3,})/.exec(line)?.[1];
		if (mark) {
			if (!fence) fence = mark;
			else if (mark.startsWith(fence) && line.trim() === mark) fence = "";
			continue;
		}
		if (fence) continue;
		const match = /^ {0,3}#{1,6}\s+(?:Current Phase|当前阶段)\s*[:：]\s*(\d+(?:\.\d+)*)(?![\d.])/i.exec(line);
		const phase = match && normalizePhaseNumber(match[1]);
		if (phase && phase !== current) {
			warnings.add(`ROADMAP.md · Current Phase ${phase} differs from state.json · current_phase ${current}`);
		}
	}
	return [...warnings];
}
function partialReport(
	planConflicts: PlanConflict[],
	gaps: string[] = [],
	unavailablePlans: PlanConflict[] = [],
	warnings: string[] = [],
) {
	if (!planConflicts.length && !gaps.length) return {};
	return {
		complete: false,
		incompleteReason: gaps.length
			? "Some sources could not be checked. Only confirmed plan conflicts are counted." +
				(unavailablePlans.some((plan) => plan.unverifiedSection)
					? " Unreadable phase PLAN files may hide further duplicates."
					: "")
			: "Competing plan sources. Neither takes precedence.",
		...(planConflicts.length ? { planConflicts } : {}),
		...(gaps.length ? { unavailableSources: gaps } : {}),
		...(unavailablePlans.length ? { unavailablePlans } : {}),
		warnings: [...planConflicts.map(planConflictMessage), ...gaps, ...warnings],
	};
}
function readProject(
	root: string,
	input: Row,
	canSave: boolean,
	preflight?: () => unknown,
	allowRoot?: (dir: string) => boolean,
	applyOps: readonly string[] = [],
	planReads?: Map<string, string>,
) {
	const op = String(input.op);
	if (typeof input.op !== "string" || !ops.includes(op) || !validateNoForbiddenKeys(input).ok)
		throw new Error("Unsupported operation");
	const flat =
		op === "review_preflight" ||
		op === "phase_next_decimal" ||
		op === "phase" ||
		op === "discussion" ||
		op === "resume";
	knownKeys(input, [
		"op",
		...(flat ? ["phase"] : []),
		...(op === "review_preflight" || op === "run_plan" ? ["plan"] : []),
		...(op === "review_snapshot" ? ["snapshotId"] : []),
		...(op === "phase_resolve" ? ["query"] : []),
		...(op === "contract_validate" ? ["path", "mode"] : []),
		...(op === "brief_status" ? ["briefId"] : op === "brief_list" ? ["includeExpired"] : []),
		...(op === "verify_brief" ? Object.keys(verifyBriefFields) : []),
		...(op === "result_show"
			? ["resultId"]
			: op === "result_search"
				? ["term"]
				: op === "deficiency_report"
					? ["since"]
					: []),
		...(["inspect", "resume", "health"].includes(op) ? ["payload"] : []),
	]);
	if (input.payload !== undefined && (!isPlainObject(input.payload) || input.phase !== undefined))
		throw new Error("Expected a single parameter format");
	const payload = record(input.payload);
	knownKeys(
		payload,
		op === "inspect" ? ["target", "phaseId", "planId", "query", "limit"] : op === "resume" ? ["phaseId"] : [],
	);
	const target = op === "inspect" ? payload.target : op === "health_fix_preview" ? "health" : op;
	if (
		typeof target !== "string" ||
		![
			"snapshot",
			"progress",
			"phase",
			"phase_resolve",
			"discussion",
			"state",
			"state_validate",
			"resume",
			"health",
			"conventions",
			"phase_next_decimal",
			"project",
			"context",
			"roadmap",
			"plan",
			"capabilities",
			"references",
			...(op === "inspect"
				? []
				: [
						"review_snapshot",
						"run_plan",
						"review_preflight",
						"save_plan",
						"result_show",
						"result_search",
						"deficiency_report",
						...contractReadOps,
						"verify_brief",
						"brief_status",
						"brief_list",
					]),
		].includes(target)
	)
		throw new Error("Unavailable in this repository");

	const base = join(root, "PhysGo");
	const path = "PhysGo/state.json";
	const state = projectSource("state.json", () => objectFile(base, "state.json"));
	if (!state || !Object.keys(state).length)
		throw new Error("PhysGo/state.json · Expected a nonempty project state object");
	const source = { path, stateHash: inputDigest(state), readOnly: true };
	if (target === "references") {
		const scan = readLegacyReferences(root, { query: payload.query, limit: payload.limit });
		if (!scan.ok) {
			throw new WorkflowOperationError(scan.error.code, scan.error.message, scan.error.details);
		}
		return { ...source, ...scan.data };
	}
	if (op === "contract_validate") return { ...source, ok: true, ...readContract(root, input, allowRoot).validation };
	if (op === "contract_summary") return { ...source, ...contractSummary(state.project_contract) };
	if (op === "brief_status" || op === "brief_list") return { ...source, ...readBriefStatus(base, input, allowRoot) };
	if (op === "verify_brief") return { ...source, ...verifyBrief(base, input, allowRoot) };
	if (op === "run_plan") return { ...source, ...runPlanGate(base, input.plan, allowRoot) };
	if (op === "review_snapshot") return { ...source, ...readFrozenReview(base, input.snapshotId) };
	if (target === "state") {
		const mode = /^- mode:\s*(standard|free)\s*$/m.exec(document(base, "PROJECT.md"))?.[1];
		return { ...source, ...buildStateView(state, mode ?? null), state };
	}
	if (target === "capabilities")
		return {
			...source,
			enabled: {
				tools: ["workflow_read", ...(canSave ? ["workflow_apply"] : [])],
				ops: {
					read: ops,
					apply: canSave ? applyOps : [],
				},
			},
			storage: "PhysGo",
			saveScope: canSave ? "context_entry" : undefined,
			saveContent: canSave,
		};
	if (op === "result_show" || op === "result_search") return { ...source, ...repositoryResults(root, state, input) };
	if (op === "deficiency_report") return { ...source, ...repositoryDeficiencies(root, input) };
	if (target === "conventions") return { ...source, ...repositoryConventions(base, state) };
	const position = record(state.position);
	const current = position.current_phase ?? position.currentPhase ?? record(state.focus).nodeId ?? state.current_phase;
	const currentPhase =
		current === undefined || current === null || current === "" || current === "-"
			? null
			: projectSource("state.json · current_phase", () => numberId(current));
	const query = op === "phase_resolve" ? input.query : (input.phase ?? payload.phaseId);
	const gaps: string[] = [];
	const viewGaps = [
		"resume",
		"phase",
		"phase_resolve",
		"discussion",
		"plan",
		"health",
		"state_validate",
		"snapshot",
		"progress",
	].includes(target)
		? gaps
		: undefined;
	const focus =
		["resume", "phase", "discussion", "plan", "state_validate"].includes(target) &&
		(target === "resume" || target === "state_validate" || query !== undefined || target === "plan")
			? query !== undefined
				? numberId(query)
				: currentPhase
			: undefined;
	const phases =
		readForView(focus === undefined && target !== "health" ? undefined : viewGaps, "phases", () =>
			phaseDirectories(base, focus, target === "health" ? gaps : undefined),
		) ?? [];
	const resolved = target === "phase_resolve" ? phaseResolution(base, query, phases) : undefined;
	if (resolved && !resolved.ok) return { ...source, ...resolved };
	const id = resolved?.phase_number ?? (query !== undefined ? numberId(query) : currentPhase);
	if (target === "phase_next_decimal" && query !== undefined && id)
		return { ...source, ...phaseDecimal(base, id, phases) };
	if (
		["review_preflight", "phase", "discussion", "phase_resolve", "phase_next_decimal"].includes(op) &&
		query === undefined
	)
		throw new Error("Provide a phase number");
	const phase = phases.find((p) => p.phaseId === id);
	if (query !== undefined && !phase && id !== currentPhase && !gaps.length) throw new Error("Phase not found");
	if (focus && !phase && !gaps.length) gaps.push(["PhysGo/phases", focus, "Phase directory missing"].join(" · "));
	if (op === "review_preflight") {
		if (!id || !phase) throw new Error("Phase directory not found");
		return { ...source, ...reviewPreflight(base, id, phaseDocuments(base, phase), input.plan) };
	}
	const currentName = string(
		position.current_phase_name,
		position.currentPhaseName,
		phases.find((p) => p.phaseId === currentPhase)?.title,
	);
	const currentPlan = string(position.current_plan, position.currentPlan);
	if (op === "save_plan") {
		const docs = phase ? phaseDocuments(base, phase) : undefined;
		const pendingSave = inspectPendingSave(base, phase?.dirName);
		const mirror = validateRepositoryMirror(state, document(base, "STATE.md"));
		const pendingMirror = state.mirror_sync_pending === true;
		const t6 = record(preflight?.());
		const { unresolvedKeys, ...dispositions } = record(t6.dispositions);
		void unresolvedKeys;
		// Use the shared read-only planner. Only the native writer can commit a reviewed save.
		const plan = buildSavePlan({
			resume: {
				state_exists: true,
				state_json_valid: true,
				phase_number: currentPhase,
				phase_status: docs?.status,
				position: { current_phase: currentPhase, current_plan: currentPlan, status: position.status },
			},
			projectRoot: ".",
			statePayload: state,
			stateValidation: { ...mirror, mirror_sync_pending: pendingMirror },
			t6: preflight ? { ...t6, closure: { allowed: t6.closureAllowed, blockers: t6.blockers } } : undefined,
			now: new Date().toISOString(),
		});
		const blockers = [...plan.blockers];
		const block = (code: string, detail: string) => {
			if (!blockers.some((item) => item.code === code)) blockers.push({ code, detail });
		};
		if (pendingSave)
			block("active_save_receipt", "Inspect pendingSave. Use save_recover only if action is finish or restore.");
		if (!canSave) block("read_only", "No project writer available.");
		if (!phase) block("phase_missing", "No current phase directory.");
		const planId = normalizePlanKey(currentPlan);
		if (currentPlan && (!docs?.valid || !planId || !docs.plans.get(planId)?.content))
			block("plan_missing", "Resolve the current declared plan before recording an entry.");
		if (mirror.valid !== true || mirror.diverged !== false)
			block("state_validation_missing", "State or its mirror cannot be verified.");
		if (t6.complete !== true)
			block(preflight ? "t6_incomplete" : "t6_not_provided", "No verified dispositions or post-save readback.");
		return {
			...source,
			...plan,
			preconditions: {
				...plan.preconditions,
				resumeStatus: phase ? plan.preconditions.resumeStatus : "phase_missing",
				stateValid: mirror.valid,
				stateDiverged: existsSync(join(base, "STATE.md")) ? mirror.diverged : null,
			},
			t6: preflight ? { ...plan.t6, ...t6, dispositions } : plan.t6,
			t6Candidates: t6.t6Candidates ?? null,
			blockers,
			readyToCommit: false,
			saveScope: canSave ? "context_entry" : null,
			saveContent: canSave && !pendingSave,
			pendingSave,
			saveGuidance:
				"Use save_content with current preconditions and reviewed dispositions. Clearing dirty requires approval and verified readback. Confirm plan closure and phase decisions separately.",
		};
	}
	const projectText = readForView(viewGaps, "PROJECT.md", () => document(base, "PROJECT.md")) ?? "";
	const projectName = string(
		record(state.project_reference).project_name,
		state.project_name,
		record(state.project).name,
		state.name,
		projectTitle(projectText),
		root.split("/").at(-1),
	);

	const mode = string(
		state.mode,
		record(state.project).mode,
		/^- mode:\s*(standard|free)\s*$/m.exec(projectText)?.[1],
	);
	const project = {
		...state,
		project_name: projectName,
		mode,
		project_root: ".",
		state_exists: true,
		state_json_valid: true,
		roadmap_exists:
			target === "resume" || target === "state_validate"
				? undefined
				: readForView(viewGaps, "ROADMAP.md", () => existsSync(join(base, "ROADMAP.md"))),
		active_anchors: record(state.project_contract).active_anchors,
	};
	const progress = {
		position: {
			...position,
			current_phase: currentPhase,
			current_phase_name: currentName,
			current_plan: currentPlan,
			total_phases: target === "resume" ? position.total_phases : phases.length,
		},
		next_action: state.next_action,
	};
	const basic = buildSnapshot({ project, progress });
	const projectView = basic.project;
	const pos = basic.position;
	const planScope = target === "health" ? "all_phases" : id;
	const scope =
		target === "health"
			? "State, mirror and all phase plans"
			: (id ? "Phase " + id + " plans only" : "No selected phase") + ". Use workflow_read health for all phases.";
	if (target === "health" || target === "state_validate") {
		const drift: string[] = [];
		const mirror = validateRepositoryMirror(
			state,
			readForView(gaps, "STATE.md", () => document(base, "STATE.md")) ?? "",
			target === "health" ? drift : undefined,
		);
		const warnings = [...mirror.issues];
		const discussions = target === "health" ? discussionHealth(state, warnings) : undefined;
		if (target === "health") warnings.push(...synthesisWarnings(state));
		if (drift.length) warnings.push(`STATE.md differs from state.json · ${drift.join(", ")}`);
		if (inspectPendingSave(base, phase?.dirName))
			warnings.push("Interrupted save. Inspect the save_plan receipt before further writes.");
		if (mirror.valid === null || mirror.diverged === null) warnings.push("Unverified state or mirror");
		if (state.mirror_sync_pending === true) warnings.push("State mirror synchronization pending");
		if (currentPhase && !phase && !gaps.some((gap) => gap.startsWith("PhysGo/phases")))
			gaps.push(["PhysGo/phases", currentPhase, "Current phase directory missing"].join(" · "));
		if (target === "health" && currentPhase && project.roadmap_exists) {
			const roadmap = readForView(gaps, "ROADMAP.md", () => document(base, "ROADMAP.md"));
			if (roadmap !== undefined) warnings.push(...roadmapWarnings(roadmap, currentPhase));
		}
		const planConflicts: PlanConflict[] = [];
		const unavailablePlans: PlanConflict[] = [];
		for (const p of phases) {
			const docs = readForView(gaps, join("phases", p.dirName), () => readPhaseDocuments(base, p, { gaps }));
			if (!docs) continue;
			if (discussions)
				readForView(gaps, join("phases", p.dirName, docs.discussion ?? "DISCUSSION.md"), () =>
					discussions.phase(p.phaseId, docs),
				);
			unavailablePlans.push(...docs.unavailablePlans);
			planConflicts.push(...docs.planConflicts);
			if (p !== phase || docs.incomplete) continue;
			if (docs.file && !docs.valid)
				warnings.push("Plan is incomplete or its type declaration does not match the phase");
			const key = normalizePlanKey(currentPlan) ?? currentPlan;
			if (currentPlan && !docs.plans.has(key) && !docs.planConflicts.some((c) => c.planId === key))
				warnings.push("Current plan not declared");
		}
		discussions?.finish();
		return {
			...source,
			ok:
				!gaps.length &&
				!planConflicts.length &&
				!warnings.length &&
				mirror.valid === true &&
				mirror.diverged === false,
			valid: mirror.valid,
			diverged: mirror.diverged,
			issues: mirror.issues,
			...(drift.length ? { mirrorDifferences: drift } : {}),
			mirror_sync_pending: state.mirror_sync_pending === true,
			project: projectView,
			...(target === "health" ? { phaseCount: phases.length } : {}),
			planScope,
			scope,
			complete: false,
			warnings,
			incompleteReason: "Local checks only. This result does not include the full project diagnostics.",
			...partialReport(planConflicts, gaps, unavailablePlans, warnings),
		};
	}
	if (target === "snapshot" || target === "progress") {
		let budget = 16 * 1024 * 1024;
		const planConflicts: PlanConflict[] = [];
		const unavailablePlans: PlanConflict[] = [];
		const raws = phases.map((p) => {
			const d = readPhaseDocuments(base, p, { gaps });
			unavailablePlans.push(...d.unavailablePlans);
			planConflicts.push(...d.planConflicts);
			budget -= JSON.stringify([d.raw, d.planConflicts, d.unavailablePlans]).length;
			if (budget < 0) throw new Error("Project metadata too large");
			return d.raw;
		});
		const partial = partialReport(planConflicts, gaps, unavailablePlans);
		if (target === "progress") {
			const next =
				gaps.length || planConflicts.some((c) => c.phaseId === currentPhase) ? undefined : progress.next_action;
			return {
				...source,
				project: projectView,
				...buildProgressView({ ...progress, next_action: next, phases: raws }),
				...partial,
			};
		}
		return {
			...source,
			...buildSnapshot({ project, progress, phasePayloads: raws }),
			phaseCount: phases.length,
			...partial,
		};
	}
	if (target === "context" || target === "roadmap" || target === "project") {
		const file = `${target.toUpperCase()}.md`;
		const text = target === "project" ? projectText : document(base, file);
		const path = `PhysGo/${file}`;
		if (text.length <= 32000)
			return { ...source, project: projectView, document: path, content: text, truncated: false };
		// read uses one-based line and UTF-16 positions within the first line.
		// Leave the entire last code point and any split CRLF to that call.
		const cut = /[\uD800-\uDBFF]/.test(text[31999]!) || text.slice(31999, 32001) === "\r\n" ? 31999 : 32000;
		const content = text.slice(0, cut);
		const offset = content.split("\n").length;
		const charOffset = cut - content.lastIndexOf("\n");
		return {
			...source,
			project: projectView,
			document: path,
			content,
			truncated: true,
			nextRead: { path, offset, charOffset, limit: 40 },
			...(target === "context" ? { tailRead: { path, tail: 20 } } : {}),
		};
	}
	const docs = phase
		? readForView(viewGaps, join("phases", phase.dirName), () => readPhaseDocuments(base, phase, { gaps: viewGaps }))
		: undefined;
	const conflicts = docs?.planConflicts ?? [];
	const discussion =
		docs && id && (target === "discussion" || target === "phase" || target === "phase_resolve")
			? readForView(viewGaps, join("phases", docs.raw.phase_dir, docs.discussion ?? "DISCUSSION.md"), () =>
					discussionView(docs, id),
				)
			: undefined;
	const partial = partialReport(conflicts, gaps, docs?.unavailablePlans);
	const rawPhase = docs
		? {
				...docs.raw,
				...(discussion
					? {
							discussion_count: discussion.count,
							discussion_open_count: discussion.openCount,
							discussion_recent: discussion.entries.slice(-5),
						}
					: {}),
			}
		: id
			? { phase_number: id, phase_found: gaps.length ? undefined : false }
			: {};
	const summary = {
		...buildPhaseView(rawPhase),
		title: string(id === currentPhase ? currentName : null, phase?.title),
	};
	if (target === "phase" || target === "phase_resolve") {
		if (!id) return { ...source, phases };
		if (!phase && !gaps.length) throw new Error("Phase directory not found");
		return { ...source, ...summary, ...resolved, phase: id, phaseUid: docs?.meta?.phase_id, ...partial };
	}
	if (target === "discussion" || target === "plan") {
		if (!docs && gaps.length) return { ...source, phaseId: id, ...partial };
		if (!docs) throw new Error("Phase directory not found");
		if (target === "discussion") {
			return { ...source, ...summary, ...discussion, notice: DISCUSSION_NOTICE, ...partial };
		}
		const key = normalizePlanKey(payload.planId ?? (id === currentPhase ? currentPlan : undefined));
		const conflict = conflicts.find((c) => c.planId === key);
		const unavailable = docs.unavailablePlans.filter((c) => c.planId === key);
		if (conflict || unavailable.length)
			return {
				...source,
				phaseId: id,
				planId: key,
				...partialReport(conflict ? [conflict] : [], gaps, unavailable),
			};
		const entry = key && id && key.startsWith(`${id}-`) ? docs.plans.get(key) : undefined;
		if (!entry && key && docs.incomplete) return { ...source, phaseId: id, planId: key, ...partial };
		if (!entry) throw new Error("Specify an existing plan");
		const content =
			entry.content ??
			readForView(gaps, join("phases", docs.raw.phase_dir, entry.file), () => document(docs.dir, entry.file, true));
		if (content === undefined) return { ...source, phaseId: id, planId: key, ...partialReport([], gaps) };
		const first = docs.plans.values().next().value?.start;
		const shared = entry.content && first ? docs.sharedText?.slice(0, first).trimEnd() : undefined;
		if (
			canSave &&
			key &&
			entry.content &&
			docs.valid &&
			!docs.incomplete &&
			!docs.planConflicts.length &&
			content.length <= 32000
		)
			planReads?.set(key, docs.version());

		return {
			...source,
			phaseId: id,
			planId: key,
			file: entry.file,
			...(shared ? { shared: shared.slice(0, 2400), sharedTruncated: shared.length > 2400 } : {}),
			...partialReport([], gaps, docs.unavailablePlans),
			content: content.slice(0, 32000),
			truncated: content.length > 32000,
		};
	}
	const handoff = record(record(state.continuation).handoff);
	const next = string(
		state.next_action,
		record(state.next_action).summary,
		position.next_step,
		state.next_step,
		handoff.stopped_at,
	);
	const otherPhase = !!id && id !== currentPhase;
	const selected = repositorySelection(state)?.filter((r) => !r.phase || normalizePhaseNumber(r.phase) === id);
	const view = buildResumeView({
		resume: { ...project, ...rawPhase, ...(otherPhase ? { continuation: undefined } : {}) },
		currentPlan: otherPhase ? undefined : currentPlan,
		contextText: readForView(viewGaps, "CONTEXT.md", () => document(base, "CONTEXT.md")),
		next: state.next_action,
	});
	return {
		...source,
		...view,
		...resumeSshJobs(resolveStoragePaths(root)),
		...(selected
			? {
					selectedResults: selected.slice(0, 10).map((r) => ({
						id: r.id,
						phase: r.phase,
						summary: String(r.description ?? r.summary ?? "").slice(0, 300),
					})),
					selectedResultsOmitted: Math.max(0, selected.length - 10),
				}
			: {}),
		project: projectView,
		position: pos,
		phase: summary,
		planScope,
		scope,
		...(conflicts.length || gaps.length
			? {
					...partialReport(
						conflicts,
						gaps,
						docs?.unavailablePlans,
						Array.isArray(view.warnings) ? view.warnings : [],
					),
					status: conflicts.length || view.status === "conflict" ? "conflict" : "partial",
					reasons: [
						...(Array.isArray(view.reasons) ? view.reasons : []),
						...(conflicts.length ? ["AMBIGUOUS_PLAN"] : []),
						...(gaps.length ? ["UNAVAILABLE_SOURCE"] : []),
					],
					readOnlyNotice:
						"Partial read only. Resolve missing or competing sources before relying on them. Other authorized work can continue.",
				}
			: otherPhase
				? {}
				: { nextAction: next }),
		// Global tasks must not become suggested actions for a different phase.
		...(otherPhase
			? {
					projectWork: {
						phaseId: currentPhase,
						...resumeItems(state),
						...(conflicts.length || gaps.length ? {} : { nextAction: next }),
					},
				}
			: resumeItems(state)),
	};
}
// Prioritize current work over historical results when proposing the next step.
function resumeItems(state: Record<string, unknown>) {
	const result: Record<string, string[]> = {};
	const omitted: Record<string, number> = {};
	for (const [key, raw] of [
		["openQuestions", state.open_questions],
		["pendingTodos", state.pending_todos],
		["blockers", state.blockers],
		["negativeResults", state.negative_results],
		["synthesisLimits", record(state.current_synthesis).limits_and_unresolved],
		["synthesisNegatives", record(state.current_synthesis).negative_results],
	] as const) {
		const items = Array.isArray(raw) ? raw : [];
		if (!items.length && ["negativeResults", "synthesisLimits", "synthesisNegatives"].includes(key)) continue;
		const kept: string[] = [];
		let left = 3200;
		for (const item of items) {
			const line = typeof item === "string" ? item : JSON.stringify(item);
			if (kept.length === 20 || Buffer.byteLength(line) > left) break;
			kept.push(line);
			left -= Buffer.byteLength(line);
		}
		result[key] = kept;
		if (items.length > kept.length) omitted[key] = items.length - kept.length;
	}
	return {
		...result,
		...(Object.keys(omitted).length
			? { omitted, readMore: "Check the omitted items in PhysGo/state.json before relying on this list." }
			: {}),
	};
}
const requiredReadField = new Map([
	["run_plan", "plan"],
	["phase_resolve", "query"],
	["contract_validate", "path"],
	["review_snapshot", "snapshotId"],
	["brief_status", "briefId"],
	["verify_brief", "briefId"],
]);

function queryInvalidParamsMessage(input: Row, op: string): string | undefined {
	const field = requiredReadField.get(op);
	if (field) {
		const value = input[field];
		if (typeof value !== "string" || !value.trim()) return `${op} requires a non-empty ${field}`;
	}
	if (op === "run_plan" && Object.hasOwn(input, "phase")) return "run_plan does not accept phase";
	return undefined;
}

export function queryRepository(
	root: string,
	raw: unknown,
	canSave = false,
	preflight?: () => unknown,
	allowRoot?: (dir: string) => boolean,
	applyOps: readonly string[] = [],
	planReads?: Map<string, string>,
) {
	const input = record(raw);
	const op = typeof input.op === "string" ? input.op : "workflow_read";
	try {
		const invalidParamsMessage = queryInvalidParamsMessage(input, op);
		if (invalidParamsMessage !== undefined) {
			return {
				op,
				ok: false as const,
				readOnly: true,
				outcome: "not_committed" as const,
				error: { code: "INVALID_PARAMS", message: invalidParamsMessage },
			};
		}
		const value = readProject(root, input, canSave, preflight, allowRoot, applyOps, planReads);
		// The reference gateway wraps successful convention and result lookups, including empty results.
		const result = ["result_show", "result_search", "conventions", "phase_next_decimal"].includes(op)
			? { ...value, ok: !("error" in value || "error_code" in value) }
			: value;
		return { op, ok: true as const, readOnly: true, outcome: "read_only" as const, result };
	} catch (error) {
		if (
			op === "inspect" &&
			record(input.payload).target === "references" &&
			error instanceof WorkflowOperationError &&
			error.code === "PATH_DENIED"
		) {
			const skipped = typeof error.details?.skippedCount === "number";
			return {
				op,
				ok: false as const,
				readOnly: true,
				outcome: "not_committed" as const,
				error: {
					code: error.code,
					message: skipped
						? error.message
						: "Cannot inspect PhysGo/reference. Check for links, unreadable files or unsupported paths.",
					...(skipped ? { details: error.details } : {}),
				},
			};
		}
		const message =
			error instanceof WorkflowOperationError && error.code === "INVALID_INPUT"
				? error.message
				: error instanceof SyntaxError
					? "Invalid PhysGo/state.json or phase metadata"
					: error instanceof Error && !("code" in error)
						? error.message
						: "Cannot read PhysGo/state.json or requested project document";
		return {
			op,
			ok: false as const,
			readOnly: true,
			outcome: "not_committed" as const,
			error: {
				code:
					op === "run_plan" && error instanceof SavePlanError && error.reason === "PLAN_MISSING"
						? error.reason
						: "PROJECT_READ_FAILED",
				message,
			},
		};
	}
}
export function repositorySummary(data: unknown) {
	const row = record(data);
	const position = record(row.position);
	const phase = record(row.phase);
	const conflicts = Array.isArray(row.planConflicts) ? row.planConflicts : [];
	const context = record(row.context);
	const recent = Array.isArray(context.recent) ? context.recent : [];
	const sources = Array.isArray(context.sources) ? context.sources : [];
	const reviews = Array.isArray(context.reviewLines) ? context.reviewLines : [];
	const restrictions = Array.isArray(context.restrictionLines) ? context.restrictionLines : [];
	const priority = Array.isArray(context.summaryLines) ? context.summaryLines : [];
	const selected = recent.map((_, i) => i).filter((i) => priority.includes(sources[i]?.line));
	const hidden = Number(context.omittedCount ?? 0) + recent.length - selected.length;
	const show = (raw: string) => contextExcerpt(raw, 240).replace(/[\p{Cc}\p{Cf}]/gu, " ");
	const entries = selected.map((i) => {
		const source = record(sources[i]);
		const kind = reviews.includes(source.line)
			? "Verify"
			: restrictions.includes(source.line)
				? "Check limit"
				: "Recent";
		return `${kind} · ${source.section ?? "Project"} L${source.line} · ${show(recent[i])}`;
	});

	// Give a compact readback range per affected section, even when a line
	// fits the tool result but was shortened or hidden in the terminal.
	const ranges = new Map<string, [number, number]>();
	function include(section: string, from: number, to = from) {
		const previous = ranges.get(section);
		ranges.set(section, previous ? [Math.min(previous[0], from), Math.max(previous[1], to)] : [from, to]);
	}
	const partial = Array.isArray(context.partialLines) ? context.partialLines : [];
	for (const [i, source] of sources.entries()) {
		if (!selected.includes(i) || partial.includes(source.line) || recent[i]?.length > 240)
			include(source.section, source.line);
	}
	if (Array.isArray(context.omittedLines) && Array.isArray(context.omittedSections)) {
		for (const [i, span] of context.omittedLines.entries()) {
			const [from, to] = String(span).split("-").map(Number);
			include(context.omittedSections[i], from, to);
		}
	}
	const locations = Array.from(ranges, ([section, [from, to]]) => `${section} L${from}${to === from ? "" : `–${to}`}`);
	const projectPhase = string(position.currentPhase);
	const projectPlan = string(position.currentPlan);
	const projectPosition = [
		projectPhase ? `Phase ${projectPhase}` : "",
		projectPlan ? `${conflicts.length ? "Plan in state" : "Plan"} ${projectPlan}` : "",
	].filter(Boolean);
	return [
		`${string(record(row.project).name)} · PhysGo/state.json`,
		phase.phaseId ? `Viewing · Phase ${phase.phaseId} ${string(phase.title)}` : undefined,
		typeof row.scope === "string" ? row.scope : undefined,
		projectPosition.length ? `Project position · ${projectPosition.join(" · ")}` : undefined,
		...(Array.isArray(row.remoteJobs)
			? row.remoteJobs.map((j) => {
					const job = record(j);
					return [
						"SSH",
						job.alias,
						job.scheduler,
						job.jobId ?? "unknown",
						job.status,
						job.observedAt ?? job.planId,
						"local receipt",
					].join(" · ");
				})
			: []),
		...conflicts.map(planConflictMessage),
		position.lastActivityDescription ? `Project activity · ${string(position.lastActivityDescription)}` : undefined,
		row.nextAction ? `Next · ${string(row.nextAction)}` : undefined,
		string(record(row.handoff).resumeFile),
		!reviews.length && typeof context.overview === "string"
			? `Project overview · ${show(context.overview)}`
			: undefined,
		context.phaseId && context.phaseEntryCount === 0 ? `Phase ${context.phaseId} · No context entries` : undefined,
		locations.length
			? [
					hidden ? `${hidden} ${hidden === 1 ? "entry" : "entries"} hidden` : "",
					"Read before acting · PhysGo/CONTEXT.md",
					...locations.slice(0, 4),
					locations.length > 4 ? `+${locations.length - 4} sections` : "",
				]
					.filter(Boolean)
					.join(" · ")
			: undefined,
		...entries,
		...(Array.isArray(row.unavailableSources) ? ["Partial resume", ...row.unavailableSources] : []),
	]
		.filter(Boolean)
		.join("\n");
}
