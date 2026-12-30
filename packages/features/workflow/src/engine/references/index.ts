// Minimal offline reference library owner for the new project layout.
//
// Directory shape (all project-relative, inside the explicit project root):
//   references/index.md
//   references/ref.bib                 (append-only, unique keys)
//   references/<key>/main.md
//   references/<key>/notes.md
//
// Boundaries:
// - Offline only: explicit structured metadata input. No network, downloads or processes.
// - `ref.bib` is append-only; existing bytes are preserved verbatim as a prefix.
// - Duplicate keys are a CONFLICT with zero writes unless an explicit update is requested
//   with the current `expectedExistingHash`. Existing ref.bib metadata is immutable
//   (append-only); explicit updates may refresh main/notes content (and create files for
//   a key that only had orphan entry files).
// - Notes are not evidence; every read/lookup/preview/apply result carries
//   `notesAreNotEvidence: true` and notes are never exposed as evidence refs.
// - Reads are bounded and fail-closed on symlinks/path escape; writes go through
//   finishApplyWithState (lock, backups, atomic writes, readback, rollback + state update).

import { join, sep } from "node:path";
import {
	type ClockPort,
	type ConfirmBinding,
	isWorkflowActor,
	type WorkflowActor,
	WorkflowOperationError,
	type WorkflowResult,
} from "../contracts/ports.ts";
import { type PgStateV1, RELATIVE_PATH_PATTERN, URL_REF_PATTERN } from "../contracts/state.ts";
import { existsSync, lstatSync, readFileSync, realpathSync, type Stats, statSync } from "../files.ts";

import { finishApplyWithState, type PreviewBase } from "../op-helpers.ts";
import { fail, failFromError, okCommitted, okRead } from "../result.ts";
import {
	appendRecentActivity,
	computeDigest,
	createDefaultClock,
	loadStateOrThrow,
	withUpdatedAt,
} from "../state/owner.ts";
import { validatePgStateV1 } from "../state/validate.ts";
import { resolveStoragePaths, type StoragePaths, sanitizeRelativePath, sha256Hex } from "../storage/index.ts";
import * as bibtex from "./bibtex.ts";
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
	REFERENCE_ENTRY_TYPES,
	REFERENCE_KEY_PATTERN,
	REFERENCE_LIBRARY_BIB_PATH,
	REFERENCE_LIBRARY_DIR,
	REFERENCE_LIBRARY_INDEX_PATH,
	REFERENCE_LIBRARY_LIMITS,
	REFERENCE_LIBRARY_SCHEMA_VERSION,
	type ReferenceEntryMetadata,
	type ReferenceEntryType,
	URL_USERINFO_PATTERN,
	validateReferenceKey,
} from "./metadata.ts";
import {
	defaultReferenceNotesContent,
	normalizeReferenceVersion,
	parseReferenceNotes,
	type ReferenceNotesState,
} from "./notes.ts";

export type { ReferenceBibEntry } from "./bibtex.ts";
export {
	INDEX_MANAGED_END,
	INDEX_MANAGED_START,
	REFERENCE_ENTRY_TYPES,
	REFERENCE_KEY_PATTERN,
	REFERENCE_LIBRARY_BIB_PATH,
	REFERENCE_LIBRARY_DIR,
	REFERENCE_LIBRARY_INDEX_PATH,
	REFERENCE_LIBRARY_LIMITS,
	REFERENCE_LIBRARY_SCHEMA_VERSION,
	type ReferenceEntryMetadata,
	type ReferenceEntryType,
} from "./metadata.ts";

type PlainRecord = Record<string, unknown>;

const IMPORT_FIELD_KEYS = [
	"key",
	"type",
	"title",
	"authors",
	"year",
	"venue",
	"doi",
	"arxiv",
	"url",
	"locator",
	"version",
	"refs",
	"notes",
	"mainContent",
	"main",
] as const;

const IMPORT_INPUT_KEYS = new Set<string>([
	...IMPORT_FIELD_KEYS,
	"update",
	"expectedExistingHash",
	"clock",
	"projectRoot",
]);

const APPLY_INPUT_KEYS = new Set<string>([...IMPORT_INPUT_KEYS, "confirm", "actor"]);

const CONFIRM_KEYS = new Set(["previewDigest", "baseStateHash"]);

const UPDATE_OBJECT_KEYS = new Set(["expectedExistingHash"]);

const READ_OPTION_KEYS = new Set(["includeContents", "includeEntryFiles", "limit"]);

const LOOKUP_OPTION_KEYS = new Set(["includeContents"]);

export interface ReferenceEntry extends ReferenceEntryMetadata {
	readonly notesAreNotEvidence: true;
}

export interface ReferenceLibraryEntry {
	readonly key: string;
	readonly type: ReferenceEntryType;
	readonly title: string;
	readonly authors: readonly string[];
	readonly year: number | null;
	readonly venue?: string;
	readonly doi?: string;
	readonly arxiv?: string;
	readonly version?: string;
	readonly url?: string;
	readonly locator?: string;
	readonly refs: readonly string[];
	readonly mainPath: string;
	readonly notesPath: string;
	readonly hasMain: boolean;
	readonly hasNotes: boolean;
	readonly mainExists: boolean;
	readonly notesExists: boolean;
	readonly existingHash: string;
	readonly notesAreNotEvidence: true;
	readonly notesState: ReferenceNotesState;
	readonly main?: string | null;
	readonly notes?: string | null;
}

export interface ReferenceLibraryReadResult {
	readonly schemaVersion: typeof REFERENCE_LIBRARY_SCHEMA_VERSION;
	readonly index: {
		readonly exists: boolean;
		readonly path: string;
		readonly hash: string | null;
		readonly content: string | null;
	};
	readonly bib: {
		readonly exists: boolean;
		readonly path: string;
		readonly hash: string | null;
		readonly entryCount: number;
	};
	readonly entries: readonly ReferenceLibraryEntry[];
	readonly total: number;
	readonly truncated: boolean;
	readonly notesAreNotEvidence: true;
	readonly warnings: readonly string[];
}

export interface ReferenceLookupResult {
	readonly found: boolean;
	readonly key: string | null;
	readonly query: string;
	readonly mode: "key" | "search";
	readonly entry: ReferenceLibraryEntry | null;
	readonly bibEntry: bibtex.ReferenceBibEntry | null;
	readonly mainPath: string;
	readonly notesPath: string;
	readonly main: string | null;
	readonly notes: string | null;
	readonly matches: readonly ReferenceLibraryEntry[];
	readonly notesAreNotEvidence: true;
	readonly notesState: ReferenceNotesState | null;
	readonly warnings: readonly string[];
}

export interface ReferenceImportConflict {
	readonly key: string;
	readonly reason: string;
	readonly fields?: readonly string[];
	readonly existingHash?: string;
}

export type ReferenceLibraryChange = bibtex.ReferenceChange;

export interface ReferenceImportPreview extends PreviewBase {
	readonly schemaVersion: typeof REFERENCE_LIBRARY_SCHEMA_VERSION;
	readonly key: string;
	readonly entry: ReferenceEntry;
	readonly entries: readonly ReferenceEntry[];
	readonly newKeys: readonly string[];
	readonly duplicateKeys: readonly string[];
	readonly conflicts: readonly ReferenceImportConflict[];
	readonly changes: readonly ReferenceLibraryChange[];
	readonly changed: boolean;
	readonly canApply: boolean;
	readonly bibAppendCount: number;
	readonly existingHash: string | null;
	readonly update: boolean;
	readonly notesAreNotEvidence: true;
	readonly warnings: readonly string[];
}

export interface ReferenceImportApplyResult {
	readonly schemaVersion: typeof REFERENCE_LIBRARY_SCHEMA_VERSION;
	readonly key: string;
	readonly stateHash: string;
	readonly changed: boolean;
	readonly previewDigest: string;
	readonly newKeys: readonly string[];
	readonly duplicateKeys: readonly string[];
	readonly files: readonly ReferenceLibraryChange[];
	readonly backupRef?: string;
	readonly readBackOk: true;
	readonly notesAreNotEvidence: true;
	readonly warnings: readonly string[];
}

export interface ReferenceModuleOptions {
	readonly clock?: ClockPort;
	readonly includeContents?: boolean;
	readonly limit?: number;
}

interface NormalizedImportInput {
	readonly entry: ReferenceEntry;
	readonly mainContent?: string;
	readonly notes?: string;
	readonly updateRequested: boolean;
	readonly expectedExistingHash?: string;
}

interface SafeResolvedPath {
	readonly relativePath: string;
	readonly absolutePath: string;
	readonly exists: boolean;
}

interface ParsedImportComputation {
	readonly preview: ReferenceImportPreview;
	readonly writes: readonly { readonly path: string; readonly content: string }[];
	readonly oldBibContent: string;
}

// ---------------------------------------------------------------------------
// Small validation helpers
// ---------------------------------------------------------------------------

function isPlainRecord(value: unknown): value is PlainRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasDefined(record: PlainRecord, key: string): boolean {
	return Object.hasOwn(record, key) && record[key] !== undefined;
}

function checkAllowedKeys(record: PlainRecord, allowed: ReadonlySet<string>, context: string): void {
	for (const key of Object.keys(record)) {
		if (!allowed.has(key)) {
			invalidInput(`${context} contains unsupported field: ${key}`, { context, field: key });
		}
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function resolvePaths(pathsOrRoot: StoragePaths | string): StoragePaths {
	if (typeof pathsOrRoot === "string") return resolveStoragePaths(pathsOrRoot);
	if (isPlainRecord(pathsOrRoot) && typeof pathsOrRoot.projectRoot === "string") {
		// Accept a full StoragePaths object; do not trust a partial object with stale derived paths.
		return typeof pathsOrRoot.statePath === "string" && typeof pathsOrRoot.referencesDir === "string"
			? (pathsOrRoot as unknown as StoragePaths)
			: resolveStoragePaths(pathsOrRoot.projectRoot);
	}
	throw new WorkflowOperationError("INVALID_INPUT", "paths must be StoragePaths or an absolute project root");
}

function parseClock(raw: unknown): ClockPort | null {
	if (raw === undefined) return null;
	if (!isPlainRecord(raw) || typeof raw.now !== "function") {
		invalidInput("clock must provide now()", { field: "clock" });
	}
	return raw as unknown as ClockPort;
}

function parseConfirmBinding(raw: unknown): ConfirmBinding {
	if (!isPlainRecord(raw)) {
		throw new WorkflowOperationError("CONFIRM_REQUIRED", "explicit confirmation binding is required");
	}
	for (const key of Object.keys(raw)) {
		if (!CONFIRM_KEYS.has(key)) {
			invalidInput("confirmation binding contains unsupported field", { field: key });
		}
	}
	if (
		typeof raw.previewDigest !== "string" ||
		raw.previewDigest.length === 0 ||
		typeof raw.baseStateHash !== "string" ||
		raw.baseStateHash.length === 0
	) {
		throw new WorkflowOperationError("CONFIRM_REQUIRED", "explicit confirmation binding is malformed");
	}
	return { previewDigest: raw.previewDigest, baseStateHash: raw.baseStateHash };
}

function parseUserOrOwnerActor(raw: unknown): WorkflowActor {
	if (!isWorkflowActor(raw)) {
		invalidInput("invalid workflow actor (fail-closed)", { field: "actor" });
	}
	if (raw.kind === "ai") {
		invalidInput("reference import apply requires a user or owner actor; ai is not allowed");
	}
	return raw;
}

// ---------------------------------------------------------------------------
// Safe path resolution and bounded reads (fail-closed on symlinks/escape)
// ---------------------------------------------------------------------------

function isWithinRoot(rootReal: string, candidate: string): boolean {
	return candidate === rootReal || candidate.startsWith(`${rootReal}${sep}`);
}

function isMissingError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
}

function resolveSafeProjectPath(
	paths: StoragePaths,
	relativePath: string,
	options: { readonly allowMissing: boolean },
): SafeResolvedPath {
	const relative = sanitizeRelativePath(relativePath);
	if (!RELATIVE_PATH_PATTERN.test(relative)) {
		throw new WorkflowOperationError("PATH_DENIED", "path must be a safe project-relative POSIX path", {
			path: relativePath,
		});
	}
	if (!existsSync(paths.projectRoot)) {
		throw new WorkflowOperationError("NOT_FOUND", "project root does not exist");
	}
	const rootReal = realpathSync(paths.projectRoot);
	let rootStat: ReturnType<typeof statSync>;
	try {
		rootStat = statSync(rootReal);
	} catch (error) {
		throw new WorkflowOperationError("NOT_FOUND", `project root is not accessible: ${errorMessage(error)}`);
	}
	if (!rootStat.isDirectory()) {
		throw new WorkflowOperationError("NOT_FOUND", "project root is not a directory");
	}
	const segments = relative.split("/");
	let cursor = rootReal;
	for (let index = 0; index < segments.length; index += 1) {
		const segment = segments[index];
		const next = join(cursor, segment);
		if (!isWithinRoot(rootReal, next)) {
			throw new WorkflowOperationError("PATH_DENIED", "path escapes project root", { path: relative });
		}
		const isLast = index === segments.length - 1;
		let stats: Stats;
		try {
			stats = lstatSync(next);
		} catch (cause) {
			if (!isMissingError(cause)) {
				throw new WorkflowOperationError("IO_FAILED", `unable to inspect path: ${errorMessage(cause)}`, {
					path: relative,
				});
			}
			if (isLast && !options.allowMissing) {
				throw new WorkflowOperationError("NOT_FOUND", `path does not exist: ${relative}`, { path: relative });
			}
			if (isLast) return { relativePath: relative, absolutePath: next, exists: false };
			if (!options.allowMissing) {
				throw new WorkflowOperationError("NOT_FOUND", `path does not exist: ${relative}`, { path: relative });
			}
			// Missing ancestor: syntactically safe tail, no symlink can exist in missing components.
			return { relativePath: relative, absolutePath: join(rootReal, ...segments), exists: false };
		}
		if (stats.isSymbolicLink()) {
			throw new WorkflowOperationError("PATH_DENIED", "symlink paths are not allowed", { path: relative });
		}
		if (isLast) {
			if (!stats.isFile()) {
				throw new WorkflowOperationError("PATH_DENIED", "target must be a regular file", { path: relative });
			}
			return { relativePath: relative, absolutePath: next, exists: true };
		}
		if (!stats.isDirectory()) {
			throw new WorkflowOperationError("PATH_DENIED", "parent path is not a directory", { path: relative });
		}
		cursor = next;
	}
	throw new WorkflowOperationError("PATH_DENIED", "path could not be resolved", { path: relative });
}

function readBoundedProjectFile(paths: StoragePaths, relativePath: string, maxBytes: number): bibtex.ExistingEntryFile {
	const resolved = resolveSafeProjectPath(paths, relativePath, { allowMissing: true });
	if (!resolved.exists) return { exists: false, content: null };
	const stats = lstatSync(resolved.absolutePath);
	if (stats.size > maxBytes) {
		throw new WorkflowOperationError("INVALID_INPUT", `file exceeds maximum supported size: ${relativePath}`, {
			path: relativePath,
			maxBytes,
		});
	}
	let content: string;
	try {
		content = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(resolved.absolutePath));
	} catch (error) {
		if (error instanceof TypeError) {
			throw new WorkflowOperationError("STATE_CORRUPT", `file is not valid UTF-8: ${relativePath}`, {
				path: relativePath,
			});
		}
		throw new WorkflowOperationError("IO_FAILED", `file could not be read: ${errorMessage(error)}`, {
			path: relativePath,
		});
	}
	if (content.includes("\u0000")) {
		throw new WorkflowOperationError("STATE_CORRUPT", `file contains NUL bytes: ${relativePath}`, {
			path: relativePath,
		});
	}
	return { exists: true, content };
}

// ---------------------------------------------------------------------------
// Field validation / normalization
// ---------------------------------------------------------------------------

function normalizeRefsInput(paths: StoragePaths, value: unknown): readonly string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) invalidInput("refs must be an array of strings", { field: "refs" });
	if (value.length > REFERENCE_LIBRARY_LIMITS.maxRefs) {
		invalidInput(`refs exceeds ${REFERENCE_LIBRARY_LIMITS.maxRefs} entries`, { field: "refs" });
	}
	const refs: string[] = [];
	for (const raw of value) {
		if (typeof raw !== "string") invalidInput("refs entries must be strings", { field: "refs" });
		if (raw.length === 0 || raw.length > REFERENCE_LIBRARY_LIMITS.maxRefChars || hasControlChar(raw)) {
			invalidInput("refs entry is empty, too long, or contains control characters", { field: "refs" });
		}
		const item = raw.trim();
		if (item.length === 0) invalidInput("refs entry must be non-empty", { field: "refs" });
		if (URL_REF_PATTERN.test(item)) {
			if (URL_USERINFO_PATTERN.test(item)) {
				throw new WorkflowOperationError("PATH_DENIED", "ref URL must not contain credentials", { field: "refs" });
			}
			refs.push(item);
			continue;
		}
		if (!RELATIVE_PATH_PATTERN.test(item)) {
			throw new WorkflowOperationError("PATH_DENIED", "ref must be an http(s) URL or safe project-relative path", {
				field: "refs",
				value: item.slice(0, 120),
			});
		}
		// Relative refs must stay inside the project and must not traverse symlinks.
		resolveSafeProjectPath(paths, item, { allowMissing: true });
		refs.push(item);
	}
	return refs;
}

function normalizeReferenceType(value: unknown): ReferenceEntryType {
	if (value === undefined) return "article";
	if (typeof value !== "string" || !(REFERENCE_ENTRY_TYPES as readonly string[]).includes(value)) {
		invalidInput(`type must be one of ${REFERENCE_ENTRY_TYPES.join("|")}`, { field: "type" });
	}
	return value as ReferenceEntryType;
}

function normalizeImportInput(paths: StoragePaths, raw: unknown, mode: "preview" | "apply"): NormalizedImportInput {
	if (!isPlainRecord(raw)) invalidInput("reference import input must be an object");
	checkAllowedKeys(raw, mode === "preview" ? IMPORT_INPUT_KEYS : APPLY_INPUT_KEYS, "reference import input");

	const key = validateReferenceKey(raw.key, "key");
	const type = normalizeReferenceType(raw.type);
	const title = normalizeReferenceTitle(raw.title);
	const authors = normalizeReferenceAuthors(raw.authors);
	const year = normalizeReferenceYear(raw.year);
	const venue = normalizeOptionalSingleLine(raw.venue, "venue", REFERENCE_LIBRARY_LIMITS.maxVenueChars);
	const doi = normalizeDoiInput(raw.doi);
	const arxiv = normalizeArxivInput(raw.arxiv);
	const version = normalizeReferenceVersion(raw.version);
	const url = normalizeUrlInput(raw.url);
	const locator = normalizeOptionalSingleLine(raw.locator, "locator", REFERENCE_LIBRARY_LIMITS.maxLocatorChars);
	const refs = normalizeRefsInput(paths, raw.refs);

	const hasMainContent = hasDefined(raw, "mainContent");
	const hasMainAlias = hasDefined(raw, "main");
	if (hasMainContent && hasMainAlias) {
		invalidInput("provide only one of mainContent or main", { field: "main" });
	}
	const mainRaw = hasMainContent ? raw.mainContent : hasMainAlias ? raw.main : undefined;
	const mainContent =
		mainRaw === undefined
			? undefined
			: normalizeTextContent(mainRaw, "mainContent", REFERENCE_LIBRARY_LIMITS.maxMainChars);
	const notes = hasDefined(raw, "notes")
		? normalizeTextContent(raw.notes, "notes", REFERENCE_LIBRARY_LIMITS.maxNotesChars)
		: undefined;

	let updateRequested = false;
	let expectedExistingHash: string | undefined;
	if (hasDefined(raw, "update")) {
		if (typeof raw.update === "boolean") {
			updateRequested = raw.update;
		} else if (isPlainRecord(raw.update)) {
			checkAllowedKeys(raw.update, UPDATE_OBJECT_KEYS, "update");
			updateRequested = true;
			if (hasDefined(raw.update, "expectedExistingHash")) {
				if (typeof raw.update.expectedExistingHash !== "string") {
					invalidInput("expectedExistingHash must be a string", { field: "expectedExistingHash" });
				}
				expectedExistingHash = raw.update.expectedExistingHash;
			}
		} else {
			invalidInput("update must be a boolean or an object with expectedExistingHash", { field: "update" });
		}
	}
	if (hasDefined(raw, "expectedExistingHash")) {
		if (typeof raw.expectedExistingHash !== "string") {
			invalidInput("expectedExistingHash must be a string", { field: "expectedExistingHash" });
		}
		if (expectedExistingHash !== undefined && expectedExistingHash !== raw.expectedExistingHash) {
			invalidInput("conflicting expectedExistingHash values", { field: "expectedExistingHash" });
		}
		expectedExistingHash = raw.expectedExistingHash;
		if (!updateRequested) invalidInput("expectedExistingHash requires explicit update", { field: "update" });
	}
	if (updateRequested) {
		if (expectedExistingHash === undefined || expectedExistingHash.length === 0) {
			invalidInput("explicit update requires expectedExistingHash", { field: "expectedExistingHash" });
		}
		if (
			expectedExistingHash.length > REFERENCE_LIBRARY_LIMITS.maxUpdateHashChars ||
			hasControlChar(expectedExistingHash)
		) {
			invalidInput("expectedExistingHash is malformed", { field: "expectedExistingHash" });
		}
	}

	const entry: ReferenceEntry = {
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
		notesAreNotEvidence: true,
	};
	return {
		entry,
		...(mainContent !== undefined ? { mainContent } : {}),
		...(notes !== undefined ? { notes } : {}),
		updateRequested,
		...(expectedExistingHash !== undefined ? { expectedExistingHash } : {}),
	};
}

// ---------------------------------------------------------------------------
// Import preview computation (zero writes)
// ---------------------------------------------------------------------------

function buildImportComputation(
	paths: StoragePaths,
	input: NormalizedImportInput,
	clock: ClockPort,
): ParsedImportComputation {
	const loaded = loadStateOrThrow(paths);
	const baseStateHash = loaded.stateHash;
	const now = clock.now();
	const entry = input.entry;

	const existingBib = readBoundedProjectFile(paths, REFERENCE_LIBRARY_BIB_PATH, REFERENCE_LIBRARY_LIMITS.maxBibBytes);
	const bibContent = existingBib.content ?? "";
	const parsedBib = bibtex.parseBibWithOffsets(bibContent, "library");
	if (parsedBib.errors.length > 0) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "existing ref.bib is malformed", {
			path: REFERENCE_LIBRARY_BIB_PATH,
			errors: parsedBib.errors,
		});
	}
	if (parsedBib.entries.length > REFERENCE_LIBRARY_LIMITS.maxLibraryEntries) {
		throw new WorkflowOperationError("INVALID_INPUT", "reference library exceeds the maximum entry count", {
			path: REFERENCE_LIBRARY_BIB_PATH,
			max: REFERENCE_LIBRARY_LIMITS.maxLibraryEntries,
		});
	}
	const existingBibByKey = new Map<string, bibtex.ReferenceBibEntry>();
	for (const bibEntry of parsedBib.entries) existingBibByKey.set(bibEntry.key, bibEntry);

	const existingIndex = readBoundedProjectFile(
		paths,
		REFERENCE_LIBRARY_INDEX_PATH,
		REFERENCE_LIBRARY_LIMITS.maxIndexBytes,
	);
	const mainPath = bibtex.entryMainPath(entry.key);
	const notesPath = bibtex.entryNotesPath(entry.key);
	const existingMain = readBoundedProjectFile(paths, mainPath, REFERENCE_LIBRARY_LIMITS.maxEntryFileBytes);
	const existingNotes = readBoundedProjectFile(paths, notesPath, REFERENCE_LIBRARY_LIMITS.maxEntryFileBytes);

	const existingBibEntry = existingBibByKey.get(entry.key) ?? null;
	const existingMetadata = existingBibEntry !== null ? bibtex.metadataFromParsedBib(existingBibEntry) : null;
	const hasExistingFiles = existingMain.exists || existingNotes.exists;
	const hasExisting = existingBibEntry !== null || hasExistingFiles;
	const existingHash = hasExisting
		? bibtex.computeExistingEntryHash(existingMetadata, existingMain.content, existingNotes.content)
		: null;

	const conflicts: ReferenceImportConflict[] = [];
	const duplicateKeys: string[] = [];
	const newKeys: string[] = [];
	const warnings: string[] = [];
	let bibEntryToAppend: ReferenceEntryMetadata | null = null;

	if (hasExisting) duplicateKeys.push(entry.key);

	if (!hasExisting) {
		if (input.updateRequested) {
			throw new WorkflowOperationError("NOT_FOUND", `reference does not exist for update: ${entry.key}`, {
				key: entry.key,
			});
		}
		newKeys.push(entry.key);
		bibEntryToAppend = entry;
	} else if (!input.updateRequested) {
		conflicts.push({
			key: entry.key,
			reason:
				existingBibEntry !== null
					? "reference key already exists in ref.bib; use explicit update with expectedExistingHash"
					: "reference entry files already exist; use explicit update with expectedExistingHash",
			...(existingHash !== null ? { existingHash } : {}),
		});
	} else {
		const expected = input.expectedExistingHash;
		if (expected === undefined || existingHash === null || expected !== existingHash) {
			conflicts.push({
				key: entry.key,
				reason: "expectedExistingHash does not match the current reference entry",
				...(existingHash !== null ? { existingHash } : {}),
			});
		} else if (existingMetadata !== null) {
			const differing = bibtex.compareMetadata(existingMetadata, entry);
			if (differing.length > 0) {
				conflicts.push({
					key: entry.key,
					reason:
						"ref.bib is append-only; metadata changes for an existing key are not supported (update main/notes content only)",
					fields: differing,
					existingHash,
				});
			}
		} else {
			// Existing orphan entry files only: appending the first bib entry is allowed.
			bibEntryToAppend = entry;
		}
	}

	const targetDir = `${REFERENCE_LIBRARY_DIR}/${entry.key}`;
	const writes: { readonly path: string; readonly content: string }[] = [];
	const changes: ReferenceLibraryChange[] = [];
	let oldBibContent = bibContent;

	if (conflicts.length === 0) {
		const desiredMain = input.mainContent ?? (existingMain.exists ? null : bibtex.defaultMainContent(entry));
		const desiredNotes = input.notes ?? (existingNotes.exists ? null : defaultReferenceNotesContent(entry));

		if (desiredMain !== null && desiredMain !== existingMain.content) {
			const action = existingMain.exists ? "update" : "create";
			writes.push({ path: mainPath, content: desiredMain });
			changes.push(
				bibtex.makeChange({
					path: mainPath,
					action,
					existing: existingMain,
					content: desiredMain,
					summary: `${action} ${mainPath}`,
				}),
			);
		}
		if (desiredNotes !== null && desiredNotes !== existingNotes.content) {
			const action = existingNotes.exists ? "update" : "create";
			writes.push({ path: notesPath, content: desiredNotes });
			changes.push(
				bibtex.makeChange({
					path: notesPath,
					action,
					existing: existingNotes,
					content: desiredNotes,
					summary: `${action} ${notesPath}`,
				}),
			);
		}

		// Append-only ref.bib update: existing bytes are kept verbatim.
		if (bibEntryToAppend !== null) {
			const rendered = bibtex.renderBibEntry(bibEntryToAppend);
			let newBib: string;
			if (bibContent.length === 0) {
				newBib = `${rendered}\n`;
			} else {
				const prefix = bibContent.endsWith("\n") ? bibContent : `${bibContent}\n`;
				const separator = bibContent.endsWith("\n\n") ? "" : "\n";
				newBib = `${prefix}${separator}${rendered}\n`;
			}
			if (!newBib.startsWith(bibContent)) {
				throw new WorkflowOperationError("IO_FAILED", "internal error: ref.bib append would not preserve prefix");
			}
			if (Buffer.byteLength(newBib, "utf8") > REFERENCE_LIBRARY_LIMITS.maxBibBytes) {
				throw new WorkflowOperationError("INVALID_INPUT", "ref.bib would exceed the maximum supported size", {
					path: REFERENCE_LIBRARY_BIB_PATH,
					maxBytes: REFERENCE_LIBRARY_LIMITS.maxBibBytes,
				});
			}
			writes.push({ path: REFERENCE_LIBRARY_BIB_PATH, content: newBib });
			changes.push(
				bibtex.makeChange({
					path: REFERENCE_LIBRARY_BIB_PATH,
					action: existingBib.exists ? "update" : "create",
					existing: existingBib,
					content: newBib,
					summary: `append 1 entry to ref.bib (${entry.key})`,
				}),
			);
			oldBibContent = bibContent;
		}

		// Managed/generated index (preserves handwritten text outside the managed block).
		const finalMetadata = new Map<string, NormalizedMetadata>();
		for (const bibEntry of parsedBib.entries) {
			finalMetadata.set(bibEntry.key, bibtex.metadataFromParsedBib(bibEntry));
		}
		if (bibEntryToAppend !== null) {
			finalMetadata.set(entry.key, bibEntryToAppend);
		} else if (existingMetadata !== null) {
			finalMetadata.set(entry.key, existingMetadata);
		}
		const indexBlock = bibtex.renderIndexBlock([...finalMetadata.values()]);
		const desiredIndex = bibtex.updateIndexContent(existingIndex.content, indexBlock);
		if (Buffer.byteLength(desiredIndex, "utf8") > REFERENCE_LIBRARY_LIMITS.maxIndexBytes) {
			throw new WorkflowOperationError("INVALID_INPUT", "index.md would exceed the maximum supported size", {
				path: REFERENCE_LIBRARY_INDEX_PATH,
				maxBytes: REFERENCE_LIBRARY_LIMITS.maxIndexBytes,
			});
		}
		if (desiredIndex !== existingIndex.content) {
			const action = existingIndex.exists ? "update" : "create";
			writes.push({ path: REFERENCE_LIBRARY_INDEX_PATH, content: desiredIndex });
			changes.push(
				bibtex.makeChange({
					path: REFERENCE_LIBRARY_INDEX_PATH,
					action,
					existing: existingIndex,
					content: desiredIndex,
					summary: `${action} ${REFERENCE_LIBRARY_INDEX_PATH}`,
				}),
			);
		}
	}

	if (conflicts.length > 0) {
		warnings.push(`Import blocked by ${conflicts.length} conflict(s); no files will be written.`);
	}

	const canApply = conflicts.length === 0;
	const changed = canApply && writes.length > 0;
	const newKeysView = canApply ? newKeys : [];
	const duplicateKeysView = duplicateKeys;
	const bibAppendCount = canApply && bibEntryToAppend !== null ? 1 : 0;

	let upcomingState: PgStateV1 = loaded.state;
	if (canApply && changed) {
		const actionWord = input.updateRequested ? "updated" : "imported";
		const summary = `reference ${actionWord}: ${entry.key} — ${entry.title}`.slice(0, 300);
		upcomingState = withUpdatedAt(
			appendRecentActivity(
				loaded.state,
				{
					kind: "note",
					summary,
					ref: mainPath,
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

	const previewDigest = computeDigest({
		op: "references.import.preview-v1",
		baseStateHash,
		entry: {
			metadata: bibtex.canonicalMetadata(entry),
			mainHash: input.mainContent !== undefined ? sha256Hex(input.mainContent) : null,
			notesHash: input.notes !== undefined ? sha256Hex(input.notes) : null,
		},
		update: input.updateRequested ? (input.expectedExistingHash ?? null) : null,
		existingHash,
		newKeys: newKeysView,
		duplicateKeys: duplicateKeysView,
		conflicts: conflicts.map((conflict) => ({
			key: conflict.key,
			reason: conflict.reason,
			fields: conflict.fields ?? [],
		})),
		changes: changes.map((change) => ({
			path: change.path,
			action: change.action,
			existingHash: change.existingHash,
			contentHash: change.contentHash,
		})),
		bibPrefixHash: existingBib.exists ? sha256Hex(bibContent) : null,
	});

	const preview: ReferenceImportPreview = {
		schemaVersion: REFERENCE_LIBRARY_SCHEMA_VERSION,
		previewDigest,
		baseStateHash,
		summary:
			conflicts.length > 0
				? `reference import conflict for ${entry.key}: ${conflicts[0]?.reason ?? "conflict"}`
				: `${input.updateRequested ? "update" : "import"} reference ${entry.key} (${changes.length} file change(s))`,
		upcomingState,
		fileWrites: writes.map((write) => ({ relativePath: write.path, content: write.content })),
		createDirs: changed ? [REFERENCE_LIBRARY_DIR, targetDir] : [],
		key: entry.key,
		entry,
		entries: [entry],
		newKeys: newKeysView,
		duplicateKeys: duplicateKeysView,
		conflicts,
		changes,
		changed,
		canApply,
		bibAppendCount,
		existingHash,
		update: input.updateRequested,
		notesAreNotEvidence: true,
		warnings,
	};
	return { preview, writes, oldBibContent };
}

// ---------------------------------------------------------------------------
// Public API: read / lookup
// ---------------------------------------------------------------------------

interface ReadOptions {
	readonly includeContents: boolean;
	readonly limit: number;
}

function parseReadOptions(raw: unknown): ReadOptions {
	if (raw === undefined) {
		return { includeContents: false, limit: REFERENCE_LIBRARY_LIMITS.maxReadEntries };
	}
	if (!isPlainRecord(raw)) invalidInput("read options must be an object");
	checkAllowedKeys(raw, READ_OPTION_KEYS, "read options");
	if (hasDefined(raw, "includeContents") && typeof raw.includeContents !== "boolean") {
		invalidInput("includeContents must be a boolean", { field: "includeContents" });
	}
	if (hasDefined(raw, "includeEntryFiles") && typeof raw.includeEntryFiles !== "boolean") {
		invalidInput("includeEntryFiles must be a boolean", { field: "includeEntryFiles" });
	}
	let limit: number = REFERENCE_LIBRARY_LIMITS.maxReadEntries;
	if (hasDefined(raw, "limit")) {
		if (typeof raw.limit !== "number" || !Number.isInteger(raw.limit) || raw.limit < 1 || raw.limit > 1000) {
			invalidInput("limit must be an integer between 1 and 1000", { field: "limit" });
		}
		limit = raw.limit;
	}
	return {
		includeContents: raw.includeContents === true || raw.includeEntryFiles === true,
		limit,
	};
}

function buildLibraryEntry(
	paths: StoragePaths,
	metadata: NormalizedMetadata,
	includeContents: boolean,
): ReferenceLibraryEntry {
	const mainPath = bibtex.entryMainPath(metadata.key);
	const notesPath = bibtex.entryNotesPath(metadata.key);
	const main = readBoundedProjectFile(paths, mainPath, REFERENCE_LIBRARY_LIMITS.maxEntryFileBytes);
	const notes = readBoundedProjectFile(paths, notesPath, REFERENCE_LIBRARY_LIMITS.maxEntryFileBytes);
	return {
		key: metadata.key,
		type: metadata.type,
		title: metadata.title,
		authors: metadata.authors,
		year: metadata.year,
		...(metadata.venue !== undefined ? { venue: metadata.venue } : {}),
		...(metadata.doi !== undefined ? { doi: metadata.doi } : {}),
		...(metadata.arxiv !== undefined ? { arxiv: metadata.arxiv } : {}),
		...(metadata.version !== undefined ? { version: metadata.version } : {}),
		...(metadata.url !== undefined ? { url: metadata.url } : {}),
		...(metadata.locator !== undefined ? { locator: metadata.locator } : {}),
		refs: metadata.refs,
		mainPath,
		notesPath,
		hasMain: main.exists,
		hasNotes: notes.exists,
		mainExists: main.exists,
		notesExists: notes.exists,
		existingHash: bibtex.computeExistingEntryHash(metadata, main.content, notes.content),
		notesAreNotEvidence: true,
		notesState: parseReferenceNotes(notes.content),
		...(includeContents ? { main: main.content, notes: notes.content } : {}),
	};
}

/** Read-only, bounded listing/parse of references/; fail-closed on symlinks/escape. */
export function readReferenceLibrary(
	pathsOrRoot: StoragePaths | string,
	options?: unknown,
): WorkflowResult<ReferenceLibraryReadResult> {
	try {
		const paths = resolvePaths(pathsOrRoot);
		const opts = parseReadOptions(options);
		const index = readBoundedProjectFile(paths, REFERENCE_LIBRARY_INDEX_PATH, REFERENCE_LIBRARY_LIMITS.maxIndexBytes);
		const bib = readBoundedProjectFile(paths, REFERENCE_LIBRARY_BIB_PATH, REFERENCE_LIBRARY_LIMITS.maxBibBytes);
		const bibContent = bib.content ?? "";
		const parsed = bibtex.parseBibWithOffsets(bibContent, "library");
		if (parsed.errors.length > 0) {
			return fail<ReferenceLibraryReadResult>("SCHEMA_INVALID", "ref.bib is malformed", {
				path: REFERENCE_LIBRARY_BIB_PATH,
				errors: parsed.errors,
			});
		}
		if (parsed.entries.length > REFERENCE_LIBRARY_LIMITS.maxLibraryEntries) {
			throw new WorkflowOperationError("INVALID_INPUT", "reference library exceeds the maximum entry count", {
				path: REFERENCE_LIBRARY_BIB_PATH,
				max: REFERENCE_LIBRARY_LIMITS.maxLibraryEntries,
			});
		}
		const warnings: string[] = [];
		const total = parsed.entries.length;
		const truncated = total > opts.limit;
		if (truncated) warnings.push(`reference library listing truncated to ${opts.limit} of ${total} entries`);
		const entries: ReferenceLibraryEntry[] = [];
		for (const bibEntry of parsed.entries.slice(0, opts.limit)) {
			entries.push(buildLibraryEntry(paths, bibtex.metadataFromParsedBib(bibEntry), opts.includeContents));
		}
		return okRead<ReferenceLibraryReadResult>(
			{
				schemaVersion: REFERENCE_LIBRARY_SCHEMA_VERSION,
				index: {
					exists: index.exists,
					path: REFERENCE_LIBRARY_INDEX_PATH,
					hash: index.content !== null ? `sha256:${sha256Hex(index.content)}` : null,
					content: index.content,
				},
				bib: {
					exists: bib.exists,
					path: REFERENCE_LIBRARY_BIB_PATH,
					hash: bib.content !== null ? `sha256:${sha256Hex(bib.content)}` : null,
					entryCount: total,
				},
				entries,
				total,
				truncated,
				notesAreNotEvidence: true,
				warnings,
			},
			warnings.length > 0 ? warnings : undefined,
		);
	} catch (error) {
		return failFromError<ReferenceLibraryReadResult>(error);
	}
}

function searchableText(metadata: NormalizedMetadata): string {
	return [
		metadata.key,
		metadata.type,
		metadata.title,
		metadata.authors.join(" "),
		metadata.year !== null ? String(metadata.year) : "",
		metadata.venue ?? "",
		metadata.doi ?? "",
		metadata.arxiv ?? "",
		metadata.version ?? "",
		metadata.url ?? "",
		metadata.locator ?? "",
		metadata.refs.join(" "),
	]
		.join("\n")
		.toLowerCase();
}

function matchesQuery(metadata: NormalizedMetadata, query: string): boolean {
	const haystack = searchableText(metadata);
	const tokens = query
		.toLowerCase()
		.split(/\s+/)
		.map((token) => token.trim())
		.filter((token) => token.length > 0);
	return tokens.length > 0 && tokens.every((token) => haystack.includes(token));
}

interface LookupInput {
	readonly raw: string;
	readonly exactKey: string | null;
	readonly explicitKey: boolean;
	readonly includeContents: boolean | null;
}

function parseLookupInput(input: unknown, options: unknown): LookupInput {
	let includeOption: boolean | null = null;
	if (options !== undefined) {
		if (!isPlainRecord(options)) invalidInput("lookup options must be an object");
		checkAllowedKeys(options, LOOKUP_OPTION_KEYS, "lookup options");
		if (hasDefined(options, "includeContents") && typeof options.includeContents !== "boolean") {
			invalidInput("includeContents must be a boolean", { field: "includeContents" });
		}
		if (options.includeContents === true) includeOption = true;
		else if (options.includeContents === false) includeOption = false;
	}
	if (typeof input === "string") {
		if (input.length === 0 || input.length > REFERENCE_LIBRARY_LIMITS.maxQueryChars) {
			invalidInput("lookup key/query must be a bounded non-empty string", { field: "keyOrQuery" });
		}
		if (input.includes("\u0000") || hasControlChar(input)) {
			invalidInput("lookup key/query must not contain control characters", { field: "keyOrQuery" });
		}
		const query = input.trim();
		if (query.length === 0) invalidInput("lookup key/query must be non-empty", { field: "keyOrQuery" });
		if (query.includes("\\") || /(?:^|\/)\.\.(?:\/|$)/.test(query) || query.startsWith("/")) {
			throw new WorkflowOperationError("PATH_DENIED", "lookup key/query must not contain path traversal", {
				field: "keyOrQuery",
			});
		}
		const exactKey = REFERENCE_KEY_PATTERN.test(query) ? query : null;
		return { raw: query, exactKey, explicitKey: false, includeContents: includeOption };
	}
	if (isPlainRecord(input)) {
		const allowed = new Set(["key", "query", "includeContents"]);
		checkAllowedKeys(input, allowed, "reference lookup input");
		let includeContents = includeOption;
		if (hasDefined(input, "includeContents")) {
			if (typeof input.includeContents !== "boolean") {
				invalidInput("includeContents must be a boolean", { field: "includeContents" });
			}
			includeContents = input.includeContents;
		}
		if (hasDefined(input, "key")) {
			const key = validateReferenceKey(input.key, "key");
			return { raw: key, exactKey: key, explicitKey: true, includeContents };
		}
		if (hasDefined(input, "query")) {
			if (typeof input.query !== "string") invalidInput("query must be a string", { field: "query" });
			const query = input.query.trim();
			if (query.length === 0 || query.length > REFERENCE_LIBRARY_LIMITS.maxQueryChars) {
				invalidInput("query must be a bounded non-empty string", { field: "query" });
			}
			if (hasControlChar(query)) invalidInput("query must not contain control characters", { field: "query" });
			if (query.includes("\\") || /(?:^|\/)\.\.(?:\/|$)/.test(query) || query.startsWith("/")) {
				throw new WorkflowOperationError("PATH_DENIED", "query must not contain path traversal", {
					field: "query",
				});
			}
			return { raw: query, exactKey: null, explicitKey: false, includeContents };
		}
		invalidInput("reference lookup input requires key or query", { field: "keyOrQuery" });
	}
	invalidInput("reference lookup input must be a key/query string or object");
}

/** Read-only lookup by exact key, or metadata search for a query. */
export function lookupReference(
	pathsOrRoot: StoragePaths | string,
	keyOrQuery: unknown,
	options?: unknown,
): WorkflowResult<ReferenceLookupResult> {
	try {
		const paths = resolvePaths(pathsOrRoot);
		const parsedInput = parseLookupInput(keyOrQuery, options);
		const bib = readBoundedProjectFile(paths, REFERENCE_LIBRARY_BIB_PATH, REFERENCE_LIBRARY_LIMITS.maxBibBytes);
		const bibContent = bib.content ?? "";
		const parsedBib = bibtex.parseBibWithOffsets(bibContent, "library");
		if (parsedBib.errors.length > 0) {
			return fail<ReferenceLookupResult>("SCHEMA_INVALID", "ref.bib is malformed", {
				path: REFERENCE_LIBRARY_BIB_PATH,
				errors: parsedBib.errors,
			});
		}
		if (parsedBib.entries.length > REFERENCE_LIBRARY_LIMITS.maxLibraryEntries) {
			throw new WorkflowOperationError("INVALID_INPUT", "reference library exceeds the maximum entry count", {
				path: REFERENCE_LIBRARY_BIB_PATH,
				max: REFERENCE_LIBRARY_LIMITS.maxLibraryEntries,
			});
		}

		if (parsedInput.exactKey !== null) {
			const key = parsedInput.exactKey;
			const found = parsedBib.entries.find((bibEntry) => bibEntry.key === key) ?? null;
			if (found !== null) {
				const mainPath = bibtex.entryMainPath(key);
				const notesPath = bibtex.entryNotesPath(key);
				const includeContents = parsedInput.includeContents ?? true;
				const entry = buildLibraryEntry(paths, bibtex.metadataFromParsedBib(found), includeContents);
				return okRead<ReferenceLookupResult>({
					found: true,
					key,
					query: parsedInput.raw,
					mode: "key",
					entry,
					bibEntry: { key: found.key, entryType: found.entryType, raw: found.raw, fields: found.fields },
					mainPath,
					notesPath,
					main: entry.main ?? null,
					notes: entry.notes ?? null,
					matches: [entry],
					notesAreNotEvidence: true,
					notesState: entry.notesState,
					warnings: [],
				});
			}
			if (parsedInput.explicitKey) {
				const mainPath = bibtex.entryMainPath(key);
				const notesPath = bibtex.entryNotesPath(key);
				const warnings = [`reference key not found in ref.bib: ${key}`];
				return okRead<ReferenceLookupResult>(
					{
						found: false,
						key,
						query: parsedInput.raw,
						mode: "key",
						entry: null,
						bibEntry: null,
						mainPath,
						notesPath,
						main: null,
						notes: null,
						matches: [],
						notesAreNotEvidence: true,
						notesState: null,
						warnings,
					},
					warnings,
				);
			}
		}

		// Search mode: exact metadata only (notes are not searched as evidence).
		const includeContents = parsedInput.includeContents ?? false;
		const matches: ReferenceLibraryEntry[] = [];
		for (const bibEntry of parsedBib.entries) {
			const metadata = bibtex.metadataFromParsedBib(bibEntry);
			if (!matchesQuery(metadata, parsedInput.raw)) continue;
			matches.push(buildLibraryEntry(paths, metadata, includeContents));
			if (matches.length >= REFERENCE_LIBRARY_LIMITS.maxSearchMatches) break;
		}
		const first = matches[0] ?? null;
		if (matches.length === 0 && parsedInput.exactKey !== null) {
			const key = parsedInput.exactKey;
			const mainPath = bibtex.entryMainPath(key);
			const notesPath = bibtex.entryNotesPath(key);
			const warnings = [`reference key not found in ref.bib: ${key}`];
			return okRead<ReferenceLookupResult>(
				{
					found: false,
					key,
					query: parsedInput.raw,
					mode: "key",
					entry: null,
					bibEntry: null,
					mainPath,
					notesPath,
					main: null,
					notes: null,
					matches: [],
					notesAreNotEvidence: true,
					notesState: null,
					warnings,
				},
				warnings,
			);
		}
		const warnings = matches.length === 0 ? [`no reference matched query: ${parsedInput.raw}`] : [];
		return okRead<ReferenceLookupResult>(
			{
				found: matches.length > 0,
				key: null,
				query: parsedInput.raw,
				mode: "search",
				entry: first,
				bibEntry: null,
				mainPath: first?.mainPath ?? "",
				notesPath: first?.notesPath ?? "",
				main: first?.main ?? null,
				notes: first?.notes ?? null,
				matches,
				notesAreNotEvidence: true,
				notesState: first?.notesState ?? null,
				warnings,
			},
			warnings.length > 0 ? warnings : undefined,
		);
	} catch (error) {
		return failFromError<ReferenceLookupResult>(error);
	}
}

// ---------------------------------------------------------------------------
// Public API: preview / apply import
// ---------------------------------------------------------------------------

function parseOptionsClock(options: unknown): ClockPort | null {
	if (options === undefined) return null;
	if (!isPlainRecord(options)) invalidInput("options must be an object");
	const allowed = new Set(["clock", "includeContents", "limit"]);
	checkAllowedKeys(options, allowed, "options");
	return parseClock(options.clock);
}

/** Zero-write preview for importing/updating one reference entry. */
export function previewReferenceImport(
	pathsOrInput: StoragePaths | string | PlainRecord,
	inputOrOptions?: unknown,
	maybeOptions?: ReferenceModuleOptions,
): WorkflowResult<ReferenceImportPreview> {
	try {
		let paths: StoragePaths;
		let rawInput: unknown;
		let options: unknown;
		if (typeof pathsOrInput === "string" || isStoragePathsLike(pathsOrInput)) {
			paths = resolvePaths(pathsOrInput as StoragePaths | string);
			rawInput = inputOrOptions;
			options = maybeOptions;
		} else if (isPlainRecord(pathsOrInput) && typeof pathsOrInput.projectRoot === "string") {
			const { projectRoot, ...rest } = pathsOrInput;
			paths = resolveStoragePaths(projectRoot);
			rawInput = rest;
			options = inputOrOptions;
		} else {
			invalidInput("previewReferenceImport requires paths and input");
		}
		if (!isPlainRecord(rawInput)) invalidInput("reference import input must be an object");
		const inputClock = parseClock(rawInput.clock);
		const optionClock = parseOptionsClock(options);
		const clock = inputClock ?? optionClock ?? createDefaultClock();
		const normalized = normalizeImportInput(paths, rawInput, "preview");
		const computation = buildImportComputation(paths, normalized, clock);
		return okRead<ReferenceImportPreview>(
			computation.preview,
			computation.preview.warnings.length > 0 ? computation.preview.warnings : undefined,
		);
	} catch (error) {
		return failFromError<ReferenceImportPreview>(error);
	}
}

function isStoragePathsLike(value: unknown): value is StoragePaths {
	return (
		isPlainRecord(value) &&
		typeof value.projectRoot === "string" &&
		typeof value.statePath === "string" &&
		typeof value.referencesDir === "string"
	);
}

/** Confirmed, locked, backed-up, readback-verified import/update of one reference entry. */
export async function applyReferenceImport(
	pathsOrInput: StoragePaths | string | PlainRecord,
	inputOrOptions?: unknown,
	maybeOptions?: ReferenceModuleOptions,
): Promise<WorkflowResult<ReferenceImportApplyResult>> {
	try {
		let paths: StoragePaths;
		let rawInput: unknown;
		let options: unknown;
		if (typeof pathsOrInput === "string" || isStoragePathsLike(pathsOrInput)) {
			paths = resolvePaths(pathsOrInput as StoragePaths | string);
			rawInput = inputOrOptions;
			options = maybeOptions;
		} else if (isPlainRecord(pathsOrInput) && typeof pathsOrInput.projectRoot === "string") {
			const { projectRoot, ...rest } = pathsOrInput;
			paths = resolveStoragePaths(projectRoot);
			rawInput = rest;
			options = inputOrOptions;
		} else {
			invalidInput("applyReferenceImport requires paths and input");
		}
		if (!isPlainRecord(rawInput)) invalidInput("reference import input must be an object");
		checkAllowedKeys(rawInput, APPLY_INPUT_KEYS, "reference import input");
		const confirm = parseConfirmBinding(rawInput.confirm);
		const actor = parseUserOrOwnerActor(rawInput.actor);
		const inputClock = parseClock(rawInput.clock);
		const optionClock = parseOptionsClock(options);
		const clock = inputClock ?? optionClock ?? createDefaultClock();
		const normalized = normalizeImportInput(paths, rawInput, "apply");
		const computation = buildImportComputation(paths, normalized, clock);
		const preview = computation.preview;

		if (confirm.baseStateHash !== preview.baseStateHash) {
			return fail<ReferenceImportApplyResult>(
				"CONFLICT",
				"confirmation baseStateHash does not match current state",
				{ currentStateHash: preview.baseStateHash },
			);
		}
		if (confirm.previewDigest !== preview.previewDigest) {
			return fail<ReferenceImportApplyResult>(
				"CONFLICT",
				"confirmation previewDigest does not match current preview",
				{ currentPreviewDigest: preview.previewDigest },
			);
		}
		if (preview.conflicts.length > 0 || !preview.canApply) {
			return fail<ReferenceImportApplyResult>(
				"CONFLICT",
				"reference import blocked by conflicts; no files were written",
				{ conflicts: preview.conflicts },
			);
		}
		if (!preview.changed) {
			const warnings = [...preview.warnings, "reference library content is unchanged"];
			return okRead<ReferenceImportApplyResult>(
				{
					schemaVersion: REFERENCE_LIBRARY_SCHEMA_VERSION,
					key: preview.key,
					stateHash: preview.baseStateHash ?? "",
					changed: false,
					previewDigest: preview.previewDigest,
					newKeys: [...preview.newKeys],
					duplicateKeys: [...preview.duplicateKeys],
					files: preview.changes,
					readBackOk: true,
					notesAreNotEvidence: true,
					warnings,
				},
				warnings,
			);
		}

		const result = await finishApplyWithState({
			paths,
			clock,
			preview,
			actor,
			op: preview.update ? "references.import.update" : "references.import",
			baseStateHash: preview.baseStateHash,
			recheckPreview: () => {
				const fresh = buildImportComputation(paths, normalized, clock).preview;
				return { previewDigest: fresh.previewDigest, baseStateHash: fresh.baseStateHash };
			},
		});
		if (!result.ok) return result;
		return okCommitted<ReferenceImportApplyResult>(
			{
				schemaVersion: REFERENCE_LIBRARY_SCHEMA_VERSION,
				key: preview.key,
				stateHash: result.data.stateHash,
				changed: result.data.changed,
				previewDigest: preview.previewDigest,
				newKeys: [...preview.newKeys],
				duplicateKeys: [...preview.duplicateKeys],
				files: preview.changes,
				...(result.data.backupRef ? { backupRef: result.data.backupRef } : {}),
				readBackOk: true,
				notesAreNotEvidence: true,
				warnings: [...preview.warnings],
			},
			preview.warnings.length > 0 ? preview.warnings : undefined,
		);
	} catch (error) {
		return failFromError<ReferenceImportApplyResult>(error);
	}
}
