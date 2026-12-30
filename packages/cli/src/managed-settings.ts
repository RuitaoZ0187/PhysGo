import { lstat } from "node:fs/promises";
import { estimateTokens, type SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { getCompactionConfigPath } from "@physgo/compaction";
import { assertAgentDirectory, configurationObject, explicitAgentDirectory, readAgentJson } from "./provider-config.ts";

type Document = Record<string, unknown>;
export type Preferences = ReturnType<SettingsManager["getGlobalSettings"]>;

// Native selector preferences and compaction budgets. Never import paths, shell
// commands, project trust, extension lists or provider credentials into Pi.
// Numeric limits are inclusive, with zero as the minimum.
const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const fields: Record<string, readonly unknown[] | "boolean" | number> = {
	"branchSummary.skipPrompt": "boolean",
	"branchSummary.reserveTokens": Number.MAX_SAFE_INTEGER,
	"compaction.enabled": "boolean",
	"compaction.reserveTokens": Number.MAX_SAFE_INTEGER,
	"compaction.keepRecentTokens": Number.MAX_SAFE_INTEGER,
	defaultThinkingLevel: thinkingLevels,
	steeringMode: ["all", "one-at-a-time"],
	followUpMode: ["all", "one-at-a-time"],
	transport: ["sse", "websocket", "websocket-cached", "auto"],
	httpIdleTimeoutMs: 2147483647,
	cacheWarming: ["off", "streaming", "idle"],
	"markdown.mermaid": ["off", "final", "streaming"],
	collapseChangelog: "boolean",
	quietStartup: [true, false, "header"],
	doubleEscapeAction: ["fork", "tree", "none"],
	treeFilterMode: ["default", "no-tools", "user-only", "labeled-only", "all"],
	"warnings.anthropicExtraUsage": "boolean",
	"notices.cacheMisses": "boolean",
	"notices.cacheWarming": "boolean",
	"notices.compactionCosts": "boolean",
	"notices.reasoningDrops": "boolean",
	fullscreenExitOutput: ["transcript", "resume-hint"],
	fullscreenScrollbar: ["auto", "always", "hidden"],
	fullscreenCopyOnSelect: "boolean",
	fullscreenWheelScrollLines: ["auto", ...Array.from({ length: 100 }, (_, i) => i + 1)],
	"terminal.showImages": "boolean",
	"terminal.imageWidthCells": 1000,
	"images.autoResize": "boolean",
	"images.blockImages": "boolean",
	enableSkillCommands: "boolean",
	showHardwareCursor: "boolean",
	editorPaddingX: [0, 1, 2, 3],
	outputPad: [0, 1],
	autocompleteMaxVisible: Array.from({ length: 18 }, (_, i) => i + 3),
	"terminal.clearOnShrink": "boolean",
	"terminal.showTerminalProgress": "boolean",
};

export function isManagedTheme(value: unknown): value is string {
	return (
		typeof value === "string" &&
		/^(system|light|dark|physgo-system)(\/(system|light|dark|physgo-system))?$/.test(value)
	);
}

function preferences(source: Document): Document {
	const result: Document = {};
	for (const [path, allowed] of Object.entries(fields)) {
		const [key, subkey] = path.split(".");
		const value = subkey ? configurationObject(source[key!])?.[subkey] : source[key!];
		const valid =
			allowed === "boolean"
				? typeof value === "boolean"
				: typeof allowed === "number"
					? typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= allowed
					: allowed.includes(value);
		if (!valid) continue;
		if (subkey) result[key!] = { ...configurationObject(result[key!]), [subkey]: value };
		else result[key!] = value;
	}
	if (isManagedTheme(source.theme)) result.theme = source.theme;
	const levels = Object.entries(configurationObject(source.modelThinkingLevels) ?? {}).filter(
		([key, value]) =>
			/^[a-z0-9._-]+\/[^\x00-\x1f\x7f]+$/.test(key) && typeof value === "string" && thinkingLevels.includes(value),
	);
	if (levels.length) result.modelThinkingLevels = Object.fromEntries(levels);
	return result;
}

type BudgetModel = { contextWindow: number; maxTokens: number; provider: string; id: string };
export function inputBudget(settings: SettingsManager, model: BudgetModel) {
	return Math.max(0, model.contextWindow - Math.max(settings.getCompactionReserveTokens(model), model.maxTokens));
}

// Pi cuts at the entry crossing the requested size. Round that size to a
// complete user interaction and keep the last two, even across tool calls.
function recentTokens(manager: SessionManager, usable: number) {
	const target = Math.min(96000, Math.floor(0.15 * usable));
	const messages = manager.buildSessionProjection().messages;
	let kept = 0,
		completed = 0,
		previousBoundary = 0,
		answered = false;
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i]!;
		kept += estimateTokens(msg);
		if (msg.role === "assistant" && msg.stopReason !== "toolUse") answered = true;
		if (msg.role === "user") {
			if (answered) completed++;
			answered = false;
			if (completed >= 2) {
				if (kept > target && previousBoundary > 0) return previousBoundary;
				if (kept >= target) return kept;
				previousBoundary = kept;
			}
		}
	}
	return previousBoundary || Math.max(target, kept);
}

export async function loadManagedSettings(
	agentDir: string,
	session?: { manager: SessionManager; model: () => BudgetModel | undefined },
): Promise<SettingsManager> {
	function managed(prefs: Preferences) {
		const base = SettingsManager.inMemory(prefs, { projectTrusted: false });
		if (session && prefs.compaction?.keepRecentTokens === undefined) {
			// Compute at preparation time. Avoid persisting a transient model's budget as a user preference.
			const fallback = base.getCompactionKeepRecentTokens.bind(base);
			base.getCompactionKeepRecentTokens = (key) => {
				const model = session.model();
				return model ? recentTokens(session.manager, inputBudget(base, model)) : fallback(key);
			};
		}
		return base;
	}
	const dir = explicitAgentDirectory(agentDir);
	try {
		await lstat(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return managed({});
		throw error;
	}
	await assertAgentDirectory(dir);
	const settings = await readAgentJson(dir, "settings.json", true);
	const prefs = preferences(settings ?? {}) as Preferences;
	// Older profiles used a single Pi boolean. Once a mode file exists, the
	// host applies it after construction and owns subsequent changes.
	if (session && prefs.compaction?.enabled === false) {
		try {
			await lstat(getCompactionConfigPath(dir));
			return managed({ ...prefs, compaction: { ...prefs.compaction, enabled: true } });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return managed(prefs);
}

// Called under the account store lock. Apply only edited leaves so another
// session's scope, default model and unrelated preferences stay intact.
export function mergePreferences(target: Document, before: Preferences, after: Preferences): boolean {
	const old = preferences({ ...before });
	const next = preferences({ ...after });
	let changed = false;
	for (const key of new Set([...Object.keys(old), ...Object.keys(next)])) {
		const from = configurationObject(old[key]);
		const to = configurationObject(next[key]);
		if (from || to) {
			const merged = { ...configurationObject(target[key]) };
			let edited = false;
			for (const child of new Set([...Object.keys(from ?? {}), ...Object.keys(to ?? {})])) {
				if (from?.[child] === to?.[child]) continue;
				if (to?.[child] === undefined) delete merged[child];
				else merged[child] = to[child];
				edited = true;
			}
			if (!edited) continue;
			if (Object.keys(merged).length) target[key] = merged;
			else delete target[key];
		} else {
			if (old[key] === next[key]) continue;
			if (next[key] === undefined) delete target[key];
			else target[key] = next[key];
		}
		changed = true;
	}
	return changed;
}
