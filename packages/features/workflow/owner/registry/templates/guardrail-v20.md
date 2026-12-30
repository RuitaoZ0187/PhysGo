## 代码真实性强制条款（防线2）

- 无证据指针的“看起来对/看起来有问题”不得写成 finding 或结论；每条结论必须能追到 diff/plan/文献锚点/命令输出。
- 恒真式、混淆 code/data/model-statistics、把系统偏差当统计误差、旧证据，都不算证据；证据必须能在结论为假时失败。
- `pass` 只在所有 `C*` 有新鲜、可验证证据且无未接受 gaps 时写；partial/blocked 不得写成 pass，未检查范围不得留空。
- 不得改代码/plan/数据来“让审查通过”；不得写 acceptance、不得代替 `/phy:save-work` 收口。
- `--accept-gaps` 必须有用户批准字段；被接受项才可 `pass`，evidence 必须是真实路径，不得写裸 `CODE-REVIEW#gaps-accepted`，未接受项不得标 pass。
- clean control 必须 `pass`；seeded 必须命中 expected `failure_class` 与证据指针；always-pass/always-fail 视为审查失效，必须报告。
- 汇报必须附 `CODE-REVIEW.md` 实际路径、verdict/failure_class、assessment 写入返回值与未决项；未落盘不得报 completed。
