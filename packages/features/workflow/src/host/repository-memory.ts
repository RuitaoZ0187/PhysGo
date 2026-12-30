import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	checkMemoryRefs,
	digestDependencies,
	indexLine,
	insist,
	memoryDependencies,
	memorySummary,
	reviewMemory,
} from "../engine/archive/memory.ts";
import { existsSync } from "../engine/files.ts";
import { formatJson, sha256Hex } from "../engine/storage/index.ts";
import { inputDigest, isPlainObject, validateNoForbiddenKeys } from "./contract.ts";
import { ownerStageRunner } from "./owner-exec.ts";
import { transformSection } from "./repository-content.ts";
import { renderRecord, validateRepositoryMirror } from "./repository-mirror.ts";
import { optionalDocument, type Row } from "./repository-plan.ts";
import { selectedResultIds } from "./repository-records.ts";

const active = ["state.json", "STATE.md", "CONTEXT.md"];
const originals = ["state-before.json", "STATE-before.md", "CONTEXT-before.md"];
const chain = ["archived/ARCHIVE-LOG.jsonl", "archived/.physgo-archive-head.json"];
type Edit = { file: string; before: string | null; after: string };
function project(before: string[], memory: unknown, dir: string, index: string, deps: Map<string, string>) {
	const review = reviewMemory(memory);
	const [raw, md, context] = before;
	const data = JSON.parse(raw);
	insist(
		raw.replace(/"(?:[^"\\]|\\.)*"|\s+/g, (v) => (v.startsWith('"') ? v : "")) === JSON.stringify(data),
		"Ambiguous or lossy state serialization",
	);
	const valid = (markdown: string) => {
		const report = validateRepositoryMirror(data, markdown);
		insist(report.valid !== false && report.diverged !== true, "Resolve STATE.md drift before maintenance");
	};
	valid(md);
	let mirror = md;
	const selection = selectedResultIds(data);
	const shifts = new Map<string, string>();
	const seen = new Set<string>();
	const aliases: string[] = [];
	for (const [field, section] of [
		["intermediate_results", "Intermediate Results"],
		["decisions", "Decisions"],
	]) {
		const erase = new Set<string>();
		const retained: Row[] = [];
		for (const [i, row] of data[field].entries()) {
			const id = field === "decisions" ? row.entry_id : row.id;
			const old = field + "[" + i + "]";
			if (id) {
				insist(typeof id === "string" && !seen.has(id), "Ambiguous record ID");
				seen.add(id);
			}
			const text = row.description ?? row.summary;
			const blocked =
				(typeof row.phase === "string" && Object.hasOwn(data.archived_phases ?? {}, row.phase)) ||
				selection?.has(id) ||
				row.archived ||
				row.archive_ref ||
				row.verified === true ||
				row.accepted_by_user ||
				row.withdrawn ||
				row.negative ||
				row.supersedes ||
				row.superseded_by ||
				(row.status && !["provisional", "unverified", "obsolete"].includes(row.status));
			if (id && review.take(id, "state.json#" + old, text, !!blocked)) {
				const bullet = renderRecord(field, row);
				insist(bullet && !erase.has(bullet), "Missing or ambiguous mirror record");
				erase.add(bullet);
				if (row.entry_id && row.entry_id !== id) aliases.push(row.entry_id);
				shifts.set(old, "PhysGo/" + dir + "state-before.json#" + old);
			} else {
				shifts.set(old, field + "[" + retained.length + "]");
				retained.push(row);
			}
		}
		if (erase.size)
			mirror = transformSection(mirror, section, (lines) => {
				for (const line of erase)
					insist(lines.filter((l) => l.trim() === line).length === 1, "Missing or duplicate mirror entry");
				return lines.filter((l) => !erase.has(l.trim()));
			});
		data[field] = retained;
	}
	const lines = context.split("\n");
	const fenced = /^\s*(?:~~~|\x60\x60\x60)/m.test(context);
	const compact = lines
		.filter((s, i) => {
			const line = s.replace(/\r$/, "");
			const protectedLine =
				!/^[-*] \d{4}-\d\d-\d\d[:：]/.test(line) ||
				line.includes("<!--") ||
				/^\s+\S/.test(lines[i + 1] ?? "") ||
				fenced;
			return !review.take("context:" + (i + 1), "CONTEXT.md#L" + (i + 1), line, protectedLine, true);
		})
		.join("\n");
	const ids = [...review.finish(), ...aliases];
	let rewrites = 0;
	const position = /(?:intermediate_results|decisions)(?:\[\d+\]|[./]\d+)/;
	const lineRef = /(?:CONTEXT|STATE)\.md[#:](?:L)?\d+/;
	function shift(obj: object) {
		for (const [key, v] of Object.entries(obj)) {
			if (v && typeof v === "object") shift(v);
			else if (typeof v === "string" && !v.includes("archived/")) {
				if (lineRef.test(v)) {
					const line = /^(?:PhysGo\/)?(CONTEXT|STATE)\.md([#:]L?(\d+))$/.exec(v);
					insist(
						line &&
							Number(line[3]) > 0 &&
							Number(line[3]) <= before[line[1] === "STATE" ? 1 : 2].split("\n").length,
						"Review line reference before maintenance",
					);
					(obj as Row)[key] = "PhysGo/" + dir + line[1] + "-before.md" + line[2];
					rewrites++;
					continue;
				}
				if (!position.test(v)) continue;
				const m = /^((?:PhysGo\/)?state\.json#\/?)?(intermediate_results|decisions)(?:\[(\d+)\]|[./](\d+))$/.exec(
					v,
				);
				const from = m && m[2] + "[" + (m[3] ?? m[4]) + "]";
				const next = from && shifts.get(from);
				insist(m && next, "Resolve positional reference before maintenance");
				if (next !== from) {
					(obj as Row)[key] = next.startsWith("PhysGo/") ? next : v.replace(/\d+(?=\]?$)/, next.match(/\d+/)![0]);
					rewrites++;
				}
			}
		}
	}
	shift(data);
	checkMemoryRefs(
		ids,
		deps,
		data,
		mirror,
		compact,
		/(?:intermediate_results|decisions)(?:\[\d+\]|[./]\d+)|(?:CONTEXT|STATE)\.md[#:](?:L)?\d+/,
	);
	valid(mirror);
	const after = [formatJson(data), mirror + indexLine(dir + index, review.moved), compact];
	insist(
		after.every((text) => Buffer.byteLength(text) <= 4194304),
		"Oversized projected document",
	);
	const summary = memorySummary(
		review,
		"精选 " +
			(selection?.size ?? "未设置") +
			" · 活跃文件内结果 " +
			data.intermediate_results.length +
			" · 决定 " +
			data.decisions.length +
			" · 移出 " +
			review.moved.length,
		before,
		after,
		rewrites,
	);
	return {
		after,
		summary,
		body: formatJson({
			review: review.r,
			entries: review.moved,
			dependencies: digestDependencies(deps),
			after: after.map(sha256Hex),
		}),
	};
}

// Generate a native owner snapshot only on a disposable copy after confirmation.
// No active source is a move target. The journaled writer publishes the verified bytes.
const packageScript = `import sys
sys.path.insert(0,sys.argv[1])
from physgo import archive_ops as ops
pkg=sys.argv[3]
if len(sys.argv)>4:
    plan=ops.plan_records(".",sys.argv[4:],mode="snapshot",reason="Research memory maintenance")
    assert plan.get("ok") and plan["target_package"]==pkg
    r=ops.apply_records_plan(".",plan,dict(quote="Host confirmed record maintenance",approved_at=plan["created_at"],plan_sha256=plan["plan_sha256"]))
    assert r.get("ok")
assert ops.verify_records(".",pkg,deep=True).get("ok")
`;
export function previewRepositoryMemory(base: string, input: Row, nonce: string, signal?: AbortSignal) {
	const payload = input.payload;
	insist(
		isPlainObject(payload) &&
			validateNoForbiddenKeys(input).ok &&
			Object.keys(input).length === 2 &&
			Object.keys(payload).length === 2,
		"Invalid record maintenance request",
	);
	const restore = payload.action === "restore";
	const pkg = restore
		? String(payload.packageId)
		: "records/" + new Date().toISOString().slice(0, 10) + "-00-memory-" + nonce;
	insist(
		(restore || payload.action === "records") && /^records\/\d{4}-\d\d-\d\d-00-memory-[a-f0-9]{16}$/.test(pkg),
		"Expected a memory records package",
	);
	const prefix = "archived/" + pkg + "/",
		dir = prefix + "files/PhysGo/",
		index = "00-memory-" + pkg.slice(-16) + ".json";
	const manifest = prefix + "MANIFEST.json";
	const snapshot = [index, ...originals];
	const observed = new Map<string, string | null>();
	function read(file: string) {
		const value = optionalDocument(base, file);
		observed.set(file, value);
		return value;
	}
	function required(file: string) {
		const value = read(file);
		insist(value !== null, "Missing " + file);
		return value;
	}
	const before = active.map(required);
	const deps = memoryDependencies(base);
	const depHash = digestDependencies(deps);
	const source = restore ? originals.map((f) => required(dir + f)) : before;
	const projected = project(
		source,
		restore ? JSON.parse(required(dir + index)).review : payload.memory,
		dir,
		index,
		deps,
	);
	const after = restore ? source : projected.after;
	if (restore) {
		required(manifest);
		insist(
			projected.body === observed.get(dir + index) && before.every((s, i) => s === projected.after[i]),
			"Project changed after maintenance. Review manually.",
		);
	} else insist(!existsSync(join(base, prefix)), "Archive already exists");
	for (const f of chain) read(f);
	insist((observed.get(chain[0]) === null) === (observed.get(chain[1]) === null), "Incomplete archive chain");
	const edits: Edit[] = [1, 2, 0].map((i) => ({ file: active[i], before: before[i], after: after[i] }));
	const summary = restore ? "恢复三份原件，保留归档和日志。" + pkg : projected.summary;
	const digest = inputDigest({ input, observed: [...observed], depHash, after, pkg });
	function recheck(n: number) {
		const expected = new Map(observed);
		for (const [i, e] of edits.entries()) expected.set(e.file, i < n ? e.after : e.before);
		return (
			[...expected].every(([file, value]) => optionalDocument(base, file) === value) &&
			digestDependencies(memoryDependencies(base)) === depHash
		);
	}
	async function materialize() {
		const tmp = await mkdtemp(join(tmpdir(), "memory-"));
		try {
			const files = new Map(observed);
			const payloads = [projected.body, ...before];
			if (!restore)
				snapshot.forEach((f, i) => {
					files.set(f, payloads[i]);
				});
			for (const [file, text] of files)
				if (text !== null) {
					const path = join(tmp, "PhysGo", file);
					await mkdir(dirname(path), { recursive: true, mode: 0o700 });
					await writeFile(path, text, { flag: "wx", mode: 0o600 });
				}
			await ownerStageRunner(tmp, true, signal)(
				[
					"-I",
					"-B",
					"-X",
					"utf8",
					"-c",
					packageScript,
					"/engine/src",
					"/project",
					pkg,
					...(restore ? [] : snapshot.map((f) => "PhysGo/" + f)),
				],
				{ cwd: "/project", env: {}, timeout: 15000, maxBuffer: 4096, encoding: "utf8" },
				{ workspace: "/project", write: true },
			);
			if (!restore) {
				const pack: Edit[] = [];
				for (const file of [...snapshot.map((f) => dir + f), manifest, ...chain]) {
					const text = await readFile(join(tmp, "PhysGo", file), "utf8");
					insist(Buffer.byteLength(text) <= 4194304, "Archive metadata too large");
					if (pack.length < snapshot.length) insist(text === payloads[pack.length], "Snapshot mismatch");
					pack.push({ file, before: observed.get(file) ?? null, after: text });
				}
				edits.unshift(...pack);
			}
		} finally {
			await rm(tmp, { recursive: true, force: true });
		}
	}
	return {
		digest,
		edits,
		recheck,
		materialize,
		stateHash: sha256Hex(after[0]),
		lines: [summary, dir + index],
		reviewSummary: summary.split("\n"),
		title: restore ? "Restore record snapshot" : "Archive research records",
		result: { packageId: pkg, index: dir + index, restored: restore, summary },
	};
}
