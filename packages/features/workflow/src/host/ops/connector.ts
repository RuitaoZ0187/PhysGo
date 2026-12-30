// L2 (Overleaf + SSH + git connectors) apply + inspect handlers.
//
// Thin host adapter: checks connector config/port availability, delegates to
// engine/connectors domain modules, and returns a PreparedHostApply whose
// preview is rechecked by the host before apply. Disabled config or
// missing/disabled host ports fail closed with DISABLED/UNAUTHORIZED (never a
// raw exception escaping workflow_apply).
//
// 0.0.10 wiring: SSH is wired for all actions. Allow-class actions
// (status/srvstatus/read/list_plans) are routed through read-only
// `workflow_read inspect target=connectors` (no confirmation). Apply-class
// actions (plan/approve/execute/write/upload/download/update_md) go through
// `workflow_apply connector` with one-time per-action confirmation.
//
// 0.0.11 wiring: Overleaf is wired for read-only status/diff via inspect and
// apply actions bind/unbind/push/pull/revoke via workflow_apply. Push may
// reuse a same-session branch grant (same binding/localRoot/local file scope
// and unchanged remote revision) to skip repeated confirmation; bind/rebind/
// unbind/revoke append invalidation entries. Git remains explicitly DISABLED
// ("not wired in 0.0.11").

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import * as hostFs from "node:fs";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";

import {
	getSshAvailability,
	inspectConnectorsLocal,
	SSH_APPLY_ACTIONS,
	SSH_INSPECT_READ_ONLY_ACTIONS,
} from "../../engine/connectors/index.ts";
import {
	applyBind,
	applyPull,
	applyPush,
	applyUnbind,
	OVERLEAF_ACTIONS,
	type OverleafBaseInput,
	type OverleafConfigLike,
	type OverleafConfirmBinding,
	type OverleafGrantInvalidation,
	type OverleafGrantInvalidationHook,
	type OverleafPreview,
	overleafManuscripts,
	overleafStatus,
	previewBind,
	previewDiff,
	previewPull,
	previewPush,
	previewUnbind,
} from "../../engine/connectors/overleaf.ts";
import {
	describeSshPlanForConfirmation,
	isSshAction,
	listPlanSummaries,
	normalizeLocalRelativePath,
	normalizeRemoteRelativePath,
	readPlanRecord,
	readSshAuditSummary,
	type SshEngineContext,
	type SshPlanInput,
	type SshPlanRecordExt,
	type SshReadOnlyScriptRegistration,
	sshApprove,
	sshDownload,
	sshExecute,
	sshListPlans,
	sshPlan,
	sshRead,
	sshReadOnlyScript,
	sshSrvStatus,
	sshStatus,
	sshUpdateMd,
	sshUpload,
	sshWrite,
} from "../../engine/connectors/ssh.ts";

import type { SshAction } from "../../engine/contracts/connectors.ts";

import { type ConfirmBinding, WorkflowOperationError, type WorkflowResult } from "../../engine/contracts/ports.ts";

import { lstatSync as projectLstatSync, unlinkSync as projectUnlinkSync, withReadRoots } from "../../engine/files.ts";

import { fail, failFromError, okCommitted, okRead } from "../../engine/result.ts";

import {
	canonicalJson,
	ensurePrivateDir,
	formatJson,
	readTextFileIfExists,
	resolveStoragePaths,
	type StoragePaths,
	sha256Hex,
	writeFileAtomic,
} from "../../engine/storage/index.ts";

import { inputDigest } from "../contract.ts";

import type { ApplyOpHandler, HostOpInput, PreparedHostApply } from "./types.ts";

const READ_ONLY_ACTIONS: ReadonlySet<string> = new Set(SSH_INSPECT_READ_ONLY_ACTIONS);

const APPLY_ACTIONS: ReadonlySet<string> = new Set(SSH_APPLY_ACTIONS);

const PLANTABLE_ACTIONS: ReadonlySet<string> = new Set(["write", "upload", "download", "execute", "update_md"]);

const MAX_OUTPUT_BYTES = 16_777_216;

type SshApplyAction = "plan" | "approve" | "execute" | "write" | "upload" | "download" | "update_md";

export const OVERLEAF_PUSH_GRANT_CUSTOM_TYPE = "physgo-overleaf-push-grant";

export const OVERLEAF_GRANT_INVALIDATION_CUSTOM_TYPE = "physgo-overleaf-grant-invalidated";

export const OVERLEAF_PUSH_GRANT_SCHEMA_VERSION = "pg-overleaf-push-grant-1";

export const OVERLEAF_GRANT_INVALIDATION_SCHEMA_VERSION = "pg-overleaf-grant-invalidated-1";

export const OVERLEAF_INSPECT_READ_ONLY_ACTIONS = ["status", "diff"] as const;

export const OVERLEAF_APPLY_ACTIONS = ["bind", "unbind", "push", "pull", "revoke"] as const;

const OVERLEAF_KNOWN_ACTIONS: ReadonlySet<string> = new Set<string>([...OVERLEAF_ACTIONS, "revoke"]);

const OVERLEAF_READ_ONLY_SET: ReadonlySet<string> = new Set(OVERLEAF_INSPECT_READ_ONLY_ACTIONS);

const OVERLEAF_APPLY_SET: ReadonlySet<string> = new Set(OVERLEAF_APPLY_ACTIONS);

const SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/;

export interface OverleafPushGrant {
	readonly optIn: true;
	readonly accountDigest: string;
	readonly schemaVersion: typeof OVERLEAF_PUSH_GRANT_SCHEMA_VERSION;
	/** Session that confirmed the push; grants never transfer to forks/new sessions. */
	readonly sessionId: string;
	readonly projectId: string;
	readonly localRoot: string;
	readonly bindingFileHash: string;
	readonly remoteRevision: string;
	readonly scopeDigest: string;
	readonly grantedAt: string;
	readonly previewDigest?: string;
}

export interface OverleafGrantRevocation {
	readonly reason: string;
	readonly projectId?: string;
	readonly localRoot?: string;
	readonly previousProjectId?: string;
	readonly previousLocalRoot?: string;
	readonly previousBaselineHash?: string;
	readonly invalidatedAt?: string;
}

export interface OverleafGrantBranchState {
	readonly activeGrant: OverleafPushGrant | null;
	readonly latestRevocation: OverleafGrantRevocation | null;
	readonly grantCount: number;
	readonly invalidationCount: number;
}

export interface OverleafGrantSummary {
	readonly activeGrants: readonly Omit<OverleafPushGrant, "sessionId">[];
	readonly revoked: boolean;
	readonly latestRevocation: OverleafGrantRevocation | null;
	readonly grantCount: number;
	readonly invalidationCount: number;
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Push grant scope digest: binds projectId + localRoot + remoteRevision + the
 * sorted set of relative local file paths under localRoot. Content hashes and
 * the binding file hash are deliberately excluded (content changes under the
 * same path scope reuse the grant; bindingFileHash is validated separately
 * because each successful push rewrites the baseline binding hash).
 */
export function computeOverleafPushScopeDigest(
	projectId: string,
	localRoot: string,
	remoteRevision: string,
	paths: readonly string[],
): string {
	const sortedPaths = [...new Set(paths)].sort();
	return inputDigest({
		schemaVersion: "pg-overleaf-push-scope-1",
		projectId,
		localRoot,
		remoteRevision,
		paths: sortedPaths,
	});
}

function parseOverleafCustomEntry(entry: unknown): { readonly customType: string; readonly data: unknown } | null {
	if (!isRecordValue(entry) || entry.type !== "custom") return null;
	const customType = nonEmptyString(entry.customType);
	if (customType === undefined) return null;
	return { customType, data: entry.data };
}

function parseOverleafPushGrant(data: unknown): OverleafPushGrant | null {
	if (!isRecordValue(data) || data.schemaVersion !== OVERLEAF_PUSH_GRANT_SCHEMA_VERSION) return null;
	if (data.optIn !== true || typeof data.accountDigest !== "string" || !SHA256_PATTERN.test(data.accountDigest))
		return null;
	const sessionId = nonEmptyString(data.sessionId);
	const projectId = nonEmptyString(data.projectId);
	const localRoot = nonEmptyString(data.localRoot);
	const bindingFileHash = nonEmptyString(data.bindingFileHash);
	const remoteRevision = nonEmptyString(data.remoteRevision);
	const scopeDigest = nonEmptyString(data.scopeDigest);
	const grantedAt = nonEmptyString(data.grantedAt);
	if (
		sessionId === undefined ||
		sessionId.length > 256 ||
		/[\u0000-\u001f\u007f]/.test(sessionId) ||
		projectId === undefined ||
		localRoot === undefined ||
		bindingFileHash === undefined ||
		remoteRevision === undefined ||
		scopeDigest === undefined ||
		grantedAt === undefined ||
		!SHA256_PATTERN.test(bindingFileHash) ||
		!SHA256_PATTERN.test(scopeDigest)
	) {
		return null;
	}
	const previewDigest = nonEmptyString(data.previewDigest);
	return {
		schemaVersion: OVERLEAF_PUSH_GRANT_SCHEMA_VERSION,
		optIn: true,
		accountDigest: data.accountDigest,
		sessionId,
		projectId,
		localRoot,
		bindingFileHash,
		remoteRevision,
		scopeDigest,
		grantedAt,
		...(previewDigest !== undefined ? { previewDigest } : {}),
	};
}

function parseOverleafGrantRevocation(data: unknown): OverleafGrantRevocation | null {
	if (!isRecordValue(data)) return null;
	const reason = nonEmptyString(data.reason);
	if (reason === undefined) return null;
	const projectId = nonEmptyString(data.projectId);
	const localRoot = nonEmptyString(data.localRoot);
	const previousProjectId = nonEmptyString(data.previousProjectId);
	const previousLocalRoot = nonEmptyString(data.previousLocalRoot);
	const previousBaselineHash = nonEmptyString(data.previousBaselineHash);
	const invalidatedAt = nonEmptyString(data.invalidatedAt);
	return {
		reason,
		...(projectId !== undefined ? { projectId } : {}),
		...(localRoot !== undefined ? { localRoot } : {}),
		...(previousProjectId !== undefined ? { previousProjectId } : {}),
		...(previousLocalRoot !== undefined ? { previousLocalRoot } : {}),
		...(previousBaselineHash !== undefined ? { previousBaselineHash } : {}),
		...(invalidatedAt !== undefined ? { invalidatedAt } : {}),
	};
}

export function readOverleafGrantState(
	entries: readonly unknown[] | undefined,
	sessionId?: string,
): OverleafGrantBranchState {
	let activeGrant: OverleafPushGrant | null = null;
	let latestRevocation: OverleafGrantRevocation | null = null;
	let grantCount = 0;
	let invalidationCount = 0;
	for (const entry of entries ?? []) {
		const custom = parseOverleafCustomEntry(entry);
		if (custom === null) continue;
		if (custom.customType === OVERLEAF_PUSH_GRANT_CUSTOM_TYPE) {
			const parsed = parseOverleafPushGrant(custom.data);
			if (parsed !== null) grantCount += 1;
			activeGrant = parsed !== null && sessionId !== undefined && parsed.sessionId === sessionId ? parsed : null;
			continue;
		}
		if (custom.customType === OVERLEAF_GRANT_INVALIDATION_CUSTOM_TYPE) {
			activeGrant = null;
			const revocation = parseOverleafGrantRevocation(custom.data);
			if (revocation !== null) {
				latestRevocation = revocation;
				invalidationCount += 1;
			}
		}
	}
	return { activeGrant, latestRevocation, grantCount, invalidationCount };
}

/**
 * Branch grant projection for inspect output: only the most recent active
 * grant is exposed together with non-sensitive revocation markers.
 */
export function summarizeOverleafGrants(
	entries: readonly unknown[] | undefined,
	sessionId?: string,
	currentBindingFileHash?: string | null,
	accountDigest?: string | null,
): OverleafGrantSummary {
	const state = readOverleafGrantState(entries, sessionId);
	let activeGrant: OverleafPushGrant | null = state.activeGrant;
	if (accountDigest !== undefined && activeGrant?.accountDigest !== accountDigest) activeGrant = null;
	if (
		activeGrant !== null &&
		currentBindingFileHash !== undefined &&
		currentBindingFileHash !== null &&
		activeGrant.bindingFileHash !== currentBindingFileHash
	) {
		activeGrant = null;
	}
	let publicGrant: Omit<OverleafPushGrant, "sessionId"> | null = null;
	if (activeGrant !== null) {
		const { sessionId: _sessionId, ...rest } = activeGrant;
		publicGrant = rest;
	}
	return {
		activeGrants: publicGrant === null ? [] : [publicGrant],
		revoked: state.activeGrant === null && state.latestRevocation !== null,
		latestRevocation: state.latestRevocation,
		grantCount: state.grantCount,
		invalidationCount: state.invalidationCount,
	};
}

function overleafConfigOf(input: HostOpInput): OverleafConfigLike {
	return input.config.connectors.overleaf;
}

function buildOverleafBaseInput(input: HostOpInput): OverleafBaseInput {
	const projectRoot = requireProjectRoot(input);
	const port = input.ctx.connectorPorts?.overleaf;
	return {
		projectRoot,
		config: overleafConfigOf(input),
		clock: input.clock,
		...(port !== undefined ? { port } : {}),
	};
}

function requireOverleafPreview<T>(result: WorkflowResult<T>): T {
	if (!result.ok) {
		throw new WorkflowOperationError(result.error.code, result.error.message, result.error.details);
	}
	return result.data;
}

function overleafConfirmFor(confirm: ConfirmBinding, preview: OverleafPreview): OverleafConfirmBinding {
	const baseStateHash = confirm.baseStateHash ?? preview.baseStateHash ?? preview.bindingFileHash;
	return {
		previewDigest: confirm.previewDigest,
		...(baseStateHash !== null ? { baseStateHash } : {}),
		...(preview.bindingFileHash !== null ? { bindingFileHash: preview.bindingFileHash } : {}),
	};
}

function overleafOverview(preview: OverleafPreview): string {
	if (preview.action === "bind") return preview.summary;
	const project = preview.projectId ?? preview.binding.projectId;
	const folder = preview.localRoot ?? preview.binding.localRoot;
	const target = [project, folder].filter(Boolean).join(" · ");
	if (preview.action === "unbind")
		return preview.changed
			? "Overleaf · Unbind\n" + target + "\n仅备份并移除本地绑定，撤销相关推送授权。保留本地稿件与远端项目。"
			: "Overleaf · Unbind\n当前没有本地绑定，无需更改。";
	const push = preview.action === "push";
	const conflicts = preview.conflicts ?? [];
	const files = conflicts.length ? conflicts.map((entry) => entry.path) : (preview.targetFiles ?? []);
	const names = files
		.slice(0, 3)
		.map((path) => path.replace(/[\p{Cc}\p{Cf}]/gu, " "))
		.join("、");
	const list = names + (files.length > 3 ? " 等 " + files.length + " 项" : "");
	const lines = ["Overleaf · " + (push ? "Push" : "Pull"), target];
	if (conflicts.length) {
		lines.push(
			"发现 " + conflicts.length + " 个冲突文件 · " + list,
			"确认后将在本地 backup/ 备份冲突文件的可用版本（本地和远端），需手动合并。",
			"不会覆盖稿件、更新同步基线或修改远端。",
		);
	} else if (!preview.changed) {
		lines.push("没有需要同步的更改。");
	} else if (push) {
		lines.push(
			"将向远端推送 " + files.length + " 个文件，可能覆盖同名文件。",
			list,
			"推送前备份，完成后回读核对并更新同步基线。",
		);
	} else {
		lines.push(
			"从远端同步 " + files.length + " 项到本地 · " + list,
			"覆盖前备份，完成后回读核对。内容相同的文件只更新基线，不修改远端。",
		);
	}
	return lines.filter(Boolean).join("\n");
}

function overleafConfirmExtra(action: string, preview: OverleafPreview): string {
	const projectId = preview.projectId ?? preview.binding.projectId ?? "(none)";
	const localRoot = preview.localRoot ?? preview.binding.localRoot ?? "(none)";
	const parts = [
		`Overleaf ${action} preview: no credentials are read or stored.`,
		`Project: ${projectId}; localRoot: ${localRoot}.`,
	];
	if (preview.bindingFileHash !== null) parts.push(`Binding file hash: ${preview.bindingFileHash}.`);
	if (preview.targetFiles && preview.targetFiles.length > 0) {
		parts.push(`Target files: ${preview.targetFiles.join(", ")}.`);
	}
	if (preview.conflicts && preview.conflicts.length > 0) {
		parts.push(
			`Conflicts (${preview.conflicts.length}): ${preview.conflicts.map((entry) => entry.path).join(", ")}; apply performs zero manuscript writes.`,
		);
	}
	if (action === "push" || action === "pull") {
		parts.push(
			"Apply writes a local backup under <localRoot>/backup/ before any overwrite and verifies readback bytes; conflicts write zero manuscript files and update no baselines.",
		);
	}
	if (action === "bind") {
		parts.push(
			(preview.createFolder ? "Create project/ and save the local binding" : "Save only the local binding") +
				" (with backup/readback). No remote connection or verification. A changed target invalidates session push grants.",
		);
	}
	if (action === "unbind") {
		parts.push(
			"Apply removes only the local binding file (with backup); manuscript files and the remote project are untouched; a session invalidation marker is appended.",
		);
	}
	return parts.join(" ");
}

function sessionEntriesOf(input: HostOpInput): readonly unknown[] | undefined {
	try {
		return input.ctx.readSessionEntries?.();
	} catch {
		return undefined;
	}
}

function appendSessionEntry(input: HostOpInput, customType: string, data: unknown): string | null {
	if (typeof input.ctx.appendSessionEntry !== "function") {
		return "session branch append callback unavailable";
	}
	try {
		input.ctx.appendSessionEntry(customType, data);
		return null;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

function makeOverleafInvalidationHook(input: HostOpInput): OverleafGrantInvalidationHook | undefined {
	if (typeof input.ctx.appendSessionEntry !== "function") return undefined;
	return (event: OverleafGrantInvalidation): void => {
		input.ctx.appendSessionEntry?.(OVERLEAF_GRANT_INVALIDATION_CUSTOM_TYPE, {
			schemaVersion: OVERLEAF_GRANT_INVALIDATION_SCHEMA_VERSION,
			reason: event.reason,
			projectId: event.projectId,
			localRoot: event.localRoot,
			...(event.previousProjectId !== undefined ? { previousProjectId: event.previousProjectId } : {}),
			...(event.previousLocalRoot !== undefined ? { previousLocalRoot: event.previousLocalRoot } : {}),
			...(event.previousBaselineHash !== undefined ? { previousBaselineHash: event.previousBaselineHash } : {}),
			invalidatedAt: input.clock.now(),
		});
	};
}

function overleafScopePaths(preview: OverleafPreview): string[] {
	return [...new Set(preview.targetFiles ?? [])].sort();
}

function overleafAccountDigest(input: HostOpInput): string | null {
	const account = input.ctx.connectorPorts?.overleaf?.accountScope?.trim();
	return account
		? inputDigest({
				account,
				scope: "project-binding",
				root: input.config.projectRoot,
			})
		: null;
}
function overleafGrantMatchesPreview(
	grant: OverleafPushGrant | null,
	preview: OverleafPreview,
	accountDigest: string | null,
): boolean {
	if (!accountDigest || accountDigest !== grant?.accountDigest) return false;
	if (grant === null || preview.applyable !== true) return false;
	if ((preview.conflicts?.length ?? 0) > 0) return false;
	const remote = preview.remote;
	if (!remote || !("revision" in remote)) return false;
	const projectId = preview.projectId ?? preview.binding.projectId;
	const localRoot = preview.localRoot ?? preview.binding.localRoot;
	if (projectId === null || projectId === undefined || localRoot === null || localRoot === undefined) return false;
	if (preview.bindingFileHash === null) return false;
	if (grant.projectId !== projectId || grant.localRoot !== localRoot) return false;
	if (grant.bindingFileHash !== preview.bindingFileHash) return false;
	if (grant.remoteRevision !== remote.revision) return false;
	const scopePaths = overleafScopePaths(preview);
	if (scopePaths.length === 0) return false;
	return grant.scopeDigest === computeOverleafPushScopeDigest(projectId, localRoot, remote.revision, scopePaths);
}

function requireProjectRoot(input: HostOpInput): string {
	const root = input.config.projectRoot;
	if (typeof root !== "string" || root.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "projectRoot is not configured in workflow.json");
	}
	return root;
}

export const SSH_APPROVAL_KEY_FILENAME = "ssh-approval.key";

export const SSH_READONLY_REGISTRY_RELATIVE_PATH = "state/.workflow/connectors/readonly-scripts.json";

export const SSH_READONLY_REGISTRY_BACKUP_RELATIVE_PATH = "state/.workflow/connectors/backups/readonly-scripts.json";

export const SSH_READONLY_REGISTRY_SCHEMA_VERSION = "pg-ssh-readonly-scripts-1";
const SSH_READONLY_ANCHOR_FILENAME = "ssh-readonly-registry-anchor.json";
const SSH_READONLY_ANCHOR_SCHEMA_VERSION = "pg-ssh-readonly-registry-anchor-1";

export const SSH_READONLY_REGISTRY_MAX_ENTRIES = 64;

const SSH_READONLY_REGISTRY_MAX_AUDIT = 256;

const SSH_READONLY_REGISTRY_MAX_BYTES = 256 * 1024;

const SSH_CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;

const SSH_SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const SSH_TARGET_ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const SSH_TARGET_HOST_PATTERN = /^[A-Za-z0-9._:[\]-]+$/;

const SSH_TARGET_USER_PATTERN = /^[A-Za-z0-9._-]+$/;

const SSH_SCRIPT_PATH_PATTERN = /^(?:~\/)?[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)*$/;

const SSH_SAFE_TOKEN_PATTERN = /^(?:~\/)?[A-Za-z0-9._+:=/@-]+$/;

const SSH_SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/;

const SSH_RAW_SHA256_PATTERN = /^(?:sha256:)?[0-9a-f]{64}$/;

const SSH_SENSITIVE_SCRIPT_SEGMENTS = new Set([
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
	"authorized_keys",
	"authorized_keys2",
	"known_hosts",
	"known_hosts.old",
	"credentials",
	"id_rsa",
	"id_dsa",
	"id_ecdsa",
	"id_ed25519",
]);

export interface SshReadonlyRegistryRegistration {
	readonly registrationId: string;
	readonly alias: string;
	readonly projectRoot: string;
	readonly host: string;
	readonly user: string | null;
	readonly port: number | null;
	readonly hostIdentity: string | null;
	readonly options: readonly string[];
	readonly targetFingerprint?: string;
	readonly scriptPath: string;
	readonly scriptSha256: string;
	readonly allowedArgs: readonly string[];
	readonly description?: string;
	readonly registeredAt: string;
	readonly registeredBy: string;
	/** Host-only HMAC over all fields above using the agentDir ssh approval key. */
	readonly signature: string;
}

export interface SshReadonlyRegistryAuditEntry {
	readonly action: "register" | "revoke";
	readonly at: string;
	readonly by: string;
	readonly registrationId: string;
	readonly alias: string;
	readonly scriptPath: string;
	readonly scriptSha256: string;
	readonly previousSha256?: string;
	readonly reason?: string;
}

export interface SshReadonlyRegistry {
	readonly schemaVersion: typeof SSH_READONLY_REGISTRY_SCHEMA_VERSION;
	readonly registrations: readonly SshReadonlyRegistryRegistration[];
	readonly audit: readonly SshReadonlyRegistryAuditEntry[];
}

interface SshTargetInfo {
	readonly alias: string;
	readonly host: string;
	readonly user: string | null;
	readonly port: number | null;
	readonly hostIdentity: string | null;
	readonly options: readonly string[];
}

function emptyReadonlyRegistry(): SshReadonlyRegistry {
	return {
		schemaVersion: SSH_READONLY_REGISTRY_SCHEMA_VERSION,
		registrations: [],
		audit: [],
	};
}

function sshReadonlyRegistryAbsPath(paths: StoragePaths, relativePath: string): string {
	return join(paths.projectRoot, ...relativePath.split("/"));
}

function normalizeHostDigest(raw: unknown, label: string): string {
	if (typeof raw !== "string" || !SSH_RAW_SHA256_PATTERN.test(raw.trim())) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be 64 lowercase hex (or sha256:<hex>)`);
	}
	const value = raw.trim();
	return value.startsWith("sha256:") ? value : `sha256:${value}`;
}

function normalizeHostScriptPath(raw: unknown, label = "scriptPath"): string {
	if (typeof raw !== "string" || raw.length === 0 || raw.length > 512) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must be a non-empty bounded safe script path`, {
			field: label,
		});
	}
	if (SSH_CONTROL_PATTERN.test(raw) || raw.includes("\\") || raw.startsWith("/")) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must be a relative or ~/ path without traversal`, {
			field: label,
		});
	}
	if (!SSH_SCRIPT_PATH_PATTERN.test(raw)) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} contains unsafe or shell metacharacter characters`, {
			field: label,
		});
	}
	const segments = raw.split("/");
	if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must not contain empty, "." or ".." segments`, {
			field: label,
		});
	}
	if (segments.some((segment) => SSH_SENSITIVE_SCRIPT_SEGMENTS.has(segment.toLowerCase()))) {
		throw new WorkflowOperationError("PATH_DENIED", `${label} must not point at sensitive credential/key paths`, {
			field: label,
		});
	}
	return raw;
}

function isSafeSshTokenValue(raw: unknown): raw is string {
	return (
		typeof raw === "string" &&
		raw.length > 0 &&
		raw.length <= 2048 &&
		!SSH_CONTROL_PATTERN.test(raw) &&
		!/\s/.test(raw) &&
		SSH_SAFE_TOKEN_PATTERN.test(raw)
	);
}

function normalizeSshAllowedArgs(raw: unknown, label = "allowedArgs"): string[] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw) || raw.length > 32) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a bounded array of safe args`);
	}
	const out: string[] = [];
	for (const arg of raw) {
		if (!isSafeSshTokenValue(arg)) {
			throw new WorkflowOperationError("INVALID_INPUT", `${label} must contain only safe tokens without shell meta`);
		}
		out.push(arg);
	}
	return out;
}

function normalizeSshDescription(raw: unknown, label = "description"): string | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw !== "string" || raw.length > 200 || SSH_CONTROL_PATTERN.test(raw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a bounded string without control characters`);
	}
	return raw;
}

function resolveSshTargetInfo(input: HostOpInput, alias: unknown): SshTargetInfo {
	if (typeof alias !== "string" || !SSH_TARGET_ALIAS_PATTERN.test(alias)) {
		throw new WorkflowOperationError("UNAUTHORIZED", "ssh target alias is invalid or not declared in config", {
			reason: "ssh_target_not_declared",
		});
	}
	const match = (input.config.connectors.ssh.targets ?? []).find((target) => target.alias === alias);
	if (!match) {
		throw new WorkflowOperationError("UNAUTHORIZED", `ssh target alias is not declared in config: ${alias}`, {
			reason: "ssh_target_not_declared",
		});
	}
	return {
		alias: match.alias,
		host: match.host,
		user: match.user ?? null,
		port: match.port ?? null,
		hostIdentity: match.hostIdentity ?? null,
		options: [...(match.options ?? [])],
	};
}

function parseStoredRegistryEntry(raw: unknown, index: number): SshReadonlyRegistryRegistration {
	const failEntry = (message: string): never => {
		throw new WorkflowOperationError(
			"STATE_CORRUPT",
			`ssh read-only script registry registrations[${index}]: ${message}`,
		);
	};
	if (!isRecordValue(raw)) return failEntry("must be an object");
	const allowed = new Set([
		"registrationId",
		"alias",
		"projectRoot",
		"host",
		"user",
		"port",
		"hostIdentity",
		"options",
		"targetFingerprint",
		"scriptPath",
		"scriptSha256",
		"allowedArgs",
		"description",
		"registeredAt",
		"registeredBy",
		"signature",
	]);
	for (const key of Object.keys(raw)) {
		if (!allowed.has(key)) return failEntry(`unknown field ${key}`);
	}
	if (typeof raw.registrationId !== "string" || !SSH_SAFE_ID_PATTERN.test(raw.registrationId)) {
		return failEntry("registrationId is invalid");
	}
	if (typeof raw.alias !== "string" || !SSH_TARGET_ALIAS_PATTERN.test(raw.alias)) {
		return failEntry("alias is invalid");
	}
	if (
		typeof raw.projectRoot !== "string" ||
		raw.projectRoot.length === 0 ||
		!isAbsolute(raw.projectRoot) ||
		SSH_CONTROL_PATTERN.test(raw.projectRoot) ||
		raw.projectRoot.includes("\u0000")
	) {
		return failEntry("projectRoot is invalid");
	}
	if (
		typeof raw.host !== "string" ||
		raw.host.length === 0 ||
		raw.host.length > 253 ||
		!SSH_TARGET_HOST_PATTERN.test(raw.host)
	) {
		return failEntry("host is invalid");
	}
	let user: string | null = null;
	if (raw.user !== null && raw.user !== undefined) {
		if (
			typeof raw.user !== "string" ||
			raw.user.length === 0 ||
			raw.user.length > 64 ||
			!SSH_TARGET_USER_PATTERN.test(raw.user)
		) {
			return failEntry("user is invalid");
		}
		user = raw.user;
	}
	let port: number | null = null;
	if (raw.port !== null && raw.port !== undefined) {
		if (typeof raw.port !== "number" || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65_535) {
			return failEntry("port is invalid");
		}
		port = raw.port;
	}
	let hostIdentity: string | null = null;
	if (raw.hostIdentity !== null && raw.hostIdentity !== undefined) {
		if (
			typeof raw.hostIdentity !== "string" ||
			raw.hostIdentity.length === 0 ||
			raw.hostIdentity.length > 200 ||
			SSH_CONTROL_PATTERN.test(raw.hostIdentity)
		) {
			return failEntry("hostIdentity is invalid");
		}
		hostIdentity = raw.hostIdentity;
	}
	let options: string[] = [];
	if (raw.options !== undefined) {
		if (!Array.isArray(raw.options) || raw.options.length > 16) return failEntry("options is invalid");
		options = [];
		for (const option of raw.options) {
			if (!isSafeSshTokenValue(option)) return failEntry("options contains an unsafe token");
			options.push(option);
		}
	}
	let targetFingerprint: string | undefined;
	if (raw.targetFingerprint !== undefined) {
		if (typeof raw.targetFingerprint !== "string" || !SSH_SHA256_PATTERN.test(raw.targetFingerprint)) {
			return failEntry("targetFingerprint is invalid");
		}
		targetFingerprint = raw.targetFingerprint;
	}
	let scriptPath: string;
	let scriptSha256: string;
	let allowedArgs: string[];
	try {
		scriptPath = normalizeHostScriptPath(raw.scriptPath);
		scriptSha256 = normalizeHostDigest(raw.scriptSha256, "scriptSha256");
		allowedArgs = normalizeSshAllowedArgs(raw.allowedArgs);
	} catch (error) {
		return failEntry(error instanceof Error ? error.message : "registration parameters are invalid");
	}
	let description: string | undefined;
	if (raw.description !== undefined) {
		if (
			typeof raw.description !== "string" ||
			raw.description.length > 200 ||
			SSH_CONTROL_PATTERN.test(raw.description)
		) {
			return failEntry("description is invalid");
		}
		description = raw.description;
	}
	if (
		typeof raw.registeredAt !== "string" ||
		raw.registeredAt.length === 0 ||
		raw.registeredAt.length > 64 ||
		Number.isNaN(Date.parse(raw.registeredAt))
	) {
		return failEntry("registeredAt is invalid");
	}
	if (
		typeof raw.registeredBy !== "string" ||
		raw.registeredBy.length === 0 ||
		raw.registeredBy.length > 64 ||
		SSH_CONTROL_PATTERN.test(raw.registeredBy)
	) {
		return failEntry("registeredBy is invalid");
	}
	if (typeof raw.signature !== "string" || !/^hmac-sha256:[0-9a-f]{64}$/.test(raw.signature)) {
		return failEntry("signature is missing or invalid (host-signed registry entry required)");
	}
	return {
		registrationId: raw.registrationId,
		alias: raw.alias,
		projectRoot: raw.projectRoot,
		host: raw.host,
		user,
		port,
		hostIdentity,
		options,
		...(targetFingerprint !== undefined ? { targetFingerprint } : {}),
		scriptPath,
		scriptSha256,
		allowedArgs,
		...(description !== undefined ? { description } : {}),
		registeredAt: raw.registeredAt,
		registeredBy: raw.registeredBy,
		signature: raw.signature,
	};
}

function parseStoredRegistryAudit(raw: unknown, index: number): SshReadonlyRegistryAuditEntry {
	const failEntry = (message: string): never => {
		throw new WorkflowOperationError("STATE_CORRUPT", `ssh read-only script registry audit[${index}]: ${message}`);
	};
	if (!isRecordValue(raw)) return failEntry("must be an object");
	const allowed = new Set([
		"action",
		"at",
		"by",
		"registrationId",
		"alias",
		"scriptPath",
		"scriptSha256",
		"previousSha256",
		"reason",
	]);
	for (const key of Object.keys(raw)) {
		if (!allowed.has(key)) return failEntry(`unknown field ${key}`);
	}
	if (raw.action !== "register" && raw.action !== "revoke") return failEntry("action is invalid");
	if (typeof raw.at !== "string" || raw.at.length === 0 || Number.isNaN(Date.parse(raw.at))) {
		return failEntry("at is invalid");
	}
	if (typeof raw.by !== "string" || raw.by.length === 0 || raw.by.length > 64 || SSH_CONTROL_PATTERN.test(raw.by)) {
		return failEntry("by is invalid");
	}
	if (typeof raw.registrationId !== "string" || !SSH_SAFE_ID_PATTERN.test(raw.registrationId)) {
		return failEntry("registrationId is invalid");
	}
	if (typeof raw.alias !== "string" || !SSH_TARGET_ALIAS_PATTERN.test(raw.alias)) {
		return failEntry("alias is invalid");
	}
	let scriptPath: string;
	let scriptSha256: string;
	try {
		scriptPath = normalizeHostScriptPath(raw.scriptPath);
		scriptSha256 = normalizeHostDigest(raw.scriptSha256, "scriptSha256");
	} catch (error) {
		return failEntry(error instanceof Error ? error.message : "audit parameters are invalid");
	}
	let previousSha256: string | undefined;
	if (raw.previousSha256 !== undefined) {
		previousSha256 = normalizeHostDigest(raw.previousSha256, "previousSha256");
	}
	let reason: string | undefined;
	if (raw.reason !== undefined) {
		if (typeof raw.reason !== "string" || raw.reason.length > 200 || SSH_CONTROL_PATTERN.test(raw.reason)) {
			return failEntry("reason is invalid");
		}
		reason = raw.reason;
	}
	return {
		action: raw.action,
		at: raw.at,
		by: raw.by,
		registrationId: raw.registrationId,
		alias: raw.alias,
		scriptPath,
		scriptSha256,
		...(previousSha256 !== undefined ? { previousSha256 } : {}),
		...(reason !== undefined ? { reason } : {}),
	};
}

function parseReadonlyRegistryText(rawText: string): SshReadonlyRegistry {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch {
		throw new WorkflowOperationError("STATE_CORRUPT", "ssh read-only script registry is not valid JSON");
	}
	if (!isRecordValue(parsed)) {
		throw new WorkflowOperationError("STATE_CORRUPT", "ssh read-only script registry must be an object");
	}
	for (const key of Object.keys(parsed)) {
		if (key !== "schemaVersion" && key !== "registrations" && key !== "audit") {
			throw new WorkflowOperationError("STATE_CORRUPT", `ssh read-only script registry unknown field: ${key}`);
		}
	}
	if (parsed.schemaVersion !== SSH_READONLY_REGISTRY_SCHEMA_VERSION) {
		throw new WorkflowOperationError("STATE_CORRUPT", "ssh read-only script registry schemaVersion is unsupported");
	}
	if (!Array.isArray(parsed.registrations) || parsed.registrations.length > SSH_READONLY_REGISTRY_MAX_ENTRIES) {
		throw new WorkflowOperationError("STATE_CORRUPT", "ssh read-only script registry registrations are invalid");
	}
	if (!Array.isArray(parsed.audit) || parsed.audit.length > 1024) {
		throw new WorkflowOperationError("STATE_CORRUPT", "ssh read-only script registry audit is invalid");
	}
	const registrations = parsed.registrations.map((entry, index) => parseStoredRegistryEntry(entry, index));
	const ids = new Set<string>();
	const keys = new Set<string>();
	for (const entry of registrations) {
		if (ids.has(entry.registrationId)) {
			throw new WorkflowOperationError(
				"STATE_CORRUPT",
				"ssh read-only script registry has duplicate registrationId",
			);
		}
		ids.add(entry.registrationId);
		const key = `${entry.projectRoot}\u0000${entry.alias}\u0000${entry.scriptPath}`;
		if (keys.has(key)) {
			throw new WorkflowOperationError(
				"STATE_CORRUPT",
				"ssh read-only script registry has duplicate alias/scriptPath",
			);
		}
		keys.add(key);
	}
	const audit = parsed.audit.map((entry, index) => parseStoredRegistryAudit(entry, index));
	return {
		schemaVersion: SSH_READONLY_REGISTRY_SCHEMA_VERSION,
		registrations,
		audit,
	};
}

function readReadonlyRegistry(paths: StoragePaths): {
	readonly exists: boolean;
	readonly rawText: string | null;
	readonly registry: SshReadonlyRegistry;
} {
	const absolutePath = sshReadonlyRegistryAbsPath(paths, SSH_READONLY_REGISTRY_RELATIVE_PATH);
	let rawText: string | null;
	try {
		rawText = readTextFileIfExists(absolutePath);
	} catch (error) {
		throw new WorkflowOperationError(
			"IO_FAILED",
			`ssh read-only script registry could not be read: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (rawText === null) return { exists: false, rawText: null, registry: emptyReadonlyRegistry() };
	let stats: ReturnType<typeof projectLstatSync>;
	try {
		stats = projectLstatSync(absolutePath);
	} catch (error) {
		throw new WorkflowOperationError(
			"IO_FAILED",
			`ssh read-only script registry could not be inspected: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1) {
		throw new WorkflowOperationError("PATH_DENIED", "ssh read-only script registry must be a regular file");
	}
	if (stats.size > SSH_READONLY_REGISTRY_MAX_BYTES) {
		throw new WorkflowOperationError("STATE_CORRUPT", "ssh read-only script registry exceeds maximum size");
	}
	return { exists: true, rawText, registry: parseReadonlyRegistryText(rawText) };
}

function writeReadonlyRegistry(
	paths: StoragePaths,
	registry: SshReadonlyRegistry,
	previousRaw: string | null,
): { readonly backupRelativePath: string | null } {
	const absolutePath = sshReadonlyRegistryAbsPath(paths, SSH_READONLY_REGISTRY_RELATIVE_PATH);
	const backupPath = sshReadonlyRegistryAbsPath(paths, SSH_READONLY_REGISTRY_BACKUP_RELATIVE_PATH);
	let backupRelativePath: string | null = null;
	try {
		ensurePrivateDir(paths.connectorsDir);
		if (previousRaw !== null) {
			ensurePrivateDir(join(paths.connectorsDir, "backups"));
			writeFileAtomic(backupPath, previousRaw, { mode: 0o600 });
			backupRelativePath = SSH_READONLY_REGISTRY_BACKUP_RELATIVE_PATH;
		}
		const normalized: SshReadonlyRegistry = {
			schemaVersion: SSH_READONLY_REGISTRY_SCHEMA_VERSION,
			registrations: registry.registrations,
			audit: registry.audit.slice(-SSH_READONLY_REGISTRY_MAX_AUDIT),
		};
		writeFileAtomic(absolutePath, formatJson(normalized), { mode: 0o600 });
		const readback = readReadonlyRegistry(paths);
		if (canonicalJson(readback.registry) !== canonicalJson(normalized)) {
			throw new Error("registry readback differs from staged registry");
		}
		const stats = projectLstatSync(absolutePath);
		if ((stats.mode & 0o777) !== 0o600) {
			throw new Error(`registry mode is ${(stats.mode & 0o777).toString(8)}, expected 600`);
		}
		return { backupRelativePath };
	} catch (error) {
		try {
			if (previousRaw !== null) {
				writeFileAtomic(absolutePath, previousRaw, { mode: 0o600 });
			} else {
				try {
					projectUnlinkSync(absolutePath);
				} catch {
					// best-effort rollback when no previous registry existed
				}
			}
		} catch {
			// best-effort rollback; original error is reported below
		}
		if (error instanceof WorkflowOperationError) throw error;
		throw new WorkflowOperationError(
			"IO_FAILED",
			`ssh read-only script registry write failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`,
			{ reason: "registry_readback_failed" },
		);
	}
}

function readSshApprovalKeyFile(keyPath: string): string {
	const stats = hostFs.lstatSync(keyPath, { throwIfNoEntry: false });
	if (!stats) throw new WorkflowOperationError("IO_FAILED", "ssh approval key file is missing");
	if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1) {
		throw new WorkflowOperationError("PATH_DENIED", "ssh approval key must be a regular single-link file");
	}
	if (stats.size !== 32) {
		throw new WorkflowOperationError("IO_FAILED", "ssh approval key file must be exactly 32 bytes");
	}
	if ((stats.mode & 0o777) !== 0o600) {
		throw new WorkflowOperationError("PATH_DENIED", "ssh approval key file must be mode 0600");
	}
	const fd = hostFs.openSync(
		keyPath,
		hostFs.constants.O_RDONLY | hostFs.constants.O_NOFOLLOW | hostFs.constants.O_NONBLOCK,
	);
	try {
		const info = hostFs.fstatSync(fd);
		if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || info.size !== 32) {
			throw new WorkflowOperationError("PATH_DENIED", "ssh approval key file changed during validation");
		}
		if ((info.mode & 0o777) !== 0o600) {
			throw new WorkflowOperationError("PATH_DENIED", "ssh approval key file must be mode 0600");
		}
		const bytes = Buffer.alloc(33);
		const read = hostFs.readSync(fd, bytes, 0, 33, 0);
		if (read !== 32) {
			throw new WorkflowOperationError("IO_FAILED", "ssh approval key file must be exactly 32 bytes");
		}
		return bytes.subarray(0, 32).toString("hex");
	} finally {
		hostFs.closeSync(fd);
	}
}

function requireSshApprovalKey(agentDir: unknown): string {
	if (
		typeof agentDir !== "string" ||
		agentDir.length === 0 ||
		!isAbsolute(agentDir) ||
		SSH_CONTROL_PATTERN.test(agentDir) ||
		agentDir.includes("\u0000")
	) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"ssh approval key requires a configured absolute agentDir (fail-closed)",
		);
	}
	const keyPath = join(agentDir, SSH_APPROVAL_KEY_FILENAME);
	try {
		const existing = hostFs.lstatSync(keyPath, { throwIfNoEntry: false });
		if (existing) return readSshApprovalKeyFile(keyPath);
		const directory = hostFs.lstatSync(agentDir, { throwIfNoEntry: false });
		if (directory) {
			if (directory.isSymbolicLink() || !directory.isDirectory()) {
				throw new WorkflowOperationError(
					"PATH_DENIED",
					"agentDir must be a real directory for the ssh approval key",
				);
			}
		} else {
			hostFs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
		}
		const keyBytes = randomBytes(32);
		const tempPath = join(
			agentDir,
			`.${SSH_APPROVAL_KEY_FILENAME}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`,
		);
		const fd = hostFs.openSync(tempPath, "wx", 0o600);
		try {
			let offset = 0;
			while (offset < keyBytes.length) {
				const written = hostFs.writeSync(fd, keyBytes, offset, keyBytes.length - offset);
				if (written <= 0) throw new Error("failed to write ssh approval key");
				offset += written;
			}
			hostFs.fsyncSync(fd);
		} finally {
			hostFs.closeSync(fd);
		}
		try {
			hostFs.linkSync(tempPath, keyPath);
			hostFs.unlinkSync(tempPath);
		} catch (error) {
			try {
				hostFs.unlinkSync(tempPath);
			} catch {
				// best-effort temp cleanup
			}
			const code = (error as NodeJS.ErrnoException | undefined)?.code;
			if (code !== "EEXIST") throw error;
		}
		return readSshApprovalKeyFile(keyPath);
	} catch (error) {
		if (error instanceof WorkflowOperationError) throw error;
		throw new WorkflowOperationError(
			"IO_FAILED",
			`ssh approval key could not be read or created in agentDir: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

function readExistingSshApprovalKey(agentDir: unknown): string {
	if (
		typeof agentDir !== "string" ||
		agentDir.length === 0 ||
		!isAbsolute(agentDir) ||
		SSH_CONTROL_PATTERN.test(agentDir) ||
		agentDir.includes("\u0000")
	) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"ssh approval key requires a configured absolute agentDir (fail-closed)",
		);
	}
	return readSshApprovalKeyFile(join(agentDir, SSH_APPROVAL_KEY_FILENAME));
}

function readonlyRegistrationId(projectRoot: string, alias: string, scriptPath: string): string {
	return `sshrs-${sha256Hex(`${projectRoot}\u0000${alias}\u0000${scriptPath}`).slice(0, 16)}`;
}

const SSH_READONLY_SIGNATURE_PATTERN = /^hmac-sha256:[0-9a-f]{64}$/;

function readonlyRegistrationSigningPayload(
	entry: Omit<SshReadonlyRegistryRegistration, "signature">,
): Record<string, unknown> {
	return {
		kind: "pg-ssh-readonly-registration-1",
		registrationId: entry.registrationId,
		alias: entry.alias,
		projectRoot: entry.projectRoot,
		host: entry.host,
		user: entry.user,
		port: entry.port,
		hostIdentity: entry.hostIdentity,
		options: [...entry.options],
		targetFingerprint: entry.targetFingerprint ?? null,
		scriptPath: entry.scriptPath,
		scriptSha256: entry.scriptSha256,
		allowedArgs: [...entry.allowedArgs],
		description: entry.description ?? null,
		registeredAt: entry.registeredAt,
		registeredBy: entry.registeredBy,
	};
}

function signReadonlyRegistration(
	entry: Omit<SshReadonlyRegistryRegistration, "signature">,
	approvalKey: string,
): string {
	const mac = createHmac("sha256", approvalKey)
		.update(canonicalJson(readonlyRegistrationSigningPayload(entry)))
		.digest("hex");
	return `hmac-sha256:${mac}`;
}

function verifyReadonlyRegistrationSignature(entry: SshReadonlyRegistryRegistration, approvalKey: string): boolean {
	if (typeof entry.signature !== "string" || !SSH_READONLY_SIGNATURE_PATTERN.test(entry.signature)) {
		return false;
	}
	const { signature: _signature, ...unsigned } = entry;
	const expected = signReadonlyRegistration(unsigned, approvalKey);
	const left = Buffer.from(entry.signature, "utf8");
	const right = Buffer.from(expected, "utf8");
	return left.length === right.length && timingSafeEqual(left, right);
}

function assertReadonlyRegistrySigned(registry: SshReadonlyRegistry, approvalKey: string): void {
	for (const entry of registry.registrations) {
		if (!verifyReadonlyRegistrationSignature(entry, approvalKey)) {
			throw new WorkflowOperationError(
				"STATE_CORRUPT",
				`ssh read-only script registry entry ${entry.registrationId} has an invalid host signature (forged or modified workspace registry is refused)`,
				{ reason: "ssh_readonly_script_signature_invalid", registrationId: entry.registrationId },
			);
		}
	}
}

function readonlyRegistryDigest(registry: SshReadonlyRegistry): string {
	return `sha256:${sha256Hex(canonicalJson(registry))}`;
}

function readonlyAnchorSigningPayload(projectRoot: string, registryDigest: string): Record<string, unknown> {
	return {
		kind: SSH_READONLY_ANCHOR_SCHEMA_VERSION,
		projectRoot,
		registryDigest,
	};
}

function readonlyAnchorSignature(projectRoot: string, registryDigest: string, approvalKey: string): string {
	const mac = createHmac("sha256", approvalKey)
		.update(canonicalJson(readonlyAnchorSigningPayload(projectRoot, registryDigest)))
		.digest("hex");
	return `hmac-sha256:${mac}`;
}

function readonlyAnchorPath(agentDir: unknown): string {
	if (
		typeof agentDir !== "string" ||
		agentDir.length === 0 ||
		!isAbsolute(agentDir) ||
		SSH_CONTROL_PATTERN.test(agentDir) ||
		agentDir.includes("\u0000")
	) {
		throw new WorkflowOperationError(
			"CONFLICT",
			"ssh read-only script registry requires host-injected agentDir for rollback protection (fail-closed)",
			{ reason: "ssh_agent_dir_missing" },
		);
	}
	return join(agentDir, SSH_READONLY_ANCHOR_FILENAME);
}

function readReadonlyRegistryAnchor(
	agentDir: unknown,
	approvalKey: string,
): { readonly projectRoot: string; readonly registryDigest: string } | null {
	const anchorPath = readonlyAnchorPath(agentDir);
	const stats = hostFs.lstatSync(anchorPath, { throwIfNoEntry: false });
	if (stats === undefined) return null;
	if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1) {
		throw new WorkflowOperationError(
			"PATH_DENIED",
			"ssh read-only script registry anchor must be a regular single-link host file",
			{ reason: "ssh_readonly_registry_anchor_invalid" },
		);
	}
	if ((stats.mode & 0o777) !== 0o600) {
		throw new WorkflowOperationError("PATH_DENIED", "ssh read-only script registry anchor must be mode 0600", {
			reason: "ssh_readonly_registry_anchor_permissions",
		});
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(hostFs.readFileSync(anchorPath, "utf8"));
	} catch {
		throw new WorkflowOperationError("STATE_CORRUPT", "ssh read-only script registry anchor is not valid JSON", {
			reason: "ssh_readonly_registry_anchor_corrupt",
		});
	}
	if (
		!isRecordValue(parsed) ||
		parsed.kind !== SSH_READONLY_ANCHOR_SCHEMA_VERSION ||
		typeof parsed.projectRoot !== "string" ||
		typeof parsed.registryDigest !== "string" ||
		typeof parsed.signature !== "string" ||
		!SSH_READONLY_SIGNATURE_PATTERN.test(parsed.signature)
	) {
		throw new WorkflowOperationError("STATE_CORRUPT", "ssh read-only script registry anchor shape is invalid", {
			reason: "ssh_readonly_registry_anchor_corrupt",
		});
	}
	const expected = readonlyAnchorSignature(parsed.projectRoot, parsed.registryDigest, approvalKey);
	const left = Buffer.from(parsed.signature, "utf8");
	const right = Buffer.from(expected, "utf8");
	if (left.length !== right.length || !timingSafeEqual(left, right)) {
		throw new WorkflowOperationError("STATE_CORRUPT", "ssh read-only script registry anchor signature is invalid", {
			reason: "ssh_readonly_registry_anchor_signature_invalid",
		});
	}
	return { projectRoot: parsed.projectRoot, registryDigest: parsed.registryDigest };
}

function assertReadonlyRegistryAnchored(
	agentDir: unknown,
	projectRoot: string,
	registry: SshReadonlyRegistry,
	approvalKey: string,
): void {
	const anchor = readReadonlyRegistryAnchor(agentDir, approvalKey);
	const digest = readonlyRegistryDigest(registry);
	if (anchor === null) {
		if (registry.registrations.length === 0 && registry.audit.length === 0) return;
		throw new WorkflowOperationError(
			"CONFLICT",
			"ssh read-only script registry has host-anchor missing; workspace registry cannot be trusted (zero writes, zero remote calls)",
			{ reason: "ssh_readonly_registry_anchor_missing" },
		);
	}
	if (resolvePath(anchor.projectRoot) !== resolvePath(projectRoot) || anchor.registryDigest !== digest) {
		throw new WorkflowOperationError(
			"CONFLICT",
			"ssh read-only script registry does not match the host-only anchor (stale rollback/backup copy is refused; zero writes, zero remote calls)",
			{ reason: "ssh_readonly_registry_rollback" },
		);
	}
}

function writeReadonlyRegistryAnchor(
	agentDir: unknown,
	projectRoot: string,
	registry: SshReadonlyRegistry,
	approvalKey: string,
): void {
	const anchorPath = readonlyAnchorPath(agentDir);
	const registryDigest = readonlyRegistryDigest(registry);
	const payload = {
		kind: SSH_READONLY_ANCHOR_SCHEMA_VERSION,
		projectRoot,
		registryDigest,
		signature: readonlyAnchorSignature(projectRoot, registryDigest, approvalKey),
	};
	const tempPath = join(
		dirname(anchorPath),
		`.${SSH_READONLY_ANCHOR_FILENAME}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`,
	);
	const fd = hostFs.openSync(tempPath, "wx", 0o600);
	try {
		hostFs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
		hostFs.fsyncSync(fd);
	} finally {
		hostFs.closeSync(fd);
	}
	try {
		hostFs.renameSync(tempPath, anchorPath);
	} catch (error) {
		try {
			hostFs.unlinkSync(tempPath);
		} catch {
			// best-effort temp cleanup
		}
		throw new WorkflowOperationError(
			"IO_FAILED",
			`ssh read-only script registry anchor could not be persisted: ${error instanceof Error ? error.message : String(error)}`,
			{ reason: "ssh_readonly_registry_anchor_write_failed" },
		);
	}
	const verified = readReadonlyRegistryAnchor(agentDir, approvalKey);
	if (verified === null || verified.registryDigest !== registryDigest) {
		throw new WorkflowOperationError("IO_FAILED", "ssh read-only script registry anchor readback mismatch", {
			reason: "ssh_readonly_registry_anchor_readback_failed",
		});
	}
}

function staticReadOnlyRegistrations(
	input: HostOpInput,
): NonNullable<HostOpInput["config"]["connectors"]["ssh"]["readOnlyScripts"]> {
	return input.config.connectors.ssh.readOnlyScripts ?? [];
}

function buildMergedReadOnlyScripts(
	input: HostOpInput,
	projectRoot: string,
	approvalKey: string,
): SshReadOnlyScriptRegistration[] {
	const paths = resolveStoragePaths(projectRoot);
	const registry = readReadonlyRegistry(paths).registry;
	assertReadonlyRegistrySigned(registry, approvalKey);
	assertReadonlyRegistryAnchored(input.ctx.agentDir, projectRoot, registry, approvalKey);
	const targets = input.config.connectors.ssh.targets ?? [];
	const targetByAlias = new Map(targets.map((target) => [target.alias, target]));
	const merged: SshReadOnlyScriptRegistration[] = [];
	const staticKeys = new Set<string>();
	for (const entry of staticReadOnlyRegistrations(input)) {
		const target = targetByAlias.get(entry.alias);
		if (!target) continue;
		if (resolvePath(entry.projectRoot) !== resolvePath(projectRoot)) continue;
		staticKeys.add(`${entry.alias}\u0000${entry.scriptPath}`);
		merged.push({
			alias: entry.alias,
			projectRoot: resolvePath(entry.projectRoot),
			scriptPath: entry.scriptPath,
			scriptSha256: entry.scriptSha256,
			allowedArgs: [...(entry.allowedArgs ?? [])],
			host: target.host,
			user: target.user ?? null,
			port: target.port ?? null,
			...(entry.description !== undefined ? { description: entry.description } : {}),
		});
	}
	for (const entry of registry.registrations) {
		if (resolvePath(entry.projectRoot) !== resolvePath(projectRoot)) continue;
		const target = targetByAlias.get(entry.alias);
		if (!target) continue;
		if (staticKeys.has(`${entry.alias}\u0000${entry.scriptPath}`)) continue;
		const targetHostIdentity = target.hostIdentity ?? null;
		const targetOptions = [...(target.options ?? [])];
		if (
			target.host !== entry.host ||
			(target.user ?? null) !== entry.user ||
			(target.port ?? null) !== entry.port ||
			targetHostIdentity !== entry.hostIdentity ||
			JSON.stringify(targetOptions) !== JSON.stringify(entry.options)
		) {
			continue;
		}
		merged.push({
			alias: entry.alias,
			projectRoot: resolvePath(entry.projectRoot),
			scriptPath: entry.scriptPath,
			scriptSha256: entry.scriptSha256,
			allowedArgs: [...entry.allowedArgs],
			host: entry.host,
			user: entry.user,
			port: entry.port,
			...(entry.targetFingerprint !== undefined ? { targetFingerprint: entry.targetFingerprint } : {}),
			...(entry.description !== undefined ? { description: entry.description } : {}),
		});
	}
	if (merged.length > SSH_READONLY_REGISTRY_MAX_ENTRIES) {
		throw new WorkflowOperationError(
			"SCHEMA_INVALID",
			`ssh read-only script registrations (config + registry) exceed ${SSH_READONLY_REGISTRY_MAX_ENTRIES}`,
		);
	}
	return merged;
}

function sshConfigFile(input: HostOpInput) {
	return input.config.configFile ?? "workflow.json";
}

function sshAvailability(input: HostOpInput) {
	const configFile = sshConfigFile(input);
	const state = getSshAvailability(input.config.connectors.ssh, input.ctx.connectorPorts);
	let guidance: string;
	switch (state.reasonCode) {
		case "ssh_disabled":
		case "ssh_config_mode_missing":
			guidance =
				"Review /ssh in this profile. For existing OpenSSH aliases use connectors.ssh.enabled=true and hostConfigured=true without isolatedConfigPath or static targets. Keep existing target restrictions.";
			break;
		case "ssh_targets_missing":
			guidance = "Add a static target in connectors.ssh.targets for isolated SSH mode.";
			break;
		case null:
			guidance =
				(state.aliasMode === "terminal"
					? "Use the exact OpenSSH alias supplied by the user. Local status does not check or list terminal aliases."
					: "Use only a listed static target alias.") +
				" For an explicitly requested live check use action=srvstatus and alias.";
			break;
		default:
			guidance = "Check /ssh and the active host policy. Do not retry via shell.";
	}
	return { ...state, configFile, guidance };
}

function requireSshAvailable(input: HostOpInput, localSummary = false) {
	const info = sshAvailability(input);
	if (info.enabled) return;
	if (
		localSummary &&
		(info.reasonCode === "ssh_terminal_unavailable" ||
			info.reasonCode === "ssh_targets_missing" ||
			info.reasonCode === "ssh_offline")
	)
		return;
	throw new WorkflowOperationError("DISABLED", info.reason + " (" + info.configFile + "). " + info.guidance, {
		reason: info.reasonCode,
		connector: "ssh",
		configFile: info.configFile,
		remoteStatus: info.remoteStatus,
	});
}

function resolveTerminalTarget(input: HostOpInput): HostOpInput {
	const { ssh } = input.config.connectors;
	const terminal = input.ctx.connectorPorts?.terminalSsh;
	requireSshAvailable(input);
	if (!ssh.enabled || ssh.isolatedConfigPath || !ssh.hostConfigured || ssh.targets?.length || !terminal) return input;
	let alias = input.payload.alias;
	if (input.payload.planId !== undefined) {
		const root = requireProjectRoot(input);
		alias = withSshRoots(input, root, () => loadPlanRecordForAction(resolveStoragePaths(root), input.payload).target);
	}
	if (alias === undefined) return input;
	if (typeof alias !== "string" || !SSH_TARGET_ALIAS_PATTERN.test(alias))
		throw new WorkflowOperationError("INVALID_INPUT", "Invalid SSH alias");
	let target: ReturnType<typeof terminal.resolve>;
	try {
		target = terminal.resolve(alias);
		if (target.alias !== alias) throw Error("SSH resolver returned a different alias");
	} catch {
		throw new WorkflowOperationError(
			"UNAUTHORIZED",
			"OpenSSH could not resolve this exact alias. Check its spelling and the local SSH configuration. No connection attempted.",
			{ reason: "ssh_alias_resolution", connector: "ssh", remoteStatus: "not_checked" },
		);
	}
	const resolved = { ...ssh, targets: [target], terminalAlias: true };
	return { ...input, config: { ...input.config, connectors: { ...input.config.connectors, ssh: resolved } } };
}

async function prepareTransfer(input: HostOpInput): Promise<PreparedHostApply> {
	const port = input.ctx.connectorPorts?.terminalSsh;
	const ssh = input.config.connectors.ssh;
	if (!port || !("terminalAlias" in ssh && ssh.terminalAlias))
		throw new WorkflowOperationError(
			"DISABLED",
			"Directory transfer requires terminal SSH mode without static targets",
		);
	const root = requireProjectRoot(input);
	const alias = requireAlias(input.payload);
	const target = resolveSshTargetInfo(input, alias);
	const localPath = normalizeLocalRelativePath(input.payload.localPath, "localPath");
	const remotePath = normalizeRemoteRelativePath(input.payload.remotePath, "remotePath");
	const direction = input.payload.direction;
	if (direction !== "upload" && direction !== "download")
		throw new WorkflowOperationError("INVALID_INPUT", "Specify upload or download");
	const selected = input.payload.paths ?? [];
	if (!Array.isArray(selected) || selected.length > 256)
		throw new WorkflowOperationError("INVALID_INPUT", "Invalid transfer list");
	const paths = selected.map((path) => normalizeRemoteRelativePath(path, "paths"));
	if (
		[localPath, remotePath, ...paths].some((name) =>
			name
				.split("/")
				.some(
					(segment) =>
						segment.startsWith(".") || segment === "state" || segment === "PhysGo" || /[*?[\]]/.test(segment),
				),
		)
	)
		throw new WorkflowOperationError("PATH_DENIED", "Select literal paths outside managed or hidden directories");
	const request = { root, alias, localPath, remotePath, direction, paths } as const;
	const diff = await port.transfer({ ...request, preview: true, backup: ".physgo-backup-preview" });
	const baseStateHash = inputDigest({ target, diff });
	const previewDigest = inputDigest({ request, baseStateHash });
	return {
		preview: {
			baseStateHash,
			previewDigest,
			summary:
				direction +
				" " +
				localPath +
				" ↔ " +
				sshTargetLine(input, alias) +
				":" +
				remotePath +
				" (rsync checksum; changed files only, backup before overwrite, no deletion or job submission). " +
				(diff || "No differences"),
		},
		apply: async () => {
			const backup = ".physgo-backup-" + randomBytes(10).toString("hex");
			try {
				if (port.resolve(alias).hostIdentity !== target.hostIdentity) return fail("CONFLICT", "SSH alias changed");
				const transferred = await port.transfer({ ...request, preview: false, backup });
				const remaining = await port.transfer({ ...request, preview: true, backup });
				return okCommitted({
					direction,
					alias,
					backup,
					transferred,
					remaining,
					status: remaining ? "partial" : "verified_snapshot",
					submitted: false,
				});
			} catch (error) {
				if (error instanceof WorkflowOperationError && error.details?.reason === "ssh_transfer_failed") {
					return fail(error.code, error.message, { ...error.details, backup, alias }, "unknown");
				}
				return fail("IO_FAILED", "Transfer incomplete; refresh diff before resuming", { backup, alias }, "unknown");
			}
		},
	};
}

// A local status query has no resolved target yet. It must describe the same
// transport as a subsequent live request, without inspecting any aliases.
function usesTerminalAlias(input: HostOpInput): boolean {
	const ssh = input.config.connectors.ssh;
	return (
		ssh.hostConfigured === true &&
		!ssh.isolatedConfigPath &&
		(!ssh.targets?.length || ("terminalAlias" in ssh && ssh.terminalAlias === true))
	);
}

function buildSshEngineContext(input: HostOpInput): SshEngineContext {
	const projectRoot = requireProjectRoot(input);
	const sshConfig = input.config.connectors.ssh;
	const port = input.ctx.connectorPorts?.process;
	const approvalKey = requireSshApprovalKey(input.ctx.agentDir);
	const readOnlyScripts = withSshRoots(input, projectRoot, () =>
		buildMergedReadOnlyScripts(input, projectRoot, approvalKey),
	);
	const config = {
		enabled: true,
		terminalAlias: usesTerminalAlias(input),
		...(sshConfig.isolatedConfigPath !== undefined ? { isolatedConfigPath: sshConfig.isolatedConfigPath } : {}),
		...(sshConfig.hostConfigured !== undefined ? { hostConfigured: sshConfig.hostConfigured } : {}),
		...(sshConfig.targets !== undefined ? { targets: sshConfig.targets.map((target) => ({ ...target })) } : {}),
		readOnlyScripts,
	};
	return {
		projectRoot,
		agentDir: input.ctx.agentDir,
		config,
		processPort: port,
		clock: input.clock,
		approvalKey,
	};
}

function sshReadRoots(input: HostOpInput, projectRoot?: string | null): string[] {
	const roots: string[] = [];
	if (typeof projectRoot === "string" && projectRoot.length > 0) roots.push(projectRoot);
	for (const entry of input.config.computeDirs ?? []) roots.push(entry.path);
	const isolated = input.config.connectors.ssh.isolatedConfigPath;
	if (typeof isolated === "string" && isolated.length > 0) roots.push(isolated);
	return [...new Set(roots)];
}

function withSshRoots<T>(input: HostOpInput, projectRoot: string | null | undefined, run: () => T): T {
	const roots = sshReadRoots(input, projectRoot);
	return roots.length > 0 ? withReadRoots(roots, run) : run();
}

function normalizeDigestValue(raw: unknown, label: string): string {
	if (typeof raw !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be a sha256 digest string`);
	}
	const value = raw.trim();
	if (/^[0-9a-f]{64}$/.test(value)) return `sha256:${value}`;
	if (!/^sha256:[0-9a-f]{64}$/.test(value)) {
		throw new WorkflowOperationError("INVALID_INPUT", `${label} must be sha256:<64 lowercase hex>`);
	}
	return value;
}

function requireAlias(payload: Record<string, unknown>): string {
	if (typeof payload.alias !== "string" || payload.alias.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "connector ssh action requires alias", { field: "alias" });
	}
	return payload.alias;
}

function requirePlanId(payload: Record<string, unknown>): string {
	if (typeof payload.planId !== "string" || payload.planId.length === 0) {
		throw new WorkflowOperationError("INVALID_INPUT", "ssh approve/execute requires planId", { field: "planId" });
	}
	return payload.planId;
}

function resolvePlanAction(payload: Record<string, unknown>): SshAction {
	const raw =
		payload.planAction ??
		payload.actionClass ??
		(typeof payload.planClass === "string" && PLANTABLE_ACTIONS.has(payload.planClass)
			? payload.planClass
			: undefined);
	if (raw === undefined) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"ssh plan action requires planAction (write|upload|download|execute|update_md)",
			{ field: "planAction" },
		);
	}
	if (typeof raw !== "string" || !PLANTABLE_ACTIONS.has(raw)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`ssh planAction must be one of write|upload|download|execute|update_md (got ${String(raw)})`,
			{ field: "planAction" },
		);
	}
	return raw as SshAction;
}

function enginePlanFields(payload: Record<string, unknown>): Omit<SshPlanInput, "action" | "alias"> {
	const fields: Record<string, unknown> = {};
	for (const key of [
		"remotePath",
		"localPath",
		"content",
		"commands",
		"remoteCommands",
		"planId",
		"planClass",
		"summary",
		"expectedEffect",
		"managedSection",
		"line",
	] as const) {
		if (payload[key] !== undefined) fields[key] = payload[key];
	}
	return fields as Omit<SshPlanInput, "action" | "alias">;
}

function loadPlanRecordForAction(paths: StoragePaths, payload: Record<string, unknown>): SshPlanRecordExt {
	const planId = requirePlanId(payload);
	const read = readPlanRecord(paths, planId);
	if (!read.ok) {
		throw new WorkflowOperationError(read.error.code, read.error.message, read.error.details);
	}
	return read.data.plan;
}

function assertRecordBinding(record: SshPlanRecordExt): void {
	if (record.planDigest === undefined || record.fingerprint === undefined || record.receipt === undefined) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`ssh plan ${record.id} lacks binding fields (legacy/unbound plan); create a new plan (zero writes)`,
			{ reason: "ssh_plan_unbound", planId: record.id },
		);
	}
}

function resolvePlanDigest(payload: Record<string, unknown>, record: SshPlanRecordExt, verb: string): string {
	const stored = record.planDigest as string;
	if (payload.planDigest === undefined) return stored;
	const provided = normalizeDigestValue(payload.planDigest, "planDigest");
	if (provided !== stored) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`ssh plan ${record.id} planDigest mismatch; ${verb} refused (zero writes)`,
			{ reason: "ssh_plan_digest_mismatch", planId: record.id },
		);
	}
	return provided;
}

function resolveApproveFingerprint(payload: Record<string, unknown>, record: SshPlanRecordExt): string {
	const raw = payload.fingerprint ?? payload.targetIdentity ?? payload.targetFingerprint;
	const stored = record.fingerprint as string;
	if (raw === undefined) return stored;
	const provided = normalizeDigestValue(raw, "fingerprint");
	if (provided !== stored) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`ssh plan ${record.id} target fingerprint mismatch; approval refused (zero writes)`,
			{ reason: "ssh_target_fingerprint_changed", planId: record.id },
		);
	}
	return provided;
}

function sshConfigSummary(input: HostOpInput): Record<string, unknown> {
	const ssh = input.config.connectors.ssh;
	return {
		enabled: ssh.enabled === true,
		mode:
			ssh.isolatedConfigPath !== undefined
				? "isolated-config"
				: ssh.hostConfigured === true
					? "host-configured"
					: "unconfigured",
		isolatedConfigPath: ssh.isolatedConfigPath ?? null,
		targets: (ssh.targets ?? []).map((target) => ({
			alias: target.alias,
			host: target.host,
			...(target.user !== undefined ? { user: target.user } : {}),
			...(target.port !== undefined ? { port: target.port } : {}),
			...(target.description !== undefined ? { description: target.description } : {}),
			...(target.hostIdentity !== undefined ? { hostIdentity: target.hostIdentity } : {}),
			...(target.options !== undefined ? { options: [...target.options] } : {}),
		})),
	};
}

function sshConfigModeOf(input: HostOpInput): "isolated-config" | "host-configured" | "unconfigured" {
	const ssh = input.config.connectors.ssh;
	if (ssh.isolatedConfigPath !== undefined) return "isolated-config";
	if (ssh.hostConfigured === true) return "host-configured";
	return "unconfigured";
}

function sshAssuranceWarning(input: HostOpInput): string | null {
	if (usesTerminalAlias(input)) return "Terminal OpenSSH alias, strict host key verification required.";
	return sshConfigModeOf(input) === "host-configured"
		? "identityAssurance=host-configured-unverified (hostConfigured mode; ~/.ssh/config and host identity cannot be independently verified)"
		: null;
}

function sshTargetLine(input: HostOpInput, alias: string): string {
	try {
		const target = resolveSshTargetInfo(input, alias);
		return `alias=${target.alias} host=${target.host} user=${target.user ?? "(default)"} port=${target.port ?? "(default)"}${
			target.hostIdentity !== null ? ` hostIdentity=${target.hostIdentity}` : ""
		}`;
	} catch {
		return `alias=${alias} (target not declared in config)`;
	}
}

function boundedJsonDisplay(value: unknown, max = 3200): string {
	let text: string;
	try {
		text = JSON.stringify(value) ?? "null";
	} catch {
		text = String(value);
	}
	return text.length > max ? `${text.slice(0, max)}...(truncated ${text.length - max} chars)` : text;
}

function sshOverwriteRiskText(action: string): string {
	if (action === "download") {
		return "local existing file may be overwritten after backup under state/.workflow/connectors/backups/; prune/delete: none";
	}
	if (action === "write" || action === "upload" || action === "update_md") {
		return "existing remote path may be overwritten after fixed backup cp -p (exit 0=backed up, 1/2=absent; other/failure refuses overwrite); prune/delete: none";
	}
	return "fixed remote commands may change remote state; no automatic remote backup; prune/delete: none";
}

function sshContentDetail(payload: Record<string, unknown>, action: string): { hash: string; length: string } {
	if (typeof payload.content === "string") {
		return {
			hash: `sha256:${sha256Hex(payload.content)}`,
			length: String(Buffer.byteLength(payload.content, "utf8")),
		};
	}
	if (action === "upload") return { hash: "(local file; derived on apply)", length: "(local file; derived on apply)" };
	return { hash: "(none)", length: "(none)" };
}

function sshPlanDetailLines(input: HostOpInput, payload: Record<string, unknown>, actionKind: string): string[] {
	const alias = requireAlias(payload);
	let commandsRaw = payload.remoteCommands ?? payload.commands;
	if (
		commandsRaw === undefined &&
		typeof payload.remotePath === "string" &&
		(actionKind === "write" || actionKind === "upload" || actionKind === "update_md")
	) {
		commandsRaw = [["tee", "--", payload.remotePath]];
	}
	if (commandsRaw === undefined && typeof payload.remotePath === "string" && actionKind === "download") {
		commandsRaw = [["cat", "--", payload.remotePath]];
	}
	const content = sshContentDetail(payload, actionKind);
	const assurance = sshAssuranceWarning(input);
	const commandLines = Array.isArray(commandsRaw)
		? commandsRaw.map((command) =>
				Array.isArray(command) ? `ssh ${alias} ${command.map(String).join(" ")}` : String(command),
			)
		: [];
	return [
		`SSH ${actionKind} plan preview`,
		`action: ${actionKind}`,
		`target: ${sshTargetLine(input, alias)}`,
		`remotePath: ${typeof payload.remotePath === "string" ? payload.remotePath : "(none)"}`,
		`localPath: ${typeof payload.localPath === "string" ? payload.localPath : "(none)"}`,
		`commands: ${commandLines.length === 0 ? "(none)" : commandLines.join(" | ")}`,
		`remoteCommands: ${commandsRaw === undefined ? "(none)" : boundedJsonDisplay(commandsRaw)}`,
		`contentHash: ${content.hash}`,
		`contentLength: ${content.length}`,
		`overwrite/backup/prune: ${sshOverwriteRiskText(actionKind)}`,
		"planDigest: (assigned on apply; displayed in approve/execute confirmation)",
		"fingerprint: (assigned on apply; displayed in approve/execute confirmation)",
		"planStatus: planned (local ledger record only, if confirmed)",
		...(assurance !== null ? [`identityAssurance: ${assurance}`] : []),
	];
}

function sshPlanConfirmExtra(lines: readonly string[]): string {
	return [
		...lines,
		"Preview is deterministic and performs no process or network call; approve and execute confirmations display the bound planDigest/fingerprint/status from the plan ledger record.",
	].join("\n");
}

// Derive the short view from the same bound target and paths as the full review.
// Free-form model summaries do not describe or determine approval scope.
function sshOverview(
	input: HostOpInput,
	alias: string,
	action: string,
	step: "plan" | "approve" | "execute",
	source: Record<string, unknown> | SshPlanRecordExt,
) {
	const target = resolveSshTargetInfo(input, alias);
	const verb =
		action === "upload"
			? "上传文件"
			: action === "write"
				? "写入远端文件"
				: action === "download"
					? "下载文件"
					: action === "update_md"
						? "更新远端 Markdown"
						: "执行远端命令";
	const stage = step === "plan" ? "创建计划" : step === "approve" ? "批准计划" : "立即执行";
	const effect =
		step === "execute"
			? "将连接服务器执行一次，失败不自动重试。"
			: step === "approve"
				? "仅在本地记录批准，本次不连接服务器。执行时需另行确认。"
				: "仅保存本地计划，批准和执行均需另行确认。";
	const bytes =
		"contentLength" in source && typeof source.contentLength === "number"
			? " (" + source.contentLength + " bytes)"
			: "";
	const path = (value: unknown) => (typeof value === "string" ? JSON.stringify(value) : "");
	const host = (target.user ? target.user + "@" : "") + target.host + (target.port ? ":" + target.port : "");
	const risk =
		action === "download"
			? "下载时可能覆盖本地文件，覆盖前先备份。"
			: action === "execute"
				? "命令可能更改远端状态或提交任务，无自动备份。"
				: "执行时可能覆盖远端文件，覆盖前先备份。";
	return [
		stage + " · " + verb + bytes,
		effect,
		"服务器　" + alias + " · " + host,
		source.localPath && "本地　" + path(source.localPath),
		source.remotePath && "远端　" + path(source.remotePath),
		action === "execute" && "命令　" + JSON.stringify(source.remoteCommands ?? source.commands),
		risk,
		sshAssuranceWarning(input) && "主机身份未独立核验，请核对目标。",
		"会话授权仅限完全相同的预览，可用 /permissions 撤销。",
	]
		.filter(Boolean)
		.join("\n");
}

function prepareSshApply(
	input: HostOpInput,
	ctx: SshEngineContext,
	paths: StoragePaths,
	action: SshApplyAction,
): PreparedHostApply {
	const payload = input.payload;
	const listed = listPlanSummaries(paths);
	const mergedScripts = (ctx.config?.readOnlyScripts ?? []).map((entry) => ({
		alias: entry.alias,
		host: entry.host ?? null,
		user: entry.user ?? null,
		port: entry.port ?? null,
		scriptPath: entry.scriptPath ?? null,
		scriptSha256: entry.scriptSha256,
		allowedArgs: [...(entry.allowedArgs ?? [])],
		targetFingerprint: entry.targetFingerprint ?? null,
	}));
	const baseStateHash = inputDigest({
		kind: "connector-ssh-base-1",
		connector: "ssh",
		projectRoot: ctx.projectRoot,
		config: sshConfigSummary(input),
		readOnlyScripts: mergedScripts,
		plans: listed.plans,
		planErrors: listed.errors,
	});
	const previewDigest = inputDigest({
		kind: "connector-ssh-preview-1",
		connector: "ssh",
		action,
		payload,
		baseStateHash,
	});
	const preview = { previewDigest, baseStateHash, summary: "" };

	if (
		action === "plan" ||
		action === "write" ||
		action === "upload" ||
		action === "download" ||
		action === "update_md"
	) {
		const alias = requireAlias(payload);
		const fields = enginePlanFields(payload);
		if (typeof payload.content !== "undefined" && typeof payload.content !== "string") {
			throw new WorkflowOperationError("INVALID_INPUT", "ssh content must be a string", { field: "content" });
		}
		if (action === "plan") {
			const planAction = resolvePlanAction(payload);
			if (planAction === "execute") {
				const rawCommands = payload.remoteCommands ?? payload.commands;
				if (!Array.isArray(rawCommands) || rawCommands.length === 0) {
					throw new WorkflowOperationError(
						"INVALID_INPUT",
						"ssh planAction=execute requires remoteCommands/commands (fixed argv array)",
						{ field: "commands" },
					);
				}
			}
			const detailLines = sshPlanDetailLines(input, payload, planAction);
			const summary = `SSH plan ${planAction} preview for ${sshTargetLine(input, alias)}: ${detailLines
				.slice(3)
				.join(
					"; ",
				)}; writes only a local planned ledger record under state/.workflow/connectors/server-actions (no process/network/remote effect); approve and execute require separate confirmations.`;
			return {
				preview: { ...preview, summary },
				confirmOverview: sshOverview(input, alias, planAction, "plan", payload),
				confirmExtra: sshPlanConfirmExtra(detailLines),
				apply: async () =>
					withSshRoots(input, ctx.projectRoot, () => sshPlan({ ...ctx, ...fields, action: planAction, alias })),
			};
		}
		const detailLines = sshPlanDetailLines(input, payload, action);
		const summary = `SSH ${action} plan preview for ${sshTargetLine(input, alias)}: ${detailLines
			.slice(3)
			.join(
				"; ",
			)}; writes only a local planned ledger record under state/.workflow/connectors/server-actions (no process/network/remote effect); approve and execute require separate confirmations.`;
		return {
			preview: { ...preview, summary },
			confirmOverview: sshOverview(input, alias, action, "plan", payload),
			confirmExtra: `${sshPlanConfirmExtra(detailLines)}\nPlan binds the local content/transfer hash; target/config, read-only registry or content drift before execute is rejected.`,
			apply: async () =>
				withSshRoots(input, ctx.projectRoot, () => {
					if (action === "write") return sshWrite({ ...ctx, ...fields, alias });
					if (action === "upload") return sshUpload({ ...ctx, ...fields, alias });
					if (action === "download") return sshDownload({ ...ctx, ...fields, alias });
					return sshUpdateMd({ ...ctx, ...fields, alias });
				}),
		};
	}

	const record = loadPlanRecordForAction(paths, payload);
	assertRecordBinding(record);
	if (action === "approve") {
		if (record.status !== "planned") {
			throw new WorkflowOperationError(
				"CONFLICT",
				`ssh plan ${record.id} has status ${record.status}; only planned plans can be approved (zero writes)`,
				{ reason: "ssh_plan_not_planned", status: record.status, planId: record.id },
			);
		}
		const planDigest = resolvePlanDigest(payload, record, "approval");
		const fingerprint = resolveApproveFingerprint(payload, record);
		const description = describeSshPlanForConfirmation(record);
		const boundedDescription =
			description.length > 6000
				? `${description.slice(0, 6000)}...(truncated ${description.length - 6000} chars)`
				: description;
		const riskLine = `overwrite/backup/prune risk: ${sshOverwriteRiskText(record.action)}${
			record.backupRemotePath !== undefined ? `; backupRemotePath=${record.backupRemotePath}` : ""
		}`;
		const targetLine = sshTargetLine(input, record.target);
		const assurance = sshAssuranceWarning(input);
		const summary = `Approve SSH plan ${record.id} (${record.action} on ${record.target}, ${targetLine}): ${record.summary} [planStatus=${record.status}; planDigest=${planDigest}; fingerprint=${fingerprint}; ${riskLine}; updates only local plan ledger metadata; no remote effect]\n${boundedDescription}`;
		return {
			preview: { ...preview, summary },
			confirmOverview: sshOverview(input, record.target, record.action, "approve", record),
			confirmExtra: [
				`Target (configured): ${targetLine}`,
				`Approval binding: action=${record.action}; planStatus=${record.status}; planDigest=${planDigest}; fingerprint=${fingerprint}; approval is HMAC-signed with the host-only approvalKey and stored as approvalMac (key never shown, logged or written to project state).`,
				riskLine,
				...(assurance !== null ? [`identityAssurance: ${assurance}`] : []),
				"Plan body/content hash, target/config or read-only script registry drift blocks execution (zero writes).",
			].join("\n"),
			apply: async () =>
				withSshRoots(input, ctx.projectRoot, () =>
					sshApprove({ ...ctx, planId: record.id, planDigest, fingerprint }),
				),
		};
	}
	// execute
	if (record.status !== "approved") {
		throw new WorkflowOperationError(
			"CONFLICT",
			`ssh plan ${record.id} has status ${record.status}; execution requires an approved plan (zero writes)`,
			{ reason: "ssh_plan_not_approved", status: record.status, planId: record.id },
		);
	}
	const planDigest = resolvePlanDigest(payload, record, "execution");
	if (payload.receipt === undefined) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"ssh execute requires receipt bound to the approved plan (plan result receipt)",
			{ field: "receipt" },
		);
	}
	const receipt = normalizeDigestValue(payload.receipt, "receipt");
	if (receipt !== record.receipt) {
		throw new WorkflowOperationError(
			"CONFLICT",
			`ssh plan ${record.id} receipt mismatch; execution refused (zero writes)`,
			{ reason: "ssh_plan_receipt_mismatch", planId: record.id },
		);
	}
	if (payload.content !== undefined && typeof payload.content !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", "ssh execute content must be a string", { field: "content" });
	}
	const description = describeSshPlanForConfirmation(record);
	const boundedDescription =
		description.length > 6000
			? `${description.slice(0, 6000)}...(truncated ${description.length - 6000} chars)`
			: description;
	const riskLine = `overwrite/backup/prune risk: ${sshOverwriteRiskText(record.action)}${
		record.backupRemotePath !== undefined ? `; backupRemotePath=${record.backupRemotePath}` : ""
	}`;
	const targetLine = sshTargetLine(input, record.target);
	const assurance = sshAssuranceWarning(input);
	const summary = `Execute approved SSH plan ${record.id} (${record.action} on ${record.target}, ${targetLine}): ${record.summary} [planStatus=${record.status}; planDigest=${planDigest}; fingerprint=${record.fingerprint}; receipt=${receipt}; ${riskLine}; fixed bare ssh argv; one confirmed attempt, no automatic retry]\n${boundedDescription}`;
	return {
		preview: { ...preview, summary },
		confirmOverview: sshOverview(input, record.target, record.action, "execute", record),
		confirmExtra: [
			`Target (configured): ${targetLine}`,
			`Execution binding: action=${record.action}; planStatus=${record.status}; planDigest=${planDigest}; fingerprint=${record.fingerprint}; receipt=${receipt}; approvalMac verified with the host-only approvalKey; plan status becomes executing before the process port call and failures are recorded failed/unknown (no automatic retry).`,
			riskLine,
			...(assurance !== null ? [`identityAssurance: ${assurance}`] : []),
			"Plan body/content hash, target/config or read-only script registry drift blocks execution (zero writes, zero port calls).",
		].join("\n"),
		apply: async () =>
			withSshRoots(input, ctx.projectRoot, () =>
				sshExecute({
					...ctx,
					planId: record.id,
					planDigest,
					receipt,
					...(typeof payload.content === "string" ? { content: payload.content } : {}),
				}),
			),
	};
}

export interface SshReadonlyScriptSummaryEntry {
	readonly source: "config" | "registry";
	readonly registrationId?: string;
	readonly alias: string;
	readonly projectRoot: string | null;
	readonly host: string | null;
	readonly user: string | null;
	readonly port: number | null;
	readonly scriptPath: string;
	readonly scriptSha256: string;
	readonly allowedArgs: readonly string[];
	readonly description?: string;
	readonly active: boolean;
	readonly reason?: string;
	readonly targetFingerprint?: string | null;
	readonly registeredAt?: string;
	readonly registeredBy?: string;
}

export function summarizeSshReadonlyScripts(
	input: HostOpInput,
	paths: StoragePaths | null,
): {
	readonly count: number;
	readonly registrations: number;
	readonly totalEntries: number;
	readonly staticCount: number;
	readonly registeredCount: number;
	readonly activeCount: number;
	readonly staleCount: number;
	readonly entries: readonly SshReadonlyScriptSummaryEntry[];
	readonly warnings: readonly string[];
} {
	const warnings: string[] = [];
	const staticEntries = staticReadOnlyRegistrations(input);
	const projectRootRaw = input.config.projectRoot ?? paths?.projectRoot ?? null;
	const projectRoot = projectRootRaw !== null && isAbsolute(projectRootRaw) ? resolvePath(projectRootRaw) : null;
	const targets = input.config.connectors.ssh.targets ?? [];
	const targetByAlias = new Map(targets.map((target) => [target.alias, target]));
	let registry: SshReadonlyRegistry = emptyReadonlyRegistry();
	let anchorMismatch = false;
	if (paths === null) {
		warnings.push("projectRoot is not configured; host read-only script registry entries omitted");
	} else {
		try {
			const loaded = withSshRoots(input, projectRootRaw, () => readReadonlyRegistry(paths).registry);
			if (loaded.registrations.length > 0) {
				const summaryKey = readExistingSshApprovalKey(input.ctx.agentDir);
				assertReadonlyRegistrySigned(loaded, summaryKey);
				if (projectRoot !== null) {
					try {
						assertReadonlyRegistryAnchored(input.ctx.agentDir, projectRoot, loaded, summaryKey);
					} catch (anchorError) {
						anchorMismatch = true;
						warnings.push(
							`ssh read-only script registry anchor mismatch: ${
								anchorError instanceof Error ? anchorError.message : String(anchorError)
							}`,
						);
					}
				}
			}
			registry = loaded;
		} catch (error) {
			warnings.push(
				`ssh read-only script registry unavailable: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	const entries: SshReadonlyScriptSummaryEntry[] = [];
	const staticKeys = new Set<string>();
	for (const entry of staticEntries) {
		const rootMatches = projectRoot !== null && resolvePath(entry.projectRoot) === projectRoot;
		const target = targetByAlias.get(entry.alias);
		const active = rootMatches && target !== undefined;
		if (rootMatches) staticKeys.add(`${entry.alias}\u0000${entry.scriptPath}`);
		entries.push({
			source: "config",
			alias: entry.alias,
			projectRoot: resolvePath(entry.projectRoot),
			host: target?.host ?? null,
			user: target?.user ?? null,
			port: target?.port ?? null,
			scriptPath: entry.scriptPath,
			scriptSha256: entry.scriptSha256,
			allowedArgs: [...(entry.allowedArgs ?? [])],
			...(entry.description !== undefined ? { description: entry.description } : {}),
			active,
			...(active ? {} : { reason: !rootMatches ? "projectRoot mismatch" : "target alias not declared in config" }),
		});
	}
	for (const entry of registry.registrations) {
		const rootMatches = projectRoot !== null && resolvePath(entry.projectRoot) === projectRoot;
		const target = targetByAlias.get(entry.alias);
		const key = `${entry.alias}\u0000${entry.scriptPath}`;
		const shadowed = rootMatches && staticKeys.has(key);
		const targetMatches =
			target !== undefined &&
			target.host === entry.host &&
			(target.user ?? null) === entry.user &&
			(target.port ?? null) === entry.port &&
			(target.hostIdentity ?? null) === entry.hostIdentity &&
			JSON.stringify([...(target.options ?? [])]) === JSON.stringify(entry.options);
		const active = rootMatches && !anchorMismatch && target !== undefined && targetMatches && !shadowed;
		const reason = !rootMatches
			? "projectRoot mismatch"
			: anchorMismatch
				? "registry does not match host anchor (rollback/forged copy)"
				: target === undefined
					? "target alias not declared in config"
					: shadowed
						? "shadowed by config readOnlyScripts"
						: !targetMatches
							? "target config identity changed (host/user/port/hostIdentity/options)"
							: undefined;
		entries.push({
			source: "registry",
			registrationId: entry.registrationId,
			alias: entry.alias,
			projectRoot: resolvePath(entry.projectRoot),
			host: entry.host,
			user: entry.user,
			port: entry.port,
			scriptPath: entry.scriptPath,
			scriptSha256: entry.scriptSha256,
			allowedArgs: [...entry.allowedArgs],
			...(entry.description !== undefined ? { description: entry.description } : {}),
			active,
			...(reason !== undefined ? { reason } : {}),
			targetFingerprint: entry.targetFingerprint ?? null,
			registeredAt: entry.registeredAt,
			registeredBy: entry.registeredBy,
		});
	}
	const activeCount = entries.filter((entry) => entry.active).length;
	return {
		count: activeCount,
		registrations: activeCount,
		totalEntries: entries.length,
		staticCount: staticEntries.length,
		registeredCount: registry.registrations.length,
		activeCount,
		staleCount: entries.length - activeCount,
		entries,
		warnings,
	};
}

interface SshReadonlyRevokeSelection {
	readonly registrationId?: string;
	readonly alias?: string;
	readonly scriptPath?: string;
	readonly scriptSha256?: string;
	readonly reason?: string;
}

function parseSshRevokeSelection(payload: Record<string, unknown>): SshReadonlyRevokeSelection {
	let registrationId: string | undefined;
	if (payload.registrationId !== undefined) {
		if (typeof payload.registrationId !== "string" || !SSH_SAFE_ID_PATTERN.test(payload.registrationId)) {
			throw new WorkflowOperationError("INVALID_INPUT", "ssh revoke registrationId is invalid", {
				field: "registrationId",
			});
		}
		registrationId = payload.registrationId;
	}
	let alias: string | undefined;
	if (payload.alias !== undefined) {
		if (typeof payload.alias !== "string" || !SSH_TARGET_ALIAS_PATTERN.test(payload.alias)) {
			throw new WorkflowOperationError("INVALID_INPUT", "ssh revoke alias is invalid", { field: "alias" });
		}
		alias = payload.alias;
	}
	let scriptPath: string | undefined;
	if (payload.scriptPath !== undefined) scriptPath = normalizeHostScriptPath(payload.scriptPath);
	let scriptSha256: string | undefined;
	if (payload.scriptSha256 !== undefined) {
		scriptSha256 = normalizeHostDigest(payload.scriptSha256, "scriptSha256");
	}
	let reason: string | undefined;
	if (payload.reason !== undefined) reason = normalizeSshDescription(payload.reason, "reason");
	if (registrationId === undefined && (alias === undefined || scriptPath === undefined)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			"ssh revoke_readonly_script requires registrationId or alias+scriptPath",
		);
	}
	return {
		...(registrationId !== undefined ? { registrationId } : {}),
		...(alias !== undefined ? { alias } : {}),
		...(scriptPath !== undefined ? { scriptPath } : {}),
		...(scriptSha256 !== undefined ? { scriptSha256 } : {}),
		...(reason !== undefined ? { reason } : {}),
	};
}

function resolveSshRevokeEntry(
	input: HostOpInput,
	registry: SshReadonlyRegistry,
	projectRoot: string,
	selection: SshReadonlyRevokeSelection,
): SshReadonlyRegistryRegistration {
	const rootMatches = (entry: SshReadonlyRegistryRegistration) => resolvePath(entry.projectRoot) === projectRoot;
	if (selection.registrationId !== undefined) {
		const entry = registry.registrations.find((item) => item.registrationId === selection.registrationId);
		if (!entry) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`ssh read-only script registration not found: ${selection.registrationId} (zero writes)`,
				{ reason: "ssh_readonly_script_not_registered", registrationId: selection.registrationId },
			);
		}
		if (!rootMatches(entry)) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`ssh read-only script registration ${entry.registrationId} is bound to a different projectRoot (zero writes)`,
				{ reason: "ssh_readonly_script_wrong_project", registrationId: entry.registrationId },
			);
		}
		if (selection.alias !== undefined && entry.alias !== selection.alias) {
			throw new WorkflowOperationError("CONFLICT", "ssh revoke alias does not match the registered alias", {
				reason: "ssh_readonly_script_mismatch",
			});
		}
		if (selection.scriptPath !== undefined && entry.scriptPath !== selection.scriptPath) {
			throw new WorkflowOperationError("CONFLICT", "ssh revoke scriptPath does not match the registration", {
				reason: "ssh_readonly_script_mismatch",
			});
		}
		if (selection.scriptSha256 !== undefined && entry.scriptSha256 !== selection.scriptSha256) {
			throw new WorkflowOperationError("CONFLICT", "ssh revoke scriptSha256 does not match the registration", {
				reason: "ssh_readonly_script_mismatch",
			});
		}
		return entry;
	}
	const alias = selection.alias as string;
	const scriptPath = selection.scriptPath as string;
	const candidates = registry.registrations.filter(
		(entry) => rootMatches(entry) && entry.alias === alias && entry.scriptPath === scriptPath,
	);
	const matchingHash =
		selection.scriptSha256 === undefined
			? candidates
			: candidates.filter((entry) => entry.scriptSha256 === selection.scriptSha256);
	if (matchingHash.length === 0) {
		const staticMatch = staticReadOnlyRegistrations(input).some(
			(entry) =>
				entry.alias === alias && entry.scriptPath === scriptPath && resolvePath(entry.projectRoot) === projectRoot,
		);
		if (staticMatch) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`ssh read-only script ${scriptPath} on alias ${alias} is configured statically in ${sshConfigFile(input)}; edit config to remove it (zero writes)`,
				{ reason: "ssh_readonly_script_static_config" },
			);
		}
		throw new WorkflowOperationError(
			"CONFLICT",
			`ssh read-only script registration not found for alias ${alias}: ${scriptPath}${
				selection.scriptSha256 !== undefined ? ` (hash ${selection.scriptSha256})` : ""
			} (zero writes)`,
			{ reason: "ssh_readonly_script_not_registered" },
		);
	}
	if (matchingHash.length > 1) {
		throw new WorkflowOperationError(
			"CONFLICT",
			"ssh read-only script revocation is ambiguous; provide registrationId or scriptSha256 (zero writes)",
			{ reason: "ssh_readonly_script_ambiguous" },
		);
	}
	return matchingHash[0]!;
}

function prepareSshReadonlyRegistryApply(
	input: HostOpInput,
	ctx: SshEngineContext,
	paths: StoragePaths,
	action: "register_readonly_script" | "revoke_readonly_script",
): PreparedHostApply {
	const payload = input.payload;
	const projectRoot = resolvePath(ctx.projectRoot);
	const approvalKey = requireSshApprovalKey(input.ctx.agentDir);
	if (action === "register_readonly_script") {
		const alias = requireAlias(payload);
		const target = resolveSshTargetInfo(input, alias);
		const scriptPath = normalizeHostScriptPath(payload.scriptPath);
		const scriptSha256 = normalizeHostDigest(payload.scriptSha256, "scriptSha256");
		const allowedArgs = normalizeSshAllowedArgs(payload.allowedArgs);
		const description = normalizeSshDescription(payload.description);
		if (payload.overwrite !== undefined && typeof payload.overwrite !== "boolean") {
			throw new WorkflowOperationError("INVALID_INPUT", "ssh register overwrite must be boolean", {
				field: "overwrite",
			});
		}
		const overwrite = payload.overwrite === true;
		const initial = withSshRoots(input, projectRoot, () => readReadonlyRegistry(paths));
		assertReadonlyRegistrySigned(initial.registry, approvalKey);
		assertReadonlyRegistryAnchored(input.ctx.agentDir, projectRoot, initial.registry, approvalKey);
		const staticMatch = staticReadOnlyRegistrations(input).some(
			(entry) =>
				entry.alias === alias && entry.scriptPath === scriptPath && resolvePath(entry.projectRoot) === projectRoot,
		);
		if (staticMatch) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`ssh read-only script ${scriptPath} on alias ${alias} is configured statically in ${sshConfigFile(input)} and cannot be overridden by the host registry (zero writes)`,
				{ reason: "ssh_readonly_script_static_config" },
			);
		}
		const existing = initial.registry.registrations.find(
			(entry) =>
				resolvePath(entry.projectRoot) === projectRoot && entry.alias === alias && entry.scriptPath === scriptPath,
		);
		if (existing && !overwrite) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`ssh read-only script already registered for alias ${alias}: ${scriptPath} (${existing.registrationId}); pass overwrite:true to replace (zero writes)`,
				{ reason: "ssh_readonly_script_already_registered", registrationId: existing.registrationId },
			);
		}
		if (
			existing === undefined &&
			initial.registry.registrations.length + staticReadOnlyRegistrations(input).length >=
				SSH_READONLY_REGISTRY_MAX_ENTRIES
		) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`ssh read-only script registrations exceed ${SSH_READONLY_REGISTRY_MAX_ENTRIES} (zero writes)`,
				{ reason: "ssh_readonly_script_limit" },
			);
		}
		const registrationId = existing?.registrationId ?? readonlyRegistrationId(projectRoot, alias, scriptPath);
		const normalizedPayload = {
			alias,
			scriptPath,
			scriptSha256,
			allowedArgs,
			...(description !== undefined ? { description } : {}),
			overwrite,
		};
		const baseStateHash = inputDigest({
			kind: "connector-ssh-readonly-registry-base-1",
			action,
			projectRoot,
			target: {
				alias: target.alias,
				host: target.host,
				user: target.user,
				port: target.port,
				hostIdentity: target.hostIdentity,
				options: target.options,
			},
			staticCount: staticReadOnlyRegistrations(input).length,
			registryDigest: sha256Hex(canonicalJson(initial.registry)),
		});
		const previewDigest = inputDigest({
			kind: "connector-ssh-readonly-registry-preview-1",
			action,
			projectRoot,
			payload: normalizedPayload,
			baseStateHash,
		});
		const overwriteNote = existing
			? `overwrites existing registration ${existing.registrationId} (scriptSha256 ${existing.scriptSha256});`
			: "adds a new host-registered entry;";
		const summary = `SSH register readonly script preview: registrationId=${registrationId}; target ${sshTargetLine(
			input,
			alias,
		)}; scriptPath=${scriptPath}; scriptSha256=${scriptSha256}; allowedArgs=${boundedJsonDisplay(allowedArgs)}; ${
			description !== undefined ? `description=${description}; ` : ""
		}projectRoot=${projectRoot}; ${overwriteNote} writes only local host registry ${SSH_READONLY_REGISTRY_RELATIVE_PATH} (mode 0600, backup + readback, audit entry); no process/network call and no remote script execution.`;
		const confirmExtra = [
			`SSH register_readonly_script preview`,
			`action: register_readonly_script`,
			`registrationId: ${registrationId}`,
			`target: ${sshTargetLine(input, alias)}`,
			`projectRoot: ${projectRoot}`,
			`scriptPath: ${scriptPath}`,
			`scriptSha256: ${scriptSha256}`,
			`allowedArgs: ${boundedJsonDisplay(allowedArgs)}`,
			...(description !== undefined ? [`description: ${description}`] : []),
			`overwrite: ${overwrite ? "true" : "false"}`,
			`existingRegistration: ${existing ? `${existing.registrationId} (${existing.scriptSha256})` : "(none)"}`,
			"Bound fields: registrationId, projectRoot, target alias/host/user/port/hostIdentity/options, targetFingerprint, scriptPath, scriptSha256, allowedArgs, registeredAt, registeredBy.",
			"Static connectors.ssh.readOnlyScripts take precedence and cannot be overridden by this host registry.",
			...(sshAssuranceWarning(input) !== null ? [`identityAssurance: ${sshAssuranceWarning(input)}`] : []),
			"Apply writes only the local 0600 registry under state/.workflow/connectors with backup/readback/audit; it never executes the script or calls a remote host.",
		].join("\n");
		return {
			preview: { previewDigest, baseStateHash, summary },
			confirmExtra,
			apply: async (confirm) => {
				if (confirm.previewDigest !== previewDigest) {
					return fail("CONFLICT", "confirmation previewDigest does not match ssh readonly registry preview", {
						reason: "preview_digest_mismatch",
					});
				}
				return withSshRoots(input, projectRoot, async () => {
					const fresh = readReadonlyRegistry(paths);
					assertReadonlyRegistrySigned(fresh.registry, approvalKey);
					assertReadonlyRegistryAnchored(input.ctx.agentDir, projectRoot, fresh.registry, approvalKey);
					const freshStatic = staticReadOnlyRegistrations(input).some(
						(entry) =>
							entry.alias === alias &&
							entry.scriptPath === scriptPath &&
							resolvePath(entry.projectRoot) === projectRoot,
					);
					if (freshStatic) {
						return fail(
							"CONFLICT",
							`ssh read-only script is configured statically in ${sshConfigFile(input)} (zero writes)`,
							{ reason: "ssh_readonly_script_static_config" },
						);
					}
					const freshExisting = fresh.registry.registrations.find(
						(entry) =>
							resolvePath(entry.projectRoot) === projectRoot &&
							entry.alias === alias &&
							entry.scriptPath === scriptPath,
					);
					if (freshExisting && !overwrite) {
						return fail("CONFLICT", "ssh read-only script already registered (zero writes)", {
							reason: "ssh_readonly_script_already_registered",
						});
					}
					const status = await sshStatus(ctx);
					if (!status.ok) return status;
					const targets = Array.isArray(status.data.targets) ? status.data.targets : [];
					const targetRow = targets.find((row) => isRecordValue(row) && row.alias === alias);
					const targetFingerprint =
						targetRow && isRecordValue(targetRow) && typeof targetRow.bindingFingerprint === "string"
							? targetRow.bindingFingerprint
							: undefined;
					if (targetFingerprint === undefined || !SSH_SHA256_PATTERN.test(targetFingerprint)) {
						return fail(
							"IO_FAILED",
							"ssh target binding fingerprint unavailable for readonly script registration",
							{
								reason: "ssh_target_fingerprint_unavailable",
							},
						);
					}
					const registeredAt = input.clock.now();
					const unsignedEntry: Omit<SshReadonlyRegistryRegistration, "signature"> = {
						registrationId: freshExisting?.registrationId ?? registrationId,
						alias,
						projectRoot,
						host: target.host,
						user: target.user,
						port: target.port,
						hostIdentity: target.hostIdentity,
						options: [...target.options],
						targetFingerprint,
						scriptPath,
						scriptSha256,
						allowedArgs,
						...(description !== undefined ? { description } : {}),
						registeredAt,
						registeredBy: "user",
					};
					const entry: SshReadonlyRegistryRegistration = {
						...unsignedEntry,
						signature: signReadonlyRegistration(unsignedEntry, approvalKey),
					};
					const registrations =
						freshExisting === undefined
							? [...fresh.registry.registrations, entry]
							: fresh.registry.registrations.map((item) =>
									item.registrationId === freshExisting.registrationId ? entry : item,
								);
					const auditEntry: SshReadonlyRegistryAuditEntry = {
						action: "register",
						at: registeredAt,
						by: "user",
						registrationId: entry.registrationId,
						alias,
						scriptPath,
						scriptSha256,
						...(freshExisting ? { previousSha256: freshExisting.scriptSha256 } : {}),
					};
					const next: SshReadonlyRegistry = {
						schemaVersion: SSH_READONLY_REGISTRY_SCHEMA_VERSION,
						registrations,
						audit: [...fresh.registry.audit, auditEntry],
					};
					const written = writeReadonlyRegistry(paths, next, fresh.rawText);
					writeReadonlyRegistryAnchor(
						input.ctx.agentDir,
						projectRoot,
						readReadonlyRegistry(paths).registry,
						approvalKey,
					);
					return okCommitted({
						connector: "ssh",
						action: "register_readonly_script",
						changed: true,
						registrationId: entry.registrationId,
						alias,
						host: entry.host,
						user: entry.user,
						port: entry.port,
						hostIdentity: entry.hostIdentity,
						options: [...entry.options],
						projectRoot: entry.projectRoot,
						scriptPath,
						scriptSha256,
						allowedArgs,
						...(description !== undefined ? { description } : {}),
						targetFingerprint,
						overwritten: freshExisting !== undefined,
						...(freshExisting ? { previousSha256: freshExisting.scriptSha256 } : {}),
						registryPath: SSH_READONLY_REGISTRY_RELATIVE_PATH,
						...(written.backupRelativePath !== null ? { backupRelativePath: written.backupRelativePath } : {}),
						registryCount: registrations.length,
						auditEntries: next.audit.length,
						persisted: true,
						mockOnly: true,
						transport: "local-registry",
						noRemoteExecution: true,
						note: "host read-only script allowlist updated; no process/network call and no remote execution",
					});
				});
			},
		};
	}
	// revoke_readonly_script
	const selection = parseSshRevokeSelection(payload);
	const initial = withSshRoots(input, projectRoot, () => readReadonlyRegistry(paths));
	assertReadonlyRegistrySigned(initial.registry, approvalKey);
	assertReadonlyRegistryAnchored(input.ctx.agentDir, projectRoot, initial.registry, approvalKey);
	const entry = resolveSshRevokeEntry(input, initial.registry, projectRoot, selection);
	const baseStateHash = inputDigest({
		kind: "connector-ssh-readonly-registry-base-1",
		action,
		projectRoot,
		selection,
		entryDigest: inputDigest(entry),
		registryDigest: sha256Hex(canonicalJson(initial.registry)),
	});
	const previewDigest = inputDigest({
		kind: "connector-ssh-readonly-registry-preview-1",
		action,
		projectRoot,
		payload,
		baseStateHash,
	});
	const summary = `SSH revoke readonly script preview: registrationId=${entry.registrationId}; target ${sshTargetLine(
		input,
		entry.alias,
	)}; scriptPath=${entry.scriptPath}; scriptSha256=${entry.scriptSha256}; allowedArgs=${boundedJsonDisplay(
		entry.allowedArgs,
	)}; removes the host registry entry and appends a revoke audit record in ${SSH_READONLY_REGISTRY_RELATIVE_PATH} (0600, backup + readback); no process/network call and no remote script execution.`;
	const confirmExtra = [
		"SSH revoke_readonly_script preview",
		"action: revoke_readonly_script",
		`registrationId: ${entry.registrationId}`,
		`target: ${sshTargetLine(input, entry.alias)}`,
		`projectRoot: ${entry.projectRoot}`,
		`scriptPath: ${entry.scriptPath}`,
		`scriptSha256: ${entry.scriptSha256}`,
		`allowedArgs: ${boundedJsonDisplay(entry.allowedArgs)}`,
		`registeredAt: ${entry.registeredAt}`,
		`registeredBy: ${entry.registeredBy}`,
		...(selection.reason !== undefined ? [`reason: ${selection.reason}`] : []),
		"Apply removes only the local host registry registration, records a revoke audit entry, and writes 0600 registry with backup/readback.",
		"Static connectors.ssh.readOnlyScripts are never removed by this action; revoking rejects the script and changes the target fingerprint until a new plan is created.",
		...(sshAssuranceWarning(input) !== null ? [`identityAssurance: ${sshAssuranceWarning(input)}`] : []),
		"No remote host is contacted and no remote script is executed.",
	].join("\n");
	return {
		preview: { previewDigest, baseStateHash, summary },
		confirmExtra,
		apply: async (confirm) => {
			if (confirm.previewDigest !== previewDigest) {
				return fail("CONFLICT", "confirmation previewDigest does not match ssh readonly revoke preview", {
					reason: "preview_digest_mismatch",
				});
			}
			return withSshRoots(input, projectRoot, async () => {
				const fresh = readReadonlyRegistry(paths);
				assertReadonlyRegistrySigned(fresh.registry, approvalKey);
				assertReadonlyRegistryAnchored(input.ctx.agentDir, projectRoot, fresh.registry, approvalKey);
				let freshEntry: SshReadonlyRegistryRegistration;
				try {
					freshEntry = resolveSshRevokeEntry(input, fresh.registry, projectRoot, selection);
				} catch (error) {
					if (error instanceof WorkflowOperationError) {
						return fail(error.code, error.message, error.details);
					}
					throw error;
				}
				if (freshEntry.registrationId !== entry.registrationId) {
					return fail(
						"CONFLICT",
						"ssh read-only script registry changed after preview; re-preview required (zero writes)",
						{ reason: "ssh_readonly_registry_changed" },
					);
				}
				const revokedAt = input.clock.now();
				const auditEntry: SshReadonlyRegistryAuditEntry = {
					action: "revoke",
					at: revokedAt,
					by: "user",
					registrationId: freshEntry.registrationId,
					alias: freshEntry.alias,
					scriptPath: freshEntry.scriptPath,
					scriptSha256: freshEntry.scriptSha256,
					...(selection.reason !== undefined ? { reason: selection.reason } : {}),
				};
				const registrations = fresh.registry.registrations.filter(
					(item) => item.registrationId !== freshEntry.registrationId,
				);
				const next: SshReadonlyRegistry = {
					schemaVersion: SSH_READONLY_REGISTRY_SCHEMA_VERSION,
					registrations,
					audit: [...fresh.registry.audit, auditEntry],
				};
				const written = writeReadonlyRegistry(paths, next, fresh.rawText);
				writeReadonlyRegistryAnchor(
					input.ctx.agentDir,
					projectRoot,
					readReadonlyRegistry(paths).registry,
					approvalKey,
				);
				return okCommitted({
					connector: "ssh",
					action: "revoke_readonly_script",
					changed: true,
					revoked: true,
					registrationId: freshEntry.registrationId,
					alias: freshEntry.alias,
					host: freshEntry.host,
					user: freshEntry.user,
					port: freshEntry.port,
					projectRoot: freshEntry.projectRoot,
					scriptPath: freshEntry.scriptPath,
					scriptSha256: freshEntry.scriptSha256,
					allowedArgs: [...freshEntry.allowedArgs],
					revokedAt,
					remaining: registrations.length,
					registryPath: SSH_READONLY_REGISTRY_RELATIVE_PATH,
					...(written.backupRelativePath !== null ? { backupRelativePath: written.backupRelativePath } : {}),
					auditEntries: next.audit.length,
					persisted: true,
					mockOnly: true,
					transport: "local-registry",
					noRemoteExecution: true,
					note: "host read-only script registration removed; remaining config/registry entries unchanged; no remote call",
				});
			});
		},
	};
}

function recordOverleafPushGrant(
	input: HostOpInput,
	accountDigest: string,
	preview: OverleafPreview,
	result: WorkflowResult<unknown>,
): WorkflowResult<unknown> {
	if (!result.ok || result.outcome !== "committed") return result;
	const data = isRecordValue(result.data) ? result.data : null;
	if (data === null || data.changed !== true) return result;
	const readback = isRecordValue(data.readback) ? data.readback : null;
	const projectId = nonEmptyString(data.projectId) ?? preview.projectId ?? preview.binding.projectId ?? undefined;
	const localRoot = nonEmptyString(data.localRoot) ?? preview.localRoot ?? preview.binding.localRoot ?? undefined;
	const bindingFileHash = nonEmptyString(data.bindingFileHash) ?? preview.bindingFileHash ?? undefined;
	const remoteRevision = readback === null ? undefined : nonEmptyString(readback.revision);
	const scopePaths = overleafScopePaths(preview);
	const appendWarning = (message: string): WorkflowResult<unknown> => ({
		...result,
		warnings: [...(result.warnings ?? []), message],
	});
	if (
		projectId === undefined ||
		localRoot === undefined ||
		bindingFileHash === undefined ||
		remoteRevision === undefined ||
		scopePaths.length === 0
	) {
		return appendWarning(
			"overleaf push committed but session push grant was not recorded (missing binding/readback metadata)",
		);
	}
	const previewDigest = nonEmptyString(data.previewDigest) ?? preview.previewDigest;
	const grant: OverleafPushGrant = {
		schemaVersion: OVERLEAF_PUSH_GRANT_SCHEMA_VERSION,
		optIn: true,
		accountDigest,
		sessionId: input.ctx.sessionId,
		projectId,
		localRoot,
		bindingFileHash,
		remoteRevision,
		scopeDigest: computeOverleafPushScopeDigest(projectId, localRoot, remoteRevision, scopePaths),
		grantedAt: input.clock.now(),
		previewDigest,
	};
	const appendError = appendSessionEntry(input, OVERLEAF_PUSH_GRANT_CUSTOM_TYPE, grant);
	if (appendError !== null) {
		return appendWarning(`overleaf push committed but session push grant was not recorded: ${appendError}`);
	}
	return result;
}

function prepareOverleafRevoke(input: HostOpInput): PreparedHostApply {
	const projectRoot = requireProjectRoot(input);
	const entries = sessionEntriesOf(input);
	const state = readOverleafGrantState(entries, input.ctx.sessionId);
	const activeGrant = state.activeGrant;
	const previewDigest = inputDigest({
		kind: "connector-overleaf-revoke-1",
		action: "revoke",
		projectRoot,
		activeGrant,
		invalidationCount: state.invalidationCount,
	});
	const baseStateHash = inputDigest({
		kind: "connector-overleaf-revoke-base-1",
		projectRoot,
		activeGrant,
		invalidationCount: state.invalidationCount,
	});
	const summary =
		activeGrant !== null
			? `overleaf revoke preview: clear the active session push grant for project ${activeGrant.projectId} at ${activeGrant.localRoot}/ (local/remote files and binding untouched)`
			: "overleaf revoke preview: no active session push grant (records a revocation marker on the session branch; files and binding untouched)";
	return {
		preview: { previewDigest, baseStateHash, summary },
		confirmOverview: activeGrant
			? "Overleaf · Revoke\n撤销本会话对 " + activeGrant.projectId + " 的推送授权，保留绑定和文件。"
			: "Overleaf · Revoke\n当前没有推送授权。仅在会话中登记撤销记录。",
		confirmExtra:
			"Revoke appends a session branch invalidation marker only; no local/remote files or binding are modified and no transport port is called.",
		apply: async (confirm) => {
			if (confirm.previewDigest !== previewDigest) {
				return fail("CONFLICT", "confirmation previewDigest does not match overleaf revoke preview", {
					reason: "preview_digest_mismatch",
				});
			}
			if (typeof input.ctx.appendSessionEntry !== "function") {
				return fail("IO_FAILED", "session branch append callback unavailable; overleaf revoke not recorded", {
					reason: "session_entry_unavailable",
				});
			}
			const invalidatedAt = input.clock.now();
			const appendError = appendSessionEntry(input, OVERLEAF_GRANT_INVALIDATION_CUSTOM_TYPE, {
				schemaVersion: OVERLEAF_GRANT_INVALIDATION_SCHEMA_VERSION,
				reason: "revoke",
				...(activeGrant !== null
					? {
							projectId: activeGrant.projectId,
							localRoot: activeGrant.localRoot,
							bindingFileHash: activeGrant.bindingFileHash,
							remoteRevision: activeGrant.remoteRevision,
							scopeDigest: activeGrant.scopeDigest,
						}
					: {}),
				invalidatedAt,
			});
			if (appendError !== null) {
				return fail("IO_FAILED", `session branch append failed; overleaf revoke not recorded: ${appendError}`, {
					reason: "session_entry_failed",
				});
			}
			return okCommitted({
				connector: "overleaf",
				action: "revoke",
				changed: true,
				revoked: true,
				hadActiveGrant: activeGrant !== null,
				...(activeGrant !== null
					? {
							projectId: activeGrant.projectId,
							localRoot: activeGrant.localRoot,
							scopeDigest: activeGrant.scopeDigest,
							remoteRevision: activeGrant.remoteRevision,
						}
					: {}),
				invalidatedAt,
				persisted: true,
				note: "session push grant cleared; local/remote files and binding untouched",
			});
		},
	};
}

async function prepareOverleafApply(input: HostOpInput): Promise<PreparedHostApply> {
	const actionRaw = input.payload.action;
	if (typeof actionRaw !== "string" || !OVERLEAF_KNOWN_ACTIONS.has(actionRaw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `unsupported overleaf action: ${String(actionRaw)}`);
	}
	const action = actionRaw;
	if (OVERLEAF_READ_ONLY_SET.has(action)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`overleaf action ${action} is read-only; use workflow_read inspect target=connectors connector=overleaf action=${action} (no confirmation)`,
			{ reason: "overleaf_readonly_use_inspect", action },
		);
	}
	if (!OVERLEAF_APPLY_SET.has(action)) {
		throw new WorkflowOperationError("INVALID_INPUT", `unsupported overleaf apply action: ${action}`);
	}
	if (action === "revoke") return prepareOverleafRevoke(input);

	const base = buildOverleafBaseInput(input);
	const invalidationHook = makeOverleafInvalidationHook(input);
	if ((action === "bind" || action === "unbind") && invalidationHook === undefined) {
		const activeGrant = readOverleafGrantState(sessionEntriesOf(input), input.ctx.sessionId).activeGrant;
		if (activeGrant !== null) {
			throw new WorkflowOperationError(
				"CONFLICT",
				`overleaf ${action} cannot invalidate the active session push grant because the session branch append callback is unavailable (fail-closed; zero writes)`,
				{ reason: "session_entry_unavailable", action },
			);
		}
	}
	let previewResult: WorkflowResult<OverleafPreview>;
	if (action === "bind") previewResult = await previewBind({ ...base, payload: input.payload });
	else if (action === "unbind") previewResult = await previewUnbind({ ...base, payload: input.payload });
	else if (action === "push") previewResult = await previewPush({ ...base, payload: input.payload });
	else previewResult = await previewPull({ ...base, payload: input.payload });
	const preview = requireOverleafPreview(previewResult);
	const accountDigest = overleafAccountDigest(input);
	const skipConfirm =
		action === "push" &&
		overleafGrantMatchesPreview(
			readOverleafGrantState(sessionEntriesOf(input), input.ctx.sessionId).activeGrant,
			preview,
			accountDigest,
		);
	const confirmExtra =
		overleafConfirmExtra(action, preview) +
		(action === "push"
			? accountDigest
				? " Account scope: " + accountDigest
				: " Account identity unavailable. Approve this push once only."
			: "");
	return {
		preview: {
			previewDigest: preview.previewDigest,
			baseStateHash: preview.baseStateHash,
			summary: preview.summary,
		},
		confirmExtra,
		confirmOverview: overleafOverview(preview),
		...(action === "push"
			? { skipConfirm, confirmRequirement: skipConfirm ? ("session-grant" as const) : ("required" as const) }
			: {}),
		apply: async (confirm) => {
			const engineConfirm = overleafConfirmFor(confirm, preview);
			if (action === "bind") {
				return applyBind({
					...base,
					payload: input.payload,
					confirm: engineConfirm,
					...(invalidationHook !== undefined ? { invalidateGrant: invalidationHook } : {}),
				});
			}
			if (action === "unbind") {
				return applyUnbind({
					...base,
					payload: input.payload,
					confirm: engineConfirm,
					...(invalidationHook !== undefined ? { invalidateGrant: invalidationHook } : {}),
				});
			}
			if (action === "pull") {
				return applyPull({ ...base, payload: input.payload, confirm: engineConfirm });
			}
			const result = await applyPush({ ...base, payload: input.payload, confirm: engineConfirm });
			return accountDigest && (skipConfirm || input.ctx.sessionPushApproved?.())
				? recordOverleafPushGrant(input, accountDigest, preview, result)
				: result;
		},
	};
}

export const prepareConnectorApply: ApplyOpHandler = async (input: HostOpInput): Promise<PreparedHostApply> => {
	const connector = input.payload.connector;
	if (connector === "overleaf") return prepareOverleafApply(input);
	if (connector === "git") {
		throw new WorkflowOperationError("DISABLED", "git connector is not wired in 0.0.11 (fail-closed)", {
			reason: "connector_not_wired",
			connector,
		});
	}
	if (connector !== "ssh") {
		throw new WorkflowOperationError("INVALID_INPUT", "connector.connector must be overleaf|ssh|git");
	}
	const actionRaw = input.payload.action;
	if (typeof actionRaw !== "string") {
		throw new WorkflowOperationError("INVALID_INPUT", `unsupported ssh action: ${String(actionRaw)}`);
	}
	if (READ_ONLY_ACTIONS.has(actionRaw)) {
		throw new WorkflowOperationError(
			"INVALID_INPUT",
			`ssh action ${actionRaw} is read-only; use workflow_read inspect target=connectors (no confirmation)`,
			{ reason: "ssh_readonly_use_inspect", action: actionRaw },
		);
	}
	if (actionRaw === "transfer") return prepareTransfer(resolveTerminalTarget(input));
	if (!APPLY_ACTIONS.has(actionRaw))
		throw new WorkflowOperationError("INVALID_INPUT", "unsupported ssh action: " + actionRaw);
	input = resolveTerminalTarget(input);
	if (actionRaw === "register_readonly_script" || actionRaw === "revoke_readonly_script") {
		const ctx = buildSshEngineContext(input);
		const paths = resolveStoragePaths(ctx.projectRoot);
		return withSshRoots(input, ctx.projectRoot, () => prepareSshReadonlyRegistryApply(input, ctx, paths, actionRaw));
	}
	if (!isSshAction(actionRaw)) {
		throw new WorkflowOperationError("INVALID_INPUT", `unsupported ssh action: ${actionRaw}`);
	}
	const ctx = buildSshEngineContext(input);
	const paths = resolveStoragePaths(ctx.projectRoot);
	return withSshRoots(input, ctx.projectRoot, () => prepareSshApply(input, ctx, paths, actionRaw as SshApplyAction));
};

async function callSshInspect(
	ctx: SshEngineContext,
	input: HostOpInput,
	action: string,
): Promise<WorkflowResult<Record<string, unknown>>> {
	const payload = input.payload;
	if (action === "status") return sshStatus(ctx);
	if (action === "list_plans") {
		if (payload.alias !== undefined && (typeof payload.alias !== "string" || payload.alias.length === 0)) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"inspect list_plans alias filter must be a non-empty string",
			);
		}
		if (payload.status !== undefined && typeof payload.status !== "string") {
			throw new WorkflowOperationError("INVALID_INPUT", "inspect list_plans status filter must be a string");
		}
		return sshListPlans({
			...ctx,
			...(typeof payload.alias === "string" ? { alias: payload.alias } : {}),
			...(typeof payload.status === "string" ? { status: payload.status } : {}),
		});
	}
	if (action === "srvstatus") {
		const alias = requireAlias(payload);
		return sshSrvStatus({ ...ctx, alias, scheduler: payload.scheduler, jobId: payload.jobId });
	}
	if (action === "read") {
		const alias = requireAlias(payload);
		if (typeof payload.remotePath !== "string" || payload.remotePath.length === 0) {
			throw new WorkflowOperationError("PATH_DENIED", "inspect read requires remotePath", { field: "remotePath" });
		}
		const maxOutputBytes = payload.maxOutputBytes;
		if (
			maxOutputBytes !== undefined &&
			(typeof maxOutputBytes !== "number" ||
				!Number.isInteger(maxOutputBytes) ||
				maxOutputBytes < 1 ||
				maxOutputBytes > MAX_OUTPUT_BYTES)
		) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"inspect read maxOutputBytes must be a positive bounded integer",
			);
		}
		return sshRead({
			...ctx,
			alias,
			remotePath: payload.remotePath,
			...(typeof maxOutputBytes === "number" ? { maxOutputBytes } : {}),
		});
	}
	if (action === "readonly_script") {
		const alias = requireAlias(payload);
		const scriptPath = normalizeHostScriptPath(payload.scriptPath);
		if (typeof payload.scriptSha256 !== "string" || payload.scriptSha256.length === 0) {
			throw new WorkflowOperationError(
				"INVALID_INPUT",
				"inspect readonly_script requires scriptSha256 matching the registered script hash",
				{ field: "scriptSha256" },
			);
		}
		const scriptSha256 = normalizeHostDigest(payload.scriptSha256, "scriptSha256");
		const rawArgs = payload.args;
		if (rawArgs !== undefined && (!Array.isArray(rawArgs) || rawArgs.some((arg) => typeof arg !== "string"))) {
			throw new WorkflowOperationError("INVALID_INPUT", "inspect readonly_script args must be an array of strings", {
				field: "args",
			});
		}
		const result = await sshReadOnlyScript({
			...ctx,
			alias,
			scriptPath,
			scriptSha256,
			...(rawArgs !== undefined ? { args: rawArgs as string[] } : {}),
		});
		if (!result.ok) return result;
		const paths = resolveStoragePaths(ctx.projectRoot);
		return {
			...result,
			data: {
				...result.data,
				connector: "ssh",
				action: "readonly_script",
				readOnly: true,
				audit: readSshAuditSummary(paths),
			},
		};
	}
	throw new WorkflowOperationError("INVALID_INPUT", `unknown ssh inspect action: ${action}`);
}

async function inspectOverleafAction(input: HostOpInput, action: string): Promise<WorkflowResult<unknown>> {
	const projectRoot = requireProjectRoot(input);
	const config = overleafConfigOf(input);
	const port = input.ctx.connectorPorts?.overleaf;
	const base: OverleafBaseInput = {
		projectRoot,
		config,
		clock: input.clock,
		...(port !== undefined ? { port } : {}),
	};
	const entries = sessionEntriesOf(input);
	const statusResult = await overleafStatus(base);
	const bindingFileHash =
		statusResult.ok && typeof statusResult.data.bindingFileHash === "string"
			? statusResult.data.bindingFileHash
			: null;
	const grants = summarizeOverleafGrants(entries, input.ctx.sessionId, bindingFileHash, overleafAccountDigest(input));
	if (action === "status") {
		if (!statusResult.ok) return statusResult;
		return okRead(
			{
				connector: "overleaf",
				action: "status",
				readOnly: true,
				pushFilesCalled: false,
				...statusResult.data,
				...(input.payload.query === "manuscript" && statusResult.data.reasonCode === "overleaf_not_bound"
					? { manuscript: overleafManuscripts(projectRoot) }
					: {}),
				grants,
			},
			statusResult.warnings,
		);
	}
	if (!statusResult.ok) return statusResult;
	const local = statusResult.data;
	if (!local.capabilities.diff) {
		return okRead(
			{
				connector: "overleaf",
				action: "diff",
				readOnly: true,
				dryRun: true,
				available: false,
				status: "unavailable",
				reason: local.remote.reason,
				reasonCode: local.reasonCode,
				remoteStatus: local.remoteStatus,
				remoteVerified: false,
				authStatus: local.authStatus,
				capabilities: local.capabilities,
				binding: local,
				pushFilesCalled: false,
				grants,
			},
			statusResult.warnings,
		);
	}
	const previewResult = await previewDiff({ ...base, payload: input.payload });
	if (!previewResult.ok) return previewResult;
	return okRead(
		{
			...previewResult.data,
			connector: "overleaf",
			action: "diff",
			readOnly: true,
			dryRun: true,
			available: true,
			status: "available",
			remoteStatus: "verified",
			remoteVerified: true,
			authStatus: port?.authStatus ?? local.authStatus,
			capabilities: local.capabilities,
			preview: previewResult.data,
			pushFilesCalled: false,
			grants,
		},
		previewResult.warnings,
	);
}

export async function inspectConnectorTarget(input: HostOpInput): Promise<WorkflowResult<unknown>> {
	const payload = input.payload;
	const requestedConnector = typeof payload.connector === "string" ? payload.connector : undefined;
	const requestedAction = typeof payload.action === "string" ? payload.action : undefined;
	if (requestedAction !== undefined) {
		try {
			if (requestedConnector === undefined) {
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					'inspect connectors action requires connector:"ssh" or "overleaf"',
					{ field: "connector" },
				);
			}
			if (requestedConnector === "overleaf") {
				if (!OVERLEAF_READ_ONLY_SET.has(requestedAction)) {
					if (OVERLEAF_KNOWN_ACTIONS.has(requestedAction)) {
						throw new WorkflowOperationError(
							"UNAUTHORIZED",
							`overleaf action ${requestedAction} is not read-only; use workflow_apply connector connector=overleaf action=${requestedAction} with confirmation`,
							{ reason: "overleaf_action_requires_apply", action: requestedAction },
						);
					}
					throw new WorkflowOperationError(
						"INVALID_INPUT",
						`unknown overleaf inspect action: ${requestedAction} (expected status|diff)`,
					);
				}
				return await inspectOverleafAction(input, requestedAction);
			}
			if (requestedConnector !== "ssh") {
				throw new WorkflowOperationError(
					"DISABLED",
					`${requestedConnector} connector is not wired in 0.0.11 (fail-closed)`,
					{ reason: "connector_not_wired", connector: requestedConnector },
				);
			}
			if (!READ_ONLY_ACTIONS.has(requestedAction)) {
				if (isSshAction(requestedAction) || APPLY_ACTIONS.has(requestedAction)) {
					throw new WorkflowOperationError(
						"UNAUTHORIZED",
						`ssh action ${requestedAction} is not a read-only inspect action; use workflow_apply connector with confirmation`,
						{ reason: "ssh_action_requires_apply", action: requestedAction },
					);
				}
				throw new WorkflowOperationError(
					"INVALID_INPUT",
					`unknown ssh inspect action: ${requestedAction} (expected status|list_plans|srvstatus|read|readonly_script)`,
				);
			}
			const summary = requestedAction === "status" || requestedAction === "list_plans";
			if (summary) requireSshAvailable(input, true);
			else input = resolveTerminalTarget(input);
			const ctx = buildSshEngineContext(input);
			const result = await withSshRoots(input, ctx.projectRoot, () => callSshInspect(ctx, input, requestedAction));
			return summary && result.ok ? { ...result, data: { ...result.data, ...sshAvailability(input) } } : result;
		} catch (error) {
			return failFromError(error);
		}
	}
	let paths: StoragePaths | null = null;
	if (typeof input.config.projectRoot === "string" && input.config.projectRoot.length > 0) {
		try {
			paths = resolveStoragePaths(input.config.projectRoot);
		} catch {
			paths = null;
		}
	}
	const summary = () =>
		inspectConnectorsLocal({
			config: {
				...(input.config.projectRoot ? { projectRoot: input.config.projectRoot } : {}),
				connectors: input.config.connectors,
			},
			...(input.ctx.connectorPorts ? { ports: input.ctx.connectorPorts } : {}),
			paths,
			...(typeof payload.connector === "string" ? { requestedConnector: payload.connector } : {}),
			...(typeof payload.alias === "string" ? { requestedAlias: payload.alias } : {}),
		});
	const result = await withSshRoots(input, input.config.projectRoot, summary);
	if (!result.ok) return result;
	const connectors = isRecordValue(result.data.connectors) ? result.data.connectors : {};
	const overleaf = isRecordValue(connectors.overleaf) ? connectors.overleaf : {};
	const ssh = isRecordValue(connectors.ssh) ? connectors.ssh : {};
	const binding = isRecordValue(overleaf.binding) ? overleaf.binding : null;
	const bindingHash = binding !== null && typeof binding.bindingFileHash === "string" ? binding.bindingFileHash : null;
	const grants = summarizeOverleafGrants(
		sessionEntriesOf(input),
		input.ctx.sessionId,
		bindingHash,
		overleafAccountDigest(input),
	);
	const readOnlyScripts = summarizeSshReadonlyScripts(input, paths);
	const sshWarnings = [
		...new Set([
			...(Array.isArray(ssh.warnings) ? ssh.warnings : []).filter(
				(warning): warning is string => typeof warning === "string",
			),
			...readOnlyScripts.warnings,
		]),
	];
	const sshData = {
		...ssh,
		...sshAvailability(input),
		readOnlyScripts: {
			count: readOnlyScripts.count,
			registrations: readOnlyScripts.registrations,
			totalEntries: readOnlyScripts.totalEntries,
			staticCount: readOnlyScripts.staticCount,
			registeredCount: readOnlyScripts.registeredCount,
			activeCount: readOnlyScripts.activeCount,
			staleCount: readOnlyScripts.staleCount,
			entries: readOnlyScripts.entries,
		},
		warnings: sshWarnings,
	};
	return {
		...result,
		data: {
			...result.data,
			connectors: {
				...connectors,
				overleaf: { ...overleaf, grants },
				ssh: sshData,
			},
		},
	};
}
