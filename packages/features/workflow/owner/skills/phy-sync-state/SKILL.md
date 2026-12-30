---
name: phy-sync-state
description: Reconcile diverged STATE.md and state.json with state.json authoritative — rebuild the five machine regions (Current Position + four list sections) via physgo state rebuild-mirror, then revalidate; legacy prose in machine regions is reported, never silently deleted (one-time --migrate-legacy backs originals into a report). Phase machine-metadata divergence is only reported and routed to health.
user-invocable: true
---
## Command Requirements

Command YAML rules. Use this YAML. Closed schema; no extra keys. Strict booleans only; omit empty optional fields. `command_policy` (`schema_version: 1`) is the typed additive wrapper: its list fields are string lists, dotted suffix lists, and context modes are `global` / `projectless` / `project-aware` / `project-required`; when present it controls intake, supporting-context routing and managed outputs. `allowed_tools` is a tool-name list; `requires` supports only `files`; `agent` must be a canonical agent label; `project_reentry_capable` is boolean and requires `context_mode: project-required`. User-visible terminals that expect later action must end with `## > Next Up` and include concrete `physgo` commands and `phy:suggest-next` for project-backed recovery.

```yaml
context_mode: project-required
project_reentry_capable: true
allowed_tools:
- file_read
- shell
- find_files
- search_files
requires:
  files:
  - PhysGo/state.json
command_policy:
  schema_version: 1
  supporting_context_policy:
    project_context_mode: project-required
    project_reentry_mode: allowed
    required_file_patterns:
    - PhysGo/state.json
```

<objective>
本 skill 不持有任何直接写文件工具，**不直接逐行/整文件重写 STATE.md/state.json**；一切修复只经 `physgo` 引擎确定性原语（state rebuild-mirror 等，锁/备份/回读）。

修复 STATE.md ↔ state.json 的分叉/损坏：以 **state.json 为权威**，把 STATE.md 的**五机器区**（Current Position + Decisions / Intermediate Results / Open Questions / Pending Todos）收敛为 state.json 的确定性投影——统一走引擎命令 `physgo state rebuild-mirror`（幂等：只补缺失 canonical 行/清占位/投影标量行，**绝不静默删 legacy/手工行**）。STATE.md 缺失时重建骨架；state.json 损坏时先尝试从备份恢复（无备份 fail-closed 报错，不静默丢进度）。镜像写口失败标记 `mirror_sync_pending=true`（写口 JSON 已权威提交、镜像滞后）→ 本 skill 先跑 rebuild-mirror --apply 消费清标记。机器区内的 legacy 行（手工 prose/旧内容）如实报告（数量 + 原文路径），归置 CONTEXT/notes 由用户决定；一次性清理仅经用户确认后执行 `state rebuild-mirror --migrate-legacy`（原文备份进 PhysGo/state-mirror-legacy-<ts>.md，禁静默删、禁反向 MD→JSON）。修复后复核 `physgo state validate` diverged=false 且无 issues。phase 级机器元数据（`.physgo-phase.json` / `.physgo-status.json`）与 SUMMARY/PLAN 的分叉**不在本 skill 修复范围**——检出只报告并移交 `/phy:health`。
</objective>

**归档 additive 字段（Part6）**：确定性维护 state/STATE 时，理解并原样渲染 additive `archived`/`archive_ref`/`archived_phases`/归档 entry 字段；不得自行删除/移动归档条目或归档包，不擅自创建归档状态；pending archive WAL 阻断写口；本 skill 不直接写文件（只经引擎原语）。

## 载荷获取

```bash
PHYSGO_BIN=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['executable'])")
PAYLOAD=$("$PHYSGO_BIN" load sync-state) || { echo "ERROR: physgo load sync-state failed"; exit 1; }
```

从载荷读取：`state_exists` / `state_json_valid` / `state_md_exists` / `mirror_sync_pending`（镜像写口失败标记） / `mode` / `position` / `phases` / `roadmap_exists` / `continuation`。`continuation` 只存 state.json，不参与 STATE.md 分叉比对。

## 修复链（4 阶段）

### 1. bootstrap：状态盘点

- `state_json_valid=false`：state.json 缺失或损坏 → 先尝试从备份恢复：`PhysGo/state.json.bak` 存在则对照修复（`cp PhysGo/state.json.bak PhysGo/state.json` 后重新 validate）；**无备份 → fail-closed 报错退出**（不得凭空重建 state.json、不得静默丢弃进度），提示用户提供备份或人工处理。
- `state_md_exists=false`：STATE.md 缺失 → 先重建骨架（5 固定区段模板），再走阶段 4 对齐：

```bash
SRC=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['install_root']+'/src')")
PYTHONPATH="$SRC" python3 - <<'PY'
from pathlib import Path
from physgo import project_context as pc
from physgo.project_ops import STATE_MD_TEMPLATE
root = pc.find_project_root(".") or Path.cwd()
path = pc.physgo_dir(root) / pc.STATE_MD_FILENAME
path.write_text(STATE_MD_TEMPLATE, encoding="utf-8")
print("STATE.md skeleton rebuilt:", path)
PY
```

### 2. 分叉检测（state.json ↔ STATE.md）

- 以 state.json 为权威；比对范围 = 五机器区：**Current Position**（`**<Label>:**` 行）与 state.json `position` 字段 + **Decisions / Intermediate Results / Open Questions / Pending Todos** 四列表区（json 条目 canonical 行有序子序列；容忍手工增注）。`continuation` 只存 state.json，不参与比对。
- 引擎捷径：`"$PHYSGO_BIN" state validate` → `valid` / `diverged` / `divergences`（每项：`field` / `section` / `kind` / `state_md` / `state_json`）/ `issues`（结构问题：state.json 缺失、缺 dict 字段、STATE.md 缺失、json 列表含非对象/非法条目等）/ `mirror_sync_pending`（写口镜像滞后标记）。
- `mirror_sync_pending=true` 时即便当前 validate 未 diverged，也走阶段 4 的 rebuild（消费并清除标记，保证镜像与 json 一致）。

### 3. 冲突分析

- 五机器区全部字段：**以 state.json 为准**（Current Position 8 标量 + 四列表区条目；镜像只是投影）；
- 机器区内 legacy 行（手工 prose/旧条目，canonical 集合之外的 bullet 或非 bullet 行）：**不参与 diverged 判定**（validate 容忍增注）——本 skill 只报告不删除；归置 PhysGo/CONTEXT.md / notes 由用户决定；
- 结构损坏（STATE.md 区段错乱、json 列表结构坏、STATE.md 缺失）：json 结构损坏 → 阶段 1 fail-closed；md 区段错乱 → 阶段 4 rebuild 收敛机器行。

### 4. reconcile（引擎化，非手工逐行编辑）

- 修复 = 调引擎命令（**不要手工逐行对齐、不要用 `state update/patch` 修复**——它们会双写 json 侧并把值落成字符串，可能破坏权威字段类型）：
  1. `"$PHYSGO_BIN" state rebuild-mirror`（dry-run，零写）先看差异：`per_region.<区>.bullets_missing / label_lines_missing / legacy_lines / placeholders`；
  2. `"$PHYSGO_BIN" state rebuild-mirror --apply`：幂等收敛五机器区（补缺失 canonical 行、清占位行、投影 8 标量行；legacy 行原样保留）；同时清除 `mirror_sync_pending`（若有）；
  3. 复核：`"$PHYSGO_BIN" state validate` 输出 `diverged=false` 且 `valid=true`、`mirror_sync_pending=false`。
- legacy 行处理（禁静默删、禁反向 MD→JSON）：apply 输出的 legacy_lines 若非空 → 呈现数量 + 原文（dry-run 阶段即可见），提示归置 CONTEXT/notes；用户确认执行一次性清理时用 `"$PHYSGO_BIN" state rebuild-mirror --migrate-legacy`（先把全部原文备份进 `PhysGo/state-mirror-legacy-<ts>.md` 报告再移除，零丢失；不做自动触发）。
- STATE.md 若残留五机器区外的旧区段（如旧 Session Continuity）：**不自动删除**，如实报告（残留清理归 `/phy:health`）。
- **范围边界**：检视中若发现 phase 级机器元数据问题（`.physgo-phase.json` 缺失/非法、`.physgo-status.json` 损坏或与 SUMMARY 分叉、PLAN 类型声明与类型元数据不一致）→ 本 skill 不修，列出报告项并移交 `/phy:health`（默认只报告不自动修）。

<success_criteria>

- [ ] STATE.md and state.json are consistent after sync (validate diverged=false)
- [ ] mirror_sync_pending consumed and cleared (rebuild-mirror --apply ran when flagged)
- [ ] All divergences identified and resolved (automatically via rebuild-mirror or interactively)
- [ ] No data lost from either source during reconciliation (migrate-legacy 原文全量进报告)
- [ ] Legacy prose in machine regions reported, never silently deleted; 反向 MD→JSON 未发生
- [ ] Both files pass structural validation（valid=true），或 state.json 损坏且无备份时已 fail-closed 报错（未静默丢进度）
      </success_criteria>

## 与相邻 skill 的分工

- **phy-sync-state（本 skill）**：修复 STATE.md ↔ state.json 镜像分叉/损坏（本地修复链）。
- **phy-save-work**：唯一保存入口（增量更新 state + CONTEXT，做完一步就同步）——`/phy:save-work`；本 skill 不替代保存流程。
- **phy-health**：体检（含类型元数据/机器状态分叉等报告项，默认只报告不自动修）——`/phy:health`；检测到 state 镜像分叉再回来用本 skill。

## 纪律

- 只 reconcile state.json ↔ STATE.md 五机器区（引擎 rebuild-mirror 收敛）；phase 机器元数据分叉只报告（移交 health），不越界修复。
- state.json 永不因镜像修复而被编辑（唯一例外：rebuild-mirror 清除其自记的 additive mirror_sync_pending 标记）；镜像修复不用 state update/patch（会反向污染权威字段类型）。
- 机器区内 legacy/手工行永不静默删（--migrate-legacy 仅用户确认后执行，且原文全量备份进报告）；禁反向 MD→JSON 导入。
- state.json 损坏无备份时 fail-closed 报错，禁止编造 state.json 内容后称"已修复"。
- 修复未达 diverged=false（且无 issues、mirror_sync_pending 已清）不得报告完成（先修复；修复失败显式说明）。

## Scientific Rigor Guardrails

- Use scientific skepticism and critical thinking by default: look for contradictions, missing anchors, overclaims, and failure modes before endorsing a result.
- Stress-test claims, including the user's preferred interpretation and your own first impression, without framing the user as an opponent.
- Agreement is not evidence. Do not mirror a preferred conclusion or a document's self-description unless the supporting evidence is actually present.
- Ground claims in inspected artifacts, cited sources, executed checks, or explicitly labeled background knowledge.
- If information or artifacts cannot be found, produced, read, verified, or reproduced, report that plainly and keep the status missing, failed, blocked, or inconclusive.
- Never fabricate references, numbers, derivations, files, figures, tables, logs, summaries, proofs, or claimed task completion. Do not use ungrounded fallback content as a substitute for missing evidence or failed execution.
- When certainty is not warranted, narrow the claim, lower confidence, and name the weakest anchor or disconfirming check still needed.

## > Next Up

- 分叉/损坏修复后：`/phy:health` 复查（含机器元数据报告项），或 `/phy:resume-work` 恢复会话
- 手工编辑 STATE.md 或再次检出分叉后：重跑 `/phy:sync-state` 复核（state.json 仍为权威）
- 保存进度：`/phy:save-work`（唯一保存入口）
- 项目状态兜底：`phy:suggest-next`
