// Read-only manuscript evidence-chain audit (S2/W0c).
//
// `workflow_read op=audit kind="manuscript-evidence"`:
// - forward: scan a TeX/hand-markdown file sentence-by-sentence and trace claims
//   back to recorded results (id/outcome/units/validity/evidenceRefs) and
//   claim-source records (verdict/locator/source); flag overstrong statements
//   when supportive evidence is conditional/contradicted/missing; preserve weak
//   conditional statements (no finding); offer minimal rewrite suggestions;
// - quote lookup (`source`): locate a sentence/quote; tolerate whitespace/line
//   wrapping (normalized match, format-only, no full re-review); when the quote
//   cannot be located return candidate paragraphs instead of editing anything;
// - reverse (`recordId`): find affected abstract/caption/body/translation
//   passages for a recorded result without writing/restoring anything;
// - distinguishes identity/version, source context, physical comparability and
//   statement strength; compile/visual/live remain explicitly BLOCKED.
//
// Pure local deterministic reads only: never compiles, never calls network,
// never writes files or project state.

import path from "node:path";
import { WorkflowOperationError } from "../contracts/ports.ts";
import { existsSync, readFileSync, statSync } from "../files.ts";

import { listResultRecords, readClaimSourceRecords } from "../records/index.ts";

import { buildActiveResultView, findResultViewsByPointer, type ResultRecordView } from "../records/view.ts";

import { loadStateOrThrow } from "../state/owner.ts";

import { readProjectFile, resolvePathInsideRoot, resolveStoragePaths, type StoragePaths } from "../storage/index.ts";

import type { AuditFinding, AuditInput, AuditResult } from "./index.ts";

type SectionKind = "abstract" | "caption" | "body" | "translation" | "brief";

interface EvidenceResultRef {
	readonly qualifiedId: string;
	readonly id: string;
	readonly phaseId: string;
	readonly outcome: string;
	readonly units: string | null;
	readonly validity: string | null;
	readonly evidenceRefs: readonly string[];
	readonly verified: string;
	readonly evidenceStatus: string;
	readonly evidenceScope?: string;
	readonly evidenceMethod?: string;
	readonly evidenceVerdict?: "passed" | "failed";
	readonly evidenceObjectRef?: string;
	readonly evidenceObjectVersion?: string;
	readonly evidenceChecks?: readonly {
		readonly ref: string;
		readonly status: string;
		readonly detail: string;
		readonly scope?: string;
		readonly method?: string;
		readonly verdict?: "passed" | "failed";
		readonly objectRef?: string;
		readonly objectVersion?: string;
		readonly contentHash?: string;
	}[];
	readonly recordPath: string;
	readonly recordState: string;
	readonly description: string;
	readonly missing?: boolean;
	readonly ambiguous?: boolean;
	readonly line?: number;
}

interface EvidenceClaimRef {
	readonly claimId: string;
	readonly qualifiedId: string;
	readonly phaseId: string;
	readonly source: string;
	readonly verdict: string;
	readonly locator: string;
	readonly statementId?: string;
	readonly claim: string | null;
	readonly missing?: boolean;
}

interface EvidenceSentence {
	readonly locator: string;
	readonly file: string;
	readonly line: number;
	readonly sectionKind: SectionKind;
	readonly text: string;
	readonly strength: "strong" | "conditional" | "neutral";
	readonly resultRefs: readonly EvidenceResultRef[];
	readonly claimRefs: readonly EvidenceClaimRef[];
	readonly citationKeys: readonly string[];
	readonly linked: boolean;
	readonly status:
		| "supported_unconditionally"
		| "supported_with_conditions"
		| "unverified_support"
		| "overstrong_scope"
		| "contradicted"
		| "insufficient"
		| "ambiguous"
		| "conflicting_sources"
		| "untraceable"
		| "neutral";
	readonly relation?: "consistent" | "reverse" | "uncertain";
	readonly ambiguous?: boolean;
	readonly recheckRequired: boolean;
	readonly suggestedRewrite?: string;
}

interface EvidenceCandidateParagraph {
	readonly locator: string;
	readonly excerpt: string;
	readonly similarity: number;
}

interface QuoteLookupResult {
	readonly query: string;
	readonly status: "exact" | "normalized" | "fallback";
	readonly locator: string | null;
	readonly formatOnly: boolean;
	readonly recheckRequired: boolean;
	readonly candidates: readonly EvidenceCandidateParagraph[];
}

const STRONG_PATTERN =
	/\b(?:proves?|proved|proven|demonstrates?\s+that|establishes?|confirms?\s+that|guarantees?|unconditional(?:ly)?|always\s+holds|for\s+all\s+[a-z][a-z-]*)\b|证明了|证实了|严格证明|确证|必然|对所有|无条件成立|已证明|充分证明|毫无疑问/i;

const NEGATION_PATTERN =
	/\b(?:not|never|cannot|can't|does\s+not|do\s+not|is\s+not|isn't|no\s+longer)\b[^.!?]{0,48}\b(?:all|unconditional|always|universal|prove|proves|proved|proven|establish|establishes|guarantee|guarantees)\b|不(?:是|能|成立|保证)|并非|不能证明|无法证明|不成立/i;

const UNIVERSAL_PATTERN =
	/\b(?:for\s+all\s+[a-z][a-z-]*|for\s+every\s+[a-z][a-z-]*|all\s+couplings|all\s+parameters|all\s+regimes?|in\s+all\s+(?:regimes?|cases?|parameters?|sizes?|couplings?)|valid\s+in\s+all|always\s+holds|unconditional(?:ly)?|universal(?:ly)?)\b|对所有|一切耦合|所有耦合|所有参数|普遍成立|无条件成立|总是成立|恒成立/i;

const HEDGE_PATTERN =
	/\b(?:suggests?|indicates?|consistent\s+with|agrees?\s+with|conditionally|conditional|within|assuming|in\s+the\s+weak|weak\s+coupling|may\s+be|might\s+be|tentative|preliminary|does\s+not\s+establish|not\s+proven|unresolved|remains?\s+open)\b|可能|提示|表明|有条件|条件下|弱耦合|近似|尚不能|不能排除|有待|尚未|观察到|有待确认|仅在/i;

const STRONG_REPLACEMENTS: readonly [RegExp, string][] = [
	[/\bproves?\b/gi, "suggests"],
	[/\bproved\b/gi, "supported under stated conditions"],
	[/\bproven\b/gi, "supported under stated conditions"],
	[/\bdemonstrates?\s+that\b/gi, "indicates that"],
	[/\bestablishes?\b/gi, "indicates"],
	[/\bconfirms?\s+that\b/gi, "is consistent with"],
	[/\bguarantees?\b/gi, "suggests"],
	[/\bunconditional(?:ly)?\b/gi, "conditional"],
	[/\balways\s+holds\b/gi, "holds within the stated range"],
	[/\bfor\s+all\s+([a-z][a-z-]*)\b/gi, "within the stated scope of $1"],
	[/证明了/g, "在给定条件下支持"],
	[/证实了/g, "表明"],
	[/严格证明/g, "有条件支持"],
	[/确证/g, "表明"],
	[/必然/g, "在适用范围内可能"],
	[/对所有/g, "在给定范围内对"],
	[/无条件成立/g, "在给定条件下成立"],
	[/已证明/g, "已有证据表明"],
	[/充分证明/g, "支持"],
];

const UNCOVERED_BASE = [
	"deterministic read-only evidence-chain audit only: no compilation, no rendered visual review, no live network/DOI verification",
	"sentence-to-evidence mapping uses explicit result IDs / claim-source IDs / citation keys / source strings; implicit references and free paraphrase are not guessed",
	"physical comparability (definitions, normalisation, boundary conditions, limit order) is only surfaced from recorded validity/units/check scope; semantic adjudication requires human/model review",
	"translation strength check compares abstract wording between project/main.tex and project/main.zh.tex only; full-text translation equivalence is not claimed",
	"the audit limit is a sentence display limit (1..100) for returned output; all reachable manuscript sentences within include/byte budget are still checked and findings summarized; display truncation is reported via sentencesChecked/sentencesTruncated/firstOmittedSentenceLocator and sentenceCoverage",
	"scope/condition matching and sentence-direction/relation checks are deterministic lexical heuristics (explicit values/words); uncertain or semantically different propositions are surfaced for human/model review rather than auto-adjudicated as contradictions",
];

const MAX_MANUSCRIPT_BYTES = 2_097_152;

const MAX_INCLUDE_FILES = 32;

const MAX_INCLUDE_BYTES = 2_000_000;

const SAFE_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*\\)(?!^[A-Za-z]:)(?!.*:\/\/)[^\u0000-\u001f\u007f]+$/;

function hasImportant(findings: readonly AuditFinding[]): boolean {
	return findings.some((finding) => finding.severity === "important");
}

function safeRelativePath(value: unknown, field: string): string {
	if (typeof value !== "string" || value.length === 0 || value.length > 500 || !SAFE_PATH.test(value)) {
		throw new WorkflowOperationError("PATH_DENIED", `audit ${field} must stay inside the project root`, { field });
	}
	const segments = value.split("/");
	if (segments.some((segment) => segment === "." || segment === ".." || segment.startsWith("."))) {
		throw new WorkflowOperationError("PATH_DENIED", `audit ${field} must not contain traversal/dot segments`, {
			field,
		});
	}
	return segments.join("/");
}

function statProjectFile(
	paths: StoragePaths,
	relativePath: string,
): { readonly ok: true; readonly size: number } | { readonly ok: false; readonly reason: "missing" | "restricted" } {
	try {
		const resolved = resolvePathInsideRoot(paths.projectRoot, relativePath, { allowMissing: true });
		if (!existsSync(resolved.absolutePath)) return { ok: false, reason: "missing" };
		const stat = statSync(resolved.absolutePath);
		if (!stat.isFile()) return { ok: false, reason: "restricted" };
		return { ok: true, size: stat.size };
	} catch {
		return { ok: false, reason: "restricted" };
	}
}

function readBounded(paths: StoragePaths, relativePath: string): string | null {
	const stat = statProjectFile(paths, relativePath);
	if (!stat.ok) {
		if (stat.reason === "missing") return null;
		throw new WorkflowOperationError("PATH_DENIED", `audit file cannot be read safely: ${relativePath}`);
	}
	if (stat.size > MAX_MANUSCRIPT_BYTES) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`audit file exceeds ${MAX_MANUSCRIPT_BYTES} bytes: ${relativePath}`,
		);
	}
	try {
		const resolved = resolvePathInsideRoot(paths.projectRoot, relativePath, { allowMissing: true });
		return readFileSync(resolved.absolutePath, "utf8");
	} catch (error) {
		throw new WorkflowOperationError(
			"IO_FAILED",
			`failed to read file: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

function stripTex(text: string): string {
	return text
		.replace(/\\(?:lor|vee)\b/g, " ∨ ")
		.replace(/\\cdot\b/g, " · ")
		.replace(/\\(?:,|;|!|quad\b|qquad\b)/g, " ")
		.replace(/\\[a-zA-Z]+\*?(?:\[[^\]]*\])?/g, " ")
		.replace(/[{}]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function classifyStrength(plain: string): "strong" | "conditional" | "neutral" {
	// Negated claims ("does not prove ... for all", "not unconditional", "不能证明") are hedges,
	// not strong assertions; check negation before strong/universal patterns.
	if (NEGATION_PATTERN.test(plain)) return "conditional";
	if (STRONG_PATTERN.test(plain) || UNIVERSAL_PATTERN.test(plain)) return "strong";
	if (HEDGE_PATTERN.test(plain)) return "conditional";
	return "neutral";
}

function hedgeSuggestion(plain: string): string {
	let out = plain;
	for (const [pattern, replacement] of STRONG_REPLACEMENTS) out = out.replace(pattern, replacement);
	if (out === plain) out = `${plain} (conditionally supported; state the validity scope)`;
	return out;
}

function significantTokens(text: string): Set<string> {
	const tokens = new Set<string>();
	for (const match of text.toLowerCase().matchAll(/[a-z]{3,}/g)) tokens.add(match[0]);
	for (const match of text.matchAll(/[\u4e00-\u9fff]{2,}/g)) tokens.add(match[0]);
	return tokens;
}

function tokenOverlap(a: Set<string>, b: Set<string>): number {
	let hits = 0;
	for (const token of a) if (b.has(token)) hits += 1;
	return hits;
}

function lineAtOffset(text: string, offset: number): number {
	let line = 1;
	for (let index = 0; index < offset && index < text.length; index += 1) {
		if (text[index] === "\n") line += 1;
	}
	return line;
}

interface TextBlock {
	readonly start: number;
	readonly end: number;
	readonly text: string;
	readonly sectionKind: SectionKind;
}

function abstractRanges(text: string): Array<{ start: number; end: number }> {
	const out: Array<{ start: number; end: number }> = [];
	for (const match of text.matchAll(/\\begin\{abstract\}([\s\S]*?)\\end\{abstract\}/g)) {
		const start = match.index ?? 0;
		out.push({ start, end: start + match[0].length });
	}
	return out;
}

function captionRanges(text: string): Array<{ start: number; end: number }> {
	const out: Array<{ start: number; end: number }> = [];
	for (const match of text.matchAll(/\\caption\{((?:[^{}]|\{[^{}]*\})*)\}/g)) {
		const start = match.index ?? 0;
		out.push({ start, end: start + match[0].length });
	}
	return out;
}

function classifyRange(
	start: number,
	end: number,
	fileKind: SectionKind,
	abstracts: readonly { start: number; end: number }[],
	captions: readonly { start: number; end: number }[],
): SectionKind {
	if (abstracts.some((range) => start < range.end && end > range.start)) return "abstract";
	if (captions.some((range) => start < range.end && end > range.start)) return "caption";
	return fileKind;
}

function classifyOffset(
	offset: number,
	fileKind: SectionKind,
	abstracts: readonly { start: number; end: number }[],
	captions: readonly { start: number; end: number }[],
): SectionKind {
	if (abstracts.some((range) => offset >= range.start && offset < range.end)) return "abstract";
	if (captions.some((range) => offset >= range.start && offset < range.end)) return "caption";
	return fileKind;
}

const STRUCTURAL_LINE =
	/^\s*\\(?:begin|end|section|subsection|subsubsection|paragraph|documentclass|usepackage|label|bibliography|bibliographystyle|input|include|maketitle|newpage|clearpage|newcommand|renewcommand|def)\b/;

function stripLineCommentKeepLength(line: string): string {
	return line.replace(/(?<!\\)%.*$/, (match) => " ".repeat(match.length));
}

function extractBlocks(text: string, fileKind: SectionKind): TextBlock[] {
	// Inline % comments are blanked (same length keeps offsets/CAPTION alignment intact);
	// comment-only text must not be scanned as manuscript wording.
	const sourceText = text
		.split("\n")
		.map((line) => stripLineCommentKeepLength(line))
		.join("\n");
	const abstracts = abstractRanges(sourceText);
	const captions = captionRanges(sourceText);
	const blocks: TextBlock[] = [];
	const lines = sourceText.split("\n");
	const lineOffsets: number[] = [];
	let running = 0;
	for (const line of lines) {
		lineOffsets.push(running);
		running += line.length + 1;
	}
	const pushSentences = (segmentStart: number, segmentText: string): void => {
		// Sentence end punctuation only when followed by whitespace/end, so decimal numbers
		// (2.0625, 0.08, f'(x)=2) and abbreviations like h=1/16 stay inside one sentence.
		const boundary = /[.!?。！？]+(?=\s|$)/g;
		const segments: Array<{ readonly index: number; readonly raw: string }> = [];
		let cursor = 0;
		for (const match of segmentText.matchAll(boundary)) {
			const end = (match.index ?? 0) + match[0].length;
			segments.push({ index: cursor, raw: segmentText.slice(cursor, end) });
			cursor = end;
		}
		if (cursor < segmentText.length) segments.push({ index: cursor, raw: segmentText.slice(cursor) });
		for (const sentence of segments) {
			const raw = sentence.raw;
			const trimmed = raw.trim();
			if (trimmed.length === 0) continue;
			const leading = raw.length - raw.trimStart().length;
			const sentenceOffset = segmentStart + sentence.index + leading;
			const plain = stripTex(trimmed);
			if (plain.replace(/[^A-Za-z\u4e00-\u9fff]/g, "").length < 4) continue;
			const sectionKind = classifyOffset(sentenceOffset, fileKind, abstracts, captions);
			blocks.push({ start: sentenceOffset, end: sentenceOffset + trimmed.length, text: trimmed, sectionKind });
		}
	};
	let paragraphStart: number | null = null;
	let paragraphEnd: number | null = null;
	const flushParagraph = (): void => {
		if (paragraphStart === null || paragraphEnd === null) {
			paragraphStart = null;
			paragraphEnd = null;
			return;
		}
		const segmentText = sourceText.slice(paragraphStart, paragraphEnd);
		pushSentences(paragraphStart, segmentText);
		paragraphStart = null;
		paragraphEnd = null;
	};
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];
		const trimmed = line.trim();
		const offset = lineOffsets[index];
		if (trimmed.length === 0) {
			flushParagraph();
			continue;
		}
		// Inline caption blocks are scanned as caption sentences.
		const captionMatches = [...line.matchAll(/\\caption\{((?:[^{}]|\{[^{}]*\})*)\}/g)];
		for (const caption of captionMatches) {
			const contentStart = offset + (caption.index ?? 0) + caption[0].indexOf("{") + 1;
			pushSentences(contentStart, caption[1]);
		}
		if (STRUCTURAL_LINE.test(trimmed)) {
			flushParagraph();
			continue;
		}
		if (paragraphStart === null) paragraphStart = offset;
		paragraphEnd = offset + line.length;
	}
	flushParagraph();
	return blocks;
}

function bibKeys(paths: StoragePaths): Set<string> {
	const out = new Set<string>();
	for (const rel of ["references/ref.bib", "project/ref.bib"]) {
		try {
			const text = readProjectFile(paths, rel);
			if (text === null) continue;
			for (const match of text.matchAll(/@\w+\s*\{\s*([^,\s]+)\s*,/g)) out.add(match[1].trim());
		} catch {
			// optional bibliography
		}
	}
	return out;
}

function citeKeys(raw: string): string[] {
	const keys: string[] = [];
	for (const match of raw.matchAll(/\\cite[a-zA-Z*]*(?:\[[^\]]*\])?\{([^}]*)\}/g)) {
		for (const key of match[1].split(",")) {
			const trimmed = key.trim();
			if (trimmed.length > 0) keys.push(trimmed);
		}
	}
	return [...new Set(keys)];
}

function matchClaimRefs(
	raw: string,
	claims: readonly EvidenceClaimRef[],
	phaseFilter: string | undefined,
): EvidenceClaimRef[] {
	const citations = citeKeys(raw);
	const out: EvidenceClaimRef[] = [];
	const matchedIds = new Set<string>();
	for (const claim of claims) {
		const citeHit = citations.some(
			(key) => key === claim.claimId || claim.source.toLowerCase().includes(key.toLowerCase()),
		);
		const idPattern = new RegExp(`(?:^|[^A-Za-z0-9._:-])${escapeRegExp(claim.claimId)}(?:[^A-Za-z0-9._:-]|$)`);
		const idHit = idPattern.test(raw);
		const sourceHit = claim.source.length > 2 && claim.source !== "unspecified" && raw.includes(claim.source);
		if (citeHit || idHit || sourceHit) {
			out.push(claim);
			matchedIds.add(claim.claimId);
		}
	}
	// Preserve explicit claim-source citations that do not resolve, rather than silently
	// dropping them (parallel to resultRefs missing entries).
	for (const match of raw.matchAll(/\[\s*([A-Za-z][A-Za-z0-9._:-]{0,127})\s*\]/g)) {
		const id = match[1];
		// Bare result references (e.g. [R1]) belong to resultRefs, not claim-source ids.
		if (/^R[1-9][0-9]*$/.test(id)) continue;
		if (matchedIds.has(id)) continue;
		matchedIds.add(id);
		const phaseId = phaseFilter ?? "";
		out.push({
			claimId: id,
			qualifiedId: phaseId.length > 0 ? `${phaseId}:${id}` : id,
			phaseId,
			source: "unspecified",
			verdict: "missing",
			locator: "",
			claim: null,
			missing: true,
		});
	}
	return out;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const CONDITION_STOPWORDS = new Set([
	"only",
	"just",
	"at",
	"and",
	"or",
	"is",
	"was",
	"then",
	"respectively",
	"in",
	"of",
	"for",
	"the",
	"a",
	"an",
	"to",
	"with",
	"within",
	"under",
	"stated",
	"recorded",
	"checked",
	"check",
	"approximately",
	"approx",
	"around",
	"value",
	"values",
	"bounded",
	"numerical",
	"point",
]);

type CompareOp = "=" | "~" | "<=" | ">=" | "<" | ">";

type ConditionMatch = "matched" | "unconfirmed" | "mismatch";

interface NumericValue {
	readonly numerator: bigint;
	readonly denominator: bigint;
}

interface Quantity {
	readonly value: NumericValue | null;
	readonly unit: string;
}

interface NumericCondition extends Quantity {
	readonly op: CompareOp;
}

const DECIMAL_LITERAL = String.raw`(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?`;

const NUMERIC_LITERAL = String.raw`[-+]?${DECIMAL_LITERAL}(?:\s*\/\s*${DECIMAL_LITERAL})?`;

const SCOPE_QUANTITY_RE = new RegExp(
	String.raw`(?<![A-Za-z0-9_.])(?:([A-Za-z][A-Za-z0-9_]{0,31})\s*(<=|>=|\u2264|\u2265|==|\u2248|~|=|<|>)\s*)?(${NUMERIC_LITERAL})`,
	"g",
);

const UNIT_SYMBOL = String.raw`[A-Za-z\u00b5\u03bc\u03a9\u00b0%]+(?:\^[-+]?\d+|[\u2070\u00b9\u00b2\u00b3\u2074-\u2079\u207b]+)?`;

const UNIT_SUFFIX_RE = new RegExp(
	String.raw`[\s$~]*(${UNIT_SYMBOL}(?:\s*[*\/\u00b7\u22c5]\s*${UNIT_SYMBOL})*)(?![A-Za-z0-9_]|\s*[<>=\u2264\u2265\u2248])`,
	"y",
);

const SCOPE_ALTERNATIVE_RE = /\bor\b|\|\||\u2228|\u6216(?!\u8bb8)/i;

function parseDecimal(raw: string): NumericValue | null {
	const [mantissa, rawExponent = "0"] = raw.split(/[eE]/);
	const [whole, fraction = ""] = mantissa.split(".");
	const digits = whole + fraction;
	const exponent = Number(rawExponent) - fraction.length;
	// Bound the work for untrusted manuscript text. Unrepresentable values require review.
	if (digits.length > 128 || !Number.isSafeInteger(exponent) || Math.abs(exponent) > 1000) return null;
	const coefficient = BigInt(digits);
	return exponent >= 0
		? { numerator: coefficient * 10n ** BigInt(exponent), denominator: 1n }
		: { numerator: coefficient, denominator: 10n ** BigInt(-exponent) };
}

function parseNumericValue(raw: string): NumericValue | null {
	const [left, right] = raw.split(/\s*\/\s*/);
	const numerator = parseDecimal(left);
	if (right === undefined || numerator === null) return numerator;
	const denominator = parseDecimal(right);
	if (denominator === null || denominator.numerator === 0n) return null;
	return {
		numerator: numerator.numerator * denominator.denominator,
		denominator: numerator.denominator * denominator.numerator,
	};
}

function compareNumericValues(a: NumericValue, b: NumericValue): number {
	const left = a.numerator * b.denominator;
	const right = b.numerator * a.denominator;
	return left < right ? -1 : left > right ? 1 : 0;
}

function unitSuffix(text: string, offset: number): { unit: string; end: number } {
	UNIT_SUFFIX_RE.lastIndex = offset;
	const match = UNIT_SUFFIX_RE.exec(text);
	if (match === null || (match[1] !== "A" && CONDITION_STOPWORDS.has(match[1].toLowerCase())))
		return { unit: "", end: offset };
	return { unit: match[1].replace(/\s+/g, "").replace(/[⋅·]/g, "*"), end: UNIT_SUFFIX_RE.lastIndex };
}

function normalizeCompareOp(raw: string): CompareOp {
	if (raw === "<=" || raw === "\u2264") return "<=";
	if (raw === ">=" || raw === "\u2265") return ">=";
	if (raw === "~" || raw === "\u2248") return "~";
	if (raw === "==" || raw === "=") return "=";
	return raw as CompareOp;
}

interface ScopeClause {
	readonly conditions: ReadonlyMap<string, readonly NumericCondition[]>;
	readonly quantities: readonly Quantity[];
	readonly words: ReadonlySet<string>;
}

function parseScopeClause(source: string): ScopeClause {
	// Preserve unary signs even when typography puts space between sign and number.
	const text = source.replace(/−/g, "-").replace(/([-+])\s+(?=\d|\.\d)/g, "$1");
	const conditions = new Map<string, NumericCondition[]>();
	const quantities: Quantity[] = [];
	const residual: string[] = [];
	let cursor = 0;
	const quantityPattern = new RegExp(SCOPE_QUANTITY_RE);
	for (let match = quantityPattern.exec(text); match !== null; match = quantityPattern.exec(text)) {
		const [literal, key, operator, raw] = match;
		const { unit, end } = unitSuffix(text, match.index + literal.length);
		// A nonnumeric or dangling denominator cannot be inferred from the numerator.
		const unresolved = /^\s*[/]/.test(text.slice(end));
		const quantity = { value: unresolved ? null : parseNumericValue(raw), unit };
		residual.push(text.slice(cursor, match.index));
		cursor = end;
		quantityPattern.lastIndex = end;
		if (key === undefined) {
			quantities.push(quantity);
		} else {
			const list = conditions.get(key) ?? [];
			list.push({ ...quantity, op: normalizeCompareOp(operator) });
			conditions.set(key, list);
		}
	}
	residual.push(text.slice(cursor));
	return { conditions, quantities, words: significantTokens(residual.join(" ")) };
}

interface Bound {
	readonly value: NumericValue;
	readonly strict: boolean;
}

interface Interval {
	readonly lower: Bound | null;
	readonly upper: Bound | null;
}

function tighterBound(current: Bound | null, candidate: Bound, side: "lower" | "upper"): Bound {
	if (current === null) return candidate;
	const comparison = compareNumericValues(candidate.value, current.value);
	if (comparison === 0) return candidate.strict ? candidate : current;
	const tighter = side === "lower" ? comparison > 0 : comparison < 0;
	return tighter ? candidate : current;
}

function disjointBounds(lower: Bound | null, upper: Bound | null): boolean {
	if (lower === null || upper === null) return false;
	const comparison = compareNumericValues(lower.value, upper.value);
	return comparison > 0 || (comparison === 0 && (lower.strict || upper.strict));
}

function intervalOf(conditions: readonly NumericCondition[]): Interval | null {
	let lower: Bound | null = null;
	let upper: Bound | null = null;
	for (const { value, op } of conditions) {
		if (value === null || op === "~") return null;
		if (op === "=" || op === ">=" || op === ">") lower = tighterBound(lower, { value, strict: op === ">" }, "lower");
		if (op === "=" || op === "<=" || op === "<") upper = tighterBound(upper, { value, strict: op === "<" }, "upper");
	}
	return disjointBounds(lower, upper) ? null : { lower, upper };
}

function coversBound(checked: Bound | null, claimed: Bound | null, side: "lower" | "upper"): boolean {
	if (checked === null) return true;
	if (claimed === null) return false;
	const comparison = compareNumericValues(claimed.value, checked.value);
	if (comparison === 0) return !checked.strict || claimed.strict;
	return side === "lower" ? comparison > 0 : comparison < 0;
}

function compareNumericConditions(
	scope: readonly NumericCondition[],
	sentence: readonly NumericCondition[],
): ConditionMatch {
	const unit = scope[0].unit;
	if (scope.some((condition) => condition.unit !== unit) || sentence.some((condition) => condition.unit !== unit)) {
		return "unconfirmed";
	}
	if (scope.length === 1 && sentence.length === 1 && scope[0].op === "~") {
		const recorded = scope[0].value;
		const stated = sentence[0].value;
		if (recorded !== null && stated !== null && (sentence[0].op === "=" || sentence[0].op === "~")) {
			return compareNumericValues(recorded, stated) === 0 ? "matched" : "unconfirmed";
		}
	}
	const checked = intervalOf(scope);
	const claimed = intervalOf(sentence);
	if (checked === null || claimed === null) return "unconfirmed";
	if (disjointBounds(checked.lower, claimed.upper) || disjointBounds(claimed.lower, checked.upper)) {
		return "mismatch";
	}
	return coversBound(checked.lower, claimed.lower, "lower") && coversBound(checked.upper, claimed.upper, "upper")
		? "matched"
		: "unconfirmed";
}

function compareScopeClauses(scope: ScopeClause, sentence: ScopeClause): ConditionMatch {
	for (const key of sentence.conditions.keys()) {
		if (!scope.conditions.has(key)) return "unconfirmed";
	}
	for (const [key, scopeConditions] of scope.conditions) {
		const sentenceConditions = sentence.conditions.get(key);
		if (sentenceConditions === undefined) return "unconfirmed";
		const match = compareNumericConditions(scopeConditions, sentenceConditions);
		if (match !== "matched") return match;
	}
	if (scope.quantities.length !== sentence.quantities.length) return "unconfirmed";
	const remaining = [...sentence.quantities];
	for (const quantity of scope.quantities) {
		const expected = quantity.value;
		if (expected === null) return "unconfirmed";
		const found = remaining.findIndex(
			({ value, unit }) => unit === quantity.unit && value !== null && compareNumericValues(expected, value) === 0,
		);
		if (found === -1) return "unconfirmed";
		remaining.splice(found, 1);
	}
	for (const word of scope.words) {
		if (!CONDITION_STOPWORDS.has(word) && !sentence.words.has(word)) return "unconfirmed";
	}
	return "matched";
}

function conditionMatch(condition: string | null | undefined, plain: string): ConditionMatch {
	const source = condition?.trim() ?? "";
	if (source.length === 0) return "matched";
	// Remove recognized references while keeping bracketed conditions such as "[size 4096]".
	const sentence = plain.replace(RESULT_REF_TOKEN_RE, " ").replace(/\[\s*[A-Za-z][A-Za-z0-9._:-]{0,127}\s*\]/g, " ");
	const scopeAlternatives = source.split(SCOPE_ALTERNATIVE_RE);
	if (scopeAlternatives.some((alternative) => alternative.trim().length === 0)) return "unconfirmed";
	const scopeClauses = scopeAlternatives.map(parseScopeClause);
	for (const alternative of sentence.split(SCOPE_ALTERNATIVE_RE)) {
		const clause = parseScopeClause(alternative);
		const matches = scopeClauses.map((scopeClause) => compareScopeClauses(scopeClause, clause));
		if (!matches.includes("matched"))
			return matches.every((match) => match === "mismatch") ? "mismatch" : "unconfirmed";
	}
	return "matched";
}

function sentencePolarity(plain: string): "affirmative" | "negative" {
	if (NEGATION_PATTERN.test(plain)) return "negative";
	const withoutDoubleNegation = plain.replace(
		/\b(?:no\s+doubt|without\s+doubt|not\s+without|not\s+impossible|not\s+unlikely)\b|并非不|不是不|不能否认|无疑/gi,
		" ",
	);
	if (
		/\b(?:no|not|never|none|nothing|without|absent|absence|undetected|unobserved|fails?|failed|failing|cannot|can't|does\s+not|do\s+not|did\s+not|isn't|is\s+not|are\s+not|was\s+not|were\s+not)\b|未(?:检测|发现|观察|见|能|证明)|没有|不存在|无法|并非|失败|未检出/i.test(
			withoutDoubleNegation,
		)
	) {
		return "negative";
	}
	return "affirmative";
}

interface ResultRefToken {
	readonly raw: string;
	readonly phaseId?: string;
	readonly id: string;
	readonly qualifiedId: string;
	readonly index: number;
}

const RESULT_REF_TOKEN_RE = /\b(?:((?:0[0-9]|[1-9][0-9])(?:\.[1-9][0-9]*)?):)?(R[1-9][0-9]*)\b/g;

function extractResultRefTokens(raw: string): ResultRefToken[] {
	const out: ResultRefToken[] = [];
	const seen = new Set<string>();
	for (const match of raw.matchAll(RESULT_REF_TOKEN_RE)) {
		const phaseId = match[1];
		const id = match[2];
		const qualifiedId = phaseId !== undefined ? `${phaseId}:${id}` : id;
		const key = `${phaseId ?? ""}:${id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({
			raw: match[0],
			...(phaseId !== undefined ? { phaseId } : {}),
			id,
			qualifiedId,
			index: match.index ?? 0,
		});
	}
	return out;
}

function resultRefFromView(view: ResultRecordView): EvidenceResultRef {
	return {
		qualifiedId: view.qualifiedId,
		id: view.id,
		phaseId: view.phaseId,
		outcome: view.outcome,
		units: view.units,
		validity: view.validity,
		evidenceRefs: view.evidenceRefs,
		verified: view.verified,
		evidenceStatus: view.evidenceStatus,
		...(view.evidenceScope !== undefined ? { evidenceScope: view.evidenceScope } : {}),
		...(view.evidenceMethod !== undefined ? { evidenceMethod: view.evidenceMethod } : {}),
		...(view.evidenceVerdict !== undefined ? { evidenceVerdict: view.evidenceVerdict } : {}),
		...(view.evidenceObjectRef !== undefined ? { evidenceObjectRef: view.evidenceObjectRef } : {}),
		...(view.evidenceObjectVersion !== undefined ? { evidenceObjectVersion: view.evidenceObjectVersion } : {}),
		...(view.evidenceChecks !== undefined ? { evidenceChecks: view.evidenceChecks } : {}),
		recordPath: view.recordPath,
		recordState: view.recordState,
		description: view.description,
	};
}

function missingResultRef(token: ResultRefToken, phaseFilter: string | undefined, line?: number): EvidenceResultRef {
	const phaseId = token.phaseId ?? phaseFilter ?? "";
	const qualifiedId = phaseId.length > 0 ? `${phaseId}:${token.id}` : token.id;
	return {
		qualifiedId,
		id: token.id,
		phaseId,
		outcome: "unrecorded",
		units: null,
		validity: null,
		evidenceRefs: [],
		verified: "unverified",
		evidenceStatus: "missing",
		recordState: "missing",
		recordPath: "",
		description: "(result reference not found)",
		missing: true,
		...(line !== undefined ? { line } : {}),
	};
}

function matchResultRefs(
	raw: string,
	views: readonly ResultRecordView[],
	phaseFilter: string | undefined,
	candidatePhasesByResultId?: ReadonlyMap<string, readonly string[]>,
	lineAt?: (index: number) => number,
): EvidenceResultRef[] {
	const out: EvidenceResultRef[] = [];
	const seen = new Set<string>();
	for (const token of extractResultRefTokens(raw)) {
		const line = lineAt !== undefined ? lineAt(token.index) : undefined;
		const candidates = views.filter((view) => view.id === token.id);
		const filtered =
			token.phaseId !== undefined
				? candidates.filter((view) => view.phaseId === token.phaseId)
				: phaseFilter !== undefined
					? candidates.filter((view) => view.phaseId === phaseFilter)
					: candidates;
		if (filtered.length === 0) {
			const missing = missingResultRef(token, phaseFilter, line);
			if (seen.has(missing.qualifiedId)) continue;
			seen.add(missing.qualifiedId);
			out.push(missing);
			continue;
		}
		const ambiguousBare =
			token.phaseId === undefined &&
			phaseFilter === undefined &&
			(candidatePhasesByResultId?.get(token.id)?.length ?? 0) > 1;
		for (const view of filtered) {
			if (seen.has(view.qualifiedId)) continue;
			seen.add(view.qualifiedId);
			out.push({
				...resultRefFromView(view),
				...(ambiguousBare ? { ambiguous: true } : {}),
				...(line !== undefined ? { line } : {}),
			});
		}
	}
	return out;
}

function evaluateClaimRefs(claimRefs: readonly EvidenceClaimRef[]):
	| { readonly state: "none" }
	| { readonly state: "supported" }
	| {
			readonly state: "contradicted" | "insufficient" | "ambiguous" | "conflicting_sources" | "missing";
	  } {
	if (claimRefs.length === 0) return { state: "none" };
	if (claimRefs.some((claim) => claim.missing === true || claim.verdict === "missing")) {
		return { state: "missing" };
	}
	const verdicts = new Set(claimRefs.map((claim) => claim.verdict));
	if (claimRefs.length > 1 && verdicts.size > 1) {
		return { state: "conflicting_sources" };
	}
	if (verdicts.has("contradicted")) return { state: "contradicted" };
	if (verdicts.has("ambiguous")) return { state: "ambiguous" };
	if (verdicts.has("insufficient")) return { state: "insufficient" };
	return { state: "supported" };
}

function evaluateEvidence(
	strength: "strong" | "conditional" | "neutral",
	resultRefs: readonly EvidenceResultRef[],
	claimRefs: readonly EvidenceClaimRef[],
	plain: string,
): {
	readonly linked: boolean;
	readonly status: EvidenceSentence["status"];
	readonly unconditionalSupport: boolean;
	readonly conditionalSupport: boolean;
	readonly contradicted: boolean;
	readonly unverifiedSupport: boolean;
	readonly universalScope: boolean;
	readonly relation?: "consistent" | "reverse" | "uncertain";
	readonly missingRefs: readonly string[];
	readonly ambiguousRefs: readonly string[];
	readonly scopeIssues: readonly string[];
	readonly claimState:
		| "none"
		| "supported"
		| "contradicted"
		| "insufficient"
		| "ambiguous"
		| "conflicting_sources"
		| "missing";
} {
	const missingRefs = resultRefs.filter((ref) => ref.missing === true).map((ref) => ref.qualifiedId);
	const ambiguousRefs = resultRefs.filter((ref) => ref.ambiguous === true).map((ref) => ref.qualifiedId);
	const presentRefs = resultRefs.filter((ref) => ref.missing !== true);
	const linked = resultRefs.length + claimRefs.length > 0;
	const universalScope = UNIVERSAL_PATTERN.test(plain);
	const claimEval = evaluateClaimRefs(claimRefs);
	if (!linked) {
		return {
			linked: false,
			status: strength === "neutral" ? "neutral" : "untraceable",
			unconditionalSupport: false,
			conditionalSupport: false,
			contradicted: false,
			unverifiedSupport: false,
			universalScope,
			missingRefs,
			ambiguousRefs,
			scopeIssues: [],
			claimState: "none",
		};
	}
	// Result direction and faithful reporting are evaluated separately; unknown relation
	// is surfaced for human/model review instead of being auto-marked as contradicted.
	const negatedStrongHedge = strength === "conditional" && NEGATION_PATTERN.test(plain);
	let relation: "consistent" | "reverse" | "uncertain" | undefined;
	let directionContradiction = false;
	if (presentRefs.length > 0 && !negatedStrongHedge) {
		const outcomes = new Set(presentRefs.map((ref) => ref.outcome));
		const hasNegative = outcomes.has("negative");
		const hasAffirmative = outcomes.has("positive") || outcomes.has("conditional");
		const descriptionTokens = new Set<string>();
		for (const ref of presentRefs) {
			for (const token of significantTokens(ref.description)) descriptionTokens.add(token);
		}
		const sentenceTokens = significantTokens(plain);
		const overlap = tokenOverlap(descriptionTokens, sentenceTokens);
		if (hasNegative && hasAffirmative) {
			relation = "uncertain";
		} else if (hasNegative) {
			if (overlap === 0) relation = "uncertain";
			else if (sentencePolarity(plain) === "negative") relation = "consistent";
			else {
				relation = "reverse";
				directionContradiction = true;
			}
		} else if (hasAffirmative) {
			if (overlap === 0) relation = "uncertain";
			else if (sentencePolarity(plain) === "negative") {
				relation = "reverse";
				directionContradiction = true;
			} else {
				relation = "consistent";
			}
		} else {
			relation = "uncertain";
		}
	}
	const scopeIssues: string[] = [];
	for (const ref of presentRefs) {
		if (
			!negatedStrongHedge &&
			ref.verified === "machine-checked" &&
			ref.evidenceStatus === "passed" &&
			typeof ref.evidenceScope === "string" &&
			ref.evidenceScope.trim().length > 0
		) {
			const match = conditionMatch(ref.evidenceScope, plain);
			if (match !== "matched") {
				scopeIssues.push(
					`${ref.qualifiedId}: scope="${ref.evidenceScope}" (${match === "mismatch" ? "outside checked scope" : "scope not confirmed in wording"})`,
				);
			}
		}
	}
	const resultsVerified =
		presentRefs.length > 0 &&
		missingRefs.length === 0 &&
		presentRefs.every((ref) => ref.verified === "machine-checked" && ref.evidenceStatus === "passed");
	const resultsConditionsSatisfied =
		resultsVerified &&
		scopeIssues.length === 0 &&
		presentRefs.every(
			(ref) =>
				ref.validity === null ||
				ref.validity.trim().length === 0 ||
				conditionMatch(ref.validity, plain) === "matched",
		);
	const resultsDirectionsKnown = presentRefs.every(
		(ref) => ref.outcome === "positive" || ref.outcome === "conditional" || ref.outcome === "negative",
	);
	const resultsRelationConsistent = presentRefs.length > 0 && relation === "consistent";
	const resultsVerifiedSupport =
		resultsConditionsSatisfied &&
		resultsDirectionsKnown &&
		resultsRelationConsistent &&
		presentRefs.every(
			(ref) =>
				(ref.outcome === "positive" || ref.outcome === "negative") &&
				(ref.validity === null || ref.validity.trim().length === 0),
		);
	const conditionalSupport =
		resultsConditionsSatisfied && resultsDirectionsKnown && resultsRelationConsistent && !resultsVerifiedSupport;
	const unverifiedSupport = resultRefs.length > 0 && !resultsVerified;
	const claimContradicted = claimEval.state === "contradicted";
	const claimConflict = claimEval.state === "conflicting_sources";
	const claimMissing = claimEval.state === "missing";
	const claimUnclear = claimEval.state === "insufficient" || claimEval.state === "ambiguous";
	const contradicted = claimContradicted || directionContradiction;
	const claimsSupported = claimEval.state === "none" || claimEval.state === "supported";
	const claimMissingBlock = claimMissing;
	const supportBasis =
		!contradicted &&
		!claimConflict &&
		!claimUnclear &&
		!claimMissingBlock &&
		!universalScope &&
		claimsSupported &&
		(resultRefs.length > 0 || claimRefs.length > 0) &&
		missingRefs.length === 0 &&
		ambiguousRefs.length === 0 &&
		scopeIssues.length === 0 &&
		resultsConditionsSatisfied &&
		resultsDirectionsKnown &&
		resultsRelationConsistent;
	const unconditionalSupport = supportBasis && resultsVerifiedSupport;
	const conditionalSupportFlag = supportBasis && conditionalSupport;
	const status: EvidenceSentence["status"] = contradicted
		? "contradicted"
		: claimConflict
			? "conflicting_sources"
			: claimEval.state === "insufficient"
				? "insufficient"
				: claimEval.state === "ambiguous"
					? "ambiguous"
					: claimEval.state === "missing"
						? resultRefs.length > 0 || strength === "strong"
							? "unverified_support"
							: "untraceable"
						: ambiguousRefs.length > 0
							? "ambiguous"
							: unconditionalSupport
								? "supported_unconditionally"
								: strength === "strong" && universalScope
									? "overstrong_scope"
									: relation === "uncertain" && presentRefs.length > 0
										? strength === "strong"
											? "unverified_support"
											: "supported_with_conditions"
										: missingRefs.length > 0
											? "unverified_support"
											: strength === "strong" && unverifiedSupport
												? "unverified_support"
												: conditionalSupportFlag
													? "supported_with_conditions"
													: strength === "strong" && linked
														? "overstrong_scope"
														: "supported_with_conditions";
	return {
		linked,
		status,
		unconditionalSupport,
		conditionalSupport: conditionalSupportFlag,
		contradicted,
		unverifiedSupport,
		universalScope,
		...(relation !== undefined ? { relation } : {}),
		missingRefs,
		ambiguousRefs,
		scopeIssues,
		claimState: claimEval.state,
	};
}

function collectViews(
	paths: StoragePaths,
	phaseFilter: string | undefined,
): { readonly views: ResultRecordView[]; readonly warnings: string[] } {
	const warnings: string[] = [];
	const views: ResultRecordView[] = [];
	const result = listResultRecords(paths);
	if (result.ok) {
		if (result.warnings) warnings.push(...result.warnings);
		for (const record of result.data) {
			if (phaseFilter === undefined || record.phase === phaseFilter) {
				views.push(buildActiveResultView(paths, record));
			}
		}
	} else {
		warnings.push(`records unreadable: ${result.error.message}`);
	}
	// Archived results remain traceable through existing state pointers (read-only, no restore).
	try {
		const state = loadStateOrThrow(paths).state;
		const pointer = findResultViewsByPointer(paths, state, {
			...(phaseFilter !== undefined ? { phaseId: phaseFilter } : {}),
		});
		warnings.push(...pointer.warnings);
		for (const view of pointer.views) {
			if (!views.some((existing) => existing.qualifiedId === view.qualifiedId)) views.push(view);
		}
	} catch {
		// projects without state still expose active record files (e.g. lightweight audit use)
	}
	return { views, warnings };
}

function collectClaims(paths: StoragePaths, phaseFilter: string | undefined): EvidenceClaimRef[] {
	try {
		return readClaimSourceRecords(paths)
			.filter((record) => phaseFilter === undefined || record.phaseId === phaseFilter)
			.map((record) => ({
				claimId: record.claimId,
				qualifiedId: `${record.phaseId}:${record.claimId}`,
				phaseId: record.phaseId,
				source: record.source,
				verdict: record.verdict,
				locator: record.locator,
				...(record.statementId !== undefined ? { statementId: record.statementId } : {}),
				claim: record.claim ?? null,
			}));
	} catch {
		return [];
	}
}

interface IncludeGap {
	readonly code: string;
	readonly target: string;
	readonly locator: string;
	readonly message: string;
}

interface IncludeFile {
	readonly path: string;
	readonly kind: SectionKind;
}

interface IncludeGraph {
	readonly files: IncludeFile[];
	readonly gaps: IncludeGap[];
	readonly missingRoots: string[];
}

const INCLUDE_PATTERN = /\\(?:input|include)\s*\{([^{}]*)\}/g;

function manuscriptSectionKind(relativePath: string): SectionKind {
	if (relativePath.endsWith(".zh.tex")) return "translation";
	if (relativePath.endsWith(".md")) return "brief";
	return "body";
}

function stripLineComment(line: string): string {
	return line.replace(/(?<!\\)%.*$/, "");
}

function resolveIncludeTarget(
	paths: StoragePaths,
	currentPath: string,
	rawTarget: string,
):
	| { readonly ok: true; readonly path: string }
	| { readonly ok: false; readonly code: string; readonly message: string } {
	const target = rawTarget.trim();
	if (target.length === 0 || target.includes("\\") || target.includes("#") || target.includes("{")) {
		return {
			ok: false,
			code: "EVIDENCE_INCLUDE_DYNAMIC",
			message: `non-static include cannot be resolved without TeX: ${JSON.stringify(rawTarget)}`,
		};
	}
	if (target.includes("\u0000") || target.includes("://") || target.startsWith("/") || /^[A-Za-z]:/.test(target)) {
		return {
			ok: false,
			code: "EVIDENCE_INCLUDE_RESTRICTED",
			message: `include target outside managed manuscript is restricted: ${target}`,
		};
	}
	const segments = target.split("/");
	if (segments.some((segment) => segment === ".." || segment === ".")) {
		return {
			ok: false,
			code: "EVIDENCE_INCLUDE_RESTRICTED",
			message: `include target traversal is restricted: ${target}`,
		};
	}
	const withExtension = (value: string): string =>
		value.endsWith(".tex") || value.endsWith(".md") || value.endsWith(".txt") ? value : `${value}.tex`;
	const candidates: string[] = [];
	if (target.startsWith("project/")) {
		candidates.push(withExtension(path.posix.normalize(target)));
	} else {
		const dirCandidate = withExtension(
			path.posix.normalize(path.posix.join(path.posix.dirname(currentPath), target)),
		);
		const rootCandidate = withExtension(path.posix.normalize(path.posix.join("project", target)));
		candidates.push(dirCandidate);
		if (rootCandidate !== dirCandidate) candidates.push(rootCandidate);
	}
	const safe = candidates.filter(
		(candidate) =>
			candidate.startsWith("project/") &&
			!candidate.split("/").some((segment) => segment === ".." || segment === "." || segment.startsWith(".")),
	);
	if (safe.length === 0) {
		return {
			ok: false,
			code: "EVIDENCE_INCLUDE_RESTRICTED",
			message: `include target outside managed manuscript (project/): ${target}`,
		};
	}
	// Prefer the candidate that exists (supports both relative-to-current and project-root resolution).
	const existing = safe.find((candidate) => {
		try {
			return existsSync(path.join(paths.projectRoot, ...candidate.split("/")));
		} catch {
			return false;
		}
	});
	return { ok: true, path: existing ?? safe[0] };
}

function tryReadIncludeFile(
	paths: StoragePaths,
	relativePath: string,
):
	| { readonly ok: true; readonly content: string }
	| { readonly ok: false; readonly reason: "missing" | "too_large" | "restricted" } {
	const stat = statProjectFile(paths, relativePath);
	if (!stat.ok) return { ok: false, reason: stat.reason };
	if (stat.size > MAX_MANUSCRIPT_BYTES) return { ok: false, reason: "too_large" };
	try {
		const resolved = resolvePathInsideRoot(paths.projectRoot, relativePath, { allowMissing: true });
		return { ok: true, content: readFileSync(resolved.absolutePath, "utf8") };
	} catch {
		return { ok: false, reason: "restricted" };
	}
}

/**
 * Resolve static local \input/\include references inside the managed manuscript
 * (project/ only). Never runs TeX, never traverses project data trees, never writes.
 * Cycles/duplicates/missing/restricted/dynamic/budget gaps are surfaced as coverage gaps.
 */
function resolveIncludeGraph(
	paths: StoragePaths,
	roots: readonly string[],
	options: { readonly optionalRoots?: ReadonlySet<string> } = {},
): IncludeGraph {
	const files: IncludeFile[] = [];
	const gaps: IncludeGap[] = [];
	const missingRoots: string[] = [];
	const visited = new Set<string>();
	const stack: string[] = [];
	let totalBytes = 0;

	const pushGap = (code: string, target: string, locator: string, message: string): void => {
		if (gaps.some((gap) => gap.code === code && gap.target === target && gap.locator === locator)) return;
		gaps.push({ code, target, locator, message });
	};

	const visit = (relativePath: string, locator: string, isRoot: boolean): void => {
		if (stack.includes(relativePath)) {
			pushGap(
				"EVIDENCE_INCLUDE_CYCLE",
				relativePath,
				locator,
				`cyclic include detected (${[...stack, relativePath].join(" -> ")}); recursion stopped, remaining content unscanned`,
			);
			return;
		}
		if (visited.has(relativePath)) {
			pushGap(
				"EVIDENCE_INCLUDE_DUPLICATE",
				relativePath,
				locator,
				`duplicate include of ${relativePath}; scanned once, duplicate occurrence is a coverage note`,
			);
			return;
		}
		if (files.length >= MAX_INCLUDE_FILES) {
			pushGap(
				isRoot ? "EVIDENCE_MANUSCRIPT_ROOT_BUDGET" : "EVIDENCE_INCLUDE_BUDGET",
				relativePath,
				locator,
				`include file budget (${MAX_INCLUDE_FILES}) exhausted at ${relativePath}; unscanned portion remains a coverage gap`,
			);
			return;
		}
		const read = tryReadIncludeFile(paths, relativePath);
		if (!read.ok) {
			if (isRoot) {
				if (read.reason === "missing") {
					missingRoots.push(relativePath);
					pushGap(
						"EVIDENCE_MANUSCRIPT_ROOT_MISSING",
						relativePath,
						relativePath,
						`manuscript root file not found: ${relativePath}; coverage is incomplete and a whole-paper no-impact conclusion is not allowed`,
					);
				} else if (read.reason === "too_large") {
					pushGap(
						"EVIDENCE_MANUSCRIPT_ROOT_BUDGET",
						relativePath,
						relativePath,
						`manuscript root file exceeds ${MAX_MANUSCRIPT_BYTES} bytes: ${relativePath}; unscanned portion is a coverage gap`,
					);
				} else {
					pushGap(
						"EVIDENCE_MANUSCRIPT_ROOT_RESTRICTED",
						relativePath,
						relativePath,
						`manuscript root file cannot be read safely: ${relativePath}; unscanned portion is a coverage gap`,
					);
				}
				return;
			}
			const code =
				read.reason === "missing"
					? "EVIDENCE_INCLUDE_MISSING"
					: read.reason === "too_large"
						? "EVIDENCE_INCLUDE_BUDGET"
						: "EVIDENCE_INCLUDE_RESTRICTED";
			const reason =
				read.reason === "missing"
					? "included file not found"
					: read.reason === "too_large"
						? "included file exceeds the audit byte budget"
						: "included file cannot be read safely inside the managed manuscript";
			pushGap(code, relativePath, locator, `${reason}: ${relativePath}; affected portion unscanned`);
			return;
		}
		if (totalBytes + Buffer.byteLength(read.content, "utf8") > MAX_INCLUDE_BYTES) {
			pushGap(
				isRoot ? "EVIDENCE_MANUSCRIPT_ROOT_BUDGET" : "EVIDENCE_INCLUDE_BUDGET",
				relativePath,
				locator,
				`include byte budget (${MAX_INCLUDE_BYTES}) exhausted at ${relativePath}; unscanned portion remains a coverage gap`,
			);
			return;
		}
		totalBytes += Buffer.byteLength(read.content, "utf8");
		visited.add(relativePath);
		files.push({ path: relativePath, kind: manuscriptSectionKind(relativePath) });
		stack.push(relativePath);
		const lines = read.content.split(/\r?\n/);
		for (let index = 0; index < lines.length; index += 1) {
			const code = stripLineComment(lines[index]);
			for (const match of code.matchAll(INCLUDE_PATTERN)) {
				const lineLocator = `${relativePath}:${index + 1}`;
				const resolved = resolveIncludeTarget(paths, relativePath, match[1]);
				if (!resolved.ok) {
					pushGap(
						resolved.code,
						match[1].trim() || "(empty)",
						lineLocator,
						`${resolved.message} (at ${lineLocator})`,
					);
					continue;
				}
				visit(resolved.path, lineLocator, false);
			}
		}
		stack.pop();
	};

	for (const root of roots) {
		if (options.optionalRoots?.has(root) === true) {
			const check = tryReadIncludeFile(paths, root);
			if (!check.ok && check.reason === "missing") continue;
			if (!check.ok) {
				pushGap(
					check.reason === "too_large" ? "EVIDENCE_MANUSCRIPT_ROOT_BUDGET" : "EVIDENCE_MANUSCRIPT_ROOT_RESTRICTED",
					root,
					root,
					check.reason === "too_large"
						? `optional manuscript root exceeds ${MAX_MANUSCRIPT_BYTES} bytes: ${root}; unscanned portion is a coverage gap`
						: `optional manuscript root cannot be read safely: ${root}; unscanned portion is a coverage gap`,
				);
				continue;
			}
		}
		visit(root, root, true);
	}
	return { files, gaps, missingRoots };
}

function includeGapFindings(gaps: readonly IncludeGap[]): AuditFinding[] {
	return gaps.map((gap) => ({
		code: gap.code,
		severity: "reminder" as const,
		dimension: "source_context",
		message: gap.message,
		locator: gap.locator,
	}));
}

function scanFile(
	paths: StoragePaths,
	relativePath: string,
	fileKind: SectionKind,
	options: {
		readonly phaseFilter?: string;
		readonly views: readonly ResultRecordView[];
		readonly claims: readonly EvidenceClaimRef[];
		readonly bib: ReadonlySet<string>;
		readonly candidatePhasesByResultId?: ReadonlyMap<string, readonly string[]>;
		readonly targetQualifiedId?: string;
	},
): { readonly sentences: EvidenceSentence[]; readonly findings: AuditFinding[]; readonly warnings: string[] } {
	const text = readBounded(paths, relativePath);
	if (text === null) return { sentences: [], findings: [], warnings: [`manuscript file not found: ${relativePath}`] };
	const findings: AuditFinding[] = [];
	const warnings: string[] = [];
	const sentences: EvidenceSentence[] = [];
	// The audit `limit` is a display bound, not a scan budget: every reachable block within
	// the include/byte budget is checked and its findings summarized; callers slice the
	// returned sentence list and expose checked/returned/truncated coverage metadata.
	const blocks = extractBlocks(text, fileKind);
	for (const block of blocks) {
		const plain = stripTex(block.text);
		const strength = classifyStrength(plain);
		const resultRefs = matchResultRefs(
			block.text,
			options.views,
			options.phaseFilter,
			options.candidatePhasesByResultId,
			(offset) => lineAtOffset(text, block.start + offset),
		);
		// Align forward locator with the queried reference (recordId reverse audit) or the
		// first referenced result citation line (forward audit) for wrapped multi-line
		// paragraphs, so unambiguous forward/reverse locators agree per reference.
		const targetRef =
			options.targetQualifiedId !== undefined
				? resultRefs.find((ref) => ref.qualifiedId === options.targetQualifiedId)
				: undefined;
		const line =
			targetRef?.line ?? resultRefs.find((ref) => ref.line !== undefined)?.line ?? lineAtOffset(text, block.start);
		const locator = `${relativePath}:${line}`;
		const claimRefs = matchClaimRefs(block.text, options.claims, options.phaseFilter);
		const citationKeys = citeKeys(block.text);
		const evaluated = evaluateEvidence(strength, resultRefs, claimRefs, plain);
		let recheckRequired = false;
		let suggestedRewrite: string | undefined;

		// Citations must resolve to a known bib key (identity/version check is deterministic-local only).
		if (citationKeys.length > 0 && options.bib.size > 0) {
			for (const key of citationKeys) {
				if (!options.bib.has(key)) {
					findings.push({
						code: "EVIDENCE_CITE_KEY_NOT_FOUND",
						severity: "reminder",
						dimension: "identity_version",
						message: `citation key not found in local ref.bib: ${key}; source identity/version is unverified`,
						locator,
					});
				}
			}
		}
		// Linked claim-sources must carry a source identity and locator.
		for (const claim of claimRefs) {
			if (claim.missing === true) continue;
			if (claim.source === "unspecified" || claim.locator.trim().length === 0) {
				findings.push({
					code: "EVIDENCE_IDENTITY_VERSION_GAP",
					severity: "reminder",
					dimension: "identity_version",
					message: `claim-source ${claim.claimId} lacks a source identity or locator; identity/version context incomplete`,
					locator,
				});
			}
		}
		// Keep recording identity, method, scope, verdict, object version and validity visible
		// in every evidence detail message so a reviewer can compare the check with wording.
		const evidenceDetails = [
			...resultRefs.map((ref) => {
				const parts = [
					`outcome=${ref.outcome}`,
					`verified=${ref.verified}`,
					`evidence=${ref.evidenceStatus}`,
					`validity=${ref.validity ?? "-"}`,
				];
				if (ref.missing === true) parts.push("missing-ref");
				if (ref.evidenceScope !== undefined) parts.push(`scope=${ref.evidenceScope}`);
				if (ref.evidenceMethod !== undefined) parts.push(`method=${ref.evidenceMethod}`);
				if (ref.evidenceVerdict !== undefined) parts.push(`verdict=${ref.evidenceVerdict}`);
				if (ref.evidenceObjectRef !== undefined) {
					parts.push(
						`object=${ref.evidenceObjectRef}${ref.evidenceObjectVersion !== undefined ? `@${ref.evidenceObjectVersion}` : ""}`,
					);
				}
				return `${ref.qualifiedId}[${parts.join("; ")}]`;
			}),
			...claimRefs.map(
				(claim) =>
					`${claim.qualifiedId}[verdict=${claim.verdict}; source=${claim.source}; locator=${claim.locator}]`,
			),
		].join("; ");
		const linkedEvidence = [...resultRefs.map((r) => r.qualifiedId), ...claimRefs.map((c) => c.qualifiedId)];
		if (strength === "strong") {
			if (!evaluated.linked) {
				recheckRequired = true;
				suggestedRewrite = hedgeSuggestion(plain);
				findings.push({
					code: "EVIDENCE_UNTRACEABLE_CLAIM",
					severity: "important",
					dimension: "statement_strength",
					message: `strong statement has no traceable result ID, claim-source or citation: "${plain.slice(0, 160)}"`,
					locator,
					suggestedRewrite,
				});
			} else if (evaluated.contradicted) {
				recheckRequired = true;
				suggestedRewrite = hedgeSuggestion(plain);
				findings.push({
					code: "EVIDENCE_OVERSTRONG_CLAIM",
					severity: "important",
					dimension: "statement_strength",
					message: `strong statement conflicts with or exceeds recorded evidence (${evidenceDetails}); use wording faithful to the recorded direction and scope`,
					locator,
					suggestedRewrite,
					evidence: linkedEvidence,
				});
			} else if (evaluated.claimState === "conflicting_sources") {
				recheckRequired = true;
				suggestedRewrite = hedgeSuggestion(plain);
				findings.push({
					code: "EVIDENCE_SOURCE_CONFLICT",
					severity: "important",
					dimension: "statement_strength",
					message: `cited claim-sources disagree or differ in condition (${evidenceDetails}); preserve both sources and reconcile the wording; do not collapse them into a single verdict`,
					locator,
					suggestedRewrite,
					evidence: linkedEvidence,
				});
			} else if (evaluated.claimState === "insufficient" || evaluated.claimState === "ambiguous") {
				recheckRequired = true;
				suggestedRewrite = hedgeSuggestion(plain);
				const code =
					evaluated.claimState === "insufficient" ? "EVIDENCE_SOURCE_INSUFFICIENT" : "EVIDENCE_SOURCE_AMBIGUOUS";
				findings.push({
					code,
					severity: "important",
					dimension: "statement_strength",
					message: `strong statement cites ${evaluated.claimState} claim-source evidence (${evidenceDetails}); evidence is not sufficient/clear for strong wording`,
					locator,
					suggestedRewrite,
					evidence: linkedEvidence,
				});
			} else if (evaluated.claimState === "missing") {
				recheckRequired = true;
				suggestedRewrite = hedgeSuggestion(plain);
				const missingClaims = claimRefs
					.filter((claim) => claim.missing === true)
					.map((claim) => claim.qualifiedId)
					.join(", ");
				findings.push({
					code: "EVIDENCE_UNTRACEABLE_CLAIM",
					severity: "important",
					dimension: "statement_strength",
					message: `strong statement cites unresolved claim-source reference(s) ${missingClaims}; preserve and resolve the reference before strong wording`,
					locator,
					suggestedRewrite,
					evidence: linkedEvidence,
				});
			} else if (evaluated.ambiguousRefs.length > 0) {
				recheckRequired = true;
				suggestedRewrite = hedgeSuggestion(plain);
				findings.push({
					code: "EVIDENCE_AMBIGUOUS_REFERENCE",
					severity: "important",
					dimension: "statement_strength",
					message: `bare result reference(s) ${evaluated.ambiguousRefs.join(", ")} are ambiguous across phases; qualify the reference explicitly and confirm which phase is intended`,
					locator,
					suggestedRewrite,
					evidence: linkedEvidence,
				});
			} else if (evaluated.universalScope) {
				recheckRequired = true;
				suggestedRewrite = hedgeSuggestion(plain);
				findings.push({
					code: "EVIDENCE_OVERSTRONG_CLAIM",
					severity: "important",
					dimension: "statement_strength",
					message: `universal wording exceeds the recorded evidence (${evidenceDetails}); execution success or a passed point/same-version check cannot prove a universal proposition; state the checked scope or keep it pending recheck`,
					locator,
					suggestedRewrite,
					evidence: linkedEvidence,
				});
			} else if (evaluated.missingRefs.length > 0) {
				recheckRequired = true;
				suggestedRewrite = hedgeSuggestion(plain);
				findings.push({
					code: "EVIDENCE_UNVERIFIED_SUPPORT",
					severity: "important",
					dimension: "statement_strength",
					message: `strong statement cites unresolved result reference(s) ${evaluated.missingRefs.join(", ")} (${evidenceDetails}); unresolved references cannot support strong wording; recheck the reference or keep it pending`,
					locator,
					suggestedRewrite,
					evidence: linkedEvidence,
				});
				if (evaluated.relation === "uncertain") {
					findings.push({
						code: "EVIDENCE_RELATION_UNCERTAIN",
						severity: "reminder",
						dimension: "statement_strength",
						message: `cannot deterministically confirm whether the sentence states the same proposition/direction as the recorded result (${evidenceDetails}); request human/model review instead of asserting support or contradiction`,
						locator,
					});
				}
			} else if (evaluated.unverifiedSupport && !evaluated.unconditionalSupport && !evaluated.conditionalSupport) {
				recheckRequired = true;
				suggestedRewrite = hedgeSuggestion(plain);
				findings.push({
					code: "EVIDENCE_UNVERIFIED_SUPPORT",
					severity: "important",
					dimension: "statement_strength",
					message: `strong statement lacks verified same-version evidence (${evidenceDetails}); unverified/missing/stale/ran/failed evidence cannot support strong wording; recheck before keeping it`,
					locator,
					suggestedRewrite,
					evidence: linkedEvidence,
				});
				if (evaluated.relation === "uncertain") {
					findings.push({
						code: "EVIDENCE_RELATION_UNCERTAIN",
						severity: "reminder",
						dimension: "statement_strength",
						message: `cannot deterministically confirm whether the sentence states the same proposition/direction as the recorded result (${evidenceDetails}); request human/model review instead of asserting support or contradiction`,
						locator,
					});
				}
			} else if (evaluated.relation === "uncertain") {
				recheckRequired = true;
				findings.push({
					code: "EVIDENCE_RELATION_UNCERTAIN",
					severity: "reminder",
					dimension: "statement_strength",
					message: `cannot deterministically confirm whether the sentence states the same proposition/direction as the recorded result (${evidenceDetails}); request human/model review instead of asserting support or contradiction`,
					locator,
				});
			} else if (!evaluated.unconditionalSupport && !evaluated.conditionalSupport) {
				recheckRequired = true;
				suggestedRewrite = hedgeSuggestion(plain);
				if (evaluated.scopeIssues.length > 0) {
					findings.push({
						code: "EVIDENCE_SCOPE_MISMATCH",
						severity: "important",
						dimension: "source_context",
						message: `strong statement is not confirmed within the check scope (${evaluated.scopeIssues.join("; ")}); name the checked scope or recheck before claiming support`,
						locator,
						suggestedRewrite,
						evidence: linkedEvidence,
					});
				}
				findings.push({
					code: "EVIDENCE_OVERSTRONG_CLAIM",
					severity: "important",
					dimension: "statement_strength",
					message: `strong statement exceeds recorded evidence (${evidenceDetails}); use conditional wording and state the validity scope`,
					locator,
					suggestedRewrite,
					evidence: linkedEvidence,
				});
			}
		} else {
			if (evaluated.claimState === "missing") {
				recheckRequired = true;
				const missingClaims = claimRefs
					.filter((claim) => claim.missing === true)
					.map((claim) => claim.qualifiedId)
					.join(", ");
				findings.push({
					code: "EVIDENCE_UNTRACEABLE_CLAIM",
					severity: "reminder",
					dimension: "statement_strength",
					message: `sentence cites unresolved claim-source reference(s) ${missingClaims}; preserve and resolve the reference`,
					locator,
					evidence: linkedEvidence,
				});
			}
			if (evaluated.claimState === "conflicting_sources") {
				recheckRequired = true;
				findings.push({
					code: "EVIDENCE_SOURCE_CONFLICT",
					severity: "reminder",
					dimension: "statement_strength",
					message: `cited claim-sources disagree or differ in condition (${evidenceDetails}); preserve both sources for review`,
					locator,
					evidence: linkedEvidence,
				});
			}
			if (evaluated.ambiguousRefs.length > 0) {
				recheckRequired = true;
				findings.push({
					code: "EVIDENCE_AMBIGUOUS_REFERENCE",
					severity: "reminder",
					dimension: "statement_strength",
					message: `bare result reference(s) ${evaluated.ambiguousRefs.join(", ")} are ambiguous across phases; qualify the reference explicitly and confirm which phase is intended`,
					locator,
					evidence: linkedEvidence,
				});
			}
			if (evaluated.scopeIssues.length > 0 && evaluated.relation !== "uncertain") {
				recheckRequired = true;
				findings.push({
					code: "EVIDENCE_SCOPE_MISMATCH",
					severity: "reminder",
					dimension: "source_context",
					message: `statement is not confirmed within the recorded check scope (${evaluated.scopeIssues.join("; ")})`,
					locator,
					evidence: linkedEvidence,
				});
			}
			if (evaluated.missingRefs.length > 0) {
				recheckRequired = true;
				findings.push({
					code: "EVIDENCE_UNVERIFIED_SUPPORT",
					severity: "reminder",
					dimension: "statement_strength",
					message: `sentence cites unresolved result reference(s) ${evaluated.missingRefs.join(", ")} (${evidenceDetails}); recheck the reference`,
					locator,
					evidence: linkedEvidence,
				});
			}
			if (evaluated.relation === "uncertain") {
				recheckRequired = true;
				findings.push({
					code: "EVIDENCE_RELATION_UNCERTAIN",
					severity: "reminder",
					dimension: "statement_strength",
					message: `cannot deterministically confirm whether the sentence states the same proposition/direction as the recorded result (${evidenceDetails}); request human/model review instead of treating it as a direct contradiction`,
					locator,
					evidence: linkedEvidence,
				});
			}
		}
		// Recorded validity must appear in (or be compatible with) the sentence wording.
		// If the sentence's proposition/direction relation is uncertain, surface the manual
		// review reminder without stacking derived overstrong/condition conclusions.
		const validityMissing: string[] = [];
		if (evaluated.relation !== "uncertain") {
			for (const ref of resultRefs) {
				const validity = ref.validity?.trim() ?? "";
				if (validity.length === 0) continue;
				const match = conditionMatch(validity, plain);
				if (match !== "matched") {
					validityMissing.push(`${ref.qualifiedId}: ${validity} (${match})`);
				}
			}
		}
		if (validityMissing.length > 0) {
			if (strength === "strong" || evaluated.scopeIssues.length > 0) recheckRequired = true;
			findings.push({
				code: "EVIDENCE_CONDITION_OMITTED",
				severity: strength === "strong" ? "important" : "reminder",
				dimension: "source_context",
				message: `recorded validity condition not reflected in wording (${validityMissing.join("; ")})`,
				locator,
				...(suggestedRewrite !== undefined ? { suggestedRewrite } : {}),
			});
		}
		sentences.push({
			locator,
			file: relativePath,
			line,
			sectionKind: block.sectionKind,
			text: block.text,
			strength,
			resultRefs,
			claimRefs,
			citationKeys,
			linked: evaluated.linked,
			status: evaluated.status,
			...(evaluated.relation !== undefined ? { relation: evaluated.relation } : {}),
			...(evaluated.ambiguousRefs.length > 0 ? { ambiguous: true } : {}),
			recheckRequired,
			...(suggestedRewrite !== undefined ? { suggestedRewrite } : {}),
		});
	}
	return { sentences, findings, warnings };
}

function locateQuote(
	paths: StoragePaths,
	relativePath: string,
	query: string,
): { readonly lookup: QuoteLookupResult; readonly findings: AuditFinding[] } {
	const text = readBounded(paths, relativePath);
	if (text === null) {
		return {
			lookup: { query, status: "fallback", locator: null, formatOnly: false, recheckRequired: true, candidates: [] },
			findings: [],
		};
	}
	const exactIndex = text.indexOf(query);
	if (exactIndex >= 0) {
		return {
			lookup: {
				query,
				status: "exact",
				locator: `${relativePath}:${lineAtOffset(text, exactIndex)}`,
				formatOnly: false,
				recheckRequired: false,
				candidates: [],
			},
			findings: [],
		};
	}
	const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
	const normalizedFile = normalize(text);
	const normalizedQuery = normalize(query);
	const normalizedIndex = normalizedFile.indexOf(normalizedQuery);
	if (normalizedQuery.length > 0 && normalizedIndex >= 0) {
		// Map the normalized match back to an approximate original line.
		const anchor = normalizedQuery.split(" ")[0] ?? "";
		const anchorIndex = anchor.length > 0 ? text.indexOf(anchor) : -1;
		const line = anchorIndex >= 0 ? lineAtOffset(text, anchorIndex) : 1;
		return {
			lookup: {
				query,
				status: "normalized",
				locator: `${relativePath}:${line}`,
				formatOnly: true,
				recheckRequired: false,
				candidates: [],
			},
			findings: [],
		};
	}
	// Fallback: propose candidate paragraphs from the same file (no auto-edit).
	const queryTokens = significantTokens(query);
	const candidates: EvidenceCandidateParagraph[] = [];
	const paragraphPattern = /[^\n](?:[^\n]|\n(?!\s*\n))*/g;
	for (const match of text.matchAll(paragraphPattern)) {
		const excerpt = match[0];
		const overlap = tokenOverlap(queryTokens, significantTokens(excerpt));
		if (overlap <= 0) continue;
		const start = match.index ?? 0;
		candidates.push({
			locator: `${relativePath}:${lineAtOffset(text, start)}`,
			excerpt: excerpt.replace(/\s+/g, " ").trim().slice(0, 300),
			similarity: Number((overlap / Math.max(1, queryTokens.size)).toFixed(3)),
		});
	}
	candidates.sort((a, b) => b.similarity - a.similarity);
	const top = candidates.slice(0, 5);
	return {
		lookup: { query, status: "fallback", locator: null, formatOnly: false, recheckRequired: true, candidates: top },
		findings: [
			{
				code: "EVIDENCE_QUOTE_LOCATOR_FALLBACK",
				severity: "reminder",
				dimension: "source_context",
				message:
					"quoted sentence no longer matches exactly (manual edit/line wrap); candidate paragraphs returned for re-check; original text is not modified",
				locator: top[0]?.locator ?? relativePath,
			},
		],
	};
}

function reverseLookup(
	paths: StoragePaths,
	graph: IncludeGraph,
	qualifiedId: string,
	phaseId: string,
	resultId: string,
	candidatePhasesByResultId: ReadonlyMap<string, readonly string[]>,
	phaseFilter: string | undefined,
): {
	readonly affected: Array<Record<string, unknown>>;
	readonly ambiguous: Array<Record<string, unknown>>;
	readonly findings: AuditFinding[];
	readonly warnings: string[];
	readonly scannedFiles: string[];
	readonly coverageGaps: readonly IncludeGap[];
	readonly coverageComplete: boolean;
} {
	const affected: Array<Record<string, unknown>> = [];
	const ambiguous: Array<Record<string, unknown>> = [];
	const findings: AuditFinding[] = includeGapFindings(graph.gaps);
	const warnings: string[] = [];
	const scannedFiles: string[] = [];
	for (const file of graph.files) {
		const relativePath = file.path;
		const read = tryReadIncludeFile(paths, relativePath);
		if (!read.ok) continue;
		scannedFiles.push(relativePath);
		const text = read.content;
		const fileKind = file.kind;
		const abstracts = abstractRanges(text);
		const captions = captionRanges(text);
		const lines = text.split("\n");
		let offset = 0;
		for (let index = 0; index < lines.length; index += 1) {
			const line = lines[index];
			const lineOffset = offset;
			offset += line.length + 1;
			// Forward scan and reverse lookup share comment stripping/token parsing: inline %
			// comments never erase a real reference, and each reference resolves independently.
			const codeLine = stripLineComment(line);
			const tokens = extractResultRefTokens(codeLine);
			if (tokens.length === 0) continue;
			let matched = false;
			let ambiguousCandidates: string[] | null = null;
			for (const token of tokens) {
				if (token.phaseId !== undefined) {
					if (token.phaseId === phaseId && token.id === resultId) matched = true;
					continue;
				}
				if (token.id !== resultId) continue;
				const phases = candidatePhasesByResultId.get(token.id) ?? [];
				if (phases.length > 1) {
					if (phaseFilter !== undefined && phases.includes(phaseFilter)) {
						// Explicit phaseId disambiguates bare references exactly like forward scan.
						if (phaseFilter === phaseId) matched = true;
					} else {
						ambiguousCandidates = phases.map((phase) => `${phase}:${token.id}`);
					}
				} else {
					matched = true;
				}
			}
			if (!matched && ambiguousCandidates === null) continue;
			const sectionKind =
				fileKind === "translation"
					? "translation"
					: classifyRange(lineOffset, lineOffset + line.length, fileKind, abstracts, captions);
			const entry = {
				file: relativePath,
				line: index + 1,
				locator: `${relativePath}:${index + 1}`,
				sectionKind,
				excerpt: line.replace(/\s+/g, " ").trim().slice(0, 300),
			};
			if (matched) affected.push(entry);
			if (ambiguousCandidates !== null) {
				ambiguous.push({ ...entry, candidates: ambiguousCandidates });
			}
		}
	}
	for (const gap of graph.gaps) warnings.push(`coverage gap: ${gap.message} (at ${gap.locator})`);
	if (graph.missingRoots.length > 0) warnings.push(`manuscript file not found: ${graph.missingRoots.join(", ")}`);
	if (ambiguous.length > 0) {
		warnings.push(
			`ambiguous bare result reference(s) for ${qualifiedId} need confirmation: ${ambiguous.map((entry) => `${String(entry.locator)} (${(entry.candidates as string[]).join(", ")})`).join("; ")}`,
		);
	}
	if (scannedFiles.length === 0 && graph.missingRoots.length === 0) {
		warnings.push("no manuscript files found for reverse lookup");
	}
	if (affected.length === 0 && ambiguous.length === 0) {
		if (graph.gaps.length > 0) {
			warnings.push(
				`no manuscript passage references ${qualifiedId} in scanned files (${scannedFiles.join(", ") || "none"}), but coverage is incomplete (${graph.gaps.length} include gap(s)); do not conclude the whole manuscript is unaffected`,
			);
			findings.push({
				code: "EVIDENCE_COVERAGE_INCOMPLETE",
				severity: "reminder",
				dimension: "source_context",
				message: `reverse lookup found no passage for ${qualifiedId} but include coverage is incomplete (${graph.gaps.length} gap(s)); unscanned/restricted content must be checked manually`,
				locator: graph.gaps[0]?.locator ?? "project/main.tex",
			});
		} else {
			warnings.push(`no manuscript passage references ${qualifiedId}`);
		}
	} else if (graph.gaps.length > 0) {
		warnings.push(
			`reverse lookup covered ${scannedFiles.length} file(s) for ${qualifiedId}, with ${graph.gaps.length} coverage gap(s); unscanned content may contain further mentions`,
		);
	}
	return {
		affected,
		ambiguous,
		findings,
		warnings,
		scannedFiles,
		coverageGaps: graph.gaps,
		coverageComplete: graph.gaps.length === 0,
	};
}

function translationStrengthFinding(paths: StoragePaths, mainPath: string | undefined): AuditFinding[] {
	const enPath = mainPath ?? "project/main.tex";
	const zhPath = "project/main.zh.tex";
	const enRead = tryReadIncludeFile(paths, enPath);
	const zhRead = tryReadIncludeFile(paths, zhPath);
	if (!enRead.ok || !zhRead.ok) return [];
	const strengthOfAbstract = (text: string, filePath: string): { strength: string; locator: string } | null => {
		const match = /\\begin\{abstract\}([\s\S]*?)\\end\{abstract\}/.exec(text);
		if (!match) return null;
		const start = match.index ?? 0;
		const plain = stripTex(match[1]);
		return { strength: classifyStrength(plain), locator: `${filePath}:${lineAtOffset(text, start)}` };
	};
	const en = strengthOfAbstract(enRead.content, enPath);
	const zh = strengthOfAbstract(zhRead.content, zhPath);
	if (!en || !zh) return [];
	if (en.strength === "strong" && zh.strength !== "strong") {
		return [
			{
				code: "EVIDENCE_TRANSLATION_STRENGTH_MISMATCH",
				severity: "reminder",
				dimension: "source_context",
				message: `abstract wording strength differs between ${enPath} (strong) and ${zhPath} (${zh.strength}); align the conditional wording`,
				locator: zh.locator,
			},
		];
	}
	if (zh.strength === "strong" && en.strength !== "strong") {
		return [
			{
				code: "EVIDENCE_TRANSLATION_STRENGTH_MISMATCH",
				severity: "reminder",
				dimension: "source_context",
				message: `abstract wording strength differs between ${zhPath} (strong) and ${enPath} (${en.strength}); align the conditional wording`,
				locator: en.locator,
			},
		];
	}
	return [];
}

export function auditManuscriptEvidence(input: AuditInput): AuditResult {
	if (typeof input.projectRoot !== "string" || input.projectRoot.length === 0) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"audit kind=manuscript-evidence requires a configured projectRoot",
		);
	}
	const paths = resolveStoragePaths(input.projectRoot);
	const payload = input.payload;
	const phaseFilter = typeof payload.phaseId === "string" && payload.phaseId.length > 0 ? payload.phaseId : undefined;
	const limitRaw = typeof payload.limit === "number" && Number.isInteger(payload.limit) ? payload.limit : 20;
	const limit = Math.min(Math.max(limitRaw, 1), 100);
	const explicitPath = payload.path !== undefined ? safeRelativePath(payload.path, "path") : undefined;
	if (explicitPath !== undefined && !explicitPath.startsWith("project/")) {
		throw new WorkflowOperationError(
			"PATH_DENIED",
			"manuscript-evidence path must stay inside the managed project/ manuscript root",
			{ field: "path" },
		);
	}
	const recordIdRaw =
		payload.recordId !== undefined
			? typeof payload.recordId === "string" && payload.recordId.length > 0
				? payload.recordId
				: (() => {
						throw new WorkflowOperationError("INVALID_INPUT", "audit recordId must be a non-empty string");
					})()
			: undefined;
	const quoteRaw =
		typeof payload.source === "string" && payload.source.trim().length > 0 ? payload.source.trim() : undefined;
	if (quoteRaw !== undefined && quoteRaw.length > 4000) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"audit source/quote exceeds 4000 characters; query a short sentence or a specific paragraph",
		);
	}

	// Keep all-phase views for explicit qualified cross-phase references; bare ids still use
	// phaseFilter in matchResultRefs, so default phase-scope semantics stay unchanged.
	const { views, warnings } = collectViews(paths, undefined);
	const claims = collectClaims(paths, phaseFilter);
	const bib = bibKeys(paths);
	const allWarnings = [...warnings];
	const findings: AuditFinding[] = [];
	const targetPath = explicitPath ?? "project/main.tex";

	const allSentences: EvidenceSentence[] = [];
	let sentences: EvidenceSentence[] = [];
	let affected: Array<Record<string, unknown>> = [];
	let ambiguous: Array<Record<string, unknown>> = [];
	let quoteLookup: QuoteLookupResult | undefined;
	let targetRecord: ResultRecordView | null = null;
	let graph: IncludeGraph;
	let scannedRoots = 0;

	const candidatePhasesByResultId = new Map<string, string[]>();
	const noteCandidatePhase = (id: string, phase: string): void => {
		const phases = candidatePhasesByResultId.get(id) ?? [];
		if (!phases.includes(phase)) phases.push(phase);
		candidatePhasesByResultId.set(id, phases);
	};
	for (const view of views) noteCandidatePhase(view.id, view.phaseId);
	try {
		const stateForCandidates = loadStateOrThrow(paths).state;
		for (const node of stateForCandidates.workflow.nodes) {
			for (const pointer of node.results) noteCandidatePhase(pointer.id, node.id);
		}
	} catch {
		// no readable state: active/archived views remain the candidate set
	}

	const scanOptions = {
		...(phaseFilter !== undefined ? { phaseFilter } : {}),
		views,
		claims,
		bib,
		candidatePhasesByResultId,
	};
	const scanGraphFiles = (
		sourceGraph: IncludeGraph,
		includeGapFindingsInForward: boolean,
		targetQualifiedId?: string,
	): void => {
		const perScanOptions = targetQualifiedId !== undefined ? { ...scanOptions, targetQualifiedId } : scanOptions;
		for (const file of sourceGraph.files) {
			const scanned = scanFile(paths, file.path, file.kind, perScanOptions);
			scannedRoots += 1;
			allSentences.push(...scanned.sentences);
			findings.push(...scanned.findings);
			allWarnings.push(...scanned.warnings);
		}
		if (includeGapFindingsInForward && sourceGraph.gaps.length > 0) {
			findings.push(...includeGapFindings(sourceGraph.gaps));
			for (const gap of sourceGraph.gaps) allWarnings.push(`coverage gap: ${gap.message} (at ${gap.locator})`);
		}
	};

	if (recordIdRaw !== undefined) {
		const match = /^(?:((?:0[0-9]|[1-9][0-9])(?:\.[1-9][0-9]*)?):)?(R[1-9][0-9]*)$/.exec(recordIdRaw);
		if (!match)
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`invalid recordId: ${recordIdRaw} (expected R<n> or <phase>:R<n>)`,
			);
		const qualifiedPhase = match[1];
		const resultId = match[2];
		const effectivePhase = qualifiedPhase ?? phaseFilter;
		const allRecords = listResultRecords(paths);
		if (!allRecords.ok) throw new WorkflowOperationError(allRecords.error.code, allRecords.error.message);
		for (const record of allRecords.data) noteCandidatePhase(record.id, record.phase);
		const found = allRecords.data.find(
			(record) => record.id === resultId && (effectivePhase === undefined || record.phase === effectivePhase),
		);
		if (found) {
			targetRecord = buildActiveResultView(paths, found);
		} else {
			// Archived result pointer fallback (read-only via state, no restore/scan).
			try {
				const state = loadStateOrThrow(paths).state;
				const pointer = findResultViewsByPointer(paths, state, {
					...(effectivePhase !== undefined ? { phaseId: effectivePhase } : {}),
					recordId: resultId,
				});
				if (pointer.views.length > 0 && pointer.views[0] !== undefined) {
					targetRecord = pointer.views[0];
					allWarnings.push(...pointer.warnings);
				}
			} catch {
				// fall through to NOT_FOUND
			}
		}
		if (targetRecord === null)
			throw new WorkflowOperationError("NOT_FOUND", `result record not found: ${recordIdRaw}`);
		const targetPhases = candidatePhasesByResultId.get(resultId) ?? [];
		if (!targetPhases.includes(targetRecord.phaseId)) {
			candidatePhasesByResultId.set(resultId, [...targetPhases, targetRecord.phaseId]);
		}
		const roots =
			explicitPath !== undefined
				? [explicitPath]
				: ["project/main.tex", "project/main.zh.tex", "project/main.brief.md"];
		graph = resolveIncludeGraph(paths, roots, {
			optionalRoots: new Set(["project/main.zh.tex", "project/main.brief.md"]),
		});
		const reverse = reverseLookup(
			paths,
			graph,
			targetRecord.qualifiedId,
			targetRecord.phaseId,
			targetRecord.id,
			candidatePhasesByResultId,
			phaseFilter,
		);
		affected = reverse.affected;
		ambiguous = reverse.ambiguous;
		findings.push(...reverse.findings);
		allWarnings.push(...reverse.warnings);
		// Scan every resolved manuscript file (following static includes) for wording issues.
		// `limit` bounds returned sentences only; all reachable blocks are checked and summarized.
		scanGraphFiles(graph, false, targetRecord.qualifiedId);
		for (const missing of graph.missingRoots) {
			allWarnings.push(`manuscript file not found: ${missing}`);
		}
	} else {
		graph = resolveIncludeGraph(paths, [targetPath]);
		scanGraphFiles(graph, true);
		for (const missing of graph.missingRoots) {
			allWarnings.push(`manuscript file not found: ${missing}`);
		}
		if (graph.files.length === 0 && graph.missingRoots.length > 0) {
			allWarnings.push(`no manuscript files found for ${targetPath}`);
		}
		// Echo root missing-compatible warning when no file was readable.
		if (scannedRoots === 0 && graph.files.length === 0 && !allWarnings.some((w) => w.includes(targetPath))) {
			allWarnings.push(`manuscript file not found: ${targetPath}`);
		}
	}

	const sentencesChecked = allSentences.length;
	const sentencesReturned = Math.min(limit, sentencesChecked);
	sentences = allSentences.slice(0, sentencesReturned);
	const sentencesTruncated = sentencesChecked > sentencesReturned;
	const omittedSentenceCount = sentencesChecked - sentencesReturned;
	const firstOmittedSentenceLocator =
		sentencesTruncated && allSentences[sentencesReturned] !== undefined
			? allSentences[sentencesReturned].locator
			: null;
	const fileCoverage = graph.files.map((file) => {
		const checked = allSentences.filter((sentence) => sentence.file === file.path).length;
		const returned = sentences.filter((sentence) => sentence.file === file.path).length;
		return { file: file.path, reachable: true, sentencesChecked: checked, sentencesReturned: returned };
	});
	const missingSet = new Set(graph.missingRoots);
	for (const missing of missingSet) {
		fileCoverage.push({ file: missing, reachable: false, sentencesChecked: 0, sentencesReturned: 0 });
	}
	const sentenceCoverage = {
		displayLimit: limit,
		sentencesChecked,
		sentencesReturned,
		truncated: sentencesTruncated,
		omittedSentenceCount,
		firstOmittedSentenceLocator,
		files: fileCoverage,
		continuation: sentencesTruncated
			? `display limit ${limit} (max 100): ${omittedSentenceCount} checked sentence(s) not returned; first omitted at ${firstOmittedSentenceLocator}; all findings are summarized in findings/sentenceCoverage; audit has no offset/slice parameter, so inspect the firstOmittedSentenceLocator in the manuscript (or narrow with an explicit path/source) for remaining sentences beyond the limit`
			: null,
	};

	if (quoteRaw !== undefined) {
		const located = locateQuote(paths, targetPath, quoteRaw);
		quoteLookup = located.lookup;
		findings.push(...located.findings);
	}

	findings.push(...translationStrengthFinding(paths, explicitPath));

	const statements = findings.filter((finding) => finding.dimension === "statement_strength");
	const identity = findings.filter((finding) => finding.dimension === "identity_version");
	const contextFindings = findings.filter((finding) => finding.dimension === "source_context");
	const dimensions = {
		identity_version: {
			checked: claims.length,
			findings: identity.length,
			note: "checks linked claim-source source/locator presence and citation keys against local ref.bib; remote version/retraction verification is BLOCKED",
		},
		source_context: {
			checked: allSentences.filter((sentence) => sentence.linked).length,
			findings: contextFindings.length,
			note: "checks recorded validity wording, check scope/method/object visibility, include coverage and abstract translation strength; original-context reading remains manual/model judgement",
		},
		physical_comparability: {
			checked: 0,
			findings: 0,
			note: "not adjudicated automatically; linked validity/units and check scope are surfaced so a human/model can compare definitions, boundaries and limit order",
		},
		statement_strength: {
			checked: sentencesChecked,
			findings: statements.length,
			note: "flags strong/universal wording when linked evidence is unverified/missing/stale/ran/failed, conditional, contradicted, insufficient/ambiguous/conflicting, out of checked scope or untraceable; weak conditional statements are preserved without findings; display limit does not reduce checked coverage",
		},
	};

	const uniqueFindings = findings.filter(
		(finding, index, arr) =>
			arr.findIndex(
				(item) =>
					item.code === finding.code && item.locator === finding.locator && item.message === finding.message,
			) === index,
	);
	const coverageGaps = graph.gaps;
	const scannedFiles = graph.files.map((file) => file.path);
	return {
		kind: "manuscript-evidence",
		ok: !hasImportant(uniqueFindings),
		findings: uniqueFindings,
		uncovered: UNCOVERED_BASE,
		blocked: {
			compile: "BLOCKED",
			visual: "BLOCKED",
			live: "BLOCKED",
			note: "Read-only local deterministic audit: no compilation, no rendered visual verification, no live network verification, no disk writes.",
		},
		readOnly: true,
		warnings: [...new Set(allWarnings)],
		phaseId: phaseFilter ?? null,
		targetPath,
		scannedFiles,
		coverageGaps,
		coverageComplete: coverageGaps.length === 0,
		displayLimit: limit,
		sentencesChecked,
		sentencesReturned,
		sentencesTruncated,
		omittedSentenceCount,
		firstOmittedSentenceLocator,
		sentenceCoverage,
		...(targetRecord !== null ? { resultRecord: targetRecord } : {}),
		sentences,
		...(recordIdRaw !== undefined
			? {
					affected,
					...(ambiguous.length > 0 ? { ambiguous } : {}),
					recordId: targetRecord?.qualifiedId ?? recordIdRaw,
				}
			: {}),
		...(quoteLookup !== undefined ? { quoteLookup } : {}),
		dimensions,
	} as AuditResult;
}
