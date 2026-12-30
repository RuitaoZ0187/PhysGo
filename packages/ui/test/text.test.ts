import assert from "node:assert/strict";
import { test } from "node:test";
import * as mod from "../src/text.ts";
import { flattenPaste as dialogPaste, visibleWidthApprox, wrapLines } from "../src/tui-utils.ts";

const {
	codePointLength,
	takeCodePoints,
	sanitizeInputText,
	flattenPaste,
	MAX_INPUT_POINTS,
	escapeDisplay,
	visibleWidth,
	stripAnsi,
	truncateToWidth,
	fitLine,
	wrapText,
	middleTruncate,
} = mod;

test("codePoint helpers handle astral characters", () => {
	assert.equal(codePointLength("a\u{1f600}b"), 3);
	assert.equal(takeCodePoints("a\u{1f600}b", 2), "a\u{1f600}");
	assert.equal(takeCodePoints("abc", 0), "");
});

test("sanitizeInputText and flattenPaste are inert and bounded", () => {
	assert.equal(sanitizeInputText("a\r\nb\rc\nd\te"), "a b c d e");
	assert.equal(sanitizeInputText("a\u0000b\u001bc\u007fd"), "abcd");
	assert.deepEqual(flattenPaste("a\nb"), { text: "a b", tooLong: false });
	const big = "x".repeat(MAX_INPUT_POINTS + 1);
	assert.deepEqual(flattenPaste(big), { text: "", tooLong: true });
	assert.equal(flattenPaste("x".repeat(MAX_INPUT_POINTS)).tooLong, false);
});

test("escapeDisplay escapes controls but preserves newline", () => {
	assert.equal(escapeDisplay("a\u001bb\u0000c\nnext"), "a\\x1bb\\x00c\nnext");
	assert.equal(escapeDisplay("x\u2028y\u2029z"), "x\\u2028y\\u2029z");
});

test("visibleWidth/truncate/fit/wrap respect CJK and ANSI", () => {
	assert.equal(visibleWidth("中文ab"), 6);
	assert.equal(visibleWidth("\u001b[31m中文ab\u001b[0m"), 6);
	assert.equal(stripAnsi("\u001b[31m中文\u001b[0m"), "中文");
	assert.equal(truncateToWidth("中文abcdef", 6), "中文a…");
	assert.equal(visibleWidth(truncateToWidth("中文abcdef", 6)), 6);
	assert.equal(truncateToWidth("short", 10), "short");
	assert.equal(fitLine("中文", 6), "中文  ");
	for (const line of wrapText("中文abcdef", 4)) assert.ok(visibleWidth(line) <= 4, line);
	assert.ok(wrapText("a\nb", 10).length === 2);
});

test("middleTruncate preserves both ends and width", () => {
	const out = middleTruncate("/very/long/path/to/file.ts", 16);
	assert.ok(visibleWidth(out) <= 16, out);
	assert.ok(out.includes("…"));
	assert.ok(out.startsWith("/very"));
	assert.ok(out.endsWith("file.ts"));
});

test("plain dialogs share Unicode input and widths but count ANSI payloads as plain text", () => {
	const sample = "中e\u0301😀";
	assert.equal(visibleWidthApprox(sample), 5);
	assert.equal(visibleWidth(sample), 5);
	assert.deepEqual(wrapLines(sample, 3), ["中e\u0301", "😀"]);
	assert.deepEqual(dialogPaste("中\r\ne\u0301\u0000😀", 5), { text: "中 e\u0301😀", tooLong: false });
	assert.deepEqual(dialogPaste(sample, 3), { text: "", tooLong: true });
	const colored = `\x1b[31m${sample}\x1b[0m`;
	assert.equal(visibleWidth(colored), 5);
	assert.equal(visibleWidthApprox(colored), 12);
});
