/**
 * Path normalization, canonicalization, containment, and writable-root helpers.
 *
 * Adapted from:
 * - @gotgenes/pi-permission-system@56.0.0 src/path/canonicalize-path.ts,
 *   src/path/expand-home.ts, src/path/path-containment.ts,
 *   src/path/path-normalizer.ts (see ATTRIBUTION.md)
 * - pi-permission-modes@2.7.2 src/paths.ts
 *
 * Linux-only; no win32/MSYS handling.
 */

import { accessSync, constants as fsConstants, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isSecretAncestor, matchSecret } from "./secrets.ts";
import type { SecretManifest } from "./types.ts";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

const HOME_BRACED = "$" + "{HOME}";
const HOME_PREFIXES = ["~", "$HOME", HOME_BRACED] as const;

/** Return what follows `~`/`$HOME`/`${HOME}` when standalone or separator-prefixed. */
function splitHomePrefix(value: string): string | undefined {
	for (const prefix of HOME_PREFIXES) {
		if (!value.startsWith(prefix)) continue;
		const rest = value.slice(prefix.length);
		if (rest === "" || rest.startsWith("/")) return rest;
	}
	return undefined;
}

export function expandHomePath(value: string, homeDir: string = defaultHomeDir()): string {
	const rest = splitHomePrefix(value);
	if (rest === undefined) return value;
	return rest === "" ? homeDir : path.join(homeDir, rest.slice(1));
}

export function defaultHomeDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.HOME || os.homedir();
}

/**
 * Normalize a model-supplied file-tool path the same way Pi's `resolvePath`
 * does before opening it:
 * unicode spaces → space, leading `@` stripped, `~`/`~/…` expanded,
 * `file://` URLs converted to paths.
 */
export function normalizeToolPath(raw: string, homeDir: string = defaultHomeDir()): string {
	let p = String(raw).replace(UNICODE_SPACES, " ");
	if (p.startsWith("@")) p = p.slice(1);
	if (p === "~") return homeDir;
	if (p.startsWith("~/")) return path.join(homeDir, p.slice(2));
	if (/^file:\/\//.test(p)) {
		try {
			return fileURLToPath(p);
		} catch {
			return p;
		}
	}
	return p;
}

/** Resolve a raw tool path against cwd using Pi-compatible normalization. */
export function resolveAgainst(cwd: string, raw: string, homeDir: string = defaultHomeDir()): string {
	const normalized = normalizeToolPath(raw, homeDir);
	if (path.isAbsolute(normalized)) return path.resolve(normalized);
	return path.resolve(cwd, normalized);
}

function isMissingError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Canonicalize a path by resolving symlinks on its longest existing prefix and
 * appending the remaining (not-yet-created) tail verbatim. Dangling symlinks
 * are followed to their target rather than treated as plain missing names, so
 * an in-workspace link to a not-yet-existing outside path is classified
 * outside. Bounded to 40 hops. Falls back to lexical resolution if canonical
 * resolution is impossible (e.g. ELOOP/EACCES).
 */
export function canonicalize(input: string): string {
	let current = path.resolve(input);
	const tail: string[] = [];
	for (let hops = 0; hops < 40; hops++) {
		try {
			const real = realpathSync(current);
			return tail.length ? path.join(real, ...tail) : real;
		} catch (error) {
			if (!isMissingError(error)) {
				// Non-ENOENT/ENOTDIR (EACCES, ELOOP, ...): fall back to lexical.
				return path.resolve(input);
			}
			try {
				const lst = lstatSync(current);
				if (lst.isSymbolicLink()) {
					const target = readlinkSync(current);
					if (!target) return path.resolve(input);
					current = path.resolve(path.dirname(current), target);
					continue;
				}
			} catch {
				// Not an existing entry (or unreadable): walk up to the parent.
			}
			const parent = path.dirname(current);
			if (parent === current) {
				return tail.length ? path.join(current, ...tail) : current;
			}
			tail.unshift(path.basename(current));
			current = parent;
		}
	}
	return tail.length ? path.join(current, ...tail) : current;
}

/** True when a relative path denotes the base itself or a descendant (`..foo` is a child). */
const relInside = (rel: string): boolean =>
	rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));

/**
 * Pure containment test: true when `child` is `parent` itself or nested under
 * it. `path.relative` correctly treats `/a/b` vs `/a/bc` and `..foo`.
 */
export function isWithin(parent: string, child: string): boolean {
	return relInside(path.relative(parent, child));
}

/** Shorten a leading home directory to `~` for display. */
export function displayPath(target: string, homeDir: string = defaultHomeDir()): string {
	if (!target || !path.isAbsolute(target)) return target;
	const rel = path.relative(homeDir, target);
	if (relInside(rel)) return rel === "" ? "~" : `~${path.sep}${rel}`;
	return target;
}

/** Pi's read tool falls back to a few alternate spellings when a file does not exist. */
export function resolveReadPath(raw: string, cwd: string, homeDir: string = defaultHomeDir()): string {
	const resolved = resolveAgainst(cwd, raw, homeDir);
	const exists = (p: string): boolean => {
		try {
			accessSync(p, fsConstants.F_OK);
			return true;
		} catch {
			return false;
		}
	};
	if (exists(resolved)) return resolved;
	const variants = [
		resolved.replace(/ (AM|PM)\./gi, "\u202F$1."),
		resolved.normalize("NFD"),
		resolved.replace(/'/g, "\u2019"),
	];
	for (const variant of variants) {
		if (variant !== resolved && exists(variant)) return variant;
	}
	for (const variant of [
		resolved.normalize("NFD").replace(/'/g, "\u2019"),
		resolved
			.replace(/ (AM|PM)\./gi, "\u202F$1.")
			.normalize("NFD")
			.replace(/'/g, "\u2019"),
	]) {
		if (variant !== resolved && exists(variant)) return variant;
	}
	return resolved;
}

/** True for pseudo-filesystem paths that are always refused for read/scan/write. */
export function isPseudoPath(p: string): boolean {
	if (p === "/dev/null") return false;
	return (
		p === "/proc" ||
		p.startsWith("/proc/") ||
		p === "/sys" ||
		p.startsWith("/sys/") ||
		p === "/dev" ||
		p.startsWith("/dev/")
	);
}

/** Only `/dev/null` is safe for writes (the other std devices can truncate targets). */
export function isDiscardDevice(p: string): boolean {
	return p === "/dev/null";
}

const SYSTEM_TREES = [
	"/usr",
	"/bin",
	"/sbin",
	"/lib",
	"/lib32",
	"/lib64",
	"/libx32",
	"/etc",
	"/var",
	"/opt",
	"/dev",
	"/proc",
	"/sys",
	"/run",
	"/boot",
] as const;

const SYSTEM_ROOT_EXACT = new Set<string>(["/", ...SYSTEM_TREES, "/home", "/Users", "/private", "/tmp"]);

/** True when a path is a dangerous system root/tree for workspace/additional roots. */
export function isSystemRoot(p: string, tmpRoots: readonly string[] = []): boolean {
	const resolved = path.resolve(p);
	if (SYSTEM_ROOT_EXACT.has(resolved)) return true;
	if (tmpRoots.some((t) => path.resolve(t) === resolved)) return true;
	for (const tree of SYSTEM_TREES) {
		if (isWithin(tree, resolved)) return true;
	}
	return false;
}

/** True when a path is dangerous as an approved bash write target (system trees). */
export function isUnsafeWriteSystemPath(p: string): boolean {
	if (p === "/") return true;
	for (const tree of SYSTEM_TREES) {
		if (isWithin(tree, p)) return true;
	}
	return path.dirname(p) === "/";
}

export interface WorkspaceValidation {
	ok: boolean;
	workspace?: string;
	error?: string;
}

/**
 * Validate session workspace Wk:
 * - must exist and be a real directory;
 * - cannot be `/`, HOME, agentDir, or a system root;
 * - cannot be equal to, contain, or be contained by any Secret path.
 */
export function validateWorkspace(
	cwd: string,
	homeDir: string,
	agentDir: string,
	secrets: SecretManifest,
): WorkspaceValidation {
	if (!cwd || typeof cwd !== "string") return { ok: false, error: "workspace cwd is missing" };
	const resolved = path.resolve(cwd);
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(resolved);
	} catch (error) {
		return { ok: false, error: `workspace does not exist: ${(error as Error).message}` };
	}
	if (!st.isDirectory()) return { ok: false, error: "workspace is not a directory" };
	const workspace = canonicalize(resolved);
	const canonHome = canonicalize(homeDir);
	const canonAgent = canonicalize(agentDir);
	if (workspace === "/") return { ok: false, error: "workspace cannot be /" };
	if (workspace === canonHome) return { ok: false, error: "workspace cannot be HOME" };
	if (workspace === canonAgent) return { ok: false, error: "workspace cannot be agentDir" };
	if (isSystemRoot(workspace)) return { ok: false, error: "workspace cannot be a system root" };
	if (matchSecret(workspace, secrets)) {
		return { ok: false, error: "workspace cannot be inside a Secret path" };
	}
	if (isSecretAncestor(workspace, secrets)) {
		return { ok: false, error: "workspace cannot be an ancestor of a Secret path" };
	}
	return { ok: true, workspace };
}

export interface WritableRootsResult {
	ok: boolean;
	roots?: string[];
	error?: string;
}

/**
 * Build canonical writable roots Wr = Wk + validated additional roots +
 * `/tmp` + `os.tmpdir()` (deduped, existing directories only).
 */
export function buildWritableRoots(
	workspace: string,
	additionalRoots: readonly string[],
	opts: { tmpDir?: string; envTmpdir?: string; includeTempRoots?: boolean } = {},
): WritableRootsResult {
	const roots: string[] = [];
	const add = (root: string) => {
		if (!root) return;
		if (!roots.includes(root)) roots.push(root);
	};
	add(workspace);
	for (const root of additionalRoots) add(root);
	if (opts.includeTempRoots === false) return { ok: true, roots };
	const tmpCandidates = ["/tmp"];
	const envTmp = opts.envTmpdir ?? process.env.TMPDIR;
	const osTmp = opts.tmpDir ?? envTmp ?? os.tmpdir();
	if (envTmp) tmpCandidates.push(envTmp);
	if (osTmp) tmpCandidates.push(osTmp);
	for (const candidate of tmpCandidates) {
		try {
			const resolved = path.resolve(candidate);
			const st = statSync(resolved);
			if (!st.isDirectory()) continue;
			add(canonicalize(resolved));
		} catch {
			// Missing temp roots are simply not added to Wr; sandbox layout will fail closed.
		}
	}
	return { ok: true, roots };
}

export interface TmpDirValidation {
	ok: boolean;
	tmpDir?: string;
	error?: string;
}

/** Explicit temporary trees that are valid TMPDIR roots (fail-closed allowlist). */
const TMPDIR_ALLOWED_TREES = ["/tmp", "/var/tmp"] as const;

/**
 * System trees that must never be a TMPDIR/writable root. `/var/tmp` and
 * `/tmp` are carved out by `TMPDIR_ALLOWED_TREES` before this check.
 */
const TMPDIR_SYSTEM_TREES = [
	"/etc",
	"/usr",
	"/bin",
	"/sbin",
	"/lib",
	"/lib32",
	"/lib64",
	"/libx32",
	"/dev",
	"/proc",
	"/sys",
	"/boot",
	"/root",
	"/opt",
	"/var",
	"/run",
] as const;

const TMPDIR_SYSTEM_EXACT = new Set<string>(["/", "/home", "/Users", "/private"]);

/**
 * Validate a host TMPDIR candidate before it is added as a writable root.
 * Rejects `/`, system roots/trees, HOME/agentDir, any Secret path, and
 * ancestors containing Secrets. Only explicit temporary trees (`/tmp`,
 * `/var/tmp`) or ordinary non-system paths (e.g. HOME subdirectories,
 * synthetic test fixtures) are accepted.
 */
export function validateTmpDir(
	candidate: string,
	opts: { homeDir: string; agentDir: string; secrets: SecretManifest },
): TmpDirValidation {
	if (!candidate || typeof candidate !== "string") {
		return { ok: false, error: "TMPDIR is empty or invalid" };
	}
	const resolved = path.resolve(candidate);
	let canonical = resolved;
	try {
		canonical = canonicalize(resolved);
	} catch {
		// keep lexical path
	}
	if (canonical === "/") return { ok: false, error: "TMPDIR cannot be /" };
	const allowedTemp = TMPDIR_ALLOWED_TREES.some((tree) => isWithin(tree, canonical));
	if (
		!allowedTemp &&
		(TMPDIR_SYSTEM_EXACT.has(canonical) || TMPDIR_SYSTEM_TREES.some((tree) => isWithin(tree, canonical)))
	) {
		return { ok: false, error: "TMPDIR cannot be a system root or inside a system tree" };
	}
	const canonHome = canonicalize(opts.homeDir);
	const canonAgent = canonicalize(opts.agentDir);
	if (canonical === canonHome) return { ok: false, error: "TMPDIR cannot be HOME" };
	if (canonical === canonAgent) return { ok: false, error: "TMPDIR cannot be agentDir" };
	if (matchSecret(resolved, opts.secrets) || matchSecret(canonical, opts.secrets)) {
		return { ok: false, error: "TMPDIR overlaps a Secret path" };
	}
	if (isSecretAncestor(canonical, opts.secrets)) {
		return { ok: false, error: "TMPDIR contains Secret paths" };
	}
	return { ok: true, tmpDir: canonical };
}

export function isWithinAnyRoots(roots: readonly string[], target: string): boolean {
	return roots.some((root) => isWithin(root, target));
}
