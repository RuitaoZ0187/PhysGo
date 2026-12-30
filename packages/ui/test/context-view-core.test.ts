// Synthetic tests for the migrated context-view pure core/config/usage modules.
// Uses isolated temp dirs only; never touches the real home/agent dir.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
	AGGREGATE_SOURCE,
	AGGREGATE_SOURCE_ID,
	buildSnapshot,
	type CategoryColors,
	CONFIG_FILE_NAME,
	type ConfigStore,
	ConfigStore as ConfigStoreClass,
	type ContextUsageSnapshot,
	collectPreviewEntries,
	computeUsage,
	DEFAULT_CONFIG,
	DEFAULT_MAP_SIZE,
	extensionSource,
	getConfigFilePath,
	groupInjections,
	type InjectionItem,
	type InjectionSnapshot,
	isContextPaletteColor,
	isHexColor,
	isSameModel,
	loadConfigFile,
	type ModelIdentity,
	normalizeInlineText,
	normalizeMultilineText,
	normalizePreviewText,
	PI_SOURCE,
	resolveCategoryColor,
	resolveContextPaletteColor,
	resolveNextRequestModel,
	sumTokenDiffs,
	THEME_COLOR_NAMES,
	type TokenDiff,
	toReportedUsage,
	type UsageCategory,
	type UsageInputs,
	type UsagePreviewEntry,
	writeConfigDefaults,
} from "../src/context-view/index.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const TEST_ROOT = path.join(REPO_ROOT, ".tmp", `ui-tests-${process.pid}`);

function tempDir(prefix: string): string {
	mkdirSync(TEST_ROOT, { recursive: true });
	const dir = mkdtempSync(path.join(TEST_ROOT, prefix));
	return dir;
}

after(() => {
	rmSync(TEST_ROOT, { recursive: true, force: true });
});

function writeJson(filePath: string, value: unknown): void {
	mkdirSync(path.dirname(filePath), { recursive: true });
	writeFileSync(filePath, JSON.stringify(value, undefined, 2), "utf8");
}

function asMessages(messages: readonly unknown[]): UsageInputs["messages"] {
	return messages as unknown as UsageInputs["messages"];
}

function item(input: {
	id: string;
	kind: InjectionItem["kind"];
	source: InjectionItem["source"];
	label: string;
	tokens: number;
	chars?: number;
	text?: string;
	children?: InjectionItem[];
	diff?: TokenDiff;
	diffOnly?: boolean;
}): InjectionItem {
	return {
		chars: input.chars ?? input.tokens * 4,
		text: input.text ?? input.label,
		...input,
	};
}

function assistant(
	timestamp: number,
	overrides: {
		provider?: string;
		api?: string;
		model?: string;
		content: readonly unknown[];
		reasoning?: number;
		stopReason?: string;
	},
): Record<string, unknown> {
	return {
		role: "assistant",
		timestamp,
		provider: overrides.provider ?? "prov",
		api: overrides.api ?? "anthropic-messages",
		model: overrides.model ?? "model-a",
		content: overrides.content,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			...(overrides.reasoning === undefined ? {} : { reasoning: overrides.reasoning }),
		},
		stopReason: overrides.stopReason ?? "stop",
	};
}

test("config: defaults, missing file, invalid JSON, partial overrides and warnings", () => {
	const dir = tempDir("config-");
	assert.equal(CONFIG_FILE_NAME, "context-view.json");
	assert.equal(getConfigFilePath(dir), path.join(dir, "context-view.json"));
	assert.equal(DEFAULT_CONFIG.autoProbing, false);
	assert.deepEqual(DEFAULT_MAP_SIZE, { columns: 16, rows: 16 });
	assert.equal(DEFAULT_CONFIG.categoryColors.size, 15);
	assert.equal(DEFAULT_CONFIG.categoryColors.get("system-prompt"), "ctx:system-prompt");
	assert.equal(THEME_COLOR_NAMES.includes("accent"), true);
	assert.equal(THEME_COLOR_NAMES.includes("thinkingMax"), true);

	const missing = getConfigFilePath(dir);
	const loadedMissing = loadConfigFile(missing);
	assert.deepEqual(loadedMissing.warnings, []);
	assert.deepEqual(loadedMissing.config, DEFAULT_CONFIG);

	const invalidJson = path.join(dir, "invalid.json");
	writeFileSync(invalidJson, "{ not json", "utf8");
	const invalidResult = loadConfigFile(invalidJson);
	assert.equal(invalidResult.config, DEFAULT_CONFIG);
	assert.equal(invalidResult.warnings.length, 1);
	assert.match(invalidResult.warnings[0], /^Cannot parse .*: .*\. Using default configuration\.$/);

	const arrayRoot = path.join(dir, "array.json");
	writeFileSync(arrayRoot, "[]", "utf8");
	const arrayResult = loadConfigFile(arrayRoot);
	assert.equal(arrayResult.config, DEFAULT_CONFIG);
	assert.deepEqual(arrayResult.warnings, [
		`${CONFIG_FILE_NAME} must contain a JSON object. Using default configuration.`,
	]);

	const partialPath = path.join(dir, "partial.json");
	writeJson(partialPath, {
		systemPromptColor: "#ABC",
		userMessagesColor: "accent",
		instructionFilesColor: "ctx:skills",
		systemToolsColor: "#FF0000",
		mapCols: 20,
		mapRows: 4,
		autoProbing: true,
		iconStyle: "Nerd",
		iconStyles: { Nerd: "x" },
		unknownKey: 1,
		skillsColor: "not-a-color",
		customToolsColor: "#12345",
		mapCols2: 12,
		assistantMessagesColor: "warning",
		toolCallsColor: "#112233",
		extensionsColor: 42,
		compactedDataColor: "#ABCDEF",
		freeSpaceColor: "#abcdef",
		legacyColor: "#000000",
	});

	const result = loadConfigFile(partialPath);
	assert.equal(result.config.categoryColors.get("system-prompt"), "#aabbcc");
	assert.equal(result.config.categoryColors.get("user-messages"), "accent");
	assert.equal(result.config.categoryColors.get("context-files"), "ctx:skills");
	assert.equal(result.config.categoryColors.get("built-in-tools"), "#ff0000");
	assert.equal(result.config.categoryColors.get("assistant-messages"), "warning");
	assert.equal(result.config.categoryColors.get("tool-calls"), "#112233");
	assert.equal(result.config.categoryColors.get("compacted-data"), "#abcdef");
	assert.equal(result.config.categoryColors.get("free-space"), "#abcdef");
	assert.equal(result.config.mapSize.columns, 20);
	assert.equal(result.config.mapSize.rows, 4);
	assert.equal(result.config.autoProbing, true);
	assert.equal(result.warnings.length, 6);
	assert.ok(result.warnings.includes('Ignoring unknown context-view.json key "unknownKey".'));
	assert.ok(result.warnings.includes('Ignoring unknown context-view.json key "legacyColor".'));
	assert.ok(
		result.warnings.includes(
			'Ignoring invalid color for "skillsColor". Expected a theme color name, a hex value, or a ctx:* palette slot.',
		),
	);
	assert.ok(
		result.warnings.includes(
			'Ignoring invalid color for "customToolsColor". Expected a theme color name, a hex value, or a ctx:* palette slot.',
		),
	);
	assert.ok(
		result.warnings.includes(
			'Ignoring invalid color for "extensionsColor". Expected a theme color name, a hex value, or a ctx:* palette slot.',
		),
	);

	const badSizePath = path.join(dir, "bad-size.json");
	writeJson(badSizePath, { mapCols: 3, mapRows: 65, autoProbing: "yes" });
	const badSize = loadConfigFile(badSizePath);
	assert.equal(badSize.config.mapSize.columns, 16);
	assert.equal(badSize.config.mapSize.rows, 16);
	assert.equal(badSize.config.autoProbing, false);
	assert.deepEqual(badSize.warnings, [
		'Ignoring invalid size for "mapCols". Expected an integer between 4 and 64.',
		'Ignoring invalid size for "mapRows". Expected an integer between 4 and 64.',
		'Ignoring invalid value for "autoProbing". Expected true or false.',
	]);
});

test("config: colors resolve to palette defaults, hex, and fallback", () => {
	const colors: CategoryColors = new Map([
		["skills", "ctx:skills"],
		["system-prompt", "#aabbcc"],
	]);
	assert.equal(resolveCategoryColor(colors, "skills"), "ctx:skills");
	assert.equal(resolveCategoryColor(colors, "system-prompt"), "#aabbcc");
	assert.equal(resolveCategoryColor(colors, "missing"), "ctx:fallback");
	assert.equal(resolveCategoryColor(colors, undefined), "ctx:fallback");
	assert.equal(isHexColor("#aabbcc"), true);
	assert.equal(isHexColor("accent"), false);
	assert.equal(isContextPaletteColor("ctx:skills"), true);
	assert.equal(isContextPaletteColor("blue1"), false);
	assert.equal(resolveContextPaletteColor("ctx:system-prompt", "dark"), "#7FA3E8");
	assert.equal(resolveContextPaletteColor("ctx:system-prompt", "light"), "#234F9A");
	assert.equal(resolveContextPaletteColor("ctx:free-space", undefined), "#929BA9");
});

test("config: writeConfigDefaults creates, completes without clobbering, and fails safely", () => {
	const dir = tempDir("config-write-");
	const filePath = getConfigFilePath(dir);
	const first = writeConfigDefaults(filePath);
	assert.deepEqual(first, { type: "created", filePath });
	assert.equal(existsSync(filePath), true);
	const createdJson = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
	assert.equal(createdJson.autoProbing, false);
	assert.equal(createdJson.mapCols, 16);
	assert.equal(createdJson.mapRows, 16);
	assert.equal(createdJson.systemPromptColor, "ctx:system-prompt");
	assert.equal(createdJson.freeSpaceColor, "ctx:free-space");
	assert.equal(createdJson.iconStyle, undefined);
	assert.equal(createdJson.iconStyles, undefined);
	assert.equal(Object.keys(createdJson).length, 15 + 2 + 1);

	const second = writeConfigDefaults(filePath);
	assert.deepEqual(second, { type: "unchanged", filePath });

	const partialPath = path.join(dir, "partial.json");
	const originalText =
		'{\n  "systemPromptColor": "not-a-color",\n  "memoryColor": "#abc",\n  "userKeys": {"keep": true},\n  "autoProbing": true\n}\n';
	writeFileSync(partialPath, originalText, "utf8");
	const completed = writeConfigDefaults(partialPath);
	assert.deepEqual(completed, { type: "completed", filePath: partialPath });
	const completedText = readFileSync(partialPath, "utf8");
	const completedJson = JSON.parse(completedText) as Record<string, unknown>;
	assert.equal(completedJson.systemPromptColor, "not-a-color");
	assert.equal(completedJson.memoryColor, "#abc");
	assert.deepEqual(completedJson.userKeys, { keep: true });
	assert.equal(completedJson.autoProbing, true);
	assert.equal(completedJson.instructionFilesColor, undefined, "renamed alias counts as present");
	assert.equal(completedJson.skillsColor, "ctx:skills");
	assert.equal(completedJson.mapCols, 16);
	assert.equal(completedText.includes('"memoryColor"'), true);
	assert.equal(writeConfigDefaults(partialPath).type, "unchanged");

	const invalidPath = path.join(dir, "broken.json");
	writeFileSync(invalidPath, "{ broken", "utf8");
	const failed = writeConfigDefaults(invalidPath);
	assert.equal(failed.type, "failed");
	if (failed.type === "failed") assert.match(failed.reason, /JSON/);
	assert.equal(readFileSync(invalidPath, "utf8"), "{ broken");

	const arrayPath = path.join(dir, "array.json");
	writeFileSync(arrayPath, "[]", "utf8");
	const arrayFailed = writeConfigDefaults(arrayPath);
	assert.equal(arrayFailed.type, "failed");
	if (arrayFailed.type === "failed") assert.equal(arrayFailed.reason, "context-view.json must contain a JSON object");
	assert.equal(readFileSync(arrayPath, "utf8"), "[]");
});

test("config: ConfigStore caches, reports warnings once, and reloads on mtime change", () => {
	const dir = tempDir("config-store-");
	const filePath = getConfigFilePath(dir);
	const store: ConfigStore = new ConfigStoreClass(filePath);

	const missing = store.load();
	assert.deepEqual(missing.warnings, []);
	assert.equal(missing.config, DEFAULT_CONFIG);

	writeJson(filePath, { autoProbing: true, bogus: 1 });
	const date1 = new Date(1_700_000_000_000);
	const date2 = new Date(1_700_000_100_000);
	utimesSync(filePath, date1, date1);

	const first = store.load();
	assert.equal(first.config.autoProbing, true);
	assert.equal(first.warnings.length, 1);
	assert.match(first.warnings[0], /Ignoring unknown context-view\.json key "bogus"\./);

	const again = store.load();
	assert.equal(again.config.autoProbing, true);
	assert.deepEqual(again.warnings, [], "warnings report once per file revision");

	// Rewrite the file but keep the same mtime: the cache must still serve the old revision.
	writeJson(filePath, { autoProbing: false, mapCols: 24 });
	utimesSync(filePath, date1, date1);
	const cached = store.load();
	assert.equal(cached.config.autoProbing, true);
	assert.deepEqual(cached.warnings, []);

	// A changed mtime reloads the new content and reports its warnings again.
	utimesSync(filePath, date2, date2);
	const reloaded = store.load();
	assert.equal(reloaded.config.autoProbing, false);
	assert.equal(reloaded.config.mapSize.columns, 24);
	assert.deepEqual(reloaded.warnings, []);
});

test("model: extensionSource compact labels and provenance", () => {
	const pkg = extensionSource({ source: "npm:pi-web-providers" });
	assert.deepEqual(pkg, { id: "tool-source:npm:pi-web-providers", label: "npm:pi-web-providers", native: false });

	const pkgWithPath = extensionSource({ source: "npm:x", path: "/a/b/index.ts" });
	assert.deepEqual(pkgWithPath, { id: "tool-source:npm:x", label: "npm:x", native: false });

	const localPath = "/repo/context/extensions/index.ts";
	const local = extensionSource({ source: "local", path: localPath });
	assert.deepEqual(local, {
		id: `tool-source:local:${localPath}`,
		label: "extensions",
		native: false,
	});

	const a = { source: "local", path: "/a/shared/index.ts" };
	const b = { source: "cli", path: "/b/shared/index.ts" };
	assert.equal(extensionSource(a, [a, b]).label, "a/shared");
	assert.equal(extensionSource(b, [a, b]).label, "b/shared");
	assert.equal(extensionSource(a, [a]).label, "shared", "index.ts is stripped and unique tail compacted");

	const windows = { source: "auto", path: "C:\\ext\\alpha\\index.js" };
	assert.equal(extensionSource(windows).label, "alpha");
});

test("model: groupInjections, buildSnapshot and sumTokenDiffs", () => {
	const ext1 = { id: "ext:one", label: "one", native: false };
	const ext2 = { id: "ext:two", label: "two", native: false };
	const baseSource = { ...PI_SOURCE };
	const base = item({
		id: "base",
		kind: "base-prompt",
		source: baseSource,
		label: "Base",
		tokens: 100,
		diff: { added: 2, removed: 1 },
	});
	const builtin = item({
		id: "tool:builtin",
		kind: "tool",
		source: PI_SOURCE,
		label: "Built-in",
		tokens: 50,
	});
	const otherTool = item({
		id: "tool:other",
		kind: "tool",
		source: PI_SOURCE,
		label: "Other",
		tokens: 80,
	});
	const child = item({ id: "child", kind: "message", source: ext1, label: "Child", tokens: 10 });
	const extItem = item({
		id: "ext-item",
		kind: "message",
		source: ext1,
		label: "Ext One",
		tokens: 200,
		children: [child],
		diff: { added: 5, removed: 0 },
	});
	const extTwoItem = item({ id: "ext-two-item", kind: "message", source: ext2, label: "Ext Two", tokens: 30 });
	const aggregate = item({
		id: "payload",
		kind: "payload-change",
		source: AGGREGATE_SOURCE,
		label: "Payload",
		tokens: 10,
		diff: { added: 99, removed: 99 },
		diffOnly: true,
	});

	const groups = groupInjections([aggregate, extTwoItem, builtin, extItem, otherTool, base]);
	assert.deepEqual(
		groups.map((group) => group.source.id),
		[PI_SOURCE.id, ext1.id, ext2.id, AGGREGATE_SOURCE_ID],
	);
	assert.equal(groups[0].totalTokens, 230);
	assert.deepEqual(
		groups[0].items.map((entry) => entry.id),
		["base", "tool:builtin", "tool:other"],
	);
	assert.deepEqual(groups[0].diff, { added: 2, removed: 1 });
	assert.equal(groups[1].totalTokens, 200, "child tokens are not added to the group total");
	assert.deepEqual(
		groups[1].items.map((entry) => entry.id),
		["ext-item"],
	);
	assert.deepEqual(groups[1].diff, { added: 5, removed: 0 });
	assert.equal(groups[3].totalTokens, 0, "diff-only rows do not add to totals");
	assert.equal(groups[3].diff, undefined);

	baseSource.label = "mutated";
	assert.equal(groups[0].source.label, "pi", "source is copied");
	assert.equal(groups[0].items[0].source.label, "pi", "item source is copied");
	const childCopy = groups[1].items[0].children?.[0];
	assert.ok(childCopy);
	(child as unknown as { label: string }).label = "changed";
	assert.equal(childCopy.label, "Child", "nested children are copied");

	const snapshot = buildSnapshot([extTwoItem, base, builtin]);
	assert.equal(snapshot.totalTokens, 100 + 50 + 30);
	assert.equal(snapshot.groups.length, 2);

	assert.equal(sumTokenDiffs([]), undefined);
	assert.equal(sumTokenDiffs([undefined, { added: 0, removed: 0 }]), undefined);
	assert.deepEqual(sumTokenDiffs([undefined, { added: 3, removed: 1 }, { added: 2, removed: 1 }]), {
		added: 5,
		removed: 2,
	});
});

test("model-identity: isSameModel and resolveNextRequestModel with virtual models", () => {
	const model: ModelIdentity = { provider: "prov", api: "anthropic-messages", id: "model-a" };
	assert.equal(isSameModel({ provider: "prov", api: "anthropic-messages", model: "model-a" }, model), true);
	assert.equal(isSameModel({ provider: "other", api: "anthropic-messages", model: "model-a" }, model), false);
	assert.equal(isSameModel({ provider: "prov", api: "other", model: "model-a" }, model), false);
	assert.equal(isSameModel({ provider: "prov", api: "anthropic-messages", model: "model-b" }, model), false);

	const messages = asMessages([
		assistant(1, { provider: "p", api: "a", model: "old-error", content: [], stopReason: "error" }),
		assistant(2, { provider: "p", api: "a", model: "old-aborted", content: [], stopReason: "aborted" }),
		assistant(3, { provider: "p", api: "a", model: "good", content: [], stopReason: "stop" }),
		{ role: "user", content: "hello", timestamp: 4 },
		assistant(5, { provider: "p", api: "a", model: "latest", content: [], stopReason: "length" }),
	]);

	assert.equal(resolveNextRequestModel(undefined, messages), undefined);
	assert.deepEqual(resolveNextRequestModel(model, messages), model);
	assert.notEqual(resolveNextRequestModel(model, messages), model, "physical selection returns a copy");

	const virtual: ModelIdentity = { provider: "p", api: "pi-virtual", id: "router" };
	assert.deepEqual(resolveNextRequestModel(virtual, messages), { provider: "p", api: "a", id: "latest" });

	const failedOnly = asMessages([
		assistant(1, { provider: "p", api: "a", model: "bad1", content: [], stopReason: "error" }),
		assistant(2, { provider: "p", api: "a", model: "bad2", content: [], stopReason: "aborted" }),
	]);
	assert.equal(resolveNextRequestModel(virtual, failedOnly), undefined);
	assert.equal(resolveNextRequestModel(virtual, asMessages([])), undefined);
});

test("usage: computeUsage classifies prompt, tools, messages, totals and reported fields", () => {
	const extSource = { id: "tool-source:npm:custom", label: "npm:custom", native: false };
	const mcpSource = { id: "mcp:server", label: "server", native: false };
	const snapshot: InjectionSnapshot = buildSnapshot([
		item({ id: "base", kind: "base-prompt", source: PI_SOURCE, label: "Base", tokens: 40 }),
		item({ id: "append", kind: "append-prompt", source: PI_SOURCE, label: "Append", tokens: 10 }),
		item({
			id: "context",
			kind: "context-file",
			source: PI_SOURCE,
			label: "Files",
			tokens: 20,
			children: [
				item({ id: "agents", kind: "context-file", source: PI_SOURCE, label: "AGENTS.md", tokens: 12 }),
				item({ id: "readme", kind: "context-file", source: PI_SOURCE, label: "README.md", tokens: 8 }),
			],
		}),
		item({ id: "skills", kind: "skills", source: PI_SOURCE, label: "Skills", tokens: 15 }),
		item({
			id: "tool:builtin",
			kind: "tool",
			source: PI_SOURCE,
			label: "Built-in Tools",
			tokens: 30,
			children: [
				item({ id: "read", kind: "tool", source: PI_SOURCE, label: "read", tokens: 20 }),
				item({ id: "bash", kind: "tool", source: PI_SOURCE, label: "bash", tokens: 10 }),
			],
		}),
		item({ id: "tool:custom", kind: "tool", source: extSource, label: "custom", tokens: 25 }),
		item({ id: "tool:mcp", kind: "tool", source: mcpSource, label: "server tool", tokens: 12 }),
		item({ id: "snap-message", kind: "message", source: extSource, label: "ignored message item", tokens: 7 }),
	]);

	const messages = asMessages([
		{ role: "system", content: "system prompt ignored here", timestamp: 100 },
		{ role: "user", content: "abcd", timestamp: 200 },
		assistant(300, {
			content: [
				{ type: "thinking", thinking: "think" },
				{ type: "text", text: "text" },
				{ type: "toolCall", id: "c1", name: "read", arguments: { path: "x" } },
			],
		}),
		{
			role: "toolResult",
			toolCallId: "c1",
			toolName: "read",
			content: [{ type: "text", text: "abcd" }],
			isError: false,
			timestamp: 400,
		},
		{
			role: "toolResult",
			toolCallId: "c2",
			toolName: "bash",
			content: [{ type: "text", text: "12345678" }],
			isError: false,
			timestamp: 410,
		},
		{
			role: "bashExecution",
			command: "echo hi",
			output: "hi",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: 420,
		},
		{
			role: "bashExecution",
			command: "hidden",
			output: "ignored",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			excludeFromContext: true,
			timestamp: 425,
		},
		{ role: "custom", customType: "alpha", content: "hello", display: false, timestamp: 430 },
		{
			role: "custom",
			customType: "beta",
			content: [{ type: "text", text: "zzzz" }],
			display: false,
			timestamp: 440,
		},
		{ role: "branchSummary", summary: "branch", fromId: null, timestamp: 450 },
		{ role: "compactionSummary", summary: "compaction", tokensBefore: 100, timestamp: 460 },
	]);

	const computedAt = new Date(12345);
	const result: ContextUsageSnapshot = computeUsage({
		snapshot,
		messages,
		reported: { tokens: 123, contextWindow: 1000, percent: 12.3 },
		modelLabel: "test-model",
		nextRequestModel: { provider: "prov", api: "anthropic-messages", id: "model-a" },
		computedAt,
		autoCompactReserveTokens: 64,
	});

	assert.equal(result.computedAt, computedAt);
	assert.equal(result.modelLabel, "test-model");
	assert.deepEqual(result.reported, { tokens: 123, contextWindow: 1000, percent: 12.3 });
	assert.equal(result.autoCompactReserveTokens, 64);
	assert.deepEqual(
		result.categories.map((category) => category.id),
		[
			"system-prompt",
			"context-files",
			"skills",
			"built-in-tools",
			"custom-tools",
			"mcp-tools",
			"user-messages",
			"assistant-messages",
			"assistant-thinking",
			"tool-calls",
			"tool-output",
			"extensions",
			"compacted-data",
		],
	);
	assert.equal(
		result.estimatedTokens,
		result.categories.reduce((sum, category) => sum + category.tokens, 0),
	);

	const byId = new Map(result.categories.map((category) => [category.id, category]));
	const checkTotals = (category: UsageCategory): void => {
		assert.ok(category.tokens > 0, `${category.id} must be non-empty`);
		if (category.children !== undefined) {
			assert.equal(
				category.tokens,
				category.children.reduce((sum, child) => sum + child.tokens, 0),
				`${category.id} equals the sum of its children`,
			);
			for (const child of category.children) checkTotals(child);
		}
		if (category.entries !== undefined) {
			assert.equal(
				category.tokens,
				category.entries.reduce((sum, entry) => sum + entry.tokens, 0),
				`${category.id} equals the sum of its entries`,
			);
		}
	};
	for (const category of result.categories) checkTotals(category);

	assert.equal(byId.get("system-prompt")?.tokens, 50);
	assert.deepEqual(
		byId.get("system-prompt")?.children?.map((child) => child.label),
		["Base", "Append"],
	);
	assert.equal(byId.get("context-files")?.tokens, 20);
	assert.equal(byId.get("skills")?.tokens, 15);
	assert.equal(byId.get("built-in-tools")?.tokens, 30);
	assert.deepEqual(
		byId.get("built-in-tools")?.children?.map((child) => child.label),
		["read", "bash"],
	);
	assert.equal(byId.get("custom-tools")?.tokens, 25);
	assert.equal(byId.get("mcp-tools")?.tokens, 12);
	assert.equal(byId.get("user-messages")?.tokens, 1);
	assert.deepEqual(byId.get("user-messages")?.entries?.[0], {
		timestamp: 200,
		breadcrumb: ["user"],
		tokens: 1,
		text: "abcd",
	});
	assert.equal(byId.get("assistant-messages")?.tokens, 1);
	assert.equal(byId.get("assistant-messages")?.entries?.[0].text, "text");
	assert.equal(byId.get("assistant-thinking")?.tokens, 2);
	assert.equal(byId.get("assistant-thinking")?.entries?.[0].text, "think");
	assert.equal(byId.get("tool-calls")?.tokens, 4);
	const toolCallEntry = byId.get("tool-calls")?.entries?.[0];
	assert.equal(toolCallEntry?.text, 'read({"path":"x"})');
	assert.deepEqual(toolCallEntry?.jsonSpan, { start: 5, end: 17 });
	assert.equal(toolCallEntry?.breadcrumb.join("/"), "assistant/read");

	const toolOutput = byId.get("tool-output");
	assert.ok(toolOutput);
	assert.equal(toolOutput.tokens, 6 + 2 + 1);
	assert.deepEqual(
		toolOutput.children?.map((child) => child.id),
		["bash-executions", "tool-result:bash", "tool-result:read"],
	);
	const bashLeaf = toolOutput.children?.find((child) => child.id === "bash-executions");
	assert.equal(bashLeaf?.entries?.[0].text, "$ echo hi\nhi");
	assert.equal(
		toolOutput.children?.some((child) => child.entries?.some((entry) => entry.text.includes("ignored"))),
		false,
		"excluded bash executions are skipped",
	);

	const extensions = byId.get("extensions");
	assert.equal(extensions?.tokens, 3);
	assert.deepEqual(
		extensions?.children?.map((child) => child.id),
		["custom-message:alpha", "custom-message:beta"],
	);
	assert.equal(extensions?.children?.[0].entries?.[0].text, "hello");
	assert.equal(extensions?.children?.[1].entries?.[0].text, "zzzz");

	const compacted = byId.get("compacted-data");
	assert.ok(compacted);
	assert.deepEqual(
		compacted.entries?.map((entry) => entry.breadcrumb.join("/")),
		["branch", "compaction"],
	);
	assert.deepEqual(
		compacted.entries?.map((entry) => entry.text),
		["branch", "compaction"],
	);
	assert.equal(
		result.categories.some((category) => category.label.includes("ignored message")),
		false,
		"snapshot message items are left to message classification",
	);
});

test("usage: thinking filter honors nextRequestModel and reported reasoning metadata", () => {
	const emptySnapshot: InjectionSnapshot = buildSnapshot([]);
	const messages = asMessages([
		assistant(1, {
			provider: "prov",
			api: "a",
			model: "model-a",
			content: [
				{ type: "thinking", thinking: "aaaa" },
				{ type: "text", text: "bbbb" },
			],
		}),
		assistant(2, {
			provider: "prov",
			api: "a",
			model: "model-b",
			content: [
				{ type: "thinking", thinking: "cccc" },
				{ type: "text", text: "dddd" },
			],
		}),
	]);

	const thinkingTexts = (usage: ContextUsageSnapshot): string[] =>
		usage.categories.find((category) => category.id === "assistant-thinking")?.entries?.map((entry) => entry.text) ??
		[];

	const forA = computeUsage({
		snapshot: emptySnapshot,
		messages,
		nextRequestModel: { provider: "prov", api: "a", id: "model-a" },
	});
	assert.deepEqual(thinkingTexts(forA), ["aaaa"]);
	assert.deepEqual(
		forA.categories.find((category) => category.id === "assistant-messages")?.entries?.map((entry) => entry.text),
		["bbbb", "dddd"],
	);

	const forB = computeUsage({
		snapshot: emptySnapshot,
		messages,
		nextRequestModel: { provider: "prov", api: "a", id: "model-b" },
	});
	assert.deepEqual(thinkingTexts(forB), ["cccc"]);

	const unfiltered = computeUsage({ snapshot: emptySnapshot, messages });
	assert.deepEqual(thinkingTexts(unfiltered), ["aaaa", "cccc"]);

	const reportedMessages = asMessages([
		assistant(10, {
			provider: "prov",
			api: "anthropic-messages",
			model: "model-a",
			content: [{ type: "thinking", thinking: "abcd" }],
			reasoning: 10,
		}),
	]);
	const reported = computeUsage({
		snapshot: emptySnapshot,
		messages: reportedMessages,
		nextRequestModel: { provider: "prov", api: "anthropic-messages", id: "model-a" },
	});
	const reportedEntry = reported.categories.find((category) => category.id === "assistant-thinking")?.entries?.[0];
	assert.equal(reportedEntry?.tokens, 10);
	assert.equal(reportedEntry?.visibleTokens, 1);
	assert.deepEqual(reportedEntry?.invisibleReasoning, {
		tokens: 9,
		basis: "provider-reported",
		encoded: false,
	});

	const completions = computeUsage({
		snapshot: emptySnapshot,
		messages: asMessages([
			assistant(11, {
				provider: "prov",
				api: "openai-completions",
				model: "model-a",
				content: [{ type: "thinking", thinking: "abcd" }],
				reasoning: 10,
			}),
		]),
	});
	const completionsEntry = completions.categories.find((category) => category.id === "assistant-thinking")
		?.entries?.[0];
	assert.equal(completionsEntry?.tokens, 1);
	assert.equal(completionsEntry?.invisibleReasoning, undefined);
});

test("usage: collectPreviewEntries flattens and sorts chronologically only when timestamped", () => {
	const entry = (timestamp: number | undefined, text: string): UsagePreviewEntry => ({
		...(timestamp === undefined ? {} : { timestamp }),
		breadcrumb: ["x"],
		tokens: 1,
		text,
	});
	const category: UsageCategory = {
		id: "root",
		label: "Root",
		tokens: 4,
		entries: [entry(300, "c"), entry(100, "a")],
		children: [
			{
				id: "child",
				label: "Child",
				tokens: 1,
				entries: [entry(200, "b")],
			},
		],
	};
	assert.deepEqual(
		collectPreviewEntries(category).map((value) => value.text),
		["a", "b", "c"],
	);

	const withTimeless: UsageCategory = {
		id: "root",
		label: "Root",
		tokens: 3,
		entries: [entry(300, "late"), { breadcrumb: ["x"], tokens: 1, text: "timeless" }],
		children: [
			{
				id: "child",
				label: "Child",
				tokens: 1,
				entries: [entry(100, "early")],
			},
		],
	};
	assert.deepEqual(
		collectPreviewEntries(withTimeless).map((value) => value.text),
		["late", "timeless", "early"],
	);
	assert.deepEqual(collectPreviewEntries({ id: "empty", label: "Empty", tokens: 0 }), []);
});

test("usage: toReportedUsage converts nullable fields", () => {
	assert.equal(toReportedUsage(undefined), undefined);
	const known = toReportedUsage({ tokens: 123, contextWindow: 1000, percent: 12.3 });
	assert.deepEqual(known, { tokens: 123, contextWindow: 1000, percent: 12.3 });
	const unknown = toReportedUsage({ tokens: null, contextWindow: 1000, percent: null });
	assert.deepEqual(unknown, { tokens: undefined, contextWindow: 1000, percent: undefined });
});

test("text: normalizers strip terminal sequences and normalize whitespace", () => {
	assert.equal(normalizeMultilineText("a\r\nb\rc\nd"), "a\nb\nc\nd");
	assert.equal(normalizeMultilineText("\u001b[31mred\u001b[0m"), "red");
	assert.equal(normalizeMultilineText("\u001b]0;title\u0007ok"), "ok");
	assert.equal(normalizeMultilineText("a\u0001b\u007fc"), "abc");
	assert.equal(normalizeMultilineText("a\tb"), "a\tb");
	assert.equal(normalizePreviewText("a\tb\r\nc\u001b[1m"), "a    b\nc");
	assert.equal(normalizeInlineText("  a\t\n  b  "), "a b");
	assert.equal(normalizeInlineText("x\u001b[2Jy\u0000z"), "xyz");
});
