// Shared read-only semantic view for records + decisions (R2/R3/SEM-1/SEM-4).
//
// Used by resume, the compaction anchor (host/context.ts), inspect and health so
// every entry point presents the same facts: parsed selected-result details,
// evidence grading, archive pointer readback, phase-scoped decisions, and stale
// synthesis-cache detection. Never writes state or project files.

import { createHash } from "node:crypto";
import type { PgStateV1, WorkflowNode } from "../contracts/state.ts";
import { queryDiscussionContent } from "../discussions/index.ts";
import { existsSync } from "../files.ts";
import type { ResolvedPhaseDir } from "../phase/index.ts";
import { latestWithdrawnDecisionIds } from "../save-work/index.ts";

import { readProjectFile, resolvePathInsideRoot, type StoragePaths } from "../storage/index.ts";

import {
	type ClaimSourceRecord,
	parseResultRecord,
	type RecordVerified,
	type ResultRecord,
	type StoredResultOutcome,
} from "./index.ts";

import { assessRecordEvidence, type EvidenceStatus } from "./verification.ts";

export type ResultRecordState = "active" | "archived" | "missing";

export interface EvidenceCheckView {
	readonly ref: string;
	readonly status: EvidenceStatus;
	readonly detail: string;
	readonly scope?: string;
	readonly method?: string;
	readonly verdict?: "passed" | "failed";
	readonly objectRef?: string;
	readonly objectVersion?: string;
	readonly contentHash?: string;
}

export interface ResultRecordView {
	readonly id: string;
	readonly phaseId: string;
	readonly qualifiedId: string;
	readonly schemaVersion: string;
	readonly kind: ResultRecord["kind"];
	/** "unrecorded" is the read-only legacy display for missing outcome fields. */
	readonly outcome: StoredResultOutcome;
	readonly description: string;
	readonly equation: string | null;
	readonly units: string | null;
	readonly validity: string | null;
	readonly phase: string;
	readonly planId: string | null;
	readonly verified: RecordVerified;
	readonly verifiedNote: string | null;
	readonly evidenceRefs: readonly string[];
	readonly evidenceStatus: EvidenceStatus;
	readonly evidenceDetail: string;
	readonly evidenceScope?: string;
	readonly evidenceMethod?: string;
	readonly evidenceVerdict?: "passed" | "failed";
	readonly evidenceObjectRef?: string;
	readonly evidenceObjectVersion?: string;
	readonly evidenceChecks?: readonly EvidenceCheckView[];
	readonly recordState: ResultRecordState;
	readonly recordPath: string;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly warnings?: readonly string[];
}

export interface ClaimSourceView extends ClaimSourceRecord {
	readonly qualifiedId: string;
}

export interface DecisionView {
	readonly id: string;
	readonly phaseId: string;
	readonly qualifiedId: string;
	readonly status: string;
	readonly summary: string;
	readonly reason?: string | null;
	readonly scope?: string | null;
	readonly reconsiderIf?: string | null;
	readonly supersedes?: string | null;
	readonly reopens?: string | null;
}

export interface RejectedRouteView {
	readonly id: string;
	readonly phaseId: string;
	readonly qualifiedId: string;
	readonly summary: string;
	readonly reason: string | null;
	readonly scope: string | null;
	readonly reconsiderIf: string | null;
}

export interface PhaseDecisionContext {
	readonly path: string | null;
	readonly exists: boolean;
	readonly current: readonly DecisionView[];
	readonly pending: readonly DecisionView[];
	readonly rejectedRoutes: readonly RejectedRouteView[];
	readonly reopenedDecisions: readonly DecisionView[];
	readonly historyCount: number;
	readonly cacheStale: boolean;
	readonly warnings: readonly string[];
}

export function claimSourceView(record: ClaimSourceRecord): ClaimSourceView {
	return { ...record, qualifiedId: `${record.phaseId}:${record.claimId}` };
}

function evidenceFields(
	paths: StoragePaths,
	record: Pick<ResultRecord, "verified" | "evidenceRefs">,
): Pick<
	ResultRecordView,
	| "evidenceStatus"
	| "evidenceDetail"
	| "evidenceScope"
	| "evidenceMethod"
	| "evidenceVerdict"
	| "evidenceObjectRef"
	| "evidenceObjectVersion"
	| "evidenceChecks"
> & {
	readonly warnings: readonly string[];
} {
	const assessment = assessRecordEvidence(paths, {
		verified: record.verified,
		evidenceRefs: record.evidenceRefs,
	});
	const checks: EvidenceCheckView[] = assessment.checks.map((check) => ({
		ref: check.ref,
		status: check.status,
		detail: check.detail,
		...(check.scope !== undefined ? { scope: check.scope } : {}),
		...(check.method !== undefined ? { method: check.method } : {}),
		...(check.verdict !== undefined ? { verdict: check.verdict } : {}),
		...(check.objectRef !== undefined ? { objectRef: check.objectRef } : {}),
		...(check.objectVersion !== undefined ? { objectVersion: check.objectVersion } : {}),
		...(check.contentHash !== undefined ? { contentHash: check.contentHash } : {}),
	}));
	const chosen = assessment.checks.find((check) => check.status === assessment.status) ?? assessment.checks[0];
	return {
		evidenceStatus: assessment.status,
		evidenceDetail: assessment.detail,
		...(assessment.scope !== undefined ? { evidenceScope: assessment.scope } : {}),
		...(assessment.method !== undefined ? { evidenceMethod: assessment.method } : {}),
		...(assessment.verdict !== undefined ? { evidenceVerdict: assessment.verdict } : {}),
		...(chosen?.objectRef !== undefined ? { evidenceObjectRef: chosen.objectRef } : {}),
		...(chosen?.objectVersion !== undefined ? { evidenceObjectVersion: chosen.objectVersion } : {}),
		...(checks.length > 0 ? { evidenceChecks: checks } : {}),
		warnings: assessment.warnings,
	};
}

function missingEvidenceWarnings(paths: StoragePaths, record: Pick<ResultRecord, "id" | "evidenceRefs">): string[] {
	const out: string[] = [];
	for (const ref of record.evidenceRefs) {
		if (/^https?:\/\//i.test(ref) || /^[0-9]+(?:\.[0-9]+)*:R[0-9]+$/.test(ref)) continue;
		try {
			const resolved = resolvePathInsideRoot(paths.projectRoot, ref, { allowMissing: true });
			if (!existsSync(resolved.absolutePath)) {
				out.push(`result ${record.id} references missing evidence: ${ref}`);
			}
		} catch {
			out.push(`result ${record.id} references unreadable evidence: ${ref}`);
		}
	}
	return out;
}

export function buildActiveResultView(
	paths: StoragePaths,
	record: ResultRecord,
	parseWarnings?: readonly string[],
): ResultRecordView {
	const { warnings: assessmentWarnings, ...evidence } = evidenceFields(paths, record);
	const warnings = [...(parseWarnings ?? []), ...assessmentWarnings];
	if (record.verified !== "machine-checked") {
		warnings.push(...missingEvidenceWarnings(paths, record));
	}
	if (
		record.verified === "machine-checked" &&
		evidence.evidenceStatus !== "passed" &&
		evidence.evidenceStatus !== "failed"
	) {
		warnings.push(
			`result ${record.id} claims machine-checked but evidence is ${evidence.evidenceStatus}: ${evidence.evidenceDetail}`,
		);
	}
	return {
		...record,
		phaseId: record.phase,
		qualifiedId: `${record.phase}:${record.id}`,
		...evidence,
		recordState: "active",
		recordPath: `records/${record.id}.json`,
		...(warnings.length > 0 ? { warnings } : {}),
	};
}

function missingResultView(
	nodeId: string,
	resultId: string,
	options: {
		readonly description?: string;
		readonly recordPath: string;
		readonly warning: string;
		readonly phase?: string;
	},
): ResultRecordView {
	const phase = options.phase ?? nodeId;
	return {
		id: resultId,
		phaseId: nodeId,
		qualifiedId: `${nodeId}:${resultId}`,
		schemaVersion: "pg-record-1",
		kind: "result",
		outcome: "unrecorded",
		description: options.description ?? "(record unavailable)",
		equation: null,
		units: null,
		validity: null,
		phase,
		planId: null,
		verified: "unverified",
		verifiedNote: null,
		evidenceRefs: [],
		evidenceStatus: "missing",
		evidenceDetail: "record file missing or unreadable",
		recordState: "missing",
		recordPath: options.recordPath,
		createdAt: "",
		updatedAt: "",
		warnings: [options.warning],
	};
}

function readRecordFile(
	paths: StoragePaths,
	relativePath: string,
): { readonly record: ResultRecord; readonly warnings: readonly string[] } | null {
	try {
		const text = readProjectFile(paths, relativePath);
		if (text === null) return null;
		return parseResultRecord(JSON.parse(text), relativePath);
	} catch {
		return null;
	}
}

/** Verify an archived file against its package MANIFEST.json entry (pointer-based, no dir scan). */
export function verifyArchiveManifestEntry(
	paths: StoragePaths,
	archivedRef: string,
	content: string,
): { readonly ok: true } | { readonly ok: false; readonly detail: string } {
	const filesMarker = archivedRef.indexOf("/files/");
	if (filesMarker < 0) return { ok: true };
	const packageDir = archivedRef.slice(0, filesMarker);
	const manifestRel = `${packageDir}/MANIFEST.json`;
	try {
		const raw = readProjectFile(paths, manifestRel);
		if (raw === null) return { ok: false, detail: `archive manifest missing: ${manifestRel}` };
		const manifest = JSON.parse(raw) as { files?: unknown };
		const packagePath = archivedRef.slice(filesMarker + 1);
		const files = Array.isArray(manifest.files) ? manifest.files : [];
		const entry = files.find(
			(item) =>
				typeof item === "object" &&
				item !== null &&
				(item as { packagePath?: unknown }).packagePath === packagePath,
		) as { sha256?: unknown } | undefined;
		if (!entry || typeof entry.sha256 !== "string") {
			return { ok: false, detail: `archive manifest entry missing for ${packagePath}` };
		}
		const actual = createHash("sha256").update(content).digest("hex");
		const expected = entry.sha256.startsWith("sha256:") ? entry.sha256.slice(7) : entry.sha256;
		if (actual !== expected) return { ok: false, detail: `archive manifest hash mismatch for ${packagePath}` };
		return { ok: true };
	} catch {
		return { ok: false, detail: `archive manifest invalid: ${manifestRel}` };
	}
}

export interface ResolvedResultPointer {
	readonly view: ResultRecordView;
	readonly warnings: readonly string[];
}

/** Resolve a selected/recordId pointer (active file first, then archived ref). */
export function resolveResultPointerView(
	paths: StoragePaths,
	state: PgStateV1,
	nodeId: string,
	resultId: string,
): ResolvedResultPointer | null {
	const node = state.workflow.nodes.find((item) => item.id === nodeId);
	if (!node) return null;
	const pointer = node.results.find((item) => item.id === resultId);
	const refs = pointer?.refs ?? [];
	const activePath = `records/${resultId}.json`;
	// 1) Active record file (authoritative, not archived).
	const active = readRecordFile(paths, activePath);
	if (active !== null) {
		const view = buildActiveResultView(paths, active.record, active.warnings);
		return { view, warnings: view.warnings ?? [] };
	}
	// 2) Existing state pointers to an archived copy (never scan archived/).
	const archivedRef = refs.find((ref) => typeof ref === "string" && ref.startsWith("archived/"));
	if (archivedRef !== undefined) {
		let archivedText: string | null = null;
		try {
			archivedText = readProjectFile(paths, archivedRef);
		} catch {
			archivedText = null;
		}
		let manifestIssue: string | null = null;
		if (archivedText !== null) {
			const verified = verifyArchiveManifestEntry(paths, archivedRef, archivedText);
			if (!verified.ok) manifestIssue = verified.detail;
		}
		const archived =
			archivedText !== null && manifestIssue === null
				? (() => {
						try {
							return parseResultRecord(JSON.parse(archivedText), archivedRef);
						} catch {
							return null;
						}
					})()
				: null;
		if (archived !== null) {
			const record = archived.record;
			const { warnings: assessmentWarnings, ...evidence } = evidenceFields(paths, record);
			const warnings = [...archived.warnings, ...assessmentWarnings];
			if (record.verified !== "machine-checked") {
				warnings.push(...missingEvidenceWarnings(paths, record));
			}
			if (
				record.verified === "machine-checked" &&
				evidence.evidenceStatus !== "passed" &&
				evidence.evidenceStatus !== "failed"
			) {
				warnings.push(
					`result ${record.id} claims machine-checked but evidence is ${evidence.evidenceStatus}: ${evidence.evidenceDetail}`,
				);
			}
			const view: ResultRecordView = {
				...record,
				phaseId: record.phase,
				qualifiedId: `${record.phase}:${record.id}`,
				...evidence,
				recordState: "archived",
				recordPath: archivedRef,
				...(warnings.length > 0 ? { warnings } : {}),
			};
			return { view, warnings };
		}
		const reason = manifestIssue ?? "file missing or unreadable";
		const warning = `archived record unavailable for ${nodeId}:${resultId} at ${archivedRef} (${reason})`;
		const view = missingResultView(nodeId, resultId, {
			description: pointer?.summary,
			recordPath: archivedRef,
			warning,
			phase: nodeId,
		});
		return { view, warnings: [warning] };
	}
	if (pointer !== undefined) {
		const warning = `result record unavailable for ${nodeId}:${resultId} (no active file or archived pointer)`;
		const view = missingResultView(nodeId, resultId, {
			description: pointer.summary,
			recordPath: activePath,
			warning,
			phase: nodeId,
		});
		return { view, warnings: [warning] };
	}
	return null;
}

/** Resolve selected result pointers for a phase (phase-scoped, ordered by state). */
export function collectSelectedResultViews(
	paths: StoragePaths,
	state: PgStateV1,
	phaseId: string,
): { readonly views: ResultRecordView[]; readonly warnings: string[] } {
	const views: ResultRecordView[] = [];
	const warnings: string[] = [];
	const seen = new Set<string>();
	for (const selected of state.currentSynthesis.selectedResults) {
		if (selected.nodeId !== phaseId) continue;
		const key = `${selected.nodeId}:${selected.resultId}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const resolved = resolveResultPointerView(paths, state, selected.nodeId, selected.resultId);
		if (resolved === null) {
			const warning = `selected result pointer unresolved: ${key}`;
			views.push(
				missingResultView(selected.nodeId, selected.resultId, {
					recordPath: `records/${selected.resultId}.json`,
					warning,
				}),
			);
			warnings.push(warning);
			continue;
		}
		views.push(resolved.view);
		warnings.push(...resolved.warnings);
	}
	return { views, warnings };
}

/** Find a result record (active or archived by state pointer) for inspect recordId. */
export function findResultViewsByPointer(
	paths: StoragePaths,
	state: PgStateV1,
	input: { readonly phaseId?: string; readonly recordId?: string },
): { readonly views: ResultRecordView[]; readonly warnings: string[] } {
	const views: ResultRecordView[] = [];
	const warnings: string[] = [];
	for (const node of state.workflow.nodes) {
		if (input.phaseId !== undefined && node.id !== input.phaseId) continue;
		for (const pointer of node.results) {
			if (input.recordId !== undefined && pointer.id !== input.recordId) continue;
			const resolved = resolveResultPointerView(paths, state, node.id, pointer.id);
			if (resolved === null) continue;
			views.push(resolved.view);
			warnings.push(...resolved.warnings);
		}
	}
	return { views, warnings };
}

// ---------------------------------------------------------------------------
// Decisions (SEM-1 / SEM-2)
// ---------------------------------------------------------------------------

function decisionView(
	phaseId: string,
	entry: {
		readonly id: string;
		readonly summary: string;
		readonly effectiveStatus: string;
		readonly reason?: string | null;
		readonly scope?: string | null;
		readonly reconsiderIf?: string | null;
		readonly supersedes?: string | null;
		readonly reopens?: string | null;
	},
): DecisionView {
	return {
		id: entry.id,
		phaseId,
		qualifiedId: `${phaseId}:${entry.id}`,
		status: entry.effectiveStatus,
		summary: entry.summary,
		...(entry.reason !== undefined ? { reason: entry.reason } : {}),
		...(entry.scope !== undefined ? { scope: entry.scope } : {}),
		...(entry.reconsiderIf !== undefined ? { reconsiderIf: entry.reconsiderIf } : {}),
		...(entry.supersedes !== undefined ? { supersedes: entry.supersedes } : {}),
		...(entry.reopens !== undefined ? { reopens: entry.reopens } : {}),
	};
}

export function buildPhaseDecisionContext(
	paths: StoragePaths,
	state: PgStateV1,
	node: WorkflowNode,
	phaseDir: ResolvedPhaseDir | null,
): PhaseDecisionContext {
	const relative = phaseDir ? `${phaseDir.relativePath}/${node.id}-DISCUSSION.md` : null;
	const content = relative !== null ? readProjectFile(paths, relative) : null;
	const warnings: string[] = [];
	if (content === null || content.trim().length === 0) {
		// No discussion originals: fall back to the state cache filtered to this phase.
		const cached = state.currentSynthesis.activeDecisions
			.filter((item) => item.nodeId === node.id)
			.map((item) => ({
				id: item.id,
				phaseId: node.id,
				qualifiedId: `${node.id}:${item.id}`,
				status: "decided",
				summary: item.summary,
			}));
		return {
			path: relative,
			exists: false,
			current: cached,
			pending: [],
			rejectedRoutes: [],
			reopenedDecisions: [],
			historyCount: 0,
			cacheStale: false,
			warnings,
		};
	}
	let query: ReturnType<typeof queryDiscussionContent>;
	try {
		query = queryDiscussionContent(content);
	} catch (error) {
		warnings.push(`discussion file invalid: ${error instanceof Error ? error.message : String(error)}`);
		const cached = state.currentSynthesis.activeDecisions
			.filter((item) => item.nodeId === node.id)
			.map((item) => ({
				id: item.id,
				phaseId: node.id,
				qualifiedId: `${node.id}:${item.id}`,
				status: "decided",
				summary: item.summary,
			}));
		return {
			path: relative,
			exists: true,
			current: cached,
			pending: [],
			rejectedRoutes: [],
			reopenedDecisions: [],
			historyCount: 0,
			cacheStale: false,
			warnings,
		};
	}
	const withdrawn = latestWithdrawnDecisionIds(readProjectFile(paths, "CONTEXT.md") ?? "", node.id);
	const local = state.currentSynthesis.activeDecisions.filter(
		(item) => item.nodeId === node.id && item.refs.includes(relative!),
	);
	const current = query.current.flatMap((entry) => {
		const row = local.find(
			(item) =>
				item.summary.startsWith("[" + entry.id + "]") || item.summary.startsWith("[save-work " + entry.id + "]"),
		);
		if (entry.effectiveStatus !== "decided" || (!row && withdrawn.has(entry.id))) return [];
		const view = decisionView(node.id, entry);
		return [
			row
				? {
						...view,
						id: row.id,
						qualifiedId: node.id + ":" + row.id,
						summary: row.summary.startsWith("[save-work ") ? row.summary : view.summary,
					}
				: view,
		];
	});
	const extra = state.currentSynthesis.activeDecisions
		.filter((item) => item.nodeId === node.id && !item.refs.includes(relative!))
		.map((item) => ({
			id: item.id,
			phaseId: node.id,
			qualifiedId: node.id + ":" + item.id,
			status: "decided",
			summary: item.summary,
		}));
	const pending = query.pending.map((entry) => decisionView(node.id, entry));
	const rejectedRoutes: RejectedRouteView[] = query.entries
		.filter((entry) => entry.status === "rejected" || entry.type === "rejection")
		.map((entry) => ({
			id: entry.id,
			phaseId: node.id,
			qualifiedId: `${node.id}:${entry.id}`,
			summary: entry.summary,
			reason: entry.reason,
			scope: entry.scope,
			reconsiderIf: entry.reconsiderIf,
		}));
	const reopenedDecisions = pending.map((entry) => ({
		...entry,
		status: "reopened",
	}));

	// Detect stale synthesis cache vs discussion originals (read-only; never rewritten).
	const cachedIds = state.currentSynthesis.activeDecisions
		.filter((item) => item.nodeId === node.id)
		.map((item) => item.id)
		.sort();
	const expectedIds = [...current, ...extra].map((item) => item.id).sort();
	const cacheStale = JSON.stringify(cachedIds) !== JSON.stringify(expectedIds);
	if (cacheStale) {
		warnings.push(
			`activeDecisions cache is stale for phase ${node.id}: derived [${expectedIds.join(",")}] from discussion originals vs cached [${cachedIds.join(",")}]; read view uses originals (no write-back)`,
		);
	}
	return {
		path: relative,
		exists: true,
		current: [...current, ...extra],
		pending,
		rejectedRoutes,
		reopenedDecisions,
		historyCount: query.entries.length,
		cacheStale,
		warnings,
	};
}
