import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, KeybindingsManager, setKeybindings, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { createAgentSection } from "../src/interactive/agent-panel.ts";
import { createDiscussionViewport } from "../src/interactive/discussion-editor.ts";
import { createDiscussionSection } from "../src/interactive/discussion-section.ts";

const theme = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s, bold: (s: string) => s } as Theme;
const route = { provider: "fixture", model: "test", thinking: "off" };
const history = Array.from({ length: 85 }, (_, i) => ({ text: `TRACE_${i}` }));

test("Split agent overview reuses the dispatch hint and the hit map without duplicate detail help", () => {
	const list: { alias: string; role: string; status: string; suspended?: boolean; route: typeof route }[] = [];
	const panel = {
		overview: () => ({ agents: list, running: 0, limit: 6 }),
		usage: () => undefined,
		details: () => [],
	};
	const tui = { terminal: { rows: 42, columns: 132 }, requestRender() {} } as never;
	const view = createAgentSection(
		tui,
		theme,
		() => panel as never,
		() => true,
	);
	const screen = { width: 40, height: 38, theme, focused: true };
	const frame = () => view.section.render(screen);
	assert.match(frame().join("\n"), /No subagents[\s\S]*Use subagent in Main to start one/);
	assert.equal(view.section.footerHint!(screen), " ← Switch →");
	list.push(
		{ alias: "worker-1", role: "worker", status: "offline", suspended: true, route },
		{ alias: "worker-2", role: "worker", status: "offline", route },
	);
	assert.match(frame()[5]!, /Offline · m Resume/);
	assert.match(frame()[10]!, /Offline · History only/);
	assert.match(frame()[2]!, /▸/);
	assert.equal(view.section.handleClick!({ row: 6 } as never, screen), false);
	assert.equal(view.section.handleClick!({ row: 8 } as never, screen), true);
	assert.match(view.detail.render(90)[0]!, /worker-2/);
	assert.doesNotMatch(frame().join("\n"), /▸/);
	assert.equal(view.section.footerHint!(screen), "");
	view.section.handleInput!("\x1b", screen);
	assert.match(frame()[7]!, /▸/);
});

for (const hasCategories of [true, false]) {
	test(`Detail End never jumps the transcript and Ctrl+End targets the active pane (categories=${hasCategories})`, () => {
		const agent = {
			alias: "worker-1",
			role: "worker",
			taskMode: "evidence",
			contextMode: "clean",
			status: "idle",
			route,
		};
		const panel = {
			overview: () => ({ agents: [agent] }),
			usage: () =>
				hasCategories
					? {
							tokens: 42,
							window: 64000,
							categories: Array.from({ length: 20 }, (_, i) => ({
								id: `cat-${i}`,
								label: `Category ${i}`,
								tokens: i + 1,
							})),
						}
					: undefined,
			details: () => history,
		};
		const opened: (string | undefined)[] = [];
		const view = createAgentSection(
			{ terminal: { rows: 42 }, requestRender() {} } as never,
			theme,
			() => panel as never,
			() => true,
			undefined,
			(_, id) => opened.push(id),
		);
		const input = (s: string) => view.section.handleInput!(s, { height: 42 } as never);
		const frame = () => view.detail.render(90);
		input("\r");
		assert.match(frame()[3], /TRACE_0/);
		input("\x1b[F");
		assert.match(frame()[3], /TRACE_0/);
		if (hasCategories) {
			input("\r");
			assert.deepEqual(opened, ["cat-19"]);
			input("\x1b[1;5F");
			assert.match(frame()[3], /TRACE_0/);
			input("\t");
		}
		input("\x1b[1;5F");
		assert.match(frame().join("\n"), /TRACE_84/);
		input("\x1b[1;5H");
		assert.match(frame()[3], /TRACE_0/);
	});
}

test("Discuss pins the list divider, reveals only on select or open, and isolates wheel and split drags", () => {
	const threads = Array.from({ length: 10 }, (_, i) => ({
		alias: `discuss-${i + 1}`,
		status: "idle",
		mode: "clean",
		route,
	}));
	let selected = "discuss-1";
	let open: string | undefined = selected;
	let ratio = 0.3;
	const panel = {
		discussion: () => ({ threads, selected, open }),
		usage: () => undefined,
		contextVisible: () => false,
		isFocused: () => true,
		details: () => history,
	};
	const view = createDiscussionSection(
		theme,
		() => panel as never,
		createDiscussionViewport(),
		() => ["draft"],
		() => true,
		() => {},
		undefined,
		() => ratio,
		(r) => {
			ratio = r;
		},
	);
	const ctx = { width: 56, height: 30, theme, focused: true };
	const frame = () => view.render(ctx).map(stripVTControlCharacters);
	const wheel = (row: number, delta: number) =>
		view.handleMouse?.({ type: "wheel", wheelDelta: delta }, { ...ctx, row });
	const initial = frame();
	const divider = initial.findIndex((s) => s.includes("● Chat"));
	assert.ok(divider > 5);
	assert.match(initial[2], /Chat #1/);
	wheel(2, 1);
	const scrolled = frame();
	assert.equal(scrolled[1], initial[1]);
	assert.doesNotMatch(scrolled[2], /Chat #1/);
	assert.deepEqual(frame(), scrolled);
	wheel(divider + 1, -9);
	assert.match(frame().join("\n"), /↓ Latest/);
	const lower = frame().slice(divider + 1);
	wheel(divider, 9);
	assert.deepEqual(frame().slice(divider + 1), lower);
	wheel(0, 20);
	assert.deepEqual(frame().slice(divider + 1), lower);
	open = undefined;
	frame();
	selected = "discuss-10";
	assert.match(frame().slice(2).join("\n"), /Chat #10/);
	wheel(3, -80);
	assert.doesNotMatch(frame().slice(2).join("\n"), /Chat #10/);
	open = selected;
	assert.match(frame().slice(2, divider).join("\n"), /Chat #10/);
	const drag = (type: string, y: number) =>
		view.handleMouse?.({ type, button: "left", x: 6, screenY: y } as never, { ...ctx, row: y });
	drag("press", divider);
	drag("drag", divider + 2);
	drag("release", divider + 2);
	assert.equal(ratio, 0.3 + 2 / 28);
	assert.match(frame()[divider + 2], /● Chat/);
	assert.equal(frame().at(-1), "draft");
});

test("Discuss and agent details honor remapped and disabled Pi top/bottom bindings", (t) => {
	const original = getKeybindings();
	t.after(() => setKeybindings(original));
	const keys = new KeybindingsManager(TUI_KEYBINDINGS, { "tui.altScreen.top": "f6", "tui.altScreen.bottom": "f7" });
	setKeybindings(keys);
	const pane = createDiscussionViewport(),
		host = {};
	const render = () =>
		pane.render(
			host,
			"discuss-1",
			false,
			history.map(({ text }) => ({ line: text })),
			10,
		);
	const agent = {
		alias: "worker-1",
		role: "worker",
		taskMode: "evidence",
		contextMode: "clean",
		status: "idle",
		route,
	};
	const panel = { overview: () => ({ agents: [agent] }), usage: () => undefined, details: () => history };
	const detail = createAgentSection(
		{ terminal: { rows: 42 }, requestRender() {} } as never,
		theme,
		() => panel as never,
		() => true,
	);
	const key = (s: string) => detail.section.handleInput!(s, { height: 42 } as never);
	key("\r");
	detail.detail.render(90);
	render();
	for (const raw of ["\x1b[1;5H", "\x1b[1;5F"]) {
		assert.equal(key(raw), false);
		assert.equal(pane.input(raw, false), false);
	}
	key("\x1b[18~");
	assert.match(detail.detail.render(90).join("\n"), /TRACE_84/);
	key("\x1b[17~");
	assert.match(detail.detail.render(90)[3], /TRACE_0/);
	assert.ok(pane.input("\x1b[17~", false));
	assert.equal(render()[0].line, "TRACE_0");
	assert.ok(pane.input("\x1b[18~", false));
	assert.equal(render().at(-1)?.line, "TRACE_84");
	keys.setUserBindings({ "tui.altScreen.top": [], "tui.altScreen.bottom": [] });
	for (const raw of ["\x1b[1;5H", "\x1b[1;5F", "\x1b[17~", "\x1b[18~"]) {
		assert.equal(key(raw), false);
		assert.equal(pane.input(raw, true), false);
	}
});
