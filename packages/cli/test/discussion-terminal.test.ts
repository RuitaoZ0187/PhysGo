import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Loader } from "@earendil-works/pi-tui";
import type { SubagentHostEvent, SubagentHostStartRequest } from "@physgo/subagents";
import { appKeyLabel, loadSidebarConfig } from "@physgo/ui";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { createActivityLayout, createActivityTranscript } from "../src/interactive/discussion-section.ts";
import { createNativeTuiController } from "../src/native-tui.ts";
import { makeHarnessFixture, optionalFeatures } from "./fixtures/workflow-terminal.ts";

async function terminalFixture(
	t: TestContext,
	width: number,
	height: number,
	bindings?: Record<string, unknown>,
	readImage?: () => Promise<{ mimeType: string; bytes: Buffer }>,
) {
	const fx = makeHarnessFixture(t);
	if (bindings) writeFileSync(join(fx.hostOptions.agentDir, "keybindings.json"), JSON.stringify(bindings));
	const terminal = new VirtualTerminal(width, height);
	const requests: SubagentHostStartRequest[] = [];
	const sent: string[] = [];
	let emit: (event: SubagentHostEvent) => void = () => {};
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		readImage,
		hostOverrides: {
			...optionalFeatures,
			includeSubagents: true,
			subagentHost: {
				onEvent(listener) {
					emit = listener;
					return () => {};
				},
				async spawn(req) {
					requests.push(req);
					return {
						alias: req.alias,
						async send(text) {
							sent.push(text);
						},
						async stop() {},
					};
				},
			},
		},
	});
	await controller.start();
	t.after(() => controller.stop());
	const key = (text: string) => terminal.sendInput(text);
	const frame = async () => {
		await controller.whenIdle();
		await new Promise((r) => setTimeout(r, 55));
		return (await terminal.flushAndGetViewport()).join("\n");
	};
	const submit = async (text: string) => {
		key(text);
		key("\r");
		return frame();
	};
	await frame();
	return {
		cwd: fx.cwd,
		controller,
		key,
		click(x: number, y: number) {
			key(`\x1b[<0;${x};${y}M`);
			key(`\x1b[<0;${x};${y}m`);
		},
		submit,
		frame,
		requests,
		sent,
		sidebar: () => loadSidebarConfig(fx.hostOptions.agentDir),
		emit: (event: SubagentHostEvent) => emit(event),
		terminal,
	};
}

test("Right-click pastes screenshots only once into the clicked Main or Chat editor", async (t) => {
	let reads = 0;
	const f = await terminalFixture(t, 132, 42, undefined, async () => {
		reads++;
		return {
			mimeType: "image/png",
			bytes: Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
				"base64",
			),
		};
	});
	const press = (button: number, x: number, y: number) => {
		f.key(`\x1b[<${button};${x};${y}M`);
		f.key(`\x1b[<${button};${x};${y}m`);
	};
	await f.submit("/chat new clean");
	f.key("chat-note");
	const chat = await f.frame();
	const side = chat.split("\n").findIndex((line) => line.includes("chat-note")) + 1;
	const main = chat.split("\n").findIndex((line) => line.trimStart().startsWith("╭──")) + 2;
	assert.ok(side > 0 && main > 1, chat);
	press(6, 8, main);
	assert.equal(reads, 0);
	press(2, 8, main);
	const screen = await f.frame();
	assert.equal(f.controller.host.getMainDraft?.(), "[图 1]", screen);
	press(2, 121, side);
	const after = await f.frame();
	assert.match(after, /chat-note\[图 2\]/, after);
	assert.equal(f.controller.host.getMainDraft?.(), "[图 1]");
	assert.equal(reads, 2);
	assert.equal(f.requests.length, 0);
});

test("Main Context switches categories without closing the preview", async (t) => {
	const f = await terminalFixture(t, 132, 42);
	const start = await f.submit("/context");
	const click = (label: string) => {
		const row = start.split("\n").findIndex((line) => line.includes(`■ ${label}`));
		assert.ok(row > 0, label);
		f.click(115, row + 1);
	};
	for (const label of ["System Prompt", "Custom Tools", "System Prompt"]) {
		click(label);
		assert.ok((await f.frame()).split("\n")[2]?.trimStart().startsWith(label), label);
	}
	click("Custom Tools");
	click("System Prompt");
	click("Custom Tools");
	assert.match((await f.frame()).split("\n")[2]!, /^\s*Custom Tools/);
	f.key("\x1b");
	assert.doesNotMatch(await f.frame(), /Esc Back/);
});

test("Context detail closes on one sidebar click and routes the next key to Chat or Subagents", async (t) => {
	const f = await terminalFixture(t, 132, 42);
	await f.submit("/subagent start reviewer inspect");
	f.emit({ type: "status", alias: "reviewer-1", status: "idle", summary: "agent inspection" });
	await f.submit("/chat new clean");
	f.key("draft");
	const tab = async (label: string) => {
		const header = (await f.frame()).split("\n")[0]!;
		const x = header.indexOf(label);
		assert.ok(x > 0, header);
		f.click(x + 2, 1);
	};
	const inspect = async () => {
		await tab("Context");
		const row = (await f.frame()).split("\n").findIndex((line) => line.includes("■ System Prompt"));
		assert.ok(row > 0);
		f.click(115, row + 1);
		assert.match(await f.frame(), /Esc Back/);
	};
	await inspect();
	f.key("\x1b[<65;115;15M");
	assert.match(await f.frame(), /Esc Back/);
	await tab("Chat");
	f.key("-continued");
	const chat = await f.frame();
	assert.doesNotMatch(chat, /Esc Back/);
	assert.match(chat, /draft-continued/);
	await inspect();
	await tab("Subagents");
	f.key("\r");
	const agents = await f.frame();
	assert.doesNotMatch(agents, /Esc Back/);
	assert.match(agents, /agent inspection/);
	assert.deepEqual(f.sent, []);
});

test("An incoming permission request must be visible above Context and keep focus until dismissed", async (t) => {
	const f = await terminalFixture(t, 132, 42);
	const start = await f.submit("/context");
	const row = start.split("\n").findIndex((line) => line.includes("■ System Prompt"));
	assert.ok(row > 0);
	f.click(115, row + 1);
	assert.match(await f.frame(), /Esc Back/);
	const { host, runtime } = f.controller;
	const port = host.portsForGeneration(runtime.session.generation).approvalPort;
	const pending = port.requestApproval({
		requestId: "preview",
		toolCallId: "test",
		toolName: "write",
		title: "Write a synthetic file",
	});
	const prompt = await f.frame();
	assert.match(prompt, /PhysGo Permissions/);
	assert.match(prompt, /Write a synthetic file/);
	assert.match(prompt, /Allow once/);
	assert.doesNotMatch(prompt, /Esc Back/);
	f.click(115, row + 1);
	assert.match(await f.frame(), /PhysGo Permissions/);
	f.key("\r");
	assert.equal((await pending).status, "denied");
	assert.doesNotMatch(await f.frame(), /PhysGo Permissions|Esc Back/);
	f.click(115, row + 1);
	assert.match(await f.frame(), /Esc Back/);
});

test("Discuss Context selects child categories, opens the selected one and keeps the draft", async (t) => {
	const f = await terminalFixture(t, 132, 42);
	await f.submit("/chat new");
	await f.submit("hello");
	f.emit({
		alias: "discuss-1",
		type: "status",
		status: "idle",
		summary: "child response",
		usage: {
			tokens: 2400,
			window: 64000,
			cachePercent: 10,
			categories: [
				{ id: "system-prompt", label: "System Prompt", tokens: 725 },
				{ id: "user-messages", label: "User Messages", tokens: 18 },
				{ id: "assistant-messages", label: "Assistant Messages", tokens: 24 },
			],
		},
	});
	f.key("pend");
	f.key("i");
	f.key("ng draft");
	f.key("\x1bc");
	const opened = await f.frame();
	assert.match(opened, /Context Usage/);
	assert.match(opened, /D Details/);
	f.key("d");
	const diagnostics = await f.frame();
	assert.match(diagnostics, /Context details/);
	assert.match(diagnostics, /Cache read 10\.0%/);
	f.key("\x1b");
	assert.match(await f.frame(), /Context Usage/);
	f.key("i");
	assert.doesNotMatch(await f.frame(), /i Worker snapshot|i Child session entries/);
	f.key("\x1b[B");
	f.key("\x1b[B");
	assert.match(await f.frame(), /→ ■ Assistant Messages/);
	f.key("\x1b[H");
	assert.match(await f.frame(), /→ ■ System Prompt/);
	f.key("\x1b[B");
	assert.match(await f.frame(), /→ ■ User Messages/);
	f.key("\r");
	assert.match(await f.frame(), /User Messages/);
	for (const label of ["Assistant Messages", "System Prompt", "User Messages"]) {
		const rows = (await f.frame()).split("\n");
		const row = rows.findIndex((line) => line.includes(`■ ${label}`));
		assert.ok(row > 0, label);
		f.click(115, row + 1);
		const frame = await f.frame();
		assert.ok(frame.split("\n")[2]?.trimStart().startsWith(label), label);
	}
	f.key("\x1b");
	assert.match(await f.frame(), /→ ■ User Messages/);
	f.key("\x1b");
	assert.match(await f.frame(), /pending draft/);
	assert.deepEqual(f.sent, []);
});

for (const [width, height] of [
	[132, 32],
	[74, 23],
]) {
	test(`Native Discuss keeps long discussion body above summary at ${width} columns`, async (t) => {
		const f = await terminalFixture(t, width, height);
		const opened = await f.submit("/chat new");
		assert.match(opened, /Chat #1/);
		await f.submit("hello");
		const discussionBody = [
			"START_BODY",
			...Array.from(
				{ length: 1540 },
				(_, index) =>
					`第 ${index + 1} 行 mixed Chinese 中文 and English content for long discussion body rendering.`,
			),
			"TAIL_BODY",
		].join("\n");
		f.emit({
			alias: "discuss-1",
			type: "status",
			status: "idle",
			terminal: "completed",
			summary: "BRIEF_ONLY",
			discussionText: discussionBody,
		});
		const latest = await f.frame();
		assert.match(latest, /TAIL_BODY/);
		assert.ok(!latest.includes("BRIEF_ONLY"));
		f.key("\x1b[1;5H");
		if (width < 93) {
			assert.match(await f.frame(), /hello/);
			f.key("\x1b[6~");
		}
		assert.match(await f.frame(), /START_BODY/);
	});
	test(`Native Discuss shows real response and reply editor at ${width} columns`, async (t) => {
		const f = await terminalFixture(t, width, height);
		const opened = await f.submit("/chat new");
		assert.match(opened, /Chat #1/);
		await f.submit("hello");
		assert.equal(f.requests[0]?.task, "hello", opened);
		f.emit({
			alias: "discuss-1",
			type: "status",
			status: "idle",
			summary: `FIRST-LINE\n${"甲乙丙 ".repeat(1200)}\nLAST-LINE`,
			usage: { tokens: 1200, window: 64000, cachePercent: 10 },
		});
		const latest = await f.frame();
		assert.ok(!latest.includes("…[truncated]"));
		assert.match(latest, /LAST-LINE/);
		f.key("\x1b[1;5H");
		if (width < 93) {
			assert.match(await f.frame(), /hello/);
			f.key("\x1b[6~");
		}
		assert.match(await f.frame(), /FIRST-LINE/);
		f.key("\x1b[1;5F");
		f.key("follow up");
		assert.match(await f.frame(), /follow up/);
		f.key("\r");
		await f.frame();
		assert.deepEqual(f.sent, ["follow up"]);
		f.key("pending draft");
		f.key("\r");
		const queued = await f.frame();
		assert.match(queued, /Follow-up: pending draft/);
		assert.doesNotMatch(queued, /╰─ Follow-up/);
		assert.match(queued, /Follow-up: pending draft[\s\S]*↳ [^\n]*edit/i);
		if (width >= 93) assert.match(queued, /pending draft[\s\S]*╭─ Chat #1/);
		f.key(appKeyLabel("app.message.dequeue", "alt+up") === "alt+q" ? "\x1bq" : "\x1b[1;3A");
		assert.match(await f.frame(), /pending draft/);
		assert.deepEqual(f.sent, ["follow up"]);
		f.emit({
			alias: "discuss-1",
			type: "status",
			status: "idle",
			summary: "completed",
			usage: { tokens: 2400, window: 64000, cachePercent: 10 },
		});
		f.key("\x1bc");
		assert.match(await f.frame(), /Context · Est\. 2\.4k/);
		f.key("\r");
		assert.match(await f.frame(), /Chat #1 · Context/);
		f.key("\x1b");
		await f.frame();
		f.key("\x1b");
		assert.match(await f.frame(), /pending draft/);
		f.key("\x1b");
		await f.frame();
		const next = await f.submit("/chat new");
		assert.match(next, /Chat #2/);
		assert.doesNotMatch(next, /pending draft/);
		f.key("\x1b");
		await f.frame();
		f.key("k");
		f.key("\r");
		assert.match(await f.frame(), /pending draft/);
	});
}

test("Child previews use the visible exchange, keep the sidebar and return to a draft", async (t) => {
	const f = await terminalFixture(t, 132, 42);
	await f.submit("/chat new");
	await f.submit("可见问题 123");
	f.emit({
		alias: "discuss-1",
		type: "status",
		status: "idle",
		summary: "可见回复 456",
		usage: {
			tokens: 1100,
			window: 64000,
			cachePercent: 10,
			categories: [
				{ id: "system-prompt", label: "System Prompt", tokens: 300 },
				{ id: "custom-tools", label: "Custom Tools", tokens: 70 },
				{ id: "user-messages", label: "User Messages", tokens: 44 },
				{ id: "assistant-messages", label: "Assistant Messages", tokens: 55 },
			],
		},
	});
	f.key("unsubmitted draft");
	f.key("\x1bc");
	await f.frame();
	f.key("\x1b[B");
	assert.match(await f.frame(), /→ ■ User Messages/);
	f.key("\r");
	const question = await f.frame();
	assert.match(question, /\[user\][\s\S]*可见问题 123/);
	assert.match(question, /Chat #1/);
	assert.doesNotMatch(question, /可见回复 456|unsubmitted draft/);
	f.key("\x1b");
	await f.frame();
	f.key("\x1b[B");
	assert.match(await f.frame(), /→ ■ Assistant Messages/);
	f.key("\r");
	const answer = await f.frame();
	assert.match(answer, /\[assistant\][\s\S]*可见回复 456/);
	assert.doesNotMatch(answer, /可见问题 123|unsubmitted draft/);
	f.key("\x1b");
	await f.frame();
	f.key("\x1b");
	assert.match(await f.frame(), /unsubmitted draft/);
});

test("Native agent details expose child Context, independent of the parent", async (t) => {
	const f = await terminalFixture(t, 132, 32);
	const log = await f.submit("/subagent start reviewer inspect");
	assert.equal(f.requests[0]?.alias, "reviewer-1", log);
	f.emit({
		type: "status",
		alias: "reviewer-1",
		status: "idle",
		summary: "child done",
		usage: {
			tokens: 1200,
			window: 64000,
			cachePercent: 10,
			categories: [{ id: "system-prompt", label: "System Prompt", tokens: 725 }],
		},
	});
	await f.submit("/sidebar subagents");
	f.key("\r");
	const frame = await f.frame();
	assert.match(frame, /child done/);
	assert.match(frame, /● Context/);
	assert.match(frame, /Context Usage/);
	assert.doesNotMatch(frame, /Context · 1200\/64000/);
	f.key("\t");
	f.key("\r");
	const details = await f.frame();
	assert.match(details, /reviewer-1 · Context/);
	assert.match(details, /System Prompt/);
	f.key("\x1b");
	assert.match(await f.frame(), /● Context/);
});

test("Typing and scrolling reuse existing history layout", () => {
	const layout = createActivityLayout();
	const history = Array.from({ length: 100 }, (_, n) => ({ text: n + " 数学推导 ".repeat(160) }));
	const initial = layout(history, 36);
	assert.ok(initial.length > 2000);
	const started = performance.now();
	for (let n = 0; n < 100; n++) assert.equal(layout(history, 36), initial);
	const elapsed = performance.now() - started;
	assert.notEqual(layout(history, 68), initial);
	assert.ok(elapsed < 300, `cached layouts took ${elapsed} ms`);
});

for (const [width, height] of [
	[132, 32],
	[74, 23],
]) {
	test(`Discuss keeps drafts pinned and returns keyboard focus on main click at ${width} columns`, async (t) => {
		const f = await terminalFixture(t, width, height);
		const locate = (s: string, mark: string) => s.split("\n").findIndex((l) => l.includes(mark));
		const start = await f.submit("/chat new");
		const editorMark = `╭─ Chat #1 ${"─".repeat(width === 132 ? 29 : width - 12)}╮`;
		const editor = locate(start, editorMark);
		assert.ok(editor >= 0, start);
		await f.submit("start");
		f.emit({
			alias: "discuss-1",
			type: "status",
			status: "idle",
			summary: "line one\nline two\nline three\nline four",
		});
		const filled = await f.frame();
		assert.equal(locate(filled, editorMark), editor, filled);
		f.key("child-draft");
		const before = await f.frame();
		const draftRow = locate(before, "child-draft");
		const click = (x: number, y: number) => {
			f.key(`\x1b[<0;${x};${y}M`);
			f.key(`\x1b[<0;${x};${y}m`);
		};
		click(6, 2);
		f.key("main-only");
		const main = await f.frame();
		assert.equal(locate(main, "child-draft"), draftRow, main);
		assert.notEqual(locate(main, "main-only"), draftRow, main);
		assert.match(main, /main-only/);
		click(width - 8, draftRow + 1);
		await f.frame();
		f.key("-resumed");
		const again = await f.frame();
		assert.match(again, /child-draft-resumed/);
		f.key("\x1b");
		await f.frame();
		f.key("\x1b");
		f.key("-back");
		assert.match(await f.frame(), /main-only-back/);
		assert.deepEqual(f.sent, []);
	});
}
test("Discuss divider drags independently, scrolls long history and keeps the draft through layout changes", async (t) => {
	const f = await terminalFixture(t, 132, 32);
	await f.submit("/chat new");
	await f.submit("start");
	f.emit({
		alias: "discuss-1",
		type: "status",
		status: "idle",
		summary: `OLDEST\n${"长历史 xyz ".repeat(1700)}\nNEWEST`,
	});
	f.key("sticky-input");
	const before = await f.frame();
	const divider = (s: string) => s.split("\n").findIndex((l) => l.includes("● Chat"));
	const y = divider(before) + 1;
	assert.ok(y > 0, before);
	f.key(`\x1b[<0;115;${y}M`);
	f.key(`\x1b[<32;115;${y + 3}M`);
	f.key(`\x1b[<0;115;${y + 3}m`);
	const after = await f.frame();
	assert.equal(divider(after), y + 2, after);
	assert.ok((f.sidebar().discussSplitRatio ?? 0) > 0.3);
	const bar = after.split("\n").findIndex((l) => l.endsWith("┃")) + 1;
	assert.ok(bar > 0, after);
	f.key(`\x1b[<0;132;${bar}M`);
	f.key(`\x1b[<32;132;${y + 4}M`);
	f.key(`\x1b[<0;132;${y + 4}m`);
	assert.match(await f.frame(), /OLDEST/);
	f.key("\x1b[1;5F");
	await f.frame();
	f.key(`\x1b[<64;115;${y + 5}M`);
	assert.match(await f.frame(), /↓ Latest/);
	f.key("\x1b[1;5F");
	assert.match(await f.frame(), /NEWEST/);
	for (const [columns, rows] of [
		[93, 22],
		[92, 23],
		[78, 16],
		[115, 34],
		[39, 17],
		[132, 32],
	]) {
		f.terminal.resize(columns, rows);
		const screen = await f.frame();
		assert.match(screen, /sticky-input/, screen);
	}
	f.key("-end");
	assert.match(await f.frame(), /sticky-input-end/);
	f.key("\x1b");
	await f.frame();
	f.key("\x1b[C");
	await f.frame();
	f.key("\x1b[D");
	await f.frame();
	f.key("\r");
	assert.match(await f.frame(), /sticky-input-end/);
});

for (const [width, height] of [
	[174, 32],
	[74, 23],
]) {
	test(`Clicking the Discuss tab recovers the selected thread at ${width} columns`, async (t) => {
		const f = await terminalFixture(t, width, height);
		const click = (s: string, tab: string) => {
			const lines = s.split("\n");
			const row = lines.findIndex((l) => l.includes("Chat") && l.includes("Plan"));
			assert.ok(row >= 0, s);
			const x = lines[row]!.indexOf(tab) + 2;
			assert.ok(x >= 2, s);
			f.key(`\x1b[<0;${x};${row + 1}M`);
			f.key(`\x1b[<0;${x};${row + 1}m`);
		};
		await f.submit("/chat new");
		f.key("tab-draft");
		const initial = await f.frame();
		click(initial, "Plan");
		const plan = await f.frame();
		assert.doesNotMatch(plan, /tab-draft/);
		click(plan, "Chat");
		await f.frame();
		f.key("-restored");
		const next = await f.frame();
		assert.match(next, /tab-draft-restored/, next);
		if (width < 93) {
			const divider = (s: string) => s.split("\n").findIndex((l) => l.includes("● Chat")) + 1;
			const y = divider(next);
			assert.ok(y > 0, next);
			f.key(`\x1b[<0;40;${y}M`);
			f.key(`\x1b[<32;40;${y + 1}M`);
			f.key(`\x1b[<0;40;${y + 1}m`);
			const changed = await f.frame();
			assert.equal(divider(changed), y + 1, changed);
			assert.match(changed, /tab-draft-restored/);
		}
	});
}

test("Discuss matches the 132x42 side chat and 78x24 compact conversation", async (t) => {
	const f = await terminalFixture(t, 132, 42);
	const start = await f.submit("/chat new clean");
	assert.match(start, /Created Chat #1 \(clean\)/);
	assert.match(start, /【Chat #1】 Ready · clean/);
	assert.match(start, /No messages yet\. Type below to start\./);
	assert.match(start, /Ready · clean/);
	assert.match(start, /Alt\+X Interrupt · Alt\+S Quote/);
	assert.match(start, /Alt\+C Context · Esc List/);
	assert.match(start, /← → Switch +cache \? \| ctx \?/);
	assert.doesNotMatch(start, /Reply to discuss|discuss send </);
	const y = (screen: string, part: string) => screen.split("\n").findIndex((line) => line.includes(part));
	assert.equal(y(start, "● Chat"), 4, start);
	let painted = "";
	const write = f.terminal.write.bind(f.terminal);
	f.terminal.write = (data) => {
		painted += data;
		write(data);
	};
	await f.submit("请解释误差比。");
	const working = await f.frame();
	assert.match(working, /Working/);
	assert.ok(
		Loader.defaultFrames.some((glyph) => working.includes(`${glyph} Working`)),
		working,
	);
	f.terminal.write = write;
	assert.match(painted, /\x1b\[48;(?:2;51;51;51|5;\d+)m[^\n]*请解释误差比/);
	f.emit({
		alias: "discuss-1",
		type: "status",
		status: "idle",
		summary: "讨论记录 · 如果误差比接近 4，则二阶收敛与观测相符。还要检查边界条件。",
		usage: { tokens: 640, window: 64000, cachePercent: 32 },
	});
	f.key("还要检查哪些条件？");
	const screen = await f.frame();
	assert.doesNotMatch(screen, /You · |discuss-1 · 讨论记录|Sent to discuss/);
	assert.equal(y(screen, "请解释误差比。"), 6, screen);
	assert.equal(y(screen, "讨论记录"), 9, screen);
	assert.equal(y(screen, "还要检查哪些条件？"), 37, screen);
	assert.match(screen, /╭─ Chat #1 ─{29}╮[\s\S]*│ 还要检查哪些条件？ +│[\s\S]*╰─{39}╯/);
	assert.match(screen, /cache 32% \| ctx 1%/);
	f.terminal.resize(78, 24);
	const compact = await f.frame();
	assert.match(compact, /【Chat #1】 Ready · clean/);
	assert.match(compact, /讨论记录/);
	assert.match(compact, /│ 还要检查哪些条件？/);
	assert.match(compact, /cache 32% \| ctx 1%/);
});

test("Interrupt and failure notices remain visible when successful sends stay quiet", async (t) => {
	const f = await terminalFixture(t, 132, 42);
	await f.submit("/chat new clean");
	const pending = await f.submit("first message");
	assert.doesNotMatch(pending, /Sent to discuss/);
	f.key("\x1bx");
	assert.match(await f.frame(), /Interrupt requested/);
	assert.deepEqual(f.sent, [""]);
	f.emit({ type: "status", alias: "discuss-1", status: "idle", summary: "interrupted" });
	assert.match(await f.frame(), /interrupted/);
	await f.submit("retry");
	f.emit({ type: "status", alias: "discuss-1", status: "failed", summary: "fixture failure" });
	const failed = await f.frame();
	assert.match(failed, /failed/);
	assert.match(failed, /fixture failure/);
});

for (const width of [132, 78]) {
	test(`One click on an unfocused agent card opens its detail and routes the next key at ${width} columns`, async (t) => {
		const f = await terminalFixture(t, width, 42);
		await f.submit("/subagent start reviewer inspect");
		f.emit({ type: "status", alias: "reviewer-1", status: "idle", summary: "click-worker" });
		await f.submit("/sidebar subagents");
		const { click } = f;
		click(6, 2);
		await f.frame();
		f.key("click-guard");
		const screen = await f.frame();
		assert.match(screen, /click-guard/);
		const y = screen.split("\n").findIndex((line) => line.includes("【reviewer-1】")) + 1;
		assert.ok(y > 0, screen);
		click(width - 14, y);
		const opened = await f.frame();
		assert.match(opened, /click-worker/, opened);
		f.key("m");
		f.key("click-draft");
		const editing = await f.frame();
		assert.match(editing, /Reply to reviewer-1[\s\S]*click-draft/, editing);
		f.key("\x1b");
		await f.frame();
		f.key("\x1b");
		assert.match(await f.frame(), /click-guard/);
		assert.deepEqual(f.sent, []);
	});
	test(`One click focuses an inactive Discuss card, opens its tool group and jumps to latest at ${width} columns`, async (t) => {
		const f = await terminalFixture(t, width, 42);
		await f.submit("/chat new");
		await f.submit("click-question");
		f.emit({
			type: "tool",
			alias: "discuss-1",
			tool: { id: 1, name: "ls", state: "ok", workingDirectory: true, listingEntries: 0 },
		});
		f.emit({ type: "status", alias: "discuss-1", status: "idle", summary: "click-reply" });
		const { click } = f;
		const locate = (s: string, label: string) => {
			const row = s.split("\n").findIndex((l) => l.includes(label));
			assert.ok(row >= 0, s);
			return row + 1;
		};
		f.key("\x1b");
		await f.frame();
		click(6, 2);
		await f.frame();
		f.key("click-guard");
		const inactive = await f.frame();
		assert.match(inactive, /click-guard/);
		click(width - 14, locate(inactive, "【Chat #1】"));
		const opened = await f.frame();
		assert.match(opened, /click-reply/, opened);
		f.key("click-draft");
		const draft = await f.frame();
		assert.match(draft, /click-draft/);
		assert.doesNotMatch(draft, /click-guardclick-draft/);
		if (width < 93) {
			// The default compact pane shows only one reply line; enlarge it so the target is visible.
			const top = locate(draft, "Chat │ Plan │ Subagents") - 1;
			f.key(`\x1b[<0;38;${top}M`);
			f.key(`\x1b[<32;38;${top - 13}M`);
			f.key(`\x1b[<0;38;${top - 13}m`);
			await f.frame();
		}
		click(6, 2);
		const folded = await f.frame();
		assert.doesNotMatch(folded, /● LS/);
		click(width - 14, locate(folded, "Process · tools 1"));
		const expanded = await f.frame();
		assert.match(expanded, /● LS\(\.\)/, expanded);
		f.key("\r");
		await f.frame();
		assert.deepEqual(f.sent, ["click-draft"]);
		f.emit({
			type: "status",
			alias: "discuss-1",
			status: "idle",
			summary: `older\n${"line\n".repeat(55)}newest-reply`,
		});
		await f.frame();
		f.key("\x1b[1;5H");
		await f.frame();
		click(6, 2);
		const scrolled = await f.frame();
		const y = locate(scrolled, "↓ Latest");
		click(width === 132 ? 111 : 39, y);
		const tail = await f.frame();
		assert.match(tail, /newest-reply/, tail);
		f.key("click-opened");
		const final = await f.frame();
		assert.match(final, /click-opened/);
		assert.doesNotMatch(final, /click-guardclick-opened/);
	});
}

test("Esc after Chat and agent body clicks restores main input and keeps the Chat draft", async (t) => {
	const f = await terminalFixture(t, 132, 42);
	await f.submit("/subagent start reviewer inspect");
	f.emit({ type: "status", alias: "reviewer-1", status: "idle", summary: "agent-body" });
	await f.submit("/chat new clean");
	await f.submit("question");
	f.emit({ type: "status", alias: "discuss-1", status: "idle", summary: "chat-body" });
	f.key("chat-draft");
	const clickRow = async (label: string, x: number) => {
		const rows = (await f.frame()).split("\n");
		const y = rows.findIndex((row) => row.includes(label)) + 1;
		assert.ok(y > 0, label);
		f.click(x, y);
	};
	await clickRow("chat-body", 97);
	const clickTab = async (title: string) => {
		const header = (await f.frame()).split("\n").find((row) => /Chat *│ *Plan *│ *Subagents/.test(row));
		assert.ok(header, await f.frame());
		await clickRow(header, header.indexOf(title) + 2);
	};
	await clickTab("Subagents");
	await clickRow("【reviewer-1】", 111);
	await clickRow("agent-body", 6);
	await f.frame();
	f.key("\x1b");
	f.key("main-draft");
	assert.match(await f.frame(), /main-draft/);
	f.key("\x02");
	const closed = await f.frame();
	assert.doesNotMatch(closed, /Chat *│ *Plan *│ *Subagents/);
	assert.match(closed, /main-draft/);
	f.key("\x02");
	await clickTab("Chat");
	const returned = await f.frame();
	assert.match(returned, /chat-draft/);
	assert.match(returned, /main-draft/);
	assert.deepEqual(f.sent, []);
});

test("Context replaces agent detail, Esc restores editor, and reopening keeps agent navigation", async (t) => {
	const f = await terminalFixture(t, 174, 38);
	await f.submit("/subagent start reviewer inspect");
	f.emit({
		type: "status",
		status: "idle",
		alias: "reviewer-1",
		summary: Array.from({ length: 80 }, (_, i) => `PINNED_ROW_${i}`).join("\n"),
	});
	await f.submit("/sidebar subagents");
	f.key("\r");
	const first = await f.frame();
	const tab = first.split("\n")[0]!.indexOf("Context");
	assert.ok(tab > 0, first);
	f.click(tab + 2, 1);
	const stats = await f.frame();
	assert.match(stats, /Context Usage/);
	assert.doesNotMatch(stats, /PINNED_ROW_0/);
	const category = stats.split("\n").findIndex((line) => line.includes("■ System Prompt"));
	assert.ok(category > 0, stats);
	f.click(145, category + 1);
	assert.match(await f.frame(), /Esc Back/);
	f.key("\x1b");
	f.key("main-draft");
	const back = await f.frame();
	assert.match(back, /main-draft/);
	assert.doesNotMatch(back, /PINNED_ROW_0|Esc Back/);
	f.key("\x15");
	await f.submit("/sidebar subagents");
	f.key("\r");
	await f.frame();
	f.key("\x1b[F");
	assert.match(await f.frame(), /PINNED_ROW_0/);
	f.key("\x1b[1;5F");
	const bottom = await f.frame();
	assert.match(bottom, /PINNED_ROW_79/);
	f.key("m");
	f.key("pend");
	f.key("i");
	f.key("ng-draft");
	assert.match(await f.frame(), /pending-draft/);
	f.click(174, 10);
	await f.frame();
	f.key("i");
	const side = await f.frame();
	assert.doesNotMatch(side, /Local estimate/);
	assert.match(side, /pending-draft/);
	assert.doesNotMatch(side, /pending-drafti/);
	f.click(4, 7);
	await f.frame();
	f.key("-back");
	assert.match(await f.frame(), /pending-draft-back/);
	assert.deepEqual(f.sent, []);
});

for (const [name, bindings, key, label] of [
	["default", undefined, "\x0f", "ctrl+o"],
	["rebound", { "app.tools.expand": "f6" }, "\x1b[17~", "f6"],
	["disabled", { "app.tools.expand": [] }, "", ""],
] as const) {
	test(`Discuss tool expansion honors ${name} Pi action and label in conversation and Context`, async (t) => {
		const f = await terminalFixture(t, 132, 42, bindings);
		assert.equal(appKeyLabel("app.tools.expand", "ctrl+o"), label);
		await f.submit("/chat new");
		await f.submit("probe");
		f.emit({
			type: "tool",
			alias: "discuss-1",
			tool: { id: 1, name: "ls", state: "ok", workingDirectory: true, listingEntries: 0 },
		});
		f.emit({
			type: "status",
			alias: "discuss-1",
			status: "idle",
			summary: "fold test",
			usage: { tokens: 100, window: 64000, cachePercent: 0 },
		});
		f.key("draft-guard");
		assert.match(await f.frame(), /Process · tools 1/);
		if (key !== "\x0f") {
			f.key("\x0f");
			assert.doesNotMatch(await f.frame(), /LS\(\.\)/);
		}
		if (key) {
			f.key(key);
			assert.match(await f.frame(), /LS\(\.\)/);
		}
		f.key("\x1bc");
		assert.match(await f.frame(), /Context · Est\. 100/);
		f.key(key || "\x0f");
		await f.frame();
		f.key("\x1b");
		const result = await f.frame();
		assert.doesNotMatch(result, /LS\(\.\)/);
		assert.match(result, /draft-guard/);
		assert.deepEqual(f.sent, []);
	});
}

test("Process and injected text have one separator and thinking has no empty action", () => {
	const transcript = createActivityTranscript({} as never);
	for (const open of [false, true]) {
		const rows = transcript.rows(
			[
				{ text: "", toolId: 10, thinkingCard: { count: 2, state: "ok", process: { id: 11, open } } },
				{ text: "Injected note" },
			],
			{ alias: "discuss-1", status: "idle" },
			40,
			true,
		);
		assert.deepEqual(
			rows.map((r) => r.line),
			["", "● Process · thinking 2", "", "Injected note"],
		);
		assert.deepEqual(
			rows.flatMap((r) => (r.toolId === undefined ? [] : [r.toolId])),
			[],
		);
	}
});

test("Chat previews a live read, folds the whole completed process and reopens it at the first page", async (t) => {
	const f = await terminalFixture(t, 132, 42);
	await f.submit("/chat new clean");
	await f.submit("核对校准记录");
	const alias = "discuss-1";
	const displayOutput = `Calibration\n温度 27.3 °C\n基准值 17.4 mV\nFIRST_TRIAL\n${"row\n".repeat(74)}LAST_TRIAL`;
	f.emit({
		type: "tool",
		alias,
		tool: { id: 1, name: "read", state: "ok", lines: 79, characters: 9493, displayOutput },
	});
	const live = await f.frame();
	assert.match(live, /温度 27.3 °C[\s\S]*基准值 17.4 mV/);
	assert.doesNotMatch(live, /FIRST_TRIAL|LAST_TRIAL/);
	f.emit({ type: "assistant_progress", alias, text: "## 恢复摘要\n\n选择标定范围", questionContext: true });
	assert.match(await f.frame(), /恢复摘要[\s\S]*选择标定范围/);
	f.emit({ type: "status", alias, status: "idle", terminal: "completed", summary: "Calibration complete" });
	const folded = async () => {
		const frame = await f.frame();
		assert.match(frame, /Process · tools 1 ▸[\s\S]*恢复摘要[\s\S]*选择标定范围[\s\S]*Calibration complete/);
		assert.equal(frame.match(/恢复摘要/g)?.length, 1);
		assert.doesNotMatch(frame, /● Read|温度 27.3|基准值|FIRST_TRIAL|LAST_TRIAL/);
		return frame;
	};
	await folded();
	f.key("\x0f");
	assert.match(await f.frame(), /FIRST_TRIAL[\s\S]*↓ Latest/);
	f.key("\x0f");
	const collapsed = await folded();
	const group = collapsed.split("\n").findIndex((line) => line.includes("Process · tools 1"));
	f.click(110, group + 1);
	const preview = await f.frame();
	assert.match(preview, /Process · tools 1 ▾[\s\S]*温度 27.3 °C[\s\S]*基准值 17.4 mV[\s\S]*Calibration complete/);
	assert.doesNotMatch(preview, /FIRST_TRIAL|LAST_TRIAL/);
	const row = preview.split("\n").findIndex((line) => line.includes("基准值"));
	assert.ok(row >= 0);
	f.click(110, row + 1);
	assert.match(await f.frame(), /Read ▾[\s\S]*FIRST_TRIAL[\s\S]*↓ Latest/);
	f.key("\x1b[1;5F");
	assert.match(await f.frame(), /LAST_TRIAL[\s\S]*Calibration complete/);
});

test("Chat renders local Markdown plots in the side pane and opens the original without exposing other files", async (t) => {
	const original = process.env.PHYS_GO_GRAPHICS;
	process.env.PHYS_GO_GRAPHICS = "sixel";
	t.after(() => {
		if (original === undefined) delete process.env.PHYS_GO_GRAPHICS;
		else process.env.PHYS_GO_GRAPHICS = original;
	});
	const f = await terminalFixture(t, 132, 42);
	const png = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAACAAAAAUCAIAAABj86gYAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAK0lEQVQ4jWNgaGCgLWIYtYBhNIgYRlNRw2hGYxgtKhpGS1OG0QqnAV8YAADOmEAQAEooJQAAAABJRU5ErkJggg==",
		"base64",
	);
	mkdirSync(join(f.cwd, ".tmp"));
	const plot = join(f.cwd, ".tmp/calibration.png");
	writeFileSync(plot, png);
	const outside = join(f.cwd, "../private.png");
	writeFileSync(outside, png);
	symlinkSync(outside, join(f.cwd, "alias.png"));
	const graphics: string[] = [];
	const write = f.terminal.write.bind(f.terminal);
	f.terminal.write = (data) => {
		if (data.includes("\x1bP0;")) graphics.push(data);
		write(data);
	};
	await f.submit("/chat new clean");
	await f.submit("检查图像");
	f.emit({
		type: "status",
		alias: "discuss-1",
		status: "idle",
		terminal: "completed",
		summary: [
			"![outside](../private.png)",
			"![linked](alias.png)",
			"![remote](https://example.invalid/test.png)",
			"![chat image test](.tmp/calibration.png)",
			"PLOT_END",
		].join("\n\n"),
	});
	const waitFor = async (check: (frame: string) => boolean) => {
		let frame = await f.frame();
		const deadline = Date.now() + 4000;
		while (!check(frame) && Date.now() < deadline) frame = await f.frame();
		assert.ok(check(frame), frame);
		return frame;
	};
	const shown = await waitFor(
		(frame) => graphics.length > 0 && frame.includes("PLOT_END") && !frame.includes("chat image test"),
	);
	assert.match(shown, /outside[\s\S]*linked[\s\S]*remote/);
	const position = graphics.join("").match(/\x1b\[(\d+);(\d+)H\x1bP0;/);
	assert.ok(position);
	assert.ok(Number(position[2]) > 80);
	f.click(Number(position[2]), Number(position[1]));
	await waitFor((frame) => frame.includes("Esc Close"));
	f.key("\x1b");
	await waitFor((frame) => frame.includes("PLOT_END") && !frame.includes("Esc Close"));
});
