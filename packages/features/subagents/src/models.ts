/**
 * Read-only model catalogue helpers used by /subagent settings and later by
 * dispatch. Only reads the provided Pi model registry snapshot; no network.
 */
import type { ThinkingLevel } from "./config.ts";

export interface ModelOption {
	provider: string;
	id: string;
	reasoning: boolean;
	thinkingLevels?: readonly string[];
}

export interface ModelLike {
	provider?: unknown;
	id?: unknown;
	reasoning?: unknown;
	thinkingLevels?: unknown;
	thinkingLevelMap?: unknown;
}

export function normalizeModel(raw: ModelLike): ModelOption | null {
	if (!raw || typeof raw !== "object") return null;
	if (typeof raw.provider !== "string" || raw.provider.length === 0) return null;
	if (typeof raw.id !== "string" || raw.id.length === 0) return null;
	const reasoning = raw.reasoning === true;
	let levels: string[] | undefined;
	if (raw.thinkingLevelMap && typeof raw.thinkingLevelMap === "object") {
		levels = Object.entries(raw.thinkingLevelMap as Record<string, unknown>)
			.filter(([, v]) => v !== null && v !== undefined)
			.map(([k]) => k);
	} else if (Array.isArray(raw.thinkingLevels)) {
		levels = raw.thinkingLevels.filter((x): x is string => typeof x === "string");
	}
	return { provider: raw.provider, id: raw.id, reasoning, ...(levels ? { thinkingLevels: levels } : {}) };
}

export function listAvailableModels(registry: unknown): ModelOption[] {
	if (!registry || typeof registry !== "object") return [];
	const anyReg = registry as { getAvailable?: () => unknown[]; getAll?: () => unknown[] };
	let raw: unknown[] = [];
	try {
		if (typeof anyReg.getAvailable === "function") raw = anyReg.getAvailable() ?? [];
		else if (typeof anyReg.getAll === "function") raw = anyReg.getAll() ?? [];
	} catch {
		return [];
	}
	if (!Array.isArray(raw)) return [];
	const seen = new Set<string>();
	const out: ModelOption[] = [];
	for (const item of raw) {
		const model = normalizeModel(item as ModelLike);
		if (!model) continue;
		const key = `${model.provider}/${model.id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(model);
	}
	return out;
}

export function modelRef(model: { provider: string; model?: string; id?: string }): string {
	return `${model.provider}/${model.model ?? model.id ?? ""}`;
}

export function parseModelRef(ref: string): { provider: string; model: string } | null {
	const idx = ref.indexOf("/");
	if (idx <= 0 || idx === ref.length - 1) return null;
	return { provider: ref.slice(0, idx), model: ref.slice(idx + 1) };
}

export function thinkingLevelsForModel(model: ModelOption | undefined): ThinkingLevel[] {
	if (!model) return ["off", "low", "medium", "high", "xhigh", "max"];
	if (!model.reasoning) return ["off"];
	if (model.thinkingLevels && model.thinkingLevels.length > 0) {
		const order: ThinkingLevel[] = ["off", "low", "medium", "high", "xhigh", "max"];
		const present = new Set(model.thinkingLevels);
		const picked = order.filter((l) => present.has(l));
		return picked.length > 0 ? picked : ["off", "low", "medium", "high", "xhigh", "max"];
	}
	return ["off", "low", "medium", "high", "xhigh", "max"];
}

export function findModel(models: readonly ModelOption[], provider: string, id: string): ModelOption | undefined {
	return models.find((m) => m.provider === provider && m.id === id);
}

/**
 * Models offered by the `/model` picker for the current session: the
 * `/scoped-models` selection when non-empty, otherwise every authenticated
 * available model from the registry. Order follows the scoped list.
 */
export function listModelsInScope(ctx: unknown): ModelOption[] {
	const anyCtx = (ctx ?? {}) as { scopedModels?: unknown; modelRegistry?: unknown };
	const scopedRaw = Array.isArray(anyCtx.scopedModels) ? anyCtx.scopedModels : [];
	if (scopedRaw.length > 0) {
		const seen = new Set<string>();
		const out: ModelOption[] = [];
		for (const entry of scopedRaw) {
			const raw = entry && typeof entry === "object" && "model" in (entry as any) ? (entry as any).model : entry;
			const model = normalizeModel(raw as ModelLike);
			if (!model) continue;
			const key = `${model.provider}/${model.id}`;
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(model);
		}
		if (out.length > 0) return out;
	}
	return listAvailableModels(anyCtx.modelRegistry);
}

export function formatModelOption(model: { provider: string; id: string }): string {
	return `${model.id} [${model.provider}]`;
}
