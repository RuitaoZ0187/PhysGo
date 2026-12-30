import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { CURRENT_SESSION_VERSION, type SessionInfo, SessionManager } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { redactRuntimeErrorText } from "@physgo/runtime";
import { acquireSessionWriteLock } from "./session-lock.ts";
import { SessionUiStore } from "./session-ui-state.ts";

export interface WorkspaceSessionEntry {
	readonly id: string;
	readonly label: string;
	readonly updatedAt: string;
}

export interface WorkspaceSessionOptions {
	readonly cwd: string;
	readonly agentDir: string;
	readonly limit?: number;
	readonly omitEmpty?: boolean;
}

interface SessionFile {
	readonly id: string;
	readonly path: string;
	readonly modified: number;
	readonly empty?: boolean;
}

export const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$(?![\s\S])/;
const MAX_HEADER_BYTES = 1024 * 1024;

/** Check the directory entry itself so a symlink cannot redirect session discovery or creation. */
export function sessionDirectoryExists(path: string): boolean {
	try {
		if (!lstatSync(path).isDirectory())
			throw new Error(`sessions directory is not a directory or is a symbolic link: ${path}`);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

function parseHeaderLine(line: string): unknown {
	try {
		return JSON.parse(line);
	} catch {
		return null;
	}
}

function metadataOnly(type: unknown) {
	return type === "model_change" || type === "thinking_level_change" || type === "session_info";
}
function readSessionHeader(fd: number, smallFile?: { size: number; empty: boolean }): unknown {
	const buffer = Buffer.allocUnsafe(4096);
	const decoder = new StringDecoder("utf8");
	let partialLine = "";
	let scanned = 0;
	while (scanned < MAX_HEADER_BYTES) {
		const count = readSync(fd, buffer, 0, Math.min(buffer.length, MAX_HEADER_BYTES - scanned), null);
		if (count === 0) return parseHeaderLine(partialLine + decoder.end());
		scanned += count;
		const lines = (partialLine + decoder.write(buffer.subarray(0, count))).split("\n");
		// Reuse the header read for small sessions. Never walk long histories to decide if work is pending.
		if (smallFile && count === smallFile.size) {
			smallFile.empty = lines
				.slice(1)
				.every((line) => !line.trim() || metadataOnly(record(parseHeaderLine(line))?.type));
		}
		partialLine = lines.pop() ?? "";
		for (const line of lines) {
			const first = parseHeaderLine(line);
			if (first !== null) return first;
		}
	}
	return undefined;
}

function readSessionFile(path: string, cwd: string, omitEmpty: boolean): SessionFile | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const info = fstatSync(fd);
		if (!info.isFile() || info.nlink !== 1) return undefined;
		const small = omitEmpty && info.size <= 4096 ? { size: info.size, empty: false } : undefined;
		const header = readSessionHeader(fd, small) as
			| {
					type?: unknown;
					id?: unknown;
					cwd?: unknown;
			  }
			| null
			| undefined;
		if (
			header?.type !== "session" ||
			typeof header.id !== "string" ||
			!SESSION_ID_PATTERN.test(header.id) ||
			typeof header.cwd !== "string" ||
			!isAbsolute(header.cwd) ||
			resolve(header.cwd) !== cwd
		)
			return undefined;
		return { id: header.id, path, modified: info.mtimeMs, empty: small?.empty };
	} catch {
		// An unreadable, moved or malformed file cannot be offered for recovery.
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

export function discoverWorkspaceSessions(
	cwd: string,
	sessionsDir: string,
	omitEmpty = false,
): Map<string, SessionFile | undefined> {
	const files = new Map<string, SessionFile | undefined>();
	if (!sessionDirectoryExists(sessionsDir)) return files;
	for (const entry of readdirSync(sessionsDir, { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
		const file = readSessionFile(join(sessionsDir, entry.name), cwd, omitEmpty);
		if (file) files.set(file.id, files.has(file.id) ? undefined : file);
	}
	return files;
}

/** Resolve the same exact, unambiguous IDs that appear in the interactive picker. */
export function findWorkspaceSessionFile(cwd: string, sessionsDir: string, id: string): string | undefined {
	const files = discoverWorkspaceSessions(cwd, sessionsDir);
	const file = files.get(id);
	if (!file && files.has(id)) throw new Error(`session id is ambiguous for cwd ${cwd}: ${id}`);
	return file?.path;
}

export function localSessionTime(date: Date) {
	if (!Number.isFinite(date.getTime())) return "";
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** List session headers for one workspace without exposing names, paths or transcript text. */
export function listWorkspaceSessions(options: WorkspaceSessionOptions): readonly WorkspaceSessionEntry[] {
	const cwd = resolve(options.cwd);
	const agentDir = resolve(options.agentDir);
	const limit = options.limit ?? 30;
	if (!options.cwd.trim() || !options.agentDir.trim()) throw new Error("session history requires cwd and agentDir");
	if (!Number.isSafeInteger(limit) || limit < 0)
		throw new Error("session history limit must be a nonnegative integer");
	if (!sessionDirectoryExists(agentDir) || limit === 0) return [];
	return [...discoverWorkspaceSessions(cwd, join(agentDir, "sessions"), options.omitEmpty).values()]
		.filter((file): file is SessionFile => file !== undefined && !file.empty)
		.sort((left, right) => right.modified - left.modified || left.id.localeCompare(right.id))
		.slice(0, limit)
		.map((file) => {
			const updatedAt = new Date(file.modified).toISOString();
			return { id: file.id, label: `Session ${localSessionTime(new Date(file.modified))}`, updatedAt };
		});
}

// A blank main transcript can still own unsent drafts or an independent Chat.
export function sessionSideContent(agentDir: string, cwd: string, sessionId: string) {
	try {
		const drafts = new SessionUiStore({ agentDir, sessionId });
		if (drafts.lastError) return "Review";
		if (Object.keys(drafts.snapshot().branches).length) return "Draft";
		const key = createHash("sha256")
			.update(JSON.stringify([cwd, sessionId]))
			.digest("hex");
		if (lstatSync(join(agentDir, "physgo", "subagents", "panels", key), { throwIfNoEntry: false })) return "Panels";
	} catch {
		return "Review";
	}
	return undefined;
}

type PreviewProgress = (loaded: number, total: number, sessions: SessionInfo[]) => void;
const PREVIEW_BYTES = 64 * 1024;
const TOPIC_BYTES = 2 * 1024 * 1024;

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function cleanPreview(text: string): string {
	return redactRuntimeErrorText(text, 300)
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.trim();
}

function previewMessage(text: string) {
	const skill = /^<skill name="([\w.:-]+)" location="[^"\r\n]+">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]*))?$/.exec(text);
	if (!skill) return cleanPreview(text);
	const command = skill[1].startsWith("wf-") ? skill[1] : `skill:${skill[1]}`;
	return cleanPreview(`/${command} ${skill[2] ?? ""}`);
}
function visible(item: Record<string, unknown>) {
	return !item.hidden && item.visible !== false && !item.redacted && !item.encrypted;
}
// Keep generated labels out of session_info: Pi uses name for /name and the named-only filter.
function topicPhrase(text: string) {
	const plain = text
		.replace(/^(?:#{1,6}\s+|\*\*)|(\*\*)$/g, "")
		.replace(/^(?:你好[，,！! ]*|麻烦你|请你|请帮我|帮我|能否帮我|请(?=[\p{Script=Han}]))+/u, "")
		.replace(/[\s]+/g, " ")
		.trim();
	if (!plain || /^(?:好[的吧]?|继续|可以|是的|确认|执行|谢谢|收到|ok|yes|thanks)[。！! .]*$/i.test(plain)) return "";
	if (/^(?:\x60{3}|<skill\b|\[State · |[{[]["\s])/.test(plain)) return "";
	return plain.split(/[。！？；]|[.!?]\s/u, 1)[0]!.trim();
}
function previewLabel(date: Date, id: string, topics: string[], fallback: string) {
	const stamp = localSessionTime(date).slice(5);
	const first = topics[0],
		last = topics.at(-1);
	let summary = `${truncateToWidth(fallback, 32, "…")} · ${id.slice(0, 8)}`;
	if (first) {
		summary =
			last && last !== first && !first.includes(last) && !last.includes(first)
				? `${truncateToWidth(first, 26, "…")}，${truncateToWidth(last, 24, "…")}`
				: truncateToWidth(last?.includes(first) ? last : first, 52, "…");
	}
	return `${stamp} · ${summary}`;
}

// A large tool result or a screenshot can straddle the normal prefix. Only
// inspect complete JSON records, including flags after the message body.
async function findTopic(
	file: Awaited<ReturnType<typeof open>>,
	start: number,
	size: number,
	accept: (line: string) => boolean,
	signal?: AbortSignal,
) {
	const bytes = Buffer.allocUnsafe(Math.min(size - start, TOPIC_BYTES));
	let end = 0,
		lineStart = 0,
		lines = 0;
	while (end < bytes.length && !signal?.aborted) {
		const { bytesRead } = await file.read(bytes, end, Math.min(PREVIEW_BYTES, bytes.length - end), start + end);
		if (!bytesRead) break;
		let cursor = end;
		end += bytesRead;
		while (cursor < end) {
			const index = bytes.subarray(cursor, end).indexOf(10);
			if (index < 0) break;
			const next = cursor + index;
			if (accept(bytes.toString("utf8", lineStart, next)) || ++lines >= 1024) return start + next + 1;
			cursor = lineStart = next + 1;
		}
	}
	if (start + end === size && lineStart < end) {
		accept(bytes.toString("utf8", lineStart, end));
		return size;
	}
	return start + lineStart;
}

async function readSessionPreview(
	path: string,
	openedPath: string,
	cwd: string,
	signal: AbortSignal | undefined,
	displayTitles: boolean,
): Promise<SessionInfo | { id: string } | undefined> {
	try {
		const file = await open(openedPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const info = await file.stat();
			if (!info.isFile() || info.nlink !== 1 || signal?.aborted) return;
			const bytes = Buffer.allocUnsafe(Math.min(info.size, PREVIEW_BYTES));
			let offset = 0;
			let headerEnd = -1;
			while (offset < bytes.length && headerEnd < 0 && !signal?.aborted) {
				const { bytesRead } = await file.read(bytes, offset, Math.min(256, bytes.length - offset), offset);
				if (!bytesRead) break;
				const newline = bytes.subarray(offset, offset + bytesRead).indexOf(10);
				if (newline >= 0) headerEnd = offset + newline;
				offset += bytesRead;
			}
			const header = record(parseHeaderLine(bytes.toString("utf8", 0, headerEnd < 0 ? offset : headerEnd)));
			if (
				header?.type !== "session" ||
				typeof header.id !== "string" ||
				!SESSION_ID_PATTERN.test(header.id) ||
				typeof header.cwd !== "string" ||
				!isAbsolute(header.cwd) ||
				resolve(header.cwd) !== cwd
			)
				return;
			while (offset < bytes.length && !signal?.aborted) {
				const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
				if (!bytesRead) break;
				offset += bytesRead;
			}
			if (signal?.aborted) return;
			const lines = headerEnd < 0 ? [] : bytes.toString("utf8", headerEnd + 1, offset).split("\n");
			const partial = info.size > offset || lines.length > 1024;
			if (info.size > offset) lines.pop();
			const previews: string[] = [];
			let name: string | undefined;
			let messageCount = 0,
				activity = 0;
			const topics: string[] = [];
			let topic: string | undefined, command: string | undefined, publicReply: string | undefined;
			let hasImage = false;
			let placeholder = !partial && !header.parentSession;

			function inspect(line: string, extra = false) {
				if (!line.trim()) return;
				const entry = record(parseHeaderLine(line));
				if (!metadataOnly(entry?.type)) placeholder = false;
				if (!entry || !visible(entry)) return;
				if (entry.type === "session_info") {
					name = typeof entry.name === "string" ? cleanPreview(entry.name) || undefined : undefined;
					return;
				}
				if (entry.type !== "message") return;
				const message = record(entry.message);
				if (!message || !visible(message)) return;
				messageCount++;
				if (message.role !== "user" && message.role !== "assistant") return;
				const timestamp =
					typeof message.timestamp === "number"
						? message.timestamp
						: typeof entry.timestamp === "string"
							? Date.parse(entry.timestamp)
							: 0;
				if (Number.isFinite(timestamp) && timestamp <= 8.64e15) activity = Math.max(activity, timestamp);
				if (extra && message.role !== "user" && (topics.length || publicReply || !displayTitles)) return;
				const parts: string[] = [];
				if (Array.isArray(message.content)) {
					for (const raw of message.content) {
						const part = record(raw);
						if (!part || !visible(part)) continue;
						if (part.type === "text" && typeof part.text === "string") parts.push(part.text);
						if (part.type === "image" && message.role === "user") hasImage = true;
					}
				} else if (typeof message.content === "string") parts.push(message.content);
				const text = previewMessage(parts.join(" "));
				if (!text) return;
				previews.push(text);
				if (message.role !== "user") {
					if (
						displayTitles &&
						!topics.length &&
						!message.isError &&
						message.stopReason !== "error" &&
						message.stopReason !== "aborted"
					)
						publicReply = topicPhrase(text) || publicReply;
					return;
				}
				if (/^\/[\w:-]+$/.test(text)) command ??= text;
				else {
					topic ??= text;
					const phrase = topicPhrase(text);
					if (phrase) topics.push(phrase);
				}
			}
			for (const line of lines.slice(0, 1024)) inspect(line);
			if (lines.length > 1024)
				for (const line of lines.slice(1024)) if (line.includes('"session_info"') || !topic) inspect(line, true);
			if (partial && !signal?.aborted) {
				let scanned = info.size > offset ? bytes.subarray(0, offset).lastIndexOf(10) + 1 : offset;
				if (!name && !topics.length && scanned < info.size) {
					scanned = await findTopic(
						file,
						scanned,
						info.size,
						(line) => {
							inspect(line, true);
							return topics.length > 0;
						},
						signal,
					);
				}
				// Read the latest explicit name and, if needed, a prompt after an oversized record.
				if (scanned < info.size && !signal?.aborted) {
					const tail = Buffer.allocUnsafe(Math.min(info.size - scanned, 16 * 1024));
					const start = info.size - tail.length;
					const { bytesRead } = await file.read(tail, 0, tail.length, start);
					const recent = tail.toString("utf8", 0, bytesRead).split("\n");
					if (start > scanned) recent.shift();
					if (bytesRead < tail.length) recent.pop();
					for (const line of recent) {
						if (!topics.length || line.includes('"session_info"') || line.includes('"user"')) inspect(line, true);
					}
				}
			}
			if (signal?.aborted) return;
			const created = typeof header.timestamp === "string" ? new Date(header.timestamp) : info.birthtime;
			const date = Number.isFinite(created.getTime()) ? created : info.mtime;
			if (!topics.length && publicReply) topics.push(publicReply);
			const blank = displayTitles && placeholder && !name;
			const side = blank ? sessionSideContent(dirname(dirname(path)), cwd, header.id) : undefined;
			// Retain the ID for collision detection even when the row is omitted.
			if (blank && !side) return { id: header.id };
			const fallback =
				side ?? command ?? (hasImage ? "Image" : partial || messageCount ? "Conversation" : "Empty session");
			const parent = typeof header.parentSession === "string" ? header.parentSession : undefined;
			return {
				path,
				id: header.id,
				cwd,
				name,
				parentSessionPath: parent && dirname(parent) === dirname(path) ? parent : undefined,
				created: date,
				// The prefix of a long session cannot tell us when the last exchange took place.
				modified: partial ? info.mtime : activity ? new Date(activity) : date,
				messageCount,
				messageCountIsMinimum: partial,
				firstMessage:
					displayTitles && !name ? previewLabel(date, header.id, topics, fallback) : (topic ?? fallback),
				allMessagesText: previews.join(" "),
			};
		} finally {
			await file.close();
		}
	} catch {
		return undefined;
	}
}

/** Load bounded local prefixes asynchronously and never follow a session-file link. */
export async function loadWorkspaceSessionPreviews(
	options: Pick<WorkspaceSessionOptions, "cwd" | "agentDir"> & { displayTitles?: boolean },
	onProgress?: PreviewProgress,
	signal?: AbortSignal,
): Promise<SessionInfo[]> {
	const cwd = resolve(options.cwd);
	const agentDir = resolve(options.agentDir);
	const directory = join(agentDir, "sessions");
	if (!sessionDirectoryExists(agentDir) || !sessionDirectoryExists(directory) || signal?.aborted) return [];

	const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
	const agent = process.platform === "linux" ? await open(agentDir, flags) : undefined;
	try {
		const sessionDirectory = agent
			? await open(join("/proc/self/fd", String(agent.fd), "sessions"), flags)
			: undefined;
		try {
			const anchor = sessionDirectory ? join("/proc/self/fd", String(sessionDirectory.fd)) : directory;
			const candidates = (await readdir(anchor, { withFileTypes: true }))
				.filter((file) => file.isFile() && file.name.endsWith(".jsonl"))
				.sort((left, right) => right.name.localeCompare(left.name));
			const sessions = new Map<string, SessionInfo | undefined>();
			const visible = () =>
				[...sessions.values()]
					.filter((row): row is SessionInfo => row !== undefined)
					.sort((a, b) => b.modified.getTime() - a.modified.getTime());
			for (let offset = 0; offset < candidates.length && !signal?.aborted; offset += 16) {
				const batch = candidates.slice(offset, offset + 16);
				const found = await Promise.all(
					batch.map(({ name }) =>
						readSessionPreview(
							join(directory, name),
							join(anchor, name),
							cwd,
							signal,
							options.displayTitles === true,
						),
					),
				);
				for (const row of found) {
					if (row) sessions.set(row.id, sessions.has(row.id) || !("path" in row) ? undefined : row);
				}
				if (signal?.aborted) return [];
				if (offset % 64 === 0) onProgress?.(offset + batch.length, candidates.length, visible());
			}
			return signal?.aborted ? [] : visible();
		} finally {
			await sessionDirectory?.close();
		}
	} finally {
		await agent?.close();
	}
}

// The active leaf can legitimately point into an earlier branch. Check the
// last persisted JSONL entry instead, even if the manager was stale at open.
function matchesSessionTail(fd: number, size: number, manager: SessionManager): boolean {
	const last = manager.getEntries().at(-1);
	if (!last) return false;
	const expected = Buffer.from(`\n${JSON.stringify(last)}\n`);
	if (size < expected.length) return false;
	const tail = Buffer.allocUnsafe(expected.length);
	return readSync(fd, tail, 0, tail.length, size - tail.length) === tail.length && tail.equals(expected);
}

/** A tree may stay open across an external session change. Only the current
 * manager can append label events, never a new manager or the preview tree. */
export function treeLabelWriter(manager: SessionManager) {
	const file = manager.getSessionFile();
	const dir = manager.getSessionDir();
	let opened: import("node:fs").Stats | undefined;
	try {
		opened = file ? lstatSync(file, { throwIfNoEntry: false }) : undefined;
	} catch {
		return () => false;
	}
	const id = manager.getSessionId();
	return (target: string, label: string | undefined) => {
		if (
			!file ||
			!opened ||
			!opened.isFile() ||
			!manager.getEntry(target) ||
			manager.getSessionId() !== id ||
			manager.getSessionFile() !== file ||
			dirname(file) !== dir ||
			realpathSync(dir) !== dir ||
			(label && /[\p{Cc}\p{Cf}]/u.test(label))
		)
			return false;
		const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const info = fstatSync(fd);
			if (!info.isFile() || info.nlink !== 1 || opened.ino !== info.ino || opened.dev !== info.dev) return false;
			const header = record(readSessionHeader(fd));
			if (
				header?.type !== "session" ||
				header.id !== id ||
				header.cwd !== manager.getCwd() ||
				header.version !== CURRENT_SESSION_VERSION ||
				!matchesSessionTail(fd, info.size, manager) ||
				fstatSync(fd).size !== info.size
			)
				return false;
			manager.appendLabelChange(target, label);
			return true;
		} finally {
			closeSync(fd);
		}
	};
}

/** Recheck the selected workspace and session before appending a local display name. */
export function renameWorkspaceSession(
	current: SessionManager,
	path: string,
	id: string,
	name: string,
	options: { readonly lockHeld?: boolean } = {},
) {
	const dir = current.getSessionDir();
	const title = cleanPreview(name);
	if (
		!title ||
		process.platform !== "linux" ||
		dirname(path) !== dir ||
		findWorkspaceSessionFile(current.getCwd(), dir, id) !== path
	)
		throw new Error("Invalid session selection");
	let releaseLease: (() => void) | undefined;
	if (!options.lockHeld) {
		const acquired = acquireSessionWriteLock({ sessionFile: path, sessionId: id });
		if (!acquired.ok) {
			if (acquired.reason === "held")
				throw new Error(`SESSION_LOCKED: session "${id}" is open in another terminal; close it before renaming.`);
			throw new Error(
				`SESSION_LOCKED: could not lock session "${id}" before rename: ${acquired.message ?? acquired.reason}`,
			);
		}
		releaseLease = acquired.lease.release;
	}
	let fd: number | undefined;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const info = fstatSync(fd);
		if (!info.isFile() || info.nlink !== 1) throw new Error("Invalid session file");
		const header = record(readSessionHeader(fd));
		if (
			header?.id !== id ||
			header.type !== "session" ||
			header.cwd !== current.getCwd() ||
			header.version !== CURRENT_SESSION_VERSION
		)
			throw new Error("Session changed before rename");
		if (path === current.getSessionFile()) {
			if (id !== current.getSessionId()) throw new Error("Current session changed");
			current.appendSessionInfo(title);
		} else {
			const selected = SessionManager.open(join("/proc/self/fd", String(fd)), dir, undefined, {
				preserveFileBytes: true,
			});
			selected.appendSessionInfo(title);
		}
	} finally {
		if (fd !== undefined) closeSync(fd);
		releaseLease?.();
	}
}
