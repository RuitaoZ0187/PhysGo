// Literature capability group (Lane C) orchestration: apply actions and
// read-only inspect summary. Pure engine module: no Pi/process/network
// imports; web discovery only through the injected WebConnectorPort.

import { join } from "node:path";
import {
	type ClockPort,
	type ConfirmBinding,
	type WorkflowActor,
	WorkflowOperationError,
	type WorkflowResult,
} from "../contracts/ports.ts";
import { existsSync } from "../files.ts";

import { readReferenceLibrary } from "../references/index.ts";
import { readLegacyReferences } from "../references/legacy.ts";

import { failFromError, okRead } from "../result.ts";

import { loadStateOrThrow } from "../state/owner.ts";

import type { StoragePaths } from "../storage/index.ts";

import { prepareCitationAudit, readCitationAuditSummaries } from "./citation-audit.ts";

import {
	prepareClaimReport,
	readClaimReportSummaries,
	readLiteratureClaimRecords,
	summarizeClaimSources,
} from "./claim-report.ts";
import { prepareNoteUpdate } from "./note-update.ts";
import { applyReferenceBatch, previewReferenceBatch } from "./reference-batch.ts";

import { prepareSurvey, readSurveyCandidateSummaries } from "./survey.ts";

import { prepareLiteratureWebAction, type WebActionContext } from "./web.ts";

type PlainRecord = Record<string, unknown>;

export const LITERATURE_ACTIONS = [
	"search",
	"watch",
	"survey",
	"reference_import",
	"note_update",
	"claim_report",
	"citation_audit",
] as const;

export type LiteratureAction = (typeof LITERATURE_ACTIONS)[number];

export interface LiteratureEngineInput {
	readonly projectRoot: string;
	readonly paths: StoragePaths;
	readonly clock: ClockPort;
	readonly payload: PlainRecord;
	readonly web: WebActionContext;
}

export interface PreparedLiterature {
	readonly action: LiteratureAction;
	readonly previewDigest: string;
	readonly baseStateHash: string | null;
	readonly summary: string;
	readonly confirmExtra?: string;
	readonly apply: (confirm: ConfirmBinding, actor: WorkflowActor) => Promise<WorkflowResult<unknown>>;
}

function parseAction(payload: PlainRecord): LiteratureAction {
	const action = payload.action;
	if (typeof action !== "string" || !(LITERATURE_ACTIONS as readonly string[]).includes(action)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`literature.action must be one of ${LITERATURE_ACTIONS.join("|")}`,
			{ field: "action" },
		);
	}
	return action as LiteratureAction;
}

export function prepareLiterature(input: LiteratureEngineInput): PreparedLiterature {
	const action = parseAction(input.payload);
	if (action === "search" || action === "watch") {
		const prepared = prepareLiteratureWebAction({
			paths: input.paths,
			action,
			payload: input.payload,
			web: input.web,
			clock: input.clock,
		});
		return {
			action,
			previewDigest: prepared.previewDigest,
			baseStateHash: prepared.baseStateHash,
			summary: prepared.summary,
			apply: async (confirm) => prepared.apply(confirm),
		};
	}
	if (action === "reference_import") {
		const preview = previewReferenceBatch({
			paths: input.paths,
			payload: input.payload,
			clock: input.clock,
		});
		if (!preview.ok) {
			throw new WorkflowOperationError(preview.error.code, preview.error.message, preview.error.details);
		}
		if (preview.data.conflicts.length > 0 || !preview.data.canApply) {
			throw new WorkflowOperationError("CONFLICT", preview.data.summary, { conflicts: preview.data.conflicts });
		}
		const summary = preview.data.summary;
		return {
			action,
			previewDigest: preview.data.previewDigest,
			baseStateHash: preview.data.baseStateHash,
			summary,
			confirmExtra:
				"Reference library single writer: references/ref.bib (+ index/notes); notes are not evidence; conflicts fail closed with zero writes.",
			apply: async (confirm, actor) =>
				applyReferenceBatch({
					paths: input.paths,
					payload: input.payload,
					clock: input.clock,
					confirm,
					actor,
				}),
		};
	}
	if (action === "survey") {
		const prepared = prepareSurvey({
			paths: input.paths,
			payload: input.payload,
			clock: input.clock,
		});
		return {
			action,
			previewDigest: prepared.previewDigest,
			baseStateHash: prepared.baseStateHash,
			summary: prepared.summary,
			confirmExtra:
				"Survey candidate is advisory content only (acceptance:false); existing differing candidate requires update=true or explicit candidate.",
			apply: async (confirm) => prepared.apply(confirm),
		};
	}
	if (action === "note_update") {
		const prepared = prepareNoteUpdate({
			paths: input.paths,
			payload: input.payload,
			clock: input.clock,
		});
		return {
			action,
			previewDigest: prepared.previewDigest,
			baseStateHash: prepared.baseStateHash,
			summary: prepared.summary,
			confirmExtra:
				"Reference notes are reading/citation notes only and are not evidence; appends preserve handwritten bytes, are idempotent, and expectedExistingHash mismatch fails closed with zero writes.",
			apply: async (confirm, actor) => prepared.apply(confirm, actor),
		};
	}
	if (action === "claim_report") {
		const prepared = prepareClaimReport({
			paths: input.paths,
			payload: input.payload,
			clock: input.clock,
		});
		return {
			action,
			previewDigest: prepared.previewDigest,
			baseStateHash: prepared.baseStateHash,
			summary: prepared.summary,
			confirmExtra:
				"Claim report is advisory (acceptance:false); supported/contradicted require a source+locator, insufficient/ambiguous may omit locator (hasLocator:false reminder), notes are not evidence; P0 REVIEW.json is never overwritten.",
			apply: async (confirm) => prepared.apply(confirm),
		};
	}
	if (action === "citation_audit") {
		const prepared = prepareCitationAudit({
			paths: input.paths,
			payload: input.payload,
			clock: input.clock,
		});
		return {
			action,
			previewDigest: prepared.previewDigest,
			baseStateHash: prepared.baseStateHash,
			summary: prepared.summary,
			confirmExtra:
				"Citation audit is local deterministic/offline only; no network/live verification and no acceptance write.",
			apply: async (confirm) => prepared.apply(confirm),
		};
	}
	throw new WorkflowOperationError("INVALID_INPUT", `unsupported literature action: ${action}`);
}

function boundLimit(value: unknown): number {
	if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100) return value;
	return 100;
}

export function inspectLiterature(input: {
	readonly paths: StoragePaths;
	readonly payload: PlainRecord;
	readonly clock: ClockPort;
}): WorkflowResult<unknown> {
	try {
		const limit = boundLimit(input.payload.limit);
		const phaseFilter =
			typeof input.payload.phaseId === "string" && input.payload.phaseId.length > 0
				? input.payload.phaseId
				: undefined;
		if (input.payload.phaseId !== undefined && phaseFilter === undefined) {
			throw new WorkflowOperationError("INVALID_INPUT", "phaseId must be a non-empty string", { field: "phaseId" });
		}
		let stateHash: string | null = null;
		let stateUpdatedAt: string | null = null;
		try {
			const loaded = loadStateOrThrow(input.paths);
			stateHash = loaded.stateHash;
			stateUpdatedAt = loaded.state.updatedAt;
		} catch (error) {
			if (!(error instanceof WorkflowOperationError) || error.code !== "NOT_FOUND") throw error;
		}
		const libraryRead = readReferenceLibrary(input.paths, { includeContents: false, limit });
		let references: Record<string, unknown>;
		if (!libraryRead.ok) {
			if (libraryRead.error.code === "PATH_DENIED" || libraryRead.error.code === "STATE_CORRUPT") {
				return failFromError<unknown>(
					new WorkflowOperationError(libraryRead.error.code, libraryRead.error.message, libraryRead.error.details),
				);
			}
			references = {
				schemaVersion: "pg-reference-library-1",
				path: "references/ref.bib",
				exists: existsSync(join(input.paths.projectRoot, "references", "ref.bib")),
				bib: { exists: false, path: "references/ref.bib", hash: null, entryCount: 0 },
				index: { exists: false, path: "references/index.md", hash: null },
				total: 0,
				entries: [],
				notesAreNotEvidence: true as const,
				warnings: [
					`reference library could not be parsed (${libraryRead.error.code}): ${libraryRead.error.message}`,
				],
				error: { code: libraryRead.error.code, message: libraryRead.error.message },
			};
		} else {
			const library = libraryRead.data;
			references = {
				schemaVersion: library.schemaVersion,
				path: "references/ref.bib",
				exists: library.bib.exists,
				bib: library.bib,
				index: { exists: library.index.exists, path: library.index.path, hash: library.index.hash },
				total: library.total,
				entries: library.entries.map((entry) => ({
					key: entry.key,
					type: entry.type,
					title: entry.title,
					authors: entry.authors,
					year: entry.year,
					...(entry.venue !== undefined ? { venue: entry.venue } : {}),
					...(entry.doi !== undefined ? { doi: entry.doi } : {}),
					...(entry.arxiv !== undefined ? { arxiv: entry.arxiv } : {}),
					...(entry.version !== undefined ? { version: entry.version } : {}),
					...(entry.url !== undefined ? { url: entry.url } : {}),
					...(entry.locator !== undefined ? { locator: entry.locator } : {}),
					mainPath: entry.mainPath,
					notesPath: entry.notesPath,
					existingHash: entry.existingHash,
					notesAreNotEvidence: true as const,
					notesState: entry.notesState,
				})),
				notesAreNotEvidence: true as const,
				warnings: library.warnings,
			};
		}
		let claimSources: Record<string, unknown>;
		try {
			const records = readLiteratureClaimRecords(input.paths);
			const filtered = phaseFilter ? records.filter((record) => record.phaseId === phaseFilter) : records;
			const verdictCounts = { supported: 0, contradicted: 0, insufficient: 0, ambiguous: 0 };
			for (const record of filtered) verdictCounts[record.verdict] += 1;
			claimSources = {
				path: "records/claim-sources",
				total: filtered.length,
				verdictCounts,
				records: filtered.slice(0, limit).map((record) => ({
					claimId: record.claimId,
					...(record.statementId !== undefined ? { statementId: record.statementId } : {}),
					phaseId: record.phaseId,
					verdict: record.verdict,
					locator: record.locator,
					hasLocator: record.hasLocator,
					source: record.source,
					...(record.version !== undefined ? { version: record.version } : {}),
					...(record.sourceKind !== undefined ? { sourceKind: record.sourceKind } : {}),
					...(record.readDepth !== undefined ? { readDepth: record.readDepth } : {}),
					...(record.quote !== undefined ? { quote: record.quote } : {}),
					...(record.context !== undefined ? { context: record.context } : {}),
					...(record.retrievedAt !== undefined ? { retrievedAt: record.retrievedAt } : {}),
					...(record.contentHash !== undefined ? { contentHash: record.contentHash } : {}),
					...(record.supersedes !== undefined ? { supersedes: record.supersedes } : {}),
					notes: record.notes,
					notesAreNotEvidence: true as const,
					recordPath: record.recordPath,
					recordHash: record.recordHash,
				})),
			};
		} catch (error) {
			claimSources = {
				path: "records/claim-sources",
				total: 0,
				verdictCounts: { supported: 0, contradicted: 0, insufficient: 0, ambiguous: 0 },
				records: [],
				errors: [error instanceof Error ? error.message : String(error)],
			};
			const fallback = summarizeClaimSources(input.paths, limit);
			claimSources = { ...fallback, errors: [error instanceof Error ? error.message : String(error)] };
		}
		const claimReports = readClaimReportSummaries(input.paths, stateHash).filter(
			(report) => phaseFilter === undefined || report.phaseId === phaseFilter,
		);
		const citationAudits = readCitationAuditSummaries(input.paths, stateHash).filter(
			(report) => phaseFilter === undefined || report.phaseId === phaseFilter,
		);
		const surveys = readSurveyCandidateSummaries(input.paths, stateHash).filter(
			(survey) => phaseFilter === undefined || survey.phaseId === phaseFilter,
		);
		const reportPaths = [
			...claimReports.map((report) => report.path),
			...citationAudits.map((report) => report.path),
		];
		const legacyScan = readLegacyReferences(input.paths, {
			query: typeof input.payload.query === "string" ? input.payload.query : undefined,
			limit,
		});
		if (!legacyScan.ok) {
			if (
				legacyScan.error.code === "PATH_DENIED" ||
				legacyScan.error.code === "STATE_CORRUPT" ||
				legacyScan.error.code === "INVALID_INPUT"
			) {
				return failFromError<unknown>(
					new WorkflowOperationError(legacyScan.error.code, legacyScan.error.message, legacyScan.error.details),
				);
			}
		}
		const legacyReferences = legacyScan.ok
			? legacyScan.data
			: {
					schemaVersion: "pg-legacy-references-1",
					path: "PhysGo/reference",
					exists: false,
					readOnly: true,
					entries: [],
					notesAreNotEvidence: true,
					error: { code: legacyScan.error.code, message: legacyScan.error.message },
				};
		return okRead({
			target: "literature",
			stateHash,
			stateUpdatedAt,
			references,
			claimSources,
			claimReports,
			citationAudits,
			surveys,
			surveyCandidates: surveys,
			legacyReferences,
			reports: reportPaths,
			phaseFilter: phaseFilter ?? null,
			offlineOnly: true,
			liveVerified: false,
			notesAreNotEvidence: true as const,
			warnings:
				claimReports.some((report) => report.tamperDetected) ||
				citationAudits.some((report) => report.tamperDetected) ||
				surveys.some((survey) => survey.tamperDetected)
					? ["one or more literature report/survey files failed integrity checks (tamperDetected)"]
					: [],
		});
	} catch (error) {
		return failFromError<unknown>(error);
	}
}
