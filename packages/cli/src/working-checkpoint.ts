import { lstatSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { isContextOverflow, type Usage } from "@earendil-works/pi-ai";
import {
	buildContextAdvisory,
	buildContextViews,
	configToAdapterOptions,
	getCompactionConfigPath,
	handleWorkingCheckpointCompaction,
	loadCompactionConfig,
} from "@physgo/compaction";
import type { RuntimeOptions } from "@physgo/runtime";
import { prepareCheckpointNote } from "./checkpoint-notes.ts";

type Session = Parameters<NonNullable<RuntimeOptions["onSessionReady"]>>[0];
type Checkpoint = NonNullable<RuntimeOptions["checkpoint"]>;

// Only restore a rejected user submission when no tools ran. The final
// assistant message supersedes an overflow that was recovered automatically.
export function watchRejectedInput(session: Session, restore: () => void): () => void {
	let usedTool = false;
	let rejected = false;
	return session.subscribe((event) => {
		if (event.type === "tool_execution_start") usedTool = true;
		if (event.type === "message_end" && event.message.role === "assistant")
			rejected = event.message.stopReason === "error" && isContextOverflow(event.message);
		if (event.type === "agent_settled" && rejected && !usedTool && !event.aborted) {
			rejected = false;
			restore();
		}
	});
}

function readProfile(agentDir: string) {
	const filePath = getCompactionConfigPath(agentDir);
	const file = lstatSync(filePath, { throwIfNoEntry: false });
	if (file && (!file.isFile() || file.nlink !== 1)) return null;
	return loadCompactionConfig({ filePath });
}

function readSettings(agentDir: string) {
	const loaded = readProfile(agentDir);
	if (!loaded) return null;
	return loaded.warnings.length ? null : loaded;
}

// The kernel retains the transaction lock, append, and projection refresh.
// The adapter only sees snapshots and a bounded completion on the selected model.
export function workingCheckpoint(agentDir: string, current: () => Session, includeNotes = true): Checkpoint {
	return async (event, schedule, report) => {
		const cancel = (code: string) => {
			report("cancel", code);
			return { cancel: true };
		};
		try {
			const loaded = readSettings(agentDir);
			if (!loaded) return cancel("config-invalid");
			const { config } = loaded;
			if (schedule && config.mode !== "auto") return cancel("mode-changed");
			const session = current();
			const model = session.model;

			const manager = session.sessionManager;
			const sid = manager.getSessionId();
			const leaf = manager.getLeafId();
			const canCommit = () => {
				try {
					return (
						!event.signal.aborted &&
						session.model === model &&
						manager.getLeafId() === leaf &&
						manager.getSessionId() === sid &&
						session.pendingMessageCount === 0 &&
						isDeepStrictEqual(readSettings(agentDir), loaded)
					);
				} catch {
					return false;
				}
			};
			if (config.mode === "off") return cancel("disabled");
			if (!config.handledReasons.includes(event.reason)) return cancel("manual-only");
			if (!model) return cancel("model-unavailable");
			let noteId: string | undefined;
			let noteWarning: string | undefined;
			if (includeNotes) {
				try {
					const prepared = prepareCheckpointNote({
						agentDir,
						sessionId: sid,
						branch: manager.getBranch(),
						branchLeafId: leaf,
						model: { provider: model.provider, id: model.id },
						now: Date.now(),
					});
					if (prepared.ok && prepared.note) noteId = prepared.note.id;
					else
						noteWarning =
							prepared.error ?? (prepared.warnings.join("; ") || "checkpoint note preparation failed");
					if (prepared.warnings.length > 0 && !noteWarning) noteWarning = prepared.warnings.join("; ");
				} catch (error) {
					noteWarning = error instanceof Error ? error.message : String(error);
				}
			}
			const { signal, ...input } = event;
			const snapshot = { ...structuredClone(input), signal };
			const ctx = {
				model,
				sessionRecall: session.getActiveToolNames().includes("session_recall"),
				hasPendingMessages: () => session.pendingMessageCount > 0,
				sessionManager: {
					getBranch: () => manager.getBranch(),
					getSessionId: () => manager.getSessionId(),
					getLeafId: () => manager.getLeafId(),
					buildSessionProjection: () => manager.buildSessionProjection(),
				},
			};
			const reasoningEffort = clampAdapterThinkingLevel(model, session.thinkingLevel);
			const result = await handleWorkingCheckpointCompaction(snapshot, ctx, {
				...configToAdapterOptions(config, { explicitAdapterFields: loaded.explicitAdapterFields ?? [] }),
				...(reasoningEffort ? { completeOptions: { reasoningEffort } } : {}),
				complete: (_model, context, options) => session.modelRuntime.complete(model, context, options),
			});
			if (!result) return cancel("adapter-undefined");
			if (!canCommit()) return cancel("snapshot-changed");
			if ("cancel" in result) {
				const planReason = result.diagnostics
					.map((entry) => (entry.details as { planReason?: unknown } | undefined)?.planReason)
					.find((reason): reason is string => typeof reason === "string");
				return cancel(planReason ?? result.reason);
			}
			const { summary, firstKeptEntryId, tokensBefore, details, usage } = result.compaction;
			if (
				!summary?.trim() ||
				!Number.isSafeInteger(tokensBefore) ||
				tokensBefore < 0 ||
				!event.branchEntries.some((e) => e.id === firstKeptEntryId)
			)
				return cancel("adapter-invalid-result");
			return {
				canCommit,
				compaction: {
					summary,
					firstKeptEntryId,
					tokensBefore,
					details: {
						...details,
						...schedule,
						...(noteId ? { workingCheckpointNoteId: noteId } : {}),
						...(noteWarning ? { workingCheckpointNoteWarning: noteWarning } : {}),
					},
					...(usage ? { usage: usage as Usage } : {}),
				},
			};
		} catch {
			return cancel("internal-error");
		}
	};
}

const ADAPTER_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * Mirror Pi's clampThinkingLevel for adapter direct complete() calls. The
 * session's thinking level is otherwise only applied to the agent loop and
 * Pi native summarization; adapter Working Checkpoint calls go through
 * modelRegistry.complete and need explicit reasoningEffort.
 */
export function clampAdapterThinkingLevel(model: any, level: unknown): string | null {
	if (typeof level !== "string" || !ADAPTER_THINKING_LEVELS.includes(level)) return null;
	if (!model || typeof model !== "object") return level === "off" ? null : level;
	if (model.reasoning !== true) return null;
	const map = model.thinkingLevelMap && typeof model.thinkingLevelMap === "object" ? model.thinkingLevelMap : {};
	const available = ADAPTER_THINKING_LEVELS.filter((candidate) => {
		const mapped = map[candidate];
		if (mapped === null) return false;
		if (candidate === "xhigh" || candidate === "max") return mapped !== undefined;
		return true;
	});
	if (available.length === 0) return null;
	const resolved = available.includes(level)
		? level
		: (() => {
				const idx = ADAPTER_THINKING_LEVELS.indexOf(level);
				for (let i = idx; i < ADAPTER_THINKING_LEVELS.length; i += 1) {
					if (available.includes(ADAPTER_THINKING_LEVELS[i])) return ADAPTER_THINKING_LEVELS[i];
				}
				for (let i = idx - 1; i >= 0; i -= 1) {
					if (available.includes(ADAPTER_THINKING_LEVELS[i])) return ADAPTER_THINKING_LEVELS[i];
				}
				return available[0];
			})();
	return resolved === "off" ? null : resolved;
}

// From the default compaction plugin's read-only status. Only compute at session/turn
// boundaries, never as part of the editor's render loop or the write transaction.
function formatNumber(value: unknown): string {
	return typeof value === "number" && Number.isFinite(value) ? String(Math.round(value)) : "?";
}
export function compactionFooter(agentDir: string, session: Session): string | undefined {
	try {
		const loaded = readProfile(agentDir);
		if (!loaded) return;
		const views = buildContextViews({
			sessionManager: session.sessionManager,
			getContextUsage: () => session.getContextUsage(),
		});
		const contextWindow = views.providerUsage.contextWindow ?? session.model?.contextWindow;
		let reserveTokens: number | undefined;
		try {
			reserveTokens = session.settingsManager.getCompactionReserveTokens(session.model);
		} catch {
			reserveTokens = undefined;
		}
		const advisory = buildContextAdvisory({
			...views,
			contextWindow,
			...(reserveTokens === undefined ? {} : { reserveTokens }),
			options: {
				pressureFraction: loaded.config.adapter?.pressureFraction,
				toolReliefFraction: loaded.config.adapter?.toolReliefFraction,
			},
		});
		const mode = loaded.config.mode;
		const handled = loaded.config.handledReasons.length > 0 ? loaded.config.handledReasons.join(",") : "none";
		const provider = views?.providerUsage ?? null;
		const providerDisplay =
			provider &&
			provider.unknown !== true &&
			typeof provider.displayTotal === "string" &&
			provider.displayTotal.length > 0
				? provider.displayTotal
				: "?";
		const active = views?.activeProjection ?? null;
		const activeTokens = active && active.unknown !== true ? (active.tokens ?? null) : null;
		const totalDisplay =
			advisory && typeof advisory.total === "number" && Number.isFinite(advisory.total)
				? formatNumber(advisory.total)
				: "?";
		const thresholds = advisory?.thresholds ?? null;
		const bDisplay = thresholds?.valid === true ? formatNumber(thresholds.B) : "?";
		const rDisplay = thresholds?.valid === true ? formatNumber(thresholds.R) : "?";
		const pDisplay = thresholds?.valid === true ? formatNumber(thresholds.P) : "?";
		const primaryRaw = advisory?.primaryCode;
		const primary = advisory?.status === "unknown" || primaryRaw === "unknown" || !primaryRaw ? "?" : primaryRaw;
		const modeDisplay = mode === "off" ? "off(disabled)" : mode;
		const warningMarker = loaded.warnings.length > 0 ? " config-warning" : "";
		return `compaction mode=${modeDisplay} handled=${handled} usage=${providerDisplay} total=${totalDisplay} T_text=${formatNumber(activeTokens?.tText)} T_tool=${formatNumber(activeTokens?.tTool)} B=${bDisplay} R=${rDisplay} P=${pDisplay} primary=${primary}${warningMarker} (estimated; read-only)`;
	} catch {
		return undefined;
	}
}
