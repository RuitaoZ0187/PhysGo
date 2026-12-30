// Pure deterministic translation consistency and hard-invariant checks.
// Offline only: no I/O, no process, no network.

import type { WorkflowResult } from "../contracts/ports.ts";

import { fail, okRead } from "../result.ts";

import { type ExtractedNumber, extractNumbersFromText } from "./numbers.ts";

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Translation consistency check (read-only pure checks).

export type TranslationFindingSeverity = "error" | "warning";

export interface TranslationFinding {
	readonly code: string;
	readonly severity: TranslationFindingSeverity;
	readonly message: string;
	readonly command?: string;
	readonly key?: string;
	readonly environment?: string;
	readonly details?: Readonly<Record<string, unknown>>;
}

export interface TranslationCheckInput {
	readonly sourceTex: string;
	readonly translatedTex: string;
	readonly glossary?: Readonly<Record<string, string>>;
	/** Source terms that are mandatory (missing target term becomes an error). */
	readonly requiredTerms?: readonly string[];
}

export interface TranslationCheckReport {
	readonly ok: boolean;
	readonly findings: readonly TranslationFinding[];
	readonly warnings: readonly string[];
	readonly summary: {
		readonly errors: number;
		readonly warnings: number;
		readonly sourceCites: readonly string[];
		readonly translatedCites: readonly string[];
		readonly sourceRefs: readonly string[];
		readonly translatedRefs: readonly string[];
		readonly sourceLabels: readonly string[];
		readonly translatedLabels: readonly string[];
		readonly sourceSections: Readonly<Record<string, number>>;
		readonly translatedSections: Readonly<Record<string, number>>;
	};
}

const CITE_COMMAND_NAMES = [
	"cite",
	"citep",
	"citet",
	"citealp",
	"citealt",
	"citeauthor",
	"citeyear",
	"citeyearpar",
	"nocite",
	"parencite",
	"textcite",
	"autocite",
	"footcite",
	"smartcite",
	"supercite",
	"fullcite",
	"footfullcite",
	"citenum",
	"citetitle",
	"notecite",
	"volcite",
	"parencites",
	"textcites",
	"autocites",
	"footcites",
	"smartcites",
] as const;

const CITE_COMMAND_RE = new RegExp(
	`\\\\(?:${CITE_COMMAND_NAMES.join("|")})\\*?(?:\\s*\\[[^\\]]*\\])*\\s*\\{([^}]*)\\}`,
	"g",
);

const REF_COMMAND_RE = /\\(?:ref|eqref|pageref|autoref|cref|Cref|nameref|vref)\*?(?:\s*\[[^\]]*\])*\s*\{([^}]*)\}/g;

const LABEL_COMMAND_RE = /\\label\s*\{([^}]*)\}/g;

const ENVIRONMENT_COMMAND_RE = /\\(begin|end)\s*\{([^}]*)\}/g;

const SECTION_COMMAND_RE = /\\(part|chapter|section|subsection|subsubsection|paragraph|subparagraph)\*?(?![A-Za-z])/g;

const LATEX_COMMAND_RE = /\\([A-Za-z@]+)/g;

const PROTECTED_TARGET_RE =
	/\\(?:input|include|includegraphics|usepackage|documentclass|bibliography|bibliographystyle|addbibresource|addglobalbib|inputminted|lstinputlisting|includepdf)\*?(?:\s*\[[^\]]*\])*\s*\{([^}]*)\}/g;

const STRUCTURAL_COMMANDS = new Set([
	"cite",
	"citep",
	"citet",
	"citealp",
	"citealt",
	"citeauthor",
	"citeyear",
	"citeyearpar",
	"nocite",
	"parencite",
	"textcite",
	"autocite",
	"footcite",
	"smartcite",
	"supercite",
	"fullcite",
	"footfullcite",
	"citenum",
	"citetitle",
	"notecite",
	"volcite",
	"parencites",
	"textcites",
	"autocites",
	"footcites",
	"smartcites",
	"ref",
	"eqref",
	"pageref",
	"autoref",
	"cref",
	"Cref",
	"nameref",
	"vref",
	"label",
	"begin",
	"end",
	"part",
	"chapter",
	"section",
	"subsection",
	"subsubsection",
	"paragraph",
	"subparagraph",
]);

const TRANSLATION_INPUT_KEYS = new Set(["sourceTex", "translatedTex", "glossary", "requiredTerms"]);

// ---------------------------------------------------------------------------
// Structural segmentation for incremental translation and per-entry status.

export type DerivedTranslationStatus = "fresh" | "stale" | "manual" | "conflict" | "missing" | "restructured";

export interface TexSegment {
	readonly key: string;
	readonly kind: "body" | "section";
	readonly sectionCommand: string | null;
	readonly sectionLevel: number | null;
	readonly text: string;
	readonly core: string;
}

export interface SegmentedTex {
	readonly raw: string;
	readonly prefix: string;
	readonly bodyPrefix: string;
	readonly segments: readonly TexSegment[];
	readonly suffix: string;
	readonly hasDocumentEnv: boolean;
}

const SECTION_LEVELS: Readonly<Record<string, number>> = {
	part: 0,
	chapter: 1,
	section: 2,
	subsection: 3,
	subsubsection: 4,
	paragraph: 5,
	subparagraph: 6,
};

const SEGMENT_SECTION_RE = /\\(part|chapter|section|subsection|subsubsection|paragraph|subparagraph)\*?(?![A-Za-z])/g;

function isEscapedAt(text: string, index: number): boolean {
	let backslashes = 0;
	for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) backslashes += 1;
	return backslashes % 2 === 1;
}

function isInCommentAt(text: string, index: number): boolean {
	const lineStart = text.lastIndexOf("\n", index - 1) + 1;
	for (let i = lineStart; i < index; i += 1) {
		if (text[i] === "%" && !isEscapedAt(text, i)) return true;
	}
	return false;
}

function findFirstMatch(text: string, pattern: RegExp): RegExpExecArray | null {
	const re = new RegExp(pattern.source, pattern.flags);
	let match = re.exec(text);
	while (match !== null) {
		if (!isInCommentAt(text, match.index)) return match;
		if (match[0].length === 0) re.lastIndex += 1;
		match = re.exec(text);
	}
	return null;
}

function padIndex(value: number): string {
	return String(value).padStart(3, "0");
}

export function canonicalTexBlock(text: string): string {
	return (
		text
			.replace(/\r\n?/g, "\n")
			.replace(/\s+/g, " ")
			.trim()
			// CJK text has no word spaces; line wrapping between CJK characters must
			// not be treated as a semantic source edit.
			.replace(
				/(?<=[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef])\s+(?=[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef])/g,
				"",
			)
	);
}

export function segmentTex(raw: string): SegmentedTex {
	const beginMatch = findFirstMatch(raw, /\\begin\s*\{document\}/g);
	const prefix = beginMatch === null ? "" : raw.slice(0, beginMatch.index + beginMatch[0].length);
	const bodyStart = beginMatch === null ? 0 : beginMatch.index + beginMatch[0].length;
	const endMatch = findFirstMatch(raw.slice(bodyStart), /\\end\s*\{document\}/g);
	const bodyEnd = endMatch === null ? raw.length : bodyStart + endMatch.index;
	const suffix = endMatch === null ? "" : raw.slice(bodyEnd);
	const body = raw.slice(bodyStart, bodyEnd);
	const commands: { index: number; command: string; level: number }[] = [];
	const re = new RegExp(SEGMENT_SECTION_RE.source, SEGMENT_SECTION_RE.flags);
	let match = re.exec(body);
	while (match !== null) {
		if (isInCommentAt(body, match.index)) {
			match = re.exec(body);
			continue;
		}
		const command = match[1] ?? "section";
		commands.push({ index: match.index, command, level: SECTION_LEVELS[command] ?? 2 });
		match = re.exec(body);
	}
	const segments: TexSegment[] = [];
	let bodyPrefix = "";
	if (commands.length === 0) {
		const core = canonicalTexBlock(body);
		if (core.length > 0) {
			segments.push({
				key: "body-001",
				kind: "body",
				sectionCommand: null,
				sectionLevel: null,
				text: body,
				core,
			});
		} else {
			bodyPrefix = body;
		}
	} else {
		const firstIndex = commands[0]?.index ?? 0;
		if (firstIndex > 0) {
			const leading = body.slice(0, firstIndex);
			if (canonicalTexBlock(leading).length > 0) {
				segments.push({
					key: "intro-001",
					kind: "body",
					sectionCommand: null,
					sectionLevel: null,
					text: leading,
					core: canonicalTexBlock(leading),
				});
			} else {
				bodyPrefix = leading;
			}
		}
		for (let index = 0; index < commands.length; index += 1) {
			const start = commands[index]?.index ?? 0;
			const end = commands[index + 1]?.index ?? body.length;
			const text = body.slice(start, end);
			segments.push({
				key: `sec-${padIndex(index + 1)}`,
				kind: "section",
				sectionCommand: commands[index]?.command ?? "section",
				sectionLevel: commands[index]?.level ?? 2,
				text,
				core: canonicalTexBlock(text),
			});
		}
	}
	return { raw, prefix, bodyPrefix, segments, suffix, hasDocumentEnv: beginMatch !== null };
}

export function renderSegmentedTex(doc: SegmentedTex, segmentTexts: readonly string[]): string {
	const body = doc.bodyPrefix + segmentTexts.join("");
	return `${doc.prefix}${body}${doc.suffix}`;
}

export function sectionCommandToken(text: string): string {
	const stripped = text.replace(/^(?:\s|%[^\n]*\n)+/, "");
	const match = /^\\(part|chapter|section|subsection|subsubsection|paragraph|subparagraph)\*?(?![A-Za-z])/.exec(
		stripped,
	);
	return match === null ? "body" : (match[1] ?? "body");
}

export function locateSegment(
	doc: SegmentedTex,
	key: string,
	baseline: string,
): { readonly segment: TexSegment; readonly matchedBy: "key" | "baseline" } | null {
	const baselineCanonical = canonicalTexBlock(baseline);
	const byBaseline = doc.segments.find((segment) => canonicalTexBlock(segment.core) === baselineCanonical);
	if (byBaseline !== undefined) return { segment: byBaseline, matchedBy: "baseline" };
	const byKey = doc.segments.find((segment) => segment.key === key);
	if (byKey !== undefined) return { segment: byKey, matchedBy: "key" };
	return null;
}

export function extractBlockLabels(text: string): string[] {
	const clean = text.replace(/(^|[^\\])%[^\n]*/gm, "$1");
	const labels: string[] = [];
	const re = new RegExp(LABEL_COMMAND_RE.source, LABEL_COMMAND_RE.flags);
	for (const match of clean.matchAll(re)) {
		const key = (match[1] ?? "").trim();
		if (key.length > 0) labels.push(key);
	}
	return labels;
}

function extractHeadingSignature(text: string): string | null {
	const leading = text.replace(/^(?:\s|%[^\n]*\n)+/, "");
	const match =
		/^\\(part|chapter|section|subsection|subsubsection|paragraph|subparagraph)\*?\s*(?:\[[^\]]*\])?\s*\{/.exec(
			leading,
		);
	if (match === null) return null;
	const braceIndex = match[0].length - 1;
	const end = findBalancedBraceEnd(leading, braceIndex);
	if (end < 0) return null;
	return `${match[1] ?? "section"}:${leading.slice(braceIndex + 1, end - 1).trim()}`;
}

export function findSegmentForEntry(
	doc: SegmentedTex,
	entryKey: string,
	baseline: string,
): { readonly segment: TexSegment; readonly matchedBy: "baseline" | "label" | "heading" | "key" } | null {
	const baselineCanonical = canonicalTexBlock(baseline);
	const exact = doc.segments.find((segment) => canonicalTexBlock(segment.core) === baselineCanonical);
	if (exact !== undefined) return { segment: exact, matchedBy: "baseline" };
	const baselineLabels = extractBlockLabels(baseline);
	if (baselineLabels.length > 0) {
		const labelCounts = new Map<string, number>();
		for (const segment of doc.segments) {
			for (const label of new Set(extractBlockLabels(segment.core))) {
				labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
			}
		}
		const labelMatches = doc.segments.filter((segment) => {
			const labels = new Set(extractBlockLabels(segment.core));
			return baselineLabels.some((label) => labels.has(label) && labelCounts.get(label) === 1);
		});
		if (labelMatches.length === 1) return { segment: labelMatches[0] as TexSegment, matchedBy: "label" };
	}
	const headingSignature = extractHeadingSignature(baseline);
	if (headingSignature !== null) {
		const headingMatches = doc.segments.filter(
			(segment) => extractHeadingSignature(segment.core) === headingSignature,
		);
		if (headingMatches.length === 1) return { segment: headingMatches[0] as TexSegment, matchedBy: "heading" };
	}
	const byKey = doc.segments.find((segment) => segment.key === entryKey);
	if (byKey !== undefined) return { segment: byKey, matchedBy: "key" };
	return null;
}

export interface DerivedEntryStatus {
	readonly key: string;
	readonly status: DerivedTranslationStatus;
	readonly sourceChanged: boolean;
	readonly targetChanged: boolean;
	readonly sourceBaselineFound: boolean;
	readonly targetBaselineFound: boolean;
	readonly locatedSourceKey: string | null;
	readonly locatedTargetKey: string | null;
	readonly storedStatus: string | null;
	readonly reason: string | null;
}

export interface DerivedEntryStatusReport {
	readonly entries: readonly DerivedEntryStatus[];
	readonly structuralMismatch: boolean;
	readonly sourceSegmentCount: number;
	readonly targetSegmentCount: number;
	readonly summary: Readonly<Record<DerivedTranslationStatus, number>>;
}

export function deriveTranslationEntryStatuses(input: {
	readonly sourceTex: string;
	readonly translatedTex: string;
	readonly entries: readonly {
		readonly key: string;
		readonly source: string;
		readonly target: string;
		readonly status?: string;
	}[];
}): DerivedEntryStatusReport {
	const sourceDoc = segmentTex(input.sourceTex);
	const targetDoc = segmentTex(input.translatedTex);
	const locations = input.entries.map((entry) => ({
		entry,
		sourceLoc: findSegmentForEntry(sourceDoc, entry.key, entry.source),
		targetLoc: findSegmentForEntry(targetDoc, entry.key, entry.target),
	}));
	const matched = locations.filter((item) => item.sourceLoc !== null && item.targetLoc !== null);
	const sourceOrder = [...matched]
		.sort(
			(a, b) =>
				sourceDoc.segments.indexOf(a.sourceLoc?.segment as TexSegment) -
				sourceDoc.segments.indexOf(b.sourceLoc?.segment as TexSegment),
		)
		.map((item) => item.entry.key);
	const targetOrder = [...matched]
		.sort(
			(a, b) =>
				targetDoc.segments.indexOf(a.targetLoc?.segment as TexSegment) -
				targetDoc.segments.indexOf(b.targetLoc?.segment as TexSegment),
		)
		.map((item) => item.entry.key);
	const reordered = sourceOrder.join("|") !== targetOrder.join("|");
	const levelMismatch = matched.some((item) => {
		const sourceLevel = item.sourceLoc?.segment.sectionCommand ?? "body";
		const targetLevel = item.targetLoc?.segment.sectionCommand ?? "body";
		return (
			sourceLevel !== sectionCommandToken(item.entry.source) ||
			targetLevel !== sectionCommandToken(item.entry.target)
		);
	});
	const structuralMismatch = reordered || levelMismatch;
	const entries: DerivedEntryStatus[] = [];
	const summary: Record<DerivedTranslationStatus, number> = {
		fresh: 0,
		stale: 0,
		manual: 0,
		conflict: 0,
		missing: 0,
		restructured: 0,
	};
	for (const location of locations) {
		const { entry, sourceLoc, targetLoc } = location;
		const storedStatus = entry.status ?? null;
		let status: DerivedTranslationStatus;
		let sourceChanged = false;
		let targetChanged = false;
		let sourceBaselineFound = false;
		let targetBaselineFound = false;
		let reason: string | null = null;
		if (sourceLoc === null || targetLoc === null) {
			status = "missing";
			reason =
				sourceLoc === null && targetLoc === null
					? "source_and_target_baseline_not_located"
					: sourceLoc === null
						? "source_baseline_not_located"
						: "target_baseline_not_located";
		} else {
			sourceBaselineFound = canonicalTexBlock(sourceLoc.segment.core) === canonicalTexBlock(entry.source);
			targetBaselineFound = canonicalTexBlock(targetLoc.segment.core) === canonicalTexBlock(entry.target);
			sourceChanged = !sourceBaselineFound;
			targetChanged = !targetBaselineFound;
			if (structuralMismatch) {
				status = "restructured";
				reason = reordered ? "section_order_changed" : "section_level_changed";
			} else if (!sourceChanged && !targetChanged) {
				status = "fresh";
			} else if (!sourceChanged && targetChanged) {
				status = "manual";
				reason = "target_edited_since_baseline";
			} else if (sourceChanged && !targetChanged) {
				status = "stale";
				reason = "source_edited_since_baseline";
			} else {
				status = "conflict";
				reason = "source_and_target_edited_since_baseline";
			}
		}
		summary[status] += 1;
		entries.push({
			key: entry.key,
			status,
			sourceChanged,
			targetChanged,
			sourceBaselineFound,
			targetBaselineFound,
			locatedSourceKey: sourceLoc?.segment.key ?? null,
			locatedTargetKey: targetLoc?.segment.key ?? null,
			storedStatus,
			reason,
		});
	}
	return {
		entries,
		structuralMismatch,
		sourceSegmentCount: sourceDoc.segments.length,
		targetSegmentCount: targetDoc.segments.length,
		summary,
	};
}

function stripLatexComments(text: string): string {
	return text.replace(/(^|[^\\])%[^\n]*/gm, "$1");
}

function extractKeys(text: string, sourcePattern: RegExp, splitComma: boolean): string[] {
	const re = new RegExp(sourcePattern.source, sourcePattern.flags);
	const keys: string[] = [];
	for (const match of text.matchAll(re)) {
		const body = match[1] ?? "";
		const parts = splitComma ? body.split(",") : [body];
		for (const part of parts) {
			const key = part.trim();
			if (key.length > 0) keys.push(key);
		}
	}
	return keys;
}

function sortedUnique(values: readonly string[]): string[] {
	return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function countValues(values: readonly string[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
	return counts;
}

function countsToRecord(counts: ReadonlyMap<string, number>): Readonly<Record<string, number>> {
	const out: Record<string, number> = {};
	for (const key of [...counts.keys()].sort((a, b) => a.localeCompare(b))) {
		out[key] = counts.get(key) ?? 0;
	}
	return out;
}

interface EnvironmentToken {
	readonly kind: "begin" | "end";
	readonly name: string;
	readonly offset: number;
}

function extractEnvironmentTokens(text: string): EnvironmentToken[] {
	const re = new RegExp(ENVIRONMENT_COMMAND_RE.source, ENVIRONMENT_COMMAND_RE.flags);
	const tokens: EnvironmentToken[] = [];
	for (const match of text.matchAll(re)) {
		tokens.push({
			kind: match[1] === "begin" ? "begin" : "end",
			name: (match[2] ?? "").trim(),
			offset: match.index ?? 0,
		});
	}
	return tokens;
}

interface EnvironmentIssue {
	readonly kind: "unclosed" | "extra_end" | "mismatch";
	readonly environment: string;
	readonly expected?: string;
}

function analyzeEnvironmentBalance(tokens: readonly EnvironmentToken[]): EnvironmentIssue[] {
	const stack: string[] = [];
	const issues: EnvironmentIssue[] = [];
	for (const token of tokens) {
		if (token.kind === "begin") {
			stack.push(token.name);
			continue;
		}
		if (stack.length === 0) {
			issues.push({ kind: "extra_end", environment: token.name });
			continue;
		}
		const top = stack[stack.length - 1];
		if (top === token.name) {
			stack.pop();
			continue;
		}
		stack.pop();
		issues.push({ kind: "mismatch", environment: token.name, expected: top });
	}
	for (const name of stack) issues.push({ kind: "unclosed", environment: name });
	return issues;
}

function extractSectionLevels(text: string): string[] {
	const re = new RegExp(SECTION_COMMAND_RE.source, SECTION_COMMAND_RE.flags);
	const levels: string[] = [];
	for (const match of text.matchAll(re)) levels.push(match[1]);
	return levels;
}

function extractNonStructuralCommands(text: string): string[] {
	const re = new RegExp(LATEX_COMMAND_RE.source, LATEX_COMMAND_RE.flags);
	const commands: string[] = [];
	for (const match of text.matchAll(re)) {
		const name = match[1];
		if (!STRUCTURAL_COMMANDS.has(name)) commands.push(name);
	}
	return commands;
}

function extractProtectedTargets(text: string): string[] {
	const re = new RegExp(PROTECTED_TARGET_RE.source, PROTECTED_TARGET_RE.flags);
	const targets: string[] = [];
	for (const match of text.matchAll(re)) {
		const body = match[1] ?? "";
		for (const part of body.split(",")) {
			const target = part.trim();
			if (target.length > 0) targets.push(target);
		}
	}
	return targets;
}

function canonicalNumberValue(value: number): string {
	return Object.is(value, -0) ? "0" : String(value);
}

function numberUnitKey(token: ExtractedNumber): string {
	const unit = token.kind === "percent" ? "%" : (token.unit ?? "");
	return `${canonicalNumberValue(token.value)}|${unit}`;
}

interface NumberCountEntry {
	readonly count: number;
	readonly value: number;
	readonly unit: string;
	readonly raw: string;
}

function collectNumberCounts(tokens: readonly ExtractedNumber[]): Map<string, NumberCountEntry> {
	const counts = new Map<string, NumberCountEntry>();
	for (const token of tokens) {
		const key = numberUnitKey(token);
		const existing = counts.get(key);
		const unit = token.kind === "percent" ? "%" : (token.unit ?? "");
		if (existing === undefined) {
			counts.set(key, { count: 1, value: token.value, unit, raw: token.raw });
		} else {
			counts.set(key, { ...existing, count: existing.count + 1 });
		}
	}
	return counts;
}

function collectUnitDistribution(tokens: readonly ExtractedNumber[]): Map<string, Map<string, number>> {
	const distribution = new Map<string, Map<string, number>>();
	for (const token of tokens) {
		const valueKey = canonicalNumberValue(token.value);
		const unit = token.kind === "percent" ? "%" : (token.unit ?? "");
		let units = distribution.get(valueKey);
		if (units === undefined) {
			units = new Map<string, number>();
			distribution.set(valueKey, units);
		}
		units.set(unit, (units.get(unit) ?? 0) + 1);
	}
	return distribution;
}

function unitDistributionKey(units: ReadonlyMap<string, number>): string {
	return [...units.entries()]
		.sort((a, b) => a[0].localeCompare(b[0]))
		.map(([unit, count]) => `${unit}:${count}`)
		.join(",");
}

function maskSpan(chars: string[], start: number, end: number): void {
	for (let i = start; i < end && i < chars.length; i += 1) {
		if (chars[i] !== "\n") chars[i] = " ";
	}
}

function findBalancedBraceEnd(text: string, openIndex: number): number {
	let depth = 0;
	for (let i = openIndex; i < text.length; i += 1) {
		const ch = text[i];
		if (ch === "\\") {
			i += 1;
			continue;
		}
		if (ch === "%") {
			const newline = text.indexOf("\n", i);
			if (newline < 0) return -1;
			i = newline;
			continue;
		}
		if (ch === "{") depth += 1;
		else if (ch === "}") {
			depth -= 1;
			if (depth === 0) return i + 1;
		}
	}
	return -1;
}

function maskCodeSpans(text: string): string {
	const chars = text.split("");
	// \verb*?<delim>...<delim> and \lstinline variants: mask delimiters and code body.
	const verbRe = /\\(?:verb|lstinline)\*?(?:\[[^\]]*\])?([^\sA-Za-z])/g;
	for (const match of text.matchAll(verbRe)) {
		const delim = match[1] ?? "";
		if (delim.length === 0) continue;
		const start = match.index ?? 0;
		if (isInCommentAt(text, start)) continue;
		const bodyStart = start + match[0].length;
		let close = -1;
		for (let i = bodyStart; i < text.length && text[i] !== "\n"; i += 1) {
			if (text[i] === delim) {
				close = i;
				break;
			}
		}
		if (close >= 0) maskSpan(chars, start, close + 1);
	}
	// verbatim-like environment bodies: keep begin/end tokens, mask body.
	const envRe = /\\begin\{(verbatim\*?|lstlisting|minted)\}([\s\S]*?)\\end\{\1\}/g;
	for (const match of text.matchAll(envRe)) {
		const whole = match[0];
		const open = match[0].indexOf("}");
		const bodyStart = (match.index ?? 0) + open + 1;
		const bodyEnd = bodyStart + (match[2] ?? "").length;
		void whole;
		maskSpan(chars, bodyStart, bodyEnd);
	}
	// \texttt{...} bodies (balanced nested braces): keep outer braces, mask content.
	const textttRe = /\\texttt\s*\{/g;
	for (const match of text.matchAll(textttRe)) {
		const start = match.index ?? 0;
		if (isInCommentAt(text, start)) continue;
		const braceIndex = start + match[0].length - 1;
		const end = findBalancedBraceEnd(text, braceIndex);
		if (end > 0) maskSpan(chars, braceIndex + 1, end - 1);
	}
	return chars.join("");
}

interface MacroDefinition {
	readonly name: string;
	readonly arity: number;
	readonly body: string;
	readonly start: number;
	readonly end: number;
}

function extractMacroDefinitions(text: string): MacroDefinition[] {
	const defs: MacroDefinition[] = [];
	const headRe = /\\(?:newcommand|renewcommand|providecommand)\*?\s*/g;
	let match = headRe.exec(text);
	while (match !== null) {
		let cursor = match.index + match[0].length;
		while (/\s/.test(text[cursor] ?? "")) cursor += 1;
		let name = "";
		if (text[cursor] === "{") {
			cursor += 1;
			while (/\s/.test(text[cursor] ?? "")) cursor += 1;
			if (text[cursor] === "\\") {
				cursor += 1;
				const nameMatch = /^[A-Za-z@]+/.exec(text.slice(cursor));
				if (nameMatch !== null) {
					name = nameMatch[0];
					cursor += name.length;
				}
			}
			while (/\s/.test(text[cursor] ?? "")) cursor += 1;
			if (text[cursor] === "}") cursor += 1;
		} else if (text[cursor] === "\\") {
			cursor += 1;
			const nameMatch = /^[A-Za-z@]+/.exec(text.slice(cursor));
			if (nameMatch !== null) {
				name = nameMatch[0];
				cursor += name.length;
			}
		}
		if (name.length === 0) {
			match = headRe.exec(text);
			continue;
		}
		while (/\s/.test(text[cursor] ?? "")) cursor += 1;
		let arity = 0;
		if (text[cursor] === "[") {
			const close = text.indexOf("]", cursor + 1);
			if (close > 0) {
				const rawArity = text.slice(cursor + 1, close).trim();
				if (/^\d+$/.test(rawArity)) arity = Number(rawArity);
				cursor = close + 1;
				while (/\s/.test(text[cursor] ?? "")) cursor += 1;
			}
		}
		if (text[cursor] === "[") {
			const close = text.indexOf("]", cursor + 1);
			if (close > 0) {
				cursor = close + 1;
				while (/\s/.test(text[cursor] ?? "")) cursor += 1;
			}
		}
		if (text[cursor] === "{" && arity > 0) {
			const end = findBalancedBraceEnd(text, cursor);
			if (end > 0) {
				const body = text.slice(cursor + 1, end - 1);
				defs.push({ name, arity, body, start: match.index, end });
				cursor = end;
			}
		}
		headRe.lastIndex = Math.max(cursor, match.index + 1);
		match = headRe.exec(text);
	}
	return defs;
}

function readBracedArgument(text: string, start: number): { readonly content: string; readonly next: number } | null {
	let cursor = start;
	while (/\s/.test(text[cursor] ?? "")) cursor += 1;
	if (text[cursor] !== "{") return null;
	const end = findBalancedBraceEnd(text, cursor);
	if (end < 0) return null;
	return { content: text.slice(cursor + 1, end - 1), next: end };
}

function expandOneLayerMacros(text: string): { readonly text: string; readonly macros: readonly MacroDefinition[] } {
	const macros = extractMacroDefinitions(text);
	if (macros.length === 0) return { text, macros };
	const baseChars = text.split("");
	for (const macro of macros) maskSpan(baseChars, macro.start, macro.end);
	const baseText = baseChars.join("");
	const macroMap = new Map(macros.map((macro) => [macro.name, macro]));
	const usageRe = new RegExp(`\\\\(${macros.map((macro) => macro.name).join("|")})(?![A-Za-z@])`, "g");
	let out = "";
	let last = 0;
	let match = usageRe.exec(baseText);
	while (match !== null) {
		const start = match.index;
		if (isInCommentAt(baseText, start)) {
			match = usageRe.exec(baseText);
			continue;
		}
		const macro = macroMap.get(match[1] ?? "");
		if (macro === undefined) {
			match = usageRe.exec(baseText);
			continue;
		}
		const args: string[] = [];
		let cursor = start + match[0].length;
		let ok = true;
		for (let argIndex = 0; argIndex < macro.arity; argIndex += 1) {
			const parsed = readBracedArgument(baseText, cursor);
			if (parsed === null) {
				ok = false;
				break;
			}
			args.push(parsed.content);
			cursor = parsed.next;
		}
		if (!ok) {
			match = usageRe.exec(baseText);
			continue;
		}
		const replacement = macro.body.replace(/#([1-9])/g, (_, index: string) => args[Number(index) - 1] ?? "");
		out += baseText.slice(last, start) + replacement;
		last = cursor;
		usageRe.lastIndex = cursor;
		match = usageRe.exec(baseText);
	}
	out += baseText.slice(last);
	return { text: out, macros };
}

const KNOWN_CITE_NAMES = new Set<string>(CITE_COMMAND_NAMES);

function findUnresolvedCitationMacros(text: string, macros: readonly MacroDefinition[]): string[] {
	const defined = new Set(macros.map((macro) => macro.name));
	const unresolved = new Set<string>();
	const re = /\\([A-Za-z@]*cite[A-Za-z@]*)\*?/gi;
	let match = re.exec(text);
	while (match !== null) {
		if (isInCommentAt(text, match.index)) {
			match = re.exec(text);
			continue;
		}
		const name = match[1] ?? "";
		if (!KNOWN_CITE_NAMES.has(name) && !defined.has(name)) {
			let cursor = match.index + match[0].length;
			while (/\s/.test(text[cursor] ?? "")) cursor += 1;
			while (text[cursor] === "[") {
				const close = text.indexOf("]", cursor + 1);
				if (close < 0) break;
				cursor = close + 1;
				while (/\s/.test(text[cursor] ?? "")) cursor += 1;
			}
			if (text[cursor] === "{") unresolved.add(name);
		}
		match = re.exec(text);
	}
	return [...unresolved].sort((a, b) => a.localeCompare(b));
}

export interface MathExpression {
	readonly kind: "inline" | "display" | "environment";
	readonly environment: string | null;
	readonly tokens: readonly string[];
	readonly raw: string;
}

function tokenizeMathBody(body: string): string[] {
	const tokens: string[] = [];
	let i = 0;
	while (i < body.length) {
		const ch = body[i];
		if (/\s/.test(ch)) {
			i += 1;
			continue;
		}
		if (ch === "\\") {
			const match = /^\\[A-Za-z@]+|^\\./.exec(body.slice(i));
			if (match !== null) {
				tokens.push(match[0]);
				i += match[0].length;
				continue;
			}
		}
		tokens.push(ch);
		i += 1;
	}
	return tokens;
}

function findClosingDelimiter(text: string, start: number, closing: string): number {
	if (closing.length === 1) {
		for (let i = start; i < text.length; i += 1) {
			if (text[i] === "\\") {
				i += 1;
				continue;
			}
			if (text[i] === closing) return i;
		}
		return -1;
	}
	if (closing === "\\]" || closing === "\\)") {
		for (let i = start; i < text.length; i += 1) {
			if (text[i] === "\\") {
				if (text[i + 1] === closing[1]) return i;
				i += 1;
			}
		}
		return -1;
	}
	// closing === "$$"
	for (let i = start; i < text.length; i += 1) {
		if (text[i] === "\\") {
			i += 1;
			continue;
		}
		if (text[i] === "$" && text[i + 1] === "$") return i;
	}
	return -1;
}

export function extractMathExpressions(text: string): MathExpression[] {
	const found: { start: number; end: number; expression: MathExpression }[] = [];
	const working = text.split("");
	const envRe =
		/\\begin\{(equation\*?|align\*?|gather\*?|multline\*?|flalign\*?|alignat\*?|eqnarray\*?|displaymath|math)\}([\s\S]*?)\\end\{\1\}/g;
	let envMatch = envRe.exec(text);
	while (envMatch !== null) {
		const start = envMatch.index;
		const end = start + envMatch[0].length;
		if (!isInCommentAt(text, start)) {
			const body = envMatch[2] ?? "";
			found.push({
				start,
				end,
				expression: {
					kind: "environment",
					environment: envMatch[1] ?? null,
					tokens: tokenizeMathBody(body),
					raw: body,
				},
			});
			maskSpan(working, start, end);
		}
		envMatch = envRe.exec(text);
	}
	const scan = working.join("");
	let i = 0;
	while (i < scan.length) {
		const ch = scan[i];
		if (ch === "\\") {
			const next = scan[i + 1];
			if (next === "[") {
				const close = findClosingDelimiter(scan, i + 2, "\\]");
				if (close >= 0) {
					const body = scan.slice(i + 2, close);
					found.push({
						start: i,
						end: close + 2,
						expression: {
							kind: "display",
							environment: null,
							tokens: tokenizeMathBody(body),
							raw: body,
						},
					});
					maskSpan(working, i, close + 2);
					i = close + 2;
					continue;
				}
			} else if (next === "(") {
				const close = findClosingDelimiter(scan, i + 2, "\\)");
				if (close >= 0) {
					const body = scan.slice(i + 2, close);
					found.push({
						start: i,
						end: close + 2,
						expression: {
							kind: "inline",
							environment: null,
							tokens: tokenizeMathBody(body),
							raw: body,
						},
					});
					maskSpan(working, i, close + 2);
					i = close + 2;
					continue;
				}
			}
			i += 2;
			continue;
		}
		if (ch === "$") {
			if (scan[i + 1] === "$") {
				const close = findClosingDelimiter(scan, i + 2, "$$");
				if (close >= 0) {
					const body = scan.slice(i + 2, close);
					found.push({
						start: i,
						end: close + 2,
						expression: {
							kind: "display",
							environment: null,
							tokens: tokenizeMathBody(body),
							raw: body,
						},
					});
					maskSpan(working, i, close + 2);
					i = close + 2;
					continue;
				}
			} else {
				const close = findClosingDelimiter(scan, i + 1, "$");
				if (close >= 0) {
					const body = scan.slice(i + 1, close);
					found.push({
						start: i,
						end: close + 1,
						expression: {
							kind: "inline",
							environment: null,
							tokens: tokenizeMathBody(body),
							raw: body,
						},
					});
					maskSpan(working, i, close + 1);
					i = close + 1;
					continue;
				}
			}
		}
		i += 1;
	}
	// Re-scan masked working for remaining inline math after masking found expressions (not needed for common cases).
	found.sort((a, b) => a.start - b.start);
	return found.map((item) => item.expression);
}

function addKeySetFindings(
	findings: TranslationFinding[],
	sourceKeys: readonly string[],
	translatedKeys: readonly string[],
	kind: "CITE" | "REF" | "LABEL",
	command: "cite" | "ref" | "label",
): void {
	const sourceCounts = countValues(sourceKeys);
	const translatedCounts = countValues(translatedKeys);
	const keys = [...new Set([...sourceCounts.keys(), ...translatedCounts.keys()])].sort((a, b) => a.localeCompare(b));
	for (const key of keys) {
		const sourceCount = sourceCounts.get(key) ?? 0;
		const translatedCount = translatedCounts.get(key) ?? 0;
		if (sourceCount > 0 && translatedCount === 0) {
			findings.push({
				code: `${kind}_KEY_MISSING`,
				severity: "error",
				message: `${command} key missing from translated TeX: ${key}`,
				command,
				key,
				details: { key, sourceCount, translatedCount },
			});
		} else if (sourceCount === 0 && translatedCount > 0) {
			findings.push({
				code: `${kind}_KEY_EXTRA`,
				severity: "error",
				message: `${command} key extra in translated TeX: ${key}`,
				command,
				key,
				details: { key, sourceCount, translatedCount },
			});
		} else if (sourceCount !== translatedCount) {
			findings.push({
				code: `${kind}_KEY_COUNT_MISMATCH`,
				severity: "error",
				message: `${command} key count differs for ${key}: source ${sourceCount}, translated ${translatedCount}`,
				command,
				key,
				details: { key, sourceCount, translatedCount },
			});
		}
	}
}

export function checkTranslationConsistency(input: TranslationCheckInput): WorkflowResult<TranslationCheckReport> {
	if (!isRecord(input)) {
		return fail("INVALID_INPUT", "translation check input must be an object", { reason: "invalid_input" });
	}
	for (const key of Object.keys(input)) {
		if (!TRANSLATION_INPUT_KEYS.has(key)) {
			return fail("INVALID_INPUT", `unknown translation check field: ${key}`, {
				reason: "unknown_field",
				field: key,
			});
		}
	}
	const sourceTex = input.sourceTex;
	const translatedTex = input.translatedTex;
	if (typeof sourceTex !== "string") {
		return fail("INVALID_INPUT", "sourceTex must be a string", { reason: "invalid_source_tex" });
	}
	if (typeof translatedTex !== "string") {
		return fail("INVALID_INPUT", "translatedTex must be a string", { reason: "invalid_translated_tex" });
	}
	const requiredTermSet = new Set<string>();
	if (input.requiredTerms !== undefined) {
		if (!Array.isArray(input.requiredTerms) || input.requiredTerms.length > 300) {
			return fail("INVALID_INPUT", "requiredTerms must be a bounded string array", {
				reason: "invalid_required_terms",
			});
		}
		for (const item of input.requiredTerms) {
			if (
				typeof item !== "string" ||
				item.trim().length === 0 ||
				item.length > 200 ||
				CONTROL_CHAR_PATTERN.test(item)
			) {
				return fail("INVALID_INPUT", "requiredTerms entries must be non-empty safe strings", {
					reason: "invalid_required_terms",
				});
			}
			requiredTermSet.add(item);
		}
	}
	const glossaryEntries: Array<readonly [string, string]> = [];
	if (input.glossary !== undefined) {
		if (!isRecord(input.glossary)) {
			return fail("INVALID_INPUT", "glossary must be an object mapping source terms to target terms", {
				reason: "invalid_glossary",
			});
		}
		for (const [sourceTerm, targetTerm] of Object.entries(input.glossary)) {
			if (
				sourceTerm.trim().length === 0 ||
				typeof targetTerm !== "string" ||
				targetTerm.trim().length === 0 ||
				CONTROL_CHAR_PATTERN.test(sourceTerm) ||
				CONTROL_CHAR_PATTERN.test(targetTerm)
			) {
				return fail("INVALID_INPUT", "glossary entries must be non-empty strings without control characters", {
					reason: "invalid_glossary_entry",
				});
			}
			glossaryEntries.push([sourceTerm, targetTerm] as const);
		}
		glossaryEntries.sort((a, b) => a[0].localeCompare(b[0]));
	}

	const sourceExpansion = expandOneLayerMacros(maskCodeSpans(sourceTex));
	const translatedExpansion = expandOneLayerMacros(maskCodeSpans(translatedTex));
	const sourceClean = stripLatexComments(sourceExpansion.text);
	const translatedClean = stripLatexComments(translatedExpansion.text);
	const sourceCiteKeys = extractKeys(sourceClean, CITE_COMMAND_RE, true);
	const translatedCiteKeys = extractKeys(translatedClean, CITE_COMMAND_RE, true);
	const sourceRefKeys = extractKeys(sourceClean, REF_COMMAND_RE, true);
	const translatedRefKeys = extractKeys(translatedClean, REF_COMMAND_RE, true);
	const sourceLabelKeys = extractKeys(sourceClean, LABEL_COMMAND_RE, false);
	const translatedLabelKeys = extractKeys(translatedClean, LABEL_COMMAND_RE, false);
	const sourceCites = sortedUnique(sourceCiteKeys);
	const translatedCites = sortedUnique(translatedCiteKeys);
	const sourceRefs = sortedUnique(sourceRefKeys);
	const translatedRefs = sortedUnique(translatedRefKeys);
	const sourceLabels = sortedUnique(sourceLabelKeys);
	const translatedLabels = sortedUnique(translatedLabelKeys);

	const findings: TranslationFinding[] = [];
	addKeySetFindings(findings, sourceCiteKeys, translatedCiteKeys, "CITE", "cite");
	addKeySetFindings(findings, sourceRefKeys, translatedRefKeys, "REF", "ref");
	addKeySetFindings(findings, sourceLabelKeys, translatedLabelKeys, "LABEL", "label");
	for (const side of ["source", "translated"] as const) {
		const labels = side === "source" ? sourceLabelKeys : translatedLabelKeys;
		for (const [label, count] of countValues(labels)) {
			if (count > 1) {
				findings.push({
					code: "LABEL_DUPLICATE",
					severity: "error",
					message: `duplicate \\label{${label}} in ${side} TeX (${count} occurrences)`,
					key: label,
					command: "label",
					details: { side, label, count },
				});
			}
		}
	}
	for (const side of ["source", "translated"] as const) {
		const expansion = side === "source" ? sourceExpansion : translatedExpansion;
		for (const name of findUnresolvedCitationMacros(maskCodeSpans(expansion.text), expansion.macros)) {
			findings.push({
				code: "CITE_MACRO_UNRESOLVED",
				severity: "warning",
				message: `unrecognized citation-like macro \\${name} in ${side} TeX`,
				command: name,
				details: { side, command: name },
			});
		}
	}

	const sourceEnvTokens = extractEnvironmentTokens(sourceClean);
	const translatedEnvTokens = extractEnvironmentTokens(translatedClean);
	for (const side of ["source", "translated"] as const) {
		const tokens = side === "source" ? sourceEnvTokens : translatedEnvTokens;
		for (const issue of analyzeEnvironmentBalance(tokens)) {
			findings.push({
				code: "ENVIRONMENT_UNBALANCED",
				severity: "error",
				message: `${side} TeX has ${issue.kind} environment: ${issue.environment}`,
				environment: issue.environment,
				details: {
					side,
					issue: issue.kind,
					environment: issue.environment,
					...(issue.expected !== undefined ? { expected: issue.expected } : {}),
				},
			});
		}
	}
	const sourceEnvCounts = countValues(sourceEnvTokens.filter((t) => t.kind === "begin").map((t) => t.name));
	const translatedEnvCounts = countValues(translatedEnvTokens.filter((t) => t.kind === "begin").map((t) => t.name));
	const envNames = [...new Set([...sourceEnvCounts.keys(), ...translatedEnvCounts.keys()])].sort((a, b) =>
		a.localeCompare(b),
	);
	for (const name of envNames) {
		const sourceCount = sourceEnvCounts.get(name) ?? 0;
		const translatedCount = translatedEnvCounts.get(name) ?? 0;
		if (sourceCount !== translatedCount) {
			findings.push({
				code: "ENVIRONMENT_MISMATCH",
				severity: "error",
				message: `environment count differs for ${name}: source ${sourceCount}, translated ${translatedCount}`,
				environment: name,
				details: { environment: name, sourceCount, translatedCount },
			});
		}
	}

	const sourceLevels = extractSectionLevels(sourceClean);
	const translatedLevels = extractSectionLevels(translatedClean);
	const sourceSectionCounts = countValues(sourceLevels);
	const translatedSectionCounts = countValues(translatedLevels);
	const sectionLevels = [...new Set([...sourceSectionCounts.keys(), ...translatedSectionCounts.keys()])].sort((a, b) =>
		a.localeCompare(b),
	);
	for (const level of sectionLevels) {
		const sourceCount = sourceSectionCounts.get(level) ?? 0;
		const translatedCount = translatedSectionCounts.get(level) ?? 0;
		if (sourceCount !== translatedCount) {
			findings.push({
				code: "SECTION_COUNT_MISMATCH",
				severity: "error",
				message: `section count differs for \\${level}: source ${sourceCount}, translated ${translatedCount}`,
				command: level,
				details: { level, sourceCount, translatedCount },
			});
		}
	}
	const sectionCountsEqual = sectionLevels.every(
		(level) => (sourceSectionCounts.get(level) ?? 0) === (translatedSectionCounts.get(level) ?? 0),
	);
	if (sectionCountsEqual && sourceLevels.join(",") !== translatedLevels.join(",")) {
		findings.push({
			code: "SECTION_STRUCTURE_MISMATCH",
			severity: "error",
			message: "section level ordering differs between source and translated TeX",
			details: { sourceSequence: sourceLevels, translatedSequence: translatedLevels },
		});
	}

	const sourceNumbers = extractNumbersFromText(sourceClean);
	const translatedNumbers = extractNumbersFromText(translatedClean);
	const sourceNumberCounts = collectNumberCounts(sourceNumbers);
	const translatedNumberCounts = collectNumberCounts(translatedNumbers);
	const numberKeys = [...new Set([...sourceNumberCounts.keys(), ...translatedNumberCounts.keys()])].sort((a, b) =>
		a.localeCompare(b),
	);
	for (const key of numberKeys) {
		const sourceEntry = sourceNumberCounts.get(key);
		const translatedEntry = translatedNumberCounts.get(key);
		const sourceCount = sourceEntry?.count ?? 0;
		const translatedCount = translatedEntry?.count ?? 0;
		if (sourceCount !== translatedCount) {
			const sample = sourceEntry ?? translatedEntry;
			if (sample === undefined) continue;
			findings.push({
				code: "NUMBER_MISMATCH",
				severity: "error",
				message: `number ${sample.raw} count differs: source ${sourceCount}, translated ${translatedCount}`,
				details: {
					number: sample.value,
					unit: sample.unit,
					sourceCount,
					translatedCount,
				},
			});
		}
	}
	const sourceUnitDistribution = collectUnitDistribution(sourceNumbers);
	const translatedUnitDistribution = collectUnitDistribution(translatedNumbers);
	const valueKeys = [...new Set([...sourceUnitDistribution.keys(), ...translatedUnitDistribution.keys()])].sort(
		(a, b) => a.localeCompare(b),
	);
	for (const valueKey of valueKeys) {
		const sourceUnits = sourceUnitDistribution.get(valueKey);
		const translatedUnits = translatedUnitDistribution.get(valueKey);
		if (sourceUnits === undefined || translatedUnits === undefined) continue;
		const sourceTotal = [...sourceUnits.values()].reduce((sum, count) => sum + count, 0);
		const translatedTotal = [...translatedUnits.values()].reduce((sum, count) => sum + count, 0);
		if (sourceTotal !== translatedTotal) continue;
		if (unitDistributionKey(sourceUnits) !== unitDistributionKey(translatedUnits)) {
			findings.push({
				code: "UNIT_MISMATCH",
				severity: "error",
				message: `number ${valueKey} unit distribution differs between source and translated TeX`,
				details: {
					value: Number(valueKey),
					sourceUnits: Object.fromEntries([...sourceUnits.entries()].sort((a, b) => a[0].localeCompare(b[0]))),
					translatedUnits: Object.fromEntries(
						[...translatedUnits.entries()].sort((a, b) => a[0].localeCompare(b[0])),
					),
				},
			});
		}
	}

	const sourceCommands = countValues(extractNonStructuralCommands(sourceClean));
	const translatedCommands = countValues(extractNonStructuralCommands(translatedClean));
	const commandNames = [...new Set([...sourceCommands.keys(), ...translatedCommands.keys()])].sort((a, b) =>
		a.localeCompare(b),
	);
	for (const command of commandNames) {
		const sourceCount = sourceCommands.get(command) ?? 0;
		const translatedCount = translatedCommands.get(command) ?? 0;
		if (sourceCount !== translatedCount) {
			findings.push({
				code: "IDENTIFIER_MISMATCH",
				severity: "error",
				message: `LaTeX command count differs for \\${command}: source ${sourceCount}, translated ${translatedCount}`,
				command,
				details: { kind: "latex_command", identifier: command, sourceCount, translatedCount },
			});
		}
	}
	const sourceTargets = sortedUnique(extractProtectedTargets(sourceClean));
	const translatedTargets = sortedUnique(extractProtectedTargets(translatedClean));
	const sourceTargetSet = new Set(sourceTargets);
	const translatedTargetSet = new Set(translatedTargets);
	for (const target of sourceTargets) {
		if (!translatedTargetSet.has(target)) {
			findings.push({
				code: "IDENTIFIER_MISMATCH",
				severity: "error",
				message: `protected LaTeX target missing from translated TeX: ${target}`,
				details: { kind: "protected_target", target, side: "translated" },
			});
		}
	}
	for (const target of translatedTargets) {
		if (!sourceTargetSet.has(target)) {
			findings.push({
				code: "IDENTIFIER_MISMATCH",
				severity: "error",
				message: `protected LaTeX target extra in translated TeX: ${target}`,
				details: { kind: "protected_target", target, side: "source" },
			});
		}
	}

	const sourceMath = extractMathExpressions(sourceClean);
	const translatedMath = extractMathExpressions(translatedClean);
	if (sourceMath.length !== translatedMath.length) {
		findings.push({
			code: "MATH_STRUCTURE_MISMATCH",
			severity: "error",
			message: `math expression count differs: source ${sourceMath.length}, translated ${translatedMath.length}`,
			details: { sourceCount: sourceMath.length, translatedCount: translatedMath.length },
		});
	} else {
		for (let index = 0; index < sourceMath.length; index += 1) {
			const sourceExpr = sourceMath[index];
			const translatedExpr = translatedMath[index];
			if (sourceExpr === undefined || translatedExpr === undefined) continue;
			const sameStructure =
				sourceExpr.kind === translatedExpr.kind && sourceExpr.environment === translatedExpr.environment;
			const sameTokens =
				sourceExpr.tokens.length === translatedExpr.tokens.length &&
				sourceExpr.tokens.every((token, tokenIndex) => token === translatedExpr.tokens[tokenIndex]);
			if (!sameStructure || !sameTokens) {
				findings.push({
					code: "MATH_CONTENT_MISMATCH",
					severity: "error",
					message: `math expression #${index + 1} differs between source and translated TeX${sameStructure ? "" : " (delimiter/environment mismatch)"}`,
					details: {
						index,
						kind: sourceExpr.kind,
						sourceEnvironment: sourceExpr.environment,
						translatedEnvironment: translatedExpr.environment,
						sourceTokens: sourceExpr.tokens.slice(0, 80),
						translatedTokens: translatedExpr.tokens.slice(0, 80),
					},
				});
			}
		}
	}

	for (const [sourceTerm, targetTerm] of glossaryEntries) {
		if (sourceTex.includes(sourceTerm) && !translatedTex.includes(targetTerm)) {
			const required = requiredTermSet.has(sourceTerm);
			findings.push({
				code: "GLOSSARY_TERM_MISSING",
				severity: required ? "error" : "warning",
				message: `glossary term missing in translated TeX: ${sourceTerm} -> ${targetTerm}`,
				details: { sourceTerm, targetTerm, required },
			});
		}
	}

	const warnings = findings.filter((finding) => finding.severity === "warning").map((finding) => finding.message);
	const report: TranslationCheckReport = {
		ok: !findings.some((finding) => finding.severity === "error"),
		findings,
		warnings,
		summary: {
			errors: findings.filter((finding) => finding.severity === "error").length,
			warnings: warnings.length,
			sourceCites,
			translatedCites,
			sourceRefs,
			translatedRefs,
			sourceLabels,
			translatedLabels,
			sourceSections: countsToRecord(sourceSectionCounts),
			translatedSections: countsToRecord(translatedSectionCounts),
		},
	};
	return okRead(report);
}

// ---------------------------------------------------------------------------
// Extended hard invariants (structure drift fail-closed gate).

export interface TranslationInvariantReport {
	readonly ok: boolean;
	readonly summary: TranslationCheckReport["summary"];
	readonly findings: readonly TranslationFinding[];
	readonly warnings: readonly string[];
	readonly base: TranslationCheckReport;
	readonly hardInvariants: readonly string[];
}

function extractEscapeCounts(text: string): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const symbol of ["%", "&", "_", "#", "$", "{", "}"]) {
		const pattern = new RegExp(`\\\\${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "g");
		counts[symbol] = (text.match(pattern) ?? []).length;
	}
	return counts;
}

function countUnescapedBraces(text: string): { open: number; close: number } {
	let open = 0;
	let close = 0;
	for (let i = 0; i < text.length; i += 1) {
		const ch = text[i];
		if (ch === "\\") {
			i += 1;
			continue;
		}
		if (ch === "{") open += 1;
		else if (ch === "}") close += 1;
	}
	return { open, close };
}

function extractTabularShapes(text: string): string[] {
	const shapes: string[] = [];
	const beginRe = /\\begin\{(tabular\*?|tabularx|tabulary|longtable|longtabu|supertabular)\}/g;
	let match = beginRe.exec(text);
	while (match !== null) {
		const env = match[1] ?? "tabular";
		const endToken = `\\end{${env}}`;
		const bodyStartToken = match.index + match[0].length;
		const endIndex = text.indexOf(endToken, bodyStartToken);
		if (endIndex < 0) {
			match = beginRe.exec(text);
			continue;
		}
		let cursor = bodyStartToken;
		while (/\s/.test(text[cursor] ?? "")) cursor += 1;
		if (text[cursor] === "[") {
			const close = text.indexOf("]", cursor + 1);
			if (close > 0) {
				cursor = close + 1;
				while (/\s/.test(text[cursor] ?? "")) cursor += 1;
			}
		}
		const argGroups = env === "tabularx" || env === "tabulary" || env === "tabular*" ? 2 : 1;
		for (let group = 0; group < argGroups; group += 1) {
			while (/\s/.test(text[cursor] ?? "")) cursor += 1;
			if (text[cursor] === "{") {
				const end = findBalancedBraceEnd(text, cursor);
				if (end > 0) cursor = end;
			}
			if (text[cursor] === "[") {
				const close = text.indexOf("]", cursor + 1);
				if (close > 0) cursor = close + 1;
			}
		}
		const body = text
			.slice(cursor, endIndex)
			.replace(
				/\\(?:hline|toprule|midrule|bottomrule|cline\{[^{}]*\}|cmidrule(?:\([^)]*\))?\{[^{}]*\}|addlinespace(?:\[[^\]]*\])?)/g,
				"",
			);
		const rows = body
			.split(/\\\\/g)
			.map((row) => row.trim())
			.filter((row) => row.length > 0 && !(row.startsWith("[") && row.endsWith("]")));
		const counts = rows.map((row) => {
			let cells = 1;
			for (let i = 0; i < row.length; i += 1) {
				const ch = row[i];
				if (ch === "\\") {
					i += 1;
					continue;
				}
				if (ch === "&") cells += 1;
			}
			return cells;
		});
		// Keep per-cell numeric token signatures so swapped numeric cells are
		// detected even when row/column shape and the global number multiset match.
		const cellSignatures = rows.map((row) => {
			const cells: string[] = [];
			let current = "";
			for (let i = 0; i < row.length; i += 1) {
				const ch = row[i];
				if (ch === "\\") {
					current += ch + (row[i + 1] ?? "");
					i += 1;
					continue;
				}
				if (ch === "&") {
					cells.push(current);
					current = "";
					continue;
				}
				current += ch;
			}
			cells.push(current);
			return cells
				.map((cell) => {
					const numbers = cell.match(/\d+(?:\.\d+)?/g) ?? [];
					return numbers.length > 0 ? numbers.join(",") : "-";
				})
				.join("&");
		});
		shapes.push(`${counts.length}:${counts.join(",")}|${cellSignatures.join(";")}`);
		beginRe.lastIndex = endIndex + endToken.length;
		match = beginRe.exec(text);
	}
	return shapes;
}

function extractCodeIdentifiers(text: string): string[] {
	const out: string[] = [];
	const textttRe = /\\texttt\s*\{/g;
	let textttMatch = textttRe.exec(text);
	while (textttMatch !== null) {
		const braceIndex = textttMatch.index + textttMatch[0].length - 1;
		const end = findBalancedBraceEnd(text, braceIndex);
		if (end > 0) {
			out.push(text.slice(braceIndex + 1, end - 1).trim());
			textttRe.lastIndex = end;
		}
		textttMatch = textttRe.exec(text);
	}
	for (const match of text.matchAll(/\\(?:verb|lstinline)\*?(?:\[[^\]]*\])?([^\sA-Za-z])([^\n]*?)\1/g)) {
		out.push((match[2] ?? "").trim());
	}
	for (const match of text.matchAll(/\\begin\{(verbatim\*?|lstlisting|minted)\}([\s\S]*?)\\end\{\1\}/g)) {
		for (const line of (match[2] ?? "").split(/\r?\n/)) {
			if (line.trim().length > 0) out.push(line.trim());
		}
	}
	return out.filter((item) => item.length > 0).sort((a, b) => a.localeCompare(b));
}

export function checkTexEnvironmentBalance(
	tex: string,
	locator: string,
): { readonly findings: readonly TranslationFinding[]; readonly warnings: readonly string[] } {
	const clean = stripLatexComments(maskCodeSpans(tex));
	const tokens = extractEnvironmentTokens(clean);
	const findings: TranslationFinding[] = [];
	for (const issue of analyzeEnvironmentBalance(tokens)) {
		findings.push({
			code: "ENVIRONMENT_UNBALANCED",
			severity: "error",
			message: `TeX has ${issue.kind} environment: ${issue.environment}`,
			environment: issue.environment,
			details: { side: "tex", issue: issue.kind, environment: issue.environment, locator },
		});
	}
	const braces = countUnescapedBraces(clean);
	if (braces.open !== braces.close) {
		findings.push({
			code: "BRACE_UNBALANCED",
			severity: "error",
			message: `TeX braces are unbalanced (open ${braces.open}, close ${braces.close})`,
			details: { side: "tex", locator, open: braces.open, close: braces.close },
		});
	}
	return { findings, warnings: [] };
}

export function checkTranslationInvariants(input: TranslationCheckInput): WorkflowResult<TranslationInvariantReport> {
	const baseResult = checkTranslationConsistency(input);
	if (!baseResult.ok) return baseResult as unknown as WorkflowResult<TranslationInvariantReport>;
	const base = baseResult.data;
	const findings: TranslationFinding[] = [...base.findings];
	const sourceClean = stripLatexComments(expandOneLayerMacros(maskCodeSpans(input.sourceTex)).text);
	const translatedClean = stripLatexComments(expandOneLayerMacros(maskCodeSpans(input.translatedTex)).text);

	const sourceEscapes = extractEscapeCounts(sourceClean);
	const translatedEscapes = extractEscapeCounts(translatedClean);
	for (const symbol of Object.keys(sourceEscapes).sort()) {
		if (sourceEscapes[symbol] !== translatedEscapes[symbol]) {
			findings.push({
				code: "ESCAPE_MISMATCH",
				severity: "error",
				message: `escaped symbol \\${symbol} count differs: source ${sourceEscapes[symbol]}, translated ${translatedEscapes[symbol]}`,
				details: { symbol, sourceCount: sourceEscapes[symbol], translatedCount: translatedEscapes[symbol] },
			});
		}
	}

	const sourceBraces = countUnescapedBraces(sourceClean);
	const translatedBraces = countUnescapedBraces(translatedClean);
	if (translatedBraces.open !== translatedBraces.close) {
		findings.push({
			code: "BRACE_UNBALANCED",
			severity: "error",
			message: `translated TeX braces are unbalanced (open ${translatedBraces.open}, close ${translatedBraces.close})`,
			details: { side: "translated", open: translatedBraces.open, close: translatedBraces.close },
		});
	} else if (sourceBraces.open === sourceBraces.close && sourceBraces.open !== translatedBraces.open) {
		findings.push({
			code: "BRACE_STRUCTURE_MISMATCH",
			severity: "error",
			message: `brace pair count differs: source ${sourceBraces.open}, translated ${translatedBraces.open}`,
			details: { sourceOpen: sourceBraces.open, translatedOpen: translatedBraces.open },
		});
	}

	const sourceTables = extractTabularShapes(sourceClean);
	const translatedTables = extractTabularShapes(translatedClean);
	if (sourceTables.length !== translatedTables.length) {
		findings.push({
			code: "TABLE_STRUCTURE_MISMATCH",
			severity: "error",
			message: `tabular environment count differs: source ${sourceTables.length}, translated ${translatedTables.length}`,
			details: { sourceTables: sourceTables.length, translatedTables: translatedTables.length },
		});
	} else {
		for (let index = 0; index < sourceTables.length; index += 1) {
			if (sourceTables[index] !== translatedTables[index]) {
				findings.push({
					code: "TABLE_STRUCTURE_MISMATCH",
					severity: "error",
					message: `tabular #${index + 1} row/column structure differs: source ${sourceTables[index]}, translated ${translatedTables[index]}`,
					details: { index, source: sourceTables[index], translated: translatedTables[index] },
				});
			}
		}
	}

	const sourceCode = extractCodeIdentifiers(input.sourceTex);
	const translatedCode = extractCodeIdentifiers(input.translatedTex);
	if (
		sourceCode.length !== translatedCode.length ||
		sourceCode.some((item, index) => item !== translatedCode[index])
	) {
		const sourceSet = new Set(sourceCode);
		const translatedSet = new Set(translatedCode);
		const missing = sourceCode.filter((item) => !translatedSet.has(item));
		const extra = translatedCode.filter((item) => !sourceSet.has(item));
		findings.push({
			code: "CODE_IDENTIFIER_MISMATCH",
			severity: "error",
			message: `code/verbatim identifiers differ between source and translated TeX${missing.length > 0 ? `; missing: ${missing.slice(0, 5).join(", ")}` : ""}${extra.length > 0 ? `; extra: ${extra.slice(0, 5).join(", ")}` : ""}`,
			details: { sourceCount: sourceCode.length, translatedCount: translatedCode.length, missing, extra },
		});
	}

	// "No additions" check on section/env/citation/ref/number/unit sets is covered by
	// the base check (bidirectional key/env/section/number/unit/command comparisons).
	const warnings = findings.filter((finding) => finding.severity === "warning").map((finding) => finding.message);
	const report: TranslationInvariantReport = {
		ok: !findings.some((finding) => finding.severity === "error"),
		summary: base.summary,
		findings,
		warnings,
		base: { ...base, findings, warnings, ok: !findings.some((finding) => finding.severity === "error") },
		hardInvariants: [
			"environment-structure",
			"command-structure",
			"citation-keys",
			"reference-keys",
			"labels",
			"numeric-values",
			"units",
			"identifiers",
			"protected-targets",
			"tables",
			"sections",
			"no-additions",
			"escapes",
			"braces",
			"code-identifiers",
			"math-content",
			"label-uniqueness",
			"required-terms",
		],
	};
	return okRead(report);
}
