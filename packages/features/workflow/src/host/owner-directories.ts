import { dirname, join } from "node:path";
import { existsSync, mkdirSync, readFileSync, renameSync } from "../engine/files.ts";
import { sha256Hex, writeFileAtomic } from "../engine/storage/index.ts";
import { type Check, type createMetadata, safe, type Tree } from "./owner-snapshot.ts";

type Meta = ReturnType<typeof createMetadata>;
const phases = "PhysGo/phases/",
	archive = "PhysGo/archived/",
	recycled = archive + "removed/";
function under(k: string, d: string) {
	return k === d || k.startsWith(d + "/");
}
function roots(meta: Meta, prefix: string) {
	return [...meta.directories].filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/"));
}
function manifest(tree: Tree, meta: Meta, path: string) {
	if (!meta.directories.has(path)) return null;
	const dirs = [...meta.directories].filter((d) => under(d, path)).sort();
	const files = Array.from(tree)
		.filter(([k]) => under(k, path))
		.map(([k, v]) => [k, sha256Hex(v)]);
	return sha256Hex(JSON.stringify([dirs, files]));
}
/** Only the controller selects recycle destinations and renumbering. All
 * replacements are staged below the same receipt and the originals retained. */
export function directoryPlan(
	root: string,
	input: Record<string, unknown>,
	result: Record<string, unknown>,
	before: Tree,
	after: Tree,
	old: Meta,
	next: Meta,
	allow: Check,
) {
	const paths = new Set<string>();
	const phase = String(input.phase);
	const refused = () => {
		throw Error("Unverified phase or archive destination");
	};
	const select = (p: string) => {
		if (!safe(p) || (!old.directories.has(p) && !next.directories.has(p))) refused();
		paths.add(p);
	};
	const selectPhase = (name: unknown) => {
		if (typeof name !== "string" || !/^\d+(?:\.\d+)*(?:-[^/]+)?$/.test(name)) throw Error("Invalid phase");
		select(phases + name);
	};
	if (input.op === "archive_apply") {
		const pkg = String(result.package);
		if (
			result.phase !== phase ||
			result.plan_sha256 !== String(input.expectedPlanSha256).toLowerCase() ||
			result.lifecycle !== "committed" ||
			!/^phases\/[^/]+$/.test(pkg) ||
			old.directories.has(archive + pkg) ||
			!after.has(archive + pkg + "/MANIFEST.json")
		)
			refused();
		const source = roots(old, phases).filter((k) => k === phases + phase || k.startsWith(phases + phase + "-"));
		if (source.length !== 1 || !next.directories.has(source[0])) refused();
		select(source[0]);
		select(archive + pkg);
	} else {
		const removed = String(result.removed);
		if (
			input.op !== "phase_remove" ||
			result.purged !== false ||
			!(removed === phase || removed.startsWith(phase + "-")) ||
			!Array.isArray(result.removed_subtree) ||
			!Array.isArray(result.renumbered_dirs)
		)
			throw Error("Expected non-purge removal");
		const created = roots(next, recycled).filter((p) => !old.directories.has(p));
		if (created.length !== 1 + result.removed_subtree.length) refused();
		for (const item of [removed, ...result.removed_subtree]) {
			selectPhase(item);
			const matches = created.filter(
				(k) =>
					k.startsWith(recycled + item + "-") &&
					/^\d{8}T\d{6,12}-p-[a-z0-9]+$/i.test(k.slice(recycled.length + item.length + 1)),
			);
			if (matches.length !== 1 || !old.directories.has(phases + item)) refused();
			if (item === removed) {
				if (result.archived_to !== "/project/" + matches[0]) refused();
				result.archived_to = matches[0];
			}
			select(matches[0]);
		}
		for (const { from, to } of result.renumbered_dirs) {
			selectPhase(from);
			selectPhase(to);
		}
	}
	const includes = (k: string) => [...paths].some((p) => under(k, p));
	const entries = [...paths].sort().map((path, i) => ({
		path,
		before: manifest(before, old, path),
		after: manifest(after, next, path),
		backup: old.directories.has(path) ? "original-" + i : null,
	}));
	let published = false;
	function check(live: Meta, expected: Tree) {
		const target = published ? next : old;
		const dirs = (m: Meta) => [...m.directories].filter((p) => p.startsWith(phases) || p.startsWith(archive)).sort();
		if (JSON.stringify(dirs(live)) !== JSON.stringify(dirs(target))) return false;
		if (!published) {
			for (const [k, v] of old.files) {
				const now = live.files.get(k);
				if (now?.mode !== v.mode || now.mtimeNs !== v.mtimeNs) return false;
			}
		} else {
			for (const k of expected.keys()) if (includes(k)) expected.delete(k);
			for (const [k, v] of after) if (includes(k)) expected.set(k, v);
		}
		return true;
	}
	function publish(folder: string, current: () => boolean, unchanged: () => boolean) {
		const requireCurrent = () => {
			if (!current()) throw Error("Lost write ownership");
		};
		requireCurrent();
		mkdirSync(folder, { mode: 0o700 });
		for (const [i, e] of entries.entries()) {
			if (!e.after) continue;
			const tmp = join(folder, "new-" + i);
			for (const d of next.directories)
				if (under(d, e.path)) mkdirSync(join(tmp, d.slice(e.path.length)), { mode: 0o700 });
			for (const [file, bytes] of after)
				if (under(file, e.path)) {
					const path = join(tmp, file.slice(e.path.length));
					writeFileAtomic(path, bytes, { createOnly: true, mode: next.files.get(file)!.mode });
					if (!readFileSync(path).equals(bytes)) throw Error("Invalid staged file");
				}
		}
		if (!unchanged()) throw Error("Project changed during staging");
		for (const e of entries)
			if (e.backup) {
				const src = join(root, e.path),
					backup = join(folder, e.backup);
				requireCurrent();
				if (!allow(src) || existsSync(backup)) throw Error("Invalid phase backup");
				renameSync(src, backup);
			}
		for (const [i, e] of entries.entries())
			if (e.after) {
				const dest = join(root, e.path);
				requireCurrent();
				if (!existsSync(dirname(dest))) mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
				if (!allow(dirname(dest)) || existsSync(dest)) throw Error("Unexpected directory destination");
				renameSync(join(folder, "new-" + i), dest);
			}
		published = true;
	}
	return { entries, includes, check, publish };
}
