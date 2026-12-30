import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { visibleWidth } from "@earendil-works/pi-tui";
import { previewSections, showMainDetail } from "../src/interactive/context-detail.ts";

const entry = {
	breadcrumb: ["Preamble"],
	tokens: 20,
	text: "safe\n\x1b[31mAPI_KEY=sk-1234567890abcdefghijklmnopqrstuvwxyz\x1b[0m\u202e",
};
const category = { id: "system-prompt", label: "System Prompt", entries: [entry], tokens: 20 };
test("Only explicit public Context sections render, with control codes and credentials removed", () => {
	for (const id of ["assistant-thinking", "tool-results", "tool-calls", "context-files", "other"]) {
		assert.doesNotMatch(JSON.stringify(previewSections({ ...category, id })), /safe/);
	}
	const body = previewSections(category)[0]?.body ?? "";
	assert.match(body, /safe/);
	assert.doesNotMatch(body, /1234567890|\p{Cc}(?!API)|\p{Cf}/u);
});
test("Main Context preview uses live dimensions, copies only on request and closes on abort", async () => {
	let overlay: Component | undefined,
		hidden = 0,
		copied = "";
	let width: () => number = () => 0;
	const terminal = { columns: 132, rows: 42 };
	const tui = {
		terminal,
		requestRender() {},
		showOverlay(c: Component, options: { width: number }) {
			overlay = c;
			width = () => options.width;
			return {
				hide() {
					hidden++;
				},
			};
		},
	} as unknown as TUI;
	const theme = { bold: (s: string) => s, fg: (_: string, s: string) => s } as unknown as Theme;
	const abort = new AbortController();
	const done = showMainDetail(
		category,
		128000,
		tui,
		theme,
		(cols) => (cols > 80 ? cols - 42 : cols),
		abort.signal,
		async (text: string) => {
			copied = text;
		},
	);
	assert.ok(overlay);
	assert.equal(width(), 90);
	for (const size of [132, 78, 27, 9, 132]) {
		terminal.columns = size;
		terminal.rows = size < 90 ? 19 : 42;
		assert.equal(width(), size > 80 ? size - 42 : size);
		const lines = overlay.render(width());
		assert.equal(lines.length, terminal.rows);
		assert.ok(lines.every((line) => visibleWidth(line) === width()));
	}
	assert.equal(copied, "");
	overlay.handleInput?.("c");
	await Promise.resolve();
	assert.match(copied, /safe/);
	assert.doesNotMatch(copied, /1234567890/);
	abort.abort();
	await done;
	assert.equal(hidden, 1);
});

test("Context tool detail labels definitions and prompt references without counting the same text twice", () => {
	const category = {
		id: "custom-tools",
		label: "Custom Tools",
		tokens: 32,
		entries: [
			{
				breadcrumb: ["synthetic_tool"],
				text: "definition",
				tokens: 32,
				sections: [
					{
						label: "Tools",
						text: "- synthetic_tool: User-visible snippet",
						tokens: 0,
						countedInSystemPrompt: true,
					},
					{ label: "Definition", text: "Synthetic definition", tokens: 32 },
					{ label: "Hidden", text: "Unsent text", tokens: 0, dropped: true },
				],
			},
		],
	};
	assert.deepEqual(previewSections(category), [
		{
			title: "synthetic_tool › Tools · counted in System Prompt",
			body: "- synthetic_tool: User-visible snippet",
			tokens: 0,
		},
		{ title: "synthetic_tool › Definition", body: "Synthetic definition", tokens: 32 },
	]);
});

test("Context detail keeps the query when stepping matches with n and N after Enter", async () => {
	let overlay: Component | undefined;
	const tui = {
		terminal: { columns: 64, rows: 14 },
		requestRender() {},
		showOverlay(component: Component) {
			overlay = component;
			return { hide() {} };
		},
	} as unknown as TUI;
	const theme = {
		bold: (s: string) => s,
		fg: (role: string, text: string) => (role === "warning" ? `{${text}}` : text),
	} as unknown as Theme;
	const selection = { ...category, entries: [{ ...entry, text: "First proof\n\n\nSecond proof" }] };
	const finished = showMainDetail(selection, 128000, tui, theme, () => 64, new AbortController().signal);
	assert.ok(overlay);
	overlay.render(64);
	overlay.handleInput?.("/");
	overlay.handleInput?.("proof");
	assert.match(overlay.render(64).join("\n"), /\{First proof\}/u);
	overlay.handleInput?.("\r");
	overlay.handleInput?.("n");
	assert.match(overlay.render(64).join("\n"), /\{Second proof\}/u);
	overlay.handleInput?.("N");
	assert.match(overlay.render(64).join("\n"), /\{First proof\}/u);
	overlay.handleInput?.("\x1b");
	await finished;
});

test("Context decorates only intact measured ranges and never adds owner hints to clipboard", async () => {
	let overlay: Component | undefined;
	const tui = {
		terminal: { rows: 42 },
		requestRender() {},
		showOverlay(c: Component) {
			overlay = c;
			return { hide() {} };
		},
	} as unknown as TUI;
	const theme = { fg: (_: string, s: string) => s, bold: (s: string) => s } as unknown as Theme;
	const text = "\n- inspect: measured snippet.";
	const section = {
		label: "Tools",
		text,
		tokens: 9,
		injectedReferences: [
			{
				start: 0,
				end: text.length,
				tool: "inspect",
				source: { id: "source", label: "fixture", native: false },
				attribution: "guess" as const,
			},
		],
	};
	const abort = new AbortController();
	let copied = "";
	const open = showMainDetail(
		{ ...category, entries: [{ ...entry, sections: [section] }] },
		64000,
		tui,
		theme,
		() => 90,
		abort.signal,
		async (s) => {
			copied = s;
		},
	);
	assert.ok(overlay);
	const lines = overlay.render(90);
	assert.match(lines[5], /measured snippet.\s+<-\s+fixture:inspect.*\?/);
	assert.match(lines.join("\n"), /Highlighted · Added instructions[\s\S]*\? Inferred/);
	overlay.handleInput?.("c");
	await Promise.resolve();
	assert.match(copied, /measured snippet/);
	assert.doesNotMatch(copied, /fixture:inspect/);
	abort.abort();
	await open;
});

test("Main preview scrollbar tracks wrapped rows, excludes search and footer and survives resize", async () => {
	let overlay: Component | undefined;
	const terminal = { columns: 72, rows: 30 };
	const tui = {
		terminal,
		requestRender() {},
		showOverlay(c: Component) {
			overlay = c;
			return { hide() {} };
		},
	} as unknown as TUI;
	const theme = { fg: (_: string, s: string) => s, bold: (s: string) => s } as unknown as Theme;
	const abort = new AbortController();
	const text = Array.from({ length: 120 }, (_, n) => `measured item ${n}`).join("\n");
	const done = showMainDetail(
		{ ...category, entries: [{ ...entry, text }] },
		128000,
		tui,
		theme,
		() => 72,
		abort.signal,
	);
	assert.ok(overlay);
	const component = overlay;
	const render = () => component.render(terminal.columns);
	const mouse = (type: string, y: number) =>
		component.handleMouse?.({
			type,
			x: terminal.columns - 1,
			y,
			screenY: y,
			screenX: terminal.columns - 1,
			button: "left",
		} as never);
	assert.match(render()[4], /[┃█]$/);
	component.handleInput?.("/");
	const before = render();
	assert.match(before[4], /Search:/);
	assert.match(before[6], /[┃█]$/);
	mouse("press", 6);
	mouse("drag", 23);
	mouse("release", 23);
	assert.match(render().join("\n"), /measured item 119/);
	assert.equal(render()[4], before[4]);
	terminal.rows = 21;
	terminal.columns = 43;
	render();
	mouse("press", 14);
	mouse("drag", 6);
	mouse("release", 6);
	assert.match(render().join("\n"), /measured item 0/);
	assert.ok(render().every((line) => visibleWidth(line) === 43));
	abort.abort();
	await done;
});

test("Tool preview groups counts, navigates collapsed blocks and searches hidden lines", async () => {
	let overlay: Component | undefined;
	const terminal = { columns: 90, rows: 42 };
	const tui = {
		terminal,
		requestRender() {},
		showOverlay(c: Component) {
			overlay = c;
			return { hide() {} };
		},
	} as unknown as TUI;
	const theme = { fg: (_: string, s: string) => s, bold: (s: string) => s } as unknown as Theme;
	const entries = ["alpha", "beta", "gamma"].map((name) => ({
		breadcrumb: [name],
		tokens: 31,
		text: "def",
		sections: [
			{ label: "System Prompt › Tools", tokens: 0, countedInSystemPrompt: true, text: "snippet" },
			{ label: "Definition", tokens: 31, text: "a\n".repeat(20) + name + "SecretTail" },
		],
	}));
	const done = showMainDetail(
		{ id: "custom-tools", label: "Custom Tools", tokens: 93, entries },
		128000,
		tui,
		theme,
		() => 90,
		new AbortController().signal,
	);
	assert.ok(overlay);
	const render = () => overlay!.render(90).join("\n");
	assert.match(render(), /\[alpha\] 31/);
	assert.match(render(), /System Prompt › Tools · 0 tokens · Counted in System Prompt/);
	assert.match(render(), /Enter - View Content/);
	assert.doesNotMatch(render(), /SecretTail/);
	overlay.handleInput?.("\x1b[B");
	render();
	overlay.handleInput?.("\r");
	assert.match(render(), /betaSecretTail/);
	assert.match(render(), /already counted in the System Prompt/);
	assert.match(render().split("\n")[36]!, /^ {2}- Counted in System Prompt/);
	assert.match(render().split("\n")[37]!, /^ {4}name\./);
	terminal.rows = 20;
	render();
	overlay.handleInput?.("\x1b[6~");
	assert.match(render().split("\n")[4]!, /\[beta\] 31/);
	terminal.rows = 42;
	assert.doesNotMatch(render(), /\[alpha\]/);
	overlay.handleInput?.("\x1b");
	render();
	overlay.handleInput?.("/");
	render();
	overlay.handleInput?.("gammaSecretTail");
	assert.match(render(), /gammaSecretTail/);
	overlay.handleInput?.("\x1b");
	render();
	overlay.handleInput?.("\x1b");
	await done;
});
