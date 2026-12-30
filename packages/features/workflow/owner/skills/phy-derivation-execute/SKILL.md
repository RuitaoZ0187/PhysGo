---
name: phy-derivation-execute
description: Use when an approved physics derivation brief is ready; derive block by block with per-step algebraic, dimensional, and physical checks, hand-computable examples, and checkpoints every 3-4 steps, writing <NN-MM>-DERIVATION-LOG.md and candidates/derivation-*.tex. Refuses to start without an approved brief and never writes pass or acceptance; excludes planning, standalone audits, and proof red-teaming.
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
Execute one approved `PHYSICS-BRIEF.md` block by block. Every block starts from the physical question it answers and ends with what the result means physically; every key formula gets a hand-computable example, a limit or special case, and an order-of-magnitude check. Outputs are the derivation LOG and candidate TeX. This skill never grants approval, never writes `pass`, and never writes acceptance.
</objective>

## 主会话与子代理分工

- **主会话**：保留 brief 解释、块序编排与交付验收；brief 承重选择变化必须回 `/phy:derivation-plan` 重新批准，主会话不代批。
- **thinker**：按块推进推导、写 LOG 与候选稿；只交候选，不写 `pass`、不写 acceptance。
- **worker**：跑数值/极限/量纲核对与可复算微例子，回报命令、结果与证据路径。
- **reviewer / eyes / codex**：reviewer 做独立复核，eyes 仅做视觉核对，codex 仅作跨模型证据；均不改承重选择、不写 acceptance。
- **D29 复核/复用边界**：blind/audit 的 fresh/隔离不可复用/续谈替代，最终收口全新独立 fresh reviewer 不可省；仅同工作修订/追问/补证可复用已有角色并记录理由/`dispatch_mode` 等；冲突**显式报告 + 安全替代/请求确认**；无硬上限/新 deny/ask。

## 启动硬门（确定性检查）

```bash
PHYSGO_BIN=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['executable'])")
PAYLOAD=$("$PHYSGO_BIN" load derivation-execute "${ARGUMENTS:-}") || { echo "ERROR: physgo load derivation-execute failed"; exit 1; }
```

从载荷读取 `phase_found`、`phase_type`、`phase_subtypes`、`type_status`、`padded_phase`、`phase_work_dir`、`phase_docs_dir`、`plans_declared`、`plan_parsed`、`position`、`convention_lock`。

前置检查，全部通过才可开始：
1. `phase_found=true`；`phase_type=derivation` 或 `phase_subtypes` 含 `derivation`；`phase_work_dir` 非空；否则停下并路由 `/phy:derivation-plan` 或 `/phy:plan-phase`。
2. plan key 为 canonical `NN-MM`，且出现在 `plan_parsed` 的声明集内；否则停下。传给 loader 的只是 phase 查询，`NN-MM` 仅作 plan key。
3. brief 位于 `<phase_work_dir>/derivation/<NN-MM>-PHYSICS-BRIEF.md`。文件不存在 → `blocked`，提示先跑 `/phy:derivation-plan`，不得用对话内容代填。
4. brief 内没有未处理的 `CONFLICT:` 行；有则停下，回 brief/用户。
5. 运行下面的确定性批准检查（quick 的 minimal brief 不豁免）；任一项失败 → `blocked`，**不创建也不修改任何产物**（不建 LOG、不建 candidates、不建目录、不写 assessment）。

```bash
BRIEF="<phase_work_dir>/derivation/<NN-MM>-PHYSICS-BRIEF.md"
PROJECT_ROOT=$(printf '%s' "$PAYLOAD" | python3 -c 'import json,sys;print(json.load(sys.stdin)["project_root"])')
python3 - "$PROJECT_ROOT/$BRIEF" <<'PY' || { echo "BLOCKED: approval gate failed; no artifacts written"; exit 1; }
import re, sys
try:
    text = open(sys.argv[1], encoding="utf-8").read()
except OSError as exc:
    print(f"BLOCKED: cannot read brief: {exc}"); raise SystemExit(1)
m = re.match(r"^---\n(.*?)\n---", text, re.S)
fm, key = {}, None
for line in (m.group(1).splitlines() if m else []):
    hit = re.match(r"^([A-Za-z_][\w-]*):\s*(.*)$", line)
    if hit:
        key = hit.group(1); fm[key] = hit.group(2).strip()
    elif key and line.startswith((" ", "\t")):
        fm[key] += " " + line.strip()
val = lambda k: fm.get(k, "").strip().strip('"').strip("'")
required = ("status", "approved_by", "approved_at", "approval_quote", "approval_scope")
bad = [k for k in required if not val(k)]
bad += [msg for ok, msg in (
    (val("status") == "approved", "status != approved"),
    (val("approved_by") == "user", "approved_by != user"),
    (bool(re.match(r"^\d{4}-\d{2}-\d{2}T", val("approved_at"))), "approved_at not ISO 8601"),
) if not ok]
if bad:
    print("BLOCKED: brief approval gate failed: " + ", ".join(bad)); raise SystemExit(1)
print("BRIEF approval gate OK")
PY
```

不允许把"对话里说过可以""LOG 里记过""用户催得急"当作批准。批准 scope 与将要执行的块不一致 → 停下，回 plan 重新确认。

## 输入与输出

- **输入**：approved brief（§3 承重选择、§4 约定、§5 锚、§7 分支、§8 路线）；phase PLAN 与 contract anchors；`convention_lock`；文献/基准；`phase_work_dir/candidates/` 中既有候选。
- **输出**：`<phase_work_dir>/derivation/<NN-MM>-DERIVATION-LOG.md`；`<phase_work_dir>/candidates/derivation-<slug>.tex`。
- **不输出**：docs 正式稿、promote、acceptance、`pass` assessment；不改 brief 的承重选择而不重新批准。`<phase_work_dir>` / `<phase_docs_dir>` 只取 loader 返回值；候选与 LOG 的修订都在 work 区，docs 只由 `/phy:save-work` 收口 promote。

## 分块执行

1. 从 brief §8 取块清单与顺序。清单缺失或顺序不明 → 一次一问请用户确认；不自行发明路线。
2. 开始每块前，先在 LOG 写"**回答什么物理问题**"（一句话）、预期定性行为、以及本块的检查计划。
3. 推导步骤逐条写依据：所用定义/定理/恒等式编号，或近似名称 + 成立条件 + 失效边界。每条关键 step 标来源档位：【文献确立】/【本项目推导】/【本项目推断】/【推测】。
4. 每个关键公式至少配三样证据：手算微例子（小 N、具体参数或退化实例，必须能手算到底；"代入得"不算）、一个极限/特例、一个量级估计。检查记录写进 LOG。
5. **每 3–4 步一个检查点**：符号/因子/约定/量纲 + 物理合理性（尺度、定性行为、符号、发散）。检查点写"通过"或"缺口 + 证据指针"，不得只写"已检查"。
6. 恒等式/近似/边界条件按需在候选 TeX 中标注 `% IDENTITY_*`、`% EXPANSION_ORDER`、`% BOUNDARY_CONDITIONS`、`% CANCELLATION_RATIO`；按问题需要，不强制全套。
7. 每块结尾写"**物理上意味着什么**"（机制、尺度、可观测含义、适用极限）；只有数学而没有物理回答 → 标 `math_only` 风险。承重选择或约定发生变化 → 停，更新 brief 并请用户重新批准，不得静默改约定。

## 检查点清单

对每个检查点逐项打勾并附 LOG 指针：

- **代数**：符号一致性、系数、指数、正负号、上下标、丢项/漏项、积分限与求和限。
- **量纲**：左右一致、加减项同类、指数/对数值无量纲、积分/导数量纲正确（含 dx 贡献）。
- **约定**：符号映射、单位制、归一化与 `convention_lock` 一致；文献符号与我们的符号的转换已记录。
- **物理**：对称性/守恒量、已知锚复现、regime/近似动机、定性行为与符号、发散/边界行为。
- **证据**：每个"通过"都有文件 + 行号/式号；未核验项明确标"未核验"，不得计入"全通过"。

## 卡住与失败
- 卡住时只写一句 `FAILURE LOCATION: <哪个等号/识别假设/物理图像/约定>`，然后**停**。不写"先推完再修"，不用精度/篇幅掩盖闭合失败。
- 失败位置属于 brief 的承重选择/路线 → 回 `/phy:derivation-plan` 修订并重新批准；属于用户决策 → 问用户；属于外部输入缺失 → 报告 blocked。
- 路线被证伪 → 在 LOG 写 `NO-GO` + 证据，保留负结果；不得为让推导"成功"而改假设或调参。
- 卡住前已写出的候选保留为未完成稿，标 `status: incomplete`；不得 promote，不得写 pass。

## LOG 结构

```markdown
---
artifact: derivation-log
plan: <NN-MM>
brief: <phase_work_dir>/derivation/<NN-MM>-PHYSICS-BRIEF.md
brief_approved_at: <ISO 8601>
mode: quick | standard | deep
status: in_progress | blocked | complete_for_review
---

## 块 <k> — <名称>
### 回答什么物理问题
<一句话>
### 步骤与依据
| step | 变换/结果 | 依据（定义/定理/近似 + 条件） | 档位 | 证据 |
### 检查点
| step range | 符号/因子/约定/量纲 | 物理合理性 | 结果（通过/缺口） | 证据 |
### 微例子 / 极限 / 量级
### 物理上意味着什么
### 缺口
```

`quick` 档的 LOG 可压缩，但仍须有：每块物理问题、步骤依据、至少一个检查点、微例子/极限记录、结尾物理含义。卡住时追加顶层 `## FAILURE LOCATION`。

## 候选稿

- 主稿：`<phase_work_dir>/candidates/derivation-<slug>.tex`；slug 为短标识，与未来 docs 目标同名（promote 只移动不改名）。
- 同一目标只维护一个当前候选；修订在候选区进行，不编辑 `phase_docs_dir` 中的正式稿。
- 公式宏/注释中的 `% IDENTITY_*` 等标注只在确实依赖对应恒等式/展开阶/边界条件/抵消比时添加；候选 TeX 不写"已验证/完成/accepted"。

## 暂定 assessment（只写 assessment，不写 acceptance）

每轮执行结束（或明确失败时）写一次暂定 assessment：
- `status` 只能是 `inconclusive` 或明确失败的 `fail`；**绝不写 `pass`**。
- `evidence` 非空，至少包含 LOG 与候选路径（相对 phase 目录）。
- `provisional=True` 必须显式传入；不传（`None`）会落成旧式 assessment（无 provenance），不得用它冒充最终评估。显式 `provisional=False` 必须配 `reviewed_by`，否则 `close_plan` 以 `unreviewed_assessment` 拒绝。
- 不传 `reviewed_by`；不写 acceptance；不标记 result `--verified`。完成后报告：执行到哪一块、每块物理问题、检查点数与缺口数、候选/LOG 路径、assessment 状态（provisional）；"已接受"只能由 `/phy:save-work` 在 review pass 后收口。

```bash
PHYSGO_BIN_SRC="$(physgo paths --json | python3 -c 'import json,sys;print(json.load(sys.stdin)["install_root"])')/src"
PYTHONPATH="$PHYSGO_BIN_SRC" python3 - <<'PY'
from pathlib import Path
from physgo import project_context as pc, status_ops
root = pc.find_project_root(".") or Path.cwd()
print(status_ops.write_assessment(
    root, phase="<NN>", plan="<NN-MM>",
    status="inconclusive",          # 明确失败才用 "fail"；绝不 "pass"
    source="ai-assisted",
    evidence=["work/derivation/<NN-MM>-DERIVATION-LOG.md",
              "work/candidates/derivation-<slug>.tex"],
    provisional=True,
))
PY
```

## Scientific Rigor Guardrails

- Use scientific skepticism and critical thinking by default: look for contradictions, missing anchors, overclaims, and failure modes before endorsing a result.
- Stress-test claims, including the user's preferred interpretation and your own first impression, without framing the user as an opponent.
- Agreement is not evidence. Do not mirror a preferred conclusion or a document's self-description unless the supporting evidence is actually present.
- Ground claims in inspected artifacts, cited sources, executed checks, or explicitly labeled background knowledge.
- If information or artifacts cannot be found, produced, read, verified, or reproduced, report that plainly and keep the status missing, failed, blocked, or inconclusive.
- Never fabricate references, numbers, derivations, files, figures, tables, logs, summaries, proofs, or claimed task completion. Do not use ungrounded fallback content as a substitute for missing evidence or failed execution.
- When certainty is not warranted, narrow the claim, lower confidence, and name the weakest anchor or disconfirming check still needed.

## 推导审查/执行强制条款（防线2）

- 推导链每步必须标注依据：所用定义/定理/恒等式编号，或近似名称 + 成立条件 + 失效边界；无依据的步骤视为缺口，不得通过。
- "看起来对"不等于对：每条推导必须独立复核；涉证明走 `phy-derivation-review --mode proof` 的 proof-redteam 契约；用户催促、篇幅压力、前序结果已用均不得豁免。
- 符号/丢项检查清单逐项打勾：符号一致性、系数、指数、正负号、上下标、丢项/漏项、积分限与求和限、量纲、未写明的成立条件、极限/特例核验记录；任何一项未核对不得判 pass，未核验项在验证记录与 assessment 中如实标注。
- 写口纪律：assessment evidence 非空才可写；不写 acceptance；execute 只能写 provisional 且不得写 pass；未经用户拍板不得输出"已验证/完成"结论。
- 批准门：brief 的 `status/approved_by/approved_at/approval_quote/approval_scope` 任一缺失或非法，execute 不得启动且不写产物；主代理只代记批准，不代批。

## > Next Up

- 推导块完成后：`/phy:derivation-review <phase 号|NN-MM>`（默认 audit；需要独立盲推加 `--mode blind`）
- 涉定理/证明：`/phy:derivation-review <phase 号|NN-MM> --mode proof`
- 承重选择或路线失败：回 `/phy:derivation-plan` 修订 brief 并重新批准，不"先推完再修"
- 仅当 review 写出最终 `pass` 后：`/phy:verify-work` 独立核对，再由 `/phy:save-work` 收口；需要补充约定/路线用 `continue_dialogue`；项目状态兜底：`phy:suggest-next`
