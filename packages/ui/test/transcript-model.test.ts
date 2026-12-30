import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type {
	BlockFoldViewState,
	IndependentBlock,
	NoticeBlock,
	ProcessBlock,
	ThinkingBlock,
	ThinkingStatus,
	ToolDiffStats,
	ToolEntry,
	ToolFoldViewState,
	TranscriptDocument,
	TranscriptEntry,
	TranscriptFoldModel as TranscriptFoldModelType,
	TranscriptTurn,
	TurnFoldViewState,
} from "../src/transcript-model.ts";
import * as transcript from "../src/transcript-model.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(__dirname, "..", "src");

const {
	buildTranscript,
	projectTranscript,
	createFoldState,
	TranscriptFoldModel,
	extractCopyText,
	upsertJobNotice,
	summarizeTurn,
	summarizeToolGroup,
	HIDDEN_THINKING_LABEL,
} = transcript;

function assertPresent<T>(value: T | null | undefined, message?: string): asserts value is T {
	assert.ok(value !== null && value !== undefined, message);
}

function noFakeZero(obj: object, key: string): void {
	const record = obj as Record<string, unknown>;
	assert.equal(record[key], undefined, `${key} must not be fabricated`);
	assert.equal(Object.hasOwn(record, key), false, `${key} should be omitted`);
}

function asThinking(block: ProcessBlock): ThinkingBlock {
	assert.ok(block.kind === "thinking", "expected thinking block");
	return block;
}

function findBlock<K extends ProcessBlock["kind"]>(
	turn: TranscriptTurn,
	kind: K,
): Extract<ProcessBlock, { readonly kind: K }> {
	const found = turn.process.find((b): b is Extract<ProcessBlock, { readonly kind: K }> => b.kind === kind);
	assert.ok(found, `missing ${kind} block`);
	return found;
}

function findIndependent<K extends IndependentBlock["kind"]>(
	blocks: readonly IndependentBlock[],
	kind: K,
): Extract<IndependentBlock, { readonly kind: K }> {
	const found = blocks.find((b): b is Extract<IndependentBlock, { readonly kind: K }> => b.kind === kind);
	assert.ok(found, `missing ${kind} block`);
	return found;
}

function findNotice(
	blocks: readonly IndependentBlock[],
	predicate: (block: NoticeBlock) => boolean = () => true,
): NoticeBlock {
	const found = blocks.find((b): b is NoticeBlock => b.kind === "notice" && predicate(b));
	assert.ok(found, "missing notice block");
	return found;
}

function getDocument(model: TranscriptFoldModelType): TranscriptDocument {
	const doc = model.getDocument();
	assert.ok(doc !== null, "transcript document is missing");
	return doc;
}

function turnState(model: TranscriptFoldModelType, turnId: string): TurnFoldViewState {
	const view = model.getEffectiveTurnState(turnId);
	assert.ok(view !== undefined, `missing turn state ${turnId}`);
	return view;
}

function blockState(
	model: TranscriptFoldModelType,
	turnId: string | null | undefined,
	blockKey: string,
): BlockFoldViewState {
	const view = model.getEffectiveBlockState(turnId, blockKey);
	assert.ok(view !== undefined, `missing block state ${blockKey}`);
	return view;
}

function toolState(model: TranscriptFoldModelType, callId: string): ToolFoldViewState {
	const view = model.getEffectiveToolState(callId);
	assert.ok(view !== undefined, `missing tool state ${callId}`);
	return view;
}

test("buildTranscript classifies user, process blocks, tool groups and final answer", () => {
	const entries: TranscriptEntry[] = [
		{
			type: "user",
			id: "u1",
			turnId: "t1",
			text: "Fix failing tests",
			at: 1000,
		},
		{
			type: "thinking",
			id: "think1",
			text: "Check tmp paths first",
			status: "done",
			durationMs: 3200,
		},
		{
			type: "assistant",
			id: "a1",
			text: "I will inspect the files",
			toolCallIds: ["c1"],
			at: 1200,
		},
		{
			type: "tool",
			callId: "c1",
			toolName: "read",
			target: "src/foo.ts",
			status: "success",
			durationMs: 100,
			details: { kind: "text", text: "file body" },
		},
		{
			type: "tool",
			callId: "c2",
			toolName: "grep",
			target: "syncTmp",
			summary: "in src",
			status: "success",
			durationMs: 250,
		},
		{
			type: "assistant",
			id: "a2",
			text: "Now edit the cleanup",
			toolCallIds: ["c3"],
		},
		{
			type: "tool",
			callId: "c3",
			toolName: "edit",
			target: "src/foo.ts",
			status: "success",
			durationMs: 400,
			diffStats: { added: 3, removed: 1 },
			details: { kind: "diff", diff: "- old\n+ new" },
		},
		{
			type: "tool",
			callId: "c4",
			toolName: "bash",
			target: "npm test -- foo.test.ts",
			status: "error",
			durationMs: 2100,
			details: { command: "npm test -- foo.test.ts", output: "1 failed", exitCode: 1 },
			error: "exit 1",
		},
		{
			type: "assistant",
			id: "a3",
			text: "Still failing, checking the test",
			marker: "intermediate",
		},
		{ type: "tool", callId: "c5", toolName: "read", target: "src/foo.test.ts", status: "success", durationMs: 50 },
		{
			type: "assistant",
			id: "a4",
			text: "Root cause: stale tmp dir.",
			marker: "final",
			at: 6000,
			turnStatus: "done",
			turnEndedAt: 6500,
		},
		{ type: "user", id: "u2", turnId: "t2", text: "Thanks", at: 7000 },
		{
			type: "assistant",
			id: "a5",
			text: "You are welcome.",
			at: 7100,
			turnStatus: "done",
			turnEndedAt: 7200,
		},
	];

	const doc = buildTranscript(entries);
	assert.equal(doc.turns.length, 2);
	const [t1, t2] = doc.turns;

	assert.equal(t1.turnId, "t1");
	assert.equal(t1.status, "done");
	assert.equal(t1.user.kind, "user");
	assert.equal(t1.user.text, "Fix failing tests");
	assert.equal(t1.user.id, "u1");
	assert.equal(t1.startedAt, 1000);
	assert.equal(t1.endedAt, 6500);
	assert.equal(t1.durationMs, 5500);

	assert.deepEqual(
		t1.process.map((b) => b.kind),
		["thinking", "intermediateText", "toolGroup", "intermediateText", "toolGroup", "intermediateText", "toolGroup"],
	);
	const [g1, g2, g3] = t1.process.filter((b) => b.kind === "toolGroup");
	assert.deepEqual(
		g1.tools.map((t) => t.callId),
		["c1", "c2"],
	);
	assert.deepEqual(
		g2.tools.map((t) => t.callId),
		["c3", "c4"],
	);
	assert.deepEqual(
		g3.tools.map((t) => t.callId),
		["c5"],
	);

	assertPresent(t1.finalAnswer);
	assert.equal(t1.finalAnswer.kind, "finalAnswer");
	assert.equal(t1.finalAnswer.text, "Root cause: stale tmp dir.");
	assert.equal(t1.finalAnswer.id, "a4");
	const intermediateTexts = t1.process.filter((b) => b.kind === "intermediateText").map((b) => b.text);
	assert.deepEqual(intermediateTexts, [
		"I will inspect the files",
		"Now edit the cleanup",
		"Still failing, checking the test",
	]);
	assert.ok(!intermediateTexts.includes(t1.finalAnswer.text));

	// Unknown thinking duration/char count are real (text length) or omitted, never fabricated.
	const thinkingBlock = asThinking(t1.process[0]);
	assert.equal(thinkingBlock.status, "done");
	assert.equal(thinkingBlock.durationMs, 3200);
	assert.equal(thinkingBlock.charCount, "Check tmp paths first".length);

	assert.equal(t2.turnId, "t2");
	assert.equal(t2.status, "done");
	assertPresent(t2.finalAnswer);
	assert.equal(t2.finalAnswer.text, "You are welcome.");
	assert.equal(t2.durationMs, 200);
	assert.deepEqual(t2.process, []);
});

test("tool grouping is split by text/thinking/independent blocks and categories derive from tool names", () => {
	const entries: TranscriptEntry[] = [
		{ type: "user", turnId: "t1", text: "group test" },
		{ type: "tool", callId: "a", toolName: "read", status: "success" },
		{ type: "tool", callId: "b", toolName: "grep", status: "success" },
		{ type: "assistant", text: "between groups", marker: "intermediate" },
		{ type: "tool", callId: "c", toolName: "bash", status: "success" },
		{ type: "thinking", text: "hmm", status: "done" },
		{ type: "tool", callId: "d", toolName: "ls", status: "success" },
		{ type: "tool", callId: "e", toolName: "mcp_custom", category: "search", status: "success" },
		{ type: "tool", callId: "f", toolName: "write", status: "success" },
		{ type: "compaction", text: "compacted" },
		{ type: "tool", callId: "g", toolName: "edit", status: "success" },
		{ type: "assistant", text: "all done", marker: "final" },
	];
	const doc = buildTranscript(entries, { turnStatuses: { t1: "done" } });
	const turn = doc.turns[0];
	assert.deepEqual(
		turn.process.map((b) => b.kind),
		["toolGroup", "intermediateText", "toolGroup", "thinking", "toolGroup", "toolGroup"],
	);
	const groups = turn.process.filter((b) => b.kind === "toolGroup");
	assert.deepEqual(
		groups.map((g) => g.tools.map((t) => t.callId)),
		[["a", "b"], ["c"], ["d", "e", "f"], ["g"]],
	);
	assert.deepEqual(groups[0].categoryCounts, { read: 1, search: 1 });
	assert.deepEqual(groups[1].categoryCounts, { bash: 1 });
	assert.deepEqual(groups[2].categoryCounts, { list: 1, search: 1, write: 1 });
	assert.equal(groups[2].tools[1].category, "search", "explicit valid category wins");
	assert.equal(fallbackOther(), "other");
	function fallbackOther() {
		const otherDoc = buildTranscript(
			[
				{ type: "user", turnId: "x", text: "x" },
				{ type: "tool", callId: "o", toolName: "mystery_tool", status: "success" },
			],
			{ turnStatuses: { x: "done" } },
		);
		return findBlock(otherDoc.turns[0], "toolGroup").tools[0].category;
	}
	assert.equal(turn.independentBlocks.length, 1);
	assert.equal(turn.independentBlocks[0].kind, "compaction");
	assert.equal(turn.independentBlocks[0].text, "compacted");
});

test("summaries and durations use only real values and never fabricate zero", () => {
	const entries: TranscriptEntry[] = [
		{ type: "user", turnId: "t1", text: "metrics" },
		{ type: "thinking", text: "abcdef", status: "done" },
		{ type: "tool", callId: "c1", toolName: "read", status: "success" },
		{
			type: "tool",
			callId: "c2",
			toolName: "write",
			status: "success",
			diffStats: { added: "3", removed: 1 } as unknown as ToolDiffStats,
		},
		{ type: "tool", callId: "c3", toolName: "edit", status: "success", diffStats: { added: 2, removed: 0 } },
		{ type: "tool", callId: "c4", toolName: "bash", status: "error", durationMs: Number.NaN, error: "boom" },
		{ type: "tool", callId: "c5", toolName: "bash", status: "error", durationMs: 500, error: "exit 1" },
		{ type: "assistant", text: "behind", marker: "intermediate" },
		{ type: "tool", callId: "c6", toolName: "read", status: "success", durationMs: 100 },
		{ type: "tool", callId: "c7", toolName: "read", status: "success", durationMs: 50 },
		{ type: "assistant", text: "done", marker: "final" },
	];
	const doc = buildTranscript(entries);
	const turn = doc.turns[0];
	noFakeZero(turn, "startedAt");
	noFakeZero(turn, "endedAt");
	noFakeZero(turn, "durationMs");

	const think = asThinking(turn.process[0]);
	assert.equal(think.charCount, 6);
	noFakeZero(think, "durationMs");

	const groups = turn.process.filter((b) => b.kind === "toolGroup");
	assert.equal(groups.length, 2);
	const [g1, g2] = groups;
	assert.equal(g1.toolCount, 5);
	noFakeZero(g1, "durationMs");
	const c1 = g1.tools[0];
	noFakeZero(c1, "durationMs");
	noFakeZero(c1, "diffStats");
	const c2 = g1.tools[1];
	noFakeZero(c2, "diffStats");
	const c3 = g1.tools[2];
	assert.deepEqual(c3.diffStats, { added: 2, removed: 0 });
	assert.equal(c3.durationMs, undefined);
	const c4 = g1.tools[3];
	noFakeZero(c4, "durationMs");
	const c5 = g1.tools[4];
	assert.equal(c5.durationMs, 500);
	assert.equal(c5.error, "exit 1");
	assert.equal(g1.failureCount, 2);
	assert.equal(g1.runningCount, 0);
	assert.equal(g1.interruptedCount, 0);
	assert.deepEqual(g1.categoryCounts, { read: 1, write: 1, edit: 1, bash: 2 });

	assert.equal(g2.durationMs, 150);
	assert.deepEqual(summarizeToolGroup(g1), {
		toolCount: 5,
		categoryCounts: { read: 1, write: 1, edit: 1, bash: 2 },
		failureCount: 2,
		interruptedCount: 0,
		runningCount: 0,
	});

	const summary = summarizeTurn(turn);
	assert.equal(summary.thinkingCount, 1);
	assert.equal(summary.toolCount, 7);
	assert.equal(summary.toolFailureCount, 2);
	assert.equal(summary.noticeFailureCount, 0);
	assert.equal(summary.failureCount, 2);
	assert.equal(summary.hasError, true);
	assert.equal(summary.errorMarkerVisible, true);
	assert.deepEqual(summary.categoryCounts, { read: 3, write: 1, edit: 1, bash: 2 });
	assert.equal(Object.hasOwn(summary, "durationMs"), false);

	// Real start/end timestamps yield real duration.
	const timed = buildTranscript([
		{ type: "user", turnId: "t2", text: "timed", at: 2000 },
		{ type: "assistant", text: "ok", at: 2750, turnStatus: "done", turnEndedAt: 3000 },
	]);
	assert.equal(timed.turns[0].durationMs, 1000);
	assert.equal(summarizeTurn(timed.turns[0]).durationMs, 1000);
});

test("default folding: active turn L1, current group L2 and current running tool L3; previous auto-L3 collapses", () => {
	const makeEntries = ({
		thinkStatus,
		tools,
	}: {
		thinkStatus: ThinkingStatus;
		tools: readonly Omit<ToolEntry, "type">[];
	}): TranscriptEntry[] => [
		{ type: "user", turnId: "t1", text: "active work", at: 1000 },
		{ type: "thinking", id: "th1", text: "thinking content", status: thinkStatus },
		...tools.map((t) => ({ type: "tool" as const, ...t })),
	];
	const doc1 = buildTranscript(
		makeEntries({
			thinkStatus: "streaming",
			tools: [
				{ callId: "c1", toolName: "read", status: "success", durationMs: 10 },
				{ callId: "c2", toolName: "bash", target: "npm test", status: "running" },
				{ callId: "c3", toolName: "edit", status: "pending" },
			],
		}),
		{ activeTurnId: "t1" },
	);
	const model = createFoldState(doc1);
	const groupKey1 = findBlock(doc1.turns[0], "toolGroup").key;
	assert.equal(doc1.turns[0].status, "running");
	assert.equal(model.isTurnExpanded("t1"), true);
	assert.equal(model.isBlockExpanded("t1", "thinking:th1"), true, "streaming thinking shows body");
	assert.equal(model.isBlockExpanded("t1", groupKey1), true, "current tool group is L2");
	assert.equal(model.isToolExpanded("c1"), false);
	assert.equal(model.isToolExpanded("c2"), true, "only current running tool auto L3");
	assert.equal(model.isToolExpanded("c3"), false);

	const view1 = turnState(model, "t1");
	assert.equal(view1.expanded, true);
	assert.equal(view1.showL1, true);
	assert.equal(view1.showL0Summary, true);
	assert.equal(view1.errorMarkerVisible, true);
	assert.equal(view1.blocks[groupKey1].showL2, true);
	assert.equal(view1.tools.c2.showL2, true);
	assert.equal(view1.tools.c2.showL3, true);
	assert.equal(view1.tools.c1.showL3, false);
	assert.equal(view1.tools.c3.showL3, false);

	// Switch current tool: c2 finishes, c3 starts running -> c2 auto collapses, c3 auto L3.
	const doc2 = buildTranscript(
		makeEntries({
			thinkStatus: "done",
			tools: [
				{ callId: "c1", toolName: "read", status: "success", durationMs: 10 },
				{ callId: "c2", toolName: "bash", target: "npm test", status: "success", durationMs: 300 },
				{ callId: "c3", toolName: "edit", status: "running" },
			],
		}),
		{ activeTurnId: "t1" },
	);
	model.syncDocument(doc2);
	assert.equal(model.isToolExpanded("c2"), false, "previous auto-expanded tool collapses");
	assert.equal(model.isToolExpanded("c3"), true);
	assert.equal(model.isBlockExpanded("t1", "thinking:th1"), false, "thinking auto collapses when done");
	assert.equal(model.isBlockExpanded("t1", groupKey1), true);

	// Manual overrides win over automatic transitions.
	assert.equal(model.toggleTool("c2"), true);
	assert.equal(model.toggleBlock("t1", "thinking:th1"), true);
	assert.equal(model.isToolExpanded("c2"), true);
	assert.equal(model.isBlockExpanded("t1", "thinking:th1"), true);

	const doc3 = buildTranscript(
		makeEntries({
			thinkStatus: "done",
			tools: [
				{ callId: "c1", toolName: "read", status: "success", durationMs: 10 },
				{ callId: "c2", toolName: "bash", target: "npm test", status: "success", durationMs: 300 },
				{ callId: "c3", toolName: "edit", status: "success", durationMs: 250 },
				{ callId: "c4", toolName: "read", status: "running" },
			],
		}),
		{ activeTurnId: "t1" },
	);
	model.syncDocument(doc3);
	assert.equal(model.isToolExpanded("c2"), true, "manual tool override persists");
	assert.equal(model.isToolExpanded("c3"), false, "auto-expanded c3 collapses on switch");
	assert.equal(model.isToolExpanded("c4"), true);
	assert.equal(model.isBlockExpanded("t1", "thinking:th1"), true, "manual thinking override persists");
	assert.equal(model.isBlockExpanded("t1", "thinking:th1"), true);
});

test("new turn does not inherit old overrides, done turn auto-collapses, process data and summary remain", () => {
	const doc = buildTranscript([
		{ type: "user", turnId: "t1", text: "do the thing", at: 1000 },
		{ type: "thinking", id: "th1", text: "thinking text", status: "done", durationMs: 3200 },
		{ type: "assistant", text: "intermediate note", marker: "intermediate" },
		{
			type: "tool",
			callId: "c1",
			toolName: "read",
			target: "src/a.ts",
			status: "success",
			durationMs: 100,
			details: { kind: "text", text: "BODY_A" },
		},
		{
			type: "tool",
			callId: "c2",
			toolName: "edit",
			target: "src/a.ts",
			status: "success",
			durationMs: 200,
			diffStats: { added: 1, removed: 1 },
			details: { kind: "diff", diff: "-old\n+new" },
		},
		{ type: "assistant", text: "Done answer", marker: "final", turnStatus: "done", turnEndedAt: 5000, at: 5000 },
	]);
	const model = createFoldState(doc);
	const groupKey = findBlock(doc.turns[0], "toolGroup").key;

	assert.equal(model.isTurnExpanded("t1"), false, "done turn collapses to L0");
	const view = turnState(model, "t1");
	assert.equal(view.showL1, false);
	assert.equal(view.showL0Summary, true, "D1 keeps a process summary entry");
	assert.equal(view.summary.thinkingCount, 1);
	assert.equal(view.summary.toolCount, 2);
	assert.equal(view.summary.durationMs, 4000);
	assert.equal(view.blocks[groupKey].showL2, false);
	assert.equal(view.tools.c1.showL2, false);
	assert.equal(view.tools.c1.showL3, false);

	// Process data is folded, not deleted.
	assert.equal(doc.turns[0].process.length, 3);
	const finalTurn = doc.turns[0];
	assertPresent(finalTurn.finalAnswer);
	assert.equal(finalTurn.finalAnswer.text, "Done answer");

	const collapsedCopy = model.extractCopyText();
	assert.ok(collapsedCopy.includes("do the thing"));
	assert.ok(collapsedCopy.includes("Done answer"));
	assert.ok(!collapsedCopy.includes("thinking text"));
	assert.ok(!collapsedCopy.includes("intermediate note"));
	assert.ok(!collapsedCopy.includes("BODY_A"));
	assert.ok(!collapsedCopy.includes("-old"));

	// Manual overrides persist across sync/resize updates.
	assert.equal(model.toggleTurn("t1"), true);
	assert.equal(model.toggleBlock("t1", groupKey), true);
	assert.equal(model.toggleTool("c1"), true);
	assert.equal(model.isTurnExpanded("t1"), true);
	assert.equal(turnState(model, "t1").blocks[groupKey].showL2, true);
	assert.equal(toolState(model, "c1").showL3, true);
	model.syncDocument(doc);
	assert.equal(model.isTurnExpanded("t1"), true);
	assert.equal(model.isBlockExpanded("t1", groupKey), true);
	assert.equal(model.isToolExpanded("c1"), true);

	const expandedCopy = model.extractCopyText();
	assert.ok(expandedCopy.includes("intermediate note"));
	assert.ok(expandedCopy.includes("BODY_A"));
	assert.ok(expandedCopy.includes("read src/a.ts"));
	assert.ok(!expandedCopy.includes("-old"), "collapsed edit L3 must not be copied");

	// A new turn does not inherit old overrides.
	const doc2 = buildTranscript([
		{ type: "user", turnId: "t1", text: "old", turnStatus: "done" },
		{ type: "assistant", text: "old answer", marker: "final" },
		{ type: "user", turnId: "t2", text: "new question", at: 9000 },
		{ type: "tool", callId: "c9", toolName: "read", target: "src/new.ts", status: "success", durationMs: 40 },
		{ type: "assistant", text: "new answer", marker: "final", turnStatus: "done", turnEndedAt: 9500 },
	]);
	model.syncDocument(doc2);
	assert.equal(model.isTurnExpanded("t1"), true, "existing turn override is preserved");
	assert.equal(model.isTurnExpanded("t2"), false, "new done turn defaults collapsed");
	const t2Group = findBlock(doc2.turns[1], "toolGroup");
	assert.equal(model.isBlockExpanded("t2", t2Group.key), false);
	assert.equal(model.isToolExpanded("c9"), false);
});

test("thinking auto-collapses when streaming ends, unless the user has an override", () => {
	const streamDoc = (text: string, status: ThinkingStatus): TranscriptDocument =>
		buildTranscript(
			[
				{ type: "user", turnId: "t1", text: "think" },
				{ type: "thinking", id: "th1", text, status },
				{ type: "tool", callId: "c1", toolName: "bash", status: "running" },
			],
			{ activeTurnId: "t1" },
		);
	const model = createFoldState(streamDoc("first chunk", "streaming"));
	assert.equal(model.isBlockExpanded("t1", "thinking:th1"), true);
	model.syncDocument(streamDoc("final thinking text", "done"));
	assert.equal(model.isBlockExpanded("t1", "thinking:th1"), false);

	const model2 = createFoldState(streamDoc("first chunk", "streaming"));
	assert.equal(model2.toggleBlock("t1", "thinking:th1"), false, "user collapses while streaming");
	model2.syncDocument(streamDoc("second chunk", "streaming"));
	assert.equal(model2.isBlockExpanded("t1", "thinking:th1"), false, "user collapse persists during streaming");
	const block = asThinking(getDocument(model2).turns[0].process[0]);
	assert.equal(block.text, "second chunk");

	const model3 = createFoldState(streamDoc("first chunk", "streaming"));
	assert.equal(model3.toggleBlock("t1", "thinking:th1"), false);
	assert.equal(model3.toggleBlock("t1", "thinking:th1"), true);
	model3.syncDocument(streamDoc("done text", "done"));
	assert.equal(model3.isBlockExpanded("t1", "thinking:th1"), true, "manual expand persists after done");
});

test("error/aborted turns auto-expand the error chain; error markers never hide; new failures re-expand", () => {
	const makeEntries = (extra: readonly TranscriptEntry[] = []): TranscriptEntry[] => [
		{ type: "user", turnId: "t1", text: "run failing command at 1000" },
		{ type: "tool", callId: "c1", toolName: "read", target: "src/a.ts", status: "success", durationMs: 10 },
		{
			type: "tool",
			callId: "c2",
			toolName: "bash",
			target: "npm test",
			status: "error",
			durationMs: 100,
			error: "boom",
			details: { command: "npm test", output: "ERROR_OUTPUT_1" },
		},
		{ type: "tool", callId: "c3", toolName: "edit", target: "src/a.ts", status: "success", durationMs: 50 },
		{ type: "notice", turnId: "t1", jobId: "job-x", status: "failed", text: "job x failed", error: "JOB_ERROR_X" },
		...extra,
		{ type: "assistant", text: "Cannot finish", marker: "final" },
	];
	const doc = buildTranscript(makeEntries());
	const model = createFoldState(doc);
	const turn = doc.turns[0];
	assert.equal(turn.status, "error");
	const groupKey = findBlock(turn, "toolGroup").key;
	const noticeKey = findIndependent(turn.independentBlocks, "notice").key;

	assert.equal(model.isTurnExpanded("t1"), true);
	assert.equal(model.isBlockExpanded("t1", groupKey), true);
	assert.equal(model.isToolExpanded("c2"), true, "failed tool auto L3");
	assert.equal(model.isToolExpanded("c1"), false);
	assert.equal(model.isToolExpanded("c3"), false);
	assert.equal(model.isBlockExpanded("t1", noticeKey), true, "failed notice auto expanded");
	const errorView = turnState(model, "t1");
	assert.equal(errorView.hasError, true);
	assert.equal(errorView.errorMarkerVisible, true);
	assert.equal(errorView.errorCount, 2);
	assert.equal(errorView.summary.toolFailureCount, 1);
	assert.equal(errorView.summary.noticeFailureCount, 1);
	assert.equal(errorView.blocks[noticeKey].hasError, true);
	assert.equal(errorView.blocks[noticeKey].errorMarkerVisible, true);
	assert.equal(errorView.tools.c2.hasError, true);
	assert.equal(errorView.tools.c2.errorMarkerVisible, true);
	assert.equal(errorView.tools.c2.showL3, true);

	// User can collapse error details, but markers/summary stay visible.
	assert.equal(model.toggleTurn("t1"), false);
	assert.equal(model.toggleBlock("t1", groupKey), false);
	assert.equal(model.toggleTool("c2"), false);
	assert.equal(model.toggleBlock("t1", noticeKey), false);
	const collapsedView = turnState(model, "t1");
	assert.equal(collapsedView.expanded, false);
	assert.equal(collapsedView.hasError, true);
	assert.equal(collapsedView.errorCount, 2);
	assert.equal(collapsedView.errorMarkerVisible, true);
	assert.equal(collapsedView.summary.failureCount, 2);
	assert.equal(collapsedView.blocks[noticeKey].errorMarkerVisible, true);
	assert.equal(collapsedView.tools.c2.errorMarkerVisible, true);
	assert.equal(collapsedView.tools.c2.showL3, false);
	const copyCollapsed = model.extractCopyText();
	assert.ok(!copyCollapsed.includes("ERROR_OUTPUT_1"));
	assert.ok(!copyCollapsed.includes("JOB_ERROR_X"));

	// Same failure signature on resize/update preserves user collapse.
	model.syncDocument(doc);
	assert.equal(model.isTurnExpanded("t1"), false);
	assert.equal(model.isToolExpanded("c2"), false);
	assert.equal(model.isBlockExpanded("t1", noticeKey), false);

	// A new failure in the same turn forces re-expansion of the error chain.
	const doc2 = buildTranscript(
		makeEntries([
			{
				type: "tool",
				callId: "c4",
				toolName: "bash",
				target: "npm test 2",
				status: "error",
				durationMs: 80,
				error: "boom2",
				details: { output: "ERROR_OUTPUT_2" },
			},
		]),
	);
	model.syncDocument(doc2);
	assert.equal(model.isTurnExpanded("t1"), true, "new failure re-expands turn");
	assert.equal(model.isBlockExpanded("t1", findBlock(doc2.turns[0], "toolGroup").key), true);
	assert.equal(model.isToolExpanded("c4"), true, "new failed tool auto-expands");
	assert.equal(model.isToolExpanded("c2"), true, "error chain re-opened");
	assert.equal(model.isBlockExpanded("t1", noticeKey), true);

	// Collapse again, then a new failed notice re-expands.
	model.collapseAll();
	assert.equal(model.isTurnExpanded("t1"), false);
	const doc3 = buildTranscript(
		makeEntries([
			{ type: "notice", turnId: "t1", jobId: "job-y", status: "error", text: "job y failed", error: "JOB_ERROR_Y" },
		]),
	);
	model.syncDocument(doc3);
	assert.equal(model.isTurnExpanded("t1"), true);
	const noticeY = findNotice(doc3.turns[0].independentBlocks, (b) => b.jobId === "job-y");
	assert.equal(model.isBlockExpanded("t1", noticeY.key), true);

	// Aborted turn auto-expands and shows interrupted marker.
	const abortedDoc = buildTranscript(
		[
			{ type: "user", turnId: "t2", text: "abort me" },
			{ type: "tool", callId: "c10", toolName: "bash", target: "sleep 99", status: "cancelled", durationMs: 50 },
			{ type: "tool", callId: "c11", toolName: "read", target: "src/b.ts", status: "success", durationMs: 10 },
			{ type: "assistant", text: "stopped", marker: "final" },
		],
		{ turnStatuses: { t2: "aborted" } },
	);
	const modelAborted = createFoldState(abortedDoc);
	assert.equal(abortedDoc.turns[0].status, "aborted");
	assert.equal(modelAborted.isTurnExpanded("t2"), true);
	const abortedView = turnState(modelAborted, "t2");
	assert.equal(abortedView.hasError, true);
	assert.equal(abortedView.errorMarkerVisible, true);
	assert.equal(abortedView.summary.aborted, true);
	assert.equal(abortedView.summary.interruptedCount, 1);
	assert.equal(modelAborted.isToolExpanded("c10"), true);
	assert.equal(modelAborted.isToolExpanded("c11"), false);
	assert.equal(abortedView.tools.c10.hasError, true);
});

test("expandAll/collapseAll open and close every layer; error markers stay visible; hidden thinking stays hidden", () => {
	const SENTINEL = "SENTINEL_THINKING_CTRL_O_42";
	const doc = buildTranscript(
		[
			{ type: "user", turnId: "t1", text: "failed turn" },
			{ type: "thinking", id: "th1", text: SENTINEL, status: "done", durationMs: 1234, charCount: 777 },
			{ type: "tool", callId: "c1", toolName: "bash", status: "error", durationMs: 10, error: "BROKEN" },
			{ type: "notice", turnId: "t1", jobId: "job-1", status: "failed", text: "job failed", error: "JOB_ERR" },
			{ type: "assistant", text: "error answer", marker: "final" },
			{ type: "user", turnId: "t2", text: "done turn" },
			{ type: "thinking", id: "th2", text: "done thinking", status: "done" },
			{
				type: "tool",
				callId: "c2",
				toolName: "read",
				status: "success",
				durationMs: 20,
				details: { text: "DONE_BODY" },
			},
			{ type: "assistant", text: "done answer", marker: "final" },
			{ type: "user", turnId: "t3", text: "active turn" },
			{ type: "thinking", id: "th3", text: `${SENTINEL}_2`, status: "streaming" },
			{ type: "tool", callId: "c3", toolName: "bash", status: "running" },
		],
		{ activeTurnId: "t3", turnStatuses: { t1: "error", t2: "done" } },
	);

	const model = createFoldState(doc, { showThinking: false });
	// Hidden thinking nodes never carry the sentinel in the model document or view state.
	assert.ok(!JSON.stringify(model.getDocument()).includes(SENTINEL));
	assert.ok(!JSON.stringify(model.getViewState()).includes(SENTINEL));
	const t1 = doc.turns[0];
	const t2 = doc.turns[1];
	const t3 = doc.turns[2];
	const g1 = findBlock(t1, "toolGroup");
	const g2 = findBlock(t2, "toolGroup");
	const g3 = findBlock(t3, "toolGroup");
	const n1 = t1.independentBlocks[0];

	model.expandAll();
	for (const turn of doc.turns) {
		assert.equal(model.isTurnExpanded(turn.turnId), true, `turn ${turn.turnId} expanded`);
		const view = turnState(model, turn.turnId);
		assert.equal(view.showL1, true);
	}
	for (const turn of doc.turns) {
		for (const block of [...turn.process, ...turn.independentBlocks]) {
			assert.equal(model.isBlockExpanded(turn.turnId, block.key), true);
		}
	}
	assert.equal(model.isBlockExpanded("t1", "thinking:th1"), true);
	assert.equal(model.isBlockExpanded("t2", "thinking:th2"), true);
	assert.equal(model.isBlockExpanded("t3", "thinking:th3"), true);
	assert.equal(model.isBlockExpanded("t1", g1.key), true);
	assert.equal(model.isBlockExpanded("t2", g2.key), true);
	assert.equal(model.isBlockExpanded("t3", g3.key), true);
	assert.equal(model.isBlockExpanded("t1", n1.key), true);
	for (const callId of ["c1", "c2", "c3"]) assert.equal(model.isToolExpanded(callId), true);

	const expandedView = model.getViewState();
	assert.equal(expandedView.turns.t1.hasError, true);
	assert.equal(expandedView.turns.t1.errorMarkerVisible, true);
	assert.equal(expandedView.turns.t1.blocks["thinking:th1"].hidden, true);
	assert.equal(expandedView.turns.t1.blocks["thinking:th1"].hiddenLabel, HIDDEN_THINKING_LABEL);
	assert.equal(expandedView.turns.t2.blocks[g2.key].showL2, true);
	assert.equal(expandedView.turns.t2.tools.c2.showL3, true);
	const expandedCopy = model.extractCopyText();
	assert.ok(expandedCopy.includes(HIDDEN_THINKING_LABEL));
	assert.ok(!expandedCopy.includes(SENTINEL));
	assert.ok(!expandedCopy.includes("777"));
	assert.ok(!expandedCopy.includes("1234"));
	assert.ok(expandedCopy.includes("DONE_BODY"));

	model.collapseAll();
	for (const turn of doc.turns) {
		assert.equal(model.isTurnExpanded(turn.turnId), false);
		const view = turnState(model, turn.turnId);
		assert.equal(view.expanded, false);
		assert.equal(view.showL0Summary, true);
		assert.equal(view.errorMarkerVisible, true);
		for (const block of turn.process) {
			assert.equal(view.blocks[block.key].expanded, false);
			assert.equal(view.blocks[block.key].showContent, false);
		}
		for (const tool of Object.values(view.tools)) {
			assert.equal(tool.expanded, false);
			assert.equal(tool.showL2, false);
			assert.equal(tool.showL3, false);
			assert.equal(tool.errorMarkerVisible, true);
		}
	}
	const collapsedView = model.getViewState();
	assert.equal(collapsedView.turns.t1.hasError, true);
	assert.equal(collapsedView.turns.t1.errorMarkerVisible, true);
	assert.equal(collapsedView.turns.t1.errorCount, 2);
	assert.equal(collapsedView.turns.t1.blocks[n1.key].expanded, false);
	assert.equal(collapsedView.turns.t1.blocks[n1.key].errorMarkerVisible, true);
	assert.equal(collapsedView.turns.t1.tools.c1.errorMarkerVisible, true);
	assert.equal(collapsedView.turns.t1.blocks["thinking:th1"].hidden, true);
	const collapsedCopy = model.extractCopyText();
	assert.ok(!collapsedCopy.includes(SENTINEL));
	assert.ok(!collapsedCopy.includes("DONE_BODY"));
	assert.ok(!collapsedCopy.includes("BROKEN"));
	assert.ok(collapsedCopy.includes("failed turn"));
	assert.ok(collapsedCopy.includes("error answer"));
	assert.ok(collapsedCopy.includes("done answer"));

	// A new active turn after collapseAll uses its own defaults (expanded), not the old global override.
	const doc2 = buildTranscript(
		[
			{ type: "user", turnId: "t1", text: "failed turn" },
			{ type: "thinking", id: "th1", text: SENTINEL, status: "done", durationMs: 1234, charCount: 777 },
			{ type: "tool", callId: "c1", toolName: "bash", status: "error", durationMs: 10, error: "BROKEN" },
			{ type: "notice", turnId: "t1", jobId: "job-1", status: "failed", text: "job failed", error: "JOB_ERR" },
			{ type: "assistant", text: "error answer", marker: "final" },
			{ type: "user", turnId: "t4", text: "new active", at: 10000 },
			{ type: "thinking", id: "th4", text: "new think", status: "streaming" },
			{ type: "tool", callId: "c4", toolName: "bash", status: "running" },
		],
		{ activeTurnId: "t4", turnStatuses: { t1: "error" } },
	);
	model.syncDocument(doc2);
	assert.equal(model.isTurnExpanded("t1"), false, "existing turn keeps collapse override");
	assert.equal(model.isTurnExpanded("t4"), true, "new active turn defaults expanded");
	assert.equal(model.isToolExpanded("c4"), true);
	// Individual toggle still works after collapseAll.
	assert.equal(model.toggleTurn("t1"), true);
	assert.equal(model.isTurnExpanded("t1"), true);
});

test("showThinking=false projection strips thinking text, excerpts, char counts and durations; input is untouched", () => {
	const S1 = "SENTINEL_THINKING_TEXT_9f3a";
	const S2 = "SENTINEL_EXCERPT_7b2c";
	const S3 = "SENTINEL_PREVIEW_6d1e";
	const raw = buildTranscript(
		[
			{ type: "user", turnId: "t1", text: "question" },
			{ type: "thinking", id: "th1", text: S1, status: "streaming", durationMs: 4321, charCount: 987654 },
			{ type: "tool", callId: "c1", toolName: "bash", status: "running" },
			{ type: "assistant", text: "answer", marker: "final" },
		],
		{ activeTurnId: "t1" },
	);
	// Add extra sensitive-looking fields to the raw thinking node (must be dropped by projection).
	const rawWithExtras: TranscriptDocument = {
		...raw,
		turns: raw.turns.map((turn) => ({
			...turn,
			process: turn.process.map((block) =>
				block.kind === "thinking" ? { ...block, excerpt: S2, preview: S3, hidden: false } : block,
			),
		})),
	};
	const rawSnapshot = JSON.stringify(rawWithExtras);
	assert.ok(rawSnapshot.includes(S1));
	assert.ok(rawSnapshot.includes(S2));

	const projected = projectTranscript(rawWithExtras, { showThinking: false });
	assert.notEqual(projected, rawWithExtras);
	const projectedJson = JSON.stringify(projected);
	for (const forbidden of [S1, S2, S3, "987654", "4321"]) {
		assert.ok(!projectedJson.includes(forbidden), `projected doc leaks ${forbidden}`);
	}
	// Input document is not mutated.
	assert.equal(JSON.stringify(rawWithExtras), rawSnapshot);
	assert.ok(asThinking(rawWithExtras.turns[0].process[0]).text?.includes(S1));

	const hiddenBlock = asThinking(projected.turns[0].process[0]);
	assert.equal(hiddenBlock.kind, "thinking");
	assert.equal(hiddenBlock.key, "thinking:th1");
	assert.equal(hiddenBlock.hidden, true);
	assert.equal(hiddenBlock.hiddenLabel, HIDDEN_THINKING_LABEL);
	assert.equal(hiddenBlock.hiddenLabelKey, "transcript.thinkingHidden");
	for (const key of ["text", "charCount", "durationMs", "excerpt", "preview", "status", "streaming"]) {
		assert.equal(Object.hasOwn(hiddenBlock, key), false, `hidden thinking must drop ${key}`);
	}

	// Re-projection is idempotent and never resurrects text, even with showThinking true.
	const reprojectedFalse = projectTranscript(projected, { showThinking: false });
	assert.ok(!JSON.stringify(reprojectedFalse).includes(S1));
	const reprojectedTrue = projectTranscript(projected, { showThinking: true });
	assert.ok(!JSON.stringify(reprojectedTrue).includes(S1));
	assert.equal(asThinking(reprojectedTrue.turns[0].process[0]).hidden, true);

	// Missing/false option fails closed.
	const defaulted = projectTranscript(rawWithExtras);
	assert.ok(!JSON.stringify(defaulted).includes(S1));
	assert.equal(asThinking(defaulted.turns[0].process[0]).hidden, true);

	// showThinking=true keeps visible text but still whitelists away extra sensitive fields.
	const visible = projectTranscript(rawWithExtras, { showThinking: true });
	assert.ok(JSON.stringify(visible).includes(S1));
	assert.ok(!JSON.stringify(visible).includes(S2));
	assert.ok(!JSON.stringify(visible).includes(S3));
	assert.equal(asThinking(visible.turns[0].process[0]).hidden, undefined);

	// Fold model with showThinking=false and raw doc projects before any state/copy API.
	const model = createFoldState(rawWithExtras, { showThinking: false });
	assert.ok(!JSON.stringify(model.getDocument()).includes(S1));
	assert.ok(!JSON.stringify(model.getViewState()).includes(S1));
	assert.equal(model.isBlockExpanded("t1", "thinking:th1"), false);
	assert.equal(model.toggleBlock("t1", "thinking:th1"), true);
	const copyFromModel = model.extractCopyText();
	assert.ok(copyFromModel.includes(HIDDEN_THINKING_LABEL));
	assert.ok(!copyFromModel.includes(S1));
	// Exported copy helper also enforces projection even if handed the raw document.
	const copyFromRaw = extractCopyText(rawWithExtras, model);
	assert.ok(copyFromRaw.includes(HIDDEN_THINKING_LABEL));
	assert.ok(!copyFromRaw.includes(S1));
	assert.ok(!copyFromRaw.includes(S2));
	assert.ok(!copyFromRaw.includes(S3));
	assert.ok(!copyFromRaw.includes("987654"));
	assert.ok(!copyFromRaw.includes("4321"));
	const hiddenView = blockState(model, "t1", "thinking:th1");
	assert.equal(hiddenView.hidden, true);
	assert.equal(hiddenView.hiddenLabel, HIDDEN_THINKING_LABEL);

	// Visible-thinking model on raw doc can still show real text.
	const visibleModel = createFoldState(raw, { showThinking: true });
	visibleModel.expandAll();
	assert.ok(visibleModel.extractCopyText().includes(S1));
	assert.ok(JSON.stringify(visibleModel.getDocument()).includes(S1));
});

test("extractCopyText returns only visible expanded content, strips decoration and ANSI, excludes collapsed nodes", () => {
	const doc = buildTranscript([
		{ type: "system", id: "sys1", text: "SYSTEM_HEADER_THETA" },
		{ type: "user", turnId: "t1", text: "Question line" },
		{ type: "thinking", id: "th1", text: "thinking alpha" },
		{ type: "assistant", text: "intermediate beta", marker: "intermediate" },
		{
			type: "tool",
			callId: "c1",
			toolName: "read",
			target: "src/a.ts",
			summary: "read summary",
			status: "success",
			durationMs: 10,
			details: { kind: "text", text: "READ_BODY_GAMMA \u001b[31mRED_OUTPUT\u001b[0m" },
		},
		{
			type: "tool",
			callId: "c2",
			toolName: "edit",
			target: "src/a.ts",
			status: "success",
			durationMs: 20,
			diffStats: { added: 1, removed: 1 },
			details: { kind: "diff", diff: "-old\n+new" },
		},
		{ type: "compaction", id: "cmp1", text: "COMPACTION_FULL_EPSILON" },
		{
			type: "notice",
			turnId: "t1",
			id: "n1",
			status: "completed",
			text: "notice header zeta",
			output: "notice output eta",
		},
		{ type: "assistant", text: "FINAL_ANSWER_DELTA", marker: "final", turnStatus: "done" },
	]);
	const model = createFoldState(doc);
	const turn = doc.turns[0];
	const groupKey = findBlock(turn, "toolGroup").key;
	const noticeKey = findIndependent(turn.independentBlocks, "notice").key;
	const compactionKey = findIndependent(turn.independentBlocks, "compaction").key;

	const base = model.extractCopyText();
	assert.ok(base.includes("Question line"));
	assert.ok(base.includes("FINAL_ANSWER_DELTA"));
	assert.ok(base.includes("SYSTEM_HEADER_THETA"));
	assert.ok(base.includes("notice header zeta"), "visible one-line notice header");
	for (const hidden of [
		"thinking alpha",
		"intermediate beta",
		"READ_BODY_GAMMA",
		"RED_OUTPUT",
		"-old",
		"+new",
		"COMPACTION_FULL_EPSILON",
		"notice output eta",
	]) {
		assert.ok(!base.includes(hidden), `collapsed content leaked: ${hidden}`);
	}

	model.toggleTurn("t1");
	const l1 = model.extractCopyText();
	assert.ok(l1.includes("intermediate beta"));
	assert.ok(!l1.includes("thinking alpha"), "thinking block is still collapsed");
	assert.ok(!l1.includes("READ_BODY_GAMMA"), "tool group L2 is still collapsed");

	model.toggleBlock("t1", "thinking:th1");
	assert.ok(model.extractCopyText().includes("thinking alpha"));

	model.toggleBlock("t1", groupKey);
	const l2 = model.extractCopyText();
	assert.ok(l2.includes("read src/a.ts"));
	assert.ok(l2.includes("edit src/a.ts"));
	assert.ok(!l2.includes("READ_BODY_GAMMA"), "L3 tool detail still collapsed");
	assert.ok(!l2.includes("-old"));

	assert.equal(model.toggleTool("c1"), true);
	const c1Copy = model.extractCopyText();
	assert.ok(c1Copy.includes("READ_BODY_GAMMA"));
	assert.ok(c1Copy.includes("RED_OUTPUT"));
	assert.ok(!c1Copy.includes("\u001b["), "ANSI should be stripped from copied output");
	assert.ok(!c1Copy.includes("-old"), "other tool details remain collapsed");

	model.toggleTool("c2");
	const c2Copy = model.extractCopyText();
	assert.ok(c2Copy.includes("-old"));
	assert.ok(c2Copy.includes("+new"));

	model.toggleBlock("t1", compactionKey);
	assert.ok(model.extractCopyText().includes("COMPACTION_FULL_EPSILON"));
	model.toggleBlock("t1", noticeKey);
	assert.ok(model.extractCopyText().includes("notice output eta"));

	// Decoration glyphs are never added by copy extraction.
	const all = model.extractCopyText();
	for (const glyph of ["▸", "▾", "●", "○", "❯", "⎿"]) {
		assert.ok(!all.includes(glyph), `copy must not contain decoration ${glyph}`);
	}

	// Collapsing the turn hides process content again, keeping only L0/user/answer/independent headers.
	model.toggleTurn("t1");
	const collapsedAgain = model.extractCopyText();
	assert.ok(collapsedAgain.includes("Question line"));
	assert.ok(collapsedAgain.includes("FINAL_ANSWER_DELTA"));
	assert.ok(!collapsedAgain.includes("thinking alpha"));
	assert.ok(!collapsedAgain.includes("READ_BODY_GAMMA"));
	assert.ok(!collapsedAgain.includes("intermediate beta"));

	// System block is an independent block and can be toggled too.
	const systemBlock = doc.standaloneBlocks[0];
	assert.equal(model.isBlockExpanded(null, systemBlock.key), true);
	assert.equal(model.toggleBlock(null, systemBlock.key), false);
	assert.ok(!model.extractCopyText().includes("SYSTEM_HEADER_THETA"));
});

test("fold toggles ignore unknown keys and do not leak state across unknown ids", () => {
	const doc = buildTranscript(
		[
			{ type: "user", turnId: "t1", text: "x" },
			{ type: "assistant", text: "y", marker: "final" },
		],
		{ turnStatuses: { t1: "done" } },
	);
	const model = createFoldState(doc);
	assert.equal(model.isTurnExpanded("nope"), false);
	assert.equal(model.toggleTurn("nope"), false);
	assert.equal(model.isBlockExpanded("t1", "missing"), false);
	assert.equal(model.toggleBlock("t1", "missing"), false);
	assert.equal(model.toggleBlock(null, "missing"), false);
	assert.equal(model.isToolExpanded("missing"), false);
	assert.equal(model.toggleTool("missing"), false);
	assert.equal(model.getEffectiveTurnState("nope"), undefined);
	assert.equal(model.getEffectiveBlockState("t1", "missing"), undefined);
	assert.equal(model.getEffectiveToolState("missing"), undefined);
	assert.equal(createFoldState().extractCopyText(), "");
	assert.equal(extractCopyText(doc, model), "x\ny");
});

test("job terminal notice upsert is idempotent by stable jobId, attaches to active turn, otherwise standalone", () => {
	const activeDoc = buildTranscript(
		[
			{ type: "user", turnId: "t1", text: "running work" },
			{ type: "tool", callId: "c1", toolName: "bash", status: "running" },
		],
		{ activeTurnId: "t1" },
	);
	const model = createFoldState(activeDoc);

	const r1 = upsertJobNotice(activeDoc, {
		jobId: "job-1",
		status: "completed",
		text: "job-1 completed",
		jobName: "npm test",
		exitCode: 0,
		durationMs: 1200,
	});
	assert.equal(r1.added, true);
	assert.notEqual(r1.document, activeDoc);
	assert.equal(activeDoc.turns[0].independentBlocks.length, 0, "input document is not mutated");
	assert.equal(r1.document.turns[0].independentBlocks.length, 1);
	assert.equal(r1.document.standaloneBlocks.length, 0);
	const n1 = r1.document.turns[0].independentBlocks[0];
	assert.equal(n1.kind, "notice");
	assert.equal(n1.key, "notice:job:job-1");
	assert.equal(n1.jobId, "job-1");
	assert.equal(n1.status, "completed");
	assert.equal(n1.exitCode, 0);
	assert.equal(n1.durationMs, 1200);
	assert.equal(n1.jobName, "npm test");
	assert.equal(n1.text, "job-1 completed");

	// Duplicate terminal (even with different status/text) is ignored for the same jobId.
	const r2 = upsertJobNotice(r1.document, {
		jobId: "job-1",
		status: "failed",
		text: "duplicate stale terminal",
	});
	assert.equal(r2.added, false);
	assert.equal(r2.document, r1.document);
	assert.equal(r2.document.turns[0].independentBlocks.length, 1);
	const duplicateNotice = r2.document.turns[0].independentBlocks[0];
	assert.ok(duplicateNotice.kind === "notice");
	assert.equal(duplicateNotice.status, "completed");

	model.syncDocument(r1.document);
	// Completed notice is collapsed by default; the running turn stays expanded.
	assert.equal(model.isBlockExpanded("t1", n1.key), false);
	assert.equal(model.isTurnExpanded("t1"), true);

	// New failed job while turn is active -> attached to same turn and auto-expanded.
	const r3 = upsertJobNotice(r2.document, {
		jobId: "job-2",
		status: "failed",
		text: "job-2 failed",
		error: "JOB2_ERR",
		output: "JOB2_OUT",
	});
	assert.equal(r3.added, true);
	assert.equal(r3.document.turns[0].independentBlocks.length, 2);
	const n2 = r3.document.turns[0].independentBlocks[1];
	assert.equal(n2.key, "notice:job:job-2");
	model.syncDocument(r3.document);
	assert.equal(model.isBlockExpanded("t1", n2.key), true, "failed notice auto-expands");
	assert.equal(model.isBlockExpanded("t1", n1.key), false);
	assert.equal(turnState(model, "t1").summary.noticeFailureCount, 1);
	assert.equal(blockState(model, "t1", n2.key).hasError, true);
	assert.equal(blockState(model, "t1", n2.key).errorMarkerVisible, true);

	// User collapses the failed notice + turn; same failure/duplicate terminal preserves collapse.
	model.collapseAll();
	assert.equal(model.isTurnExpanded("t1"), false);
	assert.equal(model.isBlockExpanded("t1", n2.key), false);
	model.syncDocument(r3.document);
	assert.equal(model.isTurnExpanded("t1"), false);
	assert.equal(model.isBlockExpanded("t1", n2.key), false);
	const dupFail = upsertJobNotice(r3.document, { jobId: "job-2", status: "failed", text: "dup" });
	assert.equal(dupFail.added, false);
	assert.equal(dupFail.document, r3.document);
	model.syncDocument(dupFail.document);
	assert.equal(model.isTurnExpanded("t1"), false);
	assert.equal(model.isBlockExpanded("t1", n2.key), false);

	// A newer failure re-expands the turn and its failed notices.
	const r4 = upsertJobNotice(dupFail.document, { jobId: "job-3", status: "failed", text: "job-3 failed" });
	assert.equal(r4.added, true);
	model.syncDocument(r4.document);
	const n3 = findNotice(r4.document.turns[0].independentBlocks, (b) => b.jobId === "job-3");
	assert.equal(model.isTurnExpanded("t1"), true);
	assert.equal(model.isBlockExpanded("t1", n3.key), true);
	assert.equal(turnState(model, "t1").summary.noticeFailureCount, 2);

	// No active turn -> standalone notice appended at the end of the transcript.
	const doneDoc = buildTranscript([
		{ type: "user", turnId: "d1", text: "finished" },
		{ type: "assistant", text: "done answer", marker: "final", turnStatus: "done", turnEndedAt: 2000, at: 1500 },
	]);
	const r5 = upsertJobNotice(doneDoc, {
		jobId: "job-4",
		status: "failed",
		text: "late job failed",
		error: "LATE_ERR",
	});
	assert.equal(r5.added, true);
	assert.equal(r5.document.turns[0].independentBlocks.length, 0);
	assert.equal(r5.document.standaloneBlocks.length, 1);
	const n4 = r5.document.standaloneBlocks[0];
	assert.equal(n4.key, "notice:job:job-4");

	const standaloneModel = createFoldState(r5.document);
	assert.equal(standaloneModel.isTurnExpanded("d1"), false, "done turn stays collapsed");
	assert.equal(standaloneModel.isBlockExpanded(null, n4.key), true, "standalone failed notice auto-expands");
	assert.equal(blockState(standaloneModel, null, n4.key).hasError, true);
	assert.equal(blockState(standaloneModel, null, n4.key).errorMarkerVisible, true);
	assert.ok(standaloneModel.extractCopyText().includes("late job failed"));
	assert.ok(standaloneModel.extractCopyText().includes("LATE_ERR"));

	// Last job completes -> still appended; collapsed but header visible.
	const r6 = upsertJobNotice(r5.document, {
		jobId: "job-5",
		status: "completed",
		text: "job-5 done",
		output: "JOB5_OUTPUT",
	});
	assert.equal(r6.added, true);
	assert.equal(r6.document.standaloneBlocks.length, 2);
	assert.equal(r6.document.standaloneBlocks[1].key, "notice:job:job-5");
	standaloneModel.syncDocument(r6.document);
	const n5 = r6.document.standaloneBlocks[1];
	assert.equal(standaloneModel.isBlockExpanded(null, n5.key), false);
	const copy = standaloneModel.extractCopyText();
	assert.ok(copy.includes("job-5 done"));
	assert.ok(!copy.includes("JOB5_OUTPUT"));
	// Duplicate completion doesn't duplicate the notice.
	const dupDone = upsertJobNotice(r6.document, { jobId: "job-5", status: "completed", text: "again" });
	assert.equal(dupDone.added, false);
	assert.equal(dupDone.document, r6.document);
	assert.equal(dupDone.document.standaloneBlocks.length, 2);
	// Refreshing with the same doc preserves per-notice collapse.
	standaloneModel.syncDocument(dupDone.document);
	assert.equal(standaloneModel.isBlockExpanded(null, n4.key), true);
	assert.equal(standaloneModel.isBlockExpanded(null, n5.key), false);

	// Explicit turnId attaches to an otherwise completed turn rather than standalone.
	const r7 = upsertJobNotice(doneDoc, {
		jobId: "job-6",
		status: "failed",
		text: "turn-attached failure",
		turnId: "d1",
	});
	assert.equal(r7.added, true);
	assert.equal(r7.document.turns[0].independentBlocks.length, 1);
	assert.equal(r7.document.standaloneBlocks.length, 0);

	// Explicit dedupeKey dedupes across differing jobIds.
	const d1 = upsertJobNotice(doneDoc, { jobId: "job-a", dedupeKey: "custom-key", status: "completed", text: "a" });
	const d2 = upsertJobNotice(d1.document, { jobId: "job-b", dedupeKey: "custom-key", status: "completed", text: "b" });
	assert.equal(d1.added, true);
	assert.equal(d2.added, false);
	assert.equal(d2.document, d1.document);
	assert.equal(d2.document.standaloneBlocks.length, 1);

	// Stable identity is mandatory (fail closed).
	assert.throws(() => upsertJobNotice(doneDoc, { status: "failed", text: "no id" }), TypeError);
	assert.throws(() => upsertJobNotice(doneDoc, { jobId: "", status: "failed" }), TypeError);
});

test("replay/buildTranscript dedupes job notices, and session switch/rebuild resets fold defaults", () => {
	const SENTINEL_NOTICE_DUP = "DUP_REPLAY_NOTICE";
	const replayDoc = buildTranscript([
		{ type: "user", turnId: "t1", text: "replay" },
		{ type: "thinking", id: "th1", text: "replay thinking", status: "done" },
		{ type: "tool", callId: "c1", toolName: "read", status: "success", durationMs: 10 },
		{ type: "assistant", text: "replay answer", marker: "final", turnStatus: "done", at: 1200, turnEndedAt: 2000 },
		{ type: "notice", jobId: "job-r1", status: "failed", text: SENTINEL_NOTICE_DUP, error: "REPLAY_ERR" },
		{ type: "notice", jobId: "job-r1", status: "failed", text: `${SENTINEL_NOTICE_DUP}_DUP`, error: "DUP_ERR" },
		{ type: "notice", jobId: "job-r2", status: "completed", text: "replay completed", output: "REPLAY_OUT" },
		{ type: "notice", jobId: "job-r2", status: "completed", text: "replay completed dup" },
	]);
	// The done turn collapses; late notices are standalone and deduped.
	assert.equal(replayDoc.turns.length, 1);
	assert.equal(replayDoc.turns[0].independentBlocks.length, 0);
	assert.equal(replayDoc.standaloneBlocks.length, 2);
	assert.deepEqual(
		replayDoc.standaloneBlocks.map((b) => b.key),
		["notice:job:job-r1", "notice:job:job-r2"],
	);
	assert.equal(replayDoc.standaloneBlocks[0].text, SENTINEL_NOTICE_DUP);
	const replayErrorBlock = replayDoc.standaloneBlocks[0];
	assert.ok(replayErrorBlock.kind === "notice");
	assert.equal(replayErrorBlock.error, "REPLAY_ERR");

	const model = createFoldState(replayDoc);
	assert.equal(model.isTurnExpanded("t1"), false);
	assert.equal(model.isBlockExpanded(null, "notice:job:job-r1"), true, "first terminal failed notice auto-expands");
	assert.equal(model.isBlockExpanded(null, "notice:job:job-r2"), false);
	// Replaying the same doc (refresh) doesn't duplicate notices or change folds.
	model.toggleBlock(null, "notice:job:job-r1"); // collapse failed notice manually
	assert.equal(model.isBlockExpanded(null, "notice:job:job-r1"), false);
	model.syncDocument(buildTranscript(replayDocToEntries()));
	assert.equal(getDocument(model).standaloneBlocks.length, 2);
	assert.equal(model.isBlockExpanded(null, "notice:job:job-r1"), false);

	function replayDocToEntries(): TranscriptEntry[] {
		return [
			{ type: "user", turnId: "t1", text: "replay" },
			{ type: "tool", callId: "c1", toolName: "read", status: "success", durationMs: 10 },
			{ type: "assistant", text: "replay answer", marker: "final", turnStatus: "done", at: 1200, turnEndedAt: 2000 },
			{ type: "notice", jobId: "job-r1", status: "failed", text: SENTINEL_NOTICE_DUP, error: "REPLAY_ERR" },
			{ type: "notice", jobId: "job-r1", status: "failed", text: `${SENTINEL_NOTICE_DUP}_DUP` },
			{ type: "notice", jobId: "job-r2", status: "completed", text: "replay completed", output: "REPLAY_OUT" },
		];
	}

	// Manual overrides persist on the same document/session.
	assert.equal(model.toggleTurn("t1"), true);
	assert.equal(model.toggleTool("c1"), true);
	assert.equal(model.isTurnExpanded("t1"), true);
	assert.equal(model.isToolExpanded("c1"), true);
	model.syncDocument(replayDoc);
	assert.equal(model.isTurnExpanded("t1"), true);
	assert.equal(model.isToolExpanded("c1"), true);

	// Rebuilding with a different session resets overrides to defaults.
	const otherSession = buildTranscript(
		[
			{ type: "user", turnId: "t1", text: "replay" },
			{ type: "tool", callId: "c1", toolName: "read", status: "success", durationMs: 10 },
			{ type: "assistant", text: "replay answer", marker: "final", turnStatus: "done", at: 1200, turnEndedAt: 2000 },
		],
		{ sessionId: "session-b" },
	);
	const sessionA = buildTranscript(
		[
			{ type: "user", turnId: "t1", text: "replay" },
			{ type: "assistant", text: "replay answer", marker: "final", turnStatus: "done" },
		],
		{ sessionId: "session-a" },
	);
	const sessionModel = createFoldState(sessionA);
	sessionModel.toggleTurn("t1");
	assert.equal(sessionModel.isTurnExpanded("t1"), true);
	sessionModel.syncDocument(otherSession);
	assert.equal(sessionModel.isTurnExpanded("t1"), false, "session switch resets overrides");
	assert.equal(sessionModel.isToolExpanded("c1"), false);

	// Explicit reset option also clears overrides, and a fresh model on rebuilt doc defaults collapsed.
	sessionModel.toggleTurn("t1");
	assert.equal(sessionModel.isTurnExpanded("t1"), true);
	sessionModel.syncDocument(otherSession, { reset: true });
	assert.equal(sessionModel.isTurnExpanded("t1"), false);
	sessionModel.toggleTurn("t1");
	sessionModel.reset();
	assert.equal(sessionModel.isTurnExpanded("t1"), false);

	const fresh = new TranscriptFoldModel(otherSession);
	assert.equal(fresh.isTurnExpanded("t1"), false);
	assert.equal(fresh.isToolExpanded("c1"), false);
});

test("transcript module is pure: no Pi/node/fs imports, no ANSI rendering, no wall-clock/random", () => {
	const source = readFileSync(path.join(SRC, "transcript-model.ts"), "utf8");
	assert.ok(!/from\s+["']node:/.test(source), "no node: imports");
	assert.ok(!/from\s+["'](?:fs|path|process|os)["']/.test(source), "no fs/host imports");
	assert.ok(!/pi-coding-agent|@earendil-works\/pi/.test(source), "no Pi imports");
	assert.ok(!/\x1b/.test(source), "no ANSI escape/rendering in transcript model");
	assert.ok(!/Date\.now|new Date\s*\(|Math\.random/.test(source), "deterministic model only");
	assert.ok(
		!/process\.(?:env|cwd|argv|platform|versions|hrtime|exit)|globalThis\.process/.test(source),
		"no process access",
	);
	assert.equal(typeof transcript.buildTranscript, "function");
	assert.equal(typeof transcript.projectTranscript, "function");
	assert.equal(typeof transcript.extractCopyText, "function");
	assert.equal(typeof transcript.upsertJobNotice, "function");
	assert.equal(typeof transcript.createFoldState, "function");
	assert.equal(typeof transcript.TranscriptFoldModel, "function");
});

test("reset(null) clears document/fold and malformed null tool details/truncated follow oracle spread semantics", () => {
	const entries = [
		{ type: "user", id: "u1", text: "hi" },
		{ type: "tool", callId: "null-tool", toolName: "read", target: "a.ts", status: "success" },
		{ type: "assistant", id: "a1", text: "done", marker: "final" },
	];
	const raw = buildTranscript(entries as never, { sessionId: "sess-null" });
	const rawTool = raw.turns
		.flatMap((turn) => turn.process)
		.flatMap((block) => (block.kind === "toolGroup" ? block.tools : []))
		.find((candidate) => candidate.callId === "null-tool");
	assert.ok(rawTool, "raw tool node should exist");
	(rawTool as { details?: unknown }).details = null;
	(rawTool as { truncated?: unknown }).truncated = null;
	const projected = projectTranscript(raw, { showThinking: true });
	const tool = projected.turns
		.flatMap((turn) => turn.process)
		.flatMap((block) => (block.kind === "toolGroup" ? block.tools : []))
		.find((candidate) => candidate.callId === "null-tool");
	assert.ok(tool, "tool node should exist");
	assert.deepEqual(tool.details, {});
	assert.deepEqual(tool.truncated, {});
	const model = new TranscriptFoldModel(raw, { showThinking: true });
	model.expandAll();
	model.reset(null);
	assert.equal(model.getDocument(), null);
	assert.equal(extractCopyText(model.getDocument() as never, model), "");
});
