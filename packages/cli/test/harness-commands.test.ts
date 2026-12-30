import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createNativeTuiController } from "../src/native-tui.ts";
import { FakeTerminal, makeFixture, makeHarnessFixture } from "./fixtures/workflow-terminal.ts";

test("Explicit editor shell actions use Runtime, distinguish ! and !! and survive a managed reload", async (t) => {
	const fx = makeHarnessFixture(t);
	const terminal = new FakeTerminal();
	const c = await createNativeTuiController({ ...fx.hostOptions, terminal });
	t.after(() => c.stop());
	await c.start();
	const id = c.runtime.session.id;
	for (const [prefix, exclude] of [
		["!", false],
		["!!", true],
	] as const) {
		terminal.submit(prefix + "printf harness-result");
		await c.whenIdle();
		const entry = c.runtime.session.getBranch().findLast((e) => e.message?.role === "bashExecution");
		assert.equal(entry?.message?.output, exclude ? undefined : "harness-result");
		assert.equal(entry?.message?.command, exclude ? undefined : "printf harness-result");
		assert.equal(!!entry?.message?.excludeFromContext, exclude);
		assert.equal(entry?.message?.exitCode, exclude ? undefined : 0);
	}
	const before = c.runtime.session.generation;
	await c.submit("/reload");
	assert.equal(c.runtime.session.id, id);
	assert.equal(c.runtime.session.generation, before + 1);
	assert.equal(c.runtime.extensionCount, 0);
	assert.equal(c.runtime.session.getBranch().filter((e) => e.message?.role === "bashExecution").length, 2);
});
test("Read only sessions cannot execute a direct shell action", async (t) => {
	const fx = makeFixture(t);
	const terminal = new FakeTerminal();
	const c = await createNativeTuiController({ ...fx.hostOptions, terminal, hostOverrides: { workflow: "read" } });
	t.after(() => c.stop());
	await c.start();
	terminal.submit("!touch should-not-exist");
	await c.whenIdle();
	assert.equal(existsSync(join(fx.cwd, "should-not-exist")), false);
	assert.ok(!c.runtime.session.getBranch().some((e) => e.message?.role === "bashExecution"));
});
