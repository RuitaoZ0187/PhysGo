import assert from "node:assert/strict";
import { test } from "node:test";
import type { Component, Terminal, TUI } from "@earendil-works/pi-tui";
import type { FooterModel } from "../src/footer.ts";
import { createI18n } from "../src/i18n.ts";
import type { SidebarModel, SidebarTab } from "../src/sidebar.ts";
import { stripAnsi, visibleWidth } from "../src/text.ts";
import { getThemePalette } from "../src/themes.ts";
import { buildTranscript } from "../src/transcript-model.ts";
import { TranscriptViewComponent } from "../src/transcript-view.ts";
import { PhysgoApp, type PhysgoAppOptions } from "../test/archive/shell.ts";

class FakeTerminal implements Terminal {
	columns = 120;
	rows = 36;
	kittyProtocolActive = false;
	writes: string[] = [];
	inputCb: ((data: string) => void) | undefined;
	resizeCb: (() => void) | undefined;
	start(onInput: (data: string) => void, onResize: () => void): void {
		this.inputCb = onInput;
		this.resizeCb = onResize;
	}
	stop(): void {}
	drainInput(_maxMs?: number, _idleMs?: number): Promise<void> {
		return Promise.resolve();
	}
	write(data: string): void {
		this.writes.push(data);
	}
	moveBy(_lines: number): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(_title: string): void {}
	setProgress(_active: boolean): void {}
	setProgramStatus(status: Parameters<Terminal["setProgramStatus"]>[0]): void {
		void status;
	}
	feed(data: string): void {
		this.inputCb?.(data);
	}
	resize(columns: number, rows: number): void {
		this.columns = columns;
		this.rows = rows;
		this.resizeCb?.();
	}
	screenPlain(tui: TUI): string[] {
		return (tui as unknown as { getScreenLines(): string[] }).getScreenLines().map((line) => stripAnsi(line));
	}
}

interface TestTui extends TUI {
	getFocusedComponent(): Component | null;
	hasActiveSelection(): boolean;
}

function testTui(tui: TUI): TestTui {
	return tui as unknown as TestTui;
}

class LinesComponent implements Component {
	private readonly getLines: (width: number) => readonly string[];
	constructor(getLines: (width: number) => readonly string[]) {
		this.getLines = getLines;
	}
	render(width: number): readonly string[] {
		return this.getLines(width);
	}
	invalidate(): void {}
}

const tabs: readonly SidebarTab[] = [
	{ id: "plan", label: "计划" },
	{ id: "context", label: "上下文" },
	{ id: "subagents", label: "子代理", badge: "1/6" },
	{ id: "discuss", label: "讨论" },
];
const sidebar: SidebarModel = {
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
					meta: "deepseek-v4.1-flash · high · 12s",
					status: "running",
					selected: true,
				},
			],
		},
	],
	jobs: { rows: [{ id: "job1", title: "job1 npm test", status: "running" }] },
	hint: "←→ 切换 · ↑↓ 选择 · Enter 打开 · Esc 返回",
};
const footer: FooterModel = {
	cwd: "/workspace/physgo",
	branch: "main",
	sessionName: "preview",
	tokens: { input: 12000, output: 3000, cacheRead: 8000, cacheWrite: 2000, cacheHitPercent: 72 },
	cost: 0.012,
	context: { percent: 42, limit: 200000, auto: true },
	model: "deepseek-v4.1-flash",
	thinking: "high",
	extensions: [{ text: "compaction manual", tone: "muted" }],
};

function makeApp(overrides: Partial<PhysgoAppOptions> = {}) {
	const terminal = new FakeTerminal();
	const events: Record<string, unknown>[] = [];
	const app = new PhysgoApp({
		terminal,
		cwd: "/workspace/physgo",
		locale: "zh",
		transcript: new LinesComponent((width) => [
			"❯ 修一下失败的测试",
			"  ▸ 过程 · 思考 1 · 工具 2 · 12s",
			"● 根因是……",
			" ".repeat(width),
		]),
		sidebar,
		footer,
		activity: { foreground: { kind: "tool", label: "正在运行 npm test…", durationMs: 3000 }, backgroundJobs: 1 },
		commands: [
			{ name: "help", description: "Show help" },
			{ name: "theme", description: "Theme" },
		],
		onLog: (e) => events.push(e),
		...overrides,
	});
	return { app, terminal, events };
}

test("shell renders chat, sidebar, activity, editor, two-line footer at 120x36", () => {
	const { app, terminal } = makeApp();
	app.start();
	app.tui.renderNow(true);
	const lines = terminal.screenPlain(app.tui);
	assert.ok(lines.length <= 36);
	assert.ok(lines.every((l) => visibleWidth(l) <= 120));
	const text = lines.join("\n");
	assert.match(text, /修一下失败的测试/);
	assert.match(text, /子代理 1\/6/);
	assert.match(text, /后台任务 1/);
	assert.match(text, /后台 1 运行中/);
	assert.match(text, /上下文 42%\/200k \(auto\)/);
	assert.match(text, /deepseek-v4\.1-flash · high/);
	assert.match(text, /❯/);
	assert.equal(app.getGeometry().mode, "split");
	app.stop();
});

test("shell narrow 80x24 collapses sidebar and Ctrl+B switches page/focus", () => {
	const { app, terminal } = makeApp();
	terminal.resize(80, 24);
	app.start();
	app.tui.renderNow(true);
	let lines = terminal.screenPlain(app.tui);
	assert.ok(lines.length <= 24);
	assert.ok(lines.every((l) => visibleWidth(l) <= 80));
	assert.equal(app.getGeometry().mode, "narrow-chat");
	assert.doesNotMatch(lines.join("\n"), /子代理 1\/6/);
	assert.match(lines.join("\n"), /上下文 42%/);
	terminal.feed("\x02");
	app.tui.renderNow(false);
	lines = terminal.screenPlain(app.tui);
	assert.equal(app.getGeometry().mode, "narrow-panel");
	assert.match(lines.join("\n"), /子代理 1\/6/);
	assert.match(lines.join("\n"), /后台任务 1/);
	app.stop();
});

test("shell Ctrl+O callback, theme/locale switch, dialog keyboard and pointer inert", () => {
	let toggles = 0;
	const actions: { action: string; id: string | undefined; note: string | undefined }[] = [];
	const { app, terminal } = makeApp({
		onTranscriptToggleAll: () => {
			toggles += 1;
		},
	});
	app.start();
	app.tui.renderNow(true);
	terminal.feed("\x0f"); // Ctrl+O
	app.tui.renderNow(false);
	assert.equal(toggles, 1);
	app.setTheme("sakura", "light");
	app.setLocale("en");
	app.tui.renderNow(true);
	let text = terminal.screenPlain(app.tui).join("\n");
	assert.match(text, /Running/);
	assert.match(text, /ctx 42%\/200k \(auto\)/);
	app.openDialog(
		{
			kind: "approval",
			title: "Permission · single approval",
			body: "Write notes.md",
			options: [
				{ id: "allow", label: "Allow", marker: "single", focused: true },
				{ id: "deny", label: "Deny", marker: "single" },
				{ id: "other", label: "Other", marker: "other" },
			],
		},
		{
			onAction: (action, id, note) => {
				actions.push({ action, id, note });
				app.closeDialog();
			},
		},
	);
	app.tui.renderNow(true);
	text = terminal.screenPlain(app.tui).join("\n");
	assert.match(text, /Permission · single approval/);
	assert.match(text, /❯ ● Allow/);
	// mouse click on Allow must not approve/select
	const lines = terminal.screenPlain(app.tui);
	const row = lines.findIndex((l) => l.includes("Allow"));
	assert.ok(row >= 0);
	const col = visibleWidth(lines[row].slice(0, lines[row].indexOf("Allow")));
	terminal.feed(`\x1b[<0;${col + 1};${row + 1}M`);
	terminal.feed(`\x1b[<0;${col + 1};${row + 1}m`);
	app.tui.renderNow(false);
	assert.equal(actions.length, 0);
	// keyboard down + enter selects Deny
	terminal.feed("\x1b[B");
	terminal.feed("\r");
	app.tui.renderNow(false);
	assert.deepEqual(actions, [{ action: "deny", id: "deny", note: undefined }]);
	app.stop();
});

test("shell overlay and picker open/close, snapshot writes plain frame", async () => {
	const fs = await import("node:fs");
	const os = await import("node:os");
	const path = await import("node:path");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "physgo-shell-"));
	const { app, terminal } = makeApp({ snapshotDir: dir });
	app.start();
	app.tui.renderNow(true);
	app.openOverlay({
		title: "Subagent 详情",
		subtitle: "worker-1 · 运行中",
		lines: Array.from({ length: 30 }, (_, i) => `detail-${i}`),
		height: 12,
	});
	app.tui.renderNow(true);
	let text = terminal.screenPlain(app.tui).join("\n");
	assert.match(text, /Subagent 详情/);
	assert.match(text, /detail-0/);
	terminal.feed("\x1b"); // Esc closes overlay
	app.tui.renderNow(true);
	text = terminal.screenPlain(app.tui).join("\n");
	assert.doesNotMatch(text, /Subagent 详情/);
	let picked: string | undefined;
	app.openPicker(
		{
			title: "选择主题",
			items: [
				{ id: "warm-clay", label: "暖陶" },
				{ id: "sakura", label: "樱" },
			],
			selectedIndex: 0,
			hint: "↑↓ 选择 · Enter 确认 · Esc 取消",
		},
		{
			onSelect: (id) => {
				picked = id;
			},
		},
	);
	app.tui.renderNow(true);
	text = terminal.screenPlain(app.tui).join("\n");
	assert.match(text, /选择主题/);
	terminal.feed("\x1b[B");
	terminal.feed("\r");
	app.tui.renderNow(false);
	assert.equal(picked, "sakura");
	const file = app.snapshot("test-frame");
	assert.ok(file && fs.existsSync(file));
	const content = fs.readFileSync(file, "utf8");
	assert.match(content, /修一下失败的测试/);
	fs.rmSync(dir, { recursive: true, force: true });
	app.stop();
});

function cellOf(lines: readonly string[], marker: string, occurrence = 0): { y: number; x: number } | null {
	let seen = 0;
	for (let y = 0; y < lines.length; y++) {
		const idx = lines[y].indexOf(marker);
		if (idx >= 0) {
			if (seen === occurrence) return { y, x: visibleWidth(lines[y].slice(0, idx)) };
			seen += 1;
		}
	}
	return null;
}

function makeTranscriptApp(extra: Partial<PhysgoAppOptions> = {}) {
	const terminal = new FakeTerminal();
	const events: Record<string, unknown>[] = [];
	const copied: string[] = [];
	const doc = buildTranscript(
		[
			{ type: "user", id: "u1", text: "修一下失败的测试" },
			{ type: "thinking", id: "th1", text: "思考正文", durationMs: 3200 },
			{
				type: "tool",
				callId: "edit1",
				toolName: "edit",
				target: "src/foo.ts",
				status: "success",
				durationMs: 200,
				diffStats: { added: 2, removed: 1 },
				details: { before: "a\nb\nc", after: "a\nB\nc\nd" },
			},
			{ type: "assistant", id: "a1", text: "完成", marker: "final" },
		],
		{ sessionId: "s" },
	);
	const transcript = new TranscriptViewComponent({
		document: doc,
		tokens: getThemePalette("warm-clay", "dark").tokens,
		i18n: createI18n("zh"),
	});
	const app = new PhysgoApp({
		terminal,
		cwd: "/workspace/physgo",
		locale: "zh",
		transcript,
		sidebar,
		footer,
		activity: { backgroundJobs: 1 },
		copySelection: async (text) => {
			copied.push(text);
			return true;
		},
		onLog: (e) => events.push(e),
		...extra,
	});
	return { app, terminal, transcript, events, copied };
}

test("mouse click on transcript fold row toggles without stealing editor focus; drag selects without toggling", () => {
	const { app, terminal, copied } = makeTranscriptApp();
	app.start();
	app.setEditorText("draft text");
	app.tui.renderNow(true);
	let lines = terminal.screenPlain(app.tui);
	// done turn collapsed: summary row has ▸ 过程
	const summary = cellOf(lines, "过程");
	assert.ok(summary);
	terminal.feed(`\x1b[<0;${summary.x + 1};${summary.y + 1}M`);
	terminal.feed(`\x1b[<0;${summary.x + 1};${summary.y + 1}m`);
	app.tui.renderNow(false);
	lines = terminal.screenPlain(app.tui);
	assert.ok(
		lines.some((l) => l.includes("▾ 过程")),
		"turn expanded by click",
	);
	assert.equal(app.getEditorText(), "draft text", "draft preserved");
	assert.equal(testTui(app.tui).getFocusedComponent(), app.editor, "editor focus not stolen");
	// click the thinking row to expand thinking
	const think = cellOf(lines, "思考 · 3.2s");
	assert.ok(think);
	terminal.feed(`\x1b[<0;${think.x + 1};${think.y + 1}M`);
	terminal.feed(`\x1b[<0;${think.x + 1};${think.y + 1}m`);
	app.tui.renderNow(false);
	lines = terminal.screenPlain(app.tui);
	assert.ok(
		lines.some((l) => l.includes("思考正文")),
		"thinking expanded",
	);
	assert.equal(testTui(app.tui).getFocusedComponent(), app.editor);
	// drag selection over transcript: press, drag, release (do not synthesize click)
	const beforeDragScreen = lines.join("\n");
	const dragStart = cellOf(lines, "完成");
	assert.ok(dragStart);
	terminal.feed(`\x1b[<0;${dragStart.x + 1};${dragStart.y + 1}M`);
	terminal.feed(`\x1b[<32;${dragStart.x + 3};${dragStart.y + 1}M`);
	terminal.feed(`\x1b[<0;${dragStart.x + 3};${dragStart.y + 1}m`);
	app.tui.renderNow(false);
	lines = terminal.screenPlain(app.tui);
	// dragging did not collapse the expanded turn (▾ 过程 still present)
	assert.ok(
		lines.some((l) => l.includes("▾ 过程")),
		"drag did not toggle fold",
	);
	assert.equal(testTui(app.tui).getFocusedComponent(), app.editor);
	void beforeDragScreen;
	// Ctrl+C with active selection copies selection, does not exit
	if (testTui(app.tui).hasActiveSelection()) {
		terminal.feed("\x03");
		app.tui.renderNow(false);
		assert.ok(copied.length >= 1 && copied[0].includes("完成"));
	}
	app.stop();
});

test("mouse click on sidebar row focuses sidebar and activity background click opens Jobs section", () => {
	const { app, terminal, events } = makeTranscriptApp();
	app.start();
	app.tui.renderNow(true);
	let lines = terminal.screenPlain(app.tui);
	const row = cellOf(lines, "【worker-1】");
	assert.ok(row);
	terminal.feed(`\x1b[<0;${row.x + 1};${row.y + 1}M`);
	terminal.feed(`\x1b[<0;${row.x + 1};${row.y + 1}m`);
	app.tui.renderNow(false);
	lines = terminal.screenPlain(app.tui);
	assert.notEqual(testTui(app.tui).getFocusedComponent(), app.editor, "sidebar click focuses sidebar");
	assert.ok(
		lines.some((l) => l.includes("←→ 切换")),
		"sidebar hint visible when focused",
	);
	// Esc returns editor focus
	terminal.feed("\x1b");
	app.tui.renderNow(false);
	assert.equal(testTui(app.tui).getFocusedComponent(), app.editor);
	// activity background click focuses sidebar jobs
	lines = terminal.screenPlain(app.tui);
	const bg = cellOf(lines, "后台 1 运行中");
	assert.ok(bg);
	terminal.feed(`\x1b[<0;${bg.x + 1};${bg.y + 1}M`);
	terminal.feed(`\x1b[<0;${bg.x + 1};${bg.y + 1}m`);
	app.tui.renderNow(false);
	lines = terminal.screenPlain(app.tui);
	assert.notEqual(testTui(app.tui).getFocusedComponent(), app.editor);
	assert.ok(events.some((e) => e.ev === "activity_jobs_click"));
	app.stop();
});
