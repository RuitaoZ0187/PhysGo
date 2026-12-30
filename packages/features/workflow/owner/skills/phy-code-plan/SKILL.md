---
name: phy-code-plan
description: Turn a code goal (feature, port, refactor, performance, bugfix) into an approved, testable CODE-PLAN with a Function Contract, a physics-literature-code three-way map, an unknown/decision ledger, fidelity and minimal-change contracts, a verification plan, resource feasibility, chunks, and stop/NO-GO rules; records explicit user approval and phase-PLAN criterion alignment before implementation. Use when changing, porting, or restructuring code, or when defining the code contract first. Excludes brainstorming, derivation planning, phase planning, and code review.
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
把代码目标（功能/移植/重构/性能/修复）写成一份可判定、可批准、可审查的 `CODE-PLAN.md`：先定 Function Contract 和“物理操作 ↔ 文献锚点 ↔ 代码位置 ↔ 验证”三方映射，再列 Unknowns/Assumptions/Decisions、Fidelity/Performance、最小修改契约、验证计划、资源可行性、chunks 与 Stop/NO-GO。本 skill 只规划：不写实现、不改生产代码、不写 assessment/acceptance；phase 级 scope 以 `<NN>-PLAN.md` 为准。
</objective>

## 载荷获取（自研加载器，phase 视图）

Phase: $ARGUMENTS（可选；缺省时取载荷 `position.current_phase`；有歧义则询问用户）。

```bash
PHYSGO_BIN=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['executable'])")
PHASE_ARG="${ARGUMENTS:-}"
PAYLOAD=$("$PHYSGO_BIN" load code-plan "$PHASE_ARG") || { echo "ERROR: physgo load code-plan failed"; exit 1; }
```

从载荷读取：`phase_found`、`phase_dir`、`phase_number`、`padded_phase`、`phase_type`/`phase_subtypes`/`type_status`、`has_plans`、`plans_declared`、`plan_parsed`、`phase_status`、`project_contract`、`position`、`phase_work_dir`/`phase_docs_dir`；再直读 `<phase_dir>/<padded_phase>-PLAN.md` 取本 `NN-MM` 小节的 scope 与 `**完成标准**`（`C*` 编号）。

## 定位与类型门（fail-closed）

- 本 skill 服务 `computation` 能力。类型适用按 [规范 03 §4.1](../../docs/specs/03-mixed-type-merge-rules.md)：`phase_type == "computation"` **或** `"computation" in phase_subtypes`（两者地位相同）。主类型仍决定正式交付形态——本 skill 的正式产物固定为 `work/code/...`，不改变混合 phase 的 `docs/` 交付名。
- `phase_found=false` → 列出载荷 `phases` 并询问；`type_status != "ok"` → 报缺型并让用户确认后跑 `"$PHYSGO_BIN" phase set-type <N> --type computation [--subtype ...]`，补录后重跑；不满足上述适用条件 → blocked，回 `/phy:plan-phase` 或用户改类型。不得猜类型、不得以其他类型冒充。
- 副类型的合并要求（依赖/完成标准/证据并集）按规范 03 §4/§6 执行；本 skill 只补 computation 能力的检查与证据，不裁剪主类型要求。
- `has_plans=false` 或 PLAN 无目标 `NN-MM` 小节或该小节无可用 `C*` 完成标准 → blocked：先 `/phy:plan-phase` 把 scope 与完成标准写成可判定形式（assessment 的 `criterion_id` 只能取 PLAN 声明的 `C*`）。
- 目标 `NN-MM` 必须在载荷 `plans_declared` 中；不在 → blocked，不新建 PLAN 未声明的 plan 键。
- 唯一正式产物：`<phase_work_dir>/code/<dir_name>/CODE-PLAN.md`；多 plan 程序另写 `<phase_work_dir>/code/PROGRAM-CHARTER.md`。`phase_work_dir` 只取载荷值，禁止写死 `PhysGo/phases/...`；载荷 `phase_work_dir` 为空 → blocked，先补 phase 的 `work/` 骨架。
- `dir_name = <plan_key>` 或 `<plan_key>-<slug>`；`plan_key` = canonical `NN-MM`，是 PLAN/assessment/close/`--accept-gaps` 的唯一键；slug 只用小写字母/数字/连字符，只用于目录展示。frontmatter 固定 `plan: NN-MM`、`dir_name: ...`，两者前缀必须一致。

## 计划档位与对齐确认（非批准门）

- 按改动面/不可逆性/复核要求定 `mode`：`quick` = 单文件、<30 分钟、可逆、无生产影响；`standard` = 多文件/接口变更/数据或构建影响；`deep` = 不可逆/生产/发表/跨会话/数值硬门。
- 需要“失败检查例外”（重构/移植/性能/纯文档）时不得用 `quick`：升级 `standard`，例外须经 plan review 确认。
- 一次只问一个决定；问题、选项、取舍、决定落 §3 或对话，不另建游离工件。
- 用户明确同意前不写 `status: approved`；沉默、默认、自主模式不算同意。
- `quick` 也必须有 3–5 行 minimal `CODE-PLAN.md`（含完整批准字段与 5 项 checklist），不能只在对话或 `CODE-LOG.md` 里留批准；否则 execute 启动前没有可检查的 approved 文件。

## 计划流程

1. **读证据**：读最近的 `LOGIC-MEMORY.md`（存在时；参数入口/只读区/危险操作）、phase PLAN 的 scope/完成标准、文献 notes 与参考实现、现有代码、构建/测试命令、机器与数据约束。允许只读探针/小实验理解参考实现，结果写入三方映射或决策记录；不改生产代码。
2. **Function Contract（§1）**：写物理量/观测、目标 regime 与精度、必需模式/参数/输出 schema、什么算“正确”（可判定）、明确不做。不可判定 → 停，问用户或先设计判别实验；Function Contract 未完成不进入 chunks。
3. **Three-way Map（§2）**：每行 = 物理操作/量 ↔ 文献锚点 ↔ 代码位置（文件:函数/子程序）↔ 验证方式 ↔ 状态。文献锚点用版次/页码/公式号/章节/URL，**不用行号**；写明最低可追溯级别；文献没写 → `UNKNOWN`，不猜。
4. **phase PLAN 对齐**：把该 plan 的每条 `C*` 原样映射到 Code chunk 与证据期望（§1 的 `phase PLAN criterion ↔ Code chunk` 表）。scope 不一致、criterion 缺失、需要扩/缩 scope → 标 `CONFLICT`，停，回 `/phy:plan-phase` 或用户；不静默扩缩、不把 CODE-PLAN 变成第二个 PLAN。
5. **Unknowns / Assumptions / Decisions（§3）**：每行 id、类型（`UNKNOWN`/`ASSUMPTION`/`DECISION`）、内容、文献依据、判别测试/处理、`supersedes`。`UNKNOWN` 必须问用户、读参考或设计判别测试；`DECISION` 必须有证据、日期、`supersedes`；cap 类语义反转必须留痕。禁止“合理默认”静默通过。
6. **Fidelity 与最小修改**：§4 先写 Fidelity Contract（同一物理量/归一化/单位/符号/算子内容/边界条件 + 验证锚：ED/极限/逐字节/统计），再写 Performance Contract（只在 Fidelity 通过后优化）。§5 列允许改的文件/函数、禁止改（f90/data/冻结内核/生产树/无关格式）、反防御规则（每个新增 guard/fallback/配置必须对应真实失败 + 测试）、回滚/备份。
7. **Verification Plan（§6）**：每个改变物理行为的 chunk 先跑一个会失败的物理检查，再改到通过；不能验证的块不执行。四类例外必须写进 plan 并由 review 确认：重构 → characterization/逐字节/接口基线；移植 → 参考实现对照/逐字节/已知锚；性能 → 阈值断言/基线 benchmark；纯文档或格式 → lint/compile。写明物理锚、代码检查、证据落点。
8. **Resource Feasibility 与 Stop/NO-GO（§7/§9）**：按任务实际约束（内存/墙钟/core-h/数据规模）写估算/测量方法与停止条件，不套固定阈值或工具；写超过条件后停、回 plan/用户、记录 NO-GO 的路径。
9. **Chunks 与多 plan 程序（§8）**：每行一个可独立验证的改动（change、Function Contract 项、先跑的失败检查、verify、rollback、status）。同一程序有 ≥2 个 plan（或 `code/` 已有兄弟 plan、共享内核/数据/目标）→ 先写 `<phase_work_dir>/code/PROGRAM-CHARTER.md`：Goal/Why、Non-goals、Target literature、Success/NO-GO、Undisclosed items、Sub-plan map、Global decision log；子 plan 引用 charter；charter 变更重新确认；旧 plan 标 `superseded`，不静默删除。
10. **原子写盘**：写 `CODE-PLAN.md.tmp` → `mv` 覆盖 → 回读验证九章完整、无占位符残留。写盘前自审：每条 `C*` 有映射；每个 `UNKNOWN` 有处理、每个 `DECISION` 有证据与 `supersedes`；每个 chunk 有失败检查或计划内例外；停止条件可执行；scope 未越出 phase PLAN。

## CODE-PLAN 模板（standard/deep）

```markdown
---
plan_version: 1
plan: 04-02
dir_name: 04-02-beta-scan
mode: standard
status: draft
approved_by: ""
approved_at: ""
approval_quote: ""
approval_scope: ""
---
# CODE-PLAN 04-02 — <名称>

## 1. Function Contract
- 物理量/观测：
- 目标 regime / 精度：
- 必需模式/参数/输出 schema：
- 什么算“正确”（可判定）：
- 明确不做：

### phase PLAN criterion ↔ Code chunk
| phase PLAN criterion | criterion 原文（摘录） | Code chunk(s) | 证据期望 |
|---|---|---|---|
| C1 | <PLAN 完成标准原文> | chunk-1 | <命令/产物/锚点> |

## 2. Three-way Map（物理操作 ↔ 文献锚点 ↔ 代码位置 ↔ 验证 ↔ 状态）
- 最低可追溯级别（版次/页码/公式号/章节/URL）：
| 物理操作/量 | 文献锚点（版次/页码/公式号/章节/URL） | 代码位置（文件:函数/子程序） | 验证方式 | 状态 |
|---|---|---|---|---|

## 3. Unknowns / Assumptions / Decisions
| id | 类型 | 内容 | 依据 | 判别测试/处理 | supersedes | 日期 |
|---|---|---|---|---|---|---|

## 4. Fidelity vs Performance
### Fidelity Contract
- 同一物理量/归一化/单位/符号/边界条件：
- 验证锚（ED/极限/逐字节/统计）：
### Performance Contract
- 目标成本/精度：
- 只允许在 Fidelity 通过后优化：

## 5. Minimal-change Contract
- 允许改的文件/函数：
- 禁止改（f90/data/冻结内核/生产树/无关格式）：
- 反防御规则（新增 guard/fallback/配置须对应真实失败 + 测试）：
- 回滚/备份：

## 6. Verification Plan
- 失败检查先行（每 chunk 先跑一个会失败的物理检查）：
- 例外类别与替身证据（重构/移植/性能/纯文档）：
- 物理锚 / 代码检查：
- 证据落点：

## 7. Resource Feasibility（任务特定）
- 实际约束（内存/墙钟/core-h/数据规模）：
- 估算/测量方法：
- 停止条件（超过即停/回 plan）：
- 当前实测或估算：

## 8. Chunks
| # | change | Function Contract 项 | 失败检查（先跑） | verify | rollback | status |
|---|---|---|---|---|---|---|

## 9. Stop / NO-GO
- 任务特定停止条件：
- 触发后回 plan / 用户 / 记录 NO-GO：
```

## quick：minimal CODE-PLAN（正文 3–5 行 + 完整 frontmatter）

`quick` 用第一行承载 `C*` 映射（不另建表）；frontmatter 字段同 `standard`/`deep`，必须含完整批准字段。`standard`/`deep` 必须有完整的 `phase PLAN criterion ↔ Code chunk` 映射表。

```markdown
## Minimal plan（5 项 checklist）
- 目标与判据：<phase PLAN 的 C* → 可判定判据>
- 改动面与不做：<允许改的文件/函数>；不做：<边界>
- 失败检查或例外：<先跑的命令/预期失败，或四类例外之一 + 替身证据>
- 验证与通过判据：<命令/exit code/关键输出>
- 回滚与停止条件：<回滚方式；触发停止的条件与去向>
```

## 批准门（§1.1）

CODE-PLAN frontmatter 必须包含：

```yaml
status: approved
approved_by: user
approved_at: 2026-12-05T00:00:00+08:00
approval_quote: "<用户明确同意时的原话，逐字或最小摘录>"
approval_scope: "<批准的是哪一版/哪些块>"
```

- 只有用户明确同意才写 `approved`；主代理只能**代记**，不能代批；子代理不能批准。不得在用户同意前写 `approved`，也不得事后补 quote。
- `status`、`approved_by`、`approved_at`、`approval_quote`、`approval_scope` 任一缺失或为空 → execute 必须 `blocked`，不写任何产物。
- 批准后 scope/Function Contract/chunks 变化 → 回到 `status: draft`，旧 `approved_at` 失效，重新向用户确认；不得夹带。

## Plan Review Gate

- `standard`/`deep`：execute 前必须由 `/phy:code-review --plan`（写 `<phase_work_dir>/code/<dir_name>/CODE-REVIEW.md` 的 `## Plan Review`，verdict `approve`）或独立 reviewer（报告 `<phase_work_dir>/reviews/<plan_key>-plan-review-YYYY-MM-DD.md`，须含 `verdict: approve`）审一次。
- `quick`：不强制独立 review，但 5 项 checklist 必须齐全，execute 启动时逐项复核。
- review 结论 `revise` → 改 plan、重新批准、重审；`blocked` → 停，缺什么补什么。review 只出结论，不批准 plan。

## 与 phase PLAN / assessment 的衔接

- phase PLAN 管 scope/验收；CODE-PLAN 管执行细节。只引用 PLAN 的 `C*`，不改写。
- 本 skill 不写 assessment、不写 acceptance；assessment 由 execute（暂定）与 `/phy:code-review --code`（最终）写，键一律用 canonical `plan_key`，`criterion_id` 一律用 PLAN 的 `C*`。

## Scientific Rigor Guardrails

- Use scientific skepticism and critical thinking by default: look for contradictions, missing anchors, overclaims, and failure modes before endorsing a result.
- Stress-test claims, including the user's preferred interpretation and your own first impression, without framing the user as an opponent.
- Agreement is not evidence. Do not mirror a preferred conclusion or a document's self-description unless the supporting evidence is actually present.
- Ground claims in inspected artifacts, cited sources, executed checks, or explicitly labeled background knowledge.
- If information or artifacts cannot be found, produced, read, verified, or reproduced, report that plainly and keep the status missing, failed, blocked, or inconclusive.
- Never fabricate references, numbers, derivations, files, figures, tables, logs, summaries, proofs, or claimed task completion. Do not use ungrounded fallback content as a substitute for missing evidence or failed execution.
- When certainty is not warranted, narrow the claim, lower confidence, and name the weakest anchor or disconfirming check still needed.

## 代码真实性强制条款（防线2）

- Function Contract/Three-way Map/`C*` 映射未完成不得报“计划完成”；不得用“合理默认”填空后继续写 chunks。
- 文献锚点必须真实可查；不得编造版次/页码/公式号/章节/URL，也不得用行号冒充稳定锚点。
- phase PLAN 的 `C*` 必须逐条来自 PLAN 原文；缺项或 scope 冲突标 `CONFLICT` 并停，不得静默扩缩或改写 criterion 文字。
- `quick` 也必须落盘 3–5 行 minimal plan；批准字段不完整不得写 `approved`，不得以对话记忆替代文件。
- 本 skill 不写实现、不改生产代码、不写 assessment/acceptance；只读探针结果必须能在 plan 中追溯。
- 汇报必须附 `CODE-PLAN.md` 实际路径、`plan_key`、`dir_name` 与失配/未决项；未落盘不得报 completed。

## > Next Up

- 尚未获用户明确同意：先向用户确认并把 `status: approved` + 四个批准字段写入 CODE-PLAN，再进入 review/execute；沉默不算同意
- `standard`/`deep`：先 `/phy:code-review --plan` 过 plan review gate；`approve` 后才 `/phy:code-execute`
- `quick`（或已完成 plan review）：`/phy:code-execute` 按 chunk 开工
- review 判 `revise`：回 `/phy:code-plan` 修订并重新确认批准，再重审
- 项目状态兜底：`phy:suggest-next`
