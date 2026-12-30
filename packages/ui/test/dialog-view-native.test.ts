import assert from "node:assert/strict";
import { test } from "node:test";
import { isPointerInertDock, renderDock } from "../src/dialog-view-native.ts";
import { stripAnsi, visibleWidth } from "../src/text.ts";
import { getThemePalette } from "../src/themes.ts";

const tokens = getThemePalette("warm-clay", "dark").tokens;

test("approval dock is pointer-inert, has no option hits, and shows keyboard hint", () => {
	const out = renderDock(
		{
			kind: "approval",
			title: "权限 · 单次授权",
			progress: { current: 1, total: 1 },
			body: "写入 notes.md",
			options: [
				{ id: "allow", label: "允许", marker: "single", selected: true, focused: true },
				{ id: "deny", label: "拒绝", marker: "single" },
				{ id: "other", label: "其他（补充说明）", marker: "other" },
			],
		},
		60,
		{ locale: "zh", tokens },
	);
	assert.equal(out.pointerInert, true);
	assert.equal(isPointerInertDock("approval"), true);
	assert.equal(out.optionHits.length, 0);
	assert.equal(out.contentTruncated, false);
	assert.ok(out.lines.every((l) => visibleWidth(l) <= 60));
	assert.ok(out.plainLines.every((l) => visibleWidth(l) <= 60));
	const plain = out.plainLines.join("\n");
	assert.match(plain, /权限 · 单次授权/);
	assert.match(plain, /1\/1/);
	assert.match(plain, /❯ ● 允许/);
	assert.match(plain, /○ 拒绝/);
	assert.match(plain, /✎ 其他/);
	assert.match(plain, /↑↓ 选择 · Enter 确认 · Esc 取消 · Tab 补充说明/);
});

test("confirm dock is pointer-inert; question/settings/picker allow selection hits", () => {
	assert.equal(isPointerInertDock("confirm"), true);
	assert.equal(isPointerInertDock("question"), false);
	assert.equal(isPointerInertDock("settings"), false);
	assert.equal(isPointerInertDock("picker"), false);

	const confirm = renderDock(
		{
			kind: "confirm",
			title: "确认压缩",
			body: "128k → 45k",
			options: [
				{ id: "yes", label: "确认", focused: true },
				{ id: "no", label: "取消" },
			],
		},
		50,
		{ locale: "zh", tokens },
	);
	assert.equal(confirm.pointerInert, true);
	assert.equal(confirm.optionHits.length, 0);

	const question = renderDock(
		{
			kind: "question",
			title: "问题 1/2",
			body: "选哪个方案？",
			options: [
				{ id: "a", label: "方案 A", marker: "single", selected: true, focused: true, description: "第一行说明" },
				{ id: "b", label: "方案 B", marker: "single" },
			],
		},
		60,
		{ locale: "zh", tokens },
	);
	assert.equal(question.pointerInert, false);
	assert.equal(question.optionHits.length, 2);
	assert.ok(question.optionHits.every((h) => h.y >= 0 && h.y < question.lines.length));
	assert.match(question.plainLines.join("\n"), /❯ ● 方案 A/);
	assert.match(question.plainLines.join("\n"), /第一行说明/);
	assert.match(question.plainLines.join("\n"), /Space 勾选/);

	for (const kind of ["settings", "picker"] as const) {
		const out = renderDock(
			{
				kind,
				title: "选择",
				options: [
					{ id: "first", label: "第一项", focused: true },
					{ id: "second", label: "第二项" },
				],
			},
			50,
			{ locale: "zh", tokens },
		);
		assert.equal(out.pointerInert, false);
		assert.equal(out.optionHits.length, 2);
		assert.ok(out.optionHits.every((h) => h.y >= 0 && h.y < out.lines.length));
	}
});

test("dock editor and truncation honesty", () => {
	const editor = renderDock(
		{
			kind: "approval",
			title: "其他说明",
			editor: { label: "补充说明", value: "仅本次", error: "不能为空", hint: "Enter 提交" },
		},
		50,
		{ locale: "zh", tokens },
	);
	assert.match(editor.plainLines.join("\n"), /补充说明/);
	assert.match(editor.plainLines.join("\n"), /仅本次▏/);
	assert.match(editor.plainLines.join("\n"), /不能为空/);
	assert.match(editor.plainLines.join("\n"), /Enter 提交/);

	const truncated = renderDock(
		{
			kind: "approval",
			title: "审批",
			body: "line1\nline2\nline3\nline4",
			maxBodyLines: 2,
			options: [{ id: "y", label: "允许" }],
		},
		50,
		{ locale: "zh", tokens },
	);
	assert.equal(truncated.contentTruncated, true);
	assert.match(truncated.plainLines.join("\n"), /还有 2 行/);
	assert.match(truncated.plainLines.join("\n"), /内容未完整显示，无法确认/);
	assert.ok(truncated.lines.every((l) => visibleWidth(l) <= 50));
});

test("truncation warning appears only for approval/confirm and can be disabled by enough lines", () => {
	const compact = renderDock(
		{
			kind: "question",
			title: "问题",
			body: "line1\nline2\nline3",
			maxBodyLines: 1,
		},
		40,
		{ locale: "zh", tokens },
	);
	assert.equal(compact.contentTruncated, true);
	assert.match(compact.plainLines.join("\n"), /还有 2 行/);
	assert.doesNotMatch(compact.plainLines.join("\n"), /内容未完整显示/);

	const exact = renderDock({ kind: "confirm", title: "确认", body: "line1\nline2", maxBodyLines: 2 }, 40, {
		locale: "zh",
		tokens,
	});
	assert.equal(exact.contentTruncated, false);
	assert.doesNotMatch(exact.plainLines.join("\n"), /还有 \d+ 行/);

	const zero = renderDock({ kind: "confirm", title: "确认", body: "line1\nline2", maxBodyLines: 0 }, 40, {
		locale: "zh",
		tokens,
	});
	assert.equal(zero.contentTruncated, true);
	assert.match(zero.plainLines.join("\n"), /还有 2 行/);
	assert.match(zero.plainLines.join("\n"), /内容未完整显示/);
});

test("error, warning, and explicit hint render at bounded width", () => {
	const out = renderDock(
		{
			kind: "approval",
			title: "审批",
			warning: "注意：不可恢复",
			error: "提交失败",
			hint: "Alt+Enter 重试 · Esc 关闭",
		},
		36,
		{ locale: "zh", tokens },
	);
	const plain = out.plainLines.join("\n");
	assert.match(plain, /注意：不可恢复/);
	assert.match(plain, /提交失败/);
	assert.match(plain, /Alt\+Enter 重试 · Esc 关闭/);
	assert.ok(out.lines.every((l) => visibleWidth(l) <= 36));
	assert.ok(out.plainLines.every((l) => visibleWidth(l) <= 36));
	assert.ok(out.lines.some((l) => stripAnsi(l).includes("提交失败")));
});

test("option markers, focused prefix, disabled options, descriptions, and hit map", () => {
	const out = renderDock(
		{
			kind: "picker",
			title: "选择",
			options: [
				{ id: "multi-on", label: "多选开", marker: "multi", selected: true, focused: true },
				{ id: "multi-off", label: "多选关", marker: "multi", selected: false },
				{ id: "plain", label: "普通", marker: "none" },
				{ id: "off", label: "禁用项", disabled: true },
				{ id: "with-desc", label: "带说明", description: "说明文本" },
			],
		},
		48,
		{ locale: "zh", tokens },
	);
	const plain = out.plainLines;
	const all = plain.join("\n");
	assert.match(all, /❯ \[x\] 多选开/);
	assert.match(all, /\[ \] 多选关/);
	assert.match(all, / {2}普通/);
	assert.match(all, /禁用项/);
	assert.match(all, /说明文本/);
	assert.ok(out.lines.every((l) => visibleWidth(l) <= 48));

	assert.deepEqual(
		out.optionHits.map((h) => h.id),
		["multi-on", "multi-off", "plain", "with-desc"],
	);
	for (const hit of out.optionHits) {
		assert.equal(hit.start, 0);
		assert.ok(hit.end > 0 && hit.end <= 48);
		assert.ok(hit.y >= 0 && hit.y < plain.length);
	}
	assert.ok(plain[out.optionHits[0]!.y]!.includes("多选开"));
	assert.ok(plain[out.optionHits[1]!.y]!.includes("多选关"));
	assert.ok(plain[out.optionHits[2]!.y]!.includes("普通"));
});

test("width clamping and narrow layouts keep every line within width", () => {
	for (const width of [1, 2, 3, 5, 10, 20]) {
		const out = renderDock(
			{
				kind: "question",
				title: "一个非常非常长的标题",
				progress: { current: 12, total: 99 },
				body: "第一行内容很长很长很长\n第二行",
				warning: "警告内容很长",
				options: [
					{ id: "a", label: "选项很长很长很长", focused: true, description: "描述也很长" },
					{ id: "b", label: "选择 B" },
				],
				editor: { label: "编辑器", value: "值", error: "错误", hint: "提示" },
				error: "错误信息",
				hint: "提示信息",
			},
			width,
			{ locale: "zh", tokens },
		);
		assert.ok(
			out.lines.every((l) => visibleWidth(l) <= width),
			`line exceeded width ${width}`,
		);
		assert.ok(
			out.plainLines.every((l) => visibleWidth(l) <= width),
			`plain line exceeded width ${width}`,
		);
		assert.ok(out.optionHits.every((h) => h.end <= width));
	}

	const coerced = renderDock({ kind: "settings", title: "x", options: [{ id: "a", label: "y" }] }, -5, {
		locale: "zh",
		tokens,
	});
	assert.ok(coerced.lines.every((l) => visibleWidth(l) <= 1));
	assert.ok(coerced.optionHits.every((h) => h.end <= 1));
});

test("locale-specific defaults and progress rule are rendered", () => {
	const en = renderDock(
		{
			kind: "question",
			title: "Question",
			progress: { current: 2, total: 3 },
			body: "Choose one",
			options: [{ id: "a", label: "A", marker: "multi", selected: true, focused: true }],
		},
		60,
		{ locale: "en", tokens },
	);
	const plain = en.plainLines.join("\n");
	assert.match(plain, /Question/);
	assert.match(plain, /2\/3/);
	assert.match(plain, /Choose one/);
	assert.match(plain, /↑↓ select · Space toggle · Enter confirm · Esc cancel/);

	const zhPicker = renderDock(
		{ kind: "picker", title: "选择", options: [{ id: "a", label: "A", focused: true }] },
		50,
		{ locale: "zh", tokens },
	);
	assert.match(zhPicker.plainLines.join("\n"), /↑↓ 选择 · Enter 确认 · Esc 取消/);
});
