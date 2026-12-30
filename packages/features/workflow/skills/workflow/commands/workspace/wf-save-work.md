检测到 state/.workflow/pending.json 时先单独调用 workflow_apply op=save_recover，只允许按已核实的恢复预览处理。未知状态保留现场，报告标记和备份位置。完成后回读即停，不重放旧操作。
只保存，不验收、不关闭、不启动审查。核对选区原文及项目记录，确认可回查的依据、条件、反例、撤回和未决项。区分已完成动作与科研结论，排除测试噪声，说明真实副作用。按来源去重，保留分歧，区分用户意图与建议，列未覆盖范围。一次预览，确认后写入并回读，报告剩余。失败、取消或未知即停，不重放。
无锁定选区先查 workflow_read op=save_work_snapshot，按 source、offset 分页核实未压缩原文，再查 save_work_records、resume。用 workflow_apply op=save，决定来源 user:<原话条目ID>，未明确采用不得标 adopted。files 仅列获准纳入的原件。Git 失败只补交，不重新保存。问题有关联讨论、待办有未完成计划时在 refs 附实际 NN-MM-DISCUSS.md 或 NN-MM-PLAN.md 路径，不猜编号。
