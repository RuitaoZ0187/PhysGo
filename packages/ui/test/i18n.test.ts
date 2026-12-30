import assert from "node:assert/strict";
import { test } from "node:test";
import {
	BASE_CATALOGS,
	createI18n,
	extractPlaceholders,
	formatMessage,
	normalizeLocaleSetting,
	resolveLocale,
	validateCatalogs,
} from "../src/i18n.ts";

test("base zh/en catalogs have identical keys and placeholders", () => {
	const result = validateCatalogs(BASE_CATALOGS);
	assert.deepEqual(result.errors, []);
	assert.equal(result.ok, true);
	for (const key of Object.keys(BASE_CATALOGS.zh)) assert.ok(key in BASE_CATALOGS.en, key);
});

test("catalog validation reports missing keys and placeholder mismatch", () => {
	const broken = {
		zh: { "a.key": "你好 {name}", "only.zh": "x" },
		en: { "a.key": "Hello {who}" },
	};
	const result = validateCatalogs(broken);
	assert.equal(result.ok, false);
	assert.ok(result.errors.some((e) => e.includes("missing en key: only.zh")));
	assert.ok(result.errors.some((e) => e.includes("placeholder mismatch for a.key")));
});

test("createI18n translates, interpolates, and falls back to the key", () => {
	const zh = createI18n("zh");
	const en = createI18n("en");
	assert.equal(zh.t("jobs.activity", { count: 2 }), "后台 2 运行中");
	assert.equal(en.t("jobs.activity", { count: 2 }), "2 background running");
	for (const ui of [zh, en]) {
		assert.equal(ui.t("tab.discuss"), "Chat");
		assert.match(ui.t("discuss.threads", { count: 3 }), /^Chat .*3/);
		assert.doesNotMatch(ui.t("discuss.create_failed", { error: "offline" }), /discuss/i);
	}
	assert.equal(en.t("missing.key"), "missing.key");
	assert.equal(zh.has("status.running"), true);
	assert.equal(zh.has("missing.key"), false);
	assert.deepEqual(extractPlaceholders("x {count} y {name} z {count}"), ["count", "name"]);
	assert.equal(formatMessage("hi {name}", { name: "A" }), "hi A");
});

test("feature catalogs can extend base and must keep parity", () => {
	const extra = {
		zh: { "permission.title": "权限" },
		en: { "permission.title": "Permission" },
	};
	const i18n = createI18n("zh", extra);
	assert.equal(i18n.t("permission.title"), "权限");
	assert.equal(i18n.t("tab.context"), "上下文");
	assert.equal(validateCatalogs(i18n.catalogs).ok, true);
});

test("locale setting resolution supports explicit, auto from env, and zh default", () => {
	assert.equal(normalizeLocaleSetting("en"), "en");
	assert.equal(normalizeLocaleSetting("zh"), "zh");
	assert.equal(normalizeLocaleSetting("auto"), "auto");
	assert.equal(normalizeLocaleSetting("fr"), "auto");
	assert.equal(resolveLocale("zh", { LANG: "en_US.UTF-8" }), "zh");
	assert.equal(resolveLocale("en", { LANG: "zh_CN.UTF-8" }), "en");
	assert.equal(resolveLocale("auto", { LANG: "en_US.UTF-8" }), "en");
	assert.equal(resolveLocale("auto", { LANG: "zh_CN.UTF-8" }), "zh");
	assert.equal(resolveLocale("auto", { LC_ALL: "en_GB.UTF-8", LANG: "zh_CN.UTF-8" }), "en");
	assert.equal(resolveLocale("auto", { LANG: "C" }), "zh");
	assert.equal(resolveLocale(undefined, {}), "zh");
});
