/**
 * Step 2d product configuration for compaction.
 *
 * Override-only global config at `<agentDir>/compaction.json` (read-only here;
 * this module never creates or writes files). Missing file means mode "auto".
 * Strict schema, fail-closed to "off" with warnings on any unreadable file,
 * invalid JSON, unknown key or invalid value. Nothing throws out of
 * loadCompactionConfig().
 *
 * `mode`:
 *  - "off": the product cancels manual, threshold and overflow compaction.
 *  - "manual": adapter enabled for handledReasons ["manual"] only.
 *  - "auto": adapter enabled for ["manual", "threshold", "overflow"] by default.
 *
 * Optional adapter fields are strictly typed/range-checked. They may be placed
 * at the root (flat) or inside a single `adapter` object; the canonical result
 * is always `config.adapter`. Supplying the same field in both places is
 * rejected as ambiguous (fail-closed off).
 */
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export const COMPACTION_CONFIG_FILE_NAME = "compaction.json";
export const COMPACTION_CONFIG_SCHEMA_VERSION = 1;
export const COMPACTION_MODES = Object.freeze(["off", "manual", "auto"]);
export const COMPACTION_HANDLED_REASONS = Object.freeze(["manual", "threshold", "overflow"]);

export const COMPACTION_ADAPTER_CONFIG_DEFAULTS = Object.freeze({
	includeThinking: true,
	allowSplitTurn: true,
	enableSegmented: false,
	maxRepairAttempts: 1,
	timeoutMs: 300_000,
	maxOutputTokens: 16_384,
	maxUserMaterialChars: 32_000,
	maxAssistantTextChars: 12_000,
	maxThinkingChars: 8_000,
	maxToolResultChars: 0,
	toolResultPruneThresholdChars: 8_192,
	toolResultHeadChars: 4_096,
	toolResultTailChars: 1_024,
	maxToolCallArgChars: 2_000,
	maxFocusChars: 2_000,
	minimumNetGainTokens: 1_000,
	estimationErrorTokens: 0,
	wrapperTokens: 0,
	fixedOverheadTokens: 0,
	duplicatedTailTokens: 0,
	pressureFraction: 0.8,
	toolReliefFraction: 0.65,
});

export const COMPACTION_CONFIG_DEFAULTS = Object.freeze({
	schemaVersion: COMPACTION_CONFIG_SCHEMA_VERSION,
	mode: "auto",
	handledReasons: COMPACTION_HANDLED_REASONS,
	adapter: COMPACTION_ADAPTER_CONFIG_DEFAULTS,
});

const OPTION_SPECS: Record<string, any> = Object.freeze({
	includeThinking: { kind: "boolean" },
	allowSplitTurn: { kind: "boolean" },
	enableSegmented: { kind: "boolean" },
	maxRepairAttempts: { kind: "integer", min: 0, max: 1 },
	timeoutMs: { kind: "integer", min: 100, max: 600_000 },
	maxOutputTokens: { kind: "integer", min: 64, max: 32_768 },
	maxUserMaterialChars: { kind: "integer", min: 0, max: 200_000 },
	maxAssistantTextChars: { kind: "integer", min: 0, max: 200_000 },
	maxThinkingChars: { kind: "integer", min: 0, max: 200_000 },
	maxToolResultChars: { kind: "integer", min: 0, max: 200_000 },
	toolResultPruneThresholdChars: { kind: "integer", min: 0, max: 200_000 },
	toolResultHeadChars: { kind: "integer", min: 0, max: 200_000 },
	toolResultTailChars: { kind: "integer", min: 0, max: 200_000 },
	maxToolCallArgChars: { kind: "integer", min: 0, max: 200_000 },
	maxFocusChars: { kind: "integer", min: 0, max: 50_000 },
	minimumNetGainTokens: { kind: "integer", min: 0, max: 1_000_000 },
	estimationErrorTokens: { kind: "integer", min: 0, max: 1_000_000 },
	wrapperTokens: { kind: "integer", min: 0, max: 1_000_000 },
	fixedOverheadTokens: { kind: "integer", min: 0, max: 1_000_000 },
	duplicatedTailTokens: { kind: "integer", min: 0, max: 1_000_000 },
	maxCalls: { kind: "integer", min: 1, max: 64 },
	maxMergeCalls: { kind: "integer", min: 0, max: 1 },
	maxCompressions: { kind: "integer", min: 0, max: 1_000 },
	compressionCount: { kind: "integer", min: 0, max: 100_000 },
	maxCostUnits: { kind: "number", min: 0, max: 1_000_000_000 },
	pressureFraction: { kind: "number", min: 0.5, max: 0.95 },
	toolReliefFraction: { kind: "number", min: 0.5, max: 0.95 },
	costPerCall: { kind: "number", min: 0, max: 1_000_000_000 },
	maxElapsedMs: { kind: "number", min: 1, max: 3_600_000 },
	latencyPerCallMs: { kind: "number", min: 1, max: 3_600_000 },
});

const OPTION_KEYS = Object.freeze(Object.keys(OPTION_SPECS));
const ROOT_KEYS = new Set(["schemaVersion", "mode", "adapter", ...OPTION_KEYS]);
const ADAPTER_KEYS = new Set(OPTION_KEYS);

function isPlainObject(value: any): value is Record<string, any> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeErrorCode(error: any): string | null {
	return error && typeof error === "object" && typeof error.code === "string" ? error.code : null;
}

function describeError(error: any): string {
	if (error instanceof Error) return error.message.slice(0, 160);
	return String(error ?? "unknown error").slice(0, 160);
}

function errorText(error: any): string {
	const code = safeErrorCode(error);
	if (code === "ENOENT") return "file not found";
	if (code === "EACCES" || code === "EPERM") return "permission denied";
	if (code === "EISDIR") return "path is a directory";
	return describeError(error);
}

function isExplicitPathString(value: any): value is string {
	return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

function resolveExplicitConfigPath(options: any): string {
	if (isExplicitPathString(options?.filePath)) return options.filePath;
	if (isExplicitPathString(options?.agentDir)) return join(options.agentDir, COMPACTION_CONFIG_FILE_NAME);
	throw new Error("agentDir or filePath must be an explicit non-empty path string");
}

export function getCompactionConfigPath(agentDir?: any): string {
	if (!isExplicitPathString(agentDir)) {
		throw new Error("agentDir must be an explicit non-empty path string");
	}
	return join(agentDir, COMPACTION_CONFIG_FILE_NAME);
}

export function getHandledReasonsForMode(mode: any): string[] {
	if (mode === "manual") return ["manual"];
	if (mode === "auto") return ["manual", "threshold", "overflow"];
	return [];
}

function offConfig(): any {
	return {
		schemaVersion: COMPACTION_CONFIG_SCHEMA_VERSION,
		mode: "off",
		handledReasons: [],
		adapter: { ...COMPACTION_ADAPTER_CONFIG_DEFAULTS },
	};
}

function failResult(filePath: any, warnings: any, exists = true): any {
	return {
		config: offConfig(),
		warnings: [...warnings],
		filePath,
		exists,
		missing: false,
		explicitAdapterFields: [],
	};
}

function validateOptionValue(key: any, value: any): string | null {
	const spec = OPTION_SPECS[key];
	if (!spec) return `unknown adapter field "${key}"`;
	if (spec.kind === "boolean") {
		return typeof value === "boolean" ? null : `${key} must be a boolean`;
	}
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return `${key} must be a finite ${spec.kind === "integer" ? "integer" : "number"}`;
	}
	if (spec.kind === "integer" && !Number.isInteger(value)) {
		return `${key} must be an integer`;
	}
	if (value < spec.min || value > spec.max) {
		return `${key} must be between ${spec.min} and ${spec.max}`;
	}
	return null;
}

function extractAdapterOverrides(raw: any, warnings: string[]): any {
	const overrides: Record<string, any> = {};
	const flatKeys: string[] = [];
	for (const key of OPTION_KEYS) {
		if (Object.hasOwn(raw, key)) flatKeys.push(key);
	}
	let nested: Record<string, any> = {};
	if (Object.hasOwn(raw, "adapter")) {
		if (!isPlainObject(raw.adapter)) {
			warnings.push(`${COMPACTION_CONFIG_FILE_NAME} adapter must be an object; compaction disabled (fail-closed).`);
			return { ok: false };
		}
		for (const key of Object.keys(raw.adapter)) {
			if (!ADAPTER_KEYS.has(key)) {
				warnings.push(
					`${COMPACTION_CONFIG_FILE_NAME} unknown adapter field "${key}"; compaction disabled (fail-closed).`,
				);
				return { ok: false };
			}
		}
		nested = raw.adapter;
	}
	for (const key of flatKeys) {
		if (Object.hasOwn(nested, key)) {
			warnings.push(
				`${COMPACTION_CONFIG_FILE_NAME} field "${key}" is ambiguous (present both at root and in adapter); compaction disabled (fail-closed).`,
			);
			return { ok: false };
		}
	}
	const combined: Record<string, any> = {};
	for (const key of flatKeys) combined[key] = raw[key];
	for (const key of Object.keys(nested)) combined[key] = nested[key];
	for (const key of Object.keys(combined)) {
		const error = validateOptionValue(key, combined[key]);
		if (error) {
			warnings.push(`${COMPACTION_CONFIG_FILE_NAME} ${error}; compaction disabled (fail-closed).`);
			return { ok: false };
		}
		overrides[key] = combined[key];
	}
	if (Object.hasOwn(overrides, "maxElapsedMs") && !Object.hasOwn(overrides, "latencyPerCallMs")) {
		warnings.push(
			`${COMPACTION_CONFIG_FILE_NAME} maxElapsedMs requires latencyPerCallMs; compaction disabled (fail-closed).`,
		);
		return { ok: false };
	}
	return { ok: true, overrides };
}

/**
 * Read and strictly validate `<agentDir>/compaction.json` (or an explicit
 * filePath/agentDir). Never creates/writes files. Missing file defaults to auto
 * with no warnings; invalid/unreadable input or a missing/invalid explicit
 * agentDir/filePath fails closed to off with warnings. Nothing throws.
 */
export function loadCompactionConfig(input: any = {}): any {
	const options = typeof input === "string" ? { filePath: input } : isPlainObject(input) ? input : {};
	let filePath: string;
	try {
		filePath = resolveExplicitConfigPath(options);
	} catch (error) {
		return {
			config: offConfig(),
			warnings: [
				`Cannot resolve compaction config path (${describeError(error)}); compaction disabled (fail-closed).`,
			],
			filePath: null,
			exists: false,
			missing: false,
			explicitAdapterFields: [],
		};
	}

	let text: string;
	try {
		text = readFileSync(filePath, "utf8");
	} catch (error) {
		if (safeErrorCode(error) === "ENOENT") {
			return {
				config: COMPACTION_CONFIG_DEFAULTS,
				warnings: [],
				filePath,
				exists: false,
				missing: true,
				explicitAdapterFields: [],
			};
		}
		return failResult(
			filePath,
			[`Cannot read ${COMPACTION_CONFIG_FILE_NAME} (${errorText(error)}); compaction disabled (fail-closed).`],
			true,
		);
	}

	let raw: any;
	try {
		raw = JSON.parse(text);
	} catch {
		return failResult(
			filePath,
			[`Cannot parse ${COMPACTION_CONFIG_FILE_NAME}; compaction disabled (fail-closed).`],
			true,
		);
	}
	if (!isPlainObject(raw)) {
		return failResult(
			filePath,
			[`${COMPACTION_CONFIG_FILE_NAME} must contain a JSON object; compaction disabled (fail-closed).`],
			true,
		);
	}
	for (const key of Object.keys(raw)) {
		if (!ROOT_KEYS.has(key)) {
			return failResult(
				filePath,
				[`Unknown ${COMPACTION_CONFIG_FILE_NAME} key "${key}"; compaction disabled (fail-closed).`],
				true,
			);
		}
	}
	if (raw.schemaVersion !== COMPACTION_CONFIG_SCHEMA_VERSION) {
		return failResult(
			filePath,
			[
				`${COMPACTION_CONFIG_FILE_NAME} schemaVersion must be ${COMPACTION_CONFIG_SCHEMA_VERSION}; compaction disabled (fail-closed).`,
			],
			true,
		);
	}
	const mode = Object.hasOwn(raw, "mode") ? raw.mode : COMPACTION_CONFIG_DEFAULTS.mode;
	if (typeof mode !== "string" || !COMPACTION_MODES.includes(mode)) {
		return failResult(
			filePath,
			[`${COMPACTION_CONFIG_FILE_NAME} mode must be off|manual|auto; compaction disabled (fail-closed).`],
			true,
		);
	}
	const warnings: string[] = [];
	const extracted = extractAdapterOverrides(raw, warnings);
	if (!extracted.ok) {
		return failResult(filePath, warnings, true);
	}
	const adapter = { ...COMPACTION_ADAPTER_CONFIG_DEFAULTS, ...extracted.overrides };
	return {
		config: {
			schemaVersion: COMPACTION_CONFIG_SCHEMA_VERSION,
			mode,
			handledReasons: getHandledReasonsForMode(mode),
			adapter,
		},
		warnings: [],
		filePath,
		exists: true,
		missing: false,
		explicitAdapterFields: Object.freeze(Object.keys(extracted.overrides)),
	};
}

function resolveConfigFilePathForWrite(opts: any): { ok: true; filePath: string } | { ok: false; message: string } {
	try {
		const filePath = resolveExplicitConfigPath(opts);
		return { ok: true, filePath };
	} catch (error) {
		return { ok: false, message: `Cannot resolve compaction config path (${describeError(error)}).` };
	}
}

function readRawSnapshot(
	filePath: string,
): { ok: true; exists: boolean; text: string | null } | { ok: false; message: string } {
	try {
		return { ok: true, exists: true, text: readFileSync(filePath, "utf8") };
	} catch (error) {
		if (safeErrorCode(error) === "ENOENT") return { ok: true, exists: false, text: null };
		return { ok: false, message: `Cannot read compaction.json (${errorText(error)}).` };
	}
}

/**
 * Read the raw config file state without validating or exposing it elsewhere.
 * Used by the command layer to detect external changes between preview/confirm
 * and the atomic write (not a strong compare-and-swap; see writeCompactionMode).
 */
export function readCompactionConfigRawSnapshot(input: any = {}) {
	const opts = typeof input === "string" ? { filePath: input } : isPlainObject(input) ? input : {};
	const resolved = resolveConfigFilePathForWrite(opts);
	if (!resolved.ok) return { ok: false, reason: "config-path-unavailable", message: resolved.message, filePath: null };
	const snapshot = readRawSnapshot(resolved.filePath);
	if (!snapshot.ok)
		return { ok: false, reason: "config-read-failed", message: snapshot.message, filePath: resolved.filePath };
	return { ok: true, filePath: resolved.filePath, exists: snapshot.exists, text: snapshot.text };
}

function snapshotsEqual(a: any, b: any): boolean {
	if (!a || !b || typeof a.exists !== "boolean" || typeof b.exists !== "boolean") return false;
	if (a.exists !== b.exists) return false;
	if (!a.exists) return true;
	return a.text === b.text;
}

function validateExpectedSnapshot(
	value: any,
): { ok: true; snapshot: { exists: boolean; text: string | null } } | { ok: false } {
	if (!isPlainObject(value) || typeof value.exists !== "boolean") return { ok: false };
	if (value.exists === false) {
		if (value.text !== null && value.text !== undefined) return { ok: false };
		return { ok: true, snapshot: { exists: false, text: null } };
	}
	if (typeof value.text !== "string") return { ok: false };
	return { ok: true, snapshot: { exists: true, text: value.text } };
}

/**
 * Atomically update only the `mode` field of `<agentDir>/compaction.json`.
 *
 * - Missing file: writes a minimal strict `{ "schemaVersion": 1, "mode": newMode }`
 *   file with mode 0600 (never creates parent directories).
 * - Existing valid file with the same effective mode: returns changed:false and
 *   does not rewrite/create/replace the file.
 * - Existing file: validated first with loadCompactionConfig(); any unreadable/
 *   invalid/unknown/ambiguous config is refused without overwriting. A valid file
 *   keeps all existing valid fields (including flat/nested adapter overrides) and
 *   only changes `mode`.
 * - Concurrency guard: reads the raw original file snapshot (or accepts
 *   expectedSnapshot captured before user confirmation) and re-reads it right
 *   before rename; if the file changed/appeared/disappeared in between it returns
 *   reason:"config-changed-during-write" and leaves the target untouched. This is
 *   an optimistic check with a small remaining window before rename, not a hard CAS.
 * - Atomicity: writes a sibling temp file via O_EXCL/0600 then renameSync()s it
 *   over the target; open-success/write-failure/rename-failure all clean up the
 *   owned temp file and report failure honestly. Only the compaction config path
 *   and its sibling temp file are touched. `fsOps` injection is test-only.
 */
export function writeCompactionMode(input: any = {}): any {
	const opts = isPlainObject(input) ? input : {};
	const mode = opts.mode;
	if (typeof mode !== "string" || !COMPACTION_MODES.includes(mode)) {
		return {
			ok: false,
			reason: "invalid-mode",
			message: "mode must be off|manual|auto.",
			filePath: null,
			warnings: [],
		};
	}
	const resolved = resolveConfigFilePathForWrite(opts);
	if (!resolved.ok) {
		return { ok: false, reason: "config-path-unavailable", message: resolved.message, filePath: null, warnings: [] };
	}
	const filePath = resolved.filePath;
	const injectedFs = isPlainObject(opts.fsOps) ? opts.fsOps : {};
	const io = {
		openSync,
		writeFileSync,
		closeSync,
		renameSync,
		unlinkSync,
		...injectedFs,
	};
	const currentAtStart = readRawSnapshot(filePath);
	if (!currentAtStart.ok) {
		return { ok: false, reason: "config-read-failed", message: currentAtStart.message, filePath, warnings: [] };
	}
	let expectedSnapshot: { exists: boolean; text: string | null };
	if (opts.expectedSnapshot !== undefined) {
		const validated = validateExpectedSnapshot(opts.expectedSnapshot);
		if (!validated.ok) {
			return {
				ok: false,
				reason: "invalid-expected-snapshot",
				message: "expectedSnapshot must be {exists:boolean,text:string|null}.",
				filePath,
				warnings: [],
			};
		}
		expectedSnapshot = validated.snapshot;
		if (!snapshotsEqual(expectedSnapshot, currentAtStart)) {
			return {
				ok: false,
				reason: "config-changed-during-write",
				message: "compaction.json changed after confirmation; refusing to overwrite. Nothing was written.",
				filePath,
				warnings: [],
			};
		}
	} else {
		expectedSnapshot = { exists: currentAtStart.exists, text: currentAtStart.text };
	}

	const loaded = loadCompactionConfig({ filePath });
	let next: any;
	if (loaded.missing) {
		next = { schemaVersion: COMPACTION_CONFIG_SCHEMA_VERSION, mode };
	} else {
		if (!loaded.exists || loaded.warnings.length > 0) {
			return {
				ok: false,
				reason: "invalid-existing-config",
				message:
					"Existing compaction.json is invalid or unreadable; refusing to overwrite. Fix or remove it first.",
				filePath,
				warnings: [...loaded.warnings],
			};
		}
		if (loaded.config.mode === mode) {
			return {
				ok: true,
				filePath,
				previousMode: loaded.config.mode,
				mode,
				changed: false,
				warnings: [],
			};
		}
		let raw: any;
		try {
			raw = JSON.parse(currentAtStart.text ?? "");
		} catch (error) {
			return {
				ok: false,
				reason: "invalid-existing-config",
				message: `Cannot re-read existing compaction.json (${errorText(error)}); refusing to overwrite.`,
				filePath,
				warnings: [],
			};
		}
		if (!isPlainObject(raw)) {
			return {
				ok: false,
				reason: "invalid-existing-config",
				message: "Existing compaction.json is not a JSON object; refusing to overwrite.",
				filePath,
				warnings: [],
			};
		}
		next = { ...raw, mode };
	}
	const directory = dirname(filePath);
	const tempPath = join(directory, `.${basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
	let fd: number | null = null;
	let tempCreated = false;
	let stage = "write";
	const cleanupTemp = () => {
		if (fd !== null) {
			try {
				io.closeSync(fd);
			} catch {
				// ignore close errors during cleanup
			}
			fd = null;
		}
		if (tempCreated) {
			try {
				io.unlinkSync(tempPath);
			} catch {
				// best-effort cleanup of our own temp file only
			}
			tempCreated = false;
		}
	};
	try {
		fd = io.openSync(tempPath, "wx", 0o600);
		tempCreated = true;
		io.writeFileSync(fd, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8" });
		io.closeSync(fd);
		fd = null;
		stage = "rename";
		const beforeRename = readRawSnapshot(filePath);
		if (!beforeRename.ok || !snapshotsEqual(expectedSnapshot, beforeRename)) {
			cleanupTemp();
			return {
				ok: false,
				reason: "config-changed-during-write",
				message: beforeRename.ok
					? "compaction.json changed while preparing the update; refusing to overwrite. Original file was not replaced."
					: `Cannot re-verify compaction.json before rename (${beforeRename.message}); refusing to overwrite. Original file was not replaced.`,
				filePath,
				warnings: [],
			};
		}
		io.renameSync(tempPath, filePath);
		tempCreated = false;
		return {
			ok: true,
			filePath,
			previousMode: loaded.config.mode,
			mode,
			changed: true,
			warnings: [],
		};
	} catch (error) {
		cleanupTemp();
		return {
			ok: false,
			reason: stage === "rename" ? "rename-failed" : "write-failed",
			message: `Cannot update compaction.json (${errorText(error)}); original file was not replaced.`,
			filePath,
			warnings: [],
		};
	}
}

/* Convert a validated config into options for handleWorkingCheckpointCompaction(). */
export function configToAdapterOptions(config: any, options: any = {}): any {
	const safe = config && typeof config === "object" ? config : offConfig();
	const mode = COMPACTION_MODES.includes(safe.mode) ? safe.mode : "off";
	const adapter = safe.adapter && typeof safe.adapter === "object" ? safe.adapter : COMPACTION_ADAPTER_CONFIG_DEFAULTS;
	const explicitFields = Array.isArray(options?.explicitAdapterFields) ? options.explicitAdapterFields : null;
	const explicitMaxOutputTokens =
		explicitFields !== null
			? explicitFields.includes("maxOutputTokens")
			: adapter.maxOutputTokens !== undefined &&
				adapter.maxOutputTokens !== COMPACTION_ADAPTER_CONFIG_DEFAULTS.maxOutputTokens;
	return {
		...adapter,
		enabled: mode !== "off",
		handledReasons: getHandledReasonsForMode(mode),
		maxOutputTokensExplicit: explicitMaxOutputTokens === true,
	};
}
