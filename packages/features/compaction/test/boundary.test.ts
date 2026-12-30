// @ts-nocheck
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, "../src");

test("compaction source stays host-neutral and path-independent", () => {
	const files = readdirSync(srcDir).filter((name) => name.endsWith(".ts"));
	const required = [
		"advisory.ts",
		"card-apply.ts",
		"card-plan.ts",
		"compaction-adapter.ts",
		"config.ts",
		"context-views.ts",
		"feature.ts",
		"index.ts",
		"recall.ts",
		"service.ts",
		"state-anchor.ts",
		"transaction-gate.ts",
		"working-checkpoint.ts",
	];
	for (const name of required) assert.ok(files.includes(name), `missing source module ${name}`);
	for (const name of files) {
		const text = readFileSync(path.join(srcDir, name), "utf8");
		assert.doesNotMatch(text, /from\s+["']@earendil-works\//, `${name}: must not import Pi packages`);
		assert.doesNotMatch(text, /from\s+["']@physgo\/ui["']/, `${name}: must not import UI`);
		assert.doesNotMatch(text, /from\s+["'](?:\.\.\/)+plugins\//, `${name}: must not import legacy plugins`);
		assert.doesNotMatch(text, /getAgentDir\s*\(/, `${name}: must not use implicit real-home getAgentDir`);
		assert.doesNotMatch(text, /\/home\/[^/]+\/|pi-physgo\//, `${name}: must not hardcode workspace paths`);
		assert.doesNotMatch(
			text,
			/\.\.\/\.\.\/(?:shared|compaction|subagents|workflow)\//,
			`${name}: must not cross-import legacy layout`,
		);
		assert.doesNotMatch(text, /\bimport\s*\(/, `${name}: no dynamic imports`);
		assert.doesNotMatch(text, /\brequire\s*\(/, `${name}: no require calls`);
		const allowedNode = new Set(["node:crypto", "node:fs", "node:path"]);
		for (const match of text.matchAll(/from\s+["']([^"']+)["']/g)) {
			const spec = match[1];
			assert.ok(
				allowedNode.has(spec) || spec.startsWith("./") || spec === "@physgo/contracts",
				`${name}: import specifier must be allowed node builtin, local, or contracts: ${spec}`,
			);
		}
	}
});

test("compaction package index exposes the migrated public surface", async () => {
	const mod = await import(pathToFileURL(path.join(srcDir, "index.ts")).href);
	for (const name of [
		"RecallRuntime",
		"queryRecall",
		"buildContextViews",
		"buildContextAdvisory",
		"loadCompactionConfig",
		"writeCompactionMode",
		"buildCompactionStateAnchor",
		"TransactionGate",
		"inspectCompactionLock",
		"clearCompactionLock",
		"dryRunCardPlan",
		"applyCardPlan",
		"validateWorkingCheckpoint",
		"parseWorkingCheckpoint",
		"renderWorkingCheckpoint",
		"planCheckpointSegments",
		"validateCheckpointNetGain",
		"validateCheckpointAnchorRealm",
		"handleWorkingCheckpointCompaction",
		"createSessionBeforeCompactHandler",
		"createCompactionFeature",
		"COMPACTION_FEATURE_ID",
		"SESSION_RECALL_TOOL_NAME",
	]) {
		assert.ok(name in mod, `missing public export ${name}`);
	}
});
