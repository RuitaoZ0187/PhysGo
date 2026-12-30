/**
 * Shared pure choice-dialog state machine.
 *
 * No Pi, policy, approval, or config imports here: this module is reusable by
 * future question dialogs (arbitrary options + automatic Other).
 *
 * Fixed permission semantics are mapped by the caller, not here:
 * - choose phase: Enter on an ordinary option settles {type:"option"}.
 * - Tab on any option opens the note editor (or custom input for Other).
 * - Other settles {type:"other", text} only with non-blank text; it never
 *   produces an option/approval result.
 * - Empty Other / Escape on choose or Other -> cancelled.
 * - timeout/abort -> cancelled.
 */

export type ChoiceOptionKind = "approve" | "deny" | "other" | "option";

export interface ChoiceOption {
	id: string;
	label: string;
	kind: ChoiceOptionKind;
	description?: string;
	/** True for Other: choosing/confirming opens the custom text input. */
	opensCustomInput?: boolean;
}

export interface ChoiceRequest {
	title: string;
	message: string;
	options: ChoiceOption[];
	allowNotes: boolean;
	timeoutMs?: number;
	blockedKind?: "permission" | "question";
}

export type ChoiceOutcome =
	| { type: "option"; optionId: string; note?: string }
	| { type: "other"; text: string }
	| {
			type: "cancelled";
			reason: "cancel" | "timeout" | "abort" | "error" | "no-ui";
	  };

export type ChoiceEvent =
	| { type: "move"; delta: number }
	| { type: "tab" }
	| { type: "enter" }
	| { type: "escape" }
	| { type: "input"; text: string }
	| { type: "backspace" }
	| { type: "submit" }
	| { type: "timeout" }
	| { type: "abort" };

export interface ChoiceState {
	phase: "choose" | "note" | "other";
	focusIndex: number;
	noteOptionId?: string;
	draft: string;
	notes: Record<string, string>;
	settled?: ChoiceOutcome;
	/** The option roster and note capability this state was created against. */
	options: ChoiceOption[];
	allowNotes: boolean;
}

function cloneState(state: ChoiceState, patch: Partial<ChoiceState> = {}): ChoiceState {
	return {
		...state,
		noteOptionId: patch.noteOptionId ?? state.noteOptionId,
		draft: patch.draft ?? state.draft,
		notes: patch.notes ? { ...patch.notes } : { ...state.notes },
		settled: patch.settled ?? state.settled,
		...patch,
	};
}

export function createChoiceState(request: Pick<ChoiceRequest, "options" | "allowNotes">): ChoiceState {
	return {
		phase: "choose",
		focusIndex: 0,
		draft: "",
		notes: {},
		options: request.options.map((o) => ({ ...o })),
		allowNotes: request.allowNotes,
	};
}

export const initialChoiceState = createChoiceState;

function settle(state: ChoiceState, outcome: ChoiceOutcome): ChoiceState {
	return { ...cloneState(state), settled: outcome };
}

function currentOption(state: ChoiceState): ChoiceOption | undefined {
	if (state.options.length === 0) return undefined;
	const index = ((state.focusIndex % state.options.length) + state.options.length) % state.options.length;
	return state.options[index];
}

function isOtherOption(option: ChoiceOption): boolean {
	return option.opensCustomInput === true || option.kind === "other";
}

function backspace(text: string): string {
	const chars = Array.from(text);
	chars.pop();
	return chars.join("");
}

/** Pure reducer. Returns the next state; a settled state is never re-settled. */
export function reduceChoice(state: ChoiceState, event: ChoiceEvent): ChoiceState {
	if (state.settled) return state;
	if (event.type === "timeout") return settle(state, { type: "cancelled", reason: "timeout" });
	if (event.type === "abort") return settle(state, { type: "cancelled", reason: "abort" });

	const option = currentOption(state);

	switch (state.phase) {
		case "choose": {
			switch (event.type) {
				case "move": {
					if (state.options.length === 0) return state;
					const next =
						(((state.focusIndex + event.delta) % state.options.length) + state.options.length) %
						state.options.length;
					return cloneState(state, { focusIndex: next });
				}
				case "tab": {
					if (!option) return state;
					if (isOtherOption(option)) {
						return cloneState(state, {
							phase: "other",
							noteOptionId: option.id,
							draft: state.notes[option.id] ?? "",
						});
					}
					if (!state.allowNotes) return state;
					return cloneState(state, {
						phase: "note",
						noteOptionId: option.id,
						draft: state.notes[option.id] ?? "",
					});
				}
				case "enter":
				case "submit": {
					if (!option) return settle(state, { type: "cancelled", reason: "cancel" });
					if (isOtherOption(option)) {
						return cloneState(state, {
							phase: "other",
							noteOptionId: option.id,
							draft: state.notes[option.id] ?? "",
						});
					}
					return settle(state, { type: "option", optionId: option.id });
				}
				case "escape":
					return settle(state, { type: "cancelled", reason: "cancel" });
				case "input": {
					// Direct typing while the Other row is focused starts its text editor; it never approves.
					if (!option || !isOtherOption(option)) return state;
					return cloneState(state, {
						phase: "other",
						noteOptionId: option.id,
						draft: (state.notes[option.id] ?? "") + event.text,
					});
				}
				case "backspace":
					// Typing in choose phase does not approve; dialog adapter maps
					// numeric/letter keys to move events on ordinary options.
					return state;
				default:
					return state;
			}
		}
		case "note": {
			switch (event.type) {
				case "enter":
				case "submit": {
					const optionId = state.noteOptionId ?? option?.id;
					if (!optionId) return settle(state, { type: "cancelled", reason: "cancel" });
					const notes = { ...state.notes, [optionId]: state.draft };
					const outcome: ChoiceOutcome =
						state.draft.length > 0
							? { type: "option", optionId, note: state.draft }
							: { type: "option", optionId };
					return { ...cloneState(state, { notes }), settled: outcome };
				}
				case "escape": {
					const optionId = state.noteOptionId ?? option?.id;
					const notes = optionId ? { ...state.notes, [optionId]: state.draft } : { ...state.notes };
					return cloneState(state, {
						phase: "choose",
						noteOptionId: undefined,
						draft: "",
						notes,
					});
				}
				case "input":
					return cloneState(state, { draft: state.draft + event.text });
				case "backspace":
					return cloneState(state, { draft: backspace(state.draft) });
				default:
					return state;
			}
		}
		case "other": {
			switch (event.type) {
				case "enter":
				case "submit": {
					if (state.draft.trim() !== "") {
						return settle(state, { type: "other", text: state.draft });
					}
					return settle(state, { type: "cancelled", reason: "cancel" });
				}
				case "escape":
					return settle(state, { type: "cancelled", reason: "cancel" });
				case "input":
					return cloneState(state, { draft: state.draft + event.text });
				case "backspace":
					return cloneState(state, { draft: backspace(state.draft) });
				default:
					return state;
			}
		}
	}
}
