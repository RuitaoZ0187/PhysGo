// Formal per-phase Discuss records (W01):
// phases/<phaseId>-<slug>/<phaseId>-<MM>-DISCUSS.md
// Discuss numbering is independent from PLAN numbering and never reuses old numbers.

import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { WorkflowOperationError } from "../contracts/ports.ts";
import { type Dirent, lstatSync, readdirSync, readFileSync } from "../files.ts";
import { findPhaseDirectory } from "../phase/index.ts";
import { resolvePathInsideRoot, resolveStoragePaths } from "../storage/index.ts";

export const FORMAL_DISCUSSION_STATUSES = [
	"open",
	"decided",
	"deferred",
	"superseded",
	"reopened",
	"rejected",
] as const;

export type FormalDiscussionStatus = (typeof FORMAL_DISCUSSION_STATUSES)[number];

export interface FormalDiscussionEntry {
	readonly at: string;
	readonly actor: string;
	readonly status?: FormalDiscussionStatus;
	readonly summary: string;
	readonly body: string;
	readonly refs: readonly string[];
}

export interface FormalDiscussionDocument {
	readonly id: string;
	readonly phaseId: string;
	readonly sequence: number;
	readonly title: string;
	readonly status: FormalDiscussionStatus;
	readonly summary: string;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly refs: readonly string[];
	readonly entries: readonly FormalDiscussionEntry[];
	readonly path: string;
	readonly content: string;
}

const MAX_TITLE = 160;
const MAX_SUMMARY = 800;
const MAX_REF = 500;
const MAX_REFS = 32;
const MAX_ACTOR = 120;
const MAX_BODY = 20_000;

const PHASE_ID_PATTERN = /^(?:0[0-9]|[1-9][0-9])(?:\.[1-9][0-9]*)?$/;

// <phaseId>-<MM>, sequence 01..99.
const FORMAL_DISCUSSION_ID_PATTERN = /^((?:0[0-9]|[1-9][0-9])(?:\.[1-9][0-9]*)?)-(0[1-9]|[1-9][0-9])$/;

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2}))?$/;

const FORBIDDEN_SINGLE_LINE = /[\u0000-\u001f\u007f]/;

function invalid(message: string): WorkflowOperationError {
	return new WorkflowOperationError("INVALID_INPUT", message);
}

function charLength(value: string): number {
	return Array.from(value).length;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function validatePhaseId(phaseId: string): void {
	if (typeof phaseId !== "string" || !PHASE_ID_PATTERN.test(phaseId)) {
		throw invalid(`invalid phaseId: ${String(phaseId)}`);
	}
}

function validateSequence(sequence: number): void {
	if (typeof sequence !== "number" || !Number.isInteger(sequence) || sequence < 1 || sequence > 99) {
		throw invalid(`formal discussion sequence must be an integer between 1 and 99: ${String(sequence)}`);
	}
}

function sequenceSuffix(sequence: number): string {
	validateSequence(sequence);
	return String(sequence).padStart(2, "0");
}

function normalizePhaseDirRelative(value: string): string {
	if (typeof value !== "string" || value.length === 0 || value.includes("\u0000") || value.includes("\\")) {
		throw invalid("phaseDirRelative must be a safe project-relative path");
	}
	const trimmed = value.replace(/\/+$/, "");
	if (trimmed.length === 0 || trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed)) {
		throw invalid("phaseDirRelative must be a safe project-relative path");
	}
	const segments = trimmed.split("/");
	for (const segment of segments) {
		if (segment.length === 0 || segment === "." || segment === ".." || /[\u0000-\u001f\u007f]/.test(segment)) {
			throw invalid("phaseDirRelative must be a safe project-relative path");
		}
	}
	return segments.join("/");
}

function normalizeSingleLine(value: unknown, label: string, maxChars: number): string {
	if (typeof value !== "string") throw invalid(`${label} must be a string`);
	if (FORBIDDEN_SINGLE_LINE.test(value)) throw invalid(`${label} must be a single line without control characters`);
	const trimmed = value.trim();
	if (trimmed.length === 0) throw invalid(`${label} must be non-empty`);
	if (charLength(trimmed) > maxChars) throw invalid(`${label} exceeds ${maxChars} characters`);
	return trimmed;
}

function normalizeStatus(value: unknown, label: string): FormalDiscussionStatus {
	if (typeof value !== "string" || !(FORMAL_DISCUSSION_STATUSES as readonly string[]).includes(value)) {
		throw invalid(`${label} must be one of ${FORMAL_DISCUSSION_STATUSES.join(", ")}`);
	}
	return value as FormalDiscussionStatus;
}

function normalizeIsoDate(value: unknown, label: string): string {
	if (typeof value !== "string") throw invalid(`${label} must be a string`);
	if (FORBIDDEN_SINGLE_LINE.test(value)) throw invalid(`${label} must be a single-line ISO date`);
	const trimmed = value.trim();
	if (!ISO_DATE_PATTERN.test(trimmed) || Number.isNaN(Date.parse(trimmed))) {
		throw invalid(`${label} must be an ISO date`);
	}
	return trimmed;
}

function encodeRefList(refs: readonly string[]): string {
	return refs.map((ref) => (/[",\r\n]/.test(ref) ? JSON.stringify(ref) : ref)).join(", ");
}

function decodeRefList(text: string): string[] {
	const values: string[] = [];
	let current = "";
	let quoted = false;
	let escaped = false;
	for (const char of text) {
		if (escaped) {
			current += char;
			escaped = false;
			continue;
		}
		if (quoted && char === "\\") {
			current += char;
			escaped = true;
			continue;
		}
		if (char === '"') {
			current += char;
			quoted = !quoted;
			continue;
		}
		if (char === "," && !quoted) {
			values.push(current);
			current = "";
			continue;
		}
		current += char;
	}
	values.push(current);
	return values.map((item) => {
		const trimmed = item.trim();
		if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
			try {
				const parsed = JSON.parse(trimmed);
				return typeof parsed === "string" ? parsed : trimmed;
			} catch {
				return trimmed;
			}
		}
		return trimmed;
	});
}

function normalizeRefs(value: unknown, label: string): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw invalid(`${label} must be an array`);
	const refs: string[] = [];
	const seen = new Set<string>();
	for (const item of value) {
		if (typeof item !== "string") throw invalid(`${label} entries must be strings`);
		if (/[\r\n\u0000]/.test(item)) throw invalid(`${label} entries must not contain newlines or NUL`);
		const ref = item.trim();
		if (ref.length === 0) continue;
		if (charLength(ref) > MAX_REF) throw invalid(`${label} entry exceeds ${MAX_REF} characters`);
		if (seen.has(ref)) continue;
		seen.add(ref);
		refs.push(ref);
	}
	if (refs.length > MAX_REFS) throw invalid(`${label} exceeds ${MAX_REFS} entries`);
	return refs;
}

function normalizeEntry(
	entry: FormalDiscussionEntry,
	fallbackStatus: FormalDiscussionStatus,
	index: number,
): FormalDiscussionEntry {
	if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
		throw invalid(`entry ${index} must be an object`);
	}
	const at = normalizeIsoDate(entry.at, `entry ${index} at`);
	const actor = normalizeSingleLine(entry.actor, `entry ${index} actor`, MAX_ACTOR);
	if (actor.includes("·")) throw invalid(`entry ${index} actor must not contain the delimiter ·`);
	const status = entry.status === undefined ? fallbackStatus : normalizeStatus(entry.status, `entry ${index} status`);
	const summary = normalizeSingleLine(entry.summary, `entry ${index} summary`, MAX_SUMMARY);
	if (typeof entry.body !== "string") throw invalid(`entry ${index} body must be a string`);
	if (entry.body.includes("\u0000")) throw invalid(`entry ${index} body must not contain NUL`);
	const body = entry.body.trim();
	if (charLength(body) > MAX_BODY) throw invalid(`entry ${index} body exceeds ${MAX_BODY} characters`);
	const refs = normalizeRefs(entry.refs, `entry ${index} refs`);
	return { at, actor, status, summary, body, refs };
}

export function formalDiscussionSequencePath(phaseDirRelative: string, phaseId: string, sequence: number): string {
	const directory = normalizePhaseDirRelative(phaseDirRelative);
	validatePhaseId(phaseId);
	const suffix = sequenceSuffix(sequence);
	return `${directory}/${phaseId}-${suffix}-DISCUSS.md`;
}

export function renderFormalDiscussion(input: {
	id?: string;
	phaseId: string;
	sequence: number;
	title: string;
	status: FormalDiscussionStatus;
	summary: string;
	createdAt: string;
	updatedAt: string;
	refs?: readonly string[];
	entries: readonly FormalDiscussionEntry[];
}): string {
	if (input === null || typeof input !== "object") throw invalid("discussion input must be an object");
	validatePhaseId(input.phaseId);
	validateSequence(input.sequence);
	const derivedId = `${input.phaseId}-${sequenceSuffix(input.sequence)}`;
	let id = derivedId;
	if (input.id !== undefined) {
		if (typeof input.id !== "string" || !FORMAL_DISCUSSION_ID_PATTERN.test(input.id)) {
			throw invalid(`invalid formal discussion id: ${String(input.id)}`);
		}
		if (input.id !== derivedId) {
			throw invalid(`id ${input.id} does not match phase ${input.phaseId} sequence ${input.sequence}`);
		}
		id = input.id;
	}
	const title = normalizeSingleLine(input.title, "title", MAX_TITLE);
	const status = normalizeStatus(input.status, "status");
	const summary = normalizeSingleLine(input.summary, "summary", MAX_SUMMARY);
	const createdAt = normalizeIsoDate(input.createdAt, "createdAt");
	const updatedAt = normalizeIsoDate(input.updatedAt, "updatedAt");
	const refs = normalizeRefs(input.refs, "refs");
	if (!Array.isArray(input.entries)) throw invalid("entries must be an array");
	const entries = input.entries.map((entry, index) => normalizeEntry(entry, status, index));

	const lines: string[] = [
		`# Discuss ${id} · ${title}`,
		`> phase: ${input.phaseId}`,
		`> status: ${status}`,
		`> summary: ${summary}`,
		`> created: ${createdAt}`,
		`> updated: ${updatedAt}`,
	];
	if (refs.length > 0) lines.push(`> refs: ${encodeRefList(refs)}`);
	lines.push("", "## Entries");
	for (const entry of entries) {
		lines.push("", `### ${entry.at} · ${entry.actor} · ${entry.status}`, `Summary: ${entry.summary}`);
		if (entry.refs.length > 0) lines.push(`- refs: ${encodeRefList(entry.refs)}`);
		for (const bodyLine of entry.body.length > 0 ? entry.body.split("\n") : []) {
			lines.push(`| ${bodyLine}`);
		}
	}
	return `${lines.join("\n")}\n`;
}

function parseEntries(lines: readonly string[], start: number): FormalDiscussionEntry[] {
	const entries: FormalDiscussionEntry[] = [];
	let index = start;
	while (index < lines.length) {
		while (index < lines.length && lines[index].trim().length === 0) index += 1;
		if (index >= lines.length) break;
		const line = lines[index];
		if (!line.startsWith("### ")) {
			throw invalid(`unexpected content in Entries section: ${line.slice(0, 100)}`);
		}
		const parts = line.slice(4).split(" · ");
		if (parts.length !== 3) throw invalid(`malformed entry header: ${line.slice(0, 100)}`);
		const at = normalizeIsoDate(parts[0], "entry at");
		const actor = normalizeSingleLine(parts[1], "entry actor", MAX_ACTOR);
		if (actor.includes("·")) throw invalid("entry actor must not contain the delimiter ·");
		const status = normalizeStatus(parts[2].trim(), "entry status");
		index += 1;
		if (index >= lines.length) throw invalid(`entry ${at} is missing Summary`);
		const summaryMatch = /^Summary: (.*)$/.exec(lines[index]);
		if (!summaryMatch) throw invalid(`entry ${at} is missing Summary line`);
		const summary = normalizeSingleLine(summaryMatch[1], "entry summary", MAX_SUMMARY);
		index += 1;
		let refs: string[] = [];
		if (index < lines.length) {
			const refsMatch = /^- refs: (.*)$/.exec(lines[index]);
			if (refsMatch) {
				refs = normalizeRefs(decodeRefList(refsMatch[1]), "entry refs");
				if (refs.length === 0) throw invalid(`entry ${at} has an empty refs line`);
				index += 1;
			}
		}
		const bodyLines: string[] = [];
		while (index < lines.length && !lines[index].startsWith("### ")) {
			const bodyLine = lines[index]!;
			if (bodyLine === "") {
				index += 1;
				continue;
			}
			if (!bodyLine.startsWith("| ") && bodyLine !== "|") {
				throw invalid(`malformed entry body line: ${bodyLine.slice(0, 100)}`);
			}
			bodyLines.push(bodyLine === "|" ? "" : bodyLine.slice(2));
			index += 1;
		}
		const body = bodyLines.join("\n").trim();
		if (charLength(body) > MAX_BODY) throw invalid(`entry ${at} body exceeds ${MAX_BODY} characters`);
		entries.push({ at, actor, status, summary, body, refs });
	}
	return entries;
}

function parseFormalDiscussionUnsafe(
	content: string,
	options: { id?: string; path?: string },
): FormalDiscussionDocument {
	if (typeof content !== "string") throw invalid("content must be a string");
	if (content.includes("\u0000")) throw invalid("content must not contain NUL");
	const lines = content.split(/\r?\n/);
	const titleMatch = /^# Discuss ([^\s·]+) · (.+)$/.exec(lines[0] ?? "");
	if (!titleMatch) throw invalid("missing or malformed Discuss title header");
	const headerId = titleMatch[1];
	const idMatch = FORMAL_DISCUSSION_ID_PATTERN.exec(headerId);
	if (!idMatch) throw invalid(`invalid Discuss id: ${headerId}`);
	const phaseId = idMatch[1];
	const sequence = Number(idMatch[2]);
	const title = normalizeSingleLine(titleMatch[2], "title", MAX_TITLE);
	if (options.id !== undefined) {
		if (typeof options.id !== "string" || !FORMAL_DISCUSSION_ID_PATTERN.test(options.id)) {
			throw invalid(`invalid expected id: ${String(options.id)}`);
		}
		if (options.id !== headerId) {
			throw invalid(`Discuss id mismatch: expected ${options.id}, found ${headerId}`);
		}
	}

	const meta = new Map<string, string>();
	let index = 1;
	while (index < lines.length && lines[index].startsWith(">")) {
		const line = lines[index];
		const match = /^> ([a-z]+): (.*)$/.exec(line);
		if (!match) throw invalid(`malformed header line: ${line.slice(0, 100)}`);
		const key = match[1];
		const value = match[2];
		if (!["phase", "status", "summary", "created", "updated", "refs"].includes(key)) {
			throw invalid(`unknown header key: ${key}`);
		}
		if (meta.has(key)) throw invalid(`duplicate header: ${key}`);
		meta.set(key, value);
		index += 1;
	}
	for (const required of ["phase", "status", "summary", "created", "updated"]) {
		if (!meta.has(required)) throw invalid(`missing header: ${required}`);
	}
	const metaPhase = meta.get("phase")!.trim();
	if (metaPhase !== phaseId) throw invalid(`header phase ${metaPhase} does not match id phase ${phaseId}`);
	const status = normalizeStatus(meta.get("status")!.trim(), "status");
	const summary = normalizeSingleLine(meta.get("summary")!, "summary", MAX_SUMMARY);
	const createdAt = normalizeIsoDate(meta.get("created"), "created");
	const updatedAt = normalizeIsoDate(meta.get("updated"), "updated");
	const refs = meta.has("refs") ? normalizeRefs(decodeRefList(meta.get("refs")!), "refs") : [];
	if (meta.has("refs") && refs.length === 0) throw invalid("refs header must not be empty");

	while (index < lines.length && lines[index].trim().length === 0) index += 1;
	if (index >= lines.length || lines[index] !== "## Entries") throw invalid('missing "## Entries" section');
	index += 1;
	const entries = parseEntries(lines, index);

	let path = "";
	if (options.path !== undefined) {
		if (typeof options.path !== "string") throw invalid("path option must be a string");
		if (options.path.includes("\u0000")) throw invalid("path option must not contain NUL");
		path = options.path;
		if (path.length > 0 && basename(path) !== `${headerId}-DISCUSS.md`) {
			throw invalid(`Discuss path does not match id ${headerId}: ${path}`);
		}
	}

	return {
		id: headerId,
		phaseId,
		sequence,
		title,
		status,
		summary,
		createdAt,
		updatedAt,
		refs,
		entries,
		path,
		content,
	};
}

export function parseFormalDiscussion(
	content: string,
	options: { id?: string; path?: string } = {},
): { ok: true; document: FormalDiscussionDocument } | { ok: false; error: string } {
	try {
		return { ok: true, document: parseFormalDiscussionUnsafe(content, options) };
	} catch (error) {
		return { ok: false, error: errorMessage(error) };
	}
}

interface ResolvedFormalPhaseDir {
	readonly relativePath: string;
	readonly absolutePath: string;
}

function resolveFormalPhaseDir(
	projectRoot: string,
	phaseId: string,
	phaseDirRelative?: string,
): ResolvedFormalPhaseDir {
	validatePhaseId(phaseId);
	const paths = resolveStoragePaths(projectRoot);
	let relativePath: string;
	if (phaseDirRelative !== undefined) {
		relativePath = normalizePhaseDirRelative(phaseDirRelative);
	} else {
		const found = findPhaseDirectory(paths, phaseId);
		if (!found) throw new WorkflowOperationError("NOT_FOUND", `phase directory not found for phase ${phaseId}`);
		relativePath = found.relativePath;
	}
	const resolved = resolvePathInsideRoot(paths.projectRoot, relativePath, { allowMissing: false });
	const stat = lstatSync(resolved.absolutePath);
	if (stat.isSymbolicLink() || !stat.isDirectory()) {
		throw new WorkflowOperationError("PATH_DENIED", `phase path is not a real directory: ${relativePath}`);
	}
	return { relativePath, absolutePath: resolved.absolutePath };
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function formalDiscussFileNamePattern(phaseId: string): RegExp {
	return new RegExp(`^${escapeRegExp(phaseId)}-(0[1-9]|[1-9][0-9])-DISCUSS\\.md$`);
}

function sequenceFromDiscussName(phaseId: string, name: string): number | null {
	const match = formalDiscussFileNamePattern(phaseId).exec(name);
	return match ? Number(match[1]) : null;
}

function sequenceFromExtraPath(projectRoot: string, phaseId: string, value: string): number | null {
	if (typeof value !== "string" || value.length === 0 || value.includes("\u0000") || value.includes("\\")) {
		throw invalid("extraPaths entries must be safe non-empty paths");
	}
	const root = resolve(projectRoot);
	const trimmed = value.replace(/\/+$/, "");
	if (isAbsolute(value)) {
		const absolute = resolve(value);
		const rel = relative(root, absolute);
		if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
			throw new WorkflowOperationError("PATH_DENIED", `extra path must stay inside the project: ${value}`);
		}
	} else {
		const segments = trimmed.split("/");
		if (segments.some((segment) => segment === "..")) {
			throw new WorkflowOperationError("PATH_DENIED", `extra path must not traverse: ${value}`);
		}
		const absolute = resolve(root, ...segments);
		const rel = relative(root, absolute);
		if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
			throw new WorkflowOperationError("PATH_DENIED", `extra path must stay inside the project: ${value}`);
		}
	}
	const name = basename(trimmed);
	if (name.length === 0) return null;
	return sequenceFromDiscussName(phaseId, name);
}

export function nextFormalDiscussionId(
	projectRoot: string,
	phaseId: string,
	phaseDirRelative?: string,
	extraPaths?: readonly string[],
): { id: string; sequence: number; path: string } {
	const phaseDir = resolveFormalPhaseDir(projectRoot, phaseId, phaseDirRelative);
	if (extraPaths !== undefined && !Array.isArray(extraPaths)) {
		throw invalid("extraPaths must be an array");
	}
	const entries = readdirSync(phaseDir.absolutePath, { withFileTypes: true });
	const pattern = formalDiscussFileNamePattern(phaseId);
	let max = 0;
	for (const entry of entries) {
		if (!pattern.test(entry.name)) continue;
		if (entry.isSymbolicLink() || !entry.isFile()) continue;
		max = Math.max(max, sequenceFromDiscussName(phaseId, entry.name) ?? 0);
	}
	for (const extra of extraPaths ?? []) {
		const sequence = sequenceFromExtraPath(projectRoot, phaseId, extra);
		if (sequence !== null) max = Math.max(max, sequence);
	}
	if (max >= 99) throw invalid(`formal discussion sequence for phase ${phaseId} exceeds 99`);
	const sequence = max + 1;
	validateSequence(sequence);
	const id = `${phaseId}-${sequenceSuffix(sequence)}`;
	const path = formalDiscussionSequencePath(phaseDir.relativePath, phaseId, sequence);
	return { id, sequence, path };
}

export function listFormalDiscussions(
	projectRoot: string,
	phaseId: string,
	phaseDirRelative?: string,
): { documents: FormalDiscussionDocument[]; warnings: string[] } {
	const warnings: string[] = [];
	let phaseDir: ResolvedFormalPhaseDir;
	try {
		phaseDir = resolveFormalPhaseDir(projectRoot, phaseId, phaseDirRelative);
	} catch (error) {
		warnings.push(errorMessage(error));
		return { documents: [], warnings };
	}
	let entries: Dirent[];
	try {
		entries = readdirSync(phaseDir.absolutePath, { withFileTypes: true });
	} catch (error) {
		warnings.push(`${phaseDir.relativePath}: ${errorMessage(error)}`);
		return { documents: [], warnings };
	}
	const pattern = formalDiscussFileNamePattern(phaseId);
	const documents: FormalDiscussionDocument[] = [];
	for (const entry of entries) {
		if (!pattern.test(entry.name)) {
			if (/^\d{2}(?:\.\d+)?-\d{2}-discuss\.md$/i.test(entry.name) && entry.name !== entry.name.toUpperCase()) {
				warnings.push(
					`${phaseDir.relativePath}/${entry.name}: formal discussion filename must use uppercase <phaseId>-<MM>-DISCUSS.md`,
				);
			}
			continue;
		}
		const relativePath = `${phaseDir.relativePath}/${entry.name}`;
		if (entry.isSymbolicLink()) {
			warnings.push(`${relativePath}: symbolic links are not allowed`);
			continue;
		}
		if (!entry.isFile()) {
			warnings.push(`${relativePath}: not a regular file`);
			continue;
		}
		let content: string;
		try {
			content = readFileSync(join(phaseDir.absolutePath, entry.name), "utf8");
		} catch (error) {
			warnings.push(`${relativePath}: ${errorMessage(error)}`);
			continue;
		}
		const parsed = parseFormalDiscussion(content, { path: relativePath });
		if (!parsed.ok) {
			warnings.push(`${relativePath}: ${parsed.error}`);
			continue;
		}
		documents.push(parsed.document);
	}
	documents.sort((a, b) => a.sequence - b.sequence || a.id.localeCompare(b.id));
	return { documents, warnings };
}

export function appendFormalDiscussionEntry(
	existing: FormalDiscussionDocument,
	entry: FormalDiscussionEntry,
	options: { status?: FormalDiscussionStatus; summary?: string } = {},
): FormalDiscussionDocument {
	if (existing === null || typeof existing !== "object") throw invalid("existing document must be an object");
	if (options === null || typeof options !== "object") throw invalid("options must be an object");
	if (!Array.isArray(existing.entries)) throw invalid("existing entries must be an array");
	const status =
		options.status === undefined
			? normalizeStatus(existing.status, "status")
			: normalizeStatus(options.status, "status");
	const summary =
		options.summary === undefined
			? normalizeSingleLine(existing.summary, "summary", MAX_SUMMARY)
			: normalizeSingleLine(options.summary, "summary", MAX_SUMMARY);
	const updatedAt = normalizeIsoDate(entry?.at, "entry at");
	const content = renderFormalDiscussion({
		id: existing.id,
		phaseId: existing.phaseId,
		sequence: existing.sequence,
		title: existing.title,
		status,
		summary,
		createdAt: existing.createdAt,
		updatedAt,
		refs: existing.refs,
		entries: [...existing.entries, entry],
	});
	const parsed = parseFormalDiscussion(
		content,
		existing.path ? { id: existing.id, path: existing.path } : { id: existing.id },
	);
	if (!parsed.ok) throw invalid(`failed to normalize appended discussion: ${parsed.error}`);
	return parsed.document;
}

export function resolveFormalDiscussionRef(
	query: string,
): { phaseId: string; id: string; sequence: number } | undefined {
	if (typeof query !== "string") return undefined;
	const trimmed = query.trim();
	const match = /^((?:0[0-9]|[1-9][0-9])(?:\.[1-9][0-9]*)?)-(\d{2})$/.exec(trimmed);
	if (!match) return undefined;
	const phaseId = match[1]!;
	const sequence = Number(match[2]);
	if (!PHASE_ID_PATTERN.test(phaseId) || !Number.isInteger(sequence) || sequence < 1 || sequence > 99) {
		return undefined;
	}
	return { phaseId, id: `${phaseId}-${match[2]}`, sequence };
}
