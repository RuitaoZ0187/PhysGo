/**
 * Strict configuration for the subagents plugin.
 *
 * Config lives only at `<agentDir>/subagents.json`. Missing file → defaults;
 * invalid file (unknown keys, bad types/ranges, broken codex range) is an
 * error and callers must fail closed rather than silently falling back.
 * Writes are atomic (temp file + rename, mode 0600).
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export const SUBAGENTS_CONFIG_FILENAME = "subagents.json";

export type ThinkingLevel = "off" | "low" | "medium" | "high" | "xhigh" | "max";
export type CodexEffort = "low" | "medium" | "high" | "xhigh" | "max";
export type FixedRoleName = "worker" | "thinker" | "reviewer" | "discuss";

export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "low", "medium", "high", "xhigh", "max"];
export const CODEX_EFFORTS: readonly CodexEffort[] = ["low", "medium", "high", "xhigh", "max"];
const RESERVED_CONFIG_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface RoleRouteConfig {
	provider: string;
	model: string;
	thinking: ThinkingLevel;
}

export interface CodexConfig {
	provider: "openai";
	defaultModel: string;
	defaultThinking: CodexEffort;
	allowed: Record<string, CodexEffort[]>;
	maxContextTokens: number;
}

export interface SubagentsConfig {
	schemaVersion: 1;
	roles: {
		worker: RoleRouteConfig;
		thinker: RoleRouteConfig;
		reviewer: RoleRouteConfig;
		discuss: RoleRouteConfig;
		codex: CodexConfig;
	};
	limits: {
		maxRunning: number;
		idleSuspendMinutes: number;
	};
	context: {
		warnPercent: number;
		warnBasis: "usable" | "window";
		reserveTokens: number;
		warnTokens: number | null;
	};
	keybindings: {
		discussInterrupt: string;
		discussInject: string;
		discussContext: string;
	};
	discuss: {
		toolMode: "full";
		defaultContext: "fork" | "clean";
	};
	ui: {
		contextDockHeight: number;
		discussSplitRatio: number;
	};
}

export interface ConfigLoadResult {
	config?: SubagentsConfig;
	error?: string;
	path: string;
}

export interface ConfigSaveResult {
	ok: boolean;
	error?: string;
	path: string;
}

export function defaultConfig(): SubagentsConfig {
	return {
		schemaVersion: 1,
		roles: {
			worker: { provider: "opencode-go", model: "deepseek-v4.1-flash", thinking: "high" },
			thinker: { provider: "opencode-go", model: "deepseek-v4.1-flash", thinking: "max" },
			reviewer: { provider: "opencode-go", model: "deepseek-v4.1-flash", thinking: "max" },
			discuss: { provider: "opencode-go", model: "deepseek-v4.1-flash", thinking: "high" },
			codex: {
				provider: "openai",
				defaultModel: "gpt-6.3-astra",
				defaultThinking: "high",
				allowed: {
					"gpt-6.2-sol": ["low", "medium", "high", "xhigh", "max"],
					"gpt-6.3-astra": ["low", "medium", "high", "xhigh", "max"],
				},
				maxContextTokens: 8000,
			},
		},
		limits: { maxRunning: 6, idleSuspendMinutes: 15 },
		context: {
			warnPercent: 65,
			warnBasis: "window",
			reserveTokens: 16384,
			warnTokens: null,
		},
		keybindings: { discussInterrupt: "alt+x", discussInject: "alt+s", discussContext: "alt+c" },
		discuss: { toolMode: "full", defaultContext: "clean" },
		ui: { contextDockHeight: 10, discussSplitRatio: 0.3 },
	};
}

export function configPathFor(agentDir: string): string {
	return path.join(agentDir, SUBAGENTS_CONFIG_FILENAME);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkKeys(obj: Record<string, unknown>, allowed: readonly string[], where: string): string | null {
	for (const key of Object.keys(obj)) {
		if (!allowed.includes(key)) return `${where}: unknown key "${key}"`;
	}
	return null;
}

function isNonEmptyString(v: unknown): v is string {
	return typeof v === "string" && v.trim().length > 0;
}

const KEY_BINDING_RE =
	/^(?:(?:ctrl|shift|alt|super)\+){0,4}(?:[a-z0-9]|escape|esc|enter|return|tab|space|backspace|delete|insert|home|end|pageup|pageUp|pagedown|pageDown|up|down|left|right|f[1-9]|f1[0-2])$/;

/** Validate the simple key-id syntax persisted in subagents.json. */
export function isValidKeybindingString(value: string): boolean {
	if (typeof value !== "string") return false;
	const trimmed = value.trim();
	if (!trimmed || !KEY_BINDING_RE.test(trimmed)) return false;
	const parts = trimmed.split("+");
	const modifiers = parts.slice(0, -1);
	return new Set(modifiers).size === modifiers.length;
}

function isIntInRange(v: unknown, min: number, max: number): v is number {
	return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
}

function parseRoute(raw: unknown, where: string): { route?: RoleRouteConfig; error?: string } {
	if (!isObject(raw)) return { error: `${where}: must be an object` };
	const keysError = checkKeys(raw, ["provider", "model", "thinking"], where);
	if (keysError) return { error: keysError };
	if (!isNonEmptyString(raw.provider)) return { error: `${where}.provider: non-empty string required` };
	if (!isNonEmptyString(raw.model)) return { error: `${where}.model: non-empty string required` };
	if (typeof raw.thinking !== "string" || !THINKING_LEVELS.includes(raw.thinking as ThinkingLevel)) {
		return { error: `${where}.thinking: must be one of ${THINKING_LEVELS.join("|")}` };
	}
	return {
		route: {
			provider: raw.provider.trim(),
			model: raw.model.trim(),
			thinking: raw.thinking as ThinkingLevel,
		},
	};
}

function sortEfforts(efforts: readonly CodexEffort[]): CodexEffort[] {
	return CODEX_EFFORTS.filter((e) => efforts.includes(e));
}

export function validateConfigObject(raw: unknown): { config?: SubagentsConfig; error?: string } {
	if (!isObject(raw)) return { error: "configuration must be a JSON object" };
	const topError = checkKeys(
		raw,
		["schemaVersion", "roles", "limits", "context", "keybindings", "discuss", "ui"],
		"root",
	);
	if (topError) return { error: topError };
	if (raw.schemaVersion !== 1) return { error: "schemaVersion must be 1" };
	if (!isObject(raw.roles)) return { error: "roles: must be an object" };
	const rolesError = checkKeys(raw.roles, ["worker", "thinker", "reviewer", "discuss", "codex"], "roles");
	if (rolesError) return { error: rolesError };
	const roles: Partial<SubagentsConfig["roles"]> = {};
	for (const name of ["worker", "thinker", "reviewer", "discuss"] as const) {
		const parsed = parseRoute(raw.roles[name], `roles.${name}`);
		if (parsed.error || !parsed.route) return { error: parsed.error };
		roles[name] = parsed.route;
	}

	if (!isObject(raw.roles.codex)) return { error: "roles.codex: must be an object" };
	const codexRaw = raw.roles.codex;
	const codexKeysError = checkKeys(
		codexRaw,
		["provider", "defaultModel", "defaultThinking", "allowed", "maxContextTokens"],
		"roles.codex",
	);
	if (codexKeysError) return { error: codexKeysError };
	if (codexRaw.provider !== "openai") return { error: "roles.codex.provider: must be openai" };
	if (!isNonEmptyString(codexRaw.defaultModel))
		return { error: "roles.codex.defaultModel: non-empty string required" };
	const defaultModel = codexRaw.defaultModel.trim();
	if (RESERVED_CONFIG_KEYS.has(defaultModel)) {
		return { error: `roles.codex.defaultModel: reserved model name "${defaultModel}"` };
	}
	if (!isNonEmptyString(codexRaw.defaultThinking))
		return { error: "roles.codex.defaultThinking: non-empty string required" };
	if (!isObject(codexRaw.allowed)) return { error: "roles.codex.allowed: must be an object" };
	const allowed: Record<string, CodexEffort[]> = {};
	for (const [rawModel, effortsRaw] of Object.entries(codexRaw.allowed)) {
		if (!isNonEmptyString(rawModel)) return { error: "roles.codex.allowed: model keys must be non-empty" };
		const model = rawModel.trim();
		if (RESERVED_CONFIG_KEYS.has(model)) {
			return { error: `roles.codex.allowed.${model}: reserved model name` };
		}
		if (Object.hasOwn(allowed, model)) {
			return { error: `roles.codex.allowed.${model}: duplicate model name after trim` };
		}
		if (!Array.isArray(effortsRaw) || effortsRaw.length === 0) {
			return { error: `roles.codex.allowed.${model}: non-empty effort array required` };
		}
		const efforts: CodexEffort[] = [];
		for (const effort of effortsRaw) {
			if (typeof effort !== "string" || !CODEX_EFFORTS.includes(effort as CodexEffort)) {
				return { error: `roles.codex.allowed.${model}: invalid effort "${String(effort)}"` };
			}
			if (efforts.includes(effort as CodexEffort)) {
				return { error: `roles.codex.allowed.${model}: duplicate effort "${effort}"` };
			}
			efforts.push(effort as CodexEffort);
		}
		allowed[model] = sortEfforts(efforts);
	}
	if (Object.keys(allowed).length === 0) return { error: "roles.codex.allowed: at least one model required" };
	if (!Object.hasOwn(allowed, defaultModel)) {
		return { error: "roles.codex.defaultModel must be in roles.codex.allowed" };
	}
	if (!allowed[defaultModel]!.includes(codexRaw.defaultThinking as CodexEffort)) {
		return { error: "roles.codex.defaultThinking must be allowed for the default model" };
	}
	if (!isIntInRange(codexRaw.maxContextTokens, 100, 2_000_000)) {
		return { error: "roles.codex.maxContextTokens: integer in [100, 2000000] required" };
	}

	if (!isObject(raw.limits)) return { error: "limits: must be an object" };
	const limitsError = checkKeys(raw.limits, ["maxRunning", "idleSuspendMinutes"], "limits");
	if (limitsError) return { error: limitsError };
	if (!isIntInRange(raw.limits.maxRunning, 1, 24)) return { error: "limits.maxRunning: integer in [1, 24] required" };
	if (!isIntInRange(raw.limits.idleSuspendMinutes, 0, 10080)) {
		return { error: "limits.idleSuspendMinutes: integer in [0, 10080] required" };
	}

	if (!isObject(raw.context)) return { error: "context: must be an object" };
	const contextError = checkKeys(raw.context, ["warnPercent", "warnBasis", "reserveTokens", "warnTokens"], "context");
	if (contextError) return { error: contextError };
	if (!isIntInRange(raw.context.warnPercent, 1, 100))
		return { error: "context.warnPercent: integer in [1, 100] required" };
	if (raw.context.warnBasis !== "usable" && raw.context.warnBasis !== "window") {
		return { error: 'context.warnBasis: must be "usable" or "window"' };
	}
	if (!isIntInRange(raw.context.reserveTokens, 0, 2_000_000)) {
		return { error: "context.reserveTokens: integer in [0, 2000000] required" };
	}
	if (raw.context.warnTokens !== null && !isIntInRange(raw.context.warnTokens, 1, 10_000_000)) {
		return { error: "context.warnTokens: null or positive integer required" };
	}

	if (!isObject(raw.keybindings)) return { error: "keybindings: must be an object" };
	const kbError = checkKeys(raw.keybindings, ["discussInterrupt", "discussInject", "discussContext"], "keybindings");
	if (kbError) return { error: kbError };
	for (const key of ["discussInterrupt", "discussInject", "discussContext"] as const) {
		if (!isNonEmptyString(raw.keybindings[key])) return { error: `keybindings.${key}: non-empty string required` };
		if (!isValidKeybindingString(raw.keybindings[key])) {
			return { error: `keybindings.${key}: invalid key binding "${String(raw.keybindings[key])}"` };
		}
	}

	if (!isObject(raw.discuss)) return { error: "discuss: must be an object" };
	const discussError = checkKeys(raw.discuss, ["toolMode", "defaultContext"], "discuss");
	if (discussError) return { error: discussError };
	if (raw.discuss.toolMode !== "full") return { error: 'discuss.toolMode: must be "full"' };
	if (raw.discuss.defaultContext !== "fork" && raw.discuss.defaultContext !== "clean") {
		return { error: 'discuss.defaultContext: must be "fork"|"clean"' };
	}

	if (!isObject(raw.ui)) return { error: "ui: must be an object" };
	const uiError = checkKeys(raw.ui, ["contextDockHeight", "discussSplitRatio"], "ui");
	if (uiError) return { error: uiError };
	if (!isIntInRange(raw.ui.contextDockHeight, 3, 200)) {
		return { error: "ui.contextDockHeight: integer in [3, 200] required" };
	}
	if (
		typeof raw.ui.discussSplitRatio !== "number" ||
		!Number.isFinite(raw.ui.discussSplitRatio) ||
		raw.ui.discussSplitRatio <= 0 ||
		raw.ui.discussSplitRatio >= 1
	) {
		return { error: "ui.discussSplitRatio: number in (0, 1) required" };
	}

	return {
		config: {
			schemaVersion: 1,
			roles: {
				worker: roles.worker!,
				thinker: roles.thinker!,
				reviewer: roles.reviewer!,
				discuss: roles.discuss!,
				codex: {
					provider: "openai",
					defaultModel,
					defaultThinking: codexRaw.defaultThinking as CodexEffort,
					allowed,
					maxContextTokens: codexRaw.maxContextTokens,
				},
			},
			limits: {
				maxRunning: raw.limits.maxRunning,
				idleSuspendMinutes: raw.limits.idleSuspendMinutes,
			},
			context: {
				warnPercent: raw.context.warnPercent,
				warnBasis: raw.context.warnBasis,
				reserveTokens: raw.context.reserveTokens,
				warnTokens: raw.context.warnTokens,
			},
			keybindings: {
				discussInterrupt: (raw.keybindings.discussInterrupt as string).trim(),
				discussInject: (raw.keybindings.discussInject as string).trim(),
				discussContext: (raw.keybindings.discussContext as string).trim(),
			},
			discuss: {
				toolMode: "full",
				defaultContext: raw.discuss.defaultContext,
			},
			ui: {
				contextDockHeight: raw.ui.contextDockHeight,
				discussSplitRatio: raw.ui.discussSplitRatio,
			},
		},
	};
}

export function parseConfigText(text: string): { config?: SubagentsConfig; error?: string } {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		return { error: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` };
	}
	return validateConfigObject(raw);
}

export function loadConfig(agentDir: string): ConfigLoadResult {
	const path = configPathFor(agentDir);
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return { config: defaultConfig(), path };
		return { error: `cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`, path };
	}
	const parsed = parseConfigText(text);
	if (parsed.error || !parsed.config) return { error: `${path}: ${parsed.error ?? "invalid config"}`, path };
	return { config: parsed.config, path };
}

export function saveConfig(agentDir: string, config: SubagentsConfig): ConfigSaveResult {
	const path = configPathFor(agentDir);
	const checked = validateConfigObject(config);
	if (checked.error || !checked.config) return { ok: false, error: checked.error ?? "invalid config", path };
	const temp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
	try {
		mkdirSync(agentDir, { recursive: true, mode: 0o700 });
		writeFileSync(temp, `${JSON.stringify(checked.config, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
		renameSync(temp, path);
		return { ok: true, path };
	} catch (error) {
		try {
			// best-effort temp cleanup
			rmSync(temp, { force: true });
		} catch {}
		return {
			ok: false,
			error: `cannot write ${path}: ${error instanceof Error ? error.message : String(error)}`,
			path,
		};
	}
}
