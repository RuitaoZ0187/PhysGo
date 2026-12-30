import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ToolRegistration } from "@physgo/contracts";
import { createWorkflowFeature } from "../src/index.ts";
import { seedProject } from "./fixture.ts";

const result = {
	id: "R-mesh.1",
	description: "Residual",
	equation: "A=B",
	units: "Kelvin",
	validity: "Low T",
	phase: "01",
	verified: true,
	recorded_at: "2026-02-02",
};
async function fixture(t: TestContext, repository = true) {
	const dir = mkdtempSync(join(tmpdir(), "wf-records-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const workspace = join(dir, "demo"),
		base = join(workspace, "PhysGo"),
		agentDir = join(dir, "agent");
	mkdirSync(base, { recursive: true });
	mkdirSync(agentDir);
	const project = join(workspace, "native");
	if (repository)
		writeFileSync(
			join(base, "state.json"),
			JSON.stringify({
				_version: 1,
				position: {},
				intermediate_results: [result, { id: "R2", description: "independent" }],
				convention_lock: { gauge_choice: "Lorenz", natural_units: null, custom_conventions: { symbol: "k" } },
			}),
		);
	else {
		seedProject(project);
		writeFileSync(join(agentDir, "workflow.json"), JSON.stringify({ schemaVersion: 3, projectRoot: project }));
		writeFileSync(
			join(project, "records", "deficiencies.json"),
			JSON.stringify({
				schemaVersion: "pg-deficiency-ledger-1",
				entries: [
					{ id: "old", createdAt: "2026-01-31T23:00:00.000Z" },
					{ id: "new", createdAt: "2026-02-01T00:00:00.000Z" },
				],
			}),
		);
	}
	const tools: ToolRegistration[] = [];
	let grant = true;
	const never = () => assert.fail("read attempted a side effect"),
		noop = () => () => {};
	await createWorkflowFeature({
		workspace,
		agentDir,
		repository,
		allowRoot: (path) => grant && (path === workspace || (!repository && path === project)),
	}).register({
		session: {
			id: "test",
			cwd: workspace,
			generation: 1,
			getBranch: () => [],
			appendCustomEntry: never,
			subscribe: never,
			prompt: never,
			abort: never,
		},
		events: { subscribe: never },
		decisions: { request: never },
		commands: { register: noop, list: () => [] },
		tools: {
			register: (tool) => {
				tools.push(tool);
				return () => {};
			},
			list: () => tools,
		},
	});
	assert.deepEqual(
		tools.map((t) => t.name),
		["workflow_read"],
	);
	const tool = tools[0];
	const read = async (input: object, ok = true) => {
		const response = await tool.execute(
			{ toolCallId: "test", sessionId: "test", cwd: workspace, sandbox: { mode: "none", writableRoots: [] } },
			input,
		);
		assert.equal(response.isError, !ok, JSON.stringify(response.details));
		assert.partialDeepStrictEqual(response.details, { ok, readOnly: true });
		assert.ok(!JSON.stringify(response.content).includes(dir));
		return (response.details as { result: Record<string, unknown> }).result;
	};
	return {
		base,
		project,
		dir,
		read,
		deny: () => {
			grant = false;
		},
		schema: JSON.stringify(tool.parameters),
	};
}
test("Repository v1 reads authoritative results and convention locks with closed top-level inputs", async (t) => {
	const f = await fixture(t);
	const state = join(f.base, "state.json"),
		before = readFileSync(state);
	for (const name of ["result_show", "result_search", "resultId", "term", "deficiency_report", "since"])
		assert.ok(f.schema.includes(JSON.stringify(name)), name);
	assert.partialDeepStrictEqual(await f.read({ op: "result_show" }), {
		results: [result, { id: "R2", description: "independent" }],
	});
	assert.partialDeepStrictEqual(await f.read({ op: "result_show", resultId: result.id }), { result });
	assert.partialDeepStrictEqual(await f.read({ op: "result_show", resultId: "R9" }), { result: null });
	for (const term of ["R-MESH", "residu", "a=b", "KELVIN", "low t", "01"])
		assert.deepEqual((await f.read({ op: "result_search", term })).hits, [result]);
	for (const term of ["true", "2026-02-02"]) assert.deepEqual((await f.read({ op: "result_search", term })).hits, []);
	assert.partialDeepStrictEqual(await f.read({ op: "conventions" }), {
		locked: { gauge_choice: "Lorenz" },
		custom_conventions: { symbol: "k" },
		conventions_md_exists: false,
	});
	for (const input of [
		{ op: "result_show", resultId: "../anything" },
		{ op: "result_show", resultId: "x".repeat(65) },
		{ op: "result_search", term: "x".repeat(201) },
		{ op: "result_search", term: "\n" },
		{ op: "result_search", term: "x", phase: "2" },
		{ op: "result_search", payload: { term: "x" } },
		{ op: "result_show", projectRoot: "." },
	])
		await f.read(input, false);
	assert.deepEqual(before, readFileSync(state));
	assert.deepEqual(readdirSync(f.base), ["state.json"]);
	f.deny();
	await assert.rejects(f.read({ op: "result_show" }), /outside/);
});
test("Repository v1 confines multilingual deficiency reports and filters before grouping", async (t) => {
	const f = await fixture(t);
	const path = join(f.base, "DEFICIENCIES.md");
	assert.deepEqual((await f.read({ op: "deficiency_report" })).entries, []);
	const text =
		"# log\n## 2024-02-28 · all · D-001\n- 状态：fixed\n## 2024-02-29 | 01 | D-002\n- symptom: missing\n  details\n- 归因：framework\n- 症状码：TOOL\n- 升级面：tool\n## 2024-02-29 · 01 · D-003\n- 状态：candidate\n- 指纹：keep\n";
	writeFileSync(path, text);
	const r = await f.read({ op: "deficiency_report", since: "2024-02-29" });
	assert.partialDeepStrictEqual(r, {
		roots: ["PhysGo/DEFICIENCIES.md"],
		projects: ["demo"],
		counts: {
			entries: 2,
			entries_returned: 2,
			by_status: { candidate: 1, open: 1 },
			by_layer: { framework: 1, unknown: 1 },
		},
		groups: { surface: { tool: 1, "(未标注)": 1 } },
	});
	const entries = r.entries as Record<string, string>[];
	assert.deepEqual(
		entries.map((e) => e.id),
		["D-003", "D-002"],
	);
	assert.equal(entries[0].fingerprint, "keep");
	assert.equal(entries[1].symptom, "missing details");
	assert.match(entries[1].fingerprint, /^[0-9a-f]{12}$/);
	assert.equal(readFileSync(path, "utf8"), text);
	for (const since of ["2023-02-29", "2024-13-01", "30d", "x", 1])
		await f.read({ op: "deficiency_report", since }, false);
	await f.read({ op: "deficiency_report", path: "other" }, false);
	rmSync(path);
	const other = join(f.dir, "private");
	writeFileSync(other, "do not read");
	symlinkSync(other, path);
	await f.read({ op: "deficiency_report" }, false);
});
test("Configured native project filters the existing ledger and supports bounded list and explicit result queries", async (t) => {
	const f = await fixture(t, false);
	const r = await f.read({ op: "deficiency_report", since: "2026-02-01" });
	assert.partialDeepStrictEqual(r, { entries: [{ id: "new" }], total: 1 });
	await f.read({ op: "deficiency_report", since: "2026-02-30" }, false);
	assert.equal((await f.read({ op: "result_show" })).total, 1);
	await f.read({ op: "result_show", resultId: "R999" }, false);
	await f.read({ op: "result_search", term: "x".repeat(201) }, false);
});

test("Repository result limits apply after lookup, retaining relative references", async (t) => {
	const f = await fixture(t);
	const records = Array.from({ length: 106 }, (_, i) => ({
		id: `R${i}`,
		description: "sample",
		proof: join(f.dir, "demo", "PhysGo", "proof.md"),
	}));
	writeFileSync(join(f.base, "state.json"), JSON.stringify({ _version: 1, intermediate_results: records }));
	const list = await f.read({ op: "result_search", term: "sample" });
	assert.partialDeepStrictEqual(list, { total: 106, truncated: true });
	assert.equal((list.hits as unknown[]).length, 100);
	assert.partialDeepStrictEqual(await f.read({ op: "result_show", resultId: "R105" }), {
		result: { id: "R105", proof: "PhysGo/proof.md" },
	});
	await f.read({ op: "inspect", payload: { target: "result_show" } }, false);
	writeFileSync(join(f.base, "state.json"), JSON.stringify({ _version: 1, intermediate_results: "invalid" }));
	await f.read({ op: "result_show" }, false);
});
test("A filtered report cannot silently omit corrupt native dates", async (t) => {
	const f = await fixture(t, false);
	for (const createdAt of [undefined, "2026-02-29", "2026-02-01junk"]) {
		writeFileSync(
			join(f.project, "records", "deficiencies.json"),
			JSON.stringify({ schemaVersion: "pg-deficiency-ledger-1", entries: [{ id: "D01", createdAt }] }),
		);
		await f.read({ op: "deficiency_report", since: "2026-01-10" }, false);
	}
});
