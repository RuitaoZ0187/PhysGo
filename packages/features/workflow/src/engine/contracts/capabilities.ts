// Frozen Lean Full-Capability v2 capability-group registry (Wave 0, 2026-12-27).
//
// 38 legacy skills + 11 thin physgo-* guidance skills are consolidated into
// exactly 9 capability groups. Old names remain aliases only; the guidance
// skills in skills/<group>/SKILL.md are the active
// playbooks. Every group supports mid-process entry: read current state first,
// then route to an independently callable sub-action without replaying the
// whole pipeline.
//
// Pure data/types only: no filesystem/Pi/process/network imports.

export const CAPABILITY_REGISTRY_VERSION = "full-capabilities-1" as const;

export const CAPABILITY_GROUP_IDS = [
	"workflow",
	"project-state",
	"review",
	"literature",
	"derivation",
	"computation",
	"manuscript",
	"run-plan",
	"connectors",
] as const;

export type CapabilityGroupId = (typeof CAPABILITY_GROUP_IDS)[number];

export interface CapabilitySubAction {
	readonly id: string;
	readonly summary: string;
	readonly product: readonly string[];
	readonly intents: readonly string[];
}

export interface CapabilityGroup {
	readonly id: CapabilityGroupId;
	readonly skill: CapabilityGroupId;
	readonly title: string;
	readonly subActions: readonly CapabilitySubAction[];
	readonly legacyAliases: readonly string[];
	readonly midProcess: readonly string[];
}

export const CAPABILITY_GROUPS: readonly CapabilityGroup[] = [
	{
		id: "workflow",
		skill: "workflow",
		title: "科研工作流核心（项目/phase/计划/保存/恢复/健康/归档/讨论/头脑风暴/帮助）",
		subActions: [
			{
				id: "session",
				summary: "resume/save/discuss/brainstorm/health/help for the current research session",
				product: [
					"workflow_read resume|health|inspect|resolve_record|formal_discussions|formal_plans|save_work_records|save_work_snapshot",
					"workflow_apply plan|advance|save|record|discuss|archive",
					"/wf-resume-work",
					"/wf-save-work",
					"/wf-discuss",
					"/wf-brain-storm",
					"/wf-health",
				],
				intents: [
					"恢复工作",
					"继续上次",
					"resume",
					"保存进度",
					"save progress",
					"讨论",
					"discuss",
					"头脑风暴",
					"brainstorm",
					"健康检查",
					"health check",
					"help",
					"帮助",
				],
			},
			{
				id: "phase-plan",
				summary: "phase lifecycle, PLAN draft/approve, roadmap/context maintenance",
				product: ["workflow_apply plan|advance", "/wf-plan", "workflow_read inspect target=phase|plan"],
				intents: [
					"新阶段",
					"新增 phase",
					"phase plan",
					"起草计划",
					"草稿计划",
					"批准计划",
					"approved plan",
					"reopen phase",
					"block phase",
					"reset phase",
				],
			},
			{
				id: "close-archive",
				summary: "advisory review, close acceptance high gate and archive/restore",
				product: ["workflow_read review", "workflow_apply record|close|archive"],
				intents: ["关闭阶段", "close phase", "acceptance", "验收", "归档", "archive", "restore", "恢复归档"],
			},
		],
		legacyAliases: [
			"phase-add",
			"brainstorm",
			"phase-plan",
			"resume-work",
			"save-work",
			"phase-inspect",
			"next-action",
			"health-check",
			"command-help",
			"physgo-phase",
			"engine-update",
		],
		midProcess: [
			"existing PLAN or phase: inspect phase/plan first, continue draft/approve/advance instead of re-initializing",
			"existing handoff/CONTEXT: resume read-only first; save only after explicit confirmation",
			"existing closed/archived phase: inspect close/archive status before reopen/restore",
		],
	},
	{
		id: "project-state",
		skill: "project-state",
		title: "项目状态治理（初始化/忽略/约定/契约/缺陷/提醒/phase 回收/修复）",
		subActions: [
			{
				id: "init-ignore",
				summary: "init project, managed .gitignore block preserving user lines, new-project checks",
				product: ["workflow_apply init", "workflow_apply maintain action=manage_ignore"],
				intents: ["新建项目", "new project", "初始化", "init project", "gitignore", "忽略文件", "ignore"],
			},
			{
				id: "phase-maintenance",
				summary: "recoverable phase remove/restore/mark_stale and derived state view/repair",
				product: [
					"workflow_apply maintain action=phase_remove|phase_restore|phase_mark_stale|state_repair|state_derive",
				],
				intents: [
					"移除 phase",
					"phase remove",
					"恢复 phase",
					"restore phase",
					"标记 stale",
					"mark stale",
					"修复状态",
					"repair state",
				],
			},
			{
				id: "governance",
				summary: "conventions, project contract, deficiency ledger and human reminders",
				product: [
					"workflow_apply maintain action=set_conventions|set_contract|record_deficiency|reminder_create|reminder_ack|reminder_resolve",
					"workflow_read inspect target=conventions|deficiencies|reminders",
				],
				intents: [
					"约定",
					"convention",
					"项目契约",
					"project contract",
					"缺陷记录",
					"deficiency",
					"提醒",
					"reminder",
				],
			},
		],
		legacyAliases: [
			"deficiency-record",
			"project-init",
			"phase-reset",
			"state-reconcile",
			"physgo-new-project",
			"physgo-docs",
		],
		midProcess: [
			"existing project: inspect state/health before maintaining ignore/conventions/contract",
			"existing DEFICIENCIES/conventions/contract files: read and append/update without recreating",
			"existing reminders: acknowledge/resolve by id; never auto-resolve human reminders",
		],
	},
	{
		id: "review",
		skill: "review",
		title: "独立复核与验证（机器复核/语义 content-review/verify-work/deep-review/peer/handoff）",
		subActions: [
			{
				id: "verify",
				summary: "verify-work against explicit criteria/evidence with per-criterion verdicts",
				product: ["workflow_apply review action=verify|content", "workflow_read review"],
				intents: [
					"验证工作",
					"verify work",
					"核对完成标准",
					"content review",
					"内容审查",
					"找反例",
					"counterexample",
				],
			},
			{
				id: "deep-peer",
				summary:
					"deep-review survey/single reports and advisory peer-review referee/panel (single|three|five seats, 3/5 seat presets, assignments/quorum, optional onlineChecks via host web port: verified with evidenceRefs or uncovered offline/disabled/failed/unsafe, advisory acceptance:false, never dispatches peers)",
				product: ["workflow_apply review action=deep_review|peer"],
				intents: ["深度审查", "deep review", "同行评审", "peer review", "referee", "审稿包", "review packet"],
			},
			{
				id: "handoff",
				summary: "structured literature/review handoff report without acceptance",
				product: ["workflow_apply review action=handoff"],
				intents: ["交接", "handoff", "审稿交接"],
			},
		],
		legacyAliases: ["content-review", "verify-work", "deep-review", "peer-review", "physgo-review"],
		midProcess: [
			"existing REVIEW.json or review report: run workflow_read review for binding/staleness before recording a new review",
			"existing phase/work evidence: verify directly without re-running plan or computation",
			"existing findings: append/adjust uncovered items and issue a fresh advisory report; acceptance still requires close",
		],
	},
	{
		id: "literature",
		skill: "literature",
		title: "文献调研与参考库（search/watch/survey/reference/claim-source/citation-audit）",
		subActions: [
			{
				id: "discover",
				summary: "literature search and one-shot watch via disabled-by-default web connector",
				product: ["workflow_apply literature action=search|watch"],
				intents: [
					"检索文献",
					"找文献",
					"search literature",
					"arxiv",
					"latest papers",
					"文献巡检",
					"literature watch",
				],
			},
			{
				id: "ingest",
				summary: "reference library batch import (idempotent/conflict report), lookup, library rebuild",
				product: [
					"workflow_apply literature action=reference_import",
					"workflow_apply record type=reference",
					"workflow_read inspect target=references",
				],
				intents: [
					"文献入库",
					"reference import",
					"加参考文献",
					"add reference",
					"bib",
					"参考库",
					"reference library",
				],
			},
			{
				id: "verify",
				summary: "claim-source four-state verification, report aggregation and citation audit",
				product: [
					"workflow_apply record type=claim-source",
					"workflow_apply literature action=claim_report|citation_audit",
					"workflow_read audit kind=citation|claim-source",
				],
				intents: ["核验引用", "claim source", "引用审计", "citation audit", "查 bib", "locator"],
			},
			{
				id: "synthesize",
				summary: "survey candidate writing from existing references/claims",
				product: ["workflow_apply literature action=survey"],
				intents: ["写综述", "survey", "literature review draft", "整理文献报告"],
			},
		],
		legacyAliases: [
			"citation-audit",
			"literature-watch",
			"literature-search",
			"survey-write",
			"reference-import",
			"reference-library",
			"claim-source-verify",
			"physgo-literature",
		],
		midProcess: [
			"existing references/ref.bib without claim-source: verify claims directly",
			"existing claim-source records without survey: aggregate report or write survey without re-importing",
			"existing survey candidate: review/update candidate instead of recreating; live search unavailable offline fails closed",
		],
	},
	{
		id: "derivation",
		skill: "derivation",
		title: "理论推导（PHYSICS-BRIEF/checkpoint/blind-audit-proof 复核）",
		subActions: [
			{
				id: "plan",
				summary: "structured PHYSICS-BRIEF validation with explicit user approval marker",
				product: ["workflow_apply derivation action=brief", "workflow_apply plan"],
				intents: ["推导计划", "derivation plan", "physics brief", "PHYSICS-BRIEF"],
			},
			{
				id: "execute",
				summary: "latest-only DERIVATION-CHECKPOINT with plan/base hashes and tamper checks",
				product: ["workflow_apply derivation action=checkpoint", "workflow_read inspect target=derivation"],
				intents: ["推导检查点", "derivation checkpoint", "分步推导", "step derivation"],
			},
			{
				id: "review",
				summary: "blind/audit/proof derivation review; proof pass requires explicit user marker",
				product: ["workflow_apply derivation action=review|proof", "workflow_read inspect target=derivation"],
				intents: ["推导复核", "derivation review", "proof pass", "blind review", "audit derivation"],
			},
		],
		legacyAliases: ["derivation-plan", "derivation-execute", "derivation-review", "physgo-derivation"],
		midProcess: [
			"existing PLAN/BRIEF: execute/checkpoint directly without redrafting the brief",
			"existing checkpoint: review or continue from latest checkpoint; reject tampered/stale checkpoint",
			"existing proof draft: validate proof marker and evidence; AI cannot self-approve proof pass",
		],
	},
	{
		id: "computation",
		skill: "computation",
		title: "代码/数值计算（CODE-PLAN/CODE-LOG/CODE-REVIEW/LOGIC-MEMORY）",
		subActions: [
			{
				id: "plan",
				summary: "five-section CODE-PLAN validation and approved-plan binding",
				product: ["workflow_apply code action=plan", "workflow_apply plan"],
				intents: ["代码计划", "code plan", "CODE-PLAN"],
			},
			{
				id: "execute",
				summary:
					"CODE-LOG JSONL entries with per-entry digest and stale/baseStateHash checks; real commands only through the host-injected process port (fixed argv, no shell, bounded; missing/disabled port fails closed)",
				product: ["workflow_apply code action=execute"],
				intents: ["运行代码", "code execute", "CODE-LOG", "数值计算", "simulation"],
			},
			{
				id: "review",
				summary: "CODE-REVIEW strict locator/evidenceRefs/scope validation",
				product: ["workflow_apply code action=review", "workflow_apply review action=verify"],
				intents: ["代码审查", "code review", "CODE-REVIEW"],
			},
			{
				id: "logic-memory",
				summary:
					"LOGIC-MEMORY local memory preview/apply/backup/restore/readback under configured computeDir id (confirmation required; no state/project writes)",
				product: [
					"workflow_apply code action=logic_memory_preview|logic_memory_apply|logic_memory_backup|logic_memory_restore",
					"workflow_read inspect target=logic-memory",
				],
				intents: ["LOGIC-MEMORY", "计算手册", "计算目录", "compute tree"],
			},
		],
		legacyAliases: ["code-plan", "code-execute", "code-review", "logic-memory", "physgo-code"],
		midProcess: [
			"existing CODE-PLAN: execute directly; stale plan approval blocks execution",
			"existing CODE-LOG: review or append entries without re-planning",
			"existing LOGIC-MEMORY in authorized computeDir: preview a local patch with backup/readback, no fixed parser required",
		],
	},
	{
		id: "manuscript",
		skill: "manuscript",
		title: "手稿与 TeX 写作核心（project/、tex-write/review/translate、编译/视觉、writing-kit）",
		subActions: [
			{
				id: "write",
				summary: "tex-write report/tutorial/note/manuscript modes (quick/standard/deep) and section confirmation",
				product: ["workflow_apply manuscript action=init_project|write_brief|write_draft|write_section"],
				intents: ["写手稿", "写报告", "tex write", "write manuscript", "写 tex", "phase report"],
			},
			{
				id: "review",
				summary:
					"tex-review deterministic lint/report-number/translation invariants + read-only evidence-chain audit (sentence↔result/claim, reverse affected abstract/caption/body/translation, overstrong/weak-condition classification) + constrained TeX compile via configured host process port (requires connectors.tex.enabled + port, fail-closed otherwise; visual verification remains BLOCKED)",
				product: [
					"workflow_apply manuscript action=review|compile",
					"workflow_read audit kind=tex|translation|report-numbers|manuscript-evidence",
				],
				intents: ["TeX 检查", "tex review", "编译", "compile latex", "版面检查", "visual check", "eyes"],
			},
			{
				id: "translate",
				summary: "Chinese master -> English derivative with translation/terminology ledgers and hard invariants",
				product: ["workflow_apply manuscript action=translate|translate_check"],
				intents: ["翻译", "translate", "中译英", "translation ledger", "术语表"],
			},
			{
				id: "project-root",
				summary:
					"formal project/ manuscript root, project/backup/ backup/restore and references/ref.bib -> project/ref.bib export",
				product: [
					"workflow_apply manuscript action=init_project|backup|restore|export_bib",
					"workflow_read inspect target=manuscript",
				],
				intents: ["手稿工程", "project folder", "main.tex", "ref.bib", "备份手稿"],
			},
		],
		legacyAliases: ["tex-write", "tex-review", "tex-translate"],
		midProcess: [
			"existing project/main.tex: review/translate/compile directly without re-running write intake",
			"existing main.zh.tex + main.tex: run translate_check and review ledger drift",
			"existing writing-kit section: update with confirmation/backup; never overwrite protected/other-phase paths",
		],
	},
	{
		id: "run-plan",
		skill: "run-plan",
		title: "计划执行编排（/wf-run-plan、gate/init/brief/budget/dispatch/cancel/unknown/reconcile/pause/resume/revise/conditions/awaiting_acceptance）",
		subActions: [
			{
				id: "gate-init",
				summary: "approved-plan gate, run init/status under phase runs/<runId>/RUN.json",
				product: [
					"/wf-run-plan",
					"workflow_apply run-plan action=gate|init|update",
					"workflow_read inspect target=run-plan",
				],
				intents: ["执行计划", "run plan", "开始执行", "gate", "RUN-STATE"],
			},
			{
				id: "orchestrate",
				summary:
					"managed brief/budget/roles/dispatch recording with cancel/unknown/reconcile, pause/resume, revise and late-result isolation; reviewer requires host-injected SubagentPort",
				product: ["workflow_apply run-plan action=dispatch|cancel|reconcile|late_result|pause|resume|revise"],
				intents: ["派发", "dispatch subagent", "取消任务", "cancel run", "unknown result", "reconcile"],
			},
			{
				id: "complete",
				summary:
					"criteria conditions + real evidence + independent reviewer receipt; negative/inconclusive/partial preserved; stop at awaiting_acceptance without writing acceptance",
				product: ["workflow_apply run-plan action=complete"],
				intents: ["运行报告", "run report", "awaiting acceptance", "完成运行"],
			},
		],
		legacyAliases: ["run-plan", "physgo-run-plan"],
		midProcess: [
			"existing RUN.json: inspect run-plan status and continue/cancel/reconcile without re-init",
			"existing dispatch id: deliver late result into isolation or reconcile; never silently retry unknown effects",
			"existing RUN-REPORT: stop at awaiting_acceptance or partial with explicit gaps; acceptance remains workflow_apply close",
		],
	},
	{
		id: "connectors",
		skill: "connectors",
		title: "宿主连接器（Overleaf bind/push/pull、SSH 工作区外权限+srvstatus、git scoped、web/TeX/subagent ports）",
		subActions: [
			{
				id: "overleaf",
				summary:
					"wired in 0.0.11 local host: read-only status|diff via workflow_read inspect target=connectors connector=overleaf (no confirmation, diff fetches remote snapshot only, never pushFiles/writes; unbound/disabled/unavailable port returns readable unavailable); apply-only bind|unbind|push|pull|revoke via workflow_apply connector connector=overleaf with explicit confirmation (push may reuse a valid same-session branch push grant bound to sessionId + current bindingFileHash + localRoot + exact targetFiles scope + unchanged remote revision and skip only the repeated confirmation; forks/new sessions never inherit grants; bind/rebind/unbind/revoke append session invalidation markers and fail closed when an active grant must be invalidated without the session append callback, revoke clears the grant without touching files/binding; inspect activeGrants filtered by sessionId/current bindingFileHash); preview/backup/readback over project/ manuscript files only, CONFLICT zero manuscript writes and zero grant, disabled config or missing/disabled transport port fails closed DISABLED, no credentials stored",
				product: [
					"workflow_read inspect target=connectors connector=overleaf action=status|diff",
					"workflow_apply connector connector=overleaf action=bind|unbind|push|pull|revoke",
				],
				intents: [
					"overleaf",
					"绑定 overleaf",
					"overleaf bind",
					"推送到 overleaf",
					"overleaf push",
					"从 overleaf 拉取",
					"overleaf pull",
				],
			},
			{
				id: "ssh",
				summary:
					"wired in 0.0.10 local host: read-only status|srvstatus|read|list_plans|readonly_script via workflow_read inspect target=connectors (no confirmation; readonly_script requires exact registered alias/projectRoot/target host/user/port/scriptPath/scriptSha256/allowedArgs and runs fixed bash argv through the host process port; host registry state/.workflow/connectors/readonly-scripts.json is bound to projectRoot+target identity+script hash, backup/readback/audit, static config readOnlyScripts take precedence; inspect summary shows readOnlyScripts count/entries and hostConfigured identityAssurance=host-configured-unverified warning); apply-only write/upload/download/plan/approve/execute/update_md/register_readonly_script|revoke_readonly_script via workflow_apply with one-time per-action confirmation, full plan details in every confirmation and plan->approve(host-keyed approvalMac)->execute ledger; fixed bare ssh argv, disabled config or missing/disabled process port fails closed",
				product: [
					"workflow_read inspect target=connectors connector=ssh action=status|list_plans|srvstatus|read|readonly_script",
					"workflow_apply connector connector=ssh action=plan|approve|execute|write|upload|download|update_md|register_readonly_script|revoke_readonly_script",
				],
				intents: [
					"服务器",
					"ssh",
					"cluster status",
					"srvstatus",
					"server gate",
					"远程作业",
					"上传远端",
					"下载远端",
				],
			},
			{
				id: "git",
				summary:
					"engine retained (scoped git precheck/commit preview/apply with explicit file set and readback); not wired in the 0.0.11 local host (fail-closed DISABLED)",
				product: ["workflow_apply connector connector=git action=status|precheck|commit"],
				intents: ["git commit", "提交代码", "scoped git", "git precheck"],
			},
		],
		legacyAliases: ["overleaf-sync", "cluster-status", "physgo-git", "physgo-overleaf", "physgo-server"],
		midProcess: [
			"existing local Overleaf binding: status/diff via inspect; bind/unbind/revoke or push/pull preview/apply; missing binding or port fails closed, stale preview/conflicts zero manuscript writes, session push grants are remembered/revoked on the branch",
			"existing ssh isolated config/targets: status/srvstatus directly; writes require per-action approval ledger",
			"existing staged git files: precheck selected paths and commit only that set; disabled port fails closed",
		],
	},
] as const;

export const LEGACY_SKILL_ALIASES: Readonly<Record<string, CapabilityGroupId>> = Object.fromEntries(
	CAPABILITY_GROUPS.flatMap((group) => group.legacyAliases.map((alias) => [alias, group.id] as const)),
);
