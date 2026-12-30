// Synthetic tests for the migrated Discuss panel.
// All fixtures live under the repo-local .tmp directory; no real home,
// network, or legacy plugin paths are touched.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { defaultConfig, saveConfig } from "@physgo/subagents";
import { DiscussPanel, type DiscussPanelDeps, type DiscussThreadSummary } from "../src/subagent-discuss-panel.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TEST_ROOT = path.join(REPO_ROOT, ".tmp", `ui-tests-${process.pid}`);
const ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[@-_])/g;

after(() => {
	rmSync(TEST_ROOT, { recursive: true, force: true });
});

function makeFixture(prefix: string): { base: string; workspace: string; agent: string } {
	mkdirSync(TEST_ROOT, { recursive: true });
	const base = mkdtempSync(path.join(TEST_ROOT, prefix));
	const workspace = path.join(base, "workspace");
	const agent = path.join(base, "agent");
	mkdirSync(workspace, { recursive: true });
	mkdirSync(agent, { recursive: true });
	return { base, workspace, agent };
}

function cleanupFixture(fx: { base: string }): void {
	rmSync(fx.base, { recursive: true, force: true });
}

function stripAnsi(text: string): string {
	return text.replace(ANSI_RE, "");
}

function writeJsonl(filePath: string, entries: readonly unknown[]): void {
	writeFileSync(filePath, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
}

function writeSession(filePath: string, text: string, cwd: string): void {
	writeJsonl(filePath, [
		{ type: "session", version: 3, id: "sub-1", timestamp: new Date().toISOString(), cwd },
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: new Date().toISOString(),
			message: { role: "user", content: [{ type: "text", text }], timestamp: 1 },
		},
		{
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: new Date().toISOString(),
			message: {
				role: "assistant",
				content: [{ type: "text", text: "ASSISTANT_REPLY" }],
				stopReason: "stop",
				timestamp: 2,
			},
		},
	]);
}

const plainTheme = {
	fg: (_color: string, text: string) => String(text),
	bg: (_color: string, text: string) => String(text),
	bold: (text: string) => String(text),
	dim: (text: string) => String(text),
	appearance: "dark",
	getColorMode: () => "truecolor",
} as unknown as Theme;

const viewContext = { width: 50, height: 20, theme: plainTheme, focused: true };

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 8; i++) await Promise.resolve();
}

function editorText(panel: DiscussPanel): string {
	return (panel as unknown as { editor: { getText(): string } }).editor.getText();
}

function makeDeps(overrides: Partial<DiscussPanelDeps> & { agentDir: string; runtime: any; cwd: string }): {
	deps: DiscussPanelDeps;
	state: { notified: number; ratios: number[]; opened: Array<{ alias: string; categoryId: string }> };
} {
	const state = {
		notified: 0,
		ratios: [] as number[],
		opened: [] as Array<{ alias: string; categoryId: string }>,
	};
	const deps: DiscussPanelDeps = {
		getRuntime: () => overrides.runtime,
		getCtx: () => ({ cwd: overrides.cwd }),
		getAgentDir: () => overrides.agentDir,
		onSplitRatioChange: (ratio) => {
			state.ratios.push(ratio);
		},
		notify: () => {
			state.notified += 1;
		},
		onOpenContextCategory: (alias, categoryId) => {
			state.opened.push({ alias, categoryId });
		},
		...overrides,
	};
	return { deps, state };
}

test("DiscussPanel: empty list, thread cards, click/keyboard open, drafts, composer send and return handling", async () => {
	const fx = makeFixture("discuss-panel-");
	try {
		const cfg = defaultConfig();
		cfg.ui.discussSplitRatio = 0.3;
		assert.equal(saveConfig(fx.agent, cfg).ok, true);
		const session1 = path.join(fx.workspace, "d1.jsonl");
		const session2 = path.join(fx.workspace, "d2.jsonl");
		writeSession(session1, "DISCUSS_ONE_MSG", fx.workspace);
		writeSession(session2, "DISCUSS_TWO_MSG", fx.workspace);

		const threads: DiscussThreadSummary[] = [];
		const calls: Array<{ params: any; context: any; source: any }> = [];
		let injected: string | null = null;
		let followUpResult: any = { status: "started", alias: "discuss-1" };
		const runtime = {
			discussThreads: () => threads,
			async sendMessage(params: any, context: any, source: any) {
				calls.push({ params, context, source });
				if (params.mode === "interrupt") return { status: "interrupted", alias: params.to };
				return followUpResult;
			},
			injectDiscussToMain(alias: string) {
				injected = alias;
				return { ok: true, alias, messageId: "m-inj" };
			},
		};
		const { deps, state } = makeDeps({ agentDir: fx.agent, runtime, cwd: fx.workspace });
		const panel = new DiscussPanel(deps);
		const ctx = viewContext;

		// Empty list hint.
		let lines = panel.render(ctx);
		assert.match(lines.join("\n"), /No Chat threads yet/);
		assert.match(lines.join("\n"), /Use \/chat new/);
		assert.equal(panel.footerStatus(), undefined);

		threads.push(
			{
				alias: "discuss-1",
				status: "idle",
				label: "side chat 1",
				route: { provider: "offline", model: "m", thinking: "high" },
				sessionFile: session1,
				sessionState: "materialized",
				context: { mode: "fork" },
				contextWindow: 32000,
				contextUsage: { tokens: 100, window: 32000, percent: 0.3, cacheHitRate: 98 },
			},
			{
				alias: "discuss-2",
				status: "offline",
				label: "side chat 2",
				route: { provider: "offline", model: "m", thinking: "high" },
				sessionFile: session2,
				sessionState: "materialized",
				context: { mode: "clean" },
			},
		);

		lines = panel.render(ctx);
		const listText = lines.join("\n");
		assert.match(listText, /Chat · 2 threads/);
		assert.match(listText, /Chat #1/);
		assert.match(listText, /Chat #2/);
		// Shared card format fields.
		assert.match(listText, /【Chat #1】 side chat 1/);
		assert.match(listText, /offline\/m · high/);
		assert.match(listText, /cache 98% · ctx 0\.3%/);
		assert.match(listText, /cache \? · ctx \?/);
		assert.match(listText, /Ready · fork/);
		assert.match(listText, /Offline · Resumable · clean/);
		assert.equal(panel.footerStatus(), "cache 98% | ctx 0.3%");
		assert.equal(/model\s+offline\/m/.test(listText), false);

		// Click a card row to open the thread.
		const row1 = lines.findIndex((line) => line.includes("Chat #1"));
		assert.ok(row1 > 0);
		assert.equal(panel.handleClick({ row: row1, x: 1 }, ctx), true);
		assert.equal(panel.getSelectedAlias(), "discuss-1");
		assert.equal(panel.isLowerOpen(), true);
		lines = panel.render(ctx);
		const opened = lines.join("\n");
		assert.match(opened, /● Chat/);
		assert.match(opened, /DISCUSS_ONE_MSG/);
		assert.match(opened, /ASSISTANT_REPLY/);
		assert.ok(lines.filter((line) => line.includes("─")).length >= 3, "editor frame borders render");

		// Composer input, cursor movement, and Enter send.
		const notifyBeforeSend = state.notified;
		panel.handleInput("h", ctx);
		panel.handleInput("i", ctx);
		assert.equal(panel.handleInput("\x1b[D", ctx), true, "left moves cursor when composer is non-empty");
		panel.handleInput("\r", ctx);
		await flushMicrotasks();
		const follow = calls.find((call) => call.params.mode === "followup");
		assert.ok(follow);
		assert.equal(follow.params.to, "discuss-1");
		assert.equal(follow.source, "main");
		assert.equal(follow.context.cwd, fx.workspace);
		assert.equal(follow.params.message, "hi");
		assert.equal(editorText(panel), "");
		assert.equal(panel.handleInput("\x1b[D", ctx), false, "empty composer lets the host switch panels");
		assert.ok(state.notified > notifyBeforeSend);

		// Rejected send keeps the text and surfaces the runtime error.
		followUpResult = { status: "rejected", error: "boom" };
		panel.handleInput("b", ctx);
		panel.handleInput("a", ctx);
		panel.handleInput("d", ctx);
		panel.handleInput("\r", ctx);
		await flushMicrotasks();
		assert.equal(editorText(panel), "bad");
		assert.match(panel.render(ctx).join("\n"), /Error: boom/);
		followUpResult = { status: "started", alias: "discuss-1" };
		panel.handleInput("\r", ctx);
		await flushMicrotasks();
		assert.equal(editorText(panel), "");

		// Draft per thread + layered Esc: conversation -> list -> draft restore.
		panel.handleInput("D", ctx);
		panel.handleInput("R", ctx);
		assert.equal(panel.handleInput("\x1b", ctx), true);
		assert.equal(panel.isLowerOpen(), false);
		assert.equal(panel.getLayer(), "conversation");
		assert.match(panel.footerHint(ctx), /Enter 打开/);
		assert.match(panel.footerHint(ctx), /← → 切换$/);
		lines = panel.render(ctx);
		const row2 = lines.findIndex((line) => line.includes("Chat #2"));
		assert.equal(panel.handleClick({ row: row2, x: 1 }, ctx), true);
		assert.match(panel.render(ctx).join("\n"), /DISCUSS_TWO_MSG/);
		assert.equal(panel.render(ctx).join("\n").includes("DR"), false, "draft is per-thread");
		assert.equal(editorText(panel), "");
		panel.handleInput("\x1b", ctx);
		assert.equal(panel.isLowerOpen(), false);

		// Keyboard list navigation only highlights; Enter opens and restores the draft.
		lines = panel.render(ctx);
		assert.equal(panel.getSelectedAlias(), "discuss-2");
		panel.handleInput("\x1b[A", ctx);
		assert.equal(panel.getSelectedAlias(), "discuss-2", "arrow keys only move list highlight");
		assert.equal(panel.handleInput("\r", ctx), true);
		assert.equal(panel.getSelectedAlias(), "discuss-1");
		assert.equal(panel.isLowerOpen(), true);
		assert.equal(editorText(panel), "DR");
		assert.match(panel.render(ctx).join("\n"), /DR/);

		// Alt+S inject, Alt+C context toggle, layered Esc.
		panel.handleInput("\x1bs", ctx);
		assert.equal(injected, "discuss-1");
		assert.match(panel.render(ctx).join("\n"), /↗/);
		const conversationHint = panel.footerHint(ctx);
		assert.match(conversationHint, /Alt\+X 打断/);
		assert.match(conversationHint, /Alt\+S 注入主对话/);
		assert.match(conversationHint, /Alt\+C Context/);
		assert.equal(panel.handleInput("\x1bc", ctx), true);
		assert.equal(panel.getLayer(), "context");
		lines = panel.render(ctx);
		assert.match(lines.join("\n"), /Context Usage/);
		assert.match(panel.footerHint(ctx), /Alt\+C\/Esc 返回对话/);
		assert.match(panel.footerHint(ctx), /Enter 打开内容/);

		// Context category keyboard selection + Enter and click open callbacks.
		panel.handleInput("\x1b[B", ctx);
		let contextLines = panel.render(ctx);
		assert.match(stripAnsi(contextLines.join("\n")), /→\s*■\s*Assistant messages/);
		panel.handleInput("\r", ctx);
		assert.deepEqual(state.opened.at(-1), { alias: "discuss-1", categoryId: "assistant-messages" });
		contextLines = panel.render(ctx);
		const userCategoryRow = contextLines.findIndex((line) => stripAnsi(line).includes("User messages"));
		assert.ok(userCategoryRow > 0);
		assert.equal(panel.handleClick({ row: userCategoryRow, x: 2 }, ctx), true);
		assert.deepEqual(state.opened.at(-1), { alias: "discuss-1", categoryId: "user-messages" });
		assert.equal(panel.handleInput("\x1b", ctx), true);
		assert.equal(panel.getLayer(), "conversation");
		assert.equal(panel.isLowerOpen(), true);

		// Alt+X interrupt with return value handling.
		assert.equal(panel.handleInput("\x1bx", ctx), true);
		await flushMicrotasks();
		assert.equal(
			calls.some((call) => call.params.mode === "interrupt" && call.params.to === "discuss-1"),
			true,
		);
		assert.match(stripAnsi(panel.render(ctx).join("\n")), /Chat #1 inte/);

		// Divider mouse drag previews and persists exactly once on release.
		const rendered = panel.render(ctx);
		const dividerRow = rendered.findIndex((line) => stripAnsi(line).includes("● Chat"));
		assert.ok(dividerRow > 1);
		const ratiosBefore = state.ratios.length;
		const notifyBeforeDrag = state.notified;
		const press = panel.handleMouse(
			{ type: "press", button: "left", screenY: 10 },
			{ row: dividerRow, width: ctx.width },
		);
		const drag = panel.handleMouse({ type: "drag", screenY: 15 }, { row: dividerRow, width: ctx.width });
		const release = panel.handleMouse({ type: "release", screenY: 15 }, { row: dividerRow, width: ctx.width });
		assert.equal(press?.handled, true);
		assert.equal(press?.capture, true);
		assert.equal(drag?.handled, true);
		assert.equal(release?.handled, true);
		assert.equal(state.ratios.length, ratiosBefore + 1, "split ratio is persisted once per release");
		assert.ok(state.ratios.at(-1)! > 0.3);
		assert.ok(state.notified > notifyBeforeDrag);
	} finally {
		cleanupFixture(fx);
	}
});

test("DiscussPanel: reads split ratio from explicit agentDir config and defaults when missing", () => {
	const fx = makeFixture("discuss-config-");
	try {
		const session = path.join(fx.workspace, "c1.jsonl");
		writeSession(session, "CONFIG_THREAD_MSG", fx.workspace);
		const threads: DiscussThreadSummary[] = [
			{
				alias: "discuss-1",
				status: "idle",
				route: { provider: "offline", model: "m", thinking: "high" },
				sessionFile: session,
				sessionState: "materialized",
				context: { mode: "clean" },
			},
		];
		const runtime = {
			discussThreads: () => threads,
			async sendMessage() {
				return { status: "started" };
			},
		};

		const configured = defaultConfig();
		configured.ui.discussSplitRatio = 0.6;
		configured.keybindings = { discussInterrupt: "alt+k", discussInject: "alt+j", discussContext: "alt+l" };
		assert.equal(saveConfig(fx.agent, configured).ok, true);
		const configuredPanelDeps = makeDeps({ agentDir: fx.agent, runtime, cwd: fx.workspace });
		const configuredPanel = new DiscussPanel(configuredPanelDeps.deps);
		configuredPanel.openThread("discuss-1");
		const lines = configuredPanel.render(viewContext);
		const dividerRow = lines.findIndex((line) => stripAnsi(line).includes("● Chat"));
		assert.ok(dividerRow > 1);
		assert.equal(
			configuredPanel.handleMouse(
				{ type: "press", button: "left", screenY: 10 },
				{ row: dividerRow, width: viewContext.width },
			)?.handled,
			true,
		);
		assert.equal(
			configuredPanel.handleMouse(
				{ type: "release", button: "left", screenY: 10 },
				{ row: dividerRow, width: viewContext.width },
			)?.handled,
			true,
		);
		assert.equal(configuredPanelDeps.state.ratios.length, 1);
		assert.equal(configuredPanelDeps.state.ratios[0], 0.6);
		const hint = configuredPanel.footerHint(viewContext);
		assert.match(hint, /Alt\+K 打断/);
		assert.match(hint, /Alt\+J 注入主对话/);
		assert.match(hint, /Alt\+L Context/);
		configuredPanel.resetSessionState();
		assert.equal(configuredPanel.getSelectedAlias(), undefined);
		assert.equal(editorText(configuredPanel), "");

		// No config file: loadConfig defaults discussSplitRatio to 0.3 via explicit agentDir.
		const missingAgentDir = path.join(fx.base, "empty-agent");
		mkdirSync(missingAgentDir, { recursive: true });
		const defaultPanelDeps = makeDeps({ agentDir: missingAgentDir, runtime, cwd: fx.workspace });
		const defaultPanel = new DiscussPanel(defaultPanelDeps.deps);
		defaultPanel.openThread("discuss-1");
		const defaultLines = defaultPanel.render(viewContext);
		const defaultDividerRow = defaultLines.findIndex((line) => stripAnsi(line).includes("● Chat"));
		assert.ok(defaultDividerRow > 1);
		defaultPanel.handleMouse(
			{ type: "press", button: "left", screenY: 10 },
			{ row: defaultDividerRow, width: viewContext.width },
		);
		defaultPanel.handleMouse(
			{ type: "release", button: "left", screenY: 10 },
			{ row: defaultDividerRow, width: viewContext.width },
		);
		assert.equal(defaultPanelDeps.state.ratios.length, 1);
		assert.equal(defaultPanelDeps.state.ratios[0], 0.3);
	} finally {
		cleanupFixture(fx);
	}
});

test("DiscussPanel: composer Up/Down browses per-thread history and restores draft", async () => {
	const fx = makeFixture("discuss-history-");
	try {
		const cfg = defaultConfig();
		assert.equal(saveConfig(fx.agent, cfg).ok, true);
		const session1 = path.join(fx.workspace, "h1.jsonl");
		const session2 = path.join(fx.workspace, "h2.jsonl");
		writeSession(session1, "HISTORY_ONE", fx.workspace);
		writeSession(session2, "HISTORY_TWO", fx.workspace);
		const threads: DiscussThreadSummary[] = [
			{
				alias: "discuss-1",
				status: "idle",
				route: { provider: "offline", model: "m", thinking: "high" },
				sessionFile: session1,
				sessionState: "materialized",
				context: { mode: "clean" },
			},
			{
				alias: "discuss-2",
				status: "idle",
				route: { provider: "offline", model: "m", thinking: "high" },
				sessionFile: session2,
				sessionState: "materialized",
				context: { mode: "clean" },
			},
		];
		const runtime = {
			discussThreads: () => threads,
			async sendMessage() {
				return { status: "started" };
			},
			injectDiscussToMain() {
				return { ok: true };
			},
		};
		const { deps } = makeDeps({ agentDir: fx.agent, runtime, cwd: fx.workspace });
		const panel = new DiscussPanel(deps);
		const ctx = viewContext;
		panel.openThread("discuss-1");
		panel.render(ctx);
		for (const ch of "first") panel.handleInput(ch, ctx);
		panel.handleInput("\r", ctx);
		await flushMicrotasks();
		for (const ch of "second") panel.handleInput(ch, ctx);
		panel.handleInput("\r", ctx);
		await flushMicrotasks();
		assert.equal(editorText(panel), "");

		// Up recalls newest, then older, then the thread's existing user turn.
		assert.equal(panel.handleInput("\x1b[A", ctx), true);
		assert.equal(editorText(panel), "second");
		assert.equal(panel.handleInput("\x1b[A", ctx), true);
		assert.equal(editorText(panel), "first");
		assert.equal(panel.handleInput("\x1b[A", ctx), true);
		assert.equal(editorText(panel), "HISTORY_ONE");
		assert.equal(panel.handleInput("\x1b[A", ctx), true);
		assert.equal(editorText(panel), "HISTORY_ONE");

		// Down walks forward and restores the original draft at the end.
		assert.equal(panel.handleInput("\x1b[B", ctx), true);
		assert.equal(editorText(panel), "first");
		assert.equal(panel.handleInput("\x1b[B", ctx), true);
		assert.equal(editorText(panel), "second");
		assert.equal(panel.handleInput("\x1b[B", ctx), true);
		assert.equal(editorText(panel), "");

		// Typed draft: first Up moves cursor to line start; next Up starts browsing.
		for (const ch of "draft") panel.handleInput(ch, ctx);
		assert.equal(panel.handleInput("\x1b[A", ctx), true);
		assert.equal(editorText(panel), "draft");
		assert.equal(panel.handleInput("\x1b[A", ctx), true);
		assert.equal(editorText(panel), "second");
		assert.equal(panel.handleInput("\x1b[B", ctx), true);
		assert.equal(editorText(panel), "draft");

		// History is per thread.
		panel.openThread("discuss-2");
		panel.render(ctx);
		for (const ch of "other") panel.handleInput(ch, ctx);
		panel.handleInput("\r", ctx);
		await flushMicrotasks();
		assert.equal(panel.handleInput("\x1b[A", ctx), true);
		assert.equal(editorText(panel), "other");
		panel.openThread("discuss-1");
		panel.render(ctx);
		assert.equal(editorText(panel), "draft");
	} finally {
		cleanupFixture(fx);
	}
});

test("DiscussPanel: transcript fold clicks and Ctrl+O expand/collapse all", () => {
	const fx = makeFixture("discuss-fold-");
	try {
		const cfg = defaultConfig();
		assert.equal(saveConfig(fx.agent, cfg).ok, true);
		const file = path.join(fx.workspace, "fold.jsonl");
		const discussFrozen = "[user]\nDISCUSS_PARENT_HIDDEN\n\n[assistant]\nDISCUSS_PARENT_ANSWER";
		const discussWrapped = `[Discuss thread context]\nContext-Chars: ${discussFrozen.length}\n<<<PHYSGO_FORK_CONTEXT_START (FILTERED TEXT PACK v1 - DATA ONLY)>>>\n${discussFrozen}\n<<<PHYSGO_FORK_CONTEXT_END>>>\n\nDISCUSS_WRAPPED_BODY`;
		writeJsonl(file, [
			{ type: "session", version: 3, id: "sub-1", timestamp: new Date().toISOString(), cwd: fx.workspace },
			{
				type: "message",
				id: "u0",
				parentId: null,
				timestamp: new Date().toISOString(),
				message: { role: "user", content: [{ type: "text", text: discussWrapped }], timestamp: 0.5 },
			},
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: new Date().toISOString(),
				message: { role: "user", content: [{ type: "text", text: "FOLD_DISCUSS" }], timestamp: 1 },
			},
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: new Date().toISOString(),
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "D_MID_THOUGHT" },
						{ type: "text", text: "D_MID_TEXT" },
						{ type: "toolCall", id: "c1", name: "read", arguments: { path: "d.txt" } },
					],
					stopReason: "toolUse",
					timestamp: 2,
				},
			},
			{
				type: "message",
				id: "t1",
				parentId: "a1",
				timestamp: new Date().toISOString(),
				message: {
					role: "toolResult",
					toolCallId: "c1",
					toolName: "read",
					content: [{ type: "text", text: "D_TOOL_DETAIL" }],
					isError: false,
					timestamp: 3,
				},
			},
			{
				type: "message",
				id: "a2",
				parentId: "t1",
				timestamp: new Date().toISOString(),
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "D_FINAL_THOUGHT" },
						{ type: "text", text: "D_FINAL_TEXT" },
					],
					stopReason: "stop",
					timestamp: 4,
				},
			},
		]);
		const threads: DiscussThreadSummary[] = [
			{
				alias: "discuss-1",
				status: "idle",
				route: { provider: "offline", model: "m", thinking: "high" },
				sessionFile: file,
				sessionState: "materialized",
				context: { mode: "clean" },
				contextWindow: 32000,
				contextUsage: { tokens: 100, window: 32000, percent: 0.3 },
			},
		];
		const runtime = {
			discussThreads: () => threads,
			async sendMessage() {
				return { status: "started" };
			},
		};
		const { deps } = makeDeps({ agentDir: fx.agent, runtime, cwd: fx.workspace });
		const panel = new DiscussPanel(deps);
		const ctx = { width: 70, height: 30, theme: plainTheme, focused: true };
		panel.openThread("discuss-1");
		let lines = panel.render(ctx);
		let text = stripAnsi(lines.join("\n"));
		assert.match(text, /● Context · fork · 1 completed turn/);
		assert.match(text, /DISCUSS_WRAPPED_BODY/);
		assert.equal(text.includes("DISCUSS_PARENT_HIDDEN"), false);
		const contextRow = lines.findIndex((line) => stripAnsi(line).includes("● Context · fork"));
		assert.ok(contextRow >= 0);
		assert.equal(panel.handleClick({ row: contextRow, x: 1 }, ctx), true);
		assert.equal(panel.handleInput("\x1b[5~", ctx), true);
		text = stripAnsi(panel.render(ctx).join("\n"));
		assert.match(text, /DISCUSS_PARENT_HIDDEN/);
		assert.match(text, /DISCUSS_PARENT_ANSWER/);
		assert.equal(panel.handleInput("\x1b[6~", ctx), true);
		lines = panel.render(ctx);
		text = stripAnsi(lines.join("\n"));
		assert.match(text, /● Process/);
		assert.match(text, /D_FINAL_TEXT/);
		assert.equal(text.includes("D_MID_TEXT"), false);
		const groupRow = lines.findIndex((line) => stripAnsi(line).includes("● Process"));
		assert.ok(groupRow >= 0);
		assert.equal(panel.handleClick({ row: groupRow, x: 1 }, ctx), true);
		text = stripAnsi(panel.render(ctx).join("\n"));
		assert.match(text, /D_MID_TEXT/);
		lines = panel.render(ctx);
		const thinkRow = lines.findLastIndex((line) => stripAnsi(line).includes("● Thinking"));
		assert.ok(thinkRow >= 0);
		assert.equal(panel.handleClick({ row: thinkRow, x: 1 }, ctx), true);
		text = stripAnsi(panel.render(ctx).join("\n"));
		assert.match(text, /D_FINAL_THOUGHT/);
		assert.equal(panel.handleInput("\x0f", ctx), true);
		text = stripAnsi(panel.render(ctx).join("\n"));
		assert.match(text, /D_MID_THOUGHT/);
		assert.match(text, /D_MID_TEXT/);
		assert.match(text, /D_TOOL_DETAIL/);
		assert.match(text, /D_FINAL_THOUGHT/);
		assert.equal(panel.handleInput("\x0f", ctx), true);
		text = stripAnsi(panel.render(ctx).join("\n"));
		assert.equal(text.includes("D_MID_THOUGHT"), false);
		assert.equal(text.includes("D_MID_TEXT"), false);
		assert.equal(text.includes("D_TOOL_DETAIL"), false);
		assert.equal(text.includes("D_FINAL_THOUGHT"), false);
		assert.match(text, /D_FINAL_TEXT/);
	} finally {
		cleanupFixture(fx);
	}
});

test("DiscussPanel: jump-to-latest, wheel magnitude, scrollbar thumb drag and list scroll independence", () => {
	const fx = makeFixture("discuss-scroll-");
	try {
		const cfg = defaultConfig();
		cfg.ui.discussSplitRatio = 0.3;
		assert.equal(saveConfig(fx.agent, cfg).ok, true);
		const file = path.join(fx.workspace, "long.jsonl");
		const entries: unknown[] = [
			{ type: "session", version: 3, id: "sub-1", timestamp: new Date().toISOString(), cwd: fx.workspace },
		];
		for (let i = 0; i < 40; i++) {
			entries.push({
				type: "message",
				id: `u${i}`,
				parentId: i ? `u${i - 1}` : null,
				timestamp: new Date().toISOString(),
				message: {
					role: "user",
					content: [{ type: "text", text: `SCROLL_LINE_${String(i).padStart(2, "0")}` }],
					timestamp: i + 1,
				},
			});
		}
		entries.push({
			type: "message",
			id: "a1",
			parentId: "u39",
			timestamp: new Date().toISOString(),
			message: {
				role: "assistant",
				content: [{ type: "text", text: "SCROLL_LATEST_REPLY" }],
				stopReason: "stop",
				timestamp: 99,
			},
		});
		writeJsonl(file, entries);
		const threads: DiscussThreadSummary[] = [
			{
				alias: "discuss-1",
				status: "idle",
				label: "side chat 1",
				route: { provider: "offline", model: "m", thinking: "high" },
				sessionFile: file,
				sessionState: "materialized",
				context: { mode: "clean" },
				contextWindow: 1_000_000,
				contextUsage: { tokens: 190_000, window: 1_000_000, percent: 19, cacheHitRate: 98 },
			},
			...([2, 3, 4] as const).map((n) => ({
				alias: `discuss-${n}`,
				status: "idle" as const,
				label: `side chat ${n}`,
				route: { provider: "offline", model: `m${n}`, thinking: "high" },
				sessionFile: undefined,
				sessionState: "registered",
				context: { mode: "clean" },
				contextWindow: 32000,
				contextUsage: { tokens: 100, window: 32000, percent: 0.3 },
				elapsedMs: null,
			})),
		];
		const runtime = {
			discussThreads: () => threads,
			async sendMessage() {
				return { status: "started" };
			},
		};
		const makePanel = () => {
			const { deps } = makeDeps({ agentDir: fx.agent, runtime, cwd: fx.workspace });
			return new DiscussPanel(deps);
		};
		const ctx = { width: 60, height: 18, theme: plainTheme, focused: true };

		// Rightmost scrollbar column clicks must not activate a card row.
		const listPanel = makePanel();
		const listLines = listPanel.render(ctx);
		const listAliasRow = listLines.findIndex((line) => stripAnsi(line).includes("Chat #1"));
		assert.ok(listAliasRow >= 0);
		assert.equal(listPanel.handleClick({ row: listAliasRow, x: 59 }, ctx), false);
		assert.equal(listPanel.getSelectedAlias(), undefined);
		assert.equal(listPanel.handleClick({ row: listAliasRow, x: 1 }, ctx), true);

		// Open thread, verify frame and footer summary, then scroll up for jump button.
		const panel = makePanel();
		panel.openThread("discuss-1");
		let lines = panel.render(ctx);
		let text = stripAnsi(lines.join("\n"));
		assert.match(text, /SCROLL_LATEST_REPLY/);
		assert.match(text, /╭─+╮/);
		assert.match(text, /╰─+╯/);
		assert.equal(panel.footerStatus(), "cache 98% | ctx 19%");
		assert.equal(text.includes("Jump to latest"), false);
		assert.equal(panel.handleInput("\x1b[5~", ctx), true);
		lines = panel.render(ctx);
		text = stripAnsi(lines.join("\n"));
		const buttonRow = lines.findIndex((line) => stripAnsi(line).includes("Jump to latest"));
		assert.ok(buttonRow >= 0);
		assert.equal(text.includes("SCROLL_LATEST_REPLY"), false);
		assert.equal(panel.handleClick({ row: buttonRow, x: 32 }, ctx), true);
		assert.match(stripAnsi(panel.render(ctx).join("\n")), /SCROLL_LATEST_REPLY/);

		// Wheel magnitude changes scroll distance; thumb drag reaches older content.
		const rightChar = (line: string) => stripAnsi(line).slice(-1);
		const panel1 = makePanel();
		panel1.openThread("discuss-1");
		let p1Lines = panel1.render(ctx);
		const transcriptRow = p1Lines.findIndex((line) => stripAnsi(line).includes("SCROLL_LATEST_REPLY"));
		assert.ok(transcriptRow > 0);
		panel1.handleMouse({ type: "wheel", wheelDelta: -3 }, { row: transcriptRow, width: 60 });
		const wheel3 = panel1.render(ctx).join("\n");
		assert.match(stripAnsi(wheel3), /Jump to latest message/);
		const panel2 = makePanel();
		panel2.openThread("discuss-1");
		panel2.render(ctx);
		panel2.handleMouse({ type: "wheel", wheelDelta: -1 }, { row: transcriptRow, width: 60 });
		const wheel1 = panel2.render(ctx).join("\n");
		assert.notEqual(wheel3, wheel1);

		const panel3 = makePanel();
		panel3.openThread("discuss-1");
		p1Lines = panel3.render(ctx);
		const thumbRows: number[] = [];
		for (let r = 0; r < p1Lines.length; r++) {
			const right = rightChar(p1Lines[r]!);
			if (right === "┃" || right === "█") thumbRows.push(r);
		}
		assert.ok(thumbRows.length > 0, "scrollbar thumb renders when transcript overflows");
		const grabRow = thumbRows[thumbRows.length - 1]!;
		assert.equal(
			panel3.handleMouse({ type: "press", button: "left", x: 59, screenY: 100 }, { row: grabRow, width: 60 })
				?.handled,
			true,
		);
		assert.equal(
			panel3.handleMouse({ type: "drag", x: 59, screenY: 70 }, { row: grabRow, width: 60 })?.handled,
			true,
		);
		const draggedText = stripAnsi(panel3.render(ctx).join("\n"));
		assert.match(draggedText, /Jump to latest message/);
		assert.equal(draggedText.includes("SCROLL_LATEST_REPLY"), false);
		assert.equal(
			panel3.handleMouse({ type: "release", button: "left", x: 59, screenY: 70 }, { row: grabRow, width: 60 })
				?.handled,
			true,
		);

		// List scroll is independent: selected card is not force-revealed on each render.
		const scrollPanel = makePanel();
		scrollPanel.openThread("discuss-1");
		lines = scrollPanel.render(ctx);
		assert.equal(lines.filter((line) => stripAnsi(line).includes("【Chat #1】")).length, 1);
		scrollPanel.handleMouse({ type: "wheel", wheelDelta: 9 }, { row: 3, width: 60 });
		lines = scrollPanel.render(ctx);
		text = stripAnsi(lines.join("\n"));
		assert.equal(text.includes("【Chat #1】"), false);
		assert.match(text, /【Chat #[234]】/);
		assert.equal(stripAnsi(scrollPanel.render(ctx).join("\n")), text);
	} finally {
		cleanupFixture(fx);
	}
});
