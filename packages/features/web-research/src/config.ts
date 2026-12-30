// Web research configuration loader/validator (explicit agentDir/workspace only; default public, off is explicit offline).

import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { normalizeValidDomainList, validateWebConfigCore } from "./validation.ts";
import type { WebConfig, WebLimits, WebSearchProviderConfig } from "./web.ts";

export const CONFIG_FILE_NAME = "web-research.json";

export interface LoadedWebConfig {
	config: WebConfig;
	warnings: string[];
}

const ALLOWED_FILE_KEYS = new Set([
	"schemaVersion",
	"mode",
	"allowedDomains",
	"scope",
	"searchProvider",
	"paperDownloadEnabled",
	"stagingDir",
	"limits",
	"allowedPorts",
	"userAgent",
	"arxivBaseUrl",
	"crossrefBaseUrl",
]);

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function defaultStagingDir(agentDir: string, workspace?: string): string {
	return workspace ? path.join(workspace, ".tmp", "web-research") : path.join(agentDir, "web-staging");
}

function offConfig(agentDir: string, workspace?: string): WebConfig {
	return { policy: { mode: "off" }, stagingDir: defaultStagingDir(agentDir, workspace) };
}

function publicConfig(agentDir: string, workspace?: string): WebConfig {
	return { policy: { mode: "public" }, stagingDir: defaultStagingDir(agentDir, workspace) };
}

function isStrictChild(parent: string, child: string): boolean {
	return child !== parent && child.startsWith(parent + path.sep);
}

function ownsOrWithin(parent: string, child: string): boolean {
	return child === parent || isStrictChild(parent, child);
}

/** Verify every existing component from an allowed root down to stagingDir is a real directory (no symlink ancestors). */
function validateStagingAgainstRoot(
	resolvedStaging: string,
	resolvedRoot: string,
	rootLabel: string,
): string | undefined {
	const relative = path.relative(resolvedRoot, resolvedStaging);
	if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
		return `stagingDir must be a strict child of the ${rootLabel}`;
	}
	let realRoot: string;
	try {
		realRoot = realpathSync(resolvedRoot);
	} catch {
		return `${rootLabel} cannot be resolved`;
	}
	const parts = relative.split(path.sep);
	if (parts.length > 256) return "stagingDir ancestor chain is too deep";
	let current = resolvedRoot;
	for (let i = 0; i < parts.length; i += 1) {
		current = path.join(current, parts[i] ?? "");
		const leaf = i === parts.length - 1;
		let st: ReturnType<typeof lstatSync>;
		try {
			st = lstatSync(current);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			return "stagingDir cannot be validated";
		}
		if (st.isSymbolicLink()) return "stagingDir path must not contain symlink ancestors";
		if (!st.isDirectory()) {
			return leaf ? "stagingDir must be a real directory" : "stagingDir ancestor is not a directory";
		}
		let real: string;
		try {
			real = realpathSync(current);
		} catch {
			return "stagingDir cannot be validated";
		}
		if (!ownsOrWithin(realRoot, real)) return `stagingDir must stay inside the ${rootLabel}`;
	}
	return undefined;
}

function validateStagingDir(
	stagingDir: string,
	resolvedAgentDir: string,
	resolvedWorkspace?: string,
): string | undefined {
	if (stagingDir.trim().length === 0 || !path.isAbsolute(stagingDir)) {
		return "stagingDir must be an absolute path";
	}
	const resolvedStaging = path.resolve(stagingDir);
	const roots: Array<{ path: string; label: string }> = [];
	if (resolvedWorkspace && isStrictChild(resolvedWorkspace, resolvedStaging)) {
		roots.push({ path: resolvedWorkspace, label: "workspace" });
	}
	if (isStrictChild(resolvedAgentDir, resolvedStaging)) {
		roots.push({ path: resolvedAgentDir, label: "isolated agent directory" });
	}
	if (roots.length === 0) {
		return resolvedWorkspace
			? "stagingDir must be a strict child of the workspace or the isolated agent directory"
			: "stagingDir must be a strict child of the isolated agent directory";
	}
	let firstError: string | undefined;
	for (const root of roots) {
		const error = validateStagingAgainstRoot(resolvedStaging, root.path, root.label);
		if (error === undefined) return undefined;
		firstError ??= error;
	}
	return firstError;
}

/** Validate an already-parsed or programmatically supplied config against agentDir/workspace. */
export function validateWebConfig(config: WebConfig, agentDir: string, workspace?: string): string | undefined {
	if (typeof agentDir !== "string" || agentDir.trim().length === 0 || !path.isAbsolute(agentDir)) {
		return "web-research requires an explicit absolute agentDir";
	}
	if (
		workspace !== undefined &&
		(typeof workspace !== "string" || workspace.trim().length === 0 || !path.isAbsolute(workspace))
	) {
		return "web-research workspace must be an absolute path";
	}
	const coreError = validateWebConfigCore(config);
	if (coreError) return coreError;
	const resolvedAgentDir = path.resolve(agentDir);
	const resolvedWorkspace = workspace === undefined ? undefined : path.resolve(workspace);
	const effectiveStagingDir = config.stagingDir ?? defaultStagingDir(resolvedAgentDir, resolvedWorkspace);
	const stagingError = validateStagingDir(effectiveStagingDir, resolvedAgentDir, resolvedWorkspace);
	if (stagingError) return `web-research ${stagingError}`;
	return undefined;
}

/** Build an independent normalized snapshot so later host mutations cannot drift runtime config. */
export function cloneWebConfig(config: WebConfig, agentDir: string, workspace?: string): WebConfig {
	const resolvedAgentDir = path.resolve(agentDir);
	const resolvedWorkspace = workspace === undefined ? undefined : path.resolve(workspace);
	const policy = config.policy;
	if (!policy)
		return { policy: { mode: "public" }, stagingDir: defaultStagingDir(resolvedAgentDir, resolvedWorkspace) };
	const allowedDomains = normalizeValidDomainList(policy.allowedDomains);
	const searchProvider: WebSearchProviderConfig | undefined = config.searchProvider
		? { ...config.searchProvider }
		: undefined;
	return {
		policy: {
			mode: policy.mode,
			...(allowedDomains ? { allowedDomains: [...allowedDomains] } : {}),
			...(policy.scope ? { scope: policy.scope.trim() } : {}),
		},
		...(searchProvider ? { searchProvider } : {}),
		...(config.arxivBaseUrl ? { arxivBaseUrl: config.arxivBaseUrl } : {}),
		...(config.crossrefBaseUrl ? { crossrefBaseUrl: config.crossrefBaseUrl } : {}),
		stagingDir: path.resolve(config.stagingDir ?? defaultStagingDir(resolvedAgentDir, resolvedWorkspace)),
		...(config.limits ? { limits: { ...config.limits } } : {}),
		...(config.allowedPorts ? { allowedPorts: [...config.allowedPorts] } : {}),
		...(config.userAgent ? { userAgent: config.userAgent } : {}),
		...(config.paperDownloadEnabled !== undefined ? { paperDownloadEnabled: config.paperDownloadEnabled } : {}),
		...(config.now ? { now: config.now } : {}),
		...(config.approvalProvider ? { approvalProvider: config.approvalProvider } : {}),
		...(config.approvalBinding ? { approvalBinding: config.approvalBinding } : {}),
	};
}

/** Explicit path helper; never reads the real user home. */
export function getWebConfigPath(agentDir: string): string {
	return path.join(agentDir, CONFIG_FILE_NAME);
}

function parseFileConfig(
	raw: unknown,
	resolvedAgentDir: string,
	resolvedWorkspace?: string,
): { config?: WebConfig; error?: string } {
	if (!isRecord(raw)) return { error: `${CONFIG_FILE_NAME} must contain a JSON object; web tools disabled.` };
	for (const key of Object.keys(raw)) {
		if (!ALLOWED_FILE_KEYS.has(key)) {
			return { error: `Ignoring unknown ${CONFIG_FILE_NAME} key "${key}"; web tools disabled (fail-closed).` };
		}
	}
	if (raw.schemaVersion !== undefined && raw.schemaVersion !== 1) {
		return { error: `${CONFIG_FILE_NAME} schemaVersion must be 1; web tools disabled (fail-closed).` };
	}
	const mode = raw.mode ?? "public";
	if (mode !== "off" && mode !== "ask" && mode !== "public" && mode !== "enabled") {
		return { error: `${CONFIG_FILE_NAME} mode must be off|ask|public|enabled; web tools disabled (fail-closed).` };
	}
	const candidate = {
		policy: {
			mode,
			...(raw.allowedDomains !== undefined ? { allowedDomains: raw.allowedDomains as string[] } : {}),
			...(raw.scope !== undefined ? { scope: raw.scope as string } : {}),
		},
		...(raw.searchProvider !== undefined ? { searchProvider: raw.searchProvider as WebSearchProviderConfig } : {}),
		...(raw.paperDownloadEnabled !== undefined ? { paperDownloadEnabled: raw.paperDownloadEnabled as boolean } : {}),
		...(raw.stagingDir !== undefined ? { stagingDir: raw.stagingDir as string } : {}),
		...(raw.limits !== undefined ? { limits: raw.limits as Partial<WebLimits> } : {}),
		...(raw.allowedPorts !== undefined ? { allowedPorts: raw.allowedPorts as number[] } : {}),
		...(raw.userAgent !== undefined ? { userAgent: raw.userAgent as string } : {}),
		...(raw.arxivBaseUrl !== undefined ? { arxivBaseUrl: raw.arxivBaseUrl as string } : {}),
		...(raw.crossrefBaseUrl !== undefined ? { crossrefBaseUrl: raw.crossrefBaseUrl as string } : {}),
	} as unknown as WebConfig;
	const validationError = validateWebConfig(candidate, resolvedAgentDir, resolvedWorkspace);
	if (validationError) {
		return { error: `${CONFIG_FILE_NAME}: ${validationError}; web tools disabled (fail-closed).` };
	}
	return { config: cloneWebConfig(candidate, resolvedAgentDir, resolvedWorkspace) };
}

export function loadWebConfig(
	agentDir: string,
	filePath?: string,
	options: { workspace?: string } = {},
): LoadedWebConfig {
	if (typeof agentDir !== "string" || agentDir.trim().length === 0 || !path.isAbsolute(agentDir)) {
		return {
			config: { policy: { mode: "off" } },
			warnings: ["web-research requires an explicit absolute agentDir; web tools disabled (fail-closed)."],
		};
	}
	const resolvedAgentDir = path.resolve(agentDir);
	const resolvedWorkspace = options.workspace === undefined ? undefined : path.resolve(options.workspace);
	const configPath = filePath ?? getWebConfigPath(resolvedAgentDir);
	let text: string;
	try {
		text = readFileSync(configPath, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			const candidate = publicConfig(resolvedAgentDir, resolvedWorkspace);
			const validationError = validateWebConfig(candidate, resolvedAgentDir, resolvedWorkspace);
			if (validationError) {
				return {
					config: offConfig(resolvedAgentDir, resolvedWorkspace),
					warnings: [`${CONFIG_FILE_NAME} default staging rejected (fail-closed): ${validationError}`],
				};
			}
			return { config: cloneWebConfig(candidate, resolvedAgentDir, resolvedWorkspace), warnings: [] };
		}
		return {
			config: offConfig(resolvedAgentDir, resolvedWorkspace),
			warnings: [`Cannot read ${CONFIG_FILE_NAME}; web tools disabled (fail-closed).`],
		};
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return {
			config: offConfig(resolvedAgentDir, resolvedWorkspace),
			warnings: [`Cannot parse ${CONFIG_FILE_NAME}; web tools disabled (fail-closed).`],
		};
	}
	const parsed = parseFileConfig(raw, resolvedAgentDir, resolvedWorkspace);
	if (parsed.error || !parsed.config) {
		return {
			config: offConfig(resolvedAgentDir, resolvedWorkspace),
			warnings: [`${parsed.error ?? "invalid config"}; web tools disabled (fail-closed).`],
		};
	}
	return { config: parsed.config, warnings: [] };
}
