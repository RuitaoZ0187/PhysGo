---
name: phy-code-execute
description: Execute an approved CODE-PLAN one chunk at a time with minimal diffs and failing-check-first verification, logging each chunk and its fresh evidence in CODE-LOG.md and closing out per criterion with HANDOFF.md; includes a built-in --debug mode (symptom, minimal reproduction, layered hypotheses, experiments, root cause, fix, regression) for wrong results, crashes, or memory blowups. Use after a CODE-PLAN is approved, or when continuing the next code chunk or debugging a numerical result. Excludes planning, code review, and phase acceptance.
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
在 approved `CODE-PLAN.md` 约束下逐块实施代码：一次一块、最小 diff、失败检查先行，把每块改动/验证/证据写进 `CODE-LOG.md`；完成时做当前轮完整验证、逐 criterion 收口并写 `HANDOFF.md`，必要时写暂定 assessment（**只能 `inconclusive`/`fail`，`provisional: true`**）。内建 `--debug` 模式处理结果不对/崩溃/内存问题。本 skill 不改 scope、不写最终 `pass`、不写 acceptance。
</objective>

## 主会话与子代理分工

- **主会话**：保留 chunk 顺序、单写者纪律与交付验收；同一文件/工作区同一时刻只允许一个写者。
- **thinker**：实施代码改动与最小 diff，按 chunk 交回 diff、失败检查与验证证据。
- **worker**：跑批量测试、IO/数据搬运与重复性检查，回报命令、exit code 与证据路径。
- **reviewer / codex**：reviewer 做独立代码复核，codex 只作跨模型证据；两者都不改代码、不写 acceptance。
- **D29 复核/复用边界**：最终代码收口/交付验收必须开全新独立 reviewer（fresh 不可省、不得复用/续谈替代）；盲审/audit fresh 不复用；仅同工作修订/追问/补证可复用已有角色，记录理由与 `dispatch_mode` 等；冲突**显式报告 + 安全替代/请求确认**；无硬上限/新 deny/ask。

## 载荷获取（自研加载器，phase 视图）

Phase: $ARGUMENTS（可选；缺省时取载荷 `position.current_phase`；有歧义则询问用户）。

```bash
PHYSGO_BIN=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['executable'])")
SRC=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['install_root']+'/src')")
PHASE_ARG="${ARGUMENTS:-}"
PAYLOAD=$("$PHYSGO_BIN" load code-execute "$PHASE_ARG") || { echo "ERROR: physgo load code-execute failed"; exit 1; }
```

从载荷读取：`phase_found`、`phase_dir`、`phase_number`、`padded_phase`、`phase_type`/`type_status`、`has_plans`、`plans_declared`、`phase_status`、`phase_work_dir`。再定位 `<phase_work_dir>/code/<dir_name>/CODE-PLAN.md`；多个 plan 目录时按用户指定或载荷 `plans_declared` 选择，不猜。

## 启动门（确定性检查，fail-closed）

开跑前逐项检查 `CODE-PLAN.md` frontmatter，**任一失败 → `blocked`，不写任何产物**（不改代码、不建 `CODE-LOG.md`、不写 assessment）：

1. `plan` 等于 canonical `plan_key`（`NN-MM`）且 ∈ 载荷 `plans_declared`；`dir_name` 以 `<plan_key>` 开头；二者与目录名一致。
2. `status == approved`。
3. `approved_by == user`（只允许 user；主代理/子代理不能自批）。
4. `approved_at` 非空且为 ISO 8601 时间。
5. `approval_quote` 非空（用户明确同意的原话或最小摘录）。
6. `approval_scope` 非空，且覆盖本次要执行的 chunk；不覆盖 → blocked，回 `/phy:code-plan` 重新确认。
7. `mode` 为 `quick`/`standard`/`deep`；`standard`/`deep` 还须存在 plan review 证据：`CODE-REVIEW.md` 的 `## Plan Review`（verdict `approve`）或 `<phase_work_dir>/reviews/<plan_key>-plan-review-YYYY-MM-DD.md`（须含 `verdict: approve`）；缺失或非 `approve` → blocked，先跑 `/phy:code-review --plan`。
8. 本计划无 `CONFLICT` 未决项；有 → blocked，回 `/phy:code-plan`/用户。

`quick` 的 minimal `CODE-PLAN.md` 同样要过 1–6，并逐项核对 5 项 checklist（目标与 `C*` 判据、改动面/不做、失败检查或例外、验证与通过判据、回滚与停止条件）；缺项 → blocked。不得以“计划在对话里”替代文件。计划内容与 phase PLAN 的 `C*` 不一致 → 停，不静默改 criterion。载荷 `phase_work_dir` 为空 → blocked，先补 phase 的 `work/` 骨架，不写死路径。

```bash
PLAN="<phase_work_dir>/code/<dir_name>/CODE-PLAN.md"
PROJECT_ROOT=$(printf '%s' "$PAYLOAD" | python3 -c 'import json,sys;print(json.load(sys.stdin)["project_root"])')
PYTHONPATH="$SRC" python3 - "$PROJECT_ROOT/$PLAN" <<'PY'
import sys
from physgo.approval import check_approval_file
r = check_approval_file(sys.argv[1], require_approved=True)
if not r["ok"]:
    print("BLOCKED: " + "; ".join(r["errors"])); raise SystemExit(1)
print("CODE-PLAN approval gate OK")
PY
```

## 执行循环（一次一块）

1. **取块**：按 `CODE-PLAN.md` §8 的 chunk 顺序取下一个 `status: pending` 的块；核对它对应的 Function Contract 项与 `C*`。无对应 → 停，回 plan。
2. **失败检查先行**：每个改变物理行为的 chunk，先跑一个**会失败**的物理检查（ED/极限/归一化/逐字节/性能等），记录命令、exit code、关键输出。检查一开始就通过 → 该检查不能区分结论真假，停，回 plan 换检查；环境错误不算预期失败。
3. **四类例外**（必须已写进 plan 并由 review 确认，否则停）：重构 → characterization/逐字节/接口基线；移植 → 参考实现对照/逐字节/已知锚；性能 → 阈值断言/基线 benchmark；纯文档或格式 → lint/compile。例外类别与替身证据必须与 plan 一致；`quick` 计划含例外 → 停，回 `/phy:code-plan` 升级 `standard` 并经 review 确认。
4. **最小 diff**：只改 `Minimal-change Contract` 允许的文件/函数；保持原结构/风格；不扩 scope、不顺手重构、不加无真实失败依据的 guard/fallback/配置、不产生格式噪音。
5. **跑到通过**：按 plan 的 verify 命令逐项跑；失败 → 停在该块，记录失败点与最小复现，不“先做完再一起修”。
6. **记录**：把本块写入 `CODE-LOG.md`（格式见下）；只允许更新 `CODE-PLAN.md` §8 的 `status` 列（pending/in-progress/done/blocked），不得改 change/verify/scope 或其他章节；需要改契约 → 停，回 `/phy:code-plan`。
7. **下一块**：当前块验证通过且记录完整才进入下一块；`deep` 档或不可逆改动在 milestone 交 `/phy:code-review --code` 复核后再继续。

每块至少记录：改了什么、对应 Function Contract 哪一项、先跑的失败检查（命令/exit code/关键输出）、验证命令/exit code/关键输出、证据路径、状态。缺项或失败未解释 → 该块不算完成。

## `--debug` 内建模式

用于结果不对、崩溃、内存炸了、不可复现。按顺序执行，不跳步：

1. **症状 + 最小复现**：固定命令、输入、参数、随机种子、版本/提交；记录实际输出与期望输出的差异。
2. **分层假设**：先分 `code / data / model-statistics` 三态——实现错误、数据/输入错误、模型或统计涨落；再列具体假设（每条写“若成立应观察到什么”）。
3. **实验**：一次只改一个变量；先写预测再跑；记录支持/反驳与证据路径；被反驳的假设也保留。
4. **根因**：只有实验能区分假设时才确认根因；根因未确认不修、不宣布修复。
5. **修复**：最小修复，限定在 plan 的改动面内；需要扩 scope/改契约 → 停，回 plan。
6. **回归**：最小复现转绿 + 当前轮完整验证通过 + 记录命令/exit code/关键输出。

禁止：调参碰运气、加 guard/fallback 掩盖症状、改数据或删检查、把统计涨落当代码 bug、把系统偏差当统计误差。`--debug` 也不得绕过启动门。

## CODE-LOG 记录格式

```markdown
# CODE-LOG <plan_key> — <dir_name>
## 启动门
- plan/status/approved_by/approved_at/approval_quote/approval_scope：
- plan review gate（standard/deep）：
## Chunk <n> — <change>
- 对应 Function Contract / criterion：
- 失败检查（先跑）：<命令> → exit <code>；关键输出：<...>（例外类别：<...>）
- diff 范围：<仅契约内文件>
- 验证：<命令> → exit <code>；关键输出：<...>
- 证据路径：<真实路径>
- 状态：done / blocked
## 完成前新鲜验证（当前轮）
| 检查 | 命令 | exit code | 关键输出 | 证据 |
## 收口
- C1：met / partial / not met / blocked + 证据
```

证据路径用 loader 返回的实际路径（项目根相对或绝对），必须真实存在；不写“见上方”、不写裸锚点。`met` 只是文本结论，assessment 中不得据此写 `pass`。

## 编排交接（run-plan 消费契约）

`/phy-run-plan` 只读磁盘，不读聊天记录。为让它能续跑，执行侧保持以下稳定面：

- **cursor**：`CODE-PLAN.md` §8 的 chunk `status`（pending/in-progress/done/blocked）是唯一进度游标；每块完成后只更新该列。
- **块标题**：`CODE-LOG.md` 的 `## Chunk <n> — <change>` 保持稳定；run-plan 以它和 `CODE-PLAN.md` 的 chunk 序号对齐。
- **证据**：每块的失败检查、验证命令、exit code、关键输出与证据路径必须在该块小节内；不写"见上方"。
- **收口**：`HANDOFF.md` 逐 criterion 的 `met/partial/not met/blocked` + 证据路径是交付验收输入；chat 里说的"做完了"不算。
- **不写**：不写 `RUN-STATE.json`、不写 `RUN-REPORT.md`、不改 `DEFICIENCIES.md`（这些是主会话/run-plan 的写面）。

## 完成前新鲜证据

- 宣布 chunk/计划完成前，**在当前轮重新跑完整验证**（编译/lint、物理锚、回归、接口、plan 指定性能检查），不凭记忆或旧日志说“通过”。
- 记录每条命令、exit code、关键输出、证据路径；任何一条失败或跳过 → 不得报 completed，按失败/阻塞处理并写进 `CODE-LOG.md`。
- 环境、数据、提交或参数变化 → 旧证据失效，重跑并标注旧证据作废。

## 暂定 assessment（不写 pass、不写 acceptance）

收口或阶段性 checkpoint 时，可写暂定 assessment；**只能 `inconclusive` 或明确失败 `fail`**，且 `provisional=True`：

```bash
PYTHONPATH="$SRC" python3 - <<'PY'
from pathlib import Path
from physgo import project_context as pc
from physgo import status_ops as so

root = pc.find_project_root(".") or Path.cwd()
# 暂定：status 只能 "inconclusive" 或 "fail"；不得 "pass"
# criteria 的 criterion_id 必须取 phase PLAN 声明的 C*；逐项只用 inconclusive/fail
r = so.write_assessment(root, phase="<NN>", plan="<NN-MM>",
      status="inconclusive", source="ai-assisted",
      evidence=["<phase_work_dir>/code/<dir_name>/CODE-LOG.md"],
      criteria=[{"criterion_id": "C1", "status": "inconclusive",
                 "evidence": ["<phase_work_dir>/code/<dir_name>/CODE-LOG.md#chunk-1"]}],
      provisional=True)
print(r)   # {"written": true, "plan": "<NN-MM>", ...}
PY
```

- `<phase_work_dir>`、`<dir_name>`、`<NN>` 必须替换为实际值；`plan` 只用 canonical `plan_key`，不得用 slug。
- 收口时 `criteria` 覆盖 PLAN 声明的全部 `C*`；阶段 checkpoint 至少覆盖本轮核对项，缺项如实标 `inconclusive`。
- `provisional` 与 `reviewed_by` 不能同时给；本 skill 不设 `reviewed_by`。
- 返回 `{"written": false, ...}` → 按 error 修正后重写，不吞错；写不进不得报 completed。
- 明确失败用 `status="fail"` + 对应 criterion `fail`；不得用 `pass` 换收口。

## Closeout

- 逐 criterion 标 `met / partial / not met / blocked`，每项附真实证据路径；未覆盖的边界、未达判据、外部阻塞如实写。
- 接口/文档同步按项目执行（`LOGIC-MEMORY.md`、`MANIFEST`、`README`、`read.in` 等）；未同步的项列入 `HANDOFF.md`。
- 写 `<phase_work_dir>/code/<dir_name>/HANDOFF.md`：已完成/未完成、每 criterion 状态与证据、接口同步、未覆盖与风险、下一步（含是否需回 plan 或 review）。
- 本 skill 不写 acceptance、不 promote、不允许把 `partial`/`blocked` 写成完成；最终 `pass` 只由 `/phy:code-review --code` 写。

## 与 plan / review 的边界

- plan 的 Function Contract/文献理解有误 → 停，回 `/phy:code-plan` 更新，不在代码里猜、不静默改 plan。
- 资源监控按 plan 的任务特定约束；超过停止条件 → 停，记录 NO-GO（现象、测量、命令、证据），回 plan/用户。
- review findings 逐条验证后一次改一处；不盲改、不顺手扩大改动。

## Scientific Rigor Guardrails

- Use scientific skepticism and critical thinking by default: look for contradictions, missing anchors, overclaims, and failure modes before endorsing a result.
- Stress-test claims, including the user's preferred interpretation and your own first impression, without framing the user as an opponent.
- Agreement is not evidence. Do not mirror a preferred conclusion or a document's self-description unless the supporting evidence is actually present.
- Ground claims in inspected artifacts, cited sources, executed checks, or explicitly labeled background knowledge.
- If information or artifacts cannot be found, produced, read, verified, or reproduced, report that plainly and keep the status missing, failed, blocked, or inconclusive.
- Never fabricate references, numbers, derivations, files, figures, tables, logs, summaries, proofs, or claimed task completion. Do not use ungrounded fallback content as a substitute for missing evidence or failed execution.
- When certainty is not warranted, narrow the claim, lower confidence, and name the weakest anchor or disconfirming check still needed.

## 代码真实性强制条款（防线2）

- 无 `status: approved` + `approved_by: user` + 非空 `approved_at`/`approval_quote`/`approval_scope` 的 CODE-PLAN，不得开工、不得写 `CODE-LOG.md`、不得写 assessment；不得代用户批准。
- 未跑会失败的检查（或未按 plan 记录四类例外与替身证据），不得改生产代码；检查一开始就通过视为无区分力。
- 根因未确认不得宣布修复；禁止调参碰运气、加 guard 掩盖、改数据/删检查、把统计涨落当代码 bug。
- 完成声明必须附当前轮命令、exit code、关键输出与证据路径；记忆中的“通过”、旧日志、跳过的检查都不算新鲜证据。
- 暂定 assessment 不得写 `pass`，不得写 acceptance；`partial`/`blocked` 不得写成完成。
- diff 超出 Minimal-change Contract、顺手重构、或需要改 plan 的，立即停并回 plan；不得先改后补。
- 汇报必须附 `CODE-LOG.md`/`HANDOFF.md` 实际路径、逐 chunk 状态、未决与阻塞项；未落盘不得报 completed。

## > Next Up

- 代码收口审查：`/phy:code-review --code`（最终 assessment 与 `pass` 的唯一写口）
- 发现 plan/契约需变更：回 `/phy:code-plan` 修订并重新确认批准，再继续
- 阻塞/NO-GO 需用户决策：带 `CODE-LOG.md` 现象与最小复现回用户，不自行扩 scope
- 项目状态兜底：`phy:suggest-next`
