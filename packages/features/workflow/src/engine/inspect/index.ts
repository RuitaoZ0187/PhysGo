// Read-only bounded inspection (P0 read op `inspect`).
// Targets: state, phase, plan, roadmap, context, project, discussion, records,
// archive, guides, logic-memory, references. Never writes/scans large trees.

import { createHash } from "node:crypto";
import { join } from "node:path";
import { listArchive, showArchivePackage, verifyArchive } from "../archive/index.ts";
import { readLogicMemory } from "../computation/logic-memory.ts";
import type { ClockPort, WorkflowResult } from "../contracts/ports.ts";
import { WorkflowOperationError } from "../contracts/ports.ts";
import { PLAN_ID_PATTERN } from "../contracts/state.ts";
import { listFormalDiscussions } from "../discussions/formal.ts";
import { queryDiscussionContent } from "../discussions/index.ts";
import { existsSync, readdirSync, readFileSync } from "../files.ts";

import { listGuideFiles, readLivingDoc, readManagedSection, validateManagedMarkers } from "../living-docs/index.ts";

import {
	checkCurrentPlanResolution,
	findNode,
	findPhaseDirectory,
	listPhases,
	resolveCurrentPlan,
} from "../phase/index.ts";

import { readPlan } from "../plan/index.ts";

import {
	listResultRecords,
	readCheckpointContent,
	readClaimSourceRecords,
	searchResultRecords,
} from "../records/index.ts";

import {
	buildActiveResultView,
	claimSourceView,
	findResultViewsByPointer,
	type ResultRecordView,
} from "../records/view.ts";

import { lookupReference, readReferenceLibrary } from "../references/index.ts";

import { readLegacyReferences } from "../references/legacy.ts";

import { failFromError, okRead } from "../result.ts";

import { readLatestReviewRecord } from "../review/index.ts";

import { loadStateOrThrow } from "../state/owner.ts";

import { validatePgStateV1 } from "../state/validate.ts";

import { readProjectFile, resolvePathInsideRoot, resolveStoragePaths, type StoragePaths } from "../storage/index.ts";

export type InspectTarget =
	| "state"
	| "phase"
	| "plan"
	| "roadmap"
	| "context"
	| "project"
	| "discussion"
	| "records"
	| "archive"
	| "guides"
	| "logic-memory"
	| "references";

export interface InspectInput {
	readonly projectRoot: string;
	readonly target: InspectTarget;
	readonly phaseId?: string;
	readonly planId?: string;
	readonly recordId?: string;
	readonly recordKind?: string;
	readonly packageId?: string;
	readonly action?: "list" | "show" | "verify";
	readonly query?: string;
	readonly currentOnly?: boolean;
	readonly includeArchived?: boolean;
	readonly computeDir?: string;
	/** Host-resolved computeDir path for a configured id (never a model-supplied path). */
	readonly computeDirPath?: string;
	readonly guide?: string;
	readonly limit?: number;
}

function hashText(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function boundLimit(value: unknown): number {
	if (value === undefined) return 50;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 100) {
		throw new WorkflowOperationError("INVALID_INPUT", "limit must be an integer 1..100");
	}
	return value;
}

function requirePhaseId(phaseId: unknown, target: string): string {
	if (typeof phaseId !== "string" || phaseId.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", `inspect target=${target} requires phaseId`);
	}
	return phaseId;
}

function inspectPhase(
	paths: StoragePaths,
	state: ReturnType<typeof loadStateOrThrow>["state"],
	input: InspectInput,
): unknown {
	if (input.phaseId !== undefined) {
		const node = findNode(state, input.phaseId);
		if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${input.phaseId}`);
		const phaseDir = findPhaseDirectory(paths, node.id);
		const plan = readPlan(paths, node);
		const files: string[] = [];
		if (phaseDir) {
			try {
				const limit = boundLimit(input.limit);
				for (const entry of readdirSync(phaseDir.absolutePath, { withFileTypes: true }).slice(0, limit)) {
					files.push(`${phaseDir.relativePath}/${entry.name}`);
				}
			} catch {
				// bounded best effort
			}
		}
		const closePath = phaseDir ? `${phaseDir.relativePath}/CLOSE.json` : null;
		const archiveStub = phaseDir ? `${phaseDir.relativePath}/ARCHIVED.md` : null;
		const summaryPath = phaseDir ? `${phaseDir.relativePath}/${node.id}-SUMMARY.md` : null;
		const review = readLatestReviewRecord(paths, node.id);
		return {
			phase: {
				id: node.id,
				kind: node.kind,
				status: node.status,
				title: node.title,
				oneLine: node.oneLine,
				keyInfo: node.keyInfo,
				directory: phaseDir?.relativePath ?? null,
			},
			currentPlan: {
				planId: plan.planId,
				planState: plan.planState,
				path: plan.relativePath,
				exists: plan.exists,
			},
			files,
			summaryPath,
			close:
				closePath && existsSync(join(paths.projectRoot, ...closePath.split("/")))
					? JSON.parse(readProjectFile(paths, closePath) ?? "null")
					: null,
			archiveStub:
				archiveStub && existsSync(join(paths.projectRoot, ...archiveStub.split("/"))) ? archiveStub : null,
			latestReview: {
				exists: review.exists,
				path: review.path,
				summary: review.record?.summary ?? null,
				verdict: review.record?.verdict ?? null,
				kind: review.record?.kind ?? null,
				contentHash: review.record?.contentHash ?? null,
			},
		};
	}
	const phases = listPhases(paths, state);
	if (!phases.ok) throw new WorkflowOperationError(phases.error.code, phases.error.message);
	const nodes =
		input.includeArchived === true ? phases.data : phases.data.filter((item) => item.status !== "archived");
	return { phases: nodes.slice(0, boundLimit(input.limit)) };
}

function inspectPlan(
	paths: StoragePaths,
	state: ReturnType<typeof loadStateOrThrow>["state"],
	input: InspectInput,
): unknown {
	const phaseId = requirePhaseId(input.phaseId, "plan");
	const node = findNode(state, phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
	const phaseDir = findPhaseDirectory(paths, phaseId);
	if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found: ${phaseId}`);
	if (input.planId !== undefined && input.planId !== node.keyInfo.currentPlan) {
		if (
			typeof input.planId !== "string" ||
			!PLAN_ID_PATTERN.test(input.planId) ||
			!input.planId.startsWith(`${phaseId}-`)
		) {
			throw new WorkflowOperationError("INVALID_INPUT", `invalid planId: ${String(input.planId)}`);
		}
		const relativePath = `${phaseDir.relativePath}/${input.planId}-PLAN.md`;
		const resolved = resolvePathInsideRoot(paths.projectRoot, relativePath, { allowMissing: true });
		const exists = existsSync(resolved.absolutePath);
		const content = exists ? readFileSync(resolved.absolutePath, "utf8") : null;
		return {
			phaseId,
			planId: input.planId,
			current: false,
			path: relativePath,
			exists,
			hash: content !== null ? `sha256:${hashText(content)}` : null,
			content,
			planState: node.keyInfo.planState,
			summary:
				content
					?.split(/\r?\n/)
					.find((line) => line.trim().length > 0)
					?.slice(0, 200) ?? null,
		};
	}
	const check = checkCurrentPlanResolution(paths, node);
	const plan = resolveCurrentPlan(paths, node);
	const content = plan?.exists ? readFileSync(plan.absolutePath, "utf8") : null;
	return {
		phaseId,
		planId: plan?.planId ?? node.keyInfo.currentPlan,
		current: true,
		path: plan?.relativePath ?? null,
		exists: plan?.exists ?? false,
		hash: content !== null ? `sha256:${hashText(content)}` : null,
		content,
		planState: node.keyInfo.planState,
		resolution: { ok: check.ok, reason: check.reason ?? null },
		summary:
			content
				?.split(/\r?\n/)
				.find((line) => line.trim().length > 0)
				?.slice(0, 200) ?? null,
	};
}

function inspectDoc(paths: StoragePaths, relativePath: string): unknown {
	const exists = existsSync(join(paths.projectRoot, ...relativePath.split("/")));
	const content = exists ? readLivingDoc(paths, relativePath) : "";
	const sections: Record<string, string | null> = {};
	for (const id of ["phases", "overview", "recent", "handoff"]) {
		try {
			const value = readManagedSection(content, id);
			if (value !== null) sections[id] = value;
		} catch {
			// audit reports malformed markers
		}
	}
	return {
		path: relativePath,
		exists,
		content,
		managedSections: sections,
		audit: { markerIssues: validateManagedMarkers(content) },
	};
}

function inspectDiscussion(
	paths: StoragePaths,
	state: ReturnType<typeof loadStateOrThrow>["state"],
	input: InspectInput,
): unknown {
	const phaseId = requirePhaseId(input.phaseId, "discussion");
	const node = findNode(state, phaseId);
	if (!node) throw new WorkflowOperationError("NOT_FOUND", `phase not found: ${phaseId}`);
	const phaseDir = findPhaseDirectory(paths, phaseId);
	if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found: ${phaseId}`);
	const relativePath = `${phaseDir.relativePath}/${phaseId}-DISCUSSION.md`;
	const content = readProjectFile(paths, relativePath);
	const query = queryDiscussionContent(content);
	const qualify = (entry: (typeof query.entries)[number]) => ({
		...entry,
		phaseId,
		qualifiedId: `${phaseId}:${entry.id}`,
	});
	const entries = query.entries.map(qualify);
	const effective = query.current.map(qualify);
	const pending = query.pending.map(qualify);
	const formal = listFormalDiscussions(paths.projectRoot, phaseId, phaseDir.relativePath);
	return {
		phaseId,
		path: relativePath,
		exists: content !== null,
		entries,
		effective,
		current: input.currentOnly === true ? effective : undefined,
		pending,
		totalEntries: entries.length,
		historyCount: entries.length,
		formal: formal.documents.map((doc) => ({
			id: doc.id,
			title: doc.title,
			status: doc.status,
			summary: doc.summary,
			updatedAt: doc.updatedAt,
			entries: doc.entries.length,
			refs: doc.refs,
			path: doc.path,
		})),
		...(formal.warnings.length > 0 ? { formalWarnings: formal.warnings } : {}),
	};
}

function inspectRecords(
	paths: StoragePaths,
	state: ReturnType<typeof loadStateOrThrow>["state"],
	input: InspectInput,
): unknown {
	const limit = boundLimit(input.limit);
	if (input.recordKind === "claim-source") {
		const claims = readClaimSourceRecords(paths);
		let filtered = input.phaseId ? claims.filter((item) => item.phaseId === input.phaseId) : claims;
		if (input.recordId) filtered = filtered.filter((item) => item.claimId === input.recordId);
		return {
			kind: "claim-source",
			records: filtered.slice(0, limit).map((record) => claimSourceView(record)),
			total: filtered.length,
		};
	}
	if (input.recordKind === "review") {
		const phaseId = requirePhaseId(input.phaseId, "records.review");
		const latest = readLatestReviewRecord(paths, phaseId);
		return { kind: "review", path: latest.path, record: latest.record, validationErrors: latest.validationErrors };
	}
	if (input.recordKind === "close") {
		const phaseId = requirePhaseId(input.phaseId, "records.close");
		const phaseDir = findPhaseDirectory(paths, phaseId);
		if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found: ${phaseId}`);
		const relative = `${phaseDir.relativePath}/CLOSE.json`;
		const raw = readProjectFile(paths, relative);
		if (raw === null) return { kind: "close", path: relative, exists: false, record: null };
		return { kind: "close", path: relative, exists: true, record: JSON.parse(raw) };
	}
	if (input.recordKind === "checkpoint") {
		const phaseId = requirePhaseId(input.phaseId, "records.checkpoint");
		const phaseDir = findPhaseDirectory(paths, phaseId);
		if (!phaseDir) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found: ${phaseId}`);
		const content = readCheckpointContent(paths, phaseDir.relativePath);
		return {
			kind: "checkpoint",
			path: `${phaseDir.relativePath}/work/CHECKPOINTS.md`,
			exists: content !== null,
			content,
		};
	}
	const result = listResultRecords(paths);
	if (!result.ok) throw new WorkflowOperationError(result.error.code, result.error.message);
	let records = result.data;
	if (input.phaseId) records = records.filter((record) => record.phase === input.phaseId);
	if (input.recordId) records = records.filter((record) => record.id === input.recordId);
	if (input.query) records = searchResultRecords(records, input.query);
	let views: readonly ResultRecordView[] = records.map((record) => buildActiveResultView(paths, record));
	const warnings = [...(result.warnings ?? [])];
	if (input.recordId && views.length === 0) {
		const pointer = findResultViewsByPointer(paths, state, {
			...(input.phaseId !== undefined ? { phaseId: input.phaseId } : {}),
			recordId: input.recordId,
		});
		views = pointer.views;
		warnings.push(...pointer.warnings);
	}
	const mergedWarnings = [...new Set(warnings)];
	return {
		kind: "result",
		records: views.slice(0, limit),
		total: views.length,
		stateResultPointers: state.workflow.nodes.flatMap((node) =>
			node.results.map((item) => ({
				nodeId: node.id,
				resultId: item.id,
				summary: item.summary,
				status: item.status,
				refs: item.refs,
			})),
		),
		warnings: mergedWarnings,
	};
}

function inspectGuides(paths: StoragePaths, input: InspectInput): unknown {
	if (input.guide !== undefined) {
		const raw = String(input.guide);
		const relativePath = raw.startsWith("guides/") ? raw : `guides/${raw}`;
		const content = readLivingDoc(paths, relativePath);
		return { path: relativePath, exists: existsSync(join(paths.projectRoot, ...relativePath.split("/"))), content };
	}
	const guides = listGuideFiles(paths);
	if (!guides.ok) throw new WorkflowOperationError(guides.error.code, guides.error.message);
	return { guides: guides.data };
}

function inspectLogicMemory(input: InspectInput): unknown {
	if (typeof input.computeDirPath !== "string" || input.computeDirPath.length === 0) {
		if (input.computeDir !== undefined) {
			throw new WorkflowOperationError("PATH_DENIED", "computeDir must be a configured id resolved by the host");
		}
		throw new WorkflowOperationError("INVALID_INPUT", "inspect logic-memory requires an authorized computeDir id");
	}
	const result = readLogicMemory(input.computeDirPath);
	return {
		computeDir: input.computeDir ?? null,
		path: result.path,
		exists: result.exists,
		content: result.content,
		chars: result.chars,
		hash: result.hash,
		bytes: result.content !== null ? Buffer.byteLength(result.content, "utf8") : 0,
		guidance: result.guidance,
		warnings: result.warnings,
	};
}

function inspectReferences(paths: StoragePaths, input: InspectInput): unknown {
	const limit = boundLimit(input.limit);
	const legacyReferences = (() => {
		const scan = readLegacyReferences(paths, { query: input.query, limit });
		if (!scan.ok) {
			if (
				scan.error.code === "PATH_DENIED" ||
				scan.error.code === "STATE_CORRUPT" ||
				scan.error.code === "INVALID_INPUT"
			) {
				throw new WorkflowOperationError(scan.error.code, scan.error.message, scan.error.details);
			}
			return {
				schemaVersion: "pg-legacy-references-1",
				path: "PhysGo/reference",
				exists: false,
				readOnly: true,
				entries: [],
				notesAreNotEvidence: true,
				error: { code: scan.error.code, message: scan.error.message },
			};
		}
		return scan.data;
	})();
	if (input.query !== undefined || input.recordId !== undefined) {
		const query = input.query ?? input.recordId ?? "";
		const lookup = lookupReference(paths, query, { includeContents: true });
		if (!lookup.ok) throw new WorkflowOperationError(lookup.error.code, lookup.error.message);
		return { ...lookup.data, legacyReferences };
	}
	const read = readReferenceLibrary(paths, { includeContents: false, limit });
	if (!read.ok) throw new WorkflowOperationError(read.error.code, read.error.message);
	return { ...read.data, legacyReferences };
}

export function previewInspect(
	input: InspectInput,
	_options: { readonly clock?: ClockPort } = {},
): WorkflowResult<unknown> {
	try {
		if (input.target === "logic-memory") {
			return okRead(inspectLogicMemory(input));
		}
		const paths = resolveStoragePaths(input.projectRoot);
		if (input.target === "references") {
			return okRead(inspectReferences(paths, input));
		}
		if (input.target === "guides") {
			return okRead(inspectGuides(paths, input));
		}
		const loaded = loadStateOrThrow(paths);
		const validation = validatePgStateV1(loaded.state);
		if (!validation.ok)
			throw new WorkflowOperationError("SCHEMA_INVALID", "state validation failed", { errors: validation.errors });
		switch (input.target) {
			case "state":
				return okRead({ state: loaded.state, stateHash: loaded.stateHash, path: "state/state.json" });
			case "phase":
				return okRead(inspectPhase(paths, loaded.state, input));
			case "plan":
				return okRead(inspectPlan(paths, loaded.state, input));
			case "roadmap":
				return okRead(inspectDoc(paths, "ROADMAP.md"));
			case "context":
				return okRead(inspectDoc(paths, "CONTEXT.md"));
			case "project":
				return okRead(inspectDoc(paths, "PROJECT.md"));
			case "discussion":
				return okRead(inspectDiscussion(paths, loaded.state, input));
			case "records":
				return okRead(inspectRecords(paths, loaded.state, input));
			case "archive": {
				const action = input.action ?? "list";
				const limit = boundLimit(input.limit);
				if (action === "list") {
					const res = listArchive(paths, { maxEntries: limit });
					return res as WorkflowResult<unknown>;
				}
				if (action === "show") {
					if (typeof input.packageId !== "string" || input.packageId.length === 0) {
						throw new WorkflowOperationError("INVALID_INPUT", "inspect archive show requires packageId");
					}
					const res = showArchivePackage(paths, input.packageId);
					return res as WorkflowResult<unknown>;
				}
				if (action === "verify") {
					const res = verifyArchive(paths, input.packageId);
					return res as WorkflowResult<unknown>;
				}
				throw new WorkflowOperationError("INVALID_INPUT", "inspect archive action must be list|show|verify");
			}
			default:
				throw new WorkflowOperationError("INVALID_INPUT", `unsupported inspect target: ${String(input.target)}`);
		}
	} catch (error) {
		return failFromError(error);
	}
}
