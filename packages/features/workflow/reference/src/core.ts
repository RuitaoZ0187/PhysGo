/**
 * Host-neutral core for the read-only PhysGo workflow spine (WP1).
 *
 * Pure data mapping only: no Pi imports, no filesystem/network, no engine
 * invocation, no writes. Raw engine payloads are normalized into the v0
 * contracts documented in docs/design/workflow-read-spine.md.
 */

import { createHash } from "node:crypto";

export const WORKFLOW_SCHEMA_VERSION = 1;
export const READ_ONLY_NOTICE =
	"READY (read-only): state inspected; no state write, no dirty change, no execution authorization.";

function isRecord(value: unknown): value is Record<string, any> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isString(value: unknown): value is string {
	return typeof value === "string";
}

function asString(value: unknown): string | undefined {
	return isString(value) && value.length > 0 ? value : undefined;
}

function asBoolean(value: unknown): boolean {
	return value === true;
}

function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item) => isString(item));
}

function sha256Json(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function sourceVersion(
	source: string,
	pathValue: unknown,
	payload: unknown,
): { source: string; hash: string; path?: string } {
	const entry: { source: string; hash: string; path?: string } = { source, hash: sha256Json(payload) };
	if (isString(pathValue) && pathValue.length > 0) entry.path = pathValue;
	return entry;
}

function baseName(value: unknown): string | undefined {
	if (!isString(value) || value.length === 0) return undefined;
	const trimmed = value.replace(/\/+$/, "");
	const index = trimmed.lastIndexOf("/");
	return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

function normalizePlanKey(value: unknown): string | undefined {
	if (!isString(value)) return undefined;
	const match = /^([0-9]+(?:\.[0-9]+)*)\s*-\s*([0-9]+)$/.exec(value.trim());
	if (!match) return undefined;
	const phase = normalizePhaseNumber(match[1]);
	if (!phase) return undefined;
	return `${phase}-${String(Number(match[2])).padStart(2, "0")}`;
}

function normalizePhaseNumber(value: unknown): string | undefined {
	if (!isString(value)) return undefined;
	const trimmed = value.trim();
	if (!/^[0-9]+(?:\.[0-9]+){0,4}$/.test(trimmed)) return undefined;
	const parts = trimmed.split(".");
	return [String(Number(parts[0])).padStart(2, "0"), ...parts.slice(1).map((p) => String(Number(p)))].join(".");
}

function phaseIdFromDir(dirName: unknown): string | undefined {
	if (!isString(dirName)) return undefined;
	const match = /^([0-9]+(?:\.[0-9]+)*)(?:-|$)/.exec(dirName);
	if (!match) return undefined;
	return normalizePhaseNumber(match[1]);
}

function normalizePosition(raw: unknown) {
	const position = isRecord(raw) ? raw : {};
	return {
		...(asString(position.current_phase) ? { currentPhase: position.current_phase } : {}),
		...(asString(position.current_phase_name) ? { currentPhaseName: position.current_phase_name } : {}),
		...(asString(position.current_plan) ? { currentPlan: position.current_plan } : {}),
		...(asString(position.status) ? { status: position.status } : {}),
		...(asString(position.last_activity) ? { lastActivity: position.last_activity } : {}),
		...(asString(position.last_activity_desc) ? { lastActivityDescription: position.last_activity_desc } : {}),
		...(asNumber(position.progress_percent) !== undefined ? { progressPercent: position.progress_percent } : {}),
		...(asNumber(position.total_phases) !== undefined ? { totalPhases: position.total_phases } : {}),
		...(asNumber(position.total_plans_in_phase) !== undefined
			? { totalPlansInPhase: position.total_plans_in_phase }
			: {}),
	};
}

function normalizeContinuation(raw: unknown): { resumeFile?: string; stoppedAt?: string } | undefined {
	if (!isRecord(raw)) return undefined;
	const handoff = isRecord(raw.handoff) ? raw.handoff : {};
	const resumeFile = asString(handoff.resume_file);
	const stoppedAt = asString(handoff.stopped_at);
	if (!resumeFile && !stoppedAt) return undefined;
	return {
		...(resumeFile ? { resumeFile } : {}),
		...(stoppedAt ? { stoppedAt } : {}),
	};
}

function normalizeContract(raw: unknown) {
	const contract = isRecord(raw) ? raw : {};
	const scope = isRecord(contract.scope) ? contract.scope : {};
	const inScope: unknown[] = Array.isArray(scope.in_scope)
		? scope.in_scope
		: Array.isArray(contract.inScope)
			? contract.inScope
			: [];
	const anchorsRaw: unknown[] = Array.isArray(contract.active_anchors)
		? contract.active_anchors
		: Array.isArray(contract.activeAnchors)
			? contract.activeAnchors
			: [];
	const activeAnchors = anchorsRaw
		.filter((item: unknown): item is Record<string, any> => isRecord(item))
		.map((item) => ({
			...(asString(item.id) ? { id: item.id } : {}),
			...(asString(item.locator) ? { locator: item.locator } : {}),
			...(asString(item.role) ? { role: item.role } : {}),
		}));
	return {
		authoritative:
			contract.contract_gate_authoritative === true ||
			contract.authoritative === true ||
			contract.schema_version !== undefined,
		inScope,
		activeAnchors,
	};
}

function normalizeProject(raw: unknown) {
	const project = isRecord(raw) ? raw : {};
	const identity = {
		root: asString(project.project_root) ?? asString(project.root) ?? "",
		...(asString(project.project_name) ? { name: project.project_name } : {}),
		...(asString(project.mode) ? { mode: project.mode } : {}),
		stateExists: asBoolean(project.state_exists),
		stateValid: asBoolean(project.state_json_valid),
		...(project.roadmap_exists !== undefined ? { roadmapExists: asBoolean(project.roadmap_exists) } : {}),
		contract: normalizeContract({
			...(isRecord(project.project_contract) ? project.project_contract : {}),
			contract_gate_authoritative: project.contract_gate_authoritative,
			active_anchors: project.active_anchors,
		}),
		bindings: asStringArray(project.bindings),
		...(normalizeContinuation(project.continuation)
			? { continuation: normalizeContinuation(project.continuation) }
			: {}),
	};
	return identity;
}

function resolvePhaseMeta(raw: unknown, fallbackDir?: string) {
	const value = isRecord(raw) ? raw : {};
	const dirFromPayload = baseName(value.phase_dir) ?? asString(value.dir) ?? fallbackDir;
	const dirName = dirFromPayload ?? "";
	const phaseId =
		asString(value.phase_number) ??
		asString(value.padded_phase) ??
		phaseIdFromDir(dirName) ??
		asString(value.phase_query) ??
		"";
	return { value, dirName, phaseId: normalizePhaseNumber(phaseId) ?? "" };
}

function normalizeSession(raw: unknown) {
	const status = isRecord(raw) ? raw : null;
	if (!status) return undefined;
	const session = isRecord(status.session) ? status.session : {};
	return {
		dirty: session.dirty === true,
		...(asNumber(session.revision) !== undefined ? { revision: session.revision } : {}),
		...(asNumber(session.last_saved_revision) !== undefined
			? { lastSavedRevision: session.last_saved_revision }
			: {}),
	};
}

function normalizeArchived(raw: unknown) {
	const value = isRecord(raw) ? raw : {};
	const archived =
		value.phase_archived === true ||
		value.archived === true ||
		value.archive_state !== undefined ||
		value.archive_ref !== undefined;
	if (!archived) return undefined;
	return {
		archived: true,
		...(asString(value.archive_state) ? { state: value.archive_state } : {}),
		...(asString(value.archive_ref) ? { ref: value.archive_ref } : {}),
	};
}

export function buildPhaseSummary(raw: unknown, fallbackDir?: string) {
	const { value, dirName, phaseId } = resolvePhaseMeta(raw, fallbackDir);
	const status = isRecord(value.phase_status) ? value.phase_status : undefined;
	const planIdsFromStatus: string[] =
		status && isRecord(status.plans)
			? Object.keys(status.plans)
					.map(normalizePlanKey)
					.filter((v): v is string => Boolean(v))
			: [];
	const declared: string[] = asStringArray(value.plans_declared)
		.map(normalizePlanKey)
		.filter((v): v is string => Boolean(v));
	const planIds = [...new Set([...declared, ...planIdsFromStatus])];
	const session = normalizeSession(status);
	const archived = normalizeArchived(value);
	return {
		phaseId,
		dirName,
		...(asString(value.phase_type) ? { phaseType: value.phase_type } : {}),
		subtypes: asStringArray(value.phase_subtypes),
		...(asString(value.type_status) ? { typeStatus: value.type_status } : {}),
		hasPlans: asBoolean(value.has_plans),
		hasContext: asBoolean(value.has_context),
		...(value.has_discussion !== undefined ? { hasDiscussion: asBoolean(value.has_discussion) } : {}),
		planIds,
		...(session ? { session } : {}),
		...(archived ? { archived } : {}),
		...(asString(value.content_alignment_status) ? { contentAlignmentStatus: value.content_alignment_status } : {}),
	};
}

function normalizeAssessment(raw: unknown) {
	if (!isRecord(raw)) return undefined;
	return {
		status: asString(raw.status) ?? "unknown",
		...(asString(raw.source) ? { source: raw.source } : {}),
		...(raw.stale !== undefined ? { stale: raw.stale === true } : {}),
		...(asString(raw.stale_reason) ? { staleReason: raw.stale_reason } : {}),
		...(raw.provisional !== undefined ? { provisional: raw.provisional === true } : {}),
		...(Array.isArray(raw.evidence) ? { evidence: asStringArray(raw.evidence) } : {}),
		...(asString(raw.updated_at) ? { updatedAt: raw.updated_at } : {}),
	};
}

function normalizeAcceptance(raw: unknown) {
	if (!isRecord(raw)) return undefined;
	return {
		acceptedByUser: raw.accepted_by_user === true,
		...(asString(raw.accepted_at) ? { acceptedAt: raw.accepted_at } : {}),
		...(raw.stale !== undefined ? { stale: raw.stale === true } : {}),
	};
}

function normalizeContentReview(raw: unknown) {
	if (!isRecord(raw)) return undefined;
	return {
		...(asString(raw.status) ? { status: raw.status } : {}),
		...(asString(raw.reviewer) ? { reviewer: raw.reviewer } : {}),
		...(asString(raw.reviewed_at) ? { reviewedAt: raw.reviewed_at } : {}),
		...(asString(raw.inputs_hash) ? { inputsHash: raw.inputs_hash } : {}),
	};
}

export function buildPhaseView(raw: unknown) {
	const summary = buildPhaseSummary(raw);
	const value = isRecord(raw) ? raw : {};
	const status = isRecord(value.phase_status) ? value.phase_status : {};
	const plansRaw = isRecord(status.plans) ? status.plans : {};
	const canonicalPlans = new Map<string, Record<string, any>>();
	for (const [rawKey, rawEntry] of Object.entries(plansRaw)) {
		if (!isRecord(rawEntry)) continue;
		const canonicalKey = normalizePlanKey(rawKey) ?? rawKey;
		if (!canonicalPlans.has(canonicalKey) || rawKey === canonicalKey) {
			canonicalPlans.set(canonicalKey, rawEntry);
		}
	}
	const planIds = [...new Set([...summary.planIds, ...canonicalPlans.keys()])].sort((a, b) =>
		a.localeCompare(b, undefined, { numeric: true }),
	);
	const plans = planIds.map((planId) => {
		const entry = canonicalPlans.get(planId) ?? {};
		const assessment = normalizeAssessment(entry.assessment);
		const acceptance = normalizeAcceptance(entry.acceptance);
		const contentReview = normalizeContentReview(entry.content_review);
		return {
			planId,
			...(asString(entry.plan_hash) ? { planHash: entry.plan_hash } : {}),
			...(assessment ? { assessment } : {}),
			...(acceptance ? { acceptance } : {}),
			...(contentReview ? { contentReview } : {}),
		};
	});
	const phaseAcceptance = normalizeAcceptance(status.phase_acceptance);
	const hasDiscussion = value.has_discussion === true || asString(value.discussion_file) !== undefined;
	const discussion = hasDiscussion
		? {
				...(asString(value.discussion_file) ? { file: value.discussion_file } : {}),
				...(asNumber(value.discussion_count) !== undefined ? { entryCount: value.discussion_count } : {}),
				...(asNumber(value.discussion_open_count) !== undefined ? { openCount: value.discussion_open_count } : {}),
				...(Array.isArray(value.discussion_recent) ? { recent: value.discussion_recent } : {}),
			}
		: undefined;
	const warnings: string[] = [];
	if (value.phase_found === false) warnings.push("PHASE_NOT_FOUND");
	return {
		...summary,
		plans,
		...(phaseAcceptance ? { phaseAcceptance } : {}),
		...(discussion ? { discussion } : {}),
		...(warnings.length > 0 ? { warnings } : {}),
	};
}

export function normalizeNextAction(raw: unknown): Record<string, any> | null {
	if (!isRecord(raw)) return null;
	const action = isRecord(raw.next_action) ? raw.next_action : raw;
	if (!isRecord(action) || !isString(action.action_code)) return null;
	return {
		schemaVersion: asNumber(action.schema_version) ?? WORKFLOW_SCHEMA_VERSION,
		priority: asNumber(action.priority) ?? 0,
		actionCode: action.action_code,
		route: action.route ?? null,
		targetPhase: action.target_phase ?? null,
		requiresHuman: action.requires_human === true,
		command: action.command ?? null,
		skill: action.skill ?? null,
		evidence: asStringArray(action.evidence),
		alternatives: Array.isArray(action.alternatives) ? action.alternatives : [],
		...(action.report_items !== undefined ? { reportItems: action.report_items } : {}),
		readOnly: true,
	};
}

export function normalizeNextActions(raw: unknown): Record<string, any>[] {
	const action = normalizeNextAction(raw);
	return action ? [action] : [];
}

export function buildSnapshot(input: any = {}) {
	const inputObj: Record<string, any> = input;
	const projectRaw = isRecord(inputObj.project) ? inputObj.project : {};
	const progressRaw = isRecord(inputObj.progress) ? inputObj.progress : undefined;
	const phasePayloads: any[] = Array.isArray(inputObj.phasePayloads) ? inputObj.phasePayloads : [];

	const project = normalizeProject(projectRaw);
	const phases: Array<Record<string, any>> = [];

	if (phasePayloads.length > 0) {
		for (const payload of phasePayloads) phases.push(buildPhaseSummary(payload));
	} else if (progressRaw && Array.isArray(progressRaw.phases)) {
		for (const item of progressRaw.phases) {
			const dirName = isRecord(item) ? asString(item.dir) : undefined;
			phases.push(buildPhaseSummary(item, dirName));
		}
	} else if (Array.isArray(projectRaw.phases)) {
		for (const dirName of asStringArray(projectRaw.phases)) {
			phases.push(buildPhaseSummary({}, dirName));
		}
	}
	phases.sort((a, b) => a.phaseId.localeCompare(b.phaseId, undefined, { numeric: true }));

	const progressPosition = progressRaw && isRecord(progressRaw.position) ? progressRaw.position : undefined;
	const position = normalizePosition(progressPosition ?? projectRaw.position);
	const sources: Array<Record<string, any>> = [];
	if (Array.isArray(inputObj.sourceVersions)) {
		sources.push(...inputObj.sourceVersions.filter(isRecord));
	} else {
		if (Object.keys(projectRaw).length > 0) {
			sources.push(sourceVersion("project", "PhysGo/state.json", projectRaw));
		}
		if (progressRaw) sources.push(sourceVersion("progress", "PhysGo/state.json", progressRaw));
		for (const payload of phasePayloads) {
			const meta = resolvePhaseMeta(payload);
			sources.push(sourceVersion("phase", meta.dirName ? `PhysGo/phases/${meta.dirName}` : undefined, payload));
		}
	}

	return {
		schemaVersion: WORKFLOW_SCHEMA_VERSION,
		project,
		position,
		phases,
		sourceVersions: sources,
	};
}

export function buildProgressView(raw: unknown) {
	const value = isRecord(raw) ? raw : {};
	const rawPhases: unknown[] = Array.isArray(value.phases) ? value.phases : [];
	const phases = rawPhases.filter(isRecord).map((item: Record<string, any>) => {
		const phaseId = asString(item.phase_number) ?? phaseIdFromDir(asString(item.dir)) ?? "";
		const archived = normalizeArchived(item);
		return {
			phaseId,
			...(asString(item.phase_type) ? { phaseType: item.phase_type } : {}),
			...(asString(item.type_status) ? { typeStatus: item.type_status } : {}),
			hasPlans: asBoolean(item.has_plans),
			phaseCompleted: asBoolean(item.phase_completed),
			...(archived ? { archived } : {}),
		};
	});
	phases.sort((a, b) => a.phaseId.localeCompare(b.phaseId, undefined, { numeric: true }));
	return {
		schemaVersion: WORKFLOW_SCHEMA_VERSION,
		position: normalizePosition(value.position),
		phaseCount: asNumber(value.phase_count) ?? phases.length,
		phases,
		notices: Array.isArray(value.notices) ? value.notices : [],
		nextActions: normalizeNextActions(value.next_action),
	};
}

export function buildResumeView(input: any = {}): Record<string, any> {
	const resumeRaw = input.resume;
	const base = { schemaVersion: WORKFLOW_SCHEMA_VERSION, readOnly: true, readOnlyNotice: READ_ONLY_NOTICE };
	if (!isRecord(resumeRaw)) {
		return { ...base, status: "not_a_project", reasons: ["NO_RESUME_PAYLOAD"] };
	}

	const stateExists = resumeRaw.state_exists === true;
	const stateValid = resumeRaw.state_json_valid === true;
	let status = "ready";
	const reasons = [];
	if (!stateExists) {
		status = "state_invalid";
		reasons.push("STATE_MISSING");
	} else if (!stateValid) {
		status = "state_invalid";
		reasons.push("STATE_INVALID");
	} else {
		const actions = normalizeNextActions(input.next);
		const first = actions[0];
		if (first && first.priority === 1 && first.actionCode === "health") {
			status = "conflict";
			reasons.push("ENGINE_HEALTH_BLOCK");
		}
	}

	const hasFocus = isString(resumeRaw.phase_dir) || isString(resumeRaw.phase_number);
	const focusPhase = hasFocus ? buildPhaseView(resumeRaw) : undefined;
	const overview = isRecord(resumeRaw.context_overview) ? resumeRaw.context_overview : {};
	const overviewExists = overview.overview_exists === true;
	const overviewText = overviewExists && isString(overview.overview_text) ? overview.overview_text : null;
	const recent = Array.isArray(resumeRaw.context_recent) ? resumeRaw.context_recent.slice(0, 50) : [];
	const handoff =
		isRecord(resumeRaw.continuation) && isRecord(resumeRaw.continuation.handoff)
			? resumeRaw.continuation.handoff
			: {};
	const handoffOut = {
		...(asString(handoff.resume_file) ? { resumeFile: handoff.resume_file } : {}),
		...(asString(handoff.stopped_at) ? { stoppedAt: handoff.stopped_at } : {}),
	};
	const snapshot = isRecord(input.snapshot) ? input.snapshot : undefined;
	const warnings: string[] = [];
	if (overviewExists === false && overview.exists === true) warnings.push("CONTEXT_OVERVIEW_MISSING");

	return {
		...base,
		status,
		reasons,
		...(snapshot ? { snapshot } : {}),
		...(focusPhase ? { focusPhase } : {}),
		context: {
			overview: overviewText,
			overviewExists,
			recent,
			fullContextPath: "PhysGo/CONTEXT.md",
		},
		...(Object.keys(handoffOut).length > 0 ? { handoff: handoffOut } : {}),
		...(warnings.length > 0 ? { warnings } : {}),
	};
}

export function buildResumeErrorView(status: string, reasons: string[] = []) {
	return {
		schemaVersion: WORKFLOW_SCHEMA_VERSION,
		status,
		reasons,
		readOnly: true,
		readOnlyNotice: READ_ONLY_NOTICE,
	};
}

export const __coreInternal = {
	normalizePosition,
	normalizeProject,
	resolvePhaseMeta,
	sha256Json,
};
