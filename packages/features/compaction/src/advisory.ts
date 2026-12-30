/**
 * Read-only context advisory (pure module; no model calls, no
 * session/state/UI/file/network side effects, no automatic action).
 *
 * Consumes the three-view output (or equivalent token categories) and
 * computes Codex B6 thresholds from one dynamic formula:
 *   U = contextWindow - reserveTokens        (reserve default 16,384)
 *   B = min(0.5 * U, 250_000)
 *   R = 0.65 * U  (tool-relief review threshold)
 *   P = 0.80 * U  (auto switch/compaction candidate threshold; configurable)
 * Every branch below uses the computed B/P; no branch hardcodes 250k.
 *
 * Total basis:
 *  - Prefer the provider/current-request view's known total (getContextUsage()).
 *    If it is unknown/stale, its value is NOT used.
 *  - Then an explicit input total (totalTokens) if supplied.
 *  - Then a fresh activeProjection estimate candidate, explicitly marked
 *    estimated:true / source / freshness / generation and basis
 *    "active_projection_estimate_fallback".
 *  - Never treat unknown as 0 or reuse stale values. If window is
 *    missing/invalid (or U <= 0), thresholds are not fabricated: status
 *    "unknown", codes include "unknown", thresholds.valid=false.
 *
 * toolShare definition (explicit, tested):
 *   toolShare = T_tool / (T_text + T_tool)   (the variable body+tool context;
 *   fixed system/tools/summaries are excluded because they cannot be small-cut)
 * `toolShareOfTotal = T_tool / total` and `toolShareOfBodyAndTool` (alias of
 * toolShare) are also returned for transparency. Decision rule 3 uses
 * toolShare (>= 0.4 by default, configurable) AND T_text < B.
 *
 * Decisions are advisory codes only (body-warning, total-pressure,
 * tool-heavy-small-cut-first, save-work-new-session, save-work-budget-warning,
 * continue, unknown). Headroom for save-work uses observed real-data anchors
 * (median +31.7k / P90 +67k tokens); if remaining usable space is below P90
 * (tight) or median (insufficient), an unconditional save-work-new-session is
 * suppressed and a budget warning is returned instead ("先减载/先保存").
 */
export const ADVISORY_DEFAULTS = Object.freeze({
	reserveTokens: 16_384,
	bodyFraction: 0.5,
	bodyCap: 250_000,
	pressureFraction: 0.8,
	toolReliefFraction: 0.65,
	toolShareThreshold: 0.4,
	saveWorkMedianTokens: 31_700,
	saveWorkP90Tokens: 67_000,
	saveWorkMaxTokens: 122_000,
});

export const ADVISORY_FORMULA =
	"U = contextWindow - reserveTokens; B = min(0.5*U, 250000); R = 0.65*U; P = 0.80*U (adjustable)";

export const TOOL_SHARE_DEFINITION =
	"T_tool / (T_text + T_tool): share of variable body+tool context (fixed system/tools/summaries excluded)";

const CODE_PRIORITY = [
	"save-work-new-session",
	"save-work-budget-warning",
	"tool-heavy-small-cut-first",
	"body-warning",
	"total-pressure",
	"continue",
	"unknown",
];

const RECOMMENDATION_TEXT: Readonly<Record<string, string>> = Object.freeze({
	"body-warning":
		"正文 T_text 已达到动态阈值 B：正文（含 thinking）不会被工具小切减少；建议先考虑 /phy-save-work 后新会话 /phy-resume-work 继续，或按策略使用通用 checkpoint/手动 /compact。",
	"total-pressure":
		"总上下文已达到动态阈值 P；若工具占比高可先 dry-run 小切工具结果/继续，否则考虑保存、压缩或新会话。",
	"tool-heavy-small-cut-first":
		"工具输出占变量上下文比例 >=40% 且正文未达 B：优先 dry-run 小切旧工具结果/继续，不建议换会话。",
	"save-work-new-session":
		"正文已高且小切后总上下文仍 >P，且 headroom 充足：建议先 /phy-save-work 再新会话 /phy-resume-work 继续。",
	"save-work-budget-warning":
		"正文已高且小切后仍 >P，但剩余空间不足以安全启动全量 save-work（低于 P90/中位预留）：建议先减载/小切或先做增量保存，不要无条件启动全量 save-work。",
	continue: "当前无明显正文/总压力，继续当前会话。",
	unknown: "上下文窗口或关键统计未知（?）：不输出阈值判断，不把 unknown 当作 0，也不复用 stale 值。",
});

type AdvisoryOptionKey = keyof typeof ADVISORY_DEFAULTS;
type ResolvedOptions = Record<AdvisoryOptionKey, number>;
type CategoryKey = "tText" | "tTool" | "tFixed";

interface BaseMeta {
	generation: number | null;
	capturedAt: number | null;
	source: string | null;
	freshness: { snapshot: string; generation: number | null; capturedAt: number | null };
	sources: Record<string, any>;
}

interface AdvisoryFreshness {
	snapshot: string;
	generation: number | null;
	capturedAt: number | null;
}

interface AdvisoryMeta {
	source: string | null;
	estimated: boolean;
	unknown: boolean;
	generation: number | null;
	freshness: any;
	reason?: string;
	basis?: string;
	fallback?: boolean;
	[key: string]: unknown;
}

interface FreshnessResult {
	usable: boolean;
	reason: string | null;
	generation: number | null;
	freshness: any;
}

interface ThresholdOptions {
	bodyFraction?: unknown;
	bodyCap?: unknown;
	pressureFraction?: unknown;
	toolReliefFraction?: unknown;
}

function finiteNonNegative(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function positive(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function optionNumber(options: any, key: AdvisoryOptionKey): number {
	const value = options?.[key];
	const fallback = ADVISORY_DEFAULTS[key];
	if (key === "reserveTokens") return finiteNonNegative(value) ? value : fallback;
	if (key === "saveWorkMedianTokens" || key === "saveWorkP90Tokens" || key === "saveWorkMaxTokens") {
		return finiteNonNegative(value) ? value : fallback;
	}
	if (key === "bodyFraction" || key === "pressureFraction" || key === "toolReliefFraction") {
		return positive(value) && value <= 1 ? value : fallback;
	}
	if (key === "bodyCap") return positive(value) ? value : fallback;
	if (key === "toolShareThreshold") return positive(value) && value <= 1 ? value : fallback;
	return fallback;
}

function resolveOptions(input: any): ResolvedOptions {
	const options = input?.options && typeof input.options === "object" ? input.options : {};
	const resolved = {} as ResolvedOptions;
	for (const key of Object.keys(ADVISORY_DEFAULTS) as AdvisoryOptionKey[]) {
		resolved[key] = optionNumber(options, key);
	}
	if (input && input.reserveTokens !== undefined) resolved.reserveTokens = input.reserveTokens;
	return resolved;
}

function isValidGeneration(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function viewFreshness(view: any, expectedGeneration: number | null): FreshnessResult {
	if (!view || typeof view !== "object") {
		return { usable: false, reason: "unavailable", generation: null, freshness: null };
	}
	const generation = isValidGeneration(view.generation) ? view.generation : null;
	if (expectedGeneration !== null && generation !== null && generation !== expectedGeneration) {
		return { usable: false, reason: "stale_generation", generation, freshness: view.freshness ?? null };
	}
	if (view.freshness && view.freshness.snapshot === "unknown") {
		return {
			usable: false,
			reason: view.reason ?? "freshness_unknown",
			generation,
			freshness: view.freshness,
		};
	}
	if (view.unknown === true) {
		return { usable: false, reason: view.reason ?? "unknown", generation, freshness: view.freshness ?? null };
	}
	return { usable: true, reason: null, generation, freshness: view.freshness ?? null };
}

function metaOf(
	source: string | null | undefined,
	estimated: unknown,
	unknownFlag: unknown,
	generation: unknown,
	freshness: any,
	extra: Record<string, unknown> = {},
): AdvisoryMeta {
	const meta: AdvisoryMeta = {
		source: source ?? null,
		estimated: typeof estimated === "boolean" ? estimated : true,
		unknown: unknownFlag === true,
		generation: isValidGeneration(generation) ? generation : null,
		freshness: freshness ?? {
			snapshot: unknownFlag ? "unknown" : "current_call",
			generation: isValidGeneration(generation) ? generation : null,
			capturedAt: null,
		},
		...extra,
	};
	return meta;
}

function normalizeCategoriesInput(
	value: any,
	fallbackMeta: { generation: number | null; capturedAt: number | null },
): { categories: Record<CategoryKey, number | null>; meta: AdvisoryMeta } | null {
	if (!value || typeof value !== "object") return null;
	const read = (keys: string[]) => {
		for (const key of keys) {
			if (value[key] !== undefined) return value[key];
		}
		return undefined;
	};
	const raw: Record<CategoryKey, unknown> = {
		tText: read(["tText", "T_text", "text"]),
		tTool: read(["tTool", "T_tool", "tool"]),
		tFixed: read(["tFixed", "T_fixed", "fixed"]),
	};
	const out = {} as Record<CategoryKey, number | null>;
	let anyNumeric = false;
	for (const key of ["tText", "tTool", "tFixed"] as const) {
		const item = raw[key];
		if (finiteNonNegative(item)) {
			out[key] = item;
			anyNumeric = true;
		} else {
			out[key] = null;
		}
	}
	if (!anyNumeric) return null;
	const generation = isValidGeneration(value.generation) ? value.generation : fallbackMeta.generation;
	const freshness = value.freshness ?? {
		snapshot: "current_call",
		generation: isValidGeneration(generation) ? generation : null,
		capturedAt: fallbackMeta.capturedAt,
	};
	return {
		categories: out,
		meta: metaOf(
			value.source ?? "input.tokenCategories",
			value.estimated !== false,
			value.unknown === true,
			generation,
			freshness,
		),
	};
}

function unavailableOutput(
	base: BaseMeta,
	reason: string,
	options: ResolvedOptions,
	thresholds: any,
	extras: Record<string, unknown> = {},
) {
	const codes = ["unknown"];
	const metrics = {
		T_text: null,
		T_tool: null,
		T_fixed: null,
		total: null,
		displayTotal: "?",
		bodyRatio: null,
		textUsable: null,
		totalRatio: null,
		toolShare: null,
		toolShareDefinition: TOOL_SHARE_DEFINITION,
		toolShareOfTotal: null,
		toolShareOfBodyAndTool: null,
		remainingTokens: null,
		bodyWarning: false,
		totalPressure: false,
		toolHeavy: false,
		postSmallCutTotal: null,
		postSmallCutTotalBasis: null,
		stillAbovePressureAfterSmallCut: null,
		saveWorkHeadroom: {
			remaining: null,
			median: options.saveWorkMedianTokens,
			p90: options.saveWorkP90Tokens,
			max: options.saveWorkMaxTokens,
			status: "unknown",
			canStartFullSaveWork: false,
			warning: null,
		},
		saveWorkQualified: false,
		budgetWarning: false,
		totalEstimatedFallback: false,
		providerTotalUnknown: false,
		totalBasis: "unknown",
		totalSource: null,
		totalEstimated: true,
	};
	return {
		status: "unknown",
		available: false,
		unknown: true,
		estimated: true,
		reason,
		codes,
		primaryCode: "unknown",
		candidate: false,
		generation: base.generation,
		capturedAt: base.capturedAt,
		source: base.source,
		freshness: base.freshness,
		thresholds,
		...metrics,
		unknownAspects: ["window"],
		sources: base.sources,
		warnings: [reason],
		recommendations: [{ code: "unknown", severity: "warning", message: RECOMMENDATION_TEXT.unknown }],
		rules: {
			formula: ADVISORY_FORMULA,
			toolShareDefinition: TOOL_SHARE_DEFINITION,
			headroomAnchors: {
				median: options.saveWorkMedianTokens,
				p90: options.saveWorkP90Tokens,
				max: options.saveWorkMaxTokens,
			},
			noAutomaticAction: true,
		},
		notes: [
			"Advisory only; no automatic save-work/compact/checkpoint/tool execution.",
			"Unknown or stale inputs are never treated as 0 or reused; no thresholds are fabricated when window is invalid.",
		],
		...extras,
	};
}

export function buildContextAdvisory(input: any = {}) {
	const options = resolveOptions(input);
	const views = input?.views && typeof input.views === "object" ? input.views : {};
	const rawBranch = input?.rawBranch ?? views.rawBranch ?? null;
	const activeProjection = input?.activeProjection ?? views.activeProjection ?? null;
	const providerUsage = input?.providerUsage ?? views.providerUsage ?? null;

	const inputGeneration = isValidGeneration(input?.generation) ? input.generation : null;
	const generation =
		inputGeneration ??
		(isValidGeneration(providerUsage?.generation)
			? providerUsage.generation
			: isValidGeneration(activeProjection?.generation)
				? activeProjection.generation
				: null);
	const capturedAt = finiteNonNegative(input?.capturedAt)
		? input.capturedAt
		: finiteNonNegative(providerUsage?.capturedAt)
			? providerUsage.capturedAt
			: finiteNonNegative(activeProjection?.capturedAt)
				? activeProjection.capturedAt
				: null;

	const providerStatus = viewFreshness(providerUsage, generation);
	const activeStatus = viewFreshness(activeProjection, generation);

	const sources = {
		rawBranch: {
			present: Boolean(rawBranch),
			used: false,
			source: rawBranch?.source ?? null,
			note: "raw branch evidence view is not used for request-context thresholds.",
		},
		activeProjection: {
			present: Boolean(activeProjection),
			usable: activeStatus.usable,
			reason: activeStatus.reason,
			source: activeProjection?.source ?? null,
			generation: activeStatus.generation,
			freshness: activeStatus.freshness,
			unknown: activeProjection?.unknown === true,
		},
		providerUsage: {
			present: Boolean(providerUsage),
			usable: providerStatus.usable,
			reason: providerStatus.reason,
			source: providerUsage?.source ?? null,
			generation: providerStatus.generation,
			freshness: providerStatus.freshness,
			unknown: providerUsage?.unknown === true,
			displayTotal:
				providerStatus.usable && finiteNonNegative(providerUsage?.total) ? String(providerUsage.total) : "?",
		},
	};

	// Window / threshold validation (before any ratio/decision).
	let contextWindowRaw = input?.contextWindow;
	if (
		contextWindowRaw === undefined &&
		finiteNonNegative(providerUsage?.contextWindow) &&
		providerUsage.contextWindow > 0
	) {
		contextWindowRaw = providerUsage.contextWindow;
	}
	const windowValid = positive(contextWindowRaw);
	const reserveValid = finiteNonNegative(options.reserveTokens);
	let thresholds: any;
	if (!windowValid || !reserveValid) {
		const reason = !windowValid ? "context_window_invalid" : "reserve_tokens_invalid";
		thresholds = {
			valid: false,
			reason,
			contextWindow: windowValid ? contextWindowRaw : null,
			reserveTokens: reserveValid ? options.reserveTokens : null,
			U: null,
			B: null,
			R: null,
			P: null,
			usable: null,
			bodyFraction: options.bodyFraction,
			bodyCap: options.bodyCap,
			toolReliefFraction: options.toolReliefFraction,
			pressureFraction: options.pressureFraction,
			formula: ADVISORY_FORMULA,
		};
		const base: BaseMeta = {
			generation,
			capturedAt,
			source: providerStatus.usable
				? (providerUsage?.source ?? null)
				: activeStatus.usable
					? (activeProjection?.source ?? null)
					: null,
			freshness: { snapshot: "unknown", generation, capturedAt },
			sources,
		};
		return unavailableOutput(base, reason, options, thresholds);
	}
	const U = contextWindowRaw - options.reserveTokens;
	if (!Number.isFinite(U) || U <= 0) {
		thresholds = {
			valid: false,
			reason: "usable_nonpositive",
			contextWindow: contextWindowRaw,
			reserveTokens: options.reserveTokens,
			U: null,
			B: null,
			R: null,
			P: null,
			usable: null,
			bodyFraction: options.bodyFraction,
			bodyCap: options.bodyCap,
			toolReliefFraction: options.toolReliefFraction,
			pressureFraction: options.pressureFraction,
			formula: ADVISORY_FORMULA,
		};
		const base: BaseMeta = {
			generation,
			capturedAt,
			source: providerStatus.usable
				? (providerUsage?.source ?? null)
				: activeStatus.usable
					? (activeProjection?.source ?? null)
					: null,
			freshness: { snapshot: "unknown", generation, capturedAt },
			sources,
		};
		return unavailableOutput(base, "usable_nonpositive", options, thresholds);
	}
	const B = Math.min(options.bodyFraction * U, options.bodyCap);
	const R = options.toolReliefFraction * U;
	const P = options.pressureFraction * U;
	thresholds = {
		valid: true,
		contextWindow: contextWindowRaw,
		reserveTokens: options.reserveTokens,
		U,
		usable: U,
		B,
		R,
		P,
		bodyFraction: options.bodyFraction,
		bodyCap: options.bodyCap,
		toolReliefFraction: options.toolReliefFraction,
		pressureFraction: options.pressureFraction,
		formula: ADVISORY_FORMULA,
	};

	// Categories from explicit input or active projection.
	let categories: Record<CategoryKey, number | null> | null = null;
	let categoriesMeta: AdvisoryMeta;
	const explicitCategories = normalizeCategoriesInput(
		input?.tokenCategories ?? input?.tokens ?? input?.classification ?? null,
		{ generation, capturedAt },
	);
	if (explicitCategories) {
		categories = explicitCategories.categories;
		categoriesMeta = explicitCategories.meta;
	} else if (
		activeStatus.usable &&
		activeProjection?.tokens &&
		finiteNonNegative(activeProjection.tokens.tText) &&
		finiteNonNegative(activeProjection.tokens.tTool) &&
		finiteNonNegative(activeProjection.tokens.tFixed)
	) {
		categories = {
			tText: activeProjection.tokens.tText,
			tTool: activeProjection.tokens.tTool,
			tFixed: activeProjection.tokens.tFixed,
		};
		categoriesMeta = metaOf(
			activeProjection.source ?? "pi.sessionManager.buildSessionProjection",
			activeProjection.estimated !== false,
			false,
			activeStatus.generation ?? generation,
			activeStatus.freshness,
		);
	} else {
		categories = null;
		const reason = !activeProjection
			? "active_projection_unavailable"
			: (activeStatus.reason ?? "active_projection_unknown");
		categoriesMeta = metaOf(activeProjection?.source ?? null, true, true, generation, null, { reason });
	}

	// Total basis: provider known > explicit totalTokens > active projection estimate.
	let total: number | null = null;
	let totalMeta: AdvisoryMeta;
	let providerTotalUnknown = false;
	let activeFallbackUsed = false;
	const providerTotalKnown = providerStatus.usable && finiteNonNegative(providerUsage?.total);
	if (providerTotalKnown) {
		total = providerUsage.total;
		totalMeta = metaOf(
			providerUsage.source ?? "pi.getContextUsage",
			providerUsage.estimated !== false,
			false,
			providerStatus.generation ?? generation,
			providerStatus.freshness,
			{ basis: "provider_known_total" },
		);
	} else {
		providerTotalUnknown = true;
		if (input?.totalUnknown !== true && finiteNonNegative(input?.totalTokens)) {
			total = input.totalTokens;
			totalMeta = metaOf(
				"input.totalTokens",
				input?.estimated !== false,
				false,
				generation,
				{
					snapshot: "current_call",
					generation,
					capturedAt,
				},
				{ basis: "input_total" },
			);
		} else if (activeStatus.usable && activeProjection?.tokens && finiteNonNegative(activeProjection.tokens.total)) {
			total = activeProjection.tokens.total;
			activeFallbackUsed = true;
			totalMeta = metaOf(
				activeProjection.source ?? "pi.sessionManager.buildSessionProjection",
				activeProjection.estimated !== false,
				false,
				activeStatus.generation ?? generation,
				activeStatus.freshness,
				{ basis: "active_projection_estimate_fallback", fallback: true },
			);
		} else {
			totalMeta = metaOf(
				null,
				true,
				true,
				generation,
				{
					snapshot: "unknown",
					generation,
					capturedAt,
				},
				{
					basis: "unknown",
					reason: providerStatus.reason ?? activeStatus.reason ?? "no_fresh_total",
				},
			);
		}
	}

	const T_text = categories ? categories.tText : null;
	const T_tool = categories ? categories.tTool : null;
	const T_fixed = categories ? categories.tFixed : null;
	const bodyRatio = T_text !== null && U > 0 ? T_text / U : null;
	const textUsable = bodyRatio;
	const totalRatio = total !== null && U > 0 ? total / U : null;
	const variableDenom = T_text !== null && T_tool !== null ? T_text + T_tool : null;
	const toolShare = variableDenom !== null && variableDenom > 0 && T_tool !== null ? T_tool / variableDenom : null;
	const toolShareOfTotal = total !== null && total > 0 && T_tool !== null ? T_tool / total : null;
	const remainingTokens: number | null = total !== null ? U - total : null;

	// Headroom for save-work (observed median +31.7k / P90 +67k).
	let headroomStatus: string;
	let headroomWarning: string | null = null;
	if (remainingTokens === null) {
		headroomStatus = "unknown";
	} else if (remainingTokens < 0) {
		headroomStatus = "exhausted";
		headroomWarning = `剩余可用空间为 ${remainingTokens} tokens（已超出 usable）；先减载/保存，不能无条件启动全量 save-work。`;
	} else if (remainingTokens < options.saveWorkMedianTokens) {
		headroomStatus = "insufficient";
		headroomWarning = `剩余可用空间 ${remainingTokens} tokens < save-work 中位预留 ${options.saveWorkMedianTokens}；先减载/先保存，不要无条件启动全量 save-work。`;
	} else if (remainingTokens < options.saveWorkP90Tokens) {
		headroomStatus = "tight";
		headroomWarning = `剩余可用空间 ${remainingTokens} tokens < save-work P90 预留 ${options.saveWorkP90Tokens}；接近预算边界，先减载/保存，不要无条件启动全量 save-work。`;
	} else {
		headroomStatus = "ok";
	}

	const saveWorkHeadroom = {
		remaining: remainingTokens,
		median: options.saveWorkMedianTokens,
		p90: options.saveWorkP90Tokens,
		max: options.saveWorkMaxTokens,
		status: headroomStatus,
		canStartFullSaveWork: headroomStatus === "ok",
		warning: headroomWarning,
	};

	const bodyWarning = T_text !== null && T_text >= B;
	const toolReliefDue = total !== null && total >= R;
	const totalPressure = total !== null && total >= P;
	const toolHeavy =
		T_text !== null && T_tool !== null && toolShare !== null && T_text < B && toolShare >= options.toolShareThreshold;

	let postSmallCutTotal: number | null = null;
	let postSmallCutTotalBasis: string | null = null;
	if (finiteNonNegative(input?.postSmallCutTotal)) {
		postSmallCutTotal = input.postSmallCutTotal;
		postSmallCutTotalBasis = "input.postSmallCutTotal";
	} else if (finiteNonNegative(input?.smallCutSavedTokens) && total !== null) {
		postSmallCutTotal = Math.max(0, total - input.smallCutSavedTokens);
		postSmallCutTotalBasis = "input.smallCutSavedTokens";
	} else if (total !== null && T_tool !== null) {
		postSmallCutTotal = Math.max(0, total - T_tool);
		postSmallCutTotalBasis = "optimistic_lower_bound_total_minus_T_tool";
	}
	const stillAbovePressureAfterSmallCut = postSmallCutTotal !== null ? postSmallCutTotal > P : null;

	const codeSet = new Set<string>();
	const addCode = (code: string) => codeSet.add(code);
	const unknownAspects: string[] = [];
	if (T_text === null) unknownAspects.push("T_text");
	if (T_tool === null) unknownAspects.push("T_tool");
	if (T_fixed === null) unknownAspects.push("T_fixed");
	if (total === null) unknownAspects.push("total");
	if (postSmallCutTotal === null && bodyWarning && totalPressure) unknownAspects.push("postSmallCutTotal");

	let budgetWarning = false;
	const saveWorkQualified = bodyWarning && totalPressure && stillAbovePressureAfterSmallCut === true;
	if (saveWorkQualified) {
		if (headroomStatus === "ok") {
			addCode("save-work-new-session");
		} else if (headroomStatus === "unknown") {
			budgetWarning = true;
			addCode("save-work-budget-warning");
		} else {
			budgetWarning = true;
			addCode("save-work-budget-warning");
			addCode(`headroom-${headroomStatus}`);
		}
	}
	if (bodyWarning) addCode("body-warning");
	if (totalPressure) addCode("total-pressure");
	if (toolHeavy) addCode("tool-heavy-small-cut-first");

	const bothThresholdsKnown = T_text !== null && total !== null;
	const allDecisionInputsKnown = T_text !== null && T_tool !== null && total !== null;
	if (!bodyWarning && !totalPressure) {
		if (allDecisionInputsKnown) {
			if (!toolHeavy) addCode("continue");
		} else if (!toolHeavy) {
			addCode("unknown");
		}
	} else if (!allDecisionInputsKnown) {
		// A known threshold decision is still valid, but record unknown aspects;
		// never derive a continue/unknown-free conclusion from missing total/body.
		if (totalPressure && T_text === null && !toolHeavy) {
			// total-pressure stands on the known total; T_text remains an unknown aspect.
		} else if (bodyWarning && total === null) {
			// body-warning stands on known T_text; total remains an unknown aspect.
		} else if (!bothThresholdsKnown && !toolHeavy) {
			addCode("unknown");
		}
	}

	const orderedCodes = [
		...CODE_PRIORITY.filter((code) => codeSet.has(code)),
		...[...codeSet].filter((code) => !CODE_PRIORITY.includes(code)),
	];
	if (orderedCodes.length === 0) orderedCodes.push("unknown");
	const primaryCode = orderedCodes[0];
	const candidate = bodyWarning || totalPressure;
	const status = orderedCodes.includes("unknown") ? "unknown" : candidate ? "candidate" : "observe";

	const warnings: string[] = [];
	const reason: string | null = totalMeta.unknown
		? (totalMeta.reason ?? "total_unknown")
		: categoriesMeta.unknown
			? (categoriesMeta.reason ?? "categories_unknown")
			: null;
	if (providerTotalUnknown && activeFallbackUsed)
		warnings.push("provider-total-unknown-used-active-projection-estimate");
	else if (providerTotalUnknown && !activeFallbackUsed) warnings.push("provider-total-unknown");
	if (providerStatus.reason === "stale_generation") warnings.push("provider-usage-stale-ignored");
	if (activeStatus.reason === "stale_generation" && categories === null)
		warnings.push("active-projection-stale-ignored");
	if (headroomWarning) warnings.push(`save-work-headroom-${headroomStatus}`);
	if (bodyWarning && totalPressure && !saveWorkQualified) warnings.push("small-cut-may-reduce-total-but-not-body");
	if (!bodyWarning && !totalPressure && !allDecisionInputsKnown) warnings.push("advisory-unknown-aspects");

	const recommendations = orderedCodes.map((code) => ({
		code,
		severity:
			code === "unknown"
				? "warning"
				: code.includes("warning") || code.includes("pressure") || code === "body-warning"
					? "warning"
					: "info",
		message: RECOMMENDATION_TEXT[code] ?? RECOMMENDATION_TEXT.unknown,
	}));

	const unknown = status === "unknown" || unknownAspects.length > 0;
	const source = totalMeta.source ?? categoriesMeta.source ?? null;
	const freshness: AdvisoryFreshness = {
		snapshot: windowValid ? "current_call" : "unknown",
		generation,
		capturedAt,
	};

	return {
		status,
		available: true,
		unknown,
		partialUnknown: unknown && status !== "unknown",
		reason,
		codes: orderedCodes,
		primaryCode,
		candidate,
		generation,
		capturedAt,
		source,
		estimated: true,
		freshness,
		thresholds,
		T_text,
		T_tool,
		T_fixed,
		total,
		displayTotal: total === null ? "?" : String(total),
		bodyRatio,
		textUsable,
		totalRatio,
		toolShare,
		toolShareDefinition: TOOL_SHARE_DEFINITION,
		toolShareOfTotal,
		toolShareOfBodyAndTool: toolShare,
		remainingTokens,
		bodyWarning,
		toolReliefDue,
		totalPressure,
		toolHeavy,
		postSmallCutTotal,
		postSmallCutTotalBasis,
		stillAbovePressureAfterSmallCut,
		saveWorkHeadroom,
		saveWorkQualified,
		budgetWarning,
		totalEstimatedFallback: activeFallbackUsed,
		providerTotalUnknown,
		totalBasis: totalMeta.basis,
		totalSource: totalMeta.source,
		totalEstimated: totalMeta.estimated,
		unknownAspects,
		sources: {
			...sources,
			categories: categoriesMeta,
			total: totalMeta,
		},
		warnings,
		recommendations,
		rules: {
			formula: ADVISORY_FORMULA,
			toolShareDefinition: TOOL_SHARE_DEFINITION,
			toolShareThreshold: options.toolShareThreshold,
			bodyFraction: options.bodyFraction,
			bodyCap: options.bodyCap,
			pressureFraction: options.pressureFraction,
			headroomAnchors: {
				median: options.saveWorkMedianTokens,
				p90: options.saveWorkP90Tokens,
				max: options.saveWorkMaxTokens,
			},
			noAutomaticAction: true,
		},
		notes: [
			"Advisory only; no model calls, no file/session writes, no automatic save-work/compact/checkpoint/tool execution.",
			"All branches use the computed dynamic B and P; no branch hardcodes 250k.",
			"T_text = user text + assistant visible text + assistant thinking; T_tool = tool-call args + tool results; T_fixed = system/tools + injections/summaries/bash/media.",
			"provider total is preferred; if unknown/stale, a fresh activeProjection estimate may be used as an explicitly estimated fallback. Unknown is never 0 or a cached stale value.",
			"rawBranch is evidence only and is not used for request-context thresholds.",
		],
	};
}

export function computeAdvisoryThresholds(
	contextWindow: unknown,
	reserveTokens: unknown = ADVISORY_DEFAULTS.reserveTokens,
	options: ThresholdOptions = {},
) {
	const bodyFractionOption = options.bodyFraction;
	const bodyCapOption = options.bodyCap;
	const pressureFractionOption = options.pressureFraction;
	const toolReliefFractionOption = options.toolReliefFraction;
	const opts = {
		bodyFraction:
			positive(bodyFractionOption) && bodyFractionOption <= 1 ? bodyFractionOption : ADVISORY_DEFAULTS.bodyFraction,
		bodyCap: positive(bodyCapOption) ? bodyCapOption : ADVISORY_DEFAULTS.bodyCap,
		pressureFraction:
			positive(pressureFractionOption) && pressureFractionOption <= 1
				? pressureFractionOption
				: ADVISORY_DEFAULTS.pressureFraction,
		toolReliefFraction:
			positive(toolReliefFractionOption) && toolReliefFractionOption <= 1
				? toolReliefFractionOption
				: ADVISORY_DEFAULTS.toolReliefFraction,
	};
	if (!positive(contextWindow) || !finiteNonNegative(reserveTokens)) {
		return { valid: false, reason: "context_window_or_reserve_invalid", U: null, B: null, P: null };
	}
	const U = contextWindow - reserveTokens;
	if (!Number.isFinite(U) || U <= 0) {
		return {
			valid: false,
			reason: "usable_nonpositive",
			contextWindow,
			reserveTokens,
			U: null,
			B: null,
			R: null,
			P: null,
		};
	}
	return {
		valid: true,
		contextWindow,
		reserveTokens,
		U,
		usable: U,
		B: Math.min(opts.bodyFraction * U, opts.bodyCap),
		R: opts.toolReliefFraction * U,
		P: opts.pressureFraction * U,
		bodyFraction: opts.bodyFraction,
		bodyCap: opts.bodyCap,
		toolReliefFraction: opts.toolReliefFraction,
		pressureFraction: opts.pressureFraction,
		formula: ADVISORY_FORMULA,
	};
}
