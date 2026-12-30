// Adapted from the original Workflow read spine (src/core.ts). Pure projections only.
import { createHash } from "node:crypto";
import { restriction, revision } from "../engine/archive/memory.ts";

export const WORKFLOW_SCHEMA_VERSION = 1;
export const READ_ONLY_NOTICE =
	"Read-only inspection. No state or dirty flag changed. Continue within the user's authorized scope. This view grants no execution authorization.";

function isRecord(value: unknown): value is Record<string, unknown> {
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

export function normalizePlanKey(value: unknown): string | undefined {
	if (!isString(value)) return undefined;
	const match = /^([0-9]+(?:\.[0-9]+)*)\s*-\s*([0-9]+)$/.exec(value.trim());
	if (!match) return undefined;
	const phase = normalizePhaseNumber(match[1]);
	if (!phase) return undefined;
	return `${phase}-${String(Number(match[2])).padStart(2, "0")}`;
}

export function normalizePhaseNumber(value: unknown): string | undefined {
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
		.filter((item: unknown): item is Record<string, unknown> => isRecord(item))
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
	const canonicalPlans = new Map<string, Record<string, unknown>>();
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

export function normalizeNextAction(raw: unknown): Record<string, unknown> | null {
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

export function normalizeNextActions(raw: unknown): Record<string, unknown>[] {
	const action = normalizeNextAction(raw);
	return action ? [action] : [];
}

export function buildSnapshot(input: Record<string, unknown> = {}) {
	const inputObj: Record<string, unknown> = input;
	const projectRaw = isRecord(inputObj.project) ? inputObj.project : {};
	const progressRaw = isRecord(inputObj.progress) ? inputObj.progress : undefined;
	const phasePayloads: unknown[] = Array.isArray(inputObj.phasePayloads) ? inputObj.phasePayloads : [];

	const project = normalizeProject(projectRaw);
	const phases: Array<ReturnType<typeof buildPhaseSummary>> = [];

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
	const sources: Array<Record<string, unknown>> = [];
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
	const phases = rawPhases.filter(isRecord).map((item: Record<string, unknown>) => {
		const phaseId = asString(item.phase_number) ?? phaseIdFromDir(asString(item.dir)) ?? "";
		const archived = normalizeArchived(item);
		return {
			phaseId,
			...(asString(item.phase_type) ? { phaseType: item.phase_type } : {}),
			...(asString(item.type_status) ? { typeStatus: item.type_status } : {}),
			hasPlans: asBoolean(item.has_plans),
			phaseCompleted: item.phase_completed === null ? null : asBoolean(item.phase_completed),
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

// These words select lines to verify. They cannot determine whether a decision is in effect.
export function contextExcerpt(text: string, limit: number) {
	if (text.length <= limit) return text;
	// Preserve both ends, including the dated lead and late qualifications. If a
	// revision or restriction is in the middle, show a window there as well.
	const boundary = (i: number) => ((text.codePointAt(i - 1) ?? 0) > 0xffff ? i - 1 : i);
	const points = [revision, restriction].flatMap((pattern) => {
		let at = -1;
		for (const match of text.matchAll(new RegExp(pattern, "giu"))) at = match.index;
		return at < 0 ? [] : [at];
	});
	const width = Math.floor((limit - 4) / (2 + points.length));
	const starts = [0, ...points.map((i) => Math.max(0, i - Math.floor(width / 3))), text.length - width];
	let result = "";
	let end = 0;
	for (const start of starts.sort((a, b) => a - b)) {
		const from = boundary(start);
		const to = boundary(Math.min(start + width, text.length));
		if (from > end) result += "…";
		result += text.slice(Math.max(end, from), to);
		end = to;
	}
	return result;
}

function resumeContext(text: string, phaseId: string | undefined, currentPlan: string | undefined) {
	const lines = text.split(/\r?\n/);
	const heading = lines.findIndex((line) => /^##\s+(总览|Overview)\s*$/i.test(line));
	const date = /^\s*[-*]\s+(\d{4}-\d\d-\d\d)[：:]/;
	const end = lines.findIndex((line, i) => i > heading && (/^##\s/.test(line) || date.test(line)));
	const until = end < 0 ? lines.length : end;
	const intro = lines
		.slice(heading + 1, until)
		.join("\n")
		.trim();
	// Oversized overviews use the same selection and readback rules as journal entries.
	const overview = intro.length <= 6000 ? intro : "";
	type Entry = { line: number; text: string; section?: string; date: string; review: boolean; restricted: boolean };
	const rows: Entry[] = [];
	let section: string | undefined;
	for (const [i, line] of lines.entries()) {
		if (!line.trim() || (overview && i > heading && i < until)) continue;
		const header = /^#{1,3}\s+(?:(?:Phase|Plan|阶段|计划)\s*)?(\d+(?:\.\d+)*(?:\s*-\s*\d+)?)/i.exec(line);
		if (/^#{1,3}\s/.test(line)) {
			section = header
				? (normalizePlanKey(header[1]) ?? normalizePhaseNumber(header[1]))
				: line.startsWith("### ")
					? section?.split("-")[0]
					: undefined;
			if (!revision.test(line) && !restriction.test(line)) continue;
		}
		if (phaseId && section && section.split("-")[0] !== phaseId) continue;
		rows.push({
			line: i + 1,
			text: line,
			section,
			date: date.exec(line)?.[1] ?? "",
			review: revision.test(line),
			restricted: restriction.test(line),
		});
	}
	// On disk records are grouped by plan. Reserve separate places for current
	// work, limits and revisions before filling the rest of the shared budget.
	const newest = (a: Entry, b: Entry) => b.date.localeCompare(a.date) || b.line - a.line;
	const ordered = [...rows].sort(newest);
	const local = phaseId ? ordered.filter((row) => row.section) : ordered;
	const active = currentPlan ? local.filter((row) => row.section === currentPlan) : [];
	const flag = (key: "review" | "restricted") =>
		active.find((row) => row[key]) ?? local.find((row) => row[key]) ?? ordered.find((row) => row[key]);
	const priority = [active[0], local[0] ?? ordered[0], flag("restricted"), flag("review")].filter(
		(row): row is Entry => !!row,
	);
	const summaryLines = [...new Set(priority.map((row) => row.line))];
	const ranked = [...new Set([...priority, ...ordered.filter((row) => row.review || row.restricted), ...ordered])];
	const kept = ranked.slice(0, 15);
	let spare = 15 * 1050 - kept.reduce((sum, row) => sum + Math.min(1050, row.text.length), 0);
	const selected = kept.map((row) => {
		const excerpt = contextExcerpt(row.text, 1050 + spare);
		spare -= Math.max(0, excerpt.length - 1050);
		return { ...row, text: excerpt, partial: excerpt !== row.text };
	});
	selected.sort(newest).reverse();
	const seen = new Set(selected.map((row) => row.line));
	const omittedLines: string[] = [];
	const omittedSections: string[] = [];
	let from = 0,
		to = 0;
	function flush() {
		if (from) omittedLines.push(from === to ? String(from) : [from, to].join("-"));
		from = 0;
	}
	for (const { line, section } of rows) {
		if (seen.has(line)) {
			flush();
			continue;
		}
		const label = section ?? "Project";
		if (from && omittedSections.at(-1) !== label) flush();
		if (!from) {
			from = line;
			omittedSections.push(label);
		}
		to = line;
	}
	flush();
	const omittedCount = rows.length - selected.length;
	const partialLines = selected.filter((row) => row.partial).map((row) => row.line);
	const reviewLines = selected.filter((row) => row.review).map((row) => row.line);
	const restrictionLines = selected.filter((row) => row.restricted).map((row) => row.line);
	return {
		overview: overview || null,
		overviewExists: !!intro,
		...(phaseId ? { phaseId, phaseEntryCount: local.length } : {}),
		recent: selected.map((row) => row.text),
		sources: selected.map(({ line, section }) => ({ line, section: section ?? "Project" })),
		summaryLines,
		fullContextPath: "PhysGo/CONTEXT.md",
		...(reviewLines.length ? { reviewLines } : {}),
		...(restrictionLines.length ? { restrictionLines } : {}),
		...(omittedCount ? { omittedCount, omittedLines, omittedSections } : {}),
		...(partialLines.length ? { partialLines } : {}),
	};
}

export function buildResumeView(input: Record<string, unknown> = {}): Record<string, unknown> {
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
	const text = isString(input.contextText) ? input.contextText : "";
	const context = resumeContext(text, focusPhase?.phaseId, normalizePlanKey(input.currentPlan));
	const contextTruncated = !!(context.omittedCount || context.partialLines);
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
	if (text && !context.overviewExists) warnings.push("CONTEXT_OVERVIEW_MISSING");
	if (context.reviewLines)
		warnings.push(
			"Check the flagged source lines for revisions before relying on the overview or earlier decisions.",
		);
	if (context.restrictionLines)
		warnings.push("Check the original scope and current status of possible restrictions before acting.");
	if (contextTruncated)
		warnings.push(
			"Partial context. Before acting, read affected omittedLines (paired with omittedSections) and partialLines in PhysGo/CONTEXT.md using read offset/limit.",
		);

	return {
		...base,
		status,
		reasons,
		...(snapshot ? { snapshot } : {}),
		...(focusPhase ? { focusPhase } : {}),
		context,
		contextTruncated,
		...(Object.keys(handoffOut).length > 0 ? { handoff: handoffOut } : {}),
		...(warnings.length > 0 ? { warnings } : {}),
	};
}
