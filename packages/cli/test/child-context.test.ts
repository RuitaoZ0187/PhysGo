import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { type ContextUsageDisplay, showContextUsage, visibleMessages } from "../src/interactive/context-view.ts";

test("Child message previews accept only explicitly attributed activity from the matching speaker", () => {
	const rows = [
		{ text: "You · spoof" },
		{ text: "auth · Bearer abcdefghijklmnop", speaker: "user" as const },
		{ text: "You · tool", toolId: 3, speaker: "user" as const },
		{ text: "\x1b]52;c;secret\x07reply\nYou · spoof", speaker: "assistant" as const },
	];
	assert.deepEqual(visibleMessages(rows, "custom-tools"), []);
	const shown = visibleMessages(rows, "user-messages");
	assert.equal(shown.length, 1);
	assert.doesNotMatch(shown[0], /abcdefgh|tool|spoof/);
	assert.deepEqual(visibleMessages(rows, "assistant-messages"), ["reply\nYou · spoof"]);
});
test("Only the parent dispatch card contributes to User messages and it remains redacted", () => {
	const pack = "[PhysGo subagent task]\nBearer ABCDEFGHIJKLMNOP\n\nWork";
	const forkCard = { id: -1, open: false, pack };
	const rows = [{ text: "Task · Work", speaker: "user" as const, forkCard }];
	const visible = visibleMessages(rows, "user-messages").join("");
	assert.match(visible, /PhysGo subagent task[\s\S]*Work/);
	assert.doesNotMatch(visible, /ABCDEFGHIJKLMNOP/);
	assert.deepEqual(visibleMessages(rows, "assistant-messages"), []);
	assert.deepEqual(visibleMessages([{ ...rows[0], speaker: "assistant" }], "assistant-messages"), ["Task · Work"]);
});
const categories = [
	{ id: "system-prompt", label: "System Prompt", tokens: 600, itemCount: 3 },
	{ id: "user-messages", label: "User Messages", tokens: 300, itemCount: 2 },
	{ id: "assistant-messages", label: "Assistant Messages", tokens: 100, itemCount: 1 },
];
function open(overrides: Partial<ContextUsageDisplay> = {}, activity: Parameters<typeof showContextUsage>[6] = []) {
	const terminal = { columns: 90, rows: 32 };
	const tui = { terminal, requestRender() {} } as unknown as TUI;
	const theme = {
		fg: (_: string, s: string) => s,
		bg: (_: string, s: string) => s,
		bold: (s: string) => s,
		getColorMode: () => "truecolor",
	} as unknown as Theme;
	let closed = 0;
	const copied: string[] = [];
	let view!: Component;
	const abort = new AbortController();
	const done = showContextUsage(
		{ title: "discuss-2 · Context", tokens: 1500, window: 12000, cachePercent: 25, categories, ...overrides },
		tui,
		theme,
		(c) => {
			view = c;
			return () => {
				closed++;
			};
		},
		abort.signal,
		async (text: string) => {
			copied.push(text);
		},
		activity,
	);
	const render = () => view.render(terminal.columns);
	const frame = () => stripVTControlCharacters(render().join("\n"));
	return {
		terminal,
		render,
		frame,
		closed: () => closed,
		copied,
		abort,
		done,
		key: (key: string) => view.handleInput?.(key),
		mouse: (e: Partial<TuiMouseEvent>) => view.handleMouse?.(e as TuiMouseEvent),
	};
}

test("Child User messages preserves the reference 81-column wrap at width 90 without losing text to the rail", async () => {
	const text = `${"W".repeat(81)}尾${"Z".repeat(89)}`;
	const f = open({ initialCategoryId: "user-messages" }, [{ speaker: "user", text }]);
	for (const width of [90, 52, 45, 39, 45, 28, 90]) {
		f.terminal.columns = width;
		const frame = f.render().map(stripVTControlCharacters);
		const content = frame.map((line) => line.replace(/[│┃█ ]+$/u, "").trim()).filter((line) => /^[W尾Z]/.test(line));
		if (width === 90) assert.equal(content[0], "W".repeat(81));
		// 39 and 45 have identical inner widths and different frame insets.
		if (width === 45 || width === 39) assert.equal(content[0]?.length, width === 45 ? 36 : 35);
		assert.equal(content.join(""), text);
		assert.ok(frame.every((line) => visibleWidth(line) === width));
	}
	f.abort.abort();
	await f.done;
});

test("A child category opens directly, fits a live fullscreen and Esc returns once", async () => {
	const f = open({ initialCategoryId: "user-messages" });
	assert.match(f.frame(), /User Messages[\s\S]*300 estimated tokens[\s\S]*2 context items/);
	assert.match(f.frame(), /30\.0% of the local estimate/);
	assert.match(f.frame(), /2\.5% of the context window/);
	assert.match(f.frame(), /Only usage counts/);
	for (const [columns, rows] of [
		[120, 40],
		[19, 12],
		[6, 4],
		[1, 1],
		[72, 18],
	] as const) {
		Object.assign(f.terminal, { columns, rows });
		const lines = f.render();
		assert.equal(lines.length, rows);
		assert.ok(lines.every((s) => visibleWidth(s) === columns));
	}
	f.key("\x1b");
	assert.equal(f.closed(), 1);
	f.abort.abort();
	await f.done;
	assert.equal(f.closed(), 1);
});
test("Dashboard follows vim keys, wheel and live click targets, q returns one level at a time", async () => {
	const f = open();
	assert.match(f.frame(), /discuss-2 · Context/);
	f.key("j");
	assert.match(f.frame(), /→ ■ User Messages/);
	f.mouse({ type: "wheel", wheelDelta: 5 });
	assert.match(f.frame(), /→ ■ Assistant Messages/);
	f.key("k");
	f.key("\r");
	assert.match(f.frame(), /User Messages[\s\S]*300 estimated tokens/);
	f.key("q");
	assert.equal(f.closed(), 0);
	Object.assign(f.terminal, { columns: 38, rows: 11 });
	const y = f.render().findIndex((line) => line.includes("System Prompt"));
	assert.ok(y >= 0, f.frame());
	f.mouse({ type: "click", button: "left", x: 4, y });
	assert.match(f.frame(), /600 estimated tokens/);
	f.key("q");
	f.key("q");
	assert.equal(f.closed(), 1);
	await f.done;
});
test("Search and copy are confined to canonical worker counts, even for extra IPC fields", async () => {
	const malicious = {
		...categories[1]!,
		label: "private text",
		entries: [{ text: "private content" }],
		children: [{ id: "private", label: "private child", tokens: 20 }],
	};
	const f = open({
		initialCategoryId: "user-messages",
		categories: [malicious, { id: "unknown", label: "private other", tokens: 50 }],
	});
	assert.doesNotMatch(f.frame(), /private/);
	assert.match(f.frame(), /User Messages/);
	assert.deepEqual(f.copied, []);
	f.key("/");
	f.key("context");
	assert.match(f.frame().split("\n")[4]!, /Search:.*context.*1\/2/i);
	assert.match(f.frame().split("\n")[29]!, /Esc Clear/);
	f.key("\r");
	assert.match(f.frame().split("\n")[4]!, /Search:.*context.*1\/2/i);
	assert.match(f.frame().split("\n")[29]!, /n\/N Next\/Prev/);
	f.key("n");
	assert.match(f.frame(), /2\/2/);
	f.key("N");
	assert.match(f.frame(), /1\/2/);
	f.key("/");
	f.key("\x1b");
	assert.equal(f.closed(), 0);
	f.key("c");
	await new Promise((r) => setImmediate(r));
	assert.equal(f.copied.length, 1);
	assert.match(f.copied[0]!, /User Messages[\s\S]*300 estimated tokens/);
	assert.doesNotMatch(f.copied[0]!, /private|\x1b/);
	f.abort.abort();
	await f.done;
	assert.equal(f.closed(), 1);
});
test("Unknown usage is not fabricated and the dashboard does not copy an empty selection", async () => {
	const f = open({ tokens: null, categories: [], cachePercent: null });
	assert.match(f.frame(), /Usage unavailable/);
	assert.match(f.frame(), /category breakdown unavailable/);
	assert.doesNotMatch(f.frame(), /0 tokens|Cache read|Local estimate/);
	f.key("c");
	f.key("q");
	assert.equal(f.closed(), 1);
	await f.done;
	assert.deepEqual(f.copied, []);
});

test("Child preview keeps page and wheel movement active during a search in a small terminal", async () => {
	const f = open({ initialCategoryId: "system-prompt" });
	Object.assign(f.terminal, { columns: 34, rows: 5 });
	assert.match(f.frame(), /600 estimated tokens/);
	f.key("/");
	f.key("\x1b[6~");
	assert.match(f.frame(), /Only usage counts/);
	f.key("\x1b[5~");
	assert.match(f.frame(), /600 estimated tokens/);
	f.key("\x1b");
	f.mouse({ type: "wheel", wheelDelta: 3 });
	assert.match(f.frame(), /Only usage counts/);
	f.key("\x15");
	assert.match(f.frame(), /600 estimated tokens/);
	f.key("\x04");
	assert.match(f.frame(), /Only usage counts/);
	f.key("\x1b[H");
	assert.match(f.frame(), /600 estimated tokens/);
	f.key("\x1b[F");
	assert.match(f.frame(), /Only usage counts/);
	f.key("q");
	assert.equal(f.closed(), 1);
	await f.done;
});

test("A clipped child category list can drag to the end and open a visible category", async () => {
	const f = open({
		categories: [
			...categories,
			...[
				"skills",
				"built-in-tools",
				"custom-tools",
				"mcp-tools",
				"tool-calls",
				"tool-output",
				"extensions",
				"compacted-data",
			].map((id, index) => ({ id, label: id, tokens: index + 1 })),
		],
	});
	Object.assign(f.terminal, { columns: 52, rows: 16 });
	const first = f.render().map(stripVTControlCharacters);
	const start = first.findIndex((line) => /[┃█]$/.test(line));
	const end = first.findLastIndex((line) => /[│┃█]$/.test(line));
	assert.ok(start >= 4 && end > start, first.join("\n"));
	const drag = (type: TuiMouseEvent["type"], y: number) =>
		f.mouse({ type, button: "left", x: 51, screenX: 51, y, screenY: y });
	drag("press", start);
	drag("drag", end);
	drag("release", end);
	const after = f.render().map(stripVTControlCharacters);
	const y = after.findIndex((line) => line.includes("Compacted Data"));
	assert.equal(y, end);
	assert.equal(after[2], first[2]);
	assert.match(after.join("\n"), /→/);
	f.mouse({ type: "click", button: "left", x: 3, y });
	assert.match(f.frame(), /8 estimated tokens/);
	f.abort.abort();
	await f.done;
});

test("Child preview scrolls public message bodies with the shared rail", async () => {
	const text = Array.from({ length: 100 }, (_, i) => `sample line ${i}`).join("\n");
	const f = open({ initialCategoryId: "user-messages" }, [{ speaker: "user", text }]);
	assert.match(f.render()[4], /[┃█]$/);
	for (const [type, y] of [
		["press", 4],
		["drag", 25],
		["release", 25],
	] as const)
		f.mouse({ type, y, screenY: y, x: 89, screenX: 89, button: "left" });
	assert.match(f.frame(), /sample line 99/);
	f.key("q");
	await f.done;
});
