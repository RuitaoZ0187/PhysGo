import assert from "node:assert/strict";
import { test } from "node:test";
import { createI18n } from "../src/i18n.ts";
import { stripAnsi, visibleWidth } from "../src/text.ts";
import { getThemePalette } from "../src/themes.ts";
import { buildTranscript, type TranscriptEntry } from "../src/transcript-model.ts";
import { TranscriptOverlayComponent } from "../src/transcript-overlay.ts";

const tokens = getThemePalette("warm-clay", "dark").tokens;
const i18n = createI18n("en");

function makeDoc() {
	const entries: TranscriptEntry[] = [
		{ type: "user", id: "u1", text: "Please inspect the failing test carefully and report findings." },
		{ type: "thinking", id: "th1", text: "SECRET_THINKING_LINE", durationMs: 1200 },
		{
			type: "tool",
			callId: "t1",
			toolName: "read",
			target: "a.ts",
			status: "success",
			durationMs: 50,
			details: { text: "line1\nline2\nline3" },
		},
		{ type: "assistant", id: "a1", text: "Final answer with evidence.", marker: "final" },
	];
	return buildTranscript(entries, { sessionId: "sess-overlay" });
}

test("interactive transcript overlay: fixed height, click toggles shared fold, keyboard scrolls, no hidden thinking", () => {
	const onClose: boolean[] = [];
	const component = new TranscriptOverlayComponent({
		title: "Subagent · worker-1",
		subtitle: "provider/model · Idle",
		document: makeDoc(),
		height: 8,
		tokens,
		i18n,
		maxDetailLines: 10,
		onClose: () => onClose.push(true),
	});
	let lines = [...component.render(60)];
	assert.equal(lines.length, 8, "height exactly honored");
	assert.ok(lines.every((line) => visibleWidth(line) <= 60));
	const plain = lines.map(stripAnsi);
	assert.match(plain[0]!, /Subagent · worker-1/);
	assert.match(plain[1]!, /provider\/model/);
	assert.match(plain.at(-1)!, /Click fold\/unfold/);
	assert.equal(
		lines.some((line) => stripAnsi(line).includes("SECRET_THINKING_LINE")),
		false,
	);

	const summaryRow = plain.findIndex((line) => /▸ (Process|过程)/.test(line));
	assert.ok(summaryRow > 1, "collapsed summary visible");
	const result = component.handleMouse({
		type: "click",
		button: "left",
		x: 2,
		y: summaryRow,
		width: 60,
		height: 8,
		screenX: 2,
		screenY: summaryRow,
		shift: false,
		alt: false,
		ctrl: false,
	});
	assert.equal(result?.handled, true);
	lines = [...component.render(60)];
	assert.equal(lines.length, 8);
	const expandedPlain = lines.map(stripAnsi);
	assert.equal(
		expandedPlain.some((line) => line.includes("SECRET_THINKING_LINE")),
		false,
		"thinking text stays folded at first click",
	);
	assert.equal(
		expandedPlain.some((line) => /▾ (Process|过程)/.test(line)),
		true,
	);
	const thinkingRow = expandedPlain.findIndex((line) => /Thinking|思考/.test(line));
	assert.ok(thinkingRow > 1, "thinking row visible after turn expansion");
	const thinkingResult = component.handleMouse({
		type: "click",
		button: "left",
		x: 4,
		y: thinkingRow,
		width: 60,
		height: 8,
		screenX: 4,
		screenY: thinkingRow,
		shift: false,
		alt: false,
		ctrl: false,
	});
	assert.equal(thinkingResult?.handled, true);
	lines = [...component.render(60)];
	const detailPlain = lines.map(stripAnsi);
	assert.equal(
		detailPlain.some((line) => line.includes("SECRET_THINKING_LINE")),
		true,
		"second click expands shared thinking layer",
	);
	const footer = detailPlain.at(-1)!;
	assert.match(footer, /↑\d+ ↓\d+/, "honest scroll indicators when content exceeds height");

	// PageDown scrolls visible window without changing fixed height.
	const before = lines.join("\n");
	component.handleInput("\x1b[6~");
	const scrolled = [...component.render(60)];
	assert.equal(scrolled.length, 8);
	assert.notEqual(scrolled.join("\n"), before);
	component.handleInput("\x1b[H");
	assert.equal([...component.render(60)].join("\n"), lines.join("\n"), "Home returns to top");
});

test("interactive transcript overlay: Escape invokes onClose and wheel scroll is handled", () => {
	let closed = 0;
	const component = new TranscriptOverlayComponent({
		title: "Subagent · worker-1",
		document: makeDoc(),
		height: 6,
		tokens,
		i18n,
		onClose: () => {
			closed += 1;
		},
	});
	component.render(40);
	component.handleInput("\x1b");
	assert.equal(closed, 1);
	const wheel = component.handleMouse({
		type: "wheel",
		button: "none",
		x: 2,
		y: 2,
		width: 40,
		height: 6,
		screenX: 2,
		screenY: 2,
		shift: false,
		alt: false,
		ctrl: false,
		wheelDelta: 1,
	});
	assert.equal(wheel?.handled, true);
	assert.equal([...component.render(40)].length, 6);
});
