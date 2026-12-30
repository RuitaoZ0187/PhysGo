// Explicit config for workflow-next host wiring (Full v2: schemaVersion 3;
// legacy P0 schemaVersion 2 remains accepted strictly for P0 compatibility).
// Read research.json for ordinary directories and existing PhysGo projects, workflow.json for full workspaces.
// projectRoot is optional (projectless compute work); computeDirs is the only
// external compute directory authorization source and may live outside workspace.
// Legacy materialsRoot from old workflow.json files is accepted and ignored;
// no user files are migrated or deleted.
// Connector config never stores credentials: secrets/cookies/keys belong to
// host-injected connector ports / user-local isolated SSH config. SSH supports
// either an isolated config file (`isolatedConfigPath`, passed as `ssh -F`) or
// host-configured mode (`hostConfigured: true`, no `-F`; the host
// adapter invokes the host ssh setup without reading/copying `.ssh` or keys).
// When both are configured, `isolatedConfigPath` takes priority.

import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";

import path from "node:path";

import {
	hasLegacyOverleafFields,
	normalizeOverleafProjectId,
	OVERLEAF_LEGACY_FIELDS,
	type SshTargetConfig,
} from "../engine/contracts/connectors.ts";

export const WORKFLOW_CONFIG_FILE = "workflow.json";

export const WORKFLOW_CONFIG_VERSION = 3;

// Existing-format projects own their own state. Only the host dispatch limits
// apply here, never a projectRoot or executable supplied by another binding.
export function readRunBudget(agentDir: string): unknown {
	const file = path.join(agentDir, WORKFLOW_CONFIG_FILE);
	if (!lstatSync(file, { throwIfNoEntry: false })) return undefined;
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const info = fstatSync(fd);
		if (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024)
			throw new Error("Invalid workflow configuration");
		const data: unknown = JSON.parse(readFileSync(fd, "utf8"));
		if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid workflow configuration");
		return "runPlanBudget" in data ? data.runPlanBudget : undefined;
	} finally {
		closeSync(fd);
	}
}

export const LEGACY_CONFIG_VERSION = 2;

export interface WorkflowComputeDirConfig {
	readonly id: string;
	readonly path: string;
}

export interface OverleafConnectorConfig {
	readonly enabled: boolean;
	readonly projectId?: string;
	readonly legacyConfig?: boolean;
	readonly legacyProfile?: boolean;
	readonly label?: string;
}

export interface SshConnectorConfig {
	readonly enabled: boolean;
	readonly isolatedConfigPath?: string;
	/** Use the host's already-configured ssh (no `-F`, no `.ssh` reads by engine). */
	readonly hostConfigured?: boolean;
	readonly targets?: readonly SshTargetConfigExt[];
	/**
	 * Static host-declared read-only script registrations. Optional
	 * `projectRoot` defaults to the configured project root.
	 */
	readonly readOnlyScripts?: readonly SshReadOnlyScriptConfig[];
}

export interface SshTargetConfigExt extends SshTargetConfig {
	/** Optional non-secret host identity included in the target fingerprint. */
	readonly hostIdentity?: string;
	/** Optional fixed ssh option tokens included in the target fingerprint. */
	readonly options?: readonly string[];
}

export interface SshReadOnlyScriptConfig {
	readonly alias: string;
	readonly projectRoot: string;
	readonly scriptPath: string;
	readonly scriptSha256: string;
	readonly allowedArgs?: readonly string[];
	readonly description?: string;
}

export interface GitConnectorConfig {
	readonly enabled: boolean;
}

export interface TexConnectorConfig {
	readonly enabled: boolean;
	readonly tools?: readonly string[];
}

export interface WebConnectorConfig {
	readonly enabled: boolean;
}

export interface SubagentConnectorConfig {
	readonly enabled: boolean;
}

export interface WorkflowConnectorsConfig {
	readonly overleaf?: OverleafConnectorConfig;
	readonly ssh?: SshConnectorConfig;
	readonly git?: GitConnectorConfig;
	readonly tex?: TexConnectorConfig;
	readonly web?: WebConnectorConfig;
	readonly subagents?: SubagentConnectorConfig;
}

export interface WorkflowConfig {
	readonly schemaVersion: 2 | 3;
	readonly projectRoot?: string;
	readonly computeDirs?: readonly WorkflowComputeDirConfig[];
	readonly connectors?: WorkflowConnectorsConfig;
}

export interface ResolvedComputeDir {
	readonly id: string;
	readonly path: string;
}

export interface ResolvedConnectorsConfig {
	readonly overleaf: OverleafConnectorConfig;
	readonly ssh: SshConnectorConfig;
	readonly git: GitConnectorConfig;
	readonly tex: TexConnectorConfig;
	readonly web: WebConnectorConfig;
	readonly subagents: SubagentConnectorConfig;
}

export interface ResolvedWorkflowConfig {
	readonly configFile?: "research.json" | typeof WORKFLOW_CONFIG_FILE;
	readonly config: WorkflowConfig;
	readonly agentDir: string;
	readonly workspaceRoot: string;
	readonly projectRoot: string | null;
	readonly computeDirs: readonly ResolvedComputeDir[];
	readonly connectors: ResolvedConnectorsConfig;
}

export type ConfigLoadResult =
	| {
			readonly ok: true;
			readonly value: ResolvedWorkflowConfig;
			readonly configPath: string;
	  }
	| {
			readonly ok: false;
			readonly code: "CONFIG_MISSING" | "CONFIG_INVALID" | "CONFIG_OUT_OF_BOUNDS";
			readonly message: string;
	  };

const COMPUTE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

const CONNECTOR_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

const SSH_ALIAS_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

const SHA256_DIGEST_STRICT_PATTERN = /^(?:sha256:)?[0-9a-f]{64}$/;

const SAFE_SSH_SCRIPT_PATH_PATTERN = /^(?:~\/)?[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)*$/;

const SAFE_SSH_TOKEN_PATTERN = /^(?:~\/)?[A-Za-z0-9._+:=/@-]+$/;

const SAFE_HOST_IDENTITY_PATTERN = /^[A-Za-z0-9._:@-]+$/;

const MAX_READONLY_SCRIPTS = 64;

const SENSITIVE_SCRIPT_SEGMENTS = new Set([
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

function normalizedSha256Digest(raw: unknown): string | null {
	if (typeof raw !== "string" || !SHA256_DIGEST_STRICT_PATTERN.test(raw)) return null;
	const hex = raw.startsWith("sha256:") ? raw.slice("sha256:".length) : raw;
	return `sha256:${hex}`;
}

function isSafeSshToken(raw: unknown): raw is string {
	return (
		typeof raw === "string" &&
		raw.length > 0 &&
		raw.length <= 2048 &&
		!hasControlCharacters(raw) &&
		!raw.includes("\u0000") &&
		!/\s/.test(raw) &&
		SAFE_SSH_TOKEN_PATTERN.test(raw)
	);
}

function isSafeSshScriptPath(raw: unknown): raw is string {
	if (raw === "~" || raw === "~/") return false;
	if (typeof raw !== "string" || raw.length === 0 || raw.length > 512) return false;
	if (hasControlCharacters(raw) || raw.includes("\u0000")) return false;
	if (!SAFE_SSH_SCRIPT_PATH_PATTERN.test(raw)) return false;
	if (raw.startsWith("/") || raw.includes("\\")) return false;
	const segments = raw.split("/");
	if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) return false;
	if (segments.some((segment) => SENSITIVE_SCRIPT_SEGMENTS.has(segment.toLowerCase()))) return false;
	return true;
}

const SECRET_KEY_PATTERN = /cookie|token|password|passwd|secret|privatekey|private_key|session/i;

const TEX_TOOL_WHITELIST = new Set([
	"latexmk",
	"xelatex",
	"pdflatex",
	"lualatex",
	"bibtex",
	"biber",
	"lacheck",
	"chktex",
	"latexindent",
	"pdftoppm",
	"pdftotext",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasControlCharacters(value: string): boolean {
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

function canonicalDirectory(
	raw: string,
	label: string,
): { ok: true; canonical: string } | { ok: false; message: string } {
	if (typeof raw !== "string" || raw.length === 0) return { ok: false, message: `${label} must be a non-empty path` };
	if (hasControlCharacters(raw)) return { ok: false, message: `${label} contains control characters` };
	if (!path.isAbsolute(raw)) return { ok: false, message: `${label} must be an absolute path` };
	let canonical: string;
	try {
		canonical = realpathSync(raw);
	} catch {
		return {
			ok: false,
			message: `${label} does not exist or cannot be resolved`,
		};
	}
	try {
		if (!statSync(canonical).isDirectory()) return { ok: false, message: `${label} must be a directory` };
	} catch {
		return { ok: false, message: `${label} is not readable` };
	}
	return { ok: true, canonical };
}

function isWithinOrEqual(parent: string, child: string): boolean {
	if (child === parent) return true;
	const prefix = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`;
	return child.startsWith(prefix);
}

function validateComputeDirs(
	raw: unknown,
): { ok: true; value: WorkflowComputeDirConfig[] } | { ok: false; message: string } {
	if (!Array.isArray(raw)) return { ok: false, message: "config computeDirs must be an array" };
	if (raw.length > 32) return { ok: false, message: "config computeDirs exceeds 32 entries" };
	const out: WorkflowComputeDirConfig[] = [];
	const seenIds = new Set<string>();
	for (const entry of raw) {
		if (!isPlainObject(entry))
			return {
				ok: false,
				message: "config computeDirs entries must be objects {id,path}",
			};
		for (const key of Object.keys(entry)) {
			if (key !== "id" && key !== "path") return { ok: false, message: `unknown computeDirs field: ${key}` };
		}
		if (typeof entry.id !== "string" || !COMPUTE_ID_PATTERN.test(entry.id)) {
			return { ok: false, message: "computeDirs id must be a safe identifier" };
		}
		if (seenIds.has(entry.id)) return { ok: false, message: `duplicate computeDirs id: ${entry.id}` };
		seenIds.add(entry.id);
		if (typeof entry.path !== "string" || entry.path.trim().length === 0) {
			return {
				ok: false,
				message: "computeDirs path must be a non-empty absolute path",
			};
		}
		if (!path.isAbsolute(entry.path) || hasControlCharacters(entry.path)) {
			return {
				ok: false,
				message: "computeDirs path must be absolute without control characters",
			};
		}
		out.push({ id: entry.id, path: entry.path });
	}
	return { ok: true, value: out };
}

function checkKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): string | null {
	for (const key of Object.keys(obj)) {
		if (SECRET_KEY_PATTERN.test(key)) {
			return `${label} must not store credentials/secrets (${key}); credentials stay host-side`;
		}
		if (!allowed.has(key)) return `unknown ${label} field: ${key}`;
	}
	return null;
}

function validateConnectors(
	raw: unknown,
	configProjectRoot?: string,
): { ok: true; value: WorkflowConnectorsConfig } | { ok: false; message: string } {
	if (!isPlainObject(raw)) return { ok: false, message: "config connectors must be an object" };
	for (const key of Object.keys(raw)) {
		if (SECRET_KEY_PATTERN.test(key)) {
			return {
				ok: false,
				message: "config connectors must not store credentials/secrets; credentials stay host-side",
			};
		}
		if (!["overleaf", "ssh", "git", "tex", "web", "subagents"].includes(key)) {
			return { ok: false, message: `unknown config connectors field: ${key}` };
		}
	}

	const out: Record<string, unknown> = {};

	if (raw.overleaf !== undefined) {
		if (!isPlainObject(raw.overleaf)) return { ok: false, message: "connectors.overleaf must be an object" };
		const err = checkKeys(
			raw.overleaf,
			new Set(["enabled", "projectId", "label", ...OVERLEAF_LEGACY_FIELDS]),
			"connectors.overleaf",
		);
		if (err) return { ok: false, message: err };
		// Old profiles can only report a compatibility warning or veto an ID mismatch.
		// They cannot choose the project, supply a transport or authorize an action.
		for (const key of OVERLEAF_LEGACY_FIELDS) {
			const value = raw.overleaf[key];
			if (value !== undefined && typeof value !== "string" && typeof value !== "boolean")
				return { ok: false, message: "Overleaf legacy settings must not contain nested data or credentials" };
		}
		if (raw.overleaf.enabled !== undefined && typeof raw.overleaf.enabled !== "boolean") {
			return {
				ok: false,
				message: "connectors.overleaf.enabled must be boolean",
			};
		}
		const projectId = normalizeOverleafProjectId(raw.overleaf.projectId);
		const legacyConfig =
			hasLegacyOverleafFields(raw.overleaf) || (raw.overleaf.projectId !== undefined && !projectId);
		if (
			raw.overleaf.label !== undefined &&
			(typeof raw.overleaf.label !== "string" || hasControlCharacters(raw.overleaf.label))
		) {
			return {
				ok: false,
				message: "connectors.overleaf.label must be a string without control characters",
			};
		}
		out.overleaf = legacyConfig
			? { enabled: false, legacyConfig: true, legacyProfile: true }
			: { enabled: raw.overleaf.enabled === true, legacyProfile: true, ...(projectId ? { projectId } : {}) };
	}

	if (raw.ssh !== undefined) {
		if (!isPlainObject(raw.ssh)) return { ok: false, message: "connectors.ssh must be an object" };
		const err = checkKeys(
			raw.ssh,
			new Set(["enabled", "isolatedConfigPath", "hostConfigured", "targets", "readOnlyScripts"]),
			"connectors.ssh",
		);
		if (err) return { ok: false, message: err };
		if (typeof raw.ssh.enabled !== "boolean") return { ok: false, message: "connectors.ssh.enabled must be boolean" };
		if (raw.ssh.hostConfigured !== undefined && typeof raw.ssh.hostConfigured !== "boolean") {
			return {
				ok: false,
				message: "connectors.ssh.hostConfigured must be boolean",
			};
		}
		if (raw.ssh.isolatedConfigPath !== undefined) {
			if (
				typeof raw.ssh.isolatedConfigPath !== "string" ||
				!path.isAbsolute(raw.ssh.isolatedConfigPath) ||
				hasControlCharacters(raw.ssh.isolatedConfigPath)
			) {
				return {
					ok: false,
					message: "connectors.ssh.isolatedConfigPath must be an absolute path (ssh -F config)",
				};
			}
		}
		let targets: SshTargetConfig[] | undefined;
		if (raw.ssh.targets !== undefined) {
			if (!Array.isArray(raw.ssh.targets))
				return {
					ok: false,
					message: "connectors.ssh.targets must be an array",
				};
			if (raw.ssh.targets.length > 32)
				return {
					ok: false,
					message: "connectors.ssh.targets exceeds 32 entries",
				};
			const seen = new Set<string>();
			targets = [];
			for (const item of raw.ssh.targets) {
				if (!isPlainObject(item))
					return {
						ok: false,
						message: "connectors.ssh.targets entries must be objects",
					};
				const itemErr = checkKeys(
					item,
					new Set(["alias", "host", "user", "port", "description", "hostIdentity", "options"]),
					"connectors.ssh.targets[]",
				);
				if (itemErr) return { ok: false, message: itemErr };
				if (typeof item.alias !== "string" || !SSH_ALIAS_PATTERN.test(item.alias)) {
					return {
						ok: false,
						message: "ssh target alias must be a safe identifier",
					};
				}
				if (seen.has(item.alias))
					return {
						ok: false,
						message: `duplicate ssh target alias: ${item.alias}`,
					};
				seen.add(item.alias);
				if (typeof item.host !== "string" || item.host.length === 0 || hasControlCharacters(item.host)) {
					return {
						ok: false,
						message: "ssh target host must be non-empty without control characters",
					};
				}
				if (item.user !== undefined && (typeof item.user !== "string" || !CONNECTOR_ID_PATTERN.test(item.user))) {
					return { ok: false, message: "ssh target user is invalid" };
				}
				if (
					item.port !== undefined &&
					(typeof item.port !== "number" || !Number.isInteger(item.port) || item.port < 1 || item.port > 65535)
				) {
					return { ok: false, message: "ssh target port must be 1..65535" };
				}
				if (item.description !== undefined && typeof item.description !== "string") {
					return {
						ok: false,
						message: "ssh target description must be a string",
					};
				}
				if (item.hostIdentity !== undefined) {
					if (
						typeof item.hostIdentity !== "string" ||
						item.hostIdentity.length === 0 ||
						item.hostIdentity.length > 200 ||
						!SAFE_HOST_IDENTITY_PATTERN.test(item.hostIdentity)
					) {
						return {
							ok: false,
							message: "ssh target hostIdentity must be a safe non-empty identifier",
						};
					}
				}
				let options: string[] | undefined;
				if (item.options !== undefined) {
					if (!Array.isArray(item.options) || item.options.length > 16) {
						return {
							ok: false,
							message: "ssh target options must be a bounded array of safe tokens",
						};
					}
					options = [];
					for (const option of item.options) {
						if (!isSafeSshToken(option)) {
							return {
								ok: false,
								message: "ssh target options must contain only safe tokens without shell meta or whitespace",
							};
						}
						options.push(option);
					}
				}
				targets.push({
					alias: item.alias,
					host: item.host,
					...(item.user !== undefined ? { user: item.user as string } : {}),
					...(item.port !== undefined ? { port: item.port as number } : {}),
					...(item.description !== undefined ? { description: item.description as string } : {}),
					...(item.hostIdentity !== undefined ? { hostIdentity: item.hostIdentity as string } : {}),
					...(options !== undefined ? { options } : {}),
				});
			}
		}
		let readOnlyScripts: SshReadOnlyScriptConfig[] | undefined;
		if (raw.ssh.readOnlyScripts !== undefined) {
			if (!Array.isArray(raw.ssh.readOnlyScripts)) {
				return { ok: false, message: "connectors.ssh.readOnlyScripts must be an array" };
			}
			if (raw.ssh.readOnlyScripts.length > MAX_READONLY_SCRIPTS) {
				return {
					ok: false,
					message: `connectors.ssh.readOnlyScripts exceeds ${MAX_READONLY_SCRIPTS} entries`,
				};
			}
			readOnlyScripts = [];
			for (const item of raw.ssh.readOnlyScripts) {
				if (!isPlainObject(item)) {
					return { ok: false, message: "connectors.ssh.readOnlyScripts entries must be objects" };
				}
				const itemErr = checkKeys(
					item,
					new Set(["alias", "projectRoot", "scriptPath", "scriptSha256", "allowedArgs", "description"]),
					"connectors.ssh.readOnlyScripts[]",
				);
				if (itemErr) return { ok: false, message: itemErr };
				if (typeof item.alias !== "string" || !SSH_ALIAS_PATTERN.test(item.alias)) {
					return { ok: false, message: "ssh readOnlyScripts alias must be a safe identifier" };
				}
				const projectRootRaw = item.projectRoot ?? configProjectRoot;
				if (projectRootRaw === undefined) {
					return {
						ok: false,
						message: "ssh readOnlyScripts entry requires projectRoot (or config projectRoot)",
					};
				}
				if (
					typeof projectRootRaw !== "string" ||
					projectRootRaw.length === 0 ||
					!path.isAbsolute(projectRootRaw) ||
					hasControlCharacters(projectRootRaw)
				) {
					return {
						ok: false,
						message: "ssh readOnlyScripts projectRoot must be an absolute path without control characters",
					};
				}
				const scriptSha256 = normalizedSha256Digest(item.scriptSha256);
				if (scriptSha256 === null) {
					return {
						ok: false,
						message: "ssh readOnlyScripts scriptSha256 must be 64 lowercase hex (or sha256:<hex>)",
					};
				}
				if (!isSafeSshScriptPath(item.scriptPath)) {
					return {
						ok: false,
						message:
							"ssh readOnlyScripts scriptPath must be a safe relative or ~/ script path (no sensitive segments)",
					};
				}
				let allowedArgs: string[] | undefined;
				if (item.allowedArgs !== undefined) {
					if (!Array.isArray(item.allowedArgs) || item.allowedArgs.length > 32) {
						return {
							ok: false,
							message: "ssh readOnlyScripts allowedArgs must be a bounded array of safe args",
						};
					}
					allowedArgs = [];
					for (const arg of item.allowedArgs) {
						if (!isSafeSshToken(arg)) {
							return {
								ok: false,
								message: "ssh readOnlyScripts allowedArgs must contain only safe tokens without shell meta",
							};
						}
						allowedArgs.push(arg);
					}
				}
				if (item.description !== undefined) {
					if (
						typeof item.description !== "string" ||
						item.description.length > 200 ||
						hasControlCharacters(item.description)
					) {
						return {
							ok: false,
							message: "ssh readOnlyScripts description must be a bounded string without control characters",
						};
					}
				}
				readOnlyScripts.push({
					alias: item.alias,
					projectRoot: projectRootRaw,
					scriptPath: item.scriptPath,
					scriptSha256,
					...(allowedArgs !== undefined ? { allowedArgs } : {}),
					...(item.description !== undefined ? { description: item.description as string } : {}),
				});
			}
		}
		out.ssh = {
			enabled: raw.ssh.enabled,
			...(raw.ssh.isolatedConfigPath !== undefined ? { isolatedConfigPath: raw.ssh.isolatedConfigPath } : {}),
			...(raw.ssh.hostConfigured !== undefined ? { hostConfigured: raw.ssh.hostConfigured } : {}),
			...(targets !== undefined ? { targets } : {}),
			...(readOnlyScripts !== undefined ? { readOnlyScripts } : {}),
		};
	}

	for (const simple of ["git", "web", "subagents"] as const) {
		if (raw[simple] === undefined) continue;
		if (!isPlainObject(raw[simple])) return { ok: false, message: `connectors.${simple} must be an object` };
		const err = checkKeys(raw[simple], new Set(["enabled"]), `connectors.${simple}`);
		if (err) return { ok: false, message: err };
		if (typeof (raw[simple] as { enabled?: unknown }).enabled !== "boolean") {
			return {
				ok: false,
				message: `connectors.${simple}.enabled must be boolean`,
			};
		}
		out[simple] = { enabled: (raw[simple] as { enabled: boolean }).enabled };
	}

	if (raw.tex !== undefined) {
		if (!isPlainObject(raw.tex)) return { ok: false, message: "connectors.tex must be an object" };
		const err = checkKeys(raw.tex, new Set(["enabled", "tools"]), "connectors.tex");
		if (err) return { ok: false, message: err };
		if (typeof raw.tex.enabled !== "boolean") return { ok: false, message: "connectors.tex.enabled must be boolean" };
		let tools: string[] | undefined;
		if (raw.tex.tools !== undefined) {
			if (!Array.isArray(raw.tex.tools)) return { ok: false, message: "connectors.tex.tools must be an array" };
			if (raw.tex.tools.length > 16)
				return {
					ok: false,
					message: "connectors.tex.tools exceeds 16 entries",
				};
			tools = [];
			for (const tool of raw.tex.tools) {
				if (typeof tool !== "string" || !TEX_TOOL_WHITELIST.has(tool)) {
					return {
						ok: false,
						message: `connectors.tex.tools allows only whitelisted tools (got ${String(tool)})`,
					};
				}
				tools.push(tool);
			}
		}
		out.tex = {
			enabled: raw.tex.enabled,
			...(tools !== undefined ? { tools } : {}),
		};
	}

	return { ok: true, value: out as WorkflowConnectorsConfig };
}

export function validateWorkflowConfig(
	raw: unknown,
): { ok: true; config: WorkflowConfig } | { ok: false; message: string } {
	if (!isPlainObject(raw)) return { ok: false, message: "config must be a JSON object" };
	const version = raw.schemaVersion;
	if (version !== 2 && version !== 3) {
		return {
			ok: false,
			message: `config schemaVersion must be ${WORKFLOW_CONFIG_VERSION} (or legacy ${LEGACY_CONFIG_VERSION})`,
		};
	}
	const allowed =
		version === 2
			? new Set(["schemaVersion", "projectRoot", "computeDirs", "materialsRoot"])
			: new Set(["schemaVersion", "projectRoot", "computeDirs", "materialsRoot", "connectors"]);
	for (const key of Object.keys(raw)) {
		if (SECRET_KEY_PATTERN.test(key)) {
			return {
				ok: false,
				message: "config must not store credentials/secrets; credentials stay host-side",
			};
		}
		if (!allowed.has(key)) {
			return {
				ok: false,
				message: `unknown config field: ${key}`,
			};
		}
	}
	let projectRoot: string | undefined;
	if (raw.projectRoot !== undefined) {
		if (typeof raw.projectRoot !== "string" || raw.projectRoot.trim().length === 0) {
			return {
				ok: false,
				message: "config projectRoot must be a non-empty absolute path",
			};
		}
		if (!path.isAbsolute(raw.projectRoot)) {
			return {
				ok: false,
				message: "config projectRoot must be an absolute path",
			};
		}
		if (hasControlCharacters(raw.projectRoot)) {
			return {
				ok: false,
				message: "config projectRoot contains control characters",
			};
		}
		projectRoot = raw.projectRoot;
	}
	let computeDirs: WorkflowComputeDirConfig[] | undefined;
	if (raw.computeDirs !== undefined) {
		const validated = validateComputeDirs(raw.computeDirs);
		if (!validated.ok) return { ok: false, message: validated.message };
		computeDirs = validated.value;
	}
	let connectors: WorkflowConnectorsConfig | undefined;
	if (raw.connectors !== undefined) {
		const validated = validateConnectors(raw.connectors, projectRoot);
		if (!validated.ok) return { ok: false, message: validated.message };
		connectors = validated.value;
	}
	return {
		ok: true,
		config: {
			schemaVersion: version,
			...(projectRoot !== undefined ? { projectRoot } : {}),
			...(computeDirs !== undefined ? { computeDirs } : {}),
			...(connectors !== undefined ? { connectors } : {}),
		},
	};
}

function resolveConnectors(config: WorkflowConnectorsConfig | undefined): ResolvedConnectorsConfig {
	const disabled = { enabled: false } as const;
	return {
		overleaf: config?.overleaf ?? disabled,
		// Only an absent SSH section inherits terminal aliases. Never merge host
		// mode into an explicit policy, isolated file or static target list.
		ssh: config?.ssh ?? { enabled: true, hostConfigured: true },
		git: config?.git ?? disabled,
		tex: config?.tex ?? disabled,
		web: config?.web ?? disabled,
		subagents: config?.subagents ?? disabled,
	};
}

export function loadWorkflowConfig(agentDir: unknown, workspaceRoot: unknown, standalone = false): ConfigLoadResult {
	if (typeof agentDir !== "string" || agentDir.length === 0) {
		return {
			ok: false,
			code: "CONFIG_INVALID",
			message: "agent directory is unavailable",
		};
	}
	if (typeof workspaceRoot !== "string" || workspaceRoot.length === 0) {
		return {
			ok: false,
			code: "CONFIG_INVALID",
			message: "workspace directory is unavailable",
		};
	}
	const workspace = canonicalDirectory(workspaceRoot, "workspace");
	if (!workspace.ok) return { ok: false, code: "CONFIG_INVALID", message: workspace.message };
	const configFile = standalone ? "research.json" : WORKFLOW_CONFIG_FILE;
	const configPath = path.join(agentDir, configFile);
	if (standalone && !existsSync(configPath)) {
		const connectors = resolveConnectors({ tex: { enabled: true } });
		return {
			ok: true,
			configPath,
			value: {
				configFile,
				config: { schemaVersion: 3, projectRoot: workspace.canonical, connectors },
				agentDir: path.resolve(agentDir),
				workspaceRoot: workspace.canonical,
				projectRoot: workspace.canonical,
				computeDirs: [],
				connectors,
			},
		};
	}
	if (!existsSync(configPath)) {
		return {
			ok: false,
			code: "CONFIG_MISSING",
			message: `missing explicit config: ${WORKFLOW_CONFIG_FILE}`,
		};
	}
	try {
		const stat = lstatSync(configPath);
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) {
			return {
				ok: false,
				code: "CONFIG_INVALID",
				message: "configuration must be a single regular file up to 1 MiB",
			};
		}
	} catch {
		return {
			ok: false,
			code: "CONFIG_INVALID",
			message: "config file is not readable",
		};
	}
	let raw: unknown;
	try {
		const fd = openSync(configPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) throw new Error("invalid config file");
			raw = JSON.parse(readFileSync(fd, "utf8"));
		} finally {
			closeSync(fd);
		}
	} catch {
		return {
			ok: false,
			code: "CONFIG_INVALID",
			message: "config is not valid JSON",
		};
	}
	const validated = validateWorkflowConfig(raw);
	if (!validated.ok) return { ok: false, code: "CONFIG_INVALID", message: validated.message };
	let projectRoot: string | null = standalone ? workspace.canonical : null;
	if (standalone && (validated.config.projectRoot || validated.config.computeDirs))
		return {
			ok: false,
			code: "CONFIG_INVALID",
			message: "research.json accepts connectors only; workspace is the root",
		};
	if (validated.config.projectRoot !== undefined) {
		const project = canonicalDirectory(validated.config.projectRoot, "projectRoot");
		if (!project.ok)
			return {
				ok: false,
				code: "CONFIG_OUT_OF_BOUNDS",
				message: project.message,
			};
		if (!isWithinOrEqual(workspace.canonical, project.canonical)) {
			return {
				ok: false,
				code: "CONFIG_OUT_OF_BOUNDS",
				message: "projectRoot must stay inside the session workspace",
			};
		}
		projectRoot = project.canonical;
	}
	const computeDirs: ResolvedComputeDir[] = [];
	const seenPaths = new Set<string>();
	for (const entry of validated.config.computeDirs ?? []) {
		const resolved = canonicalDirectory(entry.path, `computeDirs.${entry.id}`);
		if (!resolved.ok)
			return {
				ok: false,
				code: "CONFIG_OUT_OF_BOUNDS",
				message: resolved.message,
			};
		if (seenPaths.has(resolved.canonical)) continue;
		seenPaths.add(resolved.canonical);
		computeDirs.push({ id: entry.id, path: resolved.canonical });
	}
	const connectorsConfig = validated.config.connectors;
	let sshIsolatedConfigPath: string | undefined;
	if (connectorsConfig?.ssh?.isolatedConfigPath !== undefined) {
		const rawPath = connectorsConfig.ssh.isolatedConfigPath;
		try {
			const st = lstatSync(rawPath);
			if (!st.isFile()) {
				return {
					ok: false,
					code: "CONFIG_OUT_OF_BOUNDS",
					message: "connectors.ssh.isolatedConfigPath must be a file",
				};
			}
			sshIsolatedConfigPath = realpathSync(rawPath);
		} catch {
			return {
				ok: false,
				code: "CONFIG_OUT_OF_BOUNDS",
				message: "connectors.ssh.isolatedConfigPath does not exist",
			};
		}
	}
	const sshConfig = connectorsConfig?.ssh;
	let resolvedReadOnlyScripts: SshReadOnlyScriptConfig[] | undefined;
	if (sshConfig?.readOnlyScripts !== undefined) {
		resolvedReadOnlyScripts = [];
		for (const entry of sshConfig.readOnlyScripts) {
			const resolvedRoot = canonicalDirectory(
				entry.projectRoot,
				`connectors.ssh.readOnlyScripts[${entry.alias}:${entry.scriptPath}].projectRoot`,
			);
			if (!resolvedRoot.ok) {
				return {
					ok: false,
					code: "CONFIG_OUT_OF_BOUNDS",
					message: resolvedRoot.message,
				};
			}
			resolvedReadOnlyScripts.push({ ...entry, projectRoot: resolvedRoot.canonical });
		}
	}
	const resolvedConnectors = resolveConnectors(
		connectorsConfig && sshConfig && (sshIsolatedConfigPath !== undefined || resolvedReadOnlyScripts !== undefined)
			? {
					...connectorsConfig,
					ssh: {
						...sshConfig,
						...(sshIsolatedConfigPath !== undefined ? { isolatedConfigPath: sshIsolatedConfigPath } : {}),
						...(resolvedReadOnlyScripts !== undefined ? { readOnlyScripts: resolvedReadOnlyScripts } : {}),
					},
				}
			: connectorsConfig,
	);
	return {
		ok: true,
		configPath,
		value: {
			configFile,
			config: {
				schemaVersion: validated.config.schemaVersion,
				...(projectRoot !== null ? { projectRoot } : {}),
				...(validated.config.computeDirs !== undefined ? { computeDirs: validated.config.computeDirs } : {}),
				...(validated.config.connectors !== undefined ? { connectors: resolvedConnectors } : {}),
			},
			agentDir: path.resolve(agentDir),
			workspaceRoot: workspace.canonical,
			projectRoot,
			computeDirs,
			connectors: resolvedConnectors,
		},
	};
}

export function resolveConfiguredComputeDir(
	config: ResolvedWorkflowConfig,
	computeDirId: unknown,
):
	| { readonly ok: true; readonly id: string; readonly path: string }
	| {
			readonly ok: false;
			readonly code: "PATH_DENIED" | "INVALID_INPUT";
			readonly message: string;
	  } {
	if (typeof computeDirId !== "string" || computeDirId.length === 0) {
		return {
			ok: false,
			code: "INVALID_INPUT",
			message: "computeDir id is required",
		};
	}
	if (computeDirId.includes("/") || computeDirId.includes("\\") || computeDirId.includes("..")) {
		return {
			ok: false,
			code: "PATH_DENIED",
			message: "computeDir must be a configured id, not a path",
		};
	}
	const found = config.computeDirs.find((item) => item.id === computeDirId);
	if (!found)
		return {
			ok: false,
			code: "PATH_DENIED",
			message: `computeDir id not authorized: ${computeDirId}`,
		};
	return { ok: true, id: found.id, path: found.path };
}
