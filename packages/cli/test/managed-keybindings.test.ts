import assert from "node:assert/strict";
import { linkSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { getKeybindings } from "@earendil-works/pi-tui";
import { createNativeTuiController } from "../src/native-tui.ts";
import { FakeTerminal, makeHarnessFixture } from "./fixtures/workflow-terminal.ts";

const ctrlB = "\x02",
	f4 = "\x1bOS",
	f6 = "\x1b[17~",
	f7 = "\x1b[18~";

test("managed keybindings retain defaults and sidebar override across reload", async (t: TestContext) => {
	const f = await open(t);
	const defaults = new KeybindingsManager().getResolvedBindings();
	assert.ok(Object.keys(defaults).length > 0, "expected same-source default actions");
	const expected = {
		...defaults,
		"app.sidebar.toggle": ["f2", "ctrl+b"],
	};
	const assertResolvedBindings = () => {
		const actual = getKeybindings().getResolvedBindings();
		assert.ok(Object.keys(actual).length > 0, "expected resolved actions");
		assert.deepStrictEqual(actual, expected);
	};

	assertResolvedBindings();
	await f.reload();
	assertResolvedBindings();
});

async function open(t: TestContext, bindings?: Record<string, unknown>) {
	const { hostOptions, root } = makeHarnessFixture(t);
	const keys = join(hostOptions.agentDir, "keybindings.json");
	const settings = join(hostOptions.agentDir, "settings.json");
	if (bindings) writeFileSync(keys, JSON.stringify(bindings));
	const terminal = new FakeTerminal();
	const skills = join(root, "builtin");
	mkdirSync(join(skills, "computation"), { recursive: true });
	writeFileSync(
		join(skills, "computation", "SKILL.md"),
		"---\nname: computation\ndescription: Synthetic calculation\n---\n\nLocal fixture.\n",
	);
	const controller = await createNativeTuiController({
		...hostOptions,
		terminal,
		hostOverrides: { builtinSkillPaths: [skills] },
	});
	t.after(() => controller.stop());
	await controller.start();
	await terminal.expect("Subagents");
	return {
		terminal,
		controller,
		keys,
		settings,
		async completion() {
			terminal.output = "";
			for (const key of "/ski") terminal.key(key);
			const frame = await terminal.expect("List installed skills");
			terminal.key("\x1b");
			terminal.key("\x15");
			return frame;
		},
		async reload() {
			const { generation, id } = controller.runtime.session;
			await controller.submit("/reload");
			assert.equal(controller.runtime.session.id, id);
			assert.equal(controller.runtime.session.generation, generation + 1);
			await terminal.expect("Reloaded managed settings");
		},
		async insert(key: string, expected: string) {
			terminal.output = "";
			terminal.key("/name ab");
			terminal.key(key);
			terminal.submit("Z");
			await controller.whenIdle();
			assert.ok((await terminal.expect("Session name set:")).includes(`Session name set: ${expected}`));
		},
	};
}

test("legacy editor binding and canonical replacement govern actual input before and after /reload", async (t) => {
	const f = await open(t, { cursorLeft: "f6" });
	assert.deepEqual(getKeybindings().getKeys("tui.editor.cursorLeft"), ["f6"]);
	await f.insert(f6, "aZb");
	writeFileSync(f.keys, JSON.stringify({ cursorLeft: "f6", "tui.editor.cursorLeft": "f7" }));
	await f.reload();
	assert.deepEqual(getKeybindings().getKeys("tui.editor.cursorLeft"), ["f7"]);
	await f.insert(f6, "abZ");
	await f.insert(f7, "aZb");
});

test("damaged or linked keybinding files restore Pi defaults without touching the target", async (t) => {
	const f = await open(t, { cursorLeft: "f6" });
	for (const variant of ["broken", "symbolic", "hard"]) {
		const target = `${f.keys}.${variant}`;
		const text = JSON.stringify({ cursorLeft: "f7" });
		writeFileSync(target, text);
		if (variant === "broken") writeFileSync(f.keys, "{");
		else {
			unlinkSync(f.keys);
			(variant === "symbolic" ? symlinkSync : linkSync)(target, f.keys);
		}
		await f.reload();
		assert.deepEqual(getKeybindings().getKeys("tui.editor.cursorLeft"), ["left", "ctrl+b"]);
		assert.deepEqual(getKeybindings().getKeys("app.sidebar.toggle"), ["f2", "ctrl+b"]);
		await f.insert("\x1b[D", "aZb");
		assert.equal(readFileSync(target, "utf8"), text);
	}
});

test("Ctrl+B and F2 toggle the sidebar without moving the cursor, unless rebound", async (t) => {
	const f = await open(t);
	assert.deepEqual(getKeybindings().getKeys("app.sidebar.toggle"), ["f2", "ctrl+b"]);
	await f.insert(ctrlB, "abZ");
	f.terminal.output = "";
	f.terminal.key(ctrlB);
	await f.terminal.expect("Subagents");
	await f.insert("\x1b[D", "aZb");
	f.terminal.output = "";
	f.terminal.key("\x1bOQ");
	await f.terminal.expect("█▀▀▀▄");
	f.terminal.output = "";
	f.terminal.key("\x1bOQ");
	await f.terminal.expect("Subagents");
	writeFileSync(f.keys, JSON.stringify({ "app.sidebar.toggle": "f4" }));
	await f.reload();
	assert.deepEqual(getKeybindings().getKeys("app.sidebar.toggle"), ["f4"]);
	await f.insert(ctrlB, "aZb");
	f.terminal.key(f4);
	await f.terminal.expect("█▀▀▀▄");
	f.terminal.key(f4);
	await f.terminal.expect("Subagents");
	writeFileSync(f.keys, JSON.stringify({ "app.sidebar.toggle": [] }));
	await f.reload();
	assert.deepEqual(getKeybindings().getKeys("app.sidebar.toggle"), []);
	await f.insert(ctrlB, "aZb");
	writeFileSync(f.keys, JSON.stringify({ "app.sidebar.toggle": "ctrl+b" }));
	await f.reload();
	await f.insert(ctrlB, "abZ");
	f.terminal.output = "";
	f.terminal.key(ctrlB);
	await f.terminal.expect("Subagents");
});

test("enableSkillCommands=false removes skill and alias completion on reload while keeping /skills", async (t) => {
	const f = await open(t);
	const first = await f.completion();
	assert.match(first, /skill:computation/);
	assert.match(first, /skill:physgo-code/);
	writeFileSync(f.settings, JSON.stringify({ enableSkillCommands: false }));
	await f.reload();
	const filtered = await f.completion();
	assert.doesNotMatch(filtered, /skill:/);
	assert.ok(f.controller.runtime.skills.some((item) => item.name === "computation"));
	writeFileSync(f.settings, JSON.stringify({ enableSkillCommands: true }));
	await f.reload();
	const restored = await f.completion();
	assert.match(restored, /skill:computation/);
	assert.match(restored, /skill:physgo-code/);
});
