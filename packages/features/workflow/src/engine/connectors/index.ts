// Connector engine entry point (Lean Full-Capability v2 Lane B).
//
// Re-exports the Overleaf/SSH/git engines and provides a strictly local
// availability/binding/plan/audit query (no network, no process execution,
// no credentials). All external effects go through host-injected ports.

import {
	type ConnectorAvailability,
	describeConnectorAvailability,
	type HostConnectorPorts,
	isPortDisabled,
	SSH_ACTIONS,
} from "../contracts/connectors.ts";

import type { WorkflowResult } from "../contracts/ports.ts";

import { failFromError, okRead } from "../result.ts";

import { resolveStoragePaths, type StoragePaths } from "../storage/index.ts";

import { inspectGitLocal } from "./git.ts";

import { OVERLEAF_ACTIONS, overleafLocalStatus, overleafReadiness } from "./overleaf.ts";

import { inspectSshLocal } from "./ssh.ts";

/** SSH allow-class actions routed through read-only `workflow_read inspect`. */
export const SSH_INSPECT_READ_ONLY_ACTIONS = ["status", "list_plans", "srvstatus", "read", "readonly_script"] as const;

/** SSH apply-class actions routed through confirmed `workflow_apply connector`. */
export const SSH_APPLY_ACTIONS = [
	"plan",
	"approve",
	"execute",
	"write",
	"upload",
	"download",
	"update_md",
	"register_readonly_script",
	"revoke_readonly_script",
] as const;

/** SSH actions exposed by the local host (engine actions + host read-only script registry actions). */
export const SSH_HOST_ACTIONS = [
	...SSH_ACTIONS,
	"readonly_script",
	"register_readonly_script",
	"revoke_readonly_script",
] as const;

export interface ConnectorsInspectConfigLike {
	readonly projectRoot?: string;
	readonly connectors?: {
		readonly overleaf?: {
			readonly enabled: boolean;
			readonly projectId?: string;
			readonly legacyConfig?: boolean;
			readonly legacyProfile?: boolean;
			readonly label?: string;
		};
		readonly ssh?: {
			readonly enabled: boolean;
			readonly isolatedConfigPath?: string;
			readonly hostConfigured?: boolean;
			readonly targets?: readonly {
				readonly alias: string;
				readonly host: string;
				readonly user?: string;
				readonly port?: number;
				readonly description?: string;
				readonly hostIdentity?: string;
				readonly options?: readonly string[];
			}[];
			readonly readOnlyScripts?: readonly {
				readonly alias: string;
				readonly projectRoot?: string;
				readonly scriptPath: string;
				readonly scriptSha256: string;
				readonly allowedArgs?: readonly string[];
				readonly description?: string;
			}[];
		};
		readonly git?: { readonly enabled: boolean };
	};
}

export interface ConnectorsInspectInput {
	readonly config?: ConnectorsInspectConfigLike;
	readonly ports?: HostConnectorPorts;
	readonly paths?: StoragePaths | null;
	readonly requestedConnector?: string;
	readonly requestedAlias?: string;
}

/** Local prerequisites only. Do not enumerate terminal aliases or resolve SSH config here. */
export function getSshAvailability(
	ssh: NonNullable<ConnectorsInspectConfigLike["connectors"]>["ssh"],
	ports: HostConnectorPorts | undefined,
) {
	const portAvailable = !isPortDisabled(ports?.process);
	const aliasMode = ssh?.targets?.length
		? "static"
		: ssh?.hostConfigured && !ssh.isolatedConfigPath
			? "terminal"
			: "unconfigured";
	const blocker = (): [string, string] | undefined => {
		if (!ssh?.enabled) return ["ssh_disabled", "SSH connector is disabled"];
		if (!ssh.isolatedConfigPath && !ssh.hostConfigured)
			return ["ssh_config_mode_missing", "SSH requires hostConfigured or isolatedConfigPath"];
		if (!portAvailable) return ["connector_port_unavailable", "SSH host process port unavailable or disabled"];
		if (ports?.process?.sshDisabled) return ["ssh_offline", "SSH is disabled by this host's offline policy"];
		if (aliasMode === "unconfigured") return ["ssh_targets_missing", "Isolated SSH mode requires static targets"];
		if (aliasMode === "terminal" && !ports?.terminalSsh)
			return ["ssh_terminal_unavailable", "Terminal SSH alias resolution is unavailable in this host"];
		return undefined;
	};
	const issue = blocker();
	return {
		name: "ssh" as const,
		enabled: !issue,
		portAvailable,
		aliasMode,
		reasonCode: issue?.[0] ?? null,
		reason: issue?.[1] ?? "Local configuration and host ports ready",
		remoteStatus: "not_checked" as const,
	};
}

export interface ConnectorsAvailabilitySummary {
	readonly overleaf: ConnectorAvailability & {
		readonly portAvailable: boolean;
		readonly wired: boolean;
		readonly hostWired: boolean;
	};
	readonly ssh: ReturnType<typeof getSshAvailability> & {
		readonly portAvailable: boolean;
		readonly wired: boolean;
		readonly hostWired: boolean;
	};
	readonly git: ConnectorAvailability & {
		readonly portAvailable: boolean;
		readonly wired: boolean;
		readonly hostWired: boolean;
	};
}

export function getConnectorsAvailability(
	config: ConnectorsInspectConfigLike | undefined,
	ports: HostConnectorPorts | undefined,
): ConnectorsAvailabilitySummary {
	const connectors = config?.connectors;
	const overleafBase = describeConnectorAvailability(
		"overleaf",
		ports?.overleaf,
		connectors?.overleaf?.enabled === true,
	);
	const sshBase = getSshAvailability(connectors?.ssh, ports);
	const gitBase = describeConnectorAvailability("git", ports?.process, connectors?.git?.enabled === true);
	// Host git wiring is still fail-closed DISABLED ("not wired in 0.0.11"); never
	// report git as enabled merely because config+process port exist.
	const gitWired = {
		...gitBase,
		enabled: false,
		reason: "host-wiring-dependent: git connector is not wired in 0.0.11 local host (fail-closed DISABLED)",
		wired: false,
	};
	return {
		overleaf: {
			...overleafBase,
			portAvailable: Boolean(ports?.overleaf && ports.overleaf.disabled !== true),
			wired: true,
			hostWired: true,
		},
		ssh: {
			...sshBase,
			wired: true,
			hostWired: true,
		},
		git: {
			...gitWired,
			portAvailable: Boolean(ports?.process && ports.process.disabled !== true),
			hostWired: false,
		},
	};
}

function resolvePathsSafe(
	config: ConnectorsInspectConfigLike | undefined,
	provided: StoragePaths | null | undefined,
): { readonly paths: StoragePaths | null; readonly warnings: readonly string[] } {
	if (provided !== undefined) return { paths: provided, warnings: [] };
	const projectRoot = config?.projectRoot;
	if (typeof projectRoot !== "string" || projectRoot.length === 0) {
		return {
			paths: null,
			warnings: ["projectRoot is not configured; local connector ledger/binding details omitted"],
		};
	}
	try {
		return { paths: resolveStoragePaths(projectRoot), warnings: [] };
	} catch (error) {
		return {
			paths: null,
			warnings: [`projectRoot is not resolvable locally: ${error instanceof Error ? error.message : String(error)}`],
		};
	}
}

export async function inspectConnectorsLocal(
	input: ConnectorsInspectInput,
): Promise<WorkflowResult<Record<string, unknown>>> {
	try {
		const config = input.config;
		const ports = input.ports;
		const availability = getConnectorsAvailability(config, ports);
		const resolved = resolvePathsSafe(config, input.paths);
		const paths = resolved.paths;
		const warnings: string[] = [...resolved.warnings];

		let overleafLocal: Record<string, unknown>;
		let readiness = overleafReadiness(config?.connectors?.overleaf, ports?.overleaf);
		if (paths) {
			const status = await overleafLocalStatus(paths, config?.connectors?.overleaf, ports?.overleaf);
			if (status.ok) {
				const {
					exists,
					bound,
					projectId,
					label,
					localRoot,
					baselineHash,
					baseline,
					boundAt,
					bindingPath,
					bindingFileHash,
					...state
				} = status.data;
				overleafLocal = {
					exists,
					bound,
					projectId,
					label,
					localRoot,
					baselineHash,
					baseline,
					boundAt,
					bindingPath,
					bindingFileHash,
					enabled: state.enabled,
					portAvailable: state.portAvailable,
				};
				readiness = state;
			} else {
				warnings.push(`overleaf binding summary unavailable: ${status.error.message}`);
				overleafLocal = { error: status.error.code, message: status.error.message };
			}
		} else {
			overleafLocal = { binding: null };
		}

		const sshLocal = inspectSshLocal(paths, config?.connectors?.ssh, ports?.process);
		const gitLocal = inspectGitLocal(paths, config?.connectors?.git, ports?.process);
		const overleafConfig = config?.connectors?.overleaf;
		const overleaf = {
			...availability.overleaf,
			...readiness,
			reason: readiness.remote.reason,
			config: { projectId: overleafConfig?.projectId ?? null, legacyConfig: overleafConfig?.legacyConfig === true },
			binding: overleafLocal,
			actions: [...OVERLEAF_ACTIONS, "revoke"],
			readOnlyActions: ["status", "diff"],
			applyActions: ["bind", "unbind", "push", "pull", "revoke"],
			warnings: readiness.legacyConfig ? [readiness.remote.reason] : [],
		};
		const sshConfig = config?.connectors?.ssh;
		const sshConfigMode =
			sshConfig?.isolatedConfigPath !== undefined
				? "isolated-config"
				: sshConfig?.hostConfigured === true
					? "host-configured"
					: "unconfigured";
		const identityAssurance =
			sshConfigMode === "host-configured"
				? "host-configured-unverified"
				: sshConfigMode === "isolated-config"
					? "isolated-config-digest-bound"
					: null;
		const sshWarnings = [...((sshLocal.warnings as string[] | undefined) ?? [])];
		if (sshConfigMode === "host-configured") {
			sshWarnings.push(
				"hostConfigured mode: identityAssurance=host-configured-unverified; ~/.ssh/config and host identity cannot be independently verified",
			);
		}
		const ssh = {
			...sshLocal,
			...availability.ssh,
			sshConfigMode,
			identityAssurance,
			actions: [...SSH_HOST_ACTIONS],
			readOnlyActions: [...SSH_INSPECT_READ_ONLY_ACTIONS],
			applyActions: [...SSH_APPLY_ACTIONS],
			warnings: sshWarnings,
		};
		const git = {
			...gitLocal,
			...availability.git,
			warnings: [],
		};
		return okRead({
			schemaVersion: "pg-connectors-inspect-1",
			readOnly: true,
			network: "none",
			process: "none",
			liveExternalEffects: "BLOCKED",
			requested: {
				...(typeof input.requestedConnector === "string" ? { connector: input.requestedConnector } : {}),
				...(typeof input.requestedAlias === "string" ? { alias: input.requestedAlias } : {}),
			},
			connectors: { overleaf, ssh, git },
			ports: {
				process: Boolean(ports?.process),
				processDisabled: ports?.process?.disabled === true,
				overleaf: Boolean(ports?.overleaf),
				overleafDisabled: ports?.overleaf?.disabled === true,
			},
			warnings,
		});
	} catch (error) {
		return failFromError(error);
	}
}
