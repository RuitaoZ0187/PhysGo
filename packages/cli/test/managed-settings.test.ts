import assert from "node:assert/strict";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createAccountStore } from "../src/accounts.ts";
import { createRuntimeHost } from "../src/host.ts";
import { loadManagedSettings } from "../src/managed-settings.ts";
import { createCheckpointModel } from "./fixtures/checkpoint-model.ts";
import { makeHarnessFixture } from "./fixtures/workflow-terminal.ts";

test("native settings use local preferences without importing execution or trust controls", async (t) => {
	const { agentDir } = makeHarnessFixture(t).hostOptions;
	const file = join(agentDir, "settings.json");
	writeFileSync(
		file,
		JSON.stringify({
			shellPath: "/tmp/no-shell",
			shellCommandPrefix: "ignored",
			externalEditor: "ignored",
			extensions: ["./extension.ts"],
			defaultProjectTrust: "always",
			theme: "../../outside",
			editorPaddingX: 1024,
			terminal: { clearOnShrink: false, images: "kitty" },
			steeringMode: "all",
			compaction: { enabled: false, reserveTokens: -1 },
			modelThinkingLevels: { "test/model": "high", "bad/model": "invalid" },
		}),
	);
	const manager = await loadManagedSettings(agentDir);
	assert.equal(manager.isProjectTrusted(), false);
	assert.deepEqual(manager.getGlobalSettings(), {
		terminal: { clearOnShrink: false },
		steeringMode: "all",
		compaction: { enabled: false },
		modelThinkingLevels: { "test/model": "high" },
	});
	const before = manager.getGlobalSettings();
	manager.removeModelThinkingLevel("test", "model");
	manager.setEditorPaddingX(3);
	manager.setShowTerminalProgress(true);
	const store = createAccountStore(agentDir);
	await Promise.all([
		store.savePreferences(before, manager.getGlobalSettings()),
		store.setModelScope(["test/model"]),
		store.savePreferences(before, { ...before, terminal: { clearOnShrink: true } }),
	]);
	const persisted = JSON.parse(readFileSync(file, "utf8"));
	assert.deepEqual(persisted.enabledModels, ["test/model"]);
	assert.equal(persisted.editorPaddingX, 3);
	assert.deepEqual(persisted.terminal, { clearOnShrink: true, showTerminalProgress: true, images: "kitty" });
	assert.deepEqual((await loadManagedSettings(agentDir)).getAllModelThinkingLevels(), {});
});

test("managed settings refuse symlinks for both loading and updating", async (t) => {
	const { agentDir, cwd } = makeHarnessFixture(t).hostOptions;
	const outside = join(cwd, "other.json");
	writeFileSync(outside, "{}");
	symlinkSync(outside, join(agentDir, "settings.json"));
	await assert.rejects(loadManagedSettings(agentDir), /without links/);
	await assert.rejects(createAccountStore(agentDir).savePreferences({}, { editorPaddingX: 1 }), /without links/);
	assert.equal(readFileSync(outside, "utf8"), "{}");
});

test("managed settings honor native compaction budgets without loading model overrides", async (t) => {
	const { agentDir } = makeHarnessFixture(t).hostOptions;
	const file = join(agentDir, "settings.json");
	const defaults = { enabled: false, reserveTokens: 8192, keepRecentTokens: 512 };
	const modelOverrides = { "test/model": { reserveTokens: 1, keepRecentTokens: 2 } };
	writeFileSync(file, JSON.stringify({ compaction: { ...defaults, modelOverrides } }));
	const manager = await loadManagedSettings(agentDir);
	assert.deepEqual(manager.getGlobalSettings(), { compaction: defaults });
	assert.deepEqual(manager.getCompactionSettings({ provider: "test", id: "model" }), defaults);
	const before = manager.getGlobalSettings();
	manager.setCompactionEnabled(true);
	await createAccountStore(agentDir).savePreferences(before, manager.getGlobalSettings());
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).compaction, { ...defaults, enabled: true, modelOverrides });
	assert.deepEqual((await loadManagedSettings(agentDir)).getCompactionSettings(), { ...defaults, enabled: true });
	const config = join(agentDir, "compaction.json");
	assert.equal(JSON.parse(readFileSync(config, "utf8")).mode, "auto");
	const active = manager.getGlobalSettings();
	manager.setCompactionEnabled(false);
	await createAccountStore(agentDir).savePreferences(active, manager.getGlobalSettings());
	assert.equal(JSON.parse(readFileSync(config, "utf8")).mode, "manual");
});

test("managed compaction token budgets accept only non-negative safe integers", async (t) => {
	const { agentDir } = makeHarnessFixture(t).hostOptions;
	const file = join(agentDir, "settings.json");
	for (const value of [0, 20000, Number.MAX_SAFE_INTEGER, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, "512", null, true]) {
		const compaction = { reserveTokens: value, keepRecentTokens: value };
		writeFileSync(file, JSON.stringify({ compaction, terminal: { imageWidthCells: 1001 } }));
		const valid = typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
		assert.deepEqual((await loadManagedSettings(agentDir)).getGlobalSettings(), valid ? { compaction } : {});
	}
});

for (const useDefault of [false, true])
	test(
		useDefault
			? "model budget preserves two full recent interactions in the next request"
			: "512 retained tokens allow a three-turn grid session to compact and carry the summary to the next request",
		async (t) => {
			const { hostOptions } = makeHarnessFixture(t);
			if (!useDefault)
				writeFileSync(
					join(hostOptions.agentDir, "settings.json"),
					JSON.stringify({ compaction: { keepRecentTokens: 512 } }),
				);
			writeFileSync(
				join(hostOptions.agentDir, "compaction.json"),
				JSON.stringify({ schemaVersion: 1, mode: "manual" }),
			);
			const { modelRuntime, model, provider, respond, legacyCalls } =
				await createCheckpointModel("NOTE_SUMMARY_812");
			const sessionManager = SessionManager.inMemory(hostOptions.cwd);
			const host = await createRuntimeHost({
				...hostOptions,
				probeSandbox: () => ({ ok: false, message: "disabled" }),
				session: {
					modelRuntime,
					model,
					sessionManager,
					settingsManager: await loadManagedSettings(hostOptions.agentDir, {
						manager: sessionManager,
						model: () => ({ ...model, contextWindow: 30000 }),
					}),
				},
			});
			t.after(() => host.dispose());
			const grid = Array.from({ length: 760 }, (_, i) => `grid_${String(i).padStart(3, "0")}`).join(" ");
			provider.setResponses([fauxAssistantMessage(grid), fauxAssistantMessage(grid), fauxAssistantMessage(grid)]);
			for (const text of ["SEED_TURN 1 NOTE_ORIGINAL_812", "SEED_TURN 2", "SEED_TURN 3"])
				await host.runtime.session.prompt(text);
			provider.setResponses([respond, respond]);
			await host.runtime.compact();
			assert.equal(legacyCalls.length, 0);
			assert.equal(sessionManager.getBranch().filter((e) => e.type === "compaction").length, 1);
			let next = "";
			provider.setResponses([
				(context) => {
					next = JSON.stringify(context.messages);
					return fauxAssistantMessage("12 samples.");
				},
			]);
			await host.runtime.session.prompt("CHECK_SUMMARY");
			if (useDefault) {
				assert.match(next, /SEED_TURN 2/);
				assert.match(next, /SEED_TURN 3/);
			}
			assert.match(next, /NOTE_SUMMARY_812/);
			assert.doesNotMatch(next, /NOTE_ORIGINAL_812/);
		},
	);
