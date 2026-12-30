// The host grants canonical roots per operation. Never infer a root from model input.

import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

import type { FileWriteObserver } from "@physgo/contracts";

export type { Dirent, Stats } from "node:fs";
export { closeSync, readSync } from "node:fs";

const scope = new AsyncLocalStorage<readonly string[]>();
export function withReadRoots<T>(roots: readonly string[], run: () => T): T {
	return scope.run([...roots], run);
}
export class WorkflowLinkError extends Error {}

function checked(path: fs.PathLike, phaseRead = false): string {
	if (typeof path !== "string" || !isAbsolute(path)) throw new Error("Workflow requires an absolute file path");
	const name = resolve(path);
	const root = scope.getStore()?.find((candidate) => {
		const r = relative(candidate, name);
		return !isAbsolute(r) && r !== ".." && !r.startsWith(`..${sep}`);
	});
	if (!root) throw new Error("Workflow path outside configured roots");
	let current = root;
	for (const part of ["", ...relative(root, name).split(sep)]) {
		current = resolve(current, part);
		const info = fs.lstatSync(current, { throwIfNoEntry: false });
		if (!info) break;
		if (info.isFile() && info.nlink !== 1 && !(phaseRead && current === name))
			throw new WorkflowLinkError(
				"Workflow refused a link or special file (hard link)" +
					(basename(name) === ".physgo-phase.json"
						? ". Use an independent verified copy before editing phase metadata."
						: ""),
			);
		if (!info.isDirectory() && !info.isFile()) throw new WorkflowLinkError("Workflow refused a link or special file");
	}
	return name;
}

export const existsSync: typeof fs.existsSync = (path) => fs.existsSync(checked(path));
export const lstatSync = ((path: fs.PathLike, options?: fs.StatSyncOptions) =>
	fs.lstatSync(checked(path), options)) as typeof fs.lstatSync;
export const statSync = ((path: fs.PathLike, options?: fs.StatSyncOptions) =>
	fs.statSync(checked(path), options)) as typeof fs.statSync;
export const realpathSync = ((path: fs.PathLike) => fs.realpathSync(checked(path))) as typeof fs.realpathSync;
export function readdirSync(path: fs.PathLike): string[];
export function readdirSync(path: fs.PathLike, options: { withFileTypes: true }): fs.Dirent[];
export function readdirSync(path: fs.PathLike, options?: { withFileTypes: true }): string[] | fs.Dirent[] {
	const name = checked(path);
	return options ? fs.readdirSync(name, options) : fs.readdirSync(name);
}
export function openSync(path: fs.PathLike, flags: string, mode?: number): number {
	if (flags === "wx")
		return fs.openSync(
			writable(path),
			fs.constants.O_WRONLY | fs.constants.O_EXCL | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW,
			mode,
		);
	if (flags === "r+")
		return fs.openSync(writable(path), fs.constants.O_RDWR | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);

	if (flags !== "r") throw new Error("Workflow read mode requires read-only files");
	return openRead(checked(path));
}
function openRead(name: string, phaseRead = false) {
	const fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		const st = fs.fstatSync(fd);
		if ((!st.isDirectory() && (!st.isFile() || (!phaseRead && st.nlink !== 1))) || fs.realpathSync(name) !== name)
			throw new Error("Invalid Workflow file");
		const disk = fs.lstatSync(name);
		if (disk.dev !== st.dev || disk.ino !== st.ino) throw new Error("Workflow file changed");
		return fd;
	} catch (e) {
		fs.closeSync(fd);
		throw e;
	}
}
export const phaseDirectoryPattern = /^\d{1,3}(?:\.\d{1,3}){0,4}(?:-[^/\\\p{Cc}\p{Cf}]+)?$/u;
export const phaseUidPattern = /^p-[0-9a-f]{8}$/;
export const phaseTypes = ["literature", "derivation", "computation", "general"];

// A snapshot can share phase declarations with the source project. The inode's
// other names are unknown. Accept only the closed v1 vocabulary, never arbitrary
// JSON, duplicate keys, free text or a descriptor for a caller to read directly.
function validSharedDeclaration(text: string) {
	try {
		const value = JSON.parse(text);
		const type = (v: unknown) => typeof v === "string" && phaseTypes.includes(v);
		return (
			value?.schema_version === 1 &&
			type(value.primary_type) &&
			(value.phase_id == null || (typeof value.phase_id === "string" && phaseUidPattern.test(value.phase_id))) &&
			(value.subtypes == null || (Array.isArray(value.subtypes) && value.subtypes.every(type))) &&
			Object.keys(value).every((k) => ["schema_version", "primary_type", "phase_id", "subtypes"].includes(k)) &&
			JSON.stringify(value) === text.replace(/\s/g, "")
		);
	} catch {
		return false;
	}
}
export function readPhaseMetadataSync(path: string): string | null {
	const dir = dirname(path);
	const eligible =
		basename(path) === ".physgo-phase.json" &&
		phaseDirectoryPattern.test(basename(dir)) &&
		basename(dirname(dir)) === "phases" &&
		basename(dirname(dirname(dir))) === "PhysGo";
	const name = checked(path, eligible);
	const original = fs.lstatSync(name, { throwIfNoEntry: false });
	if (!original) return null;
	const fd = openRead(name, eligible);
	try {
		const st = fs.fstatSync(fd);
		if (!st.isFile() || st.ino !== original.ino || st.dev !== original.dev) throw new Error("Invalid phase file");
		const shared = original.nlink !== 1 || st.nlink !== 1;
		if (st.size > (shared ? 16384 : 4 * 1024 * 1024)) throw new Error("Oversized phase metadata.");
		const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(fd));
		if (shared && (!eligible || !validSharedDeclaration(text)))
			throw new WorkflowLinkError(
				"Workflow refused a link or special file (hard link). Restore a verified v1 .physgo-phase.json.",
			);
		return text;
	} finally {
		fs.closeSync(fd);
	}
}
export const readFileSync = ((path: fs.PathLike, options?: BufferEncoding) => {
	if (typeof path === "number") return fs.readFileSync(path, options);
	const fd = openSync(path, "r");
	try {
		if (fs.fstatSync(fd).size > 64 * 1024 * 1024) throw new Error("Workflow file exceeds local read limit");
		return fs.readFileSync(fd, options);
	} finally {
		fs.closeSync(fd);
	}
}) as typeof fs.readFileSync;

import { AsyncLocalStorage as ActionScope } from "node:async_hooks";
export type WriteContext = {
	readonly onFileWrite?: FileWriteObserver;
	readonly projectRoot: string;
	/**
	 * Additional host-authorized canonical write roots for narrowly scoped
	 * actions (currently only code logic_memory_* with a configured computeDir).
	 * Never inferred from model input; absent for all other actions.
	 */
	readonly allowedWriteRoots?: readonly string[];
	/** One reviewed companion file, never a writable workspace. */
	readonly onlyProjectIgnore?: true;
	readonly onlyProjectInit?: { target: string; staging: string };
	readonly onlyGitPaths?: ReadonlySet<string>;
	readonly toolCallId: string;
	readonly sessionId: string;
	readonly digest: string;
	readonly unchanged: () => boolean;
	readonly assertActive: () => void;
};
const action = new ActionScope<WriteContext>();
export function withWriteAccess<T>(binding: WriteContext, run: () => T): T {
	return action.run(binding, run);
}
export function currentWrite() {
	const write = action.getStore();
	if (!write) throw new Error("Workflow writes require an active native confirmation");
	write.assertActive();
	return write;
}
function writable(path: fs.PathLike): string {
	const { projectRoot, allowedWriteRoots, onlyProjectIgnore, onlyGitPaths, onlyProjectInit } = currentWrite();
	const name = checked(path);
	const r = relative(projectRoot, name);
	const insideProject = !isAbsolute(r) && r !== ".." && !r.startsWith(`..${sep}`);
	const insideAllowedRoot =
		allowedWriteRoots?.some((root) => {
			if (typeof root !== "string" || !isAbsolute(root)) return false;
			const candidate = relative(root, name);
			return candidate === "" || (!isAbsolute(candidate) && candidate !== ".." && !candidate.startsWith(`..${sep}`));
		}) === true;
	if (!insideProject && !insideAllowedRoot) throw new Error("Write outside the active project");
	if (onlyGitPaths && !onlyGitPaths.has(name)) throw Error("Outside approved Git files");
	if (
		onlyProjectInit &&
		name !== onlyProjectInit.target &&
		name !== onlyProjectInit.staging &&
		!name.startsWith(onlyProjectInit.staging + sep)
	)
		throw Error("Outside approved project destination");
	if (onlyProjectIgnore && r !== ".gitignore" && !/^\.\.gitignore\.tmp-\d+-[a-f0-9]{12}$/.test(r))
		throw new Error("Only the approved project ignore block can change");
	if (!insideProject && (onlyGitPaths !== undefined || onlyProjectInit !== undefined || onlyProjectIgnore)) {
		throw new Error("Write outside the active project");
	}
	return name;
}
export const mkdirSync = (path: fs.PathLike, options?: fs.MakeDirectoryOptions) =>
	fs.mkdirSync(writable(path), options);
export const unlinkSync = (path: fs.PathLike) => fs.unlinkSync(writable(path));
export const rmSync = (path: fs.PathLike, options?: fs.RmOptions) => fs.rmSync(writable(path), options);
export const rmdirSync = (path: fs.PathLike) => fs.rmdirSync(writable(path));
export const renameSync = (src: fs.PathLike, dest: fs.PathLike) => fs.renameSync(writable(src), writable(dest));
// Linux renameat2 with RENAME_NOREPLACE. Both names share a pinned parent.
// Ordinary rename would silently replace an empty directory created after approval.
export function publishDirectorySync(src: string, dest: string) {
	const approved = currentWrite().onlyProjectInit;
	if (
		!approved ||
		approved.staging !== writable(src) ||
		approved.target !== writable(dest) ||
		dirname(src) !== dirname(dest) ||
		!lstatSync(src).isDirectory() ||
		existsSync(dest)
	)
		throw Error("Invalid project publication");
	const fd = openSync(dirname(src), "r");
	try {
		const result = spawnSync(
			"/usr/bin/python3",
			[
				"-I",
				"-B",
				"-S",
				"-c",
				"import ctypes,os,sys; libc=ctypes.CDLL(None); sys.exit(libc.renameat2(3,os.fsencode(sys.argv[1]),3,os.fsencode(sys.argv[2]),1)!=0)",
				basename(src),
				basename(dest),
			],
			{ cwd: "/", env: {}, stdio: ["ignore", "ignore", "ignore", fd], timeout: 2000 },
		);
		if (result.status !== 0) throw Error("Project destination unavailable");
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}
// Publish an already staged regular file without replacing an existing name.
export function publishNewSync(source: string, destination: string): void {
	const temporary = writable(source);
	const target = writable(destination);
	fs.linkSync(temporary, target);
	// Both names were checked before linking. The temporary inode now has
	// two links until this unlink, so the ordinary writable guard cannot recheck it.
	fs.unlinkSync(temporary);
}
export const copyFileSync = (src: fs.PathLike, dest: fs.PathLike) => fs.copyFileSync(checked(src), writable(dest));
export { fsyncSync, ftruncateSync, writeSync } from "node:fs";

// Acquire the cleanup capability while authority is live. Cancellation can
// revoke further writes without orphaning the lock of a still-running PID.
export function bindLockRelease(path: string, token: string) {
	const root = currentWrite().projectRoot;
	const name = writable(path);
	if (name !== resolve(root, "state/.workflow/lock.json")) throw new Error("Unexpected project lock path");
	const owned = fs.lstatSync(name, { bigint: true });
	return () => {
		const now = fs.lstatSync(checked(name), { bigint: true });
		if (!now.isFile() || now.dev !== owned.dev || now.ino !== owned.ino || now.size > 65536n) return;
		const record = JSON.parse(readFileSync(name, "utf8"));
		if (record?.token === token) fs.unlinkSync(name);
	};
}
