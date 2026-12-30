import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters as plain } from "node:util";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
	AssistantMessageComponent,
	getMarkdownTheme,
	initTheme,
	loadThemeFromPath,
	Theme,
	ThinkingBlockComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { TuiAltScreen, visibleWidth } from "@earendil-works/pi-tui";
import { type ActivityLine, AgentActivity, type SubagentHostEvent } from "@physgo/subagents";
import { createRuntimeHost } from "../src/host.ts";
import { createAgentSection } from "../src/interactive/agent-panel.ts";
import { createDiscussionViewport } from "../src/interactive/discussion-editor.ts";
import { createActivityTranscript, createDiscussionSection } from "../src/interactive/discussion-section.ts";
import { FakeTerminal, makeHarnessFixture } from "./fixtures/workflow-terminal.ts";

const roles = ["worker", "thinker", "reviewer", "codex"] as const;
const answer = (role: string) => `## Calibration

**Measured** photon energy · \`grid(12)\`

Source_${role}`;
test("all four agent roles and Discuss render the same rich assistant text and retain separate messages", async (t) => {
	initTheme("dark", false);
	const { hostOptions } = makeHarnessFixture(t);
	let emit: (event: SubagentHostEvent) => void = () => {};
	const starts: string[] = [];
	let approvals = 0;
	const host = await createRuntimeHost({
		...hostOptions,
		productTools: true,
		probeSandbox: () => ({ ok: false, message: "disabled" }),
		subagentsFeatureOptions: {
			gateContext: {
				mode: "tui",
				hasUI: true,
				ui: {
					async confirm() {
						approvals++;
						return true;
					},
				},
			},
		},
		subagentHost: {
			onEvent(listener) {
				emit = listener;
				return () => {};
			},
			async spawn({ alias, role }) {
				starts.push(role);
				return { alias, async send() {}, async stop() {} };
			},
		},
	});
	t.after(() => host.dispose());
	const panel = host.agentsPanel!;
	for (const role of roles) {
		const result = await host.runtime.executeTool("subagent", {
			role,
			task: `Question_${role}`,
			task_mode: "evidence",
			context_mode: "clean",
		});
		assert.notEqual(result.isError, true, JSON.stringify(result.content));
		const agent = panel.overview().agents.find((a) => a.role === role);
		assert.ok(agent);
		emit({ type: "assistant_progress", alias: agent.alias, text: `Checking_${role}` });
		emit({ type: "assistant_progress", alias: agent.alias, text: "Context_" + role, questionContext: true });
		emit({ type: "status", alias: agent.alias, status: "idle", summary: answer(role) });
	}
	const command = (text: string) => host.runtime.session.prompt(text, { origin: "direct-human" });
	await command("/chat new clean");
	await command("/chat send Question_discuss");
	emit({ type: "assistant_progress", alias: "discuss-1", text: "Checking_discuss" });
	emit({ type: "assistant_progress", alias: "discuss-1", text: "Context_discuss", streaming: true });
	emit({ type: "assistant_progress", alias: "discuss-1", text: "Context_discuss", questionContext: true });
	assert.equal(panel.details("discuss-1").filter((row) => row.streaming).length, 0);
	emit({ type: "status", alias: "discuss-1", status: "idle", summary: answer("discuss") });
	assert.deepEqual(starts, [...roles, "discuss"]);
	assert.equal(approvals, 1);
	const theme = {
		fg: (_: string, text: string) => text,
		bg: (name: string, text: string) => (name === "userMessageBg" ? `\x1b[48;5;23m${text}\x1b[49m` : text),
		bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
	} as Theme;
	const screen = { theme, width: 76, height: 36, focused: true };
	const tui = new TuiAltScreen(new FakeTerminal());
	const ui = createAgentSection(
		tui,
		theme,
		() => panel,
		() => true,
	);
	const discussion = createDiscussionSection(
		theme,
		() => panel,
		createDiscussionViewport(),
		() => ["Draft"],
		() => true,
		() => {},
		undefined,
		() => 0.2,
		() => {},
	);
	function verify(lines: string[], role: string) {
		const text = plain(lines.join("\n"));
		assert.ok(text.includes(`Question_${role}`), text);
		assert.ok(text.includes(`Source_${role}`), text);
		assert.equal(text.match(/Context_/g)?.length, 1, text);
		assert.ok(text.includes("Context_" + role), text);
		assert.match(text, /Process · text 1/);
		assert.doesNotMatch(text, /Checking_/);
		for (const other of [...roles, "discuss"])
			if (other !== role) assert.ok(!text.includes(`Source_${other}`) && !text.includes(`Question_${other}`));
		assert.match(text, /Calibration/);
		assert.match(text, /Measured photon energy · grid\(12\)/);
		assert.doesNotMatch(text, /\*\*Measured\*\*|`grid\(12\)`/);
		const line = (token: string) => lines.find((l) => plain(l).includes(token)) ?? "";
		assert.match(line("Question_"), /\x1b\[48;/);
		assert.doesNotMatch(text, /## Calibration/);
		assert.ok(bold.mock.calls.some((call) => call.arguments[0] === "Measured"));
		assert.ok(bold.mock.calls.some((call) => call.arguments[0] === "Calibration"));
		const md = getMarkdownTheme();
		assert.ok(line("Measured").includes(md.bold("Measured")));
		assert.ok(line("Measured").includes(md.code("grid(12)")));
		assert.ok(line("Calibration").includes(md.heading(md.bold("Calibration"))));
		bold.mock.resetCalls();
		return [line("Calibration"), line("Measured")].map((l) => plain(l).replace(/│/g, "").trim());
	}
	// Chalk omits bold ANSI outside a TTY. Observe the real formatter in both environments.
	const bold = t.mock.method(Theme.prototype, "bold");
	const all: string[][] = [];
	for (const role of [...roles, "worker"]) {
		const alias = panel.overview().agents.find((a) => a.role === role)!.alias;
		const row = ui.section.render(screen).findIndex((l) => plain(l).includes(alias));
		assert.ok(row >= 0);
		assert.ok(ui.section.handleClick?.({ row, x: 3 }, screen));
		const lines = ui.detail.render(screen.width);
		assert.ok(plain(lines.join("\n")).includes(`${role} · `));
		all.push(verify(lines, role));
		panel.toggleTools(alias);
		assert.ok(plain(ui.detail.render(screen.width).join("\n")).includes(`Checking_${role}`));
		panel.toggleTools(alias);
	}
	all.push(verify(discussion.render(screen), "discuss"));
	panel.toggleTools("discuss-1");
	assert.match(plain(discussion.render(screen).join("\n")), /Checking_discuss/);
	assert.doesNotMatch(panel.snapshot().discuss.join(" "), /Checking_/);
	for (const rows of all) assert.deepEqual(rows, all[0]);
});

test("Chat and worker Markdown match Main including margins and user colors after reflow", () => {
	initTheme("dark", false);
	const theme = loadThemeFromPath(
		fileURLToPath(new URL("../../coding-agent/src/modes/interactive/theme/dark.json", import.meta.url)),
	);
	const question = "12. 误差 **范围**\n13. 对比样本";
	const reply = "### 标定\n\n> 样本分析\n\n1. **单位**\n2. 计算\n\n~~~py\nprint(2 + 3)\n~~~";
	const mainUser = new UserMessageComponent(question);
	const mainReply = new AssistantMessageComponent(fauxAssistantMessage(reply));
	for (const worker of [true, false]) {
		const view = createActivityTranscript(theme, worker);
		const agent = { alias: worker ? "worker-1" : "discuss-1", status: "idle" };
		const entries: ActivityLine[] = [
			{ text: (worker ? "Task · " : "You · ") + question, speaker: "user" },
			{ text: `${worker ? "idle" : agent.alias} · ${reply}`, speaker: "assistant" },
		];
		for (const width of [48, 15, 48]) {
			const main = [...mainUser.render(width), ...mainReply.render(width)].map((line) =>
				line.replace(/\x1b\]133;[ABC]\x07/g, "").trimEnd(),
			);
			const rows = view.rows(entries, agent, width - 2);
			assert.equal(view.rows(entries, agent, width - 2), rows);
			assert.deepEqual(
				rows.map((row) => view.paint(row, width).trimEnd()),
				main,
			);
		}
		const bounded = view.rows(
			[{ text: "You · \x1b[31m Authorization: Bearer DEMO_EXAMPLE_SENSITIVE_VALUE" }],
			agent,
			16,
		);
		assert.doesNotMatch(plain(bounded.map((row) => row.line).join("")).replaceAll(" ", ""), /DEMO_EXAMPLE_SENSITIVE/);
	}
});

test("Chat and worker thinking dots align left of tools and only public summaries can be toggled", () => {
	initTheme("dark", false);
	const theme = loadThemeFromPath(
		fileURLToPath(new URL("../../coding-agent/src/modes/interactive/theme/dark.json", import.meta.url)),
	);
	const screen = { width: 46, height: 36, theme, focused: true };
	for (const worker of [true, false]) {
		const alias = worker ? "worker-1" : "discuss-1";
		const agent = {
			alias,
			status: "idle",
			role: "worker",
			contextMode: "clean",
			taskMode: "evidence",
			mode: "clean",
			route: { provider: "test", model: "local", thinking: "low" },
		};
		const history = new AgentActivity();
		history.push({
			count: 1,
			state: "ok",
			durationMs: 1560,
			publicSummary: `已核对 **单位**\n\n${"长摘要 ".repeat(185)}`,
		});
		history.push({ id: 2, name: "read", state: "ok" });
		history.push({ count: 1, state: "error" });
		history.push({ count: 1, state: "running" });
		const first = history.rows()[0]!;
		const toggled: number[] = [];
		const panel = {
			usage: () => undefined,
			overview: () => ({ agents: [agent] }),
			discussion: () => ({ open: alias, selected: alias, threads: [agent] }),
			contextVisible: () => false,
			isFocused: () => true,
			details: () => history.rows(),
			toggleTools: (_alias: string, id: number) => {
				toggled.push(id);
				history.toggle(id);
			},
		};
		const get = () => panel as never;
		const agents = createAgentSection(new TuiAltScreen(new FakeTerminal()), theme, get, () => true);
		if (worker) agents.section.handleInput!("\r", screen);
		const chat = createDiscussionSection(
			theme,
			get,
			createDiscussionViewport(),
			() => ["draft"],
			() => true,
			() => {},
			undefined,
			() => 0.2,
			() => {},
		);
		const frame = () => (worker ? agents.detail.render(screen.width) : chat.render(screen));
		const find = (token: string) => frame().findIndex((line) => plain(line).includes(token));
		const click = (token: string) => {
			const row = find(token);
			assert.ok(row >= 0, frame().map(plain).join("\n"));
			if (worker)
				agents.detail.handleMouse({
					type: "click",
					button: "left",
					x: 3,
					y: row,
					screenX: 3,
					screenY: row,
					width: screen.width,
					height: screen.height,
					shift: false,
					alt: false,
					ctrl: false,
				});
			else chat.handleClick!({ row, x: 3 }, screen);
		};
		const line = (token: string) => frame()[find(token)]!;
		click("Process");
		// Chat's scrollbar compositor resets color at the rail instead of after the title.
		const title = theme.fg("dim", "Thinking");
		assert.ok(line("1.6s").startsWith(`${theme.fg("success", "●")} ${title}`));
		assert.match(plain(line("1.6s")), /^● Thinking · 1.6s/);
		assert.equal(find("· error"), -1);
		assert.equal(find("No public summary"), -1);
		assert.ok(line("Process").startsWith(theme.fg("error", "●")));
		assert.ok(line("· running").startsWith(theme.fg("warning", "●")));
		assert.match(plain(line("● Read")), /^ ● Read/);
		assert.equal(find("已核对"), -1);
		click("· running");
		click("1.6s");
		assert.match(plain(line("已核对")), /^ 已核对 单位/);
		click("已核对");
		click("1.6s");
		assert.equal(find("已核对"), -1);
		assert.deepEqual(toggled, [first.thinkingCard!.process.id, first.toolId, first.toolId]);
		assert.ok(frame().every((line) => visibleWidth(line) <= screen.width));
	}
});

test("Chat and Subagents use main Thinking rows for streaming, timed fold and expansion", () => {
	initTheme("dark", false);
	const theme = loadThemeFromPath(
		fileURLToPath(new URL("../../coding-agent/src/modes/interactive/theme/dark.json", import.meta.url)),
	);
	const text = "First line\n**Units**\nLast visible line";
	for (const worker of [false, true]) {
		const view = createActivityTranscript(theme, worker);
		const history = new AgentActivity();
		for (const mode of ["live", "done", "open"]) {
			const streaming = mode === "live",
				expanded = mode === "open";
			const durationMs = streaming ? undefined : 1234;
			if (expanded) history.toggle(history.rows()[0]!.toolId);
			else history.push({ count: 1, state: streaming ? "running" : "ok", displayThinking: text, durationMs });
			for (const width of [24, 61]) {
				const main = new ThinkingBlockComponent({
					thinking: text,
					streaming,
					expanded,
					durationMs,
					markdownTheme: getMarkdownTheme(),
				});
				const rows = view
					.rows(history.rows(), { alias: worker ? "reviewer-1" : "discuss-1", status: "running" }, width - 2)
					.slice(1);
				assert.deepEqual(
					rows.map((row) => view.paint(row, width)),
					[...main.render(width)],
				);
				assert.ok(rows[0]?.toolId);
				assert.ok(rows.slice(1).every((row) => row.toolId === undefined));
			}
		}
	}
});

test("Chat and subagents preview and expand live outputs without saving them in receipts", () => {
	initTheme("dark", false);
	const theme = loadThemeFromPath(
		fileURLToPath(new URL("../../coding-agent/src/modes/interactive/theme/dark.json", import.meta.url)),
	);
	for (const worker of [false, true]) {
		const view = createActivityTranscript(theme, worker);
		const agent = { alias: worker ? "worker-1" : "discuss-1", status: "idle" };
		for (const outcome of ["answered", "interrupted"] as const) {
			const counts = new AgentActivity();
			counts.push({ count: 1, state: "ok" });
			counts.finish(outcome);
			const row = view.rows(counts.rows(), agent, 44).find((r) => r.line.includes("Process"))!;
			assert.equal(row.toolId, undefined);
			assert.ok(view.paint(row, 46).startsWith(theme.fg(outcome === "answered" ? "success" : "error", "●")));
		}
		const history = new AgentActivity();
		history.push({ count: 1, state: "ok" });
		history.push({ id: 1, name: "read", state: "running" });
		const live = view.rows(history.rows(), { ...agent, status: "running" }, 44);
		assert.ok(live.some((row) => row.line === "● Thinking" && row.toolId === undefined));
		assert.ok(live.some((row) => row.line === "● Read"));
		history.push({
			id: 1,
			name: "read",
			state: "ok",
			lines: 79,
			characters: 9493,
			displayOutput: "Public calibration\n" + "data row\n".repeat(77) + "TAIL_MEASUREMENT",
		});
		history.push({ id: 2, name: "bash", state: "error", displayOutput: "Missing column\nBearer ABCDEF123456" });
		history.push({ id: 3, name: "find", state: "ok", displayOutput: "figures/plot1.pdf\nfigures/plot2.pdf" });
		history.progress("old tail", true);
		const running = { ...agent, status: "running" };
		const oldRows = view.rows(history.rows(), running, 44);
		history.progress("new tail", true);
		const latest = view.rows(history.rows(), running, 44);
		assert.equal(latest[0], oldRows[0]);
		assert.match(plain(latest.at(-1)!.line), /new tail/);
		assert.doesNotMatch(plain(latest.map((r) => r.line).join("\n")), /old tail/);
		history.finish("answered");
		const render = () =>
			plain(
				view
					.rows(history.rows(), agent, 44)
					.map((row) => view.paint(row, 46))
					.join("\n"),
			);
		const first = render();
		assert.match(first, /Process .*tools 3 .*1 failed/);
		assert.doesNotMatch(first, /● (?:Bash|Read|Find)|Missing column|ABCDEF123456|TAIL_MEASUREMENT|plot2/);
		history.toggle(history.rows()[0]!.thinkingCard!.process.id);
		const peek = render();
		assert.match(peek, /Public calibration\s+data row\s+data row…/);
		assert.match(peek, /Missing column/);
		assert.match(peek, /figures\/plot1/);
		assert.doesNotMatch(peek, /No public summary|TAIL_MEASUREMENT|plot2/);
		history.toggle(1);
		history.toggle(2);
		const full = render();
		assert.match(full, /TAIL_MEASUREMENT/);
		assert.doesNotMatch(full, /ABCDEF123456|9493 chars/);
		history.toggle(history.rows()[0]!.thinkingCard!.process.id);
		assert.equal(render(), first);
		history.toggle(history.rows()[0]!.thinkingCard!.process.id);
		assert.equal(render(), full);
		assert.doesNotMatch(
			JSON.stringify(history.checkpoint()),
			/displayOutput|Public calibration|TAIL_MEASUREMENT|Missing column|figures/,
		);
	}
});

test("Process keeps public text, tool receipts and long answers visible after a recovered error", () => {
	initTheme("dark", false);
	const theme = loadThemeFromPath(
		fileURLToPath(new URL("../../coding-agent/src/modes/interactive/theme/dark.json", import.meta.url)),
	);
	for (const worker of [true, false]) {
		const view = createActivityTranscript(theme, worker);
		const agent = { alias: worker ? "worker-1" : "discuss-1", status: "idle", interrupted: false };
		const history = new AgentActivity();
		history.progress("TEMPORARY_PARTIAL", true);
		assert.ok(history.rows().some((row) => row.displayText === "TEMPORARY_PARTIAL"));
		assert.doesNotMatch(JSON.stringify(history.checkpoint()), /TEMPORARY_PARTIAL/);
		history.progress("Rechecking the sample\nAuthorization: Bearer DEMO_EXAMPLE_SENSITIVE_VALUE");
		history.push({ id: 1, name: "read", state: "error" });
		history.push({ id: 2, name: "read", state: "ok", characters: 217, lines: 14 });
		const result = `${"Calibration successful.\n".repeat(780)}\nTAIL_RESULT`;
		history.push(`${worker ? "idle" : agent.alias} · short`, "assistant", undefined, undefined, result);
		const render = () => view.rows(history.rows(), agent, 62).map((row) => view.paint(row, 64));
		const collapsed = render();
		const process = collapsed.find((line) => line.includes("Process"))!;
		assert.ok(process.startsWith(theme.fg("success", "●")));
		assert.match(plain(process), /Process · tools 2 · text 1 · 1 failed/);
		assert.match(plain(collapsed.join("\n")), /TAIL_RESULT/);
		assert.doesNotMatch(plain(collapsed.join("\n")), /Rechecking/);
		history.toggle();
		const body = plain(render().join("\n"));
		assert.match(body, /Rechecking the sample/);
		assert.doesNotMatch(body, /TEMPORARY_PARTIAL/);
		assert.match(body, /217 chars · 14 lines/);
		assert.doesNotMatch(body, /DEMO_EXAMPLE_SENSITIVE/);
		assert.doesNotMatch(JSON.stringify(history.checkpoint()), /Rechecking|TAIL_RESULT/);
		agent.interrupted = true;
		assert.ok(
			render()
				.find((line) => line.includes("Process"))!
				.startsWith(theme.fg("error", "●")),
		);
	}
});

test("A Chat interjection keeps all Process groups tied to their own final reply", () => {
	const theme = loadThemeFromPath(
		fileURLToPath(new URL("../../coding-agent/src/modes/interactive/theme/dark.json", import.meta.url)),
	);
	const view = createActivityTranscript(theme);
	const history = new AgentActivity();
	history.progress("Before the additional constraint");
	history.push("You · include units", "user");
	history.push({ id: 1, name: "read", state: "ok" });
	history.finish("answered");
	history.push("discuss-1 · 42 mm", "assistant");
	history.push("You · second sample", "user");
	history.push({ id: 2, name: "read", state: "ok" });
	history.finish("interrupted");
	const rows = view.rows(history.rows(), { alias: "discuss-1", status: "idle", interrupted: true }, 62);
	const dots = rows.filter((row) => row.line.startsWith("● Process")).map((row) => view.paint(row, 64));
	assert.equal(dots.length, 3);
	assert.ok(dots[0]!.startsWith(theme.fg("success", "●")));
	assert.ok(dots[1]!.startsWith(theme.fg("success", "●")));
	assert.ok(dots[2]!.startsWith(theme.fg("error", "●")));
});

test("Chat opens older messages on demand and restores the latest page without moving the draft", () => {
	const theme = loadThemeFromPath(
		fileURLToPath(new URL("../../coding-agent/src/modes/interactive/theme/dark.json", import.meta.url)),
	);
	const screen = { width: 46, height: 28, theme, focused: true };
	const alias = "discuss-1";
	let loads = 0;
	const panel = {
		usage: () => undefined,
		discussion: () => ({
			open: alias,
			selected: alias,
			threads: [
				{ alias, status: "idle", mode: "clean", route: { provider: "test", model: "fixture", thinking: "low" } },
			],
		}),
		contextVisible: () => false,
		details: () => [{ text: "You · latest sample", speaker: "user" }],
		earlierMessages: () => ({
			load() {
				loads++;
				return { rows: [{ text: "You · first sample", speaker: "user" }] };
			},
		}),
		isFocused: () => true,
	};
	const chat = createDiscussionSection(
		theme,
		() => panel as never,
		createDiscussionViewport(),
		() => ["unsent draft"],
		() => true,
		() => {},
		undefined,
		() => 0.2,
		() => {},
	);
	const frame = () => chat.render(screen).map(plain);
	const click = (token: string) => {
		const rows = frame();
		const row = rows.findIndex((line) => line.includes(token));
		assert.ok(row >= 0, rows.join("\n"));
		chat.handleClick!({ row, x: rows[row]!.indexOf(token) }, screen);
	};
	assert.match(frame().join("\n"), /Earlier[\s\S]*latest sample/);
	assert.equal(loads, 0);
	click("Earlier");
	assert.match(frame().join("\n"), /Newer[\s\S]*first sample[\s\S]*unsent draft/);
	assert.equal(loads, 1);
	click("Latest");
	assert.match(frame().join("\n"), /latest sample[\s\S]*unsent draft/);
});
