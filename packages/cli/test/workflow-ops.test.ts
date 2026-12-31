import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { createRuntimeHost } from "../src/host.ts";

test("workflow read role exposes the read operations, scoped help and flat queries and returns selected negative evidence", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "wf-read-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const [cwd, agentDir, homeDir, tmpDir] = ["work", "agent", "home", "tmp"].map((d) => join(root, d));
	for (const dir of [cwd, agentDir, homeDir, tmpDir]) mkdirSync(dir);
	seedProject(cwd);
	writeFileSync(join(agentDir, "workflow.json"), JSON.stringify({ schemaVersion: 3, projectRoot: cwd }));
	const host = await createRuntimeHost({
		cwd,
		agentDir,
		homeDir,
		tmpDir,
		env: { HOME: homeDir, TMPDIR: tmpDir, PATH: "/usr/bin:/bin" },
		workflow: "read",
		includeSubagents: false,
		includeWebResearch: false,
		session: { tools: ["workflow_read"] },
	});
	t.after(() => host.dispose());
	const tool = host.runtime.tools.find((tool) => tool.name === "workflow_read");
	assert.ok(tool);
	assert.deepEqual((tool.parameters.properties as { op: { enum: string[] } }).op.enum, [
		"resume",
		"inspect",
		"health",
		"review",
		"audit",
		"snapshot",
		"phase",
		"state",
		"state_validate",
		"progress",
		"next",
		"anchor",
		"discussion",
		"phase_resolve",
		"phase_next_decimal",
		"phase_refs",
		"result_show",
		"result_search",
		"archive_list",
		"archive_show",
		"archive_verify",
		"conventions",
		"deficiency_report",
		"formal_discussions",
		"formal_plans",
		"resolve_record",
		"save_work_records",
		"save_work_snapshot",
		"help",
	]);
	const allowed = await host.runtime.executeTool("workflow_read", { op: "help", query: "read" });
	assert.ok(!allowed.isError);
	assert.match(JSON.stringify(allowed.content), /inspect/);
	const blocked = await host.runtime.executeTool("workflow_read", { op: "help", query: "apply" });
	assert.equal(blocked.isError, true);
	for (const [op, payload] of [
		["resume", {}],
		["inspect", { target: "state" }],
		["health", {}],
		["review", { phaseId: "01" }],
		["audit", { kind: "report-numbers", reportText: "error 0.125", sourceText: "error 0.125" }],
	] as const) {
		const value = await host.runtime.executeTool("workflow_read", { op, payload });
		const envelope = value.details as {
			ok: boolean;
			result: { results: { selected: { outcome: string; units: string }[] } };
		};
		assert.equal(envelope?.ok, true, JSON.stringify(value).slice(0, 500));
		if (op === "resume") {
			const selected = envelope.result.results.selected[0];
			assert.equal(selected.outcome, "negative");
			assert.equal(selected.units, "dimensionless");
		}
	}
});
