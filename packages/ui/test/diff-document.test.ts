import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { DiffDocument, DiffInput, DiffLine, DiffRenderOptions } from "../src/diff-document.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(__dirname, "..", "src");
const diffSource = readFileSync(path.join(SRC, "diff-document.ts"), "utf8");
const importSpecifiers = [...diffSource.matchAll(/^\s*import\s+(?:type\s+)?[^;]*?from\s+["']([^"']+)["']/gm)].map(
	(match) => match[1],
);
assert.deepEqual(importSpecifiers, ["./style.ts", "./text.ts", "./tokens.ts"], "diff-document imports stay pure");
assert.equal(/from\s+["']node:|@earendil-works|pi-coding-agent/.test(diffSource), false, "no node/Pi imports");
assert.equal(/\bimport\s*\(|\brequire\s*\(/.test(diffSource), false, "no dynamic import/require");
assert.equal(
	/setTimeout|setInterval|Math\.random|new Date|Date\.now|globalThis|\bprocess\b/.test(diffSource),
	false,
	"no ambient host/time/random access",
);
assert.equal(/\x1b/.test(diffSource), false, "no ANSI literal in diff model source");

const diff: typeof import("../src/diff-document.ts") = await import(
	pathToFileURL(path.join(SRC, "diff-document.ts")).href
);
const text: typeof import("../src/text.ts") = await import(pathToFileURL(path.join(SRC, "text.ts")).href);
const themes: typeof import("../src/themes.ts") = await import(pathToFileURL(path.join(SRC, "themes.ts")).href);

const { stripAnsi, visibleWidth } = text;
const {
	buildDiffDocument,
	chooseDiffLayout,
	DEFAULT_DIFF_LABELS,
	DIFF_STATS_UNAVAILABLE,
	extractDiffCopyText,
	getSplitGeometry,
	renderDiffDocument,
	resolveDiffLabels,
} = diff;

const tokens = themes.resolveThemeTokens("warm-clay", "dark");

function plainLines(lines: readonly string[]): string[] {
	return lines.map((line) => stripAnsi(line));
}

function assertWidths(lines: readonly string[], width: number, context = ""): void {
	for (const line of lines) {
		const w = visibleWidth(line);
		assert.ok(w <= width, `${context} line width ${w} > ${width}: ${JSON.stringify(stripAnsi(line))}`);
	}
}

function allLines(doc: DiffDocument): DiffLine[] {
	return doc.sections.flatMap((section) => section.hunks.flatMap((hunk) => hunk.lines));
}

function assertSegmentConcatenation(doc: DiffDocument): void {
	for (const section of doc.sections) {
		for (const line of section.lines) {
			const joined = line.segments.map((seg) => seg.text).join("");
			assert.equal(joined, line.text, `segments must reconstruct line text`);
		}
	}
}

test("known diff: real line/word stats, replace is not counted as pure addition", () => {
	const before = "const keep = true;\nconst value = 1;\nconst other = 2;\n";
	const after = "const keep = true;\nconst value = 10;\nconst other = 2;\n";
	const doc = buildDiffDocument({
		state: "known",
		filePath: "src/value.ts",
		before,
		after,
	});

	assert.equal(doc.state, "known");
	assert.equal(doc.hasBeforeSnapshot, true);
	assert.equal(doc.statsStatus, "available");
	assert.deepEqual(doc.stats, { added: 1, removed: 1 });
	assert.equal(doc.stats.removed > 0, true, "replace must not be pure addition");
	assert.equal(doc.sections.length, 1);

	const lines = allLines(doc);
	assert.deepEqual(
		lines.map((line) => line.type),
		["context", "removed", "added", "context"],
	);
	const removed = lines.find((line) => line.type === "removed");
	const added = lines.find((line) => line.type === "added");
	assert.ok(removed);
	assert.ok(added);
	assert.equal(removed.oldLineNumber, 2);
	assert.equal(added.newLineNumber, 2);
	assert.equal(
		removed.segments.some((seg) => seg.kind === "wordChanged" && seg.text === "1"),
		true,
	);
	assert.equal(
		added.segments.some((seg) => seg.kind === "wordChanged" && seg.text === "10"),
		true,
	);
	assert.equal(
		removed.segments.some((seg) => seg.kind === "context"),
		true,
	);
	assert.equal(
		added.segments.some((seg) => seg.kind === "context"),
		true,
	);
	assertSegmentConcatenation(doc);

	const rendered = plainLines(renderDiffDocument(doc, { width: 80, tokens }));
	assert.ok(rendered[0].includes("src/value.ts"));
	assert.ok(rendered[0].includes("+1 -1"));
	assert.ok(rendered.some((line) => line.includes("- const value = 1;")));
	assert.ok(rendered.some((line) => line.includes("+ const value = 10;")));
	assert.ok(rendered.some((line) => line.includes("  const keep = true;")));
});

test("known diff: insert, delete, move and segment kinds are honest", () => {
	const inserted = buildDiffDocument({
		state: "known",
		before: "alpha\nbeta\ngamma\n",
		after: "alpha\nINSERT\nbeta\ngamma\n",
	});
	assert.deepEqual(inserted.stats, { added: 1, removed: 0 });
	const insertedLine = allLines(inserted).find((line) => line.type === "added");
	assert.ok(insertedLine);
	assert.equal(insertedLine.newLineNumber, 2);
	assert.deepEqual(insertedLine.segments, [{ kind: "added", text: "INSERT" }]);

	const deleted = buildDiffDocument({
		state: "known",
		before: "a\nb\nc\n",
		after: "a\nc\n",
	});
	assert.deepEqual(deleted.stats, { added: 0, removed: 1 });
	const deletedLine = allLines(deleted).find((line) => line.type === "removed");
	assert.ok(deletedLine);
	assert.equal(deletedLine.oldLineNumber, 2);
	assert.deepEqual(deletedLine.segments, [{ kind: "removed", text: "b" }]);

	const moved = buildDiffDocument({
		state: "known",
		before: "a\nb\nc\n",
		after: "b\nc\na\n",
	});
	assert.deepEqual(moved.stats, { added: 1, removed: 1 });
	assert.ok(moved.stats.added > 0 && moved.stats.removed > 0);

	const contextDoc = buildDiffDocument({
		state: "known",
		before: "same\nold\n",
		after: "same\nnew\n",
	});
	const contextLine = allLines(contextDoc).find((line) => line.type === "context");
	assert.ok(contextLine);
	assert.deepEqual(contextLine.segments, [{ kind: "context", text: "same" }]);
	assertSegmentConcatenation(contextDoc);
});

test("empty and unchanged diffs have zero stats and no fake changes", () => {
	const unchanged = buildDiffDocument({
		state: "known",
		filePath: "same.txt",
		before: "one\ntwo\n",
		after: "one\ntwo\n",
	});
	assert.deepEqual(unchanged.stats, { added: 0, removed: 0 });
	assert.equal(unchanged.hasBeforeSnapshot, true);
	assert.equal(unchanged.sections[0].hunks.length, 0);
	assert.equal(unchanged.sections[0].lines.length, 0);
	assert.equal(unchanged.totalLines, 0);

	const rendered = plainLines(
		renderDiffDocument(unchanged, {
			width: 60,
			tokens,
			labels: { noChanges: "无变化" },
		}),
	);
	assert.ok(rendered[0].includes("+0 -0"));
	assert.ok(rendered.some((line) => line.includes("无变化")));
	assert.equal(extractDiffCopyText(unchanged), "");

	const bothEmpty = buildDiffDocument({
		state: "known",
		before: "",
		after: "",
	});
	assert.deepEqual(bothEmpty.stats, { added: 0, removed: 0 });
	assert.ok(
		plainLines(renderDiffDocument(bothEmpty, { width: 60, tokens })).some((line) =>
			line.includes(DEFAULT_DIFF_LABELS.noChanges),
		),
	);
});

test("confirmed-new shows added lines and +N only, never a fake deletion", () => {
	const doc = buildDiffDocument({
		state: "confirmed-new",
		filePath: "src/new.ts",
		after: "alpha\nbeta\n",
	});
	assert.equal(doc.hasBeforeSnapshot, false);
	assert.equal(doc.statsStatus, "available");
	assert.deepEqual(doc.stats, { added: 2 });
	assert.equal(Object.hasOwn(doc.stats, "removed"), false);
	const lines = allLines(doc);
	assert.equal(lines.length, 2);
	assert.ok(lines.every((line) => line.type === "added"));
	assert.ok(lines.every((line) => line.segments.every((seg) => seg.kind === "added")));

	const rendered = plainLines(
		renderDiffDocument(doc, {
			width: 60,
			tokens,
			labels: { newFile: "新文件" },
		}),
	);
	assert.ok(rendered[0].includes("新文件"));
	assert.ok(rendered[0].includes("+2"));
	assert.equal(/-\d/.test(rendered[0]), false, "confirmed-new header must not show -N");
	assert.ok(rendered.some((line) => line.includes("1 + alpha")));
	assert.ok(rendered.some((line) => line.includes("2 + beta")));
	assert.equal(
		rendered.some((line) => /\d+\s+-\s/.test(line)),
		false,
	);

	assert.equal(extractDiffCopyText(doc), "+alpha\n+beta");
});

test("unknown-before previews written content with unavailable stats and explicit labels", () => {
	const doc = buildDiffDocument({
		state: "unknown-before",
		filePath: "existing.ts",
		after: "line one\nline two\n",
	});
	assert.equal(doc.hasBeforeSnapshot, false);
	assert.equal(doc.stats, undefined);
	assert.equal(doc.statsStatus, "unavailable");
	assert.equal(doc.statsStatus, DIFF_STATS_UNAVAILABLE);
	assert.equal(doc.state, "unknown-before");
	assert.equal(doc.sections[0].kind, "preview");
	assert.ok(allLines(doc).every((line) => line.type === "preview"));
	assert.ok(
		allLines(doc).every((line) => line.segments.every((seg) => seg.kind !== "added" && seg.kind !== "removed")),
	);

	const rendered = plainLines(
		renderDiffDocument(doc, {
			width: 80,
			tokens,
			labels: { noBefore: "无旧内容快照", statsUnavailable: "统计不可用" },
		}),
	);
	assert.ok(rendered[0].includes("无旧内容快照"));
	assert.ok(rendered[0].includes("统计不可用"));
	assert.equal(/\+\d/.test(rendered[0]), false, "no fake +N stats");
	assert.equal(/-\d/.test(rendered[0]), false, "no fake -M stats");
	assert.ok(rendered.some((line) => line.endsWith("line one")));
	assert.ok(rendered.some((line) => line.endsWith("line two")));
	assert.equal(
		rendered.some((line) => /^\s*\d+\s*[+-]\s/.test(line)),
		false,
		"preview lines must not be rendered as added/removed",
	);

	const defaultRendered = plainLines(renderDiffDocument(doc, { width: 80, tokens }));
	assert.ok(defaultRendered[0].includes("no previous snapshot"));
	assert.ok(defaultRendered[0].includes("stats unavailable"));

	assert.equal(extractDiffCopyText(doc), "line one\nline two");
});

test("error state renders error text and never a fake diff", () => {
	const doc = buildDiffDocument({
		state: "error",
		filePath: "secret.ts",
		error: new Error("permission denied for write"),
	});
	assert.equal(doc.state, "error");
	assert.equal(doc.stats, undefined);
	assert.equal(doc.statsStatus, "unavailable");
	assert.equal(doc.hasBeforeSnapshot, false);
	assert.equal(doc.sections.length, 0);
	assert.equal(doc.error, "permission denied for write");

	const rendered = plainLines(
		renderDiffDocument(doc, {
			width: 60,
			tokens,
			labels: { error: "错误" },
		}),
	);
	assert.ok(rendered[0].includes("secret.ts"));
	assert.ok(rendered[0].includes("错误"));
	assert.ok(rendered.join("\n").includes("permission denied for write"));
	assert.equal(
		rendered.some((line) => line.includes("@@")),
		false,
	);
	assert.equal(
		rendered.some((line) => /\+\d|-\d/.test(line)),
		false,
	);
	assert.equal(
		rendered.some((line) => /\d+\s+[+-]\s/.test(line)),
		false,
	);
	assert.equal(extractDiffCopyText(doc), "permission denied for write");

	const stringError = buildDiffDocument({
		state: "error",
		error: "write failed",
	});
	assert.equal(stringError.error, "write failed");
	assert.ok(
		plainLines(renderDiffDocument(stringError, { width: 40, tokens })).some((line) => line.includes("write failed")),
	);
});

test("multiple pasted edits stay ordered and aggregate real stats", () => {
	const doc = buildDiffDocument({
		state: "known",
		filePath: "multi.ts",
		edits: [
			{ before: "a\nb\nc\n", after: "a\nB\nc\n", label: "第一处" },
			{ before: "x\ny\n", after: "x\nnew\ny\n" },
			{ before: "p\nq\n", after: "p\n" },
		],
	});
	assert.equal(doc.sections.length, 3);
	assert.deepEqual(
		doc.sections.map((section) => section.index),
		[0, 1, 2],
	);
	assert.deepEqual(
		doc.sections.map((section) => section.stats),
		[
			{ added: 1, removed: 1 },
			{ added: 1, removed: 0 },
			{ added: 0, removed: 1 },
		],
	);
	assert.deepEqual(doc.stats, { added: 2, removed: 2 });

	const rendered = plainLines(
		renderDiffDocument(doc, {
			width: 80,
			tokens,
			labels: { editSegment: "编辑 {index}/{total}" },
		}),
	);
	assert.ok(rendered[0].includes("+2 -2"));
	const i1 = rendered.findIndex((line) => line.includes("编辑 1/3 · 第一处"));
	const i2 = rendered.findIndex((line) => line.includes("编辑 2/3"));
	const i3 = rendered.findIndex((line) => line.includes("编辑 3/3"));
	assert.ok(i1 >= 0 && i2 > i1 && i3 > i2, "edits must be listed in order");

	const copy = extractDiffCopyText(doc);
	const positions = [
		copy.indexOf("a"),
		copy.indexOf("-b"),
		copy.indexOf("+B"),
		copy.indexOf("+new"),
		copy.indexOf("-q"),
	];
	assert.ok(
		positions.every((pos) => pos >= 0),
		copy,
	);
	assert.deepEqual(
		[...positions].sort((x, y) => x - y),
		positions,
	);
	assert.equal(copy.includes("编辑"), false);
	assert.equal(copy.includes("multi.ts"), false);
});

test("long lines, CJK and tabs wrap within width (including split)", () => {
	const before =
		'const message = "这是一段很长的中文内容，用来测试宽字符折行以及行级词级 diff 是否正确处理 CJK 宽字符。"\n\tkeep\tline\n';
	const after =
		'const message = "这是一段更新后的很长中文内容，用来测试宽字符折行以及行级词级 diff 是否正确处理 CJK 宽字符！"\n\tkeep\tline\n';
	const doc = buildDiffDocument({
		state: "known",
		filePath: "/very/long/path/to/src/components/中文文件名称.ts",
		before,
		after,
	});

	for (const width of [120, 80, 40, 20, 10]) {
		const lines = renderDiffDocument(doc, { width, tokens });
		assertWidths(lines, width, `width=${width}`);
	}

	const width40 = plainLines(renderDiffDocument(doc, { width: 40, tokens }));
	assert.ok(width40[0].includes("…"), "middle truncation keeps path compact");
	assert.ok(width40[0].includes("名称.ts"), "basename stays visible");
	const joined40 = width40.join("");
	assert.ok(joined40.includes("中文"));
	assert.ok(joined40.includes("CJK"));
	assert.ok(joined40.includes("keep"));

	const splitLines = renderDiffDocument(doc, { width: 120, tokens });
	assertWidths(splitLines, 120, "split");
	assert.ok(plainLines(splitLines).some((line) => line.includes("│")));
});

test("maxLines truncation is honest, counts hidden rows and keeps full stats", () => {
	const before = "";
	const after = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n");
	const doc = buildDiffDocument({
		state: "known",
		filePath: "many.txt",
		before,
		after,
	});
	assert.deepEqual(doc.stats, { added: 12, removed: 0 });
	assert.equal(allLines(doc).length, 12);

	const lines = renderDiffDocument(doc, {
		width: 60,
		tokens,
		maxLines: 5,
		labels: { truncatedLines: "… 还有 {count} 行未显示" },
	});
	assertWidths(lines, 60, "truncated");
	const rendered = plainLines(lines);
	assert.ok(rendered[0].includes("+12 -0"));
	assert.ok(rendered.some((line) => line.includes("line 4")));
	assert.equal(
		rendered.some((line) => line.includes("line 5")),
		false,
	);
	assert.equal(
		rendered.some((line) => line.includes("line 12")),
		false,
	);
	const marker = rendered.find((line) => line.includes("还有"));
	assert.ok(marker?.includes("8"), `expected +8 hidden lines, got ${marker}`);
	assert.deepEqual(doc.stats, { added: 12, removed: 0 });

	const exact = plainLines(renderDiffDocument(doc, { width: 60, tokens, maxLines: 12 }));
	assert.equal(
		exact.some((line) => line.includes("还有")),
		false,
	);
	assert.ok(exact.some((line) => line.includes("line 12")));

	const over = plainLines(renderDiffDocument(doc, { width: 60, tokens, maxLines: 13 }));
	assert.equal(
		over.some((line) => line.includes("还有")),
		false,
	);

	const onlyMarker = plainLines(
		renderDiffDocument(doc, {
			width: 60,
			tokens,
			maxLines: 1,
			labels: { truncatedLines: "… +{count} lines" },
		}),
	);
	assert.equal(
		onlyMarker.some((line) => line.includes("line 1")),
		false,
	);
	assert.ok(onlyMarker.some((line) => line.includes("… +12 lines")));

	const zeroBudget = plainLines(
		renderDiffDocument(doc, {
			width: 60,
			tokens,
			maxLines: 0,
			labels: { truncatedLines: "… +{count} lines" },
		}),
	);
	assert.ok(zeroBudget.some((line) => line.includes("… +12 lines")));
});

test("builder caps are honest: input truncation and edit-distance fallback are disclosed", () => {
	const truncated = buildDiffDocument(
		{
			state: "known",
			before: "a\nb\nc\nd\n",
			after: "a\nB\nc\nD\n",
		},
		{ maxInputLines: 2 },
	);
	assert.equal(truncated.inputTruncated, true);
	assert.equal(truncated.statsPartial, true);
	assert.equal(truncated.limitsHit, true);
	assert.deepEqual(truncated.stats, { added: 1, removed: 1 });
	const truncatedRendered = plainLines(
		renderDiffDocument(truncated, {
			width: 80,
			tokens,
			labels: { partialStats: "统计不完整（输入已截断）" },
		}),
	);
	assert.ok(truncatedRendered[0].includes("统计不完整"));

	const approximate = buildDiffDocument(
		{
			state: "known",
			before: "one\ntwo\nthree\nfour\n",
			after: "ONE\nTWO\nTHREE\nFOUR\n",
		},
		{ maxEditDistance: 1 },
	);
	assert.equal(approximate.approximate, true);
	assert.equal(approximate.limitsHit, true);
	const approximateRendered = plainLines(
		renderDiffDocument(approximate, {
			width: 80,
			tokens,
			labels: { approximate: "近似 diff" },
		}),
	);
	assert.ok(approximateRendered[0].includes("近似 diff"));
});

test("layout uses DiffView content width with boundary and side-narrowing tests", () => {
	assert.equal(chooseDiffLayout(80), "unified");
	assert.equal(chooseDiffLayout(109), "unified");
	assert.equal(chooseDiffLayout(110), "split");
	assert.equal(chooseDiffLayout(120), "split");
	assert.equal(chooseDiffLayout(160), "split");

	const geo = getSplitGeometry(110);
	assert.equal(geo.columnWidth, 53);
	assert.equal(geo.separatorWidth, 3);
	assert.equal(geo.totalWidth, 109);
	assert.equal(getSplitGeometry(120).columnWidth, 58);
	assert.equal(getSplitGeometry(80).columnWidth, 38);

	// each side includes its gutter: 53 < 54 forces unified even at width 110
	assert.equal(chooseDiffLayout(110, { minSideWidth: 54 }), "unified");
	assert.equal(chooseDiffLayout(110, { minSideWidth: 53 }), "split");
	// A narrowed sidebar reduces content width, not the terminal width.
	assert.equal(chooseDiffLayout(70, { splitTargetWidth: 60 }), "unified");
	assert.equal(chooseDiffLayout(110, { splitTargetWidth: 60, minSideWidth: 60 }), "unified");
	assert.equal(chooseDiffLayout(80, { minSideWidth: 20 }), "unified");
	assert.equal(chooseDiffLayout(120, { mode: "unified" }), "unified");
	assert.equal(chooseDiffLayout(Number.NaN), "unified");

	const doc = buildDiffDocument({
		state: "known",
		filePath: "layout.ts",
		before: "keep\nold line\nkeep2\n",
		after: "keep\nnew line\nkeep2\n",
	});
	const unified = renderDiffDocument(doc, { width: 109, tokens });
	assertWidths(unified, 109, "unified109");
	assert.equal(
		plainLines(unified).some((line) => line.includes("│")),
		false,
	);
	const split = renderDiffDocument(doc, { width: 120, tokens });
	assertWidths(split, 120, "split120");
	assert.ok(plainLines(split).some((line) => line.includes("│")));

	const narrowed = renderDiffDocument(doc, { width: 80, tokens });
	assertWidths(narrowed, 80, "narrowed80");
	assert.equal(
		plainLines(narrowed).some((line) => line.includes("│")),
		false,
	);
});

test("split rendering pairs removed/added rows, keeps columns aligned and preview honest", () => {
	const doc = buildDiffDocument({
		state: "known",
		filePath: "split.ts",
		before: "keep\nold1\nold2\n",
		after: "keep\nnew1\nnew2\n",
	});
	const lines = renderDiffDocument(doc, { width: 120, tokens });
	assertWidths(lines, 120, "split-aligned");
	const plain = plainLines(lines);
	const pair1 = plain.find((line) => line.includes("old1") && line.includes("new1") && line.includes("│"));
	const pair2 = plain.find((line) => line.includes("old2") && line.includes("new2") && line.includes("│"));
	assert.ok(pair1 && pair2, "replacement lines are shown side by side");
	assert.ok(pair1.indexOf("old1") < pair1.indexOf("│"));
	assert.ok(pair1.indexOf("new1") > pair1.indexOf("│"));

	const noNumbers = renderDiffDocument(doc, {
		width: 120,
		tokens,
		showLineNumbers: false,
	});
	assertWidths(noNumbers, 120, "split-no-numbers");
	assert.ok(plainLines(noNumbers).some((line) => line.includes("old1") && line.includes("new1")));

	const preview = buildDiffDocument({
		state: "unknown-before",
		filePath: "existing.ts",
		after: "first preview line\nsecond preview line\n",
	});
	const previewSplit = renderDiffDocument(preview, { width: 120, tokens });
	assertWidths(previewSplit, 120, "preview-split");
	const previewPlain = plainLines(previewSplit);
	assert.ok(
		previewPlain.some(
			(line) => line.includes("first preview line") && line.includes("│") && !/\+\s/.test(line) && !/-\s/.test(line),
		),
	);
});

test("copy extraction removes ANSI and UI decoration, with clear sign modes", () => {
	const doc = buildDiffDocument({
		state: "known",
		filePath: "copy.ts",
		before: "keep\nold\n",
		after: "keep\nnew\n",
	});
	const withSigns = extractDiffCopyText(doc);
	assert.equal(withSigns.includes("\x1b"), false);
	assert.equal(withSigns.includes("copy.ts"), false);
	assert.equal(withSigns.includes("modified"), false);
	assert.equal(withSigns.includes("@@"), false);
	assert.equal(withSigns.includes("1 "), false);
	assert.equal(withSigns, "keep\n-old\n+new");

	const plain = extractDiffCopyText(doc, { includeSigns: false });
	assert.equal(plain, "keep\nold\nnew");

	const newDoc = buildDiffDocument({
		state: "confirmed-new",
		after: "a\nb\n",
	});
	assert.equal(extractDiffCopyText(newDoc), "+a\n+b");
	assert.equal(extractDiffCopyText(newDoc, { includeSigns: false }), "a\nb");

	const unknown = buildDiffDocument({
		state: "unknown-before",
		after: "a\nb\n",
	});
	assert.equal(extractDiffCopyText(unknown), "a\nb");
	assert.equal(extractDiffCopyText(unknown, { includeSigns: false }), "a\nb");

	const error = buildDiffDocument({ state: "error", error: "boom" });
	assert.equal(extractDiffCopyText(error), "boom");

	const many = buildDiffDocument({
		state: "known",
		before: "",
		after: "l1\nl2\nl3\nl4\nl5\nl6",
	});
	const capped = extractDiffCopyText(many, {
		maxLines: 3,
		labels: { truncatedLines: "… +{count} hidden" },
	});
	assert.equal(capped, "+l1\n+l2\n… +4 hidden");
	assert.equal(capped.includes("l3"), false);
	assert.equal(capped.includes("l6"), false);
});

test("rendering uses injected theme tokens, emits reset-safe ANSI and stays deterministic", () => {
	const customTokens = {
		...themes.resolveThemeTokens("warm-clay", "dark"),
		text: "#101112",
		diffAddedBg: "#010203",
		diffRemovedBg: "#040506",
		diffAddedWord: "#070809",
		diffRemovedWord: "#0a0b0c",
		diffContext: "#0d0e0f",
	};
	const doc = buildDiffDocument({
		state: "known",
		filePath: "theme.ts",
		before: "same\nold value\n",
		after: "same\nnew value\n",
	});
	const options = { width: 80, tokens: customTokens };
	const first = renderDiffDocument(doc, options);
	const second = renderDiffDocument(doc, options);
	assert.deepEqual(first, second);
	assert.deepEqual(
		buildDiffDocument({
			state: "known",
			filePath: "theme.ts",
			before: "same\nold value\n",
			after: "same\nnew value\n",
		}),
		doc,
	);
	assert.equal(extractDiffCopyText(doc), extractDiffCopyText(doc));

	const raw = first.join("\n");
	for (const code of [
		"48;2;1;2;3", // diffAddedBg
		"48;2;4;5;6", // diffRemovedBg
		"38;2;7;8;9", // diffAddedWord
		"38;2;10;11;12", // diffRemovedWord
		"38;2;13;14;15", // diffContext
	]) {
		assert.ok(raw.includes(code), `missing ANSI code ${code}`);
	}
	for (const line of first) {
		if (line.includes("\x1b[")) {
			assert.ok(line.endsWith("\x1b[0m"), `style must reset at line end: ${JSON.stringify(line)}`);
		}
	}
	const plain = plainLines(first);
	assert.ok(plain.some((line) => line.includes("old value")));
	assert.ok(plain.some((line) => line.includes("new value")));
	assert.ok(plain.some((line) => line.includes("same")));
});

test("malformed inputs and missing tokens fail closed with clear errors", () => {
	assert.throws(() => buildDiffDocument(null as unknown as DiffInput), TypeError);
	assert.throws(() => buildDiffDocument({ state: "known", before: "only-before" } as unknown as DiffInput), TypeError);
	assert.throws(() => buildDiffDocument({ state: "unknown-state" } as unknown as DiffInput), TypeError);
	const doc = buildDiffDocument({ state: "confirmed-new", after: "ok" });
	assert.throws(() => renderDiffDocument(doc, { width: 80 } as unknown as DiffRenderOptions), /tokens are required/);
	assert.deepEqual(resolveDiffLabels({ noBefore: "x" }).noBefore, "x");
	assert.equal(resolveDiffLabels().newFile, DEFAULT_DIFF_LABELS.newFile);
});
