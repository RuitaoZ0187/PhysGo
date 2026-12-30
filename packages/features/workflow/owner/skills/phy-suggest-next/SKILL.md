---
name: phy-suggest-next
description: Present the engine's machine-judged next action (physgo suggest-next) with bindings and type-aware skill pointers. Suggests only; never executes and does not scan work/ for closeout hints.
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
    project_reentry_mode: allowed
    required_file_patterns:
    - PhysGo/state.json
```

<objective>
项目引导层核心（兜底引用端）：引擎 `physgo suggest-next` 已消费 compute_next_action 机器谓词输出建议——本 skill 呈现"当前上下文摘要 + 机器建议清单"并做绑定/类型感知的呈现层补充，建议最有影响的下一步。**收口提醒以机器状态为准**（`.physgo-status.json` 的 `session.dirty` 与待拍板 acceptance；不扫 work/、不比 mtime）。只建议，不执行任何操作。
</objective>

## 定位

- 调用来源：用户 `/phy:suggest-next`；各保留 skill Next Up 的兜底引用端；`physgo suggest-next` CLI 命令同源。
- 路由与收口判定 = 引擎 `compute_next_action` 机器谓词输出；action_code → 呈现的 8 行映射与共享纪律见 `docs/work-kit/session-entry.md` §1/§2。本 skill 只做呈现与引导，不自行实现启发式判定。
- 排除：不执行任何操作（不保存、不规划、不建 phase、不进入对话执行）。

## 流程

1. **引擎建议（权威源）**：
   ```bash
   PHYSGO_BIN=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['executable'])")
   SUGGEST=$("$PHYSGO_BIN" suggest-next) || { echo "ERROR: physgo suggest-next failed"; exit 1; }
   ```
   载荷含 `mode` / `position` / `suggestions`（按机器判定生成：动作/理由/证据/skill 等；含收口与路由类建议）。
2. **CONTEXT 摘要（呈现上下文，file_read 直读）**：读 `PhysGo/CONTEXT.md`：
   - `## 总览` 区（当前焦点 + 上次活动 + 未完成主线）；
   - 进行中 phase 区块尾部最近 2–3 条工作条目；
   - `PhysGo/CONTEXT.md` 缺失/总览为空 → 如实说明"新项目或尚未保存过上下文"，不编造历史。
3. **收口提醒（机器状态驱动）**：引擎建议中涉及"未保存/待拍板 → `/phy:save-work`"的项直接呈现；需要向用户核实收口事实时，以焦点 phase 机器状态为准（不扫 work/、不比 mtime）：
   ```bash
   FOCUS_PHASE=$(printf '%s' "$SUGGEST" | python3 -c "import json,sys; print((json.load(sys.stdin).get('position') or {}).get('current_phase') or '')")
   [ -n "$FOCUS_PHASE" ] && "$PHYSGO_BIN" load phase-op "$FOCUS_PHASE"
   ```
   取 `phase_status.session.dirty` 与 `plans.<id>.assessment/acceptance`（**stale 不算有效**；assessment 存在而未拍板 = 待拍板项）→ 有则提示 `/phy:save-work` 收口并列出待拍板条目。
3b. **归档 notice（Part6）**：建议/载荷含 `archived` notice、`all_phases_archived`、`archived-unaccepted`、`archive_ref`/`archived_phases` 时，只读展示归档通知与 restore hint；**不给出普通写 next_action**，不把归档 phase 当可写目标；旧项目无归档字段行为不变。
4. **绑定与类型感知（呈现层补充，不改机器判定）**：
   - 项目绑定 skill：读 `PhysGo/PROJECT.md` 绑定行（或 `"$PHYSGO_BIN" load project` 载荷 `bindings`）→ 匹配的绑定 skill 加入建议并提示"可随时调用"；
   - 类型缺失：焦点 phase `type_status=missing`（经 `load phase-op` 载荷）→ 补一行 `physgo phase set-type <N> --type <T>` 补录建议；
   - phase 类型 → 对应族 skill 提示（呈现层映射）：`literature` → `phy-literature-search` / `phy-literature-check` / `phy-reference-add` / `phy-reference-manage`；`derivation` → `phy-derivation-plan` / `phy-derivation-execute` / `phy-derivation-review`；`computation` → `phy-code-plan` / `phy-code-execute` / `phy-code-review` / `phy-logic-memory` / `phy-ssh-check`；`general` → 按当前工作内容推荐。
5. **自由模式过滤（呈现层）**：载荷 `mode=free` 时，建议与措辞不出现 roadmap / milestone 类术语（自由项目无 ROADMAP）。
6. **输出**：先 CONTEXT 上下文摘要，再合并建议清单（编号 + 理由 + evidence 指针 + 具体 `/phy:` 命令或 `physgo` 命令），结尾指向下一步。

## 纪律

- 引导式：只输出建议，**不执行任何操作**。
- 机器判定字段（动作/优先级/evidence/requires_human）不改写、不增删；呈现层只做措辞、排序与绑定/类型提示。
- 收口提醒以 `session.dirty` 与待拍板 acceptance 为准：**不扫 work/ 目录、不比 mtime**。
- 归档 phase 只读通知 + restore 提示，不当作可写目标、不产生普通写 next_action。
- CONTEXT.md 缺失不编造历史；`physgo suggest-next` 失败如实报错（不拿启发式规则顶替）。
- 自由模式建议不出现 roadmap/milestone 措辞。

## > Next Up

- 机器建议含收口/待拍板项：`/phy:save-work` 收口（拍板归用户）
- 按建议清单继续：对话执行（当前 plan 条目），或 `/phy:plan-phase <N>` / `/phy:add-phase`（机器判定指向时）
- 跨会话：`/phy:resume-work` 恢复会话；不确定意图：直接询问用户
- 后续任何环节再需要下一步指引：重跑 `phy:suggest-next`

- **旧项目绑定迁移提示（H-05）**：读取旧 `PROJECT.md` 绑定时容忍已删除/未知的旧技能名，不崩溃、不误路由、**不自动改写** PROJECT.md/用户配置；向用户说明旧入口已不再提供可调用技能，建议改用 `/phy:suggest-next` / `/phy:resume-work` / `/phy:new-project` 等替代入口，并在用户明确确认后手工更新绑定。
