// @ts-nocheck
// Migrated from tests/plugins/subagents/settings-ui.test.mjs (pure config logic only;
// legacy SettingsList/TUI/openSubagentSettings host tests are intentionally omitted).
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadTs } from "./helpers.ts";

const config = await loadTs("src/config.ts");
const models = await loadTs("src/models.ts");
const settings = await loadTs("src/settings.ts");

const MODELS = [
	{
		provider: "opencode-go",
		id: "deepseek-v4.1-flash",
		reasoning: true,
		thinkingLevels: ["off", "low", "medium", "high", "xhigh", "max"],
	},
	{
		provider: "openai",
		id: "gpt-6.2-sol",
		reasoning: true,
		thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
	},
	{ provider: "local", id: "plain", reasoning: false },
];

test("model helpers: normalize/list/refs/thinking levels", () => {
	const list = models.listAvailableModels({
		getAvailable: () => [
			{ provider: "p", id: "m1", reasoning: true, thinkingLevelMap: { off: null, low: "low", high: "high" } },
			{ provider: "p", id: "m2", reasoning: false },
			{ provider: "p", id: "m2", reasoning: false },
			{ bad: true },
		],
	});
	assert.deepEqual(
		list.map((m) => `${m.provider}/${m.id}`),
		["p/m1", "p/m2"],
	);
	assert.deepEqual(list[0].thinkingLevels, ["low", "high"]);
	assert.deepEqual(models.thinkingLevelsForModel({ provider: "p", id: "x", reasoning: false }), ["off"]);
	assert.deepEqual(models.thinkingLevelsForModel({ provider: "p", id: "x", reasoning: true }), [
		"off",
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	]);
	assert.deepEqual(models.parseModelRef("openai/gpt-6.3-astra"), {
		provider: "openai",
		model: "gpt-6.3-astra",
	});
	assert.equal(models.parseModelRef("bad"), null);
	assert.equal(models.modelRef({ provider: "openai", model: "m" }), "openai/m");
});

test("cloneConfig deep-copies config and codexRangeSummary pluralizes", () => {
	const cfg = config.defaultConfig();
	const cloned = settings.cloneConfig(cfg);
	assert.deepEqual(cloned, cfg);
	assert.notEqual(cloned.roles.worker, cfg.roles.worker);
	assert.notEqual(cloned.roles.codex.allowed, cfg.roles.codex.allowed);
	assert.notEqual(cloned.roles.codex.allowed["gpt-6.2-sol"], cfg.roles.codex.allowed["gpt-6.2-sol"]);
	cloned.roles.worker.model = "mutated";
	assert.equal(cfg.roles.worker.model, "deepseek-v4.1-flash");

	assert.equal(settings.codexRangeSummary(cfg), "2 models, 5 efforts");
	const single = config.defaultConfig();
	single.roles.codex.allowed = { "gpt-6.3-astra": ["high"] };
	assert.equal(settings.codexRangeSummary(single), "1 model, 1 effort");
});

test("applySettingChange: fixed roles model/thinking and validation", () => {
	const cfg = config.defaultConfig();
	let r = settings.applySettingChange(cfg, "worker.model", "local/plain", MODELS);
	assert.equal(r.error, undefined);
	assert.equal(r.config.roles.worker.provider, "local");
	assert.equal(r.config.roles.worker.model, "plain");
	assert.equal(r.config.roles.worker.thinking, "off", "non-reasoning model clamps to off in UI draft");
	r = settings.applySettingChange(r.config, "worker.thinking", "high", MODELS);
	assert.equal(r.error, undefined);
	assert.equal(r.config.roles.worker.thinking, "high");
	assert.equal(settings.applySettingChange(cfg, "worker.thinking", "ultra", MODELS).error.includes("thinking"), true);
	assert.equal(
		settings.applySettingChange(cfg, "worker.model", "no-slash", MODELS).error.includes("model reference"),
		true,
	);
	assert.equal(settings.applySettingChange(cfg, "unknown.id", "x", MODELS).error.includes("unknown setting"), true);
	// Unknown model (empty/absent catalogue): default thinking picks "high".
	r = settings.applySettingChange(cfg, "worker.model", "ghost/model", MODELS);
	assert.equal(r.error, undefined);
	assert.equal(r.config.roles.worker.thinking, "high");
	// Explicit thinkingLevels without "high" falls back to the first available level.
	const restricted = [{ provider: "p", id: "m", reasoning: true, thinkingLevels: ["low", "medium"] }];
	const cfgLow = config.defaultConfig();
	cfgLow.roles.worker.thinking = "high";
	r = settings.applySettingChange(cfgLow, "worker.model", "p/m", restricted);
	assert.equal(r.error, undefined);
	assert.equal(r.config.roles.worker.thinking, "low");
	// All fixed-role ids are accepted; original config is not mutated.
	for (const role of ["worker", "thinker", "reviewer", "discuss"]) {
		const res = settings.applySettingChange(cfg, `${role}.thinking`, "max", MODELS);
		assert.equal(res.error, undefined);
		assert.equal(res.config.roles[role].thinking, "max");
	}
	assert.equal(cfg.roles.worker.thinking, "high");
	assert.equal(cfg.roles.worker.model, "deepseek-v4.1-flash");
});

test("applySettingChange: codex defaults/range and numeric bounds", () => {
	let r = settings.applySettingChange(config.defaultConfig(), "codex.defaultModel", "openai/gpt-6.2-sol", MODELS);
	assert.equal(r.error, undefined);
	assert.equal(r.config.roles.codex.defaultModel, "gpt-6.2-sol");
	assert.equal(r.config.roles.codex.defaultThinking, "high");
	assert.match(
		settings.applySettingChange(config.defaultConfig(), "codex.defaultModel", "openai/nope", MODELS).error,
		/not in codex allowed range/,
	);
	assert.match(
		settings.applySettingChange(config.defaultConfig(), "codex.defaultModel", "other/gpt-6.2-sol", MODELS).error,
		/openai\/<model>/,
	);
	assert.match(
		settings.applySettingChange(config.defaultConfig(), "codex.defaultModel", "bad", MODELS).error,
		/openai\/<model>/,
	);
	assert.equal(
		settings.applySettingChange(r.config, "codex.defaultThinking", "max", MODELS).config.roles.codex.defaultThinking,
		"max",
	);
	assert.match(
		settings.applySettingChange(r.config, "codex.defaultThinking", "off", MODELS).error,
		/invalid codex effort/,
	);

	// Switching default model clamps defaultThinking to an allowed effort of the target model.
	const sparse = config.defaultConfig();
	sparse.roles.codex.allowed = { "gpt-6.3-astra": ["high"], "gpt-6.2-sol": ["low"] };
	sparse.roles.codex.defaultModel = "gpt-6.3-astra";
	sparse.roles.codex.defaultThinking = "high";
	r = settings.applySettingChange(sparse, "codex.defaultModel", "openai/gpt-6.2-sol", MODELS);
	assert.equal(r.error, undefined);
	assert.equal(r.config.roles.codex.defaultModel, "gpt-6.2-sol");
	assert.equal(r.config.roles.codex.defaultThinking, "low");
	// Default thinking not allowed for the current default model is rejected.
	sparse.roles.codex.defaultModel = "gpt-6.3-astra";
	sparse.roles.codex.defaultThinking = "high";
	const cfgSparse = config.defaultConfig();
	cfgSparse.roles.codex.allowed = { "gpt-6.3-astra": ["high"], "gpt-6.2-sol": ["low"] };
	assert.match(
		settings.applySettingChange(cfgSparse, "codex.defaultThinking", "max", MODELS).error,
		/effort max not allowed for gpt-6.3-astra/,
	);

	r = settings.applySettingChange(config.defaultConfig(), "limits.maxRunning", "24", MODELS);
	assert.equal(r.config.limits.maxRunning, 24);
	assert.match(
		settings.applySettingChange(config.defaultConfig(), "limits.maxRunning", "25", MODELS).error,
		/maxRunning/,
	);
	assert.match(
		settings.applySettingChange(config.defaultConfig(), "limits.maxRunning", "1.5", MODELS).error,
		/maxRunning/,
	);
	assert.equal(
		settings.applySettingChange(config.defaultConfig(), "limits.idleSuspendMinutes", "0", MODELS).config.limits
			.idleSuspendMinutes,
		0,
	);
	assert.match(
		settings.applySettingChange(config.defaultConfig(), "limits.idleSuspendMinutes", "10081", MODELS).error,
		/idleSuspendMinutes/,
	);
	assert.match(
		settings.applySettingChange(config.defaultConfig(), "context.warnPercent", "0", MODELS).error,
		/warnPercent/,
	);
	assert.equal(
		settings.applySettingChange(config.defaultConfig(), "codex.maxContextTokens", "12000", MODELS).config.roles.codex
			.maxContextTokens,
		12000,
	);
	assert.match(
		settings.applySettingChange(config.defaultConfig(), "codex.maxContextTokens", "99", MODELS).error,
		/maxContextTokens/,
	);
});

test("codex allowed range toggles respect defaults and non-empty constraints", () => {
	const cfg = config.defaultConfig();
	let r = settings.toggleCodexModel(cfg, "gpt-6.2-sol", false);
	assert.equal(r.error, undefined);
	assert.equal("gpt-6.2-sol" in r.config.roles.codex.allowed, false);
	assert.match(settings.toggleCodexModel(cfg, "gpt-6.3-astra", false).error, /default codex model/);
	assert.equal(
		settings.toggleCodexModel(cfg, "gpt-6.2-sol", false).config.roles.codex.allowed["gpt-6.3-astra"].length,
		5,
	);
	// Removing a model that is not allowed is a no-op success.
	r = settings.toggleCodexModel(cfg, "gpt-6.4-new", false);
	assert.equal(r.error, undefined);
	assert.deepEqual(r.config.roles.codex.allowed, cfg.roles.codex.allowed);
	assert.notEqual(r.config, cfg);
	// Must keep at least one model.
	const single = config.defaultConfig();
	single.roles.codex.allowed = { "gpt-6.3-astra": ["low", "medium", "high", "xhigh", "max"] };
	assert.match(settings.toggleCodexModel(single, "gpt-6.3-astra", false).error, /at least one model/);

	r = settings.toggleCodexEffort(cfg, "gpt-6.3-astra", "high", false);
	assert.match(r.error, /default effort/);
	r = settings.toggleCodexEffort(cfg, "gpt-6.2-sol", "low", false);
	assert.equal(r.config.roles.codex.allowed["gpt-6.2-sol"].includes("low"), false);
	r = settings.toggleCodexEffort(cfg, "gpt-6.2-sol", "low", true);
	assert.equal(r.config.roles.codex.allowed["gpt-6.2-sol"].includes("low"), true);
	assert.deepEqual(r.config.roles.codex.allowed["gpt-6.2-sol"], ["low", "medium", "high", "xhigh", "max"]);
	assert.match(settings.toggleCodexEffort(cfg, "missing", "high", true).error, /not in codex allowed range/);
	// Removing the last remaining effort is rejected.
	const oneEffort = config.defaultConfig();
	oneEffort.roles.codex.allowed = { "gpt-6.3-astra": ["high"] };
	assert.match(settings.toggleCodexEffort(oneEffort, "gpt-6.3-astra", "high", false).error, /at least one effort/);
	// Adding an effort stores it in canonical CODEX_EFFORTS order.
	oneEffort.roles.codex.allowed["gpt-6.3-astra"] = ["high"];
	r = settings.toggleCodexEffort(oneEffort, "gpt-6.3-astra", "low", true);
	assert.deepEqual(r.config.roles.codex.allowed["gpt-6.3-astra"], ["low", "high"]);
	r = settings.toggleCodexEffort(oneEffort, "gpt-6.3-astra", "max", true);
	assert.deepEqual(r.config.roles.codex.allowed["gpt-6.3-astra"], ["high", "max"]);

	r = settings.toggleCodexModel(cfg, "gpt-6.4-new", true);
	assert.deepEqual(r.config.roles.codex.allowed["gpt-6.4-new"], ["low", "medium", "high", "xhigh", "max"]);
	assert.equal(settings.codexRangeSummary(cfg), "2 models, 5 efforts");
	// Toggling an already-allowed model on keeps existing efforts.
	const partial = config.defaultConfig();
	partial.roles.codex.allowed["gpt-6.2-sol"] = ["low"];
	r = settings.toggleCodexModel(partial, "gpt-6.2-sol", true);
	assert.deepEqual(r.config.roles.codex.allowed["gpt-6.2-sol"], ["low"]);
});

test("allModelOptions includes configured and available, provider-filtered codex choices", () => {
	const cfg = config.defaultConfig();
	const opts = settings.allModelOptions(cfg, MODELS);
	const refs = opts.map((m) => `${m.provider}/${m.id}`);
	for (const expected of [
		"opencode-go/deepseek-v4.1-flash",
		"openai/gpt-6.2-sol",
		"openai/gpt-6.3-astra",
		"local/plain",
	]) {
		assert.ok(refs.includes(expected), expected);
	}
	assert.equal(new Set(refs).size, refs.length, "no duplicate model refs");
	// Configured-but-unavailable models become synthetic reasoning options; available entries are reused.
	const synthetic = settings.allModelOptions(cfg, MODELS).find((m) => m.id === "gpt-6.3-astra");
	assert.deepEqual(synthetic, { provider: "openai", id: "gpt-6.3-astra", reasoning: true });
	const found = settings.allModelOptions(cfg, MODELS).find((m) => m.id === "plain");
	assert.equal(found, MODELS[2]);
});

test("model scope helper and chained route/codex pure updates respect /scoped-models", () => {
	const scoped = [
		{ model: { provider: "p1", id: "m1", reasoning: true, thinkingLevelMap: { low: "low", high: "high" } } },
		{ model: { provider: "p2", id: "m2", reasoning: false } },
	];
	const ctx = {
		scopedModels: scoped,
		modelRegistry: {
			getAvailable: () => [
				{ provider: "p1", id: "m1", reasoning: true },
				{ provider: "p2", id: "m2", reasoning: false },
				{ provider: "other", id: "not-scoped", reasoning: true },
			],
		},
	};
	assert.deepEqual(
		models.listModelsInScope(ctx).map((m) => `${m.provider}/${m.id}`),
		["p1/m1", "p2/m2"],
	);
	assert.deepEqual(
		models.listModelsInScope({ modelRegistry: ctx.modelRegistry }).map((m) => `${m.provider}/${m.id}`),
		["p1/m1", "p2/m2", "other/not-scoped"],
	);
	assert.deepEqual(
		settings.roleModelChoices(ctx).map((m) => `${m.provider}/${m.id}`),
		["p1/m1", "p2/m2"],
	);

	let r = settings.applyRoleRouteSelection(
		config.defaultConfig(),
		"worker",
		"p2/m2",
		"off",
		models.listModelsInScope(ctx),
	);
	assert.equal(r.error, undefined);
	assert.deepEqual(r.config.roles.worker, { provider: "p2", model: "m2", thinking: "off" });
	assert.match(
		settings.applyRoleRouteSelection(
			config.defaultConfig(),
			"worker",
			"other/not-scoped",
			"high",
			models.listModelsInScope(ctx),
		).error,
		/not in the current \/model scope/,
	);
	assert.match(
		settings.applyRoleRouteSelection(config.defaultConfig(), "worker", "p1/m1", "max", models.listModelsInScope(ctx))
			.error,
		/not available for p1\/m1/,
	);
	assert.match(
		settings.applyRoleRouteSelection(config.defaultConfig(), "worker", "no-slash", "high").error,
		/invalid model reference/,
	);
	assert.match(
		settings.applyRoleRouteSelection(config.defaultConfig(), "worker", "p1/m1", "ultra").error,
		/invalid thinking level/,
	);
	// Empty model list skips scope checks and still validates the resulting config.
	r = settings.applyRoleRouteSelection(config.defaultConfig(), "thinker", "any/model", "low");
	assert.equal(r.error, undefined);
	assert.deepEqual(r.config.roles.thinker, { provider: "any", model: "model", thinking: "low" });

	r = settings.applyCodexDefaultSelection(config.defaultConfig(), "gpt-6.2-sol", "max");
	assert.equal(r.error, undefined);
	assert.equal(r.config.roles.codex.defaultModel, "gpt-6.2-sol");
	assert.equal(r.config.roles.codex.defaultThinking, "max");
	assert.match(
		settings.applyCodexDefaultSelection(config.defaultConfig(), "gpt-6.2-sol", "off").error,
		/invalid codex effort/,
	);
	assert.match(
		settings.applyCodexDefaultSelection(config.defaultConfig(), "missing", "high").error,
		/not in codex allowed range/,
	);
	const sparse = config.defaultConfig();
	sparse.roles.codex.allowed = { "gpt-6.3-astra": ["high"], "gpt-6.2-sol": ["low"] };
	assert.match(
		settings.applyCodexDefaultSelection(sparse, "gpt-6.2-sol", "high").error,
		/effort high not allowed for gpt-6.2-sol/,
	);

	const codexCtx = {
		scopedModels: [
			{ model: { provider: "p1", id: "m1", reasoning: true } },
			{ model: { provider: "openai", id: "gpt-6.2-sol", reasoning: true } },
			{ model: { provider: "openai", id: "gpt-6.2-sol", reasoning: true } },
		],
	};
	const range = settings.codexModelChoices(config.defaultConfig(), codexCtx).map((m) => `${m.provider}/${m.id}`);
	assert.ok(range.includes("openai/gpt-6.2-sol"));
	assert.ok(range.includes("openai/gpt-6.3-astra"), "existing allowed model remains manageable");
	assert.equal(range.includes("p1/m1"), false, "non-openai models excluded for codex");
	assert.equal(range.filter((ref) => ref === "openai/gpt-6.2-sol").length, 1, "deduplicated");
	assert.deepEqual(
		settings.codexDefaultModelChoices(config.defaultConfig(), codexCtx).map((m) => m.id),
		["gpt-6.2-sol", "gpt-6.3-astra"],
	);
	// Default model choices follow allowed keys and synthesize missing scoped entries.
	const onlySol = config.defaultConfig();
	onlySol.roles.codex.allowed = { "gpt-6.2-sol": ["low", "medium", "high", "xhigh", "max"] };
	assert.deepEqual(
		settings.codexDefaultModelChoices(onlySol, codexCtx).map((m) => `${m.provider}/${m.id}`),
		["openai/gpt-6.2-sol"],
	);
	const missingScoped = settings.codexDefaultModelChoices(config.defaultConfig(), {
		scopedModels: [{ model: { provider: "p1", id: "m1", reasoning: true } }],
	});
	assert.deepEqual(missingScoped, [
		{ provider: "openai", id: "gpt-6.2-sol", reasoning: true },
		{ provider: "openai", id: "gpt-6.3-astra", reasoning: true },
	]);
});

test("applySettingChange: context warn basis/reserve/warnTokens and discuss keybindings", () => {
	const cfg = config.defaultConfig();
	assert.equal(
		settings.applySettingChange(cfg, "context.warnBasis", "usable", MODELS).config.context.warnBasis,
		"usable",
	);
	assert.match(settings.applySettingChange(cfg, "context.warnBasis", "bogus", MODELS).error, /warnBasis/);
	assert.equal(
		settings.applySettingChange(cfg, "context.reserveTokens", "4096", MODELS).config.context.reserveTokens,
		4096,
	);
	assert.match(settings.applySettingChange(cfg, "context.reserveTokens", "-1", MODELS).error, /reserveTokens/);
	assert.equal(
		settings.applySettingChange(cfg, "context.warnTokens", "50000", MODELS).config.context.warnTokens,
		50000,
	);
	assert.equal(settings.applySettingChange(cfg, "context.warnTokens", "null", MODELS).config.context.warnTokens, null);
	assert.equal(
		settings.applySettingChange(cfg, "context.warnTokens", " NULL ", MODELS).config.context.warnTokens,
		null,
	);
	assert.match(settings.applySettingChange(cfg, "context.warnTokens", "0", MODELS).error, /warnTokens/);
	assert.match(settings.applySettingChange(cfg, "context.warnTokens", "10000001", MODELS).error, /warnTokens/);
	assert.equal(
		settings.applySettingChange(cfg, "discuss.defaultContext", "fork", MODELS).config.discuss.defaultContext,
		"fork",
	);
	assert.match(settings.applySettingChange(cfg, "discuss.defaultContext", "bogus", MODELS).error, /defaultContext/);
	assert.equal(
		settings.applySettingChange(cfg, "keybindings.discussInterrupt", "alt+k", MODELS).config.keybindings
			.discussInterrupt,
		"alt+k",
	);
	for (const id of ["keybindings.discussInterrupt", "keybindings.discussInject", "keybindings.discussContext"]) {
		assert.match(settings.applySettingChange(cfg, id, "alt+alt+j", MODELS).error, /invalid key binding/);
	}
	assert.equal(
		settings.applySettingChange(cfg, "keybindings.discussInject", "  ctrl+shift+j ", MODELS).config.keybindings
			.discussInject,
		"ctrl+shift+j",
	);
});
