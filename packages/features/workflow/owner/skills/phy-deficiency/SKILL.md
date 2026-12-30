---
name: phy-deficiency
description: Record a PhysGo/LLM deficiency or capability gap with evidence into PhysGo/DEFICIENCIES.md — one question at a time, dedupe by fingerprint, user confirms the entry, attribution stays unknown. Use when work was wrong or incomplete, the user says 工作不到位/没做对/重做/这步不对, or a capability gap should feed the next PhysGo upgrade; writes only the ledger, never state/assessment.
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
- ask_user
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
把“这次哪里不对”变成一条可复核、可聚合、可跨项目复盘的 deficiency 记录，写进项目根
`PhysGo/DEFICIENCIES.md`：症状、期望、实际、证据、影响、归因（默认 `unknown`）、升级面、
复现。只写账本，不写 state/STATE/CONTEXT/assessment/acceptance，不改代码，不自动关闭。
</objective>

## 定位

- **唯一入口**：用户主动记录 PhysGo 能力缺口/LLM 失败/流程缺陷；也可由模型在用户说
  “工作不到位/没做对/重做/这步不对/physgo 缺能力”时按 description 主动加载（L1，非确定性）。
- **不是状态**：`PhysGo/DEFICIENCIES.md` 是 append-only 的已知问题账本；resume/progress/
  suggest-next/run-plan 续跑都不读它，不得据此推断进度或待办。
- **不是自动修复**：本 skill 只记录事实与用户确认的归因；复核、反事实重放、升级排期都在
  账本之外。
- **相邻分工**：批量复盘/返工信号由 `/phy:save-work` 处理；交付缺口由 `/phy-run-plan`
  主会话写入（`来源=run-plan`）；单条用户主动报告走本 skill（`来源=user`）。

## 参数与入口

- 调用形态：`/phy-deficiency`（DSH 原生 skill 命令，kebab-case；`/phy:deficiency` 不是合法入口）。
- 可选参数：一段问题描述（“哪里不对/期望什么/实际什么”）；缺省时一次一问补齐，最多 5 问。
- 缺项目（无 `PhysGo/`）→ 停止并说明本账本是项目级；建议先进入项目，或由用户指定项目根。

## 流程

### Step 1：项目门

```bash
PHYSGO_BIN=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['executable'])")
"$PHYSGO_BIN" load project >/dev/null 2>&1 || { echo "not-a-project"; }
```

失败 → 不写入，说明 `PhysGo/DEFICIENCIES.md` 只存在于项目根。

### Step 2：一次一问（5 问，能从上下文拿到的就不问）

1. **症状**：哪一步没有达到预期？期望是什么、实际发生了什么？（1–2 句）
2. **影响**：影响哪条 `C*`、哪个交付物、或哪个能力面（规划/派发/执行/审查/写作/服务器）？
3. **证据**：路径 + 行号、命令 + 输出摘要、或会话 id + turn/step；至少给一个可复核的锚。
4. **升级面**：如果要改 PhysGo，最该动哪一面？
   `dispatch | roles | skill | preset | tool | model | env`（可空）。
5. **归因**：默认 `unknown`。用户明确说“框架没给上下文/模型自己错”时，只记录用户原话，
   不替用户升级成 `framework`/`llm`；复核后再改。

### Step 3：证据定位（不编造）

- 用 `git diff --stat`、`git status --short`、`ls`、`rg`/`grep`、`sed -n` 读实际文件；
  只写你真正读到的路径/行号/输出摘要。
- 没有任何文件/命令证据时，写 `用户口述：<原话摘要>`，并保持 `status=candidate`。
- 不贴密钥、`.env`、未发表数据正文；用路径指针或摘要。

### Step 4：去重

```bash
"$PHYSGO_BIN" deficiency report --root <项目根> --json
```

- 按 `症状+期望+实际` 找近似条目；已有同指纹 → 展示旧 `D-NNN`，问用户：
  “补一条新发生（`--force`）/ 复用旧条目 / 取消”。
- 不复用、不覆盖、不改旧条目的 `状态`；新条目可在 `处置` 里引用旧 ID。

### Step 5：用户确认（写入前）

把将要追加的完整块展示给用户（`## 日期 · 范围 · D-NNN` + 全部字段），明确问“确认写入？”。
未确认 → 不执行 `add`。

### Step 6：写入

```bash
"$PHYSGO_BIN" deficiency add \
  --cwd <项目根> \
  --symptom "<症状>" --expected "<期望>" --actual "<实际>" \
  --evidence "<路径#行号 / 命令输出摘要 / session id>" \
  --phase <NN> --plan <NN-MM> \
  --impact "<影响>" --code <BRIEF|ROUTE|TOOL|SKILL|PROMPT|MODEL|STATE|ENV> \
  --surface <dispatch|roles|skill|preset|tool|model|env> \
  --repro "<最小复现或反事实重放；没有写未复现>" \
  --status candidate --source user --attribution unknown
```

- `--code`/`--surface`/`--repro` 可省略；`--phase/--plan` 按当前工作对象填，缺省为 `project`。
- 默认 `candidate`；用户当场确认“这是真问题”可 `--status open`，但归因仍保持 `unknown`。
- 返回 `{ok, id, path, duplicate, fingerprint}`；`duplicate=true` 表示未写入。

### Step 7：回报

- 回报 `D-NNN`、路径、状态、指纹；说明“这是候选记录，不影响项目状态/验收”。
- 需要归因/排期时，交给后续 reviewer 或 `/phy-save-work` 的复盘块；本 skill 不自动派发。

## 条目 schema（与 `physgo deficiency add` 一致）

| 字段 | 必填 | 说明 |
|---|---|---|
| 状态 | 是 | `candidate`（默认）/ `open` / `accepted` / `fixed` / `stale` / `wontfix` |
| 来源 | 是 | `user`（本 skill）/ `save-work` / `run-plan` / `code-review` / `derivation-review` |
| 症状 | 是 | 期望什么、实际发生了什么 |
| 期望 | 是 | 本应达到的结果 |
| 实际 | 是 | 实际发生的结果 |
| 影响 | 否 | 哪条 `C*` / 交付物 / 能力面；缺省“未标注” |
| 证据 | 是 | 路径#行号 / 命令输出摘要 / session id |
| 归因 | 是 | `unknown`（默认）/ `framework` / `llm` / `env` |
| 升级面 | 否 | `dispatch` / `roles` / `skill` / `preset` / `tool` / `model` / `env` |
| 症状码 | 否 | `BRIEF` / `ROUTE` / `TOOL` / `SKILL` / `PROMPT` / `MODEL` / `STATE` / `ENV` |
| 复现 | 否 | 最小复现/反事实重放；缺省“未复现” |
| 处置 | 否 | 缺省“待归因”；关闭时引用新证据/用户原话 |
| 指纹 | 自动 | `sha1(date|scope|code|symptom|expected|actual)[:12]`，用于去重 |

## 归因纪律

- 记录者是可能犯错的模型：`symptom/expected/actual/evidence` 只写事实；`归因` 默认 `unknown`。
- `framework` 的判据是“brief/路由/工具面/上下文有缺陷，换更强的模型也会错”；`llm` 的判据是
  “上下文齐全、指令明确，仍然错”。两者都需要复核或反事实重放，不在记录时自判。
- `fixed` 需要新证据 + 复核结论；`accepted` 需要用户原话；记录者不得自行关闭。

## 禁止

- 不写 `state.json`/`STATE.md`/`CONTEXT.md`/`assessment`/`acceptance`/SUMMARY；不建 phase。
- 不把 `DEFICIENCIES.md` 当进度来源；不在 resume/progress/suggest-next 里引用它推断待办。
- 不自动修复、不自动派 reviewer/codex、不自动重试、不静默关闭。
- 不记录密钥/未发表数据正文；不编造路径、行号、命令输出或会话 id。
- 不把“用户不满意”直接记成 `framework`/`llm`；候选记录不进升级统计（需确认后 `open`）。

## Scientific Rigor Guardrails

- Use scientific skepticism and critical thinking by default: look for contradictions, missing anchors, overclaims, and failure modes before endorsing a result.
- Stress-test claims, including the user's preferred interpretation and your own first impression, without framing the user as an opponent.
- Agreement is not evidence. Do not mirror a preferred conclusion or a document's self-description unless the supporting evidence is actually present.
- Ground claims in inspected artifacts, cited sources, executed checks, or explicitly labeled background knowledge.
- If information or artifacts cannot be found, produced, read, verified, or reproduced, report that plainly and keep the status missing, failed, blocked, or inconclusive.
- Never fabricate references, numbers, derivations, files, figures, tables, logs, summaries, proofs, or claimed task completion. Do not use ungrounded fallback content as a substitute for missing evidence or failed execution.
- When certainty is not warranted, narrow the claim, lower confidence, and name the weakest anchor or disconfirming check still needed.

## > Next Up

- 继续记录另一条：`/phy-deficiency`。
- 汇总/排优先级：`physgo deficiency report --root <项目父目录> --since 30d --group layer,surface`。
- 一段工作收口：`/phy:save-work`（复盘块会把确认过的条目录入账本）。
- 下一步路由：`/phy:suggest-next`。
