# literature 受管操作

以下规则只适用于对应的受管功能。先核对当前状态、文件归属、可用工具和授权。普通目录的本地科研方法见 [SKILL.md](SKILL.md)。

> 定位：文献能力组（`literature`）的领域纪律与路由；覆盖 discover（search/watch）、ingest（reference_import/library）、verify（claim-source/claim_report/citation_audit）、synthesize（survey）。
> 边界：只提供科研语义、证据纪律与子动作路由，不定义权限或审批实现；不写 acceptance，不把离线快照冒充在线核验；旧 `citation-audit`/`literature-watch`/`literature-search`/`survey-write`/`reference-import`/`reference-library`/`claim-source-verify`/`physgo-literature` 名称仅作 alias。

硬纪律：
- **locator 必要条件**：没有非空 locator（或等价原文定位）不得写成 supported；claim_report 聚合时 locator 缺失即 fail-closed。
- **notes 非证据**：笔记、摘要、二手转述和待核线索只作检索入口，不能当原文证据，也不能替代来源 locator；所有结果携带 `notesAreNotEvidence: true`。
- **联网与离线**：普通公开检索/读链接/论文下载按宿主公开策略可用（不绕过 A04 权限）；`workflow_apply literature search/watch` 仍要求 `connectors.web.enabled=true` 与宿主注入且未禁用的 `WebConnectorPort`，否则 `DISABLED` fail-closed 零写；显式离线/`PI_OFFLINE` 或配置 `off` 时零网络请求，未配置通用搜索时明确报告缺搜索配置而非“无结果”，`web_fetch`/`paper_*` 仍独立可用。离线替代不伪造 live 结果；成功只认真实回执，未执行时如实标为未核验。
- **阅读深度分开**：区分书目/摘要（metadata-only）、已下载、已抽取正文、实际读到某段/页/公式；只有书目记录或 HTML 登录页不能声称已核对全文。claim-source 用 `readDepth`/`version`/`quote`/`context` 记录依据，notes 模板按 问题/方法/结论/与本研究关系/引用注意 五栏维护（题录入库标待读/未下载）；notes 永不作证据。
- **快问与正式记录分开**：快问只读相关原文/笔记并附关键 locator，不加载整套记录、不自动写 notes/STATE/CONTEXT；正式引用、复现或争议判断才回对应版本原文核对条件与符号方向。存量 `PhysGo/reference/` 用只读 `inspect target=references` 定位，不重复建库；用户触发 Save Work 或点名时才用受管 `referenceNotes`/`note_update` 增量更新 notes（保留手写内容、幂等、hash 冲突零写）。

## 子动作与路由（workflow_read / workflow_apply）

### discover（search / watch）
- `workflow_apply op=literature payload={action:"search",query,limit?,source?}`
- `workflow_apply op=literature payload={action:"watch",query|topic,window?,limit?}`
- 预览零网络；确认后经宿主 `WebConnectorPort` 执行一次 search（watch 为 one-shot，并标注新/已知命中）；成功/失败/超时/unknown 如实返回，超时为 `outcome:"unknown"` 且不自动重试；结果 `liveVerified:false`，不声称真实联网核验。

### ingest（reference_import / library）
- 批量入库：`workflow_apply op=literature payload={action:"reference_import",entries:[{key,title,authors,year,doi?,arxiv?/eprint?,version?,venue?/journal?,type?/entryType?,url?,locator?,refs?,mainContent?,notes?}],update?}`
- 上限 100 条；底层只维护唯一可编辑参考库 `references/ref.bib`（另有 `index.md`、`<key>/main.md`、`<key>/notes.md`）。
- 新 key append-only；相同 key + 相同内容幂等（`duplicateKeys`，零写）；相同 key + 不同内容冲突 `CONFLICT` 零写；显式更新需 `update:true` 且提供 `expectedHash`（或 `update:{expectedHash}`），缺失/不匹配即 fail-closed；已有 key 不重复创建条目。
- 已有参考库直接查：`workflow_read op=inspect payload={target:"references",query?}`（或 `target:"literature"`）。
- `record type=reference` 仍可用于单条 P0 写入（append-only，冲突默认拒绝）。

### verify（claim-source / claim_report / citation_audit）
- 记录 claim-source（P0 路径）：`workflow_apply op=record payload={type:"claim-source",phaseId,claim?,claimId?,statementId?,verdict:"supported"|"contradicted"|"insufficient"|"ambiguous",locator,source?,notes?,refs?}`；notes 非证据；locator 必需；同 `claimId` 换来源或版本须用新 key，不静默覆盖。
- 聚合报告：`workflow_apply op=literature payload={action:"claim_report",phaseId?,scope?:"phase"|"project",claimIds?,claims?}`
  - 读取已有 `records/claim-sources/<claimId>.json`（或已有 claim-source 直接生成，无需重跑前置），输出 `phases/<phaseDir>/records/claim-report.json` 或 `records/claim-report.json`。
  - 报告含 `verdictCounts`、`severityCounts`、`reportHash`、`reviewedStateHash`、`claimsHash`；`inspect target=literature` 检查 `stale`/`tamperDetected`；不覆盖 P0 `REVIEW.json`，不写 acceptance。
- 引用审计：`workflow_apply op=literature payload={action:"citation_audit",phaseId?,path?,report?}`
  - 本地确定性解析 `references/ref.bib`、TeX `\cite...` 与内联 `[@key]` 引用；返回 `findings`（缺 key/重复 key/未引用/元数据缺字段等）与 `uncovered`（语义未覆盖项）；不联网、不写 acceptance。
  - 报告写到 `phases/<phaseDir>/records/citation-audit.json` 或 `records/citation-audit.json`（`report:false`/`mode:"preview"` 可仅返回结果）；已有报告经哈希校验，篡改 fail-closed。
  - 只读检查：`workflow_read op=inspect payload={target:"literature",phaseId?,limit?}`。

### synthesize（survey）
- `workflow_apply op=literature payload={action:"survey",phaseId,title?,topic?,outline?,sections?,references?,claims?,candidate?,update?,notes?}`
- 从已有 `references/ref.bib` 与 claim-source 记录生成 survey 候选，写到 `phases/<phaseDir>/work/candidates/survey-candidate.json`（确认/备份/原子/读回）；候选为 advisory、`acceptance:false`。
- 已有候选：内容相同幂等零写；内容不同且未提供 `update`/显式 `candidate` 时 `CONFLICT`，不静默覆盖；已有候选经 `inspect target=literature` 审查；无 references/claims 且无显式候选时缺前置 fail-closed。

## 与手稿证据链协作（只读优先）

- 阶段报告与 claim_report 是阶段证据汇总，**不等于**稿件中的句子已被支持；手稿句子↔证据核对走只读 `workflow_read op=audit kind=manuscript-evidence`（正向按句回查 / `recordId` 反查摘要、图注、正文与另一语言版本），只给建议与候选段落，不自动改稿。
- 同一命题多来源：一条 claim-source 只表达一个来源判断；`statementId` 可聚合跨来源/跨稿件判断，claim_report 保留每个来源的 verdict/source/locator/版本条件与反例，不按票数/日期/最后写入裁定。
- 语句强度：条件结果、反例与 ambiguous/insufficient 来源必须保留限定语；引用格式/排版整理无需重跑全文核验，但把“提示/条件”改写为“证明/普遍成立”必须重查关键原文与定位。

## 中段入口

- 已有 `references/ref.bib`：直接 `claim_report`/`citation_audit` 或 `reference_import` 增补；不强制重跑 search/import 前序。
- 已有 `records/claim-sources/<claimId>.json`：直接 `claim_report` 聚合或 `survey` 生成；也可直接用 `inspect target=literature` 看现状。
- 已有 survey candidate：先 `inspect target=literature` 审查，再用 `update:true`/显式 `candidate` 更新；重复相同输入幂等。
- 缺前置（无 ref.bib、无 claim-source、无 phase/目录、缺少 expectedHash 等）明确说明缺什么并 fail-closed；重复调用幂等或报冲突，不静默覆盖。

## 检查点与输出

- 审查结果列出 code、severity、locator 与 expected/actual 依据；区分离线元数据核对与需要人工语义判断的部分。
- 与推导/手稿协作时，不把文献引用核验当作物理正确性证明，也不写 acceptance 或自动 promote。
- 写入参考库、报告、候选或记录前展示变更摘要并等待确认；失败保持旧文件，不产生半写入；备份/原子/读回由写入事务保证。
- 关闭 phase 走独立 `close` 高门，不由本 skill 写 acceptance；文献复核可保留 `workflow_apply op=record type=review kind=literature`（advisory）。
