// SSH outside-workspace connector (Lean Full-Capability v2 Lane B).
//
// Permission model is frozen in engine/contracts/connectors.ts:
//   allow:   status, srvstatus, read, plan, list_plans
//   approve: write, upload, download, approve, execute, update_md
//   deny:    unknown actions / arbitrary model-assembled shell commands
//
// The engine NEVER spawns processes, reads private keys, or touches global
// ~/.ssh/config. It validates a fixed target alias from config, builds a fixed
// invocation through the host-injected HostProcessPort, and supports two
// explicit config modes:
//   - isolated-config (default when isolatedConfigPath is set):
//     `ssh -F <isolatedConfigPath> -o BatchMode=yes ...`
//   - host-configured (hostConfigured=true without isolatedConfigPath):
//     static targets use explicit host/user/port with -F /dev/null. Terminal
//     targets use the original alias with no -F so OpenSSH applies its own config.
// If both are configured, isolatedConfigPath takes priority (keeps -F).
// Writes/uploads/downloads go through a plan -> approve -> execute ledger under
// state/.workflow/connectors/server-actions/<id>.json. Fixed read-only
// srvstatus.sh is the sole no-approval remote exception (zero args, timeout and
// output caps, append-only audit under state/.workflow/connectors/ssh-audit.jsonl).
//
// Real cluster/network/SSH effects are BLOCKED offline; tests use mock ports.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import * as nodeFs from "node:fs";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import {
	type HostProcessPort,
	isPortDisabled,
	SRVSTATUS_SCRIPT,
	SSH_ACTION_PERMISSIONS,
	SSH_ACTIONS,
	type SshAction,
	type SshPlanRecord,
	type SshTargetConfig,
} from "../contracts/connectors.ts";
import { type ClockPort, type WorkflowError, WorkflowOperationError, type WorkflowResult } from "../contracts/ports.ts";
import { resolveNoSymlinkProjectPath } from "../derivation/fs-tx.ts";
import {
	closeSync,
	existsSync,
	fsyncSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	unlinkSync,
	writeSync,
} from "../files.ts";
import { fail, failFromError, failResult, okCommitted, okRead } from "../result.ts";
import { computeDigest } from "../state/owner.ts";
import {
	canonicalJson,
	ensurePrivateDir,
	formatJson,
	resolveStoragePaths,
	type StoragePaths,
	sanitizeRelativePath,
	writeFileAtomic,
} from "../storage/index.ts";
import {
	CONTROL_CHAR_PATTERN,
	inspectSafeFile,
	isRecord,
	projectRootReal,
	runHostProcess,
	SAFE_ID_PATTERN,
	SAFE_PLAN_ID_PATTERN,
	sha256Prefixed,
	sshDiagnostic,
} from "./common.ts";

export const SSH_AUDIT_RELATIVE_PATH = "state/.workflow/connectors/ssh-audit.jsonl";

export const SSH_SERVER_ACTIONS_DIR_RELATIVE = "state/.workflow/connectors/server-actions";

export const SSH_APPROVAL_LEDGER_SCHEMA_VERSION = "pg-server-plan-1" as const;

const PLAN_STATUSES = ["planned", "approved", "executing", "executed", "cancelled", "failed", "unknown"] as const;

export type SshPlanStatus = (typeof PLAN_STATUSES)[number];

export interface SshPlanRecordExt extends Omit<SshPlanRecord, "status"> {
	readonly status: SshPlanStatus;
	readonly planDigest?: string;
	readonly fingerprint?: string;
	readonly receipt?: string;
	readonly remoteCommands?: readonly (readonly string[])[];
	readonly managedSection?: string;
	readonly managedLine?: number;
	readonly targetHost?: string;
	readonly backupRemotePath?: string;
	readonly approvalMac?: string;
}

const SAFE_REMOTE_PATH_PATTERN = /^[A-Za-z0-9._+/-]+$/;

const MAX_PLAN_RECORDS = 512;

const MAX_AUDIT_READ_BYTES = 1_048_576;

const MAX_UPDATE_MD_BYTES = 65_536;

const MAX_REMOTE_PATH_LENGTH = 512;

const SHA256_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

const REMOTE_TOKEN_PATTERN = /^(?:~\/)?[A-Za-z0-9._+:=/@-]+$/;

const REMOTE_PATH_SEGMENT_PATTERN = /^[A-Za-z0-9._+-]+$/;

const SAFE_SCRIPT_PATH_PATTERN = /^(?:~\/)?[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)*$/;

const SAFE_MANAGED_SECTION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const APPROVAL_MAC_PATTERN = /^hmac-sha256:[0-9a-f]{64}$/;

const SSH_APPROVAL_CONSUMED_FILENAME = "ssh-approval-consumed.json";

const HOST_PATTERN = /^[A-Za-z0-9._:[\]-]+$/;

const SENSITIVE_PATH_SEGMENTS = new Set([
	".ssh",
	".gnupg",
	".aws",
	".kube",
	".docker",
	".azure",
	".netrc",
	".git-credentials",
	".npmrc",
	".pypirc",
	".pgpass",
	".env",
	"secrets.json",
	"secret.json",
	"authorized_keys",
	"authorized_keys2",
	"known_hosts",
	"known_hosts.old",
	"config.json",
]);

const SENSITIVE_FILE_PATTERN =
	/^(?:id_(?:rsa|dsa|ecdsa|ed25519|xmss|putty)(?:\.pub)?|.*_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:pem|key|ppk|p12|pfx|jks|keystore)|\.netrc|_netrc|\.git-credentials)$/i;

const SHELL_INTERPRETER_BINARIES = new Set([
	"sh",
	"bash",
	"zsh",
	"dash",
	"fish",
	"ksh",
	"csh",
	"tcsh",
	"pwsh",
	"powershell",
	"cmd",
	"env",
	"xargs",
	"sudo",
	"su",
	"ssh",
	"scp",
	"sftp",
	"rsync",
	"telnet",
	"nc",
]);

const MAX_ISOLATED_CONFIG_BYTES = 1_048_576;

const MAX_TRANSFER_CONTENT_BYTES = 256 * 1024;

const MAX_PROCESS_OUTPUT_BYTES = 256 * 1024;

const MAX_READONLY_SCRIPTS = 64;

const SSH_FIXED_OPTIONS = [
	"-o",
	"BatchMode=yes",
	"-o",
	"StrictHostKeyChecking=yes",
	"-o",
	"ConnectTimeout=15",
	"-o",
	"ServerAliveInterval=15",
	"-o",
	"ServerAliveCountMax=2",
	"-o",
	"PasswordAuthentication=no",
] as const;

const SSH_DEFAULT_TIMEOUT_MS = 30_000;

const SSH_EXECUTE_TIMEOUT_MS = 60_000;

const PLANTABLE_ACTIONS: readonly SshAction[] = ["write", "upload", "download", "execute", "update_md"];

export interface SshTargetConfigLike extends SshTargetConfig {
	/** Optional mock/synthetic host identity included in the target fingerprint. */
	readonly hostIdentity?: string;
	/** Optional fixed ssh options included in the target fingerprint. */
	readonly options?: readonly string[];
}

export interface SshReadOnlyScriptRegistration {
	readonly alias: string;
	readonly projectRoot?: string;
	readonly scriptSha256: string;
	readonly allowedArgs?: readonly string[];
	readonly scriptPath?: string;
	readonly host?: string;
	readonly user?: string | null;
	readonly port?: number | null;
	readonly fingerprint?: string;
	readonly targetFingerprint?: string;
	readonly description?: string;
}

export interface SshConfigLike {
	readonly terminalAlias?: boolean;
	readonly enabled: boolean;
	readonly isolatedConfigPath?: string;
	readonly hostConfigured?: boolean;
	readonly targets?: readonly SshTargetConfigLike[];
	readonly readOnlyScripts?: readonly SshReadOnlyScriptRegistration[];
}

export type SshConfigModeName = "isolated-config" | "host-configured";

export interface SshPlanSummary {
	readonly id: string;
	readonly target: string;
	readonly action: string;
	readonly status: string;
	readonly planClass: string;
	readonly summary: string;
	readonly createdAt: string;
	readonly approvedAt?: string;
	readonly result?: string;
	readonly fileHash?: string;
	readonly submission?: ReturnType<typeof submission>;
	readonly error?: string;
	readonly planDigest?: string;
	readonly fingerprint?: string;
	readonly receipt?: string;
}

export function isSshAction(action: unknown): action is SshAction {
	return typeof action === "string" && (SSH_ACTIONS as readonly string[]).includes(action);
}

function planRelativePath(planId: string): string {
	return `${SSH_SERVER_ACTIONS_DIR_RELATIVE}/${planId}.json`;
}

export function validatePlanRecord(value: unknown, expectedId?: string): SshPlanRecordExt {
	if (!isRecord(value)) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan record must be an object");
	}
	const allowed = new Set([
		"schemaVersion",
		"id",
		"createdAt",
		"target",
		"action",
		"planClass",
		"summary",
		"expectedEffect",
		"commands",
		"status",
		"remotePath",
		"localPath",
		"contentHash",
		"contentLength",
		"approvedBy",
		"approvedAt",
		"result",
		"planDigest",
		"fingerprint",
		"receipt",
		"remoteCommands",
		"managedSection",
		"managedLine",
		"targetHost",
		"backupRemotePath",
		"approvalMac",
	]);
	for (const key of Object.keys(value)) {
		if (!allowed.has(key)) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `unknown ssh plan record field: ${key}`);
		}
	}
	if (value.schemaVersion !== SSH_APPROVAL_LEDGER_SCHEMA_VERSION) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "unsupported ssh plan schemaVersion");
	}
	if (typeof value.id !== "string" || !SAFE_PLAN_ID_PATTERN.test(value.id)) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan id is invalid");
	}
	if (expectedId !== undefined && value.id !== expectedId) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan id does not match ledger filename");
	}
	if (
		typeof value.createdAt !== "string" ||
		value.createdAt.length === 0 ||
		value.createdAt.length > 64 ||
		CONTROL_CHAR_PATTERN.test(value.createdAt) ||
		Number.isNaN(Date.parse(value.createdAt))
	) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan createdAt is invalid");
	}
	if (typeof value.target !== "string" || !SAFE_ID_PATTERN.test(value.target)) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan target is invalid");
	}
	if (typeof value.action !== "string" || !isSshAction(value.action)) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan action is invalid");
	}
	if (
		typeof value.planClass !== "string" ||
		value.planClass.length === 0 ||
		value.planClass.length > 128 ||
		CONTROL_CHAR_PATTERN.test(value.planClass)
	) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan planClass is invalid");
	}
	if (typeof value.summary !== "string" || value.summary.length > 1000 || CONTROL_CHAR_PATTERN.test(value.summary)) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan summary is invalid");
	}
	if (
		typeof value.expectedEffect !== "string" ||
		value.expectedEffect.length > 1000 ||
		CONTROL_CHAR_PATTERN.test(value.expectedEffect)
	) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan expectedEffect is invalid");
	}
	if (
		!Array.isArray(value.commands) ||
		value.commands.length === 0 ||
		value.commands.length > 16 ||
		value.commands.some(
			(item) =>
				typeof item !== "string" || item.length === 0 || item.length > 512 || CONTROL_CHAR_PATTERN.test(item),
		)
	) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan commands are invalid");
	}
	if (typeof value.status !== "string" || !(PLAN_STATUSES as readonly string[]).includes(value.status)) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan status is invalid");
	}
	if (
		value.approvedBy !== undefined &&
		(typeof value.approvedBy !== "string" ||
			value.approvedBy.length > 200 ||
			CONTROL_CHAR_PATTERN.test(value.approvedBy))
	) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan approvedBy is invalid");
	}
	if (
		value.approvedAt !== undefined &&
		(typeof value.approvedAt !== "string" ||
			value.approvedAt.length === 0 ||
			value.approvedAt.length > 64 ||
			CONTROL_CHAR_PATTERN.test(value.approvedAt) ||
			Number.isNaN(Date.parse(value.approvedAt)))
	) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan approvedAt is invalid");
	}
	if (
		value.result !== undefined &&
		(typeof value.result !== "string" || value.result.length > 1000 || CONTROL_CHAR_PATTERN.test(value.result))
	) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan result is invalid");
	}
	if (
		value.remotePath !== undefined &&
		(typeof value.remotePath !== "string" ||
			value.remotePath.length === 0 ||
			value.remotePath.length > MAX_REMOTE_PATH_LENGTH ||
			!SAFE_REMOTE_PATH_PATTERN.test(value.remotePath))
	) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan remotePath is invalid");
	}
	if (
		value.localPath !== undefined &&
		(typeof value.localPath !== "string" ||
			value.localPath.length === 0 ||
			value.localPath.length > 500 ||
			CONTROL_CHAR_PATTERN.test(value.localPath))
	) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan localPath is invalid");
	}
	if (
		value.contentHash !== undefined &&
		(typeof value.contentHash !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value.contentHash))
	) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan contentHash is invalid");
	}
	if (
		value.contentLength !== undefined &&
		(typeof value.contentLength !== "number" ||
			!Number.isInteger(value.contentLength) ||
			value.contentLength < 0 ||
			value.contentLength >
				(value.action === "upload" || value.action === "download"
					? MAX_TRANSFER_CONTENT_BYTES
					: MAX_UPDATE_MD_BYTES))
	) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan contentLength is invalid");
	}
	for (const key of ["planDigest", "fingerprint", "receipt"] as const) {
		const field = value[key];
		if (field !== undefined && (typeof field !== "string" || !SHA256_DIGEST_PATTERN.test(field))) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `ssh plan ${key} is invalid`);
		}
	}
	if (value.remoteCommands !== undefined) {
		if (
			!Array.isArray(value.remoteCommands) ||
			value.remoteCommands.length === 0 ||
			value.remoteCommands.length > 16 ||
			value.remoteCommands.some(
				(command) =>
					!Array.isArray(command) ||
					command.length === 0 ||
					command.length > 64 ||
					command.some(
						(token) =>
							typeof token !== "string" ||
							token.length === 0 ||
							token.length > 2048 ||
							CONTROL_CHAR_PATTERN.test(token) ||
							!/^[A-Za-z0-9._+:=/@~-]+$/.test(token),
					),
			)
		) {
			throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan remoteCommands are invalid");
		}
	}
	if (
		value.managedSection !== undefined &&
		(typeof value.managedSection !== "string" || !SAFE_MANAGED_SECTION_PATTERN.test(value.managedSection))
	) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan managedSection is invalid");
	}
	if (
		value.managedLine !== undefined &&
		(typeof value.managedLine !== "number" ||
			!Number.isInteger(value.managedLine) ||
			value.managedLine < 1 ||
			value.managedLine > 1_000_000)
	) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan managedLine is invalid");
	}
	if (
		value.targetHost !== undefined &&
		(typeof value.targetHost !== "string" ||
			value.targetHost.length === 0 ||
			value.targetHost.length > 253 ||
			CONTROL_CHAR_PATTERN.test(value.targetHost) ||
			!HOST_PATTERN.test(value.targetHost))
	) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan targetHost is invalid");
	}
	if (
		value.backupRemotePath !== undefined &&
		(typeof value.backupRemotePath !== "string" ||
			value.backupRemotePath.length === 0 ||
			value.backupRemotePath.length > MAX_REMOTE_PATH_LENGTH ||
			value.backupRemotePath.startsWith("/") ||
			value.backupRemotePath.includes("\\") ||
			value.backupRemotePath.split("/").some((segment) => segment === "" || segment === "." || segment === "..") ||
			!SAFE_REMOTE_PATH_PATTERN.test(value.backupRemotePath) ||
			isSensitiveRelativePath(value.backupRemotePath))
	) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan backupRemotePath is invalid");
	}
	if (
		value.approvalMac !== undefined &&
		(typeof value.approvalMac !== "string" || !APPROVAL_MAC_PATTERN.test(value.approvalMac))
	) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh plan approvalMac is invalid");
	}
	return {
		schemaVersion: SSH_APPROVAL_LEDGER_SCHEMA_VERSION,
		id: value.id,
		createdAt: value.createdAt,
		target: value.target,
		action: value.action as SshAction,
		planClass: value.planClass,
		summary: value.summary,
		expectedEffect: value.expectedEffect,
		commands: [...(value.commands as string[])],
		status: value.status as SshPlanStatus,
		...(typeof value.remotePath === "string" ? { remotePath: value.remotePath } : {}),
		...(typeof value.localPath === "string" ? { localPath: value.localPath } : {}),
		...(typeof value.contentHash === "string" ? { contentHash: value.contentHash } : {}),
		...(typeof value.contentLength === "number" ? { contentLength: value.contentLength } : {}),
		...(typeof value.approvedBy === "string" ? { approvedBy: value.approvedBy } : {}),
		...(typeof value.approvedAt === "string" ? { approvedAt: value.approvedAt } : {}),
		...(typeof value.result === "string" ? { result: value.result } : {}),
		...(typeof value.planDigest === "string" ? { planDigest: value.planDigest } : {}),
		...(typeof value.fingerprint === "string" ? { fingerprint: value.fingerprint } : {}),
		...(typeof value.receipt === "string" ? { receipt: value.receipt } : {}),
		...(Array.isArray(value.remoteCommands)
			? { remoteCommands: (value.remoteCommands as string[][]).map((command) => [...command]) }
			: {}),
		...(typeof value.managedSection === "string" ? { managedSection: value.managedSection } : {}),
		...(typeof value.managedLine === "number" ? { managedLine: value.managedLine } : {}),
		...(typeof value.targetHost === "string" ? { targetHost: value.targetHost } : {}),
		...(typeof value.backupRemotePath === "string" ? { backupRemotePath: value.backupRemotePath } : {}),
		...(typeof value.approvalMac === "string" ? { approvalMac: value.approvalMac } : {}),
	};
}

export function readPlanRecord(
	paths: StoragePaths,
	planId: string,
): WorkflowResult<{ readonly plan: SshPlanRecordExt; readonly rawHash: string }> {
	try {
		if (!SAFE_PLAN_ID_PATTERN.test(planId)) {
			return fail("INVALID_INPUT", "ssh planId is invalid", {
				field: "planId",
			});
		}
		const inspected = inspectSafeFile(paths, planRelativePath(planId));
		if (!inspected.exists) {
			return fail("NOT_FOUND", `ssh plan not found: ${planId}`, {
				reason: "ssh_plan_not_found",
			});
		}
		const raw = readFileSync(inspected.absolutePath, "utf8");
		if (raw.length > 65_536) {
			return fail("SCHEMA_INVALID", "ssh plan file exceeds maximum size");
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch (error) {
			return fail(
				"STATE_CORRUPT",
				`ssh plan file is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const plan = validatePlanRecord(parsed, planId);
		return okRead({ plan, rawHash: sha256Prefixed(raw) });
	} catch (error) {
		return failFromError(error);
	}
}

// Only classify an exact scheduler row. A parent, step, heading or
// similarly numbered job is never enough to establish completion.
function schedulerState(scheduler: unknown, job: string, output: string) {
	const lines = output.split(/\r?\n/);
	const state =
		scheduler === "slurm"
			? lines
					.map((l) => l.split("|"))
					.find((cols) => cols[0]?.trim() === job)?.[5]
					?.trim()
			: output
					.split(/(?=^Job Id:)/m)
					.find((block) => block.split("\n")[0]?.trim() === "Job Id: " + job)
					?.match(/^\s*job_state\s*=\s*(\w+)/m)?.[1];
	if (!state) return "unknown";
	if (["PENDING", "Q", "H", "W"].includes(state)) return "queued";
	if (["RUNNING", "R"].includes(state)) return "running";
	if (["COMPLETED", "FAILED", "CANCELLED", "TIMEOUT", "F", "C"].includes(state)) return "exited";
	return "unknown";
}
const jobPattern = /^\d+(?:[._][A-Za-z0-9.-]+)?$/;
function submission(plan: SshPlanRecordExt) {
	const argv = plan.remoteCommands?.length === 1 ? plan.remoteCommands[0] : undefined;
	if (
		!argv ||
		plan.action !== "execute" ||
		!["sbatch", "qsub"].includes(argv[0]!) ||
		!["executed", "executing", "unknown", "failed"].includes(plan.status)
	)
		return;
	const scheduler = argv[0] === "sbatch" ? "slurm" : "pbs";
	const result = plan.result?.split(" ");
	const jobId =
		plan.status === "executed" &&
		result?.[0] === "submission" &&
		result[1] === "receipt" &&
		result[2] === argv[0] &&
		result[4] === "on" &&
		result[5] === plan.target &&
		jobPattern.test(result[3] ?? "")
			? result[3]
			: undefined;
	const index = argv.indexOf(scheduler === "slurm" ? "-D" : "-d");
	const dir =
		index > 0
			? argv[index + 1]
			: scheduler === "slurm"
				? argv.find((a) => a.startsWith("--chdir="))?.slice(8)
				: undefined;
	const observedAt = jobId && result?.[6] && !Number.isNaN(Date.parse(result[6])) ? result[6] : undefined;
	return {
		planId: plan.id,
		alias: plan.target,
		scheduler,
		jobId,
		status: jobId ? "submitted" : "unknown",
		observedAt,
		plannedAt: plan.createdAt,
		remoteDirectory: dir && SAFE_REMOTE_PATH_PATTERN.test(dir) && dir.length < 256 ? dir : null,
		parametersHash: sha256Prefixed(JSON.stringify(argv)),
		binding: plan.fingerprint,
		source: planRelativePath(plan.id),
		artifactsVerified: false,
		retryAllowed: false,
	};
}

// Local evidence only. A consumed grant is not evidence of a live or finished job.
export function resumeSshJobs(paths: StoragePaths): {
	remoteJobs?: ReturnType<typeof projectReceipts>;
	remoteJobsNote?: string;
} {
	const { plans, errors } = listPlanSummaries(paths);
	const rows = projectReceipts(paths, plans);
	if (!rows.length && !errors.length) return {};
	return {
		remoteJobs: rows.slice(0, 8),
		remoteJobsNote:
			"Project submissions · local receipts only. Check via SSH list_plans / srvstatus on request. Never resubmit on uncertainty." +
			(rows.length > 8 ? " More receipts in ledger." : "") +
			(errors.length ? " Incomplete ledger." : ""),
	};
}
function projectReceipts(paths: StoragePaths, plans: SshPlanSummary[]) {
	const rows = plans.flatMap((p) => (p.submission ? [p.submission] : []));
	for (const e of readSshAuditSummary(paths).recent) {
		if (
			!e.jobId ||
			!e.planId ||
			!SAFE_ID_PATTERN.test(e.target) ||
			Number.isNaN(Date.parse(e.at)) ||
			e.outcome !== "executed"
		)
			continue;
		const prior = rows.find((r) => r.planId === e.planId && r.alias === e.target);
		if (prior?.jobId === e.jobId) {
			prior.observedAt = e.at;
			continue;
		}
		if (e.summaryUpdated === false) {
			if (prior && !prior.jobId) rows.splice(rows.indexOf(prior), 1);
			rows.push({
				planId: e.planId,
				alias: e.target,
				jobId: e.jobId,
				scheduler: e.scheduler ?? "unknown",
				status: "submitted",
				observedAt: e.at,
				source: SSH_AUDIT_RELATIVE_PATH,
				artifactsVerified: false,
				retryAllowed: false,
				remoteDirectory: null,
				parametersHash: "unknown",
				binding: undefined,
				plannedAt: e.at,
			});
		}
	}
	return rows.sort((a, b) => (b.observedAt ?? b.plannedAt).localeCompare(a.observedAt ?? a.plannedAt));
}

export function listPlanSummaries(paths: StoragePaths): {
	readonly plans: SshPlanSummary[];
	readonly errors: string[];
	readonly ids: string[];
} {
	const plans: SshPlanSummary[] = [];
	const errors: string[] = [];
	const ids: string[] = [];
	const dir = join(paths.projectRoot, ...SSH_SERVER_ACTIONS_DIR_RELATIVE.split("/"));
	try {
		const dirStats = lstatSync(dir);
		if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
			errors.push("server-actions ledger path is not a safe directory");
			return { plans, errors, ids };
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { plans, errors, ids };
		errors.push("failed to inspect server-actions ledger directory");
		return { plans, errors, ids };
	}
	let entries: string[];
	try {
		entries = readdirSync(dir)
			.filter((name) => name.endsWith(".json"))
			.sort();
	} catch {
		errors.push("failed to read server-actions ledger directory");
		return { plans, errors, ids };
	}
	if (entries.length > MAX_PLAN_RECORDS) errors.push("Older plans omitted by ledger limit");
	for (const name of entries.slice(-MAX_PLAN_RECORDS)) {
		const id = name.slice(0, -".json".length);
		if (!SAFE_PLAN_ID_PATTERN.test(id)) {
			errors.push(`ignored invalid ledger filename: ${name}`);
			continue;
		}
		ids.push(id);
		const read = readPlanRecord(paths, id);
		if (!read.ok) {
			errors.push(`${id}: ${read.error.message}`);
			continue;
		}
		const plan = read.data.plan;
		const job = submission(plan);
		plans.push({
			...(job ? { submission: job } : {}),
			id: plan.id,
			target: plan.target,
			action: plan.action,
			status: plan.status,
			planClass: plan.planClass,
			summary: plan.summary,
			createdAt: plan.createdAt,
			...(plan.approvedAt !== undefined ? { approvedAt: plan.approvedAt } : {}),
			...(plan.result !== undefined ? { result: plan.result } : {}),
			fileHash: read.data.rawHash,
			...(plan.planDigest !== undefined ? { planDigest: plan.planDigest } : {}),
			...(plan.fingerprint !== undefined ? { fingerprint: plan.fingerprint } : {}),
			...(plan.receipt !== undefined ? { receipt: plan.receipt } : {}),
		});
	}
	return { plans, errors, ids };
}

export function readSshAuditSummary(paths: StoragePaths): {
	readonly count: number;
	readonly outcomes: Readonly<Record<string, number>>;
	readonly corruptLines: number;
	readonly recent: readonly {
		readonly at: string;
		readonly action: string;
		readonly target: string;
		readonly permission: string;
		readonly outcome: string;
		readonly planId?: string;
		readonly jobId?: string;
		readonly scheduler?: "slurm" | "pbs";
		readonly summaryUpdated?: false;
		readonly retryAllowed?: false;
	}[];
} {
	try {
		const inspected = inspectSafeFile(paths, SSH_AUDIT_RELATIVE_PATH);
		if (!inspected.exists) return { count: 0, outcomes: {}, corruptLines: 0, recent: [] };
		const fd = openSync(inspected.absolutePath, "r");
		let text: string;
		try {
			const size = nodeFs.fstatSync(fd).size;
			const data = Buffer.alloc(Math.min(size, MAX_AUDIT_READ_BYTES));
			const n = readSync(fd, data, 0, data.length, size - data.length);
			text = data.toString("utf8", 0, n);
		} finally {
			closeSync(fd);
		}
		const outcomes: Record<string, number> = {};
		const recent: ReturnType<typeof readSshAuditSummary>["recent"][number][] = [];
		let count = 0;
		let corruptLines = 0;
		for (const rawLine of text.split("\n")) {
			const line = rawLine.trim();
			if (line.length === 0) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				corruptLines += 1;
				continue;
			}
			if (
				!isRecord(parsed) ||
				typeof parsed.action !== "string" ||
				typeof parsed.target !== "string" ||
				typeof parsed.outcome !== "string" ||
				typeof parsed.at !== "string" ||
				typeof parsed.permission !== "string"
			) {
				corruptLines += 1;
				continue;
			}
			count += 1;
			outcomes[parsed.outcome] = (outcomes[parsed.outcome] ?? 0) + 1;
			recent.push({
				at: parsed.at,
				action: parsed.action,
				target: parsed.target,
				permission: parsed.permission,
				outcome: parsed.outcome,
				...(parsed.outcome === "executed" && parsed.reason === "plan_update_failed"
					? ({ summaryUpdated: false, retryAllowed: false } as const)
					: {}),
				...(typeof parsed.planId === "string" && SAFE_PLAN_ID_PATTERN.test(parsed.planId)
					? { planId: parsed.planId }
					: {}),
				...(parsed.scheduler === "slurm" || parsed.scheduler === "pbs" ? { scheduler: parsed.scheduler } : {}),
				...(typeof parsed.jobId === "string" && jobPattern.test(parsed.jobId) ? { jobId: parsed.jobId } : {}),
			});
		}
		return { count, outcomes, corruptLines, recent: recent.slice(-10) };
	} catch {
		return { count: 0, outcomes: {}, corruptLines: 0, recent: [] };
	}
}

export function inspectSshLocal(
	paths: StoragePaths | null,
	config: SshConfigLike | undefined,
	port: HostProcessPort | undefined,
): Record<string, unknown> {
	const warnings: string[] = [];
	let isolatedConfigPresent = false;
	if (config?.isolatedConfigPath !== undefined) {
		try {
			const stats = lstatSync(config.isolatedConfigPath);
			isolatedConfigPresent = stats.isFile() && !stats.isSymbolicLink();
		} catch {
			isolatedConfigPresent = false;
		}
	}
	let plans: SshPlanSummary[] = [];
	let planErrors: string[] = [];
	let audit: ReturnType<typeof readSshAuditSummary> = {
		count: 0,
		outcomes: {},
		corruptLines: 0,
		recent: [],
	};
	if (paths) {
		const listed = listPlanSummaries(paths);
		plans = listed.plans;
		planErrors = listed.errors;
		warnings.push(...listed.errors);
		audit = readSshAuditSummary(paths);
	}
	const hostConfigured = config?.hostConfigured === true;
	const isolatedConfigConfigured = Boolean(config?.isolatedConfigPath);
	const sshConfigMode: SshConfigModeName | "unconfigured" = isolatedConfigConfigured
		? "isolated-config"
		: hostConfigured
			? "host-configured"
			: "unconfigured";
	return {
		name: "ssh",
		configEnabled: config?.enabled === true,
		portAvailable: !isPortDisabled(port),
		sshConfigMode,
		hostConfigured,
		isolatedConfigConfigured,
		isolatedConfigPresent: isolatedConfigPresent,
		isolatedConfigReadableFile: isolatedConfigPresent,
		isolatedConfigPath: config?.isolatedConfigPath ?? null,
		targets: (config?.targets ?? []).map((target) => ({
			alias: target.alias,
			host: target.host,
			...(target.user !== undefined ? { user: target.user } : {}),
			...(target.port !== undefined ? { port: target.port } : {}),
			...(target.description !== undefined ? { description: target.description } : {}),
		})),
		permissions: SSH_ACTION_PERMISSIONS,
		srvstatus: { script: SRVSTATUS_SCRIPT, allowedArgs: [] },
		plans: {
			count: plans.length,
			items: plans.slice(-20),
			errors: planErrors,
		},
		audit,
		warnings,
	};
}

// ---------------------------------------------------------------------------
// Injectable SSH action engine (0.0.10). All external effects go through a
// host-injected HostProcessPort; tests use a mock port and never contact a real
// server. Fixed bare `ssh` argv only; no shell strings and no real ~/.ssh reads.
// ---------------------------------------------------------------------------

export interface SshEngineContext {
	readonly projectRoot: string;
	/** Injectable agent directory; never read for keys/credentials/automation. */
	readonly agentDir?: string;
	readonly config?: SshConfigLike;
	readonly processPort?: HostProcessPort;
	readonly clock?: ClockPort;
	/** Host-injected secret used to HMAC-sign approvals; never persisted/logged. */
	readonly approvalKey?: string;
}

export interface SshStatusInput extends SshEngineContext {}

export interface SshListPlansInput extends SshEngineContext {
	readonly alias?: string;
	readonly status?: string;
}

export interface SshTargetInput extends SshEngineContext {
	readonly alias: string;
}

export interface SshReadInput extends SshTargetInput {
	readonly remotePath: string;
	readonly maxOutputBytes?: number;
}

export interface SshSrvStatusInput extends SshTargetInput {
	readonly scheduler?: unknown;
	readonly jobId?: unknown;
	readonly args?: readonly string[];
}

export interface SshReadOnlyScriptInput extends SshTargetInput {
	readonly scriptPath: string;
	readonly scriptSha256?: string;
	readonly args?: readonly string[];
}

export interface SshPlanInput extends SshEngineContext {
	readonly action: SshAction;
	readonly alias: string;
	readonly remotePath?: string;
	readonly localPath?: string;
	readonly content?: string;
	readonly commands?: readonly unknown[];
	readonly remoteCommands?: readonly unknown[];
	readonly planId?: string;
	readonly planClass?: string;
	readonly summary?: string;
	readonly expectedEffect?: string;
	readonly managedSection?: string;
	readonly line?: number;
}

export interface SshApproveInput extends SshEngineContext {
	readonly planId: string;
	readonly planDigest: string;
	readonly fingerprint?: string;
	readonly targetIdentity?: string;
	readonly targetFingerprint?: string;
	readonly approvedBy?: string;
}

export interface SshExecuteInput extends SshEngineContext {
	readonly planId: string;
	readonly planDigest: string;
	readonly receipt: string;
	readonly content?: string;
}

export type SshWriteInput = Omit<SshPlanInput, "action">;
export type SshUploadInput = Omit<SshPlanInput, "action">;
export type SshDownloadInput = Omit<SshPlanInput, "action">;
export type SshUpdateMdInput = Omit<SshPlanInput, "action">;

export interface SshInvocationModeInput {
	readonly isolatedConfigPath?: string;
	readonly hostConfigured?: boolean;
}

export interface SshBuiltInvocation {
	readonly binary: "ssh";
	readonly argv: readonly string[];
	readonly remoteArgv: readonly string[];
	readonly configMode: SshConfigModeName;
	readonly fixedOptions: readonly string[];
}

interface SshResolvedConfigMode {
	readonly mode: SshConfigModeName;
	readonly isolatedConfigPath?: string;
}

interface SshNormalizedReadOnlyScript {
	readonly alias: string;
	readonly projectRoot: string;
	readonly scriptPath: string | null;
	readonly scriptSha256: string;
	readonly allowedArgs: readonly string[];
	readonly host: string | null;
	readonly user: string | null;
	readonly port: number | null;
	readonly targetFingerprint: string | null;
	readonly description: string | null;
}

interface SshBaseContext {
	readonly rootReal: string;
	readonly paths: StoragePaths;
	readonly config: SshConfigLike;
	readonly mode: SshResolvedConfigMode;
	readonly portHostIdentity: string | null;
}

interface SshTargetIdentity {
	readonly target: SshTargetConfigLike;
	readonly readOnlyScripts: readonly SshNormalizedReadOnlyScript[];
	readonly configDigest: string;
	readonly configDigestVerifiable: boolean;
	readonly baseBindingFingerprint: string;
	readonly identityAssurance: "host-configured-unverified" | "isolated-config-digest-bound";
	readonly fingerprint: string;
}

interface SshAuditInput {
	readonly scheduler?: "slurm" | "pbs";
	readonly action: string;
	readonly target: string;
	readonly permission: SshPermissionClass;
	readonly outcome: string;
	readonly planId?: string;
	readonly jobId?: string;
	readonly exitCode?: number | null;
	readonly reason?: string;
	readonly scriptSha256?: string;
	readonly backupPath?: string | null;
	readonly overwrote?: boolean;
}

type SshPermissionClass = "allow" | "approve" | "deny";

function normalizeIsoNow(clock: ClockPort | undefined): string {
	if (clock === undefined) return new Date().toISOString();
	if (!isRecord(clock) || typeof clock.now !== "function") {
		throw new WorkflowOperationError("INVALID_INPUT", "clock must provide now()");
	}
	const now = (clock as unknown as ClockPort).now();
	if (typeof now !== "string" || now.length === 0 || now.length > 64 || Number.isNaN(Date.parse(now))) {
		throw new WorkflowOperationError("INVALID_INPUT", "clock returned an invalid ISO timestamp");
	}
	return now;
}

function normalizeDigestField(raw: unknown, label: string): string {
	if (typeof raw !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a sha256 digest string`);
	}
	const value = raw.trim();
	if (/^[0-9a-f]{64}$/.test(value)) return `sha256:${value}`;
	if (!SHA256_DIGEST_PATTERN.test(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be sha256:<64 lowercase hex>`);
	}
	return value;
}

function normalizePlanId(raw: unknown): string {
	if (typeof raw !== "string" || !SAFE_PLAN_ID_PATTERN.test(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", "ssh planId is invalid", { field: "planId" });
	}
	return raw;
}

function normalizePlanText(raw: unknown, label: string, maxChars: number): string | undefined {
	if (raw === undefined) return undefined;
	if (
		typeof raw !== "string" ||
		raw.length === 0 ||
		raw.length > maxChars ||
		raw.includes("\u0000") ||
		CONTROL_CHAR_PATTERN.test(raw)
	) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a bounded string without control characters`);
	}
	return raw;
}

function isSafeRemoteToken(token: unknown): token is string {
	return (
		typeof token === "string" &&
		token.length > 0 &&
		token.length <= 2048 &&
		!token.includes("\u0000") &&
		!CONTROL_CHAR_PATTERN.test(token) &&
		!/\s/.test(token) &&
		REMOTE_TOKEN_PATTERN.test(token)
	);
}

function isSensitivePathSegment(segment: string): boolean {
	const lower = segment.toLowerCase();
	return (
		SENSITIVE_PATH_SEGMENTS.has(lower) ||
		SENSITIVE_FILE_PATTERN.test(segment) ||
		lower.startsWith(".ssh") ||
		lower.startsWith(".gnupg") ||
		lower.startsWith(".aws") ||
		lower.startsWith(".kube") ||
		lower.startsWith(".docker")
	);
}

function isSensitiveRelativePath(relativePath: string): boolean {
	const lower = relativePath.toLowerCase();
	if (relativePath.split("/").some(isSensitivePathSegment)) return true;
	if (
		/(^|\/)\.config\/(?:gcloud|gh|gh-cli|hub|azure)(\/|$)/.test(lower) ||
		/(^|\/)(?:credentials\.db|hosts\.yml)(\/|$)/.test(lower)
	) {
		return true;
	}
	return false;
}

function assertPathNotSensitive(relativePath: string, label: string): void {
	if (isSensitiveRelativePath(relativePath)) {
		throw new WorkflowOperationError(
			"PATH_DENIED",
			`${label} references sensitive authentication material or credential path (denied)`,
			{ reason: "sensitive_path_denied" },
		);
	}
}

export function normalizeRemoteRelativePath(raw: unknown, label: string): string {
	if (typeof raw !== "string" || raw.length === 0) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must be a non-empty relative path`);
	}
	if (raw.length > MAX_REMOTE_PATH_LENGTH) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} exceeds ${MAX_REMOTE_PATH_LENGTH} chars`);
	}
	if (raw.includes("\u0000") || CONTROL_CHAR_PATTERN.test(raw)) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must not contain control characters or NUL`);
	}
	if (raw.includes("\\") || raw.startsWith("/") || raw.startsWith("~") || raw.includes("://")) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must be a relative path inside the remote home/tree`);
	}
	const segments = raw.split("/");
	if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must not contain empty, "." or ".." segments`);
	}
	if (segments.some((segment) => !REMOTE_PATH_SEGMENT_PATTERN.test(segment))) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} contains unsafe or shell metacharacter characters`);
	}
	const normalized = segments.join("/");
	assertPathNotSensitive(normalized, label);
	return normalized;
}

export function normalizeLocalRelativePath(raw: unknown, label: string): string {
	if (typeof raw !== "string" || raw.length === 0 || raw.length > 500) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must be a bounded relative path`);
	}
	if (raw.includes("\u0000") || CONTROL_CHAR_PATTERN.test(raw)) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must not contain control characters or NUL`);
	}
	if (/[`$]/.test(raw)) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must not contain shell expansion characters`);
	}
	try {
		const normalized = sanitizeRelativePath(raw);
		assertPathNotSensitive(normalized, label);
		return normalized;
	} catch {
		if (raw !== undefined) {
			// Preserve explicit PATH_DENIED from sensitive-path rejection.
			try {
				const normalized = sanitizeRelativePath(raw as string);
				assertPathNotSensitive(normalized, label);
			} catch (inner) {
				if (inner instanceof WorkflowOperationError && inner.details?.reason === "sensitive_path_denied") {
					throw inner;
				}
			}
		}
		throw new WorkflowOperationError("PATH_DENIED", `${label} must be a safe relative path`);
	}
}

function normalizeScriptRemotePath(raw: unknown, label: string): string {
	if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_REMOTE_PATH_LENGTH) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must be a bounded safe script path`);
	}
	if (raw.includes("\u0000") || CONTROL_CHAR_PATTERN.test(raw) || !SAFE_SCRIPT_PATH_PATTERN.test(raw)) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} is not a safe relative or ~/ script path`);
	}
	const segments = raw.split("/");
	if (segments.some((segment) => segment === "." || segment === ".." || segment.length === 0)) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must not contain traversal segments`);
	}
	if (raw.startsWith("~/") && raw === "~/") {
		throw new WorkflowOperationError("PATH_DENIED", `${label} is not a file path`);
	}
	const check = raw.startsWith("~/") ? raw.slice(2) : raw;
	assertPathNotSensitive(check, label);
	return raw;
}

function normalizeApprovedBy(raw: unknown): string {
	if (raw === undefined) return "user";
	if (typeof raw !== "string" || raw.trim().length === 0 || raw.length > 200 || CONTROL_CHAR_PATTERN.test(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", "approvedBy must be a bounded non-empty string");
	}
	return raw.trim();
}

function normalizeTargetValue(raw: unknown): SshTargetConfigLike {
	if (!isRecord(raw)) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh target config must be an object");
	}
	if (typeof raw.alias !== "string" || !SAFE_ID_PATTERN.test(raw.alias)) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh target alias is invalid");
	}
	if (
		typeof raw.host !== "string" ||
		raw.host.length === 0 ||
		raw.host.length > 253 ||
		CONTROL_CHAR_PATTERN.test(raw.host) ||
		!/^[A-Za-z0-9._:[\]-]+$/.test(raw.host)
	) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `ssh target ${raw.alias} host is invalid`);
	}
	let user: string | undefined;
	if (raw.user !== undefined) {
		if (
			typeof raw.user !== "string" ||
			raw.user.length === 0 ||
			raw.user.length > 64 ||
			!/^[A-Za-z0-9._-]+$/.test(raw.user)
		) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `ssh target ${raw.alias} user is invalid`);
		}
		user = raw.user;
	}
	let port: number | undefined;
	if (raw.port !== undefined) {
		if (typeof raw.port !== "number" || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65_535) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `ssh target ${raw.alias} port is invalid`);
		}
		port = raw.port;
	}
	let description: string | undefined;
	if (raw.description !== undefined) {
		if (
			typeof raw.description !== "string" ||
			raw.description.length > 200 ||
			raw.description.includes("\u0000") ||
			CONTROL_CHAR_PATTERN.test(raw.description)
		) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `ssh target ${raw.alias} description is invalid`);
		}
		description = raw.description;
	}
	let hostIdentity: string | undefined;
	if (raw.hostIdentity !== undefined) {
		if (
			typeof raw.hostIdentity !== "string" ||
			raw.hostIdentity.length === 0 ||
			raw.hostIdentity.length > 200 ||
			raw.hostIdentity.includes("\u0000") ||
			CONTROL_CHAR_PATTERN.test(raw.hostIdentity)
		) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `ssh target ${raw.alias} hostIdentity is invalid`);
		}
		hostIdentity = raw.hostIdentity;
	}
	let options: string[] | undefined;
	if (raw.options !== undefined) {
		if (!Array.isArray(raw.options) || raw.options.length > 16) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `ssh target ${raw.alias} options must be a bounded array`);
		}
		options = raw.options.map((option) => {
			if (!isSafeRemoteToken(option)) {
				throw new WorkflowOperationError("SCHEMA_INVALID", `ssh target ${raw.alias} option is invalid`);
			}
			return option as string;
		});
	}
	return {
		alias: raw.alias,
		host: raw.host,
		...(user !== undefined ? { user } : {}),
		...(port !== undefined ? { port } : {}),
		...(description !== undefined ? { description } : {}),
		...(hostIdentity !== undefined ? { hostIdentity } : {}),
		...(options !== undefined ? { options } : {}),
	};
}

function resolveConfigMode(config: SshConfigLike | undefined): SshResolvedConfigMode {
	if (!config || config.enabled !== true) {
		throw new WorkflowOperationError("DISABLED", "ssh connector is disabled or not configured (fail-closed)", {
			reason: "ssh_disabled",
		});
	}
	const isolated = config.isolatedConfigPath;
	if (isolated !== undefined && isolated !== null) {
		if (
			typeof isolated !== "string" ||
			isolated.length === 0 ||
			isolated.includes("\u0000") ||
			CONTROL_CHAR_PATTERN.test(isolated)
		) {
			throw new WorkflowOperationError("PATH_DENIED", "ssh isolatedConfigPath is invalid");
		}
		if (!isAbsolute(isolated)) {
			throw new WorkflowOperationError("PATH_DENIED", "ssh isolatedConfigPath must be an absolute path");
		}
		return { mode: "isolated-config", isolatedConfigPath: isolated };
	}
	if (config.hostConfigured === true) {
		return { mode: "host-configured" };
	}
	throw new WorkflowOperationError(
		"DISABLED",
		"ssh config mode is not configured (isolatedConfigPath or hostConfigured required; fail-closed)",
		{ reason: "ssh_config_mode_missing" },
	);
}

function resolveTargetFromConfig(config: SshConfigLike, alias: unknown): SshTargetConfigLike {
	if (typeof alias !== "string" || !SAFE_ID_PATTERN.test(alias)) {
		throw new WorkflowOperationError("UNAUTHORIZED", "ssh target alias is invalid or not declared in config", {
			reason: "ssh_target_not_declared",
		});
	}
	const targets = Array.isArray(config.targets) ? config.targets : [];
	const matches = targets.filter((target) => isRecord(target) && target.alias === alias);
	if (matches.length === 0) {
		throw new WorkflowOperationError("UNAUTHORIZED", `ssh target alias is not declared in config: ${alias}`, {
			reason: "ssh_target_not_declared",
		});
	}
	if (matches.length > 1) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `ssh config declares duplicate target alias: ${alias}`);
	}
	return normalizeTargetValue(matches[0]);
}

function normalizeReadOnlyRegistrations(
	config: SshConfigLike,
	alias: string,
	projectRoot: string,
): SshNormalizedReadOnlyScript[] {
	const rawRegistrations = config.readOnlyScripts ?? [];
	if (!Array.isArray(rawRegistrations)) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh readOnlyScripts must be an array");
	}
	if (rawRegistrations.length > MAX_READONLY_SCRIPTS) {
		throw new WorkflowOperationError("SCHEMA_INVALID", `ssh readOnlyScripts exceeds ${MAX_READONLY_SCRIPTS}`);
	}
	const normalized: SshNormalizedReadOnlyScript[] = [];
	const rootResolved = resolvePath(projectRoot);
	for (let index = 0; index < rawRegistrations.length; index += 1) {
		const raw = rawRegistrations[index];
		if (!isRecord(raw)) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `ssh readOnlyScripts[${index}] must be an object`);
		}
		if (typeof raw.alias !== "string" || !SAFE_ID_PATTERN.test(raw.alias)) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `ssh readOnlyScripts[${index}].alias is invalid`);
		}
		if (
			typeof raw.projectRoot !== "string" ||
			raw.projectRoot.length === 0 ||
			raw.projectRoot.includes("\u0000") ||
			CONTROL_CHAR_PATTERN.test(raw.projectRoot) ||
			!isAbsolute(raw.projectRoot)
		) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `ssh readOnlyScripts[${index}].projectRoot is invalid`);
		}
		const scriptSha256 = normalizeDigestField(raw.scriptSha256, `readOnlyScripts[${index}].scriptSha256`);
		let allowedArgs: string[] = [];
		if (raw.allowedArgs !== undefined) {
			if (!Array.isArray(raw.allowedArgs) || raw.allowedArgs.length > 32) {
				throw new WorkflowOperationError(
					"SCHEMA_INVALID",
					`ssh readOnlyScripts[${index}].allowedArgs must be a bounded array`,
				);
			}
			allowedArgs = raw.allowedArgs.map((arg) => {
				if (!isSafeRemoteToken(arg)) {
					throw new WorkflowOperationError(
						"SCHEMA_INVALID",
						`ssh readOnlyScripts[${index}].allowedArgs contains an unsafe arg`,
					);
				}
				return arg as string;
			});
		}
		let scriptPath: string | null = null;
		if (raw.scriptPath !== undefined) {
			scriptPath = normalizeScriptRemotePath(raw.scriptPath, `readOnlyScripts[${index}].scriptPath`);
		}
		let host: string | null = null;
		if (raw.host !== undefined) {
			if (
				typeof raw.host !== "string" ||
				raw.host.length === 0 ||
				raw.host.length > 253 ||
				CONTROL_CHAR_PATTERN.test(raw.host) ||
				!HOST_PATTERN.test(raw.host)
			) {
				throw new WorkflowOperationError("SCHEMA_INVALID", `ssh readOnlyScripts[${index}].host is invalid`);
			}
			host = raw.host;
		}
		let user: string | null = null;
		if (raw.user !== undefined && raw.user !== null) {
			if (
				typeof raw.user !== "string" ||
				raw.user.length === 0 ||
				raw.user.length > 64 ||
				!/^[A-Za-z0-9._-]+$/.test(raw.user)
			) {
				throw new WorkflowOperationError("SCHEMA_INVALID", `ssh readOnlyScripts[${index}].user is invalid`);
			}
			user = raw.user;
		}
		let port: number | null = null;
		if (raw.port !== undefined && raw.port !== null) {
			if (typeof raw.port !== "number" || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65_535) {
				throw new WorkflowOperationError("SCHEMA_INVALID", `ssh readOnlyScripts[${index}].port is invalid`);
			}
			port = raw.port;
		}
		const rawFingerprint = raw.targetFingerprint ?? raw.fingerprint;
		const targetFingerprint =
			rawFingerprint !== undefined
				? normalizeDigestField(rawFingerprint, `readOnlyScripts[${index}].fingerprint`)
				: null;
		let description: string | null = null;
		if (raw.description !== undefined) {
			if (
				typeof raw.description !== "string" ||
				raw.description.length > 200 ||
				CONTROL_CHAR_PATTERN.test(raw.description)
			) {
				throw new WorkflowOperationError("SCHEMA_INVALID", `ssh readOnlyScripts[${index}].description is invalid`);
			}
			description = raw.description;
		}
		if (raw.alias === alias && resolvePath(raw.projectRoot) === rootResolved) {
			normalized.push({
				alias: raw.alias,
				projectRoot: raw.projectRoot,
				scriptPath,
				scriptSha256,
				allowedArgs,
				host,
				user,
				port,
				targetFingerprint,
				description,
			});
		}
	}
	normalized.sort(
		(a, b) =>
			(a.scriptPath ?? "").localeCompare(b.scriptPath ?? "") ||
			a.scriptSha256.localeCompare(b.scriptSha256) ||
			a.allowedArgs.join("\u0000").localeCompare(b.allowedArgs.join("\u0000")),
	);
	return normalized;
}

function readIsolatedConfigDigest(mode: SshResolvedConfigMode, target: SshTargetConfigLike): string {
	if (mode.mode === "host-configured") {
		return computeDigest({
			kind: "ssh-host-configured-config-1",
			hostConfigured: true,
			configDigestVerifiable: false,
			target: {
				alias: target.alias,
				host: target.host,
				user: target.user ?? null,
				port: target.port ?? null,
				hostIdentity: target.hostIdentity ?? null,
				options: target.options ?? [],
			},
		});
	}
	const configPath = mode.isolatedConfigPath;
	if (configPath === undefined) {
		throw new WorkflowOperationError("DISABLED", "ssh isolated config path is missing");
	}
	let stats: ReturnType<typeof lstatSync>;
	try {
		stats = lstatSync(configPath);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			throw new WorkflowOperationError("NOT_FOUND", "ssh isolated config file does not exist", {
				reason: "ssh_config_missing",
			});
		}
		throw new WorkflowOperationError(
			"IO_FAILED",
			`ssh isolated config could not be inspected: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (stats.isSymbolicLink()) {
		throw new WorkflowOperationError("PATH_DENIED", "ssh isolated config must not be a symlink", {
			reason: "ssh_config_symlink_denied",
		});
	}
	if (!stats.isFile()) {
		throw new WorkflowOperationError("PATH_DENIED", "ssh isolated config must be a regular file");
	}
	if (stats.size > MAX_ISOLATED_CONFIG_BYTES) {
		throw new WorkflowOperationError("SCHEMA_INVALID", "ssh isolated config exceeds maximum supported size");
	}
	let buffer: Buffer;
	try {
		buffer = readFileSync(configPath) as Buffer;
	} catch (error) {
		throw new WorkflowOperationError(
			"IO_FAILED",
			`ssh isolated config could not be read: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!Buffer.isBuffer(buffer)) {
		throw new WorkflowOperationError("IO_FAILED", "ssh isolated config could not be read as bytes");
	}
	return sha256Prefixed(buffer);
}

function resolveBaseContext(input: SshEngineContext): SshBaseContext {
	if (!isRecord(input)) {
		throw new WorkflowOperationError("INVALID_INPUT", "ssh engine input must be an object");
	}
	if (
		input.agentDir !== undefined &&
		(typeof input.agentDir !== "string" ||
			input.agentDir.includes("\u0000") ||
			CONTROL_CHAR_PATTERN.test(input.agentDir))
	) {
		throw new WorkflowOperationError("INVALID_INPUT", "agentDir must be a bounded path string");
	}
	const config = input.config;
	const mode = resolveConfigMode(config);
	const rootReal = projectRootReal(input.projectRoot);
	const paths = resolveStoragePaths(rootReal);
	let portHostIdentity: string | null = null;
	const rawPortIdentity = (input.processPort as unknown as { readonly hostIdentity?: unknown } | undefined)
		?.hostIdentity;
	if (rawPortIdentity !== undefined) {
		if (
			typeof rawPortIdentity !== "string" ||
			rawPortIdentity.length === 0 ||
			rawPortIdentity.length > 200 ||
			rawPortIdentity.includes("\u0000") ||
			CONTROL_CHAR_PATTERN.test(rawPortIdentity)
		) {
			throw new WorkflowOperationError("INVALID_INPUT", "mock process port hostIdentity is invalid");
		}
		portHostIdentity = rawPortIdentity;
	}
	return { rootReal, paths, config: config as SshConfigLike, mode, portHostIdentity };
}

function resolveTargetIdentity(base: SshBaseContext, alias: unknown): SshTargetIdentity {
	const target = resolveTargetFromConfig(base.config, alias);
	const configDigest = readIsolatedConfigDigest(base.mode, target);
	const configDigestVerifiable = base.mode.mode === "isolated-config";
	const baseBindingFingerprint = computeDigest({
		kind: "ssh-target-binding-1",
		alias: target.alias,
		host: target.host,
		user: target.user ?? null,
		port: target.port ?? null,
		hostIdentity: target.hostIdentity ?? null,
		mockPortHostIdentity: base.portHostIdentity,
		options: target.options ?? [],
		configMode: base.mode.mode,
		configDigest,
		configDigestVerifiable,
		fixedOptions: [...SSH_FIXED_OPTIONS],
	});
	const readOnlyScripts = normalizeReadOnlyRegistrations(base.config, target.alias, base.rootReal);
	const fingerprint = computeDigest({
		kind: "ssh-target-fingerprint-1",
		baseTargetBindingFingerprint: baseBindingFingerprint,
		alias: target.alias,
		host: target.host,
		user: target.user ?? null,
		port: target.port ?? null,
		hostIdentity: target.hostIdentity ?? null,
		mockPortHostIdentity: base.portHostIdentity,
		options: target.options ?? [],
		configMode: base.mode.mode,
		configDigest,
		configDigestVerifiable,
		fixedOptions: [...SSH_FIXED_OPTIONS],
		readOnlyScripts: readOnlyScripts.map((registration) => ({
			scriptPath: registration.scriptPath,
			scriptSha256: registration.scriptSha256,
			allowedArgs: [...registration.allowedArgs],
			host: registration.host,
			user: registration.user,
			port: registration.port,
			targetFingerprint: registration.targetFingerprint,
		})),
	});
	return {
		target,
		readOnlyScripts,
		configDigest,
		configDigestVerifiable,
		baseBindingFingerprint,
		identityAssurance:
			base.mode.mode === "host-configured" ? "host-configured-unverified" : "isolated-config-digest-bound",
		fingerprint,
	};
}

function requirePort(ctx: SshEngineContext): HostProcessPort {
	if (isPortDisabled(ctx.processPort) || ctx.processPort?.sshDisabled || typeof ctx.processPort?.run !== "function") {
		throw new WorkflowOperationError("DISABLED", "ssh host process port unavailable/disabled (fail-closed)", {
			reason: "connector_port_unavailable",
			connector: "ssh",
		});
	}
	return ctx.processPort as HostProcessPort;
}

function normalizeInvocationMode(second: string | boolean | SshInvocationModeInput | undefined): SshResolvedConfigMode {
	if (typeof second === "string") {
		if (second === "host-configured") return { mode: "host-configured" };
		if (second === "isolated-config" || second.length === 0) {
			throw new WorkflowOperationError("INVALID_INPUT", "isolated ssh invocation requires an absolute config path");
		}
		if (second.includes("\u0000") || CONTROL_CHAR_PATTERN.test(second) || !isAbsolute(second)) {
			throw new WorkflowOperationError("PATH_DENIED", "ssh isolatedConfigPath must be an absolute path");
		}
		return { mode: "isolated-config", isolatedConfigPath: second };
	}
	if (typeof second === "boolean") {
		if (second) return { mode: "host-configured" };
		throw new WorkflowOperationError("INVALID_INPUT", "ssh invocation requires isolatedConfigPath or hostConfigured");
	}
	if (isRecord(second)) {
		if (second.isolatedConfigPath !== undefined && second.isolatedConfigPath !== null) {
			const path = second.isolatedConfigPath;
			if (
				typeof path !== "string" ||
				path.length === 0 ||
				path.includes("\u0000") ||
				CONTROL_CHAR_PATTERN.test(path) ||
				!isAbsolute(path)
			) {
				throw new WorkflowOperationError("PATH_DENIED", "ssh isolatedConfigPath must be an absolute path");
			}
			return { mode: "isolated-config", isolatedConfigPath: path };
		}
		if (second.hostConfigured === true) return { mode: "host-configured" };
	}
	throw new WorkflowOperationError("INVALID_INPUT", "ssh invocation requires isolatedConfigPath or hostConfigured");
}

/**
 * Build a fixed bare-ssh invocation (no shell): `ssh [-F isolatedConfig] <fixed -o options> <alias> <remote argv...>`.
 * `isolatedConfigPath|hostConfigured` accepts an isolated config path string, "host-configured", a boolean
 * (true = host-configured), or `{isolatedConfigPath?, hostConfigured?}`. isolatedConfigPath takes priority.
 */
export function buildSshInvocation(
	target: SshTargetConfigLike,
	isolatedConfigPathOrHostConfigured: string | boolean | SshInvocationModeInput | undefined,
	remoteArgv: readonly string[],
): SshBuiltInvocation {
	const normalizedTarget = normalizeTargetValue(target);
	const mode = normalizeInvocationMode(isolatedConfigPathOrHostConfigured);
	if (!Array.isArray(remoteArgv) || remoteArgv.length === 0 || remoteArgv.length > 64) {
		throw new WorkflowOperationError("INVALID_INPUT", "remote argv must be a bounded non-empty array");
	}
	const argv = remoteArgv.map((token, index) => {
		if (!isSafeRemoteToken(token)) {
			throw new WorkflowOperationError(
				"PATH_DENIED",
				`remote argv token ${index} contains unsafe shell metacharacters or control characters`,
			);
		}
		if (index === 0 && (!/^[A-Za-z0-9._+-]+$/.test(token) || token.startsWith("-"))) {
			throw new WorkflowOperationError("INVALID_INPUT", "remote argv binary must be a bare tool name");
		}
		return token;
	});
	const fullArgv: string[] = ["ssh"];
	let destination = normalizedTarget.alias;
	if (mode.mode === "isolated-config" && mode.isolatedConfigPath !== undefined) {
		fullArgv.push("-F", mode.isolatedConfigPath);
	} else if (mode.mode === "host-configured") {
		// host-configured mode is explicit: never rely on alias-only lookup in a
		// workspace-poisonable ~/.ssh/config; disable user config and use target fields.
		destination =
			normalizedTarget.user !== undefined
				? `${normalizedTarget.user}@${normalizedTarget.host}`
				: normalizedTarget.host;
		fullArgv.push("-F", "/dev/null");
	}
	fullArgv.push(...SSH_FIXED_OPTIONS);
	if (mode.mode === "host-configured" && normalizedTarget.port !== undefined) {
		fullArgv.push("-p", String(normalizedTarget.port));
	}
	fullArgv.push(destination, ...argv);
	return {
		binary: "ssh",
		argv: fullArgv,
		remoteArgv: [...argv],
		configMode: mode.mode,
		fixedOptions: [...SSH_FIXED_OPTIONS],
	};
}

function buildProcessInvocation(
	base: SshBaseContext,
	identity: SshTargetIdentity,
	remoteArgv: readonly string[],
	options: {
		readonly timeoutMs?: number;
		readonly maxOutputBytes?: number;
		readonly stdin?: string;
		readonly rawBytes?: boolean;
	},
): Parameters<HostProcessPort["run"]>[0] {
	const invocation = buildSshInvocation(
		identity.target,
		base.mode.mode === "isolated-config"
			? { isolatedConfigPath: base.mode.isolatedConfigPath }
			: { hostConfigured: true },
		remoteArgv,
	);
	const timeoutMs = options.timeoutMs ?? SSH_DEFAULT_TIMEOUT_MS;
	const maxOutputBytes = options.maxOutputBytes ?? MAX_PROCESS_OUTPUT_BYTES;
	if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600_000) {
		throw new WorkflowOperationError("INVALID_INPUT", "ssh process timeoutMs is out of bounds");
	}
	if (!Number.isInteger(maxOutputBytes) || maxOutputBytes <= 0 || maxOutputBytes > 16_777_216) {
		throw new WorkflowOperationError("INVALID_INPUT", "ssh process maxOutputBytes is out of bounds");
	}
	if (options.stdin !== undefined && Buffer.byteLength(options.stdin, "utf8") > 1_048_576) {
		throw new WorkflowOperationError("INVALID_INPUT", "ssh process stdin exceeds 1 MiB");
	}
	return {
		binary: invocation.binary,
		argv:
			base.config.terminalAlias && base.mode.mode === "host-configured"
				? [
						"-o",
						"ClearAllForwardings=yes",
						"-o",
						"ForwardAgent=no",
						...SSH_FIXED_OPTIONS,
						identity.target.alias,
						...invocation.remoteArgv,
					]
				: invocation.argv[0] === invocation.binary
					? [...invocation.argv.slice(1)]
					: [...invocation.argv],
		cwd: base.rootReal,
		timeoutMs,
		maxOutputBytes,
		env: { LC_ALL: "C" },
		...(options.rawBytes ? { rawBytes: true } : {}),
		...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
	};
}

function writeAuditRecord(paths: StoragePaths, record: Record<string, unknown>): void {
	ensurePrivateDir(paths.connectorsDir);
	const absolutePath = join(paths.projectRoot, ...SSH_AUDIT_RELATIVE_PATH.split("/"));
	const payload = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
	if (existsSync(absolutePath)) {
		const stats = lstatSync(absolutePath);
		if (stats.isSymbolicLink() || !stats.isFile()) {
			throw new WorkflowOperationError("PATH_DENIED", "ssh audit path must be a regular file");
		}
		const fd = openSync(absolutePath, "r+");
		try {
			writeSync(fd, payload, 0, payload.length, stats.size);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		return;
	}
	const fd = openSync(absolutePath, "wx", 0o600);
	try {
		writeSync(fd, payload, 0, payload.length);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function appendSshAudit(
	paths: StoragePaths,
	clock: ClockPort | undefined,
	entry: SshAuditInput,
	strict: boolean,
): { readonly written: boolean; readonly warning?: string } {
	try {
		const at = normalizeIsoNow(clock);
		const record: Record<string, unknown> = {
			schemaVersion: "pg-ssh-audit-1",
			at,
			action: entry.action,
			target: entry.target,
			permission: entry.permission,
			outcome: entry.outcome,
			...(entry.planId !== undefined ? { planId: entry.planId } : {}),
			...(entry.jobId !== undefined ? { jobId: entry.jobId, scheduler: entry.scheduler } : {}),
			...(entry.exitCode !== undefined ? { exitCode: entry.exitCode } : {}),
			...(entry.reason !== undefined ? { reason: entry.reason.slice(0, 300) } : {}),
			...(entry.scriptSha256 !== undefined ? { scriptSha256: entry.scriptSha256 } : {}),
			...(entry.backupPath !== undefined ? { backupPath: entry.backupPath } : {}),
			...(entry.overwrote !== undefined ? { overwrote: entry.overwrote } : {}),
		};
		writeAuditRecord(paths, record);
		return { written: true };
	} catch (error) {
		if (strict) throw error;
		const message = error instanceof Error ? error.message : String(error);
		return {
			written: false,
			warning: `ssh audit JSONL was not written (${message}); result is not persisted to audit (no WriteAccess or write failure)`,
		};
	}
}

function writePlanCreate(paths: StoragePaths, planId: string, record: SshPlanRecordExt): void {
	ensurePrivateDir(paths.connectorsDir);
	ensurePrivateDir(join(paths.connectorsDir, "server-actions"));
	const inspected = inspectSafeFile(paths, planRelativePath(planId));
	writeFileAtomic(inspected.absolutePath, formatJson(record), { mode: 0o600, createOnly: true });
}

function writePlanUpdate(paths: StoragePaths, planId: string, record: SshPlanRecordExt): void {
	const inspected = inspectSafeFile(paths, planRelativePath(planId));
	if (!inspected.exists) {
		throw new WorkflowOperationError("NOT_FOUND", `ssh plan not found: ${planId}`, {
			reason: "ssh_plan_not_found",
		});
	}
	writeFileAtomic(inspected.absolutePath, formatJson(record), { mode: 0o600 });
}

function planDigestFor(plan: SshPlanRecordExt): string {
	return computeDigest({
		kind: "ssh-plan-body-1",
		schemaVersion: plan.schemaVersion,
		id: plan.id,
		createdAt: plan.createdAt,
		target: plan.target,
		action: plan.action,
		planClass: plan.planClass,
		summary: plan.summary,
		expectedEffect: plan.expectedEffect,
		commands: [...plan.commands],
		...(plan.remotePath !== undefined ? { remotePath: plan.remotePath } : {}),
		...(plan.localPath !== undefined ? { localPath: plan.localPath } : {}),
		...(plan.contentHash !== undefined ? { contentHash: plan.contentHash } : {}),
		...(plan.contentLength !== undefined ? { contentLength: plan.contentLength } : {}),
		...(plan.remoteCommands !== undefined
			? { remoteCommands: plan.remoteCommands.map((command) => [...command]) }
			: {}),
		...(plan.managedSection !== undefined ? { managedSection: plan.managedSection } : {}),
		...(plan.managedLine !== undefined ? { managedLine: plan.managedLine } : {}),
		...(plan.targetHost !== undefined ? { targetHost: plan.targetHost } : {}),
		...(plan.backupRemotePath !== undefined ? { backupRemotePath: plan.backupRemotePath } : {}),
		fingerprint: plan.fingerprint ?? null,
	});
}

function receiptFor(planDigest: string, fingerprint: string): string {
	return computeDigest({ kind: "ssh-plan-receipt-1", planDigest, fingerprint });
}

function validateApprovalKey(raw: unknown): string {
	if (
		typeof raw !== "string" ||
		raw.length === 0 ||
		raw.length > 1024 ||
		raw.includes("\u0000") ||
		CONTROL_CHAR_PATTERN.test(raw)
	) {
		return "";
	}
	return raw;
}

function requireApprovalKeyForApprove(input: SshEngineContext): string {
	const key = validateApprovalKey(input.approvalKey);
	if (key.length === 0) {
		throw new WorkflowOperationError(
			"CONFIRM_REQUIRED",
			"ssh approve requires a host-injected approvalKey to sign the approval ledger; refusing unsigned approval (zero writes)",
			{ reason: "ssh_approval_key_missing" },
		);
	}
	return key;
}

function requireApprovalKeyForExecute(input: SshEngineContext): string {
	const key = validateApprovalKey(input.approvalKey);
	if (key.length === 0) {
		throw new WorkflowOperationError(
			"CONFLICT",
			"ssh execute requires the host-injected approvalKey to verify approvalMac; missing key refused (zero writes, zero port calls)",
			{ reason: "ssh_approval_key_missing" },
		);
	}
	return key;
}

function approvalMacPayload(plan: SshPlanRecordExt): Record<string, unknown> {
	return {
		schemaVersion: plan.schemaVersion,
		id: plan.id,
		createdAt: plan.createdAt,
		target: plan.target,
		action: plan.action,
		planClass: plan.planClass,
		summary: plan.summary,
		expectedEffect: plan.expectedEffect,
		commands: [...plan.commands],
		remotePath: plan.remotePath ?? null,
		localPath: plan.localPath ?? null,
		contentHash: plan.contentHash ?? null,
		contentLength: plan.contentLength ?? null,
		remoteCommands: plan.remoteCommands ? plan.remoteCommands.map((command) => [...command]) : null,
		managedSection: plan.managedSection ?? null,
		managedLine: plan.managedLine ?? null,
		fingerprint: plan.fingerprint ?? null,
		approvedBy: plan.approvedBy ?? null,
		approvedAt: plan.approvedAt ?? null,
		planDigest: plan.planDigest ?? null,
	};
}

function approvalMacFor(plan: SshPlanRecordExt, approvalKey: string): string {
	const mac = createHmac("sha256", approvalKey)
		.update(canonicalJson(approvalMacPayload(plan)))
		.digest("hex");
	return `hmac-sha256:${mac}`;
}

function verifyApprovalMac(plan: SshPlanRecordExt, approvalKey: string): boolean {
	if (typeof plan.approvalMac !== "string" || !APPROVAL_MAC_PATTERN.test(plan.approvalMac)) return false;
	const expected = approvalMacFor(plan, approvalKey);
	const left = Buffer.from(plan.approvalMac, "utf8");
	const right = Buffer.from(expected, "utf8");
	return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Host-only one-time approval consumption ledger under agentDir. The plan JSON
 * itself lives in the agent-writable workspace, so replay protection must be
 * anchored outside it: a consumed (planId, approvalMac) pair can never execute
 * again even if the plan status is rewritten back to approved.
 */
function consumeApprovalOnce(agentDir: string | undefined, planId: string, approvalMac: string): void {
	if (
		typeof agentDir !== "string" ||
		agentDir.length === 0 ||
		!isAbsolute(agentDir) ||
		CONTROL_CHAR_PATTERN.test(agentDir) ||
		agentDir.includes("\u0000")
	) {
		throw new WorkflowOperationError(
			"CONFLICT",
			"ssh execute requires host-injected agentDir for one-time approval consumption tracking (zero writes)",
			{ reason: "ssh_agent_dir_missing", planId },
		);
	}
	const ledgerPath = join(agentDir, SSH_APPROVAL_CONSUMED_FILENAME);
	const existing = nodeFs.lstatSync(ledgerPath, { throwIfNoEntry: false });
	const consumed: Record<string, string> = {};
	if (existing !== undefined) {
		if (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1) {
			throw new WorkflowOperationError(
				"PATH_DENIED",
				"ssh approval consumption ledger must be a regular single-link file",
				{ reason: "ssh_consumed_ledger_invalid" },
			);
		}
		if ((existing.mode & 0o777) !== 0o600) {
			throw new WorkflowOperationError("PATH_DENIED", "ssh approval consumption ledger must be mode 0600", {
				reason: "ssh_consumed_ledger_permissions",
			});
		}
		try {
			const parsed: unknown = JSON.parse(nodeFs.readFileSync(ledgerPath, "utf8"));
			if (
				typeof parsed !== "object" ||
				parsed === null ||
				Array.isArray(parsed) ||
				(parsed as { schemaVersion?: unknown }).schemaVersion !== "pg-ssh-approval-consumed-1" ||
				typeof (parsed as { consumed?: unknown }).consumed !== "object" ||
				(parsed as { consumed?: unknown }).consumed === null ||
				Array.isArray((parsed as { consumed?: unknown }).consumed)
			) {
				throw new Error("invalid consumption ledger shape");
			}
			for (const [key, value] of Object.entries((parsed as { consumed: Record<string, unknown> }).consumed)) {
				if (typeof value !== "string") throw new Error("invalid consumption ledger entry");
				consumed[key] = value;
			}
		} catch (error) {
			throw new WorkflowOperationError(
				"STATE_CORRUPT",
				`ssh approval consumption ledger is corrupt: ${error instanceof Error ? error.message : String(error)}`,
				{ reason: "ssh_consumed_ledger_corrupt" },
			);
		}
	}
	const key = `${planId}:${approvalMac}`;
	if (Object.hasOwn(consumed, key)) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`ssh plan ${planId} approval was already consumed; replay refused (zero writes, zero port calls)`,
			{ reason: "ssh_approval_replayed", planId },
		);
	}
	consumed[key] = "consumed";
	const serialized = `${JSON.stringify({ schemaVersion: "pg-ssh-approval-consumed-1", consumed }, null, 2)}\n`;
	const tempPath = join(
		agentDir,
		`.${SSH_APPROVAL_CONSUMED_FILENAME}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`,
	);
	const fd = nodeFs.openSync(tempPath, "wx", 0o600);
	try {
		nodeFs.writeFileSync(fd, serialized, "utf8");
		nodeFs.fsyncSync(fd);
	} finally {
		nodeFs.closeSync(fd);
	}
	try {
		nodeFs.renameSync(tempPath, ledgerPath);
	} catch (error) {
		try {
			nodeFs.unlinkSync(tempPath);
		} catch {
			// best-effort temp cleanup
		}
		throw new WorkflowOperationError(
			"IO_FAILED",
			`ssh approval consumption ledger could not be persisted: ${error instanceof Error ? error.message : String(error)}`,
			{ reason: "ssh_consumed_ledger_write_failed", planId },
		);
	}
}

export function describeSshPlanForConfirmation(record: SshPlanRecordExt | Record<string, unknown>): string {
	const plan = validatePlanRecord(
		record,
		typeof (record as { id?: unknown }).id === "string" ? (record as { id: string }).id : undefined,
	);
	const backupRisk =
		plan.action === "download"
			? `local existing file may be overwritten after backup to state/.workflow/connectors/backups/${plan.id}/${plan.localPath ?? "(localPath)"}`
			: plan.action === "write" || plan.action === "upload" || plan.action === "update_md"
				? `existing remote path may be overwritten after fixed backup cp -p -- ${plan.remotePath ?? "(remotePath)"} ${plan.backupRemotePath ?? "(unbound backup)"} (cp exit 0=backed up, 1/2=absent; other/failure refuses overwrite)`
				: "fixed remote commands may change remote state; no automatic remote backup for execute action";
	const lines = [
		`SSH plan confirmation`,
		`planId: ${plan.id}`,
		`status: ${plan.status}`,
		`alias: ${plan.target}`,
		`host: ${plan.targetHost ?? "(unbound/legacy)"}`,
		`action: ${plan.action}`,
		`summary: ${plan.summary}`,
		`expectedEffect: ${plan.expectedEffect}`,
		`remotePath: ${plan.remotePath ?? "(none)"}`,
		`localPath: ${plan.localPath ?? "(none)"}`,
		`contentHash: ${plan.contentHash ?? "(none)"}`,
		`contentLength: ${plan.contentLength ?? "(none)"}`,
		`commands: ${plan.commands.join(" | ")}`,
		`remoteCommands: ${JSON.stringify(plan.remoteCommands ?? [])}`,
		`backupRemotePath: ${plan.backupRemotePath ?? "(none)"}`,
		`backupAndOverwriteRisk: ${backupRisk}`,
		`planDigest: ${plan.planDigest ?? "(missing)"}`,
		`fingerprint: ${plan.fingerprint ?? "(missing)"}`,
		`receipt: ${plan.receipt ?? "(missing)"}`,
		`approvalMac: ${plan.approvalMac !== undefined ? "present (host-keyed)" : "(not approved/missing)"}`,
	];
	return lines.join("\n");
}

function generatePlanId(now: string): string {
	const stamp = now.replace(/[^0-9]/g, "").slice(0, 14) || "0";
	for (let attempt = 0; attempt < 5; attempt += 1) {
		const candidate = `sp-${stamp}-${randomBytes(4).toString("hex")}`;
		if (SAFE_PLAN_ID_PATTERN.test(candidate)) return candidate;
	}
	throw new WorkflowOperationError("IO_FAILED", "failed to generate a safe ssh plan id");
}

function normalizeRemoteContent(
	raw: unknown,
	label: string,
): {
	readonly content: string;
	readonly contentHash: string;
	readonly contentLength: number;
} {
	if (typeof raw !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a string`);
	}
	if (raw.includes("\u0000")) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must not contain NUL`);
	}
	if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must not contain control characters`);
	}
	const bytes = Buffer.byteLength(raw, "utf8");
	if (bytes > MAX_UPDATE_MD_BYTES) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} exceeds ${MAX_UPDATE_MD_BYTES} bytes`);
	}
	return {
		content: raw,
		contentHash: sha256Prefixed(raw),
		contentLength: bytes,
	};
}

function loadLocalTransferFile(
	base: SshBaseContext,
	localPathRaw: unknown,
): {
	readonly localPath: string;
	readonly content: string;
	readonly contentHash: string;
	readonly contentLength: number;
} {
	const localPath = normalizeLocalRelativePath(localPathRaw, "localPath");
	const resolved = resolveNoSymlinkProjectPath(base.paths, localPath, false);
	if (!resolved.exists) {
		throw new WorkflowOperationError("NOT_FOUND", `ssh local transfer file does not exist: ${localPath}`);
	}
	const stats = lstatSync(resolved.absolutePath);
	if (stats.isSymbolicLink()) {
		throw new WorkflowOperationError("PATH_DENIED", "ssh local transfer file must not be a symlink");
	}
	if (!stats.isFile()) {
		throw new WorkflowOperationError("PATH_DENIED", "ssh local transfer file must be a regular file");
	}
	if (stats.size > MAX_TRANSFER_CONTENT_BYTES) {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			`ssh local transfer file exceeds ${MAX_TRANSFER_CONTENT_BYTES} bytes`,
		);
	}
	let buffer: Buffer;
	try {
		buffer = readFileSync(resolved.absolutePath) as Buffer;
	} catch (error) {
		throw new WorkflowOperationError(
			"IO_FAILED",
			`ssh local transfer file could not be read: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!Buffer.isBuffer(buffer)) {
		throw new WorkflowOperationError("IO_FAILED", "ssh local transfer file could not be read as bytes");
	}
	const content = buffer.toString("latin1");
	return {
		localPath,
		content,
		contentHash: sha256Prefixed(buffer),
		contentLength: buffer.length,
	};
}

function validateStrictRemoteArgv(argv: readonly unknown[], label: string): string[] {
	if (!Array.isArray(argv) || argv.length === 0 || argv.length > 64) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a bounded non-empty argv array`);
	}
	const out: string[] = [];
	for (let index = 0; index < argv.length; index += 1) {
		const token = argv[index];
		const strictTokenPattern = /^(?:~\/)?[A-Za-z0-9._+:=/@-]+$/;
		if (
			typeof token !== "string" ||
			token.length === 0 ||
			token.length > 2048 ||
			token.includes("\u0000") ||
			CONTROL_CHAR_PATTERN.test(token) ||
			/\s/.test(token) ||
			!strictTokenPattern.test(token)
		) {
			throw new WorkflowOperationError(
				"PATH_DENIED",
				`${label} token ${index} contains shell metacharacters, whitespace or control characters`,
			);
		}
		if (index === 0) {
			if (!/^[A-Za-z0-9._+-]+$/.test(token) || token.startsWith("-")) {
				throw new WorkflowOperationError("INVALID_INPUT", `${label} binary must be a bare tool name`);
			}
			if (SHELL_INTERPRETER_BINARIES.has(token)) {
				throw new WorkflowOperationError(
					"PATH_DENIED",
					`${label} must not invoke shell interpreters or nested ssh tools: ${token}`,
				);
			}
		}
		if (token === "-c") {
			throw new WorkflowOperationError(
				"PATH_DENIED",
				`${label} must not pass -c (arbitrary shell/script execution)`,
			);
		}
		out.push(token);
	}
	return out;
}

function normalizeRemoteCommandSpec(raw: unknown, index: number): string[] {
	const label = `remoteCommands[${index}]`;
	let tokens: unknown[];
	if (typeof raw === "string") {
		if (raw.length === 0 || raw.length > 4000) {
			throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a bounded command string`);
		}
		if (/[\u0000-\u001f\u007f"'\\;|&$`<>(){}[\]*?~]/.test(raw)) {
			throw new WorkflowOperationError(
				"PATH_DENIED",
				`${label} contains quotes, shell metacharacters or control characters; fixed argv only`,
			);
		}
		tokens = raw.trim().split(/\s+/);
	} else if (Array.isArray(raw)) {
		tokens = raw;
	} else if (isRecord(raw)) {
		for (const key of Object.keys(raw)) {
			if (
				lowerIncludesAccept(key) ||
				!["binary", "bin", "executable", "program", "args", "argv", "arguments"].includes(key)
			) {
				throw new WorkflowOperationError("INVALID_INPUT", `${label} has unsupported field: ${key}`);
			}
		}
		const binary = raw.binary ?? raw.bin ?? raw.executable ?? raw.program;
		const args = raw.args ?? raw.argv ?? raw.arguments;
		if (typeof binary !== "string") {
			throw new WorkflowOperationError("INVALID_INPUT", `${label}.binary must be a string`);
		}
		if (args !== undefined && !Array.isArray(args)) {
			throw new WorkflowOperationError("INVALID_INPUT", `${label}.args must be an array`);
		}
		tokens = [binary, ...(args ?? [])];
	} else {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a string, argv array or command object`);
	}
	return validateStrictRemoteArgv(tokens, label);
}

function lowerIncludesAccept(key: string): boolean {
	const lower = key.toLowerCase();
	return lower.includes("accept") || lower.includes("approv") || lower === "shell" || lower === "env";
}

function unescapeCredentialText(value: string): string {
	let current = value;
	for (let round = 0; round < 2; round += 1) {
		const next = current
			.replace(/\\u([0-9a-fA-F]{4})/g, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
			.replace(/\\(["'\\/])/g, "$1");
		if (next === current) break;
		current = next;
	}
	return current;
}

function containsSensitiveCredentialMaterial(content: string): boolean {
	const variants = [content, unescapeCredentialText(content)];
	for (const variant of variants) {
		if (
			/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(variant) ||
			/["']?(?:password|passwd|pwd|secret|token|access[_-]?token|refresh[_-]?token|api[_-]?key|apikey|client[_-]?secret|private[_-]?key|passphrase|credential|auth[_-]?token)["']?\s*[:=]\s*["']?[^\s"',}\]]+/i.test(
				variant,
			) ||
			/Bearer\s+[A-Za-z0-9._~+/-]{8,}/i.test(variant) ||
			/\bsshpass\b/i.test(variant) ||
			/\bAKIA[0-9A-Z]{16}\b/.test(variant) ||
			/BEGIN (?:RSA|OPENSSH|EC|DSA|PGP) PRIVATE KEY/i.test(variant)
		) {
			return true;
		}
	}
	return false;
}

function validateServersMdManagedUpdate(
	content: string,
	managedSectionRaw: unknown,
	lineRaw: unknown,
): { readonly managedSection?: string; readonly managedLine?: number } {
	if (containsSensitiveCredentialMaterial(content)) {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			"SERVERS.md update must not contain credentials, tokens or private key material",
			{ reason: "servers_md_credential_denied" },
		);
	}
	if (content.trim().length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "SERVERS.md content must be non-empty");
	}
	let managedSection: string | undefined;
	if (managedSectionRaw !== undefined) {
		if (typeof managedSectionRaw !== "string" || !SAFE_MANAGED_SECTION_PATTERN.test(managedSectionRaw)) {
			throw new WorkflowOperationError("INVALID_INPUT", "managedSection must be a safe section label");
		}
		const start = content.indexOf(`<!-- wf:managed:start ${managedSectionRaw} -->`);
		const end = content.indexOf(`<!-- wf:managed:end ${managedSectionRaw} -->`);
		if (start < 0 || end < 0 || end <= start) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`update_md content requires balanced managed markers for section ${managedSectionRaw}`,
			);
		}
		managedSection = managedSectionRaw;
	}
	let managedLine: number | undefined;
	if (lineRaw !== undefined) {
		if (typeof lineRaw !== "number" || !Number.isInteger(lineRaw) || lineRaw < 1 || lineRaw > 1_000_000) {
			throw new WorkflowOperationError("INVALID_INPUT", "update_md line must be a positive integer");
		}
		const lines = content.split(/\r?\n/);
		if (lineRaw > lines.length) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				`update_md line ${lineRaw} is outside SERVERS.md content (${lines.length} lines)`,
			);
		}
		managedLine = lineRaw;
	}
	if (managedSection === undefined && managedLine === undefined) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"update_md requires an explicit managedSection or line target inside SERVERS.md",
		);
	}
	return {
		...(managedSection !== undefined ? { managedSection } : {}),
		...(managedLine !== undefined ? { managedLine } : {}),
	};
}

interface PreparedSshPlanAction {
	readonly action: SshAction;
	readonly planClass: string;
	readonly summary: string;
	readonly expectedEffect: string;
	readonly commands: string[];
	readonly remoteCommands: string[][];
	readonly remotePath?: string;
	readonly localPath?: string;
	readonly contentHash?: string;
	readonly contentLength?: number;
	readonly managedSection?: string;
	readonly managedLine?: number;
	readonly targetHost: string;
	readonly backupRemotePath?: string;
}

function remoteBackupPathFor(remotePath: string, planId: string): string {
	const backupRemotePath = `${remotePath}.physgo-bak-${planId}`;
	if (backupRemotePath.length > MAX_REMOTE_PATH_LENGTH) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`remotePath too long to allocate a safe remote backup path (max ${MAX_REMOTE_PATH_LENGTH} chars)`,
		);
	}
	assertPathNotSensitive(backupRemotePath, "backupRemotePath");
	return backupRemotePath;
}

function prepareSshPlanAction(
	input: SshPlanInput,
	base: SshBaseContext,
	identity: SshTargetIdentity,
	planId: string,
): PreparedSshPlanAction {
	const action = input.action;
	if (!isSshAction(action) || !PLANTABLE_ACTIONS.includes(action)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`ssh action ${String(action)} is not plannable (expected write|upload|download|execute|update_md)`,
		);
	}
	const alias = identity.target.alias;
	const display = (argv: readonly string[]): string => `ssh ${alias} ${argv.join(" ")}`.slice(0, 500);
	const summaryOverride = normalizePlanText(input.summary, "summary", 1000);
	const effectOverride = normalizePlanText(input.expectedEffect, "expectedEffect", 1000);
	const planClassOverride = normalizePlanText(input.planClass, "planClass", 128);
	const defaultClass: Record<string, string> = {
		write: "ssh-remote-write",
		upload: "ssh-remote-upload",
		download: "ssh-remote-download",
		execute: "ssh-remote-execute",
		update_md: "ssh-servers-md-update",
	};
	const planClass = planClassOverride ?? defaultClass[action] ?? "ssh-remote-action";
	if (action === "write") {
		const remotePath = normalizeRemoteRelativePath(input.remotePath, "remotePath");
		const backupRemotePath = remoteBackupPathFor(remotePath, planId);
		const normalized = normalizeRemoteContent(input.content, "content");
		const remoteCommands = [validateStrictRemoteArgv(["tee", "--", remotePath], "remoteCommands[0]")];
		return {
			action,
			planClass,
			summary:
				summaryOverride ??
				`write approved content to ${remotePath} (${normalized.contentLength} bytes); may overwrite existing remote file after fixed cp -p backup to ${backupRemotePath}`,
			expectedEffect:
				effectOverride ??
				`fixed ssh write of approved content (${normalized.contentHash}) to ${remotePath} after remote backup cp -p -- ${remotePath} ${backupRemotePath} (exit0=backed up, exit1/2=new file; backup failure refuses overwrite); no shell string`,
			commands: [display(remoteCommands[0])],
			remoteCommands,
			remotePath,
			targetHost: identity.target.host,
			backupRemotePath,
			contentHash: normalized.contentHash,
			contentLength: normalized.contentLength,
		};
	}
	if (action === "upload") {
		const remotePath = normalizeRemoteRelativePath(input.remotePath, "remotePath");
		const backupRemotePath = remoteBackupPathFor(remotePath, planId);
		const local = loadLocalTransferFile(base, input.localPath);
		const remoteCommands = [validateStrictRemoteArgv(["tee", "--", remotePath], "remoteCommands[0]")];
		return {
			action,
			planClass,
			summary:
				summaryOverride ??
				`upload ${local.localPath} to ${remotePath} (${local.contentLength} bytes, fixed ssh tee); may overwrite existing remote file after fixed cp -p backup to ${backupRemotePath}`,
			expectedEffect:
				effectOverride ??
				`fixed ssh upload of approved local file (${local.contentHash}) to ${remotePath} after remote backup cp -p -- ${remotePath} ${backupRemotePath} (exit0=backed up, exit1/2=new file; backup failure refuses overwrite)`,
			commands: [display(remoteCommands[0])],
			remoteCommands,
			remotePath,
			targetHost: identity.target.host,
			backupRemotePath,
			localPath: local.localPath,
			contentHash: local.contentHash,
			contentLength: local.contentLength,
		};
	}
	if (action === "download") {
		const remotePath = normalizeRemoteRelativePath(input.remotePath, "remotePath");
		const localPath = normalizeLocalRelativePath(input.localPath, "localPath");
		const remoteCommands = [validateStrictRemoteArgv(["cat", "--", remotePath], "remoteCommands[0]")];
		return {
			action,
			planClass,
			summary:
				summaryOverride ??
				`download ${remotePath} into ${localPath} (fixed ssh cat, bounded); existing local file may be overwritten after backup under state/.workflow/connectors/backups/${planId}/${localPath}`,
			expectedEffect:
				effectOverride ??
				`fixed ssh read of ${remotePath} written atomically to safe local path ${localPath} after approval; existing regular local file is backed up under state/.workflow/connectors/backups/${planId}/${localPath} first and restored on failure`,
			commands: [display(remoteCommands[0])],
			remoteCommands,
			remotePath,
			localPath,
			targetHost: identity.target.host,
		};
	}
	if (action === "execute") {
		const rawCommands = input.remoteCommands ?? input.commands;
		if (!Array.isArray(rawCommands) || rawCommands.length === 0) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"ssh execute plan requires remoteCommands/commands (fixed argv array, no shell string support)",
			);
		}
		if (rawCommands.length > 16) {
			throw new WorkflowOperationError("INVALID_INPUT", "ssh execute plan supports at most 16 commands");
		}
		const remoteCommands = rawCommands.map((command, index) => normalizeRemoteCommandSpec(command, index));
		return {
			action,
			planClass,
			summary: summaryOverride ?? `execute ${remoteCommands.length} fixed remote argv command(s)`,
			expectedEffect:
				effectOverride ??
				`fixed ssh argv execution of ${remoteCommands.length} command(s) after explicit plan approval; no shell payload`,
			commands: remoteCommands.map((command) => display(command)),
			remoteCommands,
			targetHost: identity.target.host,
		};
	}
	// update_md
	const remotePath = normalizeRemoteRelativePath(input.remotePath, "remotePath");
	if (remotePath !== "SERVERS.md") {
		throw new WorkflowOperationError(
			"PATH_DENIED",
			"update_md may only modify SERVERS.md (managed section/line safe update)",
			{ reason: "servers_md_only" },
		);
	}
	const normalized = normalizeRemoteContent(input.content, "content");
	const managed = validateServersMdManagedUpdate(normalized.content, input.managedSection, input.line);
	const backupRemotePath = remoteBackupPathFor(remotePath, planId);
	const remoteCommands = [validateStrictRemoteArgv(["tee", "--", remotePath], "remoteCommands[0]")];
	const targetText = [
		managed.managedSection !== undefined ? `section=${managed.managedSection}` : "",
		managed.managedLine !== undefined ? `line=${managed.managedLine}` : "",
	]
		.filter((part) => part.length > 0)
		.join(" ");
	return {
		action,
		planClass,
		summary:
			summaryOverride ??
			`approved managed SERVERS.md update (${targetText}) via fixed ssh tee; may overwrite existing remote file after fixed cp -p backup to ${backupRemotePath}`,
		expectedEffect:
			effectOverride ??
			`approved bounded SERVERS.md managed update (${normalized.contentHash}, ${targetText}) after remote backup cp -p -- SERVERS.md ${backupRemotePath} (exit0=backed up, exit1/2=new file; backup failure refuses overwrite); plan/approval bound to managedSection/line fields; merge only the named section or line into the current remote file and verify before replacing`,
		commands: [display(remoteCommands[0])],
		remoteCommands,
		remotePath,
		targetHost: identity.target.host,
		backupRemotePath,
		contentHash: normalized.contentHash,
		contentLength: normalized.contentLength,
		...(managed.managedSection !== undefined ? { managedSection: managed.managedSection } : {}),
		...(managed.managedLine !== undefined ? { managedLine: managed.managedLine } : {}),
	};
}

async function runSshInvocation(
	ctx: SshEngineContext,
	base: SshBaseContext,
	identity: SshTargetIdentity,
	remoteArgv: readonly string[],
	stage: string,
	sideEffect: boolean,
	options: {
		readonly timeoutMs?: number;
		readonly maxOutputBytes?: number;
		readonly stdin?: string;
		readonly rawBytes?: boolean;
		readonly allowExitCodes?: readonly number[];
	} = {},
): Promise<
	WorkflowResult<{
		readonly stdout: string;
		readonly stderr: string;
		readonly exitCode: number;
		readonly signal: string | null;
	}>
> {
	const port = requirePort(ctx);
	const invocation = buildProcessInvocation(base, identity, remoteArgv, options);
	const result = await runHostProcess(port, invocation, {
		connector: "ssh",
		stage,
		sideEffect,
		...(base.config.terminalAlias && base.mode.mode === "host-configured"
			? { terminalAlias: identity.target.alias }
			: {}),
		...(options.allowExitCodes !== undefined ? { allowExitCodes: options.allowExitCodes } : {}),
	});
	if (!result.ok) return result;
	if (result.data.code === null) {
		return fail("IO_FAILED", "ssh process returned no exit code", {
			reason: "process_no_exit_code",
			connector: "ssh",
			stage,
		});
	}
	return okRead({
		stdout: result.data.stdout,
		stderr: result.data.stderr,
		exitCode: result.data.code,
		signal: result.data.signal,
	});
}

function sshMetaFor(
	ctx: SshEngineContext,
	base: SshBaseContext,
): {
	readonly mockOnly: boolean;
	readonly realRemoteVerified: false;
	readonly transport: "host-process-port";
	readonly identityAssurance: "host-configured-unverified" | "isolated-config-digest-bound";
} {
	return {
		mockOnly: ctx.processPort?.mock !== false,
		realRemoteVerified: false,
		transport: "host-process-port",
		identityAssurance:
			base.mode.mode === "host-configured" ? "host-configured-unverified" : "isolated-config-digest-bound",
	};
}

function hostConfiguredWarning(base: SshBaseContext): string | null {
	if (base.mode.mode === "host-configured" && base.config.terminalAlias)
		return "Terminal OpenSSH uses the exact alias and existing configuration. Strict host key verification required.";
	return base.mode.mode === "host-configured"
		? "hostConfigured mode: identityAssurance=host-configured-unverified; target host/user/port emitted explicitly with -F /dev/null, SSH config/host identity cannot be independently verified"
		: null;
}

export async function sshStatus(input: SshStatusInput): Promise<WorkflowResult<Record<string, unknown>>> {
	try {
		const base = resolveBaseContext(input);
		const warnings: string[] = [];
		const hostWarning = hostConfiguredWarning(base);
		if (hostWarning !== null) warnings.push(hostWarning);
		let isolatedConfigPresent = false;
		if (base.mode.mode === "isolated-config" && base.mode.isolatedConfigPath !== undefined) {
			try {
				const stats = lstatSync(base.mode.isolatedConfigPath);
				isolatedConfigPresent = stats.isFile() && !stats.isSymbolicLink();
			} catch {
				isolatedConfigPresent = false;
			}
		}
		const listed = listPlanSummaries(base.paths);
		const audit = readSshAuditSummary(base.paths);
		const targets: Record<string, unknown>[] = [];
		for (const rawTarget of base.config.targets ?? []) {
			const target = normalizeTargetValue(rawTarget);
			let fingerprint: string | null = null;
			let bindingFingerprint: string | null = null;
			try {
				const targetIdentity = resolveTargetIdentity(base, target.alias);
				fingerprint = targetIdentity.fingerprint;
				bindingFingerprint = targetIdentity.baseBindingFingerprint;
			} catch (error) {
				warnings.push(
					`ssh target ${target.alias} fingerprint unavailable: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
			targets.push({
				alias: target.alias,
				host: target.host,
				...(target.user !== undefined ? { user: target.user } : {}),
				...(target.port !== undefined ? { port: target.port } : {}),
				...(target.description !== undefined ? { description: target.description } : {}),
				fingerprint,
				bindingFingerprint,
				identityAssurance:
					base.mode.mode === "host-configured" ? "host-configured-unverified" : "isolated-config-digest-bound",
			});
		}
		const auditWrite = appendSshAudit(
			base.paths,
			input.clock,
			{ action: "status", target: "*", permission: "allow", outcome: "allowed" },
			false,
		);
		if (!auditWrite.written && auditWrite.warning !== undefined) warnings.push(auditWrite.warning);
		return okRead({
			name: "ssh",
			configEnabled: true,
			sshConfigMode: base.mode.mode,
			isolatedConfigPath: base.mode.isolatedConfigPath ?? null,
			isolatedConfigPresent,
			hostConfigured: base.mode.mode === "host-configured",
			portAvailable: !isPortDisabled(input.processPort),
			targets,
			readOnlyScripts: (base.config.readOnlyScripts ?? []).length,
			srvstatus: { script: SRVSTATUS_SCRIPT, remoteArgv: ["bash", `~/${SRVSTATUS_SCRIPT}`], allowedArgs: [] },
			plans: { count: listed.plans.length, items: listed.plans.slice(-20), errors: listed.errors },
			audit,
			permissions: SSH_ACTION_PERMISSIONS,
			warnings,
			auditWritten: auditWrite.written,
			...sshMetaFor(input, base),
		});
	} catch (error) {
		return failFromError(error);
	}
}

export async function sshListPlans(input: SshListPlansInput): Promise<WorkflowResult<Record<string, unknown>>> {
	try {
		const base = resolveBaseContext(input);
		const listed = listPlanSummaries(base.paths);
		const aliasFilter = input.alias;
		if (aliasFilter !== undefined && (typeof aliasFilter !== "string" || !SAFE_ID_PATTERN.test(aliasFilter))) {
			throw new WorkflowOperationError("INVALID_INPUT", "alias filter is invalid");
		}
		const statusFilter = input.status;
		if (
			statusFilter !== undefined &&
			(typeof statusFilter !== "string" || !(PLAN_STATUSES as readonly string[]).includes(statusFilter))
		) {
			throw new WorkflowOperationError("INVALID_INPUT", "status filter is invalid");
		}
		const plans = listed.plans.filter(
			(plan) =>
				(aliasFilter === undefined || plan.target === aliasFilter) &&
				(statusFilter === undefined || plan.status === statusFilter),
		);
		const auditWrite = appendSshAudit(
			base.paths,
			input.clock,
			{
				action: "list_plans",
				target: aliasFilter ?? "*",
				permission: "allow",
				outcome: "allowed",
			},
			false,
		);
		const warnings: string[] = [];
		const hostWarning = hostConfiguredWarning(base);
		if (hostWarning !== null) warnings.push(hostWarning);
		if (!auditWrite.written && auditWrite.warning !== undefined) warnings.push(auditWrite.warning);
		return okRead({
			count: plans.length,
			total: listed.plans.length,
			plans,
			errors: listed.errors,
			audit: readSshAuditSummary(base.paths),
			auditWritten: auditWrite.written,
			warnings,
			...sshMetaFor(input, base),
		});
	} catch (error) {
		return failFromError(error);
	}
}

export async function sshRead(input: SshReadInput): Promise<WorkflowResult<Record<string, unknown>>> {
	try {
		const base = resolveBaseContext(input);
		const identity = resolveTargetIdentity(base, input.alias);
		requirePort(input);
		const remotePath = normalizeRemoteRelativePath(input.remotePath, "remotePath");
		const maxOutputBytes = normalizeOutputCap(input.maxOutputBytes);
		const result = await runSshInvocation(input, base, identity, ["cat", "--", remotePath], "read", false, {
			maxOutputBytes,
		});
		if (!result.ok) {
			appendSshAudit(
				base.paths,
				input.clock,
				{
					action: "read",
					target: identity.target.alias,
					permission: "allow",
					outcome: "failed",
					reason: result.error.message,
				},
				false,
			);
			return result;
		}
		const auditWrite = appendSshAudit(
			base.paths,
			input.clock,
			{ action: "read", target: identity.target.alias, permission: "allow", outcome: "allowed" },
			false,
		);
		const warnings: string[] = [];
		const hostWarning = hostConfiguredWarning(base);
		if (hostWarning !== null) warnings.push(hostWarning);
		if (!auditWrite.written && auditWrite.warning !== undefined) warnings.push(auditWrite.warning);
		return okRead(
			{
				target: identity.target.alias,
				alias: identity.target.alias,
				remotePath,
				remoteArgv: ["cat", "--", remotePath],
				content: result.data.stdout,
				bytes: Buffer.byteLength(result.data.stdout, "utf8"),
				sha256: sha256Prefixed(result.data.stdout),
				exitCode: result.data.exitCode,
				auditWritten: auditWrite.written,
				warnings,
				...sshMetaFor(input, base),
			},
			warnings,
		);
	} catch (error) {
		return failFromError(error);
	}
}

function normalizeOutputCap(raw: unknown): number {
	if (raw === undefined) return MAX_PROCESS_OUTPUT_BYTES;
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 16_777_216) {
		throw new WorkflowOperationError("INVALID_INPUT", "maxOutputBytes must be a positive bounded integer");
	}
	return raw;
}

export async function sshSrvStatus(input: SshSrvStatusInput): Promise<WorkflowResult<Record<string, unknown>>> {
	try {
		const base = resolveBaseContext(input);
		const identity = resolveTargetIdentity(base, input.alias);
		requirePort(input);
		if (input.args !== undefined && (!Array.isArray(input.args) || input.args.length > 0)) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"srvstatus is the sole fixed zero-argument no-approval script; arbitrary args are denied",
			);
		}
		const job = input.jobId;
		const scheduler = input.scheduler;
		let remoteArgv = ["bash", "~/" + SRVSTATUS_SCRIPT];
		if (job !== undefined || scheduler !== undefined) {
			if (typeof job !== "string" || !jobPattern.test(job))
				throw new WorkflowOperationError("INVALID_INPUT", "Provide the original job ID");
			if (scheduler === "slurm") remoteArgv = ["sacct", "-n", "-P", "-j", job];
			else if (scheduler === "pbs") remoteArgv = ["qstat", "-xf", job];
			else throw new WorkflowOperationError("INVALID_INPUT", "scheduler must be slurm or pbs");
		}
		const result = await runSshInvocation(input, base, identity, remoteArgv, "srvstatus", false);
		if (!result.ok) {
			appendSshAudit(
				base.paths,
				input.clock,
				{
					action: "srvstatus",
					target: identity.target.alias,
					permission: "allow",
					outcome: "failed",
					reason: result.error.message,
				},
				false,
			);
			return result;
		}
		const auditWrite = appendSshAudit(
			base.paths,
			input.clock,
			{ action: "srvstatus", target: identity.target.alias, permission: "allow", outcome: "allowed" },
			false,
		);
		const warnings: string[] = [];
		const hostWarning = hostConfiguredWarning(base);
		if (hostWarning !== null) warnings.push(hostWarning);
		if (!auditWrite.written && auditWrite.warning !== undefined) warnings.push(auditWrite.warning);
		return okRead(
			{
				target: identity.target.alias,
				alias: identity.target.alias,
				...(job
					? {
							scheduler,
							jobId: job,
							observedAt: normalizeIsoNow(input.clock),
							schedulerState: schedulerState(scheduler, String(job), result.data.stdout),
							...(scheduler === "slurm" && typeof job === "string" && job.includes("_")
								? { parentJobId: job.split("_")[0] }
								: {}),
							observation: result.data.stdout.trim() ? "reported" : "unknown",
							artifactsVerified: false,
						}
					: { script: SRVSTATUS_SCRIPT }),
				remoteArgv,
				args: [],
				content: result.data.stdout,
				bytes: Buffer.byteLength(result.data.stdout, "utf8"),
				sha256: sha256Prefixed(result.data.stdout),
				exitCode: result.data.exitCode,
				auditWritten: auditWrite.written,
				warnings,
				...sshMetaFor(input, base),
			},
			warnings,
		);
	} catch (error) {
		return failFromError(error);
	}
}

export async function sshReadOnlyScript(
	input: SshReadOnlyScriptInput,
): Promise<WorkflowResult<Record<string, unknown>>> {
	try {
		const base = resolveBaseContext(input);
		const identity = resolveTargetIdentity(base, input.alias);
		requirePort(input);
		const scriptPath = normalizeScriptRemotePath(input.scriptPath, "scriptPath");
		if (input.scriptSha256 === undefined) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"read-only script requires explicit scriptSha256 matching the registered hash",
			);
		}
		const requestedHash = normalizeDigestField(input.scriptSha256, "scriptSha256");
		const rawArgs = input.args ?? [];
		if (!Array.isArray(rawArgs) || rawArgs.length > 32) {
			throw new WorkflowOperationError("INVALID_INPUT", "args must be a bounded array");
		}
		const args = rawArgs.map((arg) => {
			if (!isSafeRemoteToken(arg)) {
				throw new WorkflowOperationError("PATH_DENIED", "read-only script arg contains unsafe characters");
			}
			return arg as string;
		});
		const matches = identity.readOnlyScripts.filter(
			(registration) =>
				registration.scriptPath !== null &&
				registration.scriptPath === scriptPath &&
				registration.scriptSha256 === requestedHash &&
				args.length === registration.allowedArgs.length &&
				args.every((arg, index) => arg === registration.allowedArgs[index]) &&
				registration.host !== null &&
				registration.host === identity.target.host &&
				registration.user === (identity.target.user ?? null) &&
				registration.port === (identity.target.port ?? null) &&
				(registration.targetFingerprint === null ||
					registration.targetFingerprint === identity.baseBindingFingerprint),
		);
		if (matches.length === 0) {
			throw new WorkflowOperationError(
				"UNAUTHORIZED",
				"read-only script is not registered for this alias/projectRoot/hash/args (fail-closed; never inferred from text)",
				{ reason: "read_only_script_not_registered" },
			);
		}
		const registration = matches[0];
		// Engine-constructed fixed argv for a registered script: bash + safe script path + registered args.
		const remoteArgv = ["bash", scriptPath, ...args];
		if (!remoteArgv.every((token) => isSafeRemoteToken(token))) {
			throw new WorkflowOperationError("PATH_DENIED", "read-only script argv contains unsafe characters");
		}
		const check = await runSshInvocation(input, base, identity, ["sha256sum", "--", scriptPath], "srvstatus", false);
		if (!check.ok) return check;
		const digest = /^([a-fA-F0-9]{64})[ \t]+[^\n]+$/.exec(check.data.stdout.trim())?.[1];
		const observed = digest ? "sha256:" + digest.toLowerCase() : null;
		if (observed !== registration.scriptSha256) {
			const reason = observed ? "script_hash_mismatch" : "script_hash_unverified";
			appendSshAudit(
				base.paths,
				input.clock,
				{
					action: "read_only_script",
					target: identity.target.alias,
					permission: "deny",
					outcome: "failed",
					reason,
					scriptSha256: registration.scriptSha256,
				},
				false,
			);
			return failResult(
				{
					code: "CONFLICT",
					message:
						"Remote script hash does not match or is unverified. Execution refused. Check the file and confirm registration again.",
					details: { reason, expected: registration.scriptSha256, observed },
				},
				"not_committed",
			);
		}
		const result = await runSshInvocation(input, base, identity, remoteArgv, "srvstatus", false);
		if (!result.ok) {
			appendSshAudit(
				base.paths,
				input.clock,
				{
					action: "read_only_script",
					target: identity.target.alias,
					permission: "allow",
					outcome: "failed",
					reason: result.error.message,
					scriptSha256: registration.scriptSha256,
				},
				false,
			);
			return result;
		}
		const auditWrite = appendSshAudit(
			base.paths,
			input.clock,
			{
				action: "read_only_script",
				target: identity.target.alias,
				permission: "allow",
				outcome: "allowed",
				scriptSha256: registration.scriptSha256,
			},
			false,
		);
		const warnings: string[] = [];
		const hostWarning = hostConfiguredWarning(base);
		if (hostWarning !== null) warnings.push(hostWarning);
		if (registration.targetFingerprint === null) {
			warnings.push(
				"read-only script registration lacks targetFingerprint binding; host/user/port field binding only",
			);
		}
		if (!auditWrite.written && auditWrite.warning !== undefined) warnings.push(auditWrite.warning);
		const scriptSha256Verification = {
			status: "matched",
			method: "sha256sum-before-execution",
			expected: registration.scriptSha256,
			observed: [observed],
		};
		return okRead(
			{
				target: identity.target.alias,
				alias: identity.target.alias,
				scriptPath,
				scriptSha256: registration.scriptSha256,
				args,
				remoteArgv,
				content: result.data.stdout,
				bytes: Buffer.byteLength(result.data.stdout, "utf8"),
				sha256: sha256Prefixed(result.data.stdout),
				exitCode: result.data.exitCode,
				scriptTargetFingerprintVerified: registration.targetFingerprint !== null,
				scriptSha256Verification,
				auditWritten: auditWrite.written,
				warnings,
				...sshMetaFor(input, base),
			},
			warnings,
		);
	} catch (error) {
		return failFromError(error);
	}
}

export async function sshPlan(input: SshPlanInput): Promise<WorkflowResult<Record<string, unknown>>> {
	try {
		const base = resolveBaseContext(input);
		const identity = resolveTargetIdentity(base, input.alias);
		requirePort(input);
		const createdAt = normalizeIsoNow(input.clock);
		const planId = input.planId !== undefined ? normalizePlanId(input.planId) : generatePlanId(createdAt);
		const prepared = prepareSshPlanAction(input, base, identity, planId);
		const baseRecord = {
			schemaVersion: SSH_APPROVAL_LEDGER_SCHEMA_VERSION,
			id: planId,
			createdAt,
			target: identity.target.alias,
			action: prepared.action,
			planClass: prepared.planClass,
			summary: prepared.summary,
			expectedEffect: prepared.expectedEffect,
			commands: prepared.commands,
			status: "planned" as const,
			...(prepared.remotePath !== undefined ? { remotePath: prepared.remotePath } : {}),
			...(prepared.localPath !== undefined ? { localPath: prepared.localPath } : {}),
			...(prepared.contentHash !== undefined ? { contentHash: prepared.contentHash } : {}),
			...(prepared.contentLength !== undefined ? { contentLength: prepared.contentLength } : {}),
			...(prepared.managedSection !== undefined ? { managedSection: prepared.managedSection } : {}),
			...(prepared.managedLine !== undefined ? { managedLine: prepared.managedLine } : {}),
			targetHost: prepared.targetHost,
			...(prepared.backupRemotePath !== undefined ? { backupRemotePath: prepared.backupRemotePath } : {}),
			remoteCommands: prepared.remoteCommands,
			fingerprint: identity.fingerprint,
		};
		const planDigest = planDigestFor(baseRecord as SshPlanRecordExt);
		const receipt = receiptFor(planDigest, identity.fingerprint);
		const record = validatePlanRecord({ ...baseRecord, planDigest, receipt }, planId);
		writePlanCreate(base.paths, planId, record);
		const readback = readPlanRecord(base.paths, planId);
		if (!readback.ok) {
			throw new WorkflowOperationError("IO_FAILED", "ssh plan write readback failed", {
				reason: "plan_readback_failed",
			});
		}
		const auditWrite = appendSshAudit(
			base.paths,
			input.clock,
			{
				action: "plan",
				target: identity.target.alias,
				permission: "allow",
				outcome: "planned",
				planId,
			},
			false,
		);
		const warnings: string[] = [];
		const hostWarning = hostConfiguredWarning(base);
		if (hostWarning !== null) warnings.push(hostWarning);
		if (!auditWrite.written && auditWrite.warning !== undefined) warnings.push(auditWrite.warning);
		return okCommitted({
			planId,
			planPath: planRelativePath(planId),
			status: "planned",
			action: prepared.action,
			target: identity.target.alias,
			alias: identity.target.alias,
			targetHost: prepared.targetHost,
			...(prepared.backupRemotePath !== undefined ? { backupRemotePath: prepared.backupRemotePath } : {}),
			planDigest,
			fingerprint: identity.fingerprint,
			receipt,
			summary: prepared.summary,
			expectedEffect: prepared.expectedEffect,
			commands: prepared.commands,
			remoteCommands: prepared.remoteCommands,
			plan: record,
			confirmation: describeSshPlanForConfirmation(record),
			auditWritten: auditWrite.written,
			warnings,
			...sshMetaFor(input, base),
		});
	} catch (error) {
		return failFromError(error);
	}
}

export async function sshApprove(input: SshApproveInput): Promise<WorkflowResult<Record<string, unknown>>> {
	try {
		const base = resolveBaseContext(input);
		requirePort(input);
		const approvalKey = requireApprovalKeyForApprove(input);
		const planId = normalizePlanId(input.planId);
		const read = readPlanRecord(base.paths, planId);
		if (!read.ok) return read;
		const record = read.data.plan;
		if (record.status !== "planned") {
			throw new WorkflowOperationError(
				"CONFLICT",
				`ssh plan ${planId} has status ${record.status}; only planned plans can be approved (zero writes)`,
				{ reason: "ssh_plan_not_planned", status: record.status, planId },
			);
		}
		if (record.planDigest === undefined || record.fingerprint === undefined || record.receipt === undefined) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`ssh plan ${planId} lacks binding fields (legacy/unbound plan); create a new plan (zero writes)`,
				{ reason: "ssh_plan_unbound", planId },
			);
		}
		const inputDigest = normalizeDigestField(input.planDigest, "planDigest");
		const inputFingerprint = normalizeDigestField(
			input.fingerprint ?? input.targetIdentity ?? input.targetFingerprint,
			"fingerprint",
		);
		const recomputedDigest = planDigestFor(record);
		if (recomputedDigest !== record.planDigest || inputDigest !== record.planDigest) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`ssh plan ${planId} planDigest mismatch or record tampered; approval refused (zero writes)`,
				{ reason: "ssh_plan_digest_mismatch", planId },
			);
		}
		if (record.receipt !== receiptFor(record.planDigest, record.fingerprint)) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`ssh plan ${planId} receipt does not match plan binding; approval refused (zero writes)`,
				{ reason: "ssh_plan_receipt_mismatch", planId },
			);
		}
		const identity = resolveTargetIdentity(base, record.target);
		if (identity.fingerprint !== record.fingerprint || inputFingerprint !== record.fingerprint) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`ssh target identity/config/script fingerprint changed for plan ${planId}; create and approve a new plan (zero writes)`,
				{
					reason: "ssh_target_fingerprint_changed",
					planId,
					plannedFingerprint: record.fingerprint,
					currentFingerprint: identity.fingerprint,
				},
			);
		}
		const approvedAt = normalizeIsoNow(input.clock);
		const approvedBy = normalizeApprovedBy(input.approvedBy);
		const unsignedApproved = validatePlanRecord({ ...record, status: "approved", approvedBy, approvedAt }, planId);
		const approvalMac = approvalMacFor(unsignedApproved, approvalKey);
		const nextRecord = validatePlanRecord({ ...unsignedApproved, approvalMac }, planId);
		if (planDigestFor(nextRecord) !== record.planDigest) {
			throw new WorkflowOperationError("CONFLICT", "ssh plan body changed during approval (zero writes)");
		}
		writePlanUpdate(base.paths, planId, nextRecord);
		const auditWrite = appendSshAudit(
			base.paths,
			input.clock,
			{
				action: "approve",
				target: record.target,
				permission: "approve",
				outcome: "approved",
				planId,
			},
			false,
		);
		const warnings: string[] = [];
		const hostWarning = hostConfiguredWarning(base);
		if (hostWarning !== null) warnings.push(hostWarning);
		if (!auditWrite.written && auditWrite.warning !== undefined) warnings.push(auditWrite.warning);
		return okCommitted({
			planId,
			target: record.target,
			action: record.action,
			status: "approved",
			planDigest: record.planDigest,
			fingerprint: record.fingerprint,
			receipt: record.receipt,
			approvedBy,
			approvedAt,
			approvalMac,
			plan: nextRecord,
			auditWritten: auditWrite.written,
			warnings,
			...sshMetaFor(input, base),
		});
	} catch (error) {
		return failFromError(error);
	}
}

function sanitizeResultText(value: string): string {
	const cleaned = value
		.replace(/[\u0000-\u001f\u007f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return (cleaned.length > 0 ? cleaned : "ssh execution result").slice(0, 1000);
}

function boundedText(value: string, maxChars = 4000): string {
	return value.length > maxChars ? value.slice(0, maxChars) : value;
}

function failureStatusFor(result: Extract<WorkflowResult<unknown>, { ok: false }>): "failed" | "unknown" {
	const reason = typeof result.error.details?.reason === "string" ? result.error.details.reason : "";
	const exitCode = result.error.details?.exitCode;
	if (
		reason === "process_exit_code_not_allowed" &&
		typeof exitCode === "number" &&
		exitCode !== 0 &&
		exitCode !== 255
	) {
		return "failed";
	}
	return "unknown";
}

function preflightDownloadTarget(paths: StoragePaths, localPath: string): void {
	const resolved = resolveNoSymlinkProjectPath(paths, localPath, true);
	if (!resolved.exists) return;
	let stats: ReturnType<typeof lstatSync>;
	try {
		stats = lstatSync(resolved.absolutePath);
	} catch {
		throw new WorkflowOperationError(
			"PATH_DENIED",
			"ssh download local target must be a regular single-link file (symlink/hardlink denied)",
			{ reason: "download_local_target_unsafe" },
		);
	}
	if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1) {
		throw new WorkflowOperationError(
			"PATH_DENIED",
			"ssh download local target must be a regular single-link file (directory/symlink/hardlink denied)",
			{ reason: "download_local_target_unsafe" },
		);
	}
}

function writeDownloadLocalWithBackup(
	base: SshBaseContext,
	planId: string,
	localPathRaw: unknown,
	content: Buffer,
): {
	readonly path: string;
	readonly bytes: number;
	readonly sha256: string;
	readonly backupPath: string | null;
	readonly overwrote: boolean;
} {
	const localPath = normalizeLocalRelativePath(localPathRaw, "localPath");
	preflightDownloadTarget(base.paths, localPath);
	const resolved = resolveNoSymlinkProjectPath(base.paths, localPath, true);
	const absolutePath = resolved.absolutePath;
	let oldBytes: Buffer | null = null;
	let backupPath: string | null = null;
	if (resolved.exists) {
		const stats = lstatSync(absolutePath);
		if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1) {
			throw new WorkflowOperationError("PATH_DENIED", "download local target is not a safe regular file");
		}
		oldBytes = readFileSync(absolutePath) as Buffer;
		if (!Buffer.isBuffer(oldBytes)) throw new WorkflowOperationError("IO_FAILED", "download backup read failed");
		const backupRel = `state/.workflow/connectors/backups/${planId}/${localPath}`;
		const backupResolved = resolveNoSymlinkProjectPath(base.paths, backupRel, true);
		if (backupResolved.exists) {
			throw new WorkflowOperationError("CONFLICT", "ssh download backup target already exists; refusing overwrite");
		}
		const backupParent = dirname(backupResolved.absolutePath);
		if (!existsSync(backupParent)) ensurePrivateDir(backupParent);
		writeFileAtomic(backupResolved.absolutePath, oldBytes, { mode: 0o600, createOnly: true });
		const backupReadback = readFileSync(backupResolved.absolutePath) as Buffer;
		if (!Buffer.isBuffer(backupReadback) || !backupReadback.equals(oldBytes)) {
			throw new WorkflowOperationError("IO_FAILED", "ssh download backup readback verification failed");
		}
		backupPath = backupRel;
	}
	const parentDir = dirname(absolutePath);
	if (!existsSync(parentDir)) ensurePrivateDir(parentDir);
	try {
		writeFileAtomic(absolutePath, content, { mode: 0o600 });
		const readback = readFileSync(absolutePath);
		if (!readback.equals(content)) {
			throw new WorkflowOperationError("IO_FAILED", "ssh download local readback verification failed");
		}
	} catch (error) {
		try {
			if (oldBytes !== null) writeFileAtomic(absolutePath, oldBytes, { mode: 0o600 });
			else if (existsSync(absolutePath)) unlinkSync(absolutePath);
		} catch {
			throw new WorkflowOperationError(
				"IO_FAILED",
				`ssh download local write failed and rollback failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		throw error;
	}
	return {
		path: localPath,
		bytes: content.length,
		sha256: sha256Prefixed(content),
		backupPath,
		overwrote: oldBytes !== null,
	};
}

export async function sshExecute(input: SshExecuteInput): Promise<WorkflowResult<Record<string, unknown>>> {
	try {
		const base = resolveBaseContext(input);
		requirePort(input);
		const approvalKey = requireApprovalKeyForExecute(input);
		const planId = normalizePlanId(input.planId);
		const read = readPlanRecord(base.paths, planId);
		if (!read.ok) return read;
		const record = read.data.plan;
		if (record.status !== "approved") {
			throw new WorkflowOperationError(
				"CONFLICT",
				`ssh plan ${planId} has status ${record.status}; execution requires an approved plan (zero writes)`,
				{ reason: "ssh_plan_not_approved", status: record.status, planId },
			);
		}
		if (
			record.planDigest === undefined ||
			record.fingerprint === undefined ||
			record.receipt === undefined ||
			record.remoteCommands === undefined ||
			record.remoteCommands.length === 0
		) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`ssh plan ${planId} lacks execution binding fields; create a new plan (zero writes)`,
				{ reason: "ssh_plan_unbound", planId },
			);
		}
		const inputDigest = normalizeDigestField(input.planDigest, "planDigest");
		const inputReceipt = normalizeDigestField(input.receipt, "receipt");
		if (planDigestFor(record) !== record.planDigest || inputDigest !== record.planDigest) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`ssh plan ${planId} planDigest mismatch or record tampered; execution refused (zero writes)`,
				{ reason: "ssh_plan_digest_mismatch", planId },
			);
		}
		if (record.receipt !== receiptFor(record.planDigest, record.fingerprint) || inputReceipt !== record.receipt) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`ssh plan ${planId} receipt mismatch or changed; execution refused (zero writes)`,
				{ reason: "ssh_plan_receipt_mismatch", planId },
			);
		}
		const identity = resolveTargetIdentity(base, record.target);
		if (identity.fingerprint !== record.fingerprint) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`ssh target identity/config/script fingerprint changed for plan ${planId}; re-plan and re-approve required (zero writes)`,
				{
					reason: "ssh_target_fingerprint_changed",
					planId,
					plannedFingerprint: record.fingerprint,
					currentFingerprint: identity.fingerprint,
				},
			);
		}
		if (record.approvalMac === undefined || !verifyApprovalMac(record, approvalKey)) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`ssh plan ${planId} approvalMac missing or HMAC verification failed with host approvalKey; execution refused (zero writes, zero port calls)`,
				{ reason: "ssh_approval_mac_invalid", planId },
			);
		}

		const action = record.action;
		if (!PLANTABLE_ACTIONS.includes(action)) {
			throw new WorkflowOperationError("SCHEMA_INVALID", `ssh plan action ${action} is not executable`);
		}
		const remoteCommands = record.remoteCommands.map((command, index) =>
			validateStrictRemoteArgv(command, `plan.remoteCommands[${index}]`),
		);
		let stdinContent: string | undefined;
		let backupRemoteArgv: string[] | null = null;
		if (action === "write" || action === "update_md") {
			const normalized = normalizeRemoteContent(input.content, "content");
			if (normalized.contentHash !== record.contentHash || normalized.contentLength !== record.contentLength) {
				throw new WorkflowOperationError(
					"CONFLICT",
					`ssh content changed or does not match approved ${action} plan hash/length (zero writes)`,
					{ reason: "ssh_content_mismatch", planId },
				);
			}
			if (action === "update_md") {
				if (record.remotePath !== "SERVERS.md") {
					throw new WorkflowOperationError("SCHEMA_INVALID", "update_md plan must target SERVERS.md");
				}
				validateServersMdManagedUpdate(normalized.content, record.managedSection, record.managedLine);
			}
			if (record.remotePath === undefined || record.backupRemotePath === undefined) {
				throw new WorkflowOperationError(
					"CONFLICT",
					`ssh ${action} plan ${planId} lacks bound remotePath/backupRemotePath; create a new plan (zero writes)`,
					{ reason: "ssh_plan_unbound", planId },
				);
			}
			if (record.backupRemotePath === record.remotePath) {
				throw new WorkflowOperationError("SCHEMA_INVALID", "ssh backupRemotePath must differ from remotePath");
			}
			backupRemoteArgv = validateStrictRemoteArgv(
				["cp", "-p", "--", record.remotePath, record.backupRemotePath],
				"plan.backupRemoteCommand",
			);
			stdinContent = normalized.content;
		} else if (action === "upload") {
			const local = loadLocalTransferFile(base, record.localPath);
			if (local.contentHash !== record.contentHash || local.contentLength !== record.contentLength) {
				throw new WorkflowOperationError(
					"CONFLICT",
					"ssh local upload file changed since plan approval (hash/length mismatch; zero writes)",
					{ reason: "ssh_upload_local_changed", planId },
				);
			}
			if (record.remotePath === undefined || record.backupRemotePath === undefined) {
				throw new WorkflowOperationError(
					"CONFLICT",
					`ssh upload plan ${planId} lacks bound remotePath/backupRemotePath; create a new plan (zero writes)`,
					{ reason: "ssh_plan_unbound", planId },
				);
			}
			if (record.backupRemotePath === record.remotePath) {
				throw new WorkflowOperationError("SCHEMA_INVALID", "ssh backupRemotePath must differ from remotePath");
			}
			backupRemoteArgv = validateStrictRemoteArgv(
				["cp", "-p", "--", record.remotePath, record.backupRemotePath],
				"plan.backupRemoteCommand",
			);
			stdinContent = local.content;
		} else if (action === "download") {
			if (record.remotePath === undefined || record.localPath === undefined) {
				throw new WorkflowOperationError("SCHEMA_INVALID", "download plan is missing remotePath/localPath");
			}
			preflightDownloadTarget(base.paths, normalizeLocalRelativePath(record.localPath, "localPath"));
		} else if (action === "execute") {
			if (remoteCommands.length === 0) {
				throw new WorkflowOperationError("INVALID_INPUT", "execute plan has no commands");
			}
		}

		consumeApprovalOnce(input.agentDir, planId, record.approvalMac);
		// Persist the executing state before any remote effect (crash-safe: not approved afterwards).
		const executingRecord = validatePlanRecord({ ...record, status: "executing" }, planId);
		writePlanUpdate(base.paths, planId, executingRecord);
		appendSshAudit(
			base.paths,
			input.clock,
			{
				action,
				target: record.target,
				permission: "approve",
				outcome: "executing",
				planId,
			},
			false,
		);

		let auditBackupPath: string | null = null;
		let overwrote = false;
		const finishFailure = (
			status: "failed" | "unknown",
			error: WorkflowError,
			reason: string,
			exitCode: number | null,
		): WorkflowResult<Record<string, unknown>> => {
			const resultText = sanitizeResultText(
				`${action} ${status} on ${record.target}: ${error.code} ${error.message} (${reason})`,
			);
			const failedRecord = validatePlanRecord({ ...record, status, result: resultText }, planId);
			writePlanUpdate(base.paths, planId, failedRecord);
			appendSshAudit(
				base.paths,
				input.clock,
				{
					action,
					target: record.target,
					permission: "approve",
					outcome: status,
					planId,
					exitCode,
					reason,
					backupPath: auditBackupPath,
					overwrote,
				},
				false,
			);
			return failResult<Record<string, unknown>>(
				{
					code: error.code,
					message: `${error.message}; ssh plan ${planId} status is ${status} (no automatic retry)`,
					details: {
						...(error.details ?? {}),
						planId,
						action,
						target: record.target,
						status,
						reason,
						backupPath: auditBackupPath,
						overwrote,
						planConsumed: true,
						retryAllowed: false,
						externalEffect: "unknown",
					},
				},
				"unknown",
			);
		};

		let lastStdout = "";
		let lastExitCode: number | null = null;
		const exitCodes: number[] = [];
		let combinedStdout = "";
		let combinedStderr = "";
		if (backupRemoteArgv !== null) {
			const backupRun = await runSshInvocation(input, base, identity, backupRemoteArgv, "backup", true, {
				timeoutMs: SSH_DEFAULT_TIMEOUT_MS,
				maxOutputBytes: MAX_PROCESS_OUTPUT_BYTES,
				allowExitCodes: [0, 1, 2],
			});
			if (!backupRun.ok) {
				const status = failureStatusFor(backupRun);
				const reason =
					typeof backupRun.error.details?.reason === "string"
						? backupRun.error.details.reason
						: "ssh_backup_failed";
				const exitCode =
					typeof backupRun.error.details?.exitCode === "number" ? backupRun.error.details.exitCode : null;
				return finishFailure(status, backupRun.error, `backup_${reason}`, exitCode);
			}
			if (backupRun.data.signal !== null) {
				return finishFailure(
					"unknown",
					new WorkflowOperationError("IO_FAILED", "remote backup was terminated by signal; overwrite refused"),
					"backup_signal",
					backupRun.data.exitCode,
				);
			}
			if (backupRun.data.exitCode === 0) {
				overwrote = true;
				auditBackupPath = record.backupRemotePath ?? null;
			} else if (backupRun.data.exitCode === 1 || backupRun.data.exitCode === 2) {
				const stderrText = backupRun.data.stderr ?? "";
				const absent =
					/No such file or directory/i.test(stderrText) &&
					!/(?:Permission denied|Operation not permitted|Read-only file system|No space left|I\/O error)/i.test(
						stderrText,
					);
				if (!absent) {
					return finishFailure(
						"failed",
						new WorkflowOperationError(
							"IO_FAILED",
							`remote backup failed with exit code ${backupRun.data.exitCode}; overwrite refused (zero write)`,
							{ reason: "backup_failed", category: sshDiagnostic(stderrText, backupRun.data.exitCode)[0] },
						),
						"backup_failed",
						backupRun.data.exitCode,
					);
				}
				overwrote = false;
				auditBackupPath = null;
			} else {
				return finishFailure(
					"failed",
					new WorkflowOperationError(
						"IO_FAILED",
						`remote backup returned unexpected exit code ${backupRun.data.exitCode}; overwrite refused`,
					),
					"backup_exit_code_unexpected",
					backupRun.data.exitCode,
				);
			}
			appendSshAudit(
				base.paths,
				input.clock,
				{
					action: "backup",
					target: record.target,
					permission: "approve",
					outcome: overwrote ? "backed-up" : "absent",
					planId,
					backupPath: auditBackupPath,
					overwrote,
				},
				false,
			);
		}
		if (action === "update_md" && overwrote) {
			const read = await runSshInvocation(input, base, identity, ["cat", "--", "SERVERS.md"], "read", false);
			if (!read.ok) return finishFailure("failed", read.error, "read_before_merge", null);
			const original = read.data.stdout;
			const proposed = stdinContent!;
			const section = record.managedSection;
			let merged: string | undefined;
			if (section) {
				const start = "<!-- wf:managed:start " + section + " -->";
				const end = "<!-- wf:managed:end " + section + " -->";
				const a = original.indexOf(start),
					b = original.indexOf(end);
				const block = proposed.slice(proposed.indexOf(start), proposed.indexOf(end) + end.length);
				if (a < 0 && b < 0) merged = original + "\n" + block + "\n";
				else if (a >= 0 && b > a && original.lastIndexOf(start) === a && original.lastIndexOf(end) === b)
					merged = original.slice(0, a) + block + original.slice(b + end.length);
			} else if (record.managedLine) {
				const lines = original.split("\n");
				const index = record.managedLine - 1;
				if (index < lines.length) {
					lines[index] = proposed.split("\n")[index];
					merged = lines.join("\n");
				}
			}
			if (merged === undefined || original.includes("\uFFFD"))
				return finishFailure(
					"failed",
					new WorkflowOperationError("CONFLICT", "Cannot locate managed SERVERS.md scope"),
					"merge_conflict",
					null,
				);
			stdinContent = merged;
			const unchanged = await runSshInvocation(
				input,
				base,
				identity,
				["cmp", "-s", "--", "SERVERS.md", record.backupRemotePath!],
				"compare",
				false,
			);
			if (!unchanged.ok) return finishFailure("failed", unchanged.error, "remote_changed", null);
		}
		for (const remoteArgv of remoteCommands) {
			const run = await runSshInvocation(input, base, identity, remoteArgv, action, true, {
				timeoutMs: action === "execute" ? SSH_EXECUTE_TIMEOUT_MS : SSH_DEFAULT_TIMEOUT_MS,
				maxOutputBytes: MAX_PROCESS_OUTPUT_BYTES,
				rawBytes: action === "upload" || action === "download",
				...(stdinContent !== undefined ? { stdin: stdinContent } : {}),
			});
			if (!run.ok) {
				const status = failureStatusFor(run);
				const reason =
					typeof run.error.details?.reason === "string" ? run.error.details.reason : "ssh_process_failed";
				const exitCode = typeof run.error.details?.exitCode === "number" ? run.error.details.exitCode : null;
				return finishFailure(status, run.error, reason, exitCode);
			}
			lastStdout = run.data.stdout;
			lastExitCode = run.data.exitCode;
			exitCodes.push(run.data.exitCode);
			combinedStdout += run.data.stdout;
			combinedStderr += run.data.stderr;
		}

		let downloaded: ReturnType<typeof writeDownloadLocalWithBackup> | null = null;
		if (action === "download") {
			const localPath = normalizeLocalRelativePath(record.localPath, "localPath");
			const content = Buffer.from(lastStdout, "latin1");
			try {
				downloaded = writeDownloadLocalWithBackup(base, planId, localPath, content);
				auditBackupPath = downloaded.backupPath;
				overwrote = downloaded.overwrote;
			} catch (error) {
				const workflowError =
					error instanceof WorkflowOperationError
						? error
						: new WorkflowOperationError(
								"IO_FAILED",
								`ssh download local write failed: ${error instanceof Error ? error.message : String(error)}`,
							);
				return finishFailure("failed", workflowError, "download_local_write_failed", lastExitCode);
			}
		}

		const submit = action === "execute" && remoteCommands.length === 1 ? remoteCommands[0][0] : undefined;
		const jobId =
			submit === "sbatch"
				? lastStdout.trim().match(/^(?:Submitted batch job )?(\d+)(?:;[\w.-]+)?$/)?.[1]
				: submit === "qsub"
					? lastStdout.trim().match(/^(\d+(?:\.[\w.-]+)?)$/)?.[1]
					: undefined;
		if ((submit === "sbatch" || submit === "qsub") && !jobId)
			return finishFailure(
				"unknown",
				new WorkflowOperationError("IO_FAILED", "Submission receipt missing. Reconcile before resubmitting."),
				"missing_job_id",
				lastExitCode,
			);
		const resultText = sanitizeResultText(
			jobId
				? "submission receipt " + submit + " " + jobId + " on " + record.target + " " + normalizeIsoNow(input.clock)
				: action === "download" && downloaded
					? `download executed on ${record.target}: ${downloaded.bytes} bytes to ${downloaded.path} (${downloaded.sha256}); overwrote=${downloaded.overwrote} backupPath=${downloaded.backupPath ?? "(none)"}`
					: `execute ${action} on ${record.target}: ${remoteCommands.length} fixed command(s) exit 0; overwrote=${overwrote} backupPath=${auditBackupPath ?? "(none)"}`,
		);
		// The approval was consumed before dispatch. A local write failure cannot
		// invalidate a returned job ID or make that approval safe to reuse.
		const executedRecord = validatePlanRecord({ ...record, status: "executed", result: resultText }, planId);
		let summaryError: string | undefined;
		try {
			writePlanUpdate(base.paths, planId, executedRecord);
		} catch (error) {
			summaryError = error instanceof WorkflowOperationError ? error.code : "IO_FAILED";
		}
		const audit = appendSshAudit(
			base.paths,
			input.clock,
			{
				action,
				target: record.target,
				permission: "approve",
				outcome: "executed",
				planId,
				exitCode: lastExitCode,
				...(jobId ? { jobId, scheduler: submit === "sbatch" ? ("slurm" as const) : ("pbs" as const) } : {}),
				...(summaryError ? { reason: "plan_update_failed" } : {}),
				backupPath: auditBackupPath,
				overwrote,
			},
			false,
		);
		const commandResult = {
			planId,
			action,
			target: record.target,
			remoteOutcome: "success",
			planConsumed: true,
			retryAllowed: false,
			summaryUpdated: !summaryError,
			auditWritten: audit.written,
			receipt: record.receipt,
			exitCode: lastExitCode,
			exitCodes,
			...(action === "execute" ? { artifactsVerified: false } : {}),
			...(jobId ? { jobId, scheduler: submit === "sbatch" ? "slurm" : "pbs" } : {}),
			...(downloaded !== null ? { downloaded } : {}),
			backupPath: auditBackupPath,
			overwrote,
			...sshMetaFor(input, base),
		};
		if (summaryError) {
			return fail(
				"IO_FAILED",
				"SSH command succeeded, but its local plan summary could not be saved. Do not resubmit. Use the receipt to repair only the local summary.",
				{ ...commandResult, reason: "plan_update_failed", summaryError },
				"unknown",
			);
		}
		return okCommitted({
			...commandResult,
			status: "executed",
			planDigest: record.planDigest,
			fingerprint: record.fingerprint,
			stdout: boundedText(combinedStdout),
			stderr: boundedText(combinedStderr),
			plan: executedRecord,
		});
	} catch (error) {
		return failFromError(error);
	}
}

export async function sshWrite(input: SshWriteInput): Promise<WorkflowResult<Record<string, unknown>>> {
	return sshPlan({ ...input, action: "write" });
}

export async function sshUpload(input: SshUploadInput): Promise<WorkflowResult<Record<string, unknown>>> {
	return sshPlan({ ...input, action: "upload" });
}

export async function sshDownload(input: SshDownloadInput): Promise<WorkflowResult<Record<string, unknown>>> {
	return sshPlan({ ...input, action: "download" });
}

export async function sshUpdateMd(input: SshUpdateMdInput): Promise<WorkflowResult<Record<string, unknown>>> {
	return sshPlan({ ...input, action: "update_md" });
}
