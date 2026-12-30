import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { visibleWidth } from "@earendil-works/pi-tui";
import { headerVersion } from "../src/interactive/header.ts";
import { readBuildInfo, VERSION } from "../src/main.ts";
import { createNativeTuiController as openProduct } from "../src/native-tui.ts";
import { openSessionManagerForAction } from "../src/session-lifecycle.ts";
import { FakeTerminal, makeFixture, optionalFeatures, snapshotTree } from "./fixtures/workflow-terminal.ts";

const REPLY = "Read-only recovery complete";
test("Product InteractiveMode shows the guarded Workflow preview, rejects default consent and reloads only a confirmed handoff", async (t) => {
	const fx = makeFixture(t);
	const terminal = new FakeTerminal();
	const work = join(fx.cwd, "work");
	mkdirSync(work);
	const controller = await openProduct({
		...fx.hostOptions,
		terminal,
		fauxReply: REPLY,
		hostOverrides: {
			...optionalFeatures,
			workflow: "local",
			workflowWriteRoot: work,
			approvalTimeoutMs: 100,
			nestedToolTimeoutMs: 800,
		},
	});
	const nextStep = "Compare slope errors for a finer grid";
	const submit = () =>
		controller.runtime.executeTool("workflow_apply", {
			op: "save",
			payload: { phaseId: "01", nextStep, handoff: { note: "Keep the coarse grid negative", nextAction: nextStep } },
		});
	const before = snapshotTree(fx.projectRoot);
	try {
		await controller.start();
		const startup = stripVTControlCharacters(await terminal.expect("█▀▀▀▄"));
		assert.ok(startup.includes("╭─ PhysGo " + headerVersion(VERSION, readBuildInfo()?.buildId) + " ─"));
		assert.equal(headerVersion("0.0.14", "0.0.14-rc14.20261230"), "0.0.14-rc14");
		assert.equal(headerVersion("0.1.0", "0.1.0.20261230"), "v0.1.0");
		assert.equal(controller.runtime.extensionCount, 0);
		assert.ok(controller.runtime.activeToolNames.includes("workflow_apply"));
		assert.equal(controller.runtime.skills.length, 9);
		const denied = submit();
		await terminal.expect("Allow once");
		terminal.key("\r");
		assert.ok((await denied).isError);
		assert.deepEqual(snapshotTree(fx.projectRoot), before);
		for (const approve of [false, true]) {
			const pending = submit(); // Includes both approval and subsequent content review.
			await terminal.expect("Allow once");
			if (approve) await new Promise((resolve) => setTimeout(resolve, 850));
			terminal.key("\x1b[B");
			terminal.key("\r");
			await terminal.expect("Compare slope errors");
			if (approve) await new Promise((resolve) => setTimeout(resolve, 850));
			assert.deepEqual(snapshotTree(fx.projectRoot), before);
			if (approve) terminal.key("\x1b[B");
			terminal.key("\r");
			const result = await pending;
			assert.equal(!result.isError, approve, JSON.stringify(result).slice(0, 320));
			if (!approve) assert.deepEqual(snapshotTree(fx.projectRoot), before);
		}
		terminal.submit("/wf-resume-work 01");
		const summary = await terminal.expect("从哪里继续");
		terminal.key("\x1b");
		await controller.whenIdle();
		assert.match(summary, /Compare slope errors/);
		const id = controller.runtime.session.id;
		terminal.submit("/new");
		await controller.whenIdle();
		assert.notEqual(controller.runtime.session.id, id);
		await terminal.expect("✓ New session started");
		terminal.submit("/wf-health");
		await controller.whenIdle();
		await terminal.expect("Workflow health");
	} finally {
		await controller.stop();
	}
});

test("Product code cannot reach the archived standalone app", () => {
	const cli = new URL("../src/", import.meta.url);
	const ui = new URL("../../ui/src/", import.meta.url);
	for (const dir of [cli, ui]) {
		for (const file of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
			if (!file.endsWith(".ts")) continue;
			const source = readFileSync(new URL(file, dir), "utf8");
			assert.doesNotMatch(source, /PhysgoApp|native-app-host|native-host-spike|test\/archive|createNativeAppHost/);
		}
	}
	assert.match(readFileSync(new URL("interactive/view.ts", cli), "utf8"), /new InteractiveMode\(/);
	assert.doesNotMatch(readFileSync(new URL("../package.json", ui), "utf8"), /shell\.ts/);
});

test("Managed input keeps credentials and direct shell commands outside the session", async (t) => {
	const fx = makeFixture(t);
	const terminal = new FakeTerminal();
	const controller = await openProduct({
		...fx.hostOptions,
		terminal,
		fauxReply: REPLY,
		hostOverrides: { ...optionalFeatures, workflow: "read" },
	});
	try {
		await controller.start();
		await terminal.expect("█▀▀▀▄");
		const before = controller.runtime.session.getBranch();
		terminal.submit("/login");
		await terminal.expect("Unknown command");
		terminal.submit("!echo bypass");
		await terminal.expect("Direct shell commands are disabled");
		let turns = 0;
		controller.runtime.events.subscribe((event) => {
			if (event.type === "turn_start") turns++;
		});
		terminal.submit("/wf:ssh-check");
		const hint = await terminal.expect("Unknown Workflow command");
		assert.match(hint, /\/wf-health/);
		assert.match(hint, /\/wf-resume-work/);
		assert.doesNotMatch(hint, /\/wf-plan/);
		await controller.submit("/wf-ssh-check cluster");
		assert.equal(turns, 0);
		assert.deepEqual(controller.runtime.session.getBranch(), before);
		terminal.submit("/wf-health");
		await controller.whenIdle();
		await terminal.expect("Workflow health");
		terminal.submit("Explain /wf:ssh-check in an old note.");
		await controller.whenIdle();
		await terminal.expect(REPLY);
		assert.equal(turns, 1);
	} finally {
		await controller.stop();
	}
});

test("Native sidebar preserves panel order, settings and F2 while keeping session generation isolation", async (t) => {
	const fx = makeFixture(t);
	const terminal = new FakeTerminal();
	const controller = await openProduct({
		...fx.hostOptions,
		terminal,
		fauxReply: REPLY,
		hostOverrides: { ...optionalFeatures, workflow: "read" },
	});
	try {
		await controller.start();
		const initial = await terminal.expect("Context");
		assert.match(initial, /State[\s\S]*Chat[\s\S]*Plan[\s\S]*Subagents[\s\S]*Context/);
		const stale = controller.host.portsForGeneration(controller.runtime.session.generation);
		terminal.submit("/sidebar");
		const settings = await terminal.expect("Sidebar panels");
		assert.match(settings, /Enter\/Space toggles/);
		assert.match(settings, /Panel id: state/);
		for (let i = 0; i < 3; i++) terminal.key("\x1b[B");
		await terminal.expect("Panel id: subagents");
		terminal.key(" ");
		await terminal.expect("disabled");
		terminal.key("\x1b");
		assert.deepEqual(JSON.parse(readFileSync(join(fx.hostOptions.agentDir, "sidebar.json"), "utf8")).disabledPanels, [
			"subagents",
		]);
		terminal.submit("/sidebar plan");
		await terminal.expect("Nothing yet");
		const projected = t.mock.method(controller.runtime.session, "getBranch");
		terminal.key("typing");
		await terminal.expect("typing");
		assert.equal(projected.mock.callCount(), 0, "Plan must not project the entire branch on each keystroke");
		controller.runtime.session.appendCustomEntry("sidebar-change", {});
		terminal.key("changed");
		await terminal.expect("changed");
		assert.equal(projected.mock.callCount(), 1, "refresh Plan once at a new leaf");
		projected.mock.restore();
		terminal.key("\x15");
		terminal.key("\x1bOQ");
		const hidden = await terminal.expect("█▀▀▀▄");
		assert.ok(!hidden.includes("Nothing yet"));
		terminal.columns = 78;
		terminal.resize();
		terminal.key("\x1bOQ");
		await terminal.expect("Nothing yet");
		terminal.columns = 128;
		terminal.resize();
		terminal.submit("/sidebar context");
		const context = await terminal.expect("Categories");
		assert.match(context, /Context Usage/);
		assert.match(context, /System Prompt/);
		terminal.submit("/new");
		await controller.whenIdle();
		await terminal.expect("✓ New session started");
		assert.equal(
			(await stale.decisionPort.request({ requestId: "past", kind: "workflow_apply", title: "Expired" })).action,
			"cancel",
		);
		terminal.submit("post-switch");
		await controller.whenIdle();
		await terminal.expect(REPLY);
	} finally {
		await controller.stop();
	}
});

test("Native /todos shows an empty notice or opens a scrollable task list", async (t) => {
	const fx = makeFixture(t);
	const create = (terminal: FakeTerminal, sessionId?: string) =>
		openProduct({
			...fx.hostOptions,
			terminal,
			fauxReply: REPLY,
			hostOverrides: optionalFeatures,
			...(sessionId === undefined ? {} : { sessionAction: "resume", sessionId }),
		});
	const emptyTerminal = new FakeTerminal();
	const empty = await create(emptyTerminal);
	try {
		await empty.start();
		await emptyTerminal.expect("█▀▀▀▄");
		const branch = empty.runtime.session.getBranch();
		emptyTerminal.submit("/todos");
		await emptyTerminal.expect("No todos.");
		assert.deepEqual(empty.runtime.session.getBranch(), branch);
	} finally {
		await empty.stop();
	}
	const { manager } = openSessionManagerForAction({ ...fx.hostOptions, action: "new" });
	manager.appendMessage({ role: "user", content: "Synthetic task setup", timestamp: 1 });
	manager.appendMessage({
		role: "toolResult",
		toolCallId: "synthetic-todos",
		toolName: "todo_write",
		content: [{ type: "text", text: "Synthetic task list saved" }],
		details: {
			todos: Array.from({ length: 60 }, (_, i) => ({
				content: `Task row ${i + 1}`,
				status: i === 0 ? "completed" : "pending",
			})),
		},
		isError: false,
		timestamp: 2,
	});
	const terminal = new FakeTerminal();
	const controller = await create(terminal, manager.getSessionId());
	try {
		await controller.start();
		await terminal.expect("█▀▀▀▄");
		const branch = controller.runtime.session.getBranch();
		terminal.submit("/todos");
		const frame = await terminal.expect("Press Escape to close");
		assert.match(frame, /1\/60 completed/);
		assert.doesNotMatch(frame, /Task row 60/);
		terminal.key("\x1b[F");
		await terminal.expect("Task row 60");
		terminal.key("\x1b");
		terminal.submit("Back to the editor");
		await controller.whenIdle();
		await terminal.expect(REPLY);
		assert.deepEqual(controller.runtime.session.getBranch().slice(0, branch.length), branch);
	} finally {
		await controller.stop();
	}
});

test("Native /context focuses the categories and opens a separate detail view", async (t) => {
	const fx = makeFixture(t);
	const terminal = new FakeTerminal();
	terminal.columns = 60;
	const expectDetail = async () => {
		const frame = stripVTControlCharacters(await terminal.expect(" Copy"));
		assert.match(frame, /\/ Search · C Copy · Esc Back/);
		return frame;
	};
	const controller = await openProduct({
		...fx.hostOptions,
		terminal,
		fauxReply: REPLY,
		hostOverrides: optionalFeatures,
	});
	try {
		await controller.start();
		await terminal.expect("█▀▀▀▄");
		const before = controller.runtime.session.getBranch();
		terminal.submit("/context");
		const overview = await terminal.expect("Context Usage");
		assert.doesNotMatch(overview, /Local estimate/);
		terminal.key("\x1b[H");
		const legend = await terminal.expect("System Prompt");
		assert.match(legend, /Categories/);
		terminal.key("\r");
		const detail = await expectDetail();
		assert.match(detail, /System Prompt/);
		assert.match(detail, /Preamble|coding assistant/);
		terminal.key("/");
		await terminal.expect("Search:");
		terminal.key("coding");
		await terminal.expect("coding");
		terminal.key("\x1b");
		await expectDetail();
		terminal.key("\x1b"); // A single Esc returns focus to the main editor.
		await controller.whenIdle();
		assert.deepEqual(controller.runtime.session.getBranch(), before);
		await terminal.expect("█▀▀▀▄");
		// Selection stays visible when the editor is focused. Switch panels to force a full repaint for mouse coordinates.
		terminal.submit("/sidebar plan");
		await terminal.expect("Nothing yet");
		terminal.submit("/context");
		const sidebar = await terminal.expect("System Prompt");
		const beforeCategory = sidebar.slice(0, sidebar.lastIndexOf("System Prompt"));
		const cursor = [...beforeCategory.matchAll(/\x1b\[(\d+);(\d+)H/gu)].at(-1);
		assert.ok(cursor);
		const row = Number(cursor[1]);
		const col = Number(cursor[2]) + visibleWidth(beforeCategory.slice((cursor.index ?? 0) + cursor[0].length));
		terminal.key(`\x1b[<0;${col};${row}M`);
		terminal.key(`\x1b[<0;${col};${row}m`);
		await expectDetail();
		terminal.key("\x1b"); // A single Esc returns focus to the main editor.
		terminal.submit("Return to input");
		await controller.whenIdle();
		await terminal.expect(REPLY);
	} finally {
		await controller.stop();
	}
});
