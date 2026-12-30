---
name: derivation
description: 规划、续接或复核物理推导，核对假设与约定，定位分歧或做独立盲推。
---
# derivation

> 本方法可在任意目录按需加载，不依赖已安装的 workflow 工具。若当前目录绑定了 PhysGo 项目并提供 `workflow_read`/`workflow_apply`，先读当前状态再按需调用；未绑定或工具不可用时只用普通文件工具做只读分析与草稿，不修改项目、不伪造状态/确认/验收。外部服务与跨目录写入是否可用，以当前宿主实际启用的端口、工具和每次权限审批为准；不要假定已启用或可绕过确认。


> 定位：规划、执行或复核理论推导时按需加载；能力组 `derivation`（旧 `derivation-plan` / `derivation-execute` / `derivation-review` / `physgo-derivation` 仅 alias）。
> 边界：只提供物理与逻辑判断纪律，不定义权限或审批实现；所有写入经 `workflow_apply` 的 permission/确认门；不写 acceptance，不把结构校验通过当作推导正确。

## 按方向自适应选择检查

根据当前研究问题、方向和用户实时指令选择相关检查，**不强制每次执行全部清单**；只在正式复核/报告要求，或缺失核验会改变当前判断时，才显式列出未覆盖项及其影响。常用检查包括：
- **概念与定义**：物理量、符号体系、约定与定义域是否明确。
- **符号与单位**：量纲/单位一致，符号约定与变换显式写出；不同约定等价时说明映射而非误报。
- **假设与近似**：列出近似阶数、截断条件、忽略项和适用域；检查外推是否越过适用域。
- **定义域与条件**：如开方、绝对值、奇点、边界条件是否满足；缺失定义域条件需指出。
- **极限与边界**：小量/大量、零温/有限温、弱/强耦合、连续/离散极限行为。
- **对称与守恒**：对称性约束、守恒律、符号与归一化不变量。
- **反例与交叉验证**：寻找反例、特例和独立路径（数值/解析/量纲）交叉核对。

简单任务（仅整理符号、格式或单个明显步骤）只做与风险相称的核对，不启动全套清单、盲推或多种 proof 模式；不得以“清单未逐项打勾”阻断普通局部记录。工作区内 `.tmp/` 可做低成本可逆试算（原始输入不动、结果在 Save Work 时按需整理），不扩大为正式方法、外写或服务器授权。

**正文、补充材料与程序输出冲突**：分别记录来源版本与 locator（例如正文 B−A、补充材料 A−B、代码输出方向）到 conventions/assumptions/limits/findings/evidenceRefs；先核对采样比值、对数、归一化与代码定义，再判断是否需要改代码，不得用单一结论抹平符号方向差异。约定/brief/PLAN/state 变动后查看 `staleReasons`（brief_changed/plan_changed/conventions_changed/state_changed），只重核受影响主张，旧记录保留。

## 结论状态与强度

- 严格区分 **精确（exact）/ 近似（approximate）/ 数值（numerical）/ 未结（unresolved）**；数值趋势或有限数据不能写成严格证明，需降低结论强度并标明范围、误差与限制。
- 清晰记录每条结论依赖的假设与适用域；关键假设、定义、近似或公式变化时，相关旧结果与复核的适用性失效或需重核，不能静默当新问题证据。

## 复核与 proof pass 纪律

- **proof pass 需显式 user marker**（例如 `proofMarker: "user"` 或用户明确批准文本）；AI 不能自批，不能把格式完整或步骤齐全当作 proof pass；`proofMarker: "ai"`/模型自批直接 fail-closed。
- 缺 marker 时 proof `pass` 无效/invalid：不得落盘为新 proof pass，不得据此宣称证明或 acceptance；只有显式用户确认（host 注入的 user actor + 确认门）才形成 user marker。
- **独立盲推隔离**：盲推只给问题、定义、单位、边界与允许基准，先封存独立推导结果再揭示候选稿/旧结论；协调者已读的 brief、checkpoint、历史评审、摘要或共享文件不得进入盲推输入。无法证明隔离时标为“普通复核”，不得称独立盲推；同源模型说明同源复核局限。
- 复核报告保留证据 locator、未覆盖/豁免项、反例检查与最终评估（`advisory: true`, `acceptance: false`）；**不写 acceptance**，不自动把结果标为 accepted。
- **无内置 CAS**：不声称通用符号证明或自动代数完备性；需要符号/数值工具时由宿主按授权提供，工具不可用或推导未完成时如实标为未结，不编造计算。
- 写入推导记录/检查点前展示摘要并等待确认；失败保持旧文件与旧状态，不产生部分修改；取消/拒绝零写。

## 能力组子动作（workflow_apply op=derivation）

- `action: "brief"`：PHYSICS-BRIEF 结构化校验（必需 `problem` / `conventions_or_assumptions` / `route` / `preRegisteredBranches` / `blindBoundaries` / `approval`；缺失/占位/acceptance/AI 标记 fail-closed），`status` 仅 `draft|pending_user|approved|rejected`；`approved` 必须显式用户审批标记（`approvalMarker: "user"` 或文档 `Approved-by: user`）且经 host user actor 确认。持久化 `phases/<phaseDir>/work/PHYSICS-BRIEF.md`（及结构化 JSON）经确认/备份/原子写/读回；AI 不允许自批。
- `action: "checkpoint"`：latest-only `phases/<phaseDir>/DERIVATION-CHECKPOINT.json`（并镜像 `work/`）schema `pg-derivation-checkpoint-1`，含 `planId/planPath/planHash/baseStateHash/entryHash/checkpointHash` 与 hypotheses/limits/checkpoint/evidenceRefs；outcome 仅 `provisional|inconclusive|fail`（拒绝 accepted/pass/success/task-complete）。只在允许状态写（存在已批准 PLAN 或已批准 PHYSICS-BRIEF；accepted/archived 或未批准草稿拒绝）；覆盖前备份、原子写、读回；读路径校验哈希防篡改并报告 stale（baseStateHash 与当前 state 不一致）。
- `action: "review"`：`mode: "blind"|"audit"|"proof"` 三模式 advisory 报告，写入 `phases/<phaseDir>/reviews/`；**不覆盖 P0 `REVIEW.json`**；`advisory: true`、`acceptance: false`。proof 模式执行 proof 结构/用户 marker 校验；blind/audit 不接受/不需要 proof marker。
- `action: "proof"`：校验 proof 结构要求（`claim` / `steps` / `assumptions` / `limits` / `verdict` 仅 `inconclusive|fail|pass`），并校验显式用户 marker（`proofMarker: "user"`/`approvalMarker: "user"`）；缺 marker 或 AI marker 时 proof pass 无效/invalid（操作 fail-closed、零写）；通过的 proof 报告仍仅 advisory，不写 acceptance。

## 中段入口（先读现状，不强制重跑前置）

1. 进入时先 `workflow_read inspect target="derivation" phaseId=...` 只读查看现有 PLAN/BRIEF/checkpoint/reviews（只读、零写）。
2. **已有 PLAN 或 BRIEF**：直接 `workflow_apply op=derivation action=checkpoint`，不强制重写 brief；若两者都缺或未批准则明确 fail-closed。
3. **已有 checkpoint**：直接 `workflow_apply op=derivation action=review`（可带 mode blind/audit/proof），不强制重新 checkpoint；篡改的 checkpoint 拒绝。
4. **已有 proof 草稿**：直接 `workflow_apply op=derivation action=proof` 做结构 + 用户 marker 校验；缺 user marker 的 pass 不会生效。
5. 重复写入相同内容幂等（changed:false）；内容变化覆盖需新确认并产生备份；缺失前置时说明缺什么并 fail-closed，不静默猜测。

## P0/P1 既有 routing（自然语言可用，无需斜杠命令）

- 推导计划：先 `workflow_read inspect target="phase"`；用 `workflow_apply op=plan payload={phaseId,phase?{slug,title,kind:"derivation"},content,targetPlanState:"draft"}` 起草，用户明确批准后再 `targetPlanState:"approved"`（或 `advance transition:"approve_plan"`）。
- 执行记录：`workflow_apply op=record type="result"` / `type="negative"` / `type="checkpoint"`；也可用 derivation checkpoint 记录最新结构化检查点；两者都不写 acceptance。
- 假设变化/否决/重开：`workflow_apply op=record type="discussion"`。
- 复核/收口：`workflow_apply op=record type="review"` 生成 P0 advisory `REVIEW.json`；领域 review/proof 报告写入 phase `reviews/` 且不替代 P0 review，不写 acceptance。phase 进入 in_review 且 planState=done 后由用户显式 `workflow_apply op=close`；**acceptance 只能由用户显式 close 决定，proof 校验通过不构成 acceptance**。

## 执行边界 / 不可伪造边界

- 本能力组不提供 CAS、自动代数/符号证明或数值求解引擎；proof 校验只是结构与 user marker 校验，不证明数学正确性。
- 真实模型/人工语义（C/D 级：定义域/极限/反例判断质量）与真实外部工具执行需独立 rubric、授权环境与真实执行回执，未执行时如实标为未覆盖；不得用结构校验或合成样例通过冒充科研结论或 acceptance 通过。

同阶段不同计划的材料按 planId 区分。同一计划的独立任务可传 taskId（字母、数字、短横线或下划线），后续检查与复核沿用相同标识。保留旧项目实际材料路径。
