// Frozen host connector contracts for Lean Full-Capability v2 (Wave 0, 2026-12-27).
//
// Boundary: engine modules only validate requests, perform local previews and
// decide permission policy. All credentials, network, SSH keys, git/TeX
// processes and subagent dispatch stay behind host-injected ports; default is
// disabled (no port => fail closed). No secret ever enters state/logs/backups/
// prompts; SSH uses an isolated config path via `ssh -F <path>` and never reads
// or copies private key material.
//
// Pure types/constants only: no filesystem/Pi/process/network imports.

import type { WorkflowResult } from "./ports.ts";

export const CONNECTOR_NAMES = ["overleaf", "ssh", "git", "web", "tex", "subagents"] as const;

export type ConnectorName = (typeof CONNECTOR_NAMES)[number];

export const SSH_ACTIONS = [
	"status",
	"srvstatus",
	"read",
	"write",
	"upload",
	"download",
	"plan",
	"list_plans",
	"approve",
	"execute",
	"update_md",
] as const;

export type SshAction = (typeof SSH_ACTIONS)[number];

export const GIT_ACTIONS = ["status", "precheck", "commit"] as const;

/** SSH outside-workspace permission model (frozen). */
export type SshPermissionClass = "allow" | "approve" | "deny";

export const SSH_ACTION_PERMISSIONS: Readonly<Record<SshAction, SshPermissionClass>> = {
	status: "allow",
	srvstatus: "allow",
	read: "allow",
	write: "approve",
	upload: "approve",
	download: "approve",
	plan: "allow",
	list_plans: "allow",
	approve: "approve",
	execute: "approve",
	update_md: "approve",
};

export const SRVSTATUS_SCRIPT = "srvstatus.sh" as const;

/** Whitelisted local process invocation (fixed argv, no shell, bounded). */
export interface ValidatedProcessInvocation {
	readonly binary: string;
	readonly argv: readonly string[];
	readonly cwd: string;
	readonly timeoutMs: number;
	readonly maxOutputBytes: number;
	readonly env: Readonly<Record<string, string>>;
	/** Optional bounded stdin content (used by approved SSH write/upload plans). */
	readonly stdin?: string;
	readonly rawBytes?: boolean;
	/** Exact terminal alias chosen by the SSH engine. Never sourced from invocation.env. */
	readonly terminalAlias?: string;
}

export interface ProcessRunResult {
	readonly code: number | null;
	readonly signal: string | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly truncated: boolean;
	readonly durationMs: number;
}

export interface HostProcessPort {
	/** Local tools may remain available when the host forbids all SSH execution. */
	readonly sshDisabled?: boolean;
	readonly kind: "process";
	readonly disabled?: boolean;
	/** True for synthetic/mock ports; real host ports should set false. */
	readonly mock?: boolean;
	run(invocation: ValidatedProcessInvocation): Promise<WorkflowResult<ProcessRunResult>>;
}

// ---------------------------------------------------------------------------
// Overleaf host port (bind/push/pull only; credentials stay host-side)
// ---------------------------------------------------------------------------

export function normalizeOverleafProjectId(value: unknown): string | undefined {
	return typeof value === "string" && /^[0-9a-f]{24}$/i.test(value) ? value.toLowerCase() : undefined;
}
export const OVERLEAF_LEGACY_HINT =
	"Legacy Overleaf Git settings, endpoints and project names cannot select a project. Preserve the original record and configure the 24-hex project ID. No Git fallback.";
export const OVERLEAF_LEGACY_FIELDS = [
	"endpoint",
	"git",
	"gitUrl",
	"gitRemote",
	"gitBranch",
	"branch",
	"protocol",
	"transport",
] as const;
export function hasLegacyOverleafFields(value: object): boolean {
	return OVERLEAF_LEGACY_FIELDS.some((key) => Object.hasOwn(value, key));
}

export interface OverleafBindingV1 {
	readonly schemaVersion: "pg-overleaf-binding-1";
	/** Non-sensitive remote project id. */
	readonly projectId: string;
	/** Optional human label/alias. */
	readonly label?: string;
	/** Safe project-relative local manuscript root (default "project"). */
	readonly localRoot: string;
	/**
	 * Per-file baselines confirmed by bind/push/pull readback. Paths are
	 * relative to localRoot and values are sha256 hashes of file bytes.
	 */
	readonly baseline?: OverleafBaselineV1;
	/**
	 * Legacy single-hash baseline kept read-only for compatibility with
	 * pre-0.0.11 binding files; new writes use `baseline`.
	 */
	readonly baselineHash?: string;
	readonly boundAt: string;
}

export interface OverleafBaselineV1 {
	/** Path (relative to localRoot) -> sha256 of the confirmed common bytes. */
	readonly files: Readonly<Record<string, string>>;
	/** Optional remote revision observed when the baseline was confirmed. */
	readonly revision?: string;
}

/** Encoding of an OverleafRemoteFile `content` string. Omitted means "utf8". */
export type OverleafFileEncoding = "utf8" | "base64";

export interface OverleafRemoteFile {
	readonly path: string;
	readonly content: string;
	readonly sha256: string;
	/**
	 * Lossless binary transport: when "base64", `content` is strict base64 of
	 * the file bytes and sha256 is computed over the decoded bytes.
	 */
	readonly encoding?: OverleafFileEncoding;
}

export interface OverleafRemoteSnapshot {
	readonly projectId: string;
	readonly revision: string;
	readonly files: readonly OverleafRemoteFile[];
}

export interface OverleafTransportPort {
	/** Stable non-secret principal asserted by this transport. Omit when the account cannot be verified. */
	readonly accountScope?: string;
	readonly kind: "overleaf";
	/** Local metadata only. A getter may reflect changes to the current profile. */
	readonly authStatus?: "missing" | "invalid" | "unverified" | "expired" | "verified";
	readonly supportsPush?: boolean;
	readonly supportsPull?: boolean;
	readonly disabled?: boolean;
	/** Fetch remote manuscript files (no credentials exposed). */
	fetchSnapshot(input: { readonly projectId: string }): Promise<WorkflowResult<OverleafRemoteSnapshot>>;
	/** Push confirmed manuscript files; host records request id / revisions. */
	pushFiles(input: {
		readonly projectId: string;
		readonly baseRevision: string;
		readonly files: readonly OverleafRemoteFile[];
	}): Promise<
		WorkflowResult<{
			readonly revision: string;
			readonly requestId: string;
			readonly files: readonly OverleafRemoteFile[];
		}>
	>;
}

// ---------------------------------------------------------------------------
// SSH host port (isolated config only; no key vault)
// ---------------------------------------------------------------------------

export interface SshTargetConfig {
	readonly alias: string;
	readonly host: string;
	readonly user?: string;
	readonly port?: number;
	readonly description?: string;
}

export interface SshPlanRecord {
	readonly schemaVersion: "pg-server-plan-1";
	readonly id: string;
	readonly createdAt: string;
	readonly target: string;
	readonly action: SshAction;
	readonly planClass: string;
	readonly summary: string;
	readonly expectedEffect: string;
	readonly commands: readonly string[];
	readonly status: "planned" | "approved" | "executed" | "cancelled" | "failed" | "unknown";
	/** Approval-bound parameters: execute must match these exactly. */
	readonly remotePath?: string;
	readonly localPath?: string;
	readonly contentHash?: string;
	readonly contentLength?: number;
	readonly approvedBy?: string;
	readonly approvedAt?: string;
	readonly result?: string;
}

// ---------------------------------------------------------------------------
// Web connector port (live literature; default disabled)
// ---------------------------------------------------------------------------

export interface WebSearchHit {
	readonly title: string;
	readonly authors: readonly string[];
	readonly year?: number;
	readonly venue?: string;
	readonly doi?: string;
	readonly arxiv?: string;
	readonly url?: string;
	readonly abstract?: string;
	readonly source: string;
	readonly fetchedAt: string;
}

export interface WebVerifyResult {
	readonly identifier: string;
	readonly identifierKind: "doi" | "arxiv" | "url";
	readonly found: boolean;
	readonly title?: string;
	readonly authors?: readonly string[];
	readonly year?: number;
	readonly version?: string;
	readonly retracted?: boolean;
	readonly retractionNote?: string;
	readonly fetchedAt: string;
	readonly source: string;
}

export interface WebConnectorPort {
	readonly kind: "web";
	readonly disabled?: boolean;
	search(input: {
		readonly query: string;
		readonly limit?: number;
		readonly source?: string;
	}): Promise<WorkflowResult<{ readonly hits: readonly WebSearchHit[]; readonly fetchedAt: string }>>;
	verifyIdentifier(input: {
		readonly identifier: string;
		readonly kind?: "doi" | "arxiv" | "url";
	}): Promise<WorkflowResult<WebVerifyResult>>;
	fetchUrl(input: {
		readonly url: string;
	}): Promise<WorkflowResult<{ readonly url: string; readonly content: string; readonly fetchedAt: string }>>;
}

// ---------------------------------------------------------------------------
// Subagent port (run-plan orchestration; default disabled)
// ---------------------------------------------------------------------------

export interface SubagentDispatchRequest {
	readonly parallelPlan?: string;
	readonly blind?: boolean;
	readonly dispatchId: string;
	readonly timeoutMs: number;
	readonly runId: string;
	readonly phaseId: string;
	readonly role: string;
	readonly brief: string;
	readonly taskMode: "artifact" | "evidence";
	readonly budgetId: string;
}

export interface SubagentDispatchReceipt {
	readonly dispatchId: string;
	readonly role: string;
	readonly status: "running" | "completed" | "failed" | "cancelled" | "unknown";
	readonly startedAt: string;
	readonly filesWritten?: readonly string[];
	readonly evidence?: readonly string[];
	/** Reviewer verdict is reported only by the host SubagentPort receipt, never caller payload. */
	readonly reviewReport?: string;
	readonly reviewVerdict?: "pass" | "fail" | "uncovered" | "waived";
	readonly error?: string;
}

export interface SubagentPort {
	readonly kind: "subagents";
	readonly disabled?: boolean;
	dispatch(request: SubagentDispatchRequest): Promise<WorkflowResult<SubagentDispatchReceipt>>;
	status(dispatchId: string): Promise<WorkflowResult<SubagentDispatchReceipt>>;
	cancel(dispatchId: string): Promise<WorkflowResult<SubagentDispatchReceipt>>;
}

// ---------------------------------------------------------------------------
// Aggregate host port bag injected by the host / tests
// ---------------------------------------------------------------------------

export interface HostConnectorPorts {
	readonly terminalSsh?: {
		resolve(alias: string): SshTargetConfig & { hostIdentity: string };
		transfer(request: {
			root: string;
			alias: string;
			localPath: string;
			remotePath: string;
			direction: "upload" | "download";
			paths: string[];
			preview: boolean;
			backup: string;
		}): Promise<string>;
	};
	readonly process?: HostProcessPort;
	readonly overleaf?: OverleafTransportPort;
	readonly web?: WebConnectorPort;
	readonly subagents?: SubagentPort;
}

export function isPortDisabled(port: { readonly disabled?: boolean } | undefined): boolean {
	return !port || port.disabled === true;
}

export interface ConnectorAvailability {
	readonly name: ConnectorName;
	readonly enabled: boolean;
	readonly reason: string;
}

export function describeConnectorAvailability(
	kind: ConnectorName,
	port: { readonly disabled?: boolean } | undefined,
	configEnabled: boolean,
): ConnectorAvailability {
	if (!configEnabled) return { name: kind, enabled: false, reason: "disabled in config (default)" };
	if (isPortDisabled(port)) return { name: kind, enabled: false, reason: "host port unavailable/disabled" };
	return { name: kind, enabled: true, reason: "enabled (host-injected port)" };
}
