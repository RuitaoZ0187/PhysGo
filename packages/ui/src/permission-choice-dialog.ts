/**
 * Choice dialog adapter for permission approvals: TUI (`ctx.ui.custom`)
 * through the shared choice-ui dialog controller/view, plus non-TUI
 * (`ctx.ui.select`/`ctx.ui.input`) fallback.
 *
 * No policy/approval/config imports here (shared UI module boundary).
 */

import { type KeyId, matchesKey } from "@earendil-works/pi-tui";
import { type DialogInput, type InlineDialogHost, runInlineDialog } from "./dialog-controller.ts";
import { DIALOG_GLYPHS } from "./dialog-render.ts";
import { type DialogOptionView, renderDialogView } from "./dialog-view.ts";
import { acquirePermission } from "./modal-broker.ts";
import {
	type ChoiceEvent,
	type ChoiceOutcome,
	type ChoiceRequest,
	type ChoiceState,
	createChoiceState,
	reduceChoice,
} from "./permission-choice-model.ts";

interface ChoiceUIHost {
	hasUI?: boolean;
	mode?: string;
	signal?: AbortSignal;
	ui?: {
		select?: (
			title: string,
			options: string[],
			opts?: { signal?: AbortSignal; timeout?: number; blockedKind?: string },
		) => Promise<string | undefined>;
		input?: (
			title: string,
			placeholder?: string,
			opts?: { signal?: AbortSignal; timeout?: number; blockedKind?: string },
		) => Promise<string | undefined>;
		custom?: <T>(
			factory: (
				tui: unknown,
				theme: unknown,
				keybindings: unknown,
				done: (result: T) => void,
			) =>
				| {
						render(width: number): string[];
						handleInput(data: string): void;
						invalidate(): void;
						dispose?: () => void;
				  }
				| Promise<{
						render(width: number): string[];
						handleInput(data: string): void;
						invalidate(): void;
						dispose?: () => void;
				  }>,
			options?: {
				blocked?: { kind: string; message: string };
				overlay?: boolean;
			},
		) => Promise<T>;
	};
}

function sanitizeInputText(data: string): string {
	// Permission notes preserve newlines (but normalize CR) and expand tabs.
	return data
		.replace(/\r\n?/g, "\n")
		.replace(/\t/g, "  ")
		.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

function inEditor(state: ChoiceState): boolean {
	return state.phase === "note" || state.phase === "other";
}

function mapChoiceInput(state: ChoiceState, input: DialogInput): ChoiceEvent | undefined {
	const editor = inEditor(state);
	const focused = state.options[state.focusIndex];
	const onOther = !editor && Boolean(focused && (focused.opensCustomInput === true || focused.kind === "other"));
	if (input.type === "key") {
		switch (input.key) {
			case "ctrl+c":
				return { type: "abort" };
			case "escape":
				return { type: "escape" };
			case "enter":
				return { type: "enter" };
			case "tab":
				return editor ? undefined : { type: "tab" };
			case "up":
				return editor ? undefined : { type: "move", delta: -1 };
			case "down":
				return editor ? undefined : { type: "move", delta: 1 };
			case "backspace":
				return editor ? { type: "backspace" } : undefined;
			case "space":
				return editor || onOther ? { type: "input", text: " " } : undefined;
			default:
				return undefined;
		}
	}
	if (input.type === "paste") {
		if (!editor && !onOther) return undefined;
		const clean = sanitizeInputText(input.text);
		return clean.length > 0 ? { type: "input", text: clean } : undefined;
	}
	// Typed text chunk.
	if (!editor && !onOther) {
		// Numeric or first-letter movement only; never approves.
		if (/^[1-9]$/.test(input.text)) {
			const index = Number(input.text) - 1;
			if (index < state.options.length) return { type: "move", delta: index - state.focusIndex };
			return undefined;
		}
		if (/^[A-Za-z]$/.test(input.text)) {
			const lower = input.text.toLowerCase();
			const index = state.options.findIndex((option) => option.label.toLowerCase().startsWith(lower));
			if (index >= 0) return { type: "move", delta: index - state.focusIndex };
		}
		return undefined;
	}
	const clean = sanitizeInputText(input.text);
	return clean.length > 0 ? { type: "input", text: clean } : undefined;
}

function otherInlineLabel(label: string, value: string, cursor: boolean): string {
	const prefix = label.endsWith("：") || label.endsWith(":") ? label : label === "其他" ? "其他：" : `${label}: `;
	return `${prefix}${value}${cursor ? DIALOG_GLYPHS.cursor : ""}`;
}

function renderChoice(state: ChoiceState, request: ChoiceRequest, width: number, theme: unknown): string[] {
	const editingOther = state.phase === "other";
	const options: DialogOptionView[] = state.options.map((option, index) => {
		const isOther = option.opensCustomInput === true || option.kind === "other";
		const stored = state.notes[option.id];
		if (isOther) {
			return {
				focused: index === state.focusIndex || editingOther,
				marker: DIALOG_GLYPHS.unselected,
				label: otherInlineLabel(option.label, editingOther ? state.draft : (stored ?? ""), editingOther),
				description: option.description,
			};
		}
		const suffix = stored ? `(Note: ${stored.replace(/\n/g, " ").slice(0, 80)})` : undefined;
		return {
			focused: index === state.focusIndex,
			marker: DIALOG_GLYPHS.unselected,
			label: option.label,
			description: option.description,
			suffix,
		};
	});

	if (state.phase === "note") {
		const option = state.options.find((o) => o.id === state.noteOptionId);
		return renderDialogView(
			{
				title: request.title,
				body: request.message,
				options,
				editor: {
					label: `为「${option?.label ?? state.noteOptionId}」补充说明：`,
					value: state.draft,
					hint: "Enter Submit · Esc Back",
				},
			},
			width,
			theme,
		);
	}
	if (state.phase === "other") {
		return renderDialogView(
			{
				title: request.title,
				body: request.message,
				options,
				hint: "Enter Send · Esc Cancel · 只回复，不批准或执行",
			},
			width,
			theme,
		);
	}
	return renderDialogView(
		{
			title: request.title,
			body: request.message,
			options,
			hint: "↑↓ Select · Enter Confirm · Tab Note · Esc Cancel",
		},
		width,
		theme,
	);
}

function runTuiChoice(ctx: ChoiceUIHost, request: ChoiceRequest): Promise<ChoiceOutcome> {
	return runInlineDialog<ChoiceState, ChoiceOutcome>({
		ctx: ctx as unknown as InlineDialogHost,
		matchesKey: (data: string, key: string) => matchesKey(data, key as KeyId),
		initialState: createChoiceState(request),
		reduceInput(state, input) {
			const event = mapChoiceInput(state, input);
			return event ? reduceChoice(state, event) : state;
		},
		outcomeOf(state) {
			return state.settled;
		},
		render(state, width, theme) {
			return renderChoice(state, request, width, theme);
		},
		onTimeout(state) {
			return reduceChoice(state, { type: "timeout" });
		},
		onAbort(state) {
			return reduceChoice(state, { type: "abort" });
		},
		onDispose() {
			return { type: "cancelled", reason: "abort" };
		},
		fromHostResult(result) {
			return result && typeof result === "object" && "type" in result ? (result as ChoiceOutcome) : undefined;
		},
		errorOutcome() {
			return { type: "cancelled", reason: "error" };
		},
		timeoutMs: request.timeoutMs,
		signal: ctx.signal,
		blocked: {
			kind: request.blockedKind ?? "permission",
			message: request.title,
		},
	});
}

export async function askChoice(ctx: ChoiceUIHost | undefined, request: ChoiceRequest): Promise<ChoiceOutcome> {
	if (!ctx || ctx.hasUI !== true || !ctx.ui) {
		return { type: "cancelled", reason: "no-ui" };
	}
	const ui = ctx.ui;
	// Acquire synchronously immediately before opening the dialog so a
	// permission prompt always has priority (Pi stacks dialogs; questions wait
	// in the shared broker while permissionActive > 0).
	const lease = acquirePermission();
	try {
		if (ctx.mode === "tui" && typeof ui.custom === "function") {
			try {
				const result = await runTuiChoice(ctx, request);
				return result ?? { type: "cancelled", reason: "error" };
			} catch {
				return { type: "cancelled", reason: "error" };
			}
		}

		// Non-TUI (RPC/fallback): select + optional input.
		if (typeof ui.select !== "function") return { type: "cancelled", reason: "no-ui" };

		const controller = new AbortController();
		let timedOut = false;
		let externallyAborted = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const onAbort = () => {
			externallyAborted = true;
			try {
				controller.abort();
			} catch {
				// ignore
			}
		};
		if (ctx.signal) {
			if (ctx.signal.aborted) externallyAborted = true;
			else ctx.signal.addEventListener("abort", onAbort, { once: true });
		}
		if (request.timeoutMs && request.timeoutMs > 0) {
			timer = setTimeout(() => {
				timedOut = true;
				try {
					controller.abort();
				} catch {
					// ignore
				}
			}, request.timeoutMs);
		}
		const cleanup = () => {
			if (timer) clearTimeout(timer);
			if (ctx.signal) ctx.signal.removeEventListener("abort", onAbort);
		};
		const cancelledReason = (): "timeout" | "abort" | "cancel" => {
			if (timedOut) return "timeout";
			if (externallyAborted || ctx.signal?.aborted) return "abort";
			return "cancel";
		};
		const race = <T>(promise: Promise<T>, cancelledValue: T): Promise<T> => {
			return new Promise<T>((resolve, reject) => {
				let done = false;
				const finish = (value: T) => {
					if (done) return;
					done = true;
					resolve(value);
				};
				const fail = (err: unknown) => {
					if (done) return;
					done = true;
					reject(err);
				};
				if (timedOut || externallyAborted || controller.signal.aborted) {
					finish(cancelledValue);
					return;
				}
				const abort = () => finish(cancelledValue);
				controller.signal.addEventListener("abort", abort, { once: true });
				promise.then(
					(v) => {
						controller.signal.removeEventListener("abort", abort);
						finish(v);
					},
					(e) => {
						controller.signal.removeEventListener("abort", abort);
						fail(e);
					},
				);
			});
		};
		const opts = {
			signal: controller.signal,
			timeout: request.timeoutMs,
			blockedKind: request.blockedKind ?? "permission",
		};
		try {
			const labels = request.options.map((o) => o.label);
			const title = request.message ? `${request.title}\n${request.message}` : request.title;
			const CANCELLED = Symbol("cancelled");
			const selected = await race<string | undefined | typeof CANCELLED>(ui.select!(title, labels, opts), CANCELLED);
			if (selected === CANCELLED) return { type: "cancelled", reason: cancelledReason() };
			if (selected === undefined) return { type: "cancelled", reason: cancelledReason() };
			const option = request.options.find((o) => o.label === selected);
			if (!option) return { type: "cancelled", reason: "cancel" };

			if (option.opensCustomInput === true || option.kind === "other") {
				if (typeof ui.input !== "function") return { type: "cancelled", reason: "cancel" };
				const reply = await race<string | undefined | typeof CANCELLED>(
					ui.input!(`${request.title}\n请回复模型（不会批准或执行；留空取消）`, "", {
						...opts,
						blockedKind: request.blockedKind ?? "permission",
					}),
					CANCELLED,
				);
				if (reply === CANCELLED) return { type: "cancelled", reason: cancelledReason() };
				if (reply === undefined) return { type: "cancelled", reason: cancelledReason() };
				if (reply.trim() === "") return { type: "cancelled", reason: "cancel" };
				return { type: "other", text: reply };
			}

			let note: string | undefined;
			if (request.allowNotes && typeof ui.input === "function") {
				const answer = await race<string | undefined | typeof CANCELLED>(
					ui.input!(`${request.title}\n可选：为「${option.label}」补充说明（留空继续）`, "", {
						...opts,
						blockedKind: request.blockedKind ?? "permission",
					}),
					CANCELLED,
				);
				if (answer === CANCELLED) return { type: "cancelled", reason: cancelledReason() };
				if (answer === undefined) return { type: "cancelled", reason: cancelledReason() };
				if (answer.length > 0) note = answer;
			}
			return note !== undefined
				? { type: "option", optionId: option.id, note }
				: { type: "option", optionId: option.id };
		} catch {
			return { type: "cancelled", reason: "error" };
		} finally {
			cleanup();
		}
	} finally {
		lease.release();
	}
}
