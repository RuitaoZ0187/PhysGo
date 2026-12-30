// @ts-nocheck
// Pure/view sidebar UI assertions migrated from the legacy sidebar plugin:
// geometry, panel model, strict config, registry/host controls and SidebarView.
// Uses isolated temp dirs only; never touches the real home/agent dir.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as config from "../src/sidebar-config.ts";
import * as geometry from "../src/sidebar-geometry.ts";
import * as model from "../src/sidebar-model.ts";
import * as registry from "../src/sidebar-registry.ts";
import * as text from "../src/sidebar-text.ts";
import { buildTabBar, fitLine, SidebarView } from "../src/sidebar-view.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TEST_ROOT = path.join(REPO_ROOT, ".tmp", `ui-tests-${process.pid}`);
const LAYOUT_NODE = Symbol.for("@earendil-works/pi-tui/layout-node");

const plainTheme = {
	fg: (_color, value) => String(value),
	bg: (_color, value) => String(value),
	bold: (value) => String(value),
	dim: (value) => String(value),
	appearance: "dark",
	getColorMode: () => "truecolor",
};

function makeTempDir(prefix = "sidebar-") {
	mkdirSync(TEST_ROOT, { recursive: true });
	return mkdtempSync(path.join(TEST_ROOT, prefix));
}

function cleanupDir(dir) {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		// ignore cleanup errors
	}
	try {
		rmdirSync(TEST_ROOT);
	} catch {
		// non-empty or already removed
	}
}

function entry(id, panelId, options = {}) {
	return {
		definition: {
			id,
			panelId,
			panelTitle: options.panelTitle,
			panelOrder: options.panelOrder,
			order: options.order,
			render: options.render ?? (() => []),
		},
		registrationId: options.registrationId ?? 1,
	};
}

// ---------------------------------------------------------------- geometry

test("geometry: split anchors, ratio clamping and compact height bounds", () => {
	assert.equal(geometry.CHAT_MIN_COLUMNS, 64);
	assert.equal(geometry.PANEL_MIN_COLUMNS, 28);
	assert.equal(geometry.DIVIDER_COLUMNS, 1);
	assert.equal(geometry.SPLIT_MIN_COLUMNS, 93);
	assert.equal(geometry.DEFAULT_RATIO, 0.68);
	assert.equal(geometry.MIN_SPLIT_ROWS, 10);

	assert.equal(geometry.canSplit(92), false);
	assert.equal(geometry.canSplit(93), true);
	assert.equal(geometry.canSplit(93, 9), false);
	assert.equal(geometry.canSplit(93, 10), true);

	assert.deepEqual(geometry.resolveSplit(120, 0.68), { chat: 81, panel: 38 });
	assert.deepEqual(geometry.resolveSplit(93, 0.68), { chat: 64, panel: 28 });
	assert.deepEqual(geometry.resolveSplit(80, 0.68), { chat: 51, panel: 28 });
	assert.equal(geometry.resolveSidebarGeometry({ columns: 92, rows: 30, open: true, ratio: 0.68 }), null);
	assert.deepEqual(geometry.resolveSidebarGeometry({ columns: 93, rows: 30, open: true, ratio: 0.68 }), {
		chat: 64,
		panel: 28,
	});
	assert.equal(geometry.resolveSidebarGeometry({ columns: 120, rows: 30, open: false, ratio: 0.68 }), null);
	assert.equal(geometry.resolveSidebarGeometry({ columns: 93, rows: 9, open: true, ratio: 0.68 }), null);

	assert.deepEqual(geometry.ratioRange(0), { min: 0, max: 1 });
	assert.equal(geometry.clampRatio(120, -1), 64 / 120);
	assert.equal(geometry.clampRatio(120, 10), (120 - 29) / 120);
	assert.equal(geometry.clampRatio(120, Number.NaN), geometry.DEFAULT_RATIO);
	assert.equal(geometry.clampRatio(120, Number.POSITIVE_INFINITY), geometry.DEFAULT_RATIO);

	assert.equal(geometry.DEFAULT_COMPACT_HEIGHT, 8);
	assert.equal(geometry.MIN_COMPACT_HEIGHT, 4);
	assert.equal(geometry.MAX_COMPACT_HEIGHT, 20);
	assert.equal(geometry.maxCompactHeight(30), 20);
	assert.equal(geometry.maxCompactHeight(24), 16);
	assert.equal(geometry.maxCompactHeight(12), 4);
	assert.equal(geometry.maxCompactHeight(0), 4);
	assert.equal(geometry.maxCompactHeight(-3), 4);
	assert.equal(geometry.maxCompactHeight(Number.NaN), 4);
	assert.equal(geometry.clampCompactHeight(24, 8), 8);
	assert.equal(geometry.clampCompactHeight(24, 999), 16);
	assert.equal(geometry.clampCompactHeight(24, -5), 4);
	assert.equal(geometry.clampCompactHeight(24, Number.NaN), 8);
	assert.equal(geometry.clampCompactHeight(12, 8), 4);
});

// ---------------------------------------------------------------- model

function discussEntry(registrationId = 9) {
	return entry("discuss.threads", "discuss", {
		panelTitle: "Discuss",
		panelOrder: 6,
		registrationId,
	});
}

test("model: panel grouping, ordering, fixed panels and active resolution", () => {
	const entries = [
		entry("plan.todo", "plan", { panelTitle: "Plan", panelOrder: 10, order: 20, registrationId: 1 }),
		entry("plan.goal", "plan", { panelTitle: "Plan", panelOrder: 10, order: 10, registrationId: 2 }),
		entry("jobs", "jobs", { panelTitle: "Jobs", panelOrder: 20, order: 0, registrationId: 3 }),
		entry("subs", "subagents", { panelTitle: "Subagents", panelOrder: 5, order: 0, registrationId: 4 }),
		discussEntry(5),
	];
	const groups = model.buildPanelGroups(entries);
	assert.deepEqual(
		groups.map((group) => ({
			id: group.id,
			title: group.title,
			sections: group.sections.map((section) => section.definition.id),
		})),
		[
			{ id: "subagents", title: "Subagents", sections: ["subs"] },
			{ id: "discuss", title: "Discuss", sections: ["discuss.threads"] },
			{ id: "plan", title: "Plan", sections: ["plan.goal", "plan.todo"] },
			{ id: "jobs", title: "Jobs", sections: ["jobs"] },
		],
	);

	// Fixed panel cannot be disabled; ordinary panels can.
	assert.equal(model.isFixedSidebarPanel("discuss"), true);
	assert.equal(model.isFixedSidebarPanel("plan"), false);
	assert.equal(model.FIXED_SIDEBAR_PANELS.has("discuss"), true);
	assert.deepEqual(
		model.enabledPanelGroups(entries, ["subagents", "discuss", "plan"]).map((group) => group.id),
		["discuss", "jobs"],
	);

	assert.equal(model.resolveActivePanelId(groups, "jobs"), "jobs");
	assert.equal(model.resolveActivePanelId(groups, "missing"), "subagents");
	assert.equal(model.resolveActivePanelId([], "plan"), undefined);

	// Later title/order overrides and registration order tiebreaker for equal orders.
	const sectionOrder = model.buildPanelGroups([
		entry("b", "custom", { panelTitle: " First ", panelOrder: 1, order: 5, registrationId: 2 }),
		entry("a", "custom", { panelTitle: "Renamed", panelOrder: 3, order: 5, registrationId: 1 }),
	]);
	assert.equal(sectionOrder.length, 1);
	assert.equal(sectionOrder[0].title, "Renamed");
	assert.equal(sectionOrder[0].order, 3);
	assert.deepEqual(
		sectionOrder[0].sections.map((item) => item.definition.id),
		["a", "b"],
	);
	// Default title derives from panel id and empty id falls back to "Sidebar".
	assert.equal(model.buildPanelGroups([entry("x", "plan")])[0].title, "Plan");
	assert.equal(model.buildPanelGroups([entry("x", "")])[0].title, "Sidebar");
	assert.deepEqual(model.buildPanelGroups([]), []);
});

// ---------------------------------------------------------------- text

test("text: wrapPlainText preserves newlines, wide chars and width clamping", () => {
	assert.deepEqual(text.wrapPlainText("abcdef", 4), ["abcd", "ef"]);
	assert.deepEqual(text.wrapPlainText("a\n\nb", 10), ["a", "", "b"]);
	assert.deepEqual(text.wrapPlainText("", 5), [""]);
	assert.deepEqual(text.wrapPlainText("ab", 0), ["a", "b"]);
	assert.deepEqual(text.wrapPlainText("\u4e2d\u6587", 4), ["\u4e2d\u6587"]);
	assert.deepEqual(text.wrapPlainText("\u4e2d\u6587", 2), ["\u4e2d", "\u6587"]);
});

// ---------------------------------------------------------------- registry

test("registry: register, replace, dispose, notify and validation", () => {
	registry.resetSidebarRegistryForTests();
	let changes = 0;
	let brokenCalls = 0;
	const unsubscribe = registry.subscribeSidebarRegistry(() => {
		changes += 1;
	});
	const unsubscribeBroken = registry.subscribeSidebarRegistry(() => {
		brokenCalls += 1;
		throw new Error("broken subscriber");
	});
	try {
		const dispose1 = registry.registerSidebarSection({
			id: "  test.registry.one  ",
			panelId: "  test-registry  ",
			panelTitle: "Test",
			render: () => ["one"],
		});
		const stored = registry.listSidebarSections().find((item) => item.definition.id === "test.registry.one");
		assert.ok(stored);
		assert.equal(stored.definition.panelId, "test-registry");
		assert.deepEqual(stored.definition.render({}), ["one"]);
		assert.ok(changes >= 1);
		assert.equal(brokenCalls, 1);

		const dispose2 = registry.registerSidebarSection({
			id: "test.registry.one",
			panelId: "test-registry",
			panelTitle: "Test",
			render: () => ["two"],
		});
		const changesAfterReplace = changes;
		// Stale disposer must not remove the replacement and must not notify.
		dispose1();
		const found = registry.listSidebarSections().find((item) => item.definition.id === "test.registry.one");
		assert.ok(found);
		assert.deepEqual(found.definition.render({}), ["two"]);
		assert.equal(changes, changesAfterReplace);
		// Disposer is idempotent.
		dispose2();
		const changesAfterDispose = changes;
		dispose2();
		assert.equal(
			registry.listSidebarSections().some((item) => item.definition.id === "test.registry.one"),
			false,
		);
		assert.equal(changes, changesAfterDispose);

		const before = changes;
		registry.notifySidebarChanged();
		assert.equal(changes, before + 1);

		assert.throws(() => registry.registerSidebarSection({ id: "", panelId: "x", render: () => [] }), /non-empty/);
		assert.throws(() => registry.registerSidebarSection({ id: "x", panelId: "", render: () => [] }), /panelId/);
		assert.throws(() => registry.registerSidebarSection({ id: "x", panelId: "p" }), /requires render\(\)/);
		assert.throws(
			() => registry.registerSidebarSection({ id: "x", panelId: "p", render: () => [], panelOrder: Number.NaN }),
			/panelOrder must be a finite number/,
		);
		assert.throws(
			() => registry.registerSidebarSection({ id: "x", panelId: "p", render: () => [], handleInput: 3 }),
			/handleInput must be a function/,
		);
		const globalState = globalThis[Symbol.for("physgo.sidebar.registry.v1")];
		assert.ok(globalState && globalState.entries instanceof Map);
	} finally {
		unsubscribe();
		unsubscribeBroken();
		registry.resetSidebarRegistryForTests();
	}
});

test("registry: host controls open/layout/clear semantics and Symbol keys", () => {
	registry.resetSidebarRegistryForTests();
	try {
		assert.equal(registry.openSidebarPanel("plan"), "unavailable");
		assert.equal(registry.getSidebarLayout(), undefined);

		const openCalls = [];
		const layoutInfo = {
			splitActive: true,
			columns: 120,
			rows: 30,
			chatColumns: 81,
			panelColumns: 38,
		};
		const controls = {
			openPanel(panelId, options) {
				openCalls.push({ panelId, options });
				if (panelId === "plan") return "opened";
				if (panelId === "plugins") return "disabled";
				return "unavailable";
			},
			layout() {
				return layoutInfo;
			},
		};
		registry.setSidebarHost(controls);
		assert.equal(globalThis[Symbol.for("physgo.sidebar.host.v1")], controls);
		assert.equal(registry.openSidebarPanel("plan", { focus: true }), "opened");
		assert.equal(registry.openSidebarPanel("plugins"), "disabled");
		assert.equal(registry.openSidebarPanel("missing"), "unavailable");
		assert.deepEqual(openCalls[0], { panelId: "plan", options: { focus: true } });
		assert.equal(registry.openSidebarPanel("plan", undefined), "opened");
		assert.deepEqual(registry.getSidebarLayout(), layoutInfo);

		// Clearing with a different controls object is a no-op.
		registry.clearSidebarHost({ openPanel: () => "opened", layout: () => undefined });
		assert.deepEqual(registry.getSidebarLayout(), layoutInfo);
		registry.clearSidebarHost(controls);
		assert.equal(registry.openSidebarPanel("plan"), "unavailable");
		assert.equal(registry.getSidebarLayout(), undefined);
		assert.equal(globalThis[Symbol.for("physgo.sidebar.host.v1")], undefined);

		// Throwing host methods fail closed.
		registry.setSidebarHost({
			openPanel() {
				throw new Error("open failed");
			},
			layout() {
				throw new Error("layout failed");
			},
		});
		assert.equal(registry.openSidebarPanel("plan"), "unavailable");
		assert.equal(registry.getSidebarLayout(), undefined);

		registry.setSidebarHost(undefined);
		assert.equal(registry.openSidebarPanel("plan"), "unavailable");
		assert.equal(registry.getSidebarLayout(), undefined);
	} finally {
		registry.resetSidebarRegistryForTests();
	}
});

// ---------------------------------------------------------------- config

test("config: explicit agentDir defaults, validation and atomic roundtrip", () => {
	const dir = makeTempDir("config-");
	try {
		const defaults = config.normalizeSidebarConfig(undefined);
		assert.deepEqual(defaults, {
			schemaVersion: 1,
			open: true,
			activePanel: "",
			widthRatio: 0.68,
			compactHeight: 8,
			disabledPanels: [],
		});
		assert.deepEqual(config.loadSidebarConfig(dir), defaults);

		const normalized = config.normalizeSidebarConfig({
			schemaVersion: 1,
			open: false,
			activePanel: "plan",
			widthRatio: 0.5,
			compactHeight: 12,
			disabledPanels: ["plugins", "plugins", "  files  ", 7, ""],
		});
		assert.deepEqual(normalized, {
			schemaVersion: 1,
			open: false,
			activePanel: "plan",
			widthRatio: 0.5,
			compactHeight: 12,
			disabledPanels: ["plugins", "files"],
		});

		const bad = config.normalizeSidebarConfig({
			schemaVersion: 2,
			open: "no",
			widthRatio: 2,
			compactHeight: 1,
			disabledPanels: "x",
		});
		assert.equal(bad.schemaVersion, 1);
		assert.equal(bad.open, true);
		assert.equal(bad.widthRatio, 0.68);
		assert.equal(bad.compactHeight, 8);
		assert.deepEqual(bad.disabledPanels, []);
		assert.deepEqual(config.normalizeSidebarConfig([]), defaults);
		assert.deepEqual(config.normalizeSidebarConfig(null), defaults);

		// Out-of-range individual fields fall back while valid fields survive.
		const mixed = config.normalizeSidebarConfig({
			schemaVersion: 1,
			open: "no",
			activePanel: 7,
			widthRatio: 0,
			compactHeight: 4.5,
		});
		assert.equal(mixed.open, true);
		assert.equal(mixed.activePanel, "");
		assert.equal(mixed.widthRatio, 0.68);
		assert.equal(mixed.compactHeight, 8);

		assert.equal(config.saveSidebarConfig(dir, normalized), true);
		assert.deepEqual(config.loadSidebarConfig(dir), normalized);
		const file = config.sidebarConfigPath(dir);
		const raw = readFileSync(file, "utf8");
		assert.ok(raw.endsWith("\n"));
		assert.equal(JSON.parse(raw).activePanel, "plan");
		assert.deepEqual(
			readdirSync(dir).filter((name) => name.endsWith(".tmp")),
			[],
			"atomic save leaves no temp file behind",
		);

		// Nested agent dirs are created by save.
		const nestedAgentDir = path.join(dir, "nested", "agent");
		assert.equal(config.saveSidebarConfig(nestedAgentDir, normalized), true);
		assert.deepEqual(config.loadSidebarConfig(nestedAgentDir), normalized);

		writeFileSync(file, "{broken", "utf8");
		assert.deepEqual(config.loadSidebarConfig(dir), defaults);

		// Explicit agentDir is mandatory; no implicit real-home fallback.
		assert.throws(() => config.sidebarConfigPath(""), /explicit agentDir/);
		assert.throws(() => config.sidebarConfigPath("   "), /explicit agentDir/);
		assert.deepEqual(config.loadSidebarConfig(""), defaults);
		assert.equal(config.saveSidebarConfig("", normalized), false);
		assert.deepEqual(config.loadSidebarConfig(path.join(dir, "missing")), defaults);
	} finally {
		cleanupDir(dir);
	}
});

test("config: failed atomic rename cleans the temp file", () => {
	const dir = makeTempDir("config-fail-");
	try {
		// Make the destination path a directory so rename() fails.
		mkdirSync(config.sidebarConfigPath(dir));
		const cfg = config.normalizeSidebarConfig({ schemaVersion: 1, activePanel: "plan" });
		assert.equal(config.saveSidebarConfig(dir, cfg), false);
		assert.deepEqual(
			readdirSync(dir).filter((name) => name.endsWith(".tmp")),
			[],
			"failed save must remove its temp file",
		);
		assert.equal(config.loadSidebarConfig(dir).activePanel, "");
	} finally {
		cleanupDir(dir);
	}
});

// ---------------------------------------------------------------- view helpers

function makeFakeTui(options = {}) {
	return {
		terminal: {
			columns: options.columns ?? 38,
			rows: options.rows ?? 20,
		},
	};
}

function makeHost(options = {}) {
	const tui = options.tui ?? makeFakeTui({ columns: options.columns ?? 38, rows: options.rows ?? 20 });
	const theme = options.theme ?? plainTheme;
	const host = {
		tui,
		theme,
		open: options.open ?? true,
		split: options.split ?? false,
		modal: options.modal ?? false,
		modalDepthOne: options.modalDepthOne ?? false,
		compactHeight: options.compactHeight ?? 8,
		panels: options.panels ?? [],
		activeId: options.activeId,
		calls: {
			focus: 0,
			renders: 0,
			previewHeight: [],
			commitHeight: [],
			switches: [],
		},
		getTheme() {
			return this.theme;
		},
		isOpen() {
			return this.open;
		},
		isSplitActive() {
			return this.split;
		},
		isModalOpen() {
			return this.modal;
		},
		isModalDepthOne() {
			return this.modalDepthOne;
		},
		getEnabledPanels() {
			return this.panels;
		},
		getActivePanelId() {
			return this.activeId ?? this.panels[0]?.id;
		},
		setActivePanel(id) {
			this.activeId = id;
			this.calls.renders += 1;
		},
		switchPanel(delta) {
			this.calls.switches.push(delta);
			if (this.panels.length > 1) {
				const index = Math.max(
					0,
					this.panels.findIndex((p) => p.id === this.getActivePanelId()),
				);
				this.activeId = this.panels[(index + delta + this.panels.length) % this.panels.length].id;
			}
			this.calls.renders += 1;
		},
		getCompactHeight() {
			return this.compactHeight;
		},
		previewCompactHeight(height) {
			this.compactHeight = height;
			this.calls.previewHeight.push(height);
		},
		commitCompactHeight(height) {
			this.compactHeight = height;
			this.calls.commitHeight.push(height);
		},
		notifySidebarFocusRequested() {
			this.calls.focus += 1;
		},
		requestRender() {
			this.calls.renders += 1;
		},
	};
	return { host, tui, theme };
}

function panel(id, title, sections) {
	return {
		id,
		title,
		order: 0,
		sections: sections.map((section, index) => ({
			definition: {
				id: `${id}.${index}`,
				panelId: id,
				render: section,
			},
			registrationId: index + 1,
		})),
	};
}

function mouse(overrides = {}) {
	return {
		type: "press",
		button: "left",
		x: 0,
		y: 0,
		screenX: 0,
		screenY: 0,
		width: 38,
		height: 20,
		shift: false,
		alt: false,
		ctrl: false,
		...overrides,
	};
}

// ---------------------------------------------------------------- view

test("view: tab bar fits clickable titles, arrows and empty/single layouts", () => {
	const panels = [
		{ id: "plan", title: "Plan", order: 0, sections: [] },
		{ id: "subagents", title: "Subagents", order: 1, sections: [] },
	];
	const fitted = buildTabBar(panels, "plan", 60, plainTheme, false);
	assert.match(fitted.line, /Plan/);
	assert.match(fitted.line, /Subagents/);
	assert.equal(fitted.tabs.length, 2);
	assert.equal(fitted.tabs[0].start, 0);
	assert.ok(fitted.tabs[1].start >= fitted.tabs[0].end);
	assert.match(fitted.line, /│/);
	assert.equal(fitted.tabs[1].start - fitted.tabs[0].end, "│".length, "separator between tabs");

	const overflow = buildTabBar(panels, "plan", 12, plainTheme, false);
	assert.match(overflow.line, /◀/);
	assert.match(overflow.line, /▶/);
	assert.deepEqual(overflow.tabs, []);
	assert.ok(overflow.prev && overflow.next);
	assert.deepEqual(overflow.prev, { start: 0, end: 1 });
	assert.deepEqual(overflow.next, { start: 11, end: 12 });

	const single = buildTabBar([{ id: "plan", title: "Plan", order: 0, sections: [] }], "plan", 20, plainTheme, true);
	assert.match(single.line, /Plan/);
	assert.equal(single.tabs.length, 1);
	assert.equal(single.tabs[0].panelId, "plan");
	assert.equal(single.tabs[0].start, 0);
	assert.equal(single.tabs[0].end, 6);

	const empty = buildTabBar([], undefined, 20, plainTheme, false);
	assert.match(empty.line, /Sidebar/);
	assert.equal(empty.line.length, 20);
	assert.deepEqual(empty.tabs, []);

	assert.equal(fitLine("abc", 5), "abc  ");
	assert.equal(fitLine("abcdefgh", 4).replace(/\x1b\[[0-9;]*m/g, ""), "abc…", "fitLine truncates with ellipsis");
});

test("view: split renders sections, isolates errors and scrolls with wheel", () => {
	const longLines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
	const { host } = makeHost({
		rows: 12,
		split: true,
		activeId: "plan",
		panels: [
			panel("plan", "Plan", [
				() => ["Goal head", "objective"],
				() => {
					throw new Error("boom");
				},
				() => ["Todos head", ...longLines],
			]),
		],
	});
	const view = new SidebarView(host, false);
	const lines = view.render(38);
	assert.equal(lines.length, 12);
	assert.match(lines[0], /Plan/);
	assert.match(lines.join("\n"), /Goal head/);
	assert.match(lines.join("\n"), /section error: boom/);
	assert.match(lines.join("\n"), /Todos head/);

	// Wheel scrolls content and clamps.
	const down = view.handleMouse(mouse({ type: "wheel", button: "none", wheelDelta: 5, y: 5, screenX: 90 }));
	assert.deepEqual(down, { handled: true });
	const scrolled = view.render(38).join("\n");
	assert.equal(scrolled.includes("Goal head"), false);
	assert.match(scrolled, /line 1/);
	const up = view.handleMouse(mouse({ type: "wheel", button: "none", wheelDelta: -99, y: 5, screenX: 90 }));
	assert.deepEqual(up, { handled: true });
	assert.match(view.render(38).join("\n"), /Goal head/);
});

test("view: compact widget bounds, drag handle and hide in split", () => {
	const { host } = makeHost({
		rows: 24,
		split: false,
		compactHeight: 8,
		panels: [panel("plan", "Plan", [() => ["Goal", "Todos"]])],
	});
	const view = new SidebarView(host, true);
	const lines = view.render(80);
	assert.equal(lines.length, 8);
	assert.match(lines[0], /─/);
	assert.match(lines[1], /Plan/);
	assert.match(lines.join("\n"), /Goal/);

	// Content press stays unhandled so host fullscreen text selection can start.
	const press = view.handleMouse(mouse({ type: "press", button: "left", x: 5, y: 3, screenX: 5, screenY: 20 }));
	assert.equal(press, undefined);
	// A plain click (synthesized on release) focuses the sidebar.
	const click = view.handleMouse(mouse({ type: "click", button: "left", x: 5, y: 3, screenX: 5, screenY: 20 }));
	assert.deepEqual(click, { handled: true, focus: true });
	assert.equal(host.calls.focus, 1);

	// Clicking the title row switches tabs.
	host.panels.push(panel("other", "Other", [() => ["Other body"]]));
	host.activeId = "plan";
	view.render(80);
	const tab = view.handleMouse(mouse({ type: "click", button: "left", x: 10, y: 1, screenX: 10, screenY: 18 }));
	assert.deepEqual(tab, { handled: true, focus: true });
	assert.equal(host.activeId, "other");

	// With SGR motion the terminal omits its usual click. Only recover a wobble within one label.
	const point = (type: "press" | "drag" | "release", x: number) =>
		view.handleMouse(mouse({ type, button: "left", x, y: 1, screenX: x, screenY: 18 }));
	assert.equal(point("press", 2)?.render, false);
	point("drag", 3);
	point("release", 3);
	assert.equal(host.activeId, "plan");
	point("press", 10);
	point("drag", 2);
	point("release", 10);
	assert.equal(host.activeId, "plan");

	// Height drag on top handle: dragging up grows height and commits on release.
	view.render(80);
	const dragPress = view.handleMouse(mouse({ type: "press", button: "left", x: 10, y: 0, screenX: 10, screenY: 10 }));
	assert.equal(dragPress.capture, true);
	const drag = view.handleMouse(mouse({ type: "drag", button: "left", x: 10, y: 0, screenX: 10, screenY: 6 }));
	assert.deepEqual(drag, { handled: true, render: true });
	assert.equal(host.compactHeight, 12);
	view.handleMouse(mouse({ type: "release", button: "left", x: 10, y: 0, screenX: 10, screenY: 6 }));
	assert.equal(host.calls.commitHeight.at(-1), 12);

	// Oversized drags clamp to maxCompactHeight(rows) = 16 for 24 rows.
	view.handleMouse(mouse({ type: "press", button: "left", x: 10, y: 0, screenX: 10, screenY: 100 }));
	view.handleMouse(mouse({ type: "drag", button: "left", x: 10, y: 0, screenX: 10, screenY: -100 }));
	assert.equal(host.compactHeight, 16);
	view.handleMouse(mouse({ type: "release", button: "left", x: 10, y: 0, screenX: 10, screenY: -100 }));
	assert.equal(host.calls.commitHeight.at(-1), 16);

	host.split = true;
	assert.deepEqual(view.render(80), []);
	host.split = false;
	host.open = false;
	assert.deepEqual(view.render(80), []);
});

test("view: section input, click routing, mouse hook, revealLine and scroll offset", () => {
	const seen = [];
	const clicks = [];
	const mouseEvents = [];
	const panelDef = {
		id: "ctx",
		title: "Context",
		order: 0,
		sections: [
			{
				registrationId: 1,
				definition: {
					id: "ctx.a",
					panelId: "ctx",
					render: () => ["a0", "a1", "a2", "a3", "a4"],
					handleInput: (data, context) => {
						seen.push({ section: "a", data, context });
						return data === "a-key";
					},
					handleClick: (event, context) => {
						clicks.push({ section: "a", event, context });
						return true;
					},
				},
			},
			{
				registrationId: 2,
				definition: {
					id: "ctx.b",
					panelId: "ctx",
					render: () => ["b0", "b1"],
					handleInput: (data) => {
						if (data === "throw-key") throw new Error("input boom");
						return data === "b-key";
					},
					handleClick: (event) => {
						clicks.push({ section: "b", event });
						return true;
					},
					handleMouse: (event, context) => {
						if (event.type !== "press" && event.type !== "drag") return undefined;
						mouseEvents.push({ type: event.type, row: context.row, screenY: event.screenY });
						return { handled: true, capture: true };
					},
				},
			},
		],
	};
	const { host } = makeHost({ rows: 10, split: true, activeId: "ctx", panels: [panelDef] });
	const view = new SidebarView(host, false);
	view.focused = true;
	view.render(40);
	// Tab bar at 0, divider at 1, content starts at row 2: lines 0..4 section a, 5 blank, 6..7 section b.
	assert.equal(view.handleContentInput("a-key"), true);
	assert.equal(seen.at(-1).section, "a");
	assert.equal(seen.at(-1).context.width, 40);
	assert.equal(seen.at(-1).context.height, 7);
	assert.equal(seen.at(-1).context.focused, true);
	assert.equal(view.handleContentInput("missing"), false);
	// A broken section handler is isolated; later sections still see the key.
	assert.equal(view.handleContentInput("throw-key"), false);
	assert.equal(view.handleContentInput("b-key"), true);
	// Focused-component handleInput requests a render only when consumed.
	const rendersBefore = host.calls.renders;
	view.handleInput("a-key");
	assert.equal(host.calls.renders, rendersBefore + 1);
	view.handleInput("missing");
	assert.equal(host.calls.renders, rendersBefore + 1);

	assert.equal(view.handleContentClick(6, 3), true);
	assert.deepEqual(clicks.at(-1), { section: "b", event: { row: 0, x: 3 } });
	assert.equal(view.handleContentClick(3, 1), true);
	assert.equal(clicks.at(-1).section, "a");
	assert.deepEqual(clicks.at(-1).event, { row: 3, x: 1 });

	// A synthesized left click at the right screen row routes to the same section row.
	assert.equal(
		view.handleMouse(mouse({ type: "click", button: "left", x: 4, y: 2 + 6, screenX: 90, screenY: 9 })).handled,
		true,
	);
	assert.deepEqual(clicks.at(-1), { section: "b", event: { row: 0, x: 4 } });

	// Section mouse hooks receive panel-local rows and can capture.
	const hook = view.handleMouse(mouse({ type: "press", button: "left", x: 2, y: 2 + 6, screenX: 90, screenY: 8 }));
	assert.deepEqual(hook, { handled: true, capture: true });
	assert.deepEqual(mouseEvents.at(-1), { type: "press", row: 0, screenY: 8 });

	// Section click row follows mouse-wheel scroll offset; consumed key reveals its line.
	const scrollClicks = [];
	const longPanel = {
		id: "scroll",
		title: "Scroll",
		order: 0,
		sections: [
			{
				registrationId: 1,
				definition: {
					id: "scroll.section",
					panelId: "scroll",
					render: () => Array.from({ length: 12 }, (_, index) => `line ${index}`),
					handleInput: (data) => data === "reveal-last",
					revealLine: () => 11,
					handleClick: (event) => {
						scrollClicks.push(event);
						return true;
					},
				},
			},
		],
	};
	const scrolledHost = makeHost({ rows: 8, split: true, activeId: "scroll", panels: [longPanel] }).host;
	const scrollView = new SidebarView(scrolledHost, false);
	scrollView.render(30); // content height = 8 - 1(tab) - 1(divider) - 1(hint) = 5
	const wheel = scrollView.handleMouse(
		mouse({ type: "wheel", wheelDelta: 3, button: "none", y: 2, screenX: 90, width: 30, height: 8 }),
	);
	assert.deepEqual(wheel, { handled: true });
	const offsetClick = scrollView.handleMouse(
		mouse({ type: "click", button: "left", x: 2, y: 2, screenX: 90, screenY: 5, width: 30, height: 8 }),
	);
	assert.deepEqual(offsetClick, { handled: true, focus: true });
	assert.deepEqual(scrollClicks.at(-1), { row: 3, x: 2 });

	assert.equal(scrollView.handleContentInput("reveal-last"), true);
	const revealed = scrollView.render(30).join("\n");
	assert.match(revealed, /line 11/);
	assert.equal(revealed.includes("line 0"), false);
});

test("view: focus hint appears on the last row only while focused", () => {
	const { host } = makeHost({
		rows: 24,
		split: false,
		compactHeight: 8,
		panels: [panel("plan", "Plan", [() => ["Goal", "Todos"]])],
	});
	const view = new SidebarView(host, true);
	view.focused = false;
	const blurred = view.render(80);
	assert.equal(blurred.length, 8);
	assert.equal(blurred.at(-1).trim(), "");
	assert.equal(blurred.join("\n").includes("← Switch →"), false);

	view.focused = true;
	const focused = view.render(80);
	assert.equal(focused.length, 8);
	assert.match(focused.at(-1), /← Switch →/);
	// Same viewport/content rows except the bottom hint row.
	assert.deepEqual(focused.slice(0, -1), blurred.slice(0, -1));
});

test("view: footerHint and footerStatus layout with blur and narrow width", () => {
	const panelDef = {
		id: "discuss",
		title: "Discuss",
		order: 0,
		sections: [
			{
				registrationId: 1,
				definition: {
					id: "discuss.threads",
					panelId: "discuss",
					render: () => ["BODY"],
					footerHint: () => " Alt+X 打断 · Alt+S 注入主对话\n Alt+C Context · Esc 返回列表\n ← → 切换",
					footerStatus: () => "cache 98% | ctx 0.4%",
				},
			},
		],
	};
	const { host } = makeHost({ rows: 10, split: true, activeId: "discuss", panels: [panelDef] });
	const view = new SidebarView(host, false);
	view.focused = true;
	const lines = view.render(44);
	assert.equal(lines.length, 10);
	const last = lines.at(-1);
	assert.ok(last.includes("← → 切换"), "hint remains on the left of the last row");
	assert.ok(last.includes("cache 98% | ctx 0.4%"), "status rendered on bottom footer row");
	assert.ok(last.trimEnd().endsWith("cache 98% | ctx 0.4%"), "status is right-aligned at the right edge");

	// Status stays visible when sidebar loses focus; hint text is hidden.
	view.focused = false;
	const blurred = view.render(44);
	assert.ok(blurred.at(-1).includes("cache 98% | ctx 0.4%"));
	assert.equal(blurred.at(-1).includes("← → 切换"), false);

	// Very narrow width truncates the left hint, keeping status right-aligned.
	view.focused = true;
	const narrow = view.render(38);
	assert.ok(narrow.at(-1).includes("cache 98% | ctx 0.4%"));
});

test("view: modal state and right-click do not focus or steal the sidebar", () => {
	const { host } = makeHost({
		rows: 24,
		split: false,
		modal: true,
		panels: [panel("plan", "Plan", [() => ["Goal"]])],
	});
	const view = new SidebarView(host, true);
	view.render(80);
	const modalClick = view.handleMouse(mouse({ type: "press", button: "left", x: 5, y: 2, screenX: 5, screenY: 20 }));
	assert.deepEqual(modalClick, { handled: true });
	assert.equal(host.calls.focus, 0);
	const right = view.handleMouse(mouse({ type: "press", button: "right", x: 5, y: 2, screenX: 5, screenY: 20 }));
	assert.equal(right, undefined);
	host.modal = false;
	const rightOpen = view.handleMouse(mouse({ type: "press", button: "right", x: 5, y: 2, screenX: 5, screenY: 20 }));
	assert.equal(rightOpen, undefined);
});

test("view: modal pass-through allows opted-in section clicks/wheel and tabs without focus", () => {
	const clicks = [];
	const mouseEvents = [];
	let allowModal = true;
	const panels = [
		{
			id: "subagents",
			title: "Subagents",
			order: 0,
			sections: [
				{
					registrationId: 1,
					definition: {
						id: "sub.agents",
						panelId: "subagents",
						render: () => ["【worker-1】 a", "route", "idle"],
						allowModalInteraction: () => allowModal,
						handleClick: (event) => {
							clicks.push({ panel: "subagents", row: event.row });
							return true;
						},
					},
				},
			],
		},
		{
			id: "discuss",
			title: "Discuss",
			order: 1,
			sections: [
				{
					registrationId: 2,
					definition: {
						id: "discuss.threads",
						panelId: "discuss",
						render: () => ["【discuss-1】 side chat", "route", "idle"],
						handleClick: (event) => {
							clicks.push({ panel: "discuss", row: event.row });
							return true;
						},
						handleMouse: (event, context) => {
							if (event.type !== "wheel" && event.type !== "press") return undefined;
							mouseEvents.push({
								panel: "discuss",
								type: event.type,
								row: context.row,
								wheelDelta: event.wheelDelta,
							});
							return { handled: true, render: true };
						},
					},
				},
			],
		},
	];
	const { host } = makeHost({ rows: 10, split: true, modal: true, activeId: "subagents", panels });
	host.modalDepthOne = true;
	const view = new SidebarView(host, false);
	view.render(40);
	// Left press/drag/release stay unhandled so host selection can start in the sidebar
	// (the active panel here has no section mouse hook).
	const selectionPress = view.handleMouse(
		mouse({ type: "press", button: "left", x: 3, y: 4, screenX: 90, screenY: 4, width: 30, height: 8 }),
	);
	assert.equal(selectionPress, undefined);
	for (const type of ["drag", "release"]) {
		const edge = view.handleMouse(
			mouse({ type, button: "left", x: 3, y: 5, screenX: 90, screenY: 5, width: 30, height: 8 }),
		);
		assert.equal(edge, undefined, `${type} stays available to host selection`);
	}
	// Click Discuss tab in the header while modal open: switches panel without focusing.
	const tabX = 1 + " Subagents ".length + "│".length + 1;
	const tabClick = view.handleMouse(
		mouse({ type: "click", button: "left", x: tabX, y: 0, screenX: 100 + tabX, width: 40, height: 10 }),
	);
	assert.deepEqual(tabClick, { handled: true });
	assert.equal(host.activeId, "discuss");
	view.render(40);
	// Click an un-opted section (Discuss) while the opted-in modal is open: passes through.
	const click = view.handleMouse(
		mouse({ type: "click", button: "left", x: 3, y: 2 + 1, screenX: 103, screenY: 3, width: 40, height: 10 }),
	);
	assert.deepEqual(click, { handled: true });
	assert.deepEqual(clicks.at(-1), { panel: "discuss", row: 1 });
	assert.equal(host.calls.focus, 0);

	// With the opted-in detail overlay open, Discuss receives its own wheel events.
	const wheelResult = view.handleMouse(
		mouse({ type: "wheel", button: "none", x: 5, y: 2, screenX: 105, width: 40, height: 10, wheelDelta: 3 }),
	);
	assert.deepEqual(wheelResult, { handled: true, render: true });
	assert.deepEqual(mouseEvents.at(-1), { panel: "discuss", type: "wheel", row: 0, wheelDelta: 3 });

	// Section press/drag routing also works for a draggable scrollbar while modal is open.
	const pressResult = view.handleMouse(
		mouse({ type: "press", button: "left", x: 39, y: 2, screenX: 139, width: 40, height: 10 }),
	);
	assert.deepEqual(pressResult, { handled: true, render: true });
	assert.deepEqual(mouseEvents.at(-1), { panel: "discuss", type: "press", row: 0, wheelDelta: undefined });

	// Nested modal blocks again even with opt-in present.
	host.modalDepthOne = false;
	const before = clicks.length;
	const beforeMouse = mouseEvents.length;
	view.handleMouse(mouse({ type: "click", button: "left", x: 3, y: 2, screenX: 103, width: 40, height: 10 }));
	assert.equal(clicks.length, before);
	view.handleMouse(
		mouse({ type: "wheel", button: "none", x: 5, y: 2, screenX: 105, width: 40, height: 10, wheelDelta: 3 }),
	);
	assert.equal(mouseEvents.length, beforeMouse);

	// Depth-one modal without any section opt-in also stays inert.
	host.modalDepthOne = true;
	allowModal = false;
	view.handleMouse(mouse({ type: "click", button: "left", x: 3, y: 2, screenX: 103, width: 40, height: 10 }));
	assert.equal(clicks.length, before);
});

test("view: LAYOUT_NODE exposes scroll viewport selection shape only in split mode", () => {
	const { host } = makeHost({
		rows: 12,
		split: true,
		panels: [panel("plan", "Plan", [() => ["Goal", "Todos"]])],
	});
	const splitView = new SidebarView(host, false);
	assert.equal(splitView.capturesViewportInput, true);
	assert.equal(splitView[LAYOUT_NODE] === undefined, false);
	const node = splitView[LAYOUT_NODE]();
	assert.equal(node.type, "scroll");
	assert.equal(typeof node.component.render, "function");
	assert.equal(typeof node.component.invalidate, "function");
	assert.equal(typeof node.state.updateLayout, "function");
	assert.equal(node.state.scrollTop, 0);
	const rendered = splitView.render(38);
	assert.deepEqual(node.component.render(38), rendered);

	const compactView = new SidebarView(host, true);
	assert.equal(compactView[LAYOUT_NODE](), undefined);
});

test("Pressed sidebar rail takes focus and scroll keys, except in a modal or a read-only preview", () => {
	const rows = Array.from({ length: 60 }, (_, i) => `row ${i}`);
	const { host } = makeHost({ rows: 12, split: true, panels: [panel("plan", "Plan", [() => rows])] });
	host.hasPanelScrollbar = () => true;
	const view = new SidebarView(host, false);
	const frame = () => view.render(32);
	frame();
	const rail = (type, y) => view.handleMouse(mouse({ type, x: 31, y, screenX: 31, screenY: y }));
	assert.equal(rail("press", 2)?.focus, true);
	rail("drag", 10);
	rail("release", 10);
	assert.equal(host.calls.focus, 1);
	assert.match(frame()[10], /row 59/);
	view.handleInput("\x1b[A");
	assert.match(frame()[10], /row 58/);
	assert.equal(rail("click", 7)?.focus, true);
	let sectionKeys = 0;
	host.panels[0].sections[0].definition.handleInput = () => {
		sectionKeys++;
		return true;
	};
	view.handleInput("\x1b[A");
	assert.equal(sectionKeys, 0);
	view.focusContent();
	view.handleInput("\x1b[A");
	assert.equal(sectionKeys, 1);
	const prior = host.calls.focus;
	host.modal = true;
	assert.ok(!rail("press", 2)?.focus);
	host.isReadOnlyPreview = () => true;
	assert.ok(!rail("press", 3)?.focus);
	assert.ok(!rail("release", 4)?.focus);
	assert.ok(!rail("click", 4)?.focus);
	assert.equal(host.calls.focus, prior);
});
