// Pure deterministic report/source numeric consistency check.
// Extracted/adapted from Wave 5 tex helpers; offline only, no I/O.

import type { WorkflowResult } from "../contracts/ports.ts";

import { fail, okRead } from "../result.ts";

// ---------------------------------------------------------------------------
// Pure numeric extraction and report/source number consistency check.

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type NumberKind = "decimal" | "scientific" | "percent" | "unit";

export interface ExtractedNumber {
	readonly raw: string;
	readonly value: number;
	readonly unit?: string;
	readonly kind: NumberKind;
	readonly offset: number;
}

export type NumberFindingStatus = "matched" | "whitelisted" | "mismatched" | "missing_source";

export interface NumberFinding {
	readonly status: NumberFindingStatus;
	readonly kind: NumberKind;
	readonly raw: string;
	readonly value: number;
	readonly unit?: string;
	readonly offset: number;
	readonly matchedSourceRaw?: string;
	readonly matchedSourceValue?: number;
	readonly matchedSourceOffset?: number;
	readonly closestSourceRaw?: string;
	readonly closestSourceValue?: number;
	readonly closestSourceOffset?: number;
	readonly delta?: number;
	readonly reason?: string;
}

export interface ReportNumberTolerance {
	readonly relative?: number;
	readonly absolute?: number;
}

export interface ReportNumbersInput {
	readonly reportText: string;
	readonly sourceText?: string;
	readonly dataText?: string;
	readonly whitelist?: readonly (string | number)[];
	readonly tolerance?: ReportNumberTolerance;
}

export interface NumberCheckSummary {
	readonly totalReportNumbers: number;
	readonly totalSourceNumbers: number;
	readonly matched: number;
	readonly whitelisted: number;
	readonly mismatched: number;
	readonly missingSource: number;
}

export interface NumberCheckReport {
	readonly reportNumbers: readonly ExtractedNumber[];
	readonly sourceNumbers: readonly ExtractedNumber[];
	readonly findings: readonly NumberFinding[];
	readonly matched: readonly NumberFinding[];
	readonly mismatched: readonly NumberFinding[];
	readonly missingSource: readonly NumberFinding[];
	readonly whitelisted: readonly NumberFinding[];
	readonly warnings: readonly string[];
	readonly summary: NumberCheckSummary;
}

const UNIT_TOKENS = [
	"GeV",
	"TeV",
	"MeV",
	"keV",
	"GHz",
	"MHz",
	"kHz",
	"THz",
	"GPa",
	"MPa",
	"kPa",
	"mmol",
	"µmol",
	"μmol",
	"kg",
	"km",
	"cm",
	"mm",
	"µm",
	"μm",
	"nm",
	"pm",
	"fm",
	"ms",
	"µs",
	"μs",
	"ns",
	"ps",
	"fs",
	"mK",
	"µK",
	"μK",
	"mL",
	"µL",
	"μL",
	"kJ",
	"MJ",
	"kW",
	"MW",
	"mV",
	"kV",
	"mA",
	"µA",
	"μA",
	"years",
	"year",
	"min",
	"day",
	"hr",
	"deg",
	"rad",
	"dB",
	"sr",
	"bit",
	"byte",
	"KB",
	"MB",
	"GB",
	"TB",
	"eV",
	"Hz",
	"Pa",
	"mol",
	"mM",
	"µM",
	"μM",
	"mg",
	"µg",
	"μg",
	"m",
	"s",
	"g",
	"K",
	"J",
	"W",
	"V",
	"A",
	"M",
	"L",
	"h",
	"c",
	"ohm",
	"Ω",
	"Å",
].sort((a, b) => b.length - a.length);

const UNIT_PATTERN = `(?:${UNIT_TOKENS.join("|")})(?:[ \\t]?[/·][ \\t]?(?:${UNIT_TOKENS.join("|")}))?(?:\\^[+-]?\\d+)?`;

const NUMBER_CORE = "[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)";

const NUMBER_TOKEN_SOURCE = `(?<![A-Za-z0-9_])(${NUMBER_CORE}(?:[eE][+-]?\\d+)?(?:[ \\t\\u00a0]*(?:\\\\%|%|${UNIT_PATTERN}(?![A-Za-z])))?)(?![A-Za-z0-9_])`;

const NUMBER_PREFIX_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/;

const PROTECTED_LATEX_COMMAND_RE =
	/\\(?:cite[A-Za-z]*|nocite|ref|eqref|pageref|autoref|cref|Cref|nameref|label)\*?(?:\s*\[[^\]]*\])*\s*\{[^}]*\}/g;

const URL_RE = /https?:\/\/[^\s}]+/gi;

const WHITELIST_REPORT_KEYS = new Set(["reportText", "sourceText", "dataText", "whitelist", "tolerance"]);

function maskProtectedText(text: string): string {
	return text
		.replace(PROTECTED_LATEX_COMMAND_RE, (match) => match.replace(/\S/g, " "))
		.replace(URL_RE, (match) => match.replace(/\S/g, " "));
}

function normalizeUnit(rawUnit: string): string {
	return rawUnit
		.replace(/\\%/g, "%")
		.replace(/\u00b5/g, "\u03bc")
		.trim()
		.replace(/\s+/g, "")
		.toLowerCase();
}

export function extractNumbersFromText(text: string): ExtractedNumber[] {
	const masked = maskProtectedText(text);
	const re = new RegExp(NUMBER_TOKEN_SOURCE, "g");
	const found: ExtractedNumber[] = [];
	for (const match of masked.matchAll(re)) {
		const raw = match[0];
		const numText = raw.match(NUMBER_PREFIX_RE)?.[0];
		if (numText === undefined) continue;
		const value = Number(numText);
		if (!Number.isFinite(value)) continue;
		const suffix = raw.slice(numText.length).trim();
		let kind: NumberKind;
		let unit: string | undefined;
		if (suffix === "%" || suffix === "\\%") {
			kind = "percent";
			unit = "%";
		} else if (suffix.length > 0) {
			const normalized = normalizeUnit(suffix);
			unit = normalized;
			kind = /[eE]/.test(numText) ? "scientific" : "unit";
		} else {
			kind = /[eE]/.test(numText) ? "scientific" : "decimal";
		}
		found.push({
			raw,
			value,
			...(unit !== undefined ? { unit } : {}),
			kind,
			offset: match.index ?? 0,
		});
	}
	return found;
}

function parseTolerance(value: unknown): { readonly relative: number; readonly absolute: number } | null {
	if (value === undefined) return { relative: 0, absolute: 0 };
	if (!isRecord(value)) return null;
	for (const key of Object.keys(value)) {
		if (key !== "relative" && key !== "absolute") return null;
	}
	const relative = value.relative === undefined ? 0 : value.relative;
	const absolute = value.absolute === undefined ? 0 : value.absolute;
	if (typeof relative !== "number" || !Number.isFinite(relative) || relative < 0) return null;
	if (typeof absolute !== "number" || !Number.isFinite(absolute) || absolute < 0) return null;
	return { relative, absolute };
}

function withinTolerance(
	a: number,
	b: number,
	tolerance: { readonly relative: number; readonly absolute: number },
): boolean {
	const limit = tolerance.absolute + tolerance.relative * Math.max(Math.abs(a), Math.abs(b));
	return Math.abs(a - b) <= limit;
}

interface WhitelistEntry {
	readonly value: number;
	readonly unit?: string;
}

function parseWhitelistEntry(entry: unknown): WhitelistEntry | null {
	if (typeof entry === "number") {
		return Number.isFinite(entry) ? { value: entry } : null;
	}
	if (typeof entry === "string") {
		const trimmed = entry.trim();
		if (trimmed.length === 0) return null;
		const extracted = extractNumbersFromText(trimmed);
		if (extracted.length !== 1) return null;
		const token = extracted[0];
		return token.unit !== undefined ? { value: token.value, unit: token.unit } : { value: token.value };
	}
	return null;
}

function whitelistMatches(
	token: ExtractedNumber,
	entry: WhitelistEntry,
	tolerance: { readonly relative: number; readonly absolute: number },
): boolean {
	if (!withinTolerance(token.value, entry.value, tolerance)) return false;
	if (entry.unit === undefined) return true;
	if (entry.unit === "%") return token.kind === "percent";
	return token.unit === entry.unit;
}

function unitCategory(token: ExtractedNumber): string {
	if (token.kind === "percent") return "%";
	return token.unit ?? "";
}

function unitsCompatible(token: ExtractedNumber, source: ExtractedNumber): boolean {
	if (token.kind === "percent" || source.kind === "percent") {
		return token.kind === "percent" && source.kind === "percent";
	}
	if (token.unit !== undefined && source.unit !== undefined) {
		return token.unit === source.unit;
	}
	return true;
}

function findingFromToken(
	status: NumberFindingStatus,
	token: ExtractedNumber,
	extra: Partial<NumberFinding> = {},
): NumberFinding {
	return {
		status,
		kind: token.kind,
		raw: token.raw,
		value: token.value,
		...(token.unit !== undefined ? { unit: token.unit } : {}),
		offset: token.offset,
		...extra,
	};
}

export function verifyReportNumbers(input: ReportNumbersInput): WorkflowResult<NumberCheckReport> {
	if (!isRecord(input)) {
		return fail("INVALID_INPUT", "report number check input must be an object", { reason: "invalid_input" });
	}
	for (const key of Object.keys(input)) {
		if (!WHITELIST_REPORT_KEYS.has(key)) {
			return fail("INVALID_INPUT", `unknown report number check field: ${key}`, {
				reason: "unknown_field",
				field: key,
			});
		}
	}
	const reportText = input.reportText;
	if (typeof reportText !== "string") {
		return fail("INVALID_INPUT", "reportText must be a string", { reason: "invalid_report_text" });
	}
	const sourceText = input.sourceText;
	if (sourceText !== undefined && typeof sourceText !== "string") {
		return fail("INVALID_INPUT", "sourceText must be a string when provided", { reason: "invalid_source_text" });
	}
	const dataText = input.dataText;
	if (dataText !== undefined && typeof dataText !== "string") {
		return fail("INVALID_INPUT", "dataText must be a string when provided", { reason: "invalid_data_text" });
	}
	const tolerance = parseTolerance(input.tolerance);
	if (tolerance === null) {
		return fail("INVALID_INPUT", "tolerance must contain non-negative finite relative/absolute values", {
			reason: "invalid_tolerance",
		});
	}
	const whitelist: WhitelistEntry[] = [];
	if (input.whitelist !== undefined) {
		if (!Array.isArray(input.whitelist)) {
			return fail("INVALID_INPUT", "whitelist must be an array of numbers or number tokens", {
				reason: "invalid_whitelist",
			});
		}
		for (const entry of input.whitelist) {
			const parsed = parseWhitelistEntry(entry);
			if (parsed === null) {
				return fail("INVALID_INPUT", "whitelist entries must be finite numbers or single numeric tokens", {
					reason: "invalid_whitelist_entry",
				});
			}
			whitelist.push(parsed);
		}
	}

	const reportNumbers = extractNumbersFromText(reportText);
	const sourceParts: string[] = [];
	if (sourceText !== undefined) sourceParts.push(sourceText);
	if (dataText !== undefined) sourceParts.push(dataText);
	const sourceProvided = sourceParts.length > 0;
	const sourceNumbers = sourceParts.length > 0 ? extractNumbersFromText(sourceParts.join("\n")) : [];

	const findings: NumberFinding[] = [];
	const matched: NumberFinding[] = [];
	const mismatched: NumberFinding[] = [];
	const missingSource: NumberFinding[] = [];
	const whitelisted: NumberFinding[] = [];

	for (const token of reportNumbers) {
		const allowed = whitelist.find((entry) => whitelistMatches(token, entry, tolerance));
		if (allowed !== undefined) {
			const finding = findingFromToken("whitelisted", token, { reason: "whitelisted" });
			whitelisted.push(finding);
			findings.push(finding);
			continue;
		}
		if (sourceNumbers.length === 0) {
			const finding = findingFromToken("missing_source", token, {
				reason: sourceProvided ? "source_has_no_numbers" : "source_not_provided",
			});
			missingSource.push(finding);
			findings.push(finding);
			continue;
		}
		let bestMatch: ExtractedNumber | null = null;
		let bestMatchDiff = Number.POSITIVE_INFINITY;
		for (const source of sourceNumbers) {
			if (!unitsCompatible(token, source)) continue;
			if (!withinTolerance(token.value, source.value, tolerance)) continue;
			const diff = Math.abs(token.value - source.value);
			if (diff < bestMatchDiff) {
				bestMatch = source;
				bestMatchDiff = diff;
			}
		}
		if (bestMatch !== null) {
			const finding = findingFromToken("matched", token, {
				matchedSourceRaw: bestMatch.raw,
				matchedSourceValue: bestMatch.value,
				matchedSourceOffset: bestMatch.offset,
				delta: token.value - bestMatch.value,
				reason: "value_and_unit_match",
			});
			matched.push(finding);
			findings.push(finding);
			continue;
		}
		// Check whether the value exists but the unit category differs.
		let unitMismatch: ExtractedNumber | null = null;
		for (const source of sourceNumbers) {
			if (unitsCompatible(token, source)) continue;
			if (withinTolerance(token.value, source.value, tolerance)) {
				unitMismatch = source;
				break;
			}
		}
		if (unitMismatch !== null) {
			const finding = findingFromToken("mismatched", token, {
				closestSourceRaw: unitMismatch.raw,
				closestSourceValue: unitMismatch.value,
				closestSourceOffset: unitMismatch.offset,
				delta: token.value - unitMismatch.value,
				reason: "unit_mismatch",
			});
			mismatched.push(finding);
			findings.push(finding);
			continue;
		}
		// Check same unit category for a numeric mismatch.
		const category = unitCategory(token);
		let closest: ExtractedNumber | null = null;
		let closestDiff = Number.POSITIVE_INFINITY;
		for (const source of sourceNumbers) {
			if (unitCategory(source) !== category) continue;
			const diff = Math.abs(token.value - source.value);
			if (diff < closestDiff) {
				closest = source;
				closestDiff = diff;
			}
		}
		if (closest !== null) {
			const finding = findingFromToken("mismatched", token, {
				closestSourceRaw: closest.raw,
				closestSourceValue: closest.value,
				closestSourceOffset: closest.offset,
				delta: token.value - closest.value,
				reason: "value_mismatch",
			});
			mismatched.push(finding);
			findings.push(finding);
			continue;
		}
		const finding = findingFromToken("missing_source", token, { reason: "no_comparable_source_number" });
		missingSource.push(finding);
		findings.push(finding);
	}

	const warnings: string[] = [];
	if (reportNumbers.length === 0) warnings.push("no report numbers found");
	if (!sourceProvided) warnings.push("source text/data not provided");
	else if (sourceNumbers.length === 0) warnings.push("no source numbers found");
	if (missingSource.length > 0 && sourceNumbers.length > 0) {
		warnings.push(`${missingSource.length} report number(s) had no comparable source number`);
	}
	const report: NumberCheckReport = {
		reportNumbers,
		sourceNumbers,
		findings,
		matched,
		mismatched,
		missingSource,
		whitelisted,
		warnings,
		summary: {
			totalReportNumbers: reportNumbers.length,
			totalSourceNumbers: sourceNumbers.length,
			matched: matched.length,
			whitelisted: whitelisted.length,
			mismatched: mismatched.length,
			missingSource: missingSource.length,
		},
	};
	return okRead(report);
}
