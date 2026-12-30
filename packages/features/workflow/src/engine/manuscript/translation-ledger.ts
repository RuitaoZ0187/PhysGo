// Translation/terminology/glossary three-ledger read & merge owner.
//
// Canonical latest-only JSON files under project/translation/:
//   ledger.json      (pg-translation-ledger-1: per-key source->target entries)
//   terminology.json (pg-terminology-1: working term pairs)
//   glossary.json    (pg-glossary-1: approved required term pairs)
// Reads are strict and fail-closed on symlink/escape/malformed JSON/duplicates.
// Merges reject key/term conflicts and required-term downgrades; previews are
// zero-write and clock-independent.

import { WorkflowOperationError } from "../contracts/ports.ts";

import { sha256Hex as sha256Locally } from "../storage/index.ts";

import { GLOSSARY_LEDGER_PATH, TERMINOLOGY_LEDGER_PATH, TRANSLATION_LEDGER_PATH } from "./constants.ts";

import { CONTROL_CHAR_PATTERN, type ManuscriptContext, readTextSafe } from "./paths.ts";

export const TRANSLATION_LEDGER_SCHEMA_VERSION = "pg-translation-ledger-1" as const;

export const TRANSLATION_LEDGER_V2_SCHEMA_VERSION = "pg-translation-ledger-2" as const;

export const TERMINOLOGY_LEDGER_SCHEMA_VERSION = "pg-terminology-1" as const;

export const GLOSSARY_LEDGER_SCHEMA_VERSION = "pg-glossary-1" as const;

export const TRANSLATION_STATUSES = [
	"pending",
	"translated",
	"verified",
	"manual",
	"manual_preserved",
	"conflict",
	"missing",
	"restructured",
] as const;

const LEGACY_STATUSES = new Set(["pending", "translated", "verified"]);

export type TranslationEntryStatus = (typeof TRANSLATION_STATUSES)[number];

export interface TranslationLedgerEntry {
	readonly key: string;
	readonly source: string;
	readonly target: string;
	readonly status: TranslationEntryStatus;
	readonly note?: string;
}

export interface TranslationLedgerDocument {
	readonly schemaVersion: string;
	readonly updatedAt: string;
	readonly sourceFile?: string;
	readonly translatedFile?: string;
	readonly sourceSha256?: string;
	readonly translatedSha256?: string;
	readonly language?: string;
	readonly polish?: string;
	readonly entries: readonly TranslationLedgerEntry[];
}

export interface TermEntry {
	readonly sourceTerm: string;
	readonly targetTerm: string;
	readonly required: boolean;
	readonly note?: string;
}

export interface TermLedgerDocument {
	readonly schemaVersion: string;
	readonly updatedAt: string;
	readonly entries: readonly TermEntry[];
}

export interface TranslationConflict {
	readonly kind:
		| "ledger-key-duplicate"
		| "ledger-key-conflict"
		| "glossary-term-duplicate"
		| "glossary-term-conflict"
		| "glossary-required-downgrade"
		| "cross-ledger-term-conflict";
	readonly message: string;
	readonly key?: string;
	readonly sourceTerm?: string;
	readonly existing?: unknown;
	readonly incoming?: unknown;
}

export interface ReadTranslationLedgersResult {
	readonly ledger: TranslationLedgerDocument | null;
	readonly terminology: TermLedgerDocument | null;
	readonly glossary: TermLedgerDocument | null;
	readonly ledgerPath: string;
	readonly terminologyPath: string;
	readonly glossaryPath: string;
	readonly ledgerExists: boolean;
	readonly terminologyExists: boolean;
	readonly glossaryExists: boolean;
	readonly ledgerRawSha256: string | null;
	readonly terminologyRawSha256: string | null;
	readonly glossaryRawSha256: string | null;
	readonly glossaryRecord: Readonly<Record<string, string>>;
	readonly warnings: readonly string[];
}

const ENTRY_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const MULTI_LINE_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const LEDGER_KEYS = new Set([
	"schemaVersion",
	"updatedAt",
	"sourceFile",
	"translatedFile",
	"sourceSha256",
	"translatedSha256",
	"language",
	"polish",
	"entries",
]);

const LEDGER_ENTRY_KEYS = new Set(["key", "source", "target", "status", "note"]);

const TERM_KEYS = new Set(["schemaVersion", "updatedAt", "entries"]);

const TERM_ENTRY_KEYS = new Set(["sourceTerm", "targetTerm", "required", "note"]);

const MAX_ENTRIES = 500;

const MAX_TEXT = 8_000;

type PlainRecord = Record<string, unknown>;

function isPlainRecord(value: unknown): value is PlainRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkKeys(record: PlainRecord, allowed: ReadonlySet<string>, context: string): void {
	for (const key of Object.keys(record)) {
		if (!allowed.has(key)) {
			throw new WorkflowOperationError("INVALID_INPUT", `${context} contains unsupported field: ${key}`, {
				context,
				field: key,
			});
		}
	}
}

function requireBoundedText(value: unknown, field: string, max = MAX_TEXT): string {
	if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} must be a non-empty bounded string`, {
			field,
			reason: "TRANSLATION_FIELD_INVALID",
		});
	}
	if (MULTI_LINE_CONTROL_RE.test(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} contains control characters`, {
			field,
			reason: "TRANSLATION_FIELD_INVALID",
		});
	}
	return value;
}

function validateEntryKey(value: unknown, field: string): string {
	if (typeof value !== "string" || !ENTRY_KEY_PATTERN.test(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} has invalid format`, {
			field,
			reason: "TRANSLATION_FIELD_INVALID",
		});
	}
	return value;
}

export function parseTranslationLedgerJson(raw: string, locator: string): TranslationLedgerDocument {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		throw new WorkflowOperationError(
			"STATE_CORRUPT",
			`${locator} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!isPlainRecord(parsed)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${locator} must be a JSON object`);
	}
	checkKeys(parsed, LEDGER_KEYS, locator);
	if (
		parsed.schemaVersion !== TRANSLATION_LEDGER_SCHEMA_VERSION &&
		parsed.schemaVersion !== TRANSLATION_LEDGER_V2_SCHEMA_VERSION
	) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${locator} schemaVersion is invalid`);
	}
	if (typeof parsed.updatedAt !== "string") {
		throw new WorkflowOperationError("STATE_CORRUPT", `${locator} updatedAt is invalid`);
	}
	if (!Array.isArray(parsed.entries) || parsed.entries.length > MAX_ENTRIES) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${locator} entries must be a bounded array`);
	}
	const rawSchema = parsed.schemaVersion;
	const entries: TranslationLedgerEntry[] = [];
	const seen = new Set<string>();
	for (let index = 0; index < parsed.entries.length; index += 1) {
		const rawEntry: unknown = parsed.entries[index];
		if (!isPlainRecord(rawEntry)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${locator} entries[${index}] must be an object`);
		}
		checkKeys(rawEntry, LEDGER_ENTRY_KEYS, `${locator}.entries[${index}]`);
		const key = validateEntryKey(rawEntry.key, `${locator}.entries[${index}].key`);
		if (seen.has(key)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${locator} duplicate ledger key: ${key}`);
		}
		seen.add(key);
		const source = requireBoundedText(rawEntry.source, `${locator}.entries[${index}].source`);
		const target = requireBoundedText(rawEntry.target, `${locator}.entries[${index}].target`);
		const statusRaw = rawEntry.status ?? "translated";
		if (typeof statusRaw !== "string" || !(TRANSLATION_STATUSES as readonly string[]).includes(statusRaw)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${locator}.entries[${index}].status is invalid`);
		}
		if (rawSchema !== TRANSLATION_LEDGER_V2_SCHEMA_VERSION && !LEGACY_STATUSES.has(statusRaw)) {
			throw new WorkflowOperationError(
				"STATE_CORRUPT",
				`${locator}.entries[${index}].status requires ${TRANSLATION_LEDGER_V2_SCHEMA_VERSION}: ${statusRaw}`,
			);
		}
		if (rawEntry.note !== undefined && typeof rawEntry.note !== "string") {
			throw new WorkflowOperationError("STATE_CORRUPT", `${locator}.entries[${index}].note is invalid`);
		}
		entries.push({
			key,
			source,
			target,
			status: statusRaw as TranslationEntryStatus,
			...(typeof rawEntry.note === "string" ? { note: rawEntry.note } : {}),
		});
	}
	const optionalString = (key: string): string | undefined => {
		const value = parsed[key];
		if (value === undefined) return undefined;
		if (typeof value !== "string") {
			throw new WorkflowOperationError("STATE_CORRUPT", `${locator}.${key} must be a string`);
		}
		return value;
	};
	const optionalSha256 = (key: "sourceSha256" | "translatedSha256"): string | undefined => {
		const value = optionalString(key);
		if (value === undefined) return undefined;
		if (!/^sha256:[a-f0-9]{64}$/.test(value)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${locator}.${key} must be sha256:<64 hex>`);
		}
		return value;
	};
	return {
		schemaVersion: translatedLedgerSchema(parsed.schemaVersion),
		updatedAt: parsed.updatedAt,
		...(optionalString("sourceFile") !== undefined ? { sourceFile: optionalString("sourceFile") } : {}),
		...(optionalString("translatedFile") !== undefined ? { translatedFile: optionalString("translatedFile") } : {}),
		...(optionalSha256("sourceSha256") !== undefined ? { sourceSha256: optionalSha256("sourceSha256") } : {}),
		...(optionalSha256("translatedSha256") !== undefined
			? { translatedSha256: optionalSha256("translatedSha256") }
			: {}),
		...(optionalString("language") !== undefined ? { language: optionalString("language") } : {}),
		...(optionalString("polish") !== undefined ? { polish: optionalString("polish") } : {}),
		entries,
	};
}

function translatedLedgerSchema(value: unknown): string {
	return value === TRANSLATION_LEDGER_V2_SCHEMA_VERSION
		? TRANSLATION_LEDGER_V2_SCHEMA_VERSION
		: TRANSLATION_LEDGER_SCHEMA_VERSION;
}

export function parseTermLedgerJson(
	raw: string,
	locator: string,
	kind: "terminology" | "glossary",
): TermLedgerDocument {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		throw new WorkflowOperationError(
			"STATE_CORRUPT",
			`${locator} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!isPlainRecord(parsed)) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${locator} must be a JSON object`);
	}
	checkKeys(parsed, TERM_KEYS, locator);
	const expectedSchema = kind === "glossary" ? GLOSSARY_LEDGER_SCHEMA_VERSION : TERMINOLOGY_LEDGER_SCHEMA_VERSION;
	if (parsed.schemaVersion !== expectedSchema) {
		// Accept glossary-shaped terminology files written by older tools.
		if (
			!(
				(kind === "terminology" && parsed.schemaVersion === GLOSSARY_LEDGER_SCHEMA_VERSION) ||
				(kind === "glossary" && parsed.schemaVersion === TERMINOLOGY_LEDGER_SCHEMA_VERSION)
			)
		) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${locator} schemaVersion is invalid`);
		}
	}
	if (typeof parsed.updatedAt !== "string") {
		throw new WorkflowOperationError("STATE_CORRUPT", `${locator} updatedAt is invalid`);
	}
	if (!Array.isArray(parsed.entries) || parsed.entries.length > MAX_ENTRIES) {
		throw new WorkflowOperationError("STATE_CORRUPT", `${locator} entries must be a bounded array`);
	}
	const entries: TermEntry[] = [];
	const seen = new Set<string>();
	for (let index = 0; index < parsed.entries.length; index += 1) {
		const rawEntry: unknown = parsed.entries[index];
		if (!isPlainRecord(rawEntry)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${locator} entries[${index}] must be an object`);
		}
		checkKeys(rawEntry, TERM_ENTRY_KEYS, `${locator}.entries[${index}]`);
		const sourceTerm = requireBoundedText(rawEntry.sourceTerm, `${locator}.entries[${index}].sourceTerm`, 200);
		const targetTerm = requireBoundedText(rawEntry.targetTerm, `${locator}.entries[${index}].targetTerm`, 200);
		if (CONTROL_CHAR_PATTERN.test(sourceTerm) || CONTROL_CHAR_PATTERN.test(targetTerm)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${locator}.entries[${index}] contains control characters`);
		}
		if (seen.has(sourceTerm)) {
			throw new WorkflowOperationError("STATE_CORRUPT", `${locator} duplicate term: ${sourceTerm}`);
		}
		seen.add(sourceTerm);
		if (rawEntry.required !== undefined && typeof rawEntry.required !== "boolean") {
			throw new WorkflowOperationError("STATE_CORRUPT", `${locator}.entries[${index}].required is invalid`);
		}
		if (rawEntry.note !== undefined && typeof rawEntry.note !== "string") {
			throw new WorkflowOperationError("STATE_CORRUPT", `${locator}.entries[${index}].note is invalid`);
		}
		entries.push({
			sourceTerm,
			targetTerm,
			required: rawEntry.required !== false,
			...(typeof rawEntry.note === "string" ? { note: rawEntry.note } : {}),
		});
	}
	return {
		schemaVersion: expectedSchema,
		updatedAt: parsed.updatedAt,
		entries,
	};
}

function termRecord(doc: TermLedgerDocument | null, other: TermLedgerDocument | null): Record<string, string> {
	const out: Record<string, string> = {};
	for (const entry of doc?.entries ?? []) out[entry.sourceTerm] = entry.targetTerm;
	for (const entry of other?.entries ?? []) out[entry.sourceTerm] = entry.targetTerm;
	return out;
}

export function readTranslationLedgers(ctx: ManuscriptContext): ReadTranslationLedgersResult {
	const ledgerRaw = readTextSafe(ctx, TRANSLATION_LEDGER_PATH, { allowMissing: true, maxBytes: 512 * 1024 });
	const terminologyRaw = readTextSafe(ctx, TERMINOLOGY_LEDGER_PATH, { allowMissing: true, maxBytes: 512 * 1024 });
	const glossaryRaw = readTextSafe(ctx, GLOSSARY_LEDGER_PATH, { allowMissing: true, maxBytes: 512 * 1024 });
	const ledger = ledgerRaw === null ? null : parseTranslationLedgerJson(ledgerRaw, TRANSLATION_LEDGER_PATH);
	const terminology =
		terminologyRaw === null ? null : parseTermLedgerJson(terminologyRaw, TERMINOLOGY_LEDGER_PATH, "terminology");
	const glossary = glossaryRaw === null ? null : parseTermLedgerJson(glossaryRaw, GLOSSARY_LEDGER_PATH, "glossary");
	const warnings: string[] = [];
	if (ledger === null) warnings.push(`${TRANSLATION_LEDGER_PATH} does not exist`);
	if (terminology === null) warnings.push(`${TERMINOLOGY_LEDGER_PATH} does not exist`);
	if (glossary === null) warnings.push(`${GLOSSARY_LEDGER_PATH} does not exist`);
	return {
		ledger,
		terminology,
		glossary,
		ledgerPath: TRANSLATION_LEDGER_PATH,
		terminologyPath: TERMINOLOGY_LEDGER_PATH,
		glossaryPath: GLOSSARY_LEDGER_PATH,
		ledgerExists: ledgerRaw !== null,
		terminologyExists: terminologyRaw !== null,
		glossaryExists: glossaryRaw !== null,
		ledgerRawSha256: ledgerRaw === null ? null : `sha256:${hashText(ledgerRaw)}`,
		terminologyRawSha256: terminologyRaw === null ? null : `sha256:${hashText(terminologyRaw)}`,
		glossaryRawSha256: glossaryRaw === null ? null : `sha256:${hashText(glossaryRaw)}`,
		glossaryRecord: termRecord(glossary, terminology),
		warnings,
	};
}

function hashText(value: string): string {
	// Avoid importing crypto here twice; storage.sha256Hex is pure crypto.
	return sha256Locally(value);
}

export interface ParsedLedgerInput {
	readonly entries: readonly TranslationLedgerEntry[];
}

export interface ParsedTermInput {
	readonly entries: readonly TermEntry[];
}

export function parseLedgerPayload(value: unknown): ParsedLedgerInput | null {
	if (value === undefined) return null;
	let list: unknown;
	if (Array.isArray(value)) list = value;
	else if (isPlainRecord(value) && Array.isArray(value.entries)) {
		const allowed = new Set([
			"schemaVersion",
			"updatedAt",
			"sourceFile",
			"translatedFile",
			"sourceSha256",
			"translatedSha256",
			"language",
			"polish",
			"entries",
		]);
		checkKeys(value, allowed, "ledger");
		list = value.entries;
	} else {
		throw new WorkflowOperationError("INVALID_INPUT", "ledger must be an array of entries or {entries}", {
			field: "ledger",
		});
	}
	if (!Array.isArray(list) || list.length > 200) {
		throw new WorkflowOperationError("INVALID_INPUT", "ledger entries must be a bounded array", {
			field: "ledger",
		});
	}
	const entries: TranslationLedgerEntry[] = [];
	for (let index = 0; index < list.length; index += 1) {
		const raw = list[index];
		if (!isPlainRecord(raw)) {
			throw new WorkflowOperationError("INVALID_INPUT", `ledger[${index}] must be an object`, {
				field: `ledger[${index}]`,
			});
		}
		checkKeys(raw, LEDGER_ENTRY_KEYS, `ledger[${index}]`);
		const key = validateEntryKey(raw.key, `ledger[${index}].key`);
		const source = requireBoundedText(raw.source, `ledger[${index}].source`);
		const target = requireBoundedText(raw.target, `ledger[${index}].target`);
		const statusRaw = raw.status ?? "translated";
		if (typeof statusRaw !== "string" || !(TRANSLATION_STATUSES as readonly string[]).includes(statusRaw)) {
			throw new WorkflowOperationError("INVALID_INPUT", `ledger[${index}].status is invalid`, {
				field: `ledger[${index}].status`,
			});
		}
		if (raw.note !== undefined && typeof raw.note !== "string") {
			throw new WorkflowOperationError("INVALID_INPUT", `ledger[${index}].note must be a string`);
		}
		entries.push({
			key,
			source,
			target,
			status: statusRaw as TranslationEntryStatus,
			...(typeof raw.note === "string" ? { note: raw.note } : {}),
		});
	}
	return { entries };
}

export function parseTermPayload(value: unknown, field: "glossary" | "terminology"): ParsedTermInput | null {
	if (value === undefined) return null;
	let list: unknown[];
	if (Array.isArray(value)) {
		list = value;
	} else if (isPlainRecord(value)) {
		if (Array.isArray(value.entries)) {
			checkKeys(value, new Set(["schemaVersion", "updatedAt", "entries"]), field);
			list = value.entries;
		} else if (typeof value.sourceTerm === "string" || typeof value.targetTerm === "string") {
			checkKeys(value, TERM_ENTRY_KEYS, field);
			list = [value];
		} else {
			// Mapping sourceTerm -> targetTerm.
			const mapped: unknown[] = [];
			for (const [sourceTerm, targetTerm] of Object.entries(value)) {
				if (sourceTerm === "schemaVersion" || sourceTerm === "updatedAt") continue;
				mapped.push({ sourceTerm, targetTerm, required: true });
			}
			list = mapped;
		}
	} else {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} must be an object map, array, or {entries}`, {
			field,
		});
	}
	if (list.length > 300) {
		throw new WorkflowOperationError("INVALID_INPUT", `${field} entries must be a bounded array`, { field });
	}
	const entries: TermEntry[] = [];
	for (let index = 0; index < list.length; index += 1) {
		const raw = list[index];
		if (!isPlainRecord(raw)) {
			throw new WorkflowOperationError("INVALID_INPUT", `${field}[${index}] must be an object`, {
				field: `${field}[${index}]`,
			});
		}
		const normalizedRaw: PlainRecord = { ...raw };
		if (normalizedRaw.sourceTerm === undefined && typeof normalizedRaw.source === "string") {
			normalizedRaw.sourceTerm = normalizedRaw.source;
			delete normalizedRaw.source;
		}
		if (normalizedRaw.targetTerm === undefined && typeof normalizedRaw.target === "string") {
			normalizedRaw.targetTerm = normalizedRaw.target;
			delete normalizedRaw.target;
		}
		checkKeys(normalizedRaw, TERM_ENTRY_KEYS, `${field}[${index}]`);
		const sourceTerm = requireBoundedText(normalizedRaw.sourceTerm, `${field}[${index}].sourceTerm`, 200);
		const targetTerm = requireBoundedText(normalizedRaw.targetTerm, `${field}[${index}].targetTerm`, 200);
		if (raw.required !== undefined && typeof raw.required !== "boolean") {
			throw new WorkflowOperationError("INVALID_INPUT", `${field}[${index}].required must be boolean`);
		}
		if (raw.note !== undefined && typeof raw.note !== "string") {
			throw new WorkflowOperationError("INVALID_INPUT", `${field}[${index}].note must be a string`);
		}
		entries.push({
			sourceTerm,
			targetTerm,
			required: raw.required !== false,
			...(typeof raw.note === "string" ? { note: raw.note } : {}),
		});
	}
	return { entries };
}

export interface LedgerUpdateDraft {
	readonly nextLedger: TranslationLedgerDocument;
	readonly nextTerminology: TermLedgerDocument;
	readonly nextGlossary: TermLedgerDocument;
	readonly conflicts: readonly TranslationConflict[];
	readonly glossaryRecord: Record<string, string>;
}

export function mergeTranslationLedgers(
	existing: ReadTranslationLedgersResult,
	options: {
		readonly ledgerInput: ParsedLedgerInput | null;
		readonly terminologyInput: ParsedTermInput | null;
		readonly glossaryInput: ParsedTermInput | null;
		readonly sourceFile: string;
		readonly translatedFile: string;
		readonly sourceSha256: string;
		readonly translatedSha256: string;
		readonly language: string;
		readonly polish: string;
		/** Engine-computed incremental entries; when provided, replaces legacy merge behavior. */
		readonly translationEntries?: readonly TranslationLedgerEntry[];
	},
): LedgerUpdateDraft {
	const conflicts: TranslationConflict[] = [];
	const ledgerEntries: TranslationLedgerEntry[] =
		options.translationEntries !== undefined
			? [...options.translationEntries]
			: [...(existing.ledger?.entries ?? [])];
	const ledgerByKey = new Map(ledgerEntries.map((entry) => [entry.key, entry]));
	const incomingLedger = options.ledgerInput?.entries ?? [];
	const incomingLedgerKeys = new Map<string, TranslationLedgerEntry>();
	for (const entry of options.translationEntries !== undefined ? [] : incomingLedger) {
		const dup = incomingLedgerKeys.get(entry.key);
		if (dup !== undefined) {
			if (dup.source !== entry.source || dup.target !== entry.target) {
				conflicts.push({
					kind: "ledger-key-duplicate",
					message: `duplicate incoming ledger key with conflicting content: ${entry.key}`,
					key: entry.key,
					existing: dup,
					incoming: entry,
				});
			}
			continue;
		}
		incomingLedgerKeys.set(entry.key, entry);
		const previous = ledgerByKey.get(entry.key);
		if (previous !== undefined) {
			if (previous.source !== entry.source || previous.target !== entry.target) {
				conflicts.push({
					kind: "ledger-key-conflict",
					message: `ledger key conflict for ${entry.key}: existing target differs from incoming entry`,
					key: entry.key,
					existing: previous,
					incoming: entry,
				});
				continue;
			}
			const updated: TranslationLedgerEntry = {
				...previous,
				status: entry.status,
				...(entry.note !== undefined
					? { note: entry.note }
					: previous.note !== undefined
						? { note: previous.note }
						: {}),
			};
			const idx = ledgerEntries.findIndex((item) => item.key === entry.key);
			if (idx >= 0) ledgerEntries[idx] = updated;
			ledgerByKey.set(entry.key, updated);
		} else {
			ledgerEntries.push(entry);
			ledgerByKey.set(entry.key, entry);
		}
	}

	const mergeTerms = (
		base: TermLedgerDocument | null,
		incoming: readonly TermEntry[],
		label: "terminology" | "glossary",
	): TermLedgerDocument => {
		const entries: TermEntry[] = [...(base?.entries ?? [])];
		const bySource = new Map(entries.map((entry) => [entry.sourceTerm, entry]));
		const incomingMap = new Map<string, TermEntry>();
		for (const entry of incoming) {
			const dup = incomingMap.get(entry.sourceTerm);
			if (dup !== undefined) {
				if (dup.targetTerm !== entry.targetTerm || dup.required !== entry.required) {
					conflicts.push({
						kind: "glossary-term-duplicate",
						message: `duplicate incoming ${label} term with conflicting mapping: ${entry.sourceTerm}`,
						sourceTerm: entry.sourceTerm,
						existing: dup,
						incoming: entry,
					});
				}
				continue;
			}
			incomingMap.set(entry.sourceTerm, entry);
			const previous = bySource.get(entry.sourceTerm);
			if (previous !== undefined) {
				if (previous.targetTerm !== entry.targetTerm) {
					conflicts.push({
						kind: "glossary-term-conflict",
						message: `${label} term conflict for "${entry.sourceTerm}": existing "${previous.targetTerm}" vs incoming "${entry.targetTerm}"`,
						sourceTerm: entry.sourceTerm,
						existing: previous,
						incoming: entry,
					});
					continue;
				}
				if (previous.required && entry.required === false) {
					conflicts.push({
						kind: "glossary-required-downgrade",
						message: `${label} required term cannot be downgraded: ${entry.sourceTerm}`,
						sourceTerm: entry.sourceTerm,
						existing: previous,
						incoming: entry,
					});
					continue;
				}
				const updated: TermEntry = {
					...previous,
					required: previous.required || entry.required,
					...(entry.note !== undefined
						? { note: entry.note }
						: previous.note !== undefined
							? { note: previous.note }
							: {}),
				};
				const idx = entries.findIndex((item) => item.sourceTerm === entry.sourceTerm);
				if (idx >= 0) entries[idx] = updated;
				bySource.set(entry.sourceTerm, updated);
			} else {
				entries.push(entry);
				bySource.set(entry.sourceTerm, entry);
			}
		}
		return {
			schemaVersion: label === "glossary" ? GLOSSARY_LEDGER_SCHEMA_VERSION : TERMINOLOGY_LEDGER_SCHEMA_VERSION,
			updatedAt: base?.updatedAt ?? "",
			entries,
		};
	};

	const nextTerminology = mergeTerms(existing.terminology, options.terminologyInput?.entries ?? [], "terminology");
	const nextGlossary = mergeTerms(existing.glossary, options.glossaryInput?.entries ?? [], "glossary");

	// Cross-ledger term conflict (terminology vs glossary with different target).
	const termMap = new Map<string, string>();
	for (const entry of nextTerminology.entries) termMap.set(entry.sourceTerm, entry.targetTerm);
	for (const entry of nextGlossary.entries) {
		const other = termMap.get(entry.sourceTerm);
		if (other !== undefined && other !== entry.targetTerm) {
			conflicts.push({
				kind: "cross-ledger-term-conflict",
				message: `terminology/glossary conflict for "${entry.sourceTerm}": "${other}" vs "${entry.targetTerm}"`,
				sourceTerm: entry.sourceTerm,
				existing: { sourceTerm: entry.sourceTerm, targetTerm: other },
				incoming: entry,
			});
		}
	}

	const nextLedger: TranslationLedgerDocument = {
		schemaVersion:
			existing.ledger?.schemaVersion === TRANSLATION_LEDGER_V2_SCHEMA_VERSION ||
			ledgerEntries.some((entry) => !LEGACY_STATUSES.has(entry.status))
				? TRANSLATION_LEDGER_V2_SCHEMA_VERSION
				: TRANSLATION_LEDGER_SCHEMA_VERSION,
		updatedAt: existing.ledger?.updatedAt ?? "",
		sourceFile: options.sourceFile,
		translatedFile: options.translatedFile,
		sourceSha256: options.sourceSha256,
		translatedSha256: options.translatedSha256,
		language: options.language,
		polish: options.polish,
		entries: ledgerEntries,
	};
	return {
		nextLedger,
		nextTerminology,
		nextGlossary,
		conflicts,
		glossaryRecord: termRecord(nextGlossary, nextTerminology),
	};
}

export function ledgerLogicalView(doc: {
	readonly schemaVersion?: string;
	readonly entries: readonly unknown[];
	readonly sourceFile?: string;
	readonly translatedFile?: string;
	readonly sourceSha256?: string;
	readonly translatedSha256?: string;
	readonly language?: string;
	readonly polish?: string;
}): unknown {
	return {
		schemaVersion: doc.schemaVersion,
		sourceFile: doc.sourceFile,
		translatedFile: doc.translatedFile,
		sourceSha256: doc.sourceSha256,
		translatedSha256: doc.translatedSha256,
		language: doc.language,
		polish: doc.polish,
		entries: doc.entries,
	};
}

export function serializeLedgerDocument(doc: TranslationLedgerDocument, updatedAt: string): string {
	return `${JSON.stringify(
		{
			schemaVersion: doc.schemaVersion,
			updatedAt,
			sourceFile: doc.sourceFile,
			translatedFile: doc.translatedFile,
			sourceSha256: doc.sourceSha256,
			translatedSha256: doc.translatedSha256,
			language: doc.language,
			polish: doc.polish,
			entries: doc.entries,
		},
		null,
		2,
	)}\n`;
}

export function serializeTermDocument(doc: TermLedgerDocument, updatedAt: string): string {
	return `${JSON.stringify(
		{
			schemaVersion: doc.schemaVersion,
			updatedAt,
			entries: doc.entries,
		},
		null,
		2,
	)}\n`;
}
