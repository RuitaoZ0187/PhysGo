// Deterministic offline tex-review checks (references/tables/units/report-numbers/
// translation invariants/structure). Never compiles, never performs visual review,
// never writes acceptance. Optional real compilation is a separate mockable action.

import { join, posix } from "node:path";
import { WorkflowOperationError } from "../contracts/ports.ts";
import { lstatSync } from "../files.ts";
import { auditNumericUnits, auditTableConsistency, auditTexReferences, type TexFinding } from "../helpers/tex.ts";
import { sha256Hex } from "../storage/index.ts";
import {
	type BoundedLogFile,
	computeTexBaseStateHash,
	parseTexLogText,
	readBoundedFilePrefix,
	type TexLogSummary,
	type TexReadTarget,
	validateTexReadTargetPath,
} from "./compile.ts";
import {
	GLOSSARY_LEDGER_PATH,
	MAIN_TEX_PATH,
	MAIN_ZH_TEX_PATH,
	MANUSCRIPT_BLOCKED_BOUNDARY,
	MANUSCRIPT_BUILD_DIR,
	MANUSCRIPT_REVIEW_SCHEMA_VERSION,
	PROJECT_BIB_PATH,
	SOURCE_BIB_PATH,
	TERMINOLOGY_LEDGER_PATH,
	TRANSLATION_LEDGER_PATH,
} from "./constants.ts";
import { verifyReportNumbers } from "./numbers.ts";
import {
	computeDigestOf,
	listFilesBounded,
	type ManuscriptContext,
	normalizeManuscriptRelativePath,
	readTextSafe,
	validateManuscriptTargetPath,
} from "./paths.ts";
import { makePreparedOperation, type PreparedManuscriptOperation } from "./prepared.ts";
import { commitManuscriptWrites } from "./storage.ts";

import {
	checkTexEnvironmentBalance,
	checkTranslationInvariants,
	type TranslationFinding,
} from "./translation-check.ts";

import { readTranslationLedgers } from "./translation-ledger.ts";

export interface ReviewFinding {
	readonly code: string;
	readonly severity: "important" | "reminder" | "info";
	readonly message: string;
	readonly locator: string;
	readonly area?: string;
	readonly expected?: unknown;
	readonly actual?: unknown;
	readonly field?: string;
	readonly details?: Readonly<Record<string, unknown>>;
}

export interface TexReviewReport {
	readonly schemaVersion: typeof MANUSCRIPT_REVIEW_SCHEMA_VERSION;
	readonly ok: boolean;
	readonly targetFiles: readonly string[];
	readonly fileHashes: Readonly<Record<string, string>>;
	readonly findings: readonly ReviewFinding[];
	readonly uncovered: readonly string[];
	readonly warnings: readonly string[];
	readonly buildLogs: readonly BuildLogEntry[];
	readonly summary: {
		readonly important: number;
		readonly reminders: number;
		readonly infos: number;
		readonly total: number;
	};
	readonly checks: readonly string[];
	readonly boundaries: typeof MANUSCRIPT_BLOCKED_BOUNDARY;
	readonly compileStatus: "BLOCKED";
	readonly visualStatus: "BLOCKED";
	readonly liveStatus: "BLOCKED";
	readonly advisory: true;
	readonly acceptance: false;
}

export interface BuildLogEntry {
	readonly path: string;
	readonly exists: boolean;
	readonly bytes: number;
	readonly sha256: string | null;
	readonly truncated?: boolean;
	readonly summary: TexLogSummary | null;
}

const REVIEW_MAX_LOG_BYTES = 2_097_152;

const REVIEW_UNCOVERED = [
	"semantic physics correctness/claim strength requires C/D review (offline deterministic checks cannot prove physics)",
	"real compilation via TeX toolchain is BLOCKED in deterministic review (use action=compile with a configured host process port)",
	"rendered page/visual/layout verification is BLOCKED offline (requires rendered pages + eyes fallback)",
	"live DOI/arXiv/citation verification is BLOCKED offline",
] as const;

function mapTexFindings(findings: readonly TexFinding[], area: string, fallbackLocator: string): ReviewFinding[] {
	return findings.map((finding) => ({
		code: finding.code,
		severity: finding.severity,
		message: finding.message,
		locator: finding.locator || fallbackLocator,
		area,
		...(finding.expected !== undefined ? { expected: finding.expected } : {}),
		...(finding.actual !== undefined ? { actual: finding.actual } : {}),
		...(finding.field !== undefined ? { field: finding.field } : {}),
		...(finding.details !== undefined ? { details: finding.details } : {}),
	}));
}

function mapTranslationFindings(findings: readonly TranslationFinding[], defaultLocator: string): ReviewFinding[] {
	return findings.map((finding) => ({
		code: finding.code,
		severity: finding.severity === "error" ? "important" : "reminder",
		message: finding.message,
		locator: defaultLocator,
		area: "translation",
		...(finding.details !== undefined ? { details: finding.details } : {}),
	}));
}

function parseLogFindings(logPath: string, content: string): ReviewFinding[] {
	const findings: ReviewFinding[] = [];
	const lines = content.split(/\r?\n/);
	for (let index = 0; index < lines.length; index += 1) {
		const trimmed = lines[index].trim();
		if (trimmed.length === 0) continue;
		const locator = `${logPath}:line ${index + 1}`;
		const refMatch = /Reference\s+[`']([^'`]+)['`].*undefined/i.exec(trimmed);
		if (refMatch !== null) {
			findings.push({
				code: "LOG_UNDEFINED_REFERENCE",
				severity: "important",
				message: `undefined reference in log: ${refMatch[1] ?? ""}`,
				locator,
				area: "compile-log",
				details: { key: refMatch[1] ?? "" },
			});
			continue;
		}
		const citeMatch = /Citation\s+[`']([^'`]+)['`].*undefined/i.exec(trimmed);
		if (citeMatch !== null) {
			findings.push({
				code: "LOG_UNDEFINED_CITATION",
				severity: "important",
				message: `undefined citation in log: ${citeMatch[1] ?? ""}`,
				locator,
				area: "compile-log",
				details: { key: citeMatch[1] ?? "" },
			});
			continue;
		}
		if (trimmed.startsWith("!") || /^Fatal error occurred/i.test(trimmed)) {
			findings.push({
				code: "LOG_ERROR",
				severity: "important",
				message: `log error: ${trimmed}`,
				locator,
				area: "compile-log",
			});
			continue;
		}
		if (
			trimmed.includes("Warning") ||
			trimmed.startsWith("Overfull") ||
			trimmed.startsWith("Underfull") ||
			trimmed.startsWith("Missing character")
		) {
			findings.push({
				code: "LOG_WARNING",
				severity: "reminder",
				message: `log warning: ${trimmed}`,
				locator,
				area: "compile-log",
			});
		}
	}
	return findings;
}

const INCLUDE_RE = /\\(?:input|include)\s*\{([^}]+)\}/g;

function stripTexCommentsForImports(text: string): string {
	return text.replace(/(^|[^\\])%[^\n]*/gm, "$1");
}

function texStem(path: string): string {
	return path.slice(path.lastIndexOf("/") + 1).replace(/\.(?:tex|ltx)$/i, "");
}

function logStem(path: string): string {
	return path.slice(path.lastIndexOf("/") + 1).replace(/\.log$/i, "");
}

function expandTexIncludes(
	ctx: ManuscriptContext,
	targetFiles: string[],
	contents: Map<string, string>,
	fileHashes: Record<string, string>,
	warnings: string[],
): void {
	const queue = [...targetFiles];
	const maxFiles = 50;
	while (queue.length > 0 && contents.size < maxFiles) {
		const currentPath = queue.shift() as string;
		const content = contents.get(currentPath);
		if (content === undefined) continue;
		const clean = stripTexCommentsForImports(content);
		const baseDir = posix.dirname(currentPath);
		for (const match of clean.matchAll(INCLUDE_RE)) {
			if (contents.size >= maxFiles) break;
			const rawTarget = (match[1] ?? "").trim();
			if (rawTarget.length === 0 || rawTarget.startsWith("/") || rawTarget.includes("\\")) continue;
			const hasExt = posix.extname(rawTarget).length > 0;
			const candidates = hasExt
				? [posix.normalize(`${baseDir}/${rawTarget}`)]
				: [posix.normalize(`${baseDir}/${rawTarget}.tex`), posix.normalize(`${baseDir}/${rawTarget}`)];
			let resolved: string | null = null;
			for (const candidate of candidates) {
				if (candidate.startsWith("../") || candidate === ".." || candidate.startsWith("/")) continue;
				if (!(candidate.startsWith("project/") || candidate.startsWith("phases/"))) continue;
				if (contents.has(candidate)) {
					resolved = candidate;
					break;
				}
				try {
					const text = readTextSafe(ctx, candidate, { allowMissing: true, maxBytes: 2_097_152 });
					if (text !== null) {
						resolved = candidate;
						targetFiles.push(candidate);
						contents.set(candidate, text);
						fileHashes[candidate] = `sha256:${sha256Hex(text)}`;
						queue.push(candidate);
						break;
					}
				} catch {
					// Non-manuscript paths or inaccessible includes are reported as warnings below.
				}
			}
			if (resolved === null && candidates[0] !== undefined) {
				const warning = `included TeX target not found: ${candidates[0]}`;
				if (!warnings.includes(warning)) warnings.push(warning);
			}
		}
	}
}

function buildLogEntry(logPath: string, file: BoundedLogFile): BuildLogEntry {
	const summary = parseTexLogText(file.text, logPath);
	return {
		path: logPath,
		exists: true,
		bytes: file.bytes,
		sha256: file.sha256,
		truncated: file.truncated,
		summary: {
			...summary,
			exists: true,
			path: logPath,
			bytes: file.bytes,
			readBytes: file.readBytes,
			truncated: file.truncated,
			sha256: file.sha256,
		},
	};
}

function collectBuildLogPaths(ctx: ManuscriptContext, contents: Map<string, string>): string[] {
	const stems = new Set([...contents.keys()].map(texStem));
	if (stems.size === 0) return [];
	const buildDirs = new Set<string>([MANUSCRIPT_BUILD_DIR]);
	for (const file of contents.keys()) {
		const dir = posix.dirname(file);
		buildDirs.add(dir === "." || dir === "" ? "build" : `${dir}/build`);
		const segments = file.split("/");
		if (segments[0] === "phases" && segments.length >= 3) {
			buildDirs.add(`${segments[0]}/${segments[1]}/work/build`);
		}
	}
	const files: string[] = [];
	for (const dir of [...buildDirs].sort((a, b) => a.localeCompare(b))) {
		try {
			files.push(...listFilesBounded(ctx, dir, { limit: 300, maxDepth: 3 }));
		} catch {
			// Missing/unsafe build directory: skip this candidate root.
		}
	}
	const candidates = files.filter((file) => file.toLowerCase().endsWith(".log") && stems.has(logStem(file)));
	const withMtime = candidates.map((file) => {
		try {
			const stats = lstatSync(join(ctx.storage.projectRoot, ...file.split("/")));
			return { file, mtimeMs: stats.mtimeMs };
		} catch {
			return { file, mtimeMs: 0 };
		}
	});
	withMtime.sort((a, b) => b.mtimeMs - a.mtimeMs || b.file.localeCompare(a.file));
	const out: string[] = [];
	const seenStems = new Set<string>();
	for (const item of withMtime) {
		const stem = logStem(item.file);
		if (seenStems.has(stem)) continue;
		seenStems.add(stem);
		out.push(item.file);
		if (out.length >= 10) break;
	}
	return out;
}

function numericUnitFindings(targetPath: string, content: string): ReviewFinding[] {
	const clean = content.replace(/(^|[^\\])%[^\n]*/gm, "$1");
	const findings: ReviewFinding[] = [];
	const numericTokens = verifyReportNumbers({ reportText: clean });
	if (numericTokens.ok) {
		const withUnits = numericTokens.data.reportNumbers.filter(
			(token) => token.kind === "unit" || token.kind === "percent",
		);
		const valueUnits = new Map<string, Set<string>>();
		for (const token of withUnits) {
			const unit = token.kind === "percent" ? "%" : (token.unit ?? "");
			const key = String(token.value);
			const set = valueUnits.get(key) ?? new Set<string>();
			set.add(unit);
			valueUnits.set(key, set);
		}
		for (const [value, units] of [...valueUnits.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
			if (units.size > 1) {
				findings.push({
					code: "TEX_UNIT_VALUE_CONFLICT",
					severity: "reminder",
					message: `numeric value ${value} appears with multiple units: ${[...units].sort().join(", ")}`,
					locator: targetPath,
					area: "numeric-units",
					details: { value: Number(value), units: [...units].sort() },
				});
			}
		}
		const items = withUnits.map((token) => ({
			value: token.value,
			...(token.kind === "percent" ? { unit: "%" } : token.unit !== undefined ? { unit: token.unit } : {}),
			locator: `${targetPath}:offset ${token.offset}`,
		}));
		if (items.length > 0) {
			const unitsReport = auditNumericUnits({ items, locator: `${targetPath}#numeric-units` });
			findings.push(...mapTexFindings(unitsReport.findings, "numeric-units", targetPath));
		}
	}
	return findings;
}

export interface TexReviewInput {
	readonly targetPaths: readonly string[];
	readonly sourceText?: string;
	readonly notes?: string;
}

export interface TexReviewResult {
	readonly report: TexReviewReport;
	readonly reportPath: string;
	readonly reportContent: string;
	readonly existingReport: string | null;
	readonly baseFiles: readonly string[];
}

export function buildTexReview(ctx: ManuscriptContext, input: TexReviewInput, reportPath: string): TexReviewResult {
	if (input.targetPaths.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "review requires at least one target TeX path");
	}
	const targetFiles: string[] = [];
	const contents = new Map<string, string>();
	const findings: ReviewFinding[] = [];
	const warnings: string[] = [];
	const fileHashes: Record<string, string> = {};
	for (const raw of input.targetPaths) {
		const path = normalizeManuscriptRelativePath(raw, "path");
		if (contents.has(path)) continue;
		const text = readTextSafe(ctx, path, { allowMissing: false, maxBytes: 2_097_152 });
		if (text === null) throw new WorkflowOperationError("NOT_FOUND", `review target not found: ${path}`);
		targetFiles.push(path);
		contents.set(path, text);
		fileHashes[path] = `sha256:${sha256Hex(text)}`;
	}
	expandTexIncludes(ctx, targetFiles, contents, fileHashes, warnings);

	const bibProject = readTextSafe(ctx, PROJECT_BIB_PATH, { allowMissing: true, maxBytes: 2_097_152 });
	const bibSource = readTextSafe(ctx, SOURCE_BIB_PATH, { allowMissing: true, maxBytes: 2_097_152 });
	const bibContent = bibProject ?? bibSource ?? undefined;
	if (bibContent === undefined) {
		warnings.push("project/ref.bib and references/ref.bib are missing; citation key existence check skipped");
	}

	const texDocs = [...contents.entries()].map(([path, content]) => ({
		path,
		content,
		locator: path,
	}));
	const references = auditTexReferences({
		files: texDocs,
		...(bibContent !== undefined ? { bibContent, locator: "bib" } : {}),
		locator: targetFiles[0],
	});
	findings.push(...mapTexFindings(references.findings, "references", targetFiles[0]));
	warnings.push(...references.warnings);

	const buildLogs: BuildLogEntry[] = [];
	const parsedLogPaths = new Set<string>();
	const parsedBuildLogFiles: string[] = [];
	const recordBuildLog = (logPath: string): void => {
		if (parsedLogPaths.has(logPath)) return;
		const file = readBoundedFilePrefix(ctx, logPath, REVIEW_MAX_LOG_BYTES);
		if (!file.exists) return;
		if (file.truncated) {
			warnings.push(
				`build log ${logPath} truncated at ${file.readBytes}/${file.bytes} bytes; findings use bounded prefix only`,
			);
		}
		findings.push(...parseLogFindings(logPath, file.text));
		parsedLogPaths.add(logPath);
		parsedBuildLogFiles.push(logPath);
		buildLogs.push(buildLogEntry(logPath, file));
	};
	for (const [path, content] of contents.entries()) {
		const tableReport = auditTableConsistency({ tex: content, locator: path });
		findings.push(...mapTexFindings(tableReport.findings, "tables", path));
		warnings.push(...tableReport.warnings);
		findings.push(...numericUnitFindings(path, content));
		const structure = checkTexEnvironmentBalance(content, path);
		findings.push(...mapTranslationFindings(structure.findings, path));
		const logPath = path.replace(/\.(?:tex|ltx)$/i, ".log");
		recordBuildLog(logPath);
	}
	for (const buildLogPath of collectBuildLogPaths(ctx, contents)) {
		recordBuildLog(buildLogPath);
	}

	if (input.sourceText !== undefined) {
		const firstPath = targetFiles[0];
		const firstContent = contents.get(firstPath) ?? "";
		const numbers = verifyReportNumbers({
			reportText: firstContent,
			sourceText: input.sourceText,
		});
		if (!numbers.ok) {
			findings.push({
				code: numbers.error.code,
				severity: "important",
				message: numbers.error.message,
				locator: firstPath,
				area: "report-numbers",
			});
		} else {
			for (const item of numbers.data.findings) {
				if (item.status === "mismatched") {
					findings.push({
						code: "REPORT_NUMBER_MISMATCH",
						severity: "important",
						message: `report number ${item.raw} does not match source (${item.reason ?? "mismatch"})`,
						locator: `${firstPath}:offset ${item.offset}`,
						area: "report-numbers",
						details: { ...item },
					});
				} else if (item.status === "missing_source") {
					findings.push({
						code: "REPORT_NUMBER_MISSING_SOURCE",
						severity: "reminder",
						message: `report number ${item.raw} has no comparable source number (${item.reason ?? "missing_source"})`,
						locator: `${firstPath}:offset ${item.offset}`,
						area: "report-numbers",
						details: { ...item },
					});
				}
			}
			warnings.push(...numbers.data.warnings);
		}
	}

	// Translation invariants when a bilingual pair exists.
	const zhExists =
		targetFiles.includes(MAIN_ZH_TEX_PATH) ||
		readTextSafe(ctx, MAIN_ZH_TEX_PATH, { allowMissing: true, maxBytes: 2_097_152 }) !== null;
	const enExists =
		targetFiles.includes(MAIN_TEX_PATH) ||
		readTextSafe(ctx, MAIN_TEX_PATH, { allowMissing: true, maxBytes: 2_097_152 }) !== null;
	if (zhExists && enExists) {
		const zhText =
			contents.get(MAIN_ZH_TEX_PATH) ??
			readTextSafe(ctx, MAIN_ZH_TEX_PATH, { allowMissing: true, maxBytes: 2_097_152 });
		const enText =
			contents.get(MAIN_TEX_PATH) ?? readTextSafe(ctx, MAIN_TEX_PATH, { allowMissing: true, maxBytes: 2_097_152 });
		if (zhText !== null && enText !== null) {
			try {
				const ledgers = readTranslationLedgers(ctx);
				const check = checkTranslationInvariants({
					sourceTex: zhText,
					translatedTex: enText,
					glossary: ledgers.glossaryRecord,
					...(ledgers.glossary !== null || ledgers.terminology !== null
						? (() => {
								const requiredTerms = [
									...new Set(
										[...(ledgers.glossary?.entries ?? []), ...(ledgers.terminology?.entries ?? [])]
											.filter((entry) => entry.required)
											.map((entry) => entry.sourceTerm),
									),
								];
								return requiredTerms.length > 0 ? { requiredTerms } : {};
							})()
						: {}),
				});
				if (check.ok) {
					findings.push(...mapTranslationFindings(check.data.findings, `${MAIN_ZH_TEX_PATH} -> ${MAIN_TEX_PATH}`));
					warnings.push(...check.data.warnings);
				}
			} catch (error) {
				findings.push({
					code: "TRANSLATION_LEDGER_INVALID",
					severity: "important",
					message: `translation ledger could not be read: ${error instanceof Error ? error.message : String(error)}`,
					locator: TRANSLATION_LEDGER_PATH,
					area: "translation",
				});
			}
		}
	}

	if (input.notes !== undefined && input.notes.trim().length > 0) {
		findings.push({
			code: "REVIEW_NOTE",
			severity: "info",
			message: input.notes.trim().slice(0, 1000),
			locator: "notes",
			area: "notes",
		});
	}

	const important = findings.filter((finding) => finding.severity === "important").length;
	const reminders = findings.filter((finding) => finding.severity === "reminder").length;
	const infos = findings.filter((finding) => finding.severity === "info").length;
	const report: TexReviewReport = {
		schemaVersion: MANUSCRIPT_REVIEW_SCHEMA_VERSION,
		ok: important === 0,
		targetFiles,
		fileHashes,
		findings,
		uncovered: [...REVIEW_UNCOVERED],
		warnings: [...new Set(warnings)],
		buildLogs,
		summary: { important, reminders, infos, total: findings.length },
		checks: [
			"references",
			"tables",
			"numeric-units",
			"report-numbers",
			"translation-invariants",
			"environment-structure",
			"compile-log-if-present",
		],
		boundaries: MANUSCRIPT_BLOCKED_BOUNDARY,
		compileStatus: "BLOCKED",
		visualStatus: "BLOCKED",
		liveStatus: "BLOCKED",
		advisory: true,
		acceptance: false,
	};
	const reportContent = renderReviewReportMarkdown(report);
	const existingReport = readTextSafe(ctx, reportPath, { allowMissing: true, maxBytes: 2_097_152 });
	const baseFiles = [
		...targetFiles,
		reportPath,
		PROJECT_BIB_PATH,
		SOURCE_BIB_PATH,
		MAIN_ZH_TEX_PATH,
		MAIN_TEX_PATH,
		TRANSLATION_LEDGER_PATH,
		TERMINOLOGY_LEDGER_PATH,
		GLOSSARY_LEDGER_PATH,
		...parsedBuildLogFiles,
	];
	return { report, reportPath, reportContent, existingReport, baseFiles };
}

function renderReviewReportMarkdown(report: TexReviewReport): string {
	const lines: string[] = [
		"# TeX review report",
		"",
		`- schemaVersion: ${report.schemaVersion}`,
		`- ok: ${report.ok}`,
		`- targets: ${report.targetFiles.join(", ")}`,
		`- summary: important=${report.summary.important}, reminder=${report.summary.reminders}, info=${report.summary.infos}, total=${report.summary.total}`,
		`- compileStatus: ${report.compileStatus} (BLOCKED)`,
		`- visualStatus: ${report.visualStatus} (BLOCKED)`,
		`- liveStatus: ${report.liveStatus} (BLOCKED)`,
		"- advisory: true; acceptance: false (never writes acceptance or promotes a manuscript)",
		"",
		"## File hashes",
		"",
		...report.targetFiles.map((path) => `- ${path}: ${report.fileHashes[path] ?? "(missing)"}`),
		"",
		"## Findings",
		"",
	];
	if (report.findings.length === 0) lines.push("- none");
	else {
		for (const finding of report.findings) {
			lines.push(
				`- [${finding.severity}]${finding.area ? ` (${finding.area})` : ""} ${finding.code} @ ${finding.locator}: ${finding.message}`,
			);
		}
	}
	lines.push("", "## Uncovered", "");
	for (const item of report.uncovered) lines.push(`- ${item}`);
	lines.push("", "## Build logs", "");
	if (report.buildLogs.length === 0) lines.push("- none");
	else {
		for (const log of report.buildLogs) {
			const counts = log.summary?.counts;
			lines.push(
				`- ${log.path}: bytes=${log.bytes}, undefinedCitations=${counts?.undefinedCitations ?? 0}, undefinedReferences=${counts?.undefinedReferences ?? 0}, fatalErrors=${counts?.fatalErrors ?? 0}, overfull=${counts?.overfull ?? 0}, underfull=${counts?.underfull ?? 0}, missingCharacters=${counts?.missingCharacters ?? 0}`,
			);
		}
	}
	lines.push("", "## Warnings", "");
	if (report.warnings.length === 0) lines.push("- none");
	else for (const warning of report.warnings) lines.push(`- ${warning}`);
	lines.push("");
	return lines.join("\n");
}

function parseReviewTargets(payload: Record<string, unknown>): string[] {
	const targets: string[] = [];
	const rawPath = typeof payload.path === "string" ? payload.path : undefined;
	if (typeof payload.target === "string" && payload.target.length > 0) targets.push(payload.target);
	else if (rawPath?.toLowerCase().endsWith(".md") && payload.target === undefined) {
		targets.push(MAIN_TEX_PATH);
	} else if (rawPath !== undefined) targets.push(rawPath);
	else targets.push(MAIN_TEX_PATH);
	if (Array.isArray(payload.files)) {
		for (const item of payload.files) {
			if (typeof item !== "string" || item.length === 0) {
				throw new WorkflowOperationError("INVALID_INPUT", "files entries must be non-empty strings");
			}
			targets.push(item);
		}
	}
	return targets;
}

function defaultReviewReportPath(target: TexReadTarget): string {
	const normalized = target.path;
	const slash = normalized.lastIndexOf("/");
	const base = slash >= 0 ? normalized.slice(slash + 1) : normalized;
	const stem = base.replace(/\.(?:tex|ltx)$/i, "") || "tex";
	if (target.kind === "phase-docs" || target.kind === "phase-work" || target.kind === "ordinary") {
		return `project/review-${stem}.md`;
	}
	const dir = slash >= 0 ? normalized.slice(0, slash) : "project";
	return `${dir}/review-${stem}.md`;
}

function readReviewSourcePayload(ctx: ManuscriptContext, payload: Record<string, unknown>): string | undefined {
	if (payload.source === undefined) return undefined;
	if (typeof payload.source !== "string" || payload.source.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "source must be a non-empty string");
	}
	const raw = payload.source;
	if (raw.includes("\n")) return raw;
	try {
		const normalized = normalizeManuscriptRelativePath(raw, "source");
		const existing = readTextSafe(ctx, normalized, { allowMissing: true, maxBytes: 2_097_152 });
		if (existing !== null) return existing;
	} catch {
		// Treat non-path source strings as inline text below.
	}
	return raw;
}

export function prepareReview(ctx: ManuscriptContext, payload: Record<string, unknown>): PreparedManuscriptOperation {
	if (payload.visual === true) {
		throw new WorkflowOperationError(
			"DISABLED",
			"visual review is BLOCKED offline: requires rendered pages and eyes fallback; no visual pass is claimed",
			{ reason: "visual_verification_blocked", visualStatus: "BLOCKED" },
		);
	}
	if (payload.visual !== undefined && typeof payload.visual !== "boolean") {
		throw new WorkflowOperationError("INVALID_INPUT", "visual must be boolean when provided");
	}
	let phaseId: string | undefined;
	if (payload.phaseId !== undefined) {
		if (typeof payload.phaseId !== "string" || payload.phaseId.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "phaseId must be a non-empty string", { field: "phaseId" });
		}
		phaseId = payload.phaseId;
	}
	const rawTargets = parseReviewTargets(payload);
	const targets: string[] = [];
	const targetInfos: TexReadTarget[] = [];
	for (const raw of rawTargets) {
		const info = validateTexReadTargetPath(ctx, raw, {
			...(phaseId !== undefined ? { phaseId } : {}),
			allowedExtensions: [".tex", ".ltx"],
		});
		if (!targets.includes(info.path)) {
			targets.push(info.path);
			targetInfos.push(info);
		}
	}
	const firstTarget =
		targetInfos[0] ?? validateTexReadTargetPath(ctx, MAIN_TEX_PATH, { allowedExtensions: [".tex", ".ltx"] });
	const rawPath = typeof payload.path === "string" ? payload.path : undefined;
	const reportPathRaw: string =
		typeof payload.outputPath === "string"
			? payload.outputPath
			: rawPath?.toLowerCase().endsWith(".md")
				? rawPath
				: defaultReviewReportPath(firstTarget);
	const reportPhaseId =
		phaseId ??
		(firstTarget.kind === "phase-docs" || firstTarget.kind === "phase-work" ? firstTarget.phaseId : undefined);
	const reportPath = validateManuscriptTargetPath(ctx, reportPathRaw, {
		...(reportPhaseId !== undefined ? { phaseId: reportPhaseId } : {}),
		allowedExtensions: [".md"],
	});
	const notes = typeof payload.notes === "string" ? payload.notes : undefined;
	if (notes !== undefined && notes.length > 4000) {
		throw new WorkflowOperationError("INVALID_INPUT", "notes exceeds 4000 characters");
	}
	const sourceText = readReviewSourcePayload(ctx, payload);
	return makePreparedOperation<TexReviewResult>(
		ctx,
		"review",
		() => {
			const built = buildTexReview(
				ctx,
				{
					targetPaths: targets,
					...(sourceText !== undefined ? { sourceText } : {}),
					...(notes !== undefined ? { notes } : {}),
				},
				reportPath,
			);
			const baseState = computeTexBaseStateHash(ctx, built.report.targetFiles, built.baseFiles);
			const baseStateHash = baseState.baseStateHash;
			const previewDigest = computeDigestOf({
				action: "review",
				targets: built.report.targetFiles,
				fileHashes: built.report.fileHashes,
				dependencies: baseState.scan.dependencies,
				rc: baseState.scan.rc,
				reportPath,
				reportContentSha256: `sha256:${sha256Hex(built.reportContent)}`,
				baseStateHash,
			});
			const summary = `tex-review ${built.report.targetFiles.join(", ")}: ${built.report.ok ? "clean" : `${built.report.summary.important} important finding(s)`} (${built.report.summary.total} total); write ${reportPath}; compile/visual/live BLOCKED`;
			return {
				preview: { previewDigest, baseStateHash, summary },
				confirmExtra:
					"Review is advisory only (acceptance: false); it never compiles or claims visual/live verification (explicitly BLOCKED).",
				plan: built,
			};
		},
		(plan) => {
			const changed = plan.existingReport !== plan.reportContent;
			const commit = changed
				? commitManuscriptWrites(
						ctx,
						[{ relativePath: plan.reportPath, content: plan.reportContent, mode: 0o644 }],
						{ action: "review", reason: "tex-review report" },
					)
				: { changed: false, files: [], readBackOk: true as const };
			const data = {
				schemaVersion: MANUSCRIPT_REVIEW_SCHEMA_VERSION,
				changed: commit.changed,
				ok: plan.report.ok,
				reportPath: plan.reportPath,
				report: plan.report,
				findings: plan.report.findings,
				uncovered: plan.report.uncovered,
				warnings: plan.report.warnings,
				summary: plan.report.summary,
				compileStatus: "BLOCKED" as const,
				visualStatus: "BLOCKED" as const,
				liveStatus: "BLOCKED" as const,
				blocked: MANUSCRIPT_BLOCKED_BOUNDARY,
				...(commit.changed && "backupRef" in commit && commit.backupRef !== undefined
					? { backupRef: commit.backupRef, backupId: commit.backupId }
					: {}),
				files: commit.files,
				readBackOk: true as const,
				advisory: true as const,
				acceptance: false as const,
			};
			return commit.changed ? { ok: true, outcome: "committed", data } : { ok: true, outcome: "read_only", data };
		},
	);
}
