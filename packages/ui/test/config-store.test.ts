import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createDefaultPhysgoUiConfig, serializePhysgoUiConfig, withLanguage, withTheme } from "../src/config.ts";
import {
	loadPhysgoUiConfig,
	physgoUiConfigPath,
	savePhysgoUiConfig,
	updatePhysgoUiConfig,
} from "../src/config-store.ts";

async function tempDir(t: { after(callback: () => unknown): void }) {
	const dir = await mkdtemp(path.join(tmpdir(), "physgo-ui-config-"));
	t.after(async () => {
		await rm(dir, { recursive: true, force: true });
	});
	return dir;
}

test("physgoUiConfigPath joins agentDir and rejects empty input", () => {
	assert.equal(physgoUiConfigPath("/tmp/agent"), "/tmp/agent/physgo-ui.json");
	assert.equal(physgoUiConfigPath("/tmp/agent/"), "/tmp/agent/physgo-ui.json");
	assert.throws(() => physgoUiConfigPath(""), TypeError);
	assert.throws(() => physgoUiConfigPath(null as never), TypeError);
});

test("loadPhysgoUiConfig returns defaults on ENOENT without creating files", async (t) => {
	const dir = await tempDir(t);
	const agentDir = path.join(dir, "agent");
	const loaded = await loadPhysgoUiConfig(agentDir);
	assert.deepEqual(loaded.config, createDefaultPhysgoUiConfig());
	assert.deepEqual(loaded.errors, []);
	assert.equal(loaded.recovered, false);
	assert.equal(loaded.exists, false);
	assert.equal(loaded.path, path.join(agentDir, "physgo-ui.json"));
	assert.deepEqual(await readdir(dir), []);
});

test("savePhysgoUiConfig writes atomically with mode 0600 and roundtrips", async (t) => {
	const dir = await tempDir(t);
	const agentDir = path.join(dir, "nested", "agent");
	const target = withLanguage(
		withTheme(createDefaultPhysgoUiConfig(), {
			family: "mist-blue",
			appearance: "light",
		}),
		"en",
	);

	const saved = await savePhysgoUiConfig(agentDir, target);
	assert.equal(saved.path, path.join(agentDir, "physgo-ui.json"));
	assert.deepEqual(saved.config, target);
	const text = await readFile(saved.path, "utf8");
	assert.equal(text, serializePhysgoUiConfig(target));
	assert.equal((await stat(saved.path)).mode & 0o777, 0o600);
	assert.deepEqual((await readdir(agentDir)).sort(), ["physgo-ui.json"]);

	const loaded = await loadPhysgoUiConfig(agentDir);
	assert.deepEqual(loaded.config, target);
	assert.deepEqual(loaded.errors, []);
	assert.equal(loaded.recovered, false);
	assert.equal(loaded.exists, true);
	assert.equal(loaded.path, saved.path);

	const next = withTheme(target, { family: "sakura" });
	await savePhysgoUiConfig(agentDir, next);
	assert.deepEqual((await loadPhysgoUiConfig(agentDir)).config, next);
	assert.deepEqual((await readdir(agentDir)).sort(), ["physgo-ui.json"]);
});

test("savePhysgoUiConfig rejects invalid configs before touching the filesystem", async (t) => {
	const dir = await tempDir(t);
	const agentDir = path.join(dir, "agent");
	const base = createDefaultPhysgoUiConfig();

	const badTheme = { ...base, theme: { family: "system-adaptive", appearance: "dark" } } as never;
	await assert.rejects(() => savePhysgoUiConfig(agentDir, badTheme), /invalid physgo-ui config/);
	assert.deepEqual(await readdir(dir), []);

	const badLanguage = { ...base, language: "fr" } as never;
	await assert.rejects(() => savePhysgoUiConfig(agentDir, badLanguage), /invalid physgo-ui config/);
	assert.deepEqual(await readdir(dir), []);

	const withExtra = { ...base, extra: "ignored" };
	const savedExtra = await savePhysgoUiConfig(agentDir, withExtra);
	const stored = JSON.parse(await readFile(savedExtra.path, "utf8"));
	assert.equal("extra" in stored, false);
	assert.deepEqual(Object.keys(stored), ["version", "theme", "language"]);
});

test("loadPhysgoUiConfig reports corrupt files without overwriting them", async (t) => {
	const dir = await tempDir(t);
	const agentDir = path.join(dir, "agent");
	await mkdir(agentDir, { recursive: true });
	const file = path.join(agentDir, "physgo-ui.json");

	const corruptJson = "{ not valid json\n";
	await writeFile(file, corruptJson, "utf8");
	const parsedFailure = await loadPhysgoUiConfig(agentDir);
	assert.deepEqual(parsedFailure.config, createDefaultPhysgoUiConfig());
	assert.equal(parsedFailure.recovered, true);
	assert.equal(parsedFailure.exists, true);
	assert.ok(parsedFailure.errors.length >= 1);
	assert.match(parsedFailure.errors[0], /invalid JSON/);
	assert.equal(await readFile(file, "utf8"), corruptJson);

	const invalidShape = JSON.stringify({
		version: 1,
		theme: { family: "system-adaptive", appearance: "neon" },
		language: "fr",
	});
	await writeFile(file, invalidShape, "utf8");
	const shapeFailure = await loadPhysgoUiConfig(agentDir);
	assert.deepEqual(shapeFailure.config, createDefaultPhysgoUiConfig());
	assert.equal(shapeFailure.recovered, true);
	assert.equal(shapeFailure.exists, true);
	assert.ok(shapeFailure.errors.some((e) => e.includes("system-adaptive")));
	assert.ok(shapeFailure.errors.some((e) => e.includes("theme.appearance")));
	assert.ok(shapeFailure.errors.some((e) => e.includes("language")));
	assert.equal(await readFile(file, "utf8"), invalidShape);

	const partial = JSON.stringify({
		version: 1,
		theme: { family: "sakura", appearance: "light" },
		language: "de",
	});
	await writeFile(file, partial, "utf8");
	const partialResult = await loadPhysgoUiConfig(agentDir);
	assert.deepEqual(partialResult.config, {
		version: 1,
		theme: { family: "sakura", appearance: "light" },
		language: "auto",
	});
	assert.equal(partialResult.recovered, true);
	assert.equal(partialResult.errors.length, 1);
	assert.match(partialResult.errors[0], /language/);
	assert.equal(await readFile(file, "utf8"), partial);
});

test("updatePhysgoUiConfig updates atomically and rejects invalid updater results", async (t) => {
	const dir = await tempDir(t);
	const agentDir = path.join(dir, "agent");
	const initial = withLanguage(
		withTheme(createDefaultPhysgoUiConfig(), {
			family: "graphite-lavender",
			appearance: "light",
		}),
		"zh",
	);
	await savePhysgoUiConfig(agentDir, initial);

	const updated = await updatePhysgoUiConfig(agentDir, (current) =>
		withTheme(current, { family: "mist-blue", appearance: "dark" }),
	);
	assert.deepEqual(updated.config, {
		version: 1,
		theme: { family: "mist-blue", appearance: "dark" },
		language: "zh",
	});
	assert.deepEqual((await loadPhysgoUiConfig(agentDir)).config, updated.config);

	const before = await readFile(updated.path, "utf8");
	await assert.rejects(
		() =>
			updatePhysgoUiConfig(agentDir, (current) => ({
				...current,
				theme: { family: "system-adaptive", appearance: "dark" } as never,
			})),
		/invalid/,
	);
	assert.equal(await readFile(updated.path, "utf8"), before);

	await assert.rejects(
		() =>
			updatePhysgoUiConfig(agentDir, () => {
				throw new Error("updater failed");
			}),
		/updater failed/,
	);
	assert.equal(await readFile(updated.path, "utf8"), before);
	assert.deepEqual((await readdir(agentDir)).sort(), ["physgo-ui.json"]);
});

test("updatePhysgoUiConfig refuses corrupt files unless forceOverwriteCorrupt is true", async (t) => {
	const dir = await tempDir(t);
	const agentDir = path.join(dir, "agent");
	await mkdir(agentDir, { recursive: true });
	const file = path.join(agentDir, "physgo-ui.json");

	const corruptJson = "{ broken\n";
	await writeFile(file, corruptJson, "utf8");
	let called = false;
	await assert.rejects(
		() =>
			updatePhysgoUiConfig(agentDir, (current) => {
				called = true;
				return current;
			}),
		/refusing to overwrite invalid physgo-ui config/,
	);
	assert.equal(called, false);
	assert.equal(await readFile(file, "utf8"), corruptJson);

	const corruptShape = JSON.stringify({
		version: 1,
		theme: { family: "system-adaptive", appearance: "dark" },
		language: "zh",
	});
	await writeFile(file, corruptShape, "utf8");
	await assert.rejects(
		() => updatePhysgoUiConfig(agentDir, (current) => withLanguage(current, "en")),
		/refusing to overwrite invalid physgo-ui config/,
	);
	assert.equal(await readFile(file, "utf8"), corruptShape);

	const forced = await updatePhysgoUiConfig(agentDir, (current) => withLanguage(current, "en"), {
		forceOverwriteCorrupt: true,
	});
	assert.deepEqual(forced.config, {
		version: 1,
		theme: { family: "warm-clay", appearance: "dark" },
		language: "en",
	});
	assert.equal(await readFile(file, "utf8"), serializePhysgoUiConfig(forced.config));
	assert.deepEqual((await loadPhysgoUiConfig(agentDir)).config, forced.config);
});

test("failed atomic writes clean up temp files and preserve the previous target", async (t) => {
	const dir = await tempDir(t);
	const agentDir = path.join(dir, "agent");
	await mkdir(agentDir, { recursive: true });
	const original = createDefaultPhysgoUiConfig();
	await savePhysgoUiConfig(agentDir, original);
	const before = await readFile(path.join(agentDir, "physgo-ui.json"), "utf8");
	const replacement = withLanguage(original, "en");

	const failingRename = {
		rename: async () => {
			throw new Error("rename boom");
		},
	};
	await assert.rejects(() => savePhysgoUiConfig(agentDir, replacement, { fs: failingRename }), /rename boom/);
	assert.deepEqual((await readdir(agentDir)).sort(), ["physgo-ui.json"]);
	assert.equal(await readFile(path.join(agentDir, "physgo-ui.json"), "utf8"), before);

	const freshDir = path.join(dir, "fresh");
	await assert.rejects(() => savePhysgoUiConfig(freshDir, replacement, { fs: failingRename }), /rename boom/);
	assert.deepEqual(await readdir(freshDir), []);

	const failingWrite = {
		writeFile: async (filePath: string) => {
			await writeFile(filePath, "partial", "utf8");
			throw new Error("write boom");
		},
	};
	const writeDir = path.join(dir, "write-fail");
	await assert.rejects(() => savePhysgoUiConfig(writeDir, replacement, { fs: failingWrite }), /write boom/);
	assert.deepEqual(await readdir(writeDir), []);

	const failingRead = {
		readFile: async () => {
			const error = new Error("permission denied");
			(error as NodeJS.ErrnoException).code = "EACCES";
			throw error;
		},
	};
	await assert.rejects(() => loadPhysgoUiConfig(agentDir, { fs: failingRead }), /permission denied/);
});
