// Synthetic host-adapter tests for the migrated context-view entry point.
// Uses isolated temp dirs and in-memory fakes only; never touches real home, sessions, or network.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { type ContextViewHostOptions, createContextViewHost } from "../src/context-view/host.ts";
import { ConfigStore, type RequestSnapshot, SnapshotStore } from "../src/context-view/index.ts";
import { readAutoCompactReserveTokens, readGlobalCacheWarmingMode } from "../src/context-view/settings.ts";
import { PI_WEB_CLAIM_UI_EVENT } from "../src/context-view/ui/web-card.ts";
import {
	listSidebarSections,
	resetSidebarRegistryForTests,
	type SidebarHostControls,
	type SidebarOpenPanelResult,
	setSidebarHost,
	subscribeSidebarRegistry,
} from "../src/sidebar-registry.ts";

const REPO_ROOT = join(fileURLToPath(new URL("../../..", import.meta.url)));
const TEST_ROOT = join(REPO_ROOT, ".tmp", `ui-tests-${process.pid}`);

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const ENTER = "\r";
const ESC = "\x1b";

after(() => {
	resetSidebarRegistryForTests();
	rmSync(TEST_ROOT, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
	mkdirSync(TEST_ROOT, { recursive: true });
	return mkdtempSync(join(TEST_ROOT, prefix));
}

function plainTheme(): Theme {
	const theme = {
		appearance: "dark",
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		underline: (text: string) => text,
		inverse: (text: string) => text,
		style: (text: string, _options: { fg?: unknown; bg?: unknown }) => text,
		getPhysgoSlotColor: (_slot: string) => undefined,
	};
	return theme as unknown as Theme;
}

function builtinSource(path: string) {
	return { path, source: "builtin", scope: "temporary", origin: "top-level" } as const;
}

function makeTools() {
	return [
		{
			name: "read",
			description: "Read a file",
			parameters: { type: "object", properties: {} },
			outputSchema: undefined,
			promptGuidelines: [],
			reachesTools: undefined,
			exposure: "active",
			sourceInfo: builtinSource("builtin:read"),
		},
	];
}

function makeCommands() {
	return [
		{
			name: "context",
			description: "Inspect context",
			source: "builtin",
			sourceInfo: builtinSource("builtin:context"),
		},
	];
}

interface FakeNotification {
	readonly message: string;
	readonly type: string | undefined;
}

interface FakeCustomCall {
	readonly options: unknown;
	readonly component: unknown;
}

interface FakeUiState {
	readonly notifications: FakeNotification[];
	readonly customCalls: FakeCustomCall[];
	readonly customOptions: unknown[];
	customBehavior: "component" | "skip-factory";
}

function createUi(): { ui: ExtensionContext["ui"]; state: FakeUiState } {
	const notifications: FakeNotification[] = [];
	const customCalls: FakeCustomCall[] = [];
	const customOptions: unknown[] = [];
	const state: FakeUiState = {
		notifications,
		customCalls,
		customOptions,
		customBehavior: "component",
	};
	const fakeTui = { terminal: { rows: 30 }, requestRender() {} };
	const ui = {
		notify(message: string, type?: string) {
			notifications.push({ message, type });
		},
		custom(factory: unknown, options: unknown) {
			customOptions.push(options);
			if (state.customBehavior === "skip-factory") return Promise.resolve(undefined);
			let resolveDone!: (value: undefined) => void;
			const promise = new Promise<undefined>((resolve) => {
				resolveDone = resolve;
			});
			const component = (
				factory as (
					tui: typeof fakeTui,
					theme: Theme,
					keybindings: Record<string, never>,
					done: (value: undefined) => void,
				) => unknown
			)(fakeTui, plainTheme(), {}, (value) => resolveDone(value));
			customCalls.push({ options, component });
			return promise;
		},
		setWorkingVisible() {},
	} as unknown as ExtensionContext["ui"];
	return { ui, state };
}

interface FakeContextOptions {
	readonly cwd: string;
	readonly ui?: ExtensionContext["ui"];
	readonly uiState?: FakeUiState;
	readonly hasUI?: boolean;
	readonly mode?: ExtensionContext["mode"];
	readonly throwSystemPrompt?: boolean;
}

interface FakeContextFixture {
	readonly ctx: ExtensionCommandContext;
	readonly notifications: FakeNotification[];
	readonly uiState: FakeUiState;
	readonly state: { waitForIdleCalls: number };
}

function createContext(options: FakeContextOptions): FakeContextFixture {
	const created = options.uiState === undefined ? createUi() : undefined;
	const ui = options.ui ?? created?.ui;
	const uiState = options.uiState ?? created?.state;
	if (!ui || !uiState) throw new Error("test context requires ui and ui state");
	const notifications = uiState.notifications;
	const state = { waitForIdleCalls: 0 };
	const ctx = {
		mode: options.mode ?? "tui",
		hasUI: options.hasUI ?? true,
		cwd: options.cwd,
		sessionManager: {
			getEntries: () => [],
			getLeafId: () => null,
			getBranch: () => [],
		},
		model: { provider: "test", api: "test", id: "test-model" },
		modelRegistry: {
			hasConfiguredAuth: () => true,
			find: () => undefined,
		},
		getSystemPrompt() {
			if (options.throwSystemPrompt === true) throw new Error("system prompt unavailable");
			return "hello";
		},
		getContextUsage: () => ({ contextWindow: 128000, tokens: 12000, percent: 9.4 }),
		getSystemPromptOptions: () => ({ cwd: options.cwd }),
		waitForIdle: async () => {
			state.waitForIdleCalls += 1;
		},
		hasPendingMessages: () => false,
		isIdle: () => true,
		ui,
	} as unknown as ExtensionCommandContext;
	return { ctx, notifications, uiState, state };
}

type Handler = (event: unknown, ctx: unknown) => unknown;

interface FakePiEvents {
	readonly emitted: { readonly name: string; readonly payload: unknown }[];
}

interface FakePiState {
	readonly pi: ExtensionAPI;
	readonly handlers: Map<string, Handler[]>;
	readonly commands: Map<
		string,
		{ readonly description?: string; handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }
	>;
	readonly events: FakePiEvents;
	readonly settingsCalls: { count: number };
	readonly waitIdleCalls: { count: number };
}

function createFakePi(): FakePiState {
	const handlers = new Map<string, Handler[]>();
	const commands = new Map<
		string,
		{ readonly description?: string; handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }
	>();
	const emitted: { readonly name: string; readonly payload: unknown }[] = [];
	const settingsCalls = { count: 0 };
	const waitIdleCalls = { count: 0 };
	const tools = makeTools();
	const commandList = makeCommands();
	const pi = {
		events: {
			emit(name: string, payload: unknown) {
				emitted.push({ name, payload });
			},
		},
		on(event: string, handler: Handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		registerCommand(
			name: string,
			definition: { description?: string; handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> },
		) {
			commands.set(name, definition);
		},
		getAllTools: () => tools,
		getActiveTools: () => ["read"],
		getCommands: () => commandList,
		getSettings() {
			settingsCalls.count += 1;
			return {
				compaction: { enabled: true, reserveTokens: 4096 },
				cacheWarming: "idle",
			} as unknown as ReturnType<ExtensionAPI["getSettings"]>;
		},
		sendUserMessage() {
			waitIdleCalls.count += 1;
		},
	} as unknown as ExtensionAPI;
	return { pi, handlers, commands, events: { emitted }, settingsCalls, waitIdleCalls };
}

async function fireEvent(
	handlers: Map<string, Handler[]>,
	event: string,
	payload: unknown,
	ctx: unknown,
): Promise<void> {
	for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
}

async function flushMicrotasks(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
	await new Promise<void>((resolve) => setImmediate(resolve));
}

async function waitFor(predicate: () => boolean, message: string, attempts = 50): Promise<void> {
	for (let attempt = 0; attempt < attempts; attempt++) {
		if (predicate()) return;
		await flushMicrotasks();
	}
	assert.fail(message);
}

function shutdown(handlers: Map<string, Handler[]>): Promise<void> {
	return fireEvent(handlers, "session_shutdown", {}, undefined);
}

function setHostControls(status: SidebarOpenPanelResult) {
	const calls: { readonly panelId: string; readonly options: unknown }[] = [];
	const layout = { splitActive: true, columns: 120, rows: 30, chatColumns: 81, panelColumns: 38 };
	let currentStatus = status;
	let currentLayout: typeof layout | undefined = layout;
	const controls: SidebarHostControls = {
		openPanel(panelId, options) {
			calls.push({ panelId, options });
			return currentStatus;
		},
		layout: () => currentLayout,
	};
	setSidebarHost(controls);
	return {
		calls,
		setStatus(next: SidebarOpenPanelResult) {
			currentStatus = next;
		},
		setLayout(next: typeof layout | undefined) {
			currentLayout = next;
		},
	};
}

function sectionDefinition() {
	const entry = listSidebarSections().find((candidate) => candidate.definition.id === "context.usage");
	assert.ok(entry, "context-view registers its sidebar section");
	return entry.definition;
}

function commandOf(fake: FakePiState, name = "context") {
	const command = fake.commands.get(name);
	assert.ok(command, `missing command ${name}`);
	return command;
}

function makeSnapshot(id: number, origin: RequestSnapshot["origin"] = "real-turn"): RequestSnapshot {
	return {
		id,
		origin,
		leafId: null,
		changes: { conversation: [], system: [] },
		guard: {
			status: "complete",
			dispatch: { provider: "test", api: "test", model: "test-model" },
			findings: [],
		},
	};
}

test("host: validates explicit agentDir/configPath and writes defaults to the explicit path", async () => {
	const agentDir = tempDir("host-agent-");
	const workspace = tempDir("host-workspace-");
	const fake = createFakePi();
	assert.throws(
		() => createContextViewHost(fake.pi, undefined as unknown as ContextViewHostOptions),
		/explicit non-empty agentDir/,
	);
	assert.throws(() => createContextViewHost(fake.pi, { agentDir: "" }), /explicit non-empty agentDir/);
	assert.throws(() => createContextViewHost(fake.pi, { agentDir: "   " }), /explicit non-empty agentDir/);
	assert.throws(
		() => createContextViewHost(fake.pi, { agentDir, configPath: "" }),
		/configPath must be a non-empty string/,
	);

	createContextViewHost(fake.pi, { agentDir });
	try {
		const ctx = createContext({ cwd: workspace });
		const command = commandOf(fake);
		await command.handler("config", ctx.ctx);
		const defaultPath = join(agentDir, "context-view.json");
		assert.equal(existsSync(defaultPath), true);
		assert.equal(JSON.parse(readFileSync(defaultPath, "utf8")).autoProbing, false);
		assert.deepEqual(ctx.notifications.at(-1), {
			message: `Created default configuration: ${defaultPath}`,
			type: "info",
		});

		await command.handler("config", ctx.ctx);
		assert.match(ctx.notifications.at(-1)?.message ?? "", /Left unchanged/);

		await command.handler("bogus", ctx.ctx);
		assert.deepEqual(ctx.notifications.at(-1), {
			message: "Usage: /context [usage|injections|config]",
			type: "error",
		});
	} finally {
		await shutdown(fake.handlers);
	}

	const otherAgentDir = tempDir("host-agent-");
	const explicitConfigPath = join(tempDir("host-config-"), "custom-context.json");
	const explicitFake = createFakePi();
	createContextViewHost(explicitFake.pi, {
		agentDir: otherAgentDir,
		configPath: explicitConfigPath,
		snapshots: new SnapshotStore(),
		configStore: new ConfigStore(explicitConfigPath),
	});
	try {
		const ctx = createContext({ cwd: workspace });
		await commandOf(explicitFake).handler("config", ctx.ctx);
		assert.equal(existsSync(explicitConfigPath), true);
		assert.equal(existsSync(join(otherAgentDir, "context-view.json")), false);
		assert.equal(ctx.notifications.at(-1)?.message, `Created default configuration: ${explicitConfigPath}`);
	} finally {
		await shutdown(explicitFake.handlers);
	}
});

test("host: registers command, sidebar section, and all lifecycle handlers; unsupported versions skip capture", async () => {
	resetSidebarRegistryForTests();
	const agentDir = tempDir("host-agent-");
	const workspace = tempDir("host-workspace-");
	const fake = createFakePi();
	createContextViewHost(fake.pi, { agentDir });
	try {
		const command = commandOf(fake);
		assert.equal(command.description, "[usage|injections|config] - Inspect context usage, injections");
		for (const event of [
			"session_start",
			"session_tree",
			"before_agent_start",
			"turn_end",
			"agent_end",
			"agent_settled",
			"model_select",
			"session_compact",
			"session_shutdown",
			"session_before_compact",
		]) {
			assert.ok((fake.handlers.get(event)?.length ?? 0) > 0, `missing handler for ${event}`);
		}

		const section = sectionDefinition();
		assert.equal(section.panelId, "context");
		assert.equal(section.panelTitle, "Context");
		assert.equal(section.panelOrder, 20);
		assert.equal(section.order, 10);
		assert.equal(typeof section.render, "function");
		assert.equal(typeof section.handleInput, "function");
		assert.equal(typeof section.handleClick, "function");
		assert.equal(typeof section.revealLine, "function");
		assert.equal(typeof section.allowModalInteraction, "function");
	} finally {
		await shutdown(fake.handlers);
	}

	resetSidebarRegistryForTests();
	const oldFake = createFakePi();
	createContextViewHost(oldFake.pi, {
		agentDir,
		version: "1.2.9",
		configPath: join(agentDir, "old-version.json"),
	});
	try {
		assert.deepEqual([...oldFake.commands.keys()], ["context"]);
		assert.equal(oldFake.handlers.size, 0);
		assert.equal(
			listSidebarSections().some((entry) => entry.definition.id === "context.usage"),
			false,
		);
		const ctx = createContext({ cwd: workspace });
		await commandOf(oldFake).handler("usage", ctx.ctx);
		assert.deepEqual(ctx.notifications.at(-1), {
			message: "/context requires Pi 1.3.0 or newer. This is Pi 1.2.9. Nothing was captured.",
			type: "error",
		});
	} finally {
		resetSidebarRegistryForTests();
	}
});

test("host: settings helpers use the explicit agentDir and live settings for reserve tokens", async () => {
	const agentDir = tempDir("host-settings-agent-");
	const workspace = tempDir("host-settings-workspace-");
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ cacheWarming: "idle", compaction: { enabled: true, reserveTokens: 4096 } }),
		"utf8",
	);
	const fake = createFakePi();
	assert.equal(readGlobalCacheWarmingMode(workspace, agentDir), "idle");
	assert.equal(readAutoCompactReserveTokens(fake.pi), 4096);
	assert.throws(() => readGlobalCacheWarmingMode(workspace, ""), /explicit agentDir/);

	resetSidebarRegistryForTests();
	createContextViewHost(fake.pi, { agentDir });
	try {
		const ctx = createContext({ cwd: workspace });
		await fireEvent(fake.handlers, "session_start", { type: "session_start" }, ctx.ctx);
		const section = sectionDefinition();
		const lines = section.render({ width: 38, height: 24, theme: plainTheme(), focused: true });
		const joined = lines.join("\n");
		assert.match(joined, /Context Usage/);
		assert.match(joined, /Categories/);
		assert.match(joined, /Auto-Compact Buffer/);
		assert.ok(fake.settingsCalls.count > 0, "usage build reads live pi settings");
	} finally {
		await shutdown(fake.handlers);
		resetSidebarRegistryForTests();
	}
});

test("host: /context command handles compaction, no UI, sidebar statuses, and fullscreen fallback", async () => {
	resetSidebarRegistryForTests();
	const agentDir = tempDir("host-agent-");
	const workspace = tempDir("host-workspace-");
	const fake = createFakePi();
	const hostControls = setHostControls("unavailable");
	createContextViewHost(fake.pi, { agentDir });
	try {
		const command = commandOf(fake);
		const fixture = createContext({ cwd: workspace });
		const ctx = fixture.ctx;

		// Compaction active refuses before opening any view.
		const compactionSignal = new AbortController();
		await fireEvent(
			fake.handlers,
			"session_before_compact",
			{ type: "session_before_compact", signal: compactionSignal.signal },
			ctx,
		);
		await command.handler("usage", ctx);
		assert.deepEqual(fixture.notifications.at(-1), {
			message: "/context usage is unavailable while compaction is in progress.",
			type: "warning",
		});
		await fireEvent(fake.handlers, "session_compact", { type: "session_compact" }, ctx);

		// Without a UI the warning goes to stderr.
		const originalWrite = process.stderr.write;
		const stderrChunks: string[] = [];
		process.stderr.write = ((chunk: string | Uint8Array) => {
			stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
			return true;
		}) as typeof process.stderr.write;
		try {
			const headless = createContext({ cwd: workspace, hasUI: false });
			await command.handler("usage", headless.ctx);
		} finally {
			process.stderr.write = originalWrite;
		}
		assert.match(stderrChunks.join(""), /\/context usage needs a UI that can show custom views\./);

		// Disabled sidebar panel: warning, no fullscreen fallback.
		hostControls.setStatus("disabled");
		hostControls.calls.length = 0;
		await command.handler("usage", ctx);
		assert.deepEqual(hostControls.calls, [{ panelId: "context", options: { focus: true } }]);
		assert.deepEqual(fixture.notifications.at(-1), {
			message: "Context panel is disabled in /sidebar. Enable it in /sidebar to show context usage.",
			type: "warning",
		});
		assert.equal(fixture.uiState.customCalls.length, 0);

		// Opened sidebar panel: focus it and return without an overlay.
		hostControls.setStatus("opened");
		hostControls.calls.length = 0;
		await command.handler("usage", ctx);
		assert.deepEqual(hostControls.calls, [{ panelId: "context", options: { focus: true } }]);
		assert.equal(fixture.uiState.customCalls.length, 0);

		// Unavailable sidebar host: fallback fullscreen usage opens and emits the WebCard claim.
		hostControls.setStatus("unavailable");
		const beforeClaims = fake.events.emitted.length;
		const pending = command.handler("usage", ctx);
		await waitFor(() => fixture.uiState.customCalls.length === 1, "fullscreen usage did not open");
		const customCall = fixture.uiState.customCalls[0]!;
		assert.deepEqual(customCall.options, {
			overlay: true,
			overlayOptions: { width: "100%", maxHeight: "100%", margin: 0 },
		});
		const component = customCall.component as {
			render(width: number): string[];
			handleInput(data: string): void;
		};
		const rendered = component.render(100).join("\n");
		assert.match(rendered, /Context Usage/);
		assert.match(rendered, /System Prompt/);
		assert.match(rendered, /Built-in Tools/);
		const claims = fake.events.emitted.slice(beforeClaims);
		assert.ok(claims.some((entry) => entry.name === PI_WEB_CLAIM_UI_EVENT));
		component.handleInput(ESC);
		await pending;
		assert.equal(fixture.notifications.at(-1)?.type, "warning");

		// RPC-like host returns from custom() without calling the factory: report unavailable.
		const skipped = createContext({ cwd: workspace });
		skipped.uiState.customBehavior = "skip-factory";
		await command.handler("usage", skipped.ctx);
		assert.deepEqual(skipped.notifications.at(-1), {
			message: "/context usage needs a UI that can show custom views.",
			type: "warning",
		});
	} finally {
		await shutdown(fake.handlers);
		resetSidebarRegistryForTests();
	}
});

test("host: /context injections uses the fallback, snapshot path, Esc close, and WebCard claim", async () => {
	resetSidebarRegistryForTests();
	const agentDir = tempDir("host-agent-");
	const workspace = tempDir("host-workspace-");
	const snapshots = new SnapshotStore();
	const fake = createFakePi();
	createContextViewHost(fake.pi, { agentDir, snapshots });
	try {
		const command = commandOf(fake);
		const fixture = createContext({ cwd: workspace });
		const ctx = fixture.ctx;

		// No snapshot: waitForIdle, then the pi-native fallback overlay.
		const fallbackPending = command.handler("injections", ctx);
		await waitFor(() => fixture.uiState.customCalls.length === 1, "fallback injections did not open");
		assert.equal(fixture.state.waitForIdleCalls, 1);
		assert.ok(
			fake.events.emitted.some((entry) => entry.name === PI_WEB_CLAIM_UI_EVENT),
			"injections claim emits the Pi Web event",
		);
		const fallbackComponent = fixture.uiState.customCalls[0]!.component as {
			render(width: number): string[];
			handleInput(data: string): void;
		};
		const fallbackLines = fallbackComponent.render(100);
		assert.ok(fallbackLines.length > 0);
		assert.match(fallbackLines.join("\n"), /System Prompt/);
		fallbackComponent.handleInput(ESC);
		await fallbackPending;

		// Snapshot exists: no waitForIdle and the snapshot path opens the overlay.
		snapshots.publish(makeSnapshot(1));
		const snapshotPending = command.handler("injections", ctx);
		await waitFor(() => fixture.uiState.customCalls.length === 2, "snapshot injections did not open");
		assert.equal(fixture.state.waitForIdleCalls, 1);
		const snapshotComponent = fixture.uiState.customCalls[1]!.component as {
			render(width: number): string[];
			handleInput(data: string): void;
		};
		const snapshotLines = snapshotComponent.render(100);
		assert.ok(snapshotLines.length > 0);
		assert.match(snapshotLines.join("\n"), /System Prompt/);
		snapshotComponent.handleInput(ESC);
		await snapshotPending;
		assert.equal(
			fixture.notifications.some((entry) => entry.message.includes("needs a UI")),
			false,
		);
	} finally {
		await shutdown(fake.handlers);
		resetSidebarRegistryForTests();
	}
});

test("host: sidebar section renders, navigates, clicks, reveals, opens selectable overlays, and cleans up", async () => {
	resetSidebarRegistryForTests();
	const agentDir = tempDir("host-agent-");
	const workspace = tempDir("host-workspace-");
	const snapshots = new SnapshotStore();
	const fake = createFakePi();
	setHostControls("unavailable");
	createContextViewHost(fake.pi, { agentDir, snapshots });
	try {
		const section = sectionDefinition();
		const theme = plainTheme();
		const renderContext = { width: 38, height: 24, theme, focused: true };
		const definition = section;

		// No ctx yet.
		assert.match(definition.render(renderContext).join("\n"), /Waiting for session data…/);
		assert.equal(definition.handleInput!(DOWN, renderContext), false);
		assert.equal(definition.handleClick!({ row: 0, x: 0 }, renderContext), false);

		// Context whose usage input cannot be built.
		const broken = createContext({ cwd: workspace, throwSystemPrompt: true });
		await fireEvent(fake.handlers, "session_start", { type: "session_start" }, broken.ctx);
		assert.match(definition.render(renderContext).join("\n"), /Context usage unavailable\./);

		// Normal context plus a captured snapshot.
		const fixture = createContext({ cwd: workspace, uiState: broken.uiState, ui: broken.ctx.ui });
		await fireEvent(fake.handlers, "session_start", { type: "session_start" }, fixture.ctx);
		snapshots.publish(makeSnapshot(1));
		const lines = definition.render(renderContext);
		const joined = lines.join("\n");
		assert.match(joined, /Context Usage/);
		assert.match(joined, /Categories/);
		assert.match(joined, /System Prompt/);
		assert.match(joined, /Built-in Tools/);
		assert.match(joined, /→.*System Prompt/);

		// Cache hit returns the same rendered lines array; session_tree invalidates.
		assert.strictEqual(definition.render(renderContext), lines);
		await fireEvent(fake.handlers, "session_tree", { type: "session_tree" }, fixture.ctx);
		const afterTree = definition.render(renderContext);
		assert.notStrictEqual(afterTree, lines);
		assert.equal(definition.handleInput!("x", renderContext), false);

		// Down selects Built-in Tools and exposes one-shot revealLine; Up returns.
		assert.equal(definition.handleInput!(DOWN, renderContext), true);
		const reveal = definition.revealLine?.();
		assert.equal(typeof reveal, "number");
		assert.ok((reveal ?? -1) >= 0);
		assert.equal(definition.revealLine?.(), undefined);
		const downRender = definition.render(renderContext);
		assert.match(downRender.join("\n"), /→.*Built-in Tools/);
		assert.equal(definition.handleInput!(UP, renderContext), true);
		const upRender = definition.render(renderContext);
		assert.match(upRender.join("\n"), /→.*System Prompt/);

		// Enter opens the selected category overlay beside the split sidebar.
		assert.equal(definition.allowModalInteraction?.(renderContext), false);
		assert.equal(definition.handleInput!(ENTER, renderContext), true);
		await waitFor(() => fixture.uiState.customCalls.length === 1, "category overlay did not open");
		const firstCall = fixture.uiState.customCalls[0]!;
		assert.deepEqual(firstCall.options, {
			overlay: true,
			overlayOptions: { width: 81, maxHeight: 30, anchor: "top-left", margin: 0 },
		});
		assert.equal(definition.allowModalInteraction?.(renderContext), true);
		const categoryComponent = firstCall.component as {
			render(width: number): string[];
			handleInput(data: string): void;
		};
		assert.match(categoryComponent.render(81).join("\n"), /System Prompt/);

		// Clicking another category switches the same overlay in place.
		const clickRow = upRender.findIndex((line) => line.includes("Built-in Tools"));
		assert.ok(clickRow >= 0);
		assert.equal(definition.handleClick!({ row: clickRow, x: 4 }, renderContext), true);
		await flushMicrotasks();
		assert.equal(fixture.uiState.customCalls.length, 1);
		assert.match(categoryComponent.render(81).join("\n"), /Built-in Tools/);
		assert.match(definition.render(renderContext).join("\n"), /→.*Built-in Tools/);
		assert.equal(definition.handleClick!({ row: 9999, x: 0 }, renderContext), false);

		// Esc closes the overlay and clears modal pass-through.
		categoryComponent.handleInput(ESC);
		await waitFor(
			() => definition.allowModalInteraction?.(renderContext) === false,
			"category overlay did not close",
		);

		// Shutdown releases the snapshot subscription, clears state, and drops modal pass-through.
		let changes = 0;
		const unsubscribeRegistry = subscribeSidebarRegistry(() => {
			changes += 1;
		});
		try {
			snapshots.publish(makeSnapshot(2));
			assert.ok(changes > 0, "snapshot publication notifies the sidebar");
			const beforeShutdown = changes;

			assert.equal(definition.handleInput!(ENTER, renderContext), true);
			await waitFor(() => fixture.uiState.customCalls.length === 2, "second category overlay did not open");
			assert.equal(definition.allowModalInteraction?.(renderContext), true);

			await shutdown(fake.handlers);
			assert.equal(snapshots.latest(), undefined);
			assert.equal(definition.allowModalInteraction?.(renderContext), false);
			assert.match(definition.render(renderContext).join("\n"), /Waiting for session data…/);
			snapshots.publish(makeSnapshot(3));
			assert.equal(changes, beforeShutdown, "session_shutdown unsubscribes snapshot updates");

			const secondComponent = fixture.uiState.customCalls[1]!.component as {
				handleInput(data: string): void;
			};
			secondComponent.handleInput(ESC);
			await flushMicrotasks();
		} finally {
			unsubscribeRegistry();
		}
	} finally {
		await shutdown(fake.handlers);
		resetSidebarRegistryForTests();
	}
});
