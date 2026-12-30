// UI history is separate from model messages and never grants tool or dispatch authority.
import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import {
	AgentActivity,
	agentThinkingObservation,
	agentToolObservation,
	DISCUSSION_DISPLAY_LIMIT,
	type MessagePage,
} from "./activity.ts";
import { type RoleRouteConfig, THINKING_LEVELS } from "./config.ts";
import type { SubagentDispatchRole } from "./feature.ts";
import { sha256Hex } from "./gate.ts";
import { assertNoSymlinkPath, atomicWriteSecure, resolveSubagentsPath } from "./tree-state.ts";
export interface PanelSource {
	getSessionId(): string;
	getLeafId(): string | null;
	getBranch(): readonly unknown[];
}
export interface PanelEntry {
	alias: string;
	taskId?: string;
	role: SubagentDispatchRole | "discuss";
	task: string;
	taskMode: "artifact" | "evidence";
	contextMode: "clean" | "brief" | "fork";
	route: RoleRouteConfig;
	label?: string;
	createdAt: number;
	runId?: string;
	executionBatch?: number;
	parentSessionId?: string;
	branchLeafId?: string;
	artifactPaths?: readonly string[];
	resultVersion?: string;
	stopped?: boolean;
	reply?: string;
	injected?: boolean;
	resumable: boolean;
	activity: AgentActivity;
}
const valid = /^(worker|reviewer|thinker|codex|discuss)-([1-9]\d{0,7})$/;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown, max = 16000) =>
	typeof v === "string" ? v.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, " ").slice(0, max) : "";
function route(value: unknown): RoleRouteConfig | undefined {
	if (
		!object(value) ||
		!text(value.provider, 120) ||
		!text(value.model, 240) ||
		!THINKING_LEVELS.some((t) => t === value.thinking)
	)
		return;
	return {
		provider: text(value.provider, 120),
		model: text(value.model, 240),
		thinking: value.thinking as RoleRouteConfig["thinking"],
	};
}

function safeId(value: unknown, max = 240): string | undefined {
	const result = text(value, max);
	return result || undefined;
}

function safeArtifactPaths(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return;
	const paths: string[] = [];
	for (const item of value) {
		if (typeof item !== "string") continue;
		const safe = text(item, 240);
		if (!safe || safe.startsWith("/") || safe.includes("\\")) continue;
		const parts = safe.split("/");
		if (parts.some((part) => !part || part === "." || part === ".." || part.startsWith("."))) continue;
		if (!paths.includes(safe)) paths.push(safe);
		if (paths.length >= 32) break;
	}
	return paths.length ? paths : undefined;
}

function parse(entry: unknown): PanelEntry | undefined {
	if (!object(entry) || typeof entry.alias !== "string" || valid.exec(entry.alias)?.[1] !== entry.role || !entry.role)
		return;
	const role = entry.role as PanelEntry["role"];
	const target = route(entry.route);
	if (
		!target ||
		!Array.isArray(entry.lines) ||
		entry.lines.length > 256 ||
		typeof entry.task !== "string" ||
		entry.task.length > 65536 ||
		typeof entry.createdAt !== "number"
	)
		return;
	if (entry.taskMode !== "artifact" && entry.taskMode !== "evidence") return;
	if (entry.contextMode !== "clean" && entry.contextMode !== "brief" && entry.contextMode !== "fork") return;
	if (role === "discuss" && (entry.contextMode === "brief" || entry.taskMode !== "evidence")) return;
	const activity = new AgentActivity(role === "discuss");
	for (const line of entry.lines) {
		if (!object(line)) continue;
		if ("thinking" in line) {
			const thinking = agentThinkingObservation(line.thinking);
			if (thinking) activity.push({ count: thinking.count, state: thinking.state });
		} else if (typeof line.text === "string")
			activity.push(
				text(
					line.text,
					role === "discuss" && line.speaker === "assistant" ? DISCUSSION_DISPLAY_LIMIT + 100 : 16100,
				),
				line.speaker === "assistant" || line.speaker === "user" ? line.speaker : undefined,
				typeof line.timestamp === "number" ? line.timestamp : undefined,
			);
		else {
			const tool = agentToolObservation(line);
			if (tool) activity.push(tool);
		}
	}
	activity.finish();
	return {
		alias: entry.alias,
		...(safeId(entry.taskId) === undefined ? {} : { taskId: safeId(entry.taskId) }),
		role,
		task: entry.task,
		route: target,
		label: text(entry.label, 180) || undefined,
		createdAt: entry.createdAt,
		...(safeId(entry.runId) === undefined ? {} : { runId: safeId(entry.runId) }),
		...(Number.isSafeInteger(entry.executionBatch) && (entry.executionBatch as number) > 0
			? { executionBatch: entry.executionBatch as number }
			: {}),
		...(safeId(entry.parentSessionId) === undefined ? {} : { parentSessionId: safeId(entry.parentSessionId) }),
		...(safeId(entry.branchLeafId) === undefined ? {} : { branchLeafId: safeId(entry.branchLeafId) }),
		...(safeArtifactPaths(entry.artifactPaths) === undefined
			? {}
			: { artifactPaths: safeArtifactPaths(entry.artifactPaths) }),
		...(safeId(entry.resultVersion, 300) === undefined ? {} : { resultVersion: safeId(entry.resultVersion, 300) }),
		...(entry.stopped === true ? { stopped: true } : {}),
		...(safeId(entry.reply, 16000) === undefined ? {} : { reply: safeId(entry.reply, 16000) }),
		...(entry.injected === true ? { injected: true } : {}),
		taskMode: entry.taskMode,
		contextMode: entry.contextMode,
		resumable: entry.resumable === true,
		activity,
	};
}
// Pre-journal releases only stored the parent's dispatch receipt and completion excerpt.
// They are display evidence only, never a cold resume token.
function legacy(entries: readonly unknown[]) {
	const result = new Map<string, PanelEntry>();
	const calls = new Map<string, string>();
	for (const e of entries) {
		if (!object(e)) continue;
		if (e.type === "message" && object(e.message)) {
			const m = e.message;
			if (m.role === "assistant" && Array.isArray(m.content)) {
				for (const b of m.content)
					if (
						object(b) &&
						b.type === "toolCall" &&
						b.name === "subagent" &&
						typeof b.id === "string" &&
						object(b.arguments)
					)
						calls.set(b.id, text(b.arguments.task));
			}
			if (
				m.role !== "toolResult" ||
				m.toolName !== "subagent" ||
				m.isError ||
				typeof m.toolCallId !== "string" ||
				!calls.has(m.toolCallId) ||
				!object(m.details)
			)
				continue;
			const d = m.details;
			const task = calls.get(m.toolCallId)!;
			const row = parse({
				...d,
				task,
				createdAt: Date.parse(String(e.timestamp)) || 0,
				resumable: false,
				lines: [],
			});
			if (!row || row.role === "discuss") continue;
			const prev = result.get(row.alias) ?? row;
			if (task) prev.activity.push(`Task · ${task}`, "user", row.createdAt);
			result.set(row.alias, prev);
		}
		if (
			e.type === "custom_message" &&
			e.customType === "subagent-result" &&
			object(e.details) &&
			typeof e.details.alias === "string"
		) {
			const item = result.get(e.details.alias);
			if (item && typeof e.content === "string")
				item.activity.push(text(e.content), "assistant", Date.parse(String(e.timestamp)) || 0);
		}
	}
	return result;
}
function panelStore(agentDir: string, workspace: string, parent: string) {
	const key = sha256Hex(JSON.stringify([workspace, parent]));
	const folder = ["panels", key];
	const dir = resolveSubagentsPath(agentDir, folder);
	const file = (alias: string) => [...folder, `${alias}.json`];
	function read(alias: string, segments: string[], digest?: string, charge?: (size: number) => void) {
		const path = resolveSubagentsPath(agentDir, segments);
		assertNoSymlinkPath(agentDir, path);
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const st = fstatSync(fd);
			if (!st.isFile() || st.nlink !== 1 || st.size > 1048576 || st.uid !== process.getuid?.() || st.mode & 0o077)
				return;
			charge?.(st.size);
			const raw = readFileSync(fd, "utf8");
			if (digest && sha256Hex(raw) !== digest) return;
			const entry = JSON.parse(raw);
			if (entry?.version !== 1 || entry.key !== key || entry.alias !== alias) return;
			return entry;
		} finally {
			closeSync(fd);
		}
	}
	const pageFile = (alias: string, digest: string) => [...folder, alias, digest + ".json"];
	return { key, dir, file, read, pageFile };
}

// Read only parent-attributed messages saved in the visible Chat panel. Do not open
// worker checkpoints, drafts, fork packs or delegated agents' journals.
export function* savedChatMessages(
	agentDir: string,
	workspace: string,
	parent: string,
	anchors: ReadonlySet<string>,
	charge: (bytes: number) => void,
) {
	const { dir, file, read, pageFile } = panelStore(agentDir, workspace, parent);
	assertNoSymlinkPath(agentDir, dir);
	let names: string[];
	try {
		names = readdirSync(dir)
			.filter((name) => /^discuss-[1-9]\d{0,7}\.json$/.test(name))
			.sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	for (const name of names) {
		const alias = name.slice(0, -5);
		const entry = read(alias, file(alias), undefined, charge);
		if (!entry) throw Error("Unreadable Chat record");
		if (
			entry.closed ||
			entry.hidden ||
			entry.visible === false ||
			entry.redacted ||
			entry.encrypted ||
			entry.role !== "discuss" ||
			(entry.parentSessionId !== undefined && entry.parentSessionId !== parent) ||
			(entry.anchor !== null && !anchors.has(entry.anchor))
		)
			continue;
		const pages: Record<string, unknown>[][] = [];
		let page = entry;
		while (page) {
			if (!Array.isArray(page.lines) || page.lines.length > 256) throw Error("Invalid Chat page");
			pages.push(page.lines);
			if (!page.earlier) break;
			const digest = page.earlier;
			if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) throw Error("Invalid Chat digest");
			page = read(alias, pageFile(alias, digest), digest, charge);
			if (!page) throw Error("Unreadable Chat page");
		}
		for (const rows of pages.reverse())
			for (const line of rows) {
				if (
					!object(line) ||
					typeof line.text !== "string" ||
					(line.speaker !== "user" && line.speaker !== "assistant")
				)
					continue;
				const prefix = line.speaker === "user" ? "You · " : alias + " · ";
				yield {
					alias,
					line,
					role: line.speaker,
					timestamp: line.timestamp ?? entry.createdAt,
					content: line.text.startsWith(prefix) ? line.text.slice(prefix.length) : line.text,
				};
			}
	}
}

export function panelJournal(agentDir: string, workspace: string, source: PanelSource) {
	const parent = source.getSessionId();
	const { key, dir, file, read, pageFile } = panelStore(agentDir, workspace, parent);
	const hidden = new Set<string>();
	function page(alias: string, digest: unknown): MessagePage | undefined {
		if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) return;
		return {
			digest,
			load() {
				try {
					const entry = read(alias, pageFile(alias, digest), digest);
					if (!entry || !Array.isArray(entry.lines) || entry.lines.length > 256) return;
					// Only public message text from the existing, branch-scoped panel. Never replay tool calls.
					const rows = entry.lines.map((line: unknown) => {
						if (!object(line) || typeof line.text !== "string") throw Error("Invalid message");
						const speaker = line.speaker === "user" || line.speaker === "assistant" ? line.speaker : undefined;
						return {
							text: text(line.text, speaker === "assistant" ? DISCUSSION_DISPLAY_LIMIT + 100 : 16100),
							speaker,
						};
					});
					return { rows, earlier: page(alias, entry.earlier) };
				} catch {
					return;
				}
			},
		};
	}
	function save(alias: string, link?: MessagePage): string | undefined {
		if (!link || link.digest) return link?.digest;
		const data = link.load();
		if (!data) throw Error("Panel page unavailable");
		const raw = JSON.stringify({ version: 1, key, alias, earlier: save(alias, data.earlier), lines: data.rows });
		if (Buffer.byteLength(raw) > 1048576) throw Error("Panel page is too large");
		const digest = sha256Hex(raw);
		atomicWriteSecure(agentDir, pageFile(alias, digest), raw);
		return digest;
	}
	function load() {
		const branch = source.getBranch();
		const anchors = new Set(branch.flatMap((e) => (object(e) && typeof e.id === "string" ? [e.id] : [])));
		const result = legacy(branch);
		let names: string[];
		try {
			assertNoSymlinkPath(agentDir, dir);
			names = readdirSync(dir);
		} catch {
			return [...result.values()];
		}
		for (const name of names) {
			const alias = name.slice(0, -5);
			if (!name.endsWith(".json") || !valid.test(alias)) continue;
			try {
				const entry = read(alias, file(alias));
				if (!entry) continue;
				if (entry.anchor !== null && !anchors.has(entry.anchor)) {
					hidden.add(alias);
					continue;
				}
				if (entry.closed === true) {
					hidden.add(alias);
					result.delete(alias);
					continue;
				}
				const item = parse(entry);
				if (item) {
					if (Number.isSafeInteger(entry.omitted) && entry.omitted > 0) item.activity.omitted = entry.omitted;
					if (item.role === "discuss") item.activity.earlier ??= page(alias, entry.earlier);
					result.set(alias, item);
				}
			} catch {
				/* Ignore a single damaged entry, never follow a replacement. */
			}
		}
		return [...result.values()].sort((a, b) => a.createdAt - b.createdAt);
	}
	function write(alias: string, entry?: PanelEntry) {
		if (!valid.test(alias) || source.getSessionId() !== parent) return;
		const { activity, ...meta } = entry ?? {};
		const earlier = save(alias, activity?.earlier);
		if (activity && earlier) activity.earlier = page(alias, earlier);
		const encoded = JSON.stringify({
			earlier,
			version: 1,
			key,
			alias,
			anchor: source.getLeafId(),
			...meta,
			closed: !entry,
			lines: activity?.checkpoint(),
			omitted: activity?.omitted || undefined,
		});
		if (Buffer.byteLength(encoded) > 1048576) throw Error("Panel history is too large");
		atomicWriteSecure(agentDir, file(alias), encoded);
	}
	return { load, write, hidden };
}
