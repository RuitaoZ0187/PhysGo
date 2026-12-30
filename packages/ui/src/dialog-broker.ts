/**
 * Pure Dialog broker state machine (H-01, WP0/WP1).
 *
 * No Pi/Node imports, timers, randomness or ambient globals. The clock is
 * injectable; when omitted the broker explicitly falls back to Date.now()
 * (tests use synthetic clocks except the documented default-clock test).
 * Only one decision surface is active at a time, the rest wait in a priority
 * queue (same priority FIFO). Every request is single-settlement regardless of
 * its `singleUse` flag. The frozen stored request holds caller-owned `payload`
 * as an opaque shared reference (not deep-cloned/frozen); host adapters must
 * treat payload as read-only and must not mutate it through snapshots.
 */

import type { DialogAction, DialogKind, DialogRequest, DialogResult } from "./dialog-contract.ts";
import { dialogPriority, isDialogAction, isDialogKind, requiresSingleUse } from "./dialog-contract.ts";

export const DEFAULT_MAX_QUEUE = 32;

export interface DialogBrokerOptions {
	readonly now?: () => number;
	readonly sessionId?: string;
	readonly epoch?: number;
	/** Maximum queued (waiting) requests; the active request is not counted. */
	readonly maxQueue?: number;
}

export interface DialogBrokerSnapshot {
	readonly active: DialogRequest | null;
	readonly queued: readonly DialogRequest[];
	/** Active + queued pending requests (m in the UI's n/m indicator). */
	readonly totalActive: number;
	/** 1-based position of the active request (n in n/m); 0 when idle. */
	readonly position: number;
	readonly epoch: number;
	readonly sessionId: string | null;
}

export type SubmitRejectionCode =
	| "invalid-request"
	| "invalid-request-id"
	| "invalid-kind"
	| "invalid-session"
	| "invalid-turn-id"
	| "invalid-created-at"
	| "invalid-expires-at"
	| "invalid-single-use"
	| "expired"
	| "duplicate-request"
	| "session-mismatch"
	| "queue-full";

export type SubmitOutcome =
	| {
			readonly ok: true;
			readonly status: "active" | "queued";
			readonly requestId: string;
			/** 1-based overall pending position (active = 1, first queued = 2). */
			readonly position: number;
			readonly totalActive: number;
			readonly queueLength: number;
			readonly snapshot: DialogBrokerSnapshot;
	  }
	| {
			readonly ok: false;
			readonly status: "rejected";
			readonly code: SubmitRejectionCode;
			readonly reason: string;
			readonly snapshot: DialogBrokerSnapshot;
	  };

export interface SettleScope {
	readonly sessionId?: string;
	readonly epoch?: number;
}

export type SettleRejectionCode =
	| "invalid-result"
	| "invalid-action"
	| "invalid-scope"
	| "unknown-request"
	| "stale-queued"
	| "duplicate"
	| "cancelled"
	| "expired"
	| "stale-session"
	| "stale-epoch"
	| "action-not-allowed";

export type SettleOutcome =
	| {
			readonly ok: true;
			readonly status: "settled";
			readonly result: DialogResult;
			readonly nextActive: DialogRequest | null;
			readonly timedOutQueued: readonly DialogResult[];
			readonly snapshot: DialogBrokerSnapshot;
	  }
	| {
			readonly ok: false;
			readonly status: "rejected";
			readonly code: SettleRejectionCode;
			readonly reason: string;
			readonly snapshot: DialogBrokerSnapshot;
	  };

export type CancelRejectionCode =
	| "invalid-request"
	| "no-active"
	| "unknown-request"
	| "already-settled"
	| "already-cancelled"
	| "stale-session"
	| "stale-epoch";

export type CancelOutcome =
	| {
			readonly ok: true;
			readonly status: "cancelled";
			readonly result: DialogResult;
			readonly nextActive: DialogRequest | null;
			readonly timedOutQueued: readonly DialogResult[];
			readonly snapshot: DialogBrokerSnapshot;
	  }
	| {
			readonly ok: false;
			readonly status: "rejected";
			readonly code: CancelRejectionCode;
			readonly reason: string;
			readonly snapshot: DialogBrokerSnapshot;
	  };

export type ExpireActiveOutcome =
	| {
			readonly ok: true;
			readonly status: "expired";
			readonly result: DialogResult;
			readonly nextActive: DialogRequest | null;
			readonly timedOutQueued: readonly DialogResult[];
			readonly snapshot: DialogBrokerSnapshot;
	  }
	| {
			readonly ok: false;
			readonly status: "no-active" | "not-expired";
			readonly snapshot: DialogBrokerSnapshot;
	  };

export interface ExpireOverdueOutcome {
	readonly ok: true;
	readonly status: "expired" | "none";
	readonly results: readonly DialogResult[];
	readonly nextActive: DialogRequest | null;
	readonly snapshot: DialogBrokerSnapshot;
}

export type SwitchSessionOutcome =
	| {
			readonly ok: true;
			readonly status: "switched" | "unchanged";
			readonly previousSessionId: string | null;
			readonly sessionId: string;
			readonly discarded: readonly DialogRequest[];
			readonly snapshot: DialogBrokerSnapshot;
	  }
	| {
			readonly ok: false;
			readonly status: "rejected";
			readonly code: "invalid-session";
			readonly reason: string;
			readonly snapshot: DialogBrokerSnapshot;
	  };

export type InvalidateEpochOutcome = {
	readonly ok: true;
	readonly status: "invalidated";
	readonly previousEpoch: number;
	readonly epoch: number;
	readonly discarded: readonly DialogRequest[];
	readonly snapshot: DialogBrokerSnapshot;
};

export interface DialogBroker {
	submit(request: unknown, currentSessionId?: string): SubmitOutcome;
	getSnapshot(): DialogBrokerSnapshot;
	settle(result: unknown, scope?: SettleScope): SettleOutcome;
	getResult(requestId: unknown): DialogResult | null;
	expireActive(now?: number): ExpireActiveOutcome;
	expireOverdue(now?: number): ExpireOverdueOutcome;
	cancel(requestId: unknown, reason?: string): CancelOutcome;
	dismiss(requestId?: string, reason?: string): CancelOutcome;
	switchSession(newSessionId: unknown): SwitchSessionOutcome;
	invalidateEpoch(): InvalidateEpochOutcome;
	nextRequestId(prefix?: string): string;
}

/** External settle actions permitted per kind (timeout for approval is internal only). */
const SETTLE_ACTIONS: Readonly<Record<DialogKind, readonly DialogAction[]>> = Object.freeze({
	approval: Object.freeze(["approve", "deny"] as const),
	question: Object.freeze(["choose", "submit", "cancel", "timeout"] as const),
	confirm: Object.freeze(["confirm", "cancel", "timeout"] as const),
	settings: Object.freeze(["choose", "submit", "cancel", "timeout"] as const),
	picker: Object.freeze(["choose", "submit", "cancel", "timeout"] as const),
});

export function isActionAllowedForKind(kind: DialogKind, action: DialogAction): boolean {
	if (!isDialogKind(kind) || !isDialogAction(action)) return false;
	return SETTLE_ACTIONS[kind].includes(action);
}

type RecordState = "active" | "queued" | "settled" | "cancelled" | "timeout" | "stale-session" | "stale-epoch";

interface RequestRecord {
	readonly request: DialogRequest;
	readonly sessionId: string;
	readonly epoch: number;
	state: RecordState;
	result?: DialogResult;
	cancelReason?: string;
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function isValidTimestamp(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function copyResult(result: DialogResult): DialogResult {
	return { ...result };
}

function buildResult(
	requestId: string,
	action: DialogAction,
	now: number,
	optionId?: string,
	text?: string,
): DialogResult {
	const base: {
		requestId: string;
		action: DialogAction;
		settledAt: number;
		optionId?: string;
		text?: string;
	} = { requestId, action, settledAt: now };
	if (optionId !== undefined) base.optionId = optionId;
	if (text !== undefined) base.text = text;
	return Object.freeze(base);
}

export function createDialogBroker(options: DialogBrokerOptions = {}): DialogBroker {
	if (options === null || typeof options !== "object" || Array.isArray(options)) {
		throw new TypeError("createDialogBroker: options must be an object");
	}

	const injectedNow = options.now;
	if (injectedNow !== undefined && typeof injectedNow !== "function") {
		throw new TypeError("createDialogBroker: now must be a function");
	}
	const clock: () => number = injectedNow !== undefined ? injectedNow : () => Date.now();

	if (options.sessionId !== undefined && !isNonEmptyString(options.sessionId)) {
		throw new TypeError("createDialogBroker: sessionId must be a non-empty string");
	}
	if (
		options.epoch !== undefined &&
		(typeof options.epoch !== "number" || !Number.isSafeInteger(options.epoch) || options.epoch < 0)
	) {
		throw new RangeError("createDialogBroker: epoch must be a non-negative safe integer");
	}
	if (
		options.maxQueue !== undefined &&
		(typeof options.maxQueue !== "number" || !Number.isSafeInteger(options.maxQueue) || options.maxQueue < 0)
	) {
		throw new RangeError("createDialogBroker: maxQueue must be a non-negative safe integer");
	}

	const maxQueue = options.maxQueue !== undefined ? options.maxQueue : DEFAULT_MAX_QUEUE;

	const state: { sessionId: string | null; epoch: number } = {
		sessionId: options.sessionId !== undefined ? options.sessionId : null,
		epoch: options.epoch !== undefined ? options.epoch : 0,
	};

	/** All requests ever accepted, retained for duplicate/stale detection. */
	const records = new Map<string, RequestRecord>();
	let active: RequestRecord | null = null;
	const queue: RequestRecord[] = [];
	let idCounter = 0;

	function readNow(): number {
		const value = clock();
		if (!isValidTimestamp(value)) {
			throw new RangeError("dialog broker clock returned a non-finite/negative timestamp");
		}
		return value;
	}

	function resolveNow(nowArg?: number): number {
		if (nowArg === undefined) return readNow();
		if (!isValidTimestamp(nowArg)) {
			throw new RangeError("dialog broker explicit time must be a finite non-negative number");
		}
		return nowArg;
	}

	function isExpired(request: DialogRequest, now: number): boolean {
		return request.expiresAt !== undefined && now >= request.expiresAt;
	}

	function getSnapshot(): DialogBrokerSnapshot {
		return Object.freeze({
			active: active !== null ? active.request : null,
			queued: Object.freeze(queue.map((record) => record.request)),
			totalActive: (active !== null ? 1 : 0) + queue.length,
			position: active !== null ? 1 : 0,
			epoch: state.epoch,
			sessionId: state.sessionId,
		});
	}

	function insertQueued(record: RequestRecord): void {
		const priority = dialogPriority(record.request.kind);
		let index = queue.length;
		for (let i = 0; i < queue.length; i += 1) {
			if (dialogPriority(queue[i]!.request.kind) < priority) {
				index = i;
				break;
			}
		}
		queue.splice(index, 0, record);
	}

	function recordTimeout(record: RequestRecord, now: number): DialogResult {
		const result = buildResult(record.request.requestId, "timeout", now);
		record.state = "timeout";
		record.result = result;
		return result;
	}

	function expireQueued(now: number): DialogResult[] {
		if (queue.length === 0) return [];
		const kept: RequestRecord[] = [];
		const timedOut: DialogResult[] = [];
		for (const record of queue) {
			if (isExpired(record.request, now)) {
				timedOut.push(recordTimeout(record, now));
			} else {
				kept.push(record);
			}
		}
		if (timedOut.length > 0) {
			queue.length = 0;
			queue.push(...kept);
		}
		return timedOut;
	}

	function activateNext(): void {
		if (active !== null) return;
		if (queue.length === 0) return;
		const next = queue.shift()!;
		next.state = "active";
		active = next;
	}

	/** Expire overdue queued requests, then promote the next waiting request. */
	function advance(now: number): DialogResult[] {
		const timedOut = expireQueued(now);
		activateNext();
		return timedOut.map(copyResult);
	}

	function submit(request: unknown, currentSessionId?: string): SubmitOutcome {
		const reject = (code: SubmitRejectionCode, reason: string): SubmitOutcome => ({
			ok: false,
			status: "rejected",
			code,
			reason,
			snapshot: getSnapshot(),
		});

		if (request === null || typeof request !== "object" || Array.isArray(request)) {
			return reject("invalid-request", "request must be an object");
		}
		let prototype: object | null;
		let descriptors: PropertyDescriptorMap;
		try {
			prototype = Object.getPrototypeOf(request) as object | null;
			descriptors = Object.getOwnPropertyDescriptors(request as object);
		} catch {
			return reject("invalid-request", "request properties could not be inspected safely");
		}
		if (prototype !== Object.prototype && prototype !== null) {
			return reject("invalid-request", "request must be a plain object with own data properties");
		}
		for (const key of [
			"requestId",
			"kind",
			"sessionId",
			"turnId",
			"createdAt",
			"expiresAt",
			"singleUse",
			"payload",
		]) {
			const descriptor = descriptors[key];
			if (descriptor !== undefined && (!descriptor.enumerable || !("value" in descriptor))) {
				return reject("invalid-request", "request must use own enumerable data properties");
			}
		}
		const requestId = descriptors.requestId?.value;
		const rawKind = descriptors.kind?.value;
		const sessionId = descriptors.sessionId?.value;
		const turnId = descriptors.turnId?.value;
		const rawCreatedAt = descriptors.createdAt?.value;
		const expiresAt = descriptors.expiresAt?.value;
		const singleUse = descriptors.singleUse?.value;
		const hasPayload = descriptors.payload !== undefined;
		const payload = descriptors.payload?.value;

		if (!isNonEmptyString(requestId)) {
			return reject("invalid-request-id", "requestId must be a non-empty string");
		}
		if (!isDialogKind(rawKind)) {
			return reject("invalid-kind", "kind is not a supported DialogKind");
		}
		const kind = rawKind;
		if (!isNonEmptyString(sessionId)) {
			return reject("invalid-session", "sessionId must be a non-empty string");
		}
		if (turnId !== undefined && !isNonEmptyString(turnId)) {
			return reject("invalid-turn-id", "turnId must be a non-empty string when present");
		}
		if (!isValidTimestamp(rawCreatedAt)) {
			return reject("invalid-created-at", "createdAt must be a finite non-negative number");
		}
		const createdAt = rawCreatedAt;
		const now = readNow();
		if (createdAt > now) {
			return reject("invalid-created-at", "createdAt must not be in the future");
		}
		if (expiresAt !== undefined) {
			if (!isValidTimestamp(expiresAt)) {
				return reject("invalid-expires-at", "expiresAt must be a finite non-negative number");
			}
			if (expiresAt <= createdAt) {
				return reject("invalid-expires-at", "expiresAt must be after createdAt");
			}
			if (expiresAt <= now) {
				return reject("expired", "request is already expired at submission");
			}
		}
		if (typeof singleUse !== "boolean") {
			return reject("invalid-single-use", "singleUse must be an explicit boolean");
		}
		if (requiresSingleUse(kind) && singleUse !== true) {
			return reject("invalid-single-use", `${kind} requests must declare singleUse: true`);
		}

		if (currentSessionId !== undefined && !isNonEmptyString(currentSessionId)) {
			return reject("invalid-session", "currentSessionId must be a non-empty string");
		}

		let effectiveSession = state.sessionId;
		if (currentSessionId !== undefined) {
			if (effectiveSession !== null && effectiveSession !== currentSessionId) {
				return reject("session-mismatch", "currentSessionId does not match the broker session");
			}
			if (effectiveSession === null) effectiveSession = currentSessionId;
		}
		if (effectiveSession === null) {
			effectiveSession = sessionId;
		} else if (effectiveSession !== sessionId) {
			return reject("session-mismatch", "request sessionId does not match the broker session");
		}

		if (records.has(requestId)) {
			return reject("duplicate-request", "requestId has already been accepted by this broker");
		}

		if (active !== null && queue.length >= maxQueue) {
			return reject("queue-full", "dialog queue is at capacity");
		}

		const storedFields: Record<string, unknown> = {
			requestId,
			kind,
			sessionId,
			createdAt,
			singleUse,
		};
		if (turnId !== undefined) storedFields.turnId = turnId;
		if (expiresAt !== undefined) storedFields.expiresAt = expiresAt;
		if (hasPayload) storedFields.payload = payload;
		let stored: DialogRequest;
		try {
			stored = Object.freeze(storedFields) as unknown as DialogRequest;
		} catch {
			return reject("invalid-request", "request could not be copied safely");
		}

		const record: RequestRecord = {
			request: stored,
			sessionId,
			epoch: state.epoch,
			state: active === null ? "active" : "queued",
		};
		records.set(stored.requestId, record);
		state.sessionId = effectiveSession;

		let position: number;
		if (active === null) {
			active = record;
			position = 1;
		} else {
			insertQueued(record);
			position = queue.indexOf(record) + 2;
		}

		const snapshot = getSnapshot();
		return {
			ok: true,
			status: record.state === "active" ? "active" : "queued",
			requestId: stored.requestId,
			position,
			totalActive: snapshot.totalActive,
			queueLength: queue.length,
			snapshot,
		};
	}

	function settle(resultInput: unknown, scope?: SettleScope): SettleOutcome {
		const reject = (code: SettleRejectionCode, reason: string): SettleOutcome => ({
			ok: false,
			status: "rejected",
			code,
			reason,
			snapshot: getSnapshot(),
		});

		if (resultInput === null || typeof resultInput !== "object" || Array.isArray(resultInput)) {
			return reject("invalid-result", "result must be an object");
		}
		const raw = resultInput as Record<string, unknown>;
		if (!isNonEmptyString(raw.requestId)) {
			return reject("invalid-result", "requestId must be a non-empty string");
		}
		if (!isDialogAction(raw.action)) {
			return reject("invalid-action", "action is not a valid DialogAction");
		}
		if (raw.optionId !== undefined && !isNonEmptyString(raw.optionId)) {
			return reject("invalid-result", "optionId must be a non-empty string when present");
		}
		if (raw.text !== undefined && typeof raw.text !== "string") {
			return reject("invalid-result", "text must be a string when present");
		}
		if (raw.settledAt !== undefined && !isValidTimestamp(raw.settledAt)) {
			return reject("invalid-result", "settledAt must be a finite non-negative number when present");
		}

		if (scope !== undefined) {
			if (scope === null || typeof scope !== "object" || Array.isArray(scope)) {
				return reject("invalid-scope", "scope must be an object");
			}
			if (scope.sessionId !== undefined && scope.sessionId !== state.sessionId) {
				return reject("stale-session", "settlement scope session does not match the broker session");
			}
			if (scope.epoch !== undefined && scope.epoch !== state.epoch) {
				return reject("stale-epoch", "settlement scope epoch does not match the current epoch");
			}
		}

		const requestId = raw.requestId;
		const record = records.get(requestId);
		if (record === undefined) {
			return reject("unknown-request", "no accepted request with this requestId");
		}

		switch (record.state) {
			case "settled":
				return reject("duplicate", "request has already been settled");
			case "cancelled":
				return reject("cancelled", "request was explicitly cancelled");
			case "timeout":
				return reject("expired", "request has already timed out");
			case "stale-session":
				return reject("stale-session", "request belongs to a previous session");
			case "stale-epoch":
				return reject("stale-epoch", "request belongs to an invalidated epoch");
			case "queued":
				return reject("stale-queued", "request is queued and is not the active dialog");
			case "active":
				break;
		}

		if (active !== record) {
			return reject("stale-queued", "request is not the current active dialog");
		}
		if (record.sessionId !== state.sessionId) {
			return reject("stale-session", "request session is no longer current");
		}
		if (record.epoch !== state.epoch) {
			return reject("stale-epoch", "request epoch is no longer current");
		}

		const action = raw.action;
		if (!isActionAllowedForKind(record.request.kind, action)) {
			return reject("action-not-allowed", `action ${action} is not allowed for kind ${record.request.kind}`);
		}

		const now = readNow();
		if (isExpired(record.request, now)) {
			return reject("expired", "active request expired; use expireActive/expireOverdue or cancel");
		}

		const result = buildResult(
			requestId,
			action,
			now,
			raw.optionId as string | undefined,
			raw.text as string | undefined,
		);
		record.state = "settled";
		record.result = result;
		active = null;
		const timedOutQueued = advance(now);
		const snapshot = getSnapshot();

		return {
			ok: true,
			status: "settled",
			result: copyResult(result),
			nextActive: snapshot.active,
			timedOutQueued: Object.freeze(timedOutQueued),
			snapshot,
		};
	}

	function getResult(requestId: unknown): DialogResult | null {
		if (!isNonEmptyString(requestId)) return null;
		const record = records.get(requestId);
		if (record === undefined || record.result === undefined) return null;
		return copyResult(record.result);
	}

	function expireActive(nowArg?: number): ExpireActiveOutcome {
		const now = resolveNow(nowArg);
		if (active === null) {
			return { ok: false, status: "no-active", snapshot: getSnapshot() };
		}
		if (!isExpired(active.request, now)) {
			return { ok: false, status: "not-expired", snapshot: getSnapshot() };
		}
		const internalResult = recordTimeout(active, now);
		active = null;
		const timedOutQueued = advance(now);
		const snapshot = getSnapshot();
		return {
			ok: true,
			status: "expired",
			result: copyResult(internalResult),
			nextActive: snapshot.active,
			timedOutQueued: Object.freeze(timedOutQueued),
			snapshot,
		};
	}

	function expireOverdue(nowArg?: number): ExpireOverdueOutcome {
		const now = resolveNow(nowArg);
		const results: DialogResult[] = [];

		if (active !== null && isExpired(active.request, now)) {
			results.push(copyResult(recordTimeout(active, now)));
			active = null;
		}
		for (const result of expireQueued(now)) {
			results.push(copyResult(result));
		}
		activateNext();
		const snapshot = getSnapshot();
		return {
			ok: true,
			status: results.length > 0 ? "expired" : "none",
			results: Object.freeze(results),
			nextActive: snapshot.active,
			snapshot,
		};
	}

	function cancel(requestIdInput: unknown, reason?: string): CancelOutcome {
		const reject = (code: CancelRejectionCode, reasonText: string): CancelOutcome => ({
			ok: false,
			status: "rejected",
			code,
			reason: reasonText,
			snapshot: getSnapshot(),
		});

		if (!isNonEmptyString(requestIdInput)) {
			return reject("invalid-request", "requestId must be a non-empty string");
		}
		const requestId = requestIdInput;
		const record = records.get(requestId);
		if (record === undefined) {
			return reject("unknown-request", "no accepted request with this requestId");
		}

		switch (record.state) {
			case "settled":
			case "timeout":
				return reject("already-settled", "request is already terminal");
			case "cancelled":
				return reject("already-cancelled", "request was already cancelled");
			case "stale-session":
				return reject("stale-session", "request belongs to a previous session");
			case "stale-epoch":
				return reject("stale-epoch", "request belongs to an invalidated epoch");
			case "active":
			case "queued":
				break;
		}

		if (record.state === "queued") {
			const index = queue.indexOf(record);
			if (index === -1) {
				return reject("unknown-request", "queued record is missing");
			}
			const now = readNow();
			const result = buildResult(requestId, "cancel", now);
			queue.splice(index, 1);
			record.state = "cancelled";
			record.result = result;
			if (isNonEmptyString(reason)) record.cancelReason = reason;
			const snapshot = getSnapshot();
			return {
				ok: true,
				status: "cancelled",
				result: copyResult(result),
				nextActive: snapshot.active,
				timedOutQueued: Object.freeze([]),
				snapshot,
			};
		}

		if (active !== record) {
			return reject("unknown-request", "request is not the current active dialog");
		}
		const now = readNow();
		const result = buildResult(requestId, "cancel", now);
		record.state = "cancelled";
		record.result = result;
		if (isNonEmptyString(reason)) record.cancelReason = reason;
		active = null;
		const timedOutQueued = advance(now);
		const snapshot = getSnapshot();
		return {
			ok: true,
			status: "cancelled",
			result: copyResult(result),
			nextActive: snapshot.active,
			timedOutQueued: Object.freeze(timedOutQueued),
			snapshot,
		};
	}

	function dismiss(requestId?: string, reason?: string): CancelOutcome {
		let target = requestId;
		if (target === undefined) {
			if (active === null) {
				return {
					ok: false,
					status: "rejected",
					code: "no-active",
					reason: "no active dialog to dismiss",
					snapshot: getSnapshot(),
				};
			}
			target = active.request.requestId;
		}
		return cancel(target, reason);
	}

	function discardPending(nextState: "stale-session" | "stale-epoch"): DialogRequest[] {
		const discarded: DialogRequest[] = [];
		const pending: RequestRecord[] = [];
		if (active !== null) pending.push(active);
		pending.push(...queue);
		for (const record of pending) {
			record.state = nextState;
			discarded.push(record.request);
		}
		active = null;
		queue.length = 0;
		return discarded;
	}

	function switchSession(newSessionId: unknown): SwitchSessionOutcome {
		if (!isNonEmptyString(newSessionId)) {
			return {
				ok: false,
				status: "rejected",
				code: "invalid-session",
				reason: "newSessionId must be a non-empty string",
				snapshot: getSnapshot(),
			};
		}
		const previousSessionId = state.sessionId;
		if (previousSessionId === newSessionId) {
			return {
				ok: true,
				status: "unchanged",
				previousSessionId,
				sessionId: newSessionId,
				discarded: Object.freeze([]),
				snapshot: getSnapshot(),
			};
		}
		const discarded = discardPending("stale-session");
		state.sessionId = newSessionId;
		return {
			ok: true,
			status: "switched",
			previousSessionId,
			sessionId: newSessionId,
			discarded: Object.freeze(discarded),
			snapshot: getSnapshot(),
		};
	}

	function invalidateEpoch(): InvalidateEpochOutcome {
		const previousEpoch = state.epoch;
		const nextEpoch = previousEpoch + 1;
		if (!Number.isSafeInteger(nextEpoch)) {
			throw new RangeError("dialog broker epoch overflow");
		}
		const discarded = discardPending("stale-epoch");
		state.epoch = nextEpoch;
		return {
			ok: true,
			status: "invalidated",
			previousEpoch,
			epoch: nextEpoch,
			discarded: Object.freeze(discarded),
			snapshot: getSnapshot(),
		};
	}

	function nextRequestId(prefix: string = "dialog"): string {
		const base = isNonEmptyString(prefix) ? prefix : "dialog";
		let candidate: string;
		do {
			idCounter += 1;
			candidate = `${base}-${idCounter}`;
		} while (records.has(candidate));
		return candidate;
	}

	return {
		submit,
		getSnapshot,
		settle,
		getResult,
		expireActive,
		expireOverdue,
		cancel,
		dismiss,
		switchSession,
		invalidateEpoch,
		nextRequestId,
	};
}
