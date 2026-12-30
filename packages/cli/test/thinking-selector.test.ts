import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createAccountStore } from "../src/accounts.ts";
import { loadManagedSettings } from "../src/managed-settings.ts";
import { createNativeTuiController } from "../src/native-tui.ts";
import { FakeTerminal, makeHarnessFixture } from "./fixtures/workflow-terminal.ts";

async function setup(t: TestContext, reasoning = true) {
	const { hostOptions } = makeHarnessFixture(t);
	const { agentDir } = hostOptions;
	const store = createAccountStore(agentDir);
	await store.saveCustomProvider({
		id: "example",
		model: "fixture",
		baseUrl: "https://example.test/v1",
		key: "synthetic-key",
	});
	const models = join(agentDir, "models.json");
	const catalog = JSON.parse(readFileSync(models, "utf8"));
	catalog.providers.example.models[0].reasoning = reasoning;
	writeFileSync(models, JSON.stringify(catalog));
	await store.setDefault({ provider: "example", model: "fixture" });
	const path = join(agentDir, "settings.json");
	const read = () => JSON.parse(readFileSync(path, "utf8"));
	writeFileSync(
		path,
		JSON.stringify({
			...read(),
			defaultThinkingLevel: "low",
			shellPath: "ignore",
			extensions: ["ignore"],
			defaultProjectTrust: "always",
		}),
	);
	async function start() {
		const terminal = new FakeTerminal();
		terminal.columns = 164;
		const controller = await createNativeTuiController({ ...hostOptions, terminal });
		t.after(() => controller.stop());
		await controller.start();
		await terminal.expect("fixture");
		return { terminal, controller };
	}
	return { agentDir, start, read };
}

test("typed /thinking matches Pi case folding and validates against the selected model", async (t) => {
	const { start, read } = await setup(t);
	const { controller, terminal } = await start();
	await controller.submit("/thinking HiGh");
	await terminal.expect("Thinking level: high");
	assert.equal(read().defaultThinkingLevel, "low");
	await controller.submit("/thinking UNKNOWN");
	await terminal.expect('Unknown thinking level "UNKNOWN". Available levels: off, minimal, low, medium, high.');
});

test("native thinking selector filters, cancels and persists only Ctrl+S across sessions", async (t) => {
	const { start, read, agentDir } = await setup(t);
	const initial = read();
	const { controller, terminal } = await start();
	terminal.submit("/thinking");
	const first = await terminal.expect("Thinking Level");
	assert.match(first, /cycles thinking levels in-session/);
	assert.match(first, /to set as default/);
	assert.match(first, /✓ low.*default/);
	terminal.key("high");
	terminal.key("\r");
	await controller.whenIdle();
	await terminal.expect("Thinking level: high");
	assert.deepEqual(read(), initial);
	terminal.submit("/thinking");
	assert.match(await terminal.expect("Thinking Level"), /✓ high/);
	terminal.key("\x03");
	await controller.whenIdle();
	assert.deepEqual(read(), initial);
	terminal.submit("/thinking");
	await terminal.expect("Thinking Level");
	terminal.key("medium");
	terminal.key("\x13");
	await controller.whenIdle();
	await terminal.expect("Default thinking level: medium");
	assert.deepEqual(read(), { ...initial, defaultThinkingLevel: "medium" });
	const preferences = await loadManagedSettings(agentDir);
	assert.equal(preferences.isProjectTrusted(), false);
	assert.equal(preferences.getGlobalSettings().shellPath, undefined);
	assert.equal(preferences.getGlobalSettings().extensions, undefined);
	await controller.stop();
	const restarted = await start();
	restarted.terminal.submit("/thinking");
	assert.match(await restarted.terminal.expect("Thinking Level"), /✓ medium.*default/);
	restarted.terminal.key("\x1b");
	await restarted.controller.whenIdle();
});

test("reload preserves the temporary thinking level before the first user message", async (t) => {
	const { start, read } = await setup(t);
	const { controller, terminal } = await start();
	await controller.submit("/thinking medium");
	await controller.submit("/reload");
	await terminal.expect("Reloaded managed settings");
	terminal.submit("/thinking");
	assert.match(await terminal.expect("Thinking Level"), /✓ medium/);
	terminal.key("\x1b");
	await controller.whenIdle();
	assert.equal(read().defaultThinkingLevel, "low");
});

test("models without reasoning expose off only", async (t) => {
	const { start } = await setup(t, false);
	const { controller, terminal } = await start();
	await controller.submit("/thinking HIGH");
	await terminal.expect('Unknown thinking level "HIGH". Available levels: off.');
});

test("Ctrl+S on an already active temporary level makes it the new session default", async (t) => {
	const { start, read } = await setup(t);
	const { terminal, controller } = await start();
	await controller.submit("/thinking HIGH");
	await terminal.expect("Thinking level: high");
	assert.equal(read().defaultThinkingLevel, "low");
	terminal.submit("/thinking");
	assert.match(await terminal.expect("Thinking Level"), /✓ high/);
	terminal.key("\x13");
	await controller.whenIdle();
	await terminal.expect("Default thinking level: high");
	assert.equal(read().defaultThinkingLevel, "high");
	await controller.stop();
	const next = await start();
	next.terminal.submit("/thinking");
	assert.match(await next.terminal.expect("Thinking Level"), /✓ high.*default/);
	next.terminal.key("\x1b");
	await next.controller.whenIdle();
});
