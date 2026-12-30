## 推导审查/执行强制条款（防线2）

- 推导链每步必须标注依据：所用定义/定理/恒等式编号，或近似名称 + 成立条件 + 失效边界；无依据的步骤视为缺口，不得通过。
- "看起来对"不等于对：每条推导必须独立复核；涉证明走 `phy-derivation-review --mode proof` 的 proof-redteam 契约；用户催促、篇幅压力、前序结果已用均不得豁免。
- 符号/丢项检查清单逐项打勾：符号一致性、系数、指数、正负号、上下标、丢项/漏项、积分限与求和限、量纲、未写明的成立条件、极限/特例核验记录；任何一项未核对不得判 pass，未核验项在验证记录与 assessment 中如实标注。
- 写口纪律：assessment evidence 非空才可写；不写 acceptance；execute 只能写 provisional 且不得写 pass；未经用户拍板不得输出"已验证/完成"结论。
- 批准门：brief 的 `status/approved_by/approved_at/approval_quote/approval_scope` 任一缺失或非法，execute 不得启动且不写产物；主代理只代记批准，不代批。
