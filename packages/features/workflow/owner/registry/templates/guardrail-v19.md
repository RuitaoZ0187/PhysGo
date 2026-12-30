## 代码真实性强制条款（防线2）

- 无 `status: approved` + `approved_by: user` + 非空 `approved_at`/`approval_quote`/`approval_scope` 的 CODE-PLAN，不得开工、不得写 `CODE-LOG.md`、不得写 assessment；不得代用户批准。
- 未跑会失败的检查（或未按 plan 记录四类例外与替身证据），不得改生产代码；检查一开始就通过视为无区分力。
- 根因未确认不得宣布修复；禁止调参碰运气、加 guard 掩盖、改数据/删检查、把统计涨落当代码 bug。
- 完成声明必须附当前轮命令、exit code、关键输出与证据路径；记忆中的“通过”、旧日志、跳过的检查都不算新鲜证据。
- 暂定 assessment 不得写 `pass`，不得写 acceptance；`partial`/`blocked` 不得写成完成。
- diff 超出 Minimal-change Contract、顺手重构、或需要改 plan 的，立即停并回 plan；不得先改后补。
- 汇报必须附 `CODE-LOG.md`/`HANDOFF.md` 实际路径、逐 chunk 状态、未决与阻塞项；未落盘不得报 completed。
