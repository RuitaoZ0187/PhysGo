import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { getKeybindings } from "@earendil-works/pi-tui";
import { selectStartupSession } from "../src/interactive/startup-resume.ts";
import { FakeTerminal, makeHarnessFixture, optionalFeatures } from "./fixtures/workflow-terminal.ts";

function fixture(t: TestContext) {
	const {
		hostOptions: { agentDir, cwd },
		root,
	} = makeHarnessFixture(t);
	const sessions = join(agentDir, "sessions");
	const terminal = new FakeTerminal();
	let stops = 0;
	terminal.stop = () => {
		stops++;
	};
	const before = getKeybindings();
	const exitListeners = process.listenerCount("exit");
	t.after(() => {
		assert.equal(stops, 1);
		assert.equal(getKeybindings(), before);
		assert.equal(process.listenerCount("exit"), exitListeners);
	});
	function add(id: string, text: string, directory = cwd, timestamp = Date.now()) {
		mkdirSync(sessions, { recursive: true });
		const filename = join(sessions, `${text}.jsonl`);
		writeFileSync(
			filename,
			`${[
				JSON.stringify({
					type: "session",
					version: 3,
					id,
					cwd: directory,
					timestamp: new Date(timestamp).toISOString(),
				}),
				JSON.stringify({
					type: "message",
					timestamp: new Date(timestamp).toISOString(),
					message: { role: "user", content: text, timestamp },
				}),
			].join("\n")}\n`,
		);
		return filename;
	}
	return { cwd, root, agentDir, sessions, terminal, add, start: () => selectStartupSession(cwd, agentDir, terminal) };
}

test("startup resume lists only local, unambiguous sessions and uses managed keys without mutation", async (t) => {
	const { root, agentDir, sessions, terminal, add, start } = fixture(t);
	const source = add("allowed", "local-conversation");
	add("other", "foreign-conversation", root);
	add("collision", "duplicate-one");
	add("collision", "duplicate-two");
	symlinkSync(source, join(sessions, "alias.jsonl"));
	writeFileSync(join(agentDir, "keybindings.json"), JSON.stringify({ "tui.select.confirm": "ctrl+g" }));
	const names = readdirSync(sessions);
	const result = start();
	const frame = await terminal.expect("local-conversation");
	assert.doesNotMatch(frame, /foreign-conversation|duplicate-one|duplicate-two|delete|rename/);
	terminal.key("\t");
	terminal.key("\x04");
	terminal.key("\x07");
	assert.equal(await result, "allowed");
	assert.deepEqual(readdirSync(sessions), names);
});

for (const key of ["\x1b", "\x03"]) {
	test(`startup resume cancels without a new session on ${JSON.stringify(key)}`, async (t) => {
		const { sessions, terminal, start } = fixture(t);
		const result = start();
		await terminal.expect("No sessions found");
		terminal.key(key);
		assert.equal(await result, undefined);
		assert.equal(existsSync(sessions), false);
	});
}

test("startup picker drag moves to the end without opening, then a row click resumes that session", async (t) => {
	const { terminal, add, start } = fixture(t);
	for (let i = 0; i < 21; i++) {
		add(`id-${i}`, `item-${i}-title`, undefined, 1_700_000_000_000 - i * 1000);
	}
	const result = start();
	const frame = await terminal.expect("item-0-title");
	assert.ok(frame.includes("\x1b[?1049h"));
	assert.ok(!frame.includes("item-20-title"));
	terminal.key("\x1b[<0;128;10M");
	terminal.key("\x1b[<32;128;19M");
	terminal.key("\x1b[<0;128;19m");
	await terminal.expect("item-20-title");
	terminal.key("\x1b[<0;5;19M");
	terminal.key("\x1b[<0;5;19m");
	terminal.key("\x1b");
	assert.equal(await result, "id-20");
	assert.ok(terminal.output.includes("\x1b[?1049l"));
	assert.ok(!terminal.output.includes("item-20-title"));
});

test("startup resume keeps the dragged selection visible when the screen shrinks", async (t) => {
	const { terminal, add, start } = fixture(t);
	for (let i = 0; i < 14; i++) add(`id-${i}`, `Question ${i}`, undefined, 1_700_000_000_000 - i * 1000);
	const result = start();
	await terminal.expect("Question 0");
	const resize = (columns: number, rows: number) => {
		Object.assign(terminal, { columns, rows });
		terminal.resize();
	};
	try {
		resize(110, 16);
		await terminal.expect("Question 0");
		terminal.key("\x1b[<0;110;10M");
		terminal.key("\x1b[<32;110;15M");
		terminal.key("\x1b[<0;110;15m");
		const frame = await terminal.expect("Question 13");
		assert.match(frame, /› .*?Question 13/);
		resize(62, 7);
		await terminal.expect("Question 13");
		resize(132, 42);
		await terminal.expect("Question 13");
		terminal.key("\r");
		assert.equal(await result, "id-13");
	} finally {
		terminal.key("\x1b");
		await result;
	}
});

test("in-session /resume keeps its final selection above the input dock on short terminals", async (t) => {
	const { createNativeTuiController } = await import("../src/native-tui.ts");
	const { openProductSession } = await import("../src/session-lifecycle.ts");
	const { fauxAssistantMessage } = await import("@earendil-works/pi-ai");
	const { hostOptions } = makeHarnessFixture(t);
	for (let i = 0; i < 14; i++) {
		const { manager } = openProductSession(hostOptions);
		const timestamp = 1_700_000_000_000 - i * 1000;
		manager.appendMessage({ role: "user", content: `Q-${i}-test`, timestamp });
		manager.appendMessage({ ...fauxAssistantMessage("answer"), timestamp });
	}
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({
		...hostOptions,
		terminal,
		sessionAction: "new",
		fauxReply: "reply",
		hostOverrides: optionalFeatures,
	});
	t.after(() => controller.stop());
	await controller.start();
	terminal.submit("/resume");
	await terminal.expect("Q-0-test");
	terminal.key("\x1b[6~");
	terminal.key("\x1b[6~");
	await terminal.expect("Q-13-test");
	for (const rows of [24, 16, 12, 7, 6, 5, 4, 3, 42]) {
		Object.assign(terminal, { columns: 110, rows });
		terminal.resize();
		const frame = await terminal.expect("Q-13-test");
		assert.match(frame, /› .*?Q-13-test/);
	}
	terminal.key("\x1b");
	await controller.whenIdle();
});
