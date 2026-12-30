/**
 * Pure honest-data formatting helpers shared by footer/activity/transcript.
 * Never fabricates values: undefined/null return undefined (callers omit).
 */

export function formatDurationMs(ms: number | null | undefined): string | undefined {
	if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return undefined;
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const seconds = ms / 1000;
	if (seconds < 10) return `${seconds.toFixed(1)}s`;
	if (seconds < 60) return `${Math.round(seconds)}s`;
	const minutes = Math.floor(seconds / 60);
	const rem = Math.floor(seconds % 60);
	return `${minutes}m${rem.toString().padStart(2, "0")}s`;
}

export function formatElapsed(now: number, startedAt: number | undefined): string | undefined {
	if (typeof startedAt !== "number" || !Number.isFinite(startedAt)) return undefined;
	return formatDurationMs(Math.max(0, now - startedAt));
}

export function formatCompactNumber(n: number | null | undefined): string | undefined {
	if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return undefined;
	if (n < 1000) return String(Math.round(n));
	if (n < 1_000_000) {
		const v = n / 1000;
		return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, "")}k`;
	}
	const v = n / 1_000_000;
	return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, "")}m`;
}

export function formatCostUsd(cost: number | null | undefined): string | undefined {
	if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) return undefined;
	if (cost === 0) return "$0";
	if (cost >= 1) return `$${cost.toFixed(2)}`;
	if (cost >= 0.01) return `$${cost.toFixed(3).replace(/0$/, "")}`;
	return `$${cost.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}`;
}
