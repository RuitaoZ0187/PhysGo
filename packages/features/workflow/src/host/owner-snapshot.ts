import { spawn } from "node:child_process";
import { fstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setImmediate as yieldToHost } from "node:timers/promises";
import {
	closeSync,
	existsSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	readPhaseMetadataSync,
	WorkflowLinkError,
	withReadRoots,
} from "../engine/files.ts";
import { normalizePhaseNumber } from "./repository-views.ts";
export type Check = (path: string) => boolean;
export type Tree = Map<string, Buffer>;
export function createMetadata() {
	return { files: new Map<string, { mode: number; mtimeNs: bigint }>(), directories: new Set<string>() };
}
export type ReadScope =
	| "PhysGo"
	| "project"
	| "roadmap"
	| "server"
	| "overleaf"
	| "state"
	| "docs"
	| "archive"
	| "phase_refs"
	| "no-git"
	| { kind: "proof" | "review"; path: string };
type Metadata = ReturnType<typeof createMetadata>;
const sources = new WeakMap<Metadata, string>();

export function safe(name: string) {
	return (
		!!name &&
		!/[\p{Cc}\p{Cf}\\]/u.test(name) &&
		name
			.split("/")
			.every(
				(s) =>
					s &&
					s !== "." &&
					s !== ".." &&
					!/^(?:\.env(?:\..*)?|\.ssh|\.aws|\.pi|\.codex|\.gnupg|\.config|\.netrc|\.npmrc|id_rsa|auth\.json|credentials(?:\.json)?|.*\.(?:pem|key|pfx|p12))$/i.test(
						s,
					),
			)
	);
}
// Match the owner's review_ops.resolve_layout. A round rooted at PhysGo/ is
// not permission to stage the entire manuscript, archive and legacy reference library.
export class SnapshotLimitError extends Error {
	readonly limit: string;
	constructor(message: string, limit: string) {
		super(message + " · " + limit);
		this.limit = limit;
	}
}
class SnapshotLinkError extends WorkflowLinkError {}
const reviewInput =
	/^(?:inputs|out|claims|config|response|(?:MANUSCRIPT|CLAIMS|DECISION|FINDING-AUDIT|STAGE-.+)\.json|(?:REVIEW|PROOF-REDTEAM|RESPONSE-MATRIX|CRITERIA-.+)\.md)$/;
const inputs = {
	state: ["state.json", "STATE.md"],
	archive: ["archived"],
	roadmap: ["state.json", "ROADMAP.md"],
	server: ["state.json", "SERVERS.md", "SERVER-ACTION.md", "server-actions"],
	phase_refs: ["state.json", "PROJECT.md", "ROADMAP.md", "CONTEXT.md", "phases", "archived"],
	docs: [
		"state.json",
		"PROJECT.md",
		"ROADMAP.md",
		"CONVENTIONS.md",
		"SERVERS.md",
		"OVERLEAF.md",
		"DEFICIENCIES.md",
		"server-actions",
		"phases",
	],
};
// health_check reads the default docs audit, phase records, archive and transaction journals.
// Simulations and scratch folders enter the snapshot only through explicit evidence references.
const healthRecords = new Set([...inputs.docs, "STATE.md", "CONTEXT.md", "archived"]);
function healthEvidence(tree: Tree) {
	const paths = new Set<string>();
	function add(value: unknown) {
		if (typeof value !== "string") return;
		const name = value.split("#", 1)[0].trim();
		if (!name || name.startsWith("/") || name.includes(":")) return;
		const path = join(name).replace(/\/$/, "");
		if (safe(path) && !path.startsWith(".") && !/(^|\/)(?:\.git|node_modules)(?:\/|$)/.test(path)) paths.add(path);
	}
	for (const [name, bytes] of tree) {
		if (name !== "PhysGo/state.json" && !/^PhysGo\/phases\/[^/]+\/\.physgo-status\.json$/.test(name)) continue;
		try {
			JSON.parse(bytes.toString(), (key, value) => {
				if (key === "current_synthesis" && value != null) add("PhysGo/reference");
				if (key === "external_ref" && value && typeof value === "object") add(value.ref);
				if (key === "evidence" && Array.isArray(value)) value.forEach(add);
				if (value && typeof value === "object") {
					if (["file", "dir", "assessment", "archive"].includes(value.kind)) add(value.locator);
					if (value.kind === "file" || value.kind === "dir") {
						add(value.entry);
						add(value.path);
					}
				}
				return value;
			});
		} catch (err) {
			if (!(err instanceof SyntaxError)) throw err; // Malformed records are diagnosed by the owner.
		}
	}
	return paths;
}
function includesInput(scope: ReadScope, name: string, focus?: string) {
	if (typeof scope === "object") {
		if (name === scope.path || scope.path.startsWith(name + "/")) return true;
		if (scope.kind !== "review" || !name.startsWith(scope.path + "/")) return false;
		return reviewInput.test(name.slice(scope.path.length + 1).split("/")[0]);
	}
	if (name === "PhysGo/reference") return false;
	if (scope === "project") {
		if (/^PhysGo\/[^/]+$/.test(name))
			return healthRecords.has(basename(name)) || /^PhysGo\/\.physgo-.*\.json$/.test(name);
		if (name.startsWith("PhysGo/server-actions/")) return name === "PhysGo/server-actions/SERVER-ACTION.md";
		if (/^PhysGo\/phases\/[^/]+\//.test(name)) return /^PhysGo\/phases\/[^/]+\/[^/]+\.(?:md|json)$/.test(name);
	}
	if (name === "PhysGo/project" && scope === "PhysGo") return false;
	if (scope in inputs && /^PhysGo\/[^/]+$/.test(name))
		return inputs[scope as keyof typeof inputs].includes(basename(name));
	if (scope === "phase_refs") {
		if (name.startsWith("PhysGo/archived/")) return name.split("/")[2] === "removed";
		if (name.startsWith("PhysGo/phases/")) return name.split("/").length <= 4;
	}
	if (scope === "docs") {
		if (name.startsWith("PhysGo/server-actions/")) return name === "PhysGo/server-actions/SERVER-ACTION.md";
		const phase = /^PhysGo\/phases\/([^/]+)\/(.+)$/.exec(name);
		if (phase) {
			if (phase[2] === ".physgo-status.json") return true;
			if (focus && normalizePhaseNumber(phase[1].split("-")[0]) !== focus) return false;
			return /^(?:PLAN|[\d.]+-(?:PLAN|CONTEXT|SUMMARY|DISCUSSION))\.md$/.test(phase[2]);
		}
	}
	return true;
}
// Both callers exhaust the same sorted, guarded walk. A suspension point is
// always between complete reads, never between checking and reading a file.
function* scan(
	root: string,
	allow: Check,
	git: boolean,
	metadata?: Metadata,
	subtree?: ReadScope,
	directories?: Set<string>,
	gaps?: string[],
): Generator<string, Tree> {
	if (metadata) {
		if (subtree || git || metadata.files.size || metadata.directories.size) throw Error("Unsafe archive snapshot");
		sources.delete(metadata);
	}
	const device = metadata ? lstatSync(root).dev : undefined;
	const map: Tree = new Map();
	if (subtree === "no-git") return map;
	let focus: string | undefined;
	let evidence = false;
	let n = 0,
		total = 0;
	function* visit(name: string, depth: number): Generator<string, void> {
		if (evidence) {
			if (map.has(name)) return;
		} else if (subtree && !includesInput(subtree, name, focus)) return;
		try {
			yield* copy(name, depth);
		} catch (error) {
			if (!subtree || !(error instanceof WorkflowLinkError) || error instanceof SnapshotLinkError) throw error;
			const phase = /^PhysGo\/phases\/([^/]+)\/[^/]+$/.exec(name);
			const inactive = phase && focus && normalizePhaseNumber(phase[1].split("-")[0]) !== focus;
			const optional =
				!evidence &&
				(((subtree === "PhysGo" || subtree === "docs") && inactive) ||
					(subtree === "phase_refs" && phase && basename(name) !== ".physgo-phase.json") ||
					(subtree === "project" && phase));
			const source = `${name} · ${error.message}`;
			if (!optional || !gaps || !error.message.includes("(hard link)")) throw new SnapshotLinkError(source);
			gaps.push(source);
		}
	}
	function* copy(name: string, depth: number): Generator<string, void> {
		if (++n > 6000 || depth > 32)
			throw new SnapshotLimitError(
				"Unsafe or oversized project",
				depth > 32 ? "depth > 32" : "more than 6,000 entries",
			);
		if (!safe(name)) throw Error("Unsafe or oversized project");
		const path = join(root, name);
		if (evidence) {
			if (!existsSync(path)) return; // Missing evidence is itself a diagnostic.
			for (let dir = dirname(path); dir !== resolve(root); dir = dirname(dir))
				if (!allow(dir)) throw Error("Project directory denied");
		}
		// Only a read-only snapshot may stage a validated shared phase declaration.
		if (typeof subtree === "string" && /^PhysGo\/phases\/[^/]+\/\.physgo-phase\.json$/.test(name)) {
			const text = readPhaseMetadataSync(path);
			if (text === null) throw Error("Project changed");
			const bytes = Buffer.from(text);
			total += bytes.length;
			if (total > 48 * 1024 * 1024) throw new SnapshotLimitError("Invalid file", "total > 48 MiB");
			map.set(name, bytes);
			return;
		}
		const s = lstatSync(path);
		if (subtree === "overleaf" && (name === "PhysGo" ? !s.isDirectory() : !s.isFile())) throw Error("Invalid file");
		if (metadata && (s.dev !== device || (s.isFile() && (s.mode & 0o7000) !== 0)))
			throw Error("Unsafe archive source");
		if (s.isDirectory() && !allow(path)) throw Error("Project directory denied");
		// Routing and health inspect the phase records. The owner's health checks do not scan
		// potentially large simulation work trees. Evidence, full audits and writes remain strict.
		if (subtree === "PhysGo" && s.isDirectory() && /^PhysGo\/phases\/[^/]+\/work$/.test(name)) return;
		if (s.isDirectory()) {
			metadata?.directories.add(name);
			directories?.add(name);
			// Directory locators require existence, not a copy of every simulation below them.
			// Explicitly named children are visited independently, with the usual path checks.
			if (evidence) return;
			// archive_health_checks verifies managed packages. Legacy archives are classified by name
			// and (for old plans only) the presence of a few immediate children.
			const archive = subtree === "project" && /^PhysGo\/archived\/([^/]+)(\/.*)?$/.exec(name);
			const legacy = archive && !["records", "phases", "history"].includes(archive[1]!);
			if (legacy && (archive[2] || !/^\d\d-\d\d(?:-[a-z0-9][a-z0-9-]*)?$/.test(archive[1]!))) return;
			if (subtree === "overleaf") {
				// This reports local binding declarations only. Never stage a manuscript, sync log or user settings.
				if (existsSync(join(path, "overleaf.json"))) yield* visit("PhysGo/overleaf.json", depth + 1);
				return;
			}
			const children = readdirSync(path).sort();
			// Resolve the focus from the very bytes staged for the owner, before visiting phases.
			if (name === "PhysGo" && ((subtree === "PhysGo" && gaps) || subtree === "docs")) {
				const state = children.indexOf("state.json");
				if (state >= 0) {
					children.splice(state, 1);
					yield* visit("PhysGo/state.json", depth + 1);
					try {
						focus = normalizePhaseNumber(
							JSON.parse(map.get("PhysGo/state.json")!.toString()).position?.current_phase,
						);
					} catch {
						// Invalid state belongs to the owner. Without a focus no phase is assumed inactive.
					}
				}
			}
			for (const child of children) {
				yield path;
				if (legacy && !/^(code|derivation|run|reviews|candidates)$/.test(child)) continue;
				if (
					(metadata ? child.toLowerCase() === ".git" : child === ".git" && depth > 0) ||
					[".physgo.lock", "node_modules"].includes(child) ||
					/^\..*-backups$/.test(child)
				) {
					// An ignored descendant would travel with a whole-directory archive move.
					if (metadata && /^PhysGo\/(?:phases|archived)(?:\/|$)/.test(name))
						throw Error("Unsafe archive omission");
					continue;
				}
				yield* visit(join(name, child), depth + 1);
			}
		} else {
			total += s.size;
			if (!s.isFile() || s.nlink !== 1) throw Error("Invalid file");
			if (s.size > 8 * 1024 * 1024 || total > 48 * 1024 * 1024)
				throw new SnapshotLimitError(
					"Invalid file",
					s.size > 8 * 1024 * 1024 ? "single file > 8 MiB" : "total > 48 MiB",
				);
			const prior = metadata ? lstatSync(path, { bigint: true }) : undefined;
			const bytes = readFileSync(path);
			if (
				name === ".git/config" &&
				/\b(?:filter|include\w*|fsmonitor|attributesfile|external|hooksPath|pager|sshCommand|diff|alias|credential|worktree|textconv|submodule)\b/i.test(
					bytes.toString(),
				)
			)
				throw Error("Unsafe Git config");
			if (bytes.length !== s.size) throw Error("Project changed");
			if (metadata && prior) {
				const now = lstatSync(path, { bigint: true });
				if (
					!prior.isFile() ||
					prior.nlink !== 1n ||
					Number(prior.dev) !== s.dev ||
					Number(prior.ino) !== s.ino ||
					Number(prior.size) !== s.size ||
					Number(prior.mode) !== s.mode ||
					now.dev !== prior.dev ||
					now.ino !== prior.ino ||
					now.mtimeNs !== prior.mtimeNs ||
					now.ctimeNs !== prior.ctimeNs ||
					now.mode !== prior.mode ||
					now.size !== prior.size
				)
					throw Error("Project changed");
				metadata.files.set(name, { mode: s.mode & 0o777, mtimeNs: prior.mtimeNs });
			}
			map.set(name, bytes);
		}
	}
	for (const name of typeof subtree === "string" ? ["PhysGo"] : readdirSync(root).sort()) {
		yield root;
		if (name.startsWith(".") && name !== ".gitignore" && !(git && name === ".git")) continue;
		if (["node_modules", "venv", "__pycache__"].includes(name)) continue;
		yield* visit(name, 0);
	}
	if (subtree === "project") {
		evidence = true;
		for (const file of healthEvidence(map)) {
			yield root;
			yield* visit(file, file.split("/").length - 1);
		}
	}
	if (metadata) sources.set(metadata, resolve(root));
	return map;
}

/** Commit-time rechecks must never yield with the write lock held. */
export function snapshot(
	root: string,
	allow: Check,
	git = false,
	metadata?: Metadata,
	directories?: Set<string>,
): Tree {
	const scanTree = scan(root, allow, git, metadata, undefined, directories);
	let step = scanTree.next();
	while (!step.done) step = scanTree.next();
	return step.value;
}

/** Bound each preview slice by elapsed time and by directory entries, including skips. */
export async function snapshotAsync(
	root: string,
	allow: Check,
	git = false,
	signal?: AbortSignal,
	metadata?: Metadata,
	subtree?: ReadScope,
	directories?: Set<string>,
	gaps?: string[],
): Promise<Tree> {
	signal?.throwIfAborted();
	if (!allow(root)) throw Error("Project directory denied");
	const scanTree = scan(root, allow, git, metadata, subtree, directories, gaps);
	let deadline = performance.now() + 6;
	let entries = 0;
	for (;;) {
		const step = scanTree.next();
		signal?.throwIfAborted();
		if (step.done) return step.value;
		if (++entries < 64 && performance.now() < deadline) continue;
		await yieldToHost(undefined, { signal });
		if (!allow(root) || (step.value !== root && !allow(step.value))) throw Error("Project directory denied");
		entries = 0;
		deadline = performance.now() + 6;
	}
}

// Node's utimes converts timestamps to floating point seconds. Pass decimal
// nanoseconds to a fixed, isolated helper and verify the result on the same fd.
const restoreScript = `import json, os, stat, sys
directories, files = json.load(sys.stdin)
def parent(path):
    parts = path.split('/')
    fd = os.open('.', os.O_RDONLY | os.O_DIRECTORY)
    for name in parts[:-1]:
        child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        os.close(fd)
        fd = child
    return fd, parts[-1]
for path in directories:
    folder, name = parent(path)
    try:
        os.mkdir(name, 0o700, dir_fd=folder)
    except FileExistsError:
        info = os.stat(name, dir_fd=folder, follow_symlinks=False)
        if not stat.S_ISDIR(info.st_mode) or info.st_mode & 0o077:
            raise ValueError()
    os.close(folder)
for path, mode, stamp in files:
    folder, name = parent(path)
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600:
        raise ValueError()
    os.fchmod(fd, mode)
    os.utime(fd, ns=(info.st_atime_ns, int(stamp)))
    final = os.fstat(fd)
    if final.st_mtime_ns != int(stamp) or stat.S_IMODE(final.st_mode) != mode:
        raise ValueError()
    os.close(fd)
    os.close(folder)
`;

/** Only the disposable copy created by owner-exec may receive archive metadata. */
export async function restoreStageMetadata(stage: string, metadata: Metadata, signal?: AbortSignal) {
	signal?.throwIfAborted();
	const source = sources.get(metadata);
	const name = basename(stage);
	if (
		!source ||
		stage === source ||
		stage.startsWith(`${source}/`) ||
		source.startsWith(`${stage}/`) ||
		!/^physgo-owner-[a-zA-Z0-9]{6}$/.test(name) ||
		stage !== join(tmpdir(), name) ||
		metadata.directories.size + metadata.files.size > 6000
	)
		throw Error("Invalid archive stage");
	const dirs = [...metadata.directories];
	const relative = (file: string) => safe(file) && !file.toLowerCase().split("/").includes(".git");
	if (!dirs.every(relative)) throw Error("Invalid archive directory");
	const files = Array.from(metadata.files, ([file, { mode, mtimeNs }]) => {
		if (
			!relative(file) ||
			!Number.isInteger(mode) ||
			mode < 0 ||
			mode > 0o777 ||
			typeof mtimeNs !== "bigint" ||
			BigInt.asIntN(64, mtimeNs) !== mtimeNs
		)
			throw Error("Invalid archive file metadata");
		return [file, mode, mtimeNs.toString()];
	});
	const fd = withReadRoots([stage], () => openSync(stage, "r"));
	try {
		const st = fstatSync(fd);
		if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o7777) !== 0o700)
			throw Error("Invalid archive stage");
		await new Promise<void>((resolve, reject) => {
			const child = spawn(
				"/usr/bin/bwrap",
				[
					"--unshare-all",
					"--die-with-parent",
					"--new-session",
					"--clearenv",
					"--ro-bind",
					"/usr",
					"/usr",
					"--symlink",
					"usr/lib",
					"/lib",
					"--symlink",
					"usr/lib64",
					"/lib64",
					"--dev",
					"/dev",
					"--bind-fd",
					"3",
					"/stage",
					"--chdir",
					"/stage",
					"--",
					"/usr/bin/python3",
					"-I",
					"-B",
					"-S",
					"-X",
					"utf8",
					"-c",
					restoreScript,
				],
				{ env: {}, stdio: ["pipe", "ignore", "ignore", fd], signal, timeout: 15000, killSignal: "SIGKILL" },
			);
			child.once("error", reject);
			child.once("close", (code) =>
				code === 0 ? resolve() : reject(Error("Archive stage metadata restoration failed")),
			);
			child.stdin!.on("error", reject);
			child.stdin!.end(JSON.stringify([dirs, files]));
		});
	} finally {
		closeSync(fd);
	}
}
