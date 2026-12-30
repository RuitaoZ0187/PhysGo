// Batch reference library import for the literature capability group.
//
// Boundaries:
// - Offline only; explicit structured metadata; no network/process/Pi.
// - Single editable library: references/ref.bib (+ index.md, <key>/main.md,
//   <key>/notes.md). `ref.bib` is append-only for new keys; explicit updates
//   (update + expectedHash) replace only the targeted entry bytes.
// - Batch max 100 entries; identical repeats are idempotent (duplicateKeys,
//   no writes); differing duplicates are CONFLICT with zero writes unless an
//   explicit update with matching expectedHash is supplied.
// - Notes are never evidence: every result carries notesAreNotEvidence: true.
// - Paths stay inside the project root and reject symlinks/escape.
// - Apply goes through finishApplyWithState: lock, backup, atomic writes,
//   readback, rollback and state activity update.

import {
	type ClockPort,
	type ConfirmBinding,
	type WorkflowActor,
	WorkflowOperationError,
	type WorkflowResult,
} from "../contracts/ports.ts";
import { type PgStateV1, URL_REF_PATTERN } from "../contracts/state.ts";
import { finishApplyWithState, type PreviewBase } from "../op-helpers.ts";
import * as bibtex from "../references/bibtex.ts";
import {
	hasControlChar,
	invalidInput,
	type NormalizedMetadata,
	normalizeArxivInput,
	normalizeDoiInput,
	normalizeOptionalSingleLine,
	normalizeReferenceAuthors,
	normalizeReferenceTitle,
	normalizeReferenceYear,
	normalizeTextContent,
	normalizeUrlInput,
	REFERENCE_LIBRARY_BIB_PATH,
	REFERENCE_LIBRARY_DIR,
	REFERENCE_LIBRARY_INDEX_PATH,
	REFERENCE_LIBRARY_LIMITS,
	type ReferenceEntryType,
	URL_USERINFO_PATTERN,
	validateReferenceKey,
} from "../references/metadata.ts";
import { defaultReferenceNotesContent, normalizeReferenceVersion } from "../references/notes.ts";
import { fail, failFromError, okCommitted, okRead } from "../result.ts";
import { appendRecentActivity, computeDigest, loadStateOrThrow, withUpdatedAt } from "../state/owner.ts";
import { validatePgStateV1 } from "../state/validate.ts";
import { canonicalJson, type StoragePaths, sha256Hex } from "../storage/index.ts";
import { readSafeProjectText, safeResolveProjectPath } from "./paths.ts";

type PlainRecord = Record<string, unknown>;

export const REFERENCE_BATCH_SCHEMA_VERSION = "pg-reference-batch-1" as const;

export const REFERENCE_BATCH_LIMITS = {
	maxEntriesPerImport: 100,
	maxLibraryEntries: REFERENCE_LIBRARY_LIMITS.maxLibraryEntries,
	maxBibBytes: REFERENCE_LIBRARY_LIMITS.maxBibBytes,
	maxIndexBytes: REFERENCE_LIBRARY_LIMITS.maxIndexBytes,
	maxEntryFileBytes: REFERENCE_LIBRARY_LIMITS.maxEntryFileBytes,
	maxMainChars: REFERENCE_LIBRARY_LIMITS.maxMainChars,
	maxNotesChars: REFERENCE_LIBRARY_LIMITS.maxNotesChars,
	maxTitleChars: REFERENCE_LIBRARY_LIMITS.maxTitleChars,
	maxAuthors: REFERENCE_LIBRARY_LIMITS.maxAuthors,
	maxAuthorChars: REFERENCE_LIBRARY_LIMITS.maxAuthorChars,
	maxVenueChars: REFERENCE_LIBRARY_LIMITS.maxVenueChars,
	maxDoiChars: REFERENCE_LIBRARY_LIMITS.maxDoiChars,
	maxArxivChars: REFERENCE_LIBRARY_LIMITS.maxArxivChars,
	maxUrlChars: REFERENCE_LIBRARY_LIMITS.maxUrlChars,
	maxLocatorChars: REFERENCE_LIBRARY_LIMITS.maxLocatorChars,
	maxRefs: REFERENCE_LIBRARY_LIMITS.maxRefs,
	maxRefChars: REFERENCE_LIBRARY_LIMITS.maxRefChars,
	maxUpdateHashChars: REFERENCE_LIBRARY_LIMITS.maxUpdateHashChars,
} as const;

const ENTRY_INPUT_KEYS = new Set<string>([
	"key",
	"type",
	"entryType",
	"title",
	"authors",
	"author",
	"year",
	"venue",
	"journal",
	"doi",
	"arxiv",
	"eprint",
	"version",
	"url",
	"locator",
	"refs",
	"notes",
	"sourceRef",
	"mainContent",
	"main",
	"content",
	"update",
	"expectedHash",
	"expectedExistingHash",
]);

interface NormalizedBatchEntry {
	readonly entry: NormalizedMetadata;
	readonly mainContent?: string;
	readonly notes?: string;
	readonly updateRequested: boolean;
	readonly expectedHash?: string;
}

export interface ReferenceBatchConflict {
	readonly key: string;
	readonly reason: string;
	readonly fields?: readonly string[];
	readonly existingHash?: string;
}

export type ReferenceBatchChange = bibtex.ReferenceChange;

export interface ReferenceBatchPreview extends PreviewBase {
	readonly schemaVersion: typeof REFERENCE_BATCH_SCHEMA_VERSION;
	readonly action: "reference_import";
	readonly entries: readonly NormalizedMetadata[];
	readonly newKeys: readonly string[];
	readonly duplicateKeys: readonly string[];
	readonly updatedKeys: readonly string[];
	readonly conflicts: readonly ReferenceBatchConflict[];
	readonly changes: readonly ReferenceBatchChange[];
	readonly changed: boolean;
	readonly canApply: boolean;
	readonly bibAppendCount: number;
	readonly notesAreNotEvidence: true;
	readonly warnings: readonly string[];
}

export interface ReferenceBatchApplyResult {
	readonly action: "reference_import";
	readonly schemaVersion: typeof REFERENCE_BATCH_SCHEMA_VERSION;
	readonly stateHash: string;
	readonly changed: boolean;
	readonly previewDigest: string;
	readonly newKeys: readonly string[];
	readonly duplicateKeys: readonly string[];
	readonly updatedKeys: readonly string[];
	readonly conflicts: readonly ReferenceBatchConflict[];
	readonly files: readonly ReferenceBatchChange[];
	readonly bibAppendCount: number;
	readonly backupRef?: string;
	readonly readBackOk: true;
	readonly notesAreNotEvidence: true;
	readonly warnings: readonly string[];
}

interface ExistingLibraryEntry {
	readonly key: string;
	readonly metadata: NormalizedMetadata;
	readonly existingHash: string;
	readonly bibEntry: bibtex.ParsedBibEntry | null;
	readonly main: bibtex.ExistingEntryFile;
	readonly notes: bibtex.ExistingEntryFile;
}

interface BatchComputation {
	readonly preview: ReferenceBatchPreview;
	readonly writes: readonly { readonly path: string; readonly content: string }[];
	readonly createDirs: readonly string[];
	readonly normalized: readonly NormalizedBatchEntry[];
	readonly existing: ReadonlyMap<string, ExistingLibraryEntry>;
	readonly bibContent: string;
	readonly existingBibExists: boolean;
}

function isPlainRecord(value: unknown): value is PlainRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasDefined(record: PlainRecord, key: string): boolean {
	return Object.hasOwn(record, key) && record[key] !== undefined;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function normalizeAuthors(raw: unknown): readonly string[] {
	let list: unknown[];
	if (Array.isArray(raw)) list = raw;
	else if (typeof raw === "string") {
		list = raw
			.split(/[;,]/)
			.map((item) => item.trim())
			.filter((item) => item.length > 0);
	} else {
		invalidInput("authors must be an array of strings or a delimited string", { field: "authors" });
	}
	return normalizeReferenceAuthors(list);
}

function normalizeRefs(paths: StoragePaths, value: unknown): readonly string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) invalidInput("refs must be an array of strings", { field: "refs" });
	if (value.length > REFERENCE_BATCH_LIMITS.maxRefs) {
		invalidInput(`refs exceeds ${REFERENCE_BATCH_LIMITS.maxRefs} entries`, { field: "refs" });
	}
	const refs: string[] = [];
	for (const raw of value) {
		if (typeof raw !== "string") invalidInput("refs entries must be strings", { field: "refs" });
		if (raw.length === 0 || raw.length > REFERENCE_BATCH_LIMITS.maxRefChars || hasControlChar(raw)) {
			invalidInput("refs entry is empty, too long, or contains control characters", { field: "refs" });
		}
		const item = raw.trim();
		if (item.length === 0) invalidInput("refs entry must be non-empty", { field: "refs" });
		if (/^https?:\/\//i.test(item)) {
			if (!URL_REF_PATTERN.test(item) || URL_USERINFO_PATTERN.test(item)) {
				throw new WorkflowOperationError("PATH_DENIED", "ref URL must not contain credentials", { field: "refs" });
			}
			refs.push(item);
			continue;
		}
		try {
			safeResolveProjectPath(paths, item, { allowMissing: true });
		} catch (error) {
			if (error instanceof WorkflowOperationError) {
				throw new WorkflowOperationError("PATH_DENIED", `unsafe ref path: ${error.message}`, {
					field: "refs",
					value: item.slice(0, 120),
				});
			}
			throw error;
		}
		refs.push(item);
	}
	return refs;
}

function normalizeType(value: unknown, arxiv: string | undefined): ReferenceEntryType {
	if (value === undefined) return arxiv ? "preprint" : "article";
	if (typeof value !== "string" || !["article", "book", "preprint"].includes(value)) {
		invalidInput("type/entryType must be one of article|book|preprint", { field: "type" });
	}
	return value as ReferenceEntryType;
}

interface UpdateSpec {
	readonly updateRequested: boolean;
	readonly expectedHash?: string;
}

function normalizeUpdateSpec(
	raw: PlainRecord,
	index: number,
	batchDefaults: { readonly forceUpdate: boolean; readonly expectedHash?: string },
): UpdateSpec {
	let updateRequested = false;
	let expectedHash: string | undefined;
	const updateRaw = raw.update;
	if (updateRaw !== undefined) {
		if (typeof updateRaw === "boolean") {
			updateRequested = updateRaw;
		} else if (isPlainRecord(updateRaw)) {
			for (const key of Object.keys(updateRaw)) {
				if (key !== "expectedHash" && key !== "expectedExistingHash") {
					invalidInput(`entries[${index}].update contains unsupported field: ${key}`);
				}
			}
			updateRequested = true;
			const value = updateRaw.expectedHash ?? updateRaw.expectedExistingHash;
			if (value !== undefined) {
				if (typeof value !== "string") invalidInput("expectedHash must be a string", { field: "expectedHash" });
				expectedHash = value;
			}
		} else {
			invalidInput("update must be a boolean or {expectedHash}", { field: "update" });
		}
	}
	for (const candidate of [raw.expectedHash, raw.expectedExistingHash]) {
		if (candidate === undefined) continue;
		if (typeof candidate !== "string") invalidInput("expectedHash must be a string", { field: "expectedHash" });
		if (expectedHash !== undefined && expectedHash !== candidate) {
			invalidInput("conflicting expectedHash values", { field: "expectedHash" });
		}
		expectedHash = candidate;
	}
	if (expectedHash !== undefined && !updateRequested && !batchDefaults.forceUpdate) {
		invalidInput("expectedHash requires explicit update=true", { field: "update" });
	}
	if (batchDefaults.forceUpdate) {
		updateRequested = true;
		expectedHash = expectedHash ?? batchDefaults.expectedHash;
	}
	if (updateRequested) {
		if (expectedHash === undefined || expectedHash.length === 0) {
			invalidInput("explicit update requires expectedHash", { field: "expectedHash" });
		}
		if (expectedHash.length > REFERENCE_BATCH_LIMITS.maxUpdateHashChars || hasControlChar(expectedHash)) {
			invalidInput("expectedHash is malformed", { field: "expectedHash" });
		}
	}
	return {
		updateRequested,
		...(expectedHash !== undefined ? { expectedHash } : {}),
	};
}

function normalizeBatchEntry(
	paths: StoragePaths,
	raw: unknown,
	index: number,
	batchDefaults: {
		readonly forceUpdate: boolean;
		readonly expectedHash?: string;
	},
): NormalizedBatchEntry {
	if (!isPlainRecord(raw)) invalidInput(`entries[${index}] must be an object`, { field: `entries[${index}]` });
	for (const key of Object.keys(raw)) {
		if (!ENTRY_INPUT_KEYS.has(key)) {
			invalidInput(`entries[${index}] contains unsupported field: ${key}`, { field: `entries[${index}]` });
		}
	}
	const key = validateReferenceKey(raw.key, `entries[${index}].key`);
	let arxiv = normalizeArxivInput(raw.arxiv ?? raw.eprint);
	const versionRaw = raw.version;
	const version = normalizeReferenceVersion(versionRaw, `entries[${index}].version`);
	if (arxiv !== undefined && version !== undefined) {
		const suffix = /^v?\d{1,3}$/.test(version) ? `v${version.replace(/^v/i, "")}` : version;
		if (suffix.length > 0 && !/v\d{1,3}$/i.test(arxiv)) arxiv = `${arxiv}${suffix}`;
	}
	const type = normalizeType(raw.type ?? raw.entryType, arxiv);
	const title = normalizeReferenceTitle(raw.title);
	const rawAuthors = raw.authors ?? raw.author;
	if (rawAuthors === undefined) invalidInput(`entries[${index}].authors is required`, { field: "authors" });
	const authors = normalizeAuthors(rawAuthors);
	const year = normalizeReferenceYear(raw.year);
	const venue = normalizeOptionalSingleLine(raw.venue ?? raw.journal, "venue", REFERENCE_BATCH_LIMITS.maxVenueChars);
	const doi = normalizeDoiInput(raw.doi);
	const url = normalizeUrlInput(raw.url);
	const locator = normalizeOptionalSingleLine(
		raw.locator ?? raw.sourceRef,
		"locator",
		REFERENCE_BATCH_LIMITS.maxLocatorChars,
	);
	const refs = normalizeRefs(paths, raw.refs);
	const hasMainContent = hasDefined(raw, "mainContent");
	const hasMain = hasDefined(raw, "main");
	const hasContent = hasDefined(raw, "content");
	const mainAliases = [hasMainContent, hasMain, hasContent].filter(Boolean).length;
	if (mainAliases > 1) invalidInput(`entries[${index}] provide only one of mainContent/main/content`);
	const mainRaw = hasMainContent ? raw.mainContent : hasMain ? raw.main : hasContent ? raw.content : undefined;
	const mainContent =
		mainRaw === undefined
			? undefined
			: normalizeTextContent(mainRaw, `entries[${index}].mainContent`, REFERENCE_BATCH_LIMITS.maxMainChars);
	const notes =
		raw.notes === undefined
			? undefined
			: normalizeTextContent(raw.notes, `entries[${index}].notes`, REFERENCE_BATCH_LIMITS.maxNotesChars);
	const updateSpec = normalizeUpdateSpec(raw, index, batchDefaults);
	const updateRequested = updateSpec.updateRequested;
	const expectedHash = updateSpec.expectedHash;
	const metadata: NormalizedMetadata = {
		key,
		type,
		title,
		authors,
		year,
		...(venue !== undefined ? { venue } : {}),
		...(doi !== undefined ? { doi } : {}),
		...(arxiv !== undefined ? { arxiv } : {}),
		...(version !== undefined ? { version } : {}),
		...(url !== undefined ? { url } : {}),
		...(locator !== undefined ? { locator } : {}),
		refs,
	};
	return {
		entry: metadata,
		...(mainContent !== undefined ? { mainContent } : {}),
		...(notes !== undefined ? { notes } : {}),
		updateRequested,
		...(expectedHash !== undefined ? { expectedHash } : {}),
	};
}

export function parseReferenceBatchInput(paths: StoragePaths, payload: PlainRecord): readonly NormalizedBatchEntry[] {
	const rawEntries = hasDefined(payload, "entries") ? payload.entries : payload.references;
	if (!Array.isArray(rawEntries)) {
		invalidInput("reference_import requires an entries/references array", { field: "entries" });
	}
	if (rawEntries.length === 0) invalidInput("entries must contain at least one entry", { field: "entries" });
	if (rawEntries.length > REFERENCE_BATCH_LIMITS.maxEntriesPerImport) {
		invalidInput(`entries exceeds ${REFERENCE_BATCH_LIMITS.maxEntriesPerImport} entries`, { field: "entries" });
	}
	const updateRaw = payload.update;
	let defaultUpdate = false;
	let defaultExpectedHash: string | undefined;
	let targetedKey: string | undefined;
	let targetedObject = false;
	if (updateRaw !== undefined) {
		if (typeof updateRaw === "boolean") {
			defaultUpdate = updateRaw;
		} else if (isPlainRecord(updateRaw)) {
			for (const key of Object.keys(updateRaw)) {
				if (key !== "expectedHash" && key !== "expectedExistingHash" && key !== "key") {
					invalidInput(`reference_import update contains unsupported field: ${key}`);
				}
			}
			if (hasDefined(updateRaw, "key")) targetedKey = validateReferenceKey(updateRaw.key, "update.key");
			const hash = updateRaw.expectedHash ?? updateRaw.expectedExistingHash;
			if (hash !== undefined) {
				if (typeof hash !== "string") invalidInput("update.expectedHash must be a string");
				defaultExpectedHash = hash;
			}
			defaultUpdate = true;
			targetedObject = true;
			if (targetedKey === undefined && rawEntries.length > 1) {
				invalidInput("reference_import update object requires key when entries has multiple items", {
					field: "update.key",
				});
			}
		} else {
			invalidInput("reference_import update must be a boolean or {expectedHash,key?}", { field: "update" });
		}
	}
	const entries: NormalizedBatchEntry[] = [];
	rawEntries.forEach((raw, index) => {
		if (!isPlainRecord(raw)) {
			invalidInput(`entries[${index}] must be an object`, { field: `entries[${index}]` });
		}
		let forceUpdate = false;
		let forcedHash: string | undefined;
		if (defaultUpdate) {
			if (targetedObject) {
				const matchesTarget = targetedKey === undefined || raw.key === targetedKey;
				if (matchesTarget) {
					forceUpdate = raw.update === undefined;
					forcedHash = defaultExpectedHash;
				}
			} else {
				// Top-level update=true applies to every entry (each must carry/have expectedHash).
				forceUpdate = raw.update === undefined;
			}
		}
		entries.push(
			normalizeBatchEntry(paths, raw, index, {
				forceUpdate,
				...(forcedHash !== undefined ? { expectedHash: forcedHash } : {}),
			}),
		);
	});
	return entries;
}

function readEntryFile(paths: StoragePaths, relativePath: string): bibtex.ExistingEntryFile {
	const read = readSafeProjectText(paths, relativePath, {
		maxBytes: REFERENCE_BATCH_LIMITS.maxEntryFileBytes,
		allowMissing: true,
	});
	if (!read.exists) return { exists: false, content: null };
	// Ensure symlinks were rejected by readSafeProjectText before we ever write.
	return { exists: true, content: read.content };
}

function loadExistingLibrary(
	paths: StoragePaths,
	parsedBib: readonly bibtex.ParsedBibEntry[],
): Map<string, ExistingLibraryEntry> {
	const map = new Map<string, ExistingLibraryEntry>();
	for (const bibEntry of parsedBib) {
		const metadata = bibtex.metadataFromParsedBib(bibEntry);
		const main = readEntryFile(paths, bibtex.entryMainPath(bibEntry.key));
		const notes = readEntryFile(paths, bibtex.entryNotesPath(bibEntry.key));
		map.set(bibEntry.key, {
			key: bibEntry.key,
			metadata,
			existingHash: bibtex.computeExistingEntryHash(metadata, main.content, notes.content),
			bibEntry,
			main,
			notes,
		});
	}
	return map;
}

function buildBatchComputation(
	paths: StoragePaths,
	loaded: ReturnType<typeof loadStateOrThrow>,
	normalized: readonly NormalizedBatchEntry[],
	clock: ClockPort,
): BatchComputation {
	const _baseStateHash = loaded.stateHash;
	const now = clock.now();
	const bibRead = readSafeProjectText(paths, REFERENCE_LIBRARY_BIB_PATH, {
		maxBytes: REFERENCE_BATCH_LIMITS.maxBibBytes,
		allowMissing: true,
	});
	const bibExists = bibRead.exists;
	const bibContent = bibRead.content ?? "";
	const parsed = bibtex.parseBibWithOffsets(bibContent, "batch");
	if (parsed.errors.length > 0) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "existing ref.bib is malformed", {
			path: REFERENCE_LIBRARY_BIB_PATH,
			errors: parsed.errors,
		});
	}
	if (parsed.entries.length > REFERENCE_BATCH_LIMITS.maxLibraryEntries) {
		throw new WorkflowOperationError("INVALID_INPUT", "reference library exceeds the maximum entry count", {
			path: REFERENCE_LIBRARY_BIB_PATH,
			max: REFERENCE_BATCH_LIMITS.maxLibraryEntries,
		});
	}
	const existingByKey = loadExistingLibrary(paths, parsed.entries);
	const indexRead = readSafeProjectText(paths, REFERENCE_LIBRARY_INDEX_PATH, {
		maxBytes: REFERENCE_BATCH_LIMITS.maxIndexBytes,
		allowMissing: true,
	});
	const conflicts: ReferenceBatchConflict[] = [];
	const newKeys: string[] = [];
	const duplicateKeys: string[] = [];
	const updatedKeys: string[] = [];
	const warnings: string[] = [];

	// Duplicate detection inside the batch.
	const seenBatch = new Map<string, { readonly canonical: string; readonly entry: NormalizedBatchEntry }>();
	const deduped: NormalizedBatchEntry[] = [];
	for (const item of normalized) {
		const key = item.entry.key;
		const canonical = canonicalJson({
			entry: bibtex.canonicalMetadata(item.entry),
			main: item.mainContent ?? null,
			notes: item.notes ?? null,
		});
		const prior = seenBatch.get(key);
		if (prior !== undefined) {
			if (prior.canonical === canonical) {
				if (!duplicateKeys.includes(key)) duplicateKeys.push(key);
				warnings.push(`Duplicate entry for key ${key} with identical content was deduplicated.`);
				continue;
			}
			conflicts.push({ key, reason: "duplicate key in import batch with different content" });
			continue;
		}
		seenBatch.set(key, { canonical, entry: item });
		deduped.push(item);
	}

	// If batch-internal conflicts exist, block the whole apply with zero writes.
	if (conflicts.length > 0) {
		return finalizeComputation({
			paths,
			loaded,
			normalized,
			deduped,
			existingByKey,
			bibContent,
			bibExists,
			indexContent: indexRead.content,

			conflicts,
			newKeys,
			duplicateKeys,
			updatedKeys,
			warnings,
			changes: [],
			writes: [],
			createDirs: [],
			contentChanged: false,
		});
	}

	const changes: ReferenceBatchChange[] = [];
	const writes: { readonly path: string; readonly content: string }[] = [];
	const createDirs = new Set<string>();
	const _contentChanged = false;
	const finalMetadata = new Map<string, NormalizedMetadata>();
	for (const entry of parsed.entries) finalMetadata.set(entry.key, bibtex.metadataFromParsedBib(entry));
	const bibReplacements: { readonly start: number; readonly end: number; readonly text: string }[] = [];
	const newBibEntries: NormalizedMetadata[] = [];
	const orphanUpdates: NormalizedMetadata[] = [];
	const handledKeys = new Set<string>();

	// Preflight path safety for every possible target key directory (even existing).
	for (const item of deduped) {
		const mainPath = bibtex.entryMainPath(item.entry.key);
		const notesPath = bibtex.entryNotesPath(item.entry.key);
		safeResolveProjectPath(paths, mainPath, { allowMissing: true });
		safeResolveProjectPath(paths, notesPath, { allowMissing: true });
	}

	let anyEntryChange = false;
	for (const item of deduped) {
		const entry = item.entry;
		const key = entry.key;
		handledKeys.add(key);
		const existing = existingByKey.get(key);
		const existingKeyDirExists = (() => {
			const mainPath = bibtex.entryMainPath(key);
			const notesPath = bibtex.entryNotesPath(key);
			const main = existing?.main.exists ? existing.main : readEntryFile(paths, mainPath);
			const notes = existing?.notes.exists ? existing.notes : readEntryFile(paths, notesPath);
			return { main, notes };
		})();
		const hasFiles = existingKeyDirExists.main.exists || existingKeyDirExists.notes.exists;

		if (existing === undefined && !hasFiles) {
			if (item.updateRequested) {
				throw new WorkflowOperationError("NOT_FOUND", `reference does not exist for update: ${key}`, { key });
			}
			newKeys.push(key);
			newBibEntries.push(entry);
			finalMetadata.set(key, entry);
			createDirs.add(REFERENCE_LIBRARY_DIR);
			createDirs.add(`${REFERENCE_LIBRARY_DIR}/${key}`);
			const desiredMain = item.mainContent ?? bibtex.defaultMainContent(entry);
			const desiredNotes = item.notes ?? defaultReferenceNotesContent(entry);
			const mainPath = bibtex.entryMainPath(key);
			const notesPath = bibtex.entryNotesPath(key);
			writes.push({ path: mainPath, content: desiredMain });
			changes.push(
				bibtex.makeChange({
					path: mainPath,
					action: "create",
					existing: { exists: false, content: null },
					content: desiredMain,
					summary: `create ${mainPath}`,
				}),
			);
			writes.push({ path: notesPath, content: desiredNotes });
			changes.push(
				bibtex.makeChange({
					path: notesPath,
					action: "create",
					existing: { exists: false, content: null },
					content: desiredNotes,
					summary: `create ${notesPath}`,
				}),
			);
			anyEntryChange = true;
			continue;
		}

		const existingMetadata = existing?.metadata ?? null;
		const main = existingKeyDirExists.main;
		const notes = existingKeyDirExists.notes;
		const mainContent = main.content;
		const notesContent = notes.content;
		const existingHash =
			existing?.existingHash ?? bibtex.computeExistingEntryHash(existingMetadata, mainContent, notesContent);

		if (!item.updateRequested) {
			if (existingMetadata === null) {
				conflicts.push({
					key,
					reason: "reference entry files already exist; use explicit update with expectedHash",
					existingHash,
				});
				continue;
			}
			const differing = bibtex.compareMetadata(existingMetadata, entry);
			if (differing.length > 0) {
				conflicts.push({
					key,
					reason: "reference key already exists in ref.bib with different content",
					fields: differing,
					existingHash,
				});
				continue;
			}
			if (item.mainContent !== undefined && item.mainContent !== mainContent) {
				conflicts.push({
					key,
					reason:
						"reference key already exists with different main content; use explicit update with expectedHash",
					fields: ["mainContent"],
					existingHash,
				});
				continue;
			}
			if (item.notes !== undefined && item.notes !== notesContent) {
				conflicts.push({
					key,
					reason: "reference key already exists with different notes; use explicit update with expectedHash",
					fields: ["notes"],
					existingHash,
				});
				continue;
			}
			if (!duplicateKeys.includes(key)) duplicateKeys.push(key);
			warnings.push(`Reference ${key} already exists in ref.bib with identical content (idempotent, no write).`);
			continue;
		}

		// Explicit update requires expectedHash match.
		if (item.expectedHash === undefined || item.expectedHash !== existingHash) {
			conflicts.push({
				key,
				reason: "expectedHash does not match the current reference entry",
				existingHash,
			});
			continue;
		}
		const differing = existingMetadata !== null ? bibtex.compareMetadata(existingMetadata, entry) : [];
		if (!duplicateKeys.includes(key)) duplicateKeys.push(key);
		let keyChanged = false;
		if (existing?.bibEntry !== null && existing?.bibEntry !== undefined) {
			if (differing.length > 0) {
				const rendered = bibtex.renderBibEntry(entry);
				bibReplacements.push({
					start: existing.bibEntry.start,
					end: existing.bibEntry.end,
					text: rendered,
				});
				finalMetadata.set(key, entry);
				keyChanged = true;
			}
		} else if (existingMetadata === null || differing.length > 0) {
			// Orphan entry files (or metadata change with no bib): append a new bib entry.
			orphanUpdates.push(entry);
			finalMetadata.set(key, entry);
			keyChanged = true;
		}

		const desiredMain = item.mainContent ?? (main.exists ? null : bibtex.defaultMainContent(entry));
		const desiredNotes = item.notes ?? (notes.exists ? null : defaultReferenceNotesContent(entry));
		const mainPath = bibtex.entryMainPath(key);
		const notesPath = bibtex.entryNotesPath(key);
		if (desiredMain !== null && desiredMain !== mainContent) {
			const action = main.exists ? "update" : "create";
			writes.push({ path: mainPath, content: desiredMain });
			changes.push(
				bibtex.makeChange({
					path: mainPath,
					action,
					existing: main,
					content: desiredMain,
					summary: `${action} ${mainPath}`,
				}),
			);
			keyChanged = true;
		}
		if (desiredNotes !== null && desiredNotes !== notesContent) {
			const action = notes.exists ? "update" : "create";
			writes.push({ path: notesPath, content: desiredNotes });
			changes.push(
				bibtex.makeChange({
					path: notesPath,
					action,
					existing: notes,
					content: desiredNotes,
					summary: `${action} ${notesPath}`,
				}),
			);
			keyChanged = true;
		}
		if (keyChanged) {
			if (!updatedKeys.includes(key)) updatedKeys.push(key);
			anyEntryChange = true;
			if (!createDirs.has(REFERENCE_LIBRARY_DIR)) createDirs.add(REFERENCE_LIBRARY_DIR);
			createDirs.add(`${REFERENCE_LIBRARY_DIR}/${key}`);
		} else {
			warnings.push(`Reference update for ${key} made no content changes (idempotent).`);
		}
	}

	if (conflicts.length > 0) {
		warnings.push(`Import blocked by ${conflicts.length} conflict(s); no files will be written.`);
		return finalizeComputation({
			paths,
			loaded,
			normalized,
			deduped,
			existingByKey,
			bibContent,
			bibExists,
			indexContent: indexRead.content,

			conflicts,
			newKeys,
			duplicateKeys,
			updatedKeys,
			warnings,
			changes: [],
			writes: [],
			createDirs: [],
			contentChanged: false,
		});
	}

	// Build new ref.bib content: replacements + append new/orphan entries.
	let newBib = bibContent;
	let bibChanged = false;
	if (bibReplacements.length > 0) {
		const sorted = [...bibReplacements].sort((a, b) => b.start - a.start);
		for (const rep of sorted) {
			newBib = `${newBib.slice(0, rep.start)}${rep.text}${newBib.slice(rep.end)}`;
		}
		bibChanged = true;
	}
	const appended = [...newBibEntries, ...orphanUpdates];
	if (appended.length > 0) {
		const rendered = appended.map(bibtex.renderBibEntry).join("\n\n");
		if (newBib.length === 0) newBib = `${rendered}\n`;
		else {
			const prefix = newBib.endsWith("\n") ? newBib : `${newBib}\n`;
			const separator = newBib.endsWith("\n\n") ? "" : "\n";
			newBib = `${prefix}${separator}${rendered}\n`;
		}
		if (bibContent.length > 0 && bibReplacements.length === 0 && !newBib.startsWith(bibContent)) {
			throw new WorkflowOperationError("IO_FAILED", "internal error: ref.bib append would not preserve prefix");
		}
		bibChanged = true;
	}
	if (bibChanged) {
		if (Buffer.byteLength(newBib, "utf8") > REFERENCE_BATCH_LIMITS.maxBibBytes) {
			throw new WorkflowOperationError("INVALID_INPUT", "ref.bib would exceed the maximum supported size", {
				path: REFERENCE_LIBRARY_BIB_PATH,
				maxBytes: REFERENCE_BATCH_LIMITS.maxBibBytes,
			});
		}
		const reprocessed = bibtex.parseBibWithOffsets(newBib, "batch");
		if (reprocessed.errors.length > 0) {
			throw new WorkflowOperationError("IO_FAILED", "rendered ref.bib would be malformed", {
				errors: reprocessed.errors,
			});
		}
		const existingFile: bibtex.ExistingEntryFile = bibExists
			? { exists: true, content: bibContent }
			: { exists: false, content: null };
		const appendCount = appended.length;
		const summaryParts: string[] = [];
		if (appendCount > 0) summaryParts.push(`append ${appendCount} entr${appendCount === 1 ? "y" : "ies"}`);
		if (bibReplacements.length > 0)
			summaryParts.push(`update ${bibReplacements.length} entr${bibReplacements.length === 1 ? "y" : "ies"}`);
		writes.push({ path: REFERENCE_LIBRARY_BIB_PATH, content: newBib });
		changes.push(
			bibtex.makeChange({
				path: REFERENCE_LIBRARY_BIB_PATH,
				action: existingFile.exists ? "update" : "create",
				existing: existingFile,
				content: newBib,
				summary: `${existingFile.exists ? "update" : "create"} ref.bib (${summaryParts.join(", ")})`,
			}),
		);
	}

	// Controlled index update (only when entries changed; preserves outside markers).
	if (anyEntryChange) {
		const indexBlock = bibtex.renderIndexBlock([...finalMetadata.values()]);
		const desiredIndex = bibtex.updateIndexContent(indexRead.content, indexBlock);
		if (Buffer.byteLength(desiredIndex, "utf8") > REFERENCE_BATCH_LIMITS.maxIndexBytes) {
			throw new WorkflowOperationError("INVALID_INPUT", "index.md would exceed the maximum supported size", {
				path: REFERENCE_LIBRARY_INDEX_PATH,
				maxBytes: REFERENCE_BATCH_LIMITS.maxIndexBytes,
			});
		}
		if (desiredIndex !== indexRead.content) {
			const existingIndex: bibtex.ExistingEntryFile = indexRead.exists
				? { exists: true, content: indexRead.content }
				: { exists: false, content: null };
			writes.push({ path: REFERENCE_LIBRARY_INDEX_PATH, content: desiredIndex });
			changes.push(
				bibtex.makeChange({
					path: REFERENCE_LIBRARY_INDEX_PATH,
					action: existingIndex.exists ? "update" : "create",
					existing: existingIndex,
					content: desiredIndex,
					summary: `${existingIndex.exists ? "update" : "create"} ${REFERENCE_LIBRARY_INDEX_PATH}`,
				}),
			);
			createDirs.add(REFERENCE_LIBRARY_DIR);
		}
	}

	// Ensure every write target is safe before returning a preview.
	for (const write of writes) {
		safeResolveProjectPath(paths, write.path, { allowMissing: true });
	}

	const changed = writes.length > 0;
	let upcomingState: PgStateV1 = loaded.state;
	if (changed) {
		const summary = `reference import: new=${newKeys.length}, updated=${updatedKeys.length}, duplicate=${duplicateKeys.length}`;
		upcomingState = withUpdatedAt(
			appendRecentActivity(
				loaded.state,
				{
					kind: "note",
					summary: summary.slice(0, 300),
					ref: REFERENCE_LIBRARY_BIB_PATH,
				},
				now,
			),
			now,
		);
		const validation = validatePgStateV1(upcomingState);
		if (!validation.ok) {
			throw new WorkflowOperationError("SCHEMA_INVALID", "reference import candidate state failed validation", {
				errors: validation.errors,
			});
		}
	}

	return finalizeComputation({
		paths,
		loaded,
		normalized,
		deduped,
		existingByKey,
		bibContent,
		bibExists,
		indexContent: indexRead.content,

		conflicts,
		newKeys,
		duplicateKeys,
		updatedKeys,
		warnings,
		changes,
		writes,
		createDirs: [...createDirs],
		contentChanged: changed,
		upcomingState: changed ? upcomingState : loaded.state,
	});
}

interface FinalizeInput {
	readonly paths: StoragePaths;
	readonly loaded: ReturnType<typeof loadStateOrThrow>;
	readonly normalized: readonly NormalizedBatchEntry[];
	readonly deduped: readonly NormalizedBatchEntry[];
	readonly existingByKey: ReadonlyMap<string, ExistingLibraryEntry>;
	readonly bibContent: string;
	readonly bibExists: boolean;
	readonly indexContent: string | null;

	readonly conflicts: readonly ReferenceBatchConflict[];
	readonly newKeys: readonly string[];
	readonly duplicateKeys: readonly string[];
	readonly updatedKeys: readonly string[];
	readonly warnings: readonly string[];
	readonly changes: readonly ReferenceBatchChange[];
	readonly writes: readonly { readonly path: string; readonly content: string }[];
	readonly createDirs: readonly string[];
	readonly contentChanged: boolean;
	readonly upcomingState?: PgStateV1;
}

function finalizeComputation(input: FinalizeInput): BatchComputation {
	const baseStateHash = input.loaded.stateHash;
	const canApply = input.conflicts.length === 0;
	const changed = canApply && input.contentChanged;
	const previewDigest = computeDigest({
		op: "literature.reference_import.preview-v1",
		baseStateHash,
		entries: input.normalized.map((item) => ({
			metadata: bibtex.canonicalMetadata(item.entry),
			mainHash: item.mainContent !== undefined ? sha256Hex(item.mainContent) : null,
			notesHash: item.notes !== undefined ? sha256Hex(item.notes) : null,
			update: item.updateRequested ? (item.expectedHash ?? null) : null,
		})),
		newKeys: [...input.newKeys],
		duplicateKeys: [...input.duplicateKeys],
		updatedKeys: [...input.updatedKeys],
		conflicts: input.conflicts.map((conflict) => ({
			key: conflict.key,
			reason: conflict.reason,
			fields: conflict.fields ?? [],
			existingHash: conflict.existingHash ?? null,
		})),
		writes: input.writes.map((write) => ({ path: write.path, hash: sha256Hex(write.content) })),
		bibPrefixHash: input.bibExists ? sha256Hex(input.bibContent) : null,
	});
	const summary = !canApply
		? `reference import blocked by ${input.conflicts.length} conflict(s): ${input.conflicts
				.map((conflict) => `${conflict.key} (${conflict.reason})`)
				.join("; ")
				.slice(0, 240)}`
		: changed
			? `import references: new=${input.newKeys.join(",") || "none"}, updated=${input.updatedKeys.join(",") || "none"}, duplicate=${input.duplicateKeys.join(",") || "none"}`
			: `reference import idempotent: duplicate=${input.duplicateKeys.join(",") || "none"}`;
	const preview: ReferenceBatchPreview = {
		schemaVersion: REFERENCE_BATCH_SCHEMA_VERSION,
		action: "reference_import",
		previewDigest,
		baseStateHash,
		summary,
		upcomingState: input.upcomingState ?? input.loaded.state,
		fileWrites: input.writes.map((write) => ({ relativePath: write.path, content: write.content })),
		createDirs: changed ? [...input.createDirs] : [],
		entries: input.normalized.map((item) => item.entry),
		newKeys: [...input.newKeys],
		duplicateKeys: [...input.duplicateKeys],
		updatedKeys: [...input.updatedKeys],
		conflicts: [...input.conflicts],
		changes: [...input.changes],
		changed,
		canApply,
		bibAppendCount: canApply ? input.newKeys.length : 0,
		notesAreNotEvidence: true,
		warnings: [...input.warnings],
	};
	return {
		preview,
		writes: canApply ? input.writes : [],
		createDirs: canApply ? input.createDirs : [],
		normalized: input.normalized,
		existing: input.existingByKey,
		bibContent: input.bibContent,
		existingBibExists: input.bibExists,
	};
}

export function previewReferenceBatch(input: {
	readonly paths: StoragePaths;
	readonly payload: PlainRecord;
	readonly clock: ClockPort;
}): WorkflowResult<ReferenceBatchPreview> {
	try {
		const loaded = loadStateOrThrow(input.paths);
		const normalized = parseReferenceBatchInput(input.paths, input.payload);
		const computation = buildBatchComputation(input.paths, loaded, normalized, input.clock);
		return okRead<ReferenceBatchPreview>(
			{ ...computation.preview, previewDigest: computation.preview.previewDigest, baseStateHash: loaded.stateHash },
			computation.preview.warnings.length > 0 ? computation.preview.warnings : undefined,
		);
	} catch (error) {
		return failFromError<ReferenceBatchPreview>(error);
	}
}

export async function applyReferenceBatch(input: {
	readonly paths: StoragePaths;
	readonly payload: PlainRecord;
	readonly clock: ClockPort;
	readonly confirm: ConfirmBinding;
	readonly actor: WorkflowActor;
}): Promise<WorkflowResult<ReferenceBatchApplyResult>> {
	try {
		const loadedBefore = loadStateOrThrow(input.paths);
		const normalized = parseReferenceBatchInput(input.paths, input.payload);
		const baseline = buildBatchComputation(input.paths, loadedBefore, normalized, input.clock);
		if (input.confirm.baseStateHash !== baseline.preview.baseStateHash) {
			return fail<ReferenceBatchApplyResult>("CONFLICT", "confirmation baseStateHash does not match current state", {
				currentStateHash: baseline.preview.baseStateHash,
			});
		}
		if (input.confirm.previewDigest !== baseline.preview.previewDigest) {
			return fail<ReferenceBatchApplyResult>(
				"CONFLICT",
				"confirmation previewDigest does not match current preview",
				{ currentPreviewDigest: baseline.preview.previewDigest },
			);
		}
		if (baseline.preview.conflicts.length > 0 || !baseline.preview.canApply) {
			return fail<ReferenceBatchApplyResult>(
				"CONFLICT",
				"reference import blocked by conflicts; no files were written",
				{ conflicts: baseline.preview.conflicts },
			);
		}
		if (!baseline.preview.changed) {
			const warnings = [...baseline.preview.warnings, "reference library content is unchanged"];
			return okRead<ReferenceBatchApplyResult>(
				{
					action: "reference_import",
					schemaVersion: REFERENCE_BATCH_SCHEMA_VERSION,
					stateHash: loadedBefore.stateHash,
					changed: false,
					previewDigest: baseline.preview.previewDigest,
					newKeys: [...baseline.preview.newKeys],
					duplicateKeys: [...baseline.preview.duplicateKeys],
					updatedKeys: [...baseline.preview.updatedKeys],
					conflicts: [],
					files: baseline.preview.changes,
					bibAppendCount: 0,
					readBackOk: true,
					notesAreNotEvidence: true,
					warnings,
				},
				warnings,
			);
		}
		const result = await finishApplyWithState({
			paths: input.paths,
			clock: input.clock,
			preview: baseline.preview,
			actor: input.actor,
			op: "literature.reference_import",
			baseStateHash: baseline.preview.baseStateHash,
			recheckPreview: () => {
				const freshLoaded = loadStateOrThrow(input.paths);
				const freshNormalized = parseReferenceBatchInput(input.paths, input.payload);
				const fresh = buildBatchComputation(input.paths, freshLoaded, freshNormalized, input.clock);
				return {
					previewDigest: fresh.preview.previewDigest,
					baseStateHash: fresh.preview.baseStateHash,
				};
			},
		});
		if (!result.ok) return result;
		return okCommitted<ReferenceBatchApplyResult>(
			{
				action: "reference_import",
				schemaVersion: REFERENCE_BATCH_SCHEMA_VERSION,
				stateHash: result.data.stateHash,
				changed: result.data.changed,
				previewDigest: baseline.preview.previewDigest,
				newKeys: [...baseline.preview.newKeys],
				duplicateKeys: [...baseline.preview.duplicateKeys],
				updatedKeys: [...baseline.preview.updatedKeys],
				conflicts: [],
				files: baseline.preview.changes,
				bibAppendCount: baseline.preview.bibAppendCount,
				...(result.data.backupRef ? { backupRef: result.data.backupRef } : {}),
				readBackOk: true,
				notesAreNotEvidence: true,
				warnings: [...baseline.preview.warnings],
			},
			baseline.preview.warnings.length > 0 ? baseline.preview.warnings : undefined,
		);
	} catch (error) {
		if (error instanceof WorkflowOperationError) {
			return fail(error.code, error.message, error.details);
		}
		return fail("IO_FAILED", errorMessage(error));
	}
}
