// Compatibility entry for the original Pi renderers. Product UI supplies syntax via the CLI.
import { getLanguageFromPath, highlightCode } from "@earendil-works/pi-coding-agent";
import { renderToolPreview } from "./diff-preview.ts";

export * from "./diff-preview.ts";
export const prepareToolPreview = renderToolPreview.bind(null, { getLanguageFromPath, highlightCode });
