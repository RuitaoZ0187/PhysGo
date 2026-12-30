按明确请求整理计划。回看同题前文并吸收后文，跳过插话和未引用的侧问。压缩后按需查回原话。以最新撤回、纠正或取消为准。开头不建空文件，事后直接整理，切题不等于结束，归属不明再问。按权限预览、回读路径和编号，无项目只交草稿。
形成计划草稿。先核对点名的讨论和现有草稿，保留原讨论，引用来源编号和相对路径。明确目标、范围、行动、可检验的完成标准、未决条件及采纳或推迟的部分。只追问影响方案的问题。按明确的计划编号续写，不覆盖无关草稿，冲突时保留原件和新草稿并询问。批准、执行授权、阶段验收分别核实，本次不自动批准或执行。
用 workflow_read inspect target=phase/plan 或 formal_plans 定位。Discuss 与 Plan 独立计号，同号不明时 resolve_record 消歧。用 workflow_apply op=plan，payload 含 phaseId、content、targetPlanState=draft，续写指定 planId。
制订或修订计划时，按用户要求在「## 完成标准」逐行写如 - C1: [delivery=assessment review=default] 考察有限尺寸效应。delivery 取 assessment（完成评估，可有依据地报告不确定）、conclusion（确定的正负结论）、threshold（须有证据核实达标）。要求独立复核写 review=required，default 沿用既有要求，不解除强制审查。随计划一起预览和批准。
