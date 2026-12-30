---
name: manuscript
description: 起草、修改、翻译或审阅 TeX 手稿，核对结论强度、图表和引用，编译排版。
---
# manuscript

正式保存中间科研报告时，用户未另行指定则默认中文 TeX 源和编译 PDF。区分编译、页面渲染和实际视觉核读，逐版本列已读页、缺页及未核项。只读文本不能证明排版正确。

> 本方法可在任意目录按需加载，不依赖已安装的 workflow 工具。若当前目录绑定了 PhysGo 项目并提供 `workflow_read`/`workflow_apply`，先读当前状态再按需调用；未绑定或工具不可用时只用普通文件工具做只读分析与草稿，不修改项目、不伪造状态/确认/验收。外部服务与跨目录写入是否可用，以当前宿主实际启用的端口、工具和每次权限审批为准；不要假定已启用或可绕过确认。


> 定位：起草、修改、核查论文手稿、TeX 排版或按需翻译时加载。
> 边界：只提供科研写作、确定性检查与受限编译路由；不定义权限或绕过确认；不强制固定章节模板，不写 acceptance，不自动 promote。

## 科学表述一致性

- **结论强度**：区分严格证明、解析结果、数值支持、条件结论与推测；有限数值趋势/拟合不能写成严格证明，需降到数值支持并写明范围、误差和假设。
- **总量与密度/每粒子**：明确 `E_total` 与 `E/N`、per-site、per-area 等归一化定义；正文、表格、图与代码使用同一归一化，不同定义的数值不可直接比较，换算须显式给出。
- **相关与因果**：相关关系不能表述为因果关系；因果断言需要相应机制或干预证据。
- **有限尺寸与热力学极限**：有限 `N`/`L` 的数值外推必须说明尺寸序列、外推假设与误差；不能把有限尺寸趋势说成已严格证明热力学极限。
- **近似与精确**：写清近似阶数、忽略项、适用域与误差范围；精确结论不得依赖未声明的近似。
- **图表/数据/公式/数值/引用一致**：表头、列顺序、单位、数值、公式符号、图例与正文/摘要一致；检查列互换、单位错配与引用 key 缺失/重复，引用必须可定位到版本与等式/表图号。离线审计只做确定性结构/数值检查；真实 TeX 编译与渲染视觉核对不在离线检查内，默认禁用且须宿主配置/进程端口与授权；未配置/未授权时标为 **BLOCKED** 并如实说明，不得声称编译或视觉通过。
- **翻译按需**：按实际双语需求翻译，术语保持等价、结构/引用/数值/单位/标签不变，结论强度不变；不强制固定模板或重型结构。

## project/ 手稿根（Full 能力组）

- 正式手稿工程根为 `project/`：`main.tex`、`main.zh.tex`（按需）、`main.pdf`（仅真实编译产物）、`main.brief.md`、`ref.bib`、`build/`、`figures/`、`backup/`、`review-*.md`。
- `project/ref.bib` 是从 `references/ref.bib` 可复现导出的副本；`references/ref.bib` 是唯一可编辑参考库，重名不同文献冲突必须人工解决，不静默覆盖。
- 每次覆盖写入/翻译/恢复前在 `project/backup/<stamp>/` 生成 manifest + 文件备份；写入采用原子写 + 读回校验；拒绝 symlink、越界、受保护路径（`state/`、`references/`、`records/`、`guides/`、`project/backup/`、`project/build/`、`project/translation/`）与跨 phase 路径。
- 每 phase 报告 TeX 可放 phase `work/` 或 `project/` 约定位置；不得自动替换主稿、不得写 acceptance。

## tex-write（四模式 × 三档）

- 模式 `report|tutorial|note|manuscript` × 深度 `quick|standard|deep`；流程：intake（目标/范围/读者/venue/素材/禁止改动项）→ brief → 用户确认 → 分节起草 → 自审 → 交付。
- writing-kit 资产（conventions / section-skeleton / translation-checklist）带 provenance 与 sha256；写入结果回报 kit 版本与哈希。
- 路由：`workflow_apply op=manuscript action=init_project|write_brief|write_draft|write_section`；已有 `project/main.tex` 或 phase `work/` 报告可直接 `write_section`/`write_draft`，不强制重跑 intake。

## tex-review（确定性检查 + 受限编译）

- 确定性检查：引用 key/label、表格列数与单位、数值单位、report-numbers、翻译不变量、环境/花括号结构、已有 `.log` 解析；输出 advisory 报告到 `project/review-*.md`，不判物理正确性、不写 acceptance。
- 路由：`workflow_apply op=manuscript action=review`；只读检查走 `workflow_read op=audit kind=citation|units|tex|translation|report-numbers|claim-source`。
- 编译：`workflow_apply op=manuscript action=compile` 需 `config.connectors.tex.enabled=true` 且宿主注入 process 端口（本地 workflow 默认提供受管端口，默认禁用的 tex 配置仍 fail-closed）；支持 xelatex/pdflatex/lualatex/latexmk（`.latexmkrc` 尊重或显式 engine，禁止 shell-escape/作者脚本），cwd 锚定 target `.tex` 所在目录以正确解析多文件 `\input/\includegraphics/\bibliography`，唯一 build 子目录、多轮收敛与 bibtex/biber、超时/输出上限；成功须 exit 0 + 真实 `<stem>.pdf` 非空 + `%PDF-` 并解析 `.log`（undefined citations/refs、missing chars、Overfull/Underfull 等）；可选 `pdftotext` 文本层检查失败不误报。成功安装 `project/main.pdf` 前备份旧 PDF 到 `project/backup/pdf-*`（manifest+sha256）并原子读回；编译失败旧 `main.pdf` 字节不变，返回 `previousDeliverable`/日志/失败原因（不得拿旧 PDF 报成功）；`inspect target=manuscript` 报 mainPdf sha/bytes 与 `staleCandidate`（source 比 PDF 新等）。备份/恢复支持二进制 PDF（显式 files/backupId），仍要求确认/原子/读回。
- 视觉/版面：编译后用 manuscript action=render，path 指向本次 PDF，可选 firstPage 和 lastPage。用 read 逐页查看返回的 PNG，记录对应页与哈希。首次完整报告或终稿覆盖全文，局部修改检查受影响页与相邻页。真实渲染页与逐页视觉核对需要渲染产物 + eyes fallback；`visualStatus` 保持 BLOCKED/unchecked，未执行时如实报告未覆盖，不得用编译成功或文本检查代替视觉通过。live 网络/引用核验同样默认禁用，以宿主端口与真实回执为准。

## tex-translate（三账本 + 硬不变量）

- 中文母稿 `project/main.zh.tex` → 英文派生 `project/main.tex`；阶段 literal → academic → 可选 polish；覆盖前备份 + 确认。
- 三账本：`project/translation/ledger.json`（translation）、`terminology.json`（术语）、`glossary.json`（术语表）；同 key/术语冲突或 required 降级 fail-closed。翻译 ledger 是本地工作区 JSON（`pg-translation-ledger-2`），`translate_check` 的 drift 仅按记录的 source/translated sha256 与当前文件比对，**不是签名/防篡改边界**：直接绕过工具改写 ledger 哈希不在密码学防伪范围内；通过 workflow 工具写入受保护路径与 sha256 格式校验 fail-closed。
- 硬不变量：环境/命令结构、引用/ref/label、数值、单位、标识符、受保护目标、表格行列、章节顺序、无新增、转义与花括号；结构漂移/冲突即停，零写入。
- 增量与手改保护：`translate` 可省略整篇 content 或给候选；按稳定 key + 上次 baseline 段落/章节定位，源不变 + 译文手改 → 保留手改字节并标 `manual`；源变 + 译文未改 → 只更新该段；源与译文都改 → `conflict` 保留当前字节并备份/报告冲突；无基线/无法定位/结构不匹配 → conflict/missing/restructured，不静默整篇覆盖。任何硬不变量/expectedHash/required 术语降级 error 零写；旧全量 translate 路径保持 expectedHash/备份兼容。
- 路由：`workflow_apply op=manuscript action=translate|translate_check`；`translate_check` 除整文件 hash drift 外逐 entry 返回 fresh/stale/manual/conflict/missing/restructured，只读零写；是硬 gate，漂移/不变量失败不写报告。

## 中段入口与路由

- 先读现状：`workflow_read op=inspect target=manuscript`（project/ 文件、brief、备份、三账本状态、writing-kit、编译配置）；已有 `main.tex` 直接 `review`/`translate`/`compile`，已有手稿直接 `backup`/`restore`/`export_bib`。
- 写入统一经 `workflow_apply op=manuscript`（action 白名单：`init_project`、`write_brief`、`write_draft`、`write_section`、`review`、`translate`、`translate_check`、`compile`、`backup`、`restore`、`export_bib`）；preview 零写、确认后重检、取消零写、重复调用幂等或报冲突。
- 只读审计：`workflow_read op=audit kind=citation|units|tex|translation|report-numbers|claim-source|manuscript-evidence`，纯本地确定性、不编译/不视觉/不联网/不写，返回 findings + uncovered，并显式标记 compile/visual/live 未执行/未覆盖（不可冒充通过）。
- `review` 展开 `\input/\include` 多文件（有界/安全/缺失 warning）并读取 `project/build` 最新 `.log` 纳入 buildLogs 元数据；仍 advisory/不写 acceptance。
- 示例 式 RG/MC 判断：确定性代码只核对措辞强度/范围/来源可追溯；RG 弱耦合结构/趋势与 MC 数值预测须先核对模型/定义/归一化/耦合参数范围/近似阶次，不得仅因交叉位置不同判错，也不得要求 RG 给出无依据的定量一致；语义判断需人工/审稿，不能由正则替代。

## 证据链复核（只读优先）

- 关键结论在阶段 SUMMARY 与手稿审阅中保留“说了什么、在什么范围内、凭什么”：复用 result ID（如 `01:R1`）、TeX `\label/\ref`、文献键 `\cite`、图号/表号与短引文；不为每句建立 ID，不建第二账本或索引。
- 只读复核：`workflow_read op=audit kind=manuscript-evidence`（可带 `phaseId`、`path`、`source`、`recordId`、`limit`）：
  - 正向（默认扫描 `project/main.tex`，或 `source` 指定短句）：按句返回 strength（strong/conditional/neutral）、关联结果/claim-source 引用、证据状态与最小改写建议 `suggestedRewrite`；过强措辞（条件/冲突/无出处证据却写成证明）标为 `EVIDENCE_OVERSTRONG_CLAIM` / `EVIDENCE_UNTRACEABLE_CLAIM`；弱条件表述保留为 `supported_with_conditions`，不误报。
  - 反查（`recordId:"01:R1"`）：返回受影响的摘要、图注、正文、另一语言版本（`affected`，含 locator/sectionKind/excerpt）；结论被更强表述时同时标出过强 finding；不自动改稿。
  - 人工改稿/换行导致定位失效：`quoteLookup.status="normalized"`（仅空白/换行变化，`formatOnly:true`，不触发全量文献复审）或 `"fallback"`（返回候选段落 `candidates` 与 reminder，不改写原文）。
  - 区分四类检查：身份/版本（citation key 与 claim-source source/locator）、原文上下文（validity 保留、摘要翻译强度一致）、物理可比性（呈现记录 units/validity，语义可比性需人工判断）、语句强度；编译、排版、引用存在性与科研判断分别报告，compile/visual/live 未执行时如实标为未覆盖，成功以真实回执为准。
- 阶段 SUMMARY（close 写入）附 `## Evidence Basis`：列出本阶段结果（id/outcome/units/validity/evidenceRefs/verified/evidenceStatus）与 claim-source（verdict/source/locator）；**阶段报告不自动等于稿件证据**，摘要/图注/正文/翻译仍需按 audit 复核。
- 写作纪律：格式整理、换行、引用格式修正不触发全量文献复审；局部润色保留原意与限定语；把“可能/条件”改成“必然/普遍成立”必须回查关键依据；**文风修改不自动作废计算**，重写结论才重查关键依据；只读审阅返回建议，用户批准后才改写正式手稿。

## P0 workflow routing（自然语言可用，无需斜杠命令）

- 手稿 phase/计划：用 `workflow_read inspect target="phase"|"plan"` 查当前状态；新增/修改 PLAN 用 `workflow_apply op=plan`（phase kind 可为 `manuscript`，自由格式内容，无强制模板）；用户明确批准后再 approved。
- 写作内容/项目说明/经验：稿件写入 `project/` 或 phase `work/...`（`workflow_apply op=manuscript` 或宿主文件工具，需确认）；`PROJECT.md`/`ROADMAP.md` 受管节/`guides/*.md` 用 `workflow_apply op=save payload={livingDoc?,guide?}`（保留手写内容/追加）。
- 引用/数据/结论记录：参考条目用 `record type="reference"`，claim-source 用 `record type="claim-source"`，结果/数值核对用 `record type="result"`；离线 TeX 审计 helper 只辅助检查，不声称真实编译/渲染视觉通过。
- 复核/收口：`workflow_apply op=record type="review" {phaseId,kind:"manuscript",verdict?,summary,findings,uncovered,refs?}`；`workflow_apply op=close` 仅用户在 in_review + planState done + 当前 review 绑定后显式触发（允许 negative/conditional/inconclusive），不自动 acceptance。
