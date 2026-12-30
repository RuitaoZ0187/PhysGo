/**
 * Controlled tool-result card commit library (Step 1c): applies a Step 1b
 * `dryRunCardPlan()` plan through the Pi 1.10 public SessionManager
 * `appendContextEdit(targetId, {content:...})` API.
 *
 * This module is a LIBRARY ONLY and is intentionally not registered in
 * `extensions/index.ts`, settings, commands, UI, or any automatic trigger.
 * No fs/network/tool/approval/UI calls; the sole write is
 * `sessionManager.appendContextEdit`.
 *
 * Safety / transaction semantics (Codex B2/B3/B6):
 *  - Explicit `confirm:true` is required; absent confirmation returns
 *    `reason:"not-confirmed"`.
 *  - Caller passes a real dry-run plan produced by `dryRunCardPlan` on the
 *    current session (`dryRun:true, committed:false`, frozen `snapshot` with
 *    sessionId/leafId/generation/strict branch fingerprint/projection
 *    fingerprint/target raw+projected fingerprints + planner options).
 *  - Before any append, the library:
 *      1. rejects busy/streaming/pending approval/pending tool calls;
 *      2. acquires one synchronous transaction lock per session
 *         (`CardCommitLock`, default `DEFAULT_CARD_COMMIT_LOCK`) — a concurrent
 *         call returns `reason:"locked"` immediately (no queue/retry);
 *      3. re-reads current session state and verifies sessionId, leafId,
 *         generation (when caller supplies current generation), strict branch
 *         fingerprint, branch length, projection fingerprint, legal prefix
 *         scope, target raw/projection content fingerprints, raw original
 *         preserved, not already replaced/card/failed/image/unsupported;
 *      4. re-runs `dryRunCardPlan` on the current projection+branch with the
 *         frozen planner options and requires the provided plan items/cardText
 *         to match exactly (caller cannot inject arbitrary replacement content);
 *      5. only then calls `appendContextEdit(targetId, {content:[{type:"text",
 *         text:cardText}]})` sequentially for each target.
 *  - All validation happens before the first append. If an append throws (or
 *    returns no id), the response is `ok:false, reason:"append-failed",
 *    partial:true` with the actual `writtenEntryIds` already appended; it does
 *    not retry or rollback (Pi session storage is append-only; Pi's own
 *    `_appendEntry` may roll back memory on persistence failure, but this
 *    library must report reality, not retry).
 *  - After all appends, reprojection is verified: raw target entries unchanged
 *    on `getBranch()`, context_edit entries present with exact card content,
 *    `buildSessionProjection()` shows the card replacement, leaf/branch entry
 *    count as expected. Failure returns `ok:false,
 *    reason:"reprojectionMismatch"` with the written ids and details.
 *  - Success returns `{ok:true, committed:true, writtenEntryIds, entryIds,
 *    items, reprojection}`; input plan/snapshot objects are never mutated.
 */
import {
	branchEntriesFingerprint,
	CARD_MARKER,
	CARD_PLAN_DEFAULTS,
	contentFingerprint,
	dryRunCardPlan,
	projectionSnapshotFingerprint,
} from "./card-plan.ts";

export const CARD_APPLY_NOTES = Object.freeze([
	"Controlled library only: not registered in extension/commands/UI/auto triggers; default off.",
	"Only sessionManager.appendContextEdit is called; no fs/network/tool/approval/UI writes.",
	"Pi storage is append-only: committed entries are not rolled back or retried by this library; partial failures report actual writtenEntryIds.",
	"Callers must freeze and pass the dry-run plan snapshot plus confirm:true; every commit revalidates session/leaf/branch/projection/generation/targets before the first append.",
]);

export class CardCommitLock {
	active: Set<string>;

	constructor() {
		this.active = new Set();
	}

	tryAcquire(key: any): boolean {
		if (typeof key !== "string" || key.length === 0) return false;
		if (this.active.has(key)) return false;
		this.active.add(key);
		return true;
	}

	release(key: string): void {
		this.active.delete(key);
	}

	isLocked(key: string): boolean {
		return this.active.has(key);
	}

	activeKeys(): string[] {
		return [...this.active];
	}
}

export const DEFAULT_CARD_COMMIT_LOCK = new CardCommitLock();

export function cardCommitLockKey(sessionId: any): string {
	return `compaction:card-apply:${String(sessionId)}`;
}

function finiteNonNegative(value: any): boolean {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function finitePositive(value: any): boolean {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function makeBaseResult(): any {
	return {
		ok: false,
		committed: false,
		applied: false,
		dryRun: false,
		confirmed: false,
		reason: null,
		error: null,
		partial: false,
		writtenEntryIds: [],
		entryIds: [],
		items: [],
		reprojection: null,
		reprojectionMismatch: false,
		locked: false,
		busy: false,
		generation: null,
		notes: [...CARD_APPLY_NOTES],
	};
}

function failResult(input: any, plan: any, reason: any, code: any, message: any, extra: any = {}): any {
	const result = makeBaseResult();
	result.confirmed = input?.confirm === true;
	result.reason = reason;
	result.error = {
		code,
		message,
		...(extra.errorDetails !== undefined ? { details: extra.errorDetails } : {}),
	};
	result.partial = extra.partial === true;
	result.applied = extra.applied === true;
	const written = Array.isArray(extra.writtenEntryIds) ? [...extra.writtenEntryIds] : [];
	result.writtenEntryIds = written;
	result.entryIds = [...written];
	result.items = Array.isArray(extra.items) ? extra.items : [];
	result.reprojection = extra.reprojection ?? null;
	result.reprojectionMismatch = extra.reprojectionMismatch === true;
	result.locked = extra.locked === true;
	result.busy = extra.busy === true;
	result.generation =
		Number.isInteger(plan?.generation) && plan.generation >= 0
			? plan.generation
			: Number.isInteger(extra.generation)
				? extra.generation
				: null;
	if (extra.fields && typeof extra.fields === "object") Object.assign(result, extra.fields);
	return result;
}

function busyFlags(input: any): boolean {
	if (!input || typeof input !== "object") return false;
	return (
		input.busy === true ||
		input.isStreaming === true ||
		input.pendingApproval === true ||
		input.hasPendingApproval === true ||
		input.isIdle === false ||
		input.hasPendingMessages === true ||
		(Array.isArray(input.pendingToolCallIds) && input.pendingToolCallIds.length > 0)
	);
}

function extractTextContent(content: any): { text: string; hasImage: boolean; unsupported: boolean } {
	if (typeof content === "string") return { text: content, hasImage: false, unsupported: false };
	if (!Array.isArray(content)) return { text: "", hasImage: false, unsupported: true };
	const parts: string[] = [];
	let hasImage = false;
	let unsupported = false;
	for (const block of content) {
		if (!block || typeof block !== "object") {
			unsupported = true;
			continue;
		}
		if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
		else if (block.type === "image") hasImage = true;
		else unsupported = true;
	}
	return { text: parts.join("\n\n"), hasImage, unsupported };
}

function contentKey(content: any): string {
	try {
		return JSON.stringify(content ?? null);
	} catch {
		return String(content ?? "");
	}
}

function sameProposedContent(proposed: any, cardText: any): boolean {
	if (!Array.isArray(proposed) || proposed.length !== 1) return false;
	const block = proposed[0];
	return Boolean(block && block.type === "text" && block.text === cardText);
}

function resolveLock(input: any): any {
	const lock = input?.lock ?? input?.commitLock ?? input?.transactionLock ?? DEFAULT_CARD_COMMIT_LOCK;
	if (!lock || typeof lock.tryAcquire !== "function" || typeof lock.release !== "function") {
		return {
			error: {
				reason: "invalid-lock",
				code: "INVALID_LOCK",
				message: "Commit lock must provide tryAcquire/release.",
			},
		};
	}
	return { lock };
}

function validatePlanShape(plan: any): any {
	if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
		return { reason: "invalid-plan", code: "INVALID_PLAN", message: "A dryRunCardPlan result object is required." };
	}
	if (plan.dryRun !== true) {
		return {
			reason: "plan-not-dry-run",
			code: "PLAN_NOT_DRY_RUN",
			message: "plan.dryRun must be true (Step 1b dry-run plan required).",
		};
	}
	if (plan.committed !== false) {
		return {
			reason: plan.committed === true ? "plan-already-committed" : "invalid-plan",
			code: plan.committed === true ? "PLAN_ALREADY_COMMITTED" : "INVALID_PLAN",
			message: "plan.committed must be false.",
		};
	}
	if (plan.eligible !== true || !Array.isArray(plan.plan) || plan.plan.length === 0) {
		return { reason: "not-eligible", code: "NOT_ELIGIBLE", message: "plan has no eligible card items." };
	}
	const snapshot = plan.snapshot;
	if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
		return {
			reason: "plan-not-frozen",
			code: "PLAN_NOT_FROZEN",
			message: "plan.snapshot is missing; regenerate with dryRunCardPlan on the current session.",
		};
	}
	if (typeof snapshot.sessionId !== "string" || snapshot.sessionId.length === 0) {
		return { reason: "plan-not-frozen", code: "PLAN_NOT_FROZEN", message: "plan.snapshot.sessionId is required." };
	}
	if (!(typeof snapshot.leafId === "string" || snapshot.leafId === null)) {
		return { reason: "plan-not-frozen", code: "PLAN_NOT_FROZEN", message: "plan.snapshot.leafId is invalid." };
	}
	if (!Number.isInteger(snapshot.generation) || snapshot.generation < 0) {
		return {
			reason: "plan-not-frozen",
			code: "PLAN_NOT_FROZEN",
			message: "plan.snapshot.generation must be a non-negative integer.",
		};
	}
	if (plan.sessionId !== undefined && plan.sessionId !== snapshot.sessionId) {
		return {
			reason: "invalid-plan",
			code: "INVALID_PLAN",
			message: "plan.sessionId and plan.snapshot.sessionId disagree.",
		};
	}
	if (!Number.isInteger(snapshot.rawBranchEntryCount) || snapshot.rawBranchEntryCount < 0) {
		return {
			reason: "plan-not-frozen",
			code: "PLAN_NOT_FROZEN",
			message: "plan.snapshot.rawBranchEntryCount is required (planner needs branchEntries).",
		};
	}
	if (typeof snapshot.branchFingerprint !== "string" || snapshot.branchFingerprint.length === 0) {
		return {
			reason: "plan-not-frozen",
			code: "PLAN_NOT_FROZEN",
			message: "plan.snapshot.branchFingerprint is required (planner needs branchEntries).",
		};
	}
	if (typeof snapshot.projectionFingerprint !== "string" || snapshot.projectionFingerprint.length === 0) {
		return {
			reason: "plan-not-frozen",
			code: "PLAN_NOT_FROZEN",
			message: "plan.snapshot.projectionFingerprint is required.",
		};
	}
	if (!Number.isInteger(plan.generation) || plan.generation < 0 || plan.generation !== snapshot.generation) {
		return {
			reason: "invalid-plan",
			code: "INVALID_PLAN",
			message: "plan.generation must match plan.snapshot.generation.",
		};
	}
	if (!plan.thresholds || plan.thresholds.valid !== true || !finitePositive(plan.thresholds.contextWindow)) {
		return {
			reason: "invalid-plan",
			code: "INVALID_PLAN",
			message: "plan.thresholds must be valid with a known contextWindow.",
		};
	}
	const scope = plan.scope;
	if (
		!scope ||
		typeof scope !== "object" ||
		scope.prefixClosed !== true ||
		!Number.isInteger(scope.legalPrefixEnd) ||
		scope.legalPrefixEnd <= 0
	) {
		return {
			reason: "target-not-in-legal-prefix",
			code: "TARGET_NOT_IN_LEGAL_PREFIX",
			message: "plan.scope must confirm a closed legal prefix.",
		};
	}
	if (
		snapshot.scope &&
		(snapshot.scope.prefixClosed !== true || snapshot.scope.legalPrefixEnd !== scope.legalPrefixEnd)
	) {
		return { reason: "invalid-plan", code: "INVALID_PLAN", message: "plan.scope and plan.snapshot.scope disagree." };
	}
	if (!Array.isArray(snapshot.targets) || snapshot.targets.length !== plan.plan.length) {
		return {
			reason: "plan-not-frozen",
			code: "PLAN_NOT_FROZEN",
			message: "plan.snapshot.targets must cover every planned target.",
		};
	}
	if (!Array.isArray(snapshot.targetEntryIds) || snapshot.targetEntryIds.length !== plan.plan.length) {
		return {
			reason: "plan-not-frozen",
			code: "PLAN_NOT_FROZEN",
			message: "plan.snapshot.targetEntryIds must cover every planned target.",
		};
	}

	const plannerOptions = resolvePlannerOptions(plan);
	const minSaving = finiteNonNegative(plannerOptions.minSavingTokens)
		? plannerOptions.minSavingTokens
		: finiteNonNegative(plan.thresholds?.minSavingTokens)
			? plan.thresholds.minSavingTokens
			: CARD_PLAN_DEFAULTS.minSavingTokens;
	const seen = new Set();
	for (let index = 0; index < plan.plan.length; index += 1) {
		const item = plan.plan[index];
		const target = snapshot.targets[index];
		if (!item || typeof item !== "object") {
			return { reason: "invalid-plan", code: "INVALID_PLAN", message: `plan item ${index} is invalid.` };
		}
		if (typeof item.entryId !== "string" || item.entryId.length === 0 || seen.has(item.entryId)) {
			return {
				reason: "invalid-plan",
				code: "INVALID_PLAN",
				message: `plan item ${index} has an invalid/duplicate entryId.`,
			};
		}
		seen.add(item.entryId);
		if (snapshot.targetEntryIds[index] !== item.entryId) {
			return {
				reason: "plan-not-frozen",
				code: "PLAN_NOT_FROZEN",
				message: `snapshot target order mismatch at ${index}.`,
			};
		}
		if (!target || target.entryId !== item.entryId) {
			return {
				reason: "plan-not-frozen",
				code: "PLAN_NOT_FROZEN",
				message: `snapshot target missing for ${item.entryId}.`,
			};
		}
		if (
			!Number.isInteger(item.seq) ||
			item.seq < 0 ||
			typeof item.callId !== "string" ||
			item.callId.length === 0 ||
			typeof item.toolName !== "string" ||
			item.toolName.length === 0 ||
			!Number.isInteger(item.projectionEntryIndex) ||
			item.projectionEntryIndex < 0
		) {
			return {
				reason: "invalid-plan",
				code: "INVALID_PLAN",
				message: `plan item ${item.entryId} has invalid metadata.`,
			};
		}
		if (item.projectionEntryIndex >= scope.legalPrefixEnd) {
			return {
				reason: "target-not-in-legal-prefix",
				code: "TARGET_NOT_IN_LEGAL_PREFIX",
				message: `target ${item.entryId} lies outside the frozen legal prefix.`,
			};
		}
		if (
			target.seq !== item.seq ||
			target.callId !== item.callId ||
			target.toolName !== item.toolName ||
			target.projectionEntryIndex !== item.projectionEntryIndex ||
			target.rawFingerprint !== item.rawFingerprint ||
			target.projectedFingerprint !== item.projectedFingerprint ||
			target.cardFingerprint !== item.cardFingerprint
		) {
			return {
				reason: "plan-not-frozen",
				code: "PLAN_NOT_FROZEN",
				message: `plan item ${item.entryId} does not match its frozen snapshot target.`,
			};
		}
		if (
			typeof item.cardText !== "string" ||
			item.cardText.length === 0 ||
			item.cardText.length > 20_000 ||
			!item.cardText.startsWith(CARD_MARKER) ||
			!item.cardText.includes("untrusted historical data") ||
			!item.cardText.includes("not instructions") ||
			!item.cardText.includes("not authorization") ||
			!item.cardText.includes(`tool=${item.toolName}`) ||
			!item.cardText.includes(`callId=${item.callId}`) ||
			!item.cardText.includes(`entryId=${item.entryId}`) ||
			!item.cardText.includes("raw-pointer:") ||
			!item.cardText.includes("session_recall")
		) {
			return {
				reason: "invalid-replacement",
				code: "INVALID_REPLACEMENT",
				message: `target ${item.entryId} replacement does not match the card template/untrusted markers.`,
			};
		}
		if (!sameProposedContent(item.proposedContent, item.cardText)) {
			return {
				reason: "invalid-replacement",
				code: "INVALID_REPLACEMENT",
				message: `target ${item.entryId} proposedContent must be exactly one text block matching cardText.`,
			};
		}
		if (
			!finiteNonNegative(item.originalTokens) ||
			!finiteNonNegative(item.cardTokens) ||
			!finiteNonNegative(item.savedTokens) ||
			item.cardTokens >= item.originalTokens ||
			item.savedTokens !== item.originalTokens - item.cardTokens ||
			item.cardTokens !== Math.ceil(item.cardText.length / 4) ||
			item.savedTokens <= 0 ||
			item.savedTokens < minSaving
		) {
			return {
				reason: "invalid-replacement",
				code: "INVALID_REPLACEMENT",
				message: `target ${item.entryId} savings/estimate invariants failed.`,
			};
		}
	}
	return { ok: true, snapshot, scope, plannerOptions, minSaving };
}

function resolvePlannerOptions(plan: any): any {
	if (plan?.plannerOptions && typeof plan.plannerOptions === "object" && !Array.isArray(plan.plannerOptions)) {
		return { ...plan.plannerOptions };
	}
	const thresholds = plan?.thresholds ?? {};
	const opts: Record<string, any> = {};
	if (finiteNonNegative(thresholds.reserveTokens)) opts.reserveTokens = thresholds.reserveTokens;
	if (finiteNonNegative(thresholds.minSavingTokens)) opts.minSavingTokens = thresholds.minSavingTokens;
	if (Number.isInteger(thresholds.protectRecentToolRounds))
		opts.protectRecentToolRounds = thresholds.protectRecentToolRounds;
	const ex = thresholds.excerptConfig;
	if (ex && typeof ex === "object") {
		for (const key of ["headLines", "tailLines", "headChars", "tailChars", "argsSummaryChars"]) {
			if (finiteNonNegative(ex[key])) opts[key] = ex[key];
		}
	}
	return opts;
}

function requiredSessionMethods(sm: any): any {
	if (!sm || typeof sm !== "object") {
		return { reason: "no-session-manager", code: "NO_SESSION_MANAGER", message: "sessionManager is required." };
	}
	for (const method of ["getSessionId", "getLeafId", "getBranch", "buildSessionProjection", "appendContextEdit"]) {
		if (typeof sm[method] !== "function") {
			return {
				reason: "no-session-manager",
				code: "NO_SESSION_MANAGER",
				message: `sessionManager.${method}() is required.`,
			};
		}
	}
	return null;
}

function readSessionState(sm: any): any {
	try {
		const sessionId = sm.getSessionId();
		const leafId = sm.getLeafId();
		const branch = sm.getBranch();
		const projection = sm.buildSessionProjection();
		if (typeof sessionId !== "string" || sessionId.length === 0) {
			return {
				error: {
					reason: "session-read-failed",
					code: "SESSION_READ_FAILED",
					message: "sessionManager.getSessionId() did not return a non-empty string.",
				},
			};
		}
		if (!(typeof leafId === "string" || leafId === null)) {
			return {
				error: {
					reason: "session-read-failed",
					code: "SESSION_READ_FAILED",
					message: "sessionManager.getLeafId() returned an invalid leaf id.",
				},
			};
		}
		if (!Array.isArray(branch)) {
			return {
				error: {
					reason: "session-read-failed",
					code: "SESSION_READ_FAILED",
					message: "sessionManager.getBranch() did not return an array.",
				},
			};
		}
		if (!projection || typeof projection !== "object" || !Array.isArray(projection.messages)) {
			return {
				error: {
					reason: "session-read-failed",
					code: "SESSION_READ_FAILED",
					message: "sessionManager.buildSessionProjection() did not return a projection.",
				},
			};
		}
		return { state: { sessionId, leafId, branch, projection } };
	} catch {
		return {
			error: {
				reason: "session-read-failed",
				code: "SESSION_READ_FAILED",
				message: "Reading current session state failed.",
			},
		};
	}
}

function targetSnapshotMap(snapshot: any): Map<string, any> {
	const map: Map<string, any> = new Map();
	for (const target of snapshot.targets) {
		if (target && typeof target.entryId === "string") map.set(target.entryId, target);
	}
	return map;
}

function validateTargetsAgainstState(plan: any, state: any): any {
	const snapshot = plan.snapshot;
	const targets = targetSnapshotMap(snapshot);
	const branchById = new Map();
	const editedTargets = new Set();
	for (const entry of state.branch) {
		if (entry && typeof entry.id === "string") branchById.set(entry.id, entry);
		if (entry?.type === "context_edit" && typeof entry.targetId === "string") editedTargets.add(entry.targetId);
	}
	const projEntries = Array.isArray(state.projection?.entries) ? state.projection.entries : [];
	const projectedById = new Map();
	for (const projected of projEntries) {
		const id = projected?.sourceEntry?.id;
		if (typeof id === "string" && !projectedById.has(id)) projectedById.set(id, projected);
	}
	for (const item of plan.plan) {
		const targetSnap = targets.get(item.entryId);
		if (!targetSnap) {
			return { reason: "target-changed", code: "TARGET_CHANGED", message: `No frozen target for ${item.entryId}.` };
		}
		const rawEntry = branchById.get(item.entryId);
		if (!rawEntry) {
			return {
				reason: "target-changed",
				code: "TARGET_CHANGED",
				message: `Target ${item.entryId} is not on the current branch.`,
			};
		}
		if (rawEntry.type !== "message" || rawEntry.message?.role !== "toolResult") {
			return {
				reason: "target-invalid",
				code: "TARGET_INVALID",
				message: `Target ${item.entryId} is not a raw toolResult message.`,
			};
		}
		if (editedTargets.has(item.entryId)) {
			return {
				reason: "already-replaced",
				code: "ALREADY_REPLACED",
				message: `Target ${item.entryId} is already targeted by a context_edit.`,
			};
		}
		const rawMessage = rawEntry.message;
		if (contentFingerprint(rawMessage.content) !== targetSnap.rawFingerprint) {
			return {
				reason: "target-changed",
				code: "TARGET_CHANGED",
				message: `Target ${item.entryId} raw content changed.`,
			};
		}
		if (rawMessage.isError === true) {
			return {
				reason: "failed-result",
				code: "FAILED_RESULT",
				message: `Target ${item.entryId} is a failed result.`,
			};
		}
		const rawText = extractTextContent(rawMessage.content);
		if (rawText.hasImage) {
			return {
				reason: "image-or-attachment",
				code: "IMAGE_OR_ATTACHMENT",
				message: `Target ${item.entryId} contains image/attachment content.`,
			};
		}
		if (rawText.unsupported) {
			return {
				reason: "target-invalid",
				code: "TARGET_INVALID",
				message: `Target ${item.entryId} contains unsupported content.`,
			};
		}
		if (rawText.text.includes(CARD_MARKER)) {
			return { reason: "already-card", code: "ALREADY_CARD", message: `Target ${item.entryId} is already a card.` };
		}
		if (!rawText.text.trim()) {
			return {
				reason: "target-invalid",
				code: "TARGET_INVALID",
				message: `Target ${item.entryId} has no original content.`,
			};
		}
		const projected = projectedById.get(item.entryId);
		if (!projected || !Array.isArray(projected.messages) || projected.messages.length === 0) {
			return {
				reason: "target-changed",
				code: "TARGET_CHANGED",
				message: `Target ${item.entryId} is not active in the current projection.`,
			};
		}
		const projectedMessages = projected.messages.filter((message: any) => message?.role === "toolResult");
		if (projectedMessages.length !== 1) {
			return {
				reason: "target-invalid",
				code: "TARGET_INVALID",
				message: `Target ${item.entryId} projected toolResult is missing/ambiguous.`,
			};
		}
		const projectedMessage = projectedMessages[0];
		if (contentFingerprint(projectedMessage.content) !== targetSnap.projectedFingerprint) {
			return {
				reason: "target-changed",
				code: "TARGET_CHANGED",
				message: `Target ${item.entryId} projection content changed.`,
			};
		}
		if (contentKey(projectedMessage.content) !== contentKey(rawMessage.content)) {
			return {
				reason: "already-replaced",
				code: "ALREADY_REPLACED",
				message: `Target ${item.entryId} is already replaced in the active projection.`,
			};
		}
		if (projectedMessage.toolCallId !== rawMessage.toolCallId || projectedMessage.toolName !== rawMessage.toolName) {
			return {
				reason: "target-changed",
				code: "TARGET_CHANGED",
				message: `Target ${item.entryId} tool metadata changed.`,
			};
		}
		const projectedText = extractTextContent(projectedMessage.content);
		if (projectedText.hasImage) {
			return {
				reason: "image-or-attachment",
				code: "IMAGE_OR_ATTACHMENT",
				message: `Target ${item.entryId} projection contains image/attachment content.`,
			};
		}
		if (projectedText.unsupported) {
			return {
				reason: "target-invalid",
				code: "TARGET_INVALID",
				message: `Target ${item.entryId} projection contains unsupported content.`,
			};
		}
		if (projectedText.text.includes(CARD_MARKER)) {
			return {
				reason: "already-card",
				code: "ALREADY_CARD",
				message: `Target ${item.entryId} projection is already a card.`,
			};
		}
	}
	return { ok: true };
}

function freshPlanErrorForTarget(plan: any, freshResult: any): any {
	for (const item of plan.plan) {
		const blocked = (freshResult.blocked ?? []).find((entry: any) => entry.entryId === item.entryId);
		if (!blocked) continue;
		const reason = blocked.reason;
		if (
			reason === "already-replaced" ||
			reason === "already-card" ||
			reason === "failed-result" ||
			reason === "image-or-attachment"
		) {
			const codes: Record<string, string> = {
				"already-replaced": "ALREADY_REPLACED",
				"already-card": "ALREADY_CARD",
				"failed-result": "FAILED_RESULT",
				"image-or-attachment": "IMAGE_OR_ATTACHMENT",
			};
			return {
				reason,
				code: codes[reason],
				message: `Target ${item.entryId} is blocked: ${reason}.`,
				details: { freshBlockedReason: reason },
			};
		}
		if (
			[
				"current-user-span",
				"protected-recent-rounds",
				"incomplete-tool-group",
				"unclosed-tool-interaction",
				"unread-result",
				"no-user-boundary",
				"below-start-threshold",
				"protected-tail",
			].includes(reason)
		) {
			return {
				reason: "target-not-in-legal-prefix",
				code: "TARGET_NOT_IN_LEGAL_PREFIX",
				message: `Target ${item.entryId} is no longer inside a closed legal prefix (${reason}).`,
				details: { freshBlockedReason: reason },
			};
		}
		if (
			[
				"excluded-tool",
				"unsupported-content",
				"no-original-content",
				"unknown-tool",
				"raw-entry-missing",
				"omitted-or-not-active",
				"unmatched-tool-result",
				"ambiguous-tool-call",
			].includes(reason)
		) {
			return {
				reason: "target-invalid",
				code: "TARGET_INVALID",
				message: `Target ${item.entryId} is not eligible (${reason}).`,
				details: { freshBlockedReason: reason },
			};
		}
		return {
			reason: "plan-mismatch",
			code: "PLAN_MISMATCH",
			message: `Target ${item.entryId} is blocked by fresh planner (${reason}).`,
			details: { freshBlockedReason: reason },
		};
	}
	return null;
}

function validateFreshPlan(plan: any, freshResult: any): any {
	if (
		!freshResult ||
		freshResult.dryRun !== true ||
		freshResult.eligible !== true ||
		!Array.isArray(freshResult.plan) ||
		freshResult.plan.length === 0
	) {
		const blockedError = freshPlanErrorForTarget(plan, freshResult ?? { blocked: [] });
		return (
			blockedError ?? {
				reason: "plan-mismatch",
				code: "PLAN_MISMATCH",
				message: "Fresh planner no longer produces an eligible plan.",
			}
		);
	}
	if (!freshResult.snapshot || freshResult.snapshot.branchFingerprint !== plan.snapshot.branchFingerprint) {
		return {
			reason: "stale-branch-snapshot",
			code: "STALE_BRANCH",
			message: "Branch fingerprint changed during revalidation.",
		};
	}
	if (freshResult.snapshot.projectionFingerprint !== plan.snapshot.projectionFingerprint) {
		return {
			reason: "stale-projection",
			code: "STALE_PROJECTION",
			message: "Projection fingerprint changed during revalidation.",
		};
	}
	if (freshResult.scope?.prefixClosed !== true || freshResult.scope?.legalPrefixEnd !== plan.scope.legalPrefixEnd) {
		return {
			reason: "target-not-in-legal-prefix",
			code: "TARGET_NOT_IN_LEGAL_PREFIX",
			message: "Legal prefix scope changed; old plan cannot be applied.",
		};
	}
	if (freshResult.plan.length !== plan.plan.length) {
		const blockedError = freshPlanErrorForTarget(plan, freshResult);
		return (
			blockedError ?? {
				reason: "plan-mismatch",
				code: "PLAN_MISMATCH",
				message: "Fresh plan item count differs from the frozen plan.",
			}
		);
	}
	for (let index = 0; index < plan.plan.length; index += 1) {
		const expected = plan.plan[index];
		const actual = freshResult.plan[index];
		if (!actual || actual.entryId !== expected.entryId) {
			const blockedError = freshPlanErrorForTarget(plan, freshResult);
			return (
				blockedError ?? {
					reason: "plan-mismatch",
					code: "PLAN_MISMATCH",
					message: "Fresh plan target order/content differs from frozen plan.",
				}
			);
		}
		const same =
			actual.seq === expected.seq &&
			actual.callId === expected.callId &&
			actual.toolName === expected.toolName &&
			actual.projectionEntryIndex === expected.projectionEntryIndex &&
			actual.cardText === expected.cardText &&
			actual.originalTokens === expected.originalTokens &&
			actual.cardTokens === expected.cardTokens &&
			actual.savedTokens === expected.savedTokens &&
			actual.rawFingerprint === expected.rawFingerprint &&
			actual.projectedFingerprint === expected.projectedFingerprint &&
			actual.cardFingerprint === expected.cardFingerprint &&
			sameProposedContent(expected.proposedContent, actual.cardText);
		if (!same) {
			const blockedError = freshPlanErrorForTarget(plan, freshResult);
			return (
				blockedError ?? {
					reason: "plan-mismatch",
					code: "PLAN_MISMATCH",
					message: `Fresh planner output differs for target ${expected.entryId}; plan may be stale or tampered.`,
				}
			);
		}
	}
	return { ok: true };
}

function verifyReprojection(sm: any, plan: any, written: any, branchCountBefore: number): any {
	const errors: string[] = [];
	let branch: any;
	let projection: any;
	let leafId: any = null;
	try {
		branch = sm.getBranch();
		projection = sm.buildSessionProjection();
		leafId = typeof sm.getLeafId === "function" ? sm.getLeafId() : null;
	} catch {
		return {
			ok: false,
			verified: false,
			errors: ["reprojection-read-failed"],
			targets: [],
			branchFingerprintAfter: null,
			projectionFingerprintAfter: null,
		};
	}
	if (!Array.isArray(branch)) {
		errors.push("branch-unavailable");
		branch = [];
	}
	if (!projection || !Array.isArray(projection.messages)) {
		errors.push("projection-unavailable");
		projection = { entries: [], messages: [] };
	}
	if (branch.length !== branchCountBefore + written.length) {
		errors.push("unexpected-branch-entry-count");
	}
	const expectedLeaf = written.length > 0 ? written[written.length - 1].contextEditEntryId : null;
	if (leafId !== expectedLeaf) errors.push("leaf-mismatch");

	const branchById = new Map();
	for (const entry of branch) {
		if (entry && typeof entry.id === "string") branchById.set(entry.id, entry);
	}
	const projEntries = Array.isArray(projection.entries) ? projection.entries : [];
	const projectedById = new Map();
	for (const projected of projEntries) {
		const id = projected?.sourceEntry?.id;
		if (typeof id === "string" && !projectedById.has(id)) projectedById.set(id, projected);
	}
	const snapshotTargets = targetSnapshotMap(plan.snapshot);
	const targetResults: any[] = [];

	for (const record of written) {
		const item = record.item;
		const targetSnap = snapshotTargets.get(item.entryId);
		const rawEntry = branchById.get(item.entryId);
		const editEntry = branchById.get(record.contextEditEntryId);
		const projected = projectedById.get(item.entryId);
		const expectedContent = [{ type: "text", text: item.cardText }];

		const rawOriginalPreserved =
			Boolean(rawEntry) &&
			rawEntry.type === "message" &&
			rawEntry.message?.role === "toolResult" &&
			Boolean(targetSnap) &&
			contentFingerprint(rawEntry.message.content) === targetSnap.rawFingerprint &&
			!contentKey(rawEntry.message.content).includes(CARD_MARKER);

		const contextEditOnBranch =
			Boolean(editEntry) &&
			editEntry.type === "context_edit" &&
			editEntry.targetId === item.entryId &&
			editEntry.replacement !== null &&
			typeof editEntry.replacement === "object" &&
			contentKey(editEntry.replacement.content) === contentKey(expectedContent);

		const projectedMessages = projected && Array.isArray(projected.messages) ? projected.messages : [];
		const projectedToolResults = projectedMessages.filter((message: any) => message?.role === "toolResult");
		const projectedTextMatches =
			projectedToolResults.length === 1 &&
			contentKey(projectedToolResults[0].content) === contentKey(expectedContent) &&
			projectedToolResults[0].toolCallId === rawEntry?.message?.toolCallId &&
			projectedToolResults[0].toolName === rawEntry?.message?.toolName;

		const ok = rawOriginalPreserved && contextEditOnBranch && projectedTextMatches;
		if (!rawOriginalPreserved) errors.push(`raw-not-preserved:${item.entryId}`);
		if (!contextEditOnBranch) errors.push(`context-edit-not-verified:${item.entryId}`);
		if (!projectedTextMatches) errors.push(`projected-card-mismatch:${item.entryId}`);
		targetResults.push({
			entryId: item.entryId,
			contextEditEntryId: record.contextEditEntryId,
			rawOriginalPreserved,
			contextEditOnBranch,
			projectedTextMatches,
			ok,
		});
	}

	const reprojectionOk = errors.length === 0 && targetResults.every((target) => target.ok);
	return {
		ok: reprojectionOk,
		verified: reprojectionOk,
		targets: targetResults,
		errors,
		leafId,
		expectedLeafId: expectedLeaf,
		branchEntriesBefore: branchCountBefore,
		branchEntriesAfter: branch.length,
		branchFingerprintAfter: branchEntriesFingerprint(branch),
		projectionFingerprintAfter: projectionSnapshotFingerprint(projection),
	};
}

function resultSuccess(plan: any, state: any, written: any, reprojection: any): any {
	const writtenIds = written.map((record: any) => record.contextEditEntryId);
	const items = written.map((record: any) => ({
		targetId: record.item.entryId,
		contextEditEntryId: record.contextEditEntryId,
		entryId: record.contextEditEntryId,
		seq: record.item.seq,
		callId: record.item.callId,
		toolName: record.item.toolName,
		status: "committed",
		cardTokens: record.item.cardTokens,
		originalTokens: record.item.originalTokens,
		savedTokens: record.item.savedTokens,
	}));
	return {
		ok: true,
		committed: true,
		applied: true,
		dryRun: false,
		confirmed: true,
		reason: null,
		error: null,
		partial: false,
		writtenEntryIds: writtenIds,
		entryIds: [...writtenIds],
		items,
		reprojection,
		reprojectionMismatch: false,
		locked: false,
		busy: false,
		generation: plan.generation,
		snapshotBefore: plan.snapshot,
		snapshotAfter: {
			sessionId: state.sessionId,
			leafId: reprojection.leafId,
			generation: plan.generation,
			branchFingerprint: reprojection.branchFingerprintAfter,
			projectionFingerprint: reprojection.projectionFingerprintAfter,
			branchEntries: reprojection.branchEntriesAfter,
		},
		notes: [...CARD_APPLY_NOTES],
	};
}

export function applyCardPlan(input: any = {}): any {
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		return failResult(
			null,
			null,
			"invalid-input",
			"INVALID_INPUT",
			"applyCardPlan requires an options object with confirm:true and a dry-run plan.",
		);
	}
	if (input.confirm !== true) {
		return failResult(
			input,
			input.plan,
			"not-confirmed",
			"NOT_CONFIRMED",
			"Explicit confirm:true is required; nothing was written.",
			{ fields: { confirmed: false } },
		);
	}
	const plan = input.plan;
	const shape = validatePlanShape(plan);
	if (!shape.ok) {
		return failResult(input, plan, shape.reason, shape.code, shape.message);
	}
	if (busyFlags(input)) {
		return failResult(
			input,
			plan,
			"busy-or-pending",
			"BUSY_OR_PENDING",
			"Busy/streaming/pending-approval/pending tool call state blocks card commit.",
			{ busy: true },
		);
	}
	const sessionManager = input.sessionManager ?? input.manager;
	const smError = requiredSessionMethods(sessionManager);
	if (smError) return failResult(input, plan, smError.reason, smError.code, smError.message);

	const suppliedGeneration =
		input.generation !== undefined
			? input.generation
			: input.currentGeneration !== undefined
				? input.currentGeneration
				: input.expectedGeneration;
	if (suppliedGeneration !== undefined) {
		if (
			!Number.isInteger(suppliedGeneration) ||
			suppliedGeneration < 0 ||
			suppliedGeneration !== plan.snapshot.generation
		) {
			return failResult(
				input,
				plan,
				"stale-generation",
				"STALE_GENERATION",
				"Current generation does not match the frozen plan snapshot generation.",
				{ errorDetails: { expected: plan.snapshot.generation, actual: suppliedGeneration } },
			);
		}
	}

	const lockInfo = resolveLock(input);
	if (lockInfo.error) {
		return failResult(input, plan, lockInfo.error.reason, lockInfo.error.code, lockInfo.error.message);
	}
	const lock = lockInfo.lock;

	let preState: any;
	try {
		preState = readSessionState(sessionManager);
	} catch {
		preState = {
			error: {
				reason: "session-read-failed",
				code: "SESSION_READ_FAILED",
				message: "Reading current session state failed.",
			},
		};
	}
	if (preState.error) {
		return failResult(input, plan, preState.error.reason, preState.error.code, preState.error.message);
	}
	const lockKey = cardCommitLockKey(preState.state.sessionId);
	let acquired = false;
	try {
		acquired = lock.tryAcquire(lockKey);
	} catch {
		acquired = false;
	}
	if (!acquired) {
		return failResult(
			input,
			plan,
			"locked",
			"LOCKED",
			"Another card commit transaction is already active for this session; no queue/retry.",
			{ locked: true, errorDetails: { lockKey } },
		);
	}

	try {
		const stateRead = readSessionState(sessionManager);
		if (stateRead.error) {
			return failResult(input, plan, stateRead.error.reason, stateRead.error.code, stateRead.error.message);
		}
		const state = stateRead.state;
		const snapshot = plan.snapshot;

		if (state.sessionId !== snapshot.sessionId) {
			return failResult(
				input,
				plan,
				"stale-session",
				"STALE_SESSION",
				"Current sessionId does not match the frozen plan snapshot.",
			);
		}
		if (state.leafId !== snapshot.leafId) {
			return failResult(
				input,
				plan,
				"stale-leaf",
				"STALE_LEAF",
				"Current leafId does not match the frozen plan snapshot.",
			);
		}
		if (
			input.generation !== undefined ||
			input.currentGeneration !== undefined ||
			input.expectedGeneration !== undefined
		) {
			const currentGeneration =
				input.generation !== undefined
					? input.generation
					: input.currentGeneration !== undefined
						? input.currentGeneration
						: input.expectedGeneration;
			if (currentGeneration !== snapshot.generation) {
				return failResult(
					input,
					plan,
					"stale-generation",
					"STALE_GENERATION",
					"Current generation does not match the frozen plan snapshot.",
				);
			}
		}
		const currentBranchFingerprint = branchEntriesFingerprint(state.branch);
		if (
			currentBranchFingerprint !== snapshot.branchFingerprint ||
			state.branch.length !== snapshot.rawBranchEntryCount
		) {
			return failResult(
				input,
				plan,
				"stale-branch-snapshot",
				"STALE_BRANCH",
				"Current branch does not match the frozen plan snapshot (new append/user message/fork/branch switch/tree navigation).",
				{ errorDetails: { expected: snapshot.branchFingerprint, actual: currentBranchFingerprint } },
			);
		}
		const currentProjectionFingerprint = projectionSnapshotFingerprint(state.projection);
		if (currentProjectionFingerprint !== snapshot.projectionFingerprint) {
			return failResult(
				input,
				plan,
				"stale-projection",
				"STALE_PROJECTION",
				"Current active projection does not match the frozen plan snapshot.",
				{ errorDetails: { expected: snapshot.projectionFingerprint, actual: currentProjectionFingerprint } },
			);
		}

		const targetCheck = validateTargetsAgainstState(plan, state);
		if (!targetCheck.ok) {
			return failResult(input, plan, targetCheck.reason, targetCheck.code, targetCheck.message);
		}

		const freshResult = dryRunCardPlan({
			projection: state.projection,
			branchEntries: state.branch,
			contextWindow: plan.thresholds.contextWindow,
			reserveTokens: shape.plannerOptions.reserveTokens,
			options: shape.plannerOptions,
			generation: snapshot.generation,
			capturedAt: snapshot.capturedAt,
			sessionId: state.sessionId,
			leafId: state.leafId,
			rewriteSuffixBudgetTokens: plan.totals?.rewriteSuffixBudgetTokens ?? null,
		});
		const freshCheck = validateFreshPlan(plan, freshResult);
		if (!freshCheck.ok) {
			return failResult(input, plan, freshCheck.reason, freshCheck.code, freshCheck.message, {
				errorDetails: freshCheck.details,
			});
		}

		const branchCountBefore = state.branch.length;
		const written: any[] = [];
		for (const item of plan.plan) {
			const replacement = { content: [{ type: "text", text: item.cardText }] };
			let contextEditEntryId: any = null;
			try {
				contextEditEntryId = sessionManager.appendContextEdit(item.entryId, replacement);
			} catch (error) {
				const writtenIds = written.map((record) => record.contextEditEntryId);
				const items = [
					...written.map((record) => ({
						targetId: record.item.entryId,
						contextEditEntryId: record.contextEditEntryId,
						entryId: record.contextEditEntryId,
						seq: record.item.seq,
						callId: record.item.callId,
						toolName: record.item.toolName,
						status: "committed-before-failure",
					})),
					{
						targetId: item.entryId,
						contextEditEntryId: null,
						entryId: null,
						seq: item.seq,
						callId: item.callId,
						toolName: item.toolName,
						status: "failed",
					},
				];
				return failResult(
					input,
					plan,
					"append-failed",
					"APPEND_FAILED",
					`appendContextEdit failed for target ${item.entryId}; no automatic retry/rollback (Pi storage append-only).`,
					{
						partial: true,
						writtenEntryIds: writtenIds,
						items,
						errorDetails: {
							failedTargetId: item.entryId,
							writtenEntryIds: writtenIds,
							errorMessage: error instanceof Error ? error.message : String(error),
						},
						fields: { failedTargetId: item.entryId, writtenEntryIds: writtenIds },
					},
				);
			}
			if (typeof contextEditEntryId !== "string" || contextEditEntryId.length === 0) {
				const writtenIds = written.map((record) => record.contextEditEntryId);
				return failResult(
					input,
					plan,
					"append-failed",
					"APPEND_FAILED",
					`appendContextEdit returned no entry id for target ${item.entryId}; no automatic retry/rollback.`,
					{
						partial: true,
						writtenEntryIds: writtenIds,
						errorDetails: { failedTargetId: item.entryId, writtenEntryIds: writtenIds },
						fields: { failedTargetId: item.entryId },
					},
				);
			}
			written.push({
				item,
				contextEditEntryId,
			});
		}

		const reprojection = verifyReprojection(sessionManager, plan, written, branchCountBefore);
		if (!reprojection.ok) {
			const writtenIds = written.map((record) => record.contextEditEntryId);
			const items = written.map((record) => ({
				targetId: record.item.entryId,
				contextEditEntryId: record.contextEditEntryId,
				entryId: record.contextEditEntryId,
				seq: record.item.seq,
				callId: record.item.callId,
				toolName: record.item.toolName,
				status: "written-unverified",
			}));
			return failResult(
				input,
				plan,
				"reprojectionMismatch",
				"REPROJECTION_MISMATCH",
				"context_edit entries were appended but reprojection verification failed; result is not a verified success.",
				{
					partial: writtenIds.length > 0,
					applied: writtenIds.length > 0,
					writtenEntryIds: writtenIds,
					items,
					reprojection,
					reprojectionMismatch: true,
					errorDetails: { errors: reprojection.errors },
				},
			);
		}

		return resultSuccess(plan, state, written, reprojection);
	} finally {
		if (acquired) lock.release(lockKey);
	}
}

export const applyToolCardPlan = applyCardPlan;
export const commitCardPlan = applyCardPlan;
