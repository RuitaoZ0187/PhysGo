// The library and batch importer share field limits and normalized values.
// Each owns its input shape, path checks, duplicate policy and write authorization.
import { WorkflowOperationError } from "../contracts/ports.ts";
import { URL_REF_PATTERN } from "../contracts/state.ts";

export const REFERENCE_LIBRARY_SCHEMA_VERSION = "pg-reference-library-1" as const;

export const REFERENCE_LIBRARY_DIR = "references";

export const REFERENCE_LIBRARY_INDEX_PATH = "references/index.md";

export const REFERENCE_LIBRARY_BIB_PATH = "references/ref.bib";

export const INDEX_MANAGED_START = "<!-- workflow-next:reference-index:start -->";

export const INDEX_MANAGED_END = "<!-- workflow-next:reference-index:end -->";

export const REFERENCE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

export const REFERENCE_ENTRY_TYPES = ["article", "book", "preprint"] as const;

export type ReferenceEntryType = (typeof REFERENCE_ENTRY_TYPES)[number];

export const REFERENCE_LIBRARY_LIMITS = {
	maxLibraryEntries: 5000,
	maxReadEntries: 200,
	maxSearchMatches: 50,
	maxMainChars: 64 * 1024,
	maxNotesChars: 64 * 1024,
	maxBibBytes: 1024 * 1024,
	maxIndexBytes: 256 * 1024,
	maxEntryFileBytes: 128 * 1024,
	maxTitleChars: 500,
	maxAuthors: 50,
	maxAuthorChars: 200,
	maxVenueChars: 300,
	maxDoiChars: 200,
	maxArxivChars: 100,
	maxUrlChars: 500,
	maxLocatorChars: 500,
	maxRefs: 32,
	maxRefChars: 500,
	maxQueryChars: 300,
	maxUpdateHashChars: 200,
} as const;

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

const TEXT_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const DOI_PATTERN = /^10\.\d{4,9}\/[^\s\u0000-\u001f\u007f]+$/;

const DOI_URL_PREFIX_PATTERN = /^https?:\/\/(?:dx\.)?doi\.org\//i;

const ARXIV_NEW_PATTERN = /^\d{4}\.\d{4,5}(?:v\d{1,3})?$/;

const ARXIV_OLD_PATTERN = /^[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z]{2})?\/\d{7}(?:v\d{1,3})?$/;

const ARXIV_URL_PREFIX_PATTERN = /^https?:\/\/arxiv\.org\/(?:abs|pdf)\//i;

export const URL_USERINFO_PATTERN = /^https?:\/\/[^/?#\s]+@/;

export type ReferenceEntryMetadata = {
	readonly key: string;
	readonly type: ReferenceEntryType;
	readonly title: string;
	readonly authors: readonly string[];
	readonly year: number;
	readonly venue?: string;
	readonly doi?: string;
	readonly arxiv?: string;
	readonly version?: string;
	readonly url?: string;
	readonly locator?: string;
	readonly refs: readonly string[];
};

// Existing BibTeX may have no parseable year. New imports require an integer.
export type NormalizedMetadata = Omit<ReferenceEntryMetadata, "year"> & { readonly year: number | null };

export function invalidInput(message: string, details?: Readonly<Record<string, unknown>>): never {
	throw new WorkflowOperationError("INVALID_INPUT", message, details);
}

export function hasControlChar(value: string): boolean {
	return CONTROL_CHAR_PATTERN.test(value);
}

function codePointLength(value: string): number {
	let count = 0;
	for (const _ of value) count += 1;
	return count;
}

export function normalizeWhitespace(value: string): string {
	return value.replace(/\s+/g, " ").trim();
}

export function validateReferenceKey(value: unknown, field = "key"): string {
	if (typeof value !== "string") invalidInput(`${field} must be a string`, { field });
	if (hasControlChar(value)) invalidInput(`${field} must not contain control characters`, { field });
	const key = value.trim();
	if (key.length === 0 || !REFERENCE_KEY_PATTERN.test(key)) {
		invalidInput(`${field} has invalid format`, { field, value: key.slice(0, 80) });
	}
	return key;
}

export function normalizeReferenceTitle(value: unknown): string {
	if (typeof value !== "string") invalidInput("title must be a string", { field: "title" });
	if (hasControlChar(value)) invalidInput("title must not contain control characters", { field: "title" });
	const title = normalizeWhitespace(value);
	if (title.length === 0) invalidInput("title must be non-empty", { field: "title" });
	if (codePointLength(title) > REFERENCE_LIBRARY_LIMITS.maxTitleChars) {
		invalidInput(`title exceeds ${REFERENCE_LIBRARY_LIMITS.maxTitleChars} characters`, { field: "title" });
	}
	return title;
}

export function normalizeReferenceAuthors(value: unknown): readonly string[] {
	if (!Array.isArray(value)) invalidInput("authors must be an array of strings", { field: "authors" });
	if (value.length === 0) invalidInput("authors must contain at least one author", { field: "authors" });
	if (value.length > REFERENCE_LIBRARY_LIMITS.maxAuthors) {
		invalidInput(`authors exceeds ${REFERENCE_LIBRARY_LIMITS.maxAuthors} entries`, { field: "authors" });
	}
	const authors: string[] = [];
	for (const raw of value) {
		if (typeof raw !== "string") invalidInput("authors entries must be strings", { field: "authors" });
		if (hasControlChar(raw)) invalidInput("authors must not contain control characters", { field: "authors" });
		const author = normalizeWhitespace(raw);
		if (author.length === 0) invalidInput("authors entries must be non-empty", { field: "authors" });
		if (author.length > REFERENCE_LIBRARY_LIMITS.maxAuthorChars) {
			invalidInput(`author exceeds ${REFERENCE_LIBRARY_LIMITS.maxAuthorChars} characters`, { field: "authors" });
		}
		authors.push(author);
	}
	return authors;
}

export function normalizeReferenceYear(value: unknown): number {
	let year: number;
	if (typeof value === "number") year = value;
	else if (typeof value === "string" && /^\d{4}$/.test(value.trim())) year = Number(value.trim());
	else invalidInput("year must be an integer year", { field: "year" });
	if (!Number.isInteger(year) || year < 1000 || year > 9999) {
		invalidInput("year must be a four-digit integer year", { field: "year" });
	}
	return year;
}

export function normalizeOptionalSingleLine(value: unknown, field: string, maxChars: number): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") invalidInput(`${field} must be a string`, { field });
	if (hasControlChar(value)) invalidInput(`${field} must not contain control characters`, { field });
	const trimmed = normalizeWhitespace(value);
	if (trimmed.length === 0) invalidInput(`${field} must be non-empty`, { field });
	if (codePointLength(trimmed) > maxChars) invalidInput(`${field} exceeds ${maxChars} characters`, { field });
	return trimmed;
}

export function stripDoiPrefix(value: string): string {
	return value.trim().replace(DOI_URL_PREFIX_PATTERN, "");
}

export function stripArxivUrl(value: string): string {
	return value
		.trim()
		.replace(ARXIV_URL_PREFIX_PATTERN, "")
		.replace(/\.pdf$/i, "");
}

export function normalizeDoiInput(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") invalidInput("doi must be a string", { field: "doi" });
	if (hasControlChar(value)) invalidInput("doi must not contain control characters", { field: "doi" });
	const stripped = stripDoiPrefix(value);
	if (stripped.length === 0 || stripped.length > REFERENCE_LIBRARY_LIMITS.maxDoiChars || !DOI_PATTERN.test(stripped)) {
		invalidInput("doi has invalid format", { field: "doi" });
	}
	return stripped;
}

export function normalizeArxivInput(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") invalidInput("arxiv must be a string", { field: "arxiv" });
	if (hasControlChar(value)) invalidInput("arxiv must not contain control characters", { field: "arxiv" });
	const stripped = stripArxivUrl(value);
	if (
		stripped.length === 0 ||
		stripped.length > REFERENCE_LIBRARY_LIMITS.maxArxivChars ||
		(!ARXIV_NEW_PATTERN.test(stripped) && !ARXIV_OLD_PATTERN.test(stripped))
	) {
		invalidInput("arxiv has invalid format", { field: "arxiv" });
	}
	return stripped;
}

export function normalizeUrlInput(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") invalidInput("url must be a string", { field: "url" });
	if (hasControlChar(value)) invalidInput("url must not contain control characters", { field: "url" });
	const url = value.trim();
	if (
		url.length === 0 ||
		url.length > REFERENCE_LIBRARY_LIMITS.maxUrlChars ||
		!URL_REF_PATTERN.test(url) ||
		URL_USERINFO_PATTERN.test(url)
	) {
		invalidInput("url must be a bounded http(s) URL without credentials", { field: "url" });
	}
	return url;
}

export function normalizeTextContent(value: unknown, field: string, maxChars: number): string {
	if (typeof value !== "string") invalidInput(`${field} must be a string`, { field });
	const normalized = value.replace(/\r\n?/g, "\n");
	if (TEXT_CONTROL_PATTERN.test(normalized)) {
		invalidInput(`${field} must not contain control characters`, { field });
	}
	if (normalized.trim().length === 0) invalidInput(`${field} must be non-empty`, { field });
	if (codePointLength(normalized) > maxChars) invalidInput(`${field} exceeds ${maxChars} characters`, { field });
	return normalized.endsWith("\n") ? normalized : `${normalized}\n`;
}
