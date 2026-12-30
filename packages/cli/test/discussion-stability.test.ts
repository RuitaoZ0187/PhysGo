import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { AgentsPanel } from "@physgo/subagents";
import { createDiscussionComposer, createDiscussionViewport } from "../src/interactive/discussion-editor.ts";
import { createActivityLayout, createDiscussionSection } from "../src/interactive/discussion-section.ts";
import { resizeUpdates, writeFrame } from "../src/interactive/terminal.ts";

const alias = "discuss-1";
const theme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as Theme;
test("Ctrl+V inserts text once in the active reply editor and ignores a late paste after a thread or focus change", async () => {
	let focus = {},
		current = alias;
	const sent: string[] = [];
	let resolve!: (s: string) => void;
	const editor = createDiscussionComposer(
		{ getFocusedComponent: () => focus, requestRender() {} } as never,
		theme,
		() => current,
		(s) => sent.push(s),
		() =>
			new Promise<string>((r) => {
				resolve = r;
			}),
	);
	for (const change of ["alias", "focus", "reset", "none"]) {
		editor.input("\x16");
		if (change === "alias") current = "discuss-2";
		if (change === "focus") focus = {};
		if (change === "reset") editor.reset();
		resolve("Paste_ONE\nPaste_TWO");
		await Promise.resolve();
		assert.equal(editor.empty(), change !== "none");
	}
	assert.equal(sent.length, 0);
	editor.input("\r");
	assert.deepEqual(sent, ["Paste_ONE\nPaste_TWO"]);
});

function unexpected(): never {
	throw new Error("Unexpected call from a read-only discussion render");
}
const defaults: Omit<AgentsPanel, "discussion"> = {
	isFocused: () => false,
	usage: () => undefined,
	contextVisible: () => false,
	overview: unexpected,
	activity: unexpected,
	details: unexpected,
	toggleTools: unexpected,
	start: unexpected,
	stop: unexpected,
	send: unexpected,
	canReply: unexpected,
	snapshot: unexpected,
	subscribe: unexpected,
	blur: unexpected,
	toggleContext: unexpected,
	back: unexpected,
	move: unexpected,
	selection: unexpected,
	injection: unexpected,
	activeAlias: unexpected,
	threads: unexpected,
};
function fixture(panel?: AgentsPanel) {
	return createDiscussionSection(
		theme,
		() => panel,
		createDiscussionViewport(),
		() => ["draft"],
		() => true,
		() => {},
		undefined,
		() => 0.3,
		() => {},
	);
}
test("Empty Discuss truncates the reference hint on one row, even in narrow windows", () => {
	const section = fixture();
	for (const width of [1, 4, 21, 41, 86]) {
		const rows = section.render({ theme, width, height: 24, focused: false });
		assert.equal(rows.length, width >= 2 ? 24 : 4);
		if (width >= 2) assert.ok(rows.slice(1).every((line) => stripVTControlCharacters(line).endsWith("│")));
		assert.ok(rows.every((line) => visibleWidth(line) <= width));
		if (width === 86)
			assert.equal(stripVTControlCharacters(rows[3]).slice(0, -1).trimEnd(), " /chat new fork · Completed turns");
	}
});

test("Injected cards keep their badge independently of the transient header status", () => {
	let injectedAlias: string | undefined = alias;
	const panel: AgentsPanel = {
		...defaults,
		discussion: () => ({
			current: alias,
			selected: alias,
			injectedAlias,
			threads: [
				{
					alias,
					mode: "clean",
					injected: true,
					status: "idle",
					route: { provider: "local", model: "fixture", thinking: "off" },
				},
			],
		}),
	};
	const section = fixture(panel);
	const render = () => section.render({ theme, width: 120, height: 20, focused: true });
	const first = render();
	assert.equal(first[0], " Chat · 1 thread · Chat #1 · Quoted · No turn started");
	assert.match(first[2], /Chat #1】 Ready · clean ↗/);
	injectedAlias = undefined;
	const cleared = render();
	assert.equal(cleared[0], " Chat · 1 thread");
	assert.match(cleared[2], /Chat #1】 Ready · clean ↗/);
});

test("Hidden history incurs no projection and the editor survives minimum-size resizes", () => {
	let reads = 0;
	const route = { provider: "offline", model: "fixture", thinking: "off" } as const;
	const panel: AgentsPanel = {
		...defaults,
		discussion: () => ({ open: alias, selected: alias, threads: [{ alias, mode: "clean", status: "ready", route }] }),
		details: () => {
			reads++;
			return [{ text: "latest" }];
		},
	};
	const section = fixture(panel);
	const render = (height: number) => section.render({ theme, width: 31, height, focused: false });
	for (const height of [0, 1, 2, 3]) {
		const rows = render(height);
		assert.ok(rows.length <= height);
		if (height) assert.equal(rows.at(-1), "draft");
	}
	assert.equal(reads, 0);
	const restored = render(20);
	assert.equal(restored.at(-1), "draft");
	assert.ok(restored.some((line) => /^ latest +│$/u.test(stripVTControlCharacters(line))));
	assert.equal(reads, 1);
});

test("A one-row scroll thumb never divides by zero when pressed or dragged", () => {
	const panel: AgentsPanel = {
		...defaults,
		discussion: () => ({
			open: alias,
			selected: alias,
			threads: [
				{ alias, mode: "clean", status: "ready", route: { provider: "offline", model: "test", thinking: "off" } },
			],
		}),
		details: () => [{ text: "first\nsecond\nlast" }],
	};
	const section = fixture(panel);
	const view = { theme, width: 31, height: 4, focused: false };
	const lines = section.render(view);
	assert.equal(stripVTControlCharacters(lines[2]).trim(), `${"last".padEnd(29)}┃`);
	const pos = { ...view, row: 2 };
	for (const type of ["press", "drag", "release"]) {
		assert.ok(
			section.handleMouse?.({ type, button: "left", x: 30, screenY: type === "press" ? 2 : 3 }, pos)?.handled,
		);
	}
	assert.match(section.render({ ...view, width: 60 })[2], /first/);
});

test("Rapid width changes reuse only current history and preserve Pi wrapping, roles and tool hits", () => {
	const layout = createActivityLayout();
	const text = "计算 🧪 é pressure ± 0.1 ".repeat(35);
	const history = [{ text: `You · ${text}` }, { text: "OK", toolId: 8 }];
	const original = layout(history, 34, alias);
	assert.deepEqual(
		original.slice(1, -2).map((row) => row.line),
		wrapTextWithAnsi(text, 34),
	);
	assert.equal(original.at(-1)?.toolId, 8);
	for (const width of [33, 32, 31]) layout(history, width, alias);
	assert.ok(layout(history, 34, alias) === original);
	assert.equal(layout(history, 34, alias, true).length, original.length - 2);
	assert.match(layout([{ text: "discuss-1 · answer" }], 34, "another")[0].line, /^discuss-1 · answer$/);
	assert.equal(layout([{ text: "changed" }], 34, alias)[0].line, "changed");
	assert.ok(layout(history, 34, alias) !== original);
	const discard = layout(history, 120, alias);
	for (let width = 20; width < 36; width++) layout(history, width, alias);
	assert.ok(layout(history, 120, alias) !== discard);
});

test("Separate transient tty stalls do not detach a progressing frame or exceed its wait budget", () => {
	const source = "α中文🙂".repeat(4096);
	const output: Buffer[] = [];
	let calls = 0;
	let delay = 0;
	const stall = () => {
		throw Object.assign(new Error("synthetic"), { code: "EIO" });
	};
	writeFrame(
		source,
		(buffer, offset, length) => {
			if (calls++ % 2 === 0) stall();
			const n = Math.min(4001, length);
			output.push(buffer.subarray(offset, offset + n));
			return n;
		},
		(ms) => {
			delay += ms;
		},
	);
	assert.deepEqual(Buffer.concat(output), Buffer.from(source));
	assert.ok(delay > 0 && delay <= 100);
	let spent = 0;
	assert.throws(
		() =>
			writeFrame(
				source,
				() => (calls++ % 2 === 0 ? stall() : 1),
				(ms) => {
					spent += ms;
				},
			),
		{ code: "EIO" },
	);
	assert.ok(spent <= 100);
});

test("A captured resize callback cannot restart a stopped terminal", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let count = 0;
	const resize = resizeUpdates(() => count++);
	const stale = resize.request;
	resize.dispose();
	stale();
	t.mock.timers.tick(100);
	assert.equal(count, 0);
});
test("↓ Latest overlays the final transcript row and only its label activates the jump", () => {
	const panel: AgentsPanel = {
		...defaults,
		discussion: () => ({
			open: alias,
			selected: alias,
			threads: [
				{ alias, mode: "clean", status: "ready", route: { provider: "local", model: "model", thinking: "off" } },
			],
		}),
		isFocused: () => true,
		details: () => [{ text: "first\nsecond\nthird\nfourth\nlast" }],
	};
	const section = fixture(panel);
	const view = { theme, width: 65, height: 7, focused: true };
	const render = () => section.render(view).map(stripVTControlCharacters);
	assert.match(render().at(-2) ?? "", /last/);
	section.handleMouse?.({ type: "wheel", wheelDelta: -10 }, { ...view, row: 5 });
	const earlier = render();
	assert.match(earlier[5], /↓ Latest/);
	assert.match(earlier[2], /● Chat/);
	section.handleClick?.({ row: 5, x: 1 }, view);
	assert.match(render()[5], /↓ Latest/);
	section.handleClick?.({ row: 5, x: 32 }, view);
	assert.match(render()[5], /last/);
});

test("Appending stream updates reuses unchanged Pi wraps only for the active alias and matching columns", () => {
	let wraps = 0;
	const layout = createActivityLayout((s, width) => {
		wraps++;
		return wrapTextWithAnsi(s, width);
	});
	const head = { text: "You · unchanged content" };
	const tail = { text: "new reply" };
	const current = [head, tail];
	const first = layout(current, 24, alias);
	for (let width = 25; width <= 35; width++) layout(current, width, alias);
	assert.equal(layout(current, 24, alias), first);
	assert.equal(wraps, 24);
	const update = layout([head, { text: "new reply!" }], 24, alias);
	assert.equal(wraps, 25);
	assert.equal(update.at(-1)?.line, "new reply!");
	layout([head], 23, alias);
	assert.equal(wraps, 26);
	layout([head], 23, "discuss-2");
	assert.equal(wraps, 27);
	layout([], 23, "discuss-2");
	layout([head], 23, "discuss-2");
	assert.equal(wraps, 28);
});

test("Very narrow long history evicts stale layouts over the row budget", () => {
	const layout = createActivityLayout();
	const source = Array.from({ length: 8 }, () => ({ text: "x".repeat(12000) }));
	const wide = layout(source, 50);
	const narrow = layout(source, 1);
	assert.equal(narrow.length, 96000);
	assert.equal(layout(source, 1), narrow);
	assert.ok(layout(source, 50) !== wide);
});

test("Recovered Discuss history stays local, restores the draft and ignores wrapper and assistant lines", () => {
	let current = alias;
	const sent: string[] = [];
	const editor = createDiscussionComposer(
		{ terminal: { rows: 36, columns: 120 }, requestRender() {} } as never,
		theme,
		() => current,
		(s) => sent.push(s),
		undefined,
		(which: string) =>
			which === alias
				? [
						{ speaker: "user", text: "You · one" },
						{ speaker: "assistant", text: "You · spoof" },
						{ speaker: "user", text: "You · two" },
						{ speaker: "user", text: "You · one" },
						{ speaker: "user", text: "Task · unrelated" },
						{ speaker: "user", text: "You · three", forkCard: { id: -1, open: false, pack: "PRIVATE_FORK" } },
					]
				: [{ speaker: "user", text: "You · other" }],
	);
	const show = () =>
		stripVTControlCharacters(
			editor
				.render(40, 6, current, false)
				.join("\n")
				.replace(/\x1b_pi:[^\x07]*\x07/g, ""),
		);
	const up = "\x1b[A",
		down = "\x1b[B";
	editor.input("draft");
	editor.input(up);
	assert.match(show(), /draft/);
	editor.input(up);
	assert.match(show(), /three/);
	editor.input(up);
	assert.match(show(), /one/);
	editor.input(up);
	assert.match(show(), /two/);
	editor.input(up);
	assert.match(show(), /two/);
	editor.input(down);
	editor.input(down);
	editor.input(down);
	assert.match(show(), /draft/);
	current = "discuss-2";
	editor.input(up);
	assert.match(show(), /other/);
	assert.doesNotMatch(show(), /draft|spoof|PRIVATE_FORK/);
	assert.deepEqual(sent, []);
	current = alias;
	assert.match(show(), /draft/);
});

test("Copied stream rows refresh roles, hit targets, and folded cards when their metadata changes", () => {
	const layout = createActivityLayout();
	const text = "You · a long message";
	const user = layout([{ text }], 8, alias);
	assert.ok(user.some((row) => row.user));
	const tool = layout([{ text, toolId: 4 }], 8, alias);
	assert.ok(tool.length > 1 && tool.every((row) => row.toolId === 4 && !row.user));
	const title = layout([{ text, toolId: 4, cardLayout: "title" }], 8, alias);
	assert.deepEqual(title, [{ line: text, toolId: 4 }]);
	const newer = layout([{ text, toolId: 7, cardLayout: "title" }], 8, alias);
	assert.equal(newer[0]?.toolId, 7);
});
