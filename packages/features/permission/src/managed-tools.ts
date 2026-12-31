// Managed built-in tool wrappers: bash, write, edit and read.
// Runtime policy/sandbox/approval gate runs first; these wrappers add
// execution-time target rechecks, real sandboxed bash execution and audit.

import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants as fsConstants,
	fstatSync,
	ftruncateSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	read,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	type Stats,
	statSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { dirname, extname, join, relative, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { diff as diffLines, promisify } from "node:util";
import type {
	Feature,
	PermissionTarget,
	SessionPort,
	ToolExecutionContext,
	ToolRegistration,
	ToolResult,
} from "@physgo/contracts";
import { appendAudit } from "./audit.ts";
import { canonicalize, isPseudoPath, isWithin, isWithinAnyRoots, resolveAgainst, resolveReadPath } from "./paths.ts";
import { assertOrdinaryTarget } from "./project-boundary.ts";
import {
	captureWorkflowWriteRoot,
	type DetachedExecutionOptions,
	DetachedUnavailableError,
	openWorkflowWriteRoot,
	prepareApprovedTargets,
	runBashDetached,
	runBashSandboxed,
	SandboxLayoutError,
	SandboxUnavailableError,
	verifyWorkflowWriteRoot,
	type WorkflowWriteRoot,
} from "./sandbox.ts";
import { matchSecret } from "./secrets.ts";
import type { PermissionService } from "./service.ts";

const MAX_BASH_OUTPUT_CHARS = 16_000;
const MAX_BASH_HEAD_CHARS = 8_000;
const MAX_BASH_TAIL_CHARS = MAX_BASH_OUTPUT_CHARS - MAX_BASH_HEAD_CHARS;
const DEFAULT_READ_BYTES = 16_000;
const MAX_READ_CHARS = 200_000;
const MAX_READ_CHUNK_BYTES = 256 * 1024;
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
const READ_FORMAT_SAMPLE_ROWS = 5;
const READ_FORMAT_SAMPLE_LINES = READ_FORMAT_SAMPLE_ROWS + 1;
const MAX_FORMAT_LINE_CHARS = 16_000;
const MAX_EDIT_REPLACEMENTS = 100;
const MAX_EDIT_DIFF_CHARS = 100_000;
const MAX_EDIT_DIFF_LINES = 2_000;
const MAX_EDIT_DIFF_LINE_CHARS = 2_000;
const MAX_EDIT_CANDIDATES = 5;
const MAX_EDIT_CANDIDATE_LINE_CHARS = 160;
const DEFAULT_BASH_TIMEOUT_SECONDS = 120;
const MAX_BASH_TIMEOUT_SECONDS = 600;
const PDFTOTEXT_PATH = "/usr/bin/pdftotext";

export const MANAGED_BUILTIN_TOOL_NAMES = ["bash", "read", "write", "edit"] as const;

export interface ManagedBuiltinToolsOptions {
	readonly rememberEvidence?: (session: string, call: string, check: () => string | undefined) => void;
	readonly manageBash?: (
		command: string,
		context: ToolExecutionContext,
		foreground: boolean,
		run: (context: ToolExecutionContext, hardLimitMs: number) => Promise<ToolResult>,
	) => Promise<ToolResult>;
	/** Ordinary free workspace: workspace-write with external reads, approvals for external writes. */
	readonly ordinaryWorkspace?: boolean;
	/** Opt in to the pinned, network-isolated mount layout for ordinary product workspaces. */
	readonly strictWorkspace?: boolean;
	/** Pin Workflow host reads to the workspace independently of the narrower write scope. */
	readonly restrictReadToWorkspace?: boolean;
	/** Exact read-only packaged resources provided by the composition root. */
	readonly bundledFiles?: ReadonlySet<string>;
	/** Session used for permission audit entries (optional for headless library use). */
	readonly session?: SessionPort;
	/** Host-selected artifact directory, or null to disable all managed writes in Workflow mode. */
	readonly workflowWriteRoot?: string | null;
	/** Do not register mutating tools for repository-only research sessions. */
	readonly readOnlyTools?: boolean;
	/** Restrict reads to the same pinned work directory for an isolated leaf worker. */
	restrictReadToWorkflowWriteRoot?: boolean;
	/** Test/host seams for detached execution capability probes (fail-closed defaults). */
	readonly detachedOptions?: DetachedExecutionOptions;
	/** Isolated directory for detached job sidecars (defaults to the permission agentDir). */
	readonly detachedAgentDir?: string;
}

type BoundOptions = Omit<ManagedBuiltinToolsOptions, "workflowWriteRoot"> & {
	readonly workflowWriteRoot?: WorkflowWriteRoot | null;
	readonly readRoot?: WorkflowWriteRoot;
	readonly resourceRoots?: ReadonlyMap<string, WorkflowWriteRoot>;
};

function writeRoot(options: BoundOptions): WorkflowWriteRoot | undefined {
	if (options.workflowWriteRoot === null) throw new SandboxLayoutError("Workflow managed writes are disabled");
	return options.workflowWriteRoot;
}

export interface ManagedBuiltinToolsFeature extends Feature {
	readonly id: "builtin-tools";
}

function auditTargets(targets: readonly PermissionTarget[] | undefined): Array<{
	path: string;
	kind: string;
	raw?: string;
	recursive?: boolean;
}> {
	return (targets ?? []).map((target) => ({
		path: target.path,
		kind: target.kind,
		...(target.raw === undefined ? {} : { raw: target.raw }),
		...(target.recursive === undefined ? {} : { recursive: target.recursive }),
	}));
}

function writeAudit(
	session: SessionPort | undefined,
	context: ToolExecutionContext,
	tool: string,
	event: string,
	decision: string,
	extra: { code?: string; note?: string; commandDigest?: string; targets?: readonly PermissionTarget[] } = {},
): void {
	if (!session || (context.bashHandoff && session.id !== context.sessionId)) return;
	appendAudit(session, {
		sessionId: context.sessionId,
		toolCallId: context.toolCallId,
		tool,
		event,
		decision,
		...(extra.code === undefined ? {} : { code: extra.code }),
		...(extra.note === undefined ? {} : { note: extra.note }),
		...(extra.commandDigest === undefined ? {} : { commandDigest: extra.commandDigest }),
		...(extra.targets === undefined ? {} : { targets: auditTargets(extra.targets) }),
	});
}

function errorCode(error: unknown): string {
	if (error && typeof error === "object" && "code" in error && typeof error.code === "string") return error.code;
	return "ERROR";
}

function requireWorkspace(permission: PermissionService, context: ToolExecutionContext): string {
	const snapshot = permission.snapshot;
	if (!snapshot.workspace) throw new SandboxLayoutError("workspace is unavailable");
	if (canonicalize(context.cwd) !== snapshot.workspace) {
		throw new SandboxLayoutError("tool cwd does not match validated workspace");
	}
	return snapshot.workspace;
}

function recheckTargets(
	permission: PermissionService,
	context: ToolExecutionContext,
): ReturnType<typeof prepareApprovedTargets> {
	const snapshot = permission.snapshot;
	if (!snapshot.workspace) throw new SandboxLayoutError("workspace is unavailable");
	return prepareApprovedTargets(context.approvedTargets ?? [], {
		workspace: snapshot.workspace,
		additionalRoots: snapshot.config?.additionalWritableRoots ?? [],
		writableRoots: snapshot.writableRoots,
		homeDir: snapshot.homeDir,
		agentDir: snapshot.agentDir,
		secrets: snapshot.secrets,
	});
}

function validateBashInput(input: unknown): { command: string; timeoutMs: number | undefined } {
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		throw new Error("[builtin:bash] input must be an object");
	}
	const record = input as Record<string, unknown>;
	for (const key of Object.keys(record)) {
		if (key !== "command" && key !== "timeout" && key !== "foreground" && key !== "strict" && key !== "name") {
			throw new Error(`[builtin:bash] unknown field: ${key}`);
		}
	}
	if (record.foreground !== undefined && typeof record.foreground !== "boolean")
		throw new Error("[builtin:bash] foreground must be boolean");
	if (typeof record.command !== "string") throw new Error("[builtin:bash] command must be a string");
	let timeoutMs: number | undefined;
	if (record.timeout !== undefined) {
		if (
			typeof record.timeout !== "number" ||
			!Number.isFinite(record.timeout) ||
			record.timeout <= 0 ||
			record.timeout > MAX_BASH_TIMEOUT_SECONDS
		) {
			throw new Error("[builtin:bash] timeout must be a positive number of seconds");
		}
		timeoutMs = Math.floor(record.timeout * 1000);
	}
	if (record.name !== undefined && typeof record.name !== "string")
		throw new Error("[builtin:bash] name must be a string");
	if (record.strict !== undefined && typeof record.strict !== "boolean")
		throw new Error("[builtin:bash] strict must be boolean");
	return { command: record.strict ? "set -eo pipefail\n" + record.command : record.command, timeoutMs };
}

function validatePathInput(input: unknown, tool: string, mode: "read" | "write" | "edit"): Record<string, unknown> {
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		throw new Error(`[builtin:${tool}] input must be an object`);
	}
	const record = input as Record<string, unknown>;
	const allowed =
		mode === "read"
			? new Set(["path", "offset", "limit", "tail", "charOffset", "lineNumbers", "reviewedImages"])
			: mode === "write"
				? new Set(["path", "content"])
				: new Set(["path", "edits", "oldText", "newText"]);
	for (const key of Object.keys(record)) {
		if (!allowed.has(key)) throw new Error(`[builtin:${tool}] unknown field: ${key}`);
	}
	if (typeof record.path !== "string" || record.path.trim().length === 0) {
		throw new Error(`[builtin:${tool}] path must be a non-empty string`);
	}
	if (mode === "write" && typeof record.content !== "string") {
		throw new Error(`[builtin:${tool}] content must be a string`);
	}
	if (mode === "read") {
		const reviewed = record.reviewedImages;
		if (
			reviewed !== undefined &&
			(!Array.isArray(reviewed) || reviewed.some((p) => typeof p !== "string" || !p.trim()))
		)
			throw new Error("[builtin:read] reviewedImages must list previously reviewed image paths");
		for (const key of ["offset", "limit", "tail"] as const) {
			const value = record[key];
			if (value === undefined) continue;
			if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
				throw new Error(`[builtin:read] ${key} must be a positive integer`);
			}
		}
		if (record.tail !== undefined && (record.offset !== undefined || record.limit !== undefined)) {
			throw new Error("[builtin:read] tail cannot be combined with offset or limit");
		}
		if (record.charOffset !== undefined) {
			if (
				typeof record.charOffset !== "number" ||
				!Number.isSafeInteger(record.charOffset) ||
				record.charOffset < 1
			) {
				throw new Error("[builtin:read] charOffset must be a positive integer");
			}
			if (record.tail !== undefined) throw new Error("[builtin:read] charOffset cannot be combined with tail");
		}
		if (record.lineNumbers !== undefined && typeof record.lineNumbers !== "boolean") {
			throw new Error("[builtin:read] lineNumbers must be a boolean");
		}
	}
	return record;
}

interface ResolvedWriteTarget {
	target: string;
	before?: Stats;
	placeholder?: boolean;
}

function resolveWriteTarget(
	permission: PermissionService,
	context: ToolExecutionContext,
	rawPath: string,
	tool: "write" | "edit",
	root: WorkflowWriteRoot | undefined,
): ResolvedWriteTarget {
	const snapshot = permission.snapshot;
	const workspace = requireWorkspace(permission, context);
	if (context.sandbox.mode !== "workspace-write" || canonicalize(context.sandbox.workspace) !== workspace) {
		throw new SandboxLayoutError(`${tool} requires the validated workspace-write sandbox context`);
	}
	const resolved = resolveAgainst(context.cwd, rawPath, snapshot.homeDir);
	const canonical = canonicalize(resolved);
	if (isPseudoPath(resolved) || isPseudoPath(canonical)) {
		throw new SandboxLayoutError(`${tool} target is a pseudo-filesystem path`);
	}
	if (matchSecret(resolved, snapshot.secrets) || matchSecret(canonical, snapshot.secrets)) {
		throw new SandboxLayoutError(`${tool} target is a Secret path`);
	}
	if (resolved !== canonical && !isWithin(workspace, canonical)) {
		throw new SandboxLayoutError(`${tool} target must not traverse a symlink to a path outside the workspace`);
	}
	if (tool === "write") assertWorkspaceTmpNotSymlink(workspace, resolved);
	if (root) {
		if (resolved !== canonical || canonical === root.path || !isWithin(root.path, canonical)) {
			throw new SandboxLayoutError(`${tool} target must stay inside the Workflow write root without symlinks`);
		}
		if (tool === "write" && root.wholeWorkspace === true && root.path === workspace) {
			ensureWorkspaceTmpParent(workspace, resolved, canonical);
		}
		// The pinned parent descriptor supplies the authoritative before-state at publication.
		return { target: canonical };
	}
	const writableRoots = context.sandbox.writableRoots;
	let approved: ReturnType<typeof prepareApprovedTargets>[number] | undefined;
	if (!isWithinAnyRoots(writableRoots, canonical)) {
		const targets = context.approvedTargets ?? [];
		if (targets.length === 0)
			throw new SandboxLayoutError(`${tool} target is outside writable roots and not approved`);
		// A direct write has exactly one target. Never prepare extra placeholders.
		const [match] = targets;
		if (targets.length !== 1 || match?.path !== canonical || (tool === "edit" && match.kind === "new-file")) {
			throw new SandboxLayoutError(`${tool} target is not one of the approved targets`);
		}
		[approved] = recheckTargets(permission, context);
		if (approved?.path !== canonical)
			throw new SandboxLayoutError(`${tool} target is not one of the approved targets`);
	}
	if (tool === "write") ensureWorkspaceTmpParent(workspace, resolved, canonical);
	const before = lstatSync(canonical, { throwIfNoEntry: false });
	if (before?.isSymbolicLink()) throw new SandboxLayoutError(`${tool} target is a symlink`);
	if (before?.isDirectory()) throw new SandboxLayoutError(`${tool} target is a directory`);
	if (before && before.nlink !== 1) throw new SandboxLayoutError(`${tool} target has multiple hard links`);
	if (approved && (!before || approved.dev !== before.dev || approved.ino !== before.ino || before.nlink !== 1)) {
		throw new SandboxLayoutError(`${tool} approved target changed`);
	}
	return { target: canonical, before, placeholder: approved?.kind === "new-file" };
}

// An optional, bounded local comparison is never a prerequisite for writing a write-only file.
// Only read the regular file already validated for this operation; never expose it in ToolResult.
function previousText(filename: string, before: Stats): string | undefined {
	if (!before.isFile() || before.size > 1024 * 1024) return;
	try {
		const fd = openSync(filename, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
		try {
			const stat = fstatSync(fd);
			if (stat.dev !== before.dev || stat.ino !== before.ino || stat.ctimeMs !== before.ctimeMs) return;
			const bytes = Buffer.allocUnsafe(before.size);
			if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length || fstatSync(fd).ctimeMs !== before.ctimeMs)
				return;
			return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
		} finally {
			closeSync(fd);
		}
	} catch {
		return undefined;
	}
}

function writeOrdinaryFile(
	{ target, before, placeholder }: ResolvedWriteTarget,
	content: string,
	snapshot?: (text: string | undefined) => void,
): boolean {
	// Never silently turn a validated creation into an overwrite (or vice versa).
	if (before && !placeholder) snapshot?.(previousText(target, before));
	const mode = before ? 0 : fsConstants.O_CREAT | fsConstants.O_EXCL;
	const fd = openSync(target, fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK | mode);
	try {
		if (before) {
			const now = fstatSync(fd);
			if (
				now.dev !== before.dev ||
				now.ino !== before.ino ||
				now.ctimeMs !== before.ctimeMs ||
				now.nlink !== before.nlink
			) {
				throw new SandboxLayoutError("write target changed before it could be updated");
			}
			ftruncateSync(fd, 0);
		}
		writeFileSync(fd, content, "utf8");
		return !!before && !placeholder;
	} finally {
		closeSync(fd);
	}
}

function assertWorkspaceTmpNotSymlink(workspace: string, resolved: string): void {
	const dotTmp = join(workspace, ".tmp");
	if (resolved !== dotTmp && !isWithin(dotTmp, resolved)) return;
	const existing = lstatSync(dotTmp, { throwIfNoEntry: false });
	if (!existing) return;
	if (existing.isSymbolicLink()) throw new SandboxLayoutError("workspace .tmp is a symlink; refused");
	if (!existing.isDirectory()) throw new SandboxLayoutError("workspace .tmp is not a real directory");
	if (realpathSync(dotTmp) !== dotTmp)
		throw new SandboxLayoutError("workspace .tmp resolves outside its expected path");
}

function ensureWorkspaceTmpParent(workspace: string, resolved: string, canonical: string): void {
	assertWorkspaceTmpNotSymlink(workspace, resolved);
	const dotTmp = join(workspace, ".tmp");
	if (dirname(resolved) !== dotTmp && dirname(canonical) !== dotTmp) return;
	const existing = lstatSync(dotTmp, { throwIfNoEntry: false });
	if (existing) {
		if (existing.isSymbolicLink() || !existing.isDirectory() || realpathSync(dotTmp) !== dotTmp) {
			throw new SandboxLayoutError("workspace .tmp is not a real directory (symlink refused)");
		}
		return;
	}
	try {
		mkdirSync(dotTmp, { mode: 0o700 });
	} catch (error) {
		const raced = lstatSync(dotTmp, { throwIfNoEntry: false });
		if (!raced || raced.isSymbolicLink() || !raced.isDirectory()) throw error;
	}
	const created = lstatSync(dotTmp);
	if (
		created.isSymbolicLink() ||
		!created.isDirectory() ||
		realpathSync(dotTmp) !== dotTmp ||
		!isWithin(workspace, dotTmp)
	) {
		throw new SandboxLayoutError("workspace .tmp is not a safe real directory");
	}
	chmodSync(dotTmp, 0o700);
}

function regularWorkflowFile(filename: string): Stats | undefined {
	try {
		const info = lstatSync(filename);
		if (!info.isFile() || info.nlink !== 1) {
			throw new SandboxLayoutError("Workflow writes require a regular file without hard links");
		}
		return info;
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw error;
		return undefined;
	}
}

function verifyFileVersion(before: Stats | undefined, filename: string): void {
	const after = regularWorkflowFile(filename);
	if (
		before?.dev !== after?.dev ||
		before?.ino !== after?.ino ||
		before?.ctimeMs !== after?.ctimeMs ||
		before?.size !== after?.size
	) {
		throw new SandboxLayoutError("Workflow file changed before it could be updated");
	}
}

function openWorkflowParent(root: WorkflowWriteRoot, target: string, read = false): number {
	let parentFd = openWorkflowWriteRoot(root, read);
	try {
		const subdirectory = relative(root.path, dirname(target));
		if (subdirectory) {
			for (const part of subdirectory.split(sep)) {
				const nextFd = openSync(
					join(`/proc/self/fd/${parentFd}`, part),
					fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW,
				);
				closeSync(parentFd);
				parentFd = nextFd;
			}
		}
		return parentFd;
	} catch (error) {
		closeSync(parentFd);
		throw error;
	}
}

function replaceInWorkflowRoot(
	root: WorkflowWriteRoot,
	target: string,
	content: string | ((existing: Buffer) => string | Buffer),
	snapshot?: (text: string | undefined) => void,
): boolean {
	const parent = dirname(target);
	const parentFd = openWorkflowParent(root, target);
	let temporary: string | undefined;
	try {
		const directory = `/proc/self/fd/${parentFd}`;
		const filename = join(directory, relative(parent, target));
		const before = regularWorkflowFile(filename);
		let updated: string | Buffer;
		if (typeof content === "function") {
			if (!before) throw new SandboxLayoutError("Workflow edit target does not exist");
			const fd = openSync(filename, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
			try {
				const info = fstatSync(fd);
				if (!info.isFile() || info.nlink !== 1 || info.dev !== before.dev || info.ino !== before.ino) {
					throw new SandboxLayoutError("Workflow edit target changed before reading");
				}
				updated = content(readFileSync(fd));
			} finally {
				closeSync(fd);
			}
		} else {
			if (before) snapshot?.(previousText(filename, before));
			updated = content;
		}
		const staging = join(directory, `.physgo-write-${randomUUID()}`);
		const fd = openSync(
			staging,
			fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
			before ? before.mode & 0o777 : 0o666,
		);
		temporary = staging;
		try {
			if (typeof updated === "string") writeFileSync(fd, updated, "utf8");
			else writeFileSync(fd, updated);
		} finally {
			closeSync(fd);
		}
		verifyWorkflowWriteRoot(root);
		if (realpathSync(directory) !== parent) throw new SandboxLayoutError("Workflow target directory moved");
		assertOrdinaryTarget(target, root.path);
		verifyFileVersion(before, filename);
		if (before) {
			renameSync(temporary, filename);
			temporary = undefined;
		} else {
			// Publish a new file without replacing any entry created in the meantime.
			linkSync(temporary, filename);
		}
		return before !== undefined;
	} finally {
		try {
			if (temporary) unlinkSync(temporary);
		} finally {
			closeSync(parentFd);
		}
	}
}

interface EditReplacement {
	oldText: string;
	newText: string;
}

function parseEditReplacement(value: unknown): EditReplacement {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("[builtin:edit] each replacement must be an object");
	const { oldText, newText } = value as Record<string, unknown>;
	if (Object.keys(value).some((key) => key !== "oldText" && key !== "newText"))
		throw new Error("[builtin:edit] unknown replacement field");
	if (typeof oldText !== "string" || oldText.length === 0 || typeof newText !== "string")
		throw new Error("[builtin:edit] oldText must be non-empty and newText must be a string");
	return { oldText, newText };
}

function parseEditReplacements(input: Record<string, unknown>): EditReplacement[] {
	if (!Object.hasOwn(input, "edits"))
		return [parseEditReplacement({ oldText: input.oldText, newText: input.newText })];
	if (Object.hasOwn(input, "oldText") || Object.hasOwn(input, "newText"))
		throw new Error("[builtin:edit] edits cannot be combined with oldText/newText");
	if (!Array.isArray(input.edits) || input.edits.length < 1 || input.edits.length > MAX_EDIT_REPLACEMENTS)
		throw new Error("[builtin:edit] edits must contain 1–100 replacements");
	return input.edits.map(parseEditReplacement);
}

interface MatchedEdit extends EditReplacement {
	start: number;
	end: number;
	index: number;
}

function countBreaks(text: string): number {
	let count = 0;
	for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) count++;
	return count;
}

function offsetToLine(text: string, offset: number): number {
	let line = 1;
	for (let at = text.indexOf("\n"); at !== -1 && at < offset; at = text.indexOf("\n", at + 1)) line++;
	return line;
}

function boundedContextLine(line: string, maxChars = MAX_EDIT_CANDIDATE_LINE_CHARS): string {
	const clean = line.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, " ");
	const sliced = clean.length > maxChars ? `${clean.slice(0, maxChars)}…` : clean;
	return JSON.stringify(sliced);
}

function lineTextAt(text: string, lineNumber: number): string {
	let start = 0;
	for (let current = 1; current < lineNumber; current++) {
		const next = text.indexOf("\n", start);
		if (next === -1) return "";
		start = next + 1;
	}
	const end = text.indexOf("\n", start);
	return end === -1 ? text.slice(start) : text.slice(start, end);
}

function normalizeCrlf(text: string): string {
	return text.replace(/\r\n/g, "\n");
}

function detectLineEnding(text: string): "lf" | "crlf" | "mixed" | "none" {
	let crlf = 0;
	let lf = 0;
	for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) {
		if (at > 0 && text[at - 1] === "\r") crlf++;
		else lf++;
	}
	if (crlf === 0 && lf === 0) return "none";
	if (crlf === 0) return "lf";
	if (lf === 0) return "crlf";
	return "mixed";
}

function replacementLineEnding(text: string): "lf" | "crlf" {
	const ending = detectLineEnding(text);
	if (ending === "crlf") return "crlf";
	if (ending === "lf" || ending === "none") return "lf";
	let crlf = 0;
	let lf = 0;
	for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) {
		if (at > 0 && text[at - 1] === "\r") crlf++;
		else lf++;
	}
	return crlf >= lf ? "crlf" : "lf";
}

function convertNewlines(text: string, ending: "lf" | "crlf"): string {
	const normalized = text.replace(/\r\n?/g, "\n");
	return ending === "crlf" ? normalized.replace(/\n/g, "\r\n") : normalized;
}

interface TextEncodingInfo {
	readonly encoding: "utf-8" | "utf-16le" | "utf-16be";
	readonly bom: boolean;
	readonly bomType: "utf-8" | "utf-16le" | "utf-16be" | null;
	readonly bomLength: number;
}

function detectTextEncoding(head: Buffer): TextEncodingInfo {
	if (head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) {
		return { encoding: "utf-8", bom: true, bomType: "utf-8", bomLength: 3 };
	}
	if (head.length >= 2 && head[0] === 0xff && head[1] === 0xfe) {
		return { encoding: "utf-16le", bom: true, bomType: "utf-16le", bomLength: 2 };
	}
	if (head.length >= 2 && head[0] === 0xfe && head[1] === 0xff) {
		return { encoding: "utf-16be", bom: true, bomType: "utf-16be", bomLength: 2 };
	}
	return { encoding: "utf-8", bom: false, bomType: null, bomLength: 0 };
}

function decodeTextBuffer(buffer: Buffer): TextEncodingInfo & { text: string } {
	const info = detectTextEncoding(buffer);
	const body = buffer.subarray(info.bomLength);
	try {
		if (info.encoding === "utf-8") {
			const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
			return { ...info, text };
		}
		const text = new TextDecoder(info.encoding, { fatal: true, ignoreBOM: true }).decode(body);
		return { ...info, text };
	} catch {
		throw new Error(`[builtin:edit] target is binary or not valid ${info.encoding.toUpperCase()} text`);
	}
}

function encodeUtf16Be(text: string): Buffer {
	const le = Buffer.from(text, "utf16le");
	if (le.length % 2 !== 0) throw new Error("[builtin:edit] UTF-16BE content has an odd byte length");
	const be = Buffer.alloc(le.length);
	for (let index = 0; index < le.length; index += 2) {
		be[index] = le[index + 1]!;
		be[index + 1] = le[index]!;
	}
	return be;
}

function encodeTextBuffer(text: string, info: TextEncodingInfo): Buffer {
	let body: Buffer;
	if (info.encoding === "utf-8") body = Buffer.from(text, "utf8");
	else if (info.encoding === "utf-16le") body = Buffer.from(text, "utf16le");
	else body = encodeUtf16Be(text);
	if (!info.bom) return body;
	const bom =
		info.bomType === "utf-8"
			? Buffer.from([0xef, 0xbb, 0xbf])
			: info.bomType === "utf-16le"
				? Buffer.from([0xff, 0xfe])
				: Buffer.from([0xfe, 0xff]);
	return Buffer.concat([bom, body]);
}

function mapNormalizedBoundaries(original: string, boundaries: number[]): Map<number, number> {
	const wanted = [...new Set(boundaries)].sort((first, second) => first - second);
	const mapped = new Map<number, number>();
	let want = 0;
	let normalized = 0;
	let source = 0;
	if (wanted[0] === 0) {
		mapped.set(0, 0);
		want = 1;
	}
	while (want < wanted.length) {
		const target = wanted[want]!;
		if (target > normalized) {
			while (normalized < target && source < original.length) {
				if (original[source] === "\r" && original[source + 1] === "\n") {
					source += 2;
					normalized += 1;
				} else {
					source += 1;
					normalized += 1;
				}
			}
		}
		mapped.set(target, source);
		want++;
	}
	return mapped;
}

function findAllOccurrences(text: string, needle: string): number[] {
	const positions: number[] = [];
	for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) positions.push(at);
	return positions;
}

function curlyToStraight(text: string): string {
	return text.replace(/[\u2018\u2019\u201a\u201b\u2032]/g, "'").replace(/[\u201c\u201d\u201e\u201f\u2033]/g, '"');
}

interface EditCandidate {
	line: number;
	text: string;
	hint?: string;
}

function findEditHintCandidates(content: string, oldText: string): { candidates: EditCandidate[]; hints: string[] } {
	const candidates: EditCandidate[] = [];
	const hints: string[] = [];
	const push = (offset: number, hint: string) => {
		const line = offsetToLine(content, offset);
		if (candidates.some((item) => item.line === line && item.hint === hint)) return;
		if (candidates.length >= MAX_EDIT_CANDIDATES) return;
		candidates.push({ line, text: lineTextAt(content, line), hint });
		if (!hints.includes(hint)) hints.push(hint);
	};
	const variants: Array<{ label: string; transform: (text: string) => string }> = [
		{
			label: "Unicode NFKC/full-width/superscript/subscript difference (hint only; nothing auto-replaced)",
			transform: (text) => text.normalize("NFKC"),
		},
		{
			label: "curly-quote/straight-quote difference (hint only; nothing auto-replaced)",
			transform: curlyToStraight,
		},
		{
			label: "case difference (hint only; nothing auto-replaced)",
			transform: (text) => text.toLowerCase(),
		},
	];
	for (const variant of variants) {
		const transformedContent = variant.transform(content);
		const transformedOld = variant.transform(oldText);
		for (const offset of findAllOccurrences(transformedContent, transformedOld).slice(0, MAX_EDIT_CANDIDATES)) {
			push(offset, variant.label);
		}
	}
	const whitespaceVariant = (text: string) => text.replace(/[^\S\n]+/g, " ").replace(/ *\n */g, "\n");
	const whitespaceContent = whitespaceVariant(content);
	const whitespaceOld = whitespaceVariant(oldText).trim();
	if (whitespaceOld) {
		for (const offset of findAllOccurrences(whitespaceContent, whitespaceOld).slice(0, MAX_EDIT_CANDIDATES)) {
			push(offset, "whitespace difference (hint only; nothing auto-replaced)");
		}
	}
	return { candidates, hints };
}

function describeCandidates(candidates: readonly EditCandidate[]): string {
	return candidates
		.map(
			(candidate) =>
				`line ${candidate.line}: ${boundedContextLine(candidate.text)}${
					candidate.hint ? ` — ${candidate.hint}` : ""
				}`,
		)
		.join("\n");
}

interface EditDiffResult {
	diff: string | undefined;
	added: number;
	removed: number;
	truncated: boolean;
	omittedLines: number;
	omittedChars: number;
}

// Display only the exact approved fragments. In particular, never copy the
// prefix, suffix or intervening text of a partially edited line into details.
function editDisplayDiff(content: string, ranges: MatchedEdit[]): EditDiffResult {
	const diff: string[] = [];
	let added = 0;
	let removed = 0;
	let omittedLines = 0;
	let omittedChars = 0;
	let truncated = false;
	let usedChars = 0;
	let omitted = false;
	let oldLine = 1;
	let newLine = 1;
	let cursor = 0;
	const pushLine = (text: string) => {
		const separator = diff.length > 0 ? 1 : 0;
		if (diff.length >= MAX_EDIT_DIFF_LINES || usedChars + separator + text.length > MAX_EDIT_DIFF_CHARS - 512) {
			truncated = true;
			omittedLines++;
			omittedChars += text.length;
			return;
		}
		diff.push(text);
		usedChars += separator + text.length;
	};
	const pushChange = (marker: "-" | "+", lineNumber: number, rawLine: string) => {
		let line = rawLine.replace(/\r?\n$/, "");
		if (line.length > MAX_EDIT_DIFF_LINE_CHARS) {
			const omitted = line.length - MAX_EDIT_DIFF_LINE_CHARS;
			line = `${line.slice(0, MAX_EDIT_DIFF_LINE_CHARS)}…`;
			omittedChars += omitted;
			truncated = true;
		}
		pushLine(`${marker}${lineNumber} ${line}`);
	};
	for (let index = 0; index < ranges.length; index++) {
		const range = ranges[index]!;
		const gap = countBreaks(content.slice(cursor, range.start));
		oldLine += gap;
		newLine += gap;
		let { oldText, newText } = range;
		cursor = range.end;
		// Count a line changed by several fragments just once.
		while (index + 1 < ranges.length && !oldText.endsWith("\n")) {
			const next = ranges[index + 1]!;
			if (content.slice(cursor, next.start).includes("\n")) break;
			const separator = cursor === next.start ? "" : " … ";
			oldText += separator + next.oldText;
			newText += separator + next.newText;
			cursor = next.end;
			index++;
		}
		const before = oldText.match(/[^\n]*\n|[^\n]+$/g) ?? [];
		const after = newText.match(/[^\n]*\n|[^\n]+$/g) ?? [];
		omitted ||= gap > 1;
		let left = oldLine;
		let right = newLine;
		// util.diff emits 1 for a first-array item and -1 for a second-array item.
		for (const [side, line] of diffLines(before, after)) {
			if (side === 0) {
				left++;
				right++;
				omitted = true;
				continue;
			}
			if (omitted && diff.length) pushLine(" ...");
			omitted = false;
			if (side === 1) {
				removed++;
				pushChange("-", left++, line);
			} else {
				added++;
				pushChange("+", right++, line);
			}
		}
		oldLine += countBreaks(oldText);
		newLine += countBreaks(newText);
	}
	let text = diff.join("\n");
	if (truncated) {
		const marker = `…[diff truncated: omitted ${omittedLines} lines, ${omittedChars} chars; total +${added} -${removed} lines]`;
		text = text ? `${text}\n${marker}` : marker;
	}
	return { diff: text || undefined, added, removed, truncated, omittedLines, omittedChars };
}

interface AppliedEdit {
	content: string;
	diff: EditDiffResult;
}

function applyEditsToText(text: string, edits: EditReplacement[]): AppliedEdit {
	const normalized = normalizeCrlf(text);
	const ranges: MatchedEdit[] = [];
	for (let index = 0; index < edits.length; index++) {
		const edit = edits[index]!;
		const oldText = normalizeCrlf(edit.oldText);
		const newText = normalizeCrlf(edit.newText);
		const occurrences = findAllOccurrences(normalized, oldText);
		if (occurrences.length === 0) {
			const hints = findEditHintCandidates(normalized, oldText);
			const parts = [
				`[builtin:edit] oldText not found (occurrences: 0; edit index: ${index}). The file may be stale or changed; re-read the file and retry with exact text.`,
			];
			if (hints.hints.length > 0) {
				parts.push(`Hints (hint only; nothing was written): ${hints.hints.join("; ")}`);
			}
			if (hints.candidates.length > 0) {
				parts.push(`Candidate lines:\n${describeCandidates(hints.candidates)}`);
			}
			throw new Error(parts.join("\n"));
		}
		if (occurrences.length > 1) {
			const candidates: EditCandidate[] = occurrences.slice(0, MAX_EDIT_CANDIDATES).map((offset) => {
				const line = offsetToLine(normalized, offset);
				return { line, text: lineTextAt(normalized, line) };
			});
			const lines = [...new Set(candidates.map((candidate) => candidate.line))];
			const extra =
				occurrences.length > MAX_EDIT_CANDIDATES ? `; +${occurrences.length - MAX_EDIT_CANDIDATES} more` : "";
			const parts = [
				`[builtin:edit] oldText is not unique (occurrences: ${occurrences.length}; edit index: ${index}; candidate lines: ${lines.join(", ")}${extra}). The file may be stale or changed; re-read the file and retry with a unique exact fragment.`,
				`Candidate occurrences:\n${describeCandidates(candidates)}`,
			];
			throw new Error(parts.join("\n"));
		}
		const start = occurrences[0]!;
		ranges.push({ start, end: start + oldText.length, oldText, newText, index });
	}
	const sorted = [...ranges].sort((first, second) => first.start - second.start || first.end - second.end);
	const overlaps: number[] = [];
	let coveredEnd = -1;
	let coveredIndex = -1;
	for (const range of sorted) {
		if (range.start < coveredEnd) {
			if (coveredIndex >= 0 && !overlaps.includes(coveredIndex)) overlaps.push(coveredIndex);
			if (!overlaps.includes(range.index)) overlaps.push(range.index);
		}
		if (range.end > coveredEnd) {
			coveredEnd = range.end;
			coveredIndex = range.index;
		}
	}
	if (overlaps.length > 0) {
		const indexes = [...new Set(overlaps)].sort((first, second) => first - second);
		const lines = sorted
			.filter((range) => indexes.includes(range.index))
			.map((range) => offsetToLine(normalized, range.start));
		throw new Error(
			`[builtin:edit] replacements overlap (edit indexes: ${indexes.join(", ")}; candidate lines: ${[...new Set(lines)].join(", ")}). Re-read the file and retry with non-overlapping exact fragments.`,
		);
	}
	const boundaries: number[] = [];
	for (const range of sorted) boundaries.push(range.start, range.end);
	const mapped = mapNormalizedBoundaries(text, boundaries);
	const ending = replacementLineEnding(text);
	let cursor = 0;
	const parts: string[] = [];
	for (const range of sorted) {
		const sourceStart = mapped.get(range.start);
		const sourceEnd = mapped.get(range.end);
		if (sourceStart === undefined || sourceEnd === undefined) {
			throw new Error("[builtin:edit] failed to map edit offsets after newline normalization");
		}
		parts.push(text.slice(cursor, sourceStart), convertNewlines(range.newText, ending));
		cursor = sourceEnd;
	}
	parts.push(text.slice(cursor));
	const diff = editDisplayDiff(normalized, sorted);
	return { content: parts.join(""), diff };
}

const SCIENTIFIC_FAILURE_PATTERNS: readonly RegExp[] = [
	/\bconvergence\s*=\s*(?:failed|false|0)\b/iu,
	/\bconvergence\s*:\s*(?:failed|false|0|no)\b/iu,
	/\bconverged\s*(?:=|:)\s*(?:failed|false|0|no)\b/iu,
	/\bconvergence[_-]?status\s*(?:=|:)\s*(?:failed|false|0|no|not[-_ ]?converged)\b/iu,
	/\b(?:did\s+not|didn't|failed\s+to)\s+converge\b/iu,
	/\bnot\s+converged\b/iu,
];

function findScientificFailureMarker(text: string): string | undefined {
	for (const pattern of SCIENTIFIC_FAILURE_PATTERNS) {
		const match = pattern.exec(text);
		if (match) return match[0];
	}
	return undefined;
}

function createBashTool(permission: PermissionService, options: BoundOptions): ToolRegistration {
	return {
		name: "bash",
		label: "Bash",
		description:
			"Execute a bash command in the workspace-write bubblewrap sandbox. No raw-shell fallback is available.",
		promptSnippet: options.manageBash
			? "Sandboxed Bash defaults to managed background after 1s. Use the returned jobId, never resubmit. Check retained logs if output is truncated."
			: "Run sandboxed bash. Check retained logs if output is truncated.",

		promptGuidelines: [
			"Check exitCode separately from tool errors. A search miss may be expected. Exit code 0 and log markers alone cannot establish convergence. Verify the actual numerical criteria.",
			"Trial the real entry point and relative paths. Avoid progress-only calls and unchanged retries. Use $TMPDIR for scratch within one command. Keep reproducible scripts and parameters under the allowed write root. Do not auto-delete files there. Batch related inspections, edits and independent checks. Reuse verified outputs for report-only changes. Revalidate affected stages after source, parameter or build-path changes. First tolerance is not completion: resolve counterexamples, missing deliverables and required clean rebuilds, then finish.",
		],
		parameters: {
			type: "object",
			additionalProperties: false,
			properties: {
				command: { type: "string" },
				name: { type: "string", description: "Optional handoff label" },
				strict: { type: "boolean", description: "Opt in to set -eo pipefail for dependent steps" },
				timeout: {
					type: "number",
					description: options.manageBash
						? "Optional HARD stop in seconds (max 600), including after handoff. Omit for long jobs."
						: "Hard stop in seconds (default 120, max 600).",
				},
				...(options.manageBash
					? {
							foreground: {
								type: "boolean",
								description:
									"Only for immediate results. Wait up to 120s then continue the same job in background. Default waits 1s.",
							},
						}
					: {}),
			},
			required: ["command"],
		},
		executionMode: "sequential",
		async execute(context, input): Promise<ToolResult> {
			const snapshot = permission.snapshot;
			let command: string;
			let timeoutMs: number | undefined;
			try {
				const parsed = validateBashInput(input);
				command = parsed.command;
				timeoutMs = parsed.timeoutMs;
			} catch (error) {
				writeAudit(options.session, context, "bash", "invalid-input", "denied", {
					code: "INVALID_INPUT",
					note: error instanceof Error ? error.message.slice(0, 500) : "invalid input",
				});
				throw error;
			}
			if (!snapshot.workspace) {
				writeAudit(options.session, context, "bash", "execution-error", "denied", { code: "WORKSPACE_ERROR" });
				throw new SandboxLayoutError("workspace is unavailable");
			}
			const workspace = requireWorkspace(permission, context);
			if (context.sandbox.mode !== "workspace-write" || canonicalize(context.sandbox.workspace) !== workspace) {
				writeAudit(options.session, context, "bash", "target-recheck-error", "denied", {
					code: "SANDBOX_CONTEXT",
				});
				throw new SandboxLayoutError("bash requires the validated workspace-write sandbox context");
			}
			if (!snapshot.sandbox.ok) {
				writeAudit(options.session, context, "bash", "execution-error", "denied", {
					code: "SANDBOX_UNAVAILABLE",
					note: snapshot.sandbox.message,
				});
				throw new SandboxUnavailableError(snapshot.sandbox.message ?? "sandbox unavailable");
			}
			const commandDigest = createHash("sha256").update(command, "utf8").digest("hex");
			let prepared: ReturnType<typeof prepareApprovedTargets>;
			let root: WorkflowWriteRoot | undefined;
			try {
				const scopedRoot = writeRoot(options);
				if (scopedRoot && context.approvedTargets?.some((target) => !isWithin(scopedRoot.path, target.path))) {
					throw new SandboxLayoutError("Bash approval cannot extend the Workflow write root");
				}
				prepared = scopedRoot ? [] : recheckTargets(permission, context);
				root = scopedRoot;
			} catch (error) {
				writeAudit(options.session, context, "bash", "target-recheck-error", "denied", {
					code: errorCode(error),
					commandDigest,
					targets: context.approvedTargets,
				});
				throw error;
			}
			writeAudit(options.session, context, "bash", "execution-start", "approved", {
				commandDigest,
				targets: context.approvedTargets,
			});
			const runtimeOptions = {
				env: permission.bashEnv,
				workspace,
				additionalRoots: snapshot.config?.additionalWritableRoots ?? [],
				approvedTargets: prepared,
				...(root === undefined ? {} : { workflowWriteRoot: root }),
				secrets: snapshot.secrets,
				homeDir: snapshot.homeDir,
				agentDir: snapshot.agentDir,
				hiddenRoots: snapshot.hiddenRoots,
				...(snapshot.sandboxHome === undefined ? {} : { sandboxHomeDir: snapshot.sandboxHome }),
				...(snapshot.tmpDir === undefined ? {} : { tmpdir: snapshot.tmpDir }),
				...(context.signal === undefined ? {} : { signal: context.signal }),
			};
			if (context.detached === true) {
				// Detached output goes directly to the managed log; never stream it to onOutput.
				try {
					const info = await runBashDetached(command, context.cwd, {
						...runtimeOptions,
						...(options.detachedAgentDir === undefined ? {} : { agentDir: options.detachedAgentDir }),
						...(options.detachedOptions ?? {}),
					});
					writeAudit(options.session, context, "bash", "executed", "allow", {
						commandDigest,
						targets: context.approvedTargets,
						note: `detached task ${info.taskId}`,
					});
					return {
						content: [
							{
								type: "text",
								text: `Detached computation started.\ntaskId=${info.taskId}\npid=${info.pid}\nlog=${info.logPath}\nresult=${info.resultPath}`,
							},
						],
						details: { detached: true, detachedInfo: info },
					};
				} catch (error) {
					if (error instanceof DetachedUnavailableError) {
						writeAudit(options.session, context, "bash", "execution-error", "failed", {
							code: error.code,
							commandDigest,
							targets: context.approvedTargets,
						});
						return {
							content: [{ type: "text", text: error.message }],
							isError: true,
							details: { code: error.code },
						};
					}
					writeAudit(options.session, context, "bash", "execution-error", "failed", {
						code: errorCode(error),
						commandDigest,
						targets: context.approvedTargets,
					});
					throw error;
				}
			}
			if (options.manageBash && context.bashHandoff && !context.background) {
				return options.manageBash(
					command,
					{
						...context,
						bashHandoff: { ...context.bashHandoff, name: (input as { name?: string }).name?.trim().slice(0, 80) },
					},
					(input as { foreground?: boolean }).foreground === true,
					run,
				);
			}
			return run(context);
			async function run(context: ToolExecutionContext, hardLimitMs?: number): Promise<ToolResult> {
				let headOutput = "";
				let tailOutput = "";
				let totalOutputChars = 0;
				let pendingRaw: Buffer[] = [];
				let fullLogFd: number | undefined;
				let fullLogPath: string | undefined;
				let fullLogBytes = 0;
				let fullLogLines = 0;
				let fullLogLastByte: number | undefined;
				let fullLogError: string | undefined;
				let logAttempted = false;
				const failureMarkers: string[] = [];
				let failureCarry = "";
				let stepFailure = false;
				let diagnostic: { offset: number; snippet: string } | undefined;
				const closeFullLog = (): void => {
					if (fullLogFd !== undefined) {
						try {
							closeSync(fullLogFd);
						} catch {
							// Best-effort close after a write failure.
						}
						fullLogFd = undefined;
					}
				};
				const resolveLogTarget = (): { dir: string; file: string; base: string } => {
					const base = canonicalize(root?.path ?? workspace);
					let baseInfo: ReturnType<typeof lstatSync>;
					try {
						baseInfo = lstatSync(base);
					} catch {
						throw new Error("bash log work root does not exist");
					}
					if (!baseInfo.isDirectory() || baseInfo.isSymbolicLink())
						throw new Error("bash log work root is not a real directory");
					const dir = join(base, ".tmp");
					const existing = lstatSync(dir, { throwIfNoEntry: false });
					if (existing) {
						if (!existing.isDirectory() || existing.isSymbolicLink())
							throw new Error("workspace .tmp is not a real directory (symlink refused)");
					} else {
						mkdirSync(dir, { mode: 0o700 });
					}
					const realDir = realpathSync(dir);
					if (realDir !== dir) throw new Error("workspace .tmp resolves outside its expected path");
					if (!isWithin(base, realDir) || realDir === base) throw new Error("bash log escapes the work root");
					const file = join(realDir, `physgo-bash-${randomUUID()}.log`);
					if (matchSecret(realDir, snapshot.secrets) || matchSecret(file, snapshot.secrets))
						throw new Error("bash log path is a Secret path");
					if (!isWithin(base, file)) throw new Error("bash log path escapes the work root");
					return { dir: realDir, file, base };
				};
				const writeRawToLog = (buffer: Buffer): void => {
					if (fullLogFd === undefined) return;
					try {
						let offset = 0;
						while (offset < buffer.length) {
							const written = writeSync(fullLogFd, buffer, offset, buffer.length - offset);
							if (written <= 0) throw new Error("short write to full output log");
							offset += written;
						}
						for (let index = 0; index < buffer.length; index++) {
							if (buffer[index] === 0x0a) fullLogLines++;
						}
						if (buffer.length > 0) fullLogLastByte = buffer[buffer.length - 1];
						fullLogBytes += buffer.length;
					} catch (error) {
						fullLogError = `full output log write failed: ${error instanceof Error ? error.message : String(error)}`;
						closeFullLog();
					}
				};
				const openFullLog = (): void => {
					if (logAttempted) return;
					logAttempted = true;
					let dirFd: number | undefined;
					try {
						const { dir, file } = resolveLogTarget();
						dirFd = openSync(dir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
						const pinnedDir = `/proc/self/fd/${dirFd}`;
						if (realpathSync(pinnedDir) !== dir) throw new Error("workspace .tmp moved during log open");
						fullLogFd = openSync(
							join(pinnedDir, file.slice(dir.length + 1)),
							fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
							0o600,
						);
						fullLogPath = file;
						if (dirFd !== undefined) {
							closeSync(dirFd);
							dirFd = undefined;
						}
					} catch (error) {
						if (dirFd !== undefined) closeSync(dirFd);
						dirFd = undefined;
						fullLogError = `full output log write failed: ${error instanceof Error ? error.message : String(error)}`;
						pendingRaw = [];
						return;
					}
					const pending = pendingRaw;
					pendingRaw = [];
					for (const buffer of pending) writeRawToLog(buffer);
				};
				const scanFailureMarkers = (text: string): void => {
					if (text.length === 0) return;
					const combined = `${failureCarry}${text}`;
					if (
						/(?:^|\n)(?:Traceback \(most recent call last\):|[A-Za-z]*Error:|bash: .*: (?:command not found|No such file or directory)|[^:\n]+:\d+:\d+: (?:fatal )?error:)/m.test(
							combined,
						)
					)
						stepFailure = true;
					const marker = findScientificFailureMarker(combined);
					if (marker && !failureMarkers.includes(marker)) failureMarkers.push(marker);
					// Scan before clipping. Include the carry so split markers survive a pipe boundary.
					if (!diagnostic) {
						const match = /\b(?:error|fatal|exception|traceback|failed|panic)\b|未收敛|错误|失败/iu.exec(
							combined,
						);
						const index = match?.index ?? (marker ? combined.indexOf(marker) : -1);
						if (index >= 0) {
							const start = Math.max(combined.lastIndexOf("\n", index) + 1, index - 80);
							diagnostic = {
								offset: totalOutputChars - failureCarry.length + index,
								snippet: combined.slice(start, index + 300).split(/\r?\n/u, 1)[0]!,
							};
						}
					}
					failureCarry = combined.slice(-64);
				};
				const onOutput = typeof context.onOutput === "function" ? context.onOutput : undefined;
				const decoder = new StringDecoder("utf8");
				const appendText = (decoded: string): void => {
					if (decoded.length === 0) return;
					if (!logAttempted && totalOutputChars + decoded.length > MAX_BASH_OUTPUT_CHARS) openFullLog();
					let text = decoded;
					totalOutputChars += text.length;
					if (headOutput.length < MAX_BASH_HEAD_CHARS) {
						const take = Math.min(MAX_BASH_HEAD_CHARS - headOutput.length, text.length);
						headOutput += text.slice(0, take);
						text = text.slice(take);
					}
					if (text.length > 0) {
						tailOutput = `${tailOutput}${text}`.slice(-MAX_BASH_TAIL_CHARS);
					}
					if (onOutput) {
						try {
							onOutput(decoded);
						} catch {
							// Output callbacks must never affect execution or truncation.
						}
					}
				};
				const append = (chunk: Buffer): void => {
					if (chunk.length === 0) return;
					if (fullLogFd !== undefined) {
						writeRawToLog(Buffer.from(chunk));
					} else if (!logAttempted) {
						pendingRaw.push(Buffer.from(chunk));
					}
					const decoded = decoder.write(chunk);
					scanFailureMarkers(decoded);
					appendText(decoded);
				};
				const flushDecoder = (): void => {
					const remaining = decoder.end();
					if (remaining.length === 0) return;
					scanFailureMarkers(remaining);
					appendText(remaining);
				};
				const outputSummary = () => {
					const truncated = totalOutputChars > MAX_BASH_OUTPUT_CHARS;
					const keptChars = headOutput.length + tailOutput.length;
					const omittedChars = Math.max(0, totalOutputChars - keptChars);
					const fullOutputLines =
						fullLogLastByte !== undefined && fullLogLastByte !== 0x0a ? fullLogLines + 1 : fullLogLines;
					const fullLogSaved = fullLogPath !== undefined && fullLogError === undefined;
					const excerpt =
						diagnostic &&
						diagnostic.offset >= headOutput.length &&
						diagnostic.offset < totalOutputChars - tailOutput.length
							? "\n[first diagnostic at char " + (diagnostic.offset + 1) + "] " + diagnostic.snippet
							: "";
					const output = truncated
						? `${headOutput}\n…[output truncated: omitted ${omittedChars} chars;${
								fullLogSaved
									? ` complete output saved to ${fullLogPath} (${fullLogBytes} bytes, ${fullOutputLines} lines)`
									: fullLogError
										? ` ${fullLogError}`
										: " full output log was not saved"
							}]${excerpt}\n${tailOutput}`
						: `${headOutput}${tailOutput}`;
					return { truncated, omittedChars, fullOutputLines, fullLogSaved, output };
				};
				try {
					let result: { exitCode: number | null };
					try {
						result = await runBashSandboxed(command, context.cwd, {
							...runtimeOptions,
							...(context.signal ? { signal: context.signal } : {}),
							...(context.onPid === undefined ? {} : { onSpawn: context.onPid }),
							// For jobs the outer runtime deadline owns cancellation and signals the sandbox.
							...(hardLimitMs !== undefined
								? { timeoutMs: Math.min(timeoutMs ?? hardLimitMs, hardLimitMs) }
								: timeoutMs !== undefined
									? { timeoutMs }
									: context.background && context.signal
										? {}
										: { timeoutSeconds: DEFAULT_BASH_TIMEOUT_SECONDS }),
							onData: append,
						});
					} finally {
						flushDecoder();
					}
					writeAudit(options.session, context, "bash", "executed", "allow", {
						commandDigest,
						targets: context.approvedTargets,
						...(result.exitCode === null || result.exitCode === 0 ? {} : { code: "NONZERO_EXIT" }),
					});
					closeFullLog();
					const { truncated, omittedChars, fullOutputLines, fullLogSaved, output } = outputSummary();
					const scientificFailure = result.exitCode === 0 && failureMarkers.length > 0;
					const warning = scientificFailure
						? `\n[warning: exit=0 only means the process exited normally; output contains scientific failure marker${failureMarkers.length > 1 ? "s" : ""}: ${failureMarkers.join(", ")}. Verify convergence/errors before reporting success.]`
						: "";
					const advisory =
						stepFailure && result.exitCode === 0
							? "\n[diagnostic: possible earlier step failure despite final exit=0. Inspect output and use strict=true or && for dependent commands.]"
							: "";
					const body = `exit=${result.exitCode === null ? "?" : result.exitCode}\n${output}${warning}${advisory}`;
					return {
						content: [{ type: "text", text: body }],
						details: {
							exitCode: result.exitCode,
							...(advisory ? { stepWarning: true } : {}),
							outcome:
								result.exitCode === null
									? "unknown"
									: result.exitCode !== 0
										? "command-nonzero"
										: scientificFailure
											? "scientific-warning"
											: "exited",
							truncated,
							...(truncated ? { omittedChars } : {}),
							output,
							...(fullLogSaved
								? {
										fullOutputPath: fullLogPath,
										fullOutputBytes: fullLogBytes,
										fullOutputLines,
									}
								: {}),
							...(fullLogError === undefined ? {} : { fullOutputError: fullLogError }),
							...(scientificFailure
								? {
										scientificFailure: true,
										scientificFailureMarkers: [...failureMarkers],
										warning: `exit=0 but output contains scientific failure marker: ${failureMarkers.join(", ")}`,
									}
								: {}),
						},
					};
				} catch (error) {
					closeFullLog();
					writeAudit(options.session, context, "bash", "execution-error", "failed", {
						code: errorCode(error),
						commandDigest,
						targets: context.approvedTargets,
					});
					const message = error instanceof Error ? error.message : String(error);
					const stopReason =
						message === "aborted" || (error instanceof Error && error.name === "AbortError")
							? "aborted"
							: message.startsWith("timeout:")
								? "timeout"
								: undefined;
					if (stopReason === undefined) throw error;
					const timeoutLabel = stopReason === "timeout" ? message.slice("timeout:".length).trim() : "";
					const timeoutSeconds =
						stopReason === "timeout" && timeoutLabel.length > 0 && Number.isFinite(Number(timeoutLabel))
							? Number(timeoutLabel)
							: undefined;
					const { truncated, omittedChars, fullOutputLines, fullLogSaved, output } = outputSummary();
					const stopDetail =
						stopReason === "timeout" ? `timeout${timeoutLabel ? ` after ${timeoutLabel}s` : ""}` : "aborted";
					const stopMarker = `…[bash stopped: ${stopDetail}; partial output preserved (head ${headOutput.length} chars, tail ${tailOutput.length} chars, omittedChars ${omittedChars})${
						fullLogSaved
							? `; full output ${fullLogPath} (${fullLogBytes} bytes, ${fullOutputLines} lines)`
							: fullLogError
								? `; ${fullLogError}`
								: ""
					}]`;
					const body = `exit=?\n${output}${output.length > 0 && !output.endsWith("\n") ? "\n" : ""}${stopMarker}`;
					return {
						isError: true,
						content: [{ type: "text", text: body }],
						details: {
							exitCode: null,
							outcome: stopReason,
							stopReason,
							...(stopReason === "timeout" && timeoutSeconds !== undefined
								? { timeoutSeconds, timeout: timeoutLabel }
								: {}),
							truncated,
							omittedChars,
							head: headOutput,
							tail: tailOutput,
							output,
							...(fullLogSaved
								? {
										fullOutputPath: fullLogPath,
										fullOutputBytes: fullLogBytes,
										fullOutputLines,
									}
								: {}),
							...(fullLogError === undefined ? {} : { fullOutputError: fullLogError }),
							error: message,
						},
					};
				}
			}
		},
	};
}

function createWriteTool(permission: PermissionService, options: BoundOptions): ToolRegistration {
	return {
		name: "write",
		label: "Write",
		description: "Write a file inside the writable roots or an explicitly approved target.",
		promptGuidelines: ["Use workspace .tmp/ for temporary scripts and data. Preserve user files."],
		parameters: {
			type: "object",
			additionalProperties: false,
			properties: { path: { type: "string" }, content: { type: "string" } },
			required: ["path", "content"],
		},
		executionMode: "sequential",
		async execute(context, input): Promise<ToolResult> {
			let parsed: Record<string, unknown>;
			try {
				parsed = validatePathInput(input, "write", "write");
			} catch (error) {
				writeAudit(options.session, context, "write", "invalid-input", "denied", { code: "INVALID_INPUT" });
				throw error;
			}
			try {
				const root = writeRoot(options);
				const resolved = resolveWriteTarget(permission, context, parsed.path as string, "write", root);
				const { target } = resolved;
				writeAudit(options.session, context, "write", "execution-start", "approved", {
					targets: context.approvedTargets,
				});
				let before: string | undefined;
				const snapshot = context.onFileWrite
					? (text: string | undefined) => {
							before = text;
						}
					: undefined;
				const content = parsed.content as string;
				const existed = root
					? replaceInWorkflowRoot(root, target, content, snapshot)
					: writeOrdinaryFile(resolved, content, snapshot);
				context.onFileWrite?.(target, existed ? before : null, content);
				writeAudit(options.session, context, "write", "executed", "allow", { targets: context.approvedTargets });
				return {
					content: [
						{
							type: "text",
							text: `Wrote ${Buffer.byteLength(parsed.content as string, "utf8")} bytes to ${parsed.path as string}`,
						},
					],
					details: { path: target, existed },
				};
			} catch (error) {
				writeAudit(options.session, context, "write", "execution-error", "failed", {
					code: errorCode(error),
					targets: context.approvedTargets,
				});
				throw error;
			}
		},
	};
}

function createEditTool(permission: PermissionService, options: BoundOptions): ToolRegistration {
	return {
		name: "edit",
		label: "Edit",
		description:
			"Apply exact, unique, non-overlapping replacements in one authorized file. Match each edit against the original file.",
		promptGuidelines: [
			"Edit matches exact text only; if an edit is not found, ambiguous, or overlaps, re-read the file and use the reported candidate lines and exact text instead of rewriting unrelated lines.",
		],
		parameters: {
			type: "object",
			additionalProperties: false,
			properties: {
				path: { type: "string" },
				edits: {
					type: "array",
					minItems: 1,
					maxItems: MAX_EDIT_REPLACEMENTS,
					items: {
						type: "object",
						additionalProperties: false,
						properties: { oldText: { type: "string", minLength: 1 }, newText: { type: "string" } },
						required: ["oldText", "newText"],
					},
				},
				oldText: { type: "string", description: "Legacy single replacement" },
				newText: { type: "string", description: "Legacy single replacement" },
			},
			required: ["path"],
			oneOf: [{ required: ["edits"] }, { required: ["oldText", "newText"] }],
		},
		executionMode: "sequential",
		async execute(context, input): Promise<ToolResult> {
			let path: string;
			let edits: EditReplacement[];
			try {
				const parsed = validatePathInput(input, "edit", "edit");
				path = parsed.path as string;
				edits = parseEditReplacements(parsed);
			} catch (error) {
				writeAudit(options.session, context, "edit", "invalid-input", "denied", { code: "INVALID_INPUT" });
				throw error;
			}
			try {
				const root = writeRoot(options);
				const { target } = resolveWriteTarget(permission, context, path, "edit", root);
				let before: string | undefined;
				let after: string | undefined;
				let diffDetails: Record<string, unknown> = {};
				const applyRaw = (raw: Buffer): Buffer => {
					const info = decodeTextBuffer(raw);
					const update = applyEditsToText(info.text, edits);
					if (context.onFileWrite) {
						before = info.text;
						after = update.content;
					}
					diffDetails =
						update.diff.diff === undefined
							? {}
							: {
									diff: update.diff.diff,
									...(update.diff.truncated
										? {
												diffTruncated: true,
												diffStats: { added: update.diff.added, removed: update.diff.removed },
												diffOmittedLines: update.diff.omittedLines,
												diffOmittedChars: update.diff.omittedChars,
											}
										: {}),
								};
					return encodeTextBuffer(update.content, info);
				};
				// Keep the normal edit audit order when input does not match the current file.
				const updated = root ? undefined : applyRaw(readFileSync(target));
				writeAudit(options.session, context, "edit", "execution-start", "approved", {
					targets: context.approvedTargets,
				});
				if (updated !== undefined) writeFileSync(target, updated);
				else if (root) replaceInWorkflowRoot(root, target, (raw) => applyRaw(raw));
				context.onFileWrite?.(target, before, after);
				writeAudit(options.session, context, "edit", "executed", "allow", { targets: context.approvedTargets });
				return {
					content: [{ type: "text", text: `Edited ${path}` }],
					details: { path: target, ...diffDetails },
				};
			} catch (error) {
				writeAudit(options.session, context, "edit", "execution-error", "failed", {
					code: errorCode(error),
					targets: context.approvedTargets,
				});
				throw error;
			}
		},
	};
}

function verifyReadUnchanged(before: Stats, after: Stats, singleLink: boolean): void {
	if (
		after.size !== before.size ||
		after.mtimeMs !== before.mtimeMs ||
		after.ctimeMs !== before.ctimeMs ||
		after.dev !== before.dev ||
		after.ino !== before.ino ||
		(singleLink && after.nlink !== 1)
	) {
		throw new Error("[builtin:read] file changed during read; retry the read");
	}
}

interface OpenedReadTarget {
	readonly fd: number;
	readonly before: Stats;
	readonly singleLink: boolean;
	readonly getStat: () => Stats;
	readonly close: () => void;
}

// The permission service validated the workspace. Pin for reads only; this
// confers no write or shell authority over a top-level or mounted workspace.
function pinReadWorkspace(path: string): WorkflowWriteRoot {
	const info = lstatSync(path);
	if (!info.isDirectory() || canonicalize(path) !== path)
		throw new SandboxLayoutError("Workspace changed before read");
	return { path, ino: info.ino, dev: info.dev };
}
function openReadTarget(root: WorkflowWriteRoot | undefined, resolved: string): OpenedReadTarget {
	if (root) {
		if (resolved === root.path || !isWithin(root.path, resolved)) {
			throw new SandboxLayoutError("read target must stay inside the isolated work root");
		}
		const parentFd = openWorkflowParent(root, resolved, true);
		let fd: number | undefined;
		try {
			const path = join(`/proc/self/fd/${parentFd}`, relative(dirname(resolved), resolved));
			fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
			if (realpathSync(`/proc/self/fd/${fd}`) !== resolved) {
				throw new SandboxLayoutError("read target changed before it could be opened");
			}
			const before = fstatSync(fd);
			if (!before.isFile()) throw new SandboxLayoutError("read target must be a regular file");
			if (before.nlink !== 1) {
				throw new SandboxLayoutError("read target cannot be a hard link in the isolated work root");
			}
			const openedFd = fd;
			return {
				fd: openedFd,
				before,
				singleLink: true,
				getStat: () => fstatSync(openedFd),
				close: () => {
					try {
						closeSync(openedFd);
					} finally {
						closeSync(parentFd);
					}
				},
			};
		} catch (error) {
			if (fd !== undefined) closeSync(fd);
			closeSync(parentFd);
			throw error;
		}
	}
	const fd = openSync(resolved, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
	try {
		const before = fstatSync(fd);
		if (!before.isFile()) throw new SandboxLayoutError("read target must be a regular file");
		return {
			fd,
			before,
			singleLink: false,
			getStat: () => statSync(resolved),
			close: () => closeSync(fd),
		};
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

const readBytes = promisify(read);

async function readImageBytes({ fd, before, getStat, singleLink }: OpenedReadTarget) {
	if (before.size > MAX_IMAGE_BYTES) {
		throw new Error(
			`[builtin:read] image file is too large for a bounded read (${before.size} bytes > ${MAX_IMAGE_BYTES})`,
		);
	}
	const bytes = Buffer.allocUnsafe(before.size);
	let offset = 0;
	while (offset < bytes.length) {
		const { bytesRead } = await readBytes(
			fd,
			bytes,
			offset,
			Math.min(bytes.length - offset, MAX_READ_CHUNK_BYTES),
			offset,
		);
		if (!bytesRead) throw new Error("[builtin:read] incomplete image; retry the read");
		offset += bytesRead;
	}
	verifyReadUnchanged(before, getStat(), singleLink);
	return bytes;
}

/** Display only. Never run a model tool or follow aliases from a Markdown link. */
export async function readWorkspaceImage(permission: PermissionService, href: string) {
	const { workspace, homeDir, secrets, configError, hiddenRoots } = permission.snapshot;
	if (!workspace || configError || !/\.(?:png|jpe?g|gif|webp)$/i.test(href)) return;
	try {
		const file = resolveAgainst(workspace, decodeURIComponent(href), homeDir);
		if (!isWithin(workspace, file) || matchSecret(file, secrets) || isWithinAnyRoots(hiddenRoots, file)) return;
		const root = pinReadWorkspace(workspace);
		const opened = openReadTarget(root, file);
		try {
			const buffer = await readImageBytes(opened);
			const mimeType = detectImageMime(buffer);
			if (mimeType) return { data: buffer.toString("base64"), mimeType };
		} finally {
			opened.close();
		}
	} catch {
		// Missing, inaccessible or changed files stay visible as Markdown.
		return;
	}
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function detectImageMime(head: Buffer): string | undefined {
	if (head.length >= 8 && head.subarray(0, 8).equals(PNG_MAGIC)) return "image/png";
	if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
	if (head.length >= 6) {
		const gif = head.subarray(0, 6).toString("ascii");
		if (gif === "GIF87a" || gif === "GIF89a") return "image/gif";
	}
	if (
		head.length >= 12 &&
		head.subarray(0, 4).toString("ascii") === "RIFF" &&
		head.subarray(8, 12).toString("ascii") === "WEBP"
	) {
		return "image/webp";
	}
	if (head.length >= 2 && head[0] === 0x42 && head[1] === 0x4d) return "image/bmp";
	return undefined;
}

function detectNonImageBinaryMagic(head: Buffer): { name: string; mimeType: string } | undefined {
	if (head.length >= 5 && head.subarray(0, 5).toString("ascii") === "%PDF-") {
		return { name: "pdf", mimeType: "application/pdf" };
	}
	if (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && (head[2] === 0x03 || head[2] === 0x05)) {
		return { name: "zip", mimeType: "application/zip" };
	}
	if (head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b) {
		return { name: "gzip", mimeType: "application/gzip" };
	}
	if (head.length >= 4 && head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) {
		return { name: "elf", mimeType: "application/x-elf" };
	}
	if (head.length >= 16 && head.subarray(0, 16).toString("ascii") === "SQLite format 3\0") {
		return { name: "sqlite", mimeType: "application/vnd.sqlite3" };
	}
	if (
		head.length >= 6 &&
		head[0] === 0x37 &&
		head[1] === 0x7a &&
		head[2] === 0xbc &&
		head[3] === 0xaf &&
		head[4] === 0x27 &&
		head[5] === 0x1c
	) {
		return { name: "7z", mimeType: "application/x-7z-compressed" };
	}
	if (head.length >= 4 && head.subarray(0, 4).toString("ascii") === "Rar!") {
		return { name: "rar", mimeType: "application/vnd.rar" };
	}
	return undefined;
}

function parseDelimitedLine(line: string, delimiter: string): string[] {
	const cells: string[] = [];
	let current = "";
	let quoted = false;
	for (let index = 0; index < line.length; index++) {
		const char = line[index]!;
		if (quoted) {
			if (char === '"') {
				if (line[index + 1] === '"') {
					current += '"';
					index++;
				} else {
					quoted = false;
				}
			} else {
				current += char;
			}
			continue;
		}
		if (char === '"' && current.length === 0) {
			quoted = true;
		} else if (char === delimiter) {
			cells.push(current);
			current = "";
		} else {
			current += char;
		}
	}
	cells.push(current);
	return cells;
}

function formatCapability(
	path: string,
	headLines: readonly string[],
): {
	format: string;
	formatKnown: boolean;
	formatReason?: string;
	delimiter?: string;
	header?: string[];
	columns?: string[];
	sample?: string[][];
} {
	const extension = extname(path).toLowerCase();
	if (extension === ".csv" || extension === ".tsv") {
		const delimiter = extension === ".csv" ? "," : "\t";
		const rows = headLines.slice(0, READ_FORMAT_SAMPLE_LINES).map((line) => parseDelimitedLine(line, delimiter));
		const header = rows[0] ?? [];
		return {
			format: extension.slice(1),
			formatKnown: true,
			delimiter,
			header,
			columns: [...header],
			sample: rows.slice(1, 1 + READ_FORMAT_SAMPLE_ROWS),
		};
	}
	return { format: "text", formatKnown: true };
}

interface ReadTextRecord {
	text: string;
	length: number;
	hasNul: boolean;
	windowStart: number;
}

interface StreamedReadResult {
	binary?: { magic?: { name: string; mimeType: string }; reason: string };
	text?: string;
	lineEnding: "lf" | "crlf" | "cr" | "mixed" | "none" | null;
	totalLines: number | null;
	format: string;
	formatKnown: boolean;
	formatReason?: string;
	delimiter?: string;
	header?: string[];
	columns?: string[];
	sample?: string[][];
	truncated: boolean;
	startLine: number;
	endLine: number;
	hasMore: boolean;
	nextOffset?: number;
	nextCharOffset?: number;
	truncatedLine?: number;
	encoding: "utf-8" | "utf-16le" | "utf-16be" | "binary";
	bom: boolean;
	bomType: "utf-8" | "utf-16le" | "utf-16be" | null;
}

// JS offsets count UTF-16 units. A capped buffer may end in the first half of a pair.
function readPrefix(text: string, units: number): string {
	const end = Math.min(text.length, units);
	const last = text.charCodeAt(end - 1);
	return text.slice(0, last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
}

function readTextSelection(
	fd: number,
	before: Stats,
	getStat: () => Stats,
	singleLink: boolean,
	encInfo: TextEncodingInfo,
	path: string,
	parsed: Record<string, unknown>,
): StreamedReadResult {
	const offsetValue = parsed.offset as number | undefined;
	const limitValue = parsed.limit as number | undefined;
	const tailValue = parsed.tail as number | undefined;
	let charOffsetValue = parsed.charOffset as number | undefined;
	// Moving a cursor alone must not silently increase the next page's context cost.
	const defaultPage = limitValue === undefined && tailValue === undefined;
	const budget = defaultPage ? DEFAULT_READ_BYTES : MAX_READ_CHARS;
	const lineNumbers = parsed.lineNumbers === true;
	const explicitRange = offsetValue !== undefined || limitValue !== undefined || tailValue !== undefined;
	let startLine = offsetValue !== undefined ? offsetValue - 1 : 0;
	const limitEnd = limitValue !== undefined ? startLine + limitValue : Number.POSITIVE_INFINITY;
	const outLines: string[] = [];
	let used = 0;
	let nextLine = startLine;
	let truncatedLine: number | undefined;
	let outputStopped = false;
	let totalLines = 0;
	let lineEnding: StreamedReadResult["lineEnding"] = "none";
	const headLines: string[] = [];
	let currentText = "";
	let currentLength = 0;
	let currentHasNul = false;
	let anyNul = false;
	const tailRing: ReadTextRecord[] = [];
	let tailHead = 0;
	let nextCharOffset: number | undefined;
	let currentWindowStart = charOffsetValue !== undefined && 0 === startLine ? charOffsetValue - 1 : 0;
	let currentSkip = currentWindowStart;
	const addOutputRecord = (record: ReadTextRecord, lineIndex: number): void => {
		if (outputStopped) return;
		const windowStart = record.windowStart;
		let text = readPrefix(record.text, budget);
		const extra = Number(outLines.length > 0) + (defaultPage && lineNumbers ? String(lineIndex + 1).length + 2 : 0);
		const cost = defaultPage ? Buffer.byteLength(text) : text.length;
		// Keep subsequent lines intact. Only the first line may need its own character cursor.
		if (outLines.length && (used + extra + cost > budget || windowStart + text.length < record.length)) {
			nextLine = lineIndex;
			outputStopped = true;
			return;
		}
		if (defaultPage && cost + extra > budget) {
			// Streaming decode retains an incomplete final code point for the next page.
			text = new StringDecoder("utf8").write(Buffer.from(text).subarray(0, budget - extra));
		}
		const textTruncated = record.length > windowStart + text.length;
		outLines.push(text);
		used += cost + extra;
		nextLine = lineIndex + 1;
		if (textTruncated) {
			truncatedLine = lineIndex + 1;
			nextCharOffset = windowStart + text.length + 1;
			outputStopped = true;
		}
	};
	const finishLine = (ending?: "lf" | "crlf" | "cr"): void => {
		if (ending) lineEnding = lineEnding === "none" || lineEnding === ending ? ending : "mixed";
		const lineIndex = totalLines++;
		const record: ReadTextRecord = {
			text: currentText,
			length: currentLength,
			hasNul: currentHasNul,
			windowStart: currentWindowStart,
		};
		if (lineIndex < READ_FORMAT_SAMPLE_LINES) {
			headLines.push(readPrefix(currentText, MAX_FORMAT_LINE_CHARS));
		}
		if (tailValue !== undefined) {
			if (tailRing.length < tailValue) {
				tailRing.push(record);
			} else if (tailValue > 0) {
				tailRing[tailHead] = record;
				tailHead = (tailHead + 1) % tailRing.length;
			}
		} else if (lineIndex >= startLine && lineIndex < limitEnd && !outputStopped) {
			addOutputRecord(record, lineIndex);
		}
		currentText = "";
		currentLength = 0;
		currentHasNul = false;
		if (charOffsetValue !== undefined && totalLines === startLine) {
			currentWindowStart = charOffsetValue - 1;
			currentSkip = charOffsetValue - 1;
		} else {
			currentWindowStart = 0;
			currentSkip = 0;
		}
	};
	const appendCurrent = (piece: string): void => {
		if (piece.length === 0) return;
		currentLength += piece.length;
		if (piece.includes("\u0000")) currentHasNul = true;
		let data = piece;
		if (currentSkip > 0) {
			if (data.length <= currentSkip) {
				currentSkip -= data.length;
				return;
			}
			// A saved cursor from an older build may land on a low surrogate.
			const first = data.charCodeAt(currentSkip);
			if (first >= 0xdc00 && first <= 0xdfff) {
				currentSkip--;
				currentWindowStart--;
				charOffsetValue = currentWindowStart + 1;
			}
			data = data.slice(currentSkip);
			currentSkip = 0;
		}
		if (data.length > 0 && currentText.length < budget) {
			currentText += data.slice(0, budget - currentText.length);
		}
	};
	let pendingCR = false;
	const consumeText = (chunkText: string): void => {
		if (chunkText.length === 0) return;
		if (chunkText.includes("\u0000")) anyNul = true;
		let position = 0;
		// A CR ending one decoded chunk may be the first half of a CRLF.
		if (pendingCR) {
			const crlf = chunkText.startsWith("\n");
			finishLine(crlf ? "crlf" : "cr");
			if (crlf) position++;
			pendingCR = false;
		}
		const breaks = /\r\n?|\n/g;
		breaks.lastIndex = position;
		for (let match = breaks.exec(chunkText); match; match = breaks.exec(chunkText)) {
			appendCurrent(chunkText.slice(position, match.index));
			position = breaks.lastIndex;
			if (match[0] === "\r" && position === chunkText.length) {
				pendingCR = true;
				return;
			}
			finishLine(match[0] === "\n" ? "lf" : match[0] === "\r" ? "cr" : "crlf");
		}
		appendCurrent(chunkText.slice(position));
	};
	const decoder = new TextDecoder(encInfo.encoding, { fatal: true, ignoreBOM: true });
	const buffer = Buffer.alloc(MAX_READ_CHUNK_BYTES);
	let position = encInfo.bomLength;
	let lastChar = "";
	let decodeError: unknown;
	try {
		while (position < before.size) {
			const read = readSync(fd, buffer, 0, Math.min(buffer.length, before.size - position), position);
			if (read <= 0) break;
			position += read;
			const text = decoder.decode(buffer.subarray(0, read), { stream: true });
			if (text.length > 0) {
				lastChar = text[text.length - 1]!;
				consumeText(text);
			}
		}
		const tail = decoder.decode();
		if (tail.length > 0) {
			lastChar = tail[tail.length - 1]!;
			consumeText(tail);
		}
	} catch (error) {
		decodeError = error;
	}
	verifyReadUnchanged(before, getStat(), singleLink);
	if (decodeError !== undefined) {
		return {
			binary: { reason: "non-image binary or invalid UTF-8 text; not decoded as UTF-8 text" },
			lineEnding: null,
			totalLines: null,
			format: "binary",
			formatKnown: false,
			formatReason: "unknown non-image binary format; invalid text encoding",
			truncated: false,
			startLine: 0,
			endLine: 0,
			hasMore: false,
			encoding: "binary",
			bom: encInfo.bom,
			bomType: encInfo.bomType,
		};
	}
	if (pendingCR) finishLine("cr");
	else if (currentLength > 0) finishLine();
	const endedWithNewline = lastChar === "\n" || lastChar === "\r";
	if (tailValue !== undefined) {
		startLine = Math.max(0, totalLines - tailValue);
		nextLine = startLine;
		const ordered =
			tailRing.length < tailValue || tailRing.length === 0
				? tailRing
				: [...tailRing.slice(tailHead), ...tailRing.slice(0, tailHead)];
		for (let index = 0; index < ordered.length && !outputStopped; index++) {
			const lineIndex = totalLines - ordered.length + index;
			addOutputRecord(ordered[index]!, lineIndex);
		}
	} else if (explicitRange) {
		if (totalLines > 0 && startLine >= totalLines) {
			throw new Error(`[builtin:read] offset ${startLine + 1} is beyond the end of the file (${totalLines} lines)`);
		}
		if (totalLines === 0) {
			startLine = 0;
			nextLine = 0;
		}
	}
	const selectedHasNul = outLines.some((line) => line.includes("\u0000"));
	if (anyNul && (!explicitRange || selectedHasNul)) {
		return {
			binary: { reason: "non-image binary content (NUL bytes); not decoded as UTF-8 text" },
			lineEnding: null,
			totalLines: null,
			format: "binary",
			formatKnown: false,
			formatReason: "unknown non-image binary format; contains NUL bytes",
			truncated: false,
			startLine: 0,
			endLine: 0,
			hasMore: false,
			encoding: "binary",
			bom: encInfo.bom,
			bomType: encInfo.bomType,
		};
	}
	const hasMore = nextLine < totalLines;
	const shownStart = outLines.length === 0 ? 0 : startLine + 1;
	const shownEnd = outLines.length === 0 ? 0 : startLine + outLines.length;
	let selected = lineNumbers
		? outLines.map((line, index) => `${startLine + index + 1}: ${line}`).join("\n")
		: outLines.join("\n");
	const hints: string[] = [];
	const showFooter =
		explicitRange || hasMore || truncatedLine !== undefined || lineNumbers || charOffsetValue !== undefined;
	if (showFooter) {
		if (totalLines === 0) {
			hints.push("lines 0-0 of 0 (empty file)");
		} else {
			hints.push(`lines ${shownStart}-${shownEnd} of ${totalLines}`);
			if (hasMore && truncatedLine === undefined) hints.push(`next offset=${nextLine + 1}`);
		}
		if (truncatedLine !== undefined) {
			hints.push(
				charOffsetValue !== undefined
					? `line ${truncatedLine} truncated at ${outLines[0]!.length} chars from charOffset ${charOffsetValue}`
					: `line ${truncatedLine} truncated at ${outLines[0]!.length} chars`,
			);
		}
		if (truncatedLine !== undefined && (hasMore || truncatedLine !== 1))
			hints.push(`continue offset=${truncatedLine}`);
		if (nextCharOffset !== undefined) hints.push(`next charOffset=${nextCharOffset}`);
	}
	if (hints.length > 0) {
		selected = `${selected}${selected.length > 0 ? "\n" : ""}…[read: ${path}; ${hints.join("; ")}]`;
	} else if (
		!explicitRange &&
		!lineNumbers &&
		charOffsetValue === undefined &&
		outLines.length === totalLines &&
		endedWithNewline
	) {
		selected = `${selected}\n`;
	}
	const formatInfo = formatCapability(path, headLines);
	return {
		text: selected,
		lineEnding,
		totalLines,
		...formatInfo,
		truncated: hasMore || truncatedLine !== undefined,
		startLine: shownStart,
		endLine: shownEnd,
		hasMore,
		...(hasMore ? { nextOffset: nextLine + 1 } : {}),
		...(nextCharOffset !== undefined ? { nextCharOffset } : {}),
		...(truncatedLine !== undefined ? { truncatedLine } : {}),
		encoding: encInfo.encoding,
		bom: encInfo.bom,
		bomType: encInfo.bomType,
	};
}

function detectBinaryOutcome(
	before: Stats,
	getStat: () => Stats,
	singleLink: boolean,
	encInfo: TextEncodingInfo,
	magic?: { name: string; mimeType: string },
): StreamedReadResult {
	verifyReadUnchanged(before, getStat(), singleLink);
	return {
		binary: {
			...(magic ? { magic } : {}),
			reason: magic
				? `known non-image binary format (${magic.name}); not decoded as UTF-8 text`
				: "non-image binary or unsupported text encoding; not decoded as UTF-8 text",
		},
		lineEnding: null,
		totalLines: null,
		format: "binary",
		formatKnown: false,
		formatReason: magic
			? `known non-image binary format (${magic.name}); unknown text format`
			: "unknown non-image binary format; not decoded as UTF-8 text",
		truncated: false,
		startLine: 0,
		endLine: 0,
		hasMore: false,
		encoding: "binary",
		bom: encInfo.bom,
		bomType: encInfo.bomType,
	};
}

function shellQuoteArg(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

function pdfCommandLine(pdfPath: string, fromPage?: number, toPage?: number): string {
	const parts = [PDFTOTEXT_PATH];
	if (fromPage !== undefined || toPage !== undefined) {
		parts.push("-f", String(fromPage ?? 1));
		if (toPage !== undefined) parts.push("-l", String(toPage));
	}
	parts.push("-layout", shellQuoteArg(pdfPath), "-");
	return parts.join(" ");
}

function toolResultText(result: ToolResult | undefined): string {
	if (!result) return "";
	return result.content
		.map((block) => {
			if (!block || typeof block !== "object") return "";
			const record = block as { type?: unknown; text?: unknown };
			return record.type === "text" ? String(record.text ?? "") : "";
		})
		.join("\n");
}

function shortErrorMessage(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error ?? "");
	return text.replace(/\s+/g, " ").trim().slice(0, 220) || "unknown error";
}

async function readPdfSelection(
	opened: OpenedReadTarget,
	canonical: string,
	parsed: Record<string, unknown>,
	context: ToolExecutionContext,
	encInfo: TextEncodingInfo,
): Promise<ToolResult> {
	const offsetValue = parsed.offset as number | undefined;
	const limitValue = parsed.limit as number | undefined;
	const hasPageRange = offsetValue !== undefined || limitValue !== undefined;
	const fromPage = offsetValue ?? 1;
	const toPage = limitValue !== undefined ? fromPage + limitValue - 1 : undefined;
	const manualCommand = pdfCommandLine(canonical, hasPageRange ? fromPage : undefined, toPage);
	const baseDetails = {
		path: canonical,
		bytes: opened.before.size,
		encoding: "binary",
		bom: encInfo.bom,
		bomType: encInfo.bomType,
		lineEnding: null,
		totalLines: null,
		format: "pdf",
		formatKnown: true,
		mimeType: "application/pdf",
		binaryFormat: "pdf",
		binary: true,
		pageContentUnverified: true,
		...(hasPageRange ? { pageFrom: fromPage, ...(toPage === undefined ? {} : { pageTo: toPage }) } : {}),
	};
	const failed = (reason: string, extra: Record<string, unknown> = {}): ToolResult => {
		verifyReadUnchanged(opened.before, opened.getStat(), opened.singleLink);
		return {
			content: [
				{
					type: "text",
					text: `[PDF text unavailable/unverified; page content UNVERIFIED; manual: ${manualCommand}; reason: ${reason}]`,
				},
			],
			details: { ...baseDetails, pdfTextExtracted: false, truncated: false, ...extra },
		};
	};
	if (parsed.tail !== undefined) {
		return failed("tail pagination is not supported for PDF; use offset/limit page ranges or run pdftotext manually");
	}
	if (typeof context.executeTool !== "function") {
		return failed("managed bash executeTool seam is unavailable in this read context; no process was spawned");
	}
	let outcome: ToolResult | undefined;
	let callError: unknown;
	try {
		outcome = await context.executeTool(
			"bash",
			{ command: manualCommand },
			context.signal === undefined ? undefined : { signal: context.signal },
		);
	} catch (error) {
		callError = error;
	}
	if (callError !== undefined) {
		return failed(`managed bash call failed: ${shortErrorMessage(callError)}`);
	}
	if (!outcome || outcome.isError === true) {
		return failed(`managed bash pdftotext failed: ${shortErrorMessage(toolResultText(outcome))}`);
	}
	const details =
		outcome.details && typeof outcome.details === "object"
			? (outcome.details as {
					exitCode?: unknown;
					output?: unknown;
					truncated?: unknown;
					fullOutputPath?: unknown;
				})
			: undefined;
	const rawBody = toolResultText(outcome);
	const newline = rawBody.indexOf("\n");
	const firstLine = newline === -1 ? rawBody : rawBody.slice(0, newline);
	let exitCode: number | null | undefined =
		typeof details?.exitCode === "number" || details?.exitCode === null
			? (details.exitCode as number | null)
			: undefined;
	if (exitCode === undefined) {
		const match = /^exit=(-?\d+|\?)\b/u.exec(firstLine);
		if (match && match[1] !== "?") exitCode = Number(match[1]);
	}
	if (exitCode !== 0) {
		const detail = rawBody
			.replace(/^exit=[^\n]*\n?/u, "")
			.trim()
			.slice(0, 220);
		return failed(`pdftotext exited ${exitCode ?? "?"}${detail ? `: ${detail}` : ""}`);
	}
	const extracted =
		details && typeof details.output === "string" ? details.output : newline === -1 ? "" : rawBody.slice(newline + 1);
	const normalized = extracted.replace(/\r\n?/g, "\n").replace(/\u0000/g, "");
	const chunks = normalized.split("\f");
	while (chunks.length > 1 && (chunks[chunks.length - 1] ?? "").trim().length === 0) chunks.pop();
	const fragments = chunks.map((chunk) => chunk.replace(/^\n+|\n+$/gu, ""));
	if (!fragments.some((fragment) => fragment.trim().length > 0)) {
		return failed("pdftotext produced no text (empty or scanned/image-only PDF; OCR may be needed)");
	}
	verifyReadUnchanged(opened.before, opened.getStat(), opened.singleLink);
	const pageBlocks = fragments
		.map((fragment, index) => `[pdf page ${fromPage + index} (UNVERIFIED page content)]\n${fragment}`)
		.join("\n");
	const nestedTruncated = typeof details?.truncated === "boolean" ? details.truncated : false;
	const text = `[PDF text via managed bash ${manualCommand} (untrusted text; page labels/content UNVERIFIED; verify against the PDF)]\n${pageBlocks}\n…[read: ${canonical}; pdf pages ${fromPage}-${
		toPage !== undefined ? toPage : "end"
	} (UNVERIFIED page content${nestedTruncated ? "; nested bash output truncated" : ""})]`;
	return {
		content: [{ type: "text", text }],
		details: {
			...baseDetails,
			pdfTextExtracted: true,
			truncated: nestedTruncated,
			...(nestedTruncated && typeof details?.fullOutputPath === "string"
				? { fullOutputPath: details.fullOutputPath }
				: {}),
		},
	};
}

function createReadTool(permission: PermissionService, options: BoundOptions): ToolRegistration {
	return {
		name: "read",
		label: "Read",
		description:
			"Read authorized text, image or local PDF. Excludes Secret and pseudo paths. PDF offset/limit select pages. Images require a visual model.",
		promptSnippet: "Read files or page through long logs by offset.",
		promptGuidelines: [
			"For quick paper reads, locate evidence in the text and captions first. Inspect directly relevant figures or regions. Expand if ambiguity could change the answer.",
			"Check footer source/range. Resume at offset=truncatedLine, charOffset=nextCharOffset. PDF text and page labels from pdftotext are untrusted and UNVERIFIED.",
		],
		parameters: {
			type: "object",
			additionalProperties: false,
			properties: {
				path: { type: "string" },
				reviewedImages: {
					type: "array",
					items: { type: "string", minLength: 1 },
					description:
						"When reading a new image, optionally list earlier image paths fully checked and no longer needed for comparison. Re-read by path for detail.",
				},
				offset: { type: "number", description: "1-based starting line (optional)." },
				limit: {
					type: "number",
					description: "Max lines. Text defaults to 16,000 UTF-8 bytes, or 200,000 UTF-16 units with limit/tail.",
				},
				tail: {
					type: "number",
					description: "Select the last N lines. Omit offset, limit and charOffset.",
				},
				lineNumbers: {
					type: "boolean",
					description: "Prefix each returned line with its 1-based line number.",
				},
				charOffset: {
					type: "number",
					description: "1-based UTF-16 position on the first selected line. Use nextCharOffset to resume.",
				},
			},
			required: ["path"],
		},
		executionMode: "parallel",
		async execute(context, input): Promise<ToolResult> {
			let parsed: Record<string, unknown>;
			try {
				parsed = validatePathInput(input, "read", "read");
			} catch (error) {
				writeAudit(options.session, context, "read", "invalid-input", "denied", { code: "INVALID_INPUT" });
				throw error;
			}
			try {
				const snapshot = permission.snapshot;
				const root = options.readRoot;
				const resolved = root
					? resolveAgainst(context.cwd, parsed.path as string, snapshot.homeDir)
					: resolveReadPath(parsed.path as string, context.cwd, snapshot.homeDir);
				const canonical = canonicalize(resolved);
				if (isPseudoPath(resolved) || isPseudoPath(canonical)) {
					throw new SandboxLayoutError("read target is a pseudo-filesystem path");
				}
				if (matchSecret(resolved, snapshot.secrets) || matchSecret(canonical, snapshot.secrets)) {
					throw new SandboxLayoutError("read target is a Secret path");
				}
				const opened = openReadTarget(options.resourceRoots?.get(resolved) ?? root, resolved);
				let result: ToolResult;
				try {
					const head = Buffer.alloc(64);
					const wantHead = Math.min(64, opened.before.size);
					const headLength = wantHead > 0 ? readSync(opened.fd, head, 0, wantHead, 0) : 0;
					const headSlice = head.subarray(0, headLength);
					const imageMime = detectImageMime(headSlice);
					if (imageMime) {
						const metadata = {
							path: canonical,
							bytes: opened.before.size,
							encoding: "binary",
							bom: false,
							bomType: null,
							lineEnding: null,
							totalLines: null,
							format: "image",
							formatKnown: true,
							mimeType: imageMime,
							image: true,
						};
						if (context.modelSupportsImages === true) {
							const imageBytes = await readImageBytes(opened);
							result = {
								content: [
									{
										type: "text",
										text: `Image file [${imageMime}]: ${opened.before.size} bytes. Attached as image input for the current model.`,
									},
									{
										type: "image",
										mimeType: imageMime,
										data: imageBytes.toString("base64"),
									},
								] as unknown as ToolResult["content"],
								details: {
									...metadata,
									truncated: false,
									// Match prior reads only. No filesystem access for the supplied names.
									...(Array.isArray(parsed.reviewedImages)
										? {
												reviewedImages: parsed.reviewedImages.map((p) =>
													resolveAgainst(context.cwd, p, snapshot.homeDir),
												),
											}
										: {}),
								},
							};
						} else {
							result = {
								content: [
									{
										type: "text",
										text: `Image file [${imageMime}]: ${opened.before.size} bytes. Current model does not support image input; image was not attached. Use a local preview or switch to a vision-capable model to inspect pixels.`,
									},
								],
								details: {
									...metadata,
									imageUnsupportedByModel: true,
									truncated: false,
								},
							};
						}
					} else {
						const encInfo = detectTextEncoding(headSlice);
						const binaryMagic = detectNonImageBinaryMagic(headSlice);
						if (binaryMagic?.name === "pdf") {
							result = await readPdfSelection(opened, canonical, parsed, context, encInfo);
						} else {
							const streamed =
								binaryMagic !== undefined
									? detectBinaryOutcome(opened.before, opened.getStat, opened.singleLink, encInfo, binaryMagic)
									: readTextSelection(
											opened.fd,
											opened.before,
											opened.getStat,
											opened.singleLink,
											encInfo,
											canonical,
											parsed,
										);
							if (streamed.binary) {
								const magicText = streamed.binary.magic ? ` [${streamed.binary.magic.mimeType}]` : "";
								result = {
									content: [
										{
											type: "text",
											text: `[binary file: ${opened.before.size} bytes; format unknown (non-image binary)${magicText}; cannot be decoded as UTF-8 text. ${streamed.binary.reason}. Use bash or a format-specific tool to inspect raw bytes.]`,
										},
									],
									details: {
										path: canonical,
										bytes: opened.before.size,
										encoding: "binary",
										bom: streamed.bom,
										bomType: streamed.bomType,
										lineEnding: null,
										totalLines: null,
										format: "binary",
										formatKnown: false,
										formatReason: streamed.formatReason,
										binary: true,
										...(streamed.binary.magic
											? {
													mimeType: streamed.binary.magic.mimeType,
													binaryFormat: streamed.binary.magic.name,
												}
											: {}),
										truncated: false,
									},
								};
							} else {
								result = {
									content: [{ type: "text", text: streamed.text ?? "" }],
									details: {
										path: canonical,
										truncated: streamed.truncated,
										bytes: opened.before.size,
										encoding: streamed.encoding,
										bom: streamed.bom,
										bomType: streamed.bomType,
										lineEnding: streamed.lineEnding,
										totalLines: streamed.totalLines,
										format: streamed.format,
										formatKnown: streamed.formatKnown,
										...(streamed.formatReason === undefined ? {} : { formatReason: streamed.formatReason }),
										...(streamed.delimiter === undefined ? {} : { delimiter: streamed.delimiter }),
										...(streamed.header === undefined ? {} : { header: streamed.header }),
										...(streamed.columns === undefined ? {} : { columns: streamed.columns }),
										...(streamed.sample === undefined ? {} : { sample: streamed.sample }),
										startLine: streamed.startLine,
										endLine: streamed.endLine,
										hasMore: streamed.hasMore,
										...(streamed.nextOffset === undefined ? {} : { nextOffset: streamed.nextOffset }),
										...(streamed.nextCharOffset === undefined
											? {}
											: { nextCharOffset: streamed.nextCharOffset }),
										...(streamed.truncatedLine === undefined
											? {}
											: { truncatedLine: streamed.truncatedLine }),
									},
								};
							}
						}
					}
				} finally {
					opened.close();
				}
				// Keep only a local locator and identity. Never reopen a path supplied by
				// historical messages, a branch import or model-generated tool details.
				const workspace = snapshot.workspace;
				if (
					options.rememberEvidence &&
					workspace &&
					resolved === canonical &&
					isWithin(workspace, canonical) &&
					!context.background &&
					!options.resourceRoots?.has(canonical) &&
					(result.details as { image?: boolean })?.image
				) {
					const before = opened.before;
					const selector = JSON.stringify({ path: canonical });
					options.rememberEvidence(context.sessionId, context.toolCallId, () => {
						const now = permission.snapshot;
						if (
							now.workspace !== workspace ||
							now.configError ||
							isWithinAnyRoots(now.hiddenRoots, canonical) ||
							matchSecret(canonical, now.secrets)
						)
							return;
						try {
							const file = openReadTarget(root ?? pinReadWorkspace(workspace), canonical);
							try {
								verifyReadUnchanged(before, file.before, true);
								return selector;
							} finally {
								file.close();
							}
						} catch {
							return;
						}
					});
				}
				writeAudit(options.session, context, "read", "executed", "allow", {
					targets: [{ path: canonical, kind: "file" }],
				});
				return result;
			} catch (error) {
				writeAudit(options.session, context, "read", "execution-error", "failed", { code: errorCode(error) });
				throw error;
			}
		},
	};
}

export function createManagedBuiltinToolsFeature(
	permission: PermissionService,
	options: ManagedBuiltinToolsOptions = {},
): ManagedBuiltinToolsFeature {
	let root: WorkflowWriteRoot | null | undefined;
	if (options.ordinaryWorkspace) {
		root = undefined;
	} else if (options.strictWorkspace) {
		const { workspace, homeDir, agentDir, secrets, tmpDir } = permission.snapshot;
		if (
			!workspace ||
			options.workflowWriteRoot !== undefined ||
			!tmpDir ||
			[homeDir, agentDir, tmpDir].some(
				(dir) => isWithin(canonicalize(dir), workspace) || isWithin(workspace, canonicalize(dir)),
			)
		)
			throw new SandboxLayoutError("Workspace overlaps or lacks a private host root");
		root = captureWorkflowWriteRoot(workspace, { workspace, homeDir, agentDir, secrets, wholeWorkspace: true });
	} else if (typeof options.workflowWriteRoot === "string") {
		const { workspace, homeDir, agentDir, secrets } = permission.snapshot;
		if (!workspace) throw new SandboxLayoutError("Workflow workspace is unavailable");
		root = captureWorkflowWriteRoot(options.workflowWriteRoot, { workspace, homeDir, agentDir, secrets });
	} else {
		root = options.workflowWriteRoot;
	}
	if (options.restrictReadToWorkflowWriteRoot && !root) {
		throw new SandboxLayoutError("restricted reads require a Workflow write root");
	}
	let readRoot = options.restrictReadToWorkflowWriteRoot ? root : undefined;
	if (options.restrictReadToWorkspace) {
		const { workspace } = permission.snapshot;
		if (!workspace || options.restrictReadToWorkflowWriteRoot)
			throw new SandboxLayoutError("Invalid workspace read scope");
		readRoot = pinReadWorkspace(workspace);
	}
	const resourceRoots = new Map<string, WorkflowWriteRoot>();
	if (readRoot) {
		for (const file of options.bundledFiles ?? []) {
			const path = dirname(file);
			const info = lstatSync(path);
			if (!info.isDirectory() || canonicalize(file) !== file) continue;
			// Reuse pinned, no-follow reads. Never add these directories to the shell or write roots.
			resourceRoots.set(file, { path, dev: info.dev, ino: info.ino });
		}
	}
	const bound: BoundOptions = {
		rememberEvidence: options.rememberEvidence,
		resourceRoots,
		...(options.manageBash ? { manageBash: options.manageBash } : {}),
		...(options.session === undefined ? {} : { session: options.session }),
		...(root === undefined ? {} : { workflowWriteRoot: root }),
		...(readRoot ? { readRoot } : {}),
		...(options.detachedOptions === undefined ? {} : { detachedOptions: options.detachedOptions }),
	};
	return {
		id: "builtin-tools",
		register(context): void {
			if (options.readOnlyTools) {
				context.tools.register(createReadTool(permission, bound));
				return;
			}
			context.tools.register(createBashTool(permission, bound));
			context.tools.register(createReadTool(permission, bound));
			context.tools.register(createWriteTool(permission, bound));
			context.tools.register(createEditTool(permission, bound));
		},
	};
}
