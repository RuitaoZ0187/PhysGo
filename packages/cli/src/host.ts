// PhysGo composition root: wires the headless runtime, native features and
// first-party policy/sandbox ports. Runtime consumes only contracts/ports; no
// UI or Pi extension host is loaded here.

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAskUserFeature } from "@physgo/ask-user";
import { type BackgroundFeatureOptions, createBackgroundFeature } from "@physgo/background";
import { type CompactionFeatureOptions, createCompactionFeature, loadCompactionConfig } from "@physgo/compaction";
import type {
	CompactionLockPort,
	DecisionPort,
	Feature,
	NotificationPort,
	PermissionDecision,
	PermissionPort,
	PermissionRequest,
	QuestionPort,
	SandboxPort,
	ToolApprovalPort,
	WorkflowLocalDispatchPort,
} from "@physgo/contracts";
import { createGoalFeature, GOAL_GUIDANCE, type GoalFeatureOptions } from "@physgo/goal";
import {
	canonicalize,
	createManagedBuiltinToolsFeature,
	createPermissionService,
	isPseudoPath,
	isVisibleInShell,
	isWithin,
	type PermissionService,
	type PermissionServiceOptions,
	validateWorkspace,
} from "@physgo/permission";
import { createRuntime, projectForkMessages, type Runtime, type RuntimeOptions } from "@physgo/runtime";
import {
	type AgentsPanel,
	configPathFor,
	createSubagentsFeature,
	FIXED_ROLES,
	type RoleRouteConfig,
	roleTools,
	type SubagentHostPort,
	type SubagentsFeatureOptions,
} from "@physgo/subagents";
import { createTodoFeature } from "@physgo/todo";
import {
	createWebResearchFeature,
	type WebAuthorizationContext,
	type WebResearchFeatureOptions,
	webRequestDigest,
} from "@physgo/web-research";
import type { HostConnectorPorts } from "@physgo/workflow";
import {
	commitCheckpointNote,
	prepareCheckpointNote,
	recordCheckpointCommitFailure,
	stalePreparedCheckpointNotes,
} from "./checkpoint-notes.ts";
import { createCheckpointScheduler } from "./checkpoint-scheduler.ts";
import { createCompactionLockPort } from "./compaction-lock.ts";
import { createContextCapture } from "./interactive/context-capture.ts";
import { createWorkspaceScans, productTools } from "./product-tools.ts";
import { collectSaveWorkSnapshot } from "./save-work-snapshot.ts";
import { loadSkillSettings } from "./skill-settings.ts";
import { type StateWork, saveAllowed, selectedMaterial } from "./state-work.ts";
import { createSubagentProcessHost, type SubagentProcessHostOptions } from "./subagent-host.ts";
import { selectProductTools } from "./tool-selection.ts";
import { TurnFiles } from "./turn-files.ts";
import { overleafClient } from "./workflow-overleaf.ts";
import { createLocalWorkflowProcessPort } from "./workflow-process-port.ts";
import { terminalSsh } from "./workflow-ssh.ts";
import { workflowWeb } from "./workflow-web.ts";
import { workingCheckpoint } from "./working-checkpoint.ts";

export interface RuntimeHostOptions {
	/** Select live tools for the interactive product. Explicit session lists retain precedence. */
	productTools?: boolean;
	toolFilter?: Parameters<typeof selectProductTools>[1];
	scheduleWake?: (run: () => Promise<void>) => void;
	/** Host observer after runtime custom session entry append (fingerprint/sidecar refresh). */
	onSessionFileWrite?: RuntimeOptions["onSessionFileWrite"];
	/** Allow isolated child workers to use the host's explicitly configured MCP servers. */
	allowChildMcp?: boolean;
	/** Dynamic view-only session guard used by interactive sidebar/command actions. */
	sessionReadOnly?: () => boolean;
	/** Product-local Workflow with an interactive, read-only leaf agent pool. */
	combined?: boolean;
	agentSelect?: (title: string, items: string[]) => Promise<number | undefined>;
	onSessionReady?: RuntimeOptions["onSessionReady"];
	/** Explicit product role. Omission keeps the ordinary Agent independent of project configuration. */
	workflow?: "read" | "local";
	workflowCommandsOnly?: boolean;
	noMcp?: boolean;
	managedMcp?: boolean;
	/** Explicit, separate disposable computation directory. */
	workflowWriteRoot?: string;
	blindMaterials?: { base: string; directory: string; files: string[] };
	/** Optional host-owned single-worker dispatcher. Omission disables local dispatch. */
	workflowDispatch?: WorkflowLocalDispatchPort;
	/**
	 * Internal/test host-injected workflow connector ports (e.g. an explicit
	 * SubagentPort supporting reviewer receipts). Production hosts do not create
	 * a real reviewer port here.
	 */
	workflowConnectorPorts?: HostConnectorPorts;
	/** Explicit workspace for the runtime and permission policy. */
	cwd: string;
	/** Explicit agent directory; never defaults to the real user home. */
	agentDir: string;
	/** Explicit home directory forwarded to the permission service (required at runtime; never infer real home). */
	homeDir?: string;
	/** Explicit isolated temp directory (defaults to env.TMPDIR / permission-validated os tmp). */
	tmpDir?: string;
	/** Optional host-assigned question source label (main/subagent alias). */
	askUserSource?: string;
	/** Explicit environment forwarded to the permission service (required at runtime; tests must isolate). */
	env?: NodeJS.ProcessEnv;
	/** Override bwrap probing for tests/hosts. */
	probeSandbox?: PermissionServiceOptions["probeSandbox"];
	/** Additional feature instances composed once for this host. */
	features?: readonly Feature[];
	/** Session-scoped feature factories; each is invoked per host build (for candidate session rebuilds). */
	featureFactories?: readonly (() => Feature)[];
	/** Compose the todo feature (default true). */
	includeTodo?: boolean;
	/** Compose the ask-user feature (default true). */
	includeAskUser?: boolean;
	/** Compose the background feature (default true). */
	includeBackground?: boolean;
	/** Options forwarded to the background feature (host wires agentDir by default). */
	backgroundFeatureOptions?: BackgroundFeatureOptions;
	/** Compose the goal feature (default true). */
	includeGoal?: boolean;
	/** Optional goal feature options (tests can disable auto-round). */
	goalFeatureOptions?: GoalFeatureOptions;
	/** Compose the compaction feature (recall + state anchor; default true; does not disable the kernel compaction lock). */
	includeCompaction?: boolean;
	/** Per-component compaction feature switches (recall/anchor/command; default all true). */
	compactionFeatureOptions?: Omit<CompactionFeatureOptions, "agentDir">;
	/** Explicit kernel auto-compaction switch (independent of the compaction feature). */
	compactionEnabled?: boolean;
	/** Stable role baseline used when no persisted subagents config exists. */
	roleDefaultModel?: { readonly provider: string; readonly model: string; readonly thinking?: string };
	/** Load workspace AGENTS.md and applicable nested files in strict/product mode (default true). */
	workspaceContextFiles?: boolean;
	/** Optional compaction transaction lock port override (default gate in agentDir is always created). */
	compactionLockPort?: CompactionLockPort;
	/** Compose the subagents headless feature + isolated process host (default true). */
	includeSubagents?: boolean;
	/** Optional subagents host override (defaults to the isolated process host). */
	subagentHost?: SubagentHostPort;
	/** Optional per-host subagents host factory (defaults to one fresh isolated process host per host). */
	subagentHostFactory?: () => SubagentHostPort;
	/** Options forwarded to the isolated subagent process host. */
	subagentHostOptions?: Omit<SubagentProcessHostOptions, "agentDir" | "workspace">;
	/** Options forwarded to subagents feature (agentDir/host are host-wired). */
	subagentsFeatureOptions?: Omit<SubagentsFeatureOptions, "agentDir" | "host">;
	/** Compose the web-research feature (default true; config default public, explicit off is zero-network). */
	includeWebResearch?: boolean;
	/** Register the read-only cross-session history search tool for this workspace (default true). */
	includeSessionHistorySearch?: boolean;
	/** Options forwarded to web-research (agentDir/workspace/bashExecutor are host-wired). */
	webResearchOptions?: Omit<WebResearchFeatureOptions, "agentDir" | "workspace" | "bashExecutor">;
	/** Compose managed built-in tool wrappers (bash/read/write/edit; default true). */
	includeBuiltins?: boolean;
	stateWork?: StateWork;
	/** Optional policy/sandbox overrides; defaults to createPermissionService(). */
	permissionPort?: PermissionPort;
	/** Parent authorization for ordinary delegated tools. Managed tools keep their native approval flow. */
	childPermissionPort?: PermissionPort;
	sandboxPort?: SandboxPort;
	approvalPort?: ToolApprovalPort;
	decisionPort?: DecisionPort;
	questionPort?: QuestionPort;
	notificationPort?: NotificationPort;
	approvalTimeoutMs?: number;
	commandTimeoutMs?: number;
	contextTransformTimeoutMs?: number;
	nestedToolTimeoutMs?: number;
	maxNestedToolDepth?: number;
	/** Initial monotonic session generation seed for candidate host rebuilds. */
	initialSessionGeneration?: number;
	/** Explicit trusted built-in Skill roots (external discovery stays disabled). */
	builtinSkillPaths?: readonly string[];
	/** Disable built-in Skill injection even when roots are configured. */
	skillsEnabled?: boolean;
	/** Optional explicit system identity prompt override (tests/O2); default PhysGo identity. */
	systemIdentity?: string;
	promptAdditions?: readonly string[];
	/** Skip kernel constructor session metadata writes (candidate session rebuilds only). */
	skipInitialSessionMetadata?: boolean;
	/** Runtime session overrides; default keeps noTools:"all". */
	session?: RuntimeOptions["session"];
}

export interface RuntimeHost {
	readonly overleafClientAvailable?: boolean;
	readonly sshSettings?: { readonly research: boolean; readonly offline: boolean };
	readonly turnFiles?: TurnFiles;
	readonly mcp?: import("./mcp.ts").ManagedMcp;
	readonly agentsPanel?: AgentsPanel;
	readonly runtime: Runtime;
	readonly permission: PermissionService;
	readonly features: readonly Feature[];
	dispose(): Promise<void>;
}

function isOfflineEnv(env: NodeJS.ProcessEnv | undefined): boolean {
	const value = env?.PI_OFFLINE;
	if (typeof value !== "string") return false;
	const normalized = value.trim().toLowerCase();
	return normalized.length > 0 && normalized !== "0" && normalized !== "false";
}

export async function createRuntimeHost(options: RuntimeHostOptions): Promise<RuntimeHost> {
	if (typeof options.cwd !== "string" || options.cwd.trim().length === 0) {
		throw new Error("host cwd is required");
	}
	if (typeof options.agentDir !== "string" || options.agentDir.trim().length === 0) {
		throw new Error("host agentDir is required");
	}
	if (typeof options.homeDir !== "string" || options.homeDir.trim().length === 0) {
		throw new Error("host homeDir is required (never infer the real user home)");
	}
	if (
		options.env === undefined ||
		options.env === null ||
		typeof options.env !== "object" ||
		Array.isArray(options.env)
	) {
		throw new Error("host env is required (pass the explicit isolated environment)");
	}
	const cwd = resolve(options.cwd);
	const agentDir = resolve(options.agentDir);
	const product = options.productTools === true;
	const auto = product && options.session?.tools === undefined;
	const strict = product || options.subagentsFeatureOptions?.isChild === true;
	const installation = canonicalize(fileURLToPath(new URL("../../../", import.meta.url)));
	if (strict) {
		const workspace = canonicalize(cwd);
		const roots = [agentDir, options.homeDir, options.tmpDir ?? options.env.TMPDIR].map(
			(dir) => dir && canonicalize(dir),
		);
		const overlaps = (a: string, b: string) => isWithin(a, b) || isWithin(b, a);
		if (
			roots.some(
				(dir, i) =>
					!dir ||
					isVisibleInShell(dir) ||
					overlaps(dir, workspace) ||
					roots.slice(0, i).some((other) => !!other && overlaps(dir, other)),
			)
		)
			throw new Error("Workspace and private directories must not overlap or expose private state to shell mounts");
		if (isVisibleInShell(installation))
			throw new Error("Product installation is visible through system shell mounts");
		if (isWithin(workspace, installation)) throw new Error("Workspace overlaps product installation");
	}
	const environmentDataRoot =
		typeof options.env?.PHYSGO_DATA_ROOT === "string" && options.env.PHYSGO_DATA_ROOT.length > 0
			? canonicalize(options.env.PHYSGO_DATA_ROOT)
			: undefined;
	const nativeRoot = process.env.PHYSGO_SELECTED_STATE === resolve(cwd, "state/state.json");
	const repository = !!options.workflow && product && !nativeRoot && existsSync(resolve(cwd, "PhysGo/state.json"));
	const standalone =
		product &&
		!repository &&
		!options.workflowWriteRoot &&
		(nativeRoot ||
			(options.combined === true &&
				options.workflow === "local" &&
				!existsSync(resolve(cwd, "project/state/state.json")) &&
				!existsSync(resolve(cwd, "state/state.json"))));
	const materials = options.blindMaterials;
	const blind = materials ? resolve(materials.base, materials.directory) : undefined;
	if (materials && blind) {
		if (
			!options.subagentsFeatureOptions?.isChild ||
			options.subagentsFeatureOptions.readOnly ||
			options.workflow ||
			!/^blind-[a-zA-Z0-9_-]+$/.test(materials.directory) ||
			!isWithin(cwd, blind) ||
			canonicalize(blind) !== blind ||
			!materials.files.length
		)
			throw Error("Invalid isolated review directory");
		const names = readdirSync(blind);
		if (
			names.length !== materials.files.length ||
			names.some((name) => {
				const info = lstatSync(resolve(blind, name));
				return (
					!materials.files.includes(name) ||
					!/^\w[\w.-]*$/.test(name) ||
					/^AGENTS\.md$/i.test(name) ||
					!info.isFile() ||
					info.nlink !== 1
				);
			})
		)
			throw Error("Stage only the listed original files and conventions in an independent directory");
	}
	const freeOrdinaryWorkspace =
		!blind &&
		strict &&
		((standalone && options.workflow !== "read") ||
			options.workflow === undefined ||
			(repository && options.workflow === "local"));
	const permission = createPermissionService({
		workspaceCwd: cwd,
		...(blind ? { enforcedWriteRoot: blind } : {}),
		...(freeOrdinaryWorkspace
			? {
					ordinaryWorkspace: true,
					hiddenRoots: [installation, ...(environmentDataRoot ? [environmentDataRoot] : [])],
				}
			: {}),
		...(options.workflow
			? {
					enforcedWriteRoot:
						options.workflow === "read"
							? null
							: options.workflow === "local"
								? options.workflowWriteRoot
								: undefined,
				}
			: {}),
		privateWorkflowTmp: strict || (options.workflow === "local" && options.workflowWriteRoot !== undefined),
		agentDir,
		...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
		...(options.tmpDir === undefined ? {} : { tmpDir: options.tmpDir }),
		...(options.env === undefined ? {} : { env: options.env }),
		...(options.probeSandbox === undefined ? {} : { probeSandbox: options.probeSandbox }),
	});
	const features: Feature[] = [];
	if (options.workflow !== undefined && options.workflow !== "read" && options.workflow !== "local")
		throw new Error("invalid workflow mode");
	if (repository && (options.workflowWriteRoot || options.workflowDispatch))
		throw new Error("An existing PhysGo project cannot share an output or dispatch workspace");
	const work = options.workflowWriteRoot;
	if (
		work !== undefined &&
		(options.workflow !== "local" ||
			!permission.snapshot.workspace ||
			canonicalize(work) !== work ||
			!isWithin(permission.snapshot.workspace, work) ||
			work === permission.snapshot.workspace ||
			!validateWorkspace(work, permission.snapshot.homeDir, agentDir, permission.snapshot.secrets).ok)
	)
		throw new Error("Invalid workflowWriteRoot");
	const readOnlyChild =
		options.subagentsFeatureOptions?.isChild === true && options.subagentsFeatureOptions.readOnly === true;
	const repositoryOwner =
		repository &&
		options.workflow === "local" &&
		auto &&
		options.decisionPort &&
		permission.snapshot.workspace &&
		!permission.snapshot.configError &&
		!permission.snapshot.tmpDirError &&
		process.platform === "linux" &&
		existsSync("/usr/bin/flock")
			? (await import("@physgo/workflow")).repositoryWriter(cwd, (fd) => {
					// Hold the original open file description until the owner finishes readback.
					// Fixed executable and inherited descriptor only. No project input enters argv.
					const result = spawnSync("/usr/bin/flock", ["-n", "-x", "3"], {
						stdio: ["ignore", "ignore", "ignore", fd],
						env: {},
						cwd: "/",
						timeout: 2000,
					});
					return result.status === 0;
				})
			: undefined;
	const allowRoot = (path: string) => {
		const snapshot = permission.snapshot;
		return (
			!!snapshot.workspace &&
			!snapshot.configError &&
			!isPseudoPath(path) &&
			!isWithin(agentDir, path) &&
			validateWorkspace(path, snapshot.homeDir, agentDir, snapshot.secrets).ok
		);
	};
	const workflowKernel: { current?: Parameters<NonNullable<RuntimeOptions["onSessionReady"]>>[0] } = {};
	const repositoryModule = repositoryOwner ? await import("@physgo/workflow") : undefined;
	const budget = () => repositoryModule?.readRunBudget(agentDir);
	const runDispatch = repositoryModule?.createRepositoryDispatch(cwd, budget, allowRoot);
	const repositorySave = repositoryOwner ? { ...repositoryOwner, budget, runDispatch } : undefined;
	// Inject the local process port only for local workflow hosts; an explicit
	// host-injected process port always wins (including an explicit disabled port).
	const workflowProcessRoots = permission.snapshot.workspace
		? [...new Set([permission.snapshot.workspace, ...(work ? [canonicalize(work)] : [])])]
		: [];
	const hostOffline = isOfflineEnv(options.env);
	const loginHome = process.env.PHYSGO_DISPLAY_HOME ?? options.homeDir;
	const sshAgentSocket =
		product && !hostOffline ? (process.env.PHYSGO_SSH_AGENT_SOCKET ?? process.env.SSH_AUTH_SOCK) : undefined;
	const defaultWorkflowProcessPort =
		options.workflow === "local" && !options.workflowConnectorPorts?.process && workflowProcessRoots.length > 0
			? createLocalWorkflowProcessPort({
					allowedRoots: workflowProcessRoots,
					sshDisabled: hostOffline,
					sshAgentSocket,
					sshHome: product && !hostOffline ? loginHome : undefined,
				})
			: undefined;
	const workflowConnectorPorts: HostConnectorPorts | undefined = (() => {
		const merged: HostConnectorPorts = {
			...(defaultWorkflowProcessPort ? { process: defaultWorkflowProcessPort } : {}),
			...(product && options.workflow === "local" && options.tmpDir && !hostOffline
				? {
						terminalSsh: terminalSsh(loginHome!, sshAgentSocket),
						overleaf: overleafClient(agentDir, options.tmpDir),
					}
				: {}),
			...(options.workflowConnectorPorts ?? {}),
		};
		return Object.keys(merged).length > 0 ? merged : undefined;
	})();
	const workflow = options.workflow
		? (await import("@physgo/workflow")).createWorkflowFeature({
				agentDir,
				workspace: cwd,
				mode: options.workflow,
				standalone,
				repository,
				repositorySave,
				resumeViaModel: auto && options.combined === true && !!options.session?.model,
				work,
				...(options.workflow === "local" && work && options.workflowDispatch
					? { dispatch: options.workflowDispatch }
					: {}),
				...(workflowConnectorPorts ? { connectorPorts: workflowConnectorPorts } : {}),
				onDemand: auto && options.combined === true,
				includeAnchor: auto || options.session?.tools?.includes("workflow_read") === true,
				workflowReadEnabled: () => session?.tools?.includes("workflow_read") ?? true,
				allowRoot,
				selectedSaveInstructions: () => options.stateWork?.instructions,
				saveWorkSnapshot: (projectRoot, range) =>
					range?.source.startsWith("selected:")
						? selectedMaterial(agentDir, cwd, range.source, range.offset)
						: collectSaveWorkSnapshot({
								range,
								agentDir,
								workspace: cwd,
								projectRoot: projectRoot ?? cwd,
								sessionManager: workflowKernel.current?.sessionManager ?? options.session?.sessionManager,
								sessionId: workflowKernel.current?.sessionManager?.getSessionId?.(),
							}),
			})
		: null;
	if (workflow) features.push(workflow);
	else if (auto && options.workflowCommandsOnly && !options.subagentsFeatureOptions?.isChild)
		features.push((await import("@physgo/workflow")).createUnboundWorkflowCommands());
	let hostRuntimeForFeatures: Runtime | undefined;
	let backgroundFeature: ReturnType<typeof createBackgroundFeature> | undefined;
	if (options.includeTodo !== false) features.push(createTodoFeature());
	if (options.includeAskUser !== false)
		features.push(createAskUserFeature(options.askUserSource === undefined ? {} : { source: options.askUserSource }));
	if (
		options.includeBackground !== false &&
		options.workflow !== "read" &&
		(!repository ||
			(options.combined === true && !!work) ||
			options.workflow === "local" ||
			options.subagentsFeatureOptions?.isChild === true)
	) {
		backgroundFeature = createBackgroundFeature({
			...(options.backgroundFeatureOptions ?? {}),
			agentDir: options.backgroundFeatureOptions?.agentDir ?? agentDir,
			...(options.backgroundFeatureOptions?.runDetached === undefined
				? {
						runDetached: async (command, runOptions) => {
							if (!hostRuntimeForFeatures) {
								throw new Error(
									"BACKGROUND_DETACHED_UNAVAILABLE: host runtime is unavailable before initialization.",
								);
							}
							const result = await hostRuntimeForFeatures.executeTool(
								"bash",
								{ command },
								{ signal: runOptions.signal, detached: true, timeoutMs: 120_000 },
							);
							const text = result.content
								.map((block) => (block.type === "text" ? block.text : ""))
								.filter(Boolean)
								.join(" ")
								.trim();
							if (result.isError) {
								throw new Error(text || "BACKGROUND_DETACHED_UNAVAILABLE: detached bash was denied.");
							}
							const info = (result.details as { detachedInfo?: Record<string, unknown> } | undefined)
								?.detachedInfo;
							if (!info || typeof info.pid !== "number" || !Number.isSafeInteger(info.pid) || info.pid <= 0) {
								throw new Error("BACKGROUND_DETACHED_FAILED: detached bash returned no valid pid.");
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
					}
				: {}),
		});
		features.push(backgroundFeature);
	}
	if (product && options.includeSessionHistorySearch !== false) {
		const { createSessionHistorySearchFeature } = await import("./session-history-search.ts");
		features.push(createSessionHistorySearchFeature({ cwd, agentDir }));
	}
	if (options.includeGoal !== false) features.push(createGoalFeature(options.goalFeatureOptions));
	const compactionLockPort = options.compactionLockPort ?? createCompactionLockPort(agentDir);
	let kernel: Parameters<NonNullable<RuntimeOptions["onSessionReady"]>>[0];
	let originalAuto = false;
	if (options.includeCompaction !== false) {
		features.push(
			createCompactionFeature({
				...(options.compactionFeatureOptions ?? {}),
				agentDir,
				nativeCommands: {
					lock: compactionLockPort,
					compact: (focus) => runtime.compact(focus),
					canAuto: () =>
						options.compactionEnabled !== false && (!options.session?.settingsManager || originalAuto),
					setMode(mode) {
						kernel.setAutoCompactionEnabled(mode === "auto" && originalAuto);
					},
					state: () => {
						const usage = kernel.getContextUsage();
						const settings = kernel.settingsManager.getCompactionSettings(kernel.model);
						return {
							idle:
								kernel.isIdle &&
								!kernel.isRetrying &&
								!kernel.isStreaming &&
								!kernel.isCompacting &&
								kernel.pendingMessageCount === 0,
							auto: kernel.autoCompactionEnabled,
							manager: kernel.sessionManager,
							contextWindow: usage?.contextWindow ?? kernel.model?.contextWindow,
							usage,
							reserveTokens: settings.reserveTokens,
							keepRecentTokens: settings.keepRecentTokens,
						};
					},
				},
			}),
		);
	}
	if (
		options.includeBuiltins !== false &&
		(product || options.session?.tools?.some((t) => ["ls", "find", "grep"].includes(t)))
	)
		features.push(createWorkspaceScans(permission));
	let includeAgentTools = false;
	let agentsPanel: AgentsPanel | undefined;
	let authorizeChildPermission:
		| ((request: PermissionRequest, signal?: AbortSignal) => Promise<PermissionDecision>)
		| undefined;
	const combined = auto && options.combined === true && options.workflow === "local";
	if (
		(!workflow || combined || options.subagentsFeatureOptions?.isChild === true) &&
		options.includeSubagents !== false
	) {
		let subagentHost: SubagentHostPort;
		if (options.subagentHostFactory !== undefined) {
			subagentHost = options.subagentHostFactory();
		} else if (options.subagentHost !== undefined) {
			subagentHost = options.subagentHost;
		} else {
			if (permission.snapshot.tmpDirError !== undefined || !permission.snapshot.tmpDir) {
				throw new Error(`invalid host TMPDIR for subagents: ${permission.snapshot.tmpDirError ?? "unavailable"}`);
			}
			subagentHost = createSubagentProcessHost({
				...(auto ? { maxProcesses: 24 } : {}),
				...(options.subagentHostOptions ?? {}),
				...(options.workspaceContextFiles === false ? { workspaceContextFiles: false } : {}),
				...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
				...(options.env === undefined ? {} : { env: options.env }),
				agentDir,
				workspace: cwd,
				tmpDir: permission.snapshot.tmpDir,
				chatApprovalPort: (owner) => runtime.chatApprovalPort(owner),
				permissionRequestHandler: async (request, signal) => {
					if (!authorizeChildPermission) {
						return {
							action: "deny",
							code: "PERMISSION_UNAVAILABLE",
							reason: "[permission:PERMISSION_UNAVAILABLE] Parent runtime is unavailable; denied (fail-closed).",
						};
					}
					return authorizeChildPermission(request, signal);
				},
				...(options.questionPort === undefined ? {} : { questionPort: options.questionPort }),
				...(options.approvalPort === undefined ? {} : { approvalPort: options.approvalPort }),
				...(options.decisionPort === undefined ? {} : { decisionPort: options.decisionPort }),
				workerRuntime: {
					...(options.includeSessionHistorySearch === false ? { includeSessionHistorySearch: false } : {}),
					...(options.includeGoal === false ? { includeGoal: false } : {}),
					...(options.includeTodo === false ? { includeTodo: false } : {}),
					...(options.includeAskUser === false ? { includeAskUser: false } : {}),
					...(options.includeBackground === false ? { includeBackground: false } : {}),
					...(options.includeBuiltins === false ? { includeBuiltins: false } : {}),
					...(options.compactionFeatureOptions?.includeRecall === false ? { includeRecall: false } : {}),
					...(options.includeCompaction === false ? { includeCompaction: false } : {}),
					...(options.includeWebResearch === false ? { includeWebResearch: false } : {}),
					...(options.builtinSkillPaths === undefined
						? {}
						: { builtinSkillPaths: [...options.builtinSkillPaths] }),
					...(options.skillsEnabled === undefined ? {} : { skillsEnabled: options.skillsEnabled }),
					...(options.workflow === undefined ? {} : { workflow: options.workflow }),
					...(options.workflowWriteRoot === undefined ? {} : { workflowWriteRoot: options.workflowWriteRoot }),
					...(options.workflowCommandsOnly === true ? { workflowCommandsOnly: true } : {}),
					...(options.managedMcp === true && !options.noMcp ? { managedMcp: true } : {}),
					...(options.approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs: options.approvalTimeoutMs }),
					...(options.toolFilter === undefined
						? {}
						: {
								toolFilter: {
									...(options.toolFilter.tools === undefined ? {} : { tools: [...options.toolFilter.tools] }),
									...(options.toolFilter.excludeTools === undefined
										? {}
										: { excludeTools: [...options.toolFilter.excludeTools] }),
									...(options.toolFilter.noTools === undefined ? {} : { noTools: options.toolFilter.noTools }),
									...(options.toolFilter.noBuiltinTools === undefined
										? {}
										: { noBuiltinTools: options.toolFilter.noBuiltinTools }),
								},
							}),
				},
			});
		}
		const models = options.session?.modelRuntime;
		const routeAvailable = (route: RoleRouteConfig) =>
			!!permission.snapshot.workspace &&
			!permission.snapshot.configError &&
			!permission.snapshot.tmpDirError &&
			(!!options.subagentHost ||
				!!options.subagentHostFactory ||
				!!(models?.getModel(route.provider, route.model) && models.hasConfiguredAuth(route.provider)));
		const agents = createSubagentsFeature({
			parentCost: () => kernel?.getSessionStats().cost,
			onChatEdit(alias, tool) {
				const work = options.stateWork;
				if (!work?.project || options.sessionReadOnly?.()) return;
				try {
					work.manager.appendCustomEntry("state-chat-edit", { alias, tool });
					options.onSessionFileWrite?.(work.session);
					work.observe();
				} catch {
					work.warning = "Review Chat · 未能记录侧栏文件改动。";
				}
			},
			...(auto && options.session?.sessionManager?.isPersisted() ? { history: options.session.sessionManager } : {}),
			...(options.subagentsFeatureOptions ?? {}),
			...(options.sessionReadOnly === undefined ? {} : { sessionReadOnly: options.sessionReadOnly }),
			...(combined && runDispatch
				? {
						runDispatch: (args: Parameters<NonNullable<SubagentsFeatureOptions["runDispatch"]>>[0]) => {
							if (args.taskMode !== "evidence")
								throw new Error("Approved run-plan reservations require task_mode=evidence.");
							return runDispatch.start(args);
						},
					}
				: {}),
			...(auto
				? {
						interactive: {
							available: routeAvailable,
							acceptsImages: (route) => !!models?.getModel(route.provider, route.model)?.input.includes("image"),
							forkProjection: () => {
								const session = options.session?.sessionManager;
								return session ? projectForkMessages(session.buildSessionProjection().messages) : undefined;
							},
							contextWindow: (route: { provider: string; model: string }) =>
								models?.getModel(route.provider, route.model)?.contextWindow,
							...(options.agentSelect ? { select: options.agentSelect } : {}),
							models: () =>
								models
									?.getModels()
									.map(({ provider, id }) => ({ provider, model: id, thinking: "off" as const })) ?? [],
							invoke: async (name: string, input: Record<string, unknown>, signal: AbortSignal) => {
								if (options.sessionReadOnly?.() === true)
									return {
										isError: true,
										content: [
											{
												type: "text",
												text: "Error: SESSION_READ_ONLY: this session is open read-only; use /fork or /new to work on a writable copy.",
											},
										],
									};
								return runtime.executeTool(name, input, { signal });
							},
						},
					}
				: {}),
			agentDir,
			host: subagentHost,
		});
		features.push(agents);
		if (auto && !options.subagentsFeatureOptions?.isChild) {
			const selected = options.session?.model;
			const baseline = options.roleDefaultModel;
			const modelAvailable = (provider: string, id: string) => !models || !!models.getModel(provider, id);
			const usableBaseline = baseline && modelAvailable(baseline.provider, baseline.model) ? baseline : undefined;
			const fallback = selected && modelAvailable(selected.provider, selected.id) ? selected : undefined;
			const baselineModel = usableBaseline
				? { provider: usableBaseline.provider, id: usableBaseline.model }
				: fallback;
			if (baselineModel && !options.subagentsFeatureOptions?.config && !existsSync(configPathFor(agentDir))) {
				for (const role of FIXED_ROLES) {
					const route = agents.config.roles[role];
					if (baselineModel.provider === route.provider && models?.getModel(route.provider, route.model)) continue;
					const thinking = (usableBaseline?.thinking ??
						(options.session?.thinkingLevel === "minimal" ? "low" : (options.session?.thinkingLevel ?? "off"))) as
						| "off"
						| "low"
						| "medium"
						| "high"
						| "xhigh"
						| "max";
					agents.config.roles[role] = {
						provider: baselineModel.provider,
						model: baselineModel.id,
						thinking,
					};
				}
			}
			agentsPanel = agents.panel;
			const { worker, reviewer, thinker } = agents.config.roles;
			// A signed-in main session can inspect the pool and receive a route
			// diagnostic even when the configured child models are unavailable.
			includeAgentTools =
				(selected !== undefined && models?.hasConfiguredAuth(selected.provider) === true) ||
				[worker, reviewer, thinker].some(routeAvailable);
		}
	}
	if (options.features !== undefined) features.push(...options.features);
	if (options.featureFactories !== undefined) {
		for (const factory of options.featureFactories) {
			if (typeof factory !== "function") throw new Error("host featureFactory must be a function");
			features.push(factory());
		}
	}

	const enabled =
		!!permission.snapshot.workspace && !permission.snapshot.configError && !permission.snapshot.tmpDirError;
	const notes =
		!blind && auto && enabled && options.combined && options.workflow !== "read"
			? (await import("./personal.ts")).personal(agentDir, cwd, !!workflow && !standalone)
			: null;
	if (notes) features.push(notes);
	const mcp =
		enabled &&
		(auto || (options.subagentsFeatureOptions?.isChild === true && options.allowChildMcp === true)) &&
		options.managedMcp &&
		!options.noMcp &&
		(options.subagentsFeatureOptions?.isChild !== true || options.allowChildMcp === true) &&
		options.workflow !== "read"
			? await (await import("./mcp.ts")).createMcpFeature(
					agentDir,
					options.toolFilter ?? {},
					permission.snapshot.sandbox.ok,
					canonicalize(cwd),
				)
			: undefined;
	if (mcp) features.push(mcp.feature);
	authorizeChildPermission = (request, signal) => runtime.authorizeChildPermission(request, signal);
	const webOptions = options.webResearchOptions ?? {};
	const offline = hostOffline || webOptions.offline === true;
	const effectiveWebOptions = offline
		? {
				...webOptions,
				config: {
					...(webOptions.config ?? {}),
					policy: { ...(webOptions.config?.policy ?? {}), mode: "off" as const },
				},
				offline: true,
			}
		: webOptions;
	const web =
		options.includeWebResearch !== false
			? createWebResearchFeature({
					agentDir,
					workspace: cwd,
					...effectiveWebOptions,
					...(product && options.decisionPort && !effectiveWebOptions.approvalProvider
						? {
								approvalBinding: () => ({
									sessionId: runtime.session.id,
									epoch: runtime.session.generation,
									root: cwd,
								}),
								approvalProvider: async (ctx: WebAuthorizationContext) => {
									if (!ctx.host) return null;
									const requestId = randomUUID();
									const binding = {
										sessionId: runtime.session.id,
										epoch: runtime.session.generation,
										root: cwd,
									};
									const requestHash = webRequestDigest(ctx);
									// The one-use web grant starts only after explicit confirmation.
									const response = await options.decisionPort!.request({
										kind: "confirm",
										requestId,
										title: "Allow one web request?",
										body: JSON.stringify(ctx),
									});
									if (
										response.requestId !== requestId ||
										response.action !== "approve" ||
										requestHash !== webRequestDigest(ctx)
									)
										return null;
									return {
										granted: true as const,
										requestId,
										...binding,
										requestHash,
										expiresAt: Date.now() + 60_000,
										allowedDomains: [ctx.host],
									};
								},
							}
						: {}),
					bashExecutor: async (name, args, callOptions) => {
						const outcome = await runtime.executeTool(name, args, { ...callOptions, requireCompletion: true });
						return { isError: outcome.isError === true, result: { content: outcome.content } };
					},
				})
			: undefined;
	if (workflowConnectorPorts && web?.services && !offline && !workflowConnectorPorts.web) {
		Object.assign(workflowConnectorPorts, { web: workflowWeb(web.services) });
	}
	const candidates = productTools(options.workflow, work);
	const available = candidates.filter((name) => {
		if (blind && !["read", "write", "edit", "bash"].includes(name)) return false;
		switch (name) {
			case "goal":
				return options.includeGoal !== false;
			case "ask_user_question":
				return options.includeAskUser !== false && !!options.questionPort;
			case "todo_write":
				return options.includeTodo !== false;
			case "session_recall":
				return options.includeCompaction !== false && options.compactionFeatureOptions?.includeRecall !== false;
			case "session_search":
				return options.includeSessionHistorySearch !== false;
			case "workflow_apply":
				return (!repository || !!repositorySave) && enabled && !!options.decisionPort;
			case "workflow_read":
				return true;
			case "background":
				return (
					options.includeBackground !== false &&
					options.includeBuiltins !== false &&
					enabled &&
					permission.snapshot.sandbox.ok
				);
			case "bash":
				return options.includeBuiltins !== false && enabled && permission.snapshot.sandbox.ok;
			case "write":
			case "edit":
				return options.includeBuiltins !== false && enabled;
			default:
				return options.includeBuiltins !== false;
		}
	});
	if (enabled) {
		available.push(...(web?.plannedToolNames ?? []));
	}
	if (enabled && includeAgentTools) available.push("subagent", "send_message", "list_agents");
	if (enabled && options.includeSubagents !== false && options.subagentsFeatureOptions?.isChild)
		available.push("send_message");
	if (notes) available.push("local_notes");
	const allowed = auto
		? roleTools(available, options.subagentsFeatureOptions?.isChild === true)
		: options.session?.tools;
	const selected = options.toolFilter
		? new Set(selectProductTools([...(allowed ?? [])], options.toolFilter))
		: undefined;
	const session = selected
		? { ...options.session, tools: [...selected] }
		: auto
			? { ...options.session, tools: allowed }
			: options.session;
	const contextCapture =
		product && options.subagentsFeatureOptions?.isChild !== true ? createContextCapture() : undefined;
	let scheduler: ReturnType<typeof createCheckpointScheduler> | undefined;
	let disposeCompactionNotes: (() => void) | undefined;
	const skillSettings = options.skillsEnabled === false ? [] : loadSkillSettings(cwd, agentDir, options.env);
	const externalSkillPaths = skillSettings.map((entry) => ({ path: entry.path, source: entry.source }));
	const needsWorkflowSkills = options.workflow !== undefined || (strict && options.builtinSkillPaths === undefined);
	const workflowSkills = needsWorkflowSkills ? await import("@physgo/workflow") : undefined;
	let builtinSkillPaths: string[] | undefined;
	if (options.workflow === "local" && workflowSkills) {
		builtinSkillPaths = [
			...new Set([
				...(options.builtinSkillPaths ?? []),
				workflowSkills.workflowSkillPath,
				...(repository ? [workflowSkills.repositorySkillPath] : []),
			]),
		];
	} else if (options.builtinSkillPaths !== undefined) {
		builtinSkillPaths = [...options.builtinSkillPaths];
	} else if (workflowSkills) {
		builtinSkillPaths = [workflowSkills.workflowSkillPath];
	}
	const commandOnlySkillPath =
		options.workflow === "local" && workflowSkills && repository ? workflowSkills.repositorySkillPath : undefined;
	const turnFiles = new TurnFiles(cwd);
	const evidence = new Map<string, () => string | undefined>();
	const runtime: Runtime = await createRuntime({
		...(!blind
			? { evidenceReference: (sid: string, id: string) => evidence.get(JSON.stringify([sid, id]))?.() }
			: {}),
		fileWrites: turnFiles,
		checkpoint: workingCheckpoint(agentDir, () => kernel, options.includeCompaction !== false),
		resetCheckpointSchedule: () => scheduler?.reset(),
		nativeObserveAgentRequest: contextCapture?.observe,
		scheduleWake: options.scheduleWake,
		...(options.onSessionFileWrite === undefined ? {} : { onSessionFileWrite: options.onSessionFileWrite }),
		onSessionReady(session) {
			kernel = session;
			workflowKernel.current = session;
			if (mcp?.allowlist.length) session.setManagedToolPreparation(mcp.ready);
			originalAuto = session.autoCompactionEnabled;
			if (originalAuto && loadCompactionConfig({ agentDir }).config.mode !== "auto")
				session.setAutoCompactionEnabled(false);
			contextCapture?.attach(session);
			if (options.includeCompaction !== false) {
				try {
					disposeCompactionNotes?.();
					disposeCompactionNotes = session.subscribe((event) => {
						try {
							if (event.type !== "compaction_end") return;
							const sessionId = session.sessionManager.getSessionId();
							const details =
								event.result?.details && typeof event.result.details === "object"
									? (event.result.details as Record<string, unknown>)
									: undefined;
							const noteId =
								typeof details?.workingCheckpointNoteId === "string"
									? details.workingCheckpointNoteId
									: undefined;
							if (noteId && event.result) {
								const committed = commitCheckpointNote({
									agentDir,
									sessionId,
									noteId,
									checkpointId:
										typeof details?.checkpointId === "string"
											? details.checkpointId
											: `compaction:${event.reason}`,
								});
								if (!committed.ok) {
									recordCheckpointCommitFailure(
										agentDir,
										sessionId,
										noteId,
										committed.error ?? "checkpoint note commit failed",
									);
								}
							} else {
								stalePreparedCheckpointNotes({ agentDir, sessionId });
							}
						} catch {
							// Derived note persistence must never block or break compaction.
						}
					});
				} catch {
					// Optional session observer.
				}
			}
			options.onSessionReady?.(session);
		},
		toolOwners: new Map<string, Feature | null>([
			["local_notes", notes],
			["workflow_read", workflow],
			["workflow_apply", options.workflow === "local" && (!repository || repositorySave) ? workflow : null],
		]),
		cwd,
		agentDir,
		features,
		permissionPort:
			notes || workflow || selected || mcp
				? {
						decide(request) {
							if (mcp?.owns(request.toolName)) {
								if (options.permissionPort)
									return { action: "deny", reason: "MCP is unavailable with a custom permission port" };
								return mcp.decide(request);
							}
							if (selected && !selected.has(request.toolName))
								return { action: "deny", reason: "Tool disabled by startup options" };
							if (notes && request.toolName === "local_notes") {
								if (options.permissionPort) return options.permissionPort.decide(request);
								if (options.sessionReadOnly?.()) return { action: "deny", reason: "Read-only session" };
								return {
									action: "ask",
									reason: "Allow this one local feedback or research profile operation?",
								};
							}
							if (workflow && request.toolName === "workflow_apply") {
								const denied = saveAllowed(
									options.stateWork,
									request.input,
									!!options.subagentsFeatureOptions?.isChild,
									request.command,
								);
								if (denied) return { action: "deny", reason: denied };
								if (
									(repository && !repositorySave) ||
									options.workflow !== "local" ||
									!permission.snapshot.workspace ||
									permission.snapshot.configError
								)
									return { action: "deny", reason: "Workflow writes unavailable" };
								if (options.permissionPort) return options.permissionPort.decide(request);
								const proposal = request.input as {
									op?: unknown;
									payload?: { connector?: unknown; action?: unknown; projectId?: unknown; rebind?: unknown };
								};
								if (request.cwd === cwd && repositoryModule?.isRepositoryEdit(proposal?.op))
									return { action: "allow", reason: "Workspace edit with an exact project preview." };
								if (
									product &&
									request.cwd === cwd &&
									proposal?.op === "connector" &&
									proposal.payload?.connector === "ssh"
								) {
									return import("@physgo/workflow").then((module) =>
										module.sshAuthorization(
											request,
											agentDir,
											standalone || repository,
											workflowConnectorPorts,
											allowRoot,
										),
									);
								}
								const payload = proposal?.payload;
								if (
									proposal?.op === "connector" &&
									payload?.connector === "overleaf" &&
									(payload.action === "bind" || payload.action === "unbind")
								) {
									const unbind = payload.action === "unbind";
									const label = unbind
										? "Unbind project"
										: payload.rebind === true
											? "Change binding"
											: "Bind project";
									const id =
										typeof payload.projectId === "string" && /^[a-f0-9]{24}$/iu.test(payload.projectId)
											? payload.projectId
											: undefined;
									return {
										action: "ask",
										approval: {
											requestId: randomUUID(),
											toolName: "workflow_apply",
											toolCallId: request.toolCallId,
											title: "Overleaf · " + label,
											body: [
												id && "Project ID · " + id,
												unbind
													? "解除本项目的本地绑定，保留本地和远端文件。"
													: "设置本项目的本地手稿目录与 Overleaf 项目的关联。",
												"此步骤只处理本地绑定。下一步将预览具体变更，确认后才会写入。",
											]
												.filter(Boolean)
												.join("\n"),
										},
									};
								}
								// This authorizes the tool gate only. Every content decision stays in Workflow.
								const parts =
									proposal?.op === "connector"
										? [proposal.op, payload?.connector, payload?.action]
										: [proposal?.op];
								const scoped =
									request.cwd === cwd &&
									parts.every((x) => typeof x === "string" && /^[a-z][a-z0-9_]*$/u.test(x));
								const operation = scoped ? "workflow_apply:" + parts.join(":") : undefined;
								return {
									action: "ask",
									...(operation
										? { targets: [{ path: cwd, kind: "directory" as const, operationPath: cwd, operation }] }
										: {}),
									reason: operation
										? "允许调用此工作流操作？具体变更仍需按原规则确认。\n" + parts.join(" · ") + " · " + cwd
										: "仅允许本次工作流调用？具体变更仍需按原规则确认。",
								};
							}
							return (options.permissionPort ?? options.childPermissionPort ?? permission.permissions).decide(
								request,
							);
						},
					}
				: (options.permissionPort ?? options.childPermissionPort ?? permission.permissions),
		sandboxPort:
			options.sandboxPort ??
			(notes || workflow || mcp
				? {
						prepare(request) {
							if (mcp?.owns(request.toolName))
								return { action: "allow", context: { mode: "none", writableRoots: [] } };
							if (
								(notes && request.toolName === "local_notes") ||
								(request.toolName === "workflow_apply" && options.workflow === "local")
							)
								return { action: "allow", context: { mode: "none", writableRoots: [] } };
							return permission.sandbox.prepare(request);
						},
					}
				: permission.sandbox),
		...(options.questionPort === undefined ? {} : { questionPort: options.questionPort }),
		...(options.notificationPort === undefined ? {} : { notificationPort: options.notificationPort }),
		...(options.approvalPort === undefined ? {} : { approvalPort: options.approvalPort }),
		compactionLockPort,
		...(options.decisionPort === undefined ? {} : { decisionPort: options.decisionPort }),
		...(options.approvalTimeoutMs === undefined ? {} : { approvalTimeoutMs: options.approvalTimeoutMs }),
		...(options.commandTimeoutMs === undefined ? {} : { commandTimeoutMs: options.commandTimeoutMs }),
		...(options.contextTransformTimeoutMs === undefined
			? {}
			: { contextTransformTimeoutMs: options.contextTransformTimeoutMs }),
		...(options.nestedToolTimeoutMs === undefined ? {} : { nestedToolTimeoutMs: options.nestedToolTimeoutMs }),
		...(options.maxNestedToolDepth === undefined ? {} : { maxNestedToolDepth: options.maxNestedToolDepth }),
		...(options.initialSessionGeneration === undefined
			? {}
			: { initialSessionGeneration: options.initialSessionGeneration }),
		...(builtinSkillPaths === undefined ? {} : { builtinSkillPaths }),
		...(externalSkillPaths.length > 0 ? { externalSkillPaths } : {}),
		...(strict ? { workspaceContextFiles: options.workspaceContextFiles !== false } : {}),
		...(commandOnlySkillPath === undefined ? {} : { commandOnlySkillPath }),
		...(options.skillsEnabled === undefined ? {} : { skillsEnabled: options.skillsEnabled }),
		...(options.includeGoal === false ? {} : { toolPromptSections: { goal: GOAL_GUIDANCE } }),
		...(blind
			? {
					promptAdditions: [
						"Blind review. Only material root " +
							blind +
							" is available. Use its absolute paths, cd there for shell. No parent history, project tools or shared artifacts.",
					],
				}
			: options.promptAdditions?.length
				? { promptAdditions: options.promptAdditions }
				: {}),
		...(options.systemIdentity === undefined ? {} : { systemIdentity: options.systemIdentity }),
		...(options.skipInitialSessionMetadata === undefined
			? {}
			: { skipInitialSessionMetadata: options.skipInitialSessionMetadata }),
		...(options.compactionEnabled === undefined ? {} : { compactionEnabled: options.compactionEnabled }),
		...(session === undefined
			? {}
			: {
					session:
						mcp?.allowlist.length && session.tools
							? { ...session, tools: [...session.tools, ...mcp.allowlist] }
							: session,
				}),
	});
	hostRuntimeForFeatures = runtime;
	if (web) {
		try {
			await runtime.registerFeature(web);
			features.push(web);
		} catch (error) {
			await runtime.dispose();
			throw error;
		}
	}
	if (options.includeBuiltins !== false) {
		try {
			// Only packaged, catalogued methods may be read outside a pinned workspace.
			// External skill roots and arbitrary siblings retain ordinary workspace rules.
			const bundledFiles = new Set<string>();
			if (workflowSkills && strict && (readOnlyChild || (workflow && !freeOrdinaryWorkspace))) {
				for (const skill of runtime.skills) {
					if (skill.source !== "builtin" || !/^[a-z0-9-]+$/.test(skill.name)) continue;
					const dir = resolve(workflowSkills.workflowSkillPath, skill.name);
					if (skill.filePath !== resolve(dir, "SKILL.md")) continue;
					bundledFiles.add(skill.filePath);
					const guide = resolve(dir, "WORKFLOW.md");
					if (existsSync(guide)) bundledFiles.add(guide);
					if (skill.name === "computation") {
						const report = resolve(dir, "REPORT.md");
						if (existsSync(report)) bundledFiles.add(report);
					}
				}
			}
			const builtinFeature = createManagedBuiltinToolsFeature(permission, {
				...(!blind
					? {
							rememberEvidence: (sid: string, id: string, check: () => string | undefined) => {
								const key = JSON.stringify([sid, id]);
								// Reused provider IDs are ambiguous. Fail open to the original blocks.
								evidence.set(key, evidence.has(key) ? () => undefined : check);
							},
						}
					: {}),
				bundledFiles,
				...(backgroundFeature && (session?.tools?.includes("background") ?? true)
					? { manageBash: backgroundFeature.manageBash }
					: {}),
				readOnlyTools: readOnlyChild || options.workflow === "read",
				session: runtime.session,
				...(blind
					? { workflowWriteRoot: blind, restrictReadToWorkflowWriteRoot: true }
					: readOnlyChild
						? { workflowWriteRoot: null, restrictReadToWorkspace: true }
						: options.workflow === "read"
							? { workflowWriteRoot: null, restrictReadToWorkspace: strict }
							: workflow
								? {
										...(work ? { workflowWriteRoot: work } : {}),
										restrictReadToWorkspace: strict && !freeOrdinaryWorkspace,
									}
								: strict
									? { ordinaryWorkspace: true }
									: {}),
				...(options.backgroundFeatureOptions?.agentDir === undefined
					? {}
					: { detachedAgentDir: options.backgroundFeatureOptions.agentDir }),
			});
			await runtime.registerFeature(builtinFeature);
			features.push(builtinFeature);
		} catch (error) {
			await runtime.dispose();
			throw error;
		}
	}

	if (session?.tools !== undefined) {
		const registered = new Set(runtime.tools.map((tool) => tool.name));
		const active = new Set(runtime.activeToolNames);
		const unknown = session.tools.filter((name) => !registered.has(name));
		const inactive = session.tools.filter((name) => registered.has(name) && !active.has(name));
		if (unknown.length > 0 || inactive.length > 0) {
			await runtime.dispose();
			throw new Error(
				`[host:INVALID_TOOL_SELECTION] Tool selection contains unregistered=${JSON.stringify(unknown)} inactive=${JSON.stringify(inactive)}; refusing to widen tools.`,
			);
		}
	}

	let disposed = false;
	scheduler = createCheckpointScheduler({
		agentDir,
		kernel: kernel!,
		canAuto: () =>
			!disposed &&
			!options.sessionReadOnly?.() &&
			!runtime.checkpointBlocked &&
			options.compactionEnabled !== false &&
			kernel.autoCompactionEnabled,
		reserveTokens: () => {
			try {
				return kernel.settingsManager.getCompactionReserveTokens(kernel.model);
			} catch {
				return undefined;
			}
		},
		prepare: () => {
			if (options.includeCompaction === false) return;
			try {
				const model = kernel.model;
				prepareCheckpointNote({
					agentDir,
					sessionId: kernel.sessionManager.getSessionId(),
					branch: kernel.sessionManager.getBranch(),
					branchLeafId: kernel.sessionManager.getLeafId(),
					...(model ? { model: { provider: model.provider, id: model.id } } : {}),
				});
			} catch {
				// Best-effort; the compaction hook prepares/re-validates the note again.
			}
		},
		compact: (triggerCode) => runtime.compact(undefined, { triggerOrigin: "auto-threshold", triggerCode }),
	});
	const detachSchedule = kernel!.subscribe(scheduler.onEvent);
	return {
		runtime,
		turnFiles,
		permission,
		overleafClientAvailable:
			Boolean(workflowConnectorPorts?.overleaf) && workflowConnectorPorts?.overleaf?.disabled !== true,
		sshSettings: { research: !options.workflow || standalone || repository, offline: hostOffline },
		...(mcp ? { mcp } : {}),
		features: Object.freeze([...features]),
		...(agentsPanel ? { agentsPanel } : {}),
		async dispose(): Promise<void> {
			if (disposed) return;
			disposed = true;
			detachSchedule();
			disposeCompactionNotes?.();
			disposeCompactionNotes = undefined;
			scheduler?.reset();
			contextCapture?.dispose();
			await runtime.dispose();
		},
	};
}
