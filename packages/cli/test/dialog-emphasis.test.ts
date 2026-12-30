import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { createNativeTuiController } from "../src/native-tui.ts";
import { FakeTerminal, makeHarnessFixture, optionalFeatures } from "./fixtures/workflow-terminal.ts";

async function start(t: TestContext, columns = 128) {
	const fx = makeHarnessFixture(t);
	const terminal = new FakeTerminal();
	terminal.columns = columns;
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		hostOverrides: optionalFeatures,
	});
	t.after(() => controller.stop());
	await controller.start();
	const startup = stripVTControlCharacters(await terminal.expect("█▀▀▀▄"));
	assert.doesNotMatch(startup, /╭─+ Main/);
	return {
		terminal,
		runtime: controller.runtime,
		...controller.host.portsForGeneration(controller.runtime.session.generation),
	};
}
function selection(frame: string, label: string) {
	const lines = frame.split(/\x1b\[\d+;\d+H/);
	const line = lines.find((l) => l.includes(label));
	assert.ok(line, label);
	assert.match(line, /\x1b\[48;(?:2|5);/);
	assert.match(stripVTControlCharacters(line), new RegExp(`› ${label}`));
}

test("Approval frame remains legible in compact mode and defaults to Deny", async (t) => {
	const { terminal, approvalPort } = await start(t, 78);
	const result = approvalPort.requestApproval({
		requestId: "p1",
		toolCallId: "test",
		toolName: "write",
		title: "Write a synthetic file",
	});
	const frame = await terminal.expect("Allow once");
	assert.match(frame, /PhysGo Permissions/);
	assert.match(frame, /╭/);
	selection(frame, "○ Deny");
	terminal.key("\r");
	assert.equal((await result).status, "denied");
});
test("Workflow review keeps the actual write choice visible and clearly selected", async (t) => {
	const { terminal, decisionPort } = await start(t);
	const result = decisionPort.request({
		requestId: "d1",
		kind: "workflow_apply",
		title: "Review a synthetic plan",
		body: "检查条件".repeat(4),
	});
	const frame = await terminal.expect("Confirm these changes");
	assert.match(frame, /Review changes/);
	selection(frame, "Cancel");
	terminal.key("\x1b[B");
	const selected = await terminal.expect("Confirm these changes");
	selection(selected, "Confirm these changes");
	terminal.key("\x1b");
	assert.equal((await result).action, "cancel");
});
test("Question and free text entry stay framed and do not answer until submitted", async (t) => {
	const { terminal, questionPort } = await start(t);
	const result = questionPort.ask({
		requestId: "q1",
		source: "discuss-7",
		questions: [{ id: "q", question: "Which mesh?", multiSelect: false, options: [{ label: "Coarse" }] }],
	});
	const frame = await terminal.expect("Other: ");
	assert.match(frame, /Question 1\/1/);
	assert.match(frame, /Source: Chat #7/);
	selection(frame, "○ Coarse");
	terminal.key("\x1b[B");
	terminal.key("\r");
	const input = await terminal.expect("blank skips");
	assert.match(input, /Other: █/);
	terminal.key("细网格");
	terminal.key("\r");
	const answer = await result;
	assert.equal(answer.status, "answered");
	assert.equal(answer.answers?.[0]?.custom, "细网格");
});
test("Question notes and multi-select use the current option and advance on Enter", async (t) => {
	const { terminal, questionPort } = await start(t);
	const result = questionPort.ask({
		requestId: "q2",
		questions: [
			{
				id: "step",
				header: "步长",
				question: "选择网格",
				multiSelect: false,
				options: [
					{ label: "1/8", description: "较粗" },
					{ label: "1/16", description: "较细" },
				],
			},
			{
				id: "tests",
				header: "检查",
				question: "核对哪些条件？",
				multiSelect: true,
				options: [{ label: "单位" }, { label: "收敛" }],
			},
		],
	});
	await terminal.expect("Question 1/2 · 步长");
	terminal.key("\x1b[B");
	terminal.key("\t");
	await terminal.expect("为「1/16」补充说明");
	terminal.key("校验");
	terminal.key("\r");
	await terminal.expect("Question 2/2 · 检查");
	terminal.key(" ");
	terminal.key("\x1b[B");
	terminal.key(" ");
	terminal.key("\r");
	assert.deepEqual(await result, {
		requestId: "q2",
		status: "answered",
		answers: [
			{ id: "step", selected: ["1/16"], note: "校验" },
			{ id: "tests", selected: ["单位", "收敛"] },
		],
	});
});
test("Permission selection stops at Deny and cannot cross the top on ArrowUp", async (t) => {
	const { terminal, approvalPort } = await start(t);
	const result = approvalPort.requestApproval({
		requestId: "top-guard",
		toolCallId: "test",
		toolName: "write",
		title: "Review access",
	});
	await terminal.expect("Allow once");
	terminal.key("\x1b[A");
	terminal.key("\r");
	assert.equal((await result).status, "denied");
});

test("Cancellation invalidates the decision but a human wait has no deadline", async (t) => {
	const { terminal, decisionPort } = await start(t);
	const cancel = new AbortController();
	const request = decisionPort.request(
		{ requestId: "abort", kind: "approval", title: "Review access" },
		{ signal: cancel.signal },
	);
	await terminal.expect("Review access");
	terminal.key("\x1b[B");
	cancel.abort();
	assert.equal((await request).action, "cancel");
	const deadline = decisionPort.request(
		{ requestId: "timeout", kind: "approval", title: "Review again" },
		{ timeout: 50 },
	);
	await terminal.expect("Review again");
	await new Promise((r) => setTimeout(r, 90));
	terminal.key("\x1b[B");
	terminal.key("\r");
	assert.equal((await deadline).action, "approve");
});

test("A resize invalidates approval even before the next frame is drawn", async (t) => {
	const { terminal, approvalPort } = await start(t);
	const result = approvalPort.requestApproval({
		requestId: "resize-guard",
		toolCallId: "test",
		toolName: "write",
		title: "Review access",
	});
	await terminal.expect("Allow once");
	terminal.key("\x1b[B");
	selection(await terminal.expect("Allow once"), "○ Allow once");
	terminal.columns = 18;
	terminal.resize();
	terminal.key("\r");
	terminal.key("\x1b");
	assert.notEqual((await result).status, "approved");
});

test("Actual permission dialog shows Other inline and returns a denial note", async (t) => {
	const { terminal, approvalPort } = await start(t);
	const result = approvalPort.requestApproval({
		requestId: "other",
		toolCallId: "test",
		toolName: "write",
		title: "Review access",
	});
	const initial = await terminal.expect("Allow once");
	assert.match(initial, /Deny with note:/);
	terminal.key("\x1b[B");
	terminal.key("\x1b[B");
	terminal.key("\x1b[B");
	terminal.key("仅预览");
	const frame = await terminal.expect("仅预览");
	assert.match(stripVTControlCharacters(frame), /› ○ Deny with note: 仅预览█/);
	terminal.key("\r");
	assert.deepEqual(await result, { requestId: "other", status: "denied", reason: "OTHER", note: "仅预览" });
});
test("An open-ended question focuses input and preserves the draft between questions", async (t) => {
	const { terminal, questionPort } = await start(t);
	const result = questionPort.ask({
		requestId: "open",
		timeoutMs: 30,
		questions: [
			{ id: "a", question: "说明方法", options: [], multiSelect: false },
			{ id: "b", question: "选一个", options: [{ label: "甲" }], multiSelect: false },
		],
	});
	await terminal.expect("Answer: ");
	terminal.key("我 的方法");
	terminal.key("\x1b[C");
	await terminal.expect("选一个");
	terminal.key("\x1b[D");
	await terminal.expect("我 的方法");
	await new Promise((r) => setTimeout(r, 55));
	terminal.key("\r");
	await terminal.expect("选一个");
	terminal.key("\r");
	assert.deepEqual((await result).answers, [
		{ id: "a", selected: [], custom: "我 的方法" },
		{ id: "b", selected: ["甲"] },
	]);
});
test("Missing options reach the free text editor through the entire runtime", async (t) => {
	const { terminal, runtime } = await start(t);
	const result = runtime.executeTool(
		"ask_user_question",
		{ questions: [{ id: "q", question: "写下单位" }] },
		{ timeoutMs: 200 },
	);
	await terminal.expect("Answer: ");
	await new Promise((resolve) => setTimeout(resolve, 280));
	terminal.key("eV");
	terminal.key("\r");
	const answer = await result;
	assert.ok(!answer.isError, JSON.stringify(answer));
	assert.match(JSON.stringify(answer), /eV/);
});
