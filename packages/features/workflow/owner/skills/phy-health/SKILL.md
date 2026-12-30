---
name: phy-health
description: 项目健康检查：跑 physgo health 逐项转表格 + Overall（默认只读）；--fix 先经确认，只修 state.json 权威的可自动修复项。触发：体检/修复需求；类型元数据缺失、SUMMARY 分叉等报告项只报告不自动修。
user-invocable: true
---
## Command Requirements

Command YAML rules. Use this YAML. Closed schema; no extra keys. Strict booleans only; omit empty optional fields. `command_policy` (`schema_version: 1`) is the typed additive wrapper: its list fields are string lists, dotted suffix lists, and context modes are `global` / `projectless` / `project-aware` / `project-required`; when present it controls intake, supporting-context routing and managed outputs. `allowed_tools` is a tool-name list; `requires` supports only `files`; `agent` must be a canonical agent label; `project_reentry_capable` is boolean and requires `context_mode: project-required`. User-visible terminals that expect later action must end with `## > Next Up` and include concrete `physgo` commands and `phy:suggest-next` for project-backed recovery.

```yaml
context_mode: project-required
project_reentry_capable: false
allowed_tools:
- file_read
- search_files
- find_files
- shell
- ask_user
command_policy:
  schema_version: 1
  supporting_context_policy:
    project_context_mode: project-required
    project_reentry_mode: disallowed
```

## 定位

项目健康检查入口，**默认只读**。所有检查由引擎 `physgo health` 确定性执行（含逐 phase 元数据/状态文件 fail-closed 检查 + `report_items[]` 报告项），本技能只负责：**渲染引擎输出 → 解释报告项 → 请求用户确认修复**——不做模型侧补扫、不改任何文件、不猜测。

- **checks[]**（决定 `valid`/Overall）：state.json、state↔STATE.md 一致性、STATE.md、ROADMAP.md（按 mode）、逐 phase `.physgo-phase.json`（缺失/损坏/非法枚举 → 失败，类型缺失需 set-type 补录）、逐 phase `.physgo-status.json`（缺失 = 新 phase 常态不报错；损坏 → fail-closed 失败）。
- **report_items[]**（只报告、**不改 valid**，引擎输出无问题时不带该键）：`plan_declaration`（PLAN 声明行 vs `.physgo-phase.json` 不一致）、`summary_divergence`（SUMMARY↔`.physgo-status.json` 分叉）、`plan_keys_declared`（`.physgo-status.json` 含 PLAN 未声明键 = 存量 ghost）。
- **归档/legacy 状态（Part6）**：引擎输出含归档包/指针/三态/restored/legacy 状态时只读报告：`archived` 的 `verified`/`unverified`/`unaccepted`/`restored` 与指针/摘要；**pending/corrupt archive WAL 为 blocker**；`unverified`/`unaccepted`/`restored` 属报告项**非 blocker**（仅归档包损坏才 blocker）；不自动归档、不改写摘要；`--fix` 只走既有同级 owner 委托（仅 state↔STATE.md 镜像），无归档/摘要修复路径。
- `--fix` canonical 两阶段确认（C14）：首轮 `physgo health --fix` 只读返回 `fix_plan[]`（唯一确定性 owner 项 state↔STATE.md 镜像分叉，含 target/before_sha256/proposed_after_sha256/owner="state_ops"/kind="state_mirror"）与 `confirmation_token`，零写不取写锁；第二轮 `physgo health --fix --confirm TOKEN` 锁内校验 token/before hashes/无 pending WAL 后才委托 `state_ops.state_rebuild_mirror` 同一 owner 原语 + D37 备份/回读/操作日志；`confirmation_stale`/`fix_blocked`/`E_WAL_PENDING` 零写。report_items/语义项/四文件/账本/历史一律没有 --fix 路径；health 默认只读，`health --docs` report-only 且不可与 `--fix` 同用。

引用关系：`phy-update` 更新后验证引用本技能；next_action 状态机在项目/state 损坏时把用户路由到本技能（与 `/phy:sync-state` 并列）。

## Step 1 参数与确认门

- 解析 `$ARGUMENTS`：含 `--fix` → 先执行只读预览 `physgo health --fix`（零写，取得 `fix_plan` 与 `confirmation_token`），逐项 `ask_user` 展示将被改写的目标/前后 hash 并等待用户明确确认；用户确认后才执行 `physgo health --fix --confirm <TOKEN>`。未确认/拒绝 → 退回只读模式，不写任何文件。
- 无 `--fix` → 只读，不写任何文件。
- 前置：`physgo` 在 PATH（install.sh 安装；缺失 → 提示先安装，不猜测路径）。
- 当前目录非 PhysGo 项目（向上找不到 PhysGo/）→ 如实报告无法执行，不跑不猜。

## Step 2 引擎检查

```bash
HEALTH=$(physgo health 2>&1)
RC=$?
```

- `RC != 0` 但 `$HEALTH` 是合法 JSON（含 `valid`/`mode`/`checks[]`）→ **正常渲染**：不健康项目也输出完整报告，不把 RC 当包装失败。
- `$HEALTH` 不是合法 JSON → 按命令失败处理：报告 `RC` 与输出，不渲染表格。

## Step 3 报告项解释与修复请求（全部只读；修复一律经用户确认）

若 `$HEALTH` JSON 含 `report_items[]`，逐条渲染（`check`/`detail`/`evidence`）。三类含义与处置：

- `plan_declaration`：PLAN 声明行与 `.physgo-phase.json` 不一致——**声明行不是权威**：只报告，不自动改任一侧，禁止手工单边改声明冒充改类型。处置 = 向用户说明差异，请求确认后走 `physgo phase set-type <N> --type <T> [--subtype ...]`（改类型）或人工修订 PLAN（改声明）。
- `summary_divergence`：SUMMARY ↔ `.physgo-status.json` 分叉——**判定以机器权威为准**（如 SUMMARY 声称已接受而 status 无对应 acceptance、机器已拍板而 SUMMARY 缺小节、SUMMARY 含未登记 plan 小节）。分叉修复 v2.1 前不提供自动修复：向用户如实报告差异，指引经 save-work/resume-work 收口或人工对齐。
- `plan_keys_declared`：`.physgo-status.json` 含 PLAN 未声明键（存量 ghost——assessment 写口已禁新 ghost，旧 ghost 会阻塞 phase 完成判定）。处置 = 如实报告，指引核对历史后人工清理该键（`.physgo-status.json` 内删除条目或重建），不自动改。
- 归档/摘要/legacy/restored 报告项（若引擎输出）：只读展示归档包/指针/三态/legacy 与摘要线索；pending/corrupt archive WAL 为 blocker；unverified/unaccepted/restored 非 blocker（包损坏才 blocker）；不自动归档、不改写摘要、不把摘要当证据。

`report_items` 不改变 `valid`/Overall；无 report_items 时正常项目无需额外动作。

## Step 4 展示

```
## Project Health

| 检查 | 结果 | 说明 |
|---|---|---|
| {check} | 通过/失败 | {detail} |
| ... | ... | ... |

**Overall:** {valid 为 true 时 健康 / 否则 不健康}
（另：N 项引擎报告项——plan 声明/SUMMARY 分叉/plan 键声明，只报告不自动修）
```

修复指引：

- 仅确定性 owner 项（state↔STATE.md 镜像）且用户逐项确认 → `physgo health --fix --confirm <TOKEN>`；修复后回读/日志与**复跑一次只读 health** 展示结果。失败保持原字节与脏状态，不重试自动修复。
- state↔STATE.md 镜像分叉也可走 `/phy:sync-state`（reconcile 流程）。
- phase 类型元数据检查失败（缺失/损坏/非法枚举）→ 指引用户确认后 `physgo phase set-type <N> --type <T> [--subtype ...]` 补录/修正（本技能不代写）。
- report_items 项 → 按 Step 3 逐条向用户说明并请求确认。
- 全部通过 → "All health checks passed."

## Scientific Rigor Guardrails

- Use scientific skepticism and critical thinking by default: look for contradictions, missing anchors, overclaims, and failure modes before endorsing a result.
- Stress-test claims, including the user's preferred interpretation and your own first impression, without framing the user as an opponent.
- Agreement is not evidence. Do not mirror a preferred conclusion or a document's self-description unless the supporting evidence is actually present.
- Ground claims in inspected artifacts, cited sources, executed checks, or explicitly labeled background knowledge.
- If information or artifacts cannot be found, produced, read, verified, or reproduced, report that plainly and keep the status missing, failed, blocked, or inconclusive.
- Never fabricate references, numbers, derivations, files, figures, tables, logs, summaries, proofs, or claimed task completion. Do not use ungrounded fallback content as a substitute for missing evidence or failed execution.
- When certainty is not warranted, narrow the claim, lower confidence, and name the weakest anchor or disconfirming check still needed.

## > Next Up

- 修复后复跑：`physgo health` 确认 Overall 健康
- 分叉未决：走 `/phy:sync-state`（reconcile 流程）
- 需要继续项目工作：`/phy:resume-work`
- 不确定下一步：`phy:suggest-next`

- **旧项目绑定迁移提示（H-05）**：读取旧 `PROJECT.md` 绑定时容忍已删除/未知的旧技能名，不崩溃、不误路由、**不自动改写** PROJECT.md/用户配置；向用户说明旧入口已不再提供可调用技能，建议改用 `/phy:suggest-next` / `/phy:resume-work` / `/phy:new-project` 等替代入口，并在用户明确确认后手工更新绑定。
