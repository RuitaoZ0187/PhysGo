import { dialogFrame, type InteractiveMode, type Theme } from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	decodePrintableKey,
	isKeyRelease,
	isKeyRepeat,
	matchesKey,
	type TUI,
	truncateToWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
	createQuestionState,
	type QuestionEvent,
	type QuestionState,
	reduceQuestion,
	restoreQuestionState,
	sanitizeInputText,
	serializeQuestionDraft,
} from "@physgo/ask-user";
import type { QuestionAnswer, QuestionPrompt } from "@physgo/contracts";
import { redactRuntimeErrorText } from "@physgo/runtime";
import { chatLabel } from "@physgo/subagents";
import { createConfirmKeyGuard, DIALOG_GLYPHS as glyph } from "@physgo/ui";
import { createScrollRail } from "./scroll-rail.ts";

function keyEvent(key: string, editing: boolean): QuestionEvent | undefined {
	if (isKeyRelease(key)) return;
	if (matchesKey(key, "up")) return { type: "move", delta: -1 };
	if (matchesKey(key, "down")) return { type: "move", delta: 1 };
	if (matchesKey(key, "backspace")) return { type: "backspace" };
	if (key.startsWith("\x1b[200~") && key.endsWith("\x1b[201~")) return { type: "paste", text: key.slice(6, -6) };
	if (!isKeyRepeat(key)) {
		if (matchesKey(key, "ctrl+c")) return { type: "cancel" };
		if (matchesKey(key, "ctrl+l")) return { type: "defer" };
		if (matchesKey(key, "ctrl+k")) return { type: "skip" };
		if (matchesKey(key, "escape")) return { type: "escape" };
		if (matchesKey(key, "enter")) return { type: "enter" };
		if (matchesKey(key, "tab")) return { type: "tab" };
		if (matchesKey(key, "left")) return { type: "left" };
		if (matchesKey(key, "right")) return { type: "right" };
	}
	if (matchesKey(key, "space") && !editing) return isKeyRepeat(key) ? undefined : { type: "toggle" };
	const text = decodePrintableKey(key) ?? (!key.includes("\x1b") ? sanitizeInputText(key) : "");
	return text ? { type: "input", text } : undefined;
}

const display = (text: string) => redactRuntimeErrorText(text, 8192).replace(/[\p{Cc}\p{Cf}]/gu, " ");

export type QuestionDialogResult =
	| { status: "answered"; answers: readonly QuestionAnswer[] }
	| { status: "deferred"; answers: readonly QuestionAnswer[]; draft: unknown }
	| { status: "cancelled"; answers: readonly QuestionAnswer[]; draft: unknown };

export interface QuestionDialogOptions {
	/** Guard id for the opening Enter/Space protection. Omitted = no guard (legacy/direct use). */
	readonly requestId?: string;
	/** Live state to restore (serialized through serializeQuestionDraft). */
	readonly initialState?: QuestionState;
	/** Serialized draft snapshot (or live state snapshot) passed to restoreQuestionState. */
	readonly initialDraft?: unknown;
	/** Origin labels shown in the frame; may be mutated by the broker to include merged sources. */
	readonly sources?: readonly string[];
	/** Injectable clock for the opening key guard. */
	readonly now?: () => number;
}

const DEFER_HINT = "Ctrl+L Later · Ctrl+K Skip";
const ENTER_GUARD_ERROR = "问题刚出现。请再按 Enter 确认。";
const SPACE_GUARD_ERROR = "问题刚出现。请再按 Space 切换选中状态。";

export function askQuestionsInTerminal(
	ui: Pick<InteractiveMode, "mountManagedDialog">,
	questions: readonly QuestionPrompt[],
	signal: AbortSignal,
	theme: Theme,
	tui: TUI,
	options: QuestionDialogOptions = {},
): Promise<QuestionDialogResult> {
	const normalized = questions.map((q) => ({ ...q, options: q.options.map((option) => ({ ...option })) }));
	const requestId = options.requestId?.trim() || undefined;
	const now = options.now ?? Date.now;
	let state: QuestionState;
	if (options.initialState !== undefined) {
		state = restoreQuestionState(normalized, serializeQuestionDraft(options.initialState));
	} else if (options.initialDraft !== undefined) {
		state = restoreQuestionState(normalized, options.initialDraft);
	} else {
		state = createQuestionState(normalized);
	}
	if (signal.aborted) {
		return Promise.resolve({ status: "cancelled", answers: [], draft: serializeQuestionDraft(state) });
	}
	function focusText() {
		if (!state.settled && state.phase === "choose" && state.questions[state.index].options.length === 0)
			state = reduceQuestion(state, { type: "tab" });
	}
	focusText();
	let closed = false,
		ready = false;
	const hits = new Map<number, number>();
	const rail = createScrollRail();
	let manual: number | undefined;
	let activeRows: number[] = [];
	let page = 1;
	const guard = requestId ? createConfirmKeyGuard({ now }) : undefined;
	const submittedAnswers = (): readonly QuestionAnswer[] => {
		if (state.settled && "answers" in state.settled) return state.settled.answers;
		const answers: QuestionAnswer[] = [];
		for (const answer of state.answers) {
			if (answer !== undefined) answers.push(answer);
		}
		return answers;
	};
	function sourceLines(box: ReturnType<typeof dialogFrame>): string[] {
		if (!options.sources?.length) return [];
		const names: string[] = [];
		for (const raw of options.sources) {
			const name = chatLabel(display(String(raw)).trim());
			if (name && !names.includes(name)) names.push(name);
		}
		if (!names.length) return [];
		return [box.line(truncateToWidth(`Source: ${names.join(", ")}`, box.columns, "…"), "hint")];
	}
	return new Promise((resolve) => {
		let unmount = () => {};
		function finish(result: QuestionDialogResult) {
			if (closed) return;
			closed = true;
			signal.removeEventListener("abort", cancel);
			unmount();
			resolve(result);
		}
		const cancel = () =>
			finish({ status: "cancelled", answers: submittedAnswers(), draft: serializeQuestionDraft(state) });
		function dispatch(event: QuestionEvent) {
			if (closed || (!ready && event.type !== "cancel" && event.type !== "escape")) return;
			manual = undefined;
			if (
				!state.questions[state.index].options.length &&
				state.phase === "other" &&
				(event.type === "escape" || event.type === "left" || event.type === "right")
			) {
				state = reduceQuestion(state, { type: "escape" });
			}
			state = reduceQuestion(state, event);
			focusText();
			if (state.settled) {
				if (state.settled.kind === "answers") finish({ status: "answered", answers: state.settled.answers });
				else if (state.settled.kind === "deferred")
					finish({
						status: "deferred",
						answers: state.settled.answers,
						draft: serializeQuestionDraft(state),
					});
				else finish({ status: "cancelled", answers: state.settled.answers, draft: serializeQuestionDraft(state) });
				return;
			}
			tui.requestRender();
		}
		function allowKey(keyId: "Enter" | "Space"): boolean {
			if (!guard || !requestId) return true;
			const at = now();
			if (!guard.check(requestId, { keyId, isRepeat: false, isRelease: false, now: at })) return false;
			// The guard is single-use; re-arm immediately after each explicit accepted keydown
			// so subsequent questions can be submitted without bypassing the fresh-key check.
			guard.arm(requestId, at - 1);
			return true;
		}
		unmount = ui.mountManagedDialog({
			...rail.selection,
			capturesViewportInput: true,
			invalidate() {},
			render(width) {
				hits.clear();
				const q = state.questions[state.index];
				const draft = state.drafts[state.index];
				const title = `Question ${state.index + 1}/${questions.length}${q.header ? ` · ${display(q.header)}` : ""}`;
				const box = dialogFrame(theme, width, "");
				const lines = [
					box.line(""),
					...sourceLines(box),
					box.line(title, "title"),
					box.line(""),
					...wrapTextWithAnsi(display(q.question), box.columns).map((l) => box.line(l)),
					box.line(""),
				];
				const options: { line: string; index: number }[] = [];
				const add = (i: number, text: string, hint = false) => {
					for (const line of wrapTextWithAnsi(text, box.columns))
						options.push({
							index: i,
							line: box.line(line, i === draft.focusIndex ? "selected" : hint ? "hint" : "text"),
						});
				};
				const prefix = (i: number) => (i === draft.focusIndex ? glyph.focusedPrefix : glyph.unfocusedPrefix);
				for (const [i, o] of q.options.entries()) {
					const on = draft.selected.includes(o.label);
					const marker = q.multiSelect
						? on
							? glyph.multiSelected
							: glyph.multiUnselected
						: on
							? glyph.selected
							: glyph.unselected;
					const note = draft.notes[o.label];
					add(
						i,
						prefix(i) +
							marker +
							display(o.label) +
							(typeof note === "string" && note ? ` (Note: ${display(note.slice(0, 80))})` : ""),
					);
					if (o.description) add(i, `    ${display(o.description)}`, true);
				}
				// Add the trusted cursor marker only after sanitizing user text.
				const cursor = CURSOR_MARKER + (tui.getShowHardwareCursor?.() ? " " : glyph.cursor);
				const other = state.phase === "other" ? display(state.editorDraft) + cursor : display(draft.custom);
				add(
					q.options.length,
					`${prefix(q.options.length) + glyph.other}${q.options.length ? "Other" : "Answer"}: ${other}`,
				);
				const hint =
					state.phase === "note"
						? `Enter Submit · Esc Back · Ctrl+C Cancel · ${DEFER_HINT}`
						: !q.options.length
							? `Enter Submit (blank skips) · ${questions.length > 1 ? "←→ Question · " : ""}Esc Back/Cancel · Ctrl+C Cancel · ${DEFER_HINT}`
							: state.phase === "other"
								? `Enter Submit (blank skips) · Esc Back · Ctrl+C Cancel · ${DEFER_HINT}`
								: `↑↓ Select · ${q.multiSelect ? "Space Toggle · " : ""}Enter Confirm · Tab Note · ${questions.length > 1 ? "←→ Question · " : ""}Esc Back/Cancel · Ctrl+C Cancel · ${DEFER_HINT}`;
				const footer = [box.line("")];
				if (state.phase === "note") {
					const content = wrapTextWithAnsi(display(state.editorDraft) + cursor, box.columns);
					footer.push(
						box.line(`为「${display(q.options[draft.focusIndex].label)}」补充说明：`),
						...content.slice(-2).map((l) => box.line(l)),
					);
				}
				if (state.error) footer.push(box.line(state.error, "error"));
				footer.push(...wrapTextWithAnsi(hint, box.columns).map((l) => box.line(l, "hint")), box.line(""));
				const room = tui.terminal.rows - 8 - lines.length - footer.length;
				ready = width >= 16 && room >= 1;
				if (!ready) {
					rail.reset();
					return [truncateToWidth("请放大终端后查看。Esc Cancel", width)];
				}
				const focus =
					state.phase === "other" ? options.length - 1 : options.findIndex((o) => o.index === draft.focusIndex);
				activeRows = options.map((row) => row.index);
				page = room;
				const start = Math.max(0, Math.min(options.length - room, manual ?? focus - Math.floor(room / 2)));
				const top = lines.length + 1;
				for (const o of options.slice(start, start + room)) {
					hits.set(lines.length + 1, o.index);
					lines.push(o.line);
				}
				return rail.paint(box.wrap([...lines, ...footer]), {
					top,
					width,
					height: Math.min(room, options.length),
					total: options.length,
					offset: start,
					theme,
				});
			},
			handleInput(data) {
				const event = keyEvent(data, state.phase !== "choose");
				if (!event) return;
				if (!ready && event.type !== "cancel" && event.type !== "escape") return;
				const guarded =
					event.type === "enter" ||
					(event.type === "toggle" &&
						state.phase === "choose" &&
						state.questions[state.index].multiSelect === true);
				if (guarded) {
					const keyId = event.type === "enter" ? "Enter" : "Space";
					if (!allowKey(keyId)) {
						state = { ...state, error: keyId === "Enter" ? ENTER_GUARD_ERROR : SPACE_GUARD_ERROR };
						tui.requestRender();
						return;
					}
				}
				if (state.error) state = { ...state, error: undefined };
				dispatch(event);
			},
			handleMouse(event) {
				if (!ready || closed) return;
				const hitRail = rail.mouse(event, (next) => {
					if (state.phase === "choose") {
						const target = activeRows[next + Math.floor(page / 2)];
						if (target !== undefined)
							dispatch({ type: "move", delta: target - state.drafts[state.index].focusIndex });
					}
					manual = next;
				});
				if (hitRail) return hitRail;
				if (state.phase !== "choose") return;
				if (event.type === "wheel" && event.wheelDelta) {
					dispatch({ type: "move", delta: Math.sign(event.wheelDelta) });
					return { handled: true, render: true };
				}
				if (event.type !== "click" || event.button !== "left") return;
				const hit = hits.get(event.y);
				if (hit === undefined) return;
				dispatch({ type: "move", delta: hit - state.drafts[state.index].focusIndex });
				if (hit === state.questions[state.index].options.length) dispatch({ type: "tab" });
				else if (state.questions[state.index].multiSelect) dispatch({ type: "toggle" });
				return { handled: true, render: true };
			},
		});
		if (closed) unmount();
		else if (signal.aborted) cancel();
		else {
			signal.addEventListener("abort", cancel, { once: true });
			if (guard && requestId) guard.arm(requestId, now());
			tui.requestRender();
		}
	});
}
