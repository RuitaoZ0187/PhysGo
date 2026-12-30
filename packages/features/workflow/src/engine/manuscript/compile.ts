// Restricted LaTeX compilation via the host-injected HostProcessPort.
// Default disabled fail-closed. Fixed argv by tool, no shell, no shell-escape,
// unique per-run build dir under project/build/<runId>/, bounded timeout/output,
// cwd anchored at the target .tex directory (relative \input/\includegraphics/
// \bibliography resolve correctly), multi-pass + bibtex/biber detection for
// direct engines, structured .log parsing, fail-closed PDF validation, and
// backup+atomic install of project/main.pdf for the main manuscript target.
// Preview never calls the port; apply calls it once after confirmation.

import { randomBytes } from "node:crypto";
import { basename, join, posix, relative, sep } from "node:path";
import { runHostProcess } from "../connectors/common.ts";
import type { HostProcessPort, ProcessRunResult, ValidatedProcessInvocation } from "../contracts/connectors.ts";
import { WorkflowOperationError } from "../contracts/ports.ts";
import {
	closeSync,
	existsSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	unlinkSync,
} from "../files.ts";
import { findPhaseDirectory, validatePhaseId } from "../phase/index.ts";

import { formatJson, sha256Hex, writeFileAtomic } from "../storage/index.ts";

import {
	MAIN_BACKUP_PREFIX,
	MAIN_PDF_PATH,
	MAIN_TEX_PATH,
	MANUSCRIPT_BACKUP_SCHEMA_VERSION,
	MANUSCRIPT_BLOCKED_BOUNDARY,
	MANUSCRIPT_BUILD_DIR,
	PROJECT_BIB_PATH,
} from "./constants.ts";

import {
	computeBaseStateHash,
	computeDigestOf,
	ensureDirSafe,
	type ManuscriptContext,
	normalizeManuscriptRelativePath,
	prepareWriteTarget,
	readTextSafe,
	resolveContainedPath,
	validateManuscriptTargetPath,
} from "./paths.ts";

import { makePreparedOperation, type PreparedManuscriptOperation } from "./prepared.ts";

export const TEX_COMPILE_TOOLS = ["latexmk", "xelatex", "pdflatex", "lualatex"] as const;
const BIB_ONLY_TOOLS = new Set(["bibtex", "biber"]);

export type TexCompileTool = (typeof TEX_COMPILE_TOOLS)[number];

export type TexEngine = "xelatex" | "pdflatex" | "lualatex";

export const TEX_ENGINES = ["xelatex", "pdflatex", "lualatex"] as const;

const LINT_ONLY_TOOLS = new Set(["lacheck", "chktex", "latexindent"]);

export const TEX_COMPILE_LIMITS = {
	defaultTimeoutMs: 120_000,
	maxTimeoutMs: 300_000,
	maxOutputBytes: 262_144,
	maxPages: 500,
	maxPdfBytes: 64 * 1024 * 1024,
	maxLogBytes: 4 * 1024 * 1024,
	maxDirectEngineRuns: 3,
} as const;

const EXIT_CODES_ALL = Array.from({ length: 256 }, (_, code) => code);

export interface TexCompileConfig {
	readonly enabled: boolean;
	readonly tools?: readonly string[];
}

export interface CompileOptions {
	readonly texConfig: TexCompileConfig;
	readonly processPort: HostProcessPort | undefined;
}

interface CompilePlan {
	readonly tool: TexCompileTool;
	readonly engine: TexEngine;
	readonly latexmkrc: string | null;
	readonly latexmkrcInfo: LatexmkrcSnapshot | null;
	readonly latexmkrcPolicy: string;
	readonly dependencies: readonly string[];
	readonly warnings: readonly string[];
	readonly maxPages: number | null;
	readonly delivers: boolean;
	readonly targetPath: string;
	readonly targetSha256: string;
	readonly targetDir: string;
	readonly cwd: string;
	readonly buildDir: string;
	readonly buildDirAbsolute: string;
	readonly buildDirFromCwd: string;
	readonly runId: string;
	readonly stem: string;
	readonly timeoutMs: number;
	readonly maxOutputBytes: number;
	readonly baseStateHash: string;
	readonly invocation: ValidatedProcessInvocation;
	readonly argv: readonly string[];
}

export interface TexLogCounts {
	readonly undefinedCitations: number;
	readonly undefinedReferences: number;
	readonly missingCharacters: number;
	readonly fatalErrors: number;
	readonly overfull: number;
	readonly underfull: number;
	readonly warnings: number;
}

export interface TexLogSummary {
	readonly exists: boolean;
	readonly path: string | null;
	readonly bytes: number;
	readonly readBytes?: number;
	readonly sha256: string | null;
	readonly truncated: boolean;
	readonly counts: TexLogCounts;
	readonly undefinedCitations: readonly string[];
	readonly undefinedReferences: readonly string[];
	readonly missingCharacters: readonly string[];
	readonly fatalErrors: readonly string[];
	readonly overfull: readonly string[];
	readonly underfull: readonly string[];
	readonly warnings: readonly string[];
}

export interface CompileStep {
	readonly tool: string;
	readonly argv: readonly string[];
	readonly exitCode: number | null;
	readonly signal: string | null;
	readonly durationMs: number | null;
	readonly truncated: boolean;
	readonly abandoned: boolean;
}

export interface PdfTextCheck {
	readonly tool: "pdftotext";
	readonly status: "ok" | "failed" | "skipped";
	readonly ok: boolean;
	readonly pages: number | null;
	readonly hasTextLayer: boolean;
	readonly chars: number;
	readonly textSha256: string | null;
	readonly excerpt: string | null;
	readonly exitCode?: number | null;
	readonly reason?: string;
	readonly stderr?: string;
}

export interface DeliverableInspection {
	readonly path: string;
	readonly exists: boolean;
	readonly sha256: string | null;
	readonly bytes: number;
}

function parseTool(payload: Record<string, unknown>, config: TexCompileConfig): TexCompileTool {
	const raw = payload.tool ?? "latexmk";
	if (raw === "pdftoppm") {
		throw new WorkflowOperationError(
			"DISABLED",
			"rendered page/visual verification is BLOCKED; pdftoppm visual rendering is not part of offline compile",
			{ reason: "visual_verification_blocked", visualStatus: "BLOCKED" },
		);
	}
	if (typeof raw === "string" && LINT_ONLY_TOOLS.has(raw)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`${raw} is a lint/format tool that never produces a PDF; compile only accepts PDF-producing TeX tools (${TEX_COMPILE_TOOLS.join(", ")}). Run lint as a separate deterministic step, not as manuscript compile.`,
			{ field: "tool", reason: "lint_tool_not_compile", tool: raw },
		);
	}
	if (typeof raw === "string" && BIB_ONLY_TOOLS.has(raw)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`${raw} is a bibliography helper, not a PDF-producing compile tool; use compile with latexmk/xelatex/pdflatex/lualatex and bibliography automation, or run it as an internal build step.`,
			{ field: "tool", reason: "bib_tool_not_standalone", tool: raw },
		);
	}
	if (typeof raw !== "string" || !(TEX_COMPILE_TOOLS as readonly string[]).includes(raw)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`unsupported TeX tool (allowed: ${TEX_COMPILE_TOOLS.join(", ")})`,
			{ field: "tool", reason: "tool_not_allowed" },
		);
	}
	if (Array.isArray(config.tools) && config.tools.length > 0 && !config.tools.includes(raw)) {
		throw new WorkflowOperationError("DISABLED", `TeX tool is not enabled in config: ${raw}`, {
			reason: "tool_not_enabled",
			tool: raw,
			enabledTools: config.tools,
		});
	}
	return raw as TexCompileTool;
}

function parseEngine(payload: Record<string, unknown>, tool: TexCompileTool): TexEngine | null {
	const raw = payload.engine;
	if (raw === undefined) return null;
	if (typeof raw !== "string" || !(TEX_ENGINES as readonly string[]).includes(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `engine must be one of ${TEX_ENGINES.join("|")}`, {
			field: "engine",
			reason: "engine_not_allowed",
		});
	}
	const engine = raw as TexEngine;
	if ((tool === "xelatex" || tool === "pdflatex" || tool === "lualatex") && tool !== engine) {
		throw new WorkflowOperationError("INVALID_INPUT", `engine ${engine} conflicts with tool ${tool}`, {
			field: "engine",
			reason: "engine_tool_mismatch",
		});
	}
	return engine;
}

function parseTimeout(payload: Record<string, unknown>): number {
	const raw = payload.timeoutMs;
	if (raw === undefined) return TEX_COMPILE_LIMITS.defaultTimeoutMs;
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > TEX_COMPILE_LIMITS.maxTimeoutMs) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`timeoutMs must be an integer within 1..${TEX_COMPILE_LIMITS.maxTimeoutMs}`,
			{ field: "timeoutMs", reason: "invalid_timeout_ms" },
		);
	}
	return raw;
}

function validateMaxPages(payload: Record<string, unknown>): number | null {
	if (payload.maxPages === undefined) return null;
	if (
		typeof payload.maxPages !== "number" ||
		!Number.isInteger(payload.maxPages) ||
		payload.maxPages < 1 ||
		payload.maxPages > TEX_COMPILE_LIMITS.maxPages
	) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`maxPages must be an integer within 1..${TEX_COMPILE_LIMITS.maxPages}`,
			{ field: "maxPages", reason: "invalid_max_pages" },
		);
	}
	return payload.maxPages;
}

function validateFixedArgv(argv: readonly string[]): void {
	for (const arg of argv) {
		if (arg.includes("\u0000") || /[\u0000-\u001f\u007f]/.test(arg)) {
			throw new WorkflowOperationError("INVALID_INPUT", "fixed TeX argv contains control characters");
		}
		if (/[;&|`$]|\$\(|\$\{/.test(arg)) {
			throw new WorkflowOperationError("INVALID_INPUT", "fixed TeX argv must not contain shell metacharacters");
		}
		if (/^--?shell[-_]escape/i.test(arg) || /^-(?:shell-escape|shell_escape|write18)/i.test(arg)) {
			throw new WorkflowOperationError("INVALID_INPUT", "shell-escape is forbidden in TeX compilation");
		}
	}
}

function toolEnabled(config: TexCompileConfig, tool: string): boolean {
	if (!Array.isArray(config.tools) || config.tools.length === 0) return true;
	return config.tools.includes(tool);
}

function toPosixRelative(from: string, to: string): string {
	const rel = relative(from, to);
	return rel.split(sep).join("/");
}

const LATEXMKRC_NAMES = [".latexmkrc", "latexmkrc"] as const;
const LATEXMKRC_MAX_BYTES = 256 * 1024;
const MAX_TEX_DEPENDENCIES = 200;
const TEX_INCLUDE_RE = /\\(?:input|include)\s*\{([^}]+)\}/g;
const TEX_GRAPHICS_RE = /\\includegraphics\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g;
const TEX_BIB_RE = /\\bibliography\s*\{([^}]+)\}/g;
const TEX_ADDBIB_RE = /\\addbibresource\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g;
const TEX_BST_RE = /\\bibliographystyle\s*\{([^}]+)\}/g;
const TEX_PACKAGE_RE = /\\(?:usepackage|documentclass)\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g;
const GRAPHICS_EXTENSIONS = [".pdf", ".png", ".jpg", ".jpeg", ".eps"] as const;

export type LatexmkrcPolicy = "safe" | "unsafe" | "oversized" | "not_regular";

export interface LatexmkrcSnapshot {
	readonly path: string;
	readonly relativePath: string;
	readonly name: string;
	readonly exists: boolean;
	readonly sha256: string | null;
	readonly bytes: number;
	readonly policy: LatexmkrcPolicy;
	readonly engine: TexEngine | null;
	readonly reason: string | null;
	readonly line: number | null;
}

export interface TexDependencyScan {
	readonly targets: readonly string[];
	readonly dependencies: readonly string[];
	readonly rc: readonly LatexmkrcSnapshot[];
}

export interface TexBaseStateResult {
	readonly baseStateHash: string;
	readonly scan: TexDependencyScan;
}

export interface TexReadTarget {
	readonly path: string;
	readonly kind: "project" | "phase-docs" | "phase-work" | "ordinary";
	readonly phaseId?: string;
	readonly phaseDir?: string;
}

function extensionOfPath(relativePath: string): string {
	const lower = relativePath.toLowerCase();
	const slash = lower.lastIndexOf("/");
	const dot = lower.lastIndexOf(".");
	if (dot <= slash + 1) return "";
	return lower.slice(dot);
}

function stripTexCommentsForImports(text: string): string {
	return text.replace(/(^|[^\\])%[^\n]*/gm, "$1");
}

function readPrefixBytes(absolutePath: string, maxBytes: number): { bytes: number; prefix: Buffer } {
	const stats = lstatSync(absolutePath);
	const size = stats.size;
	const toRead = Math.min(size, maxBytes);
	const buffer = Buffer.alloc(toRead);
	const fd = openSync(absolutePath, "r");
	try {
		let offset = 0;
		while (offset < toRead) {
			const read = readSync(fd, buffer, offset, toRead - offset, offset);
			if (read <= 0) break;
			offset += read;
		}
		return { bytes: size, prefix: offset === toRead ? buffer : buffer.subarray(0, offset) };
	} finally {
		closeSync(fd);
	}
}

function parseLatexmkrcText(
	text: string,
):
	| { readonly ok: true; readonly engine: TexEngine | null }
	| { readonly ok: false; readonly line: number; readonly reason: string } {
	const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
	let mapped: TexEngine | null = null;
	for (let index = 0; index < lines.length; index += 1) {
		const rawLine = lines[index] ?? "";
		if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(rawLine)) {
			return { ok: false, line: index + 1, reason: "control_character_in_rc" };
		}
		const line = rawLine.trim();
		if (line.length === 0 || line.startsWith("#")) continue;
		const pdfMode = /^\$pdf_mode\s*=\s*(\d+)\s*;?\s*(?:#.*)?$/.exec(line);
		if (pdfMode !== null) {
			const value = Number(pdfMode[1]);
			const engine: TexEngine | null =
				value === 1 ? "pdflatex" : value === 4 ? "xelatex" : value === 5 ? "lualatex" : null;
			if (engine === null) {
				return { ok: false, line: index + 1, reason: `unsupported_pdf_mode_${String(pdfMode[1])}` };
			}
			if (mapped !== null && mapped !== engine) {
				return { ok: false, line: index + 1, reason: "conflicting_latexmkrc_engine" };
			}
			mapped = engine;
			continue;
		}
		const engineAssign =
			/^\$engine\s*=\s*(?:"(xelatex|pdflatex|lualatex)"|'(xelatex|pdflatex|lualatex)')\s*;?\s*(?:#.*)?$/.exec(line);
		if (engineAssign !== null) {
			const engine = (engineAssign[1] ?? engineAssign[2]) as TexEngine;
			if (mapped !== null && mapped !== engine) {
				return { ok: false, line: index + 1, reason: "conflicting_latexmkrc_engine" };
			}
			mapped = engine;
			continue;
		}
		return { ok: false, line: index + 1, reason: "directive_not_in_safe_whitelist" };
	}
	return { ok: true, engine: mapped };
}

function inspectLatexmkrcAt(cwdAbsolute: string, targetDirRelative: string): LatexmkrcSnapshot | null {
	for (const name of LATEXMKRC_NAMES) {
		const relativePath =
			targetDirRelative === "." || targetDirRelative === "" ? name : `${targetDirRelative}/${name}`;
		const candidate = join(cwdAbsolute, name);
		const base = {
			path: relativePath,
			relativePath,
			name,
			exists: true,
			sha256: null as string | null,
			bytes: 0,
			policy: "not_regular" as LatexmkrcPolicy,
			engine: null as TexEngine | null,
			reason: null as string | null,
			line: null as number | null,
		};
		let exists = false;
		try {
			exists = existsSync(candidate);
		} catch {
			return { ...base, reason: "symlink_or_special_not_allowed" };
		}
		if (!exists) continue;
		let stats: ReturnType<typeof lstatSync>;
		try {
			stats = lstatSync(candidate);
		} catch {
			return { ...base, reason: "symlink_or_special_not_allowed" };
		}
		if (!stats.isFile()) {
			return { ...base, bytes: stats.size, reason: "not_regular_file" };
		}
		let read: { bytes: number; prefix: Buffer };
		try {
			read = readPrefixBytes(candidate, LATEXMKRC_MAX_BYTES);
		} catch {
			return { ...base, bytes: stats.size, reason: "read_failed" };
		}
		const sha256 = `sha256:${sha256Hex(read.prefix)}`;
		if (stats.size > LATEXMKRC_MAX_BYTES) {
			return { ...base, bytes: stats.size, sha256, policy: "oversized", reason: "rc_too_large" };
		}
		const text = read.prefix.toString("utf8");
		if (text.includes("\u0000")) {
			return { ...base, bytes: stats.size, sha256, policy: "unsafe", reason: "nul_byte_in_rc" };
		}
		const parsed = parseLatexmkrcText(text);
		if (!parsed.ok) {
			return {
				...base,
				bytes: stats.size,
				sha256,
				policy: "unsafe",
				reason: parsed.reason,
				line: parsed.line,
			};
		}
		return {
			...base,
			bytes: stats.size,
			sha256,
			policy: "safe",
			engine: parsed.engine,
		};
	}
	return null;
}

function validateLatexmkrcSnapshot(snapshot: LatexmkrcSnapshot | null): void {
	if (snapshot === null) return;
	if (snapshot.policy === "not_regular") {
		throw new WorkflowOperationError("PATH_DENIED", `latexmk rc must be a regular file: ${snapshot.relativePath}`, {
			path: snapshot.relativePath,
			reason: snapshot.reason ?? "symlink_not_allowed",
		});
	}
	if (snapshot.policy === "oversized") {
		throw new WorkflowOperationError("INVALID_INPUT", `latexmk rc is too large: ${snapshot.relativePath}`, {
			path: snapshot.relativePath,
			reason: "latexmkrc_too_large",
			bytes: snapshot.bytes,
		});
	}
	if (snapshot.policy === "unsafe") {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`project .latexmkrc contains unsupported or dangerous directives (${snapshot.reason ?? "not_whitelisted"}); refusing to execute or pass it to latexmk: ${snapshot.relativePath}${snapshot.line !== null ? `:${snapshot.line}` : ""}`,
			{
				path: snapshot.relativePath,
				reason: "latexmkrc_not_allowed",
				policyReason: snapshot.reason,
				...(snapshot.line !== null ? { line: snapshot.line } : {}),
			},
		);
	}
}

function resolveTexRelative(rootDir: string, raw: string): string | null {
	const trimmed = raw.trim().replace(/^["']|["']$/g, "");
	if (trimmed.length === 0) return null;
	if (trimmed.startsWith("/") || trimmed.includes("\\") || trimmed.includes("://") || /^[A-Za-z]:/.test(trimmed)) {
		return null;
	}
	const joined = rootDir === "" || rootDir === "." ? trimmed : `${rootDir}/${trimmed}`;
	let normalized: string;
	try {
		normalized = posix.normalize(joined);
	} catch {
		return null;
	}
	if (normalized.startsWith("./")) normalized = normalized.slice(2);
	if (normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) return null;
	try {
		return normalizeManuscriptRelativePath(normalized, "dependency");
	} catch {
		return null;
	}
}

function texDependencyExists(ctx: ManuscriptContext, relativePath: string): boolean {
	try {
		return resolveContainedPath(ctx, relativePath, { allowMissing: true, expect: "file" }).exists;
	} catch {
		return false;
	}
}

function readTexDependencyText(ctx: ManuscriptContext, relativePath: string): string | null {
	try {
		return readTextSafe(ctx, relativePath, { allowMissing: true, maxBytes: 2_097_152 });
	} catch {
		return null;
	}
}

/**
 * Collect target + bounded \input/\include expansion + \includegraphics /
 * bib / bst / local .sty/.cls dependency markers and project rc snapshots.
 */
export function collectTexDependencyScan(ctx: ManuscriptContext, targetPaths: readonly string[]): TexDependencyScan {
	const targets: string[] = [];
	for (const raw of targetPaths) {
		const normalized = normalizeManuscriptRelativePath(raw, "target");
		if (!targets.includes(normalized)) targets.push(normalized);
	}
	const dependencies = new Set<string>();
	const visited = new Set<string>();
	const queue: { path: string; rootDir: string; content: string }[] = [];
	for (const target of targets) {
		const content = readTexDependencyText(ctx, target);
		if (content === null) continue;
		const rootDir = posix.dirname(target) === "." ? "" : posix.dirname(target);
		visited.add(target);
		queue.push({ path: target, rootDir, content });
	}
	const addDependency = (candidate: string | null): void => {
		if (candidate !== null && dependencies.size < MAX_TEX_DEPENDENCIES) dependencies.add(candidate);
	};
	while (queue.length > 0 && dependencies.size < MAX_TEX_DEPENDENCIES) {
		const item = queue.shift() as { path: string; rootDir: string; content: string };
		const clean = stripTexCommentsForImports(item.content);
		for (const match of clean.matchAll(TEX_INCLUDE_RE)) {
			if (dependencies.size >= MAX_TEX_DEPENDENCIES) break;
			const rawTarget = (match[1] ?? "").trim();
			const hasExt = posix.extname(rawTarget).length > 0;
			const candidates = hasExt
				? [resolveTexRelative(item.rootDir, rawTarget)]
				: [resolveTexRelative(item.rootDir, `${rawTarget}.tex`), resolveTexRelative(item.rootDir, rawTarget)];
			let resolved: string | null = null;
			for (const candidate of candidates) {
				if (candidate === null) continue;
				const included = readTexDependencyText(ctx, candidate);
				if (included === null) continue;
				resolved = candidate;
				addDependency(candidate);
				if (!visited.has(candidate) && dependencies.size < MAX_TEX_DEPENDENCIES) {
					visited.add(candidate);
					queue.push({ path: candidate, rootDir: item.rootDir, content: included });
				}
				break;
			}
			if (resolved === null) {
				for (const candidate of candidates) addDependency(candidate);
			}
		}
		for (const match of clean.matchAll(TEX_GRAPHICS_RE)) {
			if (dependencies.size >= MAX_TEX_DEPENDENCIES) break;
			const rawTarget = (match[1] ?? "").trim();
			if (rawTarget.length === 0) continue;
			if (posix.extname(rawTarget).length > 0) {
				addDependency(resolveTexRelative(item.rootDir, rawTarget));
			} else {
				for (const ext of GRAPHICS_EXTENSIONS) {
					addDependency(resolveTexRelative(item.rootDir, `${rawTarget}${ext}`));
				}
			}
		}
		for (const match of clean.matchAll(TEX_BIB_RE)) {
			if (dependencies.size >= MAX_TEX_DEPENDENCIES) break;
			for (const part of (match[1] ?? "").split(",")) {
				const name = part.trim();
				if (name.length === 0) continue;
				const withExt = posix.extname(name).length > 0 ? name : `${name}.bib`;
				addDependency(resolveTexRelative(item.rootDir, withExt));
			}
		}
		for (const match of clean.matchAll(TEX_ADDBIB_RE)) {
			if (dependencies.size >= MAX_TEX_DEPENDENCIES) break;
			const name = (match[1] ?? "").trim();
			if (name.length === 0) continue;
			const withExt = posix.extname(name).length > 0 ? name : `${name}.bib`;
			addDependency(resolveTexRelative(item.rootDir, withExt));
		}
		for (const match of clean.matchAll(TEX_BST_RE)) {
			if (dependencies.size >= MAX_TEX_DEPENDENCIES) break;
			const name = (match[1] ?? "").trim();
			if (name.length === 0) continue;
			const withExt = posix.extname(name).length > 0 ? name : `${name}.bst`;
			addDependency(resolveTexRelative(item.rootDir, withExt));
		}
		for (const match of clean.matchAll(TEX_PACKAGE_RE)) {
			if (dependencies.size >= MAX_TEX_DEPENDENCIES) break;
			for (const part of (match[1] ?? "").split(",")) {
				const name = part.trim();
				if (name.length === 0) continue;
				for (const ext of [".sty", ".cls"]) {
					const candidate = resolveTexRelative(
						item.rootDir,
						posix.extname(name).length > 0 ? name : `${name}${ext}`,
					);
					if (candidate !== null && texDependencyExists(ctx, candidate)) addDependency(candidate);
				}
			}
		}
	}
	const rcMap = new Map<string, LatexmkrcSnapshot>();
	for (const target of targets) {
		const dirRel = posix.dirname(target) === "." ? "." : posix.dirname(target);
		const dirAbs = dirRel === "." ? ctx.storage.projectRoot : join(ctx.storage.projectRoot, ...dirRel.split("/"));
		const snapshot = inspectLatexmkrcAt(dirAbs, dirRel);
		if (snapshot !== null) rcMap.set(snapshot.relativePath, snapshot);
	}
	return {
		targets,
		dependencies: [...dependencies].sort((a, b) => a.localeCompare(b)),
		rc: [...rcMap.values()].sort((a, b) => a.relativePath.localeCompare(b.relativePath)),
	};
}

export function computeTexBaseStateHash(
	ctx: ManuscriptContext,
	targetPaths: readonly string[],
	extraFiles: readonly string[] = [],
): TexBaseStateResult {
	const scan = collectTexDependencyScan(ctx, targetPaths);
	const candidates = [...scan.targets, ...scan.dependencies, ...extraFiles];
	const filePaths: string[] = [];
	for (const raw of candidates) {
		try {
			const normalized = normalizeManuscriptRelativePath(raw, "path");
			if (!filePaths.includes(normalized)) filePaths.push(normalized);
		} catch {
			// Skip paths that cannot be represented in the base-state snapshot.
		}
	}
	const filesHash = computeBaseStateHash(ctx, filePaths);
	const baseStateHash = computeDigestOf({
		kind: "tex-base-state-v2",
		projectRoot: ctx.projectRoot,
		filesHash,
		targets: scan.targets,
		dependencies: scan.dependencies,
		rc: scan.rc,
	});
	return { baseStateHash, scan };
}

function inferPhaseDirForTarget(
	ctx: ManuscriptContext,
	phaseDirRelative: string,
): { phaseId: string; phaseDir: string } {
	const dirName = phaseDirRelative.split("/")[1] ?? "";
	const match = /^(\d+(?:\.\d+)?)-/.exec(dirName);
	if (match === null) {
		throw new WorkflowOperationError(
			"PATH_DENIED",
			`phase target must belong to a phase directory: ${phaseDirRelative}`,
			{
				path: phaseDirRelative,
				reason: "phase_path_denied",
			},
		);
	}
	const phaseId = match[1] as string;
	validatePhaseId(phaseId);
	const phaseDir = findPhaseDirectory(ctx.storage, phaseId);
	if (phaseDir === null || phaseDir.relativePath !== phaseDirRelative) {
		throw new WorkflowOperationError("PATH_DENIED", `unknown or mismatched phase directory: ${phaseDirRelative}`, {
			path: phaseDirRelative,
			phaseId,
			reason: "phase_path_denied",
		});
	}
	return { phaseId, phaseDir: phaseDir.relativePath };
}

const PROTECTED_READ_PREFIXES = new Set(["state", "records", "references", "archive", "archived", "guides", "reviews"]);

/**
 * Read-only target validation for compile/review: project/ files, current
 * phase docs/*.tex, phase work/ files, and ordinary workspace-root .tex/.ltx
 * targets. Writes are never authorized by this helper.
 */
export function validateTexReadTargetPath(
	ctx: ManuscriptContext,
	rawTarget: unknown,
	options: {
		readonly phaseId?: string;
		readonly allowedExtensions?: readonly string[];
	} = {},
): TexReadTarget {
	const normalized = normalizeManuscriptRelativePath(rawTarget, "path");
	const allowed = options.allowedExtensions ?? [".tex", ".ltx"];
	const ext = extensionOfPath(normalized);
	if (!allowed.includes(ext)) {
		throw new WorkflowOperationError(
			"PATH_DENIED",
			`path extension is not allowed (expected ${allowed.join("|")}): ${normalized}`,
			{ path: normalized, reason: "extension_not_allowed", extension: ext },
		);
	}
	const segments = normalized.split("/");
	if (segments[0] === "project") {
		const validated = validateManuscriptTargetPath(ctx, normalized, {
			...(options.phaseId !== undefined ? { phaseId: options.phaseId } : {}),
			allowedExtensions: allowed,
		});
		return { path: validated, kind: "project" };
	}
	if (segments[0] === "phases") {
		if (segments.length < 4) {
			throw new WorkflowOperationError(
				"PATH_DENIED",
				`phase target must be a file under docs/ or work/: ${normalized}`,
				{
					path: normalized,
					reason: "phase_path_denied",
				},
			);
		}
		const phaseDirRel = `${segments[0]}/${segments[1]}`;
		let phaseId: string;
		let phaseDir: string;
		if (options.phaseId !== undefined && options.phaseId.length > 0) {
			validatePhaseId(options.phaseId);
			const resolved = findPhaseDirectory(ctx.storage, options.phaseId);
			if (resolved === null) {
				throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${options.phaseId}`);
			}
			if (resolved.relativePath !== phaseDirRel) {
				throw new WorkflowOperationError("PATH_DENIED", "target phase directory does not match payload phaseId", {
					path: normalized,
					phaseId: options.phaseId,
					phaseDir: resolved.relativePath,
					reason: "phase_path_denied",
				});
			}
			phaseId = options.phaseId;
			phaseDir = resolved.relativePath;
		} else {
			const inferred = inferPhaseDirForTarget(ctx, phaseDirRel);
			phaseId = inferred.phaseId;
			phaseDir = inferred.phaseDir;
		}
		if (segments[2] === "docs") {
			return { path: normalized, kind: "phase-docs", phaseId, phaseDir };
		}
		if (segments[2] === "work") {
			const validated = validateManuscriptTargetPath(ctx, normalized, {
				phaseId,
				allowedExtensions: allowed,
			});
			return { path: validated, kind: "phase-work", phaseId, phaseDir };
		}
		throw new WorkflowOperationError("PATH_DENIED", `phase target must be under docs/ or work/: ${normalized}`, {
			path: normalized,
			reason: "phase_path_denied",
		});
	}
	if (segments[0] === "work") {
		if (options.phaseId === undefined || options.phaseId.length === 0) {
			throw new WorkflowOperationError("PATH_DENIED", "phase-scoped work path requires phaseId", {
				path: normalized,
				reason: "phase_id_required",
			});
		}
		validatePhaseId(options.phaseId);
		const validated = validateManuscriptTargetPath(ctx, normalized, {
			phaseId: options.phaseId,
			allowedExtensions: allowed,
		});
		const phaseDir = validated.split("/").slice(0, 2).join("/");
		return { path: validated, kind: "phase-work", phaseId: options.phaseId, phaseDir };
	}
	if (PROTECTED_READ_PREFIXES.has(segments[0] ?? "")) {
		throw new WorkflowOperationError("PATH_DENIED", `protected path cannot be used as a TeX target: ${normalized}`, {
			path: normalized,
			reason: "protected_path",
		});
	}
	return { path: normalized, kind: "ordinary" };
}

function targetDirRelativeFor(target: TexReadTarget): string {
	const dir = posix.dirname(target.path);
	return dir === "." ? "." : dir;
}

function buildDirFor(target: TexReadTarget, runId: string): string {
	if (target.kind === "project") {
		return `${MANUSCRIPT_BUILD_DIR}/${runId}`;
	}
	if (target.kind === "phase-docs" || target.kind === "phase-work") {
		const phaseDir = target.phaseDir ?? target.path.split("/").slice(0, 2).join("/");
		return `${phaseDir}/work/build/${runId}`;
	}
	const dir = targetDirRelativeFor(target);
	return dir === "." ? `build/${runId}` : `${dir}/build/${runId}`;
}

function assertBuildDirAllowed(target: TexReadTarget, buildDir: string): void {
	if (buildDir.startsWith(`${MANUSCRIPT_BUILD_DIR}/`)) return;
	if (target.kind === "phase-docs" || target.kind === "phase-work") {
		const phaseDir = target.phaseDir ?? target.path.split("/").slice(0, 2).join("/");
		if (buildDir.startsWith(`${phaseDir}/work/build/`)) return;
	}
	if (target.kind === "ordinary") {
		const dir = targetDirRelativeFor(target);
		const prefix = dir === "." ? "build/" : `${dir}/build/`;
		if (buildDir.startsWith(prefix)) return;
	}
	throw new WorkflowOperationError("PATH_DENIED", "computed build directory is outside allowed roots", {
		path: buildDir,
		reason: "build_dir_outside_allowed",
	});
}

function buildFixedArgs(input: {
	readonly tool: TexCompileTool;
	readonly engine: TexEngine;
	readonly targetFile: string;
	readonly buildDirFromCwd: string;
	readonly stem: string;
}): string[] {
	const { tool, engine, targetFile, buildDirFromCwd, stem } = input;
	if (tool === "latexmk") {
		return [
			"-norc",
			"-interaction=nonstopmode",
			"-halt-on-error",
			"-no-shell-escape",
			`-${engine}`,
			`-output-directory=${buildDirFromCwd}`,
			targetFile,
		];
	}
	if (tool === "xelatex" || tool === "pdflatex" || tool === "lualatex") {
		return [
			"-interaction=nonstopmode",
			"-halt-on-error",
			"-no-shell-escape",
			`-output-directory=${buildDirFromCwd}`,
			targetFile,
		];
	}
	if (tool === "bibtex") {
		return [`${buildDirFromCwd}/${stem}`];
	}
	return [`${buildDirFromCwd}/${stem}.bcf`];
}

function assertDeliverablePathSafe(ctx: ManuscriptContext): DeliverableInspection {
	const resolved = resolveContainedPath(ctx, MAIN_PDF_PATH, { allowMissing: true, expect: "file" });
	if (!resolved.exists) return { path: MAIN_PDF_PATH, exists: false, sha256: null, bytes: 0 };
	const stats = lstatSync(resolved.absolutePath);
	if (!stats.isFile() || stats.size > TEX_COMPILE_LIMITS.maxPdfBytes) {
		throw new WorkflowOperationError("PATH_DENIED", "existing project/main.pdf is not a bounded regular file", {
			path: MAIN_PDF_PATH,
			reason: "deliverable_not_regular_file",
			bytes: stats.size,
		});
	}
	const bytes = readFileSync(resolved.absolutePath);
	return {
		path: MAIN_PDF_PATH,
		exists: true,
		sha256: `sha256:${sha256Hex(bytes)}`,
		bytes: bytes.length,
	};
}

function inspectDeliverable(ctx: ManuscriptContext): DeliverableInspection {
	try {
		return assertDeliverablePathSafe(ctx);
	} catch {
		return { path: MAIN_PDF_PATH, exists: false, sha256: null, bytes: 0 };
	}
}

function buildCompilePlan(
	ctx: ManuscriptContext,
	payload: Record<string, unknown>,
	options: CompileOptions,
): CompilePlan {
	if (payload.visual === true) {
		throw new WorkflowOperationError(
			"DISABLED",
			"visual verification is BLOCKED: rendered pages + eyes fallback are required; no visual pass is claimed",
			{ reason: "visual_verification_blocked", visualStatus: "BLOCKED" },
		);
	}
	if (payload.visual !== undefined && typeof payload.visual !== "boolean") {
		throw new WorkflowOperationError("INVALID_INPUT", "visual must be boolean when provided");
	}
	if (payload.main !== undefined && typeof payload.main !== "boolean") {
		throw new WorkflowOperationError("INVALID_INPUT", "main must be boolean when provided", { field: "main" });
	}
	const maxPages = validateMaxPages(payload);
	if (options.texConfig.enabled !== true) {
		throw new WorkflowOperationError("DISABLED", "tex connector is disabled in config (default)", {
			reason: "connector_disabled",
			connector: "tex",
			boundary: MANUSCRIPT_BLOCKED_BOUNDARY,
		});
	}
	if (options.processPort === undefined || options.processPort.disabled === true) {
		throw new WorkflowOperationError("DISABLED", "host process port is unavailable or disabled", {
			reason: "process_port_disabled",
			connector: "tex",
		});
	}
	const tool = parseTool(payload, options.texConfig);
	const explicitEngine = parseEngine(payload, tool);
	const phaseId = typeof payload.phaseId === "string" && payload.phaseId.length > 0 ? payload.phaseId : undefined;
	const rawTarget = payload.target ?? payload.path ?? MAIN_TEX_PATH;
	const target = validateTexReadTargetPath(ctx, rawTarget, {
		...(phaseId !== undefined ? { phaseId } : {}),
		allowedExtensions: [".tex", ".ltx"],
	});
	const targetPath = target.path;
	const targetContent = readTextSafe(ctx, targetPath, { allowMissing: false, maxBytes: 2_097_152 });
	if (targetContent === null || targetContent.trim().length === 0) {
		throw new WorkflowOperationError("NOT_FOUND", `TeX compile target is missing or empty: ${targetPath}`);
	}
	const timeoutMs = parseTimeout(payload);
	const maxOutputBytes = TEX_COMPILE_LIMITS.maxOutputBytes;
	const targetDir = targetDirRelativeFor(target);
	const cwd = targetDir === "." ? ctx.storage.projectRoot : join(ctx.storage.projectRoot, ...targetDir.split("/"));
	const cwdStats = lstatSync(cwd);
	if (!cwdStats.isDirectory() || cwdStats.isSymbolicLink()) {
		throw new WorkflowOperationError("PATH_DENIED", "target directory must be a real directory", {
			path: targetDir,
			reason: "symlink_not_allowed",
		});
	}
	const stem = basename(targetPath).replace(/\.(?:tex|ltx)$/i, "");
	if (stem.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "compile target has an empty file stem");
	}
	const targetSha256 = `sha256:${sha256Hex(targetContent)}`;
	const baseState = computeTexBaseStateHash(ctx, [targetPath], [PROJECT_BIB_PATH]);
	const baseStateHash = baseState.baseStateHash;
	const latexmkrcInfo = inspectLatexmkrcAt(cwd, targetDir);
	validateLatexmkrcSnapshot(latexmkrcInfo);
	const latexmkrc = latexmkrcInfo?.name ?? null;
	const warnings: string[] = [];
	let engine: TexEngine;
	let latexmkrcPolicy: string;
	if (tool === "latexmk") {
		if (explicitEngine !== null) {
			engine = explicitEngine;
			latexmkrcPolicy =
				latexmkrcInfo === null
					? "absent"
					: latexmkrcInfo.engine !== null && latexmkrcInfo.engine !== explicitEngine
						? "ignored_explicit_engine"
						: "explicit_engine";
			if (latexmkrcInfo !== null) {
				warnings.push(
					`project ${latexmkrcInfo.relativePath} parsed under safe whitelist only; engine ${engine} chosen explicitly; rc is never executed or passed to latexmk -r`,
				);
			}
		} else if (latexmkrcInfo !== null && latexmkrcInfo.engine !== null) {
			engine = latexmkrcInfo.engine;
			latexmkrcPolicy = "safe_whitelist_engine";
			warnings.push(
				`project ${latexmkrcInfo.relativePath} parsed under safe whitelist only and mapped to engine ${engine}; rc code is never executed (latexmk -norc, no -r)`,
			);
		} else {
			engine = "xelatex";
			latexmkrcPolicy = latexmkrcInfo === null ? "absent" : "ignored_no_engine";
			if (latexmkrcInfo !== null) {
				warnings.push(
					`project ${latexmkrcInfo.relativePath} has no supported safe engine mapping; fixed engine ${engine} used and rc is never executed`,
				);
			}
		}
	} else {
		engine = explicitEngine ?? (tool === "xelatex" || tool === "pdflatex" || tool === "lualatex" ? tool : "xelatex");
		latexmkrcPolicy = latexmkrcInfo === null ? "absent" : "ignored_tool";
		if (latexmkrcInfo !== null) {
			warnings.push(
				`project ${latexmkrcInfo.relativePath} ignored because tool ${tool} does not execute latexmk rc; no rc code is run`,
			);
		}
	}
	const runId = `r-${sha256Hex(
		JSON.stringify({
			kind: "tex-compile-run-v2",
			tool,
			engine,
			latexmkrc,
			latexmkrcPolicy,
			latexmkrcSha256: latexmkrcInfo?.sha256 ?? null,
			targetPath,
			targetSha256,
			baseStateHash,
		}),
	).slice(0, 16)}`;
	const buildDir = buildDirFor(target, runId);
	const targetDirRelative = toPosixRelative(ctx.storage.projectRoot, cwd) || ".";
	assertBuildDirAllowed(target, buildDir);
	const buildDirAbsolute = join(ctx.storage.projectRoot, ...buildDir.split("/"));
	const buildDirFromCwd = toPosixRelative(cwd, buildDirAbsolute);
	const targetFile = basename(targetPath);
	const args = buildFixedArgs({ tool, engine, targetFile, buildDirFromCwd, stem });
	validateFixedArgv(args);
	const delivers = targetPath === MAIN_TEX_PATH || payload.main === true;
	if (delivers) assertDeliverablePathSafe(ctx);
	const invocation: ValidatedProcessInvocation = {
		binary: tool,
		argv: args,
		cwd,
		timeoutMs,
		maxOutputBytes,
		env: {},
	};
	return {
		tool,
		engine,
		latexmkrc,
		latexmkrcInfo,
		latexmkrcPolicy,
		dependencies: baseState.scan.dependencies,
		warnings,
		maxPages,
		delivers,
		targetPath,
		targetSha256,
		targetDir: targetDirRelative,
		cwd,
		buildDir,
		buildDirAbsolute,
		buildDirFromCwd,
		runId,
		stem,
		timeoutMs,
		maxOutputBytes,
		baseStateHash,
		invocation,
		argv: [tool, ...args],
	};
}

function expectBuildDirSafe(ctx: ManuscriptContext, buildDir: string): void {
	const root = join(ctx.storage.projectRoot, ...MANUSCRIPT_BUILD_DIR.split("/"));
	if (existsSync(root)) {
		const stats = lstatSync(root);
		if (stats.isSymbolicLink() || !stats.isDirectory()) {
			throw new WorkflowOperationError("PATH_DENIED", "project/build must be a real directory", {
				reason: "symlink_not_allowed",
				path: MANUSCRIPT_BUILD_DIR,
			});
		}
	}
	// The unique run directory may be re-used only for identical preview state; reject symlinks.
	const resolved = resolveContainedPath(ctx, buildDir, { allowMissing: true, expect: "dir" });
	if (resolved.exists) {
		const stats = lstatSync(resolved.absolutePath);
		if (stats.isSymbolicLink() || !stats.isDirectory()) {
			throw new WorkflowOperationError("PATH_DENIED", "run build directory must be a real directory", {
				path: buildDir,
				reason: "symlink_not_allowed",
			});
		}
	}
}

function clearOwnRunDir(ctx: ManuscriptContext, buildDir: string): void {
	const resolved = resolveContainedPath(ctx, buildDir, { allowMissing: true, expect: "dir" });
	if (!resolved.exists) return;
	for (const name of readdirSync(resolved.absolutePath)) {
		const absolute = join(resolved.absolutePath, name);
		const stats = lstatSync(absolute);
		if (stats.isSymbolicLink()) {
			throw new WorkflowOperationError("PATH_DENIED", "build directory must not contain symlinks", {
				path: `${buildDir}/${name}`,
				reason: "symlink_not_allowed",
			});
		}
		if (stats.isFile()) unlinkSync(absolute);
		else if (stats.isDirectory()) {
			throw new WorkflowOperationError("PATH_DENIED", "unexpected nested directory in run build directory", {
				path: `${buildDir}/${name}`,
			});
		}
	}
}

function readBoundedBytes(ctx: ManuscriptContext, relativePath: string, maxBytes: number): Buffer | null {
	const resolved = resolveContainedPath(ctx, relativePath, { allowMissing: true, expect: "file" });
	if (!resolved.exists) return null;
	const stats = lstatSync(resolved.absolutePath);
	if (!stats.isFile() || stats.size > maxBytes) return null;
	return readFileSync(resolved.absolutePath);
}

export interface BoundedLogFile {
	readonly path: string;
	readonly exists: boolean;
	readonly bytes: number;
	readonly readBytes: number;
	readonly truncated: boolean;
	readonly sha256: string | null;
	readonly text: string;
}

export function readBoundedFilePrefix(ctx: ManuscriptContext, relativePath: string, maxBytes: number): BoundedLogFile {
	const resolved = resolveContainedPath(ctx, relativePath, { allowMissing: true, expect: "file" });
	if (!resolved.exists) {
		return {
			path: relativePath,
			exists: false,
			bytes: 0,
			readBytes: 0,
			truncated: false,
			sha256: null,
			text: "",
		};
	}
	const stats = lstatSync(resolved.absolutePath);
	if (!stats.isFile()) {
		return {
			path: relativePath,
			exists: false,
			bytes: 0,
			readBytes: 0,
			truncated: false,
			sha256: null,
			text: "",
		};
	}
	const read = readPrefixBytes(resolved.absolutePath, maxBytes);
	const prefix = read.prefix;
	return {
		path: relativePath,
		exists: true,
		bytes: read.bytes,
		readBytes: prefix.length,
		truncated: read.bytes > maxBytes,
		sha256: `sha256:${sha256Hex(prefix)}`,
		text: prefix.toString("utf8"),
	};
}

function readLogSummary(ctx: ManuscriptContext, logPath: string): TexLogSummary {
	const file = readBoundedFilePrefix(ctx, logPath, TEX_COMPILE_LIMITS.maxLogBytes);
	if (!file.exists) {
		return {
			exists: false,
			path: logPath,
			bytes: 0,
			readBytes: 0,
			sha256: null,
			truncated: false,
			counts: {
				undefinedCitations: 0,
				undefinedReferences: 0,
				missingCharacters: 0,
				fatalErrors: 0,
				overfull: 0,
				underfull: 0,
				warnings: 0,
			},
			undefinedCitations: [],
			undefinedReferences: [],
			missingCharacters: [],
			fatalErrors: [],
			overfull: [],
			underfull: [],
			warnings: [],
		};
	}
	const summary = parseTexLogText(file.text, logPath);
	return {
		...summary,
		exists: true,
		path: logPath,
		bytes: file.bytes,
		readBytes: file.readBytes,
		truncated: file.truncated,
		sha256: file.sha256,
	};
}

export function parseTexLogText(text: string, logPath: string | null = null): TexLogSummary {
	const lines = text.split(/\r?\n/);
	const undefinedCitations: string[] = [];
	const undefinedReferences: string[] = [];
	const missingCharacters: string[] = [];
	const fatalErrors: string[] = [];
	const overfull: string[] = [];
	const underfull: string[] = [];
	const warnings: string[] = [];
	let overfullCount = 0;
	let underfullCount = 0;
	let missingCount = 0;
	let fatalCount = 0;
	let warningCount = 0;
	for (const rawLine of lines) {
		const line = rawLine.trim();
		if (line.length === 0) continue;
		const cite = /Citation\s+[`']([^`']+)[`'][^\n]*undefined/i.exec(line);
		if (cite !== null) {
			undefinedCitations.push(cite[1] ?? "");
			continue;
		}
		const ref = /Reference\s+[`']([^`']+)[`'][^\n]*undefined/i.exec(line);
		if (ref !== null) {
			undefinedReferences.push(ref[1] ?? "");
			continue;
		}
		if (/^Missing character:/i.test(line)) {
			missingCount += 1;
			if (missingCharacters.length < 50) missingCharacters.push(line);
			warningCount += 1;
			if (warnings.length < 100) warnings.push(line);
			continue;
		}
		if (line.startsWith("!") || /^Fatal error occurred/i.test(line) || /^Emergency stop/i.test(line)) {
			fatalCount += 1;
			if (fatalErrors.length < 50) fatalErrors.push(line);
			continue;
		}
		if (/^Overfull\s+\\[hv]box/i.test(line)) {
			overfullCount += 1;
			if (overfull.length < 50) overfull.push(line);
			warningCount += 1;
			if (warnings.length < 100) warnings.push(line);
			continue;
		}
		if (/^Underfull\s+\\[hv]box/i.test(line)) {
			underfullCount += 1;
			if (underfull.length < 50) underfull.push(line);
			warningCount += 1;
			if (warnings.length < 100) warnings.push(line);
			continue;
		}
		if (
			/(?:LaTeX|Package|Class)\s+Warning:/i.test(line) ||
			line.includes("Warning") ||
			line.startsWith("Overfull") ||
			line.startsWith("Underfull")
		) {
			warningCount += 1;
			if (warnings.length < 100) warnings.push(line);
		}
	}
	return {
		exists: text.length > 0,
		path: logPath,
		bytes: Buffer.byteLength(text, "utf8"),
		readBytes: Buffer.byteLength(text, "utf8"),
		sha256: null,
		truncated: false,
		counts: {
			undefinedCitations: undefinedCitations.length,
			undefinedReferences: undefinedReferences.length,
			missingCharacters: missingCount,
			fatalErrors: fatalCount,
			overfull: overfullCount,
			underfull: underfullCount,
			warnings: warningCount,
		},
		undefinedCitations: [...new Set(undefinedCitations)].sort((a, b) => a.localeCompare(b)),
		undefinedReferences: [...new Set(undefinedReferences)].sort((a, b) => a.localeCompare(b)),
		missingCharacters,
		fatalErrors,
		overfull,
		underfull,
		warnings,
	};
}

function buildPdfTextCheck(run: ProcessRunResult | null, errorReason: string | null): PdfTextCheck {
	if (run === null) {
		return {
			tool: "pdftotext",
			status: "failed",
			ok: false,
			pages: null,
			hasTextLayer: false,
			chars: 0,
			textSha256: null,
			excerpt: null,
			...(errorReason !== null ? { reason: errorReason } : {}),
		};
	}
	if (run.code !== 0) {
		return {
			tool: "pdftotext",
			status: "failed",
			ok: false,
			pages: null,
			hasTextLayer: false,
			chars: 0,
			textSha256: null,
			excerpt: null,
			exitCode: run.code,
			reason: "pdftotext_nonzero_exit",
			stderr: run.stderr.length > 2000 ? `${run.stderr.slice(0, 2000)}…(truncated)` : run.stderr,
		};
	}
	const text = run.stdout;
	let formFeeds = 0;
	for (const char of text) if (char === "\u000c") formFeeds += 1;
	const pages = text.endsWith("\u000c") ? Math.max(1, formFeeds) : formFeeds + 1;
	const excerpt = text.length > 2000 ? `${text.slice(0, 2000)}…(truncated)` : text;
	return {
		tool: "pdftotext",
		status: "ok",
		ok: true,
		pages,
		hasTextLayer: text.trim().length > 0,
		chars: text.length,
		textSha256: `sha256:${sha256Hex(text)}`,
		excerpt,
		exitCode: run.code,
	};
}

function skippedTextCheck(reason: string): PdfTextCheck {
	return {
		tool: "pdftotext",
		status: "skipped",
		ok: false,
		pages: null,
		hasTextLayer: false,
		chars: 0,
		textSha256: null,
		excerpt: null,
		reason,
	};
}

function runStep(args: {
	readonly port: HostProcessPort;
	readonly plan: CompilePlan;
	readonly binary: string;
	readonly argv: readonly string[];
	readonly cwd?: string;
	readonly env?: Readonly<Record<string, string>>;
}): Promise<{
	readonly ok: boolean;
	readonly result?: ProcessRunResult;
	readonly error?: {
		code: string;
		message: string;
		details?: Record<string, unknown>;
		outcome: "not_committed" | "unknown";
	};
}> {
	const invocation: ValidatedProcessInvocation = {
		binary: args.binary,
		argv: args.argv,
		cwd: args.cwd ?? args.plan.cwd,
		timeoutMs: args.plan.timeoutMs,
		maxOutputBytes: args.plan.maxOutputBytes,
		env: { ...(args.env ?? {}) },
	};
	return runHostProcess(args.port, invocation, {
		connector: "tex",
		stage: "compile",
		sideEffect: true,
		allowExitCodes: EXIT_CODES_ALL,
	}).then((result) => {
		if (!result.ok) {
			return {
				ok: false as const,
				error: {
					code: result.error.code,
					message: result.error.message,
					...(result.error.details !== undefined ? { details: result.error.details } : {}),
					outcome: result.outcome,
				},
			};
		}
		return { ok: true as const, result: result.data };
	});
}

function stepFromRun(tool: string, argv: readonly string[], run: ProcessRunResult, abandoned = false): CompileStep {
	return {
		tool,
		argv: [tool, ...argv],
		exitCode: run.code,
		signal: run.signal,
		durationMs: run.durationMs,
		truncated: run.truncated,
		abandoned,
	};
}

function boundedText(text: string, limit = 8_000): string {
	return text.length > limit ? `${text.slice(0, limit)}…(truncated)` : text;
}

function auxSignature(ctx: ManuscriptContext, buildDir: string, stem: string): string {
	const aux = readBoundedBytes(ctx, `${buildDir}/${stem}.aux`, TEX_COMPILE_LIMITS.maxLogBytes);
	const log = readBoundedBytes(ctx, `${buildDir}/${stem}.log`, TEX_COMPILE_LIMITS.maxLogBytes);
	const toc = readBoundedBytes(ctx, `${buildDir}/${stem}.toc`, TEX_COMPILE_LIMITS.maxLogBytes);
	const out = readBoundedBytes(ctx, `${buildDir}/${stem}.out`, TEX_COMPILE_LIMITS.maxLogBytes);
	return sha256Hex(
		JSON.stringify({
			aux: aux === null ? null : sha256Hex(aux),
			log: log === null ? null : sha256Hex(log),
			toc: toc === null ? null : sha256Hex(toc),
			out: out === null ? null : sha256Hex(out),
		}),
	);
}

function detectBibRequirement(ctx: ManuscriptContext, buildDir: string, stem: string): "bibtex" | "biber" | null {
	if (readBoundedBytes(ctx, `${buildDir}/${stem}.bcf`, 4 * 1024 * 1024) !== null) return "biber";
	const aux = readBoundedBytes(ctx, `${buildDir}/${stem}.aux`, TEX_COMPILE_LIMITS.maxLogBytes);
	if (aux === null) return null;
	const text = aux.toString("utf8");
	if (/\\bibdata\s*\{/.test(text) || /\\bibstyle\s*\{/.test(text)) return "bibtex";
	return null;
}

function bibOutputDiagnostic(tool: string, output: string): string | null {
	if (/didn'?t find a database entry/i.test(output)) return "bib_missing_key";
	if (/I couldn't open (?:database|style) file/i.test(output)) return "bib_missing_database_or_style";
	if (tool === "bibtex" && /\berror message\b/i.test(output)) return "bibtex_error_message";
	if (tool === "biber" && /^\s*ERROR\s*-/im.test(output)) return "biber_error";
	return null;
}

function pdfBytesValid(bytes: Buffer | null): { readonly ok: boolean; readonly reason: string | null } {
	if (bytes === null) return { ok: false, reason: "no_pdf" };
	if (bytes.length < 5) return { ok: false, reason: "invalid_pdf_size" };
	if (bytes.length > TEX_COMPILE_LIMITS.maxPdfBytes) return { ok: false, reason: "pdf_too_large" };
	if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") return { ok: false, reason: "invalid_pdf_magic" };
	return { ok: true, reason: null };
}

interface FailureDetailsInput {
	readonly plan: CompilePlan;
	readonly reason: string;
	readonly message: string;
	readonly steps: readonly CompileStep[];
	readonly primaryRun: ProcessRunResult | null;
	readonly log: TexLogSummary | null;
	readonly previousDeliverable: DeliverableInspection;
	readonly extra?: Readonly<Record<string, unknown>>;
}

function failureDetails(input: FailureDetailsInput): Record<string, unknown> {
	const run = input.primaryRun;
	return {
		reason: input.reason,
		message: input.message,
		tool: input.plan.tool,
		engine: input.plan.engine,
		latexmkrc: input.plan.latexmkrc,
		latexmkrcPolicy: input.plan.latexmkrcPolicy,
		dependencies: input.plan.dependencies,
		warnings: input.plan.warnings,
		maxPages: input.plan.maxPages,
		argv: input.plan.argv,
		args: input.plan.invocation.argv,
		cwd: ".",
		targetDir: input.plan.targetDir,
		targetPath: input.plan.targetPath,
		targetSha256: input.plan.targetSha256,
		buildDir: input.plan.buildDir,
		runId: input.plan.runId,
		timeoutMs: input.plan.timeoutMs,
		maxOutputBytes: input.plan.maxOutputBytes,
		...(run !== null
			? {
					exitCode: run.code,
					signal: run.signal,
					stdout: boundedText(run.stdout),
					stderr: boundedText(run.stderr),
					truncated: run.truncated,
					durationMs: run.durationMs,
				}
			: {}),
		steps: input.steps,
		pdfProduced: false,
		compileStatus: "failed",
		visualStatus: "BLOCKED",
		liveStatus: "BLOCKED",
		logPath: `${input.plan.buildDir}/${input.plan.stem}.log`,
		log: input.log,
		previousDeliverable: input.previousDeliverable,
		delivered: false,
		deliverablePath: input.plan.delivers ? MAIN_PDF_PATH : null,
		blocked: MANUSCRIPT_BLOCKED_BOUNDARY,
		advisory: true,
		acceptance: false,
		...(input.extra ?? {}),
	};
}

interface BinaryBackupResult {
	readonly backupId: string;
	readonly backupRef: string;
	readonly manifestPath: string;
	readonly createdAt: string;
	readonly files: readonly { readonly path: string; readonly sha256: string; readonly bytes: number }[];
}

function normalizeBackupStamp(clockNow: string, prefix: string): string {
	const timestamp = Date.parse(clockNow);
	const stamp = (Number.isNaN(timestamp) ? "backup" : new Date(timestamp).toISOString())
		.replace(/[^A-Za-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
	return `${prefix}${stamp || "backup"}-${randomBytes(4).toString("hex")}`;
}

function isRestorableBackupPath(relativePath: string): boolean {
	const segments = relativePath.split("/");
	if (segments[0] === "project") {
		if (segments.length < 2) return false;
		if (segments[1] === "backup" || segments[1] === "build") return false;
		return true;
	}
	if (segments[0] === "phases" && segments.length >= 4 && segments[2] === "work") return true;
	return false;
}

export function createBinaryBackup(
	ctx: ManuscriptContext,
	options: {
		readonly action: string;
		readonly files: readonly string[];
		readonly reason?: string;
		readonly backupIdPrefix?: string;
	},
): BinaryBackupResult {
	const createdAt = ctx.clock.now();
	if (typeof createdAt !== "string" || Number.isNaN(Date.parse(createdAt))) {
		throw new WorkflowOperationError("INVALID_INPUT", "clock returned an invalid ISO timestamp");
	}
	const backupId = normalizeBackupStamp(createdAt, options.backupIdPrefix ?? MAIN_BACKUP_PREFIX);
	const backupRef = `project/backup/${backupId}`;
	const manifestPath = `${backupRef}/manifest.json`;
	const files: { path: string; sha256: string; bytes: number }[] = [];
	let totalBytes = 0;
	for (const rawPath of [...new Set(options.files)].sort((a, b) => a.localeCompare(b))) {
		const relativePath = normalizeManuscriptRelativePath(rawPath, "backupPath");
		if (!isRestorableBackupPath(relativePath)) {
			throw new WorkflowOperationError("PATH_DENIED", `path cannot be backed up: ${relativePath}`, {
				path: relativePath,
				reason: "protected_path",
			});
		}
		const resolved = resolveContainedPath(ctx, relativePath, { allowMissing: true, expect: "file" });
		if (!resolved.exists) continue;
		const stats = lstatSync(resolved.absolutePath);
		if (stats.size > TEX_COMPILE_LIMITS.maxPdfBytes) {
			throw new WorkflowOperationError("INVALID_INPUT", `file too large to back up: ${relativePath}`, {
				path: relativePath,
				bytes: stats.size,
			});
		}
		totalBytes += stats.size;
		if (totalBytes > TEX_COMPILE_LIMITS.maxPdfBytes) {
			throw new WorkflowOperationError("INVALID_INPUT", "backup total size exceeds limit");
		}
		const bytes = readFileSync(resolved.absolutePath);
		const sha256 = sha256Hex(bytes);
		const storedPath = `${backupRef}/files/${relativePath}`;
		const target = prepareWriteTarget(ctx, storedPath);
		writeFileAtomic(target.absolutePath, bytes, { mode: 0o600 });
		const readBack = readFileSync(target.absolutePath);
		if (sha256Hex(readBack) !== sha256) {
			throw new WorkflowOperationError("IO_FAILED", `backup readback mismatch: ${relativePath}`, {
				path: relativePath,
			});
		}
		files.push({ path: relativePath, sha256, bytes: stats.size });
	}
	const manifest = {
		schemaVersion: MANUSCRIPT_BACKUP_SCHEMA_VERSION,
		backupId,
		createdAt,
		action: options.action,
		...(options.reason !== undefined ? { reason: options.reason } : {}),
		files,
	};
	const manifestTarget = prepareWriteTarget(ctx, manifestPath);
	writeFileAtomic(manifestTarget.absolutePath, formatJson(manifest), { mode: 0o600 });
	return { backupId, backupRef, manifestPath, createdAt, files };
}

function installDeliverable(
	ctx: ManuscriptContext,
	pdfBytes: Buffer,
): { readonly backup: BinaryBackupResult | null; readonly previous: DeliverableInspection } {
	validateManuscriptTargetPath(ctx, MAIN_PDF_PATH, { allowMainPdf: true });
	const previous = inspectDeliverable(ctx);
	let backup: BinaryBackupResult | null = null;
	if (previous.exists) {
		backup = createBinaryBackup(ctx, {
			action: "compile",
			files: [MAIN_PDF_PATH],
			reason: "pre-compile deliverable backup",
			backupIdPrefix: MAIN_BACKUP_PREFIX,
		});
	}
	const target = prepareWriteTarget(ctx, MAIN_PDF_PATH);
	try {
		writeFileAtomic(target.absolutePath, pdfBytes, { mode: 0o644 });
		const readBack = readFileSync(target.absolutePath);
		if (sha256Hex(readBack) !== sha256Hex(pdfBytes)) {
			throw new WorkflowOperationError("IO_FAILED", "deliverable readback sha256 mismatch", {
				path: MAIN_PDF_PATH,
				expected: `sha256:${sha256Hex(pdfBytes)}`,
				actual: `sha256:${sha256Hex(readBack)}`,
			});
		}
	} catch (error) {
		// Best-effort restore of the old bytes if an interrupted install left a mismatch.
		try {
			if (previous.exists) {
				const oldResolved = resolveContainedPath(ctx, MAIN_PDF_PATH, { allowMissing: false, expect: "file" });
				const oldBytes = readFileSync(oldResolved.absolutePath);
				if (sha256Hex(oldBytes) !== (previous.sha256 ?? "").replace(/^sha256:/, "")) {
					// fall back to backup copy
					if (backup !== null) {
						const stored = resolveContainedPath(ctx, `${backup.backupRef}/files/${MAIN_PDF_PATH}`, {
							allowMissing: false,
							expect: "file",
						});
						writeFileAtomic(oldResolved.absolutePath, readFileSync(stored.absolutePath), { mode: 0o644 });
					}
				}
			} else {
				const resolved = resolveContainedPath(ctx, MAIN_PDF_PATH, { allowMissing: true, expect: "file" });
				if (resolved.exists) unlinkSync(resolved.absolutePath);
			}
		} catch {
			// ignore rollback failure; error below marks external effect unknown
		}
		if (error instanceof WorkflowOperationError) throw error;
		throw new WorkflowOperationError(
			"IO_FAILED",
			`deliverable install failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	return { backup, previous };
}

export function prepareCompile(
	ctx: ManuscriptContext,
	payload: Record<string, unknown>,
	options: CompileOptions,
): PreparedManuscriptOperation {
	const build = () => {
		const plan = buildCompilePlan(ctx, payload, options);
		expectBuildDirSafe(ctx, plan.buildDir);
		const previewDigest = computeDigestOf({
			action: "compile",
			tool: plan.tool,
			engine: plan.engine,
			latexmkrc: plan.latexmkrc,
			latexmkrcPolicy: plan.latexmkrcPolicy,
			latexmkrcInfo: plan.latexmkrcInfo,
			dependencies: plan.dependencies,
			warnings: plan.warnings,
			maxPages: plan.maxPages,
			delivers: plan.delivers,
			targetPath: plan.targetPath,
			targetDir: plan.targetDir,
			targetSha256: plan.targetSha256,
			targetFile: basename(plan.targetPath),
			stem: plan.stem,
			buildDir: plan.buildDir,
			buildDirFromCwd: plan.buildDirFromCwd,
			runId: plan.runId,
			cwd: plan.cwd,
			invocation: plan.invocation,
			baseStateHash: plan.baseStateHash,
		});
		const rcNote =
			plan.latexmkrc !== null ? ` (safe/ignored rc ${plan.latexmkrc}: ${plan.latexmkrcPolicy}, never executed)` : "";
		const summary = plan.delivers
			? `compile ${plan.targetPath} with ${plan.tool}/${plan.engine}${rcNote} from ${plan.targetDir} into ${plan.buildDir} (${plan.stem}.pdf; timeout ${plan.timeoutMs}ms, no shell-escape; ${plan.dependencies.length} dep marker(s)); install ${MAIN_PDF_PATH} after backup; visual verification BLOCKED`
			: `compile ${plan.targetPath} with ${plan.tool}/${plan.engine}${rcNote} from ${plan.targetDir} into ${plan.buildDir} (${plan.stem}.pdf; timeout ${plan.timeoutMs}ms, no shell-escape; ${plan.dependencies.length} dep marker(s)); visual verification BLOCKED`;
		return {
			preview: { previewDigest, baseStateHash: plan.baseStateHash, summary },
			confirmExtra:
				"Compilation executes fixed TeX argv through the host process port with cwd at the target .tex directory (isolated build/<runId>/, latexmk -norc with no -r, no shell-escape). Visual/layout verification remains BLOCKED.",
			plan,
		};
	};
	return makePreparedOperation<CompilePlan>(ctx, "compile", build, async (plan) => {
		ensureDirSafe(ctx, plan.buildDir);
		expectBuildDirSafe(ctx, plan.buildDir);
		clearOwnRunDir(ctx, plan.buildDir);
		const port = options.processPort;
		if (port === undefined || port.disabled === true) {
			throw new WorkflowOperationError("DISABLED", "host process port disappeared/disabled before apply", {
				reason: "process_port_disabled",
			});
		}
		const steps: CompileStep[] = [];
		let primaryRun: ProcessRunResult | null = null;
		let engineRuns = 0;
		let bibRun: ProcessRunResult | null = null;
		let bibTool: string | null = null;
		let bibFailure: {
			reason: string;
			message: string;
			exitCode: number | null;
			tool: string;
			stdout: string;
			stderr: string;
			outcome: "not_committed" | "unknown";
		} | null = null;
		const runtimeWarnings = [...plan.warnings];
		let converged = true;
		let processFailure: {
			code: string;
			message: string;
			details?: Record<string, unknown>;
			outcome: "not_committed" | "unknown";
		} | null = null;
		let engineExitFailure = false;
		const currentProcessFailure = (): {
			code: string;
			message: string;
			details?: Record<string, unknown>;
			outcome: "not_committed" | "unknown";
		} | null => processFailure;
		const currentPrimaryRun = (): ProcessRunResult | null => primaryRun;

		const runEngineStep = async (): Promise<ProcessRunResult | null> => {
			engineRuns += 1;
			const outcome = await runStep({
				port,
				plan,
				binary: plan.tool,
				argv: plan.invocation.argv,
			});
			if (!outcome.ok || outcome.result === undefined) {
				processFailure = outcome.error ?? { code: "IO_FAILED", message: "process port failed", outcome: "unknown" };
				return null;
			}
			const run = outcome.result;
			if (primaryRun === null) primaryRun = run;
			steps.push(stepFromRun(plan.tool, plan.invocation.argv, run));
			if (run.code !== 0) engineExitFailure = true;
			return run;
		};

		const directEngine = plan.tool === "xelatex" || plan.tool === "pdflatex" || plan.tool === "lualatex";
		if (directEngine) {
			let signatureBefore = "";
			converged = false;
			for (let round = 0; round < TEX_COMPILE_LIMITS.maxDirectEngineRuns; round += 1) {
				const run = await runEngineStep();
				if (run === null || processFailure !== null) {
					break;
				}
				if (run.code !== 0) {
					break;
				}
				const signatureAfter = auxSignature(ctx, plan.buildDir, plan.stem);
				const stable = round > 0 && signatureAfter === signatureBefore;
				if (!stable && round === 0) {
					const bib = detectBibRequirement(ctx, plan.buildDir, plan.stem);
					if (bib !== null) {
						bibTool = bib;
						const bibArgs = bib === "bibtex" ? [plan.stem] : [`${plan.stem}.bcf`];
						if (toolEnabled(options.texConfig, bib)) {
							const outcome = await runStep({
								port,
								plan,
								binary: bib,
								argv: bibArgs,
								cwd: plan.buildDirAbsolute,
								env: {
									BIBINPUTS: `${plan.cwd}:${plan.buildDirAbsolute}:`,
									BSTINPUTS: `${plan.cwd}:${plan.buildDirAbsolute}:`,
								},
							});
							if (outcome.ok && outcome.result !== undefined) {
								bibRun = outcome.result;
								steps.push(stepFromRun(bib, bibArgs, outcome.result));
								if (outcome.result.code !== 0) {
									bibFailure = {
										reason: `${bib}_failed`,
										message: `${bib} exited with code ${String(outcome.result.code)}`,
										exitCode: outcome.result.code,
										tool: bib,
										stdout: boundedText(outcome.result.stdout),
										stderr: boundedText(outcome.result.stderr),
										outcome: "unknown",
									};
								} else {
									const diagnostic = bibOutputDiagnostic(
										bib,
										`${outcome.result.stdout}\n${outcome.result.stderr}`,
									);
									if (diagnostic !== null) {
										bibFailure = {
											reason: diagnostic,
											message: `${bib} reported unresolved bibliography input (${diagnostic})`,
											exitCode: outcome.result.code,
											tool: bib,
											stdout: boundedText(outcome.result.stdout),
											stderr: boundedText(outcome.result.stderr),
											outcome: "not_committed",
										};
									}
								}
							} else {
								steps.push({
									tool: bib,
									argv: [bib, ...bibArgs],
									exitCode: null,
									signal: null,
									durationMs: null,
									truncated: false,
									abandoned: true,
								});
								bibFailure = {
									reason: `${bib}_process_failed`,
									message: outcome.error?.message ?? "process port failed during bibliography step",
									exitCode: null,
									tool: bib,
									stdout: "",
									stderr: "",
									outcome: outcome.error?.outcome ?? "unknown",
								};
							}
						} else {
							steps.push({
								tool: bib,
								argv: [bib, ...bibArgs],
								exitCode: null,
								signal: null,
								durationMs: null,
								truncated: false,
								abandoned: true,
							});
							bibFailure = {
								reason: "bib_tool_not_enabled",
								message: `${bib} is required by the document bibliography but is not enabled in tex config`,
								exitCode: null,
								tool: bib,
								stdout: "",
								stderr: "",
								outcome: "not_committed",
							};
						}
						if (bibFailure !== null) break;
					}
				}
				signatureBefore = signatureAfter;
				if (stable) {
					converged = true;
					break;
				}
			}
			if (!converged) runtimeWarnings.push(`aux/log did not converge within ${engineRuns} direct engine run(s)`);
		} else {
			const run = await runEngineStep();
			if (run === null || processFailure !== null || run.code !== 0) engineExitFailure = true;
		}

		const logPath = `${plan.buildDir}/${plan.stem}.log`;
		const log = readLogSummary(ctx, logPath);
		const previousDeliverable = inspectDeliverable(ctx);
		const pdfPath = `${plan.buildDir}/${plan.stem}.pdf`;
		const pdfRaw = readBoundedBytes(ctx, pdfPath, TEX_COMPILE_LIMITS.maxPdfBytes + 1);
		const valid = pdfBytesValid(pdfRaw);

		const failure = currentProcessFailure();
		if (failure !== null) {
			return {
				ok: false as const,
				outcome: failure.outcome,
				error: {
					code: (failure.code as never) || "IO_FAILED",
					message: failure.message,
					details: failureDetails({
						plan,
						reason: "process_port_failed",
						message: failure.message,
						steps,
						primaryRun,
						log,
						previousDeliverable,
						extra: { ...(failure.details ?? {}), steps, engineRuns, bibTool, warnings: runtimeWarnings },
					}),
				},
			};
		}
		if (engineExitFailure) {
			const exitCode = currentPrimaryRun()?.code ?? null;
			return {
				ok: false as const,
				outcome: "unknown",
				error: {
					code: "IO_FAILED",
					message: `TeX ${plan.tool} exited with disallowed code ${String(exitCode)}`,
					details: failureDetails({
						plan,
						reason: "process_failed",
						message: `TeX ${plan.tool} exited with code ${String(exitCode)}`,
						steps,
						primaryRun,
						log,
						previousDeliverable,
						extra: { engineRuns, bibTool, bibExitCode: bibRun?.code ?? null, warnings: runtimeWarnings },
					}),
				},
			};
		}
		if (bibFailure !== null) {
			return {
				ok: false as const,
				outcome: bibFailure.outcome,
				error: {
					code: "IO_FAILED",
					message: `bibliography step failed (${bibFailure.reason}): ${bibFailure.message}`,
					details: failureDetails({
						plan,
						reason: bibFailure.reason,
						message: bibFailure.message,
						steps,
						primaryRun,
						log,
						previousDeliverable,
						extra: {
							engineRuns,
							bibTool: bibFailure.tool,
							bibExitCode: bibFailure.exitCode,
							bibStdout: bibFailure.stdout,
							bibStderr: bibFailure.stderr,
							bibReason: bibFailure.reason,
							warnings: runtimeWarnings,
						},
					}),
				},
			};
		}
		if (!valid.ok) {
			return {
				ok: false as const,
				outcome: "unknown",
				error: {
					code: "IO_FAILED",
					message: `TeX compile did not produce a valid PDF (${valid.reason})`,
					details: failureDetails({
						plan,
						reason: valid.reason ?? "no_pdf",
						message: `TeX compile did not produce a valid PDF (${valid.reason})`,
						steps,
						primaryRun,
						log,
						previousDeliverable,
						extra: { engineRuns, bibTool, bibExitCode: bibRun?.code ?? null, warnings: runtimeWarnings },
					}),
				},
			};
		}
		if (log.exists) {
			const logHardFailure =
				log.counts.fatalErrors > 0
					? { reason: "fatal_log_errors", message: `TeX log contains ${log.counts.fatalErrors} fatal error(s)` }
					: log.counts.undefinedCitations > 0 || log.counts.undefinedReferences > 0
						? {
								reason: "unresolved_references",
								message: `TeX log reports unresolved citations/references (citations=${log.counts.undefinedCitations}, references=${log.counts.undefinedReferences})`,
							}
						: null;
			if (logHardFailure !== null) {
				return {
					ok: false as const,
					outcome: "unknown",
					error: {
						code: "IO_FAILED",
						message: logHardFailure.message,
						details: failureDetails({
							plan,
							reason: logHardFailure.reason,
							message: logHardFailure.message,
							steps,
							primaryRun,
							log,
							previousDeliverable,
							extra: {
								engineRuns,
								bibTool,
								bibExitCode: bibRun?.code ?? null,
								warnings: runtimeWarnings,
								undefinedCitations: log.undefinedCitations,
								undefinedReferences: log.undefinedReferences,
							},
						}),
					},
				};
			}
		}
		const pdfBytes = pdfRaw as Buffer;
		const pdfSha256 = `sha256:${sha256Hex(pdfBytes)}`;

		// Optional pdftotext check: never claims visual verification and never fails compilation.
		let textCheck: PdfTextCheck;
		if (payload.textCheck === false) {
			textCheck = skippedTextCheck("text_check_disabled");
		} else if (!toolEnabled(options.texConfig, "pdftotext")) {
			textCheck = skippedTextCheck("tool_not_enabled");
		} else if (payload.tool === "pdftotext" || !(TEX_COMPILE_TOOLS as readonly string[]).includes(plan.tool)) {
			textCheck = skippedTextCheck("not_applicable");
		} else {
			const pdfPathFromCwd = `${plan.buildDirFromCwd}/${plan.stem}.pdf`;
			const textArgs = ["-enc", "UTF-8", pdfPathFromCwd, "-"];
			const outcome = await runStep({ port, plan, binary: "pdftotext", argv: textArgs });
			if (outcome.ok && outcome.result !== undefined) {
				steps.push({
					tool: "pdftotext",
					argv: ["pdftotext", ...textArgs],
					exitCode: outcome.result.code,
					signal: outcome.result.signal,
					durationMs: outcome.result.durationMs,
					truncated: outcome.result.truncated,
					abandoned: outcome.result.code !== 0,
				});
				textCheck = buildPdfTextCheck(outcome.result, null);
			} else {
				steps.push({
					tool: "pdftotext",
					argv: ["pdftotext", ...textArgs],
					exitCode: null,
					signal: null,
					durationMs: null,
					truncated: false,
					abandoned: true,
				});
				textCheck = buildPdfTextCheck(null, outcome.error?.message ?? "pdftotext_port_failed");
			}
		}
		if (plan.maxPages !== null) {
			const checkFailed =
				!textCheck.ok || textCheck.pages === null
					? {
							reason: "page_count_unavailable",
							message: `maxPages=${plan.maxPages} requires a verified page count, but pdftotext did not provide one (${textCheck.reason ?? textCheck.status})`,
						}
					: textCheck.pages > plan.maxPages
						? {
								reason: "max_pages_exceeded",
								message: `PDF page count ${textCheck.pages} exceeds maxPages=${plan.maxPages}`,
							}
						: null;
			if (checkFailed !== null) {
				return {
					ok: false as const,
					outcome: "unknown",
					error: {
						code: "IO_FAILED",
						message: checkFailed.message,
						details: failureDetails({
							plan,
							reason: checkFailed.reason,
							message: checkFailed.message,
							steps,
							primaryRun,
							log,
							previousDeliverable,
							extra: {
								pdfProduced: true,
								pdfPath,
								pdfSha256,
								pdfBytes: pdfBytes.length,
								textCheck,
								pageCount: textCheck.pages,
								maxPages: plan.maxPages,
								engineRuns,
								bibTool,
								bibExitCode: bibRun?.code ?? null,
								warnings: runtimeWarnings,
							},
						}),
					},
				};
			}
		}

		let delivered = false;
		let deliverablePath: string | null = null;
		let deliverableSha256: string | null = null;
		let deliverableBytes: number | null = null;
		let readBackOk: boolean | null = null;
		let backup: BinaryBackupResult | null = null;
		let finalPrevious = previousDeliverable;
		if (plan.delivers) {
			try {
				const installed = installDeliverable(ctx, pdfBytes);
				backup = installed.backup;
				finalPrevious = installed.previous;
				delivered = true;
				deliverablePath = MAIN_PDF_PATH;
				deliverableSha256 = pdfSha256;
				deliverableBytes = pdfBytes.length;
				readBackOk = true;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return {
					ok: false as const,
					outcome: "unknown",
					error: {
						code: error instanceof WorkflowOperationError ? error.code : "IO_FAILED",
						message: `deliverable install failed: ${message}`,
						details: failureDetails({
							plan,
							reason: "deliverable_install_failed",
							message: `deliverable install failed: ${message}`,
							steps,
							primaryRun,
							log,
							previousDeliverable: finalPrevious,
							extra: {
								pdfProduced: true,
								pdfPath,
								pdfSha256,
								pdfBytes: pdfBytes.length,
								textCheck,
								engineRuns,
								bibTool,
								bibExitCode: bibRun?.code ?? null,
								warnings: runtimeWarnings,
							},
						}),
					},
				};
			}
		}

		const run = currentPrimaryRun() as ProcessRunResult;
		return {
			ok: true as const,
			outcome: "committed" as const,
			data: {
				changed: true,
				tool: plan.tool,
				engine: plan.engine,
				latexmkrc: plan.latexmkrc,
				latexmkrcPolicy: plan.latexmkrcPolicy,
				latexmkrcInfo: plan.latexmkrcInfo,
				dependencies: plan.dependencies,
				warnings: runtimeWarnings,
				maxPages: plan.maxPages,
				binary: plan.tool,
				argv: plan.argv,
				args: plan.invocation.argv,
				cwd: ".",
				targetDir: plan.targetDir,
				targetPath: plan.targetPath,
				targetSha256: plan.targetSha256,
				buildDir: plan.buildDir,
				buildDirFromCwd: plan.buildDirFromCwd,
				runId: plan.runId,
				stem: plan.stem,
				timeoutMs: plan.timeoutMs,
				maxOutputBytes: plan.maxOutputBytes,
				exitCode: run.code,
				signal: run.signal,
				stdout: boundedText(run.stdout),
				stderr: boundedText(run.stderr),
				truncated: run.truncated,
				durationMs: run.durationMs,
				engineRuns,
				auxConverged: converged,
				bibTool,
				bibExitCode: bibRun?.code ?? null,
				steps,
				pdfProduced: true,
				pdfPath,
				pdfSha256,
				pdfBytes: pdfBytes.length,
				pdf: { path: pdfPath, sha256: pdfSha256, bytes: pdfBytes.length, magic: "%PDF-", valid: true },
				logPath,
				log,
				textCheck,
				pdfText: textCheck,
				pageCount: textCheck.pages,
				hasTextLayer: textCheck.ok ? textCheck.hasTextLayer : null,
				delivered,
				deliverablePath,
				deliverableSha256,
				deliverableBytes,
				readBackOk,
				previousDeliverable: finalPrevious,
				...(backup !== null
					? {
							backupId: backup.backupId,
							backupRef: backup.backupRef,
							manifestPath: backup.manifestPath,
						}
					: {}),
				compileStatus: "completed" as const,
				visualStatus: "BLOCKED" as const,
				liveStatus: "BLOCKED" as const,
				blocked: MANUSCRIPT_BLOCKED_BOUNDARY,
				externalEffect: true,
				advisory: true as const,
				acceptance: false as const,
			},
		};
	});
}

// Render is separate from compilation: it also accepts existing PDFs.
export function prepareRender(
	ctx: ManuscriptContext,
	payload: Record<string, unknown>,
	options: CompileOptions,
): PreparedManuscriptOperation {
	const port = options.processPort;
	const tools = options.texConfig.tools;
	if (!options.texConfig.enabled || !port || port.disabled || (tools?.length && !tools.includes("pdftoppm")))
		throw new WorkflowOperationError("DISABLED", "Enable the pdftoppm TeX tool to render pages");
	const path = normalizeManuscriptRelativePath(payload.path ?? MAIN_PDF_PATH);
	const first = payload.firstPage ?? 1;
	const last = payload.lastPage;
	if (
		typeof first !== "number" ||
		!Number.isSafeInteger(first) ||
		first < 1 ||
		(last !== undefined && (typeof last !== "number" || !Number.isSafeInteger(last) || last < first))
	)
		throw new WorkflowOperationError("INVALID_INPUT", "Invalid inclusive page range");
	const digest = () => {
		const bytes = readBoundedBytes(ctx, path, TEX_COMPILE_LIMITS.maxPdfBytes);
		if (!path.toLowerCase().endsWith(".pdf") || !bytes || bytes.subarray(0, 5).toString() !== "%PDF-")
			throw new WorkflowOperationError("INVALID_INPUT", "Expected a readable PDF");
		return sha256Hex(bytes);
	};
	return makePreparedOperation(
		ctx,
		"render",
		() => {
			const plan = { path, first, last, sha256: digest() };
			return {
				plan,
				preview: {
					baseStateHash: plan.sha256,
					previewDigest: computeDigestOf(plan),
					summary:
						"Render " +
						path +
						" pages " +
						first +
						"–" +
						(last ?? "end") +
						" at 110 dpi for inspection; this does not certify layout.",
				},
			};
		},
		async (plan) => {
			const dir = "build/pdf-review/" + randomBytes(12).toString("hex");
			const { absolutePath } = ensureDirSafe(ctx, dir);
			const run = await runHostProcess(
				port,
				{
					binary: "pdftoppm",
					argv: [
						"-png",
						"-r",
						"110",
						"-f",
						String(first),
						...(last === undefined ? [] : ["-l", String(last)]),
						"./" + path,
						dir + "/page",
					],
					cwd: ctx.projectRoot,
					env: {},
					timeoutMs: 120000,
					maxOutputBytes: 65536,
				},
				{ connector: "tex", stage: "render", sideEffect: true },
			);
			if (!run.ok) return run;
			if (digest() !== plan.sha256) throw new WorkflowOperationError("CONFLICT", "PDF changed while rendering");
			const pages = readdirSync(absolutePath)
				.filter((name) => /^page-\d+\.png$/.test(name))
				.map((name) => {
					const file = dir + "/" + name;
					const bytes = readBoundedBytes(ctx, file, 32 * 1024 * 1024);
					if (!bytes || bytes.readUInt32BE(0) !== 0x89504e47)
						throw new WorkflowOperationError("IO_FAILED", "Invalid page image");
					return { page: Number(name.slice(5, -4)), path: file, sha256: sha256Hex(bytes) };
				})
				.sort((a, b) => a.page - b.page);
			if (!pages.length || pages.some((page, i) => page.page !== first + i))
				throw new WorkflowOperationError("IO_FAILED", "PDF rendering incomplete");
			const data = {
				pdf: path,
				sha256: plan.sha256,
				pages,
				dpi: 110,
				requested: { first, last: last ?? null },
				missingPages:
					last !== undefined && pages.at(-1)!.page < last ? [{ first: pages.at(-1)!.page + 1, last }] : [],
				coverage: last !== undefined && pages.at(-1)!.page < last ? "partial" : "rendered",
				visualStatus: "unchecked",
				checkedPages: [],
				manifest: dir + "/pages.json",
			};
			writeFileAtomic(join(absolutePath, "pages.json"), formatJson(data), { mode: 0o600 });
			return { ok: true, outcome: "committed", data };
		},
	);
}
