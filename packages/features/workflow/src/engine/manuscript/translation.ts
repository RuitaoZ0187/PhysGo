// tex-translate / translate_check operations: hard invariant gate + three ledgers.
// Incremental mode reuses the translate action (content may be omitted or a
// candidate): existing ledger entries act as per-segment baselines; manual
// target edits are preserved, source-only changes require a candidate,
// source+target edits are conflicts, and structural mismatches fail closed.

import { WorkflowOperationError } from "../contracts/ports.ts";

import { okCommitted, okRead } from "../result.ts";

import { sha256Hex } from "../storage/index.ts";

import {
	GLOSSARY_LEDGER_PATH,
	MAIN_TEX_PATH,
	MAIN_ZH_TEX_PATH,
	MANUSCRIPT_TRANSLATE_RESULT_SCHEMA_VERSION,
	TERMINOLOGY_LEDGER_PATH,
	TRANSLATION_LEDGER_PATH,
} from "./constants.ts";

import {
	computeBaseStateHash,
	computeDigestOf,
	type ManuscriptContext,
	normalizeManuscriptRelativePath,
	readTextSafe,
	validateManuscriptTargetPath,
} from "./paths.ts";

import { makePreparedOperation, type PreparedManuscriptOperation } from "./prepared.ts";

import { commitManuscriptWrites } from "./storage.ts";

import {
	canonicalTexBlock,
	checkTexEnvironmentBalance,
	checkTranslationInvariants,
	type DerivedEntryStatus,
	type DerivedTranslationStatus,
	deriveTranslationEntryStatuses,
	extractBlockLabels,
	findSegmentForEntry,
	renderSegmentedTex,
	type SegmentedTex,
	sectionCommandToken,
	segmentTex,
	type TexSegment,
	type TranslationFinding,
} from "./translation-check.ts";

import {
	ledgerLogicalView,
	mergeTranslationLedgers,
	parseLedgerPayload,
	parseTermPayload,
	type ReadTranslationLedgersResult,
	readTranslationLedgers,
	serializeLedgerDocument,
	serializeTermDocument,
	type TermLedgerDocument,
	type TranslationLedgerDocument,
	type TranslationLedgerEntry,
} from "./translation-ledger.ts";

function requireText(value: unknown, field: string, max = 2_097_152): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} must be a non-empty string`, { field });
	}
	if (value.includes("\u0000")) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} must not contain NUL`, { field });
	}
	if (Buffer.byteLength(value, "utf8") > max) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} exceeds ${max} bytes`, { field });
	}
	return value;
}

function parseLanguage(value: unknown): string {
	if (value === undefined) return "en";
	if (
		typeof value !== "string" ||
		value.trim().length === 0 ||
		value.length > 32 ||
		/[\u0000-\u001f\u007f]/.test(value)
	) {
		throw new WorkflowOperationError("INVALID_INPUT", "language must be a short safe string", {
			field: "language",
		});
	}
	return value.trim();
}

function parsePolish(value: unknown): string {
	if (value === undefined) return "academic";
	if (typeof value === "boolean") return value ? "polish" : "academic";
	if (
		typeof value === "string" &&
		value.trim().length > 0 &&
		value.length <= 64 &&
		!/[\u0000-\u001f\u007f]/.test(value)
	) {
		return value.trim();
	}
	throw new WorkflowOperationError("INVALID_INPUT", "polish must be boolean or a short safe string", {
		field: "polish",
	});
}

function normalizeExpectedHash(value: unknown): string | null {
	if (value === undefined) return null;
	if (typeof value !== "string" || value.length === 0 || value.length > 200) {
		throw new WorkflowOperationError("INVALID_INPUT", "expectedHash must be a bounded string", {
			field: "expectedHash",
		});
	}
	return value.startsWith("sha256:") ? value.slice("sha256:".length) : value;
}

function translationDocView(doc: TranslationLedgerDocument | null): unknown {
	if (doc === null) return null;
	return ledgerLogicalView(doc);
}

function termDocView(doc: TermLedgerDocument | null): unknown {
	if (doc === null) return null;
	return { schemaVersion: doc.schemaVersion, entries: doc.entries };
}

interface TargetFingerprint {
	readonly exists: boolean;
	readonly sha256: string | null;
	readonly bytes: number;
}

function fingerprintText(text: string | null): TargetFingerprint {
	if (text === null) return { exists: false, sha256: null, bytes: 0 };
	return {
		exists: true,
		sha256: `sha256:${sha256Hex(text)}`,
		bytes: Buffer.byteLength(text, "utf8"),
	};
}

interface TranslationEntryOutcome {
	readonly key: string;
	readonly status: DerivedTranslationStatus;
	readonly ledgerStatus: string;
	readonly action: string;
	readonly sourceChanged: boolean;
	readonly targetChanged: boolean;
	readonly note?: string;
}

interface SegmentExcerpt {
	readonly sha256: string;
	readonly excerpt: string;
}

function excerptOf(text: string, max = 400): string {
	return text.length > max ? `${text.slice(0, max)}…(truncated)` : text;
}

function segmentExcerpt(text: string | null): SegmentExcerpt | null {
	if (text === null) return null;
	return {
		sha256: `sha256:${sha256Hex(text)}`,
		excerpt: excerptOf(canonicalTexBlock(text)),
	};
}

interface TranslationSegmentConflict {
	readonly key: string;
	readonly kind:
		| "source_and_target_changed"
		| "missing_candidate"
		| "candidate_structure_mismatch"
		| "structure_mismatch"
		| "baseline_not_located";
	readonly reason: string;
	readonly summary: string;
	readonly source?: {
		readonly baseline: SegmentExcerpt;
		readonly current: SegmentExcerpt;
		readonly changed: boolean;
	};
	readonly target?: {
		readonly baseline: SegmentExcerpt;
		readonly current: SegmentExcerpt;
		readonly changed: boolean;
		readonly preserved: true;
	};
}

interface TranslateGateReport {
	readonly ok: boolean;
	readonly findings: readonly TranslationFinding[];
	readonly warnings: readonly string[];
	readonly hardInvariants: readonly string[];
}

interface TranslatePlan {
	readonly mode: "full" | "incremental";
	readonly sourcePath: string;
	readonly targetPath: string;
	readonly sourceText: string;
	readonly translatedText: string;
	readonly existingTarget: string | null;
	readonly previousTarget: TargetFingerprint;
	readonly sourceSha256: string;
	readonly translatedSha256: string;
	readonly language: string;
	readonly polish: string;
	readonly existingLedgers: ReadTranslationLedgersResult;
	readonly nextLedger: TranslationLedgerDocument;
	readonly nextTerminology: TermLedgerDocument;
	readonly nextGlossary: TermLedgerDocument;
	readonly targetChanged: boolean;
	readonly ledgerChanged: boolean;
	readonly terminologyChanged: boolean;
	readonly glossaryChanged: boolean;
	readonly entries: readonly TranslationEntryOutcome[];
	readonly conflicts: readonly TranslationSegmentConflict[];
	readonly missing: readonly { readonly key: string; readonly reason: string }[];
	readonly restructured: readonly { readonly key: string; readonly reason: string }[];
	readonly unmatchedTargetKeys: readonly string[];
	readonly report: TranslateGateReport & {
		readonly mode: "full" | "incremental";
		readonly entries: readonly TranslationEntryOutcome[];
		readonly conflicts: readonly TranslationSegmentConflict[];
		readonly missing: readonly { readonly key: string; readonly reason: string }[];
		readonly restructured: readonly { readonly key: string; readonly reason: string }[];
	};
}

function ledgerEntryStatusAllowed(status: string): boolean {
	return (
		status === "pending" ||
		status === "translated" ||
		status === "verified" ||
		status === "manual" ||
		status === "manual_preserved" ||
		status === "conflict" ||
		status === "missing" ||
		status === "restructured"
	);
}

function normalizeEntryForLedger(entry: {
	readonly key: string;
	readonly source: string;
	readonly target: string;
	readonly status: string;
	readonly note?: string;
}): TranslationLedgerEntry {
	if (!ledgerEntryStatusAllowed(entry.status)) {
		throw new WorkflowOperationError("INVALID_INPUT", `invalid translation entry status: ${entry.status}`, {
			field: "status",
		});
	}
	if (entry.source.trim().length === 0 || entry.target.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", `translation entry ${entry.key} has empty baseline text`);
	}
	if (entry.source.length > 8_000 || entry.target.length > 8_000) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`translation entry ${entry.key} exceeds the 8000-character ledger text limit`,
		);
	}
	return {
		key: entry.key,
		source: entry.source,
		target: entry.target,
		status: entry.status as TranslationLedgerEntry["status"],
		...(entry.note !== undefined ? { note: entry.note } : {}),
	};
}

function deriveOutcomes(input: {
	readonly entries: readonly TranslationLedgerEntry[];
	readonly sourceTex: string;
	readonly translatedTex: string;
	readonly actions?: Readonly<Record<string, string>>;
	readonly notes?: Readonly<Record<string, string>>;
}): TranslationEntryOutcome[] {
	const derived = deriveTranslationEntryStatuses({
		sourceTex: input.sourceTex,
		translatedTex: input.translatedTex,
		entries: input.entries,
	});
	return input.entries.map((entry, index) => {
		const status = derived.entries[index];
		const action =
			input.actions?.[entry.key] ??
			(status?.status === "manual"
				? "preserved_manual"
				: status?.status === "conflict"
					? "preserved_conflict"
					: status?.status === "stale"
						? "stale"
						: status?.status === "missing"
							? "missing"
							: status?.status === "restructured"
								? "restructured"
								: "unchanged");
		const note = input.notes?.[entry.key] ?? entry.note;
		return {
			key: entry.key,
			status: status?.status ?? "missing",
			ledgerStatus: entry.status,
			action,
			sourceChanged: status?.sourceChanged ?? true,
			targetChanged: status?.targetChanged ?? true,
			...(note !== undefined ? { note } : {}),
		};
	});
}

function emptyDerived(): {
	readonly entries: readonly DerivedEntryStatus[];
	readonly summary: Readonly<Record<DerivedTranslationStatus, number>>;
} {
	return {
		entries: [],
		summary: { fresh: 0, stale: 0, manual: 0, conflict: 0, missing: 0, restructured: 0 },
	};
}

function assertWholeInvariants(input: {
	readonly sourceTex: string;
	readonly translatedTex: string;
	readonly glossary: Readonly<Record<string, string>>;
	readonly requiredTerms?: readonly string[];
}): TranslateGateReport {
	const invariantResult = checkTranslationInvariants({
		sourceTex: input.sourceTex,
		translatedTex: input.translatedTex,
		glossary: input.glossary,
		...(input.requiredTerms !== undefined ? { requiredTerms: input.requiredTerms } : {}),
	});
	if (!invariantResult.ok) {
		throw new WorkflowOperationError(invariantResult.error.code, invariantResult.error.message);
	}
	const invariant = invariantResult.data;
	if (!invariant.ok) {
		const errors = invariant.findings.filter((finding) => finding.severity === "error");
		throw new WorkflowOperationError(
			"CONFLICT",
			`translation invariants violated (${errors.length} error(s)): ${errors
				.slice(0, 3)
				.map((finding) => finding.code)
				.join(", ")}`,
			{
				reason: "translation_invariants_violated",
				findings: invariant.findings,
				errors,
				warnings: invariant.warnings,
				hardInvariants: invariant.hardInvariants,
			},
		);
	}
	return {
		ok: invariant.ok,
		findings: invariant.findings,
		warnings: invariant.warnings,
		hardInvariants: invariant.hardInvariants,
	};
}

function assertSegmentInvariants(input: {
	readonly updates: readonly { readonly key: string; readonly sourceTex: string; readonly translatedTex: string }[];
	readonly glossary: Readonly<Record<string, string>>;
	readonly requiredTerms?: readonly string[];
}): TranslateGateReport {
	if (input.updates.length === 0) {
		return {
			ok: true,
			findings: [],
			warnings: [],
			hardInvariants: [
				"environment-structure",
				"command-structure",
				"citation-keys",
				"reference-keys",
				"labels",
				"numeric-values",
				"units",
				"identifiers",
				"protected-targets",
				"tables",
				"sections",
				"no-additions",
				"escapes",
				"braces",
				"code-identifiers",
				"math-content",
				"label-uniqueness",
				"required-terms",
			],
		};
	}
	const findings: TranslationFinding[] = [];
	const warnings: string[] = [];
	const hardInvariants = new Set<string>();
	const errors: TranslationFinding[] = [];
	for (const update of input.updates) {
		const result = checkTranslationInvariants({
			sourceTex: update.sourceTex,
			translatedTex: update.translatedTex,
			glossary: input.glossary,
			...(input.requiredTerms !== undefined ? { requiredTerms: input.requiredTerms } : {}),
		});
		if (!result.ok) {
			throw new WorkflowOperationError(result.error.code, result.error.message);
		}
		const invariant = result.data;
		for (const item of invariant.hardInvariants) hardInvariants.add(item);
		for (const finding of invariant.findings) {
			const withKey =
				finding.details !== undefined
					? { ...finding, details: { ...finding.details, entryKey: update.key } }
					: { ...finding, details: { entryKey: update.key } };
			findings.push(withKey);
			if (finding.severity === "error") errors.push(withKey);
		}
		warnings.push(...invariant.warnings);
	}
	if (errors.length > 0) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`translation invariants violated (${errors.length} error(s)): ${errors
				.slice(0, 3)
				.map((finding) => finding.code)
				.join(", ")}`,
			{
				reason: "translation_invariants_violated",
				findings,
				errors,
				warnings,
				hardInvariants: [...hardInvariants],
			},
		);
	}
	return {
		ok: true,
		findings,
		warnings,
		hardInvariants: [...hardInvariants],
	};
}

interface ExistingEntryAnalysis {
	readonly entry: TranslationLedgerEntry;
	readonly sourceSegment: TexSegment | null;
	readonly targetSegment: TexSegment | null;
	readonly sourceChanged: boolean;
	readonly targetChanged: boolean;
	readonly matchedSourceBaseline: boolean;
	readonly matchedTargetBaseline: boolean;
}

function analyzeExistingEntries(
	sourceDoc: SegmentedTex,
	targetDoc: SegmentedTex,
	entries: readonly TranslationLedgerEntry[],
): {
	readonly items: readonly ExistingEntryAnalysis[];
} {
	const items: ExistingEntryAnalysis[] = [];
	for (const entry of entries) {
		const sourceMatch = findSegmentForEntry(sourceDoc, entry.key, entry.source);
		const targetMatch = findSegmentForEntry(targetDoc, entry.key, entry.target);
		const sourceSegment = sourceMatch?.segment ?? null;
		const targetSegment = targetMatch?.segment ?? null;
		const matchedSourceBaseline =
			sourceSegment !== null && canonicalTexBlock(sourceSegment.core) === canonicalTexBlock(entry.source);
		const matchedTargetBaseline =
			targetSegment !== null && canonicalTexBlock(targetSegment.core) === canonicalTexBlock(entry.target);
		const sourceChanged = sourceSegment === null || !matchedSourceBaseline;
		const targetChanged = targetSegment === null || !matchedTargetBaseline;
		items.push({
			entry,
			sourceSegment,
			targetSegment,
			sourceChanged,
			targetChanged,
			matchedSourceBaseline,
			matchedTargetBaseline,
		});
	}
	return { items };
}

interface CandidateMap {
	readonly doc: SegmentedTex;
	readonly full: boolean;
	readonly structureMismatch: boolean;
	readonly byEntryKey: ReadonlyMap<string, TexSegment>;
	readonly error: string | null;
}

function buildCandidateMap(input: {
	readonly candidateText: string | null;
	readonly sourceDoc: SegmentedTex;
	readonly needs: readonly { readonly key: string; readonly sourceSegment: TexSegment }[];
	readonly entrySourceSegments: readonly { readonly key: string; readonly sourceSegment: TexSegment }[];
}): CandidateMap | null {
	if (input.candidateText === null) return null;
	const doc = segmentTex(input.candidateText);
	const sourceLevels = input.sourceDoc.segments.map((segment) => segment.sectionCommand ?? "body");
	const candidateLevels = doc.segments.map((segment) => segment.sectionCommand ?? "body");
	const hasWrapper = doc.hasDocumentEnv || /\\documentclass\b/.test(input.candidateText);
	const fullLike =
		hasWrapper ||
		(doc.segments.length === input.sourceDoc.segments.length && candidateLevels.join(",") === sourceLevels.join(","));
	const byEntryKey = new Map<string, TexSegment>();
	if (fullLike) {
		const structureMismatch =
			doc.segments.length !== input.sourceDoc.segments.length ||
			candidateLevels.join(",") !== sourceLevels.join(",");
		const sourceIndexBySegment = new Map(input.sourceDoc.segments.map((segment, index) => [segment, index]));
		for (const item of input.entrySourceSegments) {
			const candidateMatch = findSegmentForEntry(doc, "", item.sourceSegment.core);
			let matched: TexSegment | null = candidateMatch?.segment ?? null;
			if (matched === null) {
				const sourceIndex = sourceIndexBySegment.get(item.sourceSegment);
				const candidateSegment = sourceIndex === undefined ? undefined : doc.segments[sourceIndex];
				if (
					candidateSegment !== undefined &&
					(sourceSegmentToken(item.sourceSegment) ?? "body") === (candidateSegment.sectionCommand ?? "body")
				) {
					matched = candidateSegment;
				}
			}
			if (matched === null) {
				// Label-based alignment: source labels must be unique across candidate segments.
				const sourceLabels = extractBlockLabels(item.sourceSegment.core);
				if (sourceLabels.length > 0) {
					const labelMatches = doc.segments.filter((segment) => {
						const labels = new Set(extractBlockLabels(segment.core));
						return sourceLabels.some((label) => labels.has(label));
					});
					if (labelMatches.length === 1) matched = labelMatches[0] as TexSegment;
				}
			}
			if (matched !== null) byEntryKey.set(item.key, matched);
		}
		return {
			doc,
			full: true,
			structureMismatch,
			byEntryKey,
			error: structureMismatch ? "candidate_structure_mismatch" : null,
		};
	}
	const needs = input.needs;
	if (needs.length === 1 && doc.segments.length === 1) {
		const need = needs[0] as { key: string; sourceSegment: TexSegment };
		const candidateSegment = doc.segments[0];
		if (candidateSegment !== undefined) {
			const sourceToken = need.sourceSegment.sectionCommand ?? "body";
			const candidateToken = candidateSegment.sectionCommand ?? "body";
			if (sourceToken !== candidateToken) {
				return {
					doc,
					full: false,
					structureMismatch: true,
					byEntryKey,
					error: "candidate_section_marker_mismatch",
				};
			}
			byEntryKey.set(need.key, candidateSegment);
			return { doc, full: false, structureMismatch: false, byEntryKey, error: null };
		}
	}
	if (needs.length > 0 && doc.segments.length === needs.length) {
		let ok = true;
		for (let index = 0; index < needs.length; index += 1) {
			const need = needs[index] as { key: string; sourceSegment: TexSegment };
			const candidateSegment = doc.segments[index];
			if (
				candidateSegment === undefined ||
				(need.sourceSegment.sectionCommand ?? "body") !== (candidateSegment.sectionCommand ?? "body")
			) {
				ok = false;
				break;
			}
			byEntryKey.set(need.key, candidateSegment);
		}
		if (ok) return { doc, full: false, structureMismatch: false, byEntryKey, error: null };
	}
	return {
		doc,
		full: fullLike,
		structureMismatch: true,
		byEntryKey,
		error: "candidate_fragment_cannot_be_aligned",
	};
}

function sourceSegmentToken(segment: TexSegment): string {
	return segment.sectionCommand ?? "body";
}

function buildTranslatePlan(ctx: ManuscriptContext, payload: Record<string, unknown>): TranslatePlan {
	const normalizedPayloadPath =
		typeof payload.path === "string" && payload.path.length > 0
			? normalizeManuscriptRelativePath(payload.path, "path")
			: undefined;
	const sourcePath =
		payload.source !== undefined
			? normalizeManuscriptRelativePath(payload.source, "source")
			: normalizedPayloadPath?.toLowerCase().endsWith(".zh.tex")
				? normalizedPayloadPath
				: MAIN_ZH_TEX_PATH;
	if (!sourcePath.toLowerCase().endsWith(".tex")) {
		throw new WorkflowOperationError("PATH_DENIED", "translate source must be a .tex path", {
			field: "source",
			path: sourcePath,
		});
	}
	const explicitTarget = payload.outputPath ?? payload.target;
	const rawTarget =
		explicitTarget !== undefined
			? explicitTarget
			: normalizedPayloadPath !== undefined &&
					normalizedPayloadPath !== sourcePath &&
					!normalizedPayloadPath.toLowerCase().endsWith(".md")
				? normalizedPayloadPath
				: MAIN_TEX_PATH;
	const targetPath = validateManuscriptTargetPath(ctx, rawTarget, {
		...(typeof payload.phaseId === "string" && payload.phaseId.length > 0 ? { phaseId: payload.phaseId } : {}),
		allowedExtensions: [".tex"],
	});
	if (targetPath === sourcePath) {
		throw new WorkflowOperationError("INVALID_INPUT", "translate source and target must be different files");
	}
	const sourceText = readTextSafe(ctx, sourcePath, { allowMissing: false, maxBytes: 2_097_152 });
	if (sourceText === null) throw new WorkflowOperationError("NOT_FOUND", `translation source missing: ${sourcePath}`);
	const candidateText = payload.content === undefined ? null : requireText(payload.content, "content");
	const existingTarget = readTextSafe(ctx, targetPath, { allowMissing: true, maxBytes: 2_097_152 });
	const expectedHash = normalizeExpectedHash(payload.expectedHash);
	if (expectedHash !== null) {
		const actual = existingTarget === null ? null : sha256Hex(existingTarget);
		if (actual !== expectedHash) {
			throw new WorkflowOperationError("CONFLICT", "expectedHash does not match current target file", {
				path: targetPath,
				expected: expectedHash,
				actual,
			});
		}
	}
	const language = parseLanguage(payload.language);
	const polish = parsePolish(payload.polish);
	const sourceSha256 = `sha256:${sha256Hex(sourceText)}`;
	const previousTarget = fingerprintText(existingTarget);

	const existingLedgers = readTranslationLedgers(ctx);
	const ledgerInput = parseLedgerPayload(payload.ledger);
	const terminologyInput = parseTermPayload(payload.terminology, "terminology");
	const glossaryInput = parseTermPayload(payload.glossary, "glossary");
	const existingEntries = existingLedgers.ledger?.entries ?? [];
	const hasBaseline = existingLedgers.ledger !== null && existingEntries.length > 0;
	const explicitLegacy = ledgerInput !== null && candidateText !== null;

	let finalText: string;
	let nextLedger: TranslationLedgerDocument;
	let nextTerminology: TermLedgerDocument;
	let nextGlossary: TermLedgerDocument;
	let gateReport: TranslateGateReport;
	let mode: "full" | "incremental";
	let entriesOutcomes: TranslationEntryOutcome[];
	const conflicts: TranslationSegmentConflict[] = [];
	let missing: { key: string; reason: string }[] = [];
	let restructured: { key: string; reason: string }[] = [];
	let unmatchedTargetKeys: string[] = [];
	const actionNotes: Record<string, string> = {};
	const actionNames: Record<string, string> = {};

	const mergeWithEntries = (
		translatedSha256: string,
		entries: readonly TranslationLedgerEntry[],
		options: { readonly ledgerInput: ReturnType<typeof parseLedgerPayload> } | null = null,
	): {
		ledger: TranslationLedgerDocument;
		terminology: TermLedgerDocument;
		glossary: TermLedgerDocument;
		glossaryRecord: Record<string, string>;
		requiredTerms: string[];
	} => {
		const merged = mergeTranslationLedgers(existingLedgers, {
			ledgerInput: options === null ? null : options.ledgerInput,
			terminologyInput,
			glossaryInput,
			sourceFile: sourcePath,
			translatedFile: targetPath,
			sourceSha256,
			translatedSha256,
			language,
			polish,
			translationEntries: entries,
		});
		if (merged.conflicts.length > 0) {
			throw new WorkflowOperationError("CONFLICT", merged.conflicts[0].message, {
				reason: "translation_ledger_conflict",
				conflicts: merged.conflicts,
			});
		}
		const requiredTerms = [
			...new Set(
				[...merged.nextGlossary.entries, ...merged.nextTerminology.entries]
					.filter((entry) => entry.required)
					.map((entry) => entry.sourceTerm),
			),
		];
		return {
			ledger: merged.nextLedger,
			terminology: merged.nextTerminology,
			glossary: merged.nextGlossary,
			glossaryRecord: merged.glossaryRecord,
			requiredTerms,
		};
	};

	if (explicitLegacy) {
		if (candidateText === null) {
			throw new WorkflowOperationError("INVALID_INPUT", "content is required with an explicit ledger payload");
		}
		// Legacy full-content path: whole-document invariant gate, explicit ledger merge.
		const merged = mergeTranslationLedgers(existingLedgers, {
			ledgerInput,
			terminologyInput,
			glossaryInput,
			sourceFile: sourcePath,
			translatedFile: targetPath,
			sourceSha256,
			translatedSha256: `sha256:${sha256Hex(candidateText)}`,
			language,
			polish,
		});
		if (merged.conflicts.length > 0) {
			throw new WorkflowOperationError("CONFLICT", merged.conflicts[0].message, {
				reason: "translation_ledger_conflict",
				conflicts: merged.conflicts,
			});
		}
		gateReport = assertWholeInvariants({
			sourceTex: sourceText,
			translatedTex: candidateText,
			glossary: merged.glossaryRecord,
			requiredTerms: [
				...new Set(
					[...merged.nextGlossary.entries, ...merged.nextTerminology.entries]
						.filter((entry) => entry.required)
						.map((entry) => entry.sourceTerm),
				),
			],
		});
		finalText = candidateText;
		nextLedger = merged.nextLedger;
		nextTerminology = merged.nextTerminology;
		nextGlossary = merged.nextGlossary;
		mode = "full";
		entriesOutcomes = deriveOutcomes({
			entries: nextLedger.entries,
			sourceTex: sourceText,
			translatedTex: finalText,
		});
	} else if (
		!hasBaseline &&
		(existingTarget === null ||
			(existingTarget !== null && candidateText !== null && payload.expectedHash !== undefined))
	) {
		if (candidateText === null) {
			throw new WorkflowOperationError("INVALID_INPUT", "translate requires content on first translation", {
				field: "content",
			});
		}
		// Initial full translation: create the target and auto-build per-segment ledger entries.
		const preliminary = mergeWithEntries(`sha256:${sha256Hex(candidateText)}`, []);
		gateReport = assertWholeInvariants({
			sourceTex: sourceText,
			translatedTex: candidateText,
			glossary: preliminary.glossaryRecord,
			requiredTerms: preliminary.requiredTerms,
		});
		const sourceDoc = segmentTex(sourceText);
		const candidateDoc = segmentTex(candidateText);
		const sourceLevels = sourceDoc.segments.map((segment) => segment.sectionCommand ?? "body");
		const candidateLevels = candidateDoc.segments.map((segment) => segment.sectionCommand ?? "body");
		if (
			sourceDoc.segments.length === 0 ||
			sourceDoc.segments.length !== candidateDoc.segments.length ||
			sourceLevels.join(",") !== candidateLevels.join(",")
		) {
			throw new WorkflowOperationError(
				"CONFLICT",
				"source and candidate TeX structure do not align; cannot create ledger baseline (zero writes)",
				{
					reason: "translation_structure_mismatch",
					sourceSegments: sourceDoc.segments.length,
					candidateSegments: candidateDoc.segments.length,
					sourceLevels,
					candidateLevels,
				},
			);
		}
		const autoEntries: TranslationLedgerEntry[] = [];
		for (let index = 0; index < sourceDoc.segments.length; index += 1) {
			const sourceSegment = sourceDoc.segments[index];
			const targetSegment = candidateDoc.segments[index];
			if (sourceSegment === undefined || targetSegment === undefined) continue;
			autoEntries.push(
				normalizeEntryForLedger({
					key: sourceSegment.key,
					source: sourceSegment.core,
					target: targetSegment.core,
					status: "translated",
				}),
			);
		}
		const merged = mergeWithEntries(`sha256:${sha256Hex(candidateText)}`, autoEntries);
		finalText = candidateText;
		nextLedger = merged.ledger;
		nextTerminology = merged.terminology;
		nextGlossary = merged.glossary;
		mode = "full";
		for (const entry of nextLedger.entries) actionNames[entry.key] = "created";
		entriesOutcomes = deriveOutcomes({
			entries: nextLedger.entries,
			sourceTex: sourceText,
			translatedTex: finalText,
			actions: actionNames,
		});
	} else if (!hasBaseline && existingTarget !== null) {
		throw new WorkflowOperationError(
			"CONFLICT",
			"existing translation target has no ledger baseline; refusing silent full overwrite (zero writes)",
			{
				reason: "no_baseline",
				path: targetPath,
				previousTarget,
				missingKeys: ledgerInput !== null ? ledgerInput.entries.map((entry) => entry.key) : [],
			},
		);
	} else if (hasBaseline && existingTarget === null) {
		throw new WorkflowOperationError(
			"CONFLICT",
			"translation target is missing while ledger baselines exist; refusing silent full overwrite (zero writes)",
			{
				reason: "target_missing_with_ledger_baseline",
				path: targetPath,
				ledgerKeys: existingEntries.map((entry) => entry.key),
			},
		);
	} else {
		// Incremental mode with existing target + ledger baselines.
		if (ledgerInput !== null && candidateText === null) {
			throw new WorkflowOperationError("INVALID_INPUT", "content is required with an explicit ledger payload");
		}
		const sourceDoc = segmentTex(sourceText);
		const targetDoc = segmentTex(existingTarget as string);
		const preliminary = mergeWithEntries(previousTarget.sha256 ?? sourceSha256, existingEntries);
		const analysis = analyzeExistingEntries(sourceDoc, targetDoc, existingEntries);
		const items = analysis.items;
		const matchedItems = items.filter(
			(item): item is ExistingEntryAnalysis & { sourceSegment: TexSegment; targetSegment: TexSegment } =>
				item.sourceSegment !== null && item.targetSegment !== null,
		);
		const sourceOrder = [...matchedItems]
			.sort((a, b) => sourceDoc.segments.indexOf(a.sourceSegment) - sourceDoc.segments.indexOf(b.sourceSegment))
			.map((item) => item.entry.key);
		const targetOrder = [...matchedItems]
			.sort((a, b) => targetDoc.segments.indexOf(a.targetSegment) - targetDoc.segments.indexOf(b.targetSegment))
			.map((item) => item.entry.key);
		const reordered = sourceOrder.join("|") !== targetOrder.join("|");
		const levelMismatchKeys = new Set(
			matchedItems
				.filter(
					(item) =>
						(item.sourceSegment.sectionCommand ?? "body") !== sectionCommandToken(item.entry.source) ||
						(item.targetSegment.sectionCommand ?? "body") !== sectionCommandToken(item.entry.target),
				)
				.map((item) => item.entry.key),
		);
		const entrySourceSegments = items
			.filter((item): item is ExistingEntryAnalysis & { sourceSegment: TexSegment } => item.sourceSegment !== null)
			.map((item) => ({ key: item.entry.key, sourceSegment: item.sourceSegment }));
		const needs = items
			.filter(
				(item): item is ExistingEntryAnalysis & { sourceSegment: TexSegment } =>
					item.sourceSegment !== null && item.sourceChanged && !item.targetChanged,
			)
			.map((item) => ({ key: item.entry.key, sourceSegment: item.sourceSegment }));
		const candidate = buildCandidateMap({
			candidateText,
			sourceDoc,
			needs,
			entrySourceSegments,
		});
		const candidateStructureMismatch = candidate?.structureMismatch === true;
		const updatedSegmentTexts = targetDoc.segments.map((segment) => segment.text);
		const nextEntries: TranslationLedgerEntry[] = [];
		const updatesForGate: { key: string; sourceTex: string; translatedTex: string }[] = [];
		const plannedUpdates: { key: string; targetIndex: number; candidateSegment: TexSegment }[] = [];
		const decisionByKey = new Map<
			string,
			{
				readonly action: string;
				readonly ledgerStatus: string;
				readonly note?: string;
			}
		>();
		const existingKeys = new Set(existingEntries.map((entry) => entry.key));
		for (const item of items) {
			const entry = item.entry;
			if (item.sourceSegment === null || item.targetSegment === null) {
				const reason =
					item.sourceSegment === null && item.targetSegment === null
						? "source_and_target_baseline_not_located"
						: item.sourceSegment === null
							? "source_segment_deleted_or_unlocated"
							: "target_segment_deleted_or_unlocated";
				missing.push({ key: entry.key, reason });
				conflicts.push({
					key: entry.key,
					kind: "baseline_not_located",
					reason,
					summary: `baseline could not be located in one side; current target bytes preserved for ${entry.key}`,
					source: {
						baseline: segmentExcerpt(entry.source) as SegmentExcerpt,
						current:
							segmentExcerpt(item.sourceSegment?.core ?? null) ??
							(segmentExcerpt(entry.source) as SegmentExcerpt),
						changed: item.sourceChanged,
					},
					target: {
						baseline: segmentExcerpt(entry.target) as SegmentExcerpt,
						current:
							segmentExcerpt(item.targetSegment?.core ?? null) ??
							(segmentExcerpt(entry.target) as SegmentExcerpt),
						changed: item.targetChanged,
						preserved: true,
					},
				});
				const updated = normalizeEntryForLedger({
					key: entry.key,
					source: entry.source,
					target: entry.target,
					status: "missing",
					note: reason,
				});
				nextEntries.push(updated);
				decisionByKey.set(entry.key, { action: "missing", ledgerStatus: "missing", note: reason });
				continue;
			}
			const sourceCurrent = item.sourceSegment.core;
			const targetCurrent = item.targetSegment.core;
			const targetIndex = targetDoc.segments.indexOf(item.targetSegment);
			if (reordered || levelMismatchKeys.has(entry.key)) {
				const reason = reordered ? "section_order_changed" : "section_level_changed";
				restructured.push({ key: entry.key, reason });
				conflicts.push({
					key: entry.key,
					kind: "structure_mismatch",
					reason,
					summary: `section order/level mismatch; current target bytes preserved for ${entry.key}`,
					source: {
						baseline: segmentExcerpt(entry.source) as SegmentExcerpt,
						current: segmentExcerpt(sourceCurrent) as SegmentExcerpt,
						changed: item.sourceChanged,
					},
					target: {
						baseline: segmentExcerpt(entry.target) as SegmentExcerpt,
						current: segmentExcerpt(targetCurrent) as SegmentExcerpt,
						changed: item.targetChanged,
						preserved: true,
					},
				});
				const updated = normalizeEntryForLedger({
					key: entry.key,
					source: entry.source,
					target: entry.target,
					status: "restructured",
					note: reason,
				});
				nextEntries.push(updated);
				decisionByKey.set(entry.key, {
					action: "preserved_restructured",
					ledgerStatus: "restructured",
					note: reason,
				});
				continue;
			}
			if (!item.sourceChanged && item.targetChanged) {
				const updated = normalizeEntryForLedger({
					key: entry.key,
					source: entry.source,
					target: entry.target,
					status: "manual",
					note: "manual target edit preserved; baseline unchanged",
				});
				nextEntries.push(updated);
				decisionByKey.set(entry.key, {
					action: "preserved_manual",
					ledgerStatus: "manual",
					note: "manual target edit preserved",
				});
				continue;
			}
			if (item.sourceChanged && item.targetChanged) {
				const reason = "source_and_target_changed";
				conflicts.push({
					key: entry.key,
					kind: "source_and_target_changed",
					reason,
					summary: `source and target both changed for ${entry.key}; current target bytes preserved`,
					source: {
						baseline: segmentExcerpt(entry.source) as SegmentExcerpt,
						current: segmentExcerpt(sourceCurrent) as SegmentExcerpt,
						changed: true,
					},
					target: {
						baseline: segmentExcerpt(entry.target) as SegmentExcerpt,
						current: segmentExcerpt(targetCurrent) as SegmentExcerpt,
						changed: true,
						preserved: true,
					},
				});
				const updated = normalizeEntryForLedger({
					key: entry.key,
					source: entry.source,
					target: entry.target,
					status: "conflict",
					note: "source and target both changed; target preserved",
				});
				nextEntries.push(updated);
				decisionByKey.set(entry.key, { action: "preserved_conflict", ledgerStatus: "conflict", note: reason });
				continue;
			}
			if (item.sourceChanged && !item.targetChanged) {
				const candidateSegment = candidate?.byEntryKey.get(entry.key);
				if (candidateSegment === undefined) {
					const reason = candidateStructureMismatch
						? (candidate?.error ?? "candidate_structure_mismatch")
						: candidate === null
							? "missing_candidate"
							: (candidate.error ?? "candidate_key_not_found");
					const kind =
						candidateStructureMismatch || candidate?.error === "candidate_section_marker_mismatch"
							? "candidate_structure_mismatch"
							: "missing_candidate";
					conflicts.push({
						key: entry.key,
						kind,
						reason,
						summary: `source changed for ${entry.key} without an aligned candidate translation; current target preserved`,
						source: {
							baseline: segmentExcerpt(entry.source) as SegmentExcerpt,
							current: segmentExcerpt(sourceCurrent) as SegmentExcerpt,
							changed: true,
						},
						target: {
							baseline: segmentExcerpt(entry.target) as SegmentExcerpt,
							current: segmentExcerpt(targetCurrent) as SegmentExcerpt,
							changed: false,
							preserved: true,
						},
					});
					const updated = normalizeEntryForLedger({
						key: entry.key,
						source: entry.source,
						target: entry.target,
						status: "conflict",
						note: reason,
					});
					nextEntries.push(updated);
					decisionByKey.set(entry.key, {
						action: "conflict_missing_candidate",
						ledgerStatus: "conflict",
						note: reason,
					});
					continue;
				}
				if (targetIndex < 0) {
					const reason = "target_segment_index_not_found";
					missing.push({ key: entry.key, reason });
					const updated = normalizeEntryForLedger({
						key: entry.key,
						source: entry.source,
						target: entry.target,
						status: "missing",
						note: reason,
					});
					nextEntries.push(updated);
					decisionByKey.set(entry.key, { action: "missing", ledgerStatus: "missing", note: reason });
					continue;
				}
				if (candidateSegment.core.length === 0) {
					const reason = "candidate_segment_empty";
					conflicts.push({
						key: entry.key,
						kind: "candidate_structure_mismatch",
						reason,
						summary: `candidate translation for ${entry.key} is empty; current target preserved`,
					});
					const updated = normalizeEntryForLedger({
						key: entry.key,
						source: entry.source,
						target: entry.target,
						status: "conflict",
						note: reason,
					});
					nextEntries.push(updated);
					decisionByKey.set(entry.key, {
						action: "conflict_candidate_empty",
						ledgerStatus: "conflict",
						note: reason,
					});
					continue;
				}
				updatesForGate.push({
					key: entry.key,
					sourceTex: sourceCurrent,
					translatedTex: candidateSegment.core,
				});
				plannedUpdates.push({ key: entry.key, targetIndex, candidateSegment });
				const updated = normalizeEntryForLedger({
					key: entry.key,
					source: sourceCurrent,
					target: candidateSegment.core,
					status: "translated",
				});
				nextEntries.push(updated);
				decisionByKey.set(entry.key, { action: "updated", ledgerStatus: "translated" });
				continue;
			}
			const candidateSegment = candidate?.byEntryKey.get(entry.key);
			if (
				candidateSegment !== undefined &&
				!candidateStructureMismatch &&
				canonicalTexBlock(candidateSegment.core) !== canonicalTexBlock(entry.target) &&
				candidateSegment.core.length > 0 &&
				targetIndex >= 0
			) {
				updatesForGate.push({
					key: entry.key,
					sourceTex: sourceCurrent,
					translatedTex: candidateSegment.core,
				});
				plannedUpdates.push({ key: entry.key, targetIndex, candidateSegment });
				const updated = normalizeEntryForLedger({
					key: entry.key,
					source: entry.source,
					target: candidateSegment.core,
					status: "translated",
				});
				nextEntries.push(updated);
				decisionByKey.set(entry.key, { action: "updated", ledgerStatus: "translated" });
				continue;
			}
			const keepStatus =
				entry.status === "pending" || entry.status === "translated" || entry.status === "verified"
					? entry.status
					: "translated";
			const kept = normalizeEntryForLedger({
				key: entry.key,
				source: entry.source,
				target: entry.target,
				status: keepStatus,
			});
			nextEntries.push(kept);
			decisionByKey.set(entry.key, { action: "unchanged", ledgerStatus: keepStatus });
		}

		const matchedSourceSegments = new Set<TexSegment>(
			items.filter((item) => item.sourceSegment !== null).map((item) => item.sourceSegment as TexSegment),
		);
		for (const segment of sourceDoc.segments) {
			if (matchedSourceSegments.has(segment)) continue;
			const rawKey = segment.key;
			const key = existingKeys.has(rawKey) ? `new:${rawKey}` : rawKey;
			missing.push({ key, reason: "source_segment_without_ledger_baseline" });
			conflicts.push({
				key,
				kind: "baseline_not_located",
				reason: "source_segment_without_ledger_baseline",
				summary: `new source segment ${key} has no ledger baseline; target not modified`,
				source: {
					baseline: segmentExcerpt(segment.core) as SegmentExcerpt,
					current: segmentExcerpt(segment.core) as SegmentExcerpt,
					changed: true,
				},
			});
		}
		const matchedTargetSegments = new Set<TexSegment>(
			items.filter((item) => item.targetSegment !== null).map((item) => item.targetSegment as TexSegment),
		);
		for (const segment of targetDoc.segments) {
			if (!matchedTargetSegments.has(segment)) unmatchedTargetKeys.push(segment.key);
		}
		unmatchedTargetKeys = [...new Set(unmatchedTargetKeys)].sort((a, b) => a.localeCompare(b));

		gateReport = assertSegmentInvariants({
			updates: updatesForGate,
			glossary: preliminary.glossaryRecord,
			requiredTerms: preliminary.requiredTerms,
		});
		for (const planned of plannedUpdates) {
			if (planned.targetIndex >= 0 && planned.targetIndex < updatedSegmentTexts.length) {
				updatedSegmentTexts[planned.targetIndex] = planned.candidateSegment.text;
			}
		}
		finalText =
			plannedUpdates.length > 0 ? renderSegmentedTex(targetDoc, updatedSegmentTexts) : (existingTarget as string);

		// Full merged target invariants before any write: label uniqueness + structure + matched-pair gate.
		const targetLabelCounts = new Map<string, number>();
		for (const label of extractBlockLabels(finalText)) {
			targetLabelCounts.set(label, (targetLabelCounts.get(label) ?? 0) + 1);
		}
		const sourceLabelCounts = new Map<string, number>();
		for (const label of extractBlockLabels(sourceText)) {
			sourceLabelCounts.set(label, (sourceLabelCounts.get(label) ?? 0) + 1);
		}
		const duplicateLabelFindings: TranslationFinding[] = [];
		for (const side of ["source", "translated"] as const) {
			const counts = side === "source" ? sourceLabelCounts : targetLabelCounts;
			for (const [label, count] of counts) {
				if (count > 1) {
					duplicateLabelFindings.push({
						code: "LABEL_DUPLICATE",
						severity: "error",
						message: `duplicate \\label{${label}} in ${side} TeX (${count} occurrences)`,
						key: label,
						details: { side, label, count },
					});
				}
			}
		}
		const balance = checkTexEnvironmentBalance(finalText, targetPath);
		const balanceErrors = balance.findings.filter((finding) => finding.severity === "error");
		if (duplicateLabelFindings.length > 0 || balanceErrors.length > 0) {
			const mergedErrors = [...duplicateLabelFindings, ...balanceErrors];
			throw new WorkflowOperationError(
				"CONFLICT",
				`merged target invariants violated (${mergedErrors.length} error(s)): ${mergedErrors
					.slice(0, 3)
					.map((finding) => finding.code)
					.join(", ")}`,
				{
					reason: "translation_merged_invariants_violated",
					findings: mergedErrors,
					errors: mergedErrors,
					warnings: [],
					missing,
					restructured,
					conflicts,
				},
			);
		}
		const updateByKey = new Map(plannedUpdates.map((planned) => [planned.key, planned]));
		const viewPairs = items
			.filter(
				(item): item is ExistingEntryAnalysis & { sourceSegment: TexSegment; targetSegment: TexSegment } =>
					item.sourceSegment !== null && item.targetSegment !== null,
			)
			.map((item) => {
				const planned = updateByKey.get(item.entry.key);
				return {
					key: item.entry.key,
					sourceCore: item.sourceSegment.core,
					targetCore: planned !== undefined ? planned.candidateSegment.core : item.targetSegment.core,
				};
			});
		const mergedFindings = [...gateReport.findings];
		const mergedWarnings = [...gateReport.warnings];
		const mergedHardInvariants = new Set(gateReport.hardInvariants);
		if (viewPairs.length > 0) {
			const viewSource = `\\begin{document}\n${viewPairs.map((pair) => pair.sourceCore).join("\n")}\n\\end{document}\n`;
			const viewTarget = `\\begin{document}\n${viewPairs.map((pair) => pair.targetCore).join("\n")}\n\\end{document}\n`;
			const mergedInvariantResult = checkTranslationInvariants({
				sourceTex: viewSource,
				translatedTex: viewTarget,
				glossary: preliminary.glossaryRecord,
				requiredTerms: preliminary.requiredTerms,
			});
			if (!mergedInvariantResult.ok) {
				throw new WorkflowOperationError(mergedInvariantResult.error.code, mergedInvariantResult.error.message, {
					...(mergedInvariantResult.error.details ?? {}),
					reason: "translation_merged_invariants_violated",
				});
			}
			const mergedInvariant = mergedInvariantResult.data;
			if (!mergedInvariant.ok) {
				const errors = mergedInvariant.findings.filter((finding) => finding.severity === "error");
				throw new WorkflowOperationError(
					"CONFLICT",
					`merged target invariants violated (${errors.length} error(s)): ${errors
						.slice(0, 3)
						.map((finding) => finding.code)
						.join(", ")}`,
					{
						reason: "translation_merged_invariants_violated",
						findings: mergedInvariant.findings,
						errors,
						warnings: mergedInvariant.warnings,
						hardInvariants: mergedInvariant.hardInvariants,
						missing,
						restructured,
						conflicts,
					},
				);
			}
			mergedFindings.push(...mergedInvariant.findings);
			mergedWarnings.push(...mergedInvariant.warnings);
			for (const item of mergedInvariant.hardInvariants) mergedHardInvariants.add(item);
		}
		gateReport = {
			ok: true,
			findings: mergedFindings,
			warnings: [...new Set(mergedWarnings)],
			hardInvariants: [...mergedHardInvariants],
		};

		const translatedShaFinal = `sha256:${sha256Hex(finalText)}`;
		const merged = mergeWithEntries(translatedShaFinal, nextEntries);
		nextLedger = merged.ledger;
		nextTerminology = merged.terminology;
		nextGlossary = merged.glossary;
		mode = "incremental";
		for (const entry of nextEntries) {
			const decision = decisionByKey.get(entry.key);
			if (decision !== undefined) {
				actionNames[entry.key] = decision.action;
				if (decision.note !== undefined) actionNotes[entry.key] = decision.note;
			}
		}
		entriesOutcomes = deriveOutcomes({
			entries: nextLedger.entries,
			sourceTex: sourceText,
			translatedTex: finalText,
			actions: actionNames,
			notes: actionNotes,
		});
		entriesOutcomes = entriesOutcomes.map((outcome) => {
			const note = outcome.note ?? actionNotes[outcome.key];
			return note !== undefined ? { ...outcome, note } : outcome;
		});
		missing = [...missing].sort((a, b) => a.key.localeCompare(b.key));
		restructured = [...restructured].sort((a, b) => a.key.localeCompare(b.key));
	}

	const translatedSha256 = `sha256:${sha256Hex(finalText)}`;
	const targetChanged = existingTarget !== finalText;
	const ledgerChanged =
		JSON.stringify(translationDocView(existingLedgers.ledger)) !== JSON.stringify(translationDocView(nextLedger));
	const terminologyChanged =
		JSON.stringify(termDocView(existingLedgers.terminology)) !== JSON.stringify(termDocView(nextTerminology));
	const glossaryChanged =
		JSON.stringify(termDocView(existingLedgers.glossary)) !== JSON.stringify(termDocView(nextGlossary));
	const warnings = [...new Set([...gateReport.warnings])];
	for (const entry of entriesOutcomes) {
		if (entry.status !== "fresh") {
			warnings.push(
				`translation entry ${entry.key}: ${entry.ledgerStatus} (${entry.status}${entry.note !== undefined ? `; ${entry.note}` : ""})`,
			);
		}
	}
	const report: TranslatePlan["report"] = {
		ok: gateReport.ok,
		findings: gateReport.findings,
		warnings,
		hardInvariants: gateReport.hardInvariants,
		mode,
		entries: entriesOutcomes,
		conflicts,
		missing,
		restructured,
	};
	return {
		mode,
		sourcePath,
		targetPath,
		sourceText,
		translatedText: finalText,
		existingTarget,
		previousTarget,
		sourceSha256,
		translatedSha256,
		language,
		polish,
		existingLedgers,
		nextLedger,
		nextTerminology,
		nextGlossary,
		targetChanged,
		ledgerChanged,
		terminologyChanged,
		glossaryChanged,
		entries: entriesOutcomes,
		conflicts,
		missing,
		restructured,
		unmatchedTargetKeys,
		report,
	};
}

function translateBaseFiles(plan: Pick<TranslatePlan, "sourcePath" | "targetPath">): readonly string[] {
	return [plan.sourcePath, plan.targetPath, TRANSLATION_LEDGER_PATH, TERMINOLOGY_LEDGER_PATH, GLOSSARY_LEDGER_PATH];
}

function buildTranslatePreview(ctx: ManuscriptContext, plan: TranslatePlan) {
	const baseStateHash = computeBaseStateHash(ctx, translateBaseFiles(plan));
	const previewDigest = computeDigestOf({
		action: "translate",
		mode: plan.mode,
		sourcePath: plan.sourcePath,
		targetPath: plan.targetPath,
		sourceSha256: plan.sourceSha256,
		translatedSha256: plan.translatedSha256,
		language: plan.language,
		polish: plan.polish,
		baseStateHash,
		targetChanged: plan.targetChanged,
		ledgerChanged: plan.ledgerChanged,
		terminologyChanged: plan.terminologyChanged,
		glossaryChanged: plan.glossaryChanged,
		entries: plan.entries,
		conflicts: plan.conflicts,
		missing: plan.missing,
		restructured: plan.restructured,
		unmatchedTargetKeys: plan.unmatchedTargetKeys,
		ledgerLogical: translationDocView(plan.nextLedger),
		terminologyLogical: termDocView(plan.nextTerminology),
		glossaryLogical: termDocView(plan.nextGlossary),
		report: plan.report,
	});
	const changedParts: string[] = [];
	if (plan.targetChanged) changedParts.push(`target ${plan.targetPath}`);
	if (plan.ledgerChanged) changedParts.push("translation ledger");
	if (plan.terminologyChanged) changedParts.push("terminology ledger");
	if (plan.glossaryChanged) changedParts.push("glossary ledger");
	const conflictPart =
		plan.conflicts.length > 0
			? `, ${plan.conflicts.length} conflict(s), ${plan.missing.length} missing, ${plan.restructured.length} restructured (preserved bytes)`
			: "";
	const manualPart =
		plan.entries.filter((entry) => entry.ledgerStatus === "manual" || entry.ledgerStatus === "manual_preserved")
			.length > 0
			? `, ${plan.entries.filter((entry) => entry.ledgerStatus === "manual" || entry.ledgerStatus === "manual_preserved").length} manual-preserved`
			: "";
	const summary =
		changedParts.length === 0
			? `translate (${plan.mode}) ${plan.sourcePath} -> ${plan.targetPath}: unchanged (0 writes)${conflictPart}${manualPart}`
			: `translate (${plan.mode}) ${plan.sourcePath} -> ${plan.targetPath} (${plan.language}, ${plan.polish}): update ${changedParts.join(", ")}${conflictPart}${manualPart}`;
	return {
		preview: { previewDigest, baseStateHash, summary },
		confirmExtra: `Translation gate passed (${plan.report.findings.length} finding(s), warnings=${plan.report.warnings.length}); hard invariants: ${plan.report.hardInvariants.join(", ")}. Overwriting existing target/ledgers creates a backup under project/backup/; conflicts and manual edits preserve current bytes.`,
	};
}

export function prepareTranslate(
	ctx: ManuscriptContext,
	payload: Record<string, unknown>,
): PreparedManuscriptOperation {
	return makePreparedOperation<TranslatePlan>(
		ctx,
		"translate",
		() => {
			const plan = buildTranslatePlan(ctx, payload);
			const preview = buildTranslatePreview(ctx, plan);
			return { ...preview, plan };
		},
		(plan) => {
			const changed = plan.targetChanged || plan.ledgerChanged || plan.terminologyChanged || plan.glossaryChanged;
			const now = ctx.clock.now();
			if (Number.isNaN(Date.parse(now))) {
				throw new WorkflowOperationError("INVALID_INPUT", "clock returned an invalid ISO timestamp");
			}
			const writes = changed
				? [
						...(plan.targetChanged
							? [{ relativePath: plan.targetPath, content: plan.translatedText, mode: 0o644 }]
							: []),
						...(plan.ledgerChanged
							? [
									{
										relativePath: TRANSLATION_LEDGER_PATH,
										content: serializeLedgerDocument(plan.nextLedger, now),
										mode: 0o644,
									},
								]
							: []),
						...(plan.terminologyChanged
							? [
									{
										relativePath: TERMINOLOGY_LEDGER_PATH,
										content: serializeTermDocument(plan.nextTerminology, now),
										mode: 0o644,
									},
								]
							: []),
						...(plan.glossaryChanged
							? [
									{
										relativePath: GLOSSARY_LEDGER_PATH,
										content: serializeTermDocument(plan.nextGlossary, now),
										mode: 0o644,
									},
								]
							: []),
					]
				: [];
			const preserveBackup =
				plan.previousTarget.exists &&
				(plan.conflicts.length > 0 || plan.missing.length > 0 || plan.restructured.length > 0);
			const commit =
				writes.length > 0
					? commitManuscriptWrites(ctx, writes, {
							action: "translate",
							reason: "tex-translate",
							...(preserveBackup ? { extraBackupPaths: [plan.targetPath] } : {}),
						})
					: { changed: false, files: [], readBackOk: true as const };
			const data = {
				schemaVersion: MANUSCRIPT_TRANSLATE_RESULT_SCHEMA_VERSION,
				changed: commit.changed,
				mode: plan.mode,
				sourcePath: plan.sourcePath,
				targetPath: plan.targetPath,
				sourceSha256: plan.sourceSha256,
				translatedSha256: plan.translatedSha256,
				language: plan.language,
				polish: plan.polish,
				previousTarget: plan.previousTarget,
				...(commit.changed && "backupRef" in commit && commit.backupRef !== undefined
					? { backupRef: commit.backupRef, backupId: commit.backupId }
					: {}),
				files: commit.files,
				readBackOk: true as const,
				entries: plan.entries,
				entryStatuses: plan.entries.map((entry) => ({ key: entry.key, status: entry.status })),
				manualPreserved: plan.entries.filter(
					(entry) => entry.ledgerStatus === "manual" || entry.ledgerStatus === "manual_preserved",
				),
				updatedKeys: plan.entries
					.filter((entry) => entry.action === "updated" || entry.action === "created")
					.map((entry) => entry.key),
				conflicts: plan.conflicts,
				missing: plan.missing,
				restructured: plan.restructured,
				unmatchedTargetKeys: plan.unmatchedTargetKeys,
				ledgers: {
					translation: {
						path: TRANSLATION_LEDGER_PATH,
						entryCount: plan.nextLedger.entries.length,
					},
					terminology: {
						path: TERMINOLOGY_LEDGER_PATH,
						entryCount: plan.nextTerminology.entries.length,
					},
					glossary: {
						path: GLOSSARY_LEDGER_PATH,
						entryCount: plan.nextGlossary.entries.length,
					},
				},
				report: plan.report,
				findings: plan.report.findings,
				warnings: plan.report.warnings,
				advisory: true as const,
				acceptance: false as const,
			};
			return commit.changed ? okCommitted(data) : okRead(data);
		},
	);
}

interface TranslateCheckPlan {
	readonly sourcePath: string;
	readonly targetPath: string;
	readonly reportPath: string;
	readonly reportContent: string;
	readonly report: {
		readonly ok: boolean;
		readonly findings: readonly TranslationFinding[];
		readonly warnings: readonly string[];
		readonly hardInvariants: readonly string[];
		readonly ledger: {
			readonly exists: boolean;
			readonly drift: readonly { readonly field: string; readonly expected: string; readonly actual: string }[];
			readonly entries: readonly DerivedEntryStatus[];
			readonly summary: Readonly<Record<DerivedTranslationStatus, number>>;
			readonly structuralMismatch: boolean;
		};
	};
	readonly entries: readonly DerivedEntryStatus[];
	readonly sourceSha256: string;
	readonly targetSha256: string;
	readonly existingReport: string | null;
}

function buildTranslateCheckReportMarkdown(input: {
	readonly sourcePath: string;
	readonly targetPath: string;
	readonly sourceSha256: string;
	readonly targetSha256: string;
	readonly findings: readonly TranslationFinding[];
	readonly warnings: readonly string[];
	readonly ledgerExists: boolean;
	readonly drift: readonly { readonly field: string; readonly expected: string; readonly actual: string }[];
	readonly hardInvariants: readonly string[];
	readonly entries: readonly DerivedEntryStatus[];
	readonly entrySummary: Readonly<Record<DerivedTranslationStatus, number>>;
	readonly structuralMismatch: boolean;
}): string {
	const lines: string[] = [
		"# Translation check",
		"",
		`- source: ${input.sourcePath} (${input.sourceSha256})`,
		`- target: ${input.targetPath} (${input.targetSha256})`,
		`- ledger: ${input.ledgerExists ? "present" : "missing"}`,
		`- ok: ${input.findings.some((finding) => finding.severity === "error") || input.drift.length > 0 ? "false" : "true"}`,
		`- hardInvariants: ${input.hardInvariants.join(", ")}`,
		`- entrySummary: fresh=${input.entrySummary.fresh}, stale=${input.entrySummary.stale}, manual=${input.entrySummary.manual}, conflict=${input.entrySummary.conflict}, missing=${input.entrySummary.missing}, restructured=${input.entrySummary.restructured}`,
		`- structuralMismatch: ${input.structuralMismatch}`,
		"- advisory: true; acceptance: false; real compile/visual/live verification: BLOCKED",
		"",
		"## Entry statuses",
		"",
	];
	if (input.entries.length === 0) {
		lines.push("- none");
	} else {
		for (const entry of input.entries) {
			lines.push(
				`- ${entry.key}: ${entry.status} (sourceChanged=${entry.sourceChanged}, targetChanged=${entry.targetChanged}${entry.reason !== null ? `, reason=${entry.reason}` : ""})`,
			);
		}
	}
	lines.push("", "## Findings", "");
	if (input.findings.length === 0 && input.drift.length === 0) {
		lines.push("- none");
	} else {
		for (const finding of input.findings) {
			lines.push(`- [${finding.severity}] ${finding.code}: ${finding.message}`);
		}
		for (const item of input.drift) {
			lines.push(`- [error] LEDGER_DRIFT ${item.field}: expected ${item.expected}, actual ${item.actual}`);
		}
	}
	lines.push("", "## Warnings", "");
	if (input.warnings.length === 0) lines.push("- none");
	else for (const warning of input.warnings) lines.push(`- ${warning}`);
	lines.push("");
	return lines.join("\n");
}

export function prepareTranslateCheck(
	ctx: ManuscriptContext,
	payload: Record<string, unknown>,
): PreparedManuscriptOperation {
	return makePreparedOperation<TranslateCheckPlan>(
		ctx,
		"translate_check",
		() => {
			const normalizedPayloadPath =
				typeof payload.path === "string" && payload.path.length > 0
					? normalizeManuscriptRelativePath(payload.path, "path")
					: undefined;
			const sourcePath =
				payload.source !== undefined
					? normalizeManuscriptRelativePath(payload.source, "source")
					: normalizedPayloadPath?.toLowerCase().endsWith(".zh.tex")
						? normalizedPayloadPath
						: MAIN_ZH_TEX_PATH;
			const explicitTarget = payload.target;
			const normalizedTarget =
				explicitTarget !== undefined
					? normalizeManuscriptRelativePath(explicitTarget, "target")
					: normalizedPayloadPath !== undefined &&
							normalizedPayloadPath !== sourcePath &&
							!normalizedPayloadPath.toLowerCase().endsWith(".md")
						? normalizedPayloadPath
						: MAIN_TEX_PATH;
			const outputPathRaw =
				payload.outputPath !== undefined
					? payload.outputPath
					: normalizedPayloadPath?.toLowerCase().endsWith(".md")
						? normalizedPayloadPath
						: "project/review-translation.md";
			const reportPath = validateManuscriptTargetPath(ctx, outputPathRaw, {
				...(typeof payload.phaseId === "string" && payload.phaseId.length > 0
					? { phaseId: payload.phaseId }
					: { phaseId: undefined }),
				allowedExtensions: [".md"],
			});
			const sourceText = readTextSafe(ctx, sourcePath, { allowMissing: false, maxBytes: 2_097_152 });
			const targetText = readTextSafe(ctx, normalizedTarget, { allowMissing: false, maxBytes: 2_097_152 });
			if (sourceText === null)
				throw new WorkflowOperationError("NOT_FOUND", `translation source missing: ${sourcePath}`);
			if (targetText === null)
				throw new WorkflowOperationError("NOT_FOUND", `translation target missing: ${normalizedTarget}`);
			const ledgers = readTranslationLedgers(ctx);
			const requiredTerms = [
				...new Set(
					[...(ledgers.glossary?.entries ?? []), ...(ledgers.terminology?.entries ?? [])]
						.filter((entry) => entry.required)
						.map((entry) => entry.sourceTerm),
				),
			];
			const derived =
				ledgers.ledger !== null
					? deriveTranslationEntryStatuses({
							sourceTex: sourceText,
							translatedTex: targetText,
							entries: ledgers.ledger.entries,
						})
					: { ...emptyDerived(), structuralMismatch: false, sourceSegmentCount: 0, targetSegmentCount: 0 };
			const invariantResult = checkTranslationInvariants({
				sourceTex: sourceText,
				translatedTex: targetText,
				glossary: ledgers.glossaryRecord,
				requiredTerms,
			});
			if (!invariantResult.ok) {
				throw new WorkflowOperationError(invariantResult.error.code, invariantResult.error.message, {
					...(invariantResult.error.details ?? {}),
					entries: derived.entries,
					entrySummary: derived.summary,
				});
			}
			const invariant = invariantResult.data;
			const sourceSha256 = `sha256:${sha256Hex(sourceText)}`;
			const targetSha256 = `sha256:${sha256Hex(targetText)}`;
			const drift: { field: string; expected: string; actual: string }[] = [];
			const findings: TranslationFinding[] = [...invariant.findings];
			const warnings: string[] = [...invariant.warnings];
			for (const entry of derived.entries) {
				if (entry.status !== "fresh") {
					warnings.push(
						`translation entry ${entry.key}: ${entry.status}${entry.reason !== null ? ` (${entry.reason})` : ""}`,
					);
					findings.push({
						code: "TRANSLATION_ENTRY_STATUS",
						severity: "warning",
						message: `translation entry ${entry.key} is ${entry.status}`,
						key: entry.key,
						details: { key: entry.key, status: entry.status, reason: entry.reason },
					});
				}
			}
			if (derived.structuralMismatch) {
				warnings.push("translation entry structure no longer matches current source/target segmentation");
			}
			if (!ledgers.ledgerExists) {
				warnings.push(`${TRANSLATION_LEDGER_PATH} does not exist; ledger drift check skipped`);
			} else if (ledgers.ledger !== null) {
				const ledger = ledgers.ledger;
				if (ledger.sourceSha256 !== undefined && ledger.sourceSha256 !== sourceSha256) {
					drift.push({ field: "sourceSha256", expected: ledger.sourceSha256, actual: sourceSha256 });
				}
				if (ledger.translatedSha256 !== undefined && ledger.translatedSha256 !== targetSha256) {
					drift.push({
						field: "translatedSha256",
						expected: ledger.translatedSha256,
						actual: targetSha256,
					});
				}
				for (const item of drift) {
					findings.push({
						code: "LEDGER_DRIFT",
						severity: "error",
						message: `translation ledger drift for ${item.field}: ledger has ${item.expected}, file has ${item.actual}`,
						details: item,
					});
				}
			}
			const ledgerReport = {
				exists: ledgers.ledgerExists,
				drift,
				entries: derived.entries,
				summary: derived.summary,
				structuralMismatch: derived.structuralMismatch,
			};
			const reportBase = {
				findings,
				warnings,
				hardInvariants: invariant.hardInvariants,
				ledger: ledgerReport,
			};
			const errors = findings.filter((finding) => finding.severity === "error");
			if (!invariant.ok || errors.length > 0) {
				const errorsList = errors.length > 0 ? errors : invariant.findings.filter((f) => f.severity === "error");
				const report = { ok: false, ...reportBase };
				throw new WorkflowOperationError(
					"CONFLICT",
					`translate_check failed (${errorsList.length} error(s)): ${errorsList
						.slice(0, 3)
						.map((finding) => finding.code)
						.join(", ")}`,
					{
						reason: "translate_check_failed",
						findings,
						errors: errorsList,
						drift,
						ledgerExists: ledgers.ledgerExists,
						entries: derived.entries,
						entrySummary: derived.summary,
						structuralMismatch: derived.structuralMismatch,
						report,
					},
				);
			}
			const reportContent = buildTranslateCheckReportMarkdown({
				sourcePath,
				targetPath: normalizedTarget,
				sourceSha256,
				targetSha256,
				findings,
				warnings,
				ledgerExists: ledgers.ledgerExists,
				drift,
				hardInvariants: invariant.hardInvariants,
				entries: derived.entries,
				entrySummary: derived.summary,
				structuralMismatch: derived.structuralMismatch,
			});
			const existingReport = readTextSafe(ctx, reportPath, { allowMissing: true, maxBytes: 2_097_152 });
			const baseStateHash = computeBaseStateHash(ctx, [
				sourcePath,
				normalizedTarget,
				reportPath,
				TRANSLATION_LEDGER_PATH,
				TERMINOLOGY_LEDGER_PATH,
				GLOSSARY_LEDGER_PATH,
			]);
			const previewDigest = computeDigestOf({
				action: "translate_check",
				sourcePath,
				targetPath: normalizedTarget,
				sourceSha256,
				targetSha256,
				ledgers: {
					ledger: ledgers.ledgerRawSha256,
					terminology: ledgers.terminologyRawSha256,
					glossary: ledgers.glossaryRawSha256,
				},
				entries: derived.entries,
				entrySummary: derived.summary,
				structuralMismatch: derived.structuralMismatch,
				reportPath,
				reportContentSha256: `sha256:${sha256Hex(reportContent)}`,
				baseStateHash,
			});
			const preview = {
				previewDigest,
				baseStateHash,
				summary: `translate_check ${sourcePath} -> ${normalizedTarget}: ok (${findings.length} finding(s), warnings=${warnings.length}, entries=${derived.entries.length}); write report ${reportPath}`,
			};
			const report = { ok: true, ...reportBase };
			return {
				preview,
				confirmExtra:
					"translate_check is a hard gate: invariant/drift errors fail closed with zero writes; report only records the passed deterministic check (not compile/visual/live acceptance).",
				plan: {
					sourcePath,
					targetPath: normalizedTarget,
					reportPath,
					reportContent,
					report,
					entries: derived.entries,
					sourceSha256,
					targetSha256,
					existingReport,
				},
			};
		},
		(plan) => {
			const changed = plan.existingReport !== plan.reportContent;
			const commit = changed
				? commitManuscriptWrites(
						ctx,
						[{ relativePath: plan.reportPath, content: plan.reportContent, mode: 0o644 }],
						{ action: "translate_check", reason: "translation check report" },
					)
				: { changed: false, files: [], readBackOk: true as const };
			const data = {
				schemaVersion: MANUSCRIPT_TRANSLATE_RESULT_SCHEMA_VERSION,
				changed: commit.changed,
				ok: true,
				sourcePath: plan.sourcePath,
				targetPath: plan.targetPath,
				sourceSha256: plan.sourceSha256,
				targetSha256: plan.targetSha256,
				entries: plan.entries,
				entryStatuses: plan.entries.map((entry) => ({ key: entry.key, status: entry.status })),
				reportPath: plan.reportPath,
				report: plan.report,
				findings: plan.report.findings,
				warnings: plan.report.warnings,
				...(commit.changed && "backupRef" in commit && commit.backupRef !== undefined
					? { backupRef: commit.backupRef, backupId: commit.backupId }
					: {}),
				files: commit.files,
				readBackOk: true as const,
				advisory: true as const,
				acceptance: false as const,
			};
			return commit.changed ? okCommitted(data) : okRead(data);
		},
	);
}
