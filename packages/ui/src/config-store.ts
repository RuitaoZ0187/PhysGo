/**
 * physgo-ui config persistence adapter (`<agentDir>/physgo-ui.json`).
 *
 * Thin filesystem layer over `./config.ts`: strict validation before writing,
 * atomic same-directory temp-file + rename writes, mode 0600, and no silent
 * overwrite of corrupt files by load/update paths (update requires
 * forceOverwriteCorrupt; direct savePhysgoUiConfig is an explicit overwrite).
 * Shared library module (not a Pi extension).
 */
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	createDefaultPhysgoUiConfig,
	type PhysgoUiConfig,
	parsePhysgoUiConfig,
	serializePhysgoUiConfig,
} from "./config.ts";

export interface PhysgoUiConfigFs {
	readFile(filePath: string, encoding: "utf8"): Promise<string>;
	writeFile(filePath: string, data: string, options: { encoding: "utf8"; mode: number }): Promise<void>;
	mkdir(dirPath: string, options: { recursive: true }): Promise<unknown>;
	rename(oldPath: string, newPath: string): Promise<void>;
	unlink(filePath: string): Promise<void>;
}

const defaultFs: PhysgoUiConfigFs = {
	readFile: (filePath, encoding) => readFile(filePath, encoding),
	writeFile: (filePath, data, options) => writeFile(filePath, data, options),
	mkdir: (dirPath, options) => mkdir(dirPath, options),
	rename: (oldPath, newPath) => rename(oldPath, newPath),
	unlink: (filePath) => unlink(filePath),
};

export interface PhysgoUiConfigOptions {
	readonly fs?: Partial<PhysgoUiConfigFs>;
}

export interface LoadPhysgoUiConfigOptions extends PhysgoUiConfigOptions {}

export interface LoadPhysgoUiConfigResult {
	readonly config: PhysgoUiConfig;
	readonly errors: readonly string[];
	readonly recovered: boolean;
	readonly exists: boolean;
	readonly path: string;
}

export interface SavePhysgoUiConfigOptions extends PhysgoUiConfigOptions {}

export interface SavePhysgoUiConfigResult {
	readonly path: string;
	readonly config: PhysgoUiConfig;
}

export interface UpdatePhysgoUiConfigOptions extends SavePhysgoUiConfigOptions {
	/** Allow updating a file whose loaded content was corrupt/recovered. Default false. */
	readonly forceOverwriteCorrupt?: boolean;
}

export type PhysgoUiConfigUpdater = (current: PhysgoUiConfig) => PhysgoUiConfig;

function resolveFs(options?: PhysgoUiConfigOptions): PhysgoUiConfigFs {
	return {
		readFile: options?.fs?.readFile ?? defaultFs.readFile,
		writeFile: options?.fs?.writeFile ?? defaultFs.writeFile,
		mkdir: options?.fs?.mkdir ?? defaultFs.mkdir,
		rename: options?.fs?.rename ?? defaultFs.rename,
		unlink: options?.fs?.unlink ?? defaultFs.unlink,
	};
}

function errorCode(error: unknown): string | undefined {
	if (typeof error === "object" && error !== null && "code" in error) {
		const code = (error as { code?: unknown }).code;
		return typeof code === "string" ? code : undefined;
	}
	return undefined;
}

export function physgoUiConfigPath(agentDir: string): string {
	if (typeof agentDir !== "string" || agentDir.length === 0) {
		throw new TypeError("agentDir must be a non-empty string");
	}
	return join(agentDir, "physgo-ui.json");
}

/**
 * Load the config for `agentDir`.
 * - Missing file (ENOENT): default config, no errors, `exists: false`.
 * - Invalid JSON / invalid fields: sanitized config (defaults for bad fields)
 *   plus explicit diagnostics, `recovered: true`, `exists: true`. The original
 *   file is never modified by load.
 * - Other filesystem errors are rethrown.
 */
export async function loadPhysgoUiConfig(
	agentDir: string,
	options: LoadPhysgoUiConfigOptions = {},
): Promise<LoadPhysgoUiConfigResult> {
	const filePath = physgoUiConfigPath(agentDir);
	const fs = resolveFs(options);

	let text: string;
	try {
		text = await fs.readFile(filePath, "utf8");
	} catch (error) {
		if (errorCode(error) === "ENOENT") {
			return {
				config: createDefaultPhysgoUiConfig(),
				errors: [],
				recovered: false,
				exists: false,
				path: filePath,
			};
		}
		throw error;
	}

	let raw: unknown;
	try {
		const jsonText = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
		raw = JSON.parse(jsonText);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			config: createDefaultPhysgoUiConfig(),
			errors: [`invalid JSON in ${filePath}: ${message}`],
			recovered: true,
			exists: true,
			path: filePath,
		};
	}

	const parsed = parsePhysgoUiConfig(raw);
	if (parsed.errors.length > 0) {
		return {
			config: parsed.config,
			errors: parsed.errors.map((message) => `${filePath}: ${message}`),
			recovered: true,
			exists: true,
			path: filePath,
		};
	}

	return {
		config: parsed.config,
		errors: [],
		recovered: false,
		exists: true,
		path: filePath,
	};
}

/**
 * Validate and atomically persist a config (mode 0600, UTF-8).
 * Validation happens before any filesystem operation; invalid values throw
 * without touching the target file.
 */
export async function savePhysgoUiConfig(
	agentDir: string,
	config: PhysgoUiConfig,
	options: SavePhysgoUiConfigOptions = {},
): Promise<SavePhysgoUiConfigResult> {
	const filePath = physgoUiConfigPath(agentDir);
	const serialized = serializePhysgoUiConfig(config);
	const canonical = parsePhysgoUiConfig(config).config;
	const fs = resolveFs(options);
	const dir = dirname(filePath);

	await fs.mkdir(dir, { recursive: true });

	const tempName = `.physgo-ui.json.${process.pid}.${Date.now().toString(36)}.${randomBytes(6).toString("hex")}.tmp`;
	const tempPath = join(dir, tempName);
	try {
		await fs.writeFile(tempPath, serialized, { encoding: "utf8", mode: 0o600 });
		await fs.rename(tempPath, filePath);
	} catch (error) {
		try {
			await fs.unlink(tempPath);
		} catch {
			// Best-effort cleanup; preserve the original failure.
		}
		throw error;
	}

	return { path: filePath, config: canonical };
}

/**
 * Read-modify-validate-write helper. Refuses to overwrite a file whose load
 * produced diagnostics unless `forceOverwriteCorrupt: true` is passed.
 */
export async function updatePhysgoUiConfig(
	agentDir: string,
	updater: PhysgoUiConfigUpdater,
	options: UpdatePhysgoUiConfigOptions = {},
): Promise<SavePhysgoUiConfigResult> {
	if (typeof updater !== "function") {
		throw new TypeError("updater must be a function");
	}
	const loaded = await loadPhysgoUiConfig(agentDir, { fs: options.fs });
	if (loaded.recovered && options.forceOverwriteCorrupt !== true) {
		throw new Error(
			`refusing to overwrite invalid physgo-ui config at ${loaded.path}: ${loaded.errors.join("; ")} ` +
				`(pass forceOverwriteCorrupt: true to overwrite)`,
		);
	}
	const updated = updater(loaded.config);
	const parsed = parsePhysgoUiConfig(updated);
	if (parsed.errors.length > 0) {
		throw new Error(`updatePhysgoUiConfig produced an invalid config: ${parsed.errors.join("; ")}`);
	}
	return savePhysgoUiConfig(agentDir, parsed.config, { fs: options.fs });
}

export type { PhysgoUiConfig } from "./config.ts";
