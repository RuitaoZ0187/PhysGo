import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { sessionGrantLines } from "../src/interactive/permission-status.ts";
import { createNativeTuiController } from "../src/native-tui.ts";
import { FakeTerminal, makeHarnessFixture, optionalFeatures } from "./fixtures/workflow-terminal.ts";

test("TUI permission dialog offers four choices, saves a session grant, shows it and revokes it", async (t) => {
	const fx = makeHarnessFixture(t);
	const externalRoot = mkdtempSync(join(tmpdir(), "physgo-phase1-tui-external-"));
	t.after(() => rmSync(externalRoot, { recursive: true, force: true }));
	const outside = join(externalRoot, "outside.txt");
	writeFileSync(outside, "ORIGINAL");
	const terminal = new FakeTerminal();
	const controller = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		hostOverrides: optionalFeatures,
	});
	t.after(() => controller.stop());
	await controller.start();
	await terminal.expect("█▀▀▀▄");

	const pending = controller.runtime.executeTool("write", { path: outside, content: "SESSION" });
	const dialogFrame = stripVTControlCharacters(await terminal.expect("Allow for this session"));
	assert.match(dialogFrame, /› ○ Deny\s/);
	assert.match(dialogFrame, /○ Allow once/);
	assert.match(dialogFrame, /○ Allow for this session/);
	assert.match(dialogFrame, /○ Deny with note:/);
	// Default row is Deny; move to Session allow and confirm.
	terminal.key("\x1b[B");
	terminal.key("\x1b[B");
	terminal.key("\r");
	const result = await pending;
	assert.notEqual(result.isError, true, JSON.stringify(result));
	assert.equal(readFileSync(outside, "utf8"), "SESSION");
	const grants = controller.runtime.listSessionGrants();
	assert.equal(grants.length, 1);
	assert.equal(grants[0]?.targets[0]?.operation, "write");
	assert.match(await terminal.expect("1 grant"), /1 grant/);
	terminal.columns = 55;
	terminal.resize();
	const second = controller.runtime.executeTool("write", { path: join(externalRoot, "notes.md"), content: "DRAFT" });
	await terminal.expect("Allow for this session");
	terminal.key("\x1b[B");
	terminal.key("\x1b[B");
	terminal.key("\r");
	assert.notEqual((await second).isError, true);
	assert.match(await terminal.expect("2 grants"), /2 grants/);
	terminal.submit("/permissions revoke 2");
	await terminal.expect("Revoked session grant");
	terminal.columns = 128;
	terminal.resize();

	terminal.submit("/permissions");
	const listed = stripVTControlCharacters(await terminal.expect("Session grants: 1"));
	assert.match(listed, /PhysGo session permissions/);
	assert.match(listed, /Write\/Edit/);
	assert.match(listed, /outside\.txt/);
	terminal.submit("/permissions revoke 1");
	await terminal.expect("Revoked session grant");
	assert.equal(controller.runtime.listSessionGrants().length, 0);

	const lines = sessionGrantLines([], "/workspace");
	assert.match(lines.join("\n"), /Session grants: 0/);
});
