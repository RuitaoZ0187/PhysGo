// Shared reference-notes templates, parser and append/merge helper (W04).
//
// Boundaries:
// - Pure text helpers only (no filesystem/network/process).
// - Default notes carry the five W04 reading columns plus explicit pending-read /
//   metadata-only (not downloaded) state, while keeping the legacy bibliographic
//   frontmatter and `notesAreNotEvidence: true`.
// - Appends use managed markers inside the matching section and preserve every
//   existing byte; repeated identical appends are idempotent (no change).
// - Optional expectedExistingHash guards against concurrent overwrites and fails
//   closed with CONFLICT before any change is returned.

import { createHash } from "node:crypto";
import { WorkflowOperationError } from "../contracts/ports.ts";

export const REFERENCE_NOTE_SECTIONS = ["问题", "方法", "结论", "与本研究关系", "引用注意"] as const;

export type ReferenceNoteSection = (typeof REFERENCE_NOTE_SECTIONS)[number];

export const REFERENCE_NOTES_LIMITS = {
	maxContentChars: 4000,
	maxUpdates: 50,
	maxNotesChars: 64 * 1024,
	maxExpectedHashChars: 200,
} as const;

const REFERENCE_NOTE_MARKER_PREFIX = "<!-- wf:ref-note:start id=";

const REFERENCE_NOTE_MARKER_SUFFIX = " -->";

const REFERENCE_NOTE_MARKER_END = "<!-- wf:ref-note:end -->";

const TEXT_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export interface ReferenceNotesMetadata {
	readonly key: string;
	readonly type?: string;
	readonly title: string;
	readonly authors: readonly string[];
	readonly year?: number | null;
	readonly venue?: string;
	readonly doi?: string;
	readonly arxiv?: string;
	readonly version?: string;
	readonly url?: string;
	readonly locator?: string;
	readonly refs?: readonly string[];
}

export interface ReferenceNotesState {
	readonly hasFrontmatter: boolean;
	readonly frontmatter: Readonly<Record<string, unknown>>;
	readonly metadata: {
		readonly key: string | null;
		readonly title: string | null;
		readonly authors: readonly string[];
		readonly year: number | null;
		readonly venue: string | null;
		readonly doi: string | null;
		readonly arxiv: string | null;
		readonly version: string | null;
		readonly url: string | null;
		readonly locator: string | null;
	};
	readonly checkStatus: string | null;
	readonly readingStatus: string;
	readonly downloadStatus: string | null;
	readonly downloaded: boolean | null;
	readonly pendingRead: boolean;
	readonly notesAreNotEvidence: true;
	readonly sections: Readonly<Record<ReferenceNoteSection, string>>;
	readonly hasW04Sections: boolean;
}

export interface ReferenceNoteUpdate {
	readonly section: ReferenceNoteSection;
	readonly content: string;
	readonly expectedExistingHash?: string;
}

export interface ReferenceNotesMergeInput {
	readonly existing: string | null;
	readonly updates: readonly {
		readonly section: string;
		readonly content: string;
		readonly expectedExistingHash?: string;
	}[];
	readonly expectedExistingHash?: string;
	/** Extra current hashes accepted by a caller (e.g. full reference entry hash). */
	readonly acceptedExistingHashes?: readonly (string | null | undefined)[];
	/** Base content used when notes.md does not exist yet (usually the default template). */
	readonly defaultContent?: string;
}

export interface ReferenceNotesMergeResult {
	readonly content: string;
	readonly changed: boolean;
	readonly applied: number;
	readonly skipped: number;
	readonly existingHash: string | null;
	readonly contentHash: string;
	readonly state: ReferenceNotesState;
}

function sha256Hex(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

export function referenceNotesHash(content: string | null): string | null {
	return content === null ? null : `sha256:${sha256Hex(content)}`;
}

function invalidInput(message: string, details?: Readonly<Record<string, unknown>>): never {
	throw new WorkflowOperationError("INVALID_INPUT", message, details);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseScalar(raw: string): unknown {
	const value = raw.trim();
	if (value.length === 0) return "";
	if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
		try {
			return JSON.parse(value);
		} catch {
			return value.slice(1, -1);
		}
	}
	if (value.startsWith("[") && value.endsWith("]")) {
		try {
			const parsed = JSON.parse(value);
			if (Array.isArray(parsed)) return parsed;
		} catch {
			// fall through to plain text
		}
	}
	if (value === "true") return true;
	if (value === "false") return false;
	if (value === "null") return null;
	if (/^-?\d+$/.test(value)) return Number(value);
	return value;
}

function parseFrontmatter(lines: readonly string[]): {
	readonly present: boolean;
	readonly record: Record<string, unknown>;
	readonly endIndex: number;
} {
	if (lines.length === 0 || lines[0].trim() !== "---") {
		return { present: false, record: {}, endIndex: -1 };
	}
	let endIndex = -1;
	for (let index = 1; index < lines.length; index += 1) {
		if (lines[index].trim() === "---") {
			endIndex = index;
			break;
		}
	}
	if (endIndex < 0) return { present: false, record: {}, endIndex: -1 };
	const record: Record<string, unknown> = {};
	let currentListKey: string | null = null;
	for (let index = 1; index < endIndex; index += 1) {
		const line = lines[index];
		const listItem = /^\s+-\s+(.*)$/.exec(line);
		if (listItem !== null && currentListKey !== null) {
			const list = Array.isArray(record[currentListKey]) ? (record[currentListKey] as unknown[]) : [];
			list.push(parseScalar(listItem[1]));
			record[currentListKey] = list;
			continue;
		}
		const pair = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
		if (pair === null) continue;
		const key = pair[1];
		const rest = pair[2].trim();
		if (rest.length === 0) {
			currentListKey = key;
			record[key] = [];
			continue;
		}
		currentListKey = null;
		record[key] = parseScalar(rest);
	}
	return { present: true, record, endIndex };
}

function stringField(record: Readonly<Record<string, unknown>>, ...keys: string[]): string | null {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value.trim().length > 0) return value.trim();
		if (typeof value === "number" && Number.isFinite(value)) return String(value);
	}
	return null;
}

function booleanField(record: Readonly<Record<string, unknown>>, key: string): boolean | null {
	const value = record[key];
	if (typeof value === "boolean") return value;
	if (typeof value === "string") {
		const lowered = value.trim().toLowerCase();
		if (lowered === "true") return true;
		if (lowered === "false") return false;
	}
	return null;
}

function parseSections(body: string): {
	readonly sections: Record<ReferenceNoteSection, string>;
	readonly allPresent: boolean;
} {
	const sections: Record<ReferenceNoteSection, string> = {
		问题: "",
		方法: "",
		结论: "",
		与本研究关系: "",
		引用注意: "",
	};
	const lines = body.split(/\r?\n/);
	const headingLine = /^##\s+(.+?)\s*#*\s*$/;
	const present = new Set<ReferenceNoteSection>();
	let current: ReferenceNoteSection | null = null;
	let buffer: string[] = [];
	const flush = () => {
		if (current === null) return;
		const text = buffer.join("\n").trim();
		sections[current] = sections[current].length > 0 ? `${sections[current]}\n${text}`.trim() : text;
		buffer = [];
	};
	for (const line of lines) {
		const heading = headingLine.exec(line);
		if (heading !== null) {
			flush();
			const title = heading[1].trim();
			if ((REFERENCE_NOTE_SECTIONS as readonly string[]).includes(title)) {
				current = title as ReferenceNoteSection;
				present.add(current);
			} else {
				current = null;
			}
			continue;
		}
		if (current !== null) buffer.push(line);
	}
	flush();
	return { sections, allPresent: present.size === REFERENCE_NOTE_SECTIONS.length };
}

/** Parse notes.md text into frontmatter bibliographic fields, read/check state and W04 sections. */
export function parseReferenceNotes(raw: string | null): ReferenceNotesState {
	const content = raw ?? "";
	const lines = content.split(/\r?\n/);
	const frontmatterParse = parseFrontmatter(lines);
	const record = frontmatterParse.record;
	const bodyStart = frontmatterParse.endIndex >= 0 ? frontmatterParse.endIndex + 1 : 0;
	const body = lines.slice(bodyStart).join("\n");

	const rawAuthors = record.authors;
	const authors: string[] = [];
	if (Array.isArray(rawAuthors)) {
		for (const item of rawAuthors) {
			if (typeof item === "string" && item.trim().length > 0) authors.push(item.trim());
		}
	} else if (typeof rawAuthors === "string" && rawAuthors.trim().length > 0) {
		authors.push(rawAuthors.trim());
	}
	const yearRaw = record.year;
	const year =
		typeof yearRaw === "number" && Number.isFinite(yearRaw)
			? yearRaw
			: typeof yearRaw === "string" && /^\d{4}$/.test(yearRaw.trim())
				? Number(yearRaw.trim())
				: null;

	const checkStatus = stringField(record, "status");
	const explicitReading = stringField(record, "readingStatus", "readStatus", "reading_status");
	const readingStatus = explicitReading ?? (checkStatus === "pending-check" ? "pending-read" : "unknown");
	const downloadStatus = stringField(record, "downloadStatus", "download_status");
	const explicitDownloaded = booleanField(record, "downloaded");
	const downloaded =
		explicitDownloaded !== null
			? explicitDownloaded
			: downloadStatus === null
				? null
				: ["metadata-only", "not-downloaded", "none", "pending"].includes(downloadStatus.toLowerCase())
					? false
					: ["downloaded", "full-text", "available"].includes(downloadStatus.toLowerCase())
						? true
						: null;
	const readingCompleted = ["read", "checked", "done", "complete", "completed"].includes(readingStatus.toLowerCase());
	const pendingRead =
		!readingCompleted &&
		(["pending-read", "pending", "unread", "todo"].includes(readingStatus.toLowerCase()) ||
			checkStatus === "pending-check" ||
			downloaded === false);
	const sectionParse = parseSections(body);

	return {
		hasFrontmatter: frontmatterParse.present,
		frontmatter: record,
		metadata: {
			key: stringField(record, "key"),
			title: stringField(record, "title"),
			authors,
			year,
			venue: stringField(record, "venue"),
			doi: stringField(record, "doi"),
			arxiv: stringField(record, "arxiv"),
			version: stringField(record, "version"),
			url: stringField(record, "url"),
			locator: stringField(record, "locator"),
		},
		checkStatus,
		readingStatus,
		downloadStatus,
		downloaded,
		pendingRead,
		notesAreNotEvidence: true,
		sections: sectionParse.sections,
		hasW04Sections: sectionParse.allPresent,
	};
}

/** Render the default notes.md template for a newly imported (metadata-only) reference. */
export function defaultReferenceNotesContent(entry: ReferenceNotesMetadata): string {
	const year = entry.year === undefined || entry.year === null ? null : entry.year;
	const lines = [
		"---",
		`key: ${JSON.stringify(entry.key)}`,
		`title: ${JSON.stringify(entry.title)}`,
		"authors:",
		...entry.authors.map((author) => `  - ${JSON.stringify(author)}`),
		`year: ${year === null ? "null" : year}`,
	];
	if (entry.venue !== undefined) lines.push(`venue: ${JSON.stringify(entry.venue)}`);
	if (entry.doi !== undefined) lines.push(`doi: ${JSON.stringify(entry.doi)}`);
	if (entry.arxiv !== undefined) lines.push(`arxiv: ${JSON.stringify(entry.arxiv)}`);
	if (entry.version !== undefined) lines.push(`version: ${JSON.stringify(entry.version)}`);
	if (entry.url !== undefined) lines.push(`url: ${JSON.stringify(entry.url)}`);
	if (entry.locator !== undefined) lines.push(`locator: ${JSON.stringify(entry.locator)}`);
	lines.push(
		"status: pending-check",
		"readingStatus: pending-read",
		"downloadStatus: metadata-only",
		"downloaded: false",
		"notesAreNotEvidence: true",
		"---",
		"",
		"Notes are reading/citation notes only and are not evidence. Metadata-only import: full text is not downloaded; reading is pending.",
		"",
	);
	for (const section of REFERENCE_NOTE_SECTIONS) {
		lines.push(`## ${section}`, "", "_待读_", "");
	}
	return lines.join("\n");
}

export function normalizeReferenceNoteSection(value: unknown, field = "section"): ReferenceNoteSection {
	if (typeof value !== "string") {
		invalidInput(`${field} must be one of ${REFERENCE_NOTE_SECTIONS.join("|")}`, { field });
	}
	const section = value.trim();
	if (!(REFERENCE_NOTE_SECTIONS as readonly string[]).includes(section)) {
		invalidInput(`${field} must be one of ${REFERENCE_NOTE_SECTIONS.join("|")}`, { field, section });
	}
	return section as ReferenceNoteSection;
}

export function normalizeReferenceNoteContent(value: unknown, field = "content"): string {
	if (typeof value !== "string") invalidInput(`${field} must be a string`, { field });
	const normalized = value.replace(/\r\n?/g, "\n");
	if (TEXT_CONTROL_PATTERN.test(normalized)) {
		invalidInput(`${field} must not contain control characters`, { field });
	}
	const trimmed = normalized.trim();
	if (trimmed.length === 0) invalidInput(`${field} must be non-empty`, { field });
	if (Array.from(trimmed).length > REFERENCE_NOTES_LIMITS.maxContentChars) {
		invalidInput(`${field} exceeds ${REFERENCE_NOTES_LIMITS.maxContentChars} characters`, { field });
	}
	return trimmed;
}

function normalizeExpectedHash(value: unknown, field = "expectedExistingHash"): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string" || value.length === 0) {
		invalidInput(`${field} must be a non-empty string`, { field });
	}
	if (value.length > REFERENCE_NOTES_LIMITS.maxExpectedHashChars || TEXT_CONTROL_PATTERN.test(value)) {
		invalidInput(`${field} is malformed`, { field });
	}
	return value;
}

function noteMarkerStart(section: ReferenceNoteSection, content: string): string {
	const id = sha256Hex(`${section}\n${content}`).slice(0, 16);
	return `${REFERENCE_NOTE_MARKER_PREFIX}${id}${REFERENCE_NOTE_MARKER_SUFFIX}`;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function insertSectionBlock(content: string, section: ReferenceNoteSection, block: string): string {
	const headingPattern = new RegExp(`^##\\s+${escapeRegExp(section)}\\s*$`, "m");
	const match = headingPattern.exec(content);
	if (match === null) {
		let lead = "";
		if (content.length > 0) {
			lead = content.endsWith("\n\n") ? "" : content.endsWith("\n") ? "\n" : "\n\n";
		}
		return `${content}${lead}## ${section}\n\n${block}`;
	}
	const headingEnd = match.index + match[0].length;
	const rest = content.slice(headingEnd);
	const nextHeading = /^##\s+/m.exec(rest);
	const insertionPoint = nextHeading === null ? content.length : headingEnd + nextHeading.index;
	const prefix = content.slice(0, insertionPoint);
	const suffix = content.slice(insertionPoint);
	let lead = "";
	if (prefix.length > 0) {
		lead = prefix.endsWith("\n\n") ? "" : prefix.endsWith("\n") ? "\n" : "\n\n";
	}
	const tail = suffix.length > 0 ? (block.endsWith("\n\n") ? "" : "\n") : "";
	return `${prefix}${lead}${block}${tail}${suffix}`;
}

/**
 * Append section notes into existing notes text. Existing bytes are preserved;
 * managed markers make repeated identical appends idempotent.
 */
export function mergeReferenceNotes(input: ReferenceNotesMergeInput): ReferenceNotesMergeResult {
	if (!Array.isArray(input.updates)) {
		invalidInput("reference note updates must be an array", { field: "updates" });
	}
	if (input.updates.length > REFERENCE_NOTES_LIMITS.maxUpdates) {
		invalidInput(`reference note updates exceed ${REFERENCE_NOTES_LIMITS.maxUpdates} entries`, {
			field: "updates",
		});
	}
	const existingHash = referenceNotesHash(input.existing);
	const allowedHashes = new Set<string>();
	if (existingHash !== null) allowedHashes.add(existingHash);
	for (const extra of input.acceptedExistingHashes ?? []) {
		if (typeof extra === "string" && extra.length > 0) allowedHashes.add(extra);
	}
	const topExpected = normalizeExpectedHash(input.expectedExistingHash, "expectedExistingHash");
	if (topExpected !== undefined && !allowedHashes.has(topExpected)) {
		throw new WorkflowOperationError("CONFLICT", "expectedExistingHash does not match current reference notes", {
			existingHash,
			expectedExistingHash: topExpected,
		});
	}
	const normalizedUpdates: ReferenceNoteUpdate[] = [];
	for (const [index, raw] of input.updates.entries()) {
		if (!isPlainRecord(raw)) invalidInput(`updates[${index}] must be an object`, { field: `updates[${index}]` });
		const section = normalizeReferenceNoteSection(raw.section, `updates[${index}].section`);
		const content = normalizeReferenceNoteContent(raw.content, `updates[${index}].content`);
		const expected = normalizeExpectedHash(raw.expectedExistingHash, `updates[${index}].expectedExistingHash`);
		if (expected !== undefined && !allowedHashes.has(expected)) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`expectedExistingHash does not match current reference notes (updates[${index}])`,
				{ existingHash, expectedExistingHash: expected, index },
			);
		}
		normalizedUpdates.push({
			section,
			content,
			...(expected !== undefined ? { expectedExistingHash: expected } : {}),
		});
	}

	const existed = input.existing !== null;
	let content = input.existing ?? input.defaultContent ?? "";
	let applied = 0;
	let skipped = 0;
	for (const update of normalizedUpdates) {
		const marker = noteMarkerStart(update.section, update.content);
		if (content.includes(marker)) {
			skipped += 1;
			continue;
		}
		const block = `${marker}\n${update.content}\n${REFERENCE_NOTE_MARKER_END}\n`;
		content = insertSectionBlock(content, update.section, block);
		applied += 1;
	}
	if (Buffer.byteLength(content, "utf8") > REFERENCE_NOTES_LIMITS.maxNotesChars) {
		invalidInput("notes.md would exceed the maximum supported size", {
			maxChars: REFERENCE_NOTES_LIMITS.maxNotesChars,
		});
	}
	const changed = existed ? content !== input.existing : normalizedUpdates.length > 0;
	return {
		content,
		changed,
		applied,
		skipped,
		existingHash,
		contentHash: referenceNotesHash(content) as string,
		state: parseReferenceNotes(content),
	};
}

/** Normalize an optional reference metadata `version` field (string or number). */
export function normalizeReferenceVersion(value: unknown, field = "version"): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) invalidInput(`${field} must be a finite number or string`, { field });
		return String(value);
	}
	if (typeof value !== "string") invalidInput(`${field} must be a string or number`, { field });
	if (TEXT_CONTROL_PATTERN.test(value)) invalidInput(`${field} must not contain control characters`, { field });
	const trimmed = value.trim();
	if (trimmed.length === 0) invalidInput(`${field} must be non-empty`, { field });
	if (trimmed.length > 80) invalidInput(`${field} exceeds 80 characters`, { field });
	return trimmed;
}
