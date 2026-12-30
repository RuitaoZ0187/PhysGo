/**
 * physgo-ui i18n foundation (zh / en).
 *
 * One component tree, two message catalogs. Feature modules register their own
 * namespace later; this base catalog covers the shared UI chrome. Pure module:
 * no Pi imports, no filesystem, no side effects. The locale setting reader is
 * injectable so tests never depend on the real environment.
 */

export type Locale = "zh" | "en";
export type LocaleSetting = Locale | "auto";

export type MessageParams = Readonly<Record<string, string | number | boolean | null | undefined>>;
export type MessageCatalog = Readonly<Record<string, string>>;

/** Shared UI chrome keys. Feature catalogs add their own `feature.*` keys later. */
export const BASE_CATALOGS: Readonly<Record<Locale, MessageCatalog>> = {
	zh: {
		"common.back": "返回",
		"common.cancel": "取消",
		"common.close": "关闭",
		"common.confirm": "确认",
		"common.copy": "复制",
		"common.no": "否",
		"common.retry": "重试",
		"common.yes": "是",
		"tab.plan": "计划",
		"tab.context": "上下文",
		"tab.subagents": "子代理",
		"tab.discuss": "Chat",
		"status.starting": "启动中",
		"status.running": "运行中",
		"status.waiting": "待批准",
		"status.warning": "警告",
		"status.completed": "完成",
		"status.success": "成功",
		"status.accepted": "已验收",
		"status.failed": "失败",
		"status.error": "错误",
		"status.stopped": "已停止",
		"status.cancelled": "已中断",
		"status.idle": "空闲",
		"status.offline": "离线",
		"status.pending": "待处理",
		"status.not_started": "未开始",
		"jobs.title": "后台任务",
		"jobs.running": "运行中",
		"jobs.empty": "暂无后台任务",
		"jobs.completed": "完成",
		"jobs.failed": "失败",
		"jobs.exit_unknown": "退出码未知",
		"jobs.status_killed": "已停止",
		"jobs.no_output": "暂无输出",
		"jobs.job_title": "后台任务 {id}",
		"jobs.exit": "退出码 {code}",
		"jobs.activity": "后台 {count} 运行中",
		"transcript.process": "过程",
		"transcript.thinking": "思考",
		"transcript.running": "运行中",
		"transcript.failed": "失败",
		"footer.workspace": "工作区",
		"footer.context": "上下文",
		"footer.context_short": "上下文",
		"footer.auto": "(auto)",
		"activity.thinking": "思考中",
		"activity.waiting": "等待中",
		"activity.compacting": "正在压缩上下文",
		"sidebar.hint": "←→ 切换 · ↑↓ 选择 · Enter 打开 · Esc 返回",
		"sidebar.empty": "暂无内容",
		"sidebar.subagents_section": "子代理 {count}/{limit}",
		"sidebar.jobs_section": "后台任务 {count}",
		"transcript.hidden_thinking": "思考（已隐藏）",
		"transcript.interrupted": "已中断",
		"transcript.failed_count": "{count} 失败",
		"transcript.thinking_duration": "思考 · {duration}",
		"transcript.thinking_inline": "思考",
		"transcript.process_summary": "过程",
		"transcript.process_stats": "过程 · 思考 {thinking} · 工具 {tools}",
		"transcript.copy": "复制",
		"transcript.no_before_snapshot": "无旧内容快照，统计不可用",
		"transcript.truncated_lines": "… 还有 {count} 行",
		"job.notice_done": "后台任务 {id} 已完成 · {name} · exit {exit} · {duration}",
		"job.notice_failed": "后台任务 {id} 失败 · exit {exit}",
		"job.notice_running": "后台任务 {id} {name} 运行中 · {duration}",
		"transcript.cat.read": "读取",
		"transcript.cat.search": "搜索",
		"transcript.cat.list": "列举",
		"transcript.cat.bash": "终端",
		"transcript.cat.edit": "编辑",
		"transcript.cat.write": "写入",
		"transcript.cat.other": "其他",
		"transcript.tools": "工具",
		"transcript.compacted": "上下文已压缩",
		"transcript.compaction_done": "上下文已压缩",
		"diff.new_file": "新文件",
		"diff.modified": "已修改",
		"diff.no_before": "无旧内容快照",
		"diff.stats_unavailable": "统计不可用",
		"diff.truncated_lines": "… +{count} 行",
		"diff.no_changes": "无变化",
		"diff.error": "错误",
		"diff.edit_segment": "编辑 {index}/{total}",
		"diff.preview": "预览",
		"diff.approximate": "近似 diff",
		"diff.partial_stats": "统计不完整（输入已截断）",
		"diff.input_truncated": "输入已截断",
		"dialog.allow": "允许",
		"dialog.deny": "拒绝",
		"dialog.allow_once": "允许一次",
		"dialog.other": "其他（补充说明）",
		"dialog.hint.select": "↑↓ 选择 · Enter 确认 · Esc 取消",
		"dialog.hint.approval": "↑↓ 选择 · Enter 确认 · Esc 取消 · Tab 补充说明",
		"dialog.hint.question": "↑↓ 选择 · Space 勾选 · Enter 确认 · Esc 取消",
		"dialog.hint.editor": "Enter 提交 · Esc 返回",
		"dialog.content_incomplete": "内容未完整显示，无法确认",
		"dialog.no_match": "无匹配项",
		"dialog.search": "搜索",
		"session.title": "会话",
		"plan.goal": "目标",
		"plan.todos": "待办",
		"plan.no_goal": "暂无目标",
		"plan.no_todos": "暂无待办",
		"plan.status.active": "进行中",
		"plan.status.paused": "已暂停",
		"plan.status.blocked": "已阻塞",
		"plan.status.complete": "完成",
		"plan.rounds": "第 {started}/{max} 轮",
		"context.usage": "上下文用量",
		"context.unknown": "未知",
		"context.session": "会话",
		"context.system_prompt": "系统提示词",
		"context.tools": "工具",
		"context.user_messages": "用户消息",
		"context.assistant_messages": "助手消息",
		"context.tool_results": "工具结果",
		"context.other": "其他",
		"context.estimated": "估算",
		"context.estimated_short": "估算",
		"context.reported_usage": "报告用量",
		"context.estimated_usage": "估算总量",
		"context.injections_unavailable": "当前自有运行时尚未采集注入明细（无扩展捕获）",
		"context.injections_title": "上下文注入（自有运行时捕获）",
		"context.injections_empty": "尚未捕获到注入消息（仅记录自有运行时注入，非扩展请求注入）",
		"context.injections_count": "已捕获 {count} 条注入消息（估算 tokens；仅自有运行时来源）",
		"context.injections_item": "{source}（{type}） · 估算 {tokens} tokens",
		"context.injections_source_goal": "目标轮次",
		"context.injections_source_background": "后台任务",
		"context.injections_source_subagent": "子代理/Chat",
		"context.injections_source_other": "其他注入",
		"context.request_capture_title": "最近一次模型请求捕获（内存只读；未落盘）",
		"context.request_capture_none": "（无）",
		"context.request_capture_summary":
			"模型={model} · 消息={messages} · 估算={tokens} tokens · 系统提示词={systemTokens} tokens · 工具={tools}",
		"context.request_capture_sections": "系统段落：{sections}",
		"context.request_capture_tools": "工具（{count}）：{tools}",
		"context.request_capture_changes":
			"相较上次：系统变更={changed} · 段落+{added}/-{removed} · 工具+{toolsAdded}/-{toolsRemoved} · 消息增量={delta}",
		"context.request_capture_first": "首次捕获（无上次对比）",
		"context.category_empty": "该类别暂无内容",
		"context.usage_title": "上下文用量",
		"context.config_unavailable": "上下文配置尚未迁移（保持默认）",
		"context.config_title": "上下文配置",
		"context.config_path": "文件：{path}",
		"context.config_map": "地图：{columns}×{rows} · 自动探测={auto}",
		"context.config_colors": "颜色覆写：{colors}",
		"context.config_warning": "配置警告：{warning}",
		"context.config_defaults_hint": "显式写入默认项：/context config defaults；只读查看：/context config status",
		"context.config_created": "已创建默认上下文配置：{path}",
		"context.config_completed": "已补齐缺失默认项：{path}",
		"context.config_unchanged": "配置已完整，未修改：{path}",
		"context.config_failed": "写入上下文配置失败：{reason}",
		"compaction.status_title": "压缩配置（只读）",
		"compaction.mode": "模式：{mode}{missing}",
		"compaction.missing_note": "（文件不存在，默认关闭）",
		"compaction.handled_reasons": "处理原因：{reasons}",
		"compaction.handled_none": "（无，交由 Pi 原生行为）",
		"compaction.config_file": "配置文件：{path}",
		"compaction.adapter":
			"适配器：分段={segmented} 思考={thinking} 拆分轮次={split} 超时={timeout}ms 最大输出={maxOutput} 修复次数={repair}",
		"compaction.warning": "配置警告：{warning}",
		"compaction.invalid_existing": "现有 compaction.json 无效或不可读；拒绝覆盖。请先修复或移除它。",
		"compaction.confirm_mode_title": "更新压缩模式？",
		"compaction.confirm_mode_body":
			"文件：{path}\n模式：{from} -> {to}\n仅原子更新 mode（0600）并保留其他有效字段；不会触发压缩或修改会话。\n注意：自有运行时的自动/手动压缩钩子尚未迁移，Pi 原生压缩保持关闭；此改动仅持久化配置。",
		"compaction.mode_cancelled": "已取消模式更新；未写入文件。",
		"compaction.mode_unchanged": "压缩模式已是 {mode}；未重写配置文件。",
		"compaction.mode_updated": "压缩模式已更新：{from} -> {to}（原子写入 {path}）。未执行压缩。",
		"compaction.mode_write_failed": "更新压缩配置失败（{reason}）：{message}",
		"compaction.snapshot_failed": "确认前无法读取配置快照：{message}；未写入文件。",
		"compaction.hook_unavailable":
			"自有运行时尚未迁移压缩钩子；/compaction preview --confirm 不会触发压缩（只读 preview/preflight 与 card preview/confirm 可用）。",
		"compaction.preview_title": "压缩预览（只读）",
		"compaction.preview_off": "压缩已关闭（mode=off）；未触发。",
		"compaction.preview_mode_line": "模式={mode} · 处理原因={handled} · 聚焦={focus}",
		"compaction.preview_views":
			"估算：提供方用量={provider} · 活动投影={active} tokens · 阈值 B={b} P={p} · 建议主因={primary}",
		"compaction.preview_boundary":
			"只读预览：不写入会话/文件；当前用户轮次与工具对/忙碌状态由原适配器边界保护；压缩钩子尚未迁移，--confirm 不会触发压缩。",
		"compaction.preflight_title": "保存前工作流预检（只读）",
		"compaction.preflight_unavailable": "预检不可用（{code}）：{message}",
		"compaction.preflight_scan": "扫描：条目={entries} · 来源={origin} · 截断={truncated}",
		"compaction.preflight_candidates": "候选：总计={total} · 写入事件={writes} · 唯一写入路径={paths}",
		"compaction.preflight_dispositions":
			"处理：allDisposed={allDisposed} · unresolved={unresolved} · complete={complete}",
		"compaction.preflight_blocker": "阻塞：{code}",
		"compaction.preflight_blocker_more": "… 还有 {count} 个阻塞项",
		"compaction.card_preview_title": "压缩卡片预览（只读 dry-run；不写会话/文件）",
		"compaction.card_preview_unavailable": "卡片预览不可用：{message}；未写入任何内容。",
		"compaction.card_preview_session":
			"会话={session} leaf={leaf} generation={generation} eligible={eligible} targets={targets}",
		"compaction.card_preview_totals":
			"估算总计：原始={orig} tokens · 卡片={card} tokens · 节省={saved} tokens · 比例={pct}",
		"compaction.card_preview_target":
			"目标：entryId={entryId} seq={seq} tool={tool} 原始={orig} 卡片={card} 节省={saved}",
		"compaction.card_preview_more_targets": "… 还有 {count} 个目标",
		"compaction.card_preview_blocked": "受保护/阻塞目标：{count}",
		"compaction.card_preview_reasons": "原因：{reasons} · 警告：{warnings}",
		"compaction.auto_advisory_notice":
			"自动压缩提示（只读）：上下文达到提醒阈值 primary={code} total={total} B={b} P={p}（{flags}）；自有运行时不会自动写入会话，请运行 /compaction card preview 预览后显式确认。",
		"compaction.auto_flag_body": "正文压力",
		"compaction.auto_flag_pressure": "总上下文压力",
		"compaction.card_preview_pending":
			"待确认预览仅存内存；运行 /compaction card confirm 显式确认。当前未写入任何内容。",
		"compaction.card_preview_none": "没有可应用的卡片目标；未保存待确认预览，未写入任何内容。",
		"compaction.card_confirm_title": "应用压缩卡片？",
		"compaction.card_confirm_body":
			"为会话 {session} 应用 {targets} 张卡片？预估节省 {saved} tokens。卡片是派生指针而非证据，原始内容保留；确认后调用 applyCardPlan(confirm:true)，陈旧/忙碌/锁定/失败均诚实报告，不自动重试。",
		"compaction.card_cancelled": "已取消应用卡片；未写入任何内容，待确认预览已清除。",
		"compaction.card_no_pending": "当前会话没有待确认卡片预览；请先运行 /compaction card preview。未写入任何内容。",
		"compaction.card_locked": "卡片应用被阻塞：压缩事务锁 {reason}/{code}；未写入任何内容。",
		"compaction.card_committed":
			"卡片已应用：写入={written} 项 · 目标={items} · 预估节省={saved} tokens · 重投影={reprojection}。原始内容仍保留在分支；卡片为派生指针。",
		"compaction.card_failed":
			"卡片应用失败：committed={attempted} applied={applied} partial={partial} reason={reason} error={error}",
		"compaction.card_unknown_outcome": "未知结果：是否写入无法确认；请重新读取/验证会话，不要自动重试。",
		"compaction.card_partial_outcome": "部分写入/重投影不一致：不是已验证成功；请重新读取/验证会话，不要自动重试。",
		"compaction.card_nothing_written": "未写入任何条目。",
		"compaction.card_release_failed":
			"卡片应用事务锁释放失败（{code}）：{message}；锁文件可能仍被持有（/compaction lock status）。",
		"compaction.lock_title": "压缩锁状态（只读；不显示 token 值）",
		"compaction.lock_path": "路径：{path}",
		"compaction.lock_state": "存在：{exists} 状态：{status}",
		"compaction.lock_details":
			"pid={pid} 年龄={age}ms stale={stale} staleMs={staleMs} token={token} sessionKey={sessionKey} 指纹={fingerprint}",
		"compaction.lock_in_process": "进程内持有：{held}",
		"compaction.lock_in_process_warning": "进程内持有：是（仍有 TransactionGate 持有此锁路径）",
		"compaction.lock_detail": "详情：{detail}",
		"compaction.lock_unavailable": "压缩锁路径不可用；未修改任何内容。",
		"compaction.lock_clear_title": "清除压缩锁？",
		"compaction.lock_clear_body":
			"路径：{path}\n状态：{status} 新鲜={fresh} 过期={stale} 进程内持有={held} pid={pid} 年龄={age}ms 指纹={fingerprint}\n警告：若仍有压缩正在运行，清除锁文件可能导致重叠写入。\n指纹保护：清除前会重新读取锁，若已被替换/删除/损坏则 fail-closed（changed-before-clear），不删除任何内容。\n这是显式用户请求的删除（不是自动抢占锁）；不修改会话内容。",
		"compaction.lock_no_fingerprint":
			"压缩锁没有可验证指纹（状态={status}）；按 fail-closed 拒绝清除，未删除任何内容。",
		"compaction.lock_clear_cancelled": "已取消清除锁；锁文件未被删除。",
		"compaction.lock_clear_changed":
			"清除被拒绝（{code}）：{message}；未删除任何内容。请重新运行 /compaction lock status 后再试。",
		"compaction.lock_clear_failed": "清除压缩锁失败：{message}；未删除任何内容。",
		"compaction.lock_cleared": "压缩锁已清除（{path}）。会话内容未被修改。",
		"compaction.lock_absent": "没有压缩锁（{path}）。",
		"compaction.bad_usage":
			"用法：/compaction [status|preview|preflight|card [preview|confirm]|config [status|mode off|manual|auto]|lock [status|clear]]",
		"subagents.empty": "暂无子代理",
		"subagents.detail_title": "子代理 · {alias}",
		"subagents.detail_unavailable": "子代理会话尚未落盘或不可读",
		"subagents.config_title": "子代理配置（只读）",
		"subagents.config_invalid": "子代理配置不可用：{error}",
		"subagents.config_limits": "限制：并发={running} · 空闲挂起={idle}分钟",
		"subagents.config_codex_allowed": "codex 允许模型：{models}",
		"subagents.config_context": "上下文警告：{warnPercent}% · 预留={reserveTokens} tokens",
		"subagents.config_edit_hint":
			"菜单：/subagent；命令：/subagent set <id> <value> | route <role> <provider/model> <thinking> | codex <model> <effort> | codex-toggle <model> on|off | codex-effort <model> <effort> on|off",
		"subagents.config_updated": "子代理配置已保存",
		"subagents.config_edit_failed": "配置未修改：{error}",
		"subagents.menu_title": "子代理设置",
		"subagents.menu_limits": "限制",
		"subagents.menu_routes": "角色路由",
		"subagents.menu_codex": "Codex",
		"subagents.edit_title": "修改 {key}",
		"subagents.edit_value": "输入 {key} 的新值",
		"subagents.role_model_prompt": "输入 {role} 的 provider/model",
		"subagents.role_thinking_title": "选择 {role} 的思考强度",
		"subagents.codex_model_title": "选择 Codex 默认模型",
		"subagents.codex_effort_title": "选择 Codex 默认强度",
		"subagents.codex_allowed_title": "Codex 允许模型（切换）",
		"subagents.codex_add_model": "添加模型…",
		"subagents.codex_add_model_prompt": "输入要允许的模型 id",
		"subagents.status_enabled": "已启用",
		"subagents.status_disabled": "未启用",
		"discuss.empty": "暂无 Chat 线程",
		"discuss.threads": "Chat 线程 {count}",
		"discuss.detail_title": "Chat · {alias}",
		"discuss.detail_unavailable": "Chat 会话尚未落盘或不可读",
		"discuss.created": "已创建 Chat 线程 {alias}（{mode}）",
		"discuss.create_failed": "创建 Chat 线程失败：{error}",
		"discuss.sent": "已发送到 {alias}",
		"discuss.send_failed": "发送失败：{error}",
		"discuss.injected": "已注入主对话（不自动触发）：{alias}",
		"discuss.inject_failed": "注入失败：{error}",
		"discuss.interrupted": "已打断：{alias}",
		"discuss.usage": "用法：/chat [new [clean]|N|send N 文本|compose N|context N|inject N|interrupt N]",
		"discuss.compose_title": "Chat compose · {alias}",
		"discuss.compose_body": "输入要发送给 {alias} 的消息（Enter 发送 · Esc 取消）",
		"discuss.compose_label": "消息",
		"discuss.context_title": "Chat context · {alias}",
		"discuss.overlay_hint":
			"{mode} · PgUp/PgDn 滚动 · Enter 发送 · Alt+C 上下文 · Alt+S 注入 · Alt+X 打断 · Esc 返回",
		"discuss.mode_composer": "输入模式",
		"discuss.mode_context": "上下文",
		"discuss.sending": "发送中…",
		"sessions.title": "会话",
		"sessions.empty": "暂无已保存会话",
		"sessions.current": "当前",
		"sessions.unavailable": "未启用持久会话",
		"sessions.fork_empty": "当前会话还没有可分叉的内容",
		"sessions.fork_failed": "创建分叉会话失败",
		"sessions.error": "会话操作失败：{error}",
		"runtime.no_model": "未配置模型（请在隔离配置中登录或设置）",
		"runtime.unknown_command": "未知命令：{command}",
		"runtime.prompt_error": "请求失败：{error}",
		"runtime.theme_set": "主题：{family} / {appearance}",
		"runtime.lang_set": "语言：{locale}",
		"runtime.help_title": "帮助",
		"runtime.choose_theme": "选择主题",
		"runtime.choose_language": "选择语言",
		"model.choose": "选择模型",
		"model.set": "模型已切换：{model}",
		"model.unavailable": "模型不可用或未认证：{model}",
		"model.none_configured": "隔离配置目录没有已配置凭据的可用模型（请配置 auth.json/models.json）",
		"model.bad_format": "用法：/model [provider/model]",
		"prompt.input_label": "输入",
		"login.prompt_title": "登录 · {provider}",
		"login.secret_label": "密钥（输入已隐藏）",
		"login.input_label": "输入",
		"login.choose_provider": "选择登录提供商",
		"login.none": "没有支持交互式登录的提供商",
		"login.provider_unknown": "未知或不支持交互式登录的提供商：{provider}",
		"login.method_unavailable": "提供商 {provider} 不支持登录方式：{type}",
		"login.success": "登录成功：{provider}（凭据保存在隔离 agentDir/auth.json）",
		"login.cancelled": "已取消登录：{provider}",
		"login.failed": "登录失败：{provider} · {error}",
		"login.url": "打开链接：{url}",
		"login.url_instructions": "打开链接：{url}\n说明：{instructions}",
		"login.device_code": "打开链接：{url} · 输入代码：{code}",
		"login.logout": "已退出登录：{provider}",
		"login.logout_failed": "退出登录失败：{provider} · {error}",
		"login.usage": "用法：/login [provider] [api_key|oauth] | /logout <provider>",
		"dialog.note_label": "为「{label}」补充说明",
		"permission.status_title": "权限状态",
		"permission.status_unavailable": "权限运行时不可用",
		"permission.status_workspace": "工作区：{workspace}",
		"permission.status_config": "配置：{path}",
		"permission.status_config_error": "配置错误：{error}",
		"permission.status_writable_roots": "附加可写根：{roots}",
		"permission.status_none": "（无）",
		"permission.status_approval_timeout": "审批超时：{ms} ms",
		"permission.status_secrets": "Secret 清单：{entries} 项，{existing} 项存在并隐藏",
		"permission.status_sandbox_ok": "bwrap：正常（{path}{version}）",
		"permission.status_sandbox_bad": "bwrap：不可用（{message}）",
		"permission.status_tmpdir_error": "TMPDIR 错误：{error}",
		"permission.status_epoch": "Epoch：{epoch}（session {session}）",
		"permission.status_footer": "单工作区写入模式；无绕过开关。",
		"permission.title": "权限 · 单次授权",
		"permission.edit_target": "编辑 {target}",
		"permission.write_target": "写入 {target}",
		"permission.bash_target": "终端写入 {target}",
		"permission.bash_command": "终端 {command}",
		"permission.other_request": "请求执行受管操作",
		"permission.bash_request": "bash 请求一次性权限",
		"permission.write_request": "请求写入权限",
		"permission.requests_header": "{action}：",
		"ask.title": "问题 {current}/{total}",
		"ask.other": "其他（自定义回答）",
		"ask.other_input": "其他（自定义回答）",
		"dialog.hint.question_single": "↑↓ 选择 · Enter 确认 · Tab 补充说明 · ←→ 切题 · Esc 返回/取消",
		"todo.updated": "待办已更新：{pending} 待办 · {inProgress} 进行中 · {completed} 完成",
		"runtime.help_text":
			"/model [provider/model]  查看/切换已配置模型\n/login [provider] [api_key|oauth]  登录提供商（隔离凭据）\n/logout <provider>  退出登录（移除凭据）\n/todos  显示当前待办\n/context [usage|injections|config]  查看上下文用量/注入/配置\n/compaction [status|preview|preflight|card|config|lock]  压缩配置/预览/卡片（显式确认）\n/subagent [menu|status|set|route|codex|codex-toggle|codex-effort]  子代理设置菜单/配置\n/chat [new [clean]|N|send N 文本|compose N|context N|inject N|interrupt N]  Chat 线程\n/goal [objective|clear|edit|pause|resume]  目标状态与控制\n/new  新建会话\n/sessions  选择恢复会话\n/fork  分叉当前会话\n/abort  中止当前运行\n/quit  退出\n\n直接输入内容发送给模型；Ctrl+O 展开/收起过程；Ctrl+T 显示/隐藏思考；Esc 返回编辑器。",
		"activity.tool": "正在运行 {tool}",
		"overlay.more_above": "↑ 还有 {count} 行",
		"overlay.more_below": "↓ 还有 {count} 行",
		"overlay.scroll_hint": "↑↓ 滚动 · Esc 返回",
		"transcript.overlay_hint": "点击折叠/展开 · ↑↓ 滚动 · Esc 返回",
	},
	en: {
		"common.back": "Back",
		"common.cancel": "Cancel",
		"common.close": "Close",
		"common.confirm": "Confirm",
		"common.copy": "Copy",
		"common.no": "No",
		"common.retry": "Retry",
		"common.yes": "Yes",
		"tab.plan": "Plan",
		"tab.context": "Context",
		"tab.subagents": "Subagents",
		"tab.discuss": "Chat",
		"status.starting": "Starting",
		"status.running": "Running",
		"status.waiting": "Waiting",
		"status.warning": "Warning",
		"status.completed": "Done",
		"status.success": "Success",
		"status.accepted": "Accepted",
		"status.failed": "Failed",
		"status.error": "Error",
		"status.stopped": "Stopped",
		"status.cancelled": "Interrupted",
		"status.idle": "Idle",
		"status.offline": "Offline",
		"status.pending": "Pending",
		"status.not_started": "Not started",
		"jobs.title": "Jobs",
		"jobs.running": "running",
		"jobs.empty": "No background jobs",
		"jobs.completed": "Done",
		"jobs.failed": "Failed",
		"jobs.exit_unknown": "exit unknown",
		"jobs.status_killed": "Stopped",
		"jobs.no_output": "No output yet",
		"jobs.job_title": "Job {id}",
		"jobs.exit": "exit {code}",
		"jobs.activity": "{count} background running",
		"transcript.process": "Process",
		"transcript.thinking": "Thinking",
		"transcript.running": "running",
		"transcript.failed": "failed",
		"footer.workspace": "Workspace",
		"footer.context": "Context",
		"footer.context_short": "ctx",
		"footer.auto": "(auto)",
		"activity.thinking": "Thinking",
		"activity.waiting": "Waiting",
		"activity.compacting": "Compacting context",
		"sidebar.hint": "←→ tabs · ↑↓ select · Enter open · Esc back",
		"sidebar.empty": "No content",
		"sidebar.subagents_section": "Subagents {count}/{limit}",
		"sidebar.jobs_section": "Jobs {count}",
		"transcript.hidden_thinking": "Thinking (hidden)",
		"transcript.interrupted": "Interrupted",
		"transcript.failed_count": "{count} failed",
		"transcript.thinking_duration": "Thinking · {duration}",
		"transcript.thinking_inline": "thinking",
		"transcript.process_summary": "Process",
		"transcript.process_stats": "Process · thinking {thinking} · tools {tools}",
		"transcript.copy": "Copy",
		"transcript.no_before_snapshot": "Old content snapshot unavailable; stats unavailable",
		"transcript.truncated_lines": "… +{count} lines",
		"job.notice_done": "Background job {id} done · {name} · exit {exit} · {duration}",
		"job.notice_failed": "Background job {id} failed · exit {exit}",
		"job.notice_running": "Background job {id} {name} running · {duration}",
		"transcript.cat.read": "read",
		"transcript.cat.search": "search",
		"transcript.cat.list": "list",
		"transcript.cat.bash": "bash",
		"transcript.cat.edit": "edit",
		"transcript.cat.write": "write",
		"transcript.cat.other": "other",
		"transcript.tools": "tools",
		"transcript.compacted": "Context compacted",
		"transcript.compaction_done": "Context compacted",
		"diff.new_file": "new file",
		"diff.modified": "modified",
		"diff.no_before": "no previous snapshot",
		"diff.stats_unavailable": "stats unavailable",
		"diff.truncated_lines": "… +{count} lines",
		"diff.no_changes": "no changes",
		"diff.error": "Error",
		"diff.edit_segment": "edit {index}/{total}",
		"diff.preview": "preview",
		"diff.approximate": "approximate diff",
		"diff.partial_stats": "stats partial (input truncated)",
		"diff.input_truncated": "input truncated",
		"dialog.allow": "Allow",
		"dialog.deny": "Deny",
		"dialog.allow_once": "Allow once",
		"dialog.other": "Other (note)",
		"dialog.hint.select": "↑↓ select · Enter confirm · Esc cancel",
		"dialog.hint.approval": "↑↓ select · Enter confirm · Esc cancel · Tab note",
		"dialog.hint.question": "↑↓ select · Space toggle · Enter confirm · Esc cancel",
		"dialog.hint.editor": "Enter submit · Esc back",
		"dialog.content_incomplete": "Content not fully visible; cannot confirm",
		"dialog.no_match": "No matches",
		"dialog.search": "Search",
		"session.title": "Sessions",
		"plan.goal": "Goal",
		"plan.todos": "Todos",
		"plan.no_goal": "No goal",
		"plan.no_todos": "No todos",
		"plan.status.active": "Active",
		"plan.status.paused": "Paused",
		"plan.status.blocked": "Blocked",
		"plan.status.complete": "Done",
		"plan.rounds": "round {started}/{max}",
		"context.usage": "Context usage",
		"context.unknown": "unknown",
		"context.session": "Session",
		"context.system_prompt": "System prompt",
		"context.tools": "Tools",
		"context.user_messages": "User messages",
		"context.assistant_messages": "Assistant messages",
		"context.tool_results": "Tool results",
		"context.other": "Other",
		"context.estimated": "estimated",
		"context.estimated_short": "est.",
		"context.reported_usage": "Reported usage",
		"context.estimated_usage": "Estimated total",
		"context.injections_unavailable":
			"Injection capture is not available in the own runtime yet (no extension capture)",
		"context.injections_title": "Context injections (own-runtime captured)",
		"context.injections_empty":
			"No injected messages captured yet (only own-runtime injections, not extension request injections)",
		"context.injections_count": "Captured {count} injected messages (estimated tokens; own-runtime sources only)",
		"context.injections_item": "{source} ({type}) · est. {tokens} tokens",
		"context.injections_source_goal": "Goal round",
		"context.injections_source_background": "Background job",
		"context.injections_source_subagent": "Subagent/Chat",
		"context.injections_source_other": "Other injection",
		"context.request_capture_title": "Latest provider request capture (in-memory, read-only; not persisted)",
		"context.request_capture_none": "(none)",
		"context.request_capture_summary":
			"model={model} · messages={messages} · est. {tokens} tokens · system prompt={systemTokens} tokens · tools={tools}",
		"context.request_capture_sections": "System sections: {sections}",
		"context.request_capture_tools": "Tools ({count}): {tools}",
		"context.request_capture_changes":
			"vs previous: systemChanged={changed} · sections +{added}/-{removed} · tools +{toolsAdded}/-{toolsRemoved} · message delta={delta}",
		"context.request_capture_first": "First capture (no previous comparison)",
		"context.category_empty": "No content in this category",
		"context.usage_title": "Context usage",
		"context.config_unavailable": "Context config is not migrated yet (defaults kept)",
		"context.config_title": "Context config",
		"context.config_path": "File: {path}",
		"context.config_map": "Map: {columns}×{rows} · autoProbing={auto}",
		"context.config_colors": "Color overrides: {colors}",
		"context.config_warning": "Config warning: {warning}",
		"context.config_defaults_hint":
			"Write defaults explicitly: /context config defaults; read-only view: /context config status",
		"context.config_created": "Created default context config: {path}",
		"context.config_completed": "Added missing defaults: {path}",
		"context.config_unchanged": "Config already complete; unchanged: {path}",
		"context.config_failed": "Failed to write context config: {reason}",
		"compaction.status_title": "Compaction config (read-only)",
		"compaction.mode": "Mode: {mode}{missing}",
		"compaction.missing_note": " (file missing; default off)",
		"compaction.handled_reasons": "Handled reasons: {reasons}",
		"compaction.handled_none": "(none; native Pi behavior)",
		"compaction.config_file": "Config file: {path}",
		"compaction.adapter":
			"Adapter: segmented={segmented} thinking={thinking} splitTurn={split} timeout={timeout}ms maxOutput={maxOutput} repair={repair}",
		"compaction.warning": "Config warning: {warning}",
		"compaction.invalid_existing":
			"Existing compaction.json is invalid or unreadable; refusing to overwrite. Fix or remove it first.",
		"compaction.confirm_mode_title": "Update compaction mode?",
		"compaction.confirm_mode_body":
			"File: {path}\nMode: {from} -> {to}\nAtomically updates only mode (0600) and preserves other valid fields; no compaction is triggered and session state is untouched.\nNote: automatic/manual compaction hooks are not migrated in the own runtime yet and native Pi compaction stays disabled; this only persists config.",
		"compaction.mode_cancelled": "Mode update cancelled; no file was written.",
		"compaction.mode_unchanged": "Compaction mode is already {mode}; config file was not rewritten.",
		"compaction.mode_updated":
			"Compaction mode updated: {from} -> {to} (atomic write to {path}). Nothing was compacted.",
		"compaction.mode_write_failed": "Failed to update compaction config ({reason}): {message}",
		"compaction.snapshot_failed": "Cannot read config snapshot before confirmation: {message}; no file was written.",
		"compaction.hook_unavailable":
			"Compaction hooks are not migrated in the own runtime yet; /compaction preview --confirm does not trigger compaction (read-only preview/preflight and card preview/confirm are available).",
		"compaction.preview_title": "Compaction preview (read-only)",
		"compaction.preview_off": "Compaction is disabled (mode=off); nothing was triggered.",
		"compaction.preview_mode_line": "mode={mode} · handled={handled} · focus={focus}",
		"compaction.preview_views":
			"estimates: provider usage={provider} · active projection={active} tokens · thresholds B={b} P={p} · primary={primary}",
		"compaction.preview_boundary":
			"Read-only preview: writes no session/file state; current user turn, tool pairs, and busy state stay protected by the original adapter boundaries; compaction hooks are not migrated, so --confirm does not trigger compaction.",
		"compaction.preflight_title": "Save-work workflow preflight (read-only)",
		"compaction.preflight_unavailable": "Preflight unavailable ({code}): {message}",
		"compaction.preflight_scan": "scan: entries={entries} · origin={origin} · truncated={truncated}",
		"compaction.preflight_candidates": "candidates: total={total} · writeEvents={writes} · uniqueWritePaths={paths}",
		"compaction.preflight_dispositions":
			"dispositions: allDisposed={allDisposed} · unresolved={unresolved} · complete={complete}",
		"compaction.preflight_blocker": "blocker: {code}",
		"compaction.preflight_blocker_more": "… {count} more blockers",
		"compaction.card_preview_title": "Card preview (READ-ONLY dry-run; no session/file writes)",
		"compaction.card_preview_unavailable": "Card preview unavailable: {message}; nothing was written.",
		"compaction.card_preview_session":
			"session={session} leaf={leaf} generation={generation} eligible={eligible} targets={targets}",
		"compaction.card_preview_totals":
			"totals (estimated): original={orig} tokens · card={card} tokens · saved={saved} tokens · pct={pct}",
		"compaction.card_preview_target":
			"target: entryId={entryId} seq={seq} tool={tool} original={orig} card={card} saved={saved}",
		"compaction.card_preview_more_targets": "… {count} more targets",
		"compaction.card_preview_blocked": "protected/blocked targets: {count}",
		"compaction.card_preview_reasons": "reasons: {reasons} · warnings: {warnings}",
		"compaction.auto_advisory_notice":
			"Compaction auto advisory (read-only): context reached notification threshold primary={code} total={total} B={b} P={p} ({flags}); the own runtime never writes automatically; run /compaction card preview then confirm explicitly.",
		"compaction.auto_flag_body": "body pressure",
		"compaction.auto_flag_pressure": "total pressure",
		"compaction.card_preview_pending":
			"Pending preview stored in memory only; run /compaction card confirm for explicit confirmation. Nothing was written.",
		"compaction.card_preview_none": "No eligible card targets; no pending preview stored. Nothing was written.",
		"compaction.card_confirm_title": "Apply compaction cards?",
		"compaction.card_confirm_body":
			"Apply {targets} card(s) for session {session}? Estimated saved tokens={saved}. Cards are derived pointers, not evidence; raw originals are preserved. Confirm calls applyCardPlan(confirm:true); stale/busy/locked/failed results are reported honestly with no automatic retry.",
		"compaction.card_cancelled": "Card apply cancelled; nothing was written. Pending preview cleared.",
		"compaction.card_no_pending":
			"No pending card preview for this session; run /compaction card preview first. Nothing was written.",
		"compaction.card_locked": "Card apply blocked: compaction transaction lock {reason}/{code}; nothing was written.",
		"compaction.card_committed":
			"Card apply committed: written={written} items={items} savedTokens={saved} (estimated) reprojection={reprojection}. Raw originals remain on branch; cards are derived pointers.",
		"compaction.card_failed":
			"Card apply failed: committed={attempted} applied={applied} partial={partial} reason={reason} error={error}",
		"compaction.card_unknown_outcome":
			"Unknown outcome: whether entries were written cannot be confirmed; re-read/verify the session and do not retry automatically.",
		"compaction.card_partial_outcome":
			"Partial write/reprojection mismatch: not a verified success; re-read/verify the session and do not retry automatically.",
		"compaction.card_nothing_written": "No entries were written.",
		"compaction.card_release_failed":
			"Card apply lock release failed ({code}): {message}; lock file may remain held (/compaction lock status).",
		"compaction.lock_title": "Compaction lock status (read-only; token value hidden)",
		"compaction.lock_path": "Path: {path}",
		"compaction.lock_state": "exists={exists} status={status}",
		"compaction.lock_details":
			"pid={pid} age={age}ms stale={stale} staleMs={staleMs} token={token} sessionKey={sessionKey} fingerprint={fingerprint}",
		"compaction.lock_in_process": "inProcessHeld={held}",
		"compaction.lock_in_process_warning":
			"inProcessHeld=true (an in-process TransactionGate still holds this lock path)",
		"compaction.lock_detail": "detail: {detail}",
		"compaction.lock_unavailable": "Compaction lock path is unavailable; nothing was modified.",
		"compaction.lock_clear_title": "Clear compaction lock?",
		"compaction.lock_clear_body":
			"Path: {path}\nstatus={status} fresh={fresh} stale={stale} inProcessHeld={held} pid={pid} age={age}ms fingerprint={fingerprint}\nWARNING: clearing a lock file that belongs to an active compaction can allow overlapping writes.\nFINGERPRINT GUARD: clear re-reads the lock and fails closed (changed-before-clear) if it was replaced, removed, or corrupted; nothing is deleted in that case.\nThis is an explicit user-requested delete (not automatic stale stealing); session content is not modified.",
		"compaction.lock_no_fingerprint":
			"Compaction lock has no verifiable fingerprint (status={status}); refusing to clear fail-closed. Nothing was deleted.",
		"compaction.lock_clear_cancelled": "Lock clear cancelled; the lock file was not deleted.",
		"compaction.lock_clear_changed":
			"Lock clear refused ({code}): {message}; nothing was deleted. Run /compaction lock status again before retrying.",
		"compaction.lock_clear_failed": "Failed to clear compaction lock: {message}; nothing was deleted.",
		"compaction.lock_cleared": "Compaction lock cleared ({path}). Session content was not modified.",
		"compaction.lock_absent": "No compaction lock present ({path}).",
		"compaction.bad_usage":
			"Usage: /compaction [status|preview|preflight|card [preview|confirm]|config [status|mode off|manual|auto]|lock [status|clear]]",
		"subagents.empty": "No subagents",
		"subagents.detail_title": "Subagent · {alias}",
		"subagents.detail_unavailable": "Subagent session is not materialized or readable yet",
		"subagents.config_title": "Subagent config (read-only)",
		"subagents.config_invalid": "Subagent config unavailable: {error}",
		"subagents.config_limits": "Limits: maxRunning={running} · idleSuspend={idle}min",
		"subagents.config_codex_allowed": "Codex allowed models: {models}",
		"subagents.config_context": "Context warning: {warnPercent}% · reserve={reserveTokens} tokens",
		"subagents.config_edit_hint":
			"Menu: /subagent; commands: /subagent set <id> <value> | route <role> <provider/model> <thinking> | codex <model> <effort> | codex-toggle <model> on|off | codex-effort <model> <effort> on|off",
		"subagents.config_updated": "Subagent config saved",
		"subagents.config_edit_failed": "Config not modified: {error}",
		"subagents.menu_title": "Subagent settings",
		"subagents.menu_limits": "Limits",
		"subagents.menu_routes": "Role routes",
		"subagents.menu_codex": "Codex",
		"subagents.edit_title": "Edit {key}",
		"subagents.edit_value": "Enter new value for {key}",
		"subagents.role_model_prompt": "Enter provider/model for {role}",
		"subagents.role_thinking_title": "Choose thinking level for {role}",
		"subagents.codex_model_title": "Choose default Codex model",
		"subagents.codex_effort_title": "Choose default Codex effort",
		"subagents.codex_allowed_title": "Codex allowed models (toggle)",
		"subagents.codex_add_model": "Add model…",
		"subagents.codex_add_model_prompt": "Enter model id to allow",
		"subagents.status_enabled": "enabled",
		"subagents.status_disabled": "disabled",
		"discuss.empty": "No Chat threads",
		"discuss.threads": "Chat threads {count}",
		"discuss.detail_title": "Chat · {alias}",
		"discuss.detail_unavailable": "Chat session is not materialized or readable yet",
		"discuss.created": "Created Chat thread {alias} ({mode})",
		"discuss.create_failed": "Could not create Chat thread: {error}",
		"discuss.sent": "Sent to {alias}",
		"discuss.send_failed": "Send failed: {error}",
		"discuss.injected": "Injected to main (not auto-triggered): {alias}",
		"discuss.inject_failed": "Inject failed: {error}",
		"discuss.interrupted": "Interrupted: {alias}",
		"discuss.usage": "Usage: /chat [new [clean]|N|send N text|compose N|context N|inject N|interrupt N]",
		"discuss.compose_title": "Chat compose · {alias}",
		"discuss.compose_body": "Enter message to send to {alias} (Enter send · Esc cancel)",
		"discuss.compose_label": "Message",
		"discuss.context_title": "Chat context · {alias}",
		"discuss.overlay_hint":
			"{mode} · PgUp/PgDn scroll · Enter send · Alt+C context · Alt+S inject · Alt+X interrupt · Esc back",
		"discuss.mode_composer": "Composer",
		"discuss.mode_context": "Context",
		"discuss.sending": "Sending…",
		"sessions.title": "Sessions",
		"sessions.empty": "No saved sessions",
		"sessions.current": "current",
		"sessions.unavailable": "Persistent sessions are disabled",
		"sessions.fork_empty": "Nothing to fork yet",
		"sessions.fork_failed": "Could not create forked session",
		"sessions.error": "Session operation failed: {error}",
		"runtime.no_model": "No model configured (login or configure in the isolated agent dir)",
		"runtime.unknown_command": "Unknown command: {command}",
		"runtime.prompt_error": "Request failed: {error}",
		"runtime.theme_set": "Theme: {family} / {appearance}",
		"runtime.lang_set": "Language: {locale}",
		"runtime.help_title": "Help",
		"runtime.choose_theme": "Choose theme",
		"runtime.choose_language": "Choose language",
		"model.choose": "Choose model",
		"model.set": "Model switched: {model}",
		"model.unavailable": "Model unavailable or not authenticated: {model}",
		"model.none_configured":
			"No available models with configured credentials in the isolated agent dir (configure auth.json/models.json)",
		"model.bad_format": "Usage: /model [provider/model]",
		"prompt.input_label": "Input",
		"login.prompt_title": "Login · {provider}",
		"login.secret_label": "Secret (input hidden)",
		"login.input_label": "Input",
		"login.choose_provider": "Choose login provider",
		"login.none": "No providers support interactive login",
		"login.provider_unknown": "Unknown provider or one without interactive login: {provider}",
		"login.method_unavailable": "Provider {provider} does not support login type: {type}",
		"login.success": "Logged in: {provider} (credential saved to isolated agentDir/auth.json)",
		"login.cancelled": "Login cancelled: {provider}",
		"login.failed": "Login failed: {provider} · {error}",
		"login.url": "Open URL: {url}",
		"login.url_instructions": "Open URL: {url}\nInstructions: {instructions}",
		"login.device_code": "Open URL: {url} · enter code: {code}",
		"login.logout": "Logged out: {provider}",
		"login.logout_failed": "Logout failed: {provider} · {error}",
		"login.usage": "Usage: /login [provider] [api_key|oauth] | /logout <provider>",
		"dialog.note_label": "Note for “{label}”",
		"permission.status_title": "Permission status",
		"permission.status_unavailable": "Permission runtime unavailable",
		"permission.status_workspace": "Workspace: {workspace}",
		"permission.status_config": "Config: {path}",
		"permission.status_config_error": "Config error: {error}",
		"permission.status_writable_roots": "Additional writable roots: {roots}",
		"permission.status_none": "(none)",
		"permission.status_approval_timeout": "Approval timeout: {ms} ms",
		"permission.status_secrets": "Secrets (fixed manifest): {entries} entries, {existing} existing masked",
		"permission.status_sandbox_ok": "bwrap: ok ({path}{version})",
		"permission.status_sandbox_bad": "bwrap: UNAVAILABLE ({message})",
		"permission.status_tmpdir_error": "TMPDIR error: {error}",
		"permission.status_epoch": "Epoch: {epoch} (session {session})",
		"permission.status_footer": "Single workspace-write mode; no bypass switch.",
		"permission.title": "Permission · single approval",
		"permission.edit_target": "Edit {target}",
		"permission.write_target": "Write {target}",
		"permission.bash_target": "Bash write {target}",
		"permission.bash_command": "Bash {command}",
		"permission.other_request": "Request a managed operation",
		"permission.bash_request": "bash requests one-time permission",
		"permission.write_request": "Write permission requested",
		"permission.requests_header": "{action}:",
		"ask.title": "Question {current}/{total}",
		"ask.other": "Other (custom answer)",
		"ask.other_input": "Other (custom answer)",
		"dialog.hint.question_single": "↑↓ select · Enter confirm · Tab note · ←→ question · Esc back/cancel",
		"todo.updated": "Updated todo list: {pending} pending, {inProgress} in progress, {completed} completed.",
		"runtime.help_text":
			"/model [provider/model]  show/switch configured model\n/login [provider] [api_key|oauth]  login provider (isolated credentials)\n/logout <provider>  logout (remove credential)\n/todos  show current todo list\n/context [usage|injections|config]  inspect context usage/injections/config\n/compaction [status|preview|preflight|card|config|lock]  compaction config/preview/cards (explicit confirm)\n/subagent [menu|status|set|route|codex|codex-toggle|codex-effort]  subagent settings menu/config\n/chat [new [clean]|N|send N text|compose N|context N|inject N|interrupt N]  Chat threads\n/goal [objective|clear|edit|pause|resume]  goal state and control\n/new  new session\n/sessions  pick a session to resume\n/fork  fork current session\n/abort  abort current run\n/quit  exit\n\nType a message to send to the model; Ctrl+O expand/collapse process; Ctrl+T show/hide thinking; Esc back to editor.",
		"activity.tool": "Running {tool}",
		"overlay.more_above": "↑ {count} more lines",
		"overlay.more_below": "↓ {count} more lines",
		"overlay.scroll_hint": "↑↓ scroll · Esc back",
		"transcript.overlay_hint": "Click fold/unfold · ↑↓ scroll · Esc back",
	},
};

export function normalizeLocaleSetting(value: unknown): LocaleSetting {
	if (value === "zh" || value === "en" || value === "auto") return value;
	return "auto";
}

/** Resolve `auto` from the injected environment (LC_ALL > LC_MESSAGES > LANG); default zh. */
export function resolveLocale(
	setting: LocaleSetting | undefined,
	env: Readonly<Record<string, string | undefined>> = {},
): Locale {
	const normalized = normalizeLocaleSetting(setting);
	if (normalized === "zh" || normalized === "en") return normalized;
	const raw = env.LC_ALL || env.LC_MESSAGES || env.LANG || "";
	if (/^zh(?:[_-]|@|$)/i.test(raw)) return "zh";
	if (/^en(?:[_-]|@|$)/i.test(raw)) return "en";
	return "zh";
}

export function mergeCatalogs(
	base: Readonly<Record<Locale, MessageCatalog>>,
	extra?: Partial<Record<Locale, MessageCatalog>>,
): Record<Locale, MessageCatalog> {
	return {
		zh: { ...base.zh, ...(extra?.zh ?? {}) },
		en: { ...base.en, ...(extra?.en ?? {}) },
	};
}

/** Extract `{name}` placeholders in appearance order. */
export function extractPlaceholders(template: string): string[] {
	const names: string[] = [];
	const pattern = /\{([A-Za-z0-9_]+)\}/g;
	for (;;) {
		const match = pattern.exec(template);
		if (match === null) break;
		if (!names.includes(match[1]!)) names.push(match[1]!);
	}
	return names;
}

export function formatMessage(template: string, params?: MessageParams): string {
	if (!params) return template;
	return template.replace(/\{([A-Za-z0-9_]+)\}/g, (raw, name: string) => {
		if (!(name in params)) return raw;
		const value = params[name];
		return value === null || value === undefined ? "" : String(value);
	});
}

export interface I18n {
	readonly locale: Locale;
	readonly catalogs: Readonly<Record<Locale, MessageCatalog>>;
	t(key: string, params?: MessageParams): string;
	has(key: string): boolean;
	keys(): string[];
}

export function createI18n(locale: Locale, extra?: Partial<Record<Locale, MessageCatalog>>): I18n {
	const catalogs = mergeCatalogs(BASE_CATALOGS, extra);
	const catalog = catalogs[locale] ?? catalogs.zh;
	return {
		locale,
		catalogs,
		t(key: string, params?: MessageParams): string {
			const template = catalog[key];
			if (template === undefined) return key;
			return formatMessage(template, params);
		},
		has(key: string): boolean {
			return Object.hasOwn(catalog, key);
		},
		keys(): string[] {
			return Object.keys(catalog);
		},
	};
}

export interface CatalogValidationResult {
	readonly ok: boolean;
	readonly errors: readonly string[];
}

/** Validate zh/en key parity and placeholder parity. Returns explicit errors, never throws. */
export function validateCatalogs(
	catalogs: Readonly<Record<Locale, MessageCatalog>> = BASE_CATALOGS,
): CatalogValidationResult {
	const errors: string[] = [];
	const zhKeys = Object.keys(catalogs.zh).sort();
	const enKeys = Object.keys(catalogs.en).sort();
	const zhSet = new Set(zhKeys);
	const enSet = new Set(enKeys);
	for (const key of zhKeys) if (!enSet.has(key)) errors.push(`missing en key: ${key}`);
	for (const key of enKeys) if (!zhSet.has(key)) errors.push(`missing zh key: ${key}`);
	for (const key of zhKeys) {
		if (!enSet.has(key)) continue;
		const zhPlaceholders = extractPlaceholders(catalogs.zh[key]!).sort();
		const enPlaceholders = extractPlaceholders(catalogs.en[key]!).sort();
		if (zhPlaceholders.join(",") !== enPlaceholders.join(",")) {
			errors.push(
				`placeholder mismatch for ${key}: zh={${zhPlaceholders.join(",")}} en={${enPlaceholders.join(",")}}`,
			);
		}
	}
	return { ok: errors.length === 0, errors };
}
