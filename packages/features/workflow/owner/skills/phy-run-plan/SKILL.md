---
name: phy-run-plan
description: 以 phase PLAN 的 NN-MM 小节为 goal 的双会话编排入口。只认 phase PLAN + 可选同名 CODE-PLAN 或 PHYSICS-BRIEF；从磁盘恢复基线，派发 thinker/worker 执行、reviewer 独立复核，串行写 RUN-STATE 与 RUN-REPORT，止于交付验收（awaiting_acceptance），不做项目 acceptance，resume 不读 DEFICIENCIES.md。
user-invocable: true
---
## Command Requirements

Command YAML rules. Use this YAML. Closed schema; no extra keys. Strict booleans only; omit empty optional fields. `command_policy` (`schema_version: 1`) is the typed additive wrapper: its list fields are string lists, dotted suffix lists, and context modes are `global` / `projectless` / `project-aware` / `project-required`; when present it controls intake, supporting-context routing and managed outputs. `allowed_tools` is a tool-name list; `requires` supports only `files`; `agent` must be a canonical agent label; `project_reentry_capable` is boolean and requires `context_mode: project-required`. User-visible terminals that expect later action must end with `## > Next Up` and include concrete `physgo` commands and `phy:suggest-next` for project-backed recovery.

```yaml
context_mode: project-required
project_reentry_capable: false
allowed_tools:
- file_read
- file_write
- shell
- find_files
- search_files
- ask_user
requires:
  files:
  - PhysGo/state.json
  - PhysGo/STATE.md
command_policy:
  schema_version: 1
  supporting_context_policy:
    project_context_mode: project-required
    project_reentry_mode: disallowed
    required_file_patterns:
    - PhysGo/state.json
    - PhysGo/STATE.md
```

<objective>
用户在新会话里以 `NN-MM` 为 goal 调用本入口。主会话从磁盘恢复计划，按固定启动门核对输入，派发执行与独立复核，串行写运行记录，逐 `C*` 核对证据，最后写 `RUN-REPORT.md` 并停在 `awaiting_acceptance`。主会话**只做交付验收**：不写 `pass` assessment、不写项目 acceptance、不改 SUMMARY/state；项目收口仍归 `/phy:save-work` 的用户拍板。resume 只读运行记录、计划 hash、日志与证据，**不读** `PhysGo/DEFICIENCIES.md`。
</objective>

## 参数与入口

- 调用形态：`/phy-run-plan NN-MM`（DSH 原生 skill 命令；`/phy:run-plan` 不是合法入口，不要使用）。
- 唯一参数：`NN-MM`（canonical plan key，如 `03-02`；`3-2` 也接受，由引擎归一）。
- 缺参、多个 plan、或参数不是 `NN-MM` → usage 错误，不猜。
- 进入后先建 goal（`create_goal`）：目标 = "执行 phase `<NN>` 的 plan `<NN-MM>` 至交付验收，不做项目 acceptance"；达到「停止条件」才更新 goal。

## 启动门（fail-closed，先于任何派发）

```bash
PHYSGO_BIN=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['executable'])")
PLAN=NN-MM
RESOLVE=$("$PHYSGO_BIN" run-plan resolve "$PLAN") || { echo "$RESOLVE"; exit 1; }
```

逐项核对 `run-plan resolve` 输出：

1. `ok=true`；`errors` 非空 → 停止并原样报告。`plan_key` 必须是用户给的 canonical key。
2. `plan_section.criteria` 非空；`C*` 是交付验收的唯一判据。
3. `specialist.kind ∈ {none, code, derivation, mixed}`：
   - `none`：plan-only 模式（见「执行模式」）；
   - `code`：读 `specialist.items[].path` 的 `CODE-PLAN.md`；
   - `derivation`：读同名 `PHYSICS-BRIEF.md`；
   - `mixed`：两种都有，按 criterion 归属串行处理，不得混写同一文件。
   任一 item `approved=false` → 停止，回对应 plan skill 补用户批准。
4. **只认这些输入**：phase `PLAN` 的 `NN-MM` 小节 + 同名 `CODE-PLAN` / `PHYSICS-BRIEF`。
   不读 `ROADMAP`、任意路径 plan、别的 plan key 的专项计划、聊天记录当批准、`work/reviews/`
   的审查报告当计划。
5. `run_state`：
   - `null` → `"$PHYSGO_BIN" run-plan init "$PLAN"`，记录基线后开始；
   - 已存在 → `"$PHYSGO_BIN" run-plan status "$PLAN"`；`drift` 非空或 `blocking=true` → 停止，
     列出漂移项，请用户决定"重验受影响块"或"重开计划"；不得静默续跑。
6. `warnings` 原样进运行报告；`git.dirty=true` 不是阻塞，但必须记录基线并避免把用户
   未提交改动混入本次 diff。

`"$PHYSGO_BIN" run-plan resolve/init/status` 是确定性门；它们不派发、不写 assessment。主会话不得跳过
门直接派发，也不得用 `read` 猜 PLAN 结构。

## 输入边界

| 接受 | 拒绝 |
|---|---|
| phase `<NN>-PLAN.md` 的 `NN-MM` 小节 | 任意路径/任意文件名的 plan |
| `work/code/<NN-MM>[-<slug>]/CODE-PLAN.md`（approved） | 未批准、别的 plan key、多个候选 |
| `work/derivation/<NN-MM>-PHYSICS-BRIEF.md`（approved） | 同上 |
| `RUN-STATE.json` / `CODE-LOG.md` / `HANDOFF.md` / 审查工件作为进度证据 | `DEFICIENCIES.md` 作为进度来源 |
| 用户当次明确的决定 | 助手自批、旧对话里的"可以" |

## 运行记录（主会话单写）

路径：`<phase_work_dir>/run/<NN-MM>/RUN-STATE.json`，schema 见 `docs/design/v1.0.0-addendum-1.md` §4.4。
每次推进后更新，规则：

- 先读当前 JSON → 改 `cursor` / `dispatches` / `checkpoints` / `delivery` → 写同目录临时
  文件 → `os.replace` 到 `RUN-STATE.json`；不并发写、不手改别人的字段。
- `cursor.kind` ∈ `plan | code | derivation | mixed`；`cursor.id` 用 PLAN 的 `C*` 或
  CODE-PLAN chunk id（如 `K2`）；`cursor.state` ∈ `not_started | in_progress |
  review_pending | done | blocked`。
- `dispatches[]`（additive，D29）：保留 `{child_id, slot, task, state}`，新增可选
  `purpose, criterion, revision, projection_hash, brief_id, prompt_sha256,
  submitted_prompt_sha256, delivered_prompt_sha256, prompt_bytes,
  submitted_prompt_bytes, delivered_prompt_bytes, source_refs_digest, role, task_mode,
  template_version, fresh_or_continue, dispatch_mode(fresh|fork|continue),
  reused_existing, agent_id, constraint_basis, review_mode(new|self|reuse),
  milestone_risk(high|low), isolation_level, output_hash, expansions, dispatch_reason,
  round, stop_reason, usage`；`state` ∈ `running | settled | failed | abandoned`。
  派发后立即记，结算后更新。**旧 RUN-STATE 可读**、不视为受管；新写入以 `dispatch_mode`
  为准，`fresh_or_continue` 仅兼容；`role` 与 `slot` 同存须相等；无接收证据只标
  `delivered_*=null`/`delivery_state=submitted`，不得把 childId 当 delivered；
  blind/audit 不写完整 source_refs/候选路径；`usage` 仅可测 provider usage 写入、未测标未测、
  不编造、不把本地字节折算 token/缓存。
- `checkpoints[]`：每项 `{at, valid, evidence[]}`；`valid=false` 的检查点也要留，供诊断。
- `delivery`：`{status: in_progress | awaiting_acceptance | incomplete | blocked, report}`。
- 运行报告：`<phase_work_dir>/run/<NN-MM>/RUN-REPORT.md`；不存在时由本 skill 在交付阶段写。
- 不写 `DEFICIENCIES.md` 到运行记录里；deficiency 是项目级账本（addendum-1 §5）。

## 执行模式

### 代码 plan（specialist.kind=code）

1. 读 `CODE-PLAN.md` §8 的 chunk 顺序与 `status`；`CODE-LOG.md` 的 `## Chunk <n>` 与
   `HANDOFF.md` 是进度证据。
2. 按依赖取下一个 `pending` chunk。派 `thinker`（代码改动/推导）或 `worker`（独立检查/
   批量测试）；简报四要素：目标、背景文件路径（CODE-PLAN/CODE-LOG/相关源文件）、约束
   （最小 diff、允许改的文件、不得碰的文件）、输出格式（physgo_return + 证据路径）。
3. 执行者按 `phy-code-execute` 的契约写 `CODE-LOG.md`，只更新 `CODE-PLAN.md` §8 的
   `status` 列；不写 assessment。
4. 里程碑/收口（D29 风险分级）：**最终收口/交付验收**必须开**全新独立 `reviewer`**
   （代码/推导均不可省；不得复用/续谈替代），按 `phy-code-review --code` 审当前 diff 与证据；
   reviewer 只读被审对象，写 `CODE-REVIEW.md` 与最终 assessment。**中间里程碑**按 phase PLAN
   `criterion`/阶段检查点边界风险分级：**高风险**（代码/推导/共享账本/验收判据/安全或兼容
   变更）→ 独立 reviewer 优先 fresh；**低风险**中间检查（只读取证/小修/文档·格式/简单批量
   测试）→ worker/主会话自检或复用已有 reviewer 并记录理由，**不按每个 chunk** 触发 fresh。
   用户为赶时间显式要求简化中间复核/并行时，须满足最终 fresh reviewer/blind·audit/安全·证据门/
   手动闸/单一写者/并发上限，并在 RUN-STATE/RUN-REPORT 记 `dispatch_reason`/`constraint_basis`；
   与硬约束冲突须**显式报告冲突 + 安全替代/请求确认**，不静默违背。
5. 复核发现可同范围修复的问题 → 交回原执行者（或同角色新子代理），记录新版本；
   范围变化 → 停，回 `phy-code-plan`/用户。

### 推导 plan（specialist.kind=derivation）

1. 读 `PHYSICS-BRIEF.md` 与 `work/derivation/` 现有 LOG/BLIND/AUDIT；按 brief 的块顺序。
2. 派 `thinker` 按 `phy-derivation-execute` 写 `<NN-MM>-DERIVATION-LOG.md` 与候选 TeX。
3. 里程碑/收口（D29 风险分级）：**最终收口**必须开**全新独立 `reviewer`**（不可省；不得
   复用/续谈替代）按 `phy-derivation-review`（blind/audit）复核；盲推仅给投影材料/独立 fresh
   context，**不声称已实测宿主受限工作区**；blind/audit 的 fresh/隔离要求不变、不得复用/续谈
   替代、blind/audit 不降级。**中间里程碑**同代码 plan 按 criterion/阶段检查点边界**风险分级**
   （高风险→独立 reviewer 优先 fresh；低风险→worker/主会话自检或复用已有 reviewer 并记录理由，
   不按每个 chunk 触发 fresh）；冲突显式报告 + 安全替代/请求确认。
4. 其他同「代码 plan」的写者与回退规则。

### plan-only（specialist.kind=none）

- 不派发文件改动型任务；可派 `worker` 做只读取证（读文献/代码/数据并给定位），
  派 `reviewer` 对证据做独立核对。
- 产物只有 `RUN-REPORT.md` 与证据索引；不得凭对话声称 `C*` 已满足。
- 需要写代码/推导才能满足 criterion → 停，回 `phy-code-plan` / `phy-derivation-plan`。

### mixed

- 按 criterion 归属分别走「代码 plan」/「推导 plan」，串行；同一文件/同一工作区只有一个写者。
- reviewer 的 `reviewed_by` 必须与 criterion 的专项类型匹配；混合 plan 的每个 criterion
  另带 `reviewed_by`，不得伪造。

## 派发纪律

- 角色：`thinker`（代码/推导执行）、`worker`（只读证据、批量脚本/测试）、`reviewer`
  （独立复核）、`codex`（仅用户显式要求异源第二意见；每次手动闸批准）。`eyes` 只在
  worker 视觉核对失败时 fallback（`docs/design/v1.0.0-addendum-1.md` §7），不进入本循环。
- 简报四要素必须写全；子代理看不到主会话上下文。
- **D29 派发前检查表（软纪律，不等待确认、无强制上限、不新增 deny/ask）**：四问——① 主会话
  直做是否更省/更准；② 派发能新增什么独立价值；③ 最少必要角色/数量/轮次，为何不是更少；
  ④ 预计代价与停止条件。成本/缓存/上下文分块只在硬约束允许的自由度内考虑（正确性/安全/
  证据/隔离优先；不设固定分块大小/上下文硬上限；可测 provider usage/缓存命中如实记录，未测
  标未测，不把本地字节折算 token/缓存）。
- **模式与复用**：按 spawn/fresh、fork、continue（`send_message`）思考并记录 `dispatch_mode`；
  派发前先检查已有可复用/可续谈 subagent，同一工作修订/追问/补证/闭环优先 `send_message`
  复用本地角色并记录 `reused_existing`/`agent_id`；仅上下文过期/污染/超长、角色不匹配、需
  全新独立视角、原 agent 不可用或用户要求新开才新建。**复用边界**：最终收口 fresh、blind/
  audit 独立性审查、peer-review fresh seats 必须新开；`send_message` 复用不得绕过外部 codex
  手动闸逐次批准+文件清单。
- **优先级/约束层次**：用户当次明确指令 + skill 强制纪律/安全门优先于成本/缓存/分块/模式
  软思考；冲突**显式报告 + 安全替代/请求确认**，不静默违背硬约束；用户要求并行/覆盖软默认
  时记录 `dispatch_reason`/`constraint_basis`。
- **D17 续谈基线**：本地角色（worker/thinker/reviewer/eyes）可经 `send_message` 续谈同一
  子代理（同进程或可核实跨进程/重启本地角色；默认基线，不依赖受管 flags）；外部/manual-gate
  `codex` 禁用续谈绕过（`manual_gate_continuation_forbidden`），须主会话重新派发+用户逐次
  批准+文件清单；无法核实/未知目标 `target_unverified` 并重新派发/登记；非 child 目标不拦截；
  未验证目标/树边界标 procedural，不声称硬隔离。同一 chunk 的修订轮次记在 `dispatches[]`。
- 后台默认；只读取证可并行；代码/推导/项目共享账本串行；主会话是 `RUN-STATE.json` 的唯一
  写者。
- 派发失败/超时/回报缺产物：先按 `physgo_return` 与 `child-artifact-gate` 核对，不把
  `stopReason=completed` 当交付完成；无法核实在途任务 → 暂停并报告。

### 受管 brief 命令示例（默认关闭）

- `rules.managed_brief` / `rules.strict_target_matrix` 默认 false；受管 brief 启用须 Part3 C2
  探针 pass + 用户逐项批准 + 禁用回归证据，缺失/未启用不阻断普通派发（普通派发保持 D17
  基线）。
- 启用且用户逐项批准后，可用：
  `physgo run-plan brief 03-01 --purpose execute --role thinker --task-mode artifact --dispatch-mode fresh`
  （复用续谈时可附 `--dispatch-mode continue --reused-existing --agent-id <id> --dispatch-reason <理由> --constraint-basis <依据>`）
  `physgo run-plan verify-brief <brief_id> --purpose execute --role thinker --task-mode artifact --template-version brief-v1 --prompt-file - --route-provider <provider> --route-model <model> --roles-file <roles.yml> --cwd <project>`
  （最终收口/交付验收校验时附 `--final-close`：`review_mode=self|reuse` 一律返回 `brief_review_mode_forbidden` / exit 1 JSON 零写；默认不传保留低风险中间里程碑旧行为，`review_mode=new` 仍可过）

## 复核与交付验收

1. **最终收口与交付验收**必须开**全新独立 reviewer**（被审版本固定，审查期间不改；最终 fresh
   不可省、不得复用/续谈替代）；**中间里程碑**按上述风险分级（高风险优先 fresh reviewer；
   低风险可 worker/主会话自检或复用已有 reviewer 并记录理由，不按每个 chunk 触发 fresh）；
   blind/audit/peer-review fresh seats/手动闸/单一写者/并发上限保留；不新增拒绝/上限/弹窗。
2. 逐 `C*` 核对：`pass | fail | not_covered` + 证据路径；证据必须是当前版本可复现的
   命令输出/文件/审查结论，不接受"见上文"或旧轮输出。
3. 写 `RUN-REPORT.md`：

```markdown
---
plan: NN-MM
phase: NN
delivery:
  status: in_progress | awaiting_acceptance | incomplete | blocked
plan_sha256: <resolve 输出>
specialist_kind: none | code | derivation | mixed
---
# RUN-REPORT NN-MM

## 逐 C* 交付
| criterion | status | 证据 | 复核结论 |
|---|---|---|---|
## 未覆盖/未决
## DEFICIENCIES 索引（只引用，不改状态）
## 下一步（等待用户验收 / 回 plan / 阻塞）
```

4. `delivery.status=awaiting_acceptance` 只表示"本 plan 的交付完整、可交用户验收"，**不是**项目
   acceptance；不写 `pass` assessment、不改 SUMMARY/state、不调 `close_plan`。
5. 交付后停：向用户给出报告路径、逐 `C*` 结果、证据与待决项。项目收口由用户决定是否
   走 `/phy:save-work`。

## DEFICIENCIES.md

- 路径、格式、写者、读边界与关闭条件的权威定义 = `docs/design/v1.0.0-addendum-1.md` §5；本 skill 只执行其中与 run-plan 有关的两条：主会话追加；resume **不读**。
- 本 skill 续跑只读 `RUN-STATE.json`、计划 hash、`CODE-LOG.md` / `HANDOFF.md` / 审查工件；不得因 `DEFICIENCIES.md` 里"已记录/未记录"推断进度。

## 停止条件

- 命中 `NO-GO`、需要改变目标/约定/范围、需要新的用户批准、触发既有审批门。
- `run-plan status` 报 blocking 漂移；计划/专项/证据在运行中变化且无法定位受影响块。
- 在途任务无法核实（无 child_id/无产物/无结算）；子代理 `blocked`/`failed` 且重试无进展。
- 用户要求暂停；或交付完成（`delivery.status=awaiting_acceptance`）。
- **D29 停止条件**：无新证据、同错重复、连续无进展、上下文预算预警、范围变化 → 按四问中的
  停止条件收口，写最小交接并报告，不自动重派/拆单/循环续谈；后续恢复经新一轮派发判断且预算
  有效才 fresh，外部 codex 仍逐次批准。
- 停止时保留最后一个有效检查点，报告：已完成、已验证、未完成、阻塞证据、待决事项。

## 禁止

- 不写项目 acceptance、不写 `pass`、不改 SUMMARY/state、不 promote/归档。
- 不把 `DEFICIENCIES.md` 当状态、不把聊天记录当批准、不读未声明的 plan。
- 不自动派 codex、不默认派 eyes、不在同一文件上并行多个写者。
- 不因"goal 模式"跳过启动门或复核；goal 只决定持续推进，不降低判据。


## Scientific Rigor Guardrails

- Use scientific skepticism and critical thinking by default: look for contradictions, missing anchors, overclaims, and failure modes before endorsing a result.
- Stress-test claims, including the user's preferred interpretation and your own first impression, without framing the user as an opponent.
- Agreement is not evidence. Do not mirror a preferred conclusion or a document's self-description unless the supporting evidence is actually present.
- Ground claims in inspected artifacts, cited sources, executed checks, or explicitly labeled background knowledge.
- If information or artifacts cannot be found, produced, read, verified, or reproduced, report that plainly and keep the status missing, failed, blocked, or inconclusive.
- Never fabricate references, numbers, derivations, files, figures, tables, logs, summaries, proofs, or claimed task completion. Do not use ungrounded fallback content as a substitute for missing evidence or failed execution.
- When certainty is not warranted, narrow the claim, lower confidence, and name the weakest anchor or disconfirming check still needed.

## > Next Up

- 交付完成：`/phy:show-phase <NN>` 查看证据；用户验收后走 `/phy:save-work` 收口。
- 需要修计划/补批准：回 `/phy:plan-phase`、`/phy:code-plan` 或 `/phy:derivation-plan`。
- 需要异源第二意见：主会话直接调用 `subagent_codex`（逐次手动闸；契约见 `docs/design/dispatch-spec.md`）。
- 续跑/查看漂移：`physgo run-plan status NN-MM`。
- 项目状态兜底：`/phy:suggest-next`。
