// Work from explicit, reviewed record identities. No age, count or relevance ranking.
import { join } from "node:path";
import { WorkflowOperationError } from "../contracts/ports.ts";
import { existsSync, lstatSync, readdirSync, readFileSync } from "../files.ts";
import { sha256Hex } from "../storage/index.ts";
export const revision =
	/撤回|撤销|取消|收回|作废|废弃|更正|纠正|改判|否决|推翻|不再(?:采用|采纳|成立|有效)|失效|冲突|重新(?:采用|采纳)|恢复(?:采用|采纳)|\b(?:withdraw(?:n|al|s|ing)?|withdrew|retract(?:ed|ion|s|ing)?|rescind(?:ed|s|ing)?|revok(?:e[ds]?|ing)|supersed(?:e[ds]?|ing)|invalidat(?:e[ds]?|ion)|cancel(?:l?ed|lation)?|correction|corrected|conflict(?:ing|s)?|reinstated|re-?adopted|no longer)\b/iu;

export const restriction =
	/禁止|严禁|暂停|暂缓|暂不|停止|不要|不得|不可|请勿|不允许|不许|仅限|只能|仅可|先别|等候批准|\b(?:do not|don['’]t|must not|never|hold off|pause|stop|forbid(?:den)?|prohibited|only (?:edit|read|use|change|allow)|await approval)\b/iu;

export function insist(ok: unknown, message: string): asserts ok {
	if (!ok) throw new WorkflowOperationError("CONFLICT", message);
}
type Item = { id: string; kind: string; reason: string; quote?: string };
export type MemoryReview = { basis: string; keep: string; move: Item[] };
function valid(v: unknown): v is string {
	return typeof v === "string" && !!v.trim() && !/[\p{Cc}\p{Cf}]/u.test(v);
}
export function reviewMemory(value: unknown) {
	const r = value as MemoryReview;
	insist(
		r && valid(r.basis) && valid(r.keep) && Array.isArray(r.move) && r.move.length,
		"Specify research basis, retained evidence and explicit records.",
	);
	const todo = new Map<string, Item>();
	for (const e of r.move) {
		insist(
			e &&
				valid(e.id) &&
				valid(e.reason) &&
				["duplicate", "obsolete", "operations"].includes(e.kind) &&
				!todo.has(e.id),
			"Invalid or repeated archive item.",
		);
		todo.set(e.id, e);
	}
	const moved: Array<Item & { source: string; excerpt: string }> = [];
	const ids = new Set<string>();
	function take(id: string, source: string, text: string, protectedItem = false, quote = false) {
		const e = todo.get(id);
		if (!e) return false;
		insist(
			!protectedItem &&
				valid(text) &&
				!revision.test(text) &&
				!restriction.test(text) &&
				(!quote || e.quote === text),
			"Protected or changed record · " + id,
		);
		todo.delete(id);
		moved.push({ ...e, source, excerpt: text.slice(0, 180) });
		if (!quote) ids.add(source.startsWith("state/state.json") ? id.split(":").at(-1)! : id);
		return true;
	}
	return {
		r,
		take,
		moved,
		finish() {
			insist(!todo.size, "Missing, ambiguous or protected record · " + [...todo.keys()].join(", "));
			return [...ids];
		},
	};
}
export function memoryDependencies(root: string) {
	const sources = new Map<string, string>();
	function scan(rel: string, depth: number) {
		const abs = join(root, rel);
		if (!existsSync(abs)) return;
		for (const entry of readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const path = rel + "/" + entry.name;
			if (entry.isSymbolicLink() && depth > 0)
				insist(false, "Resolve linked dependency before maintenance · " + path);
			if (
				entry.isDirectory() &&
				(depth > 0 || (depth === 0 && /^(?:assessments?|reviews?|plans?|acceptance|status)$/.test(entry.name)))
			) {
				scan(path, depth - 1);
				continue;
			}
			if (!/\.(md|json|jsonl)$/i.test(entry.name)) continue;
			insist(entry.isFile() && lstatSync(join(root, path)).size <= 4194304, "Check record dependency · " + path);
			sources.set(path, new TextDecoder("utf8", { fatal: true }).decode(readFileSync(join(root, path))));
		}
	}
	scan("phases", 1);
	scan("records", 1);
	for (const f of [
		"ROADMAP.md",
		"PROJECT.md",
		"RESEARCH-INDEX.md",
		"state/contract.json",
		"CONVENTIONS.md",
		"state/conventions.json",
	]) {
		if (existsSync(join(root, f))) sources.set(f, readFileSync(join(root, f), "utf8"));
	}
	return sources;
}
export function digestDependencies(sources: Map<string, string>) {
	return sha256Hex(JSON.stringify([...sources]));
}
export function checkMemoryRefs(
	ids: string[],
	sources: Map<string, string>,
	state: unknown,
	handwritten: string,
	context: string,
	locations: RegExp,
) {
	const needed = new Set(ids);
	for (const [path, text] of [
		...sources,
		["state.json", JSON.stringify(state)],
		["STATE.md", handwritten],
		["CONTEXT.md", context],
	]) {
		for (const id of text.match(/[a-zA-Z0-9]+/g) ?? [])
			insist(!needed.has(id), "Still referenced · " + id + " · " + path);
		for (const id of needed)
			if (!/^[a-zA-Z0-9]+$/.test(id)) insist(!text.includes(id), "Still referenced · " + id + " · " + path);
		if (path !== "state.json") insist(!locations.test(text), "Review positional reference in " + path);
	}
}
export function memorySummary(
	review: ReturnType<typeof reviewMemory>,
	counts: string,
	before: string[],
	after: string[],
	rewrites: number,
) {
	const bytes = (s: string[]) => s.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
	return [
		"归档记录，保留阶段状态和验收。" + counts,
		"活跃文件 " + bytes(before) + " → " + bytes(after) + " B · 快照原文 " + bytes(before) + " B",
		"依据 · " + review.r.basis,
		"保留 · " + review.r.keep,
		"已检查项目记录和阶段文件，重定位 " + rewrites + " 处。请核对外部引用和原始证据。",
		...review.moved.map((e) => e.id + " · " + e.kind + " · " + e.excerpt + " → " + e.reason),
	].join("\n");
}
export function indexLine(path: string, entries: { source: string; id: string }[]) {
	const ids = entries
		.filter((e) => e.source.includes("intermediate_results[") || e.source.includes(".results["))
		.map((e) => e.id);
	return (
		"\n[Record history · " +
		entries.length +
		"](" +
		path +
		")\n<!-- wf:archived-results " +
		Buffer.from(JSON.stringify(ids)).toString("base64url") +
		" -->\n"
	);
}
export function archivedResults(markdown: string) {
	const ids = new Set<string>();
	for (const match of markdown.matchAll(/^<!-- wf:archived-results ([\w-]+) -->\r?$/gm)) {
		const list = JSON.parse(Buffer.from(match[1], "base64url").toString());
		insist(Array.isArray(list) && list.every((v) => typeof v === "string"), "Invalid record history marker");
		for (const id of list) ids.add(id);
	}
	return ids;
}
