// Deterministic read-only audit op (`workflow_read op=audit`).
//
// Kinds: citation | units | tex | translation | report-numbers | claim-source.
// Pure local reads + deterministic checks only: never compiles, never performs
// visual review, never uses network/live verification, never writes files or
// project state. compile/visual/live are explicitly marked BLOCKED.

import { createHash } from "node:crypto";
import { isAbsolute, join, sep } from "node:path";
import { auditComputationArtifacts } from "../computation/artifacts.ts";
import { WorkflowOperationError } from "../contracts/ports.ts";
import { type Dirent, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, type Stats } from "../files.ts";
import { auditBibEntries, auditClaimSourceRecord, relocateQuoteInText } from "../helpers/citation.ts";
import { auditNumericUnits, auditTableConsistency, auditTexReferences, type TexFinding } from "../helpers/tex.ts";
import {
	AUDIT_BLOCKED_BOUNDARY,
	AUDIT_KINDS as BASE_AUDIT_KINDS,
	MAIN_TEX_PATH,
	MAIN_ZH_TEX_PATH,
	PROJECT_BIB_PATH,
	SOURCE_BIB_PATH,
	TRANSLATION_LEDGER_PATH,
} from "../manuscript/constants.ts";
import { extractNumbersFromText, verifyReportNumbers } from "../manuscript/numbers.ts";
import {
	checkTexEnvironmentBalance,
	checkTranslationInvariants,
	type TranslationFinding,
} from "../manuscript/translation-check.ts";
import { auditManuscriptEvidence } from "./manuscript-evidence.ts";

/**
 * Audit kinds accepted by this engine. The frozen manuscript constants file is
 * owned by the manuscript lane in 0.0.11, so computation is added here rather
 * than editing engine/manuscript/** from the host/audit lane.
 */
export const AUDIT_KINDS = [...BASE_AUDIT_KINDS, "computation"] as const;

export const EXTENDED_AUDIT_KINDS = AUDIT_KINDS;

export type ExtendedAuditKind = (typeof EXTENDED_AUDIT_KINDS)[number];

export interface AuditFinding {
	readonly code: string;
	readonly severity: "important" | "reminder" | "info";
	readonly message: string;
	readonly locator: string;
	readonly [key: string]: unknown;
}

export interface AuditInput {
	readonly projectRoot: string | null;
	readonly payload: Record<string, unknown>;
	/** Host-authorized computeDir real path for kind "computation"; never taken from payload. */
	readonly computeDirRoot?: string;
}

export interface AuditResult {
	readonly kind: ExtendedAuditKind;
	readonly ok: boolean;
	readonly findings: readonly AuditFinding[];
	readonly uncovered: readonly string[];
	readonly blocked: typeof AUDIT_BLOCKED_BOUNDARY;
	readonly readOnly: true;
	readonly warnings: readonly string[];
	readonly [key: string]: unknown;
}

const MAX_AUDIT_FILE_BYTES = 2_097_152;

const AUDIT_PATH_PATTERN_SAFE =
	/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*\\)(?!^[A-Za-z]:)(?!.*:\/\/)[^\u0000-\u001f\u007f]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeAuditPath(value: unknown, field = "path"): string {
	if (typeof value !== "string" || value.length === 0 || value.length > 500) {
		throw new WorkflowOperationError("PATH_DENIED", `${field} must be a non-empty project-relative path`, {
			field,
		});
	}
	if (value.startsWith("~") || !AUDIT_PATH_PATTERN_SAFE.test(value)) {
		throw new WorkflowOperationError("PATH_DENIED", `${field} must stay inside the project root`, { field });
	}
	const segments = value.split("/");
	if (segments.some((segment) => segment === "." || segment === ".." || segment.startsWith("."))) {
		throw new WorkflowOperationError("PATH_DENIED", `${field} must not contain traversal/dot segments`, {
			field,
		});
	}
	return segments.join("/");
}

function rootRealOf(root: string): string {
	if (!existsSync(root)) throw new WorkflowOperationError("NOT_FOUND", "workflow project root does not exist");
	let real: string;
	try {
		real = realpathSync(root);
	} catch {
		throw new WorkflowOperationError("NOT_FOUND", "workflow project root is not readable");
	}
	if (!lstatSync(real).isDirectory()) {
		throw new WorkflowOperationError("NOT_FOUND", "workflow project root is not a directory");
	}
	return real;
}

function resolveReadPath(
	root: string,
	relativePath: string,
	allowDirectory = false,
): { readonly exists: boolean; readonly absolutePath: string } {
	const relative = normalizeAuditPath(relativePath);
	const rootReal = rootRealOf(root);
	let cursor = rootReal;
	const segments = relative.split("/");
	for (let index = 0; index < segments.length; index += 1) {
		const next = join(cursor, segments[index]);
		if (!(next === rootReal || next.startsWith(`${rootReal}${sep}`))) {
			throw new WorkflowOperationError("PATH_DENIED", "path escapes project root", { path: relative });
		}
		let stats: Stats;
		try {
			stats = lstatSync(next);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | undefined)?.code;
			if (code === "ENOENT" || code === "ENOTDIR") {
				return { exists: false, absolutePath: join(rootReal, ...segments) };
			}
			throw new WorkflowOperationError("IO_FAILED", "failed to inspect audit path");
		}
		if (stats.isSymbolicLink()) {
			throw new WorkflowOperationError("PATH_DENIED", `symlink is not allowed: ${relative}`, {
				path: relative,
				reason: "symlink_not_allowed",
			});
		}
		if (index < segments.length - 1 && !stats.isDirectory()) {
			return { exists: false, absolutePath: join(rootReal, ...segments) };
		}
		if (index === segments.length - 1) {
			if (allowDirectory ? !stats.isDirectory() : !stats.isFile()) {
				throw new WorkflowOperationError(
					"PATH_DENIED",
					allowDirectory ? `target is not a directory: ${relative}` : `target is not a regular file: ${relative}`,
					{ path: relative },
				);
			}
			return { exists: true, absolutePath: next };
		}
		cursor = next;
	}
	return { exists: false, absolutePath: join(rootReal, ...segments) };
}

function readAuditText(
	projectRoot: string | null,
	relativePath: string,
	options: { readonly allowMissing?: boolean; readonly field?: string } = {},
): string | null {
	if (projectRoot === null) {
		throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is required to read audit files");
	}
	const relative = normalizeAuditPath(relativePath, options.field ?? "path");
	const resolved = resolveReadPath(projectRoot, relative);
	if (!resolved.exists) {
		if (options.allowMissing === true) return null;
		throw new WorkflowOperationError("NOT_FOUND", `audit file does not exist: ${relative}`, { path: relative });
	}
	const stats = lstatSync(resolved.absolutePath);
	if (stats.size > MAX_AUDIT_FILE_BYTES) {
		throw new WorkflowOperationError("INVALID_INPUT", `audit file exceeds size limit: ${relative}`, {
			path: relative,
			maxBytes: MAX_AUDIT_FILE_BYTES,
		});
	}
	const raw = readFileSync(resolved.absolutePath, "utf8");
	if (raw.includes("\u0000")) {
		throw new WorkflowOperationError("STATE_CORRUPT", `audit file contains NUL bytes: ${relative}`, {
			path: relative,
		});
	}
	return raw;
}

function mapTexFinding(finding: TexFinding, fallbackLocator: string, area?: string): AuditFinding {
	return {
		code: finding.code,
		severity: finding.severity,
		message: finding.message,
		locator: finding.locator || fallbackLocator,
		...(area !== undefined ? { area } : {}),
		...(finding.expected !== undefined ? { expected: finding.expected } : {}),
		...(finding.actual !== undefined ? { actual: finding.actual } : {}),
		...(finding.field !== undefined ? { field: finding.field } : {}),
		...(finding.details !== undefined ? { details: finding.details } : {}),
	};
}

function mapTranslationFinding(finding: TranslationFinding, fallbackLocator: string): AuditFinding {
	return {
		code: finding.code,
		severity: finding.severity === "error" ? "important" : "reminder",
		message: finding.message,
		locator: fallbackLocator,
		originalSeverity: finding.severity,
		...(finding.command !== undefined ? { command: finding.command } : {}),
		...(finding.key !== undefined ? { key: finding.key } : {}),
		...(finding.environment !== undefined ? { environment: finding.environment } : {}),
		...(finding.details !== undefined ? { details: finding.details } : {}),
	};
}

function hasImportant(findings: readonly AuditFinding[]): boolean {
	return findings.some((finding) => finding.severity === "important");
}

const UNCOVERED_COMMON = [
	"semantic physics truth and claim strength are C/D review work, not proven by deterministic audit",
	"live citation/DOI/arXiv verification: BLOCKED (no network in audit)",
	"real TeX compilation: BLOCKED (read-only audit never spawns processes)",
	"rendered visual/layout verification: BLOCKED (requires rendered pages + eyes fallback)",
] as const;

function parseTolerancePayload(payload: Record<string, unknown>): unknown {
	return payload.tolerance;
}

function parseWhitelistPayload(payload: Record<string, unknown>): unknown {
	return payload.whitelist;
}

// ---------------------------------------------------------------------------
// citation

function auditCitation(input: AuditInput): AuditResult {
	const { payload, projectRoot } = input;
	const findings: AuditFinding[] = [];
	const warnings: string[] = [];
	const texDocs: { path: string; content: string; locator: string }[] = [];
	const rawPaths: string[] = [];
	if (payload.path !== undefined) {
		if (typeof payload.path === "string") rawPaths.push(payload.path);
		else if (Array.isArray(payload.path)) {
			for (const item of payload.path) {
				if (typeof item !== "string") {
					throw new WorkflowOperationError("INVALID_INPUT", "audit path entries must be strings");
				}
				rawPaths.push(item);
			}
		} else {
			throw new WorkflowOperationError("INVALID_INPUT", "audit path must be a string or string[]");
		}
	} else if (payload.target !== undefined) {
		if (typeof payload.target !== "string") {
			throw new WorkflowOperationError("INVALID_INPUT", "audit target must be a string");
		}
		rawPaths.push(payload.target);
	} else if (projectRoot !== null) {
		rawPaths.push(MAIN_TEX_PATH);
	}
	for (const raw of rawPaths) {
		const path = normalizeAuditPath(raw, "path");
		const text = readAuditText(projectRoot, path, { allowMissing: true, field: "path" });
		if (text === null) {
			findings.push({
				code: "FILE_MISSING",
				severity: "important",
				message: `audit file is missing: ${path}`,
				locator: path,
			});
			continue;
		}
		texDocs.push({ path, content: text, locator: path });
	}

	let bibContent: string | undefined;
	let bibEntries: unknown[] | undefined;
	if (typeof payload.referenceText === "string") {
		bibContent = payload.referenceText;
	} else if (Array.isArray(payload.entries)) {
		bibEntries = payload.entries;
		const bibAudit = auditBibEntries(payload.entries);
		findings.push(
			...bibAudit.findings.map((finding) => ({
				code: finding.code,
				severity: finding.severity,
				message: finding.message,
				locator: finding.locator,
				...(finding.expected !== undefined ? { expected: finding.expected } : {}),
				...(finding.actual !== undefined ? { actual: finding.actual } : {}),
				...(finding.details !== undefined ? { details: finding.details } : {}),
			})),
		);
		warnings.push(...bibAudit.warnings);
	} else if (projectRoot !== null) {
		bibContent =
			readAuditText(projectRoot, PROJECT_BIB_PATH, { allowMissing: true, field: "path" }) ??
			readAuditText(projectRoot, SOURCE_BIB_PATH, { allowMissing: true, field: "path" }) ??
			undefined;
		if (bibContent === undefined) {
			warnings.push("no bibliography content provided/found; citation key existence check skipped");
		}
	}

	const report = auditTexReferences({
		...(texDocs.length > 0 ? { files: texDocs, locator: texDocs[0]?.path ?? "tex" } : { locator: "tex" }),
		...(bibContent !== undefined ? { bibContent, locator: "bib" } : {}),
		...(bibEntries !== undefined ? { bibEntries } : {}),
	});
	findings.push(...report.findings.map((finding) => mapTexFinding(finding, "citation", "citation")));
	warnings.push(...report.warnings);
	const ok = !hasImportant(findings);
	return {
		kind: "citation",
		ok,
		findings,
		uncovered: [
			...UNCOVERED_COMMON,
			"citation audit checks keys/labels/structure only; source content truth is not verified",
		],
		blocked: AUDIT_BLOCKED_BOUNDARY,
		readOnly: true,
		warnings: [...new Set(warnings)],
		citedKeys: report.citedKeys,
		labels: report.labels,
		duplicateLabels: report.duplicateLabels,
		missingCiteKeys: report.missingCiteKeys,
		missingRefLabels: report.missingRefLabels,
		files: texDocs.map((doc) => doc.path),
		offlineOnly: true,
	};
}

// ---------------------------------------------------------------------------
// units

function auditUnits(input: AuditInput): AuditResult {
	const { payload, projectRoot } = input;
	const findings: AuditFinding[] = [];
	const warnings: string[] = [];
	let items: unknown[];
	let baseLocator = "units";
	const expectedUnitByQuantity: Record<string, string> = {};
	if (Array.isArray(payload.entries)) {
		items = payload.entries.map((entry, index) => {
			if (typeof entry === "string") return { value: entry, locator: `entries[${index}]` };
			if (!isRecord(entry)) {
				throw new WorkflowOperationError("INVALID_INPUT", `units entries[${index}] must be object or string`);
			}
			const quantity = typeof entry.quantity === "string" ? entry.quantity : undefined;
			if (quantity !== undefined && typeof entry.expectedUnit === "string") {
				expectedUnitByQuantity[quantity] = entry.expectedUnit;
			}
			return entry;
		});
		if (typeof payload.path === "string" && payload.path.length > 0) {
			baseLocator = normalizeAuditPath(payload.path, "path");
		}
	} else if (typeof payload.path === "string" || typeof payload.target === "string") {
		const path = normalizeAuditPath(payload.path ?? payload.target, "path");
		baseLocator = path;
		const text = readAuditText(projectRoot, path, { allowMissing: false, field: "path" });
		if (text === null) throw new WorkflowOperationError("NOT_FOUND", `units audit file missing: ${path}`);
		items = extractNumbersFromText(text)
			.filter((token) => token.kind === "unit" || token.kind === "percent")
			.map((token) => ({
				value: token.value,
				...(token.kind === "percent" ? { unit: "%" } : token.unit !== undefined ? { unit: token.unit } : {}),
				locator: `${path}:offset ${token.offset}`,
			}));
	} else if (payload.glossary !== undefined && isRecord(payload.glossary)) {
		items = [];
	} else {
		throw new WorkflowOperationError("INVALID_INPUT", "audit kind=units requires entries or path");
	}
	if (isRecord(payload.glossary)) {
		for (const [quantity, unit] of Object.entries(payload.glossary)) {
			if (typeof quantity === "string" && typeof unit === "string") expectedUnitByQuantity[quantity] = unit;
		}
	}
	const report = auditNumericUnits({
		items: items as never,
		...(Object.keys(expectedUnitByQuantity).length > 0 ? { expectedUnitByQuantity } : {}),
		locator: baseLocator,
	});
	findings.push(...report.findings.map((finding) => mapTexFinding(finding, baseLocator, "units")));
	warnings.push(...report.warnings);
	return {
		kind: "units",
		ok: report.ok && !hasImportant(findings),
		findings,
		uncovered: [
			...UNCOVERED_COMMON,
			"unit conversion is applied only from explicit tables/rules; no implicit global unit inference",
		],
		blocked: AUDIT_BLOCKED_BOUNDARY,
		readOnly: true,
		warnings: [...new Set(warnings)],
		items: report.items,
		conversionsUsed: report.conversionsUsed,
		offlineOnly: true,
	};
}

// ---------------------------------------------------------------------------
// tex

function parseLog(path: string, content: string): AuditFinding[] {
	const findings: AuditFinding[] = [];
	const lines = content.split(/\r?\n/);
	for (let index = 0; index < lines.length; index += 1) {
		const trimmed = lines[index].trim();
		if (trimmed.length === 0) continue;
		const locator = `${path}:line ${index + 1}`;
		const ref = /Reference\s+[`']([^'`]+)['`].*undefined/i.exec(trimmed);
		if (ref !== null) {
			findings.push({
				code: "LOG_UNDEFINED_REFERENCE",
				severity: "important",
				message: `undefined reference: ${ref[1] ?? ""}`,
				locator,
				details: { key: ref[1] ?? "" },
			});
			continue;
		}
		const cite = /Citation\s+[`']([^'`]+)['`].*undefined/i.exec(trimmed);
		if (cite !== null) {
			findings.push({
				code: "LOG_UNDEFINED_CITATION",
				severity: "important",
				message: `undefined citation: ${cite[1] ?? ""}`,
				locator,
				details: { key: cite[1] ?? "" },
			});
			continue;
		}
		if (trimmed.startsWith("!") || /^Fatal error occurred/i.test(trimmed)) {
			findings.push({ code: "LOG_ERROR", severity: "important", message: `log error: ${trimmed}`, locator });
		} else if (
			trimmed.includes("Warning") ||
			trimmed.startsWith("Overfull") ||
			trimmed.startsWith("Underfull") ||
			trimmed.startsWith("Missing character")
		) {
			findings.push({ code: "LOG_WARNING", severity: "reminder", message: `log warning: ${trimmed}`, locator });
		}
	}
	return findings;
}

function auditTex(input: AuditInput): AuditResult {
	const { payload, projectRoot } = input;
	const findings: AuditFinding[] = [];
	const warnings: string[] = [];
	const paths: string[] = [];
	if (payload.path !== undefined) {
		if (typeof payload.path === "string") paths.push(payload.path);
		else if (Array.isArray(payload.path)) {
			for (const item of payload.path) {
				if (typeof item !== "string")
					throw new WorkflowOperationError("INVALID_INPUT", "path entries must be strings");
				paths.push(item);
			}
		} else throw new WorkflowOperationError("INVALID_INPUT", "audit path must be string or string[]");
	} else if (typeof payload.target === "string") {
		paths.push(payload.target);
	} else {
		paths.push(MAIN_TEX_PATH);
	}
	const docs: { path: string; content: string; locator: string }[] = [];
	for (const raw of paths) {
		const path = normalizeAuditPath(raw, "path");
		if (docs.some((doc) => doc.path === path)) continue;
		const text = readAuditText(projectRoot, path, { allowMissing: true, field: "path" });
		if (text === null) {
			findings.push({
				code: path === MAIN_TEX_PATH ? "MAIN_FILE_MISSING" : "FILE_MISSING",
				severity: "important",
				message: `TeX audit file is missing: ${path}`,
				locator: path,
			});
			continue;
		}
		docs.push({ path, content: text, locator: path });
	}
	let bibContent: string | undefined;
	if (typeof payload.referenceText === "string") bibContent = payload.referenceText;
	else if (projectRoot !== null) {
		bibContent =
			readAuditText(projectRoot, PROJECT_BIB_PATH, { allowMissing: true, field: "path" }) ??
			readAuditText(projectRoot, SOURCE_BIB_PATH, { allowMissing: true, field: "path" }) ??
			undefined;
	}
	const references = auditTexReferences({
		files: docs,
		...(bibContent !== undefined ? { bibContent, locator: "bib" } : {}),
		locator: docs[0]?.path ?? paths[0] ?? MAIN_TEX_PATH,
	});
	findings.push(
		...references.findings.map((finding) => mapTexFinding(finding, docs[0]?.path ?? MAIN_TEX_PATH, "references")),
	);
	warnings.push(...references.warnings);
	const numericFindings: AuditFinding[] = [];
	for (const doc of docs) {
		const tables = auditTableConsistency({ tex: doc.content, locator: doc.path });
		findings.push(...tables.findings.map((finding) => mapTexFinding(finding, doc.path, "tables")));
		warnings.push(...tables.warnings);
		const balance = checkTexEnvironmentBalance(doc.content, doc.path);
		findings.push(...balance.findings.map((finding) => mapTranslationFinding(finding, doc.path)));
		const tokens = extractNumbersFromText(doc.content).filter(
			(token) => token.kind === "unit" || token.kind === "percent",
		);
		const valueUnits = new Map<string, Set<string>>();
		for (const token of tokens) {
			const unit = token.kind === "percent" ? "%" : (token.unit ?? "");
			const set = valueUnits.get(String(token.value)) ?? new Set<string>();
			set.add(unit);
			valueUnits.set(String(token.value), set);
		}
		for (const [value, units] of [...valueUnits.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
			if (units.size > 1) {
				numericFindings.push({
					code: "TEX_UNIT_VALUE_CONFLICT",
					severity: "reminder",
					message: `numeric value ${value} appears with multiple units: ${[...units].sort().join(", ")}`,
					locator: doc.path,
					area: "numeric-units",
					details: { value: Number(value), units: [...units].sort() },
				});
			}
		}
		if (tokens.length > 0) {
			const unitsReport = auditNumericUnits({
				items: tokens.map((token) => ({
					value: token.value,
					...(token.kind === "percent" ? { unit: "%" } : token.unit !== undefined ? { unit: token.unit } : {}),
					locator: `${doc.path}:offset ${token.offset}`,
				})),
				locator: `${doc.path}#numeric-units`,
			});
			numericFindings.push(
				...unitsReport.findings.map((finding) => mapTexFinding(finding, doc.path, "numeric-units")),
			);
			warnings.push(...unitsReport.warnings);
		}
		const logPath = doc.path.replace(/\.(?:tex|ltx)$/i, ".log");
		const logText = readAuditText(projectRoot, logPath, { allowMissing: true, field: "path" });
		if (logText !== null) findings.push(...parseLog(logPath, logText));
	}
	findings.push(...numericFindings);
	return {
		kind: "tex",
		ok: !hasImportant(findings),
		findings,
		uncovered: [
			...UNCOVERED_COMMON,
			"offline TeX audit checks references/tables/numeric units/environment structure only; it does not compile or render the document",
		],
		blocked: AUDIT_BLOCKED_BOUNDARY,
		readOnly: true,
		warnings: [...new Set(warnings)],
		files: docs.map((doc) => doc.path),
		fileHashes: undefined,
		compileStatus: "BLOCKED",
		visualStatus: "BLOCKED",
		liveStatus: "BLOCKED",
		citationAudit: {
			citedKeys: references.citedKeys,
			labels: references.labels,
			duplicateLabels: references.duplicateLabels,
			missingCiteKeys: references.missingCiteKeys,
			missingRefLabels: references.missingRefLabels,
		},
		offlineOnly: true,
	};
}

// ---------------------------------------------------------------------------
// translation

function glossaryFromPayload(value: unknown): Record<string, string> {
	const out: Record<string, string> = {};
	if (value === undefined) return out;
	if (isRecord(value)) {
		if (Array.isArray(value.entries)) {
			for (const entry of value.entries) {
				if (isRecord(entry)) {
					const source =
						typeof entry.sourceTerm === "string"
							? entry.sourceTerm
							: typeof entry.source === "string"
								? entry.source
								: null;
					const target =
						typeof entry.targetTerm === "string"
							? entry.targetTerm
							: typeof entry.target === "string"
								? entry.target
								: null;
					if (source !== null && target !== null) out[source] = target;
				}
			}
			return out;
		}
		for (const [source, target] of Object.entries(value)) {
			if (typeof target === "string") out[source] = target;
		}
		return out;
	}
	if (Array.isArray(value)) {
		for (const entry of value) {
			if (isRecord(entry)) {
				const source =
					typeof entry.sourceTerm === "string"
						? entry.sourceTerm
						: typeof entry.source === "string"
							? entry.source
							: null;
				const target =
					typeof entry.targetTerm === "string"
						? entry.targetTerm
						: typeof entry.target === "string"
							? entry.target
							: null;
				if (source !== null && target !== null) out[source] = target;
			}
		}
		return out;
	}
	throw new WorkflowOperationError("INVALID_INPUT", "glossary must be an object or entry array");
}

function readLedgerHashes(projectRoot: string | null): {
	readonly sourceSha256?: string;
	readonly translatedSha256?: string;
	readonly error?: string;
} {
	if (projectRoot === null) return {};
	try {
		const raw = readAuditText(projectRoot, TRANSLATION_LEDGER_PATH, { allowMissing: true, field: "path" });
		if (raw === null) return {};
		const parsed = JSON.parse(raw) as unknown;
		if (!isRecord(parsed)) return { error: "translation ledger is not an object" };
		return {
			...(typeof parsed.sourceSha256 === "string" ? { sourceSha256: parsed.sourceSha256 } : {}),
			...(typeof parsed.translatedSha256 === "string" ? { translatedSha256: parsed.translatedSha256 } : {}),
		};
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

function sha256HexLocal(value: string): string {
	// node:crypto is pure hashing (no network/process); imported locally to keep audit standalone.
	return createHashHex(value);
}

function createHashHex(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function auditTranslation(input: AuditInput): AuditResult {
	const { payload, projectRoot } = input;
	let sourceTex: string;
	let translatedTex: string;
	let sourceLabel = "sourceText";
	let translatedLabel = "reportText";
	if (typeof payload.sourceText === "string" && typeof payload.reportText === "string") {
		sourceTex = payload.sourceText;
		translatedTex = payload.reportText;
	} else {
		let sourcePath: string = MAIN_ZH_TEX_PATH;
		let targetPath: string = MAIN_TEX_PATH;
		if (typeof payload.source === "string" && payload.source.length > 0)
			sourcePath = normalizeAuditPath(payload.source, "source");
		if (typeof payload.target === "string" && payload.target.length > 0)
			targetPath = normalizeAuditPath(payload.target, "target");
		else if (typeof payload.path === "string" && payload.path.length > 0)
			targetPath = normalizeAuditPath(payload.path, "path");
		if (
			sourcePath === targetPath &&
			payload.path !== undefined &&
			typeof payload.path === "string" &&
			payload.path === sourcePath
		) {
			targetPath = MAIN_TEX_PATH;
		}
		const sourceRead = readAuditText(projectRoot, sourcePath, { allowMissing: false, field: "source" });
		const targetRead = readAuditText(projectRoot, targetPath, { allowMissing: false, field: "target" });
		if (sourceRead === null)
			throw new WorkflowOperationError("NOT_FOUND", `translation source missing: ${sourcePath}`);
		if (targetRead === null)
			throw new WorkflowOperationError("NOT_FOUND", `translation target missing: ${targetPath}`);
		sourceTex = sourceRead;
		translatedTex = targetRead;
		sourceLabel = sourcePath;
		translatedLabel = targetPath;
	}
	const glossary = glossaryFromPayload(payload.glossary);
	const result = checkTranslationInvariants({ sourceTex, translatedTex, glossary });
	if (!result.ok) throw new WorkflowOperationError(result.error.code, result.error.message);
	const report = result.data;
	const findings: AuditFinding[] = report.findings.map((finding) =>
		mapTranslationFinding(finding, `${sourceLabel} -> ${translatedLabel}`),
	);
	const warnings: string[] = [...report.warnings];
	const ledgerInfo = readLedgerHashes(projectRoot);
	if (ledgerInfo.error !== undefined) {
		findings.push({
			code: "LEDGER_INVALID",
			severity: "important",
			message: `translation ledger could not be parsed: ${ledgerInfo.error}`,
			locator: TRANSLATION_LEDGER_PATH,
		});
	} else if (ledgerInfo.sourceSha256 !== undefined || ledgerInfo.translatedSha256 !== undefined) {
		const sourceSha = `sha256:${sha256HexLocal(sourceTex)}`;
		const translatedSha = `sha256:${sha256HexLocal(translatedTex)}`;
		if (ledgerInfo.sourceSha256 !== undefined && ledgerInfo.sourceSha256 !== sourceSha) {
			findings.push({
				code: "LEDGER_DRIFT",
				severity: "important",
				message: "translation ledger sourceSha256 differs from current source text",
				locator: TRANSLATION_LEDGER_PATH,
				expected: ledgerInfo.sourceSha256,
				actual: sourceSha,
			});
		}
		if (ledgerInfo.translatedSha256 !== undefined && ledgerInfo.translatedSha256 !== translatedSha) {
			findings.push({
				code: "LEDGER_DRIFT",
				severity: "important",
				message: "translation ledger translatedSha256 differs from current translated text",
				locator: TRANSLATION_LEDGER_PATH,
				expected: ledgerInfo.translatedSha256,
				actual: translatedSha,
			});
		}
	}
	return {
		kind: "translation",
		ok: !hasImportant(findings),
		findings,
		uncovered: [
			...UNCOVERED_COMMON,
			"translation audit checks structural/numeric/terminology invariants only; literary quality and semantics are C/D review work",
		],
		blocked: AUDIT_BLOCKED_BOUNDARY,
		readOnly: true,
		warnings: [...new Set(warnings)],
		summary: report.summary,
		hardInvariants: report.hardInvariants,
		base: report.base,
		offlineOnly: true,
	};
}

// ---------------------------------------------------------------------------
// report-numbers

function auditReportNumbers(input: AuditInput): AuditResult {
	const { payload, projectRoot } = input;
	let reportText: string;
	const reportPathLabel = typeof payload.path === "string" ? payload.path : "reportText";
	if (typeof payload.reportText === "string") {
		reportText = payload.reportText;
	} else if (typeof payload.path === "string") {
		const read = readAuditText(projectRoot, normalizeAuditPath(payload.path, "path"), {
			allowMissing: false,
			field: "path",
		});
		reportText = read ?? "";
	} else {
		throw new WorkflowOperationError("INVALID_INPUT", "audit kind=report-numbers requires reportText or path");
	}
	let sourceText: string | undefined;
	if (typeof payload.sourceText === "string") {
		sourceText = payload.sourceText;
	} else if (typeof payload.source === "string") {
		let sourceRead: string | null = null;
		try {
			const sourcePath = normalizeAuditPath(payload.source, "source");
			sourceRead = readAuditText(projectRoot, sourcePath, { allowMissing: true, field: "source" });
		} catch {
			sourceRead = null;
		}
		sourceText = sourceRead ?? payload.source;
	}
	const inputForVerify: Record<string, unknown> = { reportText };
	if (sourceText !== undefined) inputForVerify.sourceText = sourceText;
	if (payload.tolerance !== undefined) inputForVerify.tolerance = parseTolerancePayload(payload);
	if (payload.whitelist !== undefined) inputForVerify.whitelist = parseWhitelistPayload(payload);
	const checked = verifyReportNumbers(inputForVerify as never);
	if (!checked.ok) throw new WorkflowOperationError(checked.error.code, checked.error.message);
	const report = checked.data;
	const sourceProvided = sourceText !== undefined;
	const findings: AuditFinding[] = report.findings.map((finding) => {
		const severity: AuditFinding["severity"] =
			finding.status === "mismatched"
				? "important"
				: finding.status === "missing_source"
					? sourceProvided
						? "reminder"
						: "info"
					: "info";
		const message =
			finding.status === "matched"
				? `report number ${finding.raw} matches source ${finding.matchedSourceRaw ?? ""}`
				: finding.status === "whitelisted"
					? `report number ${finding.raw} is whitelisted`
					: finding.status === "mismatched"
						? `report number ${finding.raw} differs from source ${finding.closestSourceRaw ?? ""} (${finding.reason ?? "value_mismatch"})`
						: `report number ${finding.raw} has no comparable source number (${finding.reason ?? "missing_source"})`;
		const locator =
			sourceProvided || reportPathLabel === "reportText"
				? `${reportPathLabel}:offset ${finding.offset}`
				: `${reportPathLabel}:offset ${finding.offset}`;
		return {
			...finding,
			code:
				finding.status === "mismatched"
					? "REPORT_NUMBER_MISMATCH"
					: finding.status === "missing_source"
						? "REPORT_NUMBER_MISSING_SOURCE"
						: finding.status === "whitelisted"
							? "REPORT_NUMBER_WHITELISTED"
							: "REPORT_NUMBER_MATCHED",
			severity,
			message,
			locator,
		};
	});
	const summary = report.summary;
	const ok = report.mismatched.length === 0;
	return {
		kind: "report-numbers",
		ok,
		findings,
		uncovered: [
			...UNCOVERED_COMMON,
			"number matching is textual/unit-category based on the provided source text; derivation of source data is out of scope",
		],
		blocked: AUDIT_BLOCKED_BOUNDARY,
		readOnly: true,
		warnings: report.warnings,
		reportNumbers: report.reportNumbers,
		sourceNumbers: report.sourceNumbers,
		matched: report.matched,
		mismatched: report.mismatched,
		missingSource: report.missingSource,
		whitelisted: report.whitelisted,
		summary,
		offlineOnly: true,
	};
}

// ---------------------------------------------------------------------------
// claim-source

function collectClaimRecords(input: AuditInput): { records: unknown[]; locators: string[]; warnings: string[] } {
	const { payload, projectRoot } = input;
	const warnings: string[] = [];
	if (payload.entries !== undefined) {
		if (Array.isArray(payload.entries)) {
			return {
				records: payload.entries,
				locators: payload.entries.map((_item, index) => `entries[${index}]`),
				warnings,
			};
		}
		if (isRecord(payload.entries)) {
			if (Array.isArray(payload.entries.entries)) {
				return {
					records: payload.entries.entries,
					locators: payload.entries.entries.map((_item, index) => `entries[${index}]`),
					warnings,
				};
			}
			return { records: [payload.entries], locators: ["entries"], warnings };
		}
		throw new WorkflowOperationError("INVALID_INPUT", "claim-source entries must be an object or array");
	}
	if (typeof payload.path === "string") {
		const path = normalizeAuditPath(payload.path, "path");
		const raw = readAuditText(projectRoot, path, { allowMissing: false, field: "path" });
		if (raw === null) throw new WorkflowOperationError("NOT_FOUND", `claim-source file missing: ${path}`);
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch (error) {
			throw new WorkflowOperationError(
				"STATE_CORRUPT",
				`claim-source JSON invalid: ${path}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (Array.isArray(parsed)) {
			return { records: parsed, locators: parsed.map((_item, index) => `${path}[${index}]`), warnings };
		}
		if (isRecord(parsed) && Array.isArray(parsed.records)) {
			return {
				records: parsed.records,
				locators: parsed.records.map((_item, index) => `${path}.records[${index}]`),
				warnings,
			};
		}
		return { records: [parsed], locators: [path], warnings };
	}
	if (projectRoot === null) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"audit kind=claim-source requires entries, path, or projectRoot",
		);
	}
	const records: unknown[] = [];
	const locators: string[] = [];
	const dirRelative = "records/claim-sources";
	let resolvedDir: { readonly exists: boolean; readonly absolutePath: string };
	try {
		resolvedDir = resolveReadPath(projectRoot, dirRelative, true);
	} catch (error) {
		if (error instanceof WorkflowOperationError && error.code === "NOT_FOUND") {
			resolvedDir = { exists: false, absolutePath: "" };
		} else {
			throw error;
		}
	}
	const directory = resolvedDir.exists ? resolvedDir.absolutePath : null;
	if (directory !== null) {
		let stat: Stats;
		try {
			stat = lstatSync(directory);
		} catch {
			throw new WorkflowOperationError("PATH_DENIED", "records/claim-sources is not readable");
		}
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			throw new WorkflowOperationError("PATH_DENIED", "records/claim-sources must be a real directory");
		}
		let entries: Dirent[];
		try {
			entries = readdirSync(directory, { withFileTypes: true });
		} catch {
			entries = [];
		}
		for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
			if (!entry.name.endsWith(".json")) continue;
			const relative = `${dirRelative}/${entry.name}`;
			const full = join(directory, entry.name);
			let stats: Stats;
			try {
				stats = lstatSync(full);
			} catch {
				continue;
			}
			if (stats.isSymbolicLink() || !stats.isFile()) continue;
			const raw = readAuditText(projectRoot, relative, { allowMissing: false, field: "path" });
			if (raw === null) continue;
			try {
				const parsed = JSON.parse(raw);
				if (
					isRecord(parsed) &&
					typeof payload.phaseId === "string" &&
					(typeof parsed.phaseId === "string" || typeof parsed.phase === "string") &&
					(parsed.phaseId ?? parsed.phase) !== payload.phaseId
				) {
					continue;
				}
				records.push(parsed);
				locators.push(relative);
			} catch (error) {
				records.push({ __parseError: error instanceof Error ? error.message : String(error) });
				locators.push(relative);
			}
		}
	}
	if (records.length === 0) warnings.push("no claim-source records found");
	return { records, locators, warnings };
}

function auditClaimSource(input: AuditInput): AuditResult {
	const collected = collectClaimRecords(input);
	const findings: AuditFinding[] = [];
	const warnings = [...collected.warnings];
	let audited = 0;
	let missingLocatorCount = 0;
	const recordAudits: Record<string, unknown>[] = [];
	for (let index = 0; index < collected.records.length; index += 1) {
		const record = collected.records[index];
		const locator = collected.locators[index] ?? `claim-source[${index}]`;
		if (isRecord(record) && typeof record.__parseError === "string") {
			findings.push({
				code: "CLAIM_RECORD_INVALID_JSON",
				severity: "important",
				message: `claim-source record is not valid JSON: ${record.__parseError}`,
				locator,
			});
			continue;
		}
		audited += 1;
		const report = auditClaimSourceRecord(record);
		warnings.push(...report.warnings);
		if (isRecord(record) && !report.hasLocator) missingLocatorCount += 1;
		for (const finding of report.findings) {
			findings.push({
				code: finding.code,
				severity: finding.severity,
				message: finding.message,
				locator: `${locator}${finding.locator ? `:${finding.locator}` : ""}`,
				...(finding.expected !== undefined ? { expected: finding.expected } : {}),
				...(finding.actual !== undefined ? { actual: finding.actual } : {}),
				...(finding.details !== undefined ? { details: finding.details } : {}),
			});
		}
		let quoteStatus: string | null = null;
		if (report.quote !== null) {
			const text = quoteSourceTextForRecord(input, record);
			if (text === null) {
				quoteStatus = "missing";
				findings.push({
					code: "CLAIM_QUOTE_NOT_LOCATED",
					severity: "reminder",
					message:
						"claim-source quote could not be relocated because no readable source text was available (offline; sourceText or project-local source path required)",
					locator: `${locator}:claim-source.quote`,
					details: { status: "missing", reason: "source_text_unavailable", hasLocator: report.hasLocator },
				});
			} else {
				const relocation = relocateQuoteInText(text, report.quote);
				quoteStatus = relocation.status;
				if (relocation.status === "exact" || relocation.status === "normalized") {
					findings.push({
						code: "CLAIM_QUOTE_LOCATED",
						severity: "info",
						message: `claim-source quote relocated (${relocation.status}) in source text`,
						locator: `${locator}:claim-source.quote`,
						details: {
							status: relocation.status,
							line: relocation.line,
							formatOnly: relocation.status === "normalized",
							hasLocator: report.hasLocator,
						},
					});
				} else if (relocation.status === "fallback") {
					findings.push({
						code: "CLAIM_QUOTE_RELOCATED_FALLBACK",
						severity: "reminder",
						message:
							"claim-source quote did not match exactly; candidate paragraphs returned for re-check (original text not modified)",
						locator: `${locator}:claim-source.quote`,
						details: {
							status: "fallback",
							line: relocation.line,
							candidates: relocation.candidates,
							hasLocator: report.hasLocator,
						},
					});
				} else {
					findings.push({
						code: "CLAIM_QUOTE_NOT_LOCATED",
						severity: "reminder",
						message: "claim-source quote was not found in the readable source text",
						locator: `${locator}:claim-source.quote`,
						details: { status: "missing", line: null, candidates: [], hasLocator: report.hasLocator },
					});
				}
			}
		}
		recordAudits.push({
			claimId: isRecord(record) && typeof record.claimId === "string" ? record.claimId : null,
			verdict: report.verdict,
			hasLocator: report.hasLocator,
			hasSource: report.hasSource,
			version: report.version,
			readDepth: report.readDepth,
			quote: report.quote,
			quoteStatus,
			ok: report.ok,
		});
	}
	return {
		kind: "claim-source",
		ok: !hasImportant(findings),
		findings,
		uncovered: [
			...UNCOVERED_COMMON,
			"claim-source audit validates record structure/verdict/locator only; source content truth requires human/C-D verification (live verification BLOCKED)",
		],
		blocked: AUDIT_BLOCKED_BOUNDARY,
		readOnly: true,
		warnings: [...new Set(warnings)],
		recordCount: collected.records.length,
		auditedCount: audited,
		missingLocatorCount,
		records: recordAudits,
		offlineOnly: true,
	};
}

function quoteSourceTextForRecord(input: AuditInput, record: unknown): string | null {
	if (typeof input.payload.sourceText === "string") {
		const supplied = input.payload.sourceText;
		if (supplied.trim().length > 0) return supplied;
	}
	if (input.projectRoot === null || !isRecord(record)) return null;
	const sourceRaw = isRecord(record.source)
		? (record.source.path ?? record.source.file ?? record.source.citationKey)
		: record.source;
	if (typeof sourceRaw !== "string") return null;
	const trimmed = sourceRaw.trim();
	if (trimmed.length === 0 || /^https?:\/\//i.test(trimmed)) return null;
	const candidates: string[] = [];
	if (trimmed.includes("/")) candidates.push(trimmed);
	else if (/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/.test(trimmed)) {
		candidates.push(
			`references/${trimmed}/main.md`,
			`references/${trimmed}/main.tex`,
			`PhysGo/reference/${trimmed}/main.tex`,
			`PhysGo/reference/${trimmed}/main.md`,
		);
	}
	for (const candidate of candidates) {
		if (!AUDIT_PATH_PATTERN_SAFE.test(candidate)) continue;
		try {
			const text = readAuditText(input.projectRoot, candidate, { allowMissing: true, field: "source" });
			if (text !== null) return text;
		} catch {
			// keep fail-closed: unreadable/symlinked sources are not relocated
		}
	}
	return null;
}

function normalizeComputationComputeDir(raw: unknown): string {
	if (typeof raw !== "string" || raw.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "audit computation requires computeDir id");
	}
	if (
		raw.includes("/") ||
		raw.includes("\\") ||
		raw.includes("..") ||
		!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(raw)
	) {
		throw new WorkflowOperationError(
			"PATH_DENIED",
			"audit computation computeDir must be a configured id, not a raw path",
			{ field: "computeDir" },
		);
	}
	return raw;
}

function auditComputation(input: AuditInput): AuditResult {
	const computeDir = normalizeComputationComputeDir(input.payload.computeDir);
	const computeDirRoot = input.computeDirRoot;
	if (
		typeof computeDirRoot !== "string" ||
		computeDirRoot.length === 0 ||
		computeDirRoot.includes("\u0000") ||
		!isAbsolute(computeDirRoot)
	) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"audit computation requires host-authorized absolute computeDirRoot",
		);
	}
	const payload = input.payload;
	const result = auditComputationArtifacts({
		rootReal: computeDirRoot,
		expected: payload.expected as never,
		...(payload.observedPaths !== undefined ? { observedPaths: payload.observedPaths as never } : {}),
		...(payload.samples !== undefined ? { samples: payload.samples as never } : {}),
		...(payload.overlaps !== undefined ? { overlaps: payload.overlaps as never } : {}),
		...(payload.limits !== undefined ? { limits: payload.limits as never } : {}),
		...(payload.declaredOutputColumns !== undefined
			? { declaredOutputColumns: payload.declaredOutputColumns as never }
			: {}),
		...(payload.reportedLogs !== undefined ? { reportedLogs: payload.reportedLogs as never } : {}),
	});
	if (!result.ok) {
		throw new WorkflowOperationError(result.error.code, result.error.message, result.error.details);
	}
	const report = result.data;
	const findings: AuditFinding[] = [];
	for (const slot of report.slots) {
		if (slot.status === "complete") continue;
		findings.push({
			code: `COMPUTATION_SLOT_${slot.status.toUpperCase()}`,
			severity: slot.status === "partial" ? "reminder" : "important",
			message: `slot ${slot.slot} (${slot.path}) status=${slot.status}${slot.reason ? `: ${slot.reason}` : ""}`,
			locator: slot.path,
			slot: slot.slot,
			status: slot.status,
		});
	}
	for (const rejected of report.observed.rejected) {
		findings.push({
			code: "COMPUTATION_OBSERVED_REJECTED",
			severity: "important",
			message: `observed path rejected (${rejected.reason}): ${rejected.path ?? "(null)"}`,
			locator: rejected.path ?? "observed",
			reason: rejected.reason,
		});
	}
	findings.push(...report.findings);
	const uncovered: string[] = [
		"computation audit reports bounded local file facts only; scientific correctness and acceptance are not judged",
		...(report.partial || report.truncated
			? ["scan was bounded/truncated; results are partial and not complete"]
			: []),
		...(report.observed.scanned
			? ["observed discovery is a bounded directory scan; files beyond configured limits are not claimed"]
			: []),
	];
	return {
		...report,
		kind: "computation",
		ok: report.complete,
		findings,
		uncovered,
		blocked: AUDIT_BLOCKED_BOUNDARY,
		readOnly: true,
		warnings: report.warnings,
		computeDir,
	} as AuditResult;
}

export function runAudit(input: AuditInput): AuditResult {
	if (!isRecord(input.payload)) {
		throw new WorkflowOperationError("INVALID_INPUT", "audit payload must be an object");
	}
	const kindRaw = input.payload.kind;
	if (typeof kindRaw !== "string" || !(AUDIT_KINDS as readonly string[]).includes(kindRaw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `audit.kind must be one of ${AUDIT_KINDS.join("|")}`);
	}
	const kind = kindRaw as ExtendedAuditKind;
	let result: AuditResult;
	switch (kind) {
		case "citation":
			result = auditCitation(input);
			break;
		case "units":
			result = auditUnits(input);
			break;
		case "tex":
			result = auditTex(input);
			break;
		case "translation":
			result = auditTranslation(input);
			break;
		case "report-numbers":
			result = auditReportNumbers(input);
			break;
		case "claim-source":
			result = auditClaimSource(input);
			break;
		case "manuscript-evidence":
			result = auditManuscriptEvidence(input);
			break;
		case "computation":
			result = auditComputation(input);
			break;
	}
	return {
		...result,
		compileStatus: result.compileStatus ?? "BLOCKED",
		visualStatus: result.visualStatus ?? "BLOCKED",
		liveStatus: result.liveStatus ?? "BLOCKED",
		blocked: result.blocked ?? AUDIT_BLOCKED_BOUNDARY,
		readOnly: true,
	} as AuditResult;
}
