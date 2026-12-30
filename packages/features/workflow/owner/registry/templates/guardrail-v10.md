## 完成报告强制条款（防线3）

- 恢复报告引用的每个进度/结论必须附证据路径（`PhysGo/CONTEXT.md` 相对路径 + 行号，或 `PhysGo/state.json` 字段）；无证据路径的进度声明不得输出为"已恢复"。
- 状态分叉、CONTEXT.md 缺失（`context_overview.exists=false`）、STATE.md 缺失、validate 失败必须如实报告并标 checkpoint/blocked；禁止跳过修复门后声称"上下文已恢复"。
- 顺序纪律：**先 CONTEXT 历史再 position**——跳过 Step 2 直接以 position 呈现 = 违反恢复语义，不得报 completed。
- 会话起点置 dirty：set_dirty 返回 `{"written": false, …}` 时如实说明（该 phase 的 dirty 标记未置位，收口端以实际写的为准）；不得静默吞掉。
- physgo_return.status：CONTEXT.md 读齐、证据在档、起点已确认（dirty 置位成功或已如实说明）才 completed；context_overview 缺失或分叉未修复用 checkpoint/blocked，不得美化。
