/**
 * pi-context-view - inspect what occupies the model context.
 *
 * Wherever Pi has a UI, structured capture publishes a snapshot of every request to
 * SnapshotStore, which keeps the latest one. Injections shows that request as it was sent;
 * Usage applies it to the current branch. In pi-clean the Usage dashboard lives in the
 * sidebar (panel id "context"), selectable and clickable, while an opened category renders
 * in the main area. `/context injections` remains a fullscreen inspector. On a Pi version
 * older than the supported one, it registers no lifecycle handlers, captures nothing, and
 * `/context` only reports the required version.
 */
import { join } from "node:path";

import {
	type BuildSystemPromptOptions,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	scopedTheme,
	type Theme,
	VERSION,
} from "@earendil-works/pi-coding-agent";
import { Key, matchesKey } from "@earendil-works/pi-tui";

import {
	getSidebarLayout,
	notifySidebarChanged,
	openSidebarPanel,
	registerSidebarSection,
} from "../sidebar-registry.ts";
import { SnapshotBuilder } from "./capture/builder.ts";
import { registerCapture } from "./capture/register.ts";
import {
	CONTEXT_COMMAND_DESCRIPTION,
	getContextArgumentCompletions,
	parseContextCommand,
	type RequestSnapshotResult,
	reportCommandMessage,
	reportCompactionInProgress,
	reportConfigDefaults,
	reportUnsupportedPi,
	reportViewUnavailable,
	resolveRequestSnapshot,
} from "./command.ts";
import { CompactionState, registerCompactionTracking } from "./compaction.ts";
import { CONFIG_FILE_NAME, type ConfigLoadResult, ConfigStore, writeConfigDefaults } from "./config.ts";
import { buildFallbackInjectionsSnapshot, buildInjectionsSnapshot } from "./injections.ts";
import { resolveNextRequestModel } from "./model-identity.ts";
import { isSupportedPiVersion } from "./pi-version.ts";
import { ProbeFilter, registerProbeFilter } from "./probe/filter.ts";
import { registerSilentProbe, SilentProbe } from "./probe/silent-probe.ts";
import { ProbeTrigger } from "./probe/trigger.ts";
import { createProbeView } from "./probe/view.ts";
import { applyRequestSnapshot } from "./projection.ts";
import { collectPromptSources } from "./prompt-additions.ts";
import { buildUsageSnapshot } from "./replay.ts";
import { readAutoCompactReserveTokens } from "./settings.ts";
import { type RequestSnapshot, SnapshotStore } from "./snapshot.ts";
import { type InjectionsViewInput, showInjectionsView } from "./ui/injections-view.ts";
import { isStepBackKey, isStepForwardKey } from "./ui/layout.ts";
import { renderUsageSidebar, usageSidebarCategories } from "./ui/usage-sidebar.ts";
import { showUsageCategoryView, showUsageView, type UsageViewInput } from "./ui/usage-view.ts";
import { InjectionsWebCard, PI_WEB_CLAIM_UI_EVENT, UsageWebCard, type WebCardClaim } from "./ui/web-card.ts";
import { computeUsage, toReportedUsage } from "./usage.ts";

/** Explicit host configuration; every filesystem entry point is supplied by the caller. */
export interface ContextViewHostOptions {
	/** Explicit Pi agent directory; never read from the process home or environment. */
	readonly agentDir: string;
	/** Explicit override file path; defaults to `<agentDir>/context-view.json`. */
	readonly configPath?: string;
	/** Injected snapshot store; defaults to a fresh per-host store. */
	readonly snapshots?: SnapshotStore;
	/** Injected configuration store; defaults to a store over the explicit config path. */
	readonly configStore?: ConfigStore;
	/** Pi version used for the supported-version gate; defaults to the running Pi version. */
	readonly version?: string;
}

/**
 * Extension factory with explicit filesystem inputs. Pi passes only `pi`; the host adapter
 * supplies `agentDir` and optionally `configPath`, `snapshots`, `configStore`, and `version`.
 */
export function createContextViewHost(pi: ExtensionAPI, options: ContextViewHostOptions): void {
	const agentDir = requireExplicitAgentDir(options);
	const configPath = resolveConfigPath(options, agentDir);
	const snapshots = options.snapshots ?? new SnapshotStore();
	const configStore = options.configStore ?? new ConfigStore(configPath);
	const version = options.version ?? VERSION;

	const probeFilter = new ProbeFilter();
	const probe = new SilentProbe(probeFilter);
	const probeView = createProbeView(probeFilter, probe);
	const compaction = new CompactionState();
	const trigger = new ProbeTrigger({ pi, probe, snapshots, compaction, agentDir });
	const supported = isSupportedPiVersion(version);
	// Pi Web draws a claimed view with its card (ui/web-card.ts); other hosts have no listener
	const claimWebCard = (claim: WebCardClaim) => pi.events.emit(PI_WEB_CLAIM_UI_EVENT, claim);

	let latestCtx: ExtensionContext | null = null;
	let latestPromptOptions: BuildSystemPromptOptions | undefined;
	let sidebarInput: UsageViewInput | undefined;
	let sidebarInputKey = "";
	let sidebarDirty = true;
	let selectedCategoryId: string | undefined;
	let pendingRevealLine: number | undefined;
	let lastSidebarRender: ReturnType<typeof renderUsageSidebar> | undefined;
	let sidebarRenderCache:
		| {
				input: UsageViewInput;
				width: number;
				selectedCategoryId: string | undefined;
				theme: Theme;
				result: ReturnType<typeof renderUsageSidebar>;
		  }
		| undefined;
	let detailSession:
		| {
				categoryId: string;
				switchCategory(categoryId: string): boolean;
				close(): void;
		  }
		| undefined;
	let unsubscribeSnapshots: (() => void) | undefined;

	function markSidebarDirty(): void {
		sidebarDirty = true;
		notifySidebarChanged();
	}

	function ensureSnapshotSubscription(): void {
		if (unsubscribeSnapshots !== undefined) return;
		unsubscribeSnapshots = snapshots.subscribe(() => {
			sidebarDirty = true;
			notifySidebarChanged();
		});
	}

	function promptOptionsForSidebar(
		ctx: ExtensionContext,
		snapshot: RequestSnapshot | undefined,
	): BuildSystemPromptOptions {
		if (latestPromptOptions !== undefined) return latestPromptOptions;
		return {
			cwd: ctx.cwd,
			...(snapshot?.hiddenTools === undefined ? {} : { hiddenTools: [...snapshot.hiddenTools] }),
		};
	}

	/** Build the Usage input shared by the sidebar panel and the fullscreen fallback. */
	function buildUsageInput(
		ctx: ExtensionContext,
		options: BuildSystemPromptOptions,
		snapshot: RequestSnapshot | undefined,
		loadedConfig: ConfigLoadResult,
		probingDisabled: boolean,
	): UsageViewInput {
		const { messages, branchMessages, systemChanges, forcedPrompt } = applyRequestSnapshot({
			snapshot,
			entries: ctx.sessionManager.getEntries(),
			leafId: ctx.sessionManager.getLeafId(),
			filterMessages: (projected) => probeView.filterMessages(projected),
		});
		const current = buildUsageSnapshot({
			messages,
			systemChanges,
			forcedPrompt,
			systemPrompt: ctx.getSystemPrompt(),
			options,
			allTools: pi.getAllTools(),
			activeToolNames: pi.getActiveTools(),
			promptSources: collectPromptSources(pi.getAllTools(), pi.getCommands()),
		});

		return {
			usage: computeUsage({
				snapshot: current,
				messages,
				reported: toReportedUsage(ctx.getContextUsage()),
				modelLabel: ctx.model?.id,
				// Pi's routed-model lookup reads its session messages, not the request's changes
				nextRequestModel: resolveNextRequestModel(ctx.model, branchMessages),
				autoCompactReserveTokens: readAutoCompactReserveTokens(pi, ctx.model),
			}),
			probingDisabled,
			// Reported inside the view: a notification would stay hidden behind the fullscreen overlay
			notices: loadedConfig.warnings,
			categoryColors: loadedConfig.config.categoryColors,
			mapSize: loadedConfig.config.mapSize,
		};
	}

	function sidebarInputKeyFor(ctx: ExtensionContext, snapshot: RequestSnapshot | undefined): string {
		const entries = ctx.sessionManager.getEntries();
		const reported = ctx.getContextUsage();
		return [
			ctx.cwd,
			ctx.model?.provider ?? "",
			ctx.model?.id ?? "",
			ctx.sessionManager.getLeafId() ?? "",
			entries.length,
			snapshot?.id ?? 0,
			snapshot?.origin ?? "",
			reported?.tokens ?? "",
			reported?.contextWindow ?? "",
			reported?.percent ?? "",
			ctx.getSystemPrompt().length,
		].join("|");
	}

	function ensureSidebarInput(ctx: ExtensionContext): UsageViewInput | undefined {
		try {
			const snapshot = snapshots.latest();
			const key = sidebarInputKeyFor(ctx, snapshot);
			if (!sidebarDirty && sidebarInput !== undefined && sidebarInputKey === key) return sidebarInput;
			const loadedConfig = configStore.load();
			const options = promptOptionsForSidebar(ctx, snapshot);
			const input = buildUsageInput(ctx, options, snapshot, loadedConfig, snapshot === undefined);
			sidebarInput = input;
			sidebarInputKey = key;
			sidebarDirty = false;
			return input;
		} catch {
			return undefined;
		}
	}

	function currentSelectedCategory(ctx: ExtensionContext): { id: string; index: number; count: number } | undefined {
		const input = ensureSidebarInput(ctx);
		if (input === undefined) return undefined;
		const categories = usageSidebarCategories(input.usage);
		if (categories.length === 0) return undefined;
		let index =
			selectedCategoryId === undefined ? -1 : categories.findIndex((category) => category.id === selectedCategoryId);
		if (index < 0) index = 0;
		return { id: categories[index]!.id, index, count: categories.length };
	}

	async function openCategoryDetail(categoryId: string): Promise<void> {
		const ctx = latestCtx;
		if (ctx === null || !ctx.hasUI) return;
		if (detailSession !== undefined) {
			if (detailSession.switchCategory(categoryId)) {
				detailSession.categoryId = categoryId;
				return;
			}
			const stale = detailSession;
			detailSession = undefined;
			stale.close();
		}
		const input = ensureSidebarInput(ctx);
		if (input === undefined) return;
		if (!usageSidebarCategories(input.usage).some((category) => category.id === categoryId)) return;
		let sessionRef: { categoryId: string; switchCategory(categoryId: string): boolean; close(): void } | undefined;
		try {
			const layout = getSidebarLayout();
			const overlayOptions =
				layout?.splitActive === true
					? { width: layout.chatColumns, maxHeight: layout.rows, anchor: "top-left" as const, margin: 0 }
					: undefined;
			const opened = await showUsageCategoryView(ctx, input, categoryId, overlayOptions, undefined, (controls) => {
				sessionRef = {
					categoryId,
					switchCategory: controls.openCategory,
					close: controls.close,
				};
				detailSession = sessionRef;
			});
			if (!opened) ctx.ui.notify("Context category view is not available in this mode.", "warning");
		} catch {
			ctx.ui.notify("Cannot open context category view.", "error");
		} finally {
			if (sessionRef !== undefined && detailSession === sessionRef) detailSession = undefined;
			notifySidebarChanged();
		}
	}

	function handleSidebarInput(data: string, _context: unknown): boolean {
		const ctx = latestCtx;
		if (ctx === null) return false;
		if (matchesKey(data, Key.enter)) {
			const selected = currentSelectedCategory(ctx);
			if (selected === undefined) return false;
			selectedCategoryId = selected.id;
			void openCategoryDetail(selected.id);
			return true;
		}
		const step = isStepBackKey(data) ? -1 : isStepForwardKey(data) ? 1 : 0;
		if (step === 0) return false;
		const selected = currentSelectedCategory(ctx);
		if (selected === undefined) return false;
		const nextIndex = Math.min(selected.count - 1, Math.max(0, selected.index + step));
		const categories = usageSidebarCategories(ensureSidebarInput(ctx)!.usage);
		const nextId = categories[nextIndex]!.id;
		if (nextId !== selectedCategoryId) {
			pendingRevealLine = lineForCategory(nextId);
			selectedCategoryId = nextId;
			notifySidebarChanged();
		}
		return true;
	}

	function lineForCategory(categoryId: string): number | undefined {
		const hitMap = lastSidebarRender?.hitMap;
		if (hitMap === undefined) return undefined;
		let first: number | undefined;
		for (const [line, id] of hitMap) {
			if (id !== categoryId) continue;
			if (first === undefined || line < first) first = line;
		}
		return first;
	}

	function handleSidebarClick(event: { row: number; x: number }, _context: unknown): boolean {
		const categoryId = lastSidebarRender?.hitMap.get(event.row);
		if (categoryId === undefined) return false;
		if (selectedCategoryId !== categoryId) {
			selectedCategoryId = categoryId;
			notifySidebarChanged();
		}
		void openCategoryDetail(categoryId);
		return true;
	}

	/**
	 * Open Injections on the latest request snapshot, or on the pi-native fallback
	 * without one. Resolves `false` when the host showed no view.
	 */
	async function openInjections(
		ctx: ExtensionCommandContext,
		latest: RequestSnapshotResult,
		loadedConfig: ConfigLoadResult,
	): Promise<boolean> {
		if (latest.type !== "snapshot") {
			return showInjections(ctx, {
				snapshot: buildFallbackInjectionsSnapshot({
					systemPrompt: ctx.getSystemPrompt(),
					options: ctx.getSystemPromptOptions(),
					allTools: pi.getAllTools(),
					activeToolNames: pi.getActiveTools(),
					promptSources: collectPromptSources(pi.getAllTools(), pi.getCommands()),
				}),
				requestMissing: latest.type === "missing",
				probingDisabled: latest.type === "unprobed",
				notices: loadedConfig.warnings,
			});
		}

		const snapshot = latest.snapshot;

		return showInjections(ctx, {
			snapshot: buildInjectionsSnapshot({
				snapshot,
				entries: ctx.sessionManager.getEntries(),
				filterMessages: (messages) => probeView.filterMessages(messages),
				options: ctx.getSystemPromptOptions(),
				allTools: pi.getAllTools(),
				promptSources: collectPromptSources(pi.getAllTools(), pi.getCommands()),
				systemPrompt: ctx.getSystemPrompt(),
				activeToolNames: pi.getActiveTools(),
			}),
			probe: snapshot.origin === "synthetic-probe",
			guard: snapshot.guard,
			notices: loadedConfig.warnings,
		});
	}

	/** Open Injections, offering Pi Web its card. */
	function showInjections(ctx: ExtensionCommandContext, input: InjectionsViewInput): Promise<boolean> {
		return showInjectionsView(ctx, input, (theme) => claimWebCard(new InjectionsWebCard(input, theme).claim()));
	}

	/**
	 * Open Usage fullscreen on the current branch with the latest request snapshot's
	 * changes applied. Resolves `false` when the host showed no view. Used as the
	 * fallback when the sidebar host is unavailable.
	 */
	async function openUsage(
		ctx: ExtensionCommandContext,
		latest: RequestSnapshotResult,
		loadedConfig: ConfigLoadResult,
	): Promise<boolean> {
		const input = buildUsageInput(
			ctx,
			ctx.getSystemPromptOptions(),
			latest.type === "snapshot" ? latest.snapshot : undefined,
			loadedConfig,
			latest.type === "unprobed",
		);
		const opened = await showUsageView(ctx, input, (theme) => claimWebCard(new UsageWebCard(input, theme).claim()));

		return opened;
	}

	pi.registerCommand("context", {
		description: CONTEXT_COMMAND_DESCRIPTION,
		getArgumentCompletions: getContextArgumentCompletions,
		handler: async (args, ctx) => {
			// Every form, config included, would describe a lifecycle this Pi does not have
			if (!supported) {
				reportUnsupportedPi(ctx, version);
				return;
			}

			const command = parseContextCommand(args);
			if (command.type === "invalid") {
				reportCommandMessage(ctx, command.message, "error");
				return;
			}
			// Writing the defaults needs no UI, so it stays available in every run mode
			if (command.type === "config") {
				reportConfigDefaults(ctx, writeConfigDefaults(configPath));
				return;
			}
			// Pi's mode says nothing about hosts that render custom components outside
			// its TUI; without any UI, no view can open
			if (!ctx.hasUI) {
				reportViewUnavailable(ctx, command.view);
				return;
			}
			if (compaction.isActive) {
				reportCompactionInProgress(ctx, command.view);
				return;
			}

			// Local PhysGo policy: /context usage lives in the sidebar Context panel.
			if (command.view === "usage") {
				const status = openSidebarPanel("context", { focus: true });
				if (status === "opened") {
					sidebarDirty = true;
					notifySidebarChanged();
					return;
				}
				if (status === "disabled") {
					reportCommandMessage(
						ctx,
						"Context panel is disabled in /sidebar. Enable it in /sidebar to show context usage.",
						"warning",
					);
					return;
				}
				// No sidebar host mounted: keep the standalone fullscreen usage view as fallback.
			}

			// Loaded only when a view opens: the factory also runs where no view can
			const loadedConfig = configStore.load();
			// Local PhysGo policy: never run the silent probe, regardless of config.
			const latest = await resolveRequestSnapshot(snapshots, trigger, ctx, false);
			// Compaction can start while waiting for idle; refuse instead of showing its fallback
			if (compaction.isActive) {
				reportCompactionInProgress(ctx, command.view);
				return;
			}

			const opened =
				command.view === "injections"
					? await openInjections(ctx, latest, loadedConfig)
					: await openUsage(ctx, latest, loadedConfig);
			// Pi's RPC mode has a UI but returns from `custom()` without calling the factory
			if (!opened) reportViewUnavailable(ctx, command.view);
		},
	});

	// Older Pi lacks events the capture and the probe rely on, so observe nothing there
	if (!supported) return;

	// Probe layer first: ProbeFilter's context_with_system handler must run before capture's
	registerProbeFilter(pi, probeFilter);
	registerSilentProbe(pi, probe);
	registerCapture(pi, probeView, new SnapshotBuilder(snapshots));
	registerCompactionTracking(pi, compaction);

	// Sidebar Context panel: the Usage dashboard is a read-only section that owns
	// only its selection; opened categories render in the main area via overlays.
	registerSidebarSection({
		id: "context.usage",
		panelId: "context",
		panelTitle: "Context",
		panelOrder: 20,
		order: 10,
		render({ width, theme }) {
			theme = scopedTheme(theme, "context.sidebar");
			if (latestCtx === null) {
				return [
					` ${theme.fg("text", theme.bold("Context Usage"))}`,
					` ${theme.fg("dim", "Waiting for session data…")}`,
				];
			}
			const input = ensureSidebarInput(latestCtx);
			if (input === undefined) {
				return [
					` ${theme.fg("text", theme.bold("Context Usage"))}`,
					` ${theme.fg("dim", "Context usage unavailable.")}`,
				];
			}
			const cache = sidebarRenderCache;
			let result: ReturnType<typeof renderUsageSidebar>;
			if (
				cache !== undefined &&
				cache.input === input &&
				cache.width === width &&
				cache.selectedCategoryId === selectedCategoryId &&
				cache.theme === theme
			) {
				result = cache.result;
			} else {
				result = renderUsageSidebar({
					input,
					width,
					theme: theme as never,
					selectedCategoryId,
				});
				sidebarRenderCache = {
					input,
					width,
					selectedCategoryId: result.selectedCategoryId,
					theme: theme as never,
					result,
				};
			}
			if (result.selectedCategoryId !== selectedCategoryId) {
				selectedCategoryId = result.selectedCategoryId;
			}
			lastSidebarRender = result;
			return result.lines;
		},
		handleInput: handleSidebarInput,
		handleClick: handleSidebarClick,
		revealLine() {
			const line = pendingRevealLine;
			pendingRevealLine = undefined;
			return line;
		},
		allowModalInteraction() {
			return detailSession !== undefined;
		},
	});

	pi.on("session_start", (_event, ctx) => {
		latestCtx = ctx;
		latestPromptOptions = undefined;
		sidebarInput = undefined;
		sidebarInputKey = "";
		sidebarDirty = true;
		selectedCategoryId = undefined;
		pendingRevealLine = undefined;
		lastSidebarRender = undefined;
		sidebarRenderCache = undefined;
		detailSession = undefined;
		ensureSnapshotSubscription();
		notifySidebarChanged();
	});

	pi.on("session_tree", (_event, ctx) => {
		latestCtx = ctx;
		markSidebarDirty();
	});

	pi.on("before_agent_start", (event, ctx) => {
		latestCtx = ctx;
		latestPromptOptions = {
			...event.systemPromptOptions,
			hiddenTools: [...(event.systemPromptOptions.hiddenTools ?? [])],
		};
		markSidebarDirty();
	});

	const onSessionEvent = pi.on as unknown as (
		event: string,
		handler: (event: unknown, ctx: ExtensionContext) => void,
	) => void;
	for (const event of ["turn_end", "agent_end", "agent_settled", "model_select", "session_compact"] as const) {
		onSessionEvent(event, (_event, ctx) => {
			latestCtx = ctx;
			markSidebarDirty();
		});
	}

	pi.on("session_shutdown", () => {
		unsubscribeSnapshots?.();
		unsubscribeSnapshots = undefined;
		latestCtx = null;
		latestPromptOptions = undefined;
		sidebarInput = undefined;
		sidebarInputKey = "";
		sidebarDirty = true;
		selectedCategoryId = undefined;
		pendingRevealLine = undefined;
		lastSidebarRender = undefined;
		sidebarRenderCache = undefined;
		detailSession = undefined;
		snapshots.clear();
	});
}

function requireExplicitAgentDir(options: ContextViewHostOptions): string {
	const agentDir = options?.agentDir;
	if (typeof agentDir !== "string" || agentDir.trim().length === 0) {
		throw new Error("ContextViewHost requires an explicit non-empty agentDir.");
	}
	return agentDir;
}

function resolveConfigPath(options: ContextViewHostOptions, agentDir: string): string {
	const configPath = options.configPath ?? join(agentDir, CONFIG_FILE_NAME);
	if (typeof configPath !== "string" || configPath.trim().length === 0) {
		throw new Error("ContextViewHost configPath must be a non-empty string when provided.");
	}
	return configPath;
}

export default createContextViewHost;
