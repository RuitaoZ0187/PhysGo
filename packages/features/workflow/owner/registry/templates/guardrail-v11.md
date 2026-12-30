## 完成报告强制条款（防线3）

- state validate 失败（valid=false 或 diverged=true 未修复）或 PhysGo/CONTEXT.md 增量未写盘时，禁止输出"保存完成"；先修复，修复不成功必须报 physgo_return.status=failed 并给出原始报错。
- acceptance 写入 / promote / 提升 / 删除 / 新文件创建未获用户确认即执行，或确认后执行但引擎返回 `{"written": false, "error": …}` 未处理的，不得报告 completed，必须显式说明；归档不在 close 执行，若交 Part6 须按 Part6 plan → 用户确认 → apply 独立确认。
- 不得跳过 Step 2（state patch）/ Step 3（CONTEXT 增量）/ Step 6（收口 + validate）声称保存成功；跳过任一步必须显式标 blocked 并说明。
- 本 skill 只写 acceptance（save-work 唯一写口）；assessment 由审查类 skill 写，save-work 不代写。
- physgo_return.status 用词：state 与 CONTEXT 均写盘、validate 通过、收口项（acceptance/promote/提升）均执行或已由用户明确暂缓，才可 completed；归档由 Part6 独立事务确认后另计，不属于本 close 收口项；部分写盘用 checkpoint，受阻用 blocked。
