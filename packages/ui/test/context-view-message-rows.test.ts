// Synthetic tests for the migrated context-view message, preview, version, and
// system-prompt row helpers. Pure in-memory fixtures only: no real home,
// network, or filesystem access.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
	AGGREGATE_SOURCE,
	AGGREGATE_SOURCE_ID,
	buildSystemPromptRows,
	charTokens,
	extensionSource,
	type InjectedReference,
	type InjectionItem,
	type InjectionSource,
	isSupportedPiVersion,
	MIN_PI_VERSION,
	messagePreview,
	PI_SOURCE,
	partEditors,
	type RequestMessage,
	SYSTEM_PROMPT_ITEM_ID,
	type SystemMessage,
	systemMessageText,
	type TokenDiff,
} from "../src/context-view/index.ts";

function asSystemMessage(value: unknown): SystemMessage {
	return value as SystemMessage;
}

function asMessage(value: unknown): RequestMessage {
	return value as RequestMessage;
}

function makeItem(input: {
	id: string;
	kind: InjectionItem["kind"];
	source: InjectionSource;
	label: string;
	text?: string;
	chars?: number;
	tokens?: number;
	diff?: TokenDiff;
	requestOnly?: boolean;
	savedChange?: boolean;
	dropped?: boolean;
	change?: InjectionItem["change"];
	children?: readonly InjectionItem[];
	injectedReferences?: readonly InjectedReference[];
	jsonSpan?: InjectionItem["jsonSpan"];
	textDiff?: InjectionItem["textDiff"];
}): InjectionItem {
	const text = input.text ?? input.label;
	return {
		id: input.id,
		kind: input.kind,
		source: input.source,
		label: input.label,
		text,
		chars: input.chars ?? text.length,
		tokens: input.tokens ?? 0,
		...(input.diff === undefined ? {} : { diff: input.diff }),
		...(input.requestOnly === undefined ? {} : { requestOnly: input.requestOnly }),
		...(input.savedChange === undefined ? {} : { savedChange: input.savedChange }),
		...(input.dropped === undefined ? {} : { dropped: input.dropped }),
		...(input.change === undefined ? {} : { change: input.change }),
		...(input.children === undefined ? {} : { children: input.children }),
		...(input.injectedReferences === undefined ? {} : { injectedReferences: input.injectedReferences }),
		...(input.jsonSpan === undefined ? {} : { jsonSpan: input.jsonSpan }),
		...(input.textDiff === undefined ? {} : { textDiff: input.textDiff }),
	};
}

function spanOf(
	text: string,
	needle: string,
	source: InjectionSource,
	extra: { tool?: string; attribution?: "guess" } = {},
): InjectedReference {
	const start = text.indexOf(needle);
	assert.notEqual(start, -1, `needle not found: ${needle}`);
	return { start, end: start + needle.length, source, ...extra };
}

test("systemMessageText joins content and non-deleted sections in order", () => {
	const fromString = asSystemMessage({
		role: "system",
		content: "Base prompt",
		sections: {
			alpha: "Section A",
			removed: null,
			empty: "",
			omega: "Section D",
		},
		timestamp: 1,
	});
	assert.equal(systemMessageText(fromString), "Base prompt\n\nSection A\n\nSection D");

	const fromBlocks = asSystemMessage({
		role: "system",
		content: [
			{ type: "text", text: "First block", textSignature: "opaque-sig" },
			{ type: "text", text: "Second block" },
		],
		sections: { custom: "Custom section" },
		timestamp: 2,
	});
	assert.equal(systemMessageText(fromBlocks), "First block\nSecond block\n\nCustom section");

	const withoutSections = asSystemMessage({ role: "system", content: "Only content", timestamp: 3 });
	assert.equal(systemMessageText(withoutSections), "Only content");

	const onlyDeleted = asSystemMessage({
		role: "system",
		content: "Content",
		sections: { gone: null, blank: "" },
		timestamp: 4,
	});
	assert.equal(systemMessageText(onlyDeleted), "Content");
});

test("messagePreview covers system, summaries, bash, assistant signatures, and JSON spans", () => {
	const system = asMessage({
		role: "system",
		content: "Base",
		sections: { one: "One", removed: null },
		timestamp: 1,
	});
	assert.deepEqual(messagePreview(system), { text: "Base\n\nOne" });

	const branch = asMessage({
		role: "branchSummary",
		summary: "Branch summary text",
		fromId: null,
		timestamp: 1,
	});
	assert.deepEqual(messagePreview(branch), { text: "Branch summary text" });

	const compaction = asMessage({
		role: "compactionSummary",
		summary: "Compaction summary text",
		tokensBefore: 100,
		timestamp: 1,
	});
	assert.deepEqual(messagePreview(compaction), { text: "Compaction summary text" });

	const bash = asMessage({
		role: "bashExecution",
		command: "echo hi",
		output: "hi",
		exitCode: 0,
		cancelled: false,
		truncated: false,
		timestamp: 1,
	});
	assert.deepEqual(messagePreview(bash), { text: "Ran `echo hi`\n```\nhi\n```" });

	const assistant = asMessage({
		role: "assistant",
		content: [
			{ type: "text", text: "Hello", textSignature: "text-sig" },
			{ type: "thinking", thinking: "Thought", thinkingSignature: "think-sig" },
			{
				type: "toolCall",
				id: "call_1",
				name: "read",
				arguments: { path: "file.ts" },
				thoughtSignature: "call-sig",
			},
		],
		api: "anthropic-messages",
		provider: "test",
		model: "test-model",
		usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		stopReason: "stop",
		timestamp: 1,
	});
	const assistantPreview = messagePreview(assistant);
	assert.deepEqual(assistantPreview.jsonSpan, { start: 0, end: assistantPreview.text.length });
	assert.equal(assistantPreview.text.includes("sig"), false);
	assert.deepEqual(JSON.parse(assistantPreview.text), [
		{ type: "text", text: "Hello" },
		{ type: "thinking", thinking: "Thought" },
		{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "file.ts" } },
	]);

	const plainString = asMessage({ role: "user", content: "Plain text", timestamp: 1 });
	assert.deepEqual(messagePreview(plainString), { text: "Plain text" });
	assert.equal("jsonSpan" in messagePreview(plainString), false);
});

test("messagePreview masks image payload sizes and respects redacted input", () => {
	const payload = "A".repeat(2048);
	const userWithImage = asMessage({
		role: "user",
		content: [
			{ type: "text", text: "Look at this" },
			{ type: "image", data: payload, mimeType: "image/png" },
		],
		timestamp: 1,
	});
	const preview = messagePreview(userWithImage);
	assert.deepEqual(preview.jsonSpan, { start: 0, end: preview.text.length });
	const parsed = JSON.parse(preview.text) as Array<Record<string, unknown>>;
	assert.deepEqual(parsed, [
		{ type: "text", text: "Look at this" },
		{ type: "image", data: "<2.0KB omitted>", mimeType: "image/png" },
	]);
	assert.equal(preview.text.includes(payload), false);

	const redactedMarker = "<2.0KB omitted>";
	const alreadyRedacted = asMessage({
		role: "user",
		content: [
			{ type: "text", text: "Look at this" },
			{ type: "image", data: redactedMarker, mimeType: "image/png" },
		],
		timestamp: 1,
	});
	const redactedPreview = messagePreview(alreadyRedacted, true);
	assert.deepEqual(redactedPreview.jsonSpan, { start: 0, end: redactedPreview.text.length });
	assert.deepEqual(JSON.parse(redactedPreview.text), [
		{ type: "text", text: "Look at this" },
		{ type: "image", data: redactedMarker, mimeType: "image/png" },
	]);

	const arrayWithoutImage = asMessage({
		role: "user",
		content: [{ type: "text", text: "Only text" }],
		timestamp: 1,
	});
	const arrayPreview = messagePreview(arrayWithoutImage);
	assert.deepEqual(arrayPreview.jsonSpan, { start: 0, end: arrayPreview.text.length });
	assert.deepEqual(JSON.parse(arrayPreview.text), [{ type: "text", text: "Only text" }]);
});

test("pi version support compares numeric cores and assumes invalid versions supported", () => {
	assert.equal(MIN_PI_VERSION, "1.3.0");
	assert.equal(isSupportedPiVersion("1.3.0"), true);
	assert.equal(isSupportedPiVersion("1.3.1"), true);
	assert.equal(isSupportedPiVersion("1.4.0"), true);
	assert.equal(isSupportedPiVersion("2.0.0"), true);
	assert.equal(isSupportedPiVersion("v1.3.0"), true);
	assert.equal(isSupportedPiVersion("  1.3.0  "), true);
	assert.equal(isSupportedPiVersion("1.3.0-beta.1"), true);
	assert.equal(isSupportedPiVersion("1.2.9"), false);
	assert.equal(isSupportedPiVersion("1.2.9-rc.1"), false);
	assert.equal(isSupportedPiVersion("1.2.99"), false);
	assert.equal(isSupportedPiVersion("1.2"), true);
	assert.equal(isSupportedPiVersion("not-a-version"), true);
	assert.equal(isSupportedPiVersion(""), true);
});

test("buildSystemPromptRows splits prompt diffs by owner and adds unattributed changes", () => {
	const webSource = extensionSource({ source: "npm:pi-web-providers" });
	const betaSource = extensionSource({ source: "npm:beta-tools" });

	const toolsText = [
		"Available tools:",
		"- read: Read files",
		"- web_search: Search the web",
		"- beta_tool: Beta tool",
	].join("\n");
	const webToolLine = "\n- web_search: Search the web";
	const betaToolLine = "\n- beta_tool: Beta tool";
	const webToolRef = spanOf(toolsText, webToolLine, webSource, { tool: "web_search" });
	const betaToolRef = spanOf(toolsText, betaToolLine, betaSource, { tool: "beta_tool", attribution: "guess" });
	const aggregateToolRef = spanOf(toolsText, "\n- read: Read files", AGGREGATE_SOURCE);

	const guidelinesText = "- Use web_search for docs\n- Keep answers short";
	const webRuleLine = "- Use web_search for docs";
	const webRuleRef = spanOf(guidelinesText, webRuleLine, webSource, { tool: "web_search" });

	const additionsText = "Web docs: use pi-web-providers for search\nUnowned experiment note";
	const webAdditionLine = "Web docs: use pi-web-providers for search";
	const webAdditionRef = spanOf(additionsText, webAdditionLine, webSource, {
		tool: "web_search",
		attribution: "guess",
	});
	const aggregateAdditionRef = spanOf(additionsText, "\nUnowned experiment note", AGGREGATE_SOURCE);

	const webToolTokens = charTokens(webToolLine.length);
	const betaToolTokens = charTokens(webToolLine.length + betaToolLine.length) - webToolTokens;
	const webRuleTokens = charTokens(webRuleLine.length);
	const webAdditionTokens = charTokens(webAdditionLine.length);

	const docsText = "Docs unchanged";
	const requestToolsPart = makeItem({
		id: "base-prompt:available-tools",
		kind: "base-prompt",
		source: PI_SOURCE,
		label: "Tools",
		text: toolsText,
		diff: { added: webToolTokens + betaToolTokens + 6, removed: 3 },
		requestOnly: true,
		savedChange: true,
		injectedReferences: [webToolRef, betaToolRef],
	});
	const requestGuidelinesPart = makeItem({
		id: "base-prompt:guidelines",
		kind: "base-prompt",
		source: PI_SOURCE,
		label: "Rules",
		text: guidelinesText,
		diff: { added: webRuleTokens, removed: 0 },
		injectedReferences: [webRuleRef],
	});
	const requestAdditionsPart = makeItem({
		id: "base-prompt:additions",
		kind: "prompt-addition",
		source: PI_SOURCE,
		label: "Extension Additions",
		text: additionsText,
		diff: { added: webAdditionTokens + 4, removed: 0 },
		requestOnly: true,
		savedChange: true,
		injectedReferences: [webAdditionRef, aggregateAdditionRef],
	});
	const unchangedDocsPart = makeItem({
		id: "base-prompt:documentation",
		kind: "base-prompt",
		source: PI_SOURCE,
		label: "Docs",
		text: docsText,
	});
	const promptDiff = {
		added:
			(requestToolsPart.diff?.added ?? 0) +
			(requestGuidelinesPart.diff?.added ?? 0) +
			(requestAdditionsPart.diff?.added ?? 0),
		removed:
			(requestToolsPart.diff?.removed ?? 0) +
			(requestGuidelinesPart.diff?.removed ?? 0) +
			(requestAdditionsPart.diff?.removed ?? 0),
	};
	const promptItem = makeItem({
		id: SYSTEM_PROMPT_ITEM_ID,
		kind: "base-prompt",
		source: PI_SOURCE,
		label: "System Prompt",
		text: [toolsText, guidelinesText, additionsText, docsText].join("\n"),
		diff: promptDiff,
		children: [requestToolsPart, requestGuidelinesPart, requestAdditionsPart, unchangedDocsPart],
	});

	const contextText = "Project instructions text";
	const contextFile = makeItem({
		id: "context-file:README.md",
		kind: "context-file",
		source: PI_SOURCE,
		label: "README.md",
		text: contextText,
		diff: { added: 8, removed: 2 },
	});

	const keptSkill = makeItem({
		id: "skill:kept",
		kind: "skills",
		source: PI_SOURCE,
		label: "kept",
		text: "kept skill text",
		diff: { added: 10, removed: 0 },
	});
	const skillsItem = makeItem({
		id: "skills",
		kind: "skills",
		source: PI_SOURCE,
		label: "Skills (1)",
		text: "kept skill text",
		diff: { added: 10, removed: 4 },
		children: [keptSkill],
	});

	const addedTool = makeItem({
		id: `tool:${webSource.id}:web_search`,
		kind: "tool",
		source: webSource,
		label: "web_search",
		text: "tool declaration",
		diff: { added: 10, removed: 0 },
	});
	const modifiedTool = makeItem({
		id: `tool:${betaSource.id}:beta_tool`,
		kind: "tool",
		source: betaSource,
		label: "beta_tool",
		text: "tool declaration",
		change: "modified",
		diff: { added: 2, removed: 1 },
	});
	const removedTool = makeItem({
		id: "tool:builtin:grep",
		kind: "tool",
		source: PI_SOURCE,
		label: "grep",
		text: "tool declaration",
		change: "deleted",
		diff: { added: 0, removed: 12 },
	});

	const sessionToolsPart = makeItem({
		id: "base-prompt:available-tools",
		kind: "base-prompt",
		source: PI_SOURCE,
		label: "Tools",
		text: toolsText,
		injectedReferences: [webToolRef, aggregateToolRef],
	});
	const sessionGuidelinesPart = makeItem({
		id: "base-prompt:guidelines",
		kind: "base-prompt",
		source: PI_SOURCE,
		label: "Rules",
		text: guidelinesText,
		injectedReferences: [webRuleRef],
	});
	const sessionAdditionsPart = makeItem({
		id: "base-prompt:additions",
		kind: "prompt-addition",
		source: PI_SOURCE,
		label: "Extension Additions",
		text: additionsText,
		injectedReferences: [webAdditionRef, aggregateAdditionRef],
	});
	const sessionDocsPart = makeItem({
		id: "base-prompt:documentation",
		kind: "base-prompt",
		source: PI_SOURCE,
		label: "Docs",
		text: docsText,
	});
	const sessionPrompt = makeItem({
		id: SYSTEM_PROMPT_ITEM_ID,
		kind: "base-prompt",
		source: PI_SOURCE,
		label: "System Prompt",
		text: promptItem.text,
		children: [sessionToolsPart, sessionGuidelinesPart, sessionAdditionsPart, sessionDocsPart],
	});
	const sessionContext = makeItem({
		id: contextFile.id,
		kind: "context-file",
		source: PI_SOURCE,
		label: "README.md",
		text: contextText,
	});
	const sessionKeptSkill = makeItem({
		id: keptSkill.id,
		kind: "skills",
		source: PI_SOURCE,
		label: "kept",
		text: keptSkill.text,
	});
	const goneSkill = makeItem({
		id: "skill:gone",
		kind: "skills",
		source: PI_SOURCE,
		label: "gone",
		text: "gone skill text",
	});
	const sessionSkills = makeItem({
		id: "skills",
		kind: "skills",
		source: PI_SOURCE,
		label: "Skills (2)",
		text: `${keptSkill.text}\n${goneSkill.text}`,
		children: [sessionKeptSkill, goneSkill],
	});

	const items = [promptItem, contextFile, skillsItem, addedTool, modifiedTool, removedTool];
	const session = [sessionPrompt, sessionContext, sessionSkills];
	const rows = buildSystemPromptRows(items, session);

	assert.deepEqual(
		rows.map((row) => row.id),
		[`system-prompt:${webSource.id}`, `system-prompt:${betaSource.id}`, `system-prompt:${AGGREGATE_SOURCE_ID}`],
	);
	for (const row of rows) {
		assert.equal(row.kind, "prompt-addition");
		assert.equal(row.label, "system prompt");
		assert.equal(row.chars, 0);
		assert.equal(row.tokens, 0);
		assert.equal(row.diffOnly, true);
	}

	const [webRow, betaRow, unattributedRow] = rows;
	assert.equal(webRow.savedChange, true);
	assert.equal(webRow.requestOnly, undefined);
	assert.deepEqual(
		webRow.sections?.map((section) => ({
			label: section.label,
			text: section.text,
			diff: section.diff,
			attribution: section.attribution,
		})),
		[
			{
				label: "Tools",
				text: webToolLine,
				diff: { added: webToolTokens, removed: 0 },
				attribution: undefined,
			},
			{
				label: "Rules",
				text: webRuleLine,
				diff: { added: webRuleTokens, removed: 0 },
				attribution: undefined,
			},
			{
				label: "Extension Additions",
				text: webAdditionLine,
				diff: { added: webAdditionTokens, removed: 0 },
				attribution: "guess",
			},
		],
	);
	assert.deepEqual(webRow.diff, {
		added: webToolTokens + webRuleTokens + webAdditionTokens,
		removed: 0,
	});
	assert.equal(webRow.text, webToolLine + webRuleLine + webAdditionLine);

	assert.equal(betaRow.savedChange, undefined);
	assert.equal(betaRow.requestOnly, true);
	assert.equal(betaRow.sections?.length, 1);
	assert.deepEqual(
		{
			label: betaRow.sections?.[0]?.label,
			text: betaRow.sections?.[0]?.text,
			diff: betaRow.sections?.[0]?.diff,
			attribution: betaRow.sections?.[0]?.attribution,
		},
		{
			label: "Tools",
			text: betaToolLine,
			diff: { added: betaToolTokens, removed: 0 },
			attribution: "guess",
		},
	);
	assert.deepEqual(betaRow.diff, { added: betaToolTokens, removed: 0 });

	assert.equal(unattributedRow.requestOnly, true);
	assert.equal(unattributedRow.savedChange, true);
	assert.deepEqual(
		unattributedRow.sections?.map((section) => ({
			label: section.label,
			text: section.text,
			diff: section.diff,
		})),
		[
			{ label: "Tools", text: toolsText, diff: { added: 6, removed: 3 } },
			{ label: "Extension Additions", text: additionsText, diff: { added: 4, removed: 0 } },
			{ label: "README.md", text: contextText, diff: { added: 8, removed: 2 } },
			{ label: "kept", text: "kept skill text", diff: { added: 10, removed: 0 } },
			{ label: "gone", text: "gone skill text", diff: { added: 0, removed: 4 } },
		],
	);
	assert.deepEqual(
		unattributedRow.sections?.map((section) => section.requestOnly === true),
		[true, true, false, false, true],
	);
	assert.deepEqual(unattributedRow.sections?.[4]?.textDiff, {
		base: "gone skill text",
		request: "",
	});
	assert.deepEqual(unattributedRow.diff, { added: 28, removed: 9 });

	const totalRowDiff = rows.reduce(
		(total, row) => ({
			added: total.added + (row.diff?.added ?? 0),
			removed: total.removed + (row.diff?.removed ?? 0),
		}),
		{ added: 0, removed: 0 },
	);
	assert.deepEqual(totalRowDiff, {
		added: promptDiff.added + (contextFile.diff?.added ?? 0) + (skillsItem.diff?.added ?? 0),
		removed: promptDiff.removed + (contextFile.diff?.removed ?? 0) + (skillsItem.diff?.removed ?? 0),
	});
});

test("buildSystemPromptRows builds no row without a diff and handles an undivided forced prompt", () => {
	const unchangedPart = makeItem({
		id: "base-prompt:available-tools",
		kind: "base-prompt",
		source: PI_SOURCE,
		label: "Tools",
		text: "Same tools",
	});
	const unchangedPrompt = makeItem({
		id: SYSTEM_PROMPT_ITEM_ID,
		kind: "base-prompt",
		source: PI_SOURCE,
		label: "System Prompt",
		text: "Same prompt",
		children: [unchangedPart],
	});
	assert.deepEqual(buildSystemPromptRows([unchangedPrompt], [unchangedPrompt]), []);
	assert.deepEqual(buildSystemPromptRows([], []), []);

	const forcedPrompt = makeItem({
		id: SYSTEM_PROMPT_ITEM_ID,
		kind: "base-prompt",
		source: PI_SOURCE,
		label: "System Prompt",
		text: "Forced prompt text",
		change: "forced",
		diff: { added: 5, removed: 2 },
	});
	const forcedRows = buildSystemPromptRows([forcedPrompt], []);
	assert.equal(forcedRows.length, 1);
	const [forcedRow] = forcedRows;
	assert.equal(forcedRow.id, `system-prompt:${AGGREGATE_SOURCE_ID}`);
	assert.equal(forcedRow.requestOnly, true);
	assert.equal(forcedRow.savedChange, undefined);
	assert.deepEqual(forcedRow.diff, { added: 5, removed: 2 });
	assert.equal(forcedRow.sections?.length, 1);
	assert.deepEqual(
		{
			label: forcedRow.sections?.[0]?.label,
			text: forcedRow.sections?.[0]?.text,
			diff: forcedRow.sections?.[0]?.diff,
			requestOnly: forcedRow.sections?.[0]?.requestOnly,
		},
		{
			label: "System Prompt",
			text: "Forced prompt text",
			diff: { added: 5, removed: 2 },
			requestOnly: true,
		},
	);
});

test("partEditors names extension owners, guesses, unknown residual, and request-only edits", () => {
	const webSource = extensionSource({ source: "npm:pi-web-providers" });
	const betaSource = extensionSource({ source: "npm:beta-tools" });
	const webLine = "\n- web_search: Search the web";
	const betaLine = "\n- beta_tool: Beta tool";
	const text = `Available tools:\n- read: Read files${webLine}${betaLine}`;
	const webRef = spanOf(text, webLine, webSource, { tool: "web_search" });
	const betaRef = spanOf(text, betaLine, betaSource, { tool: "beta_tool", attribution: "guess" });
	const webTokens = charTokens(webLine.length);
	const betaTokens = charTokens(webLine.length + betaLine.length) - webTokens;

	const editablePart = makeItem({
		id: "base-prompt:available-tools",
		kind: "base-prompt",
		source: PI_SOURCE,
		label: "Tools",
		text,
		diff: { added: webTokens + betaTokens + 6, removed: 3 },
		injectedReferences: [betaRef, webRef],
	});
	assert.deepEqual(partEditors(editablePart), [
		{ type: "extension", source: webSource },
		{ type: "extension", source: betaSource, attribution: "guess" },
		{ type: "unknown" },
	]);

	const requestOnlyPart = makeItem({
		...editablePart,
		requestOnly: true,
	});
	assert.deepEqual(partEditors(requestOnlyPart), [{ type: "unknown" }]);

	const exactPart = makeItem({
		id: "base-prompt:guidelines",
		kind: "base-prompt",
		source: PI_SOURCE,
		label: "Rules",
		text: "- Use web_search for docs",
		diff: { added: charTokens("- Use web_search for docs".length), removed: 0 },
		injectedReferences: [spanOf("- Use web_search for docs", "- Use web_search for docs", webSource)],
	});
	assert.deepEqual(partEditors(exactPart), [{ type: "extension", source: webSource }]);

	const guessedWithResidual = makeItem({
		id: "base-prompt:additions",
		kind: "prompt-addition",
		source: PI_SOURCE,
		label: "Extension Additions",
		text: "web-search note",
		diff: { added: charTokens("web-search note".length) + 2, removed: 0 },
		injectedReferences: [{ start: 0, end: "web-search note".length, source: webSource, attribution: "guess" }],
	});
	assert.deepEqual(partEditors(guessedWithResidual), [
		{ type: "extension", source: webSource, attribution: "guess" },
		{ type: "unknown" },
	]);

	const removalOnly = makeItem({
		id: "base-prompt:documentation",
		kind: "base-prompt",
		source: PI_SOURCE,
		label: "Docs",
		text: "Old docs",
		diff: { added: 0, removed: 4 },
	});
	assert.deepEqual(partEditors(removalOnly), [{ type: "unknown" }]);

	const noDiff = makeItem({
		id: "base-prompt:documentation",
		kind: "base-prompt",
		source: PI_SOURCE,
		label: "Docs",
		text: "Same docs",
	});
	assert.equal(partEditors(noDiff), undefined);
});
