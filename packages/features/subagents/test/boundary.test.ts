// @ts-nocheck
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, "../src");

test("subagents core source stays host-neutral and path-independent", () => {
	const files = readdirSync(srcDir).filter((name) => name.endsWith(".ts"));
	const required = [
		"acceptance.ts",
		"catalog.ts",
		"config.ts",
		"context.ts",
		"discuss.ts",
		"dispatch.ts",
		"feature.ts",
		"gate.ts",
		"index.ts",
		"models.ts",
		"roles.ts",
		"settings.ts",
		"tree-state.ts",
	];
	for (const name of required) assert.ok(files.includes(name), `missing source module ${name}`);
	for (const name of files) {
		const text = readFileSync(path.join(srcDir, name), "utf8");
		assert.doesNotMatch(text, /from\s+["']@earendil-works\//, `${name}: must not import Pi packages`);
		assert.doesNotMatch(text, /from\s+["'](?:\.\.\/)+plugins\//, `${name}: must not import legacy plugins`);
		assert.doesNotMatch(text, /pi-clean\/dist\/bundle/, `${name}: must not spawn legacy pi-clean bundle`);
		assert.doesNotMatch(text, /\/home\/[^/]+\/|pi-physgo\//, `${name}: must not hardcode workspace paths`);
		assert.doesNotMatch(
			text,
			/\.\.\/\.\.\/(?:shared|permission|web-research|compaction|sidebar|context-view|physgo-ui)\//,
			`${name}: must not cross-import legacy layout`,
		);
		assert.doesNotMatch(text, /\bimport\s*\(/, `${name}: no dynamic imports`);
		assert.doesNotMatch(text, /\brequire\s*\(/, `${name}: no require calls`);
		for (const match of text.matchAll(/from\s+["']([^"']+)["']/g)) {
			const spec = match[1];
			assert.ok(
				spec.startsWith("node:") ||
					spec.startsWith("./") ||
					spec === "typebox" ||
					spec === "typebox/value" ||
					spec === "@physgo/contracts",
				`${name}: import specifier must be node builtin, local, typebox, or contracts: ${spec}`,
			);
		}
	}
});

test("subagents package index exposes the migrated public surface", async () => {
	const mod = await import(pathToFileURL(path.join(srcDir, "index.ts")).href);
	for (const name of [
		"validateConfigObject",
		"loadConfig",
		"saveConfig",
		"rolePrompt",
		"roleTools",
		"validateAcceptance",
		"parseReturnEnvelope",
		"buildContextPayload",
		"estimateDispatchPayloadTokens",
		"parseDiscussCommand",
		"buildCodexGateDescriptor",
		"requestCodexApproval",
		"consumeCodexApproval",
		"SubagentCatalog",
		"openSubagentCatalog",
		"TreeState",
		"openTreeState",
		"resolveSubagentsPath",
		"ensureSecureDir",
		"assertNoSymlinkPath",
		"SUBAGENT_TOOL_NAMES",
		"buildSubagentTools",
		"applySettingChange",
		"createSubagentsFeature",
		"SUBAGENTS_FEATURE_ID",
	]) {
		assert.ok(name in mod, `missing public export ${name}`);
	}
});
