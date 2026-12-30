/**
 * Ask-user questionnaire dialog adapter: TUI (`ctx.ui.custom`) through the
 * shared choice-ui dialog controller/view, with broker-based modal
 * coordination (permission priority, FIFO questions).
 */

import { type KeyId, matchesKey } from "@earendil-works/pi-tui";
import type { AnswerItem, AskOutcome, NormalizedQuestion } from "@physgo/ask-user";
import { createQuestionState, type QuestionEvent, type QuestionState, reduceQuestion } from "@physgo/ask-user";
import { type DialogInput, type InlineDialogHost, runInlineDialog } from "./dialog-controller.ts";
import { DIALOG_GLYPHS } from "./dialog-render.ts";
import { type DialogOptionView, renderDialogView } from "./dialog-view.ts";
import { acquireQuestion, tryAcquireQuestion } from "./modal-broker.ts";
import { sanitizeInputText } from "./tui-utils.ts";

export interface AskDialogOptions {
	signal?: AbortSignal;
	/** Internal/test-only timeout. v1 model schema has no timeout parameter. */
	timeoutMs?: number;
}

interface AskUIHost {
	hasUI?: boolean;
	mode?: string;
	signal?: AbortSignal;
	sessionManager?: { getSessionId?: () => string | undefined };
	ui?: {
		custom?: <T>(
			factory: (
				tui: { requestRender?: () => void },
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
				overlay?: boolean;
				blocked?: { kind: string; message: string };
			},
		) => Promise<T>;
	};
}

type ActiveCancel = (reason?: string) => void;
const activeCancels = new Set<ActiveCancel>();

/**
 * Cancel any active ask-user dialogs (called from the extension's
 * `session_shutdown` handler). Components' own `dispose()` is a second
 * safety net for host resets.
 */
export function cancelActiveAsks(reason: "session" = "session"): void {
	for (const cancel of [...activeCancels]) {
		try {
			cancel(reason);
		} catch {
			// ignore individual failures
		}
	}
}

function isTuiHost(ctx: AskUIHost | undefined): boolean {
	return !!ctx && ctx.mode === "tui" && ctx.hasUI === true && typeof ctx.ui?.custom === "function";
}

function getSessionId(ctx: AskUIHost): string | undefined {
	try {
		const id = ctx.sessionManager?.getSessionId?.();
		return typeof id === "string" ? id : undefined;
	} catch {
		return undefined;
	}
}

function partialAnswers(state: QuestionState): AnswerItem[] {
	return state.answers.filter((answer): answer is NonNullable<typeof answer> => answer !== undefined);
}

function outcomeFromSettled(state: QuestionState): AskOutcome | undefined {
	const settled = state.settled;
	if (!settled) return undefined;
	if (settled.kind === "answers") {
		return { kind: "answers", answers: settled.answers };
	}
	if (settled.kind === "deferred") {
		return { kind: "deferred", draft: settled.draft, answers: settled.answers };
	}
	return { kind: "cancelled", reason: settled.reason, answers: settled.answers };
}

function applySessionCheck(
	outcome: AskOutcome,
	state: QuestionState,
	ctx: AskUIHost,
	startedSessionId: string | undefined,
): AskOutcome {
	if (outcome.kind !== "no-ui" && startedSessionId !== undefined && getSessionId(ctx) !== startedSessionId) {
		return { kind: "cancelled", reason: "session", answers: partialAnswers(state) };
	}
	return outcome;
}

function inEditor(state: QuestionState): boolean {
	return state.phase === "note" || state.phase === "other";
}

function mapQuestionInput(state: QuestionState, input: DialogInput): QuestionEvent | undefined {
	const editor = inEditor(state);
	const question = state.questions[state.index];
	const draft = state.drafts[state.index];
	const onOther =
		!editor &&
		state.phase === "choose" &&
		question !== undefined &&
		draft !== undefined &&
		draft.focusIndex >= question.options.length;
	if (input.type === "key") {
		switch (input.key) {
			case "ctrl+c":
				return { type: "cancel" };
			case "escape":
				return { type: "escape" };
			case "shift+enter":
				return undefined;
			case "enter":
				return { type: "enter" };
			case "tab":
				return editor ? undefined : { type: "tab" };
			case "left":
				return editor ? undefined : { type: "left" };
			case "right":
				return editor ? undefined : { type: "right" };
			case "up":
				return editor ? undefined : { type: "move", delta: -1 };
			case "down":
				return editor ? undefined : { type: "move", delta: 1 };
			case "backspace":
				return editor ? { type: "backspace" } : undefined;
			case "space":
				return editor ? { type: "input", text: " " } : { type: "toggle" };
			default:
				return undefined;
		}
	}
	if (input.type === "paste") {
		return editor || onOther ? { type: "paste", text: input.text } : undefined;
	}
	if (!editor && !onOther) return undefined;
	const clean = sanitizeInputText(input.text);
	return clean.length > 0 ? { type: "input", text: clean } : undefined;
}

function renderQuestionView(state: QuestionState, width: number, theme: unknown): string[] {
	const q = state.questions[state.index];
	const draft = state.drafts[state.index];
	const total = state.questions.length;
	const title = `第 ${state.index + 1}/${total} 题${q.header ? ` · ${q.header}` : ""}`;

	const options: DialogOptionView[] = q.options.map((option, index) => {
		const focused = draft.focusIndex === index;
		const marker = q.multiSelect
			? draft.selected.includes(option.label)
				? DIALOG_GLYPHS.multiSelected
				: DIALOG_GLYPHS.multiUnselected
			: draft.selected.includes(option.label)
				? DIALOG_GLYPHS.selected
				: DIALOG_GLYPHS.unselected;
		const note = draft.notes[option.label];
		const suffix =
			typeof note === "string" && note.trim() !== ""
				? `(补充: ${note.replace(/\n/g, " ").slice(0, 80)})`
				: undefined;
		return {
			focused,
			marker,
			label: option.label,
			description: option.description,
			suffix,
		};
	});

	// Automatic Other row (focus index === options.length); its input is inline.
	const otherFocused = draft.focusIndex === q.options.length;
	const editingOther = state.phase === "other";
	options.push({
		focused: otherFocused || editingOther,
		marker: DIALOG_GLYPHS.other,
		label: `其他：${editingOther ? state.editorDraft : draft.custom}${editingOther ? DIALOG_GLYPHS.cursor : ""}`,
	});

	if (state.phase === "note") {
		const option = q.options[state.noteOptionIndex ?? 0];
		return renderDialogView(
			{
				title,
				body: q.question,
				options,
				editor: {
					label: `为「${option?.label ?? ""}」补充说明：`,
					value: state.editorDraft,
					error: state.error,
					hint: "Enter 提交 · Esc 返回 · Ctrl+C 取消",
				},
			},
			width,
			theme,
		);
	}
	if (state.phase === "other") {
		return renderDialogView(
			{
				title,
				body: q.question,
				options,
				error: state.error,
				hint: "Enter 提交（空=跳过） · Esc 返回 · Ctrl+C 取消",
			},
			width,
			theme,
		);
	}

	const hint = q.multiSelect
		? "↑↓ 选择 · Space 勾选 · Enter 确认 · Tab 补充说明 · ←→ 切题 · Esc 返回/取消 · Ctrl+C 取消"
		: "↑↓ 选择 · Enter 确认 · Tab 补充说明 · ←→ 切题 · Esc 返回/取消 · Ctrl+C 取消";
	return renderDialogView(
		{
			title,
			body: q.question,
			options,
			error: state.error,
			hint,
		},
		width,
		theme,
	);
}

/**
 * Ask the user a batch of questions. Returns `{kind:"no-ui"}` when not in an
 * interactive TUI; otherwise opens an inline `ctx.ui.custom` dialog after
 * acquiring the shared question lease (permission priority, FIFO questions).
 */
export async function askQuestions(
	ctx: AskUIHost,
	questions: NormalizedQuestion[],
	options: AskDialogOptions = {},
): Promise<AskOutcome> {
	if (!isTuiHost(ctx)) {
		return { kind: "no-ui", reason: "no-ui" };
	}

	const signal = options.signal ?? ctx.signal;
	const timeoutMs = options.timeoutMs;
	const deadline = typeof timeoutMs === "number" && timeoutMs > 0 ? Date.now() + timeoutMs : undefined;
	const startedSessionId = getSessionId(ctx);

	if (signal?.aborted) {
		return { kind: "cancelled", reason: "abort", answers: [] };
	}

	// Fast path: acquire synchronously and open the dialog in this same tick so
	// no permission dialog can slip in between on the same tick. Only fall back
	// to awaiting the broker (queue/wait) when the modal slot is not free.
	let lease = tryAcquireQuestion();
	if (!lease) {
		try {
			lease = await acquireQuestion({
				signal,
				timeoutMs: deadline !== undefined ? Math.max(1, deadline - Date.now()) : timeoutMs,
			});
		} catch {
			return { kind: "cancelled", reason: "abort", answers: [] };
		}
		if (!lease) {
			if (signal?.aborted) {
				return { kind: "cancelled", reason: "abort", answers: [] };
			}
			return { kind: "cancelled", reason: "timeout", answers: [] };
		}
	}
	if (signal?.aborted) {
		lease.release();
		return { kind: "cancelled", reason: "abort", answers: [] };
	}
	if (getSessionId(ctx) !== startedSessionId) {
		lease.release();
		return { kind: "cancelled", reason: "session", answers: [] };
	}
	let remainingTimeoutMs: number | undefined;
	if (deadline !== undefined) {
		remainingTimeoutMs = deadline - Date.now();
		if (remainingTimeoutMs <= 0) {
			lease.release();
			return { kind: "cancelled", reason: "timeout", answers: [] };
		}
	}

	try {
		// Important: runTuiQuestion synchronously calls ctx.ui.custom before its
		// first await, in the same tick as acquiring the lease.
		return await runTuiQuestion(ctx, questions, signal, remainingTimeoutMs, startedSessionId);
	} catch (error) {
		const message = error instanceof Error && error.message ? error.message : String(error);
		return { kind: "cancelled", reason: "error", answers: [], message };
	} finally {
		lease.release();
	}
}

function runTuiQuestion(
	ctx: AskUIHost,
	questions: NormalizedQuestion[],
	signal: AbortSignal | undefined,
	timeoutMs: number | undefined,
	startedSessionId: string | undefined,
): Promise<AskOutcome> {
	return runInlineDialog<QuestionState, AskOutcome>({
		ctx: ctx as unknown as InlineDialogHost,
		matchesKey: (data: string, key: string) => matchesKey(data, key as KeyId),
		initialState: createQuestionState(questions),
		reduceInput(state, input) {
			const event = mapQuestionInput(state, input);
			return event ? reduceQuestion(state, event) : state;
		},
		outcomeOf(state) {
			return outcomeFromSettled(state);
		},
		render(state, width, theme) {
			return renderQuestionView(state, width, theme);
		},
		onTimeout(state) {
			return reduceQuestion(state, { type: "timeout" });
		},
		onAbort(state) {
			return reduceQuestion(state, { type: "abort" });
		},
		onDispose(state) {
			return { kind: "cancelled", reason: "dispose", answers: partialAnswers(state) };
		},
		onSessionCancel(state, reason) {
			const mapped = reason === "cancel" || reason === "dispose" ? reason : "session";
			return { kind: "cancelled", reason: mapped, answers: partialAnswers(state) };
		},
		finalizeOutcome(outcome, state) {
			return applySessionCheck(outcome, state, ctx, startedSessionId);
		},
		fromHostResult(result) {
			return result && typeof result === "object" && "kind" in result ? (result as AskOutcome) : undefined;
		},
		errorOutcome() {
			return { kind: "cancelled", reason: "error", answers: [] };
		},
		timeoutMs,
		signal,
		blocked: {
			kind: "question",
			message: `ask_user_question (${questions.length} question${questions.length === 1 ? "" : "s"})`,
		},
		registerCancel(cancel) {
			const entry: ActiveCancel = (reason?: string) => cancel(reason);
			activeCancels.add(entry);
			return () => {
				activeCancels.delete(entry);
			};
		},
	});
}
