// Per-session / per-branch model context state: current leaf, model/thinking
// selection per branch and session, and session-file fingerprints for
// external-change checks.
//
// Storage is isolated under `${agentDir}/physgo/session-context/<sessionId>.json`:
//  - sessionId is strictly validated (no path separators/traversal).
//  - Existing symlink components are rejected; managed directories are 0700
//    and the state file is written atomically (temp O_EXCL 0600 + rename).
//  - Corrupt JSON (or invalid state shape) is fail-closed on load: an empty
//    state plus `lastError`, with the original corrupt bytes preserved as
//    `.corrupt-<ts>` before the first subsequent save overwrites the file.
//  - Model selections are isolated per session id and per branch. Fork/clone/
//    import create a fresh session id and therefore never inherit selections
//    from their parent.
//  - Branch keys are encoded without relying on other modules so prototype-like
//    leaf ids (`__proto__`, `constructor`, ...) can never pollute prototypes.

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join, parse, resolve } from "node:path";
import { atomicWriteState, errorCode, errorMessage } from "./session-state-file.ts";

export const SESSION_CONTEXT_VERSION = 1;
export const MAX_SESSION_CONTEXT_BYTES = 256 * 1024;
export const MAX_SELECTION_FIELD_LENGTH = 200;
export const MAX_LEAF_ID_LENGTH = 500;
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const THINKING_LEVEL_SET: ReadonlySet<string> = new Set(THINKING_LEVELS);

const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const SAFE_BRANCH_KEY_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const ENCODED_BRANCH_KEY_PATTERN = /^~[A-Za-z0-9_-]{2,}$/;
const MAX_SESSION_ID_LENGTH = 200;
const MAX_BRANCH_KEY_LENGTH = 200;
const MAX_STORED_BRANCH_KEY_LENGTH = 1024;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

export interface ModelSelection {
	provider: string;
	model: string;
	thinking?: string;
}

export interface SessionLeafState {
	id: string | null;
	updatedAt: number;
}

export interface SessionContextState {
	version: 1;
	sessionId: string;
	updatedAt: number;
	leaf?: SessionLeafState;
	sessionModel?: ModelSelection;
	modelsByLeaf?: Record<string, ModelSelection>;
	lastOpenedAt?: number;
}

export interface SessionFileFingerprint {
	dev: number;
	ino: number;
	size: number;
	mtimeMs: number;
}

export interface SessionContextStoreOptions {
	agentDir: string;
	sessionId: string;
	now?: () => number;
}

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

function validateTimestamp(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new Error(`${label} must be a finite non-negative number`);
	}
	return value;
}

function validateLeafId(value: unknown): string | null {
	if (value === null) return null;
	if (typeof value !== "string") throw new Error("leafId must be a string or null");
	if (value.length === 0) throw new Error("leafId must be non-empty when a string");
	if (value.includes("\0")) throw new Error("leafId must not contain NUL bytes");
	if (value.length > MAX_LEAF_ID_LENGTH) throw new Error(`leafId exceeds ${MAX_LEAF_ID_LENGTH} characters`);
	return value;
}

/**
 * Encode a leaf id into a safe object key. `null`/`undefined` map to the root
 * key `"root"`; strings that would collide with Object.prototype or contain
 * characters outside the safe pattern are encoded as `~<base64url>`.
 */
export function sessionContextLeafKey(leafId: string | null | undefined): string {
	if (leafId === null || leafId === undefined) return "root";
	if (typeof leafId !== "string") throw new Error("leafId must be a string, null, or undefined");
	if (leafId.length === 0) throw new Error("leafId must be non-empty when a string");
	if (leafId.includes("\0")) throw new Error("leafId must not contain NUL bytes");
	if (leafId.length > MAX_LEAF_ID_LENGTH) throw new Error(`leafId exceeds ${MAX_LEAF_ID_LENGTH} characters`);
	if (
		leafId.length <= MAX_BRANCH_KEY_LENGTH &&
		SAFE_BRANCH_KEY_PATTERN.test(leafId) &&
		leafId !== "prototype" &&
		!(leafId in Object.prototype)
	) {
		return leafId;
	}
	return `~${Buffer.from(leafId, "utf8").toString("base64url")}`;
}

function isSafeStoredLeafKey(key: unknown): key is string {
	if (typeof key !== "string" || key.length === 0 || key.includes("\0")) return false;
	if (key.length > MAX_STORED_BRANCH_KEY_LENGTH) return false;
	if (key === "__proto__" || key === "constructor" || key === "prototype") return false;
	if (key in Object.prototype) return false;
	if (key === "root") return true;
	if (key.length <= MAX_BRANCH_KEY_LENGTH && SAFE_BRANCH_KEY_PATTERN.test(key)) return true;
	return ENCODED_BRANCH_KEY_PATTERN.test(key);
}

function normalizeSelectionField(value: unknown, field: "provider" | "model", context: string): string {
	if (typeof value !== "string") throw new Error(`${context} ${field} must be a string`);
	if (value.length === 0) throw new Error(`${context} ${field} must be non-empty`);
	if (value.includes("\0")) throw new Error(`${context} ${field} must not contain NUL bytes`);
	if (CONTROL_CHAR_PATTERN.test(value)) throw new Error(`${context} ${field} must not contain control characters`);
	const trimmed = value.trim();
	if (trimmed.length === 0) throw new Error(`${context} ${field} must be non-empty`);
	if (trimmed.length > MAX_SELECTION_FIELD_LENGTH) {
		throw new Error(`${context} ${field} exceeds ${MAX_SELECTION_FIELD_LENGTH} characters`);
	}
	return trimmed;
}

function normalizeThinking(value: unknown, context: string): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new Error(`${context} thinking must be a string`);
	const trimmed = value.trim();
	if (trimmed.length === 0) throw new Error(`${context} thinking must be non-empty`);
	if (!THINKING_LEVEL_SET.has(trimmed)) {
		throw new Error(`${context} thinking must be one of ${THINKING_LEVELS.join(", ")}`);
	}
	return trimmed;
}

function normalizeModelSelection(input: unknown, context = "model selection"): ModelSelection {
	if (!isPlainObject(input)) throw new Error(`${context} must be an object`);
	const provider = normalizeSelectionField(input.provider, "provider", context);
	const model = normalizeSelectionField(input.model, "model", context);
	const thinking = normalizeThinking(input.thinking, context);
	return thinking === undefined ? { provider, model } : { provider, model, thinking };
}

function cloneModelSelection(selection: ModelSelection): ModelSelection {
	return selection.thinking === undefined
		? { provider: selection.provider, model: selection.model }
		: { provider: selection.provider, model: selection.model, thinking: selection.thinking };
}

function cloneState(state: SessionContextState): SessionContextState {
	const copy: SessionContextState = {
		version: SESSION_CONTEXT_VERSION,
		sessionId: state.sessionId,
		updatedAt: state.updatedAt,
	};
	if (state.leaf !== undefined) {
		copy.leaf = { id: state.leaf.id, updatedAt: state.leaf.updatedAt };
	}
	if (state.sessionModel !== undefined) {
		copy.sessionModel = cloneModelSelection(state.sessionModel);
	}
	if (state.modelsByLeaf !== undefined && Object.keys(state.modelsByLeaf).length > 0) {
		const models: Record<string, ModelSelection> = {};
		for (const [key, model] of Object.entries(state.modelsByLeaf)) {
			models[key] = cloneModelSelection(model);
		}
		copy.modelsByLeaf = models;
	}
	if (state.lastOpenedAt !== undefined) copy.lastOpenedAt = state.lastOpenedAt;
	return copy;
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
			throw new Error(`cannot inspect session context path component ${current}: ${errorMessage(error)}`);
		}
		if (stats.isSymbolicLink()) {
			throw new Error(`refusing symbolic link in session context state path: ${current}`);
		}
		if (isFinal) {
			if (requireFinalFile && !stats.isFile()) {
				throw new Error(`session context state path exists but is not a regular file: ${current}`);
			}
			if (!requireFinalFile && !stats.isDirectory()) {
				throw new Error(`session context state path exists but is not a directory: ${current}`);
			}
		} else if (!stats.isDirectory()) {
			throw new Error(`session context state path ancestor is not a directory: ${current}`);
		}
	}
}

export function sessionContextPath(agentDir: string, sessionId: string): string {
	if (typeof agentDir !== "string" || agentDir.trim().length === 0 || agentDir.includes("\0")) {
		throw new Error("agentDir must be a non-empty path string without NUL bytes");
	}
	const sessionError = invalidSessionIdMessage(sessionId);
	if (sessionError) throw new Error(`invalid sessionId: ${sessionError}`);
	const resolvedAgentDir = resolve(agentDir);
	const statePath = join(resolvedAgentDir, "physgo", "session-context", `${sessionId}.json`);
	assertNoSymlinkAncestors(statePath, true);
	return statePath;
}

type ReadStateResult =
	| { kind: "absent" }
	| { kind: "corrupt"; error: string }
	| { kind: "state"; state: SessionContextState };

function validateStoredState(input: unknown, expectedSessionId: string): SessionContextState {
	if (!isPlainObject(input)) throw new Error("state root must be a JSON object");
	if (input.version !== SESSION_CONTEXT_VERSION) throw new Error("unsupported session context state version");
	if (input.sessionId !== expectedSessionId) throw new Error("state sessionId does not match this store");
	const updatedAt = validateTimestamp(input.updatedAt, "state updatedAt");
	const state: SessionContextState = {
		version: SESSION_CONTEXT_VERSION,
		sessionId: expectedSessionId,
		updatedAt,
	};
	if (input.leaf !== undefined) {
		if (!isPlainObject(input.leaf)) throw new Error("state leaf must be an object");
		const leafId = validateLeafId(input.leaf.id);
		const leafUpdatedAt = validateTimestamp(input.leaf.updatedAt, "state leaf updatedAt");
		state.leaf = { id: leafId, updatedAt: leafUpdatedAt };
	}
	if (input.sessionModel !== undefined) {
		state.sessionModel = normalizeModelSelection(input.sessionModel, "state sessionModel");
	}
	if (input.modelsByLeaf !== undefined) {
		if (!isPlainObject(input.modelsByLeaf)) throw new Error("state modelsByLeaf must be an object");
		const models: Record<string, ModelSelection> = {};
		for (const [key, value] of Object.entries(input.modelsByLeaf)) {
			if (!isSafeStoredLeafKey(key)) throw new Error(`invalid modelsByLeaf key in state: ${key}`);
			models[key] = normalizeModelSelection(value, `state modelsByLeaf[${key}]`);
		}
		if (Object.keys(models).length > 0) state.modelsByLeaf = models;
	}
	if (input.lastOpenedAt !== undefined) {
		state.lastOpenedAt = validateTimestamp(input.lastOpenedAt, "state lastOpenedAt");
	}
	return state;
}

function readStateFile(statePath: string, sessionId: string): ReadStateResult {
	let fd: number | undefined;
	try {
		const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
		fd = openSync(statePath, flags);
		const stat = fstatSync(fd);
		if (!stat.isFile()) return { kind: "corrupt", error: "session context state path is not a regular file" };
		if (stat.nlink !== 1) return { kind: "corrupt", error: "session context state file has unexpected hard links" };
		if (stat.size > MAX_SESSION_CONTEXT_BYTES) {
			return { kind: "corrupt", error: `session context state exceeds ${MAX_SESSION_CONTEXT_BYTES} bytes` };
		}
		const chunks: Buffer[] = [];
		let total = 0;
		const buffer = Buffer.allocUnsafe(Math.min(8192, MAX_SESSION_CONTEXT_BYTES + 1));
		while (true) {
			const count = readSync(fd, buffer, 0, buffer.length, null);
			if (count === 0) break;
			total += count;
			if (total > MAX_SESSION_CONTEXT_BYTES) {
				return { kind: "corrupt", error: `session context state exceeds ${MAX_SESSION_CONTEXT_BYTES} bytes` };
			}
			chunks.push(Buffer.from(buffer.subarray(0, count)));
		}
		const text = Buffer.concat(chunks).toString("utf8");
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			return { kind: "corrupt", error: "session context state is not valid JSON" };
		}
		try {
			return { kind: "state", state: validateStoredState(parsed, sessionId) };
		} catch (error) {
			return { kind: "corrupt", error: errorMessage(error) };
		}
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT") return { kind: "absent" };
		if (code === "ELOOP") return { kind: "corrupt", error: "session context state path is a symbolic link" };
		if (code === "EISDIR") return { kind: "corrupt", error: "session context state path is a directory" };
		if (code === "ENOTDIR") return { kind: "corrupt", error: "session context state parent is not a directory" };
		return { kind: "corrupt", error: `cannot read session context state: ${errorMessage(error)}` };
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

function tryNormalizeThinking(value: unknown): string | undefined {
	try {
		return normalizeThinking(value, "branch");
	} catch {
		return undefined;
	}
}

/**
 * Recover a model/thinking selection from the latest `model_change` entry in
 * the current branch path (oldest → newest, as returned by Pi SessionManager).
 * Only valid provider/model/thinking values are accepted; invalid entries are
 * skipped in favour of older ones. Returns undefined when no valid entry exists.
 */
export function modelSelectionFromBranch(branch: readonly unknown[]): ModelSelection | undefined {
	if (!Array.isArray(branch)) throw new TypeError("branch must be an array");
	let provider: string | undefined;
	let model: string | undefined;
	let thinking: string | undefined;
	let thinkingFound = false;
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (!isPlainObject(entry)) continue;
		if (!thinkingFound) {
			if (entry.type === "thinking_level_change") {
				const candidate = tryNormalizeThinking(entry.thinkingLevel);
				if (candidate !== undefined) {
					thinking = candidate;
					thinkingFound = true;
				}
			} else if (entry.type === "model_change" && entry.thinkingLevel !== undefined) {
				const candidate = tryNormalizeThinking(entry.thinkingLevel);
				if (candidate !== undefined) {
					thinking = candidate;
					thinkingFound = true;
				}
			}
		}
		if (provider === undefined || model === undefined) {
			if (entry.type === "model_change") {
				const rawModel =
					typeof entry.modelId === "string" && entry.modelId.trim().length > 0 ? entry.modelId : entry.model;
				try {
					const parsedProvider = normalizeSelectionField(entry.provider, "provider", "branch");
					const parsedModel = normalizeSelectionField(rawModel, "model", "branch");
					provider = parsedProvider;
					model = parsedModel;
				} catch {
					// ignore invalid model_change entry; continue to older entries
				}
			}
		}
		if (provider !== undefined && model !== undefined && thinkingFound) break;
	}
	if (provider === undefined || model === undefined) return undefined;
	return thinking === undefined ? { provider, model } : { provider, model, thinking };
}

/**
 * Lstat-based fingerprint of a session file. Never follows symbolic links;
 * returns undefined when the path is missing, a symlink, or not a regular file.
 */
export function sessionFileFingerprint(sessionFile: string): SessionFileFingerprint | undefined {
	if (typeof sessionFile !== "string" || sessionFile.trim().length === 0 || sessionFile.includes("\0")) {
		throw new Error("sessionFile must be a non-empty path string without NUL bytes");
	}
	let stats: ReturnType<typeof lstatSync>;
	try {
		stats = lstatSync(sessionFile);
	} catch {
		return undefined;
	}
	if (stats.isSymbolicLink() || !stats.isFile()) return undefined;
	return {
		dev: stats.dev,
		ino: stats.ino,
		size: stats.size,
		mtimeMs: stats.mtimeMs,
	};
}

export const takeSessionFingerprint = sessionFileFingerprint;

function validateFingerprintBaseline(value: unknown): SessionFileFingerprint {
	if (!isPlainObject(value)) throw new Error("baseline fingerprint must be an object");
	const dev = validateFingerprintNumber(value.dev, "baseline dev");
	const ino = validateFingerprintNumber(value.ino, "baseline ino");
	const size = validateFingerprintNumber(value.size, "baseline size");
	const mtimeMs = validateFingerprintNumber(value.mtimeMs, "baseline mtimeMs");
	return { dev, ino, size, mtimeMs };
}

function validateFingerprintNumber(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new Error(`${label} must be a finite non-negative number`);
	}
	return value;
}

/**
 * External-change check. A missing baseline (`undefined`/`null`) returns false
 * (nothing to compare against). With a baseline, a missing/symlinked/non-
 * regular file, or any change in dev, ino, size or mtimeMs counts as changed.
 */
export function hasSessionChanged(sessionFile: string, baseline: SessionFileFingerprint | undefined | null): boolean {
	const current = sessionFileFingerprint(sessionFile);
	if (baseline === undefined || baseline === null) return false;
	const expected = validateFingerprintBaseline(baseline);
	if (current === undefined) return true;
	return (
		current.dev !== expected.dev ||
		current.ino !== expected.ino ||
		current.size !== expected.size ||
		current.mtimeMs !== expected.mtimeMs
	);
}

export class SessionContextStore {
	readonly path: string;
	private readonly sessionId: string;
	private readonly now: () => number;
	private state: SessionContextState;
	private error: string | undefined;
	private corruptBackupPending = false;

	constructor(options: SessionContextStoreOptions) {
		if (!isPlainObject(options)) throw new Error("SessionContextStore options must be an object");
		const { agentDir, sessionId, now } = options;
		if (typeof agentDir !== "string" || agentDir.trim().length === 0 || agentDir.includes("\0")) {
			throw new Error("agentDir must be a non-empty path string without NUL bytes");
		}
		const sessionError = invalidSessionIdMessage(sessionId);
		if (sessionError) throw new Error(`invalid sessionId: ${sessionError}`);
		if (now !== undefined && typeof now !== "function") throw new Error("now must be a function");
		this.sessionId = sessionId;
		this.now = now ?? (() => Date.now());
		const resolvedAgentDir = resolve(agentDir);
		this.path = sessionContextPath(resolvedAgentDir, sessionId);
		const initialTime = this.currentTime();
		this.state = {
			version: SESSION_CONTEXT_VERSION,
			sessionId,
			updatedAt: initialTime,
			lastOpenedAt: initialTime,
		};
		this.loadExisting();
	}

	get lastError(): string | undefined {
		return this.error;
	}

	private currentTime(): number {
		const value = this.now();
		return validateTimestamp(value, "now() result");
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

	private commit(candidate: SessionContextState, timestamp: number): void {
		const normalized = cloneState(candidate);
		normalized.updatedAt = timestamp;
		normalized.lastOpenedAt = timestamp;
		const serialized = `${JSON.stringify(normalized, null, 2)}\n`;
		if (Buffer.byteLength(serialized, "utf8") > MAX_SESSION_CONTEXT_BYTES) {
			throw new Error(`session context state exceeds ${MAX_SESSION_CONTEXT_BYTES} bytes`);
		}
		atomicWriteState("context", this.path, serialized, this.corruptBackupPending);
		this.state = normalized;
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

	getLeaf(): string | null | undefined {
		return this.state.leaf === undefined ? undefined : this.state.leaf.id;
	}

	saveLeaf(leafId: string | null): void {
		this.runMutation(() => {
			const validated = validateLeafId(leafId);
			const timestamp = this.currentTime();
			const candidate = cloneState(this.state);
			candidate.leaf = { id: validated, updatedAt: timestamp };
			this.commit(candidate, timestamp);
		});
	}

	clearLeaf(): void {
		this.runMutation(() => {
			if (this.state.leaf === undefined) return;
			const timestamp = this.currentTime();
			const candidate = cloneState(this.state);
			delete candidate.leaf;
			this.commit(candidate, timestamp);
		});
	}

	getLeafModel(leafId?: string | null): ModelSelection | undefined {
		const effectiveLeaf = leafId === undefined ? (this.state.leaf === undefined ? null : this.state.leaf.id) : leafId;
		const key = sessionContextLeafKey(effectiveLeaf);
		const models = this.state.modelsByLeaf;
		const fromLeaf = models !== undefined && Object.hasOwn(models, key) ? models[key] : undefined;
		return fromLeaf === undefined ? undefined : cloneModelSelection(fromLeaf);
	}

	getModel(leafId?: string | null): ModelSelection | undefined {
		const selection = this.getLeafModel(leafId) ?? this.state.sessionModel;
		return selection === undefined ? undefined : cloneModelSelection(selection);
	}

	saveModel(leafId: string | null | undefined, selection: ModelSelection): void {
		this.runMutation(() => {
			const key = sessionContextLeafKey(leafId);
			const model = normalizeModelSelection(selection);
			const timestamp = this.currentTime();
			const candidate = cloneState(this.state);
			const models = candidate.modelsByLeaf ?? {};
			models[key] = cloneModelSelection(model);
			candidate.modelsByLeaf = models;
			candidate.sessionModel = cloneModelSelection(model);
			this.commit(candidate, timestamp);
		});
	}

	saveSessionModel(selection: ModelSelection): void {
		this.runMutation(() => {
			const model = normalizeModelSelection(selection);
			const timestamp = this.currentTime();
			const candidate = cloneState(this.state);
			candidate.sessionModel = cloneModelSelection(model);
			this.commit(candidate, timestamp);
		});
	}

	get(): SessionContextState {
		return cloneState(this.state);
	}

	snapshot(): SessionContextState {
		return cloneState(this.state);
	}
}
