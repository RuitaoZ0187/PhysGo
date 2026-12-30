import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { COMPACTION_CONFIG_DEFAULTS, getCompactionConfigPath, loadCompactionConfig } from "@physgo/compaction";
import { applyRequestSnapshot, buildUsageSnapshot, computeUsage, type UsageCategory } from "@physgo/context-view";
import { childEntryUsage } from "@physgo/subagents";
import { DEFAULT_CONFIG, getConfigFilePath, loadConfigFile } from "@physgo/ui/context-config";
import { type CheckpointNoteSummary, checkpointNotesSignature, summarizeCheckpointNotes } from "../checkpoint-notes.ts";
import { latestContextRequestInfo } from "./context-capture.ts";
import { getContextUsageCached } from "./state.ts";

export interface ContextUsageCategory {
	readonly id: string;
	readonly label: string;
	readonly tokens: number;
	readonly itemCount?: number;
	readonly children?: readonly ContextUsageCategory[];
}

export interface ContextUsageDisplay {
	readonly window: number;
	readonly childSource?: "entries" | "worker" | "history";
	readonly tokens: number | null;
	readonly cachePercent?: number | null;
	readonly title?: string;
	readonly initialCategoryId?: string;
	readonly agentDir?: string;
	readonly modelLabel?: string;
	readonly categories?: readonly ContextUsageCategory[];
	readonly estimatedTokens?: number;
	readonly reserveTokens?: number;
	readonly captured?: string;
	readonly entries?: number;
	readonly compactions?: number;
	readonly usageSource?: "kernel-estimate" | "local-estimate";
	readonly reportedStale?: boolean;
	readonly lastInput?: { tokens: number; model?: string };
	readonly usageBreakdown?: {
		readonly input: number | null;
		readonly cacheRead: number | null;
		readonly cacheWrite: number | null;
		readonly known: boolean;
	};
	readonly captureInfo?: {
		readonly id: number;
		readonly capturedAt: number;
		readonly ageMs?: number;
		readonly guard: string;
		readonly leafId?: string | null;
		readonly provider?: string;
		readonly model?: string;
		readonly baselineMatchesCurrentLeaf: boolean;
		readonly matchesCurrentEnvironment?: boolean;
		readonly modelChangedSinceCapture?: boolean;
	};
	readonly capacity?: {
		readonly window?: number;
		readonly reserveTokens: number;
		readonly usableTokens: number;
		readonly bodyThresholdTokens: number;
		readonly toolReliefThresholdTokens: number;
		readonly pressureThresholdTokens: number;
		readonly pressureFraction: number;
		readonly toolReliefFraction: number;
		readonly usedTokens: number | null;
		readonly bodyTokens?: number | null;
		readonly estimated?: boolean;
		readonly distanceToPressureTokens?: number | null;
		readonly autoEnabled: boolean;
		readonly compactionMode: string;
		readonly engine: string;
		readonly notes: {
			readonly available?: boolean;
			readonly committed: number;
			readonly prepared: number;
			readonly stale: number;
			readonly corrupt: boolean;
			readonly warnings?: readonly string[];
			readonly warningCount?: number;
			readonly latestCommitted?: {
				readonly id: string;
				readonly checkpointId?: string;
				readonly updatedAt: number;
				readonly range: unknown;
			};
		};
	};
	readonly capacityError?: string;
}

interface CachedUsage {
	readonly agentDirKey: string;
	readonly leaf: string | null;
	readonly model: AgentSession["model"];
	readonly activeTools: string;
	readonly prompt: string;
	readonly captureId?: number;
	readonly captureAt?: number;
	readonly captureEnvironment: string;
	readonly reserveTokens: number;
	readonly compactionSignature: string;
	readonly notesSignature: string;
	readonly checkedAt: number;
	readonly measured: ContextUsageDisplay;
}

const cached = new WeakMap<AgentSession, CachedUsage>();
const compactionCache = new Map<string, { signature: string; info: CompactionInfo }>();
const noteSummaryCache = new Map<
	string,
	{ signature: string; branchLeaf: string | null; summary: CheckpointNoteSummary }
>();

interface CompactionInfo {
	readonly mode: "off" | "manual" | "auto" | "invalid" | "unknown";
	readonly engine: string;
	readonly valid: boolean;
	readonly pressureFraction: number;
	readonly toolReliefFraction: number;
	readonly signature: string;
}

function cleanLabel(text: string): string {
	return text.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim();
}

function summarize(category: UsageCategory): ContextUsageCategory {
	const children = category.children?.map(summarize) ?? [];
	return {
		id: category.id,
		label: cleanLabel(category.label),
		tokens: category.tokens,
		itemCount: category.entries?.length ?? children.reduce((sum, child) => sum + (child.itemCount ?? 0), 0),
		children,
	};
}

function readCompactionInfo(agentDir: string | undefined): CompactionInfo {
	if (!agentDir) {
		return {
			mode: "unknown",
			engine: "unknown",
			valid: false,
			pressureFraction: 0.8,
			toolReliefFraction: 0.65,
			signature: "none",
		};
	}
	try {
		const realAgentDir = realpathSync(agentDir) === resolve(agentDir);
		if (!realAgentDir) {
			return {
				mode: "invalid",
				engine: "disabled",
				valid: false,
				pressureFraction: 0.8,
				toolReliefFraction: 0.65,
				signature: "unsafe-agent-dir",
			};
		}
		const path = getCompactionConfigPath(agentDir);
		const stat = lstatSync(path, { throwIfNoEntry: false });
		if (!stat) {
			return {
				mode: COMPACTION_CONFIG_DEFAULTS.mode,
				engine: "working_checkpoint",
				valid: true,
				pressureFraction: 0.8,
				toolReliefFraction: 0.65,
				signature: "missing",
			};
		}
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1_048_576) {
			return {
				mode: "invalid",
				engine: "disabled",
				valid: false,
				pressureFraction: 0.8,
				toolReliefFraction: 0.65,
				signature: "unsafe-config",
			};
		}
		const signature = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
		const cachedInfo = compactionCache.get(agentDir);
		if (cachedInfo?.signature === signature) return cachedInfo.info;
		const loaded = loadCompactionConfig({ filePath: path });
		const invalid = loaded.warnings.length > 0 || !["off", "manual", "auto"].includes(loaded.config.mode);
		const mode = invalid ? "invalid" : (loaded.config.mode as "off" | "manual" | "auto");
		const pressureFraction =
			typeof loaded.config.adapter?.pressureFraction === "number" ? loaded.config.adapter.pressureFraction : 0.8;
		const toolReliefFraction =
			typeof loaded.config.adapter?.toolReliefFraction === "number"
				? loaded.config.adapter.toolReliefFraction
				: 0.65;
		const engine = invalid || mode === "off" ? "disabled" : "working_checkpoint";
		const info: CompactionInfo = {
			mode,
			engine,
			valid: !invalid,
			pressureFraction,
			toolReliefFraction,
			signature,
		};
		compactionCache.set(agentDir, { signature, info });
		return info;
	} catch {
		return {
			mode: "invalid",
			engine: "disabled",
			valid: false,
			pressureFraction: 0.8,
			toolReliefFraction: 0.65,
			signature: "error",
		};
	}
}

function readNotesSummary(
	agentDir: string | undefined,
	sessionId: string | null | undefined,
	branchLeaf: string | null,
	getBranch: () => readonly unknown[],
): CheckpointNoteSummary {
	const signature = checkpointNotesSignature(agentDir, sessionId);
	const key = `${agentDir ?? ""}\u0000${sessionId ?? ""}`;
	const existing = noteSummaryCache.get(key);
	if (existing && existing.signature === signature && existing.branchLeaf === branchLeaf) return existing.summary;
	let branchIds: ReadonlySet<string> | undefined;
	if (branchLeaf !== null) {
		try {
			branchIds = new Set(
				getBranch()
					.map((entry) =>
						entry && typeof entry === "object" && "id" in entry ? (entry as { id?: unknown }).id : undefined,
					)
					.filter((id): id is string => typeof id === "string"),
			);
		} catch {
			branchIds = undefined;
		}
	}
	const summary = summarizeCheckpointNotes(agentDir, sessionId, branchIds);
	noteSummaryCache.set(key, { signature, branchLeaf, summary });
	return summary;
}

function capacityFor(input: {
	window: number;
	reserveTokens: number;
	tokens: number | null;
	estimated: number | null;
	bodyTokens: number | null;
	autoEnabled: boolean;
	info: CompactionInfo;
	notes: CheckpointNoteSummary;
}): ContextUsageDisplay["capacity"] | undefined {
	if (!(input.window > 0) || !Number.isFinite(input.window)) return undefined;
	if (!(input.reserveTokens >= 0) || input.reserveTokens >= input.window) return undefined;
	const usable = input.window - input.reserveTokens;
	const body = Math.min(0.5 * usable, 250_000);
	const pressure = input.info.pressureFraction * usable;
	const toolRelief = input.info.toolReliefFraction * usable;
	const used = input.tokens ?? input.estimated;
	return {
		window: input.window,
		reserveTokens: input.reserveTokens,
		usableTokens: usable,
		bodyThresholdTokens: body,
		toolReliefThresholdTokens: toolRelief,
		pressureThresholdTokens: pressure,
		pressureFraction: input.info.pressureFraction,
		toolReliefFraction: input.info.toolReliefFraction,
		usedTokens: used,
		bodyTokens: input.bodyTokens,
		estimated: true,
		distanceToPressureTokens: used === null ? null : pressure - used,
		autoEnabled: input.autoEnabled,
		compactionMode: input.info.mode,
		engine: input.info.engine,
		notes: input.notes,
	};
}

function captureEnvironmentKey(
	model: AgentSession["model"] | undefined,
	activeToolNames: readonly string[],
	prompt: string,
) {
	return {
		modelKey: JSON.stringify([
			model?.provider ?? null,
			model?.id ?? null,
			(model as { api?: unknown } | undefined)?.api ?? null,
		]),
		toolsKey: [...activeToolNames].sort().join("\u0000"),
		promptHash: createHash("sha256")
			.update(String(prompt ?? ""))
			.digest("hex"),
	};
}

function measure(
	session: AgentSession,
	nextRequestModel = session.model,
	capture = latestContextRequestInfo(session)?.snapshot,
	branch = session.sessionManager.getBranch(),
	leaf = session.sessionManager.getLeafId(),
	activeToolNames = session.getActiveToolNames(),
	captureMatches = false,
) {
	const manager = session.sessionManager;
	// A retained request snapshot describes the last actual request; it is only
	// applied to the next-request estimate when branch leaf, model, tools and
	// system prompt are still the same. Otherwise compute from current state.
	const applied =
		capture && captureMatches && capture.leafId === leaf
			? applyRequestSnapshot({
					snapshot: capture,
					entries: branch,
					leafId: leaf,
					filterMessages: (messages) => messages,
				})
			: undefined;
	const messages = applied?.messages ?? manager.buildSessionProjection().messages;
	return computeUsage({
		snapshot: buildUsageSnapshot({
			systemPrompt: session.systemPrompt,
			options: {
				cwd: manager.getCwd(),
				selectedTools: activeToolNames,
				hiddenTools: capture?.hiddenTools ? [...capture.hiddenTools] : undefined,
			},
			allTools: session.getAllTools(),
			activeToolNames,
			messages,
			forcedPrompt: applied?.forcedPrompt,
			systemChanges: applied?.systemChanges,
		}),
		messages,
		nextRequestModel,
	});
}

/** Reprice the active projection for a new model without applying a previous provider's capture. */
export function estimateSwitchRequest(session: AgentSession, target: NonNullable<AgentSession["model"]>) {
	return measure(session, target).estimatedTokens;
}

/** Recompute on explicit open. Never retain raw entries in the shared sidebar cache. */
export function readMainCategory(session: AgentSession, id: string) {
	for (const category of measure(session).categories) {
		if (category.id === id) return category;
		if (category.id === "tool-output") {
			const child = category.children?.find((item) => item.id === id);
			if (child) return child;
		}
	}
	return undefined;
}

function bodyTokensFromCategories(categories: readonly { id: string; tokens: number }[]): number | null {
	let total = 0;
	let seen = false;
	for (const category of categories) {
		if (
			category.id === "user-messages" ||
			category.id === "assistant-messages" ||
			category.id === "assistant-thinking"
		) {
			total += category.tokens;
			seen = true;
		}
	}
	return seen ? total : null;
}

// An empty transcript reports zero before the first response, omitting the
// system prompt and tools. A positive kernel count already includes its baseline.
function reportedTokens(tokens: number | null | undefined) {
	return tokens != null && tokens > 0 ? tokens : null;
}

export function readFooterContextUsage(session: AgentSession) {
	const usage = getContextUsageCached(session);
	const tokens = reportedTokens(usage?.tokens);
	if (!session.model || tokens !== null) return { ...usage, estimated: false };
	const display = readContextUsageDisplay(session, cached.get(session)?.agentDirKey || undefined);
	return { contextWindow: display.window, tokens: display.estimatedTokens ?? null, estimated: true };
}

/** Read current-session context counts without returning a prompt, body, or tool arguments. */
export function readContextUsageDisplay(session: AgentSession, agentDir?: string): ContextUsageDisplay {
	const manager = session.sessionManager;
	const activeToolNames = session.getActiveToolNames();
	const activeTools = activeToolNames.join("\u0000");
	const leaf = manager.getLeafId();
	const model = session.model;
	const prompt = session.systemPrompt;
	const captureDetails = latestContextRequestInfo(session);
	const capture = captureDetails?.snapshot;
	const captureId = capture?.id;
	const captureAt = captureDetails?.capturedAt;
	const environment = captureEnvironmentKey(model, activeToolNames, prompt);
	const captureEnvironment = captureDetails?.environment ? JSON.stringify(captureDetails.environment) : "";
	const captureMatches =
		captureDetails?.environment !== undefined &&
		captureDetails.environment.modelKey === environment.modelKey &&
		captureDetails.environment.toolsKey === environment.toolsKey &&
		captureDetails.environment.promptHash === environment.promptHash;
	const compaction = readCompactionInfo(agentDir);
	const notesSummary = readNotesSummary(agentDir, manager.getSessionId(), leaf, () => manager.getBranch());
	const notesSignature = checkpointNotesSignature(agentDir, manager.getSessionId());
	let reserveTokens = 0;
	try {
		reserveTokens = Math.max(session.settingsManager.getCompactionReserveTokens(model), model?.maxTokens ?? 0);
	} catch {
		reserveTokens = 0;
	}
	const agentDirKey = agentDir ?? "";
	const now = performance.now();
	let data = cached.get(session);
	if (
		!data ||
		data.agentDirKey !== agentDirKey ||
		data.leaf !== leaf ||
		data.model !== model ||
		data.prompt !== prompt ||
		data.activeTools !== activeTools ||
		data.captureId !== captureId ||
		data.captureAt !== captureAt ||
		data.captureEnvironment !== captureEnvironment ||
		data.reserveTokens !== reserveTokens ||
		data.compactionSignature !== compaction.signature ||
		data.notesSignature !== notesSignature
	) {
		const branch = manager.getBranch();
		const usage = measure(session, model, capture, branch, leaf, activeToolNames, captureMatches);
		const reported = getContextUsageCached(session);
		const assistant = branch.findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
		const lastUsage =
			assistant?.type === "message" && assistant.message.role === "assistant" ? assistant.message.usage : undefined;
		const assistantMessage =
			assistant?.type === "message" && assistant.message.role === "assistant"
				? (assistant.message as { provider?: unknown; model?: unknown })
				: undefined;
		const previousModel =
			typeof assistantMessage?.provider === "string" &&
			typeof assistantMessage?.model === "string" &&
			model !== undefined &&
			(assistantMessage.provider !== model.provider || assistantMessage.model !== model.id);
		const reportedStale = typeof reported?.tokens === "number" && previousModel;
		const tokens = reportedStale ? null : reportedTokens(reported?.tokens);
		const breakKnown =
			lastUsage !== undefined &&
			typeof lastUsage.input === "number" &&
			typeof lastUsage.cacheRead === "number" &&
			typeof lastUsage.cacheWrite === "number";
		const usageBreakdown = {
			input: breakKnown ? lastUsage.input : null,
			cacheRead: breakKnown ? lastUsage.cacheRead : null,
			cacheWrite: breakKnown ? lastUsage.cacheWrite : null,
			known: breakKnown,
		};
		const totalInput = breakKnown ? lastUsage.input + lastUsage.cacheRead + lastUsage.cacheWrite : 0;
		const window = reported?.contextWindow ?? model?.contextWindow ?? 0;
		const guard = capture?.guard;
		const dispatch = guard?.status === "complete" ? guard.dispatch : undefined;
		const capturedAtValue = capture ? (captureAt ?? Date.now()) : undefined;
		const captureModelChanged = model
			? Boolean(captureDetails?.environment && captureDetails.environment.modelKey !== environment.modelKey) ||
				Boolean(dispatch !== undefined && (dispatch.provider !== model.provider || dispatch.model !== model.id))
			: false;
		const capacity =
			compaction.mode === "invalid"
				? undefined
				: capacityFor({
						window,
						reserveTokens,
						tokens,
						estimated: usage.estimatedTokens,
						bodyTokens: bodyTokensFromCategories(usage.categories),
						autoEnabled: session.autoCompactionEnabled,
						info: compaction,
						notes: notesSummary,
					});
		data = {
			agentDirKey,
			leaf,
			model,
			prompt,
			activeTools,
			captureId,
			...(captureAt === undefined ? {} : { captureAt }),
			captureEnvironment,
			reserveTokens,
			compactionSignature: compaction.signature,
			notesSignature,
			checkedAt: now,
			measured: {
				window,
				tokens,
				...(breakKnown && totalInput > 0
					? {
							lastInput: {
								tokens: totalInput,
								...(previousModel
									? { model: cleanLabel(`${assistantMessage?.provider}/${assistantMessage?.model}`) }
									: {}),
							},
							...(!previousModel ? { cachePercent: (lastUsage.cacheRead / totalInput) * 100 } : {}),
						}
					: {}),
				modelLabel: model ? cleanLabel(model.name ?? model.id) : undefined,
				categories: usage.categories.map(summarize),
				estimatedTokens: usage.estimatedTokens,
				reserveTokens,
				entries: branch.length,
				compactions: branch.filter((entry) => entry.type === "compaction").length,
				usageSource: tokens === null ? "local-estimate" : "kernel-estimate",
				...(previousModel ? { reportedStale: true } : {}),
				usageBreakdown,
				...(capture && capturedAtValue !== undefined
					? {
							captureInfo: {
								id: capture.id,
								capturedAt: capturedAtValue,
								ageMs: Math.max(0, Date.now() - capturedAtValue),
								guard: guard?.status ?? "unknown",
								leafId: capture.leafId,
								baselineMatchesCurrentLeaf: capture.leafId === leaf,
								matchesCurrentEnvironment: captureMatches,
								...(dispatch ? { provider: dispatch.provider, model: dispatch.model } : {}),
								...(captureModelChanged ? { modelChangedSinceCapture: true } : {}),
							},
						}
					: {}),
				...(capacity
					? { capacity }
					: {
							capacityError:
								window > 0 && reserveTokens >= window
									? "reserve consumes the context window"
									: compaction.mode === "invalid"
										? "invalid compaction configuration"
										: "context window unavailable",
						}),
			},
		};
		cached.set(session, data);
	} else if (model?.api === "pi-virtual" && now - data.checkedAt > 1_000) {
		const reported = getContextUsageCached(session);
		const window = reported?.contextWindow ?? model.contextWindow;
		const tokens = data.measured.reportedStale ? null : reportedTokens(reported?.tokens);
		const capacity =
			data.measured.capacity && window > 0
				? {
						...data.measured.capacity,
						window,
						usedTokens: tokens ?? data.measured.estimatedTokens ?? null,
						distanceToPressureTokens:
							(tokens ?? data.measured.estimatedTokens ?? null) === null
								? null
								: data.measured.capacity.pressureThresholdTokens -
									(tokens ?? data.measured.estimatedTokens ?? 0),
					}
				: data.measured.capacity;
		const measured: ContextUsageDisplay =
			data.measured.window === window && data.measured.tokens === tokens
				? data.measured
				: {
						...data.measured,
						window,
						tokens,
						usageSource: tokens === null ? "local-estimate" : "kernel-estimate",
						...(capacity ? { capacity } : {}),
					};
		data = { ...data, checkedAt: now, measured };
		cached.set(session, data);
	}
	const captured = capture
		? `Captured request #${capture.id} · ${capture.guard.status === "complete" ? "provider compared" : `diff ${capture.guard.status}`}`
		: undefined;
	if (data.measured.captured !== captured) {
		data = { ...data, measured: { ...data.measured, captured } };
		cached.set(session, data);
	}
	return data.measured;
}

/** A short-lived settings check keeps terminal redraws free of filesystem calls. */
export function createContextSettingsReader(agentDir: string | undefined) {
	let config = DEFAULT_CONFIG;
	let revision = "";
	let checkedUntil = 0;
	return () => {
		const now = performance.now();
		if (!agentDir || now < checkedUntil) return config;
		checkedUntil = now + 2_000;
		try {
			const path = getConfigFilePath(agentDir);
			const stat = lstatSync(path, { throwIfNoEntry: false });
			if (stat?.isFile() && stat.nlink === 1 && realpathSync(agentDir) === resolve(agentDir)) {
				const next = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
				if (next !== revision) {
					config = loadConfigFile(path).config;
					revision = next;
				}
				return config;
			}
		} catch {
			// Use local defaults when optional preferences are unavailable.
		}
		config = DEFAULT_CONFIG;
		revision = "";
		return config;
	};
}

interface ChildMessage {
	readonly role: string;
	readonly content?: unknown;
	readonly sections?: unknown;
	readonly summary?: unknown;
	readonly usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number };
}

/** Reconstruct the child sidebar from the active projection, without exporting
 * any child text. The reference treats each nonempty entry as one estimate unit;
 * this is deliberately independent of the worker request estimate and usage. */
export function readChildEntries(messages: readonly ChildMessage[]) {
	const counts = new Map<string, number>();
	let reported: ChildMessage["usage"];
	for (const message of messages) {
		const { role, content } = message;
		if (role === "assistant") reported = message.usage;
		const nonempty =
			typeof content === "string"
				? !!content
				: Array.isArray(content) &&
					content.some(
						(b) =>
							b?.type === "toolCall" ||
							(b?.type === "text" && b.text) ||
							(b?.type === "thinking" && (b.thinking || b.text)),
					);
		let id: string;
		switch (role) {
			case "system":
				if (!message.sections && !nonempty) continue;
				id = "system-prompt";
				break;
			case "user":
				if (!nonempty) continue;
				id = "user-messages";
				break;
			case "assistant":
				if (!nonempty) continue;
				id = "assistant-messages";
				break;
			case "toolResult":
				id = "tool-output";
				break;
			case "custom":
				id = "extensions";
				break;
			case "compactionSummary":
			case "branchSummary":
				if (!message.summary) continue;
				id = "compacted-data";
				break;
			default:
				continue;
		}
		counts.set(id, (counts.get(id) ?? 0) + 1);
	}
	const read = reported?.cacheRead ?? 0;
	const write = reported?.cacheWrite ?? 0;
	const input = (reported?.input ?? 0) + read + write;
	const total = reported?.totalTokens ?? 0;
	const tokens = reported ? (total > 0 ? total : input + (reported.output ?? 0)) : null;
	const cachePercent = (read > 0 || write > 0) && input > 0 ? Number(((read / input) * 100).toFixed(1)) : null;
	return (
		childEntryUsage({
			tokens,
			cachePercent,
			categories: Array.from(counts, ([id, itemCount]) => ({ id, itemCount })),
		}) ?? { tokens: null, cachePercent: null, categories: [] }
	);
}
