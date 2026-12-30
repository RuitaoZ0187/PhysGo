// Synthetic tests for the migrated context-view prompt measurement, attribution,
// and token diff modules. Pure in-memory strings only: no real home, network, or
// filesystem access.

import assert from "node:assert/strict";
import { test } from "node:test";

import {
	AGGREGATE_SOURCE,
	AVAILABLE_TOOLS_BLOCK,
	analyzeSystemPrompt,
	BASE_PROMPT_BLOCKS,
	charTokens,
	collectPromptSources,
	countWordChanges,
	DOCUMENTATION_BLOCK,
	diffWords,
	findPromptSections,
	findSectionToolBlocks,
	GUIDELINES_BLOCK,
	INSTRUCTION_FILES_LABEL,
	type InjectionItem,
	isPiPromptPart,
	measureTokenDiff,
	PI_SOURCE,
	type PromptChanges,
	type PromptSourceSlice,
	SYSTEM_PROMPT_LABEL,
	splitPromptAdditions,
	type ToolSlice,
	textTokens,
} from "../src/context-view/index.ts";

function itemById(items: readonly InjectionItem[], id: string): InjectionItem {
	const item = items.find((candidate) => candidate.id === id);
	assert.ok(item, `expected item ${id}`);
	return item;
}

test("findPromptSections locates XML sections and skips fenced, inline, and unmatched tags", () => {
	const prompt = [
		"Intro",
		"```xml",
		"<tools>",
		"- fake: not a real tool",
		"</tools>",
		"```",
		"~~~",
		"<rules>",
		"- fake tilde",
		"</rules>",
		"~~~",
		"<tools>",
		"- read: read file",
		"- web_search: search web",
		"(prose after bullets)",
		"</tools>",
		"<custom_section>",
		"custom body",
		"</custom_section>",
		"<unclosed>",
		"body",
		"<trailing>",
		"x",
		"</trailing>suffix",
		"<foo>inline",
		"</foo>",
		"<rules>",
		"- keep rules",
		"</rules>",
	].join("\n");

	const sections = findPromptSections(prompt);
	assert.deepEqual(
		sections.map((section) => section.name),
		["tools", "custom_section", "rules"],
	);

	const tools = sections[0];
	assert.equal(tools.start, prompt.indexOf("<tools>\n- read"));
	assert.equal(prompt.slice(tools.start, tools.start + "<tools>\n".length), "<tools>\n");
	assert.equal(prompt[tools.body.start], "\n");
	assert.equal(prompt[tools.body.end], "\n");
	assert.equal(prompt.slice(tools.body.end, tools.body.end + "\n</tools>".length), "\n</tools>");
	assert.equal(prompt.slice(tools.end - "</tools>".length, tools.end), "</tools>");
	assert.equal(
		prompt.slice(tools.body.start + 1, tools.body.end),
		"- read: read file\n- web_search: search web\n(prose after bullets)",
	);

	const custom = sections[1];
	assert.equal(prompt.slice(custom.body.start + 1, custom.body.end), "custom body");

	const rules = sections[2];
	assert.equal(rules.end, prompt.length);
	assert.equal(prompt.slice(rules.body.start + 1, rules.body.end), "- keep rules");
});

test("findSectionToolBlocks locates consecutive bullets with body coordinates and moved markers", () => {
	const prompt = [
		"Intro",
		"<tools>",
		"- read: read file",
		"- web_search: search web",
		"(prose after bullets)",
		"</tools>",
		"<rules>",
		"- Use read for files",
		"- Web rule",
		"</rules>",
	].join("\n");
	const sections = findPromptSections(prompt);
	const blocks = findSectionToolBlocks(prompt, sections);

	assert.equal(blocks.length, 2);
	assert.deepEqual(
		blocks.map((block) => ({ id: block.id, label: block.label })),
		[
			{ id: AVAILABLE_TOOLS_BLOCK.id, label: AVAILABLE_TOOLS_BLOCK.label },
			{ id: GUIDELINES_BLOCK.id, label: GUIDELINES_BLOCK.label },
		],
	);
	assert.equal(blocks[0].start, sections[0].body.start);
	assert.equal(blocks[0].end, sections[0].body.end);
	assert.ok(blocks[0].bullets);
	assert.equal(
		prompt.slice(blocks[0].bullets.start, blocks[0].bullets.end),
		"\n- read: read file\n- web_search: search web",
	);
	assert.equal(blocks[0].moved, undefined);
	assert.ok(blocks[1].bullets);
	assert.equal(prompt.slice(blocks[1].bullets.start, blocks[1].bullets.end), "\n- Use read for files\n- Web rule");
	assert.equal(blocks[1].moved, undefined);

	const movedPrompt = ["<rules>", "- r1", "</rules>", "<tools>", "- t1", "</tools>"].join("\n");
	const movedSections = findPromptSections(movedPrompt);
	const movedBlocks = findSectionToolBlocks(movedPrompt, movedSections);
	assert.deepEqual(
		movedBlocks.map((block) => block.id),
		[GUIDELINES_BLOCK.id, AVAILABLE_TOOLS_BLOCK.id],
	);
	assert.equal(movedBlocks[0].moved, undefined);
	assert.equal(movedBlocks[1].moved, true);

	const proseOnlyPrompt = ["<tools>", "plain prose", "</tools>"].join("\n");
	const proseBlocks = findSectionToolBlocks(proseOnlyPrompt, findPromptSections(proseOnlyPrompt));
	assert.equal(proseBlocks.length, 1);
	assert.equal(proseBlocks[0].bullets, undefined);
});

test("splitPromptAdditions attributes blocks by package, path, baseDir, and registered names", () => {
	const sources: PromptSourceSlice[] = [
		{
			source: "npm:pi-web",
			path: "/fake/node_modules/pi-web/index.js",
			baseDir: "/fake/node_modules/pi-web",
			names: ["web_search", "/ask"],
		},
		{ source: "local", path: "/fake/extensions/alpha/index.ts", names: ["alpha_tool"] },
		{ source: "cli", path: "/fake/extensions/beta/index.ts", names: ["beta_tool"] },
		{ source: "local", path: "/fake/extensions/tiny/index.ts", names: ["ab"] },
		{ source: "builtin", path: "/fake/builtin.js", names: ["read"] },
	];
	const prompt = [
		"Intro without any owner",
		"",
		"The npm:pi-web package adds web_search.",
		"",
		"Path /fake/extensions/alpha/index.ts provides alpha_tool but also mentions tools/alpha_tool.md.",
		"",
		"The package npm:pi-web mentions both web_search and /ask.",
		"",
		"Ambiguous npm:pi-web and /fake/extensions/beta/index.ts here.",
		"",
		"Child /fake/node_modules/pi-web/dist/notes.md names /ask only.",
		"",
		"Package pi-web-providers and pi-web.js must not match.",
		"",
		"Tiny source /fake/extensions/tiny/index.ts mentions ab and xab.",
	].join("\n");

	const runs = splitPromptAdditions(prompt, 0, { sources });
	assert.equal(runs.length, 8);

	assert.equal(runs[0].text, "Intro without any owner");
	assert.equal(runs[0].source, AGGREGATE_SOURCE);
	assert.equal(runs[0].tool, undefined);
	assert.equal(runs[0].attribution, undefined);

	assert.equal(runs[1].text, "\n\nThe npm:pi-web package adds web_search.");
	assert.equal(runs[1].source.id, "tool-source:npm:pi-web");
	assert.equal(runs[1].source.label, "npm:pi-web");
	assert.equal(runs[1].source.native, false);
	assert.equal(runs[1].tool, "web_search");
	assert.equal(runs[1].attribution, "guess");

	assert.equal(runs[2].source.id, "tool-source:local:/fake/extensions/alpha/index.ts");
	assert.equal(runs[2].source.label, "alpha");
	assert.equal(runs[2].tool, "alpha_tool");
	assert.equal(runs[2].attribution, "guess");

	assert.equal(runs[3].source.id, "tool-source:npm:pi-web");
	assert.equal(runs[3].tool, undefined);
	assert.equal(runs[3].attribution, "guess");

	assert.equal(runs[4].source, AGGREGATE_SOURCE);
	assert.equal(runs[4].attribution, undefined);

	assert.equal(runs[5].source.id, "tool-source:npm:pi-web");
	assert.equal(runs[5].tool, "/ask");
	assert.equal(runs[5].attribution, "guess");

	assert.equal(runs[6].source, AGGREGATE_SOURCE);
	assert.equal(runs[6].tool, undefined);
	assert.equal(runs[6].attribution, undefined);

	assert.equal(runs[7].source.id, "tool-source:local:/fake/extensions/tiny/index.ts");
	assert.equal(runs[7].tool, undefined);
	assert.equal(runs[7].attribution, "guess");
});

test("splitPromptAdditions merges blocks within a region, honors exclusions, and separates regions", () => {
	const sources: PromptSourceSlice[] = [
		{
			source: "npm:pi-web",
			path: "/fake/node_modules/pi-web/index.js",
			names: ["web_search"],
		},
		{ source: "local", path: "/fake/extensions/alpha/index.ts", names: ["alpha_tool"] },
	];
	const prompt = [
		"npm:pi-web uses web_search",
		"",
		"npm:pi-web again web_search",
		"",
		"/fake/extensions/alpha/index.ts alpha_tool",
		"",
		"unknown tail",
	].join("\n");
	const runs = splitPromptAdditions(prompt, 0, { sources });
	assert.equal(runs.length, 3);
	assert.equal(runs[0].text, "npm:pi-web uses web_search\n\nnpm:pi-web again web_search");
	assert.equal(runs[0].tool, "web_search");
	assert.equal(runs[0].attribution, "guess");
	assert.equal(runs[1].source.label, "alpha");
	assert.equal(runs[1].tool, "alpha_tool");
	assert.equal(runs[1].attribution, "guess");
	assert.equal(runs[2].source, AGGREGATE_SOURCE);
	assert.equal(runs[2].attribution, undefined);

	const excludedPrompt = [
		"npm:pi-web uses web_search",
		"",
		"EXCLUDED SECTION TEXT",
		"",
		"npm:pi-web again web_search",
	].join("\n");
	const start = excludedPrompt.indexOf("EXCLUDED SECTION TEXT");
	const excluded = splitPromptAdditions(excludedPrompt, 0, {
		sources,
		excluded: [{ start, end: start + "EXCLUDED SECTION TEXT".length }],
	});
	assert.equal(excluded.length, 2);
	assert.equal(excluded[0].text, "npm:pi-web uses web_search\n\n");
	assert.equal(excluded[1].text, "\n\nnpm:pi-web again web_search");
	assert.ok(excluded.every((run) => !run.text.includes("EXCLUDED")));
	assert.ok(excluded.every((run) => run.attribution === "guess"));
});

test("collectPromptSources dedupes names and keeps only non-builtin extension provenance", () => {
	const sourceInfo = (source: string, path: string, origin: "package" | "top-level", baseDir?: string) => ({
		source,
		path,
		scope: "user" as const,
		origin,
		...(baseDir === undefined ? {} : { baseDir }),
	});
	const npmPackage = sourceInfo(
		"npm:pi-web",
		"/fake/node_modules/pi-web/index.js",
		"package",
		"/fake/node_modules/pi-web",
	);
	const alpha = sourceInfo("local", "/fake/extensions/alpha/index.ts", "top-level");
	const tools = [
		{ name: "web_search", sourceInfo: npmPackage },
		{ name: "read", sourceInfo: sourceInfo("builtin", "<builtin:read>", "top-level") },
		{ name: "alpha_tool", sourceInfo: alpha },
		{ name: "alpha_extra", sourceInfo: alpha },
		{ name: "alpha_tool", sourceInfo: alpha },
		{ name: "sdk_tool", sourceInfo: sourceInfo("sdk", "/fake/sdk.ts", "top-level") },
	] as unknown as Parameters<typeof collectPromptSources>[0];
	const commands = [
		{ name: "ask", sourceInfo: npmPackage },
		{ name: "/web", sourceInfo: npmPackage },
		{ name: "/dup", sourceInfo: npmPackage },
		{ name: "/dup", sourceInfo: npmPackage },
		{ name: "/localcmd", sourceInfo: alpha },
		{ name: "/builtin", sourceInfo: sourceInfo("builtin", "<builtin:cmd>", "top-level") },
	] as unknown as Parameters<typeof collectPromptSources>[1];

	assert.deepEqual(collectPromptSources(tools, commands), [
		{
			source: "npm:pi-web",
			path: "/fake/node_modules/pi-web/index.js",
			baseDir: "/fake/node_modules/pi-web",
			names: ["web_search", "/ask", "/web", "/dup"],
		},
		{
			source: "local",
			path: "/fake/extensions/alpha/index.ts",
			baseDir: undefined,
			names: ["alpha_tool", "alpha_extra", "/localcmd"],
		},
	]);
});

test("analyzeSystemPrompt measures base prompt, tool lines, records, aggregates, and additions", () => {
	const prompt = [
		"You are pi.",
		"",
		"<tools>",
		"- read: Read a file",
		"- web_search: Search the web",
		"</tools>",
		"",
		"<rules>",
		"- Use read for files",
		"- Web rule",
		"</rules>",
		"",
		"<docs>",
		"See docs.",
		"</docs>",
		"",
		"<cwd>",
		"/work",
		"</cwd>",
		"",
		"<project_context>",
		'<project_instructions path="/fake/author/project/AGENTS.md">',
		"# Guide",
		"Follow rules.",
		"</project_instructions>",
		"</project_context>",
		"",
		"<skills>",
		"<available_skills>",
		"<skill>",
		"<name>alpha</name>",
		"<description>Alpha &amp; beta</description>",
		"<location>/fake/author/skills/alpha/SKILL.md</location>",
		"</skill>",
		"<skill>",
		"<name>longer-name</name>",
		"<description>Longer description here</description>",
		"<location>/fake/author/skills/longer/SKILL.md</location>",
		"</skill>",
		"</available_skills>",
		"</skills>",
		"",
		"npm:pi-web adds: call web_search freely.",
		"",
		"Unknown extension prose.",
	].join("\n");
	const tools: ToolSlice[] = [
		{
			name: "read",
			description: "Read a file",
			parametersJson: '{"type":"object"}',
			snippet: "Read a file",
			guidelines: ["Use read for files"],
			source: "builtin",
		},
		{
			name: "web_search",
			description: "Search the web",
			parametersJson: '{"type":"object","properties":{}}',
			snippet: "Search the web",
			guidelines: ["Web rule"],
			source: "npm:pi-web",
		},
		{
			name: "old_tool",
			description: "Old",
			parametersJson: "{}",
			guidelines: ["Old rule"],
			source: "npm:pi-web",
			change: "deleted",
		},
	];
	const additions = {
		sources: [
			{
				source: "npm:pi-web",
				path: "/fake/node_modules/pi-web/index.js",
				names: ["web_search", "/ask"],
			},
		],
	};

	const items = analyzeSystemPrompt(prompt, { homeDir: "/fake/author" }, tools, additions);
	assert.deepEqual(
		items.map((item) => item.id),
		[
			"base-prompt",
			"tool:npm:pi-web:web_search",
			"tool:npm:pi-web:old_tool",
			"tool:builtin",
			"context-files",
			"skills",
		],
	);

	const system = itemById(items, "base-prompt");
	const expectedSystemText = [
		"You are pi.",
		"\n- read: Read a file\n- web_search: Search the web",
		"\n- Use read for files\n- Web rule",
		"See docs.",
		"/work",
		"\n\nnpm:pi-web adds: call web_search freely.\n\nUnknown extension prose.",
	].join("");
	assert.equal(system.kind, "base-prompt");
	assert.equal(system.source, PI_SOURCE);
	assert.equal(system.label, SYSTEM_PROMPT_LABEL);
	assert.equal(system.text, expectedSystemText);
	assert.equal(system.chars, expectedSystemText.length);
	assert.equal(system.chars, 174);
	assert.equal(system.tokens, 44);
	assert.ok(system.sections);
	assert.deepEqual(
		system.sections.map((section) => ({ label: section.label, tokens: section.tokens })),
		[
			{ label: "Preamble", tokens: 3 },
			{ label: "Tools", tokens: 12 },
			{ label: "Rules", tokens: 8 },
			{ label: "Docs", tokens: 3 },
			{ label: "Current Dir", tokens: 1 },
			{ label: "Extension Additions", tokens: 17 },
		],
	);
	assert.equal(
		system.sections.reduce((sum, section) => sum + section.tokens, 0),
		system.tokens,
	);
	assert.ok(system.children);
	assert.deepEqual(
		system.children.map((child) => child.id),
		[
			"base-prompt:preamble",
			"base-prompt:available-tools",
			"base-prompt:guidelines",
			"base-prompt:documentation",
			"base-prompt:current-dir",
			"base-prompt:additions",
		],
	);
	assert.equal(system.children[0].text, "You are pi.");
	assert.equal(system.children[0].tokens, 3);
	assert.equal(system.children[2].kind, "base-prompt");
	assert.equal(system.children[5].kind, "prompt-addition");
	assert.equal(system.children[5].text, "\n\nnpm:pi-web adds: call web_search freely.\n\nUnknown extension prose.");
	const additionRefs = system.sections[5].injectedReferences;
	assert.ok(additionRefs);
	assert.equal(additionRefs.length, 2);
	assert.equal(
		system.sections[5].text.slice(additionRefs[0].start, additionRefs[0].end),
		"\n\nnpm:pi-web adds: call web_search freely.",
	);
	assert.deepEqual(additionRefs[0].source, {
		id: "tool-source:npm:pi-web",
		label: "npm:pi-web",
		native: false,
	});
	assert.equal(additionRefs[0].tool, "web_search");
	assert.equal(additionRefs[0].attribution, "guess");
	assert.equal(
		system.sections[5].text.slice(additionRefs[1].start, additionRefs[1].end),
		"\n\nUnknown extension prose.",
	);
	assert.equal(additionRefs[1].source, AGGREGATE_SOURCE);
	assert.equal(additionRefs[1].attribution, undefined);

	const toolsSectionRefs = system.sections[1].injectedReferences;
	assert.ok(toolsSectionRefs);
	assert.equal(toolsSectionRefs.length, 1);
	assert.equal(
		system.sections[1].text.slice(toolsSectionRefs[0].start, toolsSectionRefs[0].end),
		"\n- web_search: Search the web",
	);
	assert.equal(toolsSectionRefs[0].tool, "web_search");
	const rulesSectionRefs = system.sections[2].injectedReferences;
	assert.ok(rulesSectionRefs);
	assert.equal(system.sections[2].text.slice(rulesSectionRefs[0].start, rulesSectionRefs[0].end), "\n- Web rule");

	const webTool = itemById(items, "tool:npm:pi-web:web_search");
	const expectedWebDefinition = 'web_search: Search the web\n{"type":"object","properties":{}}';
	assert.equal(webTool.kind, "tool");
	assert.equal(webTool.label, "web_search");
	assert.equal(webTool.source.id, "tool-source:npm:pi-web");
	assert.equal(webTool.source.label, "npm:pi-web");
	assert.equal(webTool.text, expectedWebDefinition);
	assert.equal(webTool.chars, 60);
	assert.equal(webTool.tokens, 15);
	assert.deepEqual(
		webTool.sections?.map((section) => ({
			label: section.label,
			text: section.text,
			tokens: section.tokens,
			countedInSystemPrompt: section.countedInSystemPrompt,
		})),
		[
			{
				label: "System Prompt › Tools",
				text: "\n- web_search: Search the web",
				tokens: 0,
				countedInSystemPrompt: true,
			},
			{ label: "System Prompt › Rules", text: "\n- Web rule", tokens: 0, countedInSystemPrompt: true },
			{
				label: "Definition",
				text: expectedWebDefinition,
				tokens: 15,
				countedInSystemPrompt: undefined,
			},
		],
	);
	assert.deepEqual(webTool.sections?.[2].jsonSpan, {
		start: "web_search: Search the web\n".length,
		end: expectedWebDefinition.length,
	});
	assert.equal(
		webTool.sections
			?.filter((section) => !section.countedInSystemPrompt)
			.reduce((sum, section) => sum + section.tokens, 0),
		webTool.tokens,
	);

	const oldTool = itemById(items, "tool:npm:pi-web:old_tool");
	assert.equal(oldTool.label, "old_tool");
	assert.equal(oldTool.change, "deleted");
	assert.equal(oldTool.chars, 0);
	assert.equal(oldTool.tokens, 0);
	assert.equal(oldTool.text, "");
	assert.deepEqual(
		oldTool.sections?.map((section) => ({ label: section.label, tokens: section.tokens, change: section.change })),
		[{ label: "Definition", tokens: 0, change: "deleted" }],
	);
	assert.equal(oldTool.sections?.[0].text, "old_tool: Old\n{}");

	const builtin = itemById(items, "tool:builtin");
	assert.equal(builtin.kind, "tool");
	assert.equal(builtin.source, PI_SOURCE);
	assert.equal(builtin.label, `${"Built-in Tools"} (1)`);
	assert.equal(builtin.chars, 35);
	assert.equal(builtin.tokens, 9);
	assert.ok(builtin.children);
	assert.equal(builtin.children.length, 1);
	const read = builtin.children[0];
	assert.equal(read.id, "tool:builtin:read");
	assert.equal(read.label, "read");
	assert.equal(read.text, 'read: Read a file\n{"type":"object"}');
	assert.equal(read.chars, 35);
	assert.equal(read.tokens, 9);
	assert.deepEqual(
		read.sections?.map((section) => section.tokens),
		[0, 0, 9],
	);
	assert.equal(
		builtin.children.reduce((sum, child) => sum + child.tokens, 0),
		builtin.tokens,
	);
	assert.deepEqual(
		builtin.sections?.map((section) => ({ label: section.label, tokens: section.tokens })),
		[{ label: "read", tokens: 9 }],
	);

	const files = itemById(items, "context-files");
	assert.equal(files.kind, "context-file");
	assert.equal(files.label, `${INSTRUCTION_FILES_LABEL} (1)`);
	assert.equal(files.text, "# Guide\nFollow rules.");
	assert.equal(files.chars, 21);
	assert.equal(files.tokens, 6);
	assert.ok(files.children);
	assert.equal(files.children.length, 1);
	assert.equal(files.children[0].id, "context-file:/fake/author/project/AGENTS.md");
	assert.equal(files.children[0].label, "~/project/AGENTS.md");
	assert.equal(files.children[0].text, "# Guide\nFollow rules.");
	assert.equal(files.children[0].tokens, 6);
	assert.equal(
		files.children.reduce((sum, child) => sum + child.tokens, 0),
		files.tokens,
	);
	assert.equal(files.sections?.[0].label, "~/project/AGENTS.md");
	assert.equal(files.sections?.[0].text, "# Guide\nFollow rules.");
	assert.equal(files.sections?.[0].tokens, 6);

	const skills = itemById(items, "skills");
	assert.equal(skills.kind, "skills");
	assert.equal(skills.label, "Skills (2)");
	assert.equal(skills.chars, 124);
	assert.equal(skills.tokens, 32);
	assert.ok(skills.children);
	assert.deepEqual(
		skills.children.map((child) => ({
			id: child.id,
			label: child.label,
			text: child.text,
			chars: child.chars,
			tokens: child.tokens,
		})),
		[
			{
				id: "skill:longer-name",
				label: "longer-name",
				text: "longer-name\nLonger description here\n/fake/author/skills/longer/SKILL.md",
				chars: 71,
				tokens: 18,
			},
			{
				id: "skill:alpha",
				label: "alpha",
				text: "alpha\nAlpha & beta\n/fake/author/skills/alpha/SKILL.md",
				chars: 53,
				tokens: 14,
			},
		],
	);
	assert.equal(
		skills.children.reduce((sum, child) => sum + child.tokens, 0),
		skills.tokens,
	);
	assert.equal(
		skills.children.reduce((sum, child) => sum + child.chars, 0),
		skills.chars,
	);
	assert.deepEqual(
		skills.sections?.map((section) => ({ label: section.label, text: section.text, tokens: section.tokens })),
		[
			{
				label: "longer-name",
				text: "longer-name\nLonger description here\n/fake/author/skills/longer/SKILL.md",
				tokens: 18,
			},
			{
				label: "alpha",
				text: "\nalpha\nAlpha & beta\n/fake/author/skills/alpha/SKILL.md",
				tokens: 14,
			},
		],
	);
});

test("analyzeSystemPrompt abbreviates context paths only with an explicit homeDir", () => {
	const prompt = [
		"<cwd>",
		"/work",
		"</cwd>",
		"",
		"<project_context>",
		'<project_instructions path="/fake/author/project/AGENTS.md">',
		"rules",
		"</project_instructions>",
		"</project_context>",
	].join("\n");

	const withoutHome = analyzeSystemPrompt(prompt, {});
	const withoutFiles = itemById(withoutHome, "context-files");
	assert.equal(withoutFiles.children?.[0].id, "context-file:/fake/author/project/AGENTS.md");
	assert.equal(withoutFiles.children?.[0].label, "/fake/author/project/AGENTS.md");

	const withHome = analyzeSystemPrompt(prompt, { homeDir: "/fake/author" });
	const withFiles = itemById(withHome, "context-files");
	assert.equal(withFiles.children?.[0].id, "context-file:/fake/author/project/AGENTS.md");
	assert.equal(withFiles.children?.[0].label, "~/project/AGENTS.md");
	assert.equal(withFiles.sections?.[0].label, "~/project/AGENTS.md");
});

test("analyzeSystemPrompt drops pi blocks for customPrompt and zeroes dropped parts", () => {
	const prompt = ["<custom>", "Custom body.", "</custom>", "<cwd>", "/work", "</cwd>"].join("\n");
	const tools: ToolSlice[] = [
		{
			name: "web_search",
			description: "Search the web",
			parametersJson: '{"type":"object"}',
			snippet: "Search the web",
			guidelines: ["Web rule"],
			source: "npm:pi-web",
		},
	];

	const items = analyzeSystemPrompt(prompt, { customPrompt: "You are custom." }, tools);
	const system = itemById(items, "base-prompt");
	assert.equal(system.text, "Custom body./work");
	assert.equal(system.chars, 17);
	assert.equal(system.tokens, 5);
	assert.ok(system.children);
	assert.deepEqual(
		system.children.map((child) => ({
			id: child.id,
			dropped: child.dropped,
			chars: child.chars,
			tokens: child.tokens,
		})),
		[
			{
				id: AVAILABLE_TOOLS_BLOCK.id,
				dropped: true,
				chars: 0,
				tokens: 0,
			},
			{
				id: GUIDELINES_BLOCK.id,
				dropped: true,
				chars: 0,
				tokens: 0,
			},
			{
				id: DOCUMENTATION_BLOCK.id,
				dropped: true,
				chars: 0,
				tokens: 0,
			},
			{
				id: "base-prompt:section:custom",
				dropped: undefined,
				chars: 12,
				tokens: 3,
			},
			{
				id: "base-prompt:current-dir",
				dropped: undefined,
				chars: 5,
				tokens: 2,
			},
		],
	);
	assert.equal(system.children[0].text, "\n- web_search: Search the web");
	assert.equal(system.children[1].text, "\n- Web rule");
	assert.equal(system.children[2].text, "");
	assert.equal(system.children[0].injectedReferences?.[0].source.label, "npm:pi-web");
	assert.equal(system.children[0].injectedReferences?.[0].tool, "web_search");
	assert.deepEqual(
		system.sections?.map((section) => ({
			label: section.label,
			dropped: section.dropped,
			tokens: section.tokens,
		})),
		[
			{ label: AVAILABLE_TOOLS_BLOCK.label, dropped: true, tokens: 0 },
			{ label: GUIDELINES_BLOCK.label, dropped: true, tokens: 0 },
			{ label: DOCUMENTATION_BLOCK.label, dropped: true, tokens: 0 },
			{ label: "custom", dropped: undefined, tokens: 3 },
			{ label: "Current Dir", dropped: undefined, tokens: 2 },
		],
	);
	assert.ok(!system.text.includes("- web_search"));
	assert.ok(!system.text.includes("- Web rule"));
	assert.equal(
		system.sections?.reduce((sum, section) => sum + section.tokens, 0),
		system.tokens,
	);
	assert.ok(BASE_PROMPT_BLOCKS.every((block) => isPiPromptPart(block.id)));
	assert.equal(isPiPromptPart("base-prompt:additions"), false);
	assert.equal(isPiPromptPart("base-prompt:section:custom"), false);

	const webTool = itemById(items, "tool:npm:pi-web:web_search");
	assert.deepEqual(
		webTool.sections?.map((section) => ({
			label: section.label,
			tokens: section.tokens,
			dropped: section.dropped,
		})),
		[
			{ label: "System Prompt › Tools", tokens: 0, dropped: true },
			{ label: "System Prompt › Rules", tokens: 0, dropped: true },
			{ label: "Definition", tokens: 11, dropped: undefined },
		],
	);
	assert.equal(
		webTool.sections?.filter((section) => !section.dropped).reduce((sum, section) => sum + section.tokens, 0),
		webTool.tokens,
	);
});

test("analyzeSystemPrompt records section changes, deleted parts, and forced tool changes", () => {
	const prompt = [
		"Preamble",
		"<tools>",
		"- read: Read a file",
		"</tools>",
		"<rules>",
		"- Use read for files",
		"</rules>",
		"<docs>",
		"Docs.",
		"</docs>",
		"<cwd>",
		"/work",
		"</cwd>",
	].join("\n");
	const tools: ToolSlice[] = [
		{
			name: "read",
			description: "Read a file",
			parametersJson: '{"type":"object"}',
			snippet: "Read a file",
			guidelines: ["Use read for files"],
			source: "builtin",
			change: "forced",
		},
		{
			name: "old_builtin",
			description: "Old builtin",
			parametersJson: "{}",
			guidelines: [],
			source: "builtin",
			change: "deleted",
		},
	];
	const changes: PromptChanges = {
		sections: new Map([
			["preamble", "modified"],
			["docs", "modified"],
		]),
		deleted: [{ name: "addendum", text: "<addendum>\nOld addendum\n</addendum>" }],
	};

	const items = analyzeSystemPrompt(prompt, {}, tools, {}, changes);
	const system = itemById(items, "base-prompt");
	assert.equal(system.text, "Preamble\n- read: Read a file\n- Use read for filesDocs./work");
	assert.equal(system.text.includes("Old addendum"), false);
	assert.ok(system.children);
	const preamble = system.children[0];
	assert.equal(preamble.id, "base-prompt:preamble");
	assert.equal(preamble.change, "modified");
	const docs = system.children.find((child) => child.id === "base-prompt:documentation");
	assert.equal(docs?.change, "modified");
	assert.equal(docs?.text, "Docs.");
	const deleted = system.children.at(-1);
	assert.equal(deleted?.id, "base-prompt:appended");
	assert.equal(deleted?.kind, "append-prompt");
	assert.equal(deleted?.label, "Addendum");
	assert.equal(deleted?.text, "Old addendum");
	assert.equal(deleted?.change, "deleted");
	assert.equal(deleted?.chars, 0);
	assert.equal(deleted?.tokens, 0);
	assert.equal(deleted?.dropped, undefined);
	assert.equal(
		system.sections?.reduce((sum, section) => sum + section.tokens, 0),
		system.tokens,
	);
	assert.equal(system.sections?.at(-1)?.change, "deleted");
	assert.equal(system.sections?.at(-1)?.tokens, 0);

	const builtin = itemById(items, "tool:builtin");
	assert.equal(builtin.label, "Built-in Tools (1)");
	assert.deepEqual(
		builtin.children?.map((child) => ({ id: child.id, change: child.change, tokens: child.tokens })),
		[
			{ id: "tool:builtin:read", change: "forced", tokens: 9 },
			{ id: "tool:builtin:old_builtin", change: "deleted", tokens: 0 },
		],
	);
	assert.equal(
		builtin.children?.reduce((sum, child) => sum + child.tokens, 0),
		builtin.tokens,
	);
	assert.equal(builtin.tokens, 9);
	const deletedBuiltin = builtin.children?.[1];
	assert.equal(deletedBuiltin?.chars, 0);
	assert.equal(deletedBuiltin?.text, "");
	assert.equal(deletedBuiltin?.sections?.[0].change, "deleted");
	assert.equal(deletedBuiltin?.sections?.[0].tokens, 0);
	const read = builtin.children?.[0];
	assert.equal(read?.sections?.at(-1)?.change, "forced");
	assert.equal(read?.sections?.at(-1)?.tokens, 9);
});

test("analyzeSystemPrompt treats a prompt with no XML sections as a forced single-part prompt", () => {
	const forcedText = "Forced system prompt only.";
	const tools: ToolSlice[] = [
		{
			name: "web_search",
			description: "Search the web",
			parametersJson: "{}",
			guidelines: ["Web rule"],
			source: "npm:pi-web",
		},
	];
	const items = analyzeSystemPrompt(forcedText, {}, tools);
	assert.deepEqual(
		items.map((item) => item.id),
		["base-prompt", "tool:npm:pi-web:web_search"],
	);
	const system = itemById(items, "base-prompt");
	assert.equal(system.kind, "base-prompt");
	assert.equal(system.source, PI_SOURCE);
	assert.equal(system.label, SYSTEM_PROMPT_LABEL);
	assert.equal(system.text, forcedText);
	assert.equal(system.chars, forcedText.length);
	assert.equal(system.tokens, charTokens(forcedText.length));
	assert.equal(system.sections, undefined);
	assert.equal(system.children, undefined);
	const tool = itemById(items, "tool:npm:pi-web:web_search");
	assert.equal(tool.text, "web_search: Search the web\n{}");
	assert.equal(tool.tokens, charTokens(tool.text.length));
	assert.equal(tool.sections?.[0].label, "Definition");
});

test("charTokens and textTokens use ceil(chars / 4)", () => {
	assert.equal(charTokens(0), 0);
	assert.equal(charTokens(1), 1);
	assert.equal(charTokens(4), 1);
	assert.equal(charTokens(5), 2);
	assert.equal(charTokens(8), 2);
	assert.equal(charTokens(9), 3);
	assert.equal(textTokens(""), 0);
	assert.equal(textTokens("abcd"), 1);
	assert.equal(textTokens("abcde"), 2);
	assert.equal(textTokens("\u{1F600}"), 1);
});

test("measureTokenDiff reconciles word changes with token estimates and bounds", () => {
	assert.deepEqual(measureTokenDiff(undefined, { text: "hello world", tokens: 3 }), { added: 3, removed: 0 });
	assert.equal(measureTokenDiff(undefined, { text: "abc", tokens: 0 }), undefined);
	assert.equal(measureTokenDiff({ text: "same", tokens: 4 }, { text: "same", tokens: 9 }), undefined);
	assert.deepEqual(measureTokenDiff({ text: "hello world", tokens: 3 }, { text: "hello brave world", tokens: 4 }), {
		added: 1,
		removed: 0,
	});
	assert.deepEqual(measureTokenDiff({ text: "alpha beta", tokens: 3 }, { text: "alpha gamma", tokens: 3 }), {
		added: 2,
		removed: 2,
	});
	assert.deepEqual(measureTokenDiff({ text: "abc", tokens: 2 }, { text: "", tokens: 0 }), { added: 0, removed: 2 });
	assert.equal(measureTokenDiff({ text: "abc", tokens: 0 }, { text: "abd", tokens: 0 }), undefined);
});

test("countWordChanges counts added and removed characters using word alignment", () => {
	assert.deepEqual(countWordChanges("same", "same"), { addedChars: 0, removedChars: 0 });
	assert.deepEqual(countWordChanges("a b", "a c"), { addedChars: 1, removedChars: 1 });
	assert.deepEqual(countWordChanges("a b", "a x b"), { addedChars: 2, removedChars: 0 });
	assert.deepEqual(countWordChanges("abc def", "abc xyz"), { addedChars: 3, removedChars: 3 });
});

test("diffWords returns contiguous unchanged, removed, and added word runs", () => {
	assert.deepEqual(diffWords("", ""), []);
	assert.deepEqual(diffWords("same", "same"), [{ type: "unchanged", text: "same" }]);
	assert.deepEqual(diffWords("a b", "a c"), [
		{ type: "unchanged", text: "a " },
		{ type: "removed", text: "b" },
		{ type: "added", text: "c" },
	]);
	assert.deepEqual(diffWords("a b", "a x b"), [
		{ type: "unchanged", text: "a " },
		{ type: "added", text: "x " },
		{ type: "unchanged", text: "b" },
	]);
	assert.deepEqual(diffWords("hello world", "hello brave world"), [
		{ type: "unchanged", text: "hello " },
		{ type: "added", text: "brave " },
		{ type: "unchanged", text: "world" },
	]);
});

test("structured runtime headings need corroborated tool declarations and cannot displace XML", () => {
	const tool = {
		name: "read",
		description: "Read a note",
		parametersJson: "{}",
		guidelines: ["Keep the notes in scope."],
		source: "builtin",
	};
	const fake = "Identity.\n\nAvailable tools:\n- imaginary: Not a declared tool.";
	const plain = `${fake}\n\nAvailable tools:\n- read: Read a note\n\nTool rules:\n- Keep the notes in scope.`;
	const xml = "<tools>\n- read: Native XML definition\n</tools>\n\n<cwd>\n/workspace\n</cwd>";
	const sections = (prompt: string, replayed?: PromptChanges["replayed"]) =>
		itemById(analyzeSystemPrompt(prompt, {}, [tool], {}, { ...(replayed ? { replayed } : {}) }), "base-prompt")
			.sections ?? [];

	const chosen = sections(`${plain}\n\n<cwd>\n/workspace\n</cwd>\n\nAfter the prompt sections.`);
	assert.match(chosen.find((part) => part.label === "Preamble")?.text ?? "", /imaginary: Not a declared tool/u);
	assert.match(chosen.find((part) => part.label === "Tools")?.text ?? "", /read: Read a note/u);
	assert.match(chosen.find((part) => part.label === "Rules")?.text ?? "", /Keep the notes in scope/u);
	assert.equal(chosen.find((part) => part.label === "Extension Additions")?.text.trim(), "After the prompt sections.");
	assert.equal(
		sections(`${fake}\n\n<cwd>\n/workspace\n</cwd>`).some((part) => part.label === "Tools"),
		false,
	);
	const preferred = sections(`${plain}\n\n${xml}`);
	assert.equal(preferred.filter((part) => part.label === "Tools").length, 1);
	assert.match(preferred.find((part) => part.label === "Tools")?.text ?? "", /Native XML definition/u);
	assert.doesNotMatch(preferred.find((part) => part.label === "Tools")?.text ?? "", /Read a note/u);
	assert.equal(
		sections(plain).some((part) => part.label === "Tools"),
		false,
	);
	assert.equal(
		sections(`${plain}\n\nIdentity only`, { content: plain, sections: { preamble: "Identity only" } }).some(
			(part) => part.label === "Tools",
		),
		false,
	);
});
