/**
 * Host-neutral workflow service composing fixed engine ops into WP1/WP2 read
 * contracts plus WP3 save transaction/receipt operations. No Pi imports, no
 * filesystem/network/writes; engine access is delegated to an injected
 * gateway, receipt persistence to an injected receipt store.
 */

import { buildWorkflowAnchor } from "./anchor.ts";
import {
	buildPhaseView,
	buildProgressView,
	buildResumeErrorView,
	buildResumeView,
	buildSnapshot,
	normalizeNextAction,
} from "./core.ts";
import { WorkflowGatewayError } from "./gateway.ts";
import { buildHealthView } from "./health.ts";
import { buildDiscussionView, buildReviewPreflight, validatePlanId } from "./preflight.ts";
import { buildRunPlanGateView } from "./runplan.ts";
import {
	buildSavePlan,
	buildT6Summary,
	createPendingReceipt,
	isValidOperationId,
	markReceiptCommitted,
	markReceiptFailed,
	markReceiptUnknown,
	reconcileReceipt,
	__internal as saveInternal,
} from "./save.ts";
import {
	buildSaveContentPlan,
	buildSaveContentSteps,
	createPendingSaveContentReceipt,
	reconcileSaveContentReceipt,
	SAVE_CONTENT_RECEIPT_KIND,
	saveContentOpId,
	updateSaveContentStep,
} from "./save-content.ts";

function isRecord(value: unknown): value is Record<string, any> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function phaseNumberFromDir(dirName: any): string | null {
	if (typeof dirName !== "string") return null;
	const match = /^([0-9]+(?:\.[0-9]+)*)(?:-|$)/.exec(dirName);
	if (!match) return null;
	const parts = match[1].split(".");
	return [String(Number(parts[0])).padStart(2, "0"), ...parts.slice(1).map((p) => String(Number(p)))].join(".");
}

function readbackFromPhasePayload(raw: any): any {
	if (!isRecord(raw)) return null;
	const phaseStatus = isRecord(raw.phase_status) ? raw.phase_status : null;
	const session = phaseStatus && isRecord(phaseStatus.session) ? phaseStatus.session : null;
	if (!session) return null;
	const revision = Number.isInteger(session.revision) && session.revision >= 0 ? session.revision : null;
	return {
		ok: true,
		dirty: typeof session.dirty === "boolean" ? session.dirty : null,
		revision,
	};
}

function failureResult(code: any, message: any, extra: any = {}): any {
	return {
		ok: false,
		status: "blocked",
		error: { code, message },
		...extra,
	};
}

const SAVE_CONTENT_STEP_METHODS = Object.freeze({
	state_patch: "statePatch",
	state_add_decision: "stateAddDecision",
	add_result: "addResult",
	state_set_open_questions: "stateSetOpenQuestions",
	state_set_pending_todos: "stateSetPendingTodos",
	state_record_session: "stateRecordSession",
	context_append_entry: "appendContextEntry",
	context_update_overview: "updateContextOverview",
	add_deficiency: "addDeficiency",
	write_assessment: "writeAssessmentPayload",
	record_content_review: "recordContentReview",
	close_plan: "closePlan",
	apply_phase_acceptance: "applyPhaseAcceptance",
	clear_dirty: "clearDirty",
});

function saveContentStepOk(result: any): boolean {
	if (!isRecord(result)) return false;
	if (result.ok === false || result.written === false || result.appended === false || result.updated === false)
		return false;
	if (result.error_code !== undefined && result.error_code !== null && result.error_code !== "") return false;
	if (typeof result.error === "string" && result.error.length > 0) return false;
	return (
		result.ok === true ||
		result.written === true ||
		result.appended === true ||
		result.updated === true ||
		result.handoff !== undefined
	);
}

/** Project a previously read state without opening a second filesystem route. */
export function buildStateView(value: Record<string, any>, projectMode: string | null) {
	const positionRaw = isRecord(value.position) ? value.position : {};
	const strings = (list: any, max = 50, maxItem = 400) =>
		Array.isArray(list)
			? list
					.filter((item) => typeof item === "string")
					.slice(0, max)
					.map((item) => item.slice(0, maxItem))
			: [];
	const decisions = Array.isArray(value.decisions)
		? value.decisions.slice(-50).map((item: any) => {
				const d = isRecord(item) ? item : {};
				return {
					...(typeof d.phase === "string" ? { phase: d.phase.slice(0, 20) } : {}),
					...(typeof d.summary === "string" ? { summary: d.summary.slice(0, 400) } : {}),
					...(typeof d.rationale === "string" ? { rationale: d.rationale.slice(0, 400) } : {}),
				};
			})
		: [];
	const results = Array.isArray(value.intermediate_results)
		? value.intermediate_results.slice(-50).map((item: any) => {
				const r = isRecord(item) ? item : {};
				return {
					...(typeof r.id === "string" ? { id: r.id.slice(0, 80) } : {}),
					...(typeof r.description === "string" ? { description: r.description.slice(0, 400) } : {}),
					...(typeof r.phase === "string" ? { phase: r.phase.slice(0, 20) } : {}),
					...(typeof r.verified === "boolean" ? { verified: r.verified } : {}),
				};
			})
		: [];
	const continuation =
		isRecord(value.continuation) && isRecord(value.continuation.handoff)
			? {
					...(typeof value.continuation.handoff.stopped_at === "string"
						? { stoppedAt: value.continuation.handoff.stopped_at.slice(0, 600) }
						: {}),
					...(typeof value.continuation.handoff.resume_file === "string"
						? { resumeFile: value.continuation.handoff.resume_file.slice(0, 200) }
						: {}),
				}
			: {};
	return {
		schemaVersion: 1,
		kind: "state_view",
		readOnly: true,
		mode: projectMode ?? (typeof value.mode === "string" ? value.mode : null),
		position: {
			phase: typeof positionRaw.current_phase === "string" ? positionRaw.current_phase : null,
			plan: typeof positionRaw.current_plan === "string" ? positionRaw.current_plan : null,
			status: typeof positionRaw.status === "string" ? positionRaw.status : null,
			lastActivityDescription:
				typeof positionRaw.last_activity_desc === "string" ? positionRaw.last_activity_desc.slice(0, 600) : null,
			progressPercent: typeof positionRaw.progress_percent === "number" ? positionRaw.progress_percent : null,
		},
		openQuestions: strings(value.open_questions),
		pendingTodos: strings(value.pending_todos),
		decisions,
		results,
		...(Object.keys(continuation).length > 0 ? { handoff: continuation } : {}),
		stateRevision: Number.isInteger(value.state_revision) ? value.state_revision : null,
	};
}

export function createWorkflowService(gateway: any, options: any = {}) {
	if (!gateway || typeof gateway.readProject !== "function") {
		throw new WorkflowGatewayError("ENGINE_UNAVAILABLE", "workflow gateway is unavailable");
	}
	const receiptStore = isRecord(options) ? options.receiptStore : null;

	async function snapshot(cwd: any) {
		const [project, progress] = await Promise.all([gateway.readProject(cwd), gateway.readProgress(cwd)]);
		const phaseDirs = Array.isArray(project.phases) ? project.phases : [];
		const phaseNumbers = [];
		for (const dirName of phaseDirs) {
			if (typeof dirName !== "string") continue;
			const phaseNumber = phaseNumberFromDir(dirName);
			if (!phaseNumber) continue;
			phaseNumbers.push(phaseNumber);
		}
		const phasePayloads = await Promise.all(phaseNumbers.map((phaseNumber) => gateway.readPhase(cwd, phaseNumber)));
		return buildSnapshot({ project, progress, phasePayloads });
	}

	async function phase(cwd: any, phaseArg: any) {
		const raw = await gateway.readPhase(cwd, phaseArg);
		if (raw.phase_found === false || !raw.phase_dir) {
			throw new WorkflowGatewayError("PHASE_INVALID", `phase not found: ${phaseArg}`);
		}
		return buildPhaseView(raw);
	}

	async function progress(cwd: any) {
		const raw = await gateway.readProgress(cwd);
		return buildProgressView(raw);
	}

	async function next(cwd: any) {
		const raw = await gateway.readNext(cwd);
		const action = normalizeNextAction(raw);
		if (!action) {
			throw new WorkflowGatewayError("ENGINE_OUTPUT_INVALID", "suggest-next did not return a next_action");
		}
		return action;
	}

	async function loadResumeRaw(cwd: any, phaseArg: any) {
		let raw = await gateway.readResume(cwd, phaseArg);
		if (!raw.phase_dir && (phaseArg === undefined || phaseArg === null)) {
			const focus = typeof raw.position?.current_phase === "string" ? raw.position.current_phase : null;
			if (focus && /^[0-9]{1,3}(?:\.[0-9]{1,3}){0,4}$/.test(focus)) {
				try {
					const detailed = await gateway.readResume(cwd, focus);
					if (detailed?.phase_dir) raw = detailed;
				} catch {
					// focus phase detail is optional; keep the base resume payload
				}
			}
		}
		return raw;
	}

	async function resume(cwd: any, phaseArg: any) {
		let raw: any;
		try {
			raw = await loadResumeRaw(cwd, phaseArg);
		} catch (error: any) {
			if (error && typeof error.code === "string") {
				if (error.code === "NOT_A_PROJECT") {
					return buildResumeErrorView("not_a_project", ["NOT_A_PROJECT"]);
				}
				if (error.code === "STATE_INVALID") {
					return buildResumeErrorView("state_invalid", ["STATE_INVALID"]);
				}
			}
			throw error;
		}
		let nextRaw = null;
		try {
			nextRaw = await gateway.readNext(cwd);
		} catch {
			nextRaw = null;
		}
		return buildResumeView({ resume: raw, next: nextRaw });
	}

	async function anchor(cwd: any) {
		const raw = await loadResumeRaw(cwd, undefined);
		let nextRaw = null;
		try {
			nextRaw = await gateway.readNext(cwd);
		} catch {
			nextRaw = null;
		}
		return buildWorkflowAnchor({ resume: raw, next: nextRaw });
	}

	function requireSaveGateway() {
		for (const method of ["readResume", "readStateValidate", "readState", "clearDirty"]) {
			if (typeof gateway[method] !== "function") {
				throw new WorkflowGatewayError("ENGINE_UNAVAILABLE", `workflow gateway missing ${method}`);
			}
		}
	}

	function requireStore() {
		if (
			!receiptStore ||
			typeof receiptStore.getReceipt !== "function" ||
			typeof receiptStore.withLedger !== "function"
		) {
			throw new WorkflowGatewayError("RECEIPT_STORE_UNAVAILABLE", "workflow receipt store is unavailable");
		}
		return receiptStore;
	}

	async function readStateValidation(cwd: any) {
		try {
			const payload = await gateway.readStateValidate(cwd);
			return isRecord(payload)
				? {
						valid: payload.valid === true,
						diverged: payload.diverged === true,
						mirror_sync_pending: payload.mirror_sync_pending === true,
						issues: Array.isArray(payload.issues) ? payload.issues.slice(0, 20) : [],
						divergences: Array.isArray(payload.divergences) ? payload.divergences.slice(0, 20) : [],
					}
				: { valid: false, diverged: null, mirror_sync_pending: null, error: "invalid payload" };
		} catch (error: any) {
			if (error && (error.code === "STATE_INVALID" || error.code === "NOT_A_PROJECT")) {
				return { valid: false, diverged: null, mirror_sync_pending: null, error: error.code };
			}
			throw error;
		}
	}

	async function readStatePayload(cwd: any) {
		try {
			return await gateway.readState(cwd);
		} catch {
			return undefined;
		}
	}

	async function savePlan(cwd: any, planOptions: any = {}) {
		requireSaveGateway();
		const resumeRaw = await loadResumeRaw(cwd, undefined);
		const stateValidation = await readStateValidation(cwd);
		const statePayload = await readStatePayload(cwd);
		const projectRoot = asString(planOptions.projectRoot) ?? cwd;
		const now = asString(planOptions.now) ?? new Date().toISOString();
		const plan = buildSavePlan({
			resume: resumeRaw,
			stateValidation,
			statePayload,
			t6: planOptions.t6,
			deliverables: planOptions.deliverables,
			opId: planOptions.opId,
			now,
			sessionBinding: planOptions.sessionBinding,
			projectRoot,
		});
		return plan;
	}

	async function updateReceipt(cwd: any, projectRoot: any, opId: any, updater: any) {
		const store = requireStore();
		return store.withLedger(projectRoot ?? cwd, async (ledger: any) => {
			const current = ledger.operations[opId];
			if (!isRecord(current)) return { write: false, value: null };
			const next = updater(current);
			if (!next) return { write: false, value: null };
			ledger.operations[opId] = next;
			if (next.status === "pending" || next.status === "unknown") {
				ledger.activeOpId = opId;
			} else if (ledger.activeOpId === opId) {
				ledger.activeOpId = null;
			}
			return { write: true, value: next };
		});
	}

	async function commitSave(cwd: any, commitOptions: any = {}) {
		let store: any;
		try {
			store = requireStore();
			requireSaveGateway();
		} catch (error: any) {
			return failureResult(error.code ?? "SAVE_UNAVAILABLE", error.message ?? String(error));
		}
		const plan = commitOptions.plan;
		if (!isRecord(plan) || plan.kind !== "save_plan") {
			return failureResult("INVALID_PLAN", "a save_plan object is required");
		}
		if (commitOptions.approved !== true) {
			return failureResult(
				"APPROVAL_REQUIRED",
				"explicit human approval is required (approved:true); READY is not authorization",
			);
		}
		if (plan.readyToCommit !== true) {
			return failureResult("PLAN_NOT_READY", "save plan is not ready to commit", {
				blockers: Array.isArray(plan.blockers) ? plan.blockers : [],
			});
		}
		const opId = asString(commitOptions.opId) ?? asString(plan.opId);
		if (!opId || !isValidOperationId(opId)) {
			return failureResult("INVALID_OPERATION_ID", "invalid save operation id");
		}
		const projectRoot = asString(plan.projectRoot) ?? cwd;
		const now = asString(commitOptions.now) ?? new Date().toISOString();

		// Idempotency/terminal replay first: existing receipts are never retried.
		let existing: any;
		try {
			existing = await store.getReceipt(projectRoot, opId);
		} catch (error: any) {
			return failureResult(error.code ?? "RECEIPT_STORE_ERROR", error.message ?? String(error));
		}
		if (existing) {
			if (existing.status === "committed") {
				return { ok: true, status: "committed", idempotent: true, receipt: existing };
			}
			if (existing.status === "failed") {
				return {
					ok: false,
					status: "failed",
					idempotent: true,
					receipt: existing,
					error: existing.error ?? { code: "OPERATION_FAILED", message: "operation already failed" },
				};
			}
			return {
				ok: false,
				status: existing.status,
				idempotent: true,
				needsReconcile: true,
				receipt: existing,
				error: {
					code: existing.status === "pending" ? "OPERATION_PENDING" : "OPERATION_UNKNOWN",
					message:
						"operation already recorded; reconcile/readback is required and no automatic retry is performed",
				},
			};
		}

		// Fresh preconditions: never trust a stale plan.
		let freshResume: any;
		let freshValidation: any;
		let freshState: any;
		try {
			freshResume = await loadResumeRaw(cwd, plan.phase ?? undefined);
			freshValidation = await readStateValidation(cwd);
			freshState = await readStatePayload(cwd);
		} catch (error: any) {
			return failureResult(error.code ?? "PRECONDITION_READ_FAILED", error.message ?? String(error));
		}
		const freshPhase = saveInternal.phaseNumberFromResume(freshResume);
		const freshSession = isRecord(freshResume?.phase_status?.session) ? freshResume.phase_status.session : null;
		const freshRevision = freshSession && Number.isInteger(freshSession.revision) ? freshSession.revision : null;
		const freshDirty = freshSession && typeof freshSession.dirty === "boolean" ? freshSession.dirty : null;
		const expectedRevision = plan.preconditions?.phaseRevision;
		if (
			freshPhase !== plan.phase ||
			freshDirty !== true ||
			freshRevision === null ||
			freshRevision !== expectedRevision
		) {
			return failureResult(
				"REVISION_CONFLICT",
				`save plan precondition mismatch: plan phase/revision ${plan.phase}/${expectedRevision}, current ${freshPhase}/${freshRevision} dirty=${freshDirty}`,
				{ currentRevision: freshRevision, currentDirty: freshDirty },
			);
		}
		if (
			freshValidation.valid !== true ||
			freshValidation.diverged === true ||
			freshValidation.mirror_sync_pending === true
		) {
			return failureResult("STATE_INVALID", "state validation failed at commit preflight");
		}
		const freshDigest = freshState !== undefined ? saveInternal.sha256Json(freshState) : null;
		if (plan.preconditions?.stateDigest && freshDigest && freshDigest !== plan.preconditions.stateDigest) {
			return failureResult("REVISION_CONFLICT", "state.json digest changed since the save plan was built");
		}

		// Persist pending receipt + active marker before any engine write.
		let pendingReceipt: any = null;
		let raceResult: any = null;
		try {
			await store.withLedger(projectRoot, async (ledger: any) => {
				if (ledger.operations[opId]) {
					raceResult = { kind: "existing", receipt: ledger.operations[opId] };
					return { write: false, value: null };
				}
				if (ledger.activeOpId && ledger.operations[ledger.activeOpId]) {
					const active = ledger.operations[ledger.activeOpId];
					if (active.status === "pending" || active.status === "unknown") {
						raceResult = { kind: "active", receipt: active };
						return { write: false, value: null };
					}
				}
				ledger.generation = (Number.isInteger(ledger.generation) ? ledger.generation : 0) + 1;
				const receipt = createPendingReceipt({
					plan,
					opId,
					generation: ledger.generation,
					now,
					sessionBinding: commitOptions.sessionBinding ?? plan.sessionBinding,
					projectRoot,
				});
				ledger.operations[opId] = receipt;
				ledger.activeOpId = opId;
				pendingReceipt = receipt;
				return { write: true, value: true };
			});
		} catch (error: any) {
			return failureResult(error.code ?? "RECEIPT_WRITE_FAILED", error.message ?? String(error));
		}
		if (raceResult) {
			const r = raceResult.receipt;
			return {
				ok: r.status === "committed",
				status: r.status,
				idempotent: true,
				...(r.status === "pending" || r.status === "unknown" ? { needsReconcile: true } : {}),
				receipt: r,
				error:
					r.status === "failed"
						? (r.error ?? { code: "OPERATION_FAILED", message: "operation already failed" })
						: r.status === "committed"
							? undefined
							: {
									code: r.status === "pending" ? "OPERATION_PENDING" : "OPERATION_UNKNOWN",
									message: "another save operation is unresolved for this project",
								},
			};
		}
		if (!pendingReceipt) {
			return failureResult("RECEIPT_WRITE_FAILED", "pending receipt was not persisted");
		}

		let updatedReceipt: any;
		try {
			const result = await gateway.clearDirty(cwd, plan.phase, expectedRevision);
			if (result && result.written === true) {
				let readback = null;
				let readbackOk = false;
				try {
					const after = await loadResumeRaw(cwd, plan.phase);
					const rb = readbackFromPhasePayload(after);
					if (rb) {
						const committedRevision = Number.isInteger(result.revision) ? result.revision : expectedRevision + 1;
						const revisionOk =
							rb.revision !== null &&
							(rb.revision === committedRevision ||
								rb.revision === expectedRevision + 1 ||
								rb.revision > expectedRevision);
						readback = {
							ok: rb.dirty === false && revisionOk,
							dirty: rb.dirty,
							revision: rb.revision,
							checkedAt: now,
							source: "engine_resume_readback",
						};
						readbackOk = readback.ok;
					}
				} catch {
					readback = null;
				}
				if (readbackOk) {
					updatedReceipt = markReceiptCommitted(pendingReceipt, {
						result,
						readback,
						now,
					});
				} else {
					updatedReceipt = markReceiptUnknown(pendingReceipt, {
						code: "READBACK_MISMATCH",
						message: "engine reported written=true but post-save readback did not confirm clean state",
						now,
					});
				}
			} else {
				const code = asString(result?.error_code) ?? "SAVE_WRITE_REJECTED";
				const message = asString(result?.error) ?? "engine rejected clear_dirty without writing";
				updatedReceipt = markReceiptFailed(pendingReceipt, {
					code,
					message,
					result,
					now,
				});
			}
		} catch (error: any) {
			const code = asString(error?.code) ?? "SAVE_RESULT_UNKNOWN";
			const message = asString(error?.message) ?? "clear_dirty execution error";
			if (
				["ENGINE_UNAVAILABLE", "INVALID_PARAMS", "PHASE_INVALID", "NO_WORKSPACE", "NOT_A_PROJECT"].includes(code)
			) {
				updatedReceipt = markReceiptFailed(pendingReceipt, { code, message, now });
			} else {
				updatedReceipt = markReceiptUnknown(pendingReceipt, {
					code: code === "WRITE_RESULT_UNKNOWN" ? code : "SAVE_RESULT_UNKNOWN",
					message,
					now,
				});
			}
		}

		try {
			const persisted = await updateReceipt(cwd, projectRoot, opId, () => updatedReceipt);
			if (persisted) updatedReceipt = persisted;
		} catch (error: any) {
			// Engine write already happened but receipt persistence failed: return
			// the in-memory unknown/terminal status and force reconciliation later.
			return {
				ok: false,
				status: updatedReceipt.status === "committed" ? "unknown" : updatedReceipt.status,
				needsReconcile: true,
				receipt: updatedReceipt,
				error: {
					code: error.code ?? "RECEIPT_PERSIST_FAILED",
					message: "receipt persistence failed after operation; reconcile before any retry",
				},
			};
		}

		const out: any = {
			ok: updatedReceipt.status === "committed",
			status: updatedReceipt.status,
			idempotent: false,
			receipt: updatedReceipt,
		};
		if (updatedReceipt.error) out.error = updatedReceipt.error;
		if (updatedReceipt.status === "unknown") out.needsReconcile = true;
		return out;
	}

	async function reconcileSave(cwd: any, opId: any, reconcileOptions: any = {}) {
		let store: any;
		try {
			store = requireStore();
			requireSaveGateway();
		} catch (error: any) {
			return failureResult(error.code ?? "SAVE_UNAVAILABLE", error.message ?? String(error));
		}
		if (!isValidOperationId(opId)) {
			return failureResult("INVALID_OPERATION_ID", "invalid save operation id");
		}
		const projectRoot = asString(reconcileOptions.projectRoot) ?? cwd;
		const now = asString(reconcileOptions.now) ?? new Date().toISOString();
		let receipt: any;
		try {
			receipt = await store.getReceipt(projectRoot, opId);
		} catch (error: any) {
			return failureResult(error.code ?? "RECEIPT_STORE_ERROR", error.message ?? String(error));
		}
		if (!receipt) {
			return failureResult("NOT_FOUND", `no save receipt for operation ${opId}`);
		}
		if (receipt.status !== "pending" && receipt.status !== "unknown") {
			return { ok: true, changed: false, action: "terminal", receipt, observation: null };
		}
		let observation = null;
		try {
			const raw = await loadResumeRaw(cwd, receipt.phase ?? undefined);
			const rb = readbackFromPhasePayload(raw);
			if (rb) observation = { dirty: rb.dirty, revision: rb.revision };
		} catch {
			observation = null;
		}
		const reconciled =
			receipt.kind === SAVE_CONTENT_RECEIPT_KIND
				? reconcileSaveContentReceipt(receipt, observation, now)
				: reconcileReceipt(receipt, observation, now);
		if (reconciled.changed) {
			try {
				await updateReceipt(cwd, projectRoot, opId, () => reconciled.receipt);
			} catch (error: any) {
				return failureResult(error.code ?? "RECEIPT_WRITE_FAILED", error.message ?? String(error));
			}
		}
		return {
			ok: true,
			changed: reconciled.changed,
			action: reconciled.action,
			receipt: reconciled.receipt,
			observation: reconciled.observation,
		};
	}

	async function commitSaveContent(cwd: any, commitOptions: any = {}) {
		let store: any;
		try {
			store = requireStore();
			requireSaveGateway();
		} catch (error: any) {
			return failureResult(error.code ?? "SAVE_UNAVAILABLE", error.message ?? String(error));
		}
		if (commitOptions.approved !== true) {
			return failureResult(
				"APPROVAL_REQUIRED",
				"explicit human approval is required (approved:true); READY is not authorization",
			);
		}
		const built = buildSaveContentPlan(commitOptions.plan);
		if (!built.ok) {
			return failureResult("INVALID_PLAN", `${built.code}: ${built.message}`, {
				blockers: [{ code: built.code, detail: built.message }],
			});
		}
		const plan = built.value;
		const opId = saveContentOpId(plan);
		if (!opId) return failureResult("INVALID_OPERATION_ID", "could not derive a valid save-content operation id");
		const projectRoot = asString(commitOptions.projectRoot) ?? cwd;
		const now = asString(commitOptions.now) ?? new Date().toISOString();
		const t6Summary = buildT6Summary(commitOptions.t6);
		const t6Controller = isRecord(commitOptions.t6Controller) ? commitOptions.t6Controller : null;
		const staticT6Complete =
			t6Summary.provided === true &&
			t6Summary.ok === true &&
			t6Summary.complete === true &&
			t6Summary.closureAllowed === true &&
			t6Summary.readback?.ok === true;
		if (!staticT6Complete) {
			if (
				!t6Controller ||
				typeof t6Controller.precheck !== "function" ||
				typeof t6Controller.finalize !== "function"
			) {
				return failureResult(
					"T6_INCOMPLETE",
					"save-content commit requires complete T6 preflight (ok+complete+closureAllowed+readback) or a T6 controller",
					{ t6: t6Summary },
				);
			}
			let precheck: any;
			try {
				precheck = await t6Controller.precheck({ plan, cwd });
			} catch (error: any) {
				return failureResult(error?.code ?? "T6_PRECHECK_FAILED", error?.message ?? "T6 precheck failed");
			}
			if (!precheck || precheck.ok !== true) {
				return failureResult(
					precheck?.error?.code ?? "T6_INCOMPLETE",
					precheck?.error?.message ?? "T6 precheck failed",
					{ blockers: Array.isArray(precheck?.error?.blockers) ? precheck.error.blockers : [] },
				);
			}
		}
		const stepsTemplate = buildSaveContentSteps(plan);
		if (stepsTemplate.length === 0) return failureResult("EMPTY_PLAN", "save-content plan has no steps");
		try {
			requireGatewayMethods(["readResume", "readStateValidate", "readState", "clearDirty"]);
			for (const step of stepsTemplate) {
				const method = (SAVE_CONTENT_STEP_METHODS as Record<string, any>)[step.op];
				if (!method) return failureResult("UNSUPPORTED_STEP", `unsupported save-content step: ${step.op}`);
				requireGatewayMethods([method]);
			}
		} catch (error: any) {
			return failureResult(error.code ?? "ENGINE_UNAVAILABLE", error.message ?? String(error));
		}

		let existing: any;
		try {
			existing = await store.getReceipt(projectRoot, opId);
		} catch (error: any) {
			return failureResult(error.code ?? "RECEIPT_STORE_ERROR", error.message ?? String(error));
		}
		if (existing) {
			if (existing.status === "committed") {
				return { ok: true, status: "committed", idempotent: true, opId, receipt: existing };
			}
			if (existing.status === "failed") {
				return {
					ok: false,
					status: "failed",
					idempotent: true,
					opId,
					receipt: existing,
					error: existing.error ?? { code: "OPERATION_FAILED", message: "operation already failed" },
				};
			}
			return {
				ok: false,
				status: existing.status,
				idempotent: true,
				needsReconcile: true,
				opId,
				receipt: existing,
				error: {
					code: existing.status === "pending" ? "OPERATION_PENDING" : "OPERATION_UNKNOWN",
					message:
						"operation already recorded; reconcile/readback is required and no automatic retry is performed",
				},
			};
		}

		let freshResume: any;
		let freshValidation: any;
		let freshState: any;
		try {
			freshResume = await loadResumeRaw(cwd, plan.phase);
			freshValidation = await readStateValidation(cwd);
			freshState = await readStatePayload(cwd);
		} catch (error: any) {
			return failureResult(error.code ?? "PRECONDITION_READ_FAILED", error.message ?? String(error));
		}
		const freshPhase = saveInternal.phaseNumberFromResume(freshResume);
		const freshSession = isRecord(freshResume?.phase_status?.session) ? freshResume.phase_status.session : null;
		const freshRevision = freshSession && Number.isInteger(freshSession.revision) ? freshSession.revision : null;
		const freshDirty = freshSession && typeof freshSession.dirty === "boolean" ? freshSession.dirty : null;
		const expectedRevision = plan.preconditions.phaseRevision;
		if (
			freshPhase !== plan.phase ||
			freshDirty !== true ||
			freshRevision === null ||
			freshRevision !== expectedRevision
		) {
			return failureResult(
				"REVISION_CONFLICT",
				`save-content precondition mismatch: plan phase/revision ${plan.phase}/${expectedRevision}, current ${freshPhase}/${freshRevision} dirty=${freshDirty}`,
				{ currentRevision: freshRevision, currentDirty: freshDirty },
			);
		}
		if (
			freshValidation.valid !== true ||
			freshValidation.diverged === true ||
			freshValidation.mirror_sync_pending === true
		) {
			return failureResult("STATE_INVALID", "state validation failed at save-content preflight");
		}
		const freshDigest = freshState !== undefined ? saveInternal.sha256Json(freshState) : null;
		if (plan.preconditions.stateDigest && freshDigest && freshDigest !== plan.preconditions.stateDigest) {
			return failureResult("REVISION_CONFLICT", "state.json digest changed since the save-content plan was built");
		}

		let pendingReceipt: any = null;
		let raceResult: any = null;
		try {
			await store.withLedger(projectRoot, async (ledger: any) => {
				if (ledger.operations[opId]) {
					raceResult = { kind: "existing", receipt: ledger.operations[opId] };
					return { write: false, value: null };
				}
				if (ledger.activeOpId && ledger.operations[ledger.activeOpId]) {
					const active = ledger.operations[ledger.activeOpId];
					if (active.status === "pending" || active.status === "unknown") {
						raceResult = { kind: "active", receipt: active };
						return { write: false, value: null };
					}
				}
				ledger.generation = (Number.isInteger(ledger.generation) ? ledger.generation : 0) + 1;
				const created = createPendingSaveContentReceipt({
					plan,
					opId,
					generation: ledger.generation,
					now,
					sessionBinding: commitOptions.sessionBinding,
					projectRoot,
				});
				if (!created.ok) {
					raceResult = { kind: "error", error: { code: created.code, message: created.message } };
					return { write: false, value: null };
				}
				ledger.operations[opId] = created.value;
				ledger.activeOpId = opId;
				pendingReceipt = created.value;
				return { write: true, value: true };
			});
		} catch (error: any) {
			return failureResult(error.code ?? "RECEIPT_WRITE_FAILED", error.message ?? String(error));
		}
		if (raceResult) {
			if (raceResult.kind === "error") return failureResult(raceResult.error.code, raceResult.error.message);
			const r = raceResult.receipt;
			if (raceResult.kind === "existing") {
				if (r.status === "committed") return { ok: true, status: "committed", idempotent: true, opId, receipt: r };
				return {
					ok: false,
					status: r.status,
					idempotent: true,
					needsReconcile: r.status === "pending" || r.status === "unknown",
					opId,
					receipt: r,
					error: r.error ?? {
						code:
							r.status === "pending"
								? "OPERATION_PENDING"
								: r.status === "unknown"
									? "OPERATION_UNKNOWN"
									: "OPERATION_FAILED",
						message: "operation already recorded; no automatic retry is performed",
					},
				};
			}
			return failureResult(
				"ACTIVE_OPERATION_EXISTS",
				`active ${r.status} operation ${r.opId} blocks a new save-content commit`,
				{ receipt: r },
			);
		}

		async function persistReceipt(next: any) {
			try {
				await updateReceipt(cwd, projectRoot, opId, () => next);
				return true;
			} catch {
				return false;
			}
		}

		let receipt: any = pendingReceipt;
		let committedCount = 0;
		let clearExpectedRevision = null;
		let clearResult = null;
		let t6Finalized = !t6Controller;
		let t6FinalizeResult = null;

		async function finalizeT6Gate() {
			if (t6Finalized) return { ok: true };
			t6Finalized = true;
			let finalized: any;
			try {
				finalized = await t6Controller.finalize({ plan, cwd, receipt });
			} catch (error: any) {
				finalized = {
					ok: false,
					error: {
						code: error?.code ?? "T6_FINALIZE_FAILED",
						message: (error instanceof Error ? error.message : String(error ?? "T6 finalize failed")).slice(
							0,
							500,
						),
					},
				};
			}
			if (finalized && finalized.ok === true) return { ok: true };
			const error = finalized?.error ?? {
				code: "T6_FINALIZE_FAILED",
				message: "T6 finalize failed before clear_dirty",
			};
			const failedStatus = committedCount === 0 ? "failed" : "unknown";
			receipt.status = failedStatus;
			receipt.error = error;
			receipt.updatedAt = new Date().toISOString();
			receipt.stateTransaction = { ...receipt.stateTransaction, status: failedStatus };
			await persistReceipt(receipt);
			t6FinalizeResult = {
				ok: false,
				status: failedStatus,
				idempotent: false,
				needsReconcile: failedStatus === "unknown",
				opId,
				receipt,
				error,
			};
			return t6FinalizeResult;
		}

		for (const step of stepsTemplate) {
			const at = new Date().toISOString();
			let result: any;
			try {
				switch (step.op) {
					case "state_patch":
						result = await gateway.statePatch(cwd, step.input.pairs);
						break;
					case "state_add_decision":
						result = await gateway.stateAddDecision(cwd, step.input);
						break;
					case "add_result":
						result = await gateway.addResult(cwd, step.input);
						break;
					case "state_set_open_questions":
						result = await gateway.stateSetOpenQuestions(cwd, step.input.items);
						break;
					case "state_set_pending_todos":
						result = await gateway.stateSetPendingTodos(cwd, step.input.items);
						break;
					case "state_record_session":
						result = await gateway.stateRecordSession(cwd, step.input);
						break;
					case "context_append_entry":
						result = await gateway.appendContextEntry(cwd, step.input.phase, step.input.plan, step.input.entry);
						break;
					case "context_update_overview":
						result = await gateway.updateContextOverview(cwd, step.input.text);
						break;
					case "add_deficiency":
						result = await gateway.addDeficiency(cwd, step.input);
						break;
					case "write_assessment": {
						const payload: any = {
							status: step.input.status,
							source: step.input.source,
							evidence: step.input.evidence,
						};
						if (step.input.criteria !== undefined) payload.criteria = step.input.criteria;
						if (step.input.provisional !== undefined) payload.provisional = step.input.provisional;
						if (step.input.reviewed_by !== undefined) payload.reviewed_by = step.input.reviewed_by;
						result = await gateway.writeAssessmentPayload(
							cwd,
							step.input.phase ?? plan.phase,
							step.input.plan,
							payload,
						);
						break;
					}
					case "record_content_review": {
						const crInput: any = {
							status: step.input.status,
							reviewer: step.input.reviewer,
						};
						if (step.input.inputsHash !== undefined) crInput.inputsHash = step.input.inputsHash;
						if (step.input.findings !== undefined) crInput.findings = step.input.findings;
						if (step.input.exemptions !== undefined) crInput.exemptions = step.input.exemptions;
						if (step.input.summaryTitle !== undefined) crInput.summaryTitle = step.input.summaryTitle;
						if (step.input.summaryMd !== undefined) crInput.summaryMd = step.input.summaryMd;
						if (step.input.entry !== undefined) crInput.entry = step.input.entry;
						if (step.input.scope !== undefined) crInput.scope = step.input.scope;
						if (step.input.snapshotId !== undefined) crInput.snapshotId = step.input.snapshotId;
						result = await gateway.recordContentReview(
							cwd,
							step.input.phase ?? plan.phase,
							step.input.plan,
							crInput,
						);
						break;
					}
					case "close_plan": {
						const closeInput: any = {
							summaryTitle: step.input.summaryTitle,
							summaryMd: step.input.summaryMd,
						};
						if (step.input.entry !== undefined) closeInput.entry = step.input.entry;
						if (step.input.evidencePaths !== undefined) closeInput.evidencePaths = step.input.evidencePaths;
						if (step.input.snapshotId !== undefined) closeInput.snapshotId = step.input.snapshotId;
						result = await gateway.closePlan(cwd, step.input.phase ?? plan.phase, step.input.plan, closeInput);
						break;
					}
					case "apply_phase_acceptance":
						result = await gateway.applyPhaseAcceptance(cwd, plan.phase, step.input.accepted);
						break;
					case "clear_dirty": {
						const gate = await finalizeT6Gate();
						if (gate.ok !== true) return t6FinalizeResult;
						const rawNow = await loadResumeRaw(cwd, plan.phase);
						const nowSession = isRecord(rawNow?.phase_status?.session) ? rawNow.phase_status.session : null;
						const nowPhase = saveInternal.phaseNumberFromResume(rawNow);
						if (
							nowPhase !== plan.phase ||
							!nowSession ||
							nowSession.dirty !== true ||
							!Number.isInteger(nowSession.revision)
						) {
							result = {
								ok: false,
								written: false,
								error_code: "revision_conflict",
								error: "phase dirty/revision precondition changed before clear_dirty",
							};
						} else {
							clearExpectedRevision = nowSession.revision;
							result = await gateway.clearDirty(cwd, plan.phase, clearExpectedRevision);
							clearResult = result;
						}
						break;
					}
					default:
						return failureResult("UNSUPPORTED_STEP", `unsupported save-content step: ${step.op}`);
				}
				if (!saveContentStepOk(result)) {
					const error = {
						code: isRecord(result) && typeof result.error_code === "string" ? result.error_code : "STEP_REJECTED",
						message:
							isRecord(result) && typeof result.error === "string"
								? result.error.slice(0, 500)
								: "owner primitive rejected the step",
					};
					const failedStatus =
						committedCount === 0 && !["WRITE_RESULT_UNKNOWN", "READ_FAILED"].includes(error.code)
							? "failed"
							: "unknown";
					const stepUpdate = updateSaveContentStep(receipt, step.id, {
						status: failedStatus,
						at,
						result,
						error,
					});
					if (stepUpdate.ok) receipt = stepUpdate.value;
					receipt.status = failedStatus;
					receipt.error = error;
					receipt.updatedAt = at;
					receipt.stateTransaction = { ...receipt.stateTransaction, status: failedStatus };
					await persistReceipt(receipt);
					return {
						ok: false,
						status: failedStatus,
						idempotent: false,
						needsReconcile: failedStatus === "unknown",
						opId,
						receipt,
						error,
					};
				}
				committedCount += 1;
				const stepUpdate = updateSaveContentStep(receipt, step.id, { status: "committed", at, result });
				if (stepUpdate.ok) receipt = stepUpdate.value;
				receipt.updatedAt = at;
				const persisted = await persistReceipt(receipt);
				if (!persisted) {
					receipt.status = "unknown";
					receipt.error = {
						code: "RECEIPT_PERSIST_FAILED",
						message: "step committed but receipt persistence failed",
					};
					return {
						ok: false,
						status: "unknown",
						idempotent: false,
						needsReconcile: true,
						opId,
						receipt,
						error: receipt.error,
					};
				}
			} catch (error: any) {
				const code = isRecord(error) && typeof error.code === "string" ? error.code : "STEP_FAILED";
				const message = (error instanceof Error ? error.message : String(error ?? "step failed")).slice(0, 500);
				const errorInfo = { code, message };
				const failedStatus =
					committedCount === 0 && !["WRITE_RESULT_UNKNOWN", "READ_FAILED"].includes(code) ? "failed" : "unknown";
				const stepUpdate = updateSaveContentStep(receipt, step.id, { status: failedStatus, at, error: errorInfo });
				if (stepUpdate.ok) receipt = stepUpdate.value;
				receipt.status = failedStatus;
				receipt.error = errorInfo;
				receipt.updatedAt = at;
				receipt.stateTransaction = { ...receipt.stateTransaction, status: failedStatus };
				await persistReceipt(receipt);
				return {
					ok: false,
					status: failedStatus,
					idempotent: false,
					needsReconcile: failedStatus === "unknown",
					opId,
					receipt,
					error: errorInfo,
				};
			}
		}

		if (!t6Finalized) {
			const gate = await finalizeT6Gate();
			if (gate.ok !== true) return t6FinalizeResult;
		}

		let readback = null;
		if (plan.clearDirty === true) {
			try {
				const rawAfter = await loadResumeRaw(cwd, plan.phase);
				const rb = readbackFromPhasePayload(rawAfter);
				if (rb)
					readback = {
						ok: true,
						dirty: rb.dirty,
						revision: rb.revision,
						checkedAt: new Date().toISOString(),
						source: "engine_resume_readback",
					};
			} catch {
				readback = null;
			}
			const readbackOk =
				readback &&
				readback.dirty === false &&
				readback.revision !== null &&
				(clearExpectedRevision === null || readback.revision > clearExpectedRevision);
			if (!readbackOk) {
				const error = {
					code: "READBACK_MISMATCH",
					message: "clear_dirty reported written but post-save readback did not confirm clean state",
				};
				receipt.status = "unknown";
				receipt.error = error;
				receipt.readback = readback;
				receipt.updatedAt = new Date().toISOString();
				receipt.stateTransaction = { ...receipt.stateTransaction, status: "unknown" };
				await persistReceipt(receipt);
				return { ok: false, status: "unknown", idempotent: false, needsReconcile: true, opId, receipt, error };
			}
		}

		let finalValidation: any;
		try {
			finalValidation = await readStateValidation(cwd);
		} catch {
			finalValidation = { valid: false, diverged: true, mirror_sync_pending: true };
		}
		if (
			finalValidation.valid !== true ||
			finalValidation.diverged === true ||
			finalValidation.mirror_sync_pending === true
		) {
			const error = {
				code: "FINAL_STATE_INVALID",
				message: "post-save state validation failed; result requires reconciliation",
			};
			receipt.status = "unknown";
			receipt.error = error;
			receipt.readback = readback;
			receipt.updatedAt = new Date().toISOString();
			receipt.stateTransaction = { ...receipt.stateTransaction, status: "unknown" };
			await persistReceipt(receipt);
			return { ok: false, status: "unknown", idempotent: false, needsReconcile: true, opId, receipt, error };
		}

		const at = new Date().toISOString();
		receipt.status = "committed";
		receipt.error = null;
		receipt.updatedAt = at;
		receipt.readback = readback;
		receipt.stateTransaction = {
			...receipt.stateTransaction,
			status: "committed",
			committedRevision: readback?.revision ?? clearResult?.revision ?? null,
			dirtyAfter: readback?.dirty ?? null,
		};
		const persisted = await persistReceipt(receipt);
		if (!persisted) {
			return {
				ok: false,
				status: "unknown",
				idempotent: false,
				needsReconcile: true,
				opId,
				receipt,
				error: { code: "RECEIPT_PERSIST_FAILED", message: "commit succeeded but receipt persistence failed" },
			};
		}
		return { ok: true, status: "committed", idempotent: false, opId, receipt };
	}

	async function getSaveReceipt(cwd: any, opId: any, receiptOptions: any = {}) {
		const store = requireStore();
		if (!isValidOperationId(opId)) {
			throw new WorkflowGatewayError("INVALID_OPERATION_ID", "invalid save operation id");
		}
		const projectRoot = asString(receiptOptions.projectRoot) ?? cwd;
		return store.getReceipt(projectRoot, opId);
	}

	async function listSaveReceipts(cwd: any, receiptOptions: any = {}) {
		const store = requireStore();
		const projectRoot = asString(receiptOptions.projectRoot) ?? cwd;
		return store.listReceipts(projectRoot);
	}

	function requireGatewayMethods(methods: any) {
		for (const method of methods) {
			if (typeof gateway[method] !== "function") {
				throw new WorkflowGatewayError("ENGINE_UNAVAILABLE", `workflow gateway missing ${method}`);
			}
		}
	}

	async function state(cwd: any) {
		requireGatewayMethods(["readState"]);
		const raw = await gateway.readState(cwd);
		const value = isRecord(raw) ? raw : {};
		let projectMode = null;
		try {
			const project = await gateway.readProject(cwd);
			if (isRecord(project) && typeof project.mode === "string") projectMode = project.mode;
		} catch {
			projectMode = null;
		}
		return buildStateView(value, projectMode);
	}

	async function health(cwd: any) {
		requireGatewayMethods(["readHealth"]);
		const raw = await gateway.readHealth(cwd);
		return buildHealthView(raw);
	}

	async function discussion(cwd: any, phaseArg: any) {
		requireGatewayMethods(["readDiscussion"]);
		const raw = await gateway.readDiscussion(cwd, phaseArg);
		return buildDiscussionView({
			phase: phaseArg,
			parsed: isRecord(raw?.parsed) ? raw.parsed : {},
			metrics: isRecord(raw?.metrics) ? raw.metrics : {},
		});
	}

	async function reviewPreflight(cwd: any, phaseArg: any, planArg: any) {
		requireGatewayMethods(["readPhase", "readReviewPreflight"]);
		let targetPlan = null;
		if (planArg !== undefined && planArg !== null && planArg !== "") {
			targetPlan = validatePlanId(planArg);
			if (!targetPlan) {
				throw new WorkflowGatewayError("INVALID_PARAMS", "plan must be a canonical plan id like 04-01");
			}
		}
		const phasePayload = await gateway.readPhase(cwd, phaseArg);
		if (phasePayload.phase_found === false || !phasePayload.phase_dir) {
			throw new WorkflowGatewayError("PHASE_INVALID", `phase not found: ${phaseArg}`);
		}
		const bridge = await gateway.readReviewPreflight(cwd, phaseArg);
		return buildReviewPreflight({
			phase: phaseArg,
			phasePayload,
			bridge,
			targetPlan,
		});
	}

	async function phaseAdd(cwd: any, input: any) {
		requireGatewayMethods(["phaseAdd"]);
		return gateway.phaseAdd(cwd, input);
	}

	async function phaseInsert(cwd: any, after: any, input: any) {
		requireGatewayMethods(["phaseInsert"]);
		return gateway.phaseInsert(cwd, after, input);
	}

	async function phaseSetType(cwd: any, phaseArg: any, input: any) {
		requireGatewayMethods(["phaseSetType"]);
		return gateway.phaseSetType(cwd, phaseArg, input);
	}

	async function phaseRemove(cwd: any, phaseArg: any) {
		requireGatewayMethods(["phaseRemove"]);
		return gateway.phaseRemove(cwd, phaseArg);
	}

	async function phaseSyncPlan(cwd: any, phaseArg: any) {
		requireGatewayMethods(["phaseSyncPlan"]);
		return gateway.phaseSyncPlan(cwd, phaseArg);
	}

	async function appendDiscussion(cwd: any, phaseArg: any, entry: any) {
		requireGatewayMethods(["appendDiscussion"]);
		return gateway.appendDiscussion(cwd, phaseArg, entry);
	}

	async function supersedeDiscussion(cwd: any, phaseArg: any, discussionId: any, reason = "") {
		requireGatewayMethods(["supersedeDiscussion"]);
		return gateway.supersedeDiscussion(cwd, phaseArg, discussionId, reason);
	}

	async function addDiscussionPointer(cwd: any, phaseArg: any, discussionId: any, summary = "") {
		requireGatewayMethods(["addDiscussionPointer"]);
		return gateway.addDiscussionPointer(cwd, phaseArg, discussionId, summary);
	}

	async function appendDiscussionRaw(cwd: any, phaseArg: any, date: any, relPath: any) {
		requireGatewayMethods(["appendDiscussionRaw"]);
		return gateway.appendDiscussionRaw(cwd, phaseArg, date, relPath);
	}

	async function writeAssessment(cwd: any, phaseArg: any, planArg: any, relPath: any) {
		requireGatewayMethods(["writeAssessment"]);
		return gateway.writeAssessment(cwd, phaseArg, planArg, relPath);
	}

	async function appendContextEntry(cwd: any, phaseArg: any, planArg: any, entry: any) {
		requireGatewayMethods(["appendContextEntry"]);
		return gateway.appendContextEntry(cwd, phaseArg, planArg, entry);
	}

	async function updateContextOverview(cwd: any, text: any) {
		requireGatewayMethods(["updateContextOverview"]);
		return gateway.updateContextOverview(cwd, text);
	}

	async function statePatch(cwd: any, pairs: any) {
		requireGatewayMethods(["statePatch"]);
		return gateway.statePatch(cwd, pairs);
	}

	async function stateAddDecision(cwd: any, input: any) {
		requireGatewayMethods(["stateAddDecision"]);
		return gateway.stateAddDecision(cwd, input);
	}

	async function stateSetOpenQuestions(cwd: any, items: any) {
		requireGatewayMethods(["stateSetOpenQuestions"]);
		return gateway.stateSetOpenQuestions(cwd, items);
	}

	async function stateSetPendingTodos(cwd: any, items: any) {
		requireGatewayMethods(["stateSetPendingTodos"]);
		return gateway.stateSetPendingTodos(cwd, items);
	}

	async function stateRecordSession(cwd: any, input: any) {
		requireGatewayMethods(["stateRecordSession"]);
		return gateway.stateRecordSession(cwd, input);
	}

	async function addResult(cwd: any, input: any) {
		requireGatewayMethods(["addResult"]);
		return gateway.addResult(cwd, input);
	}

	async function addDeficiency(cwd: any, input: any) {
		requireGatewayMethods(["addDeficiency"]);
		return gateway.addDeficiency(cwd, input);
	}

	async function writeAssessmentPayload(cwd: any, phaseArg: any, planArg: any, input: any) {
		requireGatewayMethods(["writeAssessmentPayload"]);
		return gateway.writeAssessmentPayload(cwd, phaseArg, planArg, input);
	}

	async function recordContentReview(cwd: any, phaseArg: any, planArg: any, input: any) {
		requireGatewayMethods(["recordContentReview"]);
		return gateway.recordContentReview(cwd, phaseArg, planArg, input);
	}

	async function reviewSnapshot(cwd: any, snapshotId: any) {
		requireGatewayMethods(["reviewSnapshot"]);
		return gateway.reviewSnapshot(cwd, snapshotId);
	}

	async function contentReviewSnapshot(cwd: any, phaseArg: any, planArg: any, input: any = {}) {
		requireGatewayMethods(["contentReviewSnapshot"]);
		try {
			return await gateway.contentReviewSnapshot(cwd, phaseArg, planArg, input);
		} catch (error: any) {
			return failureResult(error.code ?? "REVIEW_SNAPSHOT_FAILED", error.message ?? String(error));
		}
	}

	async function closePlan(cwd: any, phaseArg: any, planArg: any, input: any) {
		requireGatewayMethods(["closePlan"]);
		return gateway.closePlan(cwd, phaseArg, planArg, input);
	}

	async function applyPhaseAcceptance(cwd: any, phaseArg: any, accepted: any) {
		requireGatewayMethods(["applyPhaseAcceptance"]);
		return gateway.applyPhaseAcceptance(cwd, phaseArg, accepted);
	}

	async function deficiencyReport(cwd: any, since: any) {
		requireGatewayMethods(["deficiencyReport"]);
		return gateway.deficiencyReport(cwd, since);
	}

	function sanitizeAbsolutePaths(value: any, rootPath: any, depth: number = 0): any {
		if (depth > 6) return null;
		if (typeof value === "string") {
			if (value.startsWith(`${rootPath}/`)) return value.slice(rootPath.length + 1);
			if (value === rootPath) return ".";
			return value.slice(0, 600);
		}
		if (Array.isArray(value))
			return value.slice(0, 50).map((item: any) => sanitizeAbsolutePaths(item, rootPath, depth + 1));
		if (isRecord(value)) {
			const out: any = {};
			for (const [key, item] of Object.entries(value).slice(0, 60)) {
				out[key] = sanitizeAbsolutePaths(item, rootPath, depth + 1);
			}
			return out;
		}
		return value;
	}

	function normalizeFixPlan(raw: any) {
		if (!Array.isArray(raw)) return [];
		return raw.slice(0, 10).map((item) => {
			const p = isRecord(item) ? item : {};
			return {
				...(typeof p.target === "string" ? { target: p.target.slice(0, 200) } : {}),
				...(typeof p.relpath === "string" ? { relpath: p.relpath.slice(0, 200) } : {}),
				...(typeof p.kind === "string" ? { kind: p.kind.slice(0, 80) } : {}),
				...(typeof p.owner === "string" ? { owner: p.owner.slice(0, 80) } : {}),
				...(typeof p.before_sha256 === "string" ? { beforeSha256: p.before_sha256.slice(0, 128) } : {}),
				...(typeof p.proposed_after_sha256 === "string"
					? { proposedAfterSha256: p.proposed_after_sha256.slice(0, 128) }
					: {}),
				...(typeof p.state_sha256 === "string" ? { stateSha256: p.state_sha256.slice(0, 128) } : {}),
				...(typeof p.expires_at === "string" ? { expiresAt: p.expires_at.slice(0, 80) } : {}),
			};
		});
	}

	async function healthFixPreview(cwd: any) {
		requireGatewayMethods(["healthFixPreview"]);
		const raw = await gateway.healthFixPreview(cwd);
		const rootPath = cwd && typeof cwd === "string" ? cwd.replace(/\/+$/, "") : "";
		const view = sanitizeAbsolutePaths(buildHealthView(raw), rootPath);
		const token = isRecord(raw) && typeof raw.confirmation_token === "string" ? raw.confirmation_token : null;
		return {
			...view,
			kind: "health_fix_preview",
			ok: true,
			fixPlan: normalizeFixPlan(isRecord(raw) ? raw.fix_plan : []),
			confirmationToken: token,
			...(isRecord(raw) && typeof raw.error_code === "string" ? { errorCode: raw.error_code } : {}),
			...(isRecord(raw) && typeof raw.error === "string" ? { error: raw.error.slice(0, 500) } : {}),
		};
	}

	async function healthFixApply(cwd: any, confirmationToken: any) {
		requireGatewayMethods(["healthFixApply"]);
		const raw = await gateway.healthFixApply(cwd, confirmationToken);
		const view = buildHealthView(raw);
		const rootPath = cwd && typeof cwd === "string" ? cwd.replace(/\/+$/, "") : "";
		const fixResult =
			isRecord(raw) && isRecord(raw.fix_result) ? sanitizeAbsolutePaths(raw.fix_result, rootPath) : null;
		const fixApplied = isRecord(raw) && raw.fix_applied === true;
		const errorCode = isRecord(raw) && typeof raw.error_code === "string" ? raw.error_code : null;
		const errorMessage = isRecord(raw) && typeof raw.error === "string" ? raw.error.slice(0, 500) : null;
		return {
			...view,
			kind: "health_fix_result",
			ok: fixApplied && errorCode === null,
			fixApplied,
			fixResult,
			...(errorCode ? { error: { code: errorCode, message: errorMessage ?? "health fix rejected" } } : {}),
		};
	}

	async function contractValidate(cwd: any, relPath: any, mode: any) {
		requireGatewayMethods(["contractValidate"]);
		return gateway.contractValidate(cwd, relPath, mode);
	}

	async function contractSet(cwd: any, relPath: any, mode: any) {
		requireGatewayMethods(["contractSet"]);
		return gateway.contractSet(cwd, relPath, mode);
	}

	async function contractSummary(cwd: any) {
		requireGatewayMethods(["contractSummary"]);
		return gateway.contractSummary(cwd);
	}

	async function conventionList(cwd: any) {
		requireGatewayMethods(["conventionList"]);
		return gateway.conventionList(cwd);
	}

	async function conventionSet(cwd: any, key: any, value: any) {
		requireGatewayMethods(["conventionSet"]);
		return gateway.conventionSet(cwd, key, value);
	}

	async function docsStatus(cwd: any) {
		requireGatewayMethods(["docsStatus"]);
		return gateway.docsStatus(cwd);
	}

	async function proofValidate(cwd: any, relPath: any) {
		requireGatewayMethods(["proofValidate"]);
		return gateway.proofValidate(cwd, relPath);
	}

	async function proofSkeleton(cwd: any, input: any = {}) {
		requireGatewayMethods(["proofSkeleton"]);
		try {
			return await gateway.proofSkeleton(cwd, input);
		} catch (error: any) {
			return failureResult(error.code ?? "PROOF_SKELETON_FAILED", error.message ?? String(error));
		}
	}

	async function proofFinalize(cwd: any, input: any = {}) {
		requireGatewayMethods(["proofFinalize"]);
		try {
			return await gateway.proofFinalize(cwd, input);
		} catch (error: any) {
			return failureResult(error.code ?? "PROOF_FINALIZE_FAILED", error.message ?? String(error));
		}
	}

	async function stateValidate(cwd: any) {
		requireGatewayMethods(["readStateValidate"]);
		return gateway.readStateValidate(cwd);
	}

	async function phaseResolve(cwd: any, query: any) {
		requireGatewayMethods(["phaseResolve"]);
		return gateway.phaseResolve(cwd, query);
	}

	async function briefStatus(cwd: any, briefId: any) {
		requireGatewayMethods(["briefStatus"]);
		return gateway.briefStatus(cwd, briefId);
	}

	async function briefList(cwd: any, includeExpired = false) {
		requireGatewayMethods(["briefList"]);
		return gateway.briefList(cwd, includeExpired);
	}

	async function phaseRefs(cwd: any, phaseArg: any) {
		requireGatewayMethods(["phaseRefs"]);
		return gateway.phaseRefs(cwd, phaseArg);
	}

	async function phaseNextDecimal(cwd: any, after: any) {
		requireGatewayMethods(["phaseNextDecimal"]);
		return gateway.phaseNextDecimal(cwd, after);
	}

	async function projectInit(cwd: any, input: any = {}) {
		requireGatewayMethods(["projectInit"]);
		try {
			return await gateway.projectInit(cwd, input);
		} catch (error: any) {
			return failureResult(error.code ?? "PROJECT_INIT_FAILED", error.message ?? String(error));
		}
	}

	async function phaseRecoverPreview(cwd: any) {
		requireGatewayMethods(["phaseRecoverPreview"]);
		return gateway.phaseRecoverPreview(cwd);
	}

	async function phaseAssignIdPreview(cwd: any, phase?: any) {
		requireGatewayMethods(["phaseAssignIdPreview"]);
		return gateway.phaseAssignIdPreview(cwd, phase);
	}

	async function phaseMigrateGhostsPreview(cwd: any, phase: any) {
		requireGatewayMethods(["phaseMigrateGhostsPreview"]);
		return gateway.phaseMigrateGhostsPreview(cwd, phase);
	}

	async function phaseRecoverApply(cwd: any, input: any = {}) {
		requireGatewayMethods(["phaseRecoverApply"]);
		return gateway.phaseRecoverApply(cwd, input);
	}

	async function phaseAssignIdApply(cwd: any, input: any = {}) {
		requireGatewayMethods(["phaseAssignIdApply"]);
		return gateway.phaseAssignIdApply(cwd, input);
	}

	async function phaseMigrateGhostsApply(cwd: any, input: any = {}) {
		requireGatewayMethods(["phaseMigrateGhostsApply"]);
		return gateway.phaseMigrateGhostsApply(cwd, input);
	}

	async function projectIgnorePreview(cwd: any) {
		requireGatewayMethods(["projectIgnorePreview"]);
		return gateway.projectIgnorePreview(cwd);
	}

	async function projectEnsureIgnore(cwd: any, input: any = {}) {
		requireGatewayMethods(["projectEnsureIgnore"]);
		try {
			return await gateway.projectEnsureIgnore(cwd, input);
		} catch (error: any) {
			return failureResult(error.code ?? "PROJECT_IGNORE_FAILED", error.message ?? String(error));
		}
	}

	async function resultShow(cwd: any, resultId: any) {
		requireGatewayMethods(["resultShow"]);
		return gateway.resultShow(cwd, resultId);
	}

	async function resultSearch(cwd: any, term: any) {
		requireGatewayMethods(["resultSearch"]);
		return gateway.resultSearch(cwd, term);
	}

	async function roadmapAnalyze(cwd: any) {
		requireGatewayMethods(["roadmapAnalyze"]);
		return gateway.roadmapAnalyze(cwd);
	}

	async function resultPersist(cwd: any, resultId: any) {
		requireGatewayMethods(["resultPersist"]);
		return gateway.resultPersist(cwd, resultId);
	}

	async function docsAudit(cwd: any, full = false) {
		requireGatewayMethods(["docsAudit"]);
		return gateway.docsAudit(cwd, full);
	}

	async function reviewStatus(cwd: any, relPath: any) {
		requireGatewayMethods(["reviewStatus"]);
		return gateway.reviewStatus(cwd, relPath);
	}

	async function reviewValidate(cwd: any, relPath: any, response = false) {
		requireGatewayMethods(["reviewValidate"]);
		return gateway.reviewValidate(cwd, relPath, response);
	}

	async function docsPreview(cwd: any, fileRel: any, operationRel: any) {
		requireGatewayMethods(["docsPreview"]);
		return gateway.docsPreview(cwd, fileRel, operationRel);
	}

	async function docsApply(cwd: any, input: any = {}) {
		requireGatewayMethods(["docsApply"]);
		if (!isRecord(input)) return failureResult("INVALID_PARAMS", "docs apply input must be an object");
		try {
			return await gateway.docsApply(cwd, input);
		} catch (error: any) {
			return failureResult(error.code ?? "DOCS_APPLY_FAILED", error.message ?? String(error));
		}
	}

	async function gitPreCheck(cwd: any, files: any) {
		requireGatewayMethods(["gitPreCheck"]);
		try {
			return await gateway.gitPreCheck(cwd, files);
		} catch (error: any) {
			return failureResult(error.code ?? "GIT_PRE_CHECK_FAILED", error.message ?? String(error));
		}
	}

	async function gitCommit(cwd: any, input: any = {}) {
		requireGatewayMethods(["gitCommit"]);
		if (!isRecord(input)) return failureResult("INVALID_PARAMS", "git commit input must be an object");
		try {
			return await gateway.gitCommit(cwd, input);
		} catch (error: any) {
			return failureResult(error.code ?? "GIT_COMMIT_FAILED", error.message ?? String(error));
		}
	}

	async function serverPlan(cwd: any, input: any = {}) {
		requireGatewayMethods(["serverPlan"]);
		return gateway.serverPlan(cwd, input);
	}

	async function serverApprove(cwd: any, input: any = {}) {
		requireGatewayMethods(["serverApprove"]);
		if (!isRecord(input)) return failureResult("INVALID_PARAMS", "server approve input must be an object");
		try {
			return await gateway.serverApprove(
				cwd,
				input.planJson,
				input.expectedPlanSha256,
				input.approvalQuote,
				input.approvedAt,
			);
		} catch (error: any) {
			return failureResult(error.code ?? "SERVER_APPROVE_FAILED", error.message ?? String(error));
		}
	}

	async function serverStatus(cwd: any, bundleId: any) {
		requireGatewayMethods(["serverStatus"]);
		return gateway.serverStatus(cwd, bundleId);
	}

	async function serverCheck(cwd: any, bundleId: any) {
		requireGatewayMethods(["serverCheck"]);
		return gateway.serverCheck(cwd, bundleId);
	}

	async function runPlanUpdate(cwd: any, planArg: any, patch: any = {}) {
		requireGatewayMethods(["runPlanUpdate"]);
		const planKey = validatePlanId(planArg);
		if (!planKey) throw new WorkflowGatewayError("INVALID_PARAMS", "plan must be a canonical plan id like 03-02");
		return gateway.runPlanUpdate(cwd, planKey, patch);
	}

	async function runPlanBrief(cwd: any, input: any = {}) {
		requireGatewayMethods(["runPlanBrief"]);
		return gateway.runPlanBrief(cwd, input);
	}

	async function runPlanVerifyBrief(cwd: any, input: any = {}) {
		requireGatewayMethods(["runPlanVerifyBrief"]);
		return gateway.runPlanVerifyBrief(cwd, input);
	}

	async function archiveList(cwd: any, packageType: any) {
		requireGatewayMethods(["archiveList"]);
		return gateway.archiveList(cwd, packageType);
	}

	async function archiveShow(cwd: any, packageId: any) {
		requireGatewayMethods(["archiveShow"]);
		return gateway.archiveShow(cwd, packageId);
	}

	async function archiveVerify(cwd: any, packageId: any, deep = false) {
		requireGatewayMethods(["archiveVerify"]);
		return gateway.archiveVerify(cwd, packageId, deep);
	}

	async function archivePhasePlan(cwd: any, input: any = {}) {
		requireGatewayMethods(["archivePhasePlan"]);
		return gateway.archivePhasePlan(cwd, input);
	}

	async function archivePhasePlanJson(cwd: any, input: any = {}) {
		requireGatewayMethods(["archivePhasePlanJson"]);
		return gateway.archivePhasePlanJson(cwd, input);
	}

	async function archivePhaseApplyJson(cwd: any, input: any = {}) {
		requireGatewayMethods(["archiveApplyPlanJson"]);
		if (!isRecord(input)) return failureResult("INVALID_PARAMS", "archive apply input must be an object");
		try {
			return await gateway.archiveApplyPlanJson(
				cwd,
				input.planJson,
				input.expectedPlanSha256,
				input.approvalQuote,
				input.approvedAt ?? new Date().toISOString(),
			);
		} catch (error: any) {
			return failureResult(error.code ?? "ARCHIVE_APPLY_FAILED", error.message ?? String(error));
		}
	}

	async function runPlanGate(cwd: any, planArg: any) {
		requireGatewayMethods(["runPlanResolve"]);
		const planKey = validatePlanId(planArg);
		if (!planKey) {
			throw new WorkflowGatewayError("INVALID_PARAMS", "plan must be a canonical plan id like 03-02");
		}
		const resolvePayload = await gateway.runPlanResolve(cwd, planKey);
		let statusPayload = null;
		const runState = isRecord(resolvePayload?.run_state) ? resolvePayload.run_state : null;
		if (resolvePayload?.ok === true && runState && typeof gateway.runPlanStatus === "function") {
			try {
				statusPayload = await gateway.runPlanStatus(cwd, planKey);
			} catch {
				statusPayload = null;
			}
		}
		return buildRunPlanGateView({ plan: planKey, resolvePayload, statusPayload });
	}

	async function runPlanInit(cwd: any, planArg: any) {
		requireGatewayMethods(["runPlanInit"]);
		const planKey = validatePlanId(planArg);
		if (!planKey) {
			throw new WorkflowGatewayError("INVALID_PARAMS", "plan must be a canonical plan id like 03-02");
		}
		return gateway.runPlanInit(cwd, planKey);
	}

	return {
		snapshot,
		phase,
		state,
		health,
		progress,
		next,
		resume,
		anchor,
		savePlan,
		commitSave,
		reconcileSave,
		commitSaveContent,
		getSaveReceipt,
		listSaveReceipts,
		discussion,
		reviewPreflight,
		phaseAdd,
		phaseInsert,
		phaseSetType,
		phaseRemove,
		phaseSyncPlan,
		appendDiscussion,
		supersedeDiscussion,
		addDiscussionPointer,
		appendDiscussionRaw,
		writeAssessment,
		runPlanGate,
		runPlanInit,
		appendContextEntry,
		updateContextOverview,
		statePatch,
		stateAddDecision,
		stateSetOpenQuestions,
		stateSetPendingTodos,
		stateRecordSession,
		addResult,
		addDeficiency,
		writeAssessmentPayload,
		recordContentReview,
		contentReviewSnapshot,
		reviewSnapshot,
		closePlan,
		applyPhaseAcceptance,
		deficiencyReport,
		docsStatus,
		proofValidate,
		proofSkeleton,
		proofFinalize,
		reviewStatus,
		reviewValidate,
		stateValidate,
		phaseResolve,
		briefStatus,
		briefList,
		phaseRefs,
		phaseNextDecimal,
		projectInit,
		projectIgnorePreview,
		projectEnsureIgnore,
		phaseRecoverPreview,
		phaseAssignIdPreview,
		phaseMigrateGhostsPreview,
		phaseRecoverApply,
		phaseAssignIdApply,
		phaseMigrateGhostsApply,
		resultShow,
		resultSearch,
		roadmapAnalyze,
		resultPersist,
		docsAudit,
		contractValidate,
		contractSet,
		contractSummary,
		conventionList,
		conventionSet,
		healthFixPreview,
		healthFixApply,
		docsPreview,
		docsApply,
		gitPreCheck,
		gitCommit,
		serverPlan,
		serverApprove,
		serverStatus,
		serverCheck,
		runPlanUpdate,
		runPlanBrief,
		runPlanVerifyBrief,
		archivePhasePlan,
		archivePhasePlanJson,
		archivePhaseApplyJson,
		archiveList,
		archiveShow,
		archiveVerify,
	};
}
