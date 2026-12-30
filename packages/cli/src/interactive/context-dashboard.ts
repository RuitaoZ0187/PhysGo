/** Shared usage sidebar, adapted from the in-tree Context usage legend.
 * Only the measured counts are cached here, never transcripts or prompt text. */
import { scopedTheme, type Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
	AUTO_COMPACT_BUFFER_CATEGORY_ID,
	type ContextViewConfig,
	DEFAULT_ICON_STYLE,
	FREE_SPACE_CATEGORY_ID,
} from "@physgo/ui/context-config";
import { mapGeometry, paintContextCategory, renderContextMap } from "./context-map.ts";
import { type ContextUsageCategory, type ContextUsageDisplay, createContextSettingsReader } from "./context-usage.ts";

/** Compact token count: 951, 3.7k, 43.8k, 1M. */
export function formatTokens(tokens: number): string {
	if (tokens < 1_000) return `${tokens}`;
	if (tokens < 1_000_000) return `${trimTrailingZero((tokens / 1_000).toFixed(1))}k`;

	return `${trimTrailingZero((tokens / 1_000_000).toFixed(1))}M`;
}

/** Percentage with one decimal below 10%: 0.4%, 4.2%, 96%. */
export function formatPercent(ratio: number): string {
	const percent = ratio * 100;
	if (percent >= 10) return `${Math.round(percent)}%`;

	return `${trimTrailingZero(percent.toFixed(1))}%`;
}

/** Drop a redundant ".0" fraction from a fixed-point rendering. */
function trimTrailingZero(value: string): string {
	return value.endsWith(".0") ? value.slice(0, -2) : value;
}

interface Entry {
	category: ContextUsageCategory;
	rootId: string;
	depth: number;
	kind?: "free" | "buffer" | "overflow";
}

function legendRows(data: ContextUsageDisplay, estimate: number) {
	const rows: Entry[] = [];
	for (const category of data.categories ?? []) {
		rows.push({ category, rootId: category.id, depth: 0 });
		if (category.id === "tool-output")
			for (const child of category.children ?? []) rows.push({ category: child, rootId: category.id, depth: 1 });
	}
	const add = (kind: Entry["kind"], id: string, label: string, tokens: number) =>
		rows.push({ kind, category: { id, label, tokens }, depth: 0, rootId: id });
	if (data.childSource !== "history" && data.window > 0) {
		const unused = Math.max(0, data.window - estimate);
		const buffer = Math.min(unused, data.reserveTokens ?? 0);
		const showBuffer = buffer > 0 && data.capacity?.autoEnabled !== false;
		if (showBuffer) add("buffer", AUTO_COMPACT_BUFFER_CATEGORY_ID, "Auto-Compact Buffer", buffer);
		add("free", FREE_SPACE_CATEGORY_ID, "Free Space", unused - (showBuffer ? buffer : 0));
		if (estimate > data.window) add("overflow", "overflow", "Overflow", estimate - data.window);
	}
	return rows;
}

export const DETAILS = "context-details";

export function contextDiagnostics(data: ContextUsageDisplay) {
	const lines: string[] = [];
	if (data.childSource === "history") return ["Saved messages only"];
	if (data.childSource)
		lines.push(data.childSource === "entries" ? "Reconstructed from saved entries" : "Worker snapshot");
	if (data.modelLabel) lines.push(data.modelLabel);
	if (data.cachePercent != null) lines.push(`Cache read ${data.cachePercent.toFixed(1)}%`);
	if (data.compactions !== undefined) lines.push(`Compactions ${data.compactions}`);
	if (data.captureInfo) {
		const ageSeconds = Math.max(0, Math.round((Date.now() - data.captureInfo.capturedAt) / 1000));
		const model =
			data.captureInfo.provider && data.captureInfo.model
				? `${data.captureInfo.provider}/${data.captureInfo.model}`
				: "model unknown";
		const snapshotState = [
			data.captureInfo.baselineMatchesCurrentLeaf ? "current leaf" : "historical for last request",
			...(data.captureInfo.matchesCurrentEnvironment === false ? ["environment changed since snapshot"] : []),
			...(data.captureInfo.modelChangedSinceCapture ? ["model changed since snapshot"] : []),
			"shown apart from current estimate",
		].join(" · ");
		lines.push(
			`Request snapshot #${data.captureInfo.id} · ${ageSeconds}s ago · ${model} · ${data.captureInfo.guard} · ${snapshotState}`,
		);
	} else if (data.capacity) {
		lines.push("Request snapshot: none live · current estimate only");
	}
	if (data.usageBreakdown) {
		const u = data.usageBreakdown;
		lines.push(
			`Usage source: ${data.usageSource ?? "unknown"}${data.reportedStale ? " (stale reported usage ignored after model switch)" : ""} · input ${u.input === null ? "unknown" : formatTokens(Math.round(u.input))} · cacheRead ${u.cacheRead === null ? "unknown" : formatTokens(Math.round(u.cacheRead))} · cacheWrite ${u.cacheWrite === null ? "unknown" : formatTokens(Math.round(u.cacheWrite))}`,
		);
	}
	if (data.capacityError) {
		lines.push(`Capacity: unavailable (${data.capacityError})`);
	}
	if (data.capacity) {
		const c = data.capacity;
		const distance =
			c.distanceToPressureTokens == null
				? "?"
				: c.distanceToPressureTokens < 0
					? `over P ${formatTokens(Math.round(-c.distanceToPressureTokens))}`
					: `to P ${formatTokens(Math.round(c.distanceToPressureTokens))}`;
		const body = c.bodyTokens == null ? "unknown" : formatTokens(Math.round(c.bodyTokens));
		lines.push(
			`Capacity: U ${formatTokens(Math.round(c.usableTokens))} = ${formatTokens(Math.round(c.window ?? data.window))} - reserve ${formatTokens(Math.round(c.reserveTokens))} · text ${body} / B ${formatTokens(Math.round(c.bodyThresholdTokens))} · ${Math.round(c.toolReliefFraction * 100)}% R ${formatTokens(Math.round(c.toolReliefThresholdTokens))} · P(${Math.round(c.pressureFraction * 100)}%) ${formatTokens(Math.round(c.pressureThresholdTokens))} · ${distance}`,
		);
		const notes = c.notes;
		const warningCount = notes.warnings?.length ?? notes.warningCount ?? 0;
		const last = notes.latestCommitted;
		lines.push(
			`Compaction: ${c.engine} · mode ${c.compactionMode} · auto ${c.autoEnabled ? "on" : "off"} · notes committed ${notes.committed}/prepared ${notes.prepared}/stale ${notes.stale}${notes.corrupt ? "/corrupt (range needs recheck)" : ""}${warningCount > 0 ? ` · warnings ${warningCount}` : ""} · last ${last?.checkpointId ?? last?.id ?? "none"}`,
		);
	}
	return lines;
}

export function contextSummary(data: ContextUsageDisplay, estimate: number) {
	if (data.childSource === "history") return "Saved messages only";
	const used = data.tokens ?? estimate;
	if (data.tokens == null && !estimate) return "Usage unavailable";
	const ratio = data.window > 0 ? ` / ${formatTokens(data.window)} (${formatPercent(used / data.window)})` : "";
	return `Next · Est. ${formatTokens(used)}${ratio}`;
}

export function contextWarnings(data: ContextUsageDisplay) {
	const warnings: string[] = [];
	if (data.childSource === "history") return warnings;
	if (data.reportedStale || data.captureInfo?.modelChangedSinceCapture) warnings.push("Model changed · Usage reset");
	if (data.capacityError) warnings.push(`Capacity unavailable (${data.capacityError})`);
	const c = data.capacity;
	if (c) {
		if (c.notes.corrupt || (c.notes.warnings?.length ?? c.notes.warningCount ?? 0) > 0)
			warnings.push("Check checkpoint notes");
		if (c.usedTokens != null && c.usedTokens >= c.pressureThresholdTokens)
			warnings.push(c.autoEnabled ? "Compaction threshold reached" : "High usage · Auto compact off");
		else if (c.usedTokens != null && c.usedTokens >= c.toolReliefThresholdTokens)
			warnings.push("Approaching compaction threshold");
		else if (c.bodyTokens != null && c.bodyTokens >= c.bodyThresholdTokens) warnings.push("Text threshold reached");
	}
	return warnings;
}

function build(
	data: ContextUsageDisplay,
	width: number,
	base: Theme,
	config: ContextViewConfig,
	prior?: ReturnType<typeof renderContextMap>,
) {
	const theme = typeof base.bold === "function" ? scopedTheme(base, "context.sidebar") : base;
	const entries = data.categories ?? [];
	const estimate = data.estimatedTokens ?? entries.reduce((n, c) => n + c.tokens, 0);
	const legend = legendRows(data, estimate);
	const categories = legend.filter((e) => !e.kind).map((e) => e.category);
	const heading = (label: string) =>
		` ${theme.fg(label === "Context Usage" ? "text" : "mdHeading", theme.bold?.(label) ?? label)}`;
	const lines: string[] = [];
	const rows = new Map<number, string>();
	const focus = new Map<number, string>();
	const push = (line: string, id?: string, selected?: string) => {
		if (id) {
			rows.set(lines.length, id);
			if (selected) focus.set(lines.length, truncateToWidth(selected, width, ""));
		}
		lines.push(truncateToWidth(line, width, ""));
	};
	function paragraph(text: string, prefix = " ") {
		const size = visibleWidth(prefix);
		let first = true;
		for (const line of wrapTextWithAnsi(text, Math.max(1, width - size))) {
			push((first ? prefix : " ".repeat(size)) + line);
			first = false;
		}
	}
	push(heading("Context Usage"));
	const history = data.childSource === "history";
	if (data.modelLabel) paragraph(theme.fg("muted", data.modelLabel));
	const warnings = contextWarnings(data);
	const summary = contextSummary(data, estimate);
	paragraph(theme.fg(warnings.length ? "warning" : "text", summary), visibleWidth(summary) === width ? "" : " ");
	if (!history) {
		if (data.lastInput)
			paragraph(
				theme.fg(
					"dim",
					`Last · ${formatTokens(data.lastInput.tokens)} input${data.lastInput.model ? ` · ${data.lastInput.model}` : ""}`,
				),
			);
		for (const warning of warnings) paragraph(theme.fg("warning", warning));
		push(theme.fg("dim", " D Details"), DETAILS);
	}
	const geometry = mapGeometry(width, config);
	const map = history
		? undefined
		: prior && prior.columns === geometry.columns && prior.spaced === geometry.spaced
			? prior
			: renderContextMap(
					{
						computedAt: new Date(0),
						categories: entries,
						estimatedTokens: estimate,
						reported:
							data.window > 0 ? { contextWindow: data.window, tokens: data.tokens ?? undefined } : undefined,
						autoCompactReserveTokens: data.reserveTokens,
					},
					width,
					theme,
					config,
				);
	if (map) {
		push("");
		// Geometry already reserves the margin and bounds every map row.
		for (const line of map.lines) lines.push(` ${line}`);
	}
	push("");
	push(heading("Categories"));
	if (!legend.length) push(theme.fg("dim", "  No context data yet."));
	const values = legend.map(({ category: { tokens, itemCount } }) =>
		history ? `${itemCount ?? 0} saved` : formatTokens(tokens),
	);
	const percents = legend.map(({ category: { tokens } }) =>
		data.window > 0 ? formatPercent(tokens / data.window) : "",
	);
	const tokenWidth = Math.max(1, ...values.map((t) => t.length));
	const percentWidth = Math.max(0, ...percents.map((t) => t.length));
	const leftWidth = Math.max(1, ...legend.map((e) => e.depth * 2 + 2 + visibleWidth(e.category.label)));
	const gap = width - 2 - leftWidth - tokenWidth - (percentWidth ? 2 + percentWidth : 0);
	const leader = gap < 3 ? " ".repeat(Math.max(0, gap)) : ` ${theme.fg("dim", ".".repeat(gap - 2))} `;
	const icons = DEFAULT_ICON_STYLE;
	for (const [i, { category, depth, rootId, kind }] of legend.entries()) {
		const id = kind ? undefined : category.id;
		const glyph = depth
			? "•"
			: kind === "free"
				? icons.free
				: kind === "buffer"
					? icons.buffer
					: rootId === "compacted-data"
						? icons.compacted
						: icons.full;
		const marker =
			kind === "overflow"
				? theme.bg("toolErrorBg", theme.fg("text", glyph))
				: paintContextCategory(theme, config, rootId, glyph, "context.legend");
		const labelColor: ThemeColor = kind === "overflow" ? "error" : depth ? "muted" : "text";
		const indent = "  ".repeat(depth);
		const prefix = `${indent + marker} `;
		const token = values[i],
			percent = percents[i];
		const cursor = theme.fg("accent", "→ ");
		const render = (active: boolean, part: string) =>
			(active ? cursor : "  ") + prefix + theme.fg(active ? "accent" : labelColor, part);
		const value = (active: boolean) =>
			theme.fg(active ? "accent" : depth ? "dim" : "muted", token) +
			(percentWidth
				? (gap < 2 ? theme.fg("dim", " · ") : " ".repeat(2 + percentWidth - percent.length)) +
					theme.fg(active ? "accent" : "dim", percent)
				: "");
		if (gap >= 2) {
			const padding =
				" ".repeat(Math.max(0, leftWidth - visibleWidth(prefix) - visibleWidth(category.label))) +
				leader +
				" ".repeat(tokenWidth - token.length);
			push(
				render(false, category.label) + padding + value(false),
				id,
				render(true, category.label) + padding + value(true),
			);
			continue;
		}
		const padding = " ".repeat(4 + depth * 2);
		const parts = wrapTextWithAnsi(category.label, Math.max(1, width - padding.length));
		for (const [index, part] of parts.entries()) {
			if (!index) push(render(false, part), id, render(true, part));
			else push(padding + theme.fg(labelColor, part), id, padding + theme.fg("accent", part));
		}
		push(padding + value(false), id, padding + value(true));
	}
	if (map) {
		push("");
		push(heading("Map:"));
		const key = (glyph: string, label: string) =>
			paragraph(theme.fg("muted", label), `  ${glyph}${theme.fg("dim", " - ")}`);
		key(theme.fg("text", icons.full), "Single category");
		key(theme.fg("text", icons.partial), "Shared, largest shown");
		key(
			paintContextCategory(theme, config, FREE_SPACE_CATEGORY_ID, icons.free, "context.mapKey"),
			`Block ${formatTokens(Math.round(map.blockTokens))} (${formatPercent(1 / map.cellCount)})`,
		);
	}
	if (categories.length) paragraph(theme.fg("dim", "↑↓ Select · Enter Open"));
	return {
		map,
		select(id?: string) {
			const selectedId = categories.some((c) => c.id === id) ? id : categories[0]?.id;
			const selected = lines.slice();
			for (const [index, category] of rows)
				if (category === selectedId) selected[index] = focus.get(index) ?? lines[index];
			return { lines: selected, rows, categories, selectedId };
		},
	};
}

export function createContextDashboard(agentDir?: string) {
	const settings = createContextSettingsReader(agentDir);
	let last:
		| {
				data: ContextUsageDisplay;
				width: number;
				theme: Theme;
				config: ContextViewConfig;
				layout: ReturnType<typeof build>;
		  }
		| undefined;
	return (data: ContextUsageDisplay, width: number, theme: Theme, selectedId?: string, _height?: number) => {
		const config = settings();
		const same = last && last.data === data && last.theme === theme && last.config === config;
		if (!last || !same || last.width !== width) {
			const layout = build(data, Math.max(1, width), theme, config, same ? last?.layout.map : undefined);
			last = { data, width, theme, config, layout };
		}
		return last.layout.select(selectedId);
	};
}
