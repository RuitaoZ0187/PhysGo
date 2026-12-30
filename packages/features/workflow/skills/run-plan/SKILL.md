---
name: run-plan
description: 执行已批准计划，按预算派发或取消任务，核对未知回执，汇总运行结果。
---
# run-plan

核对批准版本、执行授权、预算和已有回执后推进任务。可调整实施方法，不能自行变更范围或完成标准。先按批准的交付目标核实真实成果。普通工作复用 Goal、Todo、原件及回执，无需固定分工或额外运行文件。以下受管运行格式只适用于使用对应引擎的项目。需要独立复核时冻结实际材料，可用 reviewOf=main 或 user 指向主线或用户成果并提供 backgroundFiles。未解决反例不因其他人同意而消失。

> 本方法可在任意目录按需加载，不依赖已安装的 workflow 工具。若当前目录绑定了 PhysGo 项目并提供 `workflow_read`/`workflow_apply`，先读当前状态再按需调用；未绑定或工具不可用时只用普通文件工具做只读分析与草稿，不修改项目、不伪造状态/确认/验收。外部服务与跨目录写入是否可用，以当前宿主实际启用的端口、工具和每次权限审批为准；不要假定已启用或可绕过确认。


## 既有项目（workflow_read op=run_plan 返回 run_plan_gate）

沿用已有计划和预算。需多计划时先确认明确授权、multiPlan 与共享 budgetId。暂停按原 cursor 恢复；版本漂移列出差异和受影响条件，修订批准后才用 workflow_apply op=run_plan_update 的 runPlanPatch.rebind 绑定新节哈希，保留未受影响的证据。以下仅在获准派发受管证据任务时使用。

- Main 按目标、材料、限制、交付要求选 worker、thinker 或 reviewer。无专家时可用单行直接任务。代码、推导先查对应批准，混合计划指定 criterion、串行写。独立复核用新 reviewer，reviewMode=new，标明 reviewOf 与所核条件，盲审不泄露隐藏材料。
- 需要受管 brief 时 workflow_apply op=run_plan_brief 传 plan、purpose=evidence、role、taskMode=evidence，按需传 criterion、ttl、reviewMode。workflow_read op=verify_brief 传 briefId、相同 purpose/role/taskMode、templateVersion=brief-v1、promptText 原样取 submission_text。过期或不匹配即停。核验仅证明文本一致，execute/blind/audit 等产物 brief 不在此派发。
- run_plan_update 用 runPlanPatch.dispatch 预约，childId 为新 run-[A-Za-z0-9_-]{4,64}，slot 为角色，task 写直接任务或注明 briefId 时的短描述，taskMode=evidence、state=running。仅凭本会话刚确认的预约回执调用一次 subagent，照用返回的 label、role=slot、task_mode=evidence、context_mode=clean，不加上下文。task 为相同任务或该 brief 的原样 submission_text。
- 按原 childId 核实实际结果，成功才记 settled；失败或中断据实记 failed 或 abandoned。unknown 仅凭宿主核实的回执用 runPlanPatch.reconcile 对账，待定先等或报缺口。重试须新批准与新编号。只报实耗，回执不替代科研验证，未决条件不得通过。

## 原生项目（以下受管格式仅限原生引擎）

> 定位：已批准 PLAN 的执行编排（旧 run-plan + physgo-run-plan 合并）。
> 边界：真正执行/派发由宿主 subagent/process port 控制；workflow 只记录 gate/brief/budget/dispatch/receipt/report；无端口时默认 disabled/mock，不伪造派发。

## 纪律

1. **中段入口**：已有 `RUN.json` 直接 `workflow_read inspect target=run-plan` 看状态，再 continue/cancel/reconcile，不重复 init。
2. **诚实的未知**：超时/取消/失败按真实回执记录 `unknown`；不假报成功或取消，不自动重放外部效果。
3. **预算与角色**：小任务可由主线直接交付，仍逐条件验证实际文件。用户明确要求并行且核对依赖、写入范围和资源后，最多两个不同计划并行，设置 maxSubagents=2、显式 `multiPlan` 与共享 `budgetId`，修订/暂停/续跑不重置预算；同因无进展三振暂停；超预算/非法角色/无 brief 约束 fail-closed；不绕过手动闸（codex 等）。
4. **不过界**：不写 acceptance、不自动接受交付、不把 run 报告当 REVIEW/CLOSE。

## 运行记录与边界

- `workflow_apply run-plan`：`gate`（读/校验当前 PLAN 已批准且 currentPlan/planHash 未漂移，否则拒绝）、`init`（创建 `phases/<phaseDir>/runs/<runId>/RUN.json` schema `pg-run-1` + `CHECKPOINTS.md`；`multiPlan` 需共享 active `budgetId`）、`update`（追加 checkpoint/progress，同因无进展三振暂停，重写 CHECKPOINTS.md，备份+读回）、`dispatch`（校验受管 brief 四要素、预算上限 `maxDispatches`/并发/时长、角色白名单 `worker|reviewer`、`taskMode=artifact|evidence`；reviewer 的 `reviewOf` 绑定非 stale worker 或主线、用户原件、`criterionIds` 覆盖、`reviewMode=new`，verdict/证据来自宿主回执而非入参）、`cancel`、`reconcile`、`late_result`（幂等去重）、`pause`/`resume`、`revise`（只失效受影响证据、旧记录/报告/预算保留）、`complete`（criteria 全覆盖 + 真实文件证据 + 独立 reviewer 覆盖；negative/inconclusive/partial 如实保留）。
- `workflow_read inspect target=run-plan`：只读 gate 评估与各 run 摘要（status/dispatches/checkpoints/unknown/lateResults），支持 `phaseId`/`runId` 过滤；不写文件。
- 中段入口：已有 `RUN.json` 直接 inspect 后 `update`/`dispatch`/`cancel`/`reconcile`/`complete`，不重复 `init`（重复 init CONFLICT）；已有 dispatchId 取消/对账/记录迟到结果；`RUN-REPORT.md` 后停在 `awaiting_acceptance`，接受仍只能 `workflow_apply close`。
- 边界：`dispatch`/`cancel` 需 `config.connectors.subagents.enabled=true` 且注入宿主 `SubagentPort`，否则 `DISABLED`；重要任务在预算中设置两种角色和至少两次派发，复核时指定 reviewOf、criterionIds、reviewMode=new，核对落盘报告与哈希；未知/超时/端口异常如实记 `unknown`，**不自动重试**，共享预算内未知计入并发，受影响的 dispatch 需显式 reconcile；`late_result` 仅隔离记录、**不改变 dispatch/run 状态**、不写 acceptance；`complete` 的 evidence 必须是项目内真实常规文件（可 `path#sha256=`），waived 需独立 reviewer 回执真实证据；只写 RUN-REPORT/CHECKPOINTS/RUN.json 并停在 `awaiting_acceptance`（含 partial 缺口），绝不写 state/REVIEW/CLOSE/acceptance；写需确认/备份/原子/读回，取消零写。
