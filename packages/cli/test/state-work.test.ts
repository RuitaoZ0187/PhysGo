import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { SubagentHostEvent } from "@physgo/subagents";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { createStateSection } from "../src/interactive/state-section.ts";
import { createNativeTuiController } from "../src/native-tui.ts";
import { openProductSession } from "../src/session-lifecycle.ts";
import { materialSource, prepareSave, StateWork, saveAllowed, selectedMaterial } from "../src/state-work.ts";
import { makeFixture, optionalFeatures, snapshotTree } from "./fixtures/workflow-terminal.ts";

function turn(manager: SessionManager, work: StateWork, text: string) {
	work.start(text);
	manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
	manager.appendMessage(fauxAssistantMessage("test answer"));
	work.finish();
}
test("State selection isolates project, session, branches and paged work through restart", async (t) => {
	const fx = makeFixture(t),
		dir = fx.hostOptions.agentDir;
	const fresh = () => openProductSession(fx.hostOptions).manager;
	const a = fresh();
	const first = new StateWork(dir, a);
	assert.equal(first.snapshot.status, "ready", JSON.stringify(first.snapshot).slice(0, 300));
	assert.equal(first.count, 0);
	turn(a, first, "/wf-resume-work");
	assert.equal(first.count, 0);
	turn(a, first, "Which units?");
	assert.equal(first.color, "warning");
	const branch = a.getLeafId()!;
	turn(a, first, "same task 2");
	a.branch(branch);
	turn(a, first, "alternative 3");
	const b = fresh();
	const second = new StateWork(dir, b);
	assert.equal(second.count, 1);
	assert.equal(second.color, "error");
	turn(b, second, "本地研究 " + "𝜓".repeat(7000) + " 末尾");
	assert.equal(second.count, 2);
	const plan = second.begin(second.current());
	assert.equal(plan.ranges.length, 1);
	const request = { op: "save", payload: { merge: plan } };
	assert.match(saveAllowed(second, request, false)!, /Read each/);
	assert.throws(() => selectedMaterial(dir, fx.cwd, materialSource(plan, a.getSessionId()), 0));
	const source = materialSource(plan, b.getSessionId());
	let page = selectedMaterial(dir, fx.cwd, source, 0);
	assert.ok(page.next);
	let text = page.text;
	while (page.next) {
		page = selectedMaterial(dir, fx.cwd, source, page.next);
		text += page.text;
	}
	assert.match(text, /末尾/);
	assert.doesNotMatch(text, /Which units/);
	assert.equal(saveAllowed(second, request, false), undefined);
	assert.ok(saveAllowed(second, request, true));
	second.finish();
	assert.throws(() => selectedMaterial(dir, fx.cwd, source, 0));
	assert.equal(second.count, 2, "no confirmed receipt");
	const before = snapshotTree(fx.projectRoot);
	const review = async (work: StateWork, selected: boolean) =>
		prepareSave(
			work,
			"/wf-save-work " + (selected ? "--selected " : "") + "--no-change",
			{} as never,
			new AbortController().signal,
			() => {},
			async () => "Confirm reviewed ranges",
		);
	await review(second, false);
	assert.equal(second.count, 1);
	assert.equal(second.color, "error");
	const back = new StateWork(dir, a);
	assert.equal(back.count, 1);
	assert.equal(back.choices.length, 3, "Resume is not legacy work");
	assert.equal(back.current().length, 2);
	let command = "";
	const sidebar = createStateSection(
		() => back,
		(text) => {
			command = text;
		},
	);
	const frame = () =>
		sidebar.render({
			width: 72,
			height: 40,
			theme: { fg: (_: string, s: string) => s, bold: (s: string) => s },
			focused: true,
		});
	sidebar.handleInput("s");
	assert.equal(back.selected.size, 0, "opening multiple ranges must not add the current branch to Ignore");
	frame();
	sidebar.handleInput("\r");
	back.unseen.set("untracked", "Earlier conversation");
	assert.doesNotMatch(frame().join("\n"), /Unreviewed history|Review needed/);
	const open = (label: string) => {
		const row = frame().findIndex((s) => s.includes(label));
		assert.ok(row > 0 && sidebar.handleClick({ row, x: 3 }));
		return frame().join("\n");
	};
	const pending = open("1 unsaved session");
	assert.equal(pending.split("\n").filter((s) => s.includes("Current ·")).length, 1);
	assert.match(pending, /☐ Current · .*Which units/);
	assert.doesNotMatch(pending, /Earlier conversation|→|Part \d|ranges|UTC/);
	const picked = open("Current ·");
	assert.match(picked, /1 selected/);
	assert.deepEqual(back.selectedRanges(), back.pending);
	assert.equal(back.selected.size, 3);
	sidebar.handleInput(" ");
	assert.equal(back.selected.size, 0);
	open("Current ·");
	sidebar.openSessions(true);
	back.unseen.set("untracked", "Earlier conversation");
	const history = open("Unreviewed history");
	assert.match(history, /Earlier conversation/);
	assert.doesNotMatch(history, /Part 1|Which units/);
	assert.equal(back.selected.size, 3);
	assert.match(history, /1 selected/);
	back.selected.clear();
	back.unseen.clear();
	back.selected.add(back.choose(back.current()[0]!));
	await review(back, true);
	assert.equal(back.current().length, 1);
	assert.equal(back.pending.length, 2);
	back.selected.clear();
	for (const r of back.pending) back.selected.add(back.choose(r));
	await review(back, true);
	assert.equal(new StateWork(dir, b).count, 0);
	const empty = fresh();
	empty.appendThinkingLevelChange("high");
	back.open(true);
	assert.equal(back.older, false);
	const old = fresh();
	old.appendMessage({ role: "user", content: "older", timestamp: Date.now() });
	old.appendMessage(fauxAssistantMessage("legacy"));
	sidebar.handleInput("s");
	assert.match(frame().join("\n"), /Save Work · Saved/);
	assert.doesNotMatch(frame().join("\n"), /Unreviewed history|Review needed|Session .* UTC/);
	sidebar.openSessions(true);
	assert.ok(back.older);
	assert.deepEqual([...back.unseen.keys()], [old.getSessionId()]);
	assert.equal(back.count, 0);
	assert.equal(back.choices.length, 0);
	assert.match(open("Session "), /older/);
	assert.equal(back.count, 0);
	assert.equal(back.choices.length, 1);
	assert.equal(back.choices[0]!.legacy, true);
	assert.equal(back.selected.size, 0);
	sidebar.handleInput(" ");
	assert.equal(back.selected.size, 1);
	assert.match(sidebar.footerHint(), /I Ignore/);
	sidebar.handleInput("i");
	assert.equal(command, "/wf-save-work --selected --no-change");
	await prepareSave(
		back,
		command,
		{} as never,
		new AbortController().signal,
		() => {},
		async (title, choices) => {
			assert.match(title, /History .*older/);
			assert.ok(title.includes(old.getSessionId()));
			assert.equal(choices[0], "Cancel");
			return choices[0];
		},
	);
	assert.equal(back.selected.size, 1);
	assert.equal(back.choices.length, 1);
	await review(back, true);
	assert.equal(old.getBranch().length, 2);
	assert.equal(back.choices.length, 0);
	const reopened = new StateWork(dir, a);
	reopened.open(true);
	assert.equal(reopened.older, false);
	turn(a, back, "new work");
	assert.equal(back.current().length, 1);
	back.start("/wf-save-work");
	const fixed = back.begin(back.current());
	const fixedSource = materialSource(fixed, back.session);
	a.appendMessage({ role: "user", content: '<skill name="wf-save-work">test</skill>', timestamp: Date.now() });
	a.appendMessage({ role: "user", content: "late correction", timestamp: Date.now() });
	a.appendCustomMessageEntry("background-job", "late job result", true);
	back.observe();
	assert.doesNotMatch(selectedMaterial(dir, fx.cwd, fixedSource, 0).text, /late correction|late job/);
	assert.equal(back.current().length, 2);
	back.finish();
	const late = back.begin([back.current()[1]!]);
	assert.match(
		selectedMaterial(dir, fx.cwd, materialSource(late, back.session), 0).text,
		/late correction.*late job result/,
	);
	back.finish();
	a.appendMessage({
		role: "user",
		content: [{ type: "image", mimeType: "image/png", data: "AA==" }],
		timestamp: Date.now(),
	});
	back.observe();
	const pic = back.begin([back.current().at(-1)!]);
	assert.ok(selectedMaterial(dir, fx.cwd, materialSource(pic, back.session), 0).gaps);
	assert.match(saveAllowed(back, { op: "save", payload: { merge: pic } }, false)!, /Missing pages or attachments/);
	back.finish();
	assert.deepEqual(snapshotTree(fx.projectRoot), before);
	mkdirSync(join(fx.cwd, "PhysGo"));
	writeFileSync(join(fx.cwd, "PhysGo/state.json"), "{}");
	back.refresh();
	assert.equal(back.snapshot.status, "conflict");
	assert.equal(back.snapshot.entries.length, 0);
});
test("State UI orders tabs, opens saved data and preserves draft and file contents", async (t) => {
	const fx = makeFixture(t),
		terminal = new VirtualTerminal(180, 38);
	const file = join(fx.projectRoot, "state/state.json"),
		original = readFileSync(file, "utf8");
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		hostOverrides: { ...optionalFeatures, workflow: "local", combined: true },
		terminal,
		fauxReply: "synthetic result",
	});
	t.after(() => controller.stop());
	await controller.start();
	const key = (text: string) => terminal.sendInput(text);
	async function frame() {
		await controller.whenIdle();
		await new Promise((r) => setTimeout(r, 60));
		return (await terminal.flushAndGetViewport()).join("\n");
	}
	await frame();
	key("/state");
	key("\r");
	const opened = await frame();
	assert.match(opened, /State.*Chat.*Plan.*Subagents.*Context/);
	assert.match(opened, /Human Reminders[\s\S]*AI Understanding/);
	assert.match(opened, /Pending Todos/);
	key("\x1b");
	// A terminal can report motion even when the pointer stays inside one tab.
	const tabs = ["Chat", "Plan", "Subagents", "Context", "State"];
	for (const [i, title] of tabs.entries()) {
		const column = opened.split("\n")[0]!.indexOf(title) + 2;
		const end = column + (i % 2);
		key("\x1b[<0;" + column + ";1M");
		key("\x1b[<32;" + end + ";1M");
		key("\x1b[<0;" + end + ";1m");
	}
	assert.match(await frame(), /Save Work/);
	key("\x1b");
	key("draftABC");
	const before = await frame();
	const x = before.split("\n")[0]!.indexOf("State") + 2;
	key(`\x1b[<0;${x};1M`);
	key(`\x1b[<0;${x};1m`);
	await frame();
	for (let i = 0; i < 2; i++) key("\x1b[B");
	const selected = await frame();
	const lines = selected.split("\n");
	const heading = lines.findIndex((s) => s.includes("Key Results"));
	const result = lines.findIndex((s) => s.includes("Forward difference"));
	assert.ok(heading > 0, selected);
	assert.equal(result, heading + 2, selected);
	key(`\x1b[<0;${x + 4};${result + 1}M`);
	key(`\x1b[<0;${x + 4};${result + 1}m`);
	await frame();
	key("@");
	const after = await frame();
	assert.match(after, /draftABC/);
	assert.match(after, /saved reference/);
	key("\r");
	assert.match(await frame(), /synthetic result/);
	key("/wf-save-work --select");
	key("\r");
	const picker = await frame();
	assert.match(picker, /1 unsaved session/, picker);
	assert.match(picker, /☑ Current/, picker);
	assert.match(picker, /I Ignore/);
	assert.doesNotMatch(picker, /R Refresh/);
	const screen = picker.split("\n");
	const footer = screen.findIndex((line) => line.includes("I Ignore"));
	assert.ok(footer > 2);
	for (const line of screen.slice(footer - 2, footer)) assert.equal(line.slice(x).trim(), "", picker);
	key("w");
	assert.match(await frame(), /wf-save-work --selected/);
	key("\x15");
	key("/wf-save-work --select");
	key("\r");
	assert.match(await frame(), /☑ Current/);
	key("i");
	assert.match(await frame(), /wf-save-work --selected --no-change/);
	key("\r");
	await new Promise((r) => setTimeout(r, 100));
	assert.match((await terminal.flushAndGetViewport()).join("\n"), /Save Work · Ignore/);
	key("\x1b[B");
	key("\r");
	assert.match(await frame(), /Ignored · No project changes/);
	assert.equal(readFileSync(file, "utf8"), original);
});

test("Chat browsing stays private and completed file edits count toward Main", async (t) => {
	const fx = makeFixture(t);
	const terminal = new VirtualTerminal(174, 42);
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
				async spawn(request) {
					return { alias: request.alias, async send() {}, async stop() {} };
				},
			},
		},
	});
	t.after(() => controller.stop());
	await controller.start();
	const frame = async () => {
		await controller.whenIdle();
		await new Promise((r) => setTimeout(r, 60));
		return (await terminal.flushAndGetViewport()).join("\n");
	};
	await frame();
	terminal.sendInput("/chat new clean");
	terminal.sendInput("\r");
	await frame();
	terminal.sendInput("inspect");
	terminal.sendInput("\r");
	await frame();
	const alias = "discuss-1";
	emit({ type: "tool", alias, tool: { name: "read", id: 1, state: "ok" } });
	assert.doesNotMatch(await frame(), /State!/);
	const bash = (id: number, state: "running" | "ok" | "error") =>
		emit({ type: "tool", alias, tool: { name: "bash", id, state } });
	bash(2, "running");
	bash(2, "ok");
	terminal.sendInput("\x1b");
	await frame();
	terminal.sendInput("/state");
	terminal.sendInput("\r");
	assert.doesNotMatch(await frame(), /unsaved session/);
	bash(3, "running");
	writeFileSync(join(fx.cwd, "draft.tex"), "synthetic");
	await frame();
	bash(3, "error");
	assert.match(await frame(), /1 unsaved session/);
	for (let i = 0; i < 2; i++) emit({ type: "tool", alias, tool: { name: "edit", id: 4, state: "ok" } });
	emit({ type: "status", alias, status: "idle", summary: "private text" });
	const done = await frame();
	assert.doesNotMatch(done, /State!/);
	assert.match(done, /State\s*│ Chat/, done);
	terminal.sendInput("\x1b");
	await frame();
	terminal.sendInput("/state");
	terminal.sendInput("\r");
	const state = await frame();
	assert.match(state, /Save Work · Unsaved/);
	assert.match(state, /1 unsaved session/);
	assert.doesNotMatch(state, /private text/);
	const reopened = new StateWork(fx.hostOptions.agentDir, openProductSession(fx.hostOptions).manager);
	assert.equal(reopened.pending.length, 2);
	const plan = reopened.begin(reopened.pending);
	const page = selectedMaterial(fx.hostOptions.agentDir, fx.cwd, materialSource(plan, plan.ranges[0]!.session), 0);
	assert.match(page.text, /verify independently/i);
	assert.doesNotMatch(page.text, /private text|draft.tex/);
});

test("State wraps long mixed text and maps continuation clicks, navigation and quotes to one entry", (t) => {
	const fx = makeFixture(t);
	const work = new StateWork(fx.hostOptions.agentDir, openProductSession(fx.hostOptions).manager);
	const title = "检查温度 T=0.28 下拟合窗口与有限尺寸修正，比较两轮误差并检查漂移。".repeat(3) + "END";
	const first = {
		section: "results" as const,
		id: "r1",
		title,
		detail: "evidence-one",
		source: "saved",
		scope: "08",
		status: "verified",
		key: true,
	};
	work.snapshot = {
		...work.snapshot,
		phase: "08",
		entries: [first, { ...first, id: "r2", title: "Next", status: "unverified", detail: "evidence-two" }],
	};
	let quote = "";
	const panel = createStateSection(
		() => work,
		(text) => {
			quote = text;
		},
	);
	const plain = { fg: (_: string, s: string) => s, bold: (s: string) => s };
	const frame = (width: number) => panel.render({ width, height: 38, theme: plain, focused: true });
	const lines = frame(32);
	const end = lines.findIndex((line) => line.includes("END"));
	const start = lines.findIndex((line) => line.includes("检查温度"));
	assert.ok(start >= 0 && end > start + 1, lines.join("\n"));
	assert.match(lines[start - 2]!, /Key Results/);
	assert.equal(lines[start - 1]!.trim(), "");
	assert.equal(panel.handleClick({ row: start - 1, x: 5 }), false);
	const complete = (rows: string[], width: number) => {
		const from = rows.findIndex((line) => line.includes("检查温度"));
		const to = rows.findIndex((line) => line.includes("END"));
		assert.ok(from >= 0 && to >= from);
		const wrapped = rows.slice(from, to + 1);
		assert.ok(rows.every((line) => visibleWidth(line) <= width - 2));
		assert.equal(visibleWidth(rows[from - 2]!), width - 2);
		assert.equal(
			wrapped
				.map((line) => line.slice(4))
				.join("")
				.replace(/\s/g, ""),
			title.replace(/\s/g, ""),
		);
		return wrapped.length;
	};
	const narrowHeight = complete(lines, 32);
	assert.doesNotMatch(lines.join("\n"), /verified/i);
	assert.ok(
		lines.slice(start, end + 1).every((line) => line.trim()),
		"wrapped lines stay together",
	);
	assert.equal(lines[end + 1]!.trim(), "");
	assert.match(lines[end + 2]!, /Next/);
	assert.deepEqual(
		lines.slice(end + 3, end + 5).map((line) => line.trim()),
		["", ""],
	);
	assert.match(lines[end + 5]!, /Open Questions/);
	assert.equal(panel.handleClick({ row: end + 1, x: 5 }), false);
	assert.ok(panel.handleClick({ row: end, x: 5 }));
	assert.equal(frame(32).length, lines.length);
	assert.doesNotMatch(frame(32).join("\n"), /evidence-one|…/);
	panel.handleInput(" ");
	const wider = frame(58);
	assert.ok(complete(wider, 58) < narrowHeight);
	assert.equal(complete(frame(32), 32), narrowHeight);
	frame(58);
	panel.handleInput("\x1b[B");
	const next = frame(58);
	assert.match(next[panel.revealLine()!]!, /Next/);
	panel.handleInput("@");
	assert.equal(quote.match(/evidence-one/g)?.length, 1);
	assert.doesNotMatch(quote, /evidence-two/);
	work.unseen.set("legacy", "pending");
	work.snapshot = {
		...work.snapshot,
		phase: "08",
		entries: [
			{ ...first, key: false, recent: true, status: "provisional", title: "queue" },
			{ ...first, id: "r2", scope: "07", key: false, historical: true, status: "withdrawn", title: "old result" },
		],
	};
	const view = () => frame(58).join("\n");
	assert.match(view(), /Save Work · Saved/);
	assert.doesNotMatch(view(), /Unreviewed history/);
	work.includeHistory = true;
	assert.match(view(), /Save Work · Review needed/);
	assert.doesNotMatch(view(), /queue|old result/);
	panel.handleInput("v");
	assert.match(view(), /Recent Results[\s\S]*queue/);
	assert.doesNotMatch(view(), /old result|08 |provisional/);
	panel.handleInput("v");
	assert.match(view(), /All Results[\s\S]*07 withdrawn +old result/);
	work.snapshot = { ...work.snapshot, resultSelection: "legacy" };
	panel.handleInput("v");
	assert.match(view(), /Current Results[\s\S]*queue/);
	assert.doesNotMatch(view(), /Key Results|old result/);
	work.snapshot = {
		...work.snapshot,
		entries: [
			{
				...first,
				id: "Q1",
				section: "questions",
				title: "Compare the windows?",
				detail: "Compare the windows?",
				status: "open",
				relatedIds: ["08-03"],
			},
			{ ...first, id: "T1", section: "todos", title: "Recheck slope", status: "open", relatedIds: ["08-03"] },
			{ ...first, id: "T2", section: "todos", title: "Check units", status: "open" },
			{ ...first, id: "Q2", section: "questions", title: "Still stable?", status: "open" },
		],
	};
	work.refresh = () => {};
	const question = frame(58).findIndex((s) => s.includes("Compare the windows?"));
	assert.ok(question > 0 && panel.handleClick({ row: question, x: 4 }));
	const compact = frame(16).join("").replace(/\s/g, "");
	assert.match(compact, /Comparethewindows\?（08-03Discuss）/);
	assert.match(compact, /Recheckslope（08-03Plan）/);
	assert.match(view(), /Compare the windows\?（08-03 Discuss）/);
	assert.match(view(), /Recheck slope（08-03 Plan）/);
	assert.match(view(), /• Check units *$/m);
	assert.match(view(), /• Still stable\? *$/m);
	assert.doesNotMatch(panel.footerHint(), /D Discuss/);
	assert.equal(panel.handleInput("d"), false);
	assert.ok(panel.handleInput("@"));
	assert.match(quote, /Q1[\s\S]*Compare the windows/);
	assert.doesNotMatch(quote, /wf-discuss|08-03 Discuss/);
});

test("partial save retains unsaved fragments through a restart and never projects exclusions", async (t) => {
	const fx = makeFixture(t),
		dir = fx.hostOptions.agentDir,
		m = openProductSession(fx.hostOptions).manager;
	const first = new StateWork(dir, m);
	turn(m, first, "拟合 𝜓\n服务器测试\n修订论文");
	const run = (w: StateWork, cmd: string) =>
		prepareSave(
			w,
			"/wf-save-work " + cmd,
			{} as never,
			new AbortController().signal,
			() => {},
			async () => "Confirm selection",
		);
	await run(first, '--only "拟合 𝜓" --exclude "服务器测试"');
	const plan = first.batch!;
	const body = selectedMaterial(dir, fx.cwd, materialSource(plan, first.session), 0);
	assert.match(body.text, /拟合 𝜓/);
	assert.doesNotMatch(body.text, /服务器测试|修订论文|test answer/);
	assert.equal(saveAllowed(first, { op: "save", payload: { merge: plan } }, false), undefined);
	assert.equal(new StateWork(dir, m).count, 1);
	const marker = join(fx.projectRoot, "state/.workflow/pending.json");
	mkdirSync(join(fx.projectRoot, "state/.workflow"), { recursive: true });
	writeFileSync(marker, "{}");
	assert.match((await run(new StateWork(dir, m), "--no-change")) ?? "", /save_recover/);
	assert.equal(
		await run(new StateWork(dir, m), "--selected --no-change"),
		undefined,
		"Ignore must not prompt a model to recover",
	);
	assert.equal(new StateWork(dir, m).count, 1);
	renameSync(marker, marker + ".test");
	const path = join(dir, "save-work", first.project, plan.id);
	renameSync(path + ".pending", path + ".done");
	const reopened = new StateWork(dir, m);
	assert.equal(reopened.count, 1);
	await assert.rejects(run(reopened, '--only "拟合 𝜓"'), /unique/);
	const next = reopened.begin(reopened.current());
	const remainder = selectedMaterial(dir, fx.cwd, materialSource(next, first.session), 0);
	assert.match(remainder.text, /修订论文/);
	assert.doesNotMatch(remainder.text, /拟合|服务器测试/);
	const path2 = join(dir, "save-work", first.project, next.id);
	renameSync(path2 + ".pending", path2 + ".done");
	assert.equal(new StateWork(dir, m).count, 0);
});

test("Main can save readable history without workers, never crediting gaps or unread sessions", async (t) => {
	const fx = makeFixture(t),
		dir = fx.hostOptions.agentDir;
	const fresh = () => new StateWork(dir, openProductSession(fx.hostOptions).manager);
	const a = fresh();
	turn(a.manager, a, "readable work");
	a.start("image");
	a.manager.appendMessage({
		role: "user",
		content: [{ type: "image", mimeType: "image/png", data: "AA==" }],
		timestamp: Date.now(),
	});
	a.manager.appendMessage(fauxAssistantMessage("image answer"));
	a.finish();
	const run = (w: StateWork, signal = new AbortController().signal) => {
		for (const r of w.pending) w.selected.add(w.choose(r));
		return prepareSave(w, "/wf-save-work --selected", {} as never, signal, () => {});
	};
	const w = fresh();
	assert.match((await run(w)) ?? "", /Partial.*pending[\s\S]*Main 直接整理历史会话/);
	const plan = w.batch!;
	assert.equal(plan.ranges.length, 1);
	const req = { op: "save", payload: { merge: plan } };
	assert.match(saveAllowed(w, req, false)!, /Read each/);
	const page = selectedMaterial(dir, fx.cwd, materialSource(plan, a.session), 0);
	assert.equal(page.gaps, false);
	assert.match(page.text, /readable work/);
	assert.equal(saveAllowed(w, req, false), undefined);
	const b = fresh();
	turn(b.manager, b, "separate history");
	const multi = fresh();
	assert.equal(await run(multi, AbortSignal.abort()), undefined);
	assert.equal(multi.batch, undefined);
	const prompt = await run(multi);
	assert.equal(prompt?.match(/Main 直接整理历史会话/g)?.length, 2);
	const batch = multi.batch!;
	selectedMaterial(dir, fx.cwd, materialSource(batch, a.session), 0);
	assert.match(saveAllowed(multi, { op: "save", payload: { merge: batch } }, false)!, /Read each/);
	const path = join(dir, "save-work", w.project, plan.id);
	renameSync(path + ".pending", path + ".done");
	const pending = fresh().pending.filter((r) => r.session === a.session);
	assert.equal(pending.length, 1);
	assert.equal(pending[0]!.leaf, a.manager.getLeafId());
});

test("Save Work reuses current messages and requests only missing originals after compaction", async (t) => {
	const fx = makeFixture(t);
	const m = openProductSession(fx.hostOptions).manager;
	const dir = fx.hostOptions.agentDir;
	const w = new StateWork(dir, m);
	turn(m, w, "earlier correction: 0.05 s, withdrawn");
	w.start("logs");
	m.appendMessage({ role: "user", content: "只保留科研结论", timestamp: Date.now() });
	m.appendMessage({
		role: "toolResult",
		toolName: "bash",
		toolCallId: "large",
		timestamp: Date.now(),
		isError: false,
		content: [
			{ type: "text", text: "ps listing " + "x".repeat(2000) + "raw evidence" + "x".repeat(340000) + " end" },
		],
	});
	m.appendMessage(fauxAssistantMessage("Correction is provisional"));
	w.finish();
	turn(m, w, "recent logs " + "x".repeat(96000));
	const messages = m.buildSessionContext().messages;
	const run = (context: typeof messages) =>
		prepareSave(
			w,
			"/wf-save-work 只保存科研内容",
			{} as never,
			new AbortController().signal,
			() => {},
			undefined,
			context,
		);
	const prompt = await run(messages);
	assert.match(prompt!, /原文已在当前上下文/);
	assert.doesNotMatch(prompt!, /先调用 workflow_read op=save_work_snapshot|x{100}/);
	const request = () => ({ op: "save", payload: { merge: w.batch } });
	assert.equal(saveAllowed(w, request(), false), undefined);
	w.finish();
	const gap = await run(messages.slice(-2));
	assert.match(gap!, /:delta/);
	assert.match(saveAllowed(w, request(), false)!, /Read each/);
	const source = materialSource(w.batch!, w.session);
	const page = selectedMaterial(dir, fx.cwd, source + ":delta", 0);
	assert.equal(page.next, null);
	assert.match(page.text, /earlier correction: 0.05 s, withdrawn/);
	assert.doesNotMatch(page.text, /recent logs|raw evidence/);
	assert.match(page.text, /Correction is provisional/);
	const ref = page.text.match(/log-[a-f0-9]{24}/)?.[0];
	assert.ok(ref);
	assert.match(selectedMaterial(dir, fx.cwd, source + ":" + ref, 0).text, /raw evidence/);
	assert.equal(saveAllowed(w, request(), false), undefined);
	assert.match(selectedMaterial(dir, fx.cwd, source, 0).text, /raw evidence/);
	w.finish();
});

test("Save Work command uses the live branch without a second snapshot request", async (t) => {
	const fx = makeFixture(t);
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		hostOverrides: { ...optionalFeatures, workflow: "local", combined: true },
		terminal: new VirtualTerminal(132, 38),
		fauxReply: "synthetic result",
	});
	t.after(() => controller.stop());
	await controller.start();
	await controller.submit("Check the units for this result");
	await controller.whenIdle();
	await controller.submit("/wf-save-work 只保存科研内容");
	await controller.whenIdle();
	const prompt = JSON.stringify(controller.runtime.session.getBranch());
	assert.match(prompt, /原文已在当前上下文/);
	assert.doesNotMatch(prompt, /selected:[a-f0-9-]+:[a-f0-9-]+:delta/);
});
