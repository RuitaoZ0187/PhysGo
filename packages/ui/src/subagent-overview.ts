/**
 * Sidebar agent card rendering model (pure): shared by the Subagents panel and
 * Discuss thread list, plus row→alias hit maps.
 */
import { scopedTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { agentStatusColor, agentStatusGlyph } from "./agent-status.ts";
import {
	formatCacheContext,
	formatCachePercent,
	formatContextPercent,
	formatContextUsage,
	formatRatioPercent,
	formatTokenCount,
} from "./context-format.ts";

export {
	formatCacheContext,
	formatCachePercent,
	formatContextPercent,
	formatContextUsage,
	formatRatioPercent,
	formatTokenCount,
};

export interface OverviewAgent {
	alias: string;
	role: string;
	label?: string;
	status: "starting" | "running" | "idle" | "offline" | "failed";
	route: { provider: string; model: string; thinking?: string };
	contextPercent: number | null;
	contextWarn: boolean;
	cachePercent?: number | null;
	contextTokens?: number | null;
	contextWindow?: number | null;
	elapsedMs: number | null;
	taskMode?: string;
	contextMode?: string;
	interrupted?: boolean;
	suspended?: boolean;
}

export interface OverviewSnapshot {
	running: number;
	limit: number;
	agents: readonly OverviewAgent[];
}

export interface OverviewRenderResult {
	lines: string[];
	hitMap: Map<number, string>;
}

export interface AgentCardOptions {
	selected?: boolean;
	injected?: boolean;
}

export function statusLabel(status: OverviewAgent["status"]): string {
	switch (status) {
		case "starting":
			return "Starting";
		case "running":
			return "Running";
		case "idle":
			return "Ready";
		case "offline":
			return "Offline · Resumable";
		case "failed":
			return "Failed";
	}
}

function formatElapsed(ms: number | null | undefined): string {
	if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
	const sec = Math.max(0, Math.floor(ms / 1000));
	const mm = Math.floor(sec / 60)
		.toString()
		.padStart(2, "0");
	const ss = (sec % 60).toString().padStart(2, "0");
	return `${mm}:${ss}`;
}

/**
 * Render one agent card exactly as shown in the Subagents sidebar list (4 rows):
 *    ● 【alias】 label
 *      provider/model · thinking
 *      cache 98% · ctx 0.4%
 *      Running · 01:12 · fork
 */
export function renderAgentCardLines(
	agent: OverviewAgent,
	width: number,
	theme: Theme,
	options: AgentCardOptions = {},
): string[] {
	const safeWidth = Math.max(1, Math.floor(width));
	const fit = (line: string): string => truncateToWidth(line, safeWidth, "…");
	const interrupted = agent.interrupted === true || (agent.status as string) === "interrupted";
	const failed = agent.status === "failed";
	const statusColor = interrupted || failed ? "error" : agentStatusColor(agent.status);
	const glyph = theme.fg(statusColor, agentStatusGlyph(agent.status));
	const prefix = options.selected ? theme.fg("accent", "▸ ") : "  ";
	const injected = options.injected ? theme.fg("dim", " ↗") : "";
	const first = `${prefix}${glyph} ${theme.fg(statusColor, theme.bold(`【${agent.alias}】`))} ${theme.fg("muted", agent.label ?? "")}${injected}`;
	const second = `    ${theme.fg("muted", `${agent.route.provider}/${agent.route.model}`)}${agent.route.thinking ? theme.fg("dim", ` · ${agent.route.thinking}`) : ""}`;
	const elapsed = formatElapsed(agent.elapsedMs);
	const cacheCtx =
		agent.status === "running" && agent.contextPercent == null && agent.cachePercent == null
			? "Waiting for usage"
			: formatCacheContext(agent.cachePercent, agent.contextPercent, " · ");
	const third = `    ${theme.fg(agent.contextWarn ? "warning" : "dim", cacheCtx)}`;
	const mode = agent.contextMode ? ` · ${agent.contextMode}` : "";
	const fourth =
		`    ${theme.fg(statusColor, interrupted ? "Interrupted" : statusLabel(agent.status))}` +
		`${elapsed ? theme.fg("dim", ` · ${elapsed}`) : ""}` +
		`${mode ? theme.fg("dim", mode) : ""}`;
	return [fit(first), fit(second), fit(third), fit(fourth)];
}

/** Subtle full-width divider between the panel heading and cards (and between cards). */
export function renderCardDivider(width: number, theme: Theme): string {
	const safe = Math.max(1, Math.floor(width));
	const line = safe >= 3 ? ` ${"─".repeat(safe - 2)} ` : "─".repeat(safe);
	return theme.fg("borderMuted", line);
}

export function renderSubagentsOverview(
	snapshot: OverviewSnapshot,
	width: number,
	theme: Theme,
	options: { selectedAlias?: string; rail?: boolean } = {},
): OverviewRenderResult {
	theme = scopedTheme(theme, "subagents.overview");
	const safeWidth = Math.max(1, Math.floor(width));
	const lines: string[] = [];
	const hitMap = new Map<number, string>();
	const push = (line: string): number => {
		lines.push(truncateToWidth(line, safeWidth, "…"));
		return lines.length - 1;
	};
	const header = ` Subagents ${snapshot.running}/${snapshot.limit}`;
	push(theme.fg("text", theme.bold(header)));
	// A painted rail occupies the trailing blank of the reference divider.
	const divider =
		options.rail && safeWidth > 1
			? truncateToWidth(renderCardDivider(safeWidth + 1, theme), safeWidth, "")
			: renderCardDivider(safeWidth, theme);
	push(divider);
	if (snapshot.agents.length === 0) {
		push(theme.fg("dim", " No subagents"));
		push(theme.fg("dim", " Use subagent in Main to start one"));
		return { lines, hitMap };
	}
	for (let index = 0; index < snapshot.agents.length; index++) {
		const agent = snapshot.agents[index]!;
		if (index > 0) push(divider);
		const card = renderAgentCardLines(agent, safeWidth, theme, { selected: options.selectedAlias === agent.alias });
		if (agent.status === "offline" && agent.suspended !== undefined)
			card[3] = theme.fg("dim", agent.suspended ? "    Offline · m Resume" : "    Offline · History only");
		const rows = card.map((line) => push(line));
		for (const row of rows) hitMap.set(row, agent.alias);
	}
	return { lines, hitMap };
}
