export * from "./activity.ts";
export * from "./agent-status.ts";
export * from "./ask-user-dialog.ts";
export * from "./background-widget.ts";
export * from "./config.ts";
export * from "./config-store.ts";
export * from "./context-format.ts";
// Context-view renderer/capture shims are legacy-only (kept out of the product
// barrel because @physgo/context-view currently retains Pi helper imports);
// they remain reachable through explicit legacy module paths.

export * from "./dialog-broker.ts";
export * from "./dialog-contract.ts";
export * from "./dialog-controller.ts";
export * from "./dialog-render.ts";
export * from "./dialog-view.ts";
export * from "./diff.ts";
export { codeLines, renderToolPreview } from "./diff-preview.ts";
export * from "./divider.ts";
export * from "./editor-frame.ts";
export * from "./footer.ts";
export * from "./format.ts";
export * from "./i18n.ts";
export * from "./key-hint.ts";
export * from "./modal-broker.ts";
export { type OverlayOptions, type OverlayRenderResult, renderOverlay } from "./overlay.ts";
export * from "./permission-choice-dialog.ts";
export * from "./permission-choice-model.ts";
export * from "./picker.ts";
export * from "./picker-view.ts";
export * from "./sidebar.ts";
export * from "./sidebar-config.ts";
export * from "./sidebar-geometry.ts";
export * from "./sidebar-model.ts";
export * from "./sidebar-registry.ts";
export * from "./sidebar-text.ts";
export * from "./sidebar-types.ts";
export * from "./sidebar-view.ts";
export * from "./status.ts";
export * from "./style.ts";
export {
	charDisplayWidth,
	middleTruncate,
	stripAnsi,
	truncateToWidth,
	visibleWidth,
	wrapLine,
	wrapText,
} from "./text.ts";
export * from "./theme-cache.ts";
export * from "./themes.ts";
export * from "./todo-component.ts";
export * from "./tokens.ts";
export * from "./transcript-model.ts";
export * from "./tui-utils.ts";
