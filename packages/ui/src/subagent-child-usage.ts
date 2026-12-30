/**
 * Offline context-usage reconstruction for a child session, rendered through
 * context-view's pure sidebar renderer (single layout implementation).
 * Categories also carry preview entries so the same data can open the
 * context-view category content overlay from the agent detail dock.
 */

import { statSync } from "node:fs";
import { join } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { buildSessionProjection, estimateTokens } from "@earendil-works/pi-coding-agent";
import { CONFIG_FILE_NAME, DEFAULT_CATEGORY_COLORS, DEFAULT_MAP_SIZE, loadConfigFile } from "./context-view/config.ts";
import type { ContextUsageSnapshot, UsageCategory, UsagePreviewEntry } from "./context-view/model.ts";
import {
	renderUsageSidebar,
	type UsageSidebarCategory,
	usageSidebarCategories,
} from "./context-view/ui/usage-sidebar.ts";
import type { UsageViewInput } from "./context-view/ui/usage-view.ts";
import { readTranscriptSnapshot } from "./subagent-transcript.ts";
import { themeCacheSignature } from "./theme-cache.ts";

export interface ChildUsageOptions {
	width: number;
	theme: Theme;
	modelLabel?: string;
	contextWindow?: number;
	contextUsage?: Record<string, any>;
	reserveTokens?: number;
	agentDir?: string;
	selectedCategoryId?: string;
	focused?: boolean;
}

export interface ChildUsageResult {
	available: boolean;
	lines: string[];
	hitMap: Map<number, string>;
	categories: UsageSidebarCategory[];
	selectedCategoryId?: string;
	viewInput?: UsageViewInput;
	error?: string;
}

export interface ChildUsageViewInputResult {
	available: boolean;
	input?: UsageViewInput;
	categories: UsageSidebarCategory[];
	error?: string;
}

function textOf(content: any): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block: any) => {
			if (block?.type === "text") return block.text ?? "";
			if (block?.type === "thinking") return block.thinking ?? block.text ?? "";
			if (block?.type === "toolCall") return `${block.name} ${JSON.stringify(block.arguments ?? {})}`;
			return "";
		})
		.join("\n");
}

function est(text: string): number {
	if (!text) return 0;
	try {
		// The public export takes an AgentMessage; the legacy call passed a plain string,
		// which falls through to the chars/4 fallback below. Keep that behavior exactly.
		const n = estimateTokens(text as unknown as Parameters<typeof estimateTokens>[0]);
		if (typeof n === "number" && Number.isFinite(n)) return Math.max(1, Math.ceil(n));
	} catch {}
	return Math.max(1, Math.ceil(text.length / 4));
}

// Map child-session buckets onto the canonical 15 context-view categories so
// every row resolves a distinct configured context.category.* slot.
const CATEGORY_IDS = {
	"system-prompt": "system-prompt",
	"user-messages": "user-messages",
	"assistant-messages": "assistant-messages",
	"tool-results": "tool-output",
	"custom-messages": "extensions",
	compaction: "compacted-data",
} as const;

const CATEGORY_LABELS: Record<string, string> = {
	"system-prompt": "System Prompt",
	"user-messages": "User messages",
	"assistant-messages": "Assistant messages",
	"tool-output": "Tool results",
	extensions: "Custom messages",
	"compacted-data": "Compaction / summaries",
};

function messageRecord(m: any): {
	id: string;
	label: string;
	breadcrumb: string[];
	text: string;
	timestamp?: number;
} | null {
	if (!m || !m.role) return null;
	const timestamp = typeof m.timestamp === "number" && Number.isFinite(m.timestamp) ? m.timestamp : undefined;
	if (m.role === "system") {
		const text = m.sections ? JSON.stringify(m.sections) : textOf(m.content);
		if (!text) return null;
		return {
			id: "system-prompt",
			label: CATEGORY_LABELS["system-prompt"]!,
			breadcrumb: ["system prompt"],
			text,
			timestamp,
		};
	}
	if (m.role === "user") {
		const text = textOf(m.content);
		if (!text) return null;
		return {
			id: "user-messages",
			label: CATEGORY_LABELS["user-messages"]!,
			breadcrumb: ["user"],
			text,
			timestamp,
		};
	}
	if (m.role === "assistant") {
		const parts: string[] = [];
		for (const block of m.content ?? []) {
			if (block?.type === "text" && block.text) parts.push(String(block.text));
			else if (block?.type === "thinking") {
				const thinking = String(block.thinking ?? block.text ?? "");
				if (thinking) parts.push(`[thinking]\n${thinking}`);
			} else if (block?.type === "toolCall") {
				parts.push(`[toolCall ${block.name ?? "tool"}]\n${JSON.stringify(block.arguments ?? {})}`);
			}
		}
		const text = parts.join("\n\n");
		if (!text) return null;
		return {
			id: "assistant-messages",
			label: CATEGORY_LABELS["assistant-messages"]!,
			breadcrumb: ["assistant"],
			text,
			timestamp,
		};
	}
	if (m.role === "toolResult") {
		const toolName = typeof m.toolName === "string" && m.toolName ? m.toolName : "tool";
		const text = `${toolName}\n${textOf(m.content)}`;
		return {
			id: CATEGORY_IDS["tool-results"],
			label: CATEGORY_LABELS[CATEGORY_IDS["tool-results"]]!,
			breadcrumb: ["tool result", toolName],
			text,
			timestamp,
		};
	}
	if (m.role === "custom") {
		const customType = typeof m.customType === "string" && m.customType ? m.customType : "custom";
		const text = `[${customType}]\n${textOf(m.content)}`;
		return {
			id: CATEGORY_IDS["custom-messages"],
			label: CATEGORY_LABELS[CATEGORY_IDS["custom-messages"]]!,
			breadcrumb: ["custom", customType],
			text,
			timestamp,
		};
	}
	if (m.role === "compactionSummary" || m.role === "branchSummary") {
		const text = String(m.summary ?? "");
		if (!text) return null;
		return {
			id: CATEGORY_IDS.compaction,
			label: CATEGORY_LABELS[CATEGORY_IDS.compaction]!,
			breadcrumb: [m.role === "compactionSummary" ? "compaction" : "branch summary"],
			text,
			timestamp,
		};
	}
	return null;
}

interface BuiltChildUsage {
	available: boolean;
	error?: string;
	usage?: ContextUsageSnapshot;
	input?: UsageViewInput;
}

const childUsageCache = new WeakMap<object, Map<string, BuiltChildUsage>>();
const childContextRenderCache = new WeakMap<
	UsageViewInput,
	Array<{
		width: number;
		themeSig: string;
		selectedCategoryId: string;
		focused: string;
		result: ChildUsageResult;
	}>
>();

let nextConfigColorsVersion = 1;
const categoryColorsCache = new Map<
	string,
	{
		mtimeMs: number;
		ctimeMs: number;
		ino: number;
		size: number;
		colors: any;
		version: string;
	}
>();
const MAX_CATEGORY_COLOR_CACHE = 16;

function loadCategoryColorsCached(agentDir: string): { colors: any; version: string } {
	const file = join(agentDir, CONFIG_FILE_NAME);
	let stat: ReturnType<typeof statSync>;
	try {
		stat = statSync(file);
	} catch {
		categoryColorsCache.delete(file);
		return { colors: DEFAULT_CATEGORY_COLORS, version: "missing" };
	}
	const cached = categoryColorsCache.get(file);
	if (
		cached &&
		cached.mtimeMs === stat.mtimeMs &&
		cached.ctimeMs === stat.ctimeMs &&
		cached.ino === stat.ino &&
		cached.size === stat.size
	)
		return cached;
	let colors = DEFAULT_CATEGORY_COLORS;
	try {
		colors = loadConfigFile(file).config.categoryColors;
	} catch {
		colors = DEFAULT_CATEGORY_COLORS;
	}
	const entry = {
		mtimeMs: stat.mtimeMs,
		ctimeMs: stat.ctimeMs,
		ino: stat.ino,
		size: stat.size,
		colors,
		version: `cfg-${nextConfigColorsVersion++}-${stat.ino}`,
	};
	categoryColorsCache.delete(file);
	categoryColorsCache.set(file, entry);
	if (categoryColorsCache.size > MAX_CATEGORY_COLOR_CACHE) {
		const oldest = categoryColorsCache.keys().next().value;
		if (oldest !== undefined) categoryColorsCache.delete(oldest);
	}
	return entry;
}

function buildChildUsageSnapshot(
	sessionFile: string | undefined,
	options: Omit<ChildUsageOptions, "width" | "theme" | "selectedCategoryId" | "focused">,
): BuiltChildUsage {
	if (!sessionFile) return { available: false, error: "no session file" };
	const snap = readTranscriptSnapshot(sessionFile);
	if (!snap.available) return { available: false, error: snap.error ?? "session not materialized/readable" };
	const loadedColors = options.agentDir
		? loadCategoryColorsCached(options.agentDir)
		: { colors: DEFAULT_CATEGORY_COLORS, version: "default" };
	const cacheKey = JSON.stringify([
		options.modelLabel ?? "",
		options.contextWindow ?? null,
		options.contextUsage ?? null,
		options.reserveTokens ?? null,
		options.agentDir ?? null,
		loadedColors.version,
	]);
	let byKey = childUsageCache.get(snap);
	if (!byKey) {
		byKey = new Map();
		childUsageCache.set(snap, byKey);
	}
	const cachedUsage = byKey.get(cacheKey);
	if (cachedUsage) return cachedUsage;
	let messages: any[] = [];
	try {
		const projection = buildSessionProjection(snap.entries);
		messages = projection.messages ?? [];
	} catch (error) {
		return { available: false, error: `projection failed: ${String(error)}` };
	}
	const groups = new Map<string, { label: string; tokens: number; entries: UsagePreviewEntry[] }>();
	for (const m of messages) {
		const record = messageRecord(m);
		if (!record) continue;
		const tokens = est(record.text);
		if (tokens <= 0) continue;
		let group = groups.get(record.id);
		if (!group) {
			group = {
				label: CATEGORY_LABELS[record.id] ?? record.label,
				tokens: 0,
				entries: [],
			};
			groups.set(record.id, group);
		}
		group.tokens += tokens;
		group.entries.push({
			...(record.timestamp !== undefined ? { timestamp: record.timestamp } : {}),
			breadcrumb: record.breadcrumb,
			tokens,
			visibleTokens: tokens,
			text: record.text,
		});
	}
	const categories: UsageCategory[] = [...groups.entries()]
		.filter(([, group]) => group.tokens > 0)
		.map(([id, group]) => ({
			id,
			label: group.label,
			tokens: group.tokens,
			entries: group.entries,
		}));
	const estimatedTokens = categories.reduce((sum, c) => sum + c.tokens, 0);
	let reported: ContextUsageSnapshot["reported"];
	const cu = options.contextUsage;
	if (cu && typeof cu.tokens === "number" && typeof cu.window === "number" && cu.window > 0) {
		const percent = typeof cu.percent === "number" ? cu.percent : (cu.tokens / cu.window) * 100;
		reported = { tokens: cu.tokens, contextWindow: cu.window, percent };
	} else if (options.contextWindow && estimatedTokens > 0) {
		reported = { contextWindow: options.contextWindow };
	}
	const usage: ContextUsageSnapshot = {
		computedAt: new Date(),
		modelLabel: options.modelLabel,
		...(reported ? { reported } : {}),
		categories,
		estimatedTokens,
		autoCompactReserveTokens: options.reserveTokens,
	};
	const input: UsageViewInput = {
		usage,
		categoryColors: loadedColors.colors,
		mapSize: DEFAULT_MAP_SIZE,
		notices: ["Offline reconstruction from child session entries (estimates)."],
	};
	const built = { available: true, usage, input };
	if (byKey.size >= 8 && !byKey.has(cacheKey)) {
		const oldest = byKey.keys().next().value;
		if (oldest !== undefined) byKey.delete(oldest);
	}
	byKey.set(cacheKey, built);
	return built;
}

function unavailableLines(error?: string): string[] {
	if (error === "no session file") return [" Context data unavailable (no session yet)"];
	if (error?.startsWith("projection failed")) return [" Context data unavailable (projection failed)"];
	return [" Context data unavailable (session not materialized/readable)"];
}

export function buildChildContextLines(sessionFile: string | undefined, options: ChildUsageOptions): ChildUsageResult {
	const built = buildChildUsageSnapshot(sessionFile, options);
	if (!built.available || !built.input || !built.usage) {
		return {
			available: false,
			lines: unavailableLines(built.error),
			hitMap: new Map(),
			categories: [],
			error: built.error,
		};
	}
	const width = Math.max(1, Math.floor(options.width));
	const themeSig = themeCacheSignature(options.theme);
	const selectedKey = options.selectedCategoryId ?? "";
	const focusedKey = options.focused ? "1" : "0";
	let renders = childContextRenderCache.get(built.input);
	if (!renders) {
		renders = [];
		childContextRenderCache.set(built.input, renders);
	}
	const cachedRender = renders.find(
		(item) =>
			item.width === width &&
			item.themeSig === themeSig &&
			item.selectedCategoryId === selectedKey &&
			item.focused === focusedKey,
	);
	if (cachedRender) return cachedRender.result;
	try {
		const rendered = renderUsageSidebar({
			input: built.input,
			width,
			theme: options.theme,
			selectedCategoryId: options.selectedCategoryId,
			focused: options.focused,
		});
		const result: ChildUsageResult = {
			available: true,
			lines: rendered.lines,
			hitMap: rendered.hitMap,
			categories: rendered.categories,
			selectedCategoryId: rendered.selectedCategoryId,
			viewInput: built.input,
		};
		renders.unshift({ width, themeSig, selectedCategoryId: selectedKey, focused: focusedKey, result });
		if (renders.length > 8) renders.length = 8;
		return result;
	} catch (error) {
		return {
			available: false,
			lines: [" Context data unavailable (renderer error)"],
			hitMap: new Map(),
			categories: [],
			error: String(error),
		};
	}
}

/** Build the context-view Usage input for opening a child category content preview. */
export function buildChildContextViewInput(
	sessionFile: string | undefined,
	options: Omit<ChildUsageOptions, "width" | "theme" | "selectedCategoryId" | "focused">,
): ChildUsageViewInputResult {
	const built = buildChildUsageSnapshot(sessionFile, options);
	if (!built.available || !built.input || !built.usage) {
		return { available: false, categories: [], error: built.error };
	}
	return {
		available: true,
		input: built.input,
		categories: usageSidebarCategories(built.usage),
	};
}
