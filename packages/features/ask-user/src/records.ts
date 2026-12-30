// Structured ask-user records persisted as session branch custom entries.
// Merging is field-wise per recordId so later writers (feature terminal state,
// UI broker draft updates) override only the fields they supply.

import type { SessionBranchEntry } from "@physgo/contracts";
import type { AnswerItem, NormalizedOption, NormalizedQuestion } from "./types.ts";

export const ASK_USER_RECORD_CUSTOM_TYPE = "ask-user-state";

export const ASK_USER_RECORD_STATUSES = ["pending", "answered", "deferred", "cancelled", "error", "revoked"] as const;
export type AskUserRecordStatus = (typeof ASK_USER_RECORD_STATUSES)[number];

export interface AskUserRecord {
	readonly recordId: string;
	/** Session that owns this question record; fork/clone sessions filter parent records by it. */
	readonly sessionId?: string;
	readonly requestId: string;
	readonly toolCallId: string;
	readonly source: string;
	readonly questions: readonly NormalizedQuestion[];
	readonly status: AskUserRecordStatus;
	readonly answers?: readonly AnswerItem[];
	readonly reason?: string;
	/** Optional draft snapshot (e.g. supplied by a UI broker on defer). */
	readonly draft?: unknown;
	readonly createdAt: string;
	readonly updatedAt: string;
}

export interface AskUserRecordsSummary {
	readonly records: readonly AskUserRecord[];
	readonly counts: Readonly<Record<AskUserRecordStatus, number>>;
	readonly pending: readonly AskUserRecord[];
	readonly deferred: readonly AskUserRecord[];
	readonly answered: readonly AskUserRecord[];
	readonly cancelled: readonly AskUserRecord[];
	readonly revoked: readonly AskUserRecord[];
	readonly error: readonly AskUserRecord[];
}

const STATUS_SET = new Set<string>(ASK_USER_RECORD_STATUSES);
const REVOKED_REASONS = new Set(["session", "dispose", "expired", "revoked"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneValue<T>(value: T): T {
	if (Array.isArray(value)) return value.map((item) => cloneValue(item)) as T;
	if (isRecord(value)) {
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) out[key] = cloneValue(item);
		return out as T;
	}
	return value;
}

function parseQuestion(raw: unknown): NormalizedQuestion | undefined {
	if (!isRecord(raw)) return undefined;
	if (typeof raw.id !== "string" || raw.id.trim() === "") return undefined;
	if (typeof raw.question !== "string" || raw.question.trim() === "") return undefined;
	if (raw.header !== undefined && typeof raw.header !== "string") return undefined;
	if (!Array.isArray(raw.options)) return undefined;
	const options: NormalizedOption[] = [];
	for (const option of raw.options) {
		if (!isRecord(option) || typeof option.label !== "string" || option.label.trim() === "") return undefined;
		if (option.description !== undefined && typeof option.description !== "string") return undefined;
		options.push({
			label: option.label,
			...(option.description === undefined ? {} : { description: option.description }),
		});
	}
	if (typeof raw.multiSelect !== "boolean") return undefined;
	return {
		id: raw.id,
		question: raw.question,
		...(raw.header === undefined ? {} : { header: raw.header }),
		options,
		multiSelect: raw.multiSelect,
	};
}

function parseQuestions(raw: unknown): NormalizedQuestion[] | undefined {
	if (!Array.isArray(raw) || raw.length === 0) return undefined;
	const questions: NormalizedQuestion[] = [];
	const ids = new Set<string>();
	for (const item of raw) {
		const question = parseQuestion(item);
		if (!question || ids.has(question.id)) return undefined;
		ids.add(question.id);
		questions.push(question);
	}
	return questions;
}

function parseAnswers(raw: unknown): AnswerItem[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const answers: AnswerItem[] = [];
	for (const item of raw) {
		if (!isRecord(item) || typeof item.id !== "string") return undefined;
		if (!Array.isArray(item.selected) || item.selected.some((value) => typeof value !== "string")) {
			return undefined;
		}
		if (item.note !== undefined && typeof item.note !== "string") return undefined;
		if (item.custom !== undefined && typeof item.custom !== "string") return undefined;
		answers.push({
			id: item.id,
			selected: [...(item.selected as string[])],
			...(item.note === undefined ? {} : { note: item.note as string }),
			...(item.custom === undefined ? {} : { custom: item.custom as string }),
		});
	}
	return answers;
}

interface MutableRecord {
	recordId: string;
	sessionId?: string;
	requestId?: string;
	toolCallId?: string;
	source?: string;
	questions?: NormalizedQuestion[];
	status?: AskUserRecordStatus;
	answers?: AnswerItem[];
	reason?: string;
	draft?: unknown;
	createdAt?: string;
	updatedAt?: string;
}

function applyRecordUpdate(target: MutableRecord, raw: Record<string, unknown>): boolean {
	if (raw.sessionId !== undefined) {
		if (typeof raw.sessionId !== "string" || raw.sessionId.trim() === "") return false;
		target.sessionId = raw.sessionId;
	}
	if (raw.requestId !== undefined) {
		if (typeof raw.requestId !== "string" || raw.requestId.trim() === "") return false;
		target.requestId = raw.requestId;
	}
	if (raw.toolCallId !== undefined) {
		if (typeof raw.toolCallId !== "string") return false;
		target.toolCallId = raw.toolCallId;
	}
	if (raw.source !== undefined) {
		if (typeof raw.source !== "string" || raw.source.trim() === "") return false;
		target.source = raw.source;
	}
	if (raw.questions !== undefined) {
		const questions = parseQuestions(raw.questions);
		if (!questions) return false;
		target.questions = questions;
	}
	const revokedLocked =
		target.status === "revoked" ||
		(target.status === "cancelled" &&
			typeof target.reason === "string" &&
			REVOKED_REASONS.has(target.reason.trim().toLowerCase()));
	if (raw.status !== undefined) {
		if (typeof raw.status !== "string" || !STATUS_SET.has(raw.status)) return false;
		if (!revokedLocked || raw.status === "revoked") target.status = raw.status as AskUserRecordStatus;
	}
	if (raw.answers !== undefined) {
		const answers = parseAnswers(raw.answers);
		if (!answers) return false;
		if (!revokedLocked) target.answers = answers;
	}
	if (raw.reason !== undefined) {
		if (typeof raw.reason !== "string") return false;
		if (!revokedLocked) target.reason = raw.reason;
	}
	if (raw.draft !== undefined) {
		if (typeof raw.draft === "function" || typeof raw.draft === "symbol") return false;
		target.draft = cloneValue(raw.draft);
	}
	if (raw.createdAt !== undefined) {
		if (typeof raw.createdAt !== "string" || raw.createdAt.trim() === "") return false;
		target.createdAt = raw.createdAt;
	}
	if (raw.updatedAt !== undefined) {
		if (typeof raw.updatedAt !== "string" || raw.updatedAt.trim() === "") return false;
		target.updatedAt = raw.updatedAt;
	}
	return true;
}

function buildRecord(target: MutableRecord): AskUserRecord | undefined {
	if (
		!target.requestId ||
		target.toolCallId === undefined ||
		!target.source ||
		!target.questions ||
		!target.status ||
		!target.createdAt ||
		!target.updatedAt
	) {
		return undefined;
	}
	return {
		recordId: target.recordId,
		...(target.sessionId === undefined ? {} : { sessionId: target.sessionId }),
		requestId: target.requestId,
		toolCallId: target.toolCallId,
		source: target.source,
		questions: target.questions.map((question) => ({
			...question,
			...(question.header === undefined ? {} : { header: question.header }),
			options: question.options.map((option) => ({
				...option,
				...(option.description === undefined ? {} : { description: option.description }),
			})),
		})),
		status: target.status,
		...(target.answers === undefined
			? {}
			: { answers: target.answers.map((answer) => ({ ...answer, selected: [...answer.selected] })) }),
		...(target.reason === undefined ? {} : { reason: target.reason }),
		...(target.draft === undefined ? {} : { draft: cloneValue(target.draft) }),
		createdAt: target.createdAt,
		updatedAt: target.updatedAt,
	};
}

/**
 * Reconstruct the latest ask-user record per recordId from branch custom entries.
 * Later entries merge field-wise over earlier entries of the same recordId.
 * Invalid entries are ignored. Legacy records without sessionId are retained
 * (sessionId undefined) so callers can filter by sessionId.
 */
export function reconstructAskUserRecords(branch: readonly SessionBranchEntry[] | undefined | null): AskUserRecord[] {
	if (!Array.isArray(branch)) return [];
	const byId = new Map<string, MutableRecord>();
	for (const entry of branch) {
		if (!entry || entry.type !== "custom" || entry.customType !== ASK_USER_RECORD_CUSTOM_TYPE) continue;
		if (!isRecord(entry.data)) continue;
		const raw = entry.data;
		const recordId = raw.recordId;
		if (typeof recordId !== "string" || recordId.trim() === "") continue;
		const existing = byId.get(recordId);
		const target: MutableRecord = existing
			? {
					...existing,
					questions: existing.questions?.map((question) => ({
						...question,
						options: question.options.map((option) => ({ ...option })),
					})),
					answers: existing.answers?.map((answer) => ({ ...answer, selected: [...answer.selected] })),
				}
			: { recordId };
		if (!applyRecordUpdate(target, raw)) continue;
		const built = buildRecord(target);
		if (!built) continue;
		// Mutability is internal only; the map stores a plain mutable copy source for later merges.
		byId.set(recordId, {
			recordId: built.recordId,
			...(built.sessionId === undefined ? {} : { sessionId: built.sessionId }),
			requestId: built.requestId,
			toolCallId: built.toolCallId,
			source: built.source,
			questions: built.questions.map((question) => ({
				...question,
				options: question.options.map((option) => ({ ...option })),
			})),
			status: built.status,
			...(built.answers === undefined
				? {}
				: { answers: built.answers.map((answer) => ({ ...answer, selected: [...answer.selected] })) }),
			...(built.reason === undefined ? {} : { reason: built.reason }),
			...(built.draft === undefined ? {} : { draft: cloneValue(built.draft) }),
			createdAt: built.createdAt,
			updatedAt: built.updatedAt,
		});
	}
	return [...byId.values()].map((target) => buildRecord(target)!).filter(Boolean);
}

export function effectiveAskUserRecordStatus(record: Pick<AskUserRecord, "status" | "reason">): AskUserRecordStatus {
	if (record.status === "revoked") return "revoked";
	if (record.status === "cancelled" && typeof record.reason === "string") {
		if (REVOKED_REASONS.has(record.reason.trim().toLowerCase())) return "revoked";
	}
	return record.status;
}

export function summarizeAskUserRecords(
	branch: readonly SessionBranchEntry[] | undefined | null,
): AskUserRecordsSummary {
	const records = reconstructAskUserRecords(branch);
	const counts: Record<AskUserRecordStatus, number> = {
		pending: 0,
		answered: 0,
		deferred: 0,
		cancelled: 0,
		error: 0,
		revoked: 0,
	};
	const groups: Record<AskUserRecordStatus, AskUserRecord[]> = {
		pending: [],
		answered: [],
		deferred: [],
		cancelled: [],
		error: [],
		revoked: [],
	};
	for (const record of records) {
		const status = effectiveAskUserRecordStatus(record);
		counts[status] += 1;
		groups[status].push(record);
	}
	return {
		records,
		counts,
		pending: groups.pending,
		deferred: groups.deferred,
		answered: groups.answered,
		cancelled: groups.cancelled,
		revoked: groups.revoked,
		error: groups.error,
	};
}
