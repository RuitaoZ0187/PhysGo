import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentSession, Theme } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { TuiAltScreen } from "../../tui/src/tui-alt-screen.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { createSidebar } from "../src/interactive/sidebar.ts";

test("Mounted sidebar copy excludes its painted rail, the divider, and the opposite pane", async (t) => {
	const agentDir = mkdtempSync(join(tmpdir(), "sidebar-copy-"));
	t.after(() => rmSync(agentDir, { recursive: true, force: true }));
	const terminal = new VirtualTerminal(132, 30);
	const copied: string[] = [];
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		copySelection: async (text) => {
			copied.push(text);
			return true;
		},
	});
	const theme = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s, bold: (s: string) => s } as Theme;
	const session = {
		model: { id: "synthetic", api: "openai-responses", provider: "mock", contextWindow: 2000 },
		systemPrompt: "unshared sample",
		getAllTools: () => [],
		getActiveToolNames: () => [],
		getContextUsage: () => ({ tokens: 124, percent: 6.2, contextWindow: 2000 }),
		sessionManager: {
			buildSessionProjection: () => ({ messages: [] }),
			getBranch: () => [],
			getCwd: () => "/isolated",
			getSessionId: () => "session",
			getLeafId: () => "leaf",
		},
	} as unknown as AgentSession;
	const side = createSidebar(
		() => session,
		() => Array.from({ length: 50 }, (_, i) => `PLAN_${i}`),
		() => false,
		{ agentDir },
	);
	side.toggle("plan");
	const chat = { invalidate() {}, render: () => Array.from({ length: 30 }, (_, i) => `MAIN_${i}`) };
	const root = side.viewport(chat, tui as unknown as TUI, theme, () => {});
	tui.setLayoutRoot(root);
	tui.start();
	t.after(() => tui.stop());
	await terminal.waitForRender();
	const boundary = side.detailWidth(132, 30);
	async function drag(x: number, y: number, x2: number, y2: number) {
		terminal.sendInput(`\x1b[<0;${x};${y}M`);
		terminal.sendInput(`\x1b[<32;${x2};${y2}M`);
		terminal.sendInput(`\x1b[<0;${x2};${y2}m`);
		await terminal.waitForRender();
	}
	await drag(1, 3, 130, 5);
	assert.equal(copied.at(-1), "MAIN_2\nMAIN_3\nMAIN_4");
	await drag(126, 5, 3, 3);
	assert.equal(copied.at(-1), "PLAN_0\nPLAN_1\nPLAN_2");
	for (const [id, marker] of [
		["discuss", "Chat"],
		["context", "Context"],
	] as const) {
		side.toggle(id);
		await terminal.waitForRender();
		await drag(boundary + 2, 3, 132, 7);
		const selection = copied.at(-1)!;
		assert.match(selection, new RegExp(marker));
		assert.doesNotMatch(selection, /MAIN_|[│┃█]/u);
	}
	assert.equal(copied.length, 4);
});
