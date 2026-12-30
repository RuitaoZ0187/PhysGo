// Git only runs in the private owner copy. Publish a checked, local single-branch
// commit through the existing project journal, retaining the caller's index.
import { fstatSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	closeSync,
	currentWrite,
	existsSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	withWriteAccess,
	writeSync,
} from "../engine/files.ts";
import { sha256Hex, writeFileAtomic } from "../engine/storage/index.ts";
import { inputDigest } from "./contract.ts";
import { type createOwnerSession, invokeGit } from "./owner-exec.ts";
import { type Check, safe, snapshot, type Tree } from "./owner-snapshot.ts";

function check(ok: unknown): asserts ok {
	if (!ok) throw Error("Unverified local Git publication");
}
const object = /^\.git\/objects\/[0-9a-f]{2}\/[0-9a-f]{38}$/;
function identity(path: string) {
	const st = lstatSync(path, { bigint: true });
	check(st.isDirectory());
	return [st.dev, st.ino].join("/");
}
function content(path: string, expected?: Buffer) {
	return expected ? existsSync(path) && readFileSync(path).equals(expected) : !existsSync(path);
}
export async function previewGit(
	controller: ReturnType<typeof createOwnerSession>,
	root: string,
	input: Record<string, unknown>,
	allow: Check,
	unchanged: () => boolean,
	stateHash: string,
	signal?: AbortSignal,
) {
	const git = join(root, ".git"),
		files = input.files;
	check(
		allow(git) && Array.isArray(files) && files.length && files.length <= 100 && new Set(files).size === files.length,
	);
	const dirId = identity(git);
	for (const file of files) {
		check(
			typeof file === "string" &&
				safe(file) &&
				file.normalize() === file &&
				file.trim() === file &&
				!file.startsWith(":") &&
				(file === ".gitignore" ||
					!file.split("/").some((p) => p.startsWith(".") && !/^\.physgo-(?:phase|status)\.json$/.test(p))) &&
				!file.split("/").some((p) => ["node_modules", "venv", "__pycache__"].includes(p)),
		);
		const path = join(root, file);
		check(allow(dirname(path)) && (!existsSync(path) || lstatSync(path).isFile()));
	}
	const { before, after, data, modes } = await invokeGit(controller, root, input, allow, signal);
	check(data?.ok && data.result?.committed && data.result.ok);
	check(!/^\s*(?:gpgsign|signingkey)\s*=/im.test(before.get(".git/config")?.toString() ?? ""));
	const { commit, review, summary } = data.result;
	check(
		typeof commit === "string" &&
			/^[a-f0-9]{40}$/.test(commit) &&
			typeof review === "string" &&
			review.length <= 65536,
	);
	check(JSON.stringify(data.result.files) === JSON.stringify(files));
	const head = before.get(".git/HEAD")?.toString().trim();
	check(head && /^ref: refs\/heads\/[A-Za-z0-9_\-./]+$/.test(head));
	const ref = ".git/" + head.slice(5),
		branch = ref.slice(".git/refs/heads/".length);
	check(safe(ref) && !branch.endsWith(".lock") && after.get(ref)?.toString() === commit + "\n");
	const allowed = new Set([".git/index", ".git/COMMIT_EDITMSG", ".git/logs/HEAD", ".git/logs/" + head.slice(5), ref]);
	const changes = new Map<string, Buffer>();
	for (const [k, v] of after) {
		const prior = before.get(k);
		if (prior?.equals(v)) continue;
		check(allowed.has(k) || (object.test(k) && !prior));
		if (k.startsWith(".git/logs/") && prior) check(v.subarray(0, prior.length).equals(prior));
		changes.set(k, v);
	}
	check(
		changes.has(ref) &&
			changes.has(".git/index") &&
			changes.size <= 400 &&
			changes.has(".git/objects/" + commit.slice(0, 2) + "/" + commit.slice(2)),
	);
	check(
		[...before.keys()].every(
			(k) =>
				after.has(k) &&
				!(
					k.startsWith(".git/") &&
					(/\.lock$/.test(k) ||
						/^\.git\/(?:MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_START|rebase-apply\/|rebase-merge\/|sequencer\/|objects\/info\/alternates)/.test(
							k,
						))
				),
		),
	);
	const entries = Array.from(changes, ([file, bytes]) => ({
		file,
		before: before.has(file) ? sha256Hex(before.get(file)!) : null,
		after: sha256Hex(bytes),
		backup: null as string | null,
	}));
	const paths = files.map((file) => [
		file,
		before.has(file) ? sha256Hex(before.get(file)!) : null,
		modes.get(file) ?? null,
	]);
	const digest = inputDigest([input, entries, paths, dirId]);
	const lines = [
		"Local Git commit only. No push.",
		branch,
		JSON.stringify(input.message),
		...paths.map((x) => JSON.stringify(x)),
		commit,
		review.replace(/[\p{Cc}\p{Cf}]/gu, (s) => (s === "\n" ? s : "�")),
	];
	let published = false;
	const same = (live: Tree, expected: Tree) =>
		live.size === expected.size && Array.from(live).every(([k, v]) => expected.get(k)?.equals(v));
	const current = () =>
		unchanged() &&
		allow(git) &&
		identity(git) === dirId &&
		files.every((k) => {
			const path = join(root, k);
			return (
				allow(dirname(path)) &&
				(before.has(k)
					? content(path, before.get(k)) && (lstatSync(path).mode & 0o100) === modes.get(k)
					: !existsSync(path))
			);
		});
	const recheck = () => current() && same(snapshot(root, allow, true), published ? after : before);
	function backup(folder: string, name: string) {
		const records: string[] = [];
		for (const [i, e] of entries.entries()) {
			const old = before.get(e.file);
			if (!old) continue;
			e.backup = name + "-git-" + i + ".bak";
			const path = join(folder, e.backup);
			writeFileAtomic(path, old, { createOnly: true });
			check(content(path, old));
			records.push(join("PhysGo", ".save-backups", e.backup));
		}
		return records;
	}
	function publish(owned: () => boolean) {
		const grant = currentWrite();
		check(owned() && recheck());
		const allowedPaths = new Set<string>();
		const order = [...changes.keys()].sort((a, b) => priority(a) - priority(b));
		function priority(k: string) {
			return object.test(k) ? 0 : k === ref ? 3 : k === ".git/index" ? 4 : 1;
		}
		for (const k of [...order, ".git/HEAD"]) {
			const path = join(root, k);
			allowedPaths.add(path + ".lock");
			if (k !== ".git/HEAD") allowedPaths.add(path);
			for (let p = dirname(path); p !== git; p = dirname(p)) {
				check(p.startsWith(git + "/"));
				allowedPaths.add(p);
			}
		}
		const locks = new Map<string, { dev: bigint; ino: bigint; bytes: Buffer }>();
		function guard() {
			check(owned() && identity(git) === dirId && unchanged());
		}
		function lock(path: string, bytes: Buffer) {
			const name = path + ".lock";
			if (!existsSync(dirname(path))) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			const fd = openSync(name, "wx", 0o600);
			try {
				const { dev, ino } = fstatSync(fd, { bigint: true });
				for (let n = 0; n < bytes.length; ) {
					const wrote = writeSync(fd, bytes, n, bytes.length - n);
					check(wrote > 0);
					n += wrote;
				}
				fsyncSync(fd);
				locks.set(name, { dev, ino, bytes });
			} finally {
				closeSync(fd);
			}
		}
		function verify(path: string) {
			const entry = locks.get(path),
				now = lstatSync(path, { bigint: true });
			check(entry && entry.dev === now.dev && entry.ino === now.ino && content(path, entry.bytes));
		}
		withWriteAccess({ ...grant, projectRoot: git, onlyGitPaths: allowedPaths, assertActive: guard }, () => {
			try {
				lock(join(git, "HEAD"), Buffer.alloc(0));
				for (const k of [...order].reverse()) lock(join(root, k), changes.get(k)!);
				const live = snapshot(root, allow, true);
				for (const path of locks.keys()) {
					verify(path);
					live.delete(path.slice(root.length + 1));
				}
				check(current() && same(live, before));
				for (const k of order) {
					const path = join(root, k),
						temp = path + ".lock";
					verify(temp);
					verify(join(git, "HEAD.lock"));
					check(content(path, before.get(k)));
					if (k === ref) check(current() && content(join(git, "HEAD"), before.get(".git/HEAD")));
					renameSync(temp, path);
					locks.delete(temp);
					check(content(path, changes.get(k)));
				}
			} finally {
				for (const name of locks.keys()) {
					verify(name);
					unlinkSync(name);
				}
			}
		});
		published = true;
		check(owned() && recheck());
	}
	return {
		title: "Review local Git commit",
		lines,
		result: { ok: true, committed: true, files, summary, commit, branch },
		digest,
		stateHash,
		recheck,
		edits: [] as { before: string | null; after: string; file: string }[],
		companion: { entries, backup, publish },
	};
}
