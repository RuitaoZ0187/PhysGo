import assert from "node:assert/strict";
import {
	linkSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	truncateSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { readSavedState } from "@physgo/workflow";
import { seedProject } from "../../features/workflow/test/fixture.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { createNativeTuiController } from "../src/native-tui.ts";
import { FakeTerminal, makeFixture, makeHarnessFixture, optionalFeatures } from "./fixtures/workflow-terminal.ts";

test("Existing project opens PhysGo/state.json in place and never borrows another project binding", async (t) => {
	const fx = makeFixture(t);
	const base = join(fx.cwd, "PhysGo");
	const phase = join(base, "phases", "04-demo");
	mkdirSync(phase, { recursive: true });
	writeFileSync(join(phase, "04-02-PLAN.md"), "Demo plan");
	writeFileSync(join(base, "CONTEXT.md"), "Heat balance");
	const file = join(base, "state.json");
	const bytes = JSON.stringify({
		project_name: "Synthetic lattice",
		mode: "standard",
		position: {
			current_phase: "04",
			current_phase_name: "demo",
			current_plan: "04-02",
			status: "Researching",
			last_activity_desc: "Try refined mesh",
		},
	});
	writeFileSync(file, bytes);
	const before = readdirSync(fx.cwd, { recursive: true });
	const cfg = join(fx.hostOptions.agentDir, "workflow.json");
	const prev = readFileSync(cfg, "utf8");
	const terminal = new FakeTerminal();
	const ctrl = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		hostOverrides: { workflow: "local", combined: true },
	});
	t.after(() => ctrl.stop());
	await ctrl.start();
	const resume = ctrl.submit("/wf-resume-work");
	const frame = await terminal.expect("从哪里继续");
	terminal.key("\x1b");
	await resume;
	assert.match(frame, /Synthetic lattice/);
	assert.match(frame, /04/);
	await ctrl.submit("/wf-health");
	assert.match(await terminal.expect("Project Health · Read only"), /Passed \d+\/\d+/);
	await ctrl.submit("/wf-health --details");
	assert.match(await terminal.expect("PhysGo/state.json · local checks"), /PhysGo health \(read-only\): valid=/);

	const phaseMetadataPath = join(phase, ".physgo-phase.json");
	const missingPhase = await ctrl.runtime.executeTool("workflow_read", { op: "phase", phase: "04" });
	assert.partialDeepStrictEqual(missingPhase.details, {
		result: {
			typeStatus: "missing",
			session: { dirty: false, lastSavedRevision: 0 },
		},
	});
	try {
		writeFileSync(phaseMetadataPath, JSON.stringify({ schema_version: 1, primary_type: "general" }));
		const generalPhase = await ctrl.runtime.executeTool("workflow_read", { op: "phase", phase: "04" });
		assert.partialDeepStrictEqual(generalPhase.details, { result: { typeStatus: "ok" } });

		writeFileSync(phaseMetadataPath, JSON.stringify({ schema_version: 1, primary_type: "bad-value" }));
		const invalidPhase = await ctrl.runtime.executeTool("workflow_read", { op: "phase", phase: "04" });
		assert.partialDeepStrictEqual(invalidPhase.details, { result: { typeStatus: "invalid" } });
	} finally {
		unlinkSync(phaseMetadataPath);
	}
	for (const [op, extra, match] of [
		["snapshot", {}, /Synthetic lattice/],
		["state", {}, /Try refined mesh/],
		["phase", { phase: "04" }, /04-02/],
		["inspect", { payload: { target: "context" } }, /Heat balance/],
		["inspect", { payload: { target: "plan", phaseId: "04", planId: "04-02" } }, /Demo plan/],
		["resume", { phase: "04" }, /Synthetic lattice/],
	] as const) {
		const result = await ctrl.runtime.executeTool("workflow_read", { op, ...extra });
		assert.ok(!result.isError, JSON.stringify(result));
		assert.match(JSON.stringify(result.details), match);
		if (op === "state") {
			assert.partialDeepStrictEqual(result.details, {
				result: {
					kind: "state_view",
					position: { phase: "04", plan: "04-02", lastActivityDescription: "Try refined mesh" },
					state: { project_name: "Synthetic lattice" },
				},
			});
		}
	}
	assert.equal(
		ctrl.runtime.tools.some((x) => x.name === "workflow_apply"),
		false,
	);
	const denied = await ctrl.runtime.executeTool("workflow_apply", {
		op: "phase_add",
		phaseType: "general",
		description: "do not edit",
	});
	assert.ok(denied.isError);
	assert.equal(readFileSync(file, "utf8"), bytes);
	assert.equal(readFileSync(cfg, "utf8"), prev);
	assert.deepEqual(readdirSync(fx.cwd, { recursive: true }), before);
	// The isolated engine cannot clone linked content. Keep local diagnostics visible and mark the failure.
	const link = join(fx.cwd, "linked-input");
	symlinkSync(file, link);
	const validatable = await ctrl.runtime.executeTool("workflow_read", { op: "state_validate" });
	assert.ok(!validatable.isError);
	assert.partialDeepStrictEqual(validatable.details, { result: { state_json_status: "ok" } });
	writeFileSync(file, JSON.stringify({ ...JSON.parse(bytes), current_synthesis: {} }));
	const invalid = await ctrl.runtime.executeTool("workflow_read", { op: "state_validate" });
	assert.partialDeepStrictEqual(invalid.details, { result: { valid: false, ok: false } });
	assert.match(JSON.stringify(invalid.details), /E_SYNTHESIS_SCHEMA_INVALID/);
	// Only a synthesis actually requires the reference library.
	const ref = join(base, "reference");
	symlinkSync(file, ref);
	const needsEvidence = await ctrl.runtime.executeTool("workflow_read", { op: "state_validate" });
	assert.equal(needsEvidence.isError, true);
	const unavailable = await ctrl.runtime.executeTool("workflow_read", { op: "health" });
	assert.equal(unavailable.isError, true);
	assert.match(JSON.stringify(unavailable.details), /Full health unavailable/);
	assert.match(JSON.stringify(unavailable.details), /PhysGo\/state.json · local checks/);
	writeFileSync(file, bytes);
	unlinkSync(ref);
	const scoped = await ctrl.runtime.executeTool("workflow_read", { op: "health" });
	assert.ok(!scoped.isError);
	assert.partialDeepStrictEqual(scoped.details, { result: { complete: true } });
	// An incomplete owner check must not erase what the repository reader can verify.
	const shared = join(phase, "04-PLAN.md");
	writeFileSync(shared, "## 04-02 Refine mesh\nKeep both versions pending clarification.");
	for (const op of ["health", "progress"]) {
		const partial = await ctrl.runtime.executeTool("workflow_read", { op });
		assert.ok(!partial.isError, JSON.stringify(partial.details));
		assert.partialDeepStrictEqual(partial.details, {
			result: { complete: false, planConflicts: [{ phaseId: "04", planId: "04-02" }] },
		});
		if (op === "health") assert.partialDeepStrictEqual(partial.details, { result: { ok: false } });
	}
	unlinkSync(shared);
	unlinkSync(link);
	// A linked metadata file blocks a complete snapshot, not the remaining local evidence.
	const original = join(phase, "metadata.json");
	writeFileSync(original, "{}");
	linkSync(original, phaseMetadataPath);
	for (const op of ["health", "health_fix_preview", "state_validate", "progress"]) {
		const partial = await ctrl.runtime.executeTool("workflow_read", { op });
		assert.ok(!partial.isError);
		assert.partialDeepStrictEqual(partial.details, { result: { complete: false } });
		assert.match(JSON.stringify(partial.details), /unavailableSources.*physgo-phase.*hard link/);
		if (op !== "progress") {
			assert.partialDeepStrictEqual(partial.details, {
				result: { ok: false, planScope: op === "state_validate" ? "04" : "all_phases" },
			});
			const { result } = partial.details as {
				result: { unavailableSources: string[]; confirmationToken?: unknown };
			};
			const phaseSource = "PhysGo/phases/04-demo/.physgo-phase.json";
			assert.deepEqual(
				result.unavailableSources.map((s) => s.split(" · ")[0]).sort(),
				op === "state_validate" ? [phaseSource] : [phaseSource, "PhysGo/phases/04-demo/metadata.json"],
				"coalesce a shared diagnostic but retain the engine-only alias in the project-wide check",
			);
			if (op === "health_fix_preview") assert.equal(result.confirmationToken, null);
		}
	}
	for (const op of ["next", "anchor"]) {
		const route = await ctrl.runtime.executeTool("workflow_read", { op });
		assert.equal(route.isError, true);
		assert.partialDeepStrictEqual(route.details, {
			error: { code: "OWNER_UNAVAILABLE" },
			local: { complete: false, notAuthorization: true, position: { currentPlan: "04-02" } },
		});
	}
	unlinkSync(phaseMetadataPath);
	unlinkSync(original);
	for (const bad of ["{", "null", "[]"]) {
		writeFileSync(file, bad);
		assert.ok((await ctrl.runtime.executeTool("workflow_read", { op: "state" })).isError);
	}
	unlinkSync(file);
	symlinkSync(join(fx.projectRoot, "state/state.json"), file);
	assert.ok((await ctrl.runtime.executeTool("workflow_read", { op: "resume" })).isError);
});

test("Existing project distinguishes invalid read parameters from file failures", async (t) => {
	const fx = makeFixture(t);
	const base = join(fx.cwd, "PhysGo");
	mkdirSync(base);
	writeFileSync(join(base, "state.json"), JSON.stringify({ _version: 1, position: {} }));
	const ctrl = await createNativeTuiController({
		...fx.hostOptions,
		terminal: new FakeTerminal(),
		hostOverrides: { workflow: "local", combined: true },
	});
	t.after(() => ctrl.stop());
	await ctrl.start();
	for (const input of [
		{ op: "run_plan", phase: "01", plan: "01-01" },
		{ op: "run_plan" },
		{ op: "verify_brief" },
		{ op: "brief_status" },
		{ op: "review_snapshot" },
		{ op: "contract_validate" },
		{ op: "phase_resolve" },
		{ op: "phase_resolve", query: "    " },
	]) {
		const reply = await ctrl.runtime.executeTool("workflow_read", input);
		assert.equal(reply.isError, true);
		assert.partialDeepStrictEqual(reply.details, {
			op: input.op,
			ok: false,
			readOnly: true,
			error: { code: "INVALID_PARAMS" },
		});
	}
	writeFileSync(join(base, "state.json"), "{");
	const diagnosis = await ctrl.runtime.executeTool("workflow_read", { op: "state_validate" });
	assert.partialDeepStrictEqual(diagnosis.details, {
		result: { state_json_status: "invalid", valid: false, ok: false },
	});
	const broken = await ctrl.runtime.executeTool("workflow_read", { op: "state" });
	assert.partialDeepStrictEqual(broken.details, { ok: false, error: { code: "PROJECT_READ_FAILED" } });
});

test("Health keeps the overall verdict and plan conflict count visible beside passing checks", async (t) => {
	const fx = makeHarnessFixture(t);
	const base = join(fx.cwd, "PhysGo");
	mkdirSync(base);
	const position = {
		current_phase: "02",
		current_plan: "02-01",
		current_phase_name: "mesh",
		total_phases: 2,
		total_plans_in_phase: 2,
		status: "Paused",
	};
	writeFileSync(
		join(base, "state.json"),
		JSON.stringify({ project_name: "Grid", project_contract: {}, convention_lock: {}, position, continuation: {} }),
	);
	writeFileSync(
		join(base, "STATE.md"),
		`## Current Position
**Current Phase:** 02
**Current Phase Name:** mesh
**Total Phases:** 2
**Current Plan:** 02-01
**Total Plans in Phase:** 2
**Status:** Paused
**Last Activity:** none
**Last Activity Description:** none
## Intermediate Results
## Decisions
## Open Questions
## Pending Todos
`,
	);
	writeFileSync(join(base, "PROJECT.md"), "- mode: standard\n");
	writeFileSync(join(base, "CONTEXT.md"), "## 总览\nGrid\n");
	writeFileSync(join(base, "ROADMAP.md"), "## Phase 01: mesh\n\n## Phase 02: mesh\n");
	const plan = (id: string) =>
		`### ${id} 网格\n**大目标**：网格\n**小目标**：收敛\n**工作路径**：work/\n**方法**：加密\n**完成标准**：\n- C1: 核对残差\n`;
	for (const id of ["01", "02"]) {
		const phase = join(base, "phases", `${id}-mesh`);
		mkdirSync(phase, { recursive: true });
		writeFileSync(
			join(phase, ".physgo-phase.json"),
			JSON.stringify({ schema_version: 1, primary_type: "computation", subtypes: [], phase_id: `p-${id}` }),
		);
		writeFileSync(
			join(phase, `${id}-PLAN.md`),
			`# Grid\n> primary_type: computation\n## Plans\n${plan(`${id}-01`)}${plan(`${id}-02`)}`,
		);
	}
	const duplicate = join(base, "phases", "02-mesh", "02-02-PLAN.md");
	writeFileSync(duplicate, "Archived grid plan");
	const terminal = new VirtualTerminal(56, 20);
	const ctrl = await createNativeTuiController({
		...fx.hostOptions,
		terminal,
		hostOverrides: { ...optionalFeatures, workflow: "local", combined: true },
	});
	t.after(() => ctrl.stop());
	await ctrl.start();
	const frame = async () => {
		await ctrl.whenIdle();
		await new Promise((resolve) => setTimeout(resolve, 55));
		return (await terminal.flushAndGetViewport()).join("\n");
	};
	await frame();
	terminal.sendInput("/wf-");
	assert.match(await frame(), /wf-health\s+Read-only/);
	terminal.sendInput("health");
	assert.match(await frame(), /wf-health\s+Read-only/);
	terminal.sendInput("\r");
	const conflict = await frame();
	assert.match(conflict, /Subagents/);
	assert.match(conflict, /Passed 13\/13/);
	assert.match(conflict, /Overall ATTENTION · Partial · Plan conflicts 1/);
	terminal.sendInput("\x02");
	const full = await frame();
	assert.match(full, /\/02-PLAN\.md/);
	assert.match(full, /\/02-02-PLAN\.md/);
	assert.match(full, /Overall ATTENTION/);
	unlinkSync(duplicate);
	const legacy = join(base, "archived", "old-simulation");
	mkdirSync(legacy, { recursive: true });
	const data = join(legacy, "raw.dat");
	writeFileSync(data, "");
	truncateSync(data, 9 * 1024 * 1024);
	terminal.sendInput("\x02");
	await frame();
	terminal.sendInput("/wf-health");
	terminal.sendInput("\r");
	const clean = await frame();
	assert.match(clean, /Passed 13\/13/);
	assert.doesNotMatch(clean, /REPORT |ROUTE |routing=|valid=|save_plan/);
	assert.match(clean, /Overall OK/);
	assert.match(clean, /Advisory 1/);
	assert.doesNotMatch(clean, /ATTENTION|Plan conflicts/);

	const mirror = join(base, "STATE.md");
	const edited = readFileSync(mirror, "utf8").replace("**Total Phases:** 2", "**Total Phases:** 4");
	writeFileSync(mirror, edited);
	terminal.sendInput("/health");
	const suggestions = await frame();
	assert.match(suggestions, /health\s+Read-only/);
	assert.doesNotMatch(suggestions, /wf-health/);
	terminal.sendInput("\r");
	const drift = await frame();
	assert.match(drift, /Overall ATTENTION/);
	assert.match(drift, /Total Phases/);
	assert.equal(readFileSync(mirror, "utf8"), edited);
	writeFileSync(mirror, edited.replace("**Total Phases:** 4", "**Total Phases:** 2"));
	const stateFile = join(base, "state.json");
	const source = JSON.stringify({ ...JSON.parse(readFileSync(stateFile, "utf8")), selected_results: ["R7"] });
	writeFileSync(stateFile, source);
	terminal.sendInput("\x02");
	await frame();
	terminal.sendInput("/wf-health");
	terminal.sendInput("\r");
	const stale = await frame();
	assert.match(stale, /selected_results · R7 · missing source/);
	assert.match(stale, /Overall ATTENTION/);
	assert.equal(readFileSync(stateFile, "utf8"), source);
	// A named file is required even inside an otherwise unrelated legacy archive.
	const named = JSON.stringify({
		...JSON.parse(source),
		refs: [{ kind: "file", locator: "PhysGo/archived/old-simulation/raw.dat" }],
	});
	writeFileSync(stateFile, named);
	terminal.sendInput("/wf-health");
	terminal.sendInput("\r");
	const limited = await frame();
	assert.match(limited, /single file > 8 MiB/);
	assert.match(limited, /selected_results · R7 · missing source/);
	assert.match(limited, /Overall ATTENTION · Partial/);
	assert.equal(readFileSync(stateFile, "utf8"), named);
});

test("Legacy resume provides Suggest Next inputs and keeps a large raw state out of model messages", async (t) => {
	const fx = makeHarnessFixture(t);
	const base = join(fx.cwd, "PhysGo");
	mkdirSync(join(base, "phases", "04-demo"), { recursive: true });
	const state = {
		project_name: "Synthetic lattice",
		position: { current_phase: "04", current_plan: "04-02", status: "Researching" },
		pending_todos: ["Compare the two grids", "Verify units"],
		blockers: ["No compute allocation"],
		intermediate_results: Array.from({ length: 80 }, (_, i) => ({
			id: `R${i}`,
			description: "grid convergence " + "𝜓".repeat(150),
			units: "meV",
		})),
		decisions: Array.from({ length: 420 }, (_, i) => ({
			phase: "04",
			summary: "grid " + i + " 物理".repeat(60),
			rationale: "check ".repeat(25),
		})),
	};
	writeFileSync(join(base, "state.json"), JSON.stringify(state));
	writeFileSync(
		join(base, "CONTEXT.md"),
		"## 总览\nInitial estimate\n## 04\n- 2026-12-29: 撤回 initial estimate，residual 0.05",
	);
	const ctrl = await createNativeTuiController({
		...fx.hostOptions,
		terminal: new FakeTerminal(),
		hostOverrides: { workflow: "local", combined: true },
	});
	t.after(() => ctrl.stop());
	await ctrl.start();
	const read = async (input: Record<string, unknown>) => {
		const response = await ctrl.runtime.executeTool("workflow_read", input);
		assert.ok(!response.isError);
		const content = response.content[0];
		assert.ok(content?.type === "text");
		return { text: content.text, row: JSON.parse(content.text).result, details: response.details };
	};
	for (const input of [{ op: "state" }, { op: "inspect", payload: { target: "state" } }]) {
		const { text, row, details } = await read(input);
		assert.ok(Buffer.byteLength(text) <= 16000);
		assert.equal(row.state, undefined);
		assert.equal(row.path, "PhysGo/state.json");
		assert.deepEqual(row.pendingTodos, state.pending_todos);
		assert.equal(row.position.plan, "04-02");
		assert.match(text, /grid 419/);
		assert.ok(row.omitted.decisions > 0);
		assert.partialDeepStrictEqual(details, { result: { state } });
	}
	for (const input of [{ op: "result_show" }, { op: "result_search", term: "convergence" }]) {
		const listed = await read(input);
		assert.ok(Buffer.byteLength(listed.text) <= 16000);
		assert.equal(listed.row.truncated, true);
		assert.equal(listed.row.total, 80);
		assert.match(listed.row.readMore, /resultId/);
		assert.match(listed.text, /R0/);
	}
	const exact = await read({ op: "result_show", resultId: "R79" });
	assert.deepEqual(exact.row.result, state.intermediate_results[79]);
	const { text, row } = await read({ op: "resume" });
	assert.deepEqual(row.pendingTodos, state.pending_todos);
	assert.deepEqual(row.blockers, state.blockers);
	assert.match(text, /撤回.*0.05/);
	assert.equal(row.focusPhase, undefined);
	assert.equal(row.phase.phaseId, "04");
	assert.doesNotMatch(text, /grid 419/);
});

test("Existing Discuss uses the target record directly and retains retrieval and original-copy boundaries", () => {
	const help = readFileSync(
		new URL("../../features/workflow/skills/workflow/commands/repository/wf-discuss.md", import.meta.url),
		"utf8",
	);
	assert.match(help, /直接.*op=discussion/);
	assert.match(help, /跨阶段.*resume/);
	for (const token of [
		"discussion_add",
		"discussion_pointer",
		"discussion_supersede",
		"separately authorized discussion_raw",
		"撤回",
		"未引用",
		"同题前文",
	])
		assert.ok(help.includes(token), token);
});

test("Explicit layout binds State and Workflow to one root without migrating either", async (t) => {
	const fx = makeHarnessFixture(t);
	seedProject(fx.cwd);
	const legacy = join(fx.cwd, "PhysGo", "state.json");
	mkdirSync(join(fx.cwd, "PhysGo", "phases"), { recursive: true });
	const original = JSON.stringify({ project_name: "Historic", position: { current_phase: "01" }, continuation: {} });
	writeFileSync(legacy, original);
	writeFileSync(join(fx.cwd, "PhysGo", "CONTEXT.md"), "keep");
	const native = join(fx.cwd, "state/state.json");
	const bytes = readFileSync(native, "utf8");
	assert.equal(readSavedState(fx.cwd).status, "conflict");
	const prior = process.env.PHYSGO_SELECTED_STATE;
	t.after(() => {
		if (prior === undefined) delete process.env.PHYSGO_SELECTED_STATE;
		else process.env.PHYSGO_SELECTED_STATE = prior;
	});
	for (const file of [native, legacy]) {
		process.env.PHYSGO_SELECTED_STATE = file;
		const expected = file === native ? "Synthetic Full Project" : "Historic";
		assert.equal(readSavedState(fx.cwd).layout, file === native ? "native" : "repository");
		const terminal = new FakeTerminal();
		const ctrl = await createNativeTuiController({
			...fx.hostOptions,
			terminal,
			hostOverrides: { workflow: "local", combined: true },
		});
		try {
			await ctrl.start();
			const reply = await ctrl.runtime.executeTool("workflow_read", { op: "state" });
			assert.match(JSON.stringify(reply.details), new RegExp(expected));
		} finally {
			await ctrl.stop();
		}
	}
	assert.equal(readFileSync(legacy, "utf8"), original);
	assert.equal(readFileSync(native, "utf8"), bytes);
});
