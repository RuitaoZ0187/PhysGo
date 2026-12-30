import assert from "node:assert/strict";
import { readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createNativeTuiController } from "../src/native-tui.ts";
import { openProductSession } from "../src/session-lifecycle.ts";
import { FakeTerminal, makeHarnessFixture, optionalFeatures } from "./fixtures/workflow-terminal.ts";

async function open(t: TestContext, rebind = false) {
	const fx = makeHarnessFixture(t);
	const parent = openProductSession(fx.hostOptions);
	const prompt = "树中问题\r\n\t第二行👩‍🔬\n" + "内容".repeat(135);
	const target = parent.manager.appendMessage({ role: "user", content: prompt, timestamp: Date.now() });
	parent.manager.appendMessage(fauxAssistantMessage("different last reply"));
	const terminal = new FakeTerminal();
	const copies: string[] = [];
	if (rebind)
		writeFileSync(
			join(fx.hostOptions.agentDir, "keybindings.json"),
			JSON.stringify({ "app.tree.editLabel": "f6", "app.message.copy": "f7" }),
		);
	const resume = () =>
		openProductSession({ ...fx.hostOptions, action: "resume", sessionId: parent.sessionId }).manager;
	const host = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		sessionAction: "resume",
		sessionId: parent.sessionId,
		copyText: async (s) => {
			copies.push(s);
		},
		hostOverrides: optionalFeatures,
	});
	t.after(() => host.stop());
	await host.start();
	await terminal.expect("different last reply");
	const selectUser = async () => {
		terminal.submit("/tree");
		await terminal.expect("Session Tree");
		terminal.key("\x15");
		await terminal.expect("[user]");
	};
	const exit = async () => {
		terminal.key("\x1b");
		await host.whenIdle();
	};
	await selectUser();
	return { fx, parent, terminal, host, target, prompt, copies, resume, selectUser, exit };
}
test("Tree label edits persist in the current session, survive cold reopen, and empty removes", async (t) => {
	const { terminal, parent, host, target, resume, exit, copies } = await open(t);
	const generation = host.runtime.session.generation;
	const start = readFileSync(parent.sessionFile, "utf8");
	terminal.key("L");
	await terminal.expect("Label (empty to remove)");
	terminal.key("try");
	terminal.key("\x1b");
	await terminal.expect("树中问题");
	assert.equal(readFileSync(parent.sessionFile, "utf8"), start);
	terminal.key("L");
	await terminal.expect("Label (empty to remove)");
	terminal.key("保留");
	terminal.key("\r");
	await terminal.expect("[保留]");
	await exit();
	assert.equal(resume().getLabel(target), "保留");
	terminal.submit("/tree");
	await terminal.expect("Session Tree");
	terminal.key("\x0c");
	await terminal.expect("[labeled]");
	terminal.key("L");
	await terminal.expect("Label (empty to remove)");
	terminal.key("\x7f");
	terminal.key("\x7f");
	terminal.key("\r");
	await terminal.expect("0/0");
	terminal.key("\x18");
	assert.deepEqual(copies, []);
	await exit();
	const reopened = resume();
	assert.equal(reopened.getLabel(target), undefined);
	assert.deepEqual(
		reopened
			.getEntries()
			.filter((e) => e.type === "label")
			.map((e) => [e.targetId, e.label]),
		[
			[target, "保留"],
			[target, undefined],
		],
	);
	assert.equal(host.runtime.session.generation, generation);
	assert.equal(reopened.getEntries().filter((e) => e.type === "message").length, 2);
});
test("Tree copy uses selected full multiline text without navigating or copying the last reply", async (t) => {
	const { terminal, prompt, copies, parent, exit } = await open(t);
	const before = readFileSync(parent.sessionFile, "utf8");
	terminal.key("\x18");
	assert.deepEqual(copies, [prompt]);
	await terminal.expect("Copied selected message");
	await exit();
	assert.equal(readFileSync(parent.sessionFile, "utf8"), before);
});
test("Tree label and copy follow rebindings and ignore key release/repeat", async (t) => {
	const { terminal, prompt, copies, resume, target, exit } = await open(t, true);
	terminal.key("\x18");
	terminal.key("\x1b[18;1:3~");
	terminal.key("\x1b[18;1:2~");
	assert.deepEqual(copies, []);
	terminal.key("\x1b[18~");
	assert.deepEqual(copies, [prompt]);
	terminal.key("\x1b[17~");
	await terminal.expect("Label (empty to remove)");
	terminal.key("label");
	terminal.key("\r");
	await exit();
	assert.equal(resume().getLabel(target), "label");
});
test("Tree refuses a stale label after a second window appends a turn", async (t) => {
	const { terminal, parent, resume, exit } = await open(t);
	const other = resume();
	other.appendMessage({ role: "user", content: "next turn", timestamp: Date.now() });
	const latest = other.appendMessage(fauxAssistantMessage("retained reply"));
	const before = readFileSync(parent.sessionFile, "utf8");
	terminal.key("L");
	await terminal.expect("Label (empty to remove)");
	terminal.key("stale");
	terminal.key("\r");
	await terminal.expect("Could not save tree label");
	await exit();
	assert.equal(readFileSync(parent.sessionFile, "utf8"), before);
	assert.equal(resume().getLeafId(), latest);
});
test("Tree refuses a replaced session file and does not paint a successful label", async (t) => {
	const { terminal, parent, exit } = await open(t);
	const other = parent.sessionFile + ".moved";
	renameSync(parent.sessionFile, other);
	symlinkSync(other, parent.sessionFile);
	const before = readFileSync(other, "utf8");
	terminal.key("L");
	await terminal.expect("Label (empty to remove)");
	terminal.key("stale");
	terminal.key("\r");
	const out = await terminal.expect("Could not save tree label");
	assert.doesNotMatch(out, /\[stale\]/);
	await exit();
	assert.equal(readFileSync(other, "utf8"), before);
});
