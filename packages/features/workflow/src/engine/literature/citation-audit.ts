// Deterministic offline citation audit for the literature capability group.
//
// Boundaries:
// - Pure local parsing of BibTeX + TeX citation commands + inline markdown
//   citations ([@key; @other]); no network, no process, no live verification.
// - Returns findings + uncovered (semantic gaps); never writes acceptance and
//   never claims live metadata verification.
// - Optional report file write under records/citation-audit.json or
//   phases/<phaseDir>/records/citation-audit.json goes through confirmation,
//   backup, atomic write, readback and rollback.
// - All scanned/written paths reject traversal and symlinks fail-closed.

import {
	type ClockPort,
	type ConfirmBinding,
	WorkflowOperationError,
	type WorkflowResult,
} from "../contracts/ports.ts";
import { findPhaseDirectory, validatePhaseId } from "../phase/index.ts";
import { REFERENCE_KEY_PATTERN } from "../references/index.ts";
import { fail, failFromError, okCommitted, okRead } from "../result.ts";
import { computeDigest, loadStateOrThrow } from "../state/owner.ts";
import { canonicalJson, type StoragePaths, sha256Hex } from "../storage/index.ts";
import { findMatchingBrace, findMatchingParen, splitTopLevelFields } from "./bibtex-fields.ts";

import {
	listSafeProjectDirectory,
	readSafeProjectText,
	safeResolveProjectPath,
	writeContentFileTransaction,
} from "./paths.ts";

import {
	listPhaseRelativeDirectories,
	parseStoredReportFile,
	unsignedReport,
	validateStoredReport,
	withReportHash,
} from "./reports.ts";

type PlainRecord = Record<string, unknown>;

export const CITATION_AUDIT_SCHEMA_VERSION = "pg-citation-audit-1" as const;

export const CITATION_AUDIT_KIND = "citation-audit" as const;

export const CITATION_AUDIT_PROJECT_PATH = "records/citation-audit.json" as const;

export const CITATION_AUDIT_LIMITS = {
	maxBibBytes: 1024 * 1024,
	maxSourceBytes: 512 * 1024,
	maxSourceFiles: 50,
	maxFindings: 500,
	maxReportBytes: 512 * 1024,
} as const;

const FIELD_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;

const BIB_DIRECTIVES = new Set(["comment", "preamble", "string"]);

const TEX_CITE_COMMANDS = new Set([
	"cite",
	"citep",
	"citet",
	"citealp",
	"citealt",
	"citeauthor",
	"citeyear",
	"citeyearpar",
	"citefullauthor",
	"nocite",
	"autocite",
	"parencite",
	"textcite",
	"footcite",
	"fullcite",
	"supercite",
]);

export type CitationFindingSeverity = "important" | "reminder" | "info";

export interface CitationLocator {
	readonly source: "bib" | "tex" | "inline";
	readonly path: string;
	readonly line: number;
	readonly column?: number;
}

export interface CitationFinding {
	readonly code: string;
	readonly severity: CitationFindingSeverity;
	readonly message: string;
	readonly locator: CitationLocator;
	readonly key?: string;
	readonly field?: string;
}

export interface CitationAuditSummary {
	readonly entryCount: number;
	readonly uniqueKeyCount: number;
	readonly duplicateKeyCount: number;
	readonly invalidKeyCount: number;
	readonly malformedEntryCount: number;
	readonly missingFieldCount: number;
	readonly incompleteEntryCount: number;
	readonly texCitationCount: number;
	readonly inlineCitationCount: number;
	readonly missingCitationCount: number;
	readonly duplicateCitationCount: number;
	readonly unusedEntryCount: number;
	readonly nociteAll: boolean;
	readonly texProvided: boolean;
	readonly inlineProvided: boolean;
}

export interface CitationAuditSourceSummary {
	readonly bibPath: string;
	readonly bibHash: string;
	readonly texPaths: readonly { readonly path: string; readonly hash: string }[];
	readonly inlinePaths: readonly { readonly path: string; readonly hash: string }[];
}

export interface CitationAuditReport {
	readonly schemaVersion: typeof CITATION_AUDIT_SCHEMA_VERSION;
	readonly kind: typeof CITATION_AUDIT_KIND;
	readonly advisory: true;
	readonly acceptance: false;
	readonly offlineOnly: true;
	readonly liveVerified: false;
	readonly phaseId?: string;
	readonly generatedAt: string;
	readonly reviewedStateHash: string;
	readonly inputs: CitationAuditSourceSummary;
	readonly summary: CitationAuditSummary;
	readonly findings: readonly CitationFinding[];
	readonly uncovered: readonly string[];
	readonly warnings: readonly string[];
	readonly reportHash: string;
}

interface BibAuditEntry {
	readonly key: string;
	readonly entryType: string;
	readonly fields: Readonly<Record<string, string>>;
	readonly line: number;
}

interface BibAuditResult {
	readonly entries: readonly BibAuditEntry[];
	readonly findings: readonly CitationFinding[];
	readonly duplicateKeyCount: number;
	readonly invalidKeyCount: number;
	readonly malformedEntryCount: number;
	readonly missingFieldCount: number;
	readonly incompleteEntryCount: number;
	readonly bibPath: string;
}

function isPlainRecord(value: unknown): value is PlainRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function lineAtOffset(content: string, offset: number): number {
	let line = 1;
	for (let index = 0; index < offset && index < content.length; index += 1) {
		if (content[index] === "\n") line += 1;
	}
	return line;
}

function columnAtOffset(content: string, offset: number): number {
	const lastNewline = content.lastIndexOf("\n", Math.max(0, offset - 1));
	return offset - lastNewline;
}

function normalizeBibValue(value: string): string {
	let trimmed = value.trim();
	if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
		trimmed = trimmed.slice(1, -1);
	}
	return trimmed.replace(/\s+/g, " ").trim();
}

function pushFinding(findings: CitationFinding[], finding: CitationFinding): void {
	if (findings.length >= CITATION_AUDIT_LIMITS.maxFindings) return;
	findings.push(finding);
}

function auditBibContent(content: string, bibPath: string): BibAuditResult {
	const entries: BibAuditEntry[] = [];
	const findings: CitationFinding[] = [];
	const seen = new Map<string, number>();
	let duplicateKeyCount = 0;
	let invalidKeyCount = 0;
	let malformedEntryCount = 0;
	let missingFieldCount = 0;
	const incompleteEntries = new Set<number>();
	let cursor = 0;
	while (cursor < content.length) {
		const at = content.indexOf("@", cursor);
		if (at < 0) break;
		const entryLine = lineAtOffset(content, at);
		let index = at + 1;
		while (index < content.length && /\s/.test(content[index])) index += 1;
		const typeStart = index;
		while (index < content.length && /[A-Za-z]/.test(content[index])) index += 1;
		const entryType = content.slice(typeStart, index).toLowerCase();
		if (entryType.length === 0) {
			cursor = at + 1;
			continue;
		}
		while (index < content.length && /\s/.test(content[index])) index += 1;
		const openChar = content[index];
		if (openChar !== "{" && openChar !== "(") {
			if (!BIB_DIRECTIVES.has(entryType)) {
				malformedEntryCount += 1;
				pushFinding(findings, {
					code: "bib_malformed_entry",
					severity: "important",
					message: `Bib entry @${entryType} is missing an opening brace (line ${entryLine}).`,
					locator: { source: "bib", path: bibPath, line: entryLine },
				});
			}
			cursor = at + 1;
			continue;
		}
		const end = openChar === "{" ? findMatchingBrace(content, index) : findMatchingParen(content, index);
		if (end < 0) {
			malformedEntryCount += 1;
			pushFinding(findings, {
				code: "bib_malformed_entry",
				severity: "important",
				message: `Bib entry @${entryType} is not closed (line ${entryLine}).`,
				locator: { source: "bib", path: bibPath, line: entryLine },
			});
			break;
		}
		if (BIB_DIRECTIVES.has(entryType)) {
			cursor = end + 1;
			continue;
		}
		const bodyText = content.slice(index + 1, end);
		const comma = bodyText.indexOf(",");
		const key = (comma < 0 ? bodyText : bodyText.slice(0, comma)).trim();
		const fields: Record<string, string> = {};
		let entryMalformed = false;
		if (comma >= 0) {
			for (const part of splitTopLevelFields(bodyText.slice(comma + 1))) {
				const piece = part.trim();
				if (piece.length === 0) continue;
				const eq = piece.indexOf("=");
				if (eq <= 0) {
					entryMalformed = true;
					pushFinding(findings, {
						code: "bib_malformed_entry",
						severity: "important",
						message: `Malformed field in Bib entry ${key || "(missing key)"} (line ${entryLine}).`,
						locator: { source: "bib", path: bibPath, line: entryLine },
						...(key.length > 0 ? { key } : {}),
					});
					continue;
				}
				const name = piece.slice(0, eq).trim().toLowerCase();
				if (!FIELD_NAME_PATTERN.test(name)) {
					entryMalformed = true;
					pushFinding(findings, {
						code: "bib_malformed_entry",
						severity: "important",
						message: `Invalid field name in Bib entry ${key || "(missing key)"} (line ${entryLine}).`,
						locator: { source: "bib", path: bibPath, line: entryLine },
						...(key.length > 0 ? { key } : {}),
					});
					continue;
				}
				fields[name] = normalizeBibValue(piece.slice(eq + 1));
			}
		}
		if (entryMalformed) malformedEntryCount += 1;
		if (key.length === 0) {
			incompleteEntries.add(entries.length);
			pushFinding(findings, {
				code: "bib_missing_key",
				severity: "important",
				message: `Bib entry is missing a citation key (line ${entryLine}).`,
				locator: { source: "bib", path: bibPath, line: entryLine },
			});
		} else if (!REFERENCE_KEY_PATTERN.test(key)) {
			invalidKeyCount += 1;
			incompleteEntries.add(entries.length);
			pushFinding(findings, {
				code: "bib_invalid_key",
				severity: "important",
				message: `Bib key "${key}" does not match supported citation-key format (line ${entryLine}).`,
				locator: { source: "bib", path: bibPath, line: entryLine },
				key,
			});
		}
		const firstLine = seen.get(key);
		if (key.length > 0) {
			if (firstLine !== undefined) {
				duplicateKeyCount += 1;
				incompleteEntries.add(entries.length);
				pushFinding(findings, {
					code: "bib_duplicate_key",
					severity: "important",
					message: `Duplicate bib key "${key}" (first seen at line ${firstLine}).`,
					locator: { source: "bib", path: bibPath, line: entryLine },
					key,
				});
			} else {
				seen.set(key, entryLine);
			}
		}
		if (key.length > 0 && REFERENCE_KEY_PATTERN.test(key)) {
			const missingFields: string[] = [];
			if (!fields.title || fields.title.trim().length === 0) missingFields.push("title");
			if (!fields.author && !fields.editor) missingFields.push("author");
			if (!fields.year && !fields.date) missingFields.push("year");
			for (const field of missingFields) {
				missingFieldCount += 1;
				incompleteEntries.add(entries.length);
				pushFinding(findings, {
					code: "bib_missing_field",
					severity: "reminder",
					message: `Bib entry ${key} is missing field "${field}" (line ${entryLine}).`,
					locator: { source: "bib", path: bibPath, line: entryLine },
					key,
					field,
				});
			}
		}
		if (key.length > 0) {
			entries.push({ key, entryType, fields, line: entryLine });
		}
		cursor = end + 1;
	}
	return {
		entries,
		findings,
		duplicateKeyCount,
		invalidKeyCount,
		malformedEntryCount,
		missingFieldCount,
		incompleteEntryCount: incompleteEntries.size,
		bibPath,
	};
}

function stripTexComments(content: string): string {
	const chars = [...content];
	let index = 0;
	while (index < chars.length) {
		const ch = chars[index];
		if (ch === "\\") {
			index += 2;
			continue;
		}
		if (ch === "%") {
			while (index < chars.length && chars[index] !== "\n") {
				chars[index] = " ";
				index += 1;
			}
			continue;
		}
		index += 1;
	}
	return chars.join("");
}

interface TexCitationOccurrence {
	readonly key: string;
	readonly line: number;
	readonly column: number;
	readonly command: string;
}

function parseTexCitations(
	content: string,
	texPath: string,
	bibKeys: ReadonlySet<string>,
	findings: CitationFinding[],
): {
	readonly citations: readonly TexCitationOccurrence[];
	readonly nociteAll: boolean;
	readonly duplicateCitationCount: number;
} {
	const cleaned = stripTexComments(content);
	const citations: TexCitationOccurrence[] = [];
	let nociteAll = false;
	let duplicateCitationCount = 0;
	let index = 0;
	while (index < cleaned.length) {
		if (cleaned[index] !== "\\") {
			index += 1;
			continue;
		}
		const cmdStart = index + 1;
		let cmdEnd = cmdStart;
		while (cmdEnd < cleaned.length && /[A-Za-z]/.test(cleaned[cmdEnd])) cmdEnd += 1;
		const command = cleaned.slice(cmdStart, cmdEnd);
		const lower = command.toLowerCase();
		if (!TEX_CITE_COMMANDS.has(lower)) {
			index = cmdEnd > cmdStart ? cmdEnd : index + 1;
			continue;
		}
		const cmdLine = lineAtOffset(cleaned, index);
		const cmdColumn = columnAtOffset(cleaned, index);
		let cursor = cmdEnd;
		if (cleaned[cursor] === "*") cursor += 1;
		while (cursor < cleaned.length && /\s/.test(cleaned[cursor])) cursor += 1;
		// Up to two optional [...] arguments (with nested braces allowed).
		let optionalCount = 0;
		while (cleaned[cursor] === "[" && optionalCount < 2) {
			let depth = 1;
			cursor += 1;
			while (cursor < cleaned.length && depth > 0) {
				const ch = cleaned[cursor];
				if (ch === "\\") {
					cursor += 2;
					continue;
				}
				if (ch === "{") depth += 0; // braces inside optional args do not affect bracket depth
				if (ch === "[") depth += 1;
				else if (ch === "]") depth -= 1;
				cursor += 1;
			}
			if (depth !== 0) {
				pushFinding(findings, {
					code: "tex_malformed_citation",
					severity: "important",
					message: `\\${command} has an unclosed optional argument (line ${cmdLine}).`,
					locator: { source: "tex", path: texPath, line: cmdLine, column: cmdColumn },
				});
				cursor = cleaned.length;
				break;
			}
			optionalCount += 1;
			while (cursor < cleaned.length && /\s/.test(cleaned[cursor])) cursor += 1;
		}
		while (cursor < cleaned.length && /\s/.test(cleaned[cursor])) cursor += 1;
		if (cleaned[cursor] !== "{") {
			pushFinding(findings, {
				code: "tex_malformed_citation",
				severity: "important",
				message: `\\${command} is missing its {keys} argument (line ${cmdLine}).`,
				locator: { source: "tex", path: texPath, line: cmdLine, column: cmdColumn },
			});
			index = Math.max(cursor, cmdEnd);
			continue;
		}
		const open = cursor;
		let depth = 1;
		cursor += 1;
		while (cursor < cleaned.length && depth > 0) {
			const ch = cleaned[cursor];
			if (ch === "\\") {
				cursor += 2;
				continue;
			}
			if (ch === "{") depth += 1;
			else if (ch === "}") depth -= 1;
			if (depth === 0) break;
			cursor += 1;
		}
		if (depth !== 0) {
			pushFinding(findings, {
				code: "tex_malformed_citation",
				severity: "important",
				message: `\\${command} has an unclosed {keys} argument (line ${cmdLine}).`,
				locator: { source: "tex", path: texPath, line: cmdLine, column: cmdColumn },
			});
			index = cleaned.length;
			continue;
		}
		const keyText = cleaned.slice(open + 1, cursor);
		const keyOffsetBase = open + 1;
		const rawKeys = keyText.split(",");
		if (rawKeys.every((item) => item.trim().length === 0)) {
			pushFinding(findings, {
				code: "tex_malformed_citation",
				severity: "important",
				message: `\\${command} has an empty key list (line ${cmdLine}).`,
				locator: { source: "tex", path: texPath, line: cmdLine, column: cmdColumn },
			});
		}
		const seenInCommand = new Set<string>();
		let searchOffset = 0;
		for (const rawKey of rawKeys) {
			const key = rawKey.trim();
			const keyPos = keyText.indexOf(key, searchOffset);
			const absolutePos = keyPos >= 0 ? keyOffsetBase + keyPos : open + 1;
			if (keyPos >= 0) searchOffset = keyPos + key.length;
			if (key.length === 0) {
				pushFinding(findings, {
					code: "tex_malformed_citation",
					severity: "reminder",
					message: `\\${command} contains an empty citation key (line ${cmdLine}).`,
					locator: { source: "tex", path: texPath, line: cmdLine, column: cmdColumn },
				});
				continue;
			}
			if (lower === "nocite" && key === "*") {
				nociteAll = true;
				continue;
			}
			const line = lineAtOffset(cleaned, absolutePos);
			const column = columnAtOffset(cleaned, absolutePos);
			if (seenInCommand.has(key)) {
				duplicateCitationCount += 1;
				pushFinding(findings, {
					code: "tex_duplicate_citation",
					severity: "reminder",
					message: `\\${command} repeats citation key "${key}" (line ${line}).`,
					locator: { source: "tex", path: texPath, line, column },
					key,
				});
			} else {
				seenInCommand.add(key);
			}
			citations.push({ key, line, column, command });
			if (!bibKeys.has(key)) {
				pushFinding(findings, {
					code: "tex_missing_citation",
					severity: "important",
					message: `TeX citation key "${key}" is not present in ref.bib (line ${line}).`,
					locator: { source: "tex", path: texPath, line, column },
					key,
				});
			}
		}
		index = cursor + 1;
	}
	return { citations, nociteAll, duplicateCitationCount };
}

interface InlineCitationOccurrence {
	readonly key: string;
	readonly line: number;
	readonly column: number;
}

function parseInlineCitations(
	content: string,
	inlinePath: string,
	bibKeys: ReadonlySet<string>,
	findings: CitationFinding[],
): {
	readonly citations: readonly InlineCitationOccurrence[];
	readonly duplicateCitationCount: number;
} {
	const citations: InlineCitationOccurrence[] = [];
	let duplicateCitationCount = 0;
	const lines = content.split("\n");
	let fence = false;
	for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
		const line = lines[lineIndex];
		const trimmed = line.trim();
		if (trimmed.startsWith("```")) {
			fence = !fence;
			continue;
		}
		if (fence) continue;
		const pattern = /\[([^\]\n]*@[^\]\n]*)\]/g;
		let match: RegExpExecArray | null = pattern.exec(line);
		while (match !== null) {
			const inner = match[1];
			const innerStart = match.index + 1;
			const keys: { key: string; column: number }[] = [];
			const keyPattern = /@([A-Za-z0-9][A-Za-z0-9._:-]*)/g;
			let keyMatch: RegExpExecArray | null = keyPattern.exec(inner);
			while (keyMatch !== null) {
				keys.push({ key: keyMatch[1], column: innerStart + keyMatch.index + 1 });
				keyMatch = keyPattern.exec(inner);
			}
			if (keys.length === 0) {
				pushFinding(findings, {
					code: "inline_malformed_citation",
					severity: "reminder",
					message: `Inline citation bracket contains no valid key (line ${lineIndex + 1}).`,
					locator: { source: "inline", path: inlinePath, line: lineIndex + 1, column: innerStart + 1 },
				});
				continue;
			}
			const seenInBracket = new Set<string>();
			for (const item of keys) {
				if (seenInBracket.has(item.key)) {
					duplicateCitationCount += 1;
					pushFinding(findings, {
						code: "inline_duplicate_citation",
						severity: "reminder",
						message: `Inline citation repeats key "${item.key}" (line ${lineIndex + 1}).`,
						locator: { source: "inline", path: inlinePath, line: lineIndex + 1, column: item.column },
						key: item.key,
					});
				} else {
					seenInBracket.add(item.key);
				}
				citations.push({ key: item.key, line: lineIndex + 1, column: item.column });
				if (!bibKeys.has(item.key)) {
					pushFinding(findings, {
						code: "inline_missing_citation",
						severity: "important",
						message: `Inline citation key "${item.key}" is not present in ref.bib (line ${lineIndex + 1}).`,
						locator: { source: "inline", path: inlinePath, line: lineIndex + 1, column: item.column },
						key: item.key,
					});
				}
			}
			match = pattern.exec(line);
		}
	}
	return { citations, duplicateCitationCount };
}

export function auditCitationsContent(input: {
	readonly bibPath: string;
	readonly bibContent: string;
	readonly texSources: readonly { readonly path: string; readonly content: string }[];
	readonly inlineSources: readonly { readonly path: string; readonly content: string }[];
}): {
	readonly findings: readonly CitationFinding[];
	readonly uncovered: readonly string[];
	readonly warnings: readonly string[];
	readonly summary: CitationAuditSummary;
} {
	const findings: CitationFinding[] = [];
	const bib = auditBibContent(input.bibContent, input.bibPath);
	for (const finding of bib.findings) pushFinding(findings, finding);
	const bibKeys = new Set(bib.entries.map((entry) => entry.key));
	const cited = new Set<string>();
	let texCitationCount = 0;
	let inlineCitationCount = 0;
	let duplicateCitationCount = 0;
	let nociteAll = false;
	const texProvided = input.texSources.length > 0;
	for (const source of input.texSources) {
		const parsed = parseTexCitations(source.content, source.path, bibKeys, findings);
		texCitationCount += parsed.citations.length;
		duplicateCitationCount += parsed.duplicateCitationCount;
		if (parsed.nociteAll) nociteAll = true;
		for (const citation of parsed.citations) cited.add(citation.key);
	}
	const inlineProvided = input.inlineSources.length > 0;
	for (const source of input.inlineSources) {
		const parsed = parseInlineCitations(source.content, source.path, bibKeys, findings);
		inlineCitationCount += parsed.citations.length;
		duplicateCitationCount += parsed.duplicateCitationCount;
		for (const citation of parsed.citations) cited.add(citation.key);
	}
	let unusedEntryCount = 0;
	if ((texProvided || inlineProvided) && !nociteAll) {
		const seenUnused = new Set<string>();
		for (const entry of bib.entries) {
			if (cited.has(entry.key) || seenUnused.has(entry.key)) continue;
			seenUnused.add(entry.key);
			unusedEntryCount += 1;
			pushFinding(findings, {
				code: "bib_unused_entry",
				severity: "info",
				message: `Bib entry ${entry.key} is never cited (line ${entry.line}).`,
				locator: { source: "bib", path: input.bibPath, line: entry.line },
				key: entry.key,
			});
		}
	}
	const missingCitationCount = findings.filter(
		(finding) => finding.code === "tex_missing_citation" || finding.code === "inline_missing_citation",
	).length;
	const warnings: string[] = [
		"offline deterministic citation audit only; no network/live metadata verification was performed (live verification BLOCKED)",
	];
	if (input.texSources.length === 0) warnings.push("no tex sources provided/found; tex citation checks skipped");
	if (input.inlineSources.length === 0)
		warnings.push("no inline markdown sources provided/found; inline citation checks skipped");
	if (bib.entries.length === 0) warnings.push("ref.bib contains no parseable entries");
	const uncovered: string[] = [
		"semantic: reference metadata accuracy (authors/title/year/venue), version alignment and retraction status require offline snapshots or reviewer judgment; no live verification was performed",
		"semantic: claim-source applicability to original text and current study conditions requires reviewer judgment; citation audit does not prove physical correctness or phase acceptance",
	];
	const summary: CitationAuditSummary = {
		entryCount: bib.entries.length,
		uniqueKeyCount: bibKeys.size,
		duplicateKeyCount: bib.duplicateKeyCount,
		invalidKeyCount: bib.invalidKeyCount,
		malformedEntryCount: bib.malformedEntryCount,
		missingFieldCount: bib.missingFieldCount,
		incompleteEntryCount: bib.incompleteEntryCount,
		texCitationCount,
		inlineCitationCount,
		missingCitationCount,
		duplicateCitationCount,
		unusedEntryCount,
		nociteAll,
		texProvided,
		inlineProvided,
	};
	return { findings, uncovered, warnings, summary };
}

function isPlainRecordSafe(value: unknown): boolean {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function listTexOrMarkdownSources(
	paths: StoragePaths,
	relativeDir: string,
	extension: ".tex" | ".md",
): readonly string[] {
	const entries = listSafeProjectDirectory(paths, relativeDir, { maxEntries: 200 });
	const out: string[] = [];
	for (const entry of entries) {
		if (!entry.name.endsWith(extension)) continue;
		if (entry.kind === "symlink") {
			throw new WorkflowOperationError(
				"PATH_DENIED",
				`citation source must not be a symlink: ${entry.relativePath}`,
			);
		}
		if (entry.kind === "file") out.push(entry.relativePath);
	}
	return out;
}

function collectSources(input: {
	readonly paths: StoragePaths;
	readonly payload: PlainRecord;
	readonly phaseDirRelative?: string;
}): {
	readonly bibPath: string;
	readonly bibContent: string;
	readonly texSources: readonly { readonly path: string; readonly content: string }[];
	readonly inlineSources: readonly { readonly path: string; readonly content: string }[];
} {
	const { paths, payload } = input;
	let explicitPath: string | undefined;
	if (payload.path !== undefined) {
		if (typeof payload.path !== "string" || payload.path.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "path must be a non-empty project-relative path", {
				field: "path",
			});
		}
		safeResolveProjectPath(paths, payload.path, { allowMissing: false });
		explicitPath = payload.path;
	}
	let bibPath = "references/ref.bib";
	if (explicitPath?.endsWith(".bib")) bibPath = explicitPath;
	const bibRead = readSafeProjectText(paths, bibPath, {
		maxBytes: CITATION_AUDIT_LIMITS.maxBibBytes,
		allowMissing: false,
	});
	const bibContent = bibRead.content ?? "";

	const texPaths: string[] = [];
	const inlinePaths: string[] = [];
	if (explicitPath?.endsWith(".tex")) texPaths.push(explicitPath);
	else if (explicitPath?.endsWith(".md")) inlinePaths.push(explicitPath);
	if (texPaths.length === 0) {
		texPaths.push(
			...listTexOrMarkdownSources(paths, "project", ".tex").slice(0, CITATION_AUDIT_LIMITS.maxSourceFiles),
		);
		if (input.phaseDirRelative !== undefined) {
			texPaths.push(
				...listTexOrMarkdownSources(paths, `${input.phaseDirRelative}/work`, ".tex").slice(
					0,
					CITATION_AUDIT_LIMITS.maxSourceFiles,
				),
			);
		} else {
			for (const phase of listPhaseRelativeDirectories(paths)) {
				texPaths.push(
					...listTexOrMarkdownSources(paths, `${phase.relativePath}/work`, ".tex").slice(
						0,
						CITATION_AUDIT_LIMITS.maxSourceFiles,
					),
				);
			}
		}
	}
	if (
		inlinePaths.length === 0 &&
		(explicitPath === undefined || explicitPath.endsWith(".tex") || explicitPath.endsWith(".bib"))
	) {
		inlinePaths.push(
			...listTexOrMarkdownSources(paths, "project", ".md").slice(0, CITATION_AUDIT_LIMITS.maxSourceFiles),
		);
		if (input.phaseDirRelative !== undefined) {
			inlinePaths.push(
				...listTexOrMarkdownSources(paths, `${input.phaseDirRelative}/work`, ".md").slice(
					0,
					CITATION_AUDIT_LIMITS.maxSourceFiles,
				),
			);
		} else {
			for (const phase of listPhaseRelativeDirectories(paths)) {
				inlinePaths.push(
					...listTexOrMarkdownSources(paths, `${phase.relativePath}/work`, ".md").slice(
						0,
						CITATION_AUDIT_LIMITS.maxSourceFiles,
					),
				);
			}
		}
	}
	const uniqueTex = [...new Set(texPaths)].slice(0, CITATION_AUDIT_LIMITS.maxSourceFiles);
	const uniqueInline = [...new Set(inlinePaths)].slice(0, CITATION_AUDIT_LIMITS.maxSourceFiles);
	const texSources = uniqueTex.map((sourcePath) => ({
		path: sourcePath,
		content:
			readSafeProjectText(paths, sourcePath, {
				maxBytes: CITATION_AUDIT_LIMITS.maxSourceBytes,
				allowMissing: false,
			}).content ?? "",
	}));
	const inlineSources = uniqueInline.map((sourcePath) => ({
		path: sourcePath,
		content:
			readSafeProjectText(paths, sourcePath, {
				maxBytes: CITATION_AUDIT_LIMITS.maxSourceBytes,
				allowMissing: false,
			}).content ?? "",
	}));
	return { bibPath, bibContent, texSources, inlineSources };
}

function resolveAuditTarget(input: {
	readonly paths: StoragePaths;
	readonly statePhaseIds: ReadonlySet<string>;
	readonly payload: PlainRecord;
}): {
	readonly phaseId?: string;
	readonly phaseDirRelative?: string;
	readonly targetPath: string;
	readonly writeReport: boolean;
} {
	if (input.payload.phaseId !== undefined) {
		if (typeof input.payload.phaseId !== "string" || input.payload.phaseId.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "phaseId must be a non-empty string", { field: "phaseId" });
		}
		validatePhaseId(input.payload.phaseId);
		if (!input.statePhaseIds.has(input.payload.phaseId)) {
			throw new WorkflowOperationError("NOT_FOUND", `phase not found in state: ${input.payload.phaseId}`, {
				phaseId: input.payload.phaseId,
			});
		}
		const dir = findPhaseDirectory(input.paths, input.payload.phaseId);
		if (!dir) {
			throw new WorkflowOperationError("NOT_FOUND", `phase directory not found: ${input.payload.phaseId}`, {
				phaseId: input.payload.phaseId,
			});
		}
		const reportFlag = input.payload.report;
		const mode = typeof input.payload.mode === "string" ? input.payload.mode : undefined;
		const writeReport = reportFlag !== false && mode !== "preview" && mode !== "dry_run" && mode !== "read_only";
		return {
			phaseId: input.payload.phaseId,
			phaseDirRelative: dir.relativePath,
			targetPath: `${dir.relativePath}/records/citation-audit.json`,
			writeReport,
		};
	}
	const reportFlag = input.payload.report;
	const mode = typeof input.payload.mode === "string" ? input.payload.mode : undefined;
	const writeReport = reportFlag !== false && mode !== "preview" && mode !== "dry_run" && mode !== "read_only";
	return { targetPath: CITATION_AUDIT_PROJECT_PATH, writeReport };
}

interface CitationAuditBaseline {
	readonly report: CitationAuditReport;
	readonly content: string;
	readonly targetPath: string;
	readonly changed: boolean;
	readonly exists: boolean;
	readonly writeReport: boolean;
	readonly baseStateHash: string;
	readonly previewDigest: string;
	readonly summary: string;
	readonly warnings: readonly string[];
	readonly phaseId?: string;
}

function computeBaseline(input: {
	readonly paths: StoragePaths;
	readonly payload: PlainRecord;
	readonly clock: ClockPort;
}): CitationAuditBaseline {
	const loaded = loadStateOrThrow(input.paths);
	const statePhaseIds = new Set(loaded.state.workflow.nodes.map((node) => node.id));
	const target = resolveAuditTarget({ paths: input.paths, statePhaseIds, payload: input.payload });
	const sources = collectSources({
		paths: input.paths,
		payload: input.payload,
		...(target.phaseDirRelative !== undefined ? { phaseDirRelative: target.phaseDirRelative } : {}),
	});
	const audited = auditCitationsContent({
		bibPath: sources.bibPath,
		bibContent: sources.bibContent,
		texSources: sources.texSources,
		inlineSources: sources.inlineSources,
	});
	const inputs = {
		bibPath: sources.bibPath,
		bibHash: `sha256:${sha256Hex(sources.bibContent)}`,
		texPaths: sources.texSources.map((source) => ({
			path: source.path,
			hash: `sha256:${sha256Hex(source.content)}`,
		})),
		inlinePaths: sources.inlineSources.map((source) => ({
			path: source.path,
			hash: `sha256:${sha256Hex(source.content)}`,
		})),
	};
	const unsigned = {
		schemaVersion: CITATION_AUDIT_SCHEMA_VERSION,
		kind: CITATION_AUDIT_KIND,
		advisory: true as const,
		acceptance: false as const,
		offlineOnly: true as const,
		liveVerified: false as const,
		...(target.phaseId !== undefined ? { phaseId: target.phaseId } : {}),
		generatedAt: loaded.state.updatedAt,
		reviewedStateHash: loaded.stateHash,
		inputs,
		summary: audited.summary,
		findings: audited.findings,
		uncovered: audited.uncovered,
		warnings: audited.warnings,
	};
	const report = withReportHash(unsigned) as unknown as CitationAuditReport;
	const content = `${JSON.stringify(report, null, 2)}\n`;
	if (Buffer.byteLength(content, "utf8") > CITATION_AUDIT_LIMITS.maxReportBytes) {
		throw new WorkflowOperationError("INVALID_INPUT", "citation audit report exceeds the maximum supported size", {
			maxBytes: CITATION_AUDIT_LIMITS.maxReportBytes,
		});
	}
	const warnings = [...audited.warnings];
	let changed = true;
	let exists = false;
	if (target.writeReport) {
		safeResolveProjectPath(input.paths, target.targetPath, { allowMissing: true });
		const existing = parseStoredReportFile(input.paths, target.targetPath, {
			kind: CITATION_AUDIT_KIND,
			schemaVersion: CITATION_AUDIT_SCHEMA_VERSION,
			maxBytes: CITATION_AUDIT_LIMITS.maxReportBytes,
		});
		exists = existing.exists;
		if (existing.exists) {
			if (!existing.validation || !existing.validation.valid || !existing.validation.report) {
				throw new WorkflowOperationError(
					"CONFLICT",
					`existing citation audit report failed integrity/tamper check (${existing.validation?.errors.join("; ") ?? "invalid"}); refusing silent overwrite`,
					{ path: target.targetPath, errors: existing.validation?.errors ?? [] },
				);
			}
			changed =
				canonicalJson(unsignedReport(existing.validation.report)) !==
				canonicalJson(unsignedReport(report as unknown as PlainRecord));
			if (!changed) warnings.push(`${target.targetPath} content is unchanged`);
		}
	}
	const previewDigest = computeDigest({
		op: "literature.citation_audit.preview-v1",
		baseStateHash: loaded.stateHash,
		targetPath: target.targetPath,
		writeReport: target.writeReport,
		reportHash: report.reportHash,
		changed: target.writeReport ? changed : false,
	});
	const summary = target.writeReport
		? `${changed ? (exists ? "update" : "create") : "unchanged"} citation audit ${target.targetPath}: ${audited.summary.entryCount} bib entries, ${audited.findings.length} finding(s), ${audited.uncovered.length} uncovered`
		: `citation audit (report not written): ${audited.summary.entryCount} bib entries, ${audited.findings.length} finding(s)`;
	return {
		report,
		content,
		targetPath: target.targetPath,
		changed: target.writeReport ? changed : false,
		exists,
		writeReport: target.writeReport,
		baseStateHash: loaded.stateHash,
		previewDigest,
		summary,
		warnings,
		...(target.phaseId !== undefined ? { phaseId: target.phaseId } : {}),
	};
}

export interface PreparedCitationAudit {
	readonly action: "citation_audit";
	readonly previewDigest: string;
	readonly baseStateHash: string;
	readonly summary: string;
	readonly apply: (confirm: ConfirmBinding) => Promise<WorkflowResult<unknown>>;
}

export function prepareCitationAudit(input: {
	readonly paths: StoragePaths;
	readonly payload: PlainRecord;
	readonly clock: ClockPort;
}): PreparedCitationAudit {
	const baseline = computeBaseline(input);
	return {
		action: "citation_audit",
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
					return fail("CONFLICT", "confirmation previewDigest does not match current citation audit preview", {
						currentPreviewDigest: fresh.previewDigest,
					});
				}
				const common = {
					action: "citation_audit",
					reportPath: fresh.targetPath,
					reportHash: fresh.report.reportHash,
					...(fresh.phaseId !== undefined ? { phaseId: fresh.phaseId } : {}),
					summary: fresh.report.summary,
					findings: fresh.report.findings,
					issues: fresh.report.findings,
					uncovered: fresh.report.uncovered,
					inputs: fresh.report.inputs,
					offlineOnly: true,
					liveVerified: false,
					advisory: true,
					acceptance: false,
					readBackOk: true,
					report: fresh.report,
					warnings: fresh.warnings,
				};
				if (!fresh.writeReport) {
					return okRead(
						{ ...common, changed: false, reportWritten: false },
						fresh.warnings.length > 0 ? fresh.warnings : undefined,
					);
				}
				if (!fresh.changed) {
					const warnings = [...fresh.warnings, "citation audit report content is unchanged"];
					return okRead({ ...common, changed: false, reportWritten: true, warnings }, warnings);
				}
				const write = await writeContentFileTransaction({
					paths: input.paths,
					relativePath: fresh.targetPath,
					content: fresh.content,
					clock: input.clock,
					op: "literature.citation_audit",
					validateReadback: (content) => {
						let parsed: unknown;
						try {
							parsed = JSON.parse(content);
						} catch {
							throw new WorkflowOperationError("IO_FAILED", "citation audit readback is not valid JSON", {
								path: fresh.targetPath,
							});
						}
						const validation = validateStoredReport(parsed, {
							kind: CITATION_AUDIT_KIND,
							schemaVersion: CITATION_AUDIT_SCHEMA_VERSION,
						});
						if (!validation.valid) {
							throw new WorkflowOperationError("IO_FAILED", "citation audit readback failed integrity check", {
								path: fresh.targetPath,
								errors: validation.errors,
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
						...common,
						changed: write.data.changed,
						reportWritten: true,
						...(write.data.backupRef !== undefined ? { backupRef: write.data.backupRef } : {}),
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

export interface CitationAuditSummaryView {
	readonly path: string;
	readonly phaseId?: string;
	readonly valid: boolean;
	readonly tamperDetected: boolean;
	readonly errors: readonly string[];
	readonly stale: boolean;
	readonly staleReasons: readonly string[];
	readonly reportHash: string | null;
	readonly storedReportHash: string | null;
	readonly findingsCount: number | null;
	readonly uncoveredCount: number | null;
	readonly summary: unknown;
	readonly reviewedStateHash: string | null;
	readonly bibHash: string | null;
	readonly generatedAt: string | null;
}

function summarizeStoredCitationReport(
	paths: StoragePaths,
	reportPath: string,
	currentStateHash: string | null,
	currentBibHash: string | null,
): CitationAuditSummaryView {
	try {
		const parsedFile = parseStoredReportFile(paths, reportPath, {
			kind: CITATION_AUDIT_KIND,
			schemaVersion: CITATION_AUDIT_SCHEMA_VERSION,
			maxBytes: CITATION_AUDIT_LIMITS.maxReportBytes,
		});
		if (!parsedFile.exists || !isPlainRecordSafe(parsedFile.raw)) {
			return {
				path: reportPath,
				valid: false,
				tamperDetected: false,
				errors: ["report file missing or unreadable"],
				stale: false,
				staleReasons: [],
				reportHash: null,
				storedReportHash: null,
				findingsCount: null,
				uncoveredCount: null,
				summary: null,
				reviewedStateHash: null,
				bibHash: null,
				generatedAt: null,
			};
		}
		const raw = parsedFile.raw as PlainRecord;
		const validation = parsedFile.validation;
		const valid = validation?.valid === true;
		const reviewedStateHash = typeof raw.reviewedStateHash === "string" ? raw.reviewedStateHash : null;
		const inputs = isPlainRecord(raw.inputs) ? raw.inputs : {};
		const bibHash = typeof inputs.bibHash === "string" ? inputs.bibHash : null;
		const staleReasons: string[] = [];
		if (valid && currentStateHash !== null && reviewedStateHash !== null && currentStateHash !== reviewedStateHash) {
			staleReasons.push("state changed since report was generated");
		}
		if (valid && currentBibHash !== null && bibHash !== null && currentBibHash !== bibHash) {
			staleReasons.push("references/ref.bib changed since audit was generated");
		}
		if (valid) {
			for (const field of ["texPaths", "inlinePaths"] as const) {
				const sourceList = Array.isArray(inputs[field]) ? (inputs[field] as unknown[]) : [];
				for (const source of sourceList) {
					if (!isPlainRecordSafe(source)) continue;
					const item = source as Record<string, unknown>;
					if (typeof item.path !== "string" || typeof item.hash !== "string") continue;
					try {
						const current = readSafeProjectText(paths, item.path, {
							maxBytes: CITATION_AUDIT_LIMITS.maxSourceBytes,
							allowMissing: true,
						});
						if (current.content === null) {
							staleReasons.push(`${item.path} is missing since audit was generated`);
						} else if (`sha256:${sha256Hex(current.content)}` !== item.hash) {
							staleReasons.push(`${item.path} changed since audit was generated`);
						}
					} catch {
						staleReasons.push(`${item.path} is unreadable since audit was generated`);
					}
				}
			}
		}
		const phaseId = typeof raw.phaseId === "string" ? raw.phaseId : undefined;
		const storedReportHash = typeof raw.reportHash === "string" ? raw.reportHash : null;
		return {
			path: reportPath,
			...(phaseId !== undefined ? { phaseId } : {}),
			valid,
			tamperDetected: validation?.tamperDetected === true,
			errors: validation?.errors ?? ["report validation failed"],
			stale: staleReasons.length > 0,
			staleReasons,
			reportHash: valid ? storedReportHash : null,
			storedReportHash,
			findingsCount: Array.isArray(raw.findings) ? raw.findings.length : null,
			uncoveredCount: Array.isArray(raw.uncovered) ? raw.uncovered.length : null,
			summary: raw.summary ?? null,
			reviewedStateHash,
			bibHash,
			generatedAt: typeof raw.generatedAt === "string" ? raw.generatedAt : null,
		};
	} catch (error) {
		return {
			path: reportPath,
			valid: false,
			tamperDetected: false,
			errors: [error instanceof Error ? error.message : String(error)],
			stale: false,
			staleReasons: [],
			reportHash: null,
			storedReportHash: null,
			findingsCount: null,
			uncoveredCount: null,
			summary: null,
			reviewedStateHash: null,
			bibHash: null,
			generatedAt: null,
		};
	}
}

export function readCitationAuditSummaries(
	paths: StoragePaths,
	currentStateHash: string | null,
): readonly CitationAuditSummaryView[] {
	let currentBibHash: string | null = null;
	try {
		const bib = readSafeProjectText(paths, "references/ref.bib", {
			maxBytes: CITATION_AUDIT_LIMITS.maxBibBytes,
			allowMissing: true,
		});
		if (bib.content !== null) currentBibHash = `sha256:${sha256Hex(bib.content)}`;
	} catch {
		currentBibHash = null;
	}
	const targets: string[] = [];
	const addIfExists = (relativePath: string): void => {
		try {
			if (safeResolveProjectPath(paths, relativePath, { allowMissing: true }).exists) targets.push(relativePath);
		} catch {
			// invalid path skipped here; explicit audit/read surfaces the error
		}
	};
	addIfExists(CITATION_AUDIT_PROJECT_PATH);
	for (const phase of listPhaseRelativeDirectories(paths)) {
		addIfExists(`${phase.relativePath}/records/citation-audit.json`);
	}
	const summaries = targets.map((target) =>
		summarizeStoredCitationReport(paths, target, currentStateHash, currentBibHash),
	);
	summaries.sort((a, b) => a.path.localeCompare(b.path));
	return summaries;
}
