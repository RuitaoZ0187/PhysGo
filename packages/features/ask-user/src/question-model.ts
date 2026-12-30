import { serializeMultiNote } from "./format.ts";
import { codePointLength, flattenPaste, MAX_INPUT_POINTS } from "./text.ts";
import type { AnswerItem, NormalizedQuestion, QuestionDraft, QuestionDraftSnapshot } from "./types.ts";

export type { QuestionDraft, QuestionDraftSnapshot } from "./types.ts";

export interface QuestionState {
	questions: NormalizedQuestion[];
	index: number;
	drafts: QuestionDraft[];
	phase: "choose" | "note" | "other";
	noteOptionIndex?: number;
	editorDraft: string;
	answers: Array<AnswerItem | undefined>;
	error?: string;
	settled?: QuestionOutcome;
}

export type QuestionEvent =
	| { type: "move"; delta: number }
	| { type: "toggle" }
	| { type: "tab" }
	| { type: "enter" }
	| { type: "escape" }
	| { type: "left" }
	| { type: "right" }
	| { type: "cancel" }
	| { type: "input"; text: string }
	| { type: "backspace" }
	| { type: "paste"; text: string }
	| { type: "timeout" }
	| { type: "abort" }
	| { type: "dispose" }
	| { type: "defer" }
	| { type: "skip" };

export type QuestionOutcome =
	| { kind: "answers"; answers: AnswerItem[] }
	| { kind: "deferred"; answers: AnswerItem[]; draft: QuestionDraftSnapshot }
	| {
			kind: "cancelled";
			reason: "cancel" | "abort" | "timeout" | "dispose";
			answers: AnswerItem[];
	  };

export const PASTE_TOO_LONG_ERROR = `Paste too long (max ${MAX_INPUT_POINTS} characters)`;
export const INPUT_TOO_LONG_ERROR = `Input too long (max ${MAX_INPUT_POINTS} characters)`;

function makeDraft(): QuestionDraft {
	return { selected: [], notes: {}, custom: "", focusIndex: 0 };
}

export function createQuestionState(questions: NormalizedQuestion[]): QuestionState {
	return {
		questions,
		index: 0,
		drafts: questions.map(() => makeDraft()),
		phase: "choose",
		noteOptionIndex: undefined,
		editorDraft: "",
		answers: questions.map(() => undefined),
		error: undefined,
		settled: undefined,
	};
}

function cloneDraft(draft: QuestionDraft): QuestionDraft {
	return {
		selected: draft.selected.slice(),
		notes: { ...draft.notes },
		custom: draft.custom,
		focusIndex: draft.focusIndex,
	};
}

function withDraft(state: QuestionState, draftIndex: number, draft: QuestionDraft): QuestionDraft[] {
	const drafts = state.drafts.slice();
	drafts[draftIndex] = draft;
	return drafts;
}

function currentOptionsLabel(state: QuestionState, optIndex: number): string | undefined {
	return state.questions[state.index].options[optIndex]?.label;
}

function submittedAnswers(state: QuestionState): AnswerItem[] {
	const out: AnswerItem[] = [];
	for (const answer of state.answers) {
		if (answer !== undefined) out.push(answer);
	}
	return out;
}

export function finalAnswers(state: QuestionState): AnswerItem[] {
	return state.questions.map((q, i) => {
		const existing = state.answers[i];
		if (existing !== undefined) return existing;
		return { id: q.id, selected: [] };
	});
}

function answerFor(state: QuestionState, questionIndex: number): AnswerItem {
	const q = state.questions[questionIndex];
	const draft = state.drafts[questionIndex];

	if (!q.multiSelect) {
		if (draft.custom.trim() !== "") {
			return { id: q.id, selected: [], custom: draft.custom };
		}
		const label = draft.selected[0];
		if (typeof label === "string" && q.options.some((o) => o.label === label)) {
			const note = draft.notes[label];
			if (typeof note === "string" && note.trim() !== "") {
				return { id: q.id, selected: [label], note };
			}
			return { id: q.id, selected: [label] };
		}
		return { id: q.id, selected: [] };
	}

	const selected = q.options.map((o) => o.label).filter((label) => draft.selected.includes(label));
	const note = serializeMultiNote(selected, draft.notes);
	const custom = draft.custom.trim() !== "" ? draft.custom : undefined;
	if (selected.length === 0 && custom === undefined) {
		return { id: q.id, selected: [] };
	}
	const answer: AnswerItem = { id: q.id, selected };
	if (note !== undefined) answer.note = note;
	if (custom !== undefined) answer.custom = custom;
	return answer;
}

function settleCancelled(state: QuestionState, reason: "cancel" | "abort" | "timeout" | "dispose"): QuestionState {
	return {
		...state,
		editorDraft: "",
		noteOptionIndex: undefined,
		phase: "choose",
		settled: { kind: "cancelled", reason, answers: submittedAnswers(state) },
	};
}

function captureDraft(state: QuestionState): QuestionDraftSnapshot {
	return {
		index: state.index,
		drafts: state.drafts.map((draft) => cloneDraft(draft)),
		phase: state.phase,
		...(state.noteOptionIndex === undefined ? {} : { noteOptionIndex: state.noteOptionIndex }),
		editorDraft: state.editorDraft,
		answers: state.answers.map((answer) =>
			answer === undefined ? undefined : { ...answer, selected: [...answer.selected] },
		),
	};
}

function cloneSnapshot(snapshot: QuestionDraftSnapshot): QuestionDraftSnapshot {
	return {
		index: snapshot.index,
		drafts: snapshot.drafts.map((draft) => cloneDraft(draft)),
		phase: snapshot.phase,
		...(snapshot.noteOptionIndex === undefined ? {} : { noteOptionIndex: snapshot.noteOptionIndex }),
		editorDraft: snapshot.editorDraft,
		...(snapshot.answers === undefined
			? {}
			: {
					answers: snapshot.answers.map((answer) =>
						answer === undefined ? undefined : { ...answer, selected: [...answer.selected] },
					),
				}),
	};
}

function settleDeferred(state: QuestionState): QuestionState {
	return {
		...state,
		settled: { kind: "deferred", answers: submittedAnswers(state), draft: captureDraft(state) },
	};
}

function skipCurrent(state: QuestionState): QuestionState {
	const idx = state.index;
	const question = state.questions[idx];
	const answers = state.answers.slice();
	answers[idx] = { id: question.id, selected: [] };
	const drafts = withDraft(state, idx, makeDraft());
	if (idx === state.questions.length - 1) {
		const next: QuestionState = {
			...state,
			drafts,
			answers,
			phase: "choose",
			noteOptionIndex: undefined,
			editorDraft: "",
			error: undefined,
		};
		next.settled = { kind: "answers", answers: finalAnswers(next) };
		return next;
	}
	return {
		...state,
		drafts,
		answers,
		index: idx + 1,
		phase: "choose",
		noteOptionIndex: undefined,
		editorDraft: "",
		error: undefined,
	};
}

function submitCurrent(state: QuestionState): QuestionState {
	const idx = state.index;
	const answers = state.answers.slice();
	answers[idx] = answerFor(state, idx);
	const questions = state.questions;

	if (idx === questions.length - 1) {
		const next: QuestionState = {
			...state,
			answers,
			phase: "choose",
			noteOptionIndex: undefined,
			editorDraft: "",
			error: undefined,
		};
		next.settled = { kind: "answers", answers: finalAnswers(next) };
		return next;
	}

	return {
		...state,
		answers,
		index: idx + 1,
		phase: "choose",
		noteOptionIndex: undefined,
		editorDraft: "",
		error: undefined,
	};
}

function appendEditorText(
	state: QuestionState,
	text: string,
	currentDraft: QuestionDraft,
	errorMessage: string,
): QuestionState {
	if (text.length === 0) return state;
	if (codePointLength(state.editorDraft) + codePointLength(text) > MAX_INPUT_POINTS) {
		return { ...state, drafts: withDraft(state, state.index, currentDraft), error: errorMessage };
	}
	return {
		...state,
		drafts: withDraft(state, state.index, currentDraft),
		editorDraft: state.editorDraft + text,
		error: undefined,
	};
}

function backspaceEditor(state: QuestionState, currentDraft: QuestionDraft): QuestionState {
	const chars = Array.from(state.editorDraft);
	chars.pop();
	return {
		...state,
		drafts: withDraft(state, state.index, currentDraft),
		editorDraft: chars.join(""),
		error: undefined,
	};
}

function saveNote(draft: QuestionDraft, label: string, editorDraft: string): QuestionDraft {
	const notes = { ...draft.notes };
	if (editorDraft.trim() === "") delete notes[label];
	else notes[label] = editorDraft;
	return { ...draft, notes };
}

function switchQuestion(state: QuestionState, nextIndex: number): QuestionState {
	if (nextIndex < 0 || nextIndex >= state.questions.length) return state;
	return {
		...state,
		index: nextIndex,
		phase: "choose",
		noteOptionIndex: undefined,
		editorDraft: "",
		error: undefined,
	};
}

export function reduceQuestion(state: QuestionState, event: QuestionEvent): QuestionState {
	if (state.settled) return state;

	if (event.type === "defer") return settleDeferred(state);
	if (event.type === "skip") return skipCurrent(state);

	if (event.type === "timeout" || event.type === "abort" || event.type === "dispose" || event.type === "cancel") {
		return settleCancelled(state, event.type);
	}

	const q = state.questions[state.index];
	const draft = state.drafts[state.index];

	if (state.phase === "choose") {
		switch (event.type) {
			case "move": {
				const count = q.options.length + 1; // normal options + Other row
				if (count <= 0) return state;
				const delta = Number.isFinite(event.delta) ? event.delta : 0;
				const nextFocus = (((draft.focusIndex + delta) % count) + count) % count;
				if (nextFocus === draft.focusIndex) return state;
				const updated = { ...draft, focusIndex: nextFocus };
				return { ...state, drafts: withDraft(state, state.index, updated), error: undefined };
			}
			case "toggle": {
				if (!q.multiSelect) return state;
				if (draft.focusIndex >= q.options.length) return state;
				const label = q.options[draft.focusIndex]?.label;
				if (label === undefined) return state;
				const selected = draft.selected.includes(label)
					? draft.selected.filter((l) => l !== label)
					: [...draft.selected, label];
				return {
					...state,
					drafts: withDraft(state, state.index, { ...draft, selected }),
					error: undefined,
				};
			}
			case "left":
				return switchQuestion(state, state.index - 1);
			case "right":
				return switchQuestion(state, state.index + 1);
			case "tab": {
				if (draft.focusIndex < q.options.length) {
					const label = q.options[draft.focusIndex].label;
					let updated = cloneDraft(draft);
					if (q.multiSelect) {
						if (!updated.selected.includes(label)) {
							updated = { ...updated, selected: [...updated.selected, label] };
						}
					} else {
						updated = { ...updated, selected: [label], custom: "" };
					}
					return {
						...state,
						drafts: withDraft(state, state.index, updated),
						phase: "note",
						noteOptionIndex: draft.focusIndex,
						editorDraft: updated.notes[label] ?? "",
						error: undefined,
					};
				}
				return {
					...state,
					phase: "other",
					noteOptionIndex: undefined,
					editorDraft: draft.custom,
					error: undefined,
				};
			}
			case "enter": {
				if (draft.focusIndex < q.options.length) {
					const label = q.options[draft.focusIndex].label;
					let updated = cloneDraft(draft);
					if (!q.multiSelect) {
						updated = { ...updated, selected: [label], custom: "" };
					}
					return submitCurrent({
						...state,
						drafts: withDraft(state, state.index, updated),
						error: undefined,
					});
				}
				return {
					...state,
					phase: "other",
					noteOptionIndex: undefined,
					editorDraft: draft.custom,
					error: undefined,
				};
			}
			case "escape": {
				if (state.index > 0) return switchQuestion(state, state.index - 1);
				return settleCancelled(state, "cancel");
			}
			case "input": {
				// Direct typing while the automatic Other row is focused opens its editor with that text.
				if (draft.focusIndex < q.options.length) return state;
				const opened: QuestionState = {
					...state,
					phase: "other",
					noteOptionIndex: undefined,
					editorDraft: draft.custom,
					error: undefined,
				};
				return appendEditorText(opened, event.text, draft, INPUT_TOO_LONG_ERROR);
			}
			case "paste": {
				if (draft.focusIndex < q.options.length) return state;
				const result = flattenPaste(event.text, MAX_INPUT_POINTS);
				const opened: QuestionState = {
					...state,
					phase: "other",
					noteOptionIndex: undefined,
					editorDraft: draft.custom,
					error: undefined,
				};
				if (result.tooLong) return { ...opened, error: PASTE_TOO_LONG_ERROR };
				return appendEditorText(opened, result.text, draft, PASTE_TOO_LONG_ERROR);
			}
			case "backspace":
				return state;
			default:
				return state;
		}
	}

	if (state.phase === "note") {
		const optIndex = state.noteOptionIndex ?? 0;
		const label = currentOptionsLabel(state, optIndex);
		if (label === undefined) {
			return { ...state, phase: "choose", noteOptionIndex: undefined, editorDraft: "" };
		}
		switch (event.type) {
			case "input":
				return appendEditorText(state, event.text, draft, INPUT_TOO_LONG_ERROR);
			case "paste": {
				const result = flattenPaste(event.text, MAX_INPUT_POINTS);
				if (result.tooLong) {
					return {
						...state,
						drafts: withDraft(state, state.index, draft),
						error: PASTE_TOO_LONG_ERROR,
					};
				}
				return appendEditorText(state, result.text, draft, PASTE_TOO_LONG_ERROR);
			}
			case "backspace":
				return backspaceEditor(state, draft);
			case "enter": {
				const updated = saveNote(draft, label, state.editorDraft);
				return submitCurrent({
					...state,
					drafts: withDraft(state, state.index, updated),
					phase: "choose",
					noteOptionIndex: undefined,
					editorDraft: "",
					error: undefined,
				});
			}
			case "escape": {
				const updated = saveNote(draft, label, state.editorDraft);
				return {
					...state,
					drafts: withDraft(state, state.index, updated),
					phase: "choose",
					noteOptionIndex: undefined,
					editorDraft: "",
					error: undefined,
				};
			}
			case "tab":
			case "move":
			case "left":
			case "right":
			case "toggle":
				return state;
			default:
				return state;
		}
	}

	// phase === "other"
	switch (event.type) {
		case "input":
			return appendEditorText(state, event.text, draft, INPUT_TOO_LONG_ERROR);
		case "paste": {
			const result = flattenPaste(event.text, MAX_INPUT_POINTS);
			if (result.tooLong) {
				return {
					...state,
					drafts: withDraft(state, state.index, draft),
					error: PASTE_TOO_LONG_ERROR,
				};
			}
			return appendEditorText(state, result.text, draft, PASTE_TOO_LONG_ERROR);
		}
		case "backspace":
			return backspaceEditor(state, draft);
		case "enter": {
			let updated: QuestionDraft = {
				...cloneDraft(draft),
				custom: state.editorDraft,
			};
			const customNonBlank = updated.custom.trim() !== "";
			if (!q.multiSelect) {
				if (customNonBlank) {
					updated = { ...updated, selected: [], notes: {} };
				} else {
					updated = { ...updated, selected: [], notes: {}, custom: "" };
				}
			} else {
				if (!customNonBlank) {
					updated = { ...updated, custom: "" };
					if (updated.selected.length === 0) {
						updated = { ...updated, notes: {} };
					}
				}
			}
			return submitCurrent({
				...state,
				drafts: withDraft(state, state.index, updated),
				phase: "choose",
				noteOptionIndex: undefined,
				editorDraft: "",
				error: undefined,
			});
		}
		case "escape": {
			const updated = { ...cloneDraft(draft), custom: state.editorDraft };
			return {
				...state,
				drafts: withDraft(state, state.index, updated),
				phase: "choose",
				noteOptionIndex: undefined,
				editorDraft: "",
				error: undefined,
			};
		}
		case "tab":
		case "move":
		case "left":
		case "right":
		case "toggle":
			return state;
		default:
			return state;
	}
}

/**
 * Capture the unsubmitted draft state (including the current index, per-question
 * drafts, editor phase/draft and earlier submitted answers) for later restore.
 */
export function serializeQuestionDraft(state: QuestionState): QuestionDraftSnapshot {
	if (state.settled?.kind === "deferred") return cloneSnapshot(state.settled.draft);
	return captureDraft(state);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function restoreDraft(question: NormalizedQuestion, raw: unknown): QuestionDraft {
	const base = makeDraft();
	if (!isRecord(raw)) return base;
	const labels = question.options.map((option) => option.label);
	let selected: string[] = [];
	if (Array.isArray(raw.selected)) {
		const unique = [...new Set(raw.selected.filter((value): value is string => typeof value === "string"))];
		selected = unique.filter((label) => labels.includes(label));
		if (!question.multiSelect) selected = selected.slice(0, 1);
	}
	const notes: Record<string, string> = {};
	if (isRecord(raw.notes)) {
		for (const [label, value] of Object.entries(raw.notes)) {
			if (labels.includes(label) && typeof value === "string") notes[label] = value;
		}
	}
	const custom = typeof raw.custom === "string" ? raw.custom : "";
	const focusCount = labels.length + 1;
	let focusIndex = 0;
	if (typeof raw.focusIndex === "number" && Number.isFinite(raw.focusIndex)) {
		focusIndex = ((Math.trunc(raw.focusIndex) % focusCount) + focusCount) % focusCount;
	}
	return { selected, notes, custom, focusIndex };
}

function restoreAnswer(question: NormalizedQuestion, raw: unknown): AnswerItem | undefined {
	if (!isRecord(raw) || raw.id !== question.id) return undefined;
	if (!Array.isArray(raw.selected) || raw.selected.some((value) => typeof value !== "string")) return undefined;
	const selected = [...(raw.selected as string[])];
	if (new Set(selected).size !== selected.length) return undefined;
	const labels = new Set(question.options.map((option) => option.label));
	if (selected.some((label) => !labels.has(label))) return undefined;
	if (!question.multiSelect && selected.length > 1) return undefined;
	if (raw.note !== undefined && typeof raw.note !== "string") return undefined;
	if (raw.custom !== undefined && typeof raw.custom !== "string") return undefined;
	if (!question.multiSelect && typeof raw.custom === "string" && raw.custom.trim() !== "" && selected.length > 0) {
		return undefined;
	}
	return {
		id: question.id,
		selected,
		...(raw.note === undefined ? {} : { note: raw.note as string }),
		...(raw.custom === undefined ? {} : { custom: raw.custom as string }),
	};
}

/**
 * Restore a live QuestionState from a serialized draft snapshot. Malformed
 * input or out-of-range fields are sanitized or fall back to a fresh state.
 */
export function restoreQuestionState(questions: NormalizedQuestion[], snapshot: unknown): QuestionState {
	const base = createQuestionState(questions);
	if (!isRecord(snapshot) || questions.length === 0) return base;
	const lastIndex = questions.length - 1;
	let index = 0;
	if (typeof snapshot.index === "number" && Number.isFinite(snapshot.index)) {
		index = Math.min(Math.max(Math.trunc(snapshot.index), 0), lastIndex);
	}
	const rawDrafts = Array.isArray(snapshot.drafts) ? snapshot.drafts : [];
	const drafts = questions.map((question, i) => restoreDraft(question, rawDrafts[i]));
	const phase =
		snapshot.phase === "choose" || snapshot.phase === "note" || snapshot.phase === "other"
			? snapshot.phase
			: "choose";
	let noteOptionIndex: number | undefined;
	if (
		phase === "note" &&
		typeof snapshot.noteOptionIndex === "number" &&
		Number.isInteger(snapshot.noteOptionIndex) &&
		snapshot.noteOptionIndex >= 0 &&
		snapshot.noteOptionIndex < questions[index].options.length
	) {
		noteOptionIndex = snapshot.noteOptionIndex;
	}
	const effectivePhase = phase === "note" && noteOptionIndex === undefined ? "choose" : phase;
	const rawEditor = typeof snapshot.editorDraft === "string" ? snapshot.editorDraft : "";
	const editorDraft =
		codePointLength(rawEditor) > MAX_INPUT_POINTS
			? Array.from(rawEditor).slice(0, MAX_INPUT_POINTS).join("")
			: rawEditor;
	const answers: Array<AnswerItem | undefined> = questions.map(() => undefined);
	if (Array.isArray(snapshot.answers)) {
		for (let i = 0; i < questions.length; i++) {
			answers[i] = restoreAnswer(questions[i], snapshot.answers[i]);
		}
	}
	return {
		questions,
		index,
		drafts,
		phase: effectivePhase,
		noteOptionIndex: effectivePhase === "note" ? noteOptionIndex : undefined,
		editorDraft,
		answers,
		error: undefined,
		settled: undefined,
	};
}
