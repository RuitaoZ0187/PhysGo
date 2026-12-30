// Claim-source report aggregation for the literature capability group.
//
// Boundaries:
// - Aggregates existing records/claim-sources/<claimId>.json files into a
//   phase- or project-level report under
//   phases/<phaseDir>/records/claim-report.json or records/claim-report.json.
// - Never overwrites P0 REVIEW.json and never writes acceptance.
// - Four-state verdicts only; locator required; notes retained but marked
//   notesAreNotEvidence (never treated as evidence).
// - Reports carry reportHash + reviewedStateHash + claimsHash so tampering and
//   staleness are detectable deterministically.
// - Writes use lock + backup + atomic + readback + rollback; preview is zero-write.

import {
	type ClockPort,
	type ConfirmBinding,
	WorkflowOperationError,
	type WorkflowResult,
} from "../contracts/ports.ts";

import type { PgStateV1 } from "../contracts/state.ts";

import { auditClaimSourceRecord, CLAIM_SOURCE_VERDICTS, resolveClaimLocator } from "../helpers/citation.ts";

import { findPhaseDirectory } from "../phase/index.ts";

import { readClaimSourceRecords } from "../records/index.ts";

import { fail, failFromError, okCommitted, okRead } from "../result.ts";

import { computeDigest, loadStateOrThrow } from "../state/owner.ts";

import { canonicalJson, type StoragePaths, sha256Hex } from "../storage/index.ts";

import {
	listSafeProjectDirectory,
	readSafeProjectText,
	safeResolveProjectPath,
	writeContentFileTransaction,
} from "./paths.ts";

import {
	LITERATURE_REPORT_LIMITS,
	listPhaseRelativeDirectories,
	parseStoredReportFile,
	unsignedReport,
	validateStoredReport,
	withReportHash,
} from "./reports.ts";

type PlainRecord = Record<string, unknown>;

export const CLAIM_REPORT_SCHEMA_VERSION = "pg-claim-report-1" as const;

export const CLAIM_REPORT_KIND = "claim-report" as const;

export const CLAIM_REPORT_PROJECT_PATH = "records/claim-report.json" as const;

export const CLAIM_SOURCE_RECORD_DIR = "records/claim-sources" as const;

export const CLAIM_REPORT_LIMITS = {
	maxRecords: 500,
	maxRecordBytes: 128 * 1024,
	maxClaimIds: 200,
	maxReportBytes: LITERATURE_REPORT_LIMITS.maxReportBytes,
} as const;

export const CLAIM_REPORT_SEVERITIES = ["critical", "major", "minor", "info"] as const;

export type ClaimReportSeverity = (typeof CLAIM_REPORT_SEVERITIES)[number];

export type ClaimReportVerdict = (typeof CLAIM_SOURCE_VERDICTS)[number];

export interface ClaimReportClaimEntry {
	readonly claimId: string;
	readonly statementId?: string;
	readonly phaseId: string;
	readonly qualifiedId: string;
	readonly claim: string;
	readonly verdict: ClaimReportVerdict;
	readonly severity: ClaimReportSeverity;
	readonly locator: string;
	readonly hasLocator: boolean;
	readonly source: unknown;
	readonly version?: string;
	readonly sourceKind?: string;
	readonly readDepth?: string;
	readonly quote?: string;
	readonly context?: string;
	readonly retrievedAt?: string;
	readonly contentHash?: string;
	readonly supersedes?: string;
	readonly supersededBy: readonly string[];
	readonly notes: string | null;
	readonly notesAreNotEvidence: true;
	readonly refs: readonly string[];
	readonly recordPath: string;
	readonly recordHash: string;
	readonly evidenceRefs: readonly string[];
}

export interface ClaimStatementGroup {
	readonly statementId: string;
	readonly phaseIds: readonly string[];
	readonly claimIds: readonly string[];
	readonly totalClaims: number;
	readonly verdictCounts: Readonly<Record<ClaimReportVerdict, number>>;
	readonly status: "supported" | "contradicted" | "conflicting" | "partial" | "insufficient" | "ambiguous" | "mixed";
	readonly conflict: boolean;
	readonly partialSupport: boolean;
	readonly claims: readonly {
		readonly claimId: string;
		readonly verdict: ClaimReportVerdict;
		readonly source: unknown;
		readonly locator: string;
		readonly hasLocator: boolean;
		readonly supersedes?: string;
	}[];
}

export interface ClaimReportRecord {
	readonly schemaVersion: typeof CLAIM_REPORT_SCHEMA_VERSION;
	readonly kind: typeof CLAIM_REPORT_KIND;
	readonly advisory: true;
	readonly acceptance: false;
	readonly scope: "phase" | "project";
	readonly phaseId?: string;
	readonly claimIds?: readonly string[];
	readonly generatedAt: string;
	readonly reviewedStateHash: string;
	readonly claimsHash: string;
	readonly verdictCounts: Readonly<Record<ClaimReportVerdict, number>>;
	readonly severityCounts: Readonly<Record<ClaimReportSeverity, number>>;
	readonly totalClaims: number;
	readonly claims: readonly ClaimReportClaimEntry[];
	readonly findings: readonly ClaimReportClaimEntry[];
	readonly statementGroups: readonly ClaimStatementGroup[];
	readonly notesAreNotEvidence: true;
	readonly warnings: readonly string[];
	readonly reportHash: string;
}

export interface LoadedClaimRecord {
	readonly claimId: string;
	readonly statementId?: string;
	readonly phaseId: string;
	readonly verdict: ClaimReportVerdict;
	readonly locator: string;
	readonly hasLocator: boolean;
	readonly source: unknown;
	readonly version?: string;
	readonly sourceKind?: string;
	readonly readDepth?: string;
	readonly quote?: string;
	readonly context?: string;
	readonly retrievedAt?: string;
	readonly contentHash?: string;
	readonly supersedes?: string;
	readonly notes: string | null;
	readonly refs: readonly string[];
	readonly claim?: string;
	readonly severity?: string;
	readonly recordPath: string;
	readonly recordHash: string;
	readonly raw: PlainRecord;
}

interface ClaimReportBaseline {
	readonly targetPath: string;
	readonly phaseId?: string;
	readonly scope: "phase" | "project";
	readonly report: ClaimReportRecord;
	readonly content: string;
	readonly changed: boolean;
	readonly exists: boolean;
	readonly baseStateHash: string;
	readonly previewDigest: string;
	readonly summary: string;
	readonly warnings: readonly string[];
	readonly claimRecordPaths: readonly string[];
}

function isPlainRecord(value: unknown): value is PlainRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isClaimVerdict(value: unknown): value is ClaimReportVerdict {
	return typeof value === "string" && (CLAIM_SOURCE_VERDICTS as readonly string[]).includes(value);
}

function normalizeSeverity(value: unknown): ClaimReportSeverity | null {
	if (typeof value !== "string") return null;
	const lowered = value.trim().toLowerCase();
	if ((CLAIM_REPORT_SEVERITIES as readonly string[]).includes(lowered)) return lowered as ClaimReportSeverity;
	if (lowered === "important") return "major";
	if (lowered === "reminder") return "minor";
	return null;
}

function defaultSeverityForVerdict(verdict: ClaimReportVerdict): ClaimReportSeverity {
	switch (verdict) {
		case "supported":
			return "info";
		case "contradicted":
			return "major";
		case "ambiguous":
			return "minor";
		case "insufficient":
			return "minor";
	}
}

function normalizeSource(source: unknown): unknown {
	if (typeof source === "string") {
		const trimmed = source.trim();
		return trimmed.length > 0 ? trimmed : "unspecified";
	}
	if (isPlainRecord(source)) return source;
	return "unspecified";
}

function evidenceRefsForClaim(entry: { readonly locator: string; readonly source: unknown }): readonly string[] {
	const refs: string[] = [];
	const push = (value: string): void => {
		if (value.length > 0 && !refs.includes(value)) refs.push(value);
	};
	push(entry.locator);
	if (isPlainRecord(entry.source)) {
		for (const key of ["file", "url", "doi", "arxiv", "citationKey", "locator"] as const) {
			const value = entry.source[key];
			if (typeof value === "string" && value.trim().length > 0) {
				if (key === "doi") push(`doi:${value.trim()}`);
				else if (key === "arxiv") push(`arxiv:${value.trim()}`);
				else if (key === "citationKey") push(`citation:${value.trim()}`);
				else push(value.trim());
			}
		}
	}
	return refs;
}

function readClaimRecordsStrict(paths: StoragePaths): {
	readonly records: readonly LoadedClaimRecord[];
	readonly paths: readonly string[];
	readonly allRecords: readonly LoadedClaimRecord[];
} {
	const entries = listSafeProjectDirectory(paths, CLAIM_SOURCE_RECORD_DIR, {
		maxEntries: CLAIM_REPORT_LIMITS.maxRecords + 1,
	});
	const records: LoadedClaimRecord[] = [];
	const recordPaths: string[] = [];
	for (const entry of entries) {
		if (entry.kind === "symlink") {
			throw new WorkflowOperationError(
				"PATH_DENIED",
				`claim-source record must not be a symlink: ${entry.relativePath}`,
			);
		}
		if (entry.kind !== "file" || !entry.name.endsWith(".json")) continue;
		if (records.length >= CLAIM_REPORT_LIMITS.maxRecords) {
			throw new WorkflowOperationError("INVALID_INPUT", "claim-source record count exceeds supported limit", {
				max: CLAIM_REPORT_LIMITS.maxRecords,
			});
		}
		const read = readSafeProjectText(paths, entry.relativePath, {
			maxBytes: CLAIM_REPORT_LIMITS.maxRecordBytes,
			allowMissing: false,
		});
		if (!read.exists || read.content === null) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(read.content);
		} catch (error) {
			throw new WorkflowOperationError(
				"SCHEMA_INVALID",
				`claim-source record is not valid JSON: ${entry.relativePath}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
		if (!isPlainRecord(parsed)) {
			throw new WorkflowOperationError(
				"SCHEMA_INVALID",
				`claim-source record must be an object: ${entry.relativePath}`,
			);
		}
		if (parsed.schemaVersion !== "pg-record-1") {
			throw new WorkflowOperationError(
				"SCHEMA_INVALID",
				`claim-source record schemaVersion invalid: ${entry.relativePath}`,
			);
		}
		const claimId = parsed.claimId;
		if (typeof claimId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(claimId)) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `claim-source claimId invalid: ${entry.relativePath}`);
		}
		if (entry.name !== `${claimId}.json`) {
			throw new WorkflowOperationError(
				"SCHEMA_INVALID",
				`claim-source file name does not match claimId: ${entry.relativePath}`,
			);
		}
		if (typeof parsed.phaseId !== "string" || parsed.phaseId.length === 0) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `claim-source phaseId missing: ${entry.relativePath}`);
		}
		if (!isClaimVerdict(parsed.verdict)) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`claim-source verdict must be one of ${CLAIM_SOURCE_VERDICTS.join("|")}`,
				{
					path: entry.relativePath,
					verdict: parsed.verdict,
				},
			);
		}
		const locator = resolveClaimLocator(parsed) ?? "";
		const audit = auditClaimSourceRecord(parsed);
		if (!audit.ok) {
			throw new WorkflowOperationError("INVALID_INPUT", "claim-source record failed deterministic validation", {
				path: entry.relativePath,
				findings: audit.findings,
			});
		}
		const notes = typeof parsed.notes === "string" && parsed.notes.trim().length > 0 ? parsed.notes : null;
		const refs = Array.isArray(parsed.refs)
			? parsed.refs.filter((item): item is string => typeof item === "string")
			: [];
		let statementId: string | undefined;
		if (parsed.statementId !== undefined) {
			if (
				typeof parsed.statementId !== "string" ||
				parsed.statementId.trim().length === 0 ||
				!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(parsed.statementId)
			) {
				throw new WorkflowOperationError(
					"SCHEMA_INVALID",
					`claim-source statementId invalid: ${entry.relativePath}`,
				);
			}
			statementId = parsed.statementId;
		}
		const record: LoadedClaimRecord = {
			claimId,
			...(statementId !== undefined ? { statementId } : {}),
			phaseId: parsed.phaseId,
			verdict: parsed.verdict as ClaimReportVerdict,
			locator,
			hasLocator: locator.length > 0,
			source: normalizeSource(parsed.source),
			...(typeof parsed.version === "string" && parsed.version.trim().length > 0
				? { version: parsed.version.trim() }
				: {}),
			...(typeof parsed.sourceKind === "string" && parsed.sourceKind.trim().length > 0
				? { sourceKind: parsed.sourceKind.trim() }
				: {}),
			...(typeof parsed.readDepth === "string" && parsed.readDepth.trim().length > 0
				? { readDepth: parsed.readDepth.trim() }
				: {}),
			...(typeof parsed.quote === "string" && parsed.quote.trim().length > 0 ? { quote: parsed.quote.trim() } : {}),
			...(typeof parsed.context === "string" && parsed.context.trim().length > 0
				? { context: parsed.context.trim() }
				: {}),
			...(typeof parsed.retrievedAt === "string" && parsed.retrievedAt.trim().length > 0
				? { retrievedAt: parsed.retrievedAt.trim() }
				: {}),
			...(typeof parsed.contentHash === "string" && parsed.contentHash.trim().length > 0
				? { contentHash: parsed.contentHash.trim() }
				: {}),
			...(typeof parsed.supersedes === "string" && parsed.supersedes.trim().length > 0
				? { supersedes: parsed.supersedes.trim() }
				: {}),
			notes,
			refs,
			...(typeof parsed.claim === "string" && parsed.claim.trim().length > 0 ? { claim: parsed.claim.trim() } : {}),
			...(typeof parsed.severity === "string" ? { severity: parsed.severity } : {}),
			recordPath: entry.relativePath,
			recordHash: `sha256:${sha256Hex(read.content)}`,
			raw: parsed,
		};
		records.push(record);
		recordPaths.push(entry.relativePath);
	}
	records.sort((a, b) => a.claimId.localeCompare(b.claimId));
	recordPaths.sort();
	return { records, paths: recordPaths, allRecords: records };
}

interface ClaimTextEnrichment {
	readonly claim?: string;
	readonly severity?: ClaimReportSeverity;
}

function parseClaimEnrichment(payload: PlainRecord): Map<string, ClaimTextEnrichment> {
	const map = new Map<string, ClaimTextEnrichment>();
	if (payload.claims === undefined) return map;
	if (!Array.isArray(payload.claims)) {
		throw new WorkflowOperationError("INVALID_INPUT", "claims enrichment must be an array", { field: "claims" });
	}
	if (payload.claims.length > CLAIM_REPORT_LIMITS.maxRecords) {
		throw new WorkflowOperationError("INVALID_INPUT", "claims enrichment exceeds supported limit", {
			field: "claims",
		});
	}
	for (const item of payload.claims) {
		if (!isPlainRecord(item)) {
			throw new WorkflowOperationError("INVALID_INPUT", "claims enrichment entries must be objects", {
				field: "claims",
			});
		}
		if (typeof item.claimId !== "string" || item.claimId.length === 0) continue;
		const claim =
			typeof item.claim === "string" && item.claim.trim().length > 0 ? item.claim.trim().slice(0, 4000) : undefined;
		const severity = normalizeSeverity(item.severity) ?? undefined;
		if (claim !== undefined || severity !== undefined) {
			map.set(item.claimId, {
				...(claim !== undefined ? { claim } : {}),
				...(severity !== undefined ? { severity } : {}),
			});
		}
	}
	return map;
}

function parseClaimIds(payload: PlainRecord): Set<string> | null {
	if (payload.claimIds === undefined) return null;
	if (!Array.isArray(payload.claimIds)) {
		throw new WorkflowOperationError("INVALID_INPUT", "claimIds must be an array of strings", { field: "claimIds" });
	}
	if (payload.claimIds.length > CLAIM_REPORT_LIMITS.maxClaimIds) {
		throw new WorkflowOperationError("INVALID_INPUT", "claimIds exceeds supported limit", { field: "claimIds" });
	}
	const ids = new Set<string>();
	for (const item of payload.claimIds) {
		if (typeof item !== "string" || item.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "claimIds entries must be non-empty strings", {
				field: "claimIds",
			});
		}
		ids.add(item);
	}
	return ids;
}

function computeClaimsHash(records: readonly { readonly claimId: string; readonly recordHash: string }[]): string {
	const sorted = [...records]
		.map((record) => ({ claimId: record.claimId, recordHash: record.recordHash }))
		.sort((a, b) => a.claimId.localeCompare(b.claimId));
	return `sha256:${sha256Hex(canonicalJson(sorted))}`;
}

export function buildClaimReportRecord(input: {
	readonly paths: StoragePaths;
	readonly state: PgStateV1;
	readonly stateHash: string;
	readonly phaseId?: string;
	readonly usePhase: boolean;
	readonly payload: PlainRecord;
}): {
	readonly report: ClaimReportRecord;
	readonly targetPath: string;
	readonly warnings: readonly string[];
	readonly records: readonly LoadedClaimRecord[];
} {
	const { paths, state, stateHash, phaseId, usePhase, payload } = input;
	const loaded = readClaimRecordsStrict(paths).allRecords;
	const enrichment = parseClaimEnrichment(payload);
	const filterIds = parseClaimIds(payload);
	const warnings: string[] = [];
	const filtered = loaded.filter((record) => {
		if (usePhase && phaseId !== undefined && record.phaseId !== phaseId) return false;
		if (filterIds !== null && !filterIds.has(record.claimId)) return false;
		return true;
	});
	if (filtered.length === 0) {
		throw new WorkflowOperationError(
			"NOT_FOUND",
			usePhase
				? `no claim-source records found for phase ${phaseId ?? "(missing)"} (missing prerequisite)`
				: "no claim-source records found under records/claim-sources (missing prerequisite)",
			{ prerequisite: "records/claim-sources/<claimId>.json" },
		);
	}
	const verdictCounts: Record<ClaimReportVerdict, number> = {
		supported: 0,
		contradicted: 0,
		insufficient: 0,
		ambiguous: 0,
	};
	const severityCounts: Record<ClaimReportSeverity, number> = {
		critical: 0,
		major: 0,
		minor: 0,
		info: 0,
	};
	const supersededByMap = new Map<string, string[]>();
	for (const record of filtered) {
		if (record.supersedes === undefined) continue;
		if (
			!filtered.some(
				(other) =>
					other.claimId === record.supersedes &&
					other.phaseId === record.phaseId &&
					(!record.statementId || !other.statementId || record.statementId === other.statementId),
			)
		) {
			warnings.push("Check supersession scope for " + record.claimId);
			continue;
		}
		const list = supersededByMap.get(record.supersedes) ?? [];
		list.push(record.claimId);
		supersededByMap.set(record.supersedes, list);
	}
	const claims: ClaimReportClaimEntry[] = [];
	for (const record of filtered) {
		const enrich = enrichment.get(record.claimId);
		const verdict = record.verdict;
		if (!supersededByMap.has(record.claimId)) verdictCounts[verdict] += 1;
		if (!record.readDepth || !record.version || !record.hasLocator)
			warnings.push(
				"claim-source " + record.claimId + " requires original text, version and reading depth verification",
			);
		const explicitSeverity = normalizeSeverity(enrich?.severity ?? record.severity);
		if (record.severity !== undefined && explicitSeverity === null) {
			warnings.push(
				`claim-source ${record.claimId} had unsupported severity "${record.severity}"; derived default used`,
			);
		}
		const severity = explicitSeverity ?? defaultSeverityForVerdict(verdict);
		if (!supersededByMap.has(record.claimId)) severityCounts[severity] += 1;
		const claimText =
			(record.claim !== undefined && record.claim.length > 0 ? record.claim : undefined) ??
			(enrich?.claim !== undefined && enrich.claim.length > 0 ? enrich.claim : undefined) ??
			record.claimId;
		if (!record.hasLocator) {
			warnings.push(
				`claim-source ${record.claimId} has no locator (hasLocator=false; verdict ${verdict} allowed without locator).`,
			);
		}
		const supersededBy = [...(supersededByMap.get(record.claimId) ?? [])].sort();
		const entry: ClaimReportClaimEntry = {
			claimId: record.claimId,
			...(record.statementId !== undefined ? { statementId: record.statementId } : {}),
			phaseId: record.phaseId,
			qualifiedId: `${record.phaseId}:${record.claimId}`,
			claim: claimText,
			verdict,
			severity,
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
			supersededBy,
			notes: record.notes,
			notesAreNotEvidence: true,
			refs: record.refs,
			recordPath: record.recordPath,
			recordHash: record.recordHash,
			evidenceRefs: evidenceRefsForClaim({ locator: record.locator, source: record.source }),
		};
		claims.push(entry);
	}
	claims.sort((a, b) => a.claimId.localeCompare(b.claimId));
	const statementSources = new Map<string, { entries: ClaimReportClaimEntry[]; phaseIds: Set<string> }>();
	for (const entry of claims) {
		if (entry.statementId === undefined || entry.supersededBy.length) continue;
		const bucket = statementSources.get(entry.statementId) ?? { entries: [], phaseIds: new Set<string>() };
		bucket.entries.push(entry);
		bucket.phaseIds.add(entry.phaseId);
		statementSources.set(entry.statementId, bucket);
	}
	const statementGroups: ClaimStatementGroup[] = [...statementSources.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([statementId, bucket]) => {
			const counts = emptyVerdictCounts();
			let conflict = false;
			let partialSupport = false;
			for (const entry of bucket.entries) counts[entry.verdict] += 1;
			conflict = counts.supported > 0 && counts.contradicted > 0;
			partialSupport = counts.supported > 0 && (counts.insufficient > 0 || counts.ambiguous > 0);
			const total = bucket.entries.length;
			const status: ClaimStatementGroup["status"] = conflict
				? "conflicting"
				: partialSupport
					? "partial"
					: counts.supported === total
						? "supported"
						: counts.contradicted === total
							? "contradicted"
							: counts.insufficient === total
								? "insufficient"
								: counts.ambiguous === total
									? "ambiguous"
									: "mixed";
			return {
				statementId,
				phaseIds: [...bucket.phaseIds].sort(),
				claimIds: bucket.entries.map((entry) => entry.claimId).sort(),
				totalClaims: total,
				verdictCounts: counts,
				status,
				conflict,
				partialSupport,
				claims: bucket.entries
					.slice()
					.sort((a, b) => a.claimId.localeCompare(b.claimId))
					.map((entry) => ({
						claimId: entry.claimId,
						verdict: entry.verdict,
						source: entry.source,
						locator: entry.locator,
						hasLocator: entry.hasLocator,
						...(entry.supersedes !== undefined ? { supersedes: entry.supersedes } : {}),
					})),
			};
		});
	const claimsHash = computeClaimsHash(filtered);
	const unsigned = {
		schemaVersion: CLAIM_REPORT_SCHEMA_VERSION,
		kind: CLAIM_REPORT_KIND,
		advisory: true as const,
		acceptance: false as const,
		scope: usePhase ? ("phase" as const) : ("project" as const),
		...(usePhase && phaseId !== undefined ? { phaseId } : {}),
		...(filterIds !== null ? { claimIds: [...filterIds].sort() } : {}),
		generatedAt: state.updatedAt,
		reviewedStateHash: stateHash,
		claimsHash,
		verdictCounts,
		severityCounts,
		totalClaims: claims.length,
		claims,
		findings: claims,
		statementGroups,
		notesAreNotEvidence: true as const,
		warnings,
	};
	const report = withReportHash(unsigned) as unknown as ClaimReportRecord;
	const targetPath = usePhase
		? `phases/${phaseDirFor(paths, phaseId ?? "")}/records/claim-report.json`
		: CLAIM_REPORT_PROJECT_PATH;
	return { report, targetPath, warnings, records: filtered };
}

function phaseDirFor(paths: StoragePaths, phaseId: string): string {
	if (phaseId.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "phaseId is required for phase scope", { field: "phaseId" });
	}
	const dir = findPhaseDirectory(paths, phaseId);
	if (!dir) {
		throw new WorkflowOperationError("NOT_FOUND", `phase directory not found: ${phaseId}`, { phaseId });
	}
	return dir.relativePath.replace(/^phases\//, "");
}

function resolveScope(payload: PlainRecord): { readonly usePhase: boolean; readonly phaseId?: string } {
	const rawPhase = payload.phaseId;
	if (rawPhase !== undefined && (typeof rawPhase !== "string" || rawPhase.length === 0)) {
		throw new WorkflowOperationError("INVALID_INPUT", "phaseId must be a non-empty string", { field: "phaseId" });
	}
	const scopeRaw = payload.scope;
	if (scopeRaw !== undefined && scopeRaw !== "phase" && scopeRaw !== "project") {
		throw new WorkflowOperationError("INVALID_INPUT", "scope must be phase|project", { field: "scope" });
	}
	if (scopeRaw === "phase" && rawPhase === undefined) {
		throw new WorkflowOperationError("INVALID_INPUT", "scope=phase requires phaseId", { field: "phaseId" });
	}
	const usePhase = scopeRaw === "project" ? false : rawPhase !== undefined;
	if (usePhase && rawPhase !== undefined) {
		// validate phase exists in state below
		return { usePhase: true, phaseId: rawPhase };
	}
	return { usePhase: false };
}

function resolveTargetPath(paths: StoragePaths, usePhase: boolean, phaseId?: string): string {
	if (!usePhase) return CLAIM_REPORT_PROJECT_PATH;
	if (phaseId === undefined) throw new WorkflowOperationError("INVALID_INPUT", "phaseId is required");
	const dir = findPhaseDirectory(paths, phaseId);
	if (!dir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found: ${phaseId}`, { phaseId });
	return `${dir.relativePath}/records/claim-report.json`;
}

function computeBaseline(input: {
	readonly paths: StoragePaths;
	readonly payload: PlainRecord;
	readonly clock: ClockPort;
}): ClaimReportBaseline {
	const loaded = loadStateOrThrow(input.paths);
	const scope = resolveScope(input.payload);
	if (scope.usePhase && scope.phaseId !== undefined) {
		const node = loaded.state.workflow.nodes.find((item) => item.id === scope.phaseId);
		if (!node) {
			throw new WorkflowOperationError("NOT_FOUND", `phase not found in state: ${scope.phaseId}`, {
				phaseId: scope.phaseId,
			});
		}
	}
	const targetPath = resolveTargetPath(input.paths, scope.usePhase, scope.phaseId);
	// Preflight path safety for target and any existing report.
	safeResolveProjectPath(input.paths, targetPath, { allowMissing: true });
	const built = buildClaimReportRecord({
		paths: input.paths,
		state: loaded.state,
		stateHash: loaded.stateHash,
		...(scope.phaseId !== undefined ? { phaseId: scope.phaseId } : {}),
		usePhase: scope.usePhase,
		payload: input.payload,
	});
	const content = `${JSON.stringify(built.report, null, 2)}\n`;
	if (Buffer.byteLength(content, "utf8") > CLAIM_REPORT_LIMITS.maxReportBytes) {
		throw new WorkflowOperationError("INVALID_INPUT", "claim report exceeds the maximum supported size", {
			maxBytes: CLAIM_REPORT_LIMITS.maxReportBytes,
		});
	}
	const existing = parseStoredReportFile(input.paths, targetPath, {
		kind: CLAIM_REPORT_KIND,
		schemaVersion: CLAIM_REPORT_SCHEMA_VERSION,
		maxBytes: CLAIM_REPORT_LIMITS.maxReportBytes,
	});
	let changed = true;
	const warnings = [...built.warnings];
	if (existing.exists) {
		if (!existing.validation || !existing.validation.valid || !existing.validation.report) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`existing claim report failed integrity/tamper check (${existing.validation?.errors.join("; ") ?? "invalid"}); refusing silent overwrite`,
				{ path: targetPath, errors: existing.validation?.errors ?? [] },
			);
		}
		const existingUnsigned = canonicalJson(unsignedReport(existing.validation.report));
		const newUnsigned = canonicalJson(unsignedReport(built.report as unknown as PlainRecord));
		changed = existingUnsigned !== newUnsigned;
		if (!changed) warnings.push(`${targetPath} content is unchanged`);
	}
	const previewDigest = computeDigest({
		op: "literature.claim_report.preview-v1",
		baseStateHash: loaded.stateHash,
		targetPath,
		reportHash: built.report.reportHash,
		changed,
		existingHash: existing.content !== null ? sha256Hex(existing.content) : null,
	});
	const summary = changed
		? `${existing.exists ? "update" : "create"} claim report ${targetPath} (${built.report.totalClaims} claim(s): supported=${built.report.verdictCounts.supported}, contradicted=${built.report.verdictCounts.contradicted}, insufficient=${built.report.verdictCounts.insufficient}, ambiguous=${built.report.verdictCounts.ambiguous})`
		: `claim report ${targetPath} is unchanged (idempotent)`;
	return {
		targetPath,
		...(scope.usePhase && scope.phaseId !== undefined ? { phaseId: scope.phaseId } : {}),
		scope: scope.usePhase ? "phase" : "project",
		report: built.report,
		content,
		changed,
		exists: existing.exists,
		baseStateHash: loaded.stateHash,
		previewDigest,
		summary,
		warnings,
		claimRecordPaths: built.records.map((record) => record.recordPath),
	};
}

export interface PreparedClaimReport {
	readonly action: "claim_report";
	readonly previewDigest: string;
	readonly baseStateHash: string;
	readonly summary: string;
	readonly apply: (confirm: ConfirmBinding) => Promise<WorkflowResult<unknown>>;
}

export function prepareClaimReport(input: {
	readonly paths: StoragePaths;
	readonly payload: PlainRecord;
	readonly clock: ClockPort;
}): PreparedClaimReport {
	const baseline = computeBaseline(input);
	return {
		action: "claim_report",
		previewDigest: baseline.previewDigest,
		baseStateHash: baseline.baseStateHash,
		summary: baseline.summary,
		apply: async (confirm) => {
			try {
				const fresh = computeBaseline(input);
				if (confirm.baseStateHash !== fresh.baseStateHash) {
					return fail("CONFLICT", "confirmation baseStateHash does not match current state", {
						currentStateHash: fresh.baseStateHash,
					});
				}
				if (confirm.previewDigest !== fresh.previewDigest) {
					return fail("CONFLICT", "confirmation previewDigest does not match current claim report preview", {
						currentPreviewDigest: fresh.previewDigest,
					});
				}
				if (!fresh.changed) {
					const warnings = [...fresh.warnings, "claim report content is unchanged"];
					return okRead(
						{
							action: "claim_report",
							reportPath: fresh.targetPath,
							reportHash: fresh.report.reportHash,
							scope: fresh.scope,
							...(fresh.phaseId !== undefined ? { phaseId: fresh.phaseId } : {}),
							verdictCounts: fresh.report.verdictCounts,
							severityCounts: fresh.report.severityCounts,
							totalClaims: fresh.report.totalClaims,
							claimsHash: fresh.report.claimsHash,
							reviewedStateHash: fresh.report.reviewedStateHash,
							stale: false,
							changed: false,
							readBackOk: true,
							advisory: true,
							acceptance: false,
							notesAreNotEvidence: true,
							report: fresh.report,
							warnings,
						},
						warnings,
					);
				}
				const write = await writeReportContent(input.paths, fresh, input.clock, {
					previewDigest: confirm.previewDigest,
					baseStateHash: confirm.baseStateHash,
					recheck: () => {
						const latest = computeBaseline(input);
						return { previewDigest: latest.previewDigest, baseStateHash: latest.baseStateHash };
					},
				});
				if (!write.ok) return write;
				return okCommitted(
					{
						action: "claim_report",
						reportPath: fresh.targetPath,
						reportHash: fresh.report.reportHash,
						scope: fresh.scope,
						...(fresh.phaseId !== undefined ? { phaseId: fresh.phaseId } : {}),
						verdictCounts: fresh.report.verdictCounts,
						severityCounts: fresh.report.severityCounts,
						totalClaims: fresh.report.totalClaims,
						claimsHash: fresh.report.claimsHash,
						reviewedStateHash: fresh.report.reviewedStateHash,
						stale: false,
						changed: write.data.changed,
						...(write.data.backupRef !== undefined ? { backupRef: write.data.backupRef } : {}),
						readBackOk: true,
						advisory: true,
						acceptance: false,
						notesAreNotEvidence: true,
						report: fresh.report,
						...(fresh.warnings.length > 0 ? { warnings: fresh.warnings } : {}),
					},
					fresh.warnings.length > 0 ? fresh.warnings : undefined,
				);
			} catch (error) {
				return failFromError(error);
			}
		},
	};
}

async function writeReportContent(
	paths: StoragePaths,
	baseline: ClaimReportBaseline,
	clock: ClockPort,
	expected: {
		readonly previewDigest: string;
		readonly baseStateHash: string | null;
		readonly recheck: () => { readonly previewDigest: string; readonly baseStateHash: string | null };
	},
): Promise<WorkflowResult<{ readonly changed: boolean; readonly backupRef?: string }>> {
	const result = await writeContentFileTransaction({
		paths,
		relativePath: baseline.targetPath,
		content: baseline.content,
		clock,
		op: "literature.claim_report",
		expected,
		validateReadback: (content) => {
			let parsed: unknown;
			try {
				parsed = JSON.parse(content);
			} catch {
				throw new WorkflowOperationError("IO_FAILED", "claim report readback is not valid JSON", {
					path: baseline.targetPath,
				});
			}
			const validation = validateStoredReport(parsed, {
				kind: CLAIM_REPORT_KIND,
				schemaVersion: CLAIM_REPORT_SCHEMA_VERSION,
			});
			if (!validation.valid) {
				throw new WorkflowOperationError("IO_FAILED", "claim report readback failed integrity check", {
					path: baseline.targetPath,
					errors: validation.errors,
				});
			}
		},
	});
	if (!result.ok) return result;
	return {
		ok: true,
		outcome: result.outcome,
		data: {
			changed: result.data.changed,
			...(result.data.backupRef !== undefined ? { backupRef: result.data.backupRef } : {}),
		},
		...(result.warnings ? { warnings: result.warnings } : {}),
	};
}

// ---------------------------------------------------------------------------
// Read-only summaries for inspect target=literature
// ---------------------------------------------------------------------------

export interface ClaimReportSummary {
	readonly path: string;
	readonly scope: "phase" | "project";
	readonly phaseId?: string;
	readonly valid: boolean;
	readonly tamperDetected: boolean;
	readonly errors: readonly string[];
	readonly stale: boolean;
	readonly staleReasons: readonly string[];
	readonly reportHash: string | null;
	readonly storedReportHash: string | null;
	readonly verdictCounts: Readonly<Record<ClaimReportVerdict, number>> | null;
	readonly severityCounts: Readonly<Record<ClaimReportSeverity, number>> | null;
	readonly totalClaims: number | null;
	readonly reviewedStateHash: string | null;
	readonly claimsHash: string | null;
	readonly generatedAt: string | null;
}

function emptyVerdictCounts(): Record<ClaimReportVerdict, number> {
	return { supported: 0, contradicted: 0, insufficient: 0, ambiguous: 0 };
}

function emptySeverityCounts(): Record<ClaimReportSeverity, number> {
	return { critical: 0, major: 0, minor: 0, info: 0 };
}

function summarizeStoredClaimReport(
	paths: StoragePaths,
	reportPath: string,
	currentStateHash: string | null,
	allRecords: readonly LoadedClaimRecord[] | null,
): ClaimReportSummary {
	let parsedFile: ReturnType<typeof parseStoredReportFile>;
	try {
		parsedFile = parseStoredReportFile(paths, reportPath, {
			kind: CLAIM_REPORT_KIND,
			schemaVersion: CLAIM_REPORT_SCHEMA_VERSION,
			maxBytes: CLAIM_REPORT_LIMITS.maxReportBytes,
		});
	} catch (error) {
		return {
			path: reportPath,
			scope: reportPath.startsWith("phases/") ? "phase" : "project",
			valid: false,
			tamperDetected: false,
			errors: [error instanceof Error ? error.message : String(error)],
			stale: false,
			staleReasons: [],
			reportHash: null,
			storedReportHash: null,
			verdictCounts: null,
			severityCounts: null,
			totalClaims: null,
			reviewedStateHash: null,
			claimsHash: null,
			generatedAt: null,
		};
	}
	if (!parsedFile.exists || !parsedFile.raw) {
		return {
			path: reportPath,
			scope: reportPath.startsWith("phases/") ? "phase" : "project",
			valid: false,
			tamperDetected: false,
			errors: ["report file missing or unreadable"],
			stale: false,
			staleReasons: [],
			reportHash: null,
			storedReportHash: null,
			verdictCounts: null,
			severityCounts: null,
			totalClaims: null,
			reviewedStateHash: null,
			claimsHash: null,
			generatedAt: null,
		};
	}
	const raw = isPlainRecord(parsedFile.raw) ? parsedFile.raw : {};
	const validation = parsedFile.validation;
	const valid = validation?.valid === true;
	const tamperDetected = validation?.tamperDetected === true;
	const errors = validation?.errors ?? ["report validation failed"];
	const phaseMatch = /^phases\/[^/]+\/records\/claim-report\.json$/.exec(reportPath);
	const scope: "phase" | "project" = phaseMatch ? "phase" : "project";
	const phaseId = typeof raw.phaseId === "string" ? raw.phaseId : undefined;
	const reviewedStateHash = typeof raw.reviewedStateHash === "string" ? raw.reviewedStateHash : null;
	const claimsHash = typeof raw.claimsHash === "string" ? raw.claimsHash : null;
	const storedReportHash = typeof raw.reportHash === "string" ? raw.reportHash : null;
	const staleReasons: string[] = [];
	if (valid && currentStateHash !== null && reviewedStateHash !== null && currentStateHash !== reviewedStateHash) {
		staleReasons.push("state changed since report was generated");
	}
	if (valid && claimsHash !== null) {
		if (allRecords === null) {
			staleReasons.push("cannot recompute claimsHash (claim-source records unreadable)");
		} else {
			let scoped =
				scope === "phase" && phaseId !== undefined
					? allRecords.filter((record) => record.phaseId === phaseId)
					: allRecords;
			const rawClaimIds = Array.isArray(raw.claimIds)
				? raw.claimIds.filter((item): item is string => typeof item === "string")
				: null;
			if (rawClaimIds !== null) {
				const filterSet = new Set(rawClaimIds);
				scoped = scoped.filter((record) => filterSet.has(record.claimId));
			}
			const recomputed = computeClaimsHash(scoped);
			if (recomputed !== claimsHash) staleReasons.push("claim-source records changed since report was generated");
		}
	}
	const rawVerdictCounts = isPlainRecord(raw.verdictCounts) ? raw.verdictCounts : null;
	const rawSeverityCounts = isPlainRecord(raw.severityCounts) ? raw.severityCounts : null;
	const verdictCounts = rawVerdictCounts
		? {
				...emptyVerdictCounts(),
				...Object.fromEntries(
					(CLAIM_SOURCE_VERDICTS as readonly string[]).map((key) => [
						key,
						typeof rawVerdictCounts[key] === "number" ? rawVerdictCounts[key] : 0,
					]),
				),
			}
		: null;
	const severityCounts = rawSeverityCounts
		? {
				...emptySeverityCounts(),
				...Object.fromEntries(
					(CLAIM_REPORT_SEVERITIES as readonly string[]).map((key) => [
						key,
						typeof rawSeverityCounts[key] === "number" ? rawSeverityCounts[key] : 0,
					]),
				),
			}
		: null;
	return {
		path: reportPath,
		scope,
		...(phaseId !== undefined ? { phaseId } : {}),
		valid,
		tamperDetected,
		errors,
		stale: staleReasons.length > 0,
		staleReasons,
		reportHash: valid && storedReportHash !== null ? storedReportHash : null,
		storedReportHash,
		verdictCounts,
		severityCounts,
		totalClaims: typeof raw.totalClaims === "number" ? raw.totalClaims : null,
		reviewedStateHash,
		claimsHash,
		generatedAt: typeof raw.generatedAt === "string" ? raw.generatedAt : null,
	};
}

export function readLiteratureClaimRecords(paths: StoragePaths): readonly LoadedClaimRecord[] {
	return readClaimRecordsStrict(paths).allRecords;
}

export function readClaimReportSummaries(
	paths: StoragePaths,
	currentStateHash: string | null,
): readonly ClaimReportSummary[] {
	let allRecords: readonly LoadedClaimRecord[] | null = null;
	try {
		allRecords = readClaimRecordsStrict(paths).allRecords;
	} catch {
		allRecords = null;
	}
	const targets: string[] = [];
	const addIfExists = (relativePath: string): void => {
		try {
			const exists = safeResolveProjectPath(paths, relativePath, { allowMissing: true }).exists;
			if (exists && !targets.includes(relativePath)) targets.push(relativePath);
		} catch {
			// surfaced below via summarize if path invalid
		}
	};
	addIfExists(CLAIM_REPORT_PROJECT_PATH);
	for (const phase of listPhaseRelativeDirectories(paths)) {
		addIfExists(`${phase.relativePath}/records/claim-report.json`);
	}
	// Also detect explicit invalid existing files (e.g. symlink) by probing known paths.
	const summaries = targets.map((target) => summarizeStoredClaimReport(paths, target, currentStateHash, allRecords));
	summaries.sort((a, b) => a.path.localeCompare(b.path));
	return summaries;
}

export function summarizeClaimSources(paths: StoragePaths, limit = 100): Record<string, unknown> {
	try {
		const read = readClaimRecordsStrict(paths);
		const verdictCounts = emptyVerdictCounts();
		for (const record of read.allRecords)
			if (
				!read.allRecords.some(
					(next) =>
						next.supersedes === record.claimId &&
						next.phaseId === record.phaseId &&
						(!record.statementId || !next.statementId || next.statementId === record.statementId),
				)
			)
				verdictCounts[record.verdict] += 1;
		return {
			path: CLAIM_SOURCE_RECORD_DIR,
			total: read.allRecords.length,
			verdictCounts,
			records: read.allRecords.slice(0, limit).map((record) => ({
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
				notesAreNotEvidence: true,
				recordPath: record.recordPath,
				recordHash: record.recordHash,
			})),
		};
	} catch (error) {
		// Fall back to P0 reader summary if records exist but stricter reading failed.
		let loose: ReturnType<typeof readClaimSourceRecords> = [];
		try {
			loose = readClaimSourceRecords(paths);
		} catch {
			return {
				path: CLAIM_SOURCE_RECORD_DIR,
				total: 0,
				verdictCounts: emptyVerdictCounts(),
				records: [],
				errors: [error instanceof Error ? error.message : String(error)],
			};
		}
		const verdictCounts = emptyVerdictCounts();
		for (const record of loose) {
			if (isClaimVerdict(record.verdict)) verdictCounts[record.verdict] += 1;
		}
		const records = loose.slice(0, limit).map((record) => {
			const locator = typeof record.locator === "string" ? record.locator.trim() : "";
			return {
				claimId: record.claimId,
				...(typeof record.statementId === "string" ? { statementId: record.statementId } : {}),
				phaseId: record.phaseId,
				verdict: record.verdict,
				locator,
				hasLocator: locator.length > 0,
				source: record.source,
				notes: typeof record.notes === "string" ? record.notes : null,
				notesAreNotEvidence: true,
				...(typeof record.version === "string" ? { version: record.version } : {}),
				...(typeof record.sourceKind === "string" ? { sourceKind: record.sourceKind } : {}),
				...(typeof record.readDepth === "string" ? { readDepth: record.readDepth } : {}),
				...(typeof record.quote === "string" ? { quote: record.quote } : {}),
				...(typeof record.context === "string" ? { context: record.context } : {}),
				...(typeof record.retrievedAt === "string" ? { retrievedAt: record.retrievedAt } : {}),
				...(typeof record.contentHash === "string" ? { contentHash: record.contentHash } : {}),
				...(typeof record.supersedes === "string" ? { supersedes: record.supersedes } : {}),
				recordPath: `records/claim-sources/${record.claimId}.json`,
			};
		});
		return {
			path: CLAIM_SOURCE_RECORD_DIR,
			total: loose.length,
			verdictCounts,
			records,
			errors: [error instanceof Error ? error.message : String(error)],
		};
	}
}
