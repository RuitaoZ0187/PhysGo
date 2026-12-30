## 完成报告强制条款（防线3）

- PLAN.md 必须实际写入 phase 目录并回读验证后才可报完成；文件未落盘不得输出"规划完成"。
- 类型缺失/非法（`type_status != "ok"`）时未走 set-type 补录即起草 PLAN 或编造声明行 → 禁止报 completed（blocked + 路由补录）。
- 自查发现缺口必须原样列入"未解决缺口"并标 checkpoint/blocked；禁止删掉缺口后称"已全过"。
- literature 型方向未获用户拍板即进入 plan 起草/写盘 → 违反确认门，不得报 completed。
- physgo_return.status 与计划落盘状态一致：未写盘用 checkpoint，缺输入/缺型用 blocked，不得因用户催促写 completed。
- 汇报必须附证据路径：PLAN.md 相对路径 + 覆盖 phase 目标/claims 的对应章节行号。
