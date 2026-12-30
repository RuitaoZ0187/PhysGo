import assert from "node:assert/strict";
import test from "node:test";
import { TuiAltScreen } from "../../tui/src/tui-alt-screen.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { createAgentSection } from "../src/interactive/agent-panel.ts";

test("agent detail dock resizes, scrolls and opens clicked categories", () => {
	const opened: Array<string | undefined> = [];
	const agent = {
		alias: "worker",
		role: "worker",
		status: "idle",
		taskMode: "task",
		contextMode: "clean",
		route: { provider: "test", model: "fixture", thinking: "off" },
	};
	const usage = {
		tokens: 200,
		window: 1000,
		categories: Array.from({ length: 12 }, (_, i) => ({ id: `cat-${i}`, label: `Category ${i}`, tokens: i + 1 })),
	};
	const panel = {
		overview: () => ({ agents: [agent], running: 0, limit: 1 }),
		usage: () => usage,
		details: () => [],
		toggleTools() {},
	};
	const tui = { terminal: { rows: 24 }, requestRender() {} };
	const theme = { fg: (_: string, s: string) => s, bold: (s: string) => s };
	const view = createAgentSection(
		tui as never,
		theme as never,
		() => panel as never,
		() => true,
		undefined,
		(_alias, id) => opened.push(id),
	);
	view.section.handleInput!("\r", { height: 24 } as never);
	let frame = view.detail.render(80);
	assert.match(frame[3], /│$/);
	const divider = frame.findIndex((line) => line.includes("● Context"));
	assert.ok(divider > 0);
	assert.equal(frame.filter((line) => line.includes("Context Usage")).length, 1);
	assert.doesNotMatch(frame.join("\n"), /Context · 200\/1000|↗/);
	const press = view.detail.handleMouse({
		type: "press",
		button: "left",
		y: divider,
		screenY: divider,
		x: 5,
		screenX: 5,
	} as never);
	assert.equal(press?.capture, true);
	view.detail.handleMouse({
		type: "drag",
		button: "left",
		y: divider - 4,
		screenY: divider - 4,
		x: 5,
		screenX: 5,
	} as never);
	view.detail.handleMouse({
		type: "release",
		button: "left",
		y: divider - 4,
		screenY: divider - 4,
		x: 5,
		screenX: 5,
	} as never);
	frame = view.detail.render(80);
	assert.equal(
		frame.findIndex((line) => line.includes("● Context")),
		divider - 4,
	);
	view.section.handleInput!("\t", { height: 24 } as never);
	view.section.handleInput!("\u001b[B", { height: 24 } as never);
	frame = view.detail.render(80);
	const categoryRow = frame.findIndex((line) => line.includes("Category 1"));
	assert.ok(categoryRow > 0);
	view.detail.handleMouse({
		type: "click",
		button: "left",
		y: categoryRow,
		screenY: categoryRow,
		x: 5,
		screenX: 5,
	} as never);
	assert.deepEqual(opened, ["cat-1"]);
	view.detail.handleMouse({
		type: "wheel",
		wheelDelta: 4,
		y: categoryRow,
		screenY: categoryRow,
		x: 5,
		screenX: 5,
	} as never);
	frame = view.detail.render(80);
	assert.ok(!frame[categoryRow]?.includes("Category 1"));
});

test("Measured child detail has a compact header and opens the first category directly", () => {
	const opened: string[] = [];
	const agent = {
		alias: "worker-1",
		label: "网格复核",
		status: "idle",
		role: "worker",
		taskMode: "evidence",
		contextMode: "clean",
		verdict: "needs_revision",
		route: { provider: "p", model: "m", thinking: "off" },
	};
	const stats = {
		tokens: 12,
		window: 64000,
		childSource: "entries",
		contextTokens: 123,
		categories: [
			{ id: "system-prompt", label: "System Prompt", tokens: 9 },
			{ id: "user-messages", label: "User messages", tokens: 1 },
		],
	};
	const panel = {
		overview: () => ({ agents: [agent] }),
		usage: () => stats,
		details: () => [],
		contextDockHeight: () => 10,
		toggleUsage: () => assert.fail("No source toggle key"),
		toggleTools() {},
	};
	const tui = { terminal: { rows: 42 }, requestRender() {} };
	const theme = {
		fg: (key: string, s: string) => (key === "success" && s === "●" ? `\x1b[38;2;74;222;128m${s}\x1b[39m` : s),
		bold: (s: string) => s,
	};
	const view = createAgentSection(
		tui as never,
		theme as never,
		() => panel as never,
		() => true,
		undefined,
		(_alias, id) => opened.push(id ?? "dashboard"),
	);
	const key = (data: string) => view.section.handleInput!(data, { height: 42 } as never);
	key("\r");
	const frame = view.detail.render(90);
	assert.match(frame[0], /worker-1 · 网格复核 {2}● idle/);
	assert.match(frame[2], /verdict=needs_revision/);
	assert.match(frame[31], /─.*● Context/);
	assert.match(frame[32], /Context Usage/);
	assert.ok(
		frame[3].startsWith("\x1b[38;2;74;222;128m●\x1b[39m Agent context · worker · clean · ~123 tokens"),
		frame[3],
	);
	assert.equal(key("i"), false);
	key("\r");
	key("\u001b[B");
	key("\r");
	assert.deepEqual(opened, ["system-prompt", "user-messages"]);
	key("\u001b");
	key("\r");
	view.detail.render(90);
	for (const data of ["\x0f", "\x1b[1;5F", "\x0f", "\x1b[1;5H", "\x1bc", "i", "\x1b[B", "\r"]) {
		key(data);
		view.detail.render(90);
	}
	assert.equal(opened.length, 3);
	assert.equal(opened.at(-1), "user-messages");
	key("\u001b");
	assert.equal(view.visible(), false);
});

test("Both child panes drag independently, clicks on the overview or splitter never open extra views", async () => {
	const opened: string[] = [];
	const agent = {
		alias: "worker-1",
		status: "idle",
		role: "worker",
		taskMode: "evidence",
		contextMode: "clean",
		route: { provider: "p", model: "m", thinking: "off" },
	};
	const stats = {
		tokens: 12,
		window: 64000,
		childSource: "entries",
		categories: Array.from({ length: 16 }, (_, i) => ({ id: `item${i}`, label: `Item ${i}`, tokens: 1 })),
	};
	const history = Array.from({ length: 72 }, (_, i) => ({ text: `History ${i}` }));
	const panel = { overview: () => ({ agents: [agent] }), usage: () => stats, details: () => history };
	const tui = { terminal: { rows: 42 }, requestRender() {} };
	const theme = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s, bold: (s: string) => s };
	const view = createAgentSection(
		tui as never,
		theme as never,
		() => panel as never,
		() => true,
		undefined,
		(_alias, id) => opened.push(id ?? "dashboard"),
	);
	view.section.render({ width: 40, height: 42 } as never);
	view.section.handleClick!({ row: 4 } as never, { width: 40, height: 42 } as never);
	await Promise.resolve();
	const mouse = (type: string, x: number, y: number) =>
		view.detail.handleMouse({ button: "left", type, x, y, screenX: x, screenY: y } as never);
	const frame = () => view.detail.render(72);
	const first = frame();
	assert.deepEqual(view.detail.getSelectionRegions(), [
		{ x: 0, y: 3, width: 71, height: 28 },
		{ x: 0, y: 32, width: 71, height: 10 },
	]);
	mouse("press", 12, 31);
	mouse("release", 12, 31);
	mouse("click", 12, 31);
	assert.deepEqual(opened, []);
	assert.match(first[32], /┃$/);
	assert.match(first[41], /│$/);
	assert.equal(mouse("press", 71, 32)?.capture, true);
	assert.match(frame()[32], /█$/);
	mouse("drag", 71, 41);
	mouse("release", 71, 41);
	const after = frame();
	assert.notEqual(after[32], first[32]);
	assert.equal(after[3], first[3]);
	assert.equal(mouse("press", 71, 30)?.capture, true);
	mouse("drag", 71, 3);
	mouse("release", 71, 3);
	assert.match(frame()[3], /History 0/);
	assert.match(frame()[30], /↓ Latest/);
	mouse("click", 32, 30);
	assert.match(frame()[30], /History 71/);
	assert.deepEqual(opened, []);
});

test("Keyboard follows a clicked detail pane or its rail, while a selection drag does not change focus", () => {
	const agent = {
		alias: "worker-1",
		status: "idle",
		role: "worker",
		taskMode: "evidence",
		contextMode: "clean",
		route: { provider: "p", model: "m", thinking: "off" },
	};
	const history = Array.from({ length: 80 }, (_, i) => ({ text: `Trace ${i}` }));
	const stats = {
		tokens: 120,
		window: 64000,
		childSource: "entries",
		categories: Array.from({ length: 18 }, (_, i) => ({ id: `item${i}`, label: `Item ${i}`, tokens: 1 })),
	};
	const panel = { overview: () => ({ agents: [agent] }), usage: () => stats, details: () => history };
	const tui = { terminal: { rows: 42 }, requestRender() {} };
	const theme = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s, bold: (s: string) => s };
	let focused = 0;
	const opened: string[] = [];
	const view = createAgentSection(
		tui as never,
		theme as never,
		() => panel as never,
		() => true,
		undefined,
		(_, id) => opened.push(id ?? "all"),
		undefined,
		() => focused++,
	);
	const key = (data: string) => view.section.handleInput!(data, { height: 42 } as never);
	const frame = () => view.detail.render(72);
	const mouse = (type: string, x: number, y: number) =>
		view.detail.handleMouse({ type, x, y, screenX: x, screenY: y, button: "left" } as never);
	key("\r");
	frame();
	mouse("press", 6, 5);
	mouse("drag", 8, 6);
	mouse("release", 8, 6);
	assert.equal(focused, 0);
	mouse("press", 71, 32);
	mouse("drag", 71, 41);
	mouse("release", 71, 41);
	assert.equal(focused, 1);
	const end = frame();
	key("\x1b[5~");
	assert.notEqual(frame()[32], end[32]);
	assert.match(frame()[3], /Trace 0/);
	mouse("click", 10, 5);
	key("\x1b[B");
	assert.match(frame()[3], /Trace 1/);
	mouse("press", 71, 3);
	mouse("drag", 71, 30);
	mouse("release", 71, 30);
	assert.equal(focused, 3);
	assert.match(frame()[30], /Trace 79/);
	key("\x1b[A");
	assert.match(frame()[29], /Trace 77/);
	mouse("click", 31, 30);
	assert.match(frame()[30], /Trace 79/);
	assert.deepEqual(opened, []);
});

test("Agent context uses published task metadata on click and expand, but never on drag", async (t) => {
	const agent = {
		alias: "worker-1",
		label: "mesh",
		role: "worker",
		taskMode: "evidence",
		contextMode: "clean",
		status: "idle",
		route: { provider: "p", model: "m", thinking: "off" },
		dispatchPayloadTokens: 47,
		systemPrompt: "SENSITIVE_METADATA",
	};
	const history = [
		{ text: "Task · mesh check", speaker: "user" },
		{ text: "Task · spoof", speaker: "assistant" },
	];
	let all = 0;
	const panel = {
		overview: () => ({ agents: [agent] }),
		usage: () => ({ tokens: 10, window: 124, contextTokens: 133, childSource: "entries" }),
		details: () => history,
		toggleTools() {
			all++;
		},
	};
	const theme = {
		fg: (_: string, text: string) => text,
		bg: (_: string, text: string) => text,
		bold: (s: string) => s,
	};
	const terminal = new VirtualTerminal(90, 42);
	let clipboard = "";
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		copySelection: async (text) => {
			clipboard = text;
			return true;
		},
	});
	t.after(() => tui.stop());
	const view = createAgentSection(
		tui as never,
		theme as never,
		() => panel as never,
		() => true,
	);
	const key = (s: string) => view.section.handleInput!(s, { height: 42 } as never);
	const mouse = (type: string, y = 3) =>
		view.detail.handleMouse({ type, x: 3, screenX: 3, y, screenY: y, button: "left" } as never);
	const frame = () => view.detail.render(90);
	key("\r");
	assert.match(frame()[3], /^● Agent context · worker · clean · ~133 tokens/);
	mouse("press");
	mouse("drag", 6);
	mouse("release", 6);
	assert.doesNotMatch(frame().join("\n"), /PhysGo subagent task/);
	mouse("click");
	const opened = frame();
	assert.match(opened[4], /^ {2}\[PhysGo subagent task\]/);
	assert.match(
		opened.join("\n"),
		/Role: worker[\s\S]*Context mode: clean[\s\S]*Task mode: evidence[\s\S]*Task-Chars: 10[\s\S]*47 tokens/,
	);
	assert.doesNotMatch(opened.join("\n"), /SENSITIVE_METADATA/);
	assert.equal(all, 0);
	mouse("click");
	assert.doesNotMatch(frame().join("\n"), /PhysGo subagent task/);
	key("\x0f");
	assert.match(frame()[4], /PhysGo subagent task/);
	key("\x0f");
	assert.doesNotMatch(frame().join("\n"), /PhysGo subagent task/);
	assert.equal(all, 2);
	tui.setLayoutRoot(view.detail);
	tui.start();
	await terminal.waitForRender();
	terminal.sendInput("\x1b[<0;3;4M");
	terminal.sendInput("\x1b[<0;3;4m");
	await terminal.waitForRender();
	assert.match((await terminal.flushAndGetViewport())[4], /PhysGo subagent task/);
	terminal.sendInput("\x1b[<0;1;4M");
	terminal.sendInput("\x1b[<32;90;38M");
	terminal.sendInput("\x1b[<0;90;38m");
	await terminal.waitForRender();
	assert.match(clipboard, /^● Agent context[\s\S]*Task-Chars: 10/);
	assert.doesNotMatch(clipboard, /Context Usage|SENSITIVE_METADATA|[│┃█]/);
	assert.match((await terminal.flushAndGetViewport())[4], /PhysGo subagent task/);
});
