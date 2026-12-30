/**
 * Shared inline dialog runtime for PhysGo Pi plugins: brackets terminal input
 * (bracketed paste, key classification), manages `ctx.ui.custom` lifecycle
 * (timeout, AbortSignal, session cancellation, host done/dispose) and caches
 * rendered lines by state identity/width.
 *
 * Pure with respect to Pi runtime: the caller injects `matchesKey` from
 * `@earendil-works/pi-tui`, its own state reducer/outcome mapping and its own
 * broker lease. This module never decides approval or answer semantics.
 */

export type DialogKey =
	| "ctrl+c"
	| "escape"
	| "shift+enter"
	| "enter"
	| "tab"
	| "left"
	| "right"
	| "up"
	| "down"
	| "backspace"
	| "space";

export type DialogInput =
	| { type: "key"; key: DialogKey }
	| { type: "text"; text: string }
	| { type: "paste"; text: string };

export interface InlineDialogComponent {
	render(width: number): string[];
	handleInput(data: string): void;
	invalidate(): void;
	dispose?(): void;
}

export interface InlineDialogHost {
	ui?: {
		custom?: <T>(
			factory: (
				tui: { requestRender?: () => void },
				theme: unknown,
				keybindings: unknown,
				done: (result: T) => void,
			) => InlineDialogComponent | Promise<InlineDialogComponent>,
			options?: {
				blocked?: { kind: string; message: string };
				overlay?: boolean;
			},
		) => Promise<T>;
	};
	signal?: AbortSignal;
}

export interface InlineDialogSpec<TState, TResult> {
	ctx: InlineDialogHost;
	matchesKey: (data: string, key: string) => boolean;
	initialState: TState;
	/** Apply one decoded input event; return a new state when changed. */
	reduceInput: (state: TState, input: DialogInput) => TState;
	/** Return the settled outcome if the state has settled, else undefined. */
	outcomeOf: (state: TState) => TResult | undefined;
	/** Render the current state to terminal lines. */
	render: (state: TState, width: number, theme: unknown) => string[];
	/** Apply timeout lifecycle event to state. */
	onTimeout: (state: TState) => TState;
	/** Apply AbortSignal lifecycle event to state. */
	onAbort: (state: TState) => TState;
	/** Outcome when host disposes the component without calling done(). */
	onDispose: (state: TState) => TResult;
	/** Optional outcome for external session shutdown/cancel (calls host done). */
	onSessionCancel?: (state: TState, reason?: string) => TResult;
	/** Optional outcome normalization before resolving state-derived results. */
	finalizeOutcome?: (outcome: TResult, state: TState) => TResult;
	/** Parse a host custom promise result; return undefined for invalid results. */
	fromHostResult?: (result: unknown) => TResult | undefined;
	/** Fallback outcome for host errors (and invalid results). */
	errorOutcome: () => TResult;
	timeoutMs?: number;
	signal?: AbortSignal;
	blocked: { kind: string; message: string };
	/** Register an external cancel callback; return an unregister function. */
	registerCancel?: (cancel: (reason?: string) => void) => () => void;
}

const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";

/**
 * Run one inline Pi dialog. Resolves exactly once with a plugin-specific
 * outcome; rejects never escape (host errors map through `errorOutcome`).
 */
export function runInlineDialog<TState, TResult>(spec: InlineDialogSpec<TState, TResult>): Promise<TResult> {
	return new Promise<TResult>((resolve) => {
		let state = spec.initialState;
		let settled = false;
		let disposed = false;
		let doneCalled = false;
		let done: ((result: TResult) => void) | undefined;
		let finishPromise: ((value: TResult) => void) | undefined = resolve;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let abortListener: (() => void) | undefined;
		let unregisterCancel: (() => void) | undefined;
		let component: InlineDialogComponent | undefined;
		let requestRenderFn: (() => void) | undefined;
		let cache: { width: number; state: TState; lines: string[] } | undefined;
		let pasteBuffer: string | null = null;
		let pendingPrefix = "";

		const signal = spec.signal ?? spec.ctx.signal;

		const cleanup = () => {
			if (timer !== undefined) {
				clearTimeout(timer);
				timer = undefined;
			}
			if (abortListener && signal) {
				signal.removeEventListener("abort", abortListener);
				abortListener = undefined;
			}
			if (unregisterCancel) {
				try {
					unregisterCancel();
				} catch {
					// ignore
				}
				unregisterCancel = undefined;
			}
		};

		const notifyHostDone = (outcome: TResult) => {
			if (doneCalled || !done) return;
			doneCalled = true;
			try {
				done(outcome);
			} catch {
				// Host done should not throw; ignore duplicate/teardown errors.
			}
		};

		const finish = (outcome: TResult, callHostDone: boolean) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (callHostDone) notifyHostDone(outcome);
			if (finishPromise) {
				const resolveFn = finishPromise;
				finishPromise = undefined;
				resolveFn(outcome);
			}
		};

		const finalize = (outcome: TResult): TResult =>
			spec.finalizeOutcome ? spec.finalizeOutcome(outcome, state) : outcome;

		const requestRender = () => {
			try {
				requestRenderFn?.();
			} catch {
				// ignore host render errors
			}
		};

		const dispatchInput = (input: DialogInput) => {
			if (settled || disposed) return;
			state = spec.reduceInput(state, input);
			const outcome = spec.outcomeOf(state);
			if (outcome !== undefined) {
				finish(finalize(outcome), true);
				return;
			}
			requestRender();
		};

		const insertPaste = (text: string) => {
			dispatchInput({ type: "paste", text });
		};

		const processInputChunk = (data: string): void => {
			if (settled || disposed || data.length === 0) return;
			const matches = spec.matchesKey;
			if (matches(data, "ctrl+c")) {
				dispatchInput({ type: "key", key: "ctrl+c" });
				return;
			}
			if (matches(data, "escape")) {
				dispatchInput({ type: "key", key: "escape" });
				return;
			}
			// Recognizable Shift+Enter is ignored by shared single-line editors;
			// check before generic Enter matching.
			if (matches(data, "shift+enter")) {
				return;
			}
			if (matches(data, "enter")) {
				dispatchInput({ type: "key", key: "enter" });
				return;
			}
			if (matches(data, "tab")) {
				dispatchInput({ type: "key", key: "tab" });
				return;
			}
			if (matches(data, "left")) {
				dispatchInput({ type: "key", key: "left" });
				return;
			}
			if (matches(data, "right")) {
				dispatchInput({ type: "key", key: "right" });
				return;
			}
			if (matches(data, "up")) {
				dispatchInput({ type: "key", key: "up" });
				return;
			}
			if (matches(data, "down")) {
				dispatchInput({ type: "key", key: "down" });
				return;
			}
			if (matches(data, "backspace")) {
				dispatchInput({ type: "key", key: "backspace" });
				return;
			}
			if (matches(data, "space")) {
				dispatchInput({ type: "key", key: "space" });
				return;
			}
			// Unknown escape sequences / control keys are ignored.
			if (data.startsWith("\u001b")) return;
			dispatchInput({ type: "text", text: data });
		};

		const handleInputData = (raw: string): void => {
			if (settled || disposed) return;
			if (pasteBuffer !== null) {
				const combined = pasteBuffer + raw;
				const endIdx = combined.indexOf(PASTE_END);
				if (endIdx === -1) {
					pasteBuffer = combined;
					return;
				}
				pasteBuffer = null;
				insertPaste(combined.slice(0, endIdx));
				handleInputData(combined.slice(endIdx + PASTE_END.length));
				return;
			}
			const data = pendingPrefix + raw;
			pendingPrefix = "";
			const startIdx = data.indexOf(PASTE_START);
			if (startIdx !== -1) {
				if (startIdx > 0) processInputChunk(data.slice(0, startIdx));
				pasteBuffer = "";
				handleInputData(data.slice(startIdx + PASTE_START.length));
				return;
			}
			// Hold back a trailing partial bracketed-paste start marker (even
			// when ordinary text precedes it in the same chunk).
			let hold = 0;
			if (data.length >= 2) {
				for (let k = Math.min(PASTE_START.length - 1, data.length); k >= 2; k--) {
					if (data.endsWith(PASTE_START.slice(0, k))) {
						hold = k;
						break;
					}
				}
			}
			if (hold > 0) {
				if (data.length > hold) processInputChunk(data.slice(0, data.length - hold));
				pendingPrefix = data.slice(data.length - hold);
				return;
			}
			processInputChunk(data);
		};

		const factory = (
			tui: { requestRender?: () => void },
			theme: unknown,
			_keybindings: unknown,
			hostDone: (result: TResult) => void,
		): InlineDialogComponent => {
			done = hostDone;
			requestRenderFn = () => {
				try {
					tui.requestRender?.();
				} catch {
					// ignore
				}
			};

			component = {
				render(width: number): string[] {
					if (cache && cache.width === width && cache.state === state) return cache.lines;
					const lines = spec.render(state, width, theme);
					cache = { width, state, lines };
					return lines;
				},
				handleInput(data: string): void {
					if (settled || disposed) return;
					handleInputData(data);
					requestRender();
				},
				invalidate(): void {
					cache = undefined;
				},
				dispose(): void {
					if (disposed) return;
					disposed = true;
					pasteBuffer = null;
					pendingPrefix = "";
					cache = undefined;
					if (!settled) {
						finish(spec.onDispose(state), false);
					} else {
						cleanup();
					}
				},
			};
			return component;
		};

		const registerLifecycle = (tui?: { requestRender?: () => void }) => {
			requestRenderFn = () => {
				try {
					tui?.requestRender?.();
				} catch {
					// ignore
				}
			};

			if (spec.timeoutMs !== undefined && spec.timeoutMs > 0) {
				timer = setTimeout(() => {
					if (settled || disposed) return;
					state = spec.onTimeout(state);
					const outcome = spec.outcomeOf(state) ?? spec.errorOutcome();
					finish(finalize(outcome), true);
				}, spec.timeoutMs);
			}

			if (signal) {
				abortListener = () => {
					if (settled || disposed) return;
					state = spec.onAbort(state);
					const outcome = spec.outcomeOf(state) ?? spec.errorOutcome();
					finish(finalize(outcome), true);
				};
				if (signal.aborted) {
					queueMicrotask(abortListener);
				} else {
					signal.addEventListener("abort", abortListener, { once: true });
				}
			}

			if (spec.registerCancel) {
				try {
					unregisterCancel = spec.registerCancel((reason?: string) => {
						if (settled || disposed) return;
						const outcome = spec.onSessionCancel ? spec.onSessionCancel(state, reason) : spec.errorOutcome();
						finish(outcome, true);
					});
				} catch {
					unregisterCancel = undefined;
				}
			}
		};

		try {
			const custom = spec.ctx.ui?.custom;
			if (typeof custom !== "function") {
				finish(spec.errorOutcome(), false);
				return;
			}
			const customPromise = custom<TResult>(
				(tui, theme, keybindings, hostDone) => {
					const comp = factory(tui, theme, keybindings, hostDone);
					registerLifecycle(tui);
					return comp;
				},
				{ blocked: spec.blocked },
			);
			Promise.resolve(customPromise).then(
				(result) => {
					if (settled || disposed) return;
					const outcome = spec.fromHostResult ? spec.fromHostResult(result) : (result as TResult | undefined);
					if (outcome !== undefined) finish(finalize(outcome), false);
					else finish(spec.errorOutcome(), false);
				},
				() => {
					if (settled || disposed) return;
					finish(spec.errorOutcome(), false);
				},
			);
		} catch {
			finish(spec.errorOutcome(), false);
		}
	});
}
