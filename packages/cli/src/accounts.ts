import { lstat, mkdir, mkdtemp, open, rename, rmdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	type Credential,
	type CredentialStore,
	InMemoryCredentialStore,
	InMemoryModelsStore,
	type Provider,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { getCompactionConfigPath, writeCompactionMode } from "@physgo/compaction";
import { mergePreferences, type Preferences } from "./managed-settings.ts";
import {
	type AgentJsonFile,
	assertAgentDirectory,
	configurationObject,
	explicitAgentDirectory,
	readAgentJson,
} from "./provider-config.ts";
import { attachRouter, endpoint, nativeRouter, resetRouter } from "./router.ts";

export interface AccountProvider {
	readonly id: string;
	readonly name: string;
	readonly builtIn: boolean;
	readonly authType: "api_key" | "oauth" | null;
	readonly supportsApiKey: boolean;
}

export interface AccountModel {
	readonly provider: string;
	readonly id: string;
	readonly name: string;
}

export interface ModelSelection {
	readonly provider: string;
	readonly model: string;
}

export type ModelScope = readonly string[] | null;

function scopedModelRef(ref: string): string {
	const separator = ref.indexOf("/");
	if (separator < 1) throw new Error("accounts: invalid scoped model reference");
	return `${providerId(ref.slice(0, separator))}/${modelId(ref.slice(separator + 1))}`;
}

export function isModelInScope(scope: ModelScope, provider: string, model: string): boolean {
	return scope === null || scope.includes(`${provider}/${model}`);
}

export interface CustomProviderAccount {
	readonly id: string;
	readonly name?: string;
	readonly baseUrl: string;
	readonly model: string;
	readonly key: string;
	readonly vision?: boolean;
}

export interface AccountStore {
	createAuthRuntime(): Promise<ModelRuntime>;
	listProviders(): Promise<readonly AccountProvider[]>;
	listModels(provider?: string): Promise<readonly AccountModel[]>;
	savePreferences(before: Preferences, after: Preferences): Promise<void>;
	getModelScope(): Promise<ModelScope>;
	setModelScope(scope: ModelScope): Promise<void>;
	getDefault(): Promise<ModelSelection | null>;
	setDefault(selection: ModelSelection): Promise<void>;
	saveApiKey(provider: string, key: string): Promise<void>;
	saveCustomProvider(input: CustomProviderAccount): Promise<void>;
	logout(provider: string): Promise<void>;
}

const CONFIG_LOCK_WAIT_MS = 2_000;
const STALE_LOCK_MS = 30_000;

function providerId(value: string): string {
	if (typeof value !== "string" || !/^[a-z0-9][a-z0-9._-]{0,95}$/.test(value.trim())) {
		throw new Error("accounts: invalid provider ID");
	}
	return value.trim();
}

function inputText(value: string, label: string): string {
	if (typeof value !== "string" || !value.trim() || /[\x00-\x1f\x7f-\x9f]/.test(value)) {
		throw new Error(`accounts: invalid ${label}`);
	}
	return value.trim();
}

function modelId(value: string): string {
	const model = inputText(value, "model ID");
	if (/\s/.test(model)) throw new Error("accounts: invalid model ID");
	return model;
}

/** Pi's auth store accepts reference syntax. Escape pasted text so it stays literal. */
function literalKey(value: string): string {
	const key = inputText(value, "API key").replaceAll("$", () => "$$");
	return key.startsWith("!") ? `$${key}` : key;
}

function storedCredential(record: Record<string, unknown>, provider: string): Credential | undefined {
	const entry = Object.hasOwn(record, provider) ? configurationObject(record[provider]) : undefined;
	if (entry?.type === "api_key") {
		const env = configurationObject(entry.env);
		const validEnv =
			entry.env === undefined || (env && Object.values(env).every((value) => typeof value === "string"));
		if (
			validEnv &&
			(entry.key === undefined || typeof entry.key === "string") &&
			(entry.key || (env && Object.keys(env).length))
		) {
			return entry as unknown as Credential;
		}
	}
	if (
		entry?.type === "oauth" &&
		typeof entry.access === "string" &&
		entry.access &&
		typeof entry.refresh === "string" &&
		entry.refresh &&
		typeof entry.expires === "number" &&
		Number.isFinite(entry.expires)
	) {
		return entry as unknown as Credential;
	}
	return undefined;
}

function authType(record: Record<string, unknown>, provider: string): AccountProvider["authType"] {
	return storedCredential(record, provider)?.type ?? null;
}

function canAddKey(provider: Provider): boolean {
	return typeof provider.auth.apiKey?.login === "function";
}

function displayName(value: string): string {
	return value.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}

async function offlineCatalog(modelsPath: string | null): Promise<ModelRuntime> {
	const runtime = await ModelRuntime.create({
		packagedCatalog: true,
		credentials: new InMemoryCredentialStore(),
		modelsStore: new InMemoryModelsStore(),
		modelsPath,
		refreshOnCreate: false,
		allowModelNetwork: false,
	});
	if (runtime.getError() !== undefined) throw new Error("accounts: invalid provider configuration in models.json");
	return runtime;
}

function checkKeyRoute(effective: ModelRuntime, packaged: ModelRuntime, id: string): void {
	const models = effective.getModels(id);
	if (packaged.getProvider(id)) {
		const trusted = new Set(packaged.getModels(id).map((model) => model.baseUrl));
		if (models.some((model) => !trusted.has(model.baseUrl))) {
			throw new Error("accounts: a built-in provider's model has a custom endpoint; use a separate provider ID");
		}
		return;
	}
	const urls = new Set(models.map((model) => endpoint(model.baseUrl)));
	if (urls.size !== 1) throw new Error("accounts: a custom provider account must use one HTTPS or loopback endpoint");
}

let builtinCatalog: Promise<ModelRuntime> | undefined;
function builtins(): Promise<ModelRuntime> {
	builtinCatalog ??= offlineCatalog(null);
	return builtinCatalog;
}

async function ensureAccountDirectory(dir: string): Promise<void> {
	let parent = dir;
	while (true) {
		try {
			await lstat(parent);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			const above = dirname(parent);
			if (above === parent) throw error;
			parent = above;
		}
	}
	await assertAgentDirectory(parent);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await assertAgentDirectory(dir);
}

export async function writeJson(dir: string, label: AgentJsonFile, value: Record<string, unknown>): Promise<void> {
	// Stage beneath the existing Secret directory so managed read and Bash
	// apply the same content protection during replacement as after publication.
	const secretDirectory = join(dir, "sessions");
	await ensureAccountDirectory(secretDirectory);
	const stage = await mkdtemp(join(secretDirectory, ".accounts-write-"));
	const temporary = join(stage, label);
	try {
		const file = await open(temporary, "wx", 0o600);
		try {
			await file.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
			await file.sync();
		} finally {
			await file.close();
		}
		await rename(temporary, join(dir, label));
	} finally {
		await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		});
		await rmdir(stage);
	}
}

async function lockConfiguration(dir: string): Promise<() => Promise<void>> {
	// Match Pi's lock so another process cannot update auth.json in the middle of an account change.
	const lock = join(dir, "auth.json.lock");
	const deadline = Date.now() + CONFIG_LOCK_WAIT_MS;
	while (true) {
		try {
			await mkdir(lock, { mode: 0o700 });
			const owner = await lstat(lock);
			return async () => {
				const current = await lstat(lock);
				if (owner.dev !== current.dev || owner.ino !== current.ino)
					throw new Error("accounts: configuration lock changed");
				await rmdir(lock);
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		const current = await lstat(lock).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
			return undefined;
		});
		if (current && !current.isDirectory()) throw new Error("accounts: invalid credential lock");
		if (current && Date.now() - current.mtimeMs > STALE_LOCK_MS) {
			await rmdir(lock).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error;
			});
			continue;
		}
		if (Date.now() >= deadline) throw new Error("accounts: configuration is busy, retry the operation");
		await delay(20);
	}
}

export function createAccountStore(agentDir: string): AccountStore {
	const dir = explicitAgentDirectory(agentDir);

	async function load(label: AgentJsonFile): Promise<Record<string, unknown> | undefined> {
		try {
			await lstat(dir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
		await assertAgentDirectory(dir);
		return readAgentJson(dir, label, true);
	}

	async function update(mutate: () => Promise<void>): Promise<void> {
		await ensureAccountDirectory(dir);
		const release = await lockConfiguration(dir);
		try {
			await mutate();
		} finally {
			await release();
		}
	}

	async function catalog(models: Record<string, unknown> | undefined): Promise<ModelRuntime> {
		if (!models) return builtins();
		const runtime = await offlineCatalog(join(dir, "models.json"));
		await attachRouter(runtime, dir);
		return runtime;
	}

	async function removeCredential(id: string, signal?: AbortSignal): Promise<void> {
		await update(async () => {
			const [auth, settings] = await Promise.all([load("auth.json"), load("settings.json")]);
			signal?.throwIfAborted();
			if (auth && Object.hasOwn(auth, id)) {
				delete auth[id];
				if (id === "llama.cpp") resetRouter(dir);
				await writeJson(dir, "auth.json", auth);
			}
			if (settings?.defaultProvider === id) {
				delete settings.defaultProvider;
				delete settings.defaultModel;
				await writeJson(dir, "settings.json", settings);
			}
		});
	}

	return {
		async createAuthRuntime() {
			await load("models.json");
			let runtime: ModelRuntime;
			const credentials: CredentialStore = {
				async read(id, options) {
					options?.signal?.throwIfAborted();
					return storedCredential((await load("auth.json")) ?? {}, id);
				},
				async list(options) {
					options?.signal?.throwIfAborted();
					const record = (await load("auth.json")) ?? {};
					return Object.keys(record).flatMap((providerId) => {
						const type = authType(record, providerId);
						return type ? [{ providerId, type }] : [];
					});
				},
				async modify(id, replace, options) {
					providerId(id);
					let result: Credential | undefined;
					await update(async () => {
						options?.signal?.throwIfAborted();
						const auth = (await load("auth.json")) ?? {};
						const current = storedCredential(auth, id);
						const next = await replace(current);
						options?.signal?.throwIfAborted();
						result = next ?? current;
						if (!next) return;

						const models = await load("models.json");
						if (next.type === "api_key") {
							if (id === "llama.cpp" && nativeRouter(runtime)) {
								endpoint(next.env?.LLAMA_BASE_URL ?? "");
								resetRouter(dir);
							} else checkKeyRoute(runtime, await builtins(), id);
						}
						if (!models) await writeJson(dir, "models.json", { providers: {} });
						const stored = next.type === "api_key" && next.key ? { ...next, key: literalKey(next.key) } : next;
						await writeJson(dir, "auth.json", { ...auth, [id]: stored });
					});
					return result;
				},
				delete(id, options) {
					return removeCredential(providerId(id), options?.signal);
				},
			};
			runtime = await ModelRuntime.create({
				packagedCatalog: true,
				credentials,
				modelsStore: new InMemoryModelsStore(),
				modelsPath: join(dir, "models.json"),
				allowModelNetwork: false,
			});
			if (runtime.getError() !== undefined)
				throw new Error("accounts: invalid provider configuration in models.json");
			await attachRouter(runtime, dir);
			return runtime;
		},
		async listProviders() {
			const [auth, models, defaults] = await Promise.all([load("auth.json"), load("models.json"), builtins()]);
			const runtime = await catalog(models);
			return runtime.getProviders().map((provider) => ({
				id: provider.id,
				name: displayName(provider.name),
				builtIn: defaults.getProvider(provider.id) !== undefined,
				authType: authType(auth ?? {}, provider.id),
				supportsApiKey: canAddKey(provider),
			}));
		},
		async listModels(provider) {
			const runtime = await catalog(await load("models.json"));
			return runtime
				.getModels(provider)
				.map(({ provider, id, name }) => ({ provider, id, name: displayName(name) }));
		},
		async savePreferences(before, after) {
			if (!mergePreferences({}, before, after)) return;
			await update(async () => {
				const settings = (await load("settings.json")) ?? {};
				// The native toggle selects auto/manual in the same profile used by
				// /compaction and workers. Never reinterpret an unchanged "off".
				const enabled = after.compaction?.enabled;
				if (typeof enabled === "boolean" && enabled !== before.compaction?.enabled) {
					const filePath = getCompactionConfigPath(dir);
					const file = await lstat(filePath).catch((error: NodeJS.ErrnoException) => {
						if (error.code !== "ENOENT") throw error;
					});
					if (file && (!file.isFile() || file.nlink !== 1)) throw Error("Unsafe compaction config file.");
					const saved = writeCompactionMode({ filePath, mode: enabled ? "auto" : "manual" });
					if (!saved.ok) throw Error(saved.message);
				}
				if (mergePreferences(settings, before, after)) await writeJson(dir, "settings.json", settings);
			});
		},
		async getModelScope() {
			const scope = (await load("settings.json"))?.enabledModels;
			if (scope === undefined) return null;
			if (!Array.isArray(scope) || scope.some((entry) => typeof entry !== "string"))
				throw new Error("accounts: invalid model scope in settings.json");
			return scope;
		},
		async setModelScope(scope) {
			const enabled = scope === null ? null : [...new Set(scope.map(scopedModelRef))];
			await update(async () => {
				const settings = (await load("settings.json")) ?? {};
				if (enabled === null) delete settings.enabledModels;
				else settings.enabledModels = enabled;
				await writeJson(dir, "settings.json", settings);
			});
		},
		async getDefault() {
			const [settings, auth] = await Promise.all([load("settings.json"), load("auth.json")]);
			const provider = settings?.defaultProvider;
			const model = settings?.defaultModel;
			if (typeof provider !== "string" || typeof model !== "string" || !authType(auth ?? {}, provider)) return null;
			return { provider, model };
		},
		async setDefault(selection) {
			const provider = providerId(selection.provider);
			const model = modelId(selection.model);
			await update(async () => {
				const [auth, models, settings] = await Promise.all([
					load("auth.json"),
					load("models.json"),
					load("settings.json"),
				]);
				if (!authType(auth ?? {}, provider))
					throw new Error("accounts: sign in to this provider before selecting a default model");
				const runtime = await catalog(models);
				if (!runtime.getModel(provider, model)) throw new Error("accounts: unknown model for this provider");
				if (!models) await writeJson(dir, "models.json", { providers: {} });
				await writeJson(dir, "settings.json", { ...settings, defaultProvider: provider, defaultModel: model });
			});
		},
		async saveApiKey(provider, key) {
			const id = providerId(provider);
			const storedKey = literalKey(key);
			await update(async () => {
				const [auth, models] = await Promise.all([load("auth.json"), load("models.json")]);
				const runtime = await catalog(models);
				const entry = runtime.getProvider(id);
				if (!entry || (id === "llama.cpp" && nativeRouter(runtime)) || !canAddKey(entry))
					throw new Error("accounts: this provider has no supported API-key sign-in");
				checkKeyRoute(runtime, await builtins(), id);
				if (!models) await writeJson(dir, "models.json", { providers: {} });
				await writeJson(dir, "auth.json", { ...auth, [id]: { type: "api_key", key: storedKey } });
			});
		},
		async saveCustomProvider(input) {
			const id = providerId(input.id);
			const name = input.name === undefined ? undefined : inputText(input.name, "provider name");
			const baseUrl = endpoint(input.baseUrl);
			const model = modelId(input.model);
			const key = literalKey(input.key);
			if ((await builtins()).getProvider(id))
				throw new Error("accounts: custom provider cannot override a built-in provider");
			await update(async () => {
				const [auth, models] = await Promise.all([load("auth.json"), load("models.json")]);
				const runtime = await catalog(models);
				const providers = configurationObject(models?.providers) ?? {};
				const existing = Object.hasOwn(providers, id) ? configurationObject(providers[id]) : undefined;
				if (
					existing &&
					(existing.api !== "openai-completions" ||
						typeof existing.baseUrl !== "string" ||
						endpoint(existing.baseUrl) !== baseUrl)
				) {
					throw new Error("accounts: provider ID is bound to another endpoint or API; use a new provider ID");
				}
				if (existing && runtime.getModels(id).some((item) => endpoint(item.baseUrl) !== baseUrl)) {
					throw new Error("accounts: a custom provider account must use the configured base URL for all models");
				}
				const definitions: unknown[] = Array.isArray(existing?.models) ? [...existing.models] : [];
				let definition = definitions.map(configurationObject).find((entry) => entry?.id === model);
				if (!definition) {
					definition = { id: model, name: model };
					definitions.push(definition);
				}
				if (input.vision === true) {
					const modalities = Array.isArray(definition.input) ? definition.input : ["text"];
					if (!modalities.includes("image")) definition.input = [...modalities, "image"];
				}
				await writeJson(dir, "models.json", {
					...models,
					providers: {
						...providers,
						[id]: {
							...existing,
							name: name ?? existing?.name ?? id,
							baseUrl,
							api: "openai-completions",
							models: definitions,
						},
					},
				});
				await writeJson(dir, "auth.json", { ...auth, [id]: { type: "api_key", key } });
			});
		},
		logout(provider) {
			return removeCredential(providerId(provider));
		},
	};
}
