import assert from "node:assert/strict";
import { existsSync, readFileSync, utimesSync } from "node:fs";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createAccountStore } from "../src/accounts.ts";
import { createNativeTuiController } from "../src/native-tui.ts";
import { loadWorkspaceSessionPreviews } from "../src/session-browser.ts";
import { openProductSession, openSessionMessageFork } from "../src/session-lifecycle.ts";
import { FakeTerminal, makeHarnessFixture, optionalFeatures } from "./fixtures/workflow-terminal.ts";

test("native tree and fork selectors transition only after selection and preserve the parent transcript", async (t) => {
	const fx = makeHarnessFixture(t);
	const parent = openProductSession(fx.hostOptions);
	parent.manager.appendMessage({ role: "user", content: "first-question", timestamp: Date.now() });
	parent.manager.appendMessage(fauxAssistantMessage("first-answer"));
	parent.manager.appendMessage({ role: "user", content: "second-question", timestamp: Date.now() });
	parent.manager.appendMessage(fauxAssistantMessage("second-answer"));
	await createAccountStore(fx.hostOptions.agentDir).saveCustomProvider({
		id: "branch",
		model: "fixture-model",
		baseUrl: "https://example.test/v1",
		key: "synthetic-model-key",
	});
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		sessionAction: "resume",
		sessionId: parent.sessionId,
		hostOverrides: optionalFeatures,
	});
	t.after(() => controller.stop());
	await controller.start();
	await terminal.expect("second-answer");
	const original = readFileSync(parent.sessionFile, "utf8");
	const before = controller.runtime.session.generation;

	terminal.submit("/tree");
	await terminal.expect("Session Tree");
	terminal.key("\x1b");
	await controller.whenIdle();
	assert.equal(controller.runtime.session.generation, before);
	assert.equal(readFileSync(parent.sessionFile, "utf8"), original);

	terminal.columns += 2;
	terminal.resize();
	void controller.submit("/tree");
	await terminal.expect("Session Tree");
	terminal.key("\x1b[A");
	terminal.key("\r");
	await terminal.expect("Summarize branch?");
	terminal.key("\x1b");
	await terminal.expect("Session Tree");
	terminal.key("\r");
	await terminal.expect("Summarize branch?");
	terminal.key("\r");
	await controller.whenIdle();
	assert.equal(controller.runtime.session.id, parent.sessionId);
	assert.equal(controller.runtime.session.generation, before + 1);
	assert.match(JSON.stringify(controller.runtime.session.getBranch()), /first-answer/);
	assert.doesNotMatch(JSON.stringify(controller.runtime.session.getBranch()), /second-answer/);
	await controller.submit("/model branch/fixture-model");
	await terminal.expect("Model: fixture-model");
	assert.equal(controller.runtime.session.id, parent.sessionId);
	assert.equal(controller.runtime.session.generation, before + 2);
	assert.doesNotMatch(JSON.stringify(controller.runtime.session.getBranch()), /second-question|second-answer/);
	const afterModelSwitch = readFileSync(parent.sessionFile, "utf8");
	assert.match(afterModelSwitch, /"type":"model_change"[^\n]*"provider":"branch","modelId":"fixture-model"/);

	void controller.submit("/fork");
	await terminal.expect("Fork from Message");
	terminal.key("\x1b");
	await controller.whenIdle();
	assert.equal(controller.runtime.session.id, parent.sessionId);
	terminal.columns += 2;
	terminal.resize();
	void controller.submit("/fork");
	await terminal.expect("Fork from Message");
	terminal.key("\r");
	await controller.whenIdle();
	assert.notEqual(controller.runtime.session.id, parent.sessionId);
	assert.equal(controller.runtime.session.generation, before + 3);
	assert.match(JSON.stringify(controller.runtime.session.getBranch()), /first-answer/);
	assert.doesNotMatch(JSON.stringify(controller.runtime.session.getBranch()), /second-question|second-answer/);
	assert.equal(readFileSync(parent.sessionFile, "utf8"), afterModelSwitch);
});

test("message forks persist a root or pre-assistant prefix with the original parent reference", (t) => {
	const fx = makeHarnessFixture(t);
	const parent = openProductSession(fx.hostOptions);
	const first = parent.manager.appendMessage({ role: "user", content: "before first reply", timestamp: Date.now() });
	const second = parent.manager.appendMessage({
		role: "user",
		content: "another user message",
		timestamp: Date.now(),
	});
	parent.manager.appendMessage(fauxAssistantMessage("a reply"));
	for (const [selected, expected] of [
		[first, 0],
		[second, 1],
	] as const) {
		const fork = openSessionMessageFork({ ...fx.hostOptions, sessionId: parent.sessionId }, selected);
		const reopened = openProductSession({
			...fx.hostOptions,
			action: "resume",
			sessionId: fork.manager.getSessionId(),
		});
		assert.equal(reopened.manager.getHeader()?.parentSession, parent.sessionFile);
		assert.equal(reopened.manager.getEntries().length, expected);
	}
});

test("tree-only assistant previews cannot emit terminal control sequences", async (t) => {
	const fx = makeHarnessFixture(t);
	const parent = openProductSession(fx.hostOptions);
	const root = parent.manager.appendMessage({ role: "user", content: "root question", timestamp: Date.now() });
	parent.manager.appendMessage(fauxAssistantMessage("tree-only-control\x1b[99C"));
	parent.manager.branch(root);
	parent.manager.appendMessage(fauxAssistantMessage("safe-current-branch"));
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		sessionAction: "resume",
		sessionId: parent.sessionId,
		hostOverrides: optionalFeatures,
	});
	t.after(() => controller.stop());
	await controller.start();
	await terminal.expect("safe-current-branch");
	terminal.submit("/tree");
	const tree = await terminal.expect("tree-only-control");
	assert.ok(!tree.includes("\x1b[99C"));
	terminal.key("\x1b");
	await controller.whenIdle();
});

test("resume can find the current and past conversations and accepts only navigation repeats", async (t) => {
	const fx = makeHarnessFixture(t);
	const older = openProductSession(fx.hostOptions);
	const recent = openProductSession(fx.hostOptions);
	const current = openProductSession(fx.hostOptions);
	for (const [row, prompt, reply, order] of [
		[older, "Old notebook question", "Old notebook answer", 1],
		[
			recent,
			'<skill name="wf-plan" location="workflow/SKILL.md">\nHidden task instructions\n</skill>\n\nRecent modeling question',
			"Recent modeling answer",
			2,
		],
		[current, "Current workspace question", "Current workspace answer", 3],
	] as const) {
		row.manager.appendMessage({ role: "user", content: prompt, timestamp: order * 1000 });
		row.manager.appendMessage({ ...fauxAssistantMessage(reply), timestamp: order * 1000 });
		utimesSync(row.sessionFile, order, order);
	}
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		sessionAction: "resume",
		sessionId: current.sessionId,
		hostOverrides: optionalFeatures,
	});
	t.after(() => controller.stop());
	await controller.start();
	await terminal.expect("Current workspace answer");
	const resume = controller.submit("/resume");
	const list = await terminal.expect("Resume Session (Current Folder)");
	assert.match(list, /Current workspace question/);
	assert.match(list, /Recent modeling question/);
	assert.match(list, /wf-plan/);
	assert.doesNotMatch(list, /Hidden task instructions|SKILL\.md/);
	assert.match(list, /Old notebook question/);
	terminal.key("\x1b[1;1:2A");
	terminal.key("\x1b[1;1:2B");
	terminal.key("\x1b[1;1:2B");
	terminal.key("\x1b[1;1:3A");
	terminal.key("\x1b[13;1:2u");
	terminal.key("\x04"); // Native delete is disabled in the managed chooser.
	assert.equal(controller.runtime.session.id, current.sessionId);
	terminal.key("\r");
	await resume;
	assert.equal(controller.runtime.session.id, older.sessionId);
	await terminal.expect("Old notebook answer");
	assert.match(JSON.stringify(controller.runtime.session.getBranch()), /Old notebook answer/);
	assert.doesNotMatch(JSON.stringify(controller.runtime.session.getBranch()), /Current workspace answer/);

	await controller.submit("/clear");
	await controller.submit(`/resume ${older.sessionId}`);
	await terminal.expect("Old notebook answer");
	assert.equal(controller.runtime.session.id, older.sessionId);
});

test("Tree summary uses the selected branch, keeps the old transcript and allows custom prompt cancellation", async (t) => {
	const fx = makeHarnessFixture(t);
	const parent = openProductSession(fx.hostOptions);
	parent.manager.appendMessage({ role: "user", content: "old root", timestamp: Date.now() });
	const kept = parent.manager.appendMessage(fauxAssistantMessage("old response"));
	parent.manager.appendMessage({ role: "user", content: "second request", timestamp: Date.now() });
	parent.manager.appendMessage(fauxAssistantMessage("last response"));
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		sessionAction: "resume",
		sessionId: parent.sessionId,
		fauxReply: "branch facts",
		hostOverrides: optionalFeatures,
	});
	t.after(() => controller.stop());
	await controller.start();
	await terminal.expect("last response");
	const initial = controller.runtime.session.generation;
	terminal.submit("/tree");
	await terminal.expect("Session Tree");
	terminal.key("\x1b[A");
	terminal.key("\r");
	await terminal.expect("Summarize branch?");
	const custom = async () => {
		terminal.key("\x1b[B");
		terminal.key("\x1b[B");
		terminal.key("\r");
		await terminal.expect("Custom summarization instructions");
	};
	await custom();
	terminal.key("\x1b");
	await terminal.expect("Summarize branch?");
	assert.equal(controller.runtime.session.generation, initial);
	await custom();
	terminal.key("保留数据和单位");
	terminal.key("\r");
	await controller.whenIdle();
	const persisted = openProductSession({ ...fx.hostOptions, action: "resume", sessionId: parent.sessionId });
	const summaries = persisted.manager.getEntries().filter((e) => e.type === "branch_summary");
	assert.equal(summaries.length, 1);
	assert.equal(summaries[0]?.parentId, kept);
	assert.match(summaries[0]?.summary ?? "", /branch facts/);
	assert.equal(controller.runtime.session.generation, initial + 1);
	assert.match(readFileSync(parent.sessionFile, "utf8"), /last response/);
});

test("resuming immediately discards only this startup placeholder", async (t) => {
	const fx = makeHarnessFixture(t);
	const prior = openProductSession(fx.hostOptions);
	prior.manager.appendMessage({ role: "user", content: "previous", timestamp: Date.now() });
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal: new FakeTerminal(),
		hostOverrides: optionalFeatures,
	});
	t.after(() => controller.stop());
	await controller.start();
	const initial = openProductSession({
		...fx.hostOptions,
		action: "resume",
		sessionId: controller.runtime.session.id,
	});
	await controller.submit("/resume " + prior.sessionId);
	assert.equal(controller.runtime.session.id, prior.sessionId);
	assert.equal(existsSync(initial.sessionFile), false);
	assert.ok(existsSync(prior.sessionFile));
});

test("new and quit retire only unused placeholders, retaining drafts and manual titles", async (t) => {
	const fx = makeHarnessFixture(t);
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({ ...fx.hostOptions, terminal, hostOverrides: optionalFeatures });
	t.after(() => controller.stop());
	await controller.start();
	const active = () =>
		openProductSession({ ...fx.hostOptions, action: "resume", sessionId: controller.runtime.session.id });
	const first = active();
	await controller.submit("/new");
	assert.equal(existsSync(first.sessionFile), false);
	const named = active();
	await controller.submit("/name next experiment");
	await controller.submit("/new");
	const draft = active();
	terminal.key("unsent");
	await controller.submit("/new");
	const last = active();
	await controller.stop();
	assert.equal(existsSync(last.sessionFile), false);
	const rows = await loadWorkspaceSessionPreviews({ ...fx.hostOptions, displayTitles: true });
	assert.equal(rows.find((r) => r.id === named.sessionId)?.name, "next experiment");
	assert.match(rows.find((r) => r.id === draft.sessionId)?.firstMessage ?? "", /Draft/);
	assert.equal(rows.length, 2);
});
