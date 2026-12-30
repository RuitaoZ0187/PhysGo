export interface OptionInput {
	label: string;
	description?: string;
}

export interface QuestionInput {
	id: string;
	question: string;
	header?: string;
	options?: OptionInput[];
	multi_select?: boolean;
}

export interface NormalizedOption {
	label: string;
	description?: string;
}

export interface NormalizedQuestion {
	id: string;
	question: string;
	header?: string;
	options: NormalizedOption[];
	multiSelect: boolean;
}

export interface AnswerItem {
	id: string;
	selected: string[];
	note?: string;
	custom?: string;
}

export interface QuestionDraft {
	selected: string[];
	notes: Record<string, string>;
	custom: string;
	focusIndex: number;
}

export interface QuestionDraftSnapshot {
	index: number;
	drafts: QuestionDraft[];
	phase: "choose" | "note" | "other";
	noteOptionIndex?: number;
	editorDraft: string;
	/** Answers already submitted for earlier questions (before a defer). */
	answers?: Array<AnswerItem | undefined>;
}

export type AskErrorReason = "invalid" | "no-ui" | "cancel" | "abort" | "timeout" | "session" | "deferred" | "error";

export interface AskDetails {
	questions: NormalizedQuestion[];
	answers: AnswerItem[];
	cancelled: boolean;
	reason?: AskErrorReason;
	deferred?: true;
}

export type AskOutcome =
	| { kind: "answers"; answers: AnswerItem[] }
	| {
			kind: "deferred";
			draft: QuestionDraftSnapshot;
			/** Earlier submitted answers; the current draft is never a confirmed answer. */
			answers: AnswerItem[];
			message?: string;
	  }
	| {
			kind: "cancelled";
			reason: "cancel" | "abort" | "timeout" | "session" | "dispose" | "error";
			answers: AnswerItem[];
			message?: string;
	  }
	| { kind: "no-ui"; reason: "no-ui" };
