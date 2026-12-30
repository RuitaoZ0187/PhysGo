// Synthetic in-memory tests for the migrated context-view snapshot composition
// core: projection, replay, and injections. No real home, filesystem, network,
// model, or extension runtime is used.

import assert from "node:assert/strict";
import { test } from "node:test";

import type { SystemMessage, Tool } from "@earendil-works/pi-ai";
import type { BuildSystemPromptOptions, SessionEntry, ToolInfo } from "@earendil-works/pi-coding-agent";

import {
	AGGREGATE_SOURCE,
	applyRequestSnapshot,
	applySystemChanges,
	buildFallbackInjectionsSnapshot,
	buildInjectionsSnapshot,
	buildNativeSnapshot,
	buildUsageSnapshot,
	type ConversationChange,
	captureActiveTools,
	copyPromptOptions,
	type GuardFinding,
	type InjectionItem,
	type InjectionSnapshot,
	markForcedPrompt,
	PI_SOURCE,
	type RequestMessage,
	type RequestSnapshot,
	readProjection,
	replayedToolSlices,
	SYSTEM_PROMPT_ITEM_ID,
	type SystemChange,
	splitHiddenTools,
} from "../src/context-view/index.ts";

const STAMP = "2026-01-01T00:00:00.000Z";

type SyntheticTool = {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
};

function toolDeclaration(
	name: string,
	description = `${name} declaration`,
	parameters: Record<string, unknown> = { type: "object", properties: { path: { type: "string" } } },
): SyntheticTool {
	return { name, description, parameters };
}

function messageContent(message: RequestMessage): unknown {
	return "content" in message ? message.content : undefined;
}

function toolInfo(input: {
	name: string;
	source?: string;
	path?: string;
	description?: string;
	parameters?: Record<string, unknown>;
	promptGuidelines?: string[];
}): ToolInfo {
	return {
		name: input.name,
		description: input.description ?? `${input.name} description`,
		parameters: (input.parameters ?? {
			type: "object",
			properties: { path: { type: "string" } },
		}) as ToolInfo["parameters"],
		exposure: "direct",
		...(input.promptGuidelines === undefined ? {} : { promptGuidelines: input.promptGuidelines }),
		sourceInfo: {
			path: input.path ?? `builtin:${input.name}`,
			source: input.source ?? "builtin",
			scope: "user",
			origin: "top-level",
		},
	};
}

function systemMessage(
	content: SystemMessage["content"],
	sections?: Record<string, string | null>,
	toolsAdded?: Tool[],
): SystemMessage {
	return {
		role: "system",
		content,
		...(sections === undefined ? {} : { sections }),
		...(toolsAdded === undefined ? {} : { toolsAdded }),
		timestamp: 1,
	};
}

function userMessage(text: string): RequestMessage {
	return { role: "user", content: text, timestamp: 2 };
}

function assistantMessage(text: string): RequestMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "test-provider",
		model: "test-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 3,
	};
}

function customMessage(customType: string, text: string): RequestMessage {
	return { role: "custom", customType, content: text, display: true, timestamp: 4 };
}

function messageEntry(id: string, parentId: string | null, message: RequestMessage): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: STAMP,
		message: message as Extract<SessionEntry, { type: "message" }>["message"],
	};
}

function customMessageEntry(id: string, parentId: string | null, customType: string, content: string): SessionEntry {
	return { type: "custom_message", id, parentId, timestamp: STAMP, customType, content, display: true };
}

function snapshot(input: Partial<RequestSnapshot> = {}): RequestSnapshot {
	return {
		id: 1,
		origin: "real-turn",
		leafId: null,
		changes: { conversation: [], system: [] },
		guard: { status: "pending" },
		...input,
	};
}

function allItems(result: InjectionSnapshot): InjectionItem[] {
	return result.groups.flatMap((group) => group.items);
}

function itemById(result: InjectionSnapshot, id: string): InjectionItem {
	const item = allItems(result).find((candidate) => candidate.id === id);
	assert.ok(item, `expected item ${id}`);
	return item;
}

function childById(item: InjectionItem, id: string): InjectionItem {
	const child = item.children?.find((candidate) => candidate.id === id);
	assert.ok(child, `expected child ${id} under ${item.id}`);
	return child;
}

function syntheticItem(
	overrides: Partial<InjectionItem> & Pick<InjectionItem, "id" | "label" | "text">,
): InjectionItem {
	return {
		kind: "base-prompt",
		source: PI_SOURCE,
		chars: overrides.text.length,
		tokens: Math.ceil(overrides.text.length / 4),
		...overrides,
	};
}

function setHome(value: string | undefined): void {
	if (value === undefined) delete process.env.HOME;
	else process.env.HOME = value;
}

// ============================================================================
// Projection
// ============================================================================

test("readProjection projects session entries at a leaf and applies the message filter", () => {
	const entries: SessionEntry[] = [
		messageEntry("e0", null, systemMessage("base prompt")),
		messageEntry("e1", "e0", userMessage("hello")),
		messageEntry("e2", "e1", assistantMessage("answer")),
		customMessageEntry("e3", "e2", "ext-note", "custom body"),
		messageEntry("e4", "e3", userMessage("probe message")),
	];
	const filter = (messages: RequestMessage[]): RequestMessage[] =>
		messages.filter(
			(message) =>
				!(message.role === "user" && typeof message.content === "string" && message.content.includes("probe")),
		);

	const projected = readProjection(entries, "e4", filter);
	assert.deepEqual(
		projected.map((entry) => entry.entryId),
		["e0", "e1", "e2", "e3"],
	);
	assert.deepEqual(
		projected.map((entry) => ({ role: entry.message.role, content: messageContent(entry.message) })),
		[
			{ role: "system", content: "base prompt" },
			{ role: "user", content: "hello" },
			{ role: "assistant", content: [{ type: "text", text: "answer" }] },
			{ role: "custom", content: "custom body" },
		],
	);
	// Filtering happens before messages are attached to their source entry.
	const custom = projected.find((entry) => entry.entryId === "e3");
	assert.equal(custom?.message.role, "custom");
	assert.equal(custom?.message.role === "custom" ? custom.message.customType : undefined, "ext-note");

	// An earlier leaf excludes entries appended after it, and null means an empty projection.
	assert.deepEqual(
		readProjection(entries, "e2", (messages) => messages).map((entry) => entry.entryId),
		["e0", "e1", "e2"],
	);
	assert.deepEqual(
		readProjection(entries, null, (messages) => messages),
		[],
	);
	assert.deepEqual(
		readProjection([], "missing", (messages) => messages),
		[],
	);
});

test("applyRequestSnapshot applies conversation changes by baseline entry and drops stale targets", () => {
	const entries: SessionEntry[] = [
		messageEntry("e0", null, systemMessage("base prompt")),
		messageEntry("e1", "e0", userMessage("first")),
		messageEntry("e2", "e1", assistantMessage("answer")),
		customMessageEntry("e3", "e2", "ext-note", "custom body"),
	];
	const conversation: ConversationChange[] = [
		{
			type: "modified",
			entryId: "e1",
			message: userMessage("first edited"),
			attribution: { customType: "edit-note", provenance: { source: "local", reason: "synthetic" } },
		},
		{ type: "deleted", entryId: "e2", attribution: { customType: "assistant" } },
		{ type: "modified", entryId: "missing", message: userMessage("ghost"), attribution: {} },
		{ type: "modified", entryId: "e0", message: systemMessage("cannot replace system"), attribution: {} },
		{
			type: "added",
			message: customMessage("added-ext", "added body"),
			attribution: { customType: "added-ext", provenance: { source: "local", reason: "synthetic" } },
		},
	];
	const applied = applyRequestSnapshot({
		snapshot: snapshot({ leafId: "e3", changes: { conversation, system: [] } }),
		entries,
		leafId: "e3",
		filterMessages: (messages) => messages,
	});

	assert.deepEqual(
		applied.branchMessages.map((message) => message.role),
		["system", "user", "assistant", "custom"],
	);
	assert.deepEqual(
		applied.messages.map((message) => ({
			role: message.role,
			content: messageContent(message),
			customType: message.role === "custom" ? message.customType : undefined,
		})),
		[
			{ role: "system", content: "base prompt", customType: undefined },
			{ role: "user", content: "first edited", customType: undefined },
			{ role: "custom", content: "custom body", customType: "ext-note" },
			{ role: "custom", content: "added body", customType: "added-ext" },
		],
	);
	assert.deepEqual(applied.systemChanges, []);
	assert.equal(applied.forcedPrompt, undefined);
	// Sources are not mutated and attribution stays on the recorded changes.
	assert.equal(conversation[0]?.type === "modified" ? conversation[0].attribution.customType : undefined, "edit-note");

	const withoutSnapshot = applyRequestSnapshot({
		snapshot: undefined,
		entries,
		leafId: "e3",
		filterMessages: (messages) => messages,
	});
	assert.deepEqual(withoutSnapshot.messages, withoutSnapshot.branchMessages);
	assert.equal(withoutSnapshot.messages.length, 4);
	assert.deepEqual(withoutSnapshot.systemChanges, []);

	const empty = applyRequestSnapshot({
		snapshot: undefined,
		entries: [],
		leafId: null,
		filterMessages: (messages) => messages,
	});
	assert.deepEqual(empty, { messages: [], branchMessages: [], systemChanges: [] });
});

test("applyRequestSnapshot keeps system changes only while the replayed system state matches", () => {
	const parameters = { type: "object", properties: { path: { type: "string" } } };
	const readDeclaration: Tool = { name: "read", description: "Read files", parameters };
	const reorderedRead: Tool = { parameters, description: "Read files", name: "read" };
	const changedRead: Tool = { name: "read", description: "Read files changed", parameters };
	const baseEntries: SessionEntry[] = [
		messageEntry("e0", null, systemMessage("base prompt", undefined, [readDeclaration])),
		messageEntry("e1", "e0", userMessage("hello")),
	];
	const system: SystemChange[] = [
		{ type: "section", name: "addendum", text: "<addendum>\nrequest addition\n</addendum>" },
	];
	const fresh = snapshot({ leafId: "e1", changes: { conversation: [], system }, forcedPrompt: "forced prompt" });

	const applied = applyRequestSnapshot({
		snapshot: fresh,
		entries: baseEntries,
		leafId: "e1",
		filterMessages: (messages) => messages,
	});
	assert.deepEqual(applied.systemChanges, system);
	assert.equal(applied.forcedPrompt, "forced prompt");

	// A later system delta changes the replayed content, so request-only state is stale.
	const contentDelta = [...baseEntries, messageEntry("e2", "e1", systemMessage("later delta"))];
	const staleContent = applyRequestSnapshot({
		snapshot: fresh,
		entries: contentDelta,
		leafId: "e2",
		filterMessages: (messages) => messages,
	});
	assert.deepEqual(staleContent.systemChanges, []);
	assert.equal(staleContent.forcedPrompt, undefined);

	// Same declaration content in a different top-level key order compares equal.
	const equalTools = [...baseEntries, messageEntry("e2", "e1", systemMessage("", {}, [reorderedRead]))];
	const retainedTools = applyRequestSnapshot({
		snapshot: fresh,
		entries: equalTools,
		leafId: "e2",
		filterMessages: (messages) => messages,
	});
	assert.deepEqual(retainedTools.systemChanges, system);
	assert.equal(retainedTools.forcedPrompt, "forced prompt");

	// A changed declaration is a different replayed tool state.
	const differentTools = [...baseEntries, messageEntry("e2", "e1", systemMessage("", {}, [changedRead]))];
	const droppedTools = applyRequestSnapshot({
		snapshot: fresh,
		entries: differentTools,
		leafId: "e2",
		filterMessages: (messages) => messages,
	});
	assert.deepEqual(droppedTools.systemChanges, []);
	assert.equal(droppedTools.forcedPrompt, undefined);

	// No system changes and no forced prompt never inspects replay state.
	const plain = applyRequestSnapshot({
		snapshot: snapshot({ leafId: "e1" }),
		entries: baseEntries,
		leafId: "e1",
		filterMessages: (messages) => messages,
	});
	assert.deepEqual(plain.systemChanges, []);
	assert.equal(plain.forcedPrompt, undefined);
});

// ============================================================================
// Replay
// ============================================================================

test("splitHiddenTools removes hidden declarations and reports hidden names in order", () => {
	const tools = [{ name: "read" }, { name: "hidden" }, { name: "web" }];
	assert.deepEqual(splitHiddenTools(tools, ["hidden", "missing"]), {
		declared: [{ name: "read" }, { name: "web" }],
		hiddenNames: ["hidden"],
	});
	assert.deepEqual(splitHiddenTools(tools, undefined), {
		declared: tools,
		hiddenNames: [],
	});
	assert.deepEqual(splitHiddenTools([], ["hidden"]), { declared: [], hiddenNames: [] });
});

test("markForcedPrompt marks only the System Prompt item and leaves unforced input untouched", () => {
	const system = syntheticItem({ id: SYSTEM_PROMPT_ITEM_ID, label: "System Prompt", text: "prompt" });
	const tool = syntheticItem({ id: "tool:builtin", label: "Tools", text: "tool", kind: "tool" });
	const items = [system, tool];

	assert.equal(markForcedPrompt(items, undefined), items);
	const marked = markForcedPrompt(items, "forced text");
	assert.notEqual(marked, items);
	assert.equal(marked[0]?.change, "forced");
	assert.equal(marked[1], tool);
	assert.equal(system.change, undefined);
});

test("applySystemChanges replays content, sections, and tool declarations in capture order", () => {
	const read = toolDeclaration("read", "Read files");
	const obsolete = toolDeclaration("obsolete", "Obsolete tool");
	const updatedRead = toolDeclaration("read", "Read files v2");
	const web = toolDeclaration("web", "Web tool");
	const base = systemMessage(
		"Base content",
		{
			tools: "<tools>\n- read: Read files\n</tools>",
			rules: "<rules>\nold rules\n</rules>",
			obsolete: "old section",
		},
		[read, obsolete],
	);
	const changes: SystemChange[] = [
		{ type: "content", text: "New content" },
		{ type: "section", name: "rules", text: "<rules>\nnew rules\n</rules>" },
		{ type: "section", name: "addendum", text: "<addendum>\nadded\n</addendum>" },
		{ type: "section", name: "obsolete", text: null },
		{ type: "section", name: "missing", text: null },
		{ type: "section", name: "docs", text: "docs body" },
		{ type: "tool", name: "read", declaration: updatedRead },
		{ type: "tool", name: "web", declaration: web },
		{ type: "tool", name: "obsolete", declaration: null },
		{ type: "tool", name: "missing", declaration: null },
	];

	const request = applySystemChanges(base, changes);
	assert.equal(request.state.content, "New content");
	assert.deepEqual(request.state.sections, {
		tools: "<tools>\n- read: Read files\n</tools>",
		rules: "<rules>\nnew rules\n</rules>",
		addendum: "<addendum>\nadded\n</addendum>",
		docs: "docs body",
	});
	assert.deepEqual(request.prompt.replayed, {
		content: request.state.content,
		sections: request.state.sections,
	});
	assert.equal(request.prompt.sections?.get("preamble"), "modified");
	assert.equal(request.prompt.sections?.get("rules"), "modified");
	assert.equal(request.prompt.sections?.get("addendum"), "added");
	assert.equal(request.prompt.sections?.get("docs"), "added");
	assert.equal(request.prompt.sections?.has("missing"), false);
	assert.deepEqual(request.prompt.deleted, [{ name: "obsolete", text: "old section" }]);
	assert.deepEqual(
		request.declarations.map((declaration) => declaration.name),
		["read", "web"],
	);
	assert.equal(request.declarations[0]?.description, "Read files v2");
	assert.equal(request.tools.get("read"), "modified");
	assert.equal(request.tools.get("web"), "added");
	assert.equal(request.tools.has("obsolete"), false);
	assert.deepEqual(request.deletedTools, [obsolete]);
	// The base system state is not mutated.
	assert.equal(base.sections?.obsolete, "old section");
	assert.equal(base.toolsAdded?.length, 2);
	assert.equal(base.toolsAdded?.[0]?.description, "Read files");

	// Array content joins text blocks with newlines, and an empty change list is a replay.
	const arrayBase = systemMessage([
		{ type: "text", text: "first" },
		{ type: "text", text: "second" },
	]);
	const empty = applySystemChanges(arrayBase, []);
	assert.equal(empty.state.content, "first\nsecond");
	assert.equal(empty.prompt.sections?.size, 0);
	assert.deepEqual(empty.prompt.deleted, []);
	assert.deepEqual(empty.declarations, []);
});

test("copyPromptOptions reads HOME and clones optional prompt options", () => {
	const originalHome = process.env.HOME;
	try {
		process.env.HOME = "/synthetic/home";
		const options: BuildSystemPromptOptions = {
			cwd: "/synthetic/work",
			customPrompt: "Custom prompt",
			sections: { alpha: "one", beta: "two" },
		};
		const copied = copyPromptOptions(options);
		assert.equal(copied.homeDir, "/synthetic/home");
		assert.equal(copied.customPrompt, "Custom prompt");
		assert.deepEqual(copied.sections, { alpha: "one", beta: "two" });
		assert.notEqual(copied.sections, options.sections);
		copied.sections!.alpha = "changed";
		options.sections!.beta = "also changed";
		assert.equal(options.sections?.alpha, "one");
		assert.equal(copied.sections?.beta, "two");

		const omitted = copyPromptOptions({ cwd: "/synthetic/work" });
		assert.equal(omitted.homeDir, "/synthetic/home");
		assert.equal(omitted.customPrompt, undefined);
		assert.equal(omitted.sections, undefined);

		delete process.env.HOME;
		const withoutHome = copyPromptOptions({ cwd: "/synthetic/work" });
		assert.equal(withoutHome.homeDir, undefined);
	} finally {
		setHome(originalHome);
	}
});

test("captureActiveTools preserves active order, deduplicates names, and copies provenance", () => {
	const readParameters = { type: "object", properties: { path: { type: "string" } } };
	const webParameters = { type: "object", properties: { query: { type: "string" } } };
	const read = toolInfo({
		name: "read",
		description: "Read files",
		parameters: readParameters,
		promptGuidelines: ["Use read for files", "Read carefully"],
		path: "<builtin:read>",
	});
	const web = toolInfo({
		name: "web",
		source: "local",
		path: "/synthetic/ext/web/index.ts",
		description: "Web search",
		parameters: webParameters,
	});
	const hidden = toolInfo({ name: "hidden", description: "Hidden tool" });

	const slices = captureActiveTools([read, web, hidden], ["read", "web", "read", "missing"], {
		toolSnippets: { read: "Read files", web: "Web search" },
	});
	assert.deepEqual(slices, [
		{
			name: "read",
			description: "Read files",
			parametersJson: JSON.stringify(readParameters),
			snippet: "Read files",
			guidelines: ["Use read for files", "Read carefully"],
			source: "builtin",
			sourcePath: "<builtin:read>",
		},
		{
			name: "web",
			description: "Web search",
			parametersJson: JSON.stringify(webParameters),
			snippet: "Web search",
			guidelines: [],
			source: "local",
			sourcePath: "/synthetic/ext/web/index.ts",
		},
	]);
	assert.equal(captureActiveTools([read], ["read"], {}).map((slice) => slice.snippet)[0], undefined);
	assert.deepEqual(captureActiveTools([read], [], {}), []);
});

test("replayedToolSlices uses declaration definitions, recorded snippets, and registration metadata", () => {
	const readDeclaration = toolDeclaration("read", "Read declaration", {
		type: "object",
		properties: { path: { type: "string" } },
	});
	const ghostDeclaration = toolDeclaration("ghost", "Ghost declaration", {});
	const extDeclaration = toolDeclaration("ext", "Ext declaration", { type: "object", properties: {} });
	const read = toolInfo({
		name: "read",
		description: "Read registration",
		path: "<builtin:read>",
		promptGuidelines: ["Use read"],
	});
	const ext = toolInfo({
		name: "ext",
		source: "local",
		path: "/synthetic/ext/index.ts",
		description: "Ext registration",
		promptGuidelines: ["Use ext"],
	});
	const state = {
		role: "system" as const,
		content: "",
		sections: { tools: "<tools>\n- read: Read snippet\n- ghost: Ghost snippet\n</tools>" },
		timestamp: 1,
	};
	const slices = replayedToolSlices(state, [readDeclaration, ghostDeclaration, extDeclaration], [read, ext]);

	assert.deepEqual(slices, [
		{
			name: "read",
			description: "Read declaration",
			parametersJson: JSON.stringify(readDeclaration.parameters),
			snippet: "Read snippet",
			guidelines: ["Use read"],
			source: "builtin",
			sourcePath: "<builtin:read>",
		},
		{
			name: "ghost",
			description: "Ghost declaration",
			parametersJson: "{}",
			snippet: "Ghost snippet",
			guidelines: [],
			source: "unattributed",
			sourcePath: undefined,
		},
		{
			name: "ext",
			description: "Ext declaration",
			parametersJson: JSON.stringify(extDeclaration.parameters),
			snippet: undefined,
			guidelines: ["Use ext"],
			source: "local",
			sourcePath: "/synthetic/ext/index.ts",
		},
	]);
	// Guidelines arrays are owned copies.
	const readSlice = slices[0];
	assert.ok(readSlice);
	assert.notEqual(readSlice.guidelines, read.promptGuidelines);
	assert.deepEqual([...readSlice.guidelines, "mutated"], ["Use read", "mutated"]);
	assert.deepEqual(read.promptGuidelines, ["Use read"]);

	const withoutSections = replayedToolSlices({}, [readDeclaration], [read]);
	assert.equal(withoutSections[0]?.snippet, undefined);
});

test("buildNativeSnapshot measures synthetic prompt sections, tools, hidden tools, and additions", () => {
	const read = toolInfo({
		name: "read",
		description: "Read files",
		path: "<builtin:read>",
		promptGuidelines: ["Use read"],
	});
	const hidden = toolInfo({ name: "hidden", description: "Hidden tool" });
	const input = {
		systemPrompt: [
			"Preamble text",
			"<tools>",
			"- read: Read files",
			"</tools>",
			"<rules>",
			"- Use read",
			"</rules>",
			"<cwd>",
			"/synthetic/work",
			"</cwd>",
			"<addendum>",
			"Added guidance",
			"</addendum>",
			"Extension note",
		].join("\n"),
		options: {
			cwd: "/synthetic/work",
			toolSnippets: { read: "Read files" },
			toolGuidelines: { read: ["Use read"] },
			hiddenTools: ["hidden"],
		} satisfies BuildSystemPromptOptions,
		allTools: [read, hidden],
		activeToolNames: ["read", "hidden"],
		promptSources: [{ source: "local", path: "/synthetic/ext/index.ts", names: ["web"] }],
	};
	const result = buildNativeSnapshot(input);

	assert.deepEqual(result.hiddenTools, ["hidden"]);
	const prompt = itemById(result, "base-prompt");
	assert.equal(prompt.kind, "base-prompt");
	assert.equal(prompt.label, "System Prompt");
	assert.ok(prompt.tokens > 0);
	assert.equal(prompt.change, undefined);
	assert.equal(prompt.text.includes("Preamble text"), true);
	assert.equal(childById(prompt, "base-prompt:preamble").text, "Preamble text");
	assert.equal(childById(prompt, "base-prompt:available-tools").text, "\n- read: Read files");
	assert.equal(childById(prompt, "base-prompt:guidelines").text, "\n- Use read");
	assert.equal(childById(prompt, "base-prompt:current-dir").text, "/synthetic/work");
	const addendum = childById(prompt, "base-prompt:appended");
	assert.equal(addendum.kind, "append-prompt");
	assert.equal(addendum.text, "Added guidance");
	const additions = childById(prompt, "base-prompt:additions");
	assert.equal(additions.kind, "prompt-addition");
	assert.equal(additions.text, "\nExtension note");

	const builtIn = itemById(result, "tool:builtin");
	assert.equal(builtIn.label, "Built-in Tools (1)");
	assert.equal(builtIn.children?.length, 1);
	const readItem = childById(builtIn, "tool:builtin:read");
	assert.equal(readItem.tokens > 0, true);
	assert.equal(readItem.text.includes("read: Read files\n"), true);
	assert.equal(JSON.stringify(result).includes("Hidden tool"), false);
	assert.deepEqual(
		result.groups.map((group) => group.source.id),
		["pi"],
	);
	assert.equal(
		result.totalTokens,
		result.groups.reduce((sum, group) => sum + group.totalTokens, 0),
	);

	const forced = buildNativeSnapshot({ ...input, forcedPrompt: "Forced prompt only" });
	const forcedPrompt = itemById(forced, "base-prompt");
	assert.equal(forcedPrompt.change, "forced");
	assert.equal(forcedPrompt.text, "Forced prompt only");
	assert.ok(forcedPrompt.tokens > 0);
	assert.ok(itemById(forced, "tool:builtin").tokens > 0);
});

test("buildUsageSnapshot replays recorded system state, applies request changes, and falls back without one", () => {
	const read = toolInfo({
		name: "read",
		description: "Read files",
		path: "<builtin:read>",
		promptGuidelines: ["Use read"],
	});
	const hidden = toolInfo({ name: "hidden", description: "Hidden tool" });
	const readDeclaration = toolDeclaration("read", "Read files");
	const hiddenDeclaration = toolDeclaration("hidden", "Hidden tool");
	const extraDeclaration = toolDeclaration("extra", "Extra tool", { type: "object", properties: {} });
	const recorded = systemMessage(
		"Base intro",
		{
			tools: "<tools>\n- read: Read files\n- hidden: Hidden tool\n</tools>",
			rules: "<rules>\n- Session rule\n</rules>",
		},
		[readDeclaration, hiddenDeclaration],
	);
	const systemChanges: SystemChange[] = [
		{ type: "section", name: "addendum", text: "<addendum>\nAdded in request\n</addendum>" },
		{ type: "tool", name: "read", declaration: toolDeclaration("read", "Read files updated") },
		{ type: "tool", name: "extra", declaration: extraDeclaration },
	];
	const options: BuildSystemPromptOptions = {
		cwd: "/synthetic/work",
		toolSnippets: { read: "Read files", hidden: "Hidden tool" },
		hiddenTools: ["hidden"],
	};
	const input = {
		systemPrompt: "Live prompt\n<tools>\n- read: Read files\n</tools>\n<cwd>\n/synthetic/work\n</cwd>",
		options,
		allTools: [read, hidden],
		activeToolNames: ["read", "hidden"],
		messages: [recorded, userMessage("hello")],
		systemChanges,
	};
	const result = buildUsageSnapshot(input);

	assert.deepEqual(result.hiddenTools, ["hidden"]);
	const prompt = itemById(result, "base-prompt");
	assert.equal(prompt.text.includes("Base intro"), true);
	assert.equal(prompt.text.includes("- Session rule"), true);
	const added = childById(prompt, "base-prompt:appended");
	assert.equal(added.text, "Added in request");
	assert.equal(added.change, undefined);
	assert.equal(
		allItems(result).some(
			(item) => item.id.includes("hidden") || item.children?.some((child) => child.id.includes("hidden")),
		),
		false,
	);
	const builtIn = itemById(result, "tool:builtin");
	assert.equal(builtIn.children?.length, 1);
	const readItem = childById(builtIn, "tool:builtin:read");
	assert.equal(readItem.text.includes("Read files updated"), true);
	const extra = itemById(result, "tool:unattributed:extra");
	assert.equal(extra.text.includes("Extra tool"), true);
	assert.equal(
		result.totalTokens,
		result.groups.reduce((sum, group) => sum + group.totalTokens, 0),
	);

	const forced = buildUsageSnapshot({ ...input, forcedPrompt: "Forced usage prompt" });
	const forcedPrompt = itemById(forced, "base-prompt");
	assert.equal(forcedPrompt.change, "forced");
	assert.equal(forcedPrompt.text, "Forced usage prompt");
	assert.equal(
		childById(itemById(forced, "tool:builtin"), "tool:builtin:read").text.includes("Read files updated"),
		true,
	);
	assert.ok(itemById(forced, "tool:unattributed:extra").tokens > 0);

	const fallback = buildUsageSnapshot({ ...input, messages: [userMessage("no system message")] });
	const expectedNative = buildNativeSnapshot({
		systemPrompt: input.systemPrompt,
		options,
		allTools: input.allTools,
		activeToolNames: input.activeToolNames,
	});
	assert.deepEqual(fallback, expectedNative);
	const emptyFallback = buildUsageSnapshot({ ...input, messages: [] });
	assert.deepEqual(emptyFallback, expectedNative);
});

// ============================================================================
// Injections
// ============================================================================

test("buildInjectionsSnapshot composes baseline, request changes, hidden tools, and guard findings", () => {
	const read = toolInfo({
		name: "read",
		description: "Read files",
		path: "<builtin:read>",
		promptGuidelines: ["Use read"],
	});
	const hidden = toolInfo({ name: "hidden_tool", description: "Hidden tool" });
	const web = toolInfo({
		name: "web",
		source: "local",
		path: "/fake/ext/web/index.ts",
		description: "Web tool",
		promptGuidelines: ["Use web"],
	});
	const readDeclaration = toolDeclaration("read", "Read files");
	const hiddenDeclaration = toolDeclaration("hidden_tool", "Hidden tool");
	const obsoleteDeclaration = toolDeclaration("obsolete", "Old tool");
	const entries: SessionEntry[] = [
		messageEntry(
			"e0",
			null,
			systemMessage(
				"Base intro",
				{
					tools: "<tools>\n- read: Read files\n- hidden_tool: Hidden tool\n</tools>",
					rules: "<rules>\n- Session rule\n</rules>",
					docs: "<docs>\nSession docs\n</docs>",
				},
				[readDeclaration, hiddenDeclaration, obsoleteDeclaration],
			),
		),
		messageEntry("e1", "e0", userMessage("First prompt")),
		messageEntry("e2", "e1", assistantMessage("Answer")),
	];
	const guardFindings: GuardFinding[] = [
		{
			type: "payload-change",
			change: "modified",
			part: "user",
			lines: [
				{ type: "removed", text: "old line" },
				{ type: "added", text: "new line" },
			],
		},
		{
			type: "payload-tool-change",
			change: "added",
			name: "sneaky",
			lines: [{ type: "added", text: "sneaky tool" }],
		},
	];
	const request = snapshot({
		leafId: "e2",
		hiddenTools: ["hidden_tool"],
		changes: {
			conversation: [
				{
					type: "modified",
					entryId: "e1",
					message: userMessage("First prompt edited"),
					attribution: { customType: "note" },
				},
				{ type: "deleted", entryId: "missing", attribution: { customType: "ghost" } },
				{
					type: "added",
					message: customMessage("ext", "Added custom"),
					attribution: { customType: "ext", provenance: { source: "local", reason: "synthetic" } },
				},
			],
			system: [
				{ type: "content", text: "Request intro" },
				{ type: "section", name: "rules", text: "<rules>\n- Request rule\n</rules>" },
				{ type: "section", name: "docs", text: null },
				{ type: "section", name: "addendum", text: "<addendum>\nAdded rule\n</addendum>" },
				{ type: "tool", name: "read", declaration: toolDeclaration("read", "Read files v2") },
				{
					type: "tool",
					name: "web",
					declaration: toolDeclaration("web", "Web tool new", {
						type: "object",
						properties: { url: { type: "string" } },
					}),
				},
				{ type: "tool", name: "obsolete", declaration: null },
			],
		},
		guard: {
			status: "complete",
			dispatch: { provider: "test-provider", api: "openai-completions", model: "test-model" },
			findings: guardFindings,
		},
	});
	const result = buildInjectionsSnapshot({
		snapshot: request,
		entries,
		filterMessages: (messages) => messages,
		options: { cwd: "/work" },
		allTools: [read, hidden, web],
		promptSources: [{ source: "local", path: "/fake/ext/web/index.ts", names: ["web"] }],
		systemPrompt: "Live prompt",
		activeToolNames: ["read", "web"],
	});

	assert.deepEqual(result.hiddenTools, ["hidden_tool"]);
	assert.equal(
		allItems(result).some(
			(item) => item.id.includes("hidden_tool") || item.children?.some((child) => child.id.includes("hidden_tool")),
		),
		false,
	);

	const prompt = itemById(result, "base-prompt");
	assert.equal(prompt.source.id, PI_SOURCE.id);
	assert.equal(prompt.label, "System Prompt");
	assert.equal(prompt.tokens > 0, true);
	assert.ok(prompt.diff !== undefined);
	const preamble = childById(prompt, "base-prompt:preamble");
	assert.equal(preamble.change, "modified");
	assert.equal(preamble.text, "Request intro");
	const guidelines = childById(prompt, "base-prompt:guidelines");
	assert.equal(guidelines.change, "modified");
	assert.equal(guidelines.text.includes("- Request rule"), true);
	const appended = childById(prompt, "base-prompt:appended");
	assert.equal(appended.change, "added");
	assert.equal(appended.text, "Added rule");
	const documentation = childById(prompt, "base-prompt:documentation");
	assert.equal(documentation.change, "deleted");
	assert.equal(documentation.tokens, 0);
	assert.equal(documentation.text, "Session docs");

	const builtIn = itemById(result, "tool:builtin");
	assert.equal(builtIn.label, "Built-in Tools (1)");
	const readItem = childById(builtIn, "tool:builtin:read");
	assert.equal(readItem.change, "modified");
	assert.equal(readItem.text.includes("Read files v2"), true);
	assert.equal(readItem.label, "read");
	assert.ok(readItem.diff !== undefined);

	const webGroup = result.groups.find((group) => group.source.label === "web");
	assert.ok(webGroup);
	const webItem = itemById(result, "tool:local:web");
	assert.equal(webItem.source.id, webGroup.source.id);
	assert.equal(webItem.change, "added");
	assert.equal(webItem.requestOnly, true);
	assert.ok(webItem.diff !== undefined);
	assert.equal(webItem.tokens > 0, true);

	const obsolete = itemById(result, "tool:unattributed:obsolete");
	assert.equal(obsolete.change, "deleted");
	assert.equal(obsolete.tokens, 0);
	assert.equal(obsolete.requestOnly, true);
	assert.ok((obsolete.diff?.removed ?? 0) > 0);

	const promptRow = itemById(result, "system-prompt:aggregate:extensions");
	assert.equal(promptRow.source.id, AGGREGATE_SOURCE.id);
	assert.equal(promptRow.label, "system prompt");
	assert.equal(promptRow.kind, "prompt-addition");
	assert.equal(promptRow.tokens, 0);
	assert.equal(promptRow.diffOnly, true);
	assert.ok(promptRow.diff !== undefined);

	const messages = itemById(result, "messages");
	assert.equal(messages.kind, "message");
	assert.equal(messages.source.id, AGGREGATE_SOURCE.id);
	assert.equal(messages.label, "messages (2)");
	assert.equal(messages.tokens > 0, true);
	assert.equal(messages.text.includes("First prompt edited"), true);
	assert.equal(messages.text.includes("Added custom"), true);
	assert.deepEqual(
		messages.sections?.map((section) => ({ label: section.label, change: section.change })),
		[
			{ label: "user", change: "modified" },
			{ label: "ghost", change: "deleted" },
			{ label: "ext", change: "added" },
		],
	);
	const modifiedMessage = messages.sections?.[0];
	assert.equal(modifiedMessage?.tokens, 5);
	assert.equal(modifiedMessage?.message?.userPrompt, 1);
	assert.equal(modifiedMessage?.message?.original?.text, "First prompt");
	assert.ok(modifiedMessage?.diff !== undefined);
	const deletedMessage = messages.sections?.[1];
	assert.equal(deletedMessage?.tokens, 0);
	assert.equal(deletedMessage?.message?.original, undefined);
	assert.equal(deletedMessage?.diff, undefined);
	const addedMessage = messages.sections?.[2];
	assert.equal(addedMessage?.message?.userPrompt, 1);
	assert.equal(addedMessage?.requestOnly, true);
	assert.ok(addedMessage?.diff !== undefined);

	const payload = itemById(result, "payload-changes");
	assert.equal(payload.kind, "payload-change");
	assert.equal(payload.source.id, AGGREGATE_SOURCE.id);
	assert.equal(payload.label, "payload changes (2)");
	assert.equal(payload.tokens, 5);
	assert.deepEqual(
		payload.sections?.map((section) => ({
			label: section.label,
			toolDeclaration: section.toolDeclaration,
			text: section.text,
		})),
		[
			{ label: "user message", toolDeclaration: undefined, text: "new line" },
			{ label: "sneaky", toolDeclaration: true, text: "sneaky tool" },
		],
	);
	assert.deepEqual(payload.sections?.[0]?.changedLines, guardFindings[0]?.lines);
	assert.ok(payload.sections?.[0]?.diff !== undefined);
	assert.equal(
		result.totalTokens,
		result.groups.reduce((sum, group) => sum + group.totalTokens, 0),
	);
});

test("buildInjectionsSnapshot marks generated context-file and skill changes", () => {
	const read = toolInfo({ name: "read", description: "Read files" });
	const readDeclaration = toolDeclaration("read", "Read files");
	const entries: SessionEntry[] = [
		messageEntry(
			"e0",
			null,
			systemMessage(
				"Base intro",
				{
					tools: "<tools>\n- read: Read files\n</tools>",
					project_context:
						'<project_context>\n<project_instructions path="/work/AGENTS.md">\nOld rules\n</project_instructions>\n</project_context>',
					skills:
						"<skills>\n<available_skills>\n<skill>\n<name>demo</name>\n<description>Demo skill</description>\n<location>/work/skills/demo/SKILL.md</location>\n</skill>\n</available_skills>\n</skills>",
				},
				[readDeclaration],
			),
		),
	];
	const result = buildInjectionsSnapshot({
		snapshot: snapshot({
			leafId: "e0",
			changes: {
				conversation: [],
				system: [
					{
						type: "section",
						name: "project_context",
						text: '<project_context>\n<project_instructions path="/work/AGENTS.md">\nNew rules here\n</project_instructions>\n</project_context>',
					},
					{
						type: "section",
						name: "skills",
						text: "<skills>\n<available_skills>\n<skill>\n<name>demo</name>\n<description>Changed skill</description>\n<location>/work/skills/demo/SKILL.md</location>\n</skill>\n</available_skills>\n</skills>",
					},
				],
			},
			guard: { status: "pending" },
		}),
		entries,
		filterMessages: (messages) => messages,
		options: { cwd: "/work" },
		allTools: [read],
		systemPrompt: "Live prompt",
		activeToolNames: ["read"],
	});

	const contextFiles = itemById(result, "context-files");
	assert.equal(contextFiles.kind, "context-file");
	assert.equal(contextFiles.source.id, PI_SOURCE.id);
	assert.equal(contextFiles.label, "Instruction Files (1)");
	assert.equal(contextFiles.change, "modified");
	assert.equal(contextFiles.text.includes("New rules here"), true);
	assert.equal(contextFiles.children?.length, 1);
	assert.ok(contextFiles.diff !== undefined);
	const skills = itemById(result, "skills");
	assert.equal(skills.kind, "skills");
	assert.equal(skills.source.id, PI_SOURCE.id);
	assert.equal(skills.label, "Skills (1)");
	assert.equal(skills.change, "modified");
	assert.equal(skills.text.includes("Changed skill"), true);
	assert.equal(skills.children?.length, 1);
	assert.ok(skills.diff !== undefined);
	assert.equal(
		allItems(result).some((item) => item.id === "payload-changes"),
		false,
	);
	assert.equal(
		allItems(result).some((item) => item.id === "messages"),
		false,
	);
});

test("buildInjectionsSnapshot marks edits a forced prompt replaced", () => {
	const read = toolInfo({ name: "read", description: "Read files" });
	const readDeclaration = toolDeclaration("read", "Read files");
	const entries: SessionEntry[] = [
		messageEntry(
			"e0",
			null,
			systemMessage(
				"Base intro",
				{
					tools: "<tools>\n- read: Read files\n</tools>",
					rules: "<rules>\n- Session rule\n</rules>",
				},
				[readDeclaration],
			),
		),
	];
	const result = buildInjectionsSnapshot({
		snapshot: snapshot({
			leafId: "e0",
			forcedPrompt: [
				"Forced preamble",
				"<tools>",
				"- read: Read files",
				"</tools>",
				"<rules>",
				"- Forced rule",
				"</rules>",
				"<docs>",
				"Forced docs",
				"</docs>",
			].join("\n"),
			changes: {
				conversation: [],
				system: [
					{ type: "content", text: "Request intro" },
					{ type: "section", name: "rules", text: "<rules>\n- Request rule\n</rules>" },
					{ type: "section", name: "docs", text: "<docs>\nRequest docs\n</docs>" },
					{ type: "section", name: "addendum", text: "<addendum>\nNew addendum\n</addendum>" },
				],
			},
		}),
		entries,
		filterMessages: (messages) => messages,
		options: { cwd: "/work" },
		allTools: [read],
		systemPrompt: "Live prompt",
		activeToolNames: ["read"],
	});

	const prompt = itemById(result, "base-prompt");
	assert.equal(prompt.change, "forced");
	assert.equal(prompt.text.includes("Forced preamble"), true);
	const preamble = childById(prompt, "base-prompt:preamble");
	assert.deepEqual(preamble.forcedEdit, { text: "Request intro", sent: true });
	const guidelines = childById(prompt, "base-prompt:guidelines");
	assert.deepEqual(guidelines.forcedEdit, { text: "\n- Request rule", sent: true });
	const documentation = childById(prompt, "base-prompt:documentation");
	assert.deepEqual(documentation.forcedEdit, { text: "Request docs", sent: true });
	const appended = childById(prompt, "base-prompt:appended");
	assert.deepEqual(appended.forcedEdit, { text: "New addendum", sent: false });
	assert.equal(appended.tokens, 0);
	assert.equal(childById(prompt, "base-prompt:available-tools").forcedEdit, undefined);
	const preambleSection = prompt.sections?.find((section) => section.label === "Preamble");
	assert.deepEqual(preambleSection?.forcedEdit, { text: "Request intro", sent: true });
	const addendumSection = prompt.sections?.find((section) => section.label === "Addendum");
	assert.deepEqual(addendumSection?.forcedEdit, { text: "New addendum", sent: false });
	assert.equal(addendumSection?.tokens, 0);
	const promptRow = itemById(result, "system-prompt:aggregate:extensions");
	assert.ok(promptRow.diff !== undefined);
});

test("buildInjectionsSnapshot falls back to live prompt without recorded system state and is fail-safe", () => {
	const read = toolInfo({ name: "read", description: "Read files" });
	const hidden = toolInfo({ name: "hidden", description: "Hidden tool" });
	const entries: SessionEntry[] = [messageEntry("e1", null, userMessage("hello"))];
	const fallback = buildInjectionsSnapshot({
		snapshot: snapshot({
			leafId: "e1",
			hiddenTools: ["hidden"],
			forcedPrompt: "Forced from snapshot",
			changes: {
				conversation: [],
				system: [{ type: "section", name: "addendum", text: "<addendum>\nignored\n</addendum>" }],
			},
			guard: { status: "pending" },
		}),
		entries,
		filterMessages: (messages) => messages,
		options: {
			cwd: "/work",
			toolSnippets: { read: "Read files" },
		},
		allTools: [read, hidden],
		systemPrompt: "Live prompt\n<tools>\n- read: Read files\n- hidden: Hidden tool\n</tools>\n<cwd>\n/work\n</cwd>",
		activeToolNames: ["read", "hidden"],
	});
	assert.deepEqual(fallback.hiddenTools, ["hidden"]);
	const prompt = itemById(fallback, "base-prompt");
	assert.equal(prompt.change, "forced");
	assert.equal(prompt.text, "Forced from snapshot");
	assert.equal(JSON.stringify(fallback).includes("Hidden tool"), false);
	assert.equal(
		allItems(fallback).some((item) => item.id === "payload-changes"),
		false,
	);
	assert.equal(
		allItems(fallback).some((item) => item.id === "messages"),
		false,
	);

	const empty = buildInjectionsSnapshot({
		snapshot: snapshot({
			leafId: null,
			changes: { conversation: [], system: [] },
			guard: { status: "incomplete", reason: "synthetic gap" },
		}),
		entries: [],
		filterMessages: (messages) => messages,
		options: { cwd: "/work" },
		allTools: [],
		systemPrompt: "",
		activeToolNames: [],
	});
	assert.deepEqual(empty.hiddenTools, []);
	assert.equal(empty.totalTokens, 0);
	assert.deepEqual(
		empty.groups.map((group) => group.source.id),
		[PI_SOURCE.id],
	);
	assert.equal(itemById(empty, "base-prompt").tokens, 0);
	assert.equal(
		allItems(empty).some((item) => item.id === "payload-changes"),
		false,
	);
});

test("buildFallbackInjectionsSnapshot returns the live native snapshot without request state", () => {
	const read = toolInfo({
		name: "read",
		description: "Read files",
		path: "<builtin:read>",
		promptGuidelines: ["Use read"],
	});
	const hidden = toolInfo({ name: "hidden", description: "Hidden tool" });
	const input = {
		systemPrompt: "Preamble\n<tools>\n- read: Read files\n</tools>\n<cwd>\n/work\n</cwd>",
		options: {
			cwd: "/work",
			toolSnippets: { read: "Read files" },
			hiddenTools: ["hidden"],
		} satisfies BuildSystemPromptOptions,
		allTools: [read, hidden],
		activeToolNames: ["read", "hidden"],
	};
	const fallback = buildFallbackInjectionsSnapshot(input);
	const native = buildNativeSnapshot(input);
	assert.deepEqual(fallback.hiddenTools, ["hidden"]);
	assert.equal(fallback.totalTokens, native.totalTokens);
	assert.deepEqual(
		allItems(fallback).map((item) => item.id),
		allItems(native).map((item) => item.id),
	);
	assert.equal(
		allItems(fallback).some((item) => item.diff !== undefined),
		false,
	);
	assert.equal(
		allItems(fallback).some((item) => item.requestOnly === true),
		false,
	);
	assert.equal(
		allItems(fallback).some((item) => item.change !== undefined),
		false,
	);
	assert.ok(itemById(fallback, "base-prompt").tokens > 0);
	assert.ok(itemById(fallback, "tool:builtin").tokens > 0);

	const empty = buildFallbackInjectionsSnapshot({
		systemPrompt: "",
		options: { cwd: "/work" },
		allTools: [],
		activeToolNames: [],
	});
	assert.deepEqual(empty.hiddenTools, []);
	assert.equal(empty.totalTokens, 0);
	assert.equal(itemById(empty, "base-prompt").tokens, 0);
});
