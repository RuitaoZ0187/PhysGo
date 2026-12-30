---
name: project-state
description: 初始化或维护项目，管理约定、提醒与缺陷，修复状态或恢复移除的阶段。
---
# project-state

> 本方法可在任意目录按需加载，不依赖已安装的 workflow 工具。若当前目录绑定了 PhysGo 项目并提供 `workflow_read`/`workflow_apply`，先读当前状态再按需调用；未绑定或工具不可用时只用普通文件工具做只读分析与草稿，不修改项目、不伪造状态/确认/验收。外部服务与跨目录写入是否可用，以当前宿主实际启用的端口、工具和每次权限审批为准；不要假定已启用或可绕过确认。


> 定位：项目级治理与维护（init/ignore/conventions/contract/deficiency/reminders/phase 维护/repair）。
> 边界：`state/state.json` 是唯一写入权威（进度/待办/问题）；根目录 `STATE.md` 是由 state.json 当前方法/结果/适用边界渲染的现行视图（Save Work 维护，非第二写入权威）；不创建 WAL/RUN-STATE 或第二 state；提醒的 AI 回应与人类 resolve/reopen 分权。

## 子动作

- **init-ignore**：`workflow_apply init` 新建项目（正式项目要求本地 Git；拒绝旧 `PhysGo/state.json` 或非空根）；`workflow_apply maintain action=manage_ignore` 只改 `.gitignore` 受管块、保留用户手写行。
- **phase-maintenance**：`maintain action=phase_remove|phase_restore|phase_mark_stale|state_repair|state_derive`。`phase_remove` 默认可恢复回收（备份/trash），不 force/purge；`state_repair` 从有效备份/校验修复；`state_derive` 只读派生视图，不写镜像。
- **governance**：`maintain action=set_conventions|set_contract|record_deficiency|reminder_create|reminder_ack|reminder_resolve`；读取用 `workflow_read inspect target=conventions|deficiencies|reminders`。

## 纪律

1. **先读现状**：中段入口先 `workflow_read inspect target=conventions|deficiencies|reminders` 或 `state`，不覆盖已有文件/条目。
2. **最小治理**：conventions/contract 只做轻量结构化校验；不恢复旧 31 个 convention_lock 防御矩阵。
3. **缺陷记录**：缺陷/派发问题写入独立 deficiency 账本或 `records`，保留现象/原因/影响/后续；不伪造 review pass。
4. **提醒分权**：AI 只能 acknowledge/respond；resolve/reopen 需要人类确认；不自动删除提醒。
5. **失败零写**：路径越界/symlink/缺备份/损坏 JSON 必须 fail-closed 并报告未覆盖项。

## 数据与边界

- 内容文件（轻量，非第二 state）：`state/conventions.json`、`state/contract.json`、`state/reminders.json`、`records/deficiencies.json`；phase 回收/标记写入 `state/.workflow/trash/phases/<entryId>/` 与 `phases/<phaseDir>/STALE.json`；不使用旧 `CONVENTIONS.md`/`project-contract.json`/`DEFICIENCIES.md`。
- 中段入口：先 `workflow_read inspect`（conventions|deficiencies|reminders|state|phase）；已有 ledger/reminders 直接追加/ack/resolve；phase trash 用 `phase_restore`（支持 `phaseId`/`packageId`/`id`）；`state_derive` 只读派生不写镜像；`state_repair` 从有效备份校验修复（缺有效备份 fail-closed）。
- 边界：`manage_ignore` 只替换受管块并保留用户行；`phase_remove` 可恢复（trash + 状态快照），不 force/purge；`reminder_ack` 可 AI 确认但**绝不自动 resolve**；写需确认绑定 `previewDigest + baseStateHash`、备份/原子/读回、损坏/越界/symlink fail-closed。
