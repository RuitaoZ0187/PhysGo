/**
 * Pure Save-transaction contracts for WP3.
 *
 * SavePlan / OperationReceipt / DeliveryCoverage / SemanticAcceptance are
 * derived, bounded data structures. Three states are kept strictly separate:
 *  - stateTransaction: engine CAS transaction result (pending/committed/failed/unknown);
 *  - deliveryCoverage: derived coverage evidence (T6 preflight + readback);
 *  - semanticAcceptance: user-owned; NEVER inferred by the harness.
 *
 * Pure module: no Pi imports, no filesystem/network/child_process, no writes.
 */

import { createHash } from "node:crypto";

export const SAVE_SCHEMA_VERSION = 1;
export const SAVE_OPERATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const SAVE_RECEIPT_STATUSES = Object.freeze(["pending", "committed", "failed", "unknown"]);
export const SAVE_SEMANTIC_ACCEPTANCE_STATUSES = Object.freeze([
	"not_evaluated",
	"requires_user",
	"accepted",
	"rejected",
]);
export const SAVE_COVERAGE_STATUSES = Object.freeze(["complete", "partial", "missing", "not_checked", "unknown"]);
export const SAVE_SEMANTIC_NOTE =
	"Semantic acceptance is a user decision; state transaction and delivery coverage never imply acceptance.";
export const SAVE_AUTHORIZATION_NOTICE =
	"READY is not execution authorization: saving requires T6 complete preflight, explicit human confirmation, and a CAS commit.";

const MAX_ITEMS = 50;
const MAX_BLOCKERS = 20;

function isRecord(value: unknown): value is Record<string, any> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isString(value: unknown): value is string {
	return typeof value === "string";
}

function asString(value: unknown): string | undefined {
	return isString(value) && value.length > 0 ? value : undefined;
}

function asInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function bounded(value: unknown, max: number): string {
	if (!isString(value)) return "";
	const clean = value.replace(/\s+/g, " ").trim();
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function sha256Json(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function clone(value: unknown): any {
	return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function normalizePhaseNumber(value: unknown): string | null {
	if (!isString(value)) return null;
	const trimmed = value.trim();
	if (!/^[0-9]{1,3}(?:\.[0-9]{1,3}){0,4}$/.test(trimmed)) return null;
	const parts = trimmed.split(".");
	return [String(Number(parts[0])).padStart(2, "0"), ...parts.slice(1).map((p) => String(Number(p)))].join(".");
}

function phaseNumberFromResume(resume: unknown): string | null {
	if (!isRecord(resume)) return null;
	const fromNumber = asString(resume.phase_number) ?? asString(resume.padded_phase);
	const normalizedNumber = normalizePhaseNumber(fromNumber);
	if (normalizedNumber) return normalizedNumber;
	const dir = asString(resume.phase_dir);
	if (dir) {
		const match = /(?:^|\/)([0-9]+(?:\.[0-9]+)*)(?:-|$)/.exec(dir);
		if (match) return normalizePhaseNumber(match[1]);
	}
	const query = asString(resume.phase_query);
	return normalizePhaseNumber(query);
}

function normalizeSessionBinding(
	binding: unknown,
): { sessionId?: string; branchId?: string; leafId?: string } | undefined {
	if (!isRecord(binding)) return undefined;
	const out: { sessionId?: string; branchId?: string; leafId?: string } = {};
	if (asString(binding.sessionId)) out.sessionId = bounded(binding.sessionId, 120);
	if (asString(binding.branchId)) out.branchId = bounded(binding.branchId, 120);
	if (asString(binding.leafId)) out.leafId = bounded(binding.leafId, 120);
	return Object.keys(out).length > 0 ? out : undefined;
}

export function isValidOperationId(value: unknown): value is string {
	return typeof value === "string" && SAVE_OPERATION_ID_RE.test(value);
}

export function buildSemanticAcceptance(input: any = {}) {
	// This slice never auto-evaluates or auto-accepts semantics. Accepted/rejected
	// values are reserved for a future explicit user-owned writer; harness output
	// remains not_evaluated (or requires_user when the caller says so).
	const requested = isRecord(input) ? input.status : undefined;
	const status = requested === "requires_user" ? "requires_user" : "not_evaluated";
	return {
		schemaVersion: SAVE_SCHEMA_VERSION,
		status,
		authority: "user",
		evaluatedByHarness: false,
		autoAccepted: false,
		note: SAVE_SEMANTIC_NOTE,
	};
}

export function buildT6Summary(t6: unknown) {
	if (!isRecord(t6)) {
		return {
			provided: false,
			ok: null,
			complete: null,
			closureAllowed: null,
			error: null,
			candidateCounts: null,
			dispositions: null,
			readback: null,
			blockers: [],
		};
	}
	const rawError = isRecord(t6.error) ? t6.error : null;
	const error = rawError
		? {
				code: asString(rawError.code) ?? "T6_ERROR",
				message: bounded(rawError.message ?? "", 300),
			}
		: null;
	const counts = isRecord(t6.candidateCounts) ? t6.candidateCounts : {};
	const candidateCounts = {
		total: asInt(counts.total) ?? 0,
		deliveries: asInt(counts.deliveries) ?? 0,
		writeEvents: asInt(counts.writeEvents) ?? 0,
		uniqueWritePaths: asInt(counts.uniqueWritePaths) ?? 0,
		keyNumbers: asInt(counts.keyNumbers) ?? 0,
		userMessages: asInt(counts.userMessages) ?? 0,
	};
	const rawDisp = isRecord(t6.dispositions) ? t6.dispositions : {};
	const dispositions = {
		allDisposed: rawDisp.allDisposed === true,
		unresolvedCount: Array.isArray(rawDisp.unresolvedKeys) ? rawDisp.unresolvedKeys.length : 0,
		invalidCount: Array.isArray(rawDisp.invalidKeys) ? rawDisp.invalidKeys.length : 0,
		unknownCount: Array.isArray(rawDisp.unknownKeys) ? rawDisp.unknownKeys.length : 0,
	};
	const rawReadback = isRecord(t6.readback) ? t6.readback : null;
	const readback = rawReadback
		? {
				performed: rawReadback.performed === true,
				ok: rawReadback.ok === true,
				dirty: typeof rawReadback.dirty === "boolean" ? rawReadback.dirty : null,
				errorsCount: Array.isArray(rawReadback.errors) ? rawReadback.errors.length : 0,
			}
		: null;
	const closure = isRecord(t6.closure) ? t6.closure : {};
	const rawBlockers = Array.isArray(closure.blockers) ? closure.blockers : [];
	const blockers = rawBlockers.slice(0, MAX_BLOCKERS).map((item: any) => ({
		code: asString(item?.code) ?? "t6-blocker",
		detail: bounded(item?.detail ?? "", 200),
	}));
	return {
		provided: true,
		ok: t6.ok === true,
		complete: t6.complete === true,
		closureAllowed: closure.allowed === true,
		error,
		candidateCounts,
		dispositions,
		readback,
		blockers,
	};
}

function collectEvidencePaths(t6: unknown): Set<string> {
	const paths = new Set<string>();
	if (!isRecord(t6)) return paths;
	if (Array.isArray(t6.writePaths)) {
		for (const p of t6.writePaths) if (asString(p)) paths.add(p);
	}
	if (Array.isArray(t6.fileVerifications)) {
		for (const v of t6.fileVerifications) {
			if (isRecord(v) && asString(v.path) && (v.status === "ok" || v.status === "present")) {
				paths.add(v.path);
			}
		}
	}
	if (Array.isArray(t6.candidates)) {
		for (const c of t6.candidates) {
			if (!isRecord(c)) continue;
			if (c.kind === "delivery" || c.kind === "write_event") {
				if (asString(c.path)) paths.add(c.path);
				if (Array.isArray(c.paths)) {
					for (const p of c.paths) {
						if (isRecord(p) && asString(p.path)) paths.add(p.path);
						else if (asString(p)) paths.add(p);
					}
				}
			}
		}
	}
	return paths;
}

function normalizeDeliverables(deliverables: unknown): Array<Record<string, any>> {
	if (!Array.isArray(deliverables)) return [];
	const items: Array<Record<string, any>> = [];
	const seen = new Set<string>();
	for (const raw of deliverables) {
		let item: Record<string, any>;
		if (isString(raw)) {
			item = { id: raw, path: raw, required: true };
		} else if (isRecord(raw)) {
			const path = asString(raw.path);
			const id = asString(raw.id) ?? path;
			if (!id) continue;
			item = {
				id: bounded(id, 200),
				...(path ? { path: bounded(path, 400) } : {}),
				required: raw.required !== false,
			};
		} else {
			continue;
		}
		if (seen.has(item.id)) continue;
		seen.add(item.id);
		items.push(item);
		if (items.length >= MAX_ITEMS) break;
	}
	return items;
}

export function buildDeliveryCoverage(input: any = {}) {
	const t6 = isRecord(input?.t6) ? input.t6 : null;
	const t6Summary = buildT6Summary(t6 ?? undefined);
	const deliverables = normalizeDeliverables(input?.deliverables);
	const evidencePaths = collectEvidencePaths(t6);
	const items: Array<Record<string, any>> = deliverables.map((item: Record<string, any>) => {
		const covered = item.path ? evidencePaths.has(item.path) : null;
		return { ...item, covered };
	});
	const requiredUncovered = items.filter((item) => item.required === true && item.covered !== true);
	let status: string;
	if (!t6) {
		status = "not_checked";
	} else if (t6Summary.error || t6Summary.ok !== true) {
		status = "unknown";
	} else if (requiredUncovered.length > 0) {
		status = "partial";
	} else if (t6Summary.complete) {
		status = "complete";
	} else {
		const hasEvidence =
			(t6Summary.candidateCounts?.total ?? 0) > 0 ||
			t6Summary.readback?.performed === true ||
			t6Summary.blockers.length > 0;
		status = hasEvidence ? "partial" : "missing";
	}
	const blockers: Array<Record<string, any>> = [];
	if (requiredUncovered.length > 0) {
		blockers.push({
			code: "deliverables_uncovered",
			detail: `${requiredUncovered.length} required deliverable(s) not evidenced in T6 preflight`,
		});
	}
	if (t6Summary.error) {
		blockers.push({
			code: "t6_error",
			detail: `${t6Summary.error.code}: ${t6Summary.error.message}`,
		});
	}
	return {
		schemaVersion: SAVE_SCHEMA_VERSION,
		source: t6 ? "t6_workflow_preflight" : "none",
		status,
		items,
		summary: {
			deliveries: t6Summary.candidateCounts?.deliveries ?? 0,
			writeEvents: t6Summary.candidateCounts?.writeEvents ?? 0,
			uniqueWritePaths: t6Summary.candidateCounts?.uniqueWritePaths ?? 0,
			unresolvedCandidates: t6Summary.dispositions?.unresolvedCount ?? 0,
			verificationFailures: Array.isArray(t6?.verificationFailures) ? t6.verificationFailures.length : 0,
			readbackPerformed: t6Summary.readback?.performed === true,
			readbackOk: t6Summary.readback?.ok === true,
			t6Complete: t6Summary.complete === true,
		},
		blockers,
		semanticAcceptanceSeparate: true,
	};
}

export function buildSavePlan(input: any = {}) {
	const resume = isRecord(input?.resume) ? input.resume : null;
	const stateValidation = isRecord(input?.stateValidation) ? input.stateValidation : null;
	const statePayload = input?.statePayload;
	const t6 = input?.t6;
	const t6Summary = buildT6Summary(t6);
	const deliveryCoverage = buildDeliveryCoverage({ t6, deliverables: input?.deliverables });
	const semanticAcceptance = buildSemanticAcceptance();
	const phase = phaseNumberFromResume(resume);
	const projectRoot = asString(input?.projectRoot) ?? asString(resume?.project_root) ?? asString(resume?.root) ?? null;
	const phaseStatus = isRecord(resume?.phase_status) ? resume.phase_status : {};
	const session = isRecord(phaseStatus.session) ? phaseStatus.session : null;
	const rawRevision = session ? asInt(session.revision) : undefined;
	const phaseRevision = rawRevision ?? null;
	const dirty = session && typeof session.dirty === "boolean" ? session.dirty : null;
	const resumeReady = Boolean(resume && resume.state_exists === true && resume.state_json_valid === true);
	const resumeStatus = !resume ? "not_a_project" : resumeReady ? "ready" : "state_invalid";
	const stateDigest = statePayload !== undefined && statePayload !== null ? sha256Json(statePayload) : null;

	const blockers: Array<Record<string, any>> = [];
	const addBlocker = (code: string, detail: unknown) => {
		if (blockers.some((b: any) => b.code === code)) return;
		if (blockers.length >= MAX_BLOCKERS) return;
		blockers.push({ code, detail: bounded(detail ?? "", 300) });
	};

	if (!resumeReady) {
		addBlocker("resume_not_ready", `resume status is ${resumeStatus}`);
	}
	if (stateValidation) {
		if (stateValidation.valid !== true) {
			addBlocker("state_invalid", "state validate reported invalid");
		}
		if (stateValidation.diverged === true) {
			addBlocker("state_diverged", "state.json and STATE.md mirror diverged");
		}
		if (stateValidation.mirror_sync_pending === true) {
			addBlocker("mirror_sync_pending", "STATE.md mirror sync is pending");
		}
	} else {
		addBlocker("state_validation_missing", "state validate payload was not provided");
	}
	if (stateDigest === null) {
		addBlocker("state_digest_missing", "state payload was not provided for CAS snapshot");
	}
	if (!phase) {
		addBlocker("phase_missing", "resume payload has no resolved focus phase");
	}
	if (phase && phaseRevision === null) {
		addBlocker("phase_revision_invalid", "phase session.revision is missing or invalid");
	}
	if (dirty !== true) {
		addBlocker("nothing_to_save", "phase session.dirty is not true");
	}
	if (!t6Summary.provided) {
		addBlocker("t6_not_provided", "T6 save-work preflight was not provided");
	} else if (t6Summary.error || t6Summary.ok !== true) {
		const detail = t6Summary.error
			? `${t6Summary.error.code}: ${t6Summary.error.message}`
			: "T6 preflight returned ok=false";
		addBlocker("t6_error", detail);
	} else if (
		!t6Summary.complete ||
		!t6Summary.closureAllowed ||
		!t6Summary.readback?.performed ||
		!t6Summary.readback?.ok
	) {
		const codes = t6Summary.blockers.map((b: any) => b.code).filter(Boolean);
		addBlocker("t6_incomplete", codes.length > 0 ? `T6 blockers: ${codes.join(",")}` : "T6 preflight is incomplete");
	}
	for (const b of deliveryCoverage.blockers) {
		if (b.code === "deliverables_uncovered") addBlocker(b.code, b.detail);
	}

	const expected = {
		stateDigest,
		phaseRevision,
		dirty,
	};
	const baseHash = sha256Json({
		v: SAVE_SCHEMA_VERSION,
		projectRoot,
		phase,
		stateReady: resumeReady,
		stateValid: stateValidation?.valid === true,
		stateDiverged: stateValidation?.diverged === true,
		mirrorSyncPending: stateValidation?.mirror_sync_pending === true,
		expected,
		t6: {
			provided: t6Summary.provided,
			ok: t6Summary.ok,
			complete: t6Summary.complete,
			closureAllowed: t6Summary.closureAllowed,
			candidateCounts: t6Summary.candidateCounts,
			dispositions: t6Summary.dispositions,
			readback: t6Summary.readback,
		},
		deliveryCoverage: {
			status: deliveryCoverage.status,
			items: deliveryCoverage.items,
			summary: deliveryCoverage.summary,
		},
	});
	const requestedOpId = asString(input?.opId);
	const opId = requestedOpId && isValidOperationId(requestedOpId) ? requestedOpId : `save-${baseHash.slice(0, 16)}`;
	const steps =
		phase && phaseRevision !== null
			? [
					{
						id: "clear_dirty",
						kind: "clear_dirty",
						phase,
						expectedRevision: phaseRevision,
						requiresHumanApproval: true,
						requiresT6Complete: true,
						status: "pending",
					},
				]
			: [];
	const generatedAt = asString(input?.now) ?? null;
	const sessionBinding = normalizeSessionBinding(input?.sessionBinding);

	return {
		schemaVersion: SAVE_SCHEMA_VERSION,
		kind: "save_plan",
		readOnly: true,
		opId,
		planHash: baseHash,
		...(projectRoot ? { projectRoot } : {}),
		...(sessionBinding ? { sessionBinding } : {}),
		phase,
		position: isRecord(resume?.position)
			? {
					currentPhase: asString(resume.position.current_phase) ?? null,
					currentPlan: asString(resume.position.current_plan) ?? null,
					status: asString(resume.position.status) ?? null,
				}
			: null,
		preconditions: {
			resumeStatus,
			stateValid: stateValidation ? stateValidation.valid === true : null,
			stateDiverged: stateValidation ? stateValidation.diverged === true : null,
			mirrorSyncPending: stateValidation ? stateValidation.mirror_sync_pending === true : null,
			stateDigest,
			phaseRevision,
			dirty,
			t6Provided: t6Summary.provided,
			t6Complete: t6Summary.complete === true,
		},
		t6: t6Summary,
		deliveryCoverage,
		semanticAcceptance,
		steps,
		blockers,
		readyToCommit: blockers.length === 0,
		requiresHumanApproval: true,
		authorizationNotice: SAVE_AUTHORIZATION_NOTICE,
		...(generatedAt ? { generatedAt } : {}),
	};
}

export function createPendingReceipt(input: any = {}) {
	const plan = isRecord(input.plan) ? input.plan : {};
	const opId = asString(input.opId) ?? plan.opId;
	if (!isValidOperationId(opId)) {
		throw new Error("invalid save operation id");
	}
	const generation = asInt(input.generation) ?? 0;
	const now = asString(input.now) ?? new Date().toISOString();
	const sessionBinding = normalizeSessionBinding(input.sessionBinding ?? plan.sessionBinding);
	const expected = isRecord(plan.preconditions) ? plan.preconditions : {};
	const phase = asString(plan.phase) ?? null;
	const expectedRevision = asInt(expected.phaseRevision) ?? null;
	const dirtyBefore = expected.dirty === true;
	return {
		schemaVersion: SAVE_SCHEMA_VERSION,
		kind: "save_operation_receipt",
		opId,
		projectRoot: asString(input.projectRoot) ?? asString(plan.projectRoot) ?? null,
		generation,
		...(sessionBinding ? { sessionBinding } : {}),
		status: "pending",
		planHash: asString(plan.planHash) ?? null,
		phase,
		expected: {
			stateDigest: asString(expected.stateDigest) ?? null,
			phaseRevision: expectedRevision,
			dirty: dirtyBefore,
		},
		stateTransaction: {
			status: "pending",
			kind: "clear_dirty",
			phase,
			expectedRevision,
			dirtyBefore,
		},
		deliveryCoverage: plan.deliveryCoverage ? clone(plan.deliveryCoverage) : buildDeliveryCoverage({}),
		semanticAcceptance: plan.semanticAcceptance ? clone(plan.semanticAcceptance) : buildSemanticAcceptance(),
		steps: Array.isArray(plan.steps) ? plan.steps.map((step: any) => ({ ...clone(step), status: "pending" })) : [],
		readback: null,
		error: null,
		reconciled: false,
		createdAt: now,
		updatedAt: now,
	};
}

function compactWriteResult(result: unknown) {
	if (!isRecord(result)) return null;
	return {
		written: result.written === true,
		...(result.dirty !== undefined ? { dirty: result.dirty === true } : {}),
		...(asInt(result.revision) !== undefined ? { revision: result.revision } : {}),
		...(asInt(result.last_saved_revision) !== undefined ? { lastSavedRevision: result.last_saved_revision } : {}),
		...(asString(result.error_code) ? { errorCode: result.error_code } : {}),
		...(Array.isArray(result.blockers) ? { blockers: result.blockers.slice(0, MAX_BLOCKERS) } : {}),
	};
}

function normalizeReadback(readback: unknown, now: string) {
	if (!isRecord(readback)) return null;
	return {
		ok: readback.ok === true,
		dirty: typeof readback.dirty === "boolean" ? readback.dirty : null,
		revision: asInt(readback.revision) ?? null,
		checkedAt: asString(readback.checkedAt) ?? now,
		source: asString(readback.source) ?? "engine_readback",
	};
}

export function markReceiptCommitted(receipt: any, input: any = {}) {
	const now = asString(input.now) ?? new Date().toISOString();
	const next = clone(receipt);
	const result = compactWriteResult(input.result);
	const readback = normalizeReadback(input.readback, now);
	const committedRevision = readback?.revision ?? result?.revision ?? null;
	next.status = "committed";
	next.stateTransaction = {
		...next.stateTransaction,
		status: "committed",
		...(committedRevision !== null ? { committedRevision } : {}),
		dirtyAfter: false,
	};
	next.steps = next.steps.map((step: any, index: number) =>
		index === 0
			? {
					...step,
					status: "committed",
					...(result ? { result } : {}),
					...(readback ? { readback } : {}),
				}
			: step,
	);
	next.readback = readback;
	next.error = null;
	next.reconciled = next.reconciled === true;
	next.updatedAt = now;
	return next;
}

export function markReceiptFailed(receipt: any, input: any = {}) {
	const now = asString(input.now) ?? new Date().toISOString();
	const next = clone(receipt);
	const result = compactWriteResult(input.result);
	const code = asString(input.code) ?? result?.errorCode ?? "SAVE_FAILED";
	const message = bounded(input.message ?? "", 300) || code;
	next.status = "failed";
	next.stateTransaction = { ...next.stateTransaction, status: "failed" };
	next.steps = next.steps.map((step: any, index: number) =>
		index === 0
			? {
					...step,
					status: "failed",
					...(result ? { result } : {}),
				}
			: step,
	);
	next.error = { code, message };
	next.updatedAt = now;
	return next;
}

export function markReceiptUnknown(receipt: any, input: any = {}) {
	const now = asString(input.now) ?? new Date().toISOString();
	const next = clone(receipt);
	const code = asString(input.code) ?? "SAVE_RESULT_UNKNOWN";
	const message = bounded(input.message ?? "", 300) || code;
	next.status = "unknown";
	next.stateTransaction = { ...next.stateTransaction, status: "unknown" };
	next.steps = next.steps.map((step: any, index: number) => (index === 0 ? { ...step, status: "unknown" } : step));
	next.error = { code, message };
	next.updatedAt = now;
	return next;
}

/**
 * Reconcile a pending/unknown receipt from authoritative readback.
 * Never retries the write. Returns { changed, action, receipt, observation }.
 */
export function reconcileReceipt(receipt: any, observation: unknown, now?: unknown) {
	const at = asString(now) ?? new Date().toISOString();
	const obs = isRecord(observation) ? observation : {};
	const obsRevision = asInt(obs.revision) ?? null;
	const obsDirty = typeof obs.dirty === "boolean" ? obs.dirty : null;
	const result = { changed: false, action: "terminal", receipt, observation: null };
	if (!isRecord(receipt) || !["pending", "unknown"].includes(receipt.status)) {
		return result;
	}
	const expectedRevision = asInt(receipt.expected?.phaseRevision) ?? null;
	const readback = {
		ok: obsDirty !== null && obsRevision !== null,
		dirty: obsDirty,
		revision: obsRevision,
		checkedAt: at,
		source: "engine_readback_reconcile",
	};
	const observationOut = {
		dirty: obsDirty,
		revision: obsRevision,
		expectedRevision,
		readback,
	};
	if (obsDirty === false && obsRevision !== null && expectedRevision !== null && obsRevision > expectedRevision) {
		const next = clone(receipt);
		next.status = "committed";
		next.stateTransaction = {
			...next.stateTransaction,
			status: "committed",
			committedRevision: obsRevision,
			dirtyAfter: false,
		};
		next.steps = next.steps.map((step: any, index: number) =>
			index === 0 ? { ...step, status: "committed", readback } : step,
		);
		next.readback = readback;
		next.error = null;
		next.reconciled = true;
		next.updatedAt = at;
		return { changed: true, action: "committed", receipt: next, observation: observationOut };
	}
	if (obsDirty === true && obsRevision !== null && expectedRevision !== null && obsRevision === expectedRevision) {
		const next = clone(receipt);
		next.status = "failed";
		next.stateTransaction = { ...next.stateTransaction, status: "failed" };
		next.steps = next.steps.map((step: any, index: number) =>
			index === 0 ? { ...step, status: "failed", readback } : step,
		);
		next.readback = readback;
		next.error = {
			code: "RECONCILED_NOT_EXECUTED",
			message: "readback shows dirty state at expected revision; operation did not execute",
		};
		next.reconciled = true;
		next.updatedAt = at;
		return { changed: true, action: "failed", receipt: next, observation: observationOut };
	}
	return { changed: false, action: "unknown", receipt, observation: observationOut };
}

export function summarizeReceipt(receipt: unknown) {
	if (!isRecord(receipt)) return null;
	return {
		schemaVersion: SAVE_SCHEMA_VERSION,
		kind: "save_operation_receipt_summary",
		opId: receipt.opId ?? null,
		status: receipt.status ?? "unknown",
		phase: receipt.phase ?? null,
		generation: asInt(receipt.generation) ?? null,
		planHash: receipt.planHash ?? null,
		stateTransaction: isRecord(receipt.stateTransaction)
			? {
					status: receipt.stateTransaction.status ?? "unknown",
					expectedRevision: receipt.stateTransaction.expectedRevision ?? null,
					committedRevision: receipt.stateTransaction.committedRevision ?? null,
					dirtyBefore: receipt.stateTransaction.dirtyBefore === true,
					dirtyAfter:
						typeof receipt.stateTransaction.dirtyAfter === "boolean" ? receipt.stateTransaction.dirtyAfter : null,
				}
			: null,
		deliveryCoverage: isRecord(receipt.deliveryCoverage)
			? {
					status: receipt.deliveryCoverage.status ?? "unknown",
					summary: receipt.deliveryCoverage.summary ?? null,
				}
			: null,
		semanticAcceptance: isRecord(receipt.semanticAcceptance)
			? {
					status: receipt.semanticAcceptance.status ?? "not_evaluated",
					authority: "user",
					evaluatedByHarness: false,
					autoAccepted: false,
				}
			: null,
		readback: receipt.readback ?? null,
		error: receipt.error ?? null,
		reconciled: receipt.reconciled === true,
		createdAt: receipt.createdAt ?? null,
		updatedAt: receipt.updatedAt ?? null,
	};
}

export const __internal = {
	sha256Json,
	buildT6Summary,
	collectEvidencePaths,
	normalizeDeliverables,
	phaseNumberFromResume,
};
