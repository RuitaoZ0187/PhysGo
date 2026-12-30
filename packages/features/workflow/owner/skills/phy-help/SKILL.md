---
name: phy-help
description: physgo 命令索引 + 激活 skill（/phy:*）分组使用指南。触发：命令/skill 用法查询；只回所请求的帮助文本，不加项目分析或下一步评论。
user-invocable: true
---
## Command Requirements

Command YAML rules. Use this YAML. Closed schema; no extra keys. Strict booleans only; omit empty optional fields. `command_policy` (`schema_version: 1`) is the typed additive wrapper: its list fields are string lists, dotted suffix lists, and context modes are `global` / `projectless` / `project-aware` / `project-required`; when present it controls intake, supporting-context routing and managed outputs. `allowed_tools` is a tool-name list; `requires` supports only `files`; `agent` must be a canonical agent label; `project_reentry_capable` is boolean and requires `context_mode: project-required`. User-visible terminals that expect later action must end with `## > Next Up` and include concrete `physgo` commands and `phy:suggest-next` for project-backed recovery.

```yaml
context_mode: global
project_reentry_capable: false
allowed_tools:
- file_read
- search_files
- shell
command_policy:
  schema_version: 1
  supporting_context_policy:
    project_context_mode: global
    project_reentry_mode: disallowed
```

## 定位

physgo 使用指南入口：输出两样东西——① `physgo` 命令索引（默认索引 / `--all` 紧凑 / `--command` 单命令详情三种形态）；② 激活 skill（`/phy:*`）按 6 个 family 动态分组的使用列表（名称/描述/计数读 `registry/skill-catalog.json`，不硬编码）。

**只回所请求的帮助文本**：不做项目分析、不评论 git 状态、不加下一步建议。

调用形式：`/phy:help`（`$ARGUMENTS` 透传 `--all` 或 `--command <name>`；无参数走默认帮助）。

## Step 1 解析参数

- 无参数 / 不支持参数 → 默认帮助（`physgo help`）。
- `--all` → 紧凑命令索引（`physgo help --all`）。
- `--command <name>` → 单命令详情（`physgo help --command <name>`），只输出该命令详情。
- 参数只透传一次；`--all` 与 `--command` 同时出现 → 以 `--command` 为准。

## Step 2 命令索引

前置：`physgo` 在 PATH（install.sh 安装；缺失 → 提示先安装，不猜测路径）。

```bash
physgo help                     # 默认：常用命令索引（前 8 条 + 提示 --all）
physgo help --all               # 紧凑：全部命令一行一条
physgo help --command <name>    # 单命令详情
```

原样呈现命令层输出，不做改写或增删。

## Step 3 激活 skill 分组列表（默认/--all 形态附带；--command 形态不附带）

**数据源 A（优先，动态）**：

```bash
PATHS=$(physgo paths --json) || { echo "ERROR: physgo paths failed"; }
CATALOG=$(printf '%s' "$PATHS" | python3 -c "import json,sys; print(json.load(sys.stdin).get('skill_catalog') or '')")
SKILLS_DIR=$(printf '%s' "$PATHS" | python3 -c "import json,sys; print(json.load(sys.stdin).get('skills_dir') or '')")
```

- 读 `$CATALOG`（= `<install_root>/registry/skill-catalog.json`，`physgo paths --json` 的 `skill_catalog` 字段）→ `skills[]` 的 `name`/`description`/`family`。catalog 缺失、不可读、JSON 非法或 `skills` 为空 → 走数据源 B。
- 激活目录 = `$SKILLS_DIR`（缺省 `$HOME/.dsh/skills`）下实际存在的 `phy-*` 目录名集合。catalog 条目名不在该集合 → 该行标注 `（未安装）`；catalog 与激活目录都没有的 skill 不出现，不编造。
- 分组 = `family` 字段（6 值闭集）；中文组名按固定映射：`workflow` 会话与状态 / `literature` 文献 / `derivation` 推导 / `numerical` 数值 / `manuscript` 手稿 / `ops` 运维；组标题计数 = 该组 catalog 条目数（动态计算，不写死）。
- 渲染：组序固定 `workflow → literature → derivation → numerical → manuscript → ops`；组内按 catalog 顺序（name 字典序）；逐行 `- <name>：<description 原文>`（逐字采用，空描述照空显示）；未安装行尾加 `（未安装）`，仍计入组计数。输出后结束（本技能只回帮助文本，无后续动作引导）。

**数据源 B（回退：paths/catalog 不可用）**：扫描激活目录 `phy-*/SKILL.md` 的 frontmatter（`name` + `description` 逐字采用），按下方静态 6 族映射分组；映射表外的 `phy-*` 目录忽略（不猜族）。组标题计数 = 本次实际扫描到的该族条目数；映射内但未扫描到的名称如实标注在该组"未安装 N"里，不补写描述、不编造条目。

```python
# STATIC_FAMILY_FALLBACK：数据源 B 的唯一族映射；tests/test_help_catalog.py 解析本块，
# 断言其名称集合/族归属与 registry/skill-catalog.json 一致（防硬编码回潮）。
STATIC_FAMILIES = {
    "workflow": ("会话与状态", [
        "phy-add-phase", "phy-brain-storm", "phy-content-review", "phy-deficiency",
        "phy-new-project",
        "phy-plan-phase", "phy-reset-phase", "phy-resume-work",
        "phy-run-plan", "phy-save-work", "phy-show-phase",
        "phy-suggest-next", "phy-sync-state", "phy-verify-work",
    ]),
    "literature": ("文献", [
        "phy-citation-audit", "phy-deep-review", "phy-literature-check",
        "phy-literature-search", "phy-literature-write", "phy-reference-add",
        "phy-reference-manage", "phy-reference-review",
    ]),
    "derivation": ("推导", [
        "phy-derivation-execute", "phy-derivation-plan", "phy-derivation-review",
    ]),
    "numerical": ("数值", [
        "phy-code-execute", "phy-code-plan", "phy-code-review", "phy-logic-memory",
    ]),
    "manuscript": ("手稿", [
        "phy-peer-review", "phy-tex-review", "phy-tex-translate", "phy-tex-write",
    ]),
    "ops": ("运维", [
        "phy-health", "phy-help", "phy-overleaf",
        "phy-ssh-check", "phy-update",
    ]),
}
```

## Scientific Rigor Guardrails

- Use scientific skepticism and critical thinking by default: look for contradictions, missing anchors, overclaims, and failure modes before endorsing a result.
- Stress-test claims, including the user's preferred interpretation and your own first impression, without framing the user as an opponent.
- Agreement is not evidence. Do not mirror a preferred conclusion or a document's self-description unless the supporting evidence is actually present.
- Ground claims in inspected artifacts, cited sources, executed checks, or explicitly labeled background knowledge.
- If information or artifacts cannot be found, produced, read, verified, or reproduced, report that plainly and keep the status missing, failed, blocked, or inconclusive.
- Never fabricate references, numbers, derivations, files, figures, tables, logs, summaries, proofs, or claimed task completion. Do not use ungrounded fallback content as a substitute for missing evidence or failed execution.
- When certainty is not warranted, narrow the claim, lower confidence, and name the weakest anchor or disconfirming check still needed.
