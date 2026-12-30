# @physgo/ui

第一方 PhysGoAgent 共享/feature UI 组件库（staging）。当前状态与验证计数见 `docs/STATUS.md`；开发计划见 `docs/HARNESS-PLAN.md`（H3b/I1b）；UI 主线决策与逐模块对账见 `docs/UI-ADR.md`、`docs/UI-MIGRATION.md`；仓库归属见 `docs/REPO-MAP.md`。

## 模块组

- **原生壳/布局**：`shell.ts` + `shell-components.ts`（`PhysgoApp` 组件；子路径 `@physgo/ui/shell`）。
- **共享基础/视图模型**：tokens/themes/i18n/status/format/style/text/overlay/picker-view/footer/activity/sidebar/transcript-model/transcript-view/transcript-overlay/diff/diff-document/config/config-store/context-format/agent-status/tool-preview/key-hint/divider/editor-frame/tui-utils/theme-cache 等。
- **对话框/选择器**：`dialog-contract.ts` + `dialog-broker.ts`（原生纯状态机）、`dialog-view-native.ts`（子路径）、通用 picker/settings 渲染；legacy `dialog-controller.ts`/`modal-broker.ts` 等属过渡适配。
- **Feature UI**：subagent transcript/overview/child-usage/detail/discuss/settings、sidebar-* 组件/设置、todo-component、background-widget、permission-choice-model/choice-dialog、ask-user-dialog。
- **context-view**：`src/context-view/` 的 UI/测量/投影/capture/probe 模块；host-neutral core 已抽到 `packages/features/context-view`，旧路径保留 re-export shim。
- **Native host spike**：`native-host-spike.ts` 提供 Editor/autocomplete/session picker/sidebar/theme/resize + dialog broker + modal 输入路由 + 审批/问题端口适配 + 终端 alt-screen 恢复；已用于 `packages/cli` 的离线 TUI smoke，**正式唯一壳/WP2.0 硬门仍未完成**（H3b）。

## 边界

- `@physgo/ui` 根 barrel（`src/index.ts`）不导出 `legacy-pi-host.ts`，闭包中无 `@earendil-works/pi-coding-agent` 导入；静态边界测试与子路径导出测试守卫。
- `@physgo/ui/legacy-pi-host` 供源码兼容测试使用。`capture/register.ts` 从 Pi SDK 的消息事件读取类型，`ui/web-card.ts` 通过 `WEB_CARD_ENTRY` 定位 `web/context-card.js`。独立包排除该入口及其专用资源。原生捕获逻辑由 `@physgo/context-view` 提供。
- 一些仍含 Pi extension 形态的旧适配（如 ask-user-dialog/permission-choice-dialog/dialog-controller/subagent-settings/detail/sidebar-settings/context-view 旧 UI 视图）是 H3b 待清理项，不代表最终原生层。
- `pi-open-tui` 是第三方 Pi extension 实验，不属于原生 UI；其迁移切片已删除，许可/归属仅作历史 provenance 保留在 `licenses/pi-open-tui-*`。
- `plugins/physgo-ui` 是第一方早期 UI 库/shell（迁移源/对账对象，不是可丢弃的第三方参考）；24 模块归属见 `docs/UI-ADR.md`。
- `packages/ui` 不得 import `packages/features/*` 实现；共享 view model/动作经 contracts 或纯数据模块暴露；UI 不直接读配置/驱动 manager/持有旧扩展上下文。
