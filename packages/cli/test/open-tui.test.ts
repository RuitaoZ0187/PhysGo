import assert from "node:assert/strict";
import { readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { createNativeTuiController } from "../src/native-tui.ts";
import { makeHarnessFixture, optionalFeatures } from "./fixtures/workflow-terminal.ts";

test("open-tui.json controls header, cursor and editor across reload without disrupting sidebar input", async (t) => {
	const fx = makeHarnessFixture(t);
	const file = join(fx.hostOptions.agentDir, "open-tui.json");
	const configure = (o: unknown) => writeFileSync(file, JSON.stringify(o));
	configure({ header: false, cursorStyle: "bar" });
	const terminal = new VirtualTerminal(144, 44);
	const write = terminal.write.bind(terminal);
	let raw = "";
	terminal.write = (s) => {
		raw += s;
		write(s);
	};
	const host = await createNativeTuiController({ ...fx.hostOptions, terminal, hostOverrides: optionalFeatures });
	t.after(() => host.stop());
	await host.start();
	async function frame() {
		await delay(65);
		return (await terminal.flushAndGetViewport()).join("\n");
	}
	async function reload() {
		raw = "";
		terminal.sendInput("/reload");
		terminal.sendInput("\r");
		await host.whenIdle();
		for (let i = 0; i < 40; i++) {
			const s = await frame();
			if (s.includes("Reloaded managed settings")) return s;
		}
		assert.fail("Reload not completed " + (await frame()));
	}
	const initial = await frame();
	assert.doesNotMatch(initial, /█▀▀▀▄/);
	assert.ok(raw.includes("\x1b[6 q"));
	assert.match(initial, /Subagents/);
	configure({ header: true, cursorStyle: "underline" });
	assert.match(await reload(), /█▀▀▀▄/);
	assert.ok(raw.includes("\x1b[4 q"));
	configure({ enabled: false });
	const native = await reload();
	assert.doesNotMatch(native, /█▀▀▀▄/);
	assert.ok(raw.includes("\x1b[0 q"));
	assert.match(native, /Subagents/);
	assert.match(native, /compaction mode=auto handled=manual,threshold,overflow/);
	terminal.sendInput("\x1bOQ");
	assert.doesNotMatch(await frame(), /Subagents/);
	configure({});
	const restored = await reload();
	assert.match(restored, /█▀▀▀▄/);
	assert.doesNotMatch(restored, /compaction mode=/);
	terminal.sendInput("after-tui-reload");
	assert.match(await frame(), /after-tui-reload/);
});

import { resolveGlyphs } from "../src/interactive/icons.ts";
import { DEFAULT_CONFIG, loadOpenTui, normalizeOpenTui } from "../src/interactive/open-tui.ts";
import { compactTools } from "../src/interactive/tool-view.ts";

test("Pi trimmed settings expose only active keys, merge valid fields and discard retired options", () => {
	assert.deepEqual(Object.keys(DEFAULT_CONFIG).sort(), ["cursorStyle", "enabled", "header", "toolView"]);
	const value = normalizeOpenTui({
		header: false,
		settingsLanguage: "zh",
		copyButtons: false,
		telemetry: { enabled: false },
		footerSegments: { runtime: true },
		toolView: { mode: "native", extensionTools: false, exclude: ["bash"] },
	});
	assert.deepEqual(value, {
		enabled: true,
		header: false,
		cursorStyle: "block",
		toolView: { mode: "native", extensionTools: false },
	});
	assert.deepEqual(
		normalizeOpenTui({
			enabled: "no",
			header: 6,
			cursorStyle: "vertical",
			toolView: { mode: "wide", extensionTools: "yes" },
		}),
		DEFAULT_CONFIG,
	);
});
test("profile creation is private and only exclusive, corrupt or linked settings never replace their targets", async (t) => {
	const {
		hostOptions: { agentDir },
		cwd,
	} = makeHarnessFixture(t);
	const path = join(agentDir, "open-tui.json");
	const foreign = join(cwd, "open-tui.json");
	writeFileSync(foreign, '{"enabled":false}');
	const warnings: string[] = [];
	const load = () => loadOpenTui(agentDir, (msg) => warnings.push(msg));
	assert.deepEqual(await load(), DEFAULT_CONFIG);
	assert.equal(statSync(path).mode & 0o777, 0o600);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), DEFAULT_CONFIG);
	assert.equal(warnings.length, 0);
	writeFileSync(path, "{bad");
	assert.deepEqual(await load(), DEFAULT_CONFIG);
	assert.equal(readFileSync(path, "utf8"), "{bad");
	unlinkSync(path);
	symlinkSync(foreign, path);
	assert.deepEqual(await load(), DEFAULT_CONFIG);
	assert.equal(readFileSync(foreign, "utf8"), '{"enabled":false}');
	assert.equal(warnings.length, 2);
});
test("native preserves renderers while extensionTools=false still compacts Pi's own tools", () => {
	const tools = compactTools(resolveGlyphs);
	const base = { renderShell: "self" as const };
	for (const name of ["read", "todo_write"])
		assert.equal(tools.tool(name, base, { mode: "native", extensionTools: true }), base);
	assert.equal(tools.tool("todo_write", base, { mode: "compact", extensionTools: false }), base);
	assert.notEqual(tools.tool("read", base, { mode: "compact", extensionTools: false }), base);
	assert.notEqual(tools.tool("todo_write", base, DEFAULT_CONFIG.toolView), base);
});
