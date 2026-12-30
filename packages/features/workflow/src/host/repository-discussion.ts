import { dirname, join } from "node:path";
import { existsSync } from "../engine/files.ts";
import { sha256Hex } from "../engine/storage/index.ts";
import { inputDigest, isPlainObject, validateNoForbiddenKeys } from "./contract.ts";
import { document, optionalDocument, phaseDirectories, phaseDocuments, type Row, record } from "./repository-plan.ts";
import { normalizePhaseNumber } from "./repository-views.ts";

const types = ["note", "question", "decision", "risk"];
const statuses = ["open", "decided", "deferred", "superseded"];
const prefix = "<!-- phy-discussion-entry: ";
const idPattern = /^DISC-\d{4}-\d{2}-\d{2}-\d{2}$/;
export const discussionOps = ["discussion_add", "discussion_supersede", "discussion_pointer", "discussion_raw"];
export const discussionFields = {
	discussionType: { type: "string", enum: types },
	status: { type: "string", enum: statuses },
	summary: { type: "string", maxLength: 800 },
	discussionId: { type: "string", pattern: idPattern.source },
	reason: { type: "string", maxLength: 800 },
	path: {
		type: "string",
		description: "Authorized UTF-8 .txt or .md source relative to the workspace, up to 48 KiB.",
	},
	date: { type: "string", description: "YYYY-MM-DD" },
};
function check(value: unknown): asserts value {
	if (!value) throw new Error("Invalid discussion");
}
function clean(value: unknown, limit: number) {
	return (
		typeof value === "string" &&
		!!value.trim() &&
		Array.from(value).length <= limit &&
		!/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]|<!--|-->/u.test(value)
	);
}
function sourcePath(s: unknown): s is string {
	return (
		typeof s === "string" &&
		clean(s, 512) &&
		!s.includes("\\") &&
		!s.includes(":") &&
		s
			.split("/")
			.every(
				(p) =>
					p &&
					!p.startsWith(".") &&
					p.trim() === p &&
					!/^(?:physgo|state|node_modules|credentials|secrets?)$|(?:^|[._-])(?:credentials?|secrets?|tokens?|passwords?|private|auth|keys?)(?:[._-]|$)/i.test(
						p,
					),
			) &&
		/\.(?:md|txt)$/i.test(s)
	);
}
export function discussionChange(v: unknown) {
	if (
		!isPlainObject(v) ||
		!validateNoForbiddenKeys(v).ok ||
		typeof v.phase !== "string" ||
		!/^\d{1,3}(?:\.\d{1,3}){0,4}$/.test(v.phase)
	)
		return;
	const phase = normalizePhaseNumber(v.phase);
	if (!phase) return;
	const only = (...keys: string[]) => Object.keys(v).every((k) => k === "op" || k === "phase" || keys.includes(k));
	const { op, discussionType: type, status, summary, discussionId, reason, date, path } = v;
	if (
		op === "discussion_raw" &&
		only("date", "path") &&
		sourcePath(path) &&
		typeof date === "string" &&
		/^\d{4}-\d\d-\d\d$/.test(date) &&
		Number.isFinite(Date.parse(date)) &&
		new Date(date).toISOString().startsWith(date)
	)
		return { op, phase, date, path } as const;
	if (
		op === "discussion_add" &&
		only("discussionType", "status", "summary") &&
		typeof type === "string" &&
		types.includes(type) &&
		typeof status === "string" &&
		statuses.includes(status) &&
		typeof summary === "string" &&
		clean(summary, 800)
	)
		return { op, phase, type, status, summary: summary.trim() } as const;
	if (typeof discussionId !== "string" || !idPattern.test(discussionId)) return;
	if (
		op === "discussion_supersede" &&
		only("discussionId", "reason") &&
		(reason === undefined || reason === "" || clean(reason, 800))
	)
		return { op, phase, discussionId, reason: typeof reason === "string" ? reason.trim() : "" } as const;
	if (
		op === "discussion_pointer" &&
		only("discussionId", "summary") &&
		(summary === undefined || summary === "" || clean(summary, 400))
	)
		return { op, phase, discussionId, summary: typeof summary === "string" ? summary.trim() : "" } as const;
}

type Entry = {
	discussion_id: string;
	date: string | null;
	type: string;
	status: string;
	summary: string;
	actor: string | null;
	supersedes: string | null;
	superseded_by: string | null;
	raw_pointer: string | null;
};
function parse(content: string) {
	const entries = new Map<string, Entry>();
	const errors: { line: number; error_code: string }[] = [];
	for (const [index, line] of content.split("\n").entries()) {
		const text = line.trim();
		if (!text.startsWith("<!-- phy-discussion-entry:")) continue;
		const error = (error_code: string) => {
			if (errors.length < 20) errors.push({ line: index + 1, error_code });
		};
		try {
			check(text.startsWith(prefix) && text.endsWith(" -->"));
			const row = record(JSON.parse(text.slice(prefix.length, -4)));
			const { discussion_id: id, type, status, summary, actor, date, supersedes, raw_pointer: raw } = row;
			check(typeof id === "string" && idPattern.test(id));
			if (entries.has(id)) {
				error("E_DISCUSSION_ID_DUPLICATE");
				continue;
			}
			check(
				typeof type === "string" &&
					types.includes(type) &&
					typeof status === "string" &&
					statuses.includes(status) &&
					typeof summary === "string" &&
					clean(summary, 800),
			);
			const old = typeof supersedes === "string" ? entries.get(supersedes) : undefined;
			if (supersedes != null) {
				check(old && !old.superseded_by);
				old.status = "superseded";
				old.superseded_by = id;
			}
			entries.set(id, {
				discussion_id: id,
				date: typeof date === "string" ? date.slice(0, 10) : null,
				type,
				status,
				summary: Array.from(summary).slice(0, 400).join(""),
				actor: typeof actor === "string" ? actor.slice(0, 100) : null,
				supersedes: old?.discussion_id ?? null,
				superseded_by: null,
				raw_pointer:
					typeof raw === "string" &&
					/^PhysGo\/phases\/[^/\\\p{C}]+\/work\/discussions\/\d{4}-\d\d-\d\d(?:-\d+)?\.md$/u.test(raw) &&
					!raw.includes("..")
						? raw
						: null,
			});
		} catch {
			error("discussion_index_corrupt");
		}
	}
	return { entries, errors };
}
// Check explicit synthesis links against the complete index, not the 100-row display window.
export function discussionHealth(state: Row, warnings: string[]) {
	const synth = record(state.current_synthesis);
	const pending = new Map<string, Set<string>>();
	function add(value: unknown) {
		const pair =
			typeof value === "string"
				? /^\(([^,]+),\s*([^,)]+)\)$/.exec(value.trim())?.slice(1)
				: Array.isArray(value)
					? value
					: [record(value).phase, record(value).discussion_id];
		const phase = normalizePhaseNumber(pair?.[0]);
		const id = pair?.[1];
		if (!phase || typeof id !== "string" || !idPattern.test(id)) return;
		if (!pending.has(phase)) pending.set(phase, new Set());
		pending.get(phase)!.add(id);
	}
	for (const item of Array.isArray(synth.active_decisions) ? synth.active_decisions : [])
		add(record(item).discussion_ref);
	add(record(synth.method).decision_ref);
	return {
		phase(id: string, docs: ReturnType<typeof phaseDocuments>) {
			const refs = pending.get(id);
			pending.delete(id);
			if (!refs && !docs.discussion) return;
			const file = docs.discussion;
			const { entries, errors } = parse(file ? document(docs.dir, file, true) : "");
			const path = join("PhysGo/phases", docs.raw.phase_dir, file ?? id + "-DISCUSSION.md");
			for (const error of errors) warnings.push(path + ":" + error.line + " · " + error.error_code);
			if (errors.length) return;
			for (const ref of refs ?? []) {
				const entry = entries.get(ref);
				if (!entry || entry.status === "superseded")
					warnings.push(
						path +
							" · " +
							ref +
							" · current_synthesis references " +
							(entry ? "superseded" : "missing") +
							" discussion",
					);
			}
		},
		finish() {
			for (const [phase, refs] of pending)
				for (const ref of refs)
					warnings.push("current_synthesis · " + phase + " · " + ref + " · phase not resolved");
		},
	};
}
export function discussionView(docs: ReturnType<typeof phaseDocuments>, phase: string) {
	const file = docs.discussion;
	const content = file ? document(docs.dir, file, true) : "";
	const { entries, errors } = parse(content);
	const all = [...entries.values()];
	const counts = (keys: string[], field: "type" | "status") =>
		Object.fromEntries(keys.map((k) => [k, all.filter((e) => e[field] === k).length]));
	const byStatus = counts(statuses, "status");
	return {
		kind: "discussion_view",
		schemaVersion: 1,
		phase,
		readOnly: true,
		exists: !!file,
		file,
		indexRef: file ? join("PhysGo/phases", docs.raw.phase_dir, file) : null,
		count: all.length,
		openCount: byStatus.open,
		byType: counts(types, "type"),
		byStatus,
		entries: all.slice(-100),
		errors,
		corrupt: !!errors.length,
		truncated: all.length > 100,
	};
}
function addPointer(before: string, pointer: string, summary: string) {
	const lines = before.replace(/\r\n/g, "\n").split("\n");
	if (lines.at(-1) === "") lines.pop();
	const header = "## DISCUSSION 指针";
	const start = lines.findIndex((l) => l.trim() === header);
	let end = lines.length;
	if (start < 0) {
		while (lines.length && !lines.at(-1)?.trim()) lines.pop();
		if (lines.length) lines.push("");
		lines.push(header);
		end = lines.length;
	} else {
		for (let i = start + 1; i < lines.length; i++)
			if (/^##\s/.test(lines[i])) {
				end = i;
				break;
			}
		if (lines.slice(start + 1, end).some((l) => l.trim().startsWith(`- ${pointer}`))) return before;
		while (end > start + 1 && !lines[end - 1].trim()) end--;
	}
	lines.splice(end, 0, `- ${pointer}${summary ? `：${summary}` : ""}`);
	return `${lines.join("\n")}\n`;
}
export function previewDiscussion(
	base: string,
	change: NonNullable<ReturnType<typeof discussionChange>>,
	today: string,
	allowRoot: (p: string) => boolean,
) {
	const { phase: id, op } = change;
	const phase = phaseDirectories(base).find((p) => p.phaseId === id);
	check(phase);
	const docs = phaseDocuments(base, phase);
	check(
		docs.meta?.schema_version === 1 &&
			!docs.meta?.archived &&
			!docs.meta?.archive_ref &&
			!docs.status?.archived &&
			!docs.status?.archive &&
			record(docs.status?.phase_acceptance).accepted_by_user !== true,
	);
	const dir = join("phases", phase.dirName);
	const index = join(dir, `${id}-DISCUSSION.md`);
	check(!existsSync(join(docs.dir, "DISCUSSION.md")));
	const read = (p: string) => optionalDocument(p, "");
	const beforeIndex = read(join(base, index));
	const { entries, errors } = parse(beforeIndex ?? "");
	check(!errors.length);
	let file = index,
		before = beforeIndex,
		after = beforeIndex ?? "";
	let source: string | undefined;
	let result: Row;
	const action = {
		discussion_add: "新增 1 条讨论记录",
		discussion_supersede: "追加更正并保留原讨论记录",
		discussion_pointer: "在项目上下文中添加讨论引用",
		discussion_raw: "保存讨论原文副本，不登记为讨论记录",
	}[op];
	const lines: string[] = [op];
	const summary = ["只写入本地文件，不改变科研进度，不代表证据、批准或验收。"];
	const excerpt = (value: string) => {
		const chars = Array.from(value.replace(/\s+/gu, " ").trim());
		return chars.length > 100 ? `${chars.slice(0, 100).join("")}…` : chars.join("");
	};
	if (change.op === "discussion_raw") {
		source = join(dirname(base), change.path);
		check(allowRoot(dirname(source)));
		after = document(source, "", true);
		check(
			!!after.trim() &&
				Buffer.byteLength(after) <= 48 * 1024 &&
				!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(
					after.replaceAll("\r\n", "\n"),
				),
		);
		const stem = join(dir, "work", "discussions", change.date);
		file = `${stem}.md`;
		for (let n = 2; existsSync(join(base, file)); n++) {
			check(n <= 1000);
			file = `${stem}-${n}.md`;
		}
		before = null;
		const target = `${change.path} → PhysGo/${file}`;
		lines.push(target, sha256Hex(after), after);
		summary.push(target, excerpt(after));
		result = {
			date: change.date,
			raw_pointer: `PhysGo/${file}`,
			relpath: `PhysGo/${file}`,
			discussion_registered: false,
		};
	} else if (change.op === "discussion_pointer") {
		check(entries.has(change.discussionId));
		file = "CONTEXT.md";
		before = document(base, file, true);
		const pointer = `(${id},${change.discussionId})`;
		after = addPointer(before, pointer, change.summary);
		const bullet = `- ${pointer}${change.summary ? `：${change.summary}` : ""}`;
		lines.push(`PhysGo/${file}`, bullet);
		summary.push(`PhysGo/${file}`, excerpt(bullet));
		result = { pointer, bullet };
	} else {
		const old = change.op === "discussion_supersede" ? entries.get(change.discussionId) : undefined;
		if (change.op === "discussion_supersede") check(old);
		if (old?.superseded_by)
			result = { discussion_id: old.superseded_by, supersedes: old.discussion_id, old_preserved: true };
		else {
			let seq = 1;
			for (const key of entries.keys())
				if (key.startsWith(`DISC-${today}-`)) seq = Math.max(seq, Number(key.slice(-2)) + 1);
			check(seq <= 99);
			const marker = {
				actor: "physgo-agent",
				date: today,
				discussion_id: `DISC-${today}-${String(seq).padStart(2, "0")}`,
				raw_pointer: null,
				status: change.op === "discussion_add" ? change.status : "open",
				summary:
					change.op === "discussion_add" ? change.summary : change.reason || `supersedes ${change.discussionId}`,
				supersedes: old?.discussion_id ?? null,
				type: change.op === "discussion_add" ? change.type : old!.type,
			};
			if (before === null) after = `# Phase ${id} — DISCUSSION\n\n`;
			if (after && !after.endsWith("\n")) after += "\n";
			if (after && !after.endsWith("\n\n")) after += "\n";
			const block = `${prefix + JSON.stringify(marker)} -->\n## ${marker.discussion_id} ${marker.summary}\n`;
			after += block;
			summary.push(
				`${before === null ? "Create" : "Append"} · PhysGo/${file}`,
				`${marker.discussion_id} · ${marker.type} · ${marker.status}`,
				...(old ? [`更正 ${old.discussion_id}，原记录保留。`] : []),
				excerpt(marker.summary),
			);
			lines.push(`PhysGo/${file}`, block);
			result = { ...marker, appended: true, ...(old ? { old_preserved: true } : {}) };
		}
	}
	check(Buffer.byteLength(after) <= 4 * 1024 * 1024);
	const paths = [
		"state.json",
		"STATE.md",
		"CONTEXT.md",
		join(dir, ".physgo-phase.json"),
		join(dir, ".physgo-status.json"),
		index,
		file,
	].map((p) => join(base, p));
	if (source) paths.push(source);
	const hashes = paths.map((p) => {
		const s = read(p);
		return s === null ? null : sha256Hex(s);
	});
	const stateHash = hashes[0];
	check(stateHash);
	const written = before !== after;
	const digest = inputDigest({ change, hashes, file, after });
	const recheck = (n: number) =>
		(!source || allowRoot(dirname(source))) &&
		paths.every((p, i) => {
			const current = read(p);
			return n && p === join(base, file)
				? current === after
				: (current === null ? null : sha256Hex(current)) === hashes[i];
		});
	return {
		title: `Phase ${id} · ${action}`,
		reviewSummary: summary,
		lines,
		digest,
		stateHash,
		recheck,
		edits: written ? [{ file, before, after }] : [],
		result: { ...result, ok: true, written, idempotent: !written, file: `PhysGo/${file}` },
	};
}
