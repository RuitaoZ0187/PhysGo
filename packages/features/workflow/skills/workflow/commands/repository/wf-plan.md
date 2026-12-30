按明确请求整理计划。回看同题前文并吸收后文，跳过插话和未引用的侧问。压缩后按需查回原话。以最新撤回、纠正或取消为准。开头不建空文件，事后直接整理，切题不等于结束，归属不明再问。按权限预览、回读路径和编号，无项目只交草稿。
形成计划草稿。先核对点名的讨论和现有草稿，保留原讨论，引用来源编号和相对路径。明确目标、范围、行动、可检验的完成标准、未决条件及采纳或推迟的部分。只追问影响方案的问题。按明确的计划编号续写，不覆盖无关草稿，冲突时保留原件和新草稿并询问。批准、执行授权、阶段验收分别核实，本次不自动批准或执行。
按需查 resume、phase、CONTEXT 和 ROADMAP，核实目标阶段和点名讨论。局部修改先用 workflow_read op=inspect payload={target:"plan",phaseId,planId} 读目标节和共享前提，未读全时按需补读原件与相关引用。确认后 workflow_apply op=plan payload={phaseId,planId,before,after}，只替换节内唯一原文。冲突重读，取消即停，不自动改为全文覆盖。
新建、跨节或共享前提变更用原 op=plan payload={phaseId,content} 全文。保留旧节、手写内容和边界，按 .physgo-phase.json 声明 > primary_type: 与 subtypes，## Plans 下各 ### NN-MM 写大目标、小目标（验证点）、工作路径、方法指引、完成标准。已手改仅用 op=phase_sync_plan 和顶层 phase，经确认同步一次。检查过期判断并回读，未决事务先核实，不重放。
专业 work/code/<NN-MM>/CODE-PLAN.md 和 work/derivation/<NN-MM>-PHYSICS-BRIEF.md 走各自专用路径，不写成阶段 PLAN。缺权限交草稿并说明缺口。
