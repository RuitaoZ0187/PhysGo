import assert from "node:assert/strict";
import { test } from "node:test";
import { type FooterModel, formatFooter } from "../src/footer.ts";
import { stripAnsi, visibleWidth } from "../src/text.ts";
import { getThemePalette } from "../src/themes.ts";

const tokens = getThemePalette("warm-clay", "dark").tokens;
const baseModel: FooterModel = {
	cwd: "/workspace/physgo",
	branch: "main",
	sessionName: "physgo-ui",
	tokens: { input: 12000, output: 3000, cacheRead: 8000, cacheWrite: 2000, cacheHitPercent: 72 },
	cost: 0.012,
	context: { percent: 42, limit: 200000, auto: true },
	model: "deepseek-v4.1-flash",
	thinking: "high",
	extensions: [{ text: "compaction manual", tone: "muted" }],
};

test("footer is fixed two lines and never exceeds width", () => {
	for (const width of [10, 40, 70, 71, 90, 91, 120, 160]) {
		const out = formatFooter(baseModel, width, { locale: "zh", tokens });
		assert.equal(out.lines.length, 2);
		for (const line of out.lines) assert.ok(visibleWidth(line) <= width, `width ${width}: ${visibleWidth(line)}`);
		for (const line of out.plainLines) assert.ok(visibleWidth(line) <= width);
	}
});

test("footer line 1 workspace path/branch/session and middle truncation", () => {
	const normal = formatFooter(baseModel, 120, { locale: "zh", tokens });
	assert.match(normal.plainLines[0], /physgo/);
	assert.match(normal.plainLines[0], /\(main\)/);
	assert.match(normal.plainLines[0], /physgo-ui/);
	const long = formatFooter(
		{
			...baseModel,
			cwd: "/very/long/workspace/path/for/physgo/ui/agent",
			branch: "feature/very-long-branch-name",
			sessionName: "a-very-long-session-name",
		},
		70,
		{ locale: "zh", tokens },
	);
	assert.ok(visibleWidth(long.plainLines[0]) <= 70);
	assert.ok(long.plainLines[0].includes("…"));
	assert.match(long.plainLines[0], /agent|ui/);
});

test("footer line 2 keeps context warning/error/unknown semantics and model·thinking priority", () => {
	const normal = formatFooter(baseModel, 70, { locale: "zh", tokens });
	assert.equal(normal.contextTone, "normal");
	assert.match(normal.plainLines[1], /上下文 42%\/200k \(auto\)/);
	assert.match(normal.plainLines[1], /deepseek-v4\.1-flash · high/);
	assert.match(normal.plainLines[1], /↑12k/);
	const wide = formatFooter(baseModel, 90, { locale: "zh", tokens });
	assert.match(wide.plainLines[1], /\$0\.012/);

	const warn = formatFooter({ ...baseModel, context: { percent: 75, limit: 200000, auto: false } }, 70, {
		locale: "en",
		tokens,
	});
	assert.equal(warn.contextTone, "warning");
	assert.match(warn.plainLines[1], /ctx 75%\/200k/);
	assert.ok(warn.lines[1].includes("\x1b["), "warning has ANSI color");
	assert.notEqual(warn.lines[1], stripAnsi(warn.lines[1]));

	const err = formatFooter({ ...baseModel, context: { percent: 95, limit: 200000, auto: false } }, 70, {
		locale: "zh",
		tokens,
	});
	assert.equal(err.contextTone, "error");
	assert.match(err.plainLines[1], /上下文 95%/);

	const unknown = formatFooter({ ...baseModel, context: { percent: null, auto: true } }, 70, { locale: "en", tokens });
	assert.equal(unknown.contextTone, "unknown");
	assert.match(unknown.plainLines[1], /ctx \? \(auto\)/);
	// context must survive even when extensions and tokens are long
	assert.ok(unknown.plainLines[1].includes("ctx ?"));
	assert.ok(unknown.plainLines[1].includes("deepseek-v4.1-flash · high"));
});

test("footer exact 70/90 boundaries use >70 warning, >90 error (percent values)", () => {
	const at70 = formatFooter({ ...baseModel, context: { percent: 70 } }, 70, { locale: "en", tokens });
	assert.equal(at70.contextTone, "normal");
	const at90 = formatFooter({ ...baseModel, context: { percent: 90 } }, 90, { locale: "en", tokens });
	assert.equal(at90.contextTone, "warning");
	const over90 = formatFooter({ ...baseModel, context: { percent: 90.1 } }, 90, { locale: "en", tokens });
	assert.equal(over90.contextTone, "error");
});

test("footer drops extension/pending status before ctx and model on narrow widths", () => {
	const model: FooterModel = {
		...baseModel,
		extensions: Array.from({ length: 6 }, (_, i) => ({
			text: `extension-status-${i}-very-long-text`,
			tone: "warning",
		})),
		pending: ["pending-one", "pending-two"],
	};
	for (const width of [70, 71, 80, 90, 91, 100]) {
		const out = formatFooter(model, width, { locale: "zh", tokens });
		assert.ok(visibleWidth(out.lines[1]) <= width);
		assert.ok(out.plainLines[1].includes("上下文 42%"), `width ${width}: ctx missing`);
		assert.ok(out.plainLines[1].includes("deepseek-v4.1-flash"), `width ${width}: model missing`);
		assert.ok(out.plainLines[1].includes("high"), `width ${width}: thinking missing`);
	}
	const wide = formatFooter(model, 320, { locale: "en", tokens });
	assert.match(wide.plainLines[1], /extension-status-0/);
	assert.match(wide.plainLines[1], /pending-one/);
	const narrow = formatFooter(model, 70, { locale: "en", tokens });
	assert.doesNotMatch(narrow.plainLines[1], /extension-status-5/);
});

test("footer omits unknown token/cost fields and supports zh/en labels", () => {
	const noUsage = formatFooter({ cwd: "/tmp/x", context: { percent: 10 }, model: "m", thinking: "low" }, 70, {
		locale: "zh",
		tokens,
	});
	assert.doesNotMatch(noUsage.plainLines[1], /↑|↓|\$|R\d|CH/);
	assert.match(noUsage.plainLines[1], /上下文 10%/);
	const en = formatFooter({ cwd: "/tmp/x", context: { percent: 10 }, model: "m", thinking: "low" }, 70, {
		locale: "en",
		tokens,
	});
	assert.match(en.plainLines[1], /ctx 10%/);
	assert.match(en.plainLines[1], /m · low/);
	// no context info -> still two lines, model right-aligned
	const bare = formatFooter({ cwd: "/tmp/x", model: "m" }, 40, { locale: "en", tokens });
	assert.equal(bare.lines.length, 2);
	assert.match(bare.plainLines[1], /m/);
});

test("footer handles long model/branch and CJK width", () => {
	const out = formatFooter(
		{
			cwd: "/工作区/项目/physgo",
			branch: "分支-very-long-branch-name",
			sessionName: "会话名称-long-session",
			context: { percent: 88, limit: 128000, auto: true },
			model: "provider/very-long-model-id-that-needs-truncation-1234567890",
			thinking: "xhigh",
			extensions: [{ text: "自定义扩展状态非常长", tone: "warning" }],
		},
		80,
		{ locale: "zh", tokens },
	);
	assert.equal(out.lines.length, 2);
	assert.ok(visibleWidth(out.lines[0]) <= 80);
	assert.ok(visibleWidth(out.lines[1]) <= 80);
	assert.match(out.plainLines[1], /上下文 88%\/128k \(auto\)/);
});
