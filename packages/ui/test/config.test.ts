import assert from "node:assert/strict";
import { test } from "node:test";
import {
	configsEqual,
	createDefaultPhysgoUiConfig,
	DEFAULT_PHYSGO_UI_CONFIG,
	parsePhysgoUiConfig,
	serializePhysgoUiConfig,
	validatePhysgoUiConfig,
	withLanguage,
	withTheme,
} from "../src/config.ts";

test("defaults are version 1, warm-clay dark, language auto", () => {
	const defaults = {
		version: 1,
		theme: { family: "warm-clay", appearance: "dark" },
		language: "auto",
	};
	const first = createDefaultPhysgoUiConfig();
	const second = createDefaultPhysgoUiConfig();
	assert.deepEqual(first, defaults);
	assert.deepEqual(DEFAULT_PHYSGO_UI_CONFIG, defaults);
	assert.notEqual(first, second);
	assert.notEqual(first.theme, second.theme);
	assert.ok(Object.isFrozen(DEFAULT_PHYSGO_UI_CONFIG));
});

test("parse accepts a valid config and serialization roundtrips", () => {
	const input = {
		version: 1,
		theme: { family: "mist-blue", appearance: "light" },
		language: "zh",
	};
	const parsed = parsePhysgoUiConfig(input);
	assert.deepEqual(parsed.errors, []);
	assert.equal(parsed.recovered, false);
	assert.deepEqual(parsed.config, input);

	const text = serializePhysgoUiConfig(parsed.config);
	assert.equal(text, `${JSON.stringify(input, null, 2)}\n`);
	assert.equal(text.includes("\r"), false);

	const reparsed = parsePhysgoUiConfig(JSON.parse(text));
	assert.deepEqual(reparsed.errors, []);
	assert.equal(configsEqual(reparsed.config, parsed.config), true);
	assert.notEqual(configsEqual(reparsed.config, createDefaultPhysgoUiConfig()), true);
});

test("serialization is stable, 2-space, newline-terminated, and drops unknown fields", () => {
	const defaults = createDefaultPhysgoUiConfig();
	assert.equal(
		serializePhysgoUiConfig(defaults),
		'{\n  "version": 1,\n  "theme": {\n    "family": "warm-clay",\n    "appearance": "dark"\n  },\n  "language": "auto"\n}\n',
	);

	const withExtras = parsePhysgoUiConfig({
		language: "en",
		extra: true,
		theme: { appearance: "light", family: "sakura", junk: 1 },
		version: 1,
		futureField: { nested: true },
	});
	assert.deepEqual(withExtras.errors, []);
	assert.deepEqual(Object.keys(withExtras.config), ["version", "theme", "language"]);
	assert.deepEqual(Object.keys(withExtras.config.theme), ["family", "appearance"]);
	const serialized = serializePhysgoUiConfig(withExtras.config);
	assert.equal(serialized.includes("extra"), false);
	assert.equal(serialized.includes("futureField"), false);
	assert.equal(serialized, serializePhysgoUiConfig(JSON.parse(serialized)));
});

test("parse handles non-object input without throwing", () => {
	for (const raw of [null, "text", 42, true, [], undefined]) {
		const result = parsePhysgoUiConfig(raw);
		assert.equal(result.recovered, true, String(raw));
		assert.equal(result.errors.length, 1, String(raw));
		assert.match(result.errors[0], /expected a JSON object/);
		assert.deepEqual(result.config, createDefaultPhysgoUiConfig());
	}
});

test("parse falls back invalid fields with diagnostics while preserving valid ones", () => {
	const result = parsePhysgoUiConfig({
		version: 2,
		theme: { family: "graphite-lavender", appearance: "neon" },
		language: "fr",
		futureField: { anything: true },
	});
	assert.equal(result.recovered, true);
	assert.deepEqual(result.config, {
		version: 1,
		theme: { family: "graphite-lavender", appearance: "dark" },
		language: "auto",
	});
	assert.ok(result.errors.some((e) => e.startsWith("version:")));
	assert.ok(result.errors.some((e) => e.startsWith("theme.appearance:")));
	assert.ok(result.errors.some((e) => e.startsWith("language:")));
	assert.equal(
		result.errors.some((e) => e.includes("futureField")),
		false,
	);

	const missingTheme = parsePhysgoUiConfig({ version: 1, language: "en" });
	assert.equal(missingTheme.recovered, true);
	assert.deepEqual(missingTheme.config.theme, { family: "warm-clay", appearance: "dark" });
	assert.equal(missingTheme.config.language, "en");
	assert.ok(missingTheme.errors.some((e) => e.startsWith("theme:")));
});

test("system-adaptive and unknown theme families are rejected with explicit diagnostics", () => {
	for (const bad of ["system-adaptive", "unknown-theme"]) {
		const result = parsePhysgoUiConfig({
			version: 1,
			theme: { family: bad, appearance: "light" },
			language: "zh",
		});
		assert.equal(result.recovered, true, bad);
		assert.deepEqual(result.config.theme, { family: "warm-clay", appearance: "light" });
		assert.ok(
			result.errors.some((e) => e.startsWith("theme.family:")),
			bad,
		);
		if (bad === "system-adaptive") {
			assert.match(result.errors.join(" "), /not selectable and cannot be persisted/);
		}
	}
});

test("withTheme/withLanguage are pure, validate, and reject illegal values", () => {
	const base = createDefaultPhysgoUiConfig();
	const themed = withTheme(base, { family: "sakura", appearance: "light" });
	assert.deepEqual(themed, {
		version: 1,
		theme: { family: "sakura", appearance: "light" },
		language: "auto",
	});
	assert.deepEqual(base, createDefaultPhysgoUiConfig());

	const keptAppearance = withTheme(themed, { family: "mist-blue" });
	assert.deepEqual(keptAppearance.theme, { family: "mist-blue", appearance: "light" });
	const withLang = withLanguage(themed, "en");
	assert.equal(withLang.language, "en");
	assert.deepEqual(themed.theme, { family: "sakura", appearance: "light" });

	assert.throws(
		() => withTheme(base, { family: "system-adaptive" } as never),
		/not selectable and cannot be persisted/,
	);
	assert.throws(() => withTheme(base, { family: "unknown" } as never), /invalid theme family/);
	assert.throws(() => withTheme(base, { family: "sakura", appearance: "sepia" } as never), /invalid theme appearance/);
	assert.throws(() => withTheme(base, null as never), /invalid theme update/);
	assert.throws(() => withLanguage(base, "fr" as never), /invalid language setting/);
	assert.throws(() => withTheme({ ...base, version: 2 as never }, { family: "sakura" }), /invalid physgo-ui config/);

	assert.equal(configsEqual(base, createDefaultPhysgoUiConfig()), true);
	assert.equal(configsEqual(base, themed), false);
});

test("serializePhysgoUiConfig refuses invalid configs and validate returns diagnostics", () => {
	const base = createDefaultPhysgoUiConfig();
	for (const bad of [
		{ ...base, version: 2 },
		{ ...base, theme: { family: "system-adaptive", appearance: "dark" } },
		{ ...base, language: "fr" },
		null,
	]) {
		assert.throws(() => serializePhysgoUiConfig(bad as never), /invalid physgo-ui config/);
	}
	assert.deepEqual(validatePhysgoUiConfig(base), []);
	const errors = validatePhysgoUiConfig({
		version: 1,
		theme: { family: "unknown", appearance: "dark" },
		language: "auto",
	});
	assert.ok(errors.length > 0);
});
