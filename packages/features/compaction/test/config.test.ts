// @ts-nocheck
// Migrated pure config tests from the legacy compaction suite
// (step2d-product, step2h-review-fixes, step2f-product-ux, step2l-robustness,
// compaction-upgrade). Runtime command/hook surfaces are intentionally excluded.

import assert from "node:assert/strict";
import {
	existsSync,
	closeSync as fsCloseSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { cleanupFixture, loadTs, makeFixture } from "./helpers.ts";

const configModule = await loadTs("src/config.ts");
const fixtures = [];
after(() => {
	for (const fx of fixtures) cleanupFixture(fx);
});

function fixture(prefix) {
	const fx = makeFixture(prefix);
	fixtures.push(fx);
	return fx;
}

function writeCompactionConfig(agentDir, objectOrText) {
	const filePath = path.join(agentDir, "compaction.json");
	mkdirSync(path.dirname(filePath), { recursive: true });
	const text = typeof objectOrText === "string" ? objectOrText : `${JSON.stringify(objectOrText, null, 2)}\n`;
	writeFileSync(filePath, text, "utf8");
	return filePath;
}

function listTempFiles(dir) {
	return readdirSync(dir).filter((name) => name.includes(".tmp"));
}

test("config: missing file defaults auto without creating file; manual/auto/off parse; strict flat/nested adapter fields; invalid JSON/unknown keys/values fail-closed off with warnings; no writes", () => {
	const fx = fixture("config-strict-");
	const filePath = path.join(fx.agent, "compaction.json");
	const missing = configModule.loadCompactionConfig({ agentDir: fx.agent });
	assert.equal(missing.config.mode, "auto");
	assert.deepEqual(missing.config.handledReasons, ["manual", "threshold", "overflow"]);
	assert.deepEqual(missing.warnings, []);
	assert.equal(missing.missing, true);
	assert.equal(missing.exists, false);
	assert.equal(missing.filePath, filePath);
	assert.equal(existsSync(filePath), false, "missing config must not be auto-created");
	assert.equal(configModule.configToAdapterOptions(missing.config).enabled, true);
	assert.equal(configModule.getCompactionConfigPath(fx.agent), filePath);

	writeCompactionConfig(fx.agent, {
		schemaVersion: 1,
		mode: "manual",
		includeThinking: true,
		timeoutMs: 1234,
		enableSegmented: true,
	});
	const manual = configModule.loadCompactionConfig({ agentDir: fx.agent });
	assert.equal(manual.config.mode, "manual");
	assert.deepEqual(manual.config.handledReasons, ["manual"]);
	assert.equal(manual.config.adapter.includeThinking, true);
	assert.equal(manual.config.adapter.timeoutMs, 1234);
	assert.equal(manual.config.adapter.enableSegmented, true);
	assert.equal(manual.config.adapter.allowSplitTurn, true);
	assert.equal(manual.config.adapter.maxOutputTokens, 16384);
	assert.deepEqual(manual.warnings, []);
	assert.equal(manual.exists, true);
	assert.equal(manual.missing, false);
	const manualAdapter = configModule.configToAdapterOptions(manual.config);
	assert.equal(manualAdapter.enabled, true);
	assert.deepEqual(manualAdapter.handledReasons, ["manual"]);

	writeCompactionConfig(fx.agent, {
		schemaVersion: 1,
		mode: "auto",
		adapter: { includeThinking: false, maxRepairAttempts: 1, maxOutputTokens: 2048 },
	});
	const auto = configModule.loadCompactionConfig({ agentDir: fx.agent });
	assert.equal(auto.config.mode, "auto");
	assert.deepEqual(auto.config.handledReasons, ["manual", "threshold", "overflow"]);
	assert.equal(auto.config.adapter.maxRepairAttempts, 1);
	assert.equal(auto.config.adapter.maxOutputTokens, 2048);
	const autoAdapter = configModule.configToAdapterOptions(auto.config);
	assert.equal(autoAdapter.enabled, true);
	assert.deepEqual(autoAdapter.handledReasons, ["manual", "threshold", "overflow"]);

	writeCompactionConfig(fx.agent, { schemaVersion: 1, mode: "off", includeThinking: true });
	const off = configModule.loadCompactionConfig({ agentDir: fx.agent });
	assert.equal(off.config.mode, "off");
	assert.deepEqual(off.config.handledReasons, []);
	assert.equal(configModule.configToAdapterOptions(off.config).enabled, false);

	const invalidCases = [
		["invalid json", "{not json"],
		["array json", "[]"],
		["missing schemaVersion", { mode: "manual" }],
		["wrong schemaVersion", { schemaVersion: 2, mode: "manual" }],
		["unknown root key", { schemaVersion: 1, mode: "manual", nope: true }],
		["unknown adapter key", { schemaVersion: 1, mode: "manual", adapter: { nope: true } }],
		["invalid mode", { schemaVersion: 1, mode: "always" }],
		["invalid boolean", { schemaVersion: 1, mode: "manual", includeThinking: "yes" }],
		["invalid integer/range", { schemaVersion: 1, mode: "manual", maxRepairAttempts: 2 }],
		["timeout out of range", { schemaVersion: 1, mode: "manual", timeoutMs: 50 }],
		["maxOutputTokens out of range", { schemaVersion: 1, mode: "manual", maxOutputTokens: 1 }],
		[
			"ambiguous flat+nested",
			{ schemaVersion: 1, mode: "manual", includeThinking: true, adapter: { includeThinking: false } },
		],
		["maxElapsedMs without latency", { schemaVersion: 1, mode: "manual", maxElapsedMs: 1000 }],
	];
	for (const [label, content] of invalidCases) {
		writeCompactionConfig(fx.agent, content);
		const before = readFileSync(filePath, "utf8");
		const result = configModule.loadCompactionConfig({ agentDir: fx.agent });
		assert.equal(result.config.mode, "off", `${label}: must fail closed off`);
		assert.deepEqual(result.config.handledReasons, [], label);
		assert.ok(result.warnings.length > 0, `${label}: expected warning`);
		assert.equal(readFileSync(filePath, "utf8"), before, `${label}: config must not be modified`);
		assert.equal(configModule.configToAdapterOptions(result.config).enabled, false, label);
	}
	// Unreadable path is fail-closed off with warning.
	const blockedPath = path.join(fx.agent, "blocked-config");
	mkdirSync(blockedPath, { recursive: true });
	const unreadable = configModule.loadCompactionConfig({ filePath: blockedPath });
	assert.equal(unreadable.config.mode, "off");
	assert.equal(unreadable.exists, true);
	assert.equal(unreadable.missing, false);
	assert.ok(unreadable.warnings.length > 0);
	assert.match(unreadable.warnings[0], /path is a directory/);
});

test("compaction upgrade config/defaults: new adapter/config defaults are synchronized, parsed, and range-validated", () => {
	const expected = {
		includeThinking: true,
		maxRepairAttempts: 1,
		maxOutputTokens: 16_384,
		timeoutMs: 300_000,
		maxUserMaterialChars: 32_000,
		maxAssistantTextChars: 12_000,
		maxThinkingChars: 8_000,
		maxToolResultChars: 0,
		toolResultPruneThresholdChars: 8_192,
		toolResultHeadChars: 4_096,
		toolResultTailChars: 1_024,
		maxToolCallArgChars: 2_000,
	};
	for (const [key, value] of Object.entries(expected)) {
		assert.equal(configModule.COMPACTION_ADAPTER_CONFIG_DEFAULTS[key], value, `config default ${key}`);
	}
	assert.equal(configModule.COMPACTION_CONFIG_DEFAULTS.mode, "auto");

	const fx = fixture("config-upgrade-");
	const filePath = path.join(fx.agent, "compaction.json");
	writeFileSync(filePath, JSON.stringify({ schemaVersion: 1, mode: "manual" }), "utf8");
	const parsedDefaults = configModule.loadCompactionConfig({ agentDir: fx.agent });
	assert.deepEqual(parsedDefaults.warnings, []);
	assert.equal(parsedDefaults.config.mode, "manual");
	for (const [key, value] of Object.entries(expected)) {
		assert.equal(parsedDefaults.config.adapter[key], value, `loaded default ${key}`);
	}
	const parsedDefaultsAdapter = configModule.configToAdapterOptions(parsedDefaults.config);
	assert.equal(parsedDefaultsAdapter.includeThinking, true);
	assert.equal(parsedDefaultsAdapter.toolResultPruneThresholdChars, 8192);

	writeFileSync(
		filePath,
		JSON.stringify({
			schemaVersion: 1,
			mode: "auto",
			includeThinking: false,
			maxRepairAttempts: 1,
			maxUserMaterialChars: 10000,
			maxAssistantTextChars: 9000,
			maxThinkingChars: 8000,
			maxToolResultChars: 700,
			toolResultPruneThresholdChars: 600,
			toolResultHeadChars: 300,
			toolResultTailChars: 100,
			maxToolCallArgChars: 400,
		}),
		"utf8",
	);
	const explicit = configModule.loadCompactionConfig({ agentDir: fx.agent });
	assert.deepEqual(explicit.warnings, []);
	assert.equal(explicit.config.adapter.includeThinking, false);
	assert.equal(explicit.config.adapter.toolResultPruneThresholdChars, 600);
	assert.equal(explicit.config.adapter.toolResultHeadChars, 300);
	assert.equal(explicit.config.adapter.toolResultTailChars, 100);
	assert.equal(explicit.config.adapter.maxToolCallArgChars, 400);

	writeFileSync(
		filePath,
		JSON.stringify({
			schemaVersion: 1,
			mode: "manual",
			adapter: {
				toolResultPruneThresholdChars: 1024,
				toolResultHeadChars: 512,
				toolResultTailChars: 256,
				maxToolCallArgChars: 2048,
			},
		}),
		"utf8",
	);
	const nested = configModule.loadCompactionConfig({ agentDir: fx.agent });
	assert.deepEqual(nested.warnings, []);
	assert.equal(nested.config.adapter.toolResultPruneThresholdChars, 1024);
	assert.equal(nested.config.adapter.toolResultHeadChars, 512);
	assert.equal(nested.config.adapter.toolResultTailChars, 256);
	assert.equal(nested.config.adapter.maxToolCallArgChars, 2048);

	for (const [label, bad] of [
		["threshold too large", { schemaVersion: 1, mode: "manual", toolResultPruneThresholdChars: 200_001 }],
		["head negative", { schemaVersion: 1, mode: "manual", toolResultHeadChars: -1 }],
		["tail non-integer", { schemaVersion: 1, mode: "manual", toolResultTailChars: 1.5 }],
		["arg chars invalid type", { schemaVersion: 1, mode: "manual", maxToolCallArgChars: "2000" }],
		["maxRepairAttempts above cap", { schemaVersion: 1, mode: "manual", maxRepairAttempts: 2 }],
	]) {
		writeFileSync(filePath, JSON.stringify(bad), "utf8");
		const loaded = configModule.loadCompactionConfig({ agentDir: fx.agent });
		assert.equal(loaded.config.mode, "off", `${label}: fail-closed off`);
		assert.ok(loaded.warnings.length > 0, `${label}: warning expected`);
	}
});

test("config strict option matrix: types, integer/number bounds, cost and latency pair, ambiguity and unknown reserve keys fail closed", () => {
	const fx = fixture("config-options-");
	const filePath = path.join(fx.agent, "compaction.json");

	const loadJson = (text) => {
		writeFileSync(filePath, text, "utf8");
		return configModule.loadCompactionConfig({ agentDir: fx.agent });
	};
	const loadObject = (object) => loadJson(JSON.stringify({ schemaVersion: 1, mode: "manual", ...object }));
	const assertValid = (object, key, expectedValue) => {
		const loaded = loadObject(object);
		assert.deepEqual(loaded.warnings, [], `expected valid ${key}=${JSON.stringify(object[key])}`);
		assert.equal(loaded.config.mode, "manual");
		assert.equal(loaded.config.adapter[key], expectedValue);
	};
	const assertInvalid = (label, objectOrText) => {
		const loaded = typeof objectOrText === "string" ? loadJson(objectOrText) : loadObject(objectOrText);
		assert.equal(loaded.config.mode, "off", `${label}: must fail closed off`);
		assert.deepEqual(loaded.config.handledReasons, [], label);
		assert.ok(loaded.warnings.length > 0, `${label}: expected warning`);
	};

	for (const key of ["includeThinking", "allowSplitTurn", "enableSegmented"]) {
		assertValid({ [key]: true }, key, true);
		assertValid({ [key]: false }, key, false);
		for (const bad of ["true", 1, 0, null, [], {}]) {
			assertInvalid(`${key}=${JSON.stringify(bad)}`, { [key]: bad });
		}
	}

	const integerSpecs = {
		maxRepairAttempts: [0, 1],
		timeoutMs: [100, 600_000],
		maxOutputTokens: [64, 32_768],
		maxUserMaterialChars: [0, 200_000],
		maxAssistantTextChars: [0, 200_000],
		maxThinkingChars: [0, 200_000],
		maxToolResultChars: [0, 200_000],
		toolResultPruneThresholdChars: [0, 200_000],
		toolResultHeadChars: [0, 200_000],
		toolResultTailChars: [0, 200_000],
		maxToolCallArgChars: [0, 200_000],
		maxFocusChars: [0, 50_000],
		minimumNetGainTokens: [0, 1_000_000],
		estimationErrorTokens: [0, 1_000_000],
		wrapperTokens: [0, 1_000_000],
		fixedOverheadTokens: [0, 1_000_000],
		duplicatedTailTokens: [0, 1_000_000],
		maxCalls: [1, 64],
		maxMergeCalls: [0, 1],
		maxCompressions: [0, 1_000],
		compressionCount: [0, 100_000],
	};
	for (const [key, [min, max]] of Object.entries(integerSpecs)) {
		assertValid({ [key]: min }, key, min);
		assertValid({ [key]: max }, key, max);
		assertInvalid(`${key} below min`, { [key]: min - 1 });
		assertInvalid(`${key} above max`, { [key]: max + 1 });
		assertInvalid(`${key} non-integer`, { [key]: min + 0.5 });
		assertInvalid(`${key} string type`, { [key]: String(min) });
		assertInvalid(`${key} null type`, { [key]: null });
	}

	const numberSpecs = {
		maxCostUnits: [0, 1_000_000_000],
		costPerCall: [0, 1_000_000_000],
		maxElapsedMs: [1, 3_600_000],
		latencyPerCallMs: [1, 3_600_000],
	};
	for (const [key, [min, max]] of Object.entries(numberSpecs)) {
		const pair = key === "maxElapsedMs" ? { latencyPerCallMs: 1 } : {};
		assertValid({ ...pair, [key]: min }, key, min);
		assertValid({ ...pair, [key]: max }, key, max);
		assertValid({ ...pair, [key]: min + 0.5 }, key, min + 0.5);
		assertInvalid(`${key} below min`, { ...pair, [key]: min - 1 });
		assertInvalid(`${key} above max`, { ...pair, [key]: max + 1 });
		assertInvalid(`${key} string type`, { ...pair, [key]: String(min) });
		assertInvalid(`${key} null type`, { ...pair, [key]: null });
	}
	assertValid({ costPerCall: 1, maxCostUnits: 0 }, "maxCostUnits", 0);
	assertInvalid("maxElapsedMs without latency", { maxElapsedMs: 1000 });
	assertInvalid("maxElapsedMs with invalid latency", { maxElapsedMs: 1000, latencyPerCallMs: 0 });
	assertInvalid("maxElapsedMs with string latency", { maxElapsedMs: 1000, latencyPerCallMs: "100" });
	assertInvalid("costPerCall non-finite", '{"schemaVersion":1,"mode":"manual","costPerCall":1e309}');
	assertInvalid("maxCostUnits negative zero bound", { maxCostUnits: -0.001 });
	assertInvalid("maxElapsedMs fractional below min", { maxElapsedMs: 0.5, latencyPerCallMs: 1 });

	assertInvalid("nested adapter array", { adapter: [] });
	assertInvalid("nested adapter string", { adapter: "x" });
	assertInvalid("nested adapter null", { adapter: null });
	assertInvalid("ambiguous timeoutMs flat+nested", { timeoutMs: 1000, adapter: { timeoutMs: 2000 } });
	assertInvalid("ambiguous boolean flat+nested reverse", {
		adapter: { enableSegmented: true },
		enableSegmented: false,
	});
	assertInvalid("unknown reserveTokens key", { reserveTokens: 16_384 });
	assertInvalid("unknown root key with valid fields", { timeoutMs: 1000, unknownKey: true });
	assertInvalid("unknown nested key with valid fields", { adapter: { timeoutMs: 1000, unknownKey: true } });
	assertInvalid("json null root", "null");
	assertInvalid("json string root", '"manual"');
	assertInvalid("json number root", "1");
});

test("config explicit path contract: missing/invalid agentDir or filePath fails closed to off with warnings; getCompactionConfigPath rejects defaults", () => {
	const fx = fixture("config-paths-");
	const filePath = path.join(fx.agent, "compaction.json");
	writeCompactionConfig(fx.agent, { schemaVersion: 1, mode: "manual", adapter: { timeoutMs: 500 } });

	const badInputs = [
		["undefined input", undefined],
		["null input", null],
		["array input", []],
		["empty object", {}],
		["empty agentDir", { agentDir: "" }],
		["whitespace agentDir", { agentDir: "   " }],
		["non-string agentDir", { agentDir: 42 }],
		["null-byte agentDir", { agentDir: "bad\u0000path" }],
		["empty filePath", { filePath: "" }],
		["whitespace filePath", { filePath: "   " }],
		["non-string filePath", { filePath: 42 }],
		["null-byte filePath", { filePath: "bad\u0000path" }],
	];
	for (const [label, input] of badInputs) {
		const result =
			input === undefined ? configModule.loadCompactionConfig() : configModule.loadCompactionConfig(input);
		assert.equal(result.config.mode, "off", `${label}: fail-closed off`);
		assert.deepEqual(result.config.handledReasons, [], label);
		assert.equal(result.filePath, null, label);
		assert.equal(result.exists, false, label);
		assert.equal(result.missing, false, label);
		assert.deepEqual(result.explicitAdapterFields, [], label);
		assert.ok(result.warnings.length > 0, `${label}: warning expected`);
		assert.match(result.warnings[0], /agentDir or filePath must be an explicit non-empty path string/, label);
		assert.equal(configModule.configToAdapterOptions(result.config).enabled, false, label);
	}

	const byString = configModule.loadCompactionConfig(filePath);
	assert.equal(byString.config.mode, "manual");
	assert.deepEqual(byString.warnings, []);
	assert.equal(byString.filePath, filePath);
	assert.equal(byString.exists, true);
	assert.equal(byString.config.adapter.timeoutMs, 500);
	assert.equal(existsSync(filePath), true);

	const otherPath = path.join(fx.agent, "other.json");
	writeFileSync(otherPath, JSON.stringify({ schemaVersion: 1, mode: "auto" }), "utf8");
	const precedence = configModule.loadCompactionConfig({ agentDir: fx.agent, filePath: otherPath });
	assert.equal(precedence.config.mode, "auto");
	assert.equal(precedence.filePath, otherPath);
	assert.deepEqual(precedence.warnings, []);

	for (const bad of [undefined, "", "   ", null, 42, "bad\u0000path", {}, []]) {
		assert.throws(
			() => configModule.getCompactionConfigPath(bad),
			/agentDir must be an explicit non-empty path string/,
			`getCompactionConfigPath(${JSON.stringify(bad)}) must throw`,
		);
	}
	assert.equal(configModule.getCompactionConfigPath(fx.agent), filePath);

	for (const input of [
		{ mode: "manual" },
		{ mode: "manual", agentDir: "   " },
		{ mode: "manual", filePath: "" },
		{ mode: "manual", filePath: 42 },
	]) {
		const write = configModule.writeCompactionMode(input);
		assert.equal(write.ok, false, JSON.stringify(input));
		assert.equal(write.reason, "config-path-unavailable", JSON.stringify(input));
		assert.equal(write.filePath, null);
	}
	for (const input of [undefined, {}, { agentDir: "" }, { filePath: 42 }]) {
		const snap = configModule.readCompactionConfigRawSnapshot(input);
		assert.equal(snap.ok, false, JSON.stringify(input));
		assert.equal(snap.reason, "config-path-unavailable", JSON.stringify(input));
		assert.equal(snap.filePath, null);
	}
});

test("config write mode: 0600 atomic minimal create, preserve adapter fields, same-mode no rewrite, invalid/snapshot/failure rollback and temp cleanup", () => {
	const fx = fixture("config-write-");
	const configPath = path.join(fx.agent, "compaction.json");

	const missingSnap = configModule.readCompactionConfigRawSnapshot({ filePath: configPath });
	assert.deepEqual(missingSnap, { ok: true, filePath: configPath, exists: false, text: null });

	// Missing -> minimal strict file, 0600, atomic temp cleanup.
	const created = configModule.writeCompactionMode({ filePath: configPath, mode: "manual" });
	assert.equal(created.ok, true);
	assert.equal(created.changed, true);
	assert.equal(created.previousMode, "auto");
	assert.equal(created.mode, "manual");
	assert.equal(created.filePath, configPath);
	assert.deepEqual(created.warnings, []);
	assert.equal(existsSync(configPath), true);
	assert.equal(statSync(configPath).mode & 0o777, 0o600);
	assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")), { schemaVersion: 1, mode: "manual" });
	assert.deepEqual(listTempFiles(fx.agent), []);

	const existingSnap = configModule.readCompactionConfigRawSnapshot({ filePath: configPath });
	assert.equal(existingSnap.ok, true);
	assert.equal(existingSnap.exists, true);
	assert.equal(existingSnap.filePath, configPath);
	assert.equal(existingSnap.text, readFileSync(configPath, "utf8"));

	// Same mode -> changed:false and no rewrite/temp.
	const original = readFileSync(configPath, "utf8");
	{
		const result = configModule.writeCompactionMode({ filePath: configPath, mode: "manual" });
		assert.equal(result.ok, true);
		assert.equal(result.changed, false);
		assert.equal(result.previousMode, "manual");
		assert.equal(readFileSync(configPath, "utf8"), original);
		assert.deepEqual(listTempFiles(fx.agent), []);
	}

	// Preserve valid existing fields (including nested adapter) while changing only mode.
	writeFileSync(
		configPath,
		`${JSON.stringify(
			{
				schemaVersion: 1,
				mode: "manual",
				adapter: { includeThinking: true, timeoutMs: 500, maxOutputTokens: 2048 },
				enableSegmented: true,
			},
			null,
			2,
		)}\n`,
		"utf8",
	);
	{
		const before = JSON.parse(readFileSync(configPath, "utf8"));
		const result = configModule.writeCompactionMode({ filePath: configPath, mode: "auto" });
		assert.equal(result.ok, true);
		assert.equal(result.changed, true);
		assert.equal(result.previousMode, "manual");
		const written = JSON.parse(readFileSync(configPath, "utf8"));
		assert.equal(written.mode, "auto");
		assert.equal(written.schemaVersion, 1);
		assert.deepEqual(written.adapter, before.adapter);
		assert.equal(written.enableSegmented, true);
		assert.equal(statSync(configPath).mode & 0o777, 0o600);
		assert.deepEqual(listTempFiles(fx.agent), []);
		const loaded = configModule.loadCompactionConfig({ agentDir: fx.agent });
		assert.equal(loaded.config.mode, "auto");
		assert.deepEqual(loaded.warnings, []);
		assert.equal(loaded.config.adapter.timeoutMs, 500);
		assert.equal(loaded.config.adapter.enableSegmented, true);
	}

	writeFileSync(configPath, original, "utf8");

	// Invalid target mode -> refused before any path/write work.
	for (const input of [{ filePath: configPath, mode: "bogus" }, { filePath: configPath }, {}, undefined]) {
		const result = configModule.writeCompactionMode(input);
		assert.equal(result.ok, false, JSON.stringify(input));
		assert.equal(result.reason, "invalid-mode", JSON.stringify(input));
		assert.equal(result.filePath, null);
		assert.equal(readFileSync(configPath, "utf8"), original);
		assert.deepEqual(listTempFiles(fx.agent), []);
	}

	// Invalid existing config -> refuse without overwrite.
	for (const badText of [
		"{ not json",
		JSON.stringify({ schemaVersion: 1, mode: "manual", unknownKey: true }),
		JSON.stringify({ schemaVersion: 2, mode: "manual" }),
	]) {
		writeFileSync(configPath, badText, "utf8");
		const result = configModule.writeCompactionMode({ filePath: configPath, mode: "auto" });
		assert.equal(result.ok, false, badText);
		assert.equal(result.reason, "invalid-existing-config", badText);
		assert.ok(result.warnings.length > 0, badText);
		assert.equal(readFileSync(configPath, "utf8"), badText);
		assert.deepEqual(listTempFiles(fx.agent), []);
	}
	writeFileSync(configPath, original, "utf8");

	// Invalid expectedSnapshot shapes -> refused without overwrite.
	for (const badSnapshot of [
		null,
		[],
		{},
		{ exists: "yes", text: null },
		{ exists: true },
		{ exists: true, text: 123 },
		{ exists: false, text: "x" },
	]) {
		const result = configModule.writeCompactionMode({
			filePath: configPath,
			mode: "auto",
			expectedSnapshot: badSnapshot,
		});
		assert.equal(result.ok, false, JSON.stringify(badSnapshot));
		assert.equal(result.reason, "invalid-expected-snapshot", JSON.stringify(badSnapshot));
		assert.equal(result.filePath, configPath);
		assert.equal(readFileSync(configPath, "utf8"), original);
		assert.deepEqual(listTempFiles(fx.agent), []);
	}

	// Stale expected snapshot (external edit during confirm) -> rejected, external content preserved.
	{
		const captured = configModule.readCompactionConfigRawSnapshot({ filePath: configPath });
		const external = `${JSON.stringify({ schemaVersion: 1, mode: "auto", includeThinking: true }, null, 2)}\n`;
		writeFileSync(configPath, external, "utf8");
		const result = configModule.writeCompactionMode({
			filePath: configPath,
			mode: "manual",
			expectedSnapshot: { exists: captured.exists, text: captured.text },
		});
		assert.equal(result.ok, false);
		assert.equal(result.reason, "config-changed-during-write");
		assert.equal(readFileSync(configPath, "utf8"), external, "external edit must not be overwritten");
		assert.deepEqual(listTempFiles(fx.agent), []);

		// Matching expected snapshot succeeds when the on-disk content still matches.
		const matching = configModule.readCompactionConfigRawSnapshot({ filePath: configPath });
		const updated = configModule.writeCompactionMode({
			filePath: configPath,
			mode: "manual",
			expectedSnapshot: { exists: matching.exists, text: matching.text },
		});
		assert.equal(updated.ok, true);
		assert.equal(updated.changed, true);
		assert.equal(updated.previousMode, "auto");
		assert.equal(JSON.parse(readFileSync(configPath, "utf8")).mode, "manual");
	}
	writeFileSync(configPath, original, "utf8");

	// Write failure (open succeeds, write throws ENOSPC) -> owned temp cleaned, original untouched.
	{
		const result = configModule.writeCompactionMode({
			filePath: configPath,
			mode: "auto",
			fsOps: {
				writeFileSync: () => {
					const error = new Error("simulated ENOSPC while writing temp");
					error.code = "ENOSPC";
					throw error;
				},
			},
		});
		assert.equal(result.ok, false);
		assert.equal(result.reason, "write-failed");
		assert.equal(readFileSync(configPath, "utf8"), original);
		assert.deepEqual(listTempFiles(fx.agent), [], "temp file must be cleaned after write failure");
	}

	// Rename failure -> owned temp cleaned, original untouched.
	{
		const result = configModule.writeCompactionMode({
			filePath: configPath,
			mode: "auto",
			fsOps: {
				renameSync: () => {
					throw new Error("simulated rename failure");
				},
			},
		});
		assert.equal(result.ok, false);
		assert.equal(result.reason, "rename-failed");
		assert.equal(readFileSync(configPath, "utf8"), original);
		assert.deepEqual(listTempFiles(fx.agent), [], "temp file must be cleaned after rename failure");
	}

	// External edit between temp write and rename (injected closeSync) -> re-read detects change.
	{
		const external = `${JSON.stringify({ schemaVersion: 1, mode: "auto", external: true }, null, 2)}\n`;
		let mutated = false;
		const result = configModule.writeCompactionMode({
			filePath: configPath,
			mode: "auto",
			fsOps: {
				closeSync: (fd) => {
					fsCloseSync(fd);
					if (!mutated) {
						mutated = true;
						writeFileSync(configPath, external, "utf8");
					}
				},
			},
		});
		assert.equal(mutated, true);
		assert.equal(result.ok, false);
		assert.equal(result.reason, "config-changed-during-write");
		assert.equal(readFileSync(configPath, "utf8"), external);
		assert.deepEqual(listTempFiles(fx.agent), [], "temp cleaned after changed-before-rename");
		assert.equal(statSync(configPath).isFile(), true);
	}

	// Missing parent directory is never auto-created.
	{
		const missingDir = path.join(fx.base, "missing-dir");
		const target = path.join(missingDir, "compaction.json");
		const result = configModule.writeCompactionMode({ filePath: target, mode: "manual" });
		assert.equal(result.ok, false);
		assert.equal(result.reason, "write-failed");
		assert.equal(result.filePath, target);
		assert.equal(existsSync(missingDir), false);
	}

	// Directory path read/write failures are fail-closed.
	{
		const blockedPath = path.join(fx.agent, "blocked-config");
		mkdirSync(blockedPath, { recursive: true });
		const snap = configModule.readCompactionConfigRawSnapshot({ filePath: blockedPath });
		assert.equal(snap.ok, false);
		assert.equal(snap.reason, "config-read-failed");
		assert.equal(snap.filePath, blockedPath);
		const write = configModule.writeCompactionMode({ filePath: blockedPath, mode: "manual" });
		assert.equal(write.ok, false);
		assert.equal(write.reason, "config-read-failed");
		assert.equal(write.filePath, blockedPath);
	}
});

test("configToAdapterOptions derives enabled/handledReasons/defaults and maxOutputTokensExplicit; mode helpers and constants", () => {
	assert.equal(configModule.COMPACTION_CONFIG_FILE_NAME, "compaction.json");
	assert.equal(configModule.COMPACTION_CONFIG_SCHEMA_VERSION, 1);
	assert.deepEqual([...configModule.COMPACTION_MODES], ["off", "manual", "auto"]);
	assert.deepEqual([...configModule.COMPACTION_HANDLED_REASONS], ["manual", "threshold", "overflow"]);
	assert.deepEqual(configModule.getHandledReasonsForMode("manual"), ["manual"]);
	assert.deepEqual(configModule.getHandledReasonsForMode("auto"), ["manual", "threshold", "overflow"]);
	assert.deepEqual(configModule.getHandledReasonsForMode("off"), []);
	assert.deepEqual(configModule.getHandledReasonsForMode("bogus"), []);
	assert.deepEqual(configModule.getHandledReasonsForMode(undefined), []);

	const adapterDefaults = configModule.COMPACTION_ADAPTER_CONFIG_DEFAULTS;
	const fallback = configModule.configToAdapterOptions(null);
	assert.equal(fallback.enabled, false);
	assert.deepEqual(fallback.handledReasons, []);
	assert.equal(fallback.includeThinking, true);
	assert.equal(fallback.maxOutputTokens, 16_384);
	assert.equal(fallback.timeoutMs, 300_000);
	assert.equal(fallback.maxOutputTokensExplicit, false);

	const invalidMode = configModule.configToAdapterOptions({ mode: "always", adapter: { ...adapterDefaults } });
	assert.equal(invalidMode.enabled, false);
	assert.deepEqual(invalidMode.handledReasons, []);

	const manual = configModule.configToAdapterOptions({ mode: "manual", adapter: { ...adapterDefaults } });
	assert.equal(manual.enabled, true);
	assert.deepEqual(manual.handledReasons, ["manual"]);
	assert.equal(manual.maxOutputTokens, 16_384);
	assert.equal(manual.timeoutMs, 300_000);
	assert.equal(manual.maxOutputTokensExplicit, false);

	const auto = configModule.configToAdapterOptions({ mode: "auto", adapter: { ...adapterDefaults } });
	assert.equal(auto.enabled, true);
	assert.deepEqual(auto.handledReasons, ["manual", "threshold", "overflow"]);
	assert.equal(auto.maxOutputTokensExplicit, false);

	const off = configModule.configToAdapterOptions({ mode: "off", adapter: { ...adapterDefaults } });
	assert.equal(off.enabled, false);
	assert.deepEqual(off.handledReasons, []);

	// Without explicitAdapterFields, a non-default adapter value is treated as explicit.
	const nonDefault = configModule.configToAdapterOptions({
		mode: "manual",
		adapter: { ...adapterDefaults, maxOutputTokens: 2048 },
	});
	assert.equal(nonDefault.maxOutputTokens, 2048);
	assert.equal(nonDefault.maxOutputTokensExplicit, true);
	const sameAsDefaultValue = configModule.configToAdapterOptions({
		mode: "manual",
		adapter: { ...adapterDefaults, maxOutputTokens: 16_384 },
	});
	assert.equal(sameAsDefaultValue.maxOutputTokensExplicit, false);

	// With explicitAdapterFields supplied, it is authoritative.
	const explicitFields = configModule.configToAdapterOptions(
		{ mode: "manual", adapter: { ...adapterDefaults, maxOutputTokens: 16_384 } },
		{ explicitAdapterFields: ["maxOutputTokens"] },
	);
	assert.equal(explicitFields.maxOutputTokensExplicit, true);
	const nonExplicitFields = configModule.configToAdapterOptions(
		{ mode: "manual", adapter: { ...adapterDefaults, maxOutputTokens: 2048 } },
		{ explicitAdapterFields: [] },
	);
	assert.equal(nonExplicitFields.maxOutputTokens, 2048);
	assert.equal(nonExplicitFields.maxOutputTokensExplicit, false);

	// loadCompactionConfig exposes explicitAdapterFields for the loaded adapter overrides.
	const fx = fixture("config-explicit-fields-");
	writeCompactionConfig(fx.agent, {
		schemaVersion: 1,
		mode: "manual",
		adapter: { maxOutputTokens: 16_384, timeoutMs: 500 },
	});
	const loaded = configModule.loadCompactionConfig({ agentDir: fx.agent });
	assert.deepEqual(loaded.warnings, []);
	assert.deepEqual([...loaded.explicitAdapterFields].sort(), ["maxOutputTokens", "timeoutMs"]);
	const loadedOptions = configModule.configToAdapterOptions(loaded.config, {
		explicitAdapterFields: loaded.explicitAdapterFields,
	});
	assert.equal(loadedOptions.maxOutputTokensExplicit, true);
	assert.equal(loadedOptions.timeoutMs, 500);
});
