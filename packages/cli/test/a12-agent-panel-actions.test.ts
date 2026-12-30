import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import type { ActivityLine, AgentPanelStartResult, AgentsPanel, SubagentAgentInfo } from "@physgo/subagents";
import { createAgentSection } from "../src/interactive/agent-panel.ts";
import { createSidebar } from "../src/interactive/sidebar.ts";

const theme = {
	fg: (_: string, text: string) => text,
	bg: (_: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

type StartCall = { role: string; task: string };
type SendCall = { alias: string; message: string; mode: string };

function agent(alias: string, role: SubagentAgentInfo["role"], status: SubagentAgentInfo["status"]) {
	return {
		alias,
		taskId: alias,
		role,
		taskMode: "evidence",
		contextMode: "clean",
		status,
		route: { provider: "fixture", model: "test", thinking: "off" },
		createdAt: 0,
	} as SubagentAgentInfo;
}

function flush() {
	return new Promise<void>((resolve) => setImmediate(resolve));
}

function createFixture(initialAgents: SubagentAgentInfo[] = []) {
	const agents = [...initialAgents];
	const history = new Map<string, ActivityLine[]>();
	const starts: StartCall[] = [];
	const stops: string[] = [];
	const sends: SendCall[] = [];
	let startImpl: (role: string, task: string) => Promise<AgentPanelStartResult> = async (role) => ({
		ok: true,
		alias: `${role}-1`,
	});
	let stopImpl: (alias: string) => Promise<void> = async () => {};
	let sendImpl: (alias: string, message: string, mode: string) => Promise<void> = async () => {};
	let currentPanel = {
		isFocused: () => false,
		discussion: () => ({ threads: [] }),
		usage: () => undefined,
		contextDockHeight: () => 10,
		setContextDockHeight: () => true,
		overview: () => ({
			agents: [...agents],
			running: agents.filter((item) => item.status === "running").length,
			limit: 4,
		}),
		activity: (alias: string) => (history.get(alias) ?? []).map((row) => row.text),
		details: (alias: string) => history.get(alias) ?? [],
		toggleTools: () => {},
		start: async (role: never, task: string) => {
			starts.push({ role, task });
			return await startImpl(role, task);
		},
		stop: async (alias: string) => {
			stops.push(alias);
			return await stopImpl(alias);
		},
		send: async (alias: string, message: string, mode: never) => {
			sends.push({ alias, message, mode });
			return await sendImpl(alias, message, mode);
		},
		contextVisible: () => false,
		canReply: () => false,
		snapshot: () => ({ agents: [], discuss: [], focused: false }),
		subscribe: () => () => {},
		blur: () => {},
		toggleContext: () => {},
		back: () => false,
		move: () => false,
		selection: () => undefined,
		activeAlias: () => undefined,
		threads: () => [],
	} as unknown as AgentsPanel;
	const panel = currentPanel;
	const tui = { terminal: { rows: 24, columns: 120 }, requestRender() {} } as unknown as TUI;
	const notes: string[] = [];
	const view = createAgentSection(
		tui,
		theme,
		() => currentPanel,
		() => true,
		(text) => notes.push(text),
	);
	const screen = { width: 60, height: 10, theme, focused: true };
	const key = (data: string) => view.section.handleInput?.(data, screen as never);
	const list = () => stripVTControlCharacters(view.section.render(screen).join("\n"));
	const detail = () => stripVTControlCharacters(view.detail.render(96).join("\n"));
	return {
		agents,
		history,
		panel,
		view,
		key,
		list,
		detail,
		notes,
		starts,
		stops,
		sends,
		setStart(fn: typeof startImpl) {
			startImpl = fn;
		},
		setStop(fn: typeof stopImpl) {
			stopImpl = fn;
		},
		setSend(fn: typeof sendImpl) {
			sendImpl = fn;
		},
		setPanel(next: AgentsPanel) {
			currentPanel = next;
		},
		openDetail(alias: string) {
			view.section.render(screen);
			const rows = view.section.render(screen);
			const row = rows.findIndex((line) => stripVTControlCharacters(line).includes(alias));
			assert.ok(row >= 0);
			view.section.handleClick?.({ row, x: 2 }, screen as never);
			assert.equal(view.visible(), true);
		},
	};
}

test("Manual start selects a shared role, edits Unicode and bracketed paste, and dispatches through owner.start", async () => {
	const f = createFixture();
	f.setStart(async (role) => {
		f.agents.push(agent(`${role}-1`, role as SubagentAgentInfo["role"], "running"));
		return { ok: true, alias: `${role}-1` };
	});
	assert.match(f.list(), /Subagents 0\/4/);
	assert.match(f.list(), /n Start/);
	assert.ok(f.key("n"));
	assert.match(f.list(), /Start agent/);
	assert.match(f.list(), /▸ 1 worker/);
	assert.match(f.list(), /Role/);
	assert.match(f.list(), /Enter Start/);
	assert.match(f.list(), /Esc Cancel/);

	assert.ok(f.key("2"));
	assert.match(f.list(), /▸ 2 thinker/);
	assert.ok(f.key("\x1b[A"));
	assert.match(f.list(), /▸ 1 worker/);
	assert.ok(f.key("\t"));
	assert.match(f.list(), /▸ 2 thinker/);
	assert.ok(f.key("\t"));
	assert.match(f.list(), /▸ 3 reviewer/);
	assert.ok(f.key("\x1b[Z"));
	assert.match(f.list(), /▸ 2 thinker/);
	assert.ok(f.key("\t"));
	assert.match(f.list(), /▸ 3 reviewer/);

	assert.ok(f.key("分析"));
	assert.match(f.list(), /分析/);
	assert.ok(f.key("\x1b[200~中文\x07任\x1b[201~"));
	assert.match(f.list(), /分析中文任/);
	assert.ok(f.key("\x7f"));
	assert.match(f.list(), /分析中文/);
	assert.doesNotMatch(f.list(), /分析中文任/);
	assert.ok(f.key("任"));
	assert.ok(f.key("\x1b[D"));
	assert.ok(f.key("\x1b[3~"));
	assert.ok(f.key("任务"));
	assert.match(f.list(), /分析中文任务/);
	assert.match(f.view.detail.render(96).join("\n"), /^$/);

	assert.ok(f.key("\r"));
	assert.deepEqual(f.starts, [{ role: "reviewer", task: "分析中文任务" }]);
	await flush();
	assert.match(f.notes.at(-1) ?? "", /Started reviewer-1/);
	assert.doesNotMatch(f.list(), /Start agent/);
	assert.match(f.list(), /reviewer-1/);
	assert.match(f.list(), /▸/);
});

test("Manual start caps pasted task volume at 4000 characters", async () => {
	const f = createFixture();
	f.setStart(async (role) => ({ ok: true, alias: `${role}-1` }));
	assert.ok(f.key("n"));
	assert.ok(f.key(`\x1b[200~${"x".repeat(4010)}\x1b[201~`));
	assert.ok(f.key("\r"));
	assert.equal(f.starts.length, 1);
	assert.equal(f.starts[0]?.task.length, 4000);
	await flush();
});

test("Empty task Enter warns without dispatch; Esc cancels without creating a task", () => {
	const f = createFixture();
	f.view.section.render({ width: 60, height: 10, theme, focused: true });
	assert.ok(f.key("n"));
	assert.ok(f.key("\r"));
	assert.equal(f.starts.length, 0);
	assert.match(f.notes.at(-1) ?? "", /task/i);
	assert.match(f.list(), /Enter a task before starting/);
	assert.ok(f.key("不会创建"));
	assert.ok(f.key("\x1b"));
	assert.equal(f.starts.length, 0);
	assert.doesNotMatch(f.list(), /Start agent/);
	assert.equal(f.view.starting(), false);
});

test("Repeated Enter is single-flight and start errors stay visible with the task for a retry", async () => {
	const f = createFixture();
	let resolveStart!: (result: AgentPanelStartResult) => void;
	f.setStart(
		() =>
			new Promise<AgentPanelStartResult>((resolve) => {
				resolveStart = resolve;
			}),
	);
	f.view.section.render({ width: 60, height: 10, theme, focused: true });
	assert.ok(f.key("n"));
	assert.ok(f.key("重试任务"));
	assert.ok(f.key("\r"));
	assert.ok(f.key("\r"));
	assert.ok(f.key("\x1b"));
	assert.equal(f.starts.length, 1);
	assert.match(f.list(), /Starting…/);
	assert.match(f.list(), /重试任务/);
	resolveStart({ ok: false, error: "Error: SUBAGENT_LIMIT: maxRunning limit (1) reached" });
	await flush();
	assert.equal(f.starts.length, 1);
	assert.equal(f.notes.length, 1);
	assert.match(f.notes[0] ?? "", /maxRunning limit \(1\) reached/);
	assert.match(f.list(), /maxRunning limit/);
	assert.match(f.list(), /重试任务/);
	assert.match(f.list(), /Start agent/);

	f.setStart(async () => {
		throw Error("SUBAGENT_ROUTE_UNAVAILABLE: no authenticated route");
	});
	assert.ok(f.key("\r"));
	await flush();
	assert.equal(f.starts.length, 2);
	assert.match(f.notes.at(-1) ?? "", /SUBAGENT_ROUTE_UNAVAILABLE/);
	assert.match(f.list(), /重试任务/);
	assert.match(f.list(), /Start agent/);

	f.setStart(async (role) => {
		f.agents.push(agent(`${role}-1`, role as SubagentAgentInfo["role"], "running"));
		return { ok: true, alias: `${role}-1` };
	});
	assert.ok(f.key("\r"));
	await flush();
	assert.equal(f.starts.length, 3);
	assert.deepEqual(f.starts.at(-1), { role: "worker", task: "重试任务" });
	assert.match(f.notes.at(-1) ?? "", /Started worker-1/);
	assert.doesNotMatch(f.list(), /Start agent/);
	assert.match(f.list(), /worker-1/);
});

test("Start input consumes panel shortcuts and reset or owner switch clears start state", async () => {
	const first = createFixture([agent("worker-1", "worker", "running")]);
	first.history.set("worker-1", [{ text: "history row" } as ActivityLine]);
	first.view.section.render({ width: 60, height: 10, theme, focused: true });
	assert.ok(first.key("n"));
	assert.ok(first.key("j"));
	assert.ok(first.key("k"));
	assert.ok(first.key("s"));
	assert.ok(first.key("i"));
	assert.ok(first.key("n"));
	assert.ok(first.key(" "));
	assert.ok(first.key("m"));
	assert.match(first.list(), /jksin m/);
	assert.equal(first.starts.length, 0);
	assert.equal(first.stops.length, 0);
	assert.equal(first.sends.length, 0);
	assert.equal(first.view.editing(), false);
	assert.equal(first.view.starting(), true);
	assert.ok(first.key("\x1b"));
	assert.doesNotMatch(first.list(), /Start agent/);
	assert.match(first.list(), /▸.*worker-1/);

	assert.ok(first.key("n"));
	assert.ok(first.key("临时"));
	assert.match(first.list(), /Start agent/);
	first.view.reset();
	assert.equal(first.view.starting(), false);
	assert.doesNotMatch(first.list(), /Start agent/);
	// After reset Enter opens the selected existing agent, never dispatches a start.
	assert.ok(first.key("\r"));
	await flush();
	assert.equal(first.starts.length, 0);
	assert.equal(first.view.visible(), true);

	first.view.reset();
	assert.ok(first.key("n"));
	assert.ok(first.key("切面板前"));
	assert.match(first.list(), /切面板前/);
	const second = createFixture();
	assert.equal(first.view.starting(), true);
	// A different owner resets the start state on the next snapshot read.
	first.setPanel(second.panel);
	assert.doesNotMatch(first.list(), /Start agent|切面板前/);
	assert.equal(first.view.starting(), false);
	first.key("\r");
	await flush();
	assert.equal(first.starts.length, 0);
	assert.equal(second.starts.length, 0);
});

test("Detail s stops the current agent once, keeps history and offline/stopped status, and surfaces stop errors", async () => {
	const f = createFixture([agent("reviewer-1", "reviewer", "running"), agent("worker-1", "worker", "running")]);
	f.history.set("reviewer-1", [{ text: "history before stop" } as ActivityLine]);
	f.openDetail("reviewer-1");
	assert.match(f.detail(), /history before stop/);
	assert.match(f.detail(), /i Inject/);
	assert.match(f.detail(), /s Stop/);

	let resolveStop!: () => void;
	f.setStop(
		(alias) =>
			new Promise<void>((resolve) => {
				resolveStop = () => {
					const target = f.agents.find((item) => item.alias === alias);
					if (target) Object.assign(target, { status: "offline", stopped: true });
					resolve();
				};
			}),
	);
	assert.ok(f.key("s"));
	assert.deepEqual(f.stops, ["reviewer-1"]);
	assert.match(f.detail(), /Stopping…/);
	assert.ok(f.key("s"));
	assert.equal(f.stops.length, 1);
	resolveStop();
	await flush();
	assert.match(f.notes.at(-1) ?? "", /Stopped reviewer-1/);
	assert.match(f.detail(), /offline/);
	assert.match(f.detail(), /stopped/);
	assert.match(f.detail(), /history before stop/);
	assert.deepEqual(
		f.panel.details("reviewer-1").map((row) => row.text),
		["history before stop"],
	);

	f.setStop(async () => {
		throw Error("No active agent named reviewer-1");
	});
	assert.ok(f.key("s"));
	await flush();
	assert.equal(f.stops.length, 2);
	assert.match(f.notes.at(-1) ?? "", /Stop failed: No active agent named reviewer-1/);
	assert.match(f.detail(), /history before stop/);
	assert.ok(f.key("\x1b"));
	assert.match(f.list(), /reviewer-1/);
	assert.match(f.list(), /worker-1/);
	const untouched = f.agents.find((item) => item.alias === "worker-1");
	assert.equal(untouched?.status, "running");
	assert.equal(untouched?.stopped, undefined);
});

test("Alt+X still sends interrupt only, separate from stop", async () => {
	const f = createFixture([agent("worker-1", "worker", "running")]);
	f.openDetail("worker-1");
	assert.ok(f.key("\x1bx"));
	await flush();
	assert.deepEqual(f.sends, [{ alias: "worker-1", message: "", mode: "interrupt" }]);
	assert.equal(f.stops.length, 0);
	assert.match(f.notes.at(-1) ?? "", /Interrupt requested for worker-1/);
});

test("Detail i routes inject through owner.send, clears on success, and preserves the draft on failure", async () => {
	const success = createFixture([agent("reviewer-1", "reviewer", "idle")]);
	success.history.set("reviewer-1", [{ text: "history row" } as ActivityLine]);
	success.openDetail("reviewer-1");
	assert.ok(success.key("i"));
	assert.match(success.detail(), /Inject · No new turn/);
	assert.match(success.detail(), /Reply to reviewer-1/);
	assert.ok(success.key("注入"));
	assert.ok(success.key("内容"));
	assert.match(success.detail(), /注入内容/);
	assert.ok(success.key("\r"));
	await flush();
	assert.deepEqual(success.sends, [{ alias: "reviewer-1", message: "注入内容", mode: "inject" }]);
	assert.equal(success.view.editing(), false);
	assert.match(success.notes.at(-1) ?? "", /Injected into reviewer-1/);
	assert.doesNotMatch(success.detail(), /Inject · No new turn/);
	assert.match(success.detail(), /history row/);

	const failed = createFixture([agent("reviewer-1", "reviewer", "idle")]);
	failed.history.set("reviewer-1", [{ text: "history row" } as ActivityLine]);
	failed.setSend(async () => {
		throw Error("SUBAGENT_NO_HANDLE: no active host handle");
	});
	failed.openDetail("reviewer-1");
	assert.ok(failed.key("i"));
	assert.ok(failed.key("保留"));
	assert.ok(failed.key("草稿"));
	assert.ok(failed.key("\r"));
	await flush();
	assert.deepEqual(failed.sends, [{ alias: "reviewer-1", message: "保留草稿", mode: "inject" }]);
	assert.match(failed.notes.at(-1) ?? "", /Inject failed: SUBAGENT_NO_HANDLE/);
	assert.equal(failed.view.editing(), true);
	assert.match(failed.detail(), /保留草稿/);
	assert.match(failed.detail(), /Inject · No new turn/);
	assert.ok(failed.key("\x1b"));
	assert.equal(failed.view.editing(), false);
	assert.equal(failed.view.visible(), true);
	assert.equal(failed.sends.length, 1);
	assert.deepEqual(failed.sends[0], { alias: "reviewer-1", message: "保留草稿", mode: "inject" });
	assert.match(failed.detail(), /history row/);
});

test("Esc cancels inject editing without sending and keeps detail focus", () => {
	const f = createFixture([agent("worker-1", "worker", "running")]);
	f.history.set("worker-1", [{ text: "history row" } as ActivityLine]);
	f.openDetail("worker-1");
	assert.ok(f.key("i"));
	assert.ok(f.key("取消的内容"));
	assert.match(f.detail(), /取消的内容/);
	assert.ok(f.key("\x1b"));
	assert.equal(f.view.editing(), false);
	assert.equal(f.view.visible(), true);
	assert.equal(f.sends.length, 0);
	assert.match(f.detail(), /history row/);
});

test("Inject on a stopped agent reports the unavailable error instead of faking success", async () => {
	const stopped = Object.assign(agent("worker-1", "worker", "offline"), { stopped: true });
	const f = createFixture([stopped]);
	f.setSend(async () => {
		throw Error("SUBAGENT_UNAVAILABLE: Agent unavailable.");
	});
	f.openDetail("worker-1");
	assert.match(f.detail(), /offline · stopped/);
	assert.ok(f.key("i"));
	assert.ok(f.key("停止后注入"));
	assert.ok(f.key("\r"));
	await flush();
	assert.deepEqual(f.sends, [{ alias: "worker-1", message: "停止后注入", mode: "inject" }]);
	assert.match(f.notes.at(-1) ?? "", /Inject failed: SUBAGENT_UNAVAILABLE/);
	assert.equal(f.view.editing(), true);
	assert.match(f.detail(), /停止后注入/);
});

test("While editing, s/i/n are composer characters, not stop, inject, or start shortcuts", async () => {
	const f = createFixture([agent("worker-1", "worker", "running")]);
	f.openDetail("worker-1");
	assert.ok(f.key("m"));
	assert.ok(f.key("s"));
	assert.ok(f.key("i"));
	assert.ok(f.key("n"));
	assert.match(f.detail(), /sin/);
	assert.equal(f.view.editing(), true);
	assert.equal(f.stops.length, 0);
	assert.equal(f.starts.length, 0);
	assert.equal(f.sends.length, 0);
	assert.ok(f.key("\r"));
	await flush();
	assert.deepEqual(f.sends, [{ alias: "worker-1", message: "sin", mode: "followup" }]);
});

test("Closing the sidebar or switching panels drops start input and restores the main draft and focus", () => {
	const root = mkdtempSync(join(tmpdir(), "a12-agent-panel-"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	try {
		const f = createFixture();
		const sidebar = createSidebar(
			() => ({}) as never,
			() => "",
			() => false,
			{ agentDir, agentPanel: () => f.panel },
		);
		const mainEditor = { draft: "main draft" };
		let focused: unknown = mainEditor;
		const tui = {
			terminal: { columns: 80, rows: 24 },
			mode: "regular",
			setFocus(component: unknown) {
				focused = component;
			},
			getFocusedComponent() {
				return focused;
			},
			requestRender() {},
		};
		let compact: { render(width: number): string[]; handleInput?(data: string): void } | undefined;
		sidebar.viewport({ invalidate() {}, render: () => [] }, tui as never, theme, (component) => {
			compact = component as never;
		});
		assert.ok(compact);
		const panelCompact = compact;
		const frame = () => stripVTControlCharacters(panelCompact.render(80).join("\n"));
		assert.ok(sidebar.focus("subagents"));
		assert.notEqual(focused, mainEditor);
		frame();
		assert.ok(panelCompact.handleInput);
		panelCompact.handleInput("n");
		panelCompact.handleInput("面板输入");
		assert.match(frame(), /Start agent/);
		assert.match(frame(), /面板输入/);
		assert.equal(f.starts.length, 0);
		// Cancelling start returns keyboard ownership to the main editor.
		panelCompact.handleInput("\x1b");
		assert.equal(focused, mainEditor);
		assert.equal(mainEditor.draft, "main draft");
		assert.equal(f.starts.length, 0);
		assert.doesNotMatch(frame(), /Start agent|面板输入/);

		assert.ok(sidebar.focus("subagents"));
		frame();
		panelCompact.handleInput("n");
		panelCompact.handleInput("关闭前");
		assert.match(frame(), /Start agent/);
		sidebar.toggle();
		assert.equal(focused, mainEditor);
		assert.equal(mainEditor.draft, "main draft");
		assert.equal(f.starts.length, 0);
		assert.ok(sidebar.focus("subagents"));
		assert.doesNotMatch(frame(), /Start agent|关闭前/);

		assert.ok(sidebar.focus("subagents"));
		frame();
		panelCompact.handleInput("n");
		panelCompact.handleInput("切面板前");
		assert.match(frame(), /Start agent/);
		assert.ok(sidebar.focus("context"));
		assert.equal(f.starts.length, 0);
		assert.ok(sidebar.focus("subagents"));
		assert.doesNotMatch(frame(), /Start agent|切面板前/);
		sidebar.restoreEditor();
		assert.equal(focused, mainEditor);
		assert.equal(mainEditor.draft, "main draft");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
