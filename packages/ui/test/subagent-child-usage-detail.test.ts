// Synthetic tests for the migrated child-usage reconstruction and agent detail view.
// Uses isolated temp fixtures under the repo .tmp dir; never touches real home,
// the network, or legacy plugin paths.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { DEFAULT_CATEGORY_COLORS } from "../src/context-view/config.ts";
import { buildChildContextLines, buildChildContextViewInput } from "../src/subagent-child-usage.ts";
import { AgentDetailView, type DetailAgent, selectDockHeight } from "../src/subagent-detail-view.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TEST_ROOT = path.join(REPO_ROOT, ".tmp", `ui-tests-${process.pid}`);
const ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[@-_])/g;

after(() => {
	rmSync(TEST_ROOT, { recursive: true, force: true });
});

function makeFixture(prefix: string): { base: string; workspace: string } {
	mkdirSync(TEST_ROOT, { recursive: true });
	const base = mkdtempSync(path.join(TEST_ROOT, prefix));
	const workspace = path.join(base, "workspace");
	mkdirSync(workspace, { recursive: true });
	return { base, workspace };
}

function writeJsonl(filePath: string, entries: readonly unknown[]): void {
	writeFileSync(filePath, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
}

function stripAnsi(text: string): string {
	return text.replace(ANSI_RE, "");
}

function mouseEvent(event: Pick<TuiMouseEvent, "type"> & Partial<TuiMouseEvent>): TuiMouseEvent {
	return {
		button: "left",
		x: 1,
		y: 0,
		screenX: 1,
		screenY: 0,
		width: 100,
		height: 30,
		shift: false,
		alt: false,
		ctrl: false,
		...event,
	};
}

const plainTheme = {
	fg: (_color: string, text: string) => String(text),
	bg: (_color: string, text: string) => String(text),
	bold: (text: string) => String(text),
	dim: (text: string) => String(text),
	appearance: "dark",
	getColorMode: () => "truecolor",
} as unknown as Theme;

function sessionFixtures(workspace: string): { file: string; entries: unknown[] } {
	const file = path.join(workspace, "child.jsonl");
	const entries = [
		{ type: "session", version: 3, id: "sub-1", timestamp: new Date().toISOString(), cwd: workspace },
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: new Date().toISOString(),
			message: { role: "user", content: [{ type: "text", text: "hi ".repeat(100) }], timestamp: 1 },
		},
		{
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: new Date().toISOString(),
			message: {
				role: "assistant",
				content: [{ type: "text", text: "reply ".repeat(80) }],
				stopReason: "stop",
				timestamp: 2,
			},
		},
	];
	writeJsonl(file, entries);
	return { file, entries };
}

test("child-usage reconstructs categories and preview input from a child session", () => {
	const fx = makeFixture("child-usage-");
	const { file } = sessionFixtures(fx.workspace);
	const result = buildChildContextLines(file, {
		width: 50,
		theme: plainTheme,
		modelLabel: "offline/offline-model",
		contextWindow: 32000,
		contextUsage: { tokens: 150, window: 32000, percent: 0.5 },
		reserveTokens: 16384,
	});
	assert.equal(result.available, true, result.error);
	const joined = stripAnsi(result.lines.join("\n"));
	assert.match(joined, /Context Usage/);
	assert.match(joined, /User messages/);
	assert.match(joined, /Assistant messages/);
	assert.equal(result.hitMap.size > 0, true);
	const userCategory = result.categories.find((category) => category.id === "user-messages");
	assert.ok(userCategory);
	const assistantCategory = result.categories.find((category) => category.id === "assistant-messages");
	assert.ok(assistantCategory);
	assert.ok([...result.hitMap.values()].includes("user-messages"), "user row is mouse-hittable");
	assert.ok([...result.hitMap.values()].includes("assistant-messages"), "assistant row is mouse-hittable");
	assert.equal(result.selectedCategoryId, userCategory.id);
	assert.ok(result.viewInput);
	assert.match(result.viewInput.usage.modelLabel ?? "", /offline\/offline-model/);
	assert.equal(result.viewInput.usage.reported?.tokens, 150);
	assert.equal(result.viewInput.usage.reported?.contextWindow, 32000);
	assert.equal(result.viewInput.usage.autoCompactReserveTokens, 16384);
	assert.match(result.viewInput.notices?.join("\n") ?? "", /Offline reconstruction/);

	const viewInput = buildChildContextViewInput(file, {
		modelLabel: "offline/offline-model",
		contextWindow: 32000,
		contextUsage: { tokens: 150, window: 32000, percent: 0.5 },
		reserveTokens: 16384,
	});
	assert.equal(viewInput.available, true, viewInput.error);
	assert.ok(viewInput.input);
	const userUsageCategory = viewInput.input.usage.categories.find((category) => category.id === "user-messages");
	assert.ok(userUsageCategory?.entries?.length);
	assert.match(userUsageCategory.entries[0].text, /hi hi hi/);
	assert.deepEqual(userUsageCategory.entries[0].breadcrumb, ["user"]);
	assert.ok(viewInput.categories.some((category) => category.id === "assistant-messages"));
});

test("child-usage reports no-session and unreadable-session unavailability honestly", () => {
	const missing = buildChildContextLines(undefined, { width: 50, theme: plainTheme });
	assert.equal(missing.available, false);
	assert.match(missing.lines.join("\n"), /Context data unavailable \(no session yet\)/);
	assert.equal(missing.hitMap.size, 0);
	assert.deepEqual(missing.categories, []);
	assert.equal(missing.error, "no session file");

	const missingInput = buildChildContextViewInput(undefined, { modelLabel: "offline/offline-model" });
	assert.equal(missingInput.available, false);
	assert.deepEqual(missingInput.categories, []);
	assert.equal(missingInput.error, "no session file");
	assert.equal(missingInput.input, undefined);

	const fx = makeFixture("child-usage-missing-");
	const unreadable = buildChildContextLines(path.join(fx.workspace, "absent.jsonl"), {
		width: 50,
		theme: plainTheme,
	});
	assert.equal(unreadable.available, false);
	assert.match(unreadable.lines.join("\n"), /Context data unavailable \(session not materialized\/readable\)/);
	assert.equal(unreadable.hitMap.size, 0);
});

test("child-usage loads explicit agentDir config colors and falls back on invalid config", () => {
	const fx = makeFixture("child-usage-config-");
	const { file } = sessionFixtures(fx.workspace);
	const baseOptions = {
		modelLabel: "offline/offline-model",
		contextWindow: 32000,
		contextUsage: { tokens: 150, window: 32000, percent: 0.5 },
		reserveTokens: 16384,
	};

	const badJsonDir = path.join(fx.base, "agent-bad-json");
	const badColorDir = path.join(fx.base, "agent-bad-color");
	const goodDir = path.join(fx.base, "agent-good");
	const noConfigDir = path.join(fx.base, "agent-no-config");
	mkdirSync(badJsonDir, { recursive: true });
	mkdirSync(badColorDir, { recursive: true });
	mkdirSync(goodDir, { recursive: true });
	mkdirSync(noConfigDir, { recursive: true });
	writeFileSync(path.join(badJsonDir, "context-view.json"), "{ not valid json", "utf8");
	writeFileSync(
		path.join(badColorDir, "context-view.json"),
		JSON.stringify({ userMessagesColor: "definitely-not-a-color" }),
		"utf8",
	);
	writeFileSync(path.join(goodDir, "context-view.json"), JSON.stringify({ userMessagesColor: "#112233" }), "utf8");

	const good = buildChildContextViewInput(file, { ...baseOptions, agentDir: goodDir });
	assert.equal(good.available, true, good.error);
	assert.equal(good.input?.categoryColors.get("user-messages"), "#112233");
	assert.equal(
		good.input?.categoryColors.get("assistant-messages"),
		DEFAULT_CATEGORY_COLORS.get("assistant-messages"),
	);

	const badJson = buildChildContextViewInput(file, { ...baseOptions, agentDir: badJsonDir });
	assert.equal(badJson.available, true, badJson.error);
	assert.equal(badJson.input?.categoryColors.get("user-messages"), DEFAULT_CATEGORY_COLORS.get("user-messages"));

	const badColor = buildChildContextViewInput(file, { ...baseOptions, agentDir: badColorDir });
	assert.equal(badColor.available, true, badColor.error);
	assert.equal(badColor.input?.categoryColors.get("user-messages"), DEFAULT_CATEGORY_COLORS.get("user-messages"));

	const noConfig = buildChildContextViewInput(file, { ...baseOptions, agentDir: noConfigDir });
	assert.equal(noConfig.available, true, noConfig.error);
	assert.equal(noConfig.input?.categoryColors.get("user-messages"), DEFAULT_CATEGORY_COLORS.get("user-messages"));
});

test("detail view renders transcript + context dock, switches agent, drags dock height, selects categories and closes", () => {
	const fx = makeFixture("detail-view-");
	const file = path.join(fx.workspace, "child.jsonl");
	writeJsonl(file, [
		{ type: "session", version: 3, id: "sub-1", timestamp: new Date().toISOString(), cwd: fx.workspace },
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: new Date().toISOString(),
			message: { role: "user", content: [{ type: "text", text: "DETAIL_USER_TEXT" }], timestamp: 1 },
		},
		{
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: new Date().toISOString(),
			message: {
				role: "assistant",
				content: [{ type: "text", text: "DETAIL_ASSIST_TEXT" }],
				stopReason: "stop",
				timestamp: 2,
			},
		},
	]);
	const agents: Record<string, DetailAgent> = {
		"worker-1": {
			alias: "worker-1",
			role: "worker",
			label: "job one",
			status: "idle",
			route: { provider: "offline", model: "offline-model", thinking: "high" },
			taskMode: "evidence",
			sessionFile: file,
			sessionState: "materialized",
			contextWindow: 32000,
			contextUsage: { tokens: 150, window: 32000, percent: 0.5, usablePercent: 1, cacheHitRate: 98 },
			context: { mode: "clean" },
			outcome: { verdict: "pass" },
		},
		"worker-2": {
			alias: "worker-2",
			role: "worker",
			label: "job two",
			status: "offline",
			route: { provider: "offline", model: "offline-model", thinking: "high" },
			taskMode: "artifact",
			sessionFile: file,
			sessionState: "materialized",
			contextWindow: 32000,
			contextUsage: { tokens: 100, window: 32000, percent: 0.3 },
			context: { mode: "brief" },
			outcome: { verdict: "needs_revision" },
		},
	};
	let doneCalls = 0;
	let persistedHeight: number | null = null;
	const openedCategories: string[] = [];
	let renderRequests = 0;
	const tui = {
		terminal: { rows: 30, columns: 100 },
		requestRender() {
			renderRequests++;
		},
	} as unknown as TUI;
	const view = new AgentDetailView({
		tui,
		theme: plainTheme,
		done: () => {
			doneCalls++;
		},
		getAgent: (alias) => agents[alias],
		initialAlias: "worker-1",
		initialDockHeight: 8,
		onDockHeightChange: (height) => {
			persistedHeight = height;
		},
		getReserveTokens: () => 16384,
		onCategoryOpen: (categoryId) => {
			openedCategories.push(categoryId);
		},
	});
	view.refresh();
	assert.equal(renderRequests, 1);

	const lines = view.render(80);
	assert.equal(lines.length, 30);
	const joined = stripAnsi(lines.join("\n"));
	assert.match(joined, /worker-1 · job one/);
	assert.match(joined, /DETAIL_USER_TEXT/);
	assert.match(joined, /DETAIL_ASSIST_TEXT/);
	assert.match(joined, /Context/);
	assert.match(joined, /Context Usage/);
	assert.match(joined, /cache 98% {2}ctx 0\.5%/);
	assert.match(joined, /verdict=pass/);

	assert.equal(view.switchAgent("missing"), false);
	assert.equal(view.switchAgent("worker-2"), true);
	const lines2 = stripAnsi(view.render(80).join("\n"));
	assert.match(lines2, /worker-2 · job two/);
	assert.match(lines2, /verdict=needs_revision/);

	view.handleInput("\x1b");
	assert.equal(doneCalls, 1);
	view.handleInput("\t");
	const rendered = view.render(80);
	const dividerRow = rendered.findIndex((line) => stripAnsi(line).includes("● Context"));
	assert.ok(dividerRow > 0);

	// Drag the divider upward: dock grows and the new height is reported on release.
	const press = view.handleMouse(mouseEvent({ type: "press", y: dividerRow, screenY: 100 }));
	assert.equal(press?.handled, true);
	const drag = view.handleMouse(mouseEvent({ type: "drag", y: dividerRow, screenY: 92 }));
	assert.equal(drag?.handled, true);
	assert.equal(persistedHeight, null, "height is persisted only when the drag releases");
	const release = view.handleMouse(mouseEvent({ type: "release", y: dividerRow, screenY: 92 }));
	assert.equal(release?.handled, true);
	assert.ok(persistedHeight !== null && persistedHeight > 8, `persisted height ${persistedHeight}`);

	// Up/Down select Context categories directly, auto-reveal, and Enter opens them.
	view.render(80);
	view.handleInput("\x1b[B");
	let selectedText = stripAnsi(view.render(80).join("\n"));
	assert.match(selectedText, /→\s*■\s*Assistant messages/);
	view.handleInput("\r");
	assert.equal(openedCategories.at(-1), "assistant-messages");
	view.handleInput("\x1b[A");
	selectedText = stripAnsi(view.render(80).join("\n"));
	assert.match(selectedText, /→\s*■\s*User messages/);
	view.handleInput("\r");
	assert.equal(openedCategories.at(-1), "user-messages");

	// Clicking a category row opens its content too.
	const clickRendered = view.render(80);
	const divider2 = clickRendered.findIndex((line) => stripAnsi(line).includes("● Context"));
	const userRow = clickRendered.findIndex(
		(line, index) => index > divider2 && stripAnsi(line).includes("User messages"),
	);
	assert.ok(userRow > divider2);
	const click = view.handleMouse(mouseEvent({ type: "click", y: userRow, screenY: userRow }));
	assert.equal(click?.handled, true);
	assert.equal(openedCategories.at(-1), "user-messages");

	// Wheel scrolls the dock when the pointer is on/below the divider; opposite delta returns.
	const beforeWheel = stripAnsi(view.render(80).join("\n"));
	const wheelDown = view.handleMouse(mouseEvent({ type: "wheel", wheelDelta: 1, y: dividerRow + 1, screenY: 0 }));
	assert.equal(wheelDown?.handled, true);
	assert.equal(wheelDown?.render, true);
	const afterWheelDown = stripAnsi(view.render(80).join("\n"));
	assert.notEqual(afterWheelDown, beforeWheel, "wheel down scrolls the context dock");
	const wheelUp = view.handleMouse(mouseEvent({ type: "wheel", wheelDelta: -1, y: dividerRow + 1, screenY: 0 }));
	assert.equal(wheelUp?.handled, true);
	assert.equal(stripAnsi(view.render(80).join("\n")), beforeWheel, "wheel up restores the dock viewport");
	const wheelTop = view.handleMouse(mouseEvent({ type: "wheel", wheelDelta: 1, y: 2, screenY: 0 }));
	assert.equal(wheelTop?.handled, true);

	// dispose clears an in-flight divider drag so a later release does not persist a height.
	const dividerBeforeDispose = view.render(80).findIndex((line) => stripAnsi(line).includes("● Context"));
	view.handleMouse(mouseEvent({ type: "press", y: dividerBeforeDispose, screenY: 100 }));
	view.handleMouse(mouseEvent({ type: "drag", y: dividerBeforeDispose, screenY: 90 }));
	const heightBeforeDispose = persistedHeight;
	view.dispose();
	view.handleMouse(mouseEvent({ type: "release", y: dividerBeforeDispose, screenY: 90 }));
	assert.equal(persistedHeight, heightBeforeDispose);
	view.invalidate();
});

test("selectDockHeight clamps to transcript-safe bounds", () => {
	assert.equal(selectDockHeight(8, 30), 8);
	assert.equal(selectDockHeight(1, 30), 4);
	assert.equal(selectDockHeight(100, 30), 23);
	assert.equal(selectDockHeight(1, 12), 4);
	assert.equal(selectDockHeight(100, 12), 5);
});
