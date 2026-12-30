---
name: computation
description: 处理数值计算与科研代码，核对物理量、参数、收敛与复现，维护 LOGIC-MEMORY。
---
# computation

普通目录可按授权直接做低成本、可撤销的本地试算，说明假设和误差。无需先建项目、手册、执行计划或分工。正式用作依据时补足输入、版本及复现条件。分清同一随机流续算和独立样本，来源不明标待核。远端、昂贵或外部影响另按授权。

> 本方法可在任意目录按需加载，不依赖已安装的 workflow 工具。若当前目录绑定了 PhysGo 项目并提供 `workflow_read`/`workflow_apply`，先读当前状态再按需调用；未绑定或工具不可用时只用普通文件工具做只读分析与草稿，不修改项目、不伪造状态/确认/验收。外部服务与跨目录写入是否可用，以当前宿主实际启用的端口、工具和每次权限审批为准；不要假定已启用或可绕过确认。


> 定位：数值计算、科学数据处理与科学代码工作的领域判断指引，并负责在持续计算树中主动维护本地 `LOGIC-MEMORY.md`；能力组 `computation`（旧 `code-plan` / `code-execute` / `code-review` / `logic-memory` / `physgo-code` 仅 alias）。
> 边界：本 skill 只给领域纪律与判断方法，不是权限实现，也不是验收/批准（acceptance）来源；权限、审批、沙箱、路径边界与写入门由宿主/owner/harness 强制。不自动运行模拟、不改用户代码或数据、不写 `state/state.json`、不写 `PhysGo/`、不伪造 `verified` 或验收。

## 何时使用

- 准备写/改科学计算代码、参数、输入脚本或数据处理流程。
- 准备运行或复算数值计算，判断收敛、误差、benchmark、随机种子与复现性。
- 进入一个持续计算目录、整理代码与参数入口、或需要恢复该树本地做法与用户纠正。
- 记录计算失败、负结果、限制或已知坑，区分“程序跑通”与“结果可信”。

## 计算领域纪律

1. **想算的量 = 代码算的量 = 报告的量**：先核对物理量的定义、单位、归一化（总量 vs 每粒子/每格点/每自旋）、符号约定、参数传播路径与输出列口径；不能用总能量冒充每粒子能量，不能用不同归一化/尺寸直接比较。发现不一致时定位到具体代码/参数/表图，说明正确换算或需重算范围，不静默替换用户数据。
2. **收敛、误差与复现**：单次计算不等于收敛；区分精确/近似/数值/未结。检查截断/尺寸/步长序列、误差估计/置信区间、统计不确定度、随机种子、输入版本与运行命令；给出可复算的 benchmark 或复现路径。数值趋势不是严格解析证明，结论强度要匹配证据。
3. **参数入口与危险操作**：先确认唯一修改入口、只读/可覆盖路径、目录重建传播关系、隐藏前置步骤与运行前检查；不直接改会被重建或覆盖的叶目录/输出目录，不执行未授权的危险操作。
4. **计划与执行记录领域判断**：phase PLAN / CODE-PLAN 说明本次改什么、参数传播与验证判据；用 CODE-LOG / `record result/negative/checkpoint` 与 phase `work/` 内容文件（如 `CHECKPOINTS.md` 或自定义日志）如实追加实际执行、失败原因、负结果与证据，不伪造 pass，不写 acceptance。允许负结果、条件成立或未结结论正常记录，不把“测试通过/程序运行成功”当作科学结论成立。
5. **失败与负结果**：计算失败、未收敛、假设被数据否定或限制条件必须如实记录并保留输入/版本/误差；不得修饰成“接近显著/趋势符合/已收敛”。区分工作完成情况、科学认识与用户接受决定。
6. **临时试算与可追溯**：工作区内 `.tmp/` 可自主做低成本可逆脚本、中间数据与试算；原始输入不改，成为正式证据时保留最小复算脚本、输入定位与版本，不能只引用临时路径。日志 5/5 但产物仅一组完整、重复拷贝/续算重叠、同参数独立随机重复须按实际产物/样本区分，不能把进程结束或计数当作全部完成；否定/证据不足结果如实交付。

## 计算产物审计与真实入口

- **本地实际执行**：常规 bash/background 与 `workflow_apply op=code action=execute`（需 config 与宿主注入的本地 `HostProcessPort`）都能真跑独立小脚本/多目录计算树；process port 只接受 bare binary、固定 argv、无 shell、cwd 在授权根内、环境清洗、超时/输出上限，默认 fail-closed。它不是 OS 沙箱、不限制网络；真实数值模拟仍需正常权限/确认，不以 mock/脚本跑通冒充科学通过。
- **产物审计**（只读、零写、不判科学正确/验收）：`workflow_read op=audit payload={kind:"computation", computeDir:"<configured id>", expected:[{slot,path}], observedPaths?, samples?, overlaps?}`；按 expected 槽位核对实际文件存在/sha256/bytes，输出 `pg-computation-audit-1`、completed/missing/duplicateGroups/samples/overlaps/unknown/complete 与只读 advisory 标记。`complete` 仅在全部声明槽位完整、无缺失/不可读/冲突/未声明输出、且日志数值声明与 verified 槽位一致时为 true；日志声称 5/5 但只有 1 组完整时 `complete:false, completedSlots:1, missingSlots:4, claimsMatchActual:false` 并产出 `COMPUTATION_REPORTED_MISMATCH` finding/warning，必须如实报告缺项。重复拷贝按内容 hash 分组去重（同路径重复声明不虚增）；同参数不同 seed/sampleId 独立随机重复各自保留，同 seed/重放/拷贝不增独立计数；重叠续算区间合并不重复计数（无区间项按唯一单位计入并告警）；同一文件 observed+expected 只计一次字节；`limits.maxDepth=0` 合法。computeDir 只接受 config 授权的 id（`PATH_DENIED` 拒绝原始路径/未授权）。
- **CODE-LOG 可选扩展**：`pg-code-log-1` 兼容旧记录，可记录 `computeDir/cwd/artifacts/samples/jobId`；`inputFiles/outputFiles` 映射为项目内受检 artifacts（process 模式拒绝自报输入输出）；exit 0 仍只记 `provisional`，不伪称完整或通过。
- **LOGIC-MEMORY 扫描**：自由 Markdown/不要求固定标题；扫描支持顶层单文件引用（如 `run.py`、`Makefile`、`analysis.ipynb`）、Notebook、多目录叶树、Fortran/C/C++/Julia/R 与 params/config/template；缺失提示不自动写；局部 line/section/content 更新、备份/恢复与预览确认门不变。

## LOGIC-MEMORY 主动维护

`LOGIC-MEMORY.md` 是计算树本地长期记忆，记住代码逻辑与修改方式、只读/可修改边界、参数入口/运行入口、数据流、危险操作/前置检查、输出列/物理口径、已知坑与用户纠正经验。

- **位置与范围**：可在 projectless/项目外显式授权的 `computeDir`；按用户/宿主显式目录或授权范围内最近祖先定位，不自动扫描 HOME/全盘，不假定全局唯一，多棵计算树各自本地手册、不混用不同树的规则；产品写路径仅接受 config `computeDirs` 中的授权 id，未授权 id/路径字符串 `PATH_DENIED`。
- **格式自由**：不强制固定标题、章节、字段或固定模板；只要内容可读地说明真实代码逻辑、入口与修改方式就接受，不因缺少固定分类标题要求格式整改。需要时可给简短起草建议，但不依赖固定 parser/扫描器；扫描事实只是可选辅助，扫描器不可用/禁用时读取与维护能力仍成立。
- **首次进入无手册**：先检查/读取本地手册；缺失时明确识别记忆缺口并告知用户，不因缺手册拒绝正常工作；基于实际代码/入口/危险点了解后，向用户建议一份简短草稿并等待确认，确认前不写入、不伪造已记住的内容。
- **重新进入**：先读既有手册，再修改代码或运行计算；发现实际文件/路径与手册不一致（如旧入口已重构/路径缺失）先报告差异并询问，不静默覆盖或按旧规则误操作。
- **变化后局部更新**：代码逻辑、参数传播、入口、目录传播、输出口径/单位、物理定义或危险操作变化后，提出局部增补/修订并经用户确认后写入；只改相关部分（可用 `line/section/replacement` 或 `content` 局部 patch），保留其它人工维护内容与措辞，不整文件重生成。
- **用户纠正立即执行并建议沉淀**：用户纠正修改方式或物理口径时，立即按纠正执行；同时建议把“原因 + 适用范围”沉淀为本地手册条目（例如“叶目录会被重建，必须从模板入口改”），等待用户确认后才写入，避免重复纠正。
- **用户拒绝写入**：尊重决定，不调用写入、不创建备份或残留文件，不声称已记录/已持久化/以后都会记住；明确仅本会话有效，下次需重新说明或待用户同意。
- **确认、备份与读回**：任何写入都是预览局部变化（含差异摘要与前后 hash）→ 用户显式确认 → 计算树内隐藏备份 → 原子写 → 读回校验；预览过期/外部修改冲突/无确认/失败时零写并保留原内容。
- **绝不自动覆盖**：绝不自动从代码扫描生成、重生成或覆盖人工维护的 `LOGIC-MEMORY.md`；入口存在性/路径/hash 扫描只产生提醒或知识缺口提示，不决定人工正文，不自动改写。格式完整不等于知识完整：若手册只有泛化套话而未记住真正入口/路径/传播方式，应报告知识缺口、核对实际树并建议局部补充，而不是判为合格。
- **写入边界**：只写计算树本地 `LOGIC-MEMORY.md` 及其隐藏备份（`.logic-memory-backups/`），不写项目状态或第二权威；手册内容与 phase PLAN、result/checkpoint records、结果/证据指针分工明确，不伪造证据或验收。

## 能力组子动作（workflow_apply op=code）

- `action: "plan"`：CODE-PLAN 五段结构校验 `functionalContract` / `verificationPlan` / `chunks` / `stopConditions` / `approval`（缺段/空段/占位/acceptance/AI 标记 fail-closed）；持久化 `phases/<phaseDir>/work/CODE-PLAN.md`，经确认/备份/原子写/读回，并绑定 `planHash` 与 `approvalStatus/approved`；`approved` 需显式用户标记并经 host user actor 确认，AI 不自批；pending/draft 可保存但 execute 拒绝。
- `action: "execute"`：CODE-LOG JSONL `phases/<phaseDir>/CODE-LOG.jsonl`（并镜像 `work/`）schema `pg-code-log-1`；每条记录含 `planHash`、`baseStateHash`、`entryHash/digest`（防篡改校验）、outcome 仅 `provisional|inconclusive|fail`；末条 `baseStateHash` 与当前 state hash 不一致即 stale，拒绝追加；篡改/过期/plan 漂移 fail-closed 零写。实际命令仅经宿主 `HostProcessPort`（默认 disabled；固定 argv、无 shell、cwd containment、超时/输出上限），mock 成功/失败如实记为 `provisional`/`fail`，**不伪造 success/pass**；也可记录外部执行结果（exitCode/outcome/summary/evidenceRefs），同样不伪造 success。
- `action: "review"`：CODE-REVIEW 严格审查报告：每条 finding 必须是对象且带 `locator`（安全相对/URL locator，拒绝绝对/越界/控制字符）+ 至少一个 `evidenceRefs`，报告必须有 `scope`；字符串 finding、缺 locator/evidenceRefs/scope 一律拒绝；报告写 `phases/<phaseDir>/reviews/CODE-REVIEW.json`（镜像 `work/`），`advisory: true`、`acceptance: false`，不覆盖 P0 `REVIEW.json`。
- `action: "logic_memory_preview"`：按 config 授权的 `computeDir` id 预览 LOGIC-MEMORY 更新（content 或局部 `line/section/replacement`），零写返回 previewDigest/baseStateHash/before/after hash/变更摘要/可选知识缺口。
- `action: "logic_memory_apply"`：同一局部分析后经确认写入 `computeDir/LOGIC-MEMORY.md`：确认绑定、旧文件备份到 `.logic-memory-backups/`、原子写、读回校验、失败/冲突/取消零写；projectless 允许；未授权 id/路径 `PATH_DENIED`；不写 state/项目。
- `action: "logic_memory_backup"` / `"logic_memory_restore"`：显式备份当前手册到 `.logic-memory-backups/`，或按 `backupId` 从该目录恢复（恢复前再次备份当前手册）；路径越界/symlink/未授权一律拒绝，读回校验。
- 不写固定章节 parser：LOGIC-MEMORY 内容保持自由 Markdown；局部更新只替换指定行/通用标题块或追加，不改无关人工内容。

## 中段入口（先读现状，不强制重跑前置）

1. 进入时先 `workflow_read inspect target="code" phaseId=...`（或 `target="logic-memory" computeDir=<id>`）只读查看 CODE-PLAN/CODE-LOG/CODE-REVIEW/LOGIC-MEMORY；只读、零写。
2. **已有 CODE-PLAN**：直接 `workflow_apply op=code action=execute`，不强制重跑 plan；未批准/已 approved 漂移/结构失效则 fail-closed。
3. **已有 CODE-LOG**：直接 `workflow_apply op=code action=review` 追加 advisory CODE-REVIEW，不强制重新执行；篡改/过期 CODE-LOG 拒绝。
4. **已有 LOGIC-MEMORY**：直接 `workflow_apply op=code action=logic_memory_apply` 做局部更新（先 preview 已足够），不要求重新生成整份手册；未授权 computeDir 明确 `PATH_DENIED`。
5. 重复相同内容幂等（changed:false）；缺失前置/状态不允许时说明缺什么并 fail-closed，不静默覆盖。

## P0/P1 既有 routing（自然语言可用，无需斜杠命令）

- 计算树/LOGIC-MEMORY 读取：config `computeDirs` 显式授权 id；`workflow_read inspect payload={target:"logic-memory",computeDir:"<id>"}`；产品更新走 `workflow_apply op=code action=logic_memory_*`（确认/备份/读回），不写 state/project，不自动覆盖。
- 计算计划：`workflow_apply op=plan`（phase kind 可为 `code` 或 `general`）起草并获用户明确批准；或 `workflow_apply op=code action=plan` 写 CODE-PLAN 并绑定 planHash/approved。`workflow_apply op=advance` 控制 start/complete/enter_review 等。
- 结果/负结果/检查点：`workflow_apply op=record type="result"`（含 equation/units/validity/outcome/verified?/evidenceRefs?；`verified:"machine"` 需可读同版本结构化检查记录 `pg-check-record-1` 作为证据，仅路径/URL/笔记/退出码 0 不足，无有效证据时显式 `unverified`；`reviewed` 不可自报）；`type="negative"` 未给 outcome 即负结果；`type="checkpoint"` 需 running。
- 代码/计算复核与收口：`workflow_apply op=record type="review"` 生成 P0 advisory `REVIEW.json`；CODE-REVIEW 写 phase `reviews/` 不替代 P0 review。用户显式 `close` 才 acceptance（允许 negative/conditional/inconclusive），review/proof 报告不写 acceptance。

## 执行边界 / 不可伪造边界

- 真实进程/仿真执行默认 **DISABLED**：`HostProcessPort` 未注入或 disabled 时 `execute` fail-closed 零写；mock 成功/失败只验证记录链，不证明真实计算科学正确或结果已验收。
- 真实数值模拟/编译/视觉/live 联网/子代理派发/真实副本迁移必须配置启用、宿主注入可用端口并获授权，未执行时如实报告未覆盖；不得用合成样例、mock 成功或“程序跑通/测试通过”冒充科学结论成立或 acceptance 通过。
- CODE-PLAN/CODE-LOG/CODE-REVIEW/LOGIC-MEMORY 的确定性结构校验不等于 C/D 科研语义通过；acceptance 只能由用户显式 close 决定。

同阶段不同计划的材料按 planId 区分。同一计划的独立任务可传 taskId（字母、数字、短横线或下划线），后续检查与复核沿用相同标识。保留旧项目实际材料路径。
