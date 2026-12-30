// Local HostProcessPort implementation for the CLI composition root.
//
// Boundary: this port is only used by user-confirmed workflow actions (code
// execute / manuscript compile) and validates every invocation fail-closed:
// bare allowlisted binary, fixed argv without shell, canonical cwd confined to
// one of the configured allowed roots, sanitized non-inherited environment,
// bounded stdin/output/timeout, and no shell invocation (shell:false always).
// It is NOT an OS sandbox and does not restrict network access; OS isolation
// remains the permission/sandbox layer's job. It is wired into the local
// workflow host for code execute, manuscript compile, and the SSH connector;
// all external effects still require explicit config and user confirmation,
// and tests use mock ports for remote services.

import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";

const BARE_BINARY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const SHELL_META_PATTERN = /[;&|`$<>(){}[\]'"\\\s]/;
const MAX_BINARY_LENGTH = 100;
const MAX_ARGV_COUNT = 128;
const MAX_ARG_LENGTH = 8192;
const MAX_ENV_VALUE_LENGTH = 4096;
const MAX_STDIN_BYTES = 1_048_576;
const MAX_TIMEOUT_MS = 600_000;
const MAX_OUTPUT_BYTES_CEILING = 1_048_576;
const PROCESS_NODE_DIR = dirname(process.execPath);
const DEFAULT_PATH =
	PROCESS_NODE_DIR === "/usr/bin" || PROCESS_NODE_DIR === "/bin"
		? "/usr/bin:/bin"
		: `${PROCESS_NODE_DIR}:/usr/bin:/bin`;

// Default safe allowlist: TeX/PDF tools, scoped SSH/git connectors, and the
// explicitly approved local scripting runtimes (python3/node). Shell and
// process-launcher binaries are rejected below even when explicitly configured.
const DEFAULT_ALLOWED_BINARIES = [
	"xelatex",
	"pdflatex",
	"lualatex",
	"latexmk",
	"bibtex",
	"biber",
	"lacheck",
	"chktex",
	"latexindent",
	"pdftotext",
	"pdftoppm",
	"ssh",
	"scp",
	"git",
	"python3",
	"node",
] as const;

// Never allow a shell or process-launcher even when explicitly configured.
const FORBIDDEN_BINARIES = new Set([
	"sh",
	"bash",
	"zsh",
	"dash",
	"ash",
	"ksh",
	"csh",
	"tcsh",
	"fish",
	"cmd",
	"cmd.exe",
	"powershell",
	"powershell.exe",
	"pwsh",
	"env",
	"xargs",
	"sudo",
	"su",
	"doas",
]);

// Conservative allowlist for invocation.env. Unknown keys (including secrets
// and PI_* keys) are dropped; process.env is never inherited. HOME and TMPDIR
// are handled separately below and must stay inside the allowed roots (HOME
// falls back to the invocation cwd, TMPDIR to a per-run isolated temp dir).
const SAFE_ENV_KEYS = new Set([
	"PATH",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TEXINPUTS",
	"TEXMFVAR",
	"TEXMFHOME",
	"BIBINPUTS",
	"BSTINPUTS",
	"SOURCE_DATE_EPOCH",
]);

const SENSITIVE_ENV_KEY_PATTERN = /(KEY|TOKEN|SECRET|PASS|COOKIE|SSH_AUTH|PI_)/i;

export interface LocalWorkflowProcessInvocation {
	readonly binary: string;
	readonly argv: readonly string[];
	readonly cwd: string;
	readonly timeoutMs: number;
	readonly maxOutputBytes: number;
	readonly env: Readonly<Record<string, string>>;
	readonly stdin?: string;
	readonly rawBytes?: boolean;
	readonly terminalAlias?: string;
}

export interface LocalWorkflowProcessRunResult {
	readonly code: number | null;
	readonly signal: string | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly truncated: boolean;
	readonly durationMs: number;
}

type LocalWorkflowErrorCode =
	| "INVALID_INPUT"
	| "STATE_CORRUPT"
	| "SCHEMA_INVALID"
	| "PATH_DENIED"
	| "LOCKED"
	| "CONFLICT"
	| "CONFIRM_REQUIRED"
	| "NOT_FOUND"
	| "IO_FAILED"
	| "MIGRATION_BLOCKED"
	| "DISABLED"
	| "UNAUTHORIZED";

interface LocalWorkflowError {
	readonly code: LocalWorkflowErrorCode;
	readonly message: string;
	readonly details?: Readonly<Record<string, unknown>>;
}

type LocalWorkflowResult<T> =
	| {
			readonly ok: true;
			readonly outcome: "read_only" | "committed";
			readonly data: T;
			readonly warnings?: readonly string[];
	  }
	| {
			readonly ok: false;
			readonly outcome: "not_committed" | "unknown";
			readonly error: LocalWorkflowError;
			readonly warnings?: readonly string[];
	  };

export interface LocalWorkflowProcessPort {
	readonly kind: "process";
	readonly mock?: boolean;
	readonly disabled?: boolean;
	readonly sshDisabled?: boolean;
	run(invocation: LocalWorkflowProcessInvocation): Promise<LocalWorkflowResult<LocalWorkflowProcessRunResult>>;
}

export interface LocalWorkflowProcessPortOptions {
	/** Existing directories; every invocation cwd is canonicalized and confined here. */
	readonly allowedRoots: readonly string[];
	/** Host-only login environment for terminal aliases. Never passed to local tools. */
	readonly sshHome?: string;
	readonly sshAgentSocket?: string;
	readonly sshDisabled?: boolean;
	/** Additional exact bare binary names, merged with the safe default allowlist. */
	readonly allowedBinaries?: readonly string[];
}

function fail<T>(
	code: LocalWorkflowErrorCode,
	message: string,
	outcome: "not_committed" | "unknown" = "not_committed",
	details?: Readonly<Record<string, unknown>>,
): LocalWorkflowResult<T> {
	return {
		ok: false,
		outcome,
		error: details ? { code, message, details } : { code, message },
	};
}

function failReadOnly<T>(code: LocalWorkflowErrorCode, message: string): LocalWorkflowResult<T> {
	return fail(code, message, "not_committed");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWithinRoot(root: string, candidate: string): boolean {
	if (candidate === root) return true;
	const rel = relative(root, candidate);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function canonicalRealDirectory(path: string): string | null {
	try {
		const real = realpathSync(path);
		const stats = statSync(real);
		return stats.isDirectory() ? real : null;
	} catch {
		return null;
	}
}

function isSensitiveEnvKey(key: string): boolean {
	if (key === "TEXMFHOME") return false;
	return key === "HOME" || SENSITIVE_ENV_KEY_PATTERN.test(key);
}

function validateBareBinaryName(binary: unknown): string | null {
	if (typeof binary !== "string" || binary.length === 0 || binary.length > MAX_BINARY_LENGTH) return null;
	if (CONTROL_CHAR_PATTERN.test(binary) || binary.includes("\u0000")) return null;
	if (binary.includes("/") || binary.includes("\\") || binary.startsWith(".") || binary.startsWith("-")) return null;
	if (SHELL_META_PATTERN.test(binary)) return null;
	if (!BARE_BINARY_PATTERN.test(binary)) return null;
	if (FORBIDDEN_BINARIES.has(binary.toLowerCase())) return null;
	return binary;
}

function validatePathValue(pathValue: string): boolean {
	if (pathValue.length === 0 || pathValue.length > MAX_ENV_VALUE_LENGTH) return false;
	if (CONTROL_CHAR_PATTERN.test(pathValue) || pathValue.includes("\u0000")) return false;
	const entries = pathValue.split(":");
	if (entries.length === 0) return false;
	for (const entry of entries) {
		if (entry.length === 0 || !entry.startsWith("/")) return false;
		if (entry.split("/").some((segment) => segment === "..")) return false;
	}
	return true;
}

function normalizeBounds(
	rawTimeout: unknown,
	rawMaxOutput: unknown,
): { readonly timeoutMs: number; readonly maxOutputBytes: number } | null {
	if (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout)) return null;
	if (typeof rawMaxOutput !== "number" || !Number.isFinite(rawMaxOutput)) return null;
	const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.floor(rawTimeout)));
	const maxOutputBytes = Math.min(MAX_OUTPUT_BYTES_CEILING, Math.max(1, Math.floor(rawMaxOutput)));
	return { timeoutMs, maxOutputBytes };
}

export function createLocalWorkflowProcessPort(options: LocalWorkflowProcessPortOptions): LocalWorkflowProcessPort {
	if (!isPlainRecord(options)) throw new Error("Local workflow process port options are required");
	if (!Array.isArray(options.allowedRoots) || options.allowedRoots.length === 0) {
		throw new Error("Local workflow process port requires at least one allowed root");
	}
	const roots: string[] = [];
	const seenRoots = new Set<string>();
	for (const rawRoot of options.allowedRoots) {
		if (typeof rawRoot !== "string" || rawRoot.length === 0) {
			throw new Error("Local workflow process allowed root must be a non-empty path");
		}
		if (!isAbsolute(rawRoot) || rawRoot.includes("\u0000") || CONTROL_CHAR_PATTERN.test(rawRoot)) {
			throw new Error(`Local workflow process allowed root must be an absolute path: ${rawRoot}`);
		}
		const real = canonicalRealDirectory(rawRoot);
		if (real === null) {
			throw new Error(`Local workflow process allowed root must be an existing directory: ${rawRoot}`);
		}
		if (!seenRoots.has(real)) {
			seenRoots.add(real);
			roots.push(real);
		}
	}
	const allowedBinaries = new Set<string>(DEFAULT_ALLOWED_BINARIES);
	if (options.allowedBinaries !== undefined) {
		if (!Array.isArray(options.allowedBinaries)) {
			throw new Error("Local workflow process allowedBinaries must be an array");
		}
		for (const rawBinary of options.allowedBinaries) {
			const name = validateBareBinaryName(rawBinary);
			if (name === null) {
				throw new Error(`Local workflow process allowed binary is not allowed: ${String(rawBinary)}`);
			}
			allowedBinaries.add(name);
		}
	}

	return {
		kind: "process",
		mock: false,
		...(options.sshDisabled ? { sshDisabled: true } : {}),
		async run(
			invocation: LocalWorkflowProcessInvocation,
		): Promise<LocalWorkflowResult<LocalWorkflowProcessRunResult>> {
			if (!isPlainRecord(invocation)) {
				return failReadOnly("INVALID_INPUT", "process invocation must be an object");
			}
			const binaryRaw = invocation.binary;
			const binary = validateBareBinaryName(binaryRaw);
			if (binary === null) {
				return fail(
					"INVALID_INPUT",
					"process binary must be a safe bare tool name (no paths, control characters or shell metacharacters)",
				);
			}
			if (options.sshDisabled && (binary === "ssh" || binary === "scp")) {
				return fail("DISABLED", "SSH is unavailable in offline mode");
			}
			if (!allowedBinaries.has(binary)) {
				return fail("PATH_DENIED", `process binary is not in the local host allowlist: ${binary}`);
			}

			if (!Array.isArray(invocation.argv) || invocation.argv.length > MAX_ARGV_COUNT) {
				return failReadOnly("INVALID_INPUT", `process argv must be an array of at most ${MAX_ARGV_COUNT} strings`);
			}
			const argv: string[] = [];
			for (const arg of invocation.argv) {
				if (typeof arg !== "string" || arg.length > MAX_ARG_LENGTH) {
					return failReadOnly("INVALID_INPUT", "process argv entries must be bounded strings");
				}
				if (arg.includes("\u0000") || CONTROL_CHAR_PATTERN.test(arg)) {
					return failReadOnly("INVALID_INPUT", "process argv must not contain NUL or control characters");
				}
				argv.push(arg);
			}

			if (typeof invocation.cwd !== "string" || invocation.cwd.length === 0) {
				return failReadOnly("INVALID_INPUT", "process cwd must be a non-empty absolute path");
			}
			if (
				!isAbsolute(invocation.cwd) ||
				invocation.cwd.includes("\u0000") ||
				CONTROL_CHAR_PATTERN.test(invocation.cwd)
			) {
				return fail("PATH_DENIED", "process cwd must be an absolute path without control characters");
			}
			const realCwd = canonicalRealDirectory(invocation.cwd);
			if (realCwd === null) {
				return fail("PATH_DENIED", "process cwd must exist as a real directory");
			}
			if (!roots.some((root) => isWithinRoot(root, realCwd))) {
				return fail("PATH_DENIED", "process cwd is outside the allowed roots (symlink escape denied)");
			}

			const bounds = normalizeBounds(invocation.timeoutMs, invocation.maxOutputBytes);
			if (bounds === null) {
				return failReadOnly("INVALID_INPUT", "process timeoutMs and maxOutputBytes must be finite numbers");
			}
			const { timeoutMs, maxOutputBytes } = bounds;

			if (invocation.stdin !== undefined) {
				if (typeof invocation.stdin !== "string") {
					return failReadOnly("INVALID_INPUT", "process stdin must be a string");
				}
				if (Buffer.byteLength(invocation.stdin, "utf8") > MAX_STDIN_BYTES) {
					return failReadOnly("INVALID_INPUT", "process stdin exceeds 1 MiB");
				}
			}

			if (!isPlainRecord(invocation.env)) {
				return failReadOnly("INVALID_INPUT", "process env must be an object");
			}
			let childHome: string | null = null;
			let childTmpDir: string | null = null;
			const safeEnv: Record<string, string> = {};
			for (const [key, value] of Object.entries(invocation.env)) {
				if (typeof value !== "string") {
					return failReadOnly("INVALID_INPUT", `process env.${key} must be a string`);
				}
				if (value.includes("\u0000") || CONTROL_CHAR_PATTERN.test(value) || value.length > MAX_ENV_VALUE_LENGTH) {
					return failReadOnly(
						"INVALID_INPUT",
						`process env.${key} must be a bounded string without NUL or control characters`,
					);
				}
				if (key === "HOME") {
					if (isAbsolute(value) && !CONTROL_CHAR_PATTERN.test(value)) {
						const candidate = canonicalRealDirectory(value);
						if (candidate !== null && roots.some((root) => isWithinRoot(root, candidate))) {
							childHome = candidate;
						}
					}
					continue;
				}
				if (key === "TMPDIR") {
					if (isAbsolute(value) && !CONTROL_CHAR_PATTERN.test(value)) {
						const candidate = canonicalRealDirectory(value);
						if (candidate !== null && roots.some((root) => isWithinRoot(root, candidate))) {
							childTmpDir = candidate;
						}
					}
					continue;
				}
				if (!SAFE_ENV_KEYS.has(key) || isSensitiveEnvKey(key)) continue;
				if (key === "PATH" && !validatePathValue(value)) {
					return failReadOnly("INVALID_INPUT", "process env.PATH must contain only absolute directory entries");
				}
				if (key === "BIBINPUTS" || key === "BSTINPUTS") {
					const entries = value.split(":");
					// A trailing colon means "append the system kpathsea default
					// path" in TeX semantics; allow only that empty component.
					if (entries.length > 1 && entries[entries.length - 1] === "") entries.pop();
					if (
						entries.length === 0 ||
						entries.some(
							(entry) =>
								entry.length === 0 ||
								(!isAbsolute(entry) && !/^[A-Za-z0-9._/-]+$/.test(entry)) ||
								entry.length > 4096,
						)
					) {
						return failReadOnly(
							"INVALID_INPUT",
							`process env.${key} must contain only safe relative directories`,
						);
					}
					// Relative entries may traverse a parent (e.g. phase docs targets use
					// `../work/build/r-*`) but must resolve inside an allowed root.
					const resolvedEntries = entries.map((entry) =>
						isAbsolute(entry) ? resolvePath(entry) : resolvePath(realCwd, entry),
					);
					if (resolvedEntries.some((entry) => !roots.some((root) => isWithinRoot(root, entry)))) {
						return fail("PATH_DENIED", `process env.${key} entry resolves outside the allowed roots`);
					}
				}
				safeEnv[key] = value;
			}

			let tempDir: string | undefined;
			let sshHomeDir: string | undefined;
			if (childTmpDir === null) {
				try {
					tempDir = mkdtempSync(join(tmpdir(), "physgo-process-tmp-"));
					childTmpDir = realpathSync(tempDir);
				} catch (error) {
					return fail(
						"IO_FAILED",
						`failed to create isolated process temp directory: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
			// Terminal SSH must match the host's ssh -G lookup, including the login
			// home used by OpenSSH subprocesses. Never use the project's HOME or PATH.
			const terminal = binary === "ssh" && invocation.terminalAlias !== undefined;
			const ssh = binary === "ssh" || binary === "scp";
			if (ssh) childHome = terminal ? (options.sshHome ?? null) : null;
			if (ssh && childHome === null) {
				try {
					sshHomeDir = mkdtempSync(join(tmpdir(), "physgo-ssh-home-"));
					childHome = realpathSync(sshHomeDir);
				} catch (error) {
					return fail(
						"IO_FAILED",
						`failed to create isolated SSH home: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
			}
			const cleanupTempDir = () => {
				if (tempDir !== undefined) {
					try {
						rmSync(tempDir, { recursive: true, force: true });
					} catch {
						// Best-effort cleanup of the isolated temp directory.
					}
				}
				if (sshHomeDir !== undefined) {
					try {
						rmSync(sshHomeDir, { recursive: true, force: true });
					} catch {
						// Best-effort cleanup of the isolated SSH home.
					}
				}
			};

			const childEnv: Record<string, string> = {
				...safeEnv,
				...(terminal && options.sshAgentSocket ? { SSH_AUTH_SOCK: options.sshAgentSocket } : {}),
				PATH: ssh ? "/usr/bin:/bin" : (safeEnv.PATH ?? DEFAULT_PATH),
				HOME: childHome ?? sshHomeDir ?? realCwd,
				TMPDIR: childTmpDir,
				LC_ALL: safeEnv.LC_ALL ?? "C",
			};

			const startedAt = performance.now();
			let child: ReturnType<typeof spawn>;
			try {
				child = spawn(binary, argv, {
					cwd: terminal ? "/" : realCwd,
					env: childEnv,
					shell: false,
					stdio: ["pipe", "pipe", "pipe"],
					windowsHide: true,
					detached: process.platform !== "win32",
				});
			} catch (error) {
				cleanupTempDir();
				return fail("IO_FAILED", `process spawn failed: ${error instanceof Error ? error.message : String(error)}`);
			}

			return await new Promise<LocalWorkflowResult<LocalWorkflowProcessRunResult>>((resolve) => {
				let settled = false;
				let timedOut = false;
				let outputTruncated = false;
				let killIssued = false;
				let capturedBytes = 0;
				let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
				const stdoutChunks: Buffer[] = [];
				const stderrChunks: Buffer[] = [];

				const finishWithFailure = (
					code: LocalWorkflowErrorCode,
					message: string,
					outcome: "not_committed" | "unknown",
					details?: Readonly<Record<string, unknown>>,
				) => {
					if (settled) return;
					settled = true;
					clearTimeout(timeoutTimer);
					cleanupTempDir();
					resolve(fail(code, message, outcome, details));
				};

				const killChild = () => {
					if (killIssued) return;
					killIssued = true;
					try {
						if (process.platform !== "win32" && child.pid !== undefined) {
							try {
								process.kill(-child.pid, "SIGKILL");
								return;
							} catch {
								// Fall through to direct child kill.
							}
						}
						child.kill("SIGKILL");
					} catch {
						// Process already exited; close handler still resolves.
					}
				};

				const onData = (chunk: Buffer, chunks: Buffer[]) => {
					if (settled || outputTruncated) return;
					const remaining = maxOutputBytes - capturedBytes;
					if (chunk.length <= remaining) {
						if (chunk.length > 0) {
							chunks.push(chunk);
							capturedBytes += chunk.length;
						}
						return;
					}
					if (remaining > 0) {
						chunks.push(chunk.subarray(0, remaining));
						capturedBytes += remaining;
					}
					outputTruncated = true;
					killChild();
				};

				child.stdout?.on("data", (chunk: Buffer) => onData(chunk, stdoutChunks));
				child.stderr?.on("data", (chunk: Buffer) => onData(chunk, stderrChunks));
				child.stdout?.on("error", () => {});
				child.stderr?.on("error", () => {});
				child.stdin?.on("error", () => {});
				if (invocation.stdin !== undefined)
					child.stdin?.end(invocation.stdin, binary === "ssh" && invocation.rawBytes ? "latin1" : "utf8");
				else child.stdin?.end();

				timeoutTimer = setTimeout(() => {
					if (settled) return;
					timedOut = true;
					killChild();
				}, timeoutMs);
				timeoutTimer.unref?.();

				child.on("error", (error) => {
					if (settled) return;
					finishWithFailure("IO_FAILED", `process failed to start: ${error.message}`, "not_committed", {
						reason: "spawn_failed",
						...(typeof (error as NodeJS.ErrnoException).code === "string"
							? { errno: (error as NodeJS.ErrnoException).code }
							: {}),
					});
				});

				child.on("close", (code, signal) => {
					if (settled) return;
					settled = true;
					clearTimeout(timeoutTimer);
					const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
					const stdout = Buffer.concat(stdoutChunks).toString(
						binary === "ssh" && invocation.rawBytes ? "latin1" : "utf8",
					);
					const stderr = Buffer.concat(stderrChunks).toString("utf8");
					cleanupTempDir();
					if (timedOut) {
						resolve(
							fail("IO_FAILED", `process timed out after ${timeoutMs}ms and was terminated`, "unknown", {
								reason: "process_timeout",
								timeoutMs,
								durationMs,
								truncated: outputTruncated,
								stdout,
								stderr,
							}),
						);
						return;
					}
					resolve({
						ok: true,
						outcome: "read_only",
						data: {
							code: typeof code === "number" ? code : null,
							signal: typeof signal === "string" ? signal : null,
							stdout,
							stderr,
							truncated: outputTruncated,
							durationMs,
						},
					});
				});
			});
		},
	};
}
