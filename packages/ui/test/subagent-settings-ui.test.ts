// Synthetic tests for the migrated /subagent SettingsList host UI.
// All files live under the repo .tmp directory for this process; no real home,
// network, legacy plugins or terminal initialization is involved.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import {
	applyRoleRouteSelection,
	configPathFor,
	defaultConfig,
	listModelsInScope,
	loadConfig,
	type ModelOption,
	type SubagentsConfig,
} from "@physgo/subagents";
import * as settingsUi from "../src/subagent-settings-ui.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TEST_ROOT = path.join(REPO_ROOT, ".tmp", `ui-tests-${process.pid}`);

after(() => {
	rmSync(TEST_ROOT, { recursive: true, force: true });
});

const MODEL_OPTIONS: readonly ModelOption[] = [
	{ provider: "p1", id: "m1", reasoning: true, thinkingLevels: ["low", "high", "max"] },
	{ provider: "p2", id: "m2", reasoning: false },
	{
		provider: "openai",
		id: "gpt-6.2-sol",
		reasoning: true,
		thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
	},
	{
		provider: "openai",
		id: "gpt-6.3-astra",
		reasoning: true,
		thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
	},
];

const KEYS = {
	up: "\x1b[A",
	down: "\x1b[B",
	enter: "\r",
	escape: "\x1b",
	backspace: "\x7f",
};

function makeFixture(prefix: string): { base: string; agent: string } {
	mkdirSync(TEST_ROOT, { recursive: true });
	const base = mkdtempSync(path.join(TEST_ROOT, prefix));
	const agent = path.join(base, "agent");
	mkdirSync(agent, { recursive: true });
	return { base, agent };
}

function writeConfigFile(agentDir: string, text: string | SubagentsConfig): void {
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		configPathFor(agentDir),
		typeof text === "string" ? text : `${JSON.stringify(text, null, 2)}\n`,
		"utf8",
	);
}

function makeTheme() {
	const slots: string[] = [];
	const fgTokens: string[] = [];
	const theme = {
		slots,
		fgTokens,
		fg(color: string, text: string): string {
			fgTokens.push(color);
			return String(text);
		},
		bg(_color: string, text: string): string {
			return String(text);
		},
		bold(text: string): string {
			return String(text);
		},
		dim(text: string): string {
			return String(text);
		},
		getPhysgoSlotColor(slot: string): undefined {
			slots.push(slot);
			return undefined;
		},
		appearance: "dark",
		getColorMode: () => "truecolor",
	};
	return theme;
}

function makeHarness(models: readonly ModelOption[] = MODEL_OPTIONS, mode = "tui") {
	const state = {
		notices: [] as Array<{ message: string; type?: string }>,
		renderCalls: 0,
		customCalls: 0,
		doneCalls: 0,
	};
	const theme = makeTheme();
	let component: Component | undefined;
	const tui = {
		terminal: { rows: 40 },
		requestRender(): void {
			state.renderCalls += 1;
		},
	} as unknown as TUI;
	const ctx = {
		mode,
		hasUI: true,
		scopedModels: models.map((model) => ({ model })),
		modelRegistry: {
			getAvailable: () => [...models],
			getAll: () => [...models],
		},
		ui: {
			custom(
				factory: (
					tui: TUI,
					theme: Theme,
					keybindings: Record<string, never>,
					done: (result?: undefined) => void,
				) => Component,
			): Promise<void> {
				state.customCalls += 1;
				component = factory(tui, theme as unknown as Theme, {}, () => {
					state.doneCalls += 1;
				});
				return Promise.resolve();
			},
			notify(message: string, type?: string): void {
				state.notices.push({ message, type });
			},
		},
	} as unknown as ExtensionCommandContext;

	const requireComponent = (): Component => {
		assert.ok(component, "custom component should be registered");
		return component;
	};
	return {
		ctx,
		theme,
		state,
		open: async (agentDir: string): Promise<void> => {
			await settingsUi.openSubagentSettings(ctx, agentDir);
		},
		resize: (rows: number) => {
			Object.assign(tui.terminal, { rows });
		},
		render: (width = 140): string => requireComponent().render(width).join("\n"),
		key: (data: string): void => {
			requireComponent().handleInput?.(data);
		},
	};
}

test("non-TUI mode and unreadable/invalid config fail closed; missing config loads defaults", async () => {
	const fx = makeFixture("settings-ui-gate-");
	try {
		const nonTui = makeHarness(MODEL_OPTIONS, "print");
		await nonTui.open(fx.agent);
		assert.equal(nonTui.state.customCalls, 0);
		assert.deepEqual(nonTui.state.notices, [{ message: "/subagent requires TUI mode", type: "error" }]);

		writeConfigFile(fx.agent, "{ not valid json");
		const invalid = makeHarness();
		await invalid.open(fx.agent);
		assert.equal(invalid.state.customCalls, 0);
		assert.equal(invalid.state.notices.length, 1);
		assert.equal(invalid.state.notices[0]?.type, "error");
		assert.match(invalid.state.notices[0]?.message ?? "", /^\/subagent config error \(fail-closed\): .*invalid JSON/);

		const blockedAgent = path.join(fx.base, "agent-is-a-file");
		writeFileSync(blockedAgent, "not a directory", "utf8");
		const unreadable = makeHarness();
		await unreadable.open(blockedAgent);
		assert.equal(unreadable.state.customCalls, 0);
		assert.equal(unreadable.state.notices[0]?.type, "error");
		assert.match(
			unreadable.state.notices[0]?.message ?? "",
			/^\/subagent config error \(fail-closed\): cannot read .*subagents\.json/,
		);

		const missingDir = path.join(fx.base, "missing-agent");
		const missing = makeHarness();
		await missing.open(missingDir);
		assert.equal(missing.state.customCalls, 1);
		assert.deepEqual(missing.state.notices, []);
		const view = missing.render();
		assert.match(view, /worker\s+opencode-go\/deepseek-v4\.1-flash · high/);
		assert.match(view, /codex allowed range\s+2 models, 5 efforts/);
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("main rows, scoped theme, role model->thinking flow, numeric validation and persistence", async () => {
	const fx = makeFixture("settings-ui-flow-");
	try {
		assert.deepEqual(Object.keys(settingsUi), ["openSubagentSettings"]);
		const h = makeHarness();
		await h.open(fx.agent);
		assert.equal(h.state.customCalls, 1);

		const main = h.render();
		assert.doesNotMatch(main, /\bdiscuss\b/i);
		assert.match(main, /^╭─ Subagent settings .*╮/);
		h.resize(20);
		const compact = h.render(48).split("\n");
		assert.ok(compact.length <= 18);
		assert.match(compact[0]!, /Subagent settings/);
		assert.match(compact.at(-1)!, /^╰─+╯$/);
		h.resize(40);
		assert.match(main, /worker\s+opencode-go\/deepseek-v4\.1-flash · high/);
		assert.match(main, /thinker\s+opencode-go\/deepseek-v4\.1-flash · max/);
		assert.match(main, /reviewer\s+opencode-go\/deepseek-v4\.1-flash · max/);
		assert.match(main, /Chat\s+opencode-go\/deepseek-v4\.1-flash · high/);
		assert.match(main, /codex default\s+openai\/gpt-6\.3-astra · high/);
		assert.match(main, /codex allowed range\s+2 models, 5 efforts/);
		assert.match(main, /max concurrent runs\s+6/);
		assert.match(main, /idle suspend \(min\)\s+15/);
		assert.match(main, /context warn %\s+65/);
		assert.match(main, /context warn basis\s+window/);
		assert.match(main, /context reserve tokens\s+16384/);
		assert.match(main, /context warn tokens\s+null/);
		assert.match(main, /Chat default context\s+clean/);
		assert.match(main, /Chat interrupt key\s+alt\+x/);
		assert.match(main, /Chat quote key\s+alt\+s/);
		assert.match(main, /Chat context key\s+alt\+c/);
		assert.match(main, /codex max payload tokens\s+8000/);
		assert.equal(/worker · model|worker · thinking/.test(main), false);
		assert.ok(h.theme.slots.includes("subagents.settings.text"), "main UI resolves scoped theme slots");

		const rendersBefore = h.state.renderCalls;
		h.key(KEYS.enter);
		let view = h.render();
		assert.match(view, /^╭─ Subagent settings .*╮/);
		assert.match(view, /worker · model/);
		assert.match(view, /p1\/m1/);
		assert.match(view, /p2\/m2/);
		assert.ok(
			h.theme.slots.some((slot) => slot.startsWith("subagents.picker.")),
			"picker resolves scoped theme slots",
		);
		h.key(KEYS.down);
		h.key(KEYS.enter);
		view = h.render();
		assert.match(view, /worker · thinking/);
		assert.match(view, /模型 p2\/m2 · 可选：off/);
		h.key(KEYS.enter);

		const expected = applyRoleRouteSelection(defaultConfig(), "worker", "p2/m2", "off", listModelsInScope(h.ctx));
		assert.equal(expected.error, undefined);
		const persisted = loadConfig(fx.agent);
		assert.equal(persisted.error, undefined);
		assert.deepEqual(persisted.config, expected.config);
		assert.deepEqual(persisted.config?.roles.worker, { provider: "p2", model: "m2", thinking: "off" });
		assert.match(h.render(), /worker\s+p2\/m2 · off/);
		assert.ok(h.state.renderCalls > rendersBefore);
		assert.equal(h.state.doneCalls, 0);

		for (let i = 0; i < 6; i++) h.key(KEYS.down);
		h.key(KEYS.enter);
		view = h.render();
		assert.match(view, /Max concurrent runs \(1-24\)/);
		assert.match(view, /Enter saves · Esc cancels/);

		h.key(KEYS.backspace);
		h.key(KEYS.backspace);
		h.key("2");
		h.key("5");
		h.key(KEYS.enter);
		assert.match(h.render(), /Enter an integer from 1 to 24/);
		assert.equal(loadConfig(fx.agent).config?.limits.maxRunning, 6);
		assert.equal(h.state.notices.length, 0);

		h.key(KEYS.backspace);
		h.key(KEYS.backspace);
		h.key("8");
		h.key(KEYS.enter);
		assert.equal(loadConfig(fx.agent).config?.limits.maxRunning, 8);
		assert.match(h.render(), /max concurrent runs\s+8/);
		assert.equal(h.state.notices.length, 0);

		h.key(KEYS.escape);
		assert.equal(h.state.doneCalls, 1);
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("codex allowed-range multi-select and codex default chained flow persist", async () => {
	const fx = makeFixture("settings-ui-codex-");
	try {
		const h = makeHarness();
		await h.open(fx.agent);

		for (let i = 0; i < 5; i++) h.key(KEYS.down);
		h.key(KEYS.enter);
		let view = h.render();
		assert.match(view, /codex allowed range · models/);
		assert.match(view, /\[✓\] gpt-6\.2-sol/);
		assert.match(view, /\[✓\] gpt-6\.3-astra/);
		assert.match(view, /Enter Effort · Space Toggle · Esc Back/);
		h.key(KEYS.down);
		h.key(KEYS.enter);
		view = h.render();
		assert.match(view, /codex allowed range · gpt-6\.2-sol · thinking/);
		assert.match(view, /\[✓\] low/);
		h.key(" ");
		assert.equal(loadConfig(fx.agent).config?.roles.codex.allowed["gpt-6.2-sol"]?.includes("low"), false);
		assert.match(h.render(), /\[ \] low/);

		h.key(KEYS.escape);
		view = h.render();
		assert.match(view, /codex allowed range · models/);
		assert.match(view, /4 efforts/);
		h.key(" ");
		assert.equal("gpt-6.2-sol" in (loadConfig(fx.agent).config?.roles.codex.allowed ?? {}), false);
		assert.match(h.render(), /\[ \] gpt-6\.2-sol/);
		h.key(" ");
		assert.equal(loadConfig(fx.agent).config?.roles.codex.allowed["gpt-6.2-sol"]?.length, 5);
		assert.match(h.render(), /\[✓\] gpt-6\.2-sol/);
		h.key(KEYS.escape);
		assert.match(h.render(), /codex allowed range\s+2 models, 5 efforts/);

		h.key(KEYS.up);
		h.key(KEYS.enter);
		view = h.render();
		assert.match(view, /codex default · model/);
		assert.match(view, /openai\/gpt-6\.3-astra/);
		h.key(KEYS.up);
		h.key(KEYS.enter);
		view = h.render();
		assert.match(view, /codex default · thinking/);
		h.key(KEYS.down);
		h.key(KEYS.enter);
		const persisted = loadConfig(fx.agent);
		assert.equal(persisted.error, undefined);
		assert.equal(persisted.config?.roles.codex.defaultModel, "gpt-6.2-sol");
		assert.equal(persisted.config?.roles.codex.defaultThinking, "xhigh");
		assert.match(h.render(), /codex default\s+openai\/gpt-6\.2-sol · xhigh/);
		assert.equal(h.state.notices.length, 0);
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});

test("save failure after load reports error via notify", async () => {
	const fx = makeFixture("settings-ui-save-fail-");
	try {
		writeConfigFile(fx.agent, defaultConfig());
		const h = makeHarness();
		await h.open(fx.agent);
		assert.equal(h.state.customCalls, 1);
		assert.equal(h.state.notices.length, 0);

		for (let i = 0; i < 9; i++) h.key(KEYS.down);
		assert.match(h.render(), /→ context warn basis\s+window/);

		rmSync(fx.agent, { recursive: true, force: true });
		writeFileSync(fx.agent, "blocking file so saveConfig cannot create the agent dir", "utf8");
		h.key(KEYS.enter);

		assert.equal(h.state.notices.length, 1);
		assert.equal(h.state.notices[0]?.type, "error");
		assert.match(h.state.notices[0]?.message ?? "", /^\/subagent: cannot write .*subagents\.json/);
	} finally {
		rmSync(fx.base, { recursive: true, force: true });
	}
});
