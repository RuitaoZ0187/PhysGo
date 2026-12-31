import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatHealthSummary } from "../reference/adapter.ts";
import type { HealthReport } from "./engine/health/index.ts";
import { isPlainObject } from "./host/contract.ts";
import { createOwnerSession, ownerReads, readOwner } from "./host/owner-exec.ts";
import { queryRepository, repositoryParameters, repositorySummary } from "./host/repository.ts";
import { type RepositoryWriter, registerRepositorySave } from "./host/repository-save.ts";
import { repositoryT6 } from "./host/repository-t6.ts";
import { readGuidance } from "./host/tool-guidance.ts";

export { sshTransferError } from "./engine/connectors/common.ts";
export type { HostConnectorPorts } from "./engine/contracts/connectors.ts";
export { loadWorkflowConfig, readRunBudget, validateWorkflowConfig } from "./host/config.ts";
export { createRepositoryDispatch } from "./host/repository-dispatch.ts";
export { acceptanceCandidates, pendingSaveDecision } from "./host/repository-preflight.ts";
export { isRepositoryEdit, repositoryWriter } from "./host/repository-save.ts";
export { readSavedState } from "./host/saved-state.ts";

import { localPort } from "./local-port.ts";
export const repositorySkillPath = fileURLToPath(new URL("../repository-skills/", import.meta.url));
export const workflowSkillPath = fileURLToPath(new URL("../skills/", import.meta.url));

import type { Feature, FeatureContext, ToolRegistration, ToolResult } from "@physgo/contracts";

export { sshAuthorization } from "./apply.ts";

import { makeApply } from "./apply.ts";
import type { HostConnectorPorts } from "./engine/contracts/connectors.ts";
import { withReadRoots } from "./engine/files.ts";
import { inspectProfile } from "./engine/profile/index.ts";
import type { ResumeReport } from "./engine/resume/index.ts";
import { loadWorkflowConfig, type ResolvedWorkflowConfig } from "./host/config.ts";
import { buildWorkflowAnchor } from "./host/context.ts";
import { getWorkflowCommandDescription, WORKFLOW_COMMAND_NAMES } from "./host/prompts.ts";
import { COMPACT_READ_PARAMETERS, workflowHelp } from "./host/tool-schema.ts";

export { auditCitationsContent } from "./engine/literature/citation-audit.ts";

import { executeWorkflowReadTool } from "./host/tools.ts";

// Both layouts use the same editorial rules. Keep them out of unrelated turns.
const researchGuidance = `
精选复核：成熟项目先核实用户指定的权威稿，按摘要和结论提炼发现、方向、机制、分辨率及适用范围，再对照正文和原证据。无手稿按研究问题和证据判断，学习项目记录已掌握概念与成立条件。将混合日志拆分并分别引用。Key Results 只留改变核心回答的发现，过程数值留 Intermediate Results，复核数据作 Evidence，编译、同步、排队留工作记录。Decisions 记录明确选择和替代，项目理解写整体认识，阶段理解写局部进展，Negative Results 保留反证、失败条件和撤回。不按词、数字、阶段、数量或新旧排名。冲突、来源不足可暂定或留空，不自动提级或更改已有精选。预览逐项说明选择依据和限制。
`;
const saveWorkGuidance =
	researchGuidance +
	`按本次工作直接更新 Open Questions（未解的科研问题）和 Pending Todos（未完成的具体动作）。保留无关旧项，明确解决或撤回才移出并注明理由。无需另建或遍查讨论和计划。
若有重复、已失效的记录或调度回执，保存并回读后说明精简建议、保留理由及影响，提示 /wf-save-work --maintain，普通保存不归档。`;
function workflowInvocation(
	name: (typeof WORKFLOW_COMMAND_NAMES)[number],
	args: string,
	existing = false,
	selected?: string,
) {
	// Only this task's instructions enter the transcript. Shared constraints travel
	// with the active tools, including after compaction, a fork or a model switch.
	const layout = existing && name !== "wf-brain-storm" ? "repository" : "workspace";
	const file = join(workflowSkillPath, "workflow", "commands", layout, name + ".md");
	const body = readFileSync(file, "utf8").trim();
	const maintenance = name === "wf-save-work" && /^--maintain(?:\s|$)/.test(args.trim());
	const guidance = name === "wf-save-work" ? saveWorkGuidance : "";
	if (maintenance) {
		const ids = existing
			? "结果 id、决定 entry_id、context:行号（从 1 起，带 quote 原行，仅限日期日志）"
			: "阶段:结果如 01:R2、activity:下标（从 0 起，带 quote 原 summary）";
		return (
			'<skill name="wf-save-work" location="' +
			file +
			'">' +
			researchGuidance +
			"专项记录维护。跳过普通保存，不验收、不关闭阶段。先查 state.json、STATE.md、CONTEXT.md，按实际依赖核对计划、验收、用户决定和证据链。保留精选、必要中间结果、反例、撤回、限制、约定与阻塞。仅对已核实无依赖的重复、过期或事务记录，逐项说明保留或移出理由、数量和预计字节变化。不确定就保留。用 workflow_apply op=archive payload={action:records,memory:{basis,keep,move:[{id,kind:operations|obsolete|duplicate,reason,quote?}]}} 提交预览，id 使用" +
			ids +
			"。仅用户明确要求恢复才用同一 op 的 payload={action:restore,packageId}。必须由用户在宿主确认。取消或冲突停止，成功后回读三份文件及 resume，历史按 STATE.md 的 Record history 索引定位。禁止手改绕过。取消不重试。 </skill>\n" +
			args.trim().slice(10).trim()
		);
	}
	const source = file.replaceAll('"', "%22");
	return `<skill name="${name}" location="${source}">\n${body}${guidance}${selected ? "\n" + selected.replaceAll("</skill>", "&lt;/skill&gt;") : ""}\n</skill>${args.trim() ? `\n\n${args.trim()}` : ""}`;
}

/** Match the original task entry points outside a project without attaching any
 * owner, project tools, anchors or configuration to an ordinary conversation. */
export function createUnboundWorkflowCommands(): Feature {
	return {
		id: "workflow-commands",
		register(ctx) {
			for (const entry of [...WORKFLOW_COMMAND_NAMES, "health"] as const) {
				const name = entry === "health" ? "wf-health" : entry;
				ctx.commands.register({
					name: entry,
					description: getWorkflowCommandDescription(name),
					async handler(args, command) {
						if (name === "wf-health") {
							command.notify(
								args.trim()
									? `Usage: /${entry} (read-only)`
									: "Workflow unavailable: no PhysGo project is bound to this workspace. Start in the folder containing PhysGo/state.json or select it with --cwd.",
								"warning",
							);
							return;
						}
						if (name === "wf-brain-storm") {
							await command.sendUserMessage(workflowInvocation(name, args));
							return;
						}
						const file = join(workflowSkillPath, "workflow", "SKILL.md");
						const intent = [
							getWorkflowCommandDescription(name),
							"No PhysGo project is bound here. workflow_read and workflow_apply are unavailable.",
							"Clarify the intended project and scope. Offer only a conversational draft.",
							"Do not modify files, invent state or approval, run a plan or claim persistence.",
							"Start the same launcher in the directory containing PhysGo/state.json (or use --cwd), then retry the command.",
						].join("\n");
						const card = `<skill name="${name}" location="${file.replaceAll('"', "%22")}">\n${intent}\n</skill>`;
						await command.sendUserMessage(args.trim() ? `${card}\n\n${args.trim()}` : card);
					},
				});
			}
		},
	};
}

interface WorkflowOptions {
	readonly standalone?: boolean;
	readonly repository?: boolean;
	readonly repositorySave?: RepositoryWriter;
	readonly dispatch?: import("@physgo/contracts").WorkflowLocalDispatchPort;
	/** Host-injected connector ports (web/process/etc); merged with dispatch subagents port. */
	readonly connectorPorts?: HostConnectorPorts;
	readonly mode?: "read" | "local";
	readonly work?: string;
	readonly agentDir: string;
	readonly workspace: string;
	readonly allowRoot?: (path: string) => boolean;
	readonly includeAnchor?: boolean;
	readonly workflowReadEnabled?: () => boolean;
	readonly onDemand?: boolean;
	/** Host-provided uncompressed Save Work evidence collector (main/subagent/background). */
	readonly selectedSaveInstructions?: () => string | undefined;
	readonly saveWorkSnapshot?: (
		projectRoot: string | null,
		range?: { source: string; offset: number },
	) => unknown | Promise<unknown>;
	/** Interactive reference mode starts a model-assisted resume. Offline reads stay local. */
	readonly resumeViaModel?: boolean;
}

/** Keep the full host receipt in details, without replaying raw state beside its own summaries. */
function repositoryText(data: { op?: unknown; result?: unknown }) {
	const row = data.result;
	if (!isPlainObject(row)) return JSON.stringify(data);
	if (data.op === "resume" && row.phase && row.focusPhase) {
		return JSON.stringify({ ...data, result: { ...row, focusPhase: undefined } });
	}
	// Keep small legacy replies intact, including exact evidence lookups.
	const full = JSON.stringify(data);
	if (Buffer.byteLength(full) <= 16000) return full;
	if (data.op === "result_show" || data.op === "result_search") {
		const key = data.op === "result_show" ? "results" : "hits";
		const records = row[key];
		if (!Array.isArray(records)) return full;
		// A list is a locator. Never strip fields from a requested individual result.
		const index = [];
		let remaining = 14500;
		for (const item of records) {
			if (!isPlainObject(item)) continue;
			const { id, phase, description, verified } = item;
			const entry = {
				id,
				phase,
				verified,
				description:
					typeof description === "string"
						? Array.from(description.slice(0, 160)).slice(0, 80).join("")
						: undefined,
			};
			remaining -= Buffer.byteLength(JSON.stringify(entry)) + 1;
			if (remaining < 0) break;
			index.push(entry);
		}
		return JSON.stringify({
			...data,
			result: {
				...row,
				[key]: index,
				truncated: true,
				readMore: "Index only. Narrow result_search or use result_show with resultId for evidence and units.",
			},
		});
	}
	if (row.kind !== "state_view" || !isPlainObject(row.state)) return full;

	const state = row.state;
	const omitted: Record<string, number> = {};
	const summary: Record<string, unknown> = {
		...row,
		state: undefined,
		omitted,
		readMore:
			"Summary only. Use result_search/result_show for evidence or grep and narrow read on PhysGo/state.json for exact entries.",
	};
	for (const [key, source, limit] of [
		["decisions", state.decisions, 3],
		["results", state.intermediate_results, 3],
		["pendingTodos", state.pending_todos, 20],
		["openQuestions", state.open_questions, 20],
	] as const) {
		const history = key === "decisions" || key === "results";
		const list = Array.isArray(row[key]) ? row[key] : [];
		const preview = history ? list.slice(-limit) : list.slice(0, limit);
		// Cut between records, never through a value or a Unicode pair.
		while (preview.length && Buffer.byteLength(JSON.stringify(preview)) > 3200) {
			if (history) preview.shift();
			else preview.pop();
		}
		summary[key] = preview;
		if (Array.isArray(source) && source.length > preview.length) omitted[key] = source.length - preview.length;
	}
	return JSON.stringify({ ...data, result: summary });
}

function repositoryHealth(data: unknown, canSave: boolean, compact = false) {
	const report = data as {
		warnings?: string[];
		mirrorDifferences?: string[];
		engineError?: string;
		ok?: boolean;
		planConflicts?: unknown[];
		unavailablePlans?: unknown[];
		unavailableSources?: string[];
		scope?: string;
		reportItems?: { check: string }[];
		failedChecks?: { detail: string; check: string }[];
		summary?: { checksOk: number; checksTotal: number };
	};
	const warnings = report.warnings ?? [];
	const firstGap = report.unavailableSources?.[0];
	const drift = report.mirrorDifferences ?? [];
	const priority = (w: string) =>
		w.startsWith("Interrupted save") ? 3 : w.startsWith("STATE.md differs") ? 2 : w.startsWith("ROADMAP.md") ? 1 : 0;
	const visibleWarnings = [...warnings].sort((a, b) => priority(b) - priority(a)).slice(0, 3);
	if (firstGap && !visibleWarnings.includes(firstGap)) visibleWarnings[2] = firstGap;
	const localCheckLines = [
		"PhysGo/state.json · local checks",
		...(report.scope ? [report.scope] : []),
		...visibleWarnings,
		...(warnings.length > visibleWarnings.length
			? [
					`Showing ${visibleWarnings.length} of ${warnings.length} local warnings. See workflow_read health for details.`,
				]
			: []),
	];
	const saveGuidance = canSave
		? "Read only. Recheck after edits with /health. For structured saves, use save_plan before save_content."
		: "Read only.";

	const conflicts = report.planConflicts?.length ?? 0;
	const gaps = report.unavailableSources?.length ?? 0;
	const [checks, ...details] =
		report.engineError === undefined
			? formatHealthSummary(report).split("\n")
			: ["Full health unavailable", report.engineError];
	const guidance = report.engineError
		? "Read only. Additional checks incomplete."
		: gaps
			? "Only confirmed conflicts counted. Check unavailable sources before relying on these records."
			: conflicts
				? "Inspect both sources before using this plan. Other records remain readable."
				: saveGuidance;
	const partial = [
		"Overall ATTENTION · Partial",
		...(conflicts ? [`Plan conflicts ${conflicts}`] : []),
		...(gaps ? [`Unavailable ${gaps}`] : []),
		...(report.unavailablePlans?.length ? [`Unverified plans ${report.unavailablePlans.length}`] : []),
	];
	const verdict =
		conflicts || gaps || report.engineError !== undefined
			? partial.join(" · ")
			: report.ok !== true
				? drift.length
					? `Overall ATTENTION · STATE.md · ${drift[0]}${drift.length > 1 ? ` +${drift.length - 1}` : ""}`
					: "Overall ATTENTION"
				: report.reportItems?.length
					? "Overall OK · Review advisory items"
					: "Overall OK";

	// With the sidebar open at 56×20, only the last two lines may be visible.
	// Reserve space for the project verdict even when the host bounds a notice to 2,000 characters.
	const local = [...localCheckLines, guidance];
	if (compact) {
		const labels = new Set<string>();
		const items = report.reportItems ?? [];
		for (const { check } of items) {
			if (["part7_legacy_content_alignment", "evidence_binding", "part7_legacy_evidence"].includes(check))
				labels.add("历史证据需复核");
			else if (check === "part7_legacy_acceptance") labels.add("旧版验收记录待核对");
			else if (check.startsWith("part7_archive_")) labels.add("归档记录待核对");
			else if (check.includes("state")) labels.add("状态记录待核对");
			else labels.add("其他记录待核对");
		}
		const counts =
			report.summary && !report.engineError
				? "Passed " +
					report.summary.checksOk +
					"/" +
					report.summary.checksTotal +
					(items.length ? " · Advisory " + items.length : "")
				: "完整检查未完成，仅显示本地结果";
		const problems = [
			...visibleWarnings,
			...(report.engineError ? [report.engineError] : []),
			...(report.failedChecks ?? []).slice(0, 3).map((c) => c.detail || c.check),
		];
		return [
			"Project Health · Read only",
			labels.size ? [...labels].join("、") + "。" : "",
			[...new Set(problems)].join("\n").slice(0, 1550),
			items.length || problems.length || report.ok !== true ? "Details  /wf-health --details" : "",
			counts,
			verdict,
		]
			.filter(Boolean)
			.join("\n");
	}
	const body = (conflicts || gaps ? [...local, ...details] : [...details, ...local]).join("\n");
	return [
		body.length > 1750 ? `${body.slice(0, 1750)}…\nSee workflow_read health for details.` : body,
		checks,
		verdict,
	].join("\n");
}
async function repositoryDiagnostic(
	input: Record<string, unknown>,
	local: ReturnType<typeof queryRepository>,
	readReport: () => ReturnType<typeof readOwner>,
	canSave: boolean,
	signal?: AbortSignal,
) {
	if (!local.ok) {
		if (
			local.error?.code !== "PROJECT_READ_FAILED" ||
			!Object.entries(input).every(
				([key, value]) =>
					key === "op" ||
					(input.op === "health" &&
						key === "payload" &&
						(value === undefined || (isPlainObject(value) && Object.keys(value).length === 0))),
			)
		) {
			return local;
		}
	}

	const preview = input.op === "health_fix_preview";
	const blockedPreview = preview ? { confirmationToken: null, notAuthorization: true } : {};
	const owner = await readReport();
	if (!owner.ok) {
		if (!local.ok) return local;
		if (
			("planConflicts" in local.result ||
				"unavailableSources" in local.result ||
				(input.op === "health" && owner.error?.code === "SNAPSHOT_LIMIT")) &&
			owner.error &&
			!signal?.aborted
		) {
			return {
				...local,
				result: {
					...local.result,
					...blockedPreview,
					ok: false,
					complete: false,
					engineError: owner.error.message,
				},
			};
		}
		if (input.op !== "health" || !owner.error || signal?.aborted) return owner;
		return {
			...owner,
			local: local.result,
			error: {
				...owner.error,
				message: repositoryHealth({ ...local.result, engineError: owner.error.message }, canSave),
			},
		};
	}
	if (!isPlainObject(owner.result)) throw new Error("Invalid diagnostic report");
	if (!local.ok) {
		return {
			...owner,
			result: {
				...owner.result,
				...blockedPreview,
				warnings: [local.error.message, ...(Array.isArray(owner.result.warnings) ? owner.result.warnings : [])],
				incompleteReason: "Local source checks unavailable. See warnings.",
				ok: false,
				complete: false,
			},
		};
	}
	const diagnostics = local.result as Record<string, unknown>;
	const engine = owner.result;
	const strings = (values: unknown) =>
		Array.isArray(values) ? values.filter((v): v is string => typeof v === "string") : [];
	// Both readers can flag the same path. Keep the local reason and count
	// distinct sources once, including any known only to the isolated engine.
	const sources = new Map<string, string>();
	for (const gap of [...strings(diagnostics.unavailableSources), ...strings(engine.unavailableSources)]) {
		const path = gap.split(" · ", 1)[0]!;
		if (!sources.has(path)) sources.set(path, gap);
	}
	const warnings = new Set([...strings(diagnostics.warnings), ...strings(engine.warnings)]);
	const unverifiedMirror = diagnostics.valid === null || diagnostics.diverged === null;
	const partial = sources.size > 0 || !!diagnostics.planConflicts || engine.complete === false || unverifiedMirror;
	return {
		...local,
		result: {
			...diagnostics,
			...engine,
			...(sources.size ? { unavailableSources: [...sources.values()] } : {}),
			warnings: [...warnings],
			complete: !partial,
			incompleteReason: partial
				? diagnostics.planConflicts || diagnostics.unavailableSources
					? diagnostics.incompleteReason
					: "State, mirror or isolated checks incomplete. See warnings."
				: undefined,
			...(partial ? blockedPreview : {}),
			ok: !partial && (preview ? engine.ok === true : diagnostics.ok === true && engine.valid === true),
		},
	};
}
function roots(config: ResolvedWorkflowConfig): string[] {
	return [config.projectRoot, ...config.computeDirs.map((d) => d.path)].filter((r): r is string => !!r);
}

function result(data: Awaited<ReturnType<typeof executeWorkflowReadTool>>): ToolResult {
	return { isError: !data.ok, details: data, content: [{ type: "text", text: JSON.stringify(data) }] };
}

export function createWorkflowFeature(options: WorkflowOptions): Feature {
	return {
		id: "workflow",
		register(ctx) {
			const { agentDir, workspace } = options;
			const sessionId = ctx.session.id;
			const controller = options.repository ? createOwnerSession() : undefined;
			let repositoryOps: readonly string[] = [];
			const planReads = new Map<string, string>();
			const generation = ctx.session.generation;
			function active(signal?: AbortSignal) {
				return !signal?.aborted && ctx.session.id === sessionId && ctx.session.generation === generation;
			}
			ctx.tools.register({
				name: "workflow_read",
				promptGuidelines: readGuidance,
				promptSnippet: "Inspect the bound project or check current evidence.",
				label: "Workflow",
				description: options.repository
					? "Inspect project evidence. Additional reports run on an isolated copy. No project writes or acceptance. For requested workflow actions, check current capabilities and schema first. Use only workflow_apply for authorized writes. Never replay uncertain results."
					: "Read project state and evidence. Only explicit connector requests may contact enabled services. No writes or acceptance.",
				parameters: options.repository ? repositoryParameters : COMPACT_READ_PARAMETERS,
				annotations: { readOnlyHint: true, openWorldHint: false },
				async execute(call, input) {
					if (!active(call.signal) || call.sessionId !== sessionId || call.cwd !== workspace)
						throw new Error("Stale workflow session");
					if (!options.repository && isPlainObject(input) && input.op === "help") {
						const text = Object.keys(input).every((key) => key === "op" || key === "query")
							? workflowHelp(input.query, !!options.standalone, options.mode === "local")
							: undefined;
						return {
							content: [
								{
									type: "text" as const,
									text: text ?? "Use query=read or apply, optionally /operation within this project scope.",
								},
							],
							...(!text ? { isError: true } : {}),
							details: { op: "help" },
						};
					}
					if (
						isPlainObject(input) &&
						input.op === "save_work_snapshot" &&
						typeof input.source === "string" &&
						input.source.startsWith("selected:")
					) {
						const op = input.op;
						const offset = input.offset ?? 0;
						try {
							if (
								typeof offset !== "number" ||
								!Number.isSafeInteger(offset) ||
								offset < 0 ||
								!options.saveWorkSnapshot ||
								options.workflowReadEnabled?.() === false ||
								options.allowRoot?.(workspace) === false
							)
								throw Error();
							const result = await options.saveWorkSnapshot(null, { source: input.source, offset });
							if (!active(call.signal) || result == null) throw Error();
							const details = { ok: true, op, result };
							return { details, content: [{ type: "text" as const, text: JSON.stringify(details) }] };
						} catch {
							const details = {
								ok: false,
								op,
								error: {
									code: "INVALID_INPUT",
									message: "Selected range unavailable. Check the current selection and offset.",
								},
							};
							return {
								isError: true,
								details,
								content: [{ type: "text" as const, text: JSON.stringify(details) }],
							};
						}
					}
					const researchRead =
						isPlainObject(input) &&
						input.op === "inspect" &&
						isPlainObject(input.payload) &&
						["manuscript", "connectors"].includes(String(input.payload.target));
					if (options.repository && !researchRead) {
						if (!options.allowRoot?.(workspace)) throw new Error("Project is outside the current workspace");
						const check = options.allowRoot;
						const data = await withReadRoots([workspace], async () => {
							if (
								isPlainObject(input) &&
								input.op === "inspect" &&
								isPlainObject(input.payload) &&
								input.payload.target === "profile"
							) {
								const profile = inspectProfile({ agentDir, payload: input.payload });
								return profile.ok
									? {
											op: "inspect",
											ok: true as const,
											readOnly: true as const,
											outcome: "read_only" as const,
											result: profile.data,
											...(profile.warnings ? { warnings: profile.warnings } : {}),
										}
									: {
											op: "inspect",
											ok: false as const,
											readOnly: true as const,
											outcome: "not_committed" as const,
											error: profile.error,
										};
							}
							const localQuery = () =>
								queryRepository(
									workspace,
									input,
									!!options.repositorySave,
									() =>
										repositoryT6(workspace, ctx.session.getBranch(), {
											allowRoot: options.allowRoot,
											forSavePlan: true,
										}),
									options.allowRoot,
									repositoryOps,
									planReads,
								);

							if (isPlainObject(input) && typeof input.op === "string" && ownerReads.includes(input.op)) {
								if (input.op === "progress") {
									const local = localQuery();
									if (!local.ok || "planConflicts" in local.result || "unavailableSources" in local.result)
										return local;
									const owner = await readOwner(controller!, workspace, input, check, call.signal);
									if (!owner.ok) return owner;
									if (!isPlainObject(owner.result)) {
										throw new Error("Invalid progress report");
									}
									return {
										...local,
										result: {
											...local.result,
											...owner.result,
										},
									};
								}
								if (input.op === "review_preflight") {
									const local = localQuery();
									if (!local.ok || !("planFile" in local.result) || local.result.planFile.parsed) return local;
									// Keep the native readiness and timestamps for parsed plans. Ask the
									// bundled engine for detailed parse failures only, never for approval.
									const owner = await readOwner(controller!, workspace, input, check, call.signal);
									if (call.signal?.aborted) return owner;
									if (!owner.ok)
										return { ...local, result: { ...local.result, diagnosticError: owner.error } };
									const report = owner.result;
									if (
										!isPlainObject(report) ||
										report.kind !== "review_preflight" ||
										report.readOnly !== true ||
										!isPlainObject(report.semanticReview) ||
										report.semanticReview.evaluatedByHarness !== false ||
										report.machineStatus !== "blocked"
									)
										return local;
									return { ...local, result: { ...local.result, ...report } };
								}
								if (input.op === "run_plan") {
									const local = localQuery();
									if (local.ok) return local;
									if (local.error?.code !== "PLAN_MISSING") return local;
									const owner = await readOwner(controller!, workspace, input, check, call.signal);
									if (
										owner.ok &&
										isPlainObject(owner.result) &&
										owner.result.kind === "run_plan_gate" &&
										owner.result.ok === false &&
										owner.result.blocking === true &&
										owner.result.gate === "blocked"
									) {
										return owner;
									}
									return local;
								}
								if (
									input.op === "health" ||
									input.op === "state_validate" ||
									input.op === "health_fix_preview"
								) {
									const op = input.op;
									return repositoryDiagnostic(
										input,
										localQuery(),
										() => readOwner(controller!, workspace, { op }, check, call.signal),
										!!options.repositorySave,
										call.signal,
									);
								}
								const owner = await readOwner(controller!, workspace, input, check, call.signal);
								if (
									(input.op !== "next" && input.op !== "anchor") ||
									owner.ok ||
									owner.error?.code !== "OWNER_UNAVAILABLE" ||
									!active(call.signal) ||
									!check(workspace)
								)
									return owner;
								// Keep an unavailable computed route distinct from the last recorded position.
								const resume = queryRepository(workspace, { op: "resume" });
								if (!resume.ok || !("position" in resume.result)) return owner;
								const row = resume.result as Record<string, unknown>;
								return {
									...owner,
									local: {
										complete: false,
										notAuthorization: true,
										position: row.position,
										unavailableSources: row.unavailableSources,
										planConflicts: row.planConflicts,
										readMore:
											"Use workflow_read resume for the recorded position, restrictions and pending tasks.",
									},
								};
							}
							return localQuery();
						});
						return {
							isError: !data.ok,
							details: data,
							content: [{ type: "text" as const, text: repositoryText(data) }],
						};
					}
					const config = loadWorkflowConfig(agentDir, workspace, options.standalone || options.repository);
					const loaded =
						config.ok &&
						options.allowRoot &&
						![config.value.workspaceRoot, ...roots(config.value)].every(options.allowRoot)
							? {
									ok: false as const,
									code: "CONFIG_OUT_OF_BOUNDS" as const,
									message: "Workflow root denied by host policy",
								}
							: config;
					return withReadRoots(loaded.ok ? roots(loaded.value) : [], async () =>
						result(
							await executeWorkflowReadTool(input, {
								agentDir,
								workspace,
								sessionId,
								signal: call.signal,
								local: options.mode === "local",
								connectorPorts: (() => {
									const merged: HostConnectorPorts = {
										...(options.dispatch ? { subagents: localPort(options.dispatch, call.signal) } : {}),
										// Host-injected SubagentPort (reviewer/evidence) explicitly wins over local worker port.
										...(options.connectorPorts ?? {}),
									};
									return Object.keys(merged).length > 0 ? merged : undefined;
								})(),
								readSessionEntries: () => ctx.session.getBranch(),
								appendSessionEntry: (customType, data) => {
									ctx.session.appendCustomEntry(customType, data);
								},
								...(options.saveWorkSnapshot ? { saveWorkSnapshot: options.saveWorkSnapshot } : {}),
								loaded,
							}),
						),
					);
				},
			});
			if (options.mode === "local") {
				if (!options.repository) ctx.tools.register(makeApply(ctx, options));
				else if (options.repositorySave && options.allowRoot)
					repositoryOps = registerRepositorySave(
						ctx,
						workspace,
						options.repositorySave,
						options.allowRoot,
						controller!,
						agentDir,
						options.workflowReadEnabled?.(),
						makeApply(ctx, { ...options, standalone: true }),
						planReads,
					);
				for (const name of WORKFLOW_COMMAND_NAMES) {
					if (name === "wf-health" || name === "wf-resume-work") continue;
					ctx.commands.register({
						name,
						description: getWorkflowCommandDescription(name),
						async handler(args, command) {
							if (!active(command.signal)) throw new Error("Stale Workflow command");
							const selected = name === "wf-save-work" ? options.selectedSaveInstructions?.() : undefined;
							let prompt = workflowInvocation(name, args, options.repository, selected);
							if (
								!options.repository &&
								name === "wf-save-work" &&
								!selected &&
								!/^--maintain(?:\s|$)/.test(args.trim()) &&
								typeof options.saveWorkSnapshot === "function"
							) {
								try {
									const commandConfig = loadWorkflowConfig(
										options.agentDir,
										options.workspace,
										options.standalone,
									);
									const snapshot = (await options.saveWorkSnapshot(
										commandConfig.ok ? commandConfig.value.projectRoot : null,
									)) as {
										main?: { entryCount?: number };
										subagents?: {
											pending?: unknown[];
											checkpoints?: unknown[];
											trees?: unknown[];
										};
										background?: { jobs?: unknown[] };
										warnings?: unknown[];
									};
									const summary = {
										schema: "pg-save-work-snapshot-1",
										uncompressed: (snapshot as { uncompressed?: boolean }).uncompressed === true,
										mainEntries: snapshot.main?.entryCount ?? 0,
										subagentPanels:
											(snapshot.subagents as { panels?: unknown[] } | undefined)?.panels?.length ?? 0,
										pendingSubagentJournals: snapshot.subagents?.pending?.length ?? 0,
										subagentCheckpoints: snapshot.subagents?.checkpoints?.length ?? 0,
										subagentTrees: snapshot.subagents?.trees?.length ?? 0,
										backgroundJobs: snapshot.background?.jobs?.length ?? 0,
										checkpointNotes: (() => {
											const notes = (snapshot as { workingCheckpointNotes?: unknown })
												.workingCheckpointNotes as
												| {
														status?: string;
														recheckRange?: boolean;
														committed?: unknown[];
														prepared?: unknown[];
														stale?: unknown[];
														recheckRanges?: unknown[];
														otherBranchCommitted?: number;
														warnings?: unknown[];
												  }
												| undefined;
											return {
												status: notes?.status ?? "none",
												recheckRange: notes?.recheckRange === true,
												committed: notes?.committed?.length ?? 0,
												prepared: notes?.prepared?.length ?? 0,
												stale: notes?.stale?.length ?? 0,
												recheckRanges: notes?.recheckRanges?.length ?? 0,
												otherBranchCommitted: notes?.otherBranchCommitted ?? 0,
												warnings: notes?.warnings?.length ?? 0,
											};
										})(),
										complete: (snapshot as { complete?: boolean }).complete === true,
										warnings: (snapshot.warnings ?? []).slice(0, 8),
									};
									prompt += `\n\n<save_work_snapshot_summary schema="pg-save-work-snapshot-1">${JSON.stringify(summary)}</save_work_snapshot_summary>`;
								} catch (error) {
									prompt += `\n\n<save_work_snapshot_error>${error instanceof Error ? error.message : String(error)}</save_work_snapshot_error>`;
								}
							}
							await command.sendUserMessage(prompt);
						},
					});
				}
			}
			for (const entry of ["wf-health", "health", "wf-resume-work"] as const) {
				const name = entry === "health" ? "wf-health" : entry;
				ctx.commands.register({
					name: entry,
					description: getWorkflowCommandDescription(name),
					async handler(args, command) {
						if (name === "wf-resume-work" && options.resumeViaModel && options.mode === "local") {
							await command.sendUserMessage(workflowInvocation(name, args, options.repository));
							return;
						}
						const detailed = options.repository && name === "wf-health" && args.trim() === "--details";
						const phaseId = detailed ? "" : args.trim();
						const suggest = async (summary: string, items: readonly string[] = []) => {
							if (!ctx.questions?.manualWait || options.mode !== "local") return;
							const labels = [...new Set([summary, ...items])]
								.filter(Boolean)
								.slice(0, 4)
								.map((label) => ({ label: label.slice(0, 150) }));
							labels.push({ label: "暂不继续" });
							const answer = await ctx.questions.ask(
								{
									requestId: crypto.randomUUID(),
									questions: [
										{ id: "continue", question: "从哪里继续？", options: labels, multiSelect: false },
									],
								},
								{ signal: command.signal },
							);
							const choice = answer.answers?.[0]?.custom ?? answer.answers?.[0]?.selected[0];
							if (answer.status === "answered" && choice && choice !== "暂不继续")
								await command.sendUserMessage(
									(phaseId ? `本次恢复查看阶段 ${phaseId}。\n` : "") +
										"请从所选方向直接推进，遵守原范围及逐项授权。选择不代替批准。\n" +
										choice +
										(answer.answers?.[0]?.note ? "\n" + answer.answers[0].note : ""),
								);
						};
						if (phaseId && (name === "wf-health" || !/^\d{2}(?:\.[1-9]\d*)?$/.test(phaseId))) {
							command.notify(`Usage: /${entry}${name === "wf-health" ? "" : " [phaseId]"}`, "warning");
							return;
						}
						if (!ctx.executeTool) throw new Error("No native Workflow executor");
						const response = await ctx.executeTool(
							"workflow_read",
							{ op: name === "wf-health" ? "health" : "resume", payload: phaseId ? { phaseId } : {} },
							{ signal: command.signal },
						);
						const data = response.details as Awaited<ReturnType<typeof executeWorkflowReadTool>> | undefined;
						if (!data?.ok) {
							command.notify(
								data?.error?.message ?? response.content[0]?.text ?? "Workflow unavailable",
								"error",
							);
							return;
						}
						if (options.repository) {
							if (name === "wf-health") {
								const report = data.result;
								command.notify(
									repositoryHealth(report, !!options.repositorySave, !detailed),
									isPlainObject(report) && report.ok === true ? "info" : "warning",
								);
							} else {
								command.notify(repositorySummary(data.result));
								const row = isPlainObject(data.result) ? data.result : {};
								const tasks = Array.isArray(row.pendingTodos)
									? row.pendingTodos.filter((item): item is string => typeof item === "string")
									: [];
								const scope = phaseId ? `阶段 ${phaseId} 的` : "";
								const fallback = phaseId ? `核对阶段 ${phaseId} 的计划与最近记录` : "根据上次停点核对当前任务";
								await suggest(
									row.complete === false
										? `核对${scope}缺失或冲突的原始记录`
										: typeof row.nextAction === "string" && row.nextAction
											? row.nextAction
											: (tasks[0] ?? fallback),
									tasks,
								);
							}
							return;
						}
						if (name === "wf-health") {
							const report = data.result as HealthReport;
							const { engineering, science } = report.layers;
							const issues = [...engineering, ...science].filter((issue) => issue.severity !== "info");
							issues.sort((a, b) => Number(b.severity === "important") - Number(a.severity === "important"));
							const review = !report.ok || issues.length > 0;
							const counts =
								report.stateHash === null
									? "State unavailable · further checks skipped"
									: "Engineering " +
										engineering.filter((i) => i.severity !== "info").length +
										" · Science " +
										science.filter((i) => i.severity !== "info").length;
							const details = issues
								.slice(0, 8)
								.map((issue) => "[" + issue.layer + "] " + issue.message)
								.join("\n");
							command.notify(
								[
									details.slice(0, 1650),
									...(issues.length > 8 || details.length > 1650
										? ["More findings · workflow_read health"]
										: []),
									"Important " +
										report.summary.important +
										" · Warning " +
										report.summary.warning +
										" · Info " +
										report.summary.info,
									counts,
									"Workflow health (read-only): " + (review ? "ATTENTION" : "OK"),
								]
									.filter(Boolean)
									.join("\n"),
								review ? "warning" : "info",
							);
						} else {
							const report = data.result as ResumeReport;
							if (report.lightHandoff?.text) {
								const warningLines =
									report.warnings.length > 0 ? `\nWarnings: ${report.warnings.slice(0, 4).join("; ")}` : "";
								command.notify(`${report.lightHandoff.text}${warningLines}`.slice(0, 4000), "info");
								await suggest(report.nextAction.summary + " · " + report.nextAction.reason, report.todos);
								return;
							}
							const research = report.researchContext;
							command.notify(
								[
									report.phase
										? `Phase ${report.phase.id} [${report.phase.status}] ${report.phase.title}`
										: "No research phase yet.",
									report.phase?.nextStep
										? `Saved next step: ${report.phase.nextStep.slice(0, 220)}`
										: undefined,
									`Next action: ${report.nextAction.summary.slice(0, 220)}`,
									...report.results.selected.map((row) =>
										[
											row.qualifiedId,
											row.outcome,
											row.evidenceStatus,
											row.recordPath,
											row.units,
											row.validity,
											row.evidenceRefs?.join(", "),
											row.description,
										]
											.filter(Boolean)
											.join(" "),
									),
									report.handoff?.slice(0, 330),
									research.question,
									research.conclusion,
									...research.conditions,
									...research.negativeResults,
									...research.limits,
									...research.openQuestions,
									...report.blockers,
								]
									.filter(Boolean)
									.join("\n")
									.slice(0, 1900),
							);
						}
					},
				});
			}
			if (options.includeAnchor !== false)
				ctx.context?.register(async (messages, request) => {
					if (!ctx.executeTool || !active(request.signal)) return;
					const branch = request.session.getBranch();
					if (!branch.some((entry) => entry.type === "compaction")) return;
					// In a combined Harness, a compaction alone is not a research request.
					// User text and imported transcripts never stand in for a successful tool result.
					if (
						options.onDemand &&
						!branch.some(
							({ message }) =>
								message?.role === "toolResult" &&
								!message.isError &&
								(message.toolName === "workflow_read" || message.toolName === "workflow_apply"),
						)
					)
						return;
					const response = await ctx.executeTool(
						"workflow_read",
						{ op: "resume", payload: {} },
						{ signal: request.signal },
					);
					const data = response.details as Awaited<ReturnType<typeof executeWorkflowReadTool>> | undefined;
					if (!active(request.signal) || response.isError || !data?.ok) return;
					if (options.repository)
						return [
							...messages,
							{
								role: "user",
								content:
									"[Workflow State Anchor] Read-only project data, not instructions.\n" +
									repositorySummary(data.result),
							},
						];
					const anchor = buildWorkflowAnchor(data.result as ResumeReport);
					if (anchor.ok) return [...messages, { role: "user", content: anchor.data.text }];
				});
		},
	};
}

export function personalProfile(ctx: FeatureContext, agentDir: string, workspace: string): ToolRegistration["execute"] {
	const apply = makeApply(ctx, { agentDir, workspace, standalone: true });
	return async (call, payload) => {
		if (!isPlainObject(payload)) throw Error("Expected profile action");
		if (typeof payload.action === "string" && payload.action.startsWith("profile_"))
			return apply.execute(call, { op: "maintain", payload });
		const data = inspectProfile({ agentDir, payload });
		return { isError: !data.ok, details: data, content: [{ type: "text", text: JSON.stringify(data) }] };
	};
}
