/**
 * Bubblewrap sandbox construction and direct execution (PLAN §5.2 / §6.4).
 *
 * - Fixed absolute `/usr/bin/bwrap` (no PATH lookup).
 * - Linux only; direct spawn with `shell: false` from a neutral host cwd.
 * - Host root is mounted read-only; workspace/additional roots/temp roots and
 *   one-time approved targets are rw binds; Secret masks are appended LAST.
 * - Workflow shells use a separate mount layout and network namespace. The
 *   general workspace shell retains its configured network access.
 * - Never falls back to a raw shell on probe/layout failure.
 */

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	accessSync,
	chmodSync,
	closeSync,
	existsSync,
	fchmodSync,
	constants as fsConstants,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import os, { constants as osConstants } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	canonicalize,
	isPseudoPath,
	isUnsafeWriteSystemPath,
	isWithin,
	isWithinAnyRoots,
	validateTmpDir,
} from "./paths.ts";
import { inspectPinnedTree } from "./project-boundary.ts";
import { existingSecretMaskEntries, isSecretAncestor, matchSecret } from "./secrets.ts";
import type { ExistingSecretMask, PreparedTarget, RequestTarget, SecretManifest } from "./types.ts";

export const BWRAP_PATH = "/usr/bin/bwrap";
export const BASH_PATH = "/bin/bash";
export const SAFE_DEFAULT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
export const DETACHED_SUPERVISOR_PATH = fileURLToPath(new URL("./detached-supervisor.mjs", import.meta.url));
export const DETACHED_HANDSHAKE_TIMEOUT_MS = 2000;
export const BACKGROUND_DETACHED_UNAVAILABLE = "BACKGROUND_DETACHED_UNAVAILABLE";

const SHELL_SYSTEM_ROOTS = ["/usr", "/bin", "/lib", "/lib64"] as const;

/** Check private host directories against the actual read-only shell mounts. */
export function isVisibleInShell(directory: string): boolean {
	const canonical = canonicalize(directory);
	return SHELL_SYSTEM_ROOTS.some((mount) => {
		const source = canonicalize(mount);
		return isWithin(source, canonical) || isWithin(canonical, source);
	});
}

export class SandboxUnavailableError extends Error {
	readonly code = "SANDBOX_UNAVAILABLE";
	constructor(message: string) {
		super(`[permission:SANDBOX_UNAVAILABLE] ${message}`);
		this.name = "SandboxUnavailableError";
	}
}

export class SandboxLayoutError extends Error {
	readonly code = "E_SANDBOX_LAYOUT";
	constructor(message: string) {
		super(`[permission:SANDBOX_LAYOUT] ${message}`);
		this.name = "SandboxLayoutError";
	}
}

export class DetachedUnavailableError extends Error {
	readonly code = BACKGROUND_DETACHED_UNAVAILABLE;
	constructor(reason: string) {
		super(`${BACKGROUND_DETACHED_UNAVAILABLE}: ${reason}`);
		this.name = "DetachedUnavailableError";
	}
}

function isExecutableFile(filePath: string): boolean {
	try {
		const st = statSync(filePath);
		if (!st.isFile()) return false;
		accessSync(filePath, fsConstants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** Fixed absolute `/usr/bin/bwrap`, validated as an executable regular file. */
export function findBwrap(): string | null {
	if (process.platform !== "linux") return null;
	return isExecutableFile(BWRAP_PATH) ? BWRAP_PATH : null;
}

export interface BwrapProbeResult {
	ok: boolean;
	message: string;
	path?: string;
	version?: string;
}

/**
 * Probe bwrap and `/bin/bash`; failure disables bash (no raw-shell fallback).
 * Optional paths exist for negative-control tests; production uses fixed defaults.
 */
export function probeBwrap(opts: { bwrapPath?: string; bashPath?: string } = {}): BwrapProbeResult {
	const bwrap = opts.bwrapPath ?? findBwrap();
	const bashPath = opts.bashPath ?? BASH_PATH;
	if (!bwrap || !isExecutableFile(bwrap)) {
		return {
			ok: false,
			message: `bwrap is not available at ${opts.bwrapPath ?? BWRAP_PATH} (Linux required)`,
		};
	}
	if (!isExecutableFile(bashPath)) {
		return { ok: false, message: `bash is not available at ${bashPath}` };
	}
	const versionResult = spawnSync(bwrap, ["--version"], { encoding: "utf8", timeout: 5000 });
	if (versionResult.error) {
		return { ok: false, message: `cannot run bwrap --version: ${versionResult.error.message}`, path: bwrap };
	}
	if (versionResult.status !== 0) {
		return {
			ok: false,
			message: `bwrap --version failed: ${(versionResult.stderr || "").trim().slice(0, 300) || "no stderr"}`,
			path: bwrap,
		};
	}
	const probe = spawnSync(bwrap, ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--", "/bin/true"], {
		encoding: "utf8",
		timeout: 8000,
	});
	if (probe.error) {
		return { ok: false, message: `bwrap probe failed to spawn: ${probe.error.message}`, path: bwrap };
	}
	if (probe.status !== 0) {
		const stderr = (probe.stderr || "").trim().slice(0, 400);
		return {
			ok: false,
			message: `bwrap probe failed (exit ${String(probe.status)}): ${stderr || "no stderr"}`,
			path: bwrap,
		};
	}
	return {
		ok: true,
		message: "ok",
		path: bwrap,
		version: (versionResult.stdout || versionResult.stderr || "").trim(),
	};
}

const THREAD_KEYS = [
	"OMP_NUM_THREADS",
	"OPENBLAS_NUM_THREADS",
	"MKL_NUM_THREADS",
	"NUMEXPR_NUM_THREADS",
	"BLIS_NUM_THREADS",
];
const PYTHON_FLAGS = ["PYTHONNOUSERSITE", "PYTHONDONTWRITEBYTECODE"];
const PREFIX_KEYS = ["VIRTUAL_ENV", "CONDA_PREFIX"];

/** Launcher uses inert names so host-side helpers never load a caller's Python modules. */
export function scienceCandidates(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const result: NodeJS.ProcessEnv = {};
	for (const key of [
		...THREAD_KEYS,
		...PYTHON_FLAGS,
		...PREFIX_KEYS,
		"PYTHONPATH",
		"MPLBACKEND",
		"PHYSGO_SCIENCE_BIN",
	]) {
		const value = env["PHYSGO_BASH_" + key] ?? env[key];
		if (value && value.length <= 16384) result[key] = value;
	}
	return result;
}

function scalarArgs(env: NodeJS.ProcessEnv, scratch: string): string[] {
	const args: string[] = [];
	for (const key of THREAD_KEYS) {
		const value = env[key];
		if (value && /^[1-9]\d{0,8}$/.test(value)) args.push("--setenv", key, value);
	}
	for (const key of PYTHON_FLAGS) if (env[key] === "1") args.push("--setenv", key, "1");
	if (env.MPLBACKEND?.toLowerCase() === "agg")
		args.push("--setenv", "MPLBACKEND", "Agg", "--setenv", "MPLCONFIGDIR", path.join(scratch, "matplotlib"));
	return args;
}

// Paths are code inputs. Accept only existing physical directories controlled by
// the caller or root, outside sandbox writes, private roots and secret masks.
function trustedDirectory(entry: string, manifest: SecretManifest, excluded: readonly string[]): boolean {
	if (!path.isAbsolute(entry) || entry === "/" || /[:\x00-\x1f]/.test(entry) || isPseudoPath(entry)) return false;
	if (
		entry !== path.resolve(entry) ||
		excluded.some((root) => isWithin(root, entry) || isWithin(entry, root)) ||
		matchSecret(entry, manifest) ||
		isSecretAncestor(entry, manifest)
	)
		return false;
	try {
		for (let dir = entry; dir !== "/"; dir = path.dirname(dir)) {
			const stat = lstatSync(dir);
			if (!stat.isDirectory() || (stat.uid !== 0 && stat.uid !== process.getuid?.())) return false;
			if (stat.mode & 0o022 && !(dir !== entry && stat.uid === 0 && stat.mode & 0o1000)) return false;
		}
		return true;
	} catch {
		return false;
	}
}

export function sanitizePathForBwrap(
	pathEnv: string | undefined,
	homeDir: string,
	manifest: SecretManifest,
	agentDir = path.join(homeDir, ".pi", "agent"),
	excluded: readonly string[] = [],
): string {
	const defaults = SAFE_DEFAULT_PATH.split(":");
	const entries = new Set<string>();
	for (const entry of [...(pathEnv ?? "").split(":"), ...defaults]) {
		if (
			defaults.includes(entry)
				? !matchSecret(entry, manifest)
				: trustedDirectory(entry, manifest, [agentDir, ...excluded])
		)
			entries.add(entry);
	}
	return [...entries].join(":");
}

export interface BuildBwrapArgsOptions {
	workspace: string;
	additionalRoots?: readonly string[];
	tempRoots?: readonly string[];
	approvedTargets?: readonly PreparedTarget[];
	secrets: SecretManifest;
	homeDir: string;
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	tmpdir?: string;
	command: string;
	/** Inspection only. No persistent writable mounts, including approvals. */
	readOnly?: boolean;
	/** Host roots hidden read-only/empty from the shell (installation, product data). */
	hiddenRoots?: readonly string[];
	/** Existing regular files that must stay read-only inside writable roots (hardlink protection). */
	readOnlyFiles?: readonly string[];
	/** HOME value inside the sandbox (defaults to homeDir). */
	sandboxHomeDir?: string;
	/** Accepted for API compatibility; the effective command cwd is workspace. */
	cwd?: string;
	bwrapPath?: string;
	bashPath?: string;
}

export interface BuildBwrapArgsResult {
	argv: string[];
	masked: string[];
	bound: string[];
	tmpdir: string;
	homeDir: string;
}

function requireDirectory(p: string, what: string): string {
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(p);
	} catch (error) {
		throw new SandboxLayoutError(`${what} does not exist: ${p} (${(error as Error).message})`);
	}
	if (!st.isDirectory()) throw new SandboxLayoutError(`${what} is not a directory: ${p}`);
	return canonicalize(p);
}

/**
 * Deterministic bwrap argv construction. No filesystem writes are performed
 * here; all bind sources are validated to exist first so bwrap cannot create
 * host mount-point side effects for missing targets.
 */
export function buildBwrapArgs(options: BuildBwrapArgsOptions): BuildBwrapArgsResult {
	const bwrap = options.bwrapPath ?? BWRAP_PATH;
	const bashPath = options.bashPath ?? BASH_PATH;
	const workspace = requireDirectory(options.workspace, "workspace");
	const homeDir = path.resolve(options.homeDir);
	const agentDir = path.resolve(options.agentDir ?? path.join(homeDir, ".pi", "agent"));
	const tmpCandidate = options.tmpdir ?? options.env?.TMPDIR ?? process.env.TMPDIR ?? os.tmpdir();
	const tmpCheck = validateTmpDir(tmpCandidate, { homeDir, agentDir, secrets: options.secrets });
	if (!tmpCheck.ok) throw new SandboxLayoutError(`TMPDIR rejected: ${tmpCheck.error}`);
	const tmpdir = requireDirectory(tmpCheck.tmpDir ?? tmpCandidate, "TMPDIR");

	const bound: string[] = [];
	const addRoot = (root: string, what: string, after?: string) => {
		const canonical = requireDirectory(root, what);
		if (bound.includes(canonical)) return;
		if (what === "workspace" || what === "additional root") {
			if (matchSecret(canonical, options.secrets) || isSecretAncestor(canonical, options.secrets)) {
				throw new SandboxLayoutError(`${what} overlaps a Secret path: ${canonical}`);
			}
		}
		if (after !== undefined) {
			const idx = bound.indexOf(after);
			if (idx >= 0) {
				bound.splice(idx + 1, 0, canonical);
				return;
			}
		}
		bound.push(canonical);
	};

	addRoot(workspace, "workspace");
	for (const root of options.additionalRoots ?? []) addRoot(root, "additional root");
	// Validate configured temp roots even though the shell always receives a private /tmp.
	for (const root of options.tempRoots ?? []) {
		const check = validateTmpDir(root, { homeDir, agentDir, secrets: options.secrets });
		if (!check.ok) throw new SandboxLayoutError(`temp root rejected: ${check.error}`);
	}

	const readableHardlinks = options.readOnlyFiles ?? [];
	const argv: string[] = [
		bwrap,
		"--ro-bind",
		"/",
		"/",
		"--dev",
		"/dev",
		"--unshare-pid",
		"--proc",
		"/proc",
		"--unshare-ipc",
		"--new-session",
		"--die-with-parent",
		// Private temporary directory for sandbox processes; host /tmp stays read-only.
		"--dir",
		"/dev/physgo-tmp",
		"--tmpfs",
		"/dev/physgo-tmp",
	];
	const bind = options.readOnly ? "--ro-bind" : "--bind";
	for (const root of bound) {
		argv.push(bind, root, root);
	}

	// One-time approved targets (must exist and have the right physical type).
	const approvedBound: string[] = [];
	for (const target of options.approvedTargets ?? []) {
		const canonical = canonicalize(path.resolve(target.path));
		if (canonical !== path.resolve(target.path)) {
			throw new SandboxLayoutError(`approved target changed after decision: ${target.path} -> ${canonical}`);
		}
		if (isWithinAnyRoots(bound, canonical)) continue;
		if (matchSecret(canonical, options.secrets)) {
			throw new SandboxLayoutError(`approved target is a Secret path: ${canonical}`);
		}
		let lst: ReturnType<typeof lstatSync>;
		try {
			lst = lstatSync(canonical);
		} catch {
			throw new SandboxLayoutError(`approved target does not exist: ${canonical}`);
		}
		if (lst.isSymbolicLink()) {
			throw new SandboxLayoutError(`approved target became a symlink: ${canonical}`);
		}
		if (target.kind === "directory") {
			if (!lst.isDirectory())
				throw new SandboxLayoutError(`approved directory target is no longer a directory: ${canonical}`);
			if (target.kind && (target as PreparedTarget).dev !== undefined) {
				const stNow = statSync(canonical);
				compareIdentity(stNow, target as PreparedTarget, `approved directory ${canonical}`);
			}
			if (
				canonical === "/" ||
				canonical === canonicalize(homeDir) ||
				canonical === canonicalize(agentDir) ||
				isUnsafeWriteSystemPath(canonical) ||
				isSecretAncestor(canonical, options.secrets) ||
				bound.some((root) => root !== canonical && isWithin(canonical, root))
			) {
				throw new SandboxLayoutError(`approved directory target is unsafe: ${canonical}`);
			}
		} else if (target.kind === "file" || target.kind === "new-file") {
			if (!lst.isFile())
				throw new SandboxLayoutError(`approved file target is no longer a regular file: ${canonical}`);
			if (lst.nlink > 1) throw new SandboxLayoutError(`approved file target has multiple hard links: ${canonical}`);
			if (target.kind && (target as PreparedTarget).dev !== undefined) {
				const stNow = statSync(canonical);
				compareIdentity(stNow, target as PreparedTarget, `approved file ${canonical}`);
			}
		} else {
			throw new SandboxLayoutError(`unsupported approved target kind: ${target.kind}`);
		}
		if (approvedBound.includes(canonical)) continue;
		approvedBound.push(canonical);
		argv.push(bind, canonical, canonical);
	}

	// Apply masks after all writable mounts, including approved external directories.
	for (const file of readableHardlinks) {
		const info = lstatSync(file);
		if (!info.isFile() || canonicalize(file) !== file)
			throw new SandboxLayoutError("Hardlink target changed during verification");
		if (info.nlink > 1) argv.push("--ro-bind", file, file);
	}

	// Hidden host roots are emptied/read-only.
	const hiddenCanonical: string[] = [];
	for (const root of options.hiddenRoots ?? []) {
		const resolved = path.resolve(root);
		if (bound.includes(canonicalize(resolved))) continue;
		let info: ReturnType<typeof statSync>;
		try {
			info = statSync(resolved);
		} catch {
			continue;
		}
		if (info.isDirectory()) {
			const canonical = canonicalize(resolved);
			hiddenCanonical.push(canonical);
			argv.push("--tmpfs", canonical, "--remount-ro", canonical);
		}
	}

	// Secret masks MUST be appended last so they override all rw binds.
	const masks: ExistingSecretMask[] = existingSecretMaskEntries(options.secrets);
	const masked: string[] = [];
	for (const mask of masks) {
		// Never point bwrap at a missing path (can create host mount points).
		let st: ReturnType<typeof statSync>;
		try {
			st = statSync(mask.path);
		} catch {
			continue;
		}
		const maskCanonical = canonicalize(mask.path);
		// A mask nested inside an already-hidden tmpfs root would make bwrap
		// fail to create a mount point under a read-only parent; the hidden
		// root already makes the path unreadable/unwritable.
		if (hiddenCanonical.some((root) => isWithin(root, maskCanonical))) continue;
		if (st.isDirectory()) {
			argv.push("--tmpfs", mask.path, "--remount-ro", mask.path);
		} else {
			const devNull = "/dev/null";
			if (!existsSync(devNull)) throw new SandboxLayoutError("/dev/null is missing");
			argv.push("--ro-bind", devNull, mask.path);
		}
		masked.push(mask.path);
	}

	// Cleared environment: only explicit non-secret values are passed.
	const env = options.env ?? process.env;
	const excluded = [agentDir, tmpdir, ...bound, ...approvedBound, ...(options.hiddenRoots ?? [])];
	const trusted = (entry: string) => trustedDirectory(entry, options.secrets, excluded);
	const bins: string[] = [];
	const science = scalarArgs(env, "/dev/physgo-tmp");
	for (const key of PREFIX_KEYS) {
		const prefix = env[key];
		if (prefix && trusted(prefix) && trusted(path.join(prefix, "bin"))) {
			science.push("--setenv", key, prefix);
			bins.push(path.join(prefix, "bin"));
		}
	}
	const sites = [...new Set(env.PYTHONPATH?.split(":").filter(trusted))];
	if (sites.length) science.push("--setenv", "PYTHONPATH", sites.join(":"));
	const safePath = sanitizePathForBwrap(
		[...bins, env.PHYSGO_SCIENCE_BIN, env.PATH].join(":"),
		homeDir,
		options.secrets,
		agentDir,
		excluded,
	);
	const sandboxHome = options.sandboxHomeDir ? path.resolve(options.sandboxHomeDir) : homeDir;
	argv.push("--clearenv", ...science);
	argv.push("--setenv", "PATH", safePath);
	argv.push("--setenv", "HOME", sandboxHome);
	argv.push("--setenv", "TMPDIR", "/dev/physgo-tmp");
	argv.push("--setenv", "LANG", "C.UTF-8");
	for (const key of ["LC_ALL", "TERM", "USER", "LOGNAME"]) {
		const value = env[key];
		if (typeof value === "string" && value.length > 0) {
			argv.push("--setenv", key, value);
		}
	}
	argv.push("--chdir", workspace);
	argv.push("--", bashPath, "--noprofile", "--norc", "-c", options.command);
	return { argv, masked, bound, tmpdir, homeDir };
}

export interface PrepareTargetsOptions {
	workspace: string;
	additionalRoots?: readonly string[];
	writableRoots?: readonly string[];
	homeDir: string;
	agentDir?: string;
	secrets: SecretManifest;
}

function compareIdentity(
	actual: { dev: number; ino: number; mode: number },
	expected: { dev?: number; ino?: number; mode?: number },
	what: string,
): void {
	if (expected.dev !== undefined && actual.dev !== expected.dev) {
		throw new SandboxLayoutError(`${what} dev changed since approval`);
	}
	if (expected.ino !== undefined && actual.ino !== expected.ino) {
		throw new SandboxLayoutError(`${what} inode changed since approval`);
	}
	if (expected.mode !== undefined && actual.mode !== expected.mode) {
		throw new SandboxLayoutError(`${what} mode changed since approval`);
	}
}

function isUnsafeApprovedDirectory(target: string, opts: PrepareTargetsOptions): string | undefined {
	const home = canonicalize(opts.homeDir);
	const agent = canonicalize(opts.agentDir ?? path.join(opts.homeDir, ".pi", "agent"));
	if (target === "/") return "filesystem root";
	if (target === home) return "HOME directory";
	if (target === agent) return "agentDir";
	if (isUnsafeWriteSystemPath(target)) return "system path";
	if (matchSecret(target, opts.secrets)) return "Secret path";
	if (isSecretAncestor(target, opts.secrets)) return "directory contains Secret paths";
	const roots = [opts.workspace, ...(opts.additionalRoots ?? []), ...(opts.writableRoots ?? [])];
	for (const root of roots) {
		if (root && root !== target && isWithin(target, root)) {
			return "ancestor of workspace/writable root";
		}
	}
	return undefined;
}

/**
 * Recheck approved targets before execution and prepare new-file placeholders
 * with O_CREAT|O_EXCL|O_NOFOLLOW via a verified parent dirfd.
 */
export function prepareApprovedTargets(
	targets: readonly RequestTarget[],
	opts: PrepareTargetsOptions,
): PreparedTarget[] {
	const prepared: PreparedTarget[] = [];
	const seen = new Set<string>();
	const writableRoots = opts.writableRoots ?? [opts.workspace, ...(opts.additionalRoots ?? [])];
	const placeholdersToCreate: Array<{
		canonical: string;
		parent: string;
		basename: string;
		target: RequestTarget;
	}> = [];

	for (const target of targets) {
		if (!target || typeof target.path !== "string" || !path.isAbsolute(target.path)) {
			throw new SandboxLayoutError("approved target path must be absolute");
		}
		const canonical = canonicalize(target.path);
		if (canonical !== path.resolve(target.path)) {
			throw new SandboxLayoutError(`approved target changed after decision: ${target.path} -> ${canonical}`);
		}
		if (seen.has(canonical)) continue;
		seen.add(canonical);
		if (isWithinAnyRoots(writableRoots, canonical)) {
			// Already writable via root bind; no extra bind needed.
			continue;
		}
		if (matchSecret(canonical, opts.secrets)) {
			throw new SandboxLayoutError(`approved target is a Secret path: ${canonical}`);
		}
		if (target.kind === "file") {
			let lst: ReturnType<typeof lstatSync>;
			try {
				lst = lstatSync(canonical);
			} catch {
				throw new SandboxLayoutError(`approved file no longer exists: ${canonical}`);
			}
			if (!lst.isFile() || lst.isSymbolicLink()) {
				throw new SandboxLayoutError(`approved file changed type or became a symlink: ${canonical}`);
			}
			if (lst.nlink > 1) {
				throw new SandboxLayoutError(`approved file has multiple hard links: ${canonical}`);
			}
			const st = statSync(canonical);
			compareIdentity(st, target, `approved file ${canonical}`);
			prepared.push({
				path: canonical,
				kind: "file",
				dev: st.dev,
				ino: st.ino,
				mode: st.mode,
			});
			continue;
		}
		if (target.kind === "directory") {
			let lst: ReturnType<typeof lstatSync>;
			try {
				lst = lstatSync(canonical);
			} catch {
				throw new SandboxLayoutError(`approved directory no longer exists: ${canonical}`);
			}
			if (!lst.isDirectory() || lst.isSymbolicLink()) {
				throw new SandboxLayoutError(`approved directory changed type or became a symlink: ${canonical}`);
			}
			const unsafe = isUnsafeApprovedDirectory(canonical, opts);
			if (unsafe) throw new SandboxLayoutError(`approved directory is unsafe (${unsafe}): ${canonical}`);
			const st = statSync(canonical);
			compareIdentity(st, target, `approved directory ${canonical}`);
			prepared.push({
				path: canonical,
				kind: "directory",
				dev: st.dev,
				ino: st.ino,
				mode: st.mode,
				recursive: true,
			});
			continue;
		}
		if (target.kind === "new-file") {
			const parent = path.dirname(canonical);
			let parentLst: ReturnType<typeof lstatSync>;
			try {
				parentLst = lstatSync(parent);
			} catch {
				throw new SandboxLayoutError(`approved new-file parent directory does not exist: ${parent}`);
			}
			if (!parentLst.isDirectory() || parentLst.isSymbolicLink()) {
				throw new SandboxLayoutError(`approved new-file parent is not a real directory: ${parent}`);
			}
			const pst = statSync(parent);
			compareIdentity(
				pst,
				{ dev: target.parentDev, ino: target.parentIno, mode: target.parentMode },
				`approved new-file parent ${parent}`,
			);
			if (matchSecret(parent, opts.secrets)) {
				throw new SandboxLayoutError(`approved new-file parent overlaps Secret path: ${parent}`);
			}
			if (isPseudoPath(parent)) throw new SandboxLayoutError(`approved new-file parent is pseudo path: ${parent}`);
			if (isUnsafeWriteSystemPath(canonical)) {
				throw new SandboxLayoutError(`approved new-file is an unsafe system target: ${canonical}`);
			}
			let alreadyExists = true;
			try {
				lstatSync(canonical);
			} catch {
				alreadyExists = false;
			}
			if (alreadyExists) {
				// Another target or a race created it; a new-file target must not exist.
				throw new SandboxLayoutError(`approved new-file target already exists: ${canonical}`);
			}
			placeholdersToCreate.push({
				canonical,
				parent,
				basename: path.basename(canonical),
				target,
			});
			continue;
		}
		throw new SandboxLayoutError(`unsupported approved target kind: ${String((target as RequestTarget).kind)}`);
	}

	// Create all placeholders only after every validation above succeeded.
	const created: string[] = [];
	for (const item of placeholdersToCreate) {
		let dirFd: number | undefined;
		let fd: number | undefined;
		try {
			dirFd = openSync(item.parent, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
			const viaProc = `/proc/self/fd/${dirFd}/${item.basename}`;
			fd = openSync(
				viaProc,
				fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
				0o600,
			);
			const fst = fstatSync(fd);
			try {
				fsyncSync(fd);
			} catch {
				// fsync is best-effort
			}
			prepared.push({
				path: item.canonical,
				kind: "new-file",
				dev: fst.dev,
				ino: fst.ino,
				mode: fst.mode,
				createdPlaceholder: true,
			});
			created.push(item.canonical);
		} catch (error) {
			// Cleanup placeholders created earlier in this failed preparation batch.
			for (const p of created) {
				try {
					unlinkSync(p);
				} catch {
					// ignore cleanup errors
				}
			}
			throw new SandboxLayoutError(
				`cannot create approved placeholder ${item.canonical}: ${(error as Error).message}`,
			);
		} finally {
			if (fd !== undefined) {
				try {
					closeSync(fd);
				} catch {
					// ignore
				}
			}
			if (dirFd !== undefined) {
				try {
					closeSync(dirFd);
				} catch {
					// ignore
				}
			}
		}
	}
	return prepared;
}

export interface WorkflowWriteRoot {
	/** Set only by the host for an ordinary isolated product workspace. */
	readonly wholeWorkspace?: true;
	readonly path: string;
	readonly dev: number;
	readonly ino: number;
}

/** Capture the identity of the host-selected workspace subdirectory. */
export function captureWorkflowWriteRoot(
	root: string,
	opts: { workspace: string; homeDir: string; agentDir: string; secrets: SecretManifest; wholeWorkspace?: boolean },
): WorkflowWriteRoot {
	const canonical = path.resolve(root);
	const agent = canonicalize(opts.agentDir);
	if (
		process.platform !== "linux" ||
		!path.isAbsolute(root) ||
		canonicalize(canonical) !== canonical ||
		(opts.wholeWorkspace ? canonical !== opts.workspace : canonical === opts.workspace) ||
		!isWithin(opts.workspace, canonical) ||
		isWithin(canonical, canonicalize(opts.homeDir)) ||
		isWithin(canonical, agent) ||
		isWithin(agent, canonical) ||
		isUnsafeWriteSystemPath(canonical) ||
		matchSecret(canonical, opts.secrets) ||
		isSecretAncestor(canonical, opts.secrets)
	) {
		throw new SandboxLayoutError("Workflow write root must be an independent real workspace subdirectory");
	}
	const info = lstatSync(canonical);
	if (!info.isDirectory()) throw new SandboxLayoutError("Workflow write root must be a directory");
	return {
		path: canonical,
		dev: info.dev,
		ino: info.ino,
		...(opts.wholeWorkspace ? { wholeWorkspace: true as const } : {}),
	};
}

export function verifyWorkflowWriteRoot(root: WorkflowWriteRoot): void {
	const info = lstatSync(root.path);
	if (!info.isDirectory() || canonicalize(root.path) !== root.path) {
		throw new SandboxLayoutError("Workflow write root is no longer a real directory");
	}
	compareIdentity(info, root, "Workflow write root");
}

/** Pin the authorized directory and refuse mounts inside its writable tree. */
export function openWorkflowWriteRoot(root: WorkflowWriteRoot, read = false): number {
	verifyWorkflowWriteRoot(root);
	const fd = openSync(root.path, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
	try {
		compareIdentity(fstatSync(fd), root, "Workflow write root");
		for (const line of readFileSync("/proc/self/mountinfo", "utf8").split("\n")) {
			const mountPoint = line
				.split(" ")[4]
				?.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(Number.parseInt(code, 8)));
			if (mountPoint && !(read && mountPoint === root.path) && isWithin(root.path, mountPoint)) {
				throw new SandboxLayoutError("Workflow write root contains a mounted filesystem");
			}
		}
		return fd;
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

async function verifyWorkflowShellFiles(rootFd: number, root: WorkflowWriteRoot, signal?: AbortSignal) {
	try {
		await inspectPinnedTree(rootFd, signal);
		verifyWorkflowWriteRoot(root);
	} catch (error) {
		if (signal?.aborted || error instanceof SandboxLayoutError) throw error;
		throw new SandboxLayoutError((error as Error).message);
	}
}

// Workflow shells have no host / mount. Pin only explicitly selected dependencies,
// never PATH or a workspace parent. The writable work fd stays at 3.
function workflowScience(options: SandboxRuntimeOptions, fds: number[]) {
	const env = options.env ?? {};
	const excluded = [
		options.workspace,
		options.agentDir ?? path.join(options.homeDir, ".pi", "agent"),
		...(options.hiddenRoots ?? []),
		...(options.additionalRoots ?? []),
		...(options.tmpdir ? [options.tmpdir] : []),
	];
	const selected = new Set<string>();
	const args = scalarArgs(env, "/tmp");
	function allow(entry: string) {
		if (
			!entry ||
			path.dirname(entry) === "/" ||
			/^\/(?:etc|var|root|run|sys|dev|proc|boot)(\/|$)/.test(entry) ||
			/^\/home\/[^/]+$/.test(entry) ||
			isWithin(entry, options.homeDir) ||
			!trustedDirectory(entry, options.secrets, excluded)
		)
			return false;
		if (!isWithin("/usr", entry)) selected.add(entry);
		return true;
	}
	const bins: string[] = [];
	for (const key of PREFIX_KEYS) {
		const prefix = env[key];
		if (!prefix) continue;
		const bin = path.join(prefix, "bin");
		if (!trustedDirectory(bin, options.secrets, excluded) || !allow(prefix))
			throw new SandboxLayoutError(
				key +
					" must select a trusted physical environment with bin outside workspace/private roots. Use a separate read-only environment or unset the prefix.",
			);
		args.push("--setenv", key, prefix);
		bins.push(bin);
	}
	const sites = [...new Set(env.PYTHONPATH?.split(":").filter(allow))];
	if (sites.length) args.push("--setenv", "PYTHONPATH", sites.join(":"));
	bins.push(...(env.PHYSGO_SCIENCE_BIN?.split(":").filter(allow) ?? []), "/usr/bin", "/bin");
	const mounts: string[] = [];
	// Debian linker names for BLAS/LAPACK point through /etc/alternatives.
	// Recreate only those links whose final destination is already in /usr.
	if (existsSync("/etc/alternatives"))
		for (const name of readdirSync("/etc/alternatives")) {
			if (!/^lib(?:lapack|blas)\.(?:a|so(?:\.\d+)?)-[\w-]+$/.test(name)) continue;
			const file = "/etc/alternatives/" + name;
			if (!existsSync(file)) continue;
			const target = realpathSync(file);
			if (isWithin("/usr/lib", target) && statSync(target).isFile()) mounts.push("--symlink", target, file);
		}
	for (const entry of selected) {
		if ([...selected].some((other) => other !== entry && isWithin(other, entry))) continue;
		if (fds.length >= 64)
			throw new SandboxLayoutError("Too many independent science mounts. Select one environment.");
		const fd = openSync(entry, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
		fds.push(fd);
		if (realpathSync("/proc/self/fd/" + fd) !== entry || !trustedDirectory(entry, options.secrets, excluded))
			throw new SandboxLayoutError("Science directory changed before mount.");
		mounts.push("--ro-bind-fd", String(3 + fds.length), entry);
	}
	return { args, mounts, path: [...new Set(bins)].join(":") };
}

function buildWorkflowBwrapArgs(
	bwrap: string,
	workspace: string,
	root: WorkflowWriteRoot,
	command: string,
	bashPath: string,
	science: ReturnType<typeof workflowScience>,
): string[] {
	return [
		bwrap,
		...SHELL_SYSTEM_ROOTS.flatMap((mount) => [mount === "/usr" ? "--ro-bind" : "--ro-bind-try", mount, mount]),
		"--dev",
		"/dev",
		"--unshare-net",
		"--unshare-pid",
		"--proc",
		"/proc",
		"--unshare-ipc",
		"--cap-drop",
		"ALL",
		"--new-session",
		"--die-with-parent",
		"--tmpfs",
		"/tmp",
		...science.mounts,
		"--dir",
		workspace,
		"--tmpfs",
		workspace,
		"--dir",
		root.path,
		"--remount-ro",
		workspace,
		"--remount-ro",
		"/",
		"--bind-fd",
		"3",
		root.path,
		"--clearenv",
		...science.args,
		"--setenv",
		"PATH",
		science.path,
		"--setenv",
		"HOME",
		"/tmp",
		"--setenv",
		"TMPDIR",
		"/tmp",
		"--setenv",
		"LANG",
		"C.UTF-8",
		"--chdir",
		workspace,
		"--",
		bashPath,
		"--noprofile",
		"--norc",
		"-c",
		command,
	];
}

export interface SandboxRuntimeOptions {
	workspace: string;
	additionalRoots?: readonly string[];
	tempRoots?: readonly string[];
	secrets: SecretManifest;
	homeDir: string;
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	tmpdir?: string;
	bwrapPath?: string;
	bashPath?: string;
	hiddenRoots?: readonly string[];
	readOnlyFiles?: readonly string[];
	sandboxHomeDir?: string;
}

export interface RunBashOptions extends SandboxRuntimeOptions {
	/** The only persistent writable mount for a Workflow shell. */
	workflowWriteRoot?: WorkflowWriteRoot;
	approvedTargets?: readonly PreparedTarget[];
	onData?: (data: Buffer) => void;
	onSpawn?: (pid: number) => void;
	signal?: AbortSignal;
	timeoutMs?: number;
	timeoutSeconds?: number;
}

// Purely a fast path to *remove* write access. No command text can grant a writable bind.
// Accept literal inspection pipelines and lists. Scripts and redirections still
// get normal checks. Even a false positive can only remove write access.
const simpleInspection =
	/^(?:pwd|ls|cat|head|tail|wc|grep|stat|du|df|file|readlink|realpath|sha256sum|md5sum|date|uname|whoami|rg)(?:[ \t](?:[\p{L}\p{N} \t.,_:/~@=+*-]|'[^'\n]*'|"[^"\x60$\n]*")*)?$/u;
const findInspection =
	/^find(?:\s+(?:[\p{L}\p{N}._/]+|-(?:type|name|iname|path|maxdepth|mindepth|print|size|mtime|newer)|'[^'\n]*'|"[^"\x60$\n]*"))+$/u;
function inspectionOnly(command: string) {
	return command
		.trim()
		.split(/&&|\|\||[|;\n]/)
		.every((part) => simpleInspection.test(part.trim()) || findInspection.test(part.trim()));
}

/** Walk each writable subtree once. Stream NUL records, bounding the actual
 * mount arguments rather than the size of a single find output buffer. */
async function scanWritableHardlinks(directories: readonly string[], signal?: AbortSignal) {
	signal?.throwIfAborted();
	const roots = directories.map((dir) => requireDirectory(dir, "writable root"));
	const identities = roots.map((root) => lstatSync(root));
	const unique = [...new Set(roots)];
	const outer = unique.filter((dir) => !unique.some((other) => dir !== other && isWithin(other, dir)));
	const readOnlyFiles = new Set<string>();
	const child = spawn("/usr/bin/find", ["-P", ...outer, "-type", "f", "-links", "+1", "-print0"], {
		cwd: "/",
		env: { LC_ALL: "C" },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let failure: string | undefined;
	const closed = new Promise<number | null>((resolve) => {
		child.once("error", () => {
			failure = "GNU find is unavailable";
		});
		child.once("close", resolve);
	});
	const abort = () => {
		child.kill("SIGKILL");
	};
	signal?.addEventListener("abort", abort, { once: true });
	const timer = setTimeout(() => {
		failure = "writable directory scan timed out (10 s)";
		abort();
	}, 10_000);
	child.stderr.resume();
	try {
		const decoder = new TextDecoder("utf-8", { fatal: true });
		let partial = "",
			bytes = 0;
		for await (const chunk of child.stdout) {
			const paths = (partial + decoder.decode(chunk, { stream: true })).split("\0");
			partial = paths.pop()!;
			for (const file of paths) {
				// bwrap gets --ro-bind PATH PATH; reserve headroom for env and command
				// within the normal Linux exec argument budget.
				bytes += 2 * Buffer.byteLength(file) + 36;
				if (bytes > 1024 * 1024)
					throw new SandboxLayoutError(
						"Shared-file mount arguments exceed 1 MiB. Use a read-only inspection or a narrower writable directory.",
					);
				readOnlyFiles.add(file);
			}
		}
		const code = await closed;
		signal?.throwIfAborted();
		if (failure || code !== 0)
			throw new SandboxLayoutError(
				"Cannot verify hard links: " + (failure ?? "GNU find failed; check directory access or concurrent changes"),
			);
		if (partial || decoder.decode()) throw new SandboxLayoutError("Incomplete hard link path from GNU find");
	} catch (error) {
		signal?.throwIfAborted();
		if (error instanceof SandboxLayoutError) throw error;
		throw new SandboxLayoutError("Cannot read hard link paths from GNU find; check directory access and UTF-8 names");
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", abort);
		if (child.exitCode === null && child.signalCode === null) abort();
		await closed;
	}
	for (const [index, root] of roots.entries()) {
		if (canonicalize(directories[index]) !== root)
			throw new SandboxLayoutError("Writable root changed during verification");
		compareIdentity(lstatSync(root), identities[index], "Writable root");
	}
	return readOnlyFiles;
}

function killGroup(pid: number | undefined, child?: ReturnType<typeof spawn>): void {
	if (pid !== undefined) {
		try {
			process.kill(-pid, "SIGKILL");
			return;
		} catch {
			// fallback below
		}
	}
	try {
		child?.kill("SIGKILL");
	} catch {
		// already dead
	}
}

interface PreparedBwrapInvocation {
	argv: string[];
	rootFd?: number;
	scienceFds?: number[];
}

/**
 * Validate the cwd/workflow root and construct the bwrap invocation shared by
 * foreground and detached execution. The caller owns and must close `rootFd`.
 */
async function prepareBwrapInvocation(
	command: string,
	cwd: string,
	options: SandboxRuntimeOptions & {
		workflowWriteRoot?: WorkflowWriteRoot;
		approvedTargets?: readonly PreparedTarget[];
		signal?: AbortSignal;
	},
	bwrap: string,
	bashPath: string,
): Promise<PreparedBwrapInvocation> {
	if (canonicalize(cwd) !== canonicalize(options.workspace)) {
		throw new SandboxLayoutError(`bash cwd (${cwd}) does not match validated workspace (${options.workspace})`);
	}
	const workflowRoot = options.workflowWriteRoot;
	if (workflowRoot) {
		if (
			(workflowRoot.wholeWorkspace
				? workflowRoot.path !== options.workspace
				: workflowRoot.path === options.workspace) ||
			!isWithin(options.workspace, workflowRoot.path)
		) {
			throw new SandboxLayoutError("Workflow write root must be a workspace subdirectory");
		}
		const rootFd = openWorkflowWriteRoot(workflowRoot);
		const scienceFds: number[] = [];
		try {
			await verifyWorkflowShellFiles(rootFd, workflowRoot, options.signal);
			options.signal?.throwIfAborted();
			const argv = buildWorkflowBwrapArgs(
				bwrap,
				options.workspace,
				workflowRoot,
				command,
				bashPath,
				workflowScience(options, scienceFds),
			);
			return { argv, rootFd, scienceFds };
		} catch (error) {
			closeSync(rootFd);
			for (const fd of scienceFds) closeSync(fd);
			throw error;
		}
	}
	const readOnly = !options.approvedTargets?.length && inspectionOnly(command);
	const hardlinks = readOnly
		? undefined
		: await scanWritableHardlinks(
				[
					options.workspace,
					...(options.additionalRoots ?? []),
					...(options.approvedTargets ?? [])
						.filter((target) => target.kind === "directory")
						.map((target) => target.path),
				],
				options.signal,
			);
	const argv = buildBwrapArgs({
		workspace: options.workspace,
		additionalRoots: options.additionalRoots,
		tempRoots: options.tempRoots,
		approvedTargets: options.approvedTargets,
		secrets: options.secrets,
		homeDir: options.homeDir,
		agentDir: options.agentDir,
		env: options.env,
		tmpdir: options.tmpdir,
		command,
		bwrapPath: bwrap,
		bashPath,
		...(options.hiddenRoots === undefined ? {} : { hiddenRoots: options.hiddenRoots }),
		readOnly,
		readOnlyFiles: [...(options.readOnlyFiles ?? []), ...(hardlinks ?? [])],
		...(options.sandboxHomeDir === undefined ? {} : { sandboxHomeDir: options.sandboxHomeDir }),
	}).argv;
	return { argv };
}

/** Run bash only inside bwrap. Never falls back to a host shell. */
export async function runBashSandboxed(
	command: string,
	cwd: string,
	options: RunBashOptions,
): Promise<{ exitCode: number | null }> {
	const bwrap = options.bwrapPath ?? findBwrap();
	if (!bwrap || !isExecutableFile(bwrap)) {
		throw new SandboxUnavailableError(`bwrap is not available at ${options.bwrapPath ?? BWRAP_PATH}`);
	}
	const bashPath = options.bashPath ?? BASH_PATH;
	if (!isExecutableFile(bashPath)) {
		throw new SandboxUnavailableError(`bash is not available at ${bashPath}`);
	}
	if (options.signal?.aborted) throw new Error("aborted");

	const workflowRoot = options.workflowWriteRoot;
	const { argv, rootFd, scienceFds = [] } = await prepareBwrapInvocation(command, cwd, options, bwrap, bashPath);

	const timeoutMs =
		options.timeoutMs !== undefined
			? options.timeoutMs
			: options.timeoutSeconds !== undefined
				? options.timeoutSeconds * 1000
				: undefined;
	const timeoutLabel =
		options.timeoutSeconds !== undefined
			? options.timeoutSeconds
			: timeoutMs !== undefined
				? timeoutMs / 1000
				: undefined;

	return new Promise((resolve, reject) => {
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(argv[0], argv.slice(1), {
				shell: false,
				cwd: "/",
				env: { PATH: SAFE_DEFAULT_PATH, LANG: "C.UTF-8" },
				detached: true,
				stdio:
					rootFd === undefined ? ["ignore", "pipe", "pipe"] : ["ignore", "pipe", "pipe", rootFd, ...scienceFds],
				windowsHide: true,
			});
		} catch (error) {
			reject(new SandboxUnavailableError(`failed to spawn bwrap: ${(error as Error).message}`));
			return;
		} finally {
			if (rootFd !== undefined) closeSync(rootFd);
			for (const fd of scienceFds) closeSync(fd);
		}
		if (typeof child.pid === "number" && Number.isSafeInteger(child.pid) && child.pid > 0) {
			try {
				options.onSpawn?.(child.pid);
			} catch {
				// Host observation is best-effort.
			}
		}
		let settled = false;
		let timedOut = false;
		let aborted = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const cleanup = () => {
			if (timer) clearTimeout(timer);
			if (options.signal) options.signal.removeEventListener("abort", onAbort);
		};
		const onAbort = () => {
			aborted = true;
			killGroup(child.pid, child);
		};
		const fail = (err: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(err);
		};
		child.stdout?.on("data", (chunk: Buffer) => options.onData?.(chunk));
		child.stderr?.on("data", (chunk: Buffer) => options.onData?.(chunk));
		child.once("error", (error) => {
			fail(new SandboxUnavailableError(`bwrap spawn error: ${error.message}`));
		});
		if (timeoutMs !== undefined) {
			timer = setTimeout(() => {
				timedOut = true;
				killGroup(child.pid, child);
			}, timeoutMs);
		}
		if (options.signal) {
			if (options.signal.aborted) onAbort();
			else options.signal.addEventListener("abort", onAbort, { once: true });
		}
		child.once("close", (code, signal) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (aborted) {
				reject(new Error("aborted"));
				return;
			}
			if (timedOut) {
				reject(new Error(`timeout:${timeoutLabel ?? ""}`));
				return;
			}
			if (workflowRoot) {
				try {
					verifyWorkflowWriteRoot(workflowRoot);
				} catch (error) {
					reject(error);
					return;
				}
			}
			if (signal) {
				const num = (osConstants.signals as Record<string, number>)[signal] ?? 0;
				resolve({ exitCode: 128 + num });
				return;
			}
			resolve({ exitCode: code });
		});
	});
}

export interface DetachedExecutionOptions {
	bwrapPath?: string;
	bashPath?: string;
	nodePath?: string;
	supervisorPath?: string;
	handshakeTimeoutMs?: number;
	probeBwrap?: typeof probeBwrap;
	createTaskId?: () => string;
}

export interface DetachedInfo {
	readonly taskId: string;
	readonly pid: number;
	readonly processStartTime?: string;
	readonly logPath: string;
	readonly resultPath: string;
	readonly startedAt: number;
	readonly status: "running";
}

export interface DetachedTaskPaths {
	readonly taskId: string;
	readonly jobsDir: string;
	readonly logPath: string;
	readonly resultPath: string;
	readonly specPath: string;
}

export interface RunBashDetachedOptions extends SandboxRuntimeOptions {
	/** The only persistent writable mount for a Workflow shell. */
	workflowWriteRoot?: WorkflowWriteRoot;
	approvedTargets?: readonly PreparedTarget[];
	signal?: AbortSignal;
	nodePath?: string;
	supervisorPath?: string;
	handshakeTimeoutMs?: number;
	probeBwrap?: typeof probeBwrap;
	createTaskId?: () => string;
}

const DETACHED_TASK_ID_PATTERN = /^det-[0-9a-f]{16,64}$/;
const DETACHED_JOBS_SUBDIR = ["physgo", "background", "jobs"] as const;
const MAX_DETACHED_SPEC_BYTES = 1024 * 1024;

function unlinkBestEffort(file: string): void {
	try {
		unlinkSync(file);
	} catch {
		// best effort cleanup
	}
}

function assertSafeJobsDir(jobsDir: string): void {
	const info = lstatSync(jobsDir);
	if (info.isSymbolicLink() || !info.isDirectory()) {
		throw new DetachedUnavailableError(`managed detached jobs directory is not a real directory: ${jobsDir}`);
	}
	if ((info.mode & 0o777) !== 0o700) {
		throw new DetachedUnavailableError(`managed detached jobs directory must be 0700: ${jobsDir}`);
	}
}

/** Create and secure `<agentDir>/physgo/background/jobs/` with per-segment symlink rejection. */
export function ensureDetachedJobsDir(agentDir: string): string {
	if (typeof agentDir !== "string" || agentDir.length === 0 || agentDir.includes("\0") || !path.isAbsolute(agentDir)) {
		throw new DetachedUnavailableError("detached execution requires an explicit absolute agentDir");
	}
	const normalized = path.resolve(agentDir);
	if (normalized !== agentDir) {
		throw new DetachedUnavailableError("detached agentDir must be normalized without traversal");
	}
	let rootInfo: ReturnType<typeof lstatSync>;
	try {
		rootInfo = lstatSync(agentDir);
	} catch (error) {
		throw new DetachedUnavailableError(`agentDir is unavailable: ${(error as Error).message}`);
	}
	if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
		throw new DetachedUnavailableError("agentDir must be a real directory (symlinks are rejected)");
	}
	let current = agentDir;
	for (const segment of DETACHED_JOBS_SUBDIR) {
		current = path.join(current, segment);
		let info = lstatSync(current, { throwIfNoEntry: false });
		if (info === undefined) {
			try {
				mkdirSync(current, { mode: 0o700 });
			} catch (error) {
				throw new DetachedUnavailableError(
					`cannot create managed detached jobs directory ${current}: ${(error as Error).message}`,
				);
			}
			info = lstatSync(current);
		}
		if (info.isSymbolicLink() || !info.isDirectory()) {
			throw new DetachedUnavailableError(
				`managed detached jobs path segment is not a real directory (symlinks are rejected): ${current}`,
			);
		}
		try {
			chmodSync(current, 0o700);
		} catch (error) {
			throw new DetachedUnavailableError(
				`cannot secure managed detached jobs directory ${current}: ${(error as Error).message}`,
			);
		}
	}
	assertSafeJobsDir(current);
	return current;
}

/** Validate task id and resolve stable managed log/result/spec paths without symlinks or traversal. */
export function resolveDetachedTaskPaths(agentDir: string, taskId: string): DetachedTaskPaths {
	if (typeof taskId !== "string" || !DETACHED_TASK_ID_PATTERN.test(taskId)) {
		throw new DetachedUnavailableError("invalid detached task id");
	}
	const jobsDir = ensureDetachedJobsDir(agentDir);
	const logPath = path.join(jobsDir, `${taskId}.log`);
	const resultPath = path.join(jobsDir, `${taskId}.result.json`);
	const specPath = path.join(jobsDir, `${taskId}.spec.json`);
	for (const [label, file] of [
		["log", logPath],
		["result", resultPath],
		["spec", specPath],
	] as const) {
		if (
			!isWithin(jobsDir, file) ||
			path.dirname(file) !== jobsDir ||
			path.resolve(file) !== file ||
			path.dirname(file) !== path.dirname(specPath)
		) {
			throw new DetachedUnavailableError(`detached ${label} path escapes the managed jobs directory`);
		}
		const existing = lstatSync(file, { throwIfNoEntry: false });
		if (existing) {
			if (existing.isSymbolicLink()) {
				throw new DetachedUnavailableError(`refusing symlink detached ${label} path: ${file}`);
			}
			throw new DetachedUnavailableError(`detached ${label} path already exists: ${file}`);
		}
	}
	return { taskId, jobsDir, logPath, resultPath, specPath };
}

function writeDetachedSpec(paths: DetachedTaskPaths, spec: unknown): void {
	const content = JSON.stringify(spec);
	if (Buffer.byteLength(content, "utf8") > MAX_DETACHED_SPEC_BYTES) {
		throw new DetachedUnavailableError("detached spec exceeds the size limit");
	}
	const temp = path.join(paths.jobsDir, `.${paths.taskId}.spec.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
	let fd: number | undefined;
	try {
		fd = openSync(
			temp,
			fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
			0o600,
		);
		fchmodSync(fd, 0o600);
		writeFileSync(fd, content, "utf8");
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		const existing = lstatSync(paths.specPath, { throwIfNoEntry: false });
		if (existing) {
			throw new DetachedUnavailableError(
				existing.isSymbolicLink()
					? `refusing symlink detached spec path: ${paths.specPath}`
					: `detached spec path already exists: ${paths.specPath}`,
			);
		}
		// link() publishes the already-written 0600 file without clobbering an existing entry.
		linkSync(temp, paths.specPath);
	} catch (error) {
		if (error instanceof DetachedUnavailableError) throw error;
		throw new DetachedUnavailableError(`cannot write detached spec: ${(error as Error).message}`);
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// ignore
			}
		}
		unlinkBestEffort(temp);
	}
}

function cleanupDetachedFiles(paths: DetachedTaskPaths | undefined): void {
	if (!paths) return;
	unlinkBestEffort(paths.specPath);
	unlinkBestEffort(paths.logPath);
	unlinkBestEffort(paths.resultPath);
}

function killSupervisorGroup(child: ChildProcess | undefined): void {
	if (!child) return;
	if (child.exitCode !== null || child.signalCode !== null) return;
	if (typeof child.pid === "number") {
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch {
			// fall through to child.kill
		}
	}
	try {
		child.kill("SIGKILL");
	} catch {
		// already dead
	}
}

async function terminateDetachedSupervisor(child: ChildProcess): Promise<void> {
	// Give a freshly spawned detached bwrap a moment to install --die-with-parent
	// before the supervisor dies; then forward SIGTERM through the supervisor
	// group (the real supervisor forwards it to the bwrap process group) and
	// finally SIGKILL the supervisor.
	await new Promise((resolve) => setTimeout(resolve, 80));
	if (typeof child.pid === "number") {
		try {
			process.kill(-child.pid, "SIGTERM");
		} catch {
			try {
				child.kill("SIGTERM");
			} catch {
				// already gone
			}
		}
	}
	await new Promise((resolve) => setTimeout(resolve, 40));
	killSupervisorGroup(child);
}

interface SupervisorHandshake {
	pid: number;
	processStartTime?: string;
	startedAt: number;
}

function awaitSupervisorHandshake(
	child: ChildProcess,
	signal: AbortSignal | undefined,
	timeoutMs: number,
	startedAtFallback: number,
): Promise<SupervisorHandshake> {
	return new Promise((resolve, reject) => {
		let settled = false;
		const timer = setTimeout(() => {
			fail(new DetachedUnavailableError(`detached supervisor handshake timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		const cleanup = () => {
			clearTimeout(timer);
			if (signal) signal.removeEventListener("abort", onAbort);
			child.removeListener("message", onMessage);
			child.removeListener("error", onError);
			child.removeListener("exit", onExit);
		};
		const finish = (action: () => void) => {
			if (settled) return;
			settled = true;
			cleanup();
			child.on("error", () => {
				// Late IPC/spawn errors after handshake settlement are non-fatal.
			});
			try {
				child.disconnect();
			} catch {
				// channel already closed
			}
			try {
				child.unref();
			} catch {
				// ignore
			}
			action();
		};
		const fail = (error: Error) => finish(() => reject(error));
		const onAbort = () => fail(new Error("aborted"));
		const onMessage = (message: unknown) => {
			if (!message || typeof message !== "object" || Array.isArray(message)) {
				fail(new DetachedUnavailableError("detached supervisor returned an invalid handshake"));
				return;
			}
			const record = message as Record<string, unknown>;
			if (record.type === "failed") {
				const reason = typeof record.reason === "string" && record.reason.length > 0 ? record.reason : "unknown";
				fail(new DetachedUnavailableError(`detached supervisor failed to start: ${reason}`));
				return;
			}
			if (
				record.type !== "started" ||
				typeof record.pid !== "number" ||
				!Number.isSafeInteger(record.pid) ||
				record.pid <= 0
			) {
				fail(new DetachedUnavailableError("detached supervisor returned an invalid handshake"));
				return;
			}
			const processStartTime =
				typeof record.processStartTime === "string" && record.processStartTime.length > 0
					? record.processStartTime
					: undefined;
			const startedAt =
				typeof record.startedAt === "number" && Number.isFinite(record.startedAt)
					? record.startedAt
					: startedAtFallback;
			finish(() =>
				resolve({
					pid: record.pid as number,
					...(processStartTime === undefined ? {} : { processStartTime }),
					startedAt,
				}),
			);
		};
		const onError = (error: Error) => {
			fail(new DetachedUnavailableError(`detached supervisor failed to spawn: ${error.message}`));
		};
		const onExit = (code: number | null, exitSignal: NodeJS.Signals | null) => {
			fail(
				new DetachedUnavailableError(
					`detached supervisor exited before handshake (code ${String(code)}, signal ${String(exitSignal)})`,
				),
			);
		};
		child.on("message", onMessage);
		child.once("error", onError);
		child.once("exit", onExit);
		if (signal) {
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
		}
	});
}

function isReadableRegularFile(filePath: string): boolean {
	try {
		const info = lstatSync(filePath);
		if (info.isSymbolicLink() || !info.isFile()) return false;
		accessSync(filePath, fsConstants.R_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * Launch a local long computation in bwrap under an independent detached
 * supervisor. Capability failures throw DetachedUnavailableError and leave no
 * running supervisor; there is no host-shell or background fallback.
 */
export async function runBashDetached(
	command: string,
	cwd: string,
	options: RunBashDetachedOptions,
): Promise<DetachedInfo> {
	if (process.platform !== "linux") {
		throw new DetachedUnavailableError("detached execution requires Linux with bwrap");
	}
	if (options.signal?.aborted) throw new Error("aborted");
	const bwrap = options.bwrapPath ?? findBwrap();
	if (!bwrap || !isExecutableFile(bwrap)) {
		throw new DetachedUnavailableError(`bwrap is not available at ${options.bwrapPath ?? BWRAP_PATH}`);
	}
	const bashPath = options.bashPath ?? BASH_PATH;
	if (!isExecutableFile(bashPath)) {
		throw new DetachedUnavailableError(`bash is not available at ${bashPath}`);
	}
	const nodePath = options.nodePath ?? process.execPath;
	if (!isExecutableFile(nodePath)) {
		throw new DetachedUnavailableError(`node is not executable for the detached supervisor: ${nodePath}`);
	}
	const supervisorPath = options.supervisorPath ?? DETACHED_SUPERVISOR_PATH;
	if (!isReadableRegularFile(supervisorPath)) {
		throw new DetachedUnavailableError(`detached supervisor is not available at ${supervisorPath}`);
	}
	if (typeof options.agentDir !== "string" || options.agentDir.length === 0) {
		throw new DetachedUnavailableError("detached execution requires permission.snapshot.agentDir");
	}
	const probe = (options.probeBwrap ?? probeBwrap)({ bwrapPath: bwrap, bashPath });
	if (!probe.ok) {
		throw new DetachedUnavailableError(`sandbox capability probe failed: ${probe.message}`);
	}
	const timeoutMs =
		options.handshakeTimeoutMs !== undefined &&
		Number.isFinite(options.handshakeTimeoutMs) &&
		options.handshakeTimeoutMs > 0
			? Math.floor(options.handshakeTimeoutMs)
			: DETACHED_HANDSHAKE_TIMEOUT_MS;
	const prepared = await prepareBwrapInvocation(command, cwd, options, bwrap, bashPath);
	const rootFd = prepared.rootFd;
	const scienceFds = prepared.scienceFds ?? [];
	let rootFdOpen = rootFd !== undefined;
	const closeRootFd = () => {
		if (rootFd === undefined || !rootFdOpen) return;
		rootFdOpen = false;
		for (const fd of scienceFds) closeSync(fd);
		try {
			closeSync(rootFd);
		} catch {
			// ignore
		}
	};
	let paths: DetachedTaskPaths | undefined;
	let child: ChildProcess | undefined;
	const startedAt = Date.now();
	try {
		const taskId = options.createTaskId ? options.createTaskId() : `det-${randomBytes(16).toString("hex")}`;
		paths = resolveDetachedTaskPaths(options.agentDir, taskId);
		const spec = {
			version: 1,
			taskId: paths.taskId,
			argv: prepared.argv,
			logPath: paths.logPath,
			resultPath: paths.resultPath,
			startedAt,
			...(rootFd === undefined ? {} : { inheritRootFd: true, scienceCount: scienceFds.length }),
		};
		writeDetachedSpec(paths, spec);
		const stdio: Array<"ignore" | "ipc" | number> =
			rootFd === undefined
				? ["ignore", "ignore", "ignore", "ipc"]
				: ["ignore", "ignore", "ignore", rootFd, ...scienceFds, "ipc"];
		try {
			child = spawn(nodePath, [supervisorPath, paths.specPath], {
				shell: false,
				cwd: "/",
				env: { PATH: SAFE_DEFAULT_PATH, LANG: "C.UTF-8" },
				detached: true,
				stdio,
				windowsHide: true,
			});
		} catch (error) {
			throw new DetachedUnavailableError(`cannot spawn detached supervisor: ${(error as Error).message}`);
		}
		// The supervisor inherited rootFd as fd 3; the parent closes its copy.
		closeRootFd();
		const handshake = await awaitSupervisorHandshake(child, options.signal, timeoutMs, startedAt);
		return {
			taskId: paths.taskId,
			pid: handshake.pid,
			...(handshake.processStartTime === undefined ? {} : { processStartTime: handshake.processStartTime }),
			logPath: paths.logPath,
			resultPath: paths.resultPath,
			startedAt: handshake.startedAt,
			status: "running",
		};
	} catch (error) {
		closeRootFd();
		if (child) {
			await terminateDetachedSupervisor(child);
			try {
				child.disconnect();
			} catch {
				// ignore
			}
			try {
				child.unref();
			} catch {
				// ignore
			}
		}
		cleanupDetachedFiles(paths);
		if (error instanceof DetachedUnavailableError) throw error;
		if (error instanceof Error && error.message === "aborted") throw error;
		throw new DetachedUnavailableError(error instanceof Error ? error.message : String(error));
	} finally {
		closeRootFd();
	}
}

export interface BashOperationsLike {
	exec: (
		command: string,
		cwd: string,
		options: {
			onData: (data: Buffer) => void;
			signal?: AbortSignal;
			timeout?: number;
			env?: NodeJS.ProcessEnv;
		},
	) => Promise<{ exitCode: number | null }>;
}

/** Build BashOperations for Pi's createBashToolDefinition (no host shell). */
export function sandboxExecOperations(
	approvedTargets: readonly PreparedTarget[],
	runtime: SandboxRuntimeOptions,
): BashOperationsLike {
	return {
		exec: async (command, cwd, execOptions) => {
			return runBashSandboxed(command, cwd, {
				...runtime,
				approvedTargets,
				onData: execOptions.onData,
				signal: execOptions.signal,
				timeoutSeconds: execOptions.timeout,
				// Intentionally ignore execOptions.env: the sandbox environment is
				// constructed only from runtime + safe variables.
			});
		},
	};
}

export interface TempRootSecretRisk {
	risky: boolean;
	entries: Array<{ path: string; label: string }>;
}

/**
 * Diagnostic (PLAN §5.2 #5): a missing Secret inside a temp writable root could
 * be created without a mount point to mask. If HOME lives under /tmp or
 * TMPDIR, refuse bash rather than silently leaving a gap.
 */
export function checkTempRootSecretRisk(manifest: SecretManifest, tempRoots: readonly string[]): TempRootSecretRisk {
	const riskyEntries: Array<{ path: string; label: string }> = [];
	const roots = tempRoots.map((r) => canonicalize(r));
	for (const entry of manifest.entries) {
		const canonical = canonicalize(entry.path);
		const inTemp = roots.some((root) => isWithin(root, canonical) || isWithin(root, entry.path));
		if (!inTemp) continue;
		let exists = false;
		try {
			statSync(entry.path);
			exists = true;
		} catch {
			exists = false;
		}
		if (!exists) riskyEntries.push({ path: entry.path, label: entry.label });
	}
	return { risky: riskyEntries.length > 0, entries: riskyEntries };
}
