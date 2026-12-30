import assert from "node:assert/strict";
import { test } from "node:test";
import { renderOverlay } from "../src/overlay.ts";
import { renderPicker, renderSettings } from "../src/picker-view.ts";
import { visibleWidth } from "../src/text.ts";
import { resolveThemeTokens } from "../src/themes.ts";

const tokens = resolveThemeTokens("warm-clay", "dark");

test("overlay frame clips scroll window honestly and reports scroll bounds", () => {
	const lines = Array.from({ length: 10 }, (_, index) => `content-${index}`);
	const out = renderOverlay(
		{ title: "Subagent 详情", subtitle: "worker-1 · 运行中", lines, height: 8, scrollOffset: 2 },
		50,
		{ locale: "zh", tokens },
	);
	assert.ok(out.lines.every((line) => visibleWidth(line) <= 50));
	assert.equal(out.totalContentLines, 10);
	assert.equal(out.scrollOffset, 2);
	assert.equal(out.maxScrollOffset, 5);
	assert.equal(out.contentStartY, 2);
	assert.equal(out.visibleContentLines, 3);
	const plain = out.plainLines.join("\n");
	assert.match(plain, /Subagent 详情/);
	assert.match(plain, /worker-1 · 运行中/);
	assert.match(plain, /还有 2 行/);
	assert.match(plain, /还有 5 行/);
	assert.match(plain, /content-2/);
	assert.match(plain, /content-4/);
	assert.match(plain, /↑↓ 滚动 · Esc 返回/);
	assert.doesNotMatch(plain, /content-0/);
	assert.doesNotMatch(plain, /content-5/);
	const clamped = renderOverlay({ title: "T", lines, height: 8, scrollOffset: 999 }, 50, { locale: "zh", tokens });
	assert.equal(clamped.scrollOffset, 4);
	assert.equal(clamped.maxScrollOffset, 4);
	assert.equal(clamped.visibleContentLines, 5);
	assert.match(clamped.plainLines.join("\n"), /content-4/);
	assert.match(clamped.plainLines.join("\n"), /content-8/);
	assert.doesNotMatch(clamped.plainLines.join("\n"), /content-3/);
	assert.doesNotMatch(clamped.plainLines.join("\n"), /content-9/);
});

test("picker filters/scrolls/hits and settings uses shared renderer", () => {
	const items = Array.from({ length: 12 }, (_, index) => ({
		id: `i${index}`,
		label: `Item ${index}`,
		value: index % 2 ? "on" : "off",
	}));
	const out = renderPicker(
		{
			title: "选择主题",
			items,
			selectedIndex: 6,
			filter: "item",
			maxVisible: 5,
			hint: "↑↓ 选择 · Enter 确认 · Esc 取消",
		},
		40,
		{ locale: "zh", tokens },
	);
	assert.ok(out.lines.every((line) => visibleWidth(line) <= 40));
	assert.equal(out.totalCount, 12);
	assert.equal(out.visibleCount, 5);
	assert.deepEqual(out.hits, [
		{ id: "i4", y: 2 },
		{ id: "i5", y: 3 },
		{ id: "i6", y: 4 },
		{ id: "i7", y: 5 },
		{ id: "i8", y: 6 },
	]);
	for (const hit of out.hits) {
		assert.match(out.plainLines[hit.y] ?? "", new RegExp(`Item ${hit.id.slice(1)}`));
	}
	assert.ok(out.plainLines.join("\n").includes("Item 6"));
	assert.ok(out.plainLines.join("\n").includes("(7/12)"));
	const withDisabled = renderPicker(
		{
			title: "选择",
			items: [
				{ id: "a", label: "A" },
				{ id: "b", label: "B", disabled: true },
				{ id: "c", label: "C" },
			],
		},
		30,
		{ locale: "zh", tokens },
	);
	assert.deepEqual(withDisabled.hits, [
		{ id: "a", y: 1 },
		{ id: "c", y: 3 },
	]);
	assert.match(withDisabled.plainLines[2] ?? "", /B/);
	const filtered = renderPicker({ title: "选择", items, selectedIndex: 0, filter: "Item 11" }, 40, {
		locale: "zh",
		tokens,
	});
	assert.equal(filtered.totalCount, 1);
	assert.match(filtered.plainLines.join("\n"), /Item 11/);
	const noMatch = renderPicker({ title: "选择", items, filter: "zzz" }, 40, { locale: "zh", tokens });
	assert.match(noMatch.plainLines.join("\n"), /无匹配项/);
	const settings = renderSettings(
		{
			title: "设置",
			items: [
				{ id: "theme", label: "主题", value: "warm-clay" },
				{ id: "lang", label: "语言", value: "auto" },
			],
			selectedIndex: 0,
		},
		40,
		{ locale: "zh", tokens },
	);
	assert.match(settings.plainLines.join("\n"), /❯ 主题 {2}warm-clay/);
	assert.match(settings.plainLines.join("\n"), /↑↓ 选择/);
});
