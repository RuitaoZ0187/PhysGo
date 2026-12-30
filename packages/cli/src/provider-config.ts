// Phase 3 1A: explicit real-provider model runtime resolution. Fail-closed:
// no implicit home/agent-dir fallback, no network catalog refresh, no faux fallback.

import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { attachRouter } from "./router.ts";

export interface ResolveProviderModelRuntimeOptions {
	readonly agentDir: string;
	readonly provider: string;
	readonly model: string;
}

export interface ResolvedProviderModelRuntime {
	readonly modelRuntime: ModelRuntime;
	readonly model: Model<Api>;
	readonly provider: string;
	readonly modelId: string;
}

export type AgentJsonFile = "auth.json" | "models.json" | "settings.json" | "research.json" | "workflow.json";

function requireNonEmptyString(value: unknown, name: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`provider-config: ${name} is required`);
	}
	return value.trim();
}

export function explicitAgentDirectory(value: unknown): string {
	const agentDir = requireNonEmptyString(value, "agentDir");
	if (!isAbsolute(agentDir)) throw new Error("provider-config: agentDir must be an absolute path");
	return resolve(agentDir);
}

export async function assertAgentDirectory(agentDir: string): Promise<void> {
	let info: Awaited<ReturnType<typeof lstat>>;
	try {
		info = await lstat(agentDir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			throw new Error(`provider-config: agentDir does not exist: ${agentDir}`);
		}
		throw new Error("provider-config: cannot access agentDir");
	}
	if (!info.isDirectory() || (await realpath(agentDir)) !== agentDir) {
		throw new Error("provider-config: agentDir must be a real directory without symbolic links");
	}
}

export function configurationObject(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export async function readAgentJson(
	agentDir: string,
	label: AgentJsonFile | "keybindings.json" | "open-tui.json",
	optional: true,
): Promise<Record<string, unknown> | undefined>;
export async function readAgentJson(agentDir: string, label: AgentJsonFile): Promise<Record<string, unknown>>;
export async function readAgentJson(
	agentDir: string,
	label: AgentJsonFile | "keybindings.json" | "open-tui.json",
	optional = false,
): Promise<Record<string, unknown> | undefined> {
	const path = join(agentDir, label);
	let raw: string;
	try {
		const before = await lstat(path);
		if (!before.isFile() || before.nlink !== 1) {
			throw new Error(`provider-config: ${label} must be a regular file without links`);
		}
		const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const info = await file.stat();
			if (!info.isFile() || info.nlink !== 1 || info.dev !== before.dev || info.ino !== before.ino) {
				throw new Error(`provider-config: ${label} must be a regular file without links`);
			}
			raw = await file.readFile("utf8");
		} finally {
			await file.close();
		}
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") {
			if (optional) return undefined;
			throw new Error(`provider-config: ${label} is missing: ${path}`);
		}
		if (code === "ELOOP") throw new Error(`provider-config: ${label} must be a regular file without links`);
		if (error instanceof Error && error.message.startsWith("provider-config:")) throw error;
		throw new Error(`provider-config: failed to read ${label}`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
	} catch {
		throw new Error(`provider-config: invalid JSON in ${label} (${path})`);
	}
	const record = configurationObject(parsed);
	if (!record) throw new Error(`provider-config: ${label} must contain a JSON object (${path})`);
	return record;
}

function assertProviderCredential(auth: Record<string, unknown>, provider: string, authPath: string): void {
	if (!Object.hasOwn(auth, provider)) {
		throw new Error(`provider-config: no configured auth for provider "${provider}" in ${authPath}`);
	}
	const rawCredential = auth[provider];
	if (typeof rawCredential !== "object" || rawCredential === null || Array.isArray(rawCredential)) {
		throw new Error(`provider-config: invalid auth.json credential for provider "${provider}" (${authPath})`);
	}
	const credential = rawCredential as Record<string, unknown>;
	if (credential.type === "api_key") {
		const hasKey = typeof credential.key === "string" && credential.key.trim().length > 0;
		const env = credential.env;
		const validEnv =
			env === undefined ||
			(typeof env === "object" &&
				env !== null &&
				!Array.isArray(env) &&
				Object.values(env).every((entry) => typeof entry === "string"));
		if (validEnv && (hasKey || (credential.key === undefined && env && Object.keys(env).length > 0))) return;
	} else if (credential.type === "oauth") {
		if (
			typeof credential.access === "string" &&
			typeof credential.refresh === "string" &&
			typeof credential.expires === "number" &&
			Number.isFinite(credential.expires)
		) {
			return;
		}
	}
	throw new Error(`provider-config: invalid auth.json credential for provider "${provider}" (${authPath})`);
}

export async function resolveProviderModelRuntime(
	options: ResolveProviderModelRuntimeOptions,
): Promise<ResolvedProviderModelRuntime> {
	if (typeof options !== "object" || options === null) {
		throw new Error("provider-config: options object is required");
	}
	const agentDir = explicitAgentDirectory(options.agentDir);
	const provider = requireNonEmptyString(options.provider, "provider");
	const modelId = requireNonEmptyString(options.model, "model");

	await assertAgentDirectory(agentDir);
	const authPath = join(agentDir, "auth.json");
	const modelsPath = join(agentDir, "models.json");
	const auth = await readAgentJson(agentDir, "auth.json");
	await readAgentJson(agentDir, "models.json");

	const modelRuntime = await ModelRuntime.create({
		packagedCatalog: true,
		authPath,
		modelsPath,
		allowModelNetwork: false,
	});
	const runtimeError = modelRuntime.getError();
	if (runtimeError !== undefined) {
		throw new Error("provider-config: invalid provider configuration in models.json");
	}
	if (provider === "llama.cpp") await attachRouter(modelRuntime, agentDir);
	if (modelRuntime.getProvider(provider) === undefined) {
		throw new Error(`provider-config: unknown provider "${provider}"`);
	}
	const model = modelRuntime.getModel(provider, modelId);
	if (model === undefined) {
		throw new Error(`provider-config: unknown model "${modelId}" for provider "${provider}"`);
	}
	assertProviderCredential(auth, provider, authPath);
	if (!modelRuntime.hasConfiguredAuth(provider)) {
		throw new Error(`provider-config: provider "${provider}" has no configured auth in ${authPath}`);
	}
	return { modelRuntime, model, provider, modelId };
}
