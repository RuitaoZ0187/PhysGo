// Per-session / per-branch local UI drafts and attachment references.
//
// Storage is isolated under `${agentDir}/physgo/session-ui/<sessionId>.json`:
//  - sessionId is strictly validated (no path separators/traversal).
//  - Existing symlink components are rejected; managed directories are 0700
//    and the state file is written atomically (temp O_EXCL 0600 + rename).
//  - Corrupt JSON is fail-closed on load: an empty state plus `lastError`, with
//    the original corrupt bytes preserved as `.corrupt-<ts>` before the first
//    subsequent save overwrites the state file.
//  - Drafts are isolated by branch key (`branchKey(leafId)`) and by session id;
//    a new/forks session id therefore never inherits another session's drafts.

import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
	readSync,
	statSync,
} from "node:fs";
import { join, parse, resolve } from "node:path";
import { atomicWriteState, errorCode, errorMessage } from "./session-state-file.ts";

export interface DraftAttachment {
	path: string;
	sha256?: string;
	size?: number;
	exists?: boolean;
	kind?: "image" | "file";
}

export type DraftAttachmentInput = Pick<DraftAttachment, "path" | "sha256" | "size" | "kind">;

export type DraftImageKeys = Readonly<Record<string, string>>;
export interface SessionUiBranchState {
	/** Editor target → marker number → content-addressed screenshot. */
	imageDrafts?: Readonly<Record<string, DraftImageKeys>>;
	draft?: {
		text: string;
		updatedAt: number;
		attachments?: readonly DraftAttachment[];
	};
	discussionDrafts?: Readonly<Record<string, string>>;
}

export interface SessionUiState {
	version: 1;
	sessionId: string;
	branches: Record<string, SessionUiBranchState>;
	updatedAt: number;
}

export interface DraftAttachmentInspection {
	path: string;
	exists: boolean;
	explicit: boolean;
	kind?: "image" | "file";
	expectedSha256?: string;
	actualSha256?: string;
	changed?: boolean;
}

export interface InspectDraftAttachmentsOptions {
	exists?: (path: string) => boolean;
	readSha256?: (path: string) => string | undefined;
}

export const SESSION_UI_STATE_VERSION = 1;
export const MAX_MAIN_DRAFT_CHARS = 200_000;
export const MAX_DISCUSSION_DRAFT_CHARS = 50_000;
export const MAX_SESSION_UI_STATE_BYTES = 1024 * 1024;

const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const SAFE_BRANCH_KEY_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const MAX_SESSION_ID_LENGTH = 200;
const MAX_BRANCH_KEY_LENGTH = 200;
const MAX_ATTACHMENT_PATH_LENGTH = 4096;
const MAX_ALIAS_LENGTH = 200;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalidSessionIdMessage(sessionId: unknown): string | undefined {
	if (typeof sessionId !== "string") return "sessionId must be a string";
	if (sessionId.length === 0) return "sessionId must be non-empty";
	if (sessionId.length > MAX_SESSION_ID_LENGTH) return `sessionId exceeds ${MAX_SESSION_ID_LENGTH} characters`;
	if (!SESSION_ID_PATTERN.test(sessionId)) {
		return "sessionId must contain only alphanumerics, '-', '_', and '.' and start/end alphanumeric";
	}
	return undefined;
}

export function branchKey(leafId: string | null | undefined): string {
	if (leafId === null || leafId === undefined) return "root";
	if (typeof leafId !== "string") throw new Error("leafId must be a string, null, or undefined");
	if (leafId.includes("\0")) throw new Error("leafId must not contain NUL bytes");
	if (
		leafId.length > 0 &&
		leafId.length <= MAX_BRANCH_KEY_LENGTH &&
		SAFE_BRANCH_KEY_PATTERN.test(leafId) &&
		!(leafId in Object.prototype)
	) {
		return leafId;
	}
	return `~${Buffer.from(leafId, "utf8").toString("base64url")}`;
}

function isSafeBranchKey(key: unknown): key is string {
	return typeof key === "string" && key.length > 0 && !key.includes("\0") && !(key in Object.prototype);
}

function assertNoSymlinkAncestors(resolvedPath: string, requireFinalFile: boolean): void {
	const root = parse(resolvedPath).root;
	const segments = resolvedPath
		.slice(root.length)
		.split(/[\\/]+/)
		.filter((part) => part.length > 0);
	let current = root;
	for (let index = 0; index < segments.length; index++) {
		current = join(current, segments[index]!);
		const isFinal = index === segments.length - 1;
		let stats: ReturnType<typeof lstatSync>;
		try {
			stats = lstatSync(current);
		} catch (error) {
			if (errorCode(error) === "ENOENT") return;
			throw new Error(`cannot inspect session ui path component ${current}: ${errorMessage(error)}`);
		}
		if (stats.isSymbolicLink()) {
			throw new Error(`refusing symbolic link in session ui state path: ${current}`);
		}
		if (isFinal ? requireFinalFile : true) {
			if (isFinal) {
				if (!stats.isFile()) {
					throw new Error(`session ui state path exists but is not a regular file: ${current}`);
				}
			} else if (!stats.isDirectory()) {
				throw new Error(`session ui state path ancestor is not a directory: ${current}`);
			}
		} else if (!stats.isDirectory()) {
			throw new Error(`session ui state path ancestor is not a directory: ${current}`);
		}
	}
}

export function sessionUiStatePath(agentDir: string, sessionId: string): string {
	if (typeof agentDir !== "string" || agentDir.trim().length === 0 || agentDir.includes("\0")) {
		throw new Error("agentDir must be a non-empty path string without NUL bytes");
	}
	const sessionError = invalidSessionIdMessage(sessionId);
	if (sessionError) throw new Error(`invalid sessionId: ${sessionError}`);
	const resolvedAgentDir = resolve(agentDir);
	const statePath = join(resolvedAgentDir, "physgo", "session-ui", `${sessionId}.json`);
	assertNoSymlinkAncestors(statePath, true);
	return statePath;
}

function validateAttachmentPath(path: unknown): string {
	if (typeof path !== "string" || path.length === 0 || path.includes("\0")) {
		throw new Error("attachment path must be a non-empty string without NUL bytes");
	}
	if (path.length > MAX_ATTACHMENT_PATH_LENGTH) {
		throw new Error(`attachment path exceeds ${MAX_ATTACHMENT_PATH_LENGTH} characters`);
	}
	return path;
}

function validateAttachmentSha256(sha256: unknown): string | undefined {
	if (sha256 === undefined) return undefined;
	if (typeof sha256 !== "string" || sha256.length === 0 || sha256.length > 128 || sha256.includes("\0")) {
		throw new Error("attachment sha256 must be a non-empty string of at most 128 characters");
	}
	return sha256;
}

function validateAttachmentSize(size: unknown): number | undefined {
	if (size === undefined) return undefined;
	if (typeof size !== "number" || !Number.isFinite(size) || size < 0) {
		throw new Error("attachment size must be a finite non-negative number");
	}
	return size;
}

function validateAttachmentKind(kind: unknown): "image" | "file" | undefined {
	if (kind === undefined) return undefined;
	if (kind !== "image" && kind !== "file") {
		throw new Error("attachment kind must be 'image' or 'file'");
	}
	return kind;
}

function validateAttachmentInput(input: unknown): DraftAttachment {
	if (!isPlainObject(input)) throw new Error("attachment must be an object");
	const attachment: DraftAttachment = {
		path: validateAttachmentPath(input.path),
	};
	const sha256 = validateAttachmentSha256(input.sha256);
	if (sha256 !== undefined) attachment.sha256 = sha256;
	const size = validateAttachmentSize(input.size);
	if (size !== undefined) attachment.size = size;
	const kind = validateAttachmentKind(input.kind);
	if (kind !== undefined) attachment.kind = kind;
	return attachment;
}

function validateStoredAttachment(input: unknown): DraftAttachment {
	if (!isPlainObject(input)) throw new Error("attachment must be an object");
	const attachment: DraftAttachment = {
		path: validateAttachmentPath(input.path),
	};
	const sha256 = validateAttachmentSha256(input.sha256);
	if (sha256 !== undefined) attachment.sha256 = sha256;
	const size = validateAttachmentSize(input.size);
	if (size !== undefined) attachment.size = size;
	if (input.exists !== undefined) {
		if (typeof input.exists !== "boolean") throw new Error("attachment exists must be boolean");
		attachment.exists = input.exists;
	}
	const kind = validateAttachmentKind(input.kind);
	if (kind !== undefined) attachment.kind = kind;
	return attachment;
}

function validateAlias(alias: unknown): string {
	if (typeof alias !== "string" || alias.trim().length === 0 || alias.includes("\0")) {
		throw new Error("discussion alias must be a non-empty string without NUL bytes");
	}
	if (alias.length > MAX_ALIAS_LENGTH) {
		throw new Error(`discussion alias exceeds ${MAX_ALIAS_LENGTH} characters`);
	}
	return alias;
}

function setDraftImages(branch: SessionUiBranchState, target: string, keys?: DraftImageKeys) {
	if (!keys && !branch.imageDrafts) return;
	const next = { ...branch.imageDrafts };
	if (keys && Object.keys(keys).length) next[target] = { ...keys };
	else delete next[target];
	if (Object.keys(next).length) branch.imageDrafts = next;
	else delete branch.imageDrafts;
}

function validateBranchState(input: unknown, key: string): SessionUiBranchState {
	if (!isPlainObject(input)) throw new Error(`branch ${key} must be an object`);
	const branch: SessionUiBranchState = {};
	if (input.draft !== undefined) {
		if (!isPlainObject(input.draft)) throw new Error(`branch ${key} draft must be an object`);
		const text = input.draft.text;
		if (typeof text !== "string") throw new Error(`branch ${key} draft text must be a string`);
		if (text.length > MAX_MAIN_DRAFT_CHARS) {
			throw new Error(`branch ${key} draft text exceeds ${MAX_MAIN_DRAFT_CHARS} characters`);
		}
		const updatedAt = input.draft.updatedAt;
		if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt) || updatedAt < 0) {
			throw new Error(`branch ${key} draft updatedAt is invalid`);
		}
		const draft: NonNullable<SessionUiBranchState["draft"]> = { text, updatedAt };
		if (input.draft.attachments !== undefined) {
			if (!Array.isArray(input.draft.attachments)) {
				throw new Error(`branch ${key} draft attachments must be an array`);
			}
			const attachments = input.draft.attachments.map((item) => validateStoredAttachment(item));
			if (attachments.length > 0) draft.attachments = attachments;
		}
		branch.draft = draft;
	}
	if (input.discussionDrafts !== undefined) {
		if (!isPlainObject(input.discussionDrafts)) {
			throw new Error(`branch ${key} discussionDrafts must be an object`);
		}
		const discussions: Record<string, string> = {};
		for (const [alias, text] of Object.entries(input.discussionDrafts)) {
			validateAlias(alias);
			if (typeof text !== "string") {
				throw new Error(`branch ${key} discussion draft ${alias} must be a string`);
			}
			if (text.length > MAX_DISCUSSION_DRAFT_CHARS) {
				throw new Error(`branch ${key} discussion draft ${alias} exceeds ${MAX_DISCUSSION_DRAFT_CHARS} characters`);
			}
			discussions[alias] = text;
		}
		if (Object.keys(discussions).length > 0) branch.discussionDrafts = discussions;
	}
	if (input.imageDrafts !== undefined) {
		if (!isPlainObject(input.imageDrafts)) throw Error("Invalid draft image list");
		for (const [target, keys] of Object.entries(input.imageDrafts)) {
			if (target === "main" ? !branch.draft : !branch.discussionDrafts?.[target]) continue;
			if (!isPlainObject(keys)) throw Error("Invalid draft images");
			const images: Record<string, string> = {};
			for (const [id, ref] of Object.entries(keys)) {
				if (!/^[1-9]\d*$/.test(id) || typeof ref !== "string") throw Error("Invalid image marker");
				images[id] = ref;
			}
			setDraftImages(branch, target, images);
		}
	}
	return branch;
}

function validateSessionUiState(input: unknown, expectedSessionId: string): SessionUiState {
	if (!isPlainObject(input)) throw new Error("state root must be a JSON object");
	if (input.version !== SESSION_UI_STATE_VERSION) throw new Error("unsupported session ui state version");
	if (input.sessionId !== expectedSessionId) throw new Error("state sessionId does not match this store");
	const updatedAt = input.updatedAt;
	if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt) || updatedAt < 0) {
		throw new Error("state updatedAt is invalid");
	}
	if (!isPlainObject(input.branches)) throw new Error("state branches must be an object");
	const branches: Record<string, SessionUiBranchState> = {};
	for (const [key, value] of Object.entries(input.branches)) {
		if (!isSafeBranchKey(key)) throw new Error(`invalid branch key in state: ${key}`);
		branches[key] = validateBranchState(value, key);
	}
	return {
		version: SESSION_UI_STATE_VERSION,
		sessionId: expectedSessionId,
		branches,
		updatedAt,
	};
}

function cloneAttachment(attachment: DraftAttachment): DraftAttachment {
	return { ...attachment };
}

function cloneBranch(branch: SessionUiBranchState): SessionUiBranchState {
	const result: SessionUiBranchState = {};
	for (const [alias, keys] of Object.entries(branch.imageDrafts ?? {})) setDraftImages(result, alias, keys);
	if (branch.draft !== undefined) {
		result.draft = {
			text: branch.draft.text,
			updatedAt: branch.draft.updatedAt,
			...(branch.draft.attachments !== undefined
				? { attachments: branch.draft.attachments.map(cloneAttachment) }
				: {}),
		};
	}
	if (branch.discussionDrafts !== undefined) {
		result.discussionDrafts = { ...branch.discussionDrafts };
	}
	return result;
}

function cloneState(state: SessionUiState): SessionUiState {
	const branches: Record<string, SessionUiBranchState> = {};
	for (const [key, branch] of Object.entries(state.branches)) {
		branches[key] = cloneBranch(branch);
	}
	return {
		version: SESSION_UI_STATE_VERSION,
		sessionId: state.sessionId,
		branches,
		updatedAt: state.updatedAt,
	};
}

function branchIsEmpty(branch: SessionUiBranchState): boolean {
	return (
		branch.draft === undefined &&
		(branch.discussionDrafts === undefined || Object.keys(branch.discussionDrafts).length === 0)
	);
}

function pruneBranch(branches: Record<string, SessionUiBranchState>, key: string): void {
	const branch = branches[key];
	if (branch !== undefined && branchIsEmpty(branch)) delete branches[key];
}

type ReadStateResult =
	| { kind: "absent" }
	| { kind: "corrupt"; error: string }
	| { kind: "state"; state: SessionUiState };

function readStateFile(statePath: string, sessionId: string): ReadStateResult {
	let fd: number | undefined;
	try {
		const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
		fd = openSync(statePath, flags);
		const stat = fstatSync(fd);
		if (!stat.isFile()) return { kind: "corrupt", error: "session ui state path is not a regular file" };
		if (stat.nlink !== 1) return { kind: "corrupt", error: "session ui state file has unexpected hard links" };
		if (stat.size > MAX_SESSION_UI_STATE_BYTES) {
			return { kind: "corrupt", error: `session ui state exceeds ${MAX_SESSION_UI_STATE_BYTES} bytes` };
		}
		const chunks: Buffer[] = [];
		let total = 0;
		const buffer = Buffer.allocUnsafe(Math.min(8192, MAX_SESSION_UI_STATE_BYTES + 1));
		while (true) {
			const count = readSync(fd, buffer, 0, buffer.length, null);
			if (count === 0) break;
			total += count;
			if (total > MAX_SESSION_UI_STATE_BYTES) {
				return { kind: "corrupt", error: `session ui state exceeds ${MAX_SESSION_UI_STATE_BYTES} bytes` };
			}
			chunks.push(Buffer.from(buffer.subarray(0, count)));
		}
		const text = Buffer.concat(chunks).toString("utf8");
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			return { kind: "corrupt", error: "session ui state is not valid JSON" };
		}
		try {
			return { kind: "state", state: validateSessionUiState(parsed, sessionId) };
		} catch (error) {
			return { kind: "corrupt", error: errorMessage(error) };
		}
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT") return { kind: "absent" };
		if (code === "ELOOP") return { kind: "corrupt", error: "session ui state path is a symbolic link" };
		if (code === "EISDIR") return { kind: "corrupt", error: "session ui state path is a directory" };
		if (code === "ENOTDIR") return { kind: "corrupt", error: "session ui state parent is not a directory" };
		return { kind: "corrupt", error: `cannot read session ui state: ${errorMessage(error)}` };
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore close error during read
			}
		}
	}
}

function assertDraftTextSize(text: unknown): string {
	if (typeof text !== "string") throw new Error("draft text must be a string");
	if (text.length > MAX_MAIN_DRAFT_CHARS) {
		throw new Error(`draft text exceeds ${MAX_MAIN_DRAFT_CHARS} characters`);
	}
	return text;
}

function assertDiscussionTextSize(text: unknown): string {
	if (typeof text !== "string") throw new Error("discussion draft text must be a string");
	if (text.length > MAX_DISCUSSION_DRAFT_CHARS) {
		throw new Error(`discussion draft exceeds ${MAX_DISCUSSION_DRAFT_CHARS} characters`);
	}
	return text;
}

export function extractDraftAttachmentPaths(text: string): string[] {
	if (typeof text !== "string") throw new TypeError("text must be a string");
	const found: string[] = [];
	const seen = new Set<string>();
	const push = (raw: string): void => {
		const candidate = raw.trim();
		if (candidate.length === 0 || seen.has(candidate) || !isLocalAttachmentReference(candidate)) return;
		seen.add(candidate);
		found.push(candidate);
	};

	const quotedPattern = /(["'`])([^"'`\r\n]+)\1/g;
	const maskedRanges: Array<[number, number]> = [];
	for (let match = quotedPattern.exec(text); match !== null; match = quotedPattern.exec(text)) {
		const content = match[2]!.trim();
		if (isLocalAttachmentReference(content)) {
			push(content);
			maskedRanges.push([match.index, match.index + match[0]!.length]);
		}
	}
	let masked = text;
	for (let index = maskedRanges.length - 1; index >= 0; index--) {
		const [start, end] = maskedRanges[index]!;
		masked = `${masked.slice(0, start)}${" ".repeat(end - start)}${masked.slice(end)}`;
	}
	const tokenPattern = /[^\s"'`<>()[\]{}]+/g;
	for (let match = tokenPattern.exec(masked); match !== null; match = tokenPattern.exec(masked)) {
		let token = match[0]!;
		if (token.startsWith("@")) token = token.slice(1);
		token = token.replace(/[.,;:!?，。；：！？]+$/u, "");
		push(token);
	}
	return found;
}

const IMAGE_ATTACHMENT_EXTENSIONS = new Set([
	".png",
	".jpg",
	".jpeg",
	".gif",
	".webp",
	".bmp",
	".tif",
	".tiff",
	".svg",
]);

/** Snapshot explicit/inferred attachment metadata when a draft is saved. */
export function snapshotDraftAttachments(text: string): DraftAttachmentInput[] {
	const attachments: DraftAttachmentInput[] = [];
	for (const path of extractDraftAttachmentPaths(text)) {
		const base: DraftAttachmentInput = { path };
		try {
			const stat = statSync(path);
			if (!stat.isFile() || stat.size > 64 * 1024 * 1024) {
				attachments.push(base);
				continue;
			}
			const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
			attachments.push({
				path,
				sha256,
				size: stat.size,
				kind: IMAGE_ATTACHMENT_EXTENSIONS.has(parse(path).ext.toLowerCase()) ? "image" : "file",
			});
		} catch {
			attachments.push(base);
		}
	}
	return attachments;
}

function isLocalAttachmentReference(value: string): boolean {
	if (value.length === 0 || value.includes("\0") || value.includes("\n") || value.includes("\r")) return false;
	if (/(^|[\\/])pi-clipboard-[A-Za-z0-9._-]+/i.test(value)) return true;
	if (value.startsWith("/") && value.length > 1) return true;
	if (/^[A-Za-z]:[\\/]/.test(value)) return true;
	if (value.startsWith("~/") || value.startsWith("~\\")) return true;
	return false;
}

function collectDraftAttachmentPaths(
	branch: SessionUiBranchState | undefined,
): Array<{ path: string; attachment?: DraftAttachment }> {
	if (branch?.draft === undefined) return [];
	const ordered: Array<{ path: string; attachment?: DraftAttachment }> = [];
	const byPath = new Map<string, DraftAttachment | undefined>();
	for (const attachment of branch.draft.attachments ?? []) {
		if (!byPath.has(attachment.path)) {
			byPath.set(attachment.path, attachment);
			ordered.push({ path: attachment.path, attachment });
		}
	}
	for (const path of extractDraftAttachmentPaths(branch.draft.text)) {
		if (!byPath.has(path)) {
			byPath.set(path, undefined);
			ordered.push({ path });
		}
	}
	return ordered;
}

function defaultExists(path: string): boolean {
	return existsSync(path);
}

function defaultReadSha256(path: string): string | undefined {
	try {
		return createHash("sha256").update(readFileSync(path)).digest("hex");
	} catch {
		return undefined;
	}
}

export function inspectDraftAttachments(
	branch: SessionUiBranchState,
	options?: InspectDraftAttachmentsOptions,
): DraftAttachmentInspection[] {
	const existsFn = options?.exists ?? defaultExists;
	const readSha256 = options?.readSha256 ?? defaultReadSha256;
	const entries = collectDraftAttachmentPaths(branch);
	const result: DraftAttachmentInspection[] = [];
	for (const entry of entries) {
		const exists = Boolean(existsFn(entry.path));
		const inspection: DraftAttachmentInspection = {
			path: entry.path,
			exists,
			explicit: entry.attachment !== undefined,
		};
		if (entry.attachment?.kind !== undefined) inspection.kind = entry.attachment.kind;
		if (entry.attachment?.sha256 !== undefined) {
			inspection.expectedSha256 = entry.attachment.sha256;
			if (exists) {
				const actual = readSha256(entry.path);
				if (actual !== undefined) {
					inspection.actualSha256 = actual;
					inspection.changed = actual !== entry.attachment.sha256;
				}
			}
		}
		result.push(inspection);
	}
	return result;
}

export function missingDraftAttachments(branch: SessionUiBranchState, exists?: (path: string) => boolean): string[] {
	const existsFn = exists ?? defaultExists;
	if (branch?.draft === undefined) return [];
	const missing: string[] = [];
	for (const entry of collectDraftAttachmentPaths(branch)) {
		if (!existsFn(entry.path)) missing.push(entry.path);
	}
	return missing;
}

export class SessionUiStore {
	readonly path: string;
	private readonly sessionId: string;
	private state: SessionUiState;
	private error: string | undefined;
	private corruptBackupPending = false;

	constructor(options: { agentDir: string; sessionId: string }) {
		if (!isPlainObject(options)) throw new Error("SessionUiStore options must be an object");
		const { agentDir, sessionId } = options;
		if (typeof agentDir !== "string" || agentDir.trim().length === 0 || agentDir.includes("\0")) {
			throw new Error("agentDir must be a non-empty path string without NUL bytes");
		}
		const sessionError = invalidSessionIdMessage(sessionId);
		if (sessionError) throw new Error(`invalid sessionId: ${sessionError}`);
		const resolvedAgentDir = resolve(agentDir);
		this.sessionId = sessionId;
		this.path = sessionUiStatePath(resolvedAgentDir, sessionId);
		this.state = {
			version: SESSION_UI_STATE_VERSION,
			sessionId,
			branches: {},
			updatedAt: Date.now(),
		};
		this.loadExisting();
	}

	get lastError(): string | undefined {
		return this.error;
	}

	private loadExisting(): void {
		const result = readStateFile(this.path, this.sessionId);
		if (result.kind === "absent") {
			this.error = undefined;
			this.corruptBackupPending = false;
			return;
		}
		if (result.kind === "corrupt") {
			this.error = result.error;
			this.corruptBackupPending = true;
			return;
		}
		this.state = result.state;
		this.error = undefined;
		this.corruptBackupPending = false;
	}

	private commit(candidate: SessionUiState): void {
		const serialized = `${JSON.stringify(candidate, null, 2)}\n`;
		if (Buffer.byteLength(serialized, "utf8") > MAX_SESSION_UI_STATE_BYTES) {
			throw new Error(`session ui state exceeds ${MAX_SESSION_UI_STATE_BYTES} bytes`);
		}
		atomicWriteState("ui", this.path, serialized, this.corruptBackupPending);
		this.state = candidate;
		this.corruptBackupPending = false;
		this.error = undefined;
	}

	private runMutation<T>(operation: () => T): T {
		try {
			return operation();
		} catch (error) {
			const message = errorMessage(error);
			this.error = message;
			throw error instanceof Error ? error : new Error(message);
		}
	}

	get(leafId?: string | null): SessionUiBranchState | undefined {
		const key = branchKey(leafId);
		const branch = this.state.branches[key];
		return branch === undefined ? undefined : cloneBranch(branch);
	}

	snapshot(): SessionUiState {
		return cloneState(this.state);
	}

	getDiscussionDrafts(leafId?: string | null): Record<string, string> {
		const key = branchKey(leafId);
		const branch = this.state.branches[key];
		return branch?.discussionDrafts === undefined ? {} : { ...branch.discussionDrafts };
	}

	saveMainDraft(
		leafId: string | null | undefined,
		text: string,
		attachments?: readonly DraftAttachmentInput[],
		images?: DraftImageKeys,
	): void {
		this.runMutation(() => {
			const key = branchKey(leafId);
			const validatedText = assertDraftTextSize(text);
			let normalizedAttachments: DraftAttachment[] | undefined;
			if (attachments !== undefined) {
				if (!Array.isArray(attachments)) throw new Error("attachments must be an array");
				normalizedAttachments = attachments.map((item) => validateAttachmentInput(item));
				if (normalizedAttachments.length === 0) normalizedAttachments = undefined;
			}
			const clearing = validatedText.length === 0 && normalizedAttachments === undefined;
			const candidate = cloneState(this.state);
			if (clearing) {
				const branch = candidate.branches[key];
				if (branch?.draft === undefined) return;
				delete branch.draft;
				setDraftImages(branch, "main");
				pruneBranch(candidate.branches, key);
			} else {
				const now = Date.now();
				const branch = candidate.branches[key] ?? {};
				setDraftImages(branch, "main", images);
				branch.draft = {
					text: validatedText,
					updatedAt: now,
					...(normalizedAttachments !== undefined ? { attachments: normalizedAttachments } : {}),
				};
				candidate.branches[key] = branch;
			}
			candidate.updatedAt = Date.now();
			this.commit(candidate);
		});
	}

	clearMainDraft(leafId: string | null | undefined): void {
		this.runMutation(() => {
			const key = branchKey(leafId);
			const candidate = cloneState(this.state);
			const branch = candidate.branches[key];
			if (branch?.draft === undefined) return;
			delete branch.draft;
			setDraftImages(branch, "main");
			pruneBranch(candidate.branches, key);
			candidate.updatedAt = Date.now();
			this.commit(candidate);
		});
	}

	saveDiscussionDraft(leafId: string | null | undefined, alias: string, text: string, images?: DraftImageKeys): void {
		this.runMutation(() => {
			const key = branchKey(leafId);
			const validatedAlias = validateAlias(alias);
			const validatedText = assertDiscussionTextSize(text);
			const candidate = cloneState(this.state);
			if (validatedText.length === 0) {
				const branch = candidate.branches[key];
				if (branch?.discussionDrafts === undefined || !Object.hasOwn(branch.discussionDrafts, validatedAlias)) {
					return;
				}
				const discussions = { ...branch.discussionDrafts };
				delete discussions[validatedAlias];
				setDraftImages(branch, validatedAlias);
				if (Object.keys(discussions).length === 0) delete branch.discussionDrafts;
				else branch.discussionDrafts = discussions;
				pruneBranch(candidate.branches, key);
			} else {
				const branch = candidate.branches[key] ?? {};
				setDraftImages(branch, validatedAlias, images);
				branch.discussionDrafts = {
					...(branch.discussionDrafts ?? {}),
					[validatedAlias]: validatedText,
				};
				candidate.branches[key] = branch;
			}
			candidate.updatedAt = Date.now();
			this.commit(candidate);
		});
	}

	clearDiscussionDraft(leafId: string | null | undefined, alias: string): void {
		this.saveDiscussionDraft(leafId, alias, "");
	}
}
