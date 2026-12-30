# context-view 归属与改编记录

- 本地插件：`plugins/context-view/`（扩展入口 `extensions/index.ts`，运行时源码 `src/`，Pi Web 卡片资源 `web/context-card.js`）。
- 上游：`pi-context-view@0.10.0`（MIT），作者 Dmitry Makarov，Copyright (c) 2026 Dmitry Makarov，仓库 <https://github.com/dimk90/pi-context-view>。
- 许可原文：`licenses/pi-context-view-MIT.txt`（上游 tarball 内 LICENSE 原样副本）。
- 来源 tarball：`pi-context-view-0.10.0.tgz`，SHA-256 `892c8579a84e17e587f9f20e54cd0384fa497f51f047dd50bffc04b6d0d18e33`（2026-12-21 隔离审计记录，见 `reference/old-probes/ui-plugin-trial/context-tidy/REPORT.md`）。
- 上游包内非运行时文件（README/CHANGELOG/LICENSE/独立测试等）未复制进插件目录；说明/归属/许可统一放仓库 `docs/`、`licenses/`、`docs/provenance.md`。
- 本地改编：
  - 新增 `extensions/index.ts` 作为 Pi 扩展入口，包装 `src/index.ts` 默认导出；
  - 配置文件名/路径从 `<agentDir>/extensions/pi-context-view.json` 改为 `<agentDir>/context-view.json`；
  - 默认 `autoProbing=false`，并在 `/context` 调用处硬编码 `resolveRequestSnapshot(..., false)`，禁止 silent probe（即使配置文件写 true 也不触发空消息探针）；
  - 按用户要求轻量化（2026-12-22）：移除 `Z Zoom`、`P Window/Content %`、`I Icons` 三个视图内调节及对应提示/配置；上下文地图固定使用完整 contextWindow 计算（保留 overflow 行为），百分比固定按 context window 计算；图标固定为原 Square 样式（`⛝⛶◧■▦`），移除其他内置样式与 `iconStyle`/`iconStyles` 配置读写（旧配置键被静默忽略）；Pi Web 卡片同步去掉缩放/百分比切换与 content 字段，仅保留单一 Window scale；
  - 其余界面与逻辑沿用上游 0.10.0；未修改 Pi 基线、未新增运行时依赖。

## PhysGoAgent 独立仓库迁移记录

- 迁移日期：2026-12-25。
- 迁入范围：`config.ts`、`model.ts`、`model-identity.ts`、`text.ts`、`usage.ts` 纯核心/配置/用量计算到 `packages/ui/src/context-view/`；来源为上文 `pi-context-view@0.10.0` 及旧 `plugins/context-view` 改编。
- 改编：移除隐式 `getAgentDir()` 配置路径（`getConfigFilePath(agentDir)`、`writeConfigDefaults(filePath)`、`ConfigStore(filePath)` 均要求显式路径）；`PayloadChangeLine` 本地定义避免依赖未迁入的 `snapshot.ts`；Pi 类型/`convertToLlm`/`estimateTokens` 使用 `@earendil-works/pi-coding-agent` 1.10.0 公共导出。
- 许可原文副本：`licenses/pi-context-view-MIT.txt`（sha256 `9bf80d6de6e068e8f5daf7c2121cd116d078e15898ba545aafeb49be54feabc3`）。
- 后续 UI 基础迁移：新增 `snapshot.ts` 与 `ui/{color,layout,markers,notes,json-preview,usage-map,usage-preview,skill-preview,injections-model}.ts`；`paintSlotFgOverride` 等改用 `@earendil-works/pi-coding-agent` 公共导出，`snapshot.ts` 以结构类型替代未声明的 `pi-ai` `Tool` 依赖；根包导出时 context-view 的 `fitLine` 别名为 `fitContextLine` 以避免与既有 sidebar `fitLine` 冲突。
- 后续测量核心迁移：新增 `prompt-blocks.ts`、`prompt-additions.ts`、`measure.ts`、`token-diff.ts`；仅保留 Pi 公共类型导入（`SlashCommandInfo`/`SourceInfo`/`ToolInfo`），`homeDir` 为显式可选输入，无隐式 home/运行时 Pi API 访问。
- 后续交互/预览 UI 迁移：新增 `ui/{copy,diff-preview,search,status-bar,overlay,section-preview}.ts`；`copyToClipboard`/`scopedTheme` 使用 `@earendil-works/pi-coding-agent` 公共导出，`PayloadChangeLine` 复用 `model.ts`。
- 后续 Usage 视图迁移：新增 `ui/usage-view.ts` 与 `ui/usage-sidebar.ts`；`scopedTheme` 改用 `@earendil-works/pi-coding-agent` 公共导出，保留旧用量面板/侧栏全部渲染与交互行为。
- 后续 Injections/Web Card UI 迁移：新增 `ui/injections-view.ts` 与 `ui/web-card.ts`；`scopedTheme` 改用 `@earendil-works/pi-coding-agent` 公共导出；Pi Web 浏览器资源 `web/context-card.js` 暂未复制，待宿主打包接线 slice 处理。
- 后续消息/行辅助迁移：新增 `transcript.ts`、`message-preview.ts`、`pi-version.ts`、`system-prompt-rows.ts`；使用 `@earendil-works/pi-coding-agent` 公共导出（`convertToLlm`/`formatSize`/`ContextEvent`）与现有 `model.ts`/`model-identity.ts` 类型，无 `pi-ai` 依赖。
- 后续 Snapshot 合成/重放核心迁移：新增 `projection.ts`、`replay.ts`、`injections.ts`；使用已声明的上游 workspace 依赖 `@earendil-works/pi-ai` 1.10.0（`getCurrentSystemMessage`/`declarationsEqual`/`Tool` 等）与 `@earendil-works/pi-coding-agent` 公共 API；`ToolDeclaration` 在 replay 中归一化为 pi-ai `Tool`。
- 后续捕获/探测核心迁移：新增 `capture/{attribution,diff,messages,payload,redact,tools,tracker}.ts` 与 `probe/{failure,filter,silent-probe,token,view}.ts`；使用 `@earendil-works/pi-ai` 1.10.0 与 `@earendil-works/pi-coding-agent` 公共 API，无新增依赖。
- 后续捕获高层迁移：新增 `capture/{dispatch,request,adjustments,guard,builder,register}.ts`；最初通过 `@earendil-works/pi-agent-core` 1.10.0 引入 `AgentMessage` 类型。现由 `@earendil-works/pi-coding-agent` 的 `MessageStartEvent["message"]` 提供相同类型，保留旧事件接线、payload guard、快照 builder 与转换语义。
- 后续设置/命令/触发迁移：新增 `settings.ts`、`compaction.ts`、`command.ts`、`probe/trigger.ts`；`readGlobalCacheWarmingMode(cwd, agentDir)` 与 `ProbeTriggerOptions.agentDir` 改为显式必填，移除默认 home/env 读取，缺失时按 settings failure fail-closed。
- 后续宿主适配与 Web 资源迁移：新增 `host.ts`（显式 `agentDir`/`configPath` API、闭包状态、`/context` 命令与 sidebar/capture/probe/compaction 接线）；静态资源 `web/context-card.js` 从旧插件原样复制（SHA-256 `64c5eb23b8880d363cdd0eebea1ea2061d6d3b276e858801bebcab1514a6c676`），归属与 MIT 许可同上。
