/**
 * Pure Dialog safety contract (H-01, WP0).
 *
 * No Pi, Node, feature or runtime imports: only types, constants and pure
 * helpers shared by the runtime broker, feature adapters and UI renderers.
 * Clock injection is preferred; when omitted, ConfirmKeyGuard explicitly falls
 * back to Date.now() (see ConfirmKeyGuardOptions).
 */

export type DialogKind = "approval" | "question" | "confirm" | "settings" | "picker";

export const DIALOG_KINDS: readonly DialogKind[] = Object.freeze([
	"approval",
	"question",
	"confirm",
	"settings",
	"picker",
] as const);

export type DialogAction = "approve" | "deny" | "choose" | "submit" | "confirm" | "cancel" | "timeout";

export const DIALOG_ACTIONS: readonly DialogAction[] = Object.freeze([
	"approve",
	"deny",
	"choose",
	"submit",
	"confirm",
	"cancel",
	"timeout",
] as const);

/** Contract shape for one decision request. Never mutated by the broker. */
export interface DialogRequest<TPayload = unknown> {
	readonly requestId: string;
	readonly kind: DialogKind;
	readonly sessionId: string;
	readonly turnId?: string;
	readonly createdAt: number;
	readonly expiresAt?: number;
	readonly singleUse: boolean;
	readonly payload: TPayload;
}

/** Contract shape for the single settlement of one request. */
export interface DialogResult {
	readonly requestId: string;
	readonly action: DialogAction;
	readonly optionId?: string;
	readonly text?: string;
	readonly settledAt: number;
}

export function isDialogKind(value: unknown): value is DialogKind {
	return typeof value === "string" && (DIALOG_KINDS as readonly string[]).includes(value);
}

export function isDialogAction(value: unknown): value is DialogAction {
	return typeof value === "string" && (DIALOG_ACTIONS as readonly string[]).includes(value);
}

/** Only safety-relevant kinds must explicitly declare singleUse: true. */
export function requiresSingleUse(kind: DialogKind): boolean {
	return kind === "approval" || kind === "question" || kind === "confirm";
}

/**
 * Priority order: approval > question > confirm > settings > picker.
 * Higher number wins. Unknown kinds return 0 (lowest, fail-closed).
 */
export const DIALOG_PRIORITY: Readonly<Record<DialogKind, number>> = Object.freeze({
	approval: 5,
	question: 4,
	confirm: 3,
	settings: 2,
	picker: 1,
});

export function dialogPriority(kind: DialogKind): number {
	if (!isDialogKind(kind)) return 0;
	return DIALOG_PRIORITY[kind];
}

/** Comparator for Array.prototype.sort: higher priority first. */
export function compareDialogPriority(a: DialogKind, b: DialogKind): number {
	return dialogPriority(b) - dialogPriority(a);
}

/**
 * Pure stable priority sort (same priority keeps input FIFO order).
 * Never mutates the input array.
 */
export function sortRequestsByDialogPriority<T extends { readonly kind: DialogKind }>(requests: readonly T[]): T[] {
	return requests
		.map((request, index) => ({ request, index }))
		.sort((a, b) => {
			const delta = dialogPriority(b.request.kind) - dialogPriority(a.request.kind);
			return delta !== 0 ? delta : a.index - b.index;
		})
		.map((entry) => entry.request);
}

export interface PointerPolicy {
	readonly select: boolean;
	readonly submit: boolean;
}

const INERT_POINTER_POLICY: PointerPolicy = Object.freeze({
	select: false,
	submit: false,
});

const SELECT_ONLY_POINTER_POLICY: PointerPolicy = Object.freeze({
	select: true,
	submit: false,
});

/**
 * Mouse rules per dialog kind.
 * - approval/confirm: completely inert (hover/click cannot select or submit).
 * - question/settings/picker: click may select an option, but never submits.
 * No kind ever permits mouse submission.
 */
const POINTER_POLICIES: Readonly<Record<DialogKind, PointerPolicy>> = Object.freeze({
	approval: INERT_POINTER_POLICY,
	question: SELECT_ONLY_POINTER_POLICY,
	confirm: INERT_POINTER_POLICY,
	settings: SELECT_ONLY_POINTER_POLICY,
	picker: SELECT_ONLY_POINTER_POLICY,
});

export function pointerPolicy(kind: DialogKind): PointerPolicy {
	if (!isDialogKind(kind)) return INERT_POINTER_POLICY;
	return POINTER_POLICIES[kind];
}

export function isPointerInert(kind: DialogKind): boolean {
	const policy = pointerPolicy(kind);
	return policy.select === false && policy.submit === false;
}

export interface ConfirmKeyGuardOptions {
	/** Injectable clock; defaults to () => Date.now() when no explicit time is supplied. */
	readonly now?: () => number;
}

export interface ConfirmKeyGuardEvent {
	readonly keyId: string;
	readonly isRepeat: boolean;
	readonly isRelease: boolean;
	/** Injectable event timestamp (ms). Falls back to the guard clock. */
	readonly now?: number;
}

export interface ConfirmKeyGuard {
	/** Arm a newly opened dialog. Replaces any previously armed request. */
	arm(requestId: string, openedAt?: number): boolean;
	/** True only for a fresh, non-repeat, non-release keydown after open & arm. */
	check(requestId: string, event: ConfirmKeyGuardEvent): boolean;
	/** Drop the armed state (optionally only for a matching requestId). */
	disarm(requestId?: string): boolean;
	isArmed(requestId?: string): boolean;
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function isValidTimestamp(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function readClockSafely(read: () => number): number | null {
	try {
		const value = read();
		return isValidTimestamp(value) ? value : null;
	} catch {
		return null;
	}
}

/**
 * Trigger-key guard for opening a confirmation/approval dialog.
 *
 * The same Enter/Space keydown that opened the dialog, a held key repeat, a
 * key release or a stale keydown timestamped at/before open must never confirm
 * the new dialog. A successful check is single-use: the broker settles the
 * request once and a subsequent guard check fails until a new request is armed.
 */
export function createConfirmKeyGuard(options: ConfirmKeyGuardOptions = {}): ConfirmKeyGuard {
	if (options === null || typeof options !== "object" || Array.isArray(options)) {
		throw new TypeError("createConfirmKeyGuard: options must be an object");
	}
	const injectedNow = options.now;
	if (injectedNow !== undefined && typeof injectedNow !== "function") {
		throw new TypeError("createConfirmKeyGuard: now must be a function");
	}

	interface ArmedState {
		requestId: string;
		openedAt: number;
		armedAt: number;
		consumed: boolean;
	}

	let armed: ArmedState | null = null;

	function arm(requestId: string, openedAt?: number): boolean {
		if (!isNonEmptyString(requestId)) {
			armed = null;
			return false;
		}

		let clockAtArm: number | null = null;
		if (injectedNow !== undefined) {
			clockAtArm = readClockSafely(injectedNow);
			if (clockAtArm === null) {
				armed = null;
				return false;
			}
		}

		let resolvedOpenedAt: number;
		if (openedAt === undefined) {
			if (clockAtArm !== null) {
				resolvedOpenedAt = clockAtArm;
			} else {
				const read = readClockSafely(() => Date.now());
				if (read === null) {
					armed = null;
					return false;
				}
				resolvedOpenedAt = read;
			}
		} else {
			if (!isValidTimestamp(openedAt)) {
				armed = null;
				return false;
			}
			resolvedOpenedAt = openedAt;
		}

		// When a synthetic clock is injected, record the actual arming time so a
		// keydown that happened before arm() (but after openedAt) still fails.
		const armedAt = clockAtArm !== null ? clockAtArm : resolvedOpenedAt;
		armed = {
			requestId,
			openedAt: resolvedOpenedAt,
			armedAt,
			consumed: false,
		};
		return true;
	}

	function check(requestId: string, event: ConfirmKeyGuardEvent): boolean {
		if (armed === null || armed.consumed) return false;
		if (!isNonEmptyString(requestId) || requestId !== armed.requestId) {
			return false;
		}
		if (event === null || typeof event !== "object" || Array.isArray(event)) {
			return false;
		}

		const keyId = (event as { keyId?: unknown }).keyId;
		const isRepeat = (event as { isRepeat?: unknown }).isRepeat;
		const isRelease = (event as { isRelease?: unknown }).isRelease;
		const eventNowInput = (event as { now?: unknown }).now;

		if (!isNonEmptyString(keyId)) return false;
		// Fail-closed: repeat/release flags must be explicitly false.
		if (isRepeat !== false || isRelease !== false) return false;

		let eventNow: number;
		if (eventNowInput === undefined) {
			const read = injectedNow !== undefined ? injectedNow : () => Date.now();
			const resolved = readClockSafely(read);
			if (resolved === null) return false;
			eventNow = resolved;
		} else {
			if (!isValidTimestamp(eventNowInput)) return false;
			eventNow = eventNowInput;
		}

		// Reject old keydown at or before open, and any keydown timestamped before
		// the guard was actually armed.
		if (eventNow <= armed.openedAt) return false;
		if (eventNow < armed.armedAt) return false;

		// Single-use: one explicit fresh keydown, then the broker settles once.
		armed.consumed = true;
		return true;
	}

	function disarm(requestId?: string): boolean {
		if (armed === null) return false;
		if (requestId !== undefined && requestId !== armed.requestId) return false;
		armed = null;
		return true;
	}

	function isArmed(requestId?: string): boolean {
		if (armed === null || armed.consumed) return false;
		if (requestId !== undefined && requestId !== armed.requestId) return false;
		return true;
	}

	return { arm, check, disarm, isArmed };
}
