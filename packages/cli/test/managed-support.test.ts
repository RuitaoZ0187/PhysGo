import assert from "node:assert/strict";
import { linkSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { createNativeTuiController } from "../src/native-tui.ts";
import { FakeTerminal, makeHarnessFixture } from "./fixtures/workflow-terminal.ts";

async function setup(t: TestContext) {
	const fx = makeHarnessFixture(t);
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({ ...fx.hostOptions, terminal });
	t.after(() => controller.stop());
	await controller.start();
	return { terminal, controller, ...fx.hostOptions };
}

test("managed trust uses the Pi selector and saves a preference without activating project resources", async (t) => {
	const { terminal, controller, agentDir, cwd } = await setup(t);
	terminal.submit("/trust");
	await terminal.expect("Project trust");
	terminal.key("\x1b");
	await controller.whenIdle();
	assert.ok(!readdirSync(agentDir).includes("trust.json"));
	terminal.submit("/trust");
	await terminal.expect("Project trust");
	terminal.key("\r");
	await controller.whenIdle();
	assert.equal(JSON.parse(readFileSync(join(agentDir, "trust.json"), "utf8"))[cwd], true);
	terminal.submit("/trust");
	const frame = await terminal.expect("Project trust");
	assert.match(frame, /Saved decision: trusted/);
	assert.match(frame, /Current session: untrusted/);
	terminal.key("\x1b");
	await controller.whenIdle();
});

for (const command of ["/bug", "/share"]) {
	test(command + " stays out of menus and never sends, records or exports a retired command", async (t) => {
		const { controller, terminal, agentDir, cwd } = await setup(t);
		const network = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected network request"));
		writeFileSync(
			join(agentDir, "auth.json"),
			JSON.stringify({ radius: { type: "api_key", key: "fake" }, "github-gist": { type: "api_key", key: "fake" } }),
		);
		const before = readdirSync(cwd);
		assert.ok(!controller.runtime.commands.some(({ name }) => name === command.slice(1)));
		await controller.submit(command + " private-synthetic-marker");
		await terminal.expect("Command unavailable");
		assert.equal(network.mock.callCount(), 0);
		assert.deepEqual(readdirSync(cwd), before);
		assert.doesNotMatch(JSON.stringify(controller.runtime.session.getBranch()), /private-synthetic-marker/);
	});
}

test("managed trust rejects linked storage without modifying its target", async (t) => {
	for (const link of [symlinkSync, linkSync]) {
		const { controller, cwd, agentDir, terminal } = await setup(t);
		const outside = join(cwd, "external");
		writeFileSync(outside, "{}");
		link(outside, join(agentDir, "trust.json"));
		await controller.submit("/trust");
		await terminal.expect("Could not complete /trust");
		assert.equal(readFileSync(outside, "utf8"), "{}");
	}
});

test("managed trust detects a concurrent parent revocation even when cwd has a separate decision", async (t) => {
	const { terminal, controller, agentDir, cwd } = await setup(t);
	const path = join(agentDir, "trust.json");
	const parent = dirname(cwd);
	const write = (trusted: boolean) => writeFileSync(path, JSON.stringify({ [cwd]: false, [parent]: trusted }));
	write(true);
	terminal.submit("/trust");
	await terminal.expect("Project trust");
	write(false);
	terminal.key("\x1b[A");
	terminal.key("\r");
	await controller.whenIdle();
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { [cwd]: false, [parent]: false });
});
