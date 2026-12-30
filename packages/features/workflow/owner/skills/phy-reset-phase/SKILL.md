---
name: phy-reset-phase
description: Delete or revise a phase — deletion on explicit user request (physgo phase remove, recycle bin first), revision via the reopen chain (PLAN append, status stale marking, context reopen). Closeout and re-acceptance belong to save-work.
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
- file_edit
- shell
- find_files
- search_files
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
phase 删除 / reopen 修订的统一入口（按目标 phase 的工件与机器状态三档分流）。**删除仅在用户明确要求时执行**（`physgo phase remove`；已完成 phase 须先出归档建议并 `--force`）；**修订一律走 reopen 链**：追加/修订 0X-PLAN.md（活文档免审核）→ 经 `status_ops.mark_stale` 使相关 assessment/acceptance/phase_acceptance 失效（标 stale，保留历史值）→ CONTEXT 重开进行中 + 错误尝试索引 + 废弃产物归档建议（人工门）→ state 记录 → 建议 plan-phase rebase 或收口 save-work。已完成 phase 的类型修改只能经本路径（先 reopen 失效再 set-type，不得直接改）。
</objective>

## 定位

按目标 phase 状态分流（不按 position 顺序判定）：

- **未来 phase**（无任何工件与机器记录：无 0X-PLAN.md / 0X-SUMMARY.md / 0X-CONTEXT.md，`.physgo-status.json` 无 plans 记录，项目级 CONTEXT.md 无该 phase 区块条目）→ 可删除（决定不再做）；
- **进行中 phase**（有 PLAN/工作记录，未定稿）→ reopen 修订；
- **已完成 phase**（载荷 `phase_completed=true`——机器唯一完成真值；不按 SUMMARY 存在或手工组合 acceptance 判定）→ reopen 修订（推翻结论/补新方向）；删除须 `--force` 且只在用户明确要求时，内容先归档（SUMMARY/PLAN/CONTEXT 工件用于归档与内容保护分类，不参与完成真值）。

机器状态来源（读）：`physgo load phase-op <N>` → `phase_type` / `type_status` / `phase_status`（`.physgo-status.json`：plans 的 assessment/acceptance、phase_acceptance、session + `file_status`）。`.physgo-status.json` 损坏（file_status=invalid / phase_status=null）→ fail-closed：先 `/phy:health`，不做删除/reopen 判定。

- **归档 phase 边界（Part6）**：已归档 phase 的 reopen/删除前必须先走 Part6 archive restore（plan+apply），不得直接改归档树/旧 archived 路径；不调用旧归档移动写口（冻结只读）；不改旧 legacy/removed 条目；archive restore 后走既有 reopen/新 close 重审。

## 流程

1. **解析目标**：`phy:reset-phase <num> ["理由"]`（整数/十进制均可）；缺参 → usage 错误退出。修订时附理由。
2. **加载上下文**：
   ```bash
   PHYSGO_BIN=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['executable'])")
   SRC=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['install_root']+'/src')")
   PAYLOAD=$("$PHYSGO_BIN" load phase-op "$N") || { echo "ERROR: physgo load phase-op $N failed"; exit 1; }
   ```
   取 `phase_found` / `phase_dir` / `phase_number` / `phase_name` / `mode` / `roadmap_exists` / `has_plans` / `has_context` + 机器字段（上节）；未找到 → 列出载荷 `phases` 后报错退出。
3. **意图与档位判定**（与用户对话确认）：
   - 用户要求**删除**：先按下方"删除"节处理（已完成 phase → 归档建议 + 明确确认 + `--force`）；
   - 其他（返工、方向修订、结论推翻、改类型）→ **reopen**；未获明确删除要求一律走 reopen（保留审计轨迹）；
   - 目标是未来 phase 却要求"修订"→ 拒绝并提示删除或 `/phy:plan-phase` 规划。
4. **执行 reopen（修订链）**：
   a. **失效（机器状态）**：按修订范围经 `status_ops.mark_stale` 标 stale——单 plan 条目修订 → 指定该 plan；phase 级重开（推翻结论 / 已完成 phase 重开 / 改类型前置）→ 全量（plans + phase_acceptance）：
   ```bash
   PYTHONPATH="$SRC" python3 - <<'PY'
   from pathlib import Path
   from physgo import project_context as pc
   from physgo import status_ops as so

   root = pc.find_project_root(".") or Path.cwd()
   # plan="04-03" → 单 plan 失效；plan=None → 全 phase（plans + phase_acceptance）失效
   r = so.mark_stale(root, phase="04", plan="04-03")
   print(r)   # {"written": true, "plan": ..., "assessment_staled": n, "acceptance_staled": n, ...}
   PY
   ```
   返回 `{"written": false, "error": …}` → 按 error 修正后重试，不吞错。失效后提示用户：相关条目需重新评估（assessment）与重新拍板（acceptance 保留历史值）。
   b. **PLAN 追加/修订**：读 `PhysGo/<phase_dir>/0X-PLAN.md`，追加新 plan 条目或修订既有条目（大目标/完成标准/工作路径；活文档直接改免审核）。修订动到类型模板基础（方向整体重构 / 类型变更）→ 不手搓模板段，建议 `/phy:plan-phase <N>` rebase（按类型模板重新合并要求，见下）。
   c. **CONTEXT 重开**：项目级 `PhysGo/CONTEXT.md` 该 phase 区块标题若带"（已提升 → …）"标注 → file_edit 改回"（进行中）"，再追加新工作条目与总览更新（引擎函数）：
   ```bash
   PYTHONPATH="$SRC" python3 - <<'PY'
   from pathlib import Path
   from physgo import project_context as pc
   from physgo.context_ops import append_context_entry, update_context_overview, add_error_entry

   root = pc.find_project_root(".") or Path.cwd()
   print(append_context_entry(root, phase="04", plan="04-04",
         entry="reopen：<新工作一句话 + 关键结论/数字 + 证据路径>"))
   print(update_context_overview(root, text="当前焦点：Phase 04 / plan 04-04；上次活动：<ts>（reopen <理由>）\n<一句话项目现状>\n未完成主线：<……>"))
   # 被推翻的旧结论 → 错误尝试索引（一句话 + 归档路径）
   print(add_error_entry(root, entry="04-02 <被推翻的旧结论一句话> → 归档 archived/04-02-<slug>/"))
   PY
   ```
   d. **废弃产物归档建议**（人工门；Part6 独立事务）：出【归档建议】块交 Part6 受控 `physgo archive ...`（plan → 用户批准 → apply 独立事务）；不手工 `mkdir`/移动 `PhysGo/archived/**`、不直接改归档树/旧 legacy/removed 路径；数值数据/脚本在项目外工作区，不进 archived/。
   e. **state 记录**：`"$PHYSGO_BIN" state add-decision --phase "$N" --summary "Reopened Phase $N (<name>): <理由>" --rationale "<reason>"` + `"$PHYSGO_BIN" state update "Last Activity" "$(date +%Y-%m-%d)"`。
   f. **commit**（收窄清单）：`"$PHYSGO_BIN" git commit "docs(phase-$N): reopen — <reason>" --files PhysGo/phases/<N>-*/ PhysGo/CONTEXT.md PhysGo/STATE.md PhysGo/state.json`（可先 `physgo git pre-check --files ...`）。
   g. 收口交 `/phy:save-work`（完成后再提升 + SUMMARY 追加小节 + 重新拍板）。
5. **执行删除（用户明确要求时）**：
   - 前置：目标有内容（SUMMARY/PLAN/work 残留）→ 先出【归档建议】块交 Part6 `physgo archive` 独立事务（plan → 用户确认 → apply；不手工移动归档树）；
   - 再 `"$PHYSGO_BIN" phase remove "$N"`（引擎事务处理：**默认整树移入回收站 `PhysGo/archived/removed/<NN>-<slug>-<时间戳>/`，不 rmtree、可恢复**；含十进制子树、后续重编号、标准模式 ROADMAP 重编号、state position 回退；journal + 任一步失败逆序回滚）；已完成 phase（含 0X-SUMMARY.md）引擎默认拒绝 → 用户明确要求 + 已归档后加 `--force`；
   - **真删（清出回收站）只经用户显式二次确认**（确认"不再需要恢复"）后 `"$PHYSGO_BIN" phase remove "$N" --force --purge`（不可逆；默认路径永不 purge）；
   - `"$PHYSGO_BIN" state add-decision --phase "$N" --summary "Removed Phase $N: <name>" --rationale "..."` + Last Activity；`"$PHYSGO_BIN" git commit "chore: remove phase $N (<name>)" --files PhysGo/phases/ PhysGo/ROADMAP.md PhysGo/STATE.md PhysGo/state.json`（archived/removed 回收内容不入 commit；恢复走回收站）。
   - 自由模式同样委托 `physgo phase remove`（引擎支持 free：删目录 + state position 调整，无 ROADMAP 重编号）。
6. **已完成 phase 的类型修改（必经本路径）**：直接 `physgo phase set-type` 会被引擎拒绝（已完成档）。顺序 = ① 本 skill reopen（步骤 4a 全量 mark_stale，使 phase_acceptance/acceptance 失效）→ ② `"$PHYSGO_BIN" phase set-type "$N" --type <T> [--subtype <S>]...`——此时已非已完成档；若仍有执行记录/assessment 属档 3 → 需 `--force` + 用户明确确认接受失效后果（引擎输出 `invalidated` 报告 stale 数）→ ③ 紧接 `/phy:plan-phase <N>` rebase（PLAN 按新类型模板重新合并；未 rebase 前类型与 PLAN 声明不一致由 health 报告）。
7. **自由模式分支**：reopen 流程与标准模式相同（平铺目录无 ROADMAP）；删除全委托引擎（步骤 5）。

## 纪律

- 修订 = reopen：不建替代 phase、不新增替代工件；原目录与历史保留，新结论经 CONTEXT 追加 + SUMMARY 追加小节呈现。
- 删除只在用户明确要求时执行（已完成 phase 须 `--force` 且内容先归档建议/Part6 归档流程 + 拍板执行）；删除不可逆。
- reopen/reset 的失效经 `status_ops.mark_stale`（stale 标历史值，不删除记录）；本 skill **不写 acceptance 字段**（重新拍板唯一写口 = save-work 收口）。
- 0X-PLAN.md 修订 = 活文档直接改（免审核）；docs 推翻性修改仍走候选 → promote（save-work）。
- 手动重编号不出现（删除/重编号全部交给 `physgo phase remove`）；不直接编辑 STATE.md（只用 physgo state 命令）。
- `.physgo-status.json` / `.physgo-phase.json` 损坏时 fail-closed 交 `/phy:health`，不猜测不覆写。
- 汇报附证据路径；归档/删除/失效任一步未执行或引擎返回 error 未处理，不得报完成。

## > Next Up

- reopen 后：继续对话执行；新 plan 条目需规划引导用 `/phy:plan-phase <N>`（类型模板 rebase 同入口）；一段工作收口 `/phy:save-work`（提升 + SUMMARY 追加小节 + 重新拍板）
- 删除后：`phy:progress` 查看更新后的路线图，或 `phy:suggest-next` 继续当前工作
- 拿不准：`phy:suggest-next`
