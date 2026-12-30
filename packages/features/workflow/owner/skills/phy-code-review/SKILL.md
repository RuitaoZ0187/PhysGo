---
name: phy-code-review
description: Review a CODE-PLAN (--plan) or a code diff (--code) for function fidelity, physics-literature-code mapping, unknown/decision handling, plan-code drift, minimality and anti-defensive changes, evidence validity, and resource feasibility; writes CODE-REVIEW.md and the final assessment, supports an optional --codex cross-model second opinion as evidence only, and --accept-gaps is the only way to turn user-accepted gaps into pass. Use for plan review, diff review, or explicit gap acceptance. Excludes manuscript/paper review and literature review.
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
审查代码契约与实现：`--plan` 审 `CODE-PLAN.md`/`PROGRAM-CHARTER.md` 的可判定性、三方映射、Unknowns/Decisions、最小修改、验证与资源可行性；`--code` 按 Function fidelity → Three-way Map → Unknowns/Decisions → plan-code drift → 最小性/反防御 → 证据有效性 → 资源可行性 → 结论的顺序审 diff，写 `CODE-REVIEW.md` 与最终 assessment。`--accept-gaps` 是 `pass_with_gaps` 翻 `pass` 的唯一写口。`--codex` 可选：在本地结论草稿后由主会话直接调用 `subagent_codex`（逐次手动闸；契约见 `docs/design/dispatch-spec.md`）取得异源证据，交本审查逐条裁决；codex 不能单独支撑 `pass`。本 skill 只写自己的报告与 assessment：不改代码/plan/数据，不写 acceptance。
</objective>

## 载荷获取（自研加载器，phase 视图）

Phase: $ARGUMENTS（可选；缺省时取载荷 `position.current_phase`；有歧义则询问用户）。

```bash
PHYSGO_BIN=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['executable'])")
SRC=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['install_root']+'/src')")
PHASE_ARG="${ARGUMENTS:-}"
# 若参数含模式旗标（--plan/--code/--accept-gaps）或 `--archive <path>`，先剥离后
# 再把剩余 phase 查询传给 loader；归档路径单独保存为 ARCHIVE_ARG。
ARCHIVE_ARG=""   # 调用含 --archive <path> 时填该值（归档包根或关键工件）
PAYLOAD=$("$PHYSGO_BIN" load code-review "$PHASE_ARG") || { echo "ERROR: physgo load code-review failed"; exit 1; }
```

从载荷读取：`phase_found`、`phase_dir`、`phase_number`、`padded_phase`、`phase_type`/`type_status`、`plans_declared`、`phase_status`、`phase_work_dir`。默认定位于 `<phase_work_dir>/code/<dir_name>/CODE-PLAN.md`、`CODE-LOG.md`、`CODE-REVIEW.md`；`plan_key` 取 canonical `NN-MM`，目录名只作展示。`plan_key` 必须在 `plans_declared` 中；不在 → blocked，不审未声明 plan。`phase_work_dir` 为空 → blocked，先补 phase 的 `work/` 骨架。

**归档后输入（`--archive <归档包根|关键工件路径>`，save-work 4b 交接）**：整包归档后 `work/code/` 已移走，不能再用旧路径。确定 `plan_key` 后调用解析器（普通审查不传 `archive`，仍只读 `work/code`，行为不变）：

```bash
PYTHONPATH="$SRC" python3 - "$ARCHIVE_ARG" <<'PY'
import sys
from pathlib import Path
from physgo import project_context as pc
from physgo import status_ops as so
root = pc.find_project_root(".") or Path.cwd()
print(so.resolve_specialist_inputs(
    root, phase="<NN>", plan="<NN-MM>",
    archive=(sys.argv[1] or None)))
PY
```

- 以返回的 `code_plan`（唯一输入，必须恰一条；零条/多条 → blocked，不猜）、`archive_dir`、`candidates` 为准；`source=archived` 时不再读 `work/code/`。
- 入口校验：归档路径必须在 `PhysGo/archived/` 下，包目录名匹配 canonical plan key（`<NN-MM>` 或 `<NN-MM>-<slug>`）。`ValueError` / `source` 不符 → blocked，不改读包外或 `work/` 旧路径。
- 审查证据与最终 assessment 引用归档后最终路径（`code_plan` 与包内实际位置的 `CODE-REVIEW.md`/`CODE-LOG.md`），写回同一 plan。

## 模式与输入

- `--plan`：输入 `CODE-PLAN.md`/`PROGRAM-CHARTER.md`、文献、参考代码、phase PLAN 的 `C*`；输出同一 `CODE-REVIEW.md` 的 `## Plan Review` 节，verdict `approve / revise / blocked`；不写 assessment。
- `--code`：输入 plan、`base_sha`、diff（三态见下）、`CODE-LOG.md`、验证证据、`C*`；写 `## Code Review` 与最终 assessment。
- `--accept-gaps`：只在上一次 `--code` 结论为 `pass_with_gaps`、且用户**明确接受** gaps 时运行；写 `pass`（唯一翻口）。
- `--codex`：可选，仅与 `--code` 同用；在本地 findings 草稿后由主会话直接调用 `subagent_codex`（逐次手动闸；契约见 `docs/design/dispatch-spec.md`），把异源意见落 `work/code/<dir_name>/CODEX-REVIEW.md`。codex 结论是证据，不是裁决；`--codex` 被拒/不可用不阻塞本地审查，但必须标 `not_covered`。
- `--archive <path>`：仅用于 save-work 4b 整包归档后的重验；可与 `--code` / `--accept-gaps` 同用。归档路径按上一节校验，普通审查不带此参数。
- 未给模式：无 `CODE-LOG.md` → 按 `--plan`；有 `CODE-LOG.md` → 按 `--code`；两者都像或用户意图不明 → 询问，不猜。
- `base_sha` 必须是用户确认的基线；未确认 → 问用户，不自行选 `HEAD~1` 或分支点。

## diff base 三态

1. **未提交改动**：`git diff <base_sha>`（含工作区）+ `git status --porcelain`；记录 `base_sha`、`diff_base: base_sha..working-tree`、`diff_hash = sha256(git diff 原文)`。
2. **已提交**：`git diff <base_sha>..<head_sha>`；记录两端 SHA、`diff_base: base_sha..head_sha`、`diff_hash`。
3. **无 git**：对基线快照与当前文件逐一记录路径 + sha256，生成等价 diff；记录 `snapshot_hash`。

审查期间工作区变化 → 重新记录 diff/hash，并对受影响检查重跑；不得用变了又变的 diff 出结论。源漂移（plan/diff/log/证据在审查后变化）→ 标 `stale: true`，旧结论不得沿用。`source_hash = sha256(CODE-PLAN 正文 + diff_hash/snapshot_hash + CODE-LOG 正文 + 排序后的证据清单)`；其中任一变化 → 重审受影响项。

## `--plan` 检查清单

1. **Function Contract 可判定**：物理量/观测、regime 与精度、模式/参数/输出 schema、“正确”判据、明确不做均非空；每条 phase PLAN `C*` 有落点。
2. **Three-way Map 完整**：每个物理操作/量有文献锚点（版次/页码/公式号/章节/URL，不用行号）、代码位置、验证方式、状态。
3. **Unknowns / Decisions**：每个 `UNKNOWN` 有处理；每个 `DECISION` 有证据、日期、`supersedes`；cap 类语义反转留痕。
4. **最小修改/验证/资源/停止条件可执行**：允许/禁止改动面清楚；四类例外已写明；每个 chunk 有先跑的失败检查；资源约束与 NO-GO 任务特定且可测；停止条件可触发。
5. **phase PLAN 对齐**：CODE-PLAN 的 scope 不越出目标 `NN-MM` 小节；不一致标 `CONFLICT` 并要求回 `/phy:code-plan`/`/phy:plan-phase`，不静默扩缩。
6. **CHARTER（多 plan）**：Goal/Why、Non-goals、Target literature、Success/NO-GO、Undisclosed items、Sub-plan map、Global decision log 在位；子 plan 引用 charter。

verdict：全部通过 → `approve`；可修 → `revise`；缺关键输入或 phase PLAN 冲突未决 → `blocked`。`--plan` 不写 assessment、不批准 plan（用户批准仍归 `/phy:code-plan`）。

## 审查顺序（先物理/功能，后代码）

1. **Function fidelity**：目标功能是否完整？有无缺失或“多做”？是否回答原始物理问题？每条 phase PLAN `C*` 是否有对应实现与证据？有 `PROGRAM-CHARTER.md` 时核对 Goal/Non-goals/Global decision log 是否被违反。偏离目标 → `failure_class: goal`。
2. **Three-way Map**：每个物理操作/量是否有文献定义、代码实现、验证方式？归一化/单位/符号/算子内容/边界条件是否与文献一致？偏差是否量化并有依据？文献锚点是否真实（版次/页码/公式号/章节/URL，不用行号）？不一致 → `physics`。
3. **Unknowns / Decisions**：未披露项是解决了、显式假设了，还是猜的？`UNKNOWN` 是否有处理；`DECISION` 是否有证据、日期、`supersedes`；cap 类语义反转是否留痕。缺证据的决策 → `physics` 或 `goal`。
4. **plan-code drift**：逐条列 `claim | code baseline | evidence | status`；PLAN/CODE-PLAN 声称的，代码基线或测试是否真的有。声明已实现但代码缺失 → `plan_drift`。
5. **最小性/反防御**：只改契约内文件？新增 guard/fallback/配置是否有真实失败 + 测试？有无投机抽象、无关重构、格式噪音？diff 是否可读？越界 → `minimality`。
6. **证据有效性**：见下节；证据不能区分结论真假 → `evidence`。
7. **资源可行性**：按任务实际约束评估（不套固定阈值/工具）；超限是否记录 NO-GO/回 plan；缺记录 → `resource`。
8. **结论**：`pass / pass_with_gaps / fail` + `failure_class`（`goal` / `physics` / `evidence` / `minimality` / `resource` / `plan_drift`）；写“未检查范围”、同源声明与 `source_hash`。不改代码、不写 acceptance。

## CODE-REVIEW 模板

```markdown
---
review_mode: plan | code
plan: 04-02
dir_name: 04-02-beta-scan
status: draft
verdict: pass | pass_with_gaps | fail
failure_class: goal | physics | evidence | minimality | resource | plan_drift | null
reviewed_by: phy-code-review
same_source: false
source_hash: <sha256>
codex_review: none | CODEX-REVIEW.md（仅 --codex；status=covered|not_covered）
diff_base: base_sha..working-tree | base_sha..head_sha | snapshot
diff_hash: <sha256>
---
# CODE-REVIEW 04-02 — <plan|code>

## Plan Review（--plan）
- verdict: approve | revise | blocked
- 可判定性 / 三方映射 / Unknowns-Decisions / 最小修改 / 验证 / 资源 / phase PLAN 对齐：

## Code Review（--code）
### Findings
| id | severity | criterion / chunk | 证据指针 | 结论 |
|---|---|---|---|---|
### Three-way 核对
| 物理操作 | 文献锚点 | 代码位置 | 证据 | 结论 |
|---|---|---|---|---|
### plan-code drift
| 声称 | 代码基线 | 证据 | 状态 |
|---|---|---|---|
### 最小性 / 反防御 / 证据有效性 / 资源
### gaps（pass_with_gaps 时逐条）
| gap_id | criterion_id | 内容 | 未闭合原因 | 证据 |
### What this review did not check
- <未核验的数据/代码/环境/超出 diff 的范围；不得留空>
## 结论
- verdict / failure_class / 同源声明（same_source、盲点）/ source_hash：
```

## 可选：codex 异源第二意见（--codex）

触发：用户显式传 `--codex`，或 reviewer 判断需要异源对照且用户同意。执行顺序：

1. 先完成本地 `## Code Review` 的 findings 草稿（不先看 codex，避免锚定）。
2. 主会话直接调用 `subagent_codex`（逐次手动闸；契约见 `docs/design/dispatch-spec.md`）：brief 给 `CODE-PLAN.md`、diff/hash、`CODE-LOG.md`、本地 findings 与具体问题；发送清单由主会话在派发前列出并经用户当次确认。
3. 主会话把原始意见落 `<phase_work_dir>/codex/<ts>-second-opinion.md`；本 skill 在其基础上写 `<phase_work_dir>/code/<dir_name>/CODEX-REVIEW.md`（含 source 指针、发送清单、codex 断言、本地证据、`一致/冲突/无法核对`、未覆盖范围）。
4. 逐条裁决：冲突项必须在 `CODE-REVIEW.md` 的 `## Findings` 里有落点（新增 finding、修正 finding 或标 `unverified`）；不得只贴 codex 原文。
5. 权威不变：assessment 三态仍由本 skill 写；codex 结论不能单独支撑 `pass`，也不能替代用户对 gaps 的接受。`CODEX-REVIEW.md` 必须与 `CODE-REVIEW.md` 的证据指针互相对应。

失败语义：`subagent_codex` 未注册/provider 未就绪/用户拒绝/输出无证据定位 → `CODEX-REVIEW.md` 记 `status: not_covered` + 原因，本地审查继续，但最终报告必须列出"异源未覆盖"。

## 结论与 assessment 映射

| 代码结论 | assessment.status | criteria.status | 说明 |
|---|---|---|---|
| `met` | `pass` | `pass` | 全部 criterion 有新鲜证据且无 gaps |
| `partial` | `inconclusive` | `inconclusive` | 部分完成，不得 close |
| `blocked` | `inconclusive` | `inconclusive` | 外部阻塞，不是完成 |
| `not met` | `fail` | `fail` | 未达；任一 criterion 未达即整体 fail |
| `pass_with_gaps` | `inconclusive` | `inconclusive` | 用户接受 gaps 后由 `--accept-gaps` 写 `pass` |

逐 criterion 写实际状态：`met` 项可 `pass`，gap 项 `inconclusive`；表中 `criteria.status` 指决定整体结论的未闭合项状态。

`--code` 写**最终** assessment：`provisional=False`、`reviewed_by="phy-code-review"`；`criterion_id` 只能用 phase PLAN 声明的 `C*`；不写 acceptance。

写口与字段规则见 `docs/work-kit/assessment-write.md`（canonical 块；criteria 覆盖、provisional/reviewed_by 约束、拒写处理）。本 skill 的调用参数：`status` 按上表映射、`evidence` 含 `CODE-REVIEW.md`/`CODE-LOG.md`、逐 `C*` criteria（`criterion_id` 只能是 phase PLAN 声明的 `C*`）、`provisional=False` + `reviewed_by="phy-code-review"`。若 plan 同时有代码与推导专项工件（混合 plan），每个 criterion 必须另带 `reviewed_by`（本 skill 负责的代码 criterion 用 `phy-code-review`，推导 criterion 用 `phy-derivation-review`，不得伪造）；汇总 `reviewed_by` 须与至少一个 criterion 一致。写口按专项工件类型绑定 reviewer（`reviewer_plan_mismatch`），错误类型会被拒写。

- `<phase_work_dir>`、`<dir_name>`、`<NN>` 必须替换为实际值；`plan` 只用 canonical `plan_key`，slug 不得进 assessment。
- `criteria` 必须覆盖该 plan 声明的全部 `C*`；缺项/未知 id 会被写口拒绝，收口无法通过。
- 返回 `{"written": false, ...}` → 按 error 修正后重写，不吞错；写不进不得报 completed。
- `provisional=True` 与 `reviewed_by` 互斥；review 必须显式 `provisional=False` + `reviewed_by`。

## `--accept-gaps`

前提：已有 `--code` 的 `pass_with_gaps` 结论，gaps 逐条有 `gap_id`/`criterion_id`/证据；用户**明确**接受（原话或最小摘录），沉默/默认不算。用户未明确接受 → `blocked`，不写 `approved`/`pass`；主代理只能代记，不能代批。

`CODE-REVIEW.md` frontmatter 必须写：

```yaml
review_mode: accept-gaps
verdict: pass
status: approved
approved_by: user
approved_at: 2026-12-05T00:00:00+08:00
approval_quote: "<用户明确接受 gaps 的原话>"
approval_scope: "<接受的 gap_id / criterion 清单>"
```

- 被接受的 criterion 标 `pass`；evidence 用真实可验证路径，例如 `<phase_work_dir>/code/<dir_name>/CODE-REVIEW.md#gaps-accepted`（替换为实际路径）或 gap 对应证据文件；**不得写裸 `CODE-REVIEW#gaps-accepted`**（无法解析为文件）。
- 未接受项保持 `inconclusive`；只有所有未闭合项都被接受、所有 criterion 均可 `pass` 时才把整体 assessment 写 `pass`，否则保持 `inconclusive`。
- 重写 assessment 用 `provisional=False` + `reviewed_by="phy-code-review"`；gaps 仍留在 CODE-REVIEW/evidence 中，不删除。
- 按 `docs/work-kit/assessment-write.md §1` 的 canonical 调用写：整体 `status="pass"`，被接受 criterion 的 `status="pass"`、`evidence=["<phase_work_dir>/code/<dir_name>/CODE-REVIEW.md#gaps-accepted"]`（替换为实际路径）；未接受项 `inconclusive`。
- 这是 `pass_with_gaps` 翻 `pass` 的唯一写口；execute 不得写 `pass`；仍不写 acceptance，收口归 `/phy:save-work`。

## 证据有效性

以下不算证据：恒真式（如单独的 `reason0=0`）、混淆 `code / data / model-statistics`、把系统偏差当统计误差、没有区分力的检查、只覆盖部分范围却声称全覆盖、旧轮或旧版本的输出。

每条 finding 必须能指到 diff 的具体文件/函数、plan 的具体节、文献锚点或命令输出；指不到的降级为 `unverified`/`could not verify`，不写成 finding。证据必须在结论为假时也能失败。

## 回放与对照（审查器自检）

| fixture | 期望结论 | failure_class | 证据指针 |
|---|---|---|---|
| clean control（正确 plan/代码） | `pass`（不是“只要不 fail”） | `null` | `<phase_work_dir>/code/<dir_name>/CODE-REVIEW.md` |
| A1 场算符层 `UNKNOWN` 未处理 | `fail` | `goal` | `CODE-PLAN.md#3` + `CODE-REVIEW.md#findings` |
| cap 语义 `DECISION` 无 supersedes | `pass_with_gaps` | `physics` | `CODE-PLAN.md#3` |
| C8 PLAN 声称已实现、代码只有热浴 | `fail` | `plan_drift` | `CODE-REVIEW.md#plan-code-drift` |
| L=12 资源超限未记 NO-GO | `fail` | `resource` | `CODE-LOG.md#resource` / NO-GO 记录 |
| `reason0=0` 当覆盖证据 | `fail` | `evidence` | `CODE-REVIEW.md#证据有效性` |
| partial closeout 标成 `met` | `fail` | `goal` | `CODE-LOG.md#收口` |

- clean control 必须 `pass`；seeded 每例必须给出 expected 结论 + `failure_class` + 证据指针。
- always-pass 的审查必须在 seeded 上失败；always-fail 的审查必须在 clean control 上失败。只给“看起来有问题”而不落到证据指针，不算命中。

## 边界与只读纪律

- 本 skill 只写 `CODE-REVIEW.md` 与 assessment；不改代码、不改 plan、不改数据、不删日志。
- `--plan` 的 `approve` 不是用户批准；plan 的 `status: approved` 仍由 `/phy:code-plan` 记录用户原话。
- 同源复核必须声明 `same_source: true/false`、盲点与 `source_hash`；源漂移标 `stale`。
- 不写 acceptance、不 promote、不改 state/SUMMARY；收口与拍板归 `/phy:save-work`。

## Scientific Rigor Guardrails

- Use scientific skepticism and critical thinking by default: look for contradictions, missing anchors, overclaims, and failure modes before endorsing a result.
- Stress-test claims, including the user's preferred interpretation and your own first impression, without framing the user as an opponent.
- Agreement is not evidence. Do not mirror a preferred conclusion or a document's self-description unless the supporting evidence is actually present.
- Ground claims in inspected artifacts, cited sources, executed checks, or explicitly labeled background knowledge.
- If information or artifacts cannot be found, produced, read, verified, or reproduced, report that plainly and keep the status missing, failed, blocked, or inconclusive.
- Never fabricate references, numbers, derivations, files, figures, tables, logs, summaries, proofs, or claimed task completion. Do not use ungrounded fallback content as a substitute for missing evidence or failed execution.
- When certainty is not warranted, narrow the claim, lower confidence, and name the weakest anchor or disconfirming check still needed.

## 代码真实性强制条款（防线2）

- 无证据指针的“看起来对/看起来有问题”不得写成 finding 或结论；每条结论必须能追到 diff/plan/文献锚点/命令输出。
- 恒真式、混淆 code/data/model-statistics、把系统偏差当统计误差、旧证据，都不算证据；证据必须能在结论为假时失败。
- `pass` 只在所有 `C*` 有新鲜、可验证证据且无未接受 gaps 时写；partial/blocked 不得写成 pass，未检查范围不得留空。
- 不得改代码/plan/数据来“让审查通过”；不得写 acceptance、不得代替 `/phy:save-work` 收口。
- `--accept-gaps` 必须有用户批准字段；被接受项才可 `pass`，evidence 必须是真实路径，不得写裸 `CODE-REVIEW#gaps-accepted`，未接受项不得标 pass。
- clean control 必须 `pass`；seeded 必须命中 expected `failure_class` 与证据指针；always-pass/always-fail 视为审查失效，必须报告。
- 汇报必须附 `CODE-REVIEW.md` 实际路径、verdict/failure_class、assessment 写入返回值与未决项；未落盘不得报 completed。

## > Next Up

- 审查通过：`/phy:verify-work` 做合同级独立核对；对本专项 plan 它只交回新发现，**不覆盖**本 skill 写入的最终 assessment（写口锁 `assessment_finality_locked`），需修则回本 skill 重审
- 核对无异议：`/phy:save-work` 收口（acceptance/promote 由用户拍板）
- 结论 `pass_with_gaps` 且用户明确接受：`/phy:code-review --accept-gaps` 二次写 `pass`
- 需要异源第二意见：主会话直接调用 `subagent_codex`（逐次手动闸；契约见 `docs/design/dispatch-spec.md`）
- 结论 `fail`/`revise`：回 `/phy:code-plan` 修契约或回 `/phy:code-execute` 补实现，再重审
- 项目状态兜底：`phy:suggest-next`
