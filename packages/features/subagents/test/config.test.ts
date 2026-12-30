// @ts-nocheck
// Migrated from tests/plugins/subagents/config.test.mjs (pure config tests).
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { cleanupFixture, loadTs, makeFixture } from "./helpers.ts";

const config = await loadTs("src/config.ts");

function clone(x) {
	return JSON.parse(JSON.stringify(x));
}

function fixture() {
	const fx = makeFixture("config-");
	return fx;
}

test("default config validates and missing file loads defaults", () => {
	const def = config.defaultConfig();
	assert.equal(def.discuss.defaultContext, "clean");
	assert.equal("forkDefaultLastTurns" in def.context, false);
	assert.equal("contextDefaultMode" in def.roles.codex, false);
	assert.equal(config.validateConfigObject(def).error, undefined);
	const fx = fixture();
	try {
		const r = config.loadConfig(fx.agent);
		assert.equal(r.error, undefined);
		assert.deepEqual(r.config, def);
		const r2 = config.loadConfig(fx.agent);
		assert.notEqual(r2.config.roles.worker, r.config.roles.worker, "deep-copied defaults");
	} finally {
		cleanupFixture(fx);
	}
});

test("saveConfig atomic roundtrip, 0600, no temp leftovers", () => {
	const fx = fixture();
	try {
		const cfg = config.defaultConfig();
		cfg.limits.maxRunning = 8;
		cfg.context.warnPercent = 70;
		cfg.roles.codex.defaultModel = "gpt-6.2-sol";
		cfg.roles.codex.defaultThinking = "xhigh";
		const saved = config.saveConfig(fx.agent, cfg);
		assert.equal(saved.ok, true, saved.error);
		const file = path.join(fx.agent, "subagents.json");
		assert.equal(saved.path, file);
		assert.equal(config.configPathFor(fx.agent), file);
		assert.equal(statSync(file).mode & 0o777, 0o600);
		assert.equal(
			readdirSync(fx.agent).some((n) => n.endsWith(".tmp")),
			false,
		);
		const loaded = config.loadConfig(fx.agent);
		assert.equal(loaded.error, undefined);
		assert.deepEqual(loaded.config, cfg);
		assert.equal(JSON.parse(readFileSync(file, "utf8")).schemaVersion, 1);
	} finally {
		cleanupFixture(fx);
	}
});

test("valid warnBasis usable and maxContextTokens are preserved; invalid limits rejected", () => {
	const fx = fixture();
	try {
		const cfg = clone(config.defaultConfig());
		cfg.context.warnBasis = "usable";
		cfg.roles.codex.maxContextTokens = 12000;
		const saved = config.saveConfig(fx.agent, cfg);
		assert.equal(saved.ok, true, saved.error);
		const loaded = config.loadConfig(fx.agent);
		assert.equal(loaded.error, undefined);
		assert.equal(loaded.config.context.warnBasis, "usable");
		assert.equal(loaded.config.roles.codex.maxContextTokens, 12000);
		const direct = config.validateConfigObject(cfg);
		assert.equal(direct.error, undefined);
		assert.equal(direct.config.context.warnBasis, "usable");
		for (const value of [99, 2_000_001, 1.5]) {
			const bad = clone(config.defaultConfig());
			bad.roles.codex.maxContextTokens = value;
			const parsed = config.validateConfigObject(bad);
			assert.match(parsed.error ?? "", /maxContextTokens/);
			assert.equal(parsed.config, undefined);
		}
	} finally {
		cleanupFixture(fx);
	}
});

test("invalid config is fail-closed with explicit errors", () => {
	const fx = fixture();
	try {
		const file = path.join(fx.agent, "subagents.json");
		writeFileSync(file, "{broken json");
		const badJson = config.loadConfig(fx.agent);
		assert.match(badJson.error, /invalid JSON/);
		assert.equal(badJson.config, undefined);

		const cases = [
			[
				(c) => {
					c.unknownRoot = 1;
				},
				/unknown key "unknownRoot"/,
			],
			[
				(c) => {
					c.schemaVersion = 2;
				},
				/schemaVersion/,
			],
			[
				(c) => {
					c.roles.extra = {};
				},
				/roles: unknown key "extra"/,
			],
			[
				(c) => {
					c.roles.worker.thinking = "ultra";
				},
				/roles\.worker\.thinking/,
			],
			[
				(c) => {
					delete c.roles.codex.allowed["gpt-6.3-astra"];
				},
				/defaultModel must be in/,
			],
			[
				(c) => {
					c.roles.codex.defaultThinking = "low";
					c.roles.codex.allowed["gpt-6.3-astra"] = ["high"];
				},
				/defaultThinking must be allowed/,
			],
			[
				(c) => {
					c.roles.codex.allowed["gpt-6.3-astra"] = [];
				},
				/non-empty effort array/,
			],
			[
				(c) => {
					c.roles.codex.allowed["gpt-6.3-astra"] = ["high", "high"];
				},
				/duplicate effort/,
			],
			[
				(c) => {
					c.limits.maxRunning = 0;
				},
				/maxRunning/,
			],
			[
				(c) => {
					c.limits.idleSuspendMinutes = -1;
				},
				/idleSuspendMinutes/,
			],
			[
				(c) => {
					c.context.warnPercent = 101;
				},
				/warnPercent/,
			],
			[
				(c) => {
					c.context.warnBasis = "bogus";
				},
				/warnBasis/,
			],
			[
				(c) => {
					c.context.warnTokens = 0;
				},
				/warnTokens/,
			],
			[
				(c) => {
					c.keybindings.discussInterrupt = "";
				},
				/discussInterrupt/,
			],
			[
				(c) => {
					c.ui.discussSplitRatio = 0.5;
					c.ui.extra = true;
				},
				/unknown key "extra"/,
			],
			[
				(c) => {
					c.context.forkDefaultLastTurns = "all";
				},
				/context: unknown key "forkDefaultLastTurns"/,
			],
			[
				(c) => {
					c.roles.codex.contextDefaultMode = "brief";
				},
				/roles\.codex: unknown key "contextDefaultMode"/,
			],
			[
				(c) => {
					c.discuss.defaultContext = ["clean"];
				},
				/discuss\.defaultContext/,
			],
			[
				(c) => {
					c.discuss.defaultContext = 1;
				},
				/discuss\.defaultContext/,
			],
		];
		for (const [mutate, re] of cases) {
			const cfg = clone(config.defaultConfig());
			mutate(cfg);
			const parsed = config.validateConfigObject(cfg);
			assert.match(parsed.error ?? "", re, JSON.stringify(cfg));
			assert.equal(parsed.config, undefined);
		}
		const cfg = clone(config.defaultConfig());
		cfg.limits.maxRunning = 99;
		const saved = config.saveConfig(fx.agent, cfg);
		assert.equal(saved.ok, false);
		assert.match(saved.error, /maxRunning/);
	} finally {
		cleanupFixture(fx);
	}
});

test("saveConfig failures preserve existing config and clean temp files", () => {
	const fx = fixture();
	const fxDir = fixture();
	try {
		const original = config.defaultConfig();
		original.limits.maxRunning = 8;
		const saved = config.saveConfig(fx.agent, original);
		assert.equal(saved.ok, true, saved.error);
		const file = path.join(fx.agent, "subagents.json");
		const before = readFileSync(file, "utf8");

		const invalid = clone(original);
		invalid.limits.maxRunning = 0;
		const rejected = config.saveConfig(fx.agent, invalid);
		assert.equal(rejected.ok, false);
		assert.match(rejected.error, /maxRunning/);
		assert.equal(readFileSync(file, "utf8"), before);
		assert.equal(
			readdirSync(fx.agent).some((n) => n.endsWith(".tmp")),
			false,
		);

		// Write failure: target path is a directory, so atomic rename fails and
		// the existing entry is left intact with no temp leftovers.
		mkdirSync(path.join(fxDir.agent, "subagents.json"));
		const failed = config.saveConfig(fxDir.agent, original);
		assert.equal(failed.ok, false);
		assert.match(failed.error, /cannot write/);
		assert.equal(statSync(path.join(fxDir.agent, "subagents.json")).isDirectory(), true);
		assert.equal(
			readdirSync(fxDir.agent).some((n) => n.endsWith(".tmp")),
			false,
		);
	} finally {
		cleanupFixture(fx);
		cleanupFixture(fxDir);
	}
});

test("unknown keys at each nested object are rejected", () => {
	const roots = [
		[
			"limits",
			(c) => {
				c.limits.x = 1;
			},
		],
		[
			"context",
			(c) => {
				c.context.x = 1;
			},
		],
		[
			"keybindings",
			(c) => {
				c.keybindings.x = "a";
			},
		],
		[
			"discuss",
			(c) => {
				c.discuss.x = 1;
			},
		],
		[
			"ui",
			(c) => {
				c.ui.x = 1;
			},
		],
		[
			"codex",
			(c) => {
				c.roles.codex.x = 1;
			},
		],
	];
	for (const [name, mutate] of roots) {
		const cfg = clone(config.defaultConfig());
		mutate(cfg);
		assert.match(config.validateConfigObject(cfg).error ?? "", /unknown key "x"/, name);
	}
});

test("keybinding syntax and new context settings validation", () => {
	assert.equal(config.isValidKeybindingString("alt+x"), true);
	assert.equal(config.isValidKeybindingString("f2"), true);
	assert.equal(config.isValidKeybindingString("ctrl+shift+k"), true);
	for (const bad of ["", "alt+", "alt+alt+x", "Ctrl+x", "alt+not-a-key", "hyper+x"]) {
		assert.equal(config.isValidKeybindingString(bad), false, bad);
		const cfg = clone(config.defaultConfig());
		cfg.keybindings.discussInterrupt = bad;
		const parsed = config.validateConfigObject(cfg);
		assert.match(parsed.error ?? "", /keybindings\.discussInterrupt/);
	}
	const cfg = clone(config.defaultConfig());
	cfg.keybindings = { discussInterrupt: "alt+k", discussInject: "alt+j", discussContext: "alt+l" };
	cfg.context = { warnPercent: 70, warnBasis: "usable", reserveTokens: 4096, warnTokens: 50000 };
	const parsed = config.validateConfigObject(cfg);
	assert.equal(parsed.error, undefined);
	assert.deepEqual(parsed.config.keybindings, cfg.keybindings);
	assert.equal(parsed.config.context.warnBasis, "usable");
});
