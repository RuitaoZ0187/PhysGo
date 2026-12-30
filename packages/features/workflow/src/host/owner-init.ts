// The controller builds the complete skeleton in an isolated, disposable project.
// The host can publish only the reviewed destination and its private sibling.
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { safeProjectRelativePath } from "../../reference/src/preflight.ts";
import {
	currentWrite,
	existsSync,
	lstatSync,
	mkdirSync,
	publishDirectorySync,
	readdirSync,
	readFileSync,
	realpathSync,
	withReadRoots,
} from "../engine/files.ts";
import { sha256Hex, writeFileAtomic } from "../engine/storage/index.ts";
import { inputDigest, isPlainObject, validateNoForbiddenKeys } from "./contract.ts";
import { type createOwnerSession, ownerStageRunner } from "./owner-exec.ts";
import { type Check, safe } from "./owner-snapshot.ts";

type Row = Record<string, unknown>;
type Tree = { dirs: string[]; files: Map<string, Buffer>; hash: string };
function requireInit(valid: unknown): asserts valid {
	if (!valid) throw Error("Invalid or changed project initialization");
}
function identity(path: string) {
	const s = lstatSync(path, { bigint: true });
	requireInit(s.isDirectory());
	return [s.dev, s.ino].join("/");
}
function inspect(root: string, privateCopy = false): Tree {
	const dirs: string[] = [];
	const files = new Map<string, Buffer>();
	let count = 0,
		total = 0;
	function visit(name: string, depth: number) {
		const path = join(root, name);
		const s = lstatSync(path);
		requireInit(++count <= 128 && depth <= 6 && (s.mode & 0o7000) === 0);
		if (privateCopy) requireInit((s.mode & 0o777) === (s.isDirectory() ? 0o700 : 0o600));
		if (s.isDirectory()) {
			if (name) dirs.push(name);
			for (const part of readdirSync(path).sort()) {
				requireInit(safe(part));
				visit(join(name, part), depth + 1);
			}
		} else {
			total += s.size;
			requireInit(s.isFile() && s.nlink === 1 && s.size <= 128 * 1024 && total <= 1024 * 1024);
			const bytes = readFileSync(path);
			requireInit(bytes.length === s.size);
			files.set(name, bytes);
		}
	}
	visit("", 0);
	const hash = inputDigest({ dirs, files: Array.from(files, ([name, b]) => [name, sha256Hex(b)]) });
	return { dirs, files, hash };
}
function checkSkeleton(tree: Tree, reply: unknown, input: Row, ancestor: string | null) {
	requireInit(isPlainObject(reply) && reply.op === "project_init" && reply.ok === true && isPlainObject(reply.result));
	const result = reply.result;
	const git = result.git;
	const reason = ancestor === null ? "created" : "ancestor";
	const local = reason === "created";
	requireInit(
		result.ok === true &&
			result.created === true &&
			result.mode === input.mode &&
			result.dir === input.dir &&
			result.project_root === input.dir &&
			isPlainObject(git) &&
			git.initialized === local &&
			git.reason === reason,
	);
	const expectedDirs = ["PhysGo", "PhysGo/phases", "PhysGo/reference", "PhysGo/review", "PhysGo/server-actions"];
	const expectedFiles = [
		".physgo-init.lock",
		"PhysGo/state.json",
		"PhysGo/STATE.md",
		"PhysGo/PROJECT.md",
		"PhysGo/CONTEXT.md",
		"PhysGo/CONVENTIONS.md",
	];
	if (input.mode === "standard") {
		expectedDirs.push("PhysGo/project");
		expectedFiles.push("PhysGo/ROADMAP.md");
	}
	expectedFiles.push(".gitignore");
	if (local) {
		expectedDirs.push(".git", ".git/objects", ".git/refs", ".git/refs/heads", ".git/refs/tags");
		expectedFiles.push(".git/HEAD", ".git/config");
	}
	requireInit(expectedDirs.every((k) => tree.dirs.includes(k)) && expectedFiles.every((k) => tree.files.has(k)));
	for (const dir of tree.dirs)
		requireInit(
			expectedDirs.includes(dir) || (local && /^\.git\/(?:branches|hooks|info|objects\/(?:info|pack))$/.test(dir)),
		);
	for (const file of tree.files.keys())
		requireInit(
			expectedFiles.includes(file) ||
				(local && /^\.git\/(?:description|info\/exclude|hooks\/[a-z0-9-]+\.sample)$/.test(file)),
		);
	if (local) {
		const config = tree.files.get(".git/config")!.toString();
		requireInit(
			config
				.trim()
				.split("\n")
				.every((line) =>
					/^(?:\[core\]|(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode)\s*=\s*(?:0|true|false))$/i.test(
						line.trim(),
					),
				),
		);
		requireInit(/^ref: refs\/heads\/[a-zA-Z0-9._-]+\n?$/.test(tree.files.get(".git/HEAD")!.toString()));
	}
	const state = JSON.parse(tree.files.get("PhysGo/state.json")!.toString());
	requireInit(state._version === 1 && state.project_reference?.project_name === input.name);
	return { ...result, git: { ...git, initialized: local, reason } };
}
export async function previewInit(
	controller: ReturnType<typeof createOwnerSession>,
	root: string,
	input: Row,
	allow: Check,
	signal?: AbortSignal,
) {
	const dir = input.dir;
	requireInit(
		input.op === "project_init" &&
			input.git !== false &&
			validateNoForbiddenKeys(input).ok &&
			typeof dir === "string" &&
			safeProjectRelativePath(dir) === dir &&
			safe(dir),
	);
	requireInit(
		typeof input.name === "string" &&
			input.name.trim() === input.name &&
			!/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(input.name),
	);
	const parts = dir.split("/");
	requireInit(
		parts.every(
			(part) =>
				part.trim() === part &&
				!part.startsWith(".") &&
				!part.endsWith(".") &&
				!/^(?:physgo|state|project|node_modules|venv|__pycache__)$/i.test(part) &&
				Buffer.byteLength(part) <= 255,
		),
	);
	const target = join(root, dir);
	const parent = dirname(target);
	const staging = join(parent, `.physgo-init-${randomUUID()}`);
	const request = inputDigest(input);
	function context() {
		requireInit(
			!signal?.aborted && request === inputDigest(input) && root === resolve(root) && realpathSync(root) === root,
		);
		let path = root;
		const chain: string[] = [];
		let ancestor: string | null = null;
		for (const part of parts) {
			requireInit(allow(path));
			chain.push(identity(path));
			if (path !== root)
				requireInit(!existsSync(join(path, "PhysGo")) && !existsSync(join(path, "state/state.json")));
			const repository = join(path, ".git");
			if (existsSync(repository)) {
				const s = lstatSync(repository, { bigint: true });
				chain.push([s.dev, s.ino].join("/"));
				ancestor = relative(root, path);
			}
			path = join(path, part);
		}
		return { chain, ancestor };
	}
	const original = context();
	const unchanged = () => inputDigest(original) === inputDigest(context());
	let staged: string | undefined;
	const recheck = () => {
		try {
			return (
				unchanged() &&
				!existsSync(target) &&
				(staged === undefined ? !existsSync(staging) : identity(staging) === staged)
			);
		} catch {
			return false;
		}
	};
	requireInit(recheck());
	const stage = await mkdtemp(join(tmpdir(), "physgo-init-"));
	let tree: Tree;
	let result: ReturnType<typeof checkSkeleton>;
	try {
		if (original.ancestor !== null) {
			// Only reproduce Git's ancestor detection. Never copy a repository, config,
			// remotes, hooks, or objects from the user's working tree.
			const git = join(stage, original.ancestor, ".git");
			for (const name of ["refs", "objects"]) await mkdir(join(git, name), { recursive: true, mode: 0o700 });
			await writeFile(join(git, "HEAD"), "ref: refs/heads/main\n", { flag: "wx", mode: 0o600 });
		}
		const response = await controller(ownerStageRunner(stage, true, signal), true, input);
		requireInit(!response.isError && recheck());
		tree = withReadRoots([stage], () => inspect(join(stage, dir)));
		result = checkSkeleton(tree, JSON.parse(response.content[0]?.text ?? "null"), input, original.ancestor);
	} finally {
		await rm(stage, { recursive: true, force: true });
	}
	requireInit(recheck());
	const digest = inputDigest({ input, original, result, tree: tree.hash, target, staging });
	const lines = [
		"project_init",
		target,
		`Project: ${input.name}`,
		`Mode: ${input.mode}`,
		`Local Git: ${result.git.reason}`,
		"Only create this new project. No commit or remote operation.",
		...tree.dirs.map((k) => `${k}/`),
		...tree.files.keys(),
	];
	function verify() {
		try {
			return (
				staged !== undefined &&
				unchanged() &&
				allow(target) &&
				!existsSync(staging) &&
				identity(target) === staged &&
				inspect(target, true).hash === tree.hash
			);
		} catch {
			return false;
		}
	}
	function publish(current: () => boolean) {
		const binding = currentWrite();
		requireInit(
			binding.projectRoot === root &&
				binding.onlyProjectInit?.target === target &&
				binding.onlyProjectInit.staging === staging,
		);
		requireInit(!staged && current() && recheck());
		mkdirSync(staging, { mode: 0o700 });
		staged = identity(staging);
		const guard = () => requireInit(current() && recheck() && allow(staging));
		for (const folder of tree.dirs) {
			guard();
			mkdirSync(join(staging, folder), { mode: 0o700 });
		}
		for (const [name, data] of tree.files) {
			guard();
			writeFileAtomic(join(staging, name), data, { mode: 0o600, createOnly: true });
		}
		requireInit(inspect(staging, true).hash === tree.hash);
		guard();
		publishDirectorySync(staging, target);
		requireInit(current() && verify());
	}
	return { title: "Review project initialization", target, staging, lines, result, digest, publish, recheck, verify };
}
