/**
 * Cross-plugin modal coordinator shared by permission and
 * ask-user.
 *
 * IMPORTANT: all mutable state lives on `globalThis` under a registered
 * Symbol. Pi's jiti loader evaluates shared modules once per extension module
 * graph (`moduleCache: false`), so module-level variables are NOT shared
 * between extensions. Only the Symbol-keyed process-global object is.
 */

export const BROKER_SYMBOL_KEY = "choiceUi.modalBroker.v1";

export interface ModalLease {
	/** Idempotent: releasing an already released lease is a no-op. */
	release(): void;
}

export interface AcquireQuestionOptions {
	signal?: AbortSignal;
	/** 0 or undefined/negative means no timeout. */
	timeoutMs?: number;
}

export interface BrokerSnapshot {
	permissionActive: number;
	questionActive: boolean;
	queuedQuestions: number;
}

interface QuestionWaiter {
	id: number;
	state: BrokerState;
	resolve: (lease: ModalLease | null) => void;
	done: boolean;
	signal?: AbortSignal;
	onAbort?: () => void;
	timer?: ReturnType<typeof setTimeout>;
}

interface BrokerState {
	epoch: number;
	permissionActive: number;
	questionActive: boolean;
	nextId: number;
	queue: QuestionWaiter[];
}

function createState(): BrokerState {
	return {
		epoch: 0,
		permissionActive: 0,
		questionActive: false,
		nextId: 1,
		queue: [],
	};
}

function getState(): BrokerState {
	const key = Symbol.for(BROKER_SYMBOL_KEY);
	const g = globalThis as unknown as Record<symbol, unknown>;
	let state = g[key] as BrokerState | undefined;
	if (!state || typeof state !== "object" || !Array.isArray(state.queue)) {
		state = createState();
		g[key] = state;
	}
	return state;
}

function cleanupWaiter(waiter: QuestionWaiter): void {
	if (waiter.timer !== undefined) {
		clearTimeout(waiter.timer);
		waiter.timer = undefined;
	}
	if (waiter.onAbort && waiter.signal) {
		waiter.signal.removeEventListener("abort", waiter.onAbort);
	}
	waiter.onAbort = undefined;
}

function settleWaiter(waiter: QuestionWaiter, lease: ModalLease | null): void {
	if (waiter.done) return;
	waiter.done = true;
	cleanupWaiter(waiter);
	const q = waiter.state.queue;
	const idx = q.indexOf(waiter);
	if (idx !== -1) q.splice(idx, 1);
	waiter.resolve(lease);
}

function makeLease(state: BrokerState, kind: "permission" | "question"): ModalLease {
	const epoch = state.epoch;
	let released = false;
	return {
		release(): void {
			if (released) return;
			released = true;
			if (state.epoch !== epoch) return; // stale lease after reset
			if (kind === "permission") {
				if (state.permissionActive > 0) state.permissionActive -= 1;
				if (state.permissionActive === 0) pumpQueue(state);
			} else {
				if (state.questionActive) state.questionActive = false;
				pumpQueue(state);
			}
		},
	};
}

function pumpQueue(state: BrokerState): void {
	if (state.questionActive) return;
	if (state.permissionActive > 0) return;
	while (state.queue.length > 0) {
		const head = state.queue[0];
		if (head.done) {
			state.queue.shift();
			continue;
		}
		if (head.state !== state) {
			state.queue.shift();
			continue;
		}
		// Grant synchronously: set questionActive before resolving so a second
		// waiter cannot also be granted in the same turn.
		state.queue.shift();
		head.done = true;
		cleanupWaiter(head);
		state.questionActive = true;
		const lease = makeLease(state, "question");
		head.resolve(lease);
		return;
	}
}

/**
 * Acquire the permission slot synchronously. Always succeeds immediately;
 * permission dialogs have priority and may stack on top of a question.
 */
export function acquirePermission(): ModalLease {
	const state = getState();
	state.permissionActive += 1;
	return makeLease(state, "permission");
}

/**
 * Synchronously acquire exclusive question-modal access when it is free
 * (no permission active, no active question, empty FIFO queue). Returns null
 * otherwise; callers that need to wait should use `acquireQuestion`.
 */
export function tryAcquireQuestion(): ModalLease | null {
	const state = getState();
	if (state.queue.length === 0 && !state.questionActive && state.permissionActive === 0) {
		state.questionActive = true;
		return makeLease(state, "question");
	}
	return null;
}

/**
 * Wait for exclusive question-modal access. Waits while a permission dialog is
 * active or another question is open. Multiple questions are served FIFO.
 * Returns `null` if aborted/timed out while waiting (nothing is acquired).
 */
export function acquireQuestion(opts: AcquireQuestionOptions = {}): Promise<ModalLease | null> {
	const state = getState();
	const signal = opts.signal;
	const timeoutMs = typeof opts.timeoutMs === "number" && opts.timeoutMs > 0 ? opts.timeoutMs : 0;

	if (signal?.aborted) return Promise.resolve(null);

	return new Promise<ModalLease | null>((resolve) => {
		// Fast path: free and nobody queued ahead of us.
		const immediate = tryAcquireQuestion();
		if (immediate) {
			resolve(immediate);
			return;
		}

		const waiter: QuestionWaiter = {
			id: state.nextId++,
			state,
			resolve,
			done: false,
			signal,
		};

		if (signal) {
			waiter.onAbort = () => {
				settleWaiter(waiter, null);
			};
			signal.addEventListener("abort", waiter.onAbort, { once: true });
			// Re-check in case abort fired between the early check and subscribe.
			if (signal.aborted) {
				settleWaiter(waiter, null);
				return;
			}
		}

		if (timeoutMs > 0) {
			waiter.timer = setTimeout(() => {
				settleWaiter(waiter, null);
			}, timeoutMs);
		}

		state.queue.push(waiter);
	});
}

export function getBrokerSnapshot(): BrokerSnapshot {
	const state = getState();
	return {
		permissionActive: state.permissionActive,
		questionActive: state.questionActive,
		queuedQuestions: state.queue.filter((w) => !w.done).length,
	};
}

/**
 * Test-only reset. Cancels all queued questions (resolving them with null),
 * resets counters, and invalidates any leases issued before the reset.
 */
export function resetBrokerForTests(): void {
	const state = getState();
	state.epoch += 1;
	const pending = state.queue.slice();
	state.queue.length = 0;
	state.permissionActive = 0;
	state.questionActive = false;
	for (const waiter of pending) {
		if (!waiter.done) {
			waiter.done = true;
			cleanupWaiter(waiter);
			waiter.resolve(null);
		}
	}
}
