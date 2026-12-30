import assert from "node:assert/strict";
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { TuiAltScreen } from "@earendil-works/pi-tui";
import type { SubagentHostEvent } from "@physgo/subagents";
import { loadSidebarConfig, resolveSplit } from "@physgo/ui";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { createNativeTuiController } from "../src/native-tui.ts";
import { openProductSession } from "../src/session-lifecycle.ts";
import { SessionUiStore } from "../src/session-ui-state.ts";
import { makeHarnessFixture, optionalFeatures } from "./fixtures/workflow-terminal.ts";

async function setup(t: TestContext) {
	const fx = makeHarnessFixture(t);
	const terminal = new VirtualTerminal(131, 42);
	const received: string[] = [];
	let emit: (event: SubagentHostEvent) => void = () => {};
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		hostOverrides: {
			...optionalFeatures,
			includeSubagents: true,
			subagentHost: {
				onEvent(listener) {
					emit = listener;
					return () => {};
				},
				async spawn(req) {
					received.push(req.task);
					return {
						alias: req.alias,
						async send(text) {
							received.push(text);
						},
						async stop() {},
					};
				},
			},
		},
	});
	t.after(() => controller.stop());
	await controller.start();
	const keys = (...keys: string[]) => {
		for (const key of keys) terminal.sendInput(key);
	};
	const frame = async () => {
		await controller.whenIdle();
		await new Promise((r) => setTimeout(r, 55));
		return (await terminal.flushAndGetViewport()).join("\n");
	};
	await frame();
	keys("/chat new clean", "\r");
	await frame();
	const panel = controller.runtimeHost.agentsPanel!;
	assert.equal(panel.activeAlias(), "discuss-1");
	return {
		panel,
		terminal,
		keys,
		frame,
		received,
		controller,
		fx,
		config: () => loadSidebarConfig(fx.hostOptions.agentDir),
		reply(summary = "Visible reply") {
			emit({
				type: "status",
				alias: "discuss-1",
				status: "idle",
				summary,
				usage: {
					tokens: 112,
					window: 4096,
					cachePercent: 0,
					categories: [{ id: "user-messages", label: "User Messages", tokens: 10 }],
				},
			});
		},
	};
}

test("Discuss repeats editing keys but never repeats submission or dismissal", async (t) => {
	const f = await setup(t);
	f.keys("sample12", "\x1b[127;1:2u", "\x1b[127;1:2u", "\x1b[13;1:2u", "\x1b[27;1:2u");
	await f.frame();
	assert.deepEqual(f.received, []);
	assert.equal(f.panel.activeAlias(), "discuss-1");
	f.keys("\r");
	await f.frame();
	assert.deepEqual(f.received, ["sample"]);
});

test("Both Esc keys in a single read return from child preview to the original draft", async (t) => {
	const f = await setup(t);
	f.keys("question", "\r");
	await f.frame();
	f.reply();
	f.keys("original", "\x1bc");
	await f.frame();
	f.keys("\r");
	assert.match(await f.frame(), /\[user\]/);
	f.keys("\x1b", "\x1b", "-continued");
	assert.match(await f.frame(), /original-continued/);
	assert.equal(f.panel.activeAlias(), "discuss-1");
	assert.deepEqual(f.received, ["question"]);
});

test("A queue shortcut in Discuss cannot close the application or submit to either session", async (t) => {
	const f = await setup(t);
	f.keys("draft", "\x11");
	assert.equal(f.controller.isStopped(), false);
	assert.match(await f.frame(), /draft/);
	assert.deepEqual(f.received, []);
});

test("The split tracks the release cell even at a floating point boundary", async (t) => {
	const f = await setup(t);
	const position = () => resolveSplit(131, f.config().widthRatio).chat;
	const first = position();
	const mouse = (code: number, x: number, end: string) => `\x1b[<${code};${x + 1};10${end}`;
	f.keys(mouse(0, first, "M"), mouse(32, 83, "M"), mouse(0, 83, "m"));
	await f.frame();
	assert.equal(position(), 83);
});

test("A compact Discuss editor keeps ownership during resize, then yields to the main editor", async (t) => {
	const f = await setup(t);
	f.keys("side");
	f.terminal.resize(78, 24);
	await f.frame();
	f.keys("-compact");
	assert.match(await f.frame(), /side-compact/);
	f.keys("\x1bOQ", "main-only", "\x1bOQ");
	const main = await f.frame();
	assert.match(main, /main-only/);
	assert.match(main, /side-compact/);
	assert.doesNotMatch(main, /side-compactmain-only/);
	assert.equal(f.panel.isFocused(), false);
	assert.deepEqual(f.received, []);
});
test("Main selection opens one clean Chat draft, preserves both drafts through Esc, narrow resize and resume", async (t) => {
	const fx = makeHarnessFixture(t);
	const seed = openProductSession(fx.hostOptions);
	seed.manager.appendMessage({ role: "user", content: "before ORDER_MARKER after", timestamp: Date.now() });
	const sessionId = seed.sessionId;
	const leaf = seed.manager.getLeafId();
	const opts = {
		...fx.hostOptions,
		hostOverrides: { ...optionalFeatures, includeSubagents: true },
		sessionAction: "resume" as const,
		sessionId,
	};
	const terminal = new VirtualTerminal(131, 42);
	const c = await createNativeTuiController({ ...opts, terminal });
	t.after(() => c.stop());
	await c.start();
	const frame = async () => {
		await c.whenIdle();
		await new Promise((r) => setTimeout(r, 55));
		return (await terminal.flushAndGetViewport()).map((row) => stripVTControlCharacters(row));
	};
	const keys = (...keys: string[]) => {
		for (const key of keys) terminal.sendInput(key);
	};
	const panel = c.runtimeHost.agentsPanel!;
	keys("Main draft", "\x1bs");
	const rows = await frame();
	assert.equal(panel.threads().length, 0);
	const y = rows.findIndex((row) => row.includes("ORDER_MARKER"));
	assert.ok(y >= 0, rows.join("\n"));
	const x = rows[y].indexOf("ORDER_MARKER");
	const mouse = (button: number, col: number, event: string) =>
		"\x1b[<" + button + ";" + (col + 1) + ";" + (y + 1) + event;
	keys(mouse(0, x, "M"), mouse(32, x + 11, "M"), mouse(0, x + 11, "m"));
	await frame();
	keys("\x1bs", "\x1bs");
	const shown = (await frame()).join("\n");
	assert.equal(panel.activeAlias(), "discuss-1", shown);
	assert.equal(panel.discussion().threads[0].status, "ready");
	assert.equal(panel.discussion().threads[0].mode, "clean");
	terminal.resize(78, 24);
	await frame();
	keys(" extra", "\x1b", "\x1b");
	await frame();
	assert.equal(c.host.getMainDraft?.(), "Main draft");
	assert.equal(panel.isFocused(), false);
	assert.equal(seed.manager.getLeafId(), leaf);
	c.host.flushSessionDrafts?.();
	const draft = new SessionUiStore({ agentDir: fx.hostOptions.agentDir, sessionId }).get(leaf)?.discussionDrafts?.[
		"discuss-1"
	];
	assert.ok(draft);
	assert.match(draft, /Untrusted Main excerpt.*display rows/);
	assert.equal(draft.split("ORDER_MARKER").length, 2);
	assert.doesNotMatch(draft, /before|after/);
	assert.match(draft, /extra$/);
	await c.stop();
	const resumed = new VirtualTerminal(131, 42);
	const next = await createNativeTuiController({ ...opts, terminal: resumed });
	t.after(() => next.stop());
	await next.start();
	assert.deepEqual(next.runtimeHost.agentsPanel?.threads(), ["discuss-1"]);
	assert.equal(next.host.getMainDraft?.(), "Main draft");
	assert.equal(next.runtimeHost.agentsPanel?.isFocused(), false);
});

test("Main selection keeps formula and code inert, labels truncation and preserves an existing Chat draft", async (t) => {
	const f = await setup(t);
	f.keys("old draft", "\x1bOQ", "main");
	await f.frame();
	t.mock.method(TuiAltScreen.prototype, "activeTranscriptSelection", () => ({
		text: "更正 $x^2$\n~~~bash\n! run example\n~~~\n" + "𝜓".repeat(30000),
		firstRow: 5,
		lastRow: 50,
	}));
	f.keys("\x1bs", "\x1bs");
	await f.frame();
	assert.equal(f.received.length, 0);
	assert.equal(f.panel.activeAlias(), "discuss-1");
	f.keys("\r");
	await f.frame();
	assert.equal(f.received.length, 1);
	assert.match(f.received[0], /更正 \$x\^2\$/);
	assert.match(f.received[0], /^> ! run example$/m);
	assert.match(f.received[0], /excerpt truncated/);
	assert.match(f.received[0], /old draft$/);
	assert.doesNotMatch(f.received[0], /[\uD800-\uDFFF]/u);
	assert.ok(f.received[0].length <= 16000);
});

test("Alt+S injection refreshes the own-write fingerprint so the next main prompt is not rejected as external change", async (t) => {
	const f = await setup(t);
	f.keys("private question", "\r");
	await f.frame();
	f.reply();
	f.keys("\x1bs");
	const frame = await f.frame();
	const quotes = f.controller.runtime.session.getBranch().filter((e) => e.type === "custom_message");
	assert.equal(quotes.length, 1);
	assert.match(frame, /Untrusted Chat/);
	let starts = 0;
	const release = f.controller.runtime.events.subscribe((e) => {
		if (e.type === "turn_start") starts++;
	});
	t.after(release);
	f.keys("after injection prompt", "\r");
	await f.frame();
	assert.doesNotMatch(await f.frame(), /SESSION_CHANGED/);
	assert.equal(
		starts,
		0,
		"no model is configured in this fixture; the prompt must not be rejected by the self-write detector",
	);
});

test("Alt+S injection refuses when the session file changed externally while idle", async (t) => {
	const f = await setup(t);
	f.keys("private question", "\r");
	await f.frame();
	f.reply();
	await f.frame();
	const sessionsDir = join(f.fx.hostOptions.agentDir, "sessions");
	const sessionId = f.controller.runtime.session.id;
	const path = readdirSync(sessionsDir)
		.map((name) => join(sessionsDir, name))
		.find((candidate) => {
			try {
				const first = readFileSync(candidate, "utf8").split("\n")[0];
				return first !== undefined && (JSON.parse(first) as { id?: string }).id === sessionId;
			} catch {
				return false;
			}
		});
	assert.ok(path);
	appendFileSync(
		path,
		`${JSON.stringify({
			type: "message",
			id: "external-idle-discuss",
			timestamp: new Date().toISOString(),
			message: { role: "user", content: "EXTERNAL_IDLE_DISCUSS", timestamp: Date.now() },
		})}\n`,
	);
	const snapshot = readFileSync(path, "utf8");
	f.keys("\x1bs");
	const frame = stripVTControlCharacters(await f.frame());
	assert.match(frame, /read-only/i);
	const branch = JSON.stringify(f.controller.runtime.session.getBranch());
	assert.equal(branch.includes("subagent-discuss-message"), false);
	assert.equal(readFileSync(path, "utf8"), snapshot);
});

test("Alt+S on the list quotes only a completed child reply without starting a main turn", async (t) => {
	const f = await setup(t);
	f.keys("private question", "\r");
	await f.frame();
	f.reply();
	f.keys("unsent draft", "\x1b");
	await f.frame();
	assert.equal(f.panel.selection(), "discuss-1");
	let starts = 0;
	const release = f.controller.runtime.events.subscribe((e) => {
		if (e.type === "turn_start") starts++;
	});
	t.after(release);
	f.keys("\x1bs");
	const frame = await f.frame();
	const quotes = f.controller.runtime.session.getBranch().filter((e) => e.type === "custom_message");
	assert.equal(quotes.length, 1);
	const payload = frame;
	assert.match(payload, /Untrusted Chat/);
	assert.doesNotMatch(payload, /\bdiscuss-1\b/);
	assert.match(payload, /↗ Chat #1 · Quoted · No turn started/);
	assert.doesNotMatch(payload, /"Visible reply"/);
	assert.match(payload, /Visible reply/);
	assert.doesNotMatch(payload, /private question|unsent draft/);
	assert.match(frame, /Chat #1.*↗/);
	assert.equal(starts, 0);
	assert.deepEqual(f.received, ["private question"]);
});

test("Sidebar settings explain fixed panels, and hotkeys distinguish queued messages from exit", async (t) => {
	const f = await setup(t);
	f.keys("\x1b", "\x1b", "/sidebar", "\r");
	await f.frame();
	f.keys("\x1b[B");
	assert.match(await f.frame(), /always enabled \(cannot be disabled\)/);
	f.keys("\x1b");
	await f.frame();
	const keys = f.controller.host.hotkeys?.() ?? [];
	assert.ok(keys.some((k) => k.includes("Restore queued messages")));
	assert.ok(keys.some((k) => k.includes("Queue follow-up")));
	assert.ok(!keys.some((k) => k.includes("Ctrl+Q") && k.includes("Exit")));
});

test("Resumed goal rounds stay compact and keep typed text separate from control messages", async (t) => {
	const fx = makeHarnessFixture(t);
	const session = openProductSession(fx.hostOptions);
	session.manager.appendMessage({
		role: "user",
		content: "<goal_round>user-visible input</goal_round>",
		timestamp: Date.now(),
	});
	session.manager.appendCustomMessageEntry("goal-round", "<goal_round>internal-only instructions</goal_round>", true, {
		round: 2,
		maxGoalRounds: 16,
		objective: "Verify the grid",
	});
	const terminal = new VirtualTerminal(140, 42);
	const c = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		sessionAction: "resume",
		sessionId: session.sessionId,
	});
	t.after(() => c.stop());
	await c.start();
	const read = async () => {
		await c.whenIdle();
		await new Promise((r) => setTimeout(r, 50));
		return (await terminal.flushAndGetViewport()).join("\n");
	};
	const screen = await read();
	assert.match(screen, /user-visible input/);
	assert.doesNotMatch(screen, /internal-only instructions/);
	assert.match(screen, /▶ Goal round 2\/16 Verify the grid/);
	terminal.sendInput("\x1b[A");
	assert.doesNotMatch(await read(), /internal-only instructions/);
});

for (const [columns, rows] of [
	[120, 14],
	[78, 24],
] as const) {
	test(`Context scrollbar drags without activating a category at ${columns}x${rows}`, async (t) => {
		const fx = makeHarnessFixture(t);
		const terminal = new VirtualTerminal(columns, rows);
		const c = await createNativeTuiController({
			...fx.hostOptions,
			terminal,
			fauxReply: "ok",
			hostOverrides: optionalFeatures,
		});
		t.after(() => c.stop());
		await c.start();
		const read = async () => {
			await c.whenIdle();
			await new Promise((r) => setTimeout(r, 50));
			return await terminal.flushAndGetViewport();
		};
		await read();
		terminal.sendInput("/context");
		terminal.sendInput("\r");
		const firstFrame = await read();
		assert.match(firstFrame.join("\n"), /Context Usage/);
		assert.doesNotMatch(firstFrame.join("\n"), /Categories[\s\S]*Context Usage/);
		terminal.sendInput("i");
		const initial = await read();
		assert.doesNotMatch(initial.join("\n"), /Local estimate/);
		const top = initial.findIndex((row) => row.includes("Chat") && row.includes("Plan")) + 2;
		assert.ok(top >= 2 && initial[top].endsWith("┃"), initial.join("\n"));
		const bottom = initial.findIndex((row) => row.includes("← Switch →")) - 1;
		assert.ok(top > 0 && bottom > top, initial.join("\n"));
		const mouse = (button: number, y: number, end = "M") =>
			terminal.sendInput(`\x1b[<${button};${columns};${y + 1}${end}`);
		mouse(0, top);
		mouse(32, bottom);
		const drag = await read();
		assert.ok(drag[bottom].endsWith("█"), drag.join("\n"));
		mouse(0, bottom, "m");
		const result = await read();
		assert.ok(result[bottom].endsWith("┃"), result.join("\n"));
		assert.doesNotMatch(result.join("\n"), /Search · C Copy/);
		assert.ok(result.some((row) => row.includes("← Switch →")));
		mouse(0, top);
		mouse(0, top, "m");
		const rewind = await read();
		assert.ok(rewind[top].endsWith("┃"), rewind.join("\n"));
		assert.ok(rewind.some((row) => row.includes("Categories") || row.includes("Context")));
	});
}

test("Context keeps visible focus after crossing the split threshold and releases Ctrl+C to the main editor", async (t) => {
	const fx = makeHarnessFixture(t);
	const terminal = new VirtualTerminal(140, 42);
	const c = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		fauxReply: "ok",
		hostOverrides: optionalFeatures,
	});
	t.after(() => c.stop());
	await c.start();
	const screen = async () => {
		await c.whenIdle();
		await new Promise((r) => setTimeout(r, 55));
		return (await terminal.flushAndGetViewport()).join("\n");
	};
	await screen();
	terminal.sendInput("/context");
	terminal.sendInput("\r");
	assert.match(await screen(), /← Switch →/);
	terminal.resize(78, 24);
	assert.match(await screen(), /← Switch →/);
	terminal.sendInput("\x1b[B");
	assert.match(await screen(), /→ ■ Custom Tools/);
	terminal.resize(140, 42);
	assert.match(await screen(), /← Switch →/);
	terminal.sendInput("\x03");
	terminal.sendInput("main input after Ctrl+C");
	assert.match(await screen(), /main input after Ctrl\+C/);
});
test("The sidebar divider can be dragged during read-only context inspection", async (t) => {
	const f = await setup(t);
	f.keys("\x1b", "\x1b", "/context", "\r");
	await f.frame();
	f.keys("\r");
	assert.match(await f.frame(), /Search · C Copy/);
	const split = () => resolveSplit(131, f.config().widthRatio).chat;
	const first = split();
	const mouse = (code: number, x: number, end: string) => `\x1b[<${code};${x + 1};10${end}`;
	f.keys(mouse(0, first, "M"), mouse(32, 83, "M"), mouse(0, 83, "m"));
	assert.match(await f.frame(), /Search · C Copy/);
	assert.equal(split(), 83);
});

test("Discuss replaces the worker pane and owns scrolling, dragging and draft focus", async (t) => {
	const f = await setup(t);
	f.terminal.resize(132, 42);
	f.keys("Question", "\r");
	await f.frame();
	f.reply(Array.from({ length: 90 }, (_, i) => `DISCUSS_LOG_${i}`).join("\n"));
	const click = (x: number, y: number) => f.keys(`\x1b[<0;${x};${y}M`, `\x1b[<0;${x};${y}m`);
	await f.controller.submit("/subagent start worker CROSS_AGENT");
	const tab = (frame: string, name: string) => {
		const x = frame.split("\n")[0].indexOf(name);
		assert.ok(x > 0, frame);
		click(x + 2, 1);
	};
	tab(await f.frame(), "Subagents");
	const list = await f.frame();
	const row = list.split("\n").findIndex((line) => line.includes("worker-1")) + 1;
	assert.ok(row > 2, list);
	click(105, row);
	const worker = await f.frame();
	assert.match(worker, /CROSS_AGENT/);
	tab(worker, "Chat");
	const checkDiscussion = async () => {
		const frame = await f.frame();
		assert.doesNotMatch(frame, /^.{0,40}CROSS_AGENT/m);
		assert.match(frame, /DISCUSS_LOG_/);
		return frame;
	};
	await checkDiscussion();
	for (let i = 0; i < 5; i++) f.keys("\x1b[<64;123;27M");
	const scrolled = await checkDiscussion();
	const thumb = scrolled.split("\n").findLastIndex((line) => line.endsWith("┃")) + 1;
	assert.ok(thumb > 10, scrolled);
	f.keys(`\x1b[<0;132;${thumb}M`, "\x1b[<32;132;14M", "\x1b[<0;132;14m");
	const moved = await checkDiscussion();
	assert.notEqual(moved, scrolled);
	click(111, 21);
	await checkDiscussion();
	assert.equal(f.panel.activeAlias(), "discuss-1");
	f.keys("RIGHT_DRAFT");
	assert.match(await checkDiscussion(), /RIGHT_DRAFT/);
	click(8, 6);
	await checkDiscussion();
	assert.equal(f.panel.isFocused(), false);
	assert.equal(f.received.length, 2);
	f.keys("\x1b");
	assert.doesNotMatch(await f.frame(), /^.{0,40}CROSS_AGENT/m);
});

for (const width of [132, 78]) {
	test(`Sidebar short pages reserve a single rail even without overflow at ${width} columns`, async (t) => {
		const fx = makeHarnessFixture(t);
		const terminal = new VirtualTerminal(width, 32);
		const c = await createNativeTuiController({ ...fx.hostOptions, terminal, hostOverrides: optionalFeatures });
		t.after(() => c.stop());
		await c.start();
		const read = async () => {
			await c.whenIdle();
			await new Promise((r) => setTimeout(r, 50));
			return terminal.flushAndGetViewport();
		};
		for (const panel of ["discuss", "plan", "subagents", "context"]) {
			terminal.sendInput(`/sidebar ${panel}`);
			terminal.sendInput("\r");
			const frame = await read();
			const header = frame.findIndex((row) => row.includes("Chat") && row.includes("Plan"));
			assert.ok(header >= 0, frame.join("\n"));
			const row = header + 4;
			assert.match(frame[row], /[│┃]$/, `${panel} ${frame[row]}`);
			assert.doesNotMatch(frame[row], /││$/, panel);
			terminal.sendInput(`\x1b[<0;${width};${row + 1}M`);
			terminal.sendInput(`\x1b[<0;${width};${row + 1}m`);
			assert.doesNotMatch((await read()).join("\n"), /Search · C Copy/);
			if (panel === "subagents") terminal.sendInput("\x1b");
		}
	});
}

test("Discuss clears its draft first, ignores release or repeat, and exits on a second Ctrl+C", async (t) => {
	const f = await setup(t);
	f.keys("not a command", "\x04");
	assert.match(await f.frame(), /not a command/);
	assert.equal(f.controller.isStopped(), false);
	f.keys("\x03", "\x1b[99;5:2u", "\x1b[99;5:3u");
	assert.equal(f.controller.isStopped(), false);
	assert.doesNotMatch(await f.frame(), /not a command/);
	f.keys("\x03");
	assert.equal(f.controller.getExitCode(), 0);
	assert.equal(await f.controller.waitForExit(), 0);
	assert.deepEqual(f.received, []);
});

test("Ctrl+D exits with empty Discuss input, but leaves a nonempty main editor intact", async (t) => {
	const f = await setup(t);
	f.keys("\x1b", "\x1b", "main draft", "\x04");
	assert.match(await f.frame(), /main draft/);
	assert.equal(f.controller.isStopped(), false);
	f.keys("\x03", "/chat new clean", "\r");
	await f.frame();
	assert.equal(f.panel.activeAlias(), "discuss-2");
	f.keys("\x04");
	assert.equal(f.controller.getExitCode(), 0);
	assert.equal(await f.controller.waitForExit(), 0);
});

test("A selector consumes Ctrl+C before the global exit shortcut", async (t) => {
	const f = await setup(t);
	f.keys("\x1b", "\x1b", "/settings", "\r");
	let visible = "";
	const deadline = Date.now() + 2500;
	do {
		await new Promise((r) => setTimeout(r, 25));
		visible = (await f.terminal.flushAndGetViewport()).join("\n");
	} while (!visible.includes("Auto-compact") && Date.now() < deadline);
	assert.match(visible, /Auto-compact/);
	f.keys("\x03");
	await f.frame();
	f.keys("\x03");
	assert.equal(f.controller.isStopped(), false);
	f.keys("\x03");
	assert.equal(f.controller.getExitCode(), 0);
});

test("Ctrl+C copies a fullscreen selection without arming the double press", async (t) => {
	const f = await setup(t);
	let selected = true;
	t.mock.method(TuiAltScreen.prototype, "hasActiveSelection", () => selected);
	const copy = t.mock.method(TuiAltScreen.prototype, "copyActiveSelectionToClipboard", async () => true);
	const reset = t.mock.method(TuiAltScreen.prototype, "resetTextSelection", () => {
		selected = false;
	});
	f.keys("\x03");
	assert.equal(copy.mock.callCount(), 1);
	assert.equal(reset.mock.callCount(), 1);
	f.keys("\x03");
	assert.equal(f.controller.isStopped(), false);
	f.keys("\x03");
	assert.equal(f.controller.getExitCode(), 0);
});
