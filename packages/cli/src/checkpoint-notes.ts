// Session-side Working Checkpoint reference notes ("小件"), stored outside the
// project under `${agentDir}/physgo/checkpoint-notes/<sessionId>.json`.
//
// A note is derived continuity/navigation material, never evidence or
// authorization. It is associated with one branch leaf and raw entry range,
// prepared before compaction, and marked committed only after the kernel
// append succeeds (host observes the appended compaction entry). Missing or
// corrupt note files never block raw history, compaction, or Save Work; the
// host reports the affected range as needing recheck while keeping raw data.

import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fchmodSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { checkpointCorrection } from "@physgo/compaction";

export const CHECKPOINT_NOTE_SCHEMA_VERSION = 1;
export const CHECKPOINT_NOTE_MARKER = "[Working Checkpoint reference note · derived, not evidence · not authorization]";
export const CHECKPOINT_NOTE_FILE_MAX_BYTES = 512 * 1024;
export const CHECKPOINT_NOTE_TEXT_MAX_CHARS = 2400;
export const CHECKPOINT_NOTE_MAX_PER_SESSION = 20;
export const CHECKPOINT_NOTE_MAX_ENTRY_IDS = 200;
const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

export type CheckpointNoteStatus = "prepared" | "committed" | "stale";

export interface CheckpointNoteCorrection {
	readonly entryId: string;
	readonly kind: "withdrawal" | "correction";
	readonly text: string;
}

export interface CheckpointNoteEvidence {
	readonly entryId: string;
	readonly kind: "url" | "arxiv";
	readonly value: string;
}

export interface CheckpointNoteReference {
	readonly entryId: string;
	readonly customType: string;
	readonly text: string;
}

export interface CheckpointNoteRange {
	readonly firstEntryId: string | null;
	readonly lastEntryId: string | null;
	readonly entryCount: number;
	readonly entryIds: readonly string[];
	readonly entryIdsTruncated: boolean;
	readonly rawDigest: string;
}

export interface CheckpointNoteCounts {
	readonly messages: number;
	readonly user: number;
	readonly assistant: number;
	readonly toolCalls: number;
	readonly toolResults: number;
	readonly compactions: number;
}

export interface CheckpointNote {
	readonly schemaVersion: 1;
	readonly id: string;
	readonly sessionId: string;
	readonly kind: "working_checkpoint_reference_note";
	readonly derived: true;
	readonly notEvidence: true;
	readonly notAuthorization: true;
	readonly status: CheckpointNoteStatus;
	readonly branchLeafId: string | null;
	readonly baseCheckpointId: string | null;
	readonly range: CheckpointNoteRange;
	readonly counts: CheckpointNoteCounts;
	readonly files: readonly string[];
	readonly corrections: readonly CheckpointNoteCorrection[];
	readonly evidence: readonly CheckpointNoteEvidence[];
	readonly references: readonly CheckpointNoteReference[];
	readonly model?: { readonly provider?: string; readonly id?: string };
	readonly createdAt: number;
	readonly updatedAt: number;
	readonly committedAt?: number;
	readonly checkpointId?: string;
	readonly text: string;
	readonly noteTokens: number;
}

interface CheckpointNoteFile {
	readonly schemaVersion: 1;
	readonly sessionId: string;
	readonly notes: readonly CheckpointNote[];
}

export interface CheckpointNoteReadResult {
	readonly notes: readonly CheckpointNote[];
	readonly warnings: readonly string[];
	readonly corrupt: boolean;
	readonly exists: boolean;
	readonly path: string | null;
}

export interface PrepareCheckpointNoteInput {
	readonly agentDir: string;
	readonly sessionId: string;
	readonly branch: readonly unknown[];
	readonly model?: { readonly provider?: string; readonly id?: string } | null;
	readonly branchLeafId?: string | null;
	readonly now?: number;
}

export interface PrepareCheckpointNoteResult {
	readonly ok: boolean;
	readonly note?: CheckpointNote;
	readonly warnings: readonly string[];
	readonly error?: string;
}

export interface CommitCheckpointNoteInput {
	readonly agentDir: string;
	readonly sessionId: string;
	readonly noteId: string;
	readonly checkpointId: string;
	readonly now?: number;
}

export interface StaleCheckpointNotesInput {
	readonly agentDir: string;
	readonly sessionId: string;
	readonly now?: number;
}

export interface CheckpointNoteSummary {
	readonly available: boolean;
	readonly committed: number;
	readonly prepared: number;
	readonly stale: number;
	readonly corrupt: boolean;
	readonly warnings: readonly string[];
	readonly latestCommitted?: {
		readonly id: string;
		readonly checkpointId?: string;
		readonly updatedAt: number;
		readonly range: CheckpointNoteRange;
	};
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error ?? "unknown error");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isSafeCheckpointNoteSessionId(sessionId: unknown): sessionId is string {
	return typeof sessionId === "string" && sessionId.length <= 200 && SESSION_ID_PATTERN.test(sessionId);
}

function noteDirectory(agentDir: string): string {
	return join(resolve(agentDir), "physgo", "checkpoint-notes");
}

function noteFilePath(agentDir: string, sessionId: string): string | null {
	if (!isSafeCheckpointNoteSessionId(sessionId)) return null;
	return join(noteDirectory(agentDir), `${sessionId}.json`);
}

/** Create/verify private storage directories without following symlinks. */
function ensureSafeDirectory(agentDir: string): { ok: true; path: string } | { ok: false; error: string } {
	const base = resolve(agentDir);
	try {
		const baseInfo = lstatSync(base);
		if (baseInfo.isSymbolicLink() || !baseInfo.isDirectory()) {
			return { ok: false, error: "agentDir must be a real directory" };
		}
		let current = base;
		for (const segment of ["physgo", "checkpoint-notes"]) {
			current = join(current, segment);
			let info: ReturnType<typeof lstatSync>;
			try {
				info = lstatSync(current);
			} catch (error) {
				if (!(error instanceof Error && "code" in error && (error as { code?: string }).code === "ENOENT")) {
					return { ok: false, error: errorMessage(error) };
				}
				try {
					mkdirSync(current, { mode: 0o700 });
				} catch (mkdirError) {
					if (
						!(
							mkdirError instanceof Error &&
							"code" in mkdirError &&
							(mkdirError as { code?: string }).code === "EEXIST"
						)
					) {
						return { ok: false, error: errorMessage(mkdirError) };
					}
				}
				info = lstatSync(current);
			}
			if (info.isSymbolicLink() || !info.isDirectory()) {
				return { ok: false, error: `unsafe checkpoint-notes storage path: ${segment}` };
			}
			let directoryFd: number | undefined;
			try {
				directoryFd = openSync(current, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
				fchmodSync(directoryFd, 0o700);
			} catch (error) {
				return { ok: false, error: `cannot secure checkpoint-notes storage directory: ${errorMessage(error)}` };
			} finally {
				if (directoryFd !== undefined) {
					try {
						closeSync(directoryFd);
					} catch {
						// best effort
					}
				}
			}
		}
		return { ok: true, path: current };
	} catch (error) {
		return { ok: false, error: errorMessage(error) };
	}
}

function validateStringList(value: unknown, max: number, maxLength: number): string[] | undefined {
	if (!Array.isArray(value) || value.length > max) return undefined;
	const out: string[] = [];
	for (const item of value) {
		if (typeof item !== "string" || item.length > maxLength) return undefined;
		out.push(item);
	}
	return out;
}

function validateStoredNote(value: unknown, sessionId: string): CheckpointNote | undefined {
	if (!isRecord(value)) return undefined;
	if (value.schemaVersion !== 1) return undefined;
	if (typeof value.id !== "string" || value.id.length === 0 || value.id.length > 120) return undefined;
	if (value.sessionId !== sessionId) return undefined;
	if (value.kind !== "working_checkpoint_reference_note") return undefined;
	if (value.derived !== true || value.notEvidence !== true || value.notAuthorization !== true) return undefined;
	if (value.status !== "prepared" && value.status !== "committed" && value.status !== "stale") return undefined;
	if (value.branchLeafId !== null && typeof value.branchLeafId !== "string") return undefined;
	if (value.baseCheckpointId !== null && typeof value.baseCheckpointId !== "string") return undefined;
	const range = value.range;
	if (!isRecord(range)) return undefined;
	if (range.firstEntryId !== null && typeof range.firstEntryId !== "string") return undefined;
	if (range.lastEntryId !== null && typeof range.lastEntryId !== "string") return undefined;
	if (typeof range.entryCount !== "number" || !Number.isSafeInteger(range.entryCount) || range.entryCount < 0)
		return undefined;
	if (range.entryIdsTruncated !== true && range.entryIdsTruncated !== false) return undefined;
	if (typeof range.rawDigest !== "string" || !/^[0-9a-f]{64}$/.test(range.rawDigest)) return undefined;
	const entryIds = validateStringList(range.entryIds, CHECKPOINT_NOTE_MAX_ENTRY_IDS, 500);
	if (!entryIds) return undefined;
	const counts = value.counts;
	if (!isRecord(counts)) return undefined;
	for (const key of ["messages", "user", "assistant", "toolCalls", "toolResults", "compactions"] as const) {
		const item = counts[key];
		if (typeof item !== "number" || !Number.isSafeInteger(item) || item < 0) return undefined;
	}
	const files = validateStringList(value.files, 64, 500);
	if (!files) return undefined;
	if (!Array.isArray(value.corrections) || value.corrections.length > 24) return undefined;
	for (const item of value.corrections) {
		if (!isRecord(item)) return undefined;
		if (typeof item.entryId !== "string" || item.entryId.length > 500) return undefined;
		if (item.kind !== "withdrawal" && item.kind !== "correction") return undefined;
		if (typeof item.text !== "string" || item.text.length > 400) return undefined;
	}
	if (!Array.isArray(value.evidence) || value.evidence.length > 32) return undefined;
	for (const item of value.evidence) {
		if (!isRecord(item)) return undefined;
		if (typeof item.entryId !== "string" || item.entryId.length > 500) return undefined;
		if (item.kind !== "url" && item.kind !== "arxiv") return undefined;
		if (typeof item.value !== "string" || item.value.length > 500) return undefined;
	}
	if (!Array.isArray(value.references) || value.references.length > 24) return undefined;
	for (const item of value.references) {
		if (!isRecord(item)) return undefined;
		if (typeof item.entryId !== "string" || item.entryId.length > 500) return undefined;
		if (typeof item.customType !== "string" || item.customType.length > 120) return undefined;
		if (typeof item.text !== "string" || item.text.length > 400) return undefined;
	}
	if (value.model !== undefined) {
		if (!isRecord(value.model)) return undefined;
		if (value.model.provider !== undefined && typeof value.model.provider !== "string") return undefined;
		if (value.model.id !== undefined && typeof value.model.id !== "string") return undefined;
	}
	if (typeof value.createdAt !== "number" || !Number.isFinite(value.createdAt)) return undefined;
	if (typeof value.updatedAt !== "number" || !Number.isFinite(value.updatedAt)) return undefined;
	if (
		value.committedAt !== undefined &&
		(typeof value.committedAt !== "number" || !Number.isFinite(value.committedAt))
	)
		return undefined;
	if (value.checkpointId !== undefined && typeof value.checkpointId !== "string") return undefined;
	if (typeof value.text !== "string" || value.text.length > CHECKPOINT_NOTE_TEXT_MAX_CHARS + 64) return undefined;
	if (typeof value.noteTokens !== "number" || !Number.isSafeInteger(value.noteTokens) || value.noteTokens < 0)
		return undefined;
	return value as unknown as CheckpointNote;
}

function readStoredNotes(agentDir: string, sessionId: string): CheckpointNoteReadResult {
	const path = noteFilePath(agentDir, sessionId);
	if (!path) {
		return {
			notes: [],
			warnings: [`checkpoint notes: invalid session id`],
			corrupt: false,
			exists: false,
			path: null,
		};
	}
	const baseInfo = (() => {
		try {
			return lstatSync(resolve(agentDir));
		} catch {
			return undefined;
		}
	})();
	if (!baseInfo) return { notes: [], warnings: [], corrupt: false, exists: false, path };
	if (baseInfo.isSymbolicLink() || !baseInfo.isDirectory()) {
		return {
			notes: [],
			warnings: ["checkpoint notes: agentDir is not a real directory"],
			corrupt: true,
			exists: true,
			path,
		};
	}
	// Walk without following symlinked directories.
	let current = resolve(agentDir);
	for (const segment of ["physgo", "checkpoint-notes"]) {
		current = join(current, segment);
		let info: ReturnType<typeof lstatSync>;
		try {
			info = lstatSync(current);
		} catch {
			return { notes: [], warnings: [], corrupt: false, exists: false, path };
		}
		if (info.isSymbolicLink() || !info.isDirectory()) {
			return {
				notes: [],
				warnings: ["checkpoint notes: storage path is not a real directory"],
				corrupt: true,
				exists: true,
				path,
			};
		}
	}
	let info: ReturnType<typeof lstatSync>;
	try {
		info = lstatSync(path);
	} catch (error) {
		if (error instanceof Error && "code" in error && (error as { code?: string }).code === "ENOENT") {
			return { notes: [], warnings: [], corrupt: false, exists: false, path };
		}
		return { notes: [], warnings: [`checkpoint notes: ${errorMessage(error)}`], corrupt: true, exists: true, path };
	}
	const uid = process.getuid?.();
	if (
		info.isSymbolicLink() ||
		!info.isFile() ||
		info.nlink !== 1 ||
		info.size > CHECKPOINT_NOTE_FILE_MAX_BYTES ||
		(uid !== undefined && info.uid !== uid) ||
		(info.mode & 0o077) !== 0
	) {
		return {
			notes: [],
			warnings: ["checkpoint notes: file is unsafe, symlinked, improperly owned/permissioned, or too large"],
			corrupt: true,
			exists: true,
			path,
		};
	}
	let raw: string;
	try {
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const opened = fstatSync(fd);
			if (!opened.isFile() || opened.nlink !== 1 || opened.size > CHECKPOINT_NOTE_FILE_MAX_BYTES) {
				return {
					notes: [],
					warnings: ["checkpoint notes: unsafe file metadata"],
					corrupt: true,
					exists: true,
					path,
				};
			}
			raw = readFileSync(fd, "utf8");
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		return { notes: [], warnings: [`checkpoint notes: ${errorMessage(error)}`], corrupt: true, exists: true, path };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return {
			notes: [],
			warnings: ["checkpoint notes: corrupt JSON (range needs recheck)"],
			corrupt: true,
			exists: true,
			path,
		};
	}
	if (
		!isRecord(parsed) ||
		parsed.schemaVersion !== 1 ||
		parsed.sessionId !== sessionId ||
		!Array.isArray(parsed.notes)
	) {
		return {
			notes: [],
			warnings: ["checkpoint notes: invalid file schema (range needs recheck)"],
			corrupt: true,
			exists: true,
			path,
		};
	}
	const notes: CheckpointNote[] = [];
	const warnings: string[] = [];
	let invalidEntries = 0;
	for (const item of parsed.notes) {
		const valid = validateStoredNote(item, sessionId);
		if (valid) notes.push(valid);
		else {
			invalidEntries += 1;
			warnings.push("checkpoint notes: invalid note entry (file will be backed up before rewrite)");
		}
	}
	return { notes, warnings, corrupt: invalidEntries > 0, exists: true, path };
}

function writeNotesFile(
	agentDir: string,
	sessionId: string,
	notes: readonly CheckpointNote[],
): { ok: true } | { ok: false; error: string } {
	const filePath = noteFilePath(agentDir, sessionId);
	if (!filePath) return { ok: false, error: "invalid session id for checkpoint notes" };
	const dir = ensureSafeDirectory(agentDir);
	if (!dir.ok) return { ok: false, error: dir.error };
	let backupPath: string | undefined;
	try {
		// Preserve a corrupt existing file instead of silently destroying it.
		if (existsSync(filePath)) {
			const existing = lstatSync(filePath);
			if (existing.isSymbolicLink() || !existing.isFile())
				return { ok: false, error: "unsafe existing checkpoint note path" };
			const probe = readStoredNotes(agentDir, sessionId);
			if (probe.corrupt) {
				const backup = `${filePath}.corrupt-${Date.now()}-${randomBytes(3).toString("hex")}`;
				renameSync(filePath, backup);
				backupPath = backup;
			}
		}
	} catch (error) {
		return { ok: false, error: errorMessage(error) };
	}
	const payload: CheckpointNoteFile = { schemaVersion: 1, sessionId, notes };
	const text = `${JSON.stringify(payload)}\n`;
	if (Buffer.byteLength(text, "utf8") > CHECKPOINT_NOTE_FILE_MAX_BYTES) {
		return { ok: false, error: "checkpoint notes file exceeds size limit" };
	}
	const temp = join(dir.path, `${sessionId}.json.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
	let fd: number | undefined;
	try {
		fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
		fchmodSync(fd, 0o600);
		writeSync(fd, text, 0, "utf8");
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		renameSync(temp, filePath);
		return { ok: true };
	} catch (error) {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// best effort
			}
		}
		try {
			unlinkSync(temp);
		} catch {
			// best effort
		}
		if (backupPath && !existsSync(filePath)) {
			try {
				renameSync(backupPath, filePath);
			} catch {
				// keep the backup name for manual recovery
			}
		}
		return { ok: false, error: errorMessage(error) };
	}
}

function branchEntries(branch: readonly unknown[]): Array<Record<string, unknown>> {
	return branch.filter(isRecord);
}

function messageRecord(entry: Record<string, unknown>): Record<string, unknown> | undefined {
	if (entry.type === "message") return isRecord(entry.message) ? entry.message : undefined;
	if (entry.type === "custom_message" && typeof entry.customType === "string") {
		return {
			role: "custom",
			customType: entry.customType,
			content: entry.content,
		};
	}
	return undefined;
}

function textFromContent(content: unknown, includeToolCalls = false): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!isRecord(block)) continue;
		if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
		else if (block.type === "toolResult") parts.push(textFromContent(block.content, false));
		else if (includeToolCalls && block.type === "toolCall") {
			const args = typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments ?? {});
			parts.push(`${typeof block.name === "string" ? block.name : "tool"} ${args}`);
		}
	}
	return parts.join("\n");
}

function collapseText(value: string, max: number): string {
	const cleaned = value
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

function collectPaths(value: unknown, out: Set<string>, depth = 0): void {
	if (depth > 6 || out.size >= 64) return;
	if (typeof value === "string") return;
	if (Array.isArray(value)) {
		for (const item of value) collectPaths(item, out, depth + 1);
		return;
	}
	if (!isRecord(value)) return;
	for (const [key, child] of Object.entries(value)) {
		if (
			/^(?:path|file_?path|target_?path|old_?path|new_?path|output_?path|dir)$/i.test(key) &&
			typeof child === "string"
		) {
			const cleaned = collapseText(child, 300);
			if (cleaned.length > 0 && cleaned.length <= 300) out.add(cleaned);
		}
		collectPaths(child, out, depth + 1);
	}
}

function buildNoteText(input: {
	range: CheckpointNoteRange;
	baseCheckpointId: string | null;
	counts: CheckpointNoteCounts;
	files: readonly string[];
	corrections: readonly CheckpointNoteCorrection[];
	evidence: readonly CheckpointNoteEvidence[];
	references: readonly CheckpointNoteReference[];
	latestUserExcerpt?: string;
}): string {
	const lines: string[] = [CHECKPOINT_NOTE_MARKER];
	lines.push(
		`range=${input.range.firstEntryId ?? "none"}..${input.range.lastEntryId ?? "none"} entries=${input.range.entryCount}${input.range.entryIdsTruncated ? " (ids truncated)" : ""} base=${input.baseCheckpointId ?? "none"}`,
	);
	lines.push(
		`counts messages=${input.counts.messages} user=${input.counts.user} assistant=${input.counts.assistant} toolCalls=${input.counts.toolCalls} toolResults=${input.counts.toolResults}`,
	);
	if (input.latestUserExcerpt) lines.push(`latestUser: ${input.latestUserExcerpt}`);
	if (input.corrections.length > 0) {
		lines.push(
			`corrections: ${input.corrections
				.slice(0, 6)
				.map((item) => `${item.entryId} ${item.kind}=${item.text}`)
				.join(" | ")}`,
		);
	}
	if (input.references.length > 0) {
		lines.push(
			`references: ${input.references
				.slice(0, 4)
				.map((item) => `${item.entryId} ${item.customType}=${item.text}`)
				.join(" | ")}`,
		);
	}
	if (input.files.length > 0) lines.push(`files: ${input.files.slice(0, 20).join(", ")}`);
	if (input.evidence.length > 0) {
		lines.push(
			`evidence: ${input.evidence
				.slice(0, 10)
				.map((item) => `${item.entryId}:${item.value}`)
				.join(" | ")}`,
		);
	}
	lines.push("Derived navigation note only; verify against raw entries/recall before evidence use or saving.");
	const joined = lines.join("\n");
	return joined.length > CHECKPOINT_NOTE_TEXT_MAX_CHARS
		? `${joined.slice(0, CHECKPOINT_NOTE_TEXT_MAX_CHARS - 1)}…`
		: joined;
}

export function buildCheckpointNote(
	sessionId: string,
	branch: readonly unknown[],
	options: {
		readonly branchLeafId?: string | null;
		readonly baseCheckpointId?: string | null;
		readonly model?: { readonly provider?: string; readonly id?: string } | null;
		readonly now?: number;
	} = {},
): CheckpointNote {
	if (!isSafeCheckpointNoteSessionId(sessionId)) throw new Error("invalid session id for checkpoint note");
	const entries = branchEntries(branch);
	let lastCompactionIndex = -1;
	let baseCheckpointId = options.baseCheckpointId ?? null;
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i]!;
		if (entry.type === "compaction") {
			lastCompactionIndex = i;
			const details = isRecord(entry.details) ? entry.details : undefined;
			baseCheckpointId =
				typeof details?.checkpointId === "string"
					? details.checkpointId
					: typeof entry.id === "string"
						? entry.id
						: baseCheckpointId;
		}
	}
	const rangeEntries = entries.slice(lastCompactionIndex + 1);
	const ids = rangeEntries
		.map((entry) => (typeof entry.id === "string" ? entry.id : null))
		.filter((id): id is string => id !== null);
	const hash = createHash("sha256");
	const files = new Set<string>();
	const corrections: CheckpointNoteCorrection[] = [];
	const evidence: CheckpointNoteEvidence[] = [];
	const references: CheckpointNoteReference[] = [];
	const counts = { messages: 0, user: 0, assistant: 0, toolCalls: 0, toolResults: 0, compactions: 0 };
	for (const entry of entries) if (entry.type === "compaction") counts.compactions += 1;
	const evidenceSeen = new Set<string>();
	const now = options.now ?? Date.now();
	for (const entry of rangeEntries) {
		const id = typeof entry.id === "string" ? entry.id : "unknown";
		const entryText = JSON.stringify(entry);
		hash.update(id);
		hash.update("\0");
		hash.update(typeof entry.type === "string" ? entry.type : "unknown");
		hash.update("\0");
		hash.update(String(entry.timestamp ?? ""));
		hash.update("\0");
		hash.update(String(entry.parentId ?? ""));
		hash.update("\0");
		hash.update(entryText);
		hash.update("\n");
		if (
			entry.type === "custom_message" &&
			entry.customType === "subagent-discuss-message" &&
			references.length < 16
		) {
			references.push({
				entryId: id,
				customType: "subagent-discuss-message",
				text: collapseText(textFromContent(entry.content, false), 240),
			});
		}
		const message = messageRecord(entry);
		if (!message) continue;
		counts.messages += 1;
		const role = typeof message.role === "string" ? message.role : "";
		if (role === "user") counts.user += 1;
		if (role === "assistant") counts.assistant += 1;
		const content = message.content;
		const roleIsToolResult = role === "toolResult" || role === "tool";
		if (roleIsToolResult) counts.toolResults += 1;
		if (Array.isArray(content)) {
			for (const block of content) {
				if (!isRecord(block)) continue;
				if (block.type === "toolCall") {
					counts.toolCalls += 1;
					if (block.arguments !== undefined) collectPaths(block.arguments, files);
				} else if (block.type === "toolResult" && !roleIsToolResult) {
					counts.toolResults += 1;
				}
			}
		} else if (isRecord(content)) {
			if (content.type === "toolResult" && !roleIsToolResult) counts.toolResults += 1;
			if (content.type === "toolCall") counts.toolCalls += 1;
		}
		const allText = textFromContent(content, true);
		const visibleText = textFromContent(content, false);
		if (role === "user" && corrections.length < 12) {
			const correction = checkpointCorrection(visibleText);
			if (correction) corrections.push({ entryId: id, kind: correction.kind, text: collapseText(visibleText, 240) });
		}
		for (const match of allText.matchAll(/https?:\/\/[^\s)\]>"']+/g)) {
			const value = match[0]!.slice(0, 400);
			const key = `url:${value}`;
			if (!evidenceSeen.has(key) && evidence.length < 24) {
				evidenceSeen.add(key);
				evidence.push({ entryId: id, kind: "url", value });
			}
		}
		for (const match of allText.matchAll(/arXiv:\s*(\d{4}\.\d{4,5})/gi)) {
			const value = `arXiv:${match[1]}`;
			const key = `arxiv:${value}`;
			if (!evidenceSeen.has(key) && evidence.length < 24) {
				evidenceSeen.add(key);
				evidence.push({ entryId: id, kind: "arxiv", value });
			}
		}
	}
	const sortedFiles = [...files].sort().slice(0, 48);
	const entryIdsTruncated = ids.length > CHECKPOINT_NOTE_MAX_ENTRY_IDS;
	const limitedIds = entryIdsTruncated ? [...ids.slice(0, 50), ...ids.slice(-150)] : ids;
	const range: CheckpointNoteRange = {
		firstEntryId: ids[0] ?? null,
		lastEntryId: ids.at(-1) ?? null,
		entryCount: ids.length,
		entryIds: limitedIds,
		entryIdsTruncated,
		rawDigest: hash.digest("hex"),
	};
	let latestUserExcerpt = "";
	for (const entry of rangeEntries) {
		const message = messageRecord(entry);
		if (!message || (typeof message.role === "string" && message.role !== "user")) continue;
		const excerpt = collapseText(textFromContent(message.content, false), 200);
		if (excerpt.length > 0) latestUserExcerpt = excerpt;
	}
	const text = buildNoteText({
		range,
		baseCheckpointId,
		counts,
		files: sortedFiles,
		corrections,
		evidence,
		references,
		...(latestUserExcerpt ? { latestUserExcerpt } : {}),
	});
	const id = `cn-${createHash("sha256")
		.update(`${sessionId}\0${range.rawDigest}\0${options.branchLeafId ?? ""}`)
		.digest("hex")
		.slice(0, 16)}`;
	return {
		schemaVersion: 1,
		id,
		sessionId,
		kind: "working_checkpoint_reference_note",
		derived: true,
		notEvidence: true,
		notAuthorization: true,
		status: "prepared",
		branchLeafId: typeof options.branchLeafId === "string" ? options.branchLeafId : null,
		baseCheckpointId,
		range,
		counts,
		files: sortedFiles,
		corrections,
		evidence,
		references,
		...(options.model && (options.model.provider !== undefined || options.model.id !== undefined)
			? {
					model: {
						...(options.model.provider ? { provider: options.model.provider } : {}),
						...(options.model.id ? { id: options.model.id } : {}),
					},
				}
			: {}),
		createdAt: now,
		updatedAt: now,
		text,
		noteTokens: Math.ceil(text.length / 4),
	};
}

export function readCheckpointNotes(agentDir: string, sessionId: string): CheckpointNoteReadResult {
	return readStoredNotes(agentDir, sessionId);
}

export function prepareCheckpointNote(input: PrepareCheckpointNoteInput): PrepareCheckpointNoteResult {
	const read = readStoredNotes(input.agentDir, input.sessionId);
	const warnings = [...read.warnings];
	if (!isSafeCheckpointNoteSessionId(input.sessionId)) {
		return { ok: false, warnings, error: "invalid session id for checkpoint note" };
	}
	const now = input.now ?? Date.now();
	let fresh: CheckpointNote;
	try {
		fresh = buildCheckpointNote(input.sessionId, input.branch, {
			branchLeafId: input.branchLeafId ?? null,
			model: input.model ?? null,
			now,
		});
	} catch (error) {
		return { ok: false, warnings, error: errorMessage(error) };
	}
	const existing = read.notes.find((note) => note.id === fresh.id);
	if (existing?.status === "committed") {
		return { ok: true, note: existing, warnings };
	}
	const notes: CheckpointNote[] = read.notes.map((note): CheckpointNote => {
		if (note.id === fresh.id) return fresh;
		if (note.status === "prepared") return { ...note, status: "stale", updatedAt: now };
		return note;
	});
	if (!existing) notes.push(fresh);
	const pruned = [...notes].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, CHECKPOINT_NOTE_MAX_PER_SESSION);
	const written = writeNotesFile(input.agentDir, input.sessionId, pruned);
	if (!written.ok) return { ok: false, note: fresh, warnings, error: written.error };
	return { ok: true, note: pruned.find((note) => note.id === fresh.id) ?? fresh, warnings };
}

export function commitCheckpointNote(input: CommitCheckpointNoteInput): PrepareCheckpointNoteResult {
	const read = readStoredNotes(input.agentDir, input.sessionId);
	const warnings = [...read.warnings];
	if (read.corrupt && !read.exists) {
		return { ok: false, warnings, error: "checkpoint notes file is unavailable" };
	}
	const now = input.now ?? Date.now();
	const index = read.notes.findIndex((note) => note.id === input.noteId);
	if (index < 0) {
		return { ok: false, warnings, error: "checkpoint note not found (range needs recheck)" };
	}
	const current = read.notes[index]!;
	const committed: CheckpointNote = {
		...current,
		status: "committed",
		checkpointId: input.checkpointId,
		committedAt: current.committedAt ?? now,
		updatedAt: now,
	};
	const notes = read.notes.map((note, noteIndex) => (noteIndex === index ? committed : note));
	const written = writeNotesFile(input.agentDir, input.sessionId, notes);
	if (!written.ok) return { ok: false, note: committed, warnings, error: written.error };
	return { ok: true, note: committed, warnings };
}

export function stalePreparedCheckpointNotes(input: StaleCheckpointNotesInput): {
	ok: boolean;
	count: number;
	warnings: readonly string[];
} {
	const read = readStoredNotes(input.agentDir, input.sessionId);
	const warnings = [...read.warnings];
	if (read.corrupt || !read.exists || read.notes.length === 0) return { ok: true, count: 0, warnings };
	const now = input.now ?? Date.now();
	let count = 0;
	const notes = read.notes.map((note): CheckpointNote => {
		if (note.status !== "prepared") return note;
		count += 1;
		return { ...note, status: "stale", updatedAt: now };
	});
	if (count === 0) return { ok: true, count: 0, warnings };
	const written = writeNotesFile(input.agentDir, input.sessionId, notes);
	return { ok: written.ok, count, warnings };
}

const checkpointCommitFailures = new Map<string, Array<{ noteId: string; error: string; at: number }>>();

/** Process-local record of note commits that failed after kernel compaction. */
export function recordCheckpointCommitFailure(
	agentDir: string,
	sessionId: string,
	noteId: string,
	error: string,
): void {
	const key = `${agentDir}\u0000${sessionId}`;
	const entries = checkpointCommitFailures.get(key) ?? [];
	entries.push({ noteId, error: error.slice(0, 240), at: Date.now() });
	checkpointCommitFailures.set(key, entries.slice(-8));
}

export function readCheckpointCommitFailures(
	agentDir: string | undefined,
	sessionId: string | null | undefined,
): ReadonlyArray<{ noteId: string; error: string; at: number }> {
	if (!agentDir || !sessionId) return [];
	return checkpointCommitFailures.get(`${agentDir}\u0000${sessionId}`) ?? [];
}

export function summarizeCheckpointNotes(
	agentDir: string | undefined,
	sessionId: string | null | undefined,
	branchIds?: ReadonlySet<string>,
): CheckpointNoteSummary {
	if (!agentDir || !sessionId) {
		return { available: false, committed: 0, prepared: 0, stale: 0, corrupt: false, warnings: [] };
	}
	const read = readStoredNotes(agentDir, sessionId);
	const scoped = branchIds
		? read.notes.filter((note) => note.branchLeafId === null || branchIds.has(note.branchLeafId))
		: read.notes;
	const committed = scoped.filter((note) => note.status === "committed");
	const latest = [...committed].sort((a, b) => (b.committedAt ?? b.updatedAt) - (a.committedAt ?? a.updatedAt))[0];
	return {
		available: read.exists && !read.corrupt,
		committed: committed.length,
		prepared: scoped.filter((note) => note.status === "prepared").length,
		stale: scoped.filter((note) => note.status === "stale").length,
		corrupt: read.corrupt,
		warnings: read.warnings,
		...(latest
			? {
					latestCommitted: {
						id: latest.id,
						...(latest.checkpointId ? { checkpointId: latest.checkpointId } : {}),
						updatedAt: latest.committedAt ?? latest.updatedAt,
						range: latest.range,
					},
				}
			: {}),
	};
}

/** Cheap change detector for sidebar caching; never exposes note content. */
export function checkpointNotesSignature(agentDir: string | undefined, sessionId: string | null | undefined): string {
	if (!agentDir || !sessionId) return "none";
	const path = noteFilePath(agentDir, sessionId);
	if (!path) return "invalid";
	try {
		const info = lstatSync(path);
		if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) return "unsafe";
		return `${info.size}:${info.mtimeMs}:${info.ino}`;
	} catch {
		return "missing";
	}
}
