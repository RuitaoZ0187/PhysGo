import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { InjectionSnapshot } from "@physgo/context-view";
import { loadSidebarConfig, type SidebarRenderContext } from "@physgo/ui";
import { createSidebar } from "../src/interactive/sidebar.ts";
import { createContextSection } from "../src/interactive/sidebar-context.ts";
import { injectionOverlay } from "./fixtures/context-injections.ts";

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "physgo-sidebar-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	const warnings: string[] = [];
	const create = () =>
		createSidebar(
			() => assert.fail("preferences must not read a session"),
			() => "",
			() => false,
			{
				agentDir,
				notify: (text) => warnings.push(text),
			},
		);
	return { root, agentDir, warnings, create };
}

test("Sidebar panel preferences preserve order, fixed Discuss and selection across controllers", async (t) => {
	const fx = fixture(t);
	const sidebar = fx.create();
	await sidebar.openSettings((create) =>
		create((component) => {
			const frame = () => component.render(90).join("\n");
			assert.match(
				frame(),
				/State +enabled[\s\S]*Chat \(fixed\) +fixed[\s\S]*Plan +enabled[\s\S]*Subagents +enabled[\s\S]*Context +enabled/,
			);
			assert.match(frame(), /Panel id: state/);
			for (const width of [42, 90]) {
				const lines = component.render(width);
				assert.match(lines[0]!, /^╭─ Sidebar panels .*╮$/);
				assert.match(lines.at(-1)!, /^╰─+╯$/);
				assert.ok(lines.every((line) => visibleWidth(line) === width));
				const y = lines.findIndex((line) => line.includes("Plan "));
				const mouse = {
					type: "press",
					button: "left",
					x: 5,
					y,
					screenX: 5,
					screenY: y,
					ctrl: false,
					shift: false,
					alt: false,
					width,
					height: lines.length,
				} as const;
				component.handleMouse?.({ ...mouse, x: 0 });
				assert.match(frame(), /→ State/);
				component.render(width);
				component.handleMouse?.(mouse);
				assert.match(frame(), /→ Plan/);
				component.handleInput?.("\x1b[A");
				component.handleInput?.("\x1b[A");
			}
			queueMicrotask(() => {
				component.handleInput?.("\x1b[B");
				component.handleInput?.("\r");
				assert.match(frame(), /Chat · always enabled \(cannot be disabled\)/);
				component.handleInput?.("\x1b[B");
				component.handleInput?.("\x1b[B");
				component.handleInput?.(" ");
				assert.match(frame(), /→ Subagents +disabled/);
				component.handleInput?.("\x1b[B");
				component.handleInput?.("\r");
				assert.match(frame(), /→ Context +disabled/);
				component.handleInput?.("\x1b");
			});
			return () => {};
		}, new AbortController().signal),
	);
	assert.deepEqual(loadSidebarConfig(fx.agentDir).disabledPanels, ["subagents", "context"]);
	sidebar.toggle("context");
	assert.equal(fx.warnings.length, 1);
	sidebar.toggle("discuss");
	sidebar.toggle();
	const restored = fx.create();
	await restored.openSettings((create) =>
		create((component) => {
			assert.match(component.render(90).join("\n"), /Subagents +disabled[\s\S]*Context +disabled/);
			queueMicrotask(() => component.handleInput?.("\x1b"));
			return () => {};
		}, new AbortController().signal),
	);
	assert.equal(loadSidebarConfig(fx.agentDir).activePanel, "discuss");
	assert.equal(loadSidebarConfig(fx.agentDir).open, false);
	restored.toggle();
	assert.equal(loadSidebarConfig(fx.agentDir).open, true);
});

test("Sidebar ignores a symlinked settings file and avoids changing the linked profile", async (t) => {
	const fx = fixture(t);
	const old = join(fx.root, "old-sidebar.json");
	const original = JSON.stringify({ schemaVersion: 1, disabledPanels: ["plan"], open: false });
	writeFileSync(old, original);
	symlinkSync(old, join(fx.agentDir, "sidebar.json"));
	const sidebar = fx.create();
	await sidebar.openSettings((create) =>
		create((component) => {
			assert.match(component.render(90).join("\n"), /Plan +enabled/);
			queueMicrotask(() => component.handleInput?.("\x1b"));
			return () => {};
		}, new AbortController().signal),
	);
	sidebar.toggle("plan");
	assert.equal(readFileSync(old, "utf8"), original);
	assert.deepEqual(fx.warnings, ["Sidebar settings could not be saved."]);
});

test("Context displays usage and opens category details without rendering message and prompt text", () => {
	let projections = 0;
	const session = {
		model: { id: "synthetic", api: "openai-responses", provider: "mock", contextWindow: 2000 },
		systemPrompt: "Confidential prompt marker",
		getAllTools: () => [],
		getActiveToolNames: () => [],
		getContextUsage: () => ({ tokens: 124, percent: 6.2, contextWindow: 2000 }),
		sessionManager: {
			buildSessionProjection: () => {
				projections++;
				return { messages: [{ role: "user", content: "Confidential chat marker", timestamp: 1 }] };
			},
			getBranch: () => [],
			getCwd: () => "/isolated",
			getSessionId: () => "session",
			getLeafId: () => "leaf",
		},
	} as unknown as AgentSession;
	const section = createContextSection(() => session);
	const context: SidebarRenderContext = {
		width: 60,
		height: 15,
		focused: true,
		theme: {
			fg: (_token: string, text: string) => text,
			bg: (_token: string, text: string) => text,
		},
	};
	const opened: string[] = [];
	const real = createContextSection(
		() => session,
		undefined,
		(id) => opened.push(id),
	);
	const full = { ...context, width: 41, height: 40, focused: false };
	const legend = real.render(full);
	assert.match(legend.join("\n").replace(/\s+/g, " "), /synthetic Next · Est\. 124 \/ 2k \(6\.2%\)/);
	assert.doesNotMatch(legend.join("\n"), /Request snapshot|Capacity: U/);
	assert.equal(real.handleInput?.("d", full), true);
	const diagnostics = real.render(full);
	assert.match(diagnostics.join("\n").replace(/\s+/g, " "), /Request snapshot: none live · current estimate only/);
	assert.match(
		diagnostics.join("\n").replace(/\s+/g, " "),
		/Capacity: U 2k = 2k - reserve 0 · text 6 \/ B 1k · 65% R 1\.3k · P\(80%\) 1\.6k · to P 1\.5k/,
	);
	assert.equal(real.handleInput?.("\x1b", full), true);
	assert.deepEqual(real.render(full), legend);
	assert.match(legend.join("\n"), /\n\n Categories\n→ ■ System Prompt .*\n {2}■ User/);
	assert.match(
		legend.join("\n"),
		/Map:\n {2}■ - Single category\n {2}◧ - Shared, largest shown\n {2}⛶ - Block \d+ \(0.4%\)/,
	);
	assert.doesNotMatch(legend.join("\n"), /Confidential/);
	assert.equal(real.handleInput?.("\x1b[F", full), true);
	assert.equal(real.handleInput?.("\r", full), true);
	assert.equal(opened.length, 1);
	const narrow = real.render({ ...full, width: 16 });
	const user = narrow.findIndex((line) => line.includes("User"));
	assert.ok(user > 0);
	assert.match(narrow[user + 1], /Messages/);
	assert.match(narrow[user + 2], /\d+ · \d/);
	assert.equal(real.handleClick?.({ row: user + 2, x: 0 }, full), true);
	assert.equal(opened.length, 2);
	assert.equal(opened[0], opened[1]);
	const compact = section.render({ ...context, height: 4 });
	assert.match(compact.slice(0, 4).join("\n"), /Context Usage[\s\S]*synthetic/);
	assert.match(compact.join("\n"), /Context Usage[\s\S]*Categories[\s\S]*System Prompt/);
	assert.equal(section.handleInput?.("\x1b[H", context), true);
	assert.equal(
		section.revealLine?.(),
		compact.findIndex((line) => line.includes("System Prompt")),
	);
	assert.equal(section.handleInput?.("i", context), false);
	const overview = section.render(context);
	assert.match(
		overview.join("\n"),
		/synthetic[\s\S]*Next · Est\. 124 \/ 2k \(6.2%\)[\s\S]*Categories[\s\S]*→ ■ System Prompt/,
	);
	assert.doesNotMatch(overview.join("\n"), /Confidential/);
	assert.match(overview.join("\n"), /◧|■/);
	assert.match(overview.join("\n"), /Free Space[\s\S]*Map:[\s\S]*Block 8 \(0.4%\)/);
	assert.equal(section.handleInput?.("\x1b[B", context), true);
	assert.match(section.render(context).join("\n"), /→ ■ User/);
	assert.equal(section.handleInput?.("\r", context), true);
	const userDetails = section.render(context).join("\n");
	assert.match(userDetails, /User.*details[\s\S]*estimated tokens/);
	assert.doesNotMatch(userDetails, /Confidential/);
	assert.equal(section.handleInput?.("\x1b", context), true);
	const promptRow = section.render(context).findIndex((line) => line.includes("System Prompt"));
	assert.equal(section.handleClick?.({ row: promptRow, x: 1 }, context), true);
	const promptDetails = section.render(context).join("\n");
	assert.match(promptDetails, /System Prompt details/);
	assert.doesNotMatch(promptDetails, /Confidential/);
	assert.equal(projections, 1, "redraw and category navigation reuse the measured branch");
});

test("Injections opens a redacted preview on one click, consumes the second click and returns to the same row", async () => {
	const source = { id: "synthetic", label: "Synthetic source", native: true };
	const privateText = "Distinct preview phrase";
	const sentinel = `sk-${"fixture".repeat(8)}`;
	const snapshot: InjectionSnapshot = {
		totalTokens: 24,
		groups: [
			{
				source,
				totalTokens: 24,
				items: [
					{
						id: "system",
						kind: "base-prompt",
						label: "System Prompt",
						tokens: 24,
						chars: 96,
						text: privateText,
						source,
						children: [
							{
								id: "child",
								kind: "base-prompt",
								label: "Rules",
								tokens: 24,
								chars: 96,
								text: `${privateText}\napi_key=${sentinel}\n\x1b[2J\u202E`,
								source,
								sections: [
									{
										label: "Project Rules",
										tokens: 24,
										text: `${privateText}\napi_key=${sentinel}\n\x1b[2J\u202E`,
									},
								],
							},
						],
					},
				],
			},
		],
	};

	const f = injectionOverlay(snapshot);
	assert.match(
		f.frame(),
		/Context Injections · \[Latest Request\][\s\S]*Synthetic source[\s\S]*System Prompt[\s\S]*Rules[\s\S]*TOTAL/,
	);
	assert.doesNotMatch(f.frame(), /1\. Synthetic source|Back|Distinct preview phrase|sk-fixture/);
	const y = f.render().findIndex((line) => line.includes("Rules"));
	assert.ok(y > 0);
	const group = f.render().findIndex((line) => line.includes("Synthetic source"));
	assert.ok(group > 0);
	f.key("j");
	f.mouse({ type: "click", button: "left", x: 7, y: group });
	assert.match(f.frame(), /→ .*Synthetic source/);
	assert.doesNotMatch(f.frame(), /Distinct preview phrase/);
	f.mouse({ type: "click", button: "left", x: 7, y, clickCount: 1 });
	assert.match(f.frame(), /Rules[\s\S]*24 tokens[\s\S]*Project Rules[\s\S]*Distinct preview phrase[\s\S]*redacted/iu);
	assert.doesNotMatch(f.render().join("\n"), /\x1b\[2J|\u202e|sk-fixture/u);
	const beforeSecondClick = f.frame();
	const second = f.mouse({ type: "click", button: "left", x: 7, y, clickCount: 2 });
	assert.ok(typeof second === "object" && second.handled);
	assert.equal(f.frame(), beforeSecondClick);
	// Native overlay hit-testing consumes the main chat, but plain text gestures belong to Pi.
	const bodyY = f.render().findIndex((line) => line.includes(privateText));
	assert.equal(f.mouse({ type: "press", button: "left", x: 6, y: bodyY }), undefined);
	assert.equal(f.mouse({ type: "drag", button: "left", x: f.terminal.columns - 1, y: bodyY }), undefined);
	assert.equal(f.mouse({ type: "release", button: "left", x: f.terminal.columns - 1, y: bodyY }), undefined);
	f.key("c");
	await Promise.resolve();
	assert.match(f.copied.join(""), /Distinct preview phrase[\s\S]*redacted/i);
	assert.doesNotMatch(f.copied.join(""), /[\x1b\u202e]|sk-fixture/u);
	assert.ok(snapshot.groups[0]!.items[0]!.children![0]!.sections![0]!.text.includes(sentinel));
	f.key("\x1b");
	assert.match(f.frame(), /→ .*Rules/);
	assert.equal(f.closed(), 0);
	f.key("/");
	const filteredY = f.render().findIndex((line) => line.includes("Rules"));
	f.mouse({ type: "click", button: "left", x: 7, y: filteredY });
	assert.match(f.frame(), /Project Rules[\s\S]*Distinct preview phrase/);
	f.key("\x1b");
	assert.match(f.frame(), /→ .*Rules/);
	f.key("\x1b");
	await f.done;
	assert.equal(f.closed(), 1);
});
test("Injections resizes and supports independent dragging of list and preview, with no input after disposal", async () => {
	const source = { id: "demo", label: "Demo", native: true };
	const items = Array.from({ length: 55 }, (_, i) => ({
		id: String(i),
		kind: "base-prompt" as const,
		label: `Demo ${i}`,
		tokens: 5,
		chars: 500,
		source,
		text: `${"wrapped\n".repeat(50)}End of preview`,
	}));
	const f = injectionOverlay({ groups: [{ source, items, totalTokens: 275 }], totalTokens: 275 });
	for (const [columns, rows] of [
		[120, 14],
		[1, 1],
		[8, 3],
		[27, 12],
		[78, 24],
	] as const) {
		Object.assign(f.terminal, { columns, rows });
		const lines = f.render();
		assert.equal(lines.length, rows);
		assert.ok(lines.every((line) => visibleWidth(line) <= columns));
	}
	function drag() {
		const x = f.terminal.columns - 1;
		const track = f
			.render()
			.map((row, i) => (/[┃│]$/.test(stripVTControlCharacters(row)) ? i : -1))
			.filter((i) => i >= 0);
		assert.ok(track.length > 1, f.frame());
		const hit = f.mouse({ type: "press", button: "left", x, y: track[0]! });
		assert.ok(typeof hit === "object" && hit.capture);
		f.mouse({ type: "drag", button: "left", x, y: track.at(-1)! });
		f.mouse({ type: "release", button: "left", x, y: track.at(-1)! });
	}
	drag();
	assert.match(f.frame(), /→ .*Demo 54/);
	f.key("\r");
	assert.doesNotMatch(f.frame(), /End of preview/);
	drag();
	assert.match(f.frame(), /End of preview/);
	f.key("\x1b");
	assert.match(f.frame(), /→ .*Demo 54/);
	f.abort.abort();
	await f.done;
	f.key("c");
	assert.equal(f.copied.length, 0);
	assert.equal(f.closed(), 1);
});
