import assert from "node:assert/strict";
import { test } from "node:test";
import { formatActivity } from "../src/activity.ts";
import { visibleWidth } from "../src/text.ts";

test("activity strip displays only background count, no job id/title", () => {
	const zh = formatActivity({ backgroundJobs: 2 }, 80, { locale: "zh" });
	assert.equal(zh.plainLine, "⠋ 后台 2 运行中");
	assert.equal(zh.hasForeground, false);
	assert.deepEqual(zh.backgroundRange, { start: 0, end: visibleWidth(zh.plainLine) });
	const en = formatActivity({ backgroundJobs: 2 }, 80, { locale: "en" });
	assert.equal(en.plainLine, "⠋ 2 background running");
	assert.doesNotMatch(zh.plainLine, /job|job1|npm/i);
});

test("activity strip foreground with real duration and optional background segment", () => {
	const fg = formatActivity(
		{ foreground: { kind: "tool", label: "正在运行 npm test…", durationMs: 12000 }, backgroundJobs: 1 },
		80,
		{ locale: "zh" },
	);
	assert.equal(fg.plainLine, "⠋ 正在运行 npm test… · 12s · ⠋ 后台 1 运行中");
	assert.ok(fg.hasForeground);
	assert.ok(fg.backgroundRange);
	assert.equal(fg.backgroundRange.start, visibleWidth("⠋ 正在运行 npm test… · 12s · "));
	assert.ok(fg.backgroundRange.end <= 80);
	const fgOnly = formatActivity({ foreground: { kind: "thinking", label: "思考中…" } }, 60, { locale: "zh" });
	assert.equal(fgOnly.plainLine, "⠋ 思考中…");
	assert.equal(fgOnly.backgroundRange, undefined);
});

test("activity strip hidden for empty, idle, and open dialog dock", () => {
	assert.equal(formatActivity({}, 80, { locale: "zh" }).line, null);
	assert.equal(formatActivity({ foreground: null, backgroundJobs: 0 }, 80, { locale: "en" }).line, null);
	assert.equal(
		formatActivity(
			{ foreground: { kind: "tool", label: "Reading", durationMs: 100 }, backgroundJobs: 2, dialogOpen: true },
			80,
			{ locale: "en" },
		).line,
		null,
	);
});

test("activity strip truncates within width and keeps ranges valid", () => {
	const long = formatActivity(
		{
			foreground: { kind: "tool", label: "正在执行一个非常非常长的命令名称并且需要截断", durationMs: 59000 },
			backgroundJobs: 3,
		},
		40,
		{ locale: "zh" },
	);
	assert.ok(long.line);
	assert.ok(visibleWidth(long.line) <= 40);
	assert.ok(long.plainLine && visibleWidth(long.plainLine) <= 40);
	if (long.backgroundRange) {
		assert.ok(long.backgroundRange.start >= 0);
		assert.ok(long.backgroundRange.end <= 40);
		assert.ok(long.backgroundRange.end >= long.backgroundRange.start);
	}
});

test("activity strip does not fabricate duration", () => {
	const noDuration = formatActivity({ foreground: { kind: "waiting", label: "等待中…" } }, 60, { locale: "zh" });
	assert.equal(noDuration.plainLine, "⠋ 等待中…");
	assert.doesNotMatch(noDuration.plainLine, /0s|--/);
	const zero = formatActivity({ foreground: { kind: "custom", label: "Working", durationMs: 0 } }, 60, {
		locale: "en",
	});
	assert.equal(zero.plainLine, "⠋ Working · 0ms");
});
