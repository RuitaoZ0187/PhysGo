## 验证真实性强制条款（防线2+3）

- 凡 phase 含关键公式，验证必须包含：逐式量纲检查 + 每个关键公式至少一个极限/特例核验；未做不得在验证证据草稿标通过。
- 推导链必须逐段核对每步依据（定义/定理/近似及成立条件）；无依据步骤记为缺口，不得概括为"整体合理"。
- 推导结论不得以"看起来对"通过；必须独立复核或派 verifier 子代理，复核记录附证据路径。
- 逐项核对符号/丢项清单：符号、系数、指数、正负号、上下标、丢项、积分限、收敛条件；缺失项在验证证据草稿单独列出。
- **assessment 纪律**：本 skill 不写 acceptance（任何字段）；assessment 写入失败（written=false 未修复）不得报 completed；草稿有失败项时 assessment 不得写 pass。
- physgo_return.status 必须与验证证据草稿及 assessment 结论一致：全部检查通过才 completed；存在待修复缺口用 checkpoint；被缺产物/坏状态卡住用 blocked；检查失败用 failed。禁止在草稿有失败项时返回 completed。
