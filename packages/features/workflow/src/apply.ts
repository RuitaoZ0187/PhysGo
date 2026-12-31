import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { FeatureContext, ToolRegistration } from "@physgo/contracts";
import type { HostConnectorPorts } from "./engine/contracts/connectors.ts";
import { existsSync, readdirSync, readFileSync, withReadRoots, withWriteAccess } from "./engine/files.ts";
import { inspectRecovery, lookupReceipt, recoverPending } from "./engine/recovery.ts";
import { resolveStoragePaths, withProjectLock } from "./engine/storage/index.ts";
import {
	type ConfigLoadResult,
	loadWorkflowConfig,
	type ResolvedWorkflowConfig,
	resolveConfiguredComputeDir,
} from "./host/config.ts";
import { inputDigest } from "./host/contract.ts";
import { applyGuidance } from "./host/tool-guidance.ts";
import { WORKFLOW_APPLY_TOOL_PARAMETERS } from "./host/tool-schema.ts";
import { createWorkflowHostRuntime, executeWorkflowApplyTool, previewSshAuthorization } from "./host/tools.ts";
import { localPort } from "./local-port.ts";

function contains(a: string, b: string) {
	const path = relative(a, b);
	return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}
function identity(config: ConfigLoadResult) {
	if (!config.ok || !config.value.projectRoot) return null;
	const info = statSync(config.value.projectRoot);
	return inputDigest({ config, dev: info.dev, ino: info.ino });
}

function documentDigest(projectRoot: string) {
	const guides = join(projectRoot, "guides");
	const files = [
		"PROJECT.md",
		"CONTEXT.md",
		"ROADMAP.md",
		...(existsSync(guides)
			? readdirSync(guides)
					.filter((name) => name.endsWith(".md"))
					.sort()
					.map((name) => join("guides", name))
			: []),
	];
	return inputDigest(
		files.map((name) => {
			const path = join(projectRoot, name);
			return [name, existsSync(path) ? readFileSync(path).toString("base64") : null];
		}),
	);
}

interface ApplyInputRecord {
	readonly op?: unknown;
	readonly payload?: { readonly connector?: unknown; readonly action?: unknown; readonly computeDir?: unknown };
}

function logicMemoryRequest(
	config: ResolvedWorkflowConfig,
	inputRecord: ApplyInputRecord | undefined,
): { readonly computeDirId: unknown; readonly computeDirPath: string | undefined } | null {
	if (inputRecord?.op !== "code") return null;
	const action = inputRecord.payload?.action;
	if (typeof action !== "string" || !action.startsWith("logic_memory_")) return null;
	const computeDirId = inputRecord.payload?.computeDir;
	const resolved = resolveConfiguredComputeDir(config, computeDirId);
	return { computeDirId, computeDirPath: resolved.ok ? resolved.path : undefined };
}

export function makeApply(
	ctx: FeatureContext,
	options: {
		standalone?: boolean;
		dispatch?: import("@physgo/contracts").WorkflowLocalDispatchPort;
		connectorPorts?: HostConnectorPorts;
		agentDir: string;
		workspace: string;
		work?: string;
		allowRoot?: (path: string) => boolean;
	},
) {
	const { workspace, agentDir, work } = options;
	const initial = loadWorkflowConfig(agentDir, workspace, options.standalone);
	if (
		work &&
		(!initial.ok ||
			!initial.value.projectRoot ||
			contains(work, initial.value.projectRoot) ||
			contains(initial.value.projectRoot, work))
	)
		throw new Error("Workflow output must be separate from the project");
	const bound = identity(initial);
	const runtime = createWorkflowHostRuntime();
	const generation = ctx.session.generation;
	const sessionId = ctx.session.id;
	const sessionCallbacks = {
		readSessionEntries: () => ctx.session.getBranch(),
		appendSessionEntry: (customType: string, data?: unknown) => {
			ctx.session.appendCustomEntry(customType, data);
		},
	};
	const tool: ToolRegistration = {
		name: "workflow_apply",
		promptGuidelines: applyGuidance,
		label: "Workflow change",
		description:
			"Propose a local project change. Review and plan approval do not accept a phase. Requires execution approval and a separate confirmation of the preview.",
		parameters: {
			...WORKFLOW_APPLY_TOOL_PARAMETERS,
			properties: {
				...WORKFLOW_APPLY_TOOL_PARAMETERS.properties,
				op: {
					...WORKFLOW_APPLY_TOOL_PARAMETERS.properties.op,
					enum: options.standalone
						? ["manuscript", "connector", "maintain"]
						: WORKFLOW_APPLY_TOOL_PARAMETERS.properties.op.enum,
				},
				payload: {
					...WORKFLOW_APPLY_TOOL_PARAMETERS.properties.payload,
					description:
						"Closed per operation. Ask workflow_read op=help query=apply or apply/operation for fields. No host identity, roots or approval. Flat operations omit payload.",
				},
			},
		},
		promptSnippet:
			"Propose a change only for an explicitly requested research workflow. Requires approval and preview confirmation.",
		executionMode: "sequential",
		async execute(call, input) {
			function error(code: string, message: string, unknown = false) {
				const details = {
					ok: false,
					write: true,
					readOnly: false,
					error: { code, message },
					outcome: unknown ? "unknown" : "not_committed",
				};
				return { isError: true, details, content: [{ type: "text" as const, text: JSON.stringify(details) }] };
			}
			const loaded = loadWorkflowConfig(agentDir, workspace, options.standalone);
			if (!loaded.ok) return error(loaded.code, loaded.message);
			const config = loaded.value;
			const projectRoot = config.projectRoot;
			const inputRecord =
				typeof input === "object" && input !== null && !Array.isArray(input)
					? (input as ApplyInputRecord)
					: undefined;
			const logicMemory = logicMemoryRequest(config, inputRecord);
			const profileMaintain =
				inputRecord?.op === "maintain" &&
				typeof inputRecord.payload?.action === "string" &&
				inputRecord.payload.action.startsWith("profile_");
			if (
				options.standalone &&
				!(profileMaintain || inputRecord?.op === "manuscript" || inputRecord?.op === "connector")
			)
				return error(
					"DISABLED",
					"Only manuscript, connector and profile actions are available outside a workflow project",
				);
			if ((!projectRoot || options.standalone) && profileMaintain) {
				// The user research profile is an agentDir sidecar; it does not belong
				// to a project and is written by the dedicated profile owner after the
				// same host permission + preview confirmation gate.
				const digest = inputDigest(input);
				const sameConfig = () => {
					try {
						const current = loadWorkflowConfig(agentDir, workspace, options.standalone);
						return current.ok && inputDigest(current) === inputDigest(loaded);
					} catch {
						return false;
					}
				};
				const active = () =>
					!call.signal?.aborted &&
					call.cwd === workspace &&
					call.sessionId === sessionId &&
					ctx.session.id === sessionId &&
					ctx.session.generation === generation &&
					sameConfig() &&
					digest === inputDigest(input) &&
					(options.allowRoot?.(config.workspaceRoot) ?? true);
				if (!active()) return error("CONFLICT", "Session or configuration changed");
				let approved = false;
				async function confirm(title: string, body: string) {
					if (!active()) return false;
					const requestId = randomUUID();
					const decision = await ctx.decisions.request({ kind: "workflow_apply", title, body, requestId });
					approved = decision.requestId === requestId && decision.action === "approve" && active();
					return approved;
				}
				return withReadRoots([config.workspaceRoot], async () => {
					try {
						const ports: HostConnectorPorts = {
							...(options.dispatch ? { subagents: localPort(options.dispatch, call.signal) } : {}),
							// Host-injected SubagentPort explicitly wins over local worker port.
							...(options.connectorPorts ?? {}),
						};
						const data = await executeWorkflowApplyTool(
							call.toolCallId,
							input,
							{
								agentDir,
								workspace,
								sessionId,
								signal: call.signal,
								loaded,
								confirm,
								...sessionCallbacks,
								...(Object.keys(ports).length > 0 ? { connectorPorts: ports } : {}),
								active,
							},
							runtime,
						);
						return {
							isError: !data.ok,
							details: data,
							content: [{ type: "text" as const, text: JSON.stringify(data) }],
						};
					} catch (e) {
						const code = (e as { code?: string }).code;
						return error(
							code === "CONFLICT" ? "CONFLICT" : "UNKNOWN",
							"Workflow change could not be verified. Inspect before retrying.",
							code !== "CONFLICT",
						);
					}
				});
			}
			if (!projectRoot && logicMemory !== null) {
				// Projectless LOGIC-MEMORY: authorized only through configured computeDir ids.
				// Confirmation, backup/readback and active checks stay identical to
				// project-bound actions; writes are limited to the resolved computeDir.
				const roots = [config.workspaceRoot, ...config.computeDirs.map((entry) => entry.path)];
				const digest = inputDigest(input);
				const sameConfig = () => {
					try {
						const current = loadWorkflowConfig(agentDir, workspace, options.standalone);
						return current.ok && inputDigest(current) === inputDigest(loaded);
					} catch {
						return false;
					}
				};
				const active = () =>
					!call.signal?.aborted &&
					call.cwd === workspace &&
					call.sessionId === sessionId &&
					ctx.session.id === sessionId &&
					ctx.session.generation === generation &&
					sameConfig() &&
					digest === inputDigest(input) &&
					roots.every((path) => options.allowRoot?.(path) === true);
				if (!active()) return error("CONFLICT", "Session, configuration or permission scope changed");
				let approved = false;
				function confirmSkipped() {
					if (!active()) return false;
					approved = true;
					return true;
				}
				function assertActive() {
					if (!approved || !active()) throw new Error("Stale or unconfirmed operation");
				}
				async function confirm(title: string, body: string) {
					if (!active()) return false;
					const requestId = randomUUID();
					const decision = await ctx.decisions.request({ kind: "workflow_apply", title, body, requestId });
					approved = decision.requestId === requestId && decision.action === "approve" && active();
					return approved;
				}
				const ports: HostConnectorPorts = {
					...(options.dispatch ? { subagents: localPort(options.dispatch, call.signal) } : {}),
					...(options.connectorPorts ?? {}),
				};
				const run = () =>
					executeWorkflowApplyTool(
						call.toolCallId,
						input,
						{
							agentDir,
							workspace,
							sessionId,
							signal: call.signal,
							loaded,
							confirm,
							confirmSkipped,
							...sessionCallbacks,
							...(Object.keys(ports).length > 0 ? { connectorPorts: ports } : {}),
							active,
						},
						runtime,
					);
				try {
					const computeDirPath = logicMemory.computeDirPath;
					const data =
						computeDirPath === undefined
							? await withReadRoots(roots, run)
							: await withReadRoots(roots, () =>
									withWriteAccess(
										{
											sessionId,
											toolCallId: call.toolCallId,
											projectRoot: computeDirPath,
											allowedWriteRoots: [computeDirPath],
											digest,
											assertActive,
											unchanged: () => active(),
										},
										run,
									),
								);
					return {
						isError: !data.ok,
						details: data,
						content: [{ type: "text" as const, text: JSON.stringify(data) }],
					};
				} catch (e) {
					const code = (e as { code?: string }).code;
					return error(
						code === "CONFLICT" ? "CONFLICT" : "UNKNOWN",
						"Workflow change could not be verified. Inspect before retrying.",
						code !== "CONFLICT",
					);
				}
			}
			if (!projectRoot) return error("CONFIG_INVALID", "A configured project is required");
			const roots = [
				projectRoot,
				...(work && inputRecord?.op === "run-plan" ? [work] : []),
				...config.computeDirs.map((d) => d.path),
			];
			const digest = inputDigest(input);
			const binding = { sessionId, toolCallId: call.toolCallId, projectRoot, digest };
			const active = () => {
				try {
					return (
						!call.signal?.aborted &&
						call.cwd === workspace &&
						call.sessionId === sessionId &&
						ctx.session.id === sessionId &&
						ctx.session.generation === generation &&
						bound !== null &&
						bound === identity(loadWorkflowConfig(agentDir, workspace, options.standalone)) &&
						digest === inputDigest(input) &&
						[config.workspaceRoot, ...roots].every((path) => options.allowRoot?.(path) === true)
					);
				} catch {
					return false;
				}
			};
			if (!active()) return error("CONFLICT", "Session, project or permission scope changed");
			let approved = false;
			let sessionPush = false;
			let declineNote: string | undefined;
			let docs: string;
			function confirmSkipped() {
				if (!active()) return false;
				approved = true;
				return true;
			}
			function unchanged() {
				try {
					return active() && docs === documentDigest(projectRoot!);
				} catch {
					return false;
				}
			}
			function assertActive() {
				if (!approved || !active()) throw new Error("Stale or unconfirmed operation");
			}
			async function confirm(title: string, body: string, reviewSummary?: string) {
				if (!active()) return false;
				if (
					inputRecord?.op === "connector" &&
					inputRecord.payload?.connector === "ssh" &&
					call.approvedTargets?.some((target) => target.operation?.startsWith("ssh:"))
				) {
					const expected =
						"ssh:" +
						String(inputRecord.payload.action) +
						":" +
						inputDigest({ body, root: projectRoot, session: sessionId });
					approved =
						call.approvedTargets.length === 1 &&
						call.approvedTargets[0].operation === expected &&
						call.approvedTargets[0].path === projectRoot &&
						call.approvedTargets[0].operationPath === projectRoot &&
						active();
					return approved;
				}
				const requestId = randomUUID();
				const push =
					inputRecord?.op === "connector" &&
					inputRecord.payload?.connector === "overleaf" &&
					inputRecord.payload.action === "push";
				const decision = await ctx.decisions.request({
					kind: "workflow_apply",
					title,
					body,
					requestId,
					...(reviewSummary ? { reviewSummary } : {}),
					...(push ? { sessionChoice: !!options.connectorPorts?.overleaf?.accountScope?.trim() } : {}),
				});
				sessionPush =
					!!push &&
					!!options.connectorPorts?.overleaf?.accountScope?.trim() &&
					decision.scope === "session" &&
					decision.action === "approve" &&
					decision.requestId === requestId;
				if (push && decision.requestId === requestId && decision.action !== "approve")
					declineNote = decision.note?.trim();
				approved = decision.requestId === requestId && decision.action === "approve" && active();
				return approved;
			}
			return withReadRoots(roots, () =>
				withWriteAccess({ ...binding, assertActive, unchanged }, async () => {
					try {
						const recoverOnly = inputRecord?.op === "save_recover";
						if (recoverOnly && Object.keys(inputRecord).length !== 1)
							return error("INVALID_INPUT", "save_recover takes no other fields.");
						const pending = inspectRecovery(projectRoot);
						if (recoverOnly && pending.canWrite) return error("CONFLICT", "No unresolved Workflow transaction.");
						if (!pending.canWrite) {
							if (pending.status === "unknown")
								return error(
									"UNKNOWN",
									"Check state/.workflow/pending.json and its backups. Preserve later manual changes.",
									true,
								);
							const summary = [
								pending.status === "kept_committed_new"
									? "已核对提交，将补齐回执并清除中断标记。"
									: "将恢复操作前的文件，保留备份。",
								...pending.paths,
							].join("\n");
							if (!(await confirm("Save Work · Recovery", JSON.stringify(pending), summary)))
								return error("USER_CANCELLED", "Recovery cancelled", true);
							await withProjectLock(resolveStoragePaths(projectRoot), "recover", () => {
								assertActive();
								if (inputDigest(inspectRecovery(projectRoot)) !== inputDigest(pending))
									throw Error("Pending operation changed");
								recoverPending(projectRoot);
							});
							if (recoverOnly) {
								const details = {
									ok: true,
									op: "save_recover",
									write: true,
									outcome: "committed",
									result: { status: pending.status, paths: pending.paths },
								};
								return {
									isError: false,
									details,
									content: [{ type: "text" as const, text: JSON.stringify(details) }],
								};
							}
							return error(
								"CONFLICT",
								"Prior operation reconciled. Re-read project state before proposing a new change.",
							);
						}
						const receipt = lookupReceipt(binding);
						if (receipt)
							return error("REPLAY_REJECTED", `Invocation already settled: ${receipt.outcome}. No replay.`);
						docs = documentDigest(projectRoot);
						const data = await withWriteAccess(
							{
								...binding,
								onFileWrite: call.onFileWrite,
								projectRoot,
								...(logicMemory?.computeDirPath !== undefined
									? { allowedWriteRoots: [logicMemory.computeDirPath] }
									: {}),
								assertActive,
								unchanged,
							},
							() =>
								executeWorkflowApplyTool(
									call.toolCallId,
									input,
									{
										agentDir,
										workspace,
										sessionId,
										signal: call.signal,
										loaded,
										confirm,
										confirmSkipped,
										sessionPushApproved: () => sessionPush,
										...sessionCallbacks,
										connectorPorts: (() => {
											const merged: HostConnectorPorts = {
												...(options.dispatch
													? { subagents: localPort(options.dispatch, call.signal) }
													: {}),
												// Host-injected SubagentPort explicitly wins over local worker port.
												...(options.connectorPorts ?? {}),
											};
											return Object.keys(merged).length > 0 ? merged : undefined;
										})(),
										active: unchanged,
									},
									runtime,
								),
						);
						if (declineNote && !data.ok && data.error.code === "USER_CANCELLED") {
							const details = {
								...data,
								error: { ...data.error, message: data.error.message + " — " + declineNote },
							};
							return {
								isError: true,
								details,
								content: [{ type: "text" as const, text: JSON.stringify(details) }],
							};
						}
						return {
							isError: !data.ok,
							details: data,
							content: [{ type: "text" as const, text: JSON.stringify(data) }],
						};
					} catch (e) {
						const code = (e as { code?: string }).code;
						return error(
							code === "CONFLICT" ? "CONFLICT" : "UNKNOWN",
							"Workflow change could not be verified. Inspect before retrying.",
							code !== "CONFLICT",
						);
					}
				}),
			);
		},
	};
	return tool;
}

/** Prepare the exact user-visible SSH preview for the existing A04 gate. */
export async function sshAuthorization(
	request: import("@physgo/contracts").PermissionRequest,
	agentDir: string,
	standalone: boolean,
	ports: HostConnectorPorts | undefined,
	allowRoot: (root: string) => boolean,
): Promise<import("@physgo/contracts").PermissionDecision> {
	const workspace = request.cwd;
	const loaded = loadWorkflowConfig(agentDir, workspace, standalone);
	if (
		!loaded.ok ||
		!loaded.value.projectRoot ||
		![workspace, loaded.value.projectRoot, ...loaded.value.computeDirs.map((item) => item.path)].every(allowRoot)
	)
		return { action: "deny", reason: "SSH project scope unavailable" };
	const root = loaded.value.projectRoot;
	try {
		const { body, overview } = await withReadRoots([root], () =>
			previewSshAuthorization(request.input, {
				loaded,
				workspace,
				agentDir,
				sessionId: request.sessionId,
				connectorPorts: ports,
				local: true,
			}),
		);
		const payload = (request.input as { payload: Record<string, unknown> }).payload;
		const operation = "ssh:" + String(payload.action) + ":" + inputDigest({ body, root, session: request.sessionId });
		return {
			action: "ask",
			targets: [{ path: root, kind: "directory", operationPath: root, operation }],
			approval: {
				requestId: randomUUID(),
				toolCallId: request.toolCallId,
				toolName: "workflow_apply",
				title: "SSH · " + String(payload.action),
				...(overview ? { overview } : {}),
				body: body + "\nSession approval covers only this identical preview. Revoke via /permissions.",
			},
		};
	} catch (error) {
		return { action: "deny", reason: error instanceof Error ? error.message : "SSH preview failed" };
	}
}
