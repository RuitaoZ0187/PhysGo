// Adapted from pi-open-tui 0.4.10. See licenses/pi-open-tui-MIT.txt.

import { isAbsolute, relative, resolve, sep } from "node:path";
import type { AgentSession, Theme } from "@earendil-works/pi-coding-agent";
import { scopedTheme } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatCachePercent, formatCompactTokens, formatContextPercent, normalizeContextUsage } from "@physgo/ui";
import { readFooterContextUsage } from "./context-usage.ts";
import type { FooterState, ModelMeta } from "./state.ts";
import { getUsageTotals } from "./state.ts";
import type { LiveTps, TurnTelemetry } from "./telemetry.ts";

function displayHome(): string | undefined {
	const home = process.env.PHYSGO_DISPLAY_HOME || process.env.HOME || process.env.USERPROFILE;
	return home?.trim() ? home : undefined;
}

/** PhysGo footer path: show `~/...` when the workspace lives under the login home, even under an isolated launcher HOME. */
export function formatPhysgoCwd(cwd: string): string {
	const home = displayHome();
	if (!home) return cwd;
	const resolvedCwd = resolve(cwd);
	const resolvedHome = resolve(home);
	const rel = relative(resolvedHome, resolvedCwd);
	const inside = rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
	if (!inside) return cwd;
	return rel === "" ? "~" : `~${sep}${rel}`;
}

/** Short token display matching the footer example: 190k / 1m / 1.2m. */
export function formatContextTokens(n: number): string {
	return formatCompactTokens(n);
}

function formatTps(value: number): string {
	if (!Number.isFinite(value)) return "";
	return value >= 100 ? `${Math.round(value)}` : value.toFixed(1);
}

export function buildFooterLines(
	ctx: AgentSession,
	getState: () => FooterState,
	getModelMeta: () => ModelMeta,
	getLiveTps: () => LiveTps | null,
	getLastTelemetry: () => TurnTelemetry | undefined,
	theme: Theme,
	width: number,
): [string, string] {
	if (width <= 0) return ["", ""];
	theme = scopedTheme(theme, "footer");
	const state = getState();
	const meta = getModelMeta();
	const totals = getUsageTotals(ctx);

	// Line 1: ~/path (branch) • session
	const cwd = formatPhysgoCwd(ctx.sessionManager.getCwd());
	const branch = state.git.branch;
	const sessionName = ctx.sessionManager.getSessionName();
	const project =
		state.project && resolve(state.project) !== resolve(ctx.sessionManager.getCwd())
			? formatPhysgoCwd(state.project)
			: "";
	const grants = state.grants ?? 0;
	const grantLabel = grants > 0 ? ` · ${grants} ${grants === 1 ? "grant" : "grants"}` : "";
	const fit = (current: string, name: string | undefined, root: string, ref?: string) =>
		`${current}${ref ? ` (${ref})` : ""}${name ? ` • ${name}` : ""}${root ? ` · Project ${root}` : ""}${grantLabel}`;
	let line1 = fit(cwd, sessionName, project, branch);
	if (visibleWidth(line1) > width) {
		// The leaf usually distinguishes two long paths with a common prefix.
		const suffix = (path: string, limit: number) => {
			const size = visibleWidth(path);
			if (size <= limit) return path;
			return `…${sliceByColumn(path, size - limit + 1, limit - 1, true)}`;
		};
		const room = Math.max(0, width - visibleWidth(grantLabel) - (project ? 11 : 0) - (sessionName ? 3 : 0));
		const title = sessionName && truncateToWidth(sessionName, Math.max(1, Math.floor(room / 2)), "…");
		const paths = room - visibleWidth(title ?? "");
		const root = project && suffix(project, Math.max(1, Math.floor(paths / 2)));
		const current = suffix(cwd, Math.max(1, paths - visibleWidth(root)));
		line1 = fit(current, title, root);
		if (visibleWidth(line1) > width) {
			line1 =
				truncateToWidth(
					current + (title ? ` • ${title}` : ""),
					Math.max(0, width - visibleWidth(grantLabel)),
					"…",
				) + grantLabel;
		}
	}
	const line1Styled = theme.fg("dim", truncateToWidth(line1, width, "…"));

	// Line 2 matches the user's .pi footer: model · thinking highlighted in text color,
	// provider adjacent in dim, metrics values green with dim labels, and the context
	// block colored green/yellow/red using Pi's 70/90 thresholds.
	const model = ctx.model?.id || ctx.model?.name || "no-model";
	const effort = meta.effort && meta.effort !== "off" ? meta.effort : undefined;
	const provider = ctx.model?.provider;
	const telemetry = getLastTelemetry();
	const live = state.workingSince !== undefined ? getLiveTps() : null;
	const tps = live?.tps ?? telemetry?.tps ?? undefined;
	const tpsText = tps !== undefined && Number.isFinite(tps) ? formatTps(tps) : undefined;
	const contextUsage = readFooterContextUsage(ctx);
	const normalizedContext = normalizeContextUsage(
		{ ...contextUsage, cacheHitRate: totals.latestCacheHitRate },
		{ window: ctx.model?.contextWindow ?? null },
	);
	// Footer omits cache when no real cache data was observed; cards show `cache ?`.
	const cacheAvailable =
		totals.cacheRead > 0 ||
		totals.cacheWrite > 0 ||
		(normalizedContext.cachePercent !== null && totals.latestCacheHitRate !== undefined);
	const cacheText =
		cacheAvailable && normalizedContext.cachePercent !== null
			? formatCachePercent(normalizedContext.cachePercent)
			: undefined;

	const contextWindow = normalizedContext.window ?? 0;
	const contextTokens = normalizedContext.tokens ?? 0;
	const contextPercent = normalizedContext.percent;
	const ctxColor: "success" | "warning" | "error" | "dim" =
		contextPercent === null ? "dim" : contextPercent > 90 ? "error" : contextPercent >= 70 ? "warning" : "success";
	const ctxText =
		contextWindow > 0
			? `ctx ${contextUsage.estimated ? "Est. " : ""}${formatContextPercent(contextPercent)} (${formatContextTokens(contextTokens)}/${formatContextTokens(contextWindow)})`
			: "";

	const dot = theme.fg("dim", " · ");
	const sep = theme.fg("dim", " │ ");
	const highlight = (text: string): string => theme.fg("text", text);
	const greenValue = (value: string | undefined): string =>
		value === undefined ? theme.fg("dim", "--") : theme.fg("success", value);
	const metric = (label: string, value: string | undefined): string =>
		`${theme.fg("dim", label)} ${greenValue(value)}`;
	const ctxPart = ctxText ? theme.fg(ctxColor, ctxText) : "";

	// pi-clean footer omits TTFT; drop order matches .pi footer variants.
	const variants: Array<{
		provider: boolean;
		effort: boolean;
		tps: boolean;
		cache: boolean;
	}> = [
		{ provider: true, effort: true, tps: true, cache: true },
		{ provider: false, effort: true, tps: true, cache: true },
		{ provider: false, effort: true, tps: true, cache: false },
		{ provider: false, effort: true, tps: false, cache: false },
		{ provider: false, effort: false, tps: false, cache: false },
	];
	const renderVariant = (variant: (typeof variants)[number]): { left: string; plainWidth: number } => {
		const headParts = [highlight(model)];
		if (variant.effort && effort) headParts.push(highlight(effort));
		if (variant.provider && provider) headParts.push(theme.fg("dim", provider));
		const metrics: string[] = [];
		if (variant.tps && tpsText !== undefined) metrics.push(metric("tps", tpsText));
		if (variant.cache && cacheText !== undefined) metrics.push(metric("cache", cacheText));
		const metricsStr = metrics.length > 0 ? `  ${metrics.join("  ")}` : "";
		const left = `${headParts.join(dot)}${sep}${metricsStr}${metrics.length > 0 ? sep : ""}`;
		return { left, plainWidth: visibleWidth(left) + visibleWidth(ctxPart) };
	};

	let selected = renderVariant(variants[variants.length - 1]!);
	for (const variant of variants) {
		const rendered = renderVariant(variant);
		if (rendered.plainWidth <= width) {
			selected = rendered;
			break;
		}
	}
	let line2Candidate: string;
	if (selected.plainWidth <= width) {
		const pad = Math.max(0, width - selected.plainWidth);
		line2Candidate = `${selected.left}${" ".repeat(pad)}${ctxPart}`;
	} else {
		// Narrowest variant still does not fit: truncate it like .pi footer-metrics.
		line2Candidate = truncateToWidth(`${selected.left}${ctxPart}`, width, theme.fg("dim", "…"));
	}
	const line2 = truncateToWidth(line2Candidate, width, theme.fg("dim", "…"));
	return [line1Styled, line2];
}
