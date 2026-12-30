import assert from "node:assert/strict";
import { test } from "node:test";
import { createI18n } from "../src/i18n.ts";
import { stripAnsi, visibleWidth } from "../src/text.ts";
import { getThemePalette } from "../src/themes.ts";
import { buildTranscript, type TranscriptEntry, TranscriptFoldModel } from "../src/transcript-model.ts";
import { renderTranscript, TranscriptViewComponent } from "../src/transcript-view.ts";

const tokens = getThemePalette("warm-clay", "dark").tokens;
const i18nZh = createI18n("zh");
const i18nEn = createI18n("en");

function syntheticEntries(): TranscriptEntry[] {
	return [
		{ type: "user", id: "u1", text: "修一下失败的测试，并说明原因" },
		{
			type: "thinking",
			id: "th1",
			text: "先确认测试用到的临时目录路径，再看实现里的清理逻辑。SENTINEL-THINKING-TEXT",
			durationMs: 3200,
		},
		{
			type: "tool",
			callId: "read1",
			toolName: "read",
			target: "src/foo.test.ts",
			status: "success",
			durationMs: 100,
			details: { text: "test('tmp', () => {})\n// line2" },
		},
		{
			type: "tool",
			callId: "read2",
			toolName: "read",
			target: "src/foo.ts",
			status: "success",
			durationMs: 120,
			details: { text: "export function syncTmp() {}" },
		},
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
		{
			type: "tool",
			callId: "bash1",
			toolName: "bash",
			target: "npm test -- foo.test.ts",
			status: "error",
			durationMs: 2100,
			details: {
				command: "npm test -- foo.test.ts",
				output: "12 passed\n1 failed\nError: syncs tmp dir",
				exitCode: 1,
			},
			error: "exit 1",
		},
		{
			type: "tool",
			callId: "write1",
			toolName: "write",
			target: "notes/new.txt",
			status: "success",
			durationMs: 30,
			diffStats: { added: 2, removed: 0 },
			details: { confirmedNew: true, after: "hello\nworld" },
		},
		{
			type: "tool",
			callId: "write2",
			toolName: "write",
			target: "notes/existing.txt",
			status: "success",
			durationMs: 20,
			details: { after: "overwritten\ncontent" },
		},
		{
			type: "assistant",
			id: "a1",
			text: "根因是临时目录在清理前被复用；已修复 `syncTmp` 并补了回归测试。",
			marker: "final",
		},
		{
			type: "notice",
			id: "n-job",
			jobId: "job1",
			status: "failed",
			text: "后台任务 job1 失败 · exit 1",
			command: "npm test",
			output: "FAIL line",
			standalone: false,
		},
	];
}

function makeModel(entries = syntheticEntries(), showThinking = true) {
	const doc = buildTranscript(entries, { sessionId: "sess-1" });
	return new TranscriptFoldModel(doc, { showThinking });
}

test("transcript view collapsed done turn shows user + summary + final answer", () => {
	const clean: TranscriptEntry[] = [
		{ type: "user", id: "u1", text: "修一下失败的测试，并说明原因" },
		{ type: "thinking", id: "th1", text: "先确认临时目录。SENTINEL-THINKING-TEXT", durationMs: 3200 },
		{
			type: "tool",
			callId: "read1",
			toolName: "read",
			target: "src/foo.test.ts",
			status: "success",
			durationMs: 100,
		},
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
		{ type: "assistant", id: "a1", text: "根因是临时目录在清理前被复用。", marker: "final" },
	];
	const model = makeModel(clean);
	const out = renderTranscript(model, { width: 80, tokens, i18n: i18nZh, maxDetailLines: 5 });
	const plain = out.plainLines.join("\n");
	assert.ok(out.lines.every((l) => visibleWidth(l) <= 80));
	assert.match(plain, /❯ 修一下失败的测试/);
	assert.match(plain, /▸ 过程 · 思考 1 · 工具 2/);
	assert.match(plain, /● 根因是临时目录/);
	assert.doesNotMatch(plain, /SENTINEL-THINKING-TEXT/);
	assert.doesNotMatch(plain, /src\/foo\.test\.ts/);
	assert.ok(out.hits.some((h) => h.kind === "turn"));
});

test("Ctrl+O expand shows L1/L2/L3 and shared diff with honest stats", () => {
	const model = makeModel();
	model.expandAll();
	const out = renderTranscript(model, { width: 80, tokens, i18n: i18nZh, maxDetailLines: 8 });
	const plain = out.plainLines.join("\n");
	assert.ok(out.lines.every((l) => visibleWidth(l) <= 80));
	assert.match(plain, /▾ 过程/);
	assert.match(plain, /▾ 思考 · 3.2s/);
	assert.match(plain, /SENTINEL-THINKING-TEXT/);
	assert.match(plain, /读取 {2}src\/foo\.test\.ts/);
	assert.match(plain, /编辑 {2}src\/foo\.ts\s+\+2 -1/);
	assert.match(plain, /src\/foo\.ts\s+\+2 -1/);
	assert.match(plain, /\+1/);
	// failed bash auto expanded details
	assert.match(plain, /● 2\.1s 失败/);
	assert.match(plain, /\$ npm test -- foo\.test\.ts/);
	assert.match(plain, /exit 1/);
	// confirmed new / unknown before honesty
	assert.match(plain, /notes\/new\.txt.*\+2/);
	assert.match(plain, /notes\/existing\.txt/);
	assert.match(plain, /无旧内容快照/);
	// no duplicate exit 1 line
	assert.equal((plain.match(/^\s*exit 1\s*$/gm) || []).length, 1);
});

test("click hit map toggles turn, block, tool only; L3 content is not a hit", () => {
	const clean: TranscriptEntry[] = [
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
	];
	const comp = new TranscriptViewComponent({
		document: buildTranscript(clean, { sessionId: "sess-1" }),
		tokens,
		i18n: i18nZh,
		maxDetailLines: 8,
	});
	const first = comp.render(80);
	const out1 = renderTranscript(comp.getFoldModel(), { width: 80, tokens, i18n: i18nZh });
	const summaryHit = out1.hits.find((h) => h.kind === "turn");
	assert.ok(summaryHit);
	comp.handleMouse({
		type: "click",
		button: "left",
		x: 5,
		y: summaryHit.y,
		width: 80,
		height: 20,
		screenX: 5,
		screenY: summaryHit.y,
		shift: false,
		alt: false,
		ctrl: false,
	});
	comp.render(80);
	const afterExpand = renderTranscript(comp.getFoldModel(), { width: 80, tokens, i18n: i18nZh });
	assert.match(afterExpand.plainLines.join("\n"), /▾ 过程/);
	const groupHit = afterExpand.hits.find((h) => h.kind === "block" && h.key?.includes("toolGroup"));
	assert.ok(groupHit, "tool group row has a block hit");
	comp.handleMouse({
		type: "click",
		button: "left",
		x: 8,
		y: groupHit.y,
		width: 80,
		height: 20,
		screenX: 8,
		screenY: groupHit.y,
		shift: false,
		alt: false,
		ctrl: false,
	});
	comp.render(80);
	const afterGroup = renderTranscript(comp.getFoldModel(), { width: 80, tokens, i18n: i18nZh });
	const toolHit = afterGroup.hits.find((h) => h.kind === "tool" && h.callId === "edit1");
	assert.ok(toolHit);
	comp.handleMouse({
		type: "click",
		button: "left",
		x: 8,
		y: toolHit.y,
		width: 80,
		height: 20,
		screenX: 8,
		screenY: toolHit.y,
		shift: false,
		alt: false,
		ctrl: false,
	});
	comp.render(80);
	const afterTool = renderTranscript(comp.getFoldModel(), { width: 80, tokens, i18n: i18nZh, maxDetailLines: 8 });
	assert.match(afterTool.plainLines.join("\n"), /src\/foo\.ts\s+\+2 -1\s+● 已修改/);
	// click on an L3 content line (not in hits) does nothing
	const hitsY = new Set(afterTool.hits.map((h) => h.y));
	const editToolY = afterTool.hits.find((h) => h.kind === "tool" && h.callId === "edit1")?.y;
	const l3Y = afterTool.plainLines.findIndex(
		(_line, index) => editToolY !== undefined && index > editToolY && !hitsY.has(index),
	);
	const notHit = l3Y >= 0 && !hitsY.has(l3Y);
	assert.ok(notHit, "L3 content row should exist and be excluded from hits");
	{
		const before = comp.getFoldModel().getEffectiveToolState("edit1")?.expanded;
		comp.handleMouse({
			type: "click",
			button: "left",
			x: 8,
			y: l3Y,
			width: 80,
			height: 20,
			screenX: 8,
			screenY: l3Y,
			shift: false,
			alt: false,
			ctrl: false,
		});
		assert.equal(comp.getFoldModel().getEffectiveToolState("edit1")?.expanded, before);
	}
	void first;
});

test("H-03 showThinking=false never exposes sentinel in lines/copy/expand, including hidden row label", () => {
	const doc = buildTranscript(syntheticEntries(), { sessionId: "sess-1" });
	const comp = new TranscriptViewComponent({
		document: doc,
		showThinking: false,
		tokens,
		i18n: i18nZh,
		maxDetailLines: 8,
	});
	comp.expandAll();
	const lines = comp.render(80);
	const plain = lines.map((l) => stripAnsi(l)).join("\n");
	assert.doesNotMatch(plain, /SENTINEL-THINKING-TEXT/);
	assert.match(plain, /思考（已隐藏）/);
	assert.doesNotMatch(plain, /思考 · 3\.2s/);
	comp.expandAll();
	const copy = comp.getCopyText();
	assert.doesNotMatch(copy, /SENTINEL-THINKING-TEXT/);
	// toggling hidden thinking open still must not leak
	const hiddenRow = renderTranscript(comp.getFoldModel(), { width: 80, tokens, i18n: i18nZh }).hits.find(
		(h) => h.kind === "block",
	);
	if (hiddenRow) {
		comp.handleMouse({
			type: "click",
			button: "left",
			x: 5,
			y: hiddenRow.y,
			width: 80,
			height: 20,
			screenX: 5,
			screenY: hiddenRow.y,
			shift: false,
			alt: false,
			ctrl: false,
		});
		const after = comp
			.render(80)
			.map((l) => stripAnsi(l))
			.join("\n");
		assert.doesNotMatch(after, /SENTINEL-THINKING-TEXT/);
	}
});

test("English labels and read-only same renderer; hidden notice/standalone blocks", () => {
	const model = makeModel();
	model.expandAll();
	const out = renderTranscript(model, {
		width: 88,
		tokens: getThemePalette("sakura", "light").tokens,
		i18n: i18nEn,
		maxDetailLines: 6,
	});
	const plain = out.plainLines.join("\n");
	assert.ok(out.lines.every((l) => visibleWidth(l) <= 88));
	assert.match(plain, /Process · thinking 1 · tools 6 · 1 failed/);
	assert.match(plain, /Thinking · 3\.2s/);
	assert.match(plain, /read {2}src\/foo\.test\.ts/);
	assert.match(plain, /edit {2}src\/foo\.ts\s+\+2 -1/);
	assert.match(plain, /no previous snapshot/);
	assert.match(plain, /Background|后台/);
});

test("multiline notice wraps into real lines without embedded newlines", () => {
	const entries: TranscriptEntry[] = [
		{
			type: "notice",
			id: "n-wrap",
			standalone: true,
			status: "system",
			text: "Compaction preview (read-only)\nmode=manual · handled=manual · focus=demo",
		},
	];
	const model = new TranscriptFoldModel(buildTranscript(entries, { sessionId: "s-wrap" }));
	const out = renderTranscript(model, { width: 32, tokens, i18n: i18nEn });
	assert.ok(
		out.lines.every((line) => !line.includes("\n")),
		"no embedded newlines",
	);
	assert.ok(out.lines.every((line) => visibleWidth(line) <= 32));
	const plain = out.plainLines.join("\n");
	assert.match(plain, /Compaction preview/);
	assert.match(plain, /mode=manual/);
	assert.match(plain, /focus=demo/);
});
