import assert from "node:assert/strict";
import { linkSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type SessionInfo, SessionSelectorComponent } from "@earendil-works/pi-coding-agent";
import { getKeybindings, KeybindingsManager, setKeybindings, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { loadWorkspaceSessionPreviews, renameWorkspaceSession } from "../src/session-browser.ts";
import { openProductSession } from "../src/session-lifecycle.ts";
import { makeHarnessFixture } from "./fixtures/workflow-terminal.ts";

test("resume orders by conversation activity, searches later text blocks and honors a cleared name", async (t) => {
	const fx = makeHarnessFixture(t);
	const sessions = join(fx.hostOptions.agentDir, "sessions");
	mkdirSync(sessions);
	function save(id: string, timestamp: number, cwd = fx.cwd) {
		const path = join(sessions, `${id}.jsonl`);
		const entries = [
			{ type: "session", id, cwd, timestamp: new Date(1).toISOString() },
			{ type: "session_info", name: "Retired" },
			{ type: "session_info" },
			{ type: "message", message: { role: "user", content: "First", timestamp } },
			...Array.from({ length: 9 }, () => ({
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "Later" },
						{ type: "text", text: "detail" },
					],
					timestamp,
				},
			})),
			{ type: "message", message: { role: "user", content: "Final marker", timestamp } },
		];
		writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\n"));
		return path;
	}
	const latest = save("a", 6000);
	const prior = save("z", 1000);
	utimesSync(latest, 1, 1);
	utimesSync(prior, 2, 2);
	save("foreign", 8000, fx.root);
	symlinkSync(latest, join(sessions, "linked.jsonl"));
	linkSync(save("hidden", 9000), join(fx.root, "copy"));
	const rows = await loadWorkspaceSessionPreviews(fx.hostOptions);
	assert.deepEqual(
		rows.map((row) => row.id),
		["a", "z"],
	);
	assert.equal(rows[0].modified.getTime(), 6000);
	assert.equal(rows[0].name, undefined);
	assert.equal(rows[0].firstMessage, "First");
	assert.match(rows[0].allMessagesText, /Later detail Final marker$/);
});

test("resume distinguishes image-heavy, workflow-only and empty sessions without showing hidden text", async (t) => {
	const fx = makeHarnessFixture(t);
	const dir = join(fx.hostOptions.agentDir, "sessions");
	mkdirSync(dir);
	const ask = (content: unknown) => ({ type: "message", message: { role: "user", content } });
	const save = (id: string, ...lines: unknown[]) =>
		writeFileSync(
			join(dir, id + ".jsonl"),
			[{ type: "session", id, cwd: fx.cwd, timestamp: "2026-12-30T06:12:00Z" }, ...lines]
				.map((x) => JSON.stringify(x))
				.join("\n"),
		);
	const resume = ask('<skill name="wf-resume-work" location="/example/skill">\ninternal instructions\n</skill>');
	const image = { type: "image", data: "Z".repeat(110000), mimeType: "image/png" };
	save("plot", ask([image, { type: "text", text: "核对拟合窗口" }]));
	save(
		"point",
		resume,
		{ type: "message", message: { role: "toolResult", content: "q".repeat(86000) } },
		{ ...ask("private"), redacted: true },
		ask([
			{ type: "text", hidden: true, text: "hidden" },
			{ type: "text", text: "检查温度换算" },
		]),
	);
	save("only", resume);
	save("reply", resume, {
		type: "message",
		message: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "internal reasoning" },
				{ type: "text", text: "## 核对有限尺寸误差。还有其他建议。" },
			],
		},
	});
	save("photo", ask([image]));
	save(
		"tail",
		resume,
		{ type: "message", message: { role: "assistant", content: "x".repeat(2400000) } },
		ask("后续更正"),
	);
	save("empty");
	save("unused", { type: "model_change" }, { type: "thinking_level_change" });
	save("reserved", { type: "session_info", name: "Reserved" });
	save("collision", ask("ambiguous"));
	writeFileSync(join(dir, "alias.jsonl"), JSON.stringify({ type: "session", id: "collision", cwd: fx.cwd }));
	save("summary", ask("你好！"), resume, ask("请帮我核对拟合窗口。以数据为准。"), ask("修正温度单位"), ask("继续"));
	save("named", ask("请帮我核对拟合窗口。"), { type: "session_info", name: "自定名称 · 原样保留" });
	const rows = await loadWorkspaceSessionPreviews({ ...fx.hostOptions, displayTitles: true });
	const title = (id: string) => rows.find((r) => r.id === id)?.firstMessage;
	const auto = (id: string) => title(id)?.replace(/^\d\d-\d\d \d\d:\d\d · /, "");
	assert.equal(auto("plot"), "核对拟合窗口");
	assert.equal(auto("point"), "检查温度换算");
	assert.equal(auto("tail"), "后续更正");
	assert.equal(auto("only"), "/wf-resume-work · only");
	assert.equal(auto("reply"), "核对有限尺寸误差");
	assert.equal(auto("photo"), "Image · photo");
	assert.equal(title("empty"), undefined);
	assert.equal(title("unused"), undefined);
	assert.equal(title("collision"), undefined);
	assert.equal(rows.find((r) => r.id === "reserved")?.name, "Reserved");
	assert.equal(
		(await loadWorkspaceSessionPreviews(fx.hostOptions)).find((r) => r.id === "empty")?.firstMessage,
		"Empty session",
	);
	assert.match(title("summary")!, /^12-30 \d\d:\d\d · 核对拟合窗口，修正温度单位$/);
	assert.equal(rows.find((r) => r.id === "summary")?.name, undefined);
	assert.equal(rows.find((r) => r.id === "named")?.name, "自定名称 · 原样保留");
	assert.doesNotMatch(
		JSON.stringify(rows),
		/ZZZZ|private|hidden|internal instructions|internal reasoning|preview unavailable/,
	);
});

test("navigation repeats while a resume list is empty do not lose the first selectable row", async (t) => {
	const fx = makeHarnessFixture(t);
	const row: SessionInfo = {
		path: join(fx.hostOptions.agentDir, "sample.jsonl"),
		id: "sample",
		cwd: fx.cwd,
		created: new Date(),
		modified: new Date(),
		messageCount: 2,
		firstMessage: "Prompt",
		allMessagesText: "Prompt Answer",
	};
	const loaded = Promise.withResolvers<SessionInfo[]>();
	let selected: string | undefined;
	const selector = new SessionSelectorComponent(
		() => loaded.promise,
		async () => [],
		(path) => {
			selected = path;
		},
		() => {},
		() => {},
		() => {},
		{ workspaceOnly: true },
	);
	t.after(() => selector.dispose());
	selector.handleInput("\x1b[1;1:2B");
	loaded.resolve([row]);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(selector.getSessionList().getSelectedSessionPath(), row.path);
	selector.handleInput("\r");
	assert.equal(selected, row.path);
});

test("managed resume keeps path and rename keyboard actions, including late session names", async (t) => {
	const fx = makeHarnessFixture(t);
	const row = openProductSession(fx.hostOptions);
	row.manager.appendMessage({ role: "user", content: "x".repeat(71000), timestamp: 1000 });
	row.manager.appendSessionInfo("Late title");
	const controller = new AbortController();
	const sessions = await loadWorkspaceSessionPreviews(fx.hostOptions, undefined, controller.signal);
	assert.equal(sessions[0].name, "Late title");
	assert.equal(sessions[0].messageCountIsMinimum, true);
	const selector = new SessionSelectorComponent(
		async () => sessions,
		async () => [],
		() => {},
		() => {},
		() => {},
		() => {},
		{ workspaceOnly: true, renameSession: async () => {} },
	);
	t.after(() => selector.dispose());
	await new Promise((resolve) => setImmediate(resolve));
	const initial = getKeybindings();
	setKeybindings(
		new KeybindingsManager({
			...TUI_KEYBINDINGS,
			"app.session.togglePath": { defaultKeys: "ctrl+p" },
			"app.session.rename": { defaultKeys: "ctrl+r" },
		}),
	);
	t.after(() => setKeybindings(initial));
	let toggle = false;
	let rename: string | undefined;
	selector.getSessionList().onTogglePath = (next) => {
		toggle = next;
	};
	selector.getSessionList().onRenameSession = (selected) => {
		rename = selected;
	};
	selector.handleInput("\x10");
	assert.equal(toggle, true);
	selector.handleInput("\x12");
	assert.equal(rename, row.sessionFile);
});

test("renaming a previous workspace session never changes the active session or follows replaced links", async (t) => {
	const fx = makeHarnessFixture(t);
	const current = openProductSession(fx.hostOptions);
	const previous = openProductSession(fx.hostOptions);
	previous.manager.appendMessage({ role: "user", content: "Grid", timestamp: 1 });
	const before = current.manager.getLeafId();
	renameWorkspaceSession(current.manager, previous.sessionFile, previous.sessionId, "Previous notes");
	assert.equal(current.manager.getLeafId(), before);
	assert.equal(current.manager.getSessionName(), undefined);
	const reopened = openProductSession({ ...fx.hostOptions, action: "resume", sessionId: previous.sessionId });
	assert.equal(reopened.manager.getSessionName(), "Previous notes");
	assert.throws(() => renameWorkspaceSession(current.manager, previous.sessionFile, current.sessionId, "Wrong"));
	renameWorkspaceSession(current.manager, current.sessionFile, current.sessionId, "Current notes");
	assert.equal(current.manager.getSessionName(), "Current notes");
	linkSync(previous.sessionFile, join(fx.root, "linked"));
	assert.throws(() => renameWorkspaceSession(current.manager, previous.sessionFile, previous.sessionId, "Wrong"));
});
