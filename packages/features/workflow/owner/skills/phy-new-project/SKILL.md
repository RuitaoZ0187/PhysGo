---
name: phy-new-project
description: Initialize a physics research project (standard roadmap-driven or free flat phases) via physgo project init, then construct and validate the contract. Use outside a PhysGo project; does not create phases or run research.
user-invocable: true
---
## Command Requirements

Command YAML rules. Use this YAML. Closed schema; no extra keys. Strict booleans only; omit empty optional fields. `command_policy` (`schema_version: 1`) is the typed additive wrapper: its list fields are string lists, dotted suffix lists, and context modes are `global` / `projectless` / `project-aware` / `project-required`; when present it controls intake, supporting-context routing and managed outputs. `allowed_tools` is a tool-name list; `requires` supports only `files`; `agent` must be a canonical agent label; `project_reentry_capable` is boolean and requires `context_mode: project-required`. User-visible terminals that expect later action must end with `## > Next Up` and include concrete `physgo` commands and `phy:suggest-next` for project-backed recovery.

```yaml
context_mode: projectless
project_reentry_capable: false
allowed_tools:
- ask_user
- file_read
- file_write
- shell
- search_files
- find_files
command_policy:
  schema_version: 1
  supporting_context_policy:
    project_context_mode: projectless
    project_reentry_mode: disallowed
```

<objective>
双模式建项目（标准研究 / 自由探索）：对话引导收集模式与项目身份 → `physgo project init` 生成完整 PhysGo/ 骨架 → contract 构造与校验（physgo contract validate + state set-project-contract）→ 引导式下一步（不自动建 phase、不自动跑调研）。文献调研不再是项目级预置目录或预热流程：文献工作 = 后续 literature 型 phase（由 add-phase --type 创建，主链收口）。
</objective>

## 定位

- 主链起点：项目外目录 / 无 PhysGo/ 处调用（项目外入口由 `phy:suggest-next` 路由到本 skill；旧启动入口已退役，不得声称可用）。
- 双模式：**标准研究模式** = ROADMAP.md 驱动的 phase 线性结构（最终出论文）；**自由探索模式** = 无 milestone/roadmap 树，项目 = 平铺 phase 列表（主题可互不相关）。
- 0.8 语义：phase 一律类型化——新 phase 由 `/phy:add-phase` 创建且 **`--type` 必填**（literature / derivation / computation / general）；本 skill 只建项目骨架，不建 phase。骨架**不再含 `PhysGo/literature/`**：文献调研以 literature 型 phase 进主链，文献原件/notes 落项目级 `PhysGo/reference/<key>/`（由 reference 族 skill 管理）。
- 引导式：骨架生成与 contract 校验后**不自动创建 phase/不自动跑调研**，只输出建议。

## 对齐确认（进入实现前，非批准门）

- 先分类并明说讨论档：`quick`（2–5 句方案）/`standard`（短设计+决策记录）/`deep`（分节设计+决策记录）；拿不准取重档，不降档。
- 一次只问一个关键问题，给 2–4 个真实选项 + 推荐；最多 3 轮调整，超过则总结分歧请用户拍板。
- **硬批准门**：用户明确同意前，不写正式产物、不实现、不移动文件；沉默/默认/自主模式都不算同意。
- 执行前必须落批准字段：`status: approved`、`approved_by: user`、`approved_at`、`approval_quote`、`approval_scope`；`quick` 也必须落 3–5 行 minimal 文件。
- 讨论记录默认 `status: draft`，不要求批准字段；需要记录时落 `<phase_work_dir>/discussions/DISCUSSION-YYYY-MM-DD.md`（有活动 phase）或用户指定路径。
- 没有 workflow 认领的开放设计 → 转 `phy-brain-storm`；本 skill 只处理自己认领的流程。

## 流程

1. **模式选择**（第一步，问用户）：
   - **标准研究模式**：ROADMAP.md 驱动（project init 生成标题 + 空 Milestone 1），适合有明确论文目标的项目；
   - **自由探索模式**：无 roadmap，phase 平铺；每个 phase 可绑定任意 skill（绑定写 `PhysGo/PROJECT.md` 的 `- 绑定 skill:` 行，如 `phy-logic-memory` / `phy-reference-manage`，或在对应 phase 工作中直接调用）。
2. **项目身份收集**（对话引导）：项目名、主题、研究问题、领域、in_scope / out_of_scope、锚点文献等；完整后才生成骨架。
3. **骨架生成**（先确认目标目录无 PhysGo/——project init 拒绝覆盖）：
   ```bash
   PHYSGO_BIN=$(physgo paths --json | python3 -c "import json,sys;print(json.load(sys.stdin)['executable'])")
   "$PHYSGO_BIN" project init --name "<项目名>" --mode <free|standard> --dir "<项目根>"
   ```
   产物核对（init 自动生成，缺失即引擎漂移，如实报错不静默跳过）：
   - 两模式：`PhysGo/state.json`、`PhysGo/STATE.md`（5 固定区段模板）、`PhysGo/PROJECT.md`（mode + 主题/绑定占位）、`PhysGo/CONVENTIONS.md`、`PhysGo/CONTEXT.md`（总览骨架"（新项目，尚无工作记录）"）、`PhysGo/phases/`、`PhysGo/reference/`；
   - 标准模式另加：`PhysGo/project/` 与初始 `PhysGo/ROADMAP.md`（项目名标题 + 空 Milestone 1）。
4. **contract 构造与校验**：按收集的信息构造 `project_contract` JSON（scope / claims / deliverables / references / acceptance_tests / forbidden_proxies；scope 必填 `question` + `in_scope`（列表）；claims 需 `id` / `statement`；deliverables 需 `id` / `path`），然后：
   ```bash
   cat <contract.json> | "$PHYSGO_BIN" contract validate - --mode draft   # 迭代至 valid
   "$PHYSGO_BIN" state set-project-contract <contract.json>              # 持久化（或 stdin：cat <file> | physgo state set-project-contract -）
   ```
   - **归档/骨架边界（Part6）**：不改项目骨架新建行为；不预建 phase 根 DISCUSSION/归档隐藏状态；新项目默认无归档结构；`ensure-ignore` 仅按 Part1 A3 用户批准显式执行（不自动调用）。
5. **引导式输出**（结尾指向下一步）：
   - 建第一个 phase：`/phy:add-phase "<描述>" --type <T>`——类型由用户在 add-phase 对话中确认：`literature`（文献调研）/ `derivation`（公式推导）/ `computation`（数据代码）/ `general`（显式选择的通用类型）；文献方向调研 = literature 型 phase（其规划模板自带方向/关键词讨论，无需预置流程）；
   - 建完 phase 后：`/phy:plan-phase <N>` 起草类型化 PLAN；
   - 下个会话：`/phy:resume-work`（读 `PhysGo/CONTEXT.md` 恢复；新项目首次恢复尚无工作历史属正常，按上述建议继续即可）。

## 纪律

- 引导式：骨架生成后**不自动创建 phase / 不自动跑调研**，只输出建议。
- 自由模式不推荐 roadmap / milestone 类命令（无 ROADMAP）；建议措辞不出现 roadmap 术语。
- 项目身份收集完整后才生成骨架；contract 必填字段必须填写且通过 `physgo contract validate` 才可持久化。
- 骨架生成前确认目标目录无 PhysGo/（拒绝覆盖）；init 产物缺失如实报错，缺失不静默跳过。

## > Next Up

- 建第一个 phase（两模式同）：`/phy:add-phase "<描述>"`——类型（literature/derivation/computation/general）在对话中确认，`--type` 必填
- phase 建好后规划：`/phy:plan-phase <N>`
- 下个会话：`/phy:resume-work`（读 `PhysGo/CONTEXT.md` 恢复）；拿不准下一步：`phy:suggest-next`

- **旧项目绑定迁移提示（H-05）**：读取旧 `PROJECT.md` 绑定时容忍已删除/未知的旧技能名，不崩溃、不误路由、**不自动改写** PROJECT.md/用户配置；向用户说明旧入口已不再提供可调用技能，建议改用 `/phy:suggest-next` / `/phy:resume-work` / `/phy:new-project` 等替代入口，并在用户明确确认后手工更新绑定。
