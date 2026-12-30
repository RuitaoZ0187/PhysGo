// W01/W02 Save Work uncompressed evidence snapshot. Reads the current main
// branch's raw entries (including pre-compaction entries), current-session
// panel metadata and checksum-verified completed subagent sessions, current
// session background jobs, and session-side Working Checkpoint reference notes.
// Read-only, symlink-safe and scoped to the current workspace/session.

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join, resolve } from "node:path";
import { readCheckpointCommitFailures, readCheckpointNotes } from "./checkpoint-notes.ts";

const MAX_FILE_BYTES = 2_000_000;
const MAX_CHECKPOINT_BYTES = 8 * 1024 * 1024 + 64;
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const JOB_FILE_PATTERN = /^(job[1-9][0-9]{0,14})\.json$/;
const PANEL_ALIAS_PATTERN = /^(worker|reviewer|thinker|codex|discuss)-[1-9][0-9]{0,7}$/;
const CHECKPOINT_ROLES = new Set(["worker", "reviewer", "thinker", "codex", "discuss"]);

type SessionManagerLike = {
	getEntries?: () => unknown[];
	getBranch?: () => unknown[];
	getHeader?: () => unknown;
	getLeafId?: () => string | null;
	getSessionId?: () => string;
};

export interface SaveWorkSnapshotInput {
	readonly agentDir: string;
	readonly workspace: string;
	readonly projectRoot: string;
	readonly sessionManager?: SessionManagerLike;
	readonly sessionId?: string;
	readonly now?: () => string;
	readonly range?: { source: string; offset: number };
}

function safeJson(value: unknown): unknown {
	try {
		return JSON.parse(JSON.stringify(value));
	} catch {
		return String(value);
	}
}

function lstatSafe(path: string) {
	try {
		return lstatSync(path);
	} catch {
		return undefined;
	}
}

function sha256Hex(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

/** Walk real directory components from base; reject symlinks at every level. */
function safeDirectory(
	base: string,
	segments: readonly string[],
	warnings: string[],
	label: string,
): string | undefined {
	const baseStat = lstatSafe(base);
	if (!baseStat) return undefined;
	if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
		warnings.push(`${label}: base path is not a real directory`);
		return undefined;
	}
	let current = base;
	for (const segment of segments) {
		if (
			segment.length === 0 ||
			segment === "." ||
			segment === ".." ||
			segment.includes("/") ||
			segment.includes("\\")
		) {
			warnings.push(`${label}: unsafe path segment`);
			return undefined;
		}
		current = join(current, segment);
		const stat = lstatSafe(current);
		if (!stat) return undefined;
		if (stat.isSymbolicLink()) {
			warnings.push(
				`${label}: refused symbolic link at ${segments.slice(0, segments.indexOf(segment) + 1).join("/")}`,
			);
			return undefined;
		}
		if (!stat.isDirectory()) {
			warnings.push(`${label}: expected directory at ${segment}`);
			return undefined;
		}
	}
	return current;
}

function listRealDirectory(dir: string | undefined, warnings: string[], label: string): string[] {
	if (!dir) return [];
	try {
		return readdirSync(dir).sort();
	} catch (error) {
		warnings.push(`${label}: cannot list directory (${error instanceof Error ? error.message : String(error)})`);
		return [];
	}
}

function readRegularFile(
	path: string,
	warnings: string[],
	label: string,
	maxBytes: number = MAX_FILE_BYTES,
): { buffer: Buffer } | undefined {
	const stat = lstatSafe(path);
	if (!stat) return undefined;
	if (stat.isSymbolicLink()) {
		warnings.push(`${label}: refused symbolic link`);
		return undefined;
	}
	if (!stat.isFile()) {
		warnings.push(`${label}: not a regular file`);
		return undefined;
	}
	if (stat.size > maxBytes) {
		warnings.push(`${label}: file exceeds ${maxBytes} bytes`);
		return undefined;
	}
	let fd: number | undefined;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const opened = fstatSync(fd);
		if (!opened.isFile() || opened.nlink !== 1 || opened.size > maxBytes) {
			warnings.push(`${label}: unsafe file metadata`);
			return undefined;
		}
		const bytes = Buffer.alloc(opened.size);
		let offset = 0;
		while (offset < opened.size) {
			const read = readSync(fd, bytes, offset, opened.size - offset, offset);
			if (read <= 0) {
				warnings.push(`${label}: short read`);
				return undefined;
			}
			offset += read;
		}
		return { buffer: bytes };
	} catch (error) {
		warnings.push(`${label}: cannot read (${error instanceof Error ? error.message : String(error)})`);
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// best effort
			}
		}
	}
}

function readRegularText(path: string, warnings: string[], label: string): string | undefined {
	const read = readRegularFile(path, warnings, label);
	return read?.buffer.toString("utf8");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface PanelBinding {
	readonly alias: string;
	readonly role: "worker" | "reviewer" | "thinker" | "codex" | "discuss";
	readonly task: string;
	readonly taskMode: "artifact" | "evidence";
	readonly contextMode: "clean" | "brief" | "fork";
	readonly route: { readonly provider: string; readonly model: string; readonly thinking: string };
}

function parsePanelBinding(parsed: unknown, alias: string): PanelBinding | undefined {
	if (!isRecord(parsed) || parsed.alias !== alias || typeof parsed.role !== "string") return undefined;
	if (!PANEL_ALIAS_PATTERN.test(alias) || !CHECKPOINT_ROLES.has(parsed.role)) return undefined;
	if (parsed.taskMode !== "artifact" && parsed.taskMode !== "evidence") return undefined;
	if (parsed.contextMode !== "clean" && parsed.contextMode !== "brief" && parsed.contextMode !== "fork")
		return undefined;
	if (typeof parsed.task !== "string" || parsed.task.length === 0) return undefined;
	const route = parsed.route;
	if (!isRecord(route)) return undefined;
	if (typeof route.provider !== "string" || typeof route.model !== "string" || typeof route.thinking !== "string")
		return undefined;
	return {
		alias,
		role: parsed.role as PanelBinding["role"],
		task: parsed.task,
		taskMode: parsed.taskMode,
		contextMode: parsed.contextMode,
		route: { provider: route.provider, model: route.model, thinking: route.thinking },
	};
}

function checkpointBinding(workspace: string, sessionId: string, panel: PanelBinding) {
	const key = sha256Hex(JSON.stringify([resolve(workspace), sessionId, panel.alias]));
	const binding = JSON.stringify([
		"v1",
		key,
		panel.role,
		panel.taskMode,
		panel.contextMode,
		panel.task,
		panel.route.provider,
		panel.route.model,
		panel.route.thinking,
	]);
	return { key, binding };
}

function collectSubagents(
	agentDir: string,
	workspace: string,
	sessionId: string | undefined,
	warnings: string[],
	branch: Set<string> | undefined,
	selectedOnly = false,
) {
	const root = safeDirectory(agentDir, ["physgo", "subagents"], warnings, "subagents");
	if (!root) {
		return {
			panels: [] as Array<{ file: string; entry: unknown }>,
			checkpoints: [] as Array<{ file: string; alias: string; checksumVerified: true; entries: unknown[] }>,
			skippedOtherSessions: 0,
			closedPanels: 0,
			pending: [] as unknown[],
			integrity: "sha256-verified",
		};
	}
	let skippedOtherSessions = 0;
	let closedPanels = 0;
	const panels: Array<{ file: string; entry: unknown }> = [];
	const bindings = new Map<string, PanelBinding>();
	if (sessionId) {
		const key = sha256Hex(JSON.stringify([workspace, sessionId]));
		const panelDir = safeDirectory(root, ["panels", key], warnings, "subagent panels");
		if (panelDir) {
			for (const file of listRealDirectory(panelDir, warnings, "subagent panels")) {
				if (!file.endsWith(".json") || file.startsWith(".")) continue;
				const alias = file.slice(0, -5);
				if (!PANEL_ALIAS_PATTERN.test(alias)) continue;
				const text = readRegularText(join(panelDir, file), warnings, `subagent panel ${file}`);
				if (text === undefined) continue;
				let parsed: unknown;
				try {
					parsed = JSON.parse(text);
				} catch {
					warnings.push(`subagent panel ${file}: invalid JSON`);
					continue;
				}
				if (!isRecord(parsed) || parsed.key !== key) {
					skippedOtherSessions += 1;
					continue;
				}
				if (parsed.closed === true) {
					// Normal /chat close writes a closed marker without binding
					// metadata and its private side content stays out of the main
					// snapshot; it is neither an error nor a binding candidate.
					closedPanels += 1;
					continue;
				}
				if (parsed.parentSessionId !== undefined && parsed.parentSessionId !== sessionId) {
					skippedOtherSessions += 1;
					continue;
				}
				// A Discuss quote is already in the main branch. Never copy the private thread.
				if (alias.startsWith("discuss-") || parsed.role === "discuss") continue;
				if (!branch || (parsed.anchor !== null && typeof parsed.anchor !== "string")) {
					warnings.push(`subagent panel ${file}: branch unknown; omitted`);
					continue;
				}
				if (
					selectedOnly &&
					(parsed.anchor === null ||
						(typeof parsed.label === "string" && /^save-work-[a-f0-9-]{36}$/.test(parsed.label)))
				)
					continue;
				if (typeof parsed.anchor === "string" && !branch.has(parsed.anchor)) continue;
				const binding = parsePanelBinding(parsed, alias);
				if (!binding) {
					warnings.push(`subagent panel ${file}: invalid panel binding metadata`);
					continue;
				}
				bindings.set(alias, binding);
				panels.push({ file, entry: safeJson(parsed) });
			}
		}
	}
	const checkpoints: Array<{ file: string; alias: string; checksumVerified: true; entries: unknown[] }> = [];
	const checkpointDir = safeDirectory(root, ["checkpoints"], warnings, "subagent checkpoints");
	if (!checkpointDir && sessionId)
		for (const alias of bindings.keys())
			warnings.push("subagent checkpoint " + alias + ": missing original, inspect panel and task status");
	if (checkpointDir && sessionId) {
		// Only files whose key is derived from the current parent session and a
		// panel alias of this session are ever opened. Other sessions' files are
		// never read, so same-workspace parents cannot leak child history here.
		for (const [alias, binding] of bindings) {
			const { key, binding: expectedBinding } = checkpointBinding(workspace, sessionId, binding);
			const file = `${key}.session`;
			const path = join(checkpointDir, file);
			const large = path + ".original";
			const useLarge = lstatSafe(large) !== undefined;
			const panel = panels.find((p) => p.file === alias + ".json")?.entry;
			if (isRecord(panel) && panel.status === "running")
				warnings.push(alias + ": still running; only a prior snapshot may be available");
			if (!useLarge && !lstatSafe(path)) {
				warnings.push("subagent checkpoint " + alias + ": missing original");
				continue;
			}
			const read = readRegularFile(
				useLarge ? large : path,
				warnings,
				"subagent checkpoint " + alias,
				useLarge ? 64 * 1024 * 1024 : MAX_CHECKPOINT_BYTES,
			);
			if (!read) continue;
			if (read.buffer.length <= 64) {
				warnings.push(`subagent checkpoint ${alias}: truncated checkpoint`);
				continue;
			}
			const prefix = read.buffer.subarray(0, 64).toString("ascii");
			if (!/^[0-9a-f]{64}$/.test(prefix)) {
				warnings.push(`subagent checkpoint ${alias}: invalid checksum prefix`);
				continue;
			}
			const data = read.buffer.subarray(64);
			const expected = sha256Hex(Buffer.concat([Buffer.from(expectedBinding, "utf8"), data]));
			if (prefix !== expected) {
				warnings.push(`subagent checkpoint ${alias}: checksum mismatch (checkpoint ignored; range needs recheck)`);
				continue;
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(data.toString("utf8"));
			} catch {
				warnings.push(`subagent checkpoint ${alias}: invalid session JSON`);
				continue;
			}
			const header = Array.isArray(parsed) && isRecord(parsed[0]) ? parsed[0] : undefined;
			if (!header || header.cwd !== workspace) {
				skippedOtherSessions += 1;
				continue;
			}
			checkpoints.push({
				file: useLarge ? file + ".original" : file,
				alias,
				checksumVerified: true,
				entries: parsed as unknown[],
			});
		}
	}
	return {
		panels,
		checkpoints,
		skippedOtherSessions,
		closedPanels,
		pending: [] as unknown[],
		integrity: "sha256-verified",
	};
}

function collectBackground(
	agentDir: string,
	workspace: string,
	sessionId: string | undefined,
	warnings: string[],
	branch: Set<string> | undefined,
	selectedOnly = false,
) {
	const dir = safeDirectory(agentDir, ["physgo", "background", "jobs"], warnings, "background jobs");
	if (!dir) return { jobs: [], skippedOtherSessions: 0 };
	let skippedOtherSessions = 0;
	const jobs: Array<{ id: string; record: unknown; log: string | null; result: unknown }> = [];
	for (const file of listRealDirectory(dir, warnings, "background jobs")) {
		const match = JOB_FILE_PATTERN.exec(file);
		if (!match) continue;
		const id = match[1]!;
		const recordText = readRegularText(join(dir, file), warnings, `background job ${id}`);
		if (recordText === undefined) continue;
		let record: unknown;
		try {
			record = JSON.parse(recordText);
		} catch {
			warnings.push(`background job ${id}: invalid job JSON`);
			continue;
		}
		if (!isRecord(record)) {
			warnings.push(`background job ${id}: invalid job record`);
			continue;
		}
		const owner = typeof record.ownerSessionId === "string" ? record.ownerSessionId : undefined;
		const recordSession = typeof record.sessionId === "string" ? record.sessionId : undefined;
		const cwd = typeof record.cwd === "string" ? record.cwd : undefined;
		const ownedBySession = sessionId !== undefined && (owner === sessionId || recordSession === sessionId);
		if (cwd !== workspace || (owner && owner !== sessionId) || (recordSession && recordSession !== sessionId)) {
			skippedOtherSessions += 1;
			continue;
		}
		if (!ownedBySession || !branch || (record.branchLeafId !== null && typeof record.branchLeafId !== "string")) {
			warnings.push(`background job ${id}: session or branch unknown; omitted`);
			continue;
		}
		if (selectedOnly && record.branchLeafId === null) continue;
		if (typeof record.branchLeafId === "string" && !branch.has(record.branchLeafId)) continue;
		const log =
			readRegularFile(
				join(dir, id + ".log"),
				warnings,
				"background job " + id + " log",
				4 * 1024 * 1024,
			)?.buffer.toString("utf8") ?? null;
		const resultText = readRegularText(join(dir, `${id}.result.json`), warnings, `background job ${id} result`);
		let result: unknown = null;
		if (resultText !== undefined) {
			try {
				result = JSON.parse(resultText);
			} catch {
				result = resultText;
			}
		}
		jobs.push({ id, record: safeJson(record), log, result });
	}
	return { jobs, skippedOtherSessions };
}

/** Only checkpoints bound to selected entries. Never include private Chat or model reasoning. */
export function selectedAttachments(agentDir: string, cwd: string, session: string, ids: Set<string>) {
	const warnings: string[] = [];
	const { checkpoints, panels } = collectSubagents(agentDir, cwd, session, warnings, ids, true);
	const { jobs } = collectBackground(agentDir, cwd, session, warnings, ids, true);
	const agents = panels.map(({ entry }) => {
		if (!isRecord(entry)) return undefined;
		const checkpoint = checkpoints.find((c) => c.alias === entry.alias);
		const messages = checkpoint?.entries.flatMap((e) => {
			if (!isRecord(e) || e.type !== "message" || !isRecord(e.message)) return [];
			const m = e.message;
			if (!["assistant", "toolResult", "user"].includes(String(m.role))) return [];
			const text =
				typeof m.content === "string"
					? m.content
					: Array.isArray(m.content)
						? m.content
								.map((block) => {
									if (!isRecord(block) || block.hidden || block.redacted) return "";
									if (block.type === "image") return "[Image unavailable — verify original]";
									return block.type === "text" && typeof block.text === "string" ? block.text : "";
								})
								.join("\n")
						: "";
			return [{ id: e.id, at: e.timestamp, role: m.role, text }];
		});
		return { alias: entry.alias, anchor: entry.anchor, status: entry.status, messages };
	});
	const background = jobs.map(({ id, record, log, result }) => ({
		id,
		log,
		result,
		...(isRecord(record) ? { status: record.status, anchor: record.branchLeafId } : {}),
	}));
	return agents.length || background.length || warnings.length ? { agents, background, warnings } : undefined;
}
function currentBranchIds(
	sessionManager: SessionManagerLike | undefined,
): { ids: Set<string>; leafId: string | null } | undefined {
	if (!sessionManager || typeof sessionManager.getBranch !== "function") return undefined;
	try {
		const branch = sessionManager.getBranch();
		if (!Array.isArray(branch)) return undefined;
		const ids = new Set<string>();
		for (const entry of branch) {
			if (isRecord(entry) && typeof entry.id === "string") ids.add(entry.id);
		}
		const leafId = typeof sessionManager.getLeafId === "function" ? sessionManager.getLeafId() : null;
		return { ids, leafId: typeof leafId === "string" ? leafId : null };
	} catch {
		return undefined;
	}
}

export function collectSaveWorkSnapshot(input: SaveWorkSnapshotInput) {
	const warnings: string[] = [];
	const manager = input.sessionManager;
	let mainComplete = true;
	let header: unknown = null;
	let entries: unknown[] = [];
	let mainSource: "branch" | "entries" = "entries";
	let branchLeafId: string | null = null;
	if (!manager || typeof manager.getEntries !== "function" || typeof manager.getBranch !== "function") {
		mainComplete = false;
		warnings.push("main session manager unavailable; raw main entries were not collected");
	} else {
		if (typeof manager.getHeader === "function") {
			try {
				header = safeJson(manager.getHeader());
			} catch (error) {
				mainComplete = false;
				warnings.push(`main header: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		try {
			const rawEntries = manager.getBranch();
			if (!Array.isArray(rawEntries)) throw new Error("getBranch did not return an array");
			entries = safeJson(
				rawEntries.map((row) => {
					if (!isRecord(row) || !isRecord(row.message)) return row;
					const m = row.message;
					if (
						m.role !== "toolResult" ||
						m.toolName !== "workflow_read" ||
						!isRecord(m.details) ||
						m.details.op !== "save_work_snapshot"
					)
						return row;
					return {
						...row,
						message: {
							role: m.role,
							toolName: m.toolName,
							toolCallId: m.toolCallId,
							timestamp: m.timestamp,
							derived: "save_work_snapshot",
							originalEntryId: row.id,
						},
					};
				}),
			) as unknown[];
			mainSource = "branch";
			const leaf = manager.getLeafId?.();
			branchLeafId = typeof leaf === "string" ? leaf : null;
		} catch (error) {
			mainComplete = false;
			warnings.push(`main entries: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (!input.sessionId)
		warnings.push("sessionId unavailable; scoped subagent/background filtering cannot be verified");
	const branch = currentBranchIds(manager);
	const subagentWarningsBefore = warnings.length;
	const subagents = collectSubagents(input.agentDir, input.workspace, input.sessionId, warnings, branch?.ids);
	const backgroundWarningsBefore = warnings.length;
	const background = collectBackground(input.agentDir, input.workspace, input.sessionId, warnings, branch?.ids);
	const rawIncomplete =
		!mainComplete || warnings.length > subagentWarningsBefore || warnings.length > backgroundWarningsBefore;

	let notesRead: ReturnType<typeof readCheckpointNotes> | undefined;
	if (input.sessionId) {
		notesRead = readCheckpointNotes(input.agentDir, input.sessionId);
		warnings.push(...notesRead.warnings);
	}
	const currentNotes = (notesRead?.notes ?? []).filter((note) => {
		if (!branch) return true;
		if (note.branchLeafId === null) return true;
		return branch.ids.has(note.branchLeafId);
	});
	const otherBranchCommitted = (notesRead?.notes ?? []).filter(
		(note) => note.status === "committed" && !currentNotes.includes(note),
	).length;
	const committedAll = currentNotes.filter((note) => note.status === "committed");
	const committed = committedAll;
	const prepared = currentNotes
		.filter((note) => note.status === "prepared")
		.map((note) => ({
			id: note.id,
			status: note.status,
			branchLeafId: note.branchLeafId,
			range: note.range,
			counts: note.counts,
			updatedAt: note.updatedAt,
		}));
	const stale = currentNotes
		.filter((note) => note.status === "stale")
		.map((note) => ({
			id: note.id,
			status: note.status,
			branchLeafId: note.branchLeafId,
			range: note.range,
			counts: note.counts,
			updatedAt: note.updatedAt,
		}));
	// Compare Working Checkpoint compaction entries with committed notes. A
	// missing/corrupt note means the affected checkpoint range needs recheck,
	// even though raw entries remain complete.
	const recheckRanges: Array<Record<string, unknown>> = [];
	const committedById = new Map(committed.map((note) => [note.id, note]));
	for (const entry of entries) {
		if (!isRecord(entry) || entry.type !== "compaction") continue;
		const details = isRecord(entry.details) ? entry.details : undefined;
		if (!details || details.kind !== "working_checkpoint") continue;
		const noteId = typeof details.workingCheckpointNoteId === "string" ? details.workingCheckpointNoteId : null;
		const checkpointId = typeof details.checkpointId === "string" ? details.checkpointId : null;
		const note = noteId ? committedById.get(noteId) : undefined;
		if (!note) {
			recheckRanges.push({
				checkpointId,
				noteId,
				baseCheckpointId: typeof details.baseCheckpointId === "string" ? details.baseCheckpointId : null,
				...(Array.isArray(details.sourceRanges) ? { sourceRanges: safeJson(details.sourceRanges) } : {}),
				reason: notesRead?.corrupt ? "notes-corrupt" : noteId ? "note-not-committed" : "note-missing",
			});
		}
	}
	const commitFailures = readCheckpointCommitFailures(input.agentDir, input.sessionId);
	for (const failure of commitFailures) {
		const already = recheckRanges.some((range) => range.noteId === failure.noteId);
		if (!already) {
			recheckRanges.push({
				checkpointId: null,
				noteId: failure.noteId,
				baseCheckpointId: null,
				reason: "commit-failed",
				error: failure.error,
			});
		} else {
			const range = recheckRanges.find((item) => item.noteId === failure.noteId);
			if (range) range.commitError = failure.error;
		}
	}
	if (commitFailures.length > 0) {
		warnings.push(
			`working checkpoint note commit failed for ${commitFailures.length} note(s); affected range needs recheck`,
		);
	}
	if (recheckRanges.length > 0) {
		warnings.push(`working checkpoint notes incomplete: ${recheckRanges.length} checkpoint range(s) need recheck`);
	}
	const notesComplete = !(notesRead?.corrupt ?? false) && recheckRanges.length === 0;
	const workingCheckpointNotes = {
		sessionId: input.sessionId ?? null,
		status: notesRead?.corrupt
			? "corrupt"
			: recheckRanges.length > 0
				? committed.length > 0
					? "partial"
					: "missing"
				: committed.length > 0 || prepared.length > 0 || stale.length > 0
					? "available"
					: "none",
		recheckRange: (notesRead?.corrupt ?? false) || recheckRanges.length > 0,
		recheckRanges,
		commitFailures,
		committed,
		prepared,
		stale,
		otherBranchCommitted,
		warnings: notesRead?.warnings ?? [],
	};
	const ranges: { source: string; length: number; sha256: string }[] = [];
	let excerpt: { source: string; offset: number; text: string; next: number | null; sha256: string } | undefined;
	function projectRange(source: string, text: string) {
		if (text.length <= 250000 && input.range?.source !== source) return false;
		const sha256 = sha256Hex(text);
		ranges.push({ source, length: text.length, sha256 });
		if (input.range?.source === source) {
			const offset = input.range.offset;
			if (offset > text.length) throw new Error("Invalid snapshot offset");
			const end = Math.min(text.length, offset + 64000);
			excerpt = { source, offset, text: text.slice(offset, end), next: end < text.length ? end : null, sha256 };
		}
		return true;
	}
	for (const item of subagents.checkpoints)
		if (projectRange("child:" + item.alias, JSON.stringify(item.entries))) item.entries = [];
	for (const item of background.jobs) if (item.log && projectRange("log:" + item.id, item.log)) item.log = null;
	const mainCount = entries.length;
	if (projectRange("main", JSON.stringify(entries))) entries = [];
	if (input.range && !excerpt) throw new Error("Requested original not found in this branch");
	if (ranges.length)
		warnings.push("Partial view: read ranges with save_work_snapshot source and offset before summarizing");
	const snapshot = {
		ranges,
		excerpt,
		schema: "pg-save-work-snapshot-1",
		at: (input.now ?? (() => new Date().toISOString()))(),
		workspace: input.workspace,
		projectRoot: input.projectRoot,
		sessionId: input.sessionId ?? null,
		uncompressed: mainComplete,
		complete: !ranges.length && !rawIncomplete && Boolean(input.sessionId) && notesComplete,
		integrity: {
			main: "raw-session-entries",
			mainSource,
			subagentCheckpoints: subagents.integrity,
			workingCheckpointNotes: notesRead?.corrupt ? "corrupt" : "session-sidecar",
		},
		main: {
			sessionId: input.sessionId ?? null,
			header,
			entryCount: mainCount,
			entries,
			source: mainSource,
			branchLeafId,
			...(branch ? { branchEntryCount: branch.ids.size } : {}),
		},
		subagents: {
			panels: subagents.panels,
			pending: subagents.pending,
			checkpoints: subagents.checkpoints,
			trees: [],
			skippedOtherSessions: subagents.skippedOtherSessions,
			closedPanels: subagents.closedPanels,
		},
		background: {
			jobs: background.jobs,
			skippedOtherSessions: background.skippedOtherSessions,
		},
		workingCheckpointNotes,
		warnings,
	};
	if (Buffer.byteLength(JSON.stringify(snapshot), "utf8") > MAX_SNAPSHOT_BYTES) {
		throw new Error(
			`SAVE_WORK_SNAPSHOT_TOO_LARGE: snapshot exceeds ${MAX_SNAPSHOT_BYTES} bytes; inspect or reduce session records before Save Work`,
		);
	}
	return snapshot;
}
