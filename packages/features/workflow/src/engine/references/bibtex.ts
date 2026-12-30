// Offline BibTeX parsing, canonical comparison and rendering shared by both import paths.
import { WorkflowOperationError } from "../contracts/ports.ts";
import { findMatchingBrace, findMatchingParen, splitTopLevelFields } from "../literature/bibtex-fields.ts";
import { canonicalJson, sha256Hex } from "../storage/index.ts";
import {
	INDEX_MANAGED_END,
	INDEX_MANAGED_START,
	type NormalizedMetadata,
	normalizeWhitespace,
	REFERENCE_KEY_PATTERN,
	REFERENCE_LIBRARY_DIR,
	REFERENCE_LIBRARY_INDEX_PATH,
	REFERENCE_LIBRARY_SCHEMA_VERSION,
	type ReferenceEntryType,
	stripArxivUrl,
	stripDoiPrefix,
} from "./metadata.ts";

const FIELD_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;

const BIB_DIRECTIVES = new Set(["comment", "preamble", "string"]);

export interface ReferenceBibEntry {
	readonly key: string;
	readonly entryType: string;
	readonly raw: string;
	readonly fields: Readonly<Record<string, string>>;
}

export interface ParsedBibEntry extends ReferenceBibEntry {
	readonly start: number;
	readonly end: number;
}

function normalizeBibValue(value: string): string {
	let trimmed = value.trim();
	if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
		trimmed = trimmed.slice(1, -1);
	}
	return normalizeWhitespace(trimmed.replace(/\\([{}])/g, "$1").replace(/\\\\/g, "\\"));
}

export function parseBibWithOffsets(
	content: string,
	mode: "library" | "batch",
): {
	readonly entries: readonly ParsedBibEntry[];
	readonly errors: readonly string[];
} {
	const entries: ParsedBibEntry[] = [];
	const errors: string[] = [];
	const seenKeys = new Set<string>();
	let cursor = 0;
	while (cursor < content.length) {
		const at = content.indexOf("@", cursor);
		if (at < 0) break;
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
				errors.push(`entry @${entryType} at offset ${at} is missing an opening brace`);
			}
			cursor = at + 1;
			continue;
		}
		// Keep literal quote characters in the library reader. The batch reader
		// also protects delimiters inside quoted strings before replacing spans.
		const match = openChar === "{" ? findMatchingBrace : findMatchingParen;
		const end = match(content, index, mode === "batch");
		if (end < 0) {
			errors.push(`entry @${entryType} at offset ${at} is not closed`);
			cursor = content.length;
			break;
		}
		if (BIB_DIRECTIVES.has(entryType)) {
			cursor = end + 1;
			continue;
		}
		const raw = content.slice(at, end + 1);
		const bodyText = content.slice(index + 1, end);
		const comma = bodyText.indexOf(",");
		const key = (comma < 0 ? bodyText : bodyText.slice(0, comma)).trim();
		if (!REFERENCE_KEY_PATTERN.test(key)) {
			errors.push(`invalid BibTeX key: ${key.slice(0, 80)}`);
		} else if (seenKeys.has(key)) {
			errors.push(`duplicate BibTeX key: ${key}`);
		} else {
			seenKeys.add(key);
		}
		const fields: Record<string, string> = {};
		if (comma >= 0) {
			const rest = bodyText.slice(comma + 1);
			for (const part of splitTopLevelFields(rest)) {
				const piece = part.trim();
				if (piece.length === 0) continue;
				const eq = piece.indexOf("=");
				if (eq <= 0) {
					errors.push(`malformed field in entry ${key || "(missing key)"}`);
					continue;
				}
				const name = piece.slice(0, eq).trim().toLowerCase();
				if (!FIELD_NAME_PATTERN.test(name)) {
					errors.push(`invalid field name in entry ${key || "(missing key)"}`);
					continue;
				}
				fields[name] = normalizeBibValue(piece.slice(eq + 1));
			}
		}
		if (key.length > 0) entries.push({ key, entryType, raw, fields, start: at, end: end + 1 });
		cursor = end + 1;
	}
	return { entries, errors };
}

function escapeBibValue(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/\{/g, "\\{").replace(/\}/g, "\\}");
}

function bibEntryTypeFor(type: ReferenceEntryType): string {
	if (type === "article") return "article";
	if (type === "book") return "book";
	return "misc";
}

function venueFieldNameFor(type: ReferenceEntryType): string {
	if (type === "article") return "journal";
	if (type === "book") return "publisher";
	return "howpublished";
}

export function renderBibEntry(entry: NormalizedMetadata): string {
	const fields: [string, string][] = [
		["title", entry.title],
		["author", entry.authors.join(" and ")],
	];
	if (entry.year !== null) fields.push(["year", String(entry.year)]);
	if (entry.venue !== undefined) fields.push([venueFieldNameFor(entry.type), entry.venue]);
	if (entry.doi !== undefined) fields.push(["doi", entry.doi]);
	if (entry.arxiv !== undefined) {
		fields.push(["eprint", entry.arxiv]);
		fields.push(["archivePrefix", "arXiv"]);
	}
	if (entry.version !== undefined) fields.push(["version", entry.version]);
	if (entry.url !== undefined) fields.push(["url", entry.url]);
	if (entry.locator !== undefined) fields.push(["locator", entry.locator]);
	if (entry.refs.length > 0) fields.push(["keywords", entry.refs.join(", ")]);
	const lines = [`@${bibEntryTypeFor(entry.type)}{${entry.key},`];
	fields.forEach(([name, value], index) => {
		const comma = index === fields.length - 1 ? "" : ",";
		lines.push(`  ${name} = {${escapeBibValue(value)}}${comma}`);
	});
	lines.push("}");
	return lines.join("\n");
}

function typeFromBibEntryType(entryType: string): ReferenceEntryType {
	if (entryType === "article") return "article";
	if (entryType === "book") return "book";
	return "preprint";
}

export function metadataFromParsedBib(entry: ReferenceBibEntry): NormalizedMetadata {
	const fields = entry.fields;
	const type = typeFromBibEntryType(entry.entryType);
	const title = normalizeWhitespace(fields.title ?? "");
	const authorRaw = fields.author ?? fields.editor ?? "";
	const authors = authorRaw
		.split(/\s+and\s+/i)
		.map((item) => normalizeWhitespace(item))
		.filter((item) => item.length > 0);
	const yearRaw = normalizeWhitespace(fields.year ?? fields.date ?? "");
	const yearMatch = /^\d{4}$/.exec(yearRaw.slice(0, 4));
	const year = yearMatch ? Number(yearRaw.slice(0, 4)) : null;
	const venueRaw = fields.journal ?? fields.publisher ?? fields.howpublished ?? fields.booktitle ?? fields.venue;
	const venue = venueRaw !== undefined ? normalizeWhitespace(venueRaw) : undefined;
	const doiRaw = fields.doi !== undefined ? stripDoiPrefix(fields.doi) : undefined;
	const arxivRaw = fields.eprint ?? fields.arxiv;
	const arxiv = arxivRaw !== undefined ? stripArxivUrl(arxivRaw) : undefined;
	const versionRaw = fields.version;
	const version = versionRaw !== undefined && versionRaw.trim().length > 0 ? versionRaw.trim() : undefined;
	const url = fields.url !== undefined ? fields.url.trim() : undefined;
	const locatorRaw = fields.locator;
	const locator = locatorRaw !== undefined ? normalizeWhitespace(locatorRaw) : undefined;
	const keywordsRaw = fields.keywords ?? fields.refs;
	const refs =
		keywordsRaw !== undefined
			? keywordsRaw
					.split(/\s*,\s*/)
					.map((item) => item.trim())
					.filter((item) => item.length > 0)
			: [];
	return {
		key: entry.key,
		type,
		title,
		authors,
		year,
		...(venue !== undefined && venue.length > 0 ? { venue } : {}),
		...(doiRaw !== undefined && doiRaw.length > 0 ? { doi: doiRaw } : {}),
		...(arxiv !== undefined && arxiv.length > 0 ? { arxiv } : {}),
		...(version !== undefined ? { version } : {}),
		...(url !== undefined && url.length > 0 ? { url } : {}),
		...(locator !== undefined && locator.length > 0 ? { locator } : {}),
		refs,
	};
}

export function canonicalMetadata(metadata: NormalizedMetadata): Record<string, unknown> {
	return {
		key: metadata.key,
		type: metadata.type,
		title: normalizeWhitespace(metadata.title),
		authors: metadata.authors.map((author) => normalizeWhitespace(author)),
		year: metadata.year,
		venue: metadata.venue !== undefined ? normalizeWhitespace(metadata.venue) : null,
		doi: metadata.doi === undefined ? null : stripDoiPrefix(metadata.doi).toLowerCase(),
		arxiv: metadata.arxiv === undefined ? null : stripArxivUrl(metadata.arxiv).toLowerCase(),
		version: metadata.version !== undefined ? metadata.version.trim() : null,
		url: metadata.url !== undefined ? metadata.url.trim() : null,
		locator: metadata.locator !== undefined ? normalizeWhitespace(metadata.locator) : null,
		refs: metadata.refs.map((ref) => ref.trim()),
	};
}

export function compareMetadata(existing: NormalizedMetadata, incoming: NormalizedMetadata): readonly string[] {
	const left = canonicalMetadata(existing);
	const right = canonicalMetadata(incoming);
	const fields: string[] = [];
	for (const field of [
		"type",
		"title",
		"authors",
		"year",
		"venue",
		"doi",
		"arxiv",
		"version",
		"url",
		"locator",
		"refs",
	] as const) {
		if (canonicalJson(left[field]) !== canonicalJson(right[field])) fields.push(field);
	}
	return fields;
}

export function computeExistingEntryHash(
	metadata: NormalizedMetadata | null,
	main: string | null,
	notes: string | null,
): string {
	const payload = {
		schemaVersion: REFERENCE_LIBRARY_SCHEMA_VERSION,
		metadata: metadata !== null ? canonicalMetadata(metadata) : null,
		main: main ?? null,
		notes: notes ?? null,
	};
	return `sha256:${sha256Hex(canonicalJson(payload))}`;
}

export function entryMainPath(key: string): string {
	return `${REFERENCE_LIBRARY_DIR}/${key}/main.md`;
}

export function entryNotesPath(key: string): string {
	return `${REFERENCE_LIBRARY_DIR}/${key}/notes.md`;
}

export function defaultMainContent(entry: NormalizedMetadata): string {
	const lines = [
		`# ${entry.title}`,
		"",
		`- Key: \`${entry.key}\``,
		`- Type: ${entry.type}`,
		`- Authors: ${entry.authors.join(", ")}`,
		`- Year: ${entry.year ?? "unknown"}`,
	];
	if (entry.venue !== undefined) lines.push(`- Venue: ${entry.venue}`);
	if (entry.doi !== undefined) lines.push(`- DOI: ${entry.doi}`);
	if (entry.arxiv !== undefined) lines.push(`- arXiv: ${entry.arxiv}`);
	if (entry.version !== undefined) lines.push(`- Version: ${entry.version}`);
	if (entry.url !== undefined) lines.push(`- URL: ${entry.url}`);
	if (entry.locator !== undefined) lines.push(`- Locator: ${entry.locator}`);
	if (entry.refs.length > 0) lines.push(`- Refs: ${entry.refs.join(", ")}`);
	lines.push("", "Imported metadata only; no external content was downloaded.", "");
	return lines.join("\n");
}

export function renderIndexBlock(entries: readonly NormalizedMetadata[]): string {
	const sorted = [...entries].sort((a, b) => a.key.localeCompare(b.key));
	const lines = [INDEX_MANAGED_START, "# Reference Index", ""];
	if (sorted.length === 0) {
		lines.push("_No references imported._");
	} else {
		for (const entry of sorted) {
			const year = entry.year !== null ? ` (${entry.year})` : "";
			const authors = entry.authors.length > 0 ? ` — ${entry.authors.join(", ")}` : "";
			lines.push(
				`- \`${entry.key}\`: ${entry.title || entry.key}${year}${authors} — [main](<${entry.key}/main.md>) [notes](<${entry.key}/notes.md>)`,
			);
		}
	}
	lines.push(INDEX_MANAGED_END);
	return `${lines.join("\n")}\n`;
}

export function updateIndexContent(existing: string | null, block: string): string {
	if (existing === null || existing.trim().length === 0) return block;
	const startIndex = existing.indexOf(INDEX_MANAGED_START);
	const endIndex = existing.indexOf(INDEX_MANAGED_END);
	if (startIndex < 0 && endIndex < 0) {
		return `${existing.trimEnd()}\n\n${block}`;
	}
	if (startIndex < 0 || endIndex < 0 || endIndex < startIndex) {
		throw new WorkflowOperationError("CONFLICT", "index.md managed block markers are malformed", {
			path: REFERENCE_LIBRARY_INDEX_PATH,
		});
	}
	const secondStart = existing.indexOf(INDEX_MANAGED_START, startIndex + INDEX_MANAGED_START.length);
	const secondEnd = existing.indexOf(INDEX_MANAGED_END, endIndex + INDEX_MANAGED_END.length);
	if (secondStart >= 0 || secondEnd >= 0) {
		throw new WorkflowOperationError("CONFLICT", "index.md contains duplicate managed block markers", {
			path: REFERENCE_LIBRARY_INDEX_PATH,
		});
	}
	const before = existing.slice(0, startIndex);
	const after = existing.slice(endIndex + INDEX_MANAGED_END.length);
	return `${before}${block.trimEnd()}${after.startsWith("\n") ? "" : "\n"}${after}`;
}

export interface ExistingEntryFile {
	readonly exists: boolean;
	readonly content: string | null;
}

export interface ReferenceChange {
	readonly path: string;
	readonly action: "create" | "update" | "unchanged";
	readonly bytesBefore: number;
	readonly bytesAfter: number;
	readonly existingHash: string | null;
	readonly contentHash: string | null;
	readonly summary: string;
	readonly newContent?: string;
}

export function makeChange(input: {
	readonly path: string;
	readonly action: "create" | "update";
	readonly existing: ExistingEntryFile;
	readonly content: string;
	readonly summary: string;
}): ReferenceChange {
	const existingContent = input.existing.content;
	return {
		path: input.path,
		action: input.action,
		bytesBefore: existingContent === null ? 0 : Buffer.byteLength(existingContent, "utf8"),
		bytesAfter: Buffer.byteLength(input.content, "utf8"),
		existingHash: existingContent === null ? null : `sha256:${sha256Hex(existingContent)}`,
		contentHash: `sha256:${sha256Hex(input.content)}`,
		summary: input.summary,
		newContent: input.content,
	};
}
