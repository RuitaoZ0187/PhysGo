// Read-only legacy reference locator for `PhysGo/reference/<key>/` (W04).
//
// Boundaries:
// - Strictly read-only: never writes index files, never creates a library or
//   database, never modifies any file.
// - Bounded inventory of declared reference sources. Reject linked entries
//   without following them or losing independent keys in the same library.
// - Notes are never evidence: every result/entry carries notesAreNotEvidence.
// - Summarises main.tex/main.pdf/notes.md/review-*.md existence + sizes and
//   simple metadata (notes frontmatter / metadata.json) when present.

import { lstatSync as rawLstatSync } from "node:fs";
import { join } from "node:path";
import type { WorkflowResult } from "../contracts/ports.ts";
import { WorkflowOperationError } from "../contracts/ports.ts";
import { lstatSync } from "../files.ts";
import { listSafeProjectDirectory, readSafeProjectText } from "../literature/paths.ts";
import { failFromError, okRead } from "../result.ts";
import { resolveStoragePaths, type StoragePaths } from "../storage/index.ts";

import { parseReferenceNotes, type ReferenceNotesState } from "./notes.ts";

export const LEGACY_REFERENCE_SCHEMA_VERSION = "pg-legacy-references-1" as const;

export const LEGACY_REFERENCE_DIR = "PhysGo/reference" as const;

export const LEGACY_REFERENCE_LIMITS = {
	maxKeys: 500,
	maxFilesPerKey: 100,
	maxReadEntries: 50,
	maxNotesBytes: 128 * 1024,
	maxMetadataBytes: 64 * 1024,
	maxSummaryChars: 300,
	maxQueryChars: 300,
} as const;

export interface LegacyReferenceFileInfo {
	readonly exists: boolean;
	readonly path: string;
	readonly size: number | null;
}

export interface LegacyReferenceEntry {
	readonly key: string;
	readonly path: string;
	readonly mainTex: LegacyReferenceFileInfo;
	readonly mainPdf: LegacyReferenceFileInfo;
	readonly notes: LegacyReferenceFileInfo & {
		readonly summary: string | null;
		readonly status: string | null;
		readonly readingStatus: string;
		readonly pendingRead: boolean;
		readonly downloaded: boolean | null;
		readonly sections: ReferenceNotesState["sections"] | null;
		readonly notesAreNotEvidence: true;
	};
	readonly reviews: readonly { readonly name: string; readonly path: string; readonly size: number }[];
	readonly metadata: Readonly<Record<string, unknown>> | null;
	readonly notesAreNotEvidence: true;
}

const referenceScope = "PhysGo/reference/<key>/{main.tex,main.pdf,notes.md,metadata.json,review-*.md}";
type SkipReason = "hard-link" | "symlink" | "unsafe-key" | "unreadable" | "no-source";
function isReferenceSource(name: string) {
	return ["main.tex", "main.pdf", "notes.md", "metadata.json"].includes(name) || /^review-.*\.md$/.test(name);
}

export interface LegacyReferenceScan {
	readonly scope: string;
	readonly schemaVersion: typeof LEGACY_REFERENCE_SCHEMA_VERSION;
	readonly path: string;
	readonly exists: boolean;
	readonly readOnly: true;
	readonly complete: boolean;
	readonly partial: boolean;
	readonly skippedCount: number;
	readonly skipped: readonly { readonly key: string; readonly reason: SkipReason; readonly files: number }[];
	readonly total: number;
	readonly truncated: boolean;
	readonly query: string | null;
	readonly entries: readonly LegacyReferenceEntry[];
	readonly notesAreNotEvidence: true;
	readonly warnings: readonly string[];
}

function resolvePaths(pathsOrRoot: StoragePaths | string): StoragePaths {
	return typeof pathsOrRoot === "string" ? resolveStoragePaths(pathsOrRoot) : pathsOrRoot;
}

function fileInfo(exists: boolean, path: string, size: number | null): LegacyReferenceFileInfo {
	return { exists, path, size: exists ? size : null };
}

function summarizeNotes(raw: string | null, state: ReferenceNotesState | null): string | null {
	if (state !== null) {
		const sectionsText = [
			state.sections["问题"],
			state.sections["方法"],
			state.sections["结论"],
			state.sections["与本研究关系"],
		]
			.map((item) => item.trim())
			.filter((item) => item.length > 0 && !/^_?待读_?$/.test(item))
			.join(" / ");
		if (sectionsText.length > 0)
			return sectionsText.replace(/\s+/g, " ").slice(0, LEGACY_REFERENCE_LIMITS.maxSummaryChars);
	}
	if (raw === null) return null;
	const lines = raw.split(/\r?\n/);
	let bodyStart = 0;
	if (lines.length > 0 && lines[0].trim() === "---") {
		for (let index = 1; index < lines.length; index += 1) {
			if (lines[index].trim() === "---") {
				bodyStart = index + 1;
				break;
			}
		}
	}
	const body = lines
		.slice(bodyStart)
		.join(" ")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^notes are reading\/citation notes only and are not evidence\.?\s*/i, "");
	if (body.length === 0) return null;
	return body.slice(0, LEGACY_REFERENCE_LIMITS.maxSummaryChars);
}

function metadataFromNotes(state: ReferenceNotesState | null): Record<string, unknown> | null {
	if (state === null || !state.hasFrontmatter) return null;
	const metadata: Record<string, unknown> = {};
	const meta = state.metadata;
	if (meta.key !== null) metadata.key = meta.key;
	if (meta.title !== null) metadata.title = meta.title;
	if (meta.authors.length > 0) metadata.authors = [...meta.authors];
	if (meta.year !== null) metadata.year = meta.year;
	if (meta.venue !== null) metadata.venue = meta.venue;
	if (meta.doi !== null) metadata.doi = meta.doi;
	if (meta.arxiv !== null) metadata.arxiv = meta.arxiv;
	if (meta.version !== null) metadata.version = meta.version;
	if (meta.url !== null) metadata.url = meta.url;
	if (meta.locator !== null) metadata.locator = meta.locator;
	return Object.keys(metadata).length > 0 ? metadata : null;
}

function parseQuery(raw: unknown): string | null {
	if (raw === undefined || raw === null) return null;
	if (typeof raw !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", "legacy reference query must be a string", { field: "query" });
	}
	const query = raw.trim();
	if (query.length === 0) return null;
	if (query.length > LEGACY_REFERENCE_LIMITS.maxQueryChars) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`legacy reference query exceeds ${LEGACY_REFERENCE_LIMITS.maxQueryChars} characters`,
			{ field: "query" },
		);
	}
	if (query.includes("\\") || /(?:^|\/)\.\.(?:\/|$)/.test(query) || query.startsWith("/")) {
		throw new WorkflowOperationError("PATH_DENIED", "legacy reference query must not contain path traversal", {
			field: "query",
		});
	}
	return query;
}

function parseLimit(raw: unknown): number {
	if (raw === undefined) return LEGACY_REFERENCE_LIMITS.maxReadEntries;
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 100) {
		throw new WorkflowOperationError("INVALID_INPUT", "limit must be an integer 1..100", { field: "limit" });
	}
	return raw;
}

function matchesQuery(entry: LegacyReferenceEntry, query: string): boolean {
	const haystack = [
		entry.key,
		...Object.values(entry.metadata ?? {}).flatMap((value) =>
			Array.isArray(value) ? value.map(String) : value !== null && value !== undefined ? [String(value)] : [],
		),
		entry.notes.summary ?? "",
		...entry.reviews.map((review) => review.name),
	]
		.join("\n")
		.toLowerCase();
	const tokens = query
		.toLowerCase()
		.split(/\s+/)
		.map((token) => token.trim())
		.filter((token) => token.length > 0);
	return tokens.length > 0 && tokens.every((token) => haystack.includes(token));
}

/** Scan `PhysGo/reference/<key>/` strictly read-only and fail-closed on symlinks/escape. */
export function readLegacyReferences(
	pathsOrRoot: StoragePaths | string,
	options?: { readonly query?: unknown; readonly limit?: unknown },
): WorkflowResult<LegacyReferenceScan> {
	try {
		const paths = resolvePaths(pathsOrRoot);
		const query = parseQuery(options?.query);
		const limit = parseLimit(options?.limit);
		const warnings: string[] = [];
		const skipped: LegacyReferenceScan["skipped"][number][] = [];
		const resolvedBase = (() => {
			try {
				return listSafeProjectDirectory(paths, LEGACY_REFERENCE_DIR, {
					maxEntries: LEGACY_REFERENCE_LIMITS.maxKeys + 1,
				});
			} catch (error) {
				if (error instanceof WorkflowOperationError && error.code === "NOT_FOUND") return [];
				throw error;
			}
		})();
		// Distinguish missing directory from empty directory.
		const baseExists = (() => {
			try {
				const stat = lstatSync(join(paths.projectRoot, ...LEGACY_REFERENCE_DIR.split("/")));
				if (stat.isSymbolicLink()) {
					throw new WorkflowOperationError("PATH_DENIED", "PhysGo/reference must not be a symlink", {
						path: LEGACY_REFERENCE_DIR,
					});
				}
				return stat.isDirectory();
			} catch (error) {
				if (error instanceof WorkflowOperationError) throw error;
				const code = (error as NodeJS.ErrnoException | undefined)?.code;
				if (code === "ENOENT" || code === "ENOTDIR") return false;
				throw new WorkflowOperationError("IO_FAILED", "unable to inspect PhysGo/reference", {
					path: LEGACY_REFERENCE_DIR,
				});
			}
		})();
		if (!baseExists) {
			return okRead<LegacyReferenceScan>({
				schemaVersion: LEGACY_REFERENCE_SCHEMA_VERSION,
				scope: referenceScope,
				path: LEGACY_REFERENCE_DIR,
				exists: false,
				readOnly: true,
				complete: true,
				partial: false,
				skippedCount: 0,
				skipped,
				total: 0,
				truncated: false,
				query,
				entries: [],
				notesAreNotEvidence: true,
				warnings,
			});
		}
		if (resolvedBase.length > LEGACY_REFERENCE_LIMITS.maxKeys) {
			warnings.push(`legacy reference directory exceeds ${LEGACY_REFERENCE_LIMITS.maxKeys} entries; truncated`);
		}
		const keyEntries = resolvedBase
			.slice(0, LEGACY_REFERENCE_LIMITS.maxKeys)
			.filter((entry) => entry.kind === "directory" || entry.kind === "symlink");
		let total = 0;
		const entries: LegacyReferenceEntry[] = [];
		for (const dirEntry of keyEntries) {
			const key = dirEntry.name;
			if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(key)) {
				skipped.push({ key: "(invalid)", reason: "unsafe-key", files: 0 });
				continue;
			}
			if (dirEntry.kind === "symlink") {
				skipped.push({ key, reason: "symlink", files: 0 });
				continue;
			}
			const keyDir = `${LEGACY_REFERENCE_DIR}/${key}`;
			let listed: ReturnType<typeof listSafeProjectDirectory>;
			try {
				listed = listSafeProjectDirectory(paths, keyDir, {
					maxEntries: LEGACY_REFERENCE_LIMITS.maxFilesPerKey + 1,
					includeName: isReferenceSource,
				});
			} catch (error) {
				if (!(error instanceof WorkflowOperationError) && !(error instanceof Error && "code" in error)) throw error;
				skipped.push({ key, reason: "unreadable", files: 0 });
				continue;
			}
			if (!listed.length) {
				skipped.push({ key, reason: "no-source", files: 0 });
				continue;
			}
			if (listed.length > LEGACY_REFERENCE_LIMITS.maxFilesPerKey) {
				warnings.push(
					`legacy reference ${key} has more than ${LEGACY_REFERENCE_LIMITS.maxFilesPerKey} files; extra files ignored`,
				);
			}
			const files = listed.slice(0, LEGACY_REFERENCE_LIMITS.maxFilesPerKey);
			// Count only files this locator uses. A shared auxiliary file cannot invalidate
			// independent notes, but never assemble a verified entry around a missing source.
			const sizes = new Map<string, number>();
			let reason: SkipReason | undefined;
			for (const file of files) {
				if (file.kind !== "file") {
					reason = file.kind === "symlink" ? "symlink" : "unreadable";
					continue;
				}
				const stat = rawLstatSync(file.absolutePath, { throwIfNoEntry: false });
				if (!stat?.isFile()) reason = "unreadable";
				else if (stat.nlink !== 1) reason ??= "hard-link";
				else sizes.set(file.name, stat.size);
			}
			if (reason) {
				skipped.push({ key, reason, files: files.length - sizes.size });
				continue;
			}
			const byName = new Map(files.map((file) => [file.name, file]));
			const sizeOf = (file?: { name: string }) => (file ? (sizes.get(file.name) ?? null) : null);
			const mainTexFile = byName.get("main.tex");
			const mainTexSize = sizeOf(mainTexFile);
			const mainPdfFile = byName.get("main.pdf");
			const mainPdfSize = sizeOf(mainPdfFile);
			const notesFile = byName.get("notes.md");
			const notesSize = sizeOf(notesFile);
			const notesPath = `${keyDir}/notes.md`;
			let notesRaw: string | null = null;
			let notesState: ReferenceNotesState | null = null;
			if (notesFile !== undefined && notesFile.kind === "file" && notesSize !== null) {
				if (notesSize > LEGACY_REFERENCE_LIMITS.maxNotesBytes) {
					warnings.push(
						`legacy reference ${key} notes.md exceeds ${LEGACY_REFERENCE_LIMITS.maxNotesBytes} bytes; not parsed`,
					);
				} else {
					try {
						const read = readSafeProjectText(paths, notesPath, {
							maxBytes: LEGACY_REFERENCE_LIMITS.maxNotesBytes,
						});
						if (read.content !== null) {
							notesRaw = read.content;
							notesState = parseReferenceNotes(read.content);
						}
					} catch (error) {
						if (
							!(error instanceof WorkflowOperationError) ||
							!["NOT_FOUND", "PATH_DENIED", "IO_FAILED"].includes(error.code)
						)
							throw error;
						skipped.push({ key, reason: "unreadable", files: 1 });
						continue;
					}
				}
			}
			const reviewFiles: { readonly name: string; readonly path: string; readonly size: number }[] = [];
			for (const file of files) {
				if (file.kind !== "file" || !/^review-.*\.md$/.test(file.name)) continue;
				const size = sizeOf(file);
				if (size === null) continue;
				reviewFiles.push({ name: file.name, path: file.relativePath, size });
			}
			reviewFiles.sort((a, b) => a.name.localeCompare(b.name));
			let metadata: Record<string, unknown> | null = metadataFromNotes(notesState);
			const metadataFile = byName.get("metadata.json");
			if (metadataFile !== undefined && metadataFile.kind === "file") {
				const metaSize = sizeOf(metadataFile);
				if (metaSize !== null && metaSize <= LEGACY_REFERENCE_LIMITS.maxMetadataBytes) {
					try {
						const read = readSafeProjectText(paths, `${keyDir}/metadata.json`, {
							maxBytes: LEGACY_REFERENCE_LIMITS.maxMetadataBytes,
							allowMissing: true,
						});
						if (read.exists && read.content !== null) {
							const parsed: unknown = JSON.parse(read.content);
							if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
								metadata = { ...(metadata ?? {}), ...(parsed as Record<string, unknown>) };
							} else {
								warnings.push(`legacy reference ${key} metadata.json is not a JSON object; ignored`);
							}
						}
					} catch (error) {
						if (error instanceof WorkflowOperationError && error.code === "PATH_DENIED") throw error;
						warnings.push(`legacy reference ${key} metadata.json is malformed; ignored`);
					}
				} else if (metaSize !== null) {
					warnings.push(
						`legacy reference ${key} metadata.json exceeds ${LEGACY_REFERENCE_LIMITS.maxMetadataBytes} bytes; ignored`,
					);
				}
			}
			const entry: LegacyReferenceEntry = {
				key,
				path: keyDir,
				mainTex: fileInfo(
					mainTexFile !== undefined && mainTexFile.kind === "file",
					`${keyDir}/main.tex`,
					mainTexSize,
				),
				mainPdf: fileInfo(
					mainPdfFile !== undefined && mainPdfFile.kind === "file",
					`${keyDir}/main.pdf`,
					mainPdfSize,
				),
				notes: {
					exists: notesFile !== undefined && notesFile.kind === "file",
					path: notesPath,
					size: notesSize,
					summary: summarizeNotes(notesRaw, notesState),
					status: notesState?.checkStatus ?? null,
					readingStatus: notesState?.readingStatus ?? "unknown",
					pendingRead: notesState?.pendingRead ?? false,
					downloaded: notesState?.downloaded ?? null,
					sections: notesState?.sections ?? null,
					notesAreNotEvidence: true,
				},
				reviews: reviewFiles,
				metadata,
				notesAreNotEvidence: true,
			};
			total += 1;
			if (query !== null && !matchesQuery(entry, query)) continue;
			entries.push(entry);
		}
		if (skipped.length) {
			const counts: Partial<Record<SkipReason, number>> = {};
			for (const { reason } of skipped) counts[reason] = (counts[reason] ?? 0) + 1;
			const reasons = Object.entries(counts)
				.map(([reason, count]) => `${reason} ${count}`)
				.join(", ");
			const hint = `PhysGo/reference: skipped ${skipped.length} unverified keys (${reasons}). Check the listed source types and use verified independent copies.`;
			if (!total)
				throw new WorkflowOperationError("PATH_DENIED", hint, {
					scope: referenceScope,
					reason: Object.keys(counts).length === 1 ? skipped[0]!.reason : "mixed",
					skippedCount: skipped.length,
					skippedByReason: counts,
				});
			warnings.push(hint);
		}
		entries.sort((a, b) => a.key.localeCompare(b.key));
		const truncated = entries.length > limit;
		const limited = truncated ? entries.slice(0, limit) : entries;
		if (truncated)
			warnings.push(`legacy reference listing truncated to ${limit} of ${entries.length} matching entries`);
		return okRead<LegacyReferenceScan>(
			{
				schemaVersion: LEGACY_REFERENCE_SCHEMA_VERSION,
				scope: referenceScope,
				path: LEGACY_REFERENCE_DIR,
				exists: true,
				readOnly: true,
				complete: warnings.length === 0,
				partial: warnings.length > 0,
				skippedCount: skipped.length,
				skipped,
				total,
				truncated,
				query,
				entries: limited,
				notesAreNotEvidence: true,
				warnings,
			},
			warnings.length > 0 ? warnings : undefined,
		);
	} catch (error) {
		return failFromError<LegacyReferenceScan>(error);
	}
}
