/**
 * Single source of truth for PhysGo context/cache summary formatting.
 *
 * Detailed context views stay in context-view's Usage dashboard; every compact
 * summary (main footer, subagent cards, Discuss footer, detail header,
 * list_agents output) uses these helpers so values and rounding agree.
 */

export interface ContextUsageLike {
	tokens?: unknown;
	window?: unknown;
	contextWindow?: unknown;
	percent?: unknown;
	usablePercent?: unknown;
	cacheHitRate?: unknown;
	warn?: unknown;
	unknown?: unknown;
}

export interface NormalizedContextUsage {
	tokens: number | null;
	window: number | null;
	/** Window share in percent: tokens / window * 100. Never usablePercent. */
	percent: number | null;
	/** Cache hit percentage, or null when no cache read/write data was observed. */
	cachePercent: number | null;
	warn: boolean;
	unknown: boolean;
}

export interface NormalizeContextOptions {
	tokens?: number | null;
	window?: number | null;
	warnPercent?: number;
	warnTokens?: number | null;
	warnBasis?: "usable" | "window";
	reserveTokens?: number;
}

function finiteNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Normalize any context usage record (Pi getContextUsage, child runtime,
 * persisted catalog, list_agents payload) into one view model.
 */
export function normalizeContextUsage(
	raw: ContextUsageLike | null | undefined,
	options: NormalizeContextOptions = {},
): NormalizedContextUsage {
	const source = raw ?? {};
	const tokens = finiteNumber(source.tokens) ?? finiteNumber(options.tokens) ?? null;
	const window =
		finiteNumber(source.window) ?? finiteNumber(source.contextWindow) ?? finiteNumber(options.window) ?? null;
	// Window share is always authoritative from tokens/window; external percent
	// may be stale or based on usable window (legacy records).
	let percent = tokens !== null && window !== null && window > 0 ? (tokens / window) * 100 : null;
	if (percent === null) percent = finiteNumber(source.percent);
	const cachePercent = finiteNumber(source.cacheHitRate);
	const hasWarnConfig =
		options.warnPercent !== undefined ||
		options.warnTokens !== undefined ||
		options.warnBasis !== undefined ||
		options.reserveTokens !== undefined;
	let warn: boolean;
	if (hasWarnConfig) {
		const warnPercent = finiteNumber(options.warnPercent) ?? 65;
		const warnTokens = finiteNumber(options.warnTokens);
		const basis = options.warnBasis ?? "window";
		const reserve = finiteNumber(options.reserveTokens) ?? 16384;
		let warnPercentValue = percent;
		if (basis === "usable" && window !== null && window > 0) {
			const usable = Math.max(1, window - reserve);
			warnPercentValue = tokens !== null ? (tokens / usable) * 100 : percent;
		}
		warn =
			(warnPercentValue !== null && warnPercentValue >= warnPercent) ||
			(warnTokens !== null && tokens !== null && tokens >= warnTokens);
	} else {
		warn = source.warn === true || (percent !== null && percent >= 65);
	}
	return {
		tokens,
		window,
		percent,
		cachePercent,
		warn,
		unknown: source.unknown === true,
	};
}

/** Compact percentages matching the main footer: 0%, 0.4%, 19%, 98%. */
export function formatRatioPercent(percent: number | null | undefined): string {
	const value = finiteNumber(percent);
	if (value === null) return "?";
	const safe = Math.max(0, Math.min(100, value));
	if (safe >= 10) return `${Math.round(safe)}%`;
	const fixed = safe.toFixed(1);
	return `${fixed.endsWith(".0") ? fixed.slice(0, -2) : fixed}%`;
}

/** Same percentage rules as cache; kept as a named export for call sites/tests. */
export function formatContextPercent(percent: number | null | undefined): string {
	return formatRatioPercent(percent);
}

export function formatCachePercent(cachePercent: number | null | undefined): string {
	return formatRatioPercent(cachePercent);
}

export function formatCacheContext(
	cachePercent: number | null | undefined,
	contextPercent: number | null | undefined,
	separator = "  ",
): string {
	return `cache ${formatCachePercent(cachePercent)}${separator}ctx ${formatContextPercent(contextPercent)}`;
}

/** Token counts matching the footer example: 190k / 1m / 1.2m. */
export function formatCompactTokens(tokens: number): string {
	if (!Number.isFinite(tokens) || tokens <= 0) return "0";
	if (tokens < 1000) return Math.round(tokens).toString();
	if (tokens < 1_000_000) {
		const k = tokens / 1000;
		return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, "")}k`;
	}
	const m = tokens / 1_000_000;
	return `${m >= 100 ? Math.round(m) : m.toFixed(1).replace(/\.0$/, "")}m`;
}

/** Kept for callers that want the old token/window diagnostic string. */
export function formatTokenCount(tokens: number): string {
	return formatCompactTokens(tokens);
}

/** `ctx 19% (190k/1m)` style summary used where a full inline indicator fits. */
export function formatContextUsage(
	percent: number | null | undefined,
	tokens?: number | null,
	contextWindow?: number | null,
): string {
	const pct = formatContextPercent(percent);
	const hasTokens = typeof tokens === "number" && Number.isFinite(tokens);
	const hasWindow = typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0;
	if (hasTokens && hasWindow) {
		return `ctx ${pct} (${formatCompactTokens(tokens)}/${formatCompactTokens(contextWindow)})`;
	}
	if (hasWindow) {
		return `ctx ${pct} (?/${formatCompactTokens(contextWindow)})`;
	}
	return `ctx ${pct}`;
}

/** Build the canonical one-line context summary for a usage record. */
export function formatContextIndicator(
	raw: ContextUsageLike | null | undefined,
	options: NormalizeContextOptions = {},
): string {
	const usage = normalizeContextUsage(raw, options);
	return formatContextUsage(usage.percent, usage.tokens, usage.window);
}
