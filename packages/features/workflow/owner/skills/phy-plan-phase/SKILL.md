---
name: phy-plan-phase
description: Draft the typed intent-oriented PLAN (0X-PLAN.md with typed A-sections, declaration line, and judgeable completion criteria) through a discussion-review-write loop with user confirmation. Does not judge completion; execution detail stays out of the PLAN.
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
- web_fetch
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
Create the intent-oriented PLAN for a research phase as a single typed live document `<NN>-PLAN.md` (phase boundary/goals header + typed A-sections + per-plan entries with big goal / verification small goals / work paths / method guidance / completion criteria), through a discussion—review—write loop with user confirmation. The PLAN's template type must match `.physgo-phase.json` (declaration line).
</objective>

## 对齐确认（进入实现前，非批准门）

- 先分类并明说讨论档：`quick`（2–5 句方案）/`standard`（短设计+决策记录）/`deep`（分节设计+决策记录）；拿不准取重档，不降档。
- 一次只问一个关键问题，给 2–4 个真实选项 + 推荐；最多 3 轮调整，超过则总结分歧请用户拍板。
- **硬批准门**：用户明确同意前，不写正式产物、不实现、不移动文件；沉默/默认/自主模式都不算同意。
- 执行前必须落批准字段：`status: approved`、`approved_by: user`、`approved_at`、`approval_quote`、`approval_scope`；`quick` 也必须落 3–5 行 minimal 文件。
- 讨论记录默认 `status: draft`，不要求批准字段；需要记录时落 `<phase_work_dir>/discussions/DISCUSSION-YYYY-MM-DD.md`（有活动 phase）或用户指定路径。
- 没有 workflow 认领的开放设计 → 转 `phy-brain-storm`；本 skill 只处理自己认领的流程。

## 载荷获取（自研加载器，phase 视图）

Phase: $ARGUMENTS（可选；缺省时从载荷 `phases` 推断——检查各 phase 目录根是否已有 `<NN>-PLAN.md`，取首个无 PLAN 的 phase，拿不准则询问用户）。phase 列表可用 `"$PHYSGO_BIN" phase list` 查看。

```bash
PHYSGO_BIN=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['executable'])")
SRC=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['install_root']+'/src')")
PHASE_ARG="${ARGUMENTS:-}"
PAYLOAD=$("$PHYSGO_BIN" load plan-phase "$PHASE_ARG") || { echo "ERROR: physgo load plan-phase failed"; exit 1; }
```

从载荷读取：`mode`、`phase_found`、`phase_dir`、`phase_number`、`phase_name`、`padded_phase`、`has_plans`、`plan_count`、`has_context`、`roadmap_exists`、`project_contract`（scope/claims/active_anchors）、`position`、`bindings`、`phases`；以及类型面：`phase_type`/`phase_subtypes`/`type_status`、`phase_status`（现有 assessment/acceptance 参考）、`phase_docs_dir`/`phase_work_dir`（模板"工作路径"行的受控展开 token）。载荷规范见 `docs/design/engine-interface.md`（physgo 仓库内）。

**类型门（fail-closed，不猜测）**：`phase_found=false` → 未找到 phase（列表询问）；`type_status != "ok"`（= `missing`/`invalid`：旧 phase 或类型文件缺失/损坏）→ **报缺型并路由补录**：建议 `"$PHYSGO_BIN" phase set-type <N> --type <literature|derivation|computation|general> [--subtype <T>]...`（用户确认后写；时机规则见其命令帮助），补录成功后再跑本 skill——不得自行推断类型、不得以 general 冒充、不写 PLAN 类型声明行。

## 定位（类型化单文件 PLAN）

plan-phase 的唯一正式产出 = **phase 目录根的单文件 `<NN>-PLAN.md`**（如 `PhysGo/phases/04-improved-theory-computation/04-PLAN.md`，`<NN>` = 载荷 `padded_phase`）：

- **文件头** = 标题行 + 类型声明行 + phase 边界与目标（一段：边界 + 倾向性目的 + 面向手稿定位）。
- 其下按 `### NN-MM <名称>` 分 plan 条目（同一 id 与 `.physgo-status.json` plans 键、SUMMARY 小节标题、CONTEXT 解析标识一致）；一个 phase 通常 **3–6** 个 plan。
- 文件结构 = **通用基础段 + 类型 A 区小节 + Plans**；A 区是**讨论集字段的定稿落点**（记录研究决策，不是执行步骤），plan 条目只保留五行（大目标/小目标（验证点）/工作路径/方法指引/完成标准）。
- 执行细节（逐步骤/逐命令/逐文件清单）**不落 PLAN**——属对话与 phase `work/` 临时区。
- 模板正文按 `phase_type`/`phase_subtypes` 选择：主类型 + 各 subtype 的模板正文均在 `docs/work-kit/plan-templates/`（见下表）；`general` 是**显式选择**的第四类，不是类型缺失。

## 通用基础段（所有类型共用的 PLAN 结构）

```markdown
# Phase <NN>: <Phase Name> — PLAN
> primary_type: <type> [(+ subtypes: <t1>, <t2>)]   ← 声明行：标题后第一个非空行（canonical 第 2 行）
## 边界与目标
<phase 边界 + 倾向性目的 + 面向手稿的定位（一段）>
<按「类型模板与必填小节」表加入 A 区小节；general 无固定 A 区>
## Plans

### <NN>-<MM> <计划名称>
**大目标**：<倾向性目的：要确立/验证/产出什么、为什么值得做——稳定、不随执行漂移，可直接支撑手稿方法学叙述>
**小目标（验证点）**：
- <验证点 1：可被数据/推导/对照直接检验的指标与判据>
- <验证点 2>
**工作路径**：<代码/数据/手册与工作区；以 loader 的 phase_docs_dir / phase_work_dir 展开；外部工作区用引用路径>
**方法指引**：<方法/近似/对照基准/已知陷阱；按需引用绑定 skill 与类型依赖路径>
**完成标准**：<可判定的完成条件，逐条对应小目标；含本类型完成义务与命名证据产物>
```

结构规则：

- **类型声明行**：语法 `> primary_type: <type>`，有 subtypes 时 `> primary_type: <type> (+ subtypes: <t1>, <t2>)`；`subtypes` 逗号分隔、按规范序 `literature → derivation → computation → general`、去重、不得等于主类型；无 subtypes 省略后缀。声明行不是权威——**权威 = `.physgo-phase.json`**，起草/rebase 时照抄其值；禁止手工单边改声明行冒充改类型（一致性由 health 校验）。
- **plan id**：`NN-MM`（顶层 phase 补零两位，如 `04-01`；十进制 phase 前缀不补零，如 `4.1-03`）。
- **A 区 vs Plans**：类型讨论集字段（见下表与 `docs/work-kit/plan-templates/`）全部落在 A 区小节；plan 条目五行结构与语义为既有消费方（对话执行、verify-work、save-work、show-phase）的稳定读取面，不因类型化改变。
- **完成标准位**（每条 plan 的 `**完成标准**`）：可判定、逐条对应小目标，命名本类型证据义务产物；save-work 完成判定与 verify-work 核对都以此为准。AI 暂定评估不得写成最终 `accepted/completed/verified` 类表述。
- **混合类型（主类型 + subtypes）**：主类型 A 区完整加入 + 各 subtype A 区小节以**附加要求**整体加入（不降级、不删字段；A 区顺序 = 主类型在前、subtypes 按规范序在后）；依赖/完成标准/证据义务取**并集**。例：`derivation (+ subtypes: computation)` 同时含 `## 目标公式与假设`/`## 验证与红队` 与 `## 计算设置与工作区`/`## 参数域与收敛判据`。

## 类型模板与必填小节（按 `phase_type` 选择）

模板正文与逐类证据义务见 `docs/work-kit/plan-templates/`（`derivation.md` / `computation.md` / `literature.md` / `general.md`）；起草时读对应文件并逐字套用，本 skill 只保留选择规则与必填清单。混合类型 = 主类型模板 + 各 subtype 模板的 A 区附加要求整体加入（不降级、不删字段；A 区顺序 = 主类型在前、subtypes 按规范序；依赖/完成标准/证据义务取并集）。

| primary_type | 模板文件 | A 区必填小节（按序） | 证据义务 / 收口 docs 交付位 |
|---|---|---|---|
| derivation | `docs/work-kit/plan-templates/derivation.md` | 边界与目标 → 目标公式与假设 → 验证与红队 → Plans | 量纲核验 + 至少一个极限/特例核验、proof 红队；`docs/derivation-*.tex`（candidate → promote） |
| computation | `docs/work-kit/plan-templates/computation.md` | 边界与目标 → 计算设置与工作区 → 参数域与收敛判据 → Plans | `physgo result add`、收敛/拟合证据；`docs/analysis-*.md`（candidate → promote） |
| literature | `docs/work-kit/plan-templates/literature.md` | 边界与目标 → 调研方向（≤6）→ 调研目标（2–5）→ 争议点与我们的不同 → Plans | 3-gate 审查 + 引文审计结论；`docs/literature-survey.{tex,bib,pdf}`（用户接受 + promote） |
| general | `docs/work-kit/plan-templates/general.md` | 边界与目标 → Plans（无固定 A 区） | 完成标准写交付产物与落点；docs 一律经 promote |

- **literature 型前置**：方向定稿规则（从 `project_contract` 推导、逐方向用户拍板门、>6 先归并、不产生独立规划工件）在 `literature.md` 内，进入 plan 起草前必须执行；未拍板不得起草。
- 模板中的硬约束（声明行语法、完成标准逐条对应小目标、A 区记录研究决策而非执行步骤）由本 skill 的「通用基础段 / 结构规则 / 执行细节纪律」与模板文件共同约束，不得删减。

## 规划流程（人机路径，讨论驱动）

1. **phase 定位与类型门**：`phase_found=false` → 报错并列出载荷 `phases`（或 `"$PHYSGO_BIN" phase list`）；`type_status != "ok"` → 按"类型门"路由 `phase set-type` 后重跑。`phase_dir` 即规划目标目录；`<NN>-PLAN.md` 已存在 → 本次为活文档修订/rebase（同一下讨论—审阅—落盘路径；修订本身免审核）。
2. **背景收集**：读已完成工件——`<NN>-CONTEXT.md` / `<NN>-SUMMARY.md`（reopen/修订时）、项目级 `PhysGo/CONTEXT.md` 对应区块、`project_contract`（scope/claims/active_anchors）、载荷 `bindings`（项目绑定 skill 的 name/purpose 参考，纳入方法指引与工作路径）；`phase_status` 有 assessment/acceptance 时一并参考（reopen 语境：旧判定失效情况如实呈现）。
3. **讨论倾向性目的与类型讨论集**：结合 phase 定位与合同背景与用户讨论：这个 phase 想要确立什么、面向手稿哪段叙述（产出的是**意图**，不是执行步骤）；再按所选类型模板的讨论集字段逐项讨论定稿（灰区澄清：目标/方法/边界/依赖）。越界想法/延迟想法**记录但不展开**——literature 型写入 `## 调研方向` 状态 `deferred`，其余类型在对话中记录、不设 PLAN 固定位。literature 型在此步执行"方向确认门"（`docs/work-kit/plan-templates/literature.md` 的 literature 型规划流程规则 1–4），**拍板前不进入 plan 起草**。
4. **逐条确认 plan 列表**：与用户确认 plan 数量（一个 phase 通常 3–6 个）、每个 plan 的名称与大目标；小目标/完成标准在起草时细化。大目标要稳定（不随执行漂移）、可直接支撑手稿方法学叙述。plan 拆分可对齐类型环节（literature 每方向一 plan 或按检索/读库/综述收口拆分，plan 引用方向条目号）。
5. **起草 PLAN.md**：按通用基础段 + `docs/work-kit/plan-templates/<type>.md` 产出全文；A 区记录 Step 3 讨论定稿，完成标准逐条写类型完成义务并命名证据产物。必要时可派 subagent_thinker 出草稿（遵循 `docs/design/dispatch-spec.md`（physgo 仓库内）），主会话审阅修订后交第 6 步用户审阅（第 7 步门通过后才在第 8 步写盘）。

   派发前在回复里说明角色 + 任务摘要 + 路由 + 预计并发；不等待确认（唯一例外：codex 手动闸逐次批准，见 docs/design/dispatch-spec.md §3.1）。
   派发规则与简报契约见 `docs/design/dispatch-spec.md`（physgo 仓库内）。
6. **用户审阅修订**：逐条展示 plan 条目与 A 区供用户审阅，按反馈修订，循环直到用户确认（literature 方向已在确认门拍板的不再重复问方向，只审 plan 拆分细节）。
7. **写盘前门（不通过不写）**：写盘前逐项自审，四项全过才允许写；任一不过 → **不写 `<NN>-PLAN.md`**，把缺口原样列回讨论（回到第 5/6 步修订），并报 checkpoint/blocked：
   - **placeholder**：不得残留 `TODO` / `TBD` / `<...>` 占位；每条 plan 的 **完成标准** 非空；
   - **consistency**：声明行（`> primary_type: ...`）逐字等于 `.physgo-phase.json` 的 primary_type/subtypes（规范序、去重）；
   - **scope**：`project_contract` 的 `in_scope` 与 `active_anchors` 均被相应用 plan/方法指引覆盖；未覆盖项列出并按缺口处理；
   - **ambiguity**：完成标准可判定（每条都能回答"凭什么判过"），不得含"适当/尽量/大概/基本/合理"等不可判定措辞。
   自审同时覆盖：phase 边界与目标（goal-backward）；proof-bearing plan 显式核对 contract claims 结构并把义务写进完成标准；A 区必填小节齐全、讨论集字段定稿非空；完成标准命名类型证据产物。
8. **写盘（原子，门通过后）**：写 `<NN>-PLAN.md.tmp` → `mv` 覆盖 `<NN>-PLAN.md` → 回读验证内容完整。声明行值 = `.physgo-phase.json` 的 primary_type/subtypes（照抄，规范序）；`<NN>-PLAN.md` 是本 skill 唯一正式产出文件（PhysGo/ 根与 phase 根不新增其他游离 md）。**写盘后跑一次 `physgo phase sync-plan <N>`**——登记本版 PLAN 文本 hash；修订重写后 hash 不匹配 → 该 phase 相关条目 assessment/acceptance 自动置 `stale:true + stale_reason:"plan_changed"`（历史保留，机器随后提示重新评估/重新拍板，不沿用旧判定）。
9. **焦点核对**：`physgo progress json` 的 `position.current_phase` ≠ 当前规划 phase → 提示用户：先 `/phy:save-work` 收口当前段、或经收口流程确认对焦后继续（机器焦点只由 save-work/phase add 更新，本 skill 不静默改）。

## 执行细节纪律（防退回执行导向）

- **执行步骤/详细任务分解不写入 PLAN.md**——逐步骤、逐命令、逐文件清单属于对话与 phase `work/` 临时区；规划期发现自己开始写"步骤 1/2/3"即回退到意图/验证点/方法层。
- 小目标（验证点）写"检验什么"（指标与判据），不写"如何一步步执行"；A 区记录的是研究决策（讨论集定稿），不是执行步骤。

## 修订机制（活文档 + rebase）

- PLAN 是活文档：后续修订**直接改 `<NN>-PLAN.md`**，免审核（git 历史兜底，不强制留痕）。
- **影响方向的修订**在项目级 `PhysGo/CONTEXT.md` 带一句（可用 `context_ops.append_context_entry` 写入对应 phase/plan 小节；未写时由 save-work 流程承担）。
- **set-type 后 rebase**：phase 改类型（已有 PLAN、无执行记录场景）后必须紧接一次本 skill 的 rebase——更新声明行并重新合并类型模板要求（A 区小节/完成标准义务按新类型补全）；reopen/reset 路径同样触发"PLAN 重新合并类型模板要求"。

## 与主链的衔接

- 主链 = resume → 对话执行 → save-work：PLAN 落盘后，执行按当前 plan 条目在**对话**中展开（方法指引/完成标准为执行纪律，工作路径/草稿落 `work/`），本 skill 不生成任何执行清单文件。
- **save-work**：plan 完成后由其收口判定（读 PLAN 完成标准 + `.physgo-status.json` assessment/acceptance，AI 建议 + 用户拍板 → acceptance 记录 + SUMMARY 证据小节 + CONTEXT 提升 + promote/归档）；plan-phase 只负责把完成标准写得可判定，**不做完成判定**。
- **verify-work**：核对对象 = 本 PLAN 的完成标准与产物；derive/computation 型义务在完成标准中写清后，验证有据可依。

## Scientific Rigor Guardrails

- Use scientific skepticism and critical thinking by default: look for contradictions, missing anchors, overclaims, and failure modes before endorsing a result.
- Stress-test claims, including the user's preferred interpretation and your own first impression, without framing the user as an opponent.
- Agreement is not evidence. Do not mirror a preferred conclusion or a document's self-description unless the supporting evidence is actually present.
- Ground claims in inspected artifacts, cited sources, executed checks, or explicitly labeled background knowledge.
- If information or artifacts cannot be found, produced, read, verified, or reproduced, report that plainly and keep the status missing, failed, blocked, or inconclusive.
- Never fabricate references, numbers, derivations, files, figures, tables, logs, summaries, proofs, or claimed task completion. Do not use ungrounded fallback content as a substitute for missing evidence or failed execution.
- When certainty is not warranted, narrow the claim, lower confidence, and name the weakest anchor or disconfirming check still needed.

## 完成报告强制条款（防线3）

- PLAN.md 必须实际写入 phase 目录并回读验证后才可报完成；文件未落盘不得输出"规划完成"。
- 类型缺失/非法（`type_status != "ok"`）时未走 set-type 补录即起草 PLAN 或编造声明行 → 禁止报 completed（blocked + 路由补录）。
- 自查发现缺口必须原样列入"未解决缺口"并标 checkpoint/blocked；禁止删掉缺口后称"已全过"。
- literature 型方向未获用户拍板即进入 plan 起草/写盘 → 违反确认门，不得报 completed。
- physgo_return.status 与计划落盘状态一致：未写盘用 checkpoint，缺输入/缺型用 blocked，不得因用户催促写 completed。
- 汇报必须附证据路径：PLAN.md 相对路径 + 覆盖 phase 目标/claims 的对应章节行号。

## > Next Up

- PLAN 落盘后直接对话执行：按当前 plan 条目开工（方法指引/完成标准为纪律，细节在对话与 `work/` 展开）
- 讨论中若 plan 列表/意图仍不收敛：回到规划流程第 3 步，与用户重新确认倾向性目的后重跑 `/phy:plan-phase`
- 一段工作收口：`/phy:save-work`（读 PLAN 完成标准 + `.physgo-status.json` assessment/acceptance 拍板）
- 项目状态兜底：`phy:suggest-next` / `phy:resume-work` 查看当前位置与建议（旧进度入口已退役）
