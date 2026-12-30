import assert from "node:assert/strict";
import { test } from "node:test";
import { layoutSidebar, renderSidebar, type SidebarModel, type SidebarTab } from "../src/sidebar.ts";
import { stripAnsi, visibleWidth } from "../src/text.ts";
import { getThemePalette } from "../src/themes.ts";

const tokens = getThemePalette("warm-clay", "dark").tokens;
const tabs: SidebarTab[] = [
	{ id: "plan", label: "计划" },
	{ id: "context", label: "上下文" },
	{ id: "subagents", label: "子代理", badge: "1/6" },
	{ id: "discuss", label: "讨论" },
];

const model: SidebarModel = {
	tabs,
	activeTab: "subagents",
	sections: [
		{
			header: "子代理 1/6",
			rows: [
				{
					id: "a1",
					kind: "card",
					title: "【worker-1】修复失败测试",
					meta: "opencode-go/deepseek-v4.1-flash · high · 12s · ctx 18%",
					status: "running",
					selected: true,
				},
				{
					id: "a2",
					kind: "card",
					title: "【reviewer】复核",
					meta: "openai/gpt-6.3-astra · high · 3s",
					status: "idle",
				},
			],
		},
	],
	jobs: { rows: [{ id: "job1", title: "job1  npm test", status: "running", meta: "12s" }] },
	hint: "←→ 切换 · ↑↓ 选择 · Enter 打开 · Esc 返回",
	focused: true,
};

test("sidebar tabs fit and active tab is highlighted", () => {
	const layout = layoutSidebar(model, 40, { locale: "zh", tokens });
	assert.ok(layout.lines.every((l) => visibleWidth(l) <= 40));
	assert.equal(layout.tabs.length, 4);
	assert.deepEqual(
		layout.tabs.map((t) => t.id),
		["plan", "context", "subagents", "discuss"],
	);
	assert.match(layout.plainLines[0], /子代理 1\/6/);
	assert.ok(layout.lines[0].includes("\x1b["));
	const active = layout.tabs.find((t) => t.id === "subagents");
	assert.ok(active && active.start < active.end);
});

test("sidebar tabs overflow keeps active visible with arrows", () => {
	const narrow = layoutSidebar(model, 24, { locale: "zh", tokens });
	assert.ok(narrow.lines.every((l) => visibleWidth(l) <= 24));
	assert.match(narrow.plainLines[0], /子代理 1\/6/);
	assert.ok(narrow.plainLines[0].includes("◀") || narrow.plainLines[0].includes("▶"));
	const active = narrow.tabs.find((t) => t.id === "subagents");
	assert.ok(active);
	assert.ok(active.start >= 0 && active.end <= 24);
});

test("sidebar rows use only ●/○ status glyphs with mandatory text labels", () => {
	const layout = layoutSidebar(model, 40, { locale: "zh", tokens });
	const plain = layout.plainLines.join("\n");
	assert.match(plain, /● 【worker-1】修复失败测试 · 运行中/);
	assert.match(plain, /○ 【reviewer】复核 · 空闲/);
	assert.doesNotMatch(plain, /[✓✗⚠ℹ◯]/);
	// selected row has ❯ marker
	assert.match(plain, /❯ ● 【worker-1】/);
	// meta line present
	assert.match(plain, /deepseek-v4\.1-flash/);
});

test("sidebar jobs section only renders while running jobs exist", () => {
	const withJobs = layoutSidebar(model, 40, { locale: "zh", tokens });
	assert.ok(withJobs.jobsHeaderY !== undefined);
	assert.match(withJobs.plainLines[withJobs.jobsHeaderY], /后台任务 1/);
	assert.ok(withJobs.rows.some((r) => r.section === "jobs" && r.id === "job1"));
	const noJobs = layoutSidebar({ ...model, jobs: { rows: [] } }, 40, { locale: "zh", tokens });
	assert.equal(noJobs.jobsHeaderY, undefined);
	assert.doesNotMatch(noJobs.plainLines.join("\n"), /后台任务/);
	assert.ok(!noJobs.rows.some((r) => r.section === "jobs"));
});

test("sidebar hint only when focused; empty state localized", () => {
	const focused = layoutSidebar(model, 40, { locale: "zh", tokens });
	assert.ok(focused.hintY !== undefined);
	assert.match(focused.plainLines[focused.hintY], /←→ 切换/);
	const unfocused = layoutSidebar({ ...model, focused: false }, 40, { locale: "zh", tokens });
	assert.equal(unfocused.hintY, undefined);
	assert.doesNotMatch(unfocused.plainLines.join("\n"), /←→ 切换/);
	const emptyZh = layoutSidebar({ tabs, activeTab: "plan", sections: [] }, 40, { locale: "zh", tokens });
	assert.match(emptyZh.plainLines.join("\n"), /暂无内容/);
	const emptyEn = layoutSidebar({ tabs, activeTab: "plan", sections: [] }, 40, { locale: "en", tokens });
	assert.match(emptyEn.plainLines.join("\n"), /No content/);
});

test("sidebar rows hit map matches rendered y coordinates and widths", () => {
	const layout = layoutSidebar(model, 40, { locale: "zh", tokens });
	for (const hit of layout.rows) {
		assert.ok(hit.y >= 0 && hit.y < layout.lines.length);
		assert.ok(visibleWidth(layout.lines[hit.y]) <= 40);
	}
	const a1 = layout.rows.find((r) => r.id === "a1");
	assert.ok(a1);
	assert.match(stripAnsi(layout.lines[a1.y]), /【worker-1】/);
	const job = layout.rows.find((r) => r.id === "job1");
	assert.ok(job);
	assert.match(stripAnsi(layout.lines[job.y]), /job1/);
});

test("sidebar English labels and narrow width truncation", () => {
	const enModel: SidebarModel = {
		...model,
		tabs: [
			{ id: "plan", label: "Plan" },
			{ id: "context", label: "Context" },
			{ id: "subagents", label: "Subagents", badge: "1/6" },
			{ id: "discuss", label: "Discuss" },
		],
		sections: [{ header: "Subagents 1/6", rows: [{ id: "a1", title: "worker-1", status: "running" }] }],
		jobs: { rows: [{ id: "job1", title: "job1 npm test", status: "running" }] },
		hint: "←→ tabs · ↑↓ select · Enter open · Esc back",
	};
	for (const width of [20, 28, 40]) {
		const lines = renderSidebar(enModel, width, { locale: "en", tokens });
		assert.ok(lines.every((l) => visibleWidth(l) <= width));
	}
	const layout = layoutSidebar(enModel, 40, { locale: "en", tokens });
	assert.match(layout.plainLines.join("\n"), /● worker-1 · Running/);
	assert.match(layout.plainLines.join("\n"), /Jobs 1/);
});

test("jobs lower section only appears on Subagents panel", () => {
	const plan = layoutSidebar({ ...model, activeTab: "plan" }, 40, { locale: "zh", tokens });
	assert.equal(plan.jobsHeaderY, undefined);
	assert.doesNotMatch(plan.plainLines.join("\n"), /后台任务/);
	const sub = layoutSidebar({ ...model, activeTab: "subagents" }, 40, { locale: "zh", tokens });
	assert.ok(sub.jobsHeaderY !== undefined);
});
