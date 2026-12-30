---
name: phy-show-phase
description: Dual-mode read-only inspector — deep single-phase view (artifacts, typed plan status, results with evidence) or whole-project review for revision and manuscript writing. Output is dialogue-only; changes go through reset-phase.
user-invocable: true
---
## Command Requirements

Command YAML rules. Use this YAML. Closed schema; no extra keys. Strict booleans only; omit empty optional fields. `command_policy` (`schema_version: 1`) is the typed additive wrapper: its list fields are string lists, dotted suffix lists, and context modes are `global` / `projectless` / `project-aware` / `project-required`; when present it controls intake, supporting-context routing and managed outputs. `allowed_tools` is a tool-name list; `requires` supports only `files`; `agent` must be a canonical agent label; `project_reentry_capable` is boolean and requires `context_mode: project-required`. User-visible terminals that expect later action must end with `## > Next Up` and include concrete `physgo` commands and `phy:suggest-next` for project-backed recovery.

```yaml
context_mode: project-required
project_reentry_capable: false
allowed_tools:
- file_read
- shell
- search_files
- find_files
requires:
  files:
  - PhysGo/state.json
command_policy:
  schema_version: 1
  supporting_context_policy:
    project_context_mode: project-required
    project_reentry_mode: disallowed
    required_file_patterns:
    - PhysGo/state.json
```

<objective>
双模式只读检视：带参 = 单 phase 深看（产物清单 / PLAN 条目完成状态 / SUMMARY 结果与证据 / 工作历史 / 类型与约定），无参或 `--all` = 全项目回顾（逐 phase 对照计划完成标准与结论证据/未完成项 + 可选方法学脉络，承接全项目回顾职责——评审仅对话，不落盘）。检视口径以机器权威为准：PLAN 条目状态读 `.physgo-status.json`（assessment vs acceptance，stale 不算），类型读 `.physgo-phase.json`，均经 `physgo load`；SUMMARY/CONTEXT 只作人读镜像与证据指针。全程不写任何文件。
</objective>

## 定位

- 模式 1（单 phase 深看）= 一个 phase 的全工件深检；模式 2（全项目回顾）= 跨 phase 的"计划 vs 结论/未完成项"对照，用于阶段评审、修订讨论与手稿写作准备。
- **机器权威口径**：完成状态不由 CONTEXT 指针/SUMMARY 小节推断，而由 `.physgo-status.json` 字段判定：
  - 条目有效拍板 = `plans.<id>.acceptance.accepted_by_user == true` 且 `stale != true`；
  - `assessment`（非 stale）只表示 AI/机械暂定评估，**不等于用户拍板**；
  - 呈现必须区分"AI 认为通过"（assessment.status=pass 未拍板）与"用户已拍板"（有效 acceptance），stale 不算有效。
- 与 `phy:suggest-next` / `phy:resume-work` 的分工：后者 = 会话内浅层"现在在哪/下一步"；本 skill = 深看（单 phase）与全项目回顾（模式 2），均为只读对话输出。
- **归档 phase 只读展示（Part6）**：载荷/机器字段含归档信息时，展示 `archived` 的 `verified`/`unverified`/`unaccepted`/`restored` 状态、归档包指针（`archived`/`archive_ref`/`archived_phases` 等）、摘要与 restore 提示；**不得把归档轻桩/归档摘要当作 accepted/evidence/PLAN 原文**；默认不展开归档原文、不读 `archived/` 与 work 正文；归档焦点只读（不给出普通写动作）。旧项目无归档字段行为不变。
- **只读铁律**：两个模式均不写任何文件（含 `.physgo-phase.json` / `.physgo-status.json` / SUMMARY / CONTEXT）；跨会话保存走 `/phy:save-work`，修订走 `/phy:reset-phase`。

## 模式判定

- `$ARGUMENTS` 为空、`--all` 或 `all` → **模式 2（全项目回顾）**。
- 数字或 phase 查询（`04` / `2.1` / `01`）→ **模式 1**；`04-03` 形式自拆为 phase `04` + 聚焦 plan `03`。

## 模式 1：单 phase 深看

### 载荷获取

Phase: $ARGUMENTS（如 "3" / "2.1" / "01" / "04-03"）

```bash
PHYSGO_BIN=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['executable'])")
ARG1="${ARGUMENTS%% *}"
case "$ARG1" in
  *-*) PHASE_KEY="${ARG1%%-*}"; FOCUS_PLAN="${ARG1#*-}" ;;   # "04-03" → phase 04 + 聚焦 plan 03
  *)   PHASE_KEY="$ARG1";    FOCUS_PLAN="" ;;
esac
PAYLOAD=$("$PHYSGO_BIN" load show-phase "$PHASE_KEY") || { echo "ERROR: physgo load show-phase failed"; exit 1; }
```

从载荷读取：`phase_found` / `phase_dir` / `phase_number` / `phase_name` / `padded_phase` / `has_plans` / `plan_count` / `has_context`、`mode` / `roadmap_exists` / `position` / `phases`（报错时供选择）、`convention_lock` / `project_contract`，以及机器字段：`phase_type` / `phase_subtypes` / `type_status`（`.physgo-phase.json`）、`phase_status`（`.physgo-status.json` 全量 + `file_status`）、`phase_docs_dir` / `phase_work_dir`（受控路径 token）。`phase_status == null` 或 `file_status == invalid` = `.physgo-status.json` 损坏（fail-closed，不呈现猜测状态）→ 提示 `/phy:health`。

### 检视流程

1. **phase 定位**：`phase_found=false` → 报错并列出载荷 `phases` 供用户选择后退出。
2. **产物清单**：列出 `PhysGo/<phase_dir>/` 目录内容（受控子目录用 `phase_docs_dir` / `phase_work_dir`）：
   - `0X-PLAN.md`：存在性 = `has_plans`；条目数以文件内 `### NN-MM` 标题数为准；
   - `0X-CONTEXT.md`：存在性 = `has_context`；`0X-SUMMARY.md`：直查文件存在性；
   - `docs/`：只列经 promote 的交付文件名（tex/md 报告名），不读内容；
   - `work/`：只报存在与文件数，不列文件名、不读内容。
3. **PLAN 条目状态（机器判定）**：读 `0X-PLAN.md` 各 `### NN-MM` 条目（大目标 + 完成标准），逐条对照载荷 `phase_status.plans`：
   - 有效 acceptance（accepted_by_user=true 且非 stale）→ **完成（用户已拍板，accepted_at）**；
   - 仅有 assessment 且非 stale → **AI/机械暂定评估**（status=pass 呈现为"AI 认为通过，待用户拍板"；fail/inconclusive 呈现结论方向），附 source 与 evidence 指针；
   - assessment 或 acceptance 带 `stale: true` → **已失效**（经 reopen / set-type 等触发，需重新评估或重新拍板），如实标注；
   - 无记录 → **未开始/无收口记录**。
   - SUMMARY 小节 / CONTEXT 提升指针只作人读交叉核对：与机器字段分叉（如 SUMMARY 有"完成"小节而 status 无有效 acceptance）→ 报告为分叉提示，建议 `/phy:health`，**不当作完成判定依据**。
   - 类型缺失（`type_status=missing`）→ 呈现提示 `physgo phase set-type <N> --type <T>` 补录；`type_status=invalid` → 提示 `/phy:health`。
   - 带 `FOCUS_PLAN` 时重点展开该 plan 条目（完成标准 vs 证据逐条对照）。
4. **结果摘要**：读 `0X-SUMMARY.md`（存在时）：各 plan 小节结论 + 证据段（证据路径/归档指针）；无 SUMMARY → 如实标注"SUMMARY 缺失（人读镜像/证据工件缺失）"——phase 完成真值以载荷 `phase_completed` 为准，不因缺 SUMMARY 判未完成。
5. **工作历史**：`0X-CONTEXT.md` 尾部最近 3–5 条（已完成 plan 时间线）；项目级 `PhysGo/CONTEXT.md` 该 phase 区块的进行中条目（日期 + 干了什么 + 关键结论 + 证据路径）；CONTEXT.md 缺失 → 如实报告，不得编造。
6. **约定变更**：`"$PHYSGO_BIN" convention list` 输出 `locked` / `unlocked_keys` / `custom_conventions` / `conventions_md_exists`；直读 `PhysGo/CONVENTIONS.md` Convention Lock 区比对——机器行与 lock 不一致、或 lock 有值而 CONVENTIONS.md 缺失 → 列出差异项；本 skill 只读不修，修复经 `physgo convention set`（用户拍板后）或 `/phy:health`。
7. **输出**：结构化报告（phase 头含类型 → 产物清单 / PLAN 条目状态 / 结果摘要 / 工作历史 / 约定变更五段，每条结论附证据路径），结尾提示下一步。

## 模式 2：全项目回顾

**对话输出，不落盘**（不生成任何落盘报告文件）；纯只读。职责 = 逐 phase 检视计划/执行/结论/未完成项（原全项目回顾职责承接），供阶段评审、修订讨论与手稿写作准备。

### 数据收集

```bash
PHYSGO_BIN=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['executable'])")
PAYLOAD=$("$PHYSGO_BIN" load project) || { echo "ERROR: physgo load project failed"; exit 1; }
```

取 `phases`（全部 phase 目录名，数字序）+ `position`（最新焦点）；phase 列表也可用 `"$PHYSGO_BIN" phase list`。

### 回顾流程

1. **逐 phase 对照**（按数字序逐个做；确需并行时遵循 `docs/design/dispatch-spec.md`（physgo 仓库内）按角色派发，由主会话编排汇总。派发前在回复里说明角色 + 任务摘要 + 路由 + 预计并发；不等待确认，唯一例外是 codex 手动闸逐次批准，见 docs/design/dispatch-spec.md §3.1。）：
   - `"$PHYSGO_BIN" load show-phase "<N>"` 取机器字段（`phase_type` / `type_status` / `phase_status`——拍板与待拍板口径同上）；
   - 读 `0X-PLAN.md`：各 plan 大目标 + 完成标准；
   - 读 `0X-SUMMARY.md`：各 plan 小节结论 + 证据；对照——机器 `phase_completed=false`（有未拍板/失效条目）→ **未完成**；SUMMARY 无小节 = 人读镜像缺失，独立标注（不改变完成真值）；完成标准中的验证点在 SUMMARY 证据中未覆盖 → 标注缺口；
   - 读 `0X-CONTEXT.md`（已完成 plan 要点）与项目级 `PhysGo/CONTEXT.md` 该 phase 区块（进行中条目）；
   - 缺文件的 phase 如实标注"缺 PLAN/SUMMARY/CONTEXT"，不脑补。
2. **汇总**：
   - 已完成 phase（机器 `phase_completed=true`，载荷字段——单一完成真值）→ 每个一句结论；SUMMARY 缺失/分叉独立标注（镜像问题，不改变完成真值）；
   - 进行中 phase → 焦点（`position`）+ 进行中 plan 及最近条目 + 待拍板项（assessment 存在未拍板）；
   - 未完成事项主线 → 项目级 `PhysGo/CONTEXT.md` `## 总览` + STATE.md `## Pending Todos`。
3. **方法学梳理（可选，用户要求时才做）**：从各 phase 类型、PLAN 大目标与 SUMMARY 结论提炼研究脉络（供 `/phy:tex-write` 写作准备与阶段评审）。回顾输出用于对话讨论，不落盘；docs 只保存经人工接受的正式交付。
4. **输出**：全项目回顾报告（逐 phase 对照 + 汇总 + 可选方法学脉络，每条结论附证据路径），结尾提示下一步。

## 纪律

- 完成/待拍板判定以 `.physgo-status.json` 机器字段为准（stale 不算），人读镜像分叉只报告（/phy:health），不得以 SUMMARY/CONTEXT 自述充当拍板证据。
- 只读铁律：任何模式下不得写文件（含落盘报告）；需要保存/修订 → `/phy:save-work` / `/phy:plan-phase` / `/phy:reset-phase`。
- 每个进度/结论必须附证据路径（相对路径 + 锚/行号）；无证据的声明不得输出为"已确认"。
- 工件缺失（CONTEXT.md / 0X-PLAN.md / 0X-SUMMARY.md / 机器元数据）必须如实标注缺失/损坏状态，禁止编造或补写占位内容。
- 完成报告状态与事实一致：机器字段读齐且证据在档才报完成态；phase 未找到 / 载荷失败用失败态，工件缺失用阻塞/未完态，不得美化。

## Scientific Rigor Guardrails

- Use scientific skepticism and critical thinking by default: look for contradictions, missing anchors, overclaims, and failure modes before endorsing a result.
- Stress-test claims, including the user's preferred interpretation and your own first impression, without framing the user as an opponent.
- Agreement is not evidence. Do not mirror a preferred conclusion or a document's self-description unless the supporting evidence is actually present.
- Ground claims in inspected artifacts, cited sources, executed checks, or explicitly labeled background knowledge.
- If information or artifacts cannot be found, produced, read, verified, or reproduced, report that plainly and keep the status missing, failed, blocked, or inconclusive.
- Never fabricate references, numbers, derivations, files, figures, tables, logs, summaries, proofs, or claimed task completion. Do not use ungrounded fallback content as a substitute for missing evidence or failed execution.
- When certainty is not warranted, narrow the claim, lower confidence, and name the weakest anchor or disconfirming check still needed.

## > Next Up

- 单 phase 深看后继续该 phase：对话直接执行（PLAN 未完成条目）；PLAN 缺失先 `/phy:plan-phase <N>`；深看发现修订需求：`/phy:reset-phase <N> "<理由>"`
- 全项目回顾后写作：`/phy:tex-write`；阶段评审收口/拍板：`/phy:save-work`
- 会话内快速进度：`phy:resume-work` / `phy:suggest-next`（旧进度入口已退役）
