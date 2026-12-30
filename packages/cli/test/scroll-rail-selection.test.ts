import assert from "node:assert/strict";
import test from "node:test";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, TuiAltScreen } from "@earendil-works/pi-tui";
import { showMainDetail } from "../src/interactive/context-detail.ts";
import { showReleaseNotes } from "../src/interactive/release-notes.ts";
import { createScrollRail } from "../src/interactive/scroll-rail.ts";
import { FakeTerminal } from "./fixtures/workflow-terminal.ts";

test("A context overlay copies actual text without its rail, and dragging the rail never copies", async (t) => {
	const theme = { fg: (_: string, s: string) => s, bold: (s: string) => s } as unknown as Theme;
	const terminal = new FakeTerminal();
	const copies: string[] = [];
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		copySelection: async (text) => {
			copies.push(text);
			return true;
		},
	});
	const controller = new AbortController();
	const text = Array.from({ length: 60 }, (_, i) => `sample-${i} │ retained`).join("\n");
	const open = showMainDetail(
		{
			id: "system-prompt",
			label: "System Prompt",
			tokens: 10,
			entries: [{ breadcrumb: ["Preamble"], text, tokens: 10 }],
		},
		128000,
		tui,
		theme,
		() => 48,
		controller.signal,
	);
	tui.start();
	t.after(async () => {
		controller.abort();
		await open;
		tui.stop();
	});
	tui.renderNow();
	await terminal.expect("sample-0");
	function drag(x: number, y: number, toX: number, toY: number) {
		terminal.key(`\x1b[<0;${x};${y}M`);
		terminal.key(`\x1b[<32;${toX};${toY}M`);
		terminal.key(`\x1b[<0;${toX};${toY}m`);
		tui.renderNow();
	}
	drag(5, 6, 65, 7);
	assert.deepEqual(copies, ["sample-0 │ retained\n    sample-1 │ retained"]);
	drag(48, 5, 49, 35);
	await terminal.expect("sample-59");
	assert.equal(copies.length, 1);
});

test("Selection regions track the painted rows and columns across resizes and short pages", () => {
	const rail = createScrollRail();
	const base = { width: 16, top: 1, height: 2, total: 2, offset: 0 };
	rail.paint(["heading", "a", "b", "actions"], base);
	const regions = rail.selection.getSelectionRegions();
	assert.deepEqual(regions, [
		{ x: 0, y: 0, width: 16, height: 1 },
		{ x: 0, y: 1, width: 15, height: 2 },
		{ x: 0, y: 3, width: 16, height: 1 },
	]);
	rail.paint(["一", "二"], { ...base, width: 8, top: 0, height: 9, total: 12 });
	assert.deepEqual(rail.selection.getSelectionRegions(), [{ x: 0, y: 0, width: 7, height: 2 }]);
	rail.paint(["a"], { ...base, width: 1, top: 0 });
	assert.equal(rail.selection.getSelectionRegions(), undefined);
});

test("Managed release notes inside the editor container copy across rows, ending on the rail", async (t) => {
	initTheme("dark", false);
	const terminal = new FakeTerminal();
	terminal.columns = 48;
	const copies: string[] = [];
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		copySelection: async (text) => {
			copies.push(text);
			return true;
		},
	});
	const editor = new Container();
	tui.setLayoutRoot(editor);
	const controller = new AbortController();
	const open = showReleaseNotes(
		Array.from({ length: 55 }, (_, i) => `- Note${i}`).join("\n"),
		tui,
		(component) => {
			editor.addChild(component);
			tui.setFocus(component);
			return () => editor.clear();
		},
		controller.signal,
	);
	tui.start();
	t.after(async () => {
		controller.abort();
		await open;
		tui.stop();
	});
	tui.renderNow();
	await terminal.expect("Note0");
	terminal.key("\x1b[<0;1;1M");
	terminal.key("\x1b[<32;48;3M");
	terminal.key("\x1b[<0;48;3m");
	tui.renderNow();
	assert.equal(copies.length, 1);
	assert.match(copies[0], /Note0[\s\S]*Note1/);
	assert.doesNotMatch(copies[0], /[┃│█]/);
});
