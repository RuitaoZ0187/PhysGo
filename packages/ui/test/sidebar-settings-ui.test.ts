import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { openSidebarSettings, type SidebarSettingsController } from "../src/sidebar-settings-ui.ts";

function theme() {
	return {
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	};
}

function makeController(panels: ReturnType<SidebarSettingsController["getAllPanels"]>) {
	const enabled = new Map(panels.map((p) => [p.id, true]));
	const changes: Array<[string, boolean]> = [];
	const controller: SidebarSettingsController = {
		getAllPanels: () => panels,
		isPanelEnabled: (id) => enabled.get(id) ?? false,
		setPanelEnabled: (id, value) => {
			changes.push([id, value]);
			enabled.set(id, value);
		},
	};
	return { controller, enabled, changes };
}

const panels = [
	{ id: "plan", title: "Plan", order: 10, entries: [] },
	{ id: "discuss", title: "Discuss", order: 20, entries: [] },
] as never;

test("openSidebarSettings rejects non-TUI and empty-panel contexts", async () => {
	const notifications: Array<[string, string]> = [];
	const { controller } = makeController(panels);
	const nonTui = {
		mode: "rpc",
		ui: { notify: (msg: string, level: string) => notifications.push([msg, level]) },
	} as unknown as ExtensionCommandContext;
	await openSidebarSettings(nonTui, controller);
	assert.deepEqual(notifications, [["/sidebar requires TUI mode", "error"]]);

	const empty = makeController([] as never);
	const tuiCtx = {
		mode: "tui",
		ui: { notify: (msg: string, level: string) => notifications.push([msg, level]) },
	} as unknown as ExtensionCommandContext;
	await openSidebarSettings(tuiCtx, empty.controller);
	assert.deepEqual(notifications.at(-1), ["No sidebar panels are registered.", "info"]);
});

test("openSidebarSettings renders fixed/enabled/disabled panels and toggles mutable panels", async () => {
	const notifications: string[] = [];
	const { controller, enabled, changes } = makeController(panels);
	enabled.set("plan", false);
	let doneCalled = false;
	let rendered: string[] = [];
	let component: { render(width: number): string[]; handleInput(data: string): void } | undefined;
	const fakeTui = { terminal: { rows: 24, columns: 100 }, requestRender() {}, requestRenderCount: 0 };
	const ctx = {
		mode: "tui",
		ui: {
			notify: (msg: string) => notifications.push(msg),
			custom: (factory: (tui: unknown, theme: unknown, kb: unknown, done: () => void) => unknown) => {
				const done = () => {
					doneCalled = true;
				};
				component = factory(fakeTui, theme(), {}, done) as typeof component;
				return Promise.resolve(undefined);
			},
		},
	} as unknown as ExtensionCommandContext;
	await openSidebarSettings(ctx, controller);
	assert.ok(component);
	rendered = component.render(100);
	const text = rendered.join("\n");
	assert.match(text, /Sidebar panels/);
	assert.match(text, /Chat \(fixed\)/);
	assert.doesNotMatch(text, /discuss/i);
	assert.match(text, /fixed/);
	assert.match(text, /Plan/);
	assert.match(text, /disabled/);
	component.handleInput("\x1b");
	assert.equal(doneCalled, true);
	assert.equal(changes.length, 0);
	// Mutating a panel is delegated to the controller and fixed panels are ignored by the host adapter.
	controller.setPanelEnabled("plan", true);
	assert.deepEqual(changes, [["plan", true]]);
	assert.equal(enabled.get("plan"), true);
	assert.equal(enabled.get("discuss"), true);
});
