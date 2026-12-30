---
name: review
description: 按判据复核研究成果，做深度审查、同行评议或整理审查交接。
---
# review

1、3、5 席仅是可选预设。按关键质疑在授权范围内沿公开线索回读文献原文、公式、反例与适用条件，记录版本和位置，禁止将私有稿件内容发送至公网。未取得正文标 metadata_only 或 uncovered 并说明影响。意见仅供参考。

> 本方法可在任意目录按需加载，不依赖已安装的 workflow 工具。若当前目录绑定了 PhysGo 项目并提供 `workflow_read`/`workflow_apply`，先读当前状态再按需调用；未绑定或工具不可用时只用普通文件工具做只读分析与草稿，不修改项目、不伪造状态/确认/验收。外部服务与跨目录写入是否可用，以当前宿主实际启用的端口、工具和每次权限审批为准；不要假定已启用或可绕过确认。


> 定位：独立复核/验证/审稿交接能力组，合并旧 content-review/verify-work/deep-review/peer-review/handoff。
> 边界：review 只给 advisory 结论；acceptance 仍只由 `workflow_apply close` 在明确用户确认下完成。

## 子动作（中段可独立调用）

- **verify**：`workflow_apply review action=verify|content`；逐条 criterion 给出 `pass|fail|uncovered|waived`（显式 `criterion_id` 用 `C1..` 不重复、不混用隐式编号），保留证据 locator 与真实性核验（`verified` 仅本地文件存在/sha256 或已核验声明，否则 `uncovered`，默认 verdict 不得在证据未核验时 pass）、`provenance`/`planCriteria`/局部复审保留未受影响 criteria 并重核验、未覆盖/豁免理由（waived 仅用户）。
- **deep-peer**：`workflow_apply review action=deep_review|peer`；deep-review 支持 `survey|single`；peer 支持 referee/panel 审稿包、reviewer 分配与隔离建议（advisory，不自动接受）。
- peer 席位预设支持 `seatPreset/seatMode` 与 `seats/seatCount`（`single`=1、`three`=3、`five`=5；与 mode/assignments/quorum 一致性校验，不匹配零写）；findings 必须带 `locator`、`claim`（原主张/引文）、`conditions`（适用条件，空白或未知须显式）及 `basis/evidenceRefs` 或 `uncovered`，否则拒绝零写；旧报告保持可读兼容。
- `onlineChecks`（可选，经宿主 `WebConnectorPort`）：只发送公开标识符/URL/query，不发送未发表稿件、本地路径或密钥；成功记录 `onlineVerification`（verified/evidenceRefs/retrievedAt/found），端口缺失/disabled/离线/失败标 `uncovered`+reason 并加入 uncovered，不伪称联网完成；报告恒 `dispatched:false/advisory:true/acceptance:false`，不自动派发/投票验收/不写 close/acceptance。
- **handoff**：`workflow_apply review action=handoff`；结构化交接文献/审查上下文与指针。

## 独立复核入口

科研工作区启用子代理后，按授权调用 `workflow_apply review action=independent`。mode=blind 时 scope 只给问题和必要条件，隔离上下文无工具。internal 只读检查指定产物。明确要求模拟审稿时才用 peer，另给公开 topic，seatPreset 选 single、three、five。各席独立返回意见，可能使用同源模型。检索摘要只用来找线索，逐项查阅公开原文和反例，再用 action=peer 的 onlineChecks 记录核验。离线、只读到摘要或未拿到全部席位时列明缺口。席位意见不代替验收。

## 纪律

1. **先读绑定**：已有 `REVIEW.json` 或报告时先 `workflow_read review`（需 `phaseId`，可选 `kind`）查当前绑定/陈旧；不把旧报告冒充对当前科学内容的审查。
2. **对象与标准分开**：content/verify/code/derivation/deep-review/peer 的对象、判据、证据标准不同；共享报告框架不等于同 verdict。
3. **独立与反例**：写明被审对象/范围/reviewer 角色/证据快照；寻找反例、替代解释与未覆盖项；区分机器可判定项与语义判断。
4. **冲突显式化**：review fail/blocked 与 close pass 冲突必须显式列出，默认不得升级；接受负结果需用户显式理由，不改写原审查。
5. **不写 acceptance**：review 记录/报告永远 advisory（`acceptance:false`），不自动 promote/accepted。
6. **独立审查不靠自述**：重要科研工作由未参与实现的独立审查者覆盖实际交付版本与关键前提；新上下文/隔离盲推按任务需要执行，无法证明隔离或同源模型时如实标注同源局限。不能把最后一个 reviewer 的 verdict 或任务分工表直接当作验收；具体缺陷保留原状态，豁免（waived）必须有用户明确决定；修订只使相关证据失效，未受影响证据保留、失效部分重审；否定/不可辨识/部分交付如实交付，不自动推进阶段或改写为阳性结论。

## 报告位置与边界

- `workflow_apply review` 子动作：`verify`（逐条 criteria `pass|fail|uncovered|waived` + evidence/findings 分类 `machine|semantic`）、`content`、`deep_review`（`mode=survey|single`）、`peer`（`mode=referee|panel`，审稿包/assignments/quorum/freshContext，仅 advisory 不派发/不自动接受）、`handoff`。
- 报告位置：`phases/<phaseDir>/reviews/` 下 `verify.json`、`content.json`、`deep-review-<mode>.json`、`peer-<mode>.json`、`handoff.json`；project 级 handoff 写 `records/reviews/handoff.json`；绝不覆盖 P0 `REVIEW.json`，固定 `advisory:true`、`acceptance:false`、`reportHash`；`provenance` 只记录自述与 `provenanceVerified:false`，矛盾（自称独立又同源）拒绝，不伪造独立。`close` 继承 review 的 negative/inconclusive/limitations/unresolved 与条件性 verdict，不得升级为 full/positive/pass；`acceptanceScope` 仅 `full|limited|none`，用户确认门不变。
- 中段入口：先读 `latestReview` 与同路径已有报告（`staleBefore`/`existing.staleReasons`）；已有 findings 可续补，peer 可沿用已有 packet 追加 assignments；报告损坏或 reportHash 被篡改 fail-closed 不覆盖。
- 边界：只写 advisory 报告，不写 state/REVIEW.json/CLOSE.json/acceptance；peer 不调用 SubagentPort/不真实派发；写需确认/备份/原子/读回，取消/拒绝/权限失败零写，路径拒绝 symlink/越界。
