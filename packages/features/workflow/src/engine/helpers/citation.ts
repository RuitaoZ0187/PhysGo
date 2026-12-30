// Pure offline citation/metadata helpers for literature audits and claim-source records.
//
// Boundaries:
// - No network, no process execution, no filesystem writes, no dependencies beyond the language.
// - Snapshot comparisons are explicitly OFFLINE: live verification is never claimed.
// - This module only reports deterministic structural/metadata findings; it never writes
//   acceptance, approval or project state. Physical/semantic judgment remains C-level work.

export type HelperSeverity = "important" | "reminder" | "info";

export interface HelperFinding {
	readonly code: string;
	readonly severity: HelperSeverity;
	readonly message: string;
	readonly locator: string;
	readonly expected?: unknown;
	readonly actual?: unknown;
	readonly field?: string;
	readonly details?: Readonly<Record<string, unknown>>;
}

export const CLAIM_SOURCE_VERDICTS = ["supported", "contradicted", "insufficient", "ambiguous"] as const;

export type ClaimSourceVerdict = (typeof CLAIM_SOURCE_VERDICTS)[number];

export const CLAIM_SOURCE_READ_DEPTHS = [
	"metadata-only",
	"abstract",
	"full-text",
	"supplement",
	"program-output",
] as const;

export const CLAIM_SOURCE_LOW_DEPTHS: ReadonlySet<string> = new Set(["metadata-only", "abstract"]);

export const CLAIM_SOURCE_SUFFICIENT_DEPTHS: ReadonlySet<string> = new Set([
	"full-text",
	"supplement",
	"program-output",
]);

export const CLAIM_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

export const CLAIM_SOURCE_OPTIONAL_FIELDS = [
	"version",
	"sourceKind",
	"readDepth",
	"quote",
	"context",
	"retrievedAt",
	"contentHash",
	"supersedes",
] as const;

export function claimVerdictRequiresEvidence(verdict: ClaimSourceVerdict | null): boolean {
	return verdict === "supported" || verdict === "contradicted";
}

/** Unified locator resolution for write/audit/claim_report: top-level locator, then source.locator. */
export function resolveClaimLocator(record: unknown): string | null {
	if (!isPlainRecord(record)) return null;
	const top = nonEmptyString(record.locator);
	if (top !== null) return top;
	if (isPlainRecord(record.source)) return nonEmptyString(record.source.locator);
	return null;
}

/** Unified non-empty source check (placeholder "unspecified" is not a named source). */
export function resolveClaimSourcePresent(record: unknown): boolean {
	if (!isPlainRecord(record)) return false;
	const source = record.source;
	if (isPlainRecord(source)) {
		for (const key of ["file", "url", "doi", "arxiv", "citationKey", "path", "name", "title"] as const) {
			if (nonEmptyString(source[key]) !== null) return true;
		}
		return false;
	}
	const text = nonEmptyString(source);
	return text !== null && text !== "unspecified";
}

export function resolveClaimReadDepth(record: unknown): string | null {
	if (!isPlainRecord(record)) return null;
	const readDepth = nonEmptyString(record.readDepth);
	if (readDepth !== null) return readDepth.toLowerCase();
	const sourceKind = nonEmptyString(record.sourceKind);
	return sourceKind !== null ? sourceKind.toLowerCase() : null;
}

export function claimDepthIsInsufficientForVerdict(record: unknown, verdict: ClaimSourceVerdict | null): boolean {
	if (!claimVerdictRequiresEvidence(verdict)) return false;
	if (!isPlainRecord(record)) return false;
	for (const key of ["readDepth", "sourceKind"] as const) {
		const value = nonEmptyString(record[key]);
		if (value === null) continue;
		const lowered = value.toLowerCase();
		if (CLAIM_SOURCE_LOW_DEPTHS.has(lowered) || !CLAIM_SOURCE_SUFFICIENT_DEPTHS.has(lowered)) return true;
	}
	return false;
}

export function normalizeClaimDepthValue(value: unknown): string | null {
	const text = nonEmptyString(value);
	if (text === null) return null;
	const lowered = text.toLowerCase();
	if (!(CLAIM_SOURCE_READ_DEPTHS as readonly string[]).includes(lowered)) return null;
	return lowered;
}

export interface QuoteRelocationResult {
	readonly status: "exact" | "normalized" | "fallback" | "missing";
	readonly line: number | null;
	readonly offset: number | null;
	readonly candidates: readonly { readonly excerpt: string; readonly line: number; readonly similarity: number }[];
}

function lineAtTextOffset(text: string, offset: number): number {
	let line = 1;
	for (let index = 0; index < offset && index < text.length; index += 1) {
		if (text[index] === "\n") line += 1;
	}
	return line;
}

function quoteTokens(text: string): Set<string> {
	const tokens = new Set<string>();
	for (const match of text.toLowerCase().matchAll(/[a-z]{3,}/g)) tokens.add(match[0]);
	for (const match of text.matchAll(/[\u4e00-\u9fff]{2,}/g)) tokens.add(match[0]);
	return tokens;
}

/** Deterministic offline quote relocation in a source text (exact -> normalized -> fallback -> missing). */
export function relocateQuoteInText(text: string, quote: string): QuoteRelocationResult {
	if (text.length === 0 || quote.length === 0) {
		return { status: "missing", line: null, offset: null, candidates: [] };
	}
	const exactIndex = text.indexOf(quote);
	if (exactIndex >= 0) {
		return {
			status: "exact",
			line: lineAtTextOffset(text, exactIndex),
			offset: exactIndex,
			candidates: [],
		};
	}
	const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
	const normalizedText = normalize(text);
	const normalizedQuote = normalize(quote);
	if (normalizedQuote.length > 0 && normalizedText.includes(normalizedQuote)) {
		const anchor = normalizedQuote.split(" ")[0] ?? "";
		const anchorIndex = anchor.length > 0 ? text.indexOf(anchor) : -1;
		return {
			status: "normalized",
			line: anchorIndex >= 0 ? lineAtTextOffset(text, anchorIndex) : null,
			offset: anchorIndex >= 0 ? anchorIndex : null,
			candidates: [],
		};
	}
	const queryTokens = quoteTokens(quote);
	const candidates: { excerpt: string; line: number; similarity: number }[] = [];
	const paragraphPattern = /[^\n](?:[^\n]|\n(?!\s*\n))*/g;
	for (const match of text.matchAll(paragraphPattern)) {
		const excerpt = match[0];
		const excerptTokens = quoteTokens(excerpt);
		let overlap = 0;
		for (const token of queryTokens) if (excerptTokens.has(token)) overlap += 1;
		if (overlap <= 0) continue;
		candidates.push({
			excerpt: excerpt.replace(/\s+/g, " ").trim().slice(0, 300),
			line: lineAtTextOffset(text, match.index ?? 0),
			similarity: Number((overlap / Math.max(1, queryTokens.size)).toFixed(3)),
		});
	}
	candidates.sort((a, b) => b.similarity - a.similarity);
	const top = candidates.slice(0, 5);
	if (top.length > 0) {
		return { status: "fallback", line: top[0]!.line, offset: null, candidates: top };
	}
	return { status: "missing", line: null, offset: null, candidates: [] };
}

export interface ClaimSourceAudit {
	readonly ok: boolean;
	readonly findings: readonly HelperFinding[];
	readonly verdict: ClaimSourceVerdict | null;
	readonly hasLocator: boolean;
	readonly hasSource: boolean;
	readonly version: string | null;
	readonly readDepth: string | null;
	readonly quote: string | null;
	readonly notesAsEvidence: false;
	readonly warnings: readonly string[];
}

export interface BibKeyFinding extends HelperFinding {}

export interface BibKeyAuditReport {
	readonly ok: boolean;
	readonly findings: readonly BibKeyFinding[];
	readonly keys: readonly string[];
	readonly duplicateKeys: readonly string[];
	readonly missingKeyIndices: readonly number[];
	readonly warnings: readonly string[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function makeFinding(
	code: string,
	severity: HelperSeverity,
	message: string,
	locator: string,
	extra: {
		readonly field?: string;
		readonly expected?: unknown;
		readonly actual?: unknown;
		readonly details?: Readonly<Record<string, unknown>>;
	} = {},
): HelperFinding {
	return {
		code,
		severity,
		message,
		locator,
		...(extra.field !== undefined ? { field: extra.field } : {}),
		...(extra.expected !== undefined ? { expected: extra.expected } : {}),
		...(extra.actual !== undefined ? { actual: extra.actual } : {}),
		...(extra.details !== undefined ? { details: extra.details } : {}),
	};
}

/**
 * Check biography citation keys for missing, duplicate and malformed key shapes.
 * Accepts an array of entry objects/raw strings or `{ entries: [...] }`.
 */
export function auditBibEntries(
	input: readonly unknown[] | { readonly entries?: readonly unknown[] },
): BibKeyAuditReport {
	const findings: BibKeyFinding[] = [];
	const keys: string[] = [];
	const duplicateKeys: string[] = [];
	const missingKeyIndices: number[] = [];
	const warnings: string[] = [];
	const entries = Array.isArray(input)
		? input
		: isPlainRecord(input) && Array.isArray(input.entries)
			? input.entries
			: null;

	if (entries === null) {
		findings.push(
			makeFinding("BIB_ENTRY_INVALID", "important", "Bib entries input must be an array or { entries }.", "bib", {
				expected: "array of entries",
				actual: typeof input,
			}),
		);
		return { ok: false, findings, keys, duplicateKeys, missingKeyIndices, warnings };
	}

	const firstSeen = new Map<string, number>();
	const keyFormat = /^[A-Za-z][A-Za-z0-9_.:-]*$/;

	entries.forEach((rawEntry, index) => {
		let key: string | null = null;
		let hadKeyField = false;
		if (typeof rawEntry === "string") {
			const m = rawEntry.match(/@\s*[A-Za-z]+\s*\{\s*([^,\s{}]*)\s*,/);
			if (m) {
				hadKeyField = true;
				key = nonEmptyString(m[1]);
			}
		} else if (isPlainRecord(rawEntry)) {
			const rawKey = rawEntry.key ?? rawEntry.citationKey ?? rawEntry.id;
			if (rawKey !== undefined) {
				hadKeyField = true;
				key = nonEmptyString(rawKey);
			}
		} else {
			findings.push(
				makeFinding(
					"BIB_ENTRY_INVALID",
					"important",
					"Bib entry must be an object or BibTeX entry string.",
					`bib[${index}]`,
					{ expected: "object or BibTeX string", actual: typeof rawEntry },
				),
			);
			return;
		}

		if (key === null) {
			missingKeyIndices.push(index);
			findings.push(
				makeFinding(
					"BIB_KEY_MISSING",
					"important",
					hadKeyField ? "Bib key is empty." : "Bib entry is missing a citation key.",
					`bib[${index}].key`,
					{ expected: "non-empty citation key", actual: hadKeyField ? "" : null },
				),
			);
			return;
		}

		keys.push(key);
		if (!keyFormat.test(key)) {
			findings.push(
				makeFinding(
					"BIB_KEY_FORMAT",
					"reminder",
					"Bib key does not match the supported citation-key format.",
					`bib[${index}].key`,
					{ expected: "/^[A-Za-z][A-Za-z0-9_.:-]*$/", actual: key },
				),
			);
		}
		const first = firstSeen.get(key);
		if (first !== undefined) {
			if (!duplicateKeys.includes(key)) duplicateKeys.push(key);
			findings.push(
				makeFinding(
					"BIB_KEY_DUPLICATE",
					"important",
					`Duplicate bib key "${key}" (first seen at entry ${first}).`,
					`bib[${index}].key`,
					{ expected: "unique citation key", actual: key, details: { firstIndex: first, duplicateIndex: index } },
				),
			);
		} else {
			firstSeen.set(key, index);
		}
	});

	if (entries.length === 0) warnings.push("No bib entries were supplied.");
	const ok = !findings.some((finding) => finding.severity === "important");
	return { ok, findings, keys, duplicateKeys, missingKeyIndices, warnings };
}

/**
 * Structural validation for a claim-source record:
 * four-state verdict + non-empty source locator; notes are never evidence.
 */
export function auditClaimSourceRecord(record: unknown): ClaimSourceAudit {
	const findings: HelperFinding[] = [];
	const warnings: string[] = [];
	if (!isPlainRecord(record)) {
		findings.push(
			makeFinding("CLAIM_RECORD_INVALID", "important", "Claim-source record must be an object.", "claim-source", {
				expected: "object",
				actual: typeof record,
			}),
		);
		return {
			ok: false,
			findings,
			verdict: null,
			hasLocator: false,
			hasSource: false,
			version: null,
			readDepth: null,
			quote: null,
			notesAsEvidence: false,
			warnings,
		};
	}

	const rawVerdict = record.verdict;
	let verdict: ClaimSourceVerdict | null = null;
	if (typeof rawVerdict !== "string" || !(CLAIM_SOURCE_VERDICTS as readonly string[]).includes(rawVerdict)) {
		findings.push(
			makeFinding(
				"CLAIM_VERDICT_INVALID",
				"important",
				"Claim-source verdict must be one of supported/contradicted/insufficient/ambiguous.",
				"claim-source.verdict",
				{ expected: [...CLAIM_SOURCE_VERDICTS], actual: rawVerdict ?? null },
			),
		);
	} else {
		verdict = rawVerdict as ClaimSourceVerdict;
	}

	const locator = resolveClaimLocator(record);
	const hasLocator = locator !== null;
	const hasSource = resolveClaimSourcePresent(record);
	const requiresEvidence = claimVerdictRequiresEvidence(verdict);
	if (!hasLocator) {
		findings.push(
			makeFinding(
				"CLAIM_LOCATOR_MISSING",
				requiresEvidence ? "important" : "reminder",
				requiresEvidence
					? "supported/contradicted claim-source requires a non-empty locator (section/equation/table/figure/page)."
					: "claim-source has no locator; allowed for insufficient/ambiguous but should be supplied when available.",
				"claim-source.locator",
				{
					expected: requiresEvidence ? "non-empty locator" : "optional locator",
					actual: null,
					details: { hasLocator: false, verdict: verdict ?? null },
				},
			),
		);
		if (!requiresEvidence) {
			warnings.push("claim-source has no locator (hasLocator=false; insufficient/ambiguous verdict allowed).");
		}
	}
	if (requiresEvidence && !hasSource) {
		findings.push(
			makeFinding(
				"CLAIM_SOURCE_MISSING",
				"important",
				"supported/contradicted claim-source requires a non-empty named source.",
				"claim-source.source",
				{
					expected: "non-empty source",
					actual: record.source ?? null,
					details: { hasSource: false, verdict: verdict ?? null },
				},
			),
		);
	}

	let version: string | null = null;
	if (record.version !== undefined && record.version !== null) {
		const normalized = nonEmptyString(record.version);
		if (normalized === null || normalized.length > 80 || /[\u0000-\u001f\u007f]/.test(normalized)) {
			findings.push(
				makeFinding(
					"CLAIM_VERSION_INVALID",
					"important",
					"claim-source version must be a bounded non-empty string.",
					"claim-source.version",
					{ expected: "non-empty string (<=80 chars)", actual: record.version },
				),
			);
		} else {
			version = normalized;
		}
	}

	const depthValues: Record<string, string | null> = {
		readDepth: null,
		sourceKind: null,
	};
	for (const field of ["readDepth", "sourceKind"] as const) {
		const rawValue = record[field];
		if (rawValue === undefined || rawValue === null) continue;
		const normalized = normalizeClaimDepthValue(rawValue);
		if (normalized === null) {
			findings.push(
				makeFinding(
					"CLAIM_READ_DEPTH_INVALID",
					"important",
					`claim-source ${field} must be a safe lowercase token such as metadata-only/abstract/full-text/supplement/program-output.`,
					`claim-source.${field}`,
					{ expected: [...CLAIM_SOURCE_READ_DEPTHS], actual: rawValue },
				),
			);
		} else {
			depthValues[field] = normalized;
		}
	}
	const readDepth = depthValues.readDepth ?? depthValues.sourceKind;
	if (requiresEvidence && readDepth === null)
		warnings.push("Reading depth unknown. Verify the original source before relying on this verdict.");
	if (requiresEvidence && claimDepthIsInsufficientForVerdict(record, verdict)) {
		findings.push(
			makeFinding(
				"CLAIM_READ_DEPTH_INSUFFICIENT",
				"important",
				"metadata-only/abstract sources cannot support or contradict a claim; mark insufficient/ambiguous or obtain full text with locator.",
				"claim-source.readDepth",
				{
					expected: "full-text/supplement/program-output for supported/contradicted",
					actual: { readDepth: depthValues.readDepth, sourceKind: depthValues.sourceKind },
					details: { verdict: verdict ?? null },
				},
			),
		);
	}

	let quote: string | null = null;
	if (record.quote !== undefined && record.quote !== null) {
		if (typeof record.quote !== "string") {
			findings.push(
				makeFinding(
					"CLAIM_QUOTE_INVALID",
					"important",
					"claim-source quote must be a string.",
					"claim-source.quote",
					{ expected: "bounded non-empty string", actual: typeof record.quote },
				),
			);
		} else {
			const trimmed = record.quote.trim();
			if (
				trimmed.length === 0 ||
				trimmed.length > 4000 ||
				/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed)
			) {
				findings.push(
					makeFinding(
						"CLAIM_QUOTE_INVALID",
						"important",
						"claim-source quote must be a bounded non-empty string (<=4000 chars).",
						"claim-source.quote",
						{ expected: "bounded non-empty string", actual: trimmed.slice(0, 120) },
					),
				);
			} else {
				quote = trimmed;
			}
		}
	}

	for (const field of ["context", "contentHash"] as const) {
		const rawValue = record[field];
		if (rawValue === undefined || rawValue === null) continue;
		if (typeof rawValue !== "string" || rawValue.trim().length === 0 || rawValue.length > 4000) {
			findings.push(
				makeFinding(
					field === "context" ? "CLAIM_CONTEXT_INVALID" : "CLAIM_CONTENT_HASH_INVALID",
					"important",
					`claim-source ${field} must be a non-empty bounded string.`,
					`claim-source.${field}`,
					{ expected: "non-empty string", actual: typeof rawValue },
				),
			);
		}
	}
	if (record.retrievedAt !== undefined && record.retrievedAt !== null) {
		if (
			typeof record.retrievedAt !== "string" ||
			record.retrievedAt.trim().length === 0 ||
			record.retrievedAt.length > 80 ||
			Number.isNaN(Date.parse(record.retrievedAt))
		) {
			findings.push(
				makeFinding(
					"CLAIM_RETRIEVED_AT_INVALID",
					"important",
					"claim-source retrievedAt must be an ISO/parseable timestamp string.",
					"claim-source.retrievedAt",
					{ expected: "ISO timestamp", actual: record.retrievedAt },
				),
			);
		}
	}
	if (record.supersedes !== undefined && record.supersedes !== null) {
		if (typeof record.supersedes !== "string" || !CLAIM_ID_PATTERN.test(record.supersedes)) {
			findings.push(
				makeFinding(
					"CLAIM_SUPERSEDES_INVALID",
					"important",
					"claim-source supersedes must be a safe claimId identifier.",
					"claim-source.supersedes",
					{ expected: "safe claimId", actual: record.supersedes },
				),
			);
		}
	}

	const notes = nonEmptyString(record.notes) ?? (typeof record.notes === "string" ? record.notes.trim() : null);
	const notesPresent = notes !== null && notes.length > 0;
	const evidenceFieldPresent =
		Object.hasOwn(record, "evidence") && record.evidence !== undefined && record.evidence !== null;
	const explicitNotesAsEvidence =
		record.notesAsEvidence === true || record.notesIsEvidence === true || record.notesAreNotEvidence === false;

	if (evidenceFieldPresent || explicitNotesAsEvidence) {
		findings.push(
			makeFinding(
				"CLAIM_NOTES_AS_EVIDENCE",
				"important",
				"Notes are pending-check leads only and cannot be used as evidence; provide a source with locator.",
				"claim-source.notes",
				{ expected: "source with locator", actual: { evidence: record.evidence ?? null, notes } },
			),
		);
	} else if (!hasLocator && notesPresent && requiresEvidence) {
		findings.push(
			makeFinding(
				"CLAIM_NOTES_NOT_EVIDENCE",
				"important",
				"Notes alone cannot replace a source locator; mark claim as unverified or provide locator.",
				"claim-source.notes",
				{ expected: "source locator", actual: "notes only" },
			),
		);
	} else if (notesPresent) {
		warnings.push("Claim notes are pending-check sources only and are not treated as evidence.");
	}

	if (record.claim !== undefined) {
		if (!nonEmptyString(record.claim)) {
			findings.push(
				makeFinding("CLAIM_TEXT_INVALID", "reminder", "Claim text is empty.", "claim-source.claim", {
					expected: "non-empty claim text",
					actual: record.claim,
				}),
			);
		}
	}

	const ok = !findings.some((finding) => finding.severity === "important");
	return {
		ok,
		findings,
		verdict,
		hasLocator,
		hasSource,
		version,
		readDepth,
		quote,
		notesAsEvidence: false,
		warnings,
	};
}
