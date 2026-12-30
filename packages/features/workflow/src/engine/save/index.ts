import { archivedResults } from "../archive/memory.ts";
import { activeReceiptKey } from "../recovery.ts";
import {
	appendMerge,
	lastMerge,
	type MergeReceipt,
	normalizeMerge,
	requireMerge,
	startReview,
	stateVersion,
} from "../save-work/merge.ts";
import { mergeNativeState } from "../save-work/state.ts";
// Ordinary save (P0 apply op `save`): lightweight state/content updates,
// handoff pointer and optional living-doc/guide edits. It never performs
// close/acceptance or archive.

import { createHash } from "node:crypto";
import { join } from "node:path";
import {
	type ClockPort,
	type ConfirmBinding,
	type WorkflowActor,
	WorkflowOperationError,
	type WorkflowResult,
} from "../contracts/ports.ts";
import type { PgStateV1, WorkflowNode } from "../contracts/state.ts";
import { PG_STATE_LIMITS } from "../contracts/state.ts";
import { existsSync, lstatSync, readFileSync } from "../files.ts";

import { appendGuideContent, LIVING_DOC_PATHS, previewLivingDocUpdate, readLivingDoc } from "../living-docs/index.ts";

import { type FileWriteSpec, finishApplyWithState, type PreviewBase } from "../op-helpers.ts";

import { findNode } from "../phase/index.ts";

import { lookupReference } from "../references/index.ts";
import {
	defaultReferenceNotesContent,
	mergeReferenceNotes,
	normalizeReferenceNoteContent,
	normalizeReferenceNoteSection,
	type ReferenceNoteSection,
} from "../references/notes.ts";

import { failFromError, okCommitted, okRead } from "../result.ts";

import {
	mergeSaveWorkContext,
	normalizeSaveWorkRecord,
	SAVE_WORK_OPEN_STATUSES,
	type SaveWorkRecordInput,
} from "../save-work/index.ts";
import {
	appendRecentActivity,
	computeDigest,
	createDefaultClock,
	loadStateOrThrow,
	withUpdatedAt,
} from "../state/owner.ts";
import { validatePgStateV1 } from "../state/validate.ts";
import {
	readManagedStateMarkdown,
	renderStateMarkdown,
	STATE_DOC_PATH,
	STATE_DOC_START,
	upsertStateMarkdown,
	wrapStateMarkdown,
} from "../state-doc/index.ts";

import { resolvePathInsideRoot, resolveStoragePaths, type StoragePaths } from "../storage/index.ts";

export interface SaveHandoffInput {
	readonly note?: string;
	readonly nextAction?: string;
	readonly resumePointer?: string;
}

export interface SaveLivingDocInput {
	readonly relativePath: string;
	readonly sectionId?: string;
	readonly body?: string;
	readonly fullContent?: string;
}

export interface SaveGuideInput {
	readonly name: string;
	readonly note: string;
}

export interface SaveSynthesisInput {
	readonly method?: { readonly summary: string; readonly refs?: readonly string[] };
	readonly code?: { readonly summary: string; readonly refs?: readonly string[] };
	readonly data?: { readonly summary: string; readonly refs?: readonly string[] };
	readonly limitsAndOpen?: readonly { readonly summary: string; readonly refs?: readonly string[] }[];
	readonly negativeResults?: readonly { readonly summary: string; readonly refs?: readonly string[] }[];
}

export interface SaveTodoInput {
	readonly id?: string;
	readonly phaseId?: string;
	readonly text: string;
	readonly status: "open" | "doing" | "done";
}

export interface SaveContextEntryInput {
	readonly kind?: "progress" | "handoff" | "note";
	readonly summary: string;
	readonly refs?: readonly string[];
}

export interface SaveReferenceNoteInput {
	readonly key: string;
	readonly section: string;
	readonly content: string;
	readonly expectedExistingHash?: string;
}

export interface SaveInput {
	readonly merge?: unknown;
	readonly projectRoot: string;
	readonly phaseId?: string;
	readonly planId?: string;
	readonly oneLine?: string;
	readonly keyResult?: string;
	readonly nextStep?: string;
	readonly focusPhaseId?: string;
	readonly focus?: { readonly phaseId?: string; readonly planId?: string; readonly todoId?: string } | null;
	readonly contextEntry?: SaveContextEntryInput;
	readonly todos?: readonly SaveTodoInput[];
	readonly synthesis?: SaveSynthesisInput;
	readonly methodSummary?: string;
	readonly codeSummary?: string;
	readonly dataSummary?: string;
	readonly addLimit?: { readonly summary: string; readonly refs?: readonly string[] };
	readonly addNegative?: { readonly summary: string; readonly refs?: readonly string[] };
	readonly handoff?: SaveHandoffInput;
	readonly livingDoc?: SaveLivingDocInput;
	readonly guide?: SaveGuideInput;
	/** Explicit Save Work receipts (decisions, subagent/background work, late rebuttals, withdrawals). */
	readonly records?: readonly SaveWorkRecordInput[];
	/** Append reading notes into references/<key>/notes.md W04 sections. */
	readonly referenceNotes?: readonly SaveReferenceNoteInput[];
	/** Explicit local Git commit scope paths (host commits after state/files commit). */
	readonly files?: readonly string[];
	/** Optional local Git commit message. */
	readonly message?: string;
}

export interface SavePreview extends PreviewBase {
	readonly mergeReceipt?: MergeReceipt;
	readonly reviewSummary?: string[];
	readonly phaseId: string | null;
	readonly changed: boolean;
	readonly changedSections: readonly string[];
	readonly handoff: Record<string, unknown> | null;
	readonly upcomingState: PgStateV1;
	readonly fileWrites: readonly FileWriteSpec[];
	readonly saveWork?: {
		readonly appended: readonly string[];
		readonly changed: readonly string[];
		readonly skipped: readonly string[];
		readonly receipts: number;
	};
}

export interface SaveApplyResult {
	readonly mergeReceipt?: MergeReceipt;
	readonly phaseId: string | null;
	readonly stateHash: string;
	readonly changed: boolean;
	readonly changedSections: readonly string[];
	readonly writtenPaths: readonly string[];
	readonly backupRef?: string;
	readonly saveWork?: {
		readonly appended: readonly string[];
		readonly changed: readonly string[];
		readonly skipped: readonly string[];
		readonly receipts: number;
	};
}

function hashText(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function textField(value: unknown, name: string, max: number): string {
	if (typeof value !== "string") throw new WorkflowOperationError("INVALID_INPUT", `${name} must be a string`);
	if (value.includes("\u0000")) throw new WorkflowOperationError("INVALID_INPUT", `${name} contains NUL`);
	if (value.trim().length === 0) throw new WorkflowOperationError("INVALID_INPUT", `${name} must be non-empty`);
	if (value.length > max) throw new WorkflowOperationError("INVALID_INPUT", `${name} exceeds ${max} chars`);
	return value.trim();
}

function validateStateOrThrow(state: PgStateV1): void {
	const validation = validatePgStateV1(state);
	if (!validation.ok) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "save candidate failed validation", {
			errors: validation.errors,
		});
	}
}

function existingDocHash(paths: StoragePaths, relativePath: string): string | null {
	try {
		const content = readLivingDoc(paths, relativePath);
		return content.length > 0 ? `sha256:${hashText(content)}` : null;
	} catch {
		return null;
	}
}

function normalizeGuideName(name: unknown): string {
	if (typeof name !== "string" || name.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "guide.topic is required");
	}
	const base = name.trim().endsWith(".md") ? name.trim() : `${name.trim()}.md`;
	if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\.md$/.test(base)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"guide.topic must be a safe ASCII filename [a-zA-Z0-9][a-zA-Z0-9_-]{0,63} (saved as guides/<topic>.md)",
		);
	}
	return base;
}

function readProjectDocument(paths: StoragePaths, relativePath: string): string {
	const resolved = resolvePathInsideRoot(paths.projectRoot, relativePath, { allowMissing: true, forWrite: true });
	if (!existsSync(resolved.absolutePath)) return "";
	const stat = lstatSync(resolved.absolutePath);
	if (stat.isSymbolicLink() || !stat.isFile()) {
		throw new WorkflowOperationError("PATH_DENIED", `document must be a regular file: ${relativePath}`);
	}
	return readFileSync(resolved.absolutePath, "utf8");
}

function saveWorkDecisionPrefix(id: string): string {
	return `[save-work ${id}]`;
}

function recordScopePhase(
	record: SaveWorkRecordInput,
	targetPhaseId: string | null,
	state: PgStateV1,
): string | undefined {
	const phaseId = record.phaseId ?? targetPhaseId ?? undefined;
	if (phaseId !== undefined && !findNode(state, phaseId)) {
		throw new WorkflowOperationError("NOT_FOUND", `save-work record phase not found: ${phaseId}`);
	}
	return phaseId;
}

function reconcileDecisionRecord(
	state: PgStateV1,
	record: SaveWorkRecordInput,
	scopePhase: string | undefined,
): PgStateV1 {
	const prefix = saveWorkDecisionPrefix(record.id);
	const active = ["completed", "resolved", "adopted"].includes(record.status);
	const decisions = [...state.currentSynthesis.activeDecisions];
	const matches = (decision: (typeof decisions)[number]) =>
		decision.nodeId === scopePhase &&
		(decision.summary.startsWith(prefix) ||
			decision.summary.startsWith("[Discuss " + record.id + "]") ||
			decision.refs.some((ref) => ref.endsWith("/" + record.id + "-DISCUSS.md")) ||
			(decision.id === record.id && !decision.summary.startsWith("[save-work ")));
	const matchingIndex = decisions.findIndex(matches);
	if (active) {
		const summary = `${prefix} ${record.summary}`.slice(0, PG_STATE_LIMITS.synthesisNoteLength);
		if (matchingIndex >= 0) {
			const existing = decisions[matchingIndex]!;
			decisions[matchingIndex] = {
				...existing,
				...(scopePhase === undefined ? {} : { nodeId: scopePhase }),
				summary,
			};
			return {
				...state,
				currentSynthesis: { ...state.currentSynthesis, activeDecisions: decisions },
			};
		}
		let id: string;
		if (
			/^D[1-9][0-9]*$/.test(record.id) &&
			!decisions.some(
				(decision) =>
					decision.id === record.id &&
					(scopePhase === undefined || decision.nodeId === scopePhase || decision.nodeId === undefined),
			)
		) {
			id = record.id;
		} else {
			const max = decisions.reduce((current, decision) => {
				const match = /^D([1-9][0-9]*)$/.exec(decision.id);
				return match ? Math.max(current, Number(match[1])) : current;
			}, 0);
			id = `D${max + 1}`;
		}
		if (decisions.length >= PG_STATE_LIMITS.activeDecisions) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`activeDecisions limit reached (${PG_STATE_LIMITS.activeDecisions}); withdraw or consolidate decisions before adding more`,
			);
		}
		decisions.push({
			id,
			...(scopePhase === undefined ? {} : { nodeId: scopePhase }),
			summary,
			refs: [],
		});
		return {
			...state,
			currentSynthesis: { ...state.currentSynthesis, activeDecisions: decisions },
		};
	}
	const matchingRefs = new Set([
		record.id,
		`decision:${record.id}`,
		`discussion:${record.id}`,
		...(record.refs ?? []),
	]);
	const remaining = decisions.filter(
		(decision) =>
			decision.nodeId !== scopePhase || (!matches(decision) && !decision.refs.some((ref) => matchingRefs.has(ref))),
	);
	if (remaining.length === decisions.length) return state;
	return {
		...state,
		currentSynthesis: { ...state.currentSynthesis, activeDecisions: remaining },
	};
}

function resultTargetsForRecord(
	record: SaveWorkRecordInput,
	scopePhase: string | undefined,
): readonly { readonly nodeId: string; readonly resultId: string }[] {
	const targets: { nodeId: string; resultId: string }[] = [];
	const add = (nodeId: string | undefined, resultId: string) => {
		if (!nodeId) return;
		if (targets.some((item) => item.nodeId === nodeId && item.resultId === resultId)) return;
		targets.push({ nodeId, resultId });
	};
	if (scopePhase && /^R[1-9][0-9]*$/.test(record.id)) add(scopePhase, record.id);
	for (const ref of record.refs ?? []) {
		const match = /^(?:(\d{2}(?:\.\d+)?):)?(R[1-9][0-9]*)$/.exec(ref.trim());
		if (match) add(match[1] ?? scopePhase, match[2]!);
	}
	return targets;
}

function reconcileResultRecord(
	state: PgStateV1,
	record: SaveWorkRecordInput,
	scopePhase: string | undefined,
): PgStateV1 {
	const targets = resultTargetsForRecord(record, scopePhase).filter((target) => {
		const node = findNode(state, target.nodeId);
		return node?.results.some((result) => result.id === target.resultId) === true;
	});
	if (targets.length === 0) return state;
	const selected = [...state.currentSynthesis.selectedResults];
	if (!["adopted", "withdrawn", "rejected"].includes(record.status)) return state;
	if (record.status === "adopted") {
		for (const target of targets) {
			if (selected.some((item) => item.nodeId === target.nodeId && item.resultId === target.resultId)) continue;
			if (selected.length >= PG_STATE_LIMITS.selectedResults) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					`selectedResults limit reached (${PG_STATE_LIMITS.selectedResults}); deselect a result before adding more`,
				);
			}
			selected.push({ nodeId: target.nodeId, resultId: target.resultId });
		}
	} else {
		const filtered = selected.filter(
			(item) => !targets.some((target) => target.nodeId === item.nodeId && target.resultId === item.resultId),
		);
		const nodes = state.workflow.nodes.map((node) => {
			if (
				!targets.some(
					(target) =>
						target.nodeId === node.id &&
						selected.some((item) => item.nodeId === node.id && item.resultId === target.resultId),
				)
			)
				return node;
			const { keyResult: _prior, ...keyInfo } = node.keyInfo;
			return { ...node, keyInfo };
		});
		const negativeResults = state.currentSynthesis.negativeResults.filter(
			(note) =>
				!targets.some(
					(target) =>
						target.nodeId === note.nodeId &&
						note.refs?.some((ref) => ref === target.resultId || ref.endsWith("/" + target.resultId + ".json")),
				),
		);
		return {
			...state,
			workflow: { ...state.workflow, nodes },
			currentSynthesis: { ...state.currentSynthesis, selectedResults: filtered, negativeResults },
		};
	}
	return {
		...state,
		currentSynthesis: { ...state.currentSynthesis, selectedResults: selected },
	};
}

function applySaveWorkRecordsToState(
	state: PgStateV1,
	records: readonly SaveWorkRecordInput[],
	targetPhaseId: string | null,
): PgStateV1 {
	if (records.length === 0) return state;
	let next = state;
	let nextQuestionNumber =
		next.openQuestions.reduce((max, item) => {
			const match = /^Q([1-9][0-9]*)$/.exec(item.id);
			return match ? Math.max(max, Number(match[1])) : max;
		}, 0) + 1;
	for (const record of records) {
		const scopePhase = recordScopePhase(record, targetPhaseId, next);
		const prefix = saveWorkDecisionPrefix(record.id);
		const text = `${prefix} ${record.status}: ${record.summary}`.slice(0, PG_STATE_LIMITS.questionTextLength);
		const open = SAVE_WORK_OPEN_STATUSES.has(record.status);
		const existingIndex = next.openQuestions.findIndex(
			(item) =>
				item.text.startsWith(prefix) &&
				((record.kind !== "decision" && record.kind !== "result") || item.nodeId === scopePhase),
		);
		if (open) {
			if (existingIndex >= 0) {
				next = {
					...next,
					openQuestions: next.openQuestions.map((item, index) =>
						index === existingIndex
							? {
									...item,
									...(scopePhase ? { nodeId: scopePhase } : {}),
									text,
									status: "open",
								}
							: item,
					),
				};
			} else {
				while (next.openQuestions.some((item) => item.id === `Q${nextQuestionNumber}`)) nextQuestionNumber += 1;
				const questions = [...next.openQuestions];
				if (questions.length >= PG_STATE_LIMITS.openQuestions) {
					const resolved = questions.findIndex((q) => q.status === "resolved");
					if (resolved < 0)
						throw new WorkflowOperationError(
							"CONFLICT",
							"openQuestions limit reached. Resolve outstanding questions before saving new items.",
						);
					questions.splice(resolved, 1);
				}
				questions.push({
					id: `Q${nextQuestionNumber}`,
					...(scopePhase ? { nodeId: scopePhase } : {}),
					text,
					status: "open" as const,
				});
				nextQuestionNumber += 1;
				next = { ...next, openQuestions: questions };
			}
		} else if (existingIndex >= 0) {
			next = {
				...next,
				openQuestions: next.openQuestions.map((item, index) =>
					index === existingIndex
						? {
								...item,
								text,
								status: "resolved",
							}
						: item,
				),
			};
		}
		if (record.kind === "decision") {
			next = reconcileDecisionRecord(next, record, scopePhase);
		} else if (record.kind === "result") {
			next = reconcileResultRecord(next, record, scopePhase);
		}
	}
	return next;
}

function appendSaveWorkActivity(
	state: PgStateV1,
	records: readonly SaveWorkRecordInput[],
	now: string,
	targetPhaseId: string | null,
): PgStateV1 {
	let next = state;
	for (const record of records) {
		const phaseId = record.phaseId ?? targetPhaseId ?? undefined;
		next = appendRecentActivity(
			next,
			{
				...(phaseId ? { nodeId: phaseId } : {}),
				kind: record.status === "completed" ? "verify" : "note",
				summary: `save-work ${record.kind} ${record.id} [${record.status}]: ${record.summary}`.slice(0, 300),
			},
			now,
		);
	}
	return next;
}

function buildPreview(input: SaveInput, paths: StoragePaths, clock: ClockPort, receiptKey?: string): SavePreview {
	const loaded = loadStateOrThrow(paths);
	const baseStateHash = loaded.stateHash;
	const review = input.merge === undefined ? undefined : startReview(normalizeMerge(input.merge), loaded.state);
	if (review) {
		const targets = new Set(review.merge.changes.map((c) => c.section));
		requireMerge(
			!(
				(targets.has("todos") && input.todos) ||
				(targets.has("negative") && (input.addNegative || input.synthesis?.negativeResults)) ||
				input.livingDoc?.relativePath === "CONTEXT.md"
			),
			"Consolidate overlapping changes in merge.",
		);
	}
	const now = clock.now();
	let nextState = loaded.state;
	const changedSections: string[] = [];
	const fileWrites: FileWriteSpec[] = [];
	let targetPhaseId: string | null = input.phaseId ?? null;
	if (input.phaseId !== undefined) {
		const targetNode = findNode(nextState, input.phaseId);
		if (!targetNode) {
			throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${input.phaseId}`);
		}
		if (targetNode.status === "archived") {
			throw new WorkflowOperationError(
				"CONFLICT",
				`phase ${input.phaseId} is archived (read-only); restore the archive package before saving`,
			);
		}
		targetPhaseId = input.phaseId;
	}
	if (input.planId !== undefined) {
		if (typeof input.planId !== "string" || input.planId.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "planId must be a non-empty string");
		}
		const planTargetId = input.phaseId ?? nextState.focus?.nodeId;
		const planTargetNode = planTargetId !== undefined ? findNode(nextState, planTargetId) : undefined;
		if (!planTargetNode || planTargetNode.keyInfo.currentPlan !== input.planId) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`save.planId ${input.planId} does not match the target phase current plan`,
				{ currentPlan: planTargetNode?.keyInfo.currentPlan ?? null },
			);
		}
	}
	const nodeFieldRequested =
		input.oneLine !== undefined || input.keyResult !== undefined || input.nextStep !== undefined;
	if (nodeFieldRequested) {
		const targetNodeId = input.phaseId ?? nextState.focus?.nodeId;
		if (targetNodeId === undefined) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"oneLine/keyResult/nextStep require phaseId or an existing focus",
			);
		}
		const node = findNode(nextState, targetNodeId);
		if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${targetNodeId}`);
		if (node.status === "archived") {
			throw new WorkflowOperationError(
				"CONFLICT",
				`phase ${targetNodeId} is archived (read-only); restore the archive package before saving`,
			);
		}
		const updatedNode: WorkflowNode = {
			...node,
			...(input.oneLine !== undefined
				? { oneLine: textField(input.oneLine, "oneLine", PG_STATE_LIMITS.oneLineLength) }
				: {}),
			keyInfo: {
				...node.keyInfo,
				...(input.keyResult !== undefined ? { keyResult: textField(input.keyResult, "keyResult", 600) } : {}),
				...(input.nextStep !== undefined ? { nextStep: textField(input.nextStep, "nextStep", 600) } : {}),
			},
		};
		nextState = {
			...nextState,
			workflow: {
				...nextState.workflow,
				nodes: nextState.workflow.nodes.map((item) => (item.id === node.id ? updatedNode : item)),
			},
		};
		targetPhaseId = targetPhaseId ?? node.id;
		changedSections.push(`phase:${node.id}`);
	}
	if (input.focus === null) {
		nextState = { ...nextState, focus: null };
		changedSections.push("focus");
	} else if (input.focus !== undefined) {
		if (typeof input.focus !== "object")
			throw new WorkflowOperationError("INVALID_INPUT", "focus must be an object or null");
		const focusPhase = input.focus.phaseId ?? input.focusPhaseId;
		if (focusPhase !== undefined) {
			const node = findNode(nextState, focusPhase);
			if (!node) throw new WorkflowOperationError("NOT_FOUND", `focus phase not found: ${focusPhase}`);
			if (node.status === "archived") {
				throw new WorkflowOperationError("CONFLICT", `cannot focus archived phase ${focusPhase}`);
			}
			nextState = {
				...nextState,
				focus: {
					nodeId: node.id,
					...(input.focus.todoId !== undefined
						? { todoId: textField(input.focus.todoId, "focus.todoId", 32) }
						: {}),
				},
			};
			targetPhaseId = targetPhaseId ?? node.id;
			changedSections.push("focus");
		}
	} else if (input.focusPhaseId !== undefined) {
		if (typeof input.focusPhaseId !== "string")
			throw new WorkflowOperationError("INVALID_INPUT", "focusPhaseId must be a string");
		const node = findNode(nextState, input.focusPhaseId);
		if (!node) throw new WorkflowOperationError("NOT_FOUND", `focus phase not found: ${input.focusPhaseId}`);
		if (node.status === "archived") {
			throw new WorkflowOperationError("CONFLICT", `cannot focus archived phase ${input.focusPhaseId}`);
		}
		nextState = { ...nextState, focus: { nodeId: node.id } };
		targetPhaseId = targetPhaseId ?? node.id;
		changedSections.push("focus");
	}
	const synthFields = ["methodSummary", "codeSummary", "dataSummary"] as const;
	for (const field of synthFields) {
		const value = input[field];
		if (value === undefined) continue;
		const section = field === "methodSummary" ? "method" : field === "codeSummary" ? "code" : "data";
		const summary = textField(value, field, PG_STATE_LIMITS.synthesisSectionLength);
		nextState = {
			...nextState,
			currentSynthesis: {
				...nextState.currentSynthesis,
				[section]: { ...nextState.currentSynthesis[section], summary },
			},
		};
		changedSections.push(`synthesis.${section}`);
	}
	if (input.synthesis !== undefined) {
		if (typeof input.synthesis !== "object" || input.synthesis === null) {
			throw new WorkflowOperationError("INVALID_INPUT", "synthesis must be an object");
		}
		for (const section of ["method", "code", "data"] as const) {
			const value = input.synthesis[section];
			if (value === undefined) continue;
			const summary = textField(
				value.summary,
				`synthesis.${section}.summary`,
				PG_STATE_LIMITS.synthesisSectionLength,
			);
			const refs = (value.refs ?? []).slice(0, 32).map((item) => String(item).slice(0, 500));
			nextState = {
				...nextState,
				currentSynthesis: {
					...nextState.currentSynthesis,
					[section]: { summary, refs },
				},
			};
			changedSections.push(`synthesis.${section}`);
		}
		const limitItems = [...(input.synthesis.limitsAndOpen ?? [])];
		const negativeItems = [...(input.synthesis.negativeResults ?? [])];
		if (limitItems.length > 0) {
			const additions = limitItems.map((item) => ({
				summary: textField(item.summary, "synthesis.limitsAndOpen.summary", PG_STATE_LIMITS.synthesisNoteLength),
				...(targetPhaseId ? { nodeId: targetPhaseId } : {}),
				refs: (item.refs ?? []).slice(0, 16).map((ref) => String(ref).slice(0, 500)),
			}));
			nextState = {
				...nextState,
				currentSynthesis: {
					...nextState.currentSynthesis,
					limitsAndOpen: [...nextState.currentSynthesis.limitsAndOpen, ...additions].slice(
						-PG_STATE_LIMITS.limitsAndOpen,
					),
				},
			};
			changedSections.push("synthesis.limitsAndOpen");
		}
		if (negativeItems.length > 0) {
			const additions = negativeItems.map((item) => ({
				summary: textField(item.summary, "synthesis.negativeResults.summary", PG_STATE_LIMITS.synthesisNoteLength),
				...(targetPhaseId ? { nodeId: targetPhaseId } : {}),
				refs: (item.refs ?? []).slice(0, 16).map((ref) => String(ref).slice(0, 500)),
			}));
			nextState = {
				...nextState,
				currentSynthesis: {
					...nextState.currentSynthesis,
					negativeResults: [...nextState.currentSynthesis.negativeResults, ...additions].slice(
						-PG_STATE_LIMITS.negativeResults,
					),
				},
			};
			changedSections.push("synthesis.negativeResults");
		}
	}
	if (input.addLimit !== undefined) {
		const summary = textField(input.addLimit.summary, "addLimit.summary", PG_STATE_LIMITS.synthesisNoteLength);
		const refs = (input.addLimit.refs ?? []).slice(0, 16).map((item) => String(item).slice(0, 500));
		const limits = [
			...nextState.currentSynthesis.limitsAndOpen,
			{ summary, ...(targetPhaseId ? { nodeId: targetPhaseId } : {}), refs },
		];
		nextState = {
			...nextState,
			currentSynthesis: {
				...nextState.currentSynthesis,
				limitsAndOpen: limits.slice(-PG_STATE_LIMITS.limitsAndOpen),
			},
		};
		changedSections.push("synthesis.limitsAndOpen");
	}
	if (input.addNegative !== undefined) {
		const summary = textField(input.addNegative.summary, "addNegative.summary", PG_STATE_LIMITS.synthesisNoteLength);
		const refs = (input.addNegative.refs ?? []).slice(0, 16).map((item) => String(item).slice(0, 500));
		const negative = [
			...nextState.currentSynthesis.negativeResults,
			{ summary, ...(targetPhaseId ? { nodeId: targetPhaseId } : {}), refs },
		];
		nextState = {
			...nextState,
			currentSynthesis: {
				...nextState.currentSynthesis,
				negativeResults: negative.slice(-PG_STATE_LIMITS.negativeResults),
			},
		};
		changedSections.push("synthesis.negativeResults");
	}
	if (input.todos !== undefined) {
		if (!Array.isArray(input.todos) || input.todos.length > PG_STATE_LIMITS.todos) {
			throw new WorkflowOperationError("INVALID_INPUT", "todos must be an array within state limits");
		}
		const nextTodos = [...nextState.todos];
		for (const todo of input.todos) {
			if (typeof todo !== "object" || todo === null)
				throw new WorkflowOperationError("INVALID_INPUT", "invalid todo entry");
			const text = textField(todo.text, "todo.text", PG_STATE_LIMITS.todoTextLength);
			if (todo.status !== "open" && todo.status !== "doing" && todo.status !== "done") {
				throw new WorkflowOperationError("INVALID_INPUT", "todo.status must be open|doing|done");
			}
			const phaseIdForTodo = todo.phaseId ?? input.phaseId ?? targetPhaseId ?? undefined;
			if (phaseIdForTodo !== undefined && !findNode(nextState, phaseIdForTodo)) {
				throw new WorkflowOperationError("NOT_FOUND", `todo phase not found: ${phaseIdForTodo}`);
			}
			if (todo.id !== undefined) {
				const existingIndex = nextTodos.findIndex((item) => item.id === todo.id);
				if (existingIndex >= 0) {
					nextTodos[existingIndex] = {
						id: todo.id,
						...(phaseIdForTodo ? { nodeId: phaseIdForTodo } : {}),
						text,
						status: todo.status,
					};
					continue;
				}
			}
			if (
				!todo.id &&
				nextTodos.some((row) => row.text === text && row.nodeId === phaseIdForTodo && row.status === todo.status)
			)
				continue;
			let nextNumber =
				nextTodos.reduce((max, item) => {
					const match = /^T([1-9][0-9]*)$/.exec(item.id);
					return match ? Math.max(max, Number(match[1])) : max;
				}, 0) + 1;
			let id = todo.id;
			if (id === undefined) {
				while (nextTodos.some((item) => item.id === `T${nextNumber}`)) nextNumber += 1;
				id = `T${nextNumber}`;
			}
			nextTodos.push({ id, ...(phaseIdForTodo ? { nodeId: phaseIdForTodo } : {}), text, status: todo.status });
		}
		nextState = { ...nextState, todos: nextTodos };
		changedSections.push("todos");
	}
	let handoff: Record<string, unknown> | null = null;
	if (input.handoff !== undefined) {
		if (typeof input.handoff !== "object" || input.handoff === null || Array.isArray(input.handoff)) {
			throw new WorkflowOperationError("INVALID_INPUT", "handoff must be an object");
		}
		const note = input.handoff.note !== undefined ? textField(input.handoff.note, "handoff.note", 2000) : undefined;
		const nextAction =
			input.handoff.nextAction !== undefined
				? textField(input.handoff.nextAction, "handoff.nextAction", 1000)
				: undefined;
		const resumePointer =
			input.handoff.resumePointer !== undefined
				? textField(input.handoff.resumePointer, "handoff.resumePointer", 500)
				: undefined;
		const focusNode = nextState.focus?.nodeId ? findNode(nextState, nextState.focus.nodeId) : null;
		handoff = {
			stoppedAt: now,
			...(focusNode ? { phaseId: focusNode.id, planId: focusNode.keyInfo.currentPlan ?? undefined } : {}),
			...(nextState.focus?.nodeId ? { focus: nextState.focus.nodeId } : {}),
			...(nextAction ? { nextAction } : {}),
			...(resumePointer ? { resumePointer } : {}),
			...(note ? { note } : {}),
		};
		changedSections.push("handoff");
	}
	let livingDocDigest: string | null = null;
	if (input.livingDoc !== undefined) {
		const docPreview = previewLivingDocUpdate(paths, input.livingDoc);
		if (!docPreview.ok) {
			throw new WorkflowOperationError(docPreview.error.code, docPreview.error.message);
		}
		if (docPreview.data.changed) {
			fileWrites.push({ relativePath: docPreview.data.relativePath, content: docPreview.data.nextContent });
			changedSections.push(`doc:${docPreview.data.relativePath}`);
		}
		livingDocDigest = docPreview.data.previewDigest;
	}
	let guideDigest: string | null = null;
	if (input.guide !== undefined) {
		const guideName = normalizeGuideName(input.guide.name);
		const note = textField(input.guide.note, "guide.note", 4000);
		const relativePath = `guides/${guideName}`;
		const existing = readLivingDoc(paths, relativePath);
		const nextContent = appendGuideContent(existing, note, now);
		fileWrites.push({ relativePath, content: nextContent });
		changedSections.push(`guide:${relativePath}`);
		guideDigest = `sha256:${hashText(canonicalGuideDigest(existing, note))}`;
	}
	let referenceNotesDigest: string | null = null;
	if (input.referenceNotes !== undefined) {
		if (!Array.isArray(input.referenceNotes) || input.referenceNotes.length > 50) {
			throw new WorkflowOperationError("INVALID_INPUT", "referenceNotes must be an array of at most 50 items");
		}
		const grouped = new Map<
			string,
			{
				readonly section: ReferenceNoteSection;
				readonly content: string;
				readonly expectedExistingHash?: string;
			}[]
		>();
		for (const [index, item] of input.referenceNotes.entries()) {
			if (typeof item !== "object" || item === null || Array.isArray(item)) {
				throw new WorkflowOperationError("INVALID_INPUT", `referenceNotes[${index}] must be an object`);
			}
			const rawItem = item as unknown as Record<string, unknown>;
			if (typeof rawItem.key !== "string" || rawItem.key.trim().length === 0) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					`referenceNotes[${index}].key must be a non-empty string`,
				);
			}
			const key = rawItem.key.trim();
			const section = normalizeReferenceNoteSection(rawItem.section, `referenceNotes[${index}].section`);
			const content = normalizeReferenceNoteContent(rawItem.content, `referenceNotes[${index}].content`);
			const expectedRaw = rawItem.expectedExistingHash;
			if (
				expectedRaw !== undefined &&
				(typeof expectedRaw !== "string" ||
					expectedRaw.length === 0 ||
					expectedRaw.length > 200 ||
					/[\u0000-\u001f\u007f]/.test(expectedRaw))
			) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					`referenceNotes[${index}].expectedExistingHash must be a non-empty string`,
				);
			}
			const list = grouped.get(key) ?? [];
			list.push({
				section,
				content,
				...(typeof expectedRaw === "string" ? { expectedExistingHash: expectedRaw } : {}),
			});
			grouped.set(key, list);
		}
		const noteDigests: {
			readonly key: string;
			readonly existingHash: string | null;
			readonly contentHash: string;
			readonly changed: boolean;
		}[] = [];
		for (const [key, updates] of grouped) {
			const lookup = lookupReference(paths, { key }, { includeContents: true });
			if (!lookup.ok) {
				throw new WorkflowOperationError(lookup.error.code, lookup.error.message, lookup.error.details);
			}
			if (!lookup.data.found || lookup.data.bibEntry === null || lookup.data.entry === null) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					`referenceNotes references an unknown reference key: ${key}`,
					{ key },
				);
			}
			const entry = lookup.data.entry;
			const existingNotes = lookup.data.entry.notes ?? null;
			const merged = mergeReferenceNotes({
				existing: existingNotes,
				updates,
				defaultContent: defaultReferenceNotesContent(entry),
				acceptedExistingHashes: [entry.existingHash],
			});
			if (merged.changed) {
				fileWrites.push({ relativePath: `references/${key}/notes.md`, content: merged.content });
				changedSections.push(`referenceNotes:${key}`);
			}
			noteDigests.push({
				key,
				existingHash: merged.existingHash,
				contentHash: merged.contentHash,
				changed: merged.changed,
			});
		}
		referenceNotesDigest = `sha256:${hashText(
			JSON.stringify({ updates: input.referenceNotes, results: noteDigests }),
		)}`;
	}
	let contextSummary: string | null = null;
	if (input.contextEntry !== undefined) {
		if (typeof input.contextEntry !== "object" || input.contextEntry === null) {
			throw new WorkflowOperationError("INVALID_INPUT", "contextEntry must be an object");
		}
		if (input.contextEntry.kind !== undefined && !["progress", "handoff", "note"].includes(input.contextEntry.kind)) {
			throw new WorkflowOperationError("INVALID_INPUT", "contextEntry.kind must be progress|handoff|note");
		}
		contextSummary = textField(input.contextEntry.summary, "contextEntry.summary", 500);
		changedSections.push(`contextEntry:${input.contextEntry.kind ?? "note"}`);
	}
	let saveWork: SavePreview["saveWork"] | undefined;
	if (input.records !== undefined) {
		if (!Array.isArray(input.records) || input.records.length > 200) {
			throw new WorkflowOperationError("INVALID_INPUT", "records must be an array of at most 200 items");
		}
		let normalizedRecords: SaveWorkRecordInput[];
		try {
			normalizedRecords = input.records.map((record) => normalizeSaveWorkRecord(record, now));
		} catch (error) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`invalid save-work record: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const existingContext = readProjectDocument(paths, LIVING_DOC_PATHS.context);
		normalizedRecords = normalizedRecords.map((record) => {
			if (record.kind !== "decision" && record.kind !== "result") return record;
			let phaseId = record.phaseId ?? targetPhaseId;
			if (!phaseId && /^[DR][1-9][0-9]*$/.test(record.id)) {
				const nodes = nextState.workflow.nodes;
				if (nodes.length > 1)
					throw new WorkflowOperationError(
						"CONFLICT",
						"Specify phaseId for " + record.id + " in a multi-phase project.",
					);
				phaseId = nodes[0]?.id ?? null;
			}
			if (phaseId && findNode(nextState, phaseId)?.status === "archived")
				throw new WorkflowOperationError("CONFLICT", "Archived phase is read-only: " + phaseId);
			return phaseId ? { ...record, phaseId } : record;
		});
		const merged = mergeSaveWorkContext(existingContext, normalizedRecords, now);
		if (merged.errors.length > 0) {
			throw new WorkflowOperationError("SCHEMA_INVALID", "CONTEXT.md contains invalid save-work markers", {
				errors: merged.errors.slice(0, 20),
			});
		}
		const newly = [...merged.appended, ...merged.changed.map((item) => item.record)];
		const beforeReconcile = computeDigest({
			openQuestions: nextState.openQuestions,
			activeDecisions: nextState.currentSynthesis.activeDecisions,
			selectedResults: nextState.currentSynthesis.selectedResults,
		});
		nextState = applySaveWorkRecordsToState(nextState, newly, targetPhaseId);
		const afterReconcile = computeDigest({
			openQuestions: nextState.openQuestions,
			activeDecisions: nextState.currentSynthesis.activeDecisions,
			selectedResults: nextState.currentSynthesis.selectedResults,
		});
		const reconciled = beforeReconcile !== afterReconcile;
		if (newly.length > 0) {
			nextState = appendSaveWorkActivity(nextState, newly, now, targetPhaseId);
			fileWrites.push({ relativePath: LIVING_DOC_PATHS.context, content: merged.content });
			changedSections.push(`saveWork:${newly.map((record) => record.id).join(",")}`);
		} else if (reconciled) {
			changedSections.push(`saveWorkReconcile:${normalizedRecords.map((record) => record.id).join(",")}`);
		}
		saveWork = {
			appended: merged.appended.map((record) => record.id),
			changed: merged.changed.map((item) => item.record.id),
			skipped: merged.skipped.map((record) => record.id),
			receipts: merged.receipts.length,
		};
	}
	if (review) {
		const source = readProjectDocument(paths, LIVING_DOC_PATHS.context);
		const draft = fileWrites.find((f) => f.relativePath === LIVING_DOC_PATHS.context)?.content ?? source;
		const updated = mergeNativeState(nextState, review, now, draft);
		nextState = updated.state;
		if (updated.context !== draft) {
			const idx = fileWrites.findIndex((f) => f.relativePath === LIVING_DOC_PATHS.context);
			if (idx >= 0) fileWrites.splice(idx, 1);
			fileWrites.push({ relativePath: LIVING_DOC_PATHS.context, content: updated.context });
		}
		requireMerge(
			review.merge.changes.length || changedSections.length,
			"No changes. Review the private no-change option.",
		);
		changedSections.push("merge:" + review.merge.id);
	}
	const renderedStateDoc = renderStateMarkdown(nextState);
	const existingStateDoc = readProjectDocument(paths, STATE_DOC_PATH);
	const archived = archivedResults(existingStateDoc);
	for (const n of nextState.workflow.nodes)
		for (const result of n.results)
			requireMerge(
				!archived.has(n.id + ":" + result.id),
				"Archived result ID. Review the record history before saving.",
			);
	const previousBlock = readManagedStateMarkdown(existingStateDoc);
	if (
		previousBlock !== null &&
		// A formal Discuss can advance state.json between saves. A matching
		// generated block is safe to refresh even when the current state differs.
		!existingStateDoc.startsWith(
			wrapStateMarkdown(previousBlock).trimEnd(),
			existingStateDoc.indexOf(STATE_DOC_START),
		) &&
		previousBlock !== renderStateMarkdown(loaded.state) &&
		previousBlock !== renderedStateDoc
	) {
		throw new WorkflowOperationError(
			"CONFLICT",
			"STATE.md managed text differs from the current state. Review the differences and preserve handwritten notes outside the managed block before saving.",
		);
	}
	const nextStateDoc = upsertStateMarkdown(existingStateDoc, renderedStateDoc);
	if (nextStateDoc !== existingStateDoc) {
		fileWrites.push({ relativePath: STATE_DOC_PATH, content: nextStateDoc });
		const managed = previousBlock;
		const preservedOutside =
			existingStateDoc.trim().length > 0 &&
			(managed === null ||
				nextStateDoc.replace(/<!-- wf:state-doc:start -->[\s\S]*?<!-- wf:state-doc:end -->/, "").trim() !== "");
		changedSections.push(preservedOutside ? "stateDoc:managed+preserved" : "stateDoc");
	}
	if (changedSections.length === 0) {
		if (input.records === undefined && input.referenceNotes === undefined) {
			throw new WorkflowOperationError("INVALID_INPUT", "save has no changes");
		}
		// A repeated Save Work with identical receipts is a valid no-op; the host may
		// still retry a previously failed local Git commit for the same scope.
		const docHashes = {
			roadmap: existingDocHash(paths, LIVING_DOC_PATHS.roadmap),
			context: existingDocHash(paths, LIVING_DOC_PATHS.context),
			stateDoc: existingDocHash(paths, STATE_DOC_PATH),
		};
		const noopDigest = computeDigest({
			op: "save",
			baseStateHash,
			records: input.records,
			referenceNotes: referenceNotesDigest,
			files: input.files ?? null,
			message: input.message ?? null,
			docHashes,
			noop: true,
		});
		return {
			phaseId: targetPhaseId,
			changed: false,
			changedSections: [],
			handoff: null,
			previewDigest: noopDigest,
			baseStateHash,
			summary: input.records === undefined ? "save work (reference notes unchanged)" : "save work (no new records)",
			upcomingState: loaded.state,
			fileWrites: [],
			saveWork,
		};
	}
	const summaryText = `save work (${changedSections.join(", ")})`;
	const activitySummary =
		contextSummary ??
		(handoff?.nextAction ? `${summaryText}: ${String(handoff.nextAction).slice(0, 200)}` : summaryText);
	nextState = appendRecentActivity(
		nextState,
		{
			...(targetPhaseId ? { nodeId: targetPhaseId } : {}),
			kind: input.contextEntry?.kind === "note" ? "note" : "work",
			summary: activitySummary.slice(0, 300),
		},
		now,
	);
	nextState = withUpdatedAt(nextState, now);
	validateStateOrThrow(nextState);
	const docHashes = {
		roadmap: existingDocHash(paths, LIVING_DOC_PATHS.roadmap),
		context: existingDocHash(paths, LIVING_DOC_PATHS.context),
		stateDoc: existingDocHash(paths, STATE_DOC_PATH),
	};
	let mergeReceipt: MergeReceipt | undefined;
	if (review) {
		const path = LIVING_DOC_PATHS.context;
		const idx = fileWrites.findIndex((f) => f.relativePath === path);
		const merged = appendMerge(
			idx >= 0 ? fileWrites[idx].content : readProjectDocument(paths, path),
			review,
			nextState,
			receiptKey,
		);
		if (idx >= 0) fileWrites.splice(idx, 1);
		fileWrites.push({ relativePath: path, content: merged.content });
		mergeReceipt = merged.receipt;
	}
	const previewDigest = computeDigest({
		op: "save",
		...(review ? { merge: review.merge } : {}),
		baseStateHash,
		phaseId: input.phaseId ?? null,
		oneLine: input.oneLine ?? null,
		keyResult: input.keyResult ?? null,
		nextStep: input.nextStep ?? null,
		focusPhaseId: input.focusPhaseId ?? null,
		focus: input.focus ?? null,
		contextEntry: input.contextEntry ?? null,
		todos: input.todos ?? null,
		synthesis: input.synthesis ?? null,
		methodSummary: input.methodSummary ?? null,
		codeSummary: input.codeSummary ?? null,
		dataSummary: input.dataSummary ?? null,
		addLimit: input.addLimit ?? null,
		addNegative: input.addNegative ?? null,
		handoff: handoff
			? {
					note: input.handoff?.note ?? null,
					nextAction: input.handoff?.nextAction ?? null,
					resumePointer: input.handoff?.resumePointer ?? null,
				}
			: null,
		livingDoc: livingDocDigest,
		guide: guideDigest,
		referenceNotes: referenceNotesDigest,
		records: input.records ?? null,
		files: input.files ?? null,
		message: input.message ?? null,
		docHashes,
	});
	return {
		phaseId: targetPhaseId,
		changed: true,
		...(review && mergeReceipt ? { mergeReceipt, reviewSummary: review.lines } : {}),
		changedSections,
		handoff,
		previewDigest,
		baseStateHash,
		summary: `${summaryText}${handoff ? " [handoff recorded]" : ""}`,
		upcomingState: nextState,
		fileWrites,
		...(saveWork === undefined ? {} : { saveWork }),
	};
}

function canonicalGuideDigest(existing: string, note: string): string {
	return `${hashText(existing)}:${hashText(note)}`;
}

export function previewSave(
	input: SaveInput,
	options: { readonly clock?: ClockPort } = {},
): WorkflowResult<SavePreview> {
	try {
		const paths = resolveStoragePaths(input.projectRoot);
		const clock = options.clock ?? createDefaultClock();
		return okRead(buildPreview(input, paths, clock));
	} catch (error) {
		return failFromError(error);
	}
}

export async function applySave(
	input: SaveInput & { readonly confirm: ConfirmBinding; readonly actor: WorkflowActor },
	options: { readonly clock?: ClockPort } = {},
): Promise<WorkflowResult<SaveApplyResult>> {
	const clock = options.clock ?? createDefaultClock();
	try {
		if (input.actor.kind !== "user") {
			throw new WorkflowOperationError("INVALID_INPUT", "save requires a host user actor");
		}
		const paths = resolveStoragePaths(input.projectRoot);
		const preview = buildPreview(input, paths, clock, input.merge ? activeReceiptKey() : undefined);
		if (input.confirm.baseStateHash !== preview.baseStateHash) {
			throw new WorkflowOperationError("CONFLICT", "baseStateHash does not match current state");
		}
		if (input.confirm.previewDigest !== preview.previewDigest) {
			throw new WorkflowOperationError("CONFLICT", "previewDigest does not match current save preview");
		}
		if (!preview.changed) {
			return okCommitted<SaveApplyResult>({
				phaseId: preview.phaseId,
				stateHash: preview.baseStateHash as string,
				changed: false,
				changedSections: [],
				writtenPaths: [],
				saveWork: preview.saveWork as NonNullable<SavePreview["saveWork"]>,
			});
		}
		const result = await finishApplyWithState({
			paths,
			clock,
			preview,
			actor: input.actor,
			op: "save",
			baseStateHash: preview.baseStateHash,
			recheckPreview: () => {
				const fresh = buildPreview(input, paths, clock);
				return { previewDigest: fresh.previewDigest, baseStateHash: fresh.baseStateHash };
			},
			syncDocs: {
				createDocs: true,
				...(preview.handoff ? { includeHandoff: preview.handoff } : {}),
			},
		});
		if (!result.ok) return result;
		if (preview.mergeReceipt) {
			const version = stateVersion(loadStateOrThrow(paths).state);
			const proof = lastMerge(readProjectDocument(paths, LIVING_DOC_PATHS.context), version);
			if (!proof || JSON.stringify(proof.receipt) !== JSON.stringify(preview.mergeReceipt))
				throw new WorkflowOperationError(
					"IO_FAILED",
					"Merge readback failed. Inspect the operation before retrying.",
				);
		}
		return okCommitted<SaveApplyResult>({
			...(preview.mergeReceipt ? { mergeReceipt: preview.mergeReceipt } : {}),
			phaseId: preview.phaseId,
			stateHash: result.data.stateHash,
			changed: result.data.changed,
			changedSections: preview.changedSections,
			writtenPaths: result.data.writtenPaths ?? [
				...preview.fileWrites.map((item) => item.relativePath),
				"state/state.json",
			],
			...(result.data.backupRef ? { backupRef: result.data.backupRef } : {}),
			...(preview.saveWork === undefined ? {} : { saveWork: preview.saveWork }),
		});
	} catch (error) {
		return failFromError(error);
	}
}

/** Read CONTEXT handoff/handoff section for resume/inspect. */
export function readContextHandoff(paths: StoragePaths): string | null {
	const contextPath = join(paths.projectRoot, "CONTEXT.md");
	if (!existsSync(contextPath)) return null;
	try {
		const content = readFileSync(contextPath, "utf8");
		const start = "<!-- wf:managed:start handoff -->";
		const end = "<!-- wf:managed:end handoff -->";
		const s = content.indexOf(start);
		const e = content.indexOf(end);
		if (s < 0 || e < 0 || e < s) return null;
		return content
			.slice(s + start.length, e)
			.replace(/^\r?\n/, "")
			.replace(/\r?\n$/, "");
	} catch {
		return null;
	}
}
