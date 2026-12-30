---
name: phy-resume-work
description: Cross-session resume entry — read the loader resume view (CONTEXT history first, then position), confirm the starting point, dirty-mark the session, and resume work. In-session views belong to progress; saving to save-work.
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
- file_write
- ask_user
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
Resume research from the selected project's canonical state: restore the work scene (cumulative PhysGo/CONTEXT.md history + position latest focus + continuation handoff), confirm the resume point with the user, then mark the session dirty and enter work.
</objective>

## 载荷获取（自研加载器）

```bash
PHYSGO_BIN=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['executable'])")
SRC=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['install_root']+'/src')")
PAYLOAD=$("$PHYSGO_BIN" load resume-work) || { echo "ERROR: physgo load resume-work failed"; exit 1; }
```

从载荷读取：`mode`（free/standard）、`phases`、`position`、`continuation`（handoff 等）、`context_overview`、`context_recent`、`state_md_exists`、`roadmap_exists`、`bindings`、`project_contract`（含 `active_anchors`）、`convention_lock`、`intermediate_results`。载荷规范见 `docs/design/engine-interface.md`（physgo 仓库内）；恢复起点 phase 的类型/状态面按需附加读取：

```bash
# 二次加载：以 position.current_phase（或用户选定 phase）查询，resume 视图附带该 phase 的
# phase_type/type_status/phase_status（plans assessment/acceptance + session.dirty）/phase_docs_dir/phase_work_dir
CUR_PHASE=$(python3 -c "import json,sys;print(json.load(sys.stdin)['position'].get('current_phase') or '')" <<<"$PAYLOAD")
if [ -n "$CUR_PHASE" ]; then
  PHASE_PAYLOAD=$("$PHYSGO_BIN" load resume-work "$CUR_PHASE") || { echo "WARN: 焦点 phase 附加载荷失败（不阻断恢复）"; PHASE_PAYLOAD="{}"; }
fi
```

## 恢复流程（5 步）

组合逻辑 = **先读 CONTEXT（工作历史）→ 再看 position（最新焦点）**，两者合起来才是完整状态；`position` 是**最新焦点**（上轮实际工作的 phase/plan），"怎么走到这"由累积式 `PhysGo/CONTEXT.md` 历史还原。

### 1. bootstrap：项目识别

- 载荷 `state_exists=false` → 提示"不是已初始化的 PhysGo 项目"，引导 `/phy:new-project`，退出。
- 载荷 `state_json_valid=false`（state.json 存在但损坏）→ 提示先走 `/phy:sync-state` 修复，再恢复。
- 记录 `mode` 与 `phases`（自由模式为平铺列表；标准模式对照 ROADMAP）。

### 2. context_restore：先读 CONTEXT 工作历史

恢复对象 = 累积式 `PhysGo/CONTEXT.md`（总览 + 按 phase 分节 + 错误尝试索引；save-work 增量追加相关区块，永不覆盖）。

- **总览呈现**：载荷 `context_overview.exists=true` → 输出"项目上下文：`<path>`（<modified>）"，并呈现 `overview_text`（总览区文本：当前焦点 + 上次活动 + 未完成主线）；`overview_exists=false` → 文件在但总览区缺失，如实报告。`exists=false` → 跳过本步全部上下文输出，提示"新项目或尚未保存过上下文"，不得编造历史。
- **最近工作历史呈现（时间线式）**：逐条遍历载荷 `context_recent`（phase 数字序）：输出 `<phase>/<plan> <title>`；`completed=true` → 标"已提升"，细节在对应 phase 目录的 `<phase>-CONTEXT.md`（按 CONTEXT.md 指针行定位）；`completed=false` 且 `last_entry` 非空 → 附"最后一条：<日期：内容>"。这就是"上次在哪、干了什么"的骨架。
- **读全文还原细节**：用 read 读 `PhysGo/CONTEXT.md` 全文（累积式文件通常不长；跨 phase 跳跃历史都记录在各 phase 区块条目里，只有全文能还原时间线）。若文件超过约 200 行：用 grep 定位当前焦点区块（`^## Phase <current_phase>`、`^### <current_plan>`）与 `## 错误尝试索引`，按行号读各区块尾部最近 3-5 条；但 `context_recent` 显示多个 phase 有最近活动（跳跃工作）时必须读全文还原。
- **不读 `PhysGo/DEFICIENCIES.md`**：它是用户可见的已知缺陷账本，不是进度/完成度来源。resume 不解析、不据此推断待办；需要处理 deficiency 时由用户显式指定或走 `/phy-run-plan` 的交付报告。
- **LOGIC-MEMORY 检查（双区原则）**：LOGIC-MEMORY.md 只存在于外部代码/工作目录（当前目录或任意祖先目录），**PhysGo/ 内不复制**；存在 → 恢复结果提示"工作目录手册：<路径>"并先读它；不存在但工作涉及数值计算目录 → 建议 `/phy:logic-memory <目录>` 生成。
- **SERVERS.md 检查（phy-ssh-check 对接）**：`PhysGo/SERVERS.md` 存在 → 读它作为服务器侧状态基线（上传/进度/待办），恢复结果提示"服务器状态：<路径>（上次 <时间> 实测）"，并建议"需要最新实测可运行 `/phy:ssh-check`（只读巡检/输出建议 diff）"；不存在但项目涉及服务器计算 → 说明本技能不创建/写表；缺表由 owner/主会话经 `physgo server update-md`（canonical `section_ops`）或项目外预置创建，`/phy:ssh-check` 不直接写 `SERVERS.md`。
- **OVERLEAF.md 检查（phy-overleaf 对接）**：`PhysGo/OVERLEAF.md` 存在 → 读它作为 Overleaf 同步基线（绑定/方向规则/上次同步/待办），恢复结果提示"Overleaf 同步：<路径>（上次同步 <时间>，结果 <result>）"，并建议"查看或同步可运行 `phy-overleaf status`"；不存在但项目有手稿 → 提示可用 `phy-overleaf bind <项目名>` 创建。
- **归档焦点（Part6）**：若载荷/焦点 phase 带归档通知（`archived`/`archive_ref`/`archived_phases` 等 `verified`/`unverified`/`unaccepted`/`restored` 状态），只读显示归档通知 + restore 提示（经 Part6 archive restore），**不当作可写起点**、不给普通写下一步；不读 `archived/`/raw/work 正文；旧项目无归档字段行为不变；读序仍先 CONTEXT 历史再 position。
- **绑定 skill**：载荷 `bindings` 非空 → 恢复结果提示本项目的绑定 skill（路由建议优先考虑）。

### 3. state_restore：再看 position 最新焦点 + 修复门

- 读取 `position`（`current_phase`/`current_plan`/`status`/`last_activity`/`last_activity_desc`）——语义 = **最新焦点**；读取 `continuation.handoff`（`resume_file`/`stopped_at`/`note`），向用户呈现上次中断点。**此时才把焦点与 Step 2 的历史时间线对齐**：焦点 phase/plan 的最近条目给出"上次干到哪"。
- **修复门纪律**：position 分叉（state.json ↔ STATE.md 的 Current Position 区段不一致）未修复前：不规划、不执行、不写状态；输出修复选项（`/phy:sync-state`、`/phy:health`）。
- `state_md_exists=false` → 提示 STATE.md 缺失，走 `/phy:sync-state` 重建。
- **合同门**：`project_contract` 带 schema_version（载荷 `contract_gate_authoritative=true`）→ 恢复时呈现 `project_contract.scope.in_scope` 与 `active_anchors`（must_surface 引用锚点），后续规划/执行受其约束。
- **焦点 phase 状态面（二次载荷）**：呈现该 phase 的类型（phase_type/subtypes；type_status=missing → 提示补录 `physgo phase set-type <N> --type <T>`）与 `phase_status` 的关键状态：存在待拍板 assessment（无有效 acceptance → 提示保存时拍板）、旧 acceptance 被新 assessment 标 stale（→ 提示重新拍板）、`session.dirty`（上轮未收口 → 本会话先接续工作，收口归 save-work）。
- position 只回答"最新在哪"，跳跃历史由 Step 2 的 CONTEXT.md 时间线还原；勿把 position 当计划锚点做顺序推进。

### 4. routing + 人工门：呈现恢复报告并确认起点

**呈现结构**：

```
## 状态来源纪律

- `PhysGo/DEFICIENCIES.md`、`work/run/*/RUN-REPORT.md` 都不是 resume 的状态来源（边界见 `docs/design/v1.0.0-addendum-1.md` §5/§6）；运行记录只由 `/phy-run-plan` 的 `run-plan status` 判定。
- resume 只认 loader resume 视图（CONTEXT + position）、phase 元数据、CONTEXT/STATE.md 与运行工件；不因"缺陷已记录/未记录"推断进度。

## 恢复报告
### 项目总览
- 项目：<project_name>（mode: free/standard）；当前焦点：Phase <current_phase> / plan <current_plan>（position = 最新焦点）
- 上次活动：<last_activity>（<last_activity_desc>）；上次中断点：<handoff 的 resume_file/stopped_at/note>
- 项目合同：<in_scope 摘要 + active_anchors 的 id/locator>（contract_gate_authoritative 时呈现）
### 最近工作历史（时间线）
- <日期> <phase>/<plan> <内容> → <日期> <phase>/<plan> <内容> → 焦点切回 <current_phase>/<current_plan>
  （由 context_recent 骨架 + CONTEXT.md 全文还原；每条附 `PhysGo/CONTEXT.md:<行号>` 证据路径）
### 未完成事项
- 读 `PhysGo/state.json` 的 `pending_todos`/`open_questions` + CONTEXT.md 总览"未完成主线"；无记录则如实写"未记录"
### 下一步建议
- 由 Step 4 routing 给出（含"从哪继续"询问确认）
```

- 自由模式：输出"继续哪个 phase / 跑哪个绑定 skill"的建议（结合 `phases` 中未完成 phase 与 `bindings`）。
- 标准模式：按 position（最新焦点）+ ROADMAP（`roadmap_exists`）给出继续规划/执行/验证的建议；`roadmap_exists=false` 如实报告并退化为按 phase 列表建议。
- **人工门**：输出建议后用 `ask_user` 询问"从哪继续"（建议起点为主选项，附跨 phase / 绑定 skill 候选）。**用户确认前不自动继续**：不调用后续 skill、不开始规划或执行。

### 5. 会话起点置 dirty，进入工作

用户确认起点后、开始任何工作前，对起点 phase 置 `session.dirty = true`（status_ops.set_dirty；save-work 收口时清除——置位与清除是收口的两端）：

```bash
PYTHONPATH="$SRC" python3 - <<'PY'
from pathlib import Path
from physgo import project_context as pc
from physgo import status_ops as so

root = pc.find_project_root(".") or Path.cwd()
res = so.set_dirty(root, phase="04")          # phase = 用户确认的起点 phase（如 position.current_phase）
if not res.get("written"):
    print("NOTE: set_dirty skipped:", res.get("error"))   # phase 解析失败/不存在 → 如实说明，不报错退出
PY
```

- 置位成功（`{"written": true, "dirty": true}`）后进入工作：按用户确认的起点开始（对话执行按 PLAN 当前 plan 条目展开；需规划先 `/phy:plan-phase`，需核对先 `/phy:verify-work`）。
- 置位失败只提示不阻断恢复（起点 phase 可能尚未创建/编号异常）；在恢复报告与保存指引中如实说明。

## Scientific Rigor Guardrails

- Use scientific skepticism and critical thinking by default: look for contradictions, missing anchors, overclaims, and failure modes before endorsing a result.
- Stress-test claims, including the user's preferred interpretation and your own first impression, without framing the user as an opponent.
- Agreement is not evidence. Do not mirror a preferred conclusion or a document's self-description unless the supporting evidence is actually present.
- Ground claims in inspected artifacts, cited sources, executed checks, or explicitly labeled background knowledge.
- If information or artifacts cannot be found, produced, read, verified, or reproduced, report that plainly and keep the status missing, failed, blocked, or inconclusive.
- Never fabricate references, numbers, derivations, files, figures, tables, logs, summaries, proofs, or claimed task completion. Do not use ungrounded fallback content as a substitute for missing evidence or failed execution.
- When certainty is not warranted, narrow the claim, lower confidence, and name the weakest anchor or disconfirming check still needed.

## 完成报告强制条款（防线3）

- 恢复报告引用的每个进度/结论必须附证据路径（`PhysGo/CONTEXT.md` 相对路径 + 行号，或 `PhysGo/state.json` 字段）；无证据路径的进度声明不得输出为"已恢复"。
- 状态分叉、CONTEXT.md 缺失（`context_overview.exists=false`）、STATE.md 缺失、validate 失败必须如实报告并标 checkpoint/blocked；禁止跳过修复门后声称"上下文已恢复"。
- 顺序纪律：**先 CONTEXT 历史再 position**——跳过 Step 2 直接以 position 呈现 = 违反恢复语义，不得报 completed。
- 会话起点置 dirty：set_dirty 返回 `{"written": false, …}` 时如实说明（该 phase 的 dirty 标记未置位，收口端以实际写的为准）；不得静默吞掉。
- physgo_return.status：CONTEXT.md 读齐、证据在档、起点已确认（dirty 置位成功或已如实说明）才 completed；context_overview 缺失或分叉未修复用 checkpoint/blocked，不得美化。

## > Next Up

- 继续工作：按用户确认的起点直接对话执行（PLAN 当前 plan 条目），或 `/phy:plan-phase <N>` 先规划（phase 无 PLAN 时）、`/phy:verify-work <N>` 核对（收口前）。
- 拿不准下一步：`/phy:suggest-next`。
- 暂停保存：`/phy:save-work`（本会话结束前务必保存，收口清除 dirty，供下个会话恢复）。

- **旧项目绑定迁移提示（H-05）**：读取旧 `PROJECT.md` 绑定时容忍已删除/未知的旧技能名，不崩溃、不误路由、**不自动改写** PROJECT.md/用户配置；向用户说明旧入口已不再提供可调用技能，建议改用 `/phy:suggest-next` / `/phy:resume-work` / `/phy:new-project` 等替代入口，并在用户明确确认后手工更新绑定。
