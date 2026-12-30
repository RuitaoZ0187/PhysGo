// Phase 3 1B explicit session lifecycle storage helper.
//
// This slice wraps Pi's persistent SessionManager static API with explicit
// cwd/agentDir paths only: sessions always live under `${agentDir}/sessions`
// and never fall back to the real user home (~/.pi). It is storage-only; CLI
// and runtime wiring are intentionally out of scope. When a host later wires
// fork/resume into a live runtime session, it should run the swap inside
// `runtime.runSessionTransition(...)` so lifecycle hooks and busy guards apply.

import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { findWorkspaceSessionFile, SESSION_ID_PATTERN, sessionDirectoryExists } from "./session-browser.ts";
import { acquireSessionWriteLock } from "./session-lock.ts";

export type SessionLifecycleAction = "new" | "resume" | "fork";

export interface SessionLifecycleOptions {
	/** Explicit workspace stored in the session header and used for discovery. */
	readonly cwd: string;
	/** Explicit agent directory; sessions are stored in `${agentDir}/sessions`. */
	readonly agentDir: string;
	/** Lifecycle action to open a persistent session manager for. */
	readonly action: SessionLifecycleAction;
	/**
	 * Resume: exact session id to open (required).
	 * New/fork: optional explicit id for the newly created session.
	 */
	readonly sessionId?: string;
	/** Fork: exact parent session id to branch from (required). */
	readonly parentSessionId?: string;
}

export interface SessionLifecycleResult {
	readonly action: SessionLifecycleAction;
	/** Persistent SessionManager bound to the explicit sessions directory. */
	readonly manager: SessionManager;
	readonly sessionId: string;
	/** Absolute path to the persisted (or immediately persisted for `new`) session file. */
	readonly sessionFile: string;
	/** Absolute explicit sessions directory: `${agentDir}/sessions`. */
	readonly sessionDir: string;
	readonly cwd: string;
	readonly agentDir: string;
	/** Fork only: absolute path of the parent session file that was branched from. */
	readonly parentSessionFile?: string;
}

function requireNonEmptyString(value: unknown, label: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`session lifecycle ${label} is required`);
	}
	return value.trim();
}

function requireSessionId(value: unknown, label: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`session lifecycle ${label} must be a non-empty string`);
	}
	if (!SESSION_ID_PATTERN.test(value)) {
		throw new Error(
			`invalid session id for ${label}: must contain only alphanumeric characters, '-', '_', and '.', and start/end with an alphanumeric character`,
		);
	}
	return value;
}

function requireExistingDirectory(path: string, label: string): void {
	let stats: ReturnType<typeof statSync>;
	try {
		stats = statSync(path);
	} catch {
		throw new Error(`session lifecycle ${label} does not exist: ${path}`);
	}
	if (!stats.isDirectory()) {
		throw new Error(`session lifecycle ${label} is not a directory: ${path}`);
	}
}

function requireSessionsDirectory(sessionsDir: string): void {
	if (!sessionDirectoryExists(sessionsDir)) {
		throw new Error(`session lifecycle sessions directory does not exist: ${sessionsDir}`);
	}
}

function ensureSessionsDirectory(sessionsDir: string): void {
	if (!sessionDirectoryExists(sessionsDir)) {
		mkdirSync(sessionsDir, { mode: 0o700, recursive: true });
		requireSessionsDirectory(sessionsDir);
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// Pi filenames include a timestamp. Two creations of the same explicit ID
// can otherwise pass discovery together and publish to different filenames.
function withAvailableId<T>(cwd: string, sessionsDir: string, id: string | undefined, create: () => T): T {
	if (id === undefined) return create();
	const lock = acquireSessionWriteLock({ sessionFile: join(sessionsDir, `.create-${id}`), sessionId: id });
	if (!lock.ok) throw new Error(lock.reason === "held" ? `session creation in progress: ${id}` : lock.message);
	try {
		if (findWorkspaceSessionFile(cwd, sessionsDir, id) !== undefined) {
			throw new Error(`session id already exists for cwd ${cwd}: ${id}. Use /resume ${id}.`);
		}
		return create();
	} finally {
		lock.lease.release();
	}
}

// A partial header must never be discoverable. Stage in the session directory
// so link() can publish the complete file atomically without replacing a peer.
function publishSession(file: string, contents: string): void {
	const staged = join(dirname(file), `.session-${randomUUID()}.tmp`);
	let writeError: unknown;
	try {
		writeFileSync(staged, contents, { flag: "wx", mode: 0o600 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST" || !existsSync(staged)) throw error;
		// The write may have completed before the error. Require an exact
		// readback and successful sync before treating it as complete.
		writeError = error;
	}
	try {
		const fd = openSync(staged, constants.O_RDWR | constants.O_NOFOLLOW);
		try {
			const source = fstatSync(fd);
			if (!source.isFile() || source.nlink !== 1 || readFileSync(fd, "utf8") !== contents) {
				throw writeError ?? new Error("Incomplete staged session");
			}
			fsyncSync(fd);
			try {
				linkSync(staged, file);
			} catch (error) {
				// A lost publication acknowledgement is success only for our own inode.
				const target = lstatSync(file, { throwIfNoEntry: false });
				if (!target || target.dev !== source.dev || target.ino !== source.ino) throw error;
			}
		} finally {
			closeSync(fd);
		}
	} finally {
		unlinkSync(staged);
	}
}

function assertBoundToSessionsDir(manager: SessionManager, sessionsDir: string): void {
	const sessionFile = manager.getSessionFile();
	if (typeof sessionFile !== "string" || sessionFile.length === 0) {
		throw new Error(`session ${manager.getSessionId()} has no persistent session file`);
	}
	const resolvedFile = resolve(sessionFile);
	if (resolve(dirname(resolvedFile)) !== sessionsDir) {
		throw new Error(`session file escaped explicit sessions directory ${sessionsDir}: ${resolvedFile}`);
	}
}

function createPersistedNewManager(
	cwd: string,
	sessionsDir: string,
	explicitSessionId: string | undefined,
	parentSession?: string,
): SessionManager {
	const created = SessionManager.create(
		cwd,
		sessionsDir,
		explicitSessionId === undefined ? undefined : { id: explicitSessionId },
	);
	if (parentSession) created.newSession({ parentSession });
	const sessionFile = created.getSessionFile();
	if (typeof sessionFile !== "string" || sessionFile.length === 0) {
		throw new Error("session manager did not allocate a persistent session file");
	}
	const resolvedFile = resolve(sessionFile);
	if (resolve(dirname(resolvedFile)) !== sessionsDir) {
		throw new Error(`session file escaped explicit sessions directory ${sessionsDir}: ${resolvedFile}`);
	}
	if (existsSync(resolvedFile)) {
		throw new Error(`session file already exists: ${resolvedFile}`);
	}
	const header = created.getHeader();
	if (header === null) {
		throw new Error("new session manager has no session header");
	}
	try {
		publishSession(resolvedFile, `${JSON.stringify(header)}\n`);
	} catch (error) {
		throw new Error(`failed to persist new session file ${resolvedFile}: ${errorMessage(error)}`, { cause: error });
	}
	// Reopen the persisted header-only session so later appends use the normal
	// flushed file path (SessionManager.create normally defers file creation
	// until the first conversation entry).
	try {
		return SessionManager.open(resolvedFile, sessionsDir);
	} catch (error) {
		throw new Error(`Session saved. Retry with /resume ${header.id}. ${errorMessage(error)}`, { cause: error });
	}
}

function openForResume(cwd: string, sessionsDir: string, sessionId: string): SessionManager {
	requireSessionsDirectory(sessionsDir);
	const foundPath = findWorkspaceSessionFile(cwd, sessionsDir, sessionId);
	if (foundPath === undefined || !existsSync(foundPath)) {
		throw new Error(`session not found for cwd ${cwd}: ${sessionId}`);
	}
	let manager: SessionManager;
	try {
		manager = SessionManager.open(foundPath, sessionsDir, undefined, { preserveFileBytes: true });
	} catch (error) {
		throw new Error(`failed to open session ${sessionId}: ${errorMessage(error)}`, { cause: error });
	}
	if (manager.getSessionId() !== sessionId) {
		throw new Error(`session id mismatch when resuming ${sessionId}: found ${manager.getSessionId()}`);
	}
	const resolvedCwd = resolve(manager.getCwd());
	if (resolvedCwd !== cwd) {
		throw new Error(`session ${sessionId} belongs to cwd ${resolvedCwd}, not ${cwd}`);
	}
	const sessionFile = manager.getSessionFile();
	if (sessionFile === undefined || resolve(sessionFile) !== resolve(foundPath)) {
		throw new Error(`session ${sessionId} resolved an unexpected session file`);
	}
	return manager;
}

function openForFork(
	cwd: string,
	sessionsDir: string,
	parentSessionId: string,
	explicitSessionId: string | undefined,
): { manager: SessionManager; parentSessionFile: string } {
	requireSessionsDirectory(sessionsDir);
	const parentSessionFile = findWorkspaceSessionFile(cwd, sessionsDir, parentSessionId);
	if (parentSessionFile === undefined || !existsSync(parentSessionFile)) {
		throw new Error(`parent session not found for cwd ${cwd}: ${parentSessionId}`);
	}
	let manager: SessionManager;
	try {
		manager = withAvailableId(cwd, sessionsDir, explicitSessionId, () =>
			SessionManager.forkFrom(parentSessionFile, cwd, sessionsDir, {
				...(explicitSessionId === undefined ? {} : { id: explicitSessionId }),
				preserveSourceBytes: true,
			}),
		);
	} catch (error) {
		throw new Error(`failed to fork session from ${parentSessionId}: ${errorMessage(error)}`, { cause: error });
	}
	const header = manager.getHeader();
	if (header === null) {
		throw new Error(`forked session ${manager.getSessionId()} has no session header`);
	}
	if (typeof header.parentSession !== "string" || resolve(header.parentSession) !== resolve(parentSessionFile)) {
		throw new Error(`forked session ${manager.getSessionId()} does not preserve parent session ${parentSessionFile}`);
	}
	return { manager, parentSessionFile: resolve(parentSessionFile) };
}

/**
 * Open a persistent session manager for an explicit lifecycle action.
 *
 * - `new`: create a persisted (header-only until first entry) session in
 *   `${agentDir}/sessions`, optionally with an explicit `sessionId`.
 * - `resume`: open an existing session file for `cwd` by exact `sessionId`.
 * - `fork`: branch a new persisted session from `parentSessionId` (same cwd),
 *   preserving `parentSession` and the copied session entry tree; optionally
 *   with an explicit new `sessionId`.
 *
 * All failures (invalid parameters, missing directories, unknown/mismatched
 * sessions, duplicate explicit ids) throw clear errors and never fall back to
 * the real user home/config directories.
 */
export function openSessionManagerForAction(options: SessionLifecycleOptions): SessionLifecycleResult {
	if (options === null || typeof options !== "object") {
		throw new Error("session lifecycle options are required");
	}
	const action = options.action;
	if (action !== "new" && action !== "resume" && action !== "fork") {
		throw new Error(`invalid session lifecycle action: ${String(action)}`);
	}
	const cwd = resolve(requireNonEmptyString(options.cwd, "cwd"));
	const agentDir = resolve(requireNonEmptyString(options.agentDir, "agentDir"));
	requireExistingDirectory(cwd, "cwd");
	requireExistingDirectory(agentDir, "agentDir");
	sessionDirectoryExists(agentDir);

	let explicitSessionId: string | undefined;
	if (options.sessionId !== undefined) {
		explicitSessionId = requireSessionId(options.sessionId, "sessionId");
	}
	let parentSessionId: string | undefined;
	if (options.parentSessionId !== undefined) {
		parentSessionId = requireSessionId(options.parentSessionId, "parentSessionId");
	}

	const sessionsDir = join(agentDir, "sessions");

	if (action === "new") {
		if (parentSessionId !== undefined) {
			throw new Error("session lifecycle parentSessionId is only valid for fork");
		}
		ensureSessionsDirectory(sessionsDir);
		const manager = withAvailableId(cwd, sessionsDir, explicitSessionId, () =>
			createPersistedNewManager(cwd, sessionsDir, explicitSessionId),
		);
		const sessionId = manager.getSessionId();
		if (sessionId !== explicitSessionId && explicitSessionId !== undefined) {
			throw new Error(`new session id mismatch: expected ${explicitSessionId}, got ${sessionId}`);
		}
		if (!SESSION_ID_PATTERN.test(sessionId)) {
			throw new Error(`new session allocated an invalid id: ${sessionId}`);
		}
		assertBoundToSessionsDir(manager, sessionsDir);
		const sessionFile = resolve(manager.getSessionFile() as string);
		if (!existsSync(sessionFile)) {
			throw new Error(`new session file was not persisted: ${sessionFile}`);
		}
		return {
			action,
			manager,
			sessionId,
			sessionFile,
			sessionDir: sessionsDir,
			cwd,
			agentDir,
		};
	}

	if (action === "resume") {
		if (parentSessionId !== undefined) {
			throw new Error("session lifecycle parentSessionId is only valid for fork");
		}
		if (explicitSessionId === undefined) {
			throw new Error("session lifecycle resume requires sessionId");
		}
		const manager = openForResume(cwd, sessionsDir, explicitSessionId);
		assertBoundToSessionsDir(manager, sessionsDir);
		return {
			action,
			manager,
			sessionId: manager.getSessionId(),
			sessionFile: resolve(manager.getSessionFile() as string),
			sessionDir: sessionsDir,
			cwd,
			agentDir,
		};
	}

	// action === "fork"
	if (parentSessionId === undefined) {
		throw new Error("session lifecycle fork requires parentSessionId");
	}
	const forked = openForFork(cwd, sessionsDir, parentSessionId, explicitSessionId);
	const manager = forked.manager;
	assertBoundToSessionsDir(manager, sessionsDir);
	const sessionFile = resolve(manager.getSessionFile() as string);
	if (!existsSync(sessionFile)) {
		throw new Error(`forked session file does not exist: ${sessionFile}`);
	}
	if (explicitSessionId !== undefined && manager.getSessionId() !== explicitSessionId) {
		throw new Error(`forked session id mismatch: expected ${explicitSessionId}, got ${manager.getSessionId()}`);
	}
	return {
		action,
		manager,
		sessionId: manager.getSessionId(),
		sessionFile,
		sessionDir: sessionsDir,
		cwd,
		agentDir,
		parentSessionFile: forked.parentSessionFile,
	};
}

/**
 * Remove a candidate session file created by a failed `new`/`fork` transition.
 * Never call for `resume` targets; only files directly inside the explicit
 * sessions directory are removable (fail-closed on escapes).
 */
export function removeCandidateSessionFile(sessionFile: string | undefined, sessionsDir: string): void {
	if (sessionFile === undefined) return;
	const resolvedFile = resolve(sessionFile);
	const resolvedDir = resolve(sessionsDir);
	if (dirname(resolvedFile) !== resolvedDir) {
		throw new Error(`refusing to remove session file outside explicit sessions directory: ${resolvedFile}`);
	}
	if (!sessionDirectoryExists(resolvedDir)) return;
	try {
		if (!lstatSync(resolvedFile).isFile()) {
			throw new Error(`refusing to remove a non-regular session file: ${resolvedFile}`);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	rmSync(resolvedFile, { force: true });
}

/** Product interactive startup defaults to a new persistent session. */
export function openProductSession(
	options: Omit<SessionLifecycleOptions, "action"> & { readonly action?: SessionLifecycleAction },
): SessionLifecycleResult {
	return openSessionManagerForAction({ ...options, action: options.action ?? "new" });
}

/** A selected user/custom message is restored as an editor draft, outside the selected branch. */
export function resolveSessionPoint(entry: SessionEntry): { leaf: string | null; draft?: string } {
	const content =
		entry.type === "message" && entry.message.role === "user"
			? entry.message.content
			: entry.type === "custom_message"
				? entry.content
				: undefined;
	if (content === undefined) return { leaf: entry.id };
	const draft =
		typeof content === "string"
			? content
			: content
					.filter((part) => part.type === "text")
					.map((part) => part.text)
					.join("");
	return { leaf: entry.parentId, draft };
}

export function openSessionTreePoint(
	options: Pick<SessionLifecycleOptions, "cwd" | "agentDir" | "sessionId">,
	leaf: string | null,
): SessionManager {
	const { manager } = openProductSession({ ...options, action: "resume" });
	if (leaf === null) manager.resetLeaf();
	else manager.branch(leaf);
	return manager;
}

export function openSessionMessageFork(
	options: Pick<SessionLifecycleOptions, "cwd" | "agentDir" | "sessionId">,
	entryId: string,
): { manager: SessionManager; sessionFile: string } {
	const parent = openProductSession({ ...options, action: "resume" });
	const entry = parent.manager.getEntry(entryId);
	if (entry?.type !== "message" || entry.message.role !== "user")
		throw new Error("Select a user message to fork the session.");
	const leaf = entry.parentId;
	if (leaf === null) {
		const manager = createPersistedNewManager(parent.cwd, parent.sessionDir, undefined, parent.sessionFile);
		return { manager, sessionFile: manager.getSessionFile()! };
	}

	const sessionFile = parent.manager.createBranchedSession(leaf);
	if (!sessionFile) throw new Error("Could not create a persistent session fork.");
	assertBoundToSessionsDir(parent.manager, parent.sessionDir);
	if (existsSync(sessionFile)) return { manager: parent.manager, sessionFile };
	// Pi defers creating a fork with no assistant reply. Make the candidate resumable immediately.
	const rows = [parent.manager.getHeader(), ...parent.manager.getEntries()];
	publishSession(sessionFile, `${rows.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	return { manager: SessionManager.open(sessionFile, parent.sessionDir), sessionFile };
}
