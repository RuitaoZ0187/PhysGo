// Local conversation transfer. Only an internal clone preserves native session entries.
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	realpathSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { assertOrdinaryTarget, isPseudoPath, isWithin, matchSecret, type SecretManifest } from "@physgo/permission";
import { redactRuntimeErrorText } from "@physgo/runtime";

const MAX_BYTES = 8 * 1024 * 1024;
const DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const MAX_ROWS = 20_000;

function exists(path: string): boolean {
	try {
		return !!lstatSync(path);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw err;
	}
}

// Walk from / with no-follow handles. Pin the final parent for all file operations.
function withPath<T>(file: string, root: string, operation: (path: string) => T): T {
	if (process.platform !== "linux" || !isAbsolute(root) || !isWithin(root, file) || file === root)
		throw new Error("A local workspace file is required");
	let fd = openSync("/", DIRECTORY);
	try {
		let current = "/";
		for (const name of dirname(file).split("/").filter(Boolean)) {
			const child = openSync(join("/proc/self/fd", String(fd), name), DIRECTORY);
			closeSync(fd);
			fd = child;
			current = join(current, name);
			if (isWithin(root, current)) {
				const anchor = join("/proc/self/fd", String(fd));
				if (exists(join(anchor, "PhysGo")) || exists(join(anchor, "state")))
					throw new Error("Session transfer cannot access a managed project");
			}
		}
		const parent = join("/proc/self/fd", String(fd));
		if (realpathSync(parent) !== dirname(file)) throw new Error("Session directory changed");
		return operation(join(parent, basename(file)));
	} finally {
		closeSync(fd);
	}
}

function transferPath(manager: SessionManager, root: string, argument: string, secrets: SecretManifest) {
	const match = /^(?:"([^"]+)"|'([^']+)'|([^\s'"]+))$/u.exec(argument.trim());
	const name = match?.[1] ?? match?.[2] ?? match?.[3];
	if (!name || /[\\:\p{Cc}\p{Cf}]/u.test(argument) || name.split("/").includes(".."))
		throw new Error("Specify one session file path, quoting spaces");
	const path = resolve(root, name);
	if (
		!isAbsolute(root) ||
		resolve(root) !== root ||
		!isWithin(manager.getCwd(), root) ||
		!isWithin(root, path) ||
		isPseudoPath(path) ||
		relative(root, path)
			.split("/")
			.some((part) =>
				/^(?:\.|PhysGo$|state$|node_modules$|(?:auth|credentials?|secrets?|passwords?|tokens?)(?:\.|$))/iu.test(
					part,
				),
			) ||
		matchSecret(path, secrets)
	)
		throw new Error("Use an authorized workspace session file");
	return path;
}

function createExclusive(path: string, data: string | Uint8Array) {
	const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY, 0o600);
	try {
		writeFileSync(fd, data);
	} catch (err) {
		const saved = fstatSync(fd);
		const current = lstatSync(path);
		if (current.dev === saved.dev && current.ino === saved.ino) unlinkSync(path);
		throw err;
	} finally {
		closeSync(fd);
	}
}

function persist(source: SessionManager, entries: SessionEntry[], parentSession?: string) {
	const dir = source.getCustomSessionDir();
	const original = source.getSessionFile();
	if (!dir || !original || dirname(original) !== dir) throw new Error("A persistent session is required");
	const target = SessionManager.create(source.getCwd(), dir, { parentSession });
	const sessionFile = target.getSessionFile()!;
	const body = [target.getHeader(), ...entries].map((row) => JSON.stringify(row)).join("\n");
	return withPath(sessionFile, dir, (path) => {
		createExclusive(path, `${body}\n`);
		try {
			const manager = SessionManager.open(sessionFile, dir);
			if (manager.getSessionId() !== target.getSessionId() || manager.getEntries().length !== entries.length)
				throw new Error("Session failed readback");
			return { manager, sessionFile };
		} catch (err) {
			unlinkSync(path);
			throw err;
		}
	});
}

export function cloneSession(manager: SessionManager) {
	const leaf = manager.getLeafId();
	if (!leaf) throw new Error("Nothing to clone yet");
	// Use Pi's branch logic on a detached tree. It re-chains labels and compaction references.
	const copy = SessionManager.inMemory(manager.getCwd(), undefined, [manager.getHeader()!, ...manager.getEntries()]);
	copy.createBranchedSession(leaf);
	return persist(manager, copy.getEntries(), manager.getSessionFile());
}

function object(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

// Project a possibly untrusted JSONL message onto visible conversation text only.
// Historical tool events remain readable, but cannot serve as executable calls or receipts.
function conversation(rows: unknown[], cwd: string, imported: boolean, clean?: (text: string) => string) {
	const target = SessionManager.inMemory(cwd);
	for (const value of rows) {
		const row = object(value);
		if (row?.type !== "message" || row.hidden || row.visible === false || row.redacted || row.encrypted) continue;
		const message = object(row.message);
		if (!message || (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult"))
			continue;
		if (message.hidden || message.visible === false || message.redacted || message.encrypted) continue;
		const parts: string[] = [];
		if (typeof message.content === "string") parts.push(message.content);
		if (Array.isArray(message.content)) {
			for (const block of message.content) {
				const part = object(block);
				if (!part || part.hidden || part.visible === false || part.redacted || part.encrypted) continue;
				if (part?.type === "text" && typeof part.text === "string") parts.push(part.text);
				if (part?.type === "toolCall" && typeof part.name === "string") parts.push(`[Tool call: ${part.name}]`);
			}
		}
		if (!parts.length) continue;
		const prefix = message.role === "toolResult" ? "[Tool result] " : imported ? `[Imported ${message.role}] ` : "";
		const visible =
			prefix +
			redactRuntimeErrorText(parts.join("\n"), MAX_BYTES).replace(/[\p{Cc}\p{Cf}]/gu, (char) =>
				char === "\n" || char === "\t" ? char : " ",
			);
		const text = clean ? clean(visible) : visible;
		const timestamp =
			typeof message.timestamp === "number" &&
			Number.isSafeInteger(message.timestamp) &&
			message.timestamp > 0 &&
			message.timestamp < 8.64e15
				? message.timestamp
				: Date.now();
		// Imported user text cannot become an explicit requirement in the workflow evidence ledger.
		if (!imported && message.role === "user") {
			target.appendMessage({ role: "user", content: text, timestamp });
		} else {
			target.appendMessage({
				role: "assistant",
				content: [{ type: "text", text }],
				timestamp,
				api: "openai-completions",
				provider: "transcript",
				model: "history",
				stopReason: "stop",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			});
		}
	}
	return target;
}

export function importSession(manager: SessionManager, root: string, argument: string, secrets: SecretManifest) {
	const file = transferPath(manager, root, argument, secrets);
	if (!file.endsWith(".jsonl")) throw new Error("Usage: /import <path.jsonl>");
	const payload = withPath(file, root, (path) => {
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const info = fstatSync(fd);
			if (!info.isFile() || info.nlink !== 1 || info.size > MAX_BYTES)
				throw new Error("Expected a regular session file up to 8 MiB");
			const bytes = Buffer.alloc(info.size);
			let offset = 0;
			while (offset < bytes.length) {
				const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
				if (!read) throw new Error("Session file changed");
				offset += read;
			}
			const after = fstatSync(fd);
			if (after.ctimeMs !== info.ctimeMs || after.size !== info.size) throw new Error("Session file changed");
			return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		} finally {
			closeSync(fd);
		}
	});
	let rows: unknown[];
	try {
		const lines = payload.trim().split("\n", MAX_ROWS + 1);
		if (lines.length > MAX_ROWS) throw new Error();
		rows = lines.map((line) => JSON.parse(line));
	} catch {
		throw new Error("Invalid or oversized JSONL session");
	}
	if (object(rows[0])?.type !== "session") throw new Error("Missing JSONL session header");
	const imported = conversation(rows, manager.getCwd(), true);
	if (!imported.getLeafId()) throw new Error("No readable conversation");
	return persist(manager, imported.getEntries());
}

export function exportSession(manager: SessionManager, root: string, argument: string, secrets: SecretManifest) {
	const file = transferPath(
		manager,
		root,
		argument || `session-${new Date().toISOString().replace(/[:.]/g, "-")}.html`,
		secrets,
	);
	if (!/\.(?:html|jsonl)$/.test(file)) throw new Error("Use .html or .jsonl for a session export");
	assertOrdinaryTarget(file, root);
	const transcript = conversation(manager.getBranch(), manager.getCwd(), false);
	const rows = transcript.getEntries();
	let data: string;
	if (file.endsWith(".jsonl")) {
		data = `${[transcript.getHeader(), ...rows].map((row) => JSON.stringify(row)).join("\n")}\n`;
	} else {
		data = sessionHtml(rows);
	}
	if (Buffer.byteLength(data) > MAX_BYTES || rows.length >= MAX_ROWS)
		throw new Error("Session exceeds transfer limit");
	withPath(file, root, (path) => createExclusive(path, data));
	return file;
}

export function sessionHtml(rows: SessionEntry[]): string {
	let data = `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Session</title>
<style>
:root {color-scheme:light dark;font:16px/1.55 system-ui,sans-serif}
body {max-width:52rem;margin:3rem auto;padding:0 1.2rem}
h1 {font-size:1.5rem} h2 {font-size:.85rem;letter-spacing:.08em;text-transform:uppercase}
article {border-top:1px solid #80808055;padding:.8rem 0}
pre {font:inherit;white-space:pre-wrap;overflow-wrap:anywhere}
</style>
<h1>Session</h1>`;
	for (const row of rows) {
		if (row.type !== "message") continue;
		const message = row.message;
		if (message.role !== "assistant" && message.role !== "user") continue;
		const text =
			typeof message.content === "string"
				? message.content
				: message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
		const escaped = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
		data += `<article><h2>${message.role}</h2><pre>${escaped}</pre></article>`;
	}
	return data;
}
