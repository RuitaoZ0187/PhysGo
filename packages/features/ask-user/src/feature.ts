// Headless ask-user feature: normalized structured questions over the host
// question port; no UI means unavailable/cancel/abort/timeout fail closed.
// Human waits have no default countdown; manual-wait ports never time out.

import type {
	Feature,
	FeatureContext,
	QuestionPort,
	QuestionRequest,
	SessionPort,
	ToolRegistration,
	ToolResult,
} from "@physgo/contracts";
import { errorResult, successResult } from "./format.ts";
import { ASK_USER_RECORD_CUSTOM_TYPE, type AskUserRecord, type AskUserRecordStatus } from "./records.ts";
import { ASK_USER_QUESTION_DESCRIPTION, ASK_USER_QUESTION_PARAMETERS, ASK_USER_QUESTION_TOOL_NAME } from "./schema.ts";
import { codePointLength } from "./text.ts";
import type { AnswerItem, AskDetails, AskErrorReason, NormalizedQuestion } from "./types.ts";
import { normalizeQuestions } from "./validate.ts";

export const ASK_USER_FEATURE_ID = "ask-user";

export interface AskUserFeatureOptions {
	/** Optional total timeout for a question batch; absent means wait without countdown. */
	readonly timeoutMs?: number;
	/** Host-assigned origin label (main / role alias), default "main", max 120 characters. */
	readonly source?: string;
}

export interface AskUserFeature extends Feature {}

type RecordSession =
	| {
			readonly id?: string;
			readonly appendCustomEntry?: SessionPort["appendCustomEntry"];
	  }
	| undefined;

const MAX_SOURCE_POINTS = 120;
const BLOCKED_QUESTION_POINTS = 80;
const SESSION_CANCEL_REASONS = new Set(["session", "dispose", "expired", "revoked"]);

function detailsFor(questions: NormalizedQuestion[], answers: AnswerItem[], reason?: AskErrorReason): AskDetails {
	const deferred = reason === "deferred";
	return {
		questions,
		answers,
		cancelled: reason !== undefined && !deferred,
		...(reason === undefined ? {} : { reason }),
		...(deferred ? { deferred: true as const } : {}),
	};
}

function parseAnswers(raw: unknown, questions: NormalizedQuestion[]): AnswerItem[] | undefined {
	if (!Array.isArray(raw) || raw.length !== questions.length) return undefined;
	const byId = new Map(questions.map((question) => [question.id, question]));
	const seen = new Set<string>();
	const parsed: AnswerItem[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
		const record = item as Record<string, unknown>;
		const id = record.id;
		if (typeof id !== "string" || !byId.has(id) || seen.has(id)) return undefined;
		seen.add(id);
		const question = byId.get(id)!;
		if (!Array.isArray(record.selected) || record.selected.some((value) => typeof value !== "string"))
			return undefined;
		const selected = [...(record.selected as string[])];
		if (new Set(selected).size !== selected.length) return undefined;
		const optionLabels = new Set(question.options.map((option) => option.label));
		if (selected.some((label) => !optionLabels.has(label))) return undefined;
		if (!question.multiSelect && selected.length > 1) return undefined;
		if (record.note !== undefined && typeof record.note !== "string") return undefined;
		if (record.custom !== undefined && typeof record.custom !== "string") return undefined;
		if (
			!question.multiSelect &&
			typeof record.custom === "string" &&
			record.custom.trim() !== "" &&
			selected.length > 0
		) {
			return undefined;
		}
		parsed.push({
			id,
			selected,
			...(record.note === undefined ? {} : { note: record.note as string }),
			...(record.custom === undefined ? {} : { custom: record.custom as string }),
		});
	}
	if (seen.size !== questions.length) return undefined;
	return questions.map((question) => parsed.find((answer) => answer.id === question.id)!);
}

function singleLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function truncatePoints(text: string, max: number): string {
	const points = Array.from(text);
	if (points.length <= max) return text;
	return `${points.slice(0, max).join("")}…`;
}

function describeBlockedQuestion(questions: NormalizedQuestion[]): string {
	const question = questions[0];
	if (!question) return "Blocked before the first question.";
	const header = question.header ? ` (${truncatePoints(singleLine(question.header), 80)})` : "";
	return `Blocked at question "${truncatePoints(singleLine(question.id), 80)}"${header}: ${truncatePoints(
		singleLine(question.question),
		BLOCKED_QUESTION_POINTS,
	)}`;
}

function cancelReason(raw: string | undefined): { reasonCode: "session" | "cancel"; recordReason: string } {
	const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
	if (SESSION_CANCEL_REASONS.has(normalized)) {
		return {
			reasonCode: "session",
			recordReason: normalized === "dispose" || normalized === "expired" ? "session" : normalized,
		};
	}
	return { reasonCode: "cancel", recordReason: "cancel" };
}

function cloneQuestions(questions: NormalizedQuestion[]): NormalizedQuestion[] {
	return questions.map((question) => ({
		...question,
		...(question.header === undefined ? {} : { header: question.header }),
		options: question.options.map((option) => ({
			...option,
			...(option.description === undefined ? {} : { description: option.description }),
		})),
	}));
}

function createAskTool(
	timeoutMs: number | undefined,
	source: string,
	questionPort: QuestionPort | undefined,
	session: RecordSession,
): ToolRegistration {
	return {
		name: ASK_USER_QUESTION_TOOL_NAME,
		label: "Ask user",
		description: ASK_USER_QUESTION_DESCRIPTION,
		promptSnippet: "Ask the user for decisions or missing information.",
		parameters: ASK_USER_QUESTION_PARAMETERS,
		executionMode: "sequential",
		async execute(executionContext, input): Promise<ToolResult> {
			const normalized = normalizeQuestions(input);
			if (!normalized.questions) {
				return errorResult(
					"ASK_INVALID_PARAMS",
					normalized.error ?? "invalid questions",
					detailsFor([], [], "invalid"),
				);
			}
			const questions = normalized.questions;
			const toolCallId = executionContext.toolCallId;
			const requestId = `ask:${toolCallId}`.slice(0, 200);
			const recordId = `${toolCallId}:${requestId}`;
			const sessionId = typeof session?.id === "string" ? session.id : "";
			const createdAt = new Date().toISOString();
			const recordBase = {
				recordId,
				sessionId,
				requestId,
				toolCallId,
				source,
				questions: cloneQuestions(questions),
				createdAt,
			};
			const appendRecord = (record: AskUserRecord): void => {
				try {
					if (!session || typeof session.appendCustomEntry !== "function") return;
					session.appendCustomEntry(ASK_USER_RECORD_CUSTOM_TYPE, record);
				} catch {
					// Recording is best-effort and must never block or alter question safety.
				}
			};
			const finishRecord = (
				status: AskUserRecordStatus,
				extra: { answers?: AnswerItem[]; reason?: string } = {},
			): void => {
				appendRecord({
					...recordBase,
					status,
					...(extra.answers === undefined ? {} : { answers: extra.answers }),
					...(extra.reason === undefined ? {} : { reason: extra.reason }),
					updatedAt: new Date().toISOString(),
				});
			};
			appendRecord({ ...recordBase, status: "pending", updatedAt: createdAt });

			if (executionContext.signal?.aborted) {
				finishRecord("cancelled", { reason: "abort" });
				return errorResult(
					"ASK_ABORTED",
					"Question was aborted before asking.",
					detailsFor(questions, [], "abort"),
				);
			}
			const blocked = describeBlockedQuestion(questions);
			if (!questionPort) {
				finishRecord("error", { reason: "no-ui" });
				return errorResult(
					"ASK_UNAVAILABLE",
					`No interactive question UI is available (fail-closed). ${blocked}`,
					detailsFor(questions, [], "no-ui"),
				);
			}
			const useTimer = timeoutMs !== undefined && questionPort.manualWait !== true;
			const request: QuestionRequest = {
				requestId,
				questions: questions.map((question) => ({
					id: question.id,
					question: question.question,
					...(question.header === undefined ? {} : { header: question.header }),
					options: question.options.map((option) => ({
						label: option.label,
						...(option.description === undefined ? {} : { description: option.description }),
					})),
					multiSelect: question.multiSelect,
				})),
				source,
				...(useTimer ? { timeoutMs } : {}),
			};
			let timer: ReturnType<typeof setTimeout> | undefined;
			let abortListener: (() => void) | undefined;
			const portController = new AbortController();
			if (executionContext.signal?.aborted) portController.abort();
			const onParentAbort = () => portController.abort();
			executionContext.signal?.addEventListener("abort", onParentAbort, { once: true });
			let settled = false;
			try {
				const askPromise = questionPort.ask(request, { signal: portController.signal });
				askPromise.catch(() => {});
				const timeoutPromise = new Promise<never>((_, reject) => {
					if (!useTimer) return;
					timer = setTimeout(() => {
						portController.abort();
						reject(new Error("timeout"));
					}, timeoutMs!);
				});
				timeoutPromise.catch(() => {});
				const abortPromise = new Promise<never>((_, reject) => {
					if (!executionContext.signal) return;
					if (executionContext.signal.aborted) {
						reject(new Error("abort"));
						return;
					}
					abortListener = () => reject(new Error("abort"));
					executionContext.signal.addEventListener("abort", abortListener, { once: true });
				});
				abortPromise.catch(() => {});
				const response = await Promise.race([askPromise, timeoutPromise, abortPromise]);
				if (!response || typeof response !== "object" || response.requestId !== request.requestId) {
					settled = true;
					finishRecord("error", { reason: "error" });
					return errorResult(
						"ASK_ERROR",
						"Question port returned no matching response.",
						detailsFor(questions, [], "error"),
					);
				}
				if (response.status === "answered") {
					const answers = parseAnswers(response.answers, questions);
					if (!answers) {
						settled = true;
						finishRecord("error", { reason: "error" });
						return errorResult(
							"ASK_INVALID_RESPONSE",
							"Question port returned malformed answers (fail-closed).",
							detailsFor(questions, [], "error"),
						);
					}
					settled = true;
					finishRecord("answered", { answers });
					return successResult(questions, answers);
				}
				if (response.status === "deferred") {
					settled = true;
					finishRecord("deferred", { reason: "deferred" });
					const reasonSuffix = response.reason ? ` (${response.reason})` : "";
					return errorResult(
						"ASK_DEFERRED",
						`No answer was submitted; the question was saved as pending for later. ${blocked}${reasonSuffix}`,
						detailsFor(questions, [], "deferred"),
					);
				}
				let reasonCode: AskErrorReason = "error";
				let recordStatus: AskUserRecordStatus = "error";
				let recordReason = "error";
				if (response.status === "cancelled") {
					const mapped = cancelReason(response.reason);
					reasonCode = mapped.reasonCode;
					recordStatus = "cancelled";
					recordReason = mapped.recordReason;
				} else if (response.status === "timeout") {
					reasonCode = "timeout";
					recordStatus = "cancelled";
					recordReason = "timeout";
				} else if (response.status === "unavailable") {
					reasonCode = "no-ui";
					recordStatus = "error";
					recordReason = "no-ui";
				}
				settled = true;
				const answers = Array.isArray(response.answers) ? (parseAnswers(response.answers, questions) ?? []) : [];
				finishRecord(recordStatus, {
					...(answers.length === 0 ? {} : { answers }),
					reason: recordReason,
				});
				const baseMessage = response.reason ?? `Question request ${response.status} (fail-closed).`;
				const message = response.status === "unavailable" ? `${baseMessage} ${blocked}` : baseMessage;
				return errorResult(
					`ASK_${response.status.toUpperCase()}`,
					message,
					detailsFor(questions, answers, reasonCode),
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (message === "timeout") {
					if (!settled) {
						settled = true;
						finishRecord("cancelled", { reason: "timeout" });
					}
					return errorResult("ASK_TIMEOUT", "Question request timed out.", detailsFor(questions, [], "timeout"));
				}
				if (message === "abort" || executionContext.signal?.aborted) {
					if (!settled) {
						settled = true;
						finishRecord("cancelled", { reason: "abort" });
					}
					return errorResult("ASK_ABORTED", "Question request was aborted.", detailsFor(questions, [], "abort"));
				}
				if (!settled) {
					settled = true;
					finishRecord("error", { reason: "error" });
				}
				return errorResult("ASK_ERROR", `Question request failed: ${message}`, detailsFor(questions, [], "error"));
			} finally {
				if (timer !== undefined) clearTimeout(timer);
				if (abortListener !== undefined) {
					executionContext.signal?.removeEventListener("abort", abortListener);
				}
				executionContext.signal?.removeEventListener("abort", onParentAbort);
			}
		},
	};
}

function normalizeSource(raw: string | undefined): string {
	if (raw !== undefined && typeof raw !== "string") throw new Error("invalid ask-user source");
	const source = (raw ?? "main").trim();
	if (source.length === 0 || codePointLength(source) > MAX_SOURCE_POINTS) {
		throw new Error("invalid ask-user source");
	}
	return source;
}

export function createAskUserFeature(options: AskUserFeatureOptions = {}): AskUserFeature {
	const timeoutMs = options.timeoutMs;
	if (timeoutMs !== undefined && (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
		throw new Error("invalid ask-user timeoutMs");
	}
	const source = normalizeSource(options.source);
	return {
		id: ASK_USER_FEATURE_ID,
		register(context: FeatureContext): void {
			const session = (context as Partial<FeatureContext>).session as unknown as RecordSession;
			context.tools.register(createAskTool(timeoutMs, source, context.questions, session));
		},
	};
}
