// Survey candidate generation/update for the literature capability group.
//
// Boundaries:
// - Builds a deterministic survey candidate from existing references/ref.bib
//   entries and records/claim-sources/<claimId>.json records (plus optional
//   outline/sections/references/claims/candidate input).
// - Writes phases/<phaseDir>/work/candidates/survey-candidate.json via lock,
//   backup, atomic write, readback and rollback; never writes acceptance.
// - Existing candidate: identical repeat is idempotent (no write); differing
//   content fails CONFLICT unless explicit update=true or candidate is given.
// - Invalid/tampered existing candidate fails closed; symlinks/path escapes
//   are rejected.

import {
	type ClockPort,
	type ConfirmBinding,
	WorkflowOperationError,
	type WorkflowResult,
} from "../contracts/ports.ts";

import { findPhaseDirectory } from "../phase/index.ts";

import { readReferenceLibrary } from "../references/index.ts";

import { fail, failFromError, okCommitted, okRead } from "../result.ts";

import { computeDigest, loadStateOrThrow } from "../state/owner.ts";

import { canonicalJson, type StoragePaths, sha256Hex } from "../storage/index.ts";

import { readLiteratureClaimRecords } from "./claim-report.ts";

import { readSafeProjectText, safeResolveProjectPath, writeContentFileTransaction } from "./paths.ts";

import { listPhaseRelativeDirectories } from "./reports.ts";

type PlainRecord = Record<string, unknown>;

export const SURVEY_CANDIDATE_SCHEMA_VERSION = "pg-survey-candidate-1" as const;

export const SURVEY_CANDIDATE_KIND = "survey-candidate" as const;

export const SURVEY_CANDIDATE_LIMITS = {
	maxReferences: 500,
	maxClaims: 500,
	maxSections: 100,
	maxBytes: 512 * 1024,
	maxNotesChars: 8000,
	maxTitleChars: 300,
} as const;

const CANDIDATE_INPUT_KEYS = new Set([
	"schemaVersion",
	"kind",
	"advisory",
	"acceptance",
	"phaseId",
	"reviewedStateHash",
	"candidateHash",
	"title",
	"outline",
	"sections",
	"references",
	"claims",
	"pointers",
	"notes",
	"notesAreNotEvidence",
	"warnings",
	"generatedFrom",
]);

function isPlainRecord(value: unknown): value is PlainRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, field: string, maxChars: number): string {
	if (typeof value !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} must be a string`, { field });
	}
	if (value.includes("\u0000") || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} must not contain control characters`, { field });
	}
	if (value.length > maxChars) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} exceeds ${maxChars} characters`, { field });
	}
	return value;
}

function normalizeReferenceFromLibrary(entry: {
	readonly key: string;
	readonly title: string;
	readonly authors: readonly string[];
	readonly year: number | null;
	readonly locator?: string;
	readonly doi?: string;
	readonly arxiv?: string;
	readonly url?: string;
}): Record<string, unknown> {
	return {
		key: entry.key,
		title: entry.title,
		authors: entry.authors,
		...(entry.year !== null ? { year: entry.year } : {}),
		locator: entry.locator ?? `references/ref.bib#${entry.key}`,
		...(entry.doi !== undefined ? { doi: entry.doi } : {}),
		...(entry.arxiv !== undefined ? { arxiv: entry.arxiv } : {}),
		...(entry.url !== undefined ? { url: entry.url } : {}),
		source: "references/ref.bib",
	};
}

function normalizeExplicitReference(
	raw: unknown,
	index: number,
	libraryKeys: ReadonlySet<string>,
): Record<string, unknown> {
	if (typeof raw === "string") {
		if (!libraryKeys.has(raw)) {
			throw new WorkflowOperationError("NOT_FOUND", `survey reference key not found in references/ref.bib: ${raw}`, {
				index,
				key: raw,
			});
		}
		return { key: raw, locator: `references/ref.bib#${raw}`, source: "references/ref.bib" };
	}
	if (!isPlainRecord(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `references[${index}] must be an object or key string`, {
			field: `references[${index}]`,
		});
	}
	const key = typeof raw.key === "string" ? raw.key.trim() : "";
	if (key.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", `references[${index}].key is required`, {
			field: `references[${index}].key`,
		});
	}
	const out: Record<string, unknown> = { ...raw, key };
	if (out.locator === undefined) out.locator = `references/ref.bib#${key}`;
	if (typeof out.locator !== "string" || out.locator.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", `references[${index}].locator must be non-empty`, {
			field: `references[${index}].locator`,
		});
	}
	if (out.source === undefined) out.source = "references/ref.bib";
	return out;
}

function normalizeExplicitClaim(raw: unknown, index: number): Record<string, unknown> {
	if (!isPlainRecord(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `claims[${index}] must be an object`, {
			field: `claims[${index}]`,
		});
	}
	return { ...raw, notesAreNotEvidence: true };
}

function validatePlainArray(value: unknown, field: string, maxEntries: number): readonly PlainRecord[] {
	if (!Array.isArray(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} must be an array`, { field });
	}
	if (value.length > maxEntries) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} exceeds ${maxEntries} entries`, { field });
	}
	return value.map((item, index) => {
		if (!isPlainRecord(item) && !Array.isArray(item)) {
			throw new WorkflowOperationError("INVALID_INPUT", `${field}[${index}] must be an object`, {
				field: `${field}[${index}]`,
			});
		}
		return item as PlainRecord;
	});
}

function candidateHash(unsigned: PlainRecord): string {
	return `sha256:${sha256Hex(canonicalJson(unsigned))}`;
}

function stripCandidateHash(candidate: PlainRecord): PlainRecord {
	const unsigned: PlainRecord = {};
	for (const [key, value] of Object.entries(candidate)) {
		if (key !== "candidateHash") unsigned[key] = value;
	}
	return unsigned;
}

interface BuiltSurveyCandidate {
	readonly candidate: Record<string, unknown>;
	readonly content: string;
	readonly candidateHash: string;
	readonly warnings: readonly string[];
}

function buildCandidate(input: {
	readonly paths: StoragePaths;
	readonly stateUpdatedAt: string;
	readonly stateHash: string;
	readonly phaseId: string;
	readonly payload: PlainRecord;
}): BuiltSurveyCandidate {
	const warnings: string[] = [];
	const libraryRead = readReferenceLibrary(input.paths, { includeContents: false, limit: 500 });
	if (!libraryRead.ok) {
		throw new WorkflowOperationError(libraryRead.error.code, libraryRead.error.message, libraryRead.error.details);
	}
	const libraryEntries = libraryRead.data.entries;
	const libraryKeys = new Set(libraryEntries.map((entry) => entry.key));
	const claimRecords = readLiteratureClaimRecords(input.paths);

	let explicitCandidate: PlainRecord | null = null;
	if (input.payload.candidate !== undefined) {
		if (!isPlainRecord(input.payload.candidate)) {
			throw new WorkflowOperationError("INVALID_INPUT", "candidate must be an object", { field: "candidate" });
		}
		explicitCandidate = input.payload.candidate;
		for (const key of Object.keys(explicitCandidate)) {
			if (!CANDIDATE_INPUT_KEYS.has(key)) {
				throw new WorkflowOperationError("INVALID_INPUT", `candidate contains unsupported field: ${key}`, {
					field: `candidate.${key}`,
				});
			}
		}
		if (explicitCandidate.advisory !== undefined && explicitCandidate.advisory !== true) {
			throw new WorkflowOperationError("INVALID_INPUT", "survey candidate advisory must be true", {
				field: "candidate.advisory",
			});
		}
		if (explicitCandidate.acceptance !== undefined && explicitCandidate.acceptance !== false) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"survey candidate cannot grant acceptance; acceptance must be false",
				{
					field: "candidate.acceptance",
				},
			);
		}
		if (
			explicitCandidate.schemaVersion !== undefined &&
			explicitCandidate.schemaVersion !== SURVEY_CANDIDATE_SCHEMA_VERSION
		) {
			throw new WorkflowOperationError("INVALID_INPUT", "candidate schemaVersion mismatch", {
				field: "candidate.schemaVersion",
			});
		}
		if (explicitCandidate.kind !== undefined && explicitCandidate.kind !== SURVEY_CANDIDATE_KIND) {
			throw new WorkflowOperationError("INVALID_INPUT", "candidate kind mismatch", { field: "candidate.kind" });
		}
		if (typeof explicitCandidate.candidateHash === "string") {
			const recomputed = candidateHash(stripCandidateHash(explicitCandidate));
			if (recomputed !== explicitCandidate.candidateHash) {
				throw new WorkflowOperationError(
					"CONFLICT",
					"supplied survey candidate failed candidateHash integrity check",
					{
						expected: explicitCandidate.candidateHash,
						computed: recomputed,
					},
				);
			}
		}
	}

	let references: Record<string, unknown>[];
	const referencesSource = explicitCandidate?.references ?? input.payload.references;
	if (referencesSource !== undefined) {
		if (!Array.isArray(referencesSource)) {
			throw new WorkflowOperationError("INVALID_INPUT", "references must be an array", { field: "references" });
		}
		if (referencesSource.length > SURVEY_CANDIDATE_LIMITS.maxReferences) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`references exceeds ${SURVEY_CANDIDATE_LIMITS.maxReferences} entries`,
				{
					field: "references",
				},
			);
		}
		references = referencesSource.map((item, index) => normalizeExplicitReference(item, index, libraryKeys));
	} else {
		references = libraryEntries.map((entry) => normalizeReferenceFromLibrary(entry));
	}

	let claims: Record<string, unknown>[];
	const claimsSource = explicitCandidate?.claims ?? input.payload.claims;
	if (claimsSource !== undefined) {
		if (!Array.isArray(claimsSource)) {
			throw new WorkflowOperationError("INVALID_INPUT", "claims must be an array", { field: "claims" });
		}
		if (claimsSource.length > SURVEY_CANDIDATE_LIMITS.maxClaims) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`claims exceeds ${SURVEY_CANDIDATE_LIMITS.maxClaims} entries`,
				{
					field: "claims",
				},
			);
		}
		claims = claimsSource.map((item, index) => normalizeExplicitClaim(item, index));
	} else {
		claims = claimRecords.map((record) => ({
			claimId: record.claimId,
			phaseId: record.phaseId,
			claim: record.claim ?? record.claimId,
			verdict: record.verdict,
			locator: record.locator,
			source: record.source,
			...(record.notes !== null ? { notes: record.notes } : {}),
			notesAreNotEvidence: true,
			refs: record.refs,
			recordPath: record.recordPath,
			recordHash: record.recordHash,
		}));
	}

	const titleRaw = explicitCandidate?.title ?? input.payload.title ?? input.payload.topic;
	let title = "Literature Survey Candidate";
	if (titleRaw !== undefined) {
		title = boundedString(titleRaw, "title", SURVEY_CANDIDATE_LIMITS.maxTitleChars).trim();
		if (title.length === 0) title = "Literature Survey Candidate";
	}
	let notes: string | undefined;
	const notesRaw = explicitCandidate?.notes ?? input.payload.notes;
	if (notesRaw !== undefined) {
		notes = boundedString(notesRaw, "notes", SURVEY_CANDIDATE_LIMITS.maxNotesChars);
	}

	const outlineSource = explicitCandidate?.outline ?? input.payload.outline;
	const sectionsSource = explicitCandidate?.sections ?? input.payload.sections;
	const hasExplicitSurveyInput =
		explicitCandidate !== null ||
		input.payload.outline !== undefined ||
		input.payload.sections !== undefined ||
		input.payload.references !== undefined ||
		input.payload.claims !== undefined;
	if (!hasExplicitSurveyInput && references.length === 0 && claims.length === 0) {
		throw new WorkflowOperationError(
			"NOT_FOUND",
			"survey has no prerequisite inputs: references/ref.bib has no entries and records/claim-sources has no records (missing prerequisite)",
			{ prerequisite: "references/ref.bib or records/claim-sources/<claimId>.json" },
		);
	}
	if (hasExplicitSurveyInput && references.length === 0 && claims.length === 0) {
		throw new WorkflowOperationError(
			"NOT_FOUND",
			"survey prerequisite missing: no references or claim-source records available (missing prerequisite)",
			{ prerequisite: "references/ref.bib or records/claim-sources/<claimId>.json" },
		);
	}

	let sections: Record<string, unknown>[];
	if (sectionsSource !== undefined) {
		sections = [...validatePlainArray(sectionsSource, "sections", SURVEY_CANDIDATE_LIMITS.maxSections)];
	} else {
		sections = [];
		if (references.length > 0) {
			sections.push({
				id: "references",
				heading: "References",
				content: references
					.map((reference) => {
						const key = typeof reference.key === "string" ? reference.key : "?";
						const refTitle = typeof reference.title === "string" ? reference.title : key;
						const year = reference.year !== undefined ? ` (${String(reference.year)})` : "";
						return `- [${key}] ${refTitle}${year}`;
					})
					.join("\n"),
				referenceKeys: references
					.map((reference) => (typeof reference.key === "string" ? reference.key : null))
					.filter((key): key is string => key !== null),
			});
		}
		if (claims.length > 0) {
			sections.push({
				id: "claim-sources",
				heading: "Claim-source verification",
				content: claims
					.map((claim) => {
						const claimId = typeof claim.claimId === "string" ? claim.claimId : "?";
						const verdict = typeof claim.verdict === "string" ? claim.verdict : "unknown";
						const locator = typeof claim.locator === "string" ? claim.locator : "(missing locator)";
						return `- ${claimId}: ${verdict} @ ${locator}`;
					})
					.join("\n"),
				claimIds: claims
					.map((claim) => (typeof claim.claimId === "string" ? claim.claimId : null))
					.filter((id): id is string => id !== null),
			});
		}
	}

	let outline: Record<string, unknown> | Record<string, unknown>[];
	if (outlineSource !== undefined) {
		if (!isPlainRecord(outlineSource) && !Array.isArray(outlineSource)) {
			throw new WorkflowOperationError("INVALID_INPUT", "outline must be an object or array", { field: "outline" });
		}
		outline = Array.isArray(outlineSource)
			? [...validatePlainArray(outlineSource, "outline", SURVEY_CANDIDATE_LIMITS.maxSections)]
			: { ...outlineSource };
		if (isPlainRecord(outline) && outline.title === undefined) outline = { ...outline, title };
	} else {
		outline = {
			title,
			abstract: "",
			sections: sections.map((section, index) => ({
				id: typeof section.id === "string" ? section.id : `section-${index + 1}`,
				heading:
					typeof section.heading === "string"
						? section.heading
						: typeof section.title === "string"
							? section.title
							: `Section ${index + 1}`,
				summary: typeof section.summary === "string" ? section.summary : "",
			})),
		};
	}

	const unsigned: PlainRecord = {
		schemaVersion: SURVEY_CANDIDATE_SCHEMA_VERSION,
		kind: SURVEY_CANDIDATE_KIND,
		advisory: true,
		acceptance: false,
		phaseId: input.phaseId,
		reviewedStateHash: input.stateHash,
		title,
		outline,
		sections,
		references,
		claims,
		...(notes !== undefined ? { notes } : {}),
		notesAreNotEvidence: true,
		generatedAt: input.stateUpdatedAt,
		generatedFrom: {
			referencesCount: references.length,
			claimsCount: claims.length,
		},
		warnings,
	};
	const hash = candidateHash(unsigned);
	const candidate = { ...unsigned, candidateHash: hash };
	const content = `${JSON.stringify(candidate, null, 2)}\n`;
	if (Buffer.byteLength(content, "utf8") > SURVEY_CANDIDATE_LIMITS.maxBytes) {
		throw new WorkflowOperationError("INVALID_INPUT", "survey candidate exceeds the maximum supported size", {
			maxBytes: SURVEY_CANDIDATE_LIMITS.maxBytes,
		});
	}
	return { candidate, content, candidateHash: hash, warnings };
}

export function surveyCandidateRelativePath(phaseDirRelative: string): string {
	return `${phaseDirRelative}/work/candidates/survey-candidate.json`;
}

interface SurveyBaseline {
	readonly candidate: Record<string, unknown>;
	readonly content: string;
	readonly candidateHash: string;
	readonly targetPath: string;
	readonly phaseId: string;
	readonly changed: boolean;
	readonly exists: boolean;
	readonly baseStateHash: string;
	readonly previewDigest: string;
	readonly summary: string;
	readonly warnings: readonly string[];
	readonly referencesCount: number;
	readonly claimsCount: number;
	readonly sectionsCount: number;
}

function validateExistingCandidate(raw: unknown, targetPath: string): PlainRecord {
	if (!isPlainRecord(raw)) {
		throw new WorkflowOperationError("CONFLICT", `existing survey candidate is not an object: ${targetPath}`);
	}
	if (raw.schemaVersion !== SURVEY_CANDIDATE_SCHEMA_VERSION) {
		throw new WorkflowOperationError("CONFLICT", `existing survey candidate schemaVersion invalid: ${targetPath}`);
	}
	if (raw.kind !== SURVEY_CANDIDATE_KIND) {
		throw new WorkflowOperationError("CONFLICT", `existing survey candidate kind invalid: ${targetPath}`);
	}
	if (raw.advisory !== true || raw.acceptance !== false) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`existing survey candidate must have advisory:true and acceptance:false: ${targetPath}`,
		);
	}
	if (typeof raw.candidateHash !== "string" || !/^sha256:[0-9a-f]{64}$/.test(raw.candidateHash)) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`existing survey candidate is missing a valid candidateHash: ${targetPath}`,
			{ path: targetPath },
		);
	}
	const recomputed = candidateHash(stripCandidateHash(raw));
	if (recomputed !== raw.candidateHash) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`existing survey candidate failed candidateHash integrity check: ${targetPath}`,
			{ expected: raw.candidateHash, computed: recomputed },
		);
	}
	return raw;
}

function computeBaseline(input: {
	readonly paths: StoragePaths;
	readonly payload: PlainRecord;
	readonly clock: ClockPort;
}): SurveyBaseline {
	const loaded = loadStateOrThrow(input.paths);
	const phaseRaw = input.payload.phaseId;
	if (typeof phaseRaw !== "string" || phaseRaw.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "survey requires phaseId", { field: "phaseId" });
	}
	const phaseId = phaseRaw;
	if (!loaded.state.workflow.nodes.some((node) => node.id === phaseId)) {
		throw new WorkflowOperationError("NOT_FOUND", `phase not found in state: ${phaseId}`, { phaseId });
	}
	const phaseDir = findPhaseDirectory(input.paths, phaseId);
	if (!phaseDir) {
		throw new WorkflowOperationError("NOT_FOUND", `phase directory not found: ${phaseId}`, { phaseId });
	}
	const targetPath = surveyCandidateRelativePath(phaseDir.relativePath);
	safeResolveProjectPath(input.paths, targetPath, { allowMissing: true });
	const built = buildCandidate({
		paths: input.paths,
		stateUpdatedAt: loaded.state.updatedAt,
		stateHash: loaded.stateHash,
		phaseId,
		payload: input.payload,
	});
	const read = readSafeProjectText(input.paths, targetPath, {
		maxBytes: SURVEY_CANDIDATE_LIMITS.maxBytes,
		allowMissing: true,
	});
	const exists = read.exists;
	let changed = true;
	const warnings = [...built.warnings];
	let existingContent: string | null = null;
	if (exists && read.content !== null) {
		existingContent = read.content;
		let parsed: unknown;
		try {
			parsed = JSON.parse(read.content);
		} catch {
			throw new WorkflowOperationError("CONFLICT", `existing survey candidate is not valid JSON: ${targetPath}`, {
				path: targetPath,
			});
		}
		const existing = validateExistingCandidate(parsed, targetPath);
		changed = canonicalJson(stripCandidateHash(existing)) !== canonicalJson(stripCandidateHash(built.candidate));
		if (changed) {
			const allowUpdate =
				input.payload.update === true ||
				isPlainRecord(input.payload.update) ||
				input.payload.candidate !== undefined;
			if (!allowUpdate) {
				throw new WorkflowOperationError(
					"CONFLICT",
					`existing survey candidate differs at ${targetPath}; pass update=true or an explicit candidate to replace it (no silent overwrite)`,
					{ path: targetPath, existingHash: `sha256:${sha256Hex(read.content)}` },
				);
			}
		} else {
			warnings.push(`${targetPath} content is unchanged`);
		}
	}
	const previewDigest = computeDigest({
		op: "literature.survey.preview-v1",
		baseStateHash: loaded.stateHash,
		targetPath,
		candidateHash: built.candidateHash,
		changed,
		existingHash: existingContent !== null ? sha256Hex(existingContent) : null,
	});
	const sections = Array.isArray(built.candidate.sections) ? built.candidate.sections : [];
	const references = Array.isArray(built.candidate.references) ? built.candidate.references : [];
	const claims = Array.isArray(built.candidate.claims) ? built.candidate.claims : [];
	const summary = changed
		? `${exists ? "update" : "create"} survey candidate ${targetPath} (references=${references.length}, claims=${claims.length}, sections=${sections.length})`
		: `survey candidate ${targetPath} is unchanged (idempotent)`;
	return {
		candidate: built.candidate,
		content: built.content,
		candidateHash: built.candidateHash,
		targetPath,
		phaseId,
		changed,
		exists,
		baseStateHash: loaded.stateHash,
		previewDigest,
		summary,
		warnings,
		referencesCount: references.length,
		claimsCount: claims.length,
		sectionsCount: sections.length,
	};
}

export interface PreparedSurvey {
	readonly action: "survey";
	readonly previewDigest: string;
	readonly baseStateHash: string;
	readonly summary: string;
	readonly apply: (confirm: ConfirmBinding) => Promise<WorkflowResult<unknown>>;
}

export function prepareSurvey(input: {
	readonly paths: StoragePaths;
	readonly payload: PlainRecord;
	readonly clock: ClockPort;
}): PreparedSurvey {
	const baseline = computeBaseline(input);
	return {
		action: "survey",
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
					return fail("CONFLICT", "confirmation previewDigest does not match current survey preview", {
						currentPreviewDigest: fresh.previewDigest,
					});
				}
				if (!fresh.changed) {
					const warnings = [...fresh.warnings, "survey candidate content is unchanged"];
					return okRead(
						{
							action: "survey",
							phaseId: fresh.phaseId,
							candidatePath: fresh.targetPath,
							candidateHash: fresh.candidateHash,
							reviewedStateHash: fresh.baseStateHash,
							changed: false,
							readBackOk: true,
							referencesCount: fresh.referencesCount,
							claimsCount: fresh.claimsCount,
							sectionsCount: fresh.sectionsCount,
							advisory: true,
							acceptance: false,
							notesAreNotEvidence: true,
							candidate: fresh.candidate,
							warnings,
						},
						warnings,
					);
				}
				const write = await writeContentFileTransaction({
					paths: input.paths,
					relativePath: fresh.targetPath,
					content: fresh.content,
					clock: input.clock,
					op: "literature.survey",
					validateReadback: (content) => {
						let parsed: unknown;
						try {
							parsed = JSON.parse(content);
						} catch {
							throw new WorkflowOperationError("IO_FAILED", "survey candidate readback is not valid JSON", {
								path: fresh.targetPath,
							});
						}
						const validated = validateExistingCandidate(parsed, fresh.targetPath);
						if (typeof validated.candidateHash !== "string" || validated.candidateHash !== fresh.candidateHash) {
							throw new WorkflowOperationError("IO_FAILED", "survey candidate readback hash mismatch", {
								path: fresh.targetPath,
							});
						}
					},
					expected: {
						previewDigest: confirm.previewDigest,
						baseStateHash: confirm.baseStateHash,
						recheck: () => {
							const latest = computeBaseline(input);
							return { previewDigest: latest.previewDigest, baseStateHash: latest.baseStateHash };
						},
					},
				});
				if (!write.ok) return write;
				return okCommitted(
					{
						action: "survey",
						phaseId: fresh.phaseId,
						candidatePath: fresh.targetPath,
						candidateHash: fresh.candidateHash,
						reviewedStateHash: fresh.baseStateHash,
						changed: write.data.changed,
						...(write.data.backupRef !== undefined ? { backupRef: write.data.backupRef } : {}),
						readBackOk: true,
						referencesCount: fresh.referencesCount,
						claimsCount: fresh.claimsCount,
						sectionsCount: fresh.sectionsCount,
						advisory: true,
						acceptance: false,
						notesAreNotEvidence: true,
						candidate: fresh.candidate,
						warnings: fresh.warnings,
					},
					fresh.warnings.length > 0 ? fresh.warnings : undefined,
				);
			} catch (error) {
				return failFromError(error);
			}
		},
	};
}

// ---------------------------------------------------------------------------
// Read-only summaries for inspect target=literature
// ---------------------------------------------------------------------------

export interface SurveyCandidateSummary {
	readonly path: string;
	readonly phaseId: string;
	readonly valid: boolean;
	readonly tamperDetected: boolean;
	readonly errors: readonly string[];
	readonly candidateHash: string | null;
	readonly storedCandidateHash: string | null;
	readonly title: string | null;
	readonly referencesCount: number;
	readonly claimsCount: number;
	readonly sectionsCount: number;
	readonly reviewedStateHash: string | null;
	readonly stale: boolean;
}

export function readSurveyCandidateSummaries(
	paths: StoragePaths,
	currentStateHash: string | null,
): readonly SurveyCandidateSummary[] {
	const summaries: SurveyCandidateSummary[] = [];
	for (const phase of listPhaseRelativeDirectories(paths)) {
		const relativePath = surveyCandidateRelativePath(phase.relativePath);
		let read: ReturnType<typeof readSafeProjectText>;
		try {
			read = readSafeProjectText(paths, relativePath, {
				maxBytes: SURVEY_CANDIDATE_LIMITS.maxBytes,
				allowMissing: true,
			});
		} catch (error) {
			summaries.push({
				path: relativePath,
				phaseId: phase.phaseId,
				valid: false,
				tamperDetected: false,
				errors: [error instanceof Error ? error.message : String(error)],
				candidateHash: null,
				storedCandidateHash: null,
				title: null,
				referencesCount: 0,
				claimsCount: 0,
				sectionsCount: 0,
				reviewedStateHash: null,
				stale: false,
			});
			continue;
		}
		if (!read.exists || read.content === null) continue;
		try {
			const parsed = JSON.parse(read.content);
			const validated = validateExistingCandidate(parsed, relativePath);
			const storedHash = typeof validated.candidateHash === "string" ? validated.candidateHash : null;
			const recomputed = candidateHash(stripCandidateHash(validated));
			const valid = storedHash !== null && storedHash === recomputed;
			const reviewedStateHash = typeof validated.reviewedStateHash === "string" ? validated.reviewedStateHash : null;
			const outline = isPlainRecord(validated.outline) ? validated.outline : null;
			const title =
				typeof validated.title === "string"
					? validated.title
					: outline && typeof outline.title === "string"
						? outline.title
						: null;
			summaries.push({
				path: relativePath,
				phaseId: phase.phaseId,
				valid,
				tamperDetected: !valid,
				errors: valid ? [] : ["candidateHash missing or does not match canonical candidate content"],
				candidateHash: valid ? recomputed : null,
				storedCandidateHash: storedHash,
				title,
				referencesCount: Array.isArray(validated.references) ? validated.references.length : 0,
				claimsCount: Array.isArray(validated.claims) ? validated.claims.length : 0,
				sectionsCount: Array.isArray(validated.sections) ? validated.sections.length : 0,
				reviewedStateHash,
				stale:
					valid &&
					currentStateHash !== null &&
					reviewedStateHash !== null &&
					currentStateHash !== reviewedStateHash,
			});
		} catch (error) {
			summaries.push({
				path: relativePath,
				phaseId: phase.phaseId,
				valid: false,
				tamperDetected: true,
				errors: [error instanceof Error ? error.message : String(error)],
				candidateHash: null,
				storedCandidateHash: null,
				title: null,
				referencesCount: 0,
				claimsCount: 0,
				sectionsCount: 0,
				reviewedStateHash: null,
				stale: false,
			});
		}
	}
	summaries.sort((a, b) => a.path.localeCompare(b.path));
	return summaries;
}
