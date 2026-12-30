// Reading project files never invokes an external engine. The five-field format is
// shared with the phase planner. Undeclared or ambiguous plans cannot authorize a save.
import { join } from "node:path";
import {
	existsSync,
	lstatSync,
	phaseDirectoryPattern,
	readdirSync,
	readFileSync,
	readPhaseMetadataSync,
	phaseTypes as repositoryPhaseTypes,
} from "../engine/files.ts";
import { sha256Hex } from "../engine/storage/index.ts";
import { isPlainObject } from "./contract.ts";
import { normalizePhaseNumber, normalizePlanKey } from "./repository-views.ts";
export type Row = Record<string, unknown>;
export function record(value: unknown): Row {
	return isPlainObject(value) ? value : {};
}
function checkDocument(path: string) {
	const st = lstatSync(path);
	if (!st.isFile() || st.size > 4 * 1024 * 1024) throw new Error("Invalid or oversized project file");
}
export function optionalDocument(base: string, file: string) {
	const path = join(base, file);
	if (path.endsWith("/.physgo-phase.json")) return readPhaseMetadataSync(path);
	if (!existsSync(path)) return null;
	checkDocument(path);
	return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
}
export function document(base: string, file: string, required = false) {
	const text = optionalDocument(base, file);
	if (required && text === null) throw new Error("Missing project document.");
	return text ?? "";
}
export function documentHash(base: string, file: string) {
	const text = optionalDocument(base, file);
	return text === null ? null : sha256Hex(text);
}
// Match the legacy project_context.project_name fallback without changing state.json.
export function projectTitle(markdown: string) {
	return /^# (.*)$/m.exec(markdown)?.[1].trim();
}
export function objectFile(base: string, file: string) {
	const text = optionalDocument(base, file);
	if (text === null) return undefined;
	const data: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
	if (!isPlainObject(data)) throw new Error("Invalid project metadata");
	return data;
}
// Include only project-relative labels. OS and JSON errors can contain private
// absolute paths or excerpts of the file that failed to parse.
export function projectSource<T>(file: string, load: () => T): T {
	try {
		return load();
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("PhysGo/")) throw error;
		const cause =
			error instanceof SyntaxError
				? "Invalid JSON"
				: error instanceof Error && !("code" in error)
					? error.message
					: "Unreadable file or directory";
		throw new Error(`PhysGo/${file} · ${cause}`);
	}
}
// Only read-only views can collect gaps. Approval, review, execution and writes stay strict.
export function readForView<T>(gaps: string[] | undefined, label: string, load: () => T): T | undefined {
	if (!gaps) return projectSource(label, load);
	try {
		return projectSource(label, load);
	} catch (error) {
		gaps.push((error as Error).message);
		return undefined;
	}
}
export function phaseDirectories(base: string, focus?: string | null, gaps?: string[]) {
	const root = join(base, "phases");
	if (focus === null || !existsSync(root)) return [];
	// A focused read only needs the names of matching entries. Keep the full
	// inventory and strict validation for writes and project-wide diagnostics.
	const names = readdirSync(root).filter(
		(n) => (focus === undefined || normalizePhaseNumber(n.split("-")[0]) === focus) && phaseDirectoryPattern.test(n),
	);
	if (names.length > 500) throw new Error("Too many phases");
	const ids = new Set<string>();
	const duplicates = new Set<string>();
	for (const name of names) {
		const id = normalizePhaseNumber(name.split("-")[0]);
		if (id && ids.has(id)) duplicates.add(id);
		if (id) ids.add(id);
	}
	return names
		.sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
		.flatMap((dirName) => {
			const phaseId = normalizePhaseNumber(dirName.split("-")[0]);
			const label = join("phases", dirName);
			const phase = readForView(gaps, label, () => {
				if (!phaseId || duplicates.has(phaseId) || !lstatSync(join(root, dirName)).isDirectory())
					throw new Error("Invalid or ambiguous phase");
				return { dirName, phaseId, title: dirName.replace(/^[\d.]+-?/, "") };
			});
			return phase ? [phase] : [];
		});
}
const labels = new Map([
	["大目标", "goal"],
	["小目标（验证点）", "steps"],
	["小目标验证点", "steps"],
	["小目标", "steps"],
	["工作路径", "path"],
	["方法指引", "method"],
	["方法", "method"],
	["完成标准", "completion"],
]);
function field(line: string) {
	if (!/[:：]/.test(line)) return;
	const match = /^(?:-\s+)?(?:\*\*)?([^*：:\n]+?)(?:\*\*)?\s*[：:]\s*(.*)$/.exec(line.trim());
	const key = match && labels.get(match[1].trim());
	return key && match ? { key, value: match[2].trim() } : undefined;
}
function validSection(lines: string[]) {
	const fields = new Map<string, string>();
	for (let i = 1; i < lines.length; i++) {
		const f = field(lines[i]);
		if (!f) continue;
		if (fields.has(f.key)) return false;
		const body = [f.value];
		while (i + 1 < lines.length && /^\s*[-*]\s+\S/.test(lines[i + 1]) && !field(lines[i + 1]))
			body.push(lines[++i].trim());
		fields.set(f.key, body.join("\n").trim());
	}
	if (fields.size !== 5 || [...fields.values()].some((v) => !v)) return false;
	const ids = new Set<number>();
	let auto = 0;
	for (const line of (fields.get("completion") ?? "").split("\n")) {
		const part = line.replace(/^[-*]\s+/, "").trim();
		if (!part) continue;
		const explicit = /^C?(\d+)\s*[.、:)：]\s*.+$/.exec(part);
		const id = explicit ? Number(explicit[1]) : ++auto;
		if (ids.has(id) || !Number.isSafeInteger(id)) return false;
		ids.add(id);
	}
	return ids.size > 0;
}
export { repositoryPhaseTypes };
// Missing status is a lazy initial state in PhysGo. Reading never creates the file.
export function initialPhaseStatus(): Row {
	return {
		schema_version: 1,
		plans: {},
		phase_acceptance: { accepted_by_user: false, accepted_at: null },
		session: { dirty: false, last_saved_revision: 0 },
	};
}
function phaseTypeFields(meta: Row | null | undefined) {
	const valid = (v: unknown) => typeof v === "string" && repositoryPhaseTypes.includes(v);
	const primary = meta?.primary_type;
	const subtypes = meta?.subtypes ?? [];
	if (
		meta &&
		(meta.schema_version !== 1 ||
			(primary != null && !valid(primary)) ||
			!Array.isArray(subtypes) ||
			!subtypes.every(valid))
	)
		return { phase_type: null, phase_subtypes: [], type_status: "invalid" };
	return { phase_type: primary ?? null, phase_subtypes: subtypes, type_status: primary == null ? "missing" : "ok" };
}
type Phase = { dirName: string; phaseId: string };
export type PlanConflict = { phaseId: string; planId: string; sources: string[]; unverifiedSection?: string };

export function planConflictMessage(conflict: PlanConflict) {
	return `Ambiguous plan file for ${conflict.planId}: ${conflict.sources.join(" / ")}`;
}

// Match owner plan_parser.py: only the preamble is shared. Section membership
// and order are tracked separately from each plan's evidence dependencies.
export function planPreambleHash(lines: string[], end: number) {
	return sha256Hex(
		lines
			.slice(0, end)
			.map((l) => l.trimEnd())
			.join("\n")
			.trimEnd(),
	);
}
// Write previews, approvals, review and execution still require a unique PLAN layout.
export function phaseDocuments(base: string, phase: Phase, draft?: string) {
	const docs = readPhaseDocuments(base, phase, { draft });
	if (docs.planConflicts.length) throw new Error(planConflictMessage(docs.planConflicts[0]));
	return docs;
}

export function readPhaseDocuments(
	base: string,
	phase: Phase,
	{ draft, gaps }: { draft?: string; gaps?: string[] } = {},
) {
	const { dirName, phaseId: id } = phase;
	const dir = join(base, "phases", dirName);
	const names = new Set(readdirSync(dir));
	const initialGaps = gaps?.length;
	const metadata = (file: string) => readForView(gaps, join("phases", dirName, file), () => objectFile(dir, file));
	const meta = metadata(".physgo-phase.json");
	const status = metadata(".physgo-status.json");
	const shared = [`${id}-PLAN.md`, "PLAN.md"].filter((n) => names.has(n));
	if (shared.length > 1) throw new Error("Ambiguous phase plan file");
	const plans = new Map<string, { file: string; content?: string; title?: string; start?: number; end?: number }>();
	let valid = false;
	const file = shared[0] ?? (draft !== undefined ? `${id}-PLAN.md` : undefined);
	let declarationSubtypes: string[] = [];
	let sharedHash: string | undefined;
	const sharedText = file
		? (draft ?? readForView(gaps, join("phases", dirName, file), () => document(dir, file, true)))
		: undefined;
	if (file && sharedText !== undefined) {
		const lines = sharedText.split(/\r?\n/);
		let offset = 0;
		const starts = lines.flatMap((line, i) => {
			const start = offset;
			offset += line.length;
			offset += sharedText[offset] === "\r" ? 2 : 1;
			const h = /^#{2,3}\s+(\d+(?:\.\d+)*\s*-\s*\d+)(.*)$/.exec(line.trim());
			if (
				h &&
				(!/^\d{1,3}(?:\.\d{1,3}){0,4}\s*-\s*\d{1,2}$/.test(h[1]) ||
					normalizePlanKey(h[1])?.endsWith("-00") ||
					/^(?: {4}|\t)/.test(line))
			)
				throw new Error("Invalid plan heading or number");
			return h ? [{ i, start, key: normalizePlanKey(h[1]), title: h[2].trim().slice(0, 300) }] : [];
		});
		if (starts.length) sharedHash = planPreambleHash(lines, starts[0].i);
		if (starts.length > 500) throw new Error("Too many plan sections");
		valid = starts.length > 0 && lines.filter((line) => /^\s*>\s*primary_type\s*:/.test(line)).length === 1;
		// Match declarations only in ordinary Markdown, never in examples or HTML comments.
		let fence = "",
			comment = false;
		for (const line of lines) {
			const match = /^\s*(`{3,}|~{3,})/.exec(line);
			if (match) {
				if (!fence) fence = match[1];
				else if (match[1].startsWith(fence) && line.trim() === match[1]) fence = "";
				continue;
			}
			if (line.includes("<!--")) comment = true;
			if ((comment || fence) && (/^\s*(?:>\s*primary_type\s*:|#{2,3}\s+\d)/.test(line) || field(line)))
				valid = false;
			if (line.includes("-->")) comment = false;
		}
		if (comment || fence) valid = false;
		for (const [n, { i, key, title }] of starts.entries()) {
			if (!key?.startsWith(`${id}-`) || plans.has(key))
				throw new Error("Invalid, duplicate or mismatched plan section");
			const section = lines.slice(i, starts[n + 1]?.i);
			valid = valid && validSection(section);
			plans.set(key, {
				file,
				start: starts[n].start,
				end: starts[n + 1]?.start ?? sharedText.length,
				content: section.join("\n").trimEnd(),
				title,
			});
		}
		const decl = lines
			.slice(0, 30)
			.map((l) => /^\s*>\s*primary_type\s*:\s*([A-Za-z_]+)\s*(?:\(\+\s*subtypes\s*:\s*([^)]*)\))?\s*$/.exec(l))
			.find(Boolean);
		declarationSubtypes = (decl?.[2] ?? "")
			.split(",")
			.map((x) => x.trim())
			.filter(Boolean);
		const subs = [...declarationSubtypes].sort();
		valid =
			valid &&
			!!decl &&
			meta?.primary_type === decl[1] &&
			Array.isArray(meta.subtypes) &&
			JSON.stringify([...meta.subtypes].sort()) === JSON.stringify(subs);
	}
	// An archived standalone PLAN and a section of the phase PLAN can share an ID.
	// Neither file names, timestamps nor migration notes establish precedence.
	const conflicts = new Map<string, PlanConflict>();
	const unavailable = new Map<string, PlanConflict>();
	const source = (file: string) => join("PhysGo", "phases", dirName, file);
	for (const name of names) {
		if (!/^\d{1,3}(?:\.\d{1,3}){0,4}-\d{1,3}-PLAN\.md$/.test(name)) continue;
		const key = normalizePlanKey(name.slice(0, -8));
		if (!key?.startsWith(`${id}-`)) continue;
		// A name still competes for its ID even when we cannot open the file.
		const readable = readForView(gaps, join("phases", dirName, name), () => {
			checkDocument(join(dir, name));
			return true;
		});
		if (!readable || (file && sharedText === undefined)) {
			// A blocked phase PLAN might contain a same-numbered section. List
			// the affected standalone source without claiming a confirmed conflict.
			const unverifiedSection = file && sharedText === undefined ? source(file) : undefined;
			const sources = unavailable.get(key)?.sources ?? (unverifiedSection ? [unverifiedSection] : []);
			sources.push(source(name));
			unavailable.set(key, {
				phaseId: id,
				planId: key,
				sources,
				...(unverifiedSection ? { unverifiedSection } : {}),
			});
		}
		const prior = plans.get(key);
		const conflict = conflicts.get(key);
		if (conflict) conflict.sources.push(source(name));
		else if (prior) {
			conflicts.set(key, { phaseId: id, planId: key, sources: [source(prior.file), source(name)] });
			plans.delete(key);
		} else plans.set(key, { file: name });
	}
	for (const key of unavailable.keys()) plans.delete(key);
	const incomplete = initialGaps !== gaps?.length;
	// Status entries attach to IDs. Do not attach a previous approval to an unresolved source.
	const phaseStatus: Row = status ?? (names.has(".physgo-status.json") ? {} : initialPhaseStatus());
	const visibleStatus =
		conflicts.size || incomplete
			? {
					...phaseStatus,
					phase_acceptance: undefined,
					plans: Object.fromEntries(
						Object.entries(record(phaseStatus.plans)).filter(
							([key]) => !incomplete && !conflicts.has(normalizePlanKey(key) ?? key),
						),
					),
				}
			: phaseStatus;
	const discussion = [`${id}-DISCUSSION.md`, "DISCUSSION.md"].find((n) => names.has(n));
	return {
		dir,
		plans,
		planConflicts: [...conflicts.values()],
		unavailablePlans: [...unavailable.values()],
		incomplete,
		valid,
		file,
		meta,
		status,
		discussion,
		declarationSubtypes,
		sharedHash,
		sharedText,
		version: () => sha256Hex(JSON.stringify([dir, file, sharedText, meta, status])),
		raw: {
			phase_number: id,
			phase_dir: dirName,
			...phaseTypeFields(meta),
			phase_status: visibleStatus,
			has_plans: !!file || plans.size > 0 || conflicts.size > 0 || unavailable.size > 0,
			plans_declared: [...plans.keys()],
			has_context: names.has(`${id}-CONTEXT.md`) || names.has("CONTEXT.md"),
			has_discussion: !!discussion,
			discussion_file: discussion,
			phase_completed:
				conflicts.size || incomplete ? null : record(status?.phase_acceptance).accepted_by_user === true,
		},
	};
}
