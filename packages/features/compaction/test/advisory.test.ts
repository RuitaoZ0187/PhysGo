// @ts-nocheck

import assert from "node:assert/strict";
import { test } from "node:test";
import { loadTs } from "./helpers.ts";

const advisory = await loadTs("src/advisory.ts");
const views = await loadTs("src/context-views.ts");

function activeView({ tText, tTool, tFixed }, generation = 1, extra = {}) {
	const total = tText + tTool + tFixed;
	return {
		view: "active_projection",
		source: "pi.sessionManager.buildSessionProjection",
		estimated: true,
		unknown: false,
		generation,
		capturedAt: 100 + generation,
		freshness: { snapshot: "current_call", generation, capturedAt: 100 + generation },
		tokens: { tText, tTool, tFixed, total },
		...extra,
	};
}

function providerView({ total = null, contextWindow = 1_000_000, generation = 1 }) {
	return views.buildProviderUsageView(
		total === null
			? { tokens: null, contextWindow, percent: null }
			: { tokens: total, contextWindow, percent: (total / contextWindow) * 100 },
		{ generation, capturedAt: 100 + generation },
	);
}

function inputFor({
	window: windowSize = 1_000_000,
	tokens,
	total,
	providerUnknown = false,
	generation = 1,
	options = {},
	...extra
}) {
	const active = activeView(tokens, generation);
	const provider = providerUnknown
		? providerView({ total: null, contextWindow: windowSize, generation })
		: providerView({ total, contextWindow: windowSize, generation });
	return {
		contextWindow: windowSize,
		views: {
			activeProjection: active,
			providerUsage: provider,
			rawBranch: {
				view: "raw_branch_evidence",
				source: "pi.sessionManager.getBranch",
				estimated: true,
				unknown: false,
			},
		},
		generation,
		capturedAt: 100 + generation,
		options,
		...extra,
	};
}

const approx = (actual, expected, eps = 1e-6) => {
	assert.equal(typeof actual, "number");
	assert.ok(Math.abs(actual - expected) <= eps, `${actual} != ${expected}`);
};

test("threshold formula U/B/P at 1M, 200k, 272k, 100k and reserve overrides (dynamic B/P)", () => {
	for (const [windowSize, reserve, expectedU, expectedB, expectedR, expectedP] of [
		[1_000_000, 16_384, 983_616, 250_000, 639_350.4, 786_892.8],
		[200_000, 16_384, 183_616, 91_808, 119_350.4, 146_892.8],
		[272_000, 16_384, 255_616, 127_808, 166_150.4, 204_492.8],
		[100_000, 16_384, 83_616, 41_808, 54_350.4, 66_892.8],
		[1_000_000, 400_000, 600_000, 250_000, 390_000, 480_000],
	]) {
		const thresholds = advisory.computeAdvisoryThresholds(windowSize, reserve);
		assert.equal(thresholds.valid, true);
		assert.equal(thresholds.U, expectedU);
		assert.equal(thresholds.B, expectedB);
		approx(thresholds.R, expectedR);
		approx(thresholds.P, expectedP);
		assert.equal(thresholds.toolReliefFraction, 0.65);
		assert.equal(thresholds.pressureFraction, 0.8);
	}

	const result = advisory.buildContextAdvisory(
		inputFor({
			window: 1_000_000,
			tokens: { tText: 1000, tTool: 100, tFixed: 100 },
			total: 1200,
			reserveTokens: 400_000,
		}),
	);
	assert.equal(result.thresholds.valid, true);
	assert.equal(result.thresholds.reserveTokens, 400_000);
	assert.equal(result.thresholds.U, 600_000);
	assert.equal(result.thresholds.B, 250_000);
	approx(result.thresholds.R, 390_000);
	approx(result.thresholds.P, 480_000);
	assert.equal(result.generation, 1);
	assert.equal(result.freshness.generation, 1);
	assert.equal(result.estimated, true);
	assert.equal(result.rules.noAutomaticAction, true);
	assert.equal(result.sources.rawBranch.used, false);
});

test("all branches use dynamic B/P: same T_text/total can differ between 1M and 200k windows", () => {
	const tokens = { tText: 100_000, tTool: 1_000, tFixed: 1_000 };
	const at1M = advisory.buildContextAdvisory(inputFor({ window: 1_000_000, tokens, total: 102_000 }));
	// 1M: B=250k, R=639k, P=787k -> below both thresholds.
	assert.equal(at1M.bodyWarning, false);
	assert.equal(at1M.totalPressure, false);
	assert.ok(at1M.codes.includes("continue"));
	assert.ok(!at1M.codes.includes("body-warning"));

	const at200k = advisory.buildContextAdvisory(inputFor({ window: 200_000, tokens, total: 102_000 }));
	// 200k: B=91808 -> body warning; total 102k < P=146892.8 -> no total pressure.
	assert.equal(at200k.bodyWarning, true);
	assert.equal(at200k.totalPressure, false);
	assert.ok(at200k.codes.includes("body-warning"));
	assert.ok(!at200k.codes.includes("total-pressure"));
	assert.ok(!at200k.codes.includes("save-work-new-session"));
	assert.equal(at200k.status, "candidate");

	const pressureTokens = { tText: 50_000, tTool: 10_000, tFixed: 65_000 };
	const pressure200k = advisory.buildContextAdvisory(
		inputFor({ window: 200_000, tokens: pressureTokens, total: 150_000 }),
	);
	assert.equal(pressure200k.totalPressure, true);
	assert.equal(pressure200k.bodyWarning, false);
	assert.ok(pressure200k.codes.includes("total-pressure"));
	const pressure1M = advisory.buildContextAdvisory(
		inputFor({ window: 1_000_000, tokens: pressureTokens, total: 150_000 }),
	);
	assert.equal(pressure1M.totalPressure, false);
	assert.ok(!pressure1M.codes.includes("total-pressure"));

	// Option overrides affect thresholds used by decisions (no hidden 250k constant).
	const override = advisory.buildContextAdvisory(
		inputFor({
			window: 1_000_000,
			tokens: { tText: 80_000, tTool: 100, tFixed: 100 },
			total: 80_200,
			options: { bodyCap: 60_000, pressureCap: 100_000, pressureFraction: 0.5, reserveTokens: 16_384 },
		}),
	).bodyWarning;
	// With bodyCap=60k -> B=60k, T_text=80k triggers body-warning; default B=250k would not.
	assert.equal(override, true);
});

test("1M body-heavy with ample headroom recommends save-work-new-session", () => {
	const tokens = { tText: 750_000, tTool: 15_000, tFixed: 50_000 };
	const result = advisory.buildContextAdvisory(inputFor({ window: 1_000_000, tokens, total: 815_000 }));
	assert.equal(result.bodyWarning, true);
	assert.equal(result.totalPressure, true);
	assert.equal(result.toolHeavy, false);
	assert.equal(result.candidate, true);
	assert.equal(result.status, "candidate");
	assert.equal(result.primaryCode, "save-work-new-session");
	assert.ok(result.codes.includes("save-work-new-session"));
	assert.ok(result.codes.includes("body-warning"));
	assert.ok(result.codes.includes("total-pressure"));
	assert.equal(result.saveWorkQualified, true);
	assert.equal(result.budgetWarning, false);
	assert.equal(result.saveWorkHeadroom.status, "ok");
	assert.equal(result.saveWorkHeadroom.canStartFullSaveWork, true);
	assert.equal(result.remainingTokens, 983_616 - 815_000);
	approx(result.bodyRatio, 750_000 / 983_616);
	assert.equal(result.textUsable, result.bodyRatio);
	approx(result.totalRatio, 815_000 / 983_616);
	approx(result.toolShare, 15_000 / 765_000);
	assert.match(result.toolShareDefinition, /T_tool \/ \(T_text \+ T_tool\)/);
	approx(result.toolShareOfTotal, 15_000 / 815_000);
	assert.equal(result.unknown, false);
	assert.equal(result.sources.total.basis, "provider_known_total");
	assert.equal(result.sources.total.source, "pi.getContextUsage");
	assert.equal(result.sources.total.estimated, true);
});

test("tool-heavy small-cut-first vs body/total rules and total-pressure composition", () => {
	// 1M tool-heavy below thresholds: small-cut/continue, never new session.
	const below = advisory.buildContextAdvisory(
		inputFor({ window: 1_000_000, tokens: { tText: 50_000, tTool: 50_000, tFixed: 10_000 }, total: 110_000 }),
	);
	assert.equal(below.toolShare, 0.5);
	assert.equal(below.toolHeavy, true);
	assert.equal(below.candidate, false);
	assert.equal(below.status, "observe");
	assert.equal(below.primaryCode, "tool-heavy-small-cut-first");
	assert.ok(!below.codes.includes("save-work-new-session"));
	assert.ok(!below.codes.includes("continue"));

	// Exact 40% toolShare threshold uses T_tool/(T_text+T_tool).
	const exact = advisory.buildContextAdvisory(
		inputFor({ window: 1_000_000, tokens: { tText: 60_000, tTool: 40_000, tFixed: 1_000 }, total: 101_000 }),
	);
	assert.equal(exact.toolShare, 0.4);
	assert.equal(exact.toolHeavy, true);
	const under = advisory.buildContextAdvisory(
		inputFor({ window: 1_000_000, tokens: { tText: 60_001, tTool: 40_000, tFixed: 1_000 }, total: 101_001 }),
	);
	assert.ok(under.toolShare < 0.4);
	assert.equal(under.toolHeavy, false);
	assert.ok(under.codes.includes("continue"));

	// 200k total pressure + tool-heavy + body below B: total-pressure + tool-heavy primary.
	const pressureTool = advisory.buildContextAdvisory(
		inputFor({ window: 200_000, tokens: { tText: 30_000, tTool: 90_000, tFixed: 10_000 }, total: 150_000 }),
	);
	assert.equal(pressureTool.bodyWarning, false);
	assert.equal(pressureTool.totalPressure, true);
	assert.equal(pressureTool.toolHeavy, true);
	assert.equal(pressureTool.primaryCode, "tool-heavy-small-cut-first");
	assert.ok(pressureTool.codes.includes("total-pressure"));
	assert.ok(!pressureTool.codes.includes("save-work-new-session"));
	assert.equal(pressureTool.status, "candidate");
	assert.equal(pressureTool.saveWorkHeadroom.status, "tight");

	// Body warning + total pressure but optimistic all-tool removal reaches <= P: no save-work-new-session.
	const smallCutMightHelp = advisory.buildContextAdvisory(
		inputFor({ window: 200_000, tokens: { tText: 100_000, tTool: 60_000, tFixed: 1_000 }, total: 161_000 }),
	);
	assert.equal(smallCutMightHelp.bodyWarning, true);
	assert.equal(smallCutMightHelp.totalPressure, true);
	assert.equal(smallCutMightHelp.stillAbovePressureAfterSmallCut, false);
	assert.ok(smallCutMightHelp.codes.includes("body-warning"));
	assert.ok(smallCutMightHelp.codes.includes("total-pressure"));
	assert.ok(!smallCutMightHelp.codes.includes("save-work-new-session"));
	assert.ok(smallCutMightHelp.warnings.includes("small-cut-may-reduce-total-but-not-body"));
});

test("headroom boundaries: median +31.7k / P90 +67k; tight/insufficient returns budget warning, not unconditional save-work", () => {
	// 200k at pressure has ~64k remaining (< P90 67k) -> tight -> budget warning.
	const tight = advisory.buildContextAdvisory(
		inputFor({ window: 200_000, tokens: { tText: 100_000, tTool: 1_000, tFixed: 20_000 }, total: 150_000 }),
	);
	assert.equal(tight.saveWorkQualified, true);
	assert.equal(tight.saveWorkHeadroom.status, "tight");
	assert.equal(tight.saveWorkHeadroom.canStartFullSaveWork, false);
	assert.equal(tight.remainingTokens, 183_616 - 150_000);
	assert.ok(tight.codes.includes("save-work-budget-warning"));
	assert.ok(tight.codes.includes("headroom-tight"));
	assert.ok(!tight.codes.includes("save-work-new-session"));
	assert.equal(tight.primaryCode, "save-work-budget-warning");
	assert.equal(tight.budgetWarning, true);
	assert.match(tight.saveWorkHeadroom.warning, /P90|预算|减载/);

	// 200k headroom insufficient (< median 31.7k).
	const insufficient = advisory.buildContextAdvisory(
		inputFor({ window: 200_000, tokens: { tText: 120_000, tTool: 10_000, tFixed: 40_000 }, total: 170_000 }),
	);
	assert.equal(insufficient.saveWorkHeadroom.status, "insufficient");
	assert.equal(insufficient.saveWorkHeadroom.canStartFullSaveWork, false);
	assert.ok(insufficient.codes.includes("save-work-budget-warning"));
	assert.ok(insufficient.codes.includes("headroom-insufficient"));
	assert.ok(!insufficient.codes.includes("save-work-new-session"));
	assert.equal(insufficient.budgetWarning, true);

	// Exhausted remaining (total > usable) also warns.
	const exhausted = advisory.buildContextAdvisory(
		inputFor({ window: 200_000, tokens: { tText: 150_000, tTool: 10_000, tFixed: 30_000 }, total: 190_000 }),
	);
	assert.equal(exhausted.saveWorkHeadroom.status, "exhausted");
	assert.equal(exhausted.saveWorkHeadroom.remaining, 183_616 - 190_000);
	assert.ok(exhausted.codes.includes("headroom-exhausted"));
	assert.ok(!exhausted.codes.includes("save-work-new-session"));

	// Exact boundary status transitions via 1M window provider total (remaining = U - total).
	const U1M = 1_000_000 - 16_384;
	for (const [remaining, expectedStatus] of [
		[67_000, "ok"],
		[66_999, "tight"],
		[31_700, "tight"],
		[31_699, "insufficient"],
		[0, "insufficient"],
		[-1, "exhausted"],
	]) {
		const result = advisory.buildContextAdvisory(
			inputFor({
				window: 1_000_000,
				tokens: { tText: 1000, tTool: 100, tFixed: 100 },
				total: U1M - remaining,
			}),
		);
		assert.equal(result.saveWorkHeadroom.remaining, remaining);
		assert.equal(result.saveWorkHeadroom.status, expectedStatus, `remaining=${remaining}`);
	}
});

test("provider unknown uses fresh activeProjection estimate candidate, never 0; stale/unknown never reused", () => {
	const fallback = advisory.buildContextAdvisory(
		inputFor({
			window: 1_000_000,
			tokens: { tText: 200_000, tTool: 50_000, tFixed: 50_000 },
			providerUnknown: true,
			generation: 5,
			total: 0,
		}),
	);
	// inputFor providerUnknown builds provider tokens:null; active view has total 300k.
	assert.equal(fallback.total, 300_000);
	assert.equal(fallback.displayTotal, "300000");
	assert.equal(fallback.sources.total.basis, "active_projection_estimate_fallback");
	assert.equal(fallback.sources.total.source, "pi.sessionManager.buildSessionProjection");
	assert.equal(fallback.sources.total.estimated, true);
	assert.equal(fallback.sources.providerUsage.usable, false);
	assert.ok(fallback.warnings.includes("provider-total-unknown-used-active-projection-estimate"));
	assert.notEqual(fallback.total, 0);
	assert.equal(fallback.unknown, false);

	// Provider stale at generation 4; input generation 5 with active gen 5 -> ignore stale 999999.
	const active = activeView({ tText: 200_000, tTool: 50_000, tFixed: 50_000 }, 5);
	const staleProvider = providerView({ total: 999_999, contextWindow: 1_000_000, generation: 4 });
	const staleResult = advisory.buildContextAdvisory({
		contextWindow: 1_000_000,
		views: { activeProjection: active, providerUsage: staleProvider },
		generation: 5,
		capturedAt: 105,
	});
	assert.equal(staleResult.total, 300_000);
	assert.equal(staleResult.sources.providerUsage.usable, false);
	assert.equal(staleResult.sources.providerUsage.reason, "stale_generation");
	assert.ok(staleResult.warnings.includes("provider-usage-stale-ignored"));
	assert.ok(!JSON.stringify(staleResult).includes("999999"));

	// Both provider and active stale -> total unknown '?', never 999999 or 0.
	const staleActive = activeView({ tText: 200_000, tTool: 50_000, tFixed: 50_000 }, 4);
	const bothStale = advisory.buildContextAdvisory({
		contextWindow: 1_000_000,
		views: { activeProjection: staleActive, providerUsage: staleProvider },
		generation: 5,
		capturedAt: 105,
	});
	assert.equal(bothStale.total, null);
	assert.equal(bothStale.displayTotal, "?");
	assert.equal(bothStale.unknown, true);
	assert.equal(bothStale.primaryCode, "unknown");
	assert.ok(bothStale.codes.includes("unknown"));
	assert.equal(bothStale.saveWorkHeadroom.status, "unknown");
	assert.equal(bothStale.remainingTokens, null);

	// Provider unknown and active unavailable: unknown total; explicit categories with body warning
	// still cannot fabricate total-pressure / save-work-new-session.
	const unknownTotalWithBody = advisory.buildContextAdvisory({
		contextWindow: 200_000,
		views: {
			activeProjection: views.buildActiveProjectionView(null, { generation: 1, capturedAt: 101 }),
			providerUsage: providerView({ total: null, contextWindow: 200_000, generation: 1 }),
		},
		tokenCategories: {
			tText: 100_000,
			tTool: 5_000,
			tFixed: 5_000,
			source: "input.tokenCategories",
			estimated: true,
		},
		generation: 1,
		capturedAt: 101,
	});
	assert.equal(unknownTotalWithBody.total, null);
	assert.equal(unknownTotalWithBody.displayTotal, "?");
	assert.equal(unknownTotalWithBody.bodyWarning, true);
	assert.equal(unknownTotalWithBody.totalPressure, false);
	assert.ok(unknownTotalWithBody.codes.includes("body-warning"));
	assert.ok(!unknownTotalWithBody.codes.includes("save-work-new-session"));
	assert.ok(!unknownTotalWithBody.codes.includes("continue"));
	assert.ok(unknownTotalWithBody.unknownAspects.includes("total"));
	assert.equal(unknownTotalWithBody.unknown, true);
	assert.equal(unknownTotalWithBody.partialUnknown, true);
});

test("unknown/invalid window and unusable window return advisory unavailable without fabricated thresholds", () => {
	for (const [input, expectedReason] of [
		[{ contextWindow: undefined, views: {} }, "context_window_invalid"],
		[{ contextWindow: 0, views: {} }, "context_window_invalid"],
		[{ contextWindow: -100, views: {} }, "context_window_invalid"],
		[{ contextWindow: "200000", views: {} }, "context_window_invalid"],
		[{ contextWindow: 1000, reserveTokens: 1000, views: {} }, "usable_nonpositive"],
		[{ contextWindow: 1000, reserveTokens: 2000, views: {} }, "usable_nonpositive"],
		[{ contextWindow: 200_000, reserveTokens: -1, views: {} }, "reserve_tokens_invalid"],
	]) {
		const result = advisory.buildContextAdvisory(input);
		assert.equal(result.available, false, JSON.stringify(input));
		assert.equal(result.status, "unknown");
		assert.equal(result.unknown, true);
		assert.equal(result.reason, expectedReason, JSON.stringify(input));
		assert.ok(result.codes.includes("unknown"));
		assert.equal(result.primaryCode, "unknown");
		assert.equal(result.thresholds.valid, false);
		assert.equal(result.thresholds.U, null);
		assert.equal(result.thresholds.B, null);
		assert.equal(result.thresholds.P, null);
		assert.equal(result.bodyRatio, null);
		assert.equal(result.totalRatio, null);
		assert.equal(result.toolShare, null);
		assert.equal(result.remainingTokens, null);
		assert.equal(result.saveWorkHeadroom.status, "unknown");
		assert.equal(result.saveWorkHeadroom.canStartFullSaveWork, false);
		assert.equal(result.candidate, false);
	}
});

test("thinking replay vs no-thinking inputs change T_text and body-warning as expected (real context-views projection)", () => {
	const system = { role: "system", content: "sys prompt", timestamp: 1 };
	const user = { role: "user", content: "question", timestamp: 2 };
	const makeProjection = (includeThinking) => {
		const content = [{ type: "text", text: "answer text" }];
		if (includeThinking) content.push({ type: "thinking", thinking: "理".repeat(180_000) }); // 180k chars -> 45k tokens
		return {
			entries: [],
			messages: [
				system,
				user,
				{
					role: "assistant",
					content,
					api: "openai-completions",
					provider: "fake",
					model: "fake",
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: 3,
				},
			],
		};
	};
	const withThinking = views.buildActiveProjectionView(makeProjection(true), { generation: 2, capturedAt: 102 });
	const withoutThinking = views.buildActiveProjectionView(makeProjection(false), { generation: 2, capturedAt: 102 });
	assert.ok(withThinking.tokens.tText >= 45_000);
	assert.ok(withoutThinking.tokens.tText < 100);

	const providerUnknown = providerView({ total: null, contextWindow: 100_000, generation: 2 });
	const withResult = advisory.buildContextAdvisory({
		contextWindow: 100_000,
		views: { activeProjection: withThinking, providerUsage: providerUnknown },
		generation: 2,
		capturedAt: 102,
	});
	const withoutResult = advisory.buildContextAdvisory({
		contextWindow: 100_000,
		views: { activeProjection: withoutThinking, providerUsage: providerUnknown },
		generation: 2,
		capturedAt: 102,
	});
	// 100k window: B = min(0.5*83616,250000) = 41808.
	assert.equal(withResult.T_text, withThinking.tokens.tText);
	assert.equal(withResult.bodyWarning, true);
	assert.ok(withResult.codes.includes("body-warning"));
	assert.equal(withoutResult.bodyWarning, false);
	assert.ok(!withoutResult.codes.includes("body-warning"));
	assert.ok(withoutResult.codes.includes("continue"));
	assert.ok(withResult.T_text > withoutResult.T_text);
});

test("advisory output shape is pure/immutable-ish and documents toolShare/headroom/no auto action", () => {
	const input = inputFor({
		window: 200_000,
		tokens: { tText: 50_000, tTool: 20_000, tFixed: 10_000 },
		total: 80_000,
		generation: 3,
	});
	const snapshot = JSON.stringify(input);
	const result = advisory.buildContextAdvisory(input);
	assert.equal(JSON.stringify(input), snapshot, "input must not be mutated");
	assert.equal(typeof result, "object");
	assert.equal(result.sources.rawBranch.used, false);
	assert.equal(result.sources.categories.source, "pi.sessionManager.buildSessionProjection");
	assert.equal(result.sources.total.source, "pi.getContextUsage");
	assert.equal(result.sources.total.estimated, true);
	assert.equal(result.freshness.snapshot, "current_call");
	assert.equal(result.generation, 3);
	assert.equal(result.textUsable, result.bodyRatio);
	assert.equal(result.toolShareOfBodyAndTool, result.toolShare);
	assert.match(result.toolShareDefinition, /variable body\+tool/);
	assert.equal(result.rules.toolShareDefinition, advisory.TOOL_SHARE_DEFINITION);
	assert.equal(result.rules.noAutomaticAction, true);
	assert.ok(Array.isArray(result.recommendations));
	assert.ok(result.recommendations.every((item) => typeof item.code === "string" && typeof item.message === "string"));
});
