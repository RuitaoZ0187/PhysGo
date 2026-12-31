// Adapters from the permission policy core to the frozen runtime contracts.

import { statSync } from "node:fs";
import os from "node:os";
import { isAbsolute } from "node:path";
import type {
	PermissionRequest as ContractPermissionRequest,
	PermissionDecision,
	PermissionPort,
	SandboxContext,
	SandboxDecision,
	SandboxPort,
	SandboxRequest,
	ToolApprovalRequest,
} from "@physgo/contracts";
import { buildApprovalMessage } from "./approval.ts";
import { loadConfig } from "./config.ts";
import {
	buildWritableRoots,
	canonicalize,
	defaultHomeDir,
	isWithin,
	resolveAgainst,
	validateTmpDir,
	validateWorkspace,
} from "./paths.ts";
import {
	classifyTool,
	contextFailure,
	decideBackgroundTool,
	decideBash,
	decideRead,
	decideScan,
	decideSubagentTool,
	decideWebResearch,
	decideWrite,
	denyPowershell,
	denyUnclassified,
	formatReason,
} from "./policy.ts";
import { checkTempRootSecretRisk, probeBwrap, scienceCandidates } from "./sandbox.ts";
import { buildSecretManifest } from "./secrets.ts";
import { isTrustedPassThroughTool } from "./trusted-tools.ts";
import type { Config, PolicyContext, PolicyDecision, SecretManifest } from "./types.ts";

export interface PermissionServiceOptions {
	workspaceCwd: string;
	/** Free ordinary workspace: only the workspace (and explicit config roots) is writable; /tmp is sandbox-private. */
	ordinaryWorkspace?: boolean;
	/** The workflow sandbox mounts private tmpfs instead of exposing host temporary directories. */
	privateWorkflowTmp?: boolean;
	/** Match the builtin execution boundary before asking for a one-use grant. */
	enforcedWriteRoot?: string | null;
	agentDir: string;
	homeDir?: string;
	tmpDir?: string;
	env?: NodeJS.ProcessEnv;
	/** Override bwrap probing for tests. */
	probeSandbox?: typeof probeBwrap;
	/** Host roots hidden from the shell (installation, product data trees). */
	hiddenRoots?: readonly string[];
	/** Additional user home directories whose Secret paths must be protected (e.g. the real HOME). */
	extraHomeDirs?: readonly string[];
	/** HOME presented inside the shell sandbox; defaults to homeDir. */
	sandboxHomeDir?: string;
}

export interface PermissionServiceSnapshot {
	readonly ordinaryWorkspace?: boolean;
	initialized: boolean;
	homeDir: string;
	agentDir: string;
	config?: Config;
	configPath?: string;
	configError?: string;
	workspace?: string;
	workspaceError?: string;
	tmpDir?: string;
	tmpDirError?: string;
	writableRoots: readonly string[];
	secrets: SecretManifest;
	sandbox: ReturnType<typeof probeBwrap>;
	hiddenRoots: readonly string[];
	/** HOME value presented to sandboxed shell processes. */
	sandboxHome?: string;
}

export interface PermissionService {
	readonly snapshot: PermissionServiceSnapshot;
	readonly permissions: PermissionPort;
	readonly sandbox: SandboxPort;
	readonly bashEnv: NodeJS.ProcessEnv;
	refresh(): void;
}

function safeHomeDir(options: PermissionServiceOptions): string {
	return options.homeDir ?? options.env?.HOME ?? defaultHomeDir();
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireAbsolutePath(value: unknown, label: string): string {
	if (typeof value !== "string" || value.trim().length === 0 || !isAbsolute(value)) {
		throw new Error(`permission service ${label} must be an explicit absolute path`);
	}
	return value;
}

export function createPermissionService(options: PermissionServiceOptions): PermissionService {
	const env = options.env ?? process.env;
	const homeDir = requireAbsolutePath(safeHomeDir(options), "homeDir");
	const agentDir = requireAbsolutePath(options.agentDir, "agentDir");
	requireAbsolutePath(options.workspaceCwd, "workspaceCwd");
	const probeSandbox = options.probeSandbox ?? probeBwrap;

	const dataRoot =
		typeof env.PHYSGO_DATA_ROOT === "string" && env.PHYSGO_DATA_ROOT.length > 0 && isAbsolute(env.PHYSGO_DATA_ROOT)
			? env.PHYSGO_DATA_ROOT
			: undefined;
	const snapshot: PermissionServiceSnapshot = {
		ordinaryWorkspace: options.ordinaryWorkspace === true,
		initialized: false,
		homeDir,
		agentDir,
		secrets: buildSecretManifest({ homeDir, agentDir, dataRoot }),
		writableRoots: [],
		sandbox: { ok: false, message: "not probed" },
		hiddenRoots: [],
	};
	const extraHomeDirs = [
		...(options.extraHomeDirs ?? []),
		...(typeof env.PHYSGO_DISPLAY_HOME === "string" ? [env.PHYSGO_DISPLAY_HOME] : []),
	];
	const hiddenRoots = (options.hiddenRoots ?? []).map((root) => canonicalize(root));

	function initialize(): void {
		snapshot.secrets = buildSecretManifest({ homeDir, agentDir, extraHomeDirs, dataRoot });
		const loaded = loadConfig(agentDir, { homeDir });
		snapshot.configPath = loaded.path;
		if (loaded.error || !loaded.config) {
			snapshot.configError = loaded.error ?? "unknown config error";
			snapshot.config = undefined;
		} else {
			snapshot.config = loaded.config;
			snapshot.configError = undefined;
		}

		const ws = validateWorkspace(options.workspaceCwd, homeDir, agentDir, snapshot.secrets);
		const tmpCandidate = options.tmpDir || env.TMPDIR || os.tmpdir();
		const tmpCheck = validateTmpDir(tmpCandidate, {
			homeDir,
			agentDir,
			secrets: snapshot.secrets,
		});
		snapshot.tmpDirError = tmpCheck.ok ? undefined : tmpCheck.error;
		snapshot.tmpDir = tmpCheck.tmpDir ?? tmpCandidate;
		snapshot.writableRoots = [];
		if (!ws.ok || !ws.workspace) {
			snapshot.workspace = undefined;
			snapshot.workspaceError = ws.error ?? "workspace validation failed";
		} else {
			snapshot.workspace = ws.workspace;
			snapshot.workspaceError = undefined;
			const roots = buildWritableRoots(ws.workspace, snapshot.config?.additionalWritableRoots ?? [], {
				tmpDir: tmpCheck.ok && tmpCheck.tmpDir ? tmpCheck.tmpDir : "",
				envTmpdir: tmpCheck.ok && tmpCheck.tmpDir ? tmpCheck.tmpDir : "",
				includeTempRoots: !options.ordinaryWorkspace,
			});
			snapshot.writableRoots = roots.roots ?? [ws.workspace];
		}
		snapshot.hiddenRoots = hiddenRoots.filter((root) => {
			try {
				return statSync(root).isDirectory();
			} catch {
				return false;
			}
		});
		const candidateHome =
			options.sandboxHomeDir ??
			(typeof env.PHYSGO_DISPLAY_HOME === "string" && isAbsolute(env.PHYSGO_DISPLAY_HOME)
				? env.PHYSGO_DISPLAY_HOME
				: undefined);
		let sandboxHome = homeDir;
		if (candidateHome && isAbsolute(candidateHome)) {
			try {
				if (statSync(candidateHome).isDirectory()) sandboxHome = canonicalize(candidateHome);
			} catch {
				// fall back to the isolated HOME
			}
		}
		snapshot.sandboxHome = sandboxHome;

		let sandbox = probeSandbox();
		if (sandbox.ok && !options.privateWorkflowTmp) {
			const tempRoots = ["/tmp", snapshot.tmpDir].filter(
				(root): root is string => typeof root === "string" && root.length > 0,
			);
			const risk = checkTempRootSecretRisk(snapshot.secrets, tempRoots);
			if (risk.risky) {
				sandbox = {
					ok: false,
					message: `missing Secret path(s) inside a temporary writable root cannot be masked safely: ${risk.entries.map((entry) => entry.label).join(", ")}`,
				};
			}
		}
		snapshot.sandbox = sandbox;
		snapshot.initialized = true;
	}

	initialize();

	function policyContextFor(cwd: string): PolicyContext {
		return {
			workspace: snapshot.workspace ?? "",
			cwd,
			writableRoots: snapshot.writableRoots,
			homeDir: snapshot.homeDir,
			agentDir: snapshot.agentDir,
			secrets: snapshot.secrets,
			configError: snapshot.configError,
			workspaceError: snapshot.workspaceError,
			tmpDirError: snapshot.tmpDirError,
			sandbox: snapshot.sandbox,
		};
	}

	function evaluatePolicy(toolName: string, input: unknown, cwd: string): PolicyDecision {
		const pctx = policyContextFor(cwd);
		const category = classifyTool(toolName);
		try {
			if (!snapshot.initialized) {
				return {
					action: "deny",
					code: "WORKSPACE_ERROR",
					reason: formatReason(
						"WORKSPACE_ERROR",
						"Permission service is not initialized; tool call denied (fail-closed).",
					),
				};
			}
			if (category === "unknown") return denyUnclassified(toolName);
			if (category === "powershell") return denyPowershell();
			if (!isRecord(input)) {
				return {
					action: "deny",
					code: "INVALID_INPUT",
					reason: formatReason("INVALID_INPUT", `${toolName} input must be a JSON object`),
				};
			}
			const params = input;
			if (category === "read") {
				if (typeof params.path !== "string") {
					return {
						action: "deny",
						code: "INVALID_INPUT",
						reason: formatReason("INVALID_INPUT", "read requires a string path"),
					};
				}
				return decideRead(toolName, params.path, pctx);
			}
			if (category === "scan") {
				if (params.path !== undefined && typeof params.path !== "string") {
					return {
						action: "deny",
						code: "INVALID_INPUT",
						reason: formatReason("INVALID_INPUT", `${toolName} path must be a string when provided`),
					};
				}
				return decideScan(toolName, params.path as string | undefined, pctx);
			}
			if (category === "write" || category === "edit") {
				if (typeof params.path !== "string" || params.path.length === 0) {
					return {
						action: "deny",
						code: "INVALID_INPUT",
						reason: formatReason("INVALID_INPUT", `${toolName} requires a non-empty string path`),
					};
				}
				return decideWrite(toolName, params, pctx);
			}
			if (category === "bash") {
				if (typeof params.command !== "string") {
					return {
						action: "deny",
						code: "INVALID_INPUT",
						reason: formatReason("INVALID_INPUT", "bash requires a command string"),
					};
				}
				return decideBash(params.command, pctx);
			}
			if (category === "web_research") return decideWebResearch(toolName, pctx);
			if (category === "background") return decideBackgroundTool(toolName, pctx);
			if (category === "subagent") return decideSubagentTool(toolName, pctx);
			return denyUnclassified(toolName);
		} catch (error) {
			return {
				action: "deny",
				code: "ERROR",
				reason: formatReason(
					"ERROR",
					`Policy evaluation failed: ${error instanceof Error ? error.message : String(error)}`,
				),
			};
		}
	}

	function approvalRequest(
		request: ContractPermissionRequest,
		decision: Extract<PolicyDecision, { action: "ask" }>,
	): ToolApprovalRequest | undefined {
		if (!decision.request) return undefined;
		return {
			requestId: `${request.toolCallId}:approval`,
			toolCallId: request.toolCallId,
			toolName: request.toolName,
			title: "External changes",
			body: buildApprovalMessage(decision.request),
			...(snapshot.config?.approvalTimeoutMs === undefined ? {} : { timeoutMs: snapshot.config.approvalTimeoutMs }),
		};
	}

	function decidePermission(request: ContractPermissionRequest): PermissionDecision {
		if (isTrustedPassThroughTool(request.toolName)) {
			return {
				action: "allow",
				code: "TRUSTED_PASS_THROUGH",
				reason: "[permission:TRUSTED_PASS_THROUGH] Exact trusted non-privileged tool passed through.",
			};
		}
		const cwd = request.cwd || snapshot.workspace || options.workspaceCwd;
		const decision = evaluatePolicy(request.toolName, request.input, cwd);
		const root = options.enforcedWriteRoot;
		if (root !== undefined && decision.action !== "deny" && ["write", "edit", "bash"].includes(request.toolName)) {
			const blocked = () => ({
				action: "deny" as const,
				code: "SANDBOX_LAYOUT",
				reason: root
					? `[permission:SANDBOX_LAYOUT] 当前操作不能通过审批扩大写入范围。请使用工作根内的普通路径（不经符号链接） ${root}。使用 $TMPDIR 做单次命令临时计算。`
					: "[permission:SANDBOX_LAYOUT] Workflow managed writes are disabled. 此会话未开放直接写入。",
			});
			if (!root) return blocked();
			if (request.toolName === "bash") {
				if (
					decision.action === "ask" &&
					(!decision.request?.targets?.length || decision.request.targets.some((t) => !isWithin(root, t.path)))
				)
					return blocked();
			} else {
				const path = (request.input as { path?: unknown } | null)?.path;
				if (typeof path === "string") {
					const target = resolveAgainst(cwd, path, snapshot.homeDir);
					if (target === root || !isWithin(root, target) || canonicalize(target) !== target) return blocked();
				}
			}
		}
		if (decision.action === "allow") {
			return {
				action: "allow",
				code: decision.code,
				...(decision.reason === undefined ? {} : { reason: decision.reason }),
			};
		}
		if (decision.action === "deny") {
			return { action: "deny", code: decision.code, reason: decision.reason };
		}
		const approval = approvalRequest(request, decision);
		const targets = decision.request?.targets;
		return {
			action: "ask",
			code: decision.code,
			reason: decision.reason,
			...(snapshot.config?.approvalTimeoutMs === undefined ? {} : { timeoutMs: snapshot.config.approvalTimeoutMs }),
			...(approval === undefined ? {} : { approval }),
			...(targets === undefined || targets.length === 0
				? {}
				: { targets: Object.freeze(targets.map((target) => Object.freeze({ ...target }))) }),
		};
	}

	function prepareSandbox(request: SandboxRequest): SandboxDecision {
		if (isTrustedPassThroughTool(request.toolName)) {
			return { action: "allow", context: { mode: "none", writableRoots: [] } };
		}
		const category = classifyTool(request.toolName);
		if (!snapshot.initialized) {
			return {
				action: "deny",
				code: "WORKSPACE_ERROR",
				reason: formatReason(
					"WORKSPACE_ERROR",
					"Permission service is not initialized; sandbox denied (fail-closed).",
				),
			};
		}
		if (category === "read" || category === "scan") {
			return { action: "allow", context: { mode: "none", writableRoots: [] } };
		}
		const failure = contextFailure(policyContextFor(request.cwd));
		if (failure?.action === "deny") {
			return { action: "deny", code: failure.code, reason: failure.reason };
		}
		if (!snapshot.workspace) {
			return {
				action: "deny",
				code: "WORKSPACE_ERROR",
				reason: formatReason(
					"WORKSPACE_ERROR",
					"Workspace validation failed. All managed tools are denied (fail-closed).",
				),
			};
		}
		if (request.toolName === "bash" && !snapshot.sandbox.ok) {
			return {
				action: "deny",
				code: "SANDBOX_UNAVAILABLE",
				reason: formatReason(
					"SANDBOX_UNAVAILABLE",
					`bash sandbox is unavailable (${snapshot.sandbox.message ?? "probe failed"}); refusing execution with no raw-shell fallback.`,
				),
			};
		}
		const context: SandboxContext = {
			mode: "workspace-write",
			workspace: snapshot.workspace,
			writableRoots: [...snapshot.writableRoots],
		};
		return { action: "allow", context };
	}

	const permissions: PermissionPort = {
		decide(request) {
			return decidePermission(request);
		},
	};
	const sandbox: SandboxPort = {
		prepare(request) {
			return prepareSandbox(request);
		},
	};

	return {
		snapshot,
		permissions,
		sandbox,
		bashEnv: {
			...scienceCandidates(env),
			PATH: env.PATH,
			TERM: env.TERM,
			LC_ALL: env.LC_ALL,
			USER: env.USER,
			LOGNAME: env.LOGNAME,
		},
		refresh() {
			initialize();
		},
	};
}
