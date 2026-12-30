import { buildContextAdvisory } from "./advisory.ts";
import { type BuildContextViewsInput, buildContextViews } from "./context-views.ts";

interface CompactionDiagnosticsInput {
	readonly auto: boolean;
	readonly manager: BuildContextViewsInput["sessionManager"];
	readonly usage?: unknown;
	readonly contextWindow?: number;
	readonly reserveTokens?: number;
	readonly pressureFraction?: number;
	readonly toolReliefFraction?: number;
	readonly keepRecentTokens?: number;
	readonly generation: number;
}

const numberFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const format = (value: unknown) =>
	typeof value === "number" && Number.isFinite(value) ? numberFormat.format(value) : "?";

const thresholdReasons: Readonly<Record<string, string>> = {
	context_window_invalid: "model context window unavailable",
	reserve_tokens_invalid: "Pi reserve unavailable",
	usable_nonpositive: "reserve consumes the context window",
};

const usageReasons: Readonly<Record<string, string>> = {
	api_unavailable: "kernel estimate unavailable",
	tokens_null: "awaiting a post-compaction model response",
	context_window_unknown: "model context window unavailable",
	tokens_invalid: "kernel estimate unavailable",
	stale_generation: "stale estimate ignored",
};

const warningDetails: Readonly<Record<string, string>> = {
	"body-warning": "Body tokens reached B. Removing tool results leaves the body unchanged.",
	"total-pressure": "The context estimate reached P.",
	"tool-heavy-small-cut-first":
		"Tool data reached the advisory share threshold. /compaction card preview can estimate savings.",
	"save-work-new-session": "Starting a new session after saving work is an option at the current estimated headroom.",
	"save-work-budget-warning": "The remaining headroom is below the reference budget for a full save-work turn.",
	"provider-total-unknown-used-active-projection-estimate":
		"Using the fresh active projection estimate while Pi usage is unavailable.",
	"provider-total-unknown": "Pi usage and an eligible estimate are unavailable.",
};

export function formatCompactionDiagnostics(input: CompactionDiagnosticsInput): string {
	const capturedAt = Date.now();
	const views = buildContextViews({
		sessionManager: input.manager,
		usage: input.usage,
		generation: input.generation,
		capturedAt,
	});
	const window = views.providerUsage.contextWindow ?? input.contextWindow;
	const advisory = buildContextAdvisory({
		...views,
		contextWindow: window,
		reserveTokens: input.reserveTokens ?? null,
		options: {
			...(input.pressureFraction === undefined ? {} : { pressureFraction: input.pressureFraction }),
			...(input.toolReliefFraction === undefined ? {} : { toolReliefFraction: input.toolReliefFraction }),
		},
	});
	const provider = views.providerUsage;
	const active = views.activeProjection.tokens;
	const raw = views.rawBranch.tokens;
	const threshold = advisory.thresholds;
	const remaining = advisory.saveWorkHeadroom;
	const details = [...new Set<string>([...advisory.codes, ...advisory.warnings])]
		.map((code) => warningDetails[code])
		.filter((detail) => detail !== undefined);
	return [
		`Pi context usage: ${format(provider.total)}${provider.unknown ? ` (${usageReasons[provider.reason] ?? "unknown"})` : " tokens (kernel estimate)"}`,
		`Active projection (estimated): total=${format(active?.total)} · T_text=${format(active?.tText)} · T_tool=${format(active?.tTool)} · T_fixed=${format(active?.tFixed)}`,
		`Raw branch (evidence only): total=${format(raw?.total)}`,
		`Advisory thresholds: contextWindow=${format(window)} · reserve=${format(input.reserveTokens)} · U=${format(threshold.U)} · B=${format(threshold.B)} · R=${format(threshold.R)} · P=${format(threshold.P)}${threshold.valid ? "" : ` (${thresholdReasons[threshold.reason] ?? "unavailable"})`}`,
		`Working Checkpoint: ${input.auto ? (threshold.valid ? `idle ≥ ${format(threshold.P)} · kernel > ${format(threshold.U)} tokens` : "?") : "automatic triggers disabled"} · keep recent=${format(input.keepRecentTokens)}`,
		`Advisory: status=${advisory.status} · primary=${advisory.primaryCode} · codes=${advisory.codes.join(", ")}`,
		...(advisory.total !== null && advisory.total !== undefined
			? [
					`Advisory total: ${format(advisory.total)} · ${advisory.totalEstimatedFallback ? "active projection fallback" : "Pi context usage"}`,
				]
			: []),
		...(typeof advisory.toolShare === "number"
			? [
					`Tool share: ${format(advisory.toolShare * 100)}% of body and tool tokens · advisory threshold=${format(advisory.rules.toolShareThreshold * 100)}%`,
				]
			: []),
		...(remaining && remaining.remaining !== null
			? [
					`Save-work headroom: ${format(remaining.remaining)} tokens · ${remaining.status} · reference median ${format(remaining.median)} / P90 ${format(remaining.p90)}`,
				]
			: []),
		...details,
	].join("\n");
}
