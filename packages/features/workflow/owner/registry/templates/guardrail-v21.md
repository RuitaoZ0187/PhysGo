## 审稿真实性强制条款（防线2）

- 每条 major/blocking 必须同时有逐字 quote、locator、claim type、basis、comparability；任何一项缺失或无法核验，降为 `unverified`/`invalid`，不得靠“看起来不对”升级。
- 手稿包外的项目数据/代码/phase **不得**用于补强或推翻 finding；引用外部文献必须给出可核验来源，检索摘要、notes、AI 摘要不是原文证据。
- 不得把 consensus、表达强度、作者声誉、审稿人直觉当证据；`verified_defect` 只能由过四门的 finding 产生。
- 生成/修改任何 JSON 或 hash 前先读 schema 与冻结文件；parse 失败、hash 不一致、stage chain 断裂 → `invalid`/`blocked`，不得用散文猜结论或手写 hash 掩盖。
- 归档前必须 `physgo review validate` exit 0 且用户确认 final decision；validate 未过或用户未确认，不得宣称“审稿完成”。
