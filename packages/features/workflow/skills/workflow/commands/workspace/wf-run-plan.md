核对指定计划、批准版本、这次执行授权、specialist kind、预算与已有回执。允许时推进任务，按需调度 Goal、Todo、子代理与后台。可自行调整方法，不能变更完成标准、定义或范围，变更先修订重批。缺前置条件或端口就说明阻塞，未知回执先对账，不盲目重派。普通工作复用 work/ 中按计划和任务归属的原件与现有回执，无需新运行文件。按交付条件逐项列证据、反例、限制、负结果和缺口，重要判断独立复核，禁派时披露未覆盖。不得自动验收、关闭或发起 Save。
先用 workflow_read inspect target=plan 与 target=run-plan，已有运行直接接续。受管运行用 workflow_apply op=run-plan。需要派发或修订时按需查 run-plan Skill。仅重审受影响部分，保留旧证据。交付停在 awaiting_acceptance 或 partial，Review 与 Close 另行决定。
已标注的交付条件填 status、outcome、reason 和项目 evidence。仅 assessment 可凭理由与证据交付 inconclusive，threshold 须有正向达标证据。
