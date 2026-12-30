import { isAbsolute, join } from "node:path";
import type { WorkflowResult } from "../contracts/ports.ts";
import { WorkflowOperationError } from "../contracts/ports.ts";
import { lstatSync, realpathSync } from "../files.ts";

import { fail, failResult, okRead } from "../result.ts";

import { type StoragePaths, sanitizeRelativePath, sha256Hex } from "../storage/index.ts";

export const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const SAFE_PLAN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

export const SHELL_META_PATTERN = /[;&|`$<>(){}[\]'"\\\s]/;

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasControlChars(value: string): boolean {
	return CONTROL_CHAR_PATTERN.test(value);
}

export function sha256Prefixed(value: string | Uint8Array): string {
	return `sha256:${sha256Hex(value)}`;
}

export function projectRootReal(projectRoot: string): string {
	if (typeof projectRoot !== "string" || projectRoot.length === 0 || projectRoot.includes("\u0000")) {
		throw new WorkflowOperationError("PATH_DENIED", "project root must be a non-empty path without NUL");
	}
	if (!isAbsolute(projectRoot)) {
		throw new WorkflowOperationError("PATH_DENIED", "project root must be an absolute path");
	}
	let stats: ReturnType<typeof lstatSync>;
	try {
		stats = lstatSync(projectRoot);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			throw new WorkflowOperationError("NOT_FOUND", "project root does not exist", {
				reason: "project_root_missing",
			});
		}
		throw new WorkflowOperationError(
			"IO_FAILED",
			`failed to inspect project root: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (stats.isSymbolicLink()) {
		throw new WorkflowOperationError("PATH_DENIED", "project root must not be a symlink", {
			reason: "project_root_symlink_denied",
		});
	}
	if (!stats.isDirectory()) {
		throw new WorkflowOperationError("PATH_DENIED", "project root must be a directory", {
			reason: "project_root_not_directory",
		});
	}
	return realpathSync(projectRoot);
}

export function inspectSafeFile(
	paths: StoragePaths,
	relativePath: string,
): { readonly absolutePath: string; readonly exists: boolean; readonly rootReal: string } {
	const rootReal = projectRootReal(paths.projectRoot);
	const relativeSafe = sanitizeRelativePath(relativePath);
	const segments = relativeSafe.split("/");
	let cursor = rootReal;
	let exists = true;
	for (let index = 0; index < segments.length; index += 1) {
		cursor = join(cursor, segments[index]);
		let stats: ReturnType<typeof lstatSync>;
		try {
			stats = lstatSync(cursor);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ENOTDIR") {
				exists = false;
				break;
			}
			throw new WorkflowOperationError(
				"IO_FAILED",
				`failed to inspect path: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (stats.isSymbolicLink()) {
			throw new WorkflowOperationError("PATH_DENIED", "path must not traverse symlinks", {
				reason: "path_symlink_denied",
				path: relativePath,
			});
		}
		if (index < segments.length - 1 && !stats.isDirectory()) {
			throw new WorkflowOperationError("PATH_DENIED", "path parent is not a directory", {
				reason: "path_parent_not_directory",
				path: relativePath,
			});
		}
		if (index === segments.length - 1 && !stats.isFile()) {
			throw new WorkflowOperationError("PATH_DENIED", "path must be a regular file", {
				reason: "path_not_regular_file",
				path: relativePath,
			});
		}
	}
	return { absolutePath: join(rootReal, ...segments), exists, rootReal };
}

// ---------------------------------------------------------------------------
// HostProcessPort validation/execution (no real process access in engine)
// ---------------------------------------------------------------------------

export interface ProcessRunControl {
	readonly connector: string;
	readonly stage: string;
	readonly sideEffect: boolean;
	readonly allowExitCodes?: readonly number[];
	readonly terminalAlias?: string;
}

// SSH diagnostics can contain usernames, private paths, banners and command output.
// Only a category and fixed explanation may enter the model, ledger or audit.
export function sshDiagnostic(text: string, exitCode?: number, alias?: string): [string, string] {
	if (/host key verification failed|remote host identification has changed/i.test(text))
		return ["host_key", "SSH host key verification failed. Confirm the server identity with the administrator."];
	if (/connection timed out|operation timed out|timed out|ETIMEDOUT/i.test(text))
		return ["timeout", "SSH timed out. Remote completion is unknown."];
	// A hostname equal to the alias is valid (e.g. local DNS or a jump host).
	// Report an unresolved alias only when OpenSSH actually failed on that name.
	if (alias && /could not resolve hostname ([^:\s]+)/i.exec(text)?.[1].toLowerCase() === alias.toLowerCase())
		return [
			"alias_unresolved",
			"OpenSSH could not resolve the requested alias itself. Check the exact WSL alias and DNS. Do not guess another target.",
		];
	if (/could not resolve hostname|name or service not known|temporary failure in name resolution/i.test(text))
		return ["name_resolution", "SSH could not resolve the host. Check the selected alias."];
	if (/connection refused/i.test(text))
		return ["connection_refused", "SSH connection refused. Check the selected host and port."];
	if (/connection reset|ECONNRESET/i.test(text)) return ["connection_reset", "SSH connection reset."];
	if (/no route to host|network is unreachable/i.test(text)) return ["unreachable", "SSH host is unreachable."];
	if (/agent refused operation|sign_and_send_pubkey|authentication agent|agent contains no identities/i.test(text))
		return ["agent", "SSH agent signing failed or no key is available. Check the WSL agent and loaded identities."];
	if (/identity file .*not accessible|no such identity|load key .*:|unprotected private key file/i.test(text))
		return ["identity_file", "OpenSSH could not use a configured identity. Check the WSL key path and permissions."];
	if (/stdio forwarding failed|administratively prohibited|proxyjump|proxycommand/i.test(text))
		return ["proxy", "OpenSSH could not establish the configured jump or proxy connection."];
	if (/no matching (?:host key|key exchange|cipher)|unable to negotiate/i.test(text))
		return ["negotiation", "SSH negotiation failed. Check client and server compatibility."];
	if (/permission denied|authentication failed|too many authentication failures/i.test(text))
		return exitCode === 255
			? ["authentication", "SSH authentication or access denied. Check the alias and available agent."]
			: ["permission_denied", "SSH operation denied. Check the permission required for this action."];
	if (/bad configuration option|bad owner or permissions|configuration file .*bad configuration/i.test(text))
		return ["configuration", "OpenSSH rejected its configuration. Check local SSH settings."];
	if (/connection closed by|closed by remote host|kex_exchange_identification|banner exchange/i.test(text))
		return ["connection_closed", "The SSH peer closed the connection. Remote completion is unknown."];
	if (exitCode === 255) {
		if (!text.trim()) return ["empty_diagnostic", "OpenSSH exited with code 255 and no diagnostic output."];
		return [
			"openssh",
			"OpenSSH exited with code 255. The diagnostic was not recognized. Check the exact alias in the same WSL terminal.",
		];
	}
	return [
		"process",
		exitCode === undefined ? "SSH process failed." : "SSH command exited with code " + exitCode + ".",
	];
}

/** Discard rsync/ssh stderr and argv before the transfer error reaches the workflow. */
export function sshTransferError(error: unknown, alias: string): WorkflowOperationError {
	const stderr = isRecord(error) && typeof error.stderr === "string" ? error.stderr : "";
	const exitCode = isRecord(error) && typeof error.code === "number" ? error.code : undefined;
	const [category, message] = sshDiagnostic(stderr, exitCode, alias);
	return new WorkflowOperationError(
		"IO_FAILED",
		(category === "process" ? "" : message + " ") + "Transfer incomplete. Compare both sides before resuming.",
		{ reason: "ssh_transfer_failed", connector: "ssh", category, exitCode },
	);
}

export async function runHostProcess(
	port:
		| {
				readonly kind: "process";
				readonly disabled?: boolean;
				run: (invocation: any) => Promise<WorkflowResult<any>>;
		  }
		| undefined,
	invocation: {
		readonly binary: string;
		readonly argv: readonly string[];
		readonly cwd: string;
		readonly timeoutMs: number;
		readonly maxOutputBytes: number;
		readonly env: Readonly<Record<string, string>>;
		readonly stdin?: string;
		readonly rawBytes?: boolean;
	},
	control: ProcessRunControl,
): Promise<
	WorkflowResult<{
		readonly code: number | null;
		readonly signal: string | null;
		readonly stdout: string;
		readonly stderr: string;
		readonly truncated: boolean;
		readonly durationMs: number;
	}>
> {
	if (!port || port.disabled === true) {
		return fail(
			control.connector === "ssh" ? "DISABLED" : "DISABLED",
			`${control.connector} host process port unavailable/disabled (fail-closed)`,
			{ reason: "connector_port_unavailable", connector: control.connector, stage: control.stage },
		);
	}
	if (
		typeof invocation.binary !== "string" ||
		invocation.binary.length === 0 ||
		invocation.binary.includes("/") ||
		invocation.binary.includes("\\") ||
		SHELL_META_PATTERN.test(invocation.binary)
	) {
		return fail("INVALID_INPUT", "process binary must be a bare tool name", {
			reason: "invalid_process_binary",
			connector: control.connector,
		});
	}
	if (!Array.isArray(invocation.argv) || invocation.argv.length > 128) {
		return fail("INVALID_INPUT", "process argv must be a bounded array", {
			reason: "invalid_process_argv",
			connector: control.connector,
		});
	}
	for (const arg of invocation.argv) {
		if (
			typeof arg !== "string" ||
			arg.length === 0 ||
			arg.length > 8192 ||
			arg.includes("\u0000") ||
			hasControlChars(arg)
		) {
			return fail("INVALID_INPUT", "process argv contains an invalid argument", {
				reason: "invalid_process_argv_item",
				connector: control.connector,
			});
		}
	}
	if (typeof invocation.cwd !== "string" || !isAbsolute(invocation.cwd) || hasControlChars(invocation.cwd)) {
		return fail("INVALID_INPUT", "process cwd must be an absolute path", {
			reason: "invalid_process_cwd",
			connector: control.connector,
		});
	}
	const timeoutMs = invocation.timeoutMs;
	const maxOutputBytes = invocation.maxOutputBytes;
	if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600_000) {
		return fail("INVALID_INPUT", "process timeoutMs is out of bounds", {
			reason: "invalid_process_timeout",
			connector: control.connector,
		});
	}
	if (!Number.isInteger(maxOutputBytes) || maxOutputBytes <= 0 || maxOutputBytes > 16_777_216) {
		return fail("INVALID_INPUT", "process maxOutputBytes is out of bounds", {
			reason: "invalid_process_output_cap",
			connector: control.connector,
		});
	}
	if (!isRecord(invocation.env)) {
		return fail("INVALID_INPUT", "process env must be an object", {
			reason: "invalid_process_env",
			connector: control.connector,
		});
	}
	for (const [key, value] of Object.entries(invocation.env)) {
		if (typeof value !== "string" || value.includes("\u0000") || hasControlChars(value)) {
			return fail("INVALID_INPUT", "process env values must be bounded strings", {
				reason: "invalid_process_env",
				connector: control.connector,
				key,
			});
		}
	}

	if (invocation.stdin !== undefined) {
		if (typeof invocation.stdin !== "string" || Buffer.byteLength(invocation.stdin, "utf8") > 1_048_576) {
			return fail("INVALID_INPUT", "process stdin content is invalid or exceeds 1 MiB", {
				reason: "invalid_process_stdin",
				connector: control.connector,
			});
		}
	}
	let raw: unknown;
	try {
		raw = await port.run({
			binary: invocation.binary,
			argv: [...invocation.argv],
			cwd: invocation.cwd,
			timeoutMs,
			maxOutputBytes,
			env: { ...invocation.env },
			...(control.connector === "ssh" && control.terminalAlias ? { terminalAlias: control.terminalAlias } : {}),
			...(invocation.rawBytes ? { rawBytes: true } : {}),
			...(invocation.stdin !== undefined ? { stdin: invocation.stdin } : {}),
		});
	} catch (error) {
		if (control.connector === "ssh") {
			const [category, message] = sshDiagnostic(error instanceof Error ? error.message : "");
			return fail(
				"IO_FAILED",
				message,
				{ reason: "process_run_failed", category, connector: "ssh", stage: control.stage },
				control.sideEffect ? "unknown" : "not_committed",
			);
		}
		return fail(
			"IO_FAILED",
			`${control.connector} process failed to run: ${error instanceof Error ? error.message : String(error)}`,
			{ reason: "process_run_failed", connector: control.connector, stage: control.stage },
			control.sideEffect ? "unknown" : "not_committed",
		);
	}
	if (!isRecord(raw) || typeof raw.ok !== "boolean") {
		return fail(
			"IO_FAILED",
			`${control.connector} process port returned an invalid result`,
			{ reason: "invalid_process_port_result", connector: control.connector, stage: control.stage },
			control.sideEffect ? "unknown" : "not_committed",
		);
	}
	if (raw.ok === false) {
		const rawError = isRecord(raw.error) ? raw.error : {};
		const code = typeof rawError.code === "string" ? rawError.code : "IO_FAILED";
		const message = typeof rawError.message === "string" ? rawError.message : "process port failed";
		const details = isRecord(rawError.details) ? rawError.details : {};
		const outcome =
			raw.outcome === "unknown"
				? "unknown"
				: control.sideEffect && code !== "DISABLED" && code !== "UNAUTHORIZED"
					? "unknown"
					: "not_committed";
		if (control.connector === "ssh") {
			const timeout = details.reason === "process_timeout";
			const denied = code === "UNAUTHORIZED" || code === "PATH_DENIED" || code === "DISABLED";
			const [category, safeMessage] = timeout
				? ["timeout", "SSH timed out. Remote completion is unknown."]
				: denied
					? ["host_policy", "SSH blocked by local host policy."]
					: details.reason === "spawn_failed"
						? ["spawn", "The host could not start OpenSSH."]
						: sshDiagnostic(message);
			return fail(
				denied || code === "INVALID_INPUT" ? code : "IO_FAILED",
				safeMessage,
				{
					reason: timeout ? "process_timeout" : "process_run_failed",
					category,
					connector: "ssh",
					stage: control.stage,
					...(timeout ? { timeoutMs } : {}),
				},
				outcome,
			);
		}
		return failResult(
			{
				code: (code === "DISABLED" || code === "UNAUTHORIZED" || code === "PATH_DENIED" || code === "INVALID_INPUT"
					? code
					: "IO_FAILED") as any,
				message,
				details: { ...details, connector: control.connector, stage: control.stage },
			},
			outcome,
		);
	}
	const data = raw.data;
	if (
		!isRecord(data) ||
		(data.code !== null && typeof data.code !== "number") ||
		(data.signal !== null && typeof data.signal !== "string") ||
		typeof data.stdout !== "string" ||
		typeof data.stderr !== "string" ||
		typeof data.truncated !== "boolean" ||
		typeof data.durationMs !== "number"
	) {
		return fail(
			"IO_FAILED",
			`${control.connector} process returned an invalid result shape`,
			{ reason: "invalid_process_result", connector: control.connector, stage: control.stage },
			control.sideEffect ? "unknown" : "not_committed",
		);
	}
	const result = {
		code: data.code as number | null,
		signal: data.signal as string | null,
		stdout: data.stdout,
		stderr: data.stderr,
		truncated: data.truncated,
		durationMs: data.durationMs,
	};
	if (result.truncated) {
		return fail(
			"IO_FAILED",
			`${control.connector} process output was truncated`,
			{
				reason: "process_output_truncated",
				connector: control.connector,
				stage: control.stage,
				maxOutputBytes,
			},
			control.sideEffect ? "unknown" : "not_committed",
		);
	}
	const outputBytes =
		Buffer.byteLength(result.stdout, invocation.rawBytes ? "latin1" : "utf8") +
		Buffer.byteLength(result.stderr, "utf8");
	if (outputBytes > maxOutputBytes) {
		return fail(
			"IO_FAILED",
			`${control.connector} process output exceeded ${maxOutputBytes} bytes`,
			{
				reason: "process_output_limit_exceeded",
				connector: control.connector,
				stage: control.stage,
				maxOutputBytes,
				observedBytes: outputBytes,
			},
			control.sideEffect ? "unknown" : "not_committed",
		);
	}
	const allowed = control.allowExitCodes ?? [0];
	if (result.code === null) {
		return fail(
			"IO_FAILED",
			`${control.connector} process returned no exit code`,
			{
				reason: "process_no_exit_code",
				connector: control.connector,
				stage: control.stage,
				signal: result.signal,
			},
			control.sideEffect ? "unknown" : "not_committed",
		);
	}
	if (!allowed.includes(result.code)) {
		const diagnostic =
			control.connector === "ssh" ? sshDiagnostic(result.stderr, result.code, control.terminalAlias) : undefined;
		return fail(
			"IO_FAILED",
			diagnostic?.[1] ?? `${control.connector} process exited with disallowed code ${result.code}`,
			{
				...(diagnostic ? { category: diagnostic[0] } : {}),
				reason: "process_exit_code_not_allowed",
				connector: control.connector,
				stage: control.stage,
				exitCode: result.code,
				signal: result.signal,
			},
			control.sideEffect ? "unknown" : "not_committed",
		);
	}
	return okRead(result);
}
