import type { AnswerItem, AskDetails, NormalizedQuestion } from "./types.ts";

export function toAnswerJson(answers: AnswerItem[]): string {
	return JSON.stringify({ answers });
}

export interface ToolTextResult {
	content: Array<{ type: "text"; text: string }>;
	details: AskDetails;
	isError?: boolean;
}

export function successResult(questions: NormalizedQuestion[], answers: AnswerItem[]): ToolTextResult {
	return {
		content: [{ type: "text", text: toAnswerJson(answers) }],
		details: { questions, answers, cancelled: false },
	};
}

export function errorResult(code: string, message: string, details: AskDetails): ToolTextResult {
	return {
		isError: true,
		content: [{ type: "text", text: `Error: ${code}: ${message}` }],
		details,
	};
}

/**
 * Collect non-blank notes for selected option labels (in the given order).
 * 0 notes -> undefined; 1 note -> raw note; >1 -> "label: note" lines joined
 * by newline.
 */
export function serializeMultiNote(selected: string[], notes: Record<string, string>): string | undefined {
	const parts: string[] = [];
	for (const label of selected) {
		const note = notes[label];
		if (typeof note === "string" && note.trim() !== "") {
			parts.push(`${label}: ${note}`);
		}
	}
	if (parts.length === 0) return undefined;
	if (parts.length === 1) {
		// Single note: return the raw note without repeating the label.
		return notes[
			selected.find((label) => {
				const note = notes[label];
				return typeof note === "string" && note.trim() !== "";
			})!
		];
	}
	return parts.join("\n");
}
