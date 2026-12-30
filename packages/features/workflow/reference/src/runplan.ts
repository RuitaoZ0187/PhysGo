/**
 * Pure WP5 run-plan gate normalization.
 *
 * Read-only projection of engine `run-plan resolve/status` payloads. It never
 * dispatches subagents, never writes RUN-STATE/assessment/acceptance, and the
 * gate is not execution authorization (init is a separate human-confirmed
 * owner write).
 */

export const RUN_PLAN_SCHEMA_VERSION = 1;
export const RUN_PLAN_AUTHORIZATION_NOTICE =
	"Run-plan gate is read-only: it does not dispatch subagents, advance cursor/dispatches, or grant execution authorization. RUN-STATE init is a separate explicit human-confirmed owner write.";

function isRecord(value: unknown): value is Record<string, any> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function bounded(value: unknown, max = 300): string {
	if (typeof value !== "string") return "";
	const clean = value.replace(/\s+/g, " ").trim();
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function int(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function uniqueStrings(values: unknown, max = 30): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	if (!Array.isArray(values)) return out;
	for (const value of values) {
		if (typeof value !== "string" || !value.trim()) continue;
		const item = bounded(value, 300);
		if (seen.has(item)) continue;
		seen.add(item);
		out.push(item);
		if (out.length >= max) break;
	}
	return out;
}

function normalizeCriteria(raw: unknown): Array<{ id: string; text: string }> {
	if (!Array.isArray(raw)) return [];
	const out: Array<{ id: string; text: string }> = [];
	for (const item of raw) {
		if (!isRecord(item) || !asString(item.id)) continue;
		out.push({ id: bounded(item.id, 20), text: bounded(item.text ?? "", 300) });
		if (out.length >= 50) break;
	}
	return out;
}

function normalizeSpecialist(raw: unknown) {
	const value = isRecord(raw) ? raw : {};
	const items: Array<{ kind: string; path: string | null; approved: boolean; approvalErrors: string[] }> = [];
	if (Array.isArray(value.items)) {
		for (const item of value.items) {
			if (!isRecord(item)) continue;
			items.push({
				kind: asString(item.kind) ?? "unknown",
				path: asString(item.path) ? bounded(item.path, 300) : null,
				approved: item.approved === true,
				approvalErrors: Array.isArray(item.approval_errors) ? uniqueStrings(item.approval_errors, 5) : [],
			});
			if (items.length >= 20) break;
		}
	}
	return {
		kind: asString(value.kind) ?? "none",
		approved: value.approved === true,
		mixed: value.mixed === true,
		items,
	};
}

function normalizeRunState(raw: unknown) {
	if (raw === null || raw === undefined) {
		return { exists: false, corrupt: false };
	}
	if (!isRecord(raw)) {
		return { exists: true, corrupt: true };
	}
	if (raw._corrupt === true) {
		return { exists: true, corrupt: true };
	}
	const cursor = isRecord(raw.cursor)
		? {
				kind: asString(raw.cursor.kind) ?? null,
				id: asString(raw.cursor.id) ?? null,
				state: asString(raw.cursor.state) ?? null,
			}
		: null;
	const delivery = isRecord(raw.delivery)
		? {
				status: asString(raw.delivery.status) ?? null,
				report: asString(raw.delivery.report) ? bounded(raw.delivery.report, 300) : null,
			}
		: null;
	return {
		exists: true,
		corrupt: false,
		planKey: asString(raw.plan_key) ?? null,
		createdAt: asString(raw.created_at) ?? null,
		cursor,
		delivery,
		dispatchCount: Array.isArray(raw.dispatches) ? raw.dispatches.length : 0,
		checkpointCount: Array.isArray(raw.checkpoints) ? raw.checkpoints.length : 0,
	};
}

function normalizeDrift(raw: unknown) {
	if (!Array.isArray(raw)) return [];
	const out: Array<Record<string, string>> = [];
	for (const item of raw) {
		if (!isRecord(item)) continue;
		out.push({
			kind: asString(item.kind) ?? "unknown",
			...(asString(item.path) ? { path: bounded(item.path, 300) } : {}),
			...(item.expected !== undefined && item.expected !== null
				? { expected: bounded(String(item.expected), 120) }
				: {}),
			...(item.actual !== undefined && item.actual !== null ? { actual: bounded(String(item.actual), 120) } : {}),
		});
		if (out.length >= 20) break;
	}
	return out;
}

function normalizeResume(raw: unknown) {
	if (!isRecord(raw)) return null;
	const lastValid = isRecord(raw.last_valid_checkpoint) ? raw.last_valid_checkpoint : null;
	return {
		cursor: isRecord(raw.cursor)
			? {
					kind: asString(raw.cursor.kind) ?? null,
					id: asString(raw.cursor.id) ?? null,
					state: asString(raw.cursor.state) ?? null,
				}
			: null,
		checkpointCount: int(raw.checkpoints) ?? 0,
		dispatchCount: Array.isArray(raw.dispatches) ? raw.dispatches.length : 0,
		delivery: isRecord(raw.delivery)
			? {
					status: asString(raw.delivery.status) ?? null,
					report: asString(raw.delivery.report) ? bounded(raw.delivery.report, 300) : null,
				}
			: null,
		lastValidCheckpoint: lastValid
			? {
					at: asString(lastValid.at) ?? null,
					valid: lastValid.valid === true,
					evidenceCount: Array.isArray(lastValid.evidence) ? lastValid.evidence.length : 0,
				}
			: null,
	};
}

export function buildRunPlanGateView(input: any = {}) {
	const plan = asString(input?.plan) ?? null;
	const resolvePayload = isRecord(input?.resolvePayload) ? input.resolvePayload : {};
	const statusPayload = isRecord(input?.statusPayload) ? input.statusPayload : null;
	const payload = statusPayload ?? resolvePayload;
	const errors = uniqueStrings([
		...(Array.isArray(resolvePayload.errors) ? resolvePayload.errors : []),
		...(statusPayload && Array.isArray(statusPayload.errors) ? statusPayload.errors : []),
	]);
	const warnings = uniqueStrings([
		...(Array.isArray(resolvePayload.warnings) ? resolvePayload.warnings : []),
		...(statusPayload && Array.isArray(statusPayload.warnings) ? statusPayload.warnings : []),
	]);
	const drift = normalizeDrift(payload.drift);
	const runState = normalizeRunState(payload.run_state);
	const blocking =
		statusPayload !== null
			? payload.blocking === true || errors.length > 0 || drift.length > 0 || payload.ok !== true
			: errors.length > 0 || resolvePayload.ok !== true;
	let gate: "ready" | "needs_init" | "blocked";
	if (errors.length > 0 || resolvePayload.ok !== true || (statusPayload && payload.ok !== true)) {
		gate = "blocked";
	} else if (!runState.exists) {
		gate = "needs_init";
	} else if (runState.corrupt || drift.length > 0 || blocking) {
		gate = "blocked";
	} else {
		gate = "ready";
	}
	const planSectionRaw = isRecord(payload.plan_section) ? payload.plan_section : null;
	const planSection = planSectionRaw
		? {
				id: asString(planSectionRaw.id) ?? plan,
				title: bounded(planSectionRaw.title ?? "", 200),
				criteria: normalizeCriteria(planSectionRaw.criteria),
			}
		: null;
	const gitRaw = isRecord(payload.git) ? payload.git : {};
	const specialist = normalizeSpecialist(payload.specialist);
	const resume = normalizeResume(payload.resume);

	return {
		schemaVersion: RUN_PLAN_SCHEMA_VERSION,
		kind: "run_plan_gate",
		readOnly: true,
		planKey: asString(payload.plan_key) ?? plan,
		gate,
		ok: gate === "ready",
		blocking: blocking === true,
		errors,
		warnings,
		phase: asString(payload.phase) ?? null,
		phaseDir: asString(payload.phase_dir) ? bounded(payload.phase_dir, 300) : null,
		planFile: asString(payload.plan_file) ? bounded(payload.plan_file, 300) : null,
		planSha256: asString(payload.plan_sha256) ?? null,
		planSectionSha256: asString(payload.plan_section_sha256) ?? null,
		planSection,
		specialist,
		runDir: asString(payload.run_dir) ? bounded(payload.run_dir, 300) : null,
		runReport: asString(payload.run_report) ? bounded(payload.run_report, 300) : null,
		runState,
		drift,
		resume,
		git: {
			available: gitRaw.available === true,
			head: asString(gitRaw.head) ? bounded(gitRaw.head, 80) : null,
			dirty: typeof gitRaw.dirty === "boolean" ? gitRaw.dirty : null,
		},
		authorizationNotice: RUN_PLAN_AUTHORIZATION_NOTICE,
	};
}
