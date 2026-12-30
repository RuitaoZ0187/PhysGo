// Compatibility wrapper for the archived extension API tests. Renderer is shared.
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "@physgo/subagents";
import { createAgentSettings } from "./agent-settings.ts";

export async function openSubagentSettings(ctx: ExtensionCommandContext, agentDir: string): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify("/subagent requires TUI mode", "error");
		return;
	}
	const loaded = loadConfig(agentDir);
	if (loaded.error || !loaded.config) {
		ctx.ui.notify(`/subagent config error (fail-closed): ${loaded.error}`, "error");
		return;
	}

	const config = loaded.config;
	await ctx.ui.custom<void>((tui, theme, _kb, done) =>
		createAgentSettings(
			tui,
			theme,
			ctx,
			agentDir,
			config,
			(msg) => ctx.ui.notify(msg, "error"),
			() => done(undefined),
		),
	);
}
