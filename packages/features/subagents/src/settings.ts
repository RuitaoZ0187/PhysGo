/**
 * Pure configuration-update helpers for the /subagent settings surface.
 *
 * Migrated from the legacy subagents settings UI module. Host UI wiring
 * (SettingsList/openSubagentSettings) stays in the upcoming UI lane; this
 * module performs only deterministic config transformations and validation.
 */
import {
	CODEX_EFFORTS,
	type CodexEffort,
	type FixedRoleName,
	isValidKeybindingString,
	type SubagentsConfig,
	THINKING_LEVELS,
	type ThinkingLevel,
	validateConfigObject,
} from "./config.ts";
import { findModel, listModelsInScope, type ModelOption, parseModelRef, thinkingLevelsForModel } from "./models.ts";

export function cloneConfig(config: SubagentsConfig): SubagentsConfig {
	return JSON.parse(JSON.stringify(config)) as SubagentsConfig;
}

export function codexRangeSummary(config: SubagentsConfig): string {
	const models = Object.keys(config.roles.codex.allowed).length;
	const allowedEfforts = new Set(Object.values(config.roles.codex.allowed).flat());
	const efforts = allowedEfforts.size;
	return `${models} model${models === 1 ? "" : "s"}, ${efforts} effort${efforts === 1 ? "" : "s"}`;
}

function defaultThinkingFor(model: ModelOption | undefined, allowed?: readonly string[]): ThinkingLevel {
	const levels = allowed ? (allowed as ThinkingLevel[]) : thinkingLevelsForModel(model);
	if (levels.includes("high")) return "high";
	if (levels.includes("off")) return "off";
	return levels[0] ?? "off";
}

// biome-ignore lint/correctness/noUnusedVariables: retained for the upcoming host UI default-selection flow.
function defaultCodexEffort(allowed: readonly CodexEffort[]): CodexEffort {
	if (allowed.includes("high")) return "high";
	return allowed[0] ?? "high";
}

export function applySettingChange(
	config: SubagentsConfig,
	id: string,
	value: string,
	models: readonly ModelOption[] = [],
): { config?: SubagentsConfig; error?: string } {
	const next = cloneConfig(config);
	const modelId = id.endsWith(".model") ? id.slice(0, -".model".length) : null;
	const thinkId = id.endsWith(".thinking") ? id.slice(0, -".thinking".length) : null;
	if (modelId && (modelId === "worker" || modelId === "thinker" || modelId === "reviewer" || modelId === "discuss")) {
		const parsed = parseModelRef(value);
		if (!parsed) return { error: `invalid model reference: ${value}` };
		next.roles[modelId as FixedRoleName].provider = parsed.provider;
		next.roles[modelId as FixedRoleName].model = parsed.model;
		const found = findModel(models, parsed.provider, parsed.model);
		const levels = thinkingLevelsForModel(found);
		if (!levels.includes(next.roles[modelId as FixedRoleName].thinking)) {
			next.roles[modelId as FixedRoleName].thinking = defaultThinkingFor(found);
		}
	} else if (
		thinkId &&
		(thinkId === "worker" || thinkId === "thinker" || thinkId === "reviewer" || thinkId === "discuss")
	) {
		if (!THINKING_LEVELS.includes(value as ThinkingLevel)) return { error: `invalid thinking level: ${value}` };
		next.roles[thinkId as FixedRoleName].thinking = value as ThinkingLevel;
	} else if (id === "codex.defaultModel") {
		const parsed = parseModelRef(value);
		if (!parsed || parsed.provider !== "openai") return { error: `codex model must be openai/<model>: ${value}` };
		if (!next.roles.codex.allowed[parsed.model])
			return { error: `model not in codex allowed range: ${parsed.model}` };
		next.roles.codex.defaultModel = parsed.model;
		if (!next.roles.codex.allowed[parsed.model]!.includes(next.roles.codex.defaultThinking)) {
			next.roles.codex.defaultThinking = defaultThinkingFor(
				undefined,
				next.roles.codex.allowed[parsed.model],
			) as CodexEffort;
		}
	} else if (id === "codex.defaultThinking") {
		if (!CODEX_EFFORTS.includes(value as CodexEffort)) return { error: `invalid codex effort: ${value}` };
		if (!next.roles.codex.allowed[next.roles.codex.defaultModel]?.includes(value as CodexEffort)) {
			return { error: `effort ${value} not allowed for ${next.roles.codex.defaultModel}` };
		}
		next.roles.codex.defaultThinking = value as CodexEffort;
	} else if (id === "limits.maxRunning") {
		const n = Number(value);
		if (!Number.isInteger(n) || n < 1 || n > 24) return { error: "maxRunning must be an integer in [1, 24]" };
		next.limits.maxRunning = n;
	} else if (id === "limits.idleSuspendMinutes") {
		const n = Number(value);
		if (!Number.isInteger(n) || n < 0 || n > 10080) {
			return { error: "idleSuspendMinutes must be an integer in [0, 10080]" };
		}
		next.limits.idleSuspendMinutes = n;
	} else if (id === "context.warnPercent") {
		const n = Number(value);
		if (!Number.isInteger(n) || n < 1 || n > 100) return { error: "warnPercent must be an integer in [1, 100]" };
		next.context.warnPercent = n;
	} else if (id === "context.warnBasis") {
		if (value !== "usable" && value !== "window") return { error: 'warnBasis must be "usable" or "window"' };
		next.context.warnBasis = value;
	} else if (id === "context.reserveTokens") {
		const n = Number(value);
		if (!Number.isInteger(n) || n < 0 || n > 2_000_000) {
			return { error: "reserveTokens must be an integer in [0, 2000000]" };
		}
		next.context.reserveTokens = n;
	} else if (id === "context.warnTokens") {
		if (value.trim().toLowerCase() === "null") {
			next.context.warnTokens = null;
		} else {
			const n = Number(value);
			if (!Number.isInteger(n) || n < 1 || n > 10_000_000) {
				return { error: "warnTokens must be null or a positive integer" };
			}
			next.context.warnTokens = n;
		}
	} else if (id === "discuss.defaultContext") {
		if (value !== "clean" && value !== "fork") return { error: 'discuss.defaultContext must be "clean" or "fork"' };
		next.discuss.defaultContext = value;
	} else if (
		id === "keybindings.discussInterrupt" ||
		id === "keybindings.discussInject" ||
		id === "keybindings.discussContext"
	) {
		const key = id.slice("keybindings.".length) as "discussInterrupt" | "discussInject" | "discussContext";
		if (!isValidKeybindingString(value)) return { error: `invalid key binding "${value}"` };
		next.keybindings[key] = value.trim();
	} else if (id === "codex.maxContextTokens") {
		const n = Number(value);
		if (!Number.isInteger(n) || n < 100 || n > 2_000_000) {
			return { error: "maxContextTokens must be an integer in [100, 2000000]" };
		}
		next.roles.codex.maxContextTokens = n;
	} else {
		return { error: `unknown setting id: ${id}` };
	}
	const checked = validateConfigObject(next);
	if (checked.error || !checked.config) return { error: checked.error ?? "invalid configuration" };
	return { config: checked.config };
}

/** Atomically select a fixed role's model and thinking level. */
export function applyRoleRouteSelection(
	config: SubagentsConfig,
	role: FixedRoleName,
	ref: string,
	thinking: string,
	models: readonly ModelOption[] = [],
): { config?: SubagentsConfig; error?: string } {
	const parsed = parseModelRef(ref);
	if (!parsed) return { error: `invalid model reference: ${ref}` };
	if (!THINKING_LEVELS.includes(thinking as ThinkingLevel)) return { error: `invalid thinking level: ${thinking}` };
	if (models.length > 0) {
		const found = findModel(models, parsed.provider, parsed.model);
		if (!found) return { error: `${ref} is not in the current /model scope` };
		if (!thinkingLevelsForModel(found).includes(thinking as ThinkingLevel)) {
			return { error: `${thinking} is not available for ${ref}` };
		}
	}
	const next = cloneConfig(config);
	next.roles[role] = {
		provider: parsed.provider,
		model: parsed.model,
		thinking: thinking as ThinkingLevel,
	};
	const checked = validateConfigObject(next);
	if (checked.error || !checked.config) return { error: checked.error ?? "invalid configuration" };
	return { config: checked.config };
}

/** Atomically set the codex default model + effort (both must be allowed). */
export function applyCodexDefaultSelection(
	config: SubagentsConfig,
	model: string,
	effort: string,
): { config?: SubagentsConfig; error?: string } {
	if (!CODEX_EFFORTS.includes(effort as CodexEffort)) return { error: `invalid codex effort: ${effort}` };
	if (!(model in config.roles.codex.allowed)) return { error: `model not in codex allowed range: ${model}` };
	if (!config.roles.codex.allowed[model]!.includes(effort as CodexEffort)) {
		return { error: `effort ${effort} not allowed for ${model}` };
	}
	const next = cloneConfig(config);
	next.roles.codex.defaultModel = model;
	next.roles.codex.defaultThinking = effort as CodexEffort;
	const checked = validateConfigObject(next);
	if (checked.error || !checked.config) return { error: checked.error ?? "invalid configuration" };
	return { config: checked.config };
}

export function toggleCodexModel(
	config: SubagentsConfig,
	model: string,
	allowed: boolean,
): { config?: SubagentsConfig; error?: string } {
	const next = cloneConfig(config);
	if (!allowed) {
		if (!(model in next.roles.codex.allowed)) return { config: next };
		if (Object.keys(next.roles.codex.allowed).length <= 1) {
			return { error: "codex allowed range must keep at least one model" };
		}
		if (next.roles.codex.defaultModel === model) {
			return { error: `cannot remove default codex model ${model}` };
		}
		delete next.roles.codex.allowed[model];
	} else if (!(model in next.roles.codex.allowed)) {
		next.roles.codex.allowed[model] = [...CODEX_EFFORTS];
	}
	const checked = validateConfigObject(next);
	if (checked.error || !checked.config) return { error: checked.error ?? "invalid configuration" };
	return { config: checked.config };
}

export function toggleCodexEffort(
	config: SubagentsConfig,
	model: string,
	effort: CodexEffort,
	allowed: boolean,
): { config?: SubagentsConfig; error?: string } {
	const next = cloneConfig(config);
	const current = next.roles.codex.allowed[model];
	if (!current) return { error: `model ${model} is not in codex allowed range` };
	const set = new Set(current);
	if (allowed) set.add(effort);
	else set.delete(effort);
	if (set.size === 0) return { error: `model ${model} must keep at least one effort` };
	if (!allowed && next.roles.codex.defaultModel === model && next.roles.codex.defaultThinking === effort) {
		return { error: `cannot remove default effort ${effort} for default model ${model}` };
	}
	next.roles.codex.allowed[model] = CODEX_EFFORTS.filter((e) => set.has(e));
	const checked = validateConfigObject(next);
	if (checked.error || !checked.config) return { error: checked.error ?? "invalid configuration" };
	return { config: checked.config };
}

/** All configured models + available models (kept for compatibility/tests). */
export function allModelOptions(config: SubagentsConfig, available: readonly ModelOption[]): ModelOption[] {
	const out: ModelOption[] = [];
	const seen = new Set<string>();
	const add = (provider: string, id: string) => {
		const key = `${provider}/${id}`;
		if (seen.has(key)) return;
		seen.add(key);
		out.push(findModel(available, provider, id) ?? { provider, id, reasoning: true });
	};
	for (const r of [config.roles.worker, config.roles.thinker, config.roles.reviewer, config.roles.discuss]) {
		add(r.provider, r.model);
	}
	for (const model of Object.keys(config.roles.codex.allowed)) add("openai", model);
	for (const m of available) {
		if (!seen.has(`${m.provider}/${m.id}`)) {
			seen.add(`${m.provider}/${m.id}`);
			out.push(m);
		}
	}
	return out;
}

/** Model choices for a fixed role: exactly the /model scope. */
export function roleModelChoices(ctx: unknown): ModelOption[] {
	return listModelsInScope(ctx);
}

/**
 * Models shown in the codex range editor: openai entries from the /model
 * scope plus any already-allowed model (so it remains removable/manageable).
 */
export function codexModelChoices(config: SubagentsConfig, ctx: unknown): ModelOption[] {
	const scoped = listModelsInScope(ctx);
	const scopedOpenai = scoped.filter((m) => m.provider === "openai");
	const out: ModelOption[] = [];
	const seen = new Set<string>();
	for (const m of scopedOpenai) {
		const key = `openai/${m.id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(m);
	}
	for (const id of Object.keys(config.roles.codex.allowed)) {
		const key = `openai/${id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(findModel(scoped, "openai", id) ?? { provider: "openai", id, reasoning: true });
	}
	return out;
}

export function codexDefaultModelChoices(config: SubagentsConfig, ctx: unknown): ModelOption[] {
	const scoped = listModelsInScope(ctx);
	return Object.keys(config.roles.codex.allowed).map(
		(id) => findModel(scoped, "openai", id) ?? { provider: "openai", id, reasoning: true },
	);
}
