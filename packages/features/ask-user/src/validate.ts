import { codePointLength, MAX_INPUT_POINTS } from "./text.ts";
import type { NormalizedOption, NormalizedQuestion } from "./types.ts";

export const LIMITS = {
	maxQuestions: 20,
	maxOptions: 20,
	maxModelTextPoints: 8000,
	maxInputPoints: MAX_INPUT_POINTS,
} as const;

export const OTHER_ROW_LABEL = "Other (custom answer)";

export interface NormalizeResult {
	questions?: NormalizedQuestion[];
	error?: string;
}

/** Normalize line endings: CRLF -> LF, lone CR dropped. */
export function normalizeLineEndings(value: string): string {
	return value.replace(/\r\n/g, "\n").replace(/\r/g, "");
}

function checkText(value: string, field: string): string | undefined {
	if (codePointLength(value) > LIMITS.maxModelTextPoints) {
		return `${field} exceeds ${LIMITS.maxModelTextPoints} characters`;
	}
	return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const TOP_LEVEL_KEYS = new Set(["questions"]);
const QUESTION_KEYS = new Set(["id", "question", "header", "options", "multi_select"]);
const OPTION_KEYS = new Set(["label", "description"]);

function unknownKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): string[] {
	return Object.keys(record).filter((key) => !allowed.has(key));
}

export function normalizeQuestions(raw: unknown): NormalizeResult {
	if (!isRecord(raw)) return { error: "params must be an object" };
	const topUnknown = unknownKeys(raw, TOP_LEVEL_KEYS);
	if (topUnknown.length > 0) return { error: `params has unknown field(s): ${topUnknown.join(", ")}` };
	const rawQuestions = raw.questions;
	if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
		return { error: "questions must be a non-empty array" };
	}
	if (rawQuestions.length > LIMITS.maxQuestions) {
		return { error: `too many questions (max ${LIMITS.maxQuestions})` };
	}

	const questions: NormalizedQuestion[] = [];
	const seenIds = new Set<string>();

	for (let qi = 0; qi < rawQuestions.length; qi++) {
		const rawQ = rawQuestions[qi];
		const qLabel = `questions[${qi}]`;
		if (!isRecord(rawQ)) return { error: `${qLabel} must be an object` };
		const qUnknown = unknownKeys(rawQ, QUESTION_KEYS);
		if (qUnknown.length > 0) return { error: `${qLabel} has unknown field(s): ${qUnknown.join(", ")}` };

		if (typeof rawQ.id !== "string") return { error: `${qLabel}.id must be a string` };
		const id = normalizeLineEndings(rawQ.id).trim();
		if (id.length === 0) return { error: `${qLabel}.id must be non-empty` };
		if (seenIds.has(id)) return { error: `duplicate question id "${id}"` };
		const idErr = checkText(id, `${qLabel}.id`);
		if (idErr) return { error: idErr };
		seenIds.add(id);

		if (typeof rawQ.question !== "string") {
			return { error: `${qLabel}.question must be a string` };
		}
		const questionText = normalizeLineEndings(rawQ.question);
		if (questionText.trim().length === 0) {
			return { error: `${qLabel}.question must be non-empty` };
		}
		const qErr = checkText(questionText, `${qLabel}.question`);
		if (qErr) return { error: qErr };

		let header: string | undefined;
		if (rawQ.header !== undefined) {
			if (typeof rawQ.header !== "string") {
				return { error: `${qLabel}.header must be a string` };
			}
			const normalizedHeader = normalizeLineEndings(rawQ.header);
			const hErr = checkText(normalizedHeader, `${qLabel}.header`);
			if (hErr) return { error: hErr };
			if (normalizedHeader.trim().length > 0) header = normalizedHeader;
		}

		const rawOptions = rawQ.options;
		if (rawOptions !== undefined && !Array.isArray(rawOptions)) {
			return { error: `${qLabel}.options must be an array` };
		}
		const optionInputs = (rawOptions ?? []) as unknown[];
		if (optionInputs.length > LIMITS.maxOptions) {
			return { error: `${qLabel} has too many options (max ${LIMITS.maxOptions})` };
		}

		const options: NormalizedOption[] = [];
		const seenLabels = new Set<string>();
		for (let oi = 0; oi < optionInputs.length; oi++) {
			const rawO = optionInputs[oi];
			const oLabel = `${qLabel}.options[${oi}]`;
			if (!isRecord(rawO)) return { error: `${oLabel} must be an object` };
			const oUnknown = unknownKeys(rawO, OPTION_KEYS);
			if (oUnknown.length > 0) return { error: `${oLabel} has unknown field(s): ${oUnknown.join(", ")}` };
			if (typeof rawO.label !== "string") {
				return { error: `${oLabel}.label must be a string` };
			}
			const label = normalizeLineEndings(rawO.label).trim();
			if (label.length === 0) return { error: `${oLabel}.label must be non-empty` };
			const lErr = checkText(label, `${oLabel}.label`);
			if (lErr) return { error: lErr };
			if (label === OTHER_ROW_LABEL) {
				return {
					error: `${oLabel}.label "${OTHER_ROW_LABEL}" is reserved for the automatic Other row`,
				};
			}
			if (seenLabels.has(label)) {
				return { error: `${qLabel} has duplicate option label "${label}"` };
			}
			seenLabels.add(label);

			let description: string | undefined;
			if (rawO.description !== undefined) {
				if (typeof rawO.description !== "string") {
					return { error: `${oLabel}.description must be a string` };
				}
				const normalizedDesc = normalizeLineEndings(rawO.description);
				const dErr = checkText(normalizedDesc, `${oLabel}.description`);
				if (dErr) return { error: dErr };
				if (normalizedDesc.trim().length > 0) description = normalizedDesc;
			}

			options.push(description !== undefined ? { label, description } : { label });
		}

		if (rawQ.multi_select !== undefined && typeof rawQ.multi_select !== "boolean") {
			return { error: `${qLabel}.multi_select must be a boolean` };
		}
		const multiSelect = rawQ.multi_select === true;
		const normalized: NormalizedQuestion = {
			id,
			question: questionText,
			...(header !== undefined ? { header } : {}),
			options,
			multiSelect,
		};
		questions.push(normalized);
	}

	return { questions };
}
