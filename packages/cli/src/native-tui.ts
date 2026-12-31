import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import type { AgentSession, RpcCommand, ScopedModel } from "@earendil-works/pi-coding-agent";
import { copyToClipboard, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import type { Terminal } from "@earendil-works/pi-tui";
import { effectiveAskUserRecordStatus, summarizeAskUserRecords } from "@physgo/ask-user";
import { type BackgroundFeature, type BackgroundFeatureOptions, BackgroundManager } from "@physgo/background";
import { dryRunCardPlan, loadCompactionConfig } from "@physgo/compaction";
import type {
	DecisionPort,
	NotificationPort,
	QuestionPort,
	RuntimeEvent,
	SessionBranchEntry,
	ToolApprovalPort,
} from "@physgo/contracts";
import { type GoalFeature, loadGoalState } from "@physgo/goal";
import { type Runtime, redactRuntimeErrorText } from "@physgo/runtime";
import { readTodos } from "@physgo/todo";
import { createAccountStore } from "./accounts.ts";
import { createRuntimeHost, type RuntimeHost, type RuntimeHostOptions } from "./host.ts";
import { estimateSwitchRequest } from "./interactive/context-usage.ts";
import type { ImageClipboard, ImageSubmission } from "./interactive/image-drafts.ts";
import { permissionStatus, sessionGrantLines } from "./interactive/permission-status.ts";
import { createProductTerminal } from "./interactive/terminal.ts";
import { stripAnsi } from "./interactive/utils.ts";
import { createInteractiveView } from "./interactive/view.ts";
import {
	kernelCommands,
	resolveSkill,
	runKernelCommand,
	skillAliases,
	unknownWorkflowCommand,
} from "./kernel-commands.ts";
import { inputBudget, loadManagedSettings } from "./managed-settings.ts";
import { type ManagedSupportUI, runSupportCommand } from "./managed-support.ts";
import { isProfileCommand, type ProfileUI, profileCommands, runProfileCommand } from "./product-profile.ts";
import { resolveProviderModelRuntime } from "./provider-config.ts";
import { SESSION_ID_PATTERN, sessionSideContent } from "./session-browser.ts";
import { bySessionOrder } from "./session-commands.ts";
import {
	hasSessionChanged,
	type ModelSelection,
	modelSelectionFromBranch,
	SessionContextStore,
	type SessionFileFingerprint,
	sessionFileFingerprint,
} from "./session-context-state.ts";
import { sessionForeground } from "./session-foreground.ts";
import { rememberOriginals } from "./session-image.ts";
import {
	openProductSession,
	openSessionManagerForAction,
	openSessionMessageFork,
	openSessionTreePoint,
	removeCandidateSessionFile,
	resolveSessionPoint,
	type SessionLifecycleAction,
} from "./session-lifecycle.ts";
import { acquireSessionWriteLock, type SessionLockLease } from "./session-lock.ts";
import {
	buildSessionReturnSummary,
	type ReturnSummaryCurrent,
	type ReturnSummaryState,
} from "./session-return-summary.ts";
import { cloneSession, exportSession, importSession } from "./session-transfer.ts";
import { inspectDraftAttachments, missingDraftAttachments, SessionUiStore } from "./session-ui-state.ts";
import { hintReview, prepareReview, prepareSave, scopeDetails, stateWork } from "./state-work.ts";
import { watchRejectedInput } from "./working-checkpoint.ts";

/** Explicit product-role tool allowlist for the native TUI host (least privilege). */
export const DEFAULT_TUI_TOOLS = ["todo_write", "read"] as const;

export interface NativeTuiOptions {
	readonly cwd: string;
	readonly agentDir: string;
	readonly homeDir: string;
	readonly tmpDir: string;
	readonly fauxReply?: string;
	readonly minimalTools?: boolean;
	readonly workflowWorker?: boolean;
	readonly useModelForAgents?: boolean;
	/** Explicit product tool selection; defaults to `DEFAULT_TUI_TOOLS` (never all tools). */
	readonly tools?: readonly string[];
	/** Optional live provider selection using explicit agentDir models.json/auth.json. */
	readonly provider?: string;
	readonly model?: string;
	readonly scopedModels?: readonly ScopedModel[];
	readonly verbose?: boolean;
	readonly useTheme?: string;
	readonly tuiMode?: "fullscreen" | "regular";
	readonly thinkingLevel?: AgentSession["thinkingLevel"];
	/** Optional persisted session lifecycle action (explicit agentDir/sessions). */
	readonly sessionAction?: SessionLifecycleAction;
	readonly noSession?: boolean;
	readonly sessionName?: string;
	readonly sessionId?: string;
	readonly parentSessionId?: string;
	readonly terminal?: Terminal;
	readonly copyText?: (text: string) => Promise<void>;
	readonly readImage?: ImageClipboard;
	/** Optional injected clock for deterministic dialog guard tests. */
	readonly now?: () => number;
	readonly env?: NodeJS.ProcessEnv;
	readonly hostOverrides?: Omit<RuntimeHostOptions, "cwd" | "agentDir" | "homeDir" | "tmpDir" | "env" | "session">;
}

export interface InteractionView extends Partial<ProfileUI> {
	reloadKeybindings?(): Promise<void>;
	preparePresentation?(): Promise<void>;
	supportNative?(run: (ui: ManagedSupportUI, signal: AbortSignal) => Promise<void>): Promise<void>;
	showContextInjections?: import("./interactive/context-injections.ts").ShowContextInjections;
	selectThinkingNative?(): Promise<import("./kernel-commands.ts").ThinkingChoice | undefined>;
	portsForGeneration(generation: number): {
		approvalPort: ToolApprovalPort;
		decisionPort: DecisionPort;
		questionPort: QuestionPort;
		notificationPort: NotificationPort;
	};
	bind(host: RuntimeHost, session: AgentSession, label?: string): void;
	event(event: RuntimeEvent): void;
	line(text: string): void;
	clear(): void;
	prompt?(text: string): void;
	showBash?(command: string, result: Parameters<AgentSession["recordBashResult"]>[1], exclude: boolean): void;
	setCommands(commands: { value: string; label: string; description: string }[]): void;
	setEditorSubmitHandler(handler: (text: string, delivery?: "follow-up", pictures?: ImageSubmission) => void): void;
	setMainFollowUps?(messages: readonly string[]): void;
	restoreChatInput?(alias: string, text: string): void;
	restoreMainInput?(messages: readonly string[], announce: boolean): boolean;
	setQueueControls?(controls: { dequeue(): void; interrupt(): void; shellRunning(): boolean }): void;
	selectResumeSession?(): Promise<string | undefined>;
	selectTreePoint?(initialSelectedId?: string): Promise<string | undefined>;
	branchInstructions?(): Promise<string | undefined>;
	summarizeBranch?(session: AgentSession, run: () => Promise<boolean>): Promise<boolean | undefined>;
	selectForkPoint?(): Promise<string | undefined>;
	setSessionDraft?(text: string): void;
	getMainDraft?(): string;
	consumeSubmittedDraft?(text: string): void;
	flushSessionDrafts?(): void;
	restoreSessionDrafts?(): void;
	parkPendingQuestions?(reason?: string): Promise<void>;
	restorePendingQuestions?(): Promise<boolean>;
	hasPendingQuestions?(): boolean;
	revokePendingQuestions?(reason?: string): void;
	start(): void | Promise<void>;
	dispose(): void;
}
export interface ViewOptions {
	readImage?: ImageClipboard;
	copyText?: (text: string) => Promise<void>;
	verbose?: boolean;
	useTheme?: string;
	tuiMode?: "fullscreen" | "regular";
	modelScope?: string[];
	terminal: Terminal;
	cwd: string;
	agentDir: string;
	sessionId: string;
	model: string;
	thinking: string;
	now?: () => number;
	onExit: (code: number) => Promise<void>;
	/** Notify the host after the view appends its own non-turn session message. */
	onSessionFileWritten?: (sessionId: string, sessionFile?: string) => void;
	/** True while this controller is viewing a session locked by another writer or changed externally. */
	isReadOnly?: () => boolean;
	/** Fresh read-only check before a direct write shortcut (e.g. Alt+S injection). */
	refreshReadOnly?: () => boolean;
}
export interface NativeTuiController<V extends InteractionView = InteractionView> {
	readonly host: V;
	readonly runtimeHost: RuntimeHost;
	readonly runtime: Runtime;
	submit(text: string, delivery?: "follow-up"): Promise<void>;
	whenIdle(): Promise<void>;
	transitionRpc(
		command: Extract<RpcCommand, { type: "new_session" | "switch_session" | "fork" | "clone" }>,
	): Promise<string | undefined>;
	start(): Promise<void>;
	stop(exitCode?: number): Promise<void>;
	waitForExit(): Promise<number>;
	getExitCode(): number | null;
	isStopped(): boolean;
}

export function createNativeTuiController(options: NativeTuiOptions) {
	return createController(options, createInteractiveView);
}
export async function createController<V extends InteractionView>(
	options: NativeTuiOptions,
	createView: (options: ViewOptions, cycleModel?: (direction: "forward" | "backward") => void) => V,
): Promise<NativeTuiController<V>> {
	if (typeof options.cwd !== "string" || options.cwd.trim().length === 0) {
		throw new Error("native-tui cwd is required");
	}
	if (typeof options.agentDir !== "string" || options.agentDir.trim().length === 0) {
		throw new Error("native-tui agentDir is required");
	}
	if (typeof options.homeDir !== "string" || options.homeDir.trim().length === 0) {
		throw new Error("native-tui homeDir is required");
	}
	if (typeof options.tmpDir !== "string" || options.tmpDir.trim().length === 0) {
		throw new Error("native-tui tmpDir is required");
	}
	const product = options.fauxReply === undefined;
	if (!product && (typeof options.fauxReply !== "string" || options.fauxReply.trim().length === 0)) {
		throw new Error("native-tui fauxReply must be a non-empty string");
	}
	if (
		options.tools !== undefined &&
		(!Array.isArray(options.tools) ||
			options.tools.some((name) => typeof name !== "string" || name.trim().length === 0 || name !== name.trim()))
	) {
		throw new Error("native-tui tools must be an array of non-empty trimmed tool names");
	}
	const selectedTools =
		options.tools === undefined
			? [
					...DEFAULT_TUI_TOOLS,
					...(options.hostOverrides?.workflow === "local"
						? [
								"workflow_read",
								"workflow_apply",
								...(options.hostOverrides.workflowWriteRoot ? ["write", "edit", "bash"] : []),
							]
						: options.hostOverrides?.workflow
							? ["workflow_read"]
							: []),
				]
			: [...options.tools];
	const hasProviderSelection = options.provider !== undefined || options.model !== undefined;
	if (hasProviderSelection) {
		if (
			typeof options.provider !== "string" ||
			options.provider.trim().length === 0 ||
			typeof options.model !== "string" ||
			options.model.trim().length === 0
		) {
			throw new Error("native-tui provider and model must be provided together with non-empty values");
		}
	}
	const terminal = options.terminal ?? createProductTerminal();
	const homeDir = options.homeDir;
	const tmpDir = options.tmpDir;
	const env =
		options.env ??
		Object.freeze({
			PATH: "/usr/bin:/bin",
			HOME: homeDir,
			TMPDIR: tmpDir,
		});

	let faux: ReturnType<typeof fauxProvider> | undefined;
	let modelRuntime: ModelRuntime;
	let model: ReturnType<ModelRuntime["getModel"]>;
	const store = product ? createAccountStore(options.agentDir) : undefined;
	type Selection = { provider: string; model: string };
	type Route = {
		readonly modelRuntime: ModelRuntime;
		readonly model: ReturnType<ModelRuntime["getModel"]>;
		readonly selection: Selection | null;
		readonly thinking?: AgentSession["thinkingLevel"];
		readonly notice?: string;
		readonly warning?: string;
	};
	let selected: Selection | null = hasProviderSelection
		? { provider: options.provider!, model: options.model! }
		: null;
	let defaultSelection: Selection | null = null;
	let configError = false;
	let startupNotice: string | undefined;

	if (
		options.noSession &&
		(options.sessionAction ||
			options.parentSessionId ||
			(options.sessionId !== undefined && !SESSION_ID_PATTERN.test(options.sessionId)))
	)
		throw new Error("Invalid in-memory session options");

	function openInitialSessionManager(): SessionManager {
		return options.noSession
			? SessionManager.inMemory(resolve(options.cwd), options.sessionId ? { id: options.sessionId } : undefined)
			: product
				? openProductSession({
						cwd: options.cwd,
						agentDir: options.agentDir,
						action: options.sessionAction,
						sessionId: options.sessionId,
						parentSessionId: options.parentSessionId,
					}).manager
				: options.sessionAction !== undefined
					? openSessionManagerForAction({
							cwd: options.cwd,
							agentDir: options.agentDir,
							action: options.sessionAction,
							...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
							...(options.parentSessionId === undefined ? {} : { parentSessionId: options.parentSessionId }),
						}).manager
					: SessionManager.inMemory(resolve(options.cwd));
	}

	async function createEmptyRuntime(): Promise<ModelRuntime> {
		return ModelRuntime.create({
			packagedCatalog: true,
			credentials: new InMemoryCredentialStore(),
			modelsPath: null,
			allowModelNetwork: false,
		});
	}

	async function resolveSelection(selection: Selection | null): Promise<{
		modelRuntime: ModelRuntime;
		model: ReturnType<ModelRuntime["getModel"]>;
		selection: Selection | null;
	}> {
		if (!selection) return { modelRuntime: await createEmptyRuntime(), model: undefined, selection: null };
		const resolved = await resolveProviderModelRuntime({ agentDir: options.agentDir, ...selection });
		return { modelRuntime: resolved.modelRuntime, model: resolved.model, selection };
	}

	const selectionRef = (selection: Selection | null) =>
		selection ? `${selection.provider}/${selection.model}` : "No model";
	let initialSessionManager: SessionManager;
	let initialThinking: AgentSession["thinkingLevel"] = "off";
	let initialHostThinking: AgentSession["thinkingLevel"] | undefined = options.thinkingLevel;
	let roleDefaultSelection: Selection | null = null;
	let roleDefaultThinking: AgentSession["thinkingLevel"] = "off";
	let offlineFaux = false;

	if (hasProviderSelection) {
		// Validate an explicit CLI selection before creating any candidate session file.
		const resolved = await resolveSelection(selected);
		modelRuntime = resolved.modelRuntime;
		model = resolved.model;
		roleDefaultSelection = selected;
		initialSessionManager = openInitialSessionManager();
		const context = initialSessionManager.buildSessionContext();
		const hasThinkingEntry = initialSessionManager
			.getBranch()
			.some((entry) => entry.type === "thinking_level_change");
		if (options.thinkingLevel !== undefined) {
			initialThinking = options.thinkingLevel;
			initialHostThinking = options.thinkingLevel;
		} else if (hasThinkingEntry) {
			initialThinking = context.thinkingLevel as AgentSession["thinkingLevel"];
			initialHostThinking = initialThinking;
		}
		roleDefaultThinking = initialThinking;
	} else if (product) {
		initialSessionManager = openInitialSessionManager();
		const sessionContext = initialSessionManager.buildSessionContext();
		const sessionModel = sessionContext.model
			? { provider: sessionContext.model.provider, model: sessionContext.model.modelId }
			: null;
		const savedDefault = store ? await store.getDefault().catch(() => null) : null;
		const candidates: { selection: Selection; source: "session" | "default" }[] = [];
		if (sessionModel) candidates.push({ selection: sessionModel, source: "session" });
		if (
			savedDefault &&
			(!sessionModel || savedDefault.provider !== sessionModel.provider || savedDefault.model !== sessionModel.model)
		)
			candidates.push({ selection: savedDefault as Selection, source: "default" });
		let connected = false;
		let attempted = false;
		let primaryFailure: Selection | undefined;
		for (const candidate of candidates) {
			try {
				const resolved = await resolveSelection(candidate.selection);
				modelRuntime = resolved.modelRuntime;
				model = resolved.model;
				selected = resolved.selection;
				connected = true;
				break;
			} catch {
				attempted = true;
				primaryFailure ??= candidate.selection;
			}
		}
		if (!connected) {
			modelRuntime = await createEmptyRuntime();
			model = undefined;
			selected = null;
			configError = attempted;
			if (attempted)
				startupNotice = `${sessionModel ? `Session model ${selectionRef(primaryFailure ?? sessionModel)} is unavailable.` : `Saved default model ${selectionRef(primaryFailure ?? null)} is unavailable.`} Use /model to choose a model.`;
		} else if (
			sessionModel &&
			savedDefault &&
			selected &&
			(selected.provider !== sessionModel.provider || selected.model !== sessionModel.model) &&
			primaryFailure
		) {
			startupNotice = `Session model ${selectionRef(sessionModel)} is unavailable. Using saved default ${selectionRef(selected)}; use /model to choose another.`;
		}
		let usableSavedDefault: Selection | null = null;
		if (savedDefault) {
			if (selected && savedDefault.provider === selected.provider && savedDefault.model === selected.model) {
				usableSavedDefault = selected;
			} else {
				try {
					await resolveSelection(savedDefault as Selection);
					usableSavedDefault = savedDefault as Selection;
				} catch {
					usableSavedDefault = null;
				}
			}
		}
		roleDefaultSelection = usableSavedDefault ?? selected;
		if (savedDefault && !usableSavedDefault && selected)
			startupNotice =
				startupNotice ??
				`Saved default model ${selectionRef(savedDefault as Selection)} is unavailable. Using ${selectionRef(selected)} for role defaults; use /model to choose another.`;
		const hasThinkingEntry = initialSessionManager
			.getBranch()
			.some((entry) => entry.type === "thinking_level_change");
		if (options.thinkingLevel !== undefined) {
			initialThinking = options.thinkingLevel;
			initialHostThinking = options.thinkingLevel;
		} else if (hasThinkingEntry) {
			initialThinking = sessionContext.thinkingLevel as AgentSession["thinkingLevel"];
			initialHostThinking = initialThinking;
		}
		roleDefaultThinking = initialThinking;
	} else {
		initialSessionManager = openInitialSessionManager();
		offlineFaux = true;
		const credentials = new InMemoryCredentialStore();
		faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 128000, maxTokens: 4096 }] });
		modelRuntime = await ModelRuntime.create({
			packagedCatalog: true,
			credentials,
			modelsPath: null,
			allowModelNetwork: false,
		});
		modelRuntime.registerNativeProvider(faux.provider);
		await modelRuntime.refresh({ allowNetwork: false });
		const fauxModel = modelRuntime.getModel("faux", "faux-1");
		if (fauxModel === undefined) throw new Error("native-tui offline faux model was not registered");
		model = fauxModel;
	}
	// A persistent session has one writer terminal at a time. The lock is held
	// from open until switch/exit; a second terminal is refused with an explicit
	// /fork hint instead of silently appending concurrently.
	const sessionLeases = new Map<string, SessionLockLease>();
	function acquireLease(sessionFile: string | undefined, sessionId: string): string | undefined {
		if (sessionFile === undefined) return undefined;
		const resolvedFile = resolve(sessionFile);
		const existing = sessionLeases.get(resolvedFile);
		if (existing?.verify()) return undefined;
		if (existing) sessionLeases.delete(resolvedFile);
		const result = acquireSessionWriteLock({ sessionFile: resolvedFile, sessionId });
		if (!result.ok) {
			if (result.reason === "held") {
				const holder = result.holder;
				return `SESSION_LOCKED: session "${sessionId}" is already open in another terminal${
					holder.pid ? ` (pid ${holder.pid})` : ""
				}. Use "/fork ${sessionId}" to work on a copy or close the other terminal.`;
			}
			return `SESSION_LOCK_ERROR: could not lock session "${sessionId}": ${result.message}`;
		}
		sessionLeases.set(resolvedFile, result.lease);
		return undefined;
	}
	function releaseLease(sessionFile: string | undefined): void {
		if (sessionFile === undefined) return;
		const resolvedFile = resolve(sessionFile);
		const lease = sessionLeases.get(resolvedFile);
		if (!lease) return;
		sessionLeases.delete(resolvedFile);
		try {
			lease.release();
		} catch {
			// Best-effort release; stale locks are reclaimed by the next writer.
		}
	}
	let currentSessionFile: string | undefined;
	let readOnlySession = false;
	let buildingReadOnly = false;
	const startupWarnings: string[] = [];
	if (initialSessionManager.isPersisted()) {
		const file = initialSessionManager.getSessionFile();
		if (typeof file === "string" && file.length > 0) {
			const lockError = acquireLease(file, initialSessionManager.getSessionId());
			if (lockError !== undefined) {
				if (lockError.startsWith("SESSION_LOCKED:")) {
					readOnlySession = true;
					startupWarnings.push(
						`${lockError} This terminal is viewing the session read-only. Use "/fork ${initialSessionManager.getSessionId()}" or /new to work on a writable copy.`,
					);
				} else {
					throw new Error(lockError);
				}
			}
			currentSessionFile = resolve(file);
		}
	}
	const contextStores = new Map<string, SessionContextStore>();
	function contextStoreFor(sessionId: string): SessionContextStore | undefined {
		const cached = contextStores.get(sessionId);
		if (cached) return cached;
		try {
			const created = new SessionContextStore({ agentDir: options.agentDir, sessionId });
			contextStores.set(sessionId, created);
			return created;
		} catch {
			return undefined;
		}
	}
	const externalSessionFiles = new Set<string>();
	function fingerprintPathFor(sessionId: string): string | undefined {
		if (!SESSION_ID_PATTERN.test(sessionId)) return undefined;
		return join(options.agentDir, "physgo", "session-context", `${sessionId}.fingerprint.json`);
	}
	function loadSavedFingerprint(sessionId: string): SessionFileFingerprint | undefined {
		const target = fingerprintPathFor(sessionId);
		if (!target) return undefined;
		try {
			const parsed = JSON.parse(readFileSync(target, "utf8")) as Record<string, unknown>;
			const values = ["dev", "ino", "size", "mtimeMs"].map((key) => parsed[key]);
			if (values.some((value) => typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
				return undefined;
			}
			return {
				dev: parsed.dev as number,
				ino: parsed.ino as number,
				size: parsed.size as number,
				mtimeMs: parsed.mtimeMs as number,
			};
		} catch {
			return undefined;
		}
	}
	function saveSessionFingerprint(sessionFile: string | undefined, sessionId: string): void {
		if (sessionFile === undefined) return;
		const resolvedFile = resolve(sessionFile);
		if (externalSessionFiles.has(resolvedFile)) return;
		const target = fingerprintPathFor(sessionId);
		if (!target) return;
		const fingerprint = sessionFileFingerprint(resolvedFile);
		if (!fingerprint) return;
		try {
			const parent = dirname(target);
			try {
				const st = lstatSync(parent);
				if (st.isSymbolicLink() || !st.isDirectory()) return;
			} catch {
				mkdirSync(parent, { recursive: true, mode: 0o700 });
			}
			try {
				const st = lstatSync(target);
				if (st.isSymbolicLink() || !st.isFile()) return;
			} catch {
				// absent is expected
			}
			const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
			writeFileSync(temp, JSON.stringify(fingerprint), { mode: 0o600, flag: "wx" });
			renameSync(temp, target);
		} catch {
			// Fingerprint bookkeeping is best-effort.
		}
	}
	function currentSessionIsExternallyChanged(): boolean {
		return currentSessionFile !== undefined && externalSessionFiles.has(currentSessionFile);
	}
	function sessionFileMatchesManager(sessionFile: string, manager: SessionManager): boolean {
		try {
			if (!existsSync(sessionFile)) return manager.getEntries().length === 0;
			const raw = readFileSync(sessionFile, "utf8");
			const lines = raw.split("\n");
			if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
			const header = manager.getHeader();
			const entries = manager.getEntries();
			if (lines.length !== (header ? 1 : 0) + entries.length) return false;
			let index = 0;
			if (header) {
				const parsed = JSON.parse(lines[index++]!) as unknown;
				if (JSON.stringify(parsed) !== JSON.stringify(header)) return false;
			}
			for (const entry of entries) {
				const parsed = JSON.parse(lines[index++]!) as unknown;
				if (JSON.stringify(parsed) !== JSON.stringify(entry)) return false;
			}
			return true;
		} catch {
			return false;
		}
	}
	function confirmCurrentSessionOwnWrites(): void {
		if (readOnlySession) return;
		if (
			currentSessionFile === undefined ||
			!currentSessionManager.isPersisted() ||
			externalSessionFiles.has(currentSessionFile)
		)
			return;
		if (!sessionFileMatchesManager(currentSessionFile, currentSessionManager)) {
			externalSessionFiles.add(currentSessionFile);
			return;
		}
		saveSessionFingerprint(currentSessionFile, currentSessionManager.getSessionId());
	}
	let saveController: AbortController | undefined;
	let promptInFlight = false;
	function detectCurrentSessionExternalChange(): boolean {
		if (readOnlySession) return false;
		if (currentSessionFile === undefined || !currentSessionManager.isPersisted()) {
			return currentSessionFile !== undefined && externalSessionFiles.has(currentSessionFile);
		}
		if (externalSessionFiles.has(currentSessionFile)) return true;
		if (!sessionFileMatchesManager(currentSessionFile, currentSessionManager)) {
			externalSessionFiles.add(currentSessionFile);
			return true;
		}
		// The manager matches the file, so any content change came from our own
		// manager writes (external edits would diverge from the manager). Refresh
		// the byte-level baseline instead of misclassifying our write as external.
		if (!promptInFlight) {
			const saved = loadSavedFingerprint(currentSessionManager.getSessionId());
			if (saved && hasSessionChanged(currentSessionFile, saved)) {
				saveSessionFingerprint(currentSessionFile, currentSessionManager.getSessionId());
			}
		}
		return false;
	}
	function restoreStoredLeaf(manager: SessionManager, store: SessionContextStore | undefined): string | undefined {
		let saved: string | null | undefined;
		try {
			saved = store?.getLeaf();
		} catch {
			saved = undefined;
		}
		if (saved === undefined) return undefined;
		if (saved === null) {
			manager.resetLeaf();
			return undefined;
		}
		if (manager.getEntry(saved)) {
			manager.branch(saved);
			return undefined;
		}
		return `Saved branch point "${saved}" was not found; opened the latest branch instead.`;
	}
	function persistStateFor(
		manager: SessionManager,
		selection: Selection | null,
		thinking: AgentSession["thinkingLevel"] | undefined,
	): void {
		if (readOnlySession) return;
		if (!manager.isPersisted()) return;
		const managerFile = manager.getSessionFile();
		if (managerFile !== undefined && externalSessionFiles.has(resolve(managerFile))) return;
		const sessionId = manager.getSessionId();
		const store = contextStoreFor(sessionId);
		if (!store) return;
		const leaf = manager.getLeafId();
		try {
			store.saveLeaf(leaf);
			if (product && selection) {
				store.saveModel(leaf, {
					provider: selection.provider,
					model: selection.model,
					...(thinking === undefined ? {} : { thinking }),
				});
			}
			const sessionFile = manager.isPersisted() ? manager.getSessionFile() : undefined;
			if (typeof sessionFile === "string") {
				if (sessionId === currentSessionManager.getSessionId() && resolve(sessionFile) === currentSessionFile)
					confirmCurrentSessionOwnWrites();
				else saveSessionFingerprint(sessionFile, sessionId);
			}
		} catch {
			// Session-context persistence is best-effort and never blocks a turn.
		}
	}
	async function resolveModelContextFor(
		manager: SessionManager,
		store: SessionContextStore | undefined,
		optionsForModel: {
			readonly preserveThinking?: AgentSession["thinkingLevel"];
			readonly fallbackThinking?: AgentSession["thinkingLevel"];
			readonly skipSaved?: boolean;
			readonly preferSelection?: Selection | null;
		} = {},
	): Promise<Route | undefined> {
		if (!product) return undefined;
		const leaf = manager.getLeafId();
		let saved: ModelSelection | undefined;
		if (!optionsForModel.skipSaved) {
			try {
				saved = store?.getLeafModel(leaf);
			} catch {
				saved = undefined;
			}
			if (!saved) saved = modelSelectionFromBranch(manager.getBranch());
		}
		const fallback = defaultSelection ?? selected;
		const savedSelection: Selection | null = saved ? { provider: saved.provider, model: saved.model } : null;
		const targetSelection =
			optionsForModel.preferSelection !== undefined ? optionsForModel.preferSelection : (savedSelection ?? fallback);
		const thinkingFor = (which: ModelSelection | null): AgentSession["thinkingLevel"] | undefined => {
			if (optionsForModel.preserveThinking !== undefined) return optionsForModel.preserveThinking;
			if (
				which &&
				savedSelection &&
				which.provider === savedSelection.provider &&
				which.model === savedSelection.model
			) {
				if (saved?.thinking !== undefined) return saved.thinking as AgentSession["thinkingLevel"];
			}
			return optionsForModel.fallbackThinking;
		};
		if (!targetSelection) {
			const level = optionsForModel.preserveThinking ?? optionsForModel.fallbackThinking;
			return {
				modelRuntime,
				model,
				selection: null,
				...(level === undefined ? {} : { thinking: level }),
			};
		}
		try {
			const resolved = await resolveProviderModelRuntime({ agentDir: options.agentDir, ...targetSelection });
			const level = thinkingFor(targetSelection);
			return {
				modelRuntime: resolved.modelRuntime,
				model: resolved.model,
				selection: targetSelection,
				...(level === undefined ? {} : { thinking: level }),
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (
				savedSelection &&
				fallback &&
				(fallback.provider !== savedSelection.provider || fallback.model !== savedSelection.model)
			) {
				try {
					const resolved = await resolveProviderModelRuntime({ agentDir: options.agentDir, ...fallback });
					const level = optionsForModel.preserveThinking ?? optionsForModel.fallbackThinking;
					return {
						modelRuntime: resolved.modelRuntime,
						model: resolved.model,
						selection: fallback,
						...(level === undefined ? {} : { thinking: level }),
						warning: `Saved model ${savedSelection.provider}/${savedSelection.model} unavailable (${message}); using ${fallback.provider}/${fallback.model}.`,
					};
				} catch {
					// fall through to explicit warning with the current model
				}
			}
			return {
				modelRuntime,
				model,
				selection: selected ?? fallback,
				...(optionsForModel.preserveThinking === undefined ? {} : { thinking: optionsForModel.preserveThinking }),
				warning: `Saved model restore failed: ${message}`,
			};
		}
	}
	defaultSelection = roleDefaultSelection ?? selected;
	if (!readOnlySession && initialSessionManager.isPersisted() && currentSessionFile !== undefined) {
		const managerMatchesFile = sessionFileMatchesManager(currentSessionFile, initialSessionManager);
		const savedFingerprint = loadSavedFingerprint(initialSessionManager.getSessionId());
		const fingerprintChanged =
			savedFingerprint !== undefined && hasSessionChanged(currentSessionFile, savedFingerprint);
		if (!managerMatchesFile || fingerprintChanged) {
			externalSessionFiles.add(currentSessionFile);
			readOnlySession = true;
			startupWarnings.push(
				`SESSION_CHANGED: session file changed outside PhysGo; opened in read-only mode to avoid overwriting. ` +
					`Review and use "/fork ${initialSessionManager.getSessionId()}" to continue on a writable copy.`,
			);
		}
	}
	// Like Pi --name, apply only to the initial selection, never on reload or /new.
	if (options.sessionName && !readOnlySession && !currentSessionIsExternallyChanged())
		initialSessionManager.appendSessionInfo(options.sessionName);
	let currentSessionManager = initialSessionManager;
	const initialContextStore =
		!readOnlySession && initialSessionManager.isPersisted()
			? contextStoreFor(initialSessionManager.getSessionId())
			: undefined;
	const initialLeafWarning = readOnlySession
		? undefined
		: restoreStoredLeaf(initialSessionManager, initialContextStore);
	if (initialLeafWarning) startupWarnings.push(initialLeafWarning);
	const initialModelContext =
		!readOnlySession && initialSessionManager.isPersisted()
			? await resolveModelContextFor(initialSessionManager, initialContextStore, {
					...(hasProviderSelection && options.thinkingLevel !== undefined
						? { preserveThinking: options.thinkingLevel }
						: {}),
					skipSaved: hasProviderSelection,
					...(options.thinkingLevel === undefined ? {} : { fallbackThinking: options.thinkingLevel }),
				})
			: undefined;
	if (initialModelContext) {
		modelRuntime = initialModelContext.modelRuntime;
		model = initialModelContext.model;
		selected = initialModelContext.selection;
		if (initialModelContext.thinking !== undefined) {
			initialThinking = initialModelContext.thinking;
			initialHostThinking = initialModelContext.thinking;
		}
		if (initialModelContext.warning) startupWarnings.push(initialModelContext.warning);
	}

	const modelLabel = model ? `${model.provider}/${model.id}` : "No model";
	const initialScope = options.scopedModels?.map(({ model: m }) => `${m.provider}/${m.id}`);
	const view = createView(
		{
			agentDir: options.agentDir,
			terminal,
			copyText: options.copyText,
			readImage: options.readImage,
			cwd: options.cwd,
			sessionId: initialSessionManager.getSessionId(),
			model: modelLabel,
			modelScope: initialScope,
			tuiMode: options.tuiMode,
			useTheme: options.useTheme,
			verbose: options.verbose,
			thinking: initialThinking,
			...(options.now === undefined ? {} : { now: options.now }),
			onExit: (code) => stop(code),
			onSessionFileWritten: (sessionId, sessionFile) => {
				if (readOnlySession) return;
				if (
					currentSessionFile !== undefined &&
					currentSessionManager.isPersisted() &&
					currentSessionManager.getSessionId() === sessionId
				) {
					if (sessionFile === undefined || resolve(sessionFile) === currentSessionFile)
						confirmCurrentSessionOwnWrites();
					return;
				}
				if (typeof sessionFile === "string" && sessionFile.length > 0)
					saveSessionFingerprint(sessionFile, sessionId);
			},
			isReadOnly: () => readOnlySession || currentSessionIsExternallyChanged(),
			refreshReadOnly: () => {
				if (readOnlySession) return true;
				if (detectCurrentSessionExternalChange()) return true;
				return currentSessionIsExternallyChanged();
			},
		},
		cycleModel,
	);
	const sessions = new WeakMap<RuntimeHost, AgentSession>();
	let stopped = false;
	let exitCode: number | null = null;
	let resolveExit: (code: number) => void = () => {};
	const exitPromise = new Promise<number>((resolve) => {
		resolveExit = resolve;
	});
	let promptChain: Promise<void> = Promise.resolve();
	let discussionChain: Promise<void> = Promise.resolve();
	let runtimeUnsubscribe: (() => void) | undefined;
	let activeSwitch: Promise<void> | undefined;
	let switchCandidateInFlight = false;
	let lastGeneration = 1;
	const foregrounds = new WeakMap<RuntimeHost, ReturnType<typeof sessionForeground>>();
	const parked = new Map<string, { host: RuntimeHost; manager: SessionManager; file: string }>();
	async function disposeHost(host: RuntimeHost) {
		foregrounds.get(host)?.close();
		await host.dispose();
	}
	let sharedBackgroundManager: BackgroundManager | undefined;

	function backgroundManagerForController(agentDir = options.agentDir): BackgroundManager {
		if (sharedBackgroundManager === undefined) {
			sharedBackgroundManager = new BackgroundManager({
				agentDir,
				readOnly: () => readOnlySession || buildingReadOnly || currentSessionIsExternallyChanged(),
				queueUndelivered: true,
				sendMessage() {
					// Feature instances bind per-session sinks; this is only a fallback.
				},
				signalProcess(pid, signal) {
					const name = signal ?? "SIGTERM";
					try {
						process.kill(-pid, name);
						return true;
					} catch {
						try {
							process.kill(pid, name);
							return true;
						} catch {
							return false;
						}
					}
				},
			});
		}
		return sharedBackgroundManager;
	}
	function captureReturnSummaryState(
		host: RuntimeHost | undefined,
		manager: SessionManager,
		selection: Selection | null,
		thinking: AgentSession["thinkingLevel"] | undefined,
	): ReturnSummaryState {
		const state: ReturnSummaryState = {};
		const sid = manager.getSessionId();
		const getBranch = () => manager.getBranch() as unknown as readonly SessionBranchEntry[];
		try {
			const todos = readTodos({ getBranch });
			state.todoCounts = {
				pending: todos.filter((todo) => todo.status === "pending").length,
				in_progress: todos.filter((todo) => todo.status === "in_progress").length,
				completed: todos.filter((todo) => todo.status === "completed").length,
			};
		} catch {
			// Todo summary is optional.
		}
		try {
			const goal = loadGoalState({ getBranch });
			if (goal) {
				state.goal = {
					text: goal.objective,
					phase: goal.phase,
					roundsStarted: goal.roundsStarted,
					maxGoalRounds: goal.maxGoalRounds,
					...(goal.pauseReason === undefined ? {} : { pauseReason: goal.pauseReason }),
				};
			}
		} catch {
			// Goal summary is optional.
		}
		try {
			const records = summarizeAskUserRecords(getBranch()).records.filter((record) => record.sessionId === sid);
			state.pendingQuestions = records.filter((record) => {
				const effective = effectiveAskUserRecordStatus(record);
				return effective === "pending" || effective === "deferred";
			}).length;
		} catch {
			// Question summary is optional.
		}
		try {
			const store = new SessionUiStore({ agentDir: options.agentDir, sessionId: sid });
			const branchState = store.get(manager.getLeafId() ?? null);
			if (branchState?.draft) {
				state.draft = branchState.draft.text.length > 0;
				state.attachmentsMissing = missingDraftAttachments(branchState).length;
				state.attachmentsChanged = inspectDraftAttachments(branchState).filter(
					(item) => item.exists && item.changed !== false,
				).length;
			} else {
				state.draft = false;
				state.attachmentsMissing = 0;
				state.attachmentsChanged = 0;
			}
		} catch {
			// Draft summary is optional.
		}
		try {
			if (sharedBackgroundManager !== undefined) {
				const jobs = sharedBackgroundManager.jobsForSession(sid);
				state.backgroundRunning = jobs.filter(
					(job) => job.status === "running" || job.status === "stopping",
				).length;
				state.backgroundFinished = jobs.filter(
					(job) => job.status !== "running" && job.status !== "stopping",
				).length;
			}
		} catch {
			// Background summary is optional.
		}
		try {
			state.authorizations = host?.runtime.listSessionGrants().length ?? 0;
		} catch {
			// Authorization summary is optional.
		}
		if (selection) {
			state.model = { provider: selection.provider, model: selection.model };
		} else if (model) {
			state.model = { provider: model.provider, model: model.id };
		}
		if (thinking !== undefined) state.thinking = thinking;
		if (state.model && thinking !== undefined && host) state.model = { ...state.model, thinking };
		return state;
	}
	function goalActivationOf(host: RuntimeHost | undefined): "armed" | "disarmed" | undefined {
		const feature = host?.features.find(
			(candidate): candidate is GoalFeature => candidate.id === "goal" && "getActivation" in candidate,
		);
		return feature ? (feature as GoalFeature).getActivation() : undefined;
	}
	function parentSessionIdOf(manager: SessionManager): string | undefined {
		try {
			const parentPath = manager.getHeader()?.parentSession;
			if (typeof parentPath !== "string" || parentPath.length === 0) return undefined;
			const name = basename(parentPath).replace(/\.jsonl$/iu, "");
			const match = /_([A-Za-z0-9._-]+)$/u.exec(name);
			return match?.[1] ?? name;
		} catch {
			return undefined;
		}
	}

	function handleRuntimeEvent(event: RuntimeEvent) {
		view.event(event);
		if (
			currentSessionFile !== undefined &&
			!externalSessionFiles.has(currentSessionFile) &&
			currentSessionManager.isPersisted() &&
			(event.type === "agent_before_settle" ||
				event.type === "agent_settled" ||
				event.type === "tool_end" ||
				event.type === "turn_start" ||
				event.type === "session_lifecycle")
		) {
			confirmCurrentSessionOwnWrites();
		}
	}
	function bindRuntimeEvents(host: RuntimeHost): () => void {
		return host.runtime.events.subscribe(handleRuntimeEvent);
	}

	let switchingTo: Route["model"];
	async function buildRuntimeHost(
		manager: SessionManager,
		generation: number,
		skipInitialSessionMetadata = false,
		thinkingLevel?: AgentSession["thinkingLevel"],
		route?: Route,
	): Promise<RuntimeHost> {
		const activeRuntime = route?.modelRuntime ?? modelRuntime;
		const activeModel = route?.model ?? model;
		const activeThinking = thinkingLevel ?? route?.thinking;
		const foreground = sessionForeground(
			view.portsForGeneration(generation),
			() => !stopped && !readOnlySession && !detectCurrentSessionExternalChange(),
		);
		const ports = foreground.ports;
		let kernel: AgentSession | undefined;
		let builtHost: RuntimeHost | undefined;
		const customBackground = options.hostOverrides?.backgroundFeatureOptions;
		const backgroundFeatureOptions: BackgroundFeatureOptions = {
			...(customBackground ?? {}),
			agentDir: customBackground?.agentDir ?? options.agentDir,
			manager:
				customBackground?.manager ?? backgroundManagerForController(customBackground?.agentDir ?? options.agentDir),
			...(customBackground?.runDetached !== undefined
				? {}
				: {
						runDetached: async (command, runOptions) => {
							if (!builtHost) throw new Error("detached runner is unavailable before host initialization");
							const result = await builtHost.runtime.executeTool(
								"bash",
								{ command },
								{ detached: true, signal: runOptions.signal, timeoutMs: 120_000 },
							);
							if (result.isError) {
								const text = result.content
									.map((block) => (block.type === "text" ? block.text : ""))
									.filter(Boolean)
									.join(" ")
									.trim();
								throw new Error(text || "detached bash execution was denied");
							}
							const info = (result.details as { detachedInfo?: Record<string, unknown> } | undefined)
								?.detachedInfo;
							if (!info || typeof info.pid !== "number" || !Number.isSafeInteger(info.pid) || info.pid <= 0) {
								throw new Error("detached bash executor returned no valid pid");
							}
							const textField = (key: string) =>
								typeof info[key] === "string" && (info[key] as string).length > 0
									? (info[key] as string)
									: undefined;
							const startTime = textField("processStartTime") ?? textField("startTime");
							const logPath = textField("logPath");
							const resultPath = textField("resultPath");
							return {
								pid: info.pid,
								...(startTime === undefined ? {} : { processStartTime: startTime }),
								...(logPath === undefined ? {} : { logPath }),
								...(resultPath === undefined ? {} : { resultPath }),
								...(typeof info.startedAt === "number" ? { startedAt: info.startedAt } : {}),
							};
						},
					}),
		};
		let agents = options.hostOverrides?.subagentsFeatureOptions;
		if (
			product &&
			activeModel &&
			options.useModelForAgents &&
			(!options.hostOverrides?.workflow || options.hostOverrides?.combined)
		) {
			const { loadConfig } = await import("@physgo/subagents");
			const config = agents?.config ?? loadConfig(options.agentDir).config;
			if (!config) throw new Error("Check subagents.json");
			const route = { provider: activeModel.provider, model: activeModel.id, thinking: "off" as const };
			agents = {
				...agents,
				config: {
					...config,
					roles: { ...config.roles, worker: route, thinker: route, reviewer: route, discuss: route },
				},
			};
		}
		if (product && view.select && !agents?.gateContext) {
			agents = {
				...agents,
				gateContext: {
					mode: "tui",
					hasUI: true,
					ui: {
						async confirm(title, body, opts) {
							const requestId = randomUUID();
							if (stopped || opts?.signal?.aborted || runtimeHost?.runtime.session.generation !== generation)
								return false;
							const answer = await ports.decisionPort.request({ requestId, kind: "confirm", title, body }, opts);
							return (
								answer.requestId === requestId &&
								answer.action === "approve" &&
								!stopped &&
								!opts?.signal?.aborted &&
								runtimeHost.runtime.session.generation === generation
							);
						},
					},
				},
			};
		}
		const work = options.hostOverrides?.workflowWriteRoot;
		const worker =
			options.workflowWorker &&
			product &&
			activeModel &&
			work &&
			options.hostOverrides?.workflow === "local" &&
			!options.hostOverrides.workflowDispatch
				? (await import("./workflow-local-dispatch.ts")).createWorkflowLocalDispatcher({
						workspace: options.cwd,
						work,
						tmpDir,
						accountDir: options.agentDir,
						provider: activeModel.provider,
						model: activeModel.id,
						budgetMs: 120_000,
					})
				: undefined;
		const settingsManager = product
			? await loadManagedSettings(options.agentDir, { manager, model: () => switchingTo ?? activeModel })
			: undefined;
		if (settingsManager && options.hostOverrides?.compactionEnabled !== undefined)
			settingsManager.setCompactionEnabled(options.hostOverrides.compactionEnabled);
		const workState = stateWork(options.agentDir, manager);
		const host = await createRuntimeHost({
			...(options.hostOverrides ?? {}),
			stateWork: workState,
			backgroundFeatureOptions,
			sessionReadOnly: () => {
				if (foreground.suspended) {
					const parkedFile = parked.get(manager.getSessionId())?.file;
					return (
						!parkedFile ||
						!sessionLeases.get(parkedFile)?.verify() ||
						!sessionFileMatchesManager(parkedFile, manager)
					);
				}
				return readOnlySession || buildingReadOnly || currentSessionIsExternallyChanged();
			},
			...(product
				? {
						goalFeatureOptions: {
							...(options.hostOverrides?.goalFeatureOptions ?? {}),
							onGoalInvalidated(change) {
								options.hostOverrides?.goalFeatureOptions?.onGoalInvalidated?.(change);
								if (!stopped) view.revokePendingQuestions?.("goal-changed");
							},
						},
					}
				: {}),
			...(product && view.select
				? {
						agentSelect: async (title: string, items: string[]) => {
							const pick = await view.select!(title, items);
							return pick === undefined ? undefined : items.indexOf(pick);
						},
					}
				: {}),
			...(worker ? { workflowDispatch: worker } : {}),
			...(product && activeModel && !agents?.isChild
				? {
						scheduleWake(run: () => Promise<void>) {
							const enqueue = () =>
								foreground.deliver(() => {
									promptChain = promptChain
										.then(async () => {
											if (foreground.suspended) {
												enqueue();
												return;
											}
											if (
												!stopped &&
												builtHost === runtimeHost &&
												!readOnlySession &&
												!detectCurrentSessionExternalChange()
											)
												await run();
										})
										.catch(appendError);
								});
							enqueue();
						},
					}
				: {}),
			...(agents ? { subagentsFeatureOptions: agents } : {}),
			onSessionReady: (session) => {
				kernel = session;
				session.subscribe((event) => {
					if (event.type === "agent_settled" && !readOnlySession) workState.observe();
				});
			},
			cwd: options.cwd,
			agentDir: options.agentDir,
			homeDir,
			tmpDir,
			env,
			decisionPort: {
				request(request, opts) {
					const scope = scopeDetails(workState);
					if (!scope || request.kind !== "workflow_apply" || !request.body?.includes(workState.batch!.id))
						return ports.decisionPort.request(request, opts);
					return ports.decisionPort.request(
						{
							...request,
							body: scope + "\n" + request.body,
							...(request.reviewSummary
								? {
										reviewSummary:
											scope.split("\n", 1)[0] +
											" · " +
											workState.batch!.ranges.length +
											" ranges\n" +
											request.reviewSummary,
									}
								: {}),
						},
						opts,
					);
				},
			},
			approvalPort: ports.approvalPort,
			questionPort: ports.questionPort,
			notificationPort: ports.notificationPort,
			onSessionFileWrite: (sessionId) => {
				if (
					currentSessionFile !== undefined &&
					currentSessionManager.isPersisted() &&
					currentSessionManager.getSessionId() === sessionId
				) {
					confirmCurrentSessionOwnWrites();
				}
			},
			initialSessionGeneration: generation,
			skipInitialSessionMetadata,
			...(product && !options.minimalTools && !options.tools ? { productTools: true } : {}),
			...(roleDefaultSelection
				? {
						roleDefaultModel: {
							provider: roleDefaultSelection.provider,
							model: roleDefaultSelection.model,
							thinking: roleDefaultThinking,
						},
					}
				: {}),
			session: {
				modelRuntime: activeRuntime,
				model: activeModel,
				...(options.scopedModels ? { scopedModels: [...options.scopedModels] } : {}),
				thinkingLevel: product ? activeThinking : "off",
				sessionManager: manager,
				...(settingsManager ? { settingsManager } : {}),
				...(product && !options.minimalTools && !options.tools ? {} : { tools: selectedTools }),
			},
		}).catch(async (error) => {
			await worker?.dispose();
			throw error;
		});
		const built = worker
			? {
					...host,
					async dispose() {
						try {
							await host.dispose();
						} finally {
							await worker.dispose();
						}
					},
				}
			: host;
		if (!kernel) {
			await built.dispose();
			throw new Error("Missing interactive session");
		}
		sessions.set(built, kernel);
		foregrounds.set(built, foreground);
		builtHost = built;
		return built;
	}

	function updateCommandCompletions(host: InteractionView, current: RuntimeHost): void {
		const commands = new Map<string, { value: string; label: string; description: string }>();
		for (const item of [
			{ value: "/new", label: "/new", description: "Start a new session" },
			{ value: "/resume", label: "/resume", description: "Resume an existing session" },
			{ value: "/fork", label: "/fork", description: "Fork from a user message" },
			...(product
				? [
						{
							value: "/reload",
							label: "/reload",
							description: "Reload managed settings, skills and session resources",
						},
						{ value: "/clone", label: "/clone", description: "Clone the current session branch" },
						{ value: "/export", label: "/export", description: "Export conversation to HTML or JSONL" },
						{ value: "/import", label: "/import", description: "Import local JSONL conversation history" },
						{ value: "/questions", label: "/questions", description: "Answer pending or deferred questions" },
					]
				: []),
			{ value: "/tree", label: "/tree", description: "Browse and navigate the session tree" },
			{ value: "/clear", label: "/clear", description: "Clear transcript" },
			{ value: "/quit", label: "/quit", description: "Quit" },
		]) {
			commands.set(item.value, item);
		}
		if (product)
			for (const [name, description] of Object.entries({ ...profileCommands, ...kernelCommands })) {
				const value = `/${name}`;
				commands.set(value, { value, label: value, description });
			}
		for (const command of [...current.runtime.commands].sort(bySessionOrder)) {
			const value = `/${command.name}`;
			commands.set(value, { value, label: value, description: command.description });
		}
		if (product) {
			for (const skill of current.runtime.skills) {
				const value = `/skill:${skill.name}`;
				commands.set(value, { value, label: value, description: skill.description });
			}
			for (const [alias, canonical] of Object.entries(skillAliases)) {
				if (!commands.has(`/skill:${canonical}`)) continue;
				const value = `/skill:${alias}`;
				if (commands.has(value)) continue;
				commands.set(value, { value, label: value, description: `Workflow · ${canonical}` });
			}
		}
		host.setCommands([...commands.values()]);
	}

	const initialSkipSessionMetadata =
		readOnlySession ||
		(initialSessionManager.isPersisted() &&
			(initialSessionManager.getEntries().length > 0 ||
				options.sessionAction === "resume" ||
				options.sessionAction === "fork"));
	let runtimeHost: RuntimeHost;
	try {
		runtimeHost = await buildRuntimeHost(
			currentSessionManager,
			1,
			initialSkipSessionMetadata,
			initialModelContext?.thinking ?? initialHostThinking,
			initialModelContext,
		);
	} catch (error) {
		view.dispose();
		for (const file of [...sessionLeases.keys()]) releaseLease(file);
		throw error;
	}
	recordModelMetadata(currentSessionManager, sessions.get(runtimeHost)!);
	// Only retire untouched placeholders created here, under their original writer lease.
	const placeholders = new WeakMap<SessionManager, number>();
	function trackPlaceholder(manager: SessionManager) {
		if (!product || !manager.isPersisted() || readOnlySession) return;
		const entries = manager.getEntries();
		if (entries.every((e) => e.type === "model_change" || e.type === "thinking_level_change"))
			placeholders.set(manager, entries.length);
	}
	function retirePlaceholder(manager: SessionManager, file: string) {
		if (!placeholders.has(manager) || externalSessionFiles.has(file)) return false;
		try {
			if (
				manager.getSessionFile() !== file ||
				manager.getEntries().length !== placeholders.get(manager) ||
				!sessionLeases.get(file)?.verify() ||
				sharedBackgroundManager?.jobsForSession(manager.getSessionId()).length ||
				sessionSideContent(options.agentDir, manager.getCwd(), manager.getSessionId())
			)
				return false;
			const stat = lstatSync(file);
			if (!stat.isFile() || stat.nlink !== 1 || !sessionFileMatchesManager(file, manager)) return false;
			unlinkSync(file);
			return true;
		} catch {
			return false;
		}
	}
	if ((!options.sessionAction || options.sessionAction === "new") && !options.sessionId && !options.sessionName)
		trackPlaceholder(initialSessionManager);
	runtimeUnsubscribe = bindRuntimeEvents(runtimeHost);
	view.bind(runtimeHost, sessions.get(runtimeHost)!);
	const initialBackgroundFeature = runtimeHost.features.find(
		(feature): feature is BackgroundFeature => feature.id === "background" && "manager" in feature,
	);
	initialBackgroundFeature?.flushQueuedNotifications?.();
	persistStateFor(currentSessionManager, selected, sessions.get(runtimeHost)?.thinkingLevel);
	let initialReturnSummaryLines: string[] = [];
	if (initialSessionManager.isPersisted() && options.sessionAction === "resume" && !options.noSession) {
		try {
			const currentSummaryState: ReturnSummaryCurrent = captureReturnSummaryState(
				runtimeHost,
				currentSessionManager,
				selected,
				sessions.get(runtimeHost)?.thinkingLevel,
			);
			currentSummaryState.goalArmed = goalActivationOf(runtimeHost) === "armed";
			initialReturnSummaryLines = buildSessionReturnSummary({
				label: "resumed",
				sessionId: currentSessionManager.getSessionId(),
				...(parentSessionIdOf(currentSessionManager) === undefined
					? {}
					: { parentSessionId: parentSessionIdOf(currentSessionManager) }),
				branchLeafId: currentSessionManager.getLeafId() ?? null,
				current: currentSummaryState,
				externalChange: currentSessionIsExternallyChanged(),
			}).lines;
		} catch {
			initialReturnSummaryLines = [];
		}
	}
	let runningShell: AbortController | undefined;
	let initialRestoreTimer: ReturnType<typeof setTimeout> | undefined;
	let stopPromise: Promise<void> | undefined;
	function stop(code = 0): Promise<void> {
		if (stopPromise !== undefined) return stopPromise;
		if (exitCode === null) exitCode = Number.isSafeInteger(code) ? code : 0;
		stopped = true;
		if (initialRestoreTimer !== undefined) {
			clearTimeout(initialRestoreTimer);
			initialRestoreTimer = undefined;
		}
		saveController?.abort();
		runningShell?.abort();
		detectCurrentSessionExternalChange();
		pendingInputs.length = 0;
		void runtimeHost.agentsPanel?.dequeueChat?.(undefined, true);
		for (const entry of mainFollowUps.splice(0).reverse()) {
			entry.cancel.abort();
			entry.pictures?.restore();
		}
		const exitingJobs =
			sharedBackgroundManager
				?.jobsForSession(currentSessionManager.getSessionId())
				.filter((job) => job.status === "running" || job.status === "stopping") ?? [];
		const otherExitingJobs = sharedBackgroundManager?.otherRunningCount(currentSessionManager.getSessionId()) ?? 0;
		if (exitingJobs.length > 0 || otherExitingJobs > 0) {
			const labels = exitingJobs.slice(0, 4).map((job) => job.id + (job.name ? ` (${job.name})` : ""));
			const own =
				exitingJobs.length > 0
					? `Background job${exitingJobs.length === 1 ? "" : "s"} still running at exit: ${labels.join(", ")}${
							exitingJobs.length > 4 ? ` +${exitingJobs.length - 4} more` : ""
						}. `
					: "";
			const other =
				otherExitingJobs > 0
					? `${otherExitingJobs} background job${otherExitingJobs === 1 ? "" : "s"} in other conversations still running. `
					: "";
			view.line(`${own}${other}Detached jobs keep running; attached jobs are stopped with this terminal.`);
		}
		let firstError: unknown;
		stopPromise = (async () => {
			// Managed exit bypasses Pi's normal shutdown. Pop keyboard reporting and
			// consume in-flight key releases while the tty is still in raw mode.
			if (process.stdin.isRaw) {
				try {
					await terminal.drainInput();
				} catch (error) {
					firstError = error;
				}
			}
			// Dispose dialogs before persisting their final ask-user records.
			try {
				view.dispose();
			} catch (error) {
				firstError ??= error;
			}
			runtimeUnsubscribe?.();
			runtimeUnsubscribe = undefined;
			// Let canceled/closed question dialogs finish appending their final
			// ask-user-state records before the branch leaf is persisted.
			await new Promise<void>((resolve) => setImmediate(resolve));
			await Promise.resolve();
			persistStateFor(currentSessionManager, selected, sessions.get(runtimeHost)?.thinkingLevel);
			// If a /new|/resume|/fork switch is mid-build/publish/cleanup, wait for its
			// catch cleanup (candidate host dispose + candidate file removal) before exit.
			// Do not wait while a lifecycle hook is blocked before candidate build: that
			// hook may only be released after stop() returns (existing stop-during-hook
			// contract), and no candidate exists yet.
			if (activeSwitch !== undefined && switchCandidateInFlight) {
				try {
					await activeSwitch;
				} catch {
					// The switch error is already handled by the session command chain;
					// cleanup of candidate host/file still completed before settling.
				}
			}
			try {
				await runtimeHost.runtime.session.abort();
			} catch {
				// Best-effort cancellation of an active run before disposal.
			}
			try {
				await disposeHost(runtimeHost);
			} catch (error) {
				firstError ??= error;
			}
			for (const { host } of parked.values()) {
				try {
					await disposeHost(host);
				} catch (error) {
					firstError ??= error;
				}
			}
			parked.clear();
			confirmCurrentSessionOwnWrites();
			if (!readOnlySession && currentSessionFile) retirePlaceholder(currentSessionManager, currentSessionFile);
			try {
				sharedBackgroundManager?.shutdown();
			} catch {
				// Best-effort shutdown of process-bound jobs; detached records persist.
			}
			sharedBackgroundManager = undefined;
			for (const file of [...sessionLeases.keys()]) releaseLease(file);
			resolveExit(exitCode ?? 0);
			if (firstError !== undefined) throw firstError;
		})();
		return stopPromise;
	}

	function appendError(error: unknown): void {
		if (!stopped) view.line(`error: ${redactRuntimeErrorText(error)}`);
	}

	function reopenCurrent() {
		const manager = currentSessionManager;
		const source = { cwd: options.cwd, agentDir: options.agentDir, sessionId: manager.getSessionId() };
		if (manager.isPersisted()) return openSessionTreePoint(source, manager.getLeafId());
		// Rebind accounts and settings without looking up a same-ID disk session.
		return SessionManager.inMemory(resolve(options.cwd), undefined, [manager.getHeader()!, ...manager.getEntries()]);
	}

	function requirePersistentSessionManager(action: string): void {
		if (!currentSessionManager.isPersisted()) {
			throw new Error(
				`${action} requires a persistent session manager (start the TUI with --session-action new|resume|fork)`,
			);
		}
	}

	function parseSessionCommand(
		clean: string,
	):
		| { readonly kind: "new"; readonly extra: string }
		| { readonly kind: "resume"; readonly sessionId: string }
		| { readonly kind: "fork"; readonly parentSessionId: string }
		| { readonly kind: "reload" }
		| { readonly kind: "tree" }
		| { readonly kind: "transfer"; readonly action: string; readonly argument: string }
		| undefined {
		if (product && clean === "/reload") return { kind: "reload" };
		const transfer = product && /^\/(clone|export|import)(?:\s+(.+))?$/u.exec(clean);
		if (transfer) return { kind: "transfer", action: transfer[1]!, argument: transfer[2] ?? "" };
		if (clean === "/tree") return { kind: "tree" };
		if (clean === "/new" || /^\/new\s+/.test(clean)) {
			return { kind: "new", extra: clean.slice(4).trim() };
		}
		if (clean === "/resume" || /^\/resume\s+/.test(clean)) {
			return { kind: "resume", sessionId: clean.slice(7).trim() };
		}
		if (clean === "/fork" || /^\/fork\s+/.test(clean)) {
			return { kind: "fork", parentSessionId: clean.slice(5).trim() };
		}
		return undefined;
	}

	async function routeForManager(
		manager: SessionManager,
		action: SessionLifecycleAction,
		requestedThinking?: AgentSession["thinkingLevel"],
	): Promise<Route> {
		const currentSession = sessions.get(runtimeHost);
		if (!store) {
			return {
				modelRuntime,
				model,
				selection: selected,
				thinking:
					requestedThinking ??
					(action === "new" ? options.thinkingLevel : (currentSession?.thinkingLevel ?? options.thinkingLevel)),
			};
		}
		const context = manager.buildSessionContext();
		const sessionStore = contextStoreFor(manager.getSessionId());
		let saved: ModelSelection | undefined;
		if (action !== "new") {
			try {
				saved = sessionStore?.getLeafModel(manager.getLeafId() ?? null);
			} catch {
				saved = undefined;
			}
			if (!saved) saved = modelSelectionFromBranch(manager.getBranch());
		}
		const savedSelection: Selection | null = saved ? { provider: saved.provider, model: saved.model } : null;
		const sessionModel =
			savedSelection ?? (context.model ? { provider: context.model.provider, model: context.model.modelId } : null);
		const savedDefault = (await store.getDefault().catch(() => null)) as Selection | null;
		const candidates: { selection: Selection; source: "session" | "default" | "current" }[] = [];
		const add = (selection: Selection | null | undefined, source: "session" | "default" | "current") => {
			if (!selection) return;
			if (
				candidates.some((c) => c.selection.provider === selection.provider && c.selection.model === selection.model)
			)
				return;
			candidates.push({ selection, source });
		};
		if (action === "new") {
			add(savedDefault, "default");
			add(selected, "current");
		} else {
			add(sessionModel, "session");
			add(savedDefault, "default");
			add(selected, "current");
		}
		let resolved: Awaited<ReturnType<typeof resolveSelection>> | undefined;
		let reachedFallback: { selection: Selection; source: "session" | "default" | "current" } | undefined;
		for (const candidate of candidates) {
			try {
				resolved = await resolveSelection(candidate.selection);
				reachedFallback = candidate;
				break;
			} catch {
				// Try the next available configuration; keep the first failure for the notice.
			}
		}
		let notice: string | undefined;
		if (!resolved) {
			if (candidates[0])
				notice = `${candidates[0].source === "session" ? "Session model" : "Saved default model"} ${selectionRef(candidates[0].selection)} is unavailable. Use /model to choose a model.`;
			resolved = await resolveSelection(null);
		} else if (
			reachedFallback &&
			candidates[0] &&
			(reachedFallback.selection.provider !== candidates[0].selection.provider ||
				reachedFallback.selection.model !== candidates[0].selection.model)
		) {
			notice = `${candidates[0].source === "session" ? "Session model" : "Saved default model"} ${selectionRef(candidates[0].selection)} is unavailable. Using ${selectionRef(reachedFallback.selection)}; use /model to choose another.`;
		}
		const hasThinkingEntry = manager.getBranch().some((entry) => entry.type === "thinking_level_change");
		let thinking: AgentSession["thinkingLevel"] | undefined;
		if (requestedThinking !== undefined) thinking = requestedThinking;
		else if (action === "new") thinking = options.thinkingLevel;
		else {
			const chosen = reachedFallback?.selection;
			if (
				saved?.thinking !== undefined &&
				chosen &&
				chosen.provider === saved.provider &&
				chosen.model === saved.model
			) {
				thinking = saved.thinking as AgentSession["thinkingLevel"];
			} else if (hasThinkingEntry) {
				thinking = context.thinkingLevel as AgentSession["thinkingLevel"];
			}
		}
		return {
			modelRuntime: resolved.modelRuntime,
			model: resolved.model,
			selection: resolved.selection,
			thinking,
			...(notice === undefined ? {} : { notice }),
		};
	}

	function recordModelMetadata(manager: SessionManager, session: AgentSession): void {
		if (readOnlySession) return;
		if (currentSessionFile !== undefined && externalSessionFiles.has(currentSessionFile)) return;
		try {
			const beforeCount = manager.getEntries().length;
			const rawActive = session.model;
			const active =
				rawActive && !(rawActive.provider === "unknown" && rawActive.id === "unknown") ? rawActive : undefined;
			const context = manager.buildSessionContext();
			// Never invent metadata on untouched resumed files; record only new sessions,
			// explicit model switches, or a fallback away from an unavailable recorded model.
			if (
				active &&
				(beforeCount === 0 ||
					(context.model !== null &&
						(context.model.provider !== active.provider || context.model.modelId !== active.id)))
			) {
				manager.appendModelChange(active.provider, active.id);
			}
			const after = manager.buildSessionContext();
			if (beforeCount === 0 || (context.model !== null && after.thinkingLevel !== session.thinkingLevel)) {
				manager.appendThinkingLevelChange(session.thinkingLevel);
			}
			if (currentSessionFile !== undefined && currentSessionManager.getSessionId() === manager.getSessionId()) {
				saveSessionFingerprint(currentSessionFile, manager.getSessionId());
			}
		} catch (error) {
			if (!stopped) appendError(error);
		}
	}

	class BranchCancelled extends Error {}
	function switchSession(
		action: SessionLifecycleAction,
		label: string,
		prepareTarget: () => {
			readonly manager: SessionManager;
			readonly sessionFile?: string;
			readonly summary?: { entryId: string; customInstructions?: string };
			readonly preserveThinking?: AgentSession["thinkingLevel"];
			readonly route?: Route;
			readonly selection?: Selection | null;
		},
	): Promise<void> {
		if (stopped) return Promise.reject(new Error("native-tui controller is stopped"));
		const task = (async (): Promise<void> => {
			const previousReadOnly = readOnlySession;
			if (!readOnlySession) {
				detectCurrentSessionExternalChange();
				persistStateFor(currentSessionManager, selected, sessions.get(runtimeHost)?.thinkingLevel);
			}
			const previousSessionIdForSwitch = currentSessionManager.getSessionId();
			await runtimeHost.agentsPanel?.dequeueChat?.();
			view.flushSessionDrafts?.();
			const previousSummaryState = captureReturnSummaryState(
				runtimeHost,
				currentSessionManager,
				selected,
				sessions.get(runtimeHost)?.thinkingLevel,
			);
			const targetWarnings: string[] = [];
			let returnSummaryLines: string[] = [];
			try {
				const previousHost = runtimeHost;
				const previousRoute = { modelRuntime, model, selected };
				const nextGeneration = lastGeneration + 1;
				const outgoingManager = currentSessionManager;
				// A worker can finish while the replacement view is being prepared.
				const hadRunningWorker = (previousHost.agentsPanel?.overview().running ?? 0) > 0;
				let returning = false;
				let retain = false;
				let candidateHost: RuntimeHost | undefined;
				let candidateManager: SessionManager | undefined;
				let candidateFile: string | undefined;
				let candidateLeaseFile: string | undefined;
				let candidateReadOnly = false;
				let published = false;
				let previousSessionFileForSwitch: string | undefined;
				try {
					await previousHost.runtime.runSessionTransition(action, async () => {
						if (stopped) throw new Error("native-tui controller is stopped");
						const target = prepareTarget();
						candidateManager = target.manager;
						candidateFile = target.sessionFile;
						const candidateFileForLock =
							candidateFile ?? (candidateManager.isPersisted() ? candidateManager.getSessionFile() : undefined);
						const candidateResolved = candidateFileForLock ? resolve(candidateFileForLock) : undefined;
						if (
							candidateResolved !== undefined &&
							candidateResolved !== currentSessionFile &&
							!sessionLeases.get(candidateResolved)?.verify()
						) {
							const lockError = acquireLease(candidateResolved, candidateManager.getSessionId());
							if (lockError !== undefined) {
								if (lockError.startsWith("SESSION_LOCKED:")) {
									candidateReadOnly = true;
									targetWarnings.push(
										`${lockError} This terminal is viewing the session read-only. Use "/fork ${candidateManager.getSessionId()}" or /new to work on a writable copy.`,
									);
								} else {
									throw new Error(lockError);
								}
							} else candidateLeaseFile = candidateResolved;
						} else if (
							candidateResolved !== undefined &&
							previousReadOnly &&
							candidateResolved === currentSessionFile
						) {
							candidateReadOnly = true;
						}
						if (candidateResolved !== undefined && externalSessionFiles.has(candidateResolved)) {
							candidateReadOnly = true;
						}
						if (!candidateReadOnly && candidateResolved !== undefined && candidateManager.isPersisted()) {
							const managerMatchesFile = sessionFileMatchesManager(candidateResolved, candidateManager);
							const savedFingerprint = loadSavedFingerprint(candidateManager.getSessionId());
							const fingerprintChanged =
								savedFingerprint !== undefined && hasSessionChanged(candidateResolved, savedFingerprint);
							if (!managerMatchesFile || fingerprintChanged) {
								externalSessionFiles.add(candidateResolved);
								candidateReadOnly = true;
								targetWarnings.push(
									`SESSION_CHANGED: session file changed outside PhysGo; opened in read-only mode to avoid overwriting. ` +
										`Review and use "/fork ${candidateManager.getSessionId()}" to continue on a writable copy.`,
								);
							}
						}
						const candidateStore = contextStoreFor(candidateManager.getSessionId());
						const sameSession = candidateManager.getSessionId() === currentSessionManager.getSessionId();
						if (!candidateReadOnly && action === "resume" && label === "resumed" && !sameSession) {
							const leafWarning = restoreStoredLeaf(candidateManager, candidateStore);
							if (leafWarning) targetWarnings.push(leafWarning);
						}
						switchCandidateInFlight = true;
						const targetRoute =
							target.route ?? (await routeForManager(candidateManager, action, target.preserveThinking));
						let built: RuntimeHost;
						const held = parked.get(candidateManager.getSessionId());
						if (held) {
							if (
								candidateReadOnly ||
								held.file !== candidateResolved ||
								!sessionLeases.get(held.file)?.verify() ||
								!sessionFileMatchesManager(held.file, held.manager) ||
								action !== "resume" ||
								label !== "resumed"
							)
								throw new Error("Cannot reconnect worker to a changed, locked or different session.");
							candidateManager = held.manager;
							built = held.host;
							returning = true;
						} else {
							buildingReadOnly = candidateReadOnly;
							try {
								built = await buildRuntimeHost(
									candidateManager,
									nextGeneration,
									true,
									targetRoute.thinking,
									targetRoute,
								);
							} finally {
								buildingReadOnly = false;
							}
						}
						candidateHost = built;
						if (stopped) throw new Error("native-tui controller is stopped");
						if (built.runtime.session.id !== candidateManager.getSessionId()) {
							throw new Error("candidate session id does not match its session manager");
						}
						if (resolve(built.runtime.session.cwd) !== resolve(options.cwd)) {
							throw new Error("candidate session cwd does not match the controller workspace");
						}
						if (target.summary) {
							const summary = target.summary;
							const candidate = sessions.get(built)!;
							if (!view.summarizeBranch) throw new Error("Branch summary unavailable");
							const ok = await view.summarizeBranch(candidate, async () => {
								if (offlineFaux && options.fauxReply)
									faux?.appendResponses([fauxAssistantMessage(options.fauxReply)]);
								const result = await built.runtime.navigateTree(summary.entryId, {
									summarize: true,
									customInstructions: summary.customInstructions,
								});
								return !result.cancelled && !result.aborted;
							});
							if (!ok || stopped) throw new BranchCancelled();
						}
						await view.preparePresentation?.();
						if (stopped) throw new Error("native-tui controller is stopped");
						updateCommandCompletions(view, built);
						retain =
							!previousReadOnly &&
							!!currentSessionFile &&
							outgoingManager.isPersisted() &&
							!sameSession &&
							!externalSessionFiles.has(currentSessionFile) &&
							(hadRunningWorker || (previousHost.agentsPanel?.overview().running ?? 0) > 0);
						if (retain && currentSessionFile) {
							parked.set(previousSessionIdForSwitch, {
								host: previousHost,
								manager: outgoingManager,
								file: currentSessionFile,
							});
							foregrounds.get(previousHost)?.suspend();
						}
						view.bind(built, sessions.get(built)!, label);
						runtimeUnsubscribe?.();
						runtimeUnsubscribe = bindRuntimeEvents(built);
						runtimeHost = built;
						currentSessionManager = candidateManager;
						previousSessionFileForSwitch = currentSessionFile;
						currentSessionFile = candidateResolved ?? currentSessionFile;
						modelRuntime = targetRoute.modelRuntime;
						model = targetRoute.model;
						selected = targetRoute.selection;
						readOnlySession = candidateReadOnly;
						published = true;
						if (returning) {
							parked.delete(candidateManager.getSessionId());
							foregrounds.get(built)?.resume();
						} else lastGeneration = nextGeneration;
						if (!readOnlySession) recordModelMetadata(candidateManager, sessions.get(built)!);
						if (action === "new" && label === "new") trackPlaceholder(candidateManager);
						persistStateFor(
							candidateManager,
							targetRoute.selection ?? selected,
							sessions.get(built)?.thinkingLevel,
						);
						const backgroundFeature = built.features.find(
							(feature): feature is BackgroundFeature => feature.id === "background" && "manager" in feature,
						);
						backgroundFeature?.flushQueuedNotifications?.();
						try {
							const currentSummaryState: ReturnSummaryCurrent = captureReturnSummaryState(
								built,
								candidateManager,
								selected,
								sessions.get(built)?.thinkingLevel,
							);
							currentSummaryState.goalArmed = goalActivationOf(built) === "armed";
							const summaryLabel =
								label === ""
									? "reloaded"
									: label === "updated" && target.selection !== undefined
										? "model"
										: label;
							returnSummaryLines = buildSessionReturnSummary({
								label: summaryLabel,
								sessionId: candidateManager.getSessionId(),
								...(parentSessionIdOf(candidateManager) === undefined
									? {}
									: { parentSessionId: parentSessionIdOf(candidateManager) }),
								branchLeafId: candidateManager.getLeafId() ?? null,
								previous: previousSummaryState,
								current: currentSummaryState,
								externalChange: candidateResolved !== undefined && externalSessionFiles.has(candidateResolved),
							}).lines;
						} catch {
							returnSummaryLines = [];
						}
						if (targetRoute.notice && !stopped) view.line(targetRoute.notice);
					});
				} catch (error) {
					modelRuntime = previousRoute.modelRuntime;
					model = previousRoute.model;
					selected = previousRoute.selected;
					if (!published && retain) {
						parked.delete(previousSessionIdForSwitch);
						foregrounds.get(previousHost)?.resume();
					}
					if (candidateHost !== undefined && !returning) {
						try {
							await disposeHost(candidateHost);
						} catch {
							// Candidate cleanup is best-effort; preserve the transition failure.
						}
					}
					if (!published && candidateLeaseFile !== undefined) releaseLease(candidateLeaseFile);
					if (!published && action !== "resume" && candidateFile !== undefined) {
						try {
							removeCandidateSessionFile(candidateFile, resolve(options.agentDir, "sessions"));
						} catch {
							// Preserve the transition failure; do not escape the explicit sessions dir.
						}
					}
					throw error;
				}
				const previousSessionWritable =
					!previousReadOnly &&
					(previousSessionFileForSwitch === undefined || !externalSessionFiles.has(previousSessionFileForSwitch));
				if (published && previousSessionWritable) {
					const previousGoal = previousHost.features.find((feature) => feature.id === "goal") as
						| { suspendForSessionSwitch?(reason?: string): boolean }
						| undefined;
					previousGoal?.suspendForSessionSwitch?.("session-switch");
				}
				if (!retain && previousHost !== candidateHost) {
					try {
						await disposeHost(previousHost);
					} catch (error) {
						appendError(error);
					}
				}
				if (
					!retain &&
					previousSessionFileForSwitch !== undefined &&
					previousSessionFileForSwitch !== currentSessionFile
				) {
					const file = previousSessionFileForSwitch;
					if (
						published &&
						previousSessionWritable &&
						((action === "resume" && label === "resumed") || (action === "new" && label === "new")) &&
						retirePlaceholder(outgoingManager, file)
					)
						previousSessionFileForSwitch = undefined;
					releaseLease(file);
				}
				if (
					!previousReadOnly &&
					previousSessionFileForSwitch !== undefined &&
					!externalSessionFiles.has(previousSessionFileForSwitch)
				)
					saveSessionFingerprint(previousSessionFileForSwitch, previousSessionIdForSwitch);
				if (published && !stopped) {
					for (const warning of targetWarnings) view.line(warning);
					for (const line of returnSummaryLines) view.line(line);
				}
			} finally {
				switchCandidateInFlight = false;
			}
		})();
		const tracked = task.finally(() => {
			if (activeSwitch === tracked) activeSwitch = undefined;
		});
		activeSwitch = tracked;
		return tracked;
	}

	async function runSessionCommand(
		command: NonNullable<ReturnType<typeof parseSessionCommand>>,
	): Promise<undefined | false> {
		if (stopped) throw new Error("native-tui controller is stopped");
		if (command.kind === "reload") {
			const session = sessions.get(runtimeHost)!;
			const panel = runtimeHost.agentsPanel;
			if (!session.isIdle || session.isCompacting || panel?.threads().length || panel?.snapshot().agents.length) {
				view.line("Finish active work and close agents and Chat threads before reloading.");
				return false;
			}
			await switchSession("resume", "", () => ({
				manager: reopenCurrent(),
				// A session with no messages yet has no resumable model state in Pi.
				preserveThinking: session.thinkingLevel,
			}));
			await view.reloadKeybindings?.();
			view.line("Reloaded managed settings, skills and session resources");
			return;
		}
		if (command.kind === "transfer") {
			const { action, argument } = command;
			requirePersistentSessionManager(action);
			if (action === "clone") {
				if (argument) throw new Error("Usage: /clone");
				await switchSession("fork", "cloned", () => cloneSession(currentSessionManager));
				view.line("Cloned session");
				return;
			}
			const root = options.hostOverrides?.workflow ? options.hostOverrides.workflowWriteRoot : options.cwd;
			if (!root) throw new Error("A separate authorized work directory is required");
			const { secrets } = runtimeHost.permission.snapshot;
			if (action === "export") {
				const path = exportSession(currentSessionManager, root, argument, secrets);
				view.line(`Exported to ${path}`);
				return;
			}
			if (!argument || /[\p{Cc}\p{Cf}]/u.test(argument)) throw new Error("Usage: /import <file.jsonl>");
			const generation = runtimeHost.runtime.session.generation;
			const requestId = randomUUID();
			const answer = await view.portsForGeneration(generation).decisionPort.request({
				requestId,
				kind: "confirm",
				title: "Import conversation as untrusted history?",
				body: [root, argument, "Text only. Historical tool calls and approvals cannot execute."].join("\n"),
			});
			if (
				answer.requestId !== requestId ||
				answer.action !== "approve" ||
				stopped ||
				runtimeHost.runtime.session.generation !== generation
			)
				return false;
			await switchSession("new", "imported", () => importSession(currentSessionManager, root, argument, secrets));
			view.line("Imported session");
			return;
		}
		if (command.kind === "new") {
			if (command.extra.length > 0) {
				throw new Error("usage: /new");
			}
			if (currentSessionManager.isPersisted()) {
				await switchSession("new", "new", () => {
					const created = openSessionManagerForAction({
						cwd: options.cwd,
						agentDir: options.agentDir,
						action: "new",
					});
					return { manager: created.manager, sessionFile: created.sessionFile };
				});
			} else {
				await switchSession("new", "new", () => ({
					manager: SessionManager.inMemory(resolve(options.cwd)),
				}));
			}
			return;
		}
		if (command.kind === "resume") {
			requirePersistentSessionManager("resume");
			if (!command.sessionId && !view.selectResumeSession) throw new Error("resume requires a session id");
			const sessionId = command.sessionId || (await view.selectResumeSession?.());
			if (!sessionId || stopped) return false;
			await switchSession("resume", "resumed", () => {
				const source = { cwd: options.cwd, agentDir: options.agentDir, sessionId };
				if (sessionId === currentSessionManager.getSessionId())
					return { manager: openSessionTreePoint(source, currentSessionManager.getLeafId()) };
				return openSessionManagerForAction({ ...source, action: "resume" });
			});
			return;
		}
		if (command.kind === "tree" || (!command.parentSessionId && view.selectForkPoint)) {
			const tree = command.kind === "tree";
			const session = sessions.get(runtimeHost)!;
			const hasChoices = tree
				? currentSessionManager.getEntries().length > 0
				: session.getUserMessagesForForking().length > 0;
			if (!hasChoices) {
				view.line(tree ? "No entries in session" : "No messages to fork from");
				return false;
			}
			requirePersistentSessionManager(tree ? "navigate the tree" : "fork");
			const source = { cwd: options.cwd, agentDir: options.agentDir, sessionId: runtimeHost.runtime.session.id };
			let initial: string | undefined;
			chooseEntry: while (!stopped) {
				const entryId = tree ? await view.selectTreePoint?.(initial) : await view.selectForkPoint?.();
				if (!entryId || stopped) return false;
				const entry = currentSessionManager.getEntry(entryId);
				if (!entry) throw new Error("Selected entry is no longer in the current session.");
				const point = resolveSessionPoint(entry);
				if (tree) {
					if (point.leaf === currentSessionManager.getLeafId() && point.draft === undefined) {
						view.line("Already at this point");
						return false;
					}
					initial = entryId;
					let summary: { entryId: string; customInstructions?: string } | undefined;
					if (!session.settingsManager.getBranchSummarySkipPrompt() && view.select) {
						while (!stopped) {
							const choice = await view.select("Summarize branch?", [
								"No summary",
								"Summarize",
								"Summarize with custom prompt",
							]);
							if (!choice) continue chooseEntry;
							if (choice === "Summarize with custom prompt") {
								const customInstructions = await view.branchInstructions?.();
								if (customInstructions === undefined) continue;
								summary = { entryId, customInstructions };
							} else if (choice === "Summarize") summary = { entryId };
							break;
						}
					}
					if (stopped) return false;
					const leaf = summary ? currentSessionManager.getLeafId() : point.leaf;
					try {
						await switchSession("resume", "branch", () => ({
							manager: openSessionTreePoint(source, leaf),
							summary,
						}));
					} catch (error) {
						if (error instanceof BranchCancelled) continue;
						throw error;
					}
				} else {
					await switchSession("fork", "forked", () => openSessionMessageFork(source, entryId));
				}
				if (point.draft) view.setSessionDraft?.(point.draft);
				return;
			}
			return false;
		}
		requirePersistentSessionManager("fork");
		const parentSessionId =
			command.parentSessionId.length > 0 ? command.parentSessionId : runtimeHost.runtime.session.id;
		await switchSession("fork", "forked", () => {
			const forked = openSessionManagerForAction({
				cwd: options.cwd,
				agentDir: options.agentDir,
				action: "fork",
				parentSessionId,
			});
			return { manager: forked.manager, sessionFile: forked.sessionFile };
		});
	}

	let sessionCommandPending = false;
	type PendingInput = { readonly kind: "prompt"; readonly text: string } | { readonly kind: "clear" };
	const pendingInputs: PendingInput[] = [];
	const mainFollowUps: { owner: RuntimeHost; text: string; cancel: AbortController; pictures?: ImageSubmission }[] =
		[];

	function updateMainFollowUps(): void {
		view.setMainFollowUps?.(mainFollowUps.filter(({ owner }) => owner === runtimeHost).map(({ text }) => text));
	}

	function takeMainFollowUps(): string[] {
		const pending = mainFollowUps.splice(0);
		for (const entry of pending) {
			entry.cancel.abort();
			entry.pictures?.restoreMarkers();
		}
		updateMainFollowUps();
		return [...runtimeHost.runtime.cancelSteering(), ...pending.map(({ text }) => text)];
	}

	function restoreMainInput(canceled: string[], announce: boolean): void {
		if (!canceled.length || view.restoreMainInput?.(canceled, announce)) return;
		for (const text of canceled) view.line(`draft (not sent): ${text}`);
		view.line("Press Up at the start of the editor to recall previous submissions.");
	}

	async function executePrompt(text: string, pictures?: ImageSubmission): Promise<void> {
		const owner = runtimeHost;
		if (!pictures) {
			if (/^\s*[!/]/u.test(text)) return runPrompt(text);
			const release = watchRejectedInput(sessions.get(owner)!, () => {
				if (stopped || owner !== runtimeHost) return;
				restoreMainInput([text], false);
				view.line("上下文超限，本轮未完成。请缩短输入或切换更大窗口的模型，再手动发送。");
			});
			try {
				await runPrompt(text);
			} finally {
				release();
			}
			return;
		}
		let completed = false;
		const release = owner.runtime.events.subscribe((event) => {
			if (event.type === "agent_settled" && event.origin === "direct-human")
				completed = event.outcome === "completed";
		});
		try {
			await runPrompt(text, pictures);
		} finally {
			release();
			if (completed) {
				const manager = sessions.get(owner)?.sessionManager;
				const entry = manager
					?.getBranch()
					.findLast(
						(item) =>
							item.type === "message" &&
							item.message.role === "user" &&
							Array.isArray(item.message.content) &&
							item.message.content.some((part) => part.type === "image"),
					);
				if (
					manager &&
					entry?.type === "message" &&
					entry.message.role === "user" &&
					typeof entry.message.content !== "string"
				) {
					try {
						rememberOriginals(
							options.agentDir,
							manager.getSessionId(),
							entry.id,
							entry.message.content.filter((part) => part.type === "image"),
							pictures.images,
						);
					} catch {
						view.line("Original unavailable · History shows the sent image.");
					}
				}
			} else if (!stopped && owner === runtimeHost) pictures.restore();
		}
	}

	async function runPrompt(text: string, pictures?: ImageSubmission): Promise<void> {
		if (stopped) return;
		if (readOnlySession) {
			view.line(
				`SESSION_LOCKED: session "${currentSessionManager.getSessionId()}" is open read-only in this terminal. ` +
					`Use "/fork ${currentSessionManager.getSessionId()}" or /new to work on a writable copy.`,
			);
			return;
		}
		if (detectCurrentSessionExternalChange() || currentSessionIsExternallyChanged()) {
			const sid = currentSessionManager.getSessionId();
			view.line(
				`SESSION_CHANGED: session file changed outside PhysGo; refusing to overwrite. ` +
					`Review the file and use "/fork ${sid}" to continue on a writable copy, or "/new".`,
			);
			return;
		}
		const owner = runtimeHost;
		const warning = unknownWorkflowCommand(text, owner.runtime.commands);
		if (warning) return view.line(warning);
		if (
			product &&
			!selected &&
			!(options.hostOverrides?.workflow === "local" && /^\/wf-save-work (?:--selected )?--no-change$/.test(text)) &&
			(!text.startsWith("/") ||
				/^\/wf-(?!health(?:\s|$)|resume-work(?:\s|$))/.test(text) ||
				!runtimeHost.runtime.commands.some((c) => c.name === text.slice(1).split(/\s/)[0]))
		) {
			// A failed first send is still an explicit session the user may resume by ID.
			placeholders.delete(currentSessionManager);
			view.line("No model · /login to add an API key or /model to select a provider.");
			return;
		}
		if (offlineFaux && options.fauxReply) faux?.appendResponses([fauxAssistantMessage(options.fauxReply)]);
		const workState = stateWork(options.agentDir, currentSessionManager);
		workState.start(text);
		promptInFlight = true;
		try {
			if (text === "/state review" && options.hostOverrides?.workflow === "local") {
				const review = await prepareReview(workState, view.select, (s) => view.line(s));
				if (!review || owner !== runtimeHost || stopped) return;
				text = review;
			} else if (/^\/wf-save-work(?:\s|$)/.test(text) && options.hostOverrides?.workflow === "local") {
				saveController = new AbortController();
				const prompt = await prepareSave(
					workState,
					text,
					owner,
					saveController.signal,
					(s) => view.line(s),
					view.select,
					sessions.get(owner)?.messages,
				);
				if (!prompt || saveController.signal.aborted || owner !== runtimeHost || stopped) return;
				workState.instructions = prompt;
				// The locked snapshot is the only input for a partial save. Do not
				// repeat exclusions as fresh user instructions in the slash command.
				if (workState.saveTurn === "recovery" || workState.batch?.ranges.some((r) => r.points.some((p) => p.spans)))
					text = "/wf-save-work";
			}
			if (product && text.startsWith("/skill:")) {
				const resolved = resolveSkill(text, runtimeHost.runtime);
				if (!resolved) {
					view.line("Unknown skill. Use /skills.");
					return;
				}
				text = resolved;
			}
			await owner.runtime.session.prompt(text, {
				origin: "direct-human",
				...(pictures ? { images: pictures.images } : {}),
			});
		} catch (error) {
			appendError(error);
		} finally {
			saveController = undefined;
			const batch = workState.batch;
			const verified = workState.finish();
			if (batch && !stopped) {
				if (verified) workState.selected.clear();
				view.line(
					verified
						? `Saved · ${batch.ranges.length} ranges · ${workState.choices.length} remaining · ${workState.count} unsaved sessions`
						: "Save unverified · 未核实保存回执，选区保留。",
				);
				if (verified && owner === runtimeHost) hintReview(workState, (s) => view.line(s));
			}
			promptInFlight = false;
			if (!stopped && owner === runtimeHost) restoreMainInput(owner.runtime.takeSettledSteering(), true);
			persistStateFor(currentSessionManager, selected, sessions.get(owner)?.thinkingLevel);
		}
	}
	function queueInput(input: PendingInput, label: string): void {
		pendingInputs.push(input);
		view.line(`queued: ${label}`);
	}

	function showUnsentInputs(): void {
		if (pendingInputs.length === 0) return;
		for (const input of pendingInputs) {
			view.line(input.kind === "clear" ? "command (not run): /clear" : `draft (not sent): ${input.text}`);
		}
		if (pendingInputs.some((input) => input.kind === "prompt")) {
			// Editor submissions are already in history. Keep the live draft and cursor intact.
			view.line("Press Up at the start of the editor to recall previous submissions.");
		}
		pendingInputs.length = 0;
	}

	async function flushPendingInputs(): Promise<void> {
		while (pendingInputs.length > 0 && !stopped) {
			const next = pendingInputs.shift();
			if (next === undefined) break;
			if (next.kind === "clear") {
				view.clear();
				continue;
			}
			view.prompt?.(next.text);
			await executePrompt(next.text);
		}
	}

	let profilePending = false;
	async function activate(
		selection: Selection | null,
		persist = true,
		preserveThinking?: AgentSession["thinkingLevel"],
	) {
		if (!store || stopped) return;
		const resolved = await resolveSelection(selection);
		const current = sessions.get(runtimeHost);
		const sameModel =
			!!selection &&
			current?.model !== undefined &&
			current.model.provider === selection.provider &&
			current.model.id === selection.model;
		const settings = current?.settingsManager;
		if (current?.model && resolved.model && !sameModel) {
			const target = resolved.model;
			const available = inputBudget(current.settingsManager, target);
			if (available < inputBudget(current.settingsManager, current.model)) {
				const manager = current.sessionManager;
				const runtime = runtimeHost.runtime;
				const { config, warnings } = loadCompactionConfig({ agentDir: options.agentDir });
				const estimate = () => estimateSwitchRequest(current, target);
				let required = estimate();
				const canReduce =
					available > 0 &&
					required != null &&
					required > available &&
					current.isIdle &&
					!current.pendingMessageCount &&
					!readOnlySession &&
					!detectCurrentSessionExternalChange() &&
					config.mode !== "off" &&
					!warnings.length &&
					runtime.commands.some((cmd) => cmd.name === "compaction");
				if (canReduce) {
					const command = async (args: string) =>
						runtime.session.prompt("/compaction " + args, { origin: "direct-human" });
					const leaf = manager.getLeafId();
					const cards = dryRunCardPlan({
						sessionId: manager.getSessionId(),
						leafId: leaf,
						generation: runtime.session.generation,
						capturedAt: Date.now(),
						contextWindow: current.model.contextWindow,
						reserveTokens: current.settingsManager.getCompactionReserveTokens(current.model),
						branchEntries: manager.getBranch(),
						projection: manager.buildSessionProjection(),
					});
					if (cards.eligible && cards.plan?.length) {
						await command("card preview");
						await command("card confirm");
						if (manager.getLeafId() === leaf)
							throw Error("Model switch cancelled. Context cards were not applied.");
						required = estimate();
					}
					if (
						required != null &&
						required > available &&
						manager.buildSessionProjection().messages.filter((m) => m.role === "user").length > 2
					) {
						switchingTo = target;
						try {
							await command(
								"preview Fit " +
									available +
									" input tokens. Retain open tasks, latest corrections and original evidence references.",
							);
						} finally {
							switchingTo = undefined;
						}
						required = estimate();
					}
				}
				if (required == null || required > available)
					throw new Error(
						"Model switch cancelled: target input budget " +
							available +
							" tokens, estimated request " +
							(required ?? "unknown") +
							". Split the task or choose a larger window.",
					);
			}
		}
		const scopedLevel = selection
			? options.scopedModels?.find(
					({ model: item }) => item.provider === selection.provider && item.id === selection.model,
				)?.thinkingLevel
			: undefined;
		const preferred = selection
			? (scopedLevel ??
				settings?.getModelThinkingLevel(selection.provider, selection.model) ??
				settings?.getDefaultThinkingLevel())
			: undefined;
		const thinking = preserveThinking ?? (sameModel ? (current?.thinkingLevel ?? "off") : preferred) ?? "off";
		const route: Route = {
			modelRuntime: resolved.modelRuntime,
			model: resolved.model,
			selection: resolved.selection,
			thinking: thinking as AgentSession["thinkingLevel"],
		};
		await switchSession("resume", "updated", () => ({
			manager: reopenCurrent(),
			preserveThinking: route.thinking,
			route,
			selection: selection ?? null,
		}));
		if (selection && persist) {
			roleDefaultSelection = selection;
			roleDefaultThinking = route.thinking ?? "off";
			defaultSelection = selection;
			try {
				await store.setDefault(selection);
			} catch {
				view.line(
					"Current session switched. Could not save the default model. Check local settings before restarting.",
				);
			}
			view.line(
				"Model ready · " +
					selection.provider +
					"/" +
					selection.model +
					" · Next prompt includes this conversation. Use /new to start fresh.",
			);
		}
	}

	function cycleModel(direction: "forward" | "backward") {
		if (!store || profilePending || sessionCommandPending || stopped) return;
		if (sessions.get(runtimeHost)?.isStreaming) {
			view.line("Finish the current action first.");
			return;
		}
		const account = store;
		profilePending = true;
		promptChain = promptChain
			.then(async () => {
				const [accounts, runtime, scope] = await Promise.all([
					account.listProviders(),
					account.createAuthRuntime(),
					view.modelScope?.() ?? account.getModelScope(),
				]);
				if (stopped) return;
				const configured = new Set(accounts.filter((a) => a.authType).map((a) => a.id));
				const models = runtime.getAvailableSnapshot().filter((m) => configured.has(m.provider));
				const available = new Map(models.map((m) => [`${m.provider}/${m.id}`, m]));
				const pool = scope === null ? models : scope.flatMap((id) => available.get(id) ?? []);
				const index = pool.findIndex((m) => m.provider === selected?.provider && m.id === selected?.model);
				if (!pool.length || (pool.length === 1 && index === 0)) {
					view.line(scope === null ? "Only one model available" : "Only one model in scope");
					return;
				}
				const next =
					pool[
						direction === "forward"
							? (index + 1) % pool.length
							: index < 0
								? pool.length - 1
								: (index + pool.length - 1) % pool.length
					]!;
				const level =
					scope === initialScope
						? options.scopedModels?.find(({ model: m }) => m.provider === next.provider && m.id === next.id)
								?.thinkingLevel
						: undefined;
				await activate({ provider: next.provider, model: next.id }, false, level);
				if (!stopped) view.line(`Switched to ${next.name || next.id}`);
			})
			.catch(appendError)
			.finally(() => {
				profilePending = false;
			});
	}
	function submit(text: string, delivery?: "follow-up", pictures?: ImageSubmission): Promise<void> {
		let clean = text.trim();
		if (clean.length === 0 || stopped) return Promise.resolve();
		if (initialRestoreTimer !== undefined) {
			clearTimeout(initialRestoreTimer);
			initialRestoreTimer = undefined;
		}
		const chatAlias = clean.startsWith("/chat send ") ? runtimeHost.agentsPanel?.activeAlias() : undefined;
		const chatText = clean.slice("/chat send ".length);
		if (chatAlias && !pictures && (profilePending || sessionCommandPending)) {
			view.restoreChatInput?.(chatAlias, chatText);
			view.line("请在切换完成后再发送 Chat 草稿。");
			return Promise.resolve();
		}
		if (pictures) {
			let reason: string | undefined;
			if (profilePending || sessionCommandPending) reason = "切换完成后再发送图片。";
			else if (pictures.alias) {
				if (!clean.startsWith("/chat send ") || runtimeHost.agentsPanel?.activeAlias() !== pictures.alias)
					reason = "侧问已切换，图片未发送。";
			} else if (/^[!/]/u.test(clean)) reason = "请将图片用于普通对话或 Chat 输入框。";
			else if (!model?.input.includes("image") || sessions.get(runtimeHost)?.settingsManager.getBlockImages())
				reason = "当前模型未启用图片输入。请选择支持图片的模型，或删除图片标记后仅发送文字。";
			if (reason) {
				view.line(reason);
				pictures.restore();
				return Promise.resolve();
			}
		}
		if (clean === "/quit" || clean === "/exit") return stop();
		detectCurrentSessionExternalChange();
		const externallyChanged = currentSessionIsExternallyChanged();
		if (readOnlySession || externallyChanged) {
			const parsed = parseSessionCommand(clean);
			const writableTransition =
				parsed !== undefined &&
				(parsed.kind === "new" ||
					parsed.kind === "fork" ||
					(parsed.kind === "transfer" && (parsed.action === "clone" || parsed.action === "import")));
			if (!writableTransition) {
				if (chatAlias && !pictures) view.restoreChatInput?.(chatAlias, chatText);
				pictures?.restore();
				view.line(
					externallyChanged
						? `SESSION_CHANGED: session file changed outside PhysGo; refusing to overwrite. ` +
								`Review the file and use "/fork ${currentSessionManager.getSessionId()}" to continue on a writable copy, or "/new".`
						: `SESSION_LOCKED: session "${currentSessionManager.getSessionId()}" is open read-only in this terminal. ` +
								`Use "/fork ${currentSessionManager.getSessionId()}" or /new to work on a writable copy.`,
				);
				return Promise.resolve();
			}
		}
		if (chatAlias && !pictures && /^\/permissions?(?:\s|$)/u.test(chatText.trim())) clean = chatText.trim();
		if (!chatAlias && !pictures?.alias) view.consumeSubmittedDraft?.(clean);
		if (profilePending) return promptChain;
		const owner = runtimeHost;
		const panel = owner.agentsPanel;
		if (
			!pictures &&
			!sessionCommandPending &&
			product &&
			!clean.startsWith("/") &&
			panel?.isFocused() &&
			panel.activeAlias()
		)
			clean = `/chat send ${clean}`;
		const commandName = clean.split(/\s/)[0]!;
		if (commandName === "/bug" || commandName === "/share") {
			view.line("Command unavailable. Use /export to save a local copy.");
			return Promise.resolve();
		}
		if (product && clean === "/questions") {
			void (view.restorePendingQuestions?.() ?? Promise.resolve(false))
				.then((handled) => {
					if (!handled && !stopped) view.line("No pending questions in this session.");
				})
				.catch((error) => appendError(error));
			return Promise.resolve();
		}
		if (
			!sessionCommandPending &&
			(commandName === "/chat" || commandName === "/goal") &&
			owner.runtime.commands.some(({ name }) => name === commandName.slice(1))
		) {
			const alias = clean.startsWith("/chat send ") ? panel?.activeAlias() : undefined;
			const message = alias ? clean.slice("/chat send ".length) : "";
			const restore = (reason: "withdrawn" | "interrupted" | "failed") => {
				if (!alias || owner !== runtimeHost) return;
				if (pictures) pictures.restore();
				else view.restoreChatInput?.(alias, message);
				if (!stopped) {
					const label = reason === "withdrawn" ? "Withdrawn" : reason === "failed" ? "Failed" : "Interrupted";
					view.line(`Chat #${alias.split("-").at(-1)} · ${label} · Draft restored`);
				}
			};
			const run = async () => {
				if (stopped || owner !== runtimeHost) return;
				try {
					if (alias && panel?.sendChat) {
						await panel.sendChat(alias, {
							text: message,
							images: pictures?.images,
							followUp: delivery === "follow-up",
							restore,
						});
					} else {
						await owner.runtime.session.prompt(clean, {
							origin: "direct-human",
							...(pictures ? { images: pictures.images } : {}),
						});
					}
					if (!stopped && owner === runtimeHost)
						persistStateFor(currentSessionManager, selected, sessions.get(owner)?.thinkingLevel);
				} catch (error) {
					if (!stopped && owner === runtimeHost) {
						appendError(error);
						restore("failed");
					}
				}
			};
			// Submit to a captured thread synchronously, so an immediate dequeue cannot race a delayed command.
			discussionChain =
				alias && panel?.sendChat ? Promise.all([discussionChain, run()]).then(() => {}) : discussionChain.then(run);
			return discussionChain;
		}
		if (store && (commandName === "/permission" || commandName === "/permissions")) {
			const workspace = runtimeHost.permission.snapshot.workspace ?? options.cwd;
			const args = clean.split(/\s+/).slice(1).filter(Boolean);
			if (args.length && !(args.length === 1 && args[0] === "details")) {
				if (args[0] !== "revoke" || args.length !== 2) {
					view.line("Usage: /permissions [details | revoke <number|id|all>]");
					return Promise.resolve();
				}
				const selector = args[1]!;
				try {
					const grants = runtimeHost.runtime.listSessionGrants();
					if (selector === "all") {
						const count = runtimeHost.runtime.revokeAllSessionGrants();
						view.line(`Revoked ${count} session grant${count === 1 ? "" : "s"}.`);
					} else {
						const numeric = /^[1-9][0-9]*$/.test(selector) ? Number(selector) : undefined;
						const matches =
							numeric !== undefined
								? grants.slice(numeric - 1, numeric)
								: grants.filter((grant) => grant.id === selector || grant.id.startsWith(selector));
						if (matches.length !== 1) {
							view.line(
								matches.length === 0
									? "No matching session grant."
									: "Ambiguous session grant id; use a longer prefix or the list number.",
							);
						} else {
							const target = matches[0]!;
							const revoked = runtimeHost.runtime.revokeSessionGrant(target.id);
							view.line(
								revoked
									? `Revoked session grant ${target.id.slice(0, 8)}.`
									: "Session grant was already revoked.",
							);
						}
					}
				} catch (error) {
					appendError(error);
				}
				return Promise.resolve();
			}
			for (const text of permissionStatus({
				snapshot: runtimeHost.permission.snapshot,
				active: runtimeHost.runtime.activeToolNames,
				generation: runtimeHost.runtime.session.generation,
				sessionId: runtimeHost.runtime.session.id,
				workflow: options.hostOverrides?.workflow,
				work: options.hostOverrides?.workflowWriteRoot,
				details: args[0] === "details",
			}))
				view.line(text);
			if (!args.length && commandName === "/permissions") {
				for (const text of sessionGrantLines(runtimeHost.runtime.listSessionGrants(), workspace)) view.line(text);
			}
			return Promise.resolve();
		}
		if (store && view.select && !sessionCommandPending && /^\/context\s+injections$/u.test(clean)) {
			return runKernelCommand(
				clean,
				sessions.get(owner)!,
				owner.runtime,
				options.agentDir,
				view.select,
				(text) => {
					if (owner === runtimeHost) view.line(text);
				},
				view.showContextInjections,
			).catch((error) => {
				if (owner === runtimeHost) appendError(error);
			});
		}
		if (
			store &&
			view.select &&
			(commandName === "/context" ||
				(commandName.startsWith("/") && Object.hasOwn(kernelCommands, commandName.slice(1))))
		) {
			if (sessionCommandPending || sessions.get(runtimeHost)?.isStreaming) {
				view.line("Finish the current action first.");
				return Promise.resolve();
			}
			profilePending = true;
			promptChain = promptChain
				.then(async () => {
					if (!stopped && commandName === "/trust") {
						if (!view.supportNative) throw new Error("Interactive support controls unavailable");
						const generation = owner.runtime.session.generation;
						return view.supportNative((ui, signal) =>
							runSupportCommand(clean, {
								session: sessions.get(owner)!,
								ui,
								signal,
								agentDir: options.agentDir,
								active: () =>
									!stopped && owner === runtimeHost && runtimeHost.runtime.session.generation === generation,
								line: (text) => view.line(text),
							}),
						);
					}
					if (!stopped) {
						await runKernelCommand(
							clean,
							sessions.get(runtimeHost)!,
							runtimeHost.runtime,
							options.agentDir,
							view.select!,
							(text) => view.line(text),
							view.showContextInjections,
							view.selectThinkingNative,
						);
						persistStateFor(currentSessionManager, selected, sessions.get(runtimeHost)?.thinkingLevel);
					}
				})
				.catch(appendError)
				.finally(() => {
					profilePending = false;
				});
			return promptChain;
		}
		if (store && isProfileCommand(clean)) {
			if (sessionCommandPending || sessions.get(runtimeHost)?.isStreaming) {
				view.line("Finish the current action first.");
				return Promise.resolve();
			}
			profilePending = true;
			promptChain = promptChain
				.then(async () => {
					if (stopped || !view.select || !view.input) return;
					await runProfileCommand(clean, {
						ui: {
							select: view.select,
							input: view.input,
							settingsNative: view.settingsNative,
							hotkeys: view.hotkeys,
							showHotkeys: view.showHotkeys,
							sessionInfoNative: view.sessionInfoNative,
							showChangelog: view.showChangelog,
							selectModelNative: view.selectModelNative,
							scopedModelsNative: view.scopedModelsNative,
							modelScope: view.modelScope,
							loginNative: view.loginNative,
							logoutNative: view.logoutNative,
						},
						store,
						cwd: options.cwd,
						agentDir: options.agentDir,
						current: selected,
						session: sessions.get(runtimeHost)!,
						tools: runtimeHost.runtime.activeToolNames,
						workflow: options.hostOverrides?.workflow,
						sshSettings: runtimeHost.sshSettings,
						overleafClientAvailable: runtimeHost.overleafClientAvailable,
						executeTool: runtimeHost.runtime.executeTool,
						line: (message) => view.line(message),
						activate,
						copyText: options.copyText ?? copyToClipboard,
					});
					persistStateFor(currentSessionManager, selected, sessions.get(runtimeHost)?.thinkingLevel);
				})
				.catch((error) => {
					if (error instanceof Error && error.message.startsWith("Model switch cancelled"))
						return appendError(error);
					if (!stopped)
						view.line(
							"error: Could not apply selection. Check provider, model, session and local configuration.",
						);
				})
				.finally(() => {
					profilePending = false;
				});
			return promptChain;
		}
		if (clean === "/clear") {
			if (sessionCommandPending) {
				queueInput({ kind: "clear" }, clean);
				return promptChain;
			}
			view.clear();
			return Promise.resolve();
		}
		const sessionCommand = parseSessionCommand(clean);
		if (sessionCommand !== undefined) {
			if (sessionCommandPending) {
				appendError(new Error("[session:BUSY] Session command already in progress."));
				return Promise.resolve();
			}
			sessionCommandPending = true;
			const parkQuestionsPromise = view.parkPendingQuestions?.("session-switch");
			const earlierDiscussions = discussionChain;
			promptChain = promptChain.then(async () => {
				await parkQuestionsPromise;
				await earlierDiscussions;
				if (stopped) {
					sessionCommandPending = false;
					return;
				}
				try {
					const changed = await runSessionCommand(sessionCommand);
					if (changed === false) showUnsentInputs();
					else await flushPendingInputs();
				} catch (error) {
					if (!stopped) {
						appendError(error);
						showUnsentInputs();
					}
				} finally {
					sessionCommandPending = false;
				}
			});
			return promptChain;
		}
		if (sessionCommandPending) {
			queueInput({ kind: "prompt", text: clean }, clean);
			return promptChain;
		}
		const entry = { owner, text: clean, cancel: new AbortController(), pictures, model };
		mainFollowUps.push(entry);
		// The keyboard repaint runs before the idle prompt chain drains. Only paint
		// a follow-up if it actually had to wait, without delaying dispatch.
		if (sessions.get(owner)?.isIdle) {
			setImmediate(() => {
				if (!stopped && owner === runtimeHost && mainFollowUps.includes(entry)) updateMainFollowUps();
			});
		} else updateMainFollowUps();
		const removeQueued = () => {
			const at = mainFollowUps.indexOf(entry);
			if (at === -1) return false;
			mainFollowUps.splice(at, 1);
			updateMainFollowUps();
			return true;
		};
		const attemptSteering =
			!pictures && delivery !== "follow-up" && sessions.get(owner)?.isStreaming && !/^\s*[!/]/u.test(clean)
				? owner.runtime
						.trySteer(clean, entry.cancel.signal)
						.then((accepted) => {
							if (accepted) removeQueued();
							return accepted;
						})
						.catch(() => false)
				: undefined;
		promptChain = promptChain.then(async () => {
			if (attemptSteering && (await attemptSteering)) return;
			if (!stopped && entry.owner === runtimeHost) await sessions.get(entry.owner)?.waitForIdle();
			if (!removeQueued() || stopped || entry.owner !== runtimeHost) return;
			if (entry.pictures && (entry.model?.id !== model?.id || entry.model?.provider !== model?.provider)) {
				view.line("模型已切换，请核对图片后再次发送。");
				entry.pictures.restore();
				return;
			}
			view.prompt?.(entry.text);
			await executePrompt(entry.text, entry.pictures);
		});
		return promptChain;
	}

	view.setQueueControls?.({
		shellRunning: () => !!runningShell,
		dequeue: () => restoreMainInput(takeMainFollowUps(), true),
		interrupt() {
			saveController?.abort();
			if (runningShell) {
				runningShell.abort();
				return;
			}
			const owner = runtimeHost;
			restoreMainInput(takeMainFollowUps(), false);
			void owner.runtime.session.abort().catch(appendError);
		},
	});
	view.setEditorSubmitHandler((text, delivery, pictures) => {
		// Only a direct editor action can start a local command. Never parse
		// ordinary prompts, restored queue entries or automatic wakes as shell input.
		if (!pictures && product && text.startsWith("!") && !runtimeHost.agentsPanel?.isFocused()) {
			const owner = runtimeHost;
			const exclude = text.startsWith("!!");
			const command = text.slice(exclude ? 2 : 1).trim();
			if (!command || stopped) return;
			detectCurrentSessionExternalChange();
			if (readOnlySession || currentSessionIsExternallyChanged()) {
				view.line(
					readOnlySession
						? `SESSION_LOCKED: session "${currentSessionManager.getSessionId()}" is open read-only in this terminal. ` +
								`Use "/fork ${currentSessionManager.getSessionId()}" or /new to work on a writable copy.`
						: `SESSION_CHANGED: session file changed outside PhysGo; refusing to overwrite. ` +
								`Use "/fork ${currentSessionManager.getSessionId()}" to continue on a writable copy.`,
				);
				return;
			}
			view.consumeSubmittedDraft?.(text.trim());
			if (!owner.runtime.activeToolNames.includes("bash")) {
				view.line("Direct shell commands are disabled. Use approved tools.");
				return;
			}
			if (detectCurrentSessionExternalChange() || currentSessionIsExternallyChanged()) {
				view.line(
					`SESSION_CHANGED: session file changed outside PhysGo; refusing to overwrite. ` +
						`Use "/fork ${currentSessionManager.getSessionId()}" to continue on a writable copy.`,
				);
				return;
			}
			if (
				runningShell ||
				sessionCommandPending ||
				profilePending ||
				mainFollowUps.length ||
				!sessions.get(owner)?.isIdle
			) {
				view.line("Finish the current action first.");
				return;
			}
			const abort = new AbortController();
			runningShell = abort;
			promptChain = promptChain
				.then(async () => {
					if (stopped || owner !== runtimeHost || abort.signal.aborted) return;
					if (readOnlySession || currentSessionIsExternallyChanged()) {
						view.line(`SESSION_CHANGED: session is read-only; direct shell was not run.`);
						return;
					}
					const response = await owner.runtime.executeTool("bash", { command }, { signal: abort.signal });
					if (stopped || owner !== runtimeHost) return;
					const data = response.details as
						| { output?: unknown; exitCode?: unknown; truncated?: unknown; jobId?: unknown; status?: unknown }
						| undefined;
					if (response.isError || typeof data?.output !== "string") {
						view.line(
							abort.signal.aborted
								? "Command cancelled"
								: "error: " + redactRuntimeErrorText(response.content[0]?.text ?? "Command unavailable"),
						);
						return;
					}
					const result = {
						output: stripAnsi(
							data.status === "running" && typeof data.jobId === "string"
								? "Background " + data.jobId + " · running\n" + data.output
								: data.output,
						),
						exitCode: typeof data.exitCode === "number" ? data.exitCode : undefined,
						cancelled: abort.signal.aborted,
						truncated: data.truncated === true,
					};
					if (readOnlySession || currentSessionIsExternallyChanged()) {
						view.line(`SESSION_CHANGED: session became read-only; shell output was not written to the session.`);
						return;
					}
					sessions.get(owner)!.recordBashResult(command, result, { excludeFromContext: exclude });
					view.showBash?.(command, result, exclude);
					persistStateFor(currentSessionManager, selected, sessions.get(owner)?.thinkingLevel);
				})
				.catch(appendError)
				.finally(() => {
					if (runningShell === abort) runningShell = undefined;
				});
			return;
		}
		void submit(text, delivery, pictures).catch(appendError);
	});
	updateCommandCompletions(view, runtimeHost);
	const controller: NativeTuiController<V> = {
		host: view,
		get runtimeHost() {
			return runtimeHost;
		},
		get runtime() {
			return runtimeHost.runtime;
		},
		submit,
		async transitionRpc(command) {
			await view.parkPendingQuestions?.("session-switch");
			if (command.type === "new_session") {
				if (command.parentSession !== undefined) throw new Error("Use fork for a managed parent session");
				await runSessionCommand({ kind: "new", extra: "" });
				return;
			}
			requirePersistentSessionManager(command.type);
			if (command.type === "switch_session") {
				const { resolveSessionStart } = await import("./session-start.ts");
				const { sessionId } = await resolveSessionStart(options.cwd, options.agentDir, {
					kind: "session",
					value: command.sessionPath,
				});
				if (!sessionId) throw new Error("No matching session");
				await runSessionCommand({ kind: "resume", sessionId });
				return;
			}
			if (command.type === "clone") {
				await runSessionCommand({ kind: "transfer", action: "clone", argument: "" });
				return;
			}
			const entry = currentSessionManager.getEntry(command.entryId);
			if (entry?.type !== "message" || entry.message.role !== "user")
				throw new Error("Select a user message to fork");
			const source = {
				cwd: options.cwd,
				agentDir: options.agentDir,
				sessionId: currentSessionManager.getSessionId(),
			};
			await switchSession("fork", "forked", () => openSessionMessageFork(source, entry.id));
			return resolveSessionPoint(entry).draft ?? "";
		},
		async whenIdle() {
			await Promise.all([promptChain, discussionChain]);
		},
		async start() {
			if (stopped) throw new Error("native-tui controller is stopped");
			await view.start();
			for (const warning of startupWarnings.splice(0)) view.line(warning);
			for (const line of initialReturnSummaryLines.splice(0)) view.line(line);
			if (!readOnlySession && view.hasPendingQuestions?.()) {
				// Let the startup transcript paint before a restored question takes the dialog layer.
				initialRestoreTimer = setTimeout(() => {
					initialRestoreTimer = undefined;
					if (!stopped) void view.restorePendingQuestions?.().catch((error) => appendError(error));
				}, 25);
				initialRestoreTimer.unref?.();
			}
			if (product && startupNotice) view.line(startupNotice);
			if (product && !selected)
				view.line(
					(configError ? "Saved model unavailable. " : "") +
						"/login  Sign in   /model   /settings   /help" +
						(options.hostOverrides?.combined
							? `\n/sidebar   /subagent   /chat${options.hostOverrides.workflow ? "   /health   /wf-plan" : ""}`
							: ""),
				);
		},
		stop,
		waitForExit: () => exitPromise,
		getExitCode: () => exitCode,
		isStopped: () => stopped,
	};
	return controller;
}
